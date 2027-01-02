#!/usr/bin/env node
// Shared desktop environment configuration, validation, redaction, and tint2rc helpers.
// Zero external dependencies; usable both as an ESM library (server.mjs) and as a CLI
// helper invoked by boot.sh / desktop-session.sh / endstage-save.sh.

import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, cpus as osCpus, totalmem as osTotalmem, userInfo } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const TRUTHY_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSY_VALUES = new Set(["0", "false", "no", "off", "none"]);
const AUTO_OVERLAY_ON_VALUES = new Set(["1", "true", "yes", "on", "all"]);
const AUTO_OVERLAY_OFF_VALUES = new Set(["0", "false", "no", "off", "none", "quiet"]);

const TZ_FORMAT_RE =
  /^(?:UTC|GMT|PRC|Etc\/UTC|Etc\/GMT(?:[+-](?:1[0-4]|[0-9]))?|[A-Za-z][A-Za-z0-9_+-]{0,23}(?:\/[A-Za-z0-9_+-]{1,32}){1,2})$/;

const LANG_FORMAT_RE =
  /^(?:(C|POSIX)(?:\.(?:UTF-8|utf8))?|([A-Za-z]{2,3})(?:[_-]([A-Za-z]{2,4}))?(?:\.([A-Za-z0-9-]+))?)$/i;

const BARE_LANG_DEFAULTS = Object.freeze({
  zh: { desktopLang: "zh_CN.UTF-8", chromeLang: "zh-CN", language: "zh_CN:zh" },
  en: { desktopLang: "en_US.UTF-8", chromeLang: "en-US", language: "en_US:en" },
  ja: { desktopLang: "ja_JP.UTF-8", chromeLang: "ja-JP", language: "ja_JP:ja" },
  ko: { desktopLang: "ko_KR.UTF-8", chromeLang: "ko-KR", language: "ko_KR:ko" },
  fr: { desktopLang: "fr_FR.UTF-8", chromeLang: "fr-FR", language: "fr_FR:fr" },
  de: { desktopLang: "de_DE.UTF-8", chromeLang: "de-DE", language: "de_DE:de" },
  es: { desktopLang: "es_ES.UTF-8", chromeLang: "es-ES", language: "es_ES:es" },
});

const SCRIPT_REGION_MAP = Object.freeze({
  "zh:hans": { desktopLang: "zh_CN.UTF-8", chromeLang: "zh-CN", language: "zh_CN:zh" },
  "zh:hant": { desktopLang: "zh_TW.UTF-8", chromeLang: "zh-TW", language: "zh_TW:zh" },
});

const ALLOWED_PROXY_SCHEMES = new Set(["http:", "https:", "socks5:", "socks5h:"]);
const SOCKS5_PROXY_SCHEMES = new Set(["socks5:", "socks5h:"]);
const FORBIDDEN_PROXY_CHARS_RE = /[\x00-\x1f\x7f\s'"`;$`\\]/;
export const SOCKS5_HOST_RESOLVER_RULES = "MAP * ~NOTFOUND , EXCLUDE 127.0.0.1, EXCLUDE localhost";

const ALLOWED_START_URL_SCHEMES = new Set(["http:", "https:"]);
const FORBIDDEN_START_URL_CHARS_RE = /[\x00-\x1f\x7f\s'"`;$`\\<>]/;
const MAX_START_URL_LENGTH = 2048;

export const DEFAULT_IDLE_TIMEOUT_MS = 1_800_000;
export const DEFAULT_DESKTOP_SLEEP_MS = 0;
export const DEFAULT_SESSION_TTL_MS = 12 * 60 * 60_000;
export const MAX_SESSION_TTL_MS = 7 * 24 * 60 * 60_000;
export const DEFAULT_TICKET_TTL_MS = 30 * 60_000;
export const MIN_TICKET_TTL_MS = 60_000;
export const MAX_TICKET_TTL_MS = 24 * 60 * 60_000;
export const DEFAULT_AUTO_RETURN_MS = 60_000;
export const MIN_AUTO_RETURN_MS = 5_000;
export const MAX_AUTO_RETURN_MS = 3_600_000;
export const DEFAULT_HOST = "0.0.0.0";
export const DEFAULT_PORT = 18866;
export const VALID_NOTIFY_EVENTS = Object.freeze(["handoff", "done", "error", "control", "sleep", "wake"]);
const VALID_NOTIFY_EVENT_SET = new Set(VALID_NOTIFY_EVENTS);
export const DEFAULT_NOTIFY_EVENTS = Object.freeze(["handoff", "done", "error"]);
export const DEFAULT_NOTIFY_TIMEOUT_MS = 5_000;
export const MIN_NOTIFY_TIMEOUT_MS = 1_000;
export const MAX_NOTIFY_TIMEOUT_MS = 15_000;
export const MAX_NOTIFY_WEBHOOK_URL_LENGTH = 2048;
export const MAX_NOTIFY_SECRET_LENGTH = 512;
const ALLOWED_NOTIFY_WEBHOOK_SCHEMES = new Set(["http:", "https:"]);
const FORBIDDEN_NOTIFY_WEBHOOK_CHARS_RE = /[\x00-\x1f\x7f\s'"`<>\\]/;
const NOTIFY_SECRET_CONTROL_RE = /[\x00-\x1f\x7f]/;
export const VALID_PROFILES = Object.freeze(["standard", "lite"]);
export const VALID_MACHINE_TIERS = Object.freeze(["micro", "lite", "standard", "performance"]);
export const VALID_AGENT_POLICIES = Object.freeze(["standard", "visual-browser", "strict-gui"]);
export const VALID_HUMAN_PACING_MODES = Object.freeze(["auto", "0", "1"]);
export const VALID_QUALITIES = Object.freeze(["sd", "hd", "ultra"]);
export const VALID_FPS_VALUES = Object.freeze(["auto", 20, 30, 60]);
export const MIN_CHROME_RENDERER_LIMIT = 0;
export const MAX_CHROME_RENDERER_LIMIT = 16;
export const DEFAULT_HUMAN_PACING_MIN_MS = 80;
export const DEFAULT_HUMAN_PACING_MAX_MS = 260;
export const CONFIG_SOURCE_LEVELS = Object.freeze(["runtime", "env", "config_file", "region", "tier", "default"]);
export const RUNTIME_LOCALE_ALLOWED_KEYS = Object.freeze([
  "CLOUDDIVE_LANG",
  "CLOUDDIVE_TZ",
  "CLOUDDIVE_VIEWER_LANG",
  "CLOUDDIVE_SEARCH_ENGINE",
  "CLOUDDIVE_CHROME_TRANSLATE",
]);
const RUNTIME_LOCALE_ALLOWED_SET = new Set(RUNTIME_LOCALE_ALLOWED_KEYS);
const CHROME_EXTRA_ARGS_MAX_LEN = 512;
const CHROME_EXTRA_ARGS_MAX_COUNT = 16;
const CHROME_EXTRA_ARG_TOKEN_RE = /^--([a-z0-9][a-z0-9-]{0,63})(?:=([A-Za-z0-9_.,:/@+-]{1,256}))?$/;
const FORBIDDEN_SHELL_META_RE = /[\x00-\x1f\x7f'"`;$|&<>\\()\[\]{}*?~!#]/;
export const ALLOWED_CHROME_EXTRA_FLAG_NAMES = Object.freeze([
  "force-device-scale-factor",
  "force-dark-mode",
  "enable-features",
  "disable-features",
  "disable-blink-features",
  "mute-audio",
  "autoplay-policy",
  "disable-gpu",
  "use-gl",
  "use-angle",
  "enable-webgl",
  "ignore-gpu-blocklist",
  "disable-smooth-scrolling",
  "disable-dev-shm-usage",
  "disable-accelerated-2d-canvas",
  "blink-settings",
  "font-render-hinting",
  "disable-translate",
  "disable-notifications",
  "hide-scrollbars",
  "start-maximized",
]);
const ALLOWED_CHROME_EXTRA_FLAG_SET = new Set(ALLOWED_CHROME_EXTRA_FLAG_NAMES);
const FORBIDDEN_CHROME_EXTRA_PREFIXES = Object.freeze([
  "remote-debugging",
  "remote-allow-origins",
  "user-data-dir",
  "disk-cache-dir",
  "profile-directory",
  "load-extension",
  "disable-extensions-except",
  "extensions-on-chrome-urls",
  "proxy-server",
  "proxy-pac-url",
  "proxy-bypass-list",
  "host-resolver-rules",
  "utility-cmd-prefix",
  "renderer-cmd-prefix",
  "gpu-launcher",
  "browser-subprocess-path",
  "plugin-launcher",
  "ppapi-plugin-launcher",
  "nacl-loader-cmd-prefix",
  "disable-web-security",
  "allow-running-insecure-content",
  "ignore-certificate-errors",
  "unsafely-treat-insecure-origin-as-secure",
  "js-flags",
  "log-file",
  "log-net-log",
  "lang",
  "renderer-process-limit",
]);
const NO_PROXY_ITEM_RE = /^[A-Za-z0-9.*_:\[\]/-]{1,128}$/;
const HOST_FORMAT_RE = /^[A-Za-z0-9._:\[\]-]{1,128}$/;

export const MACHINE_TIER_SPECS = Object.freeze({
  micro: Object.freeze({
    tier: "micro",
    profile: "lite",
    lowMem: true,
    resolution: "1280x800",
    h264Fps: 20,
    mjpegFps: 10,
    bitrateKbps: 1800,
    maxrateKbps: 2400,
    chromeRendererLimit: 3,
    desktopSleepMs: "30m",
  }),
  lite: Object.freeze({
    tier: "lite",
    profile: "lite",
    lowMem: true,
    resolution: "1280x800",
    h264Fps: 20,
    mjpegFps: 10,
    bitrateKbps: 2400,
    maxrateKbps: 3200,
    chromeRendererLimit: 4,
    desktopSleepMs: "30m",
  }),
  standard: Object.freeze({
    tier: "standard",
    profile: "standard",
    lowMem: false,
    resolution: "1920x1080",
    h264Fps: 30,
    mjpegFps: 12,
    bitrateKbps: 6000,
    maxrateKbps: 8000,
    chromeRendererLimit: 0,
    desktopSleepMs: "30m",
  }),
  performance: Object.freeze({
    tier: "performance",
    profile: "standard",
    lowMem: false,
    resolution: "1920x1080",
    h264Fps: 60,
    mjpegFps: 12,
    bitrateKbps: 6000,
    maxrateKbps: 8000,
    chromeRendererLimit: 0,
    desktopSleepMs: "30m",
  }),
});

export function detectCpuCount() {
  try {
    if (typeof availableParallelism === "function") {
      const n = Number(availableParallelism());
      if (Number.isInteger(n) && n >= 1) return n;
    }
  } catch {}
  try {
    const list = osCpus();
    if (Array.isArray(list) && list.length >= 1) return list.length;
  } catch {}
  return 1;
}

/**
 * Container-aware effective CPU quota detection.
 * Prefers explicit CLOUDDIVE_CPUS / CLOUDDIVE_EFFECTIVE_CPUS / CLOUDDIVE_ENTRYPOINT_DETECT_CPUS env,
 * then Linux cgroup v2/v1 CPU quota, falling back to OS CPU count.
 */
export function detectEffectiveCpuCount({
  env = process.env,
  cgroupV2Path = "/sys/fs/cgroup/cpu.max",
  cgroupV1QuotaPath = "/sys/fs/cgroup/cpu/cpu.cfs_quota_us",
  cgroupV1PeriodPath = "/sys/fs/cgroup/cpu/cpu.cfs_period_us",
} = {}) {
  const hostCpus = detectCpuCount();
  for (const rawVal of [
    env?.CLOUDDIVE_CPUS,
    env?.CLOUDDIVE_EFFECTIVE_CPUS,
    env?.CLOUDDIVE_ENTRYPOINT_DETECT_CPUS,
  ]) {
    const envRaw = String(rawVal ?? "").trim();
    if (!envRaw) continue;
    if (/^\d{1,3}(?:\.\d+)?$/.test(envRaw)) {
      const parsed = Number(envRaw);
      if (Number.isFinite(parsed) && parsed > 0 && parsed <= 128) {
        return Math.max(1, Math.min(128, Math.ceil(parsed)));
      }
    }
  }
  try {
    const v2 = readFileSync(cgroupV2Path, "utf8").trim().split(/\s+/);
    if (v2.length >= 2 && v2[0] !== "max") {
      const quota = Number(v2[0]);
      const period = Number(v2[1]);
      if (Number.isFinite(quota) && Number.isFinite(period) && quota > 0 && period > 0) {
        return Math.max(1, Math.min(hostCpus, Math.ceil(quota / period)));
      }
    }
  } catch {}
  try {
    const quota = Number(readFileSync(cgroupV1QuotaPath, "utf8").trim());
    const period = Number(readFileSync(cgroupV1PeriodPath, "utf8").trim());
    if (Number.isFinite(quota) && Number.isFinite(period) && quota > 0 && period > 0) {
      return Math.max(1, Math.min(hostCpus, Math.ceil(quota / period)));
    }
  } catch {}
  return hostCpus;
}

/**
 * Container-aware effective memory (MiB) detection.
 * Prefers explicit CLOUDDIVE_EFFECTIVE_MEM_MB / CLOUDDIVE_MEM_MB / CLOUDDIVE_ENTRYPOINT_DETECT_MEM_MB env,
 * then Linux cgroup v2/v1 memory limit, falling back to host total memory.
 */
export function detectEffectiveMemMb({
  env = process.env,
  cgroupV2Path = "/sys/fs/cgroup/memory.max",
  cgroupV1Path = "/sys/fs/cgroup/memory/memory.limit_in_bytes",
} = {}) {
  for (const rawVal of [
    env?.CLOUDDIVE_EFFECTIVE_MEM_MB,
    env?.CLOUDDIVE_MEM_MB,
    env?.CLOUDDIVE_ENTRYPOINT_DETECT_MEM_MB,
  ]) {
    const envRaw = String(rawVal ?? "").trim();
    if (!envRaw) continue;
    if (/^\d{3,7}$/.test(envRaw)) {
      const n = Number(envRaw);
      if (Number.isSafeInteger(n) && n >= 128) return n;
    }
  }
  let hostMb = 4096;
  try {
    const totalBytes = Number(osTotalmem());
    if (Number.isFinite(totalBytes) && totalBytes > 0) {
      hostMb = Math.max(128, Math.floor(totalBytes / 1_048_576));
    }
  } catch {}

  const ONE_EIB = 1_152_921_504_606_846_976;
  for (const cgPath of [cgroupV2Path, cgroupV1Path]) {
    try {
      const raw = readFileSync(cgPath, "utf8").trim();
      if (!raw || raw === "max") continue;
      if (/^\d+$/.test(raw)) {
        const bytes = Number(raw);
        if (Number.isFinite(bytes) && bytes > 0 && bytes < ONE_EIB) {
          const cgMb = Math.floor(bytes / 1_048_576);
          if (cgMb >= 128) {
            return Math.min(hostMb, cgMb);
          }
        }
      }
    } catch {}
  }
  return hostMb;
}

/**
 * 4-tier hardware auto-adaptation matrix:
 *   - micro:       cpus <= 2 or mem < 4096 MiB (e.g. 2C4G)
 *   - lite:        cpus <= 4 or mem < 8192 MiB (e.g. 4C8G)
 *   - performance: cpus >= 16 and mem >= 16384 MiB
 *   - standard:    otherwise (e.g. 8C16G)
 */
export function classifyMachineTier({ cpus = null, memMb = null, env = process.env } = {}) {
  const effCpus =
    cpus !== null && cpus !== undefined && Number.isFinite(Number(cpus)) && Number(cpus) >= 1
      ? Math.max(1, Math.ceil(Number(cpus)))
      : detectEffectiveCpuCount({ env });
  const effMemMb =
    memMb !== null && memMb !== undefined && Number.isFinite(Number(memMb)) && Number(memMb) >= 128
      ? Math.floor(Number(memMb))
      : detectEffectiveMemMb({ env });

  if (effCpus <= 2 || effMemMb < 4096) return MACHINE_TIER_SPECS.micro;
  if (effCpus <= 4 || effMemMb < 8192) return MACHINE_TIER_SPECS.lite;
  if (effCpus >= 16 && effMemMb >= 16384) return MACHINE_TIER_SPECS.performance;
  return MACHINE_TIER_SPECS.standard;
}

export function parseFpsSetting(raw) {
  if (raw === undefined || raw === null || raw === false) {
    return { fpsMode: "auto", valid: true, warning: null };
  }
  const s = String(raw).trim().toLowerCase();
  if (!s || s === "auto" || s === "default") {
    return { fpsMode: "auto", valid: true, warning: null };
  }
  if (s === "20" || s === "30" || s === "60") {
    return { fpsMode: Number(s), valid: true, warning: null };
  }
  return {
    fpsMode: "auto",
    valid: false,
    warning: "Invalid CLOUDDIVE_FPS value (use auto, 20, 30, or 60); defaulting to auto.",
  };
}

export function parseQualitySetting(raw) {
  if (raw === undefined || raw === null || raw === false) {
    return { quality: "hd", valid: true, warning: null };
  }
  const s = String(raw).trim().toLowerCase();
  if (!s || s === "hd" || s === "auto" || s === "default") {
    return { quality: "hd", valid: true, warning: null };
  }
  if (s === "sd" || s === "ultra") {
    return { quality: s, valid: true, warning: null };
  }
  return {
    quality: "hd",
    valid: false,
    warning: "Invalid CLOUDDIVE_QUALITY value (use sd, hd, or ultra); defaulting to hd.",
  };
}

export function parseAgentPolicySetting(raw) {
  if (raw === undefined || raw === null || raw === false) {
    return { agentPolicy: "standard", valid: true, warning: null };
  }
  const norm = String(raw).trim().toLowerCase().replace(/_/g, "-");
  if (!norm || norm === "standard" || norm === "default") {
    return { agentPolicy: "standard", valid: true, warning: null };
  }
  if (norm === "visual-browser" || norm === "strict-gui") {
    return { agentPolicy: norm, valid: true, warning: null };
  }
  return {
    agentPolicy: "standard",
    valid: false,
    warning: "Invalid CLOUDDIVE_AGENT_POLICY value (use standard, visual-browser, or strict-gui); defaulting to standard.",
  };
}

export function parseHumanPacingSetting(raw, agentPolicy = "standard") {
  const autoEnabled = agentPolicy === "visual-browser" || agentPolicy === "strict-gui";
  if (raw === undefined || raw === null) {
    return { mode: "auto", enabled: autoEnabled, valid: true, warning: null };
  }
  if (typeof raw === "boolean") {
    return { mode: raw ? "1" : "0", enabled: raw, valid: true, warning: null };
  }
  const norm = String(raw).trim().toLowerCase();
  if (!norm || norm === "auto") {
    return { mode: "auto", enabled: autoEnabled, valid: true, warning: null };
  }
  if (TRUTHY_VALUES.has(norm)) {
    return { mode: "1", enabled: true, valid: true, warning: null };
  }
  if (FALSY_VALUES.has(norm)) {
    return { mode: "0", enabled: false, valid: true, warning: null };
  }
  return {
    mode: "auto",
    enabled: autoEnabled,
    valid: false,
    warning: "Invalid CLOUDDIVE_HUMAN_PACING value (use auto, 0, or 1); defaulting to auto.",
  };
}

export function parseHumanPacingDelayRange(env = process.env) {
  const src = env || {};
  const parseBound = (val, fallback) => {
    if (val === undefined || val === null || String(val).trim() === "") return fallback;
    const n = Number(val);
    if (!Number.isFinite(n) || n < 0) return fallback;
    return Math.min(2000, Math.floor(n));
  };
  const minMs = parseBound(src.CLOUDDIVE_HUMAN_PACING_MIN_MS, DEFAULT_HUMAN_PACING_MIN_MS);
  const rawMax = parseBound(src.CLOUDDIVE_HUMAN_PACING_MAX_MS, DEFAULT_HUMAN_PACING_MAX_MS);
  const maxMs = Math.max(minMs, rawMax);
  return { minMs, maxMs };
}

export function parseChromeRendererLimit(raw, { lowMem = false, machineTier = "standard" } = {}) {
  const autoLimit = lowMem ? (machineTier === "micro" ? 3 : 4) : 0;
  if (raw === undefined || raw === null || raw === false) {
    return { chromeRendererLimit: autoLimit, source: "auto", valid: true, warning: null };
  }
  if (typeof raw === "number") {
    if (Number.isInteger(raw) && raw >= MIN_CHROME_RENDERER_LIMIT && raw <= MAX_CHROME_RENDERER_LIMIT) {
      return { chromeRendererLimit: raw, source: "explicit", valid: true, warning: null };
    }
    return {
      chromeRendererLimit: autoLimit,
      source: "auto",
      valid: false,
      warning: `Invalid CLOUDDIVE_CHROME_RENDERER_LIMIT value (use 0 for unlimited or integer 1..${MAX_CHROME_RENDERER_LIMIT}); defaulting to auto.`,
    };
  }
  const norm = String(raw).trim().toLowerCase();
  if (!norm || norm === "auto") {
    return { chromeRendererLimit: autoLimit, source: "auto", valid: true, warning: null };
  }
  if (/^\d{1,2}$/.test(norm)) {
    const n = Number(norm);
    if (Number.isInteger(n) && n >= MIN_CHROME_RENDERER_LIMIT && n <= MAX_CHROME_RENDERER_LIMIT) {
      return { chromeRendererLimit: n, source: "explicit", valid: true, warning: null };
    }
  }
  return {
    chromeRendererLimit: autoLimit,
    source: "auto",
    valid: false,
    warning: `Invalid CLOUDDIVE_CHROME_RENDERER_LIMIT value (use 0 for unlimited or integer 1..${MAX_CHROME_RENDERER_LIMIT}); defaulting to auto.`,
  };
}
export const VALID_REGIONS = Object.freeze(["auto", "global", "cn"]);
export const VALID_VIEWER_LANGS = Object.freeze(["auto", "zh", "en"]);
export const SUPPORTED_SYSTEM_LOCALES = Object.freeze([
  "en_US.UTF-8",
  "zh_CN.UTF-8",
  "zh_TW.UTF-8",
  "ja_JP.UTF-8",
  "ko_KR.UTF-8",
  "fr_FR.UTF-8",
  "de_DE.UTF-8",
  "es_ES.UTF-8",
]);
const SUPPORTED_SYSTEM_LOCALE_SET = new Set(SUPPORTED_SYSTEM_LOCALES);
export const MIN_MAX_BITRATE_KBPS = 400;
export const MAX_MAX_BITRATE_KBPS = 50_000;
const BASE_PATH_SEGMENT_RE = /^[A-Za-z0-9._~-]+$/;
const BASE_PATH_FORBIDDEN_RE = /[\s\x00-\x1f\x7f\\?#:]/;
const DURATION_RE = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/i;
const DURATION_MULTIPLIERS = Object.freeze({
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
});

export function parseDurationMs(raw) {
  if (raw === undefined || raw === null || typeof raw === "boolean") return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0 || !Number.isSafeInteger(Math.floor(raw))) return null;
    return Math.floor(raw);
  }
  const str = String(raw).trim();
  if (!str) return null;
  const m = DURATION_RE.exec(str);
  if (!m) return null;
  const num = Number(m[1]);
  const unit = (m[2] || "ms").toLowerCase();
  const mult = DURATION_MULTIPLIERS[unit];
  if (!Number.isFinite(num) || num < 0 || !mult) return null;
  const result = Math.floor(num * mult);
  if (!Number.isFinite(result) || result < 0 || !Number.isSafeInteger(result)) return null;
  return result;
}

export function resolveIdleTimeoutMs(env = process.env, fallbackMs = DEFAULT_IDLE_TIMEOUT_MS) {
  const src = env || {};
  const rawShutdown = src.CLOUDDIVE_IDLE_SHUTDOWN;
  if (rawShutdown !== undefined && rawShutdown !== null) {
    if (rawShutdown === false) return 0;
    const shutdownNorm = String(rawShutdown).trim().toLowerCase();
    if (shutdownNorm && FALSY_VALUES.has(shutdownNorm)) return 0;
  }

  const rawTimeout = String(src.CLOUDDIVE_IDLE_TIMEOUT_MS ?? "").trim();
  if (rawTimeout && rawTimeout.toLowerCase() !== "auto") {
    const parsed = parseDurationMs(rawTimeout);
    if (parsed !== null) return parsed;
  }

  const rawKeepAlive = String(src.CLOUDDIVE_KEEP_ALIVE ?? "").trim();
  if (rawKeepAlive) {
    const kaMs = parseDurationMs(rawKeepAlive);
    if (kaMs !== null) return kaMs;
  }

  return fallbackMs;
}

export function parseProfileSetting(rawProfile, rawLowMem) {
  const norm = String(rawProfile ?? "").trim().toLowerCase();
  let profile = "standard";
  let warning = null;
  if (norm === "lite") {
    profile = "lite";
  } else if (norm && norm !== "standard") {
    warning = "Invalid CLOUDDIVE_PROFILE value (use standard or lite); defaulting to standard.";
  }
  const lowMem = profile === "lite" || parseTruthyFlag(rawLowMem, false);
  return { profile, lowMem, warning };
}

export function parseRegionSetting(rawRegion) {
  const norm = String(rawRegion ?? "").trim().toLowerCase();
  if (!norm || norm === "auto") {
    return { region: "auto", valid: true, warning: null };
  }
  if (norm === "global" || norm === "cn") {
    return { region: norm, valid: true, warning: null };
  }
  return {
    region: "auto",
    valid: false,
    warning: "Invalid CLOUDDIVE_REGION value (use auto, global, or cn); defaulting to auto.",
  };
}

export function isSupportedSystemLocale(locale) {
  const norm = String(locale ?? "").trim();
  return norm === "C.UTF-8" || SUPPORTED_SYSTEM_LOCALE_SET.has(norm);
}

export function parseViewerLangSetting(raw) {
  const norm = String(raw ?? "").trim().toLowerCase().replace(/_/g, "-");
  if (!norm || norm === "auto") {
    return { viewerLang: "auto", valid: true, warning: null };
  }
  if (norm === "zh" || norm.startsWith("zh-")) {
    return { viewerLang: "zh", valid: true, warning: null };
  }
  if (norm === "en" || norm.startsWith("en-")) {
    return { viewerLang: "en", valid: true, warning: null };
  }
  return {
    viewerLang: "auto",
    valid: false,
    warning: "Invalid CLOUDDIVE_VIEWER_LANG value (use auto, zh, or en); defaulting to auto.",
  };
}

export function parseDesktopSleepSetting(raw, fallbackMs = DEFAULT_DESKTOP_SLEEP_MS) {
  if (raw === undefined || raw === null) {
    return { desktopSleepMs: fallbackMs, valid: true, warning: null };
  }
  if (raw === false) {
    return { desktopSleepMs: 0, valid: true, warning: null };
  }
  const trimmed = String(raw).trim().toLowerCase();
  if (!trimmed) {
    return { desktopSleepMs: fallbackMs, valid: true, warning: null };
  }
  if (FALSY_VALUES.has(trimmed)) {
    return { desktopSleepMs: 0, valid: true, warning: null };
  }
  const parsed = parseDurationMs(trimmed);
  if (parsed === null) {
    return {
      desktopSleepMs: fallbackMs,
      valid: false,
      warning: "Invalid CLOUDDIVE_DESKTOP_SLEEP_MS value (use e.g. 30m, 1800000, or 0); defaulting to disabled.",
    };
  }
  return { desktopSleepMs: parsed, valid: true, warning: null };
}

export function resolveDesktopSleepMs(env = process.env, fallbackMs = DEFAULT_DESKTOP_SLEEP_MS) {
  const src = env || {};
  return parseDesktopSleepSetting(src.CLOUDDIVE_DESKTOP_SLEEP_MS, fallbackMs).desktopSleepMs;
}

export function parseMaxBitrateKbps(raw) {
  if (raw === undefined || raw === null || raw === false) {
    return { maxBitrateKbps: 0, valid: true, warning: null };
  }
  if (typeof raw === "number") {
    if (raw === 0) return { maxBitrateKbps: 0, valid: true, warning: null };
    if (Number.isInteger(raw) && raw >= MIN_MAX_BITRATE_KBPS && raw <= MAX_MAX_BITRATE_KBPS) {
      return { maxBitrateKbps: raw, valid: true, warning: null };
    }
    return {
      maxBitrateKbps: 0,
      valid: false,
      warning: `Invalid CLOUDDIVE_MAX_BITRATE_KBPS value (use 0 or integer ${MIN_MAX_BITRATE_KBPS}..${MAX_MAX_BITRATE_KBPS}); defaulting to auto.`,
    };
  }
  const trimmed = String(raw).trim().toLowerCase();
  if (!trimmed || trimmed === "0" || trimmed === "auto" || trimmed === "off" || trimmed === "none") {
    return { maxBitrateKbps: 0, valid: true, warning: null };
  }
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isSafeInteger(n) && n >= MIN_MAX_BITRATE_KBPS && n <= MAX_MAX_BITRATE_KBPS) {
      return { maxBitrateKbps: n, valid: true, warning: null };
    }
  }
  return {
    maxBitrateKbps: 0,
    valid: false,
    warning: `Invalid CLOUDDIVE_MAX_BITRATE_KBPS value (use 0 or integer ${MIN_MAX_BITRATE_KBPS}..${MAX_MAX_BITRATE_KBPS}); defaulting to auto.`,
  };
}

export function parseTrustProxySetting(raw) {
  if (raw === undefined || raw === null || raw === false) {
    return { enabled: false, mode: "off", hops: 0, trustPrivate: false, valid: true, warning: null };
  }
  if (raw === true) {
    return { enabled: true, mode: "private", hops: 1, trustPrivate: true, valid: true, warning: null };
  }
  if (typeof raw === "number") {
    if (raw === 0) {
      return { enabled: false, mode: "off", hops: 0, trustPrivate: false, valid: true, warning: null };
    }
    if (Number.isInteger(raw) && raw >= 1 && raw <= 5) {
      return { enabled: true, mode: `hops:${raw}`, hops: raw, trustPrivate: true, valid: true, warning: null };
    }
    return {
      enabled: false,
      mode: "off",
      hops: 0,
      trustPrivate: false,
      valid: false,
      warning: "Invalid CLOUDDIVE_TRUST_PROXY value (use 0, 1..5, true, loopback, or private); defaulting to disabled.",
    };
  }
  const norm = String(raw).trim().toLowerCase();
  if (!norm || FALSY_VALUES.has(norm)) {
    return { enabled: false, mode: "off", hops: 0, trustPrivate: false, valid: true, warning: null };
  }
  if (norm === "loopback") {
    return { enabled: true, mode: "loopback", hops: 1, trustPrivate: false, valid: true, warning: null };
  }
  if (norm === "private" || norm === "true" || norm === "yes" || norm === "on") {
    return { enabled: true, mode: "private", hops: 1, trustPrivate: true, valid: true, warning: null };
  }
  if (/^[1-5]$/.test(norm)) {
    const hops = Number(norm);
    return { enabled: true, mode: `hops:${hops}`, hops, trustPrivate: true, valid: true, warning: null };
  }
  return {
    enabled: false,
    mode: "off",
    hops: 0,
    trustPrivate: false,
    valid: false,
    warning: "Invalid CLOUDDIVE_TRUST_PROXY value (use 0, 1..5, true, loopback, or private); defaulting to disabled.",
  };
}

export function normalizeIpAddress(raw) {
  let s = String(raw ?? "").trim();
  if (!s) return "";
  const pctIdx = s.indexOf("%");
  if (pctIdx > 0) s = s.slice(0, pctIdx);
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  const lower = s.toLowerCase();
  if (lower.startsWith("::ffff:")) {
    const v4 = lower.slice(7);
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(v4)) return v4;
  }
  return lower;
}

function parseIpv4Octets(ip) {
  const parts = String(ip || "").split(".");
  if (parts.length !== 4) return null;
  const nums = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

export function isLoopbackIp(raw) {
  const ip = normalizeIpAddress(raw);
  if (!ip) return false;
  if (ip === "::1" || ip === "0:0:0:0:0:0:0:1") return true;
  const octets = parseIpv4Octets(ip);
  return Boolean(octets && octets[0] === 127);
}

export function isPrivateOrLoopbackIp(raw) {
  const ip = normalizeIpAddress(raw);
  if (!ip) return false;
  if (isLoopbackIp(ip)) return true;
  const octets = parseIpv4Octets(ip);
  if (octets) {
    if (octets[0] === 10) return true;
    if (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) return true;
    if (octets[0] === 192 && octets[1] === 168) return true;
    return false;
  }
  // IPv6 ULA (fc00::/7) and link-local (fe80::/10)
  if (/^f[cd][0-9a-f]{2}:/.test(ip) || /^fe[89ab][0-9a-f]:/.test(ip)) return true;
  return false;
}

export function isTrustedProxyPeer(remoteAddress, trustProxy) {
  if (!trustProxy || !trustProxy.enabled) return false;
  return trustProxy.trustPrivate ? isPrivateOrLoopbackIp(remoteAddress) : isLoopbackIp(remoteAddress);
}

export function extractClientIp(req, trustProxy) {
  const peerRaw = String(req?.socket?.remoteAddress || "unknown").trim();
  const peer = normalizeIpAddress(peerRaw) || "unknown";
  if (!isTrustedProxyPeer(peerRaw, trustProxy)) {
    return peer.slice(0, 128);
  }
  const rawXff = req?.headers?.["x-forwarded-for"];
  const xffText = Array.isArray(rawXff) ? rawXff.join(",") : String(rawXff || "");
  const xffParts = xffText
    .split(",")
    .map((part) => normalizeIpAddress(part))
    .filter(Boolean);
  if (xffParts.length > 0) {
    const hops = Math.max(1, Number(trustProxy.hops) || 1);
    const idx = Math.max(0, xffParts.length - hops);
    return xffParts[idx].slice(0, 128);
  }
  const rawXri = req?.headers?.["x-real-ip"];
  const xri = normalizeIpAddress(Array.isArray(rawXri) ? rawXri[0] : rawXri);
  if (xri) return xri.slice(0, 128);
  return peer.slice(0, 128);
}

export function parseEmbedAllowedOrigins(raw) {
  const text = String(raw ?? "").trim();
  if (!text) {
    return { origins: [], valid: true, warning: null };
  }
  const origins = [];
  const seen = new Set();
  const invalidEntries = [];
  for (const part of text.split(",")) {
    const item = part.trim();
    if (!item) continue;
    let parsed = null;
    try {
      parsed = new URL(item);
    } catch {
      invalidEntries.push(item.slice(0, 48));
      continue;
    }
    if (
      parsed.protocol !== "https:" ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash ||
      (parsed.pathname && parsed.pathname !== "/")
    ) {
      invalidEntries.push(item.slice(0, 48));
      continue;
    }
    const norm = parsed.origin.toLowerCase();
    if (!seen.has(norm)) {
      seen.add(norm);
      origins.push(norm);
    }
  }
  return {
    origins,
    valid: invalidEntries.length === 0,
    warning:
      invalidEntries.length > 0
        ? "Ignored invalid entry in CLOUDDIVE_EMBED_ALLOWED_ORIGINS (must be comma-separated https:// origins with no path or query)."
        : null,
  };
}

export function parseBasePath(raw) {
  if (raw === undefined || raw === null) {
    return { basePath: "", valid: true, warning: null };
  }
  const original = String(raw);
  const val = original.trim();
  if (!val || val === "/") {
    return { basePath: "", valid: true, warning: null };
  }
  const invalid = (reason) => ({
    basePath: "",
    valid: false,
    warning: `Invalid CLOUDDIVE_BASE_PATH (${reason}); defaulting to root '/'.`,
  });
  if (val.length > 256 || BASE_PATH_FORBIDDEN_RE.test(val) || val.includes("//")) {
    return invalid("contains forbidden characters, protocol, whitespace, or double slashes");
  }
  const withoutLeading = val.startsWith("/") ? val.slice(1) : val;
  const withoutTrailing = withoutLeading.endsWith("/") ? withoutLeading.slice(0, -1) : withoutLeading;
  if (!withoutTrailing) {
    return { basePath: "", valid: true, warning: null };
  }
  const segments = withoutTrailing.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || !BASE_PATH_SEGMENT_RE.test(seg)) {
      return invalid("contains empty, dot, or invalid path segment");
    }
  }
  return {
    basePath: `/${segments.join("/")}`,
    valid: true,
    warning: null,
  };
}

export function redactStartUrl(raw) {
  const val = String(raw ?? "").trim();
  if (!val) return null;
  try {
    const u = new URL(val);
    if (!ALLOWED_START_URL_SCHEMES.has(u.protocol) || !u.hostname) {
      return "[redacted-invalid-url]";
    }
    const pathname = u.pathname && u.pathname !== "/" ? u.pathname : "";
    return `${u.origin}${pathname}`;
  } catch {
    return "[redacted-invalid-url]";
  }
}

export function validateStartUrl(raw) {
  const val = String(raw ?? "").trim();
  if (!val) {
    return {
      startUrl: "",
      startUrlConfigured: false,
      startUrlRedacted: null,
      valid: true,
      warning: null,
    };
  }
  const invalid = (reason) => ({
    startUrl: "",
    startUrlConfigured: false,
    startUrlRedacted: null,
    valid: false,
    warning: `Invalid CLOUDDIVE_START_URL (${reason}); ignoring.`,
  });
  if (val.length > MAX_START_URL_LENGTH) {
    return invalid(`exceeds ${MAX_START_URL_LENGTH} chars`);
  }
  if (val.startsWith("-") || FORBIDDEN_START_URL_CHARS_RE.test(val)) {
    return invalid("contains forbidden characters or leading dash");
  }
  let parsed;
  try {
    parsed = new URL(val);
  } catch {
    return invalid("malformed URL");
  }
  if (!ALLOWED_START_URL_SCHEMES.has(parsed.protocol)) {
    return invalid("only http:// and https:// schemes are allowed");
  }
  if (!parsed.hostname) {
    return invalid("missing hostname");
  }
  return {
    startUrl: val,
    startUrlConfigured: true,
    startUrlRedacted: redactStartUrl(val),
    valid: true,
    warning: null,
  };
}

export const DEFAULT_DESKTOP_USER = "clouddive";
const LINUX_USERNAME_RE = /^[a-z_][a-z0-9_-]{0,31}$/;

export function parseTruthyFlag(raw, defaultValue = false) {
  if (raw === undefined || raw === null) return Boolean(defaultValue);
  if (typeof raw === "boolean") return raw;
  const norm = String(raw).trim().toLowerCase();
  if (!norm) return Boolean(defaultValue);
  if (TRUTHY_VALUES.has(norm)) return true;
  if (FALSY_VALUES.has(norm)) return false;
  return Boolean(defaultValue);
}

export function parseStrictBoolFlag(raw) {
  if (typeof raw === "boolean") return raw;
  if (raw === 1 || raw === 0) return Boolean(raw);
  if (typeof raw === "string") {
    const norm = raw.trim().toLowerCase();
    if (AUTO_OVERLAY_ON_VALUES.has(norm)) return true;
    if (AUTO_OVERLAY_OFF_VALUES.has(norm)) return false;
  }
  return null;
}

export function parseAutoOverlaySetting(raw) {
  if (raw === undefined || raw === null) {
    return { enabled: true, mode: "on", warning: null };
  }
  if (typeof raw === "boolean") {
    return { enabled: raw, mode: raw ? "on" : "off", warning: null };
  }
  const norm = String(raw).trim().toLowerCase();
  if (!norm || AUTO_OVERLAY_ON_VALUES.has(norm)) {
    return { enabled: true, mode: "on", warning: null };
  }
  if (AUTO_OVERLAY_OFF_VALUES.has(norm)) {
    return { enabled: false, mode: "off", warning: null };
  }
  return {
    enabled: true,
    mode: "on",
    warning: "Invalid CLOUDDIVE_AUTO_OVERLAY value (use 1/true/on or 0/false/off/none); defaulting to enabled.",
  };
}

export function parseEphemeralFlag(raw) {
  return parseTruthyFlag(raw, false);
}

export function parseHideDockFlag(raw) {
  return parseTruthyFlag(raw, false);
}

const VALID_DISPLAY_BACKENDS = new Set(["auto", "xtigervnc", "xvfb"]);

export function parseDisplayBackend(raw) {
  const norm = String(raw ?? "").trim().toLowerCase();
  if (!norm || norm === "auto") {
    return { backend: "auto", valid: true, warning: null };
  }
  if (VALID_DISPLAY_BACKENDS.has(norm)) {
    return { backend: norm, valid: true, warning: null };
  }
  return {
    backend: "auto",
    valid: false,
    warning: "Invalid CLOUDDIVE_DISPLAY_BACKEND value (use auto, xtigervnc, or xvfb); defaulting to auto.",
  };
}

export function parseDropPrivilegesFlag(raw) {
  return parseTruthyFlag(raw, false);
}

export function parseAllowSudoFlag(raw) {
  return parseTruthyFlag(raw, false);
}

export function parseAudioEnabledFlag(raw) {
  return parseTruthyFlag(raw, true);
}

export function validateDesktopUser(raw) {
  const val = String(raw ?? "").trim();
  if (!val) {
    return { user: DEFAULT_DESKTOP_USER, valid: true, warning: null };
  }
  if (!LINUX_USERNAME_RE.test(val)) {
    return {
      user: DEFAULT_DESKTOP_USER,
      valid: false,
      warning: `Invalid CLOUDDIVE_DESKTOP_USER '${val.slice(0, 32)}' (must match /^[a-z_][a-z0-9_-]{0,31}$/); defaulting to '${DEFAULT_DESKTOP_USER}'.`,
    };
  }
  return { user: val, valid: true, warning: null };
}

export function lookupPasswdUser(username, passwdPath = "/etc/passwd") {
  const target = String(username ?? "").trim();
  if (!target || !LINUX_USERNAME_RE.test(target)) return null;
  if (!existsSync(passwdPath)) return null;
  try {
    const raw = readFileSync(passwdPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      if (!line || line.startsWith("#")) continue;
      const parts = line.split(":");
      if (parts.length < 7) continue;
      if (parts[0] === target) {
        const uid = Number(parts[2]);
        const gid = Number(parts[3]);
        if (!Number.isInteger(uid) || uid < 0 || !Number.isInteger(gid) || gid < 0) return null;
        return {
          user: parts[0],
          uid,
          gid,
          home: parts[5] || `/home/${parts[0]}`,
          shell: parts[6] || "/bin/bash",
        };
      }
    }
  } catch {}
  return null;
}

function detectCurrentRuntimeUser() {
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  let username = "";
  try {
    username = userInfo().username || "";
  } catch {}
  if (!username) {
    username = uid === 0 ? "root" : String(process.env.USER || process.env.LOGNAME || "user");
  }
  return { uid, username };
}

export function resolvePrivilegeSpec(
  env = process.env,
  {
    currentUid = undefined,
    currentUsername = undefined,
    lookupUser = lookupPasswdUser,
    setprivBin = undefined,
  } = {},
) {
  const src = env || {};
  const requested = parseDropPrivilegesFlag(src.CLOUDDIVE_DROP_PRIVILEGES);
  const allowSudo = parseAllowSudoFlag(src.CLOUDDIVE_ALLOW_SUDO);
  const userInfoParsed = validateDesktopUser(src.CLOUDDIVE_DESKTOP_USER);
  const detected = detectCurrentRuntimeUser();
  const uidNow = currentUid !== undefined ? currentUid : detected.uid;
  const userNow = currentUsername !== undefined ? currentUsername : detected.username;
  const isRoot = uidNow === 0;
  const bin = String(setprivBin || src.CLOUDDIVE_SETPRIV_BIN || "setpriv").trim() || "setpriv";

  const warnings = [];
  if (userInfoParsed.warning) warnings.push(userInfoParsed.warning);

  if (!requested) {
    return {
      requested: false,
      active: false,
      isRoot,
      allowSudo,
      noNewPrivs: false,
      targetUser: userInfoParsed.user,
      desktopUser: userNow || (isRoot ? "root" : "user"),
      uid: null,
      gid: null,
      home: null,
      shell: null,
      setprivBin: bin,
      error: null,
      warnings,
    };
  }

  if (!isRoot) {
    return {
      requested: true,
      active: false,
      isRoot: false,
      allowSudo,
      noNewPrivs: false,
      targetUser: userInfoParsed.user,
      desktopUser: userNow || "user",
      uid: null,
      gid: null,
      home: null,
      shell: null,
      setprivBin: bin,
      error: null,
      warnings,
    };
  }

  if (userInfoParsed.user === "root") {
    const errMsg = "CLOUDDIVE_DROP_PRIVILEGES=1 cannot target 'root'; choose a non-root user such as 'clouddive'.";
    warnings.push(errMsg);
    return {
      requested: true,
      active: false,
      isRoot: true,
      allowSudo,
      noNewPrivs: false,
      targetUser: userInfoParsed.user,
      desktopUser: "root",
      uid: null,
      gid: null,
      home: null,
      shell: null,
      setprivBin: bin,
      error: errMsg,
      warnings,
    };
  }

  const record = lookupUser(userInfoParsed.user);
  if (!record || record.uid === 0) {
    const errMsg = `CLOUDDIVE_DROP_PRIVILEGES=1 target user '${userInfoParsed.user}' was not found as a non-root account.`;
    warnings.push(errMsg);
    return {
      requested: true,
      active: false,
      isRoot: true,
      allowSudo,
      noNewPrivs: false,
      targetUser: userInfoParsed.user,
      desktopUser: "root",
      uid: null,
      gid: null,
      home: null,
      shell: null,
      setprivBin: bin,
      error: errMsg,
      warnings,
    };
  }

  return {
    requested: true,
    active: true,
    isRoot: true,
    allowSudo,
    noNewPrivs: !allowSudo,
    targetUser: record.user,
    desktopUser: record.user,
    uid: record.uid,
    gid: record.gid,
    home: record.home,
    shell: record.shell,
    setprivBin: bin,
    error: null,
    warnings,
  };
}

export function buildPrivilegeDropCommand(command, args = [], privSpec = null) {
  const argList = Array.isArray(args) ? [...args] : [];
  if (!privSpec || !privSpec.active) {
    return { command, args: argList, envOverrides: {} };
  }
  const spArgs = [
    `--reuid=${privSpec.uid}`,
    `--regid=${privSpec.gid}`,
    "--init-groups",
  ];
  if (privSpec.noNewPrivs) {
    spArgs.push("--no-new-privs");
  }
  spArgs.push("--", command, ...argList);
  const envOverrides = {
    HOME: privSpec.home || `/home/${privSpec.desktopUser}`,
    USER: privSpec.desktopUser,
    LOGNAME: privSpec.desktopUser,
  };
  return {
    command: privSpec.setprivBin || "setpriv",
    args: spArgs,
    envOverrides,
  };
}

export function validateTimezone(raw) {
  const val = String(raw ?? "").trim();
  if (!val || val.toLowerCase() === "auto") {
    return { timezone: "", valid: true, warning: null };
  }
  if (val.length > 64 || val.includes("..") || !TZ_FORMAT_RE.test(val)) {
    return {
      timezone: "",
      valid: false,
      warning: "Invalid timezone format for TZ/CLOUDDIVE_TZ (expected IANA name like Asia/Shanghai or UTC); ignoring.",
    };
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: val });
  } catch {
    return {
      timezone: "",
      valid: false,
      warning: "Unknown IANA timezone for TZ/CLOUDDIVE_TZ; ignoring.",
    };
  }
  return { timezone: val, valid: true, warning: null };
}

export function parseLangConfig(raw) {
  const val = String(raw ?? "").trim();
  if (!val || val.toLowerCase() === "auto") {
    return { desktopLang: "", chromeLang: "", language: "", valid: true, warning: null };
  }
  if (val.length > 32) {
    return {
      desktopLang: "",
      chromeLang: "",
      language: "",
      valid: false,
      warning: "Invalid CLOUDDIVE_LANG value (too long); ignoring.",
    };
  }
  const match = LANG_FORMAT_RE.exec(val);
  if (!match) {
    return {
      desktopLang: "",
      chromeLang: "",
      language: "",
      valid: false,
      warning: "Invalid CLOUDDIVE_LANG format (expected e.g. zh_CN.UTF-8, en_US.UTF-8, zh-CN, en-US); ignoring.",
    };
  }
  if (match[1]) {
    return { desktopLang: "C.UTF-8", chromeLang: "", language: "", valid: true, warning: null };
  }
  const lang = match[2].toLowerCase();
  const regionOrScript = match[3] || "";
  if (!regionOrScript) {
    const preset = BARE_LANG_DEFAULTS[lang];
    if (preset) {
      return { ...preset, valid: true, warning: null };
    }
    return {
      desktopLang: `${lang}.UTF-8`,
      chromeLang: lang,
      language: lang,
      valid: true,
      warning: null,
    };
  }
  const scriptKey = `${lang}:${regionOrScript.toLowerCase()}`;
  if (SCRIPT_REGION_MAP[scriptKey]) {
    return { ...SCRIPT_REGION_MAP[scriptKey], valid: true, warning: null };
  }
  const region = regionOrScript.toUpperCase();
  return {
    desktopLang: `${lang}_${region}.UTF-8`,
    chromeLang: `${lang}-${region}`,
    language: `${lang}_${region}:${lang}`,
    valid: true,
    warning: null,
  };
}

export function redactProxyUrl(raw) {
  const val = String(raw ?? "").trim();
  if (!val) return null;
  try {
    const u = new URL(val);
    if (!ALLOWED_PROXY_SCHEMES.has(u.protocol) || !u.hostname) {
      return "[redacted-invalid-proxy]";
    }
    const authMarker = u.username || u.password ? "***@" : "";
    return `${u.protocol}//${authMarker}${u.host}`;
  } catch {
    return "[redacted-invalid-proxy]";
  }
}

export function parseProxyConfig(raw) {
  const val = String(raw ?? "").trim();
  if (!val) {
    return {
      proxy: "",
      proxyConfigured: false,
      proxyRedacted: null,
      valid: true,
      warning: null,
    };
  }
  const invalid = () => ({
    proxy: "",
    proxyConfigured: false,
    proxyRedacted: null,
    valid: false,
    warning:
      "Invalid CLOUDDIVE_PROXY value (allowed schemes: http://, https://, socks5://, socks5h:// with host[:port] and no whitespace or path); ignoring proxy.",
  });
  if (val.length > 512 || val.startsWith("-") || FORBIDDEN_PROXY_CHARS_RE.test(val)) {
    return invalid();
  }
  let parsed;
  try {
    parsed = new URL(val);
  } catch {
    return invalid();
  }
  if (!ALLOWED_PROXY_SCHEMES.has(parsed.protocol)) return invalid();
  if (!parsed.hostname) return invalid();
  if (parsed.search || parsed.hash) return invalid();
  if (parsed.pathname && parsed.pathname !== "/") return invalid();
  const authPart =
    parsed.username || parsed.password
      ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ""}@`
      : "";
  const normalized = `${parsed.protocol}//${authPart}${parsed.host}`;
  return {
    proxy: normalized,
    proxyConfigured: true,
    proxyRedacted: redactProxyUrl(normalized),
    valid: true,
    warning: null,
  };
}

export function buildChromeHostResolverRules(rawProxy) {
  const parsed = parseProxyConfig(rawProxy);
  if (!parsed.valid || !parsed.proxyConfigured || !parsed.proxy) return "";
  try {
    const u = new URL(parsed.proxy);
    if (SOCKS5_PROXY_SCHEMES.has(u.protocol)) {
      return SOCKS5_HOST_RESOLVER_RULES;
    }
  } catch {}
  return "";
}

export function mergeNoProxy(existing = "") {
  const parts = String(existing || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const set = new Set(parts);
  for (const host of ["127.0.0.1", "localhost", "::1"]) {
    if (!set.has(host)) {
      parts.push(host);
      set.add(host);
    }
  }
  return parts.join(",");
}

export function parseNoProxySetting(raw) {
  const text = String(raw ?? "").trim();
  if (!text) {
    return { noProxy: "", entries: [], valid: true, warning: null };
  }
  if (text.length > 1024 || FORBIDDEN_SHELL_META_RE.test(text)) {
    return {
      noProxy: "",
      entries: [],
      valid: false,
      warning: "Invalid CLOUDDIVE_NO_PROXY value (contains forbidden characters or exceeds 1024 chars); ignoring.",
    };
  }
  const entries = [];
  const seen = new Set();
  const invalid = [];
  for (const rawPart of text.split(",")) {
    const item = rawPart.trim();
    if (!item) continue;
    if (!NO_PROXY_ITEM_RE.test(item) || item.startsWith("-")) {
      invalid.push(item.slice(0, 32));
      continue;
    }
    if (!seen.has(item)) {
      seen.add(item);
      entries.push(item);
    }
  }
  return {
    noProxy: entries.join(","),
    entries,
    valid: invalid.length === 0,
    warning:
      invalid.length > 0
        ? "Ignored invalid host/CIDR entry in CLOUDDIVE_NO_PROXY."
        : null,
  };
}

export function parseChromeExtraArgs(raw) {
  if (raw === undefined || raw === null) {
    return { args: [], rejected: [], valid: true, warning: null };
  }
  const text = Array.isArray(raw) ? raw.map((x) => String(x ?? "").trim()).filter(Boolean).join(" ") : String(raw).trim();
  if (!text) {
    return { args: [], rejected: [], valid: true, warning: null };
  }
  if (text.length > CHROME_EXTRA_ARGS_MAX_LEN) {
    return {
      args: [],
      rejected: ["<too-long>"],
      valid: false,
      warning: `Invalid CLOUDDIVE_CHROME_EXTRA_ARGS (exceeds ${CHROME_EXTRA_ARGS_MAX_LEN} chars); ignoring.`,
    };
  }
  if (FORBIDDEN_SHELL_META_RE.test(text)) {
    return {
      args: [],
      rejected: ["<forbidden-metachar>"],
      valid: false,
      warning: "Rejected CLOUDDIVE_CHROME_EXTRA_ARGS containing shell metacharacters or quotes.",
    };
  }
  const tokens = text.split(/\s+/).filter(Boolean);
  const args = [];
  const rejected = [];
  const seenNames = new Set();
  for (const token of tokens) {
    if (args.length >= CHROME_EXTRA_ARGS_MAX_COUNT) {
      rejected.push(token.slice(0, 48));
      continue;
    }
    const m = CHROME_EXTRA_ARG_TOKEN_RE.exec(token);
    if (!m) {
      rejected.push(token.slice(0, 48));
      continue;
    }
    const name = m[1].toLowerCase();
    const val = m[2];
    if (FORBIDDEN_CHROME_EXTRA_PREFIXES.some((p) => name === p || name.startsWith(`${p}-`))) {
      rejected.push(`--${name}`);
      continue;
    }
    if (!ALLOWED_CHROME_EXTRA_FLAG_SET.has(name)) {
      rejected.push(`--${name}`);
      continue;
    }
    if (name === "force-device-scale-factor") {
      const n = Number(val);
      if (!val || !Number.isFinite(n) || n < 0.5 || n > 3.0) {
        rejected.push(`--${name}`);
        continue;
      }
    }
    if (seenNames.has(name)) continue;
    seenNames.add(name);
    args.push(val !== undefined ? `--${name}=${val}` : `--${name}`);
  }
  return {
    args,
    rejected,
    valid: rejected.length === 0,
    warning:
      rejected.length > 0
        ? `Ignored disallowed or unsafe flag(s) in CLOUDDIVE_CHROME_EXTRA_ARGS: ${rejected.slice(0, 5).join(", ")}.`
        : null,
  };
}

export function parseSessionTtlMs(raw, fallbackMs = DEFAULT_SESSION_TTL_MS) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { sessionTtlMs: fallbackMs, valid: true, warning: null };
  }
  const parsed = parseDurationMs(raw);
  if (parsed === null || parsed < 1) {
    return {
      sessionTtlMs: fallbackMs,
      valid: false,
      warning: "Invalid CLOUDDIVE_SESSION_TTL_MS value (use e.g. 12h or positive ms); defaulting to 12h.",
    };
  }
  return { sessionTtlMs: Math.min(MAX_SESSION_TTL_MS, Math.max(1, parsed)), valid: true, warning: null };
}

export function parseTicketTtlMs(raw, fallbackMs = DEFAULT_TICKET_TTL_MS) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { ticketTtlMs: fallbackMs, valid: true, warning: null };
  }
  const parsed = parseDurationMs(raw);
  if (parsed === null || parsed < 1) {
    return {
      ticketTtlMs: fallbackMs,
      valid: false,
      warning: "Invalid CLOUDDIVE_TICKET_TTL_MS value (use e.g. 30m or ms between 1m and 24h); defaulting to 30m.",
    };
  }
  return {
    ticketTtlMs: Math.min(MAX_TICKET_TTL_MS, Math.max(MIN_TICKET_TTL_MS, parsed)),
    valid: true,
    warning: null,
  };
}

export function parseAutoReturnSetting(raw, fallbackMs = DEFAULT_AUTO_RETURN_MS) {
  if (raw === undefined || raw === null) {
    return { autoReturnMs: fallbackMs, valid: true, warning: null };
  }
  if (typeof raw === "boolean") {
    return { autoReturnMs: raw ? fallbackMs : 0, valid: true, warning: null };
  }
  const norm = String(raw).trim().toLowerCase();
  if (!norm || norm === "default" || norm === "auto") {
    return { autoReturnMs: fallbackMs, valid: true, warning: null };
  }
  if (FALSY_VALUES.has(norm) || norm === "disabled") {
    return { autoReturnMs: 0, valid: true, warning: null };
  }
  if (TRUTHY_VALUES.has(norm)) {
    return { autoReturnMs: fallbackMs, valid: true, warning: null };
  }
  const parsed = parseDurationMs(norm);
  if (parsed === null) {
    return {
      autoReturnMs: fallbackMs,
      valid: false,
      warning: "Invalid CLOUDDIVE_AUTO_RETURN_MS value (use 0/off or duration like 60s / 60000); defaulting to 60s.",
    };
  }
  if (parsed <= 0) {
    return { autoReturnMs: 0, valid: true, warning: null };
  }
  return {
    autoReturnMs: Math.min(MAX_AUTO_RETURN_MS, Math.max(MIN_AUTO_RETURN_MS, parsed)),
    valid: true,
    warning: null,
  };
}

export function parseHostSetting(raw, fallback = DEFAULT_HOST) {
  const val = String(raw ?? "").trim();
  if (!val) return { host: fallback, valid: true, warning: null };
  if (!HOST_FORMAT_RE.test(val) || val.startsWith("-")) {
    return {
      host: fallback,
      valid: false,
      warning: `Invalid CLOUDDIVE_HOST value; defaulting to ${fallback}.`,
    };
  }
  return { host: val, valid: true, warning: null };
}

export function parsePortSetting(raw, fallback = DEFAULT_PORT) {
  const val = String(raw ?? "").trim();
  if (!val) return { port: fallback, valid: true, warning: null };
  if (/^\d{1,5}$/.test(val)) {
    const n = Number(val);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) {
      return { port: n, valid: true, warning: null };
    }
  }
  return {
    port: fallback,
    valid: false,
    warning: `Invalid CLOUDDIVE_PORT value (expected 1..65535); defaulting to ${fallback}.`,
  };
}

export function redactNotifyWebhookUrl(raw) {
  const val = String(raw ?? "").trim();
  if (!val) return null;
  try {
    const u = new URL(val);
    if (!ALLOWED_NOTIFY_WEBHOOK_SCHEMES.has(u.protocol) || !u.hostname) {
      return "[redacted-invalid-url]";
    }
    return `${u.protocol}//${u.host}/***`;
  } catch {
    return "[redacted-invalid-url]";
  }
}

export function parseNotifyWebhookUrl(raw) {
  const val = String(raw ?? "").trim();
  if (!val) {
    return {
      url: "",
      configured: false,
      redacted: null,
      valid: true,
      warning: null,
    };
  }
  const invalid = (reason) => ({
    url: "",
    configured: false,
    redacted: null,
    valid: false,
    warning: `Invalid CLOUDDIVE_NOTIFY_WEBHOOK (${reason}); webhook notifications disabled.`,
  });
  if (val.length > MAX_NOTIFY_WEBHOOK_URL_LENGTH) {
    return invalid(`exceeds ${MAX_NOTIFY_WEBHOOK_URL_LENGTH} chars`);
  }
  if (val.startsWith("-") || FORBIDDEN_NOTIFY_WEBHOOK_CHARS_RE.test(val)) {
    return invalid("contains forbidden characters or whitespace");
  }
  let parsed;
  try {
    parsed = new URL(val);
  } catch {
    return invalid("malformed URL");
  }
  if (!ALLOWED_NOTIFY_WEBHOOK_SCHEMES.has(parsed.protocol)) {
    return invalid("only http:// and https:// schemes are allowed");
  }
  if (!parsed.hostname) {
    return invalid("missing hostname");
  }
  return {
    url: val,
    configured: true,
    redacted: redactNotifyWebhookUrl(val),
    valid: true,
    warning: null,
  };
}

export function parseNotifyEvents(raw) {
  if (raw === undefined || raw === null) {
    return {
      events: [...DEFAULT_NOTIFY_EVENTS],
      mode: "default",
      valid: true,
      warning: null,
    };
  }
  const text = Array.isArray(raw)
    ? raw.map((x) => String(x ?? "").trim()).filter(Boolean).join(",")
    : String(raw).trim();
  if (!text) {
    return {
      events: [...DEFAULT_NOTIFY_EVENTS],
      mode: "default",
      valid: true,
      warning: null,
    };
  }
  const lower = text.toLowerCase();
  if (lower === "off" || lower === "none" || lower === "0" || lower === "false") {
    return {
      events: [],
      mode: "off",
      valid: true,
      warning: null,
    };
  }
  if (lower === "all" || lower === "*") {
    return {
      events: [...VALID_NOTIFY_EVENTS],
      mode: "all",
      valid: true,
      warning: null,
    };
  }
  const events = [];
  const seen = new Set();
  const invalid = [];
  for (const part of lower.split(",")) {
    const item = part.trim();
    if (!item) continue;
    if (item === "all" || item === "*") {
      for (const ev of VALID_NOTIFY_EVENTS) {
        if (!seen.has(ev)) {
          seen.add(ev);
          events.push(ev);
        }
      }
      continue;
    }
    if (VALID_NOTIFY_EVENT_SET.has(item)) {
      if (!seen.has(item)) {
        seen.add(item);
        events.push(item);
      }
      continue;
    }
    invalid.push(item.slice(0, 32));
  }
  if (events.length === 0 && invalid.length > 0) {
    return {
      events: [...DEFAULT_NOTIFY_EVENTS],
      mode: "default",
      valid: false,
      warning: `Invalid CLOUDDIVE_NOTIFY_EVENTS value (valid: ${VALID_NOTIFY_EVENTS.join(", ")}, all, off); defaulting to ${DEFAULT_NOTIFY_EVENTS.join(",")}.`,
    };
  }
  return {
    events,
    mode: events.length === VALID_NOTIFY_EVENTS.length ? "all" : "custom",
    valid: invalid.length === 0,
    warning:
      invalid.length > 0
        ? `Ignored unknown event(s) in CLOUDDIVE_NOTIFY_EVENTS: ${invalid.slice(0, 5).join(", ")}.`
        : null,
  };
}

export function parseNotifySecret(raw) {
  if (raw === undefined || raw === null) {
    return { secret: "", configured: false, valid: true, warning: null };
  }
  const val = String(raw).trim();
  if (!val) {
    return { secret: "", configured: false, valid: true, warning: null };
  }
  if (val.length > MAX_NOTIFY_SECRET_LENGTH || NOTIFY_SECRET_CONTROL_RE.test(val)) {
    return {
      secret: "",
      configured: false,
      valid: false,
      warning: `Invalid CLOUDDIVE_NOTIFY_SECRET (must not contain control characters or exceed ${MAX_NOTIFY_SECRET_LENGTH} chars); webhook signing disabled.`,
    };
  }
  return {
    secret: val,
    configured: true,
    valid: true,
    warning: null,
  };
}

export function parseNotifyTimeoutMs(raw) {
  if (raw === undefined || raw === null || raw === false) {
    return { timeoutMs: DEFAULT_NOTIFY_TIMEOUT_MS, valid: true, warning: null };
  }
  if (typeof raw === "string" && raw.trim() === "") {
    return { timeoutMs: DEFAULT_NOTIFY_TIMEOUT_MS, valid: true, warning: null };
  }
  const parsed = parseDurationMs(raw);
  if (parsed !== null && parsed >= MIN_NOTIFY_TIMEOUT_MS && parsed <= MAX_NOTIFY_TIMEOUT_MS) {
    return { timeoutMs: parsed, valid: true, warning: null };
  }
  return {
    timeoutMs: DEFAULT_NOTIFY_TIMEOUT_MS,
    valid: false,
    warning: `Invalid CLOUDDIVE_NOTIFY_TIMEOUT_MS value (expected ${MIN_NOTIFY_TIMEOUT_MS}..${MAX_NOTIFY_TIMEOUT_MS} ms); defaulting to ${DEFAULT_NOTIFY_TIMEOUT_MS}.`,
  };
}

export function deriveViewerLangFromDesktopLang(raw) {
  const s = String(raw ?? "").trim().toLowerCase().replace(/_/g, "-");
  if (!s || s === "auto" || s === "c" || s === "c.utf-8" || s === "posix" || s === "posix.utf-8") {
    return "";
  }
  if (s === "zh" || s.startsWith("zh-") || s.startsWith("cmn")) return "zh";
  if (/^[a-z]{2,3}(?:-[a-z0-9]{2,4})?(?:\.[a-z0-9-]+)?$/i.test(s)) return "en";
  return "";
}

function isPathInsideDir(targetPath, baseDir) {
  const absTarget = resolve(targetPath);
  const absBase = resolve(baseDir);
  return absTarget === absBase || absTarget.startsWith(`${absBase}${sep}`);
}

export function resolveRuntimeLocaleFilePath({
  env = process.env,
  workspaceDir = "/workspace",
  stateDir = "/tmp/clouddive",
} = {}) {
  const src = env || {};
  const ws = resolve(String(workspaceDir || src.CLOUDDIVE_WORKSPACE || src.CLOUDDIVE_CWD || "/workspace"));
  const explicitFile = String(src.CLOUDDIVE_LOCALE_FILE ?? "").trim();
  if (explicitFile) {
    const abs = resolve(explicitFile);
    if (isPathInsideDir(abs, ws)) {
      throw new Error(`Unsafe CLOUDDIVE_LOCALE_FILE (${abs}) must not be inside workspace (${ws}).`);
    }
    return abs;
  }
  const explicitTokenDir = String(src.CLOUDDIVE_TOKEN_DIR ?? "").trim();
  if (explicitTokenDir) {
    const abs = resolve(explicitTokenDir, "runtime-locale.env");
    if (isPathInsideDir(abs, ws)) {
      throw new Error(`Unsafe CLOUDDIVE_TOKEN_DIR (${explicitTokenDir}) must not be inside workspace (${ws}).`);
    }
    return abs;
  }
  const defaultPath = "/var/lib/clouddive/runtime-locale.env";
  if (!isPathInsideDir(defaultPath, ws)) {
    try {
      mkdirSync(dirname(defaultPath), { recursive: true, mode: 0o700 });
      return defaultPath;
    } catch {}
  }
  const fallbackBase = resolve(String(stateDir || src.CLOUDDIVE_STATE_DIR || "/tmp/clouddive"));
  if (isPathInsideDir(fallbackBase, ws)) {
    throw new Error(`Fallback stateDir (${fallbackBase}) must not be inside workspace (${ws}).`);
  }
  return join(fallbackBase, "runtime-locale.env");
}

export function parseRuntimeLocaleFile(filePath) {
  const result = {};
  if (!filePath || !existsSync(filePath)) return result;
  let content = "";
  try {
    content = readFileSync(filePath, "utf8");
  } catch {
    return result;
  }
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!RUNTIME_LOCALE_ALLOWED_SET.has(key)) continue;
    let val = line.slice(eq + 1).trim();
    if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
      val = val.slice(1, -1);
    }
    if (!val || /[\x00-\x1f\x7f'"`;$|&<>\\]/.test(val)) continue;
    result[key] = val;
  }
  return result;
}

export function writeRuntimeLocaleFile(filePath, entries = {}) {
  if (!filePath) throw new Error("Missing runtime locale file path.");
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {}
  const lines = ["# CloudDive runtime locale overrides (auto-managed, 0600)"];
  for (const key of RUNTIME_LOCALE_ALLOWED_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(entries, key)) continue;
    const raw = entries[key];
    if (raw === undefined || raw === null) continue;
    const val = String(raw).trim();
    if (!val) continue;
    if (/[\x00-\x1f\x7f'"`;$|&<>\\]/.test(val)) {
      throw new Error(`Refusing to persist unsafe value for ${key}.`);
    }
    lines.push(`${key}=${val}`);
  }
  const body = `${lines.join("\n")}\n`;
  const temp = `${filePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, body, { flag: "wx", mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, filePath);
  } finally {
    rmSync(temp, { force: true });
  }
  return filePath;
}

function parseKeyListEnv(raw) {
  const set = new Set();
  for (const part of String(raw ?? "").split(",")) {
    const k = part.trim();
    if (k && /^[A-Z0-9_]+$/.test(k)) set.add(k);
  }
  return set;
}

const CHINA_TIMEZONES = new Set(["Asia/Shanghai", "Asia/Chongqing", "Asia/Harbin", "Asia/Urumqi", "PRC"]);
const SEARCH_PROVIDERS = {
  baidu: {
    name: "百度",
    keyword: "baidu.com",
    search: "https://www.baidu.com/s?wd={searchTerms}",
    suggest: "https://suggestion.baidu.com/su?wd={searchTerms}&action=opensearch",
  },
  bing: {
    name: "Bing",
    keyword: "bing.com",
    search: "https://www.bing.com/search?q={searchTerms}",
    suggest: "https://api.bing.com/osjson.aspx?query={searchTerms}",
  },
  google: {
    name: "Google",
    keyword: "google.com",
    search: "https://www.google.com/search?q={searchTerms}",
    suggest: "https://www.google.com/complete/search?client=chrome&q={searchTerms}",
  },
  duckduckgo: {
    name: "DuckDuckGo",
    keyword: "duckduckgo.com",
    search: "https://duckduckgo.com/?q={searchTerms}",
    suggest: "https://duckduckgo.com/ac/?q={searchTerms}&type=list",
  },
};

function resolveEffectiveLang(configured, useChinese) {
  const lang = configured.desktopLang ? configured : BARE_LANG_DEFAULTS[useChinese ? "zh" : "en"];
  return {
    effectiveDesktopLang: lang.desktopLang,
    effectiveChromeLang: lang.chromeLang,
    effectiveLanguage: lang.language,
  };
}

export function deriveDefaultLiveVoiceLang(effectiveDesktopLang, preferChinese) {
  const norm = String(effectiveDesktopLang || "").trim().toLowerCase().replace(/_/g, "-");
  if (norm.startsWith("zh-tw") || norm.startsWith("zh-hant") || norm.startsWith("zh-hk")) return "zh-TW";
  if (norm.startsWith("zh") || norm.startsWith("cmn")) return "cmn-CN";
  if (norm.startsWith("en")) return "en-US";
  if (norm.startsWith("ja")) return "ja-JP";
  if (norm.startsWith("ko")) return "ko-KR";
  if (norm.startsWith("fr")) return "fr-FR";
  if (norm.startsWith("de")) return "de-DE";
  if (norm.startsWith("es")) return "es-ES";
  const bcp = /^([a-z]{2,3})-([a-z]{2})(?:\.|$)/i.exec(norm);
  if (bcp) return `${bcp[1].toLowerCase()}-${bcp[2].toUpperCase()}`;
  return preferChinese ? "cmn-CN" : "en-US";
}

export function resolveDesktopEnv(env = process.env) {
  const src = env || {};
  const configFileKeys = parseKeyListEnv(src.CLOUDDIVE_CONFIG_FILE_KEYS);
  const runtimeOverrideKeys = parseKeyListEnv(src.CLOUDDIVE_RUNTIME_OVERRIDE_KEYS);
  const effectiveCpus = detectEffectiveCpuCount({ env: src });
  const effectiveMemMb = detectEffectiveMemMb({ env: src });
  const rawTier = String(src.CLOUDDIVE_MACHINE_TIER ?? src.DESK_MACHINE_TIER ?? "").trim().toLowerCase();
  const tierSpec = VALID_MACHINE_TIERS.includes(rawTier)
    ? MACHINE_TIER_SPECS[rawTier]
    : classifyMachineTier({ cpus: effectiveCpus, memMb: effectiveMemMb });
  const machineTier = tierSpec.tier;

  const ephemeral = parseEphemeralFlag(src.CLOUDDIVE_EPHEMERAL);
  const rawProfileVal = String(src.CLOUDDIVE_PROFILE ?? "").trim().toLowerCase();
  const profileExplicit = rawProfileVal === "standard" || rawProfileVal === "lite";
  const profileInfo =
    !rawProfileVal || rawProfileVal === "auto"
      ? {
          profile: rawProfileVal === "auto" ? tierSpec.profile : "standard",
          lowMem:
            (rawProfileVal === "auto" ? tierSpec.lowMem : false) ||
            parseTruthyFlag(src.CLOUDDIVE_LOW_MEM, false),
          warning: null,
        }
      : parseProfileSetting(src.CLOUDDIVE_PROFILE, src.CLOUDDIVE_LOW_MEM);
  const fpsInfo = parseFpsSetting(src.CLOUDDIVE_FPS ?? src.CLOUDDIVE_FPS_MODE);
  const qualityInfo = parseQualitySetting(src.CLOUDDIVE_QUALITY);
  const agentPolicyInfo = parseAgentPolicySetting(src.CLOUDDIVE_AGENT_POLICY);
  const humanPacingInfo = parseHumanPacingSetting(src.CLOUDDIVE_HUMAN_PACING, agentPolicyInfo.agentPolicy);
  const humanPacingRange = parseHumanPacingDelayRange(src);
  const chromeRendererLimitInfo = parseChromeRendererLimit(
    src.CLOUDDIVE_CHROME_RENDERER_LIMIT ?? src.DESK_CHROME_RENDERER_LIMIT,
    { lowMem: profileInfo.lowMem, machineTier },
  );
  const regionInfo = parseRegionSetting(src.CLOUDDIVE_REGION);
  const viewerLangInfo = parseViewerLangSetting(src.CLOUDDIVE_VIEWER_LANG);
  const desktopSleepInfo = parseDesktopSleepSetting(src.CLOUDDIVE_DESKTOP_SLEEP_MS);
  const maxBitrateInfo = parseMaxBitrateKbps(src.CLOUDDIVE_MAX_BITRATE_KBPS);
  const trustProxyInfo = parseTrustProxySetting(src.CLOUDDIVE_TRUST_PROXY);
  const embedOriginsInfo = parseEmbedAllowedOrigins(src.CLOUDDIVE_EMBED_ALLOWED_ORIGINS);
  const basePathInfo = parseBasePath(src.CLOUDDIVE_BASE_PATH);
  const autoOverlayInfo = parseAutoOverlaySetting(src.CLOUDDIVE_AUTO_OVERLAY);
  const hideDock = parseHideDockFlag(src.CLOUDDIVE_HIDE_DOCK);
  const displayBackendInfo = parseDisplayBackend(src.CLOUDDIVE_DISPLAY_BACKEND);
  const audioEnabled = parseAudioEnabledFlag(src.CLOUDDIVE_AUDIO);
  const privilegeSpec = resolvePrivilegeSpec(src);
  const rawCloudTz = String(src.CLOUDDIVE_TZ ?? "").trim();
  const cloudTzIsAuto = rawCloudTz.toLowerCase() === "auto";
  const rawHostTz = String(src.TZ ?? "").trim();
  const rawTz = cloudTzIsAuto ? rawHostTz : (rawCloudTz || rawHostTz);
  const tzInfo = validateTimezone(rawTz);
  const tzMode = !cloudTzIsAuto && rawCloudTz && tzInfo.valid && tzInfo.timezone ? "explicit" : "auto";
  const rawCloudLang = String(src.CLOUDDIVE_LANG ?? "").trim();
  const langInfo = parseLangConfig(rawCloudLang);
  const langMode =
    rawCloudLang && rawCloudLang.toLowerCase() !== "auto" && langInfo.valid && langInfo.desktopLang
      ? "explicit"
      : "auto";
  const proxyInfo = parseProxyConfig(src.CLOUDDIVE_PROXY);
  const noProxyInfo = parseNoProxySetting(src.CLOUDDIVE_NO_PROXY ?? src.NO_PROXY ?? src.no_proxy);
  const startUrlInfo = validateStartUrl(src.CLOUDDIVE_START_URL);
  const chromeExtraArgsInfo = parseChromeExtraArgs(src.CLOUDDIVE_CHROME_EXTRA_ARGS);
  const idleTimeoutMs = resolveIdleTimeoutMs(src);
  const sessionTtlInfo = parseSessionTtlMs(
    src.CLOUDDIVE_SESSION_TTL_MS ?? src.CLOUDDIVE_VIEWER_SESSION_TTL_MS,
    DEFAULT_SESSION_TTL_MS,
  );
  const ticketTtlInfo = parseTicketTtlMs(src.CLOUDDIVE_TICKET_TTL_MS, DEFAULT_TICKET_TTL_MS);
  const autoReturnInfo = parseAutoReturnSetting(src.CLOUDDIVE_AUTO_RETURN_MS, DEFAULT_AUTO_RETURN_MS);
  const hostInfo = parseHostSetting(src.CLOUDDIVE_HOST, DEFAULT_HOST);
  const portInfo = parsePortSetting(src.CLOUDDIVE_PORT, DEFAULT_PORT);
  const notifyWebhookInfo = parseNotifyWebhookUrl(src.CLOUDDIVE_NOTIFY_WEBHOOK);
  const notifyEventsInfo = parseNotifyEvents(src.CLOUDDIVE_NOTIFY_EVENTS);
  const notifySecretInfo = parseNotifySecret(src.CLOUDDIVE_NOTIFY_SECRET);
  const notifyTimeoutInfo = parseNotifyTimeoutMs(src.CLOUDDIVE_NOTIFY_TIMEOUT_MS);

  const warnings = [...privilegeSpec.warnings];
  for (const item of [
    profileInfo,
    fpsInfo,
    qualityInfo,
    agentPolicyInfo,
    humanPacingInfo,
    chromeRendererLimitInfo,
    regionInfo,
    viewerLangInfo,
    desktopSleepInfo,
    maxBitrateInfo,
    trustProxyInfo,
    embedOriginsInfo,
    basePathInfo,
    autoOverlayInfo,
    displayBackendInfo,
    tzInfo,
    langInfo,
    proxyInfo,
    noProxyInfo,
    startUrlInfo,
    chromeExtraArgsInfo,
    sessionTtlInfo,
    ticketTtlInfo,
    autoReturnInfo,
    hostInfo,
    portInfo,
    notifyWebhookInfo,
    notifyEventsInfo,
    notifySecretInfo,
    notifyTimeoutInfo,
  ]) {
    if (item.warning) warnings.push(item.warning);
  }

  const backendRaw = String(src.CLOUDDIVE_BACKEND ?? "").trim().toLowerCase();
  const isGithubBackend = backendRaw === "github";
  const isCnbBackend = backendRaw === "cnb";
  const isDockerBackend = backendRaw === "docker";
  const codespaces = !isDockerBackend && (isGithubBackend || src.CODESPACES === "true" || Boolean(src.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN));
  const cnb = !isDockerBackend && (isCnbBackend || Boolean(src.CNB_BUILD_ID || src.CNB_REPO_SLUG || src.CNB_WORKSPACE || src.CNB_VSCODE_PROXY_URI));

  let preferBaidu;
  let preferChinese;
  let effectiveTimezone;
  if (regionInfo.region === "cn") {
    preferBaidu = true;
    preferChinese = true;
    effectiveTimezone =
      tzMode === "explicit"
        ? tzInfo.timezone
        : (CHINA_TIMEZONES.has(tzInfo.timezone) ? tzInfo.timezone : "Asia/Shanghai");
  } else if (regionInfo.region === "global") {
    preferBaidu = false;
    preferChinese = false;
    effectiveTimezone = tzMode === "explicit" ? tzInfo.timezone : "UTC";
  } else {
    preferBaidu = !codespaces && (cnb || CHINA_TIMEZONES.has(tzInfo.timezone));
    preferChinese = !codespaces && (cnb || CHINA_TIMEZONES.has(tzInfo.timezone));
    effectiveTimezone =
      tzMode === "explicit"
        ? tzInfo.timezone
        : (codespaces
            ? (tzInfo.timezone && !CHINA_TIMEZONES.has(tzInfo.timezone) ? tzInfo.timezone : "UTC")
            : (tzInfo.timezone || (preferChinese ? "Asia/Shanghai" : "UTC")));
  }
  const effectiveRegion = preferChinese ? "cn" : "global";
  const effectiveLangs = resolveEffectiveLang(langInfo, preferChinese);
  const systemLocaleSupported = isSupportedSystemLocale(effectiveLangs.effectiveDesktopLang);
  const effectiveSystemLang = systemLocaleSupported ? effectiveLangs.effectiveDesktopLang : "C.UTF-8";
  const defaultLiveLang = deriveDefaultLiveVoiceLang(effectiveLangs.effectiveDesktopLang, preferChinese);
  const derivedViewerLang =
    viewerLangInfo.viewerLang !== "auto"
      ? viewerLangInfo.viewerLang
      : (langMode === "explicit" || regionInfo.region !== "auto"
          ? deriveViewerLangFromDesktopLang(effectiveLangs.effectiveDesktopLang)
          : "");
  let searchEngineMode = String(src.CLOUDDIVE_SEARCH_ENGINE ?? "").trim().toLowerCase() || "auto";
  if (searchEngineMode !== "auto" && !Object.hasOwn(SEARCH_PROVIDERS, searchEngineMode)) {
    warnings.push("Invalid CLOUDDIVE_SEARCH_ENGINE value, defaulting to auto.");
    searchEngineMode = "auto";
  }
  const translate = String(src.CLOUDDIVE_CHROME_TRANSLATE ?? "").trim().toLowerCase();
  const chromeTranslate = TRUTHY_VALUES.has(translate);
  if (translate && !chromeTranslate && !["0", "false", "no", "off"].includes(translate)) {
    warnings.push("Invalid CLOUDDIVE_CHROME_TRANSLATE value, defaulting to disabled.");
  }

  return {
    ephemeral,
    profile: profileInfo.profile,
    profileExplicit,
    lowMem: profileInfo.lowMem,
    machineTier,
    effectiveCpus,
    effectiveMemMb,
    fpsMode: fpsInfo.fpsMode,
    quality: qualityInfo.quality,
    agentPolicy: agentPolicyInfo.agentPolicy,
    humanPacing: humanPacingInfo.enabled,
    humanPacingMode: humanPacingInfo.mode,
    humanPacingMinMs: humanPacingRange.minMs,
    humanPacingMaxMs: humanPacingRange.maxMs,
    chromeRendererLimit: chromeRendererLimitInfo.chromeRendererLimit,
    chromeRendererLimitSource: chromeRendererLimitInfo.source,
    region: regionInfo.region,
    effectiveRegion,
    desktopSleepMs: desktopSleepInfo.desktopSleepMs,
    maxBitrateKbps: maxBitrateInfo.maxBitrateKbps,
    trustProxy: trustProxyInfo,
    embedAllowedOrigins: embedOriginsInfo.origins,
    basePath: basePathInfo.basePath,
    autoOverlay: autoOverlayInfo.enabled,
    hideDock,
    displayBackend: displayBackendInfo.backend,
    audioEnabled,
    idleTimeoutMs,
    sessionTtlMs: sessionTtlInfo.sessionTtlMs,
    ticketTtlMs: ticketTtlInfo.ticketTtlMs,
    autoReturnMs: autoReturnInfo.autoReturnMs,
    host: hostInfo.host,
    port: portInfo.port,
    dropPrivilegesRequested: privilegeSpec.requested,
    dropPrivileges: privilegeSpec.active,
    desktopUserTarget: privilegeSpec.targetUser,
    desktopUser: privilegeSpec.desktopUser,
    allowSudo: privilegeSpec.allowSudo,
    privilegeSpec,
    timezone: tzInfo.timezone,
    effectiveTimezone,
    tzMode,
    desktopLang: langInfo.desktopLang,
    chromeLang: langInfo.chromeLang,
    language: langInfo.language,
    langMode,
    ...effectiveLangs,
    effectiveSystemLang,
    systemLocaleSupported,
    viewerLang: viewerLangInfo.viewerLang,
    derivedViewerLang,
    supportedLocales: SUPPORTED_SYSTEM_LOCALES,
    defaultLiveLang,
    searchEngineMode,
    searchEngine: searchEngineMode === "auto" ? (preferBaidu ? "baidu" : "google") : searchEngineMode,
    chromeTranslate,
    proxy: proxyInfo.proxy,
    proxyConfigured: proxyInfo.proxyConfigured,
    proxyRedacted: proxyInfo.proxyRedacted,
    noProxy: noProxyInfo.noProxy,
    chromeHostResolverRules: buildChromeHostResolverRules(proxyInfo.proxy),
    startUrl: startUrlInfo.startUrl,
    startUrlConfigured: startUrlInfo.startUrlConfigured,
    startUrlRedacted: startUrlInfo.startUrlRedacted,
    chromeExtraArgs: chromeExtraArgsInfo.args,
    notifyWebhookConfigured: notifyWebhookInfo.configured,
    notifyWebhookRedacted: notifyWebhookInfo.redacted,
    notifyEvents: notifyEventsInfo.events,
    notifySecretConfigured: notifySecretInfo.configured,
    notifyTimeoutMs: notifyTimeoutInfo.timeoutMs,
    configFileKeys: [...configFileKeys],
    runtimeOverrideKeys: [...runtimeOverrideKeys],
    warnings,
  };
}

export function buildEffectiveConfig(
  resolved,
  {
    env = process.env,
    runtimeOverrides = null,
    configFileKeys = null,
    resolution = null,
    resolutionSource = null,
    fpsMode = undefined,
    fpsSource = null,
    autoReturnMs = undefined,
    autoReturnSource = null,
    autoOverlay = undefined,
    autoOverlaySource = null,
    host = undefined,
    port = undefined,
  } = {},
) {
  const src = env || {};
  const rtSet = new Set(resolved?.runtimeOverrideKeys || []);
  if (runtimeOverrides instanceof Set) {
    for (const k of runtimeOverrides) rtSet.add(String(k));
  } else if (runtimeOverrides && typeof runtimeOverrides === "object") {
    for (const [k, v] of Object.entries(runtimeOverrides)) {
      if (v !== undefined && v !== null && String(v).trim() !== "") rtSet.add(k);
    }
  }
  const cfgSet = new Set(resolved?.configFileKeys || []);
  if (configFileKeys instanceof Set || Array.isArray(configFileKeys)) {
    for (const k of configFileKeys) cfgSet.add(String(k));
  }

  const hasNonEmpty = (key) => {
    const v = src[key];
    return v !== undefined && v !== null && String(v).trim() !== "";
  };
  const hasNonAuto = (key) => {
    if (!hasNonEmpty(key)) return false;
    return String(src[key]).trim().toLowerCase() !== "auto";
  };

  const sourceFor = (keys, { allowAuto = false, regionFallback = false, tierFallback = false } = {}) => {
    const list = Array.isArray(keys) ? keys : [keys];
    for (const k of list) {
      if (rtSet.has(k)) return "runtime";
    }
    for (const k of list) {
      if (allowAuto ? hasNonEmpty(k) : hasNonAuto(k)) {
        return cfgSet.has(k) ? "config_file" : "env";
      }
    }
    if (regionFallback && resolved.region && resolved.region !== "auto") return "region";
    if (tierFallback) return "tier";
    return "default";
  };

  const tierSpec = MACHINE_TIER_SPECS[resolved.machineTier] || MACHINE_TIER_SPECS.standard;
  const effResolution = resolution || tierSpec.resolution;
  const effResSource = resolutionSource || sourceFor(["CLOUDDIVE_RESOLUTION"], { tierFallback: true });
  const effFps = fpsMode !== undefined ? fpsMode : (resolved.fpsMode ?? "auto");
  const effFpsSource =
    fpsSource ||
    sourceFor(["CLOUDDIVE_FPS", "CLOUDDIVE_FPS_MODE"], { tierFallback: effFps === "auto" });
  const effAutoReturn = autoReturnMs !== undefined ? autoReturnMs : resolved.autoReturnMs;
  const effAutoReturnSource = autoReturnSource || sourceFor(["CLOUDDIVE_AUTO_RETURN_MS"]);
  const effAutoOverlay = autoOverlay !== undefined ? Boolean(autoOverlay) : Boolean(resolved.autoOverlay);
  const effAutoOverlaySource = autoOverlaySource || sourceFor(["CLOUDDIVE_AUTO_OVERLAY"], { allowAuto: true });

  return {
    lang: {
      value: resolved.effectiveDesktopLang,
      source: sourceFor(["CLOUDDIVE_LANG"], { regionFallback: true }),
    },
    systemLang: {
      value: resolved.effectiveSystemLang,
      source: sourceFor(["CLOUDDIVE_LANG"], { regionFallback: true }),
    },
    chromeLang: {
      value: resolved.effectiveChromeLang,
      source: sourceFor(["CLOUDDIVE_LANG"], { regionFallback: true }),
    },
    tz: {
      value: resolved.effectiveTimezone,
      source: sourceFor(["CLOUDDIVE_TZ", "TZ"], { regionFallback: true }),
    },
    viewerLang: {
      value: resolved.viewerLang || "auto",
      source: sourceFor(["CLOUDDIVE_VIEWER_LANG"]),
    },
    liveVoiceLang: {
      value: resolved.defaultLiveLang,
      source: sourceFor(["CLOUDDIVE_LIVE_LANG", "CLOUDDIVE_LANG"], { regionFallback: true }),
    },
    region: {
      value: resolved.effectiveRegion,
      source: sourceFor(["CLOUDDIVE_REGION"]),
    },
    searchEngine: {
      value: resolved.searchEngine,
      source: sourceFor(["CLOUDDIVE_SEARCH_ENGINE"], { regionFallback: true }),
    },
    chromeTranslate: {
      value: Boolean(resolved.chromeTranslate),
      source: sourceFor(["CLOUDDIVE_CHROME_TRANSLATE"], { allowAuto: true }),
    },
    proxy: {
      value: resolved.proxyRedacted || null,
      source: sourceFor(["CLOUDDIVE_PROXY"], { allowAuto: true }),
    },
    noProxy: {
      value: resolved.noProxy || "",
      source: sourceFor(["CLOUDDIVE_NO_PROXY", "NO_PROXY"], { allowAuto: true }),
    },
    startUrl: {
      value: resolved.startUrlRedacted || null,
      source: sourceFor(["CLOUDDIVE_START_URL"], { allowAuto: true }),
    },
    chromeExtraArgs: {
      value: [...(resolved.chromeExtraArgs || [])],
      source: sourceFor(["CLOUDDIVE_CHROME_EXTRA_ARGS"], { allowAuto: true }),
    },
    profile: {
      value: resolved.profile || "standard",
      source: sourceFor(["CLOUDDIVE_PROFILE", "CLOUDDIVE_LOW_MEM"], { tierFallback: true }),
    },
    machineTier: {
      value: resolved.machineTier || "standard",
      source: sourceFor(["CLOUDDIVE_MACHINE_TIER"], { tierFallback: true }),
    },
    resolution: {
      value: effResolution,
      source: effResSource,
    },
    fps: {
      value: effFps,
      source: effFpsSource,
    },
    quality: {
      value: resolved.quality || "hd",
      source: sourceFor(["CLOUDDIVE_QUALITY"]),
    },
    maxBitrateKbps: {
      value: Number(resolved.maxBitrateKbps) || 0,
      source: sourceFor(["CLOUDDIVE_MAX_BITRATE_KBPS"]),
    },
    audio: {
      value: Boolean(resolved.audioEnabled),
      source: sourceFor(["CLOUDDIVE_AUDIO"], { allowAuto: true }),
    },
    chromeRendererLimit: {
      value: Number(resolved.chromeRendererLimit) || 0,
      source: sourceFor(["CLOUDDIVE_CHROME_RENDERER_LIMIT"], { tierFallback: true }),
    },
    displayBackend: {
      value: resolved.displayBackend || "auto",
      source: sourceFor(["CLOUDDIVE_DISPLAY_BACKEND"]),
    },
    autoReturnMs: {
      value: Number(effAutoReturn) || 0,
      source: effAutoReturnSource,
    },
    sessionTtlMs: {
      value: Number(resolved.sessionTtlMs) || DEFAULT_SESSION_TTL_MS,
      source: sourceFor(["CLOUDDIVE_SESSION_TTL_MS", "CLOUDDIVE_VIEWER_SESSION_TTL_MS"], { allowAuto: true }),
    },
    ticketTtlMs: {
      value: Number(resolved.ticketTtlMs) || DEFAULT_TICKET_TTL_MS,
      source: sourceFor(["CLOUDDIVE_TICKET_TTL_MS"], { allowAuto: true }),
    },
    idleTimeoutMs: {
      value: Number(resolved.idleTimeoutMs) || 0,
      source: sourceFor(["CLOUDDIVE_IDLE_TIMEOUT_MS", "CLOUDDIVE_IDLE_SHUTDOWN", "CLOUDDIVE_KEEP_ALIVE"]),
    },
    desktopSleepMs: {
      value: Number(resolved.desktopSleepMs) || 0,
      source: sourceFor(["CLOUDDIVE_DESKTOP_SLEEP_MS"], { allowAuto: true }),
    },
    host: {
      value: host || resolved.host || DEFAULT_HOST,
      source: sourceFor(["CLOUDDIVE_HOST"], { allowAuto: true }),
    },
    port: {
      value: Number(port ?? resolved.port ?? DEFAULT_PORT),
      source: sourceFor(["CLOUDDIVE_PORT"], { allowAuto: true }),
    },
    trustProxy: {
      value: resolved.trustProxy?.mode || "off",
      source: sourceFor(["CLOUDDIVE_TRUST_PROXY"], { allowAuto: true }),
    },
    basePath: {
      value: resolved.basePath || "",
      source: sourceFor(["CLOUDDIVE_BASE_PATH"], { allowAuto: true }),
    },
    embedAllowedOrigins: {
      value: [...(resolved.embedAllowedOrigins || [])],
      source: sourceFor(["CLOUDDIVE_EMBED_ALLOWED_ORIGINS"], { allowAuto: true }),
    },
    agentPolicy: {
      value: resolved.agentPolicy || "standard",
      source: sourceFor(["CLOUDDIVE_AGENT_POLICY"]),
    },
    humanPacing: {
      value: Boolean(resolved.humanPacing),
      source: sourceFor(["CLOUDDIVE_HUMAN_PACING"]),
    },
    humanPacingMinMs: {
      value: Number(resolved.humanPacingMinMs) ?? DEFAULT_HUMAN_PACING_MIN_MS,
      source: sourceFor(["CLOUDDIVE_HUMAN_PACING_MIN_MS"], { allowAuto: true }),
    },
    humanPacingMaxMs: {
      value: Number(resolved.humanPacingMaxMs) ?? DEFAULT_HUMAN_PACING_MAX_MS,
      source: sourceFor(["CLOUDDIVE_HUMAN_PACING_MAX_MS"], { allowAuto: true }),
    },
    autoOverlay: {
      value: effAutoOverlay,
      source: effAutoOverlaySource,
    },
    hideDock: {
      value: Boolean(resolved.hideDock),
      source: sourceFor(["CLOUDDIVE_HIDE_DOCK"], { allowAuto: true }),
    },
    notifyWebhook: {
      value: resolved.notifyWebhookRedacted || null,
      source: sourceFor(["CLOUDDIVE_NOTIFY_WEBHOOK"], { allowAuto: true }),
    },
    notifyEvents: {
      value: [...(resolved.notifyEvents || DEFAULT_NOTIFY_EVENTS)],
      source: sourceFor(["CLOUDDIVE_NOTIFY_EVENTS"], { allowAuto: true }),
    },
    notifySecret: {
      value: resolved.notifySecretConfigured ? "[REDACTED]" : null,
      configured: Boolean(resolved.notifySecretConfigured),
      source: sourceFor(["CLOUDDIVE_NOTIFY_SECRET"], { allowAuto: true }),
    },
    notifyTimeoutMs: {
      value: Number(resolved.notifyTimeoutMs) || DEFAULT_NOTIFY_TIMEOUT_MS,
      source: sourceFor(["CLOUDDIVE_NOTIFY_TIMEOUT_MS"], { allowAuto: true }),
    },
  };
}

export function toPublicDesktopEnvMeta(resolved, fallbackLang = "C.UTF-8") {
  return {
    ephemeral: Boolean(resolved.ephemeral),
    profile: resolved.profile || "standard",
    lowMem: Boolean(resolved.lowMem),
    machineTier: resolved.machineTier || "standard",
    effectiveMemMb: Number(resolved.effectiveMemMb) || 0,
    chromeRendererLimit: Number(resolved.chromeRendererLimit) || 0,
    fpsMode: resolved.fpsMode ?? "auto",
    quality: resolved.quality || "hd",
    agentPolicy: resolved.agentPolicy || "standard",
    humanPacing: Boolean(resolved.humanPacing),
    humanPacingMode: resolved.humanPacingMode || "auto",
    region: resolved.region || "auto",
    effectiveRegion: resolved.effectiveRegion || "global",
    maxBitrateKbps: Number(resolved.maxBitrateKbps) || 0,
    basePath: resolved.basePath || "",
    autoOverlay: Boolean(resolved.autoOverlay),
    hideDock: Boolean(resolved.hideDock),
    dropPrivileges: Boolean(resolved.dropPrivileges),
    desktopUser: String(resolved.desktopUser || "root"),
    audioEnabled: Boolean(resolved.audioEnabled),
    timezone: resolved.timezone || "",
    effectiveTimezone: resolved.effectiveTimezone || resolved.timezone || "UTC",
    tzMode: resolved.tzMode || "auto",
    lang: resolved.effectiveDesktopLang || resolved.desktopLang || fallbackLang || "C.UTF-8",
    effectiveLang: resolved.effectiveDesktopLang || resolved.desktopLang || fallbackLang || "C.UTF-8",
    effectiveSystemLang: resolved.effectiveSystemLang || "C.UTF-8",
    systemLocaleSupported: resolved.systemLocaleSupported !== false,
    langMode: resolved.langMode || "auto",
    chromeLang: resolved.effectiveChromeLang || resolved.chromeLang || "",
    effectiveChromeLang: resolved.effectiveChromeLang || resolved.chromeLang || "",
    viewerLang: resolved.viewerLang || "auto",
    derivedViewerLang: resolved.derivedViewerLang || "",
    defaultLiveLang: resolved.defaultLiveLang || "en-US",
    supportedLocales: [...SUPPORTED_SYSTEM_LOCALES],
    searchEngine: resolved.searchEngine,
    searchEngineMode: resolved.searchEngineMode || "auto",
    chromeTranslate: Boolean(resolved.chromeTranslate),
    proxyConfigured: Boolean(resolved.proxyConfigured),
    proxyRedacted: resolved.proxyRedacted || null,
    noProxy: resolved.noProxy || "",
    startUrlConfigured: Boolean(resolved.startUrlConfigured),
    startUrlRedacted: resolved.startUrlRedacted || null,
    chromeExtraArgs: [...(resolved.chromeExtraArgs || [])],
    sessionTtlMs: Number(resolved.sessionTtlMs) || DEFAULT_SESSION_TTL_MS,
    ticketTtlMs: Number(resolved.ticketTtlMs) || DEFAULT_TICKET_TTL_MS,
    humanPacingMinMs: Number(resolved.humanPacingMinMs) ?? DEFAULT_HUMAN_PACING_MIN_MS,
    humanPacingMaxMs: Number(resolved.humanPacingMaxMs) ?? DEFAULT_HUMAN_PACING_MAX_MS,
    notifyWebhookConfigured: Boolean(resolved.notifyWebhookConfigured),
    notifyWebhookRedacted: resolved.notifyWebhookRedacted || null,
    notifyEvents: [...(resolved.notifyEvents || DEFAULT_NOTIFY_EVENTS)],
    notifySecretConfigured: Boolean(resolved.notifySecretConfigured),
    notifyTimeoutMs: Number(resolved.notifyTimeoutMs) || DEFAULT_NOTIFY_TIMEOUT_MS,
  };
}

export function buildChromeManagedPolicy(resolved, { workspaceDir = "/workspace" } = {}) {
  const provider = SEARCH_PROVIDERS[resolved.searchEngine];
  return {
    DefaultSearchProviderEnabled: true,
    DefaultSearchProviderName: provider.name,
    DefaultSearchProviderKeyword: provider.keyword,
    DefaultSearchProviderSearchURL: provider.search,
    DefaultSearchProviderSuggestURL: provider.suggest,
    DefaultSearchProviderEncodings: ["UTF-8"],
    SearchSuggestEnabled: true,
    TranslateEnabled: Boolean(resolved.chromeTranslate),
    SpellcheckEnabled: false,
    BrowserSignin: 0,
    SyncDisabled: true,
    PasswordManagerEnabled: false,
    AutofillAddressEnabled: false,
    AutofillCreditCardEnabled: false,
    PaymentMethodQueryEnabled: false,
    PromotionalTabsEnabled: false,
    WelcomePageOnOSUpgradeEnabled: false,
    DefaultBrowserSettingEnabled: false,
    ShowFullUrlsInAddressBar: true,
    PrivacySandboxPromptEnabled: false,
    PrivacySandboxSiteEnabledAdsEnabled: false,
    PrivacySandboxAdMeasurementEnabled: false,
    PrivacySandboxAdTopicsEnabled: false,
    DefaultNotificationsSetting: 2,
    DefaultGeolocationSetting: 2,
    ShoppingListEnabled: false,
    SideSearchEnabled: false,
    MetricsReportingEnabled: false,
    FeedbackSurveysEnabled: false,
    UserFeedbackAllowed: false,
    UrlKeyedAnonymizedDataCollectionEnabled: false,
    SafeBrowsingExtendedReportingEnabled: false,
    ComponentUpdatesEnabled: false,
    BackgroundModeEnabled: false,
    NetworkPredictionOptions: 2,
    DownloadDirectory: resolve(workspaceDir, "downloads"),
    PromptForDownload: false,
  };
}

export function writeChromeManagedPolicyFile(filePath, policy) {
  const content = `${JSON.stringify(policy, null, 2)}\n`;
  if (existsSync(filePath) && readFileSync(filePath, "utf8") === content) return false;
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o755 });
  // Chrome can reload policies while running. Publish only complete JSON files.
  const temp = `${filePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, content, { flag: "wx" });
    chmodSync(temp, 0o644);
    renameSync(temp, filePath);
  } finally {
    rmSync(temp, { force: true });
  }
  return true;
}

export function updateTint2AutohideContent(content, hideDock) {
  const raw = String(content ?? "");
  const targetVal = hideDock ? "1" : "0";
  const lineRe = /^([ \t]*autohide[ \t]*=).*$/gm;
  let next;
  if (lineRe.test(raw)) {
    next = raw.replace(lineRe, `$1 ${targetVal}`);
  } else {
    const prefix = raw.length > 0 && !raw.endsWith("\n") ? `${raw}\n` : raw;
    next = `${prefix}autohide = ${targetVal}\n`;
  }
  return { content: next, changed: next !== raw };
}

export function applyTint2AutohideFile(filePath, hideDock) {
  if (!filePath || !existsSync(filePath)) return false;
  const original = readFileSync(filePath, "utf8");
  const { content, changed } = updateTint2AutohideContent(original, hideDock);
  if (changed) {
    writeFileSync(filePath, content, "utf8");
  }
  return changed;
}

function runCli(argv) {
  const resolved = resolveDesktopEnv(process.env);
  for (const w of resolved.warnings) {
    console.error(`[clouddive] warning: ${w}`);
  }

  const cmd = argv[0] || "--json";
  if (cmd === "--json") {
    const pub = toPublicDesktopEnvMeta(resolved, process.env.LANG || "C.UTF-8");
    process.stdout.write(`${JSON.stringify(pub)}\n`);
    return;
  }
  if (cmd === "--is-ephemeral") {
    process.stdout.write(`${resolved.ephemeral ? "1" : "0"}\n`);
    return;
  }
  if (cmd === "--session-env") {
    // Emit NUL-delimited key/value pairs so bash can read safely without eval or shell injection.
    const pairs = [
      ["DESK_EPHEMERAL", resolved.ephemeral ? "1" : "0"],
      ["DESK_PROFILE", resolved.profile || "standard"],
      ["DESK_LOW_MEM", resolved.lowMem ? "1" : "0"],
      ["DESK_MACHINE_TIER", resolved.machineTier || "standard"],
      ["DESK_EFFECTIVE_MEM_MB", String(resolved.effectiveMemMb || 0)],
      ["DESK_CHROME_RENDERER_LIMIT", String(resolved.chromeRendererLimit || 0)],
      ["DESK_FPS", String(resolved.fpsMode ?? "auto")],
      ["DESK_QUALITY", resolved.quality || "hd"],
      ["DESK_AGENT_POLICY", resolved.agentPolicy || "standard"],
      ["DESK_HUMAN_PACING", resolved.humanPacing ? "1" : "0"],
      ["DESK_HUMAN_PACING_MODE", resolved.humanPacingMode || "auto"],
      ["DESK_REGION", resolved.region || "auto"],
      ["DESK_EFFECTIVE_REGION", resolved.effectiveRegion || "global"],
      ["DESK_SLEEP_MS", String(resolved.desktopSleepMs || 0)],
      ["DESK_MAX_BITRATE_KBPS", String(resolved.maxBitrateKbps || 0)],
      ["DESK_BASE_PATH", resolved.basePath || ""],
      ["DESK_HIDE_DOCK", resolved.hideDock ? "1" : "0"],
      ["DESK_DISPLAY_BACKEND", resolved.displayBackend],
      ["DESK_AUDIO_ENABLED", resolved.audioEnabled ? "1" : "0"],
      ["DESK_DROP_PRIVILEGES", resolved.dropPrivilegesRequested ? "1" : "0"],
      ["DESK_USER", resolved.desktopUserTarget || DEFAULT_DESKTOP_USER],
      ["DESK_ALLOW_SUDO", resolved.allowSudo ? "1" : "0"],
      ["DESK_TZ", resolved.timezone],
      ["DESK_EFFECTIVE_TZ", resolved.effectiveTimezone || resolved.timezone || ""],
      ["DESK_TZ_MODE", resolved.tzMode || "auto"],
      ["DESK_LANG", resolved.desktopLang],
      ["DESK_LANG_MODE", resolved.langMode || "auto"],
      ["DESK_CHROME_LANG", resolved.chromeLang],
      ["DESK_LANGUAGE", resolved.language],
      ["DESK_EFFECTIVE_LANG", resolved.effectiveDesktopLang],
      ["DESK_EFFECTIVE_SYSTEM_LANG", resolved.effectiveSystemLang || "C.UTF-8"],
      ["DESK_SYSTEM_LOCALE_SUPPORTED", resolved.systemLocaleSupported ? "1" : "0"],
      ["DESK_EFFECTIVE_CHROME_LANG", resolved.effectiveChromeLang],
      ["DESK_EFFECTIVE_LANGUAGE", resolved.effectiveLanguage],
      ["DESK_VIEWER_LANG", resolved.viewerLang || "auto"],
      ["DESK_SEARCH_ENGINE", resolved.searchEngine],
      ["DESK_CHROME_TRANSLATE", resolved.chromeTranslate ? "1" : "0"],
      ["DESK_PROXY", resolved.proxy],
      ["DESK_PROXY_REDACTED", resolved.proxyRedacted || ""],
      ["DESK_NO_PROXY", resolved.noProxy || ""],
      ["DESK_CHROME_HOST_RESOLVER_RULES", resolved.chromeHostResolverRules || ""],
      ["DESK_START_URL", resolved.startUrl],
      ["DESK_START_URL_REDACTED", resolved.startUrlRedacted || ""],
    ];
    for (const [k, v] of pairs) {
      process.stdout.write(`${k}\0${v}\0`);
    }
    return;
  }
  if (cmd === "--chrome-extra-args") {
    for (const arg of resolved.chromeExtraArgs || []) {
      process.stdout.write(`${arg}\0`);
    }
    return;
  }
  if (cmd === "--write-chrome-policy") {
    const [, filePath, flag, workspaceDir] = argv;
    if (!filePath || filePath.startsWith("--") ||
        !(argv.length === 2 || (argv.length === 4 && flag === "--workspace" && workspaceDir))) {
      console.error("Usage: desktop-env.mjs --write-chrome-policy <path> [--workspace <dir>]");
      process.exitCode = 2;
      return;
    }
    try {
      const policy = buildChromeManagedPolicy(resolved, { workspaceDir });
      const changed = writeChromeManagedPolicyFile(filePath, policy);
      process.stdout.write(changed ? "updated\n" : "unchanged\n");
    } catch (err) {
      console.error(`[clouddive] warning: cannot write Chrome managed policy (${err.code || "unknown error"}).`);
      process.exitCode = 1;
    }
    return;
  }
  if (cmd === "--apply-tint2") {
    const filePath = argv[1];
    if (!filePath) {
      console.error("Usage: desktop-env.mjs --apply-tint2 <path-to-tint2rc>");
      process.exit(2);
    }
    const changed = applyTint2AutohideFile(filePath, resolved.hideDock);
    process.stdout.write(`${changed ? "updated" : "unchanged"}\n`);
    return;
  }

  console.error("Usage: desktop-env.mjs [--json | --is-ephemeral | --session-env | --write-chrome-policy <path> [--workspace <dir>] | --apply-tint2 <path>]");
  process.exit(2);
}

function isDirectCliRun() {
  if (!process.argv[1]) return false;
  const selfPath = fileURLToPath(import.meta.url);
  if (selfPath === resolve(process.argv[1])) return true;
  try {
    return realpathSync(selfPath) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isDirectCliRun()) {
  runCli(process.argv.slice(2));
}
