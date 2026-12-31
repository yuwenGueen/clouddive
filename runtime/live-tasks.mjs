// Each live session has a serialized tool executor.
// Only human takeover (handoff 409/125) halts subsequent calls in the same turn;
// ordinary tool errors are returned to the model so it can self-correct naturally.
import {
  normalizeCopilotToolCall,
  sanitizeOutboundToolReceipt,
  sanitizeSensitiveUrl,
  sanitizeSnapshotText,
  truncateUrlSafe,
} from "./live-providers.mjs";
import { normalizeTrustedTimeoutMs, containsSensitiveOrSecret } from "./live-debug.mjs";
import { setTimeout as delay } from "node:timers/promises";

const SAFE_CATEGORY_RE = /^[a-z0-9_]{1,64}$/;
const SAFE_STRATEGY_RE = /^[a-z0-9_-]{1,40}$/;
const SAFE_MODAL_KINDS = new Set(["auth", "payment", "consent", "generic"]);

function pickStructuredBrowserFields(source, action) {
  if (!source || typeof source !== "object") return {};
  const out = {};
  if (typeof source.errorCategory === "string" && SAFE_CATEGORY_RE.test(source.errorCategory)) {
    out.errorCategory = source.errorCategory;
  }
  if (typeof source.clickStrategy === "string" && SAFE_STRATEGY_RE.test(source.clickStrategy)) {
    out.clickStrategy = source.clickStrategy;
  }
  if (typeof source.focusStrategy === "string" && SAFE_STRATEGY_RE.test(source.focusStrategy)) {
    out.focusStrategy = source.focusStrategy;
  }
  if (typeof source.pageKey === "string" && source.pageKey.trim() && source.pageKey.length <= 128) {
    out.pageKey = source.pageKey.trim();
  }
  if (typeof source.tabId === "string" && source.tabId.trim() && source.tabId.length <= 64) {
    out.tabId = source.tabId.trim();
  }
  if (source.errorSensitive === true) {
    out.errorSensitive = true;
  }
  if (source.errorSensitive !== true) {
    if (typeof source.modalKind === "string" && SAFE_MODAL_KINDS.has(source.modalKind)) {
      out.modalKind = source.modalKind;
    }
    if (typeof source.modalCloseable === "boolean") {
      out.modalCloseable = source.modalCloseable;
    }
  }
  if (action !== "evaluate" && source.errorSensitive !== true) {
    const trustedTimeout = normalizeTrustedTimeoutMs(source.timeoutMs);
    if (trustedTimeout !== undefined) out.timeoutMs = trustedTimeout;
  }
  return out;
}

const observe = new Set(["read", "snapshot", "tabs", "title", "url", "screenshot", "windows"]);
const navigationRace = /execution context was destroyed|cannot find context with specified id|most likely because of a navigation/i;

function tailLines(text, maxLines = 4, maxChars = 500) {
  const lines = String(text || "").split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (!lines.length) return "";
  const joined = lines.slice(-maxLines).join("\n");
  return joined.length > maxChars ? "…" + joined.slice(-(maxChars - 1)) : joined;
}

function truncateTail(text, maxChars) {
  const s = String(text || "").trim();
  if (!s) return "";
  return s.length > maxChars ? "…" + s.slice(-(maxChars - 1)) : s;
}

function compactBatchStepResults(steps, secrets = []) {
  if (!Array.isArray(steps)) return undefined;
  return steps.slice(0, 40).map((s) => {
    if (!s || typeof s !== "object") return s;
    const stepSensitive =
      Boolean(s.errorSensitive) ||
      (!s.ok && containsSensitiveOrSecret(s.error || "", secrets));
    const out = {};
    for (const k of ["step", "action", "ok", "ms", "url", "title", "target", "screenshot", "status", "handled", "accepted", "dialog", "popups", "download", "error"]) {
      if (s[k] !== undefined && s[k] !== null && s[k] !== "") {
        const v = s[k];
        if (k === "url" && typeof v === "string") out[k] = sanitizeSensitiveUrl(v);
        else if (typeof v === "string") out[k] = sanitizeSnapshotText(v);
        else if (k === "dialog" && v && typeof v === "object") out[k] = sanitizeOutboundToolReceipt(v);
        else out[k] = v;
      }
    }
    Object.assign(out, pickStructuredBrowserFields(stepSensitive ? { ...s, errorSensitive: true } : s, s.action));
    if (stepSensitive) {
      out.errorSensitive = true;
      delete out.timeoutMs;
      delete out.modalKind;
      delete out.modalCloseable;
      out.error = "[已隐藏]";
    }
    if (typeof s.snapshot === "string" && s.snapshot) {
      out.snapshot = truncateUrlSafe(sanitizeSnapshotText(s.snapshot), 6000);
    }
    if (typeof s.excerpt === "string" && s.excerpt) {
      out.excerpt = truncateUrlSafe(sanitizeSnapshotText(s.excerpt), 1800);
    }
    if (Array.isArray(s.elements)) {
      out.elements = s.elements.slice(0, 45).map((item) => {
        if (!item || typeof item !== "object") return item;
        const compact = {};
        for (const k of ["ref", "tag", "type", "name", "value", "href", "frameIndex"]) {
          if (item[k] !== undefined && item[k] !== null && item[k] !== "") {
            compact[k] = k === "href" && typeof item[k] === "string"
              ? sanitizeSensitiveUrl(item[k])
              : (k === "name" || k === "value") && typeof item[k] === "string"
                ? sanitizeSnapshotText(item[k])
                : item[k];
          }
        }
        return compact;
      });
    }
    if (s.value !== undefined) {
      // Sanitize nested objects/strings BEFORE JSON.stringify and URL-safe truncation!
      const cleanVal = typeof s.value === "string"
        ? sanitizeSnapshotText(s.value)
        : sanitizeOutboundToolReceipt(s.value);
      const valStr = typeof cleanVal === "string" ? cleanVal : JSON.stringify(cleanVal);
      out.value = valStr && valStr.length > 400
        ? truncateUrlSafe(valStr, 400)
        : cleanVal;
    }
    if (typeof s.text === "string" && s.text) {
      out.text = truncateUrlSafe(sanitizeSnapshotText(s.text), 400);
    }
    if (typeof s.body === "string" && s.body) {
      out.body = truncateUrlSafe(sanitizeSnapshotText(s.body), 400);
    }
    return out;
  });
}

export function receipt(result, { secrets = [] } = {}) {
  const inner = result?.result && typeof result.result === "object" ? result.result : result;
  const exitCode = Number.isInteger(result?.exitCode)
    ? result.exitCode
    : Number.isInteger(inner?.exitCode)
      ? inner.exitCode
      : undefined;
  const timedOut = Boolean(result?.timedOut || inner?.timedOut);
  const handoff = Boolean(result?.handoff || inner?.handoff || result?.httpStatus === 409 || exitCode === 125);
  const rawStderr = typeof inner?.stderr === "string"
    ? inner.stderr
    : typeof result?.stderr === "string"
      ? result.stderr
      : "";
  const rawStdout = typeof inner?.stdout === "string"
    ? inner.stdout
    : typeof result?.stdout === "string"
      ? result.stdout
      : "";
  const ok = !handoff && !timedOut && (result?.httpStatus ?? 200) < 400 && (exitCode ?? 0) === 0 &&
    result?.ok !== false && inner?.ok !== false && !inner?.error && !result?.error &&
    (inner?.ok === true || result?.ok === true || exitCode === 0);
  const browserContext = {};
  for (const key of ["popups", "tabsSummary", "download", "target"]) {
    const value = inner?.[key] ?? result?.[key];
    if (value !== undefined) {
      browserContext[key] = typeof value === "string"
        ? sanitizeSnapshotText(value)
        : sanitizeOutboundToolReceipt(value);
    }
  }
  if (!ok) {
    if (handoff) {
      const errOut = {
        ...browserContext,
        ok: false,
        handoff: true,
        error: "Human currently holds desktop control (409/125). Wait for Return to Agent.",
      };
      if (exitCode !== undefined) errOut.exitCode = exitCode;
      const completed = Number.isInteger(inner?.completedSteps) ? inner.completedSteps : result?.completedSteps;
      const total = Number.isInteger(inner?.totalSteps) ? inner.totalSteps : result?.totalSteps;
      if (Number.isInteger(completed)) errOut.completedSteps = completed;
      if (Number.isInteger(total)) errOut.totalSteps = total;
      const batchSteps = compactBatchStepResults(inner?.results ?? result?.results, secrets);
      if (batchSteps) {
        errOut.results = batchSteps;
        if (batchSteps.some((st) => st?.errorSensitive)) {
          errOut.errorSensitive = true;
          delete errOut.timeoutMs;
          delete errOut.modalKind;
          delete errOut.modalCloseable;
        }
      }
      return errOut;
    }
    const explicitError = String(inner?.error || result?.error || "").trim();
    // Detect sensitive/secret content on the FULL raw error BEFORE any URL sanitization or 500-char truncation.
    const errorSensitive =
      Boolean(result?.errorSensitive) ||
      Boolean(inner?.errorSensitive) ||
      containsSensitiveOrSecret(explicitError, secrets) ||
      containsSensitiveOrSecret(rawStderr, secrets) ||
      containsSensitiveOrSecret(rawStdout, secrets);
    // Sanitize all embedded URLs BEFORE any tail/char truncation so boundary URLs never leak userinfo!
    const cleanExplicitError = sanitizeSnapshotText(explicitError);
    const cleanRawStderr = sanitizeSnapshotText(rawStderr);
    const cleanRawStdout = sanitizeSnapshotText(rawStdout);
    const stderrTail = tailLines(cleanRawStderr, 4, 500);
    const stdoutTail = tailLines(cleanRawStdout, 4, 500);
    const error = truncateUrlSafe(
      cleanExplicitError ||
      stderrTail ||
      stdoutTail ||
      (timedOut ? "Command timed out" : "") ||
      (exitCode !== undefined && exitCode !== 0 ? `Command failed with exit code ${exitCode}` : "") ||
      ((result?.httpStatus ?? 200) >= 400 ? `Tool request failed (HTTP ${result.httpStatus})` : "") ||
      "Missing successful tool receipt",
      500,
      { ellipsis: "" },
    );
    const errAction = inner?.action ?? result?.action;
    const errOut = {
      ...browserContext,
      ...pickStructuredBrowserFields(result, errAction),
      ...pickStructuredBrowserFields(inner, errAction),
      ok: false,
      handoff: false,
      error,
    };
    if (errorSensitive) {
      errOut.errorSensitive = true;
      delete errOut.timeoutMs;
      delete errOut.modalKind;
      delete errOut.modalCloseable;
    }
    if (exitCode !== undefined) errOut.exitCode = exitCode;
    if (timedOut) errOut.timedOut = true;
    const trimmedStderr = truncateTail(cleanRawStderr, 1500);
    if (trimmedStderr) errOut.stderr = trimmedStderr;
    const trimmedStdout = truncateTail(cleanRawStdout, 1000);
    if (trimmedStdout) errOut.stdout = trimmedStdout;
    if (inner?.dialog) errOut.dialog = sanitizeOutboundToolReceipt(inner.dialog);
    if (inner?.action === "fetch") {
      errOut.action = "fetch";
      for (const k of ["status", "statusText", "url", "contentType", "bytes", "truncated", "binary"]) {
        if (inner[k] !== undefined) {
          errOut[k] = k === "url" && typeof inner[k] === "string" ? sanitizeSensitiveUrl(inner[k]) : inner[k];
        }
      }
      if (typeof inner.body === "string" && inner.body) {
        errOut.body = truncateUrlSafe(sanitizeSnapshotText(inner.body), 6000);
      }
    }
    if (inner?.action === "batch" || result?.action === "batch") {
      errOut.action = "batch";
      for (const k of ["completedSteps", "totalSteps", "succeededSteps", "failedSteps", "failedStep"]) {
        const v = inner?.[k] ?? result?.[k];
        if (Number.isInteger(v)) errOut[k] = v;
      }
      if (inner?.stoppedByGuard || result?.stoppedByGuard) {
        errOut.stoppedByGuard = inner?.stoppedByGuard || result?.stoppedByGuard;
      }
      const batchSteps = compactBatchStepResults(inner?.results ?? result?.results, secrets);
      if (batchSteps) {
        errOut.results = batchSteps;
        if (batchSteps.some((st) => st?.errorSensitive)) {
          errOut.errorSensitive = true;
          delete errOut.timeoutMs;
          delete errOut.modalKind;
          delete errOut.modalCloseable;
        }
      }
      if (inner?.url) errOut.url = sanitizeSensitiveUrl(inner.url);
      if (inner?.title) errOut.title = sanitizeSnapshotText(inner.title);
    }
    return errOut;
  }
  const payload = { ...browserContext, ...inner, ok: true };
  delete payload.timing;
  if (payload.action === "evaluate" || normalizeTrustedTimeoutMs(payload.timeoutMs) === undefined) {
    delete payload.timeoutMs;
  }
  // snapshot already contains numbered refs. Do not send the entire DOM twice.
  if (payload.snapshot) {
    delete payload.elements;
  } else if (Array.isArray(payload.elements)) {
    payload.elements = payload.elements.slice(0, 45).map(item => {
      if (!item || typeof item !== "object") return item;
      const compact = {};
      for (const k of ["ref", "tag", "type", "name", "value", "href", "frameIndex"]) {
        if (item[k] !== undefined && item[k] !== null && item[k] !== "") {
          compact[k] = k === "href" && typeof item[k] === "string"
            ? sanitizeSensitiveUrl(item[k])
            : (k === "name" || k === "value") && typeof item[k] === "string"
              ? sanitizeSnapshotText(item[k])
              : item[k];
        }
      }
      return compact;
    });
  }
  if (payload.action === "batch" && Array.isArray(payload.results)) {
    payload.results = compactBatchStepResults(payload.results, secrets);
    if (payload.results.some((st) => st?.errorSensitive)) {
      payload.errorSensitive = true;
      delete payload.timeoutMs;
      delete payload.modalKind;
      delete payload.modalCloseable;
    }
  }
  // Sanitize all embedded URLs (including value, dialog, target, stdout, stderr) BEFORE any char-length truncation!
  if (payload.value !== undefined) {
    payload.value = typeof payload.value === "string"
      ? sanitizeSnapshotText(payload.value)
      : sanitizeOutboundToolReceipt(payload.value);
  }
  if (payload.dialog && typeof payload.dialog === "object") {
    payload.dialog = sanitizeOutboundToolReceipt(payload.dialog);
  }
  if (typeof payload.target === "string") {
    payload.target = sanitizeSnapshotText(payload.target);
  }
  if (typeof payload.snapshot === "string") {
    payload.snapshot = truncateUrlSafe(sanitizeSnapshotText(payload.snapshot), 6000);
  }
  if (typeof payload.excerpt === "string") {
    payload.excerpt = truncateUrlSafe(sanitizeSnapshotText(payload.excerpt), 1800);
  }
  for (const key of ["text", "body", "stdout", "stderr"]) {
    if (typeof payload[key] === "string") {
      payload[key] = truncateUrlSafe(sanitizeSnapshotText(payload[key]), 6000);
    }
  }
  return payload;
}

export async function runBatchGuardHook(fn, payload, phaseLabel = "step") {
  if (typeof fn !== "function") return null;
  try {
    const decision = await fn(payload);
    return decision && typeof decision === "object" ? decision : null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      stop: true,
      reason: "guard_error",
      errorCategory: "guard_error",
      error: `Batch safety guard failed (${phaseLabel}): ${msg}`,
    };
  }
}

export function createLiveTasks({
  executeTool,
  emit,
  current,
  respond,
  log,
  traceTool,
  beforeToolTakeover = null,
  getSecrets = null,
}) {
  let tail = Promise.resolve();
  const seen = new Set();
  let turn;
  function begin(text = "") {
    turn = {
      text,
      pending: 0,
      actions: [],
      handoff: false,
      ended: false,
      pinnedBrowserTab: false,
      preempted: false,
      autoTakeoverAttempted: false,
    };
    state("idle", "");
  }
  function markPreempted() {
    if (turn) turn.preempted = true;
  }
  function state(status, message) {
    emit({ type: "task_state", state: status, message });
  }
  function transcript(chunk) {
    if (turn.ended && !turn.pending) begin();
    turn.text = (turn.text + chunk).slice(0, 2048);
  }
  function complete() {
    if (turn.pending) return;
    turn.ended = true;
  }
  function enqueue(ev) {
    if (ev.id && seen.has(ev.id)) return;
    if (ev.id) seen.add(ev.id);
    const finishTrace = traceTool?.(ev);
    const task = turn;
    task.ended = false;
    task.pending++;
    const valid = () => current() && turn === task;
    const run = async () => {
      const cancelled = () => finishTrace?.({ ok: false, error: "Turn superseded" },
        { name: ev.name, action: ev.args?.action, stale: true, retried: false });
      if (!valid()) return cancelled();
      const start = Date.now();
      let name = ev.name, args = ev.args || {}, output, retried = false;
      try {
        ({ name, args } = normalizeCopilotToolCall(name, args));
        if (task.handoff) {
          output = {
            ok: false,
            handoff: true,
            error: "Human currently holds desktop control (409/125). Wait for Return to Agent.",
          };
        } else {
          if ((name === "browser" || name === "desktop") && typeof beforeToolTakeover === "function" && !task.autoTakeoverAttempted && !task.preempted) {
            task.autoTakeoverAttempted = true;
            try {
              beforeToolTakeover({ name, args, task });
            } catch {}
          }
          emit({ type: "tool_call", id: ev.id, name, args });
          state("running", "正在执行 " + name + " · " + (args.action || args.type || (name === "web_search" ? "search" : "command")));
          if (name === "browser" && !["open", "new_tab", "switch_tab", "batch", "tabs", "url", "title"].includes(args.action) && !task.pinnedBrowserTab) {
            args = { ...args, observe_current: true };
          }
          const curSecrets = typeof getSecrets === "function" ? (getSecrets() || []) : [];
          output = receipt(await executeTool(name, args), { secrets: curSecrets });
          if (!output.ok && !output.handoff && name === "browser" && observe.has(args.action) &&
              navigationRace.test(output.error)) {
            await delay(180);
            if (!valid()) return cancelled();
            retried = true;
            output = receipt(await executeTool(name, args), { secrets: curSecrets });
          }
        }
      } catch (e) {
        const rawErr = String(e.message || e);
        const curSecrets = typeof getSecrets === "function" ? (getSecrets() || []) : [];
        const sens = containsSensitiveOrSecret(rawErr, curSecrets);
        output = { ok: false, ...(sens ? { errorSensitive: true, error: "[已隐藏]" } : { error: rawErr.slice(0, 500) }) };
      }
      const action = args.action || args.type || (name === "web_search" ? "search" : "command");
      const ms = Date.now() - start;
      finishTrace?.(output, { name, action, stale: !valid(), retried });
      log({ name, action, ms, ok: output.ok, handoff: Boolean(output.handoff) });
      if (!valid()) return;
      if (output.ok) {
        task.actions.push({ name, action });
        if (
          name === "browser" &&
          (["open", "new_tab", "switch_tab"].includes(action) ||
            (action === "batch" &&
              Array.isArray(args.steps) &&
              args.steps.some((st) => ["open", "new_tab", "switch_tab"].includes(st?.action))))
        ) {
          task.pinnedBrowserTab = true;
        }
      } else if (output.handoff) task.handoff = true;
      emit({ type: "tool_result", id: ev.id, name, action, ms, ok: output.ok,
        handoff: Boolean(output.handoff), error: output.errorSensitive ? "[已隐藏]" : output.error,
        url: sanitizeSensitiveUrl(output.url) });
      state(output.ok ? "done" : "failed", output.handoff ? "人工接管中，请点击 Return to Agent" :
        output.ok ? "已执行 " + name + " · " + action + " (" + ms + " ms)" :
        "未完成 " + name + " · " + (output.errorSensitive ? "[已隐藏]" : output.error));
      try {
        const outboundOutput = sanitizeOutboundToolReceipt(output);
        if (output.errorSensitive && !output.ok && !output.handoff) {
          outboundOutput.error = "[已隐藏]";
          delete outboundOutput.timeoutMs;
          if ("stderr" in outboundOutput) outboundOutput.stderr = "[已隐藏]";
          if ("stdout" in outboundOutput) outboundOutput.stdout = "[已隐藏]";
        }
        await respond(ev, outboundOutput, { refresh: output.ok && ["browser", "desktop"].includes(name),
          last: task.pending === 1, valid });
      } finally {
        task.pending = Math.max(0, task.pending - 1);
      }
    };
    tail = tail.then(run).catch(() => {
      if (valid()) {
        state("failed", "无法返回执行结果，请检查页面后再继续。");
      }
    });
    return tail;
  }
  begin();
  return {
    begin,
    transcript,
    enqueue,
    complete,
    markPreempted,
    hasPending: () => Boolean(turn?.pending > 0),
    isHandoff: () => Boolean(turn?.handoff),
  };
}
