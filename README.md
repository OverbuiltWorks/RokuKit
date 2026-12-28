# RokuKit (`v0.1.0`)

Local Windows build, simulation, certification audit, and LAN hardware studio for Roku BrighterScript and SceneGraph channels. Published by Overbuilt Works.

## What It Does

- **Build & Package (`rokukit build`):** Compiles BrighterScript (`.bs`, `.brs`, SceneGraph `.xml`) with `brighterscript`, requires 0 compile errors, blocks symlinks/junctions, zip-slip paths, and personal path/secret leaks, and writes a Roku `.zip` archive via `fflate`.
- **Certification Audit (`rokukit check`):** Runs `brighterscript`, `@rokucommunity/bslint`, and static Roku Channel Store checks:
  - Required `manifest` keys and numeric version fields (`major_version`, `minor_version`, `build_version`)
  - Bounded header reads for PNG/JPEG pixel dimensions on FHD/HD icons (`540x405`, `290x218`) and splash screens (`1920x1080`, `1280x720`)
  - Texture dimension cap (`<= 2048x2048`) and package zip size budget (`<= 4 MB`)
  - Deep-link manifest flag (`supports_input_launch=1`) and `contentId` / `mediaType` handling in `source/`
  - Deprecated SDK1 APIs, stray `stop` statements, symlink/junction escapes, and personal path/secret scans
- **Local BrightScript Unit Tests (`rokukit test`):** Transpiles BrighterScript and runs `sub Test*()` cases locally on Windows in an isolated worker thread via `brs`, with `assertEqual`, `assertTrue`, `assertFalse`, and `assertContains`.
- **SceneGraph Visual Simulator (`rokukit run`):** Executes BrightScript navigation and deep-link handlers with scripted D-pad actions (`up`, `down`, `left`, `right`, `select`, `back`, `play`, `options`, `info`, `wait`, `deeplink`, `screenshot`, `assert-text`) and writes 720p or 1080p PNG frames.
- **Physical Roku LAN Bridge (`rokukit device`):** Talks to Developer-Mode Roku devices on the local LAN using SSDP discovery, ECP (`:8060`), RFC 7616 HTTP Digest Auth (`/plugin_install`, `/plugin_inspect`, `/plugin_package`), and bounded Telnet `:8085` log capture.
- **Stdio MCP Server (`rokukit mcp`):** JSON-RPC 2.0 stdio server exposing `build_channel`, `cert_check`, `run_tests`, `run_channel_script`, `device_info`, `device_install`, `device_keypress`, and `device_logs`.
- **Windows Desktop Studio (`src/RokuKit.App`):** Native `.NET 10` WPF app with a 16:9 simulated viewport, clickable Roku remote, certification checklist, unit test runner, LAN hardware tab, and 1-click MCP config copy.

## Prerequisites

- Windows 10/11 (x64)
- **Node.js 20+** on `PATH` (used by both the CLI and Desktop Studio)
- **.NET 10 SDK** (only required when building from source; portable releases bundle or target the .NET 10 Windows Desktop runtime)

## Quick Start (From Source)

### 1. Build and Test the Node Runtime CLI

```powershell
cd runtime
npm install
npm run build
npm test
```

### 2. Run CLI Commands Against the Included Sample Channel

```powershell
node runtime/dist/cli.js check samples/hello-channel
node runtime/dist/cli.js test samples/hello-channel
node runtime/dist/cli.js build samples/hello-channel --out samples/hello-channel/dist/hello-channel.zip
node runtime/dist/cli.js run samples/hello-channel --out-dir samples/hello-channel/dist/sim-frames
```

### 3. Build and Test the .NET 10 Desktop Studio

```powershell
dotnet build RokuKit.sln -c Release
dotnet test RokuKit.sln -c Release --no-build
```

Run `src\RokuKit.App\bin\Release\net10.0-windows\RokuKit.App.exe` to open the desktop studio.

## Standalone Portable Release Layout

When packaged as a standalone zip, keep this layout intact:

```text
RokuKit/
  RokuKit.App.exe
  runtime/
    dist/cli.js
    node_modules/
  samples/
    hello-channel/
```

`RokuKit.App.exe` resolves `runtime\dist\cli.js` and `samples\hello-channel\` relative to its own executable directory first, then falls back to walking parent directories in source checkouts. If `node` is not installed or not on `PATH`, RokuKit reports that explicitly instead of failing with a raw OS error.

## MCP Configuration

```json
{
  "mcpServers": {
    "rokukit": {
      "command": "node",
      "args": ["<path-to-RokuKit>/runtime/dist/cli.js", "mcp"],
      "env": {
        "ROKUKIT_MCP_ROOTS": "<path-to-your-channels>"
      }
    }
  }
}
```

Every MCP path argument (`projectDir`, `outZip`, `outDir`, `zipPath`) must resolve—after following symlinks and NTFS junctions, including dangling ones—inside `ROKUKIT_MCP_ROOTS` (separate multiple folders with `;` on Windows). When unset, only the MCP server's working directory is allowed. The Studio's MCP tab keeps `ROKUKIT_MCP_ROOTS` updated with both the active channel folder and workspace root.

## Environment Variables

| Variable | Purpose |
| --- | --- |
| `ROKUKIT_DEV_PASSWORD` | Roku developer password. Preferred over `--password` so the secret does not appear in process command lines. |
| `ROKUKIT_SIGNING_PASSWORD` | Hardware signing password for `device package`. |
| `ROKUKIT_MCP_ROOTS` | Semicolon-delimited folders the MCP server is permitted to read and write. |
| `ROKUKIT_BRS_TIMEOUT_MS` | Per-run BrightScript worker timeout in milliseconds (default `15000`, clamped `250..600000`). |

## Security Boundaries

- **LAN-only device access:** Refuses public IPs, cloud metadata ranges (`169.254.0.0/16`, `*.internal`), `0.0.0.0/8`, link-local IPv6 (`fe80::/10`), and encoded/mapped SSRF bypasses. `.local` hostnames are resolved via `resolveLanHost`, every address is checked, and sockets connect to the pinned IP while preserving the HTTP `Host` header. HTTP redirects are never followed.
- **No untrusted project code execution during build/check:** `bsconfig.json` `require`, `plugins`, `deploy`, `watch`, `incrementBuildNumber`, and `bslint` auto-fix are disabled by RokuKit when invoking BrighterScript.
- **Process isolation:** BrightScript runs inside a timed worker thread (`worker.terminate()` on timeout). Studio child processes run in a Windows `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object so no `node.exe` process is orphaned on exit or crash.
- **Privacy:** Developer and signing passwords stay in memory / child environment variables only and are redacted from errors. Device serial numbers, MACs, UDNs, and user-chosen device names are stripped or redacted.

## License

MIT — see [LICENSE](LICENSE) and [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
Published by Overbuilt Works (`support@overbuiltworks.com`).
