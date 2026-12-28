import * as fs from "fs";
import * as path from "path";

export interface ManifestData {
  rawPath: string;
  entries: Record<string, string>;
  lineNumbers: Record<string, number>;
}

export interface ImageDimensions {
  format: "png" | "jpeg";
  width: number;
  height: number;
  sizeBytes: number;
}

export function parseManifestFile(projectDir: string): ManifestData | null {
  const manifestPath = path.join(path.resolve(projectDir), "manifest");
  if (!fs.existsSync(manifestPath)) {
    return null;
  }
  const content = fs.readFileSync(manifestPath, "utf8");
  const entries: Record<string, string> = {};
  const lineNumbers: Record<string, number> = {};
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const eq = trimmed.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    entries[key] = value;
    lineNumbers[key] = i + 1;
  }

  return { rawPath: manifestPath, entries, lineNumbers };
}

export function resolvePkgUri(projectDir: string, pkgUri: string): string | null {
  if (!pkgUri) {
    return null;
  }
  const cleaned = pkgUri.replace(/^pkg:\//i, "").replace(/^\/+/, "");
  if (!cleaned || cleaned.includes("..")) {
    return null;
  }
  const full = path.resolve(projectDir, cleaned);
  const root = path.resolve(projectDir);
  const rel = path.relative(root, full);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }
  return full;
}

export function readImageDimensions(filePath: string): ImageDimensions | null {
  if (!fs.existsSync(filePath)) {
    return null;
  }
  const buf = fs.readFileSync(filePath);
  if (buf.length < 24) {
    return null;
  }

  // PNG signature: 89 50 4E 47 0D 0A 1A 0A, IHDR width@16, height@20 (big endian)
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return { format: "png", width, height, sizeBytes: buf.length };
  }

  // JPEG signature: FF D8
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset++;
        continue;
      }
      let marker = buf[offset + 1];
      while (marker === 0xff && offset + 2 < buf.length) {
        offset++;
        marker = buf[offset + 1];
      }
      // Standalone markers without length
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      if (offset + 4 >= buf.length) {
        break;
      }
      const segLen = buf.readUInt16BE(offset + 2);
      if (segLen < 2) {
        break;
      }
      // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && offset + 9 < buf.length) {
        const height = buf.readUInt16BE(offset + 5);
        const width = buf.readUInt16BE(offset + 7);
        return { format: "jpeg", width, height, sizeBytes: buf.length };
      }
      offset += 2 + segLen;
    }
  }

  return null;
}
