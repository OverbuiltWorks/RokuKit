// The live simulator, compositor, network harness, party tests and SDK. Plain Node; every check fails loudly.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import dgram from "node:dgram";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { PNG } = require("pngjs");
const { zlibSync } = require("fflate");
const rk = require("../dist/index.js");
const { acceptWebSocket, dialWebSocket } = require("../dist/wsServer.js");
const { decodePng } = require("../dist/liveDraw.js");
const { drawNinePatch } = require("../dist/liveNodes.js");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const CLI = path.join(HERE, "..", "dist", "cli.js");
const FIX = (n) => path.join(HERE, "fixtures", n);
const HELLO = path.join(REPO, "samples", "hello-channel");
const PARTY = path.join(REPO, "samples", "party-channel");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rokukit-live-tests-"));
const T = { r: 0, g: 0, b: 0, a: 0 };
const C = (r, g, b, a = 255) => ({ r, g, b, a });

let passed = 0;
const failures = [];
const queue = [];
/** Each test has its own channel, servers and folders, so several run at once. */
const test = async (name, fn) => void queue.push([name, fn]);
async function runOne(name, fn) {
  const t = Date.now();
  let timer;
  try {
    await Promise.race([fn(), new Promise((_, no) => (timer = setTimeout(() => no(new Error("took longer than 60 seconds")), 60_000)))]);
    passed++;
    console.log(`  [PASS] ${name} (${Date.now() - t}ms)`);
  } catch (e) {
    failures.push(name);
    console.error(`  [FAIL] ${name}: ${e.stack ?? e}`);
  } finally {
    clearTimeout(timer);
  }
}
const px = (s, x, y) => [...(s.data ?? s).subarray((y * s.width + x) * 4, (y * s.width + x) * 4 + 4)];
const near = (a, b, d = 2) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= d);
const cli = (args, env = {}) =>
  new Promise((ok) => {
    const c = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let [out, err] = ["", ""];
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (err += d));
    c.on("close", (code) => ok({ code, out, err }));
    c.stdin.end();
  });
async function live(dir, opts, use) {
  const tv = await rk.LiveChannel.start({ projectDir: dir, ...opts });
  try {
    return await use(tv);
  } finally {
    await tv.stop();
  }
}
const said = (tv) => tv.log.filter((l) => !l.error).map((l) => l.line);

// ---- compositor and fonts

await test("compositor: blending, tint, mirror, rotation, clipping and layers give the right pixels", async () => {
  const s = new rk.Surface(100, 60);
  s.clear(C(0, 0, 0));
  s.fillRect(0, 0, 10, 10, C(255, 0, 0));
  s.fillRect(0, 0, 10, 10, C(0, 0, 255, 128));
  assert.ok(near(px(s, 5, 5), [127, 0, 128, 255]), `half blue over red: ${px(s, 5, 5)}`);
  s.fillRect(-50, -50, 52, 52, C(9, 9, 9));
  assert.deepEqual(px(s, 1, 1), [9, 9, 9, 255], "drawing over the edge is clipped, not wrapped");
  const two = new rk.Surface(20, 10);
  two.fillRect(0, 0, 10, 10, C(255, 255, 255));
  two.fillRect(10, 0, 10, 10, C(0, 255, 0, 255));
  s.blit(two, rk.multiply(rk.translate(60, 20), rk.scale(-1, 1)), { tint: C(255, 0, 255) });
  assert.ok(near(px(s, 55, 25), [255, 0, 255, 255]), "mirrored: the white half is on the right now, tinted");
  assert.ok(near(px(s, 45, 25), [0, 0, 0, 255]), "green times magenta is black");
  const r = new rk.Surface(60, 60);
  r.blit(two, rk.multiply(rk.translate(30, 40), rk.rotate(Math.PI / 2)));
  assert.ok(near(px(r, 35, 35), [255, 255, 255, 255]) && near(px(r, 35, 25), [0, 255, 0, 255]), "a quarter turn counter-clockwise goes up");
  const clip = new rk.Surface(30, 30);
  clip.blit(two, rk.translate(0, 0), { clip: { x: 0, y: 0, w: 5, h: 5 } });
  assert.deepEqual([px(clip, 4, 4)[3], px(clip, 6, 4)[3]], [255, 0]);
  const layer = new rk.Surface(4, 4);
  layer.fillRect(0, 0, 4, 4, C(255, 0, 0, 128));
  layer.fillRect(0, 0, 4, 4, C(255, 0, 0, 128));
  assert.ok(Math.abs(px(layer, 1, 1)[3] - 192) <= 1, "two half layers on nothing are three quarters");
  const frozen = s.freeze();
  const before = px(frozen, 5, 5);
  s.fillRect(0, 0, 100, 60, C(1, 2, 3));
  assert.deepEqual(px(frozen, 5, 5), before, "a frozen picture does not change");
});

await test("compositor: cards, bubbles, bars, QR and nine-patches", async () => {
  const s = new rk.Surface(400, 300);
  s.card(10, 10, 100, 60, 20, C(255, 255, 255), { width: 4, color: C(255, 0, 0) });
  assert.equal(px(s, 11, 11)[3], 0, "the corner is empty");
  assert.deepEqual(px(s, 60, 11), [255, 0, 0, 255], "the border");
  assert.deepEqual(px(s, 60, 40), [255, 255, 255, 255], "the inside");
  let soft = 0;
  for (let x = 10; x < 40; x++) for (let y = 10; y < 40; y++) if (px(s, x, y)[3] > 0 && px(s, x, y)[3] < 255) soft++;
  assert.ok(soft > 10, "round corners have soft edges");
  s.speechBubble(200, 10, 150, 60, 16, C(0, 255, 0), 260, 120);
  assert.equal(px(s, 260, 100)[1], 255, "the tail reaches down");
  assert.equal(px(s, 320, 100)[3], 0);
  s.progressBar(10, 100, 100, 10, 0.5, C(50, 50, 50), C(0, 0, 255));
  assert.deepEqual([px(s, 30, 105)[2], px(s, 90, 105)[2]], [255, 50]);
  const size = s.qrMatrix([[true, false], [false, true]], 10, 150, 5, C(0, 0, 0), C(255, 255, 255));
  assert.equal(size, 50);
  assert.deepEqual([px(s, 31, 171)[0], px(s, 36, 171)[0], px(s, 36, 176)[0]], [0, 255, 0], "after four cells of border");
  const card = decodePng(fs.readFileSync(path.join(REPO, "sdk", "images", "rk-card.9.png")));
  const n = new rk.Surface(300, 200);
  drawNinePatch(n, card, rk.IDENTITY, 300, 200, C(255, 128, 0));
  assert.deepEqual(px(n, 150, 100), [255, 128, 0, 255]);
  assert.equal(px(n, 1, 1)[3], 0, "corners stay round whatever the size");
  for (let x = 0; x < 300; x++) assert.equal(px(n, x, 100)[3], 255, `no seam at ${x}`);
  for (let y = 0; y < 200; y++) assert.equal(px(n, 150, y)[3], 255, `no seam at ${y}`);
});

await test("fonts: real outlines, metrics and wrapping; broken and unsupported files are refused", async () => {
  const f = rk.systemFont(100, true);
  assert.ok(f.measure("i") < f.measure("W") && Math.abs(f.measure("AB") - f.measure("A") - f.measure("B")) < 5);
  const s = new rk.Surface(120, 140);
  s.text("O", 10, 10, f, C(255, 255, 255));
  const g = f.face.glyph("O".codePointAt(0), 100);
  const mid = [10 + g.left + Math.round(g.width / 2), 10 + f.ascent + g.top + Math.round(g.height / 2)];
  assert.equal(px(s, ...mid)[3], 0, "the hole of an O is empty");
  assert.equal(px(s, 10 + g.left + 6, mid[1])[3], 255, "and its side is solid");
  const small = rk.systemFont(20, false);
  for (const line of small.wrap("one two three four five incomprehensibilities", 100)) assert.ok(small.measure(line) <= 100, line);
  assert.equal(small.wrap("a b c", 1000).length, 1);
  const file = fs.readFileSync(path.join(HERE, "..", "assets", "fonts", "Fredoka-Bold.ttf"));
  assert.throws(() => new rk.TrueTypeFont(Buffer.concat([Buffer.from("OTTO"), Buffer.alloc(100)])), /CFF/);
  assert.throws(() => new rk.TrueTypeFont(Buffer.from("hello, this is no font")), /Not a TrueType/);
  let refused = 0;
  for (let i = 0; i < 60; i++) {
    const bad = Buffer.from(i % 2 ? file : file.subarray(0, 200 + i * 500));
    for (let k = 0; k < 40; k++) bad[(i * 7919 + k * 104729) % Math.min(bad.length, 4000)] = (i * 31 + k * 17) & 255;
    const t = Date.now();
    try {
      const face = new rk.TrueTypeFont(bad);
      for (const ch of "Ag&") face.glyph(ch.codePointAt(0), 40);
    } catch (e) {
      assert.ok(e instanceof Error);
      refused++;
    }
    assert.ok(Date.now() - t < 3000, "a broken font must not hang");
  }
  assert.ok(refused > 20, `${refused} of 60 broken fonts were refused`);
});

await test("images: a small file that unpacks to a huge picture is refused before unpacking", async () => {
  const head = Buffer.from(PNG.sync.write(new PNG({ width: 1, height: 1 })));
  head.writeUInt32BE(60000, 16);
  head.writeUInt32BE(60000, 20);
  assert.throws(() => decodePng(head), /2048/);
  assert.throws(() => decodePng(Buffer.from("GIF89a and so on, padded to be long enough")), /not a PNG/);
  assert.throws(() => new rk.Surface(1e6, 1e6), /not possible/);
  void zlibSync;
});

// ---- SceneGraph

await test("scene: draws what the components say (colours, opacity, nine-patch, Font role, wrapping, layout, own scope)", async () => {
  await live(FIX("scene-channel"), {}, async (tv) => {
    await tv.advance(50);
    const f = await tv.frame();
    const s = decodePng(f.png);
    assert.deepEqual([s.width, s.height], [1920, 1080]);
    assert.deepEqual(px(s, 250, 150), [255, 0, 0, 255]);
    assert.ok(near(px(s, 150, 150), [127, 0, 128, 255]), "half transparent blue over red");
    assert.deepEqual(px(s, 600, 200), [0, 255, 0, 255]);
    assert.deepEqual(px(s, 401, 101), [0, 0, 0, 255], "round corner of the card");
    assert.deepEqual([px(s, 1025, 110)[0], px(s, 1060, 110)[0], px(s, 1090, 110)[0]], [255, 0, 255], "20 pixels between the two");
    const long = f.texts.find((t) => t.text.startsWith("A label"));
    assert.ok(long.cut && long.text.endsWith("\u2026") && long.w <= 300, "too long, so it ends in an ellipsis and is reported");
    assert.equal(Math.round(long.h), 48, "in the font the XML names, at its size");
    assert.ok(f.texts.filter((t) => /one|four|seven/.test(t.text)).length >= 2, "wrapped over several lines");
    assert.deepEqual(f.texts.filter((t) => /first|second/.test(t.text)).map((t) => [t.text, t.y]), [["first", 400], ["second", 600]], "findNode stays inside its component");
    assert.deepEqual(tv.problems(), []);
    const half = decodePng((await tv.frame(1280, 720)).png);
    assert.deepEqual([half.width, px(half, 166, 100)[0]], [1280, 255], "the same scene on a 720p interface");
  });
});

await test("scene: fields are typed and copied, observers fire on real changes only, mistakes are reported", async () => {
  await live(FIX("scene-channel"), { launch: { mode: "copy" } }, async (tv) => {
    await tv.advance(50);
    assert.deepEqual(said(tv).filter((l) => !l.startsWith("main")), ["bag x 2", "count 4", "after 4"]);
    const p = tv.problems().join("\n");
    assert.match(p, /count is int and cannot be set to string "five"/);
    assert.match(p, /no field "nothing"/);
  });
});

await test("scene: timers, animations and message ports run on simulated time, the same every time", async () => {
  const run = (mode, ms) => live(FIX("scene-channel"), { launch: { mode } }, async (tv) => {
    await tv.advance(ms);
    return { said: said(tv), png: (await tv.frame()).png, tree: (await tv.info({ tree: true })).tree };
  });
  const t0 = Date.now();
  const timer = await run("timer", 60_000);
  assert.equal(timer.said.length, 240, "a quarter-second timer fires 240 times in a minute");
  assert.equal(timer.said.at(-1), "main heard said tick 240");
  assert.ok(Date.now() - t0 < 15_000, "and the minute takes seconds");
  const a = await run("move", 500);
  const x = a.tree.children.find((c) => c.id === "mover").translation[0];
  assert.ok(x > 430 && x < 530, `half way after half the time: ${x}`);
  const b = await run("move", 500);
  assert.ok(a.png.equals(b.png), "the same script gives the same picture, byte for byte");
  const end = await run("move", 1500);
  assert.equal(end.tree.children.find((c) => c.id === "mover").translation[0], 1000);
});

await test("scene: a Task runs beside the scene, hears its fields and stops when told", async () => {
  await live(FIX("scene-channel"), { launch: { mode: "task" } }, async (tv) => {
    await tv.advance(500);
    assert.deepEqual(said(tv), ["result eight run", "worker stop"].slice(0, 2));
    await tv.key("left");
    assert.deepEqual(said(tv).slice(2), ["key left true", "key left false"], "the scene goes on after the Task has gone");
  });
});

await test("scene: networking and waiting on the render thread are refused, as on a device", async () => {
  await live(FIX("scene-channel"), { launch: { mode: "render" }, net: { allowLocal: true } }, async (tv) => {
    await tv.advance(200);
    assert.deepEqual(said(tv), ["transfer true", "waited true"]);
    assert.match(tv.problems().join("\n"), /roUrlTransfer cannot be used on the render thread[^]*wait\(\) was called on the render thread/);
  });
});

await test("scene: keys go to the focused component, and an unhandled Back closes the channel", async () => {
  await live(FIX("scene-channel"), {}, async (tv) => {
    await tv.key("left");
    await tv.key("select");
    assert.deepEqual(said(tv), ["key left true", "key left false", "key OK true", "key OK false"]);
    await tv.key("back");
    assert.equal(tv.ended?.reason, "Main returned");
    assert.ok(said(tv).includes("closed"));
  });
});

await test("scene: JSON is escaped, chained calls run once", async () => {
  await live(FIX("scene-channel"), { launch: { mode: "json" } }, async (tv) => {
    await tv.advance(50);
    const [json, once] = said(tv);
    assert.deepEqual(JSON.parse(json), { a: 'say "hi"\\\n', b: [1, 2.5, true, null], c: "" });
    assert.equal(once, "once 1");
  });
});

await test("scene: a crash is reported with file and line, an endless loop is stopped", async () => {
  const crash = await rk.runChannelSimulation({ projectDir: FIX("scene-channel"), scriptSteps: [{ action: "deeplink", contentId: "x", mediaType: "y" }], outDir: path.join(tmp, "c") });
  assert.equal(crash.ok, true, crash.error);
  await live(FIX("scene-channel"), { launch: { mode: "crash" } }, async (tv) => {
    assert.equal(tv.ended?.reason, "crash");
    assert.match(tv.ended.error, /pkg:\/source\/main\.brs\(\d+,/);
    assert.ok(!tv.ended.error.includes(os.tmpdir().replace(/\\/g, "/")), "no private folder in the message");
  });
  const t = Date.now();
  await assert.rejects(rk.LiveChannel.start({ projectDir: FIX("scene-channel"), launch: { mode: "loop" }, timeoutMs: 1500 }), /time limit/);
  assert.ok(Date.now() - t < 6000);
});

// ---- roScreen

await test("roScreen: sprites, regions, mirror, rotation, alpha, text, keys and frames", async () => {
  await live(FIX("screen-channel"), {}, async (tv) => {
    await tv.advance(1000);
    const f = await tv.frame(1280, 720);
    const s = decodePng(f.png);
    assert.equal(f.info.engine, "screen");
    assert.ok(f.info.frames >= 28 && f.info.frames <= 32, `30 frames in a second: ${f.info.frames}`);
    assert.deepEqual(px(s, 1000, 500), [16, 32, 48, 255]);
    const red = [...Array(1280).keys()].find((x) => px(s, x, 110)[0] === 255 && px(s, x, 110)[2] === 0);
    assert.ok(red >= 92 && red <= 100, `the sprite moved 10 pixels each 100 ms: ${red}`);
    assert.deepEqual([px(s, 390, 120), px(s, 330, 120)], [[255, 0, 0, 255], [0, 0, 255, 255]], "a negative scale mirrors");
    assert.deepEqual([px(s, 610, 190), px(s, 610, 170)], [[255, 0, 0, 255], [0, 0, 255, 255]], "90 degrees turn it upwards");
    assert.deepEqual(px(s, 705, 105), [0, 255, 0, 255], "the region is the second half of the picture");
    assert.ok(near(px(s, 820, 120), [136, 144, 152, 255]), `half white: ${px(s, 820, 120)}`);
    assert.ok(f.texts.some((t) => t.text === "Key none" && t.x === 100 && t.y === 400));
    await tv.key("play");
    assert.deepEqual(said(tv), ["bad region true", "code 13", "code 113"]);
    await tv.key("back");
    assert.equal(tv.ended?.reason, "Main returned");
  });
});

// ---- network

async function lab(use) {
  const got = [];
  const srv = http.createServer((q, s) => {
    let b = "";
    q.on("data", (d) => (b += d));
    q.on("end", () => {
      got.push(`${q.method} ${q.url}`);
      if (q.url === "/slow") return;
      if (q.url === "/away") return s.writeHead(302, { location: "http://169.254.169.254/latest" }).end();
      s.setHeader("content-type", "application/json");
      s.end(q.url === "/echo" ? b : JSON.stringify({ text: "yes" }));
    });
  });
  srv.on("upgrade", (q, s, h) => {
    const w = acceptWebSocket(q, s, h);
    if (!w) return;
    w.handlers = {
      text: (t) => {
        got.push(t.length > 100 ? `long ${t.length} ${t.slice(-3)}` : t);
        if (t.startsWith("hello")) {
          w.send("you said it");
          w.ping();
          w.send("x".repeat(70000) + "end");
        } else w.send(Buffer.from([1, 2, 3, 255]));
      },
      bytes: (b) => {
        got.push([...b].join(" "));
        w.send("bye");
      },
      closed: (c) => got.push(`closed ${c}`),
    };
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${srv.address().port}`;
  try {
    return await use(origin, got, srv);
  } finally {
    srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
  }
}
async function toEnd(tv, ms = 10_000) {
  const t = Date.now();
  while (!tv.ended && Date.now() - t < ms) await tv.advance(30);
  assert.ok(tv.ended, `still running: ${tv.log.map((l) => l.line).join(" | ")}`);
  return said(tv);
}

await test("network SDK: WebSocket handshake, masking, long, binary and control frames both ways", async () => {
  await lab((origin, got) =>
    live(FIX("net-channel"), { launch: { mode: "ws", url: `${origin.replace("http", "ws")}/x` }, net: { allowLocal: true } }, async (tv) => {
      assert.deepEqual(await toEnd(tv), ["opened true", "ws open", "ws text you said it", "ws long 70003 end", "ws bytes 4", "ws text bye", "done"]);
      for (let i = 0; i < 40 && got.length < 4; i++) await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(got, ['hello "TV"', "long 70003 end", "1 2 3 255", "closed 1000"]);
      assert.deepEqual(tv.problems(), []);
    })
  );
});

await test("network SDK: a server that breaks the WebSocket rules is dropped with a reason", async () => {
  const cases = [
    ["wrong accept", (s) => s.write("HTTP/1.1 101 x\r\nSec-WebSocket-Accept: bm9wZQ==\r\n\r\n"), /closed 1002 refused/],
    ["not a WebSocket", (s) => s.write("HTTP/1.1 200 OK\r\n\r\nhello"), /closed 1002 refused/],
    ["masked", (s, ok) => s.write(Buffer.concat([ok, Buffer.from([0x81, 0x81, 1, 2, 3, 4, 5])])), /closed 1002 masked/],
    ["huge", (s, ok) => s.write(Buffer.concat([ok, Buffer.from([0x82, 127, 0, 0, 0, 0, 0x7f, 0, 0, 0])])), /closed 1009/],
    ["hangs up", (s, ok) => s.end(Buffer.concat([ok, Buffer.from([0x81, 5, 104])])), /closed 1006/],
  ];
  const { createHash } = await import("node:crypto");
  await Promise.all(
    cases.map(async ([name, act, want]) => {
      const srv = http.createServer();
      srv.on("upgrade", (q, s) => {
        s.on("error", () => {});
        const accept = createHash("sha1").update(q.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
        act(s, Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`));
      });
      srv.on("request", (q, s) => s.end("hello"));
      await new Promise((r) => srv.listen(0, "127.0.0.1", r));
      await live(FIX("net-channel"), { launch: { mode: "ws", url: `ws://127.0.0.1:${srv.address().port}/` }, net: { allowLocal: true } }, async (tv) => assert.match((await toEnd(tv)).join("\n"), want, name));
      srv.closeAllConnections();
      srv.close();
    })
  );
});

await test("network SDK: HTTP with JSON, time-outs and mapped names; discovery finds a program", async () => {
  await lab(async (origin, got) => {
    await live(FIX("net-channel"), { launch: { mode: "http", url: origin }, net: { allowLocal: true, mapHosts: { "api.example.com": origin } } }, async (tv) => {
      const lines = (await toEnd(tv)).map((l) => l.trim()).sort();
      assert.deepEqual(lines, ['done', 'echo true 200 say "hi" \\', "hello true 200 yes", "mapped true 200 yes", "outside false -7", "slow false -28"].sort());
      assert.ok(!got.some((g) => g.includes("example")));
    });
    const udp = dgram.createSocket("udp4");
    await new Promise((r) => udp.bind(0, "127.0.0.1", r));
    udp.on("message", (m, from) => {
      if (JSON.parse(m).ask) for (const text of ["not json", '{"app":"other","id":"x","port":1}', JSON.stringify({ app: "testcast", v: 1, id: "abc", name: "PC", port: 4321, address: "8.8.8.8" })]) udp.send(text, from.port, from.address);
    });
    await live(FIX("net-channel"), { launch: { mode: "find", port: String(udp.address().port) }, net: { allowLocal: true } }, async (tv) => assert.deepEqual(await toEnd(tv), ["found PC 127.0.0.1:4321", "done"], "at the sender's address, whatever the message claims"));
    udp.close();
  });
});

await test("network: off by default; switched on, it reaches this computer only and follows no redirect", async () => {
  await lab(async (origin, got) => {
    await live(FIX("net-channel"), { launch: { mode: "http", url: origin } }, async (tv) => {
      await tv.advance(3000);
      assert.ok(said(tv).filter((l) => / false -7/.test(l)).length === 5, said(tv).join("|"));
      assert.deepEqual(got, [], "not even this computer without the flag");
    });
    const b = new rk.NetBroker({ allowLocal: true, mapHosts: {} }, () => {});
    for (const url of ["http://192.168.1.1/", "http://169.254.169.254/latest", "http://10.0.0.1/", "https://example.com/", "http://user:pw@127.0.0.1/", "file:///c:/x", "http://[fe80::1]/", "http://2130706433.example/", "ftp://127.0.0.1/"]) assert.equal(b.resolve(url), null, url);
    assert.ok(b.resolve("http://127.0.0.1:1/x") && b.resolve("http://localhost:1/x"));
    const away = await new Promise((ok) => {
      const b2 = new rk.NetBroker({ allowLocal: true }, ok);
      b2.handle({ op: "http", id: 1, method: "GET", url: `${origin}/away`, headers: {} });
    });
    assert.equal(away.status, 302, "the channel sees the redirect, nobody follows it");
    for (const bad of ["a=http://192.168.0.1:80", "a=https://127.0.0.1", "a=http://evil.example", "nonsense"]) assert.throws(() => rk.parseMapHost(bad), /map-host/);
  });
});

// ---- QR codes, read back by a decoder of our own

function readQr(size, bits) {
  const at = (r, c) => bits[r * size + c] === "1";
  let format = 0;
  for (let i = 0; i < 15; i++) {
    const v = i < 6 ? at(i, 8) : i < 8 ? at(i + 1, 8) : i === 8 ? at(8, 7) : at(8, 14 - i);
    const twin = i < 8 ? at(8, size - 1 - i) : at(size - 15 + i, 8);
    assert.equal(v, twin, "both copies of the format agree");
    if (v) format |= 1 << i;
  }
  format ^= 0x5412;
  let rest = format;
  for (let i = 14; i >= 10; i--) if ((rest >> i) & 1) rest ^= 0x537 << (i - 10);
  assert.equal(rest, 0, "format check bits");
  assert.equal(format >> 13, 0, "error correction level M");
  const mask = (format >> 10) & 7;
  const flip = [(r, c) => (r + c) % 2, (r) => r % 2, (_, c) => c % 3, (r, c) => (r + c) % 3, (r, c) => ((r >> 1) + Math.floor(c / 3)) % 2, (r, c) => ((r * c) % 2) + ((r * c) % 3), (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2, (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2][mask];
  const version = (size - 17) / 4;
  const mid = size - 7;
  const fixed = (r, c) => (r < 9 && c < 9) || (r < 9 && c >= size - 8) || (r >= size - 8 && c < 9) || r === 6 || c === 6 || (version > 1 && Math.abs(r - mid) <= 2 && Math.abs(c - mid) <= 2);
  const stream = [];
  let up = true;
  for (let c = size - 1; c > 0; c -= 2, up = !up) {
    if (c === 6) c--;
    for (let i = 0; i < size; i++) {
      const r = up ? size - 1 - i : i;
      for (const k of [c, c - 1]) if (!fixed(r, k)) stream.push(at(r, k) !== (flip(r, k) === 0) ? 1 : 0);
    }
  }
  const words = [];
  for (let i = 0; i + 8 <= stream.length; i += 8) words.push(parseInt(stream.slice(i, i + 8).join(""), 2));
  const [data, blocks, ec] = [[16, 1, 10], [28, 1, 16], [44, 1, 26], [64, 2, 18], [86, 2, 24], [108, 4, 16]][version - 1];
  const each = data / blocks;
  const exp = [1];
  for (let i = 1; i < 255; i++) exp.push((exp[i - 1] << 1) ^ (exp[i - 1] > 127 ? 285 : 0));
  const mul = (a, b) => (a && b ? exp[(exp.indexOf(a) + exp.indexOf(b)) % 255] : 0);
  const out = [];
  for (let b = 0; b < blocks; b++) {
    const block = [...Array(each).keys()].map((i) => words[i * blocks + b]).concat([...Array(ec).keys()].map((i) => words[data + i * blocks + b]));
    for (let s = 0; s < ec; s++) assert.equal(block.reduce((sum, w) => mul(sum, exp[s]) ^ w, 0), 0, `block ${b} has no error (syndrome ${s})`);
    out.push(...block.slice(0, each));
  }
  assert.equal(out[0] >> 4, 4, "byte mode");
  const n = ((out[0] & 15) << 4) | (out[1] >> 4);
  return Buffer.from([...Array(n).keys()].map((i) => ((out[i + 1] & 15) << 4) | (out[i + 2] >> 4))).toString("utf8");
}

await test("QR: codes made by the channel read back right in all six sizes; too long is refused", async () => {
  const texts = ["HI", "https://a.example/ABCDE", "https://party.example/tv/#BKTMX?u=1", "y".repeat(62), "ünï ".repeat(14), "https://party.example/".padEnd(106, "abcdefghij")];
  await Promise.all(
    [...texts, "w".repeat(107), ""].map((text) =>
      live(FIX("qr-channel"), { launch: { text } }, async (tv) => {
        await tv.advance(10);
        const line = said(tv)[0];
        const m = /^QR (\d+) ([01]+)$/.exec(line);
        if (texts.includes(text)) assert.equal(readQr(Number(m[1]), m[2]), text);
        else assert.equal(line, "none");
      })
    )
  );
});

// ---- party

await test("party-test: four phones play the sample through lobby, race, drop-out, vote and a relay restart", async () => {
  const r = await rk.runPartyTest({ projectDir: PARTY, scriptPath: path.join(PARTY, "tests", "party.json"), outDir: path.join(tmp, "party") });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual([r.steps.length, r.frames.length, r.sheets.length, r.problems.length, r.layout.length], [25, 3, 1, 0, 0]);
  const lobby = decodePng(fs.readFileSync(r.frames[0]));
  // The code on the TV picture, read as a camera would: the middle of every cell.
  const [x0, y0, cell] = [96 + 1240 - 96 + 70 + 4 * 12, 240 + 60 + 4 * 12, 12];
  for (const size of [25, 29]) {
    const bits = [...Array(size * size).keys()].map((i) => (px(lobby, x0 + (i % size) * cell + 6, y0 + Math.floor(i / size) * cell + 6)[0] < 128 ? "1" : "0")).join("");
    try {
      const text = readQr(size, bits);
      assert.match(text, /^https:\/\/party\.example\/[A-Z]{5}$/);
      return;
    } catch (e) {
      if (size === 29) throw e;
    }
  }
});

await test("party-test: a phone that lies, floods or sends nonsense changes nothing, and a wrong expectation fails", async () => {
  const bad = await rk.runPartyTest({ projectDir: PARTY, script: { clients: ["Ann"], relayHosts: ["party.example"], steps: [{ do: "join", who: "*" }, { do: "wait-tv", text: "This never comes", ms: 700 }, { do: "frame" }] }, outDir: path.join(tmp, "bad") });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /never showed "This never comes"; it shows: Thumb Race/);
  assert.equal(bad.steps.length, 2, "stops at the failed step");
  assert.ok(fs.existsSync(path.join(tmp, "bad", "failed-step-1.png")));
  for (const [script, why] of [[{}, /needs/], [{ clients: ["a"], steps: [{ do: "explode" }] }, /unknown action/], [{ clients: ["a"], steps: [{ do: "join", who: "b" }] }, /no client/], [{ clients: ["a", "a"], steps: [{ do: "join" }] }, /differ/]]) {
    const r = await rk.runPartyTest({ projectDir: PARTY, script, outDir: path.join(tmp, "x") });
    assert.equal(r.ok, false);
    assert.match(r.error, why);
  }
  const outside = await rk.runPartyTest({ projectDir: PARTY, script: { clients: ["a"], steps: [{ do: "join" }] }, relay: "https://example.com", outDir: path.join(tmp, "x") });
  assert.match(outside.error, /on this computer/);

  const relay = await new rk.PartyRelay().start();
  try {
    await live(PARTY, { net: { allowLocal: true, mapHosts: { "party.example": relay.origin } } }, async (tv) => {
      assert.ok(await tv.waitForText("Waiting for two players"));
      while (!tv.broker.roomCode) await tv.advance(30);
      const [ann, ben] = ["Ann", "<b>Ben</b> with a very long name"].map((n, i) => new rk.VirtualPhone(n, relay.origin, () => tv.broker.roomCode, i + 1));
      await ann.join();
      await ben.join();
      assert.ok(await tv.waitForText("Press OK to start"));
      await tv.key("ok");
      while (ann.view?.k !== "tap") await tv.advance(30);
      for (const d of [{ v: ann.view.v, a: { deep: [[[]]] } }, { v: "x", a: 1 }, { v: -1, a: 1 }, { a: 1 }, {}, { v: 1e99, a: 1 }]) ann.say(d);
      for (const raw of ["[1]", "null", '{"t":"d","d":5}', '{"t":"d","d":[1]}', "{", '{"t":"hi","v":1,"key":"kkkkkkkkkkkkkkkkkkkkkkk"}']) ben.raw(raw);
      await tv.advance(600);
      const texts = (await tv.texts()).map((t) => t.text);
      assert.deepEqual(tv.problems(), []);
      assert.equal(tv.ended, null);
      assert.ok(texts.includes("Ann") && texts.some((t) => t.startsWith("bBen/b")), `names without brackets: ${texts}`);
      ann.drop();
      ben.drop();
    });
  } finally {
    await relay.stop();
  }
});

await test("room host: survives a lost connection and gets the same room back", async () => {
  const r = await rk.runPartyTest({
    projectDir: PARTY,
    outDir: path.join(tmp, "off"),
    script: {
      clients: ["Ann", "Ben"], relayHosts: ["party.example"],
      steps: [
        { do: "join" }, { do: "wait-tv", text: "Press OK to start" }, { do: "offline" }, { do: "wait-tv", text: "No connection to the internet", ms: 6000 },
        { do: "online" }, { do: "wait", ms: 2500 }, { do: "reconnect" }, { do: "wait-tv", text: "Press OK to start", ms: 8000 }, { do: "expect-not-tv", text: "away" }, { do: "tv", keys: ["ok"] }, { do: "wait-view", kind: "tap" }, { do: "tap", who: "Ben", times: 3 },
      ],
    },
  });
  assert.equal(r.ok, true, r.error);
});

// ---- simulator, CLI, MCP, certification

await test("run: frames of the sample are its real scene at 1080p, with a contact sheet; the old preview still works", async () => {
  const out = path.join(tmp, "hello");
  const steps = [{ action: "screenshot", name: "a" }, { action: "down" }, { action: "ok" }, { action: "screenshot", name: "b" }, { action: "home" }, { action: "assert-text", text: "Ready - Home" }];
  fs.writeFileSync(path.join(tmp, "s.json"), JSON.stringify(steps));
  const r = await cli(["run", HELLO, "--script", path.join(tmp, "s.json"), "--out-dir", out, "--width", "1920", "--height", "1080", "--contact-sheet", "--json"]);
  const j = JSON.parse(r.out);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual([j.engine, j.problems, j.layout, j.contactSheets.length], ["live", [], [], 1]);
  const s = decodePng(fs.readFileSync(path.join(out, "b.png")));
  assert.deepEqual([s.width, px(s, 1000, 111)], [1920, [232, 111, 58, 255]], "the orange rule under the header");
  assert.deepEqual([j.finalState.activeView, j.finalState.selectedIndex], ["home", 0]);
  assert.ok(!j.screenText.some((t) => /PLAYING/.test(t)), "hidden text is not on the screen");
  const model = await rk.runChannelSimulation({ projectDir: HELLO, engine: "model", scriptSteps: [{ action: "down" }, { action: "assert-text", text: "SceneGraph Grid Tour" }], outDir: out });
  assert.deepEqual([model.ok, model.engine], [true, "model"]);
});

await test("sdk: copies into a channel, tells what is out of date, refuses folders that are no channel", async () => {
  const dir = path.join(tmp, "chan");
  fs.cpSync(FIX("scene-channel"), dir, { recursive: true });
  assert.equal((await cli(["sdk", dir, "--check"])).code, 1);
  assert.equal((await cli(["sdk", dir, "--parts", "net,qr,images"])).code, 0);
  assert.equal((await cli(["sdk", dir, "--check"])).code, 0);
  fs.appendFileSync(path.join(dir, "source", "rokukit-net.bs"), "\n' mine\n");
  const r = await cli(["sdk", dir, "--check", "--json"]);
  assert.equal(r.code, 1);
  assert.deepEqual(JSON.parse(r.out).files.filter((f) => f.state !== "same").map((f) => f.file), ["source/rokukit-net.bs"]);
  assert.throws(() => rk.installSdk(tmp), /no manifest/);
  assert.throws(() => rk.installSdk(dir, ["../x"]), /Unknown SDK part/);
  for (const [sample, parts] of [[PARTY, ["net", "qr", "images"]], [path.join(REPO, "samples", "cast-player"), ["cast"]]]) assert.ok(rk.installSdk(sample, parts, false).every((f) => f.state === "same"), "samples carry the current SDK");
});

await test("check: asks for rsg_version 1.3, the launch beacon and roInput, and refuses UpdateLastKeypressTime", async () => {
  for (const good of [HELLO, PARTY]) {
    const ok = await rk.checkChannel(good);
    assert.equal(ok.summary.errors, 0, JSON.stringify(ok.checks.filter((c) => c.status === "fail")));
  }
  const dir = path.join(tmp, "cert");
  fs.cpSync(HELLO, dir, { recursive: true, filter: (f) => !/[\\/]dist$/.test(f) });
  const edit = (f, a, b) => fs.writeFileSync(path.join(dir, f), fs.readFileSync(path.join(dir, f), "utf8").replace(a, b));
  edit("manifest", "rsg_version=1.3", "rsg_version=1.2");
  edit("components/MainScene.bs", 'm.top.signalBeacon("AppLaunchComplete")', "' m.top.signalBeacon(\"AppLaunchComplete\")");
  edit("source/main.bs", 'CreateObject("roInput")', 'CreateObject("roDeviceInfo")');
  edit("source/main.bs", "openDeepLink(scene, args)", "openDeepLink(scene, args)\n    CreateObject(\"roDeviceInfo\").UpdateLastKeyPressTime()");
  const r = await rk.checkChannel(dir);
  const bad = r.checks.filter((c) => c.status === "fail").map((c) => c.id);
  for (const id of ["CERT-RSG-VERSION", "CERT-LAUNCH-BEACON", "CERT-DEEPLINK-INPUT", "CERT-DEPRECATED-API"]) assert.ok(bad.includes(id), `${id} in ${bad}`);
});

await test("mcp: party_test plays inside the allowed folders only", async () => {
  const root = path.join(tmp, "mcp");
  fs.cpSync(PARTY, path.join(root, "p"), { recursive: true, filter: (f) => !/[\\/]dist$/.test(f) });
  const call = (id, args) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "party_test", arguments: args } });
  const steps = [{ do: "join", who: "*" }, { do: "wait-tv", text: "Press OK to start" }];
  const answers = await new Promise((ok) => {
    const c = spawn(process.execPath, [CLI, "mcp"], { env: { ...process.env, ROKUKIT_MCP_ROOTS: root }, stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    c.stdout.on("data", (d) => (out += d));
    c.on("close", () => ok(new Map(out.trim().split(/\r?\n/).map((l) => JSON.parse(l)).map((m) => [m.id, m.result]))));
    c.stdin.end([call(1, { projectDir: path.join(root, "p"), clients: ["A", "B"], relayHosts: ["party.example"], steps }), call(2, { projectDir: PARTY, clients: ["A"], steps }), call(3, { projectDir: path.join(root, "p"), clients: ["A"], steps, outDir: tmp })].join("\n"));
  });
  assert.equal(answers.get(1).isError, false, answers.get(1).content[0].text.slice(0, 500));
  for (const id of [2, 3]) assert.match(answers.get(id).content[0].text, /outside the allowed MCP workspace roots/);
});

await test("WebSocket server: refuses unmasked, oversized and broken frames and bad handshakes", async () => {
  await lab(async (origin, got) => {
    await assert.rejects(new Promise((ok, no) => http.get(`${origin}/x`, { headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-key": "short", "sec-websocket-version": "13" } }, (r) => (r.statusCode === 400 ? no(new Error("400")) : ok())).on("error", no)), /400/);
    const { WsConnection } = require("../dist/wsServer.js");
    for (const bytes of [[0x81, 1, 65], [0x82, 0xff, 0, 0, 0, 0, 0x7f, 0, 0, 0], [0x89, 0xfe, 0, 200], [0x80, 0x80, 0, 0, 0, 0], [0xc1, 0x80, 0, 0, 0, 0]]) {
      const ws = await dialWebSocket(origin.replace("http", "ws"));
      const closed = new Promise((ok) => (ws.handlers.closed = ok));
      ws.socket.write(Buffer.from(bytes));
      const code = await closed;
      assert.ok([1002, 1009].includes(code), `${bytes}: ${code}`);
    }
    void WsConnection;
    assert.ok(!got.some((g) => g.startsWith("A")));
  });
});

await test("unit tests can read the data files of the channel, and a link that a running Task holds up is reported", async () => {
  const dir = path.join(tmp, "with-data");
  fs.cpSync(PARTY, dir, { recursive: true, filter: (f) => !/[\\/](dist|node_modules)$/.test(f) });
  fs.mkdirSync(path.join(dir, "data"), { recursive: true });
  fs.writeFileSync(path.join(dir, "data/list.json"), '["one","two"]');
  fs.writeFileSync(path.join(dir, "tests/data.test.bs"), 'sub TestData()\n    assertEqual(ParseJson(ReadAsciiFile("pkg:/data/list.json")).Count(), 2)\nend sub\n');
  const r = await rk.runUnitTests(dir);
  assert.ok(r.ok && r.tests.some((t) => t.name === "TestData"), JSON.stringify(r).slice(0, 400));
  await live(dir, {}, async (tv) => {
    await tv.advance(1500);
    await tv.input({ contentid: "x", mediatype: "game" });
    await tv.advance(500);
    assert.match(tv.problems().join(" "), /Main goes on only after the running Task has ended/);
  });
});

await test("NetBroker: blocks protocol-relative/backslash SSRF, bad mapHosts, invalid ports, header collisions and cyclic playlists", async () => {
  const { NetBroker, parseMapHost } = require("../dist/netBroker.js");
  for (const bad of [
    "api.example.com=http://user:pass@127.0.0.1:8080",
    "api.example.com=http://127.0.0.1:8080/prefix",
    "api.example.com=https://127.0.0.1:8080",
    "api.example.com=http://169.254.169.254:80",
  ]) {
    assert.throws(() => parseMapHost(bad), /only point at this computer/, bad);
  }
  assert.deepEqual(parseMapHost("API.Example.com=127.0.0.1:8080"), ["api.example.com", "http://127.0.0.1:8080"]);

  const events = [];
  const broker = new NetBroker(
    {
      allowLocal: true,
      mapHosts: {
        "api.example.com": "http://127.0.0.1:8080",
        "bad-host.example": "http://169.254.169.254:80",
        "bad-scheme.example": "https://127.0.0.1:8080",
        "bad-creds.example": "http://u:p@127.0.0.1:8080",
      },
    },
    (e) => events.push(e)
  );
  try {
    for (const tricky of [
      "https://api.example.com//169.254.169.254/latest/meta-data/",
      "https://api.example.com/\\169.254.169.254/latest/meta-data/",
      "http://api.example.com//@169.254.169.254/",
    ]) {
      const resolved = broker.resolve(tricky);
      assert.ok(resolved, tricky);
      assert.equal(resolved.origin, "http://127.0.0.1:8080", tricky);
      assert.equal(resolved.hostname, "127.0.0.1", tricky);
    }
    assert.equal(broker.resolve("https://bad-host.example/a"), null);
    assert.equal(broker.resolve("https://bad-scheme.example/a"), null);
    assert.equal(broker.resolve("https://bad-creds.example/a"), null);

    // Invalid ports / non-loopback mapped hosts never throw uncaught RangeError.
    broker.handle({ op: "tcp-open", id: 1, host: "bad-host.example", port: 80 });
    broker.handle({ op: "tcp-open", id: 2, host: "127.0.0.1", port: 80.5 });
    broker.handle({ op: "tcp-listen", id: 3, port: 99999 });
    broker.handle({ op: "udp-bind", id: 4, port: -1 });
    broker.handle({ op: "udp-send", id: 5, host: "not-an-ip", port: 99999, data: new Uint8Array([1]) });
    broker.handle({ op: "http", id: 6, method: "GET\r\nEvil: 1", url: "http://127.0.0.1:8080/", headers: {} });
    await new Promise((r) => setTimeout(r, 30));
    for (const id of [1, 2, 3, 4]) assert.ok(events.some((e) => e.id === id && e.k === "fail"), `id ${id}`);
    assert.ok(events.some((e) => e.id === 6 && e.k === "http" && e.status === -3));

    // Cyclic .m3u8 stops cleanly at depth cap and mixed-case Host headers cannot override url.host.
    let hits = 0;
    let seenHost = "";
    const srv = http.createServer((req, res) => {
      hits++;
      seenHost = String(req.headers.host ?? "");
      if (req.url === "/loop.m3u8") {
        res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" }).end("#EXTM3U\nloop.m3u8\n");
      } else {
        res.writeHead(200).end("ok");
      }
    });
    await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
    const port = srv.address().port;
    try {
      const grabbed = await broker.grab(`http://127.0.0.1:${port}/loop.m3u8`);
      assert.equal(grabbed, null);
      assert.ok(hits > 0 && hits <= 6, `cyclic m3u8 requested ${hits} times`);
      broker.handle({ op: "http", id: 7, method: "GET", url: `http://127.0.0.1:${port}/ping`, headers: { Host: "evil.example", "X-Bad": "a\r\nb" } });
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(seenHost, `127.0.0.1:${port}`);
    } finally {
      await new Promise((ok) => srv.close(ok));
    }
  } finally {
    broker.close();
  }
});

await test("RkWebSocket: disables NotifyWritable when idle, rejects fake 101 & reserved control opcodes, hardens rkSplitUrl", async () => {
  // 1. Live channel verifying zero idle roSocketEvent spin (NotifyWritable turned off after handshake/send)
  let serverWs = null;
  const wsSrv = http.createServer();
  wsSrv.on("upgrade", (req, socket, head) => {
    const ws = acceptWebSocket(req, socket, head);
    if (!ws) return;
    serverWs = ws;
    ws.handlers.text = (t) => {
      if (t === "ping-me") ws.send("pong-back");
      else if (t === "bad-ctrl") socket.write(Buffer.from([0x8b, 0x00]));
    };
  });
  await new Promise((ok) => wsSrv.listen(0, "127.0.0.1", ok));
  const wsPort = wsSrv.address().port;

  // 2. Raw TCP server returning deceptive "HTTP/1.1 404 Not Found 101" with a valid Sec-WebSocket-Accept
  const crypto = require("node:crypto");
  const net = require("node:net");
  const fakeSrv = net.createServer((sock) => {
    let buf = "";
    sock.on("data", (d) => {
      buf += d.toString("latin1");
      if (!buf.includes("\r\n\r\n")) return;
      const key = /Sec-WebSocket-Key:\s*([^\r\n]+)/i.exec(buf)?.[1]?.trim() ?? "";
      const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      sock.end(`HTTP/1.1 404 Not Found 101\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    });
  });
  await new Promise((ok) => fakeSrv.listen(0, "127.0.0.1", ok));
  const fakePort = fakeSrv.address().port;

  const dir = path.join(tmp, "ws-busy-check");
  fs.mkdirSync(path.join(dir, "source"), { recursive: true });
  fs.writeFileSync(path.join(dir, "manifest"), "title=WsCheck\nmajor_version=1\nminor_version=0\nbuild_version=1\nrsg_version=1.3\n");
  fs.copyFileSync(path.join(REPO, "sdk", "rokukit-net.bs"), path.join(dir, "source", "rokukit-net.bs"));
  fs.writeFileSync(
    path.join(dir, "source", "main.bs"),
    `sub Main(args as object)
    port = CreateObject("roMessagePort")
    ' Validate rkSplitUrl hardening
    bad1 = rkSplitUrl("ws://127.0.0.1:80abc/x") = invalid
    bad2 = rkSplitUrl("ws://127.0.0.1:80/x" + Chr(13) + Chr(10) + "Evil: 1") = invalid
    bad3 = rkSplitUrl("ws://user@127.0.0.1:80/x") = invalid
    print "SPLIT " + bad1.ToStr() + " " + bad2.ToStr() + " " + bad3.ToStr()

    ' Deceptive 404 ... 101 must fail with 1002
    fake = new RkWebSocket(port)
    fake.open("ws://127.0.0.1:${fakePort}/x")
    clock = CreateObject("roTimespan")
    while clock.TotalMilliseconds() < 1500
        msg = wait(50, port)
        for each e in fake.handle(msg)
            print "FAKE " + e.kind + " " + rkNumber(e.code, 0).ToStr()
            if e.kind = "closed" then exit while
        end for
        for each e in fake.tick()
            print "FAKE " + e.kind + " " + rkNumber(e.code, 0).ToStr()
            if e.kind = "closed" then exit while
        end for
    end while

    ' Real WS: after open + echo, idle wait(60, port) must NOT spin on roSocketEvent
    ws = new RkWebSocket(port)
    ws.open("ws://127.0.0.1:${wsPort}/ws", { "X-Test": "ok" + Chr(13) + Chr(10) + "Injected: bad" })
    gotEcho = false
    idleEvents = 0
    idleStarted = 0
    sentBad = false
    clock.Mark()
    while clock.TotalMilliseconds() < 2500
        msg = wait(60, port)
        if gotEcho and not sentBad and type(msg) = "roSocketEvent" then idleEvents = idleEvents + 1
        events = ws.handle(msg)
        events.Append(ws.tick())
        for each e in events
            if e.kind = "open"
                ws.sendText("ping-me")
            else if e.kind = "text" and e.text = "pong-back"
                gotEcho = true
                idleStarted = clock.TotalMilliseconds()
            else if e.kind = "closed"
                print "CLOSED " + e.code.ToStr()
                return
            end if
        end for
        if gotEcho and not sentBad and clock.TotalMilliseconds() - idleStarted >= 250
            print "IDLE_EVENTS " + idleEvents.ToStr()
            sentBad = true
            ws.sendText("bad-ctrl")
        end if
    end while
end sub\n`
  );
  try {
    await live(dir, { net: { allowLocal: true } }, async (tv) => {
      const end = Date.now() + 5000;
      while (!tv.ended && Date.now() < end) await tv.advance(50);
      const lines = said(tv);
      assert.ok(lines.includes("SPLIT true true true"), lines.join("\n"));
      assert.ok(lines.includes("FAKE closed 1002"), lines.join("\n"));
      assert.ok(lines.includes("IDLE_EVENTS 0"), `expected 0 idle socket wakeups, got: ${lines.join("\n")}`);
      assert.ok(lines.includes("CLOSED 1002"), lines.join("\n"));
      assert.deepEqual(tv.problems(), []);
    });
  } finally {
    serverWs?.destroy();
    await new Promise((ok) => wsSrv.close(ok));
    await new Promise((ok) => fakeSrv.close(ok));
  }
});

await test("RkRoomHost: splits oversized 413 batches and drops permanent 400 items without wedging", async () => {
  const received = [];
  let saw413 = 0;
  let saw400 = 0;
  const mockRelay = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    if (req.url === "/api/tv/room") {
      res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ v: 1, code: "TEST1", token: "t".repeat(40), join: "http://relay/TEST1" }));
      return;
    }
    if (req.url.startsWith("/api/tv/TEST1/poll")) {
      setTimeout(() => {
        if (!res.destroyed) res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ epoch: "e1", events: [] }));
      }, 150);
      return;
    }
    if (req.url === "/api/tv/TEST1/send") {
      const out = body.out ?? [];
      if (out.length > 2) {
        saw413++;
        res.writeHead(413, { "content-type": "application/json" }).end('{"error":"too big"}');
        return;
      }
      if (out.some((p) => p.d && p.d.bad === true)) {
        saw400++;
        res.writeHead(400, { "content-type": "application/json" }).end('{"error":"bad payload"}');
        return;
      }
      for (const p of out) if (p.d && p.d.seq !== undefined) received.push(p.d.seq);
      res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
  });
  await new Promise((ok) => mockRelay.listen(0, "127.0.0.1", ok));
  const port = mockRelay.address().port;
  const dir = path.join(tmp, "room-413-check");
  fs.mkdirSync(path.join(dir, "source"), { recursive: true });
  fs.writeFileSync(path.join(dir, "manifest"), "title=RoomCheck\nmajor_version=1\nminor_version=0\nbuild_version=1\nrsg_version=1.3\n");
  fs.copyFileSync(path.join(REPO, "sdk", "rokukit-net.bs"), path.join(dir, "source", "rokukit-net.bs"));
  fs.writeFileSync(
    path.join(dir, "source", "main.bs"),
    `sub Main(args as object)
    port = CreateObject("roMessagePort")
    room = new RkRoomHost(port, "http://127.0.0.1:${port}", "test")
    room.open()
    phase = 0
    phaseAt = 0
    clock = CreateObject("roTimespan")
    while clock.TotalMilliseconds() < 4000
        msg = wait(40, port)
        events = room.handle(msg)
        events.Append(room.tick())
        for each e in events
            if e.kind = "ready" and phase = 0
                phase = 1
                phaseAt = clock.TotalMilliseconds()
                for i = 1 to 5
                    room.send(0, { seq: i })
                end for
            end if
        end for
        if phase = 1 and clock.TotalMilliseconds() - phaseAt >= 900
            phase = 2
            phaseAt = clock.TotalMilliseconds()
            room.send(0, { bad: true })
        else if phase = 2 and clock.TotalMilliseconds() - phaseAt >= 300
            phase = 3
            phaseAt = clock.TotalMilliseconds()
            room.send(0, { seq: 99 })
        else if phase = 3 and clock.TotalMilliseconds() - phaseAt >= 500
            print "DONE"
            room.close()
            return
        end if
    end while
end sub\n`
  );
  try {
    await live(dir, { net: { allowLocal: true } }, async (tv) => {
      const end = Date.now() + 6000;
      while (!tv.ended && Date.now() < end) await tv.advance(50);
      assert.ok(said(tv).includes("DONE"), said(tv).join("\n"));
      assert.ok(saw413 >= 1, "expected initial 5-item batch to hit 413 and split");
      assert.equal(saw400, 1, "bad item hits 400 once and is dropped");
      assert.deepEqual([...received].sort((a, b) => a - b), [1, 2, 3, 4, 5, 99], `received: ${received}`);
      assert.deepEqual(tv.problems(), []);
    });
  } finally {
    await new Promise((ok) => mockRelay.close(ok));
  }
});

await test("PartyRelay: concurrent long-poll teardown never clobbers the newer poll waiter", async () => {
  const relay = await new rk.PartyRelay({ pollMs: 5000 }).start();
  try {
    const reqJson = (method, urlPath, headers = {}, body) =>
      new Promise((ok, no) => {
        const req = http.request(`${relay.origin}${urlPath}`, { method, headers }, (res) => {
          const parts = [];
          res.on("data", (d) => parts.push(d));
          res.on("end", () => ok({ status: res.statusCode, json: JSON.parse(Buffer.concat(parts).toString("utf8")) }));
        });
        req.on("error", no);
        req.end(body ? JSON.stringify(body) : undefined);
      });
    const opened = (await reqJson("POST", "/api/tv/room", {}, { v: 1, app: "test" })).json;
    const auth = { "x-room-token": opened.token };
    const first = (await reqJson("GET", `/api/tv/${opened.code}/poll?after=0&epoch=`, auth)).json;
    const pollA = reqJson("GET", `/api/tv/${opened.code}/poll?after=0&epoch=${first.epoch}`, auth);
    await new Promise((r) => setTimeout(r, 40));
    const pollB = reqJson("GET", `/api/tv/${opened.code}/poll?after=0&epoch=${first.epoch}`, auth);
    const resA = await pollA;
    assert.equal(resA.status, 200);
    await new Promise((r) => setTimeout(r, 60));
    const t0 = Date.now();
    const phone = new rk.VirtualPhone("Zoe", relay.origin, () => opened.code, 1);
    await phone.join();
    const resB = await pollB;
    const elapsed = Date.now() - t0;
    phone.drop();
    assert.equal(resB.status, 200);
    assert.ok(resB.json.events.some((e) => e.t === "join" && e.name === "Zoe"), JSON.stringify(resB.json));
    assert.ok(elapsed < 1500, `pollB should wake immediately on join, took ${elapsed}ms`);
  } finally {
    await relay.stop();
  }
});

await test("party-test: fails when layout problems are detected and rejects non-http or credentialed --relay", async () => {
  for (const badRelay of ["https://127.0.0.1:8787", "http://user:pass@127.0.0.1:8787"]) {
    const r = await rk.runPartyTest({ projectDir: PARTY, script: { clients: ["A"], steps: [{ do: "join" }] }, relay: badRelay, outDir: path.join(tmp, "bad-relay") });
    assert.equal(r.ok, false, badRelay);
    assert.match(r.error, /http:\/\/ server on this computer/, badRelay);
  }
  const dir = path.join(tmp, "party-layout-fail");
  fs.cpSync(PARTY, dir, { recursive: true, filter: (f) => !/[\\/](dist|node_modules)$/.test(f) });
  const xmlPath = path.join(dir, "components", "MainScene.xml");
  fs.writeFileSync(
    xmlPath,
    fs.readFileSync(xmlPath, "utf8").replace("</children>", '<Label id="oob" text="OUTSIDE SAFE AREA" translation="[0, 0]" width="400" height="40" /></children>')
  );
  const r = await rk.runPartyTest({
    projectDir: dir,
    outDir: path.join(tmp, "party-layout-out"),
    script: { clients: ["Ann"], relayHosts: ["party.example"], steps: [{ do: "wait-tv", text: "OUTSIDE SAFE AREA" }, { do: "frame", name: "oob" }] },
  });
  assert.ok(r.layout.length > 0, "expected layout problems");
  assert.equal(r.ok, false, "party-test must fail on layout problems");
  assert.match(r.error, /Layout problems:/);
});

await test("wsServer, ByteArray and TrueTypeFont: RFC 6455 & bounds hardening", async () => {
  const { ByteArray, int } = require("../dist/brsNative.js");
  const { TrueTypeFont } = require("../dist/font.js");
  const ba = new ByteArray();
  assert.throws(() => ba.set(int(70 * 1024 * 1024), int(1)), /limited to 64 MB/);
  ba.set(int(-1), int(1));
  assert.equal(ba.bytes.length, 0);

  // Truncated head table throws clear error instead of RangeError
  const fakeTtf = Buffer.alloc(12 + 16 + 10);
  fakeTtf.write("\x00\x01\x00\x00", 0, "latin1");
  fakeTtf.writeUInt16BE(1, 4);
  fakeTtf.write("head", 12, "latin1");
  fakeTtf.writeUInt32BE(28, 20);
  fakeTtf.writeUInt32BE(10, 24);
  assert.throws(() => new TrueTypeFont(fakeTtf), /table is truncated/);

  await assert.rejects(dialWebSocket("http://127.0.0.1:1/ws"), /Only ws:\/\//);
  await assert.rejects(dialWebSocket("wss://127.0.0.1:1/ws"), /Only ws:\/\//);

  await lab(async (origin) => {
    // Non-base64 24-char Sec-WebSocket-Key rejected with 400
    await assert.rejects(
      new Promise((ok, no) =>
        http
          .get(`${origin}/x`, { headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-key": "!!!!!!!!!!!!!!!!!!!!!!!!", "sec-websocket-version": "13" } }, (r) =>
            r.statusCode === 400 ? no(new Error("400")) : ok()
          )
          .on("error", no)
      ),
      /400/
    );
    // Reserved control opcode 0x8b and 1-byte close frame rejected with 1002
    for (const bytes of [[0x8b, 0x80, 1, 2, 3, 4], [0x88, 0x81, 0, 0, 0, 0, 0x03]]) {
      const ws = await dialWebSocket(origin.replace("http", "ws"));
      const closed = new Promise((ok) => (ws.handlers.closed = ok));
      ws.socket.write(Buffer.from(bytes));
      assert.equal(await closed, 1002, JSON.stringify(bytes));
    }
    // Close reason >123 bytes is safely truncated to valid RFC 6455 control frame (<=125B)
    const ws = await dialWebSocket(origin.replace("http", "ws"));
    const closed = new Promise((ok) => (ws.handlers.closed = ok));
    ws.close(1000, "r".repeat(250));
    assert.equal(await closed, 1000);
  });
});

await Promise.all(Array.from({ length: 4 }, async () => { for (let next; (next = queue.shift()); ) await runOne(...next); }));
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nSummary: ${passed}/${passed + failures.length} live tests passed`);
if (failures.length) {
  console.error(`Failed: ${failures.join("; ")}`);
  process.exit(1);
}
process.exit(0);
