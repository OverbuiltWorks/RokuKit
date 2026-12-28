import { buildChannel } from "./builder";
import { checkChannel } from "./checker";
import {
  getDeviceInfo,
  installChannelOnDevice,
  readDeviceTelnetLogs,
  sendDeviceKeypress,
} from "./device";
import { runChannelSimulation } from "./simulator";
import { runUnitTests } from "./tester";
import { SimScriptStep } from "./types";

const MAX_LINE_BYTES = 2 * 1024 * 1024;
const PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = { name: "rokukit", version: "0.1.0" };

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
    description: "Run a local visual SceneGraph simulation and D-pad action script, outputting PNG frames and trace.",
    inputSchema: {
      type: "object",
      properties: {
        projectDir: { type: "string", description: "Path to the Roku channel project directory." },
        steps: {
          type: "array",
          description: "Array of remote/assertion steps (up, down, left, right, select, back, play, options, info, wait, screenshot, assert-text).",
          items: { type: "object" },
        },
        outDir: { type: "string", description: "Directory where screenshot PNG frames are written." },
        width: { type: "number", description: "Render width in pixels (default 1280)." },
        height: { type: "number", description: "Render height in pixels (default 720)." },
      },
      required: ["projectDir"],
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

async function dispatchTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  switch (name) {
    case "build_channel":
      return buildChannel({
        projectDir: String(args.projectDir || ""),
        outZip: args.outZip ? String(args.outZip) : undefined,
      });
    case "cert_check":
      return checkChannel(String(args.projectDir || ""));
    case "run_tests":
      return runUnitTests(String(args.projectDir || ""));
    case "run_channel_script":
      return runChannelSimulation({
        projectDir: String(args.projectDir || ""),
        scriptSteps: Array.isArray(args.steps) ? (args.steps as SimScriptStep[]) : undefined,
        outDir: args.outDir ? String(args.outDir) : undefined,
        width: typeof args.width === "number" ? args.width : undefined,
        height: typeof args.height === "number" ? args.height : undefined,
      });
    case "device_info":
      return getDeviceInfo(String(args.host || ""), typeof args.port === "number" ? args.port : 8060);
    case "device_install":
      return installChannelOnDevice({
        host: String(args.host || ""),
        port: typeof args.port === "number" ? args.port : 80,
        zipPath: String(args.zipPath || ""),
        username: args.username ? String(args.username) : "rokudev",
        password: args.password ? String(args.password) : process.env.ROKUKIT_DEV_PASSWORD || "",
      });
    case "device_keypress":
      return sendDeviceKeypress(
        String(args.host || ""),
        String(args.key || ""),
        typeof args.port === "number" ? args.port : 8060
      );
    case "device_logs":
      return readDeviceTelnetLogs({
        host: String(args.host || ""),
        port: typeof args.port === "number" ? args.port : 8085,
        durationMs: typeof args.durationMs === "number" ? args.durationMs : 3000,
        maxLines: typeof args.maxLines === "number" ? args.maxLines : 200,
      });
    default:
      throw new Error(`Unknown MCP tool: ${name}`);
  }
}

async function handleRequest(req: JsonRpcRequest): Promise<void> {
  const hasId = req.id !== undefined && req.id !== null;
  const id = req.id ?? null;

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
    const params = req.params || {};
    const toolName = String(params.name || "");
    const toolArgs = (params.arguments && typeof params.arguments === "object"
      ? params.arguments
      : {}) as Record<string, unknown>;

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
        sendResult(id, {
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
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
  // Ensure no accidental console.log corrupts JSON-RPC stdout framing
  console.log = (...args: unknown[]) => {
    process.stderr.write(`${args.map(String).join(" ")}\n`);
  };

  let buffer = Buffer.alloc(0);
  let pending = Promise.resolve();

  const processLine = (lineBuf: Buffer) => {
    const line = lineBuf.toString("utf8").trim();
    if (!line) return;
    pending = pending.then(async () => {
      try {
        const req = JSON.parse(line) as JsonRpcRequest;
        await handleRequest(req);
      } catch {
        sendError(null, -32700, "Parse error: invalid JSON");
      }
    });
  };

  await new Promise<void>((resolve) => {
    process.stdin.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > MAX_LINE_BYTES) {
        sendError(null, -32600, "Input frame exceeded 2 MB limit");
        buffer = Buffer.alloc(0);
        return;
      }

      let nl = buffer.indexOf(0x0a);
      while (nl !== -1) {
        const lineBuf = buffer.subarray(0, nl);
        buffer = buffer.subarray(nl + 1);
        processLine(lineBuf);
        nl = buffer.indexOf(0x0a);
      }
    });

    process.stdin.on("end", () => {
      if (buffer.length > 0) {
        processLine(buffer);
        buffer = Buffer.alloc(0);
      }
      pending.finally(() => resolve());
    });

    process.stdin.on("error", () => {
      pending.finally(() => resolve());
    });

    process.stdin.resume();
  });
}
