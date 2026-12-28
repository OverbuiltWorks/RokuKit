# RokuKit Architecture (`v0.1.0`)

## Product Model

RokuKit provides a local Windows build, simulation, certification audit, unit test, and LAN hardware workflow for Roku channels:

1. **Compile & Package (`rokukit build`):** Compiles BrighterScript (`.bs`, `.brs`, SceneGraph `.xml`) via `brighterscript`, enforces 0 compile errors, blocks symlinks/junctions, zip-slip paths, and personal path/secret leaks, and writes a Roku `.zip` package with `fflate`.
2. **Certification & Static Audit (`rokukit check`):** Runs `brighterscript` + `@rokucommunity/bslint` + static Roku Channel Store checks (`manifest` keys/versions, FHD/HD splash & icon header pixel dimensions, `supports_input_launch=1` deep linking, texture/package caps, deprecated APIs, symlink guard, and privacy scan).
3. **Local Windows Simulation & Unit Tests (`rokukit run` & `rokukit test`):** Executes BrightScript logic in an isolated timed worker thread via `brs`, renders deterministic 720p/1080p PNG frames from D-pad scripts (`up/down/left/right/select/back/play/options/info/wait/deeplink/screenshot/assert-text`), and runs BrightScript unit tests with structured `--json` output.
4. **Physical Roku LAN Bridge (`rokukit device`):** Drives Developer-Mode Roku hardware on the local LAN via SSDP discovery, ECP (`:8060`), RFC 7616 HTTP Digest Auth (`/plugin_install`, `/plugin_package`, `/plugin_inspect`), and bounded Telnet (`:8085`) log capture, with DNS pinning and secret/serial redaction.
5. **Stdio MCP Server (`rokukit mcp`):** Bounded newline-delimited JSON-RPC 2.0 stdio server with `ROKUKIT_MCP_ROOTS` path confinement for local coding agents.
6. **Windows Desktop Studio (`src/RokuKit.App`):** Native `.NET 10` WPF UI with live simulated viewport, clickable Roku remote, certification checklist, unit test runner, LAN hardware panel, Windows Job Object child lifecycle management, and 1-click MCP config copy.

## Repository Layout

- `runtime/` — TypeScript/Node CLI, BrighterScript compiler/packager, certification auditor, isolated `brs` worker runner & SceneGraph preview renderer, LAN ECP/HTTP-Digest/Telnet client, stdio MCP server, and Node test suite.
- `RokuKit.sln`, `src/RokuKit.Core`, `src/RokuKit.App`, `tests/RokuKit.Tests` — `.NET 10` (`net10.0-windows`) WPF Desktop Studio, Core bridge/validators/Job Object wrapper, and xUnit test suite.
- `samples/hello-channel/` — Built-in BrighterScript/SceneGraph sample channel used for smoke checks and tests.
