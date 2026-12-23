// Each live session has a serialized tool executor.
// Only human takeover (handoff 409/125) halts subsequent calls in the same turn;
// ordinary tool errors are returned to the model so it can self-correct naturally.
import { normalizeCopilotToolCall } from "./live-providers.mjs";
import { setTimeout as delay } from "node:timers/promises";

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

function compactBatchStepResults(steps) {
  if (!Array.isArray(steps)) return undefined;
  return steps.slice(0, 40).map((s) => {
    if (!s || typeof s !== "object") return s;
    const out = {};
    for (const k of ["step", "action", "ok", "ms", "url", "title", "target", "status", "handled", "accepted", "dialog", "popups", "download", "error"]) {
      if (s[k] !== undefined && s[k] !== null && s[k] !== "") out[k] = s[k];
    }
    if (s.value !== undefined) {
      const valStr = typeof s.value === "string" ? s.value : JSON.stringify(s.value);
      out.value = valStr && valStr.length > 400 ? `${valStr.slice(0, 400)}…` : s.value;
    }
    if (typeof s.text === "string" && s.text) {
      out.text = s.text.length > 400 ? `${s.text.slice(0, 400)}…` : s.text;
    }
    if (typeof s.body === "string" && s.body) {
      out.body = s.body.length > 400 ? `${s.body.slice(0, 400)}…` : s.body;
    }
    return out;
  });
}

export function receipt(result) {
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
    if (value !== undefined) browserContext[key] = value;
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
      const batchSteps = compactBatchStepResults(inner?.results ?? result?.results);
      if (batchSteps) errOut.results = batchSteps;
      return errOut;
    }
    const explicitError = String(inner?.error || result?.error || "").trim();
    const stderrTail = tailLines(rawStderr, 4, 500);
    const stdoutTail = tailLines(rawStdout, 4, 500);
    const error = (
      explicitError ||
      stderrTail ||
      stdoutTail ||
      (timedOut ? "Command timed out" : "") ||
      (exitCode !== undefined && exitCode !== 0 ? `Command failed with exit code ${exitCode}` : "") ||
      ((result?.httpStatus ?? 200) >= 400 ? `Tool request failed (HTTP ${result.httpStatus})` : "") ||
      "Missing successful tool receipt"
    ).slice(0, 500);
    const errOut = { ...browserContext, ok: false, handoff: false, error };
    if (exitCode !== undefined) errOut.exitCode = exitCode;
    if (timedOut) errOut.timedOut = true;
    const trimmedStderr = truncateTail(rawStderr, 1500);
    if (trimmedStderr) errOut.stderr = trimmedStderr;
    const trimmedStdout = truncateTail(rawStdout, 1000);
    if (trimmedStdout) errOut.stdout = trimmedStdout;
    if (inner?.dialog) errOut.dialog = inner.dialog;
    if (inner?.action === "fetch") {
      errOut.action = "fetch";
      for (const k of ["status", "statusText", "url", "contentType", "bytes", "truncated", "binary"]) {
        if (inner[k] !== undefined) errOut[k] = inner[k];
      }
      if (typeof inner.body === "string" && inner.body) {
        errOut.body = inner.body.length > 6000 ? inner.body.slice(0, 6000) + "…" : inner.body;
      }
    }
    if (inner?.action === "batch" || result?.action === "batch") {
      errOut.action = "batch";
      for (const k of ["completedSteps", "totalSteps", "succeededSteps", "failedSteps", "failedStep"]) {
        const v = inner?.[k] ?? result?.[k];
        if (Number.isInteger(v)) errOut[k] = v;
      }
      const batchSteps = compactBatchStepResults(inner?.results ?? result?.results);
      if (batchSteps) errOut.results = batchSteps;
      if (inner?.url) errOut.url = inner.url;
      if (inner?.title) errOut.title = inner.title;
    }
    return errOut;
  }
  const payload = { ...browserContext, ...inner, ok: true };
  delete payload.timing;
  // snapshot already contains numbered refs. Do not send the entire DOM twice.
  if (payload.snapshot) {
    delete payload.elements;
  } else if (Array.isArray(payload.elements)) {
    payload.elements = payload.elements.slice(0, 45).map(item => {
      if (!item || typeof item !== "object") return item;
      const compact = {};
      for (const k of ["ref", "tag", "type", "name", "value", "href", "frameIndex"]) {
        if (item[k] !== undefined && item[k] !== null && item[k] !== "") compact[k] = item[k];
      }
      return compact;
    });
  }
  if (payload.action === "batch" && Array.isArray(payload.results)) {
    payload.results = compactBatchStepResults(payload.results);
  }
  if (typeof payload.excerpt === "string" && payload.excerpt.length > 1800) {
    payload.excerpt = payload.excerpt.slice(0, 1800) + "…";
  }
  for (const key of ["snapshot", "text", "body", "stdout", "stderr"]) {
    if (typeof payload[key] === "string" && payload[key].length > 6000) payload[key] = payload[key].slice(0, 6000) + "…";
  }
  return payload;
}

export function createLiveTasks({ executeTool, emit, current, respond, log, traceTool, beforeToolTakeover = null }) {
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
          if (name === "browser" && !["open", "new_tab", "switch_tab", "batch"].includes(args.action) && !task.pinnedBrowserTab) {
            args = { ...args, observe_current: true };
          }
          output = receipt(await executeTool(name, args));
          if (!output.ok && !output.handoff && name === "browser" && observe.has(args.action) &&
              navigationRace.test(output.error)) {
            await delay(180);
            if (!valid()) return cancelled();
            retried = true;
            output = receipt(await executeTool(name, args));
          }
        }
      } catch (e) {
        output = { ok: false, error: String(e.message || e).slice(0, 500) };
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
        handoff: Boolean(output.handoff), error: output.error, url: output.url });
      state(output.ok ? "done" : "failed", output.handoff ? "人工接管中，请点击 Return to Agent" :
        output.ok ? "已执行 " + name + " · " + action + " (" + ms + " ms)" :
        "未完成 " + name + " · " + output.error);
      try {
        await respond(ev, output, { refresh: output.ok && ["browser", "desktop"].includes(name),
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
