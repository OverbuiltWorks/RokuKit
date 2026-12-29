// RokuCast: the muxer, the bridge and its security, ffmpeg as a source, and the whole way to a simulated TV and back.
// Checks that need ffmpeg are counted as skipped without it, never as passed.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import dgram from "node:dgram";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const mux = require("../dist/castMux.js");
const cast = require("../dist/cast.js");
const { LiveChannel } = require("../dist/live.js");
const { PNG } = require("pngjs");
const { RokuCastBridge, CastSegmenter, FfmpegSource } = cast;

const RUNTIME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(RUNTIME, "..");
const SAMPLE = path.join(ROOT, "samples", "cast-player");
const FRAMES = path.join(SAMPLE, "dist", "frames");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "rokukit-cast-"));
const HERE = "127.0.0.1";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
let skipped = 0;
async function test(name, run) {
  const from = Date.now();
  try {
    await run();
    passed++;
    console.log(`  [PASS] ${name} (${Date.now() - from}ms)`);
  } catch (e) {
    failed++;
    console.error(`  [FAIL] ${name}: ${e?.stack ?? e}`);
  }
}
const ffmpeg = await FfmpegSource.find();
const ffprobe = spawnSync("ffprobe", ["-version"], { windowsHide: true }).status === 0;
async function withFfmpeg(name, run) {
  if (ffmpeg && ffprobe) return test(name, run);
  skipped++;
  console.log(`  [SKIPPED] ${name}: ffmpeg and ffprobe are not installed`);
}
async function until(ready, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await ready()) return;
    await sleep(25);
  }
  throw new Error(`timed out after ${ms} ms: ${what}`);
}

// ---- a TS reader that knows nothing of the writer

function readTs(ts) {
  assert.equal(ts.length % 188, 0, "whole packets");
  const counters = new Map();
  const open = new Map();
  const out = { pes: [], pcr: [], tables: [], packets: [], counters };
  const close = (pid) => {
    const p = open.get(pid);
    if (p) out.pes[p.index] = { pid, rai: p.rai, ...readPes(Buffer.concat(p.parts)) };
    open.delete(pid);
  };
  for (let i = 0; i < ts.length; i += 188) {
    const p = ts.subarray(i, i + 188);
    assert.equal(p[0], 0x47, `sync byte of packet ${i / 188}`);
    assert.equal(p[1] & 0x80, 0, "no transport error");
    const start = (p[1] & 0x40) !== 0;
    const pid = ((p[1] & 31) << 8) | p[2];
    const afc = (p[3] >> 4) & 3;
    const cc = p[3] & 15;
    let at = 4;
    let rai = false;
    if (afc & 2) {
      const n = p[4];
      assert.ok(afc === 2 ? n === 183 : n <= 182, `adaptation field of ${n} bytes`);
      if (n > 0) {
        rai = (p[5] & 0x40) !== 0;
        if (p[5] & 0x10) out.pcr.push({ pid, base: p.readUInt32BE(6) * 2 + (p[10] >> 7), packet: i / 188 });
        for (let k = 6 + (p[5] & 0x10 ? 6 : 0); k < 5 + n; k++) assert.equal(p[k], 255, "stuffing");
      }
      at = 5 + n;
    }
    const before = counters.get(pid);
    if (before !== undefined) assert.equal(cc, afc & 1 ? (before + 1) & 15 : before, `continuity counter of pid ${pid} in packet ${i / 188}`);
    counters.set(pid, cc);
    if (!(afc & 1)) continue;
    const body = p.subarray(at);
    if (pid === 0 || pid === 0x1000) {
      assert.ok(start);
      const length = ((body[2] & 15) << 8) | body[3];
      const table = body.subarray(1, 4 + length);
      assert.equal(mux.crc32Mpeg(table), 0, "table CRC");
      out.tables.push({ pid, table });
      continue;
    }
    if (start) {
      close(pid);
      open.set(pid, { rai, parts: [], index: out.pes.push(null) - 1 });
    }
    assert.ok(open.has(pid), "data before the start of a packet");
    open.get(pid).parts.push(body);
  }
  for (const pid of [...open.keys()]) close(pid);
  return out;
}
function readPes(b) {
  assert.equal(b.readUIntBE(0, 3), 1, "PES start code");
  const length = b.readUInt16BE(4);
  if (length) assert.equal(b.length, 6 + length, "PES length");
  assert.equal(b[7] >> 6, 2, "PTS only");
  assert.equal(b[9] & 0xf1, 0x21, "PTS marker bits");
  assert.equal((b[11] & 1) & (b[13] & 1), 1, "PTS marker bits");
  const pts = ((b[9] >> 1) & 7) * 2 ** 30 + (b[10] << 22) + ((b[11] >> 1) << 15) + (b[12] << 7) + (b[13] >> 1);
  return { stream: b[3], length, pts, data: b.subarray(9 + b[8]) };
}

// ---- made-up media: the shape is right, there is nothing to see

const SPS = Buffer.from([0x67, 0x64, 0, 0x1f, 0xac, 0xd9]);
const PPS = Buffer.from([0x68, 0xeb, 0xe3, 0xcb]);
const nal = (type, size, fill = 0x55) => Buffer.concat([Buffer.from([type]), Buffer.alloc(size, fill)]);
const SC = Buffer.from([0, 0, 0, 1]);
const picture = (key, size = 500, sets = key) => Buffer.concat([...(sets ? [SC, SPS, SC, PPS] : []), SC, nal(key ? 0x65 : 0x41, size)]);
const AAC = { sampleRate: 48000, channels: 2 };
const sound = (n = 60) => Buffer.alloc(n, 0x33);
/** A second of video at `fps` and of sound. */
function feed(target, { from = 0, seconds = 1, fps = 30, size = 500, audio = true, gop = fps } = {}) {
  const video = target.video ? (d, t, k) => target.video(d, t, k) : (d, t, k) => target.pushVideo(d, t, k);
  const say = target.audio ? (d, t) => target.audio(d, t, "raw", AAC) : (d, t) => target.pushAudio(d, t, "raw", AAC);
  let a = Math.ceil((from * 48000) / 1024);
  for (let i = 0; i < seconds * fps; i++) {
    const t = from + i / fps;
    video(picture(i % gop === 0, size), t * 1e6, i % gop === 0);
    for (; audio && (a * 1024) / 48000 < t + 1 / fps; a++) say(sound(), ((a * 1024) / 48000) * 1e6);
  }
}
const pieces = (s) => [...s.playlist().matchAll(/^(\d+)\.ts$/gm)].map((m) => ({ n: Number(m[1]), ts: readTs(s.segment(Number(m[1]))) }));

console.log("RokuCast: media");

await test("MPEG-TS: packets, tables with CRC, counters across segments, every stuffing length", () => {
  const m = new mux.TsMuxer();
  const last = new Map();
  let t = 180000;
  for (let round = 0; round < 3; round++) {
    const frames = [];
    for (let size = 1; size <= 420; size++) {
      frames.push({ kind: "video", pts: t, data: crypto.randomBytes(size), key: size === 1 });
      frames.push({ kind: "audio", pts: t + 10, data: crypto.randomBytes(size) });
      t += 3000;
    }
    const ts = m.segment(frames, true);
    const r = readTs(ts);
    for (const p of [0, 0x1000]) assert.equal(r.tables.filter((x) => x.pid === p).length, 1);
    const pmt = r.tables[1].table;
    assert.deepEqual([pmt[12], ((pmt[13] & 31) << 8) | pmt[14], pmt[17], ((pmt[18] & 31) << 8) | pmt[19]], [0x1b, 0x100, 0x0f, 0x101]);
    for (const pid of [0x100, 0x101]) {
      const got = r.pes.filter((p) => p.pid === pid);
      const sent = frames.filter((f) => (f.kind === "video") === (pid === 0x100));
      assert.equal(got.length, sent.length);
      got.forEach((g, i) => assert.ok(g.data.equals(sent[i].data) && g.pts === sent[i].pts, `frame ${i} of pid ${pid}`));
      assert.equal(got[0].rai, pid === 0x100, "random access only at the key picture");
    }
    assert.ok(r.pcr.length >= 420 && r.pcr.every((p) => p.pid === 0x100));
    // The first counter of this segment follows the last of the one before.
    for (let i = 0; i < ts.length; i += 188) {
      const pid = ((ts[i + 1] & 31) << 8) | ts[i + 2];
      if (last.has(pid)) assert.equal(ts[i + 3] & 15, (last.get(pid) + 1) & 15, `pid ${pid} goes on`);
      last.delete(pid);
    }
    for (const [pid, cc] of r.counters) last.set(pid, cc);
  }
});

await test("MPEG-TS: 33-bit timestamps and clock wrap", () => {
  const start = 2 ** 33 - 90000;
  const frames = Array.from({ length: 60 }, (_, i) => ({ kind: "video", pts: start + i * 3000, data: Buffer.from([1, 2, 3]), key: i === 0 }));
  const r = readTs(new mux.TsMuxer().segment(frames, false));
  assert.deepEqual(r.pes.map((p) => p.pts), frames.map((f) => f.pts % 2 ** 33));
  assert.equal(r.pes[30].pts, 0);
  for (const [i, c] of r.pcr.entries()) assert.equal(((r.pes[i].pts - c.base + 2 ** 33) % 2 ** 33), 45000, "the clock runs half a second ahead, also over the wrap");
  assert.equal(r.tables[1].table.length, 3 + 5 + 4 + 5 + 4, "without sound the table lists only the picture");
});

await test("MPEG-TS: the clock goes on when the picture stands still", () => {
  const frames = [{ kind: "video", pts: 180000, data: Buffer.alloc(100), key: true }];
  for (let i = 0; i < 90; i++) frames.push({ kind: "audio", pts: 180000 + i * 1920, data: Buffer.alloc(50) });
  const { pcr } = readTs(new mux.TsMuxer().segment(frames, true));
  for (let i = 1; i < pcr.length; i++) assert.ok(pcr[i].base - pcr[i - 1].base <= 9000, `${pcr[i].base - pcr[i - 1].base} ticks between clock references`);
  assert.ok(pcr.length > 15);
});

await test("AVCC: description and lengths become Annex B, SPS and PPS before every IDR, broken data throws", () => {
  const len = (n, size) => { const b = Buffer.alloc(size); b.writeUIntBE(n.length, 0, size); return Buffer.concat([b, n]); };
  for (const size of [1, 2, 4]) {
    const avcC = Buffer.concat([Buffer.from([1, 0x64, 0, 0x1f, 0xfc | (size - 1), 0xe1, 0, SPS.length]), SPS, Buffer.from([1, 0, PPS.length]), PPS]);
    const idr = nal(0x65, 200);
    const nals = mux.splitAnnexB(cast.avccToAnnexB(Buffer.concat([len(nal(6, 3), size), len(idr, size)]), avcC));
    assert.deepEqual(nals.map((n) => n[0] & 31), [7, 8, 6, 5]);
    assert.ok(nals[0].equals(SPS) && nals[1].equals(PPS) && nals[3].equals(idr));
    assert.deepEqual(mux.splitAnnexB(cast.avccToAnnexB(len(nal(0x41, 20), size), avcC)).map((n) => n[0] & 31), [1]);
    assert.throws(() => cast.avccToAnnexB(Buffer.concat([len(idr, size), Buffer.from([0xff])]), avcC), /Broken AVCC/);
  }
  for (const bad of [Buffer.alloc(0), Buffer.from([1, 2, 3]), Buffer.from([1, 0x64, 0, 0x1f, 0xff, 0xe1, 0xff, 0xff, 1, 2])]) assert.throws(() => cast.parseAvcC(bad), /avcC/);
});

await test("AAC: descriptions, ADTS headers there and back, only AAC-LC", () => {
  assert.deepEqual(cast.parseAudioConfig(Buffer.from([0x11, 0x90])), { sampleRate: 48000, channels: 2 });
  assert.deepEqual(cast.parseAudioConfig(Buffer.from([0x12, 0x08])), { sampleRate: 44100, channels: 1 });
  assert.throws(() => cast.parseAudioConfig(Buffer.from([0x2b, 0x92])), /AAC-LC/);
  const two = Buffer.concat([mux.toAdts(sound(300), AAC), mux.toAdts(sound(9), AAC), Buffer.from([0xff, 0xf1, 0x4c])]);
  const got = mux.splitAdts(two);
  assert.deepEqual(got.map((g) => [g.config.sampleRate, g.config.channels, g.frame.length]), [[48000, 2, 307], [48000, 2, 16]]);
  assert.deepEqual(mux.splitAdts(Buffer.from("not sound at all")), []);
  assert.throws(() => mux.toAdts(Buffer.alloc(9000), AAC));
});

await test("Playlist: version 3, whole segments, numbers, target length, breaks, start offset", () => {
  const s = new CastSegmenter({ window: 4, startOffset: 2.5 });
  assert.equal(s.playlist(), null, "nothing to play yet");
  for (let i = 0; i < 9; i++) feed(s, { from: i });
  const text = s.playlist();
  assert.ok(text.startsWith("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:4\n"));
  assert.ok(text.includes("#EXT-X-START:TIME-OFFSET=-2.500\n"));
  assert.deepEqual(text.match(/^\d+\.ts$/gm), ["4.ts", "5.ts", "6.ts", "7.ts"]);
  assert.doesNotMatch(text, /PART|ENDLIST|DISCONTINUITY|SKIP/);
  assert.ok(s.segment(1) && !s.segment(0), "three older ones stay for players that still ask");
  const w = (d, target) => mux.writePlaylist([{ n: 7, seconds: d, discontinuity: true }], { target, discontinuitySequence: 3 });
  assert.match(w(1, 2), /#EXT-X-DISCONTINUITY-SEQUENCE:3\n#EXT-X-DISCONTINUITY\n#EXTINF:1\.00000,\n7\.ts\n$/);
  // An encoder with rare key pictures: longer segments, and a target length that is right for them and never shrinks.
  const slow = new CastSegmenter({ window: 4 });
  feed(slow, { seconds: 6, gop: 80 });
  const durations = [...slow.playlist().matchAll(/#EXTINF:([\d.]+)/g)].map((m) => Number(m[1]));
  const target = Number(/TARGETDURATION:(\d+)/.exec(slow.playlist())[1]);
  assert.ok(durations.length >= 2 && durations.every((d) => Math.abs(d - 80 / 30) < 0.001 && Math.round(d) <= target), `${durations} within ${target}`);
  for (let i = 6; i < 14; i++) feed(slow, { from: i });
  assert.equal(Number(/TARGETDURATION:(\d+)/.exec(slow.playlist())[1]), target);
});

await test("Segments: begin with SPS, PPS and an IDR picture whatever the flags say; no key picture, no stream", () => {
  let asked = 0;
  const s = new CastSegmenter();
  s.onKeyFrameNeeded = () => asked++;
  for (let i = 0; i < 10; i++) assert.equal(s.video(picture(false), i * 33333, true), false, "says key, is none");
  assert.ok(asked >= 10 && s.droppedVideo === 10 && s.playlist() === null);
  assert.equal(s.video(picture(true, 500, false), 400000, true), false, "an IDR picture without SPS and PPS cannot be decoded");
  s.video(Buffer.concat([SC, SPS, SC, PPS]), 0, false);
  asked = 0;
  for (let i = 0; i < 95; i++) s.video(picture(i % 30 === 0, 500, false), 500000 + i * 33333, false);
  assert.equal(s.made, 3);
  assert.equal(asked, 3, "asks once when a segment is due");
  for (const p of pieces(s)) {
    const first = p.ts.pes[0];
    assert.equal(first.pid, 0x100);
    assert.deepEqual(mux.splitAnnexB(first.data).map((n) => n[0] & 31), [9, 7, 8, 5]);
    assert.ok(first.rai);
  }
  for (const junk of [Buffer.alloc(0), Buffer.from("nonsense"), Buffer.alloc(50)]) assert.equal(s.video(junk, 9e6, true), false);
  assert.equal(s.video(picture(true), NaN, true), false);
  assert.equal(s.video("text", 0, true), false);
});

await test("Time: jumps ahead, jumps back and small steps back give one break each and a steady clock", () => {
  const s = new CastSegmenter({ window: 20 });
  feed(s, { from: 100, seconds: 2 });
  feed(s, { from: 0, seconds: 2 });
  feed(s, { from: 5000, seconds: 2 });
  const jitter = [0, 33, 30, 66, 100].map((ms) => 5002e6 + ms * 1000);
  jitter.forEach((t, i) => s.video(picture(i === 0), t, i === 0));
  s.interrupt();
  assert.equal(s.playlist().match(/#EXT-X-DISCONTINUITY$/gm).length, 2, s.playlist());
  let last = -1;
  for (const p of pieces(s)) {
    for (const f of p.ts.pes.filter((x) => x.pid === 0x100)) {
      assert.ok(f.pts > last, `${f.pts} after ${last}`);
      assert.ok(last < 0 || f.pts - last < 9000, "no hole in the clock");
      last = f.pts;
    }
    const a = p.ts.pes.filter((x) => x.pid === 0x101).map((x) => x.pts);
    a.forEach((t, i) => assert.ok(i === 0 || t > a[i - 1], "sound in order"));
  }
  assert.equal(s.droppedVideo, 0);
});

await test("Time: the break number stays right after breaks have left the playlist", () => {
  const s = new CastSegmenter({ window: 3 });
  let seen = 0;
  const of = (n) => { const t = s.playlist(); return { first: Number(/SEQUENCE:(\d+)/.exec(t)[1]), base: Number(/DISCONTINUITY-SEQUENCE:(\d+)/.exec(t)?.[1] ?? 0), here: (t.match(/#EXT-X-DISCONTINUITY$/gm) ?? []).length, n }; };
  for (let i = 0; i < 12; i++) {
    feed(s, { from: i * 1000, seconds: 1 });
    s.interrupt();
    const o = of(i);
    // Every segment after the first begins with a break, so segment n belongs to break n.
    assert.equal(o.base + o.here, i, JSON.stringify(o));
    seen++;
  }
  assert.equal(seen, 12);
});

await test("Sound: none, late, early, stopping, another format", () => {
  const audio = (p) => p.ts.pes.filter((x) => x.pid === 0x101);
  const steady = (list, what) => {
    const t = list.flatMap((p) => audio(p).map((x) => x.pts));
    t.forEach((v, i) => assert.ok(i === 0 || Math.abs(v - t[i - 1] - 1920) <= 961, `${what}: ${v - t[i - 1]} ticks between sounds`));
    return t.length;
  };
  const none = new CastSegmenter({ window: 10 });
  feed(none, { seconds: 4, audio: false });
  none.interrupt();
  assert.ok(steady(pieces(none), "none") >= 185, "silence fills in");
  const off = new CastSegmenter({ window: 10, silence: false });
  feed(off, { seconds: 2, audio: false });
  off.interrupt();
  assert.ok(pieces(off).every((p) => audio(p).length === 0));
  feed(off, { from: 2, seconds: 2 });
  off.interrupt();
  assert.ok(audio(pieces(off).at(-1)).length > 40);
  assert.equal(off.playlist().match(/#EXT-X-DISCONTINUITY$/gm).length, 1, "a track more is a break");
  const late = new CastSegmenter({ window: 10 });
  feed(late, { seconds: 2, audio: false });
  feed(late, { from: 2, seconds: 2 });
  late.interrupt();
  steady(pieces(late), "late");
  assert.doesNotMatch(late.playlist(), /DISCONTINUITY/, "real sound follows the silence without a break");
  const early = new CastSegmenter({ window: 10 });
  for (let i = 0; i < 40; i++) early.audio(sound(), i * 21333, "raw", AAC);
  feed(early, { from: 0.5, seconds: 2 });
  early.interrupt();
  const first = pieces(early)[0];
  assert.ok(audio(first)[0].pts >= first.ts.pes[0].pts - 961, "sound from before the first picture is left out");
  steady(pieces(early), "early");
  const ends = new CastSegmenter({ window: 10 });
  feed(ends, { seconds: 2 });
  feed(ends, { from: 2, seconds: 4, audio: false });
  ends.interrupt();
  steady(pieces(ends), "stopping");
  const other = new CastSegmenter({ window: 10 });
  feed(other, { seconds: 2 });
  for (let i = 0; i < 60; i++) {
    other.video(picture(i % 30 === 0), 2e6 + i * 33333, false);
    other.audio(sound(), 2e6 + i * 23219, "raw", { sampleRate: 44100, channels: 1 });
  }
  other.interrupt();
  assert.equal(other.playlist().match(/#EXT-X-DISCONTINUITY$/gm).length, 1);
  for (const p of pieces(other)) {
    const kinds = new Set(audio(p).map((x) => `${(x.data[2] >> 2) & 15}`));
    assert.equal(kinds.size, 1, "one format in a segment");
  }
  assert.equal(other.audio(Buffer.from([1, 2]), 0, "adts"), false);
  assert.equal(other.audio(sound(), 0, "raw"), false, "raw sound needs a description");
});

await test("Memory: bounded with huge pictures, without key pictures, and with sound alone", () => {
  const max = 8 * 1024 * 1024;
  const s = new CastSegmenter({ maxBytes: max, window: 5 });
  let most = 0;
  const watch = () => (most = Math.max(most, s.bytes));
  for (let i = 0; i < 400; i++) { s.video(picture(i % 30 === 0, 200_000), i * 33333, false); watch(); }
  assert.ok(most <= max * 1.02 && most > max / 3, `${most} bytes held`);
  assert.ok(s.droppedVideo > 0 && s.made > 3);
  for (let i = 400; i < 1400; i++) { s.video(picture(false, 100_000), i * 33333, false); watch(); }
  for (let i = 0; i < 5000; i++) { s.audio(sound(1500), 1e9 + i * 21333, "raw", AAC); watch(); }
  assert.ok(most <= max * 1.02, `${most} bytes held`);
  assert.ok(s.early.length <= 256);
  assert.equal(s.video(picture(true, 3_000_000), 5e9, true), false, "one picture larger than a segment may be");
});

// ---- the bridge

console.log("RokuCast: bridge");
const bridges = new Set();
async function bridge(o = {}) {
  const b = new RokuCastBridge({ address: HERE, port: await freePort(), discoveryPort: 0, name: "Test show", ...o });
  await b.start();
  bridges.add(b);
  return b;
}
/** Free for UDP: a port that is free for TCP may be taken there. */
async function freeUdpPort() {
  const s = dgram.createSocket("udp4");
  await new Promise((ok, no) => s.once("error", no).bind(0, HERE, ok));
  const { port } = s.address();
  await new Promise((ok) => s.close(ok));
  return port;
}
async function freePort() {
  const s = net.createServer().listen(0, HERE);
  await new Promise((r) => s.once("listening", r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}
function ask(b, method, url, { headers = {}, body, from } = {}) {
  return new Promise((done, no) => {
    const req = http.request({ host: HERE, port: b.port, path: url, method, headers, localAddress: from, agent: false }, (res) => {
      const parts = [];
      res.on("data", (d) => parts.push(d));
      res.on("end", () => done({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts), json: () => JSON.parse(Buffer.concat(parts).toString()) }));
    });
    req.on("error", no);
    req.end(body);
  });
}
const pair = (b, code = b.code, from) => ask(b, "POST", "/pair", { body: JSON.stringify({ v: 1, code }), from });
const wrongCode = (b) => (b.code === "BBBB" ? "CCCC" : "BBBB");
/** A WebSocket client that can also misbehave. */
function control(b, url, headers = {}) {
  return new Promise((done, no) => {
    const s = net.connect(b.port, HERE);
    const ws = { socket: s, messages: [], closed: false, code: 0, status: "", pongs: true, masked: true };
    let inbox = Buffer.alloc(0);
    let open = false;
    s.on("connect", () => s.write(["GET " + url + " HTTP/1.1", ...Object.entries({ Host: `${HERE}:${b.port}`, Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"), ...headers }).map(([k, v]) => `${k}: ${v}`), "", ""].join("\r\n")));
    ws.frame = (what, data) => {
      const d = Buffer.from(data);
      const mask = crypto.randomBytes(4);
      const head = d.length < 126 ? Buffer.from([128 | what, d.length]) : d.length < 65536 ? Buffer.from([128 | what, 126, d.length >> 8, d.length & 255]) : Buffer.concat([Buffer.from([128 | what, 127, 0, 0, 0, 0]), (() => { const x = Buffer.alloc(4); x.writeUInt32BE(d.length); return x; })()]);
      if (!ws.masked) return s.write(Buffer.concat([head, d]));
      head[1] |= 128;
      s.write(Buffer.concat([head, mask, d.map((v, i) => v ^ mask[i & 3])]));
    };
    ws.send = (o) => ws.frame(1, typeof o === "string" ? o : JSON.stringify(o));
    ws.next = async (t, ms = 2000) => { await until(() => ws.messages.some((m) => m.t === t), ms, `message ${t}`); return ws.messages.splice(ws.messages.findIndex((m) => m.t === t), 1)[0]; };
    s.on("data", (d) => {
      inbox = Buffer.concat([inbox, d]);
      if (!open) {
        const end = inbox.indexOf("\r\n\r\n");
        if (end < 0) return;
        ws.status = inbox.toString("latin1", 9, 12);
        inbox = inbox.subarray(end + 4);
        open = true;
        done(ws);
      }
      while (inbox.length >= 2) {
        const n = inbox[1] === 126 ? inbox.readUInt16BE(2) : inbox[1];
        const at = inbox[1] === 126 ? 4 : 2;
        if (inbox.length < at + n) return;
        const what = inbox[0] & 15;
        const data = inbox.subarray(at, at + n);
        inbox = inbox.subarray(at + n);
        if (what === 1) ws.messages.push(JSON.parse(data.toString()));
        if (what === 8) ws.code = data.readUInt16BE(0);
        if (what === 9 && ws.pongs) ws.frame(10, data);
      }
    });
    s.on("close", () => { ws.closed = true; if (!open) no(new Error("closed without an answer")); });
    s.on("error", () => {});
  });
}

await test("Pairing: right code, wrong code, malformed requests; what a token opens", async () => {
  const b = await bridge();
  assert.match(b.code, /^[BCDFGHJKMNPQRTVWX]{4}$/);
  const no = await pair(b, wrongCode(b));
  assert.equal(no.status, 403);
  for (const body of ["", "{", "[]", "null", "7", '{"v":1}', '{"v":1,"code":5}', `{"v":2,"code":"${b.code}"}`, `{"code":"${b.code}"}`]) assert.equal((await ask(b, "POST", "/pair", { body })).status, 400, body);
  const yes = await pair(b, b.code.toLowerCase());
  assert.equal(yes.status, 200);
  const p = yes.json();
  assert.match(p.token, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual({ ...p, token: "" }, { v: 1, token: "", stream: `/s/${p.token}/live.m3u8`, control: `/s/${p.token}/control`, name: "Test show" });
  assert.equal((await ask(b, "GET", p.stream)).status, 404, "nothing to play yet");
  feed(b, { seconds: 4 });
  const list = await ask(b, "GET", p.stream);
  assert.equal(list.status, 200);
  assert.equal(list.headers["content-type"], "application/vnd.apple.mpegurl");
  assert.equal(list.headers["cache-control"], "no-store");
  assert.equal(Number(list.headers["content-length"]), list.body.length);
  const other = crypto.randomBytes(32).toString("base64url");
  for (const url of ["/", "/pair", "/live.m3u8", `/s/${other}/live.m3u8`, `/s/${p.token.slice(1)}/live.m3u8`, `/s/${p.token}/`, `/s/${p.token}/../live.m3u8`, `/s/${p.token}/..%2f..%2fpackage.json`, `/s/${p.token}/99.ts`, `/s/${p.token}/0.ts/x`, `/s/${p.token}/-1.ts`, `/s/${p.token}/control`, `//s/${p.token}/live.m3u8`]) assert.equal((await ask(b, "GET", url)).status, 404, url);
  for (const m of ["POST", "PUT", "DELETE", "OPTIONS"]) assert.equal((await ask(b, m, p.stream)).status, 404, m);
  for (const r of [list, yes, no]) assert.ok(!Object.keys(r.headers).some((h) => h.startsWith("access-control") || h === "transfer-encoding"));
});

await test("Segments over HTTP: type, length, ranges, HEAD, statistics", async () => {
  const b = await bridge();
  const p = (await pair(b)).json();
  feed(b, { seconds: 4 });
  const base = p.stream.replace("live.m3u8", "");
  await ask(b, "GET", p.stream);
  const all = await ask(b, "GET", `${base}1.ts`);
  assert.equal(all.headers["content-type"], "video/mp2t");
  readTs(all.body);
  const range = (r) => ask(b, "GET", `${base}1.ts`, { headers: { Range: r } });
  const a = await range("bytes=100-299");
  assert.deepEqual([a.status, a.headers["content-range"], a.headers["content-length"]], [206, `bytes 100-299/${all.body.length}`, "200"]);
  assert.ok(a.body.equals(all.body.subarray(100, 300)));
  assert.ok((await range("bytes=188-")).body.equals(all.body.subarray(188)));
  assert.ok((await range("bytes=-188")).body.equals(all.body.subarray(-188)));
  assert.ok((await range("bytes=0-999999999")).body.equals(all.body));
  assert.equal((await range(`bytes=${all.body.length}-`)).status, 416);
  assert.equal((await range("bytes=-0")).status, 416);
  for (const odd of ["bytes=5-2,9-10", "lines=1-2", "bytes=-"]) assert.equal((await range(odd)).status, 200, odd);
  const head = await ask(b, "HEAD", `${base}1.ts`);
  assert.deepEqual([head.status, Number(head.headers["content-length"]), head.body.length], [200, all.body.length, 0]);
  const s = b.stats();
  assert.equal(s.segments, 3);
  assert.equal(s.playlistFetches, 1);
  assert.ok(s.segmentFetches > 5 && Math.abs(s.secondsBehind - 1) < 0.01 && s.lastFetchAgo < 5 && s.live && s.droppedFrames === 0, JSON.stringify(s));
});

await test("Guessing: five wrong codes lock an address, also for the right one; twenty in all change the code", async () => {
  const codes = [];
  const b = await bridge({ onCode: (c) => codes.push(c) });
  for (let i = 0; i < 5; i++) assert.equal((await pair(b, wrongCode(b), "127.0.0.2")).status, 403);
  assert.equal((await pair(b, b.code, "127.0.0.2")).status, 429, "locked, and no hint that the code was right");
  const good = await pair(b, b.code, "127.0.0.3");
  assert.equal(good.status, 200, "another address is not locked");
  const before = b.code;
  for (let i = 5; i < 20; i++) {
    assert.equal(b.code, before);
    assert.equal((await pair(b, wrongCode(b), `127.0.0.${2 + Math.floor(i / 5)}`)).status, 403);
  }
  assert.notEqual(b.code, before);
  assert.deepEqual(codes, [before, b.code]);
  assert.equal((await pair(b, before, "127.0.0.9")).status, 429, "a pause for everybody");
  assert.equal((await pair(b, b.code, "127.0.0.9")).status, 429);
});

await test("One TV at a time: a second one replaces the first; more on request; a new code for each on request", async () => {
  const gone = [];
  const b = await bridge({ onDisconnect: (w) => gone.push(w) });
  const one = (await pair(b, b.code, "127.0.0.2")).json();
  const c1 = await control(b, one.control);
  await until(() => b.connected, 1000, "connected");
  const code = b.code;
  const two = (await pair(b, b.code, "127.0.0.3")).json();
  assert.equal(b.code, code);
  assert.deepEqual(await c1.next("bye"), { t: "bye", why: "replaced" });
  await until(() => c1.closed, 2000, "the first is closed");
  assert.deepEqual(gone, ["replaced"]);
  feed(b, { seconds: 3 });
  assert.equal((await ask(b, "GET", one.stream)).status, 404);
  assert.equal((await ask(b, "GET", two.stream)).status, 200);
  const many = await bridge({ maxTvs: 2, newCodeForEachTv: true });
  const first = many.code;
  const x = (await pair(many, many.code, "127.0.0.2")).json();
  assert.notEqual(many.code, first);
  const y = (await pair(many, many.code, "127.0.0.3")).json();
  feed(many, { seconds: 3 });
  for (const t of [x, y]) assert.equal((await ask(many, "GET", t.stream)).status, 200);
});

await test("Refused: a Host that is a name, any Origin, addresses outside the network", async () => {
  const b = await bridge();
  const p = (await pair(b)).json();
  feed(b, { seconds: 3 });
  for (const host of ["evil.example", `evil.example:${b.port}`, "8.8.8.8", "169.254.169.254", "127.0.0.1.evil.example", "localhost.evil.example", "user@127.0.0.1", "[::ffff:8.8.8.8]"]) {
    assert.equal((await ask(b, "GET", p.stream, { headers: { Host: host } })).status, 403, host);
    assert.equal((await control(b, p.control, { Host: host })).status, "403", host);
  }
  for (const host of [`localhost:${b.port}`, "192.168.1.20:47820", "[::1]:80"]) assert.equal((await ask(b, "GET", p.stream, { headers: { Host: host } })).status, 200, host);
  for (const origin of ["http://evil.example", "null", `http://127.0.0.1:${b.port}`, ""]) {
    assert.equal((await ask(b, "GET", p.stream, { headers: { Origin: origin } })).status, 403, `Origin ${origin}`);
    assert.equal((await ask(b, "POST", "/pair", { headers: { Origin: origin }, body: JSON.stringify({ v: 1, code: b.code }) })).status, 403);
    assert.equal((await control(b, p.control, { Origin: origin })).status, "403");
  }
  for (const [address, ok] of [["192.168.1.9", true], ["10.0.0.1", true], ["::1", true], ["::ffff:192.168.0.2", true], ["8.8.8.8", false], ["::ffff:8.8.8.8", false], ["169.254.1.1", false], ["2001:db8::1", false], [undefined, false], ["", false]]) {
    assert.equal(cast.isCastPeer(address), ok, String(address));
    // A connection cannot come from the internet in a test, so the server is handed one that says it does.
    let cut = false;
    const before = b.sockets.size;
    b.server.listeners("connection").at(-1)({ remoteAddress: address, destroy: () => (cut = true), setNoDelay() {}, on() {} });
    assert.equal(cut, !ok, `connection from ${address}`);
    assert.equal(b.sockets.size, before + (ok ? 1 : 0));
    for (const s of b.sockets) if (!(s instanceof net.Socket)) b.sockets.delete(s);
  }
});

await test("Hostile HTTP: oversized body and headers, broken requests, too many connections", async () => {
  const b = await bridge();
  assert.equal((await ask(b, "POST", "/pair", { body: "x".repeat(5000) })).status, 413);
  const chunked = await new Promise((done, no) => {
    const req = http.request({ host: HERE, port: b.port, path: "/pair", method: "POST", agent: false }, (res) => { res.resume(); done(res.statusCode); });
    req.on("error", no);
    for (let i = 0; i < 50; i++) req.write("y".repeat(1000));
    req.end();
  });
  assert.equal(chunked, 413);
  await assert.rejects(ask(b, "GET", "/", { headers: { "X-Long": "z".repeat(20000) } }).then((r) => { if (r.status !== 200) throw new Error(`refused with ${r.status}`); }));
  const raw = (text) => new Promise((done) => { const s = net.connect(b.port, HERE, () => s.write(text)); let got = ""; s.on("data", (d) => (got += d)); s.on("error", () => {}); s.on("close", () => done(got)); setTimeout(() => s.destroy(), 1500); });
  for (const text of ["\0\0\0\0\r\n\r\n", "GET / HTTP/9.9\r\n\r\n", "GET /s/x HTTP/1.1\r\n\r\n", "POST /pair HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: -5\r\n\r\n"]) assert.doesNotMatch(await raw(text), /^HTTP\/1.1 200/, JSON.stringify(text));
  const crowd = Array.from({ length: 40 }, () => net.connect(b.port, HERE));
  crowd.forEach((s) => s.on("error", () => {}));
  await until(() => crowd.filter((s) => s.destroyed).length >= 40 - 24, 3000, "connections over the limit are cut");
  assert.equal((await pair(b, b.code, "127.0.0.5")).status, 200, "other addresses still get through");
  crowd.forEach((s) => s.destroy());
});

await test("Control connection: keys and states, only known keys, releases when the TV goes", async () => {
  const seen = [];
  const b = await bridge({ onKey: (k, d) => seen.push(`${k} ${d}`), onState: (s, p) => seen.push(`${s} ${p}`), onConnect: (t) => seen.push(`tv ${t.address}`), onDisconnect: (w) => seen.push(`gone ${w}`) });
  b.setStatus({ title: "Hello\u0007 TV", text: "x".repeat(500) });
  const p = (await pair(b)).json();
  assert.equal(b.connected, false, "paired is not connected");
  const c = await control(b, p.control);
  const status = await c.next("status");
  assert.deepEqual({ ...status, text: status.text.length }, { t: "status", title: "Hello  TV", text: 120, live: false });
  assert.equal(b.connected, true);
  feed(b, { seconds: 4 });
  assert.equal((await c.next("status")).live, true, "tells when there is something to play");
  b.restartStream();
  await c.next("restart");
  for (const m of [{ t: "key", key: "up", press: false }, { t: "key", key: "ok", press: true }, { t: "key", key: "OK", press: false }, { t: "key", key: "home", press: true }, { t: "key", key: "__proto__", press: true }, { t: "key", key: "up", press: "yes" }, { t: "key" }, { t: "state", state: "playing", position: 12.3 }, { t: "state", state: "<b>", position: 1 }, { t: "state", state: "buffering", position: "x" }, { t: "new thing" }, [], 5, null, { t: "key", key: "left", press: true }]) c.send(m);
  await until(() => seen.includes("left true"), 2000, "all messages");
  c.socket.destroy();
  await until(() => !b.connected, 2000, "disconnect");
  assert.deepEqual(seen, [`tv ${HERE}`, "OK true", "OK false", "playing 12.3", "buffering 0", "left true", "left false", "gone lost"]);
  const again = await control(b, p.control);
  assert.equal((await again.next("status")).live, true, "the same token connects again");
  const newer = await control(b, p.control);
  await newer.next("status");
  await until(() => again.closed, 2000, "a newer connection of the same TV takes over");
  assert.equal(b.connected, true);
  assert.equal((await control(b, `/s/${"A".repeat(43)}/control`)).status, "404");
  assert.equal((await control(b, p.stream)).status, "404");
  assert.equal((await control(b, p.control, { "Sec-WebSocket-Version": "8" })).status, "400");
});

await test("Hostile control messages end the connection and nothing else", async () => {
  const keys = [];
  const b = await bridge({ onKey: (k) => keys.push(k) });
  const p = (await pair(b)).json();
  const cases = {
    "not JSON": [(c) => c.send("{nope"), 1007],
    "binary": [(c) => c.frame(2, [1, 2, 3]), 1003],
    "3 KB of text": [(c) => c.send(JSON.stringify({ t: "x", pad: "p".repeat(3000) })), 1009],
    "unmasked": [(c) => { c.masked = false; c.send({ t: "key", key: "up", press: true }); }, 1002],
    "2 MB announced": [(c) => c.socket.write(Buffer.from([0x81, 0xff, 0, 0, 0, 0, 0, 0x20, 0, 0, 1, 2, 3, 4])), 1009],
    "reserved bits": [(c) => c.socket.write(Buffer.from([0xf1, 0x80, 1, 2, 3, 4])), 1002],
    "a flood": [(c) => { for (let i = 0; i < 400; i++) c.send({ t: "nothing" }); }, 1008],
  };
  for (const [name, [run, code]] of Object.entries(cases)) {
    const c = await control(b, p.control);
    await c.next("status");
    run(c);
    await until(() => c.closed, 3000, `${name}: closed`);
    assert.equal(c.code, code, name);
    assert.equal(b.connected, false, name);
  }
  assert.deepEqual(keys, []);
  const fine = await control(b, p.control);
  await fine.next("status");
});

await test("A TV that vanishes without a word is noticed; a source that stops is reported", async () => {
  const gone = [];
  const b = await bridge({ onDisconnect: (w) => gone.push(w) });
  const p = (await pair(b)).json();
  const c = await control(b, p.control);
  c.pongs = false;
  feed(b, { seconds: 4 });
  assert.equal((await c.next("status")).live, false);
  assert.equal((await c.next("status")).live, true);
  assert.equal((await c.next("status", 5000)).live, false, "not live any more");
  assert.equal((await ask(b, "GET", p.stream)).status, 404, "old segments are gone");
  await until(() => gone.length > 0, 9000, "noticed");
  assert.deepEqual(gone, ["lost"]);
  feed(b, { from: 900, seconds: 4 });
  const list = (await ask(b, "GET", p.stream)).body.toString();
  assert.match(list, /#EXT-X-DISCONTINUITY\n/);
  assert.ok(Number(/MEDIA-SEQUENCE:(\d+)/.exec(list)[1]) >= 3, "numbers go on");
});

await test("Discovery: answers and announces what the protocol says, to the network only, and stays quiet with a TV", async () => {
  const udp = await freeUdpPort();
  const b = await bridge({ discoveryPort: udp });
  assert.equal(b.stats().discovery, "on");
  const s = dgram.createSocket("udp4");
  const got = [];
  s.on("message", (d) => got.push(JSON.parse(d.toString())));
  await new Promise((r) => s.bind(0, HERE, r));
  const say = (text) => s.send(text, udp, HERE);
  for (const junk of ["", "{", "null", "[]", '{"app":"other","ask":1}', '{"app":"rokucast"}', JSON.stringify({ app: "rokucast", ask: 1, pad: "x".repeat(600) })]) say(junk);
  await sleep(150);
  assert.deepEqual(got, []);
  say('{"app":"rokucast","ask":1}');
  await until(() => got.length > 0, 1000, "answer");
  assert.deepEqual(Object.keys(got[0]), ["app", "v", "id", "name", "port"]);
  assert.deepEqual({ ...got[0], id: "" }, { app: "rokucast", v: 1, id: "", name: "Test show", port: b.port });
  assert.match(got[0].id, /^[A-Za-z0-9_-]{12}$/);
  for (let i = 0; i < 60; i++) say('{"app":"rokucast","ask":1}');
  await sleep(300);
  assert.ok(got.length <= 21, `${got.length} answers: cannot be used to flood somebody`);
  s.close();
  // The announcement itself, without sending it over the real network.
  const sent = [];
  const real = b.udp;
  b.bind = "0.0.0.0";
  b.udp = { send: (d, port, to) => sent.push({ note: JSON.parse(d.toString()), port, to }) };
  b.beacon();
  assert.ok(sent.some((x) => x.to === "255.255.255.255") && sent.every((x) => x.port === udp && x.note.id === got[0].id));
  assert.ok(sent.every((x) => x.to === "255.255.255.255" || /^(10|172|192)\./.test(x.to)));
  await control(b, (await pair(b)).json().control);
  sent.length = 0;
  b.beacon();
  assert.equal(sent.length, 0);
  b.udp = real;
  b.bind = HERE;
  assert.equal(new RokuCastBridge().name, "RokuCast");
  assert.equal(new RokuCastBridge({ name: "  \n " }).name, "RokuCast");
  assert.ok(!new RokuCastBridge().name.includes(os.hostname()));
});

await test("Start and stop: tokens and code end, the port is free again, a new run is a new one", async () => {
  const b = await bridge();
  const { port, id } = b;
  const p = (await pair(b)).json();
  const c = await control(b, p.control);
  await c.next("status");
  await b.stop();
  assert.deepEqual(await c.next("bye"), { t: "bye", why: "stopped" });
  assert.deepEqual([b.code, b.port, b.connected, b.pushVideo(picture(true), 0, true)], ["", 0, false, false]);
  await assert.rejects(ask({ port }, "GET", p.stream));
  await b.start();
  assert.equal(b.port, port);
  assert.match(b.code, /^[A-Z]{4}$/);
  assert.notEqual(b.id, id);
  feed(b, { seconds: 3 });
  assert.equal((await ask(b, "GET", p.stream)).status, 404, "a token of the run before");
  const second = new RokuCastBridge({ address: HERE, port, discoveryPort: 0 });
  await assert.rejects(second.start(), /EADDRINUSE/);
  await second.stop();
  await b.stop();
  await b.stop();
});

await test("Start/stop races: concurrent stop during UDP bind leaks nothing; rapid restart keeps new sockets alive", async () => {
  const udpPort = await freeUdpPort();
  const tcpPort = await freePort();
  const raced = new RokuCastBridge({ address: HERE, port: tcpPort, discoveryPort: udpPort });
  const starting = raced.start();
  await raced.stop();
  await starting;
  assert.equal(raced.port, 0);
  assert.equal(raced.code, "");
  assert.equal(raced.stats().discovery, "off");
  assert.equal(raced.udp, null);
  assert.equal(raced.timers.length, 0);

  // Rapid stop + start (<200ms) must not let the previous stop's cleanup timer kill a new TV's socket.
  const b = await bridge();
  const p1 = (await pair(b)).json();
  const c1 = await control(b, p1.control);
  await c1.next("status");
  await b.stop();
  await b.start();
  const p2 = (await pair(b)).json();
  const c2 = await control(b, p2.control);
  await c2.next("status");
  await sleep(300);
  assert.equal(c2.closed, false, "new connection must survive past 200ms after previous stop");
  assert.equal(b.connected, true);
  c2.socket.destroy();
  await b.stop();
});

await test("Session tokens: clean TV exit revokes token immediately; lost TV expires after sessionTimeoutMs", async () => {
  const events = [];
  const b = await bridge({ sessionTimeoutMs: 140, onDisconnect: (why) => events.push(why) });
  feed(b, { seconds: 4 });
  const p1 = (await pair(b)).json();
  const c1 = await control(b, p1.control);
  await c1.next("status");
  assert.equal((await ask(b, "GET", p1.stream)).status, 200);
  // Clean WebSocket close (1000), as when the TV user presses Back
  c1.frame(8, Buffer.from([0x03, 0xe8]));
  await until(() => events.includes("closed"), 2000, "clean close noticed");
  assert.equal((await ask(b, "GET", p1.stream)).status, 404, "token revoked immediately on clean exit");
  assert.equal((await control(b, p1.control)).status, "404", "control rejected after clean exit");

  // Abrupt TCP drop (1006): stays valid briefly for reconnect, then expires after sessionTimeoutMs
  const p2 = (await pair(b)).json();
  const c2 = await control(b, p2.control);
  await c2.next("status");
  c2.socket.destroy();
  await until(() => events.includes("lost"), 2000, "abrupt drop noticed");
  assert.equal((await ask(b, "GET", p2.stream)).status, 200, "token still valid immediately after transient drop");
  await sleep(200);
  assert.equal((await ask(b, "GET", p2.stream)).status, 404, "token expired after sessionTimeoutMs");
  assert.equal((await control(b, p2.control)).status, "404", "control rejected after sessionTimeoutMs");
  await b.stop();
});

await test("CLI rokukit cast: dist/cli.js propagates non-zero exit code on invalid flags", () => {
  const r = spawnSync(process.execPath, [path.join(RUNTIME, "dist", "cli.js"), "cast", "--nonsense"], { encoding: "utf8", timeout: 60000, windowsHide: true });
  assert.equal(r.status, 2, `expected exit 2, got ${r.status}: ${r.stderr}`);
  assert.match(r.stderr, /Unknown option: --nonsense/);
});

await test("FlvReader: validates header bounds and enforces 16 MB buffer limit", () => {
  const { FlvReader } = cast;
  const sink = { pushVideo() {}, pushAudio() {} };
  const badSmall = new FlvReader(sink, () => 0, () => {});
  const hdrSmall = Buffer.from([0x46, 0x4c, 0x56, 1, 5, 0, 0, 0, 4, 0, 0, 0, 0]);
  assert.throws(() => badSmall.take(hdrSmall), /Invalid FLV header size/);

  const badHuge = new FlvReader(sink, () => 0, () => {});
  const hdrHuge = Buffer.from([0x46, 0x4c, 0x56, 1, 5, 0, 1, 0, 1, 0, 0, 0, 0]);
  assert.throws(() => badHuge.take(hdrHuge), /Invalid FLV header size/);

  // Extended 20-byte header split across two chunks must wait safely instead of slicing past buffer
  const ext = new FlvReader(sink, () => 0, () => {});
  const part1 = Buffer.from([0x46, 0x4c, 0x56, 1, 5, 0, 0, 0, 20, 0, 0, 0, 0]);
  ext.take(part1);
  ext.take(Buffer.alloc(11));

  // Oversized buffer rejected
  const big = new FlvReader(sink, () => 0, () => {});
  assert.throws(() => big.take(Buffer.alloc(17 * 1024 * 1024)), /exceeded 16 MB/);
});

await test("FfmpegSource: stop() during start() aborts probes cleanly; detects legacy -fps_mode errors", async () => {
  assert.equal(cast.needsLegacyVsync("Unrecognized option 'fps_mode'.\n"), true);
  assert.equal(cast.needsLegacyVsync("Option fps_mode not found"), true);
  assert.equal(cast.needsLegacyVsync("Invalid data found when processing input"), false);

  if (process.platform !== "win32") {
    const pidFile = path.join(TMP, "slow-probe.pid");
    const slowFake = path.join(TMP, "fake-slow-ffmpeg");
    fs.writeFileSync(
      slowFake,
      `#!${process.execPath}\nconst fs = require("fs");\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetTimeout(() => {}, 15000);\n`,
      { mode: 0o755 }
    );
    const slow = new FfmpegSource({ pushVideo() {}, pushAudio() {} }, { source: "test", ffmpeg: slowFake });
    const t0 = Date.now();
    const startPromise = slow.start();
    await until(() => fs.existsSync(pidFile), 3000, "probe spawned");
    const probePid = Number(fs.readFileSync(pidFile, "utf8"));
    await slow.stop();
    const res = await startPromise;
    assert.equal(res.ok, false);
    assert.ok(Date.now() - t0 < 3000, "stop() aborts start() promptly");
    await until(() => {
      try { process.kill(probePid, 0); return false; } catch { return true; }
    }, 2000, "probe process killed");

    // Older ffmpeg (<5.1) rejecting -fps_mode falls back to -vsync cfr and launches with -vsync cfr
    const launchArgsFile = path.join(TMP, "legacy-launch-args.json");
    const legacyFake = path.join(TMP, "fake-legacy-ffmpeg");
    fs.writeFileSync(
      legacyFake,
      `#!${process.execPath}
const fs = require("fs");
const args = process.argv.slice(2);
if (args.includes("-version")) {
  process.stdout.write("ffmpeg version 4.4.2\\n");
  process.exit(0);
}
if (args.includes("-fps_mode")) {
  process.stderr.write("Unrecognized option 'fps_mode'.\\n");
  process.exit(1);
}
if (args.includes("null")) {
  process.exit(args.includes("-vsync") ? 0 : 1);
}
fs.writeFileSync(${JSON.stringify(launchArgsFile)}, JSON.stringify(args));
setTimeout(() => {}, 10000);
`,
      { mode: 0o755 }
    );
    const legacy = new FfmpegSource({ pushVideo() {}, pushAudio() {} }, { source: "raw", width: 320, height: 180, ffmpeg: legacyFake });
    const legacyRes = await legacy.start();
    assert.equal(legacyRes.ok, true, legacyRes.ok ? "" : legacyRes.message);
    await until(() => fs.existsSync(launchArgsFile), 3000, "launch args written");
    const launchArgs = JSON.parse(fs.readFileSync(launchArgsFile, "utf8"));
    assert.ok(launchArgs.includes("-vsync") && !launchArgs.includes("-fps_mode"), JSON.stringify(launchArgs));
    await legacy.stop();
  } else if (ffmpeg) {
    // On Windows with real ffmpeg: aborting during hardware+software probing must stop promptly and leave zero child handles.
    const s = new FfmpegSource({ pushVideo() {}, pushAudio() {} }, { source: "test", hardware: true });
    const startPromise = s.start();
    await sleep(25);
    await s.stop();
    const res = await startPromise;
    assert.equal(res.ok, false);
    assert.equal(s.state, "stopped");
    assert.equal(s.child, null);
    assert.equal(s.probeChild, null);
  }
});

await test("Bridge: start() called twice waits for the same start", async () => {
  const b = new RokuCastBridge({ address: HERE, port: await freePort(), discoveryPort: 0 });
  const first = b.start();
  await b.start();
  assert.ok(b.port > 0 && b.code.length === 4, "ready when the second call returns as well");
  await first;
  await b.stop();
  const taken = net.createServer();
  await new Promise((r) => taken.listen(0, HERE, r));
  const no = new RokuCastBridge({ address: HERE, port: taken.address().port, discoveryPort: 0 });
  const both = await Promise.allSettled([no.start(), no.start()]);
  assert.deepEqual(both.map((x) => x.status), ["rejected", "rejected"], "and fails for both");
  await new Promise((r) => taken.close(r));
  await no.start();
  assert.ok(no.port > 0, "a failed start can be repeated");
  await no.stop();
});

await test("FfmpegSource: a file that is no program is reported and does not block the source", async () => {
  const file = path.join(TMP, process.platform === "win32" ? "not-a-program.cmd" : "not-a-program");
  fs.writeFileSync(file, "@echo off\r\n");
  const s = new FfmpegSource({ pushVideo() {}, pushAudio() {} }, { source: "test", ffmpeg: file });
  for (let i = 0; i < 2; i++) {
    const r = await s.start();
    assert.deepEqual([r.ok, r.reason, s.state], [false, "not-installed", "not-installed"], `try ${i + 1}`);
  }
});

await withFfmpeg("FfmpegSource: stop and start in quick succession leave one ffmpeg, and stop() ends that one", async () => {
  const pids = new Set();
  const late = [];
  let stopped = false;
  const s = new FfmpegSource({ pushVideo: () => stopped && late.push("video"), pushAudio: () => stopped && late.push("audio") }, { source: "test", width: 320, height: 180 });
  Object.defineProperty(s, "child", { get: () => s.held ?? null, set: (c) => { s.held = c; if (c) pids.add(c.pid); } });
  // While it still looks for an encoder, and again right after ffmpeg was launched.
  const one = s.start();
  await sleep(60);
  void s.stop();
  const two = s.start();
  assert.deepEqual([(await one).ok, (await two).ok], [false, true], "only the last start counts");
  void s.stop();
  const three = s.start();
  assert.ok((await three).ok);
  assert.equal(s.state, "running");
  await s.stop();
  stopped = true;
  const alive = () => [...pids].filter((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } });
  await until(() => !alive().length, 3000, "every ffmpeg has ended");
  await sleep(200);
  assert.deepEqual([s.state, late], ["stopped", []]);

  // Stopped between the launch and the first picture: start() has to answer although another start took over.
  const raw = new FfmpegSource({ pushVideo() {}, pushAudio() {} }, { source: "test", width: 320, height: 180 });
  const launch = raw.launch.bind(raw);
  let next = null;
  raw.launch = (...a) => { const r = launch(...a); if (!next) { void raw.stop(); next = raw.start(); } return r; };
  const answers = await Promise.race([Promise.all([raw.start(), sleep(0).then(async () => { await until(() => next, 5000, "second start"); return next; })]), sleep(15000).then(() => null)]);
  assert.ok(answers, "both starts answered");
  assert.deepEqual(answers.map((a) => a.ok), [false, true]);
  await raw.stop();
});

await test("Bundling: only Node built-ins and four files, and nothing happens on import", () => {
  const seen = new Set();
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const m of fs.readFileSync(path.join(RUNTIME, "dist", file), "utf8").matchAll(/require\("([^"]+)"\)/g)) {
      if (m[1].startsWith("./")) walk(`${m[1].slice(2)}.js`);
      else assert.ok(require("node:module").builtinModules.includes(m[1]), `${file} needs ${m[1]}`);
    }
  };
  walk("cast.js");
  assert.deepEqual([...seen].sort(), ["cast.js", "castMux.js", "security.js", "wsServer.js"]);
  const r = spawnSync(process.execPath, ["-e", "const a=process.eventNames().length;require(process.argv[1]);console.log(process.eventNames().length-a, process.getActiveResourcesInfo().filter(x=>!/Pipe|TTY/.test(x)).length)", path.join(RUNTIME, "dist", "cast.js")], { encoding: "utf8", timeout: 10000 });
  assert.equal(r.stdout.trim(), "0 0", r.stderr);
});

await test("Every copy of an SDK file in samples and fixtures is the one in sdk/", () => {
  const same = (a, b) => assert.equal(fs.readFileSync(a, "utf8").replace(/\r/g, ""), fs.readFileSync(b, "utf8").replace(/\r/g, ""), `${path.relative(ROOT, b)} is not a copy of ${path.relative(ROOT, a)}`);
  for (const f of ["RokuCastPlayer.xml", "RokuCastPlayer.bs", "RokuCastTask.xml", "RokuCastTask.bs"]) same(path.join(ROOT, "sdk", f), path.join(SAMPLE, "components", f));
  let copies = 0;
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, e.name);
      if (e.isDirectory()) e.name !== "dist" && walk(file);
      else if (/\.(bs|xml)$/.test(e.name) && fs.existsSync(path.join(ROOT, "sdk", e.name))) {
        same(path.join(ROOT, "sdk", e.name), file);
        copies++;
      }
    }
  };
  walk(path.join(ROOT, "samples"));
  walk(path.join(RUNTIME, "tests", "fixtures"));
  assert.ok(copies >= 11, `${copies} copies found`);
});

await test("On a device: no endless wake-ups from a failed socket, and no event is lost when two come at once", async () => {
  // Sockets and fields as the Roku documentation describes them, in cases the simulator's own do not get into.
  const dir = path.join(TMP, "device-traps");
  fs.mkdirSync(path.join(dir, "source"), { recursive: true });
  fs.writeFileSync(path.join(dir, "manifest"), "title=Traps\nmajor_version=1\nminor_version=0\nbuild_version=1\n");
  for (const f of ["rokukit-net.bs", "RokuCastPlayer.bs"]) fs.copyFileSync(path.join(ROOT, "sdk", f), path.join(dir, "source", f));
  fs.writeFileSync(path.join(dir, "source", "main.bs"), `sub Main()
  port = CreateObject("roMessagePort")
  ' Refused: counts as writable, is not connected, and says nothing about an exception.
  ws = new RkWebSocket(port)
  s = socket(true, false, false)
  ws["sock"] = s
  ws["state"] = "connecting"
  ws["wantwrite"] = true
  ws["deadline"] = 60000
  print "refused " + ws.tick().Count().ToStr() + " " + FormatJson(s.asked)
  ' Nothing there yet, although it says it is readable: go on.
  ws = opened(port, socket(true, true, true))
  print "nothing yet " + ws.tick().Count().ToStr() + " " + ws.state
  ' Broken: readable for ever, and every Receive fails.
  ws = opened(port, socket(true, true, false))
  print "broken " + ws.tick()[0].kind + " " + ws.state
  ' "linked" is handled when the field already holds the "status" after it.
  m.active = true
  m.linked = false
  m.playing = false
  m.castTask = { event: { kind: "status", title: "", text: "", live: false } }
  onCastEvent({ getData: function() as object
    return { kind: "linked" }
  end function })
  print "linked " + m.linked.ToStr()
end sub
function opened(port as object, s as object) as object
  ws = new RkWebSocket(port)
  ws["sock"] = s
  ws["state"] = "open"
  ws["pingat"] = 60000
  return ws
end function
function socket(writable as boolean, readable as boolean, again as boolean) as object
  return {
    w: writable, r: readable, a: again, asked: []
    IsWritable: function() as boolean
      return m.w
    end function
    IsReadable: function() as boolean
      return m.r
    end function
    IsConnected: function() as boolean
      return false
    end function
    IsException: function() as boolean
      return false
    end function
    GetCountRcvBuf: function() as integer
      return 0
    end function
    Receive: function(b as object, at as integer, n as integer) as integer
      return -1
    end function
    eAgain: function() as boolean
      return m.a
    end function
    eWouldBlock: function() as boolean
      return m.a
    end function
    NotifyWritable: sub(on as boolean)
      m.asked.Push(on)
    end sub
    Close: sub()
    end sub
  }
end function`);
  const tv = await LiveChannel.start({ projectDir: dir });
  try {
    await tv.advance(100);
    assert.deepEqual(tv.log.map((l) => l.line), ["refused 0 [false]", "nothing yet 0 open", "broken closed closed", "linked true"]);
  } finally {
    await tv.stop();
  }
});

// ---- command line and ffmpeg

console.log("RokuCast: ffmpeg");
const cli = (args, ms = 30000) =>
  new Promise((done) => {
    const c = spawn(process.execPath, ["-e", "require(process.argv[1]).runCastCli(process.argv.slice(2)).then((c)=>process.exitCode=c)", path.join(RUNTIME, "dist", "cast.js"), ...args], { windowsHide: true });
    let text = "";
    c.stdout.on("data", (d) => (text += d));
    c.stderr.on("data", (d) => (text += d));
    const timer = setTimeout(() => c.kill(), ms);
    c.on("close", (code) => { clearTimeout(timer); done({ code, text }); });
  });

await test("Without ffmpeg: a clear answer from the source and the command, wrong options are refused", async () => {
  const s = new FfmpegSource({ pushVideo() {}, pushAudio() {} }, { source: "test", ffmpeg: path.join(TMP, "no-ffmpeg") });
  const r = await s.start();
  assert.deepEqual([r.ok, r.reason, s.state], [false, "not-installed", "not-installed"]);
  assert.match(r.message, /ffmpeg is not installed/);
  await s.stop();
  const c = await cli(["--test-pattern", "--address", HERE, "--port", String(await freePort()), "--ffmpeg", path.join(TMP, "no-ffmpeg")]);
  assert.equal(c.code, 1);
  assert.match(c.text, /ffmpeg is not installed/);
  for (const bad of [[], ["--test-pattern", "--input", "-i x"], ["--nonsense"], ["--test-pattern", "--size", "big"], ["--test-pattern", "--fps", "0"], ["--test-pattern", "--port"]]) assert.equal((await cli(bad)).code, 2, bad.join(" "));
  assert.deepEqual(cast.splitArgs(`-re -i "my film.mp4" -x 'a "b"' k="v w"`), ["-re", "-i", "my film.mp4", "-x", 'a "b"', "k=v w"]);
});

const run = (file, args) => {
  const r = spawnSync(file, args, { encoding: "buffer", maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  return { status: r.status, out: r.stdout, err: r.stderr.toString() };
};
const probe = (file) => JSON.parse(run("ffprobe", ["-v", "error", "-show_streams", "-show_packets", "-of", "json", file]).out.toString());

await withFfmpeg("Test pattern: every segment decodes by itself, both streams, right counts, rising times", async () => {
  const s = new CastSegmenter({ window: 20 });
  const kept = [];
  let videos = 0;
  s.onSegment = () => kept.push(s.segment(s.made - 1));
  const taken = [];
  const source = new FfmpegSource({
    pushVideo: (d, t, k) => { videos++; taken.push({ d: Buffer.from(d), t, k }); s.video(d, t, k); },
    pushAudio: (d, t, f, c) => { taken.push({ d: Buffer.from(d), t, f, c }); s.audio(d, t, f, c); },
  }, { source: "test", fps: 30 });
  const r = await source.start();
  assert.ok(r.ok, r.message);
  await until(() => kept.length >= 4, 15000, "four segments");
  const pid = source.child.pid;
  await source.stop();
  assert.equal(source.state, "stopped");
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 3000, "ffmpeg has ended");
  s.interrupt();
  let pictures = 0;
  let last = { video: -Infinity, audio: -Infinity };
  for (const [i, ts] of kept.entries()) {
    const file = path.join(TMP, `s${i}.ts`);
    fs.writeFileSync(file, ts);
    const p = probe(file);
    assert.deepEqual(p.streams.map((x) => x.codec_name).sort(), ["aac", "h264"]);
    const v = p.streams.find((x) => x.codec_type === "video");
    assert.deepEqual([v.width, v.height, v.pix_fmt, v.has_b_frames], [1280, 720, "yuv420p", 0]);
    const vp = p.packets.filter((x) => x.codec_type === "video");
    assert.match(vp[0].flags, /^K/, "starts with a key picture");
    if (i < 4) assert.equal(vp.length, 30, `segment ${i}`);
    pictures += vp.length;
    for (const x of p.packets) {
      assert.ok(Number(x.pts_time) > last[x.codec_type], `${x.codec_type} ${x.pts_time} after ${last[x.codec_type]}`);
      last[x.codec_type] = Number(x.pts_time);
    }
    const d = run("ffmpeg", ["-v", "warning", "-xerror", "-i", file, "-f", "null", "-"]);
    assert.deepEqual([d.status, d.err.trim()], [0, ""], `segment ${i}`);
  }
  assert.equal(pictures, videos - s.droppedVideo);
  assert.equal(s.droppedVideo, 0);
  const all = path.join(TMP, "all.ts");
  fs.writeFileSync(all, Buffer.concat(kept));
  const d = run("ffmpeg", ["-v", "warning", "-xerror", "-i", all, "-f", "null", "-"]);
  assert.deepEqual([d.status, d.err.trim()], [0, ""]);
  // The tone is there: loud beeps, not silence.
  const pcm = run("ffmpeg", ["-v", "error", "-i", all, "-vn", "-ac", "1", "-f", "s16le", "-"]).out;
  let peak = 0;
  for (let i = 0; i + 1 < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
  assert.ok(peak > 2000, `peak ${peak}`);

  // The same real frames over the 33-bit wrap: ffmpeg reads them as one steady stream.
  const m = new mux.TsMuxer();
  const from = 2 ** 33 - 90000;
  const frames = taken.filter((x) => x.f === undefined).slice(0, 90).map((x, i) => ({ kind: "video", pts: from + i * 3000, data: x.d, key: x.k }));
  const wrapped = path.join(TMP, "wrap.ts");
  fs.writeFileSync(wrapped, m.segment(frames, false));
  const w = probe(wrapped).packets.map((x) => Number(x.pts));
  assert.equal(w.length, 90);
  w.forEach((t, i) => assert.ok(i === 0 || t - w[i - 1] === 3000, `wrap at packet ${i}: ${t - w[i - 1]}`));
});

await withFfmpeg("The silence that fills holes decodes to nothing but zeros", async () => {
  for (const config of [{ sampleRate: 48000, channels: 2 }, { sampleRate: 44100, channels: 1 }]) {
    const file = path.join(TMP, "quiet.aac");
    fs.writeFileSync(file, Buffer.concat(Array.from({ length: 50 }, () => mux.silentAdts(config))));
    const d = run("ffmpeg", ["-v", "error", "-xerror", "-i", file, "-f", "s16le", "-"]);
    assert.deepEqual([d.status, d.err.trim(), d.out.length], [0, "", 50 * 1024 * 2 * config.channels]);
    assert.ok(d.out.every((v) => v === 0), "silence is silent");
  }
});

await withFfmpeg("Raw pictures: the right colours come out; a wrong size is refused", async () => {
  const s = new CastSegmenter({ window: 10 });
  const source = new FfmpegSource({ pushVideo: (...a) => s.video(...a), pushAudio: (...a) => s.audio(...a) }, { source: "raw", pixelFormat: "bgra", width: 320, height: 180, fps: 30, segmentSeconds: 0.5 });
  assert.ok((await source.start()).ok);
  assert.throws(() => source.writeFrame(Buffer.alloc(10)), /320x180x4/);
  const blue = Buffer.alloc(320 * 180 * 4);
  for (let i = 0; i < blue.length; i += 4) blue.set([220, 60, 20, 255], i);
  await until(() => { source.writeFrame(blue, 5e6); return s.made >= 2; }, 15000, "segments from raw pictures");
  await source.stop();
  assert.equal(source.writeFrame(blue), false);
  const file = path.join(TMP, "raw.ts");
  fs.writeFileSync(file, s.segment(s.made - 1));
  const px = run("ffmpeg", ["-v", "error", "-i", file, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]).out;
  assert.equal(px.length, 320 * 180 * 3);
  const at = px.subarray((90 * 320 + 160) * 3).subarray(0, 3);
  [20, 60, 220].forEach((v, i) => assert.ok(Math.abs(at[i] - v) < 14, `colour ${[...at]}`));
});

await withFfmpeg("ffmpeg never outlives the program, and an input that does not exist is reported", async () => {
  const code = "const {FfmpegSource:F}=require(process.argv[1]);const s=new F({pushVideo(){},pushAudio(){}},{source:'test'});s.start().then((r)=>{console.log(r.ok,s.child.pid);process.exit(0)})";
  const r = spawnSync(process.execPath, ["-e", code, path.join(RUNTIME, "dist", "cast.js")], { encoding: "utf8", timeout: 30000 });
  const [ok, pid] = r.stdout.trim().split(" ");
  assert.equal(ok, "true", r.stderr);
  await until(() => { try { process.kill(Number(pid), 0); return false; } catch { return true; } }, 3000, "ffmpeg has ended with its parent");
  const s = new FfmpegSource({ pushVideo() {}, pushAudio() {} }, { source: "input", input: ["-i", path.join(TMP, "missing.mp4")] });
  const got = await s.start();
  assert.equal(got.ok, false);
  assert.match(got.message, /No such file/i);
});

await withFfmpeg("rokukit cast: shows code and address, stops by itself and cleanly", async () => {
  const port = await freePort();
  const c = await cli(["--test-pattern", "--address", HERE, "--port", String(port), "--seconds", "2", "--name", "CLI", "--size", "640x360"]);
  assert.equal(c.code, 0, c.text);
  assert.match(c.text, /Code: [BCDFGHJKMNPQRTVWX]{4}/);
  assert.ok(c.text.includes(`Address: ${HERE}:${port}`) && c.text.includes("Sending 640x360 at 30") && c.text.trim().endsWith("Stopped."), c.text);
});

// ---- the whole way

console.log("RokuCast: to the TV and back");
await withFfmpeg("Computer -> TV -> computer in the simulator", async () => {
  fs.rmSync(FRAMES, { recursive: true, force: true });
  fs.mkdirSync(FRAMES, { recursive: true });
  const keys = [];
  const states = [];
  const events = [];
  const make = async (port) => {
    // The standard discovery port, as the player expects it.
    const b = new RokuCastBridge({ address: HERE, port, name: "Living room show", onKey: (k, d) => keys.push(`${k} ${d}`), onState: (s) => states.push(s), onConnect: () => events.push("connect"), onDisconnect: (w) => events.push(w) });
    await b.start();
    bridges.add(b);
    return b;
  };
  let b = await make();
  assert.equal(b.stats().discovery, "on");
  b.setStatus({ title: "Quiz night", text: "Round 2 of 5" });
  const tv = await LiveChannel.start({ projectDir: SAMPLE, net: { allowLocal: true } });
  let source = null;
  try {
    let n = 0;
    /** Takes the frame in both sizes and checks that no text is cut or outside. */
    const look = async (name) => {
      n++;
      let big = null;
      for (const [w, h] of [[1920, 1080], [1280, 720]]) {
        const f = await tv.frame(w, h);
        fs.writeFileSync(path.join(FRAMES, `${String(n).padStart(2, "0")}-${name}-${h}p.png`), f.png);
        for (const t of f.texts) assert.ok(!t.cut && t.x >= 0 && t.y >= 0 && t.x + t.w <= w && t.y + t.h <= h, `${name} ${w}x${h}: "${t.text}" is cut off`);
        big ??= f;
      }
      return { ...big, said: big.texts.map((t) => t.text).join(" "), png: PNG.sync.read(big.png) };
    };
    const pixel = (f, x, y) => [...f.png.data.subarray((Math.round(y * 1080) * 1920 + Math.round(x * 1920)) * 4).subarray(0, 3)];
    // The six bars of the test pattern. A thin line wanders over the picture and may hide one of them.
    const BARS = [[0.055, [255, 0, 0]], [0.2, [0, 255, 0]], [0.4, [255, 255, 0]], [0.55, [0, 0, 255]], [0.7, [255, 0, 255]], [0.95, [0, 255, 255]]];
    const isPattern = (f) => BARS.filter(([x, want]) => pixel(f, x, 0.975).every((v, i) => Math.abs(v - want[i]) < 40)).length >= 5;

    await until(async () => (await tv.info()).beacons.map((x) => x.name).join() === "AppLaunchComplete", 2000, "launch beacon");
    assert.ok(await tv.waitForText("Living room show", 8000), "found by itself");
    assert.match((await look("found")).said, /Choose your computer/);
    await tv.key("OK");
    assert.ok(await tv.waitForText("Enter the code", 2000));
    await look("code");
    let cell = 0;
    const type = async (code) => {
      for (const letter of code) {
        const to = "BCDFGHJKMNPQRTVWX".indexOf(letter);
        if (Math.floor(cell / 9) !== Math.floor(to / 9)) { await tv.key("down"); cell = (cell + 9) % 18; }
        for (; cell < to; cell++) await tv.key("right");
        for (; cell > to; cell--) await tv.key("left");
        await tv.key("OK");
      }
    };
    await type(wrongCode(b));
    assert.ok(await tv.waitForText("That code is not right", 4000), "a clear message");
    const wrong = await look("wrong-code");
    assert.ok(!isPattern(wrong) && !b.connected);
    keys.length = 0;
    await type(b.code);
    await until(() => b.connected, 4000, "connected");
    assert.ok(await tv.waitForText("Waiting for the picture from Living room show", 4000));
    await look("waiting");
    assert.deepEqual(keys, [], "keys that typed the code are not sent");

    source = new FfmpegSource(b, { source: "test" });
    assert.ok((await source.start()).ok);
    await until(() => states.at(-1) === "playing", 10000, "state playing");
    await sleep(400);
    const one = await look("playing");
    assert.equal(one.info.video[0].state, "playing");
    assert.ok(isPattern(one), `test pattern on the TV, got ${BARS.map(([x]) => pixel(one, x, 0.975).join(",")).join(" ")}`);
    assert.match(one.said, /Quiz night.*Round 2 of 5.*Back: leave/);

    for (const k of ["up", "down", "left", "right", "OK", "play", "rewind", "fastforward", "replay", "options"]) await tv.key(k);
    await until(() => keys.length >= 20, 2000, "keys");
    assert.deepEqual(keys, ["up", "down", "left", "right", "OK", "play", "rewind", "fastforward", "replay", "options"].flatMap((k) => [`${k} true`, `${k} false`]));

    await until(async () => !(await tv.texts()).length, 9000, "the hint fades");
    const two = await look("hint-gone");
    assert.ok(isPattern(two));
    const clock = (f) => { const out = []; for (let x = 0.3; x < 0.7; x += 0.002) for (const y of [0.36, 0.38, 0.4, 0.42]) out.push(pixel(f, x, y)[0] > 150 ? 1 : 0); return out; };
    const [c1, c2] = [clock(one), clock(two)];
    assert.ok(c1.filter((v, i) => v !== c2[i]).length > 10, "the clock in the picture goes on");

    // The control connection breaks: the picture stays, and it comes back by itself.
    events.length = 0;
    [...b.sessions.values()][0].control.destroy();
    await until(() => events.join() === "lost,connect", 5000, "connected again");
    await sleep(300);
    assert.ok(isPattern(await look("after-reconnect")));

    // The source dies and starts again.
    await source.stop();
    assert.ok(await tv.waitForText("Waiting for the picture", 8000));
    assert.ok(!isPattern(await look("source-gone")));
    source = new FfmpegSource(b, { source: "test" });
    states.length = 0;
    await source.start();
    await until(() => states.includes("playing"), 10000, "plays again");
    await sleep(400);
    assert.ok(isPattern(await look("source-back")));

    // The program on the computer crashes and is started again: no goodbye, and the old token is worth nothing.
    await source.stop();
    const { port } = b;
    b.sessions.clear();
    await b.stop();
    b = await make(port);
    assert.ok(await tv.waitForText("was started again. Enter the code it shows now", 15000), (await tv.texts()).map((t) => t.text).join(" | "));
    await look("started-again");
    await type(b.code);
    await until(() => b.connected, 4000, "paired with the new code");
    source = new FfmpegSource(b, { source: "test" });
    states.length = 0;
    await source.start();
    await until(() => states.includes("playing"), 10000, "plays from the new run");

    keys.length = 0;
    await tv.key("back");
    await until(() => !b.connected, 2000, "Back leaves");
    assert.ok(await tv.waitForText("Living room show", 8000), "back at the list");
    const list = await look("left");
    assert.ok(!isPattern(list) && list.info.video.length === 0);
    assert.deepEqual(keys, [], "Back is not sent");
    assert.equal(events.at(-1), "closed");
    await tv.key("back");
    await until(() => tv.ended, 3000, "Back on the first page ends the channel");
    assert.equal(tv.ended.error, null);
    assert.deepEqual(tv.problems(), []);
  } finally {
    await source?.stop();
    await tv.stop();
    await b.stop();
  }
});

await test("A code in a deep link connects at once; locked and unreachable computers get their own message", async () => {
  const run = async (prepare, expect) => {
    const b = await bridge({ discoveryPort: cast.CAST_PORT, name: "A computer with a rather long name, yes" });
    const code = b.code;
    await prepare(b);
    const tv = await LiveChannel.start({ projectDir: SAMPLE, net: { allowLocal: true }, launch: { contentId: code, mediaType: "live" } });
    try {
      await expect(b, tv);
      const texts = await tv.texts();
      assert.ok(texts.every((t) => !t.cut), JSON.stringify(texts.filter((t) => t.cut)));
      assert.deepEqual(tv.problems(), []);
    } finally {
      await tv.stop();
      await b.stop();
    }
  };
  await run(() => {}, async (b) => until(() => b.connected, 5000, "connected by deep link"));
  await run(async (b) => { for (let i = 0; i < 5; i++) await pair(b, wrongCode(b)); }, async (b, tv) => assert.ok(await tv.waitForText("Too many wrong codes. Wait a minute", 5000)));
  await run((b) => b.server.removeAllListeners("connection").on("connection", (s) => s.destroy()), async (b, tv) => assert.ok(await tv.waitForText("Are the TV and the computer in the same network", 5000)));
});

await test("Two computers that answer at the same moment both stay in the list", async () => {
  // The task's own functions with a clock and a finder made here, so that both answers always come together.
  const dir = path.join(TMP, "two-hosts");
  fs.mkdirSync(path.join(dir, "source"), { recursive: true });
  fs.writeFileSync(path.join(dir, "manifest"), "title=Two\nmajor_version=1\nminor_version=0\nbuild_version=1\n");
  fs.copyFileSync(path.join(ROOT, "sdk", "rokukit-net.bs"), path.join(dir, "source", "rokukit-net.bs"));
  fs.copyFileSync(path.join(ROOT, "sdk", "RokuCastTask.bs"), path.join(dir, "source", "RokuCastTask.bs"));
  fs.writeFileSync(path.join(dir, "source", "main.bs"), `sub Main()
  m.top = { event: invalid }
  m.clock = { now: 0, TotalMilliseconds: function() as integer
    return m.now
  end function }
  m.finder = { hosts: {}, tick: sub()
  end sub }
  m.phase = "find"
  m.seen = {}
  answer(["one"])
  for i = 1 to 12
    m.clock.now = i * 1000
    answer(["one", "two"])
    castTick()
  end for
  print "both " + listed()
  for i = 13 to 24
    m.clock.now = i * 1000
    answer(["two"])
    castTick()
  end for
  print "one has gone " + listed()
end sub
' As RkDiscovery.handle() does it: every host is kept, the last one is returned.
sub answer(ids as object)
  host = invalid
  for each id in ids
    host = { id: id, name: "PC", address: "127.0.0.1", port: 1, v: 1, fresh: true }
    m.finder.hosts[id] = host
  end for
  castFound(host)
end sub
function listed() as string
  names = m.top.event.hosts.Keys()
  names.Sort()
  return FormatJson(names)
end function`);
  const tv = await LiveChannel.start({ projectDir: dir });
  try {
    await tv.advance(100);
    assert.deepEqual(tv.log.map((l) => l.line), ['both ["one","two"]', 'one has gone ["two"]']);
  } finally {
    await tv.stop();
  }
});

await withFfmpeg("The player in a channel that designs for 1280x720, with an address instead of discovery", async () => {
  const dir = path.join(TMP, "hd");
  fs.cpSync(SAMPLE, dir, { recursive: true, filter: (f) => !/[\\/]dist$/.test(f) });
  fs.writeFileSync(path.join(dir, "manifest"), fs.readFileSync(path.join(dir, "manifest"), "utf8").replace("ui_resolutions=fhd", "ui_resolutions=hd"));
  fs.writeFileSync(path.join(dir, "components", "CastScene.xml"), `<?xml version="1.0" encoding="utf-8" ?>
<component name="CastScene" extends="Scene">
  <interface><field id="link" type="assocarray" onChange="onLink" /></interface>
  <script type="text/brightscript" uri="CastScene.bs" />
  <children><RokuCastPlayer id="player" width="1280" height="720" sendKeys="false" startOffset="2" /></children>
</component>`);
  fs.writeFileSync(path.join(dir, "components", "CastScene.bs"), `sub onLink()
  player = m.top.findNode("player")
  player.address = m.top.link.mediatype
  player.code = m.top.link.code
  player.mode = "connect"
  player.setFocus(true)
end sub
function onKeyEvent(key as string, press as boolean) as boolean
  if press and key = "OK" then print "sent " + m.top.findNode("player").callFunc("sendKey", "OK", true).ToStr()
  return key <> "back"
end function`);
  const keys = [];
  const states = [];
  const b = await bridge({ onKey: (k, d) => keys.push(`${k} ${d}`), onState: (s) => states.push(s) });
  const source = new FfmpegSource(b, { source: "test", width: 640, height: 360 });
  assert.ok((await source.start()).ok);
  const tv = await LiveChannel.start({ projectDir: dir, height: 720, width: 1280, net: { allowLocal: true }, launch: { contentId: b.code, mediaType: `${HERE}:${b.port}` } });
  try {
    await until(() => states.includes("playing"), 10000, "playing");
    await sleep(400);
    const f = await tv.frame();
    fs.writeFileSync(path.join(FRAMES, "hd-channel-720p.png"), f.png);
    const png = PNG.sync.read(f.png);
    const at = (x, y) => [...png.data.subarray((y * 1280 + x) * 4).subarray(0, 3)];
    assert.ok(at(10, 705)[0] > 200 && at(10, 705)[1] < 60 && at(300, 705)[1] > 200, "the picture fills the screen");
    assert.ok(f.texts.length === 2 && f.texts.every((t) => !t.cut && t.y > 600 && t.y + t.h < 690 && t.x > 60 && t.x + t.w < 1220), JSON.stringify(f.texts));
    await tv.key("up");
    await tv.key("OK");
    await until(() => keys.length > 0, 2000, "a key sent by the channel");
    assert.deepEqual(keys, ["OK true"], "with sendKeys off only what the channel sends arrives");
    assert.deepEqual(tv.problems(), []);
  } finally {
    await tv.stop();
    await source.stop();
  }
});

for (const b of bridges) await b.stop();
fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\nSummary: ${passed} passed, ${failed} failed, ${skipped} skipped`);
process.exit(failed ? 1 : 0);
