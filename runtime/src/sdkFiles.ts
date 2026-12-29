import * as fs from "fs";
import * as path from "path";
import { encodePng } from "./liveDraw";
import { Surface } from "./raster";
import { assertNoSymlinksOrEscapes, assertSafeOutputPath } from "./security";

/** The parts of sdk/ a channel can take, and where they go. */
export const SDK_PARTS: Record<string, Array<[from: string, to: string]>> = {
  net: [["rokukit-net.bs", "source/rokukit-net.bs"]],
  qr: [["rokukit-qr.bs", "source/rokukit-qr.bs"], ["RkQr.xml", "components/RkQr.xml"], ["RkQr.bs", "components/RkQr.bs"]],
  images: [["images/rk-card.9.png", "images/rk-card.9.png"], ["images/rk-ring.9.png", "images/rk-ring.9.png"], ["images/rk-disc.png", "images/rk-disc.png"], ["images/rk-tail.png", "images/rk-tail.png"]],
  cast: [
    ["rokukit-net.bs", "source/rokukit-net.bs"], ["RokuCastPlayer.xml", "components/RokuCastPlayer.xml"], ["RokuCastPlayer.bs", "components/RokuCastPlayer.bs"],
    ["RokuCastTask.xml", "components/RokuCastTask.xml"], ["RokuCastTask.bs", "components/RokuCastTask.bs"],
  ],
};

export function sdkDir(): string {
  const dir = path.join(__dirname, "..", "..", "sdk");
  if (!fs.existsSync(dir)) throw new Error("The sdk folder is missing beside runtime/");
  return dir;
}

export interface SdkCopy {
  file: string;
  state: "new" | "updated" | "same" | "missing";
}
/** Copies SDK parts into a channel. Files of the same name are replaced: they belong to RokuKit. */
export function installSdk(projectDirInput: string, parts: string[] = ["net", "qr", "images"], write = true): SdkCopy[] {
  const projectDir = path.resolve(projectDirInput);
  assertNoSymlinksOrEscapes(projectDir);
  if (!fs.existsSync(path.join(projectDir, "manifest"))) throw new Error("This is not a Roku channel: it has no manifest");
  const from = sdkDir();
  const files = new Map<string, string>();
  for (const p of parts) {
    if (!SDK_PARTS[p]) throw new Error(`Unknown SDK part '${p.slice(0, 40)}'. There are: ${Object.keys(SDK_PARTS).join(", ")}`);
    for (const [a, b] of SDK_PARTS[p]) files.set(b, a);
  }
  return [...files].map(([to, src]) => {
    const target = assertSafeOutputPath(path.join(projectDir, to), projectDir);
    const data = fs.readFileSync(path.join(from, src));
    const old = fs.existsSync(target) ? fs.readFileSync(target) : null;
    const state = !old ? "new" : old.equals(data) ? "same" : "updated";
    if (write && state !== "same") {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data);
    }
    return { file: to, state: !write && !old ? "missing" : state };
  });
}

/** Draws the SDK's white shapes. A channel colours them with blendColor. */
export function makeSdkImages(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const white = { r: 255, g: 255, b: 255, a: 255 };
  const black = { r: 0, g: 0, b: 0, a: 255 };
  const nine = (r: number, draw: (s: Surface, side: number) => void): Buffer => {
    const side = r * 2 + 4;
    const s = new Surface(side + 2, side + 2);
    draw(s, side);
    s.fillRect(r + 1, 0, 4, 1, black);
    s.fillRect(0, r + 1, 1, 4, black);
    s.fillRect(r + 1, side + 1, 4, 1, black);
    s.fillRect(side + 1, r + 1, 1, 4, black);
    return encodePng(s);
  };
  fs.writeFileSync(path.join(dir, "rk-card.9.png"), nine(28, (s, side) => s.card(1, 1, side, side, 28, white)));
  fs.writeFileSync(
    path.join(dir, "rk-ring.9.png"),
    nine(28, (s, side) => {
      // A frame: the card with a smaller one taken out of it.
      s.card(1, 1, side, side, 28, white);
      const hole = new Surface(side + 2, side + 2);
      hole.card(7, 7, side - 12, side - 12, 22, white);
      for (let i = 3; i < s.data.length; i += 4) s.data[i] = Math.max(0, s.data[i] - hole.data[i]);
    })
  );
  const disc = new Surface(128, 128);
  disc.card(0, 0, 128, 128, 64, white);
  fs.writeFileSync(path.join(dir, "rk-disc.png"), encodePng(disc));
  const tail = new Surface(64, 48);
  for (let y = 0; y < 48; y++) {
    const half = 32 * (1 - y / 48);
    tail.fillRect(Math.round(32 - half), y, Math.max(1, Math.round(half * 2)), 1, white);
  }
  fs.writeFileSync(path.join(dir, "rk-tail.png"), encodePng(tail));
}
