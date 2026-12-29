# RokuCast

RokuCast shows the live picture and sound of a desktop program (Electron, Three.js, Node) on a Roku TV in the same network. The TV decodes with its own hardware and sends the keys of its remote back.

- Computer: `RokuCastBridge` in `runtime/src/cast.ts`. Only Node built-ins, no side effects on import, so it bundles into an Electron main process.
- TV: the SceneGraph component `RokuCastPlayer` in `sdk/`.
- Example channel: `samples/cast-player`.

## Try it

```
rokukit cast --test-pattern --name "My show"
```

This prints a four-letter code and an address, then every key and state that comes from the TV. Start `samples/cast-player` on the TV, choose the computer and enter the code. `--input "-re -i film.mp4"` sends anything ffmpeg can read. `rokukit cast --help` lists the options.

The first time, the firewall of the computer may ask whether Node or your program may use the network. Allow it for private networks: TCP and UDP port 47820.

## On the computer

```js
// Or bundle runtime/src/cast.ts into your main process with esbuild.
const { RokuCastBridge } = require("./runtime/dist/cast.js");

const bridge = new RokuCastBridge({
  name: "My show",                       // what the TV lists; never taken from the computer or the user
  onCode: (code) => showCode(code),      // four letters for people to enter on the TV
  onKey: (key, press) => remote(key, press),
  onConnect: () => startEncoder(),
  onDisconnect: (why) => stopEncoder(),  // "closed", "lost", "replaced" or "stopped"
  onKeyFrameNeeded: () => (keyNext = true),
});
await bridge.start();
bridge.setStatus({ title: "My show", text: "Round 2 of 5" });
```

### Video

`pushVideo(annexB, ptsUs, keyFrame)` takes one H.264 picture at a time, 4:2:0, 8 bit, without B-frames. With WebCodecs:

```js
const encoder = new VideoEncoder({
  output: (chunk, meta) => {
    if (meta?.decoderConfig?.description) config = new Uint8Array(meta.decoderConfig.description);
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    bridge.pushVideo(avccToAnnexB(data, config), chunk.timestamp, chunk.type === "key");
  },
  error: console.error,
});
encoder.configure({ codec: "avc1.640028", width: 1280, height: 720, framerate: 30, bitrate: 4_000_000, latencyMode: "realtime" });
```

With `avc: { format: "annexb" }` in the configuration, pass the data on as it is. If the encoder runs in a renderer process, send the bytes to the main process and call `pushVideo` there.

Every segment has to begin with an IDR picture. Encode one per `segmentSeconds`, or pass `{ keyFrame: true }` when `onKeyFrameNeeded` is called. What the bytes contain counts, not the `keyFrame` flag. Keep pictures coming while the scene stands still: after about three segments without a picture the TV is told to wait.

### Sound

`pushAudio(data, ptsUs, "adts")` takes ADTS frames, `pushAudio(data, ptsUs, "raw", config)` one raw frame with `{ sampleRate, channels }` or the AudioSpecificConfig bytes. Only AAC-LC, on the same clock as the video. Without sound, or while it is missing, silence fills in, so the stream always has the same tracks (`silence: false` turns that off).

### Pictures without an encoder

`FfmpegSource` runs the ffmpeg that is installed on the computer:

```js
const source = new FfmpegSource(bridge, { source: "raw", pixelFormat: "bgra", width: 1280, height: 720, fps: 30 });
const result = await source.start();     // { ok: false, reason: "not-installed", message } without ffmpeg
source.writeFrame(pixels, ptsUs);        // false when ffmpeg cannot keep up and the picture was skipped
```

`source` is `"raw"`, `"test"` or `"input"` with your own `input` arguments. `segmentSeconds` must be the same as the bridge's. ffmpeg is looked for in `ffmpeg`, then `FFMPEG_PATH`, then `PATH`, and never in the current folder. Encoders of the graphics card are tried only with `hardware: true`. ffmpeg ends with `stop()` and with the program.

**RokuKit does not contain ffmpeg.** The common builds include x264 and are under the GPL. Shipping one with your program would bring the GPL's conditions with it, so people install ffmpeg themselves. An encoder of your own, such as WebCodecs, needs no ffmpeg.

### Options

| Option | Default | |
|---|---|---|
| `segmentSeconds` | 1 | Length of a segment, 0.25 to 10 |
| `window` | 6 | Segments in the playlist, 3 to 30 |
| `startOffset` | 0 | Writes `EXT-X-START`: begin this many seconds before the end |
| `readySegments` | 2 | Segments that must exist before the TV is told to play |
| `maxBytes` | 64 MB | Everything the bridge keeps |
| `port` | 47820 | Without this option a free port is used when 47820 is taken |
| `address` | 0.0.0.0 | `127.0.0.1` keeps everything on this computer |
| `discoveryPort` | 47820 | 0 turns discovery off |
| `maxTvs` | 1 | With one, a new TV replaces the old one |
| `sessionTimeoutMs` | 120000 | How long a TV that lost its connection can come back without a new code |
| `newCodeForEachTv` | false | A new code after another TV has paired |

Also: `stop()`, `disconnect()`, `newCode()`, `restartStream()`, `sourceChanged()`, `stats()`, and the getters `code`, `port`, `connected`, `addresses`.

## On the TV

Copy `sdk/rokukit-net.bs` to `source/`, and the four `sdk/RokuCast*` files to `components/`. Then place the component in a scene:

```xml
<RokuCastPlayer id="player" />
```

```brightscript
m.player.observeField("hosts", "onHosts")
m.player.observeField("state", "onState")
m.player.mode = "find"
' later, with a host from hosts and the code somebody entered:
m.player.address = host.address
m.player.code = "BKTM"
m.player.mode = "connect"
m.player.setFocus(true)
```

| Field | |
|---|---|
| `mode` | `find`, `connect` or `stop` |
| `address`, `code` | Whom to connect to. The port may be left out |
| `hosts` | `{ id: { name, address, v } }`, kept up to date while finding |
| `state` | `idle`, `finding`, `pairing`, `buffering`, `playing`, `reconnecting`, `error`, `ended` |
| `message` | A sentence for people about the current problem |
| `status` | `{ title, text, live }` from the computer |
| `sendKeys` | `false` keeps the remote for your channel. `callFunc("sendKey", key, press)` still sends |
| `startOffset` | Start this many seconds behind the newest picture. 0 leaves it to the device |
| `width`, `height` | 1920x1080. Set 1280x720 in a channel with `ui_resolutions=hd` |

While it waits, the player covers the screen and says for what. Your scene shows `message` in the states `error` and `ended`. Back always ends the stream and is not sent. During video, Roku keeps the options button for itself, so do not rely on it.

If only the control connection breaks, the picture goes on and the player connects again. It gives up after two minutes. After a restart of the program on the computer, the code has to be entered again.

## Delay

**The delay on a real TV is not known until you measure it.** HLS players stay behind the newest segment, Roku decides by how much, and models differ. Nothing in RokuKit's simulator says anything about it.

To measure: run `rokukit cast --test-pattern` in a terminal. It shows the clock of the picture as it leaves the encoder. Film the terminal and the TV together, stop the film anywhere and subtract the clocks.

Then change one thing at a time: `--segment` (shorter segments mean less delay and less protection against a weak network), `--start-offset` or the player's `startOffset`, and `--window`. `stats().secondsBehind` tells how much stream lies between the newest segment and the last one the TV fetched. The rest of the delay is the TV's own buffer.

Plan for a delay of seconds, not for a game that needs reflexes on the TV screen. 1080p at 60 pictures a second does not play on every device: 1280x720 at 30 is the safe start.

## Protocol rokucast/1

All JSON keys are lower case.

**Discovery**, UDP 47820. A TV sends `{"app":"rokucast","ask":1}` by broadcast or to one address. The bridge answers the sender, and also broadcasts the same about once a second while no TV is connected:

```json
{"app":"rokucast","v":1,"id":"<random for this run>","name":"My show","port":47820}
```

The TV uses the address the answer came from.

**Pairing**, `POST /pair` with `{"v":1,"code":"BKTM"}`:

- 200 `{"v":1,"token":"...","stream":"/s/<token>/live.m3u8","control":"/s/<token>/control","name":"My show"}`
- 400 not a pairing request, 403 wrong code, 429 too many tries

**Stream**: `GET /s/<token>/live.m3u8` and `GET /s/<token>/<n>.ts`, MPEG-TS with H.264 and AAC-LC. Playlist version 3, whole segments, no low-latency parts. Answers always have a length, segments support ranges. The playlist is 404 until there is something to play. Everything else is 404.

**Control**, WebSocket `/s/<token>/control`, JSON text messages up to 2 KB:

| From the TV | |
|---|---|
| `{"t":"key","key":"up","press":true}` | `back`, `up`, `down`, `left`, `right`, `OK`, `replay`, `play`, `rewind`, `fastforward`, `options` |
| `{"t":"state","state":"playing","position":12.3}` | On every change, and every two seconds while playing |

| To the TV | |
|---|---|
| `{"t":"status","title":"...","text":"...","live":true}` | First message, and on every change. Play while `live` is true |
| `{"t":"restart"}` | Load the stream again |
| `{"t":"bye","why":"stopped"}` | The session is over. `why` is `stopped` or `replaced` |

Unknown messages are ignored on both sides.

## Security

- Only private and loopback addresses are served. Requests with a host name in `Host` (DNS rebinding) or with an `Origin` header (web pages) get 403. There are no CORS headers.
- The code has four of 17 letters and comes from the system's secure random source. An address has five wrong tries a minute. After 20 wrong tries in all, the code changes and pairing pauses for a minute.
- A token has 32 random bytes, belongs to one pairing and ends with it or with the bridge: when the TV leaves, or two minutes after its connection was lost. Codes and tokens are never logged by the bridge. `rokukit cast` prints the code because you need it.
- Connections, downloads, message sizes and message rates are limited, and memory stays within `maxBytes`.
- **The connection is not encrypted**: Roku's sockets have no TLS. Someone who can read the traffic of your network can see the picture and the token. Do not cast secrets in a network you do not trust.

## Without a device

`samples/cast-player` runs in RokuKit's simulator with local networking switched on. The simulator checks the playlist and shows the newest segment, decoded by ffmpeg. It does not play sound, does not buffer like a TV and says nothing about delay, decoder limits or Wi-Fi.
