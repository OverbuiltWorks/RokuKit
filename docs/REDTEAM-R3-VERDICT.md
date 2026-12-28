# RokuKit (`v0.1.0`) — Red-Team Round 3 Audit & Release Verdict

**Verdict: SHIP**

Independent Round 3 adversarial re-attack of Round 2's 18 fixes, public-release packaging audit, and end-to-end verification of `RokuKit v0.1.0` (`OverbuiltWorks/RokuKit`).

---

## Round 3 Findings Proved & Fixed

Every security finding below was reproduced on Windows before patching and locked down with automated regression tests.

| # | Sev | Finding (Proved) | Fix |
| --- | --- | --- | --- |
| 1 | **P0** | **`bsconfig.json` RCE, SSRF, hang, & file mutation during `check`/`build`/`test`/`run`.** `brighterscript`'s `ProgramBuilder.run` auto-loads `bsconfig.json` from `projectDir` and merges it beneath caller options. Because `require`, `plugins` (in `build`/`test`/`run`), `deploy`, `watch`, `incrementBuildNumber`, `bslibDestinationDir`, and `bslint` `fix` were not explicitly overridden, an untrusted channel's `bsconfig.json` executed arbitrary JS via `"require": ["./evil.js"]` during `rokukit check` and made 2 live HTTP requests via `"deploy": true` bypassing `validateLanHost` (both proved live). | Added `safeBrighterScriptOverrides()` in `runtime/src/security.ts` and applied it in `builder.ts`, `checker.ts`, `tester.ts`, and `simulator.ts` (forcing `require: []`, explicit `plugins`, `deploy: false`, `watch: false`, `createPackage: false`, `incrementBuildNumber: false`, `bslibDestinationDir: "source"`, `outDir`/`stagingFolderPath` pinned to temp `stagingDir`, `fix: false`, `allowConsoleClearing = false`). `checker.ts` writes a sanitized temp `bslint` config with `fix: false` so `rokukit check` is strictly read-only and never inherits caller cwd `bslint.json`. |
| 2 | **P1** | **Dangling NTFS junction bypass in `ROKUKIT_MCP_ROOTS` & `assertSafeOutputPath`.** Both `mcp.ts` (`realpathOfNearestExisting`) and `security.ts` (`assertSafeOutputPath`) gated symlink checks on `fs.existsSync()`, which follows links and returns `false` for dangling symlinks/junctions. A non-admin Windows junction `allowed\dangling-dir -> outside\future-dir` bypassed BOTH checks (proved live). | Added `lstatOrNull()` and `isPathInside()` in `runtime/src/security.ts`. `assertSafeOutputPath()` now inspects the target, all segments under `projectDir`, and dangling ancestors via `lstatSync` directly. `mcp.ts` resolves dangling symlinks/junctions via `readlinkSync` (bounded at 40 hops) before checking `ROKUKIT_MCP_ROOTS`. Also fixed `rel.startsWith("..")` false-rejecting legitimate `..name` entries. |
| 3 | **P1** | **HTTP Digest RFC 7616 `auth-int` binary corruption & multi-challenge parser bugs.** (a) `body.toString("latin1")` passed to `digestHash(..., "utf8")` double-encoded bytes `>= 0x80`, corrupting the entity-body hash for binary `.zip` uploads under `qop="auth-int"` (proved). (b) `pickDigestChallenge` matched `"Digest "` inside quoted realms of earlier schemes (`Basic realm="My Digest Area", Digest ...` -> `realm: undefined`, proved). (c) `parseDigestChallenge` let trailing schemes (`Bearer realm="evil", nonce="evil"`) overwrite Digest parameters (proved). | `digestHash()` now hashes `Buffer` inputs as raw bytes directly. Replaced regex slicing with a quote-aware RFC 7235/7616 challenge parser (`parseAuthChallenges`) in `runtime/src/device.ts` that respects quoted escapes, isolates each scheme, and prioritizes strongest supported algorithm (`SHA-256` > `SHA-256-sess` > `MD5` > `MD5-sess`). |
| 4 | **P1** | **DNS pinning `Host` header loss & double resolution.** `httpRequest` connected to `pinnedIp` without preserving the original validated `Host` header (`localhost` sent `Host: 127.0.0.1:<port>`, proved). `digestHttpRequest` also called `resolveLanHost` twice (probe + authenticated retry), leaving a rebinding window between steps. | `httpRequest` now sets `Host` from the validated original host (preserving `.local`, `localhost`, and bracketed IPv6 `[::1]:port`), and `digestHttpRequest` resolves and pins a single IP across both requests. |
| 5 | **P1** | **Worker thread cleanup race in `brsSandbox.ts`.** `void worker.terminate()` was not awaited before resolving (risking Windows `EBUSY` on immediate temp-dir cleanup and unhandled rejections), and `worker.once("error", ...)` could miss secondary teardown errors. | `brsSandbox.ts` now guards `new Worker`, uses `worker.on("error", ...)`, calls `worker.unref()`, and awaits `worker.terminate().catch(() => 0)` (with a 1.5 s fallback) before resolving on both normal completion and timeout. |
| 6 | **P1** | **Standalone portable packaging UX (`RuntimeCliBridge.cs` & Studio MCP config).** Missing `node` on `PATH` threw a raw `Win32Exception` instead of a clear message; `ResolveNodeExecutable()` checked Program Files before `PATH` (missing nvm/volta/scoop installs); Studio's MCP tab never refreshed `ROKUKIT_MCP_ROOTS` after browsing to a channel outside the workspace root. | `ResolveNodeExecutable()` now checks bundled `<appDir>\node`, then `PATH`, then standard Windows install paths, with `IsNodeAvailable()`. Missing `node` raises an actionable `InvalidOperationException` mentioning Node.js 20+ and `PATH`. Added `McpFraming.CombineAllowedRoots()` and wired Studio to keep `ROKUKIT_MCP_ROOTS` updated on Browse, MCP tab switch, and Copy. |
| 7 | **P2** | **Hardening parity & bounds.** `ManifestParser.cs` JPEG scan did not stop on `SOS` (`0xDA`) / `EOI` (`0xD9`) or reject `0x0` dimensions; `manifest.ts`/`checker.ts` followed symlinks on `manifest`/asset stat; `builder.ts` `collectPackableFiles` lacked a raw-byte cap; `cli.ts` `parseArgs` wrote to a normal `{}` object; `redactSecrets` skipped XML tags with attributes; `mcp.ts` oversized-frame errors could bypass the async write queue; `RuntimeCliBridge.cs` timeout teardown awaited pipe readers without a safety timeout. | Fixed all seven in `ManifestParser.cs`, `manifest.ts`, `checker.ts`, `builder.ts` (128 MB cap), `cli.ts` (`Object.create(null)`), `security.ts`, `mcp.ts`, and `RuntimeCliBridge.cs` (3 s `.WaitAsync` guard on pipe drain after process-tree kill). |

---

## Verification of Round 2 Fixes & Public-Release Polish

- **`WindowsJobObject.cs` & `RuntimeCliBridge.cs`:** Verified on x64 Windows that `Marshal.SizeOf<JobObjectExtendedLimitInformationStruct>() == 144` (exact Win32 x64 ABI), `CreateJobObjectW` + `SetInformationJobObject(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE)` succeeds, and `AssignProcessToJobObject` returns `true` for live child processes. Verified `--name=value` escaping through `ProcessStartInfo.ArgumentList` with spaces, quotes, backslashes, trailing backslash, and `=`, and verified stale parent `ROKUKIT_DEV_PASSWORD` / `ROKUKIT_SIGNING_PASSWORD` are scrubbed from child environments.
- **Portable Layout (`<appDir>\RokuKit.App.exe`, `<appDir>\runtime\dist\cli.js`, `<appDir>\samples\hello-channel\`):** Verified `ResolveCliScriptPath` and `ResolveDefaultSampleChannel` resolve relative to `AppContext.BaseDirectory` first and fall back cleanly in dev trees.
- **Public-Release Files & Copy:** Created `LICENSE` (MIT, Overbuilt Works) and `THIRD-PARTY-NOTICES.md` (documenting all permissive deps and explicit **MIT license election** for dual-licensed transitive `jszip`). Polished `README.md`, `ARCHITECTURE.md`, and `CLAUDE.md` (removed unrelated reference, corrected `brs-engine` -> `brs`, documented portable zip layout and security boundaries in plain engineering English).

---

## Final Gate Results

| Gate | Result |
| --- | --- |
| `runtime`: `npm run build` | **0 TypeScript errors** |
| `runtime`: `npm test` | **37/37 PASS** (18 baseline + 14 R2 + 5 R3) |
| `.NET`: `dotnet build RokuKit.sln -c Release` | **0 warnings, 0 errors** |
| `.NET`: `dotnet test RokuKit.sln -c Release --no-build` | **74/74 PASS** (40 baseline + 28 R2 + 6 R3) |
| **Combined automated tests** | **111/111 PASS (100%)** |
| Live CLI `check samples/hello-channel` | **16/16 PASS** (0 warnings, 0 errors) |
| Live CLI `build` / `test` / `run` (`samples/hello-channel`) | **PASS** (10 files / 12.8 KB; 4/4 tests, 22 assertions; 1280x720 frame rendered) |
| Orphan `node.exe` / `RokuKit.App.exe` processes | **0** |
| License audit (281 npm pkgs + test-only NuGet) | **0 GPL/LGPL-only deps** (`jszip` dual-licensed `MIT OR GPL-3.0-or-later`, MIT elected) |
| Privacy & secret sweep (tracked repo) | **0 personal names, paths, emails, serials, or secrets** |
