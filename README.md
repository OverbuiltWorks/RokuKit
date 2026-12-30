# RokuKit

**Build and test Roku channels on Windows, before you touch a Roku. Then sideload and debug on the real one in a click.**

RokuKit runs your BrighterScript / SceneGraph channel on your PC at 1080p, checks it against the Channel Store's rules, and connects to the Roku in your living room when you are ready. Free and open source (MIT), from [Overbuilt Works](https://overbuiltworks.com).

![RokuKit Studio: a channel running at 1080p with the SceneGraph inspector open and a node outlined on the screen](docs/screenshots/rokukit-studio-simulator.png)

## What you get

**See your channel instantly.** The simulator runs your channel's own `Main`, scene, timers, animations and Tasks, and keeps it running. Press a key on the remote or on your keyboard and the new picture is there in about 10 ms (measured with the sample channel).

**Save and look.** With *Auto-reload on save*, the channel rebuilds and returns to the screen you were on. If the code does not compile, you see the error and the last good version keeps running.

**Look inside.** The SceneGraph inspector shows the live node tree: ids, bounds, text, state and focus. Select a node and it is outlined on the screen.

**Find certification problems before Roku does.** 19 checks cover the manifest, icon and splash sizes, deep links, launch beacon, package size, deprecated APIs, compiler and lint errors. Test deep links with your own `contentId` and `mediaType`, both at launch and while the channel runs.

**One click to a real Roku.** Rokus in your network appear as cards with the names you gave them. *Build & Sideload* builds the current code, installs it and shows its log, live, with a BrightScript debugger prompt next to it.

**Let your coding agent do it.** The built-in MCP server gives Claude, Cursor and other clients 9 tools to build, check, test, run and sideload channels.

![The Physical Roku tab: a device card, the remote, and the live debug console stopped in the BrightScript debugger](docs/screenshots/rokukit-studio-device.png)

*The Physical Roku tab, here connected to a stand-in device.*

## Get started

You need Windows 10 or 11 (x64), [Node.js 20+](https://nodejs.org) and the [.NET 10 SDK](https://dotnet.microsoft.com/download).

```powershell
cd runtime
npm install
npm run build
cd ..
dotnet build RokuKit.sln -c Release
src\RokuKit.App\bin\Release\net10.0-windows\RokuKit.App.exe
```

The Studio opens with a sample channel running. Choose your own with **Browse...**: the folder that holds your `manifest`.

### Keyboard

Click the simulated screen, then:

| Key | Roku remote |
| --- | --- |
| Arrow keys | Up, Down, Left, Right |
| Enter | OK |
| Esc or Backspace | Back |
| Home | Home (opens the channel again) |
| Space | Play / Pause |
| `*` | Options |
| I | Info |

The same keys drive a real Roku after you click a key in the Physical Roku tab.

### Connect your Roku

1. Turn on developer mode. On the Roku remote press **Home** 3 times, **Up** 2 times, then **Right, Left, Right, Left, Right**, and choose a password.
2. Open **Physical Roku** in the Studio and click your device. If it does not appear, type its address under **Manual IP**.
3. Enter the developer password and click **Build & Sideload**.

If the remote buttons are refused, open *Settings > System > Advanced system settings > Control by mobile apps* on the Roku and allow network access.

## Certification audit

![The certification audit with 19 passed checks](docs/screenshots/rokukit-studio-cert.png)

`rokukit check` runs the same 19 checks on the command line and in CI. It fails with a non-zero exit code when something would be rejected. It finds what can be found without a device; Roku's own review also looks at things such as playback and performance on real hardware.

## Command line

Everything in the Studio is also a command. Add `--json` for output that scripts can read.

```powershell
node runtime/dist/cli.js check samples/hello-channel
node runtime/dist/cli.js test  samples/hello-channel
node runtime/dist/cli.js build samples/hello-channel --out hello-channel.zip
node runtime/dist/cli.js run   samples/hello-channel --contact-sheet
node runtime/dist/cli.js device discover --details
```

| Command | What it does |
| --- | --- |
| `build` | Compiles BrighterScript and writes a clean `.zip` |
| `check` | The certification audit |
| `test` | Runs `sub Test*()` unit tests with `assertEqual`, `assertTrue`, `assertFalse`, `assertContains` |
| `run` | Plays a script of keys and saves screenshots. Time is simulated, so the same script always gives the same pictures |
| `serve-sim` | Keeps one channel running and talks JSON lines on stdin/stdout, for editors and tools. The Studio uses it |
| `party-test` | Plays a channel that phones join, with virtual phones |
| `device` | `discover`, `info`, `keypress`, `launch`, `install`, `screenshot`, `package`, `logs` |
| `sdk`, `cast` | Network and QR code helpers for channels; a desktop app's picture on the TV |
| `mcp` | The MCP server |

Run `node runtime/dist/cli.js --help` for all options.

## MCP server

Copy the configuration from the Studio's **MCP Server** tab, or write it yourself:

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

The 9 tools are `build_channel`, `cert_check`, `run_tests`, `run_channel_script`, `party_test`, `device_info`, `device_install`, `device_keypress` and `device_logs`. They can read and write only inside `ROKUKIT_MCP_ROOTS` (several folders separated by `;`).

## What the simulator does not do

It shows layout, logic and network behaviour, not the speed of a device. Sideload before you release.

- `RowList`, `MarkupGrid`, `Keyboard`, dialogs and some other built-in nodes are drawn as a labelled outline, and the log says so. Nothing is left out silently.
- Pictures are PNG. JPEG, WebP and pictures from the network are reported as not shown.
- One long-running Task at a time runs as on a device. A second one holds up the first until it ends, and `Main` waits while a Task runs.
- Roku's system font may not be redistributed, so the open font Fredoka stands in. Fonts in your package are drawn as they are.
- `try`/`catch` and `continue` are not known to the interpreter.
- Without `--allow-local-net` a simulated channel has no network.

## More

- **Channels that phones join:** `samples/party-channel` is a complete small game, `rokukit sdk <projectDir>` copies the helpers into yours. See [docs/PARTY-PROTOCOL.md](docs/PARTY-PROTOCOL.md).
- **A desktop app on the TV:** [docs/ROKUCAST.md](docs/ROKUCAST.md). It can use an ffmpeg you installed; RokuKit does not include one.
- **How it works inside:** [ARCHITECTURE.md](ARCHITECTURE.md).

| Environment variable | Purpose |
| --- | --- |
| `ROKUKIT_DEV_PASSWORD` | Developer password for `device` commands. Better than `--password`, which other programs can see |
| `ROKUKIT_SIGNING_PASSWORD` | Signing password for `device package` |
| `ROKUKIT_MCP_ROOTS` | Folders the MCP server may use |
| `ROKUKIT_BRS_TIMEOUT_MS` | Time limit for a script that does not answer (default `15000`) |

Packaging a portable copy: keep `RokuKit.App.exe` next to `runtime/` (with `dist`, `assets` and `node_modules`), `sdk/` and `samples/`.

## Security and privacy

- **Passwords:** kept in memory. If you tick *Remember*, the developer password is stored encrypted with Windows DPAPI for your user account, after the Roku has accepted it. Signing passwords are never stored.
- **Names and serial numbers:** the name you gave your Roku is shown in the Studio, and on the command line only with `--local-names`. It never goes through MCP, and RokuKit does not write it to the log. Serial numbers, MAC addresses and ids are left out of every answer and blanked in device logs.
- **Network:** device commands reach local network addresses only. Names are resolved once and checked, and redirects are not followed.
- **Your channel's code:** `bsconfig.json` plugins and scripts are not run. Simulated channels run in a worker with a time limit, see only their own files, and have no network unless you allow this computer's.
- Report a problem to `support@overbuiltworks.com`.

## License

MIT, see [LICENSE](LICENSE) and [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
