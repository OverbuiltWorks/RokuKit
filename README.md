# RokuKit (`v0.2.0`)

Local Windows build, simulation, certification audit, and LAN hardware studio for Roku BrighterScript and SceneGraph channels. Published by [Overbuilt Works](https://overbuiltworks.com).

![RokuKit Desktop Studio showing the 1080p SceneGraph visual simulator viewport, clickable Roku remote, and live simulation trace](docs/screenshots/rokukit-studio-simulator.png)

*RokuKit Studio (`v0.2.0`): live 1080p SceneGraph visual simulator, clickable Roku remote, certification audit, BrightScript unit tests, LAN hardware bridge, and MCP server.*

## What It Does

- **Build & Package (`rokukit build`):** Compiles BrighterScript (`.bs`, `.brs`, SceneGraph `.xml`) with `brighterscript`, requires 0 compile errors, blocks symlinks/junctions, zip-slip paths, and personal path/secret leaks, and writes a Roku `.zip` archive via `fflate`.
- **Certification Audit (`rokukit check`):** Runs `brighterscript`, `@rokucommunity/bslint`, and static Roku Channel Store checks:
  - Required `manifest` keys and numeric version fields (`major_version`, `minor_version`, `build_version`)
  - Bounded header reads for PNG/JPEG pixel dimensions on FHD/HD icons (`540x405`, `290x218`) and splash screens (`1920x1080`, `1280x720`)
  - Texture dimension cap (`<= 2048x2048`) and package zip size budget (`<= 4 MB`)
  - Deep-link manifest flag (`supports_input_launch=1`) and `contentId` / `mediaType` handling in `source/`
  - Deprecated SDK1 APIs, stray `stop` statements, symlink/junction escapes, and personal path/secret scans
- **Local BrightScript Unit Tests (`rokukit test`):** Transpiles BrighterScript and runs `sub Test*()` cases locally on Windows in an isolated worker thread via `brs`, with `assertEqual`, `assertTrue`, `assertFalse`, and `assertContains`.
- **SceneGraph Visual Simulator (`rokukit run`):** Runs the channel's own `Main`, builds its scene and draws it at up to 1080p: PNG sprites with alpha, tint, scale, rotation and mirroring, nine-patch cards, the channel's TrueType fonts, animations, timers and Task nodes, or `roScreen` drawing. Driven by D-pad scripts (`up`, `down`, `left`, `right`, `select`, `back`, `play`, `options`, `info`, `wait`, `deeplink`, `screenshot`, `assert-text`). `--contact-sheet` puts all frames on one page. Reports script errors with file and line, and text that is cut off, overlaps or leaves the safe area. Time is simulated, so the same script gives the same pictures.
- **Party tests (`rokukit party-test`):** Plays a channel that hosts phones: several virtual phones join, answer, vote, tap, draw, drop out and come back over a relay on this computer, while TV frames are captured.
- **Network SDK for channels (`sdk/`, `rokukit sdk`):** BrighterScript for HTTP with JSON, a long-poll room host, WebSocket (RFC 6455) over `roStreamSocket`, LAN discovery, and QR codes made on the TV.
- **RokuCast (`rokukit cast`, `RokuCastBridge`, `RokuCastPlayer`):** Streams the picture and sound of a desktop app to a Roku TV on the LAN, with pairing code and remote keys back.
- **Physical Roku LAN Bridge (`rokukit device`):** Talks to Developer-Mode Roku devices on the local LAN using SSDP discovery, ECP (`:8060`), RFC 7616 HTTP Digest Auth (`/plugin_install`, `/plugin_inspect`, `/plugin_package`), and bounded Telnet `:8085` log capture.
- **Stdio MCP Server (`rokukit mcp`):** JSON-RPC 2.0 stdio server exposing `build_channel`, `cert_check`, `run_tests`, `run_channel_script`, `party_test`, `device_info`, `device_install`, `device_keypress`, and `device_logs`.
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
    assets/
    node_modules/
  sdk/
  samples/
    hello-channel/
```

`RokuKit.App.exe` resolves `runtime\dist\cli.js` and `samples\hello-channel\` relative to its own executable directory first, then falls back to walking parent directories in source checkouts. If `node` is not installed or not on `PATH`, RokuKit reports that explicitly instead of failing with a raw OS error.

## What the simulator does not do

It shows layout, logic and network behaviour, not the speed of a device. Before a release, sideload the channel (`rokukit device install`).

- Nodes such as `RowList`, `MarkupGrid`, `Keyboard` and dialogs are drawn as a labelled outline, and the run reports them. Frames never quietly leave something out.
- Pictures are PNG. JPEG and WebP are reported as not shown.
- One long-running Task at a time runs as on a device. A second one started meanwhile holds up the first until it ends, and the run says so. `Main` waits as well while a Task runs: a channel whose Task never ends should also listen to `roInput` in that Task.
- System fonts look different: Roku's own font may not be redistributed, so the open font Fredoka stands in. Fonts in the package are drawn as they are.
- `try`/`catch` and `continue` are not known to the interpreter.

## Channels that phones join

```powershell
node runtime/dist/cli.js sdk <projectDir>
node runtime/dist/cli.js party-test samples/party-channel --script samples/party-channel/tests/party.json
```

`sdk` copies `rokukit-net.bs`, `rokukit-qr.bs`, `RkQr` and a few shapes into a channel; `--check` tells whether they are up to date. The messages between TV, relay and phones are in [docs/PARTY-PROTOCOL.md](docs/PARTY-PROTOCOL.md). `samples/party-channel` is a complete small game.

## A desktop app on the TV

See [docs/ROKUCAST.md](docs/ROKUCAST.md). H.264 and AAC come from the app itself, or from an ffmpeg you installed; RokuKit does not include ffmpeg.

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

- **No network for simulated channels:** every connection fails unless you pass `--allow-local-net`. Then a channel reaches this computer only (loopback); LAN, internet and metadata addresses stay refused, redirects are not followed, and broadcasts stay on this computer. `--map-host api.example.com=http://127.0.0.1:8787` leads a name to a server here; it cannot point anywhere else. `party-test` works this way.

- **LAN-only device access:** Refuses public IPs, cloud metadata ranges (`169.254.0.0/16`, `*.internal`), `0.0.0.0/8`, link-local IPv6 (`fe80::/10`), and encoded/mapped SSRF bypasses. `.local` hostnames are resolved via `resolveLanHost`, every address is checked, and sockets connect to the pinned IP while preserving the HTTP `Host` header. HTTP redirects are never followed.
- **No untrusted project code execution during build/check:** `bsconfig.json` `require`, `plugins`, `deploy`, `watch`, `incrementBuildNumber`, and `bslint` auto-fix are disabled by RokuKit when invoking BrighterScript.
- **Process isolation:** BrightScript runs inside a timed worker thread (`worker.terminate()` on timeout). Studio child processes run in a Windows `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object so no `node.exe` process is orphaned on exit or crash.
- **Privacy:** Developer and signing passwords stay in memory / child environment variables only and are redacted from errors. Device serial numbers, MACs, UDNs, and user-chosen device names are stripped or redacted.

## License

MIT — see [LICENSE](LICENSE) and [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
Published by [Overbuilt Works](https://overbuiltworks.com) (`support@overbuiltworks.com`).
