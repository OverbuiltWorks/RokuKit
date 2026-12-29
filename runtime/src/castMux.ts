/**
 * What a live HLS stream is made of, without any dependency: H.264 access units and AAC-LC frames in, MPEG-TS segments and a
 * playlist out. Roku plays CMAF only with sound and picture in separate files, so segments are MPEG-TS with both in one.
 */

export const TICKS = 90000;
/** Program clock references run this far ahead of the picture, so that sound which arrives a little later is still in time. */
const PCR_LEAD = TICKS / 2;
const WRAP = 2 ** 33;
export const PACKET = 188;
export const PID = { pat: 0, pmt: 0x1000, video: 0x100, audio: 0x101 };
export const SAMPLES_PER_FRAME = 1024;

// ---- H.264

export const NAL = { slice: 1, idr: 5, sps: 7, pps: 8, aud: 9 };
const START_CODE = Buffer.from([0, 0, 0, 1]);
const AUD = Buffer.from([0, 0, 0, 1, NAL.aud, 0xf0]);

const view = (data: Uint8Array): Buffer => Buffer.from(data.buffer, data.byteOffset, data.byteLength);

/** The NAL units of an Annex B stream, without their start codes. */
export function splitAnnexB(data: Uint8Array): Buffer[] {
  const b = view(data);
  const out: Buffer[] = [];
  let at = b.indexOf("\0\0\x01", 0, "latin1");
  while (at >= 0) {
    const from = at + 3;
    at = b.indexOf("\0\0\x01", from, "latin1");
    let to = at < 0 ? b.length : at;
    // Zeros before the next start code belong to it. A NAL unit never ends with one.
    while (to > from && b[to - 1] === 0) to--;
    if (to > from) out.push(b.subarray(from, to));
  }
  return out;
}

export function joinAnnexB(nals: Uint8Array[], aud = false): Buffer {
  const parts: Uint8Array[] = aud ? [AUD] : [];
  for (const n of nals) parts.push(START_CODE, n);
  return Buffer.concat(parts);
}

export interface AvcConfig {
  /** Bytes of the length in front of every NAL unit. */
  lengthSize: number;
  sps: Buffer[];
  pps: Buffer[];
}

/** Reads an avcC box: `decoderConfig.description` of WebCodecs, or the first video packet of FLV and MP4. */
export function parseAvcC(avcC: Uint8Array): AvcConfig {
  const b = view(avcC);
  const bad = () => new Error("Not an avcC description");
  if (b.length < 7 || b[0] !== 1) throw bad();
  const sets = (at: number, count: number): [Buffer[], number] => {
    const list: Buffer[] = [];
    for (let i = 0; i < count; i++) {
      if (at + 2 > b.length) throw bad();
      const n = b.readUInt16BE(at);
      if (n === 0 || at + 2 + n > b.length) throw bad();
      list.push(Buffer.from(b.subarray(at + 2, at + 2 + n)));
      at += 2 + n;
    }
    return [list, at];
  };
  const [sps, at] = sets(6, b[5] & 31);
  if (at >= b.length) throw bad();
  const [pps] = sets(at + 1, b[at]);
  if (!sps.length || !pps.length) throw bad();
  return { lengthSize: (b[4] & 3) + 1, sps, pps };
}

/**
 * Length-prefixed NAL units (the "avc" format of WebCodecs, MP4 and FLV) as Annex B, with SPS and PPS in front of every IDR
 * picture, which is what pushVideo() takes. Throws when the lengths do not fit the data.
 */
export function avccToAnnexB(data: Uint8Array, config: AvcConfig | Uint8Array): Buffer {
  const c = config instanceof Uint8Array ? parseAvcC(config) : config;
  const b = view(data);
  const nals: Buffer[] = [];
  let at = 0;
  while (at < b.length) {
    if (at + c.lengthSize > b.length) throw new Error("Broken AVCC data: a length is cut off");
    const n = b.readUIntBE(at, c.lengthSize);
    at += c.lengthSize;
    if (at + n > b.length) throw new Error("Broken AVCC data: a NAL unit is longer than the packet");
    if (n > 0) nals.push(b.subarray(at, at + n));
    at += n;
  }
  const has = (type: number) => nals.some((n) => (n[0] & 31) === type);
  if (has(NAL.idr) && !has(NAL.sps)) nals.unshift(...c.sps, ...c.pps);
  return joinAnnexB(nals);
}

// ---- AAC

export interface AacConfig {
  sampleRate: number;
  channels: number;
}

const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

/** An AudioSpecificConfig: `decoderConfig.description` of WebCodecs for "mp4a.40.2". Only AAC-LC. */
export function parseAudioConfig(bytes: Uint8Array): AacConfig {
  if (bytes.length < 2) throw new Error("Not an AAC description");
  if (bytes[0] >> 3 !== 2) throw new Error("Only AAC-LC sound can be sent (mp4a.40.2)");
  const sampleRate = RATES[((bytes[0] & 7) << 1) | (bytes[1] >> 7)];
  const channels = (bytes[1] >> 3) & 15;
  if (!sampleRate || channels < 1 || channels > 7) throw new Error("Unknown sample rate or channel layout");
  return { sampleRate, channels: channels === 7 ? 8 : channels };
}

export const usableAac = (c: AacConfig): boolean => RATES.includes(c.sampleRate) && ((c.channels >= 1 && c.channels <= 6) || c.channels === 8);

/** One raw AAC-LC frame with its ADTS header. */
export function toAdts(raw: Uint8Array, c: AacConfig): Buffer {
  const size = raw.length + 7;
  if (!usableAac(c) || size > 0x1fff) throw new Error("This AAC frame cannot be written as ADTS");
  const rate = RATES.indexOf(c.sampleRate);
  const ch = c.channels === 8 ? 7 : c.channels;
  const out = Buffer.allocUnsafe(size);
  out[0] = 0xff;
  out[1] = 0xf1;
  out[2] = (1 << 6) | (rate << 2) | (ch >> 2);
  out[3] = ((ch & 3) << 6) | (size >> 11);
  out[4] = (size >> 3) & 255;
  out[5] = ((size & 7) << 5) | 31;
  out[6] = 0xfc;
  out.set(raw, 7);
  return out;
}

/** The frames in a piece of ADTS. Whatever is not a complete AAC-LC frame ends the list. */
export function splitAdts(data: Uint8Array): Array<{ config: AacConfig; frame: Buffer }> {
  const b = view(data);
  const out: Array<{ config: AacConfig; frame: Buffer }> = [];
  let at = 0;
  while (at + 7 <= b.length && b[at] === 0xff && (b[at + 1] & 0xf6) === 0xf0) {
    const size = ((b[at + 3] & 3) << 11) | (b[at + 4] << 3) | (b[at + 5] >> 5);
    const sampleRate = RATES[(b[at + 2] >> 2) & 15];
    const ch = ((b[at + 2] & 1) << 2) | (b[at + 3] >> 6);
    if (size < 8 || at + size > b.length || !sampleRate || ch === 0 || b[at + 2] >> 6 !== 1 || (b[at + 6] & 3) !== 0) break;
    out.push({ config: { sampleRate, channels: ch === 7 ? 8 : ch }, frame: b.subarray(at, at + size) });
    at += size;
  }
  return out;
}

/** One frame of silence, or null for layouts other than mono and stereo. */
export function silentAdts(c: AacConfig): Buffer | null {
  if (c.channels === 1) return toAdts(Buffer.from([0x00, 0x00, 0x20, 0x07]), c);
  if (c.channels === 2) return toAdts(Buffer.from([0x21, 0x10, 0x00, 0x00, 0x00, 0x1c]), c);
  return null;
}

// ---- MPEG-TS

export interface TsFrame {
  kind: "video" | "audio";
  /** In 1/90000 s, counted up without wrapping. There are no B-frames, so this is the decoding time as well. */
  pts: number;
  /** Annex B for video, one ADTS frame for audio. */
  data: Uint8Array;
  key?: boolean;
}

const CRC_TABLE = Array.from({ length: 256 }, (_, i) => {
  let c = i << 24;
  for (let k = 0; k < 8; k++) c = c & 0x80000000 ? (c << 1) ^ 0x04c11db7 : c << 1;
  return c >>> 0;
});
/** The CRC of MPEG-2 tables. Over a table with its CRC it gives 0. */
export function crc32Mpeg(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const v of data) c = ((c << 8) ^ CRC_TABLE[((c >>> 24) ^ v) & 255]) >>> 0;
  return c;
}

function table(id: number, number: number, body: number[]): Buffer {
  const length = 5 + body.length + 4;
  const b = Buffer.from([id, 0xb0 | (length >> 8), length & 255, number >> 8, number & 255, 0xc1, 0, 0, ...body, 0, 0, 0, 0]);
  b.writeUInt32BE(crc32Mpeg(b.subarray(0, -4)), b.length - 4);
  return b;
}
const PAT = table(0, 1, [0, 1, 0xe0 | (PID.pmt >> 8), PID.pmt & 255]);
const pmt = (audio: boolean) =>
  table(2, 1, [0xe0 | (PID.video >> 8), PID.video & 255, 0xf0, 0, 0x1b, 0xe0 | (PID.video >> 8), PID.video & 255, 0xf0, 0, ...(audio ? [0x0f, 0xe0 | (PID.audio >> 8), PID.audio & 255, 0xf0, 0] : [])]);

const wrap = (t: number): number => ((Math.round(t) % WRAP) + WRAP) % WRAP;

/** Writes segments one after the other; continuity counters go on from one to the next, as players expect. */
export class TsMuxer {
  private readonly counters = new Map<number, number>();
  private out: Buffer = Buffer.alloc(0);
  private at = 0;

  /** Frames in the order they should be sent, the first one an IDR picture. */
  segment(frames: TsFrame[], audio: boolean): Buffer {
    const packets = frames.reduce((n, f) => n + Math.ceil((f.data.length + 32) / 184) + 2, 4);
    this.out = Buffer.allocUnsafe(packets * PACKET);
    this.at = 0;
    this.section(PID.pat, PAT);
    this.section(PID.pmt, pmt(audio));
    let clock = -Infinity;
    for (const f of frames) {
      const pcr = f.pts - PCR_LEAD;
      if (f.kind === "video") {
        this.pes(PID.video, 0xe0, f, pcr);
        clock = pcr;
      } else {
        // A clock reference at least every 0.1 s, also when the picture stands still. The next chance is a sound frame later.
        if (clock > -Infinity && pcr - clock > TICKS * 0.07) {
          this.clockOnly(pcr);
          clock = pcr;
        }
        this.pes(PID.audio, 0xc0, f, null);
      }
    }
    const done = this.out.subarray(0, this.at);
    this.out = Buffer.alloc(0);
    return done;
  }

  private count(pid: number): number {
    const n = this.counters.get(pid) ?? 0;
    this.counters.set(pid, (n + 1) & 15);
    return n;
  }

  private section(pid: number, body: Buffer): void {
    const o = this.out;
    o.fill(255, this.at, this.at + PACKET);
    o[this.at] = 0x47;
    o[this.at + 1] = 0x40 | (pid >> 8);
    o[this.at + 2] = pid & 255;
    o[this.at + 3] = 0x10 | this.count(pid);
    o[this.at + 4] = 0;
    body.copy(o, this.at + 5);
    this.at += PACKET;
  }

  private writePcr(at: number, pcr: number): void {
    const t = wrap(pcr);
    this.out.writeUInt32BE(Math.floor(t / 2), at);
    this.out[at + 4] = ((t % 2) << 7) | 0x7e;
    this.out[at + 5] = 0;
  }

  private clockOnly(pcr: number): void {
    const o = this.out;
    o.fill(255, this.at, this.at + PACKET);
    o[this.at] = 0x47;
    o[this.at + 1] = PID.video >> 8;
    o[this.at + 2] = PID.video & 255;
    // Without a payload the counter stands still.
    o[this.at + 3] = 0x20 | (((this.counters.get(PID.video) ?? 0) + 15) & 15);
    o[this.at + 4] = 183;
    o[this.at + 5] = 0x10;
    this.writePcr(this.at + 6, pcr);
    this.at += PACKET;
  }

  private pes(pid: number, stream: number, f: TsFrame, pcr: number | null): void {
    const t = wrap(f.pts);
    const high = Math.floor(t / 2 ** 30);
    const low = t % 2 ** 30;
    const length = f.kind === "video" ? 0 : f.data.length + 8;
    const head = [
      0, 0, 1, stream, length >> 8, length & 255, 0x84, 0x80, 5,
      0x21 | (high << 1), (low >> 22) & 255, 1 | ((low >> 14) & 254), (low >> 7) & 255, 1 | ((low << 1) & 254),
    ];
    const total = head.length + f.data.length;
    const o = this.out;
    for (let sent = 0; sent < total; ) {
      const first = sent === 0;
      const p = this.at;
      const adapt = first && (pcr !== null || f.key === true);
      // Length byte, flags, clock: what the adaptation field needs before any stuffing.
      let field = adapt ? (pcr !== null ? 8 : 2) : 0;
      const room = PACKET - 4 - field;
      const take = Math.min(room, total - sent);
      field += room - take;
      o[p] = 0x47;
      o[p + 1] = (first ? 0x40 : 0) | (pid >> 8);
      o[p + 2] = pid & 255;
      o[p + 3] = (field > 0 ? 0x30 : 0x10) | this.count(pid);
      if (field > 0) {
        o[p + 4] = field - 1;
        if (field > 1) {
          o.fill(255, p + 6, p + 4 + field);
          o[p + 5] = adapt ? (f.key ? 0x40 : 0) | (pcr !== null ? 0x10 : 0) : 0;
          if (adapt && pcr !== null) this.writePcr(p + 6, pcr);
        }
      }
      let w = p + 4 + field;
      for (let left = take; left > 0; ) {
        if (sent < head.length) {
          o[w++] = head[sent++];
          left--;
        } else {
          const from = sent - head.length;
          o.set(f.data.subarray(from, from + left), w);
          sent += left;
          left = 0;
        }
      }
      this.at += PACKET;
    }
  }
}

// ---- playlist

export interface PlaylistEntry {
  n: number;
  seconds: number;
  /** The first segment after a break: new timestamps, maybe another size or sound format. */
  discontinuity: boolean;
}
export interface PlaylistOptions {
  /** Whole seconds. Never smaller than the rounded length of any segment, and it must not shrink while a stream runs. */
  target: number;
  /** How many breaks are no longer in the list. */
  discontinuitySequence: number;
  /** Ask the player to start this many seconds before the end. */
  startOffset?: number;
}

export function targetFor(seconds: number): number {
  return Math.max(1, Math.round(seconds));
}

/** A live media playlist as Roku documents it: version 3, whole segments, no parts. */
export function writePlaylist(entries: PlaylistEntry[], o: PlaylistOptions): string {
  const lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-INDEPENDENT-SEGMENTS", `#EXT-X-TARGETDURATION:${o.target}`, `#EXT-X-MEDIA-SEQUENCE:${entries[0]?.n ?? 0}`];
  if (o.discontinuitySequence > 0) lines.push(`#EXT-X-DISCONTINUITY-SEQUENCE:${o.discontinuitySequence}`);
  if (o.startOffset && o.startOffset > 0) lines.push(`#EXT-X-START:TIME-OFFSET=-${o.startOffset.toFixed(3)}`);
  for (const e of entries) {
    if (e.discontinuity) lines.push("#EXT-X-DISCONTINUITY");
    lines.push(`#EXTINF:${e.seconds.toFixed(5)},`, `${e.n}.ts`);
  }
  return `${lines.join("\n")}\n`;
}
