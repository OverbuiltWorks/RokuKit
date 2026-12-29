/* eslint-disable @typescript-eslint/no-explicit-any */
import * as crypto from "crypto";
import { aa, ByteArray, fn, invalid, Native, str, toJs, writeTempFile } from "./brsNative";
import { MessagePortObject, World } from "./liveWorld";

/**
 * roUrlTransfer, sockets, hashes and the registry of a simulated channel. The worker never opens a connection itself: it asks
 * the broker (netBroker.ts) in the main thread, which refuses everything unless the caller switched local networking on.
 */

type NetEvent = { id: number; k: string; [key: string]: any };

export class Net {
  private next = 1;
  private readonly listeners = new Map<number, (e: NetEvent) => void>();
  constructor(readonly world: World) {}
  nextId(): number {
    return this.next++;
  }
  open(listener: (e: NetEvent) => void): number {
    const id = this.next++;
    this.listeners.set(id, listener);
    return id;
  }
  close(id: number): void {
    this.listeners.delete(id);
  }
  ask(op: Record<string, unknown>): void {
    this.world.tell({ t: "net", ...op });
  }
  incoming(e: NetEvent): void {
    this.listeners.get(e.id)?.(e);
  }
  /** Networking belongs in Main or a Task. A device refuses it on the render thread, so the simulator does too. */
  allowed(what: string): boolean {
    if (this.world.thread !== "render") return true;
    this.world.log(`BRIGHTSCRIPT: ERROR: ${what} cannot be used on the render thread. Use a Task node.`, true);
    return false;
  }
}

class UrlEvent extends Native {
  constructor(identity: number, e: NetEvent) {
    super("roUrlEvent");
    const headers = (e.headers ?? {}) as Record<string, string>;
    this.define("ifUrlEvent", [
      fn("GetInt", "", () => 1),
      fn("GetResponseCode", "", () => e.status),
      fn("GetFailureReason", "", () => e.reason ?? ""),
      fn("GetString", "", () => Buffer.from(e.body ?? new Uint8Array(0)).toString("utf8")),
      fn("GetSourceIdentity", "", () => identity),
      fn("GetResponseHeaders", "", () => aa(headers)),
      fn("GetResponseHeadersArray", "", () => Object.entries(headers).map(([k, v]) => ({ [k]: v }))),
      fn("GetTargetIpAddress", "", () => "127.0.0.1"),
    ]);
  }
}

class UrlTransfer extends Native {
  private url = "";
  private port: MessagePortObject | null = null;
  private method = "";
  private headers: Record<string, string> = {};
  private keepBody = false;
  private pending = 0;
  constructor(private readonly net: Net) {
    super("roUrlTransfer");
    const identity = 1000 + net.nextId();
    const start = (method: string, body: Uint8Array | null, done: (e: NetEvent) => void): boolean => {
      if (this.pending) return false;
      const id = net.open((e) => {
        net.close(id);
        this.pending = 0;
        if (e.status >= 400 && !this.keepBody) e.body = new Uint8Array(0);
        done(e);
      });
      this.pending = id;
      net.ask({ op: "http", id, method: this.method || method, url: this.url, headers: this.headers, body });
      return true;
    };
    const cancel = (): void => {
      if (!this.pending) return;
      net.close(this.pending);
      net.ask({ op: "http-cancel", id: this.pending });
      this.pending = 0;
    };
    const later = (method: string, body: Uint8Array | null, file?: string): boolean =>
      start(method, body, (e) => {
        if (file && e.status === 200) writeTempFile(net.world.interpreter, file, e.body);
        this.port?.push(new UrlEvent(identity, e));
      });
    const now = (method: string, body: Uint8Array | null): NetEvent => {
      let got: NetEvent | null = null;
      if (!start(method, body, (e) => (got = e))) return { id: 0, k: "http", status: -1, reason: "this roUrlTransfer is busy with another request" };
      const thread = net.world.thread;
      net.world.until(() => got !== null, 60000);
      net.world.thread = thread;
      if (!got) cancel();
      return got ?? ({ id: 0, k: "http", status: -28, reason: "timeout" } as NetEvent);
    };
    const text = (s: string) => new Uint8Array(Buffer.from(s, "utf8"));
    this.define("ifUrlTransfer", [
      fn("GetIdentity", "", () => identity),
      fn("SetUrl", "s", (_, u) => void (this.url = u)),
      fn("GetUrl", "", () => this.url),
      fn("SetRequest", "s", (_, m) => void (this.method = m)),
      fn("GetRequest", "", () => this.method),
      fn("GetToString", "", () => {
        const e = now("GET", null);
        return e.status === 200 ? Buffer.from(e.body ?? []).toString("utf8") : "";
      }),
      fn("PostFromString", "s", (_, b) => now("POST", text(b)).status),
      fn("AsyncGetToString", "", () => later("GET", null)),
      fn("AsyncGetToFile", "s", (_, f) => later("GET", null, f)),
      fn("AsyncPostFromString", "s", (_, b) => later("POST", text(b))),
      fn("AsyncHead", "", () => later("HEAD", null)),
      fn("AsyncCancel", "", () => {
        cancel();
        return true;
      }),
      fn("RetainBodyOnError", "b", (_, on) => {
        this.keepBody = on;
        return true;
      }),
      fn("EnableEncodings", "b", () => true),
      fn("EnableFreshConnection", "b", () => true),
      fn("EnablePeerVerification", "b", () => true),
      fn("EnableHostVerification", "b", () => true),
      fn("EnableResume", "b", () => true),
      fn("SetHttpVersion", "s", () => undefined),
      fn("SetMinimumTransferRate", "ii", () => true),
      fn("SetUserAndPassword", "ss", () => true),
      fn("Escape", "s", (_, s) => encodeURIComponent(s)),
      fn("UrlEncode", "s", (_, s) => encodeURIComponent(s)),
      fn("Unescape", "s", (_, s) => {
        try {
          return decodeURIComponent(s);
        } catch {
          return s;
        }
      }),
      fn("GetFailureReason", "", () => ""),
    ]);
    this.define("ifHttpAgent", [
      fn("AddHeader", "ss", (_, k, v) => {
        this.headers[k] = v;
        return true;
      }),
      fn("SetHeaders", "o", (_, h) => {
        this.headers = toJs(h) ?? {};
        return true;
      }),
      fn("SetCertificatesFile", "s", (_, f) => f === "common:/certs/ca-bundle.crt" || /^pkg:/i.test(f)),
      fn("InitClientCertificates", "", () => true),
      fn("EnableCookies", "", () => undefined),
      fn("ClearCookies", "", () => undefined),
    ]);
    this.define("ifSetMessagePort", [fn("SetMessagePort", "d", (_, p) => void (this.port = p instanceof MessagePortObject ? p : null)), fn("GetMessagePort", "", () => this.port ?? invalid)]);
  }
}

class SocketAddress extends Native {
  host = "0.0.0.0";
  port = 0;
  constructor() {
    super("roSocketAddress");
    this.define("ifSocketAddress", [
      fn("SetAddress", "s", (_, s) => {
        const trimmed = s.trim();
        const v6 = /^\[([0-9a-f:.]+)\](?::(\d{1,5}))?$/i.exec(trimmed);
        if (v6) {
          if (Number(v6[2] ?? 0) > 65535) return false;
          this.host = v6[1];
          if (v6[2]) this.port = Number(v6[2]);
          return true;
        }
        const m = /^([^:]*)(?::(\d{1,5}))?$/.exec(trimmed);
        if (!m || Number(m[2] ?? 0) > 65535) return false;
        if (m[1]) this.host = m[1];
        if (m[2]) this.port = Number(m[2]);
        return true;
      }),
      fn("GetAddress", "", () => `${this.host}:${this.port}`),
      fn("SetHostName", "s", (_, h) => {
        this.host = h;
        return true;
      }),
      fn("GetHostName", "", () => this.host),
      fn("SetPort", "i", (_, p) => {
        this.port = p;
        return true;
      }),
      fn("GetPort", "", () => this.port),
      fn("IsAddressValid", "", () => /^[\w.-]+$/.test(this.host) || /^[0-9a-f:]+$/i.test(this.host.replace(/^\[|\]$/g, ""))),
    ]);
  }
}
const addressOf = (host: string, port: number) => {
  const a = new SocketAddress();
  a.host = host;
  a.port = port;
  return a;
};

class SocketEvent extends Native {
  constructor(id: number) {
    super("roSocketEvent");
    this.define("ifSocketEvent", [fn("GetSocketID", "", () => id)]);
  }
}

const MAX_WAITING_BYTES = 8 * 1024 * 1024;

class Socket extends Native {
  private readonly id: number;
  private port: MessagePortObject | null = null;
  private own = addressOf("0.0.0.0", 0);
  private peer = addressOf("0.0.0.0", 0);
  private from = addressOf("0.0.0.0", 0);
  private readonly tell = { read: false, write: false };
  private state: "new" | "connecting" | "open" | "listening" | "ended" | "failed" | "closed" = "new";
  private bytes = Buffer.alloc(0);
  private readonly grams: Array<{ data: Buffer; host: string; port: number }> = [];
  /** Who called and was not accepted yet, with everything they said meanwhile. */
  private readonly callers: Array<{ id: number; said: NetEvent[] }> = [];
  private error = "";
  private again = false;
  private bound = false;
  private readonly writablePoller = () => (this.tell.write && this.state === "open" ? new SocketEvent(this.id) : null);

  constructor(private readonly net: Net, private readonly udp: boolean, taken?: { id: number; host: string; port: number }) {
    super(udp ? "roDataGramSocket" : "roStreamSocket");
    this.id = taken?.id ?? net.open(() => {});
    (net as any).listeners.set(this.id, (e: NetEvent) => this.on(e));
    if (taken) {
      this.state = "open";
      this.peer = addressOf(taken.host, taken.port);
    }
    const receive = (n: number): Buffer => {
      this.again = false;
      if (udp) {
        const g = this.grams.shift();
        if (!g) {
          this.again = true;
          return Buffer.alloc(0);
        }
        this.from = addressOf(g.host, g.port);
        return g.data.subarray(0, n);
      }
      const out = this.bytes.subarray(0, n);
      this.bytes = this.bytes.subarray(out.length);
      if (!out.length && this.state === "open") this.again = true;
      return out;
    };
    const send = (data: Uint8Array): number => {
      this.again = false;
      if (udp) {
        this.bind();
        net.ask({ op: "udp-send", id: this.id, host: this.peer.host, port: this.peer.port, data });
        return data.length;
      }
      if (this.state !== "open") {
        this.again = this.state === "connecting";
        return -1;
      }
      net.ask({ op: "tcp-send", id: this.id, data });
      return data.length;
    };
    this.define("ifSocket", [
      fn("Send", "oii", (_, ba, start, length) => (ba instanceof ByteArray ? send(ba.bytes.slice(start, start + length)) : -1)),
      fn("SendStr", "s", (_, s) => send(new Uint8Array(Buffer.from(s, "utf8")))),
      fn("Receive", "oii", (_, ba, start, length) => {
        if (!(ba instanceof ByteArray)) return -1;
        const got = receive(length);
        // As on a device: -1 is "nothing yet" (eAgain) or a broken connection, 0 the regular end.
        if (!got.length) return this.again || this.state === "failed" ? -1 : 0;
        if (ba.bytes.length < start + got.length) {
          const next = new Uint8Array(start + got.length);
          next.set(ba.bytes);
          ba.bytes = next;
        }
        ba.bytes.set(got, start);
        return got.length;
      }),
      fn("ReceiveStr", "i", (_, n) => receive(n).toString("utf8")),
      fn("Close", "", () => {
        if (this.state === "closed") return;
        this.state = "closed";
        this.port?.pollers.delete(this.writablePoller);
        net.ask({ op: udp ? "udp-close" : "tcp-close", id: this.id });
        net.close(this.id);
      }),
      fn("SetAddress", "o", (_, a) => {
        if (!(a instanceof SocketAddress)) return false;
        this.own = a;
        if (udp) this.bind();
        return true;
      }),
      fn("GetAddress", "", () => this.own),
      fn("SetSendToAddress", "o", (_, a) => {
        if (!(a instanceof SocketAddress)) return false;
        this.peer = addressOf(a.host, a.port);
        return true;
      }),
      fn("GetSendToAddress", "", () => this.peer),
      fn("GetReceivedFromAddress", "", () => (udp ? this.from : this.peer)),
      fn("GetCountRcvBuf", "", () => (udp ? this.grams[0]?.data.length ?? 0 : this.bytes.length)),
      fn("GetCountSendBuf", "", () => 0),
      fn("Status", "", () => (this.error ? 111 : 0)),
    ]);
    this.define("ifSocketAsync", [
      fn("GetID", "", () => this.id),
      fn("IsReadable", "", () => this.readable()),
      fn("IsWritable", "", () => udp || this.state === "open"),
      fn("IsException", "", () => this.state === "failed"),
      fn("NotifyReadable", "b", (_, on) => {
        this.tell.read = on;
        if (on && this.readable()) this.ring();
      }),
      fn("NotifyWritable", "b", (_, on) => {
        this.tell.write = on;
      }),
      fn("NotifyException", "b", () => undefined),
      fn("SetMessagePort", "d", (_, p) => {
        this.port?.pollers.delete(this.writablePoller);
        this.port = p instanceof MessagePortObject ? p : null;
        if (this.port && !udp) this.port.pollers.add(this.writablePoller);
      }),
      fn("GetMessagePort", "", () => this.port ?? invalid),
    ]);
    const test = (name: string, value: () => boolean) => fn(name, "", value);
    this.define("ifSocketStatus", [
      test("eOK", () => !this.error && !this.again && this.state !== "failed"),
      test("eSuccess", () => !this.error && !this.again && this.state !== "failed"),
      test("eAgain", () => this.again),
      test("eWouldBlock", () => this.again),
      test("eInProgress", () => this.state === "connecting"),
      test("eAlready", () => this.state === "connecting"),
      test("eConnRefused", () => this.error === "refused"),
      test("eConnReset", () => this.error === "reset"),
      test("eConnAborted", () => false),
      test("eIsConn", () => this.state === "open"),
      test("eNotConn", () => !udp && this.state !== "open"),
    ]);
    if (udp) {
      this.define("ifSocketCastOption", [
        ...["SetBroadcast", "SetMulticastLoop", "SetMulticastTTL"].map((n) => fn(n, "d", () => true)),
        fn("JoinGroup", "o", () => true),
        fn("DropGroup", "o", () => true),
      ]);
      return;
    }
    this.define("ifSocketConnection", [
      fn("Connect", "", () => {
        if (this.state !== "new") return false;
        this.state = "connecting";
        net.ask({ op: "tcp-open", id: this.id, host: this.peer.host, port: this.peer.port });
        if (!this.port) {
          const thread = net.world.thread;
          net.world.until(() => this.state !== "connecting", 30000);
          net.world.thread = thread;
          return (this.state as string) === "open";
        }
        return true;
      }),
      fn("IsConnected", "", () => this.state === "open"),
      fn("Listen", "i", () => {
        this.state = "listening";
        net.ask({ op: "tcp-listen", id: this.id, port: this.own.port });
        return true;
      }),
      fn("IsListening", "", () => this.state === "listening"),
      fn("Accept", "", () => {
        const caller = this.callers.shift();
        if (!caller) return invalid;
        const s = new Socket(net, false, { id: caller.id, host: "127.0.0.1", port: 0 });
        for (const e of caller.said) s.on(e);
        return s;
      }),
      ...["SetNoDelay", "SetKeepAlive", "SetLinger", "SetReuseAddr"].map((n) => fn(n, "d?d", () => true)),
    ]);
  }
  private bind(): void {
    if (this.bound) return;
    this.bound = true;
    this.net.ask({ op: "udp-bind", id: this.id, port: this.own.port });
  }
  private readable(): boolean {
    return this.udp ? this.grams.length > 0 : this.bytes.length > 0 || this.callers.length > 0 || this.state === "ended" || this.state === "failed";
  }
  private ring(): void {
    this.port?.push(new SocketEvent(this.id));
  }
  private on(e: NetEvent): void {
    switch (e.k) {
      case "open":
        this.state = "open";
        if (this.tell.write || this.tell.read) this.ring();
        break;
      case "data":
        if (this.bytes.length + e.data.length > MAX_WAITING_BYTES) this.net.world.warn("a socket received more than 8 MB that the channel did not read; the rest is dropped");
        else this.bytes = Buffer.concat([this.bytes, Buffer.from(e.data)]);
        if (this.tell.read) this.ring();
        break;
      case "gram":
        if (this.grams.length < 500) this.grams.push({ data: Buffer.from(e.data), host: e.host, port: e.port });
        if (this.tell.read) this.ring();
        break;
      case "caller": {
        const said: NetEvent[] = [];
        (this.net as any).listeners.set(e.caller, (x: NetEvent) => void (said.length < 1000 && said.push(x)));
        this.callers.push({ id: e.caller, said });
        if (this.tell.read) this.ring();
        break;
      }
      case "end":
        if (this.state === "open") this.state = "ended";
        if (this.tell.read) this.ring();
        break;
      case "fail":
        this.state = "failed";
        this.error = e.why;
        if (this.tell.read || this.tell.write) this.ring();
        break;
    }
  }
}

class Digest extends Native {
  private hash: crypto.Hash | crypto.Hmac | null = null;
  constructor(hmac: boolean) {
    super(hmac ? "roHMAC" : "roEVPDigest");
    let make: () => crypto.Hash | crypto.Hmac = () => crypto.createHash("sha256");
    const feed = (v: any): Uint8Array => (v instanceof ByteArray ? v.bytes : new Uint8Array(0));
    const out = (h: crypto.Hash | crypto.Hmac): any => (hmac ? new ByteArray(new Uint8Array(h.digest())) : str(h.digest("hex")));
    this.define(hmac ? "ifHMAC" : "ifEVPDigest", [
      hmac
        ? fn("Setup", "so", (_, name, key) => {
            const k = feed(key);
            try {
              make = () => crypto.createHmac(name, k);
              this.hash = make();
              return 0;
            } catch {
              return -1;
            }
          })
        : fn("Setup", "s", (_, name) => {
            try {
              make = () => crypto.createHash(name);
              this.hash = make();
              return 0;
            } catch {
              return -1;
            }
          }),
      fn("Reinit", "", () => {
        this.hash = make();
        return 0;
      }),
      fn("Process", "o", (_, ba) => out(make().update(feed(ba)))),
      fn("Update", "o", (_, ba) => {
        this.hash?.update(feed(ba));
        return 0;
      }),
      fn("Final", "", () => {
        const h = this.hash ?? make();
        this.hash = null;
        return out(h);
      }),
    ]);
  }
}

const safeRegistryKey = (k: string): boolean => k !== "__proto__" && k !== "constructor" && k !== "prototype";

/** What the channel wrote with roRegistrySection. Kept by the caller between runs, if they want. */
export class Registry {
  constructor(readonly sections: Record<string, Record<string, string>>) {}
  object(): Native {
    const r = new Native("roRegistry");
    r.define("ifRegistry", [
      fn("Delete", "s", (_, s) => (safeRegistryKey(s) ? delete this.sections[s] : false)),
      fn("Flush", "", () => true),
      fn("GetSectionList", "", () => Object.keys(this.sections)),
      fn("GetSpaceAvailable", "", () => Math.max(0, 32768 - JSON.stringify(this.sections).length)),
    ]);
    return r;
  }
  section(name: string): Native {
    const r = new Native("roRegistrySection");
    const validSection = safeRegistryKey(name);
    const at = () => {
      if (!validSection) return {};
      if (!Object.prototype.hasOwnProperty.call(this.sections, name)) this.sections[name] = {};
      return this.sections[name];
    };
    r.define("ifRegistrySection", [
      fn("Read", "s", (_, k) => (safeRegistryKey(k) && Object.prototype.hasOwnProperty.call(at(), k) ? at()[k] : "")),
      fn("ReadMulti", "o", (_, keys) =>
        Object.fromEntries(
          ((toJs(keys) as string[]) ?? [])
            .filter((k) => safeRegistryKey(k) && Object.prototype.hasOwnProperty.call(at(), k))
            .map((k) => [k, at()[k]])
        )
      ),
      fn("Write", "ss", (_, k, v) => {
        if (!validSection || !safeRegistryKey(k)) return false;
        at()[k] = v;
        return true;
      }),
      fn("WriteMulti", "o", (_, all) => {
        if (!validSection) return false;
        const target = at();
        for (const [k, v] of Object.entries((toJs(all) as Record<string, unknown>) ?? {})) {
          if (safeRegistryKey(k)) target[k] = String(v ?? "");
        }
        return true;
      }),
      fn("Delete", "s", (_, k) => (validSection && safeRegistryKey(k) ? delete at()[k] : false)),
      fn("Exists", "s", (_, k) => safeRegistryKey(k) && Object.prototype.hasOwnProperty.call(at(), k)),
      fn("GetKeyList", "", () => Object.keys(at())),
      fn("Flush", "", () => true),
    ]);
    return r;
  }
}

/** Components that need neither a screen nor a connection. Unit tests get these too. */
export function plainObjects(registry: Registry): Array<[string, (...a: any[]) => any]> {
  return [
    ["roSocketAddress", () => new SocketAddress()],
    ["roByteArray", () => new ByteArray()],
    ["roEVPDigest", () => new Digest(false)],
    ["roHMAC", () => new Digest(true)],
    ["roRegistry", () => registry.object()],
    ["roRegistrySection", (_, name) => registry.section(String(toJs(name) ?? ""))],
  ];
}

export function netObjects(net: Net, registry: Registry): Array<[string, (...a: any[]) => any]> {
  const guarded = (name: string, make: () => any) => [name, () => (net.allowed(name) ? make() : invalid)] as [string, () => any];
  return [
    guarded("roUrlTransfer", () => new UrlTransfer(net)),
    guarded("roStreamSocket", () => new Socket(net, false)),
    guarded("roDataGramSocket", () => new Socket(net, true)),
    ...plainObjects(registry),
  ];
}
