#!/usr/bin/env node
// Shared desktop environment configuration, validation, redaction, and tint2rc helpers.
// Zero external dependencies; usable both as an ESM library (server.mjs) and as a CLI
// helper invoked by boot.sh / desktop-session.sh / endstage-save.sh.

import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TRUTHY_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSY_VALUES = new Set(["0", "false", "no", "off", "none"]);
const AUTO_OVERLAY_ON_VALUES = new Set(["1", "true", "yes", "on", "all"]);
const AUTO_OVERLAY_OFF_VALUES = new Set(["0", "false", "no", "off", "none", "quiet"]);

const TZ_FORMAT_RE =
  /^(?:UTC|GMT|Etc\/UTC|Etc\/GMT(?:[+-](?:1[0-4]|[0-9]))?|[A-Za-z][A-Za-z0-9_+-]{0,23}(?:\/[A-Za-z0-9_+-]{1,32}){1,2})$/;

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
const FORBIDDEN_PROXY_CHARS_RE = /[\x00-\x1f\x7f\s'"`;$`\\]/;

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

export function validateTimezone(raw) {
  const val = String(raw ?? "").trim();
  if (!val) {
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
  if (!val) {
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

export function resolveDesktopEnv(env = process.env) {
  const src = env || {};
  const ephemeral = parseEphemeralFlag(src.CLOUDDIVE_EPHEMERAL);
  const autoOverlayInfo = parseAutoOverlaySetting(src.CLOUDDIVE_AUTO_OVERLAY);
  const hideDock = parseHideDockFlag(src.CLOUDDIVE_HIDE_DOCK);
  const displayBackendInfo = parseDisplayBackend(src.CLOUDDIVE_DISPLAY_BACKEND);
  const rawTz = String(src.CLOUDDIVE_TZ ?? "").trim() || String(src.TZ ?? "").trim();
  const tzInfo = validateTimezone(rawTz);
  const langInfo = parseLangConfig(src.CLOUDDIVE_LANG);
  const proxyInfo = parseProxyConfig(src.CLOUDDIVE_PROXY);

  const warnings = [];
  for (const item of [autoOverlayInfo, displayBackendInfo, tzInfo, langInfo, proxyInfo]) {
    if (item.warning) warnings.push(item.warning);
  }

  return {
    ephemeral,
    autoOverlay: autoOverlayInfo.enabled,
    hideDock,
    displayBackend: displayBackendInfo.backend,
    timezone: tzInfo.timezone,
    desktopLang: langInfo.desktopLang,
    chromeLang: langInfo.chromeLang,
    language: langInfo.language,
    proxy: proxyInfo.proxy,
    proxyConfigured: proxyInfo.proxyConfigured,
    proxyRedacted: proxyInfo.proxyRedacted,
    warnings,
  };
}

export function toPublicDesktopEnvMeta(resolved, fallbackLang = "C.UTF-8") {
  return {
    ephemeral: Boolean(resolved.ephemeral),
    autoOverlay: Boolean(resolved.autoOverlay),
    hideDock: Boolean(resolved.hideDock),
    timezone: resolved.timezone || "",
    lang: resolved.desktopLang || fallbackLang || "C.UTF-8",
    chromeLang: resolved.chromeLang || "",
    proxyConfigured: Boolean(resolved.proxyConfigured),
    proxyRedacted: resolved.proxyRedacted || null,
  };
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
      ["DESK_HIDE_DOCK", resolved.hideDock ? "1" : "0"],
      ["DESK_DISPLAY_BACKEND", resolved.displayBackend],
      ["DESK_TZ", resolved.timezone],
      ["DESK_LANG", resolved.desktopLang],
      ["DESK_CHROME_LANG", resolved.chromeLang],
      ["DESK_LANGUAGE", resolved.language],
      ["DESK_PROXY", resolved.proxy],
      ["DESK_PROXY_REDACTED", resolved.proxyRedacted || ""],
    ];
    for (const [k, v] of pairs) {
      process.stdout.write(`${k}\0${v}\0`);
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

  console.error("Usage: desktop-env.mjs [--json | --is-ephemeral | --session-env | --apply-tint2 <path>]");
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
