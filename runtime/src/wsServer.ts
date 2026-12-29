import * as crypto from "crypto";
import * as http from "http";
import { Duplex } from "stream";

/** A small WebSocket server and client side (RFC 6455) on Node's own http, without extensions. */

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
export const MAX_WS_MESSAGE = 1024 * 1024;
/** Pings are not answered while this much is waiting: somebody who sends them and reads nothing would fill the memory. */
const MAX_PONG_BACKLOG = 64 * 1024;
/** How long the other side may take to hang up after the end of a connection. */
const LINGER_MS = 2000;

function hangUp(socket: Duplex): void {
  socket.end();
  setTimeout(() => socket.destroy(), LINGER_MS).unref();
}

export interface WsHandlers {
  text?(text: string): void;
  bytes?(data: Buffer): void;
  closed?(code: number): void;
}

export class WsConnection {
  private inbox: Buffer = Buffer.alloc(0);
  private parts: Buffer[] = [];
  private partsSize = 0;
  private kind = 0;
  private over = false;
  handlers: WsHandlers = {};
  alive = true;

  constructor(private readonly socket: Duplex, private readonly client: boolean, readonly remote = "", private readonly maxMessage = MAX_WS_MESSAGE) {
    socket.on("data", (d: Buffer) => this.take(d));
    socket.on("close", () => this.finish(1006));
    // Node leaves its own half of an upgraded connection open when the other side has gone.
    socket.on("end", () => {
      this.finish(1006);
      hangUp(socket);
    });
    socket.on("error", () => this.finish(1006));
  }

  get open(): boolean {
    return !this.over;
  }
  /** Bytes the other side has not taken yet. */
  get backlog(): number {
    return this.socket.writableLength;
  }
  send(data: string | Uint8Array): void {
    this.frame(typeof data === "string" ? 1 : 2, Buffer.from(data as Uint8Array));
  }
  ping(): void {
    this.frame(9, Buffer.alloc(0));
  }
  close(code = 1000, why = ""): void {
    if (this.over) return;
    let reason = why;
    while (Buffer.byteLength(reason, "utf8") > 123) reason = reason.slice(0, -1);
    const b = Buffer.alloc(2 + Buffer.byteLength(reason, "utf8"));
    b.writeUInt16BE(code, 0);
    b.write(reason, 2, "utf8");
    this.frame(8, b);
    this.finish(code);
    hangUp(this.socket);
  }
  destroy(): void {
    this.finish(1006);
    this.socket.destroy();
  }

  private finish(code: number): void {
    if (this.over) return;
    this.over = true;
    this.handlers.closed?.(code);
  }

  private frame(what: number, body: Buffer): void {
    if (this.over || this.socket.destroyed) return;
    const n = body.length;
    const head = Buffer.alloc(n < 126 ? 2 : n < 65536 ? 4 : 10);
    head[0] = 128 | what;
    if (n < 126) head[1] = n;
    else if (n < 65536) {
      head[1] = 126;
      head.writeUInt16BE(n, 2);
    } else {
      head[1] = 127;
      head.writeBigUInt64BE(BigInt(n), 2);
    }
    if (!this.client) {
      this.socket.write(Buffer.concat([head, body]));
      return;
    }
    head[1] |= 128;
    const mask = crypto.randomBytes(4);
    const out = Buffer.from(body);
    for (let i = 0; i < n; i++) out[i] ^= mask[i & 3];
    this.socket.write(Buffer.concat([head, mask, out]));
  }

  private take(d: Buffer): void {
    if (this.over) return;
    this.alive = true;
    this.inbox = this.inbox.length ? Buffer.concat([this.inbox, d]) : d;
    while (!this.over && this.inbox.length >= 2) {
      const [a, b] = this.inbox;
      let n = b & 127;
      let at = 2;
      if (n === 126) {
        if (this.inbox.length < 4) return;
        n = this.inbox.readUInt16BE(2);
        at = 4;
      } else if (n === 127) {
        if (this.inbox.length < 10) return;
        const big = this.inbox.readBigUInt64BE(2);
        if (big > BigInt(this.maxMessage)) return this.close(1009, "too big");
        n = Number(big);
        at = 10;
      }
      const masked = (b & 128) !== 0;
      if ((a & 0x70) !== 0 || masked === this.client || ((a & 8) !== 0 && n > 125)) return this.close(1002, "protocol error");
      if (n > this.maxMessage || ((a & 8) === 0 && this.partsSize + n > this.maxMessage)) return this.close(1009, "too big");
      const body = at + (masked ? 4 : 0);
      if (this.inbox.length < body + n) return;
      const data = Buffer.from(this.inbox.subarray(body, body + n));
      if (masked) for (let i = 0; i < n; i++) data[i] ^= this.inbox[at + (i & 3)];
      this.inbox = this.inbox.subarray(body + n);
      this.got(a & 15, (a & 128) !== 0, data);
    }
  }

  private got(what: number, last: boolean, data: Buffer): void {
    if (what >= 8) {
      if (!last || data.length > 125 || (what !== 8 && what !== 9 && what !== 10)) return this.close(1002, "protocol error");
      if (what === 9 && this.backlog <= MAX_PONG_BACKLOG) this.frame(10, data);
      if (what === 8) {
        if (data.length === 1) return this.close(1002, "protocol error");
        const code = data.length >= 2 ? data.readUInt16BE(0) : 1005;
        this.frame(8, data);
        this.finish(code);
        hangUp(this.socket);
      }
      return;
    }
    if (what > 2 || (what === 0) !== (this.kind > 0)) return this.close(1002, "protocol error");
    if (what > 0) this.kind = what;
    // Empty pieces are allowed, in any number. Keeping them would let a message grow for ever without getting longer.
    if (data.length) this.parts.push(data);
    this.partsSize += data.length;
    if (this.partsSize > this.maxMessage) return this.close(1009, "too big");
    if (!last) return;
    const all = Buffer.concat(this.parts);
    const kind = this.kind;
    this.parts = [];
    this.partsSize = 0;
    this.kind = 0;
    if (kind === 1) this.handlers.text?.(all.toString("utf8"));
    else this.handlers.bytes?.(all);
  }
}

/** Answers an upgrade request. Null (and the socket closed) when it is not a proper one. */
export function acceptWebSocket(req: http.IncomingMessage, socket: Duplex, head: Buffer, maxMessage = MAX_WS_MESSAGE): WsConnection | null {
  const key = req.headers["sec-websocket-key"];
  if (
    req.headers.upgrade?.toLowerCase() !== "websocket" ||
    typeof key !== "string" ||
    !/^[A-Za-z0-9+/]{22}==$/.test(key) ||
    Buffer.from(key, "base64").length !== 16 ||
    req.headers["sec-websocket-version"] !== "13"
  ) {
    socket.on("error", () => socket.destroy());
    socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    hangUp(socket);
    return null;
  }
  const accept = crypto.createHash("sha1").update(key + GUID).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const ws = new WsConnection(socket, false, req.socket.remoteAddress ?? "", maxMessage);
  if (head.length) socket.unshift(head);
  return ws;
}

/** Connects as a client, for virtual phones. */
export function dialWebSocket(url: string, headers: Record<string, string> = {}, timeoutMs = 8000): Promise<WsConnection> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return Promise.reject(new Error("Invalid WebSocket URL"));
  }
  if (u.protocol !== "ws:") {
    return Promise.reject(new Error(`Only ws:// WebSockets are supported, not '${u.protocol}'`));
  }
  u.protocol = "http:";
  const key = crypto.randomBytes(16).toString("base64");
  return new Promise((ok, no) => {
    const req = http.request(u, { headers: { ...headers, connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": key }, timeout: timeoutMs });
    req.on("upgrade", (res, socket, head) => {
      if (res.headers["sec-websocket-accept"] !== crypto.createHash("sha1").update(key + GUID).digest("base64")) {
        socket.destroy();
        no(new Error("The server did not accept the WebSocket properly"));
        return;
      }
      const ws = new WsConnection(socket, true);
      if (head.length) socket.unshift(head);
      ok(ws);
    });
    req.on("response", (res) => {
      res.resume();
      no(new Error(`The server refused the WebSocket (${res.statusCode})`));
    });
    req.on("timeout", () => req.destroy(new Error("The server did not answer")));
    req.on("error", no);
    req.end();
  });
}
