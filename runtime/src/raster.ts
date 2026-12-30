import { SizedFont } from "./font";

/**
 * The 2D compositor behind simulated frames: alpha blending, scaled, rotated, flipped and tinted sprites, antialiased
 * rounded cards, speech bubbles, progress bars, QR matrices and real font text on an RGBA surface.
 */

export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Roku colours are 0xRRGGBBAA integers, which BrightScript stores signed. */
export function fromRokuColor(value: number): Rgba {
  const v = value >>> 0;
  return { r: v >>> 24, g: (v >>> 16) & 255, b: (v >>> 8) & 255, a: v & 255 };
}

export const MAX_SURFACE_SIDE = 4096;

export interface BlitOptions {
  /** Part of the source. Default: all of it. */
  from?: Rect;
  /** Multiplies the source colours and alpha. */
  tint?: Rgba;
  /** False copies pixels instead of blending them. */
  blend?: boolean;
  /** Bilinear filtering when scaled or rotated. */
  smooth?: boolean;
  clip?: Rect;
}

/** Affine 2D transform: x' = a*x + c*y + e, y' = b*x + d*y + f. */
export type Matrix = readonly [number, number, number, number, number, number];
export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

export function multiply(m: Matrix, n: Matrix): Matrix {
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}

export const translate = (x: number, y: number): Matrix => [1, 0, 0, 1, x, y];
export const scale = (x: number, y: number): Matrix => [x, 0, 0, y, 0, 0];
/** Counter-clockwise on screen for positive angles, as on Roku. */
export function rotate(radians: number): Matrix {
  const c = Math.cos(radians);
  const s = Math.sin(radians);
  return [c, -s, s, c, 0, 0];
}

export class Surface {
  data: Uint8Array;
  /** Set while a finished frame still refers to these pixels: the next change works on a copy. */
  shared = false;

  constructor(readonly width: number, readonly height: number, data?: Uint8Array) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > MAX_SURFACE_SIDE || height > MAX_SURFACE_SIDE) {
      throw new Error(`Bitmap size ${width}x${height} is not possible (1..${MAX_SURFACE_SIDE} per side)`);
    }
    if (data && data.length !== width * height * 4) throw new Error("Pixel data does not fit the bitmap size");
    this.data = data ?? new Uint8Array(width * height * 4);
  }

  private own(): Uint8Array {
    if (this.shared) {
      this.data = this.data.slice();
      this.shared = false;
    }
    return this.data;
  }

  /** The same pixels, frozen as they are now. */
  freeze(): Surface {
    this.shared = true;
    const copy = new Surface(this.width, this.height, this.data);
    copy.shared = true;
    return copy;
  }

  private bounds(x0: number, y0: number, x1: number, y1: number, clip?: Rect): [number, number, number, number] {
    const cx0 = clip ? Math.max(0, Math.floor(clip.x)) : 0;
    const cy0 = clip ? Math.max(0, Math.floor(clip.y)) : 0;
    const cx1 = clip ? Math.min(this.width, Math.ceil(clip.x + clip.w)) : this.width;
    const cy1 = clip ? Math.min(this.height, Math.ceil(clip.y + clip.h)) : this.height;
    return [Math.max(cx0, x0), Math.max(cy0, y0), Math.min(cx1, x1), Math.min(cy1, y1)];
  }

  clear(c: Rgba): void {
    if (this.shared || this.data.byteOffset % 4 !== 0) this.data = new Uint8Array(this.data.length);
    this.shared = false;
    const v = new Uint32Array(this.data.buffer, this.data.byteOffset, this.data.length >> 2);
    v.fill(((c.a << 24) | (c.b << 16) | (c.g << 8) | c.r) >>> 0);
  }

  private static put(d: Uint8Array, i: number, r: number, g: number, b: number, a: number): void {
    if (a >= 255) {
      d[i] = r;
      d[i + 1] = g;
      d[i + 2] = b;
      d[i + 3] = 255;
      return;
    }
    if (a <= 0) return;
    const under = d[i + 3];
    if (under === 255) {
      const inv = 255 - a;
      d[i] = (r * a + d[i] * inv + 127) / 255;
      d[i + 1] = (g * a + d[i + 1] * inv + 127) / 255;
      d[i + 2] = (b * a + d[i + 2] * inv + 127) / 255;
      return;
    }
    const outA = a + (under * (255 - a)) / 255;
    const k = (under * (255 - a)) / 255;
    d[i] = (r * a + d[i] * k) / outA;
    d[i + 1] = (g * a + d[i + 1] * k) / outA;
    d[i + 2] = (b * a + d[i + 2] * k) / outA;
    d[i + 3] = outA;
  }

  fillRect(x: number, y: number, w: number, h: number, c: Rgba, opts: { blend?: boolean; clip?: Rect } = {}): void {
    const [x0, y0, x1, y1] = this.bounds(Math.round(x), Math.round(y), Math.round(x + w), Math.round(y + h), opts.clip);
    if (x1 <= x0 || y1 <= y0) return;
    const d = this.own();
    const replace = opts.blend === false || c.a >= 255;
    if (replace) {
      for (let i = (y0 * this.width + x0) * 4, end = i + (x1 - x0) * 4; i < end; i += 4) {
        d[i] = c.r;
        d[i + 1] = c.g;
        d[i + 2] = c.b;
        d[i + 3] = c.a;
      }
      const row = d.subarray((y0 * this.width + x0) * 4, (y0 * this.width + x1) * 4);
      for (let py = y0 + 1; py < y1; py++) d.set(row, (py * this.width + x0) * 4);
      return;
    }
    if (c.a <= 0) return;
    for (let py = y0; py < y1; py++) {
      for (let i = (py * this.width + x0) * 4, end = i + (x1 - x0) * 4; i < end; i += 4) Surface.put(d, i, c.r, c.g, c.b, c.a);
    }
  }

  /** A one pixel line, not antialiased, like the one Roku draws. */
  line(x0: number, y0: number, x1: number, y1: number, c: Rgba, clip?: Rect): void {
    let [x, y] = [Math.round(x0), Math.round(y0)];
    const [ex, ey] = [Math.round(x1), Math.round(y1)];
    const dx = Math.abs(ex - x);
    const dy = -Math.abs(ey - y);
    if (dx - dy > 40000) return;
    const sx = x < ex ? 1 : -1;
    const sy = y < ey ? 1 : -1;
    let err = dx + dy;
    const [bx0, by0, bx1, by1] = this.bounds(0, 0, this.width, this.height, clip);
    const d = this.own();
    for (;;) {
      if (x >= bx0 && x < bx1 && y >= by0 && y < by1) Surface.put(d, (y * this.width + x) * 4, c.r, c.g, c.b, c.a);
      if (x === ex && y === ey) return;
      const e2 = 2 * err;
      if (e2 >= dy) {
        err += dy;
        x += sx;
      }
      if (e2 <= dx) {
        err += dx;
        y += sy;
      }
    }
  }

  /** Draws `src` through a transform that maps source pixels (from the corner of `from`) to this surface. */
  blit(src: Surface, m: Matrix, opts: BlitOptions = {}): void {
    const from = opts.from ?? { x: 0, y: 0, w: src.width, h: src.height };
    if (from.w <= 0 || from.h <= 0) return;
    const tint = opts.tint ?? { r: 255, g: 255, b: 255, a: 255 };
    const blend = opts.blend !== false;
    if (tint.a <= 0 && blend) return;
    const plain = m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1;
    if (plain) {
      this.copyRows(src, Math.round(m[4]), Math.round(m[5]), from, tint, blend, opts.clip);
      return;
    }
    const xs = [0, from.w, 0, from.w].map((x, i) => m[0] * x + m[2] * (i < 2 ? 0 : from.h) + m[4]);
    const ys = [0, from.w, 0, from.w].map((x, i) => m[1] * x + m[3] * (i < 2 ? 0 : from.h) + m[5]);
    const det = m[0] * m[3] - m[1] * m[2];
    if (Math.abs(det) < 1e-9) return;
    const [ia, ib, ic, id] = [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det];
    const [x0, y0, x1, y1] = this.bounds(Math.floor(Math.min(...xs)), Math.floor(Math.min(...ys)), Math.ceil(Math.max(...xs)), Math.ceil(Math.max(...ys)), opts.clip);
    if (x1 <= x0 || y1 <= y0) return;
    const d = this.own();
    const s = src === this ? src.data.slice() : src.data;
    // Shrinking a lot: average several samples, or thin lines would come and go.
    const shrink = Math.min(4, Math.max(1, Math.round(Math.sqrt(Math.abs(1 / det)))));
    const smooth = opts.smooth !== false;
    const straight = m[1] === 0 && m[2] === 0;
    if (straight && smooth && shrink === 1) {
      this.stretch(s, src.width, from, m, [x0, y0, x1, y1], tint, blend, d);
      return;
    }
    const px = new Float64Array(4);
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        px.fill(0);
        let hit = 0;
        for (let k = 0; k < shrink * shrink; k++) {
          const ox = x + ((k % shrink) + 0.5) / shrink - m[4];
          const oy = y + (Math.floor(k / shrink) + 0.5) / shrink - m[5];
          const u = ia * ox + ic * oy;
          const v = ib * ox + id * oy;
          if (u < 0 || v < 0 || u >= from.w || v >= from.h) {
            // Soft edges on rotated sprites: half a pixel outside fades out.
            if (straight || !smooth || u < -0.5 || v < -0.5 || u >= from.w + 0.5 || v >= from.h + 0.5) continue;
          }
          hit++;
          sample(s, src.width, from, u, v, smooth, px);
        }
        if (!hit) continue;
        const n = shrink * shrink;
        const a = px[3] / n;
        if (a <= 0 && blend) continue;
        const k = px[3] > 0 ? 1 / px[3] : 0;
        const i = (y * this.width + x) * 4;
        const [r, g, b] = [(px[0] * k * tint.r) / 255, (px[1] * k * tint.g) / 255, (px[2] * k * tint.b) / 255];
        const alpha = Math.round((a * tint.a) / 255);
        if (blend) Surface.put(d, i, r, g, b, alpha);
        else {
          d[i] = r;
          d[i + 1] = g;
          d[i + 2] = b;
          d[i + 3] = alpha;
        }
      }
    }
  }

  /**
   * The common case of blit: enlarged or slightly smaller, not turned. The same bilinear sums as `sample`, with everything that
   * depends on the column worked out once, so a full-screen scene can be drawn many times a second.
   */
  private stretch(s: Uint8Array, width: number, from: Rect, m: Matrix, [x0, y0, x1, y1]: number[], tint: Rgba, blend: boolean, d: Uint8Array): void {
    const det = m[0] * m[3];
    const [ia, id] = [m[3] / det, m[0] / det];
    const [mx, my] = [from.x + from.w - 1, from.y + from.h - 1];
    const n = x1 - x0;
    const [left, right, part] = [new Int32Array(n), new Int32Array(n), new Float64Array(n)];
    let [a0, a1] = [n, 0];
    for (let c = 0; c < n; c++) {
      const u = ia * (x0 + c + 0.5 - m[4]);
      if (u < 0 || u >= from.w) continue;
      a0 = Math.min(a0, c);
      a1 = c + 1;
      const ix = Math.floor(u - 0.5);
      left[c] = Math.min(mx, from.x + Math.max(0, ix)) * 4;
      right[c] = Math.min(mx, from.x + Math.max(0, ix + 1)) * 4;
      part[c] = u - 0.5 - ix;
    }
    // Most of a card is one colour: where all four neighbours are the same opaque pixel, the result is written in one go.
    const whole = s.byteOffset % 4 === 0 && d.byteOffset % 4 === 0;
    const s32 = whole ? new Uint32Array(s.buffer, s.byteOffset, s.length >> 2) : null;
    const d32 = whole ? new Uint32Array(d.buffer, d.byteOffset, d.length >> 2) : null;
    const tinted = (t: number) => ((255 << 24) | (Math.floor((((t >>> 16) & 255) * tint.b) / 255) << 16) | (Math.floor((((t >>> 8) & 255) * tint.g) / 255) << 8) | Math.floor(((t & 255) * tint.r) / 255)) >>> 0;
    // The middle and the edges of a nine-patch are often a single colour as a whole, and empty in a focus ring.
    if (s32 && d32 && from.w * from.h <= 4096 && [from.x, from.y, from.w, from.h].every(Number.isInteger)) {
      const t = s32[from.y * width + from.x];
      let same = t >>> 24 === 0 ? blend : t >>> 24 === 255 && tint.a === 255;
      for (let y = from.y; same && y < from.y + from.h; y++) for (let x = from.x; same && x < from.x + from.w; x++) same = s32[y * width + x] === t;
      if (same) {
        if (t >>> 24 === 0) return;
        for (let y = y0; y < y1; y++) {
          const v = id * (y + 0.5 - m[5]);
          if (v >= 0 && v < from.h) d32.fill(tinted(t), y * this.width + x0 + a0, y * this.width + x0 + a1);
        }
        return;
      }
    }
    let [seen, flat] = [0, 0];
    for (let y = y0; y < y1; y++) {
      const v = id * (y + 0.5 - m[5]);
      if (v < 0 || v >= from.h) continue;
      const iy = Math.floor(v - 0.5);
      const fy = v - 0.5 - iy;
      const top = Math.min(my, from.y + Math.max(0, iy)) * width * 4;
      const bottom = Math.min(my, from.y + Math.max(0, iy + 1)) * width * 4;
      for (let c = a0; c < a1; c++) {
        const fx = part[c];
        const i0 = top + left[c];
        const i1 = top + right[c];
        const i2 = bottom + left[c];
        const i3 = bottom + right[c];
        if (s32 && d32 && tint.a === 255) {
          const t = s32[i0 >> 2];
          // The empty inside of a frame
          if (blend && t >>> 24 === 0 && s[i1 + 3] === 0 && s[i2 + 3] === 0 && s[i3 + 3] === 0) continue;
          if (t >>> 24 === 255 && t === s32[i1 >> 2] && t === s32[i2 >> 2] && t === s32[i3 >> 2]) {
            if (t !== seen) {
              seen = t;
              flat = tinted(t);
            }
            d32[y * this.width + x0 + c] = flat;
            continue;
          }
        }
        const w0 = s[i0 + 3] * ((1 - fx) * (1 - fy));
        const w1 = s[i1 + 3] * (fx * (1 - fy));
        const w2 = s[i2 + 3] * ((1 - fx) * fy);
        const w3 = s[i3 + 3] * (fx * fy);
        const a = w0 + w1 + w2 + w3;
        if (a <= 0 && blend) continue;
        const k = a > 0 ? 1 / a : 0;
        const r = ((s[i0] * w0 + s[i1] * w1 + s[i2] * w2 + s[i3] * w3) * k * tint.r) / 255;
        const g = ((s[i0 + 1] * w0 + s[i1 + 1] * w1 + s[i2 + 1] * w2 + s[i3 + 1] * w3) * k * tint.g) / 255;
        const b = ((s[i0 + 2] * w0 + s[i1 + 2] * w1 + s[i2 + 2] * w2 + s[i3 + 2] * w3) * k * tint.b) / 255;
        const alpha = Math.round((a * tint.a) / 255);
        const i = (y * this.width + x0 + c) * 4;
        if (blend) Surface.put(d, i, r, g, b, alpha);
        else {
          d[i] = r;
          d[i + 1] = g;
          d[i + 2] = b;
          d[i + 3] = alpha;
        }
      }
    }
  }

  private copyRows(src: Surface, dx: number, dy: number, from: Rect, tint: Rgba, blend: boolean, clip?: Rect): void {
    const fx = Math.round(from.x);
    const fy = Math.round(from.y);
    const w = Math.min(Math.round(from.w), src.width - fx);
    const h = Math.min(Math.round(from.h), src.height - fy);
    let [x0, y0, x1, y1] = this.bounds(dx, dy, dx + w, dy + h, clip);
    x0 = Math.max(x0, dx - fx);
    y0 = Math.max(y0, dy - fy);
    if (x1 <= x0 || y1 <= y0) return;
    const d = this.own();
    const s = src === this ? src.data.slice() : src.data;
    const white = tint.r === 255 && tint.g === 255 && tint.b === 255 && tint.a === 255;
    const whole = white && blend && s.byteOffset % 4 === 0 && d.byteOffset % 4 === 0;
    const s32 = whole ? new Uint32Array(s.buffer, s.byteOffset, s.length >> 2) : null;
    const d32 = whole ? new Uint32Array(d.buffer, d.byteOffset, d.length >> 2) : null;
    for (let y = y0; y < y1; y++) {
      let si = ((y - dy + fy) * src.width + (x0 - dx + fx)) * 4;
      let di = (y * this.width + x0) * 4;
      if (white && !blend) {
        d.set(s.subarray(si, si + (x1 - x0) * 4), di);
        continue;
      }
      for (let x = x0; x < x1; x++, si += 4, di += 4) {
        if (s32 && d32) {
          // Opaque pixels, the most of nearly every picture, are copied whole; empty ones are skipped.
          const p = s32[si >> 2];
          if (p >>> 24 === 255) {
            d32[di >> 2] = p;
            continue;
          }
          if (p >>> 24 === 0) continue;
        }
        const a = s[si + 3];
        if (blend) {
          if (a === 0) continue;
          if (white) Surface.put(d, di, s[si], s[si + 1], s[si + 2], a);
          else Surface.put(d, di, (s[si] * tint.r) / 255, (s[si + 1] * tint.g) / 255, (s[si + 2] * tint.b) / 255, Math.round((a * tint.a) / 255));
        } else {
          d[di] = (s[si] * tint.r) / 255;
          d[di + 1] = (s[si + 1] * tint.g) / 255;
          d[di + 2] = (s[si + 2] * tint.b) / 255;
          d[di + 3] = (a * tint.a) / 255;
        }
      }
    }
  }

  /** Text with its top left corner at x, y. Returns the width. */
  text(text: string, x: number, y: number, font: SizedFont, c: Rgba, clip?: Rect): number {
    let pen = x;
    let prev = 0;
    const base = y + font.ascent;
    const [bx0, by0, bx1, by1] = this.bounds(0, 0, this.width, this.height, clip);
    const d = this.own();
    for (const ch of text) {
      const code = ch.codePointAt(0) ?? 32;
      const index = font.face.glyphIndex(code);
      if (prev) pen += font.face.kerning(prev, index, font.size);
      prev = index;
      const g = font.face.glyph(code, font.size);
      const gx = Math.round(pen) + g.left;
      const gy = Math.round(base) + g.top;
      for (let row = Math.max(0, by0 - gy); row < g.height && gy + row < by1; row++) {
        for (let col = Math.max(0, bx0 - gx); col < g.width && gx + col < bx1; col++) {
          const cover = g.alpha[row * g.width + col];
          if (cover) Surface.put(d, ((gy + row) * this.width + gx + col) * 4, c.r, c.g, c.b, cover === 255 ? c.a : Math.round((cover * c.a) / 255));
        }
      }
      pen += g.advance;
    }
    return pen - x;
  }

  /** Fills where `inside` (a signed distance in pixels, negative inside) says so, with one pixel of soft edge. */
  private shape(x: number, y: number, w: number, h: number, c: Rgba, inside: (px: number, py: number) => number, clip?: Rect): void {
    const [x0, y0, x1, y1] = this.bounds(Math.floor(x) - 1, Math.floor(y) - 1, Math.ceil(x + w) + 1, Math.ceil(y + h) + 1, clip);
    const d = this.own();
    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) {
        const cover = 0.5 - inside(px + 0.5, py + 0.5);
        if (cover > 0) Surface.put(d, (py * this.width + px) * 4, c.r, c.g, c.b, cover >= 1 ? c.a : Math.round(cover * c.a));
      }
    }
  }

  card(x: number, y: number, w: number, h: number, radius: number, fill: Rgba, border?: { width: number; color: Rgba }): void {
    const r = Math.max(0, Math.min(radius, w / 2, h / 2));
    const dist = roundedBox(x, y, w, h, r);
    if (border && border.width > 0) {
      this.shape(x, y, w, h, border.color, dist);
      const b = border.width;
      this.shape(x + b, y + b, w - 2 * b, h - 2 * b, fill, roundedBox(x + b, y + b, w - 2 * b, h - 2 * b, Math.max(0, r - b)));
    } else this.shape(x, y, w, h, fill, dist);
  }

  /** A card with a tail that points at (tx, ty). */
  speechBubble(x: number, y: number, w: number, h: number, radius: number, fill: Rgba, tx: number, ty: number, tail = 36): void {
    const box = roundedBox(x, y, w, h, Math.min(radius, w / 2, h / 2));
    const cx = Math.max(x + radius + tail / 2, Math.min(x + w - radius - tail / 2, tx));
    const cy = ty > y + h / 2 ? y + h - 2 : y + 2;
    const tri = triangle([cx - tail / 2, cy], [cx + tail / 2, cy], [tx, ty]);
    const [bx0, by0] = [Math.min(x, tx), Math.min(y, ty)];
    this.shape(bx0, by0, Math.max(x + w, tx) - bx0, Math.max(y + h, ty) - by0, fill, (px, py) => Math.min(box(px, py), tri(px, py)));
  }

  progressBar(x: number, y: number, w: number, h: number, part: number, track: Rgba, fill: Rgba): void {
    this.card(x, y, w, h, h / 2, track);
    const p = Math.max(0, Math.min(1, part));
    if (p > 0) this.card(x, y, Math.max(h, w * p), h, h / 2, fill);
  }

  /** Dark modules on a light ground with the four modules of quiet zone scanners need. Returns the size drawn. */
  qrMatrix(rows: readonly (readonly boolean[])[], x: number, y: number, module: number, dark: Rgba, light: Rgba): number {
    const m = Math.max(1, Math.round(module));
    const size = (rows.length + 8) * m;
    this.fillRect(x, y, size, size, light);
    rows.forEach((row, ry) => row.forEach((on, rx) => { if (on) this.fillRect(x + (rx + 4) * m, y + (ry + 4) * m, m, m, dark); }));
    return size;
  }
}

function sample(s: Uint8Array, width: number, from: Rect, u: number, v: number, smooth: boolean, out: Float64Array): void {
  const [mx, my] = [from.x + from.w - 1, from.y + from.h - 1];
  if (!smooth) {
    const i = (Math.min(my, from.y + Math.max(0, Math.floor(v))) * width + Math.min(mx, from.x + Math.max(0, Math.floor(u)))) * 4;
    const a = s[i + 3];
    out[0] += s[i] * a;
    out[1] += s[i + 1] * a;
    out[2] += s[i + 2] * a;
    out[3] += a;
    return;
  }
  const fx = u - 0.5;
  const fy = v - 0.5;
  const ix = Math.floor(fx);
  const iy = Math.floor(fy);
  for (let k = 0; k < 4; k++) {
    const kx = k & 1;
    const ky = k >> 1;
    const weight = (kx ? fx - ix : 1 - fx + ix) * (ky ? fy - iy : 1 - fy + iy);
    if (weight === 0) continue;
    const px = Math.min(mx, from.x + Math.max(0, ix + kx));
    const py = Math.min(my, from.y + Math.max(0, iy + ky));
    const i = (py * width + px) * 4;
    const a = s[i + 3] * weight;
    out[0] += s[i] * a;
    out[1] += s[i + 1] * a;
    out[2] += s[i + 2] * a;
    out[3] += a;
  }
}

function roundedBox(x: number, y: number, w: number, h: number, r: number): (px: number, py: number) => number {
  const [cx, cy, hw, hh] = [x + w / 2, y + h / 2, w / 2 - r, h / 2 - r];
  return (px, py) => {
    const dx = Math.abs(px - cx) - hw;
    const dy = Math.abs(py - cy) - hh;
    return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
  };
}

function triangle(a: number[], b: number[], c: number[]): (px: number, py: number) => number {
  const turn = Math.sign((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) || 1;
  const sides = [[a, b], [b, c], [c, a]].map(([p, q]) => {
    const [dx, dy] = [q[0] - p[0], q[1] - p[1]];
    const len = Math.hypot(dx, dy) || 1;
    return [(turn * dy) / len, (-turn * dx) / len, p[0], p[1]];
  });
  return (px, py) => Math.max(...sides.map(([nx, ny, ox, oy]) => nx * (px - ox) + ny * (py - oy)));
}
