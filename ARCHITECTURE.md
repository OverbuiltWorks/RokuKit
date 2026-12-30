# RokuKit Architecture (`v0.2.0`)

## Product Model

RokuKit provides a local Windows build, simulation, certification audit, unit test, and LAN hardware workflow for Roku channels:

1. **Compile & Package (`rokukit build`):** Compiles BrighterScript (`.bs`, `.brs`, SceneGraph `.xml`) via `brighterscript`, enforces 0 compile errors, blocks symlinks/junctions, zip-slip paths, and personal path/secret leaks, and writes a Roku `.zip` package with `fflate`.
2. **Certification & Static Audit (`rokukit check`):** Runs `brighterscript` + `@rokucommunity/bslint` + static Roku Channel Store checks (`manifest` keys/versions, FHD/HD splash & icon header pixel dimensions, `supports_input_launch=1` deep linking, texture/package caps, deprecated APIs, symlink guard, and privacy scan).
3. **Local Windows Simulation & Unit Tests (`rokukit run` & `rokukit test`):** Executes BrightScript logic in an isolated timed worker thread via `brs`, runs the whole channel (`live.ts`) and draws its scene as deterministic 720p/1080p PNG frames from D-pad scripts (`up/down/left/right/select/back/play/options/info/wait/deeplink/screenshot/assert-text`), and runs BrightScript unit tests with structured `--json` output.
4. **Physical Roku LAN Bridge (`rokukit device`):** Drives Developer-Mode Roku hardware on the local LAN via SSDP discovery, ECP (`:8060`), RFC 7616 HTTP Digest Auth (`/plugin_install`, `/plugin_package`, `/plugin_inspect`), and bounded Telnet (`:8085`) log capture, with DNS pinning and secret/serial redaction.
5. **Stdio MCP Server (`rokukit mcp`):** Bounded newline-delimited JSON-RPC 2.0 stdio server with `ROKUKIT_MCP_ROOTS` path confinement for local coding agents.
6. **Windows Desktop Studio (`src/RokuKit.App`):** Native `.NET 10` WPF UI with live simulated viewport, clickable Roku remote, certification checklist, unit test runner, LAN hardware panel, Windows Job Object child lifecycle management, and 1-click MCP config copy.

7. **Party tests (`rokukit party-test`):** Virtual phones (`party.ts`), a reference relay (`partyRelay.ts`) and a live channel play a game over real HTTP and WebSocket connections on this computer.
8. **RokuCast (`cast.ts`, `castMux.ts`, `sdk/RokuCast*`):** H.264 and AAC from a desktop app become an HLS stream on the LAN, which a SceneGraph component finds, pairs with and plays.

## The live simulator

A channel runs in a worker thread, so it can be stopped at any time:

- `live.ts` compiles the channel, starts the worker and gives the caller keys, time, frames and logs.
- `liveWorker.ts` runs `Main` with the `brs` interpreter. `brsNative.ts` adds what the interpreter lacks and corrects where it differs from a device (unescaped JSON, chained calls that ran twice, reading a property of `invalid`).
- `liveWorld.ts` holds time and threads. The interpreter is synchronous, so keys, timers, scene callbacks, network answers and tasks happen while the channel waits. Without a network, time is simulated and jumps from event to event.
- `liveNodes.ts` is SceneGraph: typed fields that copy arrays, observers, focus, `Timer`, `Task`, `Animation`, `Video`, and the renderer. `liveDraw.ts` is `roScreen`, `roBitmap` and fonts. Both draw with `raster.ts` and `font.ts`.
- `serveSim.ts` is `rokukit serve-sim`: one `LiveChannel` that stays running behind JSON lines on stdin and stdout. It moves simulated time along with real time, so timers and animations go on by themselves. A new version of the channel takes over only after it has compiled and started.
- `frameDelta.ts` finds the rectangles that changed between two pictures. Only those are sent, and nothing is drawn while no script, timer or message has run (`World.activity`).
- `liveNet.ts` is `roUrlTransfer`, sockets, hashes and the registry. It cannot open a connection: it asks `netBroker.ts` in the main thread, which refuses everything by default and allows loopback only when switched on.

Channels without a `Main` that shows a screen, but with `createNavigationState` and `handleRemoteKey`, still get the simple preview of v0.1 (`renderer.ts`); results say which one was used (`engine`).

## How the Studio stays live

- `SimServeClient` (Core) owns the `serve-sim` process, matches answers to requests, and turns frame rectangles into BGRA for a `WriteableBitmap`. The key history is kept only to return to the same screen after a reload and for contact sheets.
- `ChannelWatcher` waits until an editor has finished writing, and ignores build output.
- `RokuDebugConsole` holds the TCP connection to port 8085: lines as they come, the debugger's prompt without a line end, and commands. `DeviceLogSanitizer` blanks serial numbers and ids first, by the rules of `redactSecrets`.
- `RokuEcpClient` sends remote keys and launches over an open connection. It connects only to the address that `LanHostValidator` has checked.
- `StudioSettingsStore` keeps the last channel and device in `%LOCALAPPDATA%\RokuKit\studio.json`, and developer passwords only as DPAPI data of the current user.
- Installing, screenshots, packaging, builds, audits and tests still run as single commands through `RuntimeCliBridge`.

## Repository Layout

- `runtime/` — TypeScript/Node CLI, BrighterScript compiler/packager, certification auditor, isolated `brs` worker runner & SceneGraph preview renderer, LAN ECP/HTTP-Digest/Telnet client, stdio MCP server, and Node test suite.
- `RokuKit.sln`, `src/RokuKit.Core`, `src/RokuKit.App`, `tests/RokuKit.Tests` — `.NET 10` (`net10.0-windows`) WPF Desktop Studio, Core bridge/validators/Job Object wrapper, and xUnit test suite.
- `sdk/` — BrighterScript and SceneGraph files for channels, copied in by `rokukit sdk`.
- `samples/hello-channel/` — Built-in BrighterScript/SceneGraph sample channel used for smoke checks and tests. `samples/party-channel/` is a game that phones join, `samples/cast-player/` plays a RokuCast stream.
