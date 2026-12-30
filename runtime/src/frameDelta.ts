import { Surface } from "./raster";

export type FrameRect = [x: number, y: number, width: number, height: number];

const TILE_W = 64;
const TILE_H = 40;

/**
 * The parts of a picture that differ from an earlier one of the same size. Tiles that touch in a row become one rectangle, and
 * equal rows below each other too, so a moved focus costs a few cards and not the whole screen.
 */
export function changedRects(before: Surface, now: Surface): FrameRect[] {
  const { width, height } = now;
  const a = Buffer.from(before.data.buffer, before.data.byteOffset, before.data.byteLength);
  const b = Buffer.from(now.data.buffer, now.data.byteOffset, now.data.byteLength);
  const out: FrameRect[] = [];
  let open = new Map<string, FrameRect>();
  for (let y = 0; y < height; y += TILE_H) {
    const h = Math.min(TILE_H, height - y);
    const next = new Map<string, FrameRect>();
    const from = y * width * 4;
    if (a.compare(b, from, from + h * width * 4, from, from + h * width * 4) !== 0) {
      const tiles = Math.ceil(width / TILE_W);
      const dirty = new Uint8Array(tiles + 1);
      for (let row = y; row < y + h; row++) {
        const at = row * width * 4;
        if (a.compare(b, at, at + width * 4, at, at + width * 4) === 0) continue;
        for (let t = 0; t < tiles; t++) {
          if (dirty[t]) continue;
          const [p, q] = [at + t * TILE_W * 4, at + Math.min(width, (t + 1) * TILE_W) * 4];
          if (a.compare(b, p, q, p, q) !== 0) dirty[t] = 1;
        }
      }
      for (let t = 0; t < tiles; t++) {
        if (!dirty[t]) continue;
        const start = t;
        while (dirty[t]) t++;
        const x = start * TILE_W;
        const w = Math.min(width, t * TILE_W) - x;
        const above = open.get(`${x}:${w}`);
        if (above) above[3] += h;
        else out.push([x, y, w, h]);
        next.set(`${x}:${w}`, above ?? out[out.length - 1]);
      }
    }
    open = next;
  }
  return out;
}

/** The pixels of these rectangles, one after the other, row by row. */
export function packRects(s: Surface, rects: readonly FrameRect[]): Uint8Array {
  const out = new Uint8Array(rects.reduce((sum, r) => sum + r[2] * r[3] * 4, 0));
  let at = 0;
  for (const [x, y, w, h] of rects) {
    for (let row = y; row < y + h; row++, at += w * 4) out.set(s.data.subarray((row * s.width + x) * 4, (row * s.width + x + w) * 4), at);
  }
  return out;
}
