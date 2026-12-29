// Volatile diagnostics. Never send transcripts to stdout, the workspace or
// the state archive. CLI access requires the gateway bearer credential.
import { randomUUID } from "node:crypto";

const SESSION_MS = 30 * 60_000;
const RETENTION_MS = 60 * 60_000;
const LIMIT = 600;
const MASK = "[已隐藏]";
export const MIN_TRUSTED_TIMEOUT_MS = 100;
export const MAX_TRUSTED_TIMEOUT_MS = 300_000;
const SENSITIVE_KEYWORD_RE = /密码|口令|验证码|校验码|动态码|密钥|银行卡|身份证|住址|私钥|password|passcode|cookie|authorization|\b(?:otp|pin|token|secret|bearer)\b|api[_ -]?key|access[_ -]?token/i;
const LIVE_DEBUG_ON_VALUES = new Set(["1", "true", "yes", "on"]);
const LIVE_DEBUG_OFF_VALUES = new Set(["0", "false", "no", "off"]);

export function normalizeTrustedTimeoutMs(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) return undefined;
  if (value < MIN_TRUSTED_TIMEOUT_MS || value > MAX_TRUSTED_TIMEOUT_MS) return undefined;
  return value;
}

export function containsSensitiveOrSecret(value, secrets = []) {
  const text = String(value ?? "");
  if (!text) return false;
  for (const secret of secrets) {
    if (secret && text.includes(secret)) return true;
  }
  return SENSITIVE_KEYWORD_RE.test(text);
}

export function formatChatToolErrorLog(payload, { secrets = [], redactExtra = null, errorSensitive = false } = {}) {
  const rawErr = String(payload?.error || "");
  const preRedacted = typeof redactExtra === "function" ? String(redactExtra(rawErr) ?? "") : rawErr;
  const hitSensitive = Boolean(errorSensitive) || containsSensitiveOrSecret(rawErr, secrets) || containsSensitiveOrSecret(preRedacted, secrets);
  const cleanedErr = rawErr
    ? (hitSensitive ? MASK : redactText(preRedacted, secrets).replace(/[\r\n\t]+/g, " ").trim().slice(0, 180))
    : "";
  const trustedTimeoutMs = !hitSensitive && payload?.action !== "evaluate"
    ? normalizeTrustedTimeoutMs(payload?.timeoutMs)
    : undefined;
  const parts = [
    `name=${String(payload?.name || "unknown")}`,
    `action=${String(payload?.action || "unknown")}`,
    `ms=${Number(payload?.ms) || 0}`,
  ];
  if (trustedTimeoutMs !== undefined) parts.push(`timeoutMs=${trustedTimeoutMs}`);
  if (Number.isInteger(payload?.exitCode)) parts.push(`exit=${payload.exitCode}`);
  if (payload?.timedOut) parts.push("timedOut=true");
  if (cleanedErr) parts.push(`err=${cleanedErr}`);
  return `[clouddive-chat] tool_error ${parts.join(" ")}`;
}

export function parseLiveDebugEnabled(value, fallback = true) {
  if (value === undefined || value === null) return Boolean(fallback);
  if (typeof value === "boolean") return value;
  const norm = String(value).trim().toLowerCase();
  if (!norm) return Boolean(fallback);
  if (LIVE_DEBUG_ON_VALUES.has(norm)) return true;
  if (LIVE_DEBUG_OFF_VALUES.has(norm)) return false;
  return Boolean(fallback);
}

export function redactText(value, secrets = []) {
  let text = String(value ?? "").slice(0, 8192);
  for (const secret of secrets) if (secret) text = text.replaceAll(secret, MASK);
  if (/密码|口令|验证码|校验码|动态码|密钥|银行卡|身份证|住址|私钥|password|passcode|cookie|authorization|\b(?:otp|pin|token|secret|bearer)\b|api[_ -]?key|access[_ -]?token/i.test(text)) return MASK;
  return text
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/(?:https?|wss?):\/\/\S+|data:[^\s]+/gi, "[URL]")
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, MASK)
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]+|[a-zA-Z0-9+/_=-]{28,}/g, MASK)
    .replace(/(?:\d[ .()-]*){4,}|[零一二三四五六七八九幺〇]{4,}/g, MASK)
    .slice(0, 1200);
}

// Explicit allowlist: never serialize free-form tool args, input values,
// command lines, page snapshots, scripts, output bodies or cookies.
// For `exec`, only keep a redacted first-line summary with assignment/secret
// values masked so diagnostics stay safe while exposing failed commands.
function redactExecCommandSummary(command, clean) {
  const firstLine = String(command || "")
    .split(/\r?\n/)
    .map(l => l.trim())
    .find(Boolean) || "";
  if (!firstLine) return "";
  const masked = firstLine
    .replace(/\b([A-Za-z_][A-Za-z0-9_]*=)(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|[^\s;|&]+)/g, `$1${MASK}`)
    .replace(/(--?[a-zA-Z0-9_-]+=)(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|[^\s;|&]+)/g, `$1${MASK}`)
    .replace(/(--?(?:token|password|passwd|pass|secret|key|api-key|auth|authorization|cookie|header)\s+)(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|[^\s;|&]+)/gi, `$1${MASK}`)
    .replace(/(-[Hu]\s+)(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|[^\s;|&]+)/g, `$1${MASK}`);
  return clean(masked).replace(/\s+/g, " ").trim().slice(0, 120);
}

function summarizeErrorForDebug(output) {
  const stderr = typeof output?.stderr === "string" ? output.stderr : "";
  if (stderr.trim()) {
    const lines = stderr.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const last = lines.at(-1) || "";
    if (last) return last;
  }
  const err = String(output?.error || "").trim();
  if (!err) return "";
  const firstLine = err.split(/\r?\n/).map(l => l.trim()).find(Boolean) || "";
  if (/^(?:Page|Locator|Frame|ElementHandle)\.[a-z_]+:/i.test(firstLine) || /Call log:|waiting for locator/i.test(err)) {
    return firstLine.replace(/locator\([^)]*\)/gi, "locator(…)").replace(/(["']).*?\1/g, "…");
  }
  return firstLine;
}

export function safeArgs(name, args, clean) {
  const fields = {};
  for (const key of ["index", "ref", "x", "y", "amount", "submit"]) {
    if (["number", "boolean"].includes(typeof args?.[key])) fields[key] = args[key];
  }
  const action = args?.action;
  if (name === "browser" && ["click", "hover", "switch_tab"].includes(action) && typeof args.text === "string") {
    fields.text = clean(args.text).slice(0, 80);
  }
  if (name === "web_search") {
    const rawQuery = args?.query ?? args?.q ?? args?.keyword ?? args?.keywords ?? args?.text;
    if (typeof rawQuery === "string" && rawQuery.trim()) {
      fields.query = clean(rawQuery).slice(0, 80);
    }
    if (typeof args?.limit === "number" && Number.isFinite(args.limit)) {
      fields.limit = args.limit;
    }
  }
  if (name === "exec" && typeof args?.command === "string") {
    const cmdSummary = redactExecCommandSummary(args.command, clean);
    if (cmdSummary) fields.cmdSummary = cmdSummary;
  }
  if (typeof args?.selector === "string") {
    fields.selector = clean(args.selector.slice(0, 512).replace(/\[.*?\]|(["']).*?\1/g, "…")).slice(0, 100);
  }
  if (typeof args?.url === "string") {
    try { fields.host = clean(new URL(args.url).hostname); } catch { fields.host = "invalid"; }
  }
  if (["type", "fill"].includes(action)) {
    fields.hasValue = typeof args.value === "string";
    fields.hasText = typeof args.text === "string";
  }
  return fields;
}

export function failureCategory(error, handoff) {
  if (handoff) return "human_control";
  if (/Turn superseded/.test(error)) return "superseded";
  if (/Previous step failed/.test(error)) return "previous_step_failed";
  if (/requires a 'value' string/.test(error)) return "missing_value";
  if (/execution context was destroyed|because of a navigation/i.test(error)) return "navigation";
  if (/not found or stale|detached from DOM/i.test(error)) return "stale_ref";
  if (/intercepts pointer|not visible|not enabled|not stable/i.test(error)) return "not_actionable";
  if (/timeout|timed out/i.test(error)) {
    if (/locator|waiting for .*visible|wait_for/i.test(error)) return "locator_timeout";
    if (/click/i.test(error)) return "click_timeout";
    return "timeout";
  }
  if (/requires|missing required|invalid .*action|malformed/i.test(error)) return "invalid_arguments";
  return "tool_error";
}

export function createLiveDebug({ secrets = [], now = Date.now, defaultEnabled = true } = {}) {
  const clean = value => redactText(value, secrets);
  const defaultOn = Boolean(defaultEnabled);
  let rows = [], seq = 0, nextUntil = 0;
  const sessions = new Set();
  function prune() {
    const cutoff = now() - RETENTION_MS;
    rows = rows.filter(row => row.ts > cutoff);
    for (const session of sessions) session.expire();
  }
  const timer = setInterval(prune, 5000);
  timer.unref?.();

  function attach(send) {
    const session = randomUUID();
    let until = 0, turn = 0, generation = 0, provider = "", pending = null, callSeq = 0;
    let audioStarted = false, ended = true;
    const enabled = () => until > 0 && now() < until;
    const notify = () => send({ type: "debug_status", enabled: enabled(), until, session });
    function push(event, data = {}, ts = now(), atTurn = turn) {
      if (!enabled()) return;
      rows.push({ seq: ++seq, ts, session, turn: atTurn, provider, event, ...data });
      if (rows.length > LIMIT) rows.shift();
    }
    function flush() {
      if (!pending) return;
      const { role, text, blocked, ts } = pending;
      pending = null;
      push(role, { text: clean(text), blocked }, ts);
    }
    function record(event, data) {
      if (!enabled()) return;
      if (event === "turn_complete") {
        ended = !data?.cancelled;
        audioStarted = false;
      }
      flush();
      push(event, data);
    }
    function begin(source) {
      flush();
      turn++;
      ended = audioStarted = false;
      push("turn", { source });
    }
    function set(on) {
      if (on && enabled()) return;
      if (!on) record("disabled");
      generation++;
      until = on ? now() + SESSION_MS : 0;
      pending = null;
      if (on) push("enabled");
      notify();
    }
    const handle = {
      set, enabled,
      expire() { if (until && !enabled()) set(false); },
      discard() { generation++; pending = null; },
    };
    sessions.add(handle);
    if (nextUntil > now()) {
      until = nextUntil;
      push("enabled");
      nextUntil = 0;
    } else if (defaultOn) {
      until = now() + SESSION_MS;
      push("enabled");
    }
    return {
      clean,
      record,
      provider(id) { flush(); provider = id; record("connect"); notify(); },
      begin,
      firstAudio(blocked) {
        if (!audioStarted && enabled()) {
          audioStarted = true;
          push("first_audio", { blocked });
        }
      },
      text(role, chunk, blocked = false) {
        if (!enabled()) return;
        if (role === "user" && ended) begin("speech");
        if (pending && (pending.role !== role || pending.blocked !== blocked)) flush();
        pending ??= { role, text: "", blocked, ts: now() };
        // Redact whole utterances, never independent ASR/token deltas.
        if (pending.text.length < 4096) pending.text += String(chunk).slice(0, 4096);
      },
      error(message) { if (enabled()) record("error", { message: clean(message) }); },
      tool(ev) {
        if (!enabled()) return;
        const call = ++callSeq, atTurn = turn, startProvider = provider;
        const started = now(), initial = generation;
        const label = value => typeof value === "string" && /^[a-z_]{1,30}$/.test(value) ? value : "unknown";
        const details = { call, name: label(ev.name), action: label(ev.args?.action || ev.args?.type),
          args: safeArgs(ev.name, ev.args, clean) };
        record("tool_call", details);
        return (output, info) => {
          if (!enabled() || initial !== generation || !sessions.has(handle)) return;
          flush();
          const data = { call, provider: startProvider, name: label(info.name), action: label(info.action),
            ms: now() - started, ok: output.ok, stale: info.stale, retried: info.retried };
          if (!output.ok) {
            data.category = failureCategory(output.error, output.handoff);
            if (typeof output.exitCode === "number" && Number.isFinite(output.exitCode)) {
              data.exitCode = output.exitCode;
            }
            // Determine sensitive/secret gate and trusted engine timeoutMs BEFORE truncation/rewriting.
            // Never extract timeoutMs from free-form error text, evaluate results, or caller args.
            const rawErr = String(output.error || "");
            const rawStderr = typeof output.stderr === "string" ? output.stderr : "";
            const errSensitive =
              Boolean(output.errorSensitive) ||
              containsSensitiveOrSecret(rawErr, secrets) ||
              containsSensitiveOrSecret(rawStderr, secrets);
            const trustedTimeoutMs = !errSensitive && info.action !== "evaluate"
              ? normalizeTrustedTimeoutMs(output.timeoutMs)
              : undefined;
            if (trustedTimeoutMs !== undefined) data.timeoutMs = trustedTimeoutMs;
            const method = /^(?:Page|Locator|Frame|ElementHandle)\.[a-z_]+(?=:)/i.exec(rawErr);
            if (method) data.method = method[0];
            if (errSensitive) {
              data.errorSummary = MASK;
            } else {
              const summarySource = summarizeErrorForDebug(output);
              if (summarySource) {
                const errorSummary = clean(summarySource).replace(/\s+/g, " ").trim().slice(0, 200);
                if (errorSummary) data.errorSummary = errorSummary;
              }
            }
          }
          push("tool_result", data, now(), atTurn);
        };
      },
      message(action) {
        if (action === "on" || action === "off") set(action === "on");
        if (action === "clear") {
          handle.discard();
          rows = rows.filter(row => row.session !== session);
          send({ type: "debug_cleared" });
        }
        if (action === "export") {
          send({ type: "debug_export", session, rows: api("show", session, LIMIT).rows });
        }
      },
      close() { record("disconnect"); pending = null; sessions.delete(handle); },
    };
  }
  function api(action, session = "", limit = 100) {
    prune();
    if (action === "on") {
      // Arm only the next connection when nobody is online. Do not silently
      // enable every future user of a shared gateway.
      if (sessions.size > 1) return { ok: false, error: "Multiple sessions. Enable logging in the intended viewer." };
      if (sessions.size) for (const s of sessions) s.set(true);
      else nextUntil = now() + SESSION_MS;
    } else if (action === "off") {
      nextUntil = 0;
      for (const s of sessions) s.set(false);
    } else if (action === "clear") {
      for (const s of sessions) s.discard();
      rows = [];
    }
    const result = { ok: true, defaultEnabled: defaultOn, armed: nextUntil > now(),
      armedUntil: nextUntil > now() ? nextUntil : 0,
      enabled: [...sessions].filter(s => s.enabled()).length, sessions: sessions.size, entries: rows.length };
    if (action === "show") {
      result.rows = rows.filter(row => !session || row.session === session)
        .sort((a, b) => a.ts - b.ts || a.seq - b.seq).slice(-Math.min(LIMIT, Math.max(1, Number(limit) || 100)));
    }
    return result;
  }
  return { attach, api, shutdown() { clearInterval(timer); sessions.clear(); rows = []; } };
}
