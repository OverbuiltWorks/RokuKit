export type Severity = "error" | "warning" | "info";

export interface DiagnosticItem {
  code: string;
  severity: Severity;
  message: string;
  file?: string;
  line?: number;
  column?: number;
  source: "brighterscript" | "bslint" | "rokukit";
}

export interface BuildOptions {
  projectDir: string;
  outZip?: string;
}

export interface BuildResult {
  ok: boolean;
  projectDir: string;
  outputZip: string;
  fileCount: number;
  sizeBytes: number;
  durationMs: number;
  diagnostics: DiagnosticItem[];
  warnings: string[];
  error?: string;
}

export interface CertCheckRuleResult {
  id: string;
  name: string;
  category: "manifest" | "assets" | "deeplink" | "budget" | "api" | "privacy" | "compiler" | "lint";
  status: "pass" | "warn" | "fail";
  message: string;
  file?: string;
  line?: number;
}

export interface CheckResult {
  ok: boolean;
  projectDir: string;
  channelTitle: string;
  estimatedZipBytes: number;
  summary: {
    passed: number;
    warnings: number;
    errors: number;
    totalChecks: number;
  };
  checks: CertCheckRuleResult[];
  diagnostics: DiagnosticItem[];
  durationMs: number;
}

export interface TestCaseResult {
  name: string;
  file: string;
  passed: boolean;
  assertions: number;
  durationMs: number;
  error?: string;
  output: string[];
}

export interface TestRunResult {
  ok: boolean;
  projectDir: string;
  summary: {
    total: number;
    passed: number;
    failed: number;
    assertions: number;
  };
  tests: TestCaseResult[];
  stdout: string[];
  stderr: string[];
  durationMs: number;
  error?: string;
}

export type SimActionType =
  | "up"
  | "down"
  | "left"
  | "right"
  | "select"
  | "ok"
  | "back"
  | "play"
  | "options"
  | "info"
  | "replay"
  | "rewind"
  | "fastforward"
  | "home"
  | "wait"
  | "deeplink"
  | "screenshot"
  | "assert-text";

export interface SimScriptStep {
  action: SimActionType;
  ms?: number;
  name?: string;
  text?: string;
  contentId?: string;
  mediaType?: string;
}

export interface SimCatalogItem {
  id: string;
  title: string;
  category: string;
  mediaType: string;
  durationSec: number;
  summary: string;
}

export interface SimScreenState {
  channelTitle: string;
  resolution: string;
  activeView: string;
  selectedIndex: number;
  isPlaying: boolean;
  showOptions: boolean;
  showInfo: boolean;
  statusBanner: string;
  lastKey: string;
  items: SimCatalogItem[];
  xmlLabels: Array<{ id: string; text: string; x: number; y: number; color: string }>;
  xmlRects: Array<{ id: string; x: number; y: number; width: number; height: number; color: string }>;
}

export interface SimStepTrace {
  index: number;
  action: string;
  ok: boolean;
  detail: string;
  screenshotPath?: string;
  activeView: string;
  selectedIndex: number;
  statusBanner: string;
}

export interface SimRunResult {
  ok: boolean;
  projectDir: string;
  channelTitle: string;
  width: number;
  height: number;
  outDir: string;
  screenshots: string[];
  steps: SimStepTrace[];
  screenText: string[];
  finalState: SimScreenState;
  /** "live": frames show the scene the channel built. "model": the simple preview of its navigation logic. */
  engine?: "live" | "model";
  contactSheets?: string[];
  /** Script errors, and parts of the channel the simulator could not run. */
  problems?: string[];
  /** Text that is cut off, overlaps, or leaves the title-safe area in a captured frame. */
  layout?: string[];
  brsOutput: string[];
  durationMs: number;
  error?: string;
}

export interface DiscoveredRokuDevice {
  ip: string;
  port: number;
  location: string;
  server: string;
  /** Filled in by describeDevices. */
  modelName?: string;
  modelNumber?: string;
  softwareVersion?: string;
  developerEnabled?: boolean;
  isTv?: boolean;
  /** The owner's name for the device. Only when a local screen asked for it. */
  deviceName?: string;
}

export interface DeviceInfoResult {
  ok: boolean;
  host: string;
  port: number;
  /** The owner's name for the device, such as "Living Room TV". Only with localNames, never over MCP or in reports. */
  deviceName?: string;
  friendlyName: string;
  modelName: string;
  modelNumber: string;
  softwareVersion: string;
  uiResolution: string;
  developerEnabled: boolean;
  isTv: boolean;
  error?: string;
}

export interface DeviceActionResult {
  ok: boolean;
  action: string;
  host: string;
  statusCode?: number;
  message: string;
  outputPath?: string;
  bytesWritten?: number;
  lines?: string[];
  truncated?: boolean;
  error?: string;
}
