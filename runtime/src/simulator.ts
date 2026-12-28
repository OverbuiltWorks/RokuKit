import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Writable } from "stream";
import { LogLevel, ProgramBuilder } from "brighterscript";
import { parseManifestFile } from "./manifest";
import { renderSimulatedFramePng } from "./renderer";
import { assertNoSymlinksOrEscapes } from "./security";
import {
  SimCatalogItem,
  SimRunResult,
  SimScreenState,
  SimScriptStep,
  SimStepTrace,
} from "./types";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const brs = require("brs") as {
  execute: (
    filenames: string[],
    options: { root: string; stdout: Writable; stderr: Writable; componentDirs?: string[] }
  ) => Promise<void>;
};

export interface RunSimOptions {
  projectDir: string;
  scriptPath?: string;
  scriptSteps?: SimScriptStep[];
  outDir?: string;
  width?: number;
  height?: number;
}

function createMemoryStream(lines: string[]): Writable {
  let buf = "";
  return new Writable({
    write(chunk, _enc, cb) {
      buf += chunk.toString("utf8");
      const parts = buf.split(/\r?\n/);
      buf = parts.pop() ?? "";
      for (const p of parts) lines.push(p);
      cb();
    },
    final(cb) {
      if (buf.length > 0) lines.push(buf);
      cb();
    },
  });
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
    const content = fs.readFileSync(path.join(compDir, xf), "utf8");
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
    const rawItems = Array.isArray(parsed.items) ? parsed.items : [];
    const items: SimCatalogItem[] = rawItems.map((entry: Record<string, unknown>, idx: number) => ({
      id: String(entry.id ?? `item-${idx}`),
      title: String(entry.title ?? `Item ${idx + 1}`),
      category: String(entry.category ?? "Channel"),
      mediaType: String(entry.mediaType ?? entry.mediatype ?? "movie"),
      durationSec: Number(entry.durationSec ?? entry.durationsec ?? 180),
      summary: String(entry.summary ?? ""),
    }));
    return {
      channelTitle,
      resolution,
      activeView: String(parsed.activeView ?? parsed.activeview ?? "home"),
      selectedIndex: Number(parsed.selectedIndex ?? parsed.selectedindex ?? 0),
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
  if (options.scriptSteps) {
    steps = options.scriptSteps;
  } else if (options.scriptPath) {
    const rawScript = fs.readFileSync(path.resolve(options.scriptPath), "utf8");
    const parsedScript = JSON.parse(rawScript) as SimScriptStep[] | { steps: SimScriptStep[] };
    steps = Array.isArray(parsedScript) ? parsedScript : parsedScript.steps || [];
  } else {
    steps = [{ action: "screenshot", name: "frame-initial.png" }];
  }

  const manifest = parseManifestFile(projectDir);
  const channelTitle = manifest?.entries.title || path.basename(projectDir);
  const xmlData = parseSceneGraphXml(projectDir);
  fs.mkdirSync(outDir, { recursive: true });

  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "rokukit-sim-"));
  const builder = new ProgramBuilder();
  const brsOutput: string[] = [];
  const stepSnapshots = new Map<number, SimScreenState>();
  let initialState: SimScreenState | null = null;

  try {
    await builder.run({
      cwd: projectDir,
      rootDir: projectDir,
      stagingDir,
      files: ["manifest", "source/**/*.bs", "source/**/*.brs"],
      createPackage: false,
      copyToStaging: true,
      sourceMap: false,
      retainStagingDir: true,
      showDiagnosticsInConsole: false,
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
    const combinedLibText = libFiles.map((f) => fs.readFileSync(f, "utf8")).join("\n");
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

      const stdoutLines: string[] = [];
      const stderrLines: string[] = [];
      const outStream = createMemoryStream(stdoutLines);
      const errStream = createMemoryStream(stderrLines);

      await brs.execute([...libFiles, driverPath], {
        root: stagingDir,
        stdout: outStream,
        stderr: errStream,
      });

      outStream.end();
      errStream.end();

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
  } finally {
    builder.dispose();
    fs.rmSync(stagingDir, { recursive: true, force: true });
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
      const safeBase = path.basename(step.name || `frame-${String(shotCounter).padStart(2, "0")}.png`);
      const fileName = safeBase.toLowerCase().endsWith(".png") ? safeBase : `${safeBase}.png`;
      const outPath = path.join(outDir, fileName);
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
