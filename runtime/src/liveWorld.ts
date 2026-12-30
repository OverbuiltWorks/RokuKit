/* eslint-disable @typescript-eslint/no-explicit-any */
import { MessagePort, receiveMessageOnPort } from "worker_threads";
import { fn, invalid, isInvalid, Native, Stdlib } from "./brsNative";

/**
 * Time, threads and messages of a simulated channel, inside its worker. The interpreter is synchronous, so everything that
 * happens "meanwhile" (keys, timers, network answers, scene callbacks, tasks) happens while the channel waits.
 *
 * One simplification follows from that: a Task runs inside the wait of whoever waited when it started, so the outer thread
 * goes on only after the Task has ended. One long-running Task at a time behaves as on a device; a second one started
 * meanwhile holds up the first until it is done.
 */

export type LiveThread = "main" | "render" | "task";

export interface HostToWorker {
  t: "grant" | "key" | "input" | "shot" | "delta" | "info" | "net" | "exit";
  [k: string]: any;
}

/** Thrown to unwind a Task whose control field was set to STOP, or the whole channel. */
export class Unwind extends Error {}

export class MessagePortObject extends Native {
  readonly queue: any[] = [];
  readonly pollers = new Set<() => any>();
  constructor(private readonly world: World) {
    super("roMessagePort");
    this.define("ifMessagePort", [
      fn("GetMessage", "", () => {
        this.world.breathe();
        return this.hasReady() ? this.queue.shift() : invalid;
      }),
      fn("PeekMessage", "", () => (this.hasReady() ? this.queue[0] : invalid)),
      fn("WaitMessage", "i", (_, ms) => this.world.waitFor(this, ms)),
    ]);
  }
  push(message: any): void {
    if (this.queue.length < 20000) this.queue.push(message);
  }
  hasReady(): boolean {
    if (this.queue.length > 0) return true;
    for (const poll of this.pollers) {
      const msg = poll();
      if (msg !== null && msg !== undefined) {
        this.push(msg);
        return true;
      }
    }
    return false;
  }
}

interface Alarm {
  at: number;
  run: () => void;
}

export class World {
  thread: LiveThread = "main";
  interpreter: any = null;
  /** Ends the current Task or the channel at its next wait. */
  unwinding: (() => boolean) | null = null;
  private readonly alarms = new Set<Alarm>();
  private readonly pending: Array<() => void> = [];
  private readonly started = performance.now();
  private virtualNow = 0;
  private granted = 0;
  private readonly signal: Int32Array;
  readonly warned = new Set<string>();
  readonly sounds: Array<{ at: number; uri: string }> = [];
  exiting = false;
  /** Goes up whenever the channel may have changed something. As long as it stands still, so does the picture. */
  activity = 0;
  onHost: (m: HostToWorker) => void = () => {};

  constructor(readonly host: MessagePort, shared: SharedArrayBuffer, readonly virtual: boolean, readonly epoch: number) {
    this.signal = new Int32Array(shared);
    // The interpreter's clocks (roTimespan, roDateTime) read this. Only this worker sees the change.
    if (virtual) Date.now = () => Math.floor(this.epoch + this.virtualNow);
  }

  /** Milliseconds since the channel started. */
  now(): number {
    return this.virtual ? this.virtualNow : performance.now() - this.started;
  }

  tell(message: Record<string, unknown>): void {
    this.host.postMessage(message);
  }
  log(line: string, error = false): void {
    this.tell({ t: "log", line: line.slice(0, 4000), error });
  }
  /** Says something once: a simulated channel must never look fine because a part of it was skipped. */
  warn(line: string): void {
    if (this.warned.has(line) || this.warned.size > 500) return;
    this.warned.add(line);
    this.log(`ROKUKIT: ${line}`, true);
  }

  after(ms: number, run: () => void): () => void {
    const alarm = { at: this.now() + Math.max(0, ms), run };
    this.alarms.add(alarm);
    return () => this.alarms.delete(alarm);
  }
  /** Runs at the next moment the channel waits, for example a Task that was just started. */
  soon(run: () => void): void {
    this.pending.push(run);
  }

  /** Runs something as the scene's render thread. */
  asRender<R>(run: () => R): R {
    const before = this.thread;
    this.thread = "render";
    try {
      return run();
    } finally {
      this.thread = before;
    }
  }

  private drain(): void {
    for (let i = 0; i < 1000; i++) {
      const got = receiveMessageOnPort(this.host);
      if (!got) return;
      const m = got.message as HostToWorker;
      if (m.t === "grant") this.granted = Math.max(this.granted, m.until);
      else if (m.t === "exit") this.exiting = true;
      else {
        if (m.t !== "shot" && m.t !== "delta" && m.t !== "info") this.activity++;
        this.onHost(m);
      }
    }
  }

  private check(): void {
    if (this.exiting) throw new Unwind("exit");
    if (this.unwinding?.()) throw new Unwind("stopped");
  }

  /** Lets everything that is due happen, without waiting. */
  private work(): void {
    this.drain();
    for (let i = 0; i < 200; i++) {
      this.check();
      const next = this.pending.shift();
      if (next) {
        this.activity++;
        next();
        continue;
      }
      let due: Alarm | null = null;
      for (const a of this.alarms) if (a.at <= this.now() && (!due || a.at < due.at)) due = a;
      if (!due) return;
      this.alarms.delete(due);
      this.activity++;
      due.run();
    }
  }

  /** A channel that polls instead of waiting still has to let time and messages through. */
  breathe(): void {
    this.work();
  }

  /** Waits until `ready`, or for this long. False when the time was up. */
  until(ready: () => boolean, ms = Infinity): boolean {
    const deadline = this.now() + ms;
    for (;;) {
      this.work();
      // Whoever waited goes on now, and may change anything.
      if (ready()) {
        this.activity++;
        return true;
      }
      const now = this.now();
      if (now >= deadline) {
        this.activity++;
        return false;
      }
      let wake = deadline;
      for (const a of this.alarms) wake = Math.min(wake, a.at);
      if (this.pending.length) continue;
      this.advance(wake);
    }
  }

  private advance(wake: number): void {
    // Read before the last look at the messages: one that comes in between changes it, and the wait ends at once.
    const seen = Atomics.load(this.signal, 0);
    this.drain();
    if (this.exiting || this.pending.length) return;
    if (!this.virtual) {
      const ms = wake - this.now();
      if (ms > 0) Atomics.wait(this.signal, 0, seen, ms === Infinity ? undefined : ms);
      return;
    }
    if (this.virtualNow < this.granted) {
      this.virtualNow = Math.min(wake, this.granted);
      return;
    }
    this.tell({ t: "idle", now: this.virtualNow });
    Atomics.wait(this.signal, 0, seen);
  }

  /** The end of a frame: a device shows at most 60 a second, the simulator asks for 30. */
  frame(): void {
    const until = this.now() + 1000 / 30;
    this.until(() => this.now() >= until, 1000 / 30);
  }

  /** Every port somebody waits at now, the outermost first. Only the last one can go on. */
  private readonly waits: MessagePortObject[] = [];

  /** True when whoever waits at this port is held up here by a Task that runs inside that wait. A device has no such limit. */
  heldUp(port: MessagePortObject): boolean {
    const at = this.waits.lastIndexOf(port);
    return at >= 0 && at < this.waits.length - 1;
  }

  waitFor(port: MessagePortObject, ms: number): any {
    if (this.thread === "render") {
      this.warn("wait() was called on the render thread; a device refuses that. Use a Task node.");
      return invalid;
    }
    const thread = this.thread;
    this.waits.push(port);
    try {
      this.until(() => port.hasReady(), ms > 0 ? ms : Infinity);
    } finally {
      this.waits.pop();
    }
    this.thread = thread;
    return port.queue.shift() ?? invalid;
  }

  /** wait(), sleep() and UpTime(), which the interpreter does not have. */
  defineGlobals(): void {
    Stdlib.Wait = fn("wait", "id", (_, ms, port) => {
      if (!(port instanceof MessagePortObject)) {
        if (!isInvalid(port)) this.warn("wait() needs an roMessagePort");
        this.until(() => false, ms);
        return invalid;
      }
      return this.waitFor(port, ms);
    });
    Stdlib.Sleep = fn("sleep", "i", (_, ms) => {
      if (this.thread === "render") {
        this.warn("sleep() was called on the render thread; a device refuses that.");
        return;
      }
      const thread = this.thread;
      this.until(() => false, ms);
      this.thread = thread;
    });
    Stdlib.UpTime = fn("UpTime", "i", () => this.now() / 1000);
    Stdlib.RunGarbageCollector = fn("RunGarbageCollector", "", () => ({ count: 0, orphaned: 0, root: 0 }));
  }
}
