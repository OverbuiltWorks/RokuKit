import * as fs from "fs";
import * as path from "path";

/**
 * A small TrueType reader and antialiased glyph rasteriser, so simulated frames show the fonts a channel really ships
 * (roFontRegistry.Register, Label fonts). Reads 'glyf' outlines, simple and composite, with 'kern' pairs. Fonts with CFF
 * outlines (.otf) are refused with a clear message instead of being replaced silently.
 */

export interface GlyphBitmap {
  /** Coverage 0..255, row by row. */
  alpha: Uint8Array;
  width: number;
  height: number;
  /** Offset of the bitmap from the pen position on the baseline. */
  left: number;
  top: number;
  advance: number;
}

export const MAX_FONT_BYTES = 8 * 1024 * 1024;
const MAX_COMPOSITE_DEPTH = 6;
const MAX_GLYPH_POINTS = 20000;

interface Point {
  x: number;
  y: number;
  on: boolean;
}

export class TrueTypeFont {
  readonly family: string;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly unitsPerEm: number;
  readonly ascender: number;
  readonly descender: number;
  readonly lineGap: number;
  private readonly tables = new Map<string, { off: number; len: number }>();
  private readonly longLoca: boolean;
  private readonly glyphCount: number;
  private readonly hMetrics: number;
  private readonly cmap = new Map<number, number>();
  private readonly kern = new Map<number, number>();
  private readonly glyphs = new Map<string, GlyphBitmap>();

  constructor(private readonly buf: Buffer) {
    if (buf.length < 12) throw new Error("Font file is too short");
    const tag = buf.toString("latin1", 0, 4);
    if (tag === "OTTO") throw new Error("OpenType fonts with CFF outlines are not supported; use a TrueType (.ttf) font");
    if (tag !== "\x00\x01\x00\x00" && tag !== "true") throw new Error("Not a TrueType font");
    const n = buf.readUInt16BE(4);
    for (let i = 0; i < n; i++) {
      const at = 12 + i * 16;
      if (at + 16 > buf.length) throw new Error("Truncated font table directory");
      const off = buf.readUInt32BE(at + 8);
      const len = buf.readUInt32BE(at + 12);
      if (off + len > buf.length) throw new Error("Font table lies outside the file");
      this.tables.set(buf.toString("latin1", at, at + 4), { off, len });
    }
    const head = this.need("head", 54).off;
    this.unitsPerEm = buf.readUInt16BE(head + 18) || 1000;
    const macStyle = buf.readUInt16BE(head + 44);
    this.longLoca = buf.readInt16BE(head + 50) === 1;
    this.glyphCount = buf.readUInt16BE(this.need("maxp", 6).off + 4);
    const hhea = this.need("hhea", 36).off;
    this.ascender = buf.readInt16BE(hhea + 4);
    this.descender = buf.readInt16BE(hhea + 6);
    this.lineGap = buf.readInt16BE(hhea + 8);
    this.hMetrics = Math.max(1, buf.readUInt16BE(hhea + 34));
    this.need("glyf");
    this.need("loca");
    this.need("hmtx");
    this.readCmap();
    this.readKern();
    const names = this.readNames();
    this.family = names.family;
    this.bold = (macStyle & 1) !== 0 || /bold/i.test(names.style);
    this.italic = (macStyle & 2) !== 0 || /italic|oblique/i.test(names.style);
  }

  static load(file: string): TrueTypeFont {
    const size = fs.statSync(file).size;
    if (size > MAX_FONT_BYTES) throw new Error(`Font file is larger than ${MAX_FONT_BYTES / (1024 * 1024)} MB`);
    return new TrueTypeFont(fs.readFileSync(file));
  }

  private need(tag: string, minLen = 0): { off: number; len: number } {
    const t = this.tables.get(tag);
    if (!t) throw new Error(`Font has no '${tag}' table`);
    if (t.len < minLen || t.off + t.len > this.buf.length) throw new Error(`Font '${tag}' table is truncated`);
    return t;
  }

  private readCmap(): void {
    const { off, len } = this.need("cmap", 4);
    const b = this.buf;
    const n = b.readUInt16BE(off + 2);
    let best = -1;
    let bestScore = -1;
    for (let i = 0; i < n; i++) {
      if (4 + (i + 1) * 8 > len) break;
      const pid = b.readUInt16BE(off + 4 + i * 8);
      const eid = b.readUInt16BE(off + 6 + i * 8);
      const at = off + b.readUInt32BE(off + 8 + i * 8);
      if (at + 2 > b.length) continue;
      const format = b.readUInt16BE(at);
      const score = format === 12 ? 3 : format === 4 && (pid === 0 || (pid === 3 && eid === 1)) ? 2 : -1;
      if (score > bestScore) {
        best = at;
        bestScore = score;
      }
    }
    if (best < 0) throw new Error("Font has no Unicode character map");
    if (b.readUInt16BE(best) === 12) {
      if (best + 16 > b.length) throw new Error("Font 'cmap' format 12 subtable is truncated");
      const groups = Math.min(b.readUInt32BE(best + 12), 20000);
      for (let g = 0; g < groups; g++) {
        if (best + 16 + (g + 1) * 12 > b.length) break;
        const start = b.readUInt32BE(best + 16 + g * 12);
        const end = b.readUInt32BE(best + 20 + g * 12);
        const first = b.readUInt32BE(best + 24 + g * 12);
        for (let c = start; c <= end && c - start < 70000; c++) this.cmap.set(c, first + c - start);
      }
      return;
    }
    if (best + 14 > b.length) throw new Error("Font 'cmap' format 4 subtable is truncated");
    const segs = Math.floor(b.readUInt16BE(best + 6) / 2);
    const ends = best + 14;
    const starts = ends + segs * 2 + 2;
    const deltas = starts + segs * 2;
    const ranges = deltas + segs * 2;
    if (ranges + segs * 2 > b.length) throw new Error("Font 'cmap' format 4 segments are truncated");
    for (let s = 0; s < segs; s++) {
      const end = b.readUInt16BE(ends + s * 2);
      const start = b.readUInt16BE(starts + s * 2);
      const delta = b.readUInt16BE(deltas + s * 2);
      const range = b.readUInt16BE(ranges + s * 2);
      for (let c = start; c <= end && c !== 0xffff; c++) {
        let g: number;
        if (range === 0) g = (c + delta) & 0xffff;
        else {
          const at = ranges + s * 2 + range + (c - start) * 2;
          if (at + 2 > b.length) continue;
          g = b.readUInt16BE(at);
          if (g !== 0) g = (g + delta) & 0xffff;
        }
        if (g !== 0) this.cmap.set(c, g);
      }
    }
  }

  private readKern(): void {
    const t = this.tables.get("kern");
    if (!t || t.len < 18) return;
    const b = this.buf;
    if (b.readUInt16BE(t.off) !== 0 || (b.readUInt16BE(t.off + 8) >> 8) !== 0) return;
    const pairs = b.readUInt16BE(t.off + 10);
    for (let i = 0; i < pairs; i++) {
      const at = t.off + 18 + i * 6;
      if (at + 6 > t.off + t.len) break;
      this.kern.set(b.readUInt32BE(at), b.readInt16BE(at + 4));
    }
  }

  private readNames(): { family: string; style: string } {
    const t = this.tables.get("name");
    const out: Record<number, string> = {};
    if (t && t.len >= 6) {
      const b = this.buf;
      const count = b.readUInt16BE(t.off + 2);
      const strings = t.off + b.readUInt16BE(t.off + 4);
      for (let i = 0; i < count; i++) {
        const at = t.off + 6 + i * 12;
        if (at + 12 > t.off + t.len) break;
        const platform = b.readUInt16BE(at);
        const id = b.readUInt16BE(at + 6);
        const len = b.readUInt16BE(at + 8);
        const off = strings + b.readUInt16BE(at + 10);
        if (off + len > b.length || (id !== 1 && id !== 2)) continue;
        let text = "";
        if (platform === 3 || platform === 0) for (let k = 0; k + 1 < len; k += 2) text += String.fromCharCode(b.readUInt16BE(off + k));
        else text = b.toString("latin1", off, off + len);
        if (!out[id] || platform === 3) out[id] = text;
      }
    }
    return { family: out[1] || "Unnamed", style: out[2] || "" };
  }

  glyphIndex(codePoint: number): number {
    return this.cmap.get(codePoint) ?? 0;
  }

  has(codePoint: number): boolean {
    return this.cmap.has(codePoint);
  }

  private advanceUnits(glyph: number): number {
    const at = this.need("hmtx").off + Math.min(glyph, this.hMetrics - 1) * 4;
    return at + 2 <= this.buf.length ? this.buf.readUInt16BE(at) : 0;
  }

  kerning(left: number, right: number, size: number): number {
    if (this.kern.size === 0) return 0;
    return ((this.kern.get(left * 65536 + right) ?? 0) * size) / this.unitsPerEm;
  }

  private outline(glyph: number, depth = 0): Point[][] {
    if (glyph >= this.glyphCount || depth > MAX_COMPOSITE_DEPTH) return [];
    const b = this.buf;
    const loca = this.need("loca");
    const glyf = this.need("glyf");
    const locaNeed = this.longLoca ? glyph * 4 + 8 : glyph * 2 + 4;
    if (locaNeed > loca.len) return [];
    const from = this.longLoca ? b.readUInt32BE(loca.off + glyph * 4) : b.readUInt16BE(loca.off + glyph * 2) * 2;
    const to = this.longLoca ? b.readUInt32BE(loca.off + glyph * 4 + 4) : b.readUInt16BE(loca.off + glyph * 2 + 2) * 2;
    const limit = glyf.off + Math.min(to, glyf.len);
    if (to <= from || glyf.off + from + 10 > limit) return [];
    let p = glyf.off + from;
    const contours = b.readInt16BE(p);
    p += 10;
    if (contours < 0) return this.composite(p, limit, depth);
    if (p + contours * 2 + 2 > limit) return [];
    const ends: number[] = [];
    for (let i = 0; i < contours; i++, p += 2) ends.push(b.readUInt16BE(p));
    const count = contours ? ends[contours - 1] + 1 : 0;
    if (count > MAX_GLYPH_POINTS) throw new Error("Glyph has too many points");
    const instrLen = b.readUInt16BE(p);
    p += 2 + instrLen;
    if (p > limit) return [];
    const flags: number[] = [];
    while (flags.length < count) {
      if (p >= limit) return [];
      const f = b[p++];
      flags.push(f);
      if (f & 8) {
        if (p >= limit) return [];
        for (let r = b[p++]; r > 0 && flags.length < count; r--) flags.push(f);
      }
    }
    const axis = (short: number, same: number): number[] | null => {
      const out: number[] = [];
      let v = 0;
      for (const f of flags) {
        if (f & short) {
          if (p >= limit) return null;
          v += f & same ? b[p++] : -b[p++];
        } else if (!(f & same)) {
          if (p + 2 > limit) return null;
          v += b.readInt16BE(p);
          p += 2;
        }
        out.push(v);
      }
      return out;
    };
    const xs = axis(2, 16);
    const ys = xs ? axis(4, 32) : null;
    if (!xs || !ys) return [];
    const result: Point[][] = [];
    let start = 0;
    for (const end of ends) {
      if (end >= count) return [];
      const contour: Point[] = [];
      for (let i = start; i <= end; i++) contour.push({ x: xs[i], y: ys[i], on: (flags[i] & 1) !== 0 });
      if (contour.length > 1) result.push(contour);
      start = end + 1;
    }
    return result;
  }

  private composite(at: number, limit: number, depth: number): Point[][] {
    const b = this.buf;
    const out: Point[][] = [];
    let p = at;
    let more = true;
    while (more) {
      if (p + 4 > limit) break;
      const flags = b.readUInt16BE(p);
      const glyph = b.readUInt16BE(p + 2);
      p += 4;
      let dx = 0;
      let dy = 0;
      if (flags & 1) {
        if (p + 4 > limit) break;
        if (flags & 2) [dx, dy] = [b.readInt16BE(p), b.readInt16BE(p + 2)];
        p += 4;
      } else {
        if (p + 2 > limit) break;
        if (flags & 2) [dx, dy] = [b.readInt8(p), b.readInt8(p + 1)];
        p += 2;
      }
      let [a, bb, c, d] = [1, 0, 0, 1];
      let truncated = false;
      const f2 = () => {
        if (p + 2 > limit) {
          truncated = true;
          return 0;
        }
        const v = b.readInt16BE(p) / 16384;
        p += 2;
        return v;
      };
      if (flags & 8) a = d = f2();
      else if (flags & 0x40) {
        a = f2();
        d = f2();
      } else if (flags & 0x80) {
        a = f2();
        bb = f2();
        c = f2();
        d = f2();
      }
      if (truncated) break;
      for (const contour of this.outline(glyph, depth + 1)) {
        out.push(contour.map((q) => ({ x: q.x * a + q.y * c + dx, y: q.x * bb + q.y * d + dy, on: q.on })));
      }
      more = (flags & 0x20) !== 0;
    }
    return out;
  }

  /** The glyph for a character at a size in pixels per em, from a cache. */
  glyph(codePoint: number, size: number): GlyphBitmap {
    const index = this.glyphIndex(codePoint);
    const key = `${index}@${size}`;
    let g = this.glyphs.get(key);
    if (!g) {
      g = this.rasterise(index, size);
      if (this.glyphs.size > 4000) this.glyphs.clear();
      this.glyphs.set(key, g);
    }
    return g;
  }

  private rasterise(index: number, size: number): GlyphBitmap {
    const k = size / this.unitsPerEm;
    const advance = this.advanceUnits(index) * k;
    const contours = this.outline(index);
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const c of contours) {
      for (const q of c) {
        x0 = Math.min(x0, q.x * k);
        x1 = Math.max(x1, q.x * k);
        y0 = Math.min(y0, -q.y * k);
        y1 = Math.max(y1, -q.y * k);
      }
    }
    if (!(x1 > x0) || !(y1 > y0)) return { alpha: new Uint8Array(0), width: 0, height: 0, left: 0, top: 0, advance };
    const left = Math.floor(x0);
    const top = Math.floor(y0);
    const width = Math.min(4096, Math.ceil(x1) - left + 1);
    const height = Math.min(4096, Math.ceil(y1) - top + 1);
    const acc = new Float32Array(width * height + 2);
    const edge = (ax: number, ay: number, bx: number, by: number) => accumulate(acc, width, height, ax - left, ay - top, bx - left, by - top);
    for (const c of contours) flatten(c, k, edge);
    const alpha = new Uint8Array(width * height);
    let sum = 0;
    for (let i = 0; i < alpha.length; i++) {
      if (i % width === 0) sum = 0;
      sum += acc[i];
      alpha[i] = Math.min(255, Math.round(Math.abs(sum) * 255));
    }
    return { alpha, width, height, left, top, advance };
  }
}

function flatten(c: Point[], k: number, edge: (ax: number, ay: number, bx: number, by: number) => void): void {
  const at = (i: number) => c[(i + c.length) % c.length];
  // Start on a point of the curve, or halfway between two control points when there is none.
  let first = c.findIndex((q) => q.on);
  let sx: number;
  let sy: number;
  if (first < 0) {
    first = 0;
    sx = (at(-1).x + at(0).x) / 2;
    sy = (at(-1).y + at(0).y) / 2;
  } else {
    sx = at(first).x;
    sy = at(first).y;
    first++;
  }
  let px = sx;
  let py = sy;
  const line = (x: number, y: number) => {
    edge(px * k, -py * k, x * k, -y * k);
    px = x;
    py = y;
  };
  const quad = (cx: number, cy: number, x: number, y: number) => {
    const bend = Math.hypot(px - 2 * cx + x, py - 2 * cy + y) * k;
    const steps = Math.max(1, Math.min(24, Math.ceil(Math.sqrt(bend) * 1.6)));
    const [ox, oy] = [px, py];
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const u = 1 - t;
      line(u * u * ox + 2 * u * t * cx + t * t * x, u * u * oy + 2 * u * t * cy + t * t * y);
    }
  };
  let ctrl: Point | null = null;
  const n = at(first - 1).on ? c.length - 1 : c.length;
  for (let i = 0; i < n; i++) {
    const q = at(first + i);
    if (q.on) {
      if (ctrl) quad(ctrl.x, ctrl.y, q.x, q.y);
      else line(q.x, q.y);
      ctrl = null;
    } else {
      if (ctrl) quad(ctrl.x, ctrl.y, (ctrl.x + q.x) / 2, (ctrl.y + q.y) / 2);
      ctrl = q;
    }
  }
  if (ctrl) quad(ctrl.x, ctrl.y, sx, sy);
  else line(sx, sy);
}

/** Adds one edge to a signed-area buffer: running sums along each row then give exact pixel coverage. */
function accumulate(acc: Float32Array, w: number, h: number, ax: number, ay: number, bx: number, by: number): void {
  if (ay === by) return;
  const dir = ay < by ? 1 : -1;
  if (dir < 0) [ax, ay, bx, by] = [bx, by, ax, ay];
  const slope = (bx - ax) / (by - ay);
  let x = ax;
  if (ay < 0) x -= ay * slope;
  for (let y = Math.max(0, Math.floor(ay)); y < Math.min(h, Math.ceil(by)); y++) {
    const row = y * w;
    const dy = Math.min(y + 1, by) - Math.max(y, ay);
    const xNext = x + slope * dy;
    const d = dy * dir;
    const [xl, xr] = x < xNext ? [x, xNext] : [xNext, x];
    const xlf = Math.floor(xl);
    const xli = Math.max(0, xlf);
    const xrc = Math.ceil(xr);
    if (xrc <= xli + 1) {
      const mid = 0.5 * (x + xNext) - xlf;
      acc[row + xli] += d - d * mid;
      acc[row + xli + 1] += d * mid;
    } else {
      const s = 1 / (xr - xl);
      const x0f = xl - xlf;
      const a0 = 0.5 * s * (1 - x0f) * (1 - x0f);
      const x1f = xr - xrc + 1;
      const am = 0.5 * s * x1f * x1f;
      acc[row + xli] += d * a0;
      if (xrc === xli + 2) acc[row + xli + 1] += d * (1 - a0 - am);
      else {
        const a1 = s * (1.5 - x0f);
        acc[row + xli + 1] += d * (a1 - a0);
        for (let xi = xli + 2; xi < xrc - 1; xi++) acc[row + xi] += d * s;
        const a2 = a1 + (xrc - xli - 3) * s;
        acc[row + xrc - 1] += d * (1 - a2 - am);
      }
      acc[row + xrc] += d * am;
    }
    x = xNext;
  }
}

/** A font at one size: what roFont and Label work with. */
export class SizedFont {
  readonly ascent: number;
  readonly descent: number;
  readonly lineHeight: number;
  constructor(readonly face: TrueTypeFont, readonly size: number) {
    const k = size / face.unitsPerEm;
    this.ascent = Math.round(face.ascender * k);
    this.descent = Math.round(-face.descender * k);
    this.lineHeight = this.ascent + this.descent + Math.round(face.lineGap * k);
  }

  measure(text: string): number {
    let width = 0;
    let prev = 0;
    for (const ch of text) {
      const code = ch.codePointAt(0) ?? 32;
      const g = this.face.glyphIndex(code);
      if (prev) width += this.face.kerning(prev, g, this.size);
      width += this.face.glyph(code, this.size).advance;
      prev = g;
    }
    return width;
  }

  /** Breaks text at spaces so that every line fits, and inside a word only when the word alone is too wide. */
  wrap(text: string, maxWidth: number): string[] {
    const out: string[] = [];
    for (const para of text.split(/\r\n|\r|\n/)) {
      let line = "";
      for (const word of para.split(" ")) {
        const next = line ? `${line} ${word}` : word;
        if (this.measure(next) <= maxWidth) {
          line = next;
          continue;
        }
        if (line) out.push(line);
        line = word;
        while (line.length > 1 && this.measure(line) > maxWidth) {
          let cut = line.length - 1;
          while (cut > 1 && this.measure(line.slice(0, cut)) > maxWidth) cut--;
          out.push(line.slice(0, cut));
          line = line.slice(cut);
        }
      }
      out.push(line);
    }
    return out;
  }
}

let systemFaces: { regular: TrueTypeFont; bold: TrueTypeFont } | null = null;
/** Stands in for the Roku system font, which may not be redistributed: open fonts from runtime/assets (OFL). */
export function systemFont(size: number, bold: boolean): SizedFont {
  if (!systemFaces) {
    const dir = path.join(__dirname, "..", "assets", "fonts");
    systemFaces = {
      regular: TrueTypeFont.load(path.join(dir, "Fredoka-Medium.ttf")),
      bold: TrueTypeFont.load(path.join(dir, "Fredoka-Bold.ttf")),
    };
  }
  return new SizedFont(bold ? systemFaces.bold : systemFaces.regular, size);
}
