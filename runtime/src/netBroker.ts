import { execFile } from "child_process";
import * as dgram from "dgram";
import * as dns from "dns";
import * as http from "http";
import * as net from "net";
import { findOnPath } from "./security";

/**
 * The only way out for a simulated channel. Off by default: every request fails as on a TV without a network. Switched on, it
 * reaches this computer and nothing else, so a channel under test cannot touch the LAN, a cloud metadata address or the
 * internet. Addresses such as https://api.example.com can be mapped to a server on this computer.
 */
export interface LocalNetOptions {
  /** Loopback connections allowed. */
  allowLocal: boolean;
  /** Host name -> "http://127.0.0.1:port". */
  mapHosts?: Record<string, string>;
}

export const LOCAL_ONLY = "RokuKit simulator: only this computer can be reached (use --allow-local-net, and --map-host for other names)";
const MAX_BODY = 16 * 1024 * 1024;

export const isLoopback = (host: string): boolean => {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || (net.isIP(h) === 4 && h.startsWith("127."));
};

const isLoopbackIp = (address: string): boolean => {
  const ip = address.toLowerCase().replace(/^\[|\]$/g, "");
  return ip === "::1" || (net.isIP(ip) === 4 && ip.startsWith("127."));
};

const loopbackLookup: net.LookupFunction = (hostname, options, callback) => {
  const opts = typeof options === "number" ? { family: options } : { ...options };
  const cb = callback as (...args: unknown[]) => void;
  dns.lookup(hostname, opts as dns.LookupOptions, (err, address, family) => {
    if (err) return cb(err);
    if (Array.isArray(address)) {
      if (!address.length || address.some((a) => !isLoopbackIp(a.address))) {
        const refused = new Error(LOCAL_ONLY) as NodeJS.ErrnoException;
        refused.code = "ECONNREFUSED";
        return cb(refused);
      }
      return cb(null, address);
    }
    if (!isLoopbackIp(address)) {
      const refused = new Error(LOCAL_ONLY) as NodeJS.ErrnoException;
      refused.code = "ECONNREFUSED";
      return cb(refused);
    }
    return cb(null, address, family);
  });
};

function parseLoopbackOrigin(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" || !isLoopback(url.hostname) || url.username || url.password) return null;
  if ((url.pathname && url.pathname !== "/") || url.search || url.hash) return null;
  return url;
}

/** Accepts only http addresses on this computer as the target of a mapping. */
export function parseMapHost(text: string): [string, string] {
  const m = /^([a-z0-9.-]{1,253})=(.+)$/i.exec(text.trim());
  if (!m) throw new Error(`--map-host needs name=http://127.0.0.1:port, not '${text.slice(0, 80)}'`);
  const rawTarget = /^https?:\/\//i.test(m[2]) ? m[2] : `http://${m[2]}`;
  const url = parseLoopbackOrigin(rawTarget);
  if (!url) throw new Error(`--map-host may only point at this computer, not '${m[2].slice(0, 80)}'`);
  return [m[1].toLowerCase(), url.origin];
}

type Out = (e: Record<string, unknown>) => void;

/** Sends what is still on its way, then hangs up, also on somebody who never takes it. */
function hangUp(s: net.Socket): void {
  s.destroySoon();
  setTimeout(() => s.destroy(), 2000).unref();
}

export class NetBroker {
  private readonly requests = new Map<number, http.ClientRequest>();
  private readonly sockets = new Map<number, net.Socket>();
  private readonly servers = new Map<number, net.Server>();
  private readonly grams = new Map<number, dgram.Socket>();
  private nextCaller = 1_000_000;
  readonly seen: string[] = [];
  /** Code of the room the channel opened last (docs/PARTY-PROTOCOL.md), for virtual phones. */
  roomCode: string | null = null;

  constructor(private readonly opts: LocalNetOptions, private readonly out: Out) {}

  /** Where an address really goes, or null when it may not be reached. */
  resolve(raw: string): URL | null {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    if (!this.opts.allowLocal || !/^https?:$/.test(url.protocol) || url.username || url.password) return null;
    const mapped = this.opts.mapHosts?.[url.hostname.toLowerCase()];
    if (mapped) {
      const base = parseLoopbackOrigin(mapped);
      if (!base) return null;
      const target = new URL(base.origin);
      target.pathname = url.pathname;
      target.search = url.search;
      if (target.origin !== base.origin || target.protocol !== "http:" || !isLoopback(target.hostname)) return null;
      return target;
    }
    return url.protocol === "http:" && isLoopback(url.hostname) ? url : null;
  }

  handle(m: Record<string, any>): void {
    const id = m.id as number;
    switch (m.op) {
      case "http":
        this.http(id, m);
        break;
      case "http-cancel":
        this.requests.get(id)?.destroy();
        this.requests.delete(id);
        break;
      case "tcp-open":
        this.connect(id, String(m.host), Number(m.port));
        break;
      case "tcp-send":
        this.sockets.get(id)?.write(m.data);
        break;
      case "tcp-close": {
        const s = this.sockets.get(id);
        if (s) hangUp(s);
        this.sockets.delete(id);
        this.servers.get(id)?.close();
        this.servers.delete(id);
        break;
      }
      case "tcp-listen":
        this.listen(id, Number(m.port));
        break;
      case "udp-bind":
        this.bind(id, Number(m.port));
        break;
      case "udp-send":
        this.gram(id, String(m.host), Number(m.port), m.data);
        break;
      case "udp-close": {
        const s = this.grams.get(id);
        this.grams.delete(id);
        s?.close();
        break;
      }
    }
  }

  private http(id: number, m: Record<string, any>): void {
    const answer = (status: number, reason: string, headers: Record<string, string> = {}, body = Buffer.alloc(0)) => {
      if (!this.requests.has(id)) return;
      this.requests.delete(id);
      if (status === 201 && /\/api\/tv\/room$/.test(String(m.url))) {
        const code = /"code"\s*:\s*"([A-Z0-9]{3,8})"/.exec(body.toString("utf8"))?.[1];
        if (code) this.roomCode = code;
      }
      this.out({ id, k: "http", status, reason, headers, body: new Uint8Array(body) });
    };
    const url = this.resolve(String(m.url));
    const asked = `${m.method} ${String(m.url).split("?")[0]}`;
    if (this.seen.length < 2000) this.seen.push(asked);
    if (!url) {
      this.requests.set(id, null as unknown as http.ClientRequest);
      setImmediate(() => answer(-7, LOCAL_ONLY));
      return;
    }
    const method = typeof m.method === "string" && /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(m.method) ? m.method.toUpperCase() : "";
    if (!method) {
      this.requests.set(id, null as unknown as http.ClientRequest);
      setImmediate(() => answer(-3, "invalid HTTP method"));
      return;
    }
    const headers: Record<string, string> = {};
    if (m.headers && typeof m.headers === "object") {
      for (const [k, v] of Object.entries(m.headers as Record<string, unknown>)) {
        if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(k)) continue;
        const lower = k.toLowerCase();
        if (lower === "host" || (m.body && lower === "content-length")) continue;
        const val = String(v ?? "");
        if (/[\r\n\0]/.test(val)) continue;
        headers[k] = val;
      }
    }
    headers.host = url.host;
    if (m.body) headers["content-length"] = String(m.body.length);
    try {
      const req = http.request(url, { method, headers, timeout: 65000, lookup: loopbackLookup }, (res) => {
        const parts: Buffer[] = [];
        let size = 0;
        res.on("data", (d: Buffer) => {
          size += d.length;
          if (size > MAX_BODY) {
            answer(-27, "answer larger than 16 MB");
            req.destroy();
          } else parts.push(d);
        });
        res.on("end", () => answer(res.statusCode ?? 0, res.statusMessage ?? "", Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k, String(v)])), Buffer.concat(parts)));
        res.on("error", (e) => answer(-56, e.message));
      });
      // A server that switches to another protocol gives no answer a roUrlTransfer could use.
      req.on("upgrade", (res, socket) => {
        socket.destroy();
        answer(res.statusCode ?? 0, res.statusMessage ?? "");
      });
      req.on("timeout", () => {
        answer(-28, "timeout");
        req.destroy();
      });
      req.on("error", (e: NodeJS.ErrnoException) => answer(e.code === "ECONNREFUSED" ? -7 : -56, e.message));
      this.requests.set(id, req);
      req.end(m.body ? Buffer.from(m.body) : undefined);
    } catch (e) {
      this.requests.set(id, null as unknown as http.ClientRequest);
      answer(-3, (e as Error).message);
    }
  }

  private connect(id: number, host: string, port: number): void {
    const mapped = this.opts.mapHosts?.[host.toLowerCase()];
    const to = mapped ? parseLoopbackOrigin(mapped) : null;
    if (!this.opts.allowLocal || (mapped && !to) || (!to && !isLoopback(host)) || !Number.isInteger(port) || port < 1 || port > 65535) {
      setImmediate(() => this.out({ id, k: "fail", why: "refused" }));
      return;
    }
    const targetHost = to
      ? to.hostname.replace(/^\[|\]$/g, "")
      : host.toLowerCase() === "localhost"
        ? "127.0.0.1"
        : host.replace(/^\[|\]$/g, "");
    const targetPort = to ? (to.port ? Number(to.port) : 80) : port;
    if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
      setImmediate(() => this.out({ id, k: "fail", why: "refused" }));
      return;
    }
    this.own(id, net.connect({ host: targetHost, port: targetPort, lookup: loopbackLookup }), true);
  }
  private own(id: number, s: net.Socket, tell: boolean): void {
    const prev = this.sockets.get(id);
    if (prev && prev !== s) prev.destroy();
    this.sockets.set(id, s);
    s.setNoDelay(true);
    if (tell) s.on("connect", () => this.out({ id, k: "open" }));
    s.on("data", (d) => this.out({ id, k: "data", data: new Uint8Array(d) }));
    s.on("end", () => this.out({ id, k: "end" }));
    s.on("close", () => {
      if (this.sockets.get(id) === s) this.sockets.delete(id);
    });
    s.on("error", (e: NodeJS.ErrnoException) => this.out({ id, k: "fail", why: e.code === "ECONNREFUSED" ? "refused" : "reset" }));
  }
  private listen(id: number, port: number): void {
    if (!this.opts.allowLocal || !Number.isInteger(port) || port < 0 || port > 65535) {
      this.out({ id, k: "fail", why: "refused" });
      return;
    }
    const prev = this.servers.get(id);
    if (prev) {
      prev.close();
      this.servers.delete(id);
    }
    const server = net.createServer((s) => {
      const caller = this.nextCaller++;
      this.out({ id, k: "caller", caller });
      this.own(caller, s, false);
    });
    server.on("error", () => this.out({ id, k: "fail", why: "refused" }));
    server.listen(port, "127.0.0.1");
    this.servers.set(id, server);
  }

  private bind(id: number, port: number): void {
    if (!this.opts.allowLocal || !Number.isInteger(port) || port < 0 || port > 65535) {
      this.out({ id, k: "fail", why: "refused" });
      return;
    }
    if (this.grams.has(id)) return;
    const s = dgram.createSocket({ type: "udp4", reuseAddr: true });
    s.on("message", (data, from) => this.out({ id, k: "gram", data: new Uint8Array(data), host: from.address, port: from.port }));
    s.on("error", () => {
      // Anybody else who closes it takes it out of the list first, and closing twice throws.
      if (this.grams.get(id) === s) {
        this.grams.delete(id);
        s.close();
      }
      this.out({ id, k: "fail", why: "refused" });
    });
    s.bind(port, "127.0.0.1");
    this.grams.set(id, s);
  }
  private gram(id: number, host: string, port: number, data: Uint8Array): void {
    if (!this.opts.allowLocal || !Number.isInteger(port) || port < 1 || port > 65535) return;
    // A broadcast or a multicast stays on this computer.
    let everybody = false;
    if (net.isIP(host) === 4) {
      const octets = host.split(".").map(Number);
      everybody = host === "255.255.255.255" || octets[3] === 255 || (octets[0] >= 224 && octets[0] < 240);
    }
    if (!everybody && !isLoopback(host)) return;
    this.bind(id, 0);
    this.grams.get(id)?.send(data, port, "127.0.0.1", () => {});
  }

  close(): void {
    for (const r of this.requests.values()) r?.destroy();
    for (const s of this.sockets.values()) hangUp(s);
    for (const s of this.servers.values()) s.close();
    const grams = [...this.grams.values()];
    for (const m of [this.requests, this.sockets, this.servers, this.grams]) m.clear();
    for (const s of grams) s.close();
  }

  /** The newest picture of an HLS stream on this computer, for Video nodes in frames. Needs ffmpeg; null without it. */
  async grab(raw: string, ffmpeg = findOnPath("ffmpeg"), depth = 0): Promise<{ width: number; height: number; data: Buffer } | null> {
    if (depth > 4 || !ffmpeg) return null;
    const url = this.resolve(raw);
    if (!url) return null;
    const list = await this.text(url);
    if (!list) return null;
    const lines = list.toString("utf8").split(/\r?\n/).filter(Boolean);
    const nested = lines.find((l) => !l.startsWith("#") && /\.m3u8(\?|$)/i.test(l));
    if (nested) {
      let nextUrl: string;
      try {
        nextUrl = new URL(nested, raw).toString();
      } catch {
        return null;
      }
      return this.grab(nextUrl, ffmpeg, depth + 1);
    }
    const init = lines.map((l) => /^#EXT-X-MAP:.*URI="([^"]+)"/.exec(l)?.[1]).filter(Boolean).pop();
    const last = lines.filter((l) => !l.startsWith("#")).pop();
    if (!last) return null;
    const parts: Buffer[] = [];
    for (const name of init ? [init, last] : [last]) {
      let target: string;
      try {
        target = new URL(name, raw).toString();
      } catch {
        return null;
      }
      const at = this.resolve(target);
      const got = at && (await this.text(at));
      if (!got) return null;
      parts.push(got);
    }
    return new Promise((done) => {
      const child = execFile(
        ffmpeg,
        ["-v", "error", "-i", "pipe:0", "-an", "-frames:v", "1", "-vf", "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"],
        { encoding: "buffer", maxBuffer: 16 * 1024 * 1024, timeout: 15000, windowsHide: true },
        (err, out) => done(!err && out.length === 1280 * 720 * 4 ? { width: 1280, height: 720, data: out } : null)
      );
      child.stdin?.on("error", () => {});
      child.stdin?.end(Buffer.concat(parts));
    });
  }
  /** Does this playlist exist and hold something to play? */
  async playable(raw: string): Promise<string | null> {
    const url = this.resolve(raw);
    if (!url) return LOCAL_ONLY;
    const list = await this.text(url);
    if (!list) return "The stream did not answer";
    const text = list.toString("utf8");
    if (!text.startsWith("#EXTM3U")) return "Not an HLS playlist";
    return text.split(/\r?\n/).some((l) => l && !l.startsWith("#")) ? null : "The playlist is empty";
  }
  private text(url: URL): Promise<Buffer | null> {
    return new Promise((done) => {
      let settled = false;
      const finish = (v: Buffer | null) => {
        if (settled) return;
        settled = true;
        done(v);
      };
      const req = http.get(url, { timeout: 10000, lookup: loopbackLookup }, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          req.destroy();
          finish(null);
          return;
        }
        const parts: Buffer[] = [];
        let size = 0;
        res.on("data", (d: Buffer) => {
          size += d.length;
          if (size > MAX_BODY) {
            req.destroy();
            finish(null);
          } else parts.push(d);
        });
        res.on("end", () => finish(Buffer.concat(parts)));
        res.on("error", () => finish(null));
      });
      req.on("timeout", () => {
        req.destroy();
        finish(null);
      });
      req.on("error", () => finish(null));
    });
  }
}
