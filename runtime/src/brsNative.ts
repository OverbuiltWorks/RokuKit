/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-var-requires */
// Bridges the embedded BrightScript interpreter and RokuKit's own native components: value conversion, a short way to
// declare components, and corrections of interpreter behaviour that differs from a real device.
import * as fs from "fs";
import * as path from "path";
import { isPathInside } from "./security";

export const T: any = require("brs/lib/brsTypes");
export const Stdlib: any = require("brs/lib/stdlib");
const Json: any = require("brs/lib/stdlib/Json");
const MathLib: any = require("brs/lib/stdlib/Math");
const Boxing: any = require("brs/lib/brsTypes/Boxing");
export const { BrsError }: any = require("brs/lib/Error");
export const FieldTypes: any = require("brs/lib/brsTypes/BrsType");
export const InterpreterModule: any = require("brs/lib/interpreter");
const ParserModule: any = require("brs/lib/parser");
export const BlockEnd: any = require("brs/lib/parser/Statement").BlockEnd;
export const ReturnValue: any = ParserModule.Stmt.ReturnValue;
export const { ComponentFactory }: any = require("brs/lib/brsTypes/components/ComponentFactory");
export const NodeModule: any = require("brs/lib/brsTypes/components/RoSGNode");
export const NodeEvent: any = require("brs/lib/brsTypes/components/RoSGNodeEvent").RoSGNodeEvent;
export const { extendBrsObjects, BrsObjects }: any = require("brs/lib/brsTypes/components/BrsObjects");
export const { BrsComponent }: any = require("brs/lib/brsTypes/components/BrsComponent");
export const { RoAssociativeArray }: any = require("brs/lib/brsTypes/components/RoAssociativeArray");
export const { RoArray }: any = require("brs/lib/brsTypes/components/RoArray");

export const invalid: any = T.BrsInvalid.Instance;
export const bool = (v: boolean): any => T.BrsBoolean.from(v);
export const int = (v: number): any => new T.Int32(v | 0);
export const str = (v: string): any => new T.BrsString(v);

export function unbox(v: any): any {
  return v && Boxing.isUnboxable(v) ? v.unbox() : v;
}
export const isInvalid = (v: any): boolean => v === undefined || v === null || unbox(v) === invalid || unbox(v) === T.Uninitialized?.Instance;

/** BrightScript value -> plain JavaScript. Components come back as they are. */
export function toJs(value: any): any {
  const v = unbox(value);
  if (isInvalid(v)) return null;
  switch (v.kind) {
    case T.ValueKind.Boolean:
      return v.toBoolean();
    case T.ValueKind.String:
      return v.value;
    case T.ValueKind.Int32:
    case T.ValueKind.Float:
    case T.ValueKind.Double:
      return v.getValue();
    case T.ValueKind.Int64:
      return Number(v.getValue());
  }
  if (v instanceof RoArray) return v.getElements().map(toJs);
  if (v instanceof RoAssociativeArray) {
    const out: Record<string, unknown> = {};
    v.elements.forEach((item: any, key: string) => (out[key] = toJs(item)));
    return out;
  }
  return v;
}

/** Plain JavaScript -> BrightScript value. Keys keep their case, as with ParseJson on a device. */
export function toBrs(v: any): any {
  if (v === null || v === undefined) return invalid;
  if (typeof v === "boolean") return bool(v);
  if (typeof v === "string") return str(v);
  if (typeof v === "number") return Number.isInteger(v) ? (Math.abs(v) <= 2147483647 ? int(v) : new T.Int64(v)) : new T.Float(v);
  if (Array.isArray(v)) return new RoArray(v.map(toBrs));
  if (v.kind !== undefined) return v;
  return aa(v);
}
export function aa(v: Record<string, unknown>): any {
  return new RoAssociativeArray(Object.entries(v).map(([k, x]) => ({ name: str(k), value: toBrs(x) })));
}

const KINDS: Record<string, any> = {
  i: T.ValueKind.Int32,
  f: T.ValueKind.Float,
  s: T.ValueKind.String,
  b: T.ValueKind.Boolean,
  o: T.ValueKind.Object,
  d: T.ValueKind.Dynamic,
};

/**
 * A native function. `args` is one letter per argument: i(nteger) f(loat) s(tring) b(oolean) o(bject) d(ynamic); from the
 * "?" on they are optional (and arrive as undefined). Wrong types fail like on a device, with a type mismatch.
 */
export function fn(name: string, args: string, impl: (interpreter: any, ...a: any[]) => any): any {
  const [must, may = ""] = args.split("?");
  const missing = Symbol("missing");
  const list = [...must].map((k, i) => new T.StdlibArgument(`a${i}`, KINDS[k]));
  // An optional argument is any type here and checked below, so that leaving it out differs from passing invalid.
  const optional = [...may].map((k, i) => new T.StdlibArgument(`o${i}`, T.ValueKind.Dynamic, Object.assign(Object.create(Object.getPrototypeOf(invalid)), invalid, { [missing]: true })));
  return new T.Callable(name, {
    signature: { args: [...list, ...optional], returns: T.ValueKind.Dynamic },
    impl: (interpreter: any, ...given: any[]) => {
      const js = given.map((v, i) => {
        if (v && v[missing]) return undefined;
        const kind = i < must.length ? must[i] : may[i - must.length];
        const u = unbox(v);
        if (kind === "o" || kind === "d") return v;
        if (i >= must.length && isInvalid(u)) return undefined;
        const raw = toJs(u);
        if (kind === "s" ? typeof raw !== "string" : kind === "b" ? typeof raw !== "boolean" : typeof raw !== "number") {
          return interpreter.addError(new BrsError(`Type mismatch: argument ${i + 1} of ${name}`, interpreter.location));
        }
        return kind === "i" ? Math.trunc(raw) : raw;
      });
      const r = impl(interpreter, ...js);
      return r === undefined ? invalid : r && r.kind !== undefined ? r : toBrs(r);
    },
  });
}

/** Base of RokuKit's native components. */
export class Native extends (BrsComponent as { new (name: string): any }) {
  readonly kind = T.ValueKind.Object;
  constructor(readonly typeName: string) {
    super(typeName);
  }
  define(iface: string, methods: any[]): void {
    this.registerMethods({ [iface]: methods });
  }
  toString(): string {
    return `<Component: ${this.typeName}>`;
  }
  equalTo(other: unknown): any {
    return bool(this === other);
  }
}

/** roByteArray, which the interpreter does not have. Indexed like an array. */
export class ByteArray extends Native {
  bytes: Uint8Array;
  private readonly need: (n: number) => void;
  constructor(bytes: Uint8Array = new Uint8Array(0)) {
    super("roByteArray");
    this.bytes = bytes;
    const need = (n: number) => {
      if (n <= this.bytes.length) return;
      if (n > 64 * 1024 * 1024) throw new Error("roByteArray is limited to 64 MB in the simulator");
      const next = new Uint8Array(n);
      next.set(this.bytes);
      this.bytes = next;
    };
    this.need = need;
    this.define("ifByteArray", [
      fn("FromAsciiString", "s", (_, s) => void (this.bytes = new Uint8Array(Buffer.from(s, "utf8")))),
      fn("ToAsciiString", "", () => Buffer.from(this.bytes).toString("utf8")),
      fn("FromHexString", "s", (_, s) => void (this.bytes = new Uint8Array(Buffer.from(s, "hex")))),
      fn("ToHexString", "", () => Buffer.from(this.bytes).toString("hex").toUpperCase()),
      fn("FromBase64String", "s", (_, s) => void (this.bytes = new Uint8Array(Buffer.from(s, "base64")))),
      fn("ToBase64String", "", () => Buffer.from(this.bytes).toString("base64")),
      fn("GetSignedByte", "i", (_, i) => ((this.bytes[i] ?? 0) << 24) >> 24),
      fn("GetSignedLong", "i", (_, i) => (((this.bytes[i] ?? 0) | ((this.bytes[i + 1] ?? 0) << 8) | ((this.bytes[i + 2] ?? 0) << 16) | ((this.bytes[i + 3] ?? 0) << 24)) | 0)),
      fn("SetResize", "ib", (_, n) => {
        if (n >= 0) need(n);
      }),
      fn("Slice", "i?i", (_, a, b) => new ByteArray(this.bytes.slice(a, b))),
      fn("ReadFile", "s", (it, p) => {
        const data = readChannelFile(it, p);
        if (data) this.bytes = data;
        return !!data;
      }),
      fn("WriteFile", "s", (it, p) => writeTempFile(it, p, this.bytes)),
    ]);
    this.define("ifArray", [
      fn("Count", "", () => this.bytes.length),
      fn("Clear", "", () => void (this.bytes = new Uint8Array(0))),
      fn("Push", "i", (_, v) => {
        need(this.bytes.length + 1);
        this.bytes[this.bytes.length - 1] = v & 255;
      }),
      fn("Append", "o", (_, other) => {
        if (!(other instanceof ByteArray)) return;
        const at = this.bytes.length;
        const add = other.bytes.slice();
        need(at + add.length);
        this.bytes.set(add, at);
      }),
    ]);
  }
  getElements(): any[] {
    return Array.from(this.bytes, int);
  }
  get(index: any): any {
    if (index.kind === T.ValueKind.String) return this.getMethod(index.value) ?? invalid;
    const v = this.bytes[index.getValue()];
    return v === undefined ? invalid : int(v);
  }
  set(index: any, value: any): any {
    const i = Math.trunc(index.getValue());
    if (!Number.isFinite(i) || i < 0) return invalid;
    if (i >= this.bytes.length) this.need(i + 1);
    this.bytes[i] = toJs(value) & 255;
    return invalid;
  }
}

const fileVolumes: any = require("brs/lib/stdlib/File");
/** The folders and the name in a pkg:/ or tmp:/ address. Null for any other address and for one that leads out of the channel. */
function placeOf(uri: string): { pkg: boolean; parts: string[] } | null {
  const m = /^(pkg|tmp|cachefs):(.*)$/is.exec(uri);
  if (!m) return null;
  const parts: string[] = [];
  for (const part of m[2].split("/")) {
    if (part === "" || part === ".") continue;
    // To Windows a backslash separates folders and a colon names a drive or a stream; in a channel they are neither.
    if (/[\\:\0]/.test(part)) return null;
    if (part !== "..") parts.push(part);
    else if (!parts.pop()) return null;
  }
  return { pkg: m[1].toLowerCase() === "pkg", parts };
}
/** Where a file of the channel is: pkg:/ in its folder on the disk, tmp:/ in the memory of the interpreter. */
function locate(interpreter: any, uri: string): { pkg: boolean; volume: any; file: string } | null {
  const at = placeOf(uri);
  if (!at) return null;
  if (!at.pkg) return { pkg: false, volume: interpreter.temporaryVolume, file: `/${at.parts.join("/")}` };
  const root = path.resolve(interpreter.options.root);
  const file = path.join(root, ...at.parts);
  return isPathInside(root, file) ? { pkg: true, volume: fs, file } : null;
}

/** pkg:/ and tmp:/ files, never anything outside the channel. */
export function readChannelFile(interpreter: any, uri: string): Uint8Array | null {
  try {
    const at = locate(interpreter, uri);
    return at ? new Uint8Array(at.volume.readFileSync(at.file)) : null;
  } catch {
    return null;
  }
}
/** Only tmp:/ can be written. The package is read-only on a device, and here it would be the disk of this computer. */
export function writeTempFile(interpreter: any, uri: string, data: Uint8Array): boolean {
  return changeTemp(interpreter, uri, (volume, file) => volume.writeFileSync(file, Buffer.from(data)));
}
function changeTemp(interpreter: any, uri: string, change: (volume: any, file: string) => void): boolean {
  try {
    const at = locate(interpreter, uri);
    if (!at || at.pkg) return false;
    change(at.volume, at.file);
    return true;
  } catch {
    return false;
  }
}

/** The pattern of MatchFiles: * and ?, [a-z], [^a-z], and a backslash before a character that means itself. */
function filePattern(pattern: string): RegExp {
  const source = pattern.replace(/\\(.)|\[[^\]]+\]|[^A-Za-z0-9_]/gs, (t, plain) => {
    if (plain !== undefined) return /\w/.test(plain) ? plain : `\\${plain}`;
    if (t === "*") return ".*";
    if (t === "?") return ".";
    return t.length > 2 ? t.replace(/\\/g, "\\\\") : t.charCodeAt(0) < 128 ? `\\${t}` : t;
  });
  return new RegExp(`^${source}$`, "is");
}

/**
 * The interpreter's own file functions joined pkg:/ addresses to the folder of the channel without looking at them, so
 * "pkg:/..\\..\\x" read, changed and deleted any file of this computer, and a file that is missing ended the channel.
 */
function patchFiles(): void {
  const list = (it: any, uri: string): string[] => {
    try {
      const at = locate(it, uri);
      return at ? at.volume.readdirSync(at.file).map(String) : [];
    } catch {
      return [];
    }
  };
  const copy = (it: any, from: string, to: string): boolean => {
    const data = readChannelFile(it, from);
    return !!data && writeTempFile(it, to, data);
  };
  const remove = (it: any, uri: string) => changeTemp(it, uri, (volume, file) => volume.unlinkSync(file));
  const all: Record<string, any> = {
    ReadAsciiFile: fn("ReadAsciiFile", "s", (it, uri) => Buffer.from(readChannelFile(it, uri) ?? []).toString("utf8")),
    WriteAsciiFile: fn("WriteAsciiFile", "ss", (it, uri, text) => writeTempFile(it, uri, Buffer.from(text, "utf8"))),
    ListDir: fn("ListDir", "s", list),
    MatchFiles: fn("MatchFiles", "ss", (it, uri, pattern) => {
      try {
        const wanted = filePattern(pattern);
        return list(it, uri).filter((name) => wanted.test(name));
      } catch {
        return [];
      }
    }),
    CopyFile: fn("CopyFile", "ss", copy),
    MoveFile: fn("MoveFile", "ss", (it, from, to) => !placeOf(from)?.pkg && copy(it, from, to) && remove(it, from)),
    DeleteFile: fn("DeleteFile", "s", remove),
    CreateDirectory: fn("CreateDirectory", "s", (it, uri) => changeTemp(it, uri, (volume, file) => volume.mkdirSync(file))),
    DeleteDirectory: fn("DeleteDirectory", "s", (it, uri) => changeTemp(it, uri, (volume, file) => volume.rmdirSync(file))),
    // Run() finds the scripts it is given with these two.
    getVolumeByPath: (it: any, uri: string) => {
      const at = locate(it, uri);
      return at?.pkg ? at.volume : null;
    },
    getPath: (uri: string) => `/${placeOf(uri)?.parts.join("/") ?? ""}`,
  };
  Object.assign(fileVolumes, all);
}

function jsonOf(x: any, seen: Set<any>): string {
  const v = unbox(x);
  if (isInvalid(v)) return "null";
  if (v.kind === T.ValueKind.String) return JSON.stringify(v.value).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  if (v.kind !== T.ValueKind.Object) return String(toJs(v));
  if (seen.has(v)) throw new Error("Nested object reference");
  seen.add(v);
  let out: string;
  if (v instanceof RoArray) out = `[${v.getElements().map((e: any) => jsonOf(e, seen)).join(",")}]`;
  else if (v instanceof RoAssociativeArray) {
    const keys = [...v.elements.keys()].sort();
    out = `{${keys.map((k: string) => `${JSON.stringify(k)}:${jsonOf(v.elements.get(k), seen)}`).join(",")}}`;
  } else throw new Error(`Value type not supported: ${v.getComponentName?.() ?? "unknown"}`);
  seen.delete(v);
  return out;
}

let patched = false;
/** Things a device does and the interpreter does not. Only for the live runtime; unit tests get them too, from brsWorker. */
export function patchInterpreter(): void {
  if (patched) return;
  patched = true;
  const { Callable, StdlibArgument, ValueKind } = T;
  patchFiles();

  // Quotes, backslashes and line breaks in strings were written unescaped, which made invalid JSON.
  Json.FormatJson = new Callable("FormatJson", {
    signature: { args: [new StdlibArgument("x", ValueKind.Dynamic), new StdlibArgument("flags", ValueKind.Dynamic, int(0))], returns: ValueKind.String },
    impl: (interpreter: any, x: any) => {
      try {
        return str(jsonOf(x, new Set()));
      } catch (err) {
        interpreter.stderr.write(`BRIGHTSCRIPT: ERROR: FormatJSON: ${(err as Error).message}\n`);
        return str("");
      }
    },
  });
  // The optional flags ("i": keys in any case) were refused.
  const parse = Json.ParseJson;
  Json.ParseJson = new Callable("ParseJson", {
    signature: { args: [new StdlibArgument("text", ValueKind.String), new StdlibArgument("flags", ValueKind.Dynamic, str(""))], returns: ValueKind.Dynamic },
    impl: (interpreter: any, text: any) => parse.signatures[0].impl(interpreter, text),
  });
  MathLib.Abs = new Callable("Abs", {
    signature: { args: [new StdlibArgument("x", ValueKind.Dynamic)], returns: ValueKind.Dynamic },
    impl: (_: any, x: any) => {
      const v = unbox(x);
      return v.kind === ValueKind.Int32 ? int(Math.abs(v.getValue())) : new T.Float(Math.abs(toJs(v)));
    },
  });

  // Reading a property of invalid ends the channel on a device. Here it quietly gave invalid, which hides the bug.
  const proto = InterpreterModule.Interpreter.prototype;
  proto.visitDottedGet = function visitDottedGet(expression: any) {
    const source = this.evaluate(expression.obj);
    if (T.isIterable(source)) return source.get(new T.BrsString(expression.name.text));
    if (isInvalid(source)) return this.addError(new BrsError(`'Dot' Operator attempted with invalid BrightScript Component or interface reference (.${expression.name.text})`, expression.name.location));
    const boxed = Boxing.isBoxable(source) ? source.box() : source;
    if (boxed instanceof BrsComponent) return boxed.getMethod(expression.name.text) || invalid;
    return this.addError(new BrsError(`Member function or variable not found (.${expression.name.text})`, expression.name.location));
  };

  // `a.b().c()` ran `a.b()` twice: once to find c, once more to find what c belongs to.
  const { Expr } = ParserModule;
  const original = proto.visitCall;
  proto.visitCall = function visitCall(expression: any) {
    const callee = expression.callee;
    if (!(callee instanceof Expr.DottedGet || callee instanceof Expr.IndexedGet) || simple(callee.obj, Expr)) return original.call(this, expression);
    const value = this.evaluate(callee.obj);
    const held = new Expr.Literal(value, callee.obj.location);
    const once = callee instanceof Expr.DottedGet ? new Expr.DottedGet(held, callee.name) : new Expr.IndexedGet(held, callee.index, callee.closingSquare);
    return original.call(this, new Expr.Call(once, expression.closingParen, expression.args));
  };
}
/** Reading it twice changes nothing. */
function simple(e: any, Expr: any): boolean {
  return e instanceof Expr.Variable || e instanceof Expr.Literal || (e instanceof Expr.DottedGet && simple(e.obj, Expr)) || (e instanceof Expr.IndexedGet && simple(e.obj, Expr) && simple(e.index, Expr));
}
