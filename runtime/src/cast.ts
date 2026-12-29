import { ChildProcess, spawn } from "child_process";
import * as crypto from "crypto";
import * as dgram from "dgram";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import { Duplex } from "stream";
import {
  AacConfig, AvcConfig, avccToAnnexB, joinAnnexB, NAL, parseAudioConfig, parseAvcC, PlaylistEntry, SAMPLES_PER_FRAME, silentAdts, splitAdts, splitAnnexB, targetFor, TICKS, toAdts, TsFrame, TsMuxer, usableAac, writePlaylist,
} from "./castMux";
import { findOnPath, ipv4FromMappedIpv6, isLanIpAddress } from "./security";
import { acceptWebSocket, WsConnection } from "./wsServer";

export { AacConfig, AvcConfig, avccToAnnexB, parseAudioConfig, parseAvcC } from "./castMux";

/**
 * RokuCast: a desktop program shows its live picture and sound on a Roku TV in the same network. RokuCastBridge packs encoded
 * video and audio into a live HLS stream, pairs one TV with a short code and passes the keys of its remote back. The other
 * side is sdk/RokuCastPlayer.xml. Only Node built-ins, so it can be bundled into an Electron main process.
 */

/** UDP for discovery, and TCP for the stream unless that is taken. */
export const CAST_PORT = 47820;
const APP = "rokucast";
/** No vowels and no look-alikes: easy to read from across a room, and never a word. */
export const CODE_LETTERS = "BCDFGHJKMNPQRTVWX";
/** As a Roku component gets them in onKeyEvent. */
export const CAST_KEYS = ["back", "up", "down", "left", "right", "OK", "replay", "play", "rewind", "fastforward", "options"] as const;
export type CastKey = (typeof CAST_KEYS)[number];

const MAX_BODY = 1024;
const MAX_CONTROL = 2048;
const MAX_CONNECTIONS = 64;
const MAX_PER_ADDRESS = 24;
const MAX_DOWNLOADS = 6;
const TRIES_PER_ADDRESS = 5;
const TRIES_IN_ALL = 20;
const MINUTE = 60_000;
/** Segments kept after they left the playlist: a player may still be asking for them. */
const KEEP = 3;

const ipOf = (address: string | undefined): string => {
  const a = (address ?? "").split("%")[0];
  return ipv4FromMappedIpv6(a) ?? a;
};
/** Only this computer and the local network may talk to the bridge. */
export const isCastPeer = (address: string | undefined): boolean => isLanIpAddress(ipOf(address));

/** A name in the Host header means a web page reached us through DNS it controls. A TV always uses the address. */
export function isCastHost(header: string | undefined): boolean {
  const m = /^(\[[0-9a-f:.]+\]|[^:[\]]+)(?::\d{1,5})?$/i.exec(header ?? "");
  if (!m) return false;
  const host = m[1].replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || (net.isIP(host) !== 0 && isLanIpAddress(host));
}

const cleanText = (v: unknown, max: number): string => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "");
const between = (v: number | undefined, fallback: number, min: number, max: number): number => (typeof v === "number" && Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : fallback);

/** The same time for every wrong answer. */
function sameSecret(a: string, b: string): boolean {
  const h = (s: string) => crypto.createHash("sha256").update(s).digest();
  return crypto.timingSafeEqual(h(a), h(b));
}

// ---- from pushed frames to segments

export interface SegmentOptions {
  segmentSeconds?: number;
  /** Segments in the playlist. */
  window?: number;
  /** Everything held, in bytes. */
  maxBytes?: number;
  /** Fills in for sound that is missing, so the stream always has the same tracks. Default 48 kHz stereo; false for none. */
  silence?: AacConfig | false;
  /** Seconds before the end where a player should start, written as EXT-X-START. */
  startOffset?: number;
}

interface Segment extends PlaylistEntry {
  data: Buffer;
  /** Breaks up to and including this one. */
  breaks: number;
  /** End of the segment in stream time, in ticks. */
  end: number;
}

/** Cuts pushed pictures and sound into segments and repairs the timeline on the way. Knows nothing of the network. */
export class CastSegmenter {
  readonly segmentSeconds: number;
  readonly window: number;
  readonly maxBytes: number;
  private readonly silence: AacConfig | false;
  private readonly startOffset: number;
  private readonly mux = new TsMuxer();
  private list: Segment[] = [];
  private held = 0;
  private nextNumber = 0;
  private breaks = 0;
  private target: number;

  private pending: TsFrame[] = [];
  private pendingBytes = 0;
  /** The segment in the making has its first picture. Sound of the next segment may already wait in `pending`. */
  private open = false;
  private from = 0;
  private asked = false;
  private broken = false;

  private sets: Buffer[] = [];
  /** Added to a source time to get the stream time. Null until a key picture sets it. */
  private offset: number | null = null;
  private lastSource = 0;
  private lastPicture = 0;
  private gap = TICKS / 30;
  private started = false;

  private sound: AacConfig | null = null;
  private wanted: AacConfig | null = null;
  private soundAt = 0;
  private soundSeen = false;
  private tracks: boolean | null = null;
  private early: Array<{ us: number; config: AacConfig; frame: Buffer }> = [];

  made = 0;
  droppedVideo = 0;
  droppedAudio = 0;
  onSegment: () => void = () => {};
  /** The encoder should make a key picture now: a segment is due, or none can begin. */
  onKeyFrameNeeded: () => void = () => {};

  constructor(o: SegmentOptions = {}) {
    this.segmentSeconds = between(o.segmentSeconds, 1, 0.25, 10);
    this.window = Math.round(between(o.window, 6, 3, 30));
    this.maxBytes = between(o.maxBytes, 64 * 1024 * 1024, 4 * 1024 * 1024, 1024 * 1024 * 1024);
    this.silence = o.silence === false ? false : o.silence && usableAac(o.silence) && o.silence.channels <= 2 ? o.silence : { sampleRate: 48000, channels: 2 };
    this.startOffset = between(o.startOffset, 0, 0, 60);
    this.target = targetFor(Math.ceil(this.segmentSeconds));
  }

  /** The most one segment may take, so that all of them together stay within maxBytes. */
  private get segmentLimit(): number {
    return Math.floor(this.maxBytes / (this.window + KEEP + 1));
  }
  get bytes(): number {
    return this.held + this.pendingBytes;
  }
  get count(): number {
    return Math.min(this.list.length, this.window);
  }
  get targetSeconds(): number {
    return this.target;
  }

  /**
   * One encoded picture in Annex B. True when it was taken. What the bytes say about being a key picture counts, not only the
   * flag: a segment has to begin with an IDR picture.
   */
  video(data: Uint8Array, ptsUs: number, keyFrame: boolean): boolean {
    if (!(data instanceof Uint8Array) || !Number.isFinite(ptsUs) || data.length > this.segmentLimit) return this.lose();
    const nals = splitAnnexB(data).filter((n) => (n[0] & 31) !== NAL.aud);
    const type = (n: Buffer) => n[0] & 31;
    const sets = nals.filter((n) => type(n) === NAL.sps || type(n) === NAL.pps);
    if (sets.some((n) => type(n) === NAL.sps)) this.sets = sets.map((n) => Buffer.from(n));
    if (!nals.some((n) => type(n) >= NAL.slice && type(n) <= NAL.idr)) return sets.length > 0 || this.lose();
    const key = nals.some((n) => type(n) === NAL.idr);
    if (key && !sets.length) nals.unshift(...this.sets);
    if (keyFrame && !key) this.onKeyFrameNeeded();

    const us = ptsUs * 0.09;
    let at: number;
    if (this.offset !== null) {
      const step = us - this.lastSource;
      if (step < -TICKS / 2 || step > Math.max(2, this.segmentSeconds * 2) * TICKS) this.interrupt();
      else if (step > 0) this.gap = Math.min(step, TICKS);
    }
    if (this.offset === null) {
      if (!key || !this.sets.length) {
        this.onKeyFrameNeeded();
        return this.lose();
      }
      at = this.started ? this.lastPicture + this.gap : 2 * TICKS;
      this.offset = at - us;
    } else at = Math.max(us + this.offset, this.lastPicture + 90);

    if (key && this.open && at - this.from >= this.segmentSeconds * TICKS * 0.9) this.cut(at);
    else if (this.pendingBytes + data.length > this.segmentLimit) {
      // Far more than fits, or an encoder that makes no key pictures: end here and begin again with the next one.
      this.interrupt(at);
      if (!key) return this.lose();
      this.offset = at - us;
    }
    if (!this.open) {
      this.open = true;
      this.from = at;
      this.asked = false;
      if (!this.started) this.soundAt = at;
      this.started = true;
    }
    const frame = joinAnnexB(nals, true);
    this.pending.push({ kind: "video", pts: at, data: frame, key });
    this.pendingBytes += frame.length;
    this.lastSource = us;
    this.lastPicture = at;
    if (this.early.length) this.flushEarly();
    if (!this.asked && at + this.gap * 1.5 - this.from >= this.segmentSeconds * TICKS) {
      this.asked = true;
      this.onKeyFrameNeeded();
    }
    return true;
  }

  /** AAC-LC: any number of ADTS frames, or one raw frame with its description. True when at least one was taken. */
  audio(data: Uint8Array, ptsUs: number, format: "adts" | "raw", config?: AacConfig | Uint8Array): boolean {
    let frames: Array<{ config: AacConfig; frame: Buffer }> = [];
    try {
      if (data instanceof Uint8Array && data.length && Number.isFinite(ptsUs)) {
        if (format === "adts") frames = splitAdts(data).map((f) => ({ config: f.config, frame: Buffer.from(f.frame) }));
        else if (config) {
          const c = config instanceof Uint8Array ? parseAudioConfig(config) : config;
          frames = [{ config: c, frame: toAdts(data, c) }];
        }
      }
    } catch {
      frames = [];
    }
    if (!frames.length) {
      this.droppedAudio++;
      return false;
    }
    let taken = false;
    let us = ptsUs;
    for (const f of frames) {
      taken = this.oneSound(us, f.config, f.frame) || taken;
      us += (SAMPLES_PER_FRAME / f.config.sampleRate) * 1e6;
    }
    return taken;
  }

  private oneSound(us: number, config: AacConfig, frame: Buffer): boolean {
    // Without a picture to go with, or from another timeline than the last picture: it may belong to the next one.
    if (this.offset === null || Math.abs(us * 0.09 + this.offset - this.lastPicture) > 3 * TICKS) {
      this.early.push({ us, config, frame });
      if (this.early.length > 256) {
        this.early.shift();
        this.droppedAudio++;
      }
      return true;
    }
    return this.placeSound(us * 0.09 + this.offset, config, frame);
  }

  private flushEarly(): void {
    const waiting = this.early;
    this.early = [];
    for (const e of waiting) {
      const at = e.us * 0.09 + (this.offset ?? 0);
      if (Math.abs(at - this.lastPicture) > 3 * TICKS) {
        // Ahead of the picture by a lot: keep it. Behind: its picture is long gone.
        if (at > this.lastPicture && this.early.length < 256) this.early.push(e);
        else this.droppedAudio++;
      } else this.placeSound(at, e.config, e.frame);
    }
  }

  private placeSound(at: number, config: AacConfig, frame: Buffer): boolean {
    const now = this.sound;
    if (!now || now.sampleRate !== config.sampleRate || now.channels !== config.channels) {
      const used = this.pending.some((f) => f.kind === "audio") || (this.tracks === true && !this.broken);
      if (now && used) {
        // Players read the sound format once. A new one starts with the next segment.
        this.wanted = config;
        this.droppedAudio++;
        return false;
      }
      this.sound = config;
    }
    const long = (SAMPLES_PER_FRAME / config.sampleRate) * TICKS;
    if (at < this.soundAt - long / 2 || this.pendingBytes + frame.length > this.segmentLimit) {
      this.droppedAudio++;
      return false;
    }
    if (at - this.soundAt > long * 2) this.fill(at - long / 2);
    // Small steps are rounding in the source, not a gap.
    const pts = Math.abs(at - this.soundAt) <= long / 2 ? this.soundAt : at;
    this.pushSound(pts, frame, long);
    this.soundSeen = true;
    return true;
  }
  private pushSound(pts: number, frame: Buffer, long: number): void {
    this.pending.push({ kind: "audio", pts, data: frame });
    this.pendingBytes += frame.length;
    this.soundAt = pts + long;
  }
  private fill(until: number): void {
    if (!this.silence) return;
    this.sound ??= this.silence;
    const quiet = silentAdts(this.sound);
    if (!quiet) return;
    const long = (SAMPLES_PER_FRAME / this.sound.sampleRate) * TICKS;
    while (this.soundAt < until) this.pushSound(this.soundAt, quiet, long);
  }

  private lose(): boolean {
    this.droppedVideo++;
    return false;
  }

  /** The source stopped, jumped or broke off. What there is becomes a segment; the next key picture starts a new part. */
  interrupt(end = this.lastPicture + this.gap): void {
    if (this.offset === null) return;
    if (this.open) this.cut(end);
    this.pending = [];
    this.pendingBytes = 0;
    this.offset = null;
    this.broken = this.nextNumber > 0;
    this.soundAt = Math.max(this.soundAt, end);
    this.lastPicture = Math.max(this.lastPicture, end - this.gap);
  }

  /** Forgets the segments, for a source that was silent so long that nobody should start with them. */
  clear(): void {
    this.open = false;
    this.interrupt();
    this.list = [];
    this.held = 0;
  }

  private cut(end: number): void {
    // Sound that never came, or stopped coming, must not leave a hole.
    if (!this.soundSeen || this.wanted || this.soundAt < end - TICKS) this.fill(end);
    const now: TsFrame[] = [];
    const later: TsFrame[] = [];
    for (const f of this.pending) (f.kind === "audio" && f.pts >= end ? later : now).push(f);
    now.sort((a, b) => a.pts - b.pts || (a.kind === "video" ? -1 : 1));
    // The picture comes first, whatever sound belongs a moment before it.
    const first = now.findIndex((f) => f.kind === "video");
    if (first > 0) now.unshift(...now.splice(first, 1));
    const tracks = this.silence !== false || this.sound !== null;
    const discontinuity = this.nextNumber > 0 && (this.broken || (this.tracks !== null && this.tracks !== tracks));
    if (discontinuity) this.breaks++;
    this.tracks = tracks;
    this.broken = false;
    const data = this.mux.segment(now, tracks);
    const seconds = Math.max(0.001, (end - this.from) / TICKS);
    this.target = Math.max(this.target, targetFor(seconds));
    this.list.push({ n: this.nextNumber++, seconds, discontinuity, data, breaks: this.breaks, end });
    this.held += data.length;
    this.made++;
    while (this.list.length > this.window + KEEP || (this.held > this.maxBytes && this.list.length > 1)) this.held -= this.list.shift()!.data.length;
    this.open = false;
    this.pending = later;
    this.pendingBytes = later.reduce((n, f) => n + f.data.length, 0);
    if (this.wanted) {
      this.sound = this.wanted;
      this.wanted = null;
      this.pending = [];
      this.pendingBytes = 0;
      this.soundAt = end;
      this.broken = true;
    }
    this.onSegment();
  }

  playlist(): string | null {
    const shown = this.list.slice(-this.window);
    if (!shown.length) return null;
    return writePlaylist(shown, { target: this.target, discontinuitySequence: shown[0].breaks - (shown[0].discontinuity ? 1 : 0), startOffset: this.startOffset });
  }
  segment(n: number): Buffer | null {
    return this.list.find((s) => s.n === n)?.data ?? null;
  }
  /** Seconds of stream after the end of segment n. */
  secondsAfter(n: number): number | null {
    const s = this.list.find((x) => x.n === n);
    return s ? (this.list[this.list.length - 1].end - s.end) / TICKS : null;
  }
}

// ---- the bridge

export interface CastStatus {
  title?: string;
  text?: string;
}
export interface CastEvents {
  /** A key of the TV remote. Keys still down when the TV goes away are released. */
  onKey?: (key: CastKey, press: boolean) => void;
  /** What the player on the TV does: "buffering", "playing", "reconnecting"... */
  onState?: (state: string, position: number) => void;
  onConnect?: (tv: { address: string }) => void;
  onDisconnect?: (why: "closed" | "lost" | "replaced" | "stopped") => void;
  /** The code to show changed. */
  onCode?: (code: string) => void;
  /** Ask the encoder for a key picture. */
  onKeyFrameNeeded?: () => void;
  /** Something that does not stop the bridge, for example that discovery is not possible. Never contains a code or token. */
  onProblem?: (message: string) => void;
}
export interface CastOptions extends SegmentOptions, CastEvents {
  /** What the TV shows for this computer. Never filled in from the computer or the user. */
  name?: string;
  /** Default 0.0.0.0. With 127.0.0.1 nothing leaves this computer. */
  address?: string;
  /** Default 47820, or any free port when that is taken. A port given here is used or start() fails. */
  port?: number;
  /** Default 47820, 0 for no discovery. */
  discoveryPort?: number;
  /** TVs at the same time. With one, a new TV replaces the old one. */
  maxTvs?: number;
  /** A new code after another TV has paired. Default false. */
  newCodeForEachTv?: boolean;
  /** Segments that must exist before a TV is told to play. Default 2. */
  readySegments?: number;
  /** How long a disconnected TV session token remains valid for reconnect, in ms. Default 120000 (2 minutes). */
  sessionTimeoutMs?: number;
}
export interface CastStats {
  segments: number;
  playlistFetches: number;
  segmentFetches: number;
  /** Seconds of stream between the last segment the TV fetched and the newest one. Null before the first. */
  secondsBehind: number | null;
  /** Seconds since the TV asked for the playlist. */
  lastFetchAgo: number | null;
  droppedFrames: number;
  droppedAudio: number;
  bytes: number;
  live: boolean;
  discovery: "on" | "off" | "unavailable";
}

interface Session {
  token: string;
  address: string;
  control: WsConnection | null;
  held: Set<CastKey>;
  downloads: number;
  disconnectedAt: number;
}

export class RokuCastBridge {
  onKey?: CastEvents["onKey"];
  onState?: CastEvents["onState"];
  onConnect?: CastEvents["onConnect"];
  onDisconnect?: CastEvents["onDisconnect"];
  onCode?: CastEvents["onCode"];
  onKeyFrameNeeded?: CastEvents["onKeyFrameNeeded"];
  onProblem?: CastEvents["onProblem"];

  readonly name: string;
  private readonly media: CastSegmenter;
  private readonly bind: string;
  private readonly wantedPort: number | null;
  private readonly udpPort: number;
  private readonly maxTvs: number;
  private readonly rotate: boolean;
  private readonly ready: number;
  private readonly sessionTimeoutMs: number;
  private secret = "";
  private id = "";
  private server: http.Server | null = null;
  private udp: dgram.Socket | null = null;
  private pendingUdp: dgram.Socket | null = null;
  private gen = 0;
  private stopPromise: Promise<void> | null = null;
  private startPromise: Promise<void> | null = null;
  private discovery: CastStats["discovery"] = "off";
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly sessions = new Map<string, Session>();
  private readonly callers = new Map<string, number>();
  private readonly sockets = new Set<net.Socket>();
  private readonly tries = new Map<string, number[]>();
  private readonly asks = new Map<string, number>();
  private wrong: number[] = [];
  private pausedUntil = 0;
  private status: { title: string; text: string } = { title: "", text: "" };
  private isLive = false;
  private lastSegmentAt = 0;
  private playlistFetches = 0;
  private segmentFetches = 0;
  private lastFetch = 0;
  private lastFetched = -1;

  constructor(o: CastOptions = {}) {
    this.name = cleanText(o.name, 40) || "RokuCast";
    this.bind = o.address ?? "0.0.0.0";
    if (net.isIP(this.bind) === 0) throw new Error("address must be an IP address of this computer");
    this.wantedPort = o.port ?? null;
    this.udpPort = o.discoveryPort ?? CAST_PORT;
    this.maxTvs = Math.round(between(o.maxTvs, 1, 1, 8));
    this.rotate = o.newCodeForEachTv === true;
    this.media = new CastSegmenter(o);
    this.ready = Math.round(between(o.readySegments, 2, 1, this.media.window));
    this.sessionTimeoutMs = Math.round(between(o.sessionTimeoutMs, 2 * MINUTE, 50, 30 * MINUTE));
    for (const k of ["onKey", "onState", "onConnect", "onDisconnect", "onCode", "onKeyFrameNeeded", "onProblem"] as const) (this as CastEvents)[k] = o[k] as never;
    this.media.onSegment = () => this.segmentMade();
    this.media.onKeyFrameNeeded = () => this.onKeyFrameNeeded?.();
  }

  /** The four letters to show. Empty while the bridge is stopped. */
  get code(): string {
    return this.secret;
  }
  /** The HTTP port, 0 while stopped. */
  get port(): number {
    const a = this.server?.address();
    return a && typeof a === "object" ? a.port : 0;
  }
  /** A TV is there and its control connection is open. */
  get connected(): boolean {
    return this.connectedCount() > 0;
  }
  /** Where a TV can reach this computer. */
  get addresses(): string[] {
    if (this.bind !== "0.0.0.0" && this.bind !== "::") return [this.bind];
    return lanInterfaces().map((i) => i.address);
  }

  /** Ready when it resolves. A second call while it starts waits for the same start. */
  start(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    const run = this.begin();
    this.startPromise = run;
    const over = () => {
      if (this.startPromise === run) this.startPromise = null;
    };
    run.then(over, over);
    return run;
  }
  private async begin(): Promise<void> {
    if (this.server) return;
    if (this.stopPromise) await this.stopPromise;
    if (this.server) return;
    const gen = ++this.gen;
    const server = http.createServer({ maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 10_000, keepAliveTimeout: 15_000 }, (req, res) => this.request(req, res));
    server.maxConnections = MAX_CONNECTIONS;
    server.on("connection", (s) => this.caller(s));
    server.on("upgrade", (req, socket, head) => this.upgrade(req, socket, head));
    server.on("clientError", (_e, socket) => socket.destroy());
    const listen = (port: number) =>
      new Promise<void>((ok, no) => {
        const onError = (e: Error) => {
          server.off("close", onClose);
          no(e);
        };
        const onClose = () => {
          server.off("error", onError);
          ok();
        };
        server.once("error", onError);
        server.once("close", onClose);
        server.listen(port, this.bind, () => {
          server.off("error", onError);
          server.off("close", onClose);
          ok();
        });
      });
    this.server = server;
    try {
      await listen(this.wantedPort ?? CAST_PORT).catch((e: NodeJS.ErrnoException) => {
        if (this.wantedPort !== null || (e.code !== "EADDRINUSE" && e.code !== "EACCES")) throw e;
        return listen(0);
      });
    } catch (e) {
      if (this.server === server) this.server = null;
      throw e;
    }
    const abortStart = async () => {
      if (server.listening) {
        server.closeAllConnections();
        await new Promise<void>((done) => server.close(() => done()));
      }
    };
    if (this.server !== server || this.gen !== gen) return abortStart();
    server.on("error", (e) => this.onProblem?.(`The stream server reported: ${e.message}`));
    this.id = crypto.randomBytes(9).toString("base64url");
    this.newCode();
    if (this.udpPort > 0) await this.listenForTvs(gen);
    if (this.server !== server || this.gen !== gen) return abortStart();
    this.every(1000, () => this.beacon());
    this.every(4000, () => this.checkControls());
    this.every(250, () => this.checkLive());
  }

  async stop(): Promise<void> {
    this.gen++;
    this.startPromise = null;
    const server = this.server;
    const udp = this.udp;
    const pendingUdp = this.pendingUdp;
    this.server = null;
    this.udp = null;
    this.pendingUdp = null;
    if (!server && !udp && !pendingUdp) {
      if (this.stopPromise) await this.stopPromise;
      return;
    }
    for (const t of this.timers.splice(0)) clearInterval(t);
    for (const s of [...this.sessions.values()]) this.dismiss(s, "stopped");
    this.secret = "";
    this.discovery = "off";
    this.isLive = false;
    this.media.clear();
    const run = (async () => {
      for (const u of new Set([udp, pendingUdp])) {
        if (!u) continue;
        await new Promise<void>((done) => {
          try {
            u.close(() => done());
          } catch {
            done();
          }
        });
      }
      if (server) {
        const toClose = new Set(this.sockets);
        await new Promise<void>((done) => {
          // A moment for the last "bye", then whoever is still there is cut off.
          const killTimer = setTimeout(() => {
            for (const s of toClose) s.destroy();
          }, 200).unref();
          server.close(() => {
            clearTimeout(killTimer);
            done();
          });
          server.closeIdleConnections();
        });
      }
      for (const m of [this.callers, this.tries, this.asks]) m.clear();
      this.wrong = [];
      this.pausedUntil = 0;
    })();
    this.stopPromise = run;
    try {
      await run;
    } finally {
      if (this.stopPromise === run) this.stopPromise = null;
    }
  }

  /** One H.264 access unit in Annex B, without B-frames. False when it could not be used. */
  pushVideo(annexB: Uint8Array, ptsUs: number, keyFrame: boolean): boolean {
    return this.server !== null && this.media.video(annexB, ptsUs, keyFrame);
  }
  /** AAC-LC on the same clock as the video. `config` describes raw frames. */
  pushAudio(data: Uint8Array, ptsUs: number, format: "adts" | "raw", config?: AacConfig | Uint8Array): boolean {
    return this.server !== null && this.media.audio(data, ptsUs, format, config);
  }
  /** The source ended or starts again: the next key picture begins a new part of the stream. */
  sourceChanged(): void {
    this.media.interrupt();
  }

  /** Two short lines the TV shows over the picture for a moment. */
  setStatus(s: CastStatus): void {
    this.status = { title: cleanText(s.title, 60), text: cleanText(s.text, 120) };
    for (const v of this.sessions.values()) this.sendStatus(v);
  }
  /** Tells the TV to load the stream again. */
  restartStream(): void {
    for (const s of this.sessions.values()) this.say(s, { t: "restart" });
  }
  /** Ends the session of every TV. */
  disconnect(): void {
    for (const s of [...this.sessions.values()]) this.dismiss(s, "stopped");
  }
  newCode(): string {
    let next = "";
    do next = Array.from({ length: 4 }, () => CODE_LETTERS[crypto.randomInt(CODE_LETTERS.length)]).join("");
    while (next === this.secret);
    this.secret = next;
    this.onCode?.(next);
    return next;
  }

  stats(): CastStats {
    return {
      segments: this.media.made,
      playlistFetches: this.playlistFetches,
      segmentFetches: this.segmentFetches,
      secondsBehind: this.lastFetched < 0 ? null : this.media.secondsAfter(this.lastFetched),
      lastFetchAgo: this.lastFetch ? (Date.now() - this.lastFetch) / 1000 : null,
      droppedFrames: this.media.droppedVideo,
      droppedAudio: this.media.droppedAudio,
      bytes: this.media.bytes,
      live: this.isLive,
      discovery: this.discovery,
    };
  }

  private every(ms: number, run: () => void): void {
    this.timers.push(setInterval(run, ms).unref());
  }
  private connectedCount(): number {
    let n = 0;
    for (const s of this.sessions.values()) if (s.control) n++;
    return n;
  }

  // ---- the stream comes and goes

  private segmentMade(): void {
    this.lastSegmentAt = Date.now();
    if (this.isLive || this.media.count < this.ready) return;
    this.isLive = true;
    for (const s of this.sessions.values()) this.sendStatus(s);
  }
  private checkLive(): void {
    if (this.media.count === 0 || Date.now() - this.lastSegmentAt < Math.max(3, this.media.targetSeconds * 3) * 1000) return;
    // Old segments would send a TV back to where the source stopped.
    this.media.clear();
    this.lastFetched = -1;
    if (!this.isLive) return;
    this.isLive = false;
    for (const s of this.sessions.values()) this.sendStatus(s);
  }

  // ---- discovery

  private listenForTvs(gen: number): Promise<void> {
    return new Promise((done) => {
      const s = dgram.createSocket({ type: "udp4", reuseAddr: true });
      this.pendingUdp = s;
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        if (this.pendingUdp === s) this.pendingUdp = null;
        done();
      };
      const failed = (e: Error) => {
        if (this.gen === gen) {
          this.discovery = "unavailable";
          this.udp = null;
          this.onProblem?.(`TVs cannot find this computer by themselves (UDP ${this.udpPort}: ${(e as NodeJS.ErrnoException).code ?? "error"}). Pairing by address still works.`);
        }
        try {
          s.close();
        } catch {
          // It never opened.
        }
        finish();
      };
      s.once("error", failed);
      s.once("close", finish);
      s.on("message", (data, from) => this.asked(data, from));
      s.bind(this.udpPort, this.bind === "::" ? "0.0.0.0" : this.bind, () => {
        s.off("error", failed);
        s.on("error", () => {});
        if (this.gen !== gen || !this.server) {
          try {
            s.close();
          } catch {
            // Already closed.
          }
          finish();
          return;
        }
        try {
          s.setBroadcast(true);
        } catch {
          // Answers still work.
        }
        this.udp = s;
        this.discovery = "on";
        finish();
      });
    });
  }
  private note(): Buffer {
    return Buffer.from(JSON.stringify({ app: APP, v: 1, id: this.id, name: this.name, port: this.port }));
  }
  private asked(data: Buffer, from: dgram.RemoteInfo): void {
    if (data.length > 512 || !isCastPeer(from.address) || !this.server) return;
    let q: { app?: unknown; ask?: unknown };
    try {
      q = JSON.parse(data.toString("utf8"));
    } catch {
      return;
    }
    if (!q || q.app !== APP || q.ask !== 1) return;
    const n = this.asks.get(from.address) ?? 0;
    if (n >= 10 || (n === 0 && this.asks.size >= 512)) return;
    this.asks.set(from.address, n + 1);
    this.udp?.send(this.note(), from.port, from.address, () => {});
  }
  private beacon(): void {
    this.asks.clear();
    if (!this.udp || this.connectedCount() >= this.maxTvs || this.bind.startsWith("127.")) return;
    const note = this.note();
    const everywhere = this.bind === "0.0.0.0" || this.bind === "::";
    const to = lanInterfaces().filter((i) => everywhere || i.address === this.bind).map((i) => i.broadcast);
    // On a computer with several networks 255.255.255.255 leaves through only one of them.
    for (const a of new Set(["255.255.255.255", ...to])) this.udp.send(note, this.udpPort, a, () => {});
  }

  // ---- HTTP

  private caller(s: net.Socket): void {
    const ip = ipOf(s.remoteAddress);
    const n = this.callers.get(ip) ?? 0;
    if (!isCastPeer(s.remoteAddress) || n >= MAX_PER_ADDRESS) {
      s.destroy();
      return;
    }
    this.callers.set(ip, n + 1);
    this.sockets.add(s);
    s.setNoDelay(true);
    s.on("error", () => s.destroy());
    s.on("close", () => {
      this.sockets.delete(s);
      const left = (this.callers.get(ip) ?? 1) - 1;
      if (left > 0) this.callers.set(ip, left);
      else this.callers.delete(ip);
    });
  }

  private refused(req: http.IncomingMessage): boolean {
    return !isCastPeer(req.socket.remoteAddress) || !isCastHost(req.headers.host) || req.headers.origin !== undefined;
  }
  /** The session and file of /s/<token>/<file>, or null. Nothing else in a path is ever looked at. */
  private find(url: string | undefined): { session: Session; file: string } | null {
    const m = /^\/s\/([A-Za-z0-9_-]{43})\/(live\.m3u8|control|\d{1,12}\.ts)(?:\?.*)?$/.exec(url ?? "");
    if (!m) return null;
    const now = Date.now();
    for (const session of [...this.sessions.values()]) {
      if (sameSecret(session.token, m[1])) {
        if (!session.control && session.disconnectedAt > 0 && now - session.disconnectedAt >= this.sessionTimeoutMs) {
          this.sessions.delete(session.token);
          return null;
        }
        return { session, file: m[2] };
      }
    }
    return null;
  }

  private answer(res: http.ServerResponse, status: number, body: string | Buffer = "", headers: http.OutgoingHttpHeaders = {}): void {
    const data = typeof body === "string" ? Buffer.from(body) : body;
    res.writeHead(status, { "Content-Length": data.length, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers });
    res.end(res.req.method === "HEAD" ? undefined : data);
  }
  private json(res: http.ServerResponse, status: number, body: Record<string, unknown>): void {
    this.answer(res, status, JSON.stringify(body), { "Content-Type": "application/json", ...(status >= 400 ? { Connection: "close" } : {}) });
  }

  private request(req: http.IncomingMessage, res: http.ServerResponse): void {
    res.on("error", () => {});
    if (this.refused(req)) return this.json(res, 403, { error: "refused" });
    if (req.method === "POST" && req.url === "/pair") return this.pair(req, res);
    const hit = req.method === "GET" || req.method === "HEAD" ? this.find(req.url) : null;
    if (!hit || hit.file === "control") return this.json(res, 404, { error: "not found" });
    if (hit.file === "live.m3u8") {
      const list = this.media.playlist();
      if (!list) return this.json(res, 404, { error: "nothing to play yet" });
      this.playlistFetches++;
      this.lastFetch = Date.now();
      return this.answer(res, 200, list, { "Content-Type": "application/vnd.apple.mpegurl" });
    }
    this.sendSegment(req, res, hit.session, Number(hit.file.slice(0, -3)));
  }

  private sendSegment(req: http.IncomingMessage, res: http.ServerResponse, session: Session, n: number): void {
    const data = this.media.segment(n);
    if (!data) return this.json(res, 404, { error: "not found" });
    if (session.downloads >= MAX_DOWNLOADS) return this.json(res, 429, { error: "too many downloads" });
    session.downloads++;
    let released = false;
    const releaseDownload = () => {
      if (released) return;
      released = true;
      session.downloads = Math.max(0, session.downloads - 1);
    };
    res.once("close", releaseDownload);
    res.once("finish", releaseDownload);
    this.segmentFetches++;
    this.lastFetched = Math.max(this.lastFetched, n);
    const headers: http.OutgoingHttpHeaders = { "Content-Type": "video/mp2t", "Accept-Ranges": "bytes" };
    const m = /^bytes=(\d{0,15})-(\d{0,15})$/.exec(req.headers.range ?? "");
    if (!m || (!m[1] && !m[2])) return this.answer(res, 200, data, headers);
    const from = m[1] ? Number(m[1]) : Math.max(0, data.length - Number(m[2]));
    const to = m[1] && m[2] ? Math.min(Number(m[2]), data.length - 1) : data.length - 1;
    if (from > to) return this.answer(res, 416, "", { ...headers, "Content-Range": `bytes */${data.length}` });
    this.answer(res, 206, data.subarray(from, to + 1), { ...headers, "Content-Range": `bytes ${from}-${to}/${data.length}` });
  }

  // ---- pairing

  private pair(req: http.IncomingMessage, res: http.ServerResponse): void {
    const parts: Buffer[] = [];
    let size = 0;
    req.on("error", () => {});
    req.on("data", (d: Buffer) => {
      size += d.length;
      if (size <= MAX_BODY) parts.push(d);
      else if (!res.headersSent) {
        // The rest is read and thrown away: closing at once would also throw away the answer.
        this.json(res, 413, { error: "too long" });
      }
    });
    req.on("end", () => {
      if (res.headersSent || !this.server) return;
      let q: { v?: unknown; code?: unknown } | null = null;
      try {
        q = JSON.parse(Buffer.concat(parts).toString("utf8"));
      } catch {
        // Answered below.
      }
      if (!q || typeof q !== "object" || q.v !== 1 || typeof q.code !== "string" || q.code.length > 16) return this.json(res, 400, { error: "expected {\"v\":1,\"code\":\"....\"}" });
      this.tryCode(req, res, q.code.trim().toUpperCase());
    });
  }

  private tryCode(req: http.IncomingMessage, res: http.ServerResponse, code: string): void {
    const now = Date.now();
    const ip = ipOf(req.socket.remoteAddress);
    const recent = (list: number[] | undefined) => (list ?? []).filter((t) => now - t < MINUTE);
    const mine = recent(this.tries.get(ip));
    // Also with the right code: otherwise the lock would tell which one it is.
    if (now < this.pausedUntil || mine.length >= TRIES_PER_ADDRESS) return this.json(res, 429, { error: "too many tries" });
    if (!sameSecret(code, this.secret)) {
      mine.push(now);
      for (const [k, v] of this.tries) if (!recent(v).length) this.tries.delete(k);
      this.tries.set(ip, mine);
      this.wrong = [...recent(this.wrong), now];
      if (this.wrong.length >= TRIES_IN_ALL) {
        // Someone is guessing from many addresses: what they learned so far is worth nothing with a new code.
        this.wrong = [];
        this.pausedUntil = now + MINUTE;
        this.newCode();
      }
      return this.json(res, 403, { error: "wrong code" });
    }
    this.tries.delete(ip);
    const known = [...this.sessions.values()].find((s) => s.address === ip);
    if (known) this.dismiss(known, "replaced");
    while (this.sessions.size >= this.maxTvs) this.dismiss(this.sessions.values().next().value!, "replaced");
    const token = crypto.randomBytes(32).toString("base64url");
    this.sessions.set(token, { token, address: ip, control: null, held: new Set(), downloads: 0, disconnectedAt: now });
    if (this.rotate && !known) this.newCode();
    this.json(res, 200, { v: 1, token, stream: `/s/${token}/live.m3u8`, control: `/s/${token}/control`, name: this.name });
  }

  // ---- control connection

  private upgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on("error", () => socket.destroy());
    const no = (status: string) => {
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      setTimeout(() => socket.destroy(), 1000).unref();
    };
    if (this.refused(req)) return no("403 Forbidden");
    const hit = this.find(req.url);
    if (!hit || hit.file !== "control") return no("404 Not Found");
    const ws = acceptWebSocket(req, socket, head, MAX_CONTROL);
    if (!ws) return;
    const { session } = hit;
    const old = session.control;
    session.control = null;
    this.release(session);
    old?.close(1000);
    let budget = 200;
    const refill = setInterval(() => (budget = 200), 1000).unref();
    ws.handlers.closed = (code) => {
      clearInterval(refill);
      // The other side may not hang up by itself.
      setTimeout(() => ws.destroy(), 500).unref();
      if (session.control !== ws) return;
      session.control = null;
      this.release(session);
      const clean = code === 1000 || code === 1001;
      if (clean) {
        this.sessions.delete(session.token);
      } else {
        session.disconnectedAt = Date.now();
      }
      this.onDisconnect?.(clean ? "closed" : "lost");
    };
    ws.handlers.bytes = () => ws.close(1003, "text only");
    ws.handlers.text = (text) => {
      if (--budget < 0) return ws.close(1008, "too much");
      if (text.length > MAX_CONTROL) return ws.close(1009, "too big");
      this.heard(session, ws, text);
    };
    session.control = ws;
    session.disconnectedAt = 0;
    this.sendStatus(session);
    if (!old) this.onConnect?.({ address: session.address });
  }

  private heard(session: Session, ws: WsConnection, text: string): void {
    let m: { t?: unknown; key?: unknown; press?: unknown; state?: unknown; position?: unknown };
    try {
      m = JSON.parse(text);
    } catch {
      return ws.close(1007, "not JSON");
    }
    if (!m || typeof m !== "object" || session.control !== ws) return;
    if (m.t === "key" && typeof m.key === "string" && typeof m.press === "boolean") {
      const name = m.key.toLowerCase();
      const key = CAST_KEYS.find((k) => k.toLowerCase() === name);
      if (!key) return;
      if (m.press) session.held.add(key);
      // The release of a key that was pressed before the connection was there.
      else if (!session.held.delete(key)) return;
      this.onKey?.(key, m.press);
    } else if (m.t === "state" && typeof m.state === "string" && /^[a-z]{1,20}$/.test(m.state)) {
      this.onState?.(m.state, typeof m.position === "number" && Number.isFinite(m.position) ? m.position : 0);
    }
  }

  private release(s: Session): void {
    for (const k of s.held) this.onKey?.(k, false);
    s.held.clear();
  }
  private say(s: Session, m: Record<string, unknown>): void {
    // A TV that takes nothing for this long is gone; the check below closes it.
    if (s.control && s.control.backlog < 64 * 1024) s.control.send(JSON.stringify(m));
  }
  private sendStatus(s: Session): void {
    this.say(s, { t: "status", ...this.status, live: this.isLive });
  }
  private checkControls(): void {
    const now = Date.now();
    for (const s of [...this.sessions.values()]) {
      if (!s.control) {
        if (s.disconnectedAt > 0 && now - s.disconnectedAt >= this.sessionTimeoutMs) {
          this.sessions.delete(s.token);
        }
        continue;
      }
      if (!s.control.alive) s.control.destroy();
      else {
        s.control.alive = false;
        s.control.ping();
      }
    }
  }
  private dismiss(s: Session, why: "replaced" | "stopped"): void {
    this.sessions.delete(s.token);
    const ws = s.control;
    s.control = null;
    this.release(s);
    if (!ws) return;
    ws.send(JSON.stringify({ t: "bye", why }));
    ws.close(1000);
    this.onDisconnect?.(why);
  }
}

function lanInterfaces(): Array<{ address: string; broadcast: string }> {
  const out: Array<{ address: string; broadcast: string }> = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list ?? []) {
      if (i.internal || i.family !== "IPv4" || !isLanIpAddress(i.address)) continue;
      const mask = i.netmask.split(".").map(Number);
      out.push({ address: i.address, broadcast: i.address.split(".").map((v, k) => (Number(v) & mask[k]) | (~mask[k] & 255)).join(".") });
    }
  }
  return out;
}

// ---- ffmpeg as the source

/** What a source feeds: a RokuCastBridge, or anything else with the same two methods. */
export interface CastSink {
  pushVideo(annexB: Uint8Array, ptsUs: number, keyFrame: boolean): unknown;
  pushAudio(data: Uint8Array, ptsUs: number, format: "adts" | "raw", config?: AacConfig | Uint8Array): unknown;
}
export interface FfmpegOptions {
  /** "test": a moving picture with a running clock and a tone. "raw": pictures given to writeFrame(). "input": `input`. */
  source: "test" | "raw" | "input";
  /** ffmpeg arguments up to and including -i, for "input". */
  input?: string[];
  pixelFormat?: "rgba" | "bgra";
  width?: number;
  height?: number;
  fps?: number;
  /** Must be the bridge's: every segment needs a key picture. */
  segmentSeconds?: number;
  /** kbit/s. */
  bitrate?: number;
  /** Try the graphics card first. */
  hardware?: boolean;
  /** Path of ffmpeg. Otherwise FFMPEG_PATH, then PATH. */
  ffmpeg?: string;
  onEnd?: (error: string | null) => void;
}
export type FfmpegResult = { ok: true; encoder: string } | { ok: false; reason: "not-installed" | "failed"; message: string };

const HARDWARE = ["h264_nvenc", "h264_qsv", "h264_amf", "h264_videotoolbox"];
/** x264 first; some builds of ffmpeg come without it. */
const SOFTWARE = ["libx264", "libopenh264", "h264_mf"];
const ENCODER_ARGS: Record<string, string[]> = {
  libx264: ["-preset", "veryfast", "-tune", "zerolatency", "-profile:v", "high", "-sc_threshold", "0"],
  h264_nvenc: ["-preset", "p3", "-tune", "ull", "-zerolatency", "1", "-rc", "cbr", "-forced-idr", "1", "-profile:v", "high"],
  h264_qsv: ["-preset", "veryfast", "-async_depth", "1", "-forced_idr", "1", "-profile:v", "high"],
  h264_amf: ["-usage", "ultralowlatency", "-rc", "cbr", "-profile:v", "high"],
  h264_videotoolbox: ["-realtime", "1", "-profile:v", "high"],
};

const running = new Set<ChildProcess>();
const killAll = () => {
  for (const c of running) c.kill("SIGKILL");
};
/** A child of this program never outlives it. The listener exists only while a child does. */
function own(c: ChildProcess): ChildProcess {
  if (!running.size) process.once("exit", killAll);
  running.add(c);
  const gone = () => {
    running.delete(c);
    if (!running.size) process.off("exit", killAll);
  };
  c.once("close", gone);
  c.once("error", gone);
  return c;
}

function tryRun(file: string, args: string[], ms: number, onSpawn?: (c: ChildProcess) => void): Promise<{ code: number | null; out: string; missing: boolean }> {
  return new Promise((done) => {
    let out = "";
    let missing = false;
    let c: ChildProcess;
    try {
      c = own(spawn(file, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }));
    } catch {
      // Something that is no program at all, for example a .cmd file.
      done({ code: null, out, missing: true });
      return;
    }
    onSpawn?.(c);
    const timer = setTimeout(() => c.kill("SIGKILL"), ms).unref();
    const add = (d: Buffer) => (out = (out + d.toString("utf8")).slice(-4000));
    c.stdout!.on("data", add);
    c.stderr!.on("data", add);
    c.once("error", () => {
      missing = true;
      clearTimeout(timer);
      done({ code: null, out, missing });
    });
    c.once("close", (code) => {
      clearTimeout(timer);
      if (!missing) done({ code, out, missing });
    });
  });
}

/** Where ffmpeg is, or null. A path that was given and does not work is an answer, not a reason to use another one. */
async function locateFfmpeg(explicit: string | undefined, run: (file: string, args: string[], ms: number) => Promise<{ code: number | null; out: string; missing: boolean }>): Promise<string | null> {
  const given = explicit || process.env.FFMPEG_PATH || "ffmpeg";
  // A name alone is looked up on PATH here, because Windows would try the current folder first.
  const file = /[\\/]/.test(given) ? given : findOnPath(given);
  if (!file) return null;
  const r = await run(file, ["-hide_banner", "-version"], 10_000);
  return !r.missing && r.code === 0 && /ffmpeg version/i.test(r.out) ? file : null;
}

const MAX_FLV_BUFFER = 16 * 1024 * 1024;

/** Reads FLV as ffmpeg writes it to a pipe: it gives every packet with its size and time, so nothing waits for the next one. */
export class FlvReader {
  private rest: Buffer = Buffer.alloc(0);
  private started = false;
  private avc: AvcConfig | null = null;
  private aac: AacConfig | null = null;
  constructor(private readonly sink: CastSink, private readonly base: () => number, private readonly clock: (us: number) => void) {}

  take(d: Buffer): void {
    this.rest = this.rest.length ? Buffer.concat([this.rest, d]) : d;
    if (this.rest.length > MAX_FLV_BUFFER) throw new Error("FLV stream buffer exceeded 16 MB");
    let at = 0;
    if (!this.started) {
      if (this.rest.length < 13) return;
      if (this.rest.toString("latin1", 0, 3) !== "FLV") throw new Error("ffmpeg did not send FLV");
      const headerSize = this.rest.readUInt32BE(5);
      if (headerSize < 9 || headerSize > 65536) throw new Error("Invalid FLV header size");
      if (this.rest.length < headerSize + 4) return;
      at = headerSize + 4;
      this.started = true;
    }
    while (this.rest.length >= at + 15) {
      const size = this.rest.readUIntBE(at + 1, 3);
      if (size > MAX_FLV_BUFFER - 15) throw new Error("FLV packet exceeds 16 MB limit");
      if (this.rest.length < at + 15 + size) break;
      const ms = (this.rest.readUIntBE(at + 4, 3) | (this.rest[at + 7] << 24)) >> 0;
      this.packet(this.rest[at] & 31, ms, this.rest.subarray(at + 11, at + 11 + size));
      at += 15 + size;
    }
    if (at) this.rest = this.rest.subarray(at);
  }

  private packet(type: number, ms: number, b: Buffer): void {
    const us = this.base() + ms * 1000;
    if (type === 9 && b.length > 5 && (b[0] & 15) === 7) {
      if (b[1] === 0) this.avc = parseAvcC(b.subarray(5));
      else if (b[1] === 1 && this.avc) {
        this.sink.pushVideo(avccToAnnexB(b.subarray(5), this.avc), us, b[0] >> 4 === 1);
        this.clock(ms * 1000);
      }
    } else if (type === 8 && b.length > 2 && b[0] >> 4 === 10) {
      if (b[1] === 0) this.aac = parseAudioConfig(b.subarray(2));
      else if (this.aac) this.sink.pushAudio(b.subarray(2), us, "raw", this.aac);
    }
  }
}

/** True when an older ffmpeg (< 5.1) rejects `-fps_mode` and needs `-vsync` instead. */
export function needsLegacyVsync(stderr: string): boolean {
  return /unrecognized option.*fps_mode|option.*fps_mode.*not found/i.test(stderr);
}

/** Encodes with the ffmpeg that is installed on this computer. RokuKit does not contain it. */
export class FfmpegSource {
  state: "idle" | "starting" | "running" | "not-installed" | "failed" | "stopped" = "idle";
  encoder = "";
  /** Source time of the newest picture, in seconds: the clock in the test pattern. */
  seconds = 0;
  droppedFrames = 0;
  private child: ChildProcess | null = null;
  private probeChild: ChildProcess | null = null;
  private fpsArgs: string[] = ["-fps_mode", "cfr"];
  private stopping: Promise<void> | null = null;
  /** Counts starts and stops: whatever began before the last of them has nothing to say any more. */
  private gen = 0;
  private base = 0;
  private hasBase = false;
  readonly width: number;
  readonly height: number;
  readonly fps: number;

  constructor(private readonly sink: CastSink, private readonly o: FfmpegOptions) {
    // 4:2:0 video has an even number of lines and columns.
    this.width = Math.round(between(o.width, 1280, 64, 1920) / 2) * 2;
    this.height = Math.round(between(o.height, 720, 64, 1080) / 2) * 2;
    this.fps = between(o.fps, 30, 1, 60);
  }

  /** Where ffmpeg is, or null. */
  static find(explicit?: string): Promise<string | null> {
    return locateFfmpeg(explicit, tryRun);
  }

  async start(): Promise<FfmpegResult> {
    if (this.state === "running" || this.state === "starting") return { ok: false, reason: "failed", message: "This source already runs." };
    if (this.o.source === "input" && !this.o.input?.length) return this.fail("No input for ffmpeg was given.");
    const gen = ++this.gen;
    this.state = "starting";
    this.stopping = null;
    this.fpsArgs = ["-fps_mode", "cfr"];
    const file = await locateFfmpeg(this.o.ffmpeg, (f, args, ms) => this.runProbe(gen, f, args, ms));
    if (this.gen !== gen) return { ok: false, reason: "failed", message: "Stopped." };
    if (!file) {
      this.state = "not-installed";
      return { ok: false, reason: "not-installed", message: "ffmpeg is not installed. Install it from ffmpeg.org, or set FFMPEG_PATH to where it is." };
    }
    const encoder = await this.pickEncoder(gen, file);
    if (this.gen !== gen) return { ok: false, reason: "failed", message: "Stopped." };
    if (!encoder) return this.fail("This ffmpeg has no H.264 encoder that works here.");
    this.encoder = encoder;
    return this.launch(file, encoder);
  }
  private async runProbe(gen: number, file: string, args: string[], ms: number): Promise<{ code: number | null; out: string; missing: boolean }> {
    let active: ChildProcess | null = null;
    try {
      return await tryRun(file, args, ms, (c) => {
        active = c;
        if (this.gen === gen) this.probeChild = c;
        else c.kill("SIGKILL");
      });
    } finally {
      if (this.probeChild === active) this.probeChild = null;
    }
  }
  private fail(message: string): FfmpegResult {
    this.state = "failed";
    return { ok: false, reason: "failed", message };
  }

  /** An encoder that is listed may still not work, for example without the graphics card it is for. So try it. */
  private async pickEncoder(gen: number, file: string): Promise<string | null> {
    const probe = (e: string) =>
      this.runProbe(
        gen,
        file,
        ["-v", "error", "-f", "lavfi", "-i", `color=black:s=${this.width}x${this.height}:r=${this.fps}`, "-frames:v", "3", ...this.encoding(e), ...this.fpsArgs, "-f", "null", "-"],
        15_000
      );
    for (const e of [...(this.o.hardware ? HARDWARE : []), ...SOFTWARE]) {
      let r = await probe(e);
      if (this.gen !== gen) return null;
      if (!r.missing && r.code !== 0 && this.fpsArgs[0] === "-fps_mode" && needsLegacyVsync(r.out)) {
        // FFmpeg < 5.1 uses -vsync cfr instead of -fps_mode cfr.
        this.fpsArgs = ["-vsync", "cfr"];
        r = await probe(e);
        if (this.gen !== gen) return null;
      }
      if (!r.missing && r.code === 0) return e;
    }
    return null;
  }

  private encoding(encoder: string): string[] {
    const kbit = Math.round(between(this.o.bitrate, Math.round((this.width * this.height * this.fps) / 9000), 200, 20_000));
    const gop = Math.max(1, Math.round(this.fps * between(this.o.segmentSeconds, 1, 0.25, 10)));
    return ["-c:v", encoder, ...(ENCODER_ARGS[encoder] ?? []), "-pix_fmt", encoder === "h264_qsv" || encoder === "h264_mf" ? "nv12" : "yuv420p", "-g", String(gop), "-bf", "0", "-b:v", `${kbit}k`, "-maxrate", `${kbit}k`, "-bufsize", `${Math.round(kbit / 2)}k`];
  }

  private inputs(): string[] {
    const { width: w, height: h, fps } = this;
    if (this.o.source === "test") {
      // The clock of testsrc2 is tiny. Cut it out and lay it over the picture in large.
      const zoom = Math.max(1, Math.round(w / 200));
      const graph = `testsrc2=size=${w}x${h}:rate=${fps},split[a][b];[b]crop=98:16:3:3,scale=iw*${zoom}:ih*${zoom}:flags=neighbor[c];[a][c]overlay=(W-w)/2:H*0.34[out0]`;
      return ["-re", "-f", "lavfi", "-i", graph, "-re", "-f", "lavfi", "-i", "sine=frequency=440:beep_factor=4:sample_rate=48000", "-map", "0:v", "-map", "1:a"];
    }
    if (this.o.source === "raw") return ["-f", "rawvideo", "-pixel_format", this.o.pixelFormat ?? "rgba", "-video_size", `${w}x${h}`, "-framerate", String(fps), "-use_wallclock_as_timestamps", "1", "-i", "pipe:0", "-map", "0:v"];
    return [...this.o.input!, "-map", "0:v:0", "-map", "0:a:0?", "-vf", `scale=${w}:${h}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1`];
  }

  private launch(file: string, encoder: string): Promise<FfmpegResult> {
    const raw = this.o.source === "raw";
    const args = [
      "-hide_banner", "-v", "error", ...(raw ? [] : ["-nostdin"]), "-fflags", "nobuffer", ...this.inputs(),
      ...this.encoding(encoder), ...this.fpsArgs, "-r", String(this.fps),
      ...(raw ? ["-an"] : ["-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-ac", "2"]),
      "-max_interleave_delta", "500000", "-flush_packets", "1", "-flvflags", "no_duration_filesize+no_sequence_end", "-f", "flv", "pipe:1",
    ];
    let child: ChildProcess;
    try {
      child = own(spawn(file, args, { windowsHide: true, stdio: [raw ? "pipe" : "ignore", "pipe", "pipe"] }));
    } catch (e) {
      return Promise.resolve(this.fail(`ffmpeg did not start: ${(e as Error).message}`));
    }
    this.child = child;
    const gen = this.gen;
    this.hasBase = false;
    this.base = 0;
    let said = "";
    let flowing = false;
    const current = () => this.gen === gen;
    child.stderr!.on("data", (d: Buffer) => (said = (said + d.toString("utf8")).slice(-2000)));
    child.stdin?.on("error", () => {});
    return new Promise((done) => {
      const go = () => {
        if (flowing || !current()) return;
        flowing = true;
        this.state = "running";
        done({ ok: true, encoder });
      };
      const flv = new FlvReader(this.sink, () => this.base, (us) => {
        this.seconds = us / 1e6;
        go();
      });
      child.stdout!.on("data", (d: Buffer) => {
        // What an ffmpeg that was stopped still had in its pipe belongs to a stream that is over.
        if (!current()) return;
        try {
          flv.take(d);
        } catch (e) {
          said = (e as Error).message;
          child.kill("SIGKILL");
        }
      });
      const over = (why: string | null) => {
        const latest = this.child === child;
        if (latest) this.child = null;
        if (current()) this.state = why ? "failed" : "stopped";
        if (!flowing) done({ ok: false, reason: "failed", message: current() ? why ?? "ffmpeg ended without sending a picture." : "Stopped." });
        else if (latest) this.o.onEnd?.(why);
        flowing = true;
      };
      child.once("error", (e) => over(e.message));
      child.once("close", (code) => over(!current() || code === 0 ? null : said.trim().split(/\r?\n/).slice(-3).join(" ") || `ffmpeg ended with code ${code}`));
      // With raw pictures nothing comes out before the first one goes in.
      if (raw) child.once("spawn", go);
    });
  }

  /**
   * One picture for source "raw", width x height x 4 bytes. `ptsUs` ties the first one to the clock of sound you push yourself.
   * False when ffmpeg cannot keep up and the picture is skipped.
   */
  writeFrame(pixels: Uint8Array, ptsUs?: number): boolean {
    const pipe = this.child?.stdin;
    if (pixels.length !== this.width * this.height * 4) throw new Error(`A picture must have ${this.width}x${this.height}x4 bytes, not ${pixels.length}`);
    if (!pipe || pipe.destroyed || this.state !== "running") return false;
    if (pipe.writableLength > pixels.length) {
      this.droppedFrames++;
      return false;
    }
    if (!this.hasBase) {
      this.hasBase = true;
      this.base = Number.isFinite(ptsUs) ? ptsUs! : 0;
    }
    pipe.write(pixels);
    return true;
  }

  stop(): Promise<void> {
    this.gen++;
    this.state = "stopped";
    const procs = [this.child, this.probeChild].filter((c): c is ChildProcess => c !== null && c.exitCode === null && c.signalCode === null);
    if (!procs.length) return this.stopping ?? Promise.resolve();
    this.stopping ??= Promise.all(
      procs.map(
        (c) =>
          new Promise<void>((done) => {
            c.once("close", () => done());
            c.once("error", () => done());
            c.kill("SIGKILL");
          })
      )
    ).then(() => undefined);
    return this.stopping;
  }
}

// ---- rokukit cast

export const CAST_USAGE = `Usage: rokukit cast --test-pattern [options]
       rokukit cast --input "<ffmpeg arguments>" [options]

  --test-pattern        a moving picture with a clock and a tone
  --input "<args>"      anything ffmpeg can read, for example: --input "-re -i film.mp4"
  --size <w>x<h>        default 1280x720
  --fps <n>             default 30
  --bitrate <kbit/s>    default depends on size and rate
  --name <label>        what the TV shows for this computer
  --segment <seconds>   default 1
  --window <n>          segments in the playlist, default 6
  --start-offset <s>    ask the player to start this far behind the end
  --port <n>            default 47820
  --address <ip>        default all networks; 127.0.0.1 for this computer only
  --hardware            try the graphics card's encoder first
  --ffmpeg <path>       default FFMPEG_PATH, then PATH
  --seconds <n>         stop by itself after this time`;

/** Splits like a shell does: blanks separate, quotes keep together. Nothing is ever handed to a shell. */
export function splitArgs(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?:"([^"]*)"|'([^']*)'|[^\s"']+)+/g)) out.push(m[0].replace(/"([^"]*)"|'([^']*)'/g, (_, a, b) => a ?? b ?? ""));
  return out;
}

/** The command line tool. Resolves with the exit code when it has ended. */
export async function runCastCli(args: string[]): Promise<number> {
  const given = new Map<string, string>();
  const flags = new Set(["test-pattern", "hardware", "help"]);
  const values = new Set(["input", "size", "fps", "bitrate", "name", "segment", "window", "start-offset", "port", "address", "ffmpeg", "seconds"]);
  const wrong = (why: string): number => {
    console.error(`${why}\n\n${CAST_USAGE}`);
    return 2;
  };
  for (let i = 0; i < args.length; i++) {
    const name = args[i].replace(/^--/, "");
    if (!args[i].startsWith("--") || (!flags.has(name) && !values.has(name))) return wrong(`Unknown option: ${args[i]}`);
    if (values.has(name) && args[i + 1] === undefined) return wrong(`--${name} needs a value`);
    given.set(name, flags.has(name) ? "1" : args[++i]);
  }
  if (given.has("help")) {
    console.log(CAST_USAGE);
    return 0;
  }
  if (given.has("test-pattern") === given.has("input")) return wrong("Choose --test-pattern or --input");
  const size = /^(\d{2,4})x(\d{2,4})$/i.exec(given.get("size") ?? "1280x720");
  if (!size) return wrong("--size looks like 1280x720");
  const limits: Record<string, [number, number]> = { fps: [1, 60], bitrate: [200, 20_000], segment: [0.25, 10], window: [3, 30], "start-offset": [0, 60], port: [1, 65535], seconds: [1, 1e6] };
  for (const [name, [min, max]] of Object.entries(limits)) {
    const v = given.get(name);
    if (v !== undefined && (!v.trim() || !(Number(v) >= min && Number(v) <= max))) return wrong(`--${name} is a number from ${min} to ${max}`);
  }
  const number = (name: string) => (given.has(name) ? Number(given.get(name)) : undefined);
  const segmentSeconds = number("segment") ?? 1;
  const time = (s: number) => `${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${(s % 60).toFixed(1).padStart(4, "0")}`;

  let end: (code: number) => void = () => {};
  const ended = new Promise<number>((r) => (end = r));
  const bridge = new RokuCastBridge({
    name: given.get("name"), address: given.get("address"), port: number("port"), segmentSeconds, window: number("window"), startOffset: number("start-offset"),
    onKey: (key, press) => console.log(`key ${key} ${press ? "down" : "up"}`),
    onState: (state, at) => console.log(`TV: ${state} at ${at.toFixed(1)} s`),
    onConnect: () => console.log("A TV is connected."),
    onDisconnect: (why) => console.log(`The TV is gone (${why}).`),
    onCode: (code) => console.log(`Code: ${code}`),
    onProblem: (m) => console.error(m),
  });
  const source = new FfmpegSource(bridge, {
    source: given.has("input") ? "input" : "test", input: splitArgs(given.get("input") ?? ""), width: Number(size[1]), height: Number(size[2]), fps: number("fps"), bitrate: number("bitrate"), segmentSeconds, hardware: given.has("hardware"), ffmpeg: given.get("ffmpeg"),
    onEnd: (error) => {
      if (error) console.error(`ffmpeg stopped: ${error}`);
      end(error ? 1 : 0);
    },
  });
  const quit = () => end(0);
  process.once("SIGINT", quit);
  process.once("SIGTERM", quit);
  let ticker: NodeJS.Timeout | undefined;
  let limitTimer: NodeJS.Timeout | undefined;
  try {
    await bridge.start();
    const got = await source.start();
    if (!got.ok) {
      console.error(got.message);
      return 1;
    }
    console.log(`Sending ${source.width}x${source.height} at ${source.fps} pictures a second (${got.encoder}).`);
    console.log(`Address: ${bridge.addresses.map((a) => `${a}:${bridge.port}`).join("  ") || `port ${bridge.port}, but this computer has no local network`}`);
    console.log("Open the player on the TV and enter the code. Ctrl+C ends.");
    const limit = number("seconds");
    if (limit) limitTimer = setTimeout(quit, limit * 1000).unref();
    // The clock of the picture as it leaves this computer. Film it together with the TV to see the delay.
    if (process.stdout.isTTY) ticker = setInterval(() => process.stdout.write(`\rclock ${time(source.seconds)}  `), 100);
    return await ended;
  } catch (e) {
    console.error(`Could not start: ${(e as Error).message}`);
    return 1;
  } finally {
    clearTimeout(limitTimer);
    clearInterval(ticker);
    process.off("SIGINT", quit);
    process.off("SIGTERM", quit);
    await source.stop();
    await bridge.stop();
    console.log("Stopped.");
  }
}
