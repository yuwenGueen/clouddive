// Each live session has a serialized tool executor.
// Only human takeover (handoff 409/125) halts subsequent calls in the same turn;
// ordinary tool errors are returned to the model so it can self-correct naturally.
import { normalizeCopilotToolCall } from "./live-providers.mjs";
import { setTimeout as delay } from "node:timers/promises";

const observe = new Set(["read", "snapshot", "tabs", "title", "url", "screenshot", "windows"]);
const navigationRace = /execution context was destroyed|cannot find context with specified id|most likely because of a navigation/i;

function receipt(result) {
  const inner = result?.result && typeof result.result === "object" ? result.result : result;
  const handoff = Boolean(result?.handoff || result?.httpStatus === 409 || result?.exitCode === 125);
  const ok = !handoff && (result?.httpStatus ?? 200) < 400 && (result?.exitCode ?? 0) === 0 &&
    result?.ok !== false && inner?.ok !== false && !inner?.error && !result?.error &&
    (inner?.ok === true || result?.ok === true || result?.exitCode === 0);
  if (!ok) return {
    ok: false, handoff,
    error: handoff ? "Human currently holds desktop control (409/125). Wait for Return to Agent." :
      String(inner?.error || result?.error || "Missing successful tool receipt").slice(0, 500),
  };
  const payload = { ...inner, ok: true };
  delete payload.timing;
  // snapshot already contains numbered refs. Do not send the entire DOM twice.
  if (payload.snapshot) delete payload.elements;
  for (const key of ["snapshot", "text", "stdout", "stderr"]) {
    if (typeof payload[key] === "string" && payload[key].length > 6000) payload[key] = payload[key].slice(0, 6000) + "…";
  }
  return payload;
}

export function createLiveTasks({ executeTool, emit, current, respond, log, traceTool }) {
  let tail = Promise.resolve();
  const seen = new Set();
  let turn;
  function begin(text = "") {
    turn = { text, pending: 0, actions: [], handoff: false, ended: false, pinnedBrowserTab: false };
    state("idle", "");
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
          emit({ type: "tool_call", id: ev.id, name, args });
          state("running", "正在执行 " + name + " · " + (args.action || args.type || "command"));
          if (name === "browser" && !["open", "new_tab", "switch_tab"].includes(args.action) && !task.pinnedBrowserTab) {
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
      const action = args.action || args.type || "command";
      const ms = Date.now() - start;
      finishTrace?.(output, { name, action, stale: !valid(), retried });
      log({ name, action, ms, ok: output.ok, handoff: Boolean(output.handoff) });
      if (!valid()) return;
      if (output.ok) {
        task.actions.push({ name, action });
        if (name === "browser" && ["open", "new_tab", "switch_tab"].includes(action)) {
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
  return { begin, transcript, enqueue, complete };
}
