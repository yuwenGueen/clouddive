#!/usr/bin/env node
// Lightweight, non-blocking, zero-dependency generic Webhook notification module for CloudDive.
// Uses native Node.js fetch + node:crypto HMAC-SHA256 signing with strict URL/secret redaction
// and bounded concurrency so webhook delivery never blocks gateway requests or SSE streams.

import { createHmac } from "node:crypto";
import { hostname as osHostname } from "node:os";
import {
  DEFAULT_NOTIFY_EVENTS,
  DEFAULT_NOTIFY_TIMEOUT_MS,
  MAX_NOTIFY_SECRET_LENGTH,
  MAX_NOTIFY_TIMEOUT_MS,
  MAX_NOTIFY_WEBHOOK_URL_LENGTH,
  MIN_NOTIFY_TIMEOUT_MS,
  parseNotifyEvents,
  parseNotifySecret,
  parseNotifyTimeoutMs,
  parseNotifyWebhookUrl,
  redactNotifyWebhookUrl,
  VALID_NOTIFY_EVENTS,
} from "./desktop-env.mjs";

export {
  DEFAULT_NOTIFY_EVENTS,
  DEFAULT_NOTIFY_TIMEOUT_MS,
  MAX_NOTIFY_SECRET_LENGTH,
  MAX_NOTIFY_TIMEOUT_MS,
  MAX_NOTIFY_WEBHOOK_URL_LENGTH,
  MIN_NOTIFY_TIMEOUT_MS,
  parseNotifyEvents,
  parseNotifySecret,
  parseNotifyTimeoutMs,
  parseNotifyWebhookUrl,
  redactNotifyWebhookUrl,
  VALID_NOTIFY_EVENTS,
};

export const DEFAULT_MAX_NOTIFY_INFLIGHT = 8;

const VALID_NOTIFY_EVENT_SET = new Set(VALID_NOTIFY_EVENTS);
const ALLOWED_WEBHOOK_SCHEMES = new Set(["http:", "https:"]);
const SENSITIVE_KEY_RE = /token|ticket|secret|cookie|password|authorization|api_?key|credential/i;
const SENSITIVE_TEXT_PATTERNS = [
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /([?&](?:ticket|token|api_?key|key|secret|sig|signature|access_token|auth)=)[^&\s"'<>]+/gi,
  /(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi,
];

export function computeWebhookSignature(secret, timestampSec, rawBody) {
  const digest = createHmac("sha256", String(secret))
    .update(`${String(timestampSec)}.${String(rawBody)}`)
    .digest("hex");
  return `sha256=${digest}`;
}

function scrubSecrets(text, secretValues = []) {
  let out = String(text ?? "");
  if (!out) return "";
  for (const s of secretValues) {
    if (typeof s === "string" && s.length >= 4 && out.includes(s)) {
      out = out.split(s).join("[REDACTED]");
    }
  }
  out = out.replace(SENSITIVE_TEXT_PATTERNS[0], "$1[REDACTED]");
  out = out.replace(SENSITIVE_TEXT_PATTERNS[1], "$1[REDACTED]");
  out = out.replace(SENSITIVE_TEXT_PATTERNS[2], "$1***:***@");
  return out.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
}

function sanitizeSummaryText(raw, secretValues = [], maxLen = 240) {
  const cleaned = scrubSecrets(raw, secretValues);
  if (!cleaned) return "";
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function sanitizeSummaryUrl(raw) {
  const val = String(raw ?? "").trim();
  if (!val) return "";
  try {
    const u = new URL(val);
    if (!ALLOWED_WEBHOOK_SCHEMES.has(u.protocol) || !u.hostname) return "";
    const pathname = u.pathname && u.pathname !== "/" ? u.pathname : "";
    return `${u.origin}${pathname}`.slice(0, 256);
  } catch {
    return "";
  }
}

export function sanitizeWebhookData(eventName, rawData = {}, secretValues = []) {
  const src = rawData && typeof rawData === "object" ? rawData : {};
  const cleanStr = (val, maxLen = 240) => {
    const s = sanitizeSummaryText(val, secretValues, maxLen);
    return s || undefined;
  };
  const cleanNonNegInt = (val) => {
    const n = Number(val);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
  };
  const cleanBool = (val) => (typeof val === "boolean" ? val : undefined);

  const pick = (obj) => {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined || v === null || v === "") continue;
      if (SENSITIVE_KEY_RE.test(k)) continue;
      out[k] = v;
    }
    return out;
  };

  switch (eventName) {
    case "handoff":
      return pick({
        reason: cleanStr(src.reason, 80) || "handoff",
        message: cleanStr(src.message, 240),
        url: sanitizeSummaryUrl(src.url) || undefined,
        toolName: cleanStr(src.toolName, 64),
        action: cleanStr(src.action, 64),
        control: src.control === "user" || src.control === "agent" ? src.control : undefined,
        revision: cleanNonNegInt(src.revision),
        externalHandoffWaiting: cleanBool(src.externalHandoffWaiting),
      });
    case "done":
      return pick({
        durationMs: cleanNonNegInt(src.durationMs),
        stepsCount: cleanNonNegInt(src.stepsCount),
        iterations: cleanNonNegInt(src.iterations),
        reason: cleanStr(src.reason, 64) || "stop",
        aborted: cleanBool(src.aborted) ?? false,
        abortReason: cleanStr(src.abortReason, 48),
        handoff: cleanBool(src.handoff),
        awaitingReturn: cleanBool(src.awaitingReturn),
      });
    case "error":
      return pick({
        durationMs: cleanNonNegInt(src.durationMs),
        reason: cleanStr(src.reason, 64) || "error",
        error: cleanStr(src.error ?? src.message, 240) || "Execution failed.",
      });
    case "control":
      return pick({
        control: src.control === "user" || src.control === "agent" ? src.control : undefined,
        previousOwner: src.previousOwner === "user" || src.previousOwner === "agent" ? src.previousOwner : undefined,
        revision: cleanNonNegInt(src.revision),
        reason: cleanStr(src.reason, 64),
        autoTakeover: cleanBool(src.autoTakeover),
        autoReturned: cleanBool(src.autoReturned),
      });
    case "sleep":
      return pick({
        desktopSleeping: true,
        reason: cleanStr(src.reason, 64) || "idle",
      });
    case "wake":
      return pick({
        desktopSleeping: false,
        woke: cleanBool(src.woke) ?? true,
        reason: cleanStr(src.reason, 64) || "demand",
      });
    case "test":
      return pick({
        message: cleanStr(src.message, 160) || "CloudDive webhook test notification",
      });
    default:
      return {};
  }
}

export function createNotifyWebhook({
  env = process.env,
  version = "1.0.0",
  getBackend = () => "docker",
  getHost = () => {
    try {
      return osHostname();
    } catch {
      return "clouddive";
    }
  },
  getSecretValues = () => [],
  fetchImpl = globalThis.fetch,
  logger = console,
  maxInflight = DEFAULT_MAX_NOTIFY_INFLIGHT,
  timeoutMsOverride = null,
} = {}) {
  const src = env || {};
  const urlInfo = parseNotifyWebhookUrl(src.CLOUDDIVE_NOTIFY_WEBHOOK);
  const eventsInfo = parseNotifyEvents(src.CLOUDDIVE_NOTIFY_EVENTS);
  const secretInfo = parseNotifySecret(src.CLOUDDIVE_NOTIFY_SECRET);
  const timeoutInfo = parseNotifyTimeoutMs(src.CLOUDDIVE_NOTIFY_TIMEOUT_MS);

  const effectiveTimeoutMs =
    Number.isInteger(timeoutMsOverride) && timeoutMsOverride >= 50 && timeoutMsOverride <= MAX_NOTIFY_TIMEOUT_MS
      ? timeoutMsOverride
      : timeoutInfo.timeoutMs;
  const effectiveMaxInflight = Math.max(1, Math.min(64, Math.floor(Number(maxInflight) || DEFAULT_MAX_NOTIFY_INFLIGHT)));

  const config = {
    url: urlInfo.url,
    configured: urlInfo.configured,
    redacted: urlInfo.redacted,
    events: eventsInfo.events,
    eventsSet: new Set(eventsInfo.events),
    secret: secretInfo.secret,
    secretConfigured: secretInfo.configured,
    timeoutMs: effectiveTimeoutMs,
    warnings: [urlInfo.warning, eventsInfo.warning, secretInfo.warning, timeoutInfo.warning].filter(Boolean),
  };

  let inflightCount = 0;

  function collectSecrets() {
    const out = [];
    if (config.url) out.push(config.url);
    if (config.secret) out.push(config.secret);
    try {
      const extra = getSecretValues?.();
      if (Array.isArray(extra)) {
        for (const s of extra) {
          if (typeof s === "string" && s.length >= 4) out.push(s);
        }
      }
    } catch {}
    return out;
  }

  function buildEnvelope(eventName, data) {
    const secrets = collectSecrets();
    let backend = "docker";
    try {
      backend = String(getBackend?.() || "docker").trim() || "docker";
    } catch {}
    let host = "clouddive";
    try {
      host = String(getHost?.() || osHostname() || "clouddive").trim().slice(0, 128) || "clouddive";
    } catch {}
    return {
      event: eventName,
      timestamp: new Date().toISOString(),
      version: String(version || "1.0.0"),
      backend,
      host,
      data: sanitizeWebhookData(eventName, data, secrets),
    };
  }

  async function deliver(eventName, data) {
    if (!config.configured || !config.url) {
      return {
        ok: false,
        configured: false,
        error: "CLOUDDIVE_NOTIFY_WEBHOOK is not configured.",
      };
    }
    if (typeof fetchImpl !== "function") {
      return {
        ok: false,
        configured: true,
        target: config.redacted,
        error: "Fetch API is unavailable in this Node.js runtime.",
      };
    }

    const envelope = buildEnvelope(eventName, data);
    const rawBody = JSON.stringify(envelope);
    const headers = {
      "content-type": "application/json; charset=utf-8",
      "user-agent": `CloudDive-Webhook/${String(version || "1.0.0")}`,
      "x-clouddive-event": eventName,
    };
    if (config.secretConfigured && config.secret) {
      const tsSec = String(Math.floor(Date.now() / 1000));
      headers["x-clouddive-timestamp"] = tsSec;
      headers["x-clouddive-signature"] = computeWebhookSignature(config.secret, tsSec, rawBody);
    }

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), config.timeoutMs);
    timer.unref?.();
    const startedAt = Date.now();
    try {
      const resp = await fetchImpl(config.url, {
        method: "POST",
        headers,
        body: rawBody,
        redirect: "error",
        signal: ac.signal,
      });
      const latencyMs = Math.max(0, Date.now() - startedAt);
      try {
        await resp.body?.cancel?.();
      } catch {}
      const ok = resp.status >= 200 && resp.status < 300;
      return {
        ok,
        configured: true,
        target: config.redacted,
        status: resp.status,
        latencyMs,
        signed: config.secretConfigured,
        ...(ok ? {} : { error: `Webhook responded with HTTP ${resp.status}.` }),
      };
    } catch (err) {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      const isAbort = err?.name === "AbortError" || ac.signal.aborted;
      const rawMsg = isAbort
        ? `Webhook request timed out after ${config.timeoutMs}ms.`
        : (err instanceof Error ? err.message : String(err));
      const safeErr = sanitizeSummaryText(rawMsg, collectSecrets(), 180) || "Webhook delivery failed.";
      return {
        ok: false,
        configured: true,
        target: config.redacted,
        latencyMs,
        signed: config.secretConfigured,
        error: safeErr,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  function emit(eventName, data = {}) {
    if (!config.configured || !config.url) return false;
    if (!VALID_NOTIFY_EVENT_SET.has(eventName)) return false;
    if (!config.eventsSet.has(eventName)) return false;
    if (inflightCount >= effectiveMaxInflight) {
      try {
        logger?.warn?.(
          `[clouddive-notify] dropped event=${eventName} target=${config.redacted} (inflight limit ${effectiveMaxInflight} reached)`,
        );
      } catch {}
      return false;
    }

    inflightCount += 1;
    Promise.resolve()
      .then(() => deliver(eventName, data))
      .then((res) => {
        if (!res.ok) {
          try {
            logger?.warn?.(
              `[clouddive-notify] failed event=${eventName} target=${config.redacted}${res.status ? ` status=${res.status}` : ""}: ${res.error || "unknown error"}`,
            );
          } catch {}
        }
      })
      .catch((err) => {
        try {
          const safe = sanitizeSummaryText(err instanceof Error ? err.message : String(err), collectSecrets(), 160);
          logger?.warn?.(`[clouddive-notify] error event=${eventName} target=${config.redacted}: ${safe}`);
        } catch {}
      })
      .finally(() => {
        inflightCount = Math.max(0, inflightCount - 1);
      });

    return true;
  }

  async function sendTest(data = {}) {
    return deliver("test", data);
  }

  function getSecretValuesList() {
    const out = [];
    if (config.url) out.push(config.url);
    if (config.secret) out.push(config.secret);
    return out;
  }

  function getPublicStatus() {
    return {
      configured: config.configured,
      webhookRedacted: config.redacted,
      events: [...config.events],
      secretConfigured: config.secretConfigured,
      timeoutMs: config.timeoutMs,
    };
  }

  function stats() {
    return {
      configured: config.configured,
      inflight: inflightCount,
      maxInflight: effectiveMaxInflight,
    };
  }

  return {
    emit,
    sendTest,
    isConfigured: () => config.configured,
    isEventEnabled: (ev) => config.configured && (ev === "test" || config.eventsSet.has(ev)),
    getPublicStatus,
    getSecretValues: getSecretValuesList,
    getWarnings: () => [...config.warnings],
    stats,
  };
}
