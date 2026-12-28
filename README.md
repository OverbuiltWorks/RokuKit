# RokuKit (`v0.1.0`)

Local Windows development, simulation, certification-audit, and physical-device LAN studio for Roku BrighterScript / SceneGraph channels — published by Overbuilt Works.

## Capabilities

- **Build & Package (`rokukit build`):** Compiles BrighterScript (`.bs` / `.brs` / SceneGraph `.xml`) via `brighterscript`, enforces `0` compile errors, blocks symlinks/junctions, zip-slip paths, and personal path leaks, and outputs a clean Roku `.zip`.
- **Certification Audit (`rokukit check`):** Runs `brighterscript` diagnostics, `@rokucommunity/bslint`, and Roku Channel Store static certification checks:
  - Required `manifest` keys and numeric version fields
  - Actual PNG/JPEG header pixel dimensions for FHD/HD icons (`540x405`, `290x218`) and splash screens (`1920x1080`, `1280x720`)
  - Texture size cap (`<= 2048x2048`) and package zip size budget (`<= 4 MB`)
  - Deep-linking checks (`supports_input_launch=1` + `contentId` / `mediaType` handling)
  - Deprecated SDK1 API & debug `stop` detection, symlink guard, and privacy/secret scan
- **Local BrightScript Unit Tests (`rokukit test`):** Transpiles BrighterScript and runs unit tests locally on Windows via the embedded `brs` interpreter with `assertEqual`, `assertTrue`, `assertFalse`, and `assertContains`.
- **SceneGraph Visual Simulator & D-Pad Runner (`rokukit run`):** Executes BrightScript navigation & deep-link logic with deterministic D-pad scripts (`up`, `down`, `left`, `right`, `select`, `back`, `play`, `options`, `info`, `wait`, `deeplink`, `screenshot`, `assert-text`) and exports crisp 720p/1080p PNG frames.
- **Physical Roku LAN Bridge (`rokukit device`):** Drives Developer-Mode Roku devices on your local LAN via SSDP discovery, ECP (`:8060`), HTTP Digest Auth (`/plugin_install`, `/plugin_inspect`, `/plugin_package`), and bounded Telnet `:8085` debug logs. Strictly restricts connections to RFC1918 LAN / loopback hosts and never persists passwords or logs serial numbers.
- **Stdio MCP Server (`rokukit mcp`):** JSON-RPC 2.0 stdio server exposing `build_channel`, `cert_check`, `run_tests`, `run_channel_script`, `device_info`, `device_install`, `device_keypress`, and `device_logs`.
- **Windows Desktop Studio (`src/RokuKit.App`):** Native `.NET 10` WPF Obsidian Dark studio with live 16:9 simulated viewport, clickable Roku remote, certification checklist, unit test runner, LAN hardware panel, and 1-click MCP config copy.

## Quick Start

### 1. Build & Test the Node Runtime CLI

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

### 3. Build & Test the .NET 10 Desktop Studio

```powershell
dotnet build RokuKit.sln -c Release
dotnet test RokuKit.sln -c Release --no-build
```

Launch `src\RokuKit.App\bin\Release\net10.0-windows\RokuKit.App.exe` to open the desktop studio.

## MCP Configuration

```json
{
  "mcpServers": {
    "rokukit": {
      "command": "node",
      "args": ["<path-to-RokuKit>/runtime/dist/cli.js", "mcp"],
      "env": { "ROKUKIT_MCP_ROOTS": "<path-to-your-channels>" }
    }
  }
}
```

Every MCP tool path (`projectDir`, `outZip`, `outDir`, `zipPath`) must resolve inside `ROKUKIT_MCP_ROOTS` (separate multiple folders with `;` on Windows). When unset, the server's working directory is the only allowed root.

## Environment Variables

| Variable | Purpose |
| --- | --- |
| `ROKUKIT_DEV_PASSWORD` | Roku developer password. Preferred over `--password`, which is visible to other processes. |
| `ROKUKIT_SIGNING_PASSWORD` | Hardware signing password for `device package`. |
| `ROKUKIT_MCP_ROOTS` | Folders the MCP server may read and write. |
| `ROKUKIT_BRS_TIMEOUT_MS` | Time limit per BrightScript run in `test` / `run` (default 15000). |

## License

MIT — Published by Overbuilt Works (`support@overbuiltworks.com`).
