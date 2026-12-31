/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-var-requires */
// Worker that runs a whole channel: Main, its scene, tasks and network, until the caller stops it.
import { parentPort, workerData, MessagePort } from "worker_threads";
import { Writable } from "stream";
import * as zlib from "zlib";
import { changedRects, packRects } from "./frameDelta";
import { aa, extendBrsObjects, BrsObjects, fn, InterpreterModule, invalid, Native, patchInterpreter, readChannelFile, RoAssociativeArray, str, toBrs, toJs } from "./brsNative";
import { drawObjects, encodePng, Fonts, Images, Screen, SeenText } from "./liveDraw";
import { Net, netObjects, Registry } from "./liveNet";
import { patchFieldValues, SceneGraph } from "./liveNodes";
import { HostToWorker, MessagePortObject, Unwind, World } from "./liveWorld";
import { scale, Surface } from "./raster";

export interface LiveWorkerData {
  root: string;
  files: string[];
  port: MessagePort;
  shared: SharedArrayBuffer;
  virtual: boolean;
  epoch: number;
  seed: number | null;
  launch: Record<string, string>;
  design: { w: number; h: number };
  ui: { name: string; width: number; height: number };
  registry: Record<string, Record<string, string>>;
  model: string;
  ip: string;
}

const data = workerData as LiveWorkerData;
const world = new World(data.port, data.shared, data.virtual, data.epoch);
/** Script errors name the copy that runs; a developer wants the file of the channel, and no private folder in a log. */
const publicPath = (s: string) => s.split(`${data.root}/`).join("pkg:/").split(`${data.root.replace(/\//g, "\\")}\\`).join("pkg:/").split(data.root).join("pkg:/");

function randomFrom(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function lines(error: boolean): Writable {
  let rest = "";
  return new Writable({
    write(chunk, _enc, done) {
      const parts = (rest + chunk.toString("utf8")).split(/\r?\n/);
      rest = (parts.pop() ?? "").slice(-4000);
      for (const p of parts) if (p.trim()) world.log(publicPath(p), error);
      done();
    },
  });
}

class InputEvent extends Native {
  constructor(info: Record<string, unknown>) {
    super("roInputEvent");
    this.define("ifInputEvent", [fn("IsInput", "", () => true), fn("GetInfo", "", () => aa(info))]);
  }
}

async function run(): Promise<void> {
  if (data.seed !== null) Math.random = randomFrom(data.seed);
  // The interpreter looks for components with a pattern that has backslashes on Windows, and finds none.
  const glob = require("fast-glob");
  const sync = glob.sync;
  glob.sync = (pattern: string, o: unknown) => sync(String(pattern).replace(/\\/g, "/"), o);
  patchInterpreter();
  patchFieldValues();

  const images = new Images(world);
  const fonts = new Fonts(world);
  const graph = new SceneGraph(world, images, fonts, data.design);
  graph.fileOf = (uri) => readChannelFile(world.interpreter, uri);
  const net = new Net(world);
  const registry = new Registry(data.registry);
  let screen: Screen | null = null;
  const inputs: MessagePortObject[] = [];
  const grabbed = new Map<number, Surface>();
  let videoFrame: Surface | null = null;

  graph.videoHost = {
    play: (url, done) => {
      const id = net.open((e) => {
        net.close(id);
        done((e.error as string | null) ?? null);
      });
      net.ask({ op: "video", id, url });
      return () => net.close(id);
    },
  };

  const makeDeviceInfo = BrsObjects.get("rodeviceinfo");
  BrsObjects.set("rodeviceinfo", (...a: any[]) => {
    const o = makeDeviceInfo(...a);
    let port: MessagePortObject | null = null;
    o.appendMethods([
      fn("GetModel", "", () => data.model),
      fn("GetUIResolution", "", () => data.ui),
      fn("GetDisplaySize", "", () => ({ w: data.ui.width, h: data.ui.height })),
      fn("GetDisplayMode", "", () => "1080p"),
      fn("GetIPAddrs", "", () => ({ eth1: data.ip })),
      fn("GetConnectionInfo", "", () => ({ type: "WiFiConnection", name: "eth1", ip: data.ip, gateway: data.ip })),
      fn("GetLinkStatus", "", () => true),
      fn("EnableLinkStatusEvent", "b", () => true),
      fn("EnableAppFocusEvent", "b", () => true),
      fn("EnableScreensaverExitedEvent", "b", () => true),
      fn("EnableAudioGuideChangedEvent", "b", () => true),
      fn("EnableCodecCapChangedEvent", "b", () => true),
      fn("CanDecodeVideo", "o", () => ({ result: true })),
      fn("SetMessagePort", "d", (_, p) => void (port = p instanceof MessagePortObject ? p : null)),
      fn("GetMessagePort", "", () => port ?? invalid),
    ]);
    return o;
  });
  extendBrsObjects([
    ["roMessagePort", () => new MessagePortObject(world)],
    ["roSGScreen", () => graph.screenObject()],
    ...drawObjects(world, images, fonts, (s) => (screen = s)),
    ...netObjects(net, registry),
    [
      "roInput",
      () => {
        const o = new Native("roInput");
        let port: MessagePortObject | null = null;
        o.define("ifSetMessagePort", [
          fn("SetMessagePort", "d", (_, p) => {
            port = p instanceof MessagePortObject ? p : null;
            if (port) inputs.push(port);
          }),
          fn("GetMessagePort", "", () => port ?? invalid),
        ]);
        o.define("ifInput", [fn("EnableTransportEvents", "", () => true), fn("EventResponse", "o", () => true)]);
        return o;
      },
    ],
    [
      "roAudioResource",
      (_: any, name: any) => {
        const uri = String(toJs(name) ?? "");
        const o = new Native("roAudioResource");
        if (/^pkg:/i.test(uri) && !readChannelFile(world.interpreter, uri)) world.warn(`sound not found: ${uri}`);
        o.define("ifAudioResource", [
          fn("Trigger", "i?i", () => {
            world.sounds.push({ at: world.now(), uri });
            return true;
          }),
          fn("Stop", "", () => undefined),
          fn("IsPlaying", "", () => false),
          fn("MaxSimulStreams", "", () => 2),
          fn("GetMetaData", "", () => ({})),
        ]);
        return o;
      },
    ],
  ] as any);
  // Anything else a channel asks for is missing, and says so.
  const get = BrsObjects.get.bind(BrsObjects);
  BrsObjects.get = (name: string) => {
    const make = get(name);
    if (!make) world.warn(`CreateObject("${name}") is not simulated and returns invalid`);
    return make;
  };
  world.defineGlobals();

  const shot = (width: number, height: number, into?: Surface | null): { surface: Surface; texts: SeenText[] } => {
    if (screen && !graph.shown) {
      const s: Screen = screen;
      const out = new Surface(width, height);
      const [kx, ky] = [width / s.front.width, height / s.front.height];
      out.blit(s.front, scale(kx, ky), { blend: false });
      return { surface: out, texts: s.frontTexts.map((t) => ({ ...t, x: t.x * kx, y: t.y * ky, w: t.w * kx, h: t.h * ky })) };
    }
    const drawn = world.asRender(() => graph.render(width, height, () => videoFrame, into));
    lastTexts = drawn.texts;
    return drawn;
  };
  const info = () => ({
    engine: graph.shown ? "scenegraph" : screen ? "screen" : "none",
    now: world.now(),
    scene: graph.scene?.nodeSubtype ?? "",
    focus: graph.focused ? graph.focused.js("id") || graph.focused.nodeSubtype : "",
    beacons: graph.beacons,
    sounds: world.sounds,
    video: [...graph.videos.keys()].map((n) => ({ url: graph.videos.get(n)?.url ?? "", state: n.js("state"), position: n.js("position") })),
    registry: registry.sections,
    frames: screen?.frames ?? 0,
    design: graph.shown || !screen ? data.design : { w: screen.front.width, h: screen.front.height },
  });

  // For a viewer that stays connected: only what changed since the picture it has, and nothing while nothing can have changed.
  let last: { surface: Surface; activity: number } | null = null;
  /** The picture before that one: its memory is used again, or 8 MB would be thrown away with every frame. */
  let spare: Surface | null = null;
  const delta = (width: number, height: number, how: string): Record<string, unknown> => {
    const activity = world.activity;
    // Nothing is on the screen yet, or the scene has closed.
    if (!graph.shown && !screen) return { rects: [] };
    const full = how === "full";
    if (how === "changes" && last && last.activity === activity) return { rects: [] };
    const plainScreen = screen && !graph.shown ? (screen as Screen) : null;
    // A 2D screen goes out in its own size; the viewer enlarges it.
    const surface = plainScreen ? new Surface(plainScreen.front.width, plainScreen.front.height, plainScreen.front.data.slice()) : shot(width, height, spare).surface;
    const texts = plainScreen ? plainScreen.frontTexts : lastTexts;
    const same = !full && last && last.surface.width === surface.width && last.surface.height === surface.height;
    const rects = same ? changedRects(last!.surface, surface) : [[0, 0, surface.width, surface.height] as [number, number, number, number]];
    spare = last?.surface ?? null;
    last = { surface, activity };
    return { rects, width: surface.width, height: surface.height, texts, data: rects.length ? new Uint8Array(zlib.deflateSync(packRects(surface, rects), { level: 1 })) : null };
  };
  let lastTexts: SeenText[] = [];

  world.onHost = (m: HostToWorker) => {
    if (m.t === "net") {
      if (m.e.k === "frame") {
        videoFrame = m.e.data ? new Surface(m.e.width, m.e.height, m.e.data) : null;
        void grabbed;
      } else net.incoming(m.e);
    } else if (m.t === "key") {
      if (graph.shown) graph.key(m.key, m.press);
      else screen?.key(m.key, m.press);
    } else if (m.t === "input") {
      for (const p of inputs) p.push(new InputEvent(m.info));
      if (inputs.length && inputs.every((p) => world.heldUp(p))) world.warn("deep link: Main waits for it, but in this simulator Main goes on only after the running Task has ended. On a device it arrives. Create a roInput in the Task as well to test it here.");
      if (!inputs.length) world.warn("deep link: the channel is running and has no roInput to receive it");
    } else if (m.t === "delta") {
      world.tell({ t: "reply", id: m.id, value: { ...delta(m.width, m.height, m.how), ...info() } });
    } else if (m.t === "shot") {
      const { surface, texts } = shot(m.width, m.height);
      world.tell({ t: "reply", id: m.id, value: { png: m.png ? new Uint8Array(encodePng(surface)) : null, texts, ...info() } });
    } else if (m.t === "info") {
      const value: Record<string, unknown> = { ...info() };
      if (m.tree) value.tree = graph.tree();
      if (m.state && graph.scene) {
        const held = graph.scene.m?.get(str(m.state));
        value.state = held instanceof RoAssociativeArray ? plainData(toJs(held)) : null;
      }
      world.tell({ t: "reply", id: m.id, value });
    }
  };

  const err = lines(true);
  let ended = "Main returned";
  let crash: string | null = null;
  // Hooks the interpreter as soon as it exists: native parts need it to read files and to call back.
  const proto = InterpreterModule.Interpreter.prototype;
  const exec = proto.exec;
  let main = false;
  let depth = 0;
  proto.exec = function (statements: any[], ...args: any[]) {
    // Run() starts another interpreter inside the channel: that one gets its own arguments, and afterwards the channel goes on.
    const outer = depth > 0 ? world.interpreter : null;
    world.interpreter = this;
    depth++;
    try {
      return exec.call(this, statements, ...(main && !outer && takesArgs(statements) ? [aa(data.launch)] : args));
    } finally {
      depth--;
      if (outer) world.interpreter = outer;
    }
  };
  const brs = require("brs");
  const read = require("brs/lib/LexerParser").getLexerParserFn;
  void read;
  try {
    main = true;
    await brs.execute(data.files, { root: data.root, stdout: lines(false), stderr: err, componentDirs: [] });
  } catch (e) {
    if (e instanceof Unwind) ended = "stopped";
    else crash = e instanceof Error ? e.message : Array.isArray(e) ? e.map((x) => x?.message ?? String(x)).join("; ") : String(e);
  }
  const failed = world.interpreter?.errors?.filter((x: any) => x && typeof x.message === "string") ?? [];
  if (!crash && failed.length) crash = failed.map((x: any) => (x.location && typeof x.format === "function" ? x.format().trim() : x.message)).slice(0, 3).join("; ");
  world.tell({ t: "end", reason: crash ? "crash" : ended, error: crash && publicPath(crash) });
}

/** Does Main want the launch arguments? */
function takesArgs(statements: any[]): boolean {
  const main = statements.find((s) => s?.name?.text?.toLowerCase?.() === "main" && s.func);
  return !!main && main.func.parameters.length > 0;
}
/** Only what can be sent to another thread. */
function plainData(v: any): any {
  return JSON.parse(JSON.stringify(v, (_k, x) => (x && typeof x === "object" && x.kind !== undefined && x.methods ? String(x) : x)));
}

void toBrs;
if (parentPort) {
  run().catch((e) => world.tell({ t: "end", reason: "crash", error: e instanceof Error ? e.stack ?? e.message : String(e) }));
}
