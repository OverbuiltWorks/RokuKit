import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { contactSheet, SheetItem } from "./contactSheet";
import { LiveChannel, LIVE_KEYS } from "./live";
import { SeenText } from "./liveDraw";
import { isLoopback } from "./netBroker";
import { PartyRelay } from "./partyRelay";
import { assertSafeOutputPath, readTextFileCapped } from "./security";
import { sanitizeFrameFileName } from "./frameName";
import { dialWebSocket, WsConnection } from "./wsServer";

/**
 * `rokukit party-test`: a simulated channel on one side, several virtual phones on the other, and a real relay between them.
 * Everything a phone does goes the whole way round: phone, relay, the channel's own network code, the game, the TV picture.
 */

export type PartyAction =
  | "tv" | "wait-tv" | "wait-view" | "join" | "answer" | "choose" | "vote" | "tap" | "draw" | "disconnect" | "reconnect" | "frame" | "wait" | "autoplay" | "offline" | "online" | "restart-relay" | "expect-tv" | "expect-not-tv" | "deeplink";

export interface PartyStep {
  do: PartyAction;
  /** A client's name, several, or "*". */
  who?: string | string[];
  keys?: string[];
  text?: string;
  value?: unknown;
  pick?: number;
  kind?: string;
  name?: string;
  ms?: number;
  times?: number;
  until?: string;
  every?: number;
  contentId?: string;
  mediaType?: string;
}
export interface PartyScript {
  clients: string[];
  steps: PartyStep[];
  /** Host names that lead to the relay, for example the address built into the channel. */
  relayHosts?: string[];
  launch?: Record<string, string>;
  registry?: Record<string, Record<string, string>>;
}

const ACTIONS = new Set<PartyAction>(["tv", "wait-tv", "wait-view", "join", "answer", "choose", "vote", "tap", "draw", "disconnect", "reconnect", "frame", "wait", "autoplay", "offline", "online", "restart-relay", "expect-tv", "expect-not-tv", "deeplink"]);
export const MAX_PARTY_CLIENTS = 24;
const MAX_STEPS = 1000;

export function validatePartyScript(raw: unknown): PartyScript {
  const s = raw as PartyScript;
  if (!s || typeof s !== "object" || !Array.isArray(s.clients) || !Array.isArray(s.steps)) throw new Error('A party script needs { "clients": [...], "steps": [...] }');
  if (s.clients.length < 1 || s.clients.length > MAX_PARTY_CLIENTS) throw new Error(`A party has 1 to ${MAX_PARTY_CLIENTS} clients`);
  if (s.clients.some((c) => typeof c !== "string" || !c.trim() || c.length > 40)) throw new Error("Client names are texts of 1 to 40 characters");
  if (new Set(s.clients).size !== s.clients.length) throw new Error("Client names must differ");
  if (!s.steps.length) throw new Error("The party script has no steps");
  if (s.steps.length > MAX_STEPS) throw new Error(`A party script has at most ${MAX_STEPS} steps`);
  s.steps.forEach((step, i) => {
    if (!step || typeof step !== "object" || !ACTIONS.has(step.do)) throw new Error(`Step #${i}: unknown action '${String((step as PartyStep)?.do).slice(0, 40)}'`);
    const who = step.who === undefined || step.who === "*" ? [] : ([] as string[]).concat(step.who);
    for (const w of who) if (!s.clients.includes(w)) throw new Error(`Step #${i}: there is no client '${String(w).slice(0, 40)}'`);
    for (const k of step.keys ?? []) if (!Object.prototype.hasOwnProperty.call(LIVE_KEYS, String(k).toLowerCase())) throw new Error(`Step #${i}: unknown key '${String(k).slice(0, 40)}'`);
    if (/^(wait-tv|expect-tv|expect-not-tv)$/.test(step.do) && !step.text) throw new Error(`Step #${i}: '${step.do}' needs a text`);
  });
  for (const h of s.relayHosts ?? []) if (!/^[a-z0-9.-]{1,253}$/i.test(h)) throw new Error("relayHosts are host names");
  return s;
}

export interface View {
  v?: number;
  k?: string;
  title?: string;
  text?: string;
  options?: Array<{ id: unknown; label?: string; off?: boolean }>;
  min?: number;
  max?: number;
  step?: number;
  sent?: boolean;
  [key: string]: unknown;
}

/** One phone: joins with a name, shows the view the TV sends, answers it. */
export class VirtualPhone {
  view: View | null = null;
  readonly views: View[] = [];
  id = 0;
  farewell = 0;
  hostHere = true;
  answered = -1;
  private ws: WsConnection | null = null;
  private readonly key = crypto.randomBytes(18).toString("base64url");
  private readonly random: () => number;

  constructor(readonly name: string, private readonly origin: string, private readonly code: () => string, seed: number) {
    let s = seed >>> 0 || 7;
    this.random = () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296;
  }
  get connected(): boolean {
    return !!this.ws?.open;
  }
  async join(): Promise<void> {
    this.farewell = 0;
    // Nothing from before counts: what a test sees next has to come from the relay again.
    this.id = 0;
    this.view = null;
    const wsOrigin = this.origin.replace(/^http:/i, "ws:");
    const ws = await dialWebSocket(`${wsOrigin}/ws/${this.code()}/pad`, { origin: this.origin });
    this.ws = ws;
    ws.handlers = {
      text: (t) => {
        let m: any;
        try {
          m = JSON.parse(t);
        } catch {
          return;
        }
        if (m.t === "in") this.id = m.id;
        else if (m.t === "host") this.hostHere = !!m.on;
        else if (m.t === "bye") this.farewell = m.code;
        else if (m.t === "d" && m.d && typeof m.d === "object") {
          this.view = m.d;
          this.views.push(m.d);
          if (this.views.length > 5000) this.views.shift();
        }
      },
      closed: () => {
        if (this.ws === ws) this.ws = null;
      },
    };
    ws.send(JSON.stringify({ t: "hi", v: 1, name: this.name, key: this.key }));
  }
  say(d: unknown): void {
    if (!this.ws) throw new Error(`${this.name} is not connected`);
    this.ws.send(JSON.stringify({ t: "d", d }));
  }
  /** Any raw frame, to test what a channel does with nonsense. */
  raw(text: string): void {
    this.ws?.send(text);
  }
  answer(a: unknown): void {
    if (!this.view) throw new Error(`${this.name} has nothing to answer`);
    this.answered = this.view.v ?? -1;
    this.say({ v: this.view.v ?? 0, a });
  }
  choose(pick: number | string): void {
    const open = (this.view?.options ?? []).filter((o) => !o.off);
    if (this.view?.k !== "choice" || !open.length) throw new Error(`${this.name} has no choice to make (view: ${this.view?.k ?? "none"})`);
    const o = typeof pick === "string" ? open.find((x) => String(x.label).toLowerCase() === pick.toLowerCase() || x.id === pick) : open[pick % open.length];
    if (!o) throw new Error(`${this.name}: there is no option '${pick}'`);
    this.answer((this.view.max ?? 1) > 1 ? [o.id] : o.id);
  }
  draw(strokes?: number[][]): void {
    if (this.view?.k !== "draw") throw new Error(`${this.name} has nothing to draw (view: ${this.view?.k ?? "none"})`);
    this.answer({ s: strokes ?? scribble(this.random) });
  }
  drop(): void {
    this.ws?.destroy();
    this.ws = null;
  }

  /** Does something sensible with the view it sees. True when it acted. */
  play(words: string[]): boolean {
    const v = this.view;
    if (!this.connected || !v || v.sent) return false;
    const fresh = v.v !== this.answered;
    const r = (n: number) => Math.floor(this.random() * n);
    switch (v.k) {
      case "choice": {
        if (!fresh) return false;
        const open = (v.options ?? []).filter((o) => !o.off);
        if (!open.length) return false;
        const max = v.max ?? 1;
        if (max > 1) {
          const left = [...open];
          this.answer(Array.from({ length: Math.min(max, open.length) }, () => left.splice(r(left.length), 1)[0].id));
        } else this.answer(open[r(open.length)].id);
        return true;
      }
      case "text":
        if (!fresh) return false;
        this.answer(words[r(words.length)].slice(0, v.max ?? 40));
        return true;
      case "number": {
        if (!fresh) return false;
        const [lo, hi, step] = [v.min ?? 0, v.max ?? 100, v.step || 1];
        this.answer(lo + r(Math.floor((hi - lo) / step) + 1) * step);
        return true;
      }
      case "tap":
        this.answer(1);
        return true;
      case "draw":
        if (!fresh) return false;
        this.answer({ s: scribble(this.random) });
        return true;
      default:
        return false;
    }
  }
}

export function scribble(random: () => number): number[][] {
  return Array.from({ length: 4 }, () => {
    let [x, y] = [150 + random() * 700, 150 + random() * 700];
    let a = random() * 6.28;
    const line: number[] = [];
    for (let i = 0; i < 24; i++) {
      line.push(Math.round(x), Math.round(y));
      a += (random() - 0.4) * 0.9;
      x = Math.max(20, Math.min(980, x + Math.cos(a) * 45));
      y = Math.max(20, Math.min(980, y + Math.sin(a) * 45));
    }
    return line;
  });
}

export interface PartyStepResult {
  index: number;
  do: PartyAction;
  ok: boolean;
  detail: string;
  ms: number;
}
export interface PartyResult {
  ok: boolean;
  projectDir: string;
  code: string;
  steps: PartyStepResult[];
  frames: string[];
  sheets: string[];
  /** Script errors and missing simulator parts, from the channel's log. */
  problems: string[];
  /** Text outside the title-safe area or cut off, seen in captured frames. */
  layout: string[];
  tvText: string[];
  durationMs: number;
  error?: string;
}
export interface PartyOptions {
  projectDir: string;
  script?: unknown;
  scriptPath?: string;
  outDir?: string;
  /** A relay on this computer instead of the built-in one. */
  relay?: string;
  width?: number;
  height?: number;
  seed?: number;
  ffmpeg?: string;
  onStep?: (r: PartyStepResult) => void;
}

const WORDS = ["a very small horse", "my neighbour", "cold soup", "the moon", "nobody", "forty ducks", "a left shoe", "Tuesday", "cheese", "an umbrella", "the wrong bus", "a loud hat"];

/** Text that leaves the safe area (2.5 % on each side) or did not fit its label. */
export function layoutProblems(texts: SeenText[], width: number, height: number): string[] {
  const [mx, my] = [width * 0.025, height * 0.025];
  const out: string[] = [];
  for (const t of texts) {
    const what = `"${t.text.slice(0, 48)}"`;
    if (t.cut) out.push(`${what} is cut off`);
    if (t.x < mx - 1 || t.y < my - 1 || t.x + t.w > width - mx + 1 || t.y + t.h > height - my + 1) out.push(`${what} leaves the safe area (${Math.round(t.x)},${Math.round(t.y)} ${Math.round(t.w)}x${Math.round(t.h)})`);
  }
  for (let i = 0; i < texts.length; i++) {
    for (let j = i + 1; j < texts.length; j++) {
      const [a, b] = [texts[i], texts[j]];
      const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      if (w > 4 && h > Math.min(a.h, b.h) * 0.45) out.push(`"${a.text.slice(0, 30)}" and "${b.text.slice(0, 30)}" lie on each other`);
    }
  }
  return out;
}

export async function runPartyTest(o: PartyOptions): Promise<PartyResult> {
  const started = Date.now();
  const projectDir = path.resolve(o.projectDir);
  const result: PartyResult = { ok: false, projectDir, code: "", steps: [], frames: [], sheets: [], problems: [], layout: [], tvText: [], durationMs: 0 };
  const fail = (error: string): PartyResult => ({ ...result, ok: false, error, durationMs: Date.now() - started });
  let script: PartyScript;
  const outDir = path.resolve(o.outDir ?? path.join(projectDir, "dist", "party-frames"));
  try {
    script = validatePartyScript(o.script ?? (o.scriptPath ? JSON.parse(readTextFileCapped(path.resolve(o.scriptPath), 2 * 1024 * 1024)) : undefined));
    assertSafeOutputPath(path.join(outDir, "x.png"), projectDir);
    if (o.relay) {
      const relayUrl = new URL(o.relay);
      if (relayUrl.protocol !== "http:" || !isLoopback(relayUrl.hostname) || relayUrl.username || relayUrl.password) {
        throw new Error("--relay must be an http:// server on this computer, such as http://127.0.0.1:8787");
      }
    }
  } catch (e) {
    return fail(`Invalid party script: ${(e as Error).message}`);
  }
  fs.mkdirSync(outDir, { recursive: true });
  const own = o.relay ? null : await new PartyRelay({ joinBase: `https://${script.relayHosts?.[0] ?? "party.example"}/` }).start();
  const origin = own ? own.origin : new URL(o.relay!).origin;
  const [width, height] = [Math.round(Math.max(320, Math.min(1920, o.width || 1920))), Math.round(Math.max(180, Math.min(1080, o.height || 1080)))];
  let tv: LiveChannel | null = null;
  const shots: SheetItem[] = [];
  const phones = new Map<string, VirtualPhone>();
  try {
    const mapHosts = Object.fromEntries((script.relayHosts ?? []).map((h) => [h.toLowerCase(), origin]));
    tv = await LiveChannel.start({ projectDir, width, height, launch: script.launch, registry: script.registry, seed: o.seed, ffmpeg: o.ffmpeg, net: { allowLocal: true, mapHosts } });
    const live = tv;
    const code = () => {
      if (!live.broker.roomCode) throw new Error("The channel has not opened a room yet");
      return live.broker.roomCode;
    };
    script.clients.forEach((name, i) => phones.set(name, new VirtualPhone(name, origin, code, (o.seed ?? 1) * 977 + i * 131)));
    const whoOf = (s: PartyStep) => (s.who === undefined || s.who === "*" ? [...phones.values()] : ([] as string[]).concat(s.who).map((n) => phones.get(n)!));
    const until = async (test: () => boolean | Promise<boolean>, ms: number) => {
      const end = Date.now() + ms;
      for (;;) {
        if (await test()) return true;
        if (Date.now() > end || live.ended) return false;
        await new Promise((r) => setTimeout(r, 60));
      }
    };
    const capture = async (name: string, caption: string) => {
      const f = await live.frame();
      const file = path.join(outDir, sanitizeFrameFileName(name, `frame-${shots.length + 1}`));
      assertSafeOutputPath(file, projectDir);
      fs.writeFileSync(file, f.png);
      result.frames.push(file);
      shots.push({ png: f.png, caption });
      for (const p of layoutProblems(f.texts, width, height)) {
        const line = `${path.basename(file)}: ${p}`;
        if (!result.layout.includes(line)) result.layout.push(line);
      }
    };

    for (let i = 0; i < script.steps.length; i++) {
      const s = script.steps[i];
      const t0 = Date.now();
      const ms = Math.max(0, Math.min(600000, s.ms ?? 10000));
      let detail = "";
      let ok = true;
      try {
        switch (s.do) {
          case "tv":
            for (let n = 0; n < Math.min(50, s.times ?? 1); n++) for (const k of s.keys ?? []) await live.key(k);
            detail = `keys ${(s.keys ?? []).join(" ")}`;
            break;
          case "deeplink":
            await live.input({ contentid: s.contentId ?? "", mediatype: s.mediaType ?? "" });
            detail = `deep link ${s.contentId}`;
            break;
          case "wait":
            await live.advance(Math.min(60000, s.ms ?? 500));
            detail = `${s.ms ?? 500} ms`;
            break;
          case "wait-tv":
            ok = await live.waitForText(s.text!, ms);
            detail = ok ? `TV shows "${s.text}"` : `TV never showed "${s.text}"; it shows: ${(await live.texts()).map((t) => t.text).join(" | ").slice(0, 400)}`;
            break;
          case "expect-tv":
          case "expect-not-tv": {
            const all = (await live.texts()).map((t) => t.text).join(" ");
            ok = all.toLowerCase().includes(s.text!.toLowerCase()) === (s.do === "expect-tv");
            detail = `${ok ? "as expected" : "NOT as expected"}: "${s.text}"`;
            break;
          }
          case "join":
          case "reconnect": {
            const list = whoOf(s);
            await until(() => !!live.broker.roomCode, ms);
            for (const p of list) if (!p.connected) await p.join();
            ok = await until(() => list.every((p) => p.id > 0 && p.connected), ms);
            detail = list.map((p) => `${p.name}#${p.id}`).join(", ");
            break;
          }
          case "disconnect":
            for (const p of whoOf(s)) p.drop();
            detail = whoOf(s).map((p) => p.name).join(", ");
            break;
          case "wait-view": {
            const list = whoOf(s);
            const fits = (p: VirtualPhone) => (!s.kind || p.view?.k === s.kind) && (!s.text || JSON.stringify(p.view ?? {}).toLowerCase().includes(s.text.toLowerCase()));
            ok = await until(() => list.every(fits), ms);
            detail = list.map((p) => `${p.name}: ${p.view?.k ?? "nothing"}${fits(p) ? "" : ` (${JSON.stringify(p.view).slice(0, 160)})`}`).join(", ");
            break;
          }
          case "answer":
            for (const p of whoOf(s)) p.answer(s.value);
            detail = `${JSON.stringify(s.value)?.slice(0, 80)}`;
            break;
          case "choose":
          case "vote":
            for (const p of whoOf(s)) p.choose(s.text ?? s.pick ?? 0);
            detail = `option ${s.text ?? s.pick ?? 0}`;
            break;
          case "tap":
            for (let n = 0; n < Math.min(500, s.times ?? 1); n++) for (const p of whoOf(s)) p.answer(1);
            detail = `${s.times ?? 1} times`;
            break;
          case "draw":
            for (const p of whoOf(s)) p.draw(s.value as number[][] | undefined);
            detail = "a drawing";
            break;
          case "frame":
            await capture(s.name ?? `frame-${shots.length + 1}`, s.text ?? s.name ?? `step ${i}`);
            detail = path.basename(result.frames[result.frames.length - 1]);
            break;
          case "autoplay": {
            const end = Date.now() + ms;
            const every = Math.max(120, s.every ?? 350);
            const seen = new Set<string>();
            let acts = 0;
            ok = !s.until;
            while (Date.now() < end && !live.ended) {
              for (const p of whoOf(s)) if (p.play(WORDS)) acts++;
              const texts = await live.texts();
              const all = texts.map((t) => t.text).join(" ");
              for (const l of layoutProblems(texts, width, height)) if (l.includes("cut off") || l.includes("safe area")) seen.add(l);
              if (s.name && Math.floor((Date.now() - t0) / 5000) > autoShots(result, s.name)) await capture(`${s.name}-${autoShots(result, s.name) + 1}`, `${s.name} ${Math.round((Date.now() - t0) / 1000)} s`);
              if (s.until && all.toLowerCase().includes(s.until.toLowerCase())) {
                ok = true;
                break;
              }
              await new Promise((r) => setTimeout(r, every));
            }
            detail = `${acts} actions${s.until ? (ok ? `, until "${s.until}"` : `, never saw "${s.until}"`) : ""}`;
            for (const l of seen) if (!result.layout.includes(`autoplay: ${l}`)) result.layout.push(`autoplay: ${l}`);
            break;
          }
          case "offline":
            if (!own) throw new Error("offline needs the built-in relay");
            own.setDown(true);
            break;
          case "online":
            own?.setDown(false);
            break;
          case "restart-relay":
            if (!own) throw new Error("restart-relay needs the built-in relay");
            own.forget();
            break;
        }
      } catch (e) {
        ok = false;
        detail = (e as Error).message;
      }
      if (live.ended) {
        ok = false;
        detail += ` (the channel ended: ${live.ended.error ?? live.ended.reason})`;
      }
      const r: PartyStepResult = { index: i, do: s.do, ok, detail, ms: Date.now() - t0 };
      result.steps.push(r);
      o.onStep?.(r);
      if (!ok) {
        if (!live.ended) await capture(`failed-step-${i}`, `step ${i} failed: ${s.do}`);
        break;
      }
    }
    result.code = live.broker.roomCode ?? "";
    if (!live.ended) result.tvText = (await live.texts()).map((t) => t.text);
    result.problems = [...new Set(live.problems())];
    const bad = result.steps.find((s) => !s.ok);
    result.ok = !bad && result.problems.length === 0 && result.layout.length === 0;
    if (bad) result.error = `Step #${bad.index} (${bad.do}): ${bad.detail}`;
    else if (result.problems.length) result.error = `The channel reported problems: ${result.problems[0]}`;
    else if (result.layout.length) result.error = `Layout problems: ${result.layout[0]}`;
  } catch (e) {
    result.error = (e as Error).message;
  } finally {
    for (const p of phones.values()) p.drop();
    await tv?.stop();
    await own?.stop();
  }
  contactSheet(shots, `${path.basename(projectDir)}: party test, ${script.clients.length} phones`).forEach((png, i) => {
    if (!shots.length) return;
    const file = path.join(outDir, `contact-sheet${i ? `-${i + 1}` : ""}.png`);
    assertSafeOutputPath(file, projectDir);
    fs.writeFileSync(file, png);
    result.sheets.push(file);
  });
  result.durationMs = Date.now() - started;
  return result;
}
const autoShots = (r: PartyResult, name: string) => r.frames.filter((f) => path.basename(f).startsWith(`${name}-`)).length;
