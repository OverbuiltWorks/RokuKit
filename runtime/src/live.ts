import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { MessageChannel, MessagePort, receiveMessageOnPort, Worker } from "worker_threads";
import { LogLevel, ProgramBuilder } from "brighterscript";
import { resolveBrsTimeoutMs } from "./brsSandbox";
import { SeenText } from "./liveDraw";
import { parseManifestFile } from "./manifest";
import { LocalNetOptions, NetBroker } from "./netBroker";
import { assertNoSymlinksOrEscapes, safeBrighterScriptOverrides } from "./security";

export interface LiveOptions {
  projectDir: string;
  width?: number;
  height?: number;
  /** Launch arguments of Main, for example contentId and mediaType. */
  launch?: Record<string, string>;
  /** Without it every connection fails, and time is simulated: the same script always gives the same frames. */
  net?: LocalNetOptions;
  /** Fixed random numbers. Default 1 without a network, none with one. */
  seed?: number;
  /** What roRegistrySection holds at the start. */
  registry?: Record<string, Record<string, string>>;
  model?: string;
  timeoutMs?: number;
  /** ffmpeg, to show the picture of a Video node in frames. */
  ffmpeg?: string;
  onLog?: (line: string, error: boolean) => void;
}

export interface LiveFrame {
  png: Buffer;
  texts: SeenText[];
  info: LiveInfo;
}
export interface LiveInfo {
  engine: "scenegraph" | "screen" | "none";
  now: number;
  scene: string;
  focus: string;
  beacons: Array<{ name: string; at: number }>;
  sounds: Array<{ at: number; uri: string }>;
  video: Array<{ url: string; state: string; position: number }>;
  registry: Record<string, Record<string, string>>;
  frames: number;
  /** The size of the coordinates the channel draws in. */
  design: { w: number; h: number };
  tree?: unknown;
  state?: Record<string, unknown> | null;
}
/** What changed since the last picture: rectangles [x, y, width, height], and their RGBA pixels one after the other, deflated. */
export interface LiveDelta {
  rects: Array<[number, number, number, number]>;
  width: number;
  height: number;
  data: Buffer | null;
  texts: SeenText[];
  info: LiveInfo;
}
export interface LogLine {
  line: string;
  error: boolean;
}

export const LIVE_KEYS: Record<string, string> = {
  up: "up", down: "down", left: "left", right: "right", select: "OK", ok: "OK", back: "back", play: "play", options: "options", info: "info", replay: "replay", rewind: "rewind", fastforward: "fastforward",
};
const MAX_LOG = 5000;

/** Compiles a channel into a folder the interpreter can run. */
export async function stageChannel(projectDir: string): Promise<{ dir: string; errors: string[] }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rokukit-live-"));
  const builder = new ProgramBuilder();
  builder.allowConsoleClearing = false;
  try {
    await builder.run({
      ...safeBrighterScriptOverrides(dir, []),
      cwd: projectDir,
      rootDir: projectDir,
      files: ["manifest", "source/**/*", "components/**/*", "images/**/*", "fonts/**/*", "sounds/**/*", "data/**/*", "locale/**/*", "!**/*.spec.bs", "!**/*.test.bs", "!**/*.spec.brs", "!**/*.test.brs"],
      validate: true,
      copyToStaging: true,
      sourceMap: false,
      retainStagingDir: true,
      logLevel: LogLevel.off,
    });
    const errors = (builder.getDiagnostics() as unknown as Array<{ severity?: number; message: string; file?: { srcPath?: string }; range?: { start: { line: number } } }>)
      .filter((d) => d.severity === 1)
      .map((d) => `${d.file?.srcPath ? path.relative(projectDir, d.file.srcPath) : ""}:${(d.range?.start.line ?? 0) + 1} ${d.message}`);
    return { dir, errors };
  } finally {
    builder.dispose();
  }
}

/** A running simulated channel. */
export class LiveChannel {
  readonly log: LogLine[] = [];
  ended: { reason: string; error: string | null } | null = null;
  private readonly waiting = new Map<number, (v: any) => void>();
  private nextId = 1;
  private granted = 0;
  private idleAt = -1;
  private onIdle: (() => void) | null = null;
  private readonly onEnd: Array<() => void> = [];

  private constructor(
    private readonly worker: Worker,
    private readonly port: MessagePort,
    private readonly signal: Int32Array,
    readonly broker: NetBroker,
    private readonly dir: string,
    private readonly opts: LiveOptions,
    readonly width: number,
    readonly height: number,
    readonly virtual: boolean
  ) {}

  static async start(opts: LiveOptions): Promise<LiveChannel> {
    const projectDir = path.resolve(opts.projectDir);
    assertNoSymlinksOrEscapes(projectDir);
    const manifest = parseManifestFile(projectDir);
    if (!manifest) throw new Error("The channel has no manifest");
    const { dir, errors } = await stageChannel(projectDir);
    let worker: Worker | null = null;
    let port1: MessagePort | null = null;
    let broker: NetBroker | null = null;
    try {
      if (errors.length) throw new Error(`The channel does not compile: ${errors.slice(0, 5).join("; ")}`);
      const files = brsFiles(path.join(dir, "source"));
      if (!files.length) throw new Error("The channel has no scripts in source/");
      const width = Math.max(320, Math.min(1920, Math.round(opts.width ?? 1920)));
      const height = Math.max(180, Math.min(1080, Math.round(opts.height ?? 1080)));
      const channel = new MessageChannel();
      port1 = channel.port1;
      const port2 = channel.port2;
      const shared = new SharedArrayBuffer(4);
      const resolutions = (manifest.entries.ui_resolutions ?? "hd").toLowerCase();
      const design = resolutions.includes("fhd") ? { w: 1920, h: 1080 } : { w: 1280, h: 720 };
      const virtual = !opts.net?.allowLocal;
      worker = new Worker(path.join(__dirname, "liveWorker.js"), {
        workerData: {
          root: dir.replace(/\\/g, "/"),
          files: files.map((f) => f.replace(/\\/g, "/")),
          port: port2,
          shared,
          virtual,
          epoch: virtual ? Date.UTC(2026, 0, 1, 12) : Date.now(),
          seed: opts.seed ?? (virtual ? 1 : null),
          launch: opts.launch ?? {},
          design,
          ui: height > 720 ? { name: "FHD", width: 1920, height: 1080 } : { name: "HD", width: 1280, height: 720 },
          registry: opts.registry ?? {},
          model: opts.model ?? "3840X",
          ip: "127.0.0.1",
        },
        transferList: [port2],
        stdout: true,
        stderr: true,
        resourceLimits: { maxOldGenerationSizeMb: 1024, stackSizeMb: 32 },
      });
      worker.stdout.resume();
      worker.stderr.resume();
      const signal = new Int32Array(shared);
      let live: LiveChannel;
      broker = new NetBroker(opts.net ?? { allowLocal: false }, (e) => live.send({ t: "net", e }));
      live = new LiveChannel(worker, port1, signal, broker, dir, opts, width, height, virtual);
      const livePort = port1;
      livePort.on("message", (m) => live.hear(m));
      worker.on("error", (e) => live.finish("crash", e.message));
      worker.on("exit", () => {
        // Its last words may still be on their way: the news that it ended travels faster.
        for (let m; (m = receiveMessageOnPort(livePort)); ) live.hear(m.message);
        live.finish("exit", null);
      });
      // Up to the first moment the channel waits.
      await live.settle();
      return live;
    } catch (e) {
      port1?.close();
      broker?.close();
      if (worker) await worker.terminate().catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
      throw e;
    }
  }

  private send(m: Record<string, unknown>): void {
    if (this.ended) return;
    this.port.postMessage(m);
    Atomics.add(this.signal, 0, 1);
    Atomics.notify(this.signal, 0);
  }

  private hear(m: any): void {
    if (m.t === "log") {
      if (this.log.length < MAX_LOG) this.log.push({ line: m.line, error: m.error });
      this.opts.onLog?.(m.line, m.error);
    } else if (m.t === "idle") {
      this.idleAt = m.now;
      this.onIdle?.();
    } else if (m.t === "reply") {
      this.waiting.get(m.id)?.(m.value);
      this.waiting.delete(m.id);
    } else if (m.t === "net") {
      if (m.op === "video") void this.broker.playable(m.url).then((error) => this.send({ t: "net", e: { id: m.id, k: "video", error } }));
      else this.broker.handle(m);
    } else if (m.t === "end") this.finish(m.reason, m.error);
  }

  private finish(reason: string, error: string | null): void {
    if (this.ended) return;
    this.ended = { reason, error };
    if (error) this.log.push({ line: error, error: true });
    for (const f of this.waiting.values()) f(null);
    this.waiting.clear();
    this.onIdle?.();
    for (const f of this.onEnd.splice(0)) f();
    this.broker.close();
  }

  /** Fails when the channel neither waits nor answers for this long: an endless loop. */
  private patience(): number {
    return resolveBrsTimeoutMs(this.opts.timeoutMs);
  }
  private async guard<R>(work: Promise<R>): Promise<R> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, no) => {
      timer = setTimeout(() => {
        const why = `The channel did not respond within its ${this.patience()} ms time limit and was stopped (endless loop?)`;
        no(new Error(why));
        this.finish("crash", why);
        void this.worker.terminate();
      }, this.patience());
    });
    try {
      return await Promise.race([work, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  private settle(): Promise<void> {
    if (this.ended) return Promise.resolve();
    if (!this.virtual) return this.guard(this.ask({ t: "info" })).then(() => undefined);
    return this.guard(
      new Promise<void>((done) => {
        const check = () => {
          if (this.ended || this.idleAt >= this.granted) {
            this.onIdle = null;
            done();
          }
        };
        this.onIdle = check;
        check();
      })
    );
  }

  private ask(m: Record<string, unknown>): Promise<any> {
    if (this.ended) return Promise.resolve(null);
    const id = this.nextId++;
    return new Promise((done) => {
      this.waiting.set(id, done);
      this.send({ ...m, id });
    });
  }

  /** Lets this much time pass in the channel. */
  async advance(ms: number): Promise<void> {
    if (this.ended) return;
    if (!this.virtual) {
      await new Promise((r) => setTimeout(r, ms));
      return;
    }
    this.granted += Math.max(0, ms);
    this.idleAt = -1;
    this.send({ t: "grant", until: this.granted });
    await this.settle();
  }

  async key(name: string, holdMs = 60): Promise<void> {
    const key = LIVE_KEYS[name.toLowerCase()] ?? name;
    this.send({ t: "key", key, press: true });
    await this.advance(holdMs);
    this.send({ t: "key", key, press: false });
    await this.advance(40);
  }
  /** The key goes down, and the channel reacts. For a viewer that shows the answer before the key is up again. */
  async press(name: string, down: boolean): Promise<void> {
    this.send({ t: "key", key: LIVE_KEYS[name.toLowerCase()] ?? name, press: down });
    if (this.virtual) await this.advance(1);
    else await this.settle();
  }
  /** A deep link that arrives while the channel runs. */
  async input(info: Record<string, string>): Promise<void> {
    this.send({ t: "input", info });
    await this.advance(100);
  }

  async frame(width = this.width, height = this.height): Promise<LiveFrame> {
    const now = await this.info();
    const url = now?.video.find((v) => v.state === "playing" || v.state === "paused")?.url;
    if (url) {
      const pic = await this.broker.grab(url, this.opts.ffmpeg);
      this.send({ t: "net", e: pic ? { k: "frame", width: pic.width, height: pic.height, data: new Uint8Array(pic.data) } : { k: "frame", data: null } });
    }
    const v = await this.guard(this.ask({ t: "shot", width, height, png: true }));
    if (!v) throw new Error(`The channel has ended (${this.ended?.error ?? this.ended?.reason})`);
    const { png, texts, ...info } = v;
    return { png: Buffer.from(png), texts, info };
  }
  /** The change since the last call. No rectangles: the picture is still the same. "again" draws even when nothing can have changed. */
  async delta(how: "changes" | "full" | "again" = "changes"): Promise<LiveDelta | null> {
    const v = await this.guard(this.ask({ t: "delta", width: this.width, height: this.height, how }));
    if (!v) return null;
    const { rects, width, height, data, texts, ...info } = v;
    return { rects, width: width ?? 0, height: height ?? 0, data: data ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : null, texts: texts ?? [], info };
  }
  async info(more: { tree?: boolean; state?: string } = {}): Promise<LiveInfo | null> {
    return this.guard(this.ask({ t: "info", ...more }));
  }
  async texts(): Promise<SeenText[]> {
    const v = await this.guard(this.ask({ t: "shot", width: this.width, height: this.height, png: false }));
    return v?.texts ?? [];
  }

  /** Waits until this text is on the screen. False when it does not appear in time. */
  async waitForText(text: string | RegExp, ms = 10000): Promise<boolean> {
    const until = Date.now() + ms;
    const hit = (s: string) => (typeof text === "string" ? s.toLowerCase().includes(text.toLowerCase()) : text.test(s));
    for (let spent = 0; ; spent += 100) {
      const seen = await this.texts();
      if (seen.some((t) => hit(t.text)) || hit(seen.map((t) => t.text).join(" "))) return true;
      if (this.ended || (this.virtual ? spent >= ms : Date.now() >= until)) return false;
      await this.advance(100);
    }
  }

  /** Lines a developer should look at: script errors and things the simulator could not do. */
  problems(): string[] {
    return this.log.filter((l) => l.error).map((l) => l.line);
  }

  async stop(): Promise<void> {
    if (!this.ended) {
      this.send({ t: "exit" });
      await Promise.race([new Promise<void>((r) => this.onEnd.push(r)), new Promise<void>((r) => setTimeout(r, 1000))]);
      this.finish("stopped", null);
    }
    this.port.close();
    await this.worker.terminate();
    this.broker.close();
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}

function brsFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? brsFiles(path.join(dir, e.name)) : e.name.toLowerCase().endsWith(".brs") ? [path.join(dir, e.name)] : []));
}
