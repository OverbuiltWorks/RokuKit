import * as crypto from "crypto";
import * as dgram from "dgram";
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { assertSafeOutputPath, redactSecrets, resolveLanHost, validateLanHost, validatePort } from "./security";
import { DeviceActionResult, DeviceInfoResult, DiscoveredRokuDevice } from "./types";

const ALLOWED_ECP_KEYS = new Set([
  "Home",
  "Rev",
  "Fwd",
  "Play",
  "Select",
  "Left",
  "Right",
  "Down",
  "Up",
  "Back",
  "InstantReplay",
  "Info",
  "Backspace",
  "Search",
  "Enter",
  "Options",
  "VolumeDown",
  "VolumeUp",
  "VolumeMute",
  "PowerOff",
  "ChannelUp",
  "ChannelDown",
]);

const KEY_ALIASES: Record<string, string> = {
  home: "Home",
  rev: "Rev",
  rewind: "Rev",
  fwd: "Fwd",
  fastforward: "Fwd",
  play: "Play",
  pause: "Play",
  select: "Select",
  ok: "Select",
  left: "Left",
  right: "Right",
  down: "Down",
  up: "Up",
  back: "Back",
  replay: "InstantReplay",
  instantreplay: "InstantReplay",
  info: "Info",
  options: "Options",
  star: "Options",
  "*": "Options",
  backspace: "Backspace",
  search: "Search",
  enter: "Enter",
  volumeup: "VolumeUp",
  volumedown: "VolumeDown",
  volumemute: "VolumeMute",
  poweroff: "PowerOff",
};

/**
 * Normalizes a remote key to a canonical ECP key name.
 * Literal keys are restricted to Lit_ + one unreserved ASCII char, or Lit_ + 1-4 percent-encoded bytes (one UTF-8
 * character). Anything else (path segments, CR/LF, '/', '..', raw unicode) is rejected.
 */
export function normalizeEcpKey(rawKey: string): string {
  const trimmed = (rawKey || "").trim();
  if (!trimmed) {
    throw new Error("Remote key is required");
  }
  if (/^Lit_(?:[A-Za-z0-9._~-]|(?:%[0-9A-Fa-f]{2}){1,4})$/.test(trimmed)) {
    return trimmed;
  }
  if (ALLOWED_ECP_KEYS.has(trimmed)) {
    return trimmed;
  }
  const alias = KEY_ALIASES[trimmed.toLowerCase()];
  if (alias) {
    return alias;
  }
  throw new Error(`Unsupported Roku ECP key: ${String(rawKey).slice(0, 32).replace(/[\r\n]/g, "?")}`);
}

/** Builds the ECP request path for a normalized key. Already percent-encoded Lit_ values are NOT re-encoded. */
export function ecpKeypressPath(normalizedKey: string): string {
  if (!/^(?:Lit_(?:[A-Za-z0-9._~-]|(?:%[0-9A-Fa-f]{2}){1,4})|[A-Za-z]+)$/.test(normalizedKey)) {
    throw new Error("Invalid normalized ECP key");
  }
  return `/keypress/${normalizedKey}`;
}

interface HttpResponseData {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  rawHeaders?: string[];
  body: Buffer;
}

interface HttpRequestOptions {
  host: string;
  pinnedIp?: string;
  port: number;
  method: string;
  requestPath: string;
  headers?: Record<string, string>;
  body?: Buffer;
  timeoutMs?: number;
  maxBytes?: number;
}

function formatHostHeader(host: string, port: number): string {
  const hostPart = net.isIP(host) === 6 ? `[${host}]` : host;
  return port === 80 ? hostPart : `${hostPart}:${port}`;
}

async function httpRequest(options: HttpRequestOptions): Promise<HttpResponseData> {
  // Resolve + validate EVERY resolved address, then connect to the pinned IP (defeats DNS rebinding:
  // a *.local name resolving to 169.254.169.254 / a public IP is refused before any socket is opened).
  const safeHost = validateLanHost(options.host);
  const pinnedIp = options.pinnedIp ?? (await resolveLanHost(safeHost));
  const safePort = validatePort(options.port, "HTTP port");
  const timeoutMs = options.timeoutMs ?? 8000;
  const maxBytes = options.maxBytes ?? 16 * 1024 * 1024;
  if (!options.requestPath.startsWith("/") || /[\r\n\0\s]/.test(options.requestPath)) {
    throw new Error("Invalid request path");
  }

  return new Promise((resolve, reject) => {
    const reqHeaders: Record<string, string | number> = {
      ...(options.headers || {}),
    };
    const hasHostHeader = Object.keys(reqHeaders).some((k) => k.toLowerCase() === "host");
    if (!hasHostHeader) {
      // Preserve the validated original host (e.g. roku-tv.local, localhost, [::1]) while connecting to pinnedIp.
      reqHeaders["Host"] = formatHostHeader(net.isIP(safeHost) !== 0 ? pinnedIp : safeHost, safePort);
    }
    for (const [k, v] of Object.entries(reqHeaders)) {
      if (/[\r\n\0]/.test(String(v)) || /[\r\n\0:]/.test(k)) {
        reject(new Error(`Invalid header rejected: ${k}`));
        return;
      }
    }
    if (options.body && reqHeaders["Content-Length"] === undefined) {
      reqHeaders["Content-Length"] = options.body.length;
    }
    if (!options.body && options.method !== "GET" && options.method !== "HEAD" && reqHeaders["Content-Length"] === undefined) {
      reqHeaders["Content-Length"] = 0;
    }

    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    // NOTE: Node's http.request never follows redirects. A 3xx (e.g. Location: http://169.254.169.254/) is
    // returned to the caller as a non-2xx status and treated as a failure; it is never re-requested.
    const req = http.request(
      {
        host: pinnedIp,
        family: net.isIP(pinnedIp) === 6 ? 6 : 4,
        port: safePort,
        method: options.method,
        path: options.requestPath,
        headers: reqHeaders,
        timeout: timeoutMs,
        agent: false,
        maxHeaderSize: 64 * 1024,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            req.destroy(new Error(`Response exceeded maximum allowed size (${maxBytes} bytes)`));
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", (err) => fail(err));
        res.on("end", () => {
          if (settled) return;
          settled = true;
          resolve({
            statusCode: res.statusCode || 0,
            headers: res.headers,
            rawHeaders: res.rawHeaders,
            body: Buffer.concat(chunks),
          });
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error(`Request to ${pinnedIp}:${safePort}${options.requestPath} timed out after ${timeoutMs}ms`));
    });
    req.on("error", (err) => fail(err));
    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

type DigestAlgorithm = "MD5" | "MD5-SESS" | "SHA-256" | "SHA-256-SESS";

function digestHash(algorithm: DigestAlgorithm, input: string | Buffer): string {
  const base = algorithm.startsWith("SHA-256") ? "sha256" : "md5";
  return typeof input === "string"
    ? crypto.createHash(base).update(input, "utf8").digest("hex")
    : crypto.createHash(base).update(input).digest("hex");
}

interface ParsedAuthChallenge {
  scheme: string;
  raw: string;
  params: Record<string, string>;
}

/**
 * Quote-aware RFC 7235 / RFC 7616 WWW-Authenticate challenge parser.
 * Splits multiple comma-separated challenges (e.g. `Basic realm="My Digest Area", Digest realm="r", nonce="n"`)
 * without matching scheme keywords inside quoted strings or letting trailing schemes overwrite Digest params.
 */
function parseAuthChallenges(header: string): ParsedAuthChallenge[] {
  const results: ParsedAuthChallenge[] = [];
  let i = 0;
  const len = header.length;

  while (i < len) {
    while (i < len && /[\s,]/.test(header[i])) i++;
    if (i >= len) break;
    const challengeStart = i;
    const schemeStart = i;
    while (i < len && /[A-Za-z0-9!#$%&'*+.^_`|~-]/.test(header[i])) i++;
    const scheme = header.slice(schemeStart, i);
    if (!scheme) {
      i++;
      continue;
    }
    while (i < len && /\s/.test(header[i])) i++;

    const params: Record<string, string> = {};
    let challengeEnd = i;

    while (i < len) {
      while (i < len && /[\s,]/.test(header[i])) i++;
      if (i >= len) break;

      const tokenStart = i;
      while (i < len && /[A-Za-z0-9_-]/.test(header[i])) i++;
      const key = header.slice(tokenStart, i);
      const afterKey = i;
      while (i < len && /\s/.test(header[i])) i++;

      if (!key) {
        // Unexpected punctuation; skip to next comma
        while (i < len && header[i] !== ",") i++;
        challengeEnd = i;
        continue;
      }

      if (i >= len || header[i] !== "=") {
        // Token not followed by '=': either a new auth scheme (e.g. `Digest realm=...`) or a token68 payload.
        if (i < len && header[i] !== ",") {
          // Followed by another token (new scheme begins here) — rewind so outer loop parses it as a new challenge.
          i = tokenStart;
          break;
        }
        // Standalone token before comma/EOF (e.g. token68)
        challengeEnd = afterKey;
        continue;
      }

      i++; // consume '='
      while (i < len && /\s/.test(header[i])) i++;
      let value = "";
      if (i < len && header[i] === '"') {
        i++; // opening quote
        while (i < len && header[i] !== '"') {
          if (header[i] === "\\" && i + 1 < len) {
            i++;
          }
          value += header[i];
          i++;
        }
        if (i < len && header[i] === '"') i++; // closing quote
      } else {
        const vStart = i;
        while (i < len && header[i] !== "," && !/\s/.test(header[i])) i++;
        value = header.slice(vStart, i);
      }
      challengeEnd = i;
      const lowerKey = key.toLowerCase();
      if (lowerKey !== "__proto__" && lowerKey !== "constructor" && lowerKey !== "prototype") {
        params[lowerKey] = value;
      }
    }

    results.push({
      scheme: scheme.toLowerCase(),
      raw: header.slice(challengeStart, challengeEnd).trim(),
      params,
    });
  }

  return results;
}

/** Parses one Digest challenge (RFC 7616 auth-param list), honoring quoted-string escapes (\" and \\). */
export function parseDigestChallenge(header: string): Record<string, string> {
  const trimmed = (header || "").trim();
  const normalized = /^Digest\s+/i.test(trimmed) ? trimmed : `Digest ${trimmed}`;
  const challenges = parseAuthChallenges(normalized);
  const firstDigest = challenges.find((c) => c.scheme === "digest");
  return firstDigest ? firstDigest.params : {};
}

function digestAlgoRank(algo: string | undefined): number {
  const a = (algo || "MD5").trim().toUpperCase();
  if (a === "SHA-256") return 4;
  if (a === "SHA-256-SESS") return 3;
  if (a === "MD5") return 2;
  if (a === "MD5-SESS") return 1;
  return 0;
}

/**
 * Picks the strongest supported Digest challenge among (possibly multiple) WWW-Authenticate headers,
 * e.g. `Basic realm="My Digest Area", Digest realm="...", algorithm=SHA-256`.
 */
export function pickDigestChallenge(rawHeaders: string[] | undefined, joined: string | string[] | undefined): string | null {
  const candidates: string[] = [];
  if (rawHeaders) {
    for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
      if (rawHeaders[i].toLowerCase() === "www-authenticate") candidates.push(rawHeaders[i + 1]);
    }
  }
  if (candidates.length === 0 && joined) {
    candidates.push(...(Array.isArray(joined) ? joined : [joined]));
  }
  const digests: ParsedAuthChallenge[] = [];
  for (const c of candidates) {
    for (const ch of parseAuthChallenges(c)) {
      if (ch.scheme === "digest") {
        digests.push(ch);
      }
    }
  }
  if (digests.length === 0) return null;
  digests.sort((a, b) => digestAlgoRank(b.params.algorithm) - digestAlgoRank(a.params.algorithm));
  return digests[0].raw;
}

function quoteDigestValue(value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error("Digest parameter contains control characters");
  }
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function buildDigestAuthHeader(params: {
  username: string;
  password: string;
  method: string;
  uri: string;
  challenge: Record<string, string>;
  body?: Buffer;
  cnonce?: string;
}): string {
  const realm = params.challenge.realm ?? "";
  const nonce = params.challenge.nonce ?? "";
  if (!nonce) {
    throw new Error("Digest challenge is missing a nonce");
  }
  const opaque = params.challenge.opaque;
  const algoRaw = (params.challenge.algorithm || "MD5").trim().toUpperCase();
  if (!["MD5", "MD5-SESS", "SHA-256", "SHA-256-SESS"].includes(algoRaw)) {
    throw new Error(`Unsupported HTTP Digest algorithm: ${algoRaw.slice(0, 32)}`);
  }
  const algorithm = algoRaw as DigestAlgorithm;
  const qopChoices = (params.challenge.qop || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const qop = qopChoices.includes("auth") ? "auth" : qopChoices.includes("auth-int") ? "auth-int" : "";
  if (qopChoices.length > 0 && !qop) {
    throw new Error("Unsupported HTTP Digest qop");
  }

  const nc = "00000001";
  const cnonce = params.cnonce ?? crypto.randomBytes(16).toString("hex");
  let ha1 = digestHash(algorithm, `${params.username}:${realm}:${params.password}`);
  if (algorithm.endsWith("-SESS")) {
    ha1 = digestHash(algorithm, `${ha1}:${nonce}:${cnonce}`);
  }
  const bodyHash = digestHash(algorithm, params.body ?? Buffer.alloc(0));
  const ha2 =
    qop === "auth-int"
      ? digestHash(algorithm, `${params.method.toUpperCase()}:${params.uri}:${bodyHash}`)
      : digestHash(algorithm, `${params.method.toUpperCase()}:${params.uri}`);

  const response = qop
    ? digestHash(algorithm, `${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`)
    : digestHash(algorithm, `${ha1}:${nonce}:${ha2}`);

  const fields: string[] = [
    `username=${quoteDigestValue(params.username)}`,
    `realm=${quoteDigestValue(realm)}`,
    `nonce=${quoteDigestValue(nonce)}`,
    `uri=${quoteDigestValue(params.uri)}`,
    `response="${response}"`,
  ];
  if (params.challenge.algorithm) {
    fields.push(`algorithm=${algoRaw === "MD5-SESS" ? "MD5-sess" : algoRaw === "SHA-256-SESS" ? "SHA-256-sess" : algoRaw}`);
  }
  if (qop) {
    fields.push(`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`);
  }
  if (opaque !== undefined) {
    fields.push(`opaque=${quoteDigestValue(opaque)}`);
  }
  return `Digest ${fields.join(", ")}`;
}

async function digestHttpRequest(options: {
  host: string;
  port: number;
  method: string;
  requestPath: string;
  username: string;
  password: string;
  headers?: Record<string, string>;
  body?: Buffer;
  timeoutMs?: number;
  maxBytes?: number;
}): Promise<HttpResponseData> {
  if (!options.username || /[\r\n\0:"]/.test(options.username) || options.username.length > 64) {
    throw new Error("Invalid developer username");
  }
  // Resolve & pin ONCE so both the 401 probe and authenticated request always talk to the exact same LAN IP.
  const pinnedIp = await resolveLanHost(options.host);
  // Step 1: unauthenticated probe with the SAME method (no body, no credentials) to obtain the challenge.
  const probe = await httpRequest({
    host: options.host,
    pinnedIp,
    port: options.port,
    method: options.method,
    requestPath: options.requestPath,
    timeoutMs: options.timeoutMs ?? 8000,
    maxBytes: options.method === "GET" ? options.maxBytes : 256 * 1024,
  });

  if (probe.statusCode !== 401) {
    if (options.method === "GET" || !options.body) {
      return probe;
    }
    // Device did not ask for auth: send the real request (with its body) once, still without credentials.
    return httpRequest({
      host: options.host,
      pinnedIp,
      port: options.port,
      method: options.method,
      requestPath: options.requestPath,
      headers: options.headers,
      body: options.body,
      timeoutMs: options.timeoutMs ?? 15000,
      maxBytes: options.maxBytes,
    });
  }

  const wwwAuth = pickDigestChallenge(probe.rawHeaders, probe.headers["www-authenticate"]);
  if (!wwwAuth) {
    throw new Error("Device did not return a valid HTTP Digest authentication challenge");
  }
  const challenge = parseDigestChallenge(wwwAuth);
  const authHeader = buildDigestAuthHeader({
    username: options.username,
    password: options.password,
    method: options.method,
    uri: options.requestPath,
    challenge,
    body: options.body,
  });

  const res = await httpRequest({
    host: options.host,
    pinnedIp,
    port: options.port,
    method: options.method,
    requestPath: options.requestPath,
    headers: { ...(options.headers || {}), Authorization: authHeader },
    body: options.body,
    timeoutMs: options.timeoutMs ?? 15000,
    maxBytes: options.maxBytes,
  });
  if (res.statusCode === 401) {
    throw new Error("Device rejected the developer credentials (HTTP 401). Check the developer username/password.");
  }
  return res;
}

/** Strips characters that could break out of a multipart header (quotes, CR/LF, NUL, backslash). */
function sanitizeMultipartToken(value: string, fallback: string, maxLen = 128): string {
  const clean = String(value || "")
    .replace(/[\r\n\0"\\]/g, "")
    .trim()
    .slice(0, maxLen);
  return clean || fallback;
}

function buildMultipartForm(
  fields: Array<{ name: string; value: string }>,
  file?: { name: string; filename: string; contentType: string; data: Buffer }
): { contentType: string; body: Buffer } {
  const boundary = `----RokuKitBoundary${crypto.randomBytes(8).toString("hex")}`;
  const chunks: Buffer[] = [];

  for (const field of fields) {
    const value = String(field.value).replace(/[\r\n\0]/g, " ");
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${sanitizeMultipartToken(field.name, "field")}"\r\n\r\n${value}\r\n`,
        "utf8"
      )
    );
  }
  if (file) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${sanitizeMultipartToken(file.name, "archive")}"; filename="${sanitizeMultipartToken(file.filename, "channel.zip")}"\r\nContent-Type: ${sanitizeMultipartToken(file.contentType, "application/octet-stream")}\r\n\r\n`,
        "utf8"
      )
    );
    chunks.push(file.data);
    chunks.push(Buffer.from("\r\n", "utf8"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, "utf8"));

  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat(chunks),
  };
}

function extractXmlTag(xml: string, tag: string): string {
  const m = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)</${tag}>`, "i"));
  return m ? decodeXml(m[1]).trim() : "";
}
/** "Kid&apos;s Room" is Kid's Room. */
function decodeXml(text: string): string {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  return text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(amp|lt|gt|quot|apos));/gi, (all, hex, dec, name) => {
    if (name) return named[name.toLowerCase()];
    const code = hex ? parseInt(hex, 16) : Number(dec);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}

/** Asks every found device what it is, all at once. One that does not answer stays in the list as it was. */
export async function describeDevices(devices: readonly DiscoveredRokuDevice[], options: { localNames?: boolean } = {}): Promise<DiscoveredRokuDevice[]> {
  return Promise.all(
    devices.map(async (d) => {
      const info = await getDeviceInfo(d.ip, d.port, { ...options, timeoutMs: 3000 });
      if (!info.ok) return d;
      const { modelName, modelNumber, softwareVersion, developerEnabled, isTv, deviceName } = info;
      return { ...d, modelName, modelNumber, softwareVersion, developerEnabled, isTv, ...(deviceName ? { deviceName } : {}) };
    })
  );
}

/** This computer's addresses in its networks. Windows would otherwise ask only one of them, often a virtual adapter's. */
function lanAddresses(): string[] {
  const out = Object.values(os.networkInterfaces()).flatMap((list) => (list ?? []).filter((a) => a.family === "IPv4" && !a.internal).map((a) => a.address));
  return out.length ? out : ["0.0.0.0"];
}

export async function discoverRokuDevices(timeoutMs = 2500): Promise<DiscoveredRokuDevice[]> {
  const safeTimeout = Math.max(300, Math.min(10000, timeoutMs));
  const devices = new Map<string, DiscoveredRokuDevice>();

  return new Promise((resolve) => {
    const sockets = new Set<dgram.Socket>();
    let closed = false;

    const drop = (socket: dgram.Socket) => {
      if (!sockets.delete(socket)) return;
      try {
        socket.close();
      } catch {
        // ignore close errors
      }
    };
    const finish = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      for (const s of [...sockets]) drop(s);
      resolve(Array.from(devices.values()));
    };
    const timer = setTimeout(finish, safeTimeout);

    const hear = (msg: Buffer, rinfo: dgram.RemoteInfo) => {
      const text = msg.toString("utf8");
      if (!/roku:ecp/i.test(text) && !/Roku/i.test(text)) {
        return;
      }
      const locMatch = text.match(/^LOCATION:\s*(.+)$/im);
      const srvMatch = text.match(/^SERVER:\s*(.+)$/im);
      const location = locMatch ? locMatch[1].trim() : `http://${rinfo.address}:8060/`;
      let ip = rinfo.address;
      let port = 8060;
      try {
        const parsed = new URL(location);
        // LOCATION must point at the responder itself; a spoofed LOCATION to another host is ignored.
        const locHost = validateLanHost(parsed.hostname.replace(/^\[|\]$/g, ""));
        ip = validateLanHost(rinfo.address);
        if (locHost !== ip) {
          throw new Error("LOCATION host mismatch");
        }
        port = validatePort(Number(parsed.port) || 8060, "ECP port");
      } catch {
        port = 8060;
        try {
          ip = validateLanHost(rinfo.address);
        } catch {
          return;
        }
      }
      if (!devices.has(ip)) {
        devices.set(ip, {
          ip,
          port,
          location: `http://${ip}:${port}/`,
          server: redactSecrets((srvMatch ? srvMatch[1].trim() : "Roku ECP").slice(0, 128), []),
        });
      }
    };

    const probe = Buffer.from(
      [
        "M-SEARCH * HTTP/1.1",
        "Host: 239.255.255.250:1900",
        'Man: "ssdp:discover"',
        "ST: roku:ecp",
        "MX: 2",
        "",
        "",
      ].join("\r\n"),
      "utf8"
    );

    for (const address of lanAddresses()) {
      const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
      sockets.add(socket);
      // One adapter that is down must not end the search on the others.
      socket.on("error", () => {
        drop(socket);
        if (!sockets.size) finish();
      });
      socket.on("message", hear);
      const ask = () => {
        if (sockets.has(socket)) socket.send(probe, 0, probe.length, 1900, "239.255.255.250", () => {});
      };
      socket.bind(0, address, () => {
        try {
          if (address !== "0.0.0.0") socket.setMulticastInterface(address);
        } catch {
          // the default interface then
        }
        ask();
        // UDP gets lost, on Wi-Fi above all: ask again while there is time for an answer.
        setTimeout(ask, Math.min(600, safeTimeout / 3));
      });
    }
  });
}

/**
 * What a device says about itself. Serial numbers, MAC addresses and ids are never returned. The name its owner gave it is
 * personal as well: it is returned only with `localNames`, for a screen on this computer, and never over MCP.
 */
export async function getDeviceInfo(host: string, port = 8060, options: { localNames?: boolean; timeoutMs?: number } = {}): Promise<DeviceInfoResult> {
  try {
    const safeHost = validateLanHost(host);
    const safePort = validatePort(port, "ECP port");
    const res = await httpRequest({
      host: safeHost,
      port: safePort,
      method: "GET",
      requestPath: "/query/device-info",
      timeoutMs: options.timeoutMs ?? 6000,
      maxBytes: 256 * 1024,
    });
    if (res.statusCode < 200 || res.statusCode >= 300) {
      return {
        ok: false,
        host: safeHost,
        port: safePort,
        friendlyName: "",
        modelName: "",
        modelNumber: "",
        softwareVersion: "",
        uiResolution: "",
        developerEnabled: false,
        isTv: false,
        error: `ECP /query/device-info returned HTTP ${res.statusCode}`,
      };
    }
    const xml = res.body.toString("utf8");
    const swVer = extractXmlTag(xml, "software-version");
    const swBuild = extractXmlTag(xml, "software-build");
    const ownName = options.localNames
      ? (extractXmlTag(xml, "user-device-name") || extractXmlTag(xml, "friendly-device-name")).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 80)
      : "";
    return {
      ok: true,
      host: safeHost,
      port: safePort,
      ...(ownName ? { deviceName: ownName } : {}),
      friendlyName: extractXmlTag(xml, "friendly-model-name") || extractXmlTag(xml, "model-name") || "Roku Device",
      modelName: extractXmlTag(xml, "model-name") || "Unknown Model",
      modelNumber: extractXmlTag(xml, "model-number") || "",
      softwareVersion: swBuild ? `${swVer}.${swBuild}` : swVer,
      uiResolution: extractXmlTag(xml, "ui-resolution") || "1080p",
      developerEnabled: extractXmlTag(xml, "developer-enabled").toLowerCase() === "true",
      isTv: extractXmlTag(xml, "is-tv").toLowerCase() === "true",
    };
  } catch (err) {
    return {
      ok: false,
      host,
      port,
      friendlyName: "",
      modelName: "",
      modelNumber: "",
      softwareVersion: "",
      uiResolution: "",
      developerEnabled: false,
      isTv: false,
      error: redactSecrets(err instanceof Error ? err.message : String(err), []),
    };
  }
}

/** Newer Roku OS versions refuse remote control over the network until the owner allows it. */
function ecpRefusal(status: number): string {
  return status === 403 ? "HTTP 403: the Roku refuses network control. On the Roku, open Settings > System > Advanced system settings > Control by mobile apps and allow network access." : `HTTP ${status}`;
}

/** What the installer page says went wrong, for example "Install Failure: Compilation Failed." */
function installFailure(html: string): string {
  const m = /Install Failure:?[^<'"\r\n]*/i.exec(html) ?? /(?:Failed|Error):[^<'"\r\n]*/i.exec(html);
  return m ? decodeXml(m[0]).trim().slice(0, 300) : "";
}

export async function sendDeviceKeypress(host: string, key: string, port = 8060): Promise<DeviceActionResult> {
  try {
    const safeHost = validateLanHost(host);
    const safePort = validatePort(port, "ECP port");
    const safeKey = normalizeEcpKey(key);
    const res = await httpRequest({
      host: safeHost,
      port: safePort,
      method: "POST",
      requestPath: ecpKeypressPath(safeKey),
      timeoutMs: 5000,
    });
    const ok = res.statusCode >= 200 && res.statusCode < 300;
    return {
      ok,
      action: "keypress",
      host: safeHost,
      statusCode: res.statusCode,
      message: ok ? `Sent key '${safeKey}' to ${safeHost}` : `Keypress '${safeKey}' failed (HTTP ${res.statusCode})`,
      error: ok ? undefined : ecpRefusal(res.statusCode),
    };
  } catch (err) {
    return {
      ok: false,
      action: "keypress",
      host,
      message: "Keypress failed",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function launchDeviceChannel(options: {
  host: string;
  port?: number;
  appId?: string;
  contentId?: string;
  mediaType?: string;
}): Promise<DeviceActionResult> {
  try {
    const safeHost = validateLanHost(options.host);
    const safePort = validatePort(options.port ?? 8060, "ECP port");
    const appId = (options.appId || "dev").trim();
    if (!/^[a-zA-Z0-9_-]{1,32}$/.test(appId)) {
      throw new Error(`Invalid app ID: ${appId}`);
    }
    const qs = new URLSearchParams();
    if (options.contentId) qs.set("contentId", String(options.contentId).slice(0, 512));
    if (options.mediaType) qs.set("mediaType", String(options.mediaType).slice(0, 64));
    const query = qs.toString();
    const requestPath = `/launch/${appId}${query ? `?${query}` : ""}`;

    const res = await httpRequest({
      host: safeHost,
      port: safePort,
      method: "POST",
      requestPath,
      timeoutMs: 6000,
    });
    const ok = res.statusCode >= 200 && res.statusCode < 300;
    return {
      ok,
      action: "launch",
      host: safeHost,
      statusCode: res.statusCode,
      message: ok ? `Launched channel '${appId}' on ${safeHost}` : `Launch failed (HTTP ${res.statusCode})`,
      error: ok ? undefined : ecpRefusal(res.statusCode),
    };
  } catch (err) {
    return {
      ok: false,
      action: "launch",
      host: options.host,
      message: "Launch failed",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function installChannelOnDevice(options: {
  host: string;
  port?: number;
  zipPath: string;
  username?: string;
  password: string;
}): Promise<DeviceActionResult> {
  const password = options.password || process.env.ROKUKIT_DEV_PASSWORD || "";
  try {
    const safeHost = validateLanHost(options.host);
    const safePort = validatePort(options.port ?? 80, "Developer installer port");
    if (!password) {
      throw new Error("Roku developer password is required (pass --password or set ROKUKIT_DEV_PASSWORD)");
    }
    const resolvedZip = path.resolve(options.zipPath);
    if (!fs.existsSync(resolvedZip) || !fs.statSync(resolvedZip).isFile()) {
      throw new Error(`Channel zip file not found: ${path.basename(resolvedZip)}`);
    }
    if (!resolvedZip.toLowerCase().endsWith(".zip")) {
      throw new Error("Sideload archive must be a .zip file");
    }
    const zipSize = fs.statSync(resolvedZip).size;
    if (zipSize > 64 * 1024 * 1024) {
      throw new Error(`Channel zip is too large to sideload (${zipSize} bytes)`);
    }
    const zipData = fs.readFileSync(resolvedZip);
    if (zipData.length < 4 || zipData.readUInt32LE(0) !== 0x04034b50) {
      throw new Error("Sideload archive is not a valid zip file");
    }
    const form = buildMultipartForm([{ name: "mysubmit", value: "Install" }], {
      name: "archive",
      filename: path.basename(resolvedZip),
      contentType: "application/zip",
      data: zipData,
    });

    const res = await digestHttpRequest({
      host: safeHost,
      port: safePort,
      method: "POST",
      requestPath: "/plugin_install",
      username: options.username || "rokudev",
      password,
      headers: { "Content-Type": form.contentType },
      body: form.body,
      timeoutMs: 25000,
    });

    const text = redactSecrets(res.body.toString("utf8"), [password]);
    const ok = res.statusCode >= 200 && res.statusCode < 300 && !/Install Failure/i.test(text);
    return {
      ok,
      action: "install",
      host: safeHost,
      statusCode: res.statusCode,
      message: ok
        ? /Identical to previous version/i.test(text)
          ? `${path.basename(resolvedZip)} is identical to the version already on ${safeHost}`
          : `Installed ${path.basename(resolvedZip)} (${zipData.length} bytes) onto ${safeHost}`
        : `Install rejected by device (HTTP ${res.statusCode})`,
      error: ok ? undefined : installFailure(text) || `HTTP ${res.statusCode}`,
    };
  } catch (err) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err), [password]);
    return {
      ok: false,
      action: "install",
      host: options.host,
      message: "Sideload failed",
      error: msg,
    };
  }
}

export async function captureDeviceScreenshot(options: {
  host: string;
  port?: number;
  outPath: string;
  username?: string;
  password: string;
}): Promise<DeviceActionResult> {
  const password = options.password || process.env.ROKUKIT_DEV_PASSWORD || "";
  try {
    const safeHost = validateLanHost(options.host);
    const safePort = validatePort(options.port ?? 80, "Developer installer port");
    if (!password) {
      throw new Error("Roku developer password is required");
    }

    const form = buildMultipartForm([
      { name: "mysubmit", value: "Screenshot" },
      { name: "passwd", value: "" },
    ]);

    const inspectRes = await digestHttpRequest({
      host: safeHost,
      port: safePort,
      method: "POST",
      requestPath: "/plugin_inspect",
      username: options.username || "rokudev",
      password,
      headers: { "Content-Type": form.contentType },
      body: form.body,
      timeoutMs: 15000,
    });

    if (inspectRes.statusCode < 200 || inspectRes.statusCode >= 300) {
      throw new Error(`Device /plugin_inspect returned HTTP ${inspectRes.statusCode}`);
    }

    const html = inspectRes.body.toString("utf8");
    const imgMatch = html.match(/src=["'](\/?pkgs\/dev\.(?:png|jpg|jpeg)[^"']*)["']/i);
    const imgPath = imgMatch
      ? imgMatch[1].startsWith("/")
        ? imgMatch[1]
        : `/${imgMatch[1]}`
      : "/pkgs/dev.jpg";
    if (!/^\/pkgs\/dev\.(?:png|jpe?g)(?:\?[A-Za-z0-9=&._-]*)?$/i.test(imgPath)) {
      throw new Error("Device returned an unexpected screenshot path");
    }

    const imgRes = await digestHttpRequest({
      host: safeHost,
      port: safePort,
      method: "GET",
      requestPath: imgPath,
      username: options.username || "rokudev",
      password,
      timeoutMs: 15000,
    });

    if (imgRes.statusCode < 200 || imgRes.statusCode >= 300 || imgRes.body.length === 0) {
      throw new Error(`Failed to fetch screenshot from ${imgPath} (HTTP ${imgRes.statusCode})`);
    }

    const resolvedOut = assertSafeOutputPath(options.outPath);
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    fs.writeFileSync(resolvedOut, imgRes.body);

    return {
      ok: true,
      action: "screenshot",
      host: safeHost,
      statusCode: imgRes.statusCode,
      outputPath: resolvedOut,
      bytesWritten: imgRes.body.length,
      message: `Saved device screenshot (${imgRes.body.length} bytes) to ${path.basename(resolvedOut)}`,
    };
  } catch (err) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err), [password]);
    return {
      ok: false,
      action: "screenshot",
      host: options.host,
      message: "Device screenshot failed",
      error: msg,
    };
  }
}

export async function packageChannelOnDevice(options: {
  host: string;
  port?: number;
  appName: string;
  username?: string;
  password: string;
  signingPassword: string;
  outPath: string;
}): Promise<DeviceActionResult> {
  const password = options.password || process.env.ROKUKIT_DEV_PASSWORD || "";
  const signingPassword = options.signingPassword || process.env.ROKUKIT_SIGNING_PASSWORD || "";
  try {
    const safeHost = validateLanHost(options.host);
    const safePort = validatePort(options.port ?? 80, "Developer installer port");
    if (!password) {
      throw new Error("Roku developer password is required");
    }
    if (!signingPassword) {
      throw new Error("Hardware signing password is required");
    }

    const form = buildMultipartForm([
      { name: "mysubmit", value: "Package" },
      { name: "app_name", value: sanitizeMultipartToken(options.appName, "RokuChannel", 64) },
      { name: "passwd", value: signingPassword },
      { name: "pkg_time", value: String(Date.now()) },
    ]);

    const pkgRes = await digestHttpRequest({
      host: safeHost,
      port: safePort,
      method: "POST",
      requestPath: "/plugin_package",
      username: options.username || "rokudev",
      password,
      headers: { "Content-Type": form.contentType },
      body: form.body,
      timeoutMs: 25000,
    });

    if (pkgRes.statusCode < 200 || pkgRes.statusCode >= 300) {
      throw new Error(`Device /plugin_package returned HTTP ${pkgRes.statusCode}`);
    }

    const html = pkgRes.body.toString("utf8");
    const linkMatch = html.match(/href=["'](\/?pkgs\/[^"']+\.pkg)["']/i);
    if (!linkMatch) {
      throw new Error("Device did not return a downloadable signed .pkg link");
    }
    const pkgPath = linkMatch[1].startsWith("/") ? linkMatch[1] : `/${linkMatch[1]}`;
    if (!/^\/pkgs\/[A-Za-z0-9._-]+\.pkg$/.test(pkgPath) || pkgPath.includes("..")) {
      throw new Error("Device returned an unexpected package download path");
    }

    const downloadRes = await digestHttpRequest({
      host: safeHost,
      port: safePort,
      method: "GET",
      requestPath: pkgPath,
      username: options.username || "rokudev",
      password,
      timeoutMs: 25000,
      maxBytes: 128 * 1024 * 1024,
    });

    if (downloadRes.statusCode < 200 || downloadRes.statusCode >= 300 || downloadRes.body.length === 0) {
      throw new Error(`Failed to download signed package from ${pkgPath} (HTTP ${downloadRes.statusCode})`);
    }

    const resolvedOut = assertSafeOutputPath(options.outPath);
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    fs.writeFileSync(resolvedOut, downloadRes.body);

    return {
      ok: true,
      action: "package",
      host: safeHost,
      statusCode: downloadRes.statusCode,
      outputPath: resolvedOut,
      bytesWritten: downloadRes.body.length,
      message: `Downloaded hardware-signed package (${downloadRes.body.length} bytes) to ${path.basename(resolvedOut)}`,
    };
  } catch (err) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err), [password, signingPassword]);
    return {
      ok: false,
      action: "package",
      host: options.host,
      message: "Hardware package signing failed",
      error: msg,
    };
  }
}

export async function readDeviceTelnetLogs(options: {
  host: string;
  port?: number;
  durationMs?: number;
  maxLines?: number;
  maxBytes?: number;
  connectTimeoutMs?: number;
}): Promise<DeviceActionResult> {
  let safeHost: string;
  let safePort: number;
  try {
    safeHost = await resolveLanHost(options.host);
    safePort = validatePort(options.port ?? 8085, "Telnet debug port");
  } catch (err) {
    return {
      ok: false,
      action: "logs",
      host: options.host,
      message: "Invalid device host/port",
      lines: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const durationMs = Math.max(200, Math.min(30000, options.durationMs ?? 3000));
  const maxLines = Math.max(1, Math.min(2000, options.maxLines ?? 200));
  const maxBytes = Math.max(1024, Math.min(512 * 1024, options.maxBytes ?? 65536));
  const connectTimeoutMs = Math.max(500, Math.min(10000, options.connectTimeoutMs ?? 4000));

  return new Promise((resolve) => {
    const socket = new net.Socket();
    const lines: string[] = [];
    let buffer = "";
    let totalBytes = 0;
    let truncated = false;
    let settled = false;
    let connected = false;

    const finish = (ok: boolean, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      clearTimeout(durationTimer);
      if (buffer.trim().length > 0 && lines.length < maxLines) {
        lines.push(redactSecrets(buffer.trimEnd(), []));
      }
      try {
        socket.destroy();
      } catch {
        // ignore
      }
      resolve({
        ok,
        action: "logs",
        host: safeHost,
        message: ok
          ? `Captured ${lines.length} debug log line(s) from ${safeHost}:${safePort}`
          : error || "Telnet log stream failed",
        lines,
        truncated,
        error,
      });
    };

    const connectTimer = setTimeout(() => {
      if (!connected) {
        finish(false, `Timed out connecting to Telnet console ${safeHost}:${safePort}`);
      }
    }, connectTimeoutMs);

    // The time to listen starts when there is somebody to listen to: a device that never answered is no quiet log.
    let durationTimer: NodeJS.Timeout | undefined;

    socket.on("connect", () => {
      connected = true;
      clearTimeout(connectTimer);
      durationTimer = setTimeout(() => finish(true), durationMs);
    });

    socket.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        truncated = true;
        finish(true);
        return;
      }
      buffer += chunk.toString("utf8");
      if (buffer.length > 16384 && !/\n/.test(buffer)) {
        // Single over-long line: cap it instead of buffering unbounded text
        buffer = buffer.slice(0, 16384);
      }
      const parts = buffer.split(/\r?\n/);
      buffer = parts.pop() ?? "";
      for (const p of parts) {
        const clean = redactSecrets(p.replace(/\x1b\[[0-9;]*m/g, ""), []);
        lines.push(clean);
        if (lines.length >= maxLines) {
          truncated = true;
          finish(true);
          return;
        }
      }
    });

    socket.on("end", () => finish(true));
    socket.on("close", () => {
      if (!settled) finish(connected, connected ? undefined : `Connection closed by ${safeHost}:${safePort}`);
    });
    socket.on("error", (err) => {
      finish(false, err.message);
    });

    socket.setNoDelay(true);
    socket.connect({ port: safePort, host: safeHost });
  });
}
