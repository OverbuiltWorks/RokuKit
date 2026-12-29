import * as path from "path";

/** Restricts a screenshot file name to a safe single path segment ending in .png. */
export function sanitizeFrameFileName(raw: string | undefined, fallback: string): string {
  const base = path.basename(String(raw || "").replace(/\\/g, "/"));
  let clean = base.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
  if (!clean || clean === "_") clean = fallback;
  if (!clean.toLowerCase().endsWith(".png")) clean = `${clean}.png`;
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(clean)) clean = `frame-${clean}`;
  return clean.slice(0, 128);
}
