import * as crypto from "crypto";
import * as http from "http";
import { AddressInfo } from "net";
import { acceptWebSocket, WsConnection } from "./wsServer";

/**
 * Reference relay for docs/PARTY-PROTOCOL.md, for tests on this computer. It listens on 127.0.0.1 only and has none of the
 * limits a public service needs.
 */
export interface PartyRelayOptions {
  port?: number;
  /** What `join` starts with. */
  joinBase?: string;
  pollMs?: number;
}

interface Phone {
  id: number;
  name: string;
  tag: string;
  ws: WsConnection | null;
  kept: unknown;
  gone: boolean;
}
interface Room {
  code: string;
  token: string;
  app: string;
  epoch: string;
  events: Array<Record<string, unknown>>;
  n: number;
  phones: Map<string, Phone>;
  waiting: ((v: void) => void) | null;
  nextId: number;
  keptAll: unknown;
}

const LETTERS = "BCDFGHJKMNPQRTVWX";
const pick = (n: number) => Array.from(crypto.randomBytes(n), (b) => LETTERS[b % LETTERS.length]).join("");

export class PartyRelay {
  readonly rooms = new Map<string, Room>();
  readonly requests: string[] = [];
  private server!: http.Server;
  private readonly sockets = new Set<WsConnection>();
  private down = false;
  constructor(private readonly opts: PartyRelayOptions = {}) {}

  get origin(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async start(): Promise<this> {
    this.server = http.createServer((req, res) => void this.web(req, res).catch(() => res.destroy()));
    this.server.on("upgrade", (req, socket, head) => {
      socket.on("error", () => socket.destroy());
      const m = /^\/ws\/([A-Z0-9]{3,8})\/pad$/i.exec((req.url ?? "").split("?")[0]);
      const room = m && this.rooms.get(m[1].toUpperCase());
      const ws = acceptWebSocket(req, socket, head);
      if (!ws) return;
      this.sockets.add(ws);
      ws.handlers.closed = () => this.sockets.delete(ws);
      if (!room || this.down) {
        ws.send('{"t":"bye","code":4404}');
        ws.close(4404);
        return;
      }
      this.phone(room, ws);
    });
    await new Promise<void>((ok, no) => {
      this.server.once("error", no);
      this.server.listen(this.opts.port ?? 0, "127.0.0.1", ok);
    });
    return this;
  }

  /** Pretend that the internet is gone, or back. */
  setDown(down: boolean): void {
    this.down = down;
    if (!down) return;
    for (const ws of this.sockets) ws.destroy();
    for (const r of this.rooms.values()) r.waiting?.();
  }
  /** Pretend that the relay restarted: rooms are gone, tokens still count. */
  forget(): void {
    for (const ws of this.sockets) ws.destroy();
    for (const r of this.rooms.values()) r.waiting?.();
    this.rooms.clear();
  }

  private open(code: string, token: string, app: string): Room {
    const room: Room = { code, token, app, epoch: crypto.randomBytes(6).toString("hex"), events: [], n: 0, phones: new Map(), waiting: null, nextId: 1, keptAll: null };
    this.rooms.set(code, room);
    return room;
  }

  private note(room: Room, e: Record<string, unknown>): void {
    room.events.push({ n: ++room.n, ...e });
    if (room.events.length > 2000) room.events.shift();
    room.waiting?.();
  }

  private async web(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const answer = (status: number, body: unknown) => {
      const text = JSON.stringify(body);
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) }).end(text);
    };
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://relay");
    } catch {
      return answer(400, { error: "bad url" });
    }
    if (this.requests.length >= 5000) this.requests.shift();
    this.requests.push(`${req.method} ${url.pathname}`);
    if (this.down) {
      req.socket.destroy();
      return;
    }
    // Put together before it is read as text: a letter of several bytes may arrive in two pieces.
    const pieces: Buffer[] = [];
    let size = 0;
    for await (const d of req) {
      pieces.push(d as Buffer);
      if ((size += (d as Buffer).length) > 256 * 1024) return answer(413, { error: "too big" });
    }
    let body: any = {};
    try {
      if (size) body = JSON.parse(Buffer.concat(pieces).toString("utf8"));
    } catch {
      return answer(400, { error: "bad json" });
    }
    if (!body || typeof body !== "object") return answer(400, { error: "bad json" });
    if (url.pathname === "/api/tv/room" && req.method === "POST") {
      const known = typeof body.code === "string" ? this.rooms.get(body.code) : undefined;
      let room = known && known.token === body.token ? known : undefined;
      if (!room && typeof body.code === "string" && typeof body.token === "string" && !known && body.token.length >= 32) room = this.open(body.code, body.token, String(body.app ?? ""));
      if (!room) room = this.open(pick(5), crypto.randomBytes(24).toString("base64url"), String(body.app ?? ""));
      return answer(201, { v: 1, code: room.code, token: room.token, join: `${this.opts.joinBase ?? "https://party.example/"}${room.code}` });
    }
    const m = /^\/api\/tv\/([A-Z0-9]{3,8})\/(poll|send|end)$/.exec(url.pathname);
    const room = m && this.rooms.get(m[1]);
    if (!m || !room) return answer(404, { error: "no such room" });
    if (req.headers["x-room-token"] !== room.token) return answer(401, { error: "token" });
    if (m[2] === "end") {
      for (const p of room.phones.values()) this.bye(p, 4499);
      this.rooms.delete(room.code);
      return answer(200, { ok: true });
    }
    if (m[2] === "send") {
      for (const part of Array.isArray(body.out) ? body.out.slice(0, 60) : []) {
        if (!part || typeof part !== "object") continue;
        const to = [...room.phones.values()].filter((p) => part.id === 0 || p.id === part.id);
        if (part.id === 0 && part.keep) room.keptAll = part.d;
        for (const p of to) {
          if (part.kick) {
            p.gone = true;
            this.bye(p, 4410);
          } else {
            if (part.keep) p.kept = part.d;
            p.ws?.send(JSON.stringify({ t: "d", d: part.d }));
          }
        }
      }
      return answer(200, { ok: true });
    }
    const same = url.searchParams.get("epoch") === room.epoch;
    const after = same ? Number(url.searchParams.get("after")) || 0 : 0;
    room.events = room.events.filter((e) => (e.n as number) > after);
    if (!room.events.length && same) {
      room.waiting?.();
      await new Promise<void>((ok) => {
        let done = false;
        const wake = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (room.waiting === wake) room.waiting = null;
          ok();
        };
        const timer = setTimeout(wake, this.opts.pollMs ?? 20000);
        room.waiting = wake;
        res.once("close", wake);
      });
    }
    if (this.down || res.destroyed) {
      req.socket.destroy();
      return;
    }
    answer(200, { epoch: room.epoch, events: room.events.slice(0, 200) });
  }

  private bye(p: Phone, code: number): void {
    const ws = p.ws;
    p.ws = null;
    if (!ws) return;
    ws.send(JSON.stringify({ t: "bye", code }));
    ws.close(code);
  }

  private phone(room: Room, ws: WsConnection): void {
    let me: Phone | null = null;
    ws.handlers = {
      text: (text) => {
        let m: any;
        try {
          m = JSON.parse(text);
        } catch {
          return ws.close(4400);
        }
        if (!me) {
          if (m?.t !== "hi" || typeof m.key !== "string" || m.key.length < 16 || m.key.length > 64) return ws.close(4400);
          const tag = crypto.createHash("sha256").update(`${room.code}|${m.key}`).digest("base64url").slice(0, 22);
          let p = room.phones.get(tag);
          if (p?.gone) {
            ws.send('{"t":"bye","code":4410}');
            return ws.close(4410);
          }
          if (!p) {
            p = { id: room.nextId++, name: "", tag, ws: null, kept: room.keptAll, gone: false };
            room.phones.set(tag, p);
          }
          this.bye(p, 4412);
          p.name = String(m.name ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, 14) || "Player";
          p.ws = ws;
          me = p;
          ws.send(JSON.stringify({ t: "in", id: p.id, app: room.app, host: true }));
          if (p.kept) ws.send(JSON.stringify({ t: "d", d: p.kept }));
          this.note(room, { t: "join", id: p.id, name: p.name, key: tag });
        } else if (m?.t === "d" && m.d && typeof m.d === "object" && !Array.isArray(m.d)) this.note(room, { t: "msg", id: me.id, d: m.d });
      },
      closed: () => {
        this.sockets.delete(ws);
        if (!me || me.ws !== ws) return;
        me.ws = null;
        this.note(room, { t: "left", id: me.id });
      },
    };
  }

  async stop(): Promise<void> {
    for (const r of this.rooms.values()) r.waiting?.();
    for (const ws of this.sockets) ws.destroy();
    this.server.closeAllConnections();
    await new Promise<void>((ok) => this.server.close(() => ok()));
  }
}
