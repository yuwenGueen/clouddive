import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createLiveDebug, failureCategory, parseLiveDebugEnabled } from "../runtime/live-debug.mjs";
import { createLiveEngine } from "../runtime/live-engine.mjs";
import { decodeWsFrames, encodeWsFrame } from "../runtime/stream.mjs";

// 1. parseLiveDebugEnabled truthy / falsy / default parsing
assert.equal(parseLiveDebugEnabled(undefined), true);
assert.equal(parseLiveDebugEnabled(null), true);
assert.equal(parseLiveDebugEnabled(""), true);
assert.equal(parseLiveDebugEnabled("1"), true);
assert.equal(parseLiveDebugEnabled("true"), true);
assert.equal(parseLiveDebugEnabled("YES"), true);
assert.equal(parseLiveDebugEnabled("On"), true);
assert.equal(parseLiveDebugEnabled(true), true);
assert.equal(parseLiveDebugEnabled("unexpected"), true);
assert.equal(parseLiveDebugEnabled("0"), false);
assert.equal(parseLiveDebugEnabled("false"), false);
assert.equal(parseLiveDebugEnabled("NO"), false);
assert.equal(parseLiveDebugEnabled("Off"), false);
assert.equal(parseLiveDebugEnabled(false), false);
assert.equal(parseLiveDebugEnabled(undefined, false), false);

// 2. Default mode (defaultEnabled: true): auto-records new sessions with full redaction,
// allows Viewer manual off/clear/export, api("off"), 600-row cap, 30m session TTL & 60m retention.
{
  let time = 10_000;
  const debug = createLiveDebug({ now: () => time, secrets: ["known-private-key"] });
  assert.equal(debug.api("status").defaultEnabled, true);
  assert.equal(debug.api("status").enabled, 0);

  const msgsA = [];
  const a = debug.attach(msg => msgsA.push(msg));
  a.provider("qwen");
  assert.equal(msgsA.at(-1).type, "debug_status");
  assert.equal(msgsA.at(-1).enabled, true);
  assert.equal(msgsA.at(-1).until, 10_000 + 30 * 60_000);
  assert.equal(debug.api("status").enabled, 1);
  assert.equal(debug.api("status").sessions, 1);

  a.begin("speech");
  a.text("user", "请点击搜索");
  a.text("model", "验证码是 1", true);
  a.text("model", "23456", true);
  const finish = a.tool({
    name: "browser",
    args: {
      action: "click",
      text: "搜索",
      url: "https://example.org/hidden-url?q=private",
      selector: 'button[id="hidden-id"]',
    },
  });
  time += 10050;
  finish(
    { ok: false, error: 'Locator.click: Timeout 10000ms exceeded.\nwaiting for locator("hidden-dom")' },
    { name: "browser", action: "click", stale: false, retried: false },
  );
  a.text("model", "已停止。known-private-");
  a.text("model", "key 13800138000 hidden@example.org");
  a.tool({ name: "browser", args: { action: "type", value: "hidden-value", text: "hidden-text" } });
  const finishExecOk = a.tool({ name: "exec", args: { command: "npm install -g larkcli\necho second-line" } });
  finishExecOk(
    {
      ok: false,
      exitCode: 1,
      error: "npm error 404 Not Found - GET https://registry.npmjs.org/larkcli",
      stderr: "npm warn deprecated foo\nnpm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/larkcli",
    },
    { name: "exec", action: "command", stale: false, retried: false },
  );
  const finishExecSecret = a.tool({
    name: "exec",
    args: { command: 'FOO=hidden-env curl -H "Authorization: Bearer hidden-tok" https://example.org/secret' },
  });
  finishExecSecret(
    {
      ok: false,
      exitCode: 127,
      error: "auth failed password=hidden-pass",
      stderr: "fatal: token=known-private-key password=hidden-pass",
    },
    { name: "exec", action: "command", stale: false, retried: false },
  );
  a.tool({ name: "exec", args: { command: "API_KEY=hidden-key npm test" } });
  a.tool({ name: "web_search", args: { query: "lark-cli install", limit: 6 } });
  a.tool({ name: "web_search", args: { query: "password=hidden-pwd known-private-key", limit: 4 } });
  a.error("Authorization: Bearer hidden-auth");
  a.message("export");

  const exported = msgsA.at(-1);
  assert.equal(exported.type, "debug_export");
  assert.deepEqual(exported.rows, debug.api("show", exported.session).rows);
  assert.equal(debug.api("show", exported.session).defaultEnabled, true);
  assert.doesNotMatch(JSON.stringify(exported.rows), /hidden|known-private|123456|13800138000|second-line/);
  assert.equal(exported.rows.find(r => r.event === "user").text, "请点击搜索");
  assert.equal(exported.rows.find(r => r.event === "model").blocked, true);
  const result = exported.rows.find(r => r.event === "tool_result" && r.name === "browser");
  assert.equal(result.call, exported.rows.find(r => r.event === "tool_call" && r.name === "browser").call);
  assert.equal(result.category, "locator_timeout");
  assert.equal(result.ms, 10050);
  assert.equal(result.timeoutMs, 10000);
  assert.ok(result.errorSummary && !result.errorSummary.includes("hidden"));
  const execCalls = exported.rows.filter(r => r.event === "tool_call" && r.name === "exec");
  assert.equal(execCalls[0].args.cmdSummary, "npm install -g larkcli");
  assert.equal(execCalls[1].args.cmdSummary, "[已隐藏]");
  assert.equal(execCalls[2].args.cmdSummary, "[已隐藏]");
  const searchCalls = exported.rows.filter(r => r.event === "tool_call" && r.name === "web_search");
  assert.deepEqual(searchCalls[0].args, { query: "lark-cli install", limit: 6 });
  assert.deepEqual(searchCalls[1].args, { query: "[已隐藏]", limit: 4 });
  const execResults = exported.rows.filter(r => r.event === "tool_result" && r.name === "exec");
  assert.equal(execResults[0].exitCode, 1);
  assert.equal(execResults[0].errorSummary, "npm error 404 Not Found - GET [URL]");
  assert.equal(execResults[1].exitCode, 127);
  assert.equal(execResults[1].errorSummary, "[已隐藏]");
  assert.equal(failureCategory("type requires a 'value' string."), "missing_value");

  // Second concurrent session also auto-enables when defaultEnabled is true
  const msgsB = [];
  const b = debug.attach(msg => msgsB.push(msg));
  b.provider("glm");
  assert.equal(msgsB.at(-1).enabled, true);
  assert.equal(debug.api("status").enabled, 2);
  assert.equal(debug.api("on").ok, false);

  // Viewer manual toggle off stops recording for that session (even across provider switch)
  const lateAfterOff = a.tool({ name: "browser", args: { action: "click" } });
  a.message("off");
  assert.equal(msgsA.at(-1).type, "debug_status");
  assert.equal(msgsA.at(-1).enabled, false);
  assert.equal(msgsA.at(-1).until, 0);
  a.text("user", "关闭后不应记录");
  assert.equal(a.tool({ name: "browser", args: { action: "click" } }), undefined);
  lateAfterOff({ ok: true }, { name: "browser", action: "click" });
  a.provider("gemini");
  assert.equal(msgsA.at(-1).enabled, false);
  assert.doesNotMatch(JSON.stringify(debug.api("show", exported.session).rows), /关闭后不应记录/);

  // Viewer clear only clears its own session
  a.message("clear");
  assert.equal(msgsA.at(-1).type, "debug_cleared");
  assert.deepEqual(debug.api("show", exported.session).rows, []);
  assert.ok(debug.api("show").rows.length > 0);

  // api("off") stops currently active session(s) and clears nextUntil
  const offRes = debug.api("off");
  assert.equal(offRes.ok, true);
  assert.equal(offRes.defaultEnabled, true);
  assert.equal(offRes.enabled, 0);
  assert.equal(offRes.armed, false);
  assert.equal(msgsB.at(-1).enabled, false);
  b.text("user", "接口关闭后不应记录");
  assert.doesNotMatch(JSON.stringify(debug.api("show").rows), /接口关闭后不应记录/);

  // Re-enable in viewer, verify 600-entry ring buffer cap, 30m session expiry & 60m retention
  b.message("on");
  assert.equal(msgsB.at(-1).enabled, true);
  for (let i = 0; i < 610; i++) b.record("ready");
  assert.equal(debug.api("show", "", 999).rows.length, 600);
  time += 30 * 60_000;
  b.text("user", "过期");
  assert.equal(debug.api("status").enabled, 0);
  assert.equal(msgsB.at(-1).enabled, false);
  time += 30 * 60_000;
  assert.equal(debug.api("show").entries, 0);

  a.close();
  b.close();
  debug.shutdown();
}

// 3. Explicit defaultEnabled: false preserves original opt-in behavior
{
  let time = 1_000;
  const debug = createLiveDebug({ now: () => time, secrets: ["known-private-key"], defaultEnabled: false });
  assert.equal(debug.api("status").defaultEnabled, false);
  const messages = [];
  const first = debug.attach(msg => messages.push(msg));
  first.provider("qwen");
  assert.equal(messages.at(-1).enabled, false);
  first.text("user", "未开启");
  first.record("turn_complete");
  assert.equal(debug.api("show").rows.length, 0);
  assert.equal(first.tool({ name: "browser" }), undefined);
  first.close();

  const armed = debug.api("on");
  assert.equal(armed.armed, true);
  assert.equal(armed.defaultEnabled, false);
  const a = debug.attach(msg => messages.push(msg));
  a.provider("qwen");
  assert.equal(messages.at(-1).enabled, true);
  const b = debug.attach(msg => messages.push(msg));
  b.provider("glm");
  assert.equal(messages.at(-1).enabled, false);
  assert.equal(debug.api("on").ok, false);

  a.begin("speech");
  a.text("user", "请点击搜索");
  a.record("turn_complete");
  a.message("export");
  const { rows, session } = messages.at(-1);
  assert.deepEqual(rows, debug.api("show", session).rows);
  assert.doesNotMatch(JSON.stringify(rows), /未开启/);
  assert.equal(rows.find(r => r.event === "user").text, "请点击搜索");

  b.message("export");
  assert.deepEqual(messages.at(-1).rows, []);
  b.message("on");
  b.record("ready");
  const late = a.tool({ name: "browser", args: { action: "click" } });
  a.message("clear");
  late({ ok: true }, { name: "browser", action: "click" });
  assert.deepEqual(debug.api("show", session).rows, []);
  assert.ok(debug.api("show").rows.length);

  for (let i = 0; i < 610; i++) b.record("ready");
  assert.equal(debug.api("show", "", 999).rows.length, 600);
  time += 30 * 60_000;
  b.text("user", "过期");
  assert.equal(debug.api("status").enabled, 0);
  assert.equal(messages.at(-1).enabled, false);
  time += 30 * 60_000;
  assert.equal(debug.api("show").entries, 0);

  a.close();
  b.close();
  // Verify api("off") clears armed nextUntil when no session is online
  assert.equal(debug.api("on").armed, true);
  assert.equal(debug.api("off").armed, false);
  debug.shutdown();
}

// 4. live-engine.mjs resolves CLOUDDIVE_LIVE_DEBUG (default enabled, CLOUDDIVE_LIVE_DEBUG=0 disables)
{
  function makeMockHarness(env) {
    const events = [];
    const client = Object.assign(new EventEmitter(), {
      destroyed: false,
      setNoDelay() {},
      destroy() { this.destroyed = true; },
      write(chunk) {
        if (typeof chunk === "string") return;
        for (const f of decodeWsFrames(chunk).frames) {
          if (f.opcode === 1) events.push(JSON.parse(f.payload.toString("utf8")));
        }
      },
    });
    const engine = createLiveEngine({
      env,
      heartbeatIntervalMs: 0,
      wsConnector() {
        return Object.assign(new EventEmitter(), {
          readyState: 1,
          send() {},
          close() {},
        });
      },
      executeTool: async () => ({ exitCode: 0, result: { ok: true } }),
    });
    engine.handleUpgrade({ url: "/viewer/live?provider=qwen", headers: { "sec-websocket-key": "mock" } }, client);
    return { engine, client, events };
  }

  // Default (unset CLOUDDIVE_LIVE_DEBUG) -> defaultEnabled=true, auto-records on connect
  const def = makeMockHarness({ DASHSCOPE_API_KEY: "secret-dash-token" });
  assert.equal(def.engine.debugApi("status").defaultEnabled, true);
  assert.equal(def.engine.debugApi("status").enabled, 1);
  assert.equal(def.events.find(e => e.type === "debug_status")?.enabled, true);
  assert.ok(def.engine.debugApi("show").rows.some(r => r.event === "connect" && r.provider === "qwen"));
  const offState = def.engine.debugApi("off");
  assert.equal(offState.enabled, 0);
  assert.equal(offState.defaultEnabled, true);
  assert.equal(def.events.filter(e => e.type === "debug_status").at(-1)?.enabled, false);
  def.engine.shutdown();

  // Explicit CLOUDDIVE_LIVE_DEBUG=0 -> defaultEnabled=false, does not record until turned on
  for (const offVal of ["0", "false", "no", "off"]) {
    const off = makeMockHarness({ DASHSCOPE_API_KEY: "secret-dash-token", CLOUDDIVE_LIVE_DEBUG: offVal });
    assert.equal(off.engine.debugApi("status").defaultEnabled, false, `expected false for ${offVal}`);
    assert.equal(off.engine.debugApi("status").enabled, 0);
    assert.equal(off.events.find(e => e.type === "debug_status")?.enabled, false);
    assert.equal(off.engine.debugApi("show").rows.length, 0);
    // Viewer can still manually enable when default is off
    off.client.emit("data", encodeWsFrame(1, JSON.stringify({ type: "debug", action: "on" })));
    assert.equal(off.engine.debugApi("status").enabled, 1);
    assert.equal(off.events.filter(e => e.type === "debug_status").at(-1)?.enabled, true);
    off.engine.shutdown();
  }
}

// 5. Viewer UI debug_status sync, manual uncheck, clear, and calm non-warning note styling
{
  const { readFileSync } = await import("node:fs");
  const { createVoiceSession } = await import("../runtime/live-audio.mjs");
  const elements = new Map();
  globalThis.document = Object.assign(new EventTarget(), {
    hidden: false,
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, { style: {}, hidden: false, disabled: true, checked: false, textContent: "", replaceChildren() {}, add() {} });
      return elements.get(id);
    },
  });
  globalThis.window = Object.assign(new EventTarget(), {});
  globalThis.WebSocket = { OPEN: 1 };
  const sent = [];
  const ws = { readyState: 1, send(payload) { sent.push(JSON.parse(payload)); } };
  const voice = createVoiceSession({ socket: () => ws, status: {}, indicator: {} });

  const toggle = document.getElementById("debugToggle");
  const exportBtn = document.getElementById("debugExport");
  const clearBtn = document.getElementById("debugClear");
  const note = document.getElementById("voiceDebugNote");

  voice.handle({ type: "debug_status", enabled: true, until: Date.now() + 60_000, session: "s-ui" });
  assert.equal(toggle.disabled, false);
  assert.equal(exportBtn.disabled, false);
  assert.equal(clearBtn.disabled, false);
  assert.equal(toggle.checked, true);
  assert.match(note.textContent, /内存脱敏记录/);
  assert.match(note.textContent, /取消勾选可关闭/);

  // User unchecks #debugToggle -> sends debug off -> server confirms disabled
  toggle.checked = false;
  toggle.onchange();
  assert.equal(toggle.disabled, true);
  assert.deepEqual(sent.at(-1), { type: "debug", action: "off" });
  voice.handle({ type: "debug_status", enabled: false, until: 0, session: "s-ui" });
  assert.equal(toggle.disabled, false);
  assert.equal(toggle.checked, false);
  assert.equal(note.textContent, "");

  // Clear button works and displays calm feedback
  clearBtn.onclick();
  assert.deepEqual(sent.at(-1), { type: "debug", action: "clear" });
  voice.handle({ type: "debug_cleared" });
  assert.match(note.textContent, /本次记录已清空/);

  // Ensure both viewer.html and live/index.html style #voiceDebugNote calmly (not amber warning #fcd34d)
  for (const rel of ["../runtime/viewer.html", "../live/index.html"]) {
    const html = readFileSync(new URL(rel, import.meta.url), "utf8");
    const m = html.match(/#voiceDebugNote:not\(:empty\)\s*\{[^}]*\}/);
    assert.ok(m, `missing #voiceDebugNote CSS in ${rel}`);
    assert.doesNotMatch(m[0], /#fcd34d/i);
    assert.match(m[0], /#94a3b8/i);
  }
}

console.log("PASS test_live_debug.mjs");
