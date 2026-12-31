import * as dns from "dns";
import * as fs from "fs";
import * as net from "net";
import * as path from "path";

export interface PrivacyLeakHit {
  file: string;
  line: number;
  rule: string;
  detail: string;
}

// Directories skipped by scanners. These are only skipped at the project ROOT; nested directories with
// the same names (e.g. images/bin/) are always scanned because BrighterScript globs will package them.
const IGNORED_ROOT_DIRS = new Set([".git", "node_modules", ".staging", "dist", "bin", "obj", ".rokukit-tmp"]);
const IGNORED_PRIVACY_ROOT_DIRS = new Set([...IGNORED_ROOT_DIRS, "tests", "test", "__tests__"]);
const IGNORED_ANY_DEPTH_DIRS = new Set([".git", "node_modules"]);

const TEXT_EXTENSIONS = new Set([
  ".brs",
  ".bs",
  ".xml",
  ".json",
  ".txt",
  ".md",
  ".cfg",
  ".ini",
  ".yml",
  ".yaml",
  ".csv",
  ".env",
  ".properties",
  ".conf",
  ".config",
  ".toml",
  ".js",
  ".ts",
  ".html",
  ".htm",
  ".pem",
  ".key",
  ".srt",
  ".vtt",
  ".ttml",
  ".m3u",
  ".m3u8",
]);

/** Max bytes scanned per text file. Larger files are scanned up to this cap (never skipped silently). */
export const PRIVACY_SCAN_MAX_BYTES = 8 * 1024 * 1024;

const PRIVACY_PATTERNS: Array<{ rule: string; regex: RegExp; description: string }> = [
  {
    rule: "windows-user-path",
    // C:\Users\name, C:\\Users\\name (JSON/escaped), C:/Users/name
    regex: /\b[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)(?!(?:Public|Default|All Users)\b)[^\\/\s"'`<>|]+/i,
    description: "Windows personal user directory path detected",
  },
  {
    rule: "unix-home-path",
    regex: /(?:^|[\s"'`=:(,[/])\/(?:Users|home)\/(?!(?:Shared|Public|Default)\b)[A-Za-z0-9._-]+(?=$|[/\s"'`),;\]])/,
    description: "Personal home directory path detected",
  },
  {
    rule: "hardcoded-secret",
    regex: /\b(?:rokudev_password|dev_password|signing_password|api_secret|private_key|auth_token)\s*[:=]\s*["']?[^\s"']{4,}/i,
    description: "Potential hardcoded password or token detected",
  },
  {
    rule: "hardcoded-secret",
    // Generic credential names assigned a quoted literal (BrightScript, JSON, XML attribute)
    regex: /["']?\b(?:password|passwd|secret|client_secret|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|bearer[_-]?token)\b["']?\s*[:=]\s*["'][^"'\s]{6,}["']/i,
    description: "Potential hardcoded password or token detected",
  },
  {
    rule: "hardcoded-secret",
    // .env style: FOO_PASSWORD=value / export API_TOKEN=value
    regex: /^\s*(?:export\s+)?[A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_KEY|APIKEY)[A-Z0-9_]*\s*=\s*[^\s#]{3,}/,
    description: "Potential hardcoded password or token detected",
  },
  {
    rule: "cloud-token",
    regex: /\b(?:AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}|sk_live_[0-9A-Za-z]{20,}|glpat-[0-9A-Za-z_-]{20,})/,
    description: "Cloud provider / API access token detected",
  },
  {
    rule: "private-key-block",
    regex: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/,
    description: "Embedded private key block detected",
  },
];

export function normalizePosixPath(relPath: string): string {
  return relPath.split(path.sep).join("/");
}

export function validateZipEntryPath(relPath: string): void {
  const posix = normalizePosixPath(relPath);
  if (!posix || posix.trim().length === 0) {
    throw new Error("Zip entry path cannot be empty");
  }
  if (posix.startsWith("/") || posix.startsWith("\\") || /^[A-Za-z]:/.test(posix)) {
    throw new Error(`Unsafe absolute zip entry path rejected: ${relPath}`);
  }
  if (posix.includes("\0") || /[\r\n]/.test(posix) || posix.includes("\\")) {
    throw new Error(`Unsafe character in zip entry path rejected: ${relPath}`);
  }
  const segments = posix.split("/");
  for (const seg of segments) {
    if (seg === ".." || seg === "." || seg === "") {
      throw new Error(`Zip-slip traversal segment rejected: ${relPath}`);
    }
  }
}

function isIgnoredDir(name: string, depth: number): boolean {
  const lower = name.toLowerCase();
  if (IGNORED_ANY_DEPTH_DIRS.has(lower)) return true;
  return depth === 0 && IGNORED_ROOT_DIRS.has(lower);
}

/** Returns fs.lstatSync(p) or null when the path does not exist. Never follows symlinks (unlike existsSync). */
export function lstatOrNull(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch {
    return null;
  }
}

/**
 * True when candidate is equal to or strictly inside root (lexical check).
 * Correctly handles sibling prefixes (C:\foo vs C:\foobar -> false), Windows case-insensitive
 * paths (c:\foo vs C:\FOO\bar -> true), and legitimate names starting with ".." (..hidden -> true).
 */
export function isPathInside(root: string, candidate: string): boolean {
  const normRoot = path.resolve(root);
  const normCand = path.resolve(candidate);
  const rel =
    process.platform === "win32"
      ? path.win32.relative(normRoot, normCand)
      : path.relative(normRoot, normCand);
  if (rel === "") return true;
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || rel.startsWith("../")) {
    return false;
  }
  return !path.isAbsolute(rel);
}

/**
 * Hardened BrighterScript ProgramBuilder options that override any untrusted bsconfig.json fields
 * (blocks arbitrary JS execution via require/plugins, SSRF via deploy, hangs via watch, manifest
 * mutations via incrementBuildNumber, and out-of-staging writes via bslibDestinationDir / outDir).
 */
export function safeBrighterScriptOverrides(stagingDir: string, plugins: string[] = []): Record<string, unknown> {
  return {
    stagingDir,
    stagingFolderPath: stagingDir,
    outDir: stagingDir,
    outFile: "channel.zip",
    require: [],
    plugins,
    deploy: false,
    watch: false,
    createPackage: false,
    retainDeploymentArchive: false,
    incrementBuildNumber: false,
    bslibDestinationDir: "source",
    fix: false,
    showDiagnosticsInConsole: false,
  };
}

export function findSymlinksAndEscapes(rootDir: string): string[] {
  const resolvedRoot = path.resolve(rootDir);
  if (!fs.existsSync(resolvedRoot)) {
    throw new Error(`Project directory does not exist: ${rootDir}`);
  }
  if (!fs.statSync(resolvedRoot).isDirectory()) {
    throw new Error(`Project path is not a directory: ${rootDir}`);
  }
  const realRoot = fs.realpathSync(resolvedRoot);
  const violations: string[] = [];

  function walk(currentDir: string, depth: number): void {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const rel = normalizePosixPath(path.relative(resolvedRoot, fullPath));
      const stat = lstatOrNull(fullPath);
      if (!stat) continue; // gone since the folder was listed: another run may be using it

      // Symlinks/junctions are rejected at ANY depth and under ANY directory name (including names that are
      // ignored at the root, e.g. images/bin/), because BrighterScript copies matched files by following links.
      if (stat.isSymbolicLink()) {
        if (depth === 0 && isIgnoredDir(entry.name, depth)) {
          continue; // e.g. a root-level node_modules junction from a package manager is never packaged
        }
        violations.push(`Symlink or junction rejected: ${rel}`);
        continue;
      }
      if (stat.isDirectory() && isIgnoredDir(entry.name, depth)) {
        continue;
      }

      const realEntry = fs.realpathSync(fullPath);
      if (!isPathInside(realRoot, realEntry)) {
        violations.push(`Path escapes project root: ${rel}`);
        continue;
      }

      if (stat.isDirectory()) {
        walk(fullPath, depth + 1);
      }
    }
  }

  walk(resolvedRoot, 0);
  return violations;
}

export function assertNoSymlinksOrEscapes(rootDir: string): void {
  const violations = findSymlinksAndEscapes(rootDir);
  if (violations.length > 0) {
    throw new Error(violations.join("; "));
  }
}

/**
 * Validates an output file path (zip, frames dir, pkg). Rejects:
 *  - control characters in the path
 *  - an existing OR dangling symlink/junction at the destination itself (uses lstat, never existsSync)
 *  - any existing OR dangling symlink/junction between the project root and the destination when inside the project
 *  - any dangling symlink/junction ancestor anywhere in the path
 */
export function assertSafeOutputPath(outPath: string, projectDir?: string): string {
  const resolvedOut = path.resolve(outPath);
  if (/[\0\r\n]/.test(resolvedOut)) {
    throw new Error("Output path contains control characters");
  }
  const outStat = lstatOrNull(resolvedOut);
  if (outStat?.isSymbolicLink()) {
    throw new Error(`Refusing to write through symlink/junction output path: ${path.basename(resolvedOut)}`);
  }
  if (projectDir) {
    const root = path.resolve(projectDir);
    if (isPathInside(root, resolvedOut)) {
      const rel = path.relative(root, resolvedOut);
      if (rel) {
        let cursor = root;
        for (const seg of rel.split(path.sep).slice(0, -1)) {
          cursor = path.join(cursor, seg);
          const segStat = lstatOrNull(cursor);
          if (!segStat) break;
          if (segStat.isSymbolicLink()) {
            throw new Error(
              `Refusing output path through symlink/junction inside project: ${normalizePosixPath(path.relative(root, cursor))}`
            );
          }
        }
      }
    }
  }
  // Reject any dangling symlink/junction ancestor anywhere above the target (even outside projectDir).
  let ancestor = path.dirname(resolvedOut);
  while (true) {
    const aStat = lstatOrNull(ancestor);
    if (aStat?.isSymbolicLink() && !fs.existsSync(ancestor)) {
      throw new Error(`Refusing output path through dangling symlink/junction: ${path.basename(ancestor)}`);
    }
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  return resolvedOut;
}

function isTextCandidate(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower === "manifest" || lower === ".env" || lower.startsWith(".env.") || lower === ".npmrc" || lower === "id_rsa") {
    return true;
  }
  return TEXT_EXTENSIONS.has(path.extname(lower));
}

/** Reads a UTF-8 text file up to maxBytes (default 8 MB) so huge inputs cannot exhaust memory. */
export function readTextFileCapped(filePath: string, maxBytes = PRIVACY_SCAN_MAX_BYTES): string {
  const fd = fs.openSync(filePath, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, maxBytes);
    const buf = Buffer.alloc(len);
    let off = 0;
    while (off < len) {
      const n = fs.readSync(fd, buf, off, len - off, off);
      if (n <= 0) break;
      off += n;
    }
    return buf.subarray(0, off).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

export function scanPrivacyLeaks(rootDir: string): PrivacyLeakHit[] {
  const resolvedRoot = path.resolve(rootDir);
  const hits: PrivacyLeakHit[] = [];

  function walk(currentDir: string, depth: number): void {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const stat = lstatOrNull(fullPath);
      if (!stat) continue; // gone since the folder was listed: another run may be using it
      if (stat.isSymbolicLink()) {
        continue;
      }
      if (stat.isDirectory()) {
        if (isIgnoredDir(entry.name, depth) || (depth === 0 && IGNORED_PRIVACY_ROOT_DIRS.has(entry.name.toLowerCase()))) continue;
        walk(fullPath, depth + 1);
        continue;
      }
      if (!stat.isFile() || !isTextCandidate(entry.name)) {
        continue;
      }
      const content = readTextFileCapped(fullPath, PRIVACY_SCAN_MAX_BYTES);
      const lines = content.split(/\r?\n/);
      const rel = normalizePosixPath(path.relative(resolvedRoot, fullPath));
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].length > 16384 ? lines[i].slice(0, 16384) : lines[i];
        const seenRules = new Set<string>();
        for (const p of PRIVACY_PATTERNS) {
          if (seenRules.has(p.rule)) continue;
          if (p.regex.test(line)) {
            seenRules.add(p.rule);
            hits.push({
              file: rel,
              line: i + 1,
              rule: p.rule,
              detail: p.description,
            });
          }
        }
      }
    }
  }

  if (fs.existsSync(resolvedRoot) && fs.statSync(resolvedRoot).isDirectory()) {
    walk(resolvedRoot, 0);
  }
  return hits;
}

export function isPrivateOrLoopbackIpv4(ip: string): boolean {
  if (net.isIP(ip) !== 4) {
    return false;
  }
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  // Explicitly reject link-local / cloud metadata range 169.254.0.0/16
  if (a === 169 && b === 254) {
    return false;
  }
  // Reject 0.0.0.0/8
  if (a === 0) {
    return false;
  }
  // Loopback 127.0.0.0/8
  if (a === 127) {
    return true;
  }
  // RFC1918 private LAN ranges
  if (a === 10) {
    return true;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  if (a === 192 && b === 168) {
    return true;
  }
  return false;
}

/** Parses any valid IPv6 literal (incl. an embedded IPv4 tail) into 16 bytes. Returns null when invalid. */
export function parseIpv6Bytes(ip: string): number[] | null {
  if (net.isIP(ip) !== 6) return null;
  let text = ip.toLowerCase();
  let tail: number[] = [];
  const lastColon = text.lastIndexOf(":");
  const maybeV4 = text.slice(lastColon + 1);
  if (maybeV4.includes(".")) {
    if (net.isIP(maybeV4) !== 4) return null;
    tail = maybeV4.split(".").map(Number);
    text = `${text.slice(0, lastColon + 1)}0:0`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parseGroups = (s: string): number[] => (s ? s.split(":").map((g) => parseInt(g, 16)) : []);
  const head = parseGroups(halves[0]);
  const rest = halves.length === 2 ? parseGroups(halves[1]) : [];
  const fill = 8 - head.length - rest.length;
  if (fill < 0 || (halves.length === 1 && fill !== 0)) return null;
  const groups = [...head, ...new Array<number>(halves.length === 2 ? fill : 0).fill(0), ...rest];
  if (groups.length !== 8 || groups.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff)) return null;
  const bytes: number[] = [];
  for (const g of groups) bytes.push((g >> 8) & 0xff, g & 0xff);
  if (tail.length === 4) {
    bytes.splice(12, 4, ...tail);
  }
  return bytes;
}

/** Returns the embedded IPv4 address for an IPv4-mapped IPv6 literal (::ffff:a.b.c.d), else null. */
export function ipv4FromMappedIpv6(ip: string): string | null {
  const b = parseIpv6Bytes(ip);
  if (!b) return null;
  const isMapped = b.slice(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff;
  return isMapped ? `${b[12]}.${b[13]}.${b[14]}.${b[15]}` : null;
}

export function isPrivateOrLoopbackIpv6(ip: string): boolean {
  const b = parseIpv6Bytes(ip);
  if (!b) return false;
  const mapped = ipv4FromMappedIpv6(ip);
  if (mapped) return isPrivateOrLoopbackIpv4(mapped);
  // ::1 loopback
  if (b.slice(0, 15).every((x) => x === 0) && b[15] === 1) return true;
  // fc00::/7 unique local, checked on the parsed first BYTE (so "fc::1" == 00fc::1 is NOT accepted)
  if ((b[0] & 0xfe) === 0xfc) return true;
  // Everything else (fe80:: link-local, ::, global unicast, multicast, 64:ff9b:: NAT64, ...) is refused
  return false;
}

/** True only for literal IPs inside RFC1918 / loopback / IPv6 ULA ranges. */
export function isLanIpAddress(ip: string): boolean {
  const v = net.isIP(ip);
  if (v === 4) return isPrivateOrLoopbackIpv4(ip);
  if (v === 6) return isPrivateOrLoopbackIpv6(ip);
  return false;
}

export function validateLanHost(rawHost: string): string {
  const host = (rawHost || "").trim();
  if (!host) {
    throw new Error("Device host is required");
  }
  if (/[/?#@\\\s%\0]/.test(host) || host.length > 253) {
    throw new Error(`Invalid host format rejected: ${host.replace(/[\r\n\0]/g, "?")}`);
  }

  const lower = host.toLowerCase();
  if (lower === "localhost" || lower === "::1" || lower === "[::1]") {
    return lower === "[::1]" ? "::1" : lower;
  }

  // Explicitly block well-known metadata hostnames
  if (
    lower === "metadata.google.internal" ||
    lower === "metadata" ||
    lower.endsWith(".internal") ||
    lower === "169.254.169.254"
  ) {
    throw new Error(`Refusing connection to blocked metadata/non-LAN host: ${host}`);
  }

  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    if (!isPrivateOrLoopbackIpv4(host)) {
      throw new Error(
        `Refusing non-LAN IP address (${host}). RokuKit only connects to RFC1918 LAN or loopback devices.`
      );
    }
    return host;
  }
  if (ipVersion === 6) {
    if (isPrivateOrLoopbackIpv6(host)) {
      return ipv4FromMappedIpv6(host) ?? lower;
    }
    throw new Error(`Refusing non-LAN IPv6 address (${host}).`);
  }

  // Allow local mDNS (.local) hostnames only. These are re-validated AFTER DNS resolution (see resolveLanHost).
  if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$/i.test(host)) {
    return lower;
  }

  throw new Error(
    `Refusing external/public host (${host}). Provide a local LAN IP (192.168.x.x / 10.x.x.x / 172.16-31.x.x), localhost, or *.local hostname.`
  );
}

/**
 * The full path of a program on PATH, or null. Windows looks in the current folder first when it is only given a name, and that
 * may be the folder of a channel somebody downloaded: an ffmpeg.exe in there must never start.
 */
export function findOnPath(name: string): string | null {
  const windows = process.platform === "win32";
  const file = windows && !path.extname(name) ? `${name}.exe` : name;
  for (const raw of (process.env.PATH ?? process.env.Path ?? "").split(path.delimiter)) {
    const dir = raw.trim().replace(/^"|"$/g, "");
    if (!path.isAbsolute(dir)) continue;
    const full = path.join(dir, file);
    try {
      if (!fs.statSync(full).isFile()) continue;
      if (!windows) fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch {
      // Not in this folder.
    }
  }
  return null;
}

export type LookupAllFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

const defaultLookupAll: LookupAllFn = (hostname) => dns.promises.lookup(hostname, { all: true, verbatim: true });

/**
 * Validates a host string, resolves it (for localhost / *.local names) and verifies EVERY resolved address is a
 * LAN/loopback IP. Returns the pinned IP literal to connect to. This defeats DNS rebinding: a .local name that
 * resolves to 169.254.169.254 or a public IP is refused, and the socket never re-resolves the name.
 */
export async function resolveLanHost(rawHost: string, lookupAll: LookupAllFn = defaultLookupAll): Promise<string> {
  const host = validateLanHost(rawHost);
  if (net.isIP(host) !== 0) {
    return host;
  }
  let addrs: Array<{ address: string; family: number }>;
  try {
    addrs = await lookupAll(host);
  } catch (err) {
    throw new Error(`Could not resolve LAN host ${host}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!Array.isArray(addrs) || addrs.length === 0) {
    throw new Error(`Could not resolve LAN host ${host}`);
  }
  const bad = addrs.find((a) => !isLanIpAddress(a.address));
  if (bad) {
    throw new Error(
      `Refusing ${host}: it resolved to non-LAN address ${bad.address} (possible DNS rebinding / SSRF attempt).`
    );
  }
  const preferred = addrs.find((a) => net.isIP(a.address) === 4) ?? addrs[0];
  return ipv4FromMappedIpv6(preferred.address) ?? preferred.address;
}

export function validatePort(port: number, label = "port"): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid ${label}: ${port}`);
  }
  return port;
}

const SENSITIVE_DEVICE_TAGS =
  "serial-number|device-id|advertising-id|wifi-mac|ethernet-mac|udn|user-device-name|user-device-location|friendly-device-name|default-device-name|keyed-developer-id|network-name|ssid|clientid|esn";

export function redactSecrets(input: string, secrets: Array<string | undefined>): string {
  let out = input;
  for (const s of secrets) {
    if (s && s.length >= 2) {
      out = out.split(s).join("[REDACTED]");
    }
  }
  // Redact Roku XML serial / device-id / MAC / user-chosen device-name tags (with or without attributes)
  out = out.replace(new RegExp(`<(${SENSITIVE_DEVICE_TAGS})(?:\\s[^>]*)?>[^<]*</\\1>`, "gi"), "<$1>[REDACTED]</$1>");
  // Redact any HTTP Authorization header value that might be echoed back
  out = out.replace(/(Authorization\s*:\s*)(Digest|Basic|Bearer)\s+[^\r\n]*/gi, "$1$2 [REDACTED]");
  // Redact SSDP USN / uuid identifiers (they embed the device serial)
  out = out.replace(/uuid:roku:ecp:[A-Za-z0-9-]+/gi, "uuid:roku:ecp:[REDACTED]");
  return out;
}
