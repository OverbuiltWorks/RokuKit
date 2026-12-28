import * as fs from "fs";
import * as net from "net";
import * as path from "path";

export interface PrivacyLeakHit {
  file: string;
  line: number;
  rule: string;
  detail: string;
}

const IGNORED_DIRS = new Set([".git", "node_modules", ".staging", "dist", "bin", "obj", ".rokukit-tmp"]);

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
]);

const PRIVACY_PATTERNS: Array<{ rule: string; regex: RegExp; description: string }> = [
  {
    rule: "windows-user-path",
    regex: /[A-Za-z]:\\Users\\[^\\\s"'`]+/i,
    description: "Windows personal user directory path detected",
  },
  {
    rule: "unix-home-path",
    regex: /(?:^|[\s"'`=:(])\/(?:Users|home)\/[A-Za-z0-9._-]+\//,
    description: "Personal home directory path detected",
  },
  {
    rule: "hardcoded-secret",
    regex: /\b(?:rokudev_password|dev_password|signing_password|api_secret|private_key|auth_token)\s*[:=]\s*["']?[^\s"']{4,}/i,
    description: "Potential hardcoded password or token detected",
  },
  {
    rule: "private-key-block",
    regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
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
  if (posix.includes("\0") || /[\r\n]/.test(posix)) {
    throw new Error(`Unsafe control character in zip entry path rejected: ${relPath}`);
  }
  const segments = posix.split("/");
  for (const seg of segments) {
    if (seg === ".." || seg === ".") {
      throw new Error(`Zip-slip traversal segment rejected: ${relPath}`);
    }
  }
}

export function findSymlinksAndEscapes(rootDir: string): string[] {
  const resolvedRoot = path.resolve(rootDir);
  if (!fs.existsSync(resolvedRoot)) {
    throw new Error(`Project directory does not exist: ${rootDir}`);
  }
  const realRoot = fs.realpathSync(resolvedRoot);
  const violations: string[] = [];

  function walk(currentDir: string): void {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) {
        continue;
      }
      const fullPath = path.join(currentDir, entry.name);
      const rel = normalizePosixPath(path.relative(resolvedRoot, fullPath));
      const stat = fs.lstatSync(fullPath);

      if (stat.isSymbolicLink()) {
        violations.push(`Symlink or junction rejected: ${rel}`);
        continue;
      }

      const realEntry = fs.realpathSync(fullPath);
      const relFromRealRoot = path.relative(realRoot, realEntry);
      if (relFromRealRoot.startsWith("..") || path.isAbsolute(relFromRealRoot)) {
        violations.push(`Path escapes project root: ${rel}`);
        continue;
      }

      if (stat.isDirectory()) {
        walk(fullPath);
      }
    }
  }

  walk(resolvedRoot);
  return violations;
}

export function assertNoSymlinksOrEscapes(rootDir: string): void {
  const violations = findSymlinksAndEscapes(rootDir);
  if (violations.length > 0) {
    throw new Error(violations.join("; "));
  }
}

export function scanPrivacyLeaks(rootDir: string): PrivacyLeakHit[] {
  const resolvedRoot = path.resolve(rootDir);
  const hits: PrivacyLeakHit[] = [];

  function walk(currentDir: string): void {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) {
        continue;
      }
      const fullPath = path.join(currentDir, entry.name);
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        continue;
      }
      if (stat.isDirectory()) {
        walk(fullPath);
        continue;
      }
      const ext = path.extname(entry.name).toLowerCase();
      const isManifest = entry.name.toLowerCase() === "manifest";
      if (!isManifest && !TEXT_EXTENSIONS.has(ext)) {
        continue;
      }
      if (stat.size > 2 * 1024 * 1024) {
        continue;
      }
      const content = fs.readFileSync(fullPath, "utf8");
      const lines = content.split(/\r?\n/);
      const rel = normalizePosixPath(path.relative(resolvedRoot, fullPath));
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        for (const p of PRIVACY_PATTERNS) {
          if (p.regex.test(line)) {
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

  if (fs.existsSync(resolvedRoot)) {
    walk(resolvedRoot);
  }
  return hits;
}

export function isPrivateOrLoopbackIpv4(ip: string): boolean {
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

export function validateLanHost(rawHost: string): string {
  const host = (rawHost || "").trim();
  if (!host) {
    throw new Error("Device host is required");
  }
  if (/[/?#@\\\s]/.test(host) || host.length > 253) {
    throw new Error(`Invalid host format rejected: ${host}`);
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
    if (lower === "::1" || lower.startsWith("fc") || lower.startsWith("fd")) {
      return host;
    }
    throw new Error(`Refusing non-LAN IPv6 address (${host}).`);
  }

  // Allow local mDNS (.local) or simple single-label LAN hostnames only
  if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.local$/i.test(host)) {
    return host;
  }

  throw new Error(
    `Refusing external/public host (${host}). Provide a local LAN IP (192.168.x.x / 10.x.x.x / 172.16-31.x.x), localhost, or *.local hostname.`
  );
}

export function validatePort(port: number, label = "port"): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid ${label}: ${port}`);
  }
  return port;
}

export function redactSecrets(input: string, secrets: Array<string | undefined>): string {
  let out = input;
  for (const s of secrets) {
    if (s && s.length >= 2) {
      out = out.split(s).join("[REDACTED]");
    }
  }
  // Redact Roku XML serial/device-id tags if present in raw text
  out = out.replace(/<(serial-number|device-id|advertising-id|wifi-mac|ethernet-mac)>[^<]*<\/\1>/gi, "<$1>[REDACTED]</$1>");
  return out;
}
