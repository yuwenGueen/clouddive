#!/usr/bin/env node
// Single-port Bearer-authenticated gateway and self-driven idle auto-shutdown daemon for CloudDive.
// Listens on ${CLOUDDIVE_HOST || 0.0.0.0}:${CLOUDDIVE_PORT || 18866}.
//
// Architecture (Clean-Room Modular Runtime):
//   - runtime/control-hub.mjs       -> In-memory control & lifecycle state machine + read-only UDS query socket
//   - runtime/x11-input.mjs         -> Pure Node.js X11 input bridge (WSS /viewer/input & /desktop input actions)
//   - runtime/automation-client.mjs -> Line-delimited JSON-RPC 2.0 over Unix Domain Socket to automation/daemon.py
//   - runtime/shell-runner.mjs      -> Bounded circular-ring /exec runner with AbortController teardown
//   - runtime/env-policy.mjs        -> Unified CNB/CloudDive/8-provider LLM secret stripping policy
//   - runtime/stream.mjs            -> 20fps WebCodecs H.264 + 4:4:4 Crisp Still JPEG / MJPEG video hub
//   - runtime/live-engine.mjs       -> 5-provider pure-WebSocket Realtime Voice + Vision Copilot engine

import { execFile } from "node:child_process";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  chownSync,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { mkdir, stat, unlink } from "node:fs/promises";
import { createServer, request } from "node:http";
import { createConnection } from "node:net";
import { dirname, extname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createAudioStreamHub, DEFAULT_PULSE_SINK } from "./audio-stream.mjs";
import { createAutomationClient } from "./automation-client.mjs";
import { formatShortSha, resolveBuildInfo } from "./build-info.mjs";
import { createChatAgent, probeChatModel } from "./chat-agent.mjs";
import {
  CHAT_PROVIDERS, CNB_AI_UNAVAILABLE, ChatSecretError, createChatSecretsManager,
  filterAndRankChatModels, isCnbPipelineAiAvailable, redactChatSecrets, testChatConnection,
} from "./chat-secrets.mjs";
import { createControlHub } from "./control-hub.mjs";
import {
  buildChromeManagedPolicy,
  buildEffectiveConfig,
  buildPrivilegeDropCommand,
  extractClientIp,
  isPrivateOrLoopbackIp,
  isTrustedProxyPeer,
  mergeNoProxy,
  parseHumanPacingDelayRange,
  parseLangConfig,
  parseRuntimeLocaleFile,
  parseStrictBoolFlag,
  parseTruthyFlag,
  parseViewerLangSetting,
  resolveDesktopEnv,
  resolveIdleTimeoutMs,
  resolveRuntimeLocaleFilePath,
  toPublicDesktopEnvMeta,
  validateTimezone,
  writeChromeManagedPolicyFile,
  writeRuntimeLocaleFile,
} from "./desktop-env.mjs";
import { buildSanitizedEnv } from "./env-policy.mjs";
import { createFeedbackController } from "./feedback.mjs";
import { containsSensitiveOrSecret, formatChatToolErrorLog, normalizeTrustedTimeoutMs, redactText } from "./live-debug.mjs";
import { createLiveEngine } from "./live-engine.mjs";
import { runBatchGuardHook } from "./live-tasks.mjs";
import { createNotifyWebhook } from "./notify-webhook.mjs";
import { isFavicon, serveFavicon } from "./favicon.mjs";
import {
  createLiveConfigManager,
  isSecretEnvKey,
  mapCopilotToolToGatewayRequest,
  probeLiveProviderConnection,
} from "./live-providers.mjs";
import {
  activateCdpTab,
  closeCdpTab,
  fetchCdpBrowserState,
  parseViewerBrowserNavRequest,
} from "./viewer-browser.mjs";
import { webSearch } from "./web-search.mjs";
import {
  PRESET_RESOLUTIONS,
  applyXrandrResolution,
  computeLightFrameSize,
  detectCpuCount,
  detectEffectiveCpuCount,
  isValidResolution,
  parseResolutionSpec,
} from "./resolution.mjs";
import {
  applyRuntimeModePatch,
  bumpRuntimeModeEpoch,
  checkRuntimeModePreconditions,
  cloneRuntimeMode,
  hasRuntimeModeFields,
  resolveInitialRuntimeMode,
} from "./runtime-mode.mjs";
import { executeShellCommand } from "./shell-runner.mjs";
import { AVAILABLE_FPS_MODES, createStreamHub, normalizeFpsMode } from "./stream.mjs";
import {
  DEFAULT_CLIPBOARD_IMAGE_MAX_BYTES,
  DEFAULT_CLIPBOARD_MAX_BYTES,
  DEFAULT_CLIPBOARD_TIMEOUT_MS,
  DEFAULT_UPLOAD_MAX_BYTES,
  VIEWER_EXEC_MAX_OUTPUT_BYTES,
  ViewerToolError,
  createClipboardWatcher,
  createWorkspaceDirectory,
  deleteWorkspaceEntry,
  handleViewerUpload,
  hashClipboardText,
  listWorkspaceDirectory,
  normalizeClipboardLineEndings,
  normalizeViewerExecRequest,
  prepareDownloadFile,
  preparePreviewFile,
  readX11Clipboard,
  readX11ClipboardImage,
  readX11ClipboardTargets,
  readX11ClipboardTimestamp,
  renameWorkspaceEntry,
  writeX11Clipboard,
  writeX11ClipboardImage,
} from "./viewer-tools.mjs";
import { X11_INPUT_ACTIONS, createX11InputBridge } from "./x11-input.mjs";

const execFileAsync = promisify(execFile);
const RUNTIME_DIR = dirname(fileURLToPath(import.meta.url));
const BUILD_INFO = resolveBuildInfo({ runtimeDir: RUNTIME_DIR, env: process.env });
const STATE_SCRIPT = process.env.CLOUDDIVE_STATE_SCRIPT || join(RUNTIME_DIR, "state.py");
const PACKAGES_SCRIPT = process.env.CLOUDDIVE_PACKAGES_SCRIPT || join(RUNTIME_DIR, "packages.py");
const SESSION_SCRIPT = process.env.CLOUDDIVE_SESSION_SCRIPT || join(RUNTIME_DIR, "desktop-session.sh");

const HOST = process.env.CLOUDDIVE_HOST || "0.0.0.0";
const PORT = Number(process.env.CLOUDDIVE_PORT ?? 18866);
const TOKEN_DIR = process.env.CLOUDDIVE_TOKEN_DIR || "/var/lib/clouddive";
const CWD = process.env.CLOUDDIVE_CWD ?? "/workspace";
const DISPLAY_ID = process.env.DISPLAY || ":99";

function deriveTokenSigningKey(token, epoch) {
  return createHmac("sha256", String(token || "")).update(`clouddive-ticket-key:epoch:${epoch}`).digest();
}

function validateApiTokenValue(raw) {
  if (typeof raw !== "string") {
    return { valid: false, token: "", error: "Token must be a string." };
  }
  const trimmed = raw.trim();
  if (trimmed.length < 16) {
    return { valid: false, token: "", error: "API token must be at least 16 characters." };
  }
  if (trimmed.length > 256) {
    return { valid: false, token: "", error: "API token must be at most 256 characters." };
  }
  if (/[\x00-\x1f\x7f\s]/.test(trimmed)) {
    return { valid: false, token: "", error: "API token must not contain whitespace or control characters." };
  }
  return { valid: true, token: trimmed, error: null };
}

let currentApiToken = (process.env.CLOUDDIVE_API_TOKEN ?? "").trim();
let currentApiTokenBuf = Buffer.from(currentApiToken);
let tokenEpoch = 1;
let tokenSigningKey = deriveTokenSigningKey(currentApiToken, tokenEpoch);
let tokenRotatedAt = null;
const knownRotatedSecrets = new Set();
const INITIAL_ENV_TOKEN_HASH =
  String(process.env.CLOUDDIVE_ENV_TOKEN_HASH ?? "").trim() ||
  (currentApiToken ? createHash("sha256").update(currentApiToken).digest("hex") : "");

const STATE_DIR = process.env.CLOUDDIVE_STATE_DIR || "/tmp/clouddive";
const RUN_DIR = process.env.CLOUDDIVE_RUN_DIR || "/tmp/clouddive-run";
const AUTOMATION_SOCK = process.env.CLOUDDIVE_AUTOMATION_SOCK || join(RUN_DIR, "automation.sock");
const CONTROL_SOCK = process.env.CLOUDDIVE_CONTROL_SOCK || join(RUN_DIR, "control-ro.sock");
const CDP_PORT = Number(process.env.CLOUDDIVE_CDP_PORT ?? 9222);
const NOVNC_WS_PORT = Number(process.env.CLOUDDIVE_NOVNC_PORT ?? 6080);

const READY_FILE = join(STATE_DIR, "ready");
const RESTORE_FAILED_FILE = join(STATE_DIR, "restore-failed");
const SAVED_CLEAN_FILE = join(STATE_DIR, "saved-clean");
const LAST_RESTORE_FILE = join(STATE_DIR, "last-restore.json");
const PACKAGES_STATUS_FILE = join(STATE_DIR, "packages-status.json");
const RESOLUTION_FILE = join(RUN_DIR, "resolution");
const DISPLAY_BACKEND_FILE = join(RUN_DIR, "display-backend");

const MAX_OUTPUT = 16 * 1024 * 1024;
const MAX_TIMEOUT_MS = 2 * 60 * 60_000;
const DEFAULT_WAIT_TIMEOUT_MS = 25_000;
const MAX_WAIT_TIMEOUT_MS = 30_000;

const ALLOWED_DESKTOP_ACTIONS = new Set([
  "screenshot",
  "click",
  "double_click",
  "right_click",
  "mouse_down",
  "mouse_up",
  "move",
  "drag",
  "scroll",
  "type",
  "key",
  "hotkey",
  "windows",
  "focus",
  "launch",
]);

function parseNonNegInt(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function parsePositiveInt(raw, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (raw === undefined || raw === null) return fallback;
  const text = String(raw).trim();
  if (!text) return fallback;
  const n = Number(text);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min) return fallback;
  return Math.min(max, n);
}

const BATCH_MAX_STEPS = 40;
const BATCH_MAX_WAIT_SECONDS = 10;
const BATCH_MAX_WAIT_TIMEOUT_SECONDS = 30;
const BATCH_DEFAULT_TIMEOUT_MS = Math.max(
  500,
  parseNonNegInt(process.env.CLOUDDIVE_BROWSER_BATCH_TIMEOUT_MS, 120_000),
);
const BATCH_ALLOWED_ACTIONS = new Set([
  "open",
  "new_tab",
  "close_tab",
  "click",
  "fill",
  "type",
  "press",
  "scroll",
  "hover",
  "select",
  "upload",
  "wait",
  "dialog",
  "fetch",
  "back",
  "forward",
  "reload",
  "switch_tab",
  "read",
  "snapshot",
  "screenshot",
  "tabs",
  "url",
  "title",
  "evaluate",
]);

function parseCdpIdleDetachMs(raw, fallback = 45_000) {
  if (raw === undefined || raw === null) return fallback;
  const text = String(raw).trim().toLowerCase();
  if (!text) return fallback;
  if (["0", "off", "false", "no", "none", "disabled"].includes(text)) return 0;
  const n = Number(text);
  if (!Number.isFinite(n)) return fallback;
  return n <= 0 ? 0 : Math.floor(n);
}

const CDP_IDLE_DETACH_MS = parseCdpIdleDetachMs(process.env.CLOUDDIVE_CDP_IDLE_DETACH_MS, 45_000);
const CDP_DETACH_CHECK_INTERVAL_MS =
  CDP_IDLE_DETACH_MS > 0
    ? Math.max(
        50,
        parseNonNegInt(
          process.env.CLOUDDIVE_CDP_DETACH_CHECK_INTERVAL_MS,
          Math.min(5_000, Math.max(50, Math.floor(CDP_IDLE_DETACH_MS / 3))),
        ),
      )
    : 0;

const IDLE_TIMEOUT_MS = resolveIdleTimeoutMs(process.env);
const IDLE_CHECK_INTERVAL_MS = Math.max(1000, parseNonNegInt(process.env.CLOUDDIVE_IDLE_CHECK_INTERVAL_MS, 15_000));
const CHAT_SSE_KEEPALIVE_MS = Math.max(100, parseNonNegInt(process.env.CLOUDDIVE_CHAT_SSE_KEEPALIVE_MS, 15_000));
const CHAT_MODELS_CACHE_TTL_MS = Math.max(1000, parseNonNegInt(process.env.CLOUDDIVE_CHAT_MODELS_CACHE_TTL_MS, 30_000));
const LOGIN_WINDOW_MS = Math.max(1000, parseNonNegInt(process.env.CLOUDDIVE_LOGIN_WINDOW_MS, 60_000));
const LOGIN_MAX_FAILURES = Math.max(1, parseNonNegInt(process.env.CLOUDDIVE_LOGIN_MAX_ATTEMPTS, 12));
const MAX_LOGIN_TRACKED_IPS = Math.max(16, parseNonNegInt(process.env.CLOUDDIVE_LOGIN_MAX_BUCKETS, 4096));
const WRITE_HTTP_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const VIEWER_UPLOAD_MAX_BYTES = Math.max(1024, parseNonNegInt(process.env.CLOUDDIVE_VIEWER_UPLOAD_MAX_BYTES, DEFAULT_UPLOAD_MAX_BYTES));
const CLIPBOARD_MAX_BYTES = Math.max(1024, parseNonNegInt(process.env.CLOUDDIVE_CLIPBOARD_MAX_BYTES, DEFAULT_CLIPBOARD_MAX_BYTES));
const CLIPBOARD_IMAGE_MAX_BYTES = Math.max(
  64 * 1024,
  parseNonNegInt(process.env.CLOUDDIVE_CLIPBOARD_IMAGE_MAX_BYTES, DEFAULT_CLIPBOARD_IMAGE_MAX_BYTES),
);
const CLIPBOARD_TIMEOUT_MS = Math.max(250, parseNonNegInt(process.env.CLOUDDIVE_CLIPBOARD_TIMEOUT_MS, DEFAULT_CLIPBOARD_TIMEOUT_MS));
const CLIPBOARD_WATCH_MS =
  process.env.CLOUDDIVE_CLIPBOARD_WATCH_MS !== undefined
    ? parseNonNegInt(process.env.CLOUDDIVE_CLIPBOARD_WATCH_MS, 550)
    : 550;

// Live resolution switching is enabled dynamically when desktop-session.sh starts Xtigervnc
// (recorded in `${RUN_DIR}/display-backend`), and gracefully falls back to 501 boot-time mode on Xvfb.
const RUNTIME_CPU_COUNT = detectEffectiveCpuCount();

function resolveDisplayBackend() {
  if (existsSync(DISPLAY_BACKEND_FILE)) {
    try {
      const raw = readFileSync(DISPLAY_BACKEND_FILE, "utf8").trim().toLowerCase();
      if (raw === "xtigervnc" || raw === "xvfb") return raw;
    } catch {}
  }
  const envBe = String(process.env.CLOUDDIVE_DISPLAY_BACKEND || "").trim().toLowerCase();
  if (envBe === "xtigervnc" || envBe === "xvfb") return envBe;
  return "xvfb";
}

function isResolutionSwitchable() {
  return resolveDisplayBackend() === "xtigervnc";
}

if (!currentApiToken || currentApiToken.length < 16) {
  console.error("FATAL: CLOUDDIVE_API_TOKEN must be set (min 16 chars).");
  process.exit(1);
}

let runtimeLocaleFilePath = "";
try {
  runtimeLocaleFilePath = resolveRuntimeLocaleFilePath({
    env: process.env,
    workspaceDir: CWD,
    stateDir: STATE_DIR,
  });
} catch (err) {
  console.warn(`[clouddive] warning: ${err instanceof Error ? err.message : String(err)}`);
  runtimeLocaleFilePath = join(STATE_DIR, "runtime-locale.env");
}

const persistedRuntimeLocaleAtBoot = parseRuntimeLocaleFile(runtimeLocaleFilePath);
const runtimeLocaleOverrides = {};
const runtimeLocaleOverrideKeys = new Set();
for (const [k, v] of Object.entries(persistedRuntimeLocaleAtBoot)) {
  const curEnv = String(process.env[k] ?? "").trim();
  if (!curEnv || curEnv.toLowerCase() === "auto") {
    process.env[k] = v;
    runtimeLocaleOverrides[k] = v;
    runtimeLocaleOverrideKeys.add(k);
  }
}

let desktopEnv = resolveDesktopEnv(process.env);
for (const w of desktopEnv.warnings) {
  console.warn(`[clouddive] warning: ${w}`);
}
for (const k of desktopEnv.runtimeOverrideKeys || []) {
  runtimeLocaleOverrideKeys.add(k);
}
const TICKET_TTL_MS = desktopEnv.ticketTtlMs;
const VIEWER_SESSION_TTL_MS = desktopEnv.sessionTtlMs;
const MACHINE_TIER = desktopEnv.machineTier || "standard";
const EFFECTIVE_MEM_MB = desktopEnv.effectiveMemMb || 0;
const CHROME_RENDERER_LIMIT = desktopEnv.chromeRendererLimit || 0;
const DEFAULT_FPS_MODE = desktopEnv.fpsMode ?? "auto";
const DEFAULT_QUALITY = desktopEnv.quality || "hd";
const AGENT_POLICY = desktopEnv.agentPolicy || "standard";
const HUMAN_PACING = Boolean(desktopEnv.humanPacing);
const HUMAN_PACING_RANGE = parseHumanPacingDelayRange(process.env);
const MAX_BITRATE_KBPS = desktopEnv.maxBitrateKbps || 0;
const TRUST_PROXY = desktopEnv.trustProxy;
const EMBED_ALLOWED_ORIGINS = new Set(desktopEnv.embedAllowedOrigins || []);
const BASE_PATH = desktopEnv.basePath || "";
let viewerLangDefault = desktopEnv.viewerLang || "auto";
let resolutionSourceOverride = null;
let fpsSourceOverride = null;
let autoReturnSourceOverride = null;
let autoOverlaySourceOverride = null;
const DESKTOP_SLEEP_MS = desktopEnv.desktopSleepMs || 0;
const DESKTOP_SLEEP_CHECK_INTERVAL_MS =
  DESKTOP_SLEEP_MS > 0
    ? Math.max(
        50,
        parseNonNegInt(
          process.env.CLOUDDIVE_DESKTOP_SLEEP_CHECK_INTERVAL_MS,
          Math.min(15_000, Math.max(250, Math.floor(DESKTOP_SLEEP_MS / 3))),
        ),
      )
    : 0;

function resolveInitialDesktopResolution() {
  let raw = String(process.env.CLOUDDIVE_RESOLUTION ?? "").trim();
  if (!raw && existsSync(RESOLUTION_FILE)) {
    try {
      raw = readFileSync(RESOLUTION_FILE, "utf8").trim();
    } catch {}
  }
  const parsed = parseResolutionSpec(raw, {
    cpuCount: RUNTIME_CPU_COUNT,
    lowMem: desktopEnv.lowMem,
    profile: desktopEnv.profile,
    strict: false,
  });
  if (parsed.warning) {
    console.warn(`[clouddive] warning: ${parsed.warning}`);
  }
  try {
    mkdirSync(RUN_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(RESOLUTION_FILE, `${parsed.width}x${parsed.height}\n`, "utf8");
  } catch {}
  return parsed;
}

const initialResolution = resolveInitialDesktopResolution();
let desktopWidth = initialResolution.width;
let desktopHeight = initialResolution.height;
const resolutionSpec = initialResolution.spec;
let resolutionSwitchChain = Promise.resolve();

function desktopResolutionMeta() {
  const displayBackend = resolveDisplayBackend();
  return {
    width: desktopWidth,
    height: desktopHeight,
    resolution: `${desktopWidth}x${desktopHeight}`,
    displayBackend,
    resolutionSwitchable: displayBackend === "xtigervnc",
    availableResolutions: [...PRESET_RESOLUTIONS],
  };
}

function setDesktopResolution(nextWidth, nextHeight) {
  if (!isValidResolution(nextWidth, nextHeight)) return false;
  if (nextWidth === desktopWidth && nextHeight === desktopHeight) return false;
  desktopWidth = nextWidth;
  desktopHeight = nextHeight;
  try {
    mkdirSync(RUN_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(RESOLUTION_FILE, `${desktopWidth}x${desktopHeight}\n`, "utf8");
    if (privilegeDrop?.active) {
      chownSync(RESOLUTION_FILE, privilegeDrop.uid, privilegeDrop.gid);
    }
  } catch {}
  x11Bridge.setResolution(desktopWidth, desktopHeight);
  streamHub.setResolution(desktopWidth, desktopHeight);
  return true;
}

function runSerializedResolutionSwitch(fn) {
  const next = resolutionSwitchChain.then(fn, fn);
  resolutionSwitchChain = next.catch(() => {});
  return next;
}

const privilegeDrop = desktopEnv.privilegeSpec;
if (privilegeDrop?.requested && privilegeDrop.isRoot && privilegeDrop.error) {
  console.error(`FATAL: ${privilegeDrop.error}`);
  process.exit(1);
}
if (privilegeDrop?.active) {
  try {
    mkdirSync(RUN_DIR, { recursive: true, mode: 0o700 });
    chownSync(RUN_DIR, privilegeDrop.uid, privilegeDrop.gid);
    if (existsSync(RESOLUTION_FILE)) chownSync(RESOLUTION_FILE, privilegeDrop.uid, privilegeDrop.gid);
  } catch {}
}
const EPHEMERAL = desktopEnv.ephemeral;
let demoClaimArmed = Boolean(EPHEMERAL && parseTruthyFlag(process.env.CLOUDDIVE_DEMO_CLAIM_ARMED, false));
const AUDIO_ENABLED = desktopEnv.audioEnabled;
const PULSE_SOCK_PATH = join(RUN_DIR, "pulse", "native");
const PULSE_SERVER_ADDR = (process.env.PULSE_SERVER || "").trim() || `unix:${PULSE_SOCK_PATH}`;
const PULSE_SINK_NAME = (process.env.PULSE_SINK || "").trim() || DEFAULT_PULSE_SINK;
const initialRuntimeMode = resolveInitialRuntimeMode(process.env);
if (initialRuntimeMode.warning) {
  console.warn(`[clouddive] warning: ${initialRuntimeMode.warning}`);
}
let runtimeMode = initialRuntimeMode.runtimeMode;

function getRuntimeModeSnapshot() {
  return cloneRuntimeMode(runtimeMode);
}

let autoOverlayEnabled = desktopEnv.autoOverlay;

function desktopEnvPublicMeta() {
  return {
    ...toPublicDesktopEnvMeta(desktopEnv, process.env.LANG || "C.UTF-8"),
    autoOverlay: autoOverlayEnabled,
  };
}

function buildLocalePublicSnapshot({ desktopRestarted = false, persisted = undefined } = {}) {
  return {
    lang: desktopEnv.effectiveDesktopLang,
    effectiveLang: desktopEnv.effectiveDesktopLang,
    effectiveSystemLang: desktopEnv.effectiveSystemLang || "C.UTF-8",
    systemLocaleSupported: desktopEnv.systemLocaleSupported !== false,
    langMode: desktopEnv.langMode || "auto",
    chromeLang: desktopEnv.effectiveChromeLang,
    effectiveChromeLang: desktopEnv.effectiveChromeLang,
    language: desktopEnv.effectiveLanguage,
    tz: desktopEnv.effectiveTimezone,
    effectiveTimezone: desktopEnv.effectiveTimezone,
    tzMode: desktopEnv.tzMode || "auto",
    viewerLang: viewerLangDefault,
    derivedViewerLang: desktopEnv.derivedViewerLang || "",
    defaultLiveLang: desktopEnv.defaultLiveLang || "en-US",
    searchEngine: desktopEnv.searchEngine,
    searchEngineMode: desktopEnv.searchEngineMode || "auto",
    chromeTranslate: Boolean(desktopEnv.chromeTranslate),
    region: desktopEnv.region || "auto",
    effectiveRegion: desktopEnv.effectiveRegion || "global",
    supportedLocales: [...desktopEnv.supportedLocales],
    desktopRestarted: Boolean(desktopRestarted),
    ...(persisted !== undefined ? { persisted: Boolean(persisted) } : {}),
  };
}

function buildChildEnvExtra(envResolved) {
  const extra = {
    LC_ALL: envResolved.systemLocaleSupported ? undefined : "C.UTF-8",
    LANG: envResolved.effectiveSystemLang || envResolved.effectiveDesktopLang,
    LANGUAGE: envResolved.effectiveLanguage || undefined,
    DESK_CHROME_TRANSLATE: envResolved.chromeTranslate ? "1" : "0",
    DESK_PROFILE: envResolved.profile || "standard",
    DESK_LOW_MEM: envResolved.lowMem ? "1" : "0",
    DESK_MACHINE_TIER: MACHINE_TIER,
    DESK_CHROME_RENDERER_LIMIT: String(CHROME_RENDERER_LIMIT),
    DESK_FPS: String(DEFAULT_FPS_MODE),
    DESK_QUALITY: DEFAULT_QUALITY,
    DESK_AGENT_POLICY: AGENT_POLICY,
    DESK_HUMAN_PACING: HUMAN_PACING ? "1" : "0",
    DESK_REGION: envResolved.region || "auto",
    DESK_EFFECTIVE_REGION: envResolved.effectiveRegion || "global",
    DESK_VIEWER_LANG: viewerLangDefault,
    DESK_MAX_BITRATE_KBPS: String(MAX_BITRATE_KBPS),
    DESK_BASE_PATH: BASE_PATH,
  };
  if (AUDIO_ENABLED) {
    extra.PULSE_SERVER = PULSE_SERVER_ADDR;
    extra.PULSE_SINK = PULSE_SINK_NAME;
  }
  if (envResolved.effectiveTimezone || envResolved.timezone) {
    extra.TZ = envResolved.effectiveTimezone || envResolved.timezone;
  }
  if (envResolved.proxy) {
    extra.HTTP_PROXY = envResolved.proxy;
    extra.HTTPS_PROXY = envResolved.proxy;
    extra.ALL_PROXY = envResolved.proxy;
    extra.http_proxy = envResolved.proxy;
    extra.https_proxy = envResolved.proxy;
    extra.all_proxy = envResolved.proxy;
    const mergedNoProxy = mergeNoProxy(envResolved.noProxy || process.env.NO_PROXY || process.env.no_proxy || "");
    extra.NO_PROXY = mergedNoProxy;
    extra.no_proxy = mergedNoProxy;
  } else if (envResolved.noProxy) {
    const mergedNoProxy = mergeNoProxy(envResolved.noProxy);
    extra.NO_PROXY = mergedNoProxy;
    extra.no_proxy = mergedNoProxy;
  }
  return extra;
}

// Unified secret-stripped environment shared by /exec, X11 tools, Chrome, desktop apps, and packages.py.
let childEnvExtra = buildChildEnvExtra(desktopEnv);
let childEnv = buildSanitizedEnv(process.env, { workspaceDir: CWD, display: DISPLAY_ID, extra: childEnvExtra });

function syncRuntimeLocaleState() {
  const effectiveEnv = {
    ...process.env,
    ...runtimeLocaleOverrides,
    ...(runtimeLocaleOverrideKeys.size > 0
      ? { CLOUDDIVE_RUNTIME_OVERRIDE_KEYS: [...runtimeLocaleOverrideKeys].join(",") }
      : {}),
  };
  desktopEnv = resolveDesktopEnv(effectiveEnv);
  viewerLangDefault = desktopEnv.viewerLang || "auto";
  if (desktopEnv.effectiveTimezone) {
    process.env.TZ = desktopEnv.effectiveTimezone;
  }
  process.env.LANG = desktopEnv.effectiveSystemLang || desktopEnv.effectiveDesktopLang;
  if (desktopEnv.systemLocaleSupported) {
    delete process.env.LC_ALL;
  } else {
    process.env.LC_ALL = "C.UTF-8";
  }
  if (desktopEnv.effectiveLanguage) {
    process.env.LANGUAGE = desktopEnv.effectiveLanguage;
  } else {
    delete process.env.LANGUAGE;
  }
  childEnvExtra = buildChildEnvExtra(desktopEnv);
  childEnv = buildSanitizedEnv(effectiveEnv, { workspaceDir: CWD, display: DISPLAY_ID, extra: childEnvExtra });
}

function buildCurrentEffectiveConfig() {
  const stStats = streamHub?.stats?.();
  return buildEffectiveConfig(desktopEnv, {
    env: process.env,
    runtimeOverrides: runtimeLocaleOverrideKeys,
    resolution: `${desktopWidth}x${desktopHeight}`,
    resolutionSource: resolutionSourceOverride,
    fpsMode: stStats?.fpsMode ?? DEFAULT_FPS_MODE,
    fpsSource: fpsSourceOverride,
    autoReturnMs: controlHub.getAutoReturnMs(),
    autoReturnSource: autoReturnSourceOverride,
    autoOverlay: autoOverlayEnabled,
    autoOverlaySource: autoOverlaySourceOverride,
    host: HOST,
    port: PORT,
  });
}

let inflight = 0;
let browserInflightCount = 0;
let lastBrowserActionAt = 0;
let browserCdpActive = false;
let pendingTakeoverDetach = false;
let cdpDetachPromise = null;
let shuttingDown = false;
let savePromise = null;
let startServicesPromise = null;
let ensureAudioPromise = null;
let desktopSleeping = false;
let desktopSleepPromise = null;
let desktopWakePromise = null;
let activeVncSockets = 0;
const activeVncSocketSet = new Set();
let idleCheckRunning = false;
let idleShutdownState = IDLE_TIMEOUT_MS > 0 ? "armed" : "disabled";
let lastIdleError = "";
const overlays = new Map();
const autoOverlays = new WeakSet();
const viewerEventClients = new Set();
let overlaySeq = 0;

// In-memory control & lifecycle state machine
const controlHub = createControlHub();
const automationClient = createAutomationClient({ socketPath: AUTOMATION_SOCK, defaultTimeoutMs: 120_000 });
const notifyWebhook = createNotifyWebhook({
  env: process.env,
  version: BUILD_INFO.version,
  getBackend: () => detectRuntimeBackend(process.env),
  getHost: () => {
    const pub = String(process.env.CLOUDDIVE_PUBLIC_URL || resolvePublicBaseUrl(process.env) || "").trim();
    if (pub) {
      try {
        const u = new URL(pub);
        if (u.host) return u.host;
      } catch {}
    }
    return "";
  },
  getSecretValues: () => getAllRuntimeSecrets(),
});

function json(res, status, body, extraHeaders = {}) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(data),
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(data);
}

function safeEqualStr(a, b) {
  const ba = Buffer.from(String(a ?? ""));
  const bb = Buffer.from(String(b ?? ""));
  return ba.length > 0 && ba.length === bb.length && timingSafeEqual(ba, bb);
}

function bearerAuthorized(req) {
  const auth = req.headers.authorization ?? "";
  if (!/^Bearer\s+/i.test(auth)) return false;
  const given = Buffer.from(auth.replace(/^Bearer\s+/i, ""));
  return currentApiTokenBuf.length > 0 && given.length === currentApiTokenBuf.length && timingSafeEqual(given, currentApiTokenBuf);
}

function signTicket(expMs) {
  const payload = `v1.${expMs}`;
  const sig = createHmac("sha256", tokenSigningKey).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function isTokenDirSafe(tokenDir, workspaceDir = CWD) {
  const td = resolve(String(tokenDir || ""));
  const ws = resolve(String(workspaceDir || "/workspace"));
  if (!td || td === "/" || td === ws || td.startsWith(`${ws}/`)) return false;
  try {
    if (existsSync(td) && existsSync(ws)) {
      const rtd = realpathSync(td);
      const rws = realpathSync(ws);
      if (rtd === rws || rtd.startsWith(`${rws}/`)) return false;
    }
  } catch {}
  return true;
}

function atomicWriteSecretFile(filePath, content, mode = 0o600) {
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmp, content, { mode, flag: "wx", encoding: "utf8" });
    chmodSync(tmp, mode);
    renameSync(tmp, filePath);
  } finally {
    rmSync(tmp, { force: true });
  }
}

function readTokenMetaFile(tokenDir = TOKEN_DIR) {
  const metaPath = join(tokenDir, "token-meta.json");
  try {
    if (!existsSync(metaPath)) return {};
    const parsed = JSON.parse(readFileSync(metaPath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function persistRotatedTokenToDisk(nextToken, { source = "api", nextEpoch = tokenEpoch + 1, rotatedAt = new Date().toISOString() } = {}) {
  if (!isTokenDirSafe(TOKEN_DIR, CWD)) {
    throw new Error(`Unsafe CLOUDDIVE_TOKEN_DIR (${TOKEN_DIR}) must not be inside workspace (${CWD}).`);
  }
  mkdirSync(TOKEN_DIR, { recursive: true, mode: 0o700 });
  chmodSync(TOKEN_DIR, 0o700);
  const prevMeta = readTokenMetaFile(TOKEN_DIR);
  const rotatedFromEnvHash =
    String(prevMeta.rotatedFromEnvHash || "").trim() ||
    String(prevMeta.currentEnvHash || "").trim() ||
    INITIAL_ENV_TOKEN_HASH;
  atomicWriteSecretFile(join(TOKEN_DIR, "api-token"), `${nextToken}\n`, 0o600);
  atomicWriteSecretFile(join(TOKEN_DIR, "active-token"), `${nextToken}\n`, 0o600);
  const meta = {
    rotatedAt,
    rotatedFromEnvHash,
    tokenEpoch: nextEpoch,
    source,
  };
  atomicWriteSecretFile(join(TOKEN_DIR, "token-meta.json"), `${JSON.stringify(meta, null, 2)}\n`, 0o600);
  return meta;
}

function disconnectAllViewerConnections() {
  for (const client of [...viewerEventClients]) {
    removeViewerEventClient(client);
    const sock = client.socket;
    try { client.end(); } catch {}
    try { client.destroy(); } catch {}
    try { sock?.destroy?.(); } catch {}
  }
  try { streamHub?.disconnectAllClients?.(); } catch {}
  try { audioHub?.disconnectAllClients?.(); } catch {}
  try { x11Bridge?.close?.(); } catch {}
  try { liveEngine?.disconnectAllSessions?.(); } catch {}
  for (const sock of [...activeVncSocketSet]) {
    try { sock.destroy(); } catch {}
    activeVncSocketSet.delete(sock);
  }
}

function applyRotatedApiToken(nextToken, { reason = "api", rotatedAt = new Date().toISOString() } = {}) {
  if (currentApiToken && currentApiToken.length >= 4) {
    knownRotatedSecrets.add(currentApiToken);
  }
  currentApiToken = nextToken;
  currentApiTokenBuf = Buffer.from(currentApiToken);
  tokenEpoch += 1;
  tokenSigningKey = deriveTokenSigningKey(currentApiToken, tokenEpoch);
  tokenRotatedAt = rotatedAt;
  demoClaimArmed = false;
  loginFailureBuckets.clear();
  disconnectAllViewerConnections();
  console.log(
    `[clouddive] rotated API token (reason=${reason}, tokenEpoch=${tokenEpoch}, prefix=${currentApiToken.slice(0, 4)}****)`,
  );
  return { rotatedAt: tokenRotatedAt, tokenEpoch };
}

function reloadTokenFromDisk(reason = "sighup") {
  if (!isTokenDirSafe(TOKEN_DIR, CWD)) {
    console.warn(`[clouddive] warning: refusing SIGHUP token reload from unsafe CLOUDDIVE_TOKEN_DIR (${TOKEN_DIR}).`);
    return { ok: false, error: "unsafe_token_dir" };
  }
  const activePath = join(TOKEN_DIR, "active-token");
  let st;
  try {
    st = lstatSync(activePath);
  } catch (err) {
    console.warn(`[clouddive] warning: SIGHUP token reload failed to stat ${activePath}: ${err instanceof Error ? err.message : String(err)}`);
    return { ok: false, error: "missing_active_token" };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    console.warn(`[clouddive] warning: refusing SIGHUP token reload from non-regular file ${activePath}.`);
    return { ok: false, error: "invalid_file_type" };
  }
  if ((st.mode & 0o077) !== 0) {
    console.warn(
      `[clouddive] warning: refusing SIGHUP token reload from ${activePath} with insecure permissions (${(st.mode & 0o777).toString(8)}; expected 0600).`,
    );
    return { ok: false, error: "insecure_permissions" };
  }
  let raw = "";
  try {
    raw = readFileSync(activePath, "utf8");
  } catch (err) {
    console.warn(`[clouddive] warning: SIGHUP token reload failed to read ${activePath}: ${err instanceof Error ? err.message : String(err)}`);
    return { ok: false, error: "read_failed" };
  }
  const check = validateApiTokenValue(raw);
  if (!check.valid) {
    console.warn(`[clouddive] warning: refusing SIGHUP token reload: ${check.error}`);
    return { ok: false, error: "invalid_token" };
  }
  applyRotatedApiToken(check.token, { reason });
  return { ok: true, tokenEpoch };
}

function parseVerifiedTicket(ticket, now = Date.now()) {
  if (typeof ticket !== "string") return null;
  const parts = ticket.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return null;
  const expMs = Number(parts[1]);
  if (!Number.isFinite(expMs) || expMs < now) return null;
  if (!safeEqualStr(ticket, signTicket(expMs))) return null;
  return { ticket, expMs, remainingMs: Math.max(0, expMs - now) };
}

function verifyTicket(ticket) {
  return parseVerifiedTicket(ticket) !== null;
}

function mintViewerSession(ttlMs = VIEWER_SESSION_TTL_MS, now = Date.now()) {
  const expMs = now + ttlMs;
  const ticket = signTicket(expMs);
  return {
    ticket,
    expMs,
    expiresAt: new Date(expMs).toISOString(),
    ttlMs,
  };
}

function parseCookies(req) {
  const raw = req.headers.cookie ?? "";
  const map = {};
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) {
      map[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return map;
}

function readHeaderTicket(req) {
  const raw = req.headers?.["x-clouddive-ticket"];
  if (Array.isArray(raw)) return String(raw[0] || "").trim();
  return String(raw || "").trim();
}

function viewerAuthorized(req) {
  if (bearerAuthorized(req)) return true;
  const headerTicket = readHeaderTicket(req);
  if (headerTicket && verifyTicket(headerTicket)) return true;
  const cookies = parseCookies(req);
  if (verifyTicket(cookies.clouddive_viewer)) return true;
  try {
    const u = new URL(req.url ?? "/", "http://clouddive");
    const ticket = u.searchParams.get("ticket");
    if (ticket && verifyTicket(ticket)) return true;
  } catch {}
  return false;
}

function withBasePath(pathname) {
  if (!BASE_PATH) return pathname;
  return pathname.startsWith("/") ? `${BASE_PATH}${pathname}` : `${BASE_PATH}/${pathname}`;
}

function stripBasePath(pathname) {
  if (!BASE_PATH) return { pathname, exactBaseNoSlash: false };
  if (pathname === BASE_PATH) return { pathname: "/", exactBaseNoSlash: true };
  if (pathname.startsWith(`${BASE_PATH}/`)) {
    return { pathname: pathname.slice(BASE_PATH.length) || "/", exactBaseNoSlash: false };
  }
  return { pathname, exactBaseNoSlash: false };
}

function joinBaseUrlAndPath(baseUrl, viewerPath) {
  const cleanBase = String(baseUrl || "").replace(/\/+$/, "");
  if (!cleanBase) return "";
  try {
    const u = new URL(cleanBase);
    const baseP = u.pathname.replace(/\/+$/, "");
    if (baseP && (viewerPath === baseP || viewerPath.startsWith(`${baseP}/`))) {
      return `${u.origin}${viewerPath}`;
    }
  } catch {}
  return `${cleanBase}${viewerPath}`;
}

function readForwardedHeaderRight(rawVal, hops = 1) {
  const text = Array.isArray(rawVal) ? rawVal.join(",") : String(rawVal || "");
  const parts = text
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return "";
  const idx = Math.max(0, parts.length - Math.max(1, hops));
  return parts[idx];
}

function isRequestHttps(req) {
  if (req.socket?.encrypted) return true;
  const backend = detectRuntimeBackend(process.env);
  const peerTrustedForProto =
    backend !== "docker" ||
    isTrustedProxyPeer(req.socket?.remoteAddress, TRUST_PROXY) ||
    isPrivateOrLoopbackIp(req.socket?.remoteAddress);
  if (peerTrustedForProto) {
    const xfProto = readForwardedHeaderRight(req.headers["x-forwarded-proto"], TRUST_PROXY.hops || 1).toLowerCase();
    if (xfProto === "https") return true;
  }
  return (
    Boolean(process.env.CNB_VSCODE_PROXY_URI?.startsWith("https://")) ||
    Boolean(process.env.CODESPACES === "true" || process.env.CODESPACE_NAME)
  );
}

function normalizeHostForProtocol(rawHost, protocol) {
  const host = String(rawHost || "").trim().toLowerCase();
  if (!host) return "";
  if (protocol === "https:" && host.endsWith(":443")) return host.slice(0, -4);
  if (protocol === "http:" && host.endsWith(":80")) return host.slice(0, -3);
  return host;
}

function isNativeCloudProxyOrigin(originUrl) {
  const backend = detectRuntimeBackend(process.env);
  if (backend === "docker") return false;
  if (originUrl.protocol !== "https:") return false;
  const pub = resolvePublicBaseUrl(process.env);
  if (pub) {
    try {
      if (new URL(pub).origin.toLowerCase() === originUrl.origin.toLowerCase()) return true;
    } catch {}
  }
  const hostname = originUrl.hostname.toLowerCase();
  if (backend === "cnb" && (process.env.CNB_BUILD_ID || process.env.CNB_VSCODE_PROXY_URI)) {
    if (hostname === "cnb.cool" || hostname.endsWith(".cnb.cool") || hostname.endsWith(".cnb.run")) {
      return true;
    }
  }
  if (backend === "github" && (process.env.CODESPACES === "true" || process.env.CODESPACE_NAME)) {
    const domain = (process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN || "app.github.dev").trim().toLowerCase();
    if (hostname === domain || hostname.endsWith(`.${domain}`) || hostname === "github.dev" || hostname.endsWith(".github.dev")) {
      return true;
    }
  }
  return false;
}

function isOriginAllowed(req) {
  const rawOrigin = Array.isArray(req.headers?.origin) ? req.headers.origin[0] : req.headers?.origin;
  const trimmed = String(rawOrigin || "").trim();
  if (!trimmed) return true;
  let parsedOrigin;
  try {
    parsedOrigin = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") return false;
  const originNorm = parsedOrigin.origin.toLowerCase();
  if (EMBED_ALLOWED_ORIGINS.has(originNorm)) return true;
  if (isNativeCloudProxyOrigin(parsedOrigin)) return true;

  const originHost = normalizeHostForProtocol(parsedOrigin.host, parsedOrigin.protocol);
  const candidateHosts = new Set();
  const directHost = normalizeHostForProtocol(req.headers?.host, parsedOrigin.protocol);
  if (directHost) candidateHosts.add(directHost);
  if (isTrustedProxyPeer(req.socket?.remoteAddress, TRUST_PROXY)) {
    const xfHostRaw = readForwardedHeaderRight(req.headers?.["x-forwarded-host"], TRUST_PROXY.hops || 1);
    const xfHost = normalizeHostForProtocol(xfHostRaw, parsedOrigin.protocol);
    if (xfHost) candidateHosts.add(xfHost);
  }
  if (!originHost || !candidateHosts.has(originHost)) return false;

  if (isRequestHttps(req) && parsedOrigin.protocol !== "https:") {
    return false;
  }
  return true;
}

function buildViewerCookieHeader(req, ticket, ttlMs = VIEWER_SESSION_TTL_MS) {
  const isHttps = isRequestHttps(req);
  const isDocker = detectRuntimeBackend(process.env) === "docker";
  const sameSite = isHttps
    ? (isDocker && EMBED_ALLOWED_ORIGINS.size === 0 ? "SameSite=Lax; Secure" : "SameSite=None; Secure")
    : "SameSite=Lax";
  const cookiePath = BASE_PATH || "/";
  const parsed = parseVerifiedTicket(ticket);
  const remainingMs = parsed ? parsed.remainingMs : ttlMs;
  const maxAgeSec = Math.max(1, Math.ceil(remainingMs / 1000));
  return `clouddive_viewer=${encodeURIComponent(ticket)}; Path=${cookiePath}; HttpOnly; ${sameSite}; Max-Age=${maxAgeSec}`;
}

function maybeBuildSlidingViewerCookie(req, now = Date.now()) {
  const cookies = parseCookies(req);
  const parsed = parseVerifiedTicket(cookies.clouddive_viewer, now);
  if (!parsed) return null;
  if (parsed.remainingMs >= Math.floor(VIEWER_SESSION_TTL_MS / 2)) return null;
  const renewed = mintViewerSession(VIEWER_SESSION_TTL_MS, now);
  return buildViewerCookieHeader(req, renewed.ticket, renewed.ttlMs);
}

const loginFailureBuckets = new Map();

function getLoginClientIp(req) {
  return extractClientIp(req, TRUST_PROXY);
}

function pruneLoginFailures(ip, now = Date.now()) {
  const arr = loginFailureBuckets.get(ip);
  if (!arr || arr.length === 0) return [];
  const cutoff = now - LOGIN_WINDOW_MS;
  const kept = arr.filter((ts) => ts > cutoff);
  if (kept.length === 0) {
    loginFailureBuckets.delete(ip);
    return [];
  }
  loginFailureBuckets.set(ip, kept);
  return kept;
}

function checkLoginRateLimit(ip, now = Date.now()) {
  const kept = pruneLoginFailures(ip, now);
  if (kept.length >= LOGIN_MAX_FAILURES) {
    const retryAfterSec = Math.max(1, Math.ceil((kept[0] + LOGIN_WINDOW_MS - now) / 1000));
    return { limited: true, retryAfterSec };
  }
  return { limited: false, retryAfterSec: 0 };
}

function recordLoginFailure(ip, now = Date.now()) {
  const kept = pruneLoginFailures(ip, now);
  kept.push(now);
  if (!loginFailureBuckets.has(ip) && loginFailureBuckets.size >= MAX_LOGIN_TRACKED_IPS) {
    const cutoff = now - LOGIN_WINDOW_MS;
    for (const [k, arr] of loginFailureBuckets.entries()) {
      if (!arr || arr.length === 0 || arr[arr.length - 1] <= cutoff) {
        loginFailureBuckets.delete(k);
      }
    }
    while (loginFailureBuckets.size >= MAX_LOGIN_TRACKED_IPS) {
      const oldestKey = loginFailureBuckets.keys().next().value;
      if (oldestKey === undefined) break;
      loginFailureBuckets.delete(oldestKey);
    }
  }
  loginFailureBuckets.delete(ip);
  loginFailureBuckets.set(ip, kept);
}

function clearLoginFailures(ip) {
  loginFailureBuckets.delete(ip);
}

function escapeHtml(raw) {
  return String(raw ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const UNLOCK_PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'self'; base-uri 'none'";

function normalizeUiLang(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "zh" || s.startsWith("zh-") || s.startsWith("zh_")) return "zh";
  if (s === "en" || s.startsWith("en-") || s.startsWith("en_")) return "en";
  return "";
}

function detectRequestUiLang(req, url = null, fallback = "zh") {
  const q = normalizeUiLang(url?.searchParams?.get?.("lang"));
  if (q) return q;
  const hdr = normalizeUiLang(req?.headers?.["x-clouddive-lang"]);
  if (hdr) return hdr;
  if (viewerLangDefault === "zh" || viewerLangDefault === "en") return viewerLangDefault;
  if (desktopEnv.derivedViewerLang === "zh" || desktopEnv.derivedViewerLang === "en") {
    return desktopEnv.derivedViewerLang;
  }
  const acc = String(req?.headers?.["accept-language"] || "").trim().toLowerCase();
  if (acc) {
    const primary = acc.split(",")[0]?.split(";")[0]?.trim() || "";
    if (primary === "zh" || primary.startsWith("zh-")) return "zh";
    if (primary) return "en";
  }
  return fallback;
}

function renderUnlockPageHtml({ errorMessage = "", autoClaim = false, lang = "zh" } = {}) {
  const isEn = lang === "en";
  const verText = escapeHtml(`v${BUILD_INFO.version}`);
  const shaText = escapeHtml(formatShortSha(BUILD_INFO.imageSha));
  const modeKey = autoClaim ? "autoClaim" : EPHEMERAL ? "ephemeral" : "persist";
  const modeLabelZh = autoClaim
    ? "临时体验模式 · 自动解锁"
    : EPHEMERAL
      ? "临时体验模式 · 不存档"
      : "持久化加密模式";
  const modeLabelEn = autoClaim
    ? "Ephemeral Demo · Auto-Unlock"
    : EPHEMERAL
      ? "Ephemeral Mode · No Archive"
      : "Persistent Encrypted Mode";
  const modeLabel = isEn ? modeLabelEn : modeLabelZh;
  const modeClass = EPHEMERAL ? "badge-ephemeral" : "badge-persist";
  const errHtml = errorMessage
    ? `<div id="errBox" class="err show" role="alert">${escapeHtml(errorMessage)}</div>`
    : `<div id="errBox" class="err" role="alert"></div>`;
  const autoClaimBlock = autoClaim
    ? `<div id="autoClaimBox" class="claim-box" role="status" aria-live="polite">
      <div class="claim-row"><span class="claim-spin" aria-hidden="true"></span><span id="claimTitle">${escapeHtml(isEn ? "Unlocking and opening desktop…" : "正在自动解锁并进入云桌面…")}</span></div>
      <div id="claimSub" class="claim-sub">${escapeHtml(isEn ? "The first browser to open this public demo claims the one-time session automatically and locks further auto-entry." : "公开临时体验首次访问将自动一次性认领会话并立即上锁。")}</div>
    </div>`
    : "";
  const manualHiddenAttr = autoClaim ? " hidden" : "";
  const noscriptFallback = autoClaim
    ? "<noscript><style>#autoClaimBox{display:none!important}#manualUnlockWrap[hidden]{display:block!important}</style></noscript>"
    : "";

  return `<!doctype html>
<html lang="${isEn ? "en" : "zh-CN"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#090b10">
<title>${isEn ? "CloudDive · Unlock Desktop" : "CloudDive · 解锁云桌面"}</title>
<link rel="icon" type="image/svg+xml" href="./favicon.svg">
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; min-height: 100%; background: radial-gradient(circle at 50% 25%, #111827 0%, #090b10 72%);
    color: #f1f5f9; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
    display: flex; align-items: center; justify-content: center; padding: 20px;
  }
  .card {
    width: 100%; max-width: 416px; padding: 28px 26px 24px; border-radius: 18px;
    background: rgba(15, 23, 42, 0.86); border: 1px solid rgba(148, 163, 184, 0.18);
    box-shadow: 0 24px 60px rgba(0, 0, 0, 0.55); backdrop-filter: blur(14px);
  }
  .brand { display: flex; align-items: center; gap: 12px; margin-bottom: 14px; }
  .brand img { width: 36px; height: 36px; border-radius: 10px; }
  .brand h1 { margin: 0; font-size: 20px; font-weight: 700; letter-spacing: -0.01em; flex: 1; }
  .lang-btn {
    border: 1px solid rgba(148, 163, 184, 0.25); background: rgba(15, 23, 42, 0.65); color: #cbd5e1;
    border-radius: 8px; padding: 4px 9px; font-size: 11.5px; font-weight: 600; cursor: pointer;
  }
  .lang-btn:hover { color: #f8fafc; border-color: rgba(148, 163, 184, 0.48); }
  .meta { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 18px; }
  .badge {
    display: inline-flex; align-items: center; padding: 3px 9px; border-radius: 999px;
    font-size: 11px; font-weight: 600; background: rgba(148, 163, 184, 0.14); color: #cbd5e1;
    border: 1px solid rgba(148, 163, 184, 0.22);
  }
  .badge-ephemeral { background: rgba(245, 158, 11, 0.16); color: #fde68a; border-color: rgba(245, 158, 11, 0.35); }
  .badge-persist { background: rgba(16, 185, 129, 0.16); color: #a7f3d0; border-color: rgba(16, 185, 129, 0.35); }
  .claim-box {
    padding: 16px 14px; border-radius: 12px; margin-bottom: 6px;
    background: rgba(14, 165, 233, 0.12); border: 1px solid rgba(56, 189, 248, 0.32);
  }
  .claim-row { display: flex; align-items: center; gap: 10px; font-size: 14px; font-weight: 600; color: #e0f2fe; }
  .claim-sub { margin-top: 8px; font-size: 12px; line-height: 1.5; color: #94a3b8; }
  .claim-spin {
    width: 16px; height: 16px; border-radius: 50%; flex-shrink: 0;
    border: 2px solid rgba(56, 189, 248, 0.28); border-top-color: #38bdf8;
    animation: cdspin .8s linear infinite;
  }
  @keyframes cdspin { to { transform: rotate(360deg); } }
  #manualUnlockWrap[hidden], #autoClaimBox[hidden] { display: none; }
  .desc { margin: 0 0 18px; font-size: 13px; line-height: 1.55; color: #94a3b8; }
  label { display: block; font-size: 12px; font-weight: 600; color: #cbd5e1; margin-bottom: 7px; }
  .field { position: relative; display: flex; align-items: center; }
  input[type="password"], input[type="text"] {
    width: 100%; height: 42px; padding: 0 54px 0 13px; border-radius: 10px;
    background: rgba(9, 11, 16, 0.85); color: #f8fafc; font-size: 14px;
    border: 1px solid rgba(148, 163, 184, 0.28); outline: none; transition: border-color .15s, box-shadow .15s;
  }
  input:focus { border-color: #38bdf8; box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.2); }
  .toggle {
    position: absolute; right: 6px; border: 0; background: transparent; color: #94a3b8;
    cursor: pointer; padding: 6px 8px; border-radius: 7px; font-size: 12px;
  }
  .toggle:hover { color: #e2e8f0; background: rgba(148, 163, 184, 0.12); }
  .err {
    display: none; margin-top: 12px; padding: 9px 12px; border-radius: 10px;
    font-size: 12.5px; line-height: 1.45; color: #fecaca;
    background: rgba(239, 68, 68, 0.14); border: 1px solid rgba(239, 68, 68, 0.36);
  }
  .err.show { display: block; }
  .btn {
    margin-top: 16px; width: 100%; height: 42px; border: 0; border-radius: 10px;
    background: linear-gradient(135deg, #0ea5e9 0%, #2563eb 100%); color: #fff;
    font-size: 14px; font-weight: 600; cursor: pointer; transition: opacity .15s, transform .08s;
  }
  .btn:hover:not(:disabled) { opacity: 0.94; }
  .btn:active:not(:disabled) { transform: translateY(1px); }
  .btn:disabled { opacity: 0.58; cursor: not-allowed; }
  .foot { margin-top: 16px; font-size: 11.5px; line-height: 1.5; color: #64748b; }
</style>
${noscriptFallback}
</head>
<body>
  <main class="card">
    <div class="brand">
      <img src="./favicon.svg" alt="CloudDive">
      <h1 id="unlockTitle">${isEn ? "CloudDive Desktop" : "CloudDive 云桌面"}</h1>
      <button id="unlockLangBtn" class="lang-btn" type="button" aria-label="Switch language">${isEn ? "中文" : "EN"}</button>
    </div>
    <div class="meta">
      <span class="badge">${verText} · ${shaText}</span>
      <span id="modeBadge" class="badge ${modeClass}" data-mode="${modeKey}">${escapeHtml(modeLabel)}</span>
    </div>
    ${autoClaimBlock}
    <div id="manualUnlockWrap"${manualHiddenAttr}>
      <p id="unlockDesc" class="desc">${isEn ? "Enter this session's access token (<code>CLOUDDIVE_API_TOKEN</code>) to unlock the live desktop and tools." : "请输入本次会话的访问口令（<code>CLOUDDIVE_API_TOKEN</code>）以解锁实时云桌面与内置工具。"}</p>
      <form id="unlockForm" method="POST" action="./viewer/login" autocomplete="on">
        <label id="tokenLabel" for="tokenInput">${isEn ? "Access Token" : "访问口令"}</label>
        <div class="field">
          <input id="tokenInput" name="token" type="password" autocomplete="current-password" placeholder="${isEn ? "Enter CLOUDDIVE_API_TOKEN" : "输入 CLOUDDIVE_API_TOKEN"}" required${autoClaim ? "" : " autofocus"}>
          <button id="toggleVis" class="toggle" type="button" aria-label="${isEn ? "Show or hide token" : "显示或隐藏口令"}">${isEn ? "Show" : "显示"}</button>
        </div>
        ${errHtml}
        <button id="submitBtn" class="btn" type="submit">${isEn ? "Unlock Desktop" : "解锁进入云桌面"}</button>
      </form>
    </div>
    <div id="unlockFoot" class="foot">${isEn ? "The token is only used to issue an HttpOnly session cookie and is never written to build or server logs." : "访问口令仅用于签发 HttpOnly 会话凭证，绝不写入构建日志或服务端日志。"}</div>
  </main>
<script>
(function () {
  var COPY = {
    zh: {
      pageTitle: "CloudDive · 解锁云桌面",
      title: "CloudDive 云桌面",
      toggleLang: "EN",
      mode: { autoClaim: "临时体验模式 · 自动解锁", ephemeral: "临时体验模式 · 不存档", persist: "持久化加密模式" },
      claimTitle: "正在自动解锁并进入云桌面…",
      claimSub: "公开临时体验首次访问将自动一次性认领会话并立即上锁。",
      descBefore: "请输入本次会话的访问口令（",
      descAfter: "）以解锁实时云桌面与内置工具。",
      tokenLabel: "访问口令",
      tokenPlaceholder: "输入 CLOUDDIVE_API_TOKEN",
      show: "显示",
      hide: "隐藏",
      toggleAria: "显示或隐藏口令",
      submit: "解锁进入云桌面",
      verifying: "正在验证…",
      foot: "访问口令仅用于签发 HttpOnly 会话凭证，绝不写入构建日志或服务端日志。",
      claimed403: "一次性自动解锁名额已被首个浏览器认领并上锁；如需继续访问，请输入访问口令。",
      claimFail: "自动解锁失败，请输入访问口令解锁。",
      claimNetErr: "自动解锁请求失败，请刷新重试或输入访问口令解锁。",
      enterToken: "请输入访问口令。",
      rateLimitPrefix: "尝试次数过多，请等待 ",
      rateLimitSuffix: " 秒后重试。",
      badToken: "访问口令不正确，请重试。",
      netErr: "网络请求失败，请检查连接后重试。"
    },
    en: {
      pageTitle: "CloudDive · Unlock Desktop",
      title: "CloudDive Desktop",
      toggleLang: "中文",
      mode: { autoClaim: "Ephemeral Demo · Auto-Unlock", ephemeral: "Ephemeral Mode · No Archive", persist: "Persistent Encrypted Mode" },
      claimTitle: "Unlocking and opening desktop…",
      claimSub: "The first browser to open this public demo claims the one-time session automatically and locks further auto-entry.",
      descBefore: "Enter this session's access token (",
      descAfter: ") to unlock the live desktop and tools.",
      tokenLabel: "Access Token",
      tokenPlaceholder: "Enter CLOUDDIVE_API_TOKEN",
      show: "Show",
      hide: "Hide",
      toggleAria: "Show or hide token",
      submit: "Unlock Desktop",
      verifying: "Verifying…",
      foot: "The token is only used to issue an HttpOnly session cookie and is never written to build or server logs.",
      claimed403: "The one-time demo session was already claimed by the first visitor. Enter the access token to continue.",
      claimFail: "Auto-unlock failed. Enter the access token to unlock.",
      claimNetErr: "Auto-unlock request failed. Refresh or enter the access token.",
      enterToken: "Please enter the access token.",
      rateLimitPrefix: "Too many attempts. Wait ",
      rateLimitSuffix: "s and try again.",
      badToken: "Invalid access token. Please try again.",
      netErr: "Network error. Check your connection and try again."
    }
  };
  var SERVER_VIEWER_LANG = ${JSON.stringify(
    viewerLangDefault === "zh" || viewerLangDefault === "en"
      ? viewerLangDefault
      : (desktopEnv.derivedViewerLang === "zh" || desktopEnv.derivedViewerLang === "en" ? desktopEnv.derivedViewerLang : ""),
  )};
  function detectLang() {
    try {
      var sp = new URLSearchParams(window.location.search || "");
      var q = String(sp.get("lang") || "").trim().toLowerCase();
      if (q === "zh" || q.indexOf("zh-") === 0) return "zh";
      if (q === "en" || q.indexOf("en-") === 0) return "en";
    } catch (_e) {}
    try {
      var st = String(window.localStorage && window.localStorage.getItem("clouddive_viewer_lang") || "").trim().toLowerCase();
      if (st === "zh" || st === "en") return st;
    } catch (_e) {}
    if (SERVER_VIEWER_LANG === "zh" || SERVER_VIEWER_LANG === "en") return SERVER_VIEWER_LANG;
    var nav = typeof navigator !== "undefined" ? String(navigator.language || "").trim().toLowerCase() : "";
    if (nav) return nav === "zh" || nav.indexOf("zh-") === 0 ? "zh" : "en";
    return "en";
  }
  var lang = detectLang();
  var form = document.getElementById("unlockForm");
  var input = document.getElementById("tokenInput");
  var btn = document.getElementById("submitBtn");
  var errBox = document.getElementById("errBox");
  var toggle = document.getElementById("toggleVis");
  var langBtn = document.getElementById("unlockLangBtn");
  var autoClaimBox = document.getElementById("autoClaimBox");
  var manualWrap = document.getElementById("manualUnlockWrap");

  function applyLang(nextLang, persist) {
    lang = nextLang === "zh" ? "zh" : "en";
    if (persist) {
      try { window.localStorage && window.localStorage.setItem("clouddive_viewer_lang", lang); } catch (_e) {}
    }
    var c = COPY[lang];
    document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
    document.title = c.pageTitle;
    var titleEl = document.getElementById("unlockTitle");
    if (titleEl) titleEl.textContent = c.title;
    if (langBtn) langBtn.textContent = c.toggleLang;
    var badge = document.getElementById("modeBadge");
    if (badge) badge.textContent = c.mode[badge.getAttribute("data-mode")] || c.mode.persist;
    var ct = document.getElementById("claimTitle");
    if (ct) ct.textContent = c.claimTitle;
    var cs = document.getElementById("claimSub");
    if (cs) cs.textContent = c.claimSub;
    var descEl = document.getElementById("unlockDesc");
    if (descEl) {
      descEl.textContent = "";
      descEl.appendChild(document.createTextNode(c.descBefore));
      var codeEl = document.createElement("code");
      codeEl.textContent = "CLOUDDIVE_API_TOKEN";
      descEl.appendChild(codeEl);
      descEl.appendChild(document.createTextNode(c.descAfter));
    }
    var lbl = document.getElementById("tokenLabel");
    if (lbl) lbl.textContent = c.tokenLabel;
    if (input) input.placeholder = c.tokenPlaceholder;
    if (toggle && input) {
      toggle.setAttribute("aria-label", c.toggleAria);
      toggle.textContent = input.type === "text" ? c.hide : c.show;
    }
    if (btn && !btn.disabled) btn.textContent = c.submit;
    var foot = document.getElementById("unlockFoot");
    if (foot) foot.textContent = c.foot;
  }

  applyLang(lang, false);
  if (langBtn) {
    langBtn.addEventListener("click", function () {
      applyLang(lang === "zh" ? "en" : "zh", true);
    });
  }
  if (toggle && input) {
    toggle.addEventListener("click", function () {
      var show = input.type === "password";
      input.type = show ? "text" : "password";
      toggle.textContent = show ? COPY[lang].hide : COPY[lang].show;
    });
  }
  function setErr(msg) {
    if (!errBox) return;
    errBox.textContent = msg || "";
    errBox.classList.toggle("show", Boolean(msg));
  }
  function showManualUnlock(msg) {
    if (autoClaimBox) autoClaimBox.hidden = true;
    if (manualWrap) manualWrap.hidden = false;
    if (msg) setErr(msg);
    if (input) input.focus();
  }
  if (autoClaimBox && window.fetch) {
    fetch("./viewer/demo-claim", {
      method: "POST",
      headers: { "accept": "application/json" },
      credentials: "same-origin"
    }).then(function (resp) {
      return resp.json().catch(function () { return {}; }).then(function (data) {
        if (resp.ok && data && data.ok) {
          window.location.replace((data && data.redirect) || "./");
          return;
        }
        showManualUnlock(
          resp.status === 403
            ? COPY[lang].claimed403
            : ((data && data.error) || COPY[lang].claimFail)
        );
      });
    }).catch(function () {
      showManualUnlock(COPY[lang].claimNetErr);
    });
  }
  if (form && window.fetch) {
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      var token = (input && input.value ? input.value : "").trim();
      if (!token) {
        setErr(COPY[lang].enterToken);
        if (input) input.focus();
        return;
      }
      setErr("");
      if (btn) { btn.disabled = true; btn.textContent = COPY[lang].verifying; }
      fetch("./viewer/login", {
        method: "POST",
        headers: { "content-type": "application/json", "accept": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ token: token })
      }).then(function (resp) {
        return resp.json().catch(function () { return {}; }).then(function (data) {
          if (resp.ok && data && data.ok) {
            window.location.replace((data && data.redirect) || "./");
            return;
          }
          if (resp.status === 429) {
            var sec = Number(data && data.retryAfter) || Number(resp.headers.get("retry-after")) || 60;
            setErr(COPY[lang].rateLimitPrefix + sec + COPY[lang].rateLimitSuffix);
          } else if (resp.status === 401) {
            setErr(COPY[lang].badToken);
          } else {
            setErr((data && data.error) || COPY[lang].badToken);
          }
          if (input) { input.focus(); input.select(); }
        });
      }).catch(function () {
        setErr(COPY[lang].netErr);
      }).finally(function () {
        if (btn) { btn.disabled = false; btn.textContent = COPY[lang].submit; }
      });
    });
  }
})();
</script>
</body>
</html>
`;
}

function sendUnlockPage(res, status = 200, { errorMessage = "", headOnly = false, autoClaim = false, lang = "zh", extraHeaders = {} } = {}) {
  const html = renderUnlockPageHtml({ errorMessage, autoClaim, lang });
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(html),
    "cache-control": "no-store",
    "x-frame-options": "SAMEORIGIN",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "content-security-policy": UNLOCK_PAGE_CSP,
    ...extraHeaders,
  });
  res.end(headOnly ? undefined : html);
}

async function readLoginPayload(req, maxBytes = 8192) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error("Request body too large.");
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  const contentType = String(req.headers["content-type"] || "").toLowerCase();
  const accept = String(req.headers.accept || "").toLowerCase();
  const isForm = contentType.includes("application/x-www-form-urlencoded");
  const wantsHtml = isForm && !accept.includes("application/json");
  if (!raw.trim()) return { token: "", wantsHtml };
  if (isForm) {
    const params = new URLSearchParams(raw);
    return { token: String(params.get("token") ?? "").trim(), wantsHtml };
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object") throw new Error("Invalid JSON body.");
  return { token: String(parsed.token ?? "").trim(), wantsHtml: false };
}

async function readJson(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error("Request body too large.");
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function removeViewerEventClient(client) {
  if (!viewerEventClients.delete(client)) return;
  if (viewerEventClients.size === 0) {
    try { clipboardWatcher?.setActive?.(false); } catch {}
    try { audioHub?.setPlayingWatchActive?.(false); } catch {}
  }
}

function broadcastViewerEvent(eventName, payload) {
  if (viewerEventClients.size === 0) return;
  const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of [...viewerEventClients]) {
    if (client.writableEnded || client.destroyed) {
      removeViewerEventClient(client);
      continue;
    }
    try {
      client.write(frame);
    } catch {
      removeViewerEventClient(client);
    }
  }
}

const AUTO_TAKEOVER_CLEAR_IDS = Object.freeze(["ai-cursor", "ai-target-box"]);

function clearAutoTakeoverOverlays() {
  let removed = false;
  for (const id of AUTO_TAKEOVER_CLEAR_IDS) {
    const existing = overlays.get(id);
    if (existing && autoOverlays.has(existing)) {
      overlays.delete(id);
      removed = true;
    }
  }
  if (removed) {
    const items = currentOverlays();
    broadcastViewerEvent("overlay_sync", { items });
  }
  return removed;
}

function clearAllAutoOverlays() {
  let removed = 0;
  for (const [id, item] of overlays.entries()) {
    if (autoOverlays.has(item)) {
      overlays.delete(id);
      removed += 1;
    }
  }
  if (removed > 0) {
    const items = currentOverlays();
    broadcastViewerEvent("overlay_sync", { items });
  }
  return removed;
}

function isQuietFlagSet(obj) {
  if (!obj || typeof obj !== "object") return false;
  return parseTruthyFlag(obj.quiet, false) || parseTruthyFlag(obj.no_overlay, false);
}

function stripOverlayControlArgs(args) {
  if (!args || typeof args !== "object") return {};
  if (!("quiet" in args) && !("no_overlay" in args)) return args;
  const cleaned = { ...args };
  delete cleaned.quiet;
  delete cleaned.no_overlay;
  return cleaned;
}

function scheduleBrowserDetach(reason = "idle") {
  if (shuttingDown || savePromise || cdpDetachPromise) return;
  if (reason === "idle") {
    if (!browserCdpActive || browserInflightCount > 0 || lastBrowserActionAt <= 0) return;
    if (Date.now() - lastBrowserActionAt < CDP_IDLE_DETACH_MS) return;
  } else if (reason === "takeover") {
    if (browserInflightCount > 0) {
      pendingTakeoverDetach = true;
      return;
    }
    pendingTakeoverDetach = false;
  }
  const detachStartedAt = Date.now();
  cdpDetachPromise = automationClient
    .call("browser.detach", {}, { timeoutMs: 2_000 })
    .then(() => {
      if (lastBrowserActionAt <= detachStartedAt && browserInflightCount === 0) {
        browserCdpActive = false;
      }
    })
    .catch(() => {})
    .finally(() => {
      cdpDetachPromise = null;
    });
}

let lastDaemonControlSyncWasUser = false;
function syncControlToDaemon(payload) {
  if (shuttingDown || !payload) return;
  const isUser = payload.control === "user";
  if (!isUser && !lastDaemonControlSyncWasUser) return;
  if (isUser && browserInflightCount <= 0 && !browserCdpActive) return;
  lastDaemonControlSyncWasUser = isUser;
  automationClient
    .call("control.sync", { control: payload.control, revision: payload.revision }, { timeoutMs: 500 })
    .catch(() => {});
}

let lastControl = controlHub.getState().control;
controlHub.on("control", (payload) => {
  const returned = lastControl === "user" && payload.control === "agent";
  lastControl = payload.control;
  if (returned) syncControlToDaemon(payload);
  broadcastViewerEvent("control", payload);
  if (payload.previousOwner !== undefined && payload.control !== payload.previousOwner) {
    notifyWebhook.emit("control", {
      control: payload.control,
      previousOwner: payload.previousOwner,
      revision: payload.revision,
      reason:
        payload.reason ||
        (payload.autoReturned ? "auto_return" : payload.autoTakeover ? "auto_takeover" : "control_change"),
      autoTakeover: Boolean(payload.autoTakeover),
      autoReturned: Boolean(payload.autoReturned),
    });
  }
  if (!returned) return;

  // Manual warnings can be unrelated to ownership. Preserve them and all non-callouts.
  let removed = false;
  for (const [id, item] of overlays) {
    if (item.type === "callout" && (/handoff/i.test(id) || /^action needed$/i.test(item.title?.trim()))) {
      overlays.delete(id);
      removed = true;
    }
  }
  if (removed) broadcastViewerEvent("overlay_sync", { items: currentOverlays() });
});
controlHub.on("takeover", (payload) => {
  clearAutoTakeoverOverlays();
  syncControlToDaemon(payload || controlHub.getState());
  scheduleBrowserDetach("takeover");
});
controlHub.on("lifecycle", (payload) => broadcastViewerEvent("lifecycle", payload));

function currentOverlays() {
  const now = Date.now();
  let removed = false;
  for (const [id, item] of overlays.entries()) {
    if (item.expiresAt > 0 && item.expiresAt <= now) {
      overlays.delete(id);
      removed = true;
    }
  }
  const items = [...overlays.values()];
  if (removed) {
    broadcastViewerEvent("overlay_sync", { items });
  }
  return items;
}

function clampCoord(val, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(max, Math.round(n)));
}

function normalizeOverlayItem(raw) {
  if (!raw || typeof raw !== "object") throw new Error("Overlay item must be an object.");
  const type = String(raw.type || "").toLowerCase();
  if (type === "clear") return { type: "clear", id: raw.id ? String(raw.id) : null };
  if (!["box", "cursor", "arrow", "callout"].includes(type)) {
    throw new Error("Overlay type must be one of: box, cursor, arrow, callout, clear.");
  }
  const now = Date.now();
  const defaultTtl = type === "cursor" ? 4000 : type === "arrow" ? 6000 : 8000;
  const rawTtl = raw.ttlMs === undefined ? defaultTtl : Number(raw.ttlMs);
  const ttlMs = Number.isFinite(rawTtl) && rawTtl >= 0 ? Math.min(600_000, Math.floor(rawTtl)) : defaultTtl;
  const id = raw.id
    ? String(raw.id).slice(0, 64)
    : type === "cursor"
      ? "ai-cursor"
      : type === "callout"
        ? "ai-callout"
        : `ov-${++overlaySeq}`;
  const color =
    typeof raw.color === "string" && /^#[0-9a-fA-F]{3,8}$|^[a-zA-Z0-9(),.% -]{3,40}$/.test(raw.color)
      ? raw.color
      : undefined;
  const label = typeof raw.label === "string" ? raw.label.slice(0, 140) : undefined;
  const base = {
    id,
    type,
    color,
    label,
    createdAt: now,
    ttlMs,
    expiresAt: ttlMs > 0 ? now + ttlMs : 0,
  };
  if (type === "box") {
    return {
      ...base,
      x: clampCoord(raw.x, desktopWidth),
      y: clampCoord(raw.y, desktopHeight),
      width: Math.max(4, clampCoord(raw.width ?? raw.w ?? 80, desktopWidth)),
      height: Math.max(4, clampCoord(raw.height ?? raw.h ?? 40, desktopHeight)),
      pulse: raw.pulse !== false,
    };
  }
  if (type === "cursor") {
    return {
      ...base,
      x: clampCoord(raw.x, desktopWidth),
      y: clampCoord(raw.y, desktopHeight),
      click: Boolean(raw.click),
      button: raw.button === "right" ? "right" : "left",
      clickSeq: raw.click ? ++overlaySeq : 0,
    };
  }
  if (type === "arrow") {
    return {
      ...base,
      fromX: clampCoord(raw.fromX ?? raw.from_x ?? raw.x, desktopWidth),
      fromY: clampCoord(raw.fromY ?? raw.from_y ?? raw.y, desktopHeight),
      toX: clampCoord(raw.toX ?? raw.to_x, desktopWidth),
      toY: clampCoord(raw.toY ?? raw.to_y, desktopHeight),
    };
  }
  return {
    ...base,
    text: String(raw.text ?? raw.label ?? "").slice(0, 280),
    title: typeof raw.title === "string" ? raw.title.slice(0, 80) : undefined,
    position: raw.position === "bottom" ? "bottom" : raw.position === "anchor" ? "anchor" : "top",
    tone: ["info", "action", "success", "warning"].includes(raw.tone) ? raw.tone : "action",
    pending: raw.pending === true ? true : undefined,
    x: raw.x !== undefined ? clampCoord(raw.x, desktopWidth) : undefined,
    y: raw.y !== undefined ? clampCoord(raw.y, desktopHeight) : undefined,
    step: Number.isFinite(Number(raw.step)) ? Number(raw.step) : undefined,
    totalSteps: Number.isFinite(Number(raw.totalSteps ?? raw.total_steps))
      ? Number(raw.totalSteps ?? raw.total_steps)
      : undefined,
  };
}

const AUTO_CALLOUT_TTL_MS = 4000;
const AUTO_NAV_INFLIGHT_CALLOUT_TTL_MS = 32_000;
const AUTO_NAV_ERROR_CALLOUT_TTL_MS = 5000;
const AUTO_INTENT_CALLOUT_TTL_MS = 5500;
const AUTO_CURSOR_TTL_MS = 4000;
const AUTO_ARROW_TTL_MS = 3800;
const AUTO_BOX_TTL_MS = 2000;

const BROWSER_ACTION_ALIASES = Object.freeze({
  goto: "open",
  navigate: "open",
  visit: "open",
  eval: "evaluate",
  list_tabs: "tabs",
  get_tabs: "tabs",
  list: "tabs",
});

const BROWSER_OVERLAY_ACTIONS = new Set([
  "open",
  "new_tab",
  "click",
  "double_click",
  "right_click",
  "fill",
  "type",
  "hover",
  "scroll",
  "press",
  "select",
  "upload",
  "back",
  "forward",
  "reload",
  "switch_tab",
  "close_tab",
]);

const BROWSER_CLICK_ACTIONS = new Set(["click", "double_click", "right_click"]);
const BROWSER_NAVIGATION_CALLOUT_ACTIONS = new Set(["open", "new_tab"]);

function formatCompactCursorLabel(action, args = {}) {
  const act = normalizeBrowserAction(action);
  if (act === "click" || act === "double_click" || act === "right_click") {
    const isDouble = act === "double_click" || Boolean(args.double);
    const isRight = act === "right_click" || args.button === "right";
    if (isRight) return "右键点击";
    const targetTxt =
      typeof args.text === "string" && args.text.trim()
        ? truncateLabel(args.text, 7)
        : typeof args.name === "string" && args.name.trim()
          ? truncateLabel(args.name, 7)
          : "";
    if (isDouble) return targetTxt ? `双击「${targetTxt}」` : "双击元素";
    return targetTxt ? `点击「${targetTxt}」` : "点击元素";
  }
  // Never echo args.value / args.content / args.text on fill/type so secrets never appear on screen.
  if (act === "fill") return "填写内容";
  if (act === "type") return "输入内容";
  if (act === "hover") {
    const targetTxt =
      typeof args.text === "string" && args.text.trim()
        ? truncateLabel(args.text, 7)
        : typeof args.name === "string" && args.name.trim()
          ? truncateLabel(args.name, 7)
          : "";
    return targetTxt ? `悬停「${targetTxt}」` : "悬停元素";
  }
  if (act === "select") return "选择选项";
  if (act === "scroll") {
    const dir = String(args.direction || "down").trim().toLowerCase();
    if (dir === "up") return "向上滚动";
    if (dir === "left") return "向左滚动";
    if (dir === "right") return "向右滚动";
    return "向下滚动";
  }
  if (act === "press") {
    const key = truncateLabel(args.key || args.keys || "", 8);
    return key ? `按键 ${key}` : "按键操作";
  }
  if (act === "open") return "打开页面";
  if (act === "new_tab") return "新建标签";
  if (act === "wait") return "等待页面";
  if (act === "dialog") return args.accept === false ? "取消弹窗" : "确认弹窗";
  if (act === "fetch") return "请求数据";
  if (act === "switch_tab") return "切换标签";
  if (act === "close_tab") return "关闭标签";
  if (act === "reload") return "刷新页面";
  if (act === "back") return "返回上页";
  if (act === "forward") return "前进下页";
  return truncateLabel(act || "操作", 12);
}

function normalizeBrowserAction(raw) {
  const act = String(raw || "").trim().toLowerCase();
  return BROWSER_ACTION_ALIASES[act] || act;
}

function truncateLabel(raw, maxLen) {
  const cleaned = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  return cleaned.length > maxLen ? `${cleaned.slice(0, Math.max(1, maxLen - 1))}…` : cleaned;
}

function formatSanitizedUrl(rawUrl) {
  const raw = String(rawUrl ?? "").trim();
  if (!raw) return "";
  if (/^(?:data|javascript|blob):/i.test(raw)) return `${raw.slice(0, raw.indexOf(":") + 1).toLowerCase()}...`;
  if (/^file:/i.test(raw)) return "local file";
  if (/^about:/i.test(raw)) return truncateLabel(raw.split(/[?#]/)[0], 48);
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) ? raw : `https://${raw}`;
  try {
    const u = new URL(candidate);
    const pathname = u.pathname && u.pathname !== "/" ? u.pathname : "";
    const base = u.origin && u.origin !== "null" ? u.origin : u.host;
    if (base) return truncateLabel(`${base}${pathname}`, 72);
  } catch {}
  const stripped = raw
    .split(/[?#]/)[0]
    .replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@]*@/, "$1");
  return truncateLabel(stripped, 64);
}

function formatBrowserTarget(args, { allowText = false } = {}) {
  if (args.ref !== undefined && args.ref !== null && String(args.ref).trim() !== "") {
    return `#ref ${String(args.ref).trim()}`;
  }
  if (typeof args.selector === "string" && args.selector.trim()) {
    return truncateLabel(args.selector, 40);
  }
  if (allowText && typeof args.text === "string" && args.text.trim()) {
    return `"${truncateLabel(args.text, 36)}"`;
  }
  return "";
}

function formatBrowserSummary(action, args) {
  if (action === "open") {
    const safeUrl = formatSanitizedUrl(args.url || args.target || "");
    return safeUrl ? `Opening ${safeUrl}` : "Opening page...";
  }
  if (action === "new_tab") {
    const safeUrl = formatSanitizedUrl(args.url || args.target || "");
    return safeUrl ? `New tab: ${safeUrl}` : "Opening new tab...";
  }
  if (BROWSER_CLICK_ACTIONS.has(action)) {
    const verb =
      action === "double_click" || args.double
        ? "Double-clicking"
        : action === "right_click" || args.button === "right"
          ? "Right-clicking"
          : "Clicking";
    const target = formatBrowserTarget(args, { allowText: true });
    if (target) return `${verb} ${target}`;
    const nx = Number(args.x);
    const ny = Number(args.y);
    if (args.x !== undefined && args.y !== undefined && Number.isFinite(nx) && Number.isFinite(ny)) {
      return `${verb} (${Math.round(nx)}, ${Math.round(ny)})`;
    }
    return `${verb}...`;
  }
  if (action === "fill") {
    // Never echo args.value / args.content / args.text so secrets are not displayed on screen.
    const target = formatBrowserTarget(args, { allowText: false });
    return target ? `Filling ${target}...` : "Filling field...";
  }
  if (action === "type") {
    // Never echo args.value / args.content / args.text so secrets are not displayed on screen.
    const target = formatBrowserTarget(args, { allowText: false });
    return target ? `Typing in ${target}...` : "Typing in field...";
  }
  if (action === "hover") {
    const target = formatBrowserTarget(args, { allowText: true });
    return target ? `Hovering ${target}` : "Hovering...";
  }
  if (action === "scroll") {
    const dir = String(args.direction || "down").trim().toLowerCase();
    const safeDir = ["up", "down", "left", "right"].includes(dir) ? dir : "down";
    return `Scrolling ${safeDir}`;
  }
  if (action === "press") {
    const key = truncateLabel(args.key || args.keys || "", 40);
    return key ? `Pressing ${key}` : "Pressing key...";
  }
  if (action === "select") {
    const target = formatBrowserTarget(args, { allowText: false });
    return target ? `Selecting option on ${target}` : "Selecting option...";
  }
  if (action === "upload") {
    const files = args.files ?? args.paths;
    const count = Array.isArray(files) ? files.length : args.path ? 1 : 0;
    return count > 1 ? `Uploading ${count} files...` : "Uploading file...";
  }
  if (action === "back") return "Going back";
  if (action === "forward") return "Going forward";
  if (action === "reload") return "Reloading page";
  if (action === "switch_tab") {
    if (args.index !== undefined && args.index !== null && String(args.index).trim() !== "") {
      return `Switching to tab ${String(args.index).trim()}`;
    }
    const q = truncateLabel(args.text || args.title || "", 32);
    if (q) return `Switching tab: ${q}`;
    if (args.url) {
      const safeUrl = formatSanitizedUrl(args.url);
      if (safeUrl) return `Switching tab: ${safeUrl}`;
    }
    return "Switching tab...";
  }
  if (action === "close_tab") {
    if (args.index !== undefined && args.index !== null && String(args.index).trim() !== "") {
      return `Closing tab ${String(args.index).trim()}`;
    }
    return "Closing tab";
  }
  return "";
}

function hasActiveWarningCallout(now = Date.now()) {
  for (const item of overlays.values()) {
    if (item.expiresAt > 0 && item.expiresAt <= now) continue;
    if (item.type === "callout" && (item.id === "handoff-callout" || item.tone === "warning")) {
      return true;
    }
  }
  return false;
}

function extractOverlayLabel(args) {
  if (typeof args.intent === "string" && args.intent.trim()) return args.intent.trim().slice(0, 120);
  if (typeof args.label === "string" && args.label.trim()) return args.label.trim().slice(0, 120);
  return "";
}

function applyOverlayMutation(body, { auto = false } = {}) {
  if (!body || typeof body !== "object") throw new Error("Invalid overlay payload.");
  const list = Array.isArray(body.items) ? body.items : [body];
  if (list.length === 0) throw new Error("Pass at least one overlay item.");
  if (list.length > 50) throw new Error("At most 50 overlay items per request.");

  for (const raw of list) {
    const item = normalizeOverlayItem(raw);
    if (item.type === "clear") {
      if (item.id) overlays.delete(item.id);
      else overlays.clear();
    } else {
      if (auto) {
        item.auto = true;
        autoOverlays.add(item);
      } else {
        item.auto = false;
        if (
          item.type === "callout" &&
          (item.id === "handoff-callout" || item.tone === "warning") &&
          item.id !== "ai-callout"
        ) {
          // Clear any transient auto-action callout (e.g. from handoff's preceding open) so the warning banner isn't visually overlapped.
          const existingAuto = overlays.get("ai-callout");
          if (existingAuto && autoOverlays.has(existingAuto)) {
            overlays.delete("ai-callout");
          }
        }
      }
      overlays.set(item.id, item);
      while (overlays.size > 64) {
        const oldestKey = overlays.keys().next().value;
        overlays.delete(oldestKey);
      }
    }
  }
  const items = currentOverlays();
  broadcastViewerEvent("overlay_sync", { items });
  return items;
}

function resolveNavInflightCalloutTtlMs(args = {}) {
  const rawTimeout = Number(args?.timeout_ms ?? args?.timeoutMs);
  if (Number.isFinite(rawTimeout) && rawTimeout > 0) {
    return Math.min(35_000, Math.max(10_000, Math.floor(rawTimeout) + 2000));
  }
  return AUTO_NAV_INFLIGHT_CALLOUT_TTL_MS;
}

function formatBrowserNavigationErrorSummary(action, args, { isTimeout = false } = {}) {
  const safeUrl = formatSanitizedUrl(args?.url || args?.target || "");
  if (isTimeout) {
    if (action === "new_tab") return safeUrl ? `Timed out opening tab: ${safeUrl}` : "Timed out opening new tab";
    return safeUrl ? `Timed out opening ${safeUrl}` : "Timed out opening page";
  }
  if (action === "new_tab") return safeUrl ? `Failed to open tab: ${safeUrl}` : "Failed to open new tab";
  return safeUrl ? `Failed to open ${safeUrl}` : "Failed to open page";
}

function emitBrowserNavigationOutcomeOverlay(args, out, { quiet = false, error = null } = {}) {
  if (!autoOverlayEnabled || quiet || !args || typeof args !== "object" || hasActiveWarningCallout()) return;
  const action = normalizeBrowserAction(args.action);
  if (!BROWSER_NAVIGATION_CALLOUT_ACTIONS.has(action)) return;
  if (extractOverlayLabel(args)) return;
  if (out?.exitCode === 125 || out?.handoff || error?.handoff || error?.exitCode === 125 || error?.httpStatus === 409) {
    return;
  }
  const existing = overlays.get("ai-callout");
  if (existing && !autoOverlays.has(existing)) return;

  const succeeded = !error && out && out.exitCode === 0 && out.result?.ok !== false;
  if (succeeded) {
    const summary = formatBrowserSummary(action, args);
    if (!summary) return;
    try {
      applyOverlayMutation(
        { type: "callout", text: summary, tone: "action", ttlMs: AUTO_CALLOUT_TTL_MS, pending: false },
        { auto: true },
      );
    } catch {}
    return;
  }

  const errText = error
    ? (error instanceof Error ? error.message : String(error))
    : String(out?.result?.error || "");
  const isTimeout =
    out?.result?.errorCategory === "timeout" ||
    /timeout|timed out/i.test(errText);
  const summary = formatBrowserNavigationErrorSummary(action, args, { isTimeout });
  try {
    applyOverlayMutation(
      { type: "callout", text: summary, tone: "action", ttlMs: AUTO_NAV_ERROR_CALLOUT_TTL_MS, pending: false },
      { auto: true },
    );
  } catch {}
}

function emitAutoActionOverlay(source, args, { quiet = false } = {}) {
  if (!autoOverlayEnabled || quiet || !args || typeof args !== "object") return;
  const action =
    source === "browser" ? normalizeBrowserAction(args.action) : String(args.action || "").trim().toLowerCase();
  const items = [];
  const label = extractOverlayLabel(args);
  const shortCursorLabel = truncateLabel(label, 48);

  if (source === "desktop" && action === "drag") {
    const fx = args.from_x ?? args.fromX ?? args.x;
    const fy = args.from_y ?? args.fromY ?? args.y;
    const tx = args.to_x ?? args.toX;
    const ty = args.to_y ?? args.toY;
    if (fx !== undefined && fy !== undefined && tx !== undefined && ty !== undefined) {
      items.push({ type: "arrow", fromX: fx, fromY: fy, toX: tx, toY: ty, label: shortCursorLabel || "Drag", ttlMs: AUTO_ARROW_TTL_MS });
      items.push({ type: "cursor", x: tx, y: ty, click: true, label: shortCursorLabel || "Drag", ttlMs: AUTO_CURSOR_TTL_MS });
    }
  } else if (
    source === "desktop" &&
    args.x !== undefined &&
    args.y !== undefined &&
    ["click", "double_click", "right_click", "move", "scroll", "hover"].includes(action)
  ) {
    items.push({
      type: "cursor",
      x: args.x,
      y: args.y,
      click: ["click", "double_click", "right_click"].includes(action),
      button: action === "right_click" || args.button === "right" ? "right" : "left",
      label: shortCursorLabel || `AI ${action}`,
      ttlMs: AUTO_CURSOR_TTL_MS,
    });
  }

  if (!hasActiveWarningCallout()) {
    if (label) {
      items.push({ type: "callout", text: label, tone: "action", ttlMs: AUTO_INTENT_CALLOUT_TTL_MS });
    } else if (source === "desktop" && ["type", "key", "hotkey", "launch", "focus"].includes(action)) {
      const summary =
        action === "hotkey"
          ? `Hotkey: ${args.keys || args.key || ""}`
          : action === "key"
            ? `Key: ${args.keys || args.key || ""}`
            : action === "launch"
              ? `Launch: ${String(args.command || "").slice(0, 60)}`
              : action === "focus"
                ? `Focus window: ${String(args.window || "").slice(0, 60)}`
                : "Typing on desktop...";
      items.push({ type: "callout", text: summary, tone: "action", ttlMs: AUTO_CALLOUT_TTL_MS });
    } else if (source === "browser" && BROWSER_NAVIGATION_CALLOUT_ACTIONS.has(action)) {
      const summary = formatBrowserSummary(action, args);
      if (summary) {
        items.push({
          type: "callout",
          text: summary,
          tone: "action",
          ttlMs: resolveNavInflightCalloutTtlMs(args),
          pending: true,
        });
      }
    }
  }

  if (items.length > 0) {
    try {
      applyOverlayMutation({ items }, { auto: true });
    } catch {}
  }
}

function emitWebSearchOverlay(query, { quiet = false } = {}) {
  if (!autoOverlayEnabled || quiet || hasActiveWarningCallout()) return;
  const safeQuery = redactText(String(query || "").trim()).replace(/\s+/g, " ").trim().slice(0, 60);
  if (!safeQuery) return;
  try {
    applyOverlayMutation(
      { type: "callout", text: `正在联网搜索：${safeQuery}`, tone: "action", ttlMs: AUTO_CALLOUT_TTL_MS, pending: true },
      { auto: true },
    );
  } catch {}
}

function emitBrowserResultOverlay(args, hint, { quiet = false } = {}) {
  if (!autoOverlayEnabled || quiet || !args || typeof args !== "object" || !hint || typeof hint !== "object") return;
  const hx = typeof hint.x === "boolean" ? NaN : Number(hint.x);
  const hy = typeof hint.y === "boolean" ? NaN : Number(hint.y);
  if (!Number.isFinite(hx) || !Number.isFinite(hy)) return;
  const action = normalizeBrowserAction(args.action);
  const explicitLabel = extractOverlayLabel(args);
  const cursorLabel = explicitLabel
    ? truncateLabel(explicitLabel, 48)
    : formatCompactCursorLabel(action, args);
  const items = [
    {
      type: "cursor",
      x: hx,
      y: hy,
      click: BROWSER_CLICK_ACTIONS.has(action),
      button: action === "right_click" || args.button === "right" ? "right" : "left",
      label: cursorLabel,
      ttlMs: AUTO_CURSOR_TTL_MS,
    },
  ];
  // Only render a highlight box when explicit --intent/label was requested, keeping routine
  // interactions restrained and unobtrusive.
  const box = explicitLabel ? hint.box : null;
  if (box && typeof box === "object") {
    const bx = typeof box.x === "boolean" ? NaN : Number(box.x);
    const by = typeof box.y === "boolean" ? NaN : Number(box.y);
    const bw = typeof box.width === "boolean" ? NaN : Number(box.width);
    const bh = typeof box.height === "boolean" ? NaN : Number(box.height);
    if (Number.isFinite(bx) && Number.isFinite(by) && Number.isFinite(bw) && Number.isFinite(bh) && bw >= 4 && bh >= 4) {
      items.push({
        id: "ai-target-box",
        type: "box",
        x: bx,
        y: by,
        width: bw,
        height: bh,
        pulse: false,
        ttlMs: AUTO_BOX_TTL_MS,
      });
    }
  }
  try {
    applyOverlayMutation({ items }, { auto: true });
  } catch {}
}

const overlayGcTimer = setInterval(() => {
  if (overlays.size > 0) currentOverlays();
}, 500);
overlayGcTimer.unref();

const sseKeepaliveTimer = setInterval(() => {
  for (const client of [...viewerEventClients]) {
    if (client.writableEnded || client.destroyed) {
      removeViewerEventClient(client);
      continue;
    }
    try {
      client.write(": ping\n\n");
    } catch {
      removeViewerEventClient(client);
    }
  }
}, 15_000);
sseKeepaliveTimer.unref();

function markDirty() {
  unlink(SAVED_CLEAN_FILE).catch(() => {});
}

function isReadOnlyProbe(req) {
  const rawPathname = (req.url || "/").split("?")[0];
  const pathname = stripBasePath(rawPathname).pathname;
  if (req.method === "POST" && pathname === "/viewer/session/refresh") return true;
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  return (
    pathname === "/" ||
    pathname === "/health" ||
    pathname === "/status" ||
    pathname === "/live/debug" ||
    pathname === "/overlay" ||
    pathname === "/control" ||
    pathname === "/runtime/control" ||
    pathname === "/control/wait" ||
    pathname === "/viewer/state" ||
    pathname === "/viewer/events" ||
    pathname === "/viewer/preferences" ||
    pathname === "/viewer/locale" ||
    pathname === "/desktop/locale" ||
    pathname === "/runtime/mode" ||
    pathname === "/viewer/browser/state" ||
    pathname === "/viewer/live/providers" ||
    pathname === "/viewer/chat/config" ||
    pathname === "/viewer/chat/models" ||
    pathname === "/viewer/chat/history" ||
    pathname === "/chat/config" ||
    pathname === "/chat/history" ||
    isFavicon(pathname)
  );
}

function portOpen(port) {
  return new Promise((resolveOpen) => {
    const sock = createConnection({ host: "127.0.0.1", port });
    const done = (ok) => {
      sock.destroy();
      resolveOpen(ok);
    };
    sock.setTimeout(400);
    sock.once("connect", () => done(true));
    sock.once("timeout", () => done(false));
    sock.once("error", () => done(false));
  });
}

function displaySocketExists() {
  const num = DISPLAY_ID.replace(/^:/, "").split(".")[0];
  return Boolean(num) && existsSync(`/tmp/.X11-unix/X${num}`);
}

function buildSessionScriptEnv() {
  return {
    ...childEnv,
    CLOUDDIVE_RUNTIME_DIR: RUNTIME_DIR,
    CLOUDDIVE_STATE_DIR: STATE_DIR,
    CLOUDDIVE_RUN_DIR: RUN_DIR,
    CLOUDDIVE_WORKSPACE: CWD,
    CLOUDDIVE_AUTOMATION_SOCK: AUTOMATION_SOCK,
    CLOUDDIVE_CONTROL_SOCK: CONTROL_SOCK,
    CLOUDDIVE_CDP_PORT: String(CDP_PORT),
    CLOUDDIVE_NOVNC_PORT: String(NOVNC_WS_PORT),
    CLOUDDIVE_RESOLUTION: `${desktopWidth}x${desktopHeight}`,
    CLOUDDIVE_PROFILE: desktopEnv.profile || "standard",
    CLOUDDIVE_LOW_MEM: desktopEnv.lowMem ? "1" : "0",
    CLOUDDIVE_REGION: desktopEnv.region || "auto",
    CLOUDDIVE_VIEWER_LANG: viewerLangDefault,
    CLOUDDIVE_DESKTOP_SLEEP_MS: String(DESKTOP_SLEEP_MS),
    CLOUDDIVE_DISPLAY_BACKEND: desktopEnv.displayBackend || "auto",
    CLOUDDIVE_AUDIO: AUDIO_ENABLED ? "1" : "0",
    CLOUDDIVE_DROP_PRIVILEGES: desktopEnv.dropPrivilegesRequested ? "1" : "0",
    CLOUDDIVE_DESKTOP_USER: desktopEnv.desktopUserTarget || "clouddive",
    CLOUDDIVE_ALLOW_SUDO: desktopEnv.allowSudo ? "1" : "0",
    CLOUDDIVE_HIDE_DOCK: desktopEnv.hideDock ? "1" : "0",
    ...(desktopEnv.effectiveTimezone || desktopEnv.timezone ? { CLOUDDIVE_TZ: desktopEnv.effectiveTimezone || desktopEnv.timezone } : {}),
    CLOUDDIVE_LANG: desktopEnv.effectiveDesktopLang,
    CLOUDDIVE_SEARCH_ENGINE: desktopEnv.searchEngine,
    CLOUDDIVE_CHROME_TRANSLATE: childEnvExtra.DESK_CHROME_TRANSLATE,
    CLOUDDIVE_CHROME_POLICY_FILE: process.env.CLOUDDIVE_CHROME_POLICY_FILE,
    ...(desktopEnv.proxy ? { CLOUDDIVE_PROXY: desktopEnv.proxy } : {}),
    ...(desktopEnv.noProxy ? { CLOUDDIVE_NO_PROXY: desktopEnv.noProxy } : {}),
    ...(desktopEnv.startUrl ? { CLOUDDIVE_START_URL: desktopEnv.startUrl } : {}),
    ...(desktopEnv.chromeExtraArgs?.length ? { CLOUDDIVE_CHROME_EXTRA_ARGS: desktopEnv.chromeExtraArgs.join(" ") } : {}),
  };
}

let desktopRestartPromise = null;
async function restartDesktopSession({ reason = "locale-sync" } = {}) {
  if (shuttingDown) {
    throw new Error("Server is shutting down.");
  }
  if (desktopSleeping || !existsSync(SESSION_SCRIPT)) {
    return { restarted: false, reason: desktopSleeping ? "sleeping" : "no-session-script" };
  }
  if (desktopRestartPromise) {
    return desktopRestartPromise;
  }
  desktopRestartPromise = (async () => {
    browserCdpActive = false;
    const envNow = buildSessionScriptEnv();
    await execFileAsync("bash", [SESSION_SCRIPT, "stop"], {
      timeout: 30_000,
      env: envNow,
    });
    await execFileAsync("bash", [SESSION_SCRIPT, "start"], {
      timeout: 60_000,
      env: envNow,
    });
    desktopSleeping = false;
    controlHub.touchActivity();
    broadcastViewerEvent("desktop_state", { desktopSleeping: false, reason });
    return { restarted: true, reason };
  })().finally(() => {
    desktopRestartPromise = null;
  });
  return desktopRestartPromise;
}

function getActiveViewerConnections() {
  return (
    (streamHub?.stats?.().clients || 0) +
    (audioHub?.stats?.().clients || 0) +
    (x11Bridge?.activeConnections?.() || 0) +
    (liveEngine?.activeCount?.() || 0) +
    activeVncSockets +
    viewerEventClients.size
  );
}

async function ensureAudioServices() {
  if (!AUDIO_ENABLED || !existsSync(SESSION_SCRIPT)) return;
  if (desktopSleeping || desktopWakePromise || desktopSleepPromise) {
    await wakeDesktop({ reason: "audio" });
  }
  if (!ensureAudioPromise) {
    ensureAudioPromise = execFileAsync("bash", [SESSION_SCRIPT, "ensure-audio"], {
      timeout: 15_000,
      env: buildSessionScriptEnv(),
    }).finally(() => {
      ensureAudioPromise = null;
    });
  }
  await ensureAudioPromise;
}

async function sleepDesktop({ reason = "idle" } = {}) {
  if (shuttingDown) {
    return { ok: false, status: 409, error: "Server is shutting down.", desktopSleeping };
  }
  if (desktopSleeping) {
    return { ok: true, desktopSleeping: true, alreadySleeping: true, reason };
  }
  if (desktopSleepPromise) {
    return desktopSleepPromise;
  }
  if (desktopWakePromise) {
    if (reason === "idle-sleep") {
      return { ok: false, skipped: true, reason: "wake-in-progress", desktopSleeping };
    }
    await desktopWakePromise.catch(() => {});
    if (desktopSleeping) {
      return { ok: true, desktopSleeping: true, alreadySleeping: true, reason };
    }
  }
  const activeBefore = controlHub.getLastActivityAt();
  desktopSleepPromise = (async () => {
    if (reason === "idle-sleep") {
      if (
        inflight > 0 ||
        getActiveViewerConnections() > 0 ||
        controlHub.getIdleMs(inflight) < DESKTOP_SLEEP_MS
      ) {
        return { ok: false, skipped: true, reason: "activity-resumed", desktopSleeping: false };
      }
    }
    browserCdpActive = false;
    if (existsSync(SESSION_SCRIPT)) {
      await execFileAsync("bash", [SESSION_SCRIPT, "stop"], {
        timeout: 30_000,
        env: buildSessionScriptEnv(),
      });
    }
    if (reason === "idle-sleep" && controlHub.getLastActivityAt() > activeBefore) {
      // Activity arrived while stopping; mark sleeping so next demand wake restarts cleanly.
      desktopSleeping = true;
      broadcastViewerEvent("desktop_state", { desktopSleeping: true, reason });
      notifyWebhook.emit("sleep", { desktopSleeping: true, reason });
      return { ok: true, desktopSleeping: true, alreadySleeping: false, reason };
    }
    desktopSleeping = true;
    broadcastViewerEvent("desktop_state", { desktopSleeping: true, reason });
    notifyWebhook.emit("sleep", { desktopSleeping: true, reason });
    console.log(`[clouddive] desktop put to sleep (reason=${reason}, sleepThresholdMs=${DESKTOP_SLEEP_MS}).`);
    return { ok: true, desktopSleeping: true, alreadySleeping: false, reason };
  })().finally(() => {
    desktopSleepPromise = null;
  });
  return desktopSleepPromise;
}

async function wakeDesktop({ reason = "demand", forceStart = false } = {}) {
  if (shuttingDown) {
    throw new Error("Server is shutting down.");
  }
  if (desktopWakePromise) {
    return desktopWakePromise;
  }
  desktopWakePromise = (async () => {
    if (desktopSleepPromise) {
      await desktopSleepPromise.catch(() => {});
    }
    const wasSleeping = desktopSleeping;
    if (!wasSleeping && !forceStart) {
      const [daemonOk, cdpOk] = await Promise.all([automationClient.ping(800), portOpen(CDP_PORT)]);
      if (daemonOk && cdpOk && displaySocketExists()) {
        return { ok: true, desktopSleeping: false, woke: false, alreadyAwake: true, reason };
      }
    }
    if (existsSync(SESSION_SCRIPT)) {
      await execFileAsync("bash", [SESSION_SCRIPT, "start"], {
        timeout: 60_000,
        env: buildSessionScriptEnv(),
      });
    }
    desktopSleeping = false;
    controlHub.touchActivity();
    broadcastViewerEvent("desktop_state", { desktopSleeping: false, reason });
    if (wasSleeping) {
      notifyWebhook.emit("wake", { desktopSleeping: false, woke: true, reason });
      console.log(`[clouddive] desktop woken on demand (reason=${reason}).`);
    }
    return { ok: true, desktopSleeping: false, woke: wasSleeping, alreadyAwake: !wasSleeping, reason };
  })().finally(() => {
    desktopWakePromise = null;
  });
  startServicesPromise = desktopWakePromise;
  try {
    return await desktopWakePromise;
  } finally {
    if (startServicesPromise === desktopWakePromise) {
      startServicesPromise = null;
    }
  }
}

async function ensureDesktopServices() {
  if (desktopSleeping || desktopWakePromise || desktopSleepPromise) {
    await wakeDesktop({ reason: "ensure-desktop" });
    return;
  }
  const [daemonOk, cdpOk] = await Promise.all([automationClient.ping(800), portOpen(CDP_PORT)]);
  if (daemonOk && cdpOk && displaySocketExists()) return;
  if (!existsSync(SESSION_SCRIPT)) return;
  await wakeDesktop({ reason: "ensure-desktop" });
}

// The existing session script checks the persistent Chrome profile and starts
// the automation daemon too. Share its startup, but keep each caller's own gate.
let ensureChromePromise = null;
function ensureChromeReady() {
  if (!ensureChromePromise) {
    const controller = new AbortController();
    const stop = () => controller.abort();
    controlHub.on("takeover", stop);
    ensureChromePromise = execFileAsync("bash", [SESSION_SCRIPT, "ensure-chrome"], {
      timeout: 60_000,
      env: buildSessionScriptEnv(),
      signal: controller.signal,
    }).then(() => automationClient.ping(1500)).finally(() => {
      controlHub.off("takeover", stop);
      ensureChromePromise = null;
    });
  }
  return ensureChromePromise;
}

let ensureViewerChromePromise = null;
function ensureChromeReadyForViewer() {
  if (!ensureViewerChromePromise) {
    ensureViewerChromePromise = execFileAsync("bash", [SESSION_SCRIPT, "ensure-chrome"], {
      timeout: 60_000,
      env: buildSessionScriptEnv(),
    }).then(() => automationClient.ping(1500)).finally(() => {
      ensureViewerChromePromise = null;
    });
  }
  return ensureViewerChromePromise;
}

function normalizeViewerBrowserUrl(rawUrl) {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) return { ok: false, error: "Missing URL." };
  if (trimmed.length > 4096 || /[\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, error: "Invalid URL." };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Invalid URL." };
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    return { ok: false, error: "Only http:// and https:// URLs can be opened." };
  }
  return { ok: true, url: parsed.href };
}

let browserStateBroadcastTimer = null;

async function getViewerBrowserStateSnapshot() {
  const snap = await fetchCdpBrowserState({ cdpPort: CDP_PORT, timeoutMs: 1500 });
  return {
    ...snap,
    backend: detectRuntimeBackend(process.env),
  };
}

function broadcastBrowserStateSoon(delayMs = 220) {
  if (viewerEventClients.size === 0) return;
  if (browserStateBroadcastTimer) return;
  browserStateBroadcastTimer = setTimeout(async () => {
    browserStateBroadcastTimer = null;
    if (viewerEventClients.size === 0) return;
    try {
      const snap = await getViewerBrowserStateSnapshot();
      broadcastViewerEvent("browser_state", snap);
    } catch {}
  }, Math.max(50, Number(delayMs) || 220));
  browserStateBroadcastTimer.unref?.();
}

async function callBrowserExecuteRpc(params, { timeoutMs = 45_000, signal = null, actionName = "" } = {}) {
  const out = await automationClient.call("browser.execute", params, { timeoutMs, signal });
  applyBrowserRawErrorSecretGate(out, actionName || normalizeBrowserAction(params?.args?.action));
  return out;
}

function sanitizeHttpErrorMessage(rawMessage, fallback = "Browser operation failed.") {
  const text = String(rawMessage || "").trim();
  if (!text) return fallback;
  return containsSensitiveOrSecret(text, getAllRuntimeSecrets()) ? "[已隐藏]" : text;
}

function stripInternalReceiptFieldsForHttp(obj, depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 5) return obj;
  if (Array.isArray(obj)) {
    return obj.map((item) => stripInternalReceiptFieldsForHttp(item, depth + 1));
  }
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (k === "errorSensitive" || k === "_rawErrorForSecretGate" || k === "_rawErrorTruncated") continue;
    out[k] = stripInternalReceiptFieldsForHttp(v, depth + 1);
  }
  return out;
}

async function runViewerBrowserRpc(args, { timeoutMs = 45_000 } = {}) {
  markDirty();
  streamHub.notifyActivity();
  browserInflightCount += 1;
  browserCdpActive = true;
  lastBrowserActionAt = Date.now();
  try {
    if (desktopSleeping || !(await automationClient.ping(600))) {
      await ensureDesktopServices();
    }
    const actionName = normalizeBrowserAction(args?.action);
    const callViewerBrowser = () =>
      callBrowserExecuteRpc(
        { revision: null, userInitiated: true, args },
        { timeoutMs, actionName },
      );

    let out;
    try {
      out = await callViewerBrowser();
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (!CDP_DISCONNECTED.test(errMsg)) throw err;
      out = { exitCode: 1, result: { ok: false, error: sanitizeHttpErrorMessage(errMsg) } };
    }
    const inner = out?.result;
    const failed = out?.exitCode !== 0 || out?.ok === false || inner?.ok === false;
    const detail = [inner?.error, out?.error, inner?.stderr, out?.stderr].join(" ");
    if (failed && CDP_DISCONNECTED.test(detail)) {
      const ready = await ensureChromeReadyForViewer().catch(() => false);
      if (ready) {
        out = await callViewerBrowser();
      }
    }
    return out;
  } finally {
    browserInflightCount = Math.max(0, browserInflightCount - 1);
    lastBrowserActionAt = Date.now();
    if (controlHub.isUserControl() && browserInflightCount === 0) {
      scheduleBrowserDetach("takeover");
    }
  }
}

async function dispatchViewerBrowserOpen({ url: rawUrl, newTab = true } = {}) {
  const checked = normalizeViewerBrowserUrl(rawUrl);
  if (!checked.ok) {
    return { status: 400, body: { ok: false, error: checked.error } };
  }
  if (controlHub.getLifecycle().phase !== "running") {
    return { status: 503, body: { ok: false, error: "Cloud desktop is not running." } };
  }
  const action = newTab === false ? "open" : "new_tab";
  const args = { action, url: checked.url, include_context: false };
  try {
    const out = await runViewerBrowserRpc(args, { timeoutMs: 45_000 });
    const finalInner = out?.result && typeof out.result === "object" ? out.result : {};
    if (out?.exitCode !== 0 || out?.ok === false || finalInner.ok === false) {
      return {
        status: 502,
        body: {
          ok: false,
          error: sanitizeHttpErrorMessage(finalInner.error || out?.error, "Failed to open URL in cloud Chrome."),
        },
      };
    }
    broadcastBrowserStateSoon(180);
    return {
      status: 200,
      body: {
        ok: true,
        action,
        url: finalInner.url || checked.url,
        title: String(finalInner.title || ""),
      },
    };
  } catch (err) {
    return {
      status: 502,
      body: {
        ok: false,
        error: sanitizeHttpErrorMessage(err instanceof Error ? err.message : String(err), "Failed to open URL in cloud Chrome."),
      },
    };
  }
}

async function dispatchViewerBrowserNav(rawBody) {
  const parsed = parseViewerBrowserNavRequest(rawBody);
  if (!parsed.ok) {
    return { status: 400, body: { ok: false, error: parsed.error } };
  }
  if (controlHub.getLifecycle().phase !== "running") {
    return { status: 503, body: { ok: false, error: "Cloud desktop is not running." } };
  }

  try {
    // Fast CDP activation when switching tabs by targetId (zero Playwright attach overhead;
    // also notifies Playwright best-effort if daemon is reachable so Agent stays on the same tab).
    if (parsed.action === "switch_tab" && parsed.targetId) {
      const before = await getViewerBrowserStateSnapshot();
      const targetTab = (before.tabs || []).find((tab) => tab.id === parsed.targetId);
      const activated = await activateCdpTab({ cdpPort: CDP_PORT, targetId: parsed.targetId });
      if (activated) {
        markDirty();
        streamHub.notifyActivity();
        if (targetTab?.url && (await automationClient.ping(300).catch(() => false))) {
          await runViewerBrowserRpc(
            { action: "switch_tab", url: targetTab.url, include_context: false },
            { timeoutMs: 8_000 },
          ).catch(() => {});
        }
        const state = await getViewerBrowserStateSnapshot();
        broadcastViewerEvent("browser_state", state);
        return {
          status: 200,
          body: {
            ok: true,
            action: "switch_tab",
            url: state.url || targetTab?.url || "",
            title: state.title || targetTab?.title || "",
            browserState: state,
          },
        };
      }
    }

    if (parsed.action === "close_tab" && parsed.targetId) {
      const before = await getViewerBrowserStateSnapshot();
      if ((before.tabs || []).length > 1) {
        const closed = await closeCdpTab({ cdpPort: CDP_PORT, targetId: parsed.targetId });
        if (closed) {
          markDirty();
          streamHub.notifyActivity();
          const state = await getViewerBrowserStateSnapshot();
          broadcastViewerEvent("browser_state", state);
          return {
            status: 200,
            body: {
              ok: true,
              action: "close_tab",
              url: state.url || "",
              title: state.title || "",
              browserState: state,
            },
          };
        }
      }
    }

    const args = { action: parsed.action, include_context: false };
    if (parsed.url) args.url = parsed.url;
    if (parsed.index !== null && parsed.index !== undefined) args.index = parsed.index;
    const out = await runViewerBrowserRpc(args, { timeoutMs: 45_000 });
    const finalInner = out?.result && typeof out.result === "object" ? out.result : {};
    if (out?.exitCode !== 0 || out?.ok === false || finalInner.ok === false) {
      return {
        status: 502,
        body: {
          ok: false,
          error: sanitizeHttpErrorMessage(finalInner.error || out?.error, `Browser ${parsed.action} failed.`),
        },
      };
    }
    const state = await getViewerBrowserStateSnapshot();
    if (viewerEventClients.size > 0) {
      broadcastViewerEvent("browser_state", state);
    }
    return {
      status: 200,
      body: {
        ok: true,
        action: parsed.action,
        url: finalInner.url || state.url || parsed.url || "",
        title: String(finalInner.title || state.title || ""),
        browserState: state,
      },
    };
  } catch (err) {
    return {
      status: 502,
      body: {
        ok: false,
        error: sanitizeHttpErrorMessage(err instanceof Error ? err.message : String(err), "Browser navigation failed."),
      },
    };
  }
}

const CDP_DISCONNECTED = /ECONNREFUSED|connect[_ ]?over[_ ]?cdp|127\.0\.0\.1:9222|target page, context or browser has been closed|target closed|browser has been closed|chrome (?:is )?not running/i;
// Actions that mutate state or perform explicit/implicit clicks (e.g. type/upload focus clicks)
// MUST NEVER be replayed whole-step after a CDP disconnect with uncertain outcome.
const NON_REPLAYABLE_BROWSER_ACTIONS = new Set([
  "click",
  "type",
  "fill",
  "upload",
  "press",
  "select",
  "dialog",
  "fetch",
  "evaluate",
]);

const PURE_READONLY_PROBE_ACTIONS = new Set(["url", "title", "tabs"]);

function isPureReadOnlyBrowserProbe(action, args) {
  if (!args || typeof args !== "object") return false;
  // Strict boolean semantics matching Python browser_engine.py (`is True`):
  // non-boolean strings like "true"/"false" are strictly treated as false on both sides.
  return (
    PURE_READONLY_PROBE_ACTIONS.has(action) &&
    (args.foreground_probe === true || args.observe_current === true)
  );
}

function isPureReadOnlyProbeBatch(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return false;
  return steps.every((st) => st && typeof st === "object" && isPureReadOnlyBrowserProbe(st.action, st.args));
}

function getAllRuntimeSecrets() {
  const out = new Set();
  if (currentApiToken && currentApiToken.length >= 4) out.add(currentApiToken);
  for (const prevTok of knownRotatedSecrets) {
    if (prevTok && prevTok.length >= 4) out.add(prevTok);
  }
  try {
    if (typeof chatSecrets?.getSecretValues === "function") {
      for (const s of chatSecrets.getSecretValues() || []) {
        if (typeof s === "string" && s.length >= 4) out.add(s);
      }
    }
  } catch {}
  try {
    if (typeof liveConfigManager?.getSecretValues === "function") {
      for (const s of liveConfigManager.getSecretValues() || []) {
        if (typeof s === "string" && s.length >= 4) out.add(s);
      }
    }
  } catch {}
  try {
    if (typeof notifyWebhook?.getSecretValues === "function") {
      for (const s of notifyWebhook.getSecretValues() || []) {
        if (typeof s === "string" && s.length >= 4) out.add(s);
      }
    }
  } catch {}
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string" && v.length >= 6 && isSecretEnvKey(k) && /key|token|secret|password|credential|cookie/i.test(k)) {
      out.add(v);
    }
  }
  return [...out];
}

// Immediately evaluate raw UDS error text against known runtime secrets + sensitive keywords,
// then delete the private UDS-only fields so raw secrets never leave server.mjs.
function applyBrowserRawErrorSecretGate(out, actionName) {
  if (!out || typeof out !== "object") return out;
  const rawGateText = typeof out._rawErrorForSecretGate === "string" ? out._rawErrorForSecretGate : "";
  const rawTruncated = out._rawErrorTruncated === true;
  if ("_rawErrorForSecretGate" in out) delete out._rawErrorForSecretGate;
  if ("_rawErrorTruncated" in out) delete out._rawErrorTruncated;

  const inner = out.result && typeof out.result === "object" ? out.result : null;
  if (!inner || inner.ok !== false || inner.handoff) return out;

  const secrets = getAllRuntimeSecrets();
  const hitSensitive =
    Boolean(inner.errorSensitive) ||
    rawTruncated ||
    (rawGateText && containsSensitiveOrSecret(rawGateText, secrets)) ||
    containsSensitiveOrSecret(inner.error || "", secrets) ||
    containsSensitiveOrSecret(inner.stderr || "", secrets);

  if (hitSensitive) {
    inner.errorSensitive = true;
    delete inner.timeoutMs;
    delete inner.modalKind;
    delete inner.modalCloseable;
    inner.error = "[已隐藏]";
    if (typeof inner.stderr === "string" && containsSensitiveOrSecret(inner.stderr, secrets)) {
      inner.stderr = "[已隐藏]";
    }
  } else if (actionName === "evaluate") {
    delete inner.timeoutMs;
  }
  return out;
}

// A batch is executed as individual RPCs. Never replay completed steps or uncertain-outcome mutating actions.
async function executeBrowserStep(args, revision, signal, deadline = Date.now() + 120_000) {
  const gate = () => controlHub.checkAgentAccess(revision, { requireRevision: true });
  const normalizedAction = normalizeBrowserAction(args?.action);
  const isForegroundProbe = isPureReadOnlyBrowserProbe(normalizedAction, args);
  const isProtectedOpen =
    normalizedAction === "open" &&
    (args?.requireSafeNavigation === true ||
      (typeof args?.expectedTabId === "string" && args.expectedTabId.trim().length > 0));
  const call = async () => {
    const access = gate();
    if (!access.allowed) return access;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("Browser action timed out.");
    const out = await callBrowserExecuteRpc(
      { revision, args },
      { timeoutMs: Math.min(remaining, 120_000), signal, actionName: normalizedAction },
    );
    if (out?.result?.handoff || out?.result?.exitCode === 125) {
      return { ...out, handoff: true, exitCode: 125 };
    }
    return out;
  };

  let out;
  try {
    out = await call();
  } catch (err) {
    if (!CDP_DISCONNECTED.test(err.message) || err.name === "AbortError") throw err;
    out = { exitCode: 1, result: { ok: false, error: err.message } };
  }
  const inner = out?.result;
  if (out?.handoff || out?.exitCode === 125) return out;
  const failed = out?.exitCode !== 0 || out?.ok === false || inner?.ok === false;
  const detail = [inner?.error, out?.error, inner?.stderr, out?.stderr].join(" ");
  if (
    !failed ||
    isForegroundProbe ||
    isProtectedOpen ||
    NON_REPLAYABLE_BROWSER_ACTIONS.has(normalizedAction) ||
    !CDP_DISCONNECTED.test(detail) ||
    signal?.aborted ||
    Date.now() >= deadline
  ) {
    return out;
  }
  const access = gate();
  if (!access.allowed) return access;
  // Do not expose session script stderr (which can include private desktop settings).
  const ready = await ensureChromeReady().catch(() => false);
  if (!ready || signal?.aborted) {
    const after = gate();
    return after.allowed ? out : after;
  }
  const retry = await call();
  if (retry?.exitCode === 0 && retry?.ok !== false && retry?.result?.ok !== false && !retry?.handoff) {
    console.log("[clouddive-browser] Managed Chrome automatically recovered. Retry succeeded.");
  }
  return retry;
}

async function runPackagesCmd(subArgs, timeoutMs = 360_000) {
  const pkgEnv = {
    ...childEnv,
    CLOUDDIVE_WORKSPACE: CWD,
    CLOUDDIVE_STATE_DIR: STATE_DIR,
  };
  try {
    const { stdout } = await execFileAsync("python3", [PACKAGES_SCRIPT, ...subArgs], {
      timeout: timeoutMs,
      env: pkgEnv,
      maxBuffer: 4 * 1024 * 1024,
    });
    return JSON.parse(stdout.trim().split("\n").pop() || "{}");
  } catch (err) {
    const out = err?.stdout?.trim()?.split("\n")?.pop();
    if (out) {
      try {
        return JSON.parse(out);
      } catch {}
    }
    return { ok: false, error: (err?.stderr || err?.message || String(err)).slice(0, 500) };
  }
}

async function runSave({ reason = "api", force = false, restartChrome = false, willShutdown = false } = {}) {
  if (detectRuntimeBackend(process.env) === "docker") {
    return {
      ok: true,
      skipped: true,
      backend: "docker",
      localVolume: true,
      reason: "docker-local-volume",
      message: "Standalone Docker mode persists /workspace directly on the local volume; no remote archive upload needed.",
    };
  }
  if (EPHEMERAL) {
    if (willShutdown) {
      controlHub.setLifecycle("shutting_down", {
        reason: String(reason),
        willShutdown: true,
        archive: null,
        message: "Ephemeral cloud desktop shutting down (archive skipped)...",
      });
      if (viewerEventClients.size > 0) {
        await new Promise((r) => setTimeout(r, 40));
      }
    }
    return { ok: true, skipped: true, reason: "ephemeral", ephemeral: true };
  }
  if (savePromise) return savePromise;
  const isShutdown = Boolean(willShutdown);
  savePromise = (async () => {
    controlHub.setLifecycle("saving", {
      reason: String(reason),
      willShutdown: isShutdown,
      message: isShutdown
        ? "Saving encrypted snapshot before shutdown..."
        : "Saving encrypted snapshot...",
      archive: null,
    });
    if (viewerEventClients.size > 0) {
      await new Promise((r) => setTimeout(r, 40));
    }

    const args = [STATE_SCRIPT, "save", "--reason", String(reason)];
    if (force) args.push("--force");
    if (restartChrome) args.push("--restart-chrome");
    let result;
    try {
      const { stdout } = await execFileAsync("python3", args, {
        timeout: 360_000,
        env: {
          ...process.env,
          CLOUDDIVE_RUN_DIR: RUN_DIR,
          CLOUDDIVE_AUTOMATION_SOCK: AUTOMATION_SOCK,
          CLOUDDIVE_CONTROL_SOCK: CONTROL_SOCK,
        },
        maxBuffer: 4 * 1024 * 1024,
      });
      result = JSON.parse(stdout.trim().split("\n").pop() || "{}");
    } catch (err) {
      const out = err?.stdout?.trim()?.split("\n")?.pop();
      if (out) {
        try {
          result = JSON.parse(out);
        } catch {}
      }
      if (!result) {
        result = { ok: false, error: (err?.stderr || err?.message || String(err)).slice(0, 500) };
      }
    }

    if (isShutdown && result.ok) {
      controlHub.setLifecycle("shutting_down", {
        reason: String(reason),
        willShutdown: true,
        archive: result.archive || null,
        message: "Cloud desktop state saved; shutting down...",
      });
      if (viewerEventClients.size > 0) {
        await new Promise((r) => setTimeout(r, 40));
      }
    } else {
      controlHub.setLifecycle("running", {
        reason: String(reason),
        willShutdown: false,
        archive: result.archive || null,
        message: null,
      });
    }
    return result;
  })().finally(() => {
    savePromise = null;
  });
  return savePromise;
}

function detectRuntimeBackend(env = process.env) {
  const explicit = String(env.CLOUDDIVE_BACKEND || "").trim().toLowerCase();
  if (explicit === "docker") return "docker";
  if (["github", "gh", "codespaces", "codespace"].includes(explicit)) return "github";
  if (explicit === "cnb") return "cnb";
  if (String(env.CODESPACES || "").trim().toLowerCase() === "true") return "github";
  if (env.CODESPACE_NAME && !env.CNB_BUILD_ID) return "github";
  if (env.GITHUB_REPOSITORY && !env.CNB_REPO_SLUG) return "github";
  return "cnb";
}

function resolvePublicBaseUrl(env = process.env) {
  const proxyTemplate = env.CNB_VSCODE_PROXY_URI || "";
  if (proxyTemplate) return proxyTemplate.replace("{{port}}", String(PORT));
  if (detectRuntimeBackend(env) === "github" && env.CODESPACE_NAME) {
    const domain = (env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN || "app.github.dev").trim();
    return `https://${String(env.CODESPACE_NAME).trim()}-${PORT}.${domain}`;
  }
  return "";
}

async function apiRequest(method, url, token, { body = undefined, extraHeaders = {} } = {}) {
  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/json",
    ...extraHeaders,
  };
  let payload;
  if (body !== undefined) {
    payload = JSON.stringify(body);
    headers["content-type"] = "application/json";
  }
  const resp = await fetch(url, {
    method,
    headers,
    body: payload,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await resp.text().catch(() => "");
  return { status: resp.status, ok: resp.ok, body: text.slice(0, 400) };
}

async function stopCurrentWorkspace() {
  const backend = detectRuntimeBackend(process.env);
  if (backend === "github") {
    const apiBase = (
      process.env.CLOUDDIVE_GITHUB_API_ENDPOINT ||
      process.env.GITHUB_API_URL ||
      "https://api.github.com"
    ).replace(/\/+$/, "");
    const codespaceName = (process.env.CODESPACE_NAME || "").trim();
    const token = (
      process.env.CLOUDDIVE_GH_TOKEN ||
      process.env.GITHUB_TOKEN ||
      process.env.GH_TOKEN ||
      ""
    ).trim();
    if (!token || !codespaceName) {
      return { ok: false, backend: "github", error: "Missing GITHUB_TOKEN or CODESPACE_NAME for GitHub Codespaces self-shutdown." };
    }
    const ghHeaders = {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "clouddive-server/1.0",
    };
    const encoded = encodeURIComponent(codespaceName);
    const attempts = [];

    // Primary: destroy the Codespace directly so stopped disk images do not consume the 15GB/mo free quota.
    const delEndpoint = `/user/codespaces/${encoded}`;
    try {
      const res = await apiRequest("DELETE", `${apiBase}${delEndpoint}`, token, { extraHeaders: ghHeaders });
      attempts.push({ method: "DELETE", endpoint: delEndpoint, status: res.status, ok: res.ok });
      if (res.ok) return { ok: true, backend: "github", method: "codespaces/delete", attempts };
    } catch (err) {
      attempts.push({ method: "DELETE", endpoint: delEndpoint, error: err instanceof Error ? err.message : String(err) });
    }

    // Fallback: stop the Codespace if the token lacks delete permission (e.g. default GITHUB_TOKEN).
    const stopEndpoint = `/user/codespaces/${encoded}/stop`;
    try {
      const res = await apiRequest("POST", `${apiBase}${stopEndpoint}`, token, { extraHeaders: ghHeaders });
      attempts.push({ method: "POST", endpoint: stopEndpoint, status: res.status, ok: res.ok });
      if (res.ok) return { ok: true, backend: "github", method: "codespaces/stop", attempts };
    } catch (err) {
      attempts.push({ method: "POST", endpoint: stopEndpoint, error: err instanceof Error ? err.message : String(err) });
    }

    return { ok: false, backend: "github", error: "All GitHub Codespaces self-shutdown attempts failed.", attempts };
  }

  const apiBase = (process.env.CNB_API_ENDPOINT || "https://api.cnb.cool").replace(/\/+$/, "");
  const repo = (process.env.CLOUDDIVE_REPO || process.env.CNB_REPO_SLUG || "").replace(/^\/+|\/+$/g, "");
  const sn = (process.env.CNB_BUILD_ID || "").trim();
  const pipelineId = (process.env.CNB_PIPELINE_ID || "").trim();
  const token = (process.env.CLOUDDIVE_CNB_TOKEN || process.env.CNB_TOKEN || "").trim();

  if (!token || !sn) {
    return { ok: false, backend: "cnb", error: "Missing CNB_TOKEN or CNB_BUILD_ID for self-shutdown." };
  }

  const attempts = [];
  if (repo) {
    const endpoint = `/${repo}/-/build/stop/${encodeURIComponent(sn)}`;
    try {
      const res = await apiRequest("POST", `${apiBase}${endpoint}`, token);
      attempts.push({ endpoint, status: res.status, ok: res.ok });
      if (res.ok) return { ok: true, backend: "cnb", method: "build/stop", attempts };
    } catch (err) {
      attempts.push({ endpoint, error: err instanceof Error ? err.message : String(err) });
    }
  }

  try {
    const payload = pipelineId ? { sn, pipelineId } : { sn };
    const res = await apiRequest("POST", `${apiBase}/workspace/stop`, token, { body: payload });
    attempts.push({ endpoint: "/workspace/stop", status: res.status, ok: res.ok });
    if (res.ok) return { ok: true, backend: "cnb", method: "workspace/stop", attempts };
  } catch (err) {
    attempts.push({ endpoint: "/workspace/stop", error: err instanceof Error ? err.message : String(err) });
  }

  return { ok: false, backend: "cnb", error: "All CNB workspace stop API attempts failed.", attempts };
}

function getSelfShutdownCapabilities(env = process.env) {
  const backend = detectRuntimeBackend(env);
  const restoreFailed = existsSync(RESTORE_FAILED_FILE);
  if (backend === "docker") {
    return {
      supported: false,
      backend: "docker",
      ephemeral: EPHEMERAL,
      restoreFailed,
    };
  }
  if (backend === "github") {
    const codespaceName = (env.CODESPACE_NAME || "").trim();
    const token = (env.CLOUDDIVE_GH_TOKEN || env.GITHUB_TOKEN || env.GH_TOKEN || "").trim();
    return {
      supported: Boolean(token && codespaceName),
      backend: "github",
      ephemeral: EPHEMERAL,
      restoreFailed,
    };
  }
  const sn = (env.CNB_BUILD_ID || "").trim();
  const token = (env.CLOUDDIVE_CNB_TOKEN || env.CNB_TOKEN || "").trim();
  return {
    supported: Boolean(token && sn),
    backend: "cnb",
    ephemeral: EPHEMERAL,
    restoreFailed,
  };
}

function isJsonContentType(req) {
  const ct = String(req.headers["content-type"] || "").toLowerCase();
  return ct === "application/json" || ct.startsWith("application/json;");
}

let manualShutdownPromise = null;

async function runSelfShutdown({ reason = "manual-shutdown", skipSave = false, forceSave = false } = {}) {
  if (manualShutdownPromise) return manualShutdownPromise;
  const caps = getSelfShutdownCapabilities(process.env);
  if (!caps.supported) {
    const errMsg =
      caps.backend === "docker"
        ? "Standalone Docker container cannot self-terminate. Use `POST /desktop/sleep` to sleep the desktop, or run `docker/deploy.sh down` on the host to stop the container."
        : caps.backend === "github"
          ? "Current environment lacks GitHub Codespaces self-shutdown credentials (GITHUB_TOKEN / CODESPACE_NAME). Stop the container from your host or CLI instead."
          : "Current environment lacks CNB workspace self-shutdown credentials (CNB_TOKEN / CNB_BUILD_ID). Stop the container from your host or CLI instead.";
    return {
      ok: false,
      status: 501,
      code: "SELF_SHUTDOWN_UNSUPPORTED",
      backend: caps.backend,
      error: errMsg,
    };
  }
  if (shuttingDown) {
    return {
      ok: true,
      status: 200,
      shuttingDown: true,
      alreadyShuttingDown: true,
      backend: caps.backend,
    };
  }

  manualShutdownPromise = (async () => {
    let saveResult = null;
    let archiveSkipped = false;
    if (skipSave) {
      archiveSkipped = true;
      saveResult = { ok: true, skipped: true, reason: "skip_save" };
    } else if (EPHEMERAL) {
      archiveSkipped = true;
      saveResult = await runSave({ reason, force: false, restartChrome: false, willShutdown: true });
    } else if (existsSync(RESTORE_FAILED_FILE) && !forceSave) {
      archiveSkipped = true;
      console.warn(
        `[clouddive] manual shutdown (${reason}): restore-failed marker present, skipping upload to protect remote archives.`,
      );
      saveResult = { ok: true, skipped: true, reason: "restore_failed_protected", restoreFailed: true };
    } else {
      saveResult = await runSave({ reason, force: Boolean(forceSave), restartChrome: false, willShutdown: true });
      if (!saveResult?.ok) {
        return {
          ok: false,
          status: 409,
          stage: "save",
          code: "SAVE_FAILED",
          error: saveResult?.error || "Encrypted archive save failed; shutdown aborted to protect data.",
          save: saveResult,
        };
      }
      archiveSkipped = Boolean(saveResult.skipped);
    }

    shuttingDown = true;
    idleShutdownState = "stopping";
    const archiveName = saveResult?.archive || null;
    controlHub.setLifecycle("shutting_down", {
      reason: String(reason),
      willShutdown: true,
      archive: archiveName,
      archiveSkipped,
      message: archiveSkipped
        ? "Cloud desktop shutting down (archive skipped)..."
        : "Cloud desktop state saved; shutting down...",
    });
    if (viewerEventClients.size > 0) {
      await new Promise((r) => setTimeout(r, 60));
    }

    const stopRes = await stopCurrentWorkspace();
    console.log(`[clouddive] manual self-stop result (reason=${reason}): ${JSON.stringify(stopRes)}`);
    if (!stopRes.ok) {
      shuttingDown = false;
      idleShutdownState = "stop-failed";
      controlHub.setLifecycle("running", {
        reason: String(reason),
        willShutdown: false,
        archive: archiveName,
        message: null,
      });
      return {
        ok: false,
        status: 502,
        stage: "stop",
        code: "WORKSPACE_STOP_FAILED",
        error: stopRes.error || "Workspace stop API call failed.",
        save: saveResult,
        stop: stopRes,
      };
    }

    return {
      ok: true,
      status: 200,
      shuttingDown: true,
      backend: stopRes.backend || caps.backend,
      method: stopRes.method || null,
      archiveSkipped,
      save: saveResult,
      stop: stopRes,
    };
  })().finally(() => {
    manualShutdownPromise = null;
  });

  return manualShutdownPromise;
}

async function checkIdleDesktopSleep() {
  if (
    DESKTOP_SLEEP_MS <= 0 ||
    desktopSleeping ||
    desktopSleepPromise ||
    desktopWakePromise ||
    shuttingDown ||
    manualShutdownPromise ||
    savePromise ||
    inflight > 0 ||
    getActiveViewerConnections() > 0
  ) {
    return;
  }
  if (!existsSync(READY_FILE)) return;
  const idleMs = controlHub.getIdleMs(inflight);
  if (idleMs < DESKTOP_SLEEP_MS) return;
  try {
    await sleepDesktop({ reason: "idle-sleep" });
  } catch (err) {
    console.error("[clouddive] idle desktop sleep error:", err instanceof Error ? err.message : String(err));
  }
}

async function checkIdleShutdown() {
  if (IDLE_TIMEOUT_MS <= 0 || idleCheckRunning || shuttingDown || manualShutdownPromise || savePromise || inflight > 0) return;
  if (!existsSync(READY_FILE)) return;
  const idleMs = controlHub.getIdleMs(inflight);
  if (idleMs < IDLE_TIMEOUT_MS) return;

  idleCheckRunning = true;
  const activeBefore = controlHub.getLastActivityAt();
  idleShutdownState = "saving";
  console.log(
    `[clouddive] idle timeout reached (idleMs=${idleMs}, thresholdMs=${IDLE_TIMEOUT_MS}); starting auto-save & self-shutdown...`,
  );
  try {
    if (EPHEMERAL) {
      console.log("[clouddive] idle shutdown: ephemeral mode enabled, skipping archive upload.");
    } else if (existsSync(RESTORE_FAILED_FILE)) {
      console.warn("[clouddive] idle shutdown: restore-failed marker present, skipping upload to protect remote archives.");
    } else if (existsSync(SAVED_CLEAN_FILE)) {
      console.log("[clouddive] idle shutdown: state already clean, skipping redundant upload.");
    } else {
      const saveRes = await runSave({ reason: "idle-timeout", force: false, restartChrome: false, willShutdown: true });
      if (!saveRes.ok) {
        lastIdleError = saveRes.error || "unknown save error";
        idleShutdownState = "save-failed-retrying";
        console.error(`[clouddive] idle auto-save failed (${lastIdleError}); deferring self-shutdown to protect data.`);
        return;
      }
      console.log(`[clouddive] idle auto-save succeeded: archive=${saveRes.archive || "skipped"} bytes=${saveRes.bytes || 0}`);
    }

    if (inflight > 0 || controlHub.getLastActivityAt() > activeBefore) {
      idleShutdownState = "armed";
      if (controlHub.getLifecycle().phase !== "running") {
        controlHub.setLifecycle("running", { reason: "idle-timeout", willShutdown: false, message: null, archive: null });
      }
      console.log("[clouddive] activity resumed during idle save; cancelling self-shutdown.");
      return;
    }

    idleShutdownState = "stopping";
    shuttingDown = true;
    if (controlHub.getLifecycle().phase !== "shutting_down") {
      controlHub.setLifecycle("shutting_down", {
        reason: "idle-timeout",
        willShutdown: true,
        message: "Idle timeout reached; shutting down...",
      });
      if (viewerEventClients.size > 0) {
        await new Promise((r) => setTimeout(r, 40));
      }
    }
    const stopRes = await stopCurrentWorkspace();
    console.log(`[clouddive] idle self-stop result: ${JSON.stringify(stopRes)}`);
    if (!stopRes.ok) {
      lastIdleError = stopRes.error || "workspace stop failed";
      shuttingDown = false;
      idleShutdownState = "stop-failed-retrying";
      controlHub.setLifecycle("running", { reason: "idle-timeout", willShutdown: false, message: null, archive: null });
    }
  } catch (err) {
    lastIdleError = err instanceof Error ? err.message : String(err);
    console.error("[clouddive] idle shutdown error:", lastIdleError);
    shuttingDown = false;
    idleShutdownState = "error-retrying";
  } finally {
    idleCheckRunning = false;
  }
}

let latestClipboardImage = null;

const clipboardWatcher = createClipboardWatcher({
  intervalMs: CLIPBOARD_WATCH_MS,
  readClipboard: () =>
    readX11Clipboard({
      env: childEnv,
      display: DISPLAY_ID,
      maxBytes: CLIPBOARD_MAX_BYTES,
      timeoutMs: CLIPBOARD_TIMEOUT_MS,
      xclipBin: process.env.CLOUDDIVE_XCLIP_BIN || "xclip",
      xselBin: process.env.CLOUDDIVE_XSEL_BIN || "xsel",
      privilegeDrop,
    }),
  readTargets: () =>
    readX11ClipboardTargets({
      env: childEnv,
      display: DISPLAY_ID,
      timeoutMs: CLIPBOARD_TIMEOUT_MS,
      xclipBin: process.env.CLOUDDIVE_XCLIP_BIN || "xclip",
      privilegeDrop,
    }),
  readTimestamp: () =>
    readX11ClipboardTimestamp({
      env: childEnv,
      display: DISPLAY_ID,
      timeoutMs: CLIPBOARD_TIMEOUT_MS,
      xclipBin: process.env.CLOUDDIVE_XCLIP_BIN || "xclip",
      privilegeDrop,
    }),
  readImage: (preferredMime) =>
    readX11ClipboardImage({
      env: childEnv,
      display: DISPLAY_ID,
      maxBytes: CLIPBOARD_IMAGE_MAX_BYTES,
      timeoutMs: Math.max(CLIPBOARD_TIMEOUT_MS, 5_000),
      xclipBin: process.env.CLOUDDIVE_XCLIP_BIN || "xclip",
      privilegeDrop,
      preferredMime,
    }),
  onChange: (payload) => {
    if (payload?.kind === "image" && payload.buffer) {
      latestClipboardImage = {
        buffer: payload.buffer,
        mime: payload.mime,
        bytes: payload.bytes,
        hash: payload.hash,
        updatedAt: payload.updatedAt || Date.now(),
      };
      broadcastViewerEvent("clipboard", {
        kind: "image",
        mime: payload.mime,
        bytes: payload.bytes,
        hash: payload.hash,
        updatedAt: latestClipboardImage.updatedAt,
      });
      return;
    }
    latestClipboardImage = null;
    broadcastViewerEvent("clipboard", payload);
  },
});

// Pure Node.js X11 input bridge (drives WSS /viewer/input and direct /desktop input actions)
const x11Bridge = createX11InputBridge({
  display: DISPLAY_ID,
  env: childEnv,
  width: desktopWidth,
  height: desktopHeight,
  privilegeDrop,
  controlHub,
  humanPacing: HUMAN_PACING,
  onClipboardWrite: (text) => clipboardWatcher.noteWritten(text),
  ensureDisplayReady: async () => {
    await ensureDesktopServices();
  },
});

const streamHub = createStreamHub({
  display: DISPLAY_ID,
  width: desktopWidth,
  height: desktopHeight,
  cpuCount: RUNTIME_CPU_COUNT,
  lowMem: desktopEnv.lowMem,
  profile: desktopEnv.profile,
  machineTier: MACHINE_TIER,
  maxBitrateKbps: MAX_BITRATE_KBPS,
  fpsMode: DEFAULT_FPS_MODE,
  defaultQuality: DEFAULT_QUALITY,
  resolutionSwitchable: () => isResolutionSwitchable(),
  availableResolutions: PRESET_RESOLUTIONS,
  childEnv,
  privilegeDrop,
  ensureDisplayReady: async () => {
    await ensureDesktopServices();
  },
});

const STRICT_GUI_ALLOWED_BROWSER_ACTIONS = new Set([
  "snapshot",
  "read",
  "url",
  "title",
  "tabs",
  "screenshot",
]);

const HUMAN_PACED_BROWSER_ACTIONS = new Set([
  "click",
  "double_click",
  "right_click",
  "fill",
  "type",
  "press",
  "scroll",
  "hover",
  "select",
  "open",
  "new_tab",
  "back",
  "forward",
  "reload",
]);

const HUMAN_PACED_DESKTOP_ACTIONS = new Set([
  "click",
  "double_click",
  "right_click",
  "drag",
  "scroll",
  "type",
  "key",
  "hotkey",
]);

function buildAgentPolicyBlocked(actionOrRoute, message) {
  return {
    allowed: false,
    status: 403,
    body: {
      ok: false,
      exitCode: 1,
      code: "AGENT_POLICY_BLOCKED",
      agentPolicy: AGENT_POLICY,
      blockedAction: actionOrRoute,
      error: message,
    },
  };
}

function evaluateAgentPolicyWebSearch() {
  if (AGENT_POLICY === "visual-browser" || AGENT_POLICY === "strict-gui") {
    return buildAgentPolicyBlocked(
      "/web-search",
      `Blocked by CLOUDDIVE_AGENT_POLICY=${AGENT_POLICY}: bypassing the visible browser via /web-search is disabled to prevent risk/anti-bot detection and invisible actions. Use the visible foreground Chrome tab or real X11 mouse/keyboard via POST /desktop instead.`,
    );
  }
  return { allowed: true };
}

function evaluateAgentPolicyBrowser(normalizedAction, cleanArgs = {}) {
  if (AGENT_POLICY === "standard") return { allowed: true };

  if (AGENT_POLICY === "visual-browser") {
    if (normalizedAction === "fetch") {
      return buildAgentPolicyBlocked(
        "fetch",
        "Blocked by CLOUDDIVE_AGENT_POLICY=visual-browser: bypassing the visible page via browser(action='fetch') is disabled. Use visible foreground Chrome interactions or POST /desktop keyboard/mouse actions instead.",
      );
    }
    if (normalizedAction === "batch" && Array.isArray(cleanArgs?.steps)) {
      for (let i = 0; i < cleanArgs.steps.length; i += 1) {
        const stAct = normalizeBrowserAction(cleanArgs.steps[i]?.action);
        if (stAct === "fetch") {
          return buildAgentPolicyBlocked(
            "batch:fetch",
            `Blocked by CLOUDDIVE_AGENT_POLICY=visual-browser: batch step #${i + 1} uses browser(action='fetch'), which is disabled to keep actions on the visible foreground page. Use visible Chrome interactions or POST /desktop instead.`,
          );
        }
      }
    }
    return { allowed: true };
  }

  // strict-gui: allow only read-only observation on /browser; block batch, fetch, and all CDP DOM/nav mutations
  if (!STRICT_GUI_ALLOWED_BROWSER_ACTIONS.has(normalizedAction)) {
    return buildAgentPolicyBlocked(
      normalizedAction || "unknown",
      `Blocked by CLOUDDIVE_AGENT_POLICY=strict-gui: browser action '${normalizedAction || "unknown"}' is disabled in strict-gui mode. Only read-only observation (snapshot/read/url/title/tabs/screenshot) is permitted on /browser; use POST /desktop for real X11 keyboard/mouse input, or switch CLOUDDIVE_AGENT_POLICY=visual-browser.`,
    );
  }
  return { allowed: true };
}

async function maybeHumanPace(kind, action, { signal = null } = {}) {
  if (!HUMAN_PACING || signal?.aborted) return 0;
  const shouldPace =
    kind === "browser"
      ? HUMAN_PACED_BROWSER_ACTIONS.has(action)
      : kind === "desktop"
        ? HUMAN_PACED_DESKTOP_ACTIONS.has(action)
        : false;
  if (!shouldPace) return 0;
  const { minMs, maxMs } = HUMAN_PACING_RANGE;
  if (maxMs <= 0) return 0;
  const span = Math.max(0, maxMs - minMs);
  const delayMs = minMs + (span > 0 ? Math.floor(Math.random() * (span + 1)) : 0);
  if (delayMs <= 0) return 0;
  await new Promise((resolveWait) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", done);
      resolveWait();
    };
    const timer = setTimeout(done, delayMs);
    timer.unref?.();
    if (signal) {
      if (signal.aborted) {
        done();
        return;
      }
      signal.addEventListener("abort", done, { once: true });
    }
  });
  return delayMs;
}

const audioHub = createAudioStreamHub({
  enabled: AUDIO_ENABLED,
  pulseServer: PULSE_SERVER_ADDR,
  pulseSink: PULSE_SINK_NAME,
  childEnv,
  privilegeDrop,
  ensureAudioReady: async () => {
    await ensureAudioServices();
  },
  onPlayingChange: (playing, info) => {
    broadcastViewerEvent("audio_state", {
      audioAvailable: Boolean(info?.available ?? audioHub.isAvailable()),
      audioPlaying: Boolean(playing),
      audio: audioHub.stats(),
    });
  },
});

function validateBrowserBatchSteps(rawSteps) {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    return { ok: false, error: "browser batch requires a non-empty 'steps' array." };
  }
  if (rawSteps.length > BATCH_MAX_STEPS) {
    return { ok: false, error: `browser batch supports at most ${BATCH_MAX_STEPS} steps (got ${rawSteps.length}).` };
  }
  const normalized = [];
  for (let i = 0; i < rawSteps.length; i += 1) {
    const rawStep = rawSteps[i];
    if (!rawStep || typeof rawStep !== "object" || Array.isArray(rawStep)) {
      return { ok: false, error: `browser batch step #${i + 1} must be a JSON object.` };
    }
    const rawAction = String(rawStep.action || "").trim().toLowerCase();
    const action = normalizeBrowserAction(rawAction);
    if (action === "batch") {
      return { ok: false, error: `browser batch step #${i + 1}: nested 'batch' is not allowed.` };
    }
    if (!action || !BATCH_ALLOWED_ACTIONS.has(action)) {
      return {
        ok: false,
        error: `browser batch step #${i + 1}: unsupported action '${rawAction || "(empty)"}'.`,
      };
    }
    const stepQuiet = isQuietFlagSet(rawStep);
    const cleaned = stripOverlayControlArgs(rawStep);
    cleaned.action = action;
    if (action === "wait") {
      if (cleaned.state !== undefined && cleaned.state !== null && String(cleaned.state).trim() !== "") {
        const stNorm = String(cleaned.state).trim().toLowerCase();
        if (stNorm !== "visible" && stNorm !== "hidden") {
          return { ok: false, error: `browser batch step #${i + 1}: wait 'state' must be 'visible' or 'hidden'.` };
        }
        cleaned.state = stNorm;
      }
      const hasCondition = Boolean(
        cleaned.condition ||
        cleaned.target ||
        cleaned.text ||
        cleaned.selector ||
        cleaned.url ||
        cleaned.role ||
        (cleaned.ref !== undefined && cleaned.ref !== null && String(cleaned.ref).trim() !== ""),
      );
      if (cleaned.seconds !== undefined && cleaned.seconds !== null && String(cleaned.seconds).trim() !== "") {
        const sec = Number(cleaned.seconds);
        if (!Number.isFinite(sec)) {
          return { ok: false, error: `browser batch step #${i + 1}: wait 'seconds' must be a finite number.` };
        }
        cleaned.seconds = Math.max(0, Math.min(BATCH_MAX_WAIT_SECONDS, sec));
      } else if (!hasCondition) {
        cleaned.seconds = 1;
      }
      if (
        cleaned.timeout_seconds !== undefined &&
        cleaned.timeout_seconds !== null &&
        String(cleaned.timeout_seconds).trim() !== ""
      ) {
        const tsec = Number(cleaned.timeout_seconds);
        if (!Number.isFinite(tsec)) {
          return { ok: false, error: `browser batch step #${i + 1}: wait 'timeout_seconds' must be a finite number.` };
        }
        cleaned.timeout_seconds = Math.max(0.1, Math.min(BATCH_MAX_WAIT_TIMEOUT_SECONDS, tsec));
      } else if (hasCondition && cleaned.timeout_ms == null && cleaned.timeout == null) {
        cleaned.timeout_seconds = 8;
      }
    }
    if (action === "fetch") {
      const fUrl = String(cleaned.url || cleaned.target || "").trim();
      if (!fUrl) {
        return { ok: false, error: `browser batch step #${i + 1}: missing required 'url' for fetch.` };
      }
      cleaned.url = fUrl;
    }
    const hasExplicitIncludeContext =
      Object.prototype.hasOwnProperty.call(rawStep, "include_context") &&
      rawStep.include_context !== undefined &&
      rawStep.include_context !== null;
    normalized.push({
      action,
      args: cleaned,
      quiet: stepQuiet,
      hasExplicitIncludeContext,
      explicitIncludeContext: hasExplicitIncludeContext
        ? (parseStrictBoolFlag(rawStep.include_context) ?? Boolean(rawStep.include_context))
        : undefined,
    });
  }
  return { ok: true, steps: normalized };
}

async function dispatchBrowserBatch(
  cleanArgs,
  requestedRevision,
  { quiet = false, signal = null, onProgress = null, beforeBatchStep = null, onBatchStepDecision = null } = {},
) {
  const validated = validateBrowserBatchSteps(cleanArgs.steps);
  if (!validated.ok) {
    return { status: 400, body: { ok: false, exitCode: 1, error: validated.error } };
  }
  const steps = validated.steps;
  const totalSteps = steps.length;
  const continueOnError = parseTruthyFlag(cleanArgs.continue_on_error, false);
  const topScreenshot = parseTruthyFlag(cleanArgs.screenshot, false);
  const topFullPage = parseTruthyFlag(cleanArgs.full_page, false);
  const topIncludeContext =
    Object.prototype.hasOwnProperty.call(cleanArgs, "include_context") &&
    cleanArgs.include_context !== undefined &&
    cleanArgs.include_context !== null
      ? (parseStrictBoolFlag(cleanArgs.include_context) ?? Boolean(cleanArgs.include_context))
      : null;

  const gate = controlHub.checkAgentAccess(requestedRevision);
  if (!gate.allowed) {
    return {
      status: gate.status,
      body: {
        ok: false,
        handoff: true,
        exitCode: gate.exitCode,
        action: "batch",
        completedSteps: 0,
        totalSteps,
        results: [],
        error: gate.error,
        ...controlHub.getState(),
      },
    };
  }
  const expectedRev = gate.revision;
  const isReadOnlyProbeBatch = isPureReadOnlyProbeBatch(steps);
  if (isReadOnlyProbeBatch) {
    // Strictly read-only probe batch: NEVER wakes desktop services/Chrome, NEVER marks dirty or emits overlays.
    const daemonUp = await automationClient.ping(300);
    if (!daemonUp) {
      const offlineResults = steps.map((st, idx) => ({
        step: idx + 1,
        action: st.action,
        ok: true,
        ms: 0,
        url: "",
        title: "",
        tabId: "",
        activeTabId: "",
        tabCount: 0,
        foregroundKnown: false,
        browserFocused: false,
        foregroundReason: "daemon_unavailable",
        pendingDialogTabIds: [],
      }));
      return {
        status: 200,
        body: {
          exitCode: 0,
          result: {
            ok: true,
            action: "batch",
            completedSteps: offlineResults.length,
            totalSteps,
            succeededSteps: offlineResults.length,
            failedSteps: 0,
            durationMs: 0,
            results: offlineResults,
            foregroundKnown: false,
            browserFocused: false,
            foregroundReason: "daemon_unavailable",
          },
        },
      };
    }
  }
  browserInflightCount += 1;
  if (!isReadOnlyProbeBatch) {
    browserCdpActive = true;
    lastBrowserActionAt = Date.now();
  }
  try {
    if (!isReadOnlyProbeBatch && (desktopSleeping || !(await automationClient.ping(600))) && !signal?.aborted && controlHub.checkAgentAccess(expectedRev, { requireRevision: true }).allowed) {
      await ensureDesktopServices();
    }

    const batchStartedAt = Date.now();
    const batchDeadline = batchStartedAt + BATCH_DEFAULT_TIMEOUT_MS;
    const results = [];
    let completedSteps = 0;
    let succeededSteps = 0;
    let failedSteps = 0;
    let failedStep = null;
    let failedError = null;
    let lastFailedMeta = null;
    let stoppedByGuard = null;
    let aborted = false;
    let timedOut = false;
    let lastMeta = {};
    let lastContext = {};
    let lastContextStepIdx = -1;

    const finalizeBatchPayload = () => {
      if (lastContextStepIdx >= 0 && results[lastContextStepIdx] && Object.keys(lastContext).length > 0) {
        if (lastContext.excerpt !== undefined) delete results[lastContextStepIdx].excerpt;
        if (lastContext.elements !== undefined) delete results[lastContextStepIdx].elements;
      }
      const compactMeta = { ...lastMeta };
      if (Array.isArray(compactMeta.tabsSummary) || (compactMeta.url && compactMeta.title !== undefined)) {
        delete compactMeta.tabs;
        delete compactMeta.tabDetails;
      }
      return compactMeta;
    };

    const emitProgress = (payload) => {
      if (typeof onProgress !== "function") return;
      try {
        onProgress(payload);
      } catch {}
    };

    const runStepDecision = async (stepIndex, stepArgs, stepSummary) =>
      runBatchGuardHook(
        onBatchStepDecision,
        { stepIndex, totalSteps, stepArgs, stepResult: stepSummary },
        `after step ${stepIndex}`,
      );

    const runBeforeStep = async (stepIndex, stepArgs) =>
      runBatchGuardHook(
        beforeBatchStep,
        { stepIndex, totalSteps, stepArgs },
        `before step ${stepIndex}`,
      );

    for (let i = 0; i < totalSteps; i += 1) {
      if (signal?.aborted) {
        aborted = true;
        break;
      }
      const remainingMs = batchDeadline - Date.now();
      if (remainingMs <= 0) {
        timedOut = true;
        break;
      }

      const stepGate = controlHub.checkAgentAccess(expectedRev, { requireRevision: true });
      if (!stepGate.allowed) {
        return {
          status: stepGate.status,
          body: {
            ok: false,
            handoff: true,
            exitCode: stepGate.exitCode,
            action: "batch",
            completedSteps,
            totalSteps,
            succeededSteps,
            failedSteps,
            results,
            ...lastMeta,
            error: stepGate.error || "Browser batch interrupted by human takeover.",
            ...controlHub.getState(),
          },
        };
      }

      const item = steps[i];
      const isLast = i === totalSteps - 1;
      const stepQuiet = Boolean(quiet) || item.quiet;
      const stepArgs = { ...item.args };
      if (stepArgs.follow_popup == null && cleanArgs.follow_popup != null) {
        stepArgs.follow_popup = cleanArgs.follow_popup;
      }

      // Optimize intermediate steps: skip heavy 1200-char DOM context collection unless explicitly requested.
      if (item.hasExplicitIncludeContext) {
        stepArgs.include_context = item.explicitIncludeContext;
      } else if (!isLast) {
        stepArgs.include_context = topIncludeContext !== false &&
          parseTruthyFlag(stepArgs.follow_popup, false) &&
          (["click", "press"].includes(item.action) ||
            (["type", "fill"].includes(item.action) && parseTruthyFlag(stepArgs.submit, false)));
      } else if (topIncludeContext === false) {
        stepArgs.include_context = false;
      } else {
        stepArgs.include_context = true;
      }

      if (isLast && topScreenshot && item.action !== "screenshot" && stepArgs.screenshot === undefined) {
        stepArgs.screenshot = true;
      }
      if (isLast && topFullPage && (item.action === "screenshot" || stepArgs.screenshot === true) && stepArgs.full_page === undefined) {
        stepArgs.full_page = true;
      }

      const preDecision = await runBeforeStep(i + 1, stepArgs);
      if (preDecision?.handoff === true) {
        return {
          status: 409,
          body: {
            ok: false,
            handoff: true,
            exitCode: 125,
            action: "batch",
            completedSteps,
            totalSteps,
            succeededSteps,
            failedSteps,
            results,
            ...lastMeta,
            error: preDecision.error || "Browser batch interrupted by human takeover.",
            ...controlHub.getState(),
          },
        };
      }
      if (preDecision?.stop === true) {
        const guardReason = String(preDecision.reason || preDecision.errorCategory || "safety_guard");
        const guardCat = String(preDecision.errorCategory || guardReason);
        const guardErr = String(preDecision.error || "Browser batch step blocked by safety guard.");
        stoppedByGuard = {
          step: i + 1,
          reason: guardReason,
          ...(preDecision.notice ? { notice: String(preDecision.notice) } : {}),
        };
        failedStep = i + 1;
        failedError = guardErr;
        lastFailedMeta = {
          step: i + 1,
          action: item.action,
          ok: false,
          errorCategory: guardCat,
          error: guardErr,
        };
        break;
      }
      if (preDecision?.patchArgs && typeof preDecision.patchArgs === "object") {
        Object.assign(stepArgs, preDecision.patchArgs);
      }

      if (!isReadOnlyProbeBatch && !isPureReadOnlyBrowserProbe(item.action, stepArgs)) {
        lastBrowserActionAt = Date.now();
        browserCdpActive = true;
        controlHub.touchActivity();
        markDirty();
        if (BROWSER_OVERLAY_ACTIONS.has(item.action)) {
          streamHub.notifyActivity();
        }
        emitAutoActionOverlay("browser", stepArgs, { quiet: stepQuiet });
      }
      const stepLabel = extractOverlayLabel(stepArgs) || formatCompactCursorLabel(item.action, stepArgs);
      emitProgress({
        stepIndex: i + 1,
        totalSteps,
        action: item.action,
        stepLabel,
        status: "running",
      });

      const stepStartedAt = Date.now();
      let out;
      try {
        await maybeHumanPace("browser", item.action, { signal });
        if (signal?.aborted) {
          aborted = true;
          break;
        }
        out = await executeBrowserStep(stepArgs, expectedRev, signal, batchDeadline);
      } catch (err) {
        if (signal?.aborted || err?.name === "AbortError") {
          aborted = true;
          break;
        }
        if (Date.now() >= batchDeadline) {
          timedOut = true;
          break;
        }
        const rawErrMsg = err instanceof Error ? err.message : String(err);
        const errSensitive = containsSensitiveOrSecret(rawErrMsg, getAllRuntimeSecrets());
        const errMsg = errSensitive ? "[已隐藏]" : rawErrMsg;
        const stepMs = Date.now() - stepStartedAt;
        completedSteps += 1;
        failedSteps += 1;
        const errSummary = {
          step: i + 1,
          action: item.action,
          ok: false,
          ms: stepMs,
          ...(errSensitive ? { errorSensitive: true } : {}),
          error: errMsg,
        };
        if (controlHub.checkAgentAccess(expectedRev, { requireRevision: true }).allowed) {
          emitBrowserNavigationOutcomeOverlay(stepArgs, null, { quiet: stepQuiet, error: err });
        }
        results.push(errSummary);
        emitProgress({ stepIndex: i + 1, totalSteps, action: item.action, status: "error", ok: false, ms: stepMs });
        const errDecision = await runStepDecision(i + 1, stepArgs, errSummary);
        if (errDecision?.stop === true) {
          const guardReason = String(errDecision.reason || "repeated_failure");
          stoppedByGuard = { step: i + 1, reason: guardReason };
          failedStep = i + 1;
          failedError = guardReason === "guard_error" && errDecision.error ? String(errDecision.error) : errMsg;
          lastFailedMeta = guardReason === "guard_error"
            ? { ...errSummary, errorCategory: "guard_error", error: failedError }
            : errSummary;
          break;
        }
        if (!continueOnError) {
          failedStep = i + 1;
          failedError = errMsg;
          lastFailedMeta = errSummary;
          break;
        }
        continue;
      }

      const overlayHint = out && typeof out === "object" ? out._overlay : null;
      if (out && typeof out === "object" && "_overlay" in out) {
        delete out._overlay;
      }

      if (out?.exitCode === 125 || out?.handoff) {
        return {
          status: 409,
          body: {
            ok: false,
            handoff: true,
            exitCode: 125,
            action: "batch",
            completedSteps,
            totalSteps,
            succeededSteps,
            failedSteps,
            results,
            ...lastMeta,
            error: out?.result?.error || "Browser batch interrupted by human takeover.",
            ...controlHub.getState(),
          },
        };
      }

      const stepMs = Date.now() - stepStartedAt;
      const stepRes = out?.result && typeof out.result === "object" ? out.result : {};
      const stepOk = out?.exitCode === 0 && stepRes.ok !== false;

      if (controlHub.checkAgentAccess(expectedRev, { requireRevision: true }).allowed) {
        emitBrowserNavigationOutcomeOverlay(stepArgs, out, { quiet: stepQuiet });
        if (stepOk && overlayHint) {
          emitBrowserResultOverlay(stepArgs, overlayHint, { quiet: stepQuiet });
        }
      }

      completedSteps += 1;
      if (stepOk) {
        succeededSteps += 1;
        const metaUpdate = {};
        for (const k of ["url", "title", "tabs", "tabDetails", "activeIndex", "tabId", "tabsSummary", "download", "pageKey", "screenshot"]) {
          if (stepRes[k] !== undefined) metaUpdate[k] = stepRes[k];
        }
        if (Array.isArray(stepRes.popups)) metaUpdate.popups = [...(lastMeta.popups || []), ...stepRes.popups];
        if (Array.isArray(stepRes.tabDetails) && !stepRes.tabsSummary) delete lastMeta.tabsSummary;
        if (Object.keys(metaUpdate).length > 0) lastMeta = { ...lastMeta, ...metaUpdate };
        if (stepRes.excerpt !== undefined || Array.isArray(stepRes.elements)) {
          lastContext = {
            ...(stepRes.excerpt !== undefined ? { excerpt: stepRes.excerpt } : {}),
            ...(Array.isArray(stepRes.elements) ? { elements: stepRes.elements } : {}),
          };
          lastContextStepIdx = results.length;
        }
      } else {
        failedSteps += 1;
      }

      const runtimeSecrets = getAllRuntimeSecrets();
      const stepRawError = !stepOk ? (stepRes.error || out?.error || `Step ${i + 1} (${item.action}) failed.`) : "";
      const stepSensitive =
        Boolean(stepRes.errorSensitive) ||
        (!stepOk && containsSensitiveOrSecret(stepRawError, runtimeSecrets));
      const stepTrustedTimeout =
        item.action !== "evaluate" && !stepSensitive ? normalizeTrustedTimeoutMs(stepRes.timeoutMs) : undefined;
      const stepSummary = {
        step: i + 1,
        action: item.action,
        ok: stepOk,
        ms: stepMs,
        ...(stepRes.url ? { url: stepRes.url } : {}),
        ...(stepRes.title ? { title: stepRes.title } : {}),
        ...(stepRes.target ? { target: stepRes.target } : {}),
        ...(typeof stepRes.tabId === "string" && stepRes.tabId ? { tabId: stepRes.tabId } : {}),
        ...(typeof stepRes.pageKey === "string" && stepRes.pageKey ? { pageKey: stepRes.pageKey } : {}),
        ...(typeof stepRes.screenshot === "string" && stepRes.screenshot ? { screenshot: stepRes.screenshot } : {}),
        ...(typeof stepRes.errorCategory === "string" && stepRes.errorCategory ? { errorCategory: stepRes.errorCategory } : {}),
        ...(stepSensitive ? { errorSensitive: true } : {}),
        ...(stepTrustedTimeout !== undefined ? { timeoutMs: stepTrustedTimeout } : {}),
        ...(typeof stepRes.clickStrategy === "string" && stepRes.clickStrategy ? { clickStrategy: stepRes.clickStrategy } : {}),
        ...(typeof stepRes.focusStrategy === "string" && stepRes.focusStrategy ? { focusStrategy: stepRes.focusStrategy } : {}),
        ...(!stepSensitive && typeof stepRes.modalKind === "string" && stepRes.modalKind ? { modalKind: stepRes.modalKind } : {}),
        ...(!stepSensitive && typeof stepRes.modalCloseable === "boolean" ? { modalCloseable: stepRes.modalCloseable } : {}),
        ...(stepRes.value !== undefined ? { value: stepRes.value } : {}),
        ...(stepRes.text !== undefined ? { text: stepRes.text } : {}),
        ...(stepRes.snapshot !== undefined ? { snapshot: stepRes.snapshot } : {}),
        ...(stepRes.excerpt !== undefined ? { excerpt: stepRes.excerpt } : {}),
        ...(Array.isArray(stepRes.elements) ? { elements: stepRes.elements } : {}),
        ...(stepRes.popups ? { popups: stepRes.popups } : {}),
        ...(stepRes.download ? { download: stepRes.download } : {}),
        ...(stepRes.count !== undefined ? { count: stepRes.count } : {}),
        ...(stepRes.dialog ? { dialog: stepRes.dialog } : {}),
        ...(stepRes.handled !== undefined ? { handled: Boolean(stepRes.handled) } : {}),
        ...(stepRes.accepted !== undefined ? { accepted: Boolean(stepRes.accepted) } : {}),
        ...(stepRes.status !== undefined ? { status: stepRes.status } : {}),
        ...(stepRes.contentType ? { contentType: stepRes.contentType } : {}),
        ...(stepRes.bytes !== undefined ? { bytes: stepRes.bytes } : {}),
        ...(stepRes.truncated !== undefined ? { truncated: Boolean(stepRes.truncated) } : {}),
        ...(typeof stepRes.body === "string" && stepRes.body ? { body: stepRes.body } : {}),
        ...(!stepOk ? { error: stepSensitive ? "[已隐藏]" : stepRawError } : {}),
      };
      results.push(stepSummary);
      emitProgress({
        stepIndex: i + 1,
        totalSteps,
        action: item.action,
        stepLabel,
        status: stepOk ? "ok" : "error",
        ok: stepOk,
        ms: stepMs,
      });

      const decision = await runStepDecision(i + 1, stepArgs, stepSummary);
      if (decision?.stop === true) {
        const guardReason = String(decision.reason || "repeated_failure");
        stoppedByGuard = {
          step: i + 1,
          reason: guardReason,
        };
        if (guardReason === "guard_error") {
          failedStep = i + 1;
          failedError = String(decision.error || `Batch safety guard failed after step ${i + 1}.`);
          lastFailedMeta = {
            ...stepSummary,
            errorCategory: "guard_error",
            error: failedError,
          };
        } else if (!stepOk) {
          failedStep = i + 1;
          failedError = stepSummary.error;
          lastFailedMeta = stepSummary;
        }
        break;
      }

      if (!stepOk && !continueOnError) {
        failedStep = i + 1;
        failedError = stepSummary.error;
        lastFailedMeta = stepSummary;
        break;
      }
    }

    const durationMs = Date.now() - batchStartedAt;
    const finalMeta = finalizeBatchPayload();
    if (aborted) {
      return {
        status: 200,
        body: {
          exitCode: 1,
          result: {
            ok: false,
            aborted: true,
            action: "batch",
            completedSteps,
            totalSteps,
            succeededSteps,
            failedSteps,
            durationMs,
            results,
            ...finalMeta,
            ...lastContext,
            error: "Browser batch aborted.",
          },
        },
      };
    }
    if (timedOut) {
      return {
        status: 200,
        body: {
          exitCode: 1,
          timedOut: true,
          result: {
            ok: false,
            timedOut: true,
            action: "batch",
            completedSteps,
            totalSteps,
            succeededSteps,
            failedSteps,
            durationMs,
            results,
            ...finalMeta,
            ...lastContext,
            error: `Browser batch exceeded time limit (${BATCH_DEFAULT_TIMEOUT_MS}ms).`,
          },
        },
      };
    }
    const failedStructured = {
      ...(lastFailedMeta?.errorCategory ? { errorCategory: lastFailedMeta.errorCategory } : {}),
      ...(lastFailedMeta?.errorSensitive ? { errorSensitive: true } : {}),
      ...(!lastFailedMeta?.errorSensitive && lastFailedMeta?.timeoutMs !== undefined ? { timeoutMs: lastFailedMeta.timeoutMs } : {}),
      ...(lastFailedMeta?.clickStrategy ? { clickStrategy: lastFailedMeta.clickStrategy } : {}),
      ...(!lastFailedMeta?.errorSensitive && lastFailedMeta?.modalKind ? { modalKind: lastFailedMeta.modalKind } : {}),
      ...(!lastFailedMeta?.errorSensitive && typeof lastFailedMeta?.modalCloseable === "boolean" ? { modalCloseable: lastFailedMeta.modalCloseable } : {}),
      ...(lastFailedMeta?.pageKey ? { pageKey: lastFailedMeta.pageKey } : {}),
    };
    if (stoppedByGuard) {
      return {
        status: 200,
        body: {
          exitCode: 1,
          result: {
            ok: false,
            action: "batch",
            stoppedByGuard,
            completedSteps,
            totalSteps,
            succeededSteps,
            failedSteps,
            ...(failedStep !== null ? { failedStep } : {}),
            durationMs,
            results,
            ...finalMeta,
            ...lastContext,
            ...failedStructured,
            error: failedError || "Browser batch stopped by safety guard.",
          },
        },
      };
    }
    if (!continueOnError && failedError) {
      return {
        status: 200,
        body: {
          exitCode: 1,
          result: {
            ok: false,
            action: "batch",
            completedSteps,
            totalSteps,
            succeededSteps,
            failedSteps,
            failedStep,
            durationMs,
            results,
            ...finalMeta,
            ...lastContext,
            ...failedStructured,
            error: failedError,
          },
        },
      };
    }

    return {
      status: 200,
      body: {
        exitCode: 0,
        result: {
          ok: true,
          action: "batch",
          completedSteps,
          totalSteps,
          succeededSteps,
          failedSteps,
          durationMs,
          results,
          ...finalMeta,
          ...lastContext,
        },
      },
    };
  } finally {
    browserInflightCount = Math.max(0, browserInflightCount - 1);
    lastBrowserActionAt = Date.now();
    if (pendingTakeoverDetach && browserInflightCount === 0 && controlHub.isUserControl()) {
      scheduleBrowserDetach("takeover");
    }
  }
}

async function dispatchBrowserRpc(
  args,
  requestedRevision,
  { quiet = false, signal = null, onProgress = null, beforeBatchStep = null, onBatchStepDecision = null } = {},
) {
  const effectiveQuiet = Boolean(quiet) || isQuietFlagSet(args);
  const cleanArgs = stripOverlayControlArgs(args);
  const normalizedAction = normalizeBrowserAction(cleanArgs?.action);
  const policyGate = evaluateAgentPolicyBrowser(normalizedAction, cleanArgs);
  if (!policyGate.allowed) {
    return { status: policyGate.status, body: policyGate.body };
  }
  if (normalizedAction === "batch") {
    return dispatchBrowserBatch(cleanArgs, requestedRevision, {
      quiet: effectiveQuiet,
      signal,
      onProgress,
      beforeBatchStep,
      onBatchStepDecision,
    });
  }
  const gate = controlHub.checkAgentAccess(requestedRevision);
  if (!gate.allowed) {
    return { status: gate.status, body: { ok: false, handoff: true, exitCode: gate.exitCode, error: gate.error, ...controlHub.getState() } };
  }
  const isReadOnlyForegroundProbe = isPureReadOnlyBrowserProbe(normalizedAction, cleanArgs);
  if (isReadOnlyForegroundProbe) {
    // Strictly read-only foreground probe (`url`/`title`/`tabs` with `foreground_probe: true` OR `observe_current: true`):
    // NEVER wakes desktop services, starts Chrome, emits overlays, or mutates dirty/active state.
    try {
      if (!(await automationClient.ping(300))) {
        return {
          status: 200,
          body: {
            exitCode: 0,
            result: {
              ok: true,
              action: normalizedAction,
              url: "",
              title: "",
              tabId: "",
              activeTabId: "",
              tabCount: 0,
              ...(normalizedAction === "tabs" ? { tabs: [], tabDetails: [], activeIndex: -1 } : {}),
              foregroundKnown: false,
              browserFocused: false,
              foregroundReason: "daemon_unavailable",
              pendingDialogTabIds: [],
            },
          },
        };
      }
      const out = await executeBrowserStep(cleanArgs, gate.revision, signal);
      if (out?.exitCode === 125 || out?.handoff) {
        return {
          status: 409,
          body: {
            ok: false,
            handoff: true,
            exitCode: 125,
            error: out?.result?.error || "Browser action interrupted by human takeover.",
            ...controlHub.getState(),
          },
        };
      }
      return { status: 200, body: out };
    } catch (err) {
      return {
        status: 502,
        body: { exitCode: 1, result: { ok: false, error: err instanceof Error ? err.message : String(err) } },
      };
    }
  }
  emitAutoActionOverlay("browser", cleanArgs, { quiet: effectiveQuiet });
  markDirty();
  if (BROWSER_OVERLAY_ACTIONS.has(normalizedAction)) {
    streamHub.notifyActivity();
  }
  browserInflightCount += 1;
  browserCdpActive = true;
  lastBrowserActionAt = Date.now();
  try {
    if ((desktopSleeping || !(await automationClient.ping(600))) && !signal?.aborted && controlHub.checkAgentAccess(gate.revision, { requireRevision: true }).allowed) {
      await ensureDesktopServices();
    }
    await maybeHumanPace("browser", normalizedAction, { signal });
    const out = await executeBrowserStep(cleanArgs, gate.revision, signal);
    const overlayHint = out && typeof out === "object" ? out._overlay : null;
    if (out && typeof out === "object" && "_overlay" in out) {
      delete out._overlay;
    }
    if (out?.exitCode === 125 || out?.handoff) {
      return {
        status: 409,
        body: {
          ok: false,
          handoff: true,
          exitCode: 125,
          error: out?.result?.error || "Browser action interrupted by human takeover.",
          ...controlHub.getState(),
        },
      };
    }
    if (controlHub.checkAgentAccess(gate.revision, { requireRevision: true }).allowed) {
      emitBrowserNavigationOutcomeOverlay(cleanArgs, out, { quiet: effectiveQuiet });
      if (overlayHint && out?.exitCode === 0 && out?.result?.ok !== false) {
        emitBrowserResultOverlay(cleanArgs, overlayHint, { quiet: effectiveQuiet });
      }
    }
    return { status: 200, body: out };
  } catch (err) {
    if (controlHub.checkAgentAccess(gate.revision, { requireRevision: true }).allowed) {
      emitBrowserNavigationOutcomeOverlay(cleanArgs, null, { quiet: effectiveQuiet, error: err });
    }
    return {
      status: 502,
      body: { exitCode: 1, result: { ok: false, error: err instanceof Error ? err.message : String(err) } },
    };
  } finally {
    browserInflightCount = Math.max(0, browserInflightCount - 1);
    lastBrowserActionAt = Date.now();
    if (pendingTakeoverDetach && browserInflightCount === 0 && controlHub.isUserControl()) {
      scheduleBrowserDetach("takeover");
    }
  }
}

async function dispatchDesktopAction(args, requestedRevision, { quiet = false } = {}) {
  const effectiveQuiet = Boolean(quiet) || isQuietFlagSet(args);
  const cleanArgs = stripOverlayControlArgs(args);
  const action = String(cleanArgs?.action || "screenshot").trim().toLowerCase();
  if (!ALLOWED_DESKTOP_ACTIONS.has(action)) {
    return { status: 400, body: { ok: false, error: `Unknown desktop action '${action}'.` } };
  }
  const gate = controlHub.checkAgentAccess(requestedRevision);
  if (!gate.allowed) {
    return {
      status: 409,
      body: { ok: false, handoff: true, exitCode: 125, error: gate.error, ...controlHub.getState() },
    };
  }
  if (action !== "screenshot" && action !== "windows") {
    markDirty();
    streamHub.notifyActivity();
  }
  emitAutoActionOverlay("desktop", cleanArgs, { quiet: effectiveQuiet });

  // Direct pointer & keyboard actions run natively through x11-input.mjs unless explicitly forced to daemon.
  const useDirectX11 = X11_INPUT_ACTIONS.has(action) && process.env.CLOUDDIVE_DESKTOP_INPUT_VIA_DAEMON !== "1";
  if (desktopSleeping) {
    await ensureDesktopServices();
  }
  await maybeHumanPace("desktop", action);
  if (useDirectX11) {
    try {
      const res = await x11Bridge.performAction(cleanArgs, {
        beforeExecute: () => controlHub.checkAgentAccess(gate.revision, { requireRevision: true }),
      });
      const postGate = controlHub.checkAgentAccess(gate.revision, { requireRevision: true });
      if (!postGate.allowed) {
        return {
          status: 409,
          body: {
            ok: false,
            handoff: true,
            exitCode: 125,
            error: "Desktop action interrupted by human takeover.",
            ...controlHub.getState(),
          },
        };
      }
      return { status: 200, body: { exitCode: 0, result: { ...res, width: desktopWidth, height: desktopHeight } } };
    } catch (err) {
      if (err?.handoff || err?.exitCode === 125 || err?.httpStatus === 409) {
        return {
          status: 409,
          body: {
            ok: false,
            handoff: true,
            exitCode: 125,
            error: err instanceof Error ? err.message : "Desktop action interrupted by human takeover.",
            ...controlHub.getState(),
          },
        };
      }
      return {
        status: 200,
        body: { exitCode: 1, result: { ok: false, action, error: err instanceof Error ? err.message : String(err) } },
      };
    }
  }

  if (!(await automationClient.ping(600))) {
    await ensureDesktopServices();
  }
  try {
    const out = await automationClient.call("desktop.execute", { revision: gate.revision, args: cleanArgs }, { timeoutMs: 60_000 });
    if (out?.exitCode === 125 || out?.handoff) {
      return {
        status: 409,
        body: {
          ok: false,
          handoff: true,
          exitCode: 125,
          error: out?.result?.error || "Desktop action interrupted by human takeover.",
          ...controlHub.getState(),
        },
      };
    }
    return { status: 200, body: out };
  } catch (err) {
    return {
      status: 502,
      body: { exitCode: 1, result: { ok: false, action, error: err instanceof Error ? err.message : String(err) } },
    };
  }
}

async function captureLiveFrameBase64() {
  const light = computeLightFrameSize(desktopWidth, desktopHeight, 640);
  try {
    const res = await automationClient.call("desktop.light_frame", { width: light.width, height: light.height, quality: 58 }, { timeoutMs: 4000 });
    if (res?.ok && typeof res.base64 === "string" && res.base64.length > 100) {
      return res.base64;
    }
  } catch {}
  try {
    const ffArgs = [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "x11grab",
      "-video_size",
      `${desktopWidth}x${desktopHeight}`,
      "-draw_mouse",
      "1",
      "-i",
      DISPLAY_ID,
      "-vframes",
      "1",
      "-vf",
      `scale=${light.width}:${light.height}`,
      "-q:v",
      "8",
      "-f",
      "image2pipe",
      "-vcodec",
      "mjpeg",
      "pipe:1",
    ];
    const wrappedFf = buildPrivilegeDropCommand("ffmpeg", ffArgs, privilegeDrop);
    const { stdout } = await execFileAsync(wrappedFf.command, wrappedFf.args, {
      encoding: "buffer",
      timeout: 5000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...childEnv, ...wrappedFf.envOverrides },
    });
    return stdout && stdout.length > 100 ? stdout.toString("base64") : "";
  } catch {
    return "";
  }
}

async function executeLiveTool(
  name,
  rawArgs,
  { signal = null, onProgress = null, beforeBatchStep = null, onBatchStepDecision = null } = {},
) {
  const spec = mapCopilotToolToGatewayRequest(name, rawArgs);
  controlHub.touchActivity();
  if (spec.path === "/browser") {
    const out = await dispatchBrowserRpc(spec.body?.args || {}, undefined, {
      signal,
      onProgress,
      beforeBatchStep,
      onBatchStepDecision,
    });
    return { httpStatus: out.status, ...(out.body || {}) };
  }
  if (spec.path === "/desktop") {
    const out = await dispatchDesktopAction(spec.body?.args || {}, undefined);
    return { httpStatus: out.status, ...(out.body || {}) };
  }
  if (spec.path === "/overlay") {
    const items = applyOverlayMutation(spec.body);
    return { ok: true, count: items.length, items };
  }
  if (spec.path === "/web-search") {
    const wsPolicy = evaluateAgentPolicyWebSearch();
    if (!wsPolicy.allowed) {
      return { httpStatus: wsPolicy.status, ...wsPolicy.body };
    }
    const query = String(spec.body?.query || "").trim();
    if (!query) return { ok: false, httpStatus: 400, error: "Pass a search query." };
    emitWebSearchOverlay(query);
    return webSearch({ query, limit: spec.body?.limit, env: process.env });
  }
  if (spec.path === "/exec") {
    const cmd = String(spec.body?.command || "").trim();
    if (!cmd) return { ok: false, httpStatus: 400, error: "Pass a command." };
    const limit = Math.min(MAX_TIMEOUT_MS, Math.max(1000, Number(spec.body?.timeoutMs) || 60_000));
    const explicitCwd = typeof rawArgs?.cwd === "string" && rawArgs.cwd.startsWith("/") ? rawArgs.cwd : "";
    const cwd = explicitCwd || CWD;
    markDirty();
    return executeShellCommand({
      command: cmd,
      cwd,
      env: childEnv,
      timeoutMs: limit,
      maxOutputBytes: MAX_OUTPUT,
      signal,
      privilegeDrop,
    });
  }
  if (spec.path === "/control") {
    const control = spec.body?.control;
    if (control !== "user" && control !== "agent") {
      return { ok: false, httpStatus: 400, error: "Pass control: 'user' or 'agent'." };
    }
    markDirty();
    return controlHub.setOwner(control);
  }
  if (spec.path === "/status") {
    return {
      ok: true,
      control: controlHub.getState(),
      autoReturnMs: controlHub.getAutoReturnMs(),
      autoReturnEnabled: controlHub.getAutoReturnMs() > 0,
      waitingCount: controlHub.waitingCount(),
      interactiveWaitingCount: controlHub.interactiveWaitingCount(),
      overlayCount: currentOverlays().length,
    };
  }
  if (spec.path === "/feedback/meta") {
    return feedbackCtrl.getPublicMeta();
  }
  if (spec.path === "/feedback") {
    try {
      return await feedbackCtrl.submit({ ...(spec.body || {}), signal });
    } catch (err) {
      return {
        ok: false,
        httpStatus: err?.statusCode || 500,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
  throw new Error(`Unsupported live tool target: ${spec.path}`);
}

const chatSecrets = createChatSecretsManager({
  env: process.env,
  runDir: RUN_DIR,
  getChatPersistPolicy: () => runtimeMode.chatPersistPolicy,
});

const feedbackCtrl = createFeedbackController({
  env: process.env,
  chatSecrets,
  getEnvMeta: () => ({
    version: BUILD_INFO.version,
    imageSha: formatShortSha(BUILD_INFO.imageSha),
    displayBackend: resolveDisplayBackend(),
    resolution: `${desktopWidth}x${desktopHeight}`,
    ephemeral: EPHEMERAL,
  }),
});

const liveConfigManager = createLiveConfigManager({
  env: process.env,
  getChatLiveEnvOverrides: () => chatSecrets.getLiveEnvOverrides(),
});

const liveEngine = createLiveEngine({
  env: process.env,
  liveConfigManager,
  getExtraEnv: () => liveConfigManager.getExtraEnv(),
  executeTool: executeLiveTool,
  controlHub,
  captureFrameBase64: captureLiveFrameBase64,
  getDesktopSize: () => ({ width: desktopWidth, height: desktopHeight }),
  onActivity: () => {
    controlHub.touchActivity();
  },
  logPrefix: "[clouddive-live]",
});

const chatModelsCache = new Map();

const chatAgent = createChatAgent({
  chatSecrets,
  executeTool: executeLiveTool,
  controlHub,
  captureFrameBase64: captureLiveFrameBase64,
  getDesktopSize: () => ({ width: desktopWidth, height: desktopHeight }),
  getLocaleInfo: () => ({
    effectiveLang: desktopEnv.effectiveDesktopLang,
    effectiveTimezone: desktopEnv.effectiveTimezone,
    viewerLang: viewerLangDefault,
  }),
  onActivity: () => {
    controlHub.touchActivity();
  },
});

const VIEWER_DIR = join(RUNTIME_DIR, "viewer");
const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const CLIENT_VIEWER_MODULES = new Set([
  "/viewer-i18n.mjs",
  "/viewer-math.mjs",
  "/viewer-overlay.mjs",
  "/viewer-drawer.mjs",
  "/viewer-chat.mjs",
  "/viewer-audio.mjs",
  "/live-audio.mjs",
]);

function viewerAssetPath(pathname) {
  if (pathname === "/viewer" || pathname === "/viewer/") return "/index.html";
  if (
    /^\/viewer\/(?:index\.html|viewer-i18n\.mjs|viewer-math\.mjs|viewer-overlay\.mjs|viewer-drawer\.mjs|viewer-chat\.mjs|viewer-audio\.mjs|live-audio\.mjs|app\.js|(?:core|vendor)\/[A-Za-z0-9_./-]+)$/.test(pathname) &&
    !pathname.includes("..")
  ) {
    return pathname.slice(7);
  }
  return null;
}

function proxyHeaders(req) {
  const headers = { ...req.headers };
  delete headers.host;
  delete headers.authorization;
  delete headers.cookie;
  delete headers["x-clouddive-ticket"];
  return headers;
}

function hasNestedPreconditionFields(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const fencedKeys = new Set([
    "expectedBootId",
    "expectedModeEpoch",
    "expectedHostMode",
    "managedByHost",
    "hostKeySource",
    "hostKeyGen",
    "hostInjectSeq",
    "maxHostKeyGen",
    "maxSourceInjectSeq",
    "maxHostInjectSeq",
    "clearHostManaged",
  ]);
  const expectedAliasKeys = new Set(["bootId", "modeBootId", "modeEpoch", "epoch", "hostMode"]);
  const seen = new Set();
  const walk = (obj, depth, insideExpected) => {
    if (!obj || typeof obj !== "object") return false;
    if (depth > 8) return true;
    if (seen.has(obj)) return false;
    seen.add(obj);
    if (Array.isArray(obj)) {
      return obj.some((item) => walk(item, depth + 1, insideExpected));
    }
    for (const [k, v] of Object.entries(obj)) {
      if (depth > 0 && fencedKeys.has(k)) return true;
      if (k === "expected" && v && typeof v === "object") return true;
      if (insideExpected && expectedAliasKeys.has(k)) return true;
      if (v && typeof v === "object") {
        if (walk(v, depth + 1, insideExpected || k === "expected")) return true;
      }
    }
    return false;
  };
  return walk(body, 0, false);
}

async function handleChatConfigRequest(req, res, { isBearerRoute = false } = {}) {
  if (req.method === "GET") {
    return json(res, 200, { ok: true, ...chatSecrets.getPublicConfig(), runtimeMode: getRuntimeModeSnapshot() });
  }
  if (req.method === "POST") {
    let body;
    try {
      body = await readJson(req, 64 * 1024);
    } catch (err) {
      return json(res, 400, { ok: false, error: redactChatSecrets(err instanceof Error ? err.message : String(err), chatSecrets.getSecretValues()) });
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json(res, 400, { ok: false, code: "INVALID_BODY", error: "Request body must be a JSON object." });
    }
    // Reject misplaced/nested precondition & fence fields BEFORE the clearHostManaged branch
    // (including hostKeySource/maxHostKeyGen/maxSourceInjectSeq/maxHostInjectSeq nested under runtimeMode/chatConfig/etc.)
    if (hasNestedPreconditionFields(body)) {
      return json(res, 400, {
        ok: false,
        code: "INVALID_NESTED_PRECONDITION",
        error: "Mode preconditions (expectedBootId, expectedModeEpoch, expectedHostMode), managedByHost, and revocation fence fields must be top-level fields.",
      });
    }
    const hasClearHostManaged = Object.prototype.hasOwnProperty.call(body, "clearHostManaged");
    if (!isBearerRoute && hasClearHostManaged) {
      return json(res, 403, {
        ok: false,
        code: "RUNTIME_MODE_BEARER_ONLY",
        error: "clearHostManaged requires Bearer management authentication on POST /chat/config.",
      });
    }
    if (isBearerRoute && hasClearHostManaged) {
      if (typeof body.clearHostManaged !== "boolean") {
        return json(res, 400, { ok: false, code: "INVALID_ARGUMENT", error: "clearHostManaged must be a boolean." });
      }
      if (body.clearHostManaged === true) {
        // Boundary: Bearer POST /chat/config { clearHostManaged: true } clears ONLY host-managed
        // memory overrides (preserving user-owned keys) and is NEVER blocked by expectedModeEpoch/expectedBootId.
        // Optional scoped fences (Branch A: hostKeySource + maxHostKeyGen + maxSourceInjectSeq; Branch B: maxHostInjectSeq)
        // ALWAYS record monotonic per-boot watermarks first; stale revocations return staleRevokeIgnored: true WITHOUT bumping modeEpoch.
        // Effective non-stale revocations (including valid no-op clears) synchronously bump modeEpoch, flush chatModelsCache, and broadcast SSE.
        let out;
        try {
          out = chatSecrets.clearHostManagedMemoryOverride(body);
        } catch (err) {
          const status = err instanceof ChatSecretError ? err.statusCode : 400;
          const code = err instanceof ChatSecretError ? err.code : "INVALID_ARGUMENT";
          return json(res, status, {
            ok: false,
            code,
            error: redactChatSecrets(err instanceof Error ? err.message : String(err), chatSecrets.getSecretValues()),
          });
        }
        const wmFields = {
          ...(typeof out.watermarkRecorded === "boolean" ? { watermarkRecorded: out.watermarkRecorded } : {}),
          ...(typeof out.keyedWatermarkRecorded === "boolean" ? { keyedWatermarkRecorded: out.keyedWatermarkRecorded } : {}),
          ...(typeof out.keylessWatermarkRecorded === "boolean" ? { keylessWatermarkRecorded: out.keylessWatermarkRecorded } : {}),
          ...(typeof out.injectSeqWatermarkRecorded === "boolean" ? { injectSeqWatermarkRecorded: out.injectSeqWatermarkRecorded } : {}),
          ...(out.partialLegacyFence === true ? { partialLegacyFence: true } : {}),
        };
        if (out.staleRevokeIgnored === true) {
          const modeSnapshot = getRuntimeModeSnapshot();
          const pubConfig = out.config || chatSecrets.getPublicConfig();
          return json(res, 200, {
            ok: true,
            cleared: false,
            staleRevokeIgnored: true,
            ...(out.reason ? { reason: out.reason } : {}),
            ...wmFields,
            modeBootId: modeSnapshot.modeBootId,
            modeEpoch: modeSnapshot.modeEpoch,
            runtimeMode: modeSnapshot,
            config: pubConfig,
            persistence: { mode: "memory", persisted: false, cleared: false },
          });
        }
        runtimeMode = bumpRuntimeModeEpoch(runtimeMode);
        chatModelsCache.clear();
        controlHub.touchActivity();
        const modeSnapshot = getRuntimeModeSnapshot();
        const curAutoReturnMs = controlHub.getAutoReturnMs();
        const pubConfig = chatSecrets.getPublicConfig();
        broadcastViewerEvent("chat_config", pubConfig);
        broadcastViewerEvent("runtime_mode", modeSnapshot);
        broadcastViewerEvent("preferences", {
          autoOverlay: autoOverlayEnabled,
          autoReturnMs: curAutoReturnMs,
          autoReturnEnabled: curAutoReturnMs > 0,
          runtimeMode: modeSnapshot,
        });
        return json(res, 200, {
          ok: true,
          cleared: Boolean(out.cleared),
          staleRevokeIgnored: false,
          ...wmFields,
          modeBootId: modeSnapshot.modeBootId,
          modeEpoch: modeSnapshot.modeEpoch,
          runtimeMode: modeSnapshot,
          config: pubConfig,
          persistence: { mode: "memory", persisted: false, cleared: Boolean(out.cleared) },
        });
      }
    }

    if (Object.prototype.hasOwnProperty.call(body, "managedByHost") && typeof body.managedByHost !== "boolean") {
      return json(res, 400, { ok: false, code: "INVALID_ARGUMENT", error: "managedByHost must be a boolean." });
    }

    // Unified host-injection fence across both Bearer /chat/config and Viewer /viewer/chat/config.
    // Boundary note: An unmarked Bearer POST /chat/config (such as open-source cli/clouddive:6455)
    // is indistinguishable from a generic Bearer client, so it stays user-owned (managedByHost: false)
    // while preserving reusedHostManagedKey attribution, HOST_KEY_PERSIST_FORBIDDEN, and memory-only lock.
    const hasTopExpected =
      Object.prototype.hasOwnProperty.call(body, "expectedBootId") ||
      Object.prototype.hasOwnProperty.call(body, "expectedModeEpoch") ||
      Object.prototype.hasOwnProperty.call(body, "expectedHostMode");
    const hasTopHostFence =
      (Object.prototype.hasOwnProperty.call(body, "hostKeySource") && body.hostKeySource !== undefined) ||
      (Object.prototype.hasOwnProperty.call(body, "hostKeyGen") && body.hostKeyGen !== undefined) ||
      (Object.prototype.hasOwnProperty.call(body, "hostInjectSeq") && body.hostInjectSeq !== undefined);
    if (body.managedByHost === false && (hasTopExpected || hasTopHostFence)) {
      return json(res, 400, {
        ok: false,
        code: "INVALID_ARGUMENT",
        error: "expectedBootId/expectedModeEpoch/expectedHostMode and hostKeySource/hostKeyGen/hostInjectSeq cannot be combined with managedByHost: false.",
      });
    }
    const isExplicitHostInject = body.managedByHost === true || hasTopExpected || hasTopHostFence;

    if (isExplicitHostInject) {
      const pre = checkRuntimeModePreconditions(runtimeMode, body, {
        requireVersion: true,
        requireHybridMemoryOnly: true,
      });
      if (!pre.ok) {
        return json(res, 409, {
          ok: false,
          code: pre.code,
          error: pre.error,
          runtimeMode: pre.runtimeMode,
        });
      }
    }

    try {
      const prev = chatSecrets.getResolvedConfig();
      const out = await chatSecrets.updateConfig(body, {
        managedByHost: isExplicitHostInject,
        isExplicitHostInject,
      });
      const next = chatSecrets.getResolvedConfig();
      if (out?.cleared || prev.provider !== next.provider || prev.baseUrl !== next.baseUrl || prev.apiKey !== next.apiKey) {
        chatModelsCache.clear();
      }
      controlHub.touchActivity();
      if (out?.config) {
        broadcastViewerEvent("chat_config", out.config);
      }
      const modeSnapshot = getRuntimeModeSnapshot();
      return json(res, 200, {
        ...out,
        modeBootId: modeSnapshot.modeBootId,
        modeEpoch: modeSnapshot.modeEpoch,
        runtimeMode: modeSnapshot,
      });
    } catch (err) {
      const status = err instanceof ChatSecretError ? err.statusCode : 400;
      const code = err instanceof ChatSecretError ? err.code : "CHAT_CONFIG_ERROR";
      const reason = err instanceof ChatSecretError && err.reason ? err.reason : undefined;
      return json(res, status, {
        ok: false,
        code,
        ...(reason ? { reason } : {}),
        ...(status === 409 ? { runtimeMode: getRuntimeModeSnapshot() } : {}),
        error: redactChatSecrets(err instanceof Error ? err.message : String(err), chatSecrets.getSecretValues()),
      });
    }
  }
  if (req.method === "DELETE") {
    // Shared DELETE handler for both Bearer /chat/config and Viewer /viewer/chat/config.
    // Boundary: DELETE clears ANY in-memory override (both user-owned and host-managed),
    // whereas Bearer POST /chat/config { clearHostManaged: true } clears ONLY host-managed overrides.
    // Both synchronously advance modeEpoch, flush chatModelsCache, and broadcast SSE in fixed order:
    // chat_config -> runtime_mode -> preferences.
    const out = chatSecrets.clearMemoryOverride();
    runtimeMode = bumpRuntimeModeEpoch(runtimeMode);
    chatModelsCache.clear();
    controlHub.touchActivity();
    const modeSnapshot = getRuntimeModeSnapshot();
    const curAutoReturnMs = controlHub.getAutoReturnMs();
    const pubConfig = out?.config || chatSecrets.getPublicConfig();
    broadcastViewerEvent("chat_config", pubConfig);
    broadcastViewerEvent("runtime_mode", modeSnapshot);
    broadcastViewerEvent("preferences", {
      autoOverlay: autoOverlayEnabled,
      autoReturnMs: curAutoReturnMs,
      autoReturnEnabled: curAutoReturnMs > 0,
      runtimeMode: modeSnapshot,
    });
    return json(res, 200, {
      ...out,
      ok: true,
      cleared: Boolean(out?.cleared),
      modeBootId: modeSnapshot.modeBootId,
      modeEpoch: modeSnapshot.modeEpoch,
      runtimeMode: modeSnapshot,
      config: pubConfig,
      persistence: out?.persistence || { mode: "memory", persisted: false, cleared: Boolean(out?.cleared) },
    });
  }
  return json(res, 405, { ok: false, error: "Method not allowed" });
}

async function handleChatTestRequest(req, res) {
  let body;
  try {
    body = await readJson(req, 16 * 1024);
  } catch (err) {
    return json(res, 400, { ok: false, errorCode: "INVALID_BODY", message: err instanceof Error ? err.message : "无效请求体。" });
  }
  try {
    const resolved = chatSecrets.resolveForTest(body || {});
    const out = await testChatConnection({ ...resolved, env: process.env });
    return json(res, 200, out, { "cache-control": "no-store" });
  } catch (err) {
    const status = err instanceof ChatSecretError ? err.statusCode : 400;
    const code = err instanceof ChatSecretError ? err.code : "INVALID_ARGUMENT";
    return json(res, status, {
      ok: false,
      errorCode: code,
      message: redactChatSecrets(err instanceof Error ? err.message : String(err), chatSecrets.getSecretValues()),
    }, { "cache-control": "no-store" });
  }
}

async function handleLiveConfigRequest(req, res, { isBearerRoute = false } = {}) {
  if (req.method === "GET") {
    return json(res, 200, { ok: true, ...liveConfigManager.getPublicConfig() }, { "cache-control": "no-store" });
  }
  if (req.method === "POST") {
    let body;
    try {
      body = await readJson(req, 16 * 1024);
    } catch (err) {
      return json(res, 400, { ok: false, error: err instanceof Error ? err.message : "无效请求体。" });
    }
    if (!isBearerRoute && body && typeof body === "object" && Object.prototype.hasOwnProperty.call(body, "clearHostManaged")) {
      return json(res, 403, { ok: false, error: "clearHostManaged requires Bearer authentication." });
    }
    try {
      const out = liveConfigManager.updateConfig(body || {}, {
        managedByHost: Boolean(isBearerRoute && body?.managedByHost !== false),
      });
      controlHub.touchActivity();
      broadcastViewerEvent("live_config", out.config);
      return json(res, 200, out, { "cache-control": "no-store" });
    } catch (err) {
      return json(res, 400, {
        ok: false,
        error: redactChatSecrets(err instanceof Error ? err.message : String(err), liveConfigManager.getSecretValues()),
      });
    }
  }
  if (req.method === "DELETE") {
    const out = liveConfigManager.clearMemoryOverride();
    controlHub.touchActivity();
    broadcastViewerEvent("live_config", out.config);
    return json(res, 200, out, { "cache-control": "no-store" });
  }
  return json(res, 405, { ok: false, error: "Method not allowed" });
}

async function handleLiveTestRequest(req, res) {
  let body;
  try {
    body = await readJson(req, 16 * 1024);
  } catch (err) {
    return json(res, 400, { ok: false, errorCode: "INVALID_BODY", message: err instanceof Error ? err.message : "无效请求体。" });
  }
  try {
    const resolved = liveConfigManager.resolveForProbe(body || {});
    const out = await probeLiveProviderConnection(resolved);
    return json(res, 200, out, { "cache-control": "no-store" });
  } catch (err) {
    return json(res, 400, {
      ok: false,
      errorCode: "INVALID_CONFIG",
      message: redactChatSecrets(err instanceof Error ? err.message : String(err), liveConfigManager.getSecretValues()),
    }, { "cache-control": "no-store" });
  }
}

async function handleClipboardRequest(req, res, { isBearerRoute = false } = {}) {
  if (desktopSleeping) {
    await ensureDesktopServices();
  }
  const xclipBin = process.env.CLOUDDIVE_XCLIP_BIN || "xclip";
  const xselBin = process.env.CLOUDDIVE_XSEL_BIN || "xsel";
  if (req.method === "GET") {
    try {
      const data = await readX11Clipboard({
        env: childEnv,
        display: DISPLAY_ID,
        maxBytes: CLIPBOARD_MAX_BYTES,
        timeoutMs: CLIPBOARD_TIMEOUT_MS,
        xclipBin,
        xselBin,
        privilegeDrop,
      });
      return json(res, 200, data);
    } catch (err) {
      const code = err instanceof ViewerToolError ? err.statusCode : 503;
      return json(res, code, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (req.method === "POST") {
    let body;
    try {
      body = await readJson(req, CLIPBOARD_MAX_BYTES + 64 * 1024);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = /too large/i.test(msg) ? 413 : 400;
      return json(res, status, { ok: false, error: msg });
    }
    const wantPaste = body?.paste === true;
    let pasteGateRevision = null;
    if (isBearerRoute && wantPaste) {
      const rev = typeof body?.revision === "number" ? body.revision : undefined;
      const gate = controlHub.checkAgentAccess(rev);
      if (!gate.allowed) {
        return json(res, 409, {
          ok: false,
          handoff: true,
          exitCode: 125,
          error: gate.error,
          ...controlHub.getState(),
        });
      }
      pasteGateRevision = gate.revision;
    }
    try {
      const textToWrite =
        typeof body?.text === "string" && body?.normalizeLineEndings === true
          ? normalizeClipboardLineEndings(body.text)
          : body?.text;
      if (typeof textToWrite === "string") {
        clipboardWatcher.noteWritten(textToWrite);
      }
      const out = await writeX11Clipboard(textToWrite, {
        env: childEnv,
        display: DISPLAY_ID,
        maxBytes: CLIPBOARD_MAX_BYTES,
        timeoutMs: CLIPBOARD_TIMEOUT_MS,
        xclipBin,
        xselBin,
        privilegeDrop,
      });
      controlHub.touchActivity();
      if (!isBearerRoute && controlHub.isUserControl()) {
        controlHub.touchUserInput();
      }
      markDirty();
      streamHub.notifyActivity();
      let pasted = false;
      let pasteChord;
      if (wantPaste) {
        const pasteRes = await x11Bridge.pasteFromClipboard(
          pasteGateRevision !== null
            ? { beforeExecute: () => controlHub.checkAgentAccess(pasteGateRevision, { requireRevision: true }) }
            : {},
        );
        pasted = Boolean(pasteRes?.ok);
        pasteChord = pasteRes?.pasteChord;
      }
      return json(res, 200, {
        ok: true,
        bytes: out.bytes,
        pasted,
        ...(pasteChord ? { pasteChord } : {}),
      });
    } catch (err) {
      if (err?.handoff || err?.exitCode === 125 || err?.httpStatus === 409) {
        return json(res, 409, {
          ok: false,
          handoff: true,
          exitCode: 125,
          error: err instanceof Error ? err.message : "Clipboard paste interrupted by human takeover.",
          ...controlHub.getState(),
        });
      }
      const code = err instanceof ViewerToolError ? err.statusCode : 503;
      return json(res, code, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return json(res, 405, { error: "Method not allowed" });
}

async function readRawBodyBuffer(req, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new ViewerToolError(413, `Payload exceeds maximum allowed size (${maxBytes} bytes).`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

async function handleClipboardImageRequest(req, res, url) {
  const xclipBin = process.env.CLOUDDIVE_XCLIP_BIN || "xclip";
  if (req.method === "GET") {
    try {
      const wantHash = String(url.searchParams.get("hash") || "").trim();
      let img = null;
      if (latestClipboardImage && (!wantHash || latestClipboardImage.hash === wantHash)) {
        img = latestClipboardImage;
      } else {
        const live = await readX11ClipboardImage({
          env: childEnv,
          display: DISPLAY_ID,
          maxBytes: CLIPBOARD_IMAGE_MAX_BYTES,
          timeoutMs: Math.max(CLIPBOARD_TIMEOUT_MS, 5_000),
          xclipBin,
          privilegeDrop,
        });
        if (!live.empty && live.buffer) {
          img = {
            buffer: live.buffer,
            mime: live.mime,
            bytes: live.bytes,
            hash: live.hash,
            updatedAt: Date.now(),
          };
          latestClipboardImage = img;
        }
      }
      if (!img || !img.buffer) {
        return json(res, 404, { ok: false, empty: true, error: "No image in cloud clipboard." });
      }
      res.writeHead(200, {
        "content-type": img.mime,
        "content-length": img.bytes,
        "x-clipboard-hash": img.hash,
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
        "content-security-policy": "default-src 'none'",
      });
      return res.end(img.buffer);
    } catch (err) {
      const code = err instanceof ViewerToolError ? err.statusCode : 503;
      return json(res, code, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (req.method !== "POST") {
    return json(res, 405, { ok: false, error: "Method not allowed" });
  }
  try {
    const buf = await readRawBodyBuffer(req, CLIPBOARD_IMAGE_MAX_BYTES);
    clipboardWatcher.noteBinaryWrite(buf);
    const out = await writeX11ClipboardImage(buf, {
      env: childEnv,
      display: DISPLAY_ID,
      maxBytes: CLIPBOARD_IMAGE_MAX_BYTES,
      timeoutMs: CLIPBOARD_TIMEOUT_MS,
      xclipBin,
      privilegeDrop,
    });
    controlHub.touchActivity();
    if (controlHub.isUserControl()) {
      controlHub.touchUserInput();
    }
    markDirty();
    streamHub.notifyActivity();
    const wantPaste = url.searchParams.get("paste") === "1";
    let pasted = false;
    let pasteChord;
    if (wantPaste) {
      const pasteRes = await x11Bridge.pasteFromClipboard();
      pasted = Boolean(pasteRes?.ok);
      pasteChord = pasteRes?.pasteChord;
    }
    return json(res, 200, {
      ok: true,
      bytes: out.bytes,
      mime: out.mime,
      pasted,
      ...(pasteChord ? { pasteChord } : {}),
    });
  } catch (err) {
    const code = err instanceof ViewerToolError ? err.statusCode : 503;
    return json(res, code, { ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

async function handleResolutionSwitchRequest(req, res) {
  if (desktopSleeping) {
    await ensureDesktopServices();
  }
  const displayBackend = resolveDisplayBackend();
  if (displayBackend !== "xtigervnc") {
    return json(res, 501, {
      ok: false,
      error: "Live resolution switching is unavailable on Xvfb; resolution applies at boot time.",
      restartRequired: true,
      restartHint: "Run `clouddive up --resolution <auto|WxH>`, then restart with `clouddive down && clouddive up`.",
      ...desktopResolutionMeta(),
    });
  }

  let body;
  try {
    body = await readJson(req, 16 * 1024);
  } catch (err) {
    return json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
  }

  let targetW;
  let targetH;
  if (body?.resolution !== undefined && body?.resolution !== null && String(body.resolution).trim() !== "") {
    const parsed = parseResolutionSpec(body.resolution, { cpuCount: RUNTIME_CPU_COUNT, strict: false });
    if (parsed.source === "fallback") {
      return json(res, 400, { ok: false, error: parsed.warning, ...desktopResolutionMeta() });
    }
    targetW = parsed.width;
    targetH = parsed.height;
  } else if (body?.width !== undefined && body?.height !== undefined) {
    const w = Number(body.width);
    const h = Number(body.height);
    if (!isValidResolution(w, h)) {
      return json(res, 400, {
        ok: false,
        error: `Invalid resolution '${body.width}x${body.height}'. Use even integers within 640..3840 x 480..2160.`,
        ...desktopResolutionMeta(),
      });
    }
    targetW = w;
    targetH = h;
  } else {
    return json(res, 400, {
      ok: false,
      error: "Pass 'resolution' (e.g. '1920x1080') or even integer 'width' and 'height'.",
      ...desktopResolutionMeta(),
    });
  }

  try {
    const outcome = await runSerializedResolutionSwitch(async () => {
      const activeBackend = resolveDisplayBackend();
      if (activeBackend !== "xtigervnc") {
        return {
          status: 501,
          body: {
            ok: false,
            error: "Live resolution switching is unavailable on Xvfb; resolution applies at boot time.",
            restartRequired: true,
            restartHint: "Run `clouddive up --resolution <auto|WxH>`, then restart with `clouddive down && clouddive up`.",
            ...desktopResolutionMeta(),
          },
        };
      }
      if (targetW === desktopWidth && targetH === desktopHeight) {
        return { status: 200, body: { ok: true, changed: false, ...desktopResolutionMeta() } };
      }

      const xrandrRes = await applyXrandrResolution({
        width: targetW,
        height: targetH,
        display: DISPLAY_ID,
        env: childEnv,
        prevWidth: desktopWidth,
        prevHeight: desktopHeight,
        privilegeDrop,
      });

      // Reflow active Chrome windows BEFORE restarting ffmpeg so the first new-resolution
      // IDR keyframe captures the already-resized layout instead of encoding a stale half-frame.
      let daemonSynced = false;
      try {
        const daemonRes = await automationClient.call(
          "system.set_resolution",
          { width: targetW, height: targetH },
          { timeoutMs: 1800 },
        );
        daemonSynced = Boolean(daemonRes?.ok);
      } catch {}

      const changed = setDesktopResolution(targetW, targetH);
      resolutionSourceOverride = "runtime";

      markDirty();
      controlHub.touchActivity();
      const meta = desktopResolutionMeta();
      broadcastViewerEvent("resolution", meta);
      return {
        status: 200,
        body: {
          ok: true,
          changed,
          method: xrandrRes.method,
          output: xrandrRes.output,
          daemonSynced,
          ...meta,
        },
      };
    });
    return json(res, outcome.status, outcome.body);
  } catch (err) {
    return json(res, 502, {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      ...desktopResolutionMeta(),
    });
  }
}

async function handleFpsSwitchRequest(req, res) {
  let body;
  try {
    body = await readJson(req, 8 * 1024);
  } catch (err) {
    return json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
  }
  const raw = body?.fpsMode !== undefined ? body.fpsMode : body?.fps;
  if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
    const s = String(raw).trim().toLowerCase();
    if (!["auto", "default", "20", "30", "60"].includes(s)) {
      return json(res, 400, {
        ok: false,
        error: `Invalid fpsMode '${raw}'. Supported values: auto, 20, 30, 60.`,
        availableFpsModes: [...AVAILABLE_FPS_MODES],
      });
    }
  }
  const nextMode = normalizeFpsMode(raw);
  const result = streamHub.setFpsMode(nextMode);
  fpsSourceOverride = "runtime";
  controlHub.touchActivity();
  const curAutoReturnMs = controlHub.getAutoReturnMs();
  broadcastViewerEvent("preferences", {
    autoOverlay: autoOverlayEnabled,
    autoReturnMs: curAutoReturnMs,
    autoReturnEnabled: curAutoReturnMs > 0,
    runtimeMode: getRuntimeModeSnapshot(),
    fpsMode: result.fpsMode,
    fps: result.fps,
    autoFps: result.autoFps,
    cpuCount: result.cpuCount,
  });
  return json(res, 200, { ok: true, ...result });
}

async function handleLocaleRequest(req, res) {
  if (req.method === "GET") {
    return json(res, 200, {
      ok: true,
      ...buildLocalePublicSnapshot({ desktopRestarted: false }),
    });
  }
  if (req.method !== "POST") {
    return json(res, 405, { ok: false, error: "Method not allowed" });
  }
  let body;
  try {
    body = await readJson(req, 16 * 1024);
  } catch (err) {
    return json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json(res, 400, { ok: false, error: "Request body must be a JSON object." });
  }

  const hasLang = Object.prototype.hasOwnProperty.call(body, "lang") && body.lang !== undefined;
  const hasTz = Object.prototype.hasOwnProperty.call(body, "tz") && body.tz !== undefined;
  const hasViewerLang = Object.prototype.hasOwnProperty.call(body, "viewerLang") && body.viewerLang !== undefined;
  const hasSearchEngine = Object.prototype.hasOwnProperty.call(body, "searchEngine") && body.searchEngine !== undefined;
  const hasChromeTranslate = Object.prototype.hasOwnProperty.call(body, "chromeTranslate") && body.chromeTranslate !== undefined;
  if (!hasLang && !hasTz && !hasViewerLang && !hasSearchEngine && !hasChromeTranslate) {
    return json(res, 400, {
      ok: false,
      error: "Pass at least one of lang, tz, viewerLang, searchEngine, or chromeTranslate.",
    });
  }

  const applyToDesktop =
    body.applyToDesktop === undefined ? true : parseStrictBoolFlag(body.applyToDesktop);
  if (applyToDesktop === null) {
    return json(res, 400, { ok: false, error: "applyToDesktop must be a boolean." });
  }

  const nextUpdates = {};
  if (hasLang) {
    if (typeof body.lang !== "string") {
      return json(res, 400, { ok: false, error: "lang must be a string." });
    }
    const rawLang = body.lang.trim();
    if (!rawLang || /[\x00-\x1f\x7f'"`;$|&<>\\]/.test(rawLang)) {
      return json(res, 400, { ok: false, error: "Invalid lang value." });
    }
    if (rawLang.toLowerCase() === "auto") {
      nextUpdates.CLOUDDIVE_LANG = "auto";
    } else {
      const parsed = parseLangConfig(rawLang);
      if (!parsed.valid || !parsed.desktopLang) {
        return json(res, 400, { ok: false, error: parsed.warning || "Invalid lang format." });
      }
      nextUpdates.CLOUDDIVE_LANG = parsed.desktopLang;
    }
  }

  if (hasTz) {
    if (typeof body.tz !== "string") {
      return json(res, 400, { ok: false, error: "tz must be a string." });
    }
    const rawTz = body.tz.trim();
    if (!rawTz || /[\x00-\x1f\x7f'"`;$|&<>\\]/.test(rawTz)) {
      return json(res, 400, { ok: false, error: "Invalid tz value." });
    }
    if (rawTz.toLowerCase() === "auto") {
      nextUpdates.CLOUDDIVE_TZ = "auto";
    } else {
      const parsed = validateTimezone(rawTz);
      if (!parsed.valid || !parsed.timezone) {
        return json(res, 400, { ok: false, error: parsed.warning || "Invalid IANA timezone." });
      }
      nextUpdates.CLOUDDIVE_TZ = parsed.timezone;
    }
  }

  if (hasViewerLang) {
    if (typeof body.viewerLang !== "string") {
      return json(res, 400, { ok: false, error: "viewerLang must be a string." });
    }
    const rawVl = body.viewerLang.trim();
    if (!rawVl || /[\x00-\x1f\x7f'"`;$|&<>\\]/.test(rawVl)) {
      return json(res, 400, { ok: false, error: "Invalid viewerLang value." });
    }
    const parsed = parseViewerLangSetting(rawVl);
    if (!parsed.valid) {
      return json(res, 400, { ok: false, error: parsed.warning || "Invalid viewerLang (use auto, zh, or en)." });
    }
    nextUpdates.CLOUDDIVE_VIEWER_LANG = parsed.viewerLang;
  }

  if (hasSearchEngine) {
    if (typeof body.searchEngine !== "string") {
      return json(res, 400, { ok: false, error: "searchEngine must be a string." });
    }
    const normSe = body.searchEngine.trim().toLowerCase();
    if (!["auto", "google", "baidu", "bing", "duckduckgo"].includes(normSe)) {
      return json(res, 400, {
        ok: false,
        error: "Invalid searchEngine (use auto, google, baidu, bing, or duckduckgo).",
      });
    }
    nextUpdates.CLOUDDIVE_SEARCH_ENGINE = normSe;
  }

  if (hasChromeTranslate) {
    const parsed = parseStrictBoolFlag(body.chromeTranslate);
    if (parsed === null) {
      return json(res, 400, { ok: false, error: "chromeTranslate must be a boolean." });
    }
    nextUpdates.CLOUDDIVE_CHROME_TRANSLATE = parsed ? "1" : "0";
  }

  for (const [k, v] of Object.entries(nextUpdates)) {
    runtimeLocaleOverrides[k] = v;
    runtimeLocaleOverrideKeys.add(k);
    process.env[k] = v;
  }

  syncRuntimeLocaleState();

  let persisted = false;
  try {
    writeRuntimeLocaleFile(runtimeLocaleFilePath, runtimeLocaleOverrides);
    persisted = true;
  } catch (err) {
    console.warn(`[clouddive] warning: failed to persist runtime-locale.env: ${err instanceof Error ? err.message : String(err)}`);
  }

  const chromePolicyPath = process.env.CLOUDDIVE_CHROME_POLICY_FILE || "/etc/opt/chrome/policies/managed/clouddive.json";
  try {
    writeChromeManagedPolicyFile(chromePolicyPath, buildChromeManagedPolicy(desktopEnv, { workspaceDir: CWD }));
  } catch {}

  let desktopRestarted = false;
  if (applyToDesktop && (hasLang || hasTz || hasSearchEngine || hasChromeTranslate)) {
    try {
      const r = await restartDesktopSession({ reason: "locale-sync" });
      desktopRestarted = Boolean(r?.restarted);
    } catch (err) {
      return json(res, 502, {
        ok: false,
        error: `Locale saved, but desktop restart failed: ${err instanceof Error ? err.message : String(err)}`,
        ...buildLocalePublicSnapshot({ desktopRestarted: false, persisted }),
      });
    }
  }

  controlHub.touchActivity();
  const snapshot = buildLocalePublicSnapshot({ desktopRestarted, persisted });
  broadcastViewerEvent("locale", snapshot);
  try {
    broadcastViewerEvent("live_config", {
      ...liveConfigManager.getPublicConfig(),
      providersInfo: liveEngine.getProvidersInfo(),
    });
  } catch {}

  return json(res, 200, {
    ok: true,
    ...snapshot,
  });
}

async function handle(req, res) {
  const url = new URL(req.url ?? "/", "http://clouddive");
  const strippedPath = stripBasePath(url.pathname);
  if (strippedPath.exactBaseNoSlash && (req.method === "GET" || req.method === "HEAD")) {
    res.writeHead(302, {
      location: `${BASE_PATH}/${url.search}`,
      "cache-control": "no-store",
    });
    return res.end();
  }
  url.pathname = strippedPath.pathname;

  if (WRITE_HTTP_METHODS.has(req.method) && !bearerAuthorized(req) && !isOriginAllowed(req)) {
    return json(res, 403, { ok: false, error: "Forbidden cross-site origin." });
  }

  if (req.method === "GET" && url.pathname === "/health") {
    const [chrome, novnc, runtime] = await Promise.all([
      portOpen(CDP_PORT),
      portOpen(NOVNC_WS_PORT),
      automationClient.ping(500),
      audioHub.probePlaying(),
    ]);
    const viewer = displaySocketExists() || novnc;
    const stStats = streamHub.stats();
    return json(res, 200, {
      ok: true,
      version: BUILD_INFO.version,
      imageSha: BUILD_INFO.imageSha,
      builtAt: BUILD_INFO.builtAt,
      ready: existsSync(READY_FILE),
      profile: desktopEnv.profile || "standard",
      lowMem: Boolean(desktopEnv.lowMem),
      machineTier: MACHINE_TIER,
      effectiveMemMb: EFFECTIVE_MEM_MB,
      chromeRendererLimit: CHROME_RENDERER_LIMIT,
      agentPolicy: AGENT_POLICY,
      humanPacing: HUMAN_PACING,
      humanPacingMode: desktopEnv.humanPacingMode || "auto",
      tokenEpoch,
      region: desktopEnv.region || "auto",
      effectiveRegion: desktopEnv.effectiveRegion || "global",
      effectiveLang: desktopEnv.effectiveDesktopLang,
      effectiveChromeLang: desktopEnv.effectiveChromeLang,
      effectiveTimezone: desktopEnv.effectiveTimezone,
      searchEngine: desktopEnv.searchEngine,
      viewerLang: viewerLangDefault,
      derivedViewerLang: desktopEnv.derivedViewerLang || "",
      defaultLiveLang: desktopEnv.defaultLiveLang || "en-US",
      supportedLocales: [...desktopEnv.supportedLocales],
      maxBitrateKbps: MAX_BITRATE_KBPS,
      defaultQuality: stStats.defaultQuality,
      quality: stStats.defaultQuality,
      basePath: BASE_PATH,
      trustProxy: TRUST_PROXY.enabled,
      desktopSleeping,
      desktopSleepMs: DESKTOP_SLEEP_MS,
      ephemeral: EPHEMERAL,
      dropPrivileges: Boolean(privilegeDrop?.active),
      desktopUser: String(privilegeDrop?.desktopUser || "root"),
      audioEnabled: AUDIO_ENABLED,
      audioAvailable: audioHub.isAvailable(),
      audioPlaying: audioHub.isPlaying(),
      restoreFailed: existsSync(RESTORE_FAILED_FILE),
      chrome,
      viewer,
      runtime,
      idleMs: controlHub.getIdleMs(inflight),
      idleTimeoutMs: IDLE_TIMEOUT_MS,
      idleShutdownState,
      cpus: RUNTIME_CPU_COUNT,
      fps: stStats.fps,
      fpsMode: stStats.fpsMode,
      autoFps: stStats.autoFps,
      availableFpsModes: stStats.availableFpsModes,
      ...desktopResolutionMeta(),
    });
  }

  if ((req.method === "GET" || req.method === "HEAD") && isFavicon(url.pathname)) {
    return serveFavicon(res);
  }

  // Root landing & token unlock page (supports CNB onlyPreview: true direct browser access on /)
  if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/") {
    const ticketParam = url.searchParams.get("ticket");
    if (ticketParam && verifyTicket(ticketParam)) {
      const session = mintViewerSession();
      const cookieHeader = buildViewerCookieHeader(req, session.ticket, session.ttlMs);
      const langParam = normalizeUiLang(url.searchParams.get("lang"));
      const nextLoc = withBasePath(langParam ? `/viewer/index.html?lang=${langParam}` : "/viewer/index.html");
      res.writeHead(302, {
        location: nextLoc,
        "set-cookie": cookieHeader,
        "cache-control": "no-store",
      });
      return res.end();
    }
    if (viewerAuthorized(req)) {
      const slidingCookie = maybeBuildSlidingViewerCookie(req);
      res.writeHead(302, {
        location: withBasePath("/viewer/index.html"),
        "cache-control": "no-store",
        ...(slidingCookie ? { "set-cookie": slidingCookie } : {}),
      });
      return res.end();
    }
    return sendUnlockPage(res, 200, {
      headOnly: req.method === "HEAD",
      autoClaim: demoClaimArmed,
      lang: detectRequestUiLang(req, url, "zh"),
    });
  }

  // One-time 0-click auto-claim endpoint for public ephemeral demo (never triggered by GET/HEAD probes)
  if (url.pathname === "/viewer/demo-claim") {
    if (req.method !== "POST") {
      return json(res, 405, { ok: false, error: "Method not allowed" });
    }
    if (!demoClaimArmed) {
      return json(res, 403, { ok: false, error: "demo auto-claim is not available" });
    }
    // Atomic single-tick disarm before minting the session cookie
    demoClaimArmed = false;
    const session = mintViewerSession();
    const cookieHeader = buildViewerCookieHeader(req, session.ticket, session.ttlMs);
    return json(
      res,
      200,
      { ok: true, redirect: withBasePath("/viewer/index.html") },
      { "set-cookie": cookieHeader },
    );
  }

  // Token unlock endpoint (JSON or form-urlencoded) with timingSafeEqual + per-IP anti-brute-force rate limit
  if (url.pathname === "/viewer/login") {
    if (req.method !== "POST") {
      return json(res, 405, { ok: false, error: "Method not allowed" });
    }
    const clientIp = getLoginClientIp(req);
    const rl = checkLoginRateLimit(clientIp);
    if (rl.limited) {
      const ct = String(req.headers["content-type"] || "").toLowerCase();
      const acc = String(req.headers.accept || "").toLowerCase();
      if (ct.includes("application/x-www-form-urlencoded") && !acc.includes("application/json")) {
        const uiLang = detectRequestUiLang(req, url, "zh");
        return sendUnlockPage(res, 429, {
          lang: uiLang,
          errorMessage: uiLang === "en"
            ? `Too many attempts. Wait ${rl.retryAfterSec}s and try again.`
            : `尝试次数过多，请等待 ${rl.retryAfterSec} 秒后重试。`,
          extraHeaders: { "retry-after": String(rl.retryAfterSec) },
        });
      }
      return json(
        res,
        429,
        {
          ok: false,
          error: "Too many failed unlock attempts. Please try again later.",
          retryAfter: rl.retryAfterSec,
        },
        { "retry-after": String(rl.retryAfterSec) },
      );
    }

    let payload;
    try {
      payload = await readLoginPayload(req, 8192);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Invalid login request.";
      return json(res, /too large/i.test(msg) ? 413 : 400, { ok: false, error: msg });
    }

    const givenBuf = Buffer.from(payload.token);
    const matched =
      currentApiTokenBuf.length > 0 &&
      givenBuf.length === currentApiTokenBuf.length &&
      timingSafeEqual(givenBuf, currentApiTokenBuf);

    if (!matched) {
      recordLoginFailure(clientIp);
      if (payload.wantsHtml) {
        const uiLang = detectRequestUiLang(req, url, "zh");
        return sendUnlockPage(res, 401, {
          lang: uiLang,
          errorMessage: uiLang === "en" ? "Invalid access token. Please try again." : "访问口令不正确，请重试。",
        });
      }
      return json(res, 401, { ok: false, error: "Invalid access token." });
    }

    clearLoginFailures(clientIp);
    demoClaimArmed = false;
    const session = mintViewerSession();
    const cookieHeader = buildViewerCookieHeader(req, session.ticket, session.ttlMs);
    if (payload.wantsHtml) {
      res.writeHead(302, {
        location: withBasePath("/viewer/index.html"),
        "set-cookie": cookieHeader,
        "cache-control": "no-store",
      });
      return res.end();
    }
    return json(
      res,
      200,
      { ok: true, redirect: withBasePath("/viewer/index.html") },
      { "set-cookie": cookieHeader },
    );
  }

  // Sliding session refresh endpoint: strictly requires a valid existing viewer session; never renews expired cookies
  if (url.pathname === "/viewer/session/refresh") {
    if (req.method !== "POST") {
      return json(res, 405, { ok: false, error: "Method not allowed" });
    }
    if (!viewerAuthorized(req)) {
      return json(res, 401, { ok: false, error: "unauthorized" });
    }
    const session = mintViewerSession();
    const cookieHeader = buildViewerCookieHeader(req, session.ticket, session.ttlMs);
    return json(
      res,
      200,
      { ok: true, expiresAt: session.expiresAt, ttlMs: session.ttlMs },
      { "set-cookie": cookieHeader },
    );
  }

  // Viewer ticket exchange on GET /viewer or /viewer/index.html?ticket=...
  if (req.method === "GET" && (url.pathname === "/viewer" || url.pathname === "/viewer/" || url.pathname === "/viewer/index.html")) {
    const ticket = url.searchParams.get("ticket");
    if (ticket && verifyTicket(ticket)) {
      const isEmbed = url.searchParams.get("embed") === "1";
      const modeParam = url.searchParams.get("mode");
      const qualityParam = url.searchParams.get("quality");
      const overlayParam = url.searchParams.get("overlay");
      const overlayParsed = overlayParam !== null ? parseStrictBoolFlag(overlayParam) : null;
      const session = mintViewerSession();
      const cookieHeader = buildViewerCookieHeader(req, session.ticket, session.ttlMs);
      if (isEmbed && url.pathname === "/viewer/index.html") {
        if (desktopSleeping) {
          await ensureDesktopServices();
        }
        const fullPath = resolve(VIEWER_DIR, "index.html");
        const info = await stat(fullPath).catch(() => null);
        if (!info?.isFile()) return json(res, 404, { error: "not found" });
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-length": info.size,
          "set-cookie": cookieHeader,
          "cache-control": "no-store",
        });
        createReadStream(fullPath).pipe(res);
        return;
      }
      const nextParams = new URLSearchParams();
      if (isEmbed) nextParams.set("embed", "1");
      const langParam = normalizeUiLang(url.searchParams.get("lang"));
      if (langParam) nextParams.set("lang", langParam);
      if (modeParam && ["auto", "h264", "jpeg", "novnc"].includes(modeParam)) nextParams.set("mode", modeParam);
      if (qualityParam && ["sd", "hd", "ultra"].includes(qualityParam.toLowerCase())) nextParams.set("quality", qualityParam.toLowerCase());
      if (overlayParsed !== null) nextParams.set("overlay", overlayParsed ? "1" : "0");
      if (isEmbed) nextParams.set("ticket", ticket);
      const q = nextParams.toString();
      res.writeHead(302, {
        location: withBasePath(`/viewer/index.html${q ? `?${q}` : ""}`),
        "set-cookie": cookieHeader,
        "cache-control": "no-store",
      });
      return res.end();
    }
  }

  // Viewer control toggle (instant in-memory transition + millisecond waiter wakeup)
  if (req.method === "POST" && url.pathname === "/viewer/control") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    const body = await readJson(req);
    const control = body.control === "user" ? "user" : body.control === "agent" ? "agent" : null;
    if (!control) return json(res, 400, { error: "Pass control: 'user' or 'agent'." });
    markDirty();
    const out = controlHub.setOwner(
      control,
      typeof body.revision === "number" ? body.revision : undefined,
      { reason: control === "agent" ? "viewer_return" : "viewer_takeover" },
    );
    return json(res, 200, out);
  }

  // Live resolution switching (Xtigervnc + xrandr, graceful 501 fallback on Xvfb)
  if (req.method === "POST" && url.pathname === "/viewer/resolution") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    return handleResolutionSwitchRequest(req, res);
  }

  // Live stream FPS switching (auto CPU-matched / 20 / 30 / 60 fps)
  if (req.method === "POST" && url.pathname === "/viewer/fps") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    return handleFpsSwitchRequest(req, res);
  }

  // Viewer-initiated encrypted snapshot save (restarts Chrome automatically so session stays live)
  if (req.method === "POST" && url.pathname === "/viewer/save") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    if (!isJsonContentType(req)) {
      return json(res, 415, { ok: false, error: "Content-Type must be application/json." });
    }
    const body = await readJson(req, 16 * 1024).catch(() => ({}));
    const result = await runSave({
      reason: "viewer-manual",
      force: Boolean(body?.force),
      restartChrome: body?.restartChrome !== false,
      willShutdown: false,
    });
    return json(res, result.ok ? 200 : 409, result);
  }

  // Viewer-initiated one-click save & self-shutdown (requires JSON + explicit confirm: true)
  if (req.method === "POST" && url.pathname === "/viewer/shutdown") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    if (!isJsonContentType(req)) {
      return json(res, 415, { ok: false, error: "Content-Type must be application/json." });
    }
    const body = await readJson(req, 16 * 1024).catch(() => ({}));
    if (body?.confirm !== true) {
      return json(res, 400, {
        ok: false,
        code: "CONFIRM_REQUIRED",
        error: "Pass confirm: true to shut down this cloud desktop.",
      });
    }
    const out = await runSelfShutdown({
      reason: "viewer-shutdown",
      skipSave: Boolean(body?.skipSave),
      forceSave: Boolean(body?.force),
    });
    return json(res, out.status || (out.ok ? 200 : 500), out);
  }

  // Human-initiated link opening from Viewer (e.g. clicking a link in AI Chat) -> opens in cloud Chrome
  if (req.method === "POST" && url.pathname === "/viewer/browser/open") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    let body;
    try {
      body = await readJson(req, 32 * 1024);
    } catch (err) {
      return json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    const out = await dispatchViewerBrowserOpen({
      url: body?.url,
      newTab: body?.newTab !== false,
    });
    return json(res, out.status, out.body);
  }

  // Lightweight remote browser chrome state (CDP /json/list over loopback; read-only, zero Playwright overhead)
  if (req.method === "GET" && url.pathname === "/viewer/browser/state") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    const snap = await getViewerBrowserStateSnapshot();
    return json(res, 200, snap);
  }

  // Human-initiated remote browser bar navigation (goto/back/forward/reload/new_tab/switch_tab/close_tab)
  if (req.method === "POST" && url.pathname === "/viewer/browser/nav") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    let body;
    try {
      body = await readJson(req, 32 * 1024);
    } catch (err) {
      return json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    const out = await dispatchViewerBrowserNav(body);
    return json(res, out.status, out.body);
  }

  if (req.method === "GET" && url.pathname === "/viewer/live/providers") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    const slidingCookie = maybeBuildSlidingViewerCookie(req);
    const livePub = liveConfigManager.getPublicConfig();
    return json(
      res,
      200,
      {
        ok: true,
        ...livePub.providersInfo,
        liveConfig: livePub,
        activeSessions: liveEngine.activeCount(),
      },
      slidingCookie ? { "set-cookie": slidingCookie } : {},
    );
  }

  if (url.pathname === "/viewer/live/config") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    return handleLiveConfigRequest(req, res, { isBearerRoute: false });
  }

  if (req.method === "POST" && url.pathname === "/viewer/live/test") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    return handleLiveTestRequest(req, res);
  }

  // Built-in AI Chat Drawer routes (protected by viewerAuthorized; never returns plaintext keys)
  if (url.pathname === "/viewer/chat/config") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    return handleChatConfigRequest(req, res, { isBearerRoute: false });
  }

  if (req.method === "POST" && url.pathname === "/viewer/chat/test") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    return handleChatTestRequest(req, res);
  }

  if (req.method === "POST" && url.pathname === "/viewer/chat/probe") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    // A model ID can be tested before saving it. Never forward stored keys to a
    // caller-supplied URL, follow redirects, or echo any request / upstream body.
    let body;
    try {
      body = await readJson(req, 4096);
    } catch {
      return json(res, 400, { ok: false, message: "无效的检测请求。" });
    }
    const cfg = chatSecrets.getResolvedConfig();
    if ((body?.provider || cfg.provider) === "cnb" && !isCnbPipelineAiAvailable()) {
      return json(res, 400, { ok: false, message: CNB_AI_UNAVAILABLE });
    }
    const model = body?.model ?? cfg.model;
    if (typeof model !== "string" || model.length > 160 || /[\x00-\x1f\x7f]/.test(model) ||
        (cfg.apiKey && model.includes(cfg.apiKey)) || (process.env.CNB_TOKEN && model.includes(process.env.CNB_TOKEN)) ||
        (body?.provider && body.provider !== cfg.provider)) {
      return json(res, 400, { ok: false, message: "请检查模型名称，并先保存供应商配置。" });
    }
    return json(res, 200, await probeChatModel({ ...cfg, model: model.trim() }));
  }

  if (req.method === "GET" && url.pathname === "/viewer/chat/models") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    const reqProvider = String(url.searchParams.get("provider") || "").trim().toLowerCase();
    const forceRefresh = parseTruthyFlag(url.searchParams.get("refresh"), false);
    const resolved = chatSecrets.getResolvedConfig();
    const targetProvider = reqProvider || resolved.provider;
    if (!CHAT_PROVIDERS[targetProvider]) {
      return json(res, 400, { ok: false, error: "不支持该对话供应商。" });
    }
    const targetCurrentModel =
      targetProvider === resolved.provider ? resolved.model : CHAT_PROVIDERS[targetProvider].defaultModel;
    const cacheKey = `${targetProvider}|${targetProvider === resolved.provider ? resolved.baseUrl : "default"}`;
    const cached = !forceRefresh ? chatModelsCache.get(cacheKey) : null;
    if (cached && Date.now() - cached.fetchedAt < CHAT_MODELS_CACHE_TTL_MS) {
      const fallback = !cached.result.live && targetCurrentModel && !cached.result.models.includes(targetCurrentModel)
        ? filterAndRankChatModels([targetCurrentModel, ...cached.result.models], targetProvider, targetCurrentModel)
        : null;
      return json(res, 200, {
        ...cached.result,
        ...fallback,
        currentModel: targetCurrentModel,
        cached: true,
      });
    }
    try {
      const result = await chatSecrets.fetchAvailableModels({ provider: targetProvider });
      if (chatModelsCache.size >= 32 && !chatModelsCache.has(cacheKey)) {
        const oldestKey = chatModelsCache.keys().next().value;
        if (oldestKey !== undefined) chatModelsCache.delete(oldestKey);
      }
      chatModelsCache.set(cacheKey, { fetchedAt: Date.now(), result });
      return json(res, 200, { ...result, cached: false });
    } catch (err) {
      const status = err instanceof ChatSecretError ? err.statusCode : 400;
      return json(res, status, {
        ok: false,
        error: redactChatSecrets(err instanceof Error ? err.message : String(err), chatSecrets.getSecretValues()),
      });
    }
  }

  if (req.method === "GET" && url.pathname === "/viewer/chat/history") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    const pendingReturn = chatAgent.getPendingReturn?.() || null;
    return json(res, 200, {
      ok: true,
      busy: chatAgent.isBusy(),
      awaitingReturn: Boolean(pendingReturn),
      pendingReturn,
      messages: chatAgent.getPublicHistory(),
    });
  }

  if (req.method === "POST" && url.pathname === "/viewer/chat/abort") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    const out = chatAgent.abortActive();
    return json(res, 200, { ok: true, ...out });
  }

  if (req.method === "POST" && url.pathname === "/viewer/chat/clear") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    const out = chatAgent.clearHistory();
    return json(res, 200, { ok: true, ...out });
  }

  if (req.method === "POST" && url.pathname === "/viewer/chat/send") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    let body;
    try {
      body = await readJson(req, 8 * 1024 * 1024);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return json(res, /too large/i.test(msg) ? 413 : 400, { ok: false, error: msg });
    }
    const resumeFromHandoff = body?.resumeFromHandoff === true;
    const resumeRevision = body?.resumeRevision;
    const message = String(body?.message ?? "").trim();
    const rawAttachments = !resumeFromHandoff && Array.isArray(body?.attachments) ? body.attachments : [];
    if (!resumeFromHandoff && !message && rawAttachments.length === 0) {
      return json(res, 400, { ok: false, error: "请输入消息内容或添加附件。" });
    }
    if (resumeFromHandoff) {
      if (chatAgent.isBusy() || !chatAgent.getPendingReturn?.()) {
        return json(res, 200, { ok: true, alreadyResumed: true });
      }
    } else if (chatAgent.isBusy()) {
      return json(res, 409, { ok: false, error: "当前已有对话正在执行，请先点击「停止」或等待完成。" });
    }
    const cfgCheck = chatSecrets.getResolvedConfig();
    if (!cfgCheck.configured) {
      return json(res, 400, {
        ok: false,
        needsConfig: true,
        needsModel: cfgCheck.needsModel,
        error: cfgCheck.provider === "cnb" ? CNB_AI_UNAVAILABLE : cfgCheck.needsModel
          ? `已检测到 ${cfgCheck.providerSpec.label} 密钥，请先配置模型名称 / 接入点 ID。`
          : "尚未配置 AI 对话供应商与 API Key，请先点击右上角齿轮（⚙）完成配置。",
      });
    }

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.flushHeaders?.();

    const ac = new AbortController();
    const onDisconnect = () => ac.abort();
    req.once("aborted", onDisconnect);
    res.once("close", onDisconnect);

    const chatKeepaliveTimer = setInterval(() => {
      if (res.writableEnded || res.destroyed) return;
      try {
        res.write(": keepalive\n\n");
      } catch {}
    }, CHAT_SSE_KEEPALIVE_MS);
    chatKeepaliveTimer.unref?.();

    const sanitizeChatLog = (raw) =>
      redactText(redactChatSecrets(String(raw ?? ""), chatSecrets.getSecretValues()))
        .replace(/[\r\n\t]+/g, " ")
        .trim()
        .slice(0, 180);

    const chatStartedAt = Date.now();
    let chatHandoffNotified = false;
    const writeSse = (eventName, payload, meta = null) => {
      if (eventName === "error") {
        console.error(`[clouddive-chat] error: ${sanitizeChatLog(payload?.message || "unknown")}`);
        notifyWebhook.emit("error", {
          durationMs: Math.max(0, Date.now() - chatStartedAt),
          reason: "chat_error",
          error: payload?.message || "Chat execution failed.",
        });
      } else if (eventName === "handoff") {
        chatHandoffNotified = true;
        notifyWebhook.emit("handoff", {
          reason: payload?.externalHandoffWaiting ? "external_handoff_waiting" : "chat_handoff",
          message: payload?.message || "",
          toolName: payload?.toolName || "",
          action: payload?.action || "",
          externalHandoffWaiting: Boolean(payload?.externalHandoffWaiting),
        });
      } else if (eventName === "done") {
        if (payload?.awaitingReturn && !chatHandoffNotified) {
          chatHandoffNotified = true;
          notifyWebhook.emit("handoff", {
            reason: "chat_awaiting_return",
            message: "Waiting for human action and Return to Agent.",
            revision: payload?.awaitingReturnRevision,
          });
        }
        notifyWebhook.emit("done", {
          durationMs: Math.max(0, Date.now() - chatStartedAt),
          stepsCount: Number(payload?.toolCallsCount) || 0,
          iterations: Number(payload?.iterations) || 0,
          reason: payload?.reason || "stop",
          aborted: Boolean(payload?.aborted),
          abortReason: payload?.abortReason || undefined,
          handoff: Boolean(payload?.handoff),
          awaitingReturn: Boolean(payload?.awaitingReturn),
        });
      } else if (eventName === "tool_result" && payload && !payload.ok && !payload.handoff) {
        const secrets = getAllRuntimeSecrets();
        console.error(
          formatChatToolErrorLog(payload, {
            secrets,
            redactExtra: (raw) => redactChatSecrets(raw, secrets),
            errorSensitive: Boolean(meta?.errorSensitive),
          }),
        );
      }
      if (res.writableEnded || res.destroyed) return;
      try {
        res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
      } catch {}
    };

    try {
      await chatAgent.sendMessage({
        message,
        attachScreen: resumeFromHandoff ? false : body?.attachScreen === true,
        attachments: rawAttachments,
        resumeFromHandoff,
        resumeRevision,
        signal: ac.signal,
        emit: writeSse,
      });
    } catch (err) {
      const safeErr = sanitizeChatLog(err instanceof Error ? err.message : String(err));
      console.error(`[clouddive-chat] send_error: ${safeErr}`);
      writeSse("error", { message: redactChatSecrets(err instanceof Error ? err.message : String(err), chatSecrets.getSecretValues()) });
    } finally {
      clearInterval(chatKeepaliveTimer);
      req.removeListener("aborted", onDisconnect);
      res.removeListener("close", onDisconnect);
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/viewer/feedback/meta") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    return json(res, 200, feedbackCtrl.getPublicMeta(url.searchParams.get("platform") || ""));
  }

  if (req.method === "POST" && url.pathname === "/viewer/feedback/draft") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    let body;
    try {
      body = await readJson(req, 64 * 1024);
    } catch (err) {
      return json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    try {
      const out = await feedbackCtrl.draft({
        text: body?.text ?? body?.body ?? body?.description ?? "",
        type: body?.type || "feature",
        lang: body?.lang || detectRequestUiLang(req, url, "zh"),
      });
      return json(res, 200, out);
    } catch (err) {
      const status = err?.statusCode || 500;
      return json(res, status, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (req.method === "POST" && url.pathname === "/viewer/feedback") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    let body;
    try {
      body = await readJson(req, 128 * 1024);
    } catch (err) {
      return json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    try {
      const out = await feedbackCtrl.submit({
        type: body?.type,
        title: body?.title,
        body: body?.body,
        description: body?.description,
        steps: body?.steps,
        expected: body?.expected,
        includeEnv: body?.includeEnv !== false,
        clientInfo: body?.clientInfo,
        platform: body?.platform,
        labels: body?.labels,
        lang: body?.lang || detectRequestUiLang(req, url, "zh"),
      });
      return json(res, 200, out);
    } catch (err) {
      const status = err?.statusCode || 500;
      return json(res, status, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (req.method === "GET" && url.pathname === "/viewer/state") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    const slidingCookie = maybeBuildSlidingViewerCookie(req);
    const lc = controlHub.getLifecycle();
    const [chrome, novnc, runtime] = await Promise.all([
      portOpen(CDP_PORT),
      portOpen(NOVNC_WS_PORT),
      automationClient.ping(250),
      audioHub.probePlaying(),
    ]);
    const viewer = displaySocketExists() || novnc;
    return json(res, 200, {
      ok: true,
      version: BUILD_INFO.version,
      imageSha: BUILD_INFO.imageSha,
      builtAt: BUILD_INFO.builtAt,
      backend: detectRuntimeBackend(process.env),
      ...controlHub.getFullSnapshot(),
      autoReturnEnabled: controlHub.getAutoReturnMs() > 0,
      overlays: currentOverlays(),
      stream: streamHub.stats(),
      audio: audioHub.stats(),
      audioEnabled: AUDIO_ENABLED,
      audioAvailable: audioHub.isAvailable(),
      audioPlaying: audioHub.isPlaying(),
      live: { ...liveEngine.getProvidersInfo(), activeSessions: liveEngine.activeCount() },
      chat: (() => {
        const c = chatSecrets.getPublicConfig();
        return { configured: c.configured, provider: c.provider, model: c.model, source: c.source };
      })(),
      runtimeMode: getRuntimeModeSnapshot(),
      lifecycle: lc.phase,
      lifecycleDetail: lc,
      demoClaimArmed,
      workspaceDir: resolve(CWD),
      idleMs: controlHub.getIdleMs(inflight),
      idleTimeoutMs: IDLE_TIMEOUT_MS,
      idleShutdownState,
      desktopSleeping,
      desktopSleepMs: DESKTOP_SLEEP_MS,
      trustProxy: TRUST_PROXY.enabled,
      trustProxyMode: TRUST_PROXY.mode,
      selfShutdown: getSelfShutdownCapabilities(process.env),
      health: {
        ready: existsSync(READY_FILE),
        restoreFailed: existsSync(RESTORE_FAILED_FILE),
        chrome,
        viewer,
        runtime,
      },
      ...desktopEnvPublicMeta(),
      ...desktopResolutionMeta(),
    }, slidingCookie ? { "set-cookie": slidingCookie } : {});
  }

  // Viewer Web Tool Drawer: sandboxed workspace file listing, upload, download, mkdir, rename, delete, preview, clipboard, and bounded /viewer/exec
  if (url.pathname === "/viewer/clipboard") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    return handleClipboardRequest(req, res, { isBearerRoute: false });
  }

  if (url.pathname === "/viewer/clipboard/image") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    return handleClipboardImageRequest(req, res, url);
  }

  if (req.method === "GET" && url.pathname === "/viewer/files") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    try {
      const listing = await listWorkspaceDirectory(CWD, url.searchParams.get("dir") || "");
      return json(res, 200, listing);
    } catch (err) {
      const code = err instanceof ViewerToolError ? err.statusCode : 500;
      return json(res, code, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (req.method === "DELETE" && url.pathname === "/viewer/files") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    try {
      const deleted = await deleteWorkspaceEntry(CWD, url.searchParams.get("path") || "");
      markDirty();
      return json(res, 200, deleted);
    } catch (err) {
      const code = err instanceof ViewerToolError ? err.statusCode : 500;
      return json(res, code, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (req.method === "POST" && url.pathname === "/viewer/files/mkdir") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    try {
      const body = await readJson(req, 32 * 1024);
      const created = await createWorkspaceDirectory(CWD, body);
      markDirty();
      return json(res, 200, created);
    } catch (err) {
      const code = err instanceof ViewerToolError ? err.statusCode : 400;
      return json(res, code, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (req.method === "POST" && url.pathname === "/viewer/files/rename") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    try {
      const body = await readJson(req, 32 * 1024);
      const moved = await renameWorkspaceEntry(CWD, body);
      markDirty();
      return json(res, 200, moved);
    } catch (err) {
      const code = err instanceof ViewerToolError ? err.statusCode : 400;
      return json(res, code, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (req.method === "GET" && url.pathname === "/viewer/files/preview") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    try {
      const preview = await preparePreviewFile(CWD, url.searchParams.get("path") || "");
      if (preview.kind === "image") {
        res.writeHead(200, {
          "content-type": preview.mime,
          "content-length": preview.size,
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
          "content-security-policy": "default-src 'none'",
        });
        return pipeline(createReadStream(preview.targetReal), res);
      }
      return json(res, 200, preview.payload, {
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'",
      });
    } catch (err) {
      const code = err instanceof ViewerToolError ? err.statusCode : 500;
      return json(res, code, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (req.method === "POST" && url.pathname === "/viewer/files/upload") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    try {
      const uploaded = await handleViewerUpload(req, url, CWD, { maxBytes: VIEWER_UPLOAD_MAX_BYTES });
      markDirty();
      return json(res, 200, uploaded);
    } catch (err) {
      const code = err instanceof ViewerToolError ? err.statusCode : 500;
      return json(res, code, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (req.method === "GET" && url.pathname === "/viewer/files/download") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    try {
      const dl = await prepareDownloadFile(CWD, url.searchParams.get("path") || "");
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": dl.size,
        "content-disposition": dl.contentDisposition,
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      });
      return pipeline(createReadStream(dl.targetReal), res);
    } catch (err) {
      const code = err instanceof ViewerToolError ? err.statusCode : 500;
      return json(res, code, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (req.method === "POST" && url.pathname === "/viewer/exec") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    try {
      const body = await readJson(req, 64 * 1024);
      const spec = await normalizeViewerExecRequest(body, CWD);
      markDirty();
      const out = await executeShellCommand({
        command: spec.command,
        cwd: spec.cwd,
        env: childEnv,
        timeoutMs: spec.timeoutMs,
        maxOutputBytes: VIEWER_EXEC_MAX_OUTPUT_BYTES,
        privilegeDrop,
      });
      return json(res, 200, {
        ok: out.exitCode === 0 && !out.timedOut,
        exitCode: out.exitCode,
        stdout: out.stdout,
        stderr: out.stderr,
        timedOut: out.timedOut,
        durationMs: out.durationMs,
        cwd: spec.cwd,
      });
    } catch (err) {
      const code = err instanceof ViewerToolError ? err.statusCode : 400;
      return json(res, code, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (url.pathname === "/viewer/locale") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    return handleLocaleRequest(req, res);
  }

  // Viewer preferences (read/toggle server-side display preferences only; runtimeMode mutations are Bearer-only on POST /runtime/mode)
  if (url.pathname === "/viewer/preferences") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    if (req.method === "GET") {
      const autoReturnMs = controlHub.getAutoReturnMs();
      return json(res, 200, {
        ok: true,
        autoOverlay: autoOverlayEnabled,
        autoReturnMs,
        autoReturnEnabled: autoReturnMs > 0,
        runtimeMode: getRuntimeModeSnapshot(),
      });
    }
    if (req.method === "POST") {
      let body;
      try {
        body = await readJson(req, 16 * 1024);
      } catch (err) {
        return json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      if (hasRuntimeModeFields(body)) {
        return json(res, 403, {
          ok: false,
          code: "RUNTIME_MODE_BEARER_ONLY",
          error: "Modifying runtimeMode requires Bearer management authentication on POST /runtime/mode.",
        });
      }
      const hasAutoOverlay = body && Object.prototype.hasOwnProperty.call(body, "autoOverlay");
      const hasAutoReturnMs = body && Object.prototype.hasOwnProperty.call(body, "autoReturnMs");
      const hasAutoReturnEnabled = body && Object.prototype.hasOwnProperty.call(body, "autoReturnEnabled");
      if (!hasAutoOverlay && !hasAutoReturnMs && !hasAutoReturnEnabled) {
        return json(res, 400, {
          ok: false,
          error: "Pass autoOverlay, autoReturnEnabled, or autoReturnMs.",
        });
      }

      let nextAutoOverlay = autoOverlayEnabled;
      if (hasAutoOverlay) {
        const parsed = parseStrictBoolFlag(body.autoOverlay);
        if (parsed === null) {
          return json(res, 400, { ok: false, error: "Pass autoOverlay: true or false." });
        }
        nextAutoOverlay = parsed;
      }

      let nextAutoReturnInput = undefined;
      if (hasAutoReturnEnabled) {
        const parsedEnabled = parseStrictBoolFlag(body.autoReturnEnabled);
        if (parsedEnabled === null) {
          return json(res, 400, { ok: false, error: "Pass autoReturnEnabled: true or false." });
        }
        nextAutoReturnInput = parsedEnabled;
      }
      if (hasAutoReturnMs) {
        const rawMs = body.autoReturnMs;
        if (rawMs === null || rawMs === undefined || rawMs === "") {
          return json(res, 400, { ok: false, error: "Pass autoReturnMs as 0 or positive milliseconds (5000..3600000)." });
        }
        if (typeof rawMs === "boolean") {
          nextAutoReturnInput = rawMs;
        } else if (typeof rawMs === "string" && ["0", "off", "false", "no", "none", "disabled"].includes(rawMs.trim().toLowerCase())) {
          nextAutoReturnInput = 0;
        } else {
          const n = Number(rawMs);
          if (!Number.isFinite(n) || n < 0) {
            return json(res, 400, { ok: false, error: "Pass autoReturnMs as 0 or positive milliseconds (5000..3600000)." });
          }
          nextAutoReturnInput = n;
        }
      }

      let clearedAutoOverlays = 0;
      if (hasAutoOverlay) {
        autoOverlayEnabled = nextAutoOverlay;
        autoOverlaySourceOverride = "runtime";
        if (!autoOverlayEnabled) {
          clearedAutoOverlays = clearAllAutoOverlays();
        }
      }
      if (nextAutoReturnInput !== undefined) {
        try {
          controlHub.setAutoReturnMs(nextAutoReturnInput);
          autoReturnSourceOverride = "runtime";
        } catch (err) {
          return json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      }

      const autoReturnMs = controlHub.getAutoReturnMs();
      const autoReturnEnabled = autoReturnMs > 0;
      const modeSnapshot = getRuntimeModeSnapshot();
      broadcastViewerEvent("preferences", {
        autoOverlay: autoOverlayEnabled,
        autoReturnMs,
        autoReturnEnabled,
        runtimeMode: modeSnapshot,
      });
      return json(res, 200, {
        ok: true,
        autoOverlay: autoOverlayEnabled,
        autoReturnMs,
        autoReturnEnabled,
        clearedAutoOverlays,
        runtimeMode: modeSnapshot,
      });
    }
    return json(res, 405, { error: "Method not allowed" });
  }

  // Real-time SSE channel for Skydive Overlay, lifecycle & control handoff state (excluded from idleMs)
  if (req.method === "GET" && url.pathname === "/viewer/events") {
    if (!viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    const slidingCookie = maybeBuildSlidingViewerCookie(req);
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
      ...(slidingCookie ? { "set-cookie": slidingCookie } : {}),
    });
    res.flushHeaders?.();
    viewerEventClients.add(res);
    clipboardWatcher.setActive(true);
    audioHub.setPlayingWatchActive(true);
    const curAutoReturnMs = controlHub.getAutoReturnMs();
    const curModeSnapshot = getRuntimeModeSnapshot();
    res.write(`event: control\ndata: ${JSON.stringify(controlHub.getFullSnapshot())}\n\n`);
    res.write(`event: overlay_sync\ndata: ${JSON.stringify({ items: currentOverlays() })}\n\n`);
    res.write(`event: lifecycle\ndata: ${JSON.stringify(controlHub.getLifecycle())}\n\n`);
    res.write(
      `event: preferences\ndata: ${JSON.stringify({
        autoOverlay: autoOverlayEnabled,
        autoReturnMs: curAutoReturnMs,
        autoReturnEnabled: curAutoReturnMs > 0,
        runtimeMode: curModeSnapshot,
      })}\n\n`,
    );
    res.write(`event: runtime_mode\ndata: ${JSON.stringify(curModeSnapshot)}\n\n`);
    res.write(
      `event: audio_state\ndata: ${JSON.stringify({
        audioAvailable: audioHub.isAvailable(),
        audioPlaying: audioHub.isPlaying(),
        audio: audioHub.stats(),
      })}\n\n`,
    );
    res.on("close", () => {
      removeViewerEventClient(res);
    });
    return;
  }

  // Serve viewer static assets directly from Node
  const vPath = viewerAssetPath(url.pathname);
  if (vPath && (req.method === "GET" || req.method === "HEAD")) {
    const isViewerModule = CLIENT_VIEWER_MODULES.has(vPath);
    const isPublicStaticLib = isViewerModule || vPath.startsWith("/core/") || vPath.startsWith("/vendor/");
    if (!isPublicStaticLib && !viewerAuthorized(req)) return json(res, 401, { error: "unauthorized" });
    let fullPath = resolve(VIEWER_DIR, vPath.slice(1));
    if (!fullPath.startsWith(VIEWER_DIR + "/")) return json(res, 403, { error: "forbidden" });
    let info = await stat(fullPath).catch(() => null);
    if (!info?.isFile() && isViewerModule) {
      fullPath = resolve(RUNTIME_DIR, vPath.slice(1));
      info = await stat(fullPath).catch(() => null);
    }
    if (!info?.isFile() && vPath === "/index.html") {
      fullPath = resolve(RUNTIME_DIR, "viewer.html");
      info = await stat(fullPath).catch(() => null);
    }
    if (!info?.isFile()) return json(res, 404, { error: "not found" });
    if (vPath === "/index.html" && desktopSleeping) {
      await ensureDesktopServices();
    }
    const contentType = MIME_TYPES[extname(fullPath).toLowerCase()] || "application/octet-stream";
    const cacheControl = vPath === "/index.html" || isViewerModule ? "no-store" : "public, max-age=3600";
    const slidingCookie = vPath === "/index.html" ? maybeBuildSlidingViewerCookie(req) : null;
    res.writeHead(200, {
      "content-type": contentType,
      "content-length": info.size,
      "cache-control": cacheControl,
      ...(slidingCookie ? { "set-cookie": slidingCookie } : {}),
    });
    if (req.method === "HEAD") return res.end();
    return pipeline(createReadStream(fullPath), res);
  }

  // All remaining API routes require Bearer token.
  if (!bearerAuthorized(req)) return json(res, 401, { error: "unauthorized" });

  if (url.pathname === "/runtime/mode") {
    if (req.method === "GET") {
      return json(res, 200, { ok: true, runtimeMode: getRuntimeModeSnapshot() });
    }
    if (req.method === "POST") {
      let body;
      try {
        body = await readJson(req, 16 * 1024);
      } catch (err) {
        return json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      const modeRes = applyRuntimeModePatch(runtimeMode, body);
      if (!modeRes.ok) {
        return json(res, modeRes.statusCode || 400, {
          ok: false,
          ...(modeRes.code ? { code: modeRes.code } : {}),
          error: modeRes.error,
          ...(modeRes.runtimeMode ? { runtimeMode: modeRes.runtimeMode } : {}),
        });
      }
      // Atomic single-tick exit from hybrid + memory-only: clear host-managed override, advance modeEpoch,
      // clear chatModelsCache, and broadcast SSE in consistent order (chat_config -> runtime_mode -> preferences).
      let clearedHostManaged = false;
      if (modeRes.exitedHybridMemoryOnly) {
        const clr = chatSecrets.clearHostManagedMemoryOverride();
        clearedHostManaged = Boolean(clr.cleared);
        chatModelsCache.clear();
      }
      runtimeMode = modeRes.runtimeMode;
      const modeSnapshot = getRuntimeModeSnapshot();
      const curAutoReturnMs = controlHub.getAutoReturnMs();
      if (modeRes.exitedHybridMemoryOnly) {
        broadcastViewerEvent("chat_config", chatSecrets.getPublicConfig());
      }
      broadcastViewerEvent("runtime_mode", modeSnapshot);
      broadcastViewerEvent("preferences", {
        autoOverlay: autoOverlayEnabled,
        autoReturnMs: curAutoReturnMs,
        autoReturnEnabled: curAutoReturnMs > 0,
        runtimeMode: modeSnapshot,
      });
      return json(res, 200, { ok: true, clearedHostManaged, runtimeMode: modeSnapshot });
    }
    return json(res, 405, { ok: false, error: "Method not allowed" });
  }

  if (url.pathname === "/chat/config") {
    return handleChatConfigRequest(req, res, { isBearerRoute: true });
  }

  if (req.method === "POST" && url.pathname === "/chat/test") {
    return handleChatTestRequest(req, res);
  }

  if (url.pathname === "/live/config") {
    return handleLiveConfigRequest(req, res, { isBearerRoute: true });
  }

  if (req.method === "POST" && url.pathname === "/live/test") {
    return handleLiveTestRequest(req, res);
  }

  if (req.method === "POST" && url.pathname === "/notify/test") {
    let body = {};
    try {
      body = await readJson(req, 4096);
    } catch (err) {
      return json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    const out = await notifyWebhook.sendTest(
      typeof body?.message === "string" && body.message.trim() ? { message: body.message } : {},
    );
    return json(res, 200, out, { "cache-control": "no-store" });
  }

  if (req.method === "GET" && url.pathname === "/chat/history") {
    const pendingReturn = chatAgent.getPendingReturn?.() || null;
    return json(res, 200, {
      ok: true,
      busy: chatAgent.isBusy(),
      awaitingReturn: Boolean(pendingReturn),
      pendingReturn,
      messages: chatAgent.getPublicHistory(),
    });
  }

  if (url.pathname === "/clipboard") {
    return handleClipboardRequest(req, res, { isBearerRoute: true });
  }

  if (req.method === "POST" && url.pathname === "/resolution") {
    return handleResolutionSwitchRequest(req, res);
  }

  if (req.method === "POST" && url.pathname === "/fps") {
    return handleFpsSwitchRequest(req, res);
  }

  if (req.method === "POST" && url.pathname === "/auth/rotate-token") {
    let body = {};
    try {
      body = await readJson(req, 8192);
    } catch (err) {
      return json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    let nextToken = "";
    if (body && body.newToken !== undefined && body.newToken !== null && String(body.newToken).trim() !== "") {
      const check = validateApiTokenValue(String(body.newToken));
      if (!check.valid) {
        return json(res, 400, { ok: false, error: check.error });
      }
      nextToken = check.token;
    } else {
      nextToken = randomBytes(24).toString("hex");
    }
    const nextEpoch = tokenEpoch + 1;
    const rotatedAt = new Date().toISOString();
    try {
      persistRotatedTokenToDisk(nextToken, { source: "api", nextEpoch, rotatedAt });
    } catch (err) {
      return json(res, 500, {
        ok: false,
        error: `Failed to persist rotated token: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    applyRotatedApiToken(nextToken, { reason: "api", rotatedAt });

    const expMs = Date.now() + TICKET_TTL_MS;
    const ticket = signTicket(expMs);
    const detectedBase = resolvePublicBaseUrl(process.env);
    const reqHost =
      (isTrustedProxyPeer(req.socket?.remoteAddress, TRUST_PROXY)
        ? readForwardedHeaderRight(req.headers["x-forwarded-host"], TRUST_PROXY.hops || 1)
        : "") ||
      req.headers.host ||
      "";
    const reqProto = isRequestHttps(req) ? "https" : "http";
    const baseUrl = detectedBase || (reqHost ? `${reqProto}://${reqHost}` : "");
    const viewerPath = withBasePath(`/viewer/index.html?ticket=${encodeURIComponent(ticket)}`);
    const viewerUrl = joinBaseUrlAndPath(baseUrl, viewerPath);
    return json(res, 200, {
      ok: true,
      rotatedAt: tokenRotatedAt,
      tokenEpoch,
      newToken: currentApiToken,
      tokenPrefix: `${currentApiToken.slice(0, 4)}****`,
      viewerPath,
      ...(viewerUrl ? { viewerUrl } : {}),
    });
  }

  if (req.method === "POST" && url.pathname === "/web-search") {
    const wsPolicy = evaluateAgentPolicyWebSearch();
    if (!wsPolicy.allowed) {
      return json(res, wsPolicy.status, wsPolicy.body);
    }
    let body;
    try {
      body = await readJson(req, 8192);
    } catch (err) {
      return json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    const query = String(body?.query || body?.q || "").trim();
    if (!query) return json(res, 400, { ok: false, error: "Missing required 'query'." });
    controlHub.touchActivity();
    emitWebSearchOverlay(query, { quiet: isQuietFlagSet(body) });
    const result = await webSearch({ query, limit: body?.limit, env: process.env });
    return json(res, 200, result, { "cache-control": "no-store" });
  }

  if (url.pathname === "/live/debug") {
    const read = req.method === "GET";
    if (!read && req.method !== "POST") return json(res, 405, { error: "Method not allowed" });
    const params = read ? Object.fromEntries(url.searchParams) : await readJson(req, 1024);
    const action = params?.action || "status";
    if (!(read ? ["show", "status"] : ["on", "off", "clear"]).includes(action)) {
      return json(res, 400, { error: "Invalid debug action" });
    }
    const result = liveEngine.debugApi(action, params.session, params.limit);
    return json(res, result.ok ? 200 : 409, result, { "cache-control": "no-store" });
  }

  if (req.method === "GET" && url.pathname === "/status") {
    const [chrome, novnc, runtime] = await Promise.all([
      portOpen(CDP_PORT),
      portOpen(NOVNC_WS_PORT),
      automationClient.ping(500),
      audioHub.probePlaying(),
    ]);
    const viewer = displaySocketExists() || novnc;
    const backend = detectRuntimeBackend(process.env);
    const publicBaseUrl = resolvePublicBaseUrl(process.env);
    const lc = controlHub.getLifecycle();
    return json(res, 200, {
      ok: true,
      version: BUILD_INFO.version,
      imageSha: BUILD_INFO.imageSha,
      builtAt: BUILD_INFO.builtAt,
      backend,
      ready: existsSync(READY_FILE),
      restoreFailed: existsSync(RESTORE_FAILED_FILE),
      restoreInfo: readJsonFile(LAST_RESTORE_FILE),
      savedClean: readJsonFile(SAVED_CLEAN_FILE),
      control: controlHub.getState(),
      autoReturnMs: controlHub.getAutoReturnMs(),
      autoReturnEnabled: controlHub.getAutoReturnMs() > 0,
      waitingCount: controlHub.waitingCount(),
      interactiveWaitingCount: controlHub.interactiveWaitingCount(),
      overlayCount: currentOverlays().length,
      stream: streamHub.stats(),
      audio: audioHub.stats(),
      audioEnabled: AUDIO_ENABLED,
      audioAvailable: audioHub.isAvailable(),
      audioPlaying: audioHub.isPlaying(),
      live: { ...liveEngine.getProvidersInfo(), activeSessions: liveEngine.activeCount() },
      chat: (() => {
        const c = chatSecrets.getPublicConfig();
        return { configured: c.configured, provider: c.provider, model: c.model, source: c.source };
      })(),
      runtimeMode: getRuntimeModeSnapshot(),
      lifecycle: lc.phase,
      lifecycleDetail: lc,
      demoClaimArmed,
      packages: readJsonFile(PACKAGES_STATUS_FILE) || { phase: "idle", packages: [] },
      chrome,
      viewer,
      runtime,
      port: PORT,
      publicBaseUrl,
      repo: process.env.CLOUDDIVE_REPO || process.env.GITHUB_REPOSITORY || process.env.CNB_REPO_SLUG || "",
      sn: process.env.CODESPACE_NAME || process.env.CNB_BUILD_ID || "",
      idleMs: controlHub.getIdleMs(inflight),
      idleTimeoutMs: IDLE_TIMEOUT_MS,
      idleAutoShutdown: IDLE_TIMEOUT_MS > 0,
      idleShutdownState,
      desktopSleeping,
      desktopSleepMs: DESKTOP_SLEEP_MS,
      trustProxy: TRUST_PROXY.enabled,
      trustProxyMode: TRUST_PROXY.mode,
      selfShutdown: getSelfShutdownCapabilities(process.env),
      cdpIdleDetachMs: CDP_IDLE_DETACH_MS,
      lastIdleError: lastIdleError || undefined,
      cpus: RUNTIME_CPU_COUNT,
      effectiveMemMb: EFFECTIVE_MEM_MB,
      machineTier: MACHINE_TIER,
      chromeRendererLimit: CHROME_RENDERER_LIMIT,
      agentPolicy: AGENT_POLICY,
      humanPacing: HUMAN_PACING,
      tokenEpoch,
      ...(tokenRotatedAt ? { tokenRotatedAt } : {}),
      resolutionSpec,
      effectiveConfig: buildCurrentEffectiveConfig(),
      ...desktopEnvPublicMeta(),
      ...desktopResolutionMeta(),
    });
  }

  if (url.pathname === "/desktop/locale") {
    return handleLocaleRequest(req, res);
  }

  if (req.method === "POST" && url.pathname === "/viewer-ticket") {
    await ensureDesktopServices();
    const expMs = Date.now() + TICKET_TTL_MS;
    const ticket = signTicket(expMs);
    const detectedBase = resolvePublicBaseUrl(process.env);
    const reqHost =
      (isTrustedProxyPeer(req.socket?.remoteAddress, TRUST_PROXY)
        ? readForwardedHeaderRight(req.headers["x-forwarded-host"], TRUST_PROXY.hops || 1)
        : "") ||
      req.headers.host ||
      "";
    const reqProto = isRequestHttps(req) ? "https" : "http";
    const baseUrl = detectedBase || (reqHost ? `${reqProto}://${reqHost}` : "");
    const viewerPath = withBasePath(`/viewer/index.html?ticket=${encodeURIComponent(ticket)}`);
    return json(res, 200, {
      ok: true,
      ticket,
      expiresAt: new Date(expMs).toISOString(),
      viewerPath,
      viewerUrl: joinBaseUrlAndPath(baseUrl, viewerPath),
    });
  }

  if (req.method === "POST" && url.pathname === "/exec") {
    const { command, timeoutMs, cwd } = await readJson(req);
    if (typeof command !== "string" || !command.trim()) return json(res, 400, { error: "Pass a command." });
    const limit = Math.min(MAX_TIMEOUT_MS, Math.max(1000, Number(timeoutMs) || 10 * 60_000));
    const targetCwd = typeof cwd === "string" && cwd.startsWith("/") ? cwd : CWD;
    markDirty();
    const out = await executeShellCommand({
      command,
      cwd: targetCwd,
      env: childEnv,
      timeoutMs: limit,
      maxOutputBytes: MAX_OUTPUT,
      privilegeDrop,
    });
    return json(res, 200, out);
  }

  const filePath = url.searchParams.get("path") ?? "";
  if (url.pathname === "/file") {
    if (!filePath.startsWith("/")) return json(res, 400, { error: "Pass an absolute path." });
    if (req.method === "GET") {
      const info = await stat(filePath).catch(() => null);
      if (!info?.isFile()) return json(res, 404, { error: `${filePath} is not a file.` });
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": info.size });
      return pipeline(createReadStream(filePath), res);
    }
    if (req.method === "PUT") {
      markDirty();
      await mkdir(dirname(filePath), { recursive: true });
      await pipeline(req, createWriteStream(filePath));
      return void res.writeHead(204).end();
    }
  }

  if (req.method === "POST" && (url.pathname === "/browser" || url.pathname === "/runtime/browser")) {
    const body = await readJson(req);
    const args = typeof body.args === "object" && body.args !== null ? body.args : body;
    const rev = typeof body.revision === "number" ? body.revision : undefined;
    const quiet = isQuietFlagSet(body);
    const ac = new AbortController();
    const onDisconnect = () => {
      if (!res.writableEnded) ac.abort();
    };
    res.once("close", onDisconnect);
    try {
      const out = await dispatchBrowserRpc(args, rev, { quiet, signal: ac.signal });
      if (out.status === 200) broadcastBrowserStateSoon(220);
      if (!res.writableEnded && !res.destroyed) {
        return json(res, out.status, stripInternalReceiptFieldsForHttp(out.body));
      }
      return;
    } finally {
      res.removeListener("close", onDisconnect);
    }
  }

  if (req.method === "POST" && url.pathname === "/desktop/sleep") {
    try {
      const result = await sleepDesktop({ reason: "api" });
      return json(res, result.status || (result.ok ? 200 : 500), result);
    } catch (err) {
      return json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err), desktopSleeping });
    }
  }

  if (req.method === "POST" && url.pathname === "/desktop/wake") {
    try {
      const result = await wakeDesktop({ reason: "api" });
      return json(res, 200, result);
    } catch (err) {
      return json(res, shuttingDown ? 409 : 500, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        desktopSleeping,
      });
    }
  }

  if (req.method === "POST" && (url.pathname === "/desktop" || url.pathname === "/runtime/desktop")) {
    const body = await readJson(req);
    const args = typeof body.args === "object" && body.args !== null ? body.args : body;
    const rev = typeof body.revision === "number" ? body.revision : undefined;
    const quiet = isQuietFlagSet(body);
    const out = await dispatchDesktopAction(args, rev, { quiet });
    return json(res, out.status, out.body);
  }

  if (url.pathname === "/overlay") {
    if (req.method === "GET") {
      const items = currentOverlays();
      return json(res, 200, { ok: true, count: items.length, items });
    }
    if (req.method === "DELETE") {
      const id = url.searchParams.get("id");
      if (id) overlays.delete(id);
      else overlays.clear();
      const items = currentOverlays();
      broadcastViewerEvent("overlay_sync", { items });
      return json(res, 200, { ok: true, count: items.length, items });
    }
    if (req.method === "POST") {
      try {
        const body = await readJson(req);
        const items = applyOverlayMutation(body);
        return json(res, 200, { ok: true, count: items.length, items });
      } catch (err) {
        return json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  if (req.method === "GET" && url.pathname === "/control/wait") {
    const until = url.searchParams.get("until") || "agent";
    if (until !== "agent" && until !== "user") {
      return json(res, 400, { error: "Query param 'until' must be 'agent' or 'user'." });
    }
    const rawAfter = url.searchParams.get("after_revision");
    let afterRevision = null;
    if (rawAfter !== null && rawAfter !== "") {
      if (!/^-?\d+$/.test(rawAfter)) {
        return json(res, 400, { error: "Query param 'after_revision' must be an integer." });
      }
      afterRevision = Number(rawAfter);
    }
    const rawTimeoutParam = url.searchParams.get("timeout");
    const rawTimeoutMsParam = url.searchParams.get("timeoutMs");
    const rawTimeout =
      rawTimeoutParam !== null && rawTimeoutParam !== ""
        ? rawTimeoutParam
        : rawTimeoutMsParam;
    let timeoutMs = DEFAULT_WAIT_TIMEOUT_MS;
    if (rawTimeout !== null && rawTimeout !== "") {
      const parsed = Number(rawTimeout);
      if (!Number.isFinite(parsed) || parsed < 0) {
        return json(res, 400, { error: "Query param 'timeout' must be a non-negative number (ms)." });
      }
      timeoutMs = Math.min(MAX_WAIT_TIMEOUT_MS, Math.max(100, Math.floor(parsed)));
    }

    const ac = new AbortController();
    res.once("close", () => ac.abort());
    const outcome = await controlHub.waitForState({ until, afterRevision, timeoutMs, signal: ac.signal });
    if (!res.writableEnded && !res.destroyed) {
      return json(res, 200, outcome);
    }
    return;
  }

  if (req.method === "GET" && (url.pathname === "/control" || url.pathname === "/runtime/control")) {
    const snap = controlHub.getFullSnapshot();
    return json(res, 200, {
      ok: true,
      ...snap,
      autoReturnEnabled: snap.autoReturnMs > 0,
    });
  }

  if (req.method === "POST" && (url.pathname === "/control" || url.pathname === "/runtime/control")) {
    const body = await readJson(req);
    const control = body.control;
    if (control !== "user" && control !== "agent") return json(res, 400, { error: "Pass control: 'user' or 'agent'." });
    markDirty();
    const handoffCallout =
      control === "user"
        ? overlays.get("handoff-callout") ||
          [...overlays.values()].find(
            (item) => item.type === "callout" && (item.tone === "warning" || /handoff/i.test(String(item.id || ""))),
          )
        : null;
    const explicitReason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : "";
    const out = controlHub.setOwner(
      control,
      typeof body.revision === "number" ? body.revision : undefined,
      {
        reason:
          control === "agent"
            ? explicitReason || "viewer_return"
            : explicitReason || (handoffCallout ? "handoff" : "viewer_takeover"),
      },
    );
    if (control === "user") {
      notifyWebhook.emit("handoff", {
        reason: explicitReason || (handoffCallout ? "handoff_callout" : "agent_handoff"),
        message:
          (typeof body.message === "string" && body.message.trim()) ||
          handoffCallout?.text ||
          handoffCallout?.title ||
          "Human action requested.",
        url: typeof body.url === "string" ? body.url : "",
        control: out.control,
        revision: out.revision,
      });
    }
    return json(res, 200, out);
  }

  if (req.method === "GET" && url.pathname === "/feedback/meta") {
    return json(res, 200, feedbackCtrl.getPublicMeta(url.searchParams.get("platform") || ""));
  }

  if (req.method === "POST" && url.pathname === "/feedback") {
    let body;
    try {
      body = await readJson(req, 128 * 1024);
    } catch (err) {
      return json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
    try {
      const out = await feedbackCtrl.submit({
        type: body?.type,
        title: body?.title,
        body: body?.body,
        description: body?.description,
        steps: body?.steps,
        expected: body?.expected,
        includeEnv: body?.includeEnv !== false,
        clientInfo: body?.clientInfo,
        platform: body?.platform,
        labels: body?.labels,
        lang: body?.lang || detectRequestUiLang(req, url, "zh"),
      });
      return json(res, 200, out);
    } catch (err) {
      const status = err?.statusCode || 500;
      return json(res, status, { ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  if (req.method === "GET" && url.pathname === "/packages") {
    const result = await runPackagesCmd(["list"], 30_000);
    return json(res, result.ok ? 200 : 400, result);
  }

  if (req.method === "POST" && url.pathname === "/packages/install") {
    const body = await readJson(req).catch(() => ({}));
    const rawSpecs = Array.isArray(body.specs)
      ? body.specs
      : typeof body.spec === "string"
        ? [body.spec]
        : typeof body.package === "string"
          ? [body.package]
          : [];
    const specs = rawSpecs.map((s) => String(s).trim()).filter(Boolean);
    if (specs.length === 0) {
      return json(res, 400, { ok: false, error: "Pass specs: ['apt:<pkg>', 'pip:<pkg>', 'npm:<pkg>']." });
    }
    markDirty();
    const args = ["install", ...specs];
    if (body.persist === false) args.push("--no-persist");
    const result = await runPackagesCmd(args, 360_000);
    return json(res, result.ok ? 200 : 400, result);
  }

  if (req.method === "POST" && url.pathname === "/packages/remove") {
    const body = await readJson(req).catch(() => ({}));
    const rawSpecs = Array.isArray(body.specs)
      ? body.specs
      : typeof body.spec === "string"
        ? [body.spec]
        : typeof body.package === "string"
          ? [body.package]
          : [];
    const specs = rawSpecs.map((s) => String(s).trim()).filter(Boolean);
    if (specs.length === 0) {
      return json(res, 400, { ok: false, error: "Pass specs to remove from packages.txt." });
    }
    markDirty();
    const args = ["remove", ...specs];
    if (body.uninstall === true) args.push("--uninstall");
    const result = await runPackagesCmd(args, 240_000);
    return json(res, result.ok ? 200 : 400, result);
  }

  if (req.method === "POST" && url.pathname === "/packages/sync") {
    const result = await runPackagesCmd(["sync"], 360_000);
    return json(res, result.ok ? 200 : 500, result);
  }

  if (req.method === "POST" && url.pathname === "/save") {
    const body = await readJson(req).catch(() => ({}));
    const result = await runSave({
      reason: body.reason || "api",
      force: Boolean(body.force),
      restartChrome: Boolean(body.restartChrome),
      willShutdown: Boolean(body.willShutdown),
    });
    return json(res, result.ok ? 200 : 409, result);
  }

  if (req.method === "POST" && url.pathname === "/shutdown") {
    const body = await readJson(req, 16 * 1024).catch(() => ({}));
    const out = await runSelfShutdown({
      reason: String(body?.reason || "api-shutdown").slice(0, 64),
      skipSave: Boolean(body?.skipSave),
      forceSave: Boolean(body?.force),
    });
    return json(res, out.status || (out.ok ? 200 : 500), out);
  }

  return json(res, 404, { error: "not found" });
}

function forwardNoVncUpgrade(req, clientSocket, headBytes) {
  const upstreamReq = request({
    hostname: "127.0.0.1",
    port: NOVNC_WS_PORT,
    path: "/websockify",
    headers: proxyHeaders(req),
  });

  let counted = false;
  const releaseVncCount = () => {
    if (!counted) return;
    counted = false;
    activeVncSockets = Math.max(0, activeVncSockets - 1);
    activeVncSocketSet.delete(clientSocket);
  };
  const abortBoth = (peer) => {
    releaseVncCount();
    try { clientSocket.destroy(); } catch {}
    try { peer?.destroy(); } catch {}
  };

  upstreamReq.once("upgrade", (upstreamRes, upstreamSock, upstreamHead) => {
    counted = true;
    activeVncSockets += 1;
    activeVncSocketSet.add(clientSocket);
    const statusLine = `HTTP/1.1 ${upstreamRes.statusCode} ${upstreamRes.statusMessage}\r\n`;
    const headerLines = Object.entries(upstreamRes.headers)
      .map(([name, val]) => `${name}: ${val}\r\n`)
      .join("");
    clientSocket.write(`${statusLine}${headerLines}\r\n`);
    if (upstreamHead?.length) clientSocket.write(upstreamHead);
    if (headBytes?.length) upstreamSock.write(headBytes);

    upstreamSock.once("error", () => abortBoth(upstreamSock));
    clientSocket.once("error", () => abortBoth(upstreamSock));
    upstreamSock.once("close", () => {
      releaseVncCount();
      clientSocket.end();
    });
    clientSocket.once("close", () => {
      releaseVncCount();
      upstreamSock.end();
    });
    upstreamSock.pipe(clientSocket);
    clientSocket.pipe(upstreamSock);
  });

  upstreamReq.once("response", (upstreamRes) => {
    upstreamRes.resume();
    clientSocket.end("HTTP/1.1 503 Service Unavailable\r\n\r\n");
  });
  upstreamReq.once("error", () => abortBoth(null));
  upstreamReq.end();
}

const server = createServer(async (req, res) => {
  const trackActivity = !isReadOnlyProbe(req);
  if (trackActivity) {
    inflight += 1;
    controlHub.touchActivity();
  }
  try {
    await handle(req, res);
  } catch (err) {
    if (res.headersSent) {
      res.destroy();
    } else {
      json(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  } finally {
    if (trackActivity) {
      inflight -= 1;
      controlHub.touchActivity();
    }
  }
});

server.on("upgrade", async (req, socket, head) => {
  const url = new URL(req.url ?? "/", "http://clouddive");
  url.pathname = stripBasePath(url.pathname).pathname;
  if (!isOriginAllowed(req)) {
    socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    return;
  }
  if (!viewerAuthorized(req)) {
    socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
    return;
  }
  if (url.pathname === "/viewer/stream") {
    await streamHub.handleUpgrade(req, socket, head);
    return;
  }
  if (url.pathname === "/viewer/audio") {
    await audioHub.handleUpgrade(req, socket, head);
    return;
  }
  if (url.pathname === "/viewer/live") {
    if (desktopSleeping) {
      try {
        await ensureDesktopServices();
      } catch {
        socket.end("HTTP/1.1 503 Service Unavailable\r\n\r\n");
        return;
      }
    }
    liveEngine.handleUpgrade(req, socket, head);
    return;
  }
  if (url.pathname === "/viewer/input") {
    await x11Bridge.handleWebSocketUpgrade(req, socket, head);
    return;
  }
  if (url.pathname === "/viewer/websockify") {
    try {
      await ensureDesktopServices();
    } catch {
      socket.end("HTTP/1.1 503 Service Unavailable\r\n\r\n");
      return;
    }
    forwardNoVncUpgrade(req, socket, head);
    return;
  }
  socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
});

let idleTimer = null;
if (IDLE_TIMEOUT_MS > 0) {
  idleTimer = setInterval(() => {
    void checkIdleShutdown();
  }, IDLE_CHECK_INTERVAL_MS);
  idleTimer.unref();
}

let desktopSleepTimer = null;
if (DESKTOP_SLEEP_MS > 0 && DESKTOP_SLEEP_CHECK_INTERVAL_MS > 0) {
  desktopSleepTimer = setInterval(() => {
    void checkIdleDesktopSleep();
  }, DESKTOP_SLEEP_CHECK_INTERVAL_MS);
  desktopSleepTimer.unref();
}

let cdpDetachTimer = null;
if (CDP_IDLE_DETACH_MS > 0 && CDP_DETACH_CHECK_INTERVAL_MS > 0) {
  cdpDetachTimer = setInterval(() => {
    scheduleBrowserDetach("idle");
  }, CDP_DETACH_CHECK_INTERVAL_MS);
  cdpDetachTimer.unref();
}

async function handleShutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (idleTimer) clearInterval(idleTimer);
  if (desktopSleepTimer) clearInterval(desktopSleepTimer);
  if (cdpDetachTimer) clearInterval(cdpDetachTimer);
  clearInterval(overlayGcTimer);
  clipboardWatcher.close();
  clearInterval(sseKeepaliveTimer);
  controlHub.drainWaitersForShutdown();
  console.log(`[clouddive] received ${sig}, running fallback save check...`);
  try {
    if (controlHub.getLifecycle().phase !== "shutting_down") {
      const res = await runSave({ reason: "sigterm", force: false, restartChrome: false, willShutdown: true });
      console.log(`[clouddive] shutdown save result: ok=${res.ok} skipped=${Boolean(res.skipped)} archive=${res.archive || ""}`);
      if (controlHub.getLifecycle().phase !== "shutting_down") {
        controlHub.setLifecycle("shutting_down", { reason: "sigterm", willShutdown: true, message: "Container shutting down..." });
        if (viewerEventClients.size > 0) {
          await new Promise((r) => setTimeout(r, 40));
        }
      }
    }
  } catch (e) {
    console.error("[clouddive] shutdown save failed:", e instanceof Error ? e.message : String(e));
    controlHub.setLifecycle("shutting_down", { reason: "sigterm", willShutdown: true, message: "Container shutting down..." });
  }
  chatAgent.abortActive();
  liveEngine.shutdown();
  audioHub.shutdown();
  streamHub.shutdown();
  x11Bridge.close();
  controlHub.close();
  for (const client of [...viewerEventClients]) {
    try { client.end(); } catch {}
    viewerEventClients.delete(client);
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on("SIGTERM", () => void handleShutdown("SIGTERM"));
process.on("SIGINT", () => void handleShutdown("SIGINT"));
process.on("SIGHUP", () => {
  reloadTokenFromDisk("sighup");
});

await controlHub
  .startQuerySocket(CONTROL_SOCK, privilegeDrop?.active ? { uid: privilegeDrop.uid, gid: privilegeDrop.gid } : {})
  .catch((err) => {
    console.warn(`[clouddive] warning: could not bind read-only control socket ${CONTROL_SOCK}: ${err.message}`);
  });

server.requestTimeout = 0;
server.headersTimeout = 60_000;
server.listen(PORT, HOST, () => {
  console.log(
    `[clouddive] authenticated gateway listening on ${HOST}:${PORT} ` +
      `(version=${BUILD_INFO.version}, imageSha=${BUILD_INFO.imageSha}, ` +
      `resolution=${desktopWidth}x${desktopHeight}, tier=${MACHINE_TIER}, profile=${desktopEnv.profile}, lowMem=${desktopEnv.lowMem}, ` +
      `fpsMode=${DEFAULT_FPS_MODE}, quality=${DEFAULT_QUALITY}, rendererLimit=${CHROME_RENDERER_LIMIT}, ` +
      `agentPolicy=${AGENT_POLICY}, humanPacing=${HUMAN_PACING}, ` +
      `desktopSleepMs=${DESKTOP_SLEEP_MS}, cpus=${RUNTIME_CPU_COUNT}, memMb=${EFFECTIVE_MEM_MB}, ephemeral=${EPHEMERAL}, ` +
      `dropPrivileges=${Boolean(privilegeDrop?.active)}, desktopUser=${privilegeDrop?.desktopUser || "root"}, ` +
      `hideDock=${desktopEnv.hideDock}, tz=${desktopEnv.effectiveTimezone || desktopEnv.timezone || "default"}(${desktopEnv.tzMode || "auto"}), ` +
      `lang=${desktopEnv.effectiveDesktopLang || desktopEnv.desktopLang || "default"}(${desktopEnv.langMode || "auto"}), proxy=${desktopEnv.proxyRedacted || "none"}, ` +
      `startUrl=${desktopEnv.startUrlRedacted || "none"}, ` +
      `idleTimeoutMs=${IDLE_TIMEOUT_MS}, checkIntervalMs=${IDLE_CHECK_INTERVAL_MS}, controlSock=${CONTROL_SOCK})`,
  );
});
