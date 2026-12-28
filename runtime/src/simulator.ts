import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { LogLevel, ProgramBuilder } from "brighterscript";
import { runBrsIsolated } from "./brsSandbox";
import { parseManifestFile } from "./manifest";
import { renderSimulatedFramePng } from "./renderer";
import { assertNoSymlinksOrEscapes, assertSafeOutputPath, readTextFileCapped, safeBrighterScriptOverrides } from "./security";
import {
  SimCatalogItem,
  SimRunResult,
  SimScreenState,
  SimScriptStep,
  SimStepTrace,
} from "./types";

export const SIM_KEY_ACTIONS = new Set([
  "up",
  "down",
  "left",
  "right",
  "select",
  "ok",
  "back",
  "play",
  "options",
  "info",
  "home",
]);
export const SIM_ALL_ACTIONS = new Set([...SIM_KEY_ACTIONS, "deeplink", "wait", "screenshot", "assert-text"]);
export const MAX_SIM_STEPS = 500;
export const MAX_SIM_SCREENSHOTS = 200;
const MAX_ITEMS = 500;

function assertSafeScriptString(value: unknown, field: string, index: number, maxLen: number): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") {
    throw new Error(`Step #${index}: '${field}' must be a string`);
  }
  if (value.length > maxLen) {
    throw new Error(`Step #${index}: '${field}' exceeds ${maxLen} characters`);
  }
  // Control characters (CR/LF etc.) would break out of the generated BrightScript string literal
  if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(value)) {
    throw new Error(`Step #${index}: '${field}' contains control characters`);
  }
  return value;
}

/** Validates and normalizes untrusted script steps (from --script JSON or MCP arguments). */
export function validateSimScript(raw: unknown): SimScriptStep[] {
  if (!Array.isArray(raw)) {
    throw new Error("Simulation script must be a JSON array of steps (or { \"steps\": [...] })");
  }
  if (raw.length > MAX_SIM_STEPS) {
    throw new Error(`Simulation script has ${raw.length} steps; maximum is ${MAX_SIM_STEPS}`);
  }
  let shots = 0;
  return raw.map((entry, i) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`Step #${i} must be an object with an 'action' field`);
    }
    const e = entry as Record<string, unknown>;
    const action = typeof e.action === "string" ? e.action.trim().toLowerCase() : "";
    if (!SIM_ALL_ACTIONS.has(action)) {
      throw new Error(`Step #${i}: unsupported action '${String(e.action).slice(0, 40)}'`);
    }
    const step: SimScriptStep = { action: action as SimScriptStep["action"] };
    if (action === "screenshot") {
      shots++;
      if (shots > MAX_SIM_SCREENSHOTS) {
        throw new Error(`Simulation script requests more than ${MAX_SIM_SCREENSHOTS} screenshots`);
      }
      const name = assertSafeScriptString(e.name, "name", i, 128);
      if (name) step.name = name;
    } else if (action === "deeplink") {
      step.contentId = assertSafeScriptString(e.contentId, "contentId", i, 256);
      step.mediaType = assertSafeScriptString(e.mediaType, "mediaType", i, 64) || "movie";
    } else if (action === "assert-text") {
      step.text = assertSafeScriptString(e.text, "text", i, 1024);
    } else if (action === "wait") {
      const ms = Number(e.ms ?? 100);
      step.ms = Number.isFinite(ms) ? Math.max(0, Math.min(5000, Math.floor(ms))) : 100;
    }
    return step;
  });
}

/** Restricts a screenshot file name to a safe single path segment ending in .png. */
export function sanitizeFrameFileName(raw: string | undefined, fallback: string): string {
  const base = path.basename(String(raw || "").replace(/\\/g, "/"));
  let clean = base.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
  if (!clean || clean === "_") clean = fallback;
  if (!clean.toLowerCase().endsWith(".png")) clean = `${clean}.png`;
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(clean)) clean = `frame-${clean}`;
  return clean.slice(0, 128);
}

export interface RunSimOptions {
  projectDir: string;
  scriptPath?: string;
  scriptSteps?: SimScriptStep[];
  outDir?: string;
  width?: number;
  height?: number;
}

function parseSceneGraphXml(projectDir: string): {
  labels: Array<{ id: string; text: string; x: number; y: number; color: string }>;
  rects: Array<{ id: string; x: number; y: number; width: number; height: number; color: string }>;
} {
  const labels: Array<{ id: string; text: string; x: number; y: number; color: string }> = [];
  const rects: Array<{ id: string; x: number; y: number; width: number; height: number; color: string }> = [];
  const compDir = path.join(projectDir, "components");
  if (!fs.existsSync(compDir)) return { labels, rects };

  const xmlFiles = fs
    .readdirSync(compDir)
    .filter((f) => f.toLowerCase().endsWith(".xml"))
    .sort();

  const parseAttr = (tag: string, name: string): string => {
    const m = tag.match(new RegExp(`${name}\\s*=\\s*"([^"]*)"`, "i"));
    return m ? m[1].replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">") : "";
  };

  const parseTranslation = (raw: string): [number, number] => {
    const m = raw.match(/\[\s*([-\d.]+)\s*,\s*([-\d.]+)\s*\]/);
    if (!m) return [0, 0];
    return [Number(m[1]) || 0, Number(m[2]) || 0];
  };

  for (const xf of xmlFiles) {
    const xmlPath = path.join(compDir, xf);
    const xmlStat = fs.lstatSync(xmlPath);
    if (!xmlStat.isFile()) continue;
    const content = readTextFileCapped(xmlPath, 2 * 1024 * 1024);
    const labelMatches = content.match(/<Label\b[^>]*\/?>/gi) || [];
    for (const tag of labelMatches) {
      const [x, y] = parseTranslation(parseAttr(tag, "translation"));
      labels.push({
        id: parseAttr(tag, "id"),
        text: parseAttr(tag, "text"),
        x,
        y,
        color: parseAttr(tag, "color") || "0xF5F4F0FF",
      });
    }
    const rectMatches = content.match(/<Rectangle\b[^>]*\/?>/gi) || [];
    for (const tag of rectMatches) {
      const [x, y] = parseTranslation(parseAttr(tag, "translation"));
      rects.push({
        id: parseAttr(tag, "id"),
        x,
        y,
        width: Number(parseAttr(tag, "width")) || 0,
        height: Number(parseAttr(tag, "height")) || 0,
        color: parseAttr(tag, "color") || "0x161614FF",
      });
    }
  }
  return { labels, rects };
}

function collectScreenText(state: SimScreenState): string[] {
  const lines: string[] = [
    state.channelTitle,
    state.statusBanner,
    state.activeView,
    state.lastKey,
  ];
  const sel = state.items[state.selectedIndex];
  if (sel) {
    lines.push(sel.id, sel.title, sel.category, sel.mediaType, sel.summary);
  }
  for (const item of state.items) {
    lines.push(item.title);
  }
  if (state.activeView === "player") {
    lines.push(state.isPlaying ? "PLAYING" : "PAUSED");
  }
  if (state.showOptions) {
    lines.push("CHANNEL OPTIONS (*)", "Captions: Auto", "Video Quality: 1080p FHD");
  }
  if (state.showInfo) {
    lines.push("CHANNEL INFO", `Active View: ${state.activeView}`);
  }
  for (const lbl of state.xmlLabels) {
    if (lbl.text) lines.push(lbl.text);
  }
  return Array.from(new Set(lines.filter((s) => s && s.trim().length > 0)));
}

function escapeBrsString(val: string): string {
  return val.replace(/"/g, '""');
}

function buildBrsDriverScript(steps: SimScriptStep[]): string {
  const lines: string[] = [
    "sub Main()",
    "    state = createNavigationState()",
    '    print "__RK_INIT__=" + FormatJson(state)',
  ];

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (
      s.action === "up" ||
      s.action === "down" ||
      s.action === "left" ||
      s.action === "right" ||
      s.action === "select" ||
      s.action === "ok" ||
      s.action === "back" ||
      s.action === "play" ||
      s.action === "options" ||
      s.action === "info"
    ) {
      lines.push(`    state = handleRemoteKey(state, "${escapeBrsString(s.action)}")`);
      lines.push(`    print "__RK_STEP_${i}__=" + FormatJson(state)`);
    } else if (s.action === "home") {
      lines.push("    state = createNavigationState()");
      lines.push('    state.lastKey = "home"');
      lines.push('    state.statusBanner = "Home"');
      lines.push(`    print "__RK_STEP_${i}__=" + FormatJson(state)`);
    } else if (s.action === "deeplink") {
      const cid = escapeBrsString(s.contentId || "");
      const mt = escapeBrsString(s.mediaType || "movie");
      lines.push(`    dl = resolveDeepLink({ contentId: "${cid}", mediaType: "${mt}" })`);
      lines.push("    if dl.handled and dl.item <> invalid then");
      lines.push("        idx = 0");
      lines.push("        for each entry in state.items");
      lines.push("            if entry.id = dl.item.id then");
      lines.push("                state.selectedIndex = idx");
      lines.push('                state.activeView = "player"');
      lines.push("                state.isPlaying = true");
      lines.push('                state.lastKey = "deeplink"');
      lines.push('                state.statusBanner = "Deep Link: " + entry.title');
      lines.push("                exit for");
      lines.push("            end if");
      lines.push("            idx = idx + 1");
      lines.push("        end for");
      lines.push("    end if");
      lines.push(`    print "__RK_STEP_${i}__=" + FormatJson(state)`);
    }
  }

  lines.push("end sub", "");
  return lines.join("\n");
}

function applyFallbackKey(state: SimScreenState, step: SimScriptStep): void {
  const k = step.action;
  const count = Math.max(1, state.items.length);
  state.lastKey = k;
  if (k === "down" && state.activeView === "home") {
    state.selectedIndex = (state.selectedIndex + 1) % count;
    state.statusBanner = `Focused: ${state.items[state.selectedIndex]?.title || ""}`;
  } else if (k === "up" && state.activeView === "home") {
    state.selectedIndex = (state.selectedIndex - 1 + count) % count;
    state.statusBanner = `Focused: ${state.items[state.selectedIndex]?.title || ""}`;
  } else if (k === "select" || k === "ok" || k === "right") {
    if (state.activeView === "home") {
      state.activeView = "detail";
      state.statusBanner = `Details: ${state.items[state.selectedIndex]?.title || ""}`;
    } else if (state.activeView === "detail" && k !== "right") {
      state.activeView = "player";
      state.isPlaying = true;
      state.statusBanner = `Playing: ${state.items[state.selectedIndex]?.title || ""}`;
    } else if (state.activeView === "player" && k !== "right") {
      state.isPlaying = !state.isPlaying;
      state.statusBanner = `${state.isPlaying ? "Playing" : "Paused"}: ${state.items[state.selectedIndex]?.title || ""}`;
    }
  } else if (k === "left") {
    if (state.activeView === "detail") {
      state.activeView = "home";
      state.statusBanner = `Focused: ${state.items[state.selectedIndex]?.title || ""}`;
    }
  } else if (k === "play") {
    state.activeView = "player";
    state.isPlaying = !state.isPlaying;
    state.statusBanner = `${state.isPlaying ? "Playing" : "Paused"}: ${state.items[state.selectedIndex]?.title || ""}`;
  } else if (k === "options") {
    state.showOptions = !state.showOptions;
    state.statusBanner = state.showOptions ? "Options menu open" : "Options menu closed";
  } else if (k === "info") {
    state.showInfo = !state.showInfo;
    state.statusBanner = state.showInfo ? "Info overlay open" : "Info overlay closed";
  } else if (k === "back") {
    if (state.showOptions) {
      state.showOptions = false;
      state.statusBanner = "Closed options";
    } else if (state.showInfo) {
      state.showInfo = false;
      state.statusBanner = "Closed info";
    } else if (state.activeView === "player") {
      state.isPlaying = false;
      state.activeView = "detail";
      state.statusBanner = `Details: ${state.items[state.selectedIndex]?.title || ""}`;
    } else if (state.activeView === "detail") {
      state.activeView = "home";
      state.statusBanner = "Ready - Home";
    }
  } else if (k === "home") {
    state.activeView = "home";
    state.selectedIndex = 0;
    state.isPlaying = false;
    state.showOptions = false;
    state.showInfo = false;
    state.statusBanner = "Home";
  }
}

function hydrateStateFromJson(
  rawJson: string,
  channelTitle: string,
  resolution: string,
  xml: { labels: SimScreenState["xmlLabels"]; rects: SimScreenState["xmlRects"] }
): SimScreenState | null {
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    const rawItems = (Array.isArray(parsed.items) ? parsed.items : []).slice(0, MAX_ITEMS);
    const items: SimCatalogItem[] = rawItems.map((rawEntry: unknown, idx: number) => {
      const entry = (rawEntry && typeof rawEntry === "object" ? rawEntry : {}) as Record<string, unknown>;
      return {
      id: String(entry.id ?? `item-${idx}`),
      title: String(entry.title ?? `Item ${idx + 1}`),
      category: String(entry.category ?? "Channel"),
      mediaType: String(entry.mediaType ?? entry.mediatype ?? "movie"),
      durationSec: Number(entry.durationSec ?? entry.durationsec ?? 180),
      summary: String(entry.summary ?? ""),
      };
    });
    const rawIndex = Math.floor(Number(parsed.selectedIndex ?? parsed.selectedindex ?? 0));
    const selectedIndex = Number.isFinite(rawIndex) ? Math.max(0, Math.min(Math.max(0, items.length - 1), rawIndex)) : 0;
    return {
      channelTitle,
      resolution,
      activeView: String(parsed.activeView ?? parsed.activeview ?? "home"),
      selectedIndex,
      isPlaying: Boolean(parsed.isPlaying ?? parsed.isplaying ?? false),
      showOptions: Boolean(parsed.showOptions ?? parsed.showoptions ?? false),
      showInfo: Boolean(parsed.showInfo ?? parsed.showinfo ?? false),
      statusBanner: String(parsed.statusBanner ?? parsed.statusbanner ?? "Ready"),
      lastKey: String(parsed.lastKey ?? parsed.lastkey ?? "init"),
      items,
      xmlLabels: xml.labels,
      xmlRects: xml.rects,
    };
  } catch {
    return null;
  }
}

export async function runChannelSimulation(options: RunSimOptions): Promise<SimRunResult> {
  const started = Date.now();
  const projectDir = path.resolve(options.projectDir);
  const width = Math.max(320, Math.min(1920, options.width || 1280));
  const height = Math.max(180, Math.min(1080, options.height || 720));
  const outDir = path.resolve(options.outDir || path.join(projectDir, "dist", "sim-frames"));

  const emptyState: SimScreenState = {
    channelTitle: path.basename(projectDir),
    resolution: `${width}x${height}`,
    activeView: "home",
    selectedIndex: 0,
    isPlaying: false,
    showOptions: false,
    showInfo: false,
    statusBanner: "Error",
    lastKey: "init",
    items: [],
    xmlLabels: [],
    xmlRects: [],
  };

  if (!fs.existsSync(projectDir)) {
    return {
      ok: false,
      projectDir,
      channelTitle: emptyState.channelTitle,
      width,
      height,
      outDir,
      screenshots: [],
      steps: [],
      screenText: [],
      finalState: emptyState,
      brsOutput: [],
      durationMs: Date.now() - started,
      error: `Project directory not found: ${projectDir}`,
    };
  }

  try {
    assertNoSymlinksOrEscapes(projectDir);
  } catch (err) {
    return {
      ok: false,
      projectDir,
      channelTitle: emptyState.channelTitle,
      width,
      height,
      outDir,
      screenshots: [],
      steps: [],
      screenText: [],
      finalState: emptyState,
      brsOutput: [],
      durationMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  let steps: SimScriptStep[] = [];
  try {
    if (options.scriptSteps) {
      steps = validateSimScript(options.scriptSteps);
    } else if (options.scriptPath) {
      const rawScript = readTextFileCapped(path.resolve(options.scriptPath), 2 * 1024 * 1024);
      const parsedScript = JSON.parse(rawScript) as unknown;
      const list =
        parsedScript && typeof parsedScript === "object" && !Array.isArray(parsedScript)
          ? (parsedScript as { steps?: unknown }).steps
          : parsedScript;
      steps = validateSimScript(list);
    } else {
      steps = [{ action: "screenshot", name: "frame-initial.png" }];
    }
    assertSafeOutputPath(outDir, projectDir);
  } catch (err) {
    return {
      ok: false,
      projectDir,
      channelTitle: emptyState.channelTitle,
      width,
      height,
      outDir,
      screenshots: [],
      steps: [],
      screenText: [],
      finalState: emptyState,
      brsOutput: [],
      durationMs: Date.now() - started,
      error: `Invalid simulation script: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const manifest = parseManifestFile(projectDir);
  const channelTitle = manifest?.entries.title || path.basename(projectDir);
  const xmlData = parseSceneGraphXml(projectDir);
  fs.mkdirSync(outDir, { recursive: true });

  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "rokukit-sim-"));
  const builder = new ProgramBuilder();
  builder.allowConsoleClearing = false;
  const brsOutput: string[] = [];
  const stepSnapshots = new Map<number, SimScreenState>();
  let initialState: SimScreenState | null = null;
  let engineError: string | undefined;

  try {
    await builder.run({
      ...safeBrighterScriptOverrides(stagingDir, []),
      cwd: projectDir,
      rootDir: projectDir,
      files: ["manifest", "source/**/*.bs", "source/**/*.brs"],
      copyToStaging: true,
      sourceMap: false,
      retainStagingDir: true,
      logLevel: LogLevel.off,
    });

    const stagedSourceDir = path.join(stagingDir, "source");
    const libFiles: string[] = [];
    if (fs.existsSync(stagedSourceDir)) {
      for (const f of fs.readdirSync(stagedSourceDir)) {
        if (f.toLowerCase().endsWith(".brs") && f.toLowerCase() !== "main.brs") {
          libFiles.push(path.join(stagedSourceDir, f));
        }
      }
    }

    // Check if channel exposes BrightScript navigation logic (createNavigationState + handleRemoteKey)
    const combinedLibText = libFiles.map((f) => readTextFileCapped(f)).join("\n");
    const hasNavLogic =
      /function\s+createNavigationState/i.test(combinedLibText) &&
      /function\s+handleRemoteKey/i.test(combinedLibText);

    if (hasNavLogic) {
      const stagedManifest = path.join(stagingDir, "manifest");
      if (!fs.existsSync(stagedManifest)) {
        fs.writeFileSync(stagedManifest, `title=${channelTitle}\nmajor_version=1\nminor_version=0\nbuild_version=1\n`);
      }

      const driverPath = path.join(stagingDir, "__rokukit_sim_driver.brs");
      fs.writeFileSync(driverPath, buildBrsDriverScript(steps), "utf8");

      const exec = await runBrsIsolated([...libFiles, driverPath], stagingDir);
      const stdoutLines = exec.stdout;
      const stderrLines = exec.stderr;
      if (exec.error) {
        engineError = exec.error;
        brsOutput.push(`[error] ${exec.error}`);
      }

      for (const line of stdoutLines) {
        const t = line.trim();
        if (t.startsWith("__RK_INIT__=")) {
          initialState = hydrateStateFromJson(t.slice("__RK_INIT__=".length), channelTitle, `${width}x${height}`, xmlData);
        } else if (t.startsWith("__RK_STEP_")) {
          const m = t.match(/^__RK_STEP_(\d+)__=(.*)$/);
          if (m) {
            const idx = Number(m[1]);
            const snap = hydrateStateFromJson(m[2], channelTitle, `${width}x${height}`, xmlData);
            if (snap) stepSnapshots.set(idx, snap);
          }
        } else if (t.length > 0) {
          brsOutput.push(t);
        }
      }
      if (stderrLines.length > 0) {
        brsOutput.push(...stderrLines.map((e) => `[stderr] ${e}`));
      }
    }
  } catch (err) {
    engineError = err instanceof Error ? err.message : String(err);
    brsOutput.push(`[error] ${engineError}`);
  } finally {
    builder.dispose();
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }

  if (engineError && /time limit/i.test(engineError)) {
    return {
      ok: false,
      projectDir,
      channelTitle,
      width,
      height,
      outDir,
      screenshots: [],
      steps: [],
      screenText: [],
      finalState: { ...emptyState, channelTitle },
      brsOutput,
      durationMs: Date.now() - started,
      error: engineError,
    };
  }

  let currentState: SimScreenState =
    initialState || {
      channelTitle,
      resolution: `${width}x${height}`,
      activeView: "home",
      selectedIndex: 0,
      isPlaying: false,
      showOptions: false,
      showInfo: false,
      statusBanner: xmlData.labels.find((l) => l.id === "statusLabel")?.text || "Ready",
      lastKey: "init",
      items: [
        {
          id: "scene-main",
          title: xmlData.labels.find((l) => l.id === "selectedTitle")?.text || channelTitle,
          category: "SceneGraph",
          mediaType: "movie",
          durationSec: 180,
          summary:
            xmlData.labels.find((l) => l.id === "selectedSummary")?.text ||
            "Rendered directly from SceneGraph XML component layout.",
        },
      ],
      xmlLabels: xmlData.labels,
      xmlRects: xmlData.rects,
    };

  const screenshots: string[] = [];
  const trace: SimStepTrace[] = [];
  let allOk = true;
  let errorMsg: string | undefined;
  let shotCounter = 0;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step.action === "wait") {
      const waitMs = Math.max(0, Math.min(5000, step.ms ?? 100));
      await new Promise((resolve) => setTimeout(resolve, Math.min(waitMs, 50)));
      trace.push({
        index: i,
        action: "wait",
        ok: true,
        detail: `Waited ${waitMs}ms`,
        activeView: currentState.activeView,
        selectedIndex: currentState.selectedIndex,
        statusBanner: currentState.statusBanner,
      });
      continue;
    }

    if (step.action === "screenshot") {
      shotCounter++;
      const fileName = sanitizeFrameFileName(step.name, `frame-${String(shotCounter).padStart(2, "0")}.png`);
      const outPath = assertSafeOutputPath(path.join(outDir, fileName), projectDir);
      const pngBuffer = renderSimulatedFramePng(currentState, width, height);
      fs.writeFileSync(outPath, pngBuffer);
      screenshots.push(outPath);
      trace.push({
        index: i,
        action: "screenshot",
        ok: true,
        detail: `Captured ${width}x${height} frame to ${fileName}`,
        screenshotPath: outPath,
        activeView: currentState.activeView,
        selectedIndex: currentState.selectedIndex,
        statusBanner: currentState.statusBanner,
      });
      continue;
    }

    if (step.action === "assert-text") {
      const expected = step.text || "";
      const visible = collectScreenText(currentState);
      const found = visible.some((s) => s.toLowerCase().includes(expected.toLowerCase()));
      if (!found) {
        allOk = false;
        errorMsg = `assert-text failed at step ${i}: expected '${expected}' on screen`;
      }
      trace.push({
        index: i,
        action: "assert-text",
        ok: found,
        detail: found
          ? `Verified visible screen text contains '${expected}'`
          : `Expected text '${expected}' not found in current screen`,
        activeView: currentState.activeView,
        selectedIndex: currentState.selectedIndex,
        statusBanner: currentState.statusBanner,
      });
      continue;
    }

    const snap = stepSnapshots.get(i);
    if (snap) {
      currentState = snap;
    } else {
      applyFallbackKey(currentState, step);
    }

    trace.push({
      index: i,
      action: step.action,
      ok: true,
      detail: `Key '${step.action}' -> view=${currentState.activeView}, index=${currentState.selectedIndex}, status='${currentState.statusBanner}'`,
      activeView: currentState.activeView,
      selectedIndex: currentState.selectedIndex,
      statusBanner: currentState.statusBanner,
    });
  }

  return {
    ok: allOk,
    projectDir,
    channelTitle,
    width,
    height,
    outDir,
    screenshots,
    steps: trace,
    screenText: collectScreenText(currentState),
    finalState: currentState,
    brsOutput,
    durationMs: Date.now() - started,
    error: errorMsg,
  };
}
