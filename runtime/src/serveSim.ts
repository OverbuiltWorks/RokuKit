import * as path from "path";
import * as readline from "readline";
import { Readable, Writable } from "stream";
import { LiveChannel, LiveInfo } from "./live";
import { LocalNetOptions } from "./netBroker";
import { layoutProblems } from "./party";
import { MAX_SIM_STEPS, SIM_KEY_ACTIONS, validateSimScript } from "./simulator";
import { SimScriptStep } from "./types";

/**
 * `rokukit serve-sim`: one channel that stays running, for the Studio and other editors.
 *
 * One JSON object per line in both directions. A request is { id, cmd, ... } and gets exactly one { id, ok, ... } back:
 *   start     { projectDir, width?, height?, launch?: { contentId, mediaType }, replay?: steps, keepRegistry? }
 *   key       { key }                        up down left right select back play options info replay rewind fastforward home
 *   deeplink  { contentId, mediaType }       arrives while the channel runs (roInput)
 *   tree      {}                             the scene as it is now, with places on the screen and the focus
 *   frame     {}                             the whole picture again
 *   stop      {}
 * In between come events:
 *   { event: "frame", width, height, rects: [[x, y, w, h]...], data }   changed pixels, RGBA, zlib, base64
 *   { event: "log", lines: [{ line, error }...] }
 *   { event: "layout", problems }            text that is cut off, overlaps or leaves the safe area
 *   { event: "ended", reason, error }
 * The end of stdin stops the channel and the process.
 */
export interface ServeSimOptions {
  input: Readable;
  output: Writable;
  net?: LocalNetOptions;
}

const TICK_MS = 30;
/** Drawing gets fast after some repetitions. They happen right after the start, so the first key does not wait for them. */
const WARM_UP_FRAMES = 12;
const MAX_LINES_PER_TICK = 200;

interface StartRequest {
  projectDir: string;
  width: number;
  height: number;
  launch: Record<string, string>;
  replay: SimScriptStep[];
  keepRegistry: boolean;
}

function readStart(m: Record<string, unknown>): StartRequest {
  if (typeof m.projectDir !== "string" || !m.projectDir.trim()) throw new Error("start needs projectDir");
  const size = (v: unknown, or: number) => (Number.isFinite(Number(v ?? or)) ? Number(v ?? or) : or);
  const replay = m.replay === undefined || m.replay === null ? [] : validateSimScript(m.replay);
  if (replay.some((s) => s.action === "screenshot" || s.action === "assert-text" || s.action === "home")) throw new Error("replay takes keys, deeplink and wait only");
  return { projectDir: path.resolve(m.projectDir), width: size(m.width, 1920), height: size(m.height, 1080), launch: m.launch ? readLink(m.launch) : {}, replay, keepRegistry: m.keepRegistry === true };
}
function readLink(v: unknown): Record<string, string> {
  const link = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const [step] = validateSimScript([{ action: "deeplink", contentId: link.contentId, mediaType: link.mediaType }]);
  if (!step.contentId) throw new Error("A deep link needs a contentId");
  return { contentId: step.contentId, mediaType: step.mediaType ?? "" };
}

export async function serveSimulator(o: ServeSimOptions): Promise<void> {
  let tv: LiveChannel | null = null;
  let current: StartRequest | null = null;
  let announced = false;
  /** Real time the channel has not seen yet. A key press borrows a little. */
  let owed = 0;
  let clock = performance.now();
  let logs: Array<{ line: string; error: boolean }> = [];
  let dropped = 0;
  let layout = "";
  let warmUp = 0;

  const send = (m: Record<string, unknown>) => void o.output.write(`${JSON.stringify(m)}\n`);
  const flushLogs = () => {
    if (dropped) logs.push({ line: `ROKUKIT: ${dropped} more lines were printed too fast to show`, error: true });
    if (logs.length) send({ event: "log", lines: logs });
    logs = [];
    dropped = 0;
  };
  const checkEnd = () => {
    if (!tv?.ended || announced) return;
    announced = true;
    flushLogs();
    send({ event: "ended", reason: tv.ended.reason, error: tv.ended.error });
  };
  /** Sends what changed, if anything did. */
  const paint = async (how: "changes" | "full" | "again" = "changes"): Promise<LiveInfo | null> => {
    if (!tv || tv.ended) return null;
    const d = await tv.delta(how);
    if (!d) return null;
    if (d.rects.length && d.data) {
      send({ event: "frame", width: d.width, height: d.height, rects: d.rects, data: d.data.toString("base64") });
      const problems = layoutProblems(d.texts, d.width, d.height);
      if (layout !== problems.join("\n")) {
        layout = problems.join("\n");
        send({ event: "layout", problems });
      }
    }
    return d.info;
  };
  const summary = (i: LiveInfo | null) => (i ? { engine: i.engine, scene: i.scene, focus: i.focus, now: Math.round(i.now), design: i.design } : {});

  const start = async (r: StartRequest): Promise<Record<string, unknown>> => {
    const registry = r.keepRegistry && tv && current?.projectDir === r.projectDir ? (tv.ended ? lastRegistry : (await tv.info())?.registry) : undefined;
    // The new one first: when it does not compile, the running one stays as it is.
    const early: typeof logs = [];
    let mine: LiveChannel | null = null;
    const next = await LiveChannel.start({
      projectDir: r.projectDir,
      width: r.width,
      height: r.height,
      launch: r.launch,
      registry,
      net: o.net,
      onLog: (line, error) => {
        const to = mine === null ? early : mine === tv ? logs : null;
        if (!to) return;
        if (to.length < MAX_LINES_PER_TICK) to.push({ line, error });
        else dropped++;
      },
    });
    mine = next;
    try {
      await next.advance(200);
      let skipped = 0;
      for (const s of r.replay) {
        if (next.ended) skipped++;
        else if (s.action === "wait") await next.advance(s.ms ?? 100);
        else if (s.action === "deeplink") await next.input({ contentid: s.contentId ?? "", mediatype: s.mediaType ?? "" });
        else await next.key(s.action);
      }
      if (skipped) early.push({ line: `ROKUKIT: the channel ended while its keys were repeated; ${skipped} were left out`, error: true });
      const old = tv;
      tv = next;
      current = r;
      announced = false;
      layout = "";
      logs = [...early];
      [owed, clock] = [0, performance.now()];
      await old?.stop();
      flushLogs();
      const shown = await paint("full");
      warmUp = WARM_UP_FRAMES;
      checkEnd();
      if (tv.ended?.error) throw new Error(tv.ended.error);
      return summary(shown);
    } catch (e) {
      if (tv !== next) await next.stop();
      throw e;
    }
  };

  let lastRegistry: LiveInfo["registry"] | undefined;
  const running = (): LiveChannel => {
    if (!tv) throw new Error("No channel is running. Send start first.");
    if (tv.ended) throw new Error("The channel has ended. Start it again.");
    return tv;
  };
  const handle = async (m: Record<string, unknown>, more: boolean): Promise<Record<string, unknown>> => {
    switch (m.cmd) {
      case "start":
        return start(readStart(m));
      case "key": {
        const key = String(m.key ?? "").toLowerCase();
        if (key === "home") {
          // Home leaves the channel; opening it again starts it afresh, with what it had saved.
          if (!current) throw new Error("No channel is running. Send start first.");
          return start({ ...current, launch: {}, replay: [], keepRegistry: true });
        }
        if (!SIM_KEY_ACTIONS.has(key)) throw new Error(`Unknown key: ${key.slice(0, 40)}`);
        const live = running();
        await live.press(key, true);
        owed -= 1;
        // When more keys wait already, only the last one is drawn.
        const info = more ? null : await paint();
        lastRegistry = info?.registry ?? lastRegistry;
        await live.press(key, false);
        owed -= 1;
        return summary(info);
      }
      case "deeplink": {
        const link = readLink(m);
        const live = running();
        await live.input({ contentid: link.contentId, mediatype: link.mediaType });
        owed -= 100;
        return summary(await paint());
      }
      case "tree": {
        const info = await running().info({ tree: true });
        return { ...summary(info), tree: info?.tree ?? null };
      }
      case "frame":
        running();
        return summary(await paint("full"));
      case "stop":
        await tv?.stop();
        tv = null;
        return {};
      default:
        throw new Error(`Unknown command: ${String(m.cmd).slice(0, 40)}`);
    }
  };

  // One thing at a time: requests in their order, and the clock in between.
  const queue: string[] = [];
  let busy = false;
  let closed = false;
  let finished: () => void = () => {};
  const done = new Promise<void>((r) => (finished = r));

  const pump = async () => {
    if (busy) return;
    busy = true;
    try {
      for (let line; !closed && (line = queue.shift()) !== undefined; ) {
        const t = performance.now();
        let id: unknown = null;
        try {
          const m = JSON.parse(line) as Record<string, unknown>;
          if (!m || typeof m !== "object" || Array.isArray(m)) throw new Error("A request is one JSON object per line");
          id = m.id ?? null;
          const more = queue.length > 0 && /"cmd"\s*:\s*"key"/.test(queue[0]);
          const result = await handle(m, more);
          flushLogs();
          send({ id, ok: true, ...result, ms: Math.round((performance.now() - t) * 10) / 10 });
        } catch (e) {
          flushLogs();
          send({ id, ok: false, error: e instanceof Error ? e.message : String(e), running: !!tv && !tv.ended });
        }
        checkEnd();
      }
    } finally {
      busy = false;
    }
  };

  const tick = async () => {
    const now = performance.now();
    // After a sleep of the computer the channel does not catch up on hours.
    owed += Math.min(250, now - clock);
    clock = now;
    // It may have ended by itself, between two requests.
    if (!busy) checkEnd();
    if (busy || closed || !tv || tv.ended || o.output.writableNeedDrain) return;
    busy = true;
    try {
      if (tv.virtual && owed > 0) {
        const ms = owed;
        owed = 0;
        await tv.advance(ms);
      }
      const info = await paint(warmUp > 0 ? "again" : "changes");
      warmUp--;
      lastRegistry = info?.registry ?? lastRegistry;
      flushLogs();
    } catch (e) {
      send({ event: "log", lines: [{ line: e instanceof Error ? e.message : String(e), error: true }] });
    } finally {
      busy = false;
      checkEnd();
    }
    if (queue.length) void pump();
  };
  let timer: NodeJS.Timeout;
  const loop = () => {
    timer = setTimeout(() => void tick().finally(() => !closed && loop()), TICK_MS);
  };
  loop();

  const lines = readline.createInterface({ input: o.input, crlfDelay: Infinity, terminal: false });
  lines.on("line", (line) => {
    if (!line.trim()) return;
    if (queue.length >= MAX_SIM_STEPS) {
      send({ id: null, ok: false, error: "Too many requests are waiting", running: !!tv && !tv.ended });
      return;
    }
    queue.push(line);
    void pump();
  });
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    finished();
  };
  // What was asked before the end still gets its answer.
  lines.on("close", () => void (async () => {
    while (!closed && (busy || queue.length)) {
      await pump();
      await new Promise((r) => setTimeout(r, 5));
    }
    close();
  })());
  o.output.on("error", close);
  await done;
  await (tv as LiveChannel | null)?.stop();
}
