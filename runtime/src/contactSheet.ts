import { decodePng, encodePng } from "./liveDraw";
import { systemFont } from "./font";
import { scale, multiply, Surface, translate } from "./raster";

export interface SheetItem {
  png: Buffer;
  caption: string;
}

/** Lays frames out on 1920x1080 pages with a caption each: one look shows a whole run. */
export function contactSheet(items: SheetItem[], title: string, columns = items.length < 2 ? 1 : items.length < 5 ? 2 : 3): Buffer[] {
  const [W, H] = [1920, 1080];
  const cols = Math.max(1, Math.min(6, Math.floor(columns)));
  const gap = 24;
  const top = 84;
  const caption = 38;
  // Few frames are shown large, but never taller than the page.
  const w = Math.floor(Math.min((W - gap * (cols + 1)) / cols, cols < 3 ? (((H - top) / cols - caption - gap) * 16) / 9 : Infinity));
  const h = Math.round((w * 9) / 16);
  const rows = Math.max(1, Math.floor((H - top) / (h + caption + gap)));
  const pages: Buffer[] = [];
  const count = Math.max(1, Math.ceil(items.length / (cols * rows)));
  for (let p = 0; p < count; p++) {
    const s = new Surface(W, H);
    s.clear({ r: 18, g: 18, b: 17, a: 255 });
    s.text(title.slice(0, 80), gap, 22, systemFont(34, true), { r: 245, g: 244, b: 240, a: 255 });
    const page = count > 1 ? `${p + 1} / ${count}` : "";
    s.text(page, W - gap - systemFont(26, false).measure(page), 28, systemFont(26, false), { r: 160, g: 157, b: 148, a: 255 });
    items.slice(p * cols * rows, (p + 1) * cols * rows).forEach((item, i) => {
      const x = gap + (i % cols) * (w + gap);
      const y = top + Math.floor(i / cols) * (h + caption + gap);
      const frame = decodePng(item.png);
      s.fillRect(x - 2, y - 2, w + 4, h + 4, { r: 60, g: 58, b: 54, a: 255 });
      s.blit(frame, multiply(translate(x, y), scale(w / frame.width, h / frame.height)));
      const font = systemFont(22, false);
      let text = item.caption.replace(/\s+/g, " ");
      while (text.length > 4 && font.measure(text) > w) text = `${text.slice(0, -2).trimEnd()}\u2026`;
      s.text(text, x, y + h + 6, font, { r: 194, g: 191, b: 182, a: 255 });
    });
    pages.push(encodePng(s));
  }
  return pages;
}
