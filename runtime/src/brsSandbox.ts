import * as fs from "fs";
import * as path from "path";
import { Worker } from "worker_threads";

export interface BrsRunResult {
  stdout: string[];
  stderr: string[];
  error?: string;
  timedOut: boolean;
  truncated: boolean;
  durationMs: number;
}

export const DEFAULT_BRS_TIMEOUT_MS = 15000;
const MAX_OUTPUT_LINES = 20000;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

/** Per-execution wall-clock budget. Overridable via ROKUKIT_BRS_TIMEOUT_MS (clamped 250 ms .. 10 min). */
export function resolveBrsTimeoutMs(explicit?: number): number {
  const envVal = Number(process.env.ROKUKIT_BRS_TIMEOUT_MS);
  const raw = explicit ?? (Number.isFinite(envVal) && envVal > 0 ? envVal : DEFAULT_BRS_TIMEOUT_MS);
  return Math.max(250, Math.min(600000, Math.floor(raw)));
}

/**
 * Executes BrightScript files in a dedicated worker thread with a hard wall-clock timeout and bounded output.
 * An infinite loop or print flood is terminated (worker.terminate()) instead of hanging the host process forever.
 */
export function runBrsIsolated(files: string[], root: string, timeoutMs?: number): Promise<BrsRunResult> {
  const budget = resolveBrsTimeoutMs(timeoutMs);
  const started = Date.now();
  const workerPath = path.join(__dirname, "brsWorker.js");
  if (!fs.existsSync(workerPath)) {
    return Promise.resolve({
      stdout: [],
      stderr: [],
      error: `BrightScript worker script not found at ${workerPath}. Run 'npm run build' in runtime/.`,
      timedOut: false,
      truncated: false,
      durationMs: Date.now() - started,
    });
  }

  return new Promise((resolve) => {
    let settled = false;
    let worker: Worker;
    try {
      worker = new Worker(workerPath, {
        workerData: { files, root, maxLines: MAX_OUTPUT_LINES, maxBytes: MAX_OUTPUT_BYTES },
        stdout: true,
        stderr: true,
        resourceLimits: { maxOldGenerationSizeMb: 512 },
      });
    } catch (err) {
      resolve({
        stdout: [],
        stderr: [],
        error: err instanceof Error ? err.message : String(err),
        timedOut: false,
        truncated: false,
        durationMs: Date.now() - started,
      });
      return;
    }

    // Never let interpreter chatter reach the parent's stdout (would corrupt MCP / --json framing)
    worker.stdout?.resume();
    worker.stderr?.resume();

    const finish = (r: Omit<BrsRunResult, "durationMs">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const durationMs = Date.now() - started;
      worker.unref();
      // Await worker termination (with a short fallback cap) so no thread or Windows file handle
      // lingers when callers immediately delete staging directories or exit.
      const terminatePromise = worker.terminate().catch(() => 0);
      const fallback = new Promise<void>((done) => {
        const t = setTimeout(done, 1500);
        t.unref();
      });
      Promise.race([terminatePromise.then(() => undefined), fallback]).finally(() => {
        resolve({ ...r, durationMs });
      });
    };

    const timer = setTimeout(() => {
      finish({
        stdout: [],
        stderr: [],
        error: `BrightScript execution exceeded the ${budget} ms time limit and was terminated (possible infinite loop).`,
        timedOut: true,
        truncated: false,
      });
    }, budget);

    worker.once("message", (msg: { stdout: string[]; stderr: string[]; error?: string; truncated: boolean }) => {
      finish({ stdout: msg.stdout, stderr: msg.stderr, error: msg.error, timedOut: false, truncated: msg.truncated });
    });
    // Use .on (not .once) so any secondary error emitted during termination never becomes an uncaught exception.
    worker.on("error", (err) => {
      finish({ stdout: [], stderr: [], error: err.message, timedOut: false, truncated: false });
    });
    worker.once("exit", (code) => {
      finish({
        stdout: [],
        stderr: [],
        error: `BrightScript worker exited unexpectedly (code ${code})`,
        timedOut: false,
        truncated: false,
      });
    });
  });
}
