# Party protocol, version 1

How a Roku channel hosts a room that phones join from a web page, over a relay on the internet. `RkRoomHost` in `sdk/rokukit-net.bs` is the TV's side, `runtime/src/partyRelay.ts` a reference relay for tests, and `rokukit party-test` plays the phones.

The TV talks plain HTTPS with JSON, because `roStreamSocket` has no TLS. Phones use a WebSocket. **All keys are lower case:** BrightScript stores `{ myKey: 1 }` as `mykey`.

## The TV

Every request except the first carries the header `x-room-token`.

| Request | Meaning |
| --- | --- |
| `POST /api/tv/room` `{ v: 1, app, code?, token? }` | Opens a room, or gives the same one back to a host that restarted. Answer `201 { v, code, token, join }`. `join` is the address to show as a QR code. |
| `GET /api/tv/<code>/poll?after=<n>&epoch=<e>` | Waits up to 20 seconds for something new. Answer `{ epoch, events }`. `after` is the highest `n` already handled; the relay may forget everything up to it. `epoch` is a text of 1 to 40 characters, never empty; the TV sends it back URL-encoded. A new one means that the relay lost its memory. |
| `POST /api/tv/<code>/send` `{ out: [...] }` | Up to 60 parts, each `{ id, d }`. `id` 0 is everybody. `keep: true` means that only the newest matters: the relay shows it again to a phone that comes back. `kick: true` sends a phone away for good. |
| `POST /api/tv/<code>/end` `{}` | The room is over. |

Events: `{ n, t: "join", id, name, key }`, `{ n, t: "left", id }`, `{ n, t: "msg", id, d }`. A phone that comes back has the same `key` (a hash, not the phone's secret), and normally the same `id`.

`401`: wrong token. `404`: no such room; the TV asks for it again with its code and token. A room without its TV ends after two minutes.

## A phone

WebSocket `/ws/<code>/pad`, JSON text frames.

| Direction | Frame |
| --- | --- |
| phone | `{ t: "hi", v: 1, name, key }`, first. `key` is a random secret of 16 to 64 characters that the phone keeps, to come back as the same player. |
| relay | `{ t: "in", id, app, host }` |
| relay | `{ t: "d", d }`: what the TV said |
| relay | `{ t: "host", on }`: the TV lost its connection, or is back |
| relay | `{ t: "bye", code }`, then the socket closes |
| phone | `{ t: "d", d }`: to the TV |

## What a phone shows

`d` from the TV is a **view**: what this phone should show now. Each has a number `v`, a kind `k` and usually a `title` and a `text`. The phone answers `{ v, a }`; a TV ignores answers to an older `v`.

| `k` | Fields | Answer `a` |
| --- | --- | --- |
| `wait` | `title`, `text` | none |
| `choice` | `options: [{ id, label, color?, off? }]`, `max?` | the option's `id`, or a list of them when `max` is more than 1 |
| `text` | `max`, `hint?`, `ready?` (texts to choose from instead of typing) | a text |
| `number` | `min`, `max`, `step`, `unit?`, `start?`, `log?` (a slider on which every tenfold has the same length), `label?` | a number |
| `tap` | `label`, `color?` | how many taps since the last answer, 1 to 20 |
| `draw` | `max` strokes | in one piece `{ s: [[x, y, x, y, ...], ...] }`, or while drawing `{ i, p }` (more points for stroke `i`), `{ undo: 1 }` and at the end `{ done: 1 }`. Coordinates 0 to 1000 |

Any view may show playing cards (`cards: ["AS", "TD"]`: ace of spades, ten of diamonds) or a `secret` that is hidden until the player holds it.

A view may also carry `left` (seconds to answer), `me` (`{ name, color, score }`) and `sent: true` once an answer was taken. Unknown kinds are shown as `wait`.
