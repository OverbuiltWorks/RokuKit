/* eslint-disable @typescript-eslint/no-explicit-any */
import { PNG } from "pngjs";
import { ByteArray, fn, invalid, isInvalid, Native, readChannelFile, str, toJs } from "./brsNative";
import { SizedFont, systemFont, TrueTypeFont } from "./font";
import { MessagePortObject, World } from "./liveWorld";
import { fromRokuColor, IDENTITY, Matrix, multiply, Rect, rotate, scale, Surface, translate } from "./raster";

/** roScreen, roBitmap, roRegion and fonts: the 2D interface games use, drawn by the compositor in raster.ts. */

export interface SeenText {
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Did not fit its box and was cut. */
  cut?: boolean;
}

export const MAX_IMAGE_SIDE = 2048;

/** Reads a PNG of the channel. The size is checked before unpacking, so a tiny file cannot fill the memory. */
export function decodePng(data: Uint8Array): Surface {
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (b.length < 33 || b.readUInt32BE(0) !== 0x89504e47 || b.toString("latin1", 12, 16) !== "IHDR") throw new Error("not a PNG image");
  const w = b.readUInt32BE(16);
  const h = b.readUInt32BE(20);
  if (w < 1 || h < 1 || w > MAX_IMAGE_SIDE || h > MAX_IMAGE_SIDE) throw new Error(`${w}x${h} is larger than the ${MAX_IMAGE_SIDE}x${MAX_IMAGE_SIDE} a Roku texture may have`);
  const png = PNG.sync.read(b);
  return new Surface(w, h, new Uint8Array(png.data));
}

export function encodePng(s: Surface): Buffer {
  const png = new PNG({ width: s.width, height: s.height });
  png.data = Buffer.from(s.data.buffer, s.data.byteOffset, s.data.byteLength);
  return PNG.sync.write(png);
}

export class Images {
  private readonly loaded = new Map<string, Surface | null>();
  constructor(private readonly world: World) {}
  /** From pkg:/ or tmp:/. Null, with a warning, when it cannot be shown. */
  get(uri: string): Surface | null {
    const key = uri.toLowerCase();
    if (/^pkg:/i.test(uri) && this.loaded.has(key)) return this.loaded.get(key) ?? null;
    let s: Surface | null = null;
    const data = readChannelFile(this.world.interpreter, uri);
    if (!data) this.world.warn(`image not found: ${uri}`);
    else {
      try {
        s = decodePng(data);
      } catch (err) {
        this.world.warn(`cannot show ${uri}: ${(err as Error).message}${/\.jpe?g$/i.test(uri) ? " (the simulator reads PNG only)" : ""}`);
      }
    }
    if (/^pkg:/i.test(uri)) this.loaded.set(key, s);
    return s;
  }
}

export class Fonts {
  private readonly faces = new Map<string, TrueTypeFont>();
  private readonly byUri = new Map<string, TrueTypeFont | null>();
  constructor(private readonly world: World) {}
  load(uri: string): TrueTypeFont | null {
    const key = uri.toLowerCase();
    if (!this.byUri.has(key)) {
      let face: TrueTypeFont | null = null;
      const data = readChannelFile(this.world.interpreter, uri);
      if (!data) this.world.warn(`font not found: ${uri}`);
      else {
        try {
          face = new TrueTypeFont(Buffer.from(data));
        } catch (err) {
          this.world.warn(`cannot use ${uri}: ${(err as Error).message}`);
        }
      }
      this.byUri.set(key, face);
    }
    return this.byUri.get(key) ?? null;
  }
  register(uri: string): boolean {
    const face = this.load(uri);
    if (face) this.faces.set(`${face.family.toLowerCase()}|${face.bold}|${face.italic}`, face);
    return !!face;
  }
  families(): string[] {
    return [...new Set([...this.faces.values()].map((f) => f.family))];
  }
  find(family: string, size: number, bold: boolean, italic: boolean): SizedFont {
    const f = family.toLowerCase();
    const face = this.faces.get(`${f}|${bold}|${italic}`) ?? this.faces.get(`${f}|${!bold}|${italic}`) ?? this.faces.get(`${f}|${bold}|false`) ?? this.faces.get(`${f}|${!bold}|false`);
    if (!face) this.world.warn(`font family is not registered: ${family}`);
    return face ? new SizedFont(face, size) : systemFont(size, bold);
  }
}

class FontObject extends Native {
  constructor(readonly font: SizedFont) {
    super("roFont");
    this.define("ifFont", [
      fn("GetOneLineHeight", "", () => font.lineHeight),
      fn("GetOneLineWidth", "si", (_, text, max) => Math.min(max, Math.ceil(font.measure(text)))),
      fn("GetAscent", "", () => font.ascent),
      fn("GetDescent", "", () => font.descent),
      fn("GetMaxAdvance", "", () => Math.ceil(font.size * 1.2)),
    ]);
  }
}

class FontRegistry extends Native {
  constructor(fonts: Fonts) {
    super("roFontRegistry");
    this.define("ifFontRegistry", [
      fn("Register", "s", (_, uri) => fonts.register(uri)),
      fn("GetFamilies", "", () => fonts.families()),
      fn("GetFont", "sibb", (_, family, size, bold, italic) => new FontObject(fonts.find(family, size, bold, italic))),
      fn("GetDefaultFont", "?ibb", (_, size, bold) => new FontObject(systemFont(size ?? 24, bold ?? false))),
      fn("GetDefaultFontSize", "", () => 24),
    ]);
  }
}

/** Where drawing goes: a bitmap or a part of one. */
interface Target {
  surface: Surface;
  clip: Rect;
  texts: SeenText[];
}

function defineDraw2D(self: Native & { alpha: boolean }, target: () => Target): void {
  const source = (it: any, o: any): { surface: Surface; from: Rect; px: number; py: number; smooth: boolean; texts: SeenText[] } | null => {
    if (o instanceof Region) return { surface: o.bitmap.surface, from: o.rect, px: o.px, py: o.py, smooth: o.scaleMode !== 0, texts: o.bitmap.texts };
    if (o instanceof Bitmap) return { surface: o.surface, from: { x: 0, y: 0, w: o.surface.width, h: o.surface.height }, px: 0, py: 0, smooth: true, texts: o.texts };
    it.stderr.write("BRIGHTSCRIPT: ERROR: ifDraw2D: source must be an roBitmap or roRegion\n");
    return null;
  };
  const draw = (it: any, x: number, y: number, m: Matrix, o: any, rgba?: number): boolean => {
    const s = source(it, o);
    if (!s) return false;
    const t = target();
    const at = multiply(translate(t.clip.x + x, t.clip.y + y), multiply(m, translate(s.px, s.py)));
    const tint = rgba === undefined ? undefined : fromRokuColor(rgba);
    t.surface.blit(s.surface, at, { from: s.from, tint, blend: self.alpha, smooth: s.smooth, clip: t.clip });
    if (at[1] === 0 && at[2] === 0) for (const w of s.texts) t.texts.push({ ...w, x: at[4] + (w.x - s.from.x) * at[0], y: at[5] + (w.y - s.from.y) * at[3], w: w.w * at[0], h: w.h * at[3] });
    return true;
  };
  self.define("ifDraw2D", [
    fn("Clear", "i", (_, c) => {
      const t = target();
      if (t.clip.w === t.surface.width && t.clip.h === t.surface.height) t.surface.clear(fromRokuColor(c));
      else t.surface.fillRect(t.clip.x, t.clip.y, t.clip.w, t.clip.h, fromRokuColor(c), { blend: false });
      t.texts.length = 0;
      return true;
    }),
    fn("GetWidth", "", () => target().clip.w),
    fn("GetHeight", "", () => target().clip.h),
    fn("SetAlphaEnable", "b", (_, on) => void (self.alpha = on)),
    fn("GetAlphaEnable", "", () => self.alpha),
    fn("DrawRect", "iiiii", (_, x, y, w, h, c) => {
      const t = target();
      t.surface.fillRect(t.clip.x + x, t.clip.y + y, w, h, fromRokuColor(c), { blend: self.alpha, clip: t.clip });
      return true;
    }),
    fn("DrawPoint", "iifi", (_, x, y, size, c) => {
      const t = target();
      t.surface.fillRect(t.clip.x + x - size / 2, t.clip.y + y - size / 2, size, size, fromRokuColor(c), { blend: self.alpha, clip: t.clip });
      return true;
    }),
    fn("DrawLine", "iiiii", (_, x0, y0, x1, y1, c) => {
      const t = target();
      t.surface.line(t.clip.x + x0, t.clip.y + y0, t.clip.x + x1, t.clip.y + y1, fromRokuColor(c), t.clip);
      return true;
    }),
    fn("DrawObject", "iio?i", (it, x, y, o, c) => draw(it, x, y, IDENTITY, o, c)),
    fn("DrawScaledObject", "iiffo?i", (it, x, y, sx, sy, o, c) => draw(it, x, y, scale(sx, sy), o, c)),
    fn("DrawRotatedObject", "iifo?i", (it, x, y, theta, o, c) => draw(it, x, y, rotate((theta * Math.PI) / 180), o, c)),
    fn("DrawTransformedObject", "iifffo?i", (it, x, y, theta, sx, sy, o, c) => draw(it, x, y, multiply(rotate((theta * Math.PI) / 180), scale(sx, sy)), o, c)),
    fn("DrawText", "siiio", (_, text, x, y, c, font) => {
      if (!(font instanceof FontObject)) return false;
      const t = target();
      const w = t.surface.text(text, t.clip.x + x, t.clip.y + y, font.font, fromRokuColor(c), t.clip);
      if (text.trim()) t.texts.push({ text, x: t.clip.x + x, y: t.clip.y + y, w, h: font.font.ascent + font.font.descent });
      return true;
    }),
    fn("Finish", "", () => undefined),
    fn("GetPng", "iiii", (_, x, y, w, h) => {
      const t = target();
      try {
        const part = new Surface(w, h);
        part.blit(t.surface, translate(0, 0), { from: { x: t.clip.x + x, y: t.clip.y + y, w, h }, blend: false });
        return new ByteArray(new Uint8Array(encodePng(part)));
      } catch {
        return invalid;
      }
    }),
    fn("GetByteArray", "iiii", (_, x, y, w, h) => {
      const t = target();
      const part = new Surface(w, h);
      part.blit(t.surface, translate(0, 0), { from: { x: t.clip.x + x, y: t.clip.y + y, w, h }, blend: false });
      return new ByteArray(part.data);
    }),
  ]);
}

class Bitmap extends Native {
  alpha: boolean;
  readonly texts: SeenText[] = [];
  constructor(readonly surface: Surface, alpha: boolean, name = "") {
    super("roBitmap");
    this.alpha = alpha;
    defineDraw2D(this, () => ({ surface, clip: { x: 0, y: 0, w: surface.width, h: surface.height }, texts: this.texts }));
    this.define("ifBitmap", [fn("GetName", "", () => str(name))]);
  }
}

class Region extends Native {
  alpha = true;
  px = 0;
  py = 0;
  scaleMode = 0;
  private wrap = false;
  private time = 0;
  rect: Rect;
  constructor(readonly bitmap: Bitmap, x: number, y: number, w: number, h: number) {
    super("roRegion");
    this.rect = { x, y, w, h };
    defineDraw2D(this, () => ({ surface: bitmap.surface, clip: this.rect, texts: bitmap.texts }));
    const fits = (r: Rect) => r.x >= 0 && r.y >= 0 && r.x + r.w <= bitmap.surface.width && r.y + r.h <= bitmap.surface.height;
    this.define("ifRegion", [
      fn("GetBitmap", "", () => bitmap),
      fn("GetX", "", () => this.rect.x),
      fn("GetY", "", () => this.rect.y),
      fn("Offset", "iiii", (_, dx, dy, dw, dh) => {
        const r = { x: this.rect.x + dx, y: this.rect.y + dy, w: this.rect.w + dw, h: this.rect.h + dh };
        if (this.wrap) {
          r.x = ((r.x % bitmap.surface.width) + bitmap.surface.width) % bitmap.surface.width;
          r.y = ((r.y % bitmap.surface.height) + bitmap.surface.height) % bitmap.surface.height;
        }
        if (fits(r)) this.rect = r;
      }),
      fn("Set", "o", (_, other) => void (other instanceof Region && (this.rect = { ...other.rect }))),
      fn("Copy", "", () => {
        const c = new Region(bitmap, this.rect.x, this.rect.y, this.rect.w, this.rect.h);
        [c.px, c.py, c.scaleMode] = [this.px, this.py, this.scaleMode];
        return c;
      }),
      fn("SetWrap", "b", (_, on) => void (this.wrap = on)),
      fn("GetWrap", "", () => this.wrap),
      fn("SetTime", "i", (_, t) => void (this.time = t)),
      fn("GetTime", "", () => this.time),
      fn("SetPretranslation", "ii", (_, dx, dy) => void ([this.px, this.py] = [dx, dy])),
      fn("GetPretranslationX", "", () => this.px),
      fn("GetPretranslationY", "", () => this.py),
      fn("SetScaleMode", "i", (_, m) => void (this.scaleMode = m)),
      fn("GetScaleMode", "", () => this.scaleMode),
    ]);
  }
}

class ScreenKeyEvent extends Native {
  constructor(key: number, pressed: boolean) {
    super("roUniversalControlEvent");
    this.define("ifUniversalControlEvent", [
      fn("GetInt", "", () => (pressed ? key : key + 100)),
      fn("GetKey", "", () => key),
      fn("IsPress", "", () => pressed),
      fn("GetRemoteID", "", () => "simulator"),
    ]);
  }
}

/** Codes of roUniversalControlEvent. */
export const SCREEN_KEYS: Record<string, number> = { back: 0, up: 2, down: 3, left: 4, right: 5, ok: 6, select: 6, replay: 7, rewind: 8, fastforward: 9, options: 10, info: 10, play: 13 };

export class Screen extends Native {
  alpha = false;
  port: MessagePortObject | null = null;
  frames = 0;
  /** What the viewer sees; `back` is what is being drawn. */
  front: Surface;
  frontTexts: SeenText[] = [];
  private back: Surface;
  private readonly backTexts: SeenText[] = [];
  constructor(world: World, readonly double: boolean, w: number, h: number) {
    super("roScreen");
    this.back = new Surface(w, h);
    this.back.clear({ r: 0, g: 0, b: 0, a: 255 });
    this.front = this.back;
    if (double) {
      this.front = new Surface(w, h);
      this.front.clear({ r: 0, g: 0, b: 0, a: 255 });
    } else this.frontTexts = this.backTexts;
    defineDraw2D(this, () => ({ surface: this.back, clip: { x: 0, y: 0, w, h }, texts: this.backTexts }));
    this.define("ifScreen", [
      fn("SwapBuffers", "", () => {
        this.frames++;
        if (double) {
          // The old front buffer comes back with an older picture in it, as on a device: draw everything again each frame.
          [this.front, this.back] = [this.back, this.front];
          this.frontTexts = this.backTexts.splice(0);
        }
        world.frame();
      }),
      fn("GetGraphicsFeatures", "", () => ({ full_rotation: true, gfx_astc_supported: false })),
    ]);
    this.define("ifSetMessagePort", [fn("SetMessagePort", "d", (_, p) => void (this.port = p instanceof MessagePortObject ? p : null))]);
    this.define("ifGetMessagePort", [fn("GetMessagePort", "", () => this.port ?? invalid)]);
  }
  key(name: string, pressed: boolean): void {
    const code = SCREEN_KEYS[name];
    if (code !== undefined) this.port?.push(new ScreenKeyEvent(code, pressed));
  }
}

const opt = (o: any, key: string): any => (o && typeof o.get === "function" ? toJs(o.get(str(key))) : null);

/** Constructors for CreateObject. */
export function drawObjects(world: World, images: Images, fonts: Fonts, onScreen: (s: Screen) => void): Array<[string, (...a: any[]) => any]> {
  return [
    ["roFontRegistry", () => new FontRegistry(fonts)],
    [
      "roBitmap",
      (_, arg) => {
        const v = toJs(arg);
        try {
          if (typeof v === "string") {
            const s = images.get(v);
            return s ? new Bitmap(s.freeze(), false) : invalid;
          }
          if (arg instanceof ByteArray) return new Bitmap(decodePng(arg.bytes), false);
          const [w, h] = [opt(arg, "width"), opt(arg, "height")];
          if (typeof w !== "number" || typeof h !== "number" || w > MAX_IMAGE_SIDE || h > MAX_IMAGE_SIDE) throw new Error(`roBitmap of ${w}x${h} is not possible (${MAX_IMAGE_SIDE} at most)`);
          return new Bitmap(new Surface(Math.trunc(w), Math.trunc(h)), opt(arg, "alphaenable") === true, String(opt(arg, "name") ?? ""));
        } catch (err) {
          world.warn((err as Error).message);
          return invalid;
        }
      },
    ],
    [
      "roRegion",
      (_, bitmap, ...n) => {
        const [x, y, w, h] = n.map((v: any) => Math.trunc(Number(toJs(v))));
        if (!(bitmap instanceof Bitmap)) return invalid;
        if (!(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= bitmap.surface.width && y + h <= bitmap.surface.height)) {
          world.warn(`roRegion ${x},${y} ${w}x${h} lies outside its ${bitmap.surface.width}x${bitmap.surface.height} bitmap`);
          return invalid;
        }
        return new Region(bitmap, x, y, w, h);
      },
    ],
    [
      "roScreen",
      (_, double, w, h) => {
        const [sw, sh] = [isInvalid(w) ? 1280 : Number(toJs(w)), isInvalid(h) ? 720 : Number(toJs(h))];
        if (!["1280x720", "854x480", "940x480"].includes(`${sw}x${sh}`)) world.warn(`roScreen of ${sw}x${sh}: Roku documents 1280x720, 854x480 and 940x480 only`);
        const s = new Screen(world, toJs(double) === true, sw, sh);
        onScreen(s);
        return s;
      },
    ],
  ];
}
