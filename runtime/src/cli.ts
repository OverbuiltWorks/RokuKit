#!/usr/bin/env node
import { buildChannel } from "./builder";
import { checkChannel } from "./checker";
import {
  captureDeviceScreenshot,
  describeDevices,
  discoverRokuDevices,
  getDeviceInfo,
  installChannelOnDevice,
  launchDeviceChannel,
  packageChannelOnDevice,
  readDeviceTelnetLogs,
  sendDeviceKeypress,
} from "./device";
import { runCastCli } from "./cast";
import { startMcpServer } from "./mcp";
import { LocalNetOptions, parseMapHost } from "./netBroker";
import { runPartyTest } from "./party";
import { serveSimulator } from "./serveSim";
import { installSdk, SDK_PARTS } from "./sdkFiles";
import { runChannelSimulation } from "./simulator";
import { runUnitTests } from "./tester";

const VERSION = "0.2.0";

interface ParsedFlags {
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedFlags {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = Object.create(null) as Record<string, string | boolean>;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        const key = token.slice(2, eq);
        if (key && key !== "__proto__" && key !== "constructor" && key !== "prototype") {
          flags[key] = token.slice(eq + 1);
        }
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (key && key !== "__proto__" && key !== "constructor" && key !== "prototype") {
          if (next && !next.startsWith("--")) {
            flags[key] = next;
            i++;
          } else {
            flags[key] = true;
          }
        }
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function flagStr(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
}

/**
 * Reads a secret flag. Prefers the environment variable (not visible in process listings / ETW process-start
 * events). A --password value on argv still works for manual use but triggers a warning on stderr.
 */
function secretFlag(flags: Record<string, string | boolean>, key: string, envName: string): string {
  const fromEnv = process.env[envName];
  const fromArgv = flagStr(flags, key);
  if (fromArgv) {
    process.stderr.write(
      `WARN: --${key} on the command line is visible to other processes; prefer the ${envName} environment variable.\n`
    );
  }
  return fromArgv || fromEnv || "";
}

function flagNum(flags: Record<string, string | boolean>, key: string): number | undefined {
  const s = flagStr(flags, key);
  if (s === undefined) return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
}

/** --allow-local-net, --map-host name=http://127.0.0.1:port (several with commas) */
function netFlags(flags: Record<string, string | boolean>): LocalNetOptions | undefined {
  const map = flagStr(flags, "map-host");
  if (!flags["allow-local-net"] && !map) return undefined;
  return { allowLocal: true, mapHosts: Object.fromEntries((map ? map.split(",") : []).map(parseMapHost)) };
}

function printHelp(): void {
  const lines = [
    `RokuKit CLI v${VERSION} — Local Windows Roku Dev, Simulation, Certification & LAN Studio`,
    "",
    "Usage:",
    "  rokukit build <projectDir> [--out <file.zip>] [--json]",
    "  rokukit check <projectDir> [--json]",
    "  rokukit test <projectDir> [--json]",
    "  rokukit run <projectDir> [--script <actions.json>] [--out-dir <dir>] [--width 1920] [--height 1080] [--contact-sheet] [--engine live|model] [--allow-local-net] [--map-host <name>=http://127.0.0.1:<port>] [--json]",
    "  rokukit serve-sim [--allow-local-net] [--map-host <name>=http://127.0.0.1:<port>]   (one running channel, JSON lines on stdin/stdout)",
    "  rokukit party-test <projectDir> --script <party.json> [--relay http://127.0.0.1:<port>] [--out-dir <dir>] [--width 1920] [--height 1080] [--json]",
    `  rokukit sdk <projectDir> [--parts ${Object.keys(SDK_PARTS).join(",")}] [--check] [--json]`,
    "  rokukit cast --test-pattern [--size 1280x720] [--fps 30] [--input <ffmpeg args>] [--name <label>]",
    "  rokukit device discover [--timeout 2500] [--details] [--local-names] [--json]",
    "  rokukit device info --host <ip> [--port 8060] [--local-names] [--json]",
    "  rokukit device keypress --host <ip> --key <key> [--port 8060] [--json]",
    "  rokukit device launch --host <ip> [--app dev] [--content-id <id>] [--media-type <type>] [--port 8060] [--json]",
    "  rokukit device install --host <ip> --zip <file.zip> [--password <pass>] [--user rokudev] [--port 80] [--json]",
    "  rokukit device screenshot --host <ip> --out <file.png> [--password <pass>] [--user rokudev] [--port 80] [--json]",
    "  rokukit device package --host <ip> --app-name <name> --out <file.pkg> [--password <pass>] [--signing-password <pass>] [--port 80] [--json]",
    "  rokukit device logs --host <ip> [--port 8085] [--duration 3000] [--max-lines 200] [--json]",
    "  rokukit mcp",
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.length === 0 || rawArgs[0] === "--help" || rawArgs[0] === "-h" || rawArgs[0] === "help") {
    printHelp();
    process.exit(0);
  }
  if (rawArgs[0] === "--version" || rawArgs[0] === "-v") {
    process.stdout.write(`${VERSION}\n`);
    process.exit(0);
  }

  const command = rawArgs[0];
  const { positionals, flags } = parseArgs(rawArgs.slice(1));
  const asJson = Boolean(flags.json);

  if (command === "mcp") {
    await startMcpServer();
    return;
  }

  if (command === "serve-sim") {
    // Only the protocol goes to stdout.
    console.log = console.info = console.debug = console.warn = console.trace = console.error;
    await serveSimulator({ input: process.stdin, output: process.stdout, net: netFlags(flags) });
    process.exit(0);
  }

  if (command === "build") {
    const projectDir = positionals[0] || ".";
    const result = await buildChannel({
      projectDir,
      outZip: flagStr(flags, "out"),
    });
    if (asJson) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (result.ok) {
      process.stdout.write(
        `Built ${result.outputZip} (${result.fileCount} files, ${(result.sizeBytes / 1024).toFixed(1)} KB) in ${result.durationMs}ms\n`
      );
      for (const w of result.warnings) process.stdout.write(`WARN: ${w}\n`);
    } else {
      process.stderr.write(`Build failed: ${result.error}\n`);
      for (const d of result.diagnostics) {
        process.stderr.write(`  [${d.severity}] ${d.file || ""}${d.line ? `:${d.line}` : ""} ${d.code}: ${d.message}\n`);
      }
    }
    process.exit(result.ok ? 0 : 1);
  }

  if (command === "check") {
    const projectDir = positionals[0] || ".";
    const result = await checkChannel(projectDir);
    if (asJson) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(
        `Certification Audit: ${result.channelTitle} — ${result.summary.passed} passed, ${result.summary.warnings} warnings, ${result.summary.errors} errors\n`
      );
      for (const c of result.checks) {
        const loc = c.file ? ` (${c.file}${c.line ? `:${c.line}` : ""})` : "";
        process.stdout.write(`  [${c.status.toUpperCase()}] ${c.id}: ${c.message}${loc}\n`);
      }
    }
    process.exit(result.ok ? 0 : 1);
  }

  if (command === "test") {
    const projectDir = positionals[0] || ".";
    const result = await runUnitTests(projectDir);
    if (asJson) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(
        `Unit Tests: ${result.summary.passed}/${result.summary.total} passed (${result.summary.assertions} assertions) in ${result.durationMs}ms\n`
      );
      for (const t of result.tests) {
        process.stdout.write(`  [${t.passed ? "PASS" : "FAIL"}] ${t.name} (${t.assertions} assertions)\n`);
        if (t.error) process.stderr.write(`         ${t.error}\n`);
      }
      if (result.error) process.stderr.write(`Error: ${result.error}\n`);
    }
    process.exit(result.ok ? 0 : 1);
  }

  if (command === "run") {
    const projectDir = positionals[0] || ".";
    const result = await runChannelSimulation({
      projectDir,
      scriptPath: flagStr(flags, "script"),
      outDir: flagStr(flags, "out-dir"),
      width: flagNum(flags, "width"),
      height: flagNum(flags, "height"),
      engine: ["live", "model"].includes(flagStr(flags, "engine") ?? "") ? (flagStr(flags, "engine") as "live" | "model") : "auto",
      net: netFlags(flags),
      contactSheet: Boolean(flags["contact-sheet"]),
    });
    if (asJson) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(
        `Simulated ${result.channelTitle} (${result.width}x${result.height}): ${result.steps.length} step(s), ${result.screenshots.length} frame(s)\n`
      );
      for (const s of result.steps) {
        process.stdout.write(`  [${s.ok ? "OK" : "FAIL"}] #${s.index} ${s.action}: ${s.detail}\n`);
      }
      for (const f of result.contactSheets ?? []) process.stdout.write(`  Contact sheet: ${f}\n`);
      for (const p of result.problems ?? []) process.stderr.write(`  Problem: ${p}\n`);
      for (const p of result.layout ?? []) process.stderr.write(`  Layout: ${p}\n`);
      if (result.error) process.stderr.write(`Error: ${result.error}\n`);
    }
    process.exit(result.ok ? 0 : 1);
  }

  if (command === "party-test") {
    const result = await runPartyTest({
      projectDir: positionals[0] || ".",
      scriptPath: flagStr(flags, "script"),
      outDir: flagStr(flags, "out-dir"),
      relay: flagStr(flags, "relay"),
      width: flagNum(flags, "width"),
      height: flagNum(flags, "height"),
      seed: flagNum(flags, "seed"),
      onStep: asJson ? undefined : (s) => process.stdout.write(`  [${s.ok ? "OK" : "FAIL"}] #${s.index} ${s.do}: ${s.detail} (${s.ms}ms)\n`),
    });
    if (asJson) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else {
      const good = result.steps.filter((s) => s.ok).length;
      process.stdout.write(`Party test: ${good}/${result.steps.length} steps passed, ${result.frames.length} TV frame(s), room ${result.code || "-"}, ${result.durationMs}ms\n`);
      for (const f of result.sheets) process.stdout.write(`  Contact sheet: ${f}\n`);
      for (const p of result.problems) process.stderr.write(`  Problem: ${p}\n`);
      for (const p of result.layout) process.stderr.write(`  Layout: ${p}\n`);
      if (result.error) process.stderr.write(`Error: ${result.error}\n`);
    }
    process.exit(result.ok ? 0 : 1);
  }

  if (command === "sdk") {
    const parts = flagStr(flags, "parts")?.split(",").map((p) => p.trim()).filter(Boolean);
    const check = Boolean(flags.check);
    const files = installSdk(positionals[0] || ".", parts, !check);
    const ok = !check || files.every((f) => f.state === "same");
    if (asJson) process.stdout.write(`${JSON.stringify({ ok, files }, null, 2)}\n`);
    else for (const f of files) process.stdout.write(`  ${f.state.padEnd(8)}${f.file}\n`);
    process.exit(ok ? 0 : 1);
  }

  if (command === "cast") {
    process.exit(await runCastCli(rawArgs.slice(1)));
  }

  if (command === "device") {
    const sub = positionals[0];
    if (sub === "discover") {
      const localNames = Boolean(flags["local-names"]);
      const found = await discoverRokuDevices(flagNum(flags, "timeout") ?? 2500);
      const devices = flags.details || localNames ? await describeDevices(found, { localNames }) : found;
      if (asJson) {
        process.stdout.write(`${JSON.stringify({ ok: true, devices }, null, 2)}\n`);
      } else {
        process.stdout.write(`Discovered ${devices.length} Roku ${devices.length === 1 ? "device" : "devices"}\n`);
        for (const d of devices) {
          const name = [d.deviceName, d.modelName].filter(Boolean).join(", ");
          process.stdout.write(`  ${d.ip}:${d.port} (${name || d.server})\n`);
        }
      }
      process.exit(0);
    }

    const host = flagStr(flags, "host") || positionals[1] || "";

    if (sub === "info") {
      const result = await getDeviceInfo(host, flagNum(flags, "port") ?? 8060, { localNames: Boolean(flags["local-names"]) });
      if (asJson) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else if (result.ok) {
        process.stdout.write(
          `${result.deviceName || result.friendlyName} (${result.modelName}) | OS ${result.softwareVersion} | UI ${result.uiResolution} | DevMode=${result.developerEnabled}\n`
        );
      } else {
        process.stderr.write(`Error: ${result.error}\n`);
      }
      process.exit(result.ok ? 0 : 1);
    }

    if (sub === "keypress") {
      const key = flagStr(flags, "key") || positionals[2] || "";
      const result = await sendDeviceKeypress(host, key, flagNum(flags, "port") ?? 8060);
      if (asJson) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      else process.stdout.write(`${result.ok ? result.message : `Error: ${result.error}`}\n`);
      process.exit(result.ok ? 0 : 1);
    }

    if (sub === "launch") {
      const result = await launchDeviceChannel({
        host,
        port: flagNum(flags, "port") ?? 8060,
        appId: flagStr(flags, "app") || "dev",
        contentId: flagStr(flags, "content-id"),
        mediaType: flagStr(flags, "media-type"),
      });
      if (asJson) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      else process.stdout.write(`${result.ok ? result.message : `Error: ${result.error}`}\n`);
      process.exit(result.ok ? 0 : 1);
    }

    if (sub === "install") {
      const result = await installChannelOnDevice({
        host,
        port: flagNum(flags, "port") ?? 80,
        zipPath: flagStr(flags, "zip") || "",
        username: flagStr(flags, "user") || "rokudev",
        password: secretFlag(flags, "password", "ROKUKIT_DEV_PASSWORD"),
      });
      if (asJson) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      else process.stdout.write(`${result.ok ? result.message : `Error: ${result.error}`}\n`);
      process.exit(result.ok ? 0 : 1);
    }

    if (sub === "screenshot") {
      const result = await captureDeviceScreenshot({
        host,
        port: flagNum(flags, "port") ?? 80,
        outPath: flagStr(flags, "out") || "device-screenshot.jpg",
        username: flagStr(flags, "user") || "rokudev",
        password: secretFlag(flags, "password", "ROKUKIT_DEV_PASSWORD"),
      });
      if (asJson) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      else process.stdout.write(`${result.ok ? result.message : `Error: ${result.error}`}\n`);
      process.exit(result.ok ? 0 : 1);
    }

    if (sub === "package") {
      const result = await packageChannelOnDevice({
        host,
        port: flagNum(flags, "port") ?? 80,
        appName: flagStr(flags, "app-name") || "RokuChannel",
        username: flagStr(flags, "user") || "rokudev",
        password: secretFlag(flags, "password", "ROKUKIT_DEV_PASSWORD"),
        signingPassword: secretFlag(flags, "signing-password", "ROKUKIT_SIGNING_PASSWORD"),
        outPath: flagStr(flags, "out") || "channel.pkg",
      });
      if (asJson) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      else process.stdout.write(`${result.ok ? result.message : `Error: ${result.error}`}\n`);
      process.exit(result.ok ? 0 : 1);
    }

    if (sub === "logs") {
      const result = await readDeviceTelnetLogs({
        host,
        port: flagNum(flags, "port") ?? 8085,
        durationMs: flagNum(flags, "duration") ?? 3000,
        maxLines: flagNum(flags, "max-lines") ?? 200,
        maxBytes: flagNum(flags, "max-bytes") ?? 65536,
      });
      if (asJson) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else if (result.ok) {
        for (const line of result.lines || []) {
          process.stdout.write(`${line}\n`);
        }
      } else {
        process.stderr.write(`Error: ${result.error}\n`);
      }
      process.exit(result.ok ? 0 : 1);
    }

    process.stderr.write(`Unknown device subcommand: ${sub || "(none)"}\n`);
    process.exit(2);
  }

  process.stderr.write(`Unknown command: ${command}\n`);
  printHelp();
  process.exit(2);
}

function describeError(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (Array.isArray(err)) return err.map(describeError).join("; ");
  if (err && typeof err === "object" && typeof (err as { message?: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  try {
    return typeof err === "object" ? JSON.stringify(err) : String(err);
  } catch {
    return String(err);
  }
}

main().catch((err) => {
  process.stderr.write(`Fatal error: ${describeError(err)}\n`);
  process.exit(1);
});
