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

/** Real Roku manifests are a few KB; anything above this is treated as hostile input and truncated. */
export const MAX_MANIFEST_BYTES = 1024 * 1024;
/** Maximum number of JPEG segments walked before giving up (bounded work on malformed files). */
const MAX_JPEG_SEGMENTS = 4096;

export function parseManifestFile(projectDir: string): ManifestData | null {
  const manifestPath = path.join(path.resolve(projectDir), "manifest");
  if (!fs.existsSync(manifestPath)) {
    return null;
  }
  const stat = fs.statSync(manifestPath);
  if (!stat.isFile()) {
    return null;
  }
  const fd = fs.openSync(manifestPath, "r");
  let content: string;
  try {
    const len = Math.min(stat.size, MAX_MANIFEST_BYTES);
    const buf = Buffer.alloc(len);
    const read = len > 0 ? fs.readSync(fd, buf, 0, len, 0) : 0;
    content = buf.subarray(0, read).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
  // Strip UTF-8 BOM so the first key ("title") is not silently lost
  if (content.charCodeAt(0) === 0xfeff) {
    content = content.slice(1);
  }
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
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      continue;
    }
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
  if (!cleaned || cleaned.includes("..") || cleaned.includes("\0")) {
    return null;
  }
  const full = path.resolve(projectDir, cleaned);
  const root = path.resolve(projectDir);
  const rel = path.relative(root, full);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }
  return full;
}

function readAt(fd: number, position: number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  const n = fs.readSync(fd, buf, 0, length, position);
  return buf.subarray(0, n);
}

/**
 * Reads PNG/JPEG pixel dimensions from the file header using bounded positional reads (never loads the whole
 * file, so multi-GB or truncated/corrupt images cannot exhaust memory or crash the auditor). Returns null for
 * directories, unreadable, truncated, or malformed images.
 */
export function readImageDimensions(filePath: string): ImageDimensions | null {
  let fd: number | undefined;
  try {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < 24) {
      return null;
    }
    fd = fs.openSync(filePath, "r");
    const head = readAt(fd, 0, 32);
    if (head.length < 24) {
      return null;
    }

    // PNG signature: 89 50 4E 47 0D 0A 1A 0A, first chunk MUST be IHDR, width@16, height@20 (big endian)
    if (
      head[0] === 0x89 &&
      head[1] === 0x50 &&
      head[2] === 0x4e &&
      head[3] === 0x47 &&
      head[4] === 0x0d &&
      head[5] === 0x0a &&
      head[6] === 0x1a &&
      head[7] === 0x0a
    ) {
      if (head.toString("latin1", 12, 16) !== "IHDR") {
        return null;
      }
      const width = head.readUInt32BE(16);
      const height = head.readUInt32BE(20);
      if (width === 0 || height === 0 || width > 0x7fffffff || height > 0x7fffffff) {
        return null;
      }
      return { format: "png", width, height, sizeBytes: stat.size };
    }

    // JPEG signature: FF D8. Walk marker segments by seeking (bounded segment count).
    if (head[0] === 0xff && head[1] === 0xd8) {
      let offset = 2;
      for (let seg = 0; seg < MAX_JPEG_SEGMENTS && offset + 4 <= stat.size; seg++) {
        const hdr = readAt(fd, offset, 4);
        if (hdr.length < 4) return null;
        if (hdr[0] !== 0xff) {
          return null; // corrupt: expected a marker
        }
        const marker = hdr[1];
        if (marker === 0xff) {
          offset += 1; // fill byte
          continue;
        }
        // Standalone markers without length
        if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
          offset += 2;
          continue;
        }
        if (marker === 0xd9 || marker === 0xda) {
          return null; // EOI / start-of-scan reached before any SOF
        }
        const segLen = hdr.readUInt16BE(2);
        if (segLen < 2) {
          return null;
        }
        // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
        const isSof =
          (marker >= 0xc0 && marker <= 0xc3) ||
          (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) ||
          (marker >= 0xcd && marker <= 0xcf);
        if (isSof) {
          const sof = readAt(fd, offset + 4, 5);
          if (sof.length < 5) return null;
          const height = sof.readUInt16BE(1);
          const width = sof.readUInt16BE(3);
          if (width === 0 || height === 0) return null;
          return { format: "jpeg", width, height, sizeBytes: stat.size };
        }
        offset += 2 + segLen;
      }
    }

    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}
