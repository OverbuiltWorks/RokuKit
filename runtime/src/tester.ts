import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DiagnosticSeverity, LogLevel, ProgramBuilder } from "brighterscript";
import { runBrsIsolated } from "./brsSandbox";
import { assertNoSymlinksOrEscapes, lstatOrNull, normalizePosixPath, readTextFileCapped, safeBrighterScriptOverrides } from "./security";
import { TestCaseResult, TestRunResult } from "./types";

/** Upper bound on discovered test cases per run (bounded work for hostile projects). */
const MAX_TEST_CASES = 2000;

const HARNESS_BRS = `' RokuKit local BrightScript unit test assertion harness
sub __rkInitState()
    g = GetGlobalAA()
    g.__rkAssertions = 0
    g.__rkFailures = []
end sub

sub assertTrue(cond as dynamic, msg = "Expected condition to be true" as string)
    g = GetGlobalAA()
    g.__rkAssertions = g.__rkAssertions + 1
    if cond <> true then
        g.__rkFailures.Push("assertTrue failed: " + msg)
    end if
end sub

sub assertFalse(cond as dynamic, msg = "Expected condition to be false" as string)
    g = GetGlobalAA()
    g.__rkAssertions = g.__rkAssertions + 1
    if cond <> false then
        g.__rkFailures.Push("assertFalse failed: " + msg)
    end if
end sub

sub assertEqual(actual as dynamic, expected as dynamic, msg = "Values are not equal" as string)
    g = GetGlobalAA()
    g.__rkAssertions = g.__rkAssertions + 1
    if actual <> expected then
        aStr = __rkToStr(actual)
        eStr = __rkToStr(expected)
        g.__rkFailures.Push("assertEqual failed: " + msg + " (actual=" + aStr + ", expected=" + eStr + ")")
    end if
end sub

sub assertContains(haystack as dynamic, needle as dynamic, msg = "Expected substring match" as string)
    g = GetGlobalAA()
    g.__rkAssertions = g.__rkAssertions + 1
    hStr = __rkToStr(haystack)
    nStr = __rkToStr(needle)
    if Instr(1, hStr, nStr) = 0 then
        g.__rkFailures.Push("assertContains failed: " + msg + " ('" + nStr + "' not found in '" + hStr + "')")
    end if
end sub

function __rkToStr(val as dynamic) as string
    if val = invalid then
        return "invalid"
    end if
    t = type(val)
    if t = "roString" or t = "String" then
        return val
    end if
    if t = "roBoolean" or t = "Boolean" then
        if val then return "true"
        return "false"
    end if
    if t = "roInt" or t = "roInteger" or t = "Integer" or t = "roFloat" or t = "Float" or t = "Double" or t = "roDouble" then
        return val.ToStr()
    end if
    return "[" + t + "]"
end function
`;

function walkFiles(dir: string, exts: Set<string>): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const stat = lstatOrNull(full);
    if (!stat) continue; // gone since the folder was listed: another run may be using it
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      out.push(...walkFiles(full, exts));
    } else if (exts.has(path.extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

function discoverTestFunctions(brsFile: string): string[] {
  const content = readTextFileCapped(brsFile);
  const matches: string[] = [];
  const regex = /^\s*(?:sub|function)\s+(Test[A-Za-z0-9_]*)\s*\(\s*\)/gim;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(content)) !== null) {
    matches.push(m[1]);
  }
  return matches;
}

export async function runUnitTests(projectDirInput: string): Promise<TestRunResult> {
  const started = Date.now();
  const projectDir = path.resolve(projectDirInput);
  const allStdout: string[] = [];
  const allStderr: string[] = [];
  const testResults: TestCaseResult[] = [];

  if (!fs.existsSync(projectDir)) {
    return {
      ok: false,
      projectDir,
      summary: { total: 0, passed: 0, failed: 0, assertions: 0 },
      tests: [],
      stdout: [],
      stderr: [],
      durationMs: Date.now() - started,
      error: `Project directory not found: ${projectDir}`,
    };
  }

  try {
    assertNoSymlinksOrEscapes(projectDir);
  } catch (err) {
    return {
      ok: false,
      projectDir,
      summary: { total: 0, passed: 0, failed: 0, assertions: 0 },
      tests: [],
      stdout: [],
      stderr: [],
      durationMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "rokukit-test-"));
  const builder = new ProgramBuilder();
  builder.allowConsoleClearing = false;

  try {
    return await runUnitTestsInStaging(projectDir, stagingDir, builder, started, allStdout, allStderr, testResults);
  } catch (err) {
    return {
      ok: false,
      projectDir,
      summary: { total: 0, passed: 0, failed: 0, assertions: 0 },
      tests: testResults,
      stdout: allStdout,
      stderr: allStderr,
      durationMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    builder.dispose();
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

async function runUnitTestsInStaging(
  projectDir: string,
  stagingDir: string,
  builder: ProgramBuilder,
  started: number,
  allStdout: string[],
  allStderr: string[],
  testResults: TestCaseResult[]
): Promise<TestRunResult> {
  {
    // Transpile source/ and tests/ BrighterScript (.bs) + copy .brs files into staging
    await builder.run({
      ...safeBrighterScriptOverrides(stagingDir, []),
      cwd: projectDir,
      rootDir: projectDir,
      files: [
        "manifest",
        "source/**/*.bs",
        "source/**/*.brs",
        "tests/**/*.bs",
        "tests/**/*.brs",
        // What the code under test reads with ReadAsciiFile("pkg:/...").
        "**/*.{json,txt,csv}",
        "!{node_modules,dist,out}/**/*",
        "!{package,package-lock,bsconfig,bslint,tsconfig}.json",
      ],
      copyToStaging: true,
      sourceMap: false,
      retainStagingDir: true,
      logLevel: LogLevel.off,
    });

    // Note: test files call harness functions (assertEqual etc.), so ignore unknown-function diagnostics in tests/
    const rawDiags = builder.getDiagnostics() as unknown as Array<{
      severity?: DiagnosticSeverity;
      message: string;
      file?: { srcPath?: string };
    }>;
    const sourceErrors = rawDiags.filter((d) => {
        if (d.severity !== DiagnosticSeverity.Error) return false;
        const src = d.file?.srcPath ? normalizePosixPath(path.relative(projectDir, d.file.srcPath)) : "";
        return !src.startsWith("tests/");
      });

    if (sourceErrors.length > 0) {
      return {
        ok: false,
        projectDir,
        summary: { total: 0, passed: 0, failed: 0, assertions: 0 },
        tests: [],
        stdout: [],
        stderr: sourceErrors.map((e) => e.message),
        durationMs: Date.now() - started,
        error: `Source compilation failed with ${sourceErrors.length} ${sourceErrors.length === 1 ? "error" : "errors"}`,
      };
    }

    // Ensure manifest exists in staging so brs preprocessor succeeds
    const stagedManifest = path.join(stagingDir, "manifest");
    if (!fs.existsSync(stagedManifest)) {
      fs.writeFileSync(stagedManifest, "title=RokuKitTest\nmajor_version=1\nminor_version=0\nbuild_version=1\n");
    }

    // Collect non-Main source .brs libraries so unit tests can call channel logic cleanly
    const stagedSourceDir = path.join(stagingDir, "source");
    const libraryBrsFiles = walkFiles(stagedSourceDir, new Set([".brs"])).filter(
      (f) => path.basename(f).toLowerCase() !== "main.brs"
    );

    // Collect test .brs files (transpiled .bs or raw .brs)
    const stagedTestsDir = path.join(stagingDir, "tests");
    const testFiles = walkFiles(stagedTestsDir, new Set([".brs"]));

    // Also copy raw .brs files from project/tests if brighterscript skipped them
    const rawProjectTests = walkFiles(path.join(projectDir, "tests"), new Set([".brs"]));
    for (const rawFile of rawProjectTests) {
      const rel = path.relative(projectDir, rawFile);
      const dest = path.join(stagingDir, rel);
      if (!fs.existsSync(dest)) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(rawFile, dest);
        testFiles.push(dest);
      }
    }

    const harnessPath = path.join(stagingDir, "__rokukit_harness.brs");
    fs.writeFileSync(harnessPath, HARNESS_BRS, "utf8");

    const discoveredCases: Array<{ file: string; relFile: string; fnName: string }> = [];
    for (const tf of testFiles) {
      const relFile = normalizePosixPath(path.relative(stagingDir, tf));
      const fns = discoverTestFunctions(tf);
      for (const fnName of fns) {
        if (discoveredCases.length < MAX_TEST_CASES) discoveredCases.push({ file: tf, relFile, fnName });
      }
    }

    if (discoveredCases.length === 0) {
      return {
        ok: false,
        projectDir,
        summary: { total: 0, passed: 0, failed: 0, assertions: 0 },
        tests: [],
        stdout: [],
        stderr: [],
        durationMs: Date.now() - started,
        error: "No BrightScript test functions (sub Test*()) found under tests/",
      };
    }

    let totalAssertions = 0;

    // Each test runs in a worker of its own, a few at a time; results keep the order of the files.
    const runCase = async (tc: { file: string; relFile: string; fnName: string }, slot: number): Promise<void> => {
      const caseStart = Date.now();
      const runnerPath = path.join(stagingDir, `__rokukit_run_${slot}.brs`);
      const runnerCode = [
        "sub Main()",
        "    __rkInitState()",
        `    ${tc.fnName}()`,
        "    g = GetGlobalAA()",
        '    print "__RK_ASSERT_COUNT__=" + g.__rkAssertions.ToStr()',
        "    if g.__rkFailures.Count() = 0 then",
        '        print "__RK_STATUS__=PASS"',
        "    else",
        "        for each failMsg in g.__rkFailures",
        '            print "__RK_FAIL__=" + failMsg',
        "        end for",
        '        print "__RK_STATUS__=FAIL"',
        "    end if",
        "end sub",
        "",
      ].join("\n");
      fs.writeFileSync(runnerPath, runnerCode, "utf8");

      let passed = false;
      let assertions = 0;
      let failureMessage: string | undefined;
      const userPrints: string[] = [];

      try {
        const exec = await runBrsIsolated([harnessPath, ...libraryBrsFiles, tc.file, runnerPath], stagingDir);
        const caseStdout = exec.stdout;
        const caseStderr = exec.stderr;

        const failures: string[] = [];
        if (exec.error) {
          failures.push(exec.error);
        }
        for (const line of caseStdout) {
          const trimmed = line.trim();
          if (trimmed.startsWith("__RK_ASSERT_COUNT__=")) {
            assertions = parseInt(trimmed.slice("__RK_ASSERT_COUNT__=".length), 10) || 0;
          } else if (trimmed.startsWith("__RK_STATUS__=PASS")) {
            passed = true;
          } else if (trimmed.startsWith("__RK_STATUS__=FAIL")) {
            passed = false;
          } else if (trimmed.startsWith("__RK_FAIL__=")) {
            failures.push(trimmed.slice("__RK_FAIL__=".length));
          } else if (trimmed.length > 0) {
            userPrints.push(trimmed);
            allStdout.push(trimmed);
          }
        }
        if (caseStderr.length > 0) {
          allStderr.push(...caseStderr);
          passed = false;
          failures.push(...caseStderr);
        }
        if (exec.error) {
          passed = false;
          allStderr.push(exec.error);
        }
        if (failures.length > 0) {
          failureMessage = failures.join(" | ");
        }
      } catch (err) {
        passed = false;
        failureMessage = err instanceof Error ? err.message : String(err);
        allStderr.push(failureMessage);
      }

      totalAssertions += assertions;
      testResults[slot] = {
        name: tc.fnName,
        file: tc.relFile,
        passed,
        assertions,
        durationMs: Date.now() - caseStart,
        error: failureMessage,
        output: userPrints,
      };
    };
    let nextCase = 0;
    await Promise.all(
      Array.from({ length: Math.min(4, discoveredCases.length) }, async () => {
        while (nextCase < discoveredCases.length) {
          const slot = nextCase++;
          await runCase(discoveredCases[slot], slot);
        }
      })
    );

    const passedCount = testResults.filter((t) => t.passed).length;
    const failedCount = testResults.length - passedCount;

    return {
      ok: failedCount === 0 && testResults.length > 0,
      projectDir,
      summary: {
        total: testResults.length,
        passed: passedCount,
        failed: failedCount,
        assertions: totalAssertions,
      },
      tests: testResults,
      stdout: allStdout,
      stderr: allStderr,
      durationMs: Date.now() - started,
    };
  }
}
