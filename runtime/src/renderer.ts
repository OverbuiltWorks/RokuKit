import * as fs from "fs";
import * as path from "path";
import { PNG } from "pngjs";
import { SimScreenState } from "./types";

export interface RgbaColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

// Crisp 5x7 uppercase/lowercase/symbol bitmap glyphs for clean, legible TV UI rendering
const FONT_5X7: Record<string, string[]> = {
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
  "!": ["00100", "00100", "00100", "00100", "00100", "00000", "00100"],
  '"': ["01010", "01010", "00000", "00000", "00000", "00000", "00000"],
  "#": ["01010", "11111", "01010", "01010", "11111", "01010", "00000"],
  "$": ["00100", "01111", "10100", "01110", "00101", "11110", "00100"],
  "%": ["11001", "11010", "00100", "01000", "10110", "00011", "00000"],
  "&": ["01100", "10010", "10100", "01000", "10101", "10010", "01101"],
  "'": ["00100", "00100", "00000", "00000", "00000", "00000", "00000"],
  "(": ["00010", "00100", "01000", "01000", "01000", "00100", "00010"],
  ")": ["01000", "00100", "00010", "00010", "00010", "00100", "01000"],
  "*": ["00100", "10101", "01110", "10101", "00100", "00000", "00000"],
  "+": ["00000", "00100", "00100", "11111", "00100", "00100", "00000"],
  ",": ["00000", "00000", "00000", "00000", "00100", "00100", "01000"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  ".": ["00000", "00000", "00000", "00000", "00000", "01100", "01100"],
  "/": ["00001", "00010", "00100", "01000", "10000", "00000", "00000"],
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  ":": ["00000", "00100", "00100", "00000", "00100", "00100", "00000"],
  ";": ["00000", "00100", "00100", "00000", "00100", "00100", "01000"],
  "<": ["00010", "00100", "01000", "10000", "01000", "00100", "00010"],
  "=": ["00000", "00000", "11111", "00000", "11111", "00000", "00000"],
  ">": ["01000", "00100", "00010", "00001", "00010", "00100", "01000"],
  "?": ["01110", "10001", "00010", "00100", "00100", "00000", "00100"],
  "@": ["01110", "10001", "10111", "10101", "10110", "10000", "01110"],
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  C: ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
  D: ["11100", "10010", "10001", "10001", "10001", "10010", "11100"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  G: ["01110", "10001", "10000", "10111", "10001", "10001", "01111"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  J: ["00111", "00010", "00010", "00010", "10010", "10010", "01100"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  Q: ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  V: ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  W: ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
  X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  Z: ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
  "[": ["01110", "01000", "01000", "01000", "01000", "01000", "01110"],
  "]": ["01110", "00010", "00010", "00010", "00010", "00010", "01110"],
  "_": ["00000", "00000", "00000", "00000", "00000", "00000", "11111"],
  "|": ["00100", "00100", "00100", "00100", "00100", "00100", "00100"],
  a: ["00000", "00000", "01110", "00001", "01111", "10001", "01111"],
  b: ["10000", "10000", "11110", "10001", "10001", "10001", "11110"],
  c: ["00000", "00000", "01110", "10000", "10000", "10001", "01110"],
  d: ["00001", "00001", "01111", "10001", "10001", "10001", "01111"],
  e: ["00000", "00000", "01110", "10001", "11111", "10000", "01110"],
  f: ["00110", "01001", "01000", "11100", "01000", "01000", "01000"],
  g: ["00000", "00000", "01111", "10001", "01111", "00001", "01110"],
  h: ["10000", "10000", "11110", "10001", "10001", "10001", "10001"],
  i: ["00100", "00000", "01100", "00100", "00100", "00100", "01110"],
  j: ["00010", "00000", "00110", "00010", "00010", "10010", "01100"],
  k: ["10000", "10000", "10010", "10100", "11000", "10100", "10010"],
  l: ["01100", "00100", "00100", "00100", "00100", "00100", "01110"],
  m: ["00000", "00000", "11010", "10101", "10101", "10101", "10001"],
  n: ["00000", "00000", "11110", "10001", "10001", "10001", "10001"],
  o: ["00000", "00000", "01110", "10001", "10001", "10001", "01110"],
  p: ["00000", "00000", "11110", "10001", "11110", "10000", "10000"],
  q: ["00000", "00000", "01111", "10001", "01111", "00001", "00001"],
  r: ["00000", "00000", "10110", "11001", "10000", "10000", "10000"],
  s: ["00000", "00000", "01111", "10000", "01110", "00001", "11110"],
  t: ["01000", "01000", "11100", "01000", "01000", "01001", "00110"],
  u: ["00000", "00000", "10001", "10001", "10001", "10011", "01101"],
  v: ["00000", "00000", "10001", "10001", "10001", "01010", "00100"],
  w: ["00000", "00000", "10001", "10001", "10101", "10101", "01010"],
  x: ["00000", "00000", "10001", "01010", "00100", "01010", "10001"],
  y: ["00000", "00000", "10001", "10001", "01111", "00001", "01110"],
  z: ["00000", "00000", "11111", "00010", "00100", "01000", "11111"],
};

export function parseHexColor(hex: string, fallback: RgbaColor = { r: 24, g: 24, b: 22, a: 255 }): RgbaColor {
  const clean = (hex || "").trim().replace(/^0x/i, "").replace(/^#/, "");
  if (clean.length === 8) {
    return {
      r: parseInt(clean.slice(0, 2), 16),
      g: parseInt(clean.slice(2, 4), 16),
      b: parseInt(clean.slice(4, 6), 16),
      a: parseInt(clean.slice(6, 8), 16),
    };
  }
  if (clean.length === 6) {
    return {
      r: parseInt(clean.slice(0, 2), 16),
      g: parseInt(clean.slice(2, 4), 16),
      b: parseInt(clean.slice(4, 6), 16),
      a: 255,
    };
  }
  return fallback;
}

class CanvasBuffer {
  readonly width: number;
  readonly height: number;
  readonly data: Buffer;

  constructor(width: number, height: number, bg: RgbaColor) {
    this.width = width;
    this.height = height;
    this.data = Buffer.alloc(width * height * 4);
    this.fillRect(0, 0, width, height, bg);
  }

  blendPixel(x: number, y: number, c: RgbaColor): void {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    if (ix < 0 || iy < 0 || ix >= this.width || iy >= this.height || c.a <= 0) {
      return;
    }
    const idx = (iy * this.width + ix) * 4;
    if (c.a >= 255) {
      this.data[idx] = c.r;
      this.data[idx + 1] = c.g;
      this.data[idx + 2] = c.b;
      this.data[idx + 3] = 255;
      return;
    }
    const alpha = c.a / 255;
    const inv = 1 - alpha;
    this.data[idx] = Math.round(c.r * alpha + this.data[idx] * inv);
    this.data[idx + 1] = Math.round(c.g * alpha + this.data[idx + 1] * inv);
    this.data[idx + 2] = Math.round(c.b * alpha + this.data[idx + 2] * inv);
    this.data[idx + 3] = 255;
  }

  fillRect(x: number, y: number, w: number, h: number, c: RgbaColor): void {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width, Math.floor(x + w));
    const y1 = Math.min(this.height, Math.floor(y + h));
    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) {
        this.blendPixel(px, py, c);
      }
    }
  }

  fillGradientV(x: number, y: number, w: number, h: number, top: RgbaColor, bottom: RgbaColor): void {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width, Math.floor(x + w));
    const y1 = Math.min(this.height, Math.floor(y + h));
    const span = Math.max(1, y1 - y0 - 1);
    for (let py = y0; py < y1; py++) {
      const t = (py - y0) / span;
      const c: RgbaColor = {
        r: Math.round(top.r + (bottom.r - top.r) * t),
        g: Math.round(top.g + (bottom.g - top.g) * t),
        b: Math.round(top.b + (bottom.b - top.b) * t),
        a: Math.round(top.a + (bottom.a - top.a) * t),
      };
      for (let px = x0; px < x1; px++) {
        this.blendPixel(px, py, c);
      }
    }
  }

  fillRoundedRect(x: number, y: number, w: number, h: number, radius: number, c: RgbaColor): void {
    const r = Math.min(radius, Math.floor(w / 2), Math.floor(h / 2));
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const x1 = Math.floor(x + w);
    const y1 = Math.floor(y + h);
    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) {
        let dx = 0;
        let dy = 0;
        if (px < x0 + r) dx = x0 + r - px;
        else if (px >= x1 - r) dx = px - (x1 - r - 1);
        if (py < y0 + r) dy = y0 + r - py;
        else if (py >= y1 - r) dy = py - (y1 - r - 1);
        if (dx * dx + dy * dy <= r * r) {
          this.blendPixel(px, py, c);
        }
      }
    }
  }

  strokeRoundedRect(x: number, y: number, w: number, h: number, radius: number, thickness: number, c: RgbaColor): void {
    const r = Math.min(radius, Math.floor(w / 2), Math.floor(h / 2));
    const innerR = Math.max(0, r - thickness);
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const x1 = Math.floor(x + w);
    const y1 = Math.floor(y + h);
    for (let py = y0; py < y1; py++) {
      for (let px = x0; px < x1; px++) {
        const inOuterCornerX = px < x0 + r ? x0 + r - px : px >= x1 - r ? px - (x1 - r - 1) : 0;
        const inOuterCornerY = py < y0 + r ? y0 + r - py : py >= y1 - r ? py - (y1 - r - 1) : 0;
        if (inOuterCornerX * inOuterCornerX + inOuterCornerY * inOuterCornerY > r * r) {
          continue;
        }
        const ix0 = x0 + thickness;
        const iy0 = y0 + thickness;
        const ix1 = x1 - thickness;
        const iy1 = y1 - thickness;
        let inside = false;
        if (px >= ix0 && px < ix1 && py >= iy0 && py < iy1) {
          const inInnerX = px < ix0 + innerR ? ix0 + innerR - px : px >= ix1 - innerR ? px - (ix1 - innerR - 1) : 0;
          const inInnerY = py < iy0 + innerR ? iy0 + innerR - py : py >= iy1 - innerR ? py - (iy1 - innerR - 1) : 0;
          if (inInnerX * inInnerX + inInnerY * inInnerY <= innerR * innerR) {
            inside = true;
          }
        }
        if (!inside) {
          this.blendPixel(px, py, c);
        }
      }
    }
  }

  drawText(text: string, x: number, y: number, scale: number, c: RgbaColor, maxWidth?: number): void {
    const s = Math.max(1, Math.round(scale));
    const charStep = 6 * s;
    let cx = Math.floor(x);
    const cy = Math.floor(y);
    for (const ch of text) {
      if (maxWidth !== undefined && cx + 5 * s - x > maxWidth) {
        break;
      }
      const glyph = FONT_5X7[ch] || FONT_5X7[ch.toUpperCase()] || FONT_5X7[" "];
      for (let row = 0; row < glyph.length; row++) {
        const bits = glyph[row];
        for (let col = 0; col < bits.length; col++) {
          if (bits[col] === "1") {
            this.fillRect(cx + col * s, cy + row * s, s, s, c);
          }
        }
      }
      cx += charStep;
    }
  }

  drawWrappedText(
    text: string,
    x: number,
    y: number,
    scale: number,
    c: RgbaColor,
    maxWidth: number,
    maxLines = 4
  ): void {
    const s = Math.max(1, Math.round(scale));
    const charsPerLine = Math.max(8, Math.floor(maxWidth / (6 * s)));
    const words = text.split(/\s+/);
    const lines: string[] = [];
    let current = "";
    for (const w of words) {
      const candidate = current ? `${current} ${w}` : w;
      if (candidate.length <= charsPerLine) {
        current = candidate;
      } else {
        if (current) lines.push(current);
        current = w;
      }
    }
    if (current) lines.push(current);
    const lineHeight = Math.round(10.5 * s);
    for (let i = 0; i < Math.min(lines.length, maxLines); i++) {
      this.drawText(lines[i], x, y + i * lineHeight, s, c, maxWidth);
    }
  }

  toPngBuffer(): Buffer {
    const png = new PNG({ width: this.width, height: this.height });
    this.data.copy(png.data);
    return PNG.sync.write(png);
  }
}

function formatSec(sec: number): string {
  const safe = Math.max(0, Math.floor(sec));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${s < 10 ? "0" : ""}${s}`;
}

export function renderSimulatedFramePng(state: SimScreenState, width = 1280, height = 720): Buffer {
  const sx = width / 1280;
  const sy = height / 720;
  const k = Math.min(sx, sy);

  const bg = parseHexColor("#0E0E0D");
  const surface = parseHexColor("#161614");
  const card = parseHexColor("#1B1B18");
  const cardActive = parseHexColor("#24201B");
  const border = parseHexColor("#2D2C28");
  const accent = parseHexColor("#E86F3A");
  const accentSoft = { r: 232, g: 111, b: 58, a: 44 };
  const textPrimary = parseHexColor("#F5F4F0");
  const textSecondary = parseHexColor("#C2BFB6");
  const textMuted = parseHexColor("#8E8B82");
  const emerald = parseHexColor("#34C77B");

  const canvas = new CanvasBuffer(width, height, bg);

  // Subtle top radial glow bar + obsidian surface gradient
  canvas.fillGradientV(0, 0, width, height, parseHexColor("#131311"), parseHexColor("#0B0B0A"));

  // Top Header Bar
  const headerH = Math.round(78 * sy);
  canvas.fillRect(0, 0, width, headerH, surface);
  canvas.fillRect(0, headerH - Math.max(2, Math.round(2 * sy)), width, Math.max(2, Math.round(2 * sy)), accent);

  // Brand mark pill in header
  const padX = Math.round(56 * sx);
  canvas.fillRoundedRect(padX, Math.round(21 * sy), Math.round(36 * k), Math.round(36 * k), Math.round(8 * k), accent);
  canvas.drawText("R", padX + Math.round(11 * k), Math.round(29 * sy), Math.round(3 * k), bg);

  // Channel Title
  canvas.drawText(
    state.channelTitle || "Roku Channel",
    padX + Math.round(50 * k),
    Math.round(27 * sy),
    Math.round(3 * k),
    textPrimary,
    Math.round(620 * sx)
  );

  // Live view & status pill on right of header
  const statusText = state.statusBanner || "Ready";
  const pillW = Math.min(Math.round(430 * sx), Math.max(Math.round(210 * sx), (statusText.length * 12 + 36) * k));
  const pillX = width - padX - pillW;
  canvas.fillRoundedRect(pillX, Math.round(22 * sy), pillW, Math.round(34 * sy), Math.round(8 * k), accentSoft);
  canvas.strokeRoundedRect(pillX, Math.round(22 * sy), pillW, Math.round(34 * sy), Math.round(8 * k), Math.max(1, Math.round(1.5 * k)), accent);
  canvas.drawText(statusText, pillX + Math.round(16 * k), Math.round(32 * sy), Math.round(2 * k), accent, pillW - Math.round(28 * k));

  const selected = state.items[state.selectedIndex] || {
    id: "item-0",
    title: state.channelTitle || "Main Scene",
    category: "Channel",
    mediaType: "movie",
    durationSec: 180,
    summary: "Interactive Roku SceneGraph channel preview.",
  };

  if (state.activeView === "player") {
    // Full-screen simulated Roku Video Player screen
    const frameX = padX;
    const frameY = headerH + Math.round(34 * sy);
    const frameW = width - padX * 2;
    const frameH = height - headerH - Math.round(120 * sy);

    canvas.fillRoundedRect(frameX, frameY, frameW, frameH, Math.round(14 * k), parseHexColor("#101114"));
    canvas.fillGradientV(frameX + 4, frameY + 4, frameW - 8, frameH - 8, parseHexColor("#1C1A17"), parseHexColor("#0E0E0D"));
    canvas.strokeRoundedRect(frameX, frameY, frameW, frameH, Math.round(14 * k), Math.max(2, Math.round(2 * k)), accent);

    // Center transport badge
    const badgeW = Math.round(190 * k);
    const badgeH = Math.round(64 * k);
    const badgeX = frameX + Math.round((frameW - badgeW) / 2);
    const badgeY = frameY + Math.round(frameH * 0.34);
    canvas.fillRoundedRect(badgeX, badgeY, badgeW, badgeH, Math.round(12 * k), state.isPlaying ? accent : card);
    canvas.strokeRoundedRect(badgeX, badgeY, badgeW, badgeH, Math.round(12 * k), 2, accent);
    canvas.drawText(
      state.isPlaying ? "PLAYING" : "PAUSED",
      badgeX + Math.round(44 * k),
      badgeY + Math.round(22 * k),
      Math.round(3 * k),
      state.isPlaying ? bg : accent
    );

    // Title & metadata inside player
    canvas.drawText(selected.title, frameX + Math.round(40 * sx), frameY + Math.round(36 * sy), Math.round(3 * k), textPrimary);
    canvas.drawText(
      `${selected.category.toUpperCase()}  |  ${selected.mediaType.toUpperCase()}  |  ${formatSec(selected.durationSec)}`,
      frameX + Math.round(40 * sx),
      frameY + Math.round(74 * sy),
      Math.round(2 * k),
      textSecondary
    );

    // Scrubber bar
    const barX = frameX + Math.round(40 * sx);
    const barY = frameY + frameH - Math.round(74 * sy);
    const barW = frameW - Math.round(80 * sx);
    const barH = Math.round(10 * sy);
    canvas.fillRoundedRect(barX, barY, barW, barH, Math.round(5 * k), border);
    canvas.fillRoundedRect(barX, barY, Math.round(barW * (state.isPlaying ? 0.38 : 0.24)), barH, Math.round(5 * k), accent);
    canvas.drawText(state.isPlaying ? "01:12" : "00:44", barX, barY + Math.round(20 * sy), Math.round(2 * k), textSecondary);
    canvas.drawText(formatSec(selected.durationSec), barX + barW - Math.round(72 * sx), barY + Math.round(20 * sy), Math.round(2 * k), textSecondary);
  } else {
    // Two-column SceneGraph Home / Detail Layout
    const bodyY = headerH + Math.round(32 * sy);
    const bodyH = height - headerH - Math.round(112 * sy);
    const leftW = Math.round(396 * sx);
    const gap = Math.round(28 * sx);
    const rightX = padX + leftW + gap;
    const rightW = width - rightX - padX;

    // Left Rail Card (Catalog Menu)
    canvas.fillRoundedRect(padX, bodyY, leftW, bodyH, Math.round(12 * k), surface);
    canvas.strokeRoundedRect(padX, bodyY, leftW, bodyH, Math.round(12 * k), 1, border);
    canvas.drawText("CHANNELS & DEMOS", padX + Math.round(22 * sx), bodyY + Math.round(22 * sy), Math.round(2 * k), textMuted);

    const rowStartY = bodyY + Math.round(62 * sy);
    const rowH = Math.round(88 * sy);
    const rowGap = Math.round(14 * sy);

    state.items.slice(0, 5).forEach((item, idx) => {
      const ry = rowStartY + idx * (rowH + rowGap);
      const isFocused = idx === state.selectedIndex;
      const rx = padX + Math.round(18 * sx);
      const rw = leftW - Math.round(36 * sx);

      canvas.fillRoundedRect(rx, ry, rw, rowH, Math.round(10 * k), isFocused ? cardActive : card);
      if (isFocused) {
        canvas.strokeRoundedRect(rx, ry, rw, rowH, Math.round(10 * k), Math.max(2, Math.round(2.5 * k)), accent);
        canvas.fillRect(rx + 2, ry + Math.round(16 * sy), Math.max(4, Math.round(5 * sx)), rowH - Math.round(32 * sy), accent);
      } else {
        canvas.strokeRoundedRect(rx, ry, rw, rowH, Math.round(10 * k), 1, border);
      }

      canvas.drawText(
        item.category.toUpperCase(),
        rx + Math.round(20 * sx),
        ry + Math.round(16 * sy),
        Math.round(1.6 * k),
        isFocused ? accent : textMuted
      );
      canvas.drawText(
        item.title,
        rx + Math.round(20 * sx),
        ry + Math.round(38 * sy),
        Math.round(2 * k),
        isFocused ? textPrimary : textSecondary,
        rw - Math.round(32 * sx)
      );
      canvas.drawText(
        `${formatSec(item.durationSec)}  |  ${item.mediaType}`,
        rx + Math.round(20 * sx),
        ry + Math.round(62 * sy),
        Math.round(1.5 * k),
        textMuted,
        rw - Math.round(32 * sx)
      );
    });

    // Right Hero / Detail Card
    canvas.fillRoundedRect(rightX, bodyY, rightW, bodyH, Math.round(12 * k), surface);
    canvas.strokeRoundedRect(
      rightX,
      bodyY,
      rightW,
      bodyH,
      Math.round(12 * k),
      state.activeView === "detail" ? Math.max(2, Math.round(2.5 * k)) : 1,
      state.activeView === "detail" ? accent : border
    );

    // Hero preview banner area inside right card
    const heroX = rightX + Math.round(26 * sx);
    const heroY = bodyY + Math.round(26 * sy);
    const heroW = rightW - Math.round(52 * sx);
    const heroH = Math.round(206 * sy);
    canvas.fillGradientV(heroX, heroY, heroW, heroH, parseHexColor("#261D17"), parseHexColor("#171614"));
    canvas.strokeRoundedRect(heroX, heroY, heroW, heroH, Math.round(10 * k), 1, border);

    // Category badge inside hero
    canvas.fillRoundedRect(heroX + Math.round(24 * sx), heroY + Math.round(24 * sy), Math.round(148 * sx), Math.round(30 * sy), Math.round(6 * k), accent);
    canvas.drawText(selected.category.toUpperCase(), heroX + Math.round(38 * sx), heroY + Math.round(32 * sy), Math.round(2 * k), bg);

    // View mode badge
    const modeLabel = state.activeView === "detail" ? "DETAIL FOCUS" : "HOME PREVIEW";
    canvas.fillRoundedRect(heroX + heroW - Math.round(186 * sx), heroY + Math.round(24 * sy), Math.round(162 * sx), Math.round(30 * sy), Math.round(6 * k), card);
    canvas.drawText(modeLabel, heroX + heroW - Math.round(172 * sx), heroY + Math.round(32 * sy), Math.round(1.8 * k), emerald);

    // Hero title & ID
    canvas.drawText(selected.title, heroX + Math.round(24 * sx), heroY + Math.round(80 * sy), Math.round(4 * k), textPrimary, heroW - Math.round(48 * sx));
    canvas.drawText(
      `ID: ${selected.id}  |  Type: ${selected.mediaType}  |  Duration: ${formatSec(selected.durationSec)}`,
      heroX + Math.round(24 * sx),
      heroY + Math.round(142 * sy),
      Math.round(2 * k),
      textSecondary,
      heroW - Math.round(48 * sx)
    );

    // Summary & Action Buttons below hero
    const infoY = heroY + heroH + Math.round(28 * sy);
    canvas.drawWrappedText(selected.summary, heroX, infoY, Math.round(2 * k), textSecondary, heroW, 4);

    // Action CTA buttons
    const btnY = bodyY + bodyH - Math.round(84 * sy);
    const primaryLabel = state.activeView === "detail" ? "PLAY NOW (OK)" : "OPEN DETAILS (OK)";
    const btnScale = Math.max(1, Math.round(2 * k));
    const btnW = Math.max(Math.round(224 * sx), primaryLabel.length * 6 * btnScale + Math.round(44 * sx));
    const btnH = Math.round(48 * sy);
    canvas.fillRoundedRect(heroX, btnY, btnW, btnH, Math.round(8 * k), state.activeView === "detail" ? accent : cardActive);
    canvas.strokeRoundedRect(heroX, btnY, btnW, btnH, Math.round(8 * k), 2, accent);
    canvas.drawText(
      primaryLabel,
      heroX + Math.round(22 * sx),
      btnY + Math.round(17 * sy),
      btnScale,
      state.activeView === "detail" ? bg : accent
    );

    const optLabel = "OPTIONS (*)";
    const optX = heroX + btnW + Math.round(18 * sx);
    const optW = Math.max(Math.round(176 * sx), optLabel.length * 6 * btnScale + Math.round(44 * sx));
    canvas.fillRoundedRect(optX, btnY, optW, btnH, Math.round(8 * k), card);
    canvas.strokeRoundedRect(optX, btnY, optW, btnH, Math.round(8 * k), 1, border);
    canvas.drawText(
      optLabel,
      optX + Math.round(22 * sx),
      btnY + Math.round(17 * sy),
      btnScale,
      textSecondary
    );
  }

  // Optional Options Drawer Overlay
  if (state.showOptions) {
    const ow = Math.round(360 * sx);
    const oh = Math.round(210 * sy);
    const ox = width - padX - ow;
    const oy = headerH + Math.round(24 * sy);
    canvas.fillRoundedRect(ox, oy, ow, oh, Math.round(12 * k), parseHexColor("#1C1B18"));
    canvas.strokeRoundedRect(ox, oy, ow, oh, Math.round(12 * k), 2, accent);
    canvas.drawText("CHANNEL OPTIONS (*)", ox + Math.round(22 * sx), oy + Math.round(24 * sy), Math.round(2 * k), accent);
    canvas.drawText("- Captions: Auto", ox + Math.round(22 * sx), oy + Math.round(70 * sy), Math.round(2 * k), textPrimary);
    canvas.drawText("- Video Quality: 1080p FHD", ox + Math.round(22 * sx), oy + Math.round(108 * sy), Math.round(2 * k), textPrimary);
    canvas.drawText("- Press Back to close", ox + Math.round(22 * sx), oy + Math.round(154 * sy), Math.round(1.8 * k), textMuted);
  }

  // Optional Info Overlay
  if (state.showInfo) {
    const iw = Math.round(420 * sx);
    const ih = Math.round(150 * sy);
    const ix = padX;
    const iy = height - Math.round(220 * sy);
    canvas.fillRoundedRect(ix, iy, iw, ih, Math.round(12 * k), parseHexColor("#1C1B18"));
    canvas.strokeRoundedRect(ix, iy, iw, ih, Math.round(12 * k), 2, emerald);
    canvas.drawText("CHANNEL INFO", ix + Math.round(22 * sx), iy + Math.round(22 * sy), Math.round(2 * k), emerald);
    canvas.drawText(`Active View: ${state.activeView}`, ix + Math.round(22 * sx), iy + Math.round(62 * sy), Math.round(2 * k), textPrimary);
    canvas.drawText(`Last Key: ${state.lastKey}`, ix + Math.round(22 * sx), iy + Math.round(98 * sy), Math.round(2 * k), textSecondary);
  }

  // Bottom Footer Remote Hint Bar
  const footY = height - Math.round(52 * sy);
  const footScale = Math.max(1, Math.round(2 * k));
  canvas.fillRect(0, footY, width, Math.round(52 * sy), surface);
  canvas.drawText(
    "D-Pad: Browse  |  OK: Open/Play  |  Back  |  *: Options  |  Info",
    padX,
    footY + Math.round(19 * sy),
    footScale,
    textMuted,
    Math.round(820 * sx)
  );
  const rightMeta = `${width}x${height} | Key: ${state.lastKey}`;
  const rightMetaW = rightMeta.length * 6 * footScale;
  canvas.drawText(
    rightMeta,
    width - padX - rightMetaW,
    footY + Math.round(19 * sy),
    footScale,
    textSecondary
  );

  return canvas.toPngBuffer();
}

export function generateSampleImagePng(width: number, height: number, title: string, subtitle: string): Buffer {
  const bg = parseHexColor("#0E0E0D");
  const accent = parseHexColor("#E86F3A");
  const surface = parseHexColor("#181816");
  const border = parseHexColor("#2E2D29");
  const textPrimary = parseHexColor("#F5F4F0");
  const textSecondary = parseHexColor("#B5B2A8");

  const canvas = new CanvasBuffer(width, height, bg);
  canvas.fillGradientV(0, 0, width, height, parseHexColor("#171513"), parseHexColor("#0C0C0B"));

  const margin = Math.max(12, Math.round(Math.min(width, height) * 0.08));
  canvas.fillRoundedRect(margin, margin, width - margin * 2, height - margin * 2, Math.max(8, Math.round(margin * 0.4)), surface);
  canvas.strokeRoundedRect(margin, margin, width - margin * 2, height - margin * 2, Math.max(8, Math.round(margin * 0.4)), Math.max(2, Math.round(width / 320)), accent);

  const scale = Math.max(2, Math.round(width / 240));
  canvas.drawText(title, margin + Math.round(width * 0.06), Math.round(height * 0.36), scale, textPrimary, width - margin * 3);
  canvas.drawText(subtitle, margin + Math.round(width * 0.06), Math.round(height * 0.56), Math.max(1, Math.round(scale * 0.6)), accent, width - margin * 3);
  canvas.drawText(`${width}x${height}`, margin + Math.round(width * 0.06), Math.round(height * 0.72), Math.max(1, Math.round(scale * 0.5)), textSecondary);

  // Subtle decorative border bar
  canvas.fillRect(margin + 2, margin + 2, width - margin * 2 - 4, Math.max(4, Math.round(height * 0.015)), accent);
  canvas.fillRect(margin + 2, height - margin - Math.max(3, Math.round(height * 0.01)), width - margin * 2 - 4, Math.max(3, Math.round(height * 0.01)), border);

  return canvas.toPngBuffer();
}

export function ensureSampleChannelAssets(imagesDir: string): void {
  fs.mkdirSync(imagesDir, { recursive: true });
  const specs = [
    { file: "channel-poster_fhd.png", w: 540, h: 405, title: "ROKUKIT", sub: "FHD CHANNEL" },
    { file: "channel-poster_hd.png", w: 290, h: 218, title: "ROKUKIT", sub: "HD CHANNEL" },
    { file: "splash-screen_fhd.png", w: 1920, h: 1080, title: "ROKUKIT DEMO CHANNEL", sub: "OVERBUILT WORKS - FHD 1080P" },
    { file: "splash-screen_hd.png", w: 1280, h: 720, title: "ROKUKIT DEMO CHANNEL", sub: "OVERBUILT WORKS - HD 720P" },
  ];
  for (const s of specs) {
    const target = path.join(imagesDir, s.file);
    fs.writeFileSync(target, generateSampleImagePng(s.w, s.h, s.title, s.sub));
  }
}
