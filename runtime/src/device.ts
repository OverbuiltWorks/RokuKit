import * as crypto from "crypto";
import * as dgram from "dgram";
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as path from "path";
import { redactSecrets, validateLanHost, validatePort } from "./security";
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

export function normalizeEcpKey(rawKey: string): string {
  const trimmed = (rawKey || "").trim();
  if (!trimmed) {
    throw new Error("Remote key is required");
  }
  if (/^Lit_[A-Za-z0-9%._~-]{1,6}$/.test(trimmed)) {
    return trimmed;
  }
  if (ALLOWED_ECP_KEYS.has(trimmed)) {
    return trimmed;
  }
  const alias = KEY_ALIASES[trimmed.toLowerCase()];
  if (alias) {
    return alias;
  }
  throw new Error(`Unsupported Roku ECP key: ${rawKey}`);
}

interface HttpResponseData {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function httpRequest(options: {
  host: string;
  port: number;
  method: string;
  requestPath: string;
  headers?: Record<string, string>;
  body?: Buffer;
  timeoutMs?: number;
  maxBytes?: number;
}): Promise<HttpResponseData> {
  const safeHost = validateLanHost(options.host);
  const safePort = validatePort(options.port, "HTTP port");
  const timeoutMs = options.timeoutMs ?? 8000;
  const maxBytes = options.maxBytes ?? 16 * 1024 * 1024;

  return new Promise((resolve, reject) => {
    const reqHeaders: Record<string, string | number> = {
      ...(options.headers || {}),
    };
    if (options.body && reqHeaders["Content-Length"] === undefined) {
      reqHeaders["Content-Length"] = options.body.length;
    }

    const req = http.request(
      {
        hostname: safeHost,
        port: safePort,
        method: options.method,
        path: options.requestPath,
        headers: reqHeaders,
        timeout: timeoutMs,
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
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error(`Request to ${safeHost}:${safePort}${options.requestPath} timed out after ${timeoutMs}ms`));
    });
    req.on("error", (err) => reject(err));
    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

function md5Hex(input: string): string {
  return crypto.createHash("md5").update(input).digest("hex");
}

function parseDigestChallenge(header: string): Record<string, string> {
  const out: Record<string, string> = {};
  const stripped = header.replace(/^Digest\s+/i, "");
  const regex = /([a-zA-Z0-9_-]+)=(?:"([^"]*)"|([^,\s]*))/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(stripped)) !== null) {
    out[m[1].toLowerCase()] = m[2] !== undefined ? m[2] : m[3];
  }
  return out;
}

function buildDigestAuthHeader(params: {
  username: string;
  password: string;
  method: string;
  uri: string;
  challenge: Record<string, string>;
}): string {
  const realm = params.challenge.realm || "";
  const nonce = params.challenge.nonce || "";
  const opaque = params.challenge.opaque;
  const qopRaw = params.challenge.qop || "";
  const qopChoices = qopRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const qop = qopChoices.includes("auth") ? "auth" : qopChoices[0] || "";

  const ha1 = md5Hex(`${params.username}:${realm}:${params.password}`);
  const ha2 = md5Hex(`${params.method.toUpperCase()}:${params.uri}`);
  const nc = "00000001";
  const cnonce = crypto.randomBytes(8).toString("hex");

  const response = qop
    ? md5Hex(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`)
    : md5Hex(`${ha1}:${nonce}:${ha2}`);

  const fields: string[] = [
    `username="${params.username}"`,
    `realm="${realm}"`,
    `nonce="${nonce}"`,
    `uri="${params.uri}"`,
    `response="${response}"`,
  ];
  if (qop) {
    fields.push(`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`);
  }
  if (opaque) {
    fields.push(`opaque="${opaque}"`);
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
}): Promise<HttpResponseData> {
  // Step 1: Probe challenge without leaking credentials (HEAD/GET or empty probe on same path)
  const challengeRes = await httpRequest({
    host: options.host,
    port: options.port,
    method: options.method === "GET" ? "GET" : "HEAD",
    requestPath: options.requestPath,
    timeoutMs: options.timeoutMs ?? 8000,
  });

  if (challengeRes.statusCode !== 401) {
    if (options.method === "GET") {
      return challengeRes;
    }
    // Retry probe with POST empty if server only challenges on POST
    const postProbe = await httpRequest({
      host: options.host,
      port: options.port,
      method: options.method,
      requestPath: options.requestPath,
      timeoutMs: options.timeoutMs ?? 8000,
    });
    if (postProbe.statusCode !== 401) {
      return postProbe;
    }
    const wwwAuth2 = String(postProbe.headers["www-authenticate"] || "");
    const challenge2 = parseDigestChallenge(wwwAuth2);
    const authHeader2 = buildDigestAuthHeader({
      username: options.username,
      password: options.password,
      method: options.method,
      uri: options.requestPath,
      challenge: challenge2,
    });
    return httpRequest({
      host: options.host,
      port: options.port,
      method: options.method,
      requestPath: options.requestPath,
      headers: { ...(options.headers || {}), Authorization: authHeader2 },
      body: options.body,
      timeoutMs: options.timeoutMs ?? 15000,
    });
  }

  const wwwAuth = String(challengeRes.headers["www-authenticate"] || "");
  if (!/^Digest\s+/i.test(wwwAuth)) {
    throw new Error("Device did not return a valid HTTP Digest authentication challenge");
  }
  const challenge = parseDigestChallenge(wwwAuth);
  const authHeader = buildDigestAuthHeader({
    username: options.username,
    password: options.password,
    method: options.method,
    uri: options.requestPath,
    challenge,
  });

  return httpRequest({
    host: options.host,
    port: options.port,
    method: options.method,
    requestPath: options.requestPath,
    headers: { ...(options.headers || {}), Authorization: authHeader },
    body: options.body,
    timeoutMs: options.timeoutMs ?? 15000,
  });
}

function buildMultipartForm(
  fields: Array<{ name: string; value: string }>,
  file?: { name: string; filename: string; contentType: string; data: Buffer }
): { contentType: string; body: Buffer } {
  const boundary = `----RokuKitBoundary${crypto.randomBytes(8).toString("hex")}`;
  const chunks: Buffer[] = [];

  for (const field of fields) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${field.name}"\r\n\r\n${field.value}\r\n`,
        "utf8"
      )
    );
  }
  if (file) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${file.name}"; filename="${file.filename}"\r\nContent-Type: ${file.contentType}\r\n\r\n`,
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
  const m = xml.match(new RegExp(`<${tag}[^>]*>([^<]*)</${tag}>`, "i"));
  return m ? m[1].trim() : "";
}

export async function discoverRokuDevices(timeoutMs = 2500): Promise<DiscoveredRokuDevice[]> {
  const safeTimeout = Math.max(300, Math.min(10000, timeoutMs));
  const devices = new Map<string, DiscoveredRokuDevice>();

  return new Promise((resolve) => {
    const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
    let closed = false;

    const finish = () => {
      if (closed) return;
      closed = true;
      try {
        socket.close();
      } catch {
        // ignore close errors
      }
      resolve(Array.from(devices.values()));
    };

    const timer = setTimeout(finish, safeTimeout);

    socket.on("error", () => {
      clearTimeout(timer);
      finish();
    });

    socket.on("message", (msg, rinfo) => {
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
        ip = validateLanHost(parsed.hostname);
        port = Number(parsed.port) || 8060;
      } catch {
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
          location,
          server: srvMatch ? srvMatch[1].trim() : "Roku ECP",
        });
      }
    });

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

    socket.bind(0, () => {
      try {
        socket.send(probe, 0, probe.length, 1900, "239.255.255.250");
      } catch {
        clearTimeout(timer);
        finish();
      }
    });
  });
}

export async function getDeviceInfo(host: string, port = 8060): Promise<DeviceInfoResult> {
  try {
    const safeHost = validateLanHost(host);
    const safePort = validatePort(port, "ECP port");
    const res = await httpRequest({
      host: safeHost,
      port: safePort,
      method: "GET",
      requestPath: "/query/device-info",
      timeoutMs: 6000,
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
    return {
      ok: true,
      host: safeHost,
      port: safePort,
      friendlyName: extractXmlTag(xml, "friendly-device-name") || extractXmlTag(xml, "user-device-name") || "Roku Device",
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
      error: err instanceof Error ? err.message : String(err),
    };
  }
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
      requestPath: `/keypress/${encodeURIComponent(safeKey)}`,
      timeoutMs: 5000,
    });
    const ok = res.statusCode >= 200 && res.statusCode < 300;
    return {
      ok,
      action: "keypress",
      host: safeHost,
      statusCode: res.statusCode,
      message: ok ? `Sent key '${safeKey}' to ${safeHost}` : `Keypress '${safeKey}' failed (HTTP ${res.statusCode})`,
      error: ok ? undefined : `HTTP ${res.statusCode}`,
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
    if (options.contentId) qs.set("contentId", options.contentId);
    if (options.mediaType) qs.set("mediaType", options.mediaType);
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
      error: ok ? undefined : `HTTP ${res.statusCode}`,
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
    if (!fs.existsSync(resolvedZip)) {
      throw new Error(`Channel zip file not found: ${resolvedZip}`);
    }
    const zipData = fs.readFileSync(resolvedZip);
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
        ? `Installed ${path.basename(resolvedZip)} (${zipData.length} bytes) onto ${safeHost}`
        : `Install rejected by device (HTTP ${res.statusCode})`,
      error: ok ? undefined : `HTTP ${res.statusCode}`,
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

    const resolvedOut = path.resolve(options.outPath);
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
      { name: "app_name", value: options.appName || "RokuChannel" },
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

    const downloadRes = await digestHttpRequest({
      host: safeHost,
      port: safePort,
      method: "GET",
      requestPath: pkgPath,
      username: options.username || "rokudev",
      password,
      timeoutMs: 25000,
    });

    if (downloadRes.statusCode < 200 || downloadRes.statusCode >= 300 || downloadRes.body.length === 0) {
      throw new Error(`Failed to download signed package from ${pkgPath} (HTTP ${downloadRes.statusCode})`);
    }

    const resolvedOut = path.resolve(options.outPath);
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
    safeHost = validateLanHost(options.host);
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

    const durationTimer = setTimeout(() => {
      finish(true);
    }, durationMs);

    socket.on("connect", () => {
      connected = true;
      clearTimeout(connectTimer);
    });

    socket.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        truncated = true;
        finish(true);
        return;
      }
      buffer += chunk.toString("utf8");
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

    socket.connect(safePort, safeHost);
  });
}
