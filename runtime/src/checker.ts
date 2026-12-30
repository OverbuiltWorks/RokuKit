import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DiagnosticSeverity, LogLevel, ProgramBuilder } from "brighterscript";
import { zipSync } from "fflate";
import { parseManifestFile, readImageDimensions, resolvePkgUri } from "./manifest";
import {
  findSymlinksAndEscapes,
  lstatOrNull,
  normalizePosixPath,
  readTextFileCapped,
  safeBrighterScriptOverrides,
  scanPrivacyLeaks,
} from "./security";
import { CertCheckRuleResult, CheckResult, DiagnosticItem, Severity } from "./types";

const REQUIRED_MANIFEST_KEYS = [
  "title",
  "major_version",
  "minor_version",
  "build_version",
  "ui_resolutions",
  "mm_icon_focus_hd",
  "mm_icon_focus_fhd",
  "splash_screen_hd",
  "splash_screen_fhd",
];

const ASSET_DIMENSION_SPECS: Array<{
  id: string;
  key: string;
  name: string;
  width: number;
  height: number;
}> = [
  { id: "CERT-ASSET-ICON-FHD", key: "mm_icon_focus_fhd", name: "FHD Channel Icon (540x405)", width: 540, height: 405 },
  { id: "CERT-ASSET-ICON-HD", key: "mm_icon_focus_hd", name: "HD Channel Icon (290x218)", width: 290, height: 218 },
  { id: "CERT-ASSET-SPLASH-FHD", key: "splash_screen_fhd", name: "FHD Splash Screen (1920x1080)", width: 1920, height: 1080 },
  { id: "CERT-ASSET-SPLASH-HD", key: "splash_screen_hd", name: "HD Splash Screen (1280x720)", width: 1280, height: 720 },
];

const DEPRECATED_OR_PRIVATE_APIS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /\broPosterScreen\b/i, label: "Deprecated SDK1 roPosterScreen" },
  { pattern: /\broSpringboardScreen\b/i, label: "Deprecated SDK1 roSpringboardScreen" },
  { pattern: /\broGridScreen\b/i, label: "Deprecated SDK1 roGridScreen" },
  { pattern: /\broListScreen\b/i, label: "Deprecated SDK1 roListScreen" },
  { pattern: /\broVideoScreen\b/i, label: "Deprecated SDK1 roVideoScreen" },
  { pattern: /\broImageCanvas\b/i, label: "Deprecated SDK1 roImageCanvas" },
  { pattern: /\broMessageDialog\b/i, label: "Deprecated SDK1 roMessageDialog" },
  { pattern: /\bGetDeviceUniqueId\b/i, label: "Deprecated GetDeviceUniqueId API" },
  { pattern: /\bUpdateLastKeyPressTime\b/i, label: "UpdateLastKeypressTime, which certification no longer permits" },
  { pattern: /^\s*stop\s*(?:'|$)/im, label: "Debug 'stop' statement left in source code" },
];

const IGNORED_SCAN_DIRS = new Set([".git", "node_modules", ".staging", "dist", "tests", "test", "__tests__"]);
/** Top-level folders that the builder actually packages (mirrors builder.ts file globs). */
const PACKAGED_ROOT_DIRS = new Set(["source", "components", "images", "fonts", "sounds", "data", "locale"]);
const EXCLUDED_PACKAGE_FILES = new Set(["bsconfig.json", "bslint.json", "package.json", "package-lock.json", ".gitignore", "readme.md"]);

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

function collectFilesByExt(rootDir: string, exts: Set<string>, includeTests = false): string[] {
  const results: string[] = [];
  function walk(dir: string): void {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const stat = lstatOrNull(full);
      if (!stat) continue; // gone since the folder was listed: another run may be using it
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        if (!includeTests && IGNORED_SCAN_DIRS.has(entry.name.toLowerCase())) continue;
        if (includeTests && (entry.name === ".git" || entry.name === "node_modules" || entry.name === "dist")) continue;
        walk(full);
      } else {
        const ext = path.extname(entry.name).toLowerCase();
        if (exts.has(ext)) results.push(full);
      }
    }
  }
  walk(rootDir);
  return results;
}

/** Raw-size ceiling for zip estimation; above this the project cannot fit the 4 MB budget anyway. */
const ESTIMATE_RAW_CAP_BYTES = 64 * 1024 * 1024;

function estimateZipBytes(projectDir: string): number {
  const entries: Record<string, Uint8Array> = {};
  const resolved = path.resolve(projectDir);
  let rawTotal = 0;
  function walk(dir: string, depth: number): void {
    if (rawTotal > ESTIMATE_RAW_CAP_BYTES) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const stat = lstatOrNull(full);
      if (!stat) continue; // gone since the folder was listed: another run may be using it
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        if (IGNORED_SCAN_DIRS.has(entry.name.toLowerCase())) continue;
        if (depth === 0 && !PACKAGED_ROOT_DIRS.has(entry.name.toLowerCase())) continue;
        walk(full, depth + 1);
      } else if (stat.isFile()) {
        const lower = entry.name.toLowerCase();
        if (depth === 0 && lower !== "manifest") continue;
        if (EXCLUDED_PACKAGE_FILES.has(lower) || lower.endsWith(".zip") || lower.endsWith(".map")) continue;
        if (/\.(spec|test)\.(bs|brs)$/i.test(lower)) continue;
        rawTotal += stat.size;
        if (rawTotal > ESTIMATE_RAW_CAP_BYTES) return; // already far beyond the 4 MB budget; stop reading
        const rel = normalizePosixPath(path.relative(resolved, full));
        entries[rel] = new Uint8Array(fs.readFileSync(full));
      }
    }
  }
  walk(resolved, 0);
  if (rawTotal > ESTIMATE_RAW_CAP_BYTES) return rawTotal;
  if (Object.keys(entries).length === 0) return 0;
  return zipSync(entries, { level: 6 }).byteLength;
}

export async function checkChannel(projectDirInput: string): Promise<CheckResult> {
  const started = Date.now();
  const projectDir = path.resolve(projectDirInput);
  const checks: CertCheckRuleResult[] = [];
  const diagnostics: DiagnosticItem[] = [];
  let channelTitle = path.basename(projectDir);
  let estimatedBytes = 0;

  if (!fs.existsSync(projectDir) || !fs.statSync(projectDir).isDirectory()) {
    checks.push({
      id: "CERT-PROJECT-EXISTS",
      name: "Project Directory",
      category: "manifest",
      status: "fail",
      message: `Project directory not found: ${projectDir}`,
    });
    return {
      ok: false,
      projectDir,
      channelTitle,
      estimatedZipBytes: 0,
      summary: { passed: 0, warnings: 0, errors: 1, totalChecks: 1 },
      checks,
      diagnostics,
      durationMs: Date.now() - started,
    };
  }

  // 1. Symlink / Junction hygiene
  const symlinkViolations = findSymlinksAndEscapes(projectDir);
  if (symlinkViolations.length > 0) {
    for (const v of symlinkViolations) {
      checks.push({
        id: "CERT-SYMLINK",
        name: "Symlink & Path Escape Guard",
        category: "privacy",
        status: "fail",
        message: v,
      });
    }
  } else {
    checks.push({
      id: "CERT-SYMLINK",
      name: "Symlink & Path Escape Guard",
      category: "privacy",
      status: "pass",
      message: "No symlinks, junctions, or path escapes detected.",
    });
  }

  // 2. Manifest presence & required keys
  const manifest = parseManifestFile(projectDir);
  if (!manifest) {
    checks.push({
      id: "CERT-MANIFEST-EXISTS",
      name: "Manifest File",
      category: "manifest",
      status: "fail",
      message: "Missing required 'manifest' file in channel root.",
      file: "manifest",
    });
  } else {
    if (manifest.entries.title) {
      channelTitle = manifest.entries.title;
    }
    checks.push({
      id: "CERT-MANIFEST-EXISTS",
      name: "Manifest File",
      category: "manifest",
      status: "pass",
      message: `Parsed manifest for '${channelTitle}'.`,
      file: "manifest",
    });

    const missingKeys = REQUIRED_MANIFEST_KEYS.filter(
      (k) => !manifest.entries[k] || manifest.entries[k].trim().length === 0
    );
    if (missingKeys.length > 0) {
      checks.push({
        id: "CERT-MANIFEST-KEYS",
        name: "Required Manifest Keys",
        category: "manifest",
        status: "fail",
        message: `Missing required manifest key(s): ${missingKeys.join(", ")}`,
        file: "manifest",
      });
    } else {
      checks.push({
        id: "CERT-MANIFEST-KEYS",
        name: "Required Manifest Keys",
        category: "manifest",
        status: "pass",
        message: `All ${REQUIRED_MANIFEST_KEYS.length} required Roku manifest keys are set.`,
        file: "manifest",
      });
    }

    // Numeric version check
    const versionKeys = ["major_version", "minor_version", "build_version"];
    const badVersions = versionKeys.filter((k) => {
      const val = manifest.entries[k];
      return val !== undefined && !/^\d+$/.test(val);
    });
    if (badVersions.length > 0) {
      checks.push({
        id: "CERT-MANIFEST-VERSION",
        name: "Manifest Version Format",
        category: "manifest",
        status: "fail",
        message: `Non-numeric version field(s): ${badVersions.join(", ")}`,
        file: "manifest",
      });
    } else {
      checks.push({
        id: "CERT-MANIFEST-VERSION",
        name: "Manifest Version Format",
        category: "manifest",
        status: "pass",
        message: `Version ${manifest.entries.major_version || "?"}.${manifest.entries.minor_version || "?"}.${manifest.entries.build_version || "?"} is valid.`,
        file: "manifest",
      });
    }

    // Since 1 October 2026 certification asks for this version of the SceneGraph callback model.
    const rsg = manifest.entries.rsg_version;
    const rsgOk = rsg !== undefined && Number(rsg) >= 1.3;
    checks.push({
      id: "CERT-RSG-VERSION",
      name: "SceneGraph Version",
      category: "manifest",
      status: rsgOk ? "pass" : "fail",
      message: rsgOk ? `Manifest declares rsg_version=${rsg}.` : `Manifest needs 'rsg_version=1.3' (certification requires it since October 2026; found ${rsg ?? "none"}).`,
      file: "manifest",
      line: manifest.lineNumbers.rsg_version,
    });

    // 3. Actual PNG/JPEG header dimension validation on icons & splash screens
    for (const spec of ASSET_DIMENSION_SPECS) {
      const uri = manifest.entries[spec.key];
      const manifestLine = manifest.lineNumbers[spec.key];
      if (!uri) {
        checks.push({
          id: spec.id,
          name: spec.name,
          category: "assets",
          status: "fail",
          message: `Manifest key '${spec.key}' is not configured.`,
          file: "manifest",
        });
        continue;
      }
      const assetPath = resolvePkgUri(projectDir, uri);
      const assetStat = assetPath ? lstatOrNull(assetPath) : null;
      if (!assetPath || !assetStat || !assetStat.isFile()) {
        checks.push({
          id: spec.id,
          name: spec.name,
          category: "assets",
          status: "fail",
          message: `Referenced asset '${uri}' does not exist.`,
          file: "manifest",
          line: manifestLine,
        });
        continue;
      }
      const dims = readImageDimensions(assetPath);
      const relAsset = normalizePosixPath(path.relative(projectDir, assetPath));
      if (!dims) {
        checks.push({
          id: spec.id,
          name: spec.name,
          category: "assets",
          status: "fail",
          message: `Asset '${relAsset}' is not a valid PNG or JPEG image.`,
          file: relAsset,
        });
      } else if (dims.width !== spec.width || dims.height !== spec.height) {
        checks.push({
          id: spec.id,
          name: spec.name,
          category: "assets",
          status: "fail",
          message: `Asset '${relAsset}' is ${dims.width}x${dims.height} (${dims.format.toUpperCase()}), expected ${spec.width}x${spec.height}.`,
          file: relAsset,
        });
      } else {
        checks.push({
          id: spec.id,
          name: spec.name,
          category: "assets",
          status: "pass",
          message: `${relAsset} verified ${dims.width}x${dims.height} ${dims.format.toUpperCase()}.`,
          file: relAsset,
        });
      }
    }

    // 4. Deep-linking check (manifest + source handler)
    const supportsLaunch = manifest.entries.supports_input_launch === "1";
    const sourceDir = path.join(projectDir, "source");
    const sourceFiles = collectFilesByExt(sourceDir, new Set([".bs", ".brs"]), false);
    let hasContentId = false;
    let hasMediaType = false;
    for (const sf of sourceFiles) {
      const text = readTextFileCapped(sf);
      if (/\bcontentId\b/i.test(text)) hasContentId = true;
      if (/\bmediaType\b/i.test(text)) hasMediaType = true;
    }

    const everyScript = [...sourceFiles, ...collectFilesByExt(path.join(projectDir, "components"), new Set([".bs", ".brs"]), false)].map((f) => readTextFileCapped(f));
    const code = everyScript.map((text) => text.replace(/^\s*'.*$/gm, "")).join("\n");
    const beacon = /signalBeacon\s*\(\s*"AppLaunchComplete"/i.test(code);
    checks.push({
      id: "CERT-LAUNCH-BEACON",
      name: "Launch Beacon",
      category: "api",
      status: beacon ? "pass" : "fail",
      message: beacon ? 'The channel sends the "AppLaunchComplete" beacon.' : 'The channel never calls signalBeacon("AppLaunchComplete") once its home screen is drawn (certification 3.2).',
    });
    const hearsInput = /CreateObject\s*\(\s*"roInput"/i.test(code);
    checks.push({
      id: "CERT-DEEPLINK-INPUT",
      name: "Deep Links While Running",
      category: "deeplink",
      status: hearsInput ? "pass" : "fail",
      message: hearsInput ? "The channel listens to roInput events." : "The channel has no roInput object, so deep links sent while it runs are lost (certification 5.2).",
    });

    if (!supportsLaunch) {
      checks.push({
        id: "CERT-DEEPLINK-MANIFEST",
        name: "Deep-Link Input Launch Flag",
        category: "deeplink",
        status: "fail",
        message: "Manifest is missing 'supports_input_launch=1' required for Roku deep linking.",
        file: "manifest",
      });
    } else {
      checks.push({
        id: "CERT-DEEPLINK-MANIFEST",
        name: "Deep-Link Input Launch Flag",
        category: "deeplink",
        status: "pass",
        message: "Manifest declares supports_input_launch=1.",
        file: "manifest",
        line: manifest.lineNumbers.supports_input_launch,
      });
    }

    if (!hasContentId || !hasMediaType) {
      const missingFields = [!hasContentId ? "contentId" : null, !hasMediaType ? "mediaType" : null]
        .filter(Boolean)
        .join(" & ");
      checks.push({
        id: "CERT-DEEPLINK-HANDLER",
        name: "Deep-Link Source Handler",
        category: "deeplink",
        status: "fail",
        message: `Source code in source/ does not handle required deep-link ${missingFields.includes(",") ? "parameters" : "parameter"}: ${missingFields}.`,
        file: "source/",
      });
    } else {
      checks.push({
        id: "CERT-DEEPLINK-HANDLER",
        name: "Deep-Link Source Handler",
        category: "deeplink",
        status: "pass",
        message: "Verified contentId and mediaType deep-link handling in source/.",
        file: "source/",
      });
    }
  }

  // 5. Texture size cap (<= 2048x2048) across all images
  const allImages = collectFilesByExt(projectDir, new Set([".png", ".jpg", ".jpeg"]), false);
  const oversizedTextures: Array<{ file: string; width: number; height: number }> = [];
  for (const img of allImages) {
    const dims = readImageDimensions(img);
    if (dims && (dims.width > 2048 || dims.height > 2048)) {
      oversizedTextures.push({
        file: normalizePosixPath(path.relative(projectDir, img)),
        width: dims.width,
        height: dims.height,
      });
    }
  }
  if (oversizedTextures.length > 0) {
    for (const tex of oversizedTextures) {
      checks.push({
        id: "CERT-TEXTURE-CAP",
        name: "Texture Dimension Cap (<= 2048x2048)",
        category: "assets",
        status: "fail",
        message: `Image '${tex.file}' is ${tex.width}x${tex.height}, exceeding Roku's 2048x2048 texture memory cap.`,
        file: tex.file,
      });
    }
  } else {
    checks.push({
      id: "CERT-TEXTURE-CAP",
      name: "Texture Dimension Cap (<= 2048x2048)",
      category: "assets",
      status: "pass",
      message: `All ${allImages.length} image texture(s) are within the 2048x2048 cap.`,
    });
  }

  // 6. Package zip size budget (<= 4 MB)
  estimatedBytes = estimateZipBytes(projectDir);
  const maxZipBytes = 4 * 1024 * 1024;
  if (estimatedBytes > maxZipBytes) {
    checks.push({
      id: "CERT-PACKAGE-BUDGET",
      name: "Package Size Budget (<= 4 MB)",
      category: "budget",
      status: "fail",
      message: `Estimated zip size is ${(estimatedBytes / (1024 * 1024)).toFixed(2)} MB, exceeding the 4.00 MB Roku channel store limit.`,
    });
  } else {
    checks.push({
      id: "CERT-PACKAGE-BUDGET",
      name: "Package Size Budget (<= 4 MB)",
      category: "budget",
      status: "pass",
      message: `Estimated zip size is ${(estimatedBytes / 1024).toFixed(1)} KB (well within 4.00 MB budget).`,
    });
  }

  // 7. Deprecated / Private Roku API detection
  const codeFiles = collectFilesByExt(projectDir, new Set([".bs", ".brs"]), false);
  const apiHits: Array<{ file: string; line: number; label: string }> = [];
  for (const cf of codeFiles) {
    const content = readTextFileCapped(cf);
    const lines = content.split(/\r?\n/);
    const rel = normalizePosixPath(path.relative(projectDir, cf));
    for (let i = 0; i < lines.length; i++) {
      const stripped = lines[i].replace(/'.*$/, "");
      for (const rule of DEPRECATED_OR_PRIVATE_APIS) {
        if (rule.pattern.test(stripped)) {
          apiHits.push({ file: rel, line: i + 1, label: rule.label });
        }
      }
    }
  }
  if (apiHits.length > 0) {
    for (const hit of apiHits) {
      checks.push({
        id: "CERT-DEPRECATED-API",
        name: "Deprecated / Private API Guard",
        category: "api",
        status: "fail",
        message: `${hit.label} detected.`,
        file: hit.file,
        line: hit.line,
      });
    }
  } else {
    checks.push({
      id: "CERT-DEPRECATED-API",
      name: "Deprecated / Private API Guard",
      category: "api",
      status: "pass",
      message: `Scanned ${codeFiles.length} source file(s); no deprecated SDK1 or debug stop statements found.`,
    });
  }

  // 8. Privacy leak scan
  const leaks = scanPrivacyLeaks(projectDir);
  if (leaks.length > 0) {
    for (const leak of leaks) {
      checks.push({
        id: "CERT-PRIVACY-LEAK",
        name: "Privacy & Secret Hygiene",
        category: "privacy",
        status: "fail",
        message: `${leak.detail} (${leak.rule}).`,
        file: leak.file,
        line: leak.line,
      });
    }
  } else {
    checks.push({
      id: "CERT-PRIVACY-LEAK",
      name: "Privacy & Secret Hygiene",
      category: "privacy",
      status: "pass",
      message: "No personal user paths, hardcoded passwords, or private keys detected.",
    });
  }

  // 9. BrighterScript compiler + @rokucommunity/bslint diagnostics
  if (symlinkViolations.length === 0) {
    const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "rokukit-check-"));
    const builder = new ProgramBuilder();
    builder.allowConsoleClearing = false;
    try {
      const bslintPluginPath = require.resolve("@rokucommunity/bslint");
      // Build a read-only bslint config in stagingDir: honors project bslint.json rules if present,
      // forces fix=false (rokukit check never mutates source files), and never leaks caller cwd bslint.json.
      const sanitizedLintConfig = path.join(stagingDir, "__rokukit_bslint.json");
      let lintObj: Record<string, unknown> = {};
      const projBslint = path.join(projectDir, "bslint.json");
      const projBslintStat = lstatOrNull(projBslint);
      if (projBslintStat?.isFile()) {
        try {
          const parsed = JSON.parse(readTextFileCapped(projBslint, 256 * 1024)) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            lintObj = { ...(parsed as Record<string, unknown>) };
          }
        } catch {
          // fall back to default rules if project bslint.json has comments/invalid JSON
        }
      }
      lintObj.fix = false;
      fs.writeFileSync(sanitizedLintConfig, JSON.stringify(lintObj), "utf8");

      await builder.run({
        ...safeBrighterScriptOverrides(stagingDir, [bslintPluginPath]),
        cwd: projectDir,
        rootDir: projectDir,
        files: [
          "manifest",
          "source/**/*",
          "components/**/*",
          "!tests/**/*",
          "!**/*.spec.bs",
          "!**/*.spec.brs",
          "!**/*.test.bs",
          "!**/*.test.brs",
        ],
        validate: true,
        copyToStaging: false,
        logLevel: LogLevel.off,
        lintConfig: sanitizedLintConfig,
      } as Record<string, unknown>);

      const rawDiags = builder.getDiagnostics() as unknown as RawBsDiagnostic[];
      let bsErrors = 0;
      let lintErrors = 0;
      let lintWarnings = 0;

      for (const d of rawDiags) {
        const sev = mapSeverity(d.severity);
        const codeStr = String(d.code);
        const isLint = /^(?:BS)?LINT/i.test(codeStr) || String(d.source || "").toLowerCase().includes("bslint");
        const relFile = d.file?.srcPath ? normalizePosixPath(path.relative(projectDir, d.file.srcPath)) : undefined;
        const item: DiagnosticItem = {
          code: codeStr,
          severity: sev,
          message: d.message,
          file: relFile,
          line: d.range ? d.range.start.line + 1 : undefined,
          column: d.range ? d.range.start.character + 1 : undefined,
          source: isLint ? "bslint" : "brighterscript",
        };
        diagnostics.push(item);

        if (isLint) {
          if (sev === "error") lintErrors++;
          else if (sev === "warning") lintWarnings++;
        } else if (sev === "error") {
          bsErrors++;
        }
      }

      checks.push({
        id: "CERT-BSC-COMPILE",
        name: "BrighterScript Compiler Validation",
        category: "compiler",
        status: bsErrors > 0 ? "fail" : "pass",
        message:
          bsErrors > 0
            ? `BrighterScript reported ${bsErrors} compile ${bsErrors === 1 ? "error" : "errors"}.`
            : "BrighterScript compiled channel cleanly with 0 errors.",
      });

      checks.push({
        id: "CERT-BSLINT",
        name: "bslint Static Quality Audit",
        category: "lint",
        status: lintErrors > 0 ? "fail" : lintWarnings > 0 ? "warn" : "pass",
        message:
          lintErrors > 0
            ? `bslint reported ${lintErrors} ${lintErrors === 1 ? "error" : "errors"} and ${lintWarnings} ${lintWarnings === 1 ? "warning" : "warnings"}.`
            : lintWarnings > 0
              ? `bslint reported ${lintWarnings} ${lintWarnings === 1 ? "warning" : "warnings"} and 0 errors.`
              : "bslint passed with 0 errors and 0 warnings.",
      });
    } catch (err) {
      checks.push({
        id: "CERT-BSC-COMPILE",
        name: "BrighterScript Compiler Validation",
        category: "compiler",
        status: "fail",
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      builder.dispose();
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }
  }

  const errors = checks.filter((c) => c.status === "fail").length;
  const warnings = checks.filter((c) => c.status === "warn").length;
  const passed = checks.filter((c) => c.status === "pass").length;

  return {
    ok: errors === 0,
    projectDir,
    channelTitle,
    estimatedZipBytes: estimatedBytes,
    summary: {
      passed,
      warnings,
      errors,
      totalChecks: checks.length,
    },
    checks,
    diagnostics,
    durationMs: Date.now() - started,
  };
}
