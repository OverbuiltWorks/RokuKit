# RokuKit Architecture (`v0.1.0`)

## Product Model
`RokuKit` brings an `iSimKit`-style local build, simulate, test, lint, and real-device workflow to Roku development on Windows:
1. **Compile & Package (`rokukit build`):** Compiles BrighterScript (`.bs`/`.brs`/SceneGraph `.xml`) via MIT `brighterscript`, runs strict typechecking, and packs a clean Roku `.zip` channel (rejecting symlinks, zip-slip paths, and personal path leaks).
2. **Certification & Static Audit (`rokukit check`):** Runs `bsc` + `@rokucommunity/bslint` + Roku Channel Store static certification rules (`manifest` fields, FHD/HD splash & icon dimensions, `supports_input_launch=1` deep linking, package/texture size caps, clean-room/privacy hygiene).
3. **Local Windows Simulation & Visual D-Pad Scripting (`rokukit run` & `rokukit test`):** Executes BrightScript logic & SceneGraph/2D rendering locally on Windows via `brs-engine` with deterministic D-pad remote scripts (`up/down/left/right/select/back/play/options/info`), PNG screenshot export, and automated unit/component test execution (`--json` output).
4. **Physical Roku LAN Bridge (`rokukit device`):** Drives any Developer-Mode Roku over LAN via SSDP discovery, ECP (`:8060` keypress/launch/device-info), HTTP Digest Auth Developer Installer (`/plugin_install`, `/plugin_package` hardware `.pkg` signing, `/plugin_inspect` screenshots), and Telnet (`:8085` bounded live crash/debug logs) — never logging passwords or serials.
5. **AI Agent MCP Server (`rokukit mcp`):** Stdio JSON-RPC 2.0 MCP server so local coding agents can build, cert-check, test, screenshot, and deploy Roku channels autonomously.
6. **Native Obsidian Dark Desktop Studio (`src/RokuKit.App`):** `.NET 10` WPF hub with Live Channel Viewport + clickable Roku Remote, Certification Audit, Automated Tests, Physical Roku LAN panel, and 1-Click MCP config copy.

## Repository Layout
- `runtime/` — TypeScript/Node CLI, BrighterScript compiler/bundler, Roku Certification Linter, `brs-engine` runner & visual SceneGraph preview renderer, LAN ECP/HTTP-Digest/Telnet client, stdio MCP server, and exhaustive Node test suite.
- `RokuKit.sln` + `src/RokuKit.Core` + `src/RokuKit.App` + `tests/RokuKit.Tests` — `.NET 10` (`net10.0-windows`) Obsidian Dark WPF Desktop Studio + Core process/device/manifest models & xUnit suite.
- `samples/hello-channel/` — Clean built-in BrighterScript/SceneGraph sample channel used for live smoke & screenshot verification.
