import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DiagnosticSeverity, LogLevel, ProgramBuilder } from "brighterscript";
import { zipSync } from "fflate";
import {
  assertNoSymlinksOrEscapes,
  assertSafeOutputPath,
  normalizePosixPath,
  safeBrighterScriptOverrides,
  scanPrivacyLeaks,
  validateZipEntryPath,
  lstatOrNull,
} from "./security";
import { BuildOptions, BuildResult, DiagnosticItem, Severity } from "./types";

const EXCLUDED_PACKAGE_DIRS = new Set([
  ".git",
  "node_modules",
  ".staging",
  "tests",
  "test",
  "__tests__",
  "dist",
  ".rokukit-tmp",
]);

const EXCLUDED_PACKAGE_FILES = new Set([
  "bsconfig.json",
  "bslint.json",
  "package.json",
  "package-lock.json",
  ".gitignore",
  "readme.md",
]);

interface RawBsDiagnostic {
  code: string | number;
  severity?: DiagnosticSeverity;
  message: string;
  source?: string;
  file?: { srcPath?: string };
  range?: { start: { line: number; character: number } };
}

function mapSeverity(sev?: DiagnosticSeverity): Severity {
  if (sev === DiagnosticSeverity.Error) return "error";
  if (sev === DiagnosticSeverity.Warning) return "warning";
  return "info";
}

const MAX_PACKAGE_RAW_BYTES = 128 * 1024 * 1024;

function collectPackableFiles(stagingDir: string): Record<string, Uint8Array> {
  const entries: Record<string, Uint8Array> = {};
  const resolvedRoot = path.resolve(stagingDir);
  let totalRawBytes = 0;

  function walk(dir: string): void {
    const items = fs.readdirSync(dir, { withFileTypes: true });
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      const fullPath = path.join(dir, item.name);
      const stat = lstatOrNull(fullPath);
      if (!stat) continue; // gone since the folder was listed: another run may be using it
      if (stat.isSymbolicLink()) {
        throw new Error(`Refusing symlink in staging output: ${item.name}`);
      }
      const rel = normalizePosixPath(path.relative(resolvedRoot, fullPath));
      if (stat.isDirectory()) {
        if (EXCLUDED_PACKAGE_DIRS.has(item.name.toLowerCase())) {
          continue;
        }
        walk(fullPath);
      } else if (stat.isFile()) {
        if (EXCLUDED_PACKAGE_FILES.has(item.name.toLowerCase())) {
          continue;
        }
        if (/\.(spec|test)\.(bs|brs)$/i.test(item.name) || item.name.endsWith(".map")) {
          continue;
        }
        validateZipEntryPath(rel);
        totalRawBytes += stat.size;
        if (totalRawBytes > MAX_PACKAGE_RAW_BYTES) {
          throw new Error(`Staged channel files exceed the ${MAX_PACKAGE_RAW_BYTES / (1024 * 1024)} MB packaging ceiling`);
        }
        entries[rel] = new Uint8Array(fs.readFileSync(fullPath));
      }
    }
  }

  walk(resolvedRoot);
  return entries;
}

export async function buildChannel(options: BuildOptions): Promise<BuildResult> {
  const started = Date.now();
  const projectDir = path.resolve(options.projectDir);
  const defaultZipName = `${path.basename(projectDir) || "channel"}.zip`;
  const outputZip = path.resolve(options.outZip || path.join(projectDir, "dist", defaultZipName));
  const diagnostics: DiagnosticItem[] = [];
  const warnings: string[] = [];

  if (!fs.existsSync(projectDir)) {
    return {
      ok: false,
      projectDir,
      outputZip,
      fileCount: 0,
      sizeBytes: 0,
      durationMs: Date.now() - started,
      diagnostics,
      warnings,
      error: `Project directory not found: ${projectDir}`,
    };
  }

  try {
    if (!fs.statSync(projectDir).isDirectory()) {
      throw new Error(`Project path is not a directory: ${projectDir}`);
    }
    if (!outputZip.toLowerCase().endsWith(".zip")) {
      throw new Error(`Output package path must end with .zip: ${path.basename(outputZip)}`);
    }
    assertSafeOutputPath(outputZip, projectDir);
    assertNoSymlinksOrEscapes(projectDir);
  } catch (err) {
    return {
      ok: false,
      projectDir,
      outputZip,
      fileCount: 0,
      sizeBytes: 0,
      durationMs: Date.now() - started,
      diagnostics,
      warnings,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const manifestPath = path.join(projectDir, "manifest");
  if (!fs.existsSync(manifestPath)) {
    return {
      ok: false,
      projectDir,
      outputZip,
      fileCount: 0,
      sizeBytes: 0,
      durationMs: Date.now() - started,
      diagnostics,
      warnings,
      error: "Missing required Roku channel 'manifest' file in project root",
    };
  }

  const leaks = scanPrivacyLeaks(projectDir);
  if (leaks.length > 0) {
    for (const leak of leaks) {
      diagnostics.push({
        code: `ROKUKIT-${leak.rule.toUpperCase()}`,
        severity: "error",
        message: leak.detail,
        file: leak.file,
        line: leak.line,
        source: "rokukit",
      });
    }
    return {
      ok: false,
      projectDir,
      outputZip,
      fileCount: 0,
      sizeBytes: 0,
      durationMs: Date.now() - started,
      diagnostics,
      warnings,
      error: `Privacy leak detected (${leaks.length} finding(s)); refusing to package channel`,
    };
  }

  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "rokukit-build-"));
  const builder = new ProgramBuilder();
  builder.allowConsoleClearing = false;

  try {
    await builder.run({
      ...safeBrighterScriptOverrides(stagingDir, []),
      cwd: projectDir,
      rootDir: projectDir,
      files: [
        "manifest",
        "source/**/*",
        "components/**/*",
        "images/**/*",
        "fonts/**/*",
        "sounds/**/*",
        "data/**/*",
        "locale/**/*",
        "!tests/**/*",
        "!**/*.spec.bs",
        "!**/*.spec.brs",
        "!**/*.test.bs",
        "!**/*.test.brs",
      ],
      validate: true,
      copyToStaging: true,
      sourceMap: false,
      emitFullPaths: false,
      retainStagingDir: true,
      logLevel: LogLevel.off,
    });

    const rawDiags = builder.getDiagnostics() as unknown as RawBsDiagnostic[];
    for (const d of rawDiags) {
      const filePath = d.file?.srcPath ? normalizePosixPath(path.relative(projectDir, d.file.srcPath)) : undefined;
      diagnostics.push({
        code: String(d.code),
        severity: mapSeverity(d.severity),
        message: d.message,
        file: filePath,
        line: d.range ? d.range.start.line + 1 : undefined,
        column: d.range ? d.range.start.character + 1 : undefined,
        source: "brighterscript",
      });
    }

    const compileErrors = diagnostics.filter((d) => d.severity === "error");
    if (compileErrors.length > 0) {
      return {
        ok: false,
        projectDir,
        outputZip,
        fileCount: 0,
        sizeBytes: 0,
        durationMs: Date.now() - started,
        diagnostics,
        warnings,
        error: `BrighterScript compilation failed with ${compileErrors.length} ${compileErrors.length === 1 ? "error" : "errors"}`,
      };
    }

    // Ensure manifest is always present in staging
    const stagedManifest = path.join(stagingDir, "manifest");
    if (!fs.existsSync(stagedManifest)) {
      fs.copyFileSync(manifestPath, stagedManifest);
    }

    const zipEntries = collectPackableFiles(stagingDir);
    const fileKeys = Object.keys(zipEntries);
    if (fileKeys.length === 0) {
      throw new Error("No packable channel files were produced during build");
    }

    const zipped = zipSync(zipEntries, { level: 6 });
    fs.mkdirSync(path.dirname(outputZip), { recursive: true });
    // Re-check right before writing: the destination must not have become a link while compiling
    assertSafeOutputPath(outputZip, projectDir);
    fs.writeFileSync(outputZip, zipped);

    const maxBytes = 4 * 1024 * 1024;
    if (zipped.byteLength > maxBytes) {
      warnings.push(
        `Package size ${(zipped.byteLength / (1024 * 1024)).toFixed(2)} MB exceeds the 4.00 MB standard Roku channel zip budget`
      );
    }

    return {
      ok: true,
      projectDir,
      outputZip,
      fileCount: fileKeys.length,
      sizeBytes: zipped.byteLength,
      durationMs: Date.now() - started,
      diagnostics,
      warnings,
    };
  } catch (err) {
    return {
      ok: false,
      projectDir,
      outputZip,
      fileCount: 0,
      sizeBytes: 0,
      durationMs: Date.now() - started,
      diagnostics,
      warnings,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    builder.dispose();
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}
