// Worker-thread entry that runs the embedded BrightScript interpreter in isolation so a runaway script
// (infinite loop, print flood) can be terminated by the parent without hanging the CLI / MCP server.
import { parentPort, workerData } from "worker_threads";
import { Writable } from "stream";
import { extendBrsObjects, patchInterpreter } from "./brsNative";
import { plainObjects, Registry } from "./liveNet";

interface BrsWorkerInput {
  files: string[];
  root: string;
  maxLines: number;
  maxBytes: number;
}

// eslint-disable-next-line @typescript-eslint/no-var-requires
const brs = require("brs") as {
  execute: (
    filenames: string[],
    options: { root: string; stdout: Writable; stderr: Writable; componentDirs?: string[] }
  ) => Promise<void>;
};

export function formatBrsError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (Array.isArray(err)) {
    return err.map((e) => formatBrsError(e)).join("; ");
  }
  if (err && typeof err === "object") {
    const o = err as { message?: unknown; location?: { file?: string; start?: { line?: number } } };
    if (typeof o.message === "string") {
      const loc = o.location?.start?.line ? ` (line ${o.location.start.line})` : "";
      return `${o.message}${loc}`;
    }
    try {
      return JSON.stringify(err);
    } catch {
      return "Unknown BrightScript interpreter error";
    }
  }
  return String(err);
}

function captureStream(lines: string[], limits: { maxLines: number; maxBytes: number; bytes: number; truncated: boolean }): Writable {
  let buf = "";
  return new Writable({
    write(chunk, _enc, cb) {
      if (limits.truncated) {
        cb();
        return;
      }
      const text = chunk.toString("utf8");
      limits.bytes += Buffer.byteLength(text);
      if (limits.bytes > limits.maxBytes) {
        limits.truncated = true;
        cb();
        return;
      }
      buf += text;
      const parts = buf.split(/\r?\n/);
      buf = parts.pop() ?? "";
      for (const p of parts) {
        if (lines.length >= limits.maxLines) {
          limits.truncated = true;
          break;
        }
        lines.push(p);
      }
      cb();
    },
    final(cb) {
      if (buf.length > 0 && lines.length < limits.maxLines) lines.push(buf);
      cb();
    },
  });
}

async function run(): Promise<void> {
  const input = workerData as BrsWorkerInput;
  const stdout: string[] = [];
  const stderr: string[] = [];
  const limits = { maxLines: input.maxLines, maxBytes: input.maxBytes, bytes: 0, truncated: false };
  const out = captureStream(stdout, limits);
  const err = captureStream(stderr, limits);
  let error: string | undefined;
  patchInterpreter();
  extendBrsObjects(plainObjects(new Registry({})));
  try {
    await brs.execute(input.files, { root: input.root, stdout: out, stderr: err });
  } catch (e) {
    error = formatBrsError(e);
  }
  await new Promise<void>((resolve) => out.end(resolve));
  await new Promise<void>((resolve) => err.end(resolve));
  parentPort?.postMessage({ stdout, stderr, error, truncated: limits.truncated });
}

if (parentPort) {
  run().catch((e) => {
    parentPort?.postMessage({ stdout: [], stderr: [], error: formatBrsError(e), truncated: false });
  });
}
