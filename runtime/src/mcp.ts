import * as fs from "fs";
import * as path from "path";
import { buildChannel } from "./builder";
import { checkChannel } from "./checker";
import {
  getDeviceInfo,
  installChannelOnDevice,
  readDeviceTelnetLogs,
  sendDeviceKeypress,
} from "./device";
import { isPathInside, lstatOrNull, redactSecrets } from "./security";
import { runPartyTest } from "./party";
import { runChannelSimulation } from "./simulator";
import { runUnitTests } from "./tester";
import { SimScriptStep } from "./types";

export const MAX_LINE_BYTES = 2 * 1024 * 1024;
const PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = { name: "rokukit", version: "0.2.0" };

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const TOOL_DEFINITIONS = [
  {
    name: "build_channel",
    description: "Compile a BrighterScript/SceneGraph Roku channel project and package a clean .zip archive.",
    inputSchema: {
      type: "object",
      properties: {
        projectDir: { type: "string", description: "Path to the Roku channel project directory." },
        outZip: { type: "string", description: "Optional output .zip file path." },
      },
      required: ["projectDir"],
    },
  },
  {
    name: "cert_check",
    description: "Run BrighterScript compiler, bslint, and Roku Channel Store static certification checks.",
    inputSchema: {
      type: "object",
      properties: {
        projectDir: { type: "string", description: "Path to the Roku channel project directory." },
      },
      required: ["projectDir"],
    },
  },
  {
    name: "run_tests",
    description: "Execute local BrightScript/BrighterScript unit tests offline via the embedded interpreter.",
    inputSchema: {
      type: "object",
      properties: {
        projectDir: { type: "string", description: "Path to the Roku channel project directory." },
      },
      required: ["projectDir"],
    },
  },
  {
    name: "run_channel_script",
    description: "Run the channel's real scene locally with a D-pad action script; returns PNG frames, a trace, script errors and layout problems (cut-off or overlapping text). No network.",
    inputSchema: {
      type: "object",
      properties: {
        projectDir: { type: "string", description: "Path to the Roku channel project directory." },
        steps: {
          type: "array",
          description: "Array of remote/assertion steps (up, down, left, right, select, back, play, options, info, replay, rewind, fastforward, home, deeplink, wait, screenshot, assert-text).",
          items: { type: "object" },
        },
        outDir: { type: "string", description: "Directory where screenshot PNG frames are written." },
        width: { type: "number", description: "Render width in pixels (default 1280)." },
        height: { type: "number", description: "Render height in pixels (default 720)." },
        contactSheet: { type: "boolean", description: "Also write all frames on one 1920x1080 page." },
      },
      required: ["projectDir"],
    },
  },
  {
    name: "party_test",
    description:
      "Play a channel that hosts phones: runs it with several virtual phones over a relay on this computer (docs/PARTY-PROTOCOL.md) and returns every step, TV frames, script errors and layout problems. The channel can reach this computer only.",
    inputSchema: {
      type: "object",
      properties: {
        projectDir: { type: "string", description: "Path to the Roku channel project directory." },
        clients: { type: "array", items: { type: "string" }, description: "Names of the phones." },
        steps: {
          type: "array",
          description:
            "Steps such as {do:'join',who:'*'}, {do:'tv',keys:['ok']}, {do:'wait-tv',text}, {do:'wait-view',who,kind}, {do:'answer',who,value}, {do:'choose'|'vote',who,pick}, tap, draw, disconnect, reconnect, offline, online, restart-relay, frame, wait, {do:'autoplay',ms,until}.",
          items: { type: "object" },
        },
        relayHosts: { type: "array", items: { type: "string" }, description: "Host names built into the channel that should lead to the test relay." },
        outDir: { type: "string", description: "Directory where TV frames are written." },
      },
      required: ["projectDir", "clients", "steps"],
    },
  },
  {
    name: "device_info",
    description: "Query a LAN Roku device via ECP /query/device-info (redacting serial numbers and private IDs).",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string", description: "Local LAN IP address or loopback host." },
        port: { type: "number", description: "ECP port (default 8060)." },
      },
      required: ["host"],
    },
  },
  {
    name: "device_install",
    description: "Sideload a compiled Roku channel .zip to a LAN Developer-Mode Roku via HTTP Digest Auth.",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string", description: "Local LAN IP address or loopback host." },
        port: { type: "number", description: "Developer installer port (default 80)." },
        zipPath: { type: "string", description: "Path to the channel .zip archive." },
        password: { type: "string", description: "Developer mode password (or set ROKUKIT_DEV_PASSWORD env var)." },
        username: { type: "string", description: "Developer username (default rokudev)." },
      },
      required: ["host", "zipPath"],
    },
  },
  {
    name: "device_keypress",
    description: "Send a remote keypress (Home, Up, Down, Left, Right, Select, Back, Play, Options, Info) over ECP.",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string", description: "Local LAN IP address or loopback host." },
        port: { type: "number", description: "ECP port (default 8060)." },
        key: { type: "string", description: "Roku ECP key name." },
      },
      required: ["host", "key"],
    },
  },
  {
    name: "device_logs",
    description: "Capture bounded debug console logs from a LAN Roku Telnet port (default 8085).",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string", description: "Local LAN IP address or loopback host." },
        port: { type: "number", description: "Telnet port (default 8085)." },
        durationMs: { type: "number", description: "Capture duration in milliseconds (default 3000)." },
        maxLines: { type: "number", description: "Maximum log lines to collect (default 200)." },
      },
      required: ["host"],
    },
  },
];

function writeJsonRpc(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function sendResult(id: string | number | null, result: unknown): void {
  writeJsonRpc({ jsonrpc: "2.0", id, result });
}

function sendError(id: string | number | null, code: number, message: string): void {
  writeJsonRpc({ jsonrpc: "2.0", id, error: { code, message } });
}

/**
 * Directories the MCP server may read from / write to. Set ROKUKIT_MCP_ROOTS to a path-delimited list
 * (";" on Windows, ":" elsewhere). Defaults to the server's working directory. Every path argument must
 * resolve (after following links) inside one of these roots.
 */
export function getMcpAllowedRoots(): string[] {
  const raw = process.env.ROKUKIT_MCP_ROOTS;
  const list = raw && raw.trim() ? raw.split(path.delimiter) : [process.cwd()];
  return list
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) => {
      const abs = path.resolve(r);
      try {
        return fs.realpathSync(abs);
      } catch {
        return abs;
      }
    });
}

const MAX_SYMLINK_HOPS = 40;

/**
 * Resolves a path to its canonical real location, following BOTH existing AND dangling symlinks/junctions
 * (unlike fs.existsSync, lstatSync detects dangling links so a dangling junction inside ROKUKIT_MCP_ROOTS
 * pointing outside cannot bypass workspace containment).
 */
function realpathOfNearestExisting(target: string, depth = 0): string {
  if (depth > MAX_SYMLINK_HOPS) {
    throw new Error("Too many symbolic link levels while resolving path");
  }
  let cursor = path.resolve(target);
  const tail: string[] = [];

  while (true) {
    const stat = lstatOrNull(cursor);
    if (stat) {
      if (stat.isSymbolicLink()) {
        // Resolve even dangling symlinks / NTFS junctions via readlinkSync
        let linkTarget: string;
        try {
          linkTarget = fs.realpathSync(cursor);
        } catch {
          const rawLink = fs.readlinkSync(cursor);
          linkTarget = path.resolve(path.dirname(cursor), rawLink);
        }
        return realpathOfNearestExisting(path.join(linkTarget, ...tail), depth + 1);
      }
      break;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(path.basename(cursor));
    cursor = parent;
  }

  let real = cursor;
  try {
    real = fs.realpathSync(cursor);
  } catch {
    // keep lexical path when target does not exist yet
  }
  return path.join(real, ...tail);
}

function isWithin(root: string, candidate: string): boolean {
  return isPathInside(root, candidate);
}

/** Validates an MCP path argument against the allowed roots. Throws with a clear message when outside. */
export function assertMcpPathAllowed(value: unknown, label: string, opts: { requiredExt?: string } = {}): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`'${label}' must be a non-empty string path`);
  }
  if (value.length > 4096 || /[\0\r\n]/.test(value)) {
    throw new Error(`'${label}' contains invalid characters`);
  }
  const resolved = path.resolve(value);
  if (opts.requiredExt && !resolved.toLowerCase().endsWith(opts.requiredExt)) {
    throw new Error(`'${label}' must end with ${opts.requiredExt}`);
  }
  const real = realpathOfNearestExisting(resolved);
  const roots = getMcpAllowedRoots();
  if (!roots.some((r) => isWithin(r, real))) {
    throw new Error(
      `'${label}' is outside the allowed MCP workspace roots. Set ROKUKIT_MCP_ROOTS to permit additional directories.`
    );
  }
  return resolved;
}

function optNumber(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function optString(v: unknown, label: string, maxLen = 256): string | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string" || v.length > maxLen) {
    throw new Error(`'${label}' must be a string of at most ${maxLen} characters`);
  }
  return v;
}

async function dispatchTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  switch (name) {
    case "build_channel":
      return buildChannel({
        projectDir: assertMcpPathAllowed(args.projectDir, "projectDir"),
        outZip: args.outZip !== undefined && args.outZip !== "" ? assertMcpPathAllowed(args.outZip, "outZip", { requiredExt: ".zip" }) : undefined,
      });
    case "cert_check":
      return checkChannel(assertMcpPathAllowed(args.projectDir, "projectDir"));
    case "run_tests":
      return runUnitTests(assertMcpPathAllowed(args.projectDir, "projectDir"));
    case "run_channel_script": {
      if (args.steps !== undefined && !Array.isArray(args.steps)) {
        throw new Error("'steps' must be an array");
      }
      const projectDir = assertMcpPathAllowed(args.projectDir, "projectDir");
      return runChannelSimulation({
        projectDir,
        scriptSteps: Array.isArray(args.steps) ? (args.steps as SimScriptStep[]) : undefined,
        outDir: args.outDir !== undefined && args.outDir !== "" ? assertMcpPathAllowed(args.outDir, "outDir") : undefined,
        width: typeof args.width === "number" ? args.width : undefined,
        height: typeof args.height === "number" ? args.height : undefined,
        contactSheet: args.contactSheet === true,
      });
    }
    case "party_test":
      return runPartyTest({
        projectDir: assertMcpPathAllowed(args.projectDir, "projectDir"),
        script: { clients: args.clients, steps: args.steps, relayHosts: args.relayHosts },
        outDir: args.outDir !== undefined && args.outDir !== "" ? assertMcpPathAllowed(args.outDir, "outDir") : undefined,
      });
    case "device_info":
      return getDeviceInfo(String(optString(args.host, "host") ?? ""), optNumber(args.port, 8060));
    case "device_install":
      return installChannelOnDevice({
        host: String(optString(args.host, "host") ?? ""),
        port: optNumber(args.port, 80),
        zipPath: assertMcpPathAllowed(args.zipPath, "zipPath", { requiredExt: ".zip" }),
        username: optString(args.username, "username", 64) ?? "rokudev",
        password: optString(args.password, "password", 256) ?? process.env.ROKUKIT_DEV_PASSWORD ?? "",
      });
    case "device_keypress":
      return sendDeviceKeypress(
        String(optString(args.host, "host") ?? ""),
        String(optString(args.key, "key", 32) ?? ""),
        optNumber(args.port, 8060)
      );
    case "device_logs":
      return readDeviceTelnetLogs({
        host: String(optString(args.host, "host") ?? ""),
        port: optNumber(args.port, 8085),
        durationMs: optNumber(args.durationMs, 3000),
        maxLines: optNumber(args.maxLines, 200),
      });
    default:
      throw new Error(`Unknown MCP tool: ${String(name).slice(0, 64)}`);
  }
}

async function handleRequest(raw: unknown): Promise<void> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    sendError(null, -32600, "Invalid JSON-RPC 2.0 request (expected a single request object)");
    return;
  }
  const req = raw as JsonRpcRequest;
  const validId = typeof req.id === "string" || typeof req.id === "number";
  const hasId = validId;
  const id = validId ? (req.id as string | number) : null;

  if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
    if (hasId) sendError(id, -32600, "Invalid JSON-RPC 2.0 request");
    return;
  }

  if (req.method === "initialize") {
    if (hasId) {
      sendResult(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    }
    return;
  }

  if (req.method === "notifications/initialized" || req.method === "initialized") {
    return;
  }

  if (req.method === "ping") {
    if (hasId) sendResult(id, {});
    return;
  }

  if (req.method === "tools/list") {
    if (hasId) sendResult(id, { tools: TOOL_DEFINITIONS });
    return;
  }

  if (req.method === "tools/call") {
    const params = (req.params && typeof req.params === "object" && !Array.isArray(req.params) ? req.params : {}) as Record<string, unknown>;
    if (typeof params.name !== "string" || !params.name) {
      if (hasId) sendError(id, -32602, "Invalid params: 'name' must be a tool name string");
      return;
    }
    const toolName = params.name;
    if (params.arguments !== undefined && (typeof params.arguments !== "object" || params.arguments === null || Array.isArray(params.arguments))) {
      if (hasId) sendError(id, -32602, "Invalid params: 'arguments' must be an object");
      return;
    }
    const toolArgs = (params.arguments ?? {}) as Record<string, unknown>;

    try {
      const data = await dispatchTool(toolName, toolArgs);
      const isErr = typeof data === "object" && data !== null && "ok" in data && (data as { ok: boolean }).ok === false;
      if (hasId) {
        sendResult(id, {
          content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
          isError: isErr,
        });
      }
    } catch (err) {
      if (hasId) {
        const secrets = [
          typeof toolArgs.password === "string" ? toolArgs.password : undefined,
          process.env.ROKUKIT_DEV_PASSWORD,
        ];
        sendResult(id, {
          content: [{ type: "text", text: redactSecrets(err instanceof Error ? err.message : String(err), secrets) }],
          isError: true,
        });
      }
    }
    return;
  }

  if (hasId) {
    sendError(id, -32601, `Method not found: ${req.method}`);
  }
}

export async function startMcpServer(): Promise<void> {
  // Ensure no accidental console output corrupts JSON-RPC stdout framing: every console channel -> stderr.
  const toStderr = (...args: unknown[]) => {
    process.stderr.write(`${args.map(String).join(" ")}\n`);
  };
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
  console.warn = toStderr;
  console.trace = toStderr;

  let chunks: Buffer[] = [];
  let pendingBytes = 0;
  let discarding = false;
  let pending = Promise.resolve();

  const processLine = (lineBuf: Buffer) => {
    const line = lineBuf.toString("utf8").trim();
    if (!line) return;
    pending = pending.then(async () => {
      let req: unknown;
      try {
        req = JSON.parse(line);
      } catch {
        sendError(null, -32700, "Parse error: invalid JSON");
        return;
      }
      try {
        await handleRequest(req);
      } catch (err) {
        const msg = redactSecrets(err instanceof Error ? err.message : String(err), [
          process.env.ROKUKIT_DEV_PASSWORD,
          process.env.ROKUKIT_SIGNING_PASSWORD,
        ]);
        sendError(null, -32603, `Internal error: ${msg}`);
      }
    });
  };

  const onChunk = (chunk: Buffer) => {
    let start = 0;
    while (start < chunk.length) {
      const nl = chunk.indexOf(0x0a, start);
      if (nl === -1) {
        const rest = chunk.subarray(start);
        if (discarding) return;
        if (pendingBytes + rest.length > MAX_LINE_BYTES) {
          // Oversized frame: report once, drop everything up to the next newline (the tail of an oversized
          // frame is NEVER parsed as a fresh request, which would allow request smuggling).
          pending = pending.then(() => sendError(null, -32600, "Input frame exceeded 2 MB limit"));
          chunks = [];
          pendingBytes = 0;
          discarding = true;
          return;
        }
        chunks.push(rest);
        pendingBytes += rest.length;
        return;
      }
      const piece = chunk.subarray(start, nl);
      start = nl + 1;
      if (discarding) {
        discarding = false; // end of the oversized frame
        continue;
      }
      if (pendingBytes + piece.length > MAX_LINE_BYTES) {
        pending = pending.then(() => sendError(null, -32600, "Input frame exceeded 2 MB limit"));
        chunks = [];
        pendingBytes = 0;
        continue;
      }
      chunks.push(piece);
      const line = Buffer.concat(chunks);
      chunks = [];
      pendingBytes = 0;
      processLine(line);
    }
  };

  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      pending.finally(() => resolve());
    };
    process.stdin.on("data", (chunk: Buffer | string) => onChunk(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    process.stdin.on("end", () => {
      if (!discarding && pendingBytes > 0) {
        processLine(Buffer.concat(chunks));
      }
      chunks = [];
      pendingBytes = 0;
      finish();
    });
    process.stdin.on("error", finish);
    process.stdin.on("close", finish);
    process.stdin.resume();
  });
}
