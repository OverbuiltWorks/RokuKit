/* eslint-disable @typescript-eslint/no-explicit-any */
import {
  bool, ComponentFactory, FieldTypes, fn, int, invalid, isInvalid, Native, NodeEvent, NodeModule, RoArray, RoAssociativeArray, str, T, BlockEnd, toBrs, toJs, unbox,
} from "./brsNative";
import { SizedFont, systemFont } from "./font";
import { Fonts, Images, SeenText } from "./liveDraw";
import { MessagePortObject, Unwind, World } from "./liveWorld";
import { IDENTITY, Matrix, multiply, Rect, Rgba, rotate, scale, Surface, translate } from "./raster";

/**
 * SceneGraph for simulated channels: nodes with typed fields and copying of assocarrays between threads, observers with a
 * function or a message port, focus and keys, Timer, Task, Animation, Video and sound nodes, and a renderer that draws the
 * tree a scene really built.
 */

const { RoSGNode }: any = NodeModule;

type FieldDefs = Record<string, [type: string, initial?: unknown]>;
/** Built-in nodes the simulator knows: what they extend, and their fields. Names in lower case. */
const TYPES: Record<string, { name: string; extends?: string; fields: FieldDefs; drawn?: boolean }> = {
  node: { name: "Node", fields: { role: ["string"] } },
  contentnode: { name: "ContentNode", extends: "node", fields: { title: ["string"], url: ["string"], streamformat: ["string"], live: ["bool"], description: ["string"], contenttype: ["dynamic"], hdposterurl: ["string"], length: ["float"], playstart: ["float"], httpheaders: ["array"], switchingstrategy: ["string"], minbandwidth: ["int"], maxbandwidth: ["int"] } },
  task: { name: "Task", extends: "node", fields: { control: ["string"], state: ["string", "init"], functionname: ["string"] } },
  timer: { name: "Timer", extends: "node", fields: { control: ["string"], repeat: ["bool"], duration: ["float", 0], fire: ["time"] } },
  font: { name: "Font", extends: "node", fields: { uri: ["string"], size: ["float", 24], fallbackglyph: ["string"] } },
  group: {
    name: "Group", extends: "node", drawn: true,
    fields: {
      visible: ["bool", true], opacity: ["float", 1], translation: ["array", [0, 0]], rotation: ["float", 0], scale: ["array", [1, 1]], scalerotatecenter: ["array", [0, 0]],
      childrenderorder: ["string", "renderLast"], inheritparenttransform: ["bool", true], inheritparentopacity: ["bool", true], clippingrect: ["dynamic", [0, 0, 0, 0]],
      renderpass: ["int", 0], muteaudioguide: ["bool"], enablerendertracking: ["bool"], rendertracking: ["string", "disabled"],
    },
  },
  scene: { name: "Scene", extends: "group", drawn: true, fields: { backgrounduri: ["string"], backgroundcolor: ["color", "0x000000FF"], backexitsscene: ["bool", true], dialog: ["node"], limitbackgroundtoviewport: ["bool"], currentdesignresolution: ["assocarray"] } },
  rectangle: { name: "Rectangle", extends: "group", drawn: true, fields: { width: ["float", 0], height: ["float", 0], color: ["color", "0xFFFFFFFF"], blendingenabled: ["bool", true] } },
  label: {
    name: "Label", extends: "group", drawn: true,
    fields: {
      text: ["string"], color: ["color", "0xDDDDDDFF"], font: ["font"], width: ["float", 0], height: ["float", 0], horizalign: ["string", "left"], vertalign: ["string", "top"],
      wrap: ["bool"], numlines: ["int", 0], maxlines: ["int", 0], linespacing: ["float", 8], displaypartiallines: ["bool"], ellipsistext: ["string"], truncateondelimiter: ["string"],
      wordbreakchars: ["string"], istextellipsized: ["bool"], ellipsizeonboundary: ["bool"], leadingellipsis: ["bool"], monospaceddigits: ["bool"],
    },
  },
  simplelabel: { name: "SimpleLabel", extends: "group", drawn: true, fields: { text: ["string"], color: ["color", "0xFFFFFFFF"], horizorigin: ["string", "left"], vertorigin: ["string", "top"], fonturi: ["string"], fontsize: ["int", 24] } },
  poster: {
    name: "Poster", extends: "group", drawn: true,
    fields: {
      uri: ["string"], width: ["float", 0], height: ["float", 0], bitmapwidth: ["float", 0], bitmapheight: ["float", 0], bitmapmargins: ["assocarray"], blendcolor: ["color", "0xFFFFFFFF"],
      loaddisplaymode: ["string", "noScale"], loadsync: ["bool"], loadwidth: ["float", 0], loadheight: ["float", 0], loadstatus: ["string", "none"], loadingbitmapuri: ["string"], loadingbitmapopacity: ["float", 1],
      failedbitmapuri: ["string"], failedbitmapopacity: ["float", 1], audioguidetext: ["string"],
    },
  },
  layoutgroup: { name: "LayoutGroup", extends: "group", drawn: true, fields: { layoutdirection: ["string", "vert"], horizalignment: ["string", "left"], vertalignment: ["string", "top"], itemspacings: ["array", []], additemspacingafterchild: ["bool", true] } },
  video: {
    name: "Video", extends: "group", drawn: true,
    fields: {
      content: ["node"], control: ["string"], state: ["string", "none"], position: ["time", 0], duration: ["time", 0], width: ["float", 0], height: ["float", 0], errorcode: ["int", 0], errormsg: ["string"], errorstr: ["string"], errorinfo: ["assocarray"],
      enableui: ["bool", true], enabletrickplay: ["bool", true], mute: ["bool"], loop: ["bool"], seek: ["time", 0], bufferingstatus: ["assocarray"], notificationinterval: ["time", 0.5], streaminfo: ["assocarray"], streamingsegment: ["assocarray"], asyncstopsemantics: ["bool"],
      disablescreensaver: ["bool"], globalcaptionmode: ["string"], timetostartstreaming: ["time", 0], playstartinfo: ["assocarray"], contentiscameraoriented: ["bool"], cgms: ["string"], autoplayafterseek: ["bool", true], seekmode: ["string", "default"],
    },
  },
  audio: { name: "Audio", extends: "node", fields: { content: ["node"], control: ["string"], state: ["string", "none"], position: ["time", 0], duration: ["time", 0], loop: ["bool"], mute: ["bool"] } },
  soundeffect: { name: "SoundEffect", extends: "node", fields: { uri: ["string"], control: ["string"], state: ["string", "none"], loadstatus: ["string", "none"], volume: ["int", 100], channel: ["int", -1] } },
  animationbase: { name: "AnimationBase", extends: "node", fields: { control: ["string"], state: ["string", "stopped"], repeat: ["bool"], delay: ["float", 0] } },
  animation: { name: "Animation", extends: "animationbase", fields: { duration: ["float", 0], easefunction: ["string", "inOutCubic"], easeinpercent: ["float", 0.5], easeoutpercent: ["float", 0.5], optional: ["bool"], willbeskipped: ["bool"] } },
  parallelanimation: { name: "ParallelAnimation", extends: "animationbase", fields: {} },
  sequentialanimation: { name: "SequentialAnimation", extends: "animationbase", fields: {} },
  floatfieldinterpolator: { name: "FloatFieldInterpolator", extends: "node", fields: { key: ["array", []], keyvalue: ["array", []], fieldtointerp: ["string"], reverse: ["bool"], fraction: ["float", 0] } },
  vector2dfieldinterpolator: { name: "Vector2DFieldInterpolator", extends: "node", fields: { key: ["array", []], keyvalue: ["array", []], fieldtointerp: ["string"], reverse: ["bool"], fraction: ["float", 0] } },
  colorfieldinterpolator: { name: "ColorFieldInterpolator", extends: "node", fields: { key: ["array", []], keyvalue: ["array", []], fieldtointerp: ["string"], reverse: ["bool"], fraction: ["float", 0] } },
};
/** Nodes that exist on a device but are only marked in simulated frames. */
const NOT_DRAWN = [
  "Button", "ButtonGroup", "CheckList", "Dialog", "DynamicKeyboard", "DynamicMiniKeyboard", "DynamicPinPad", "InfoPane", "Keyboard", "KeyboardDialog", "LabelList", "MarkupGrid", "MarkupList", "MaskGroup", "MiniKeyboard",
  "MonospaceLabel", "MultiStyleLabel", "Overhang", "PanelSet", "PinDialog", "PinPad", "PosterGrid", "ProgressDialog", "RadioButtonList", "RowList", "ScrollableText", "ScrollingLabel", "StandardDialog", "StandardKeyboardDialog",
  "StandardMessageDialog", "StandardProgressDialog", "TargetGroup", "TargetList", "TextEditBox", "TimeGrid", "VoiceTextEditBox", "ZoomRowList", "BusySpinner", "AnimatedImage",
];
for (const name of NOT_DRAWN) TYPES[name.toLowerCase()] = { name, extends: "group", drawn: true, fields: { width: ["float", 0], height: ["float", 0], content: ["node"] } };

function fieldsOf(type: string): FieldDefs {
  const def = TYPES[type];
  return def ? { ...(def.extends ? fieldsOf(def.extends) : {}), ...def.fields } : {};
}

const NUMERIC = new Set(["int", "float", "time", "double", "longint"]);
const canonical = (type: string): string => {
  const t = type.toLowerCase();
  const same: Record<string, string> = {
    boolean: "bool", integer: "int", str: "string", uri: "string", roarray: "array", stringarray: "array", intarray: "array", floatarray: "array", boolarray: "array", nodearray: "array", colorarray: "array", vector2darray: "array",
    vector2d: "array", rect2d: "dynamic", roassociativearray: "assocarray", longinteger: "longint", object: "dynamic", robytearray: "dynamic",
  };
  return same[t] ?? t;
};

/** A copy, because a node's field never shares an array or assocarray with the script that set or read it. */
export function copyValue(v: any): any {
  const u = unbox(v);
  if (u instanceof RoArray) return new RoArray(u.getElements().map(copyValue));
  if (u instanceof RoAssociativeArray) {
    const out = new RoAssociativeArray([]);
    u.elements.forEach((item: any, key: string) => out.set(str(key), copyValue(item), true));
    return out;
  }
  return u;
}

/** Colours are "0xRRGGBBAA", "#RRGGBB", "#RRGGBBAA" or an integer. */
function parseColor(v: any): number | null {
  const js = toJs(v);
  if (typeof js === "number") return js | 0;
  if (typeof js !== "string") return null;
  const m = /^(?:0x|#)([0-9a-f]{6}|[0-9a-f]{8})$/i.exec(js.trim());
  return m ? parseInt(m[1].length === 6 ? `${m[1]}FF` : m[1], 16) | 0 : null;
}

function convert(type: string, value: any): any | undefined {
  const v = unbox(value);
  const js = toJs(v);
  if (type === "dynamic") return copyValue(v);
  if (NUMERIC.has(type)) {
    if (typeof js !== "number") return undefined;
    return type === "int" ? int(Math.trunc(js)) : type === "longint" ? new T.Int64(js) : type === "double" || type === "time" ? new T.Double(js) : new T.Float(js);
  }
  if (type === "string") return typeof js === "string" ? str(js) : undefined;
  if (type === "bool") return typeof js === "boolean" ? bool(js) : undefined;
  if (type === "color") {
    const c = parseColor(v);
    return c === null ? undefined : int(c);
  }
  if (type === "array") return v instanceof RoArray ? copyValue(v) : isInvalid(v) ? invalid : undefined;
  if (type === "assocarray") return v instanceof RoAssociativeArray ? copyValue(v) : isInvalid(v) ? invalid : undefined;
  if (type === "node") return v instanceof RoSGNode || isInvalid(v) ? v : undefined;
  if (type === "font") return v instanceof RoSGNode || typeof js === "string" || isInvalid(v) ? v : undefined;
  return copyValue(v);
}

/** Text from an XML attribute as a field value. */
function fromXml(type: string, text: string): any {
  if (type === "bool") return bool(/^(true|1)$/i.test(text.trim()));
  if (NUMERIC.has(type)) return convert(type, new T.Double(Number(text)));
  if (type === "string" || type === "font") return str(text);
  if (type === "color") return convert(type, str(text)) ?? int(-1);
  if (type === "array" || type === "assocarray" || type === "dynamic") {
    try {
      return toBrs(JSON.parse(text.replace(/'/g, '"')));
    } catch {
      return type === "array" ? new RoArray([]) : invalid;
    }
  }
  return invalid;
}

const initial = (type: string, v?: unknown): any => {
  if (v !== undefined) return convert(type, toBrs(v)) ?? invalid;
  if (type === "string") return str("");
  if (type === "bool") return bool(false);
  if (NUMERIC.has(type)) return convert(type, int(0));
  if (type === "array") return new RoArray([]);
  if (type === "assocarray") return new RoAssociativeArray([]);
  if (type === "color") return int(-1);
  return invalid;
};

interface Observer {
  who: LiveNode | null;
  /** From onChange in the XML: stays for good. */
  fixed?: boolean;
  call: (event: any) => void;
}

const plain = (v: any) => v && v.kind !== T.ValueKind.Object;

export class LiveField extends NodeModule.Field {
  readonly observers: Observer[] = [];
  /** RokuKit's own ear, for control fields. */
  hook: ((value: any) => void) | null = null;
  constructor(readonly owner: LiveNode, readonly key: string, readonly kindName: string, value: any, readonly loud: boolean) {
    super(value, "string", loud);
  }
  getType(): string {
    return this.kindName;
  }
  getValue(): any {
    const v = (this as any).value;
    return this.kindName === "array" || this.kindName === "assocarray" || this.kindName === "dynamic" ? copyValue(v) : v;
  }
  peek(): any {
    return (this as any).value;
  }
  /** The interpreter adds onChange functions here. */
  addObserver(_mode: string, interpreter: any, callable: any, subscriber: any): void {
    const env = interpreter.environment;
    this.observers.push({ who: subscriber, fixed: true, call: (e) => this.owner.graph.callback(subscriber, env, callable, [e]) });
  }
  canAcceptValue(value: any): boolean {
    const ok = convert(this.kindName, value) !== undefined;
    if (!ok) this.owner.world.warn(`${this.owner.nodeSubtype}.${this.key} is ${this.kindName} and cannot be set to ${describe(value)}`);
    return ok;
  }
  setValue(value: any): void {
    const next = convert(this.kindName, value);
    if (next === undefined) {
      this.canAcceptValue(value);
      return;
    }
    const before = (this as any).value;
    (this as any).value = next;
    const same = before === next || (plain(before) && plain(next) && before.kind === next.kind && toJs(before) === toJs(next));
    if (same && !this.loud) return;
    this.hook?.(next);
    for (const o of [...this.observers]) o.call(new NodeEvent(this.owner, str(this.key), this.getValue()));
  }
}
const describe = (v: any): string => {
  const js = toJs(v);
  return js === null ? "invalid" : typeof js === "object" ? (Array.isArray(js) ? "an array" : v.getComponentName?.() ?? "an object") : `${typeof js} ${JSON.stringify(js)}`;
};

export class LiveNode extends (RoSGNode as { new (fields: any[], subtype: string): any }) {
  readonly world: World;
  readonly graph: SceneGraph;
  constructor(graph: SceneGraph, type: string, subtype: string) {
    super([], subtype);
    this.world = graph.world;
    this.graph = graph;
    this.builtIn = type;
    this.fields.clear();
    const put = (key: string, kind: string, value: any, loud = false) => this.fields.set(key, new LiveField(this as any, key, kind, value, loud));
    put("id", "string", str(""));
    put("focusable", "bool", bool(false));
    put("focusedchild", "node", invalid, true);
    put("change", "assocarray", new RoAssociativeArray([]));
    for (const [key, [kind, value]] of Object.entries(fieldsOf(type))) put(key, kind, initial(kind, value), key === "control" || key === "fire" || key === "seek");
    this.fields.get("role").hook = (v: any) => this.takeRole(toJs(v));
    this.replaceMethods();
    graph.born(this as any);
  }

  js(key: string): any {
    return toJs((this.fields.get(key) as LiveField | undefined)?.peek());
  }
  put(key: string, v: any): void {
    (this.fields.get(key) as LiveField).setValue(toBrs(v));
  }

  /** <Font role="font"/> is not a child but the value of its parent's field. */
  private takeRole(role: string): void {
    const parent = this.getParent();
    if (!role || !(parent instanceof LiveNode)) return;
    parent.removeChildByReference(this);
    const f = parent.fields.get(role.toLowerCase());
    if (f) f.setValue(this);
    else this.world.warn(`${parent.nodeSubtype} has no field ${role}`);
  }

  /** The interpreter creates fields here for <interface> and addField. */
  set(index: any, value: any, loud = false, _kind?: string): any {
    const key = index.value.toLowerCase();
    const f = this.fields.get(key) as LiveField | undefined;
    if (f) f.setValue(value);
    else if (this.creating) this.fields.set(key, new LiveField(this as any, key, "dynamic", copyValue(value), loud));
    else this.world.warn(`${this.nodeSubtype} has no field "${index.value}"`);
    return invalid;
  }
  get(index: any): any {
    const f = this.fields.get(index.value.toLowerCase());
    return f ? f.getValue() : this.getMethod(index.value) || invalid;
  }

  private replaceMethods(): void {
    const world = this.world;
    const addField = (name: string, type: string, loud: boolean): boolean => {
      const key = name.toLowerCase();
      if (!this.fields.has(key)) this.fields.set(key, new LiveField(this as any, key, canonical(type), initial(canonical(type)), loud));
      return true;
    };
    const observe = (it: any, name: string, how: any): boolean => {
      const f = this.fields.get(name.toLowerCase()) as LiveField | undefined;
      if (!f) {
        world.warn(`${this.nodeSubtype} has no field "${name}" to observe`);
        return false;
      }
      const who = it.environment.hostNode instanceof LiveNode ? it.environment.hostNode : null;
      if (how instanceof MessagePortObject) {
        f.observers.push({ who: who as any, call: (e) => how.push(e) });
        return true;
      }
      const target = toJs(how);
      if (typeof target !== "string") return false;
      const env = it.environment;
      const callable = it.getCallableFunction(target);
      if (!callable || !who) {
        world.warn(`observeField("${name}"): there is no function ${target} here`);
        return false;
      }
      f.observers.push({ who: who as any, call: (e) => this.graph.callback(who as any, env, callable, [e]) });
      return true;
    };
    const drop = (it: any, name: string, mine: boolean): boolean => {
      const f = this.fields.get(name.toLowerCase()) as LiveField | undefined;
      if (!f) return true;
      const keep = f.observers.filter((o) => o.fixed || (mine && o.who !== it.environment.hostNode));
      f.observers.splice(0, f.observers.length, ...keep);
      return true;
    };
    this.appendMethods([
      fn("addField", "ssb", (_, name, type, loud) => addField(name, type, loud)),
      fn("addFields", "o", (_, fields) => {
        if (!(fields instanceof RoAssociativeArray)) return false;
        this.creating = true;
        fields.elements.forEach((v: any, k: string) => { if (!this.fields.has(k.toLowerCase())) this.set(str(k), v); });
        this.creating = false;
        return true;
      }),
      fn("setField", "sd", (_, name, v) => {
        const f = this.fields.get(name.toLowerCase());
        if (!f || !f.canAcceptValue(v)) return false;
        f.setValue(v);
        return true;
      }),
      fn("setFields", "o", (_, fields) => {
        if (!(fields instanceof RoAssociativeArray)) return false;
        fields.elements.forEach((v: any, k: string) => this.set(str(k), v));
        return true;
      }),
      fn("update", "o?b", (_, fields, create) => {
        if (!(fields instanceof RoAssociativeArray)) return;
        this.creating = create === true;
        fields.elements.forEach((v: any, k: string) => this.set(str(k), v));
        this.creating = false;
      }),
      fn("observeField", "sd?d", observe),
      fn("observeFieldScoped", "sd?d", observe),
      fn("unobserveField", "s", (it, name) => drop(it, name, false)),
      fn("unobserveFieldScoped", "s", (it, name) => drop(it, name, true)),
      fn("queueFields", "b", () => undefined),
      fn("setFocus", "b", (_, on) => {
        if (on) this.graph.focus(this as any);
        else if (this.graph.focused === (this as any)) this.graph.focus(null);
        return true;
      }),
      fn("hasFocus", "", () => this.graph.focused === (this as any)),
      fn("isInFocusChain", "", () => {
        for (let n: any = this.graph.focused; n instanceof LiveNode; n = n.getParent()) if (n === (this as any)) return true;
        return false;
      }),
      fn("findNode", "s", (_, id) => this.graph.find(this as any, id) ?? invalid),
      fn("getScene", "", () => this.graph.scene ?? invalid),
      fn("isSubtype", "s", (it, type) => this.graph.isA(it, this.nodeSubtype, type)),
      fn("signalBeacon", "s", (_, name) => {
        this.graph.beacons.push({ name, at: world.now() });
        return true;
      }),
      fn("boundingRect", "", () => this.graph.boxOf(this as any, true)),
      fn("localBoundingRect", "", () => this.graph.boxOf(this as any, false)),
      fn("sceneBoundingRect", "", () => this.graph.boxOf(this as any, true)),
      fn("threadInfo", "", () => ({ currentthread: { type: world.thread } })),
    ]);
  }
}
export interface LiveNode {
  nodeSubtype: string;
  fields: Map<string, any>;
  children: LiveNode[];
  m: any;
  builtIn: string;
  creating?: boolean;
  getParent(): any;
  getMethod(name: string): any;
  appendMethods(m: any[]): void;
  removeChildByReference(n: any): boolean;
}

class ScreenEvent extends Native {
  constructor() {
    super("roSGScreenEvent");
    this.define("ifSGScreenEvent", [fn("IsScreenClosed", "", () => true)]);
  }
}

export interface VideoHost {
  /** Asks the outside whether this address plays. */
  play(url: string, done: (error: string | null) => void): () => void;
}
interface Playing {
  since: number;
  url: string;
  stop: () => void;
}

export class SceneGraph {
  scene: LiveNode | null = null;
  focused: LiveNode | null = null;
  closed = false;
  readonly beacons: Array<{ name: string; at: number }> = [];
  readonly videos = new Map<LiveNode, Playing>();
  private port: MessagePortObject | null = null;
  private readonly running = new Map<LiveNode, { from: number; stop: () => void }>();
  private readonly tasks: Array<{ node: LiveNode; stop: boolean }> = [];
  videoHost: VideoHost | null = null;

  constructor(readonly world: World, private readonly images: Images, private readonly fonts: Fonts, private readonly design: { w: number; h: number }) {
    ComponentFactory.addComponentTypes(Object.keys(TYPES).map((type) => [type, (name: string) => new LiveNode(this, type, name && name.toLowerCase() !== type ? name : TYPES[type].name)]));
    NodeModule.mGlobal = new LiveNode(this, "node", "Node");
    NodeModule.mGlobal.fields.delete("role");
    world.unwinding = () => this.tasks.length > 0 && this.tasks[this.tasks.length - 1].stop;
  }

  screenObject(): any {
    const s = new Native("roSGScreen");
    s.define("ifSGScreen", [
      fn("CreateScene", "s", (it, type) => {
        const scene = this.world.asRender(() => NodeModule.createNodeByType(it, str(type)));
        if (!(scene instanceof LiveNode)) {
          this.world.log(`ROKUKIT: there is no scene component "${type}"`, true);
          return invalid;
        }
        this.scene = scene as any;
        this.closed = false;
        if (!this.focused) this.focus(scene as any);
        return scene;
      }),
      fn("GetScene", "", () => this.scene ?? invalid),
      fn("GetGlobalNode", "", () => NodeModule.mGlobal),
      fn("Show", "?d", () => {
        this.shown = true;
        return true;
      }),
      fn("Close", "", () => this.close()),
    ]);
    s.define("ifSetMessagePort", [
      fn("SetMessagePort", "d", (_, p) => void (this.port = p instanceof MessagePortObject ? p : null)),
      fn("GetMessagePort", "", () => this.port ?? invalid),
    ]);
    return s;
  }
  shown = false;

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.shown = false;
    for (const v of this.videos.values()) v.stop();
    this.videos.clear();
    for (const t of this.tasks) t.stop = true;
    this.scene = null;
    this.focused = null;
    this.port?.push(new ScreenEvent());
  }

  /** Runs one of a component's functions with its own m. */
  callback(node: LiveNode, env: any, callable: any, args: any[]): any {
    const it = this.world.interpreter;
    return this.world.asRender(() =>
      it.inSubEnv((sub: any) => {
        sub.environment.hostNode = node;
        sub.environment.setM(node.m);
        sub.environment.setRootM(node.m);
        try {
          return callable.getFirstSatisfiedSignature(args) ? callable.call(sub, ...args) : callable.call(sub);
        } catch (err) {
          if (err instanceof BlockEnd) return (err as any).value ?? invalid;
          throw err;
        }
      }, env)
    );
  }

  private functionOf(node: LiveNode, name: string): { env: any; callable: any } | null {
    const it = this.world.interpreter;
    const def = it.environment.nodeDefMap.get(node.nodeSubtype.toLowerCase());
    if (!def?.environment) return null;
    const callable = it.inSubEnv((sub: any) => sub.getCallableFunction(name), def.environment);
    return callable ? { env: def.environment, callable } : null;
  }

  key(name: string, press: boolean): void {
    if (this.closed || !this.scene) return;
    for (let n: any = this.focused ?? this.scene; n instanceof LiveNode; n = n.getParent()) {
      const f = this.functionOf(n as any, "onkeyevent");
      if (f && toJs(this.callback(n as any, f.env, f.callable, [str(name), bool(press)])) === true) return;
    }
    if (name === "back" && press && this.scene.js("backexitsscene") !== false) this.close();
  }

  focus(node: LiveNode | null): void {
    const chain = (n: LiveNode | null): LiveNode[] => {
      const out: LiveNode[] = [];
      for (let x: any = n; x instanceof LiveNode; x = x.getParent()) out.push(x as any);
      return out;
    };
    const before = chain(this.focused);
    const after = chain(node);
    this.focused = node;
    for (const n of before) if (!after.includes(n)) n.put("focusedchild", invalid);
    after.forEach((n, i) => n.put("focusedchild", i === 0 ? n : after[i - 1]));
  }

  /** Looks among everything that belongs to the same component. */
  find(from: LiveNode, id: string): LiveNode | null {
    if (!id) return null;
    let root: LiveNode = from;
    const isComponent = (n: LiveNode) => this.world.interpreter.environment.nodeDefMap.has(n.nodeSubtype.toLowerCase());
    while (!isComponent(root) && root.getParent() instanceof LiveNode) root = root.getParent();
    const search = (n: LiveNode): LiveNode | null => {
      if (n.js("id") === id) return n;
      for (const c of n.children) {
        const hit = search(c);
        if (hit) return hit;
      }
      return null;
    };
    return search(root);
  }

  isA(it: any, subtype: string, wanted: string): boolean {
    let t: string | undefined = subtype.toLowerCase();
    for (let i = 0; t && i < 50; i++) {
      if (t === wanted.toLowerCase()) return true;
      t = (it.environment.nodeDefMap.get(t)?.extends || TYPES[t]?.extends || (t === "node" ? undefined : "node"))?.toLowerCase();
    }
    return false;
  }

  /** Wires what a new node does when its control field is set. */
  born(node: LiveNode): void {
    const on = (key: string, run: (v: any) => void) => {
      const f = node.fields.get(key) as LiveField | undefined;
      if (f) f.hook = (v) => run(toJs(v));
    };
    switch (node.builtIn) {
      case "timer":
        on("control", (c) => this.timer(node, String(c).toLowerCase()));
        break;
      case "task":
        on("control", (c) => this.task(node, String(c).toLowerCase()));
        break;
      case "animation":
      case "parallelanimation":
      case "sequentialanimation":
        on("control", (c) => this.animate(node, String(c).toLowerCase()));
        break;
      case "poster":
        on("uri", (uri) => this.loadPoster(node, String(uri)));
        break;
      case "video":
        on("control", (c) => this.video(node, String(c).toLowerCase()));
        break;
      case "soundeffect":
        on("uri", (uri) => node.put("loadstatus", this.sound(String(uri)) ? "ready" : "failed"));
        on("control", (c) => {
          if (String(c).toLowerCase() === "play") this.world.sounds.push({ at: this.world.now(), uri: node.js("uri") });
        });
        break;
      case "audio":
        on("control", (c) => {
          if (String(c).toLowerCase() === "play") this.world.sounds.push({ at: this.world.now(), uri: String((node.fields.get("content")?.peek() as LiveNode | undefined)?.js?.("url") ?? "") });
        });
        break;
      default:
        if (NOT_DRAWN.some((n) => n.toLowerCase() === node.builtIn)) this.world.warn(`${TYPES[node.builtIn].name} is not simulated: frames show an outline in its place`);
    }
  }

  private sound(uri: string): boolean {
    const data = this.fileOf(uri);
    const ok = !!data && Buffer.from(data.slice(0, 12)).toString("latin1").replace(/^RIFF....WAVE$/s, "wav") === "wav";
    if (!ok && uri) this.world.warn(data ? `${uri} is not a WAV file` : `sound not found: ${uri}`);
    return ok;
  }
  fileOf: (uri: string) => Uint8Array | null = () => null;

  private timer(node: LiveNode, control: string): void {
    this.running.get(node)?.stop();
    this.running.delete(node);
    if (control !== "start") return;
    const arm = (): void => {
      const stop = this.world.after(Math.max(1, node.js("duration") * 1000), () => {
        this.running.delete(node);
        if (node.js("repeat")) arm();
        node.put("fire", this.world.now() / 1000);
      });
      this.running.set(node, { from: this.world.now(), stop });
    };
    arm();
  }

  private task(node: LiveNode, control: string): void {
    if (control === "stop" || control === "done") {
      const t = this.tasks.find((x) => x.node === node);
      if (t) t.stop = true;
      else node.put("state", "stop");
      return;
    }
    if (control !== "run") return;
    this.world.soon(() => {
      const name = node.js("functionname");
      const f = name ? this.functionOf(node, name) : null;
      if (!f) {
        this.world.log(`ROKUKIT: Task ${node.nodeSubtype} has no function "${name}"`, true);
        node.put("state", "done");
        return;
      }
      if (this.tasks.length) this.world.warn(`Task ${node.nodeSubtype} started while ${this.tasks[this.tasks.length - 1].node.nodeSubtype} runs: the simulator holds the older one up until the newer one ends`);
      const entry = { node, stop: false };
      this.tasks.push(entry);
      node.put("state", "run");
      const it = this.world.interpreter;
      const before = this.world.thread;
      this.world.thread = "task";
      try {
        it.inSubEnv((sub: any) => {
          sub.environment.hostNode = node;
          sub.environment.setM(node.m);
          sub.environment.setRootM(node.m);
          return f.callable.call(sub);
        }, f.env);
      } catch (err) {
        if (!(err instanceof BlockEnd) && !(err instanceof Unwind && entry.stop && !this.world.exiting)) throw err;
      } finally {
        this.world.thread = before;
        this.tasks.splice(this.tasks.indexOf(entry), 1);
      }
      node.put("state", entry.stop ? "stop" : "done");
    });
  }

  private lengthOf(a: LiveNode): number {
    const own = a.js("delay") * 1000;
    if (a.builtIn === "animation") return own + a.js("duration") * 1000;
    const kids = a.children.filter((c) => c.builtIn?.endsWith("animation")).map((c) => this.lengthOf(c));
    return own + (a.builtIn === "parallelanimation" ? Math.max(0, ...kids) : kids.reduce((x, y) => x + y, 0));
  }
  private pose(a: LiveNode, t: number): void {
    const at = t - a.js("delay") * 1000;
    if (a.builtIn === "animation") {
      const d = a.js("duration") * 1000;
      const f = ease(a.js("easefunction"), d > 0 ? Math.max(0, Math.min(1, at / d)) : 1);
      for (const c of a.children) this.interpolate(c, f);
      return;
    }
    let start = 0;
    for (const c of a.children) {
      if (!c.builtIn?.endsWith("animation")) continue;
      if (a.builtIn === "parallelanimation") this.pose(c, at);
      else {
        if (at >= start) this.pose(c, at - start);
        start += this.lengthOf(c);
      }
    }
  }
  private interpolate(node: LiveNode, fraction: number): void {
    const keys = node.js("key") as number[] | null;
    const values = node.js("keyvalue") as any[] | null;
    const target = String(node.js("fieldtointerp") ?? "");
    const dot = target.lastIndexOf(".");
    if (!keys?.length || !values?.length || dot < 1) return;
    const f = node.js("reverse") ? 1 - fraction : fraction;
    let i = keys.findIndex((k) => k > f);
    if (i < 0) i = keys.length;
    const [a, b] = [Math.max(0, i - 1), Math.min(values.length - 1, i)];
    const span = (keys[b] ?? 1) - (keys[a] ?? 0);
    const p = b === a || span <= 0 ? 0 : Math.max(0, (f - keys[a]) / span);
    const mix = (x: number, y: number) => x + (y - x) * p;
    let v: any;
    if (node.builtIn === "colorfieldinterpolator") {
      const [c, d] = [parseColor(toBrs(values[a])) ?? 0, parseColor(toBrs(values[b])) ?? 0];
      v = [24, 16, 8, 0].reduce((sum, s) => sum | (Math.round(mix((c >>> s) & 255, (d >>> s) & 255)) << s), 0);
    } else v = Array.isArray(values[a]) ? values[a].map((x: number, k: number) => mix(x, values[b][k])) : mix(values[a], values[b]);
    const owner = this.find(node, target.slice(0, dot));
    if (owner) owner.put(target.slice(dot + 1).toLowerCase(), Array.isArray(v) ? new RoArray(v.map((x: number) => new T.Float(x))) : node.builtIn === "colorfieldinterpolator" ? v : new T.Float(v));
    else this.world.warn(`interpolator: no node "${target.slice(0, dot)}" in this component`);
  }
  private animate(node: LiveNode, control: string): void {
    this.running.get(node)?.stop();
    const length = this.lengthOf(node);
    if (control === "finish") this.pose(node, length);
    if (control !== "start") {
      this.running.delete(node);
      node.put("state", control === "pause" ? "paused" : "stopped");
      return;
    }
    const from = this.world.now();
    const step = (): void => {
      const t = this.world.now() - from;
      const again = node.js("repeat") && length > 0;
      this.world.asRender(() => this.pose(node, again ? t % length : Math.min(t, length)));
      if (t < length || again) this.running.set(node, { from, stop: this.world.after(33, step) });
      else {
        this.running.delete(node);
        node.put("state", "stopped");
      }
    };
    node.put("state", "running");
    this.running.set(node, { from, stop: this.world.after(0, step) });
  }

  private loadPoster(node: LiveNode, uri: string): void {
    if (!uri) {
      node.put("loadstatus", "none");
      return;
    }
    if (/^https?:/i.test(uri)) {
      this.world.warn(`Poster ${uri}: pictures from the network are not loaded in the simulator`);
      node.put("loadstatus", "failed");
      return;
    }
    const s = this.images.get(uri);
    if (s) {
      const nine = isNinePatch(uri);
      node.put("bitmapwidth", s.width - (nine ? 2 : 0));
      node.put("bitmapheight", s.height - (nine ? 2 : 0));
    }
    // On a device the picture comes a little later, even from the package.
    this.world.after(1, () => node.js("uri") === uri && this.world.asRender(() => node.put("loadstatus", s ? "ready" : "failed")));
  }

  private video(node: LiveNode, control: string): void {
    const now = this.videos.get(node);
    if (control === "stop" || control === "none") {
      now?.stop();
      this.videos.delete(node);
      node.put("state", "stopped");
      return;
    }
    if (control === "pause") node.put("state", "paused");
    if (control === "resume" && now) node.put("state", "playing");
    if (control !== "play") return;
    now?.stop();
    const content = node.fields.get("content")?.peek() as LiveNode | undefined;
    const url = content instanceof LiveNode ? String(content.js("url") ?? "") : "";
    const fail = (why: string) => {
      this.videos.delete(node);
      node.put("errorcode", -3);
      node.put("errormsg", why);
      node.put("state", "error");
    };
    node.put("position", 0);
    node.put("state", "buffering");
    if (!url || !this.videoHost) {
      this.world.after(1, () => fail(url ? "Video needs the network, which is switched off" : "Video has no content"));
      return;
    }
    let ticking: () => void = () => {};
    const cancel = this.videoHost.play(url, (error) =>
      this.world.asRender(() => {
        if (this.videos.get(node) !== entry) return;
        if (error) {
          fail(error);
          return;
        }
        entry.since = this.world.now();
        node.put("state", "playing");
        const tick = () => {
          ticking = this.world.after(Math.max(0.1, node.js("notificationinterval") ?? 0.5) * 1000, () => {
            if (node.js("state") === "playing") node.put("position", (this.world.now() - entry.since) / 1000);
            tick();
          });
        };
        tick();
      })
    );
    const entry: Playing = { since: this.world.now(), url, stop: () => { cancel(); ticking(); } };
    this.videos.set(node, entry);
  }

  // ---- drawing

  fontOf(node: LiveNode): SizedFont {
    const f = node.fields.get("font")?.peek();
    if (f instanceof LiveNode) {
      const size = Math.max(1, Math.round(f.js("size") ?? 24));
      const uri = String(f.js("uri") ?? "");
      if (/^font:/i.test(uri)) return systemFont(size, /bold/i.test(uri));
      const face = uri ? this.fonts.load(uri) : null;
      return face ? new SizedFont(face, size) : systemFont(size, false);
    }
    const name = String(toJs(f) ?? "font:MediumSystemFont").toLowerCase();
    // Sizes for a 1080p design; a 720p design has its own, smaller by the same share as everything else.
    const size = (this.design.h / 1080) * (name.includes("smallest") ? 27 : name.includes("small") ? 33 : name.includes("extralarge") ? 54 : name.includes("large") ? 45 : 36);
    return systemFont(size, name.includes("bold"));
  }

  /** The lines of a Label, and the box they fill. */
  layout(node: LiveNode): { font: SizedFont; lines: string[]; w: number; h: number; cut: boolean; step: number } {
    const font = this.fontOf(node);
    const text = String(node.js("text") ?? "");
    const boxW = node.js("width") || 0;
    const boxH = node.js("height") || 0;
    const step = font.lineHeight + (node.js("linespacing") ?? 8);
    let lines = node.js("wrap") && boxW > 0 ? font.wrap(text, boxW) : text.split(/\r\n|\r|\n/);
    let room = node.js("maxlines") > 0 ? node.js("maxlines") : Infinity;
    if (boxH > 0 && node.js("wrap")) room = Math.min(room, Math.max(1, Math.floor((boxH + step - font.lineHeight) / step)));
    let cut = false;
    if (lines.length > room) {
      lines = lines.slice(0, room);
      lines[room - 1] += "\u2026";
      cut = true;
    }
    if (boxW > 0) {
      lines = lines.map((line) => {
        if (font.measure(line) <= boxW + 0.5) return line;
        cut = true;
        let n = line.length;
        while (n > 0 && font.measure(`${line.slice(0, n).trimEnd()}\u2026`) > boxW) n--;
        return `${line.slice(0, n).trimEnd()}\u2026`;
      });
    }
    const wide = Math.max(0, ...lines.map((l) => font.measure(l)));
    return { font, lines, w: boxW || wide, h: boxH || (text ? (lines.length - 1) * step + font.lineHeight : 0), cut, step };
  }

  private sizeOf(node: LiveNode): { w: number; h: number } {
    if (node.builtIn === "label") return this.layout(node);
    if (node.builtIn === "simplelabel") {
      const f = systemFont(node.js("fontsize"), false);
      return { w: f.measure(node.js("text")), h: f.lineHeight };
    }
    if (node.builtIn === "poster") return { w: node.js("width") || node.js("bitmapwidth") || 0, h: node.js("height") || node.js("bitmapheight") || 0 };
    return { w: node.js("width") || 0, h: node.js("height") || 0 };
  }

  private local(node: LiveNode): Matrix {
    const [tx, ty] = node.js("translation") ?? [0, 0];
    const [sx, sy] = node.js("scale") ?? [1, 1];
    const [cx, cy] = node.js("scalerotatecenter") ?? [0, 0];
    const angle = node.js("rotation") || 0;
    if (sx === 1 && sy === 1 && !angle) return translate(tx || 0, ty || 0);
    return multiply(translate((tx || 0) + cx, (ty || 0) + cy), multiply(multiply(rotate(angle), scale(sx, sy)), translate(-cx, -cy)));
  }

  /** Where a LayoutGroup puts each child. */
  private offsets(node: LiveNode): Map<LiveNode, [number, number]> {
    const out = new Map<LiveNode, [number, number]>();
    const horiz = node.js("layoutdirection") === "horiz";
    const gaps = (node.js("itemspacings") as number[]) ?? [];
    const boxes = node.children.filter((c) => TYPES[c.builtIn]?.drawn && c.js("visible") !== false).map((c) => ({ c, b: this.bounds(c, IDENTITY) }));
    let along = 0;
    boxes.forEach(({ b }, i) => (along += (horiz ? b.w : b.h) + (i < boxes.length - 1 ? gaps[Math.min(i, gaps.length - 1)] ?? 0 : 0)));
    const [ha, va] = [node.js("horizalignment"), node.js("vertalignment")];
    const lead = (total: number, align: string) => (align === "center" ? -total / 2 : align === "right" || align === "bottom" ? -total : 0);
    let at = lead(along, horiz ? ha : va);
    boxes.forEach(({ c, b }, i) => {
      const size = horiz ? b.h : b.w;
      const align = horiz ? va : ha;
      const side = lead(0, align) + (align === "center" ? -size / 2 : align === "right" || align === "bottom" ? -size : 0);
      out.set(c, horiz ? [at - b.x, side - b.y] : [side - b.x, at - b.y]);
      at += (horiz ? b.w : b.h) + (gaps[Math.min(i, gaps.length - 1)] ?? 0);
    });
    return out;
  }

  private bounds(node: LiveNode, m: Matrix): Rect {
    const at = multiply(m, this.local(node));
    const { w, h } = this.sizeOf(node);
    let r: Rect | null = null;
    const add = (b: Rect | null) => {
      if (!b || (b.w === 0 && b.h === 0)) return;
      if (!r) r = b;
      else {
        const [x, y] = [Math.min(r.x, b.x), Math.min(r.y, b.y)];
        r = { x, y, w: Math.max(r.x + r.w, b.x + b.w) - x, h: Math.max(r.y + r.h, b.y + b.h) - y };
      }
    };
    if (w || h) add(boxAt(at, w, h));
    const layout = node.builtIn === "layoutgroup" ? this.offsets(node) : null;
    for (const c of node.children) {
      if (!TYPES[c.builtIn]?.drawn || c.js("visible") === false) continue;
      const o = layout?.get(c);
      add(this.bounds(c, o ? multiply(at, translate(o[0], o[1])) : at));
    }
    return r ?? { x: at[4], y: at[5], w: 0, h: 0 };
  }

  boxOf(node: LiveNode, moved: boolean): Record<string, number> {
    const b = this.bounds(node, IDENTITY);
    const [tx, ty] = moved ? [0, 0] : node.js("translation") ?? [0, 0];
    return { x: b.x - tx, y: b.y - ty, width: b.w, height: b.h };
  }

  /** Draws the scene as it is now. */
  render(width: number, height: number, videoFrame: (n: LiveNode) => Surface | null, into?: Surface | null): { surface: Surface; texts: SeenText[] } {
    const s = into && into.width === width && into.height === height ? into : new Surface(width, height);
    const texts: SeenText[] = [];
    s.clear({ r: 0, g: 0, b: 0, a: 255 });
    if (!this.scene || !this.shown) return { surface: s, texts };
    const k = width / this.design.w;
    const view = scale(k, height / this.design.h);
    const back = this.scene.js("backgrounduri");
    s.fillRect(0, 0, width, height, rgba(this.scene.js("backgroundcolor"), 1));
    if (back) {
      const img = this.images.get(back);
      if (img) s.blit(img, scale(width / img.width, height / img.height));
    }
    this.draw(this.scene, s, view, 1, undefined, texts, videoFrame);
    const dialog = this.scene.fields.get("dialog")?.peek();
    if (dialog instanceof LiveNode) this.draw(dialog, s, view, 1, undefined, texts, videoFrame);
    return { surface: s, texts };
  }

  private draw(node: LiveNode, s: Surface, parent: Matrix, dim: number, clip: Rect | undefined, texts: SeenText[], videoFrame: (n: LiveNode) => Surface | null): void {
    if (!TYPES[node.builtIn]?.drawn || node.js("visible") === false) return;
    const opacity = dim * (node.js("opacity") ?? 1);
    if (opacity <= 0.002) return;
    const m = multiply(parent, this.local(node));
    const { w, h } = this.sizeOf(node);
    const cut = toRect(node.js("clippingrect"));
    if (cut) {
      const b = boxAt(multiply(m, translate(cut.x, cut.y)), cut.w, cut.h);
      clip = clip ? intersect(clip, b) : b;
    }
    switch (node.builtIn) {
      case "rectangle": {
        const c = rgba(node.js("color"), opacity);
        if (m[1] === 0 && m[2] === 0) {
          const b = boxAt(m, w, h);
          s.fillRect(b.x, b.y, b.w, b.h, c, { blend: node.js("blendingenabled") !== false, clip });
        } else {
          DOT.clear({ r: 255, g: 255, b: 255, a: 255 });
          s.blit(DOT, multiply(m, scale(w / DOT.width, h / DOT.height)), { tint: c, clip });
        }
        break;
      }
      case "poster":
        this.drawPoster(node, s, m, w, h, opacity, clip);
        break;
      case "label":
      case "simplelabel":
        this.drawText(node, s, m, opacity, clip, texts);
        break;
      case "video": {
        const [vw, vh] = [w || this.design.w, h || this.design.h];
        const frame = this.videos.has(node) ? videoFrame(node) : null;
        const b = boxAt(m, vw, vh);
        s.fillRect(b.x, b.y, b.w, b.h, { r: 0, g: 0, b: 0, a: Math.round(255 * opacity) }, { clip });
        if (frame) s.blit(frame, multiply(m, scale(vw / frame.width, vh / frame.height)), { clip, tint: { r: 255, g: 255, b: 255, a: Math.round(255 * opacity) } });
        break;
      }
      default:
        if (NOT_DRAWN.includes(TYPES[node.builtIn].name)) {
          const b = boxAt(m, w || 400, h || 200);
          for (const [x, y, bw, bh] of [[b.x, b.y, b.w, 3], [b.x, b.y + b.h - 3, b.w, 3], [b.x, b.y, 3, b.h], [b.x + b.w - 3, b.y, 3, b.h]]) s.fillRect(x, y, bw, bh, { r: 255, g: 0, b: 255, a: 255 }, { clip });
          s.text(`${TYPES[node.builtIn].name} (not simulated)`, b.x + 12, b.y + 10, systemFont(22, false), { r: 255, g: 0, b: 255, a: 255 }, clip);
        }
    }
    const layout = node.builtIn === "layoutgroup" ? this.offsets(node) : null;
    for (const c of node.children) {
      const o = layout?.get(c);
      this.draw(c, s, o ? multiply(m, translate(o[0], o[1])) : m, opacity, clip, texts, videoFrame);
    }
  }

  private drawPoster(node: LiveNode, s: Surface, m: Matrix, w: number, h: number, opacity: number, clip?: Rect): void {
    const uri = node.js("uri");
    if (!uri || /^https?:/i.test(uri)) return;
    const img = this.images.get(uri);
    if (!img || !w || !h) return;
    const tint = rgba(node.js("blendcolor"), opacity);
    if (isNinePatch(uri)) {
      this.drawStretched(s, uri, img, m, w, h, tint, clip);
      return;
    }
    const mode = String(node.js("loaddisplaymode")).toLowerCase();
    const [kx, ky] = [w / img.width, h / img.height];
    if (mode === "scaletofit" || mode === "limitsize") {
      const k = Math.min(kx, ky, mode === "limitsize" ? 1 : Infinity);
      s.blit(img, multiply(m, multiply(translate((w - img.width * k) / 2, (h - img.height * k) / 2), scale(k, k))), { tint, clip });
    } else if (mode === "scaletozoom") {
      const k = Math.max(kx, ky);
      const [fw, fh] = [w / k, h / k];
      s.blit(img, multiply(m, scale(k, k)), { tint, clip, from: { x: Math.round((img.width - fw) / 2), y: Math.round((img.height - fh) / 2), w: Math.round(fw), h: Math.round(fh) } });
    } else s.blit(img, multiply(m, scale(kx, ky)), { tint, clip });
  }

  /** Finished cards by picture, size and colour: a scene redraws the same few again and again. The oldest goes first. */
  private readonly cards = new Map<string, Surface>();
  private cardPixels = 0;
  private drawStretched(s: Surface, uri: string, img: Surface, m: Matrix, w: number, h: number, tint: Rgba, clip?: Rect): void {
    const [x, y] = [Math.floor(m[4]), Math.floor(m[5])];
    const [cw, ch] = [Math.ceil(m[4] - x + w * m[0]) + 1, Math.ceil(m[5] - y + h * m[3]) + 1];
    // tmp:/ files change under the same name; turned, mirrored and huge cards are rare.
    if (!/^pkg:/i.test(uri) || m[1] !== 0 || m[2] !== 0 || !(m[0] > 0) || !(m[3] > 0) || cw * ch > MAX_CARD_PIXELS) {
      drawNinePatch(s, img, m, w, h, tint, clip);
      return;
    }
    const key = [uri.toLowerCase(), w, h, m[0], m[3], m[4] - x, m[5] - y, tint.r, tint.g, tint.b].join("|");
    let card = this.cards.get(key);
    if (card) this.cards.delete(key);
    else {
      card = new Surface(cw, ch);
      drawNinePatch(card, img, [m[0], 0, 0, m[3], m[4] - x, m[5] - y], w, h, { ...tint, a: 255 });
      this.cardPixels += cw * ch;
      for (const [k, old] of this.cards) {
        if (this.cardPixels <= 4 * MAX_CARD_PIXELS) break;
        this.cards.delete(k);
        this.cardPixels -= old.width * old.height;
      }
    }
    this.cards.set(key, card);
    s.blit(card, translate(x, y), { tint: { r: 255, g: 255, b: 255, a: tint.a }, clip });
  }

  private drawText(node: LiveNode, s: Surface, m: Matrix, opacity: number, clip: Rect | undefined, texts: SeenText[]): void {
    const simple = node.builtIn === "simplelabel";
    const text = String(node.js("text") ?? "");
    if (!text) return;
    let l: ReturnType<SceneGraph["layout"]>;
    if (simple) {
      const uri = node.js("fonturi");
      const face = uri ? this.fonts.load(uri) : null;
      const f = face ? new SizedFont(face, node.js("fontsize")) : systemFont(node.js("fontsize"), false);
      l = { font: f, lines: [text], w: f.measure(text), h: f.lineHeight, cut: false, step: f.lineHeight };
      const [ho, vo] = [node.js("horizorigin"), node.js("vertorigin")];
      m = multiply(m, translate(ho === "center" ? -l.w / 2 : ho === "right" ? -l.w : 0, vo === "center" ? -l.h / 2 : vo === "bottom" ? -l.h : vo === "baseline" ? -f.ascent : 0));
    } else l = this.layout(node);
    const c = rgba(node.js("color"), opacity);
    const [ha, va] = simple ? ["left", "top"] : [node.js("horizalign"), node.js("vertalign")];
    const tall = (l.lines.length - 1) * l.step + l.font.lineHeight;
    const top = va === "center" ? (l.h - tall) / 2 : va === "bottom" ? l.h - tall : 0;
    const straight = m[1] === 0 && m[2] === 0 && m[0] > 0 && Math.abs(m[0] - m[3]) < 1e-6;
    // Letters are made at the size they end up on the screen, like on a device, so scaled scenes stay sharp.
    const font = straight && m[0] !== 1 ? new SizedFont(l.font.face, Math.max(1, l.font.size * m[0])) : l.font;
    l.lines.forEach((line, i) => {
      if (!line) return;
      const wide = l.font.measure(line);
      const x = ha === "center" ? (l.w - wide) / 2 : ha === "right" ? l.w - wide : 0;
      const at = multiply(m, translate(x, top + i * l.step));
      if (straight) s.text(line, at[4], at[5], font, c, clip);
      else {
        const pic = new Surface(Math.min(4096, Math.ceil(wide) + 4), Math.min(4096, l.font.lineHeight + 4));
        pic.text(line, 0, 0, l.font, { ...c, a: 255 });
        s.blit(pic, at, { tint: { r: 255, g: 255, b: 255, a: c.a }, clip });
      }
      const b = boxAt(at, wide, l.font.ascent + l.font.descent);
      texts.push({ text: line, x: b.x, y: b.y, w: b.w, h: b.h, ...(l.cut ? { cut: true } : {}) });
    });
  }

  /** The tree as plain data, for reports. `rect` is where a node is in the scene, in the channel's design coordinates. */
  tree(node: LiveNode | null = this.scene, depth = 0, parent: Matrix = IDENTITY, count = { left: MAX_TREE_NODES }): unknown {
    if (!node || depth > 40 || count.left-- <= 0) return null;
    const out: Record<string, unknown> = { type: node.nodeSubtype };
    for (const key of ["id", "text", "uri", "visible", "translation", "width", "height", "state"]) {
      const v = node.js(key);
      if (v !== null && v !== undefined && v !== "" && v !== 0 && v !== true) out[key] = v;
    }
    const opacity = node.js("opacity");
    if (typeof opacity === "number" && opacity !== 1) out.opacity = opacity;
    if (this.focused === node) out.focused = true;
    let at = parent;
    if (TYPES[node.builtIn]?.drawn) {
      at = multiply(parent, this.local(node));
      const { w, h } = this.sizeOf(node);
      const box = w && h ? boxAt(at, w, h) : this.bounds(node, parent);
      out.rect = [box.x, box.y, box.w, box.h].map((v) => Math.round(v * 10) / 10);
    }
    if (node.children.length) {
      const layout = node.builtIn === "layoutgroup" ? this.offsets(node) : null;
      const kids: unknown[] = [];
      for (const c of node.children) {
        const o = layout?.get(c);
        const kid = this.tree(c, depth + 1, o ? multiply(at, translate(o[0], o[1])) : at, count);
        if (!kid) {
          out.more = node.children.length - kids.length;
          break;
        }
        kids.push(kid);
      }
      out.children = kids;
    }
    return out;
  }
}

/** An inspector has no use for more, and a catalogue of content nodes can be huge. */
const MAX_TREE_NODES = 4000;
const MAX_CARD_PIXELS = 1920 * 1080 * 2;
const DOT = new Surface(4, 4);
const isNinePatch = (uri: string) => /\.9\.png$/i.test(uri);

function rgba(value: any, opacity: number): Rgba {
  const v = (typeof value === "number" ? value : parseColor(toBrs(value)) ?? -1) >>> 0;
  return { r: v >>> 24, g: (v >>> 16) & 255, b: (v >>> 8) & 255, a: Math.round((v & 255) * Math.max(0, Math.min(1, opacity))) };
}
function toRect(v: any): Rect | null {
  const [x, y, w, h] = Array.isArray(v) ? v : v && typeof v === "object" ? [v.x, v.y, v.width, v.height] : [0, 0, 0, 0];
  return w > 0 && h > 0 ? { x: x || 0, y: y || 0, w, h } : null;
}
function boxAt(m: Matrix, w: number, h: number): Rect {
  const xs = [m[4], m[4] + m[0] * w, m[4] + m[2] * h, m[4] + m[0] * w + m[2] * h];
  const ys = [m[5], m[5] + m[1] * w, m[5] + m[3] * h, m[5] + m[1] * w + m[3] * h];
  const [x, y] = [Math.min(...xs), Math.min(...ys)];
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}
function intersect(a: Rect, b: Rect): Rect {
  const [x, y] = [Math.max(a.x, b.x), Math.max(a.y, b.y)];
  return { x, y, w: Math.max(0, Math.min(a.x + a.w, b.x + b.w) - x), h: Math.max(0, Math.min(a.y + a.h, b.y + b.h) - y) };
}
function ease(name: string, t: number): number {
  const n = String(name).toLowerCase();
  const power = n.includes("quart") ? 4 : n.includes("quint") ? 5 : n.includes("quad") ? 2 : n.includes("expo") ? 6 : 3;
  if (n === "linear" || n === "piecewise") return t;
  if (n.startsWith("inout")) return t < 0.5 ? 2 ** (power - 1) * t ** power : 1 - (-2 * t + 2) ** power / 2;
  if (n.startsWith("in")) return t ** power;
  return 1 - (1 - t) ** power;
}

/** Stretches the middle of a .9.png: black pixels on the top and left edge mark what may stretch. */
export function drawNinePatch(s: Surface, img: Surface, m: Matrix, w: number, h: number, tint: Rgba, clip?: Rect): void {
  const marks = (count: number, at: (i: number) => number): [number, number] => {
    let [a, b] = [-1, -1];
    for (let i = 1; i < count - 1; i++) {
      if (img.data[at(i) * 4 + 3] > 127) {
        if (a < 0) a = i;
        b = i + 1;
      }
    }
    return a < 0 ? [1, count - 1] : [a, b];
  };
  const [x0, x1] = marks(img.width, (i) => i);
  const [y0, y1] = marks(img.height, (i) => i * img.width);
  const cols: Array<[number, number, number, number]> = split(x0, x1, img.width, w);
  const rows: Array<[number, number, number, number]> = split(y0, y1, img.height, h);
  for (const [sy, sh, dy, dh] of rows) {
    for (const [sx, sw, dx, dw] of cols) {
      if (sw <= 0 || sh <= 0 || dw <= 0 || dh <= 0) continue;
      // Pieces meet on whole pixels, or a seam would show between them.
      const a = boxAt(multiply(m, translate(dx, dy)), dw, dh);
      const [px, py] = [Math.round(a.x), Math.round(a.y)];
      const [pw, ph] = [Math.round(a.x + a.w) - px, Math.round(a.y + a.h) - py];
      s.blit(img, multiply(translate(px, py), scale(pw / sw, ph / sh)), { from: { x: sx, y: sy, w: sw, h: sh }, tint, clip });
    }
  }
}
function split(a: number, b: number, size: number, target: number): Array<[number, number, number, number]> {
  const [first, last] = [a - 1, size - 1 - b];
  const k = Math.min(1, target / Math.max(1, first + last));
  return [
    [1, first, 0, first * k],
    [a, b - a, first * k, target - (first + last) * k],
    [b, last, target - last * k, last * k],
  ];
}

/** The interpreter turns XML attributes and default values into fields with this. */
export function patchFieldValues(): void {
  FieldTypes.getBrsValueFromFieldType = (type: string, value?: string) => (value === undefined || value === "" ? initial(canonical(type)) : fromXml(canonical(type), value));
}
