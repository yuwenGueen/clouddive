// Each live session has a serialized executor. Transcripts can gate a reply,
// but never supply tool arguments or authorize a synthetic click/command.
import { normalizeCopilotToolCall } from "./live-providers.mjs";
import { setTimeout as delay } from "node:timers/promises";

const observe = new Set(["read", "snapshot", "tabs", "title", "url", "screenshot", "windows"]);
const navigationRace = /execution context was destroyed|cannot find context with specified id|most likely because of a navigation/i;

function expectedAction(text) {
  if (/不要|别再|不用|无需|先别|不许|禁止|暂时别|怎么|如何|为什么|解释|what if|how (?:do|can|to)|do not|don't/i.test(text)) return null;
  const request = text.trim().replace(/^(?:(?:麻烦|现在|你|请|帮我|帮忙|给我|我想让你|我需要你|我想|先|来|能否|在浏览器中|能不能|可以|试着|然后|再|去|在浏览器里|请你|please |can you |could you )[,，\s]*)+/i, "");
  if (/^(打开|访问|进入|跳转|新建标签|open\b|navigate\b|go to\b)/i.test(request)) return "open";
  if (/^(刷新|重载|refresh\b|reload\b)/i.test(request)) return "reload";
  if (/^(切到|切换|switch (?:to|tab))/i.test(request)) return "switch_tab";
  if (/^(点击|点一下|双击|click\b)/i.test(request)) return "click";
  if (/^(输入|填写|打字|type\b|fill\b)/i.test(request)) return "type";
  if (/^(搜索|搜一下|搜一搜|查一下|查询|滑动|滚动|下拉|运行|执行|关闭标签|返回上一页|按下|提交|下载|翻页|search\b|scroll\b|run\b)/i.test(request)) return "change";
  if (/^(截图|截屏|screenshot\b)/i.test(request)) return "screenshot";
  return null;
}

function matches(expected, name, action) {
  if (!expected) return true;
  if (!["browser", "desktop", "exec"].includes(name)) return false;
  if (expected === "screenshot") return action === "screenshot";
  if (observe.has(action)) return false;
  if (expected === "open") return ["open", "new_tab", "launch", "click", "switch_tab"].includes(action);
  if (expected === "click") return ["click", "double_click", "right_click"].includes(action);
  if (expected === "type") return ["type", "fill"].includes(action);
  return expected === "change" || expected === action;
}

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

export function createLiveTasks({ executeTool, emit, current, respond, retry, log, traceTool }) {
  let tail = Promise.resolve();
  const seen = new Set();
  let turn;
  function begin(text = "") {
    turn = { text, expected: expectedAction(text), modelText: "", pending: 0, actions: [], failed: false, retried: false, blocked: false };
    if (turn.expected) state("pending", "等待操作指令");
    else state("idle", "");
  }
  function state(status, message) {
    emit({ type: "task_state", state: status, message });
  }
  function transcript(chunk) {
    if (turn.ended) begin();
    turn.text = (turn.text + chunk).slice(0, 2048);
    turn.expected = expectedAction(turn.text);
    if (turn.expected && !turn.pending && !turn.actions.length) state("pending", "等待操作指令");
  }
  function modelTranscript(chunk) {
    // Some providers omit user transcription or send it after the first output.
    // A spoken claim is never evidence of execution, nor a reason to run a tool.
    turn.modelText = (turn.modelText + chunk).slice(-160);
    if (!turn.expected && !turn.unverified && !turn.pending && !turn.actions.some(a => !observe.has(a.action) && a.name !== "overlay") &&
        /(?:我(?:已经|正在|这就|马上|现在|刚刚)|已为你|已帮你|已经)(?:帮你|为你|给你)?(?:打开|点击|输入|切换|提交|刷新|执行|操作|搜索)|I(?:'ve| have| am|'m) (?:now )?(?:opened|opening|clicking|clicked|submitted|submitting)/i.test(turn.modelText)) {
      turn.unverified = true;
      state("failed", "尚未收到执行回执");
      emit({ type: "interrupted" });
    }
  }
  function missing() {
    return turn.expected && !turn.actions.some(a => matches(turn.expected, a.name, a.action));
  }
  function blockReply() {
    return Boolean(turn.pending || turn.failed || turn.blocked || turn.unverified || missing());
  }
  function complete() {
    if (turn.pending) return;
    turn.ended = true;
    if (turn.failed || turn.blocked || !missing()) return;
    if (!turn.retried && !turn.actions.some(a => !observe.has(a.action) && a.name !== "overlay")) {
      turn.retried = true;
      state("pending", "未收到操作指令，正在重新请求");
      retry();
    } else {
      turn.blocked = true;
      state("failed", "没有收到对应的执行回执，请检查页面或补充操作目标。");
    }
  }
  function enqueue(ev) {
    if (ev.id && seen.has(ev.id)) return;
    if (ev.id) seen.add(ev.id);
    const finishTrace = traceTool?.(ev);
    const task = turn;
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
        if (task.failed || task.blocked) throw new Error("Previous step failed. No further action executed.");
        emit({ type: "tool_call", id: ev.id, name, args });
        state("running", "正在执行 " + name + " · " + (args.action || args.type || "command"));
        if (name === "browser" && !["open", "new_tab", "switch_tab"].includes(args.action)) {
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
        if (!observe.has(action) && name !== "overlay") task.unverified = false;
      } else task.failed = true;
      emit({ type: "tool_result", id: ev.id, name, action, ms, ok: output.ok,
        handoff: Boolean(output.handoff), error: output.error, url: output.url });
      state(output.ok ? "done" : "failed", output.handoff ? "人工接管中，请点击 Return to Agent" :
        output.ok ? "已执行 " + name + " · " + action + " (" + ms + " ms)" :
        "未完成 " + name + " · " + output.error);
      await respond(ev, output, { refresh: output.ok && ["browser", "desktop"].includes(name),
        last: task.pending === 1, valid });
      task.pending--;
    };
    tail = tail.then(run).catch(() => {
      if (valid()) {
        task.failed = true;
        state("failed", "无法返回执行结果，请检查页面后再继续。");
      }
    });
    return tail;
  }
  begin();
  return { begin, transcript, modelTranscript, enqueue, blockReply, complete };
}
