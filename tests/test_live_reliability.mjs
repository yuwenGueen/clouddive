import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { connect as netConnect } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  Playback,
  Resampler,
  VOICE_RECONNECT_DELAYS_MS,
  createVoiceReconnectController,
  isNonRecoverableVoiceReason,
  microphoneOptions,
} from "../runtime/live-audio.mjs";
import { createControlHub } from "../runtime/control-hub.mjs";
import {
  DEFAULT_HEARTBEAT_MISSED_LIMIT,
  DEFAULT_MAX_RECOVERY_ATTEMPTS,
  RECOVERABLE_UPSTREAM_CLOSE_CODES,
  computeRecoveryDelayMs,
  createLiveEngine,
  isNonRecoverableUpstreamError,
  looksLikeUnfulfilledActionPromise,
  safeDiagnostic,
  validVisionFrame,
} from "../runtime/live-engine.mjs";
import {
  buildToolResponseMessage,
  PROVIDER_ADAPTERS,
  sanitizeOutboundToolReceipt,
  sanitizeSensitiveUrl,
  sanitizeSnapshotText,
} from "../runtime/live-providers.mjs";
import { createLiveTasks, receipt } from "../runtime/live-tasks.mjs";
import { decodeWsFrames, encodeWsFrame } from "../runtime/stream.mjs";

const devices = ["Default - MacBook Air Microphone", "iPhone Microphone", "USB mic", "MacBook Air Microphone"]
  .map((label, i) => ({ deviceId: i ? String(i) : "default", kind: "audioinput", label }));
assert.equal(microphoneOptions(devices, true, "1").id, "3");
assert.equal(microphoneOptions(devices, true, "2").id, "2");
assert.equal(microphoneOptions(devices.slice(0, 3), true).id, "");
assert.equal(microphoneOptions([{ label: "", deviceId: "0", kind: "audioinput" }], true).id, "");
assert.equal(microphoneOptions(devices, false).inputs.length, 3);
for (const hz of [44100, 48000]) {
  const resampler = new Resampler(hz, 16000);
  let emitted = 0;
  for (let i = 0; i < hz; i += 128) emitted += resampler.convert(new Float32Array(Math.min(128, hz - i))).length;
  assert.ok(Math.abs(emitted - 16000) <= 1);
}
const starts = [];
const ctx = {
  createBuffer: (_, n, rate) => ({ duration: n / rate, getChannelData: () => new Float32Array(n) }),
  createBufferSource: () => ({ start(t) { starts.push(Math.round(t * 1000)); }, stop() {}, connect() {} }),
};
const player = new Playback();
for (const t of [0, 100, 270, 371, 580]) {
  ctx.currentTime = t / 1000;
  player.play(ctx, Buffer.alloc(4800).toString("base64"), 24000);
}
assert.deepEqual(starts.slice(0, 4), [120, 220, 320, 420]);
assert.equal(player.underruns, 1);
assert.ok(player.target > 0.12);
player.stop();
assert.equal(player.sources.size, 0);

for (const id of ["qwen", "glm", "custom", "openai"]) assert.equal(PROVIDER_ADAPTERS[id].buildAudioEndMessage(), null);
assert.equal(PROVIDER_ADAPTERS.gemini.buildAudioEndMessage().realtimeInput.audioStreamEnd, true);
assert.equal(validVisionFrame("RkFLRUpQRUc="), false);
assert.equal(validVisionFrame("/9j/" + "A".repeat(262144)), false);
assert.ok(!safeDiagnostic('Bearer abcdefg api_key="secret1" token=secret2 https://test/?key=secret3').includes("secret"));

const events = [], peers = [], calls = [];
const client = Object.assign(new EventEmitter(), {
  setNoDelay() {}, destroy() {},
  write(frame) {
    if (Buffer.isBuffer(frame)) events.push(JSON.parse(decodeWsFrames(frame).frames[0].payload));
  },
});
let failFirstClick = true;
const engine = createLiveEngine({
  env: { DASHSCOPE_API_KEY: "dummy" },
  wsConnector() {
    const sent = [];
    const peer = Object.assign(new EventEmitter(), {
      readyState: 1, sent, send(s) { sent.push(JSON.parse(s)); }, close() {},
      deliver(msg) { this.emit("message", JSON.stringify(msg)); },
    });
    peers.push(peer);
    return peer;
  },
  executeTool: async (name, args) => {
    calls.push(args.action);
    if (args.action === "click" && failFirstClick) {
      failFirstClick = false;
      return { exitCode: 1, result: { ok: false, error: "Locator.wait_for: Timeout 3500ms exceeded" } };
    }
    return { exitCode: 0, result: { ok: true, url: args.url } };
  },
});
assert.equal(engine.debugApi("on").armed, true);
engine.handleUpgrade({ url: "/viewer/live?provider=qwen", headers: { "sec-websocket-key": "mock" } }, client);
const input = msg => client.emit("data", encodeWsFrame(1, JSON.stringify(msg)));
const peer = peers[0];
peer.emit("open");
peer.deliver({ type: "session.created" });
assert.ok(!events.some(e => e.type === "ready"));
peer.deliver({ type: "session.updated" });
assert.ok(events.some(e => e.type === "ready"));
input({ type: "audio_end" });
assert.ok(!peer.sent.some(e => e.type === "input_audio_buffer.commit"));
input({ type: "frame", data: "bad", force: true });
assert.ok(!peer.sent.some(e => e.type === "input_image_buffer.append"));

// Normal spoken replies and multi-step self-correction are never silenced or auto-interrupted.
peer.deliver({ type: "input_audio_buffer.speech_started" });
peer.deliver({ type: "conversation.item.input_audio_transcription.completed", transcript: "当前页面是什么" });
peer.deliver({ type: "response.audio_transcript.delta", delta: "当前页面是空白主页，需要我点哪里吗？" });
peer.deliver({ type: "response.audio.delta", delta: "AAAA" });
peer.deliver({ type: "response.done" });
assert.ok(events.some(e => e.type === "audio" && e.data === "AAAA"));
assert.ok(events.some(e => e.type === "transcript" && e.role === "model" && e.text === "当前页面是空白主页，需要我点哪里吗？"));
assert.equal(events.filter(e => e.type === "interrupted").length, 1);
assert.equal(peer.sent.filter(m => m.type === "response.create").length, 0);

// Tool failure still triggers response.create so the model can recover with snapshot -> open in the SAME turn.
const failedClick = {
  type: "function_call", name: "browser", call_id: "click-fail-1",
  arguments: JSON.stringify({ action: "click", selector: "#missing" }),
};
peer.deliver({ type: "response.created" });
peer.deliver({ type: "response.output_item.done", item: failedClick });
await delay(5);
// While responseActive is true, response.create is queued until response.done.
assert.equal(peer.sent.filter(m => m.type === "conversation.item.create" && m.item?.call_id === "click-fail-1").length, 1);
assert.equal(peer.sent.filter(m => m.type === "response.create").length, 0);
peer.deliver({ type: "response.done" });
assert.equal(peer.sent.filter(m => m.type === "response.create").length, 1);
assert.equal(events.filter(e => e.type === "tool_result" && !e.ok).length, 1);

// Model recovers in the SAME turn: runs snapshot + open (and duplicate output_item.done is deduplicated).
const recoverSnap = {
  type: "function_call", name: "browser", call_id: "snap-1",
  arguments: JSON.stringify({ action: "snapshot" }),
};
const recoverOpen = {
  type: "function_call", name: "browser", call_id: "open-1",
  arguments: JSON.stringify({ action: "open", url: "https://example.org" }),
};
peer.deliver({ type: "response.done", response: { output: [recoverSnap, recoverOpen] } });
peer.deliver({ type: "response.output_item.done", item: recoverOpen });
await delay(10);
assert.deepEqual(calls, ["click", "snapshot", "open"]);
assert.equal(events.filter(e => e.type === "tool_result" && e.ok).length, 2);
// Batched calls (snap-1 + open-1) emit only ONE combined response.create on the last call.
assert.equal(peer.sent.filter(m => m.type === "response.create").length, 2);
peer.deliver({ type: "response.audio.delta", delta: "BBBB" });
assert.equal(events.at(-1).type, "audio");

// 300s idle -> sleeping -> wake on text/resume -> broken image auto-reconnect
peer.emit("close", { code: 1007, reason: "Your session was closed because no response was generated for 300 seconds." });
assert.equal(events.at(-1).type, "sleeping");
input({ type: "audio", data: "AAAA" });
assert.equal(peers.length, 1);
input({ type: "text", text: "你好" });
input({ type: "resume" });
assert.equal(peers.length, 2);
peers[1].emit("open");
peers[1].deliver({ type: "session.updated" });
assert.equal(peers[1].sent.filter(m => m.item?.content?.[0]?.text === "你好").length, 1);
peers[1].emit("close", { code: 1007, reason: "broken data stream when reading image file" });
assert.equal(events.at(-1).type, "reconnecting");
await delay(560);
assert.equal(peers.length, 3);
const trace = engine.debugApi("show").rows;
assert.ok(trace.some(r => r.event === "user" && r.text === "当前页面是什么"));
assert.ok(trace.some(r => r.event === "model" && !r.blocked && r.text === "当前页面是空白主页，需要我点哪里吗？"));
assert.equal(trace.filter(r => r.event === "tool_call").length, 3);
assert.ok(trace.some(r => r.event === "tool_result" && !r.ok && r.action === "click" && r.category === "locator_timeout"));
assert.ok(trace.some(r => r.event === "tool_result" && r.ok && r.action === "open" && r.turn === 1));
assert.ok(!JSON.stringify(trace).includes("AAAA"));
input({ type: "debug", action: "off" });
assert.equal(events.at(-1).enabled, false);
input({ type: "debug", action: "clear" });
assert.equal(engine.debugApi("show").entries, 0);
engine.shutdown();

// Serialized task queue:
// 1) navigationRace retries read-only observe once;
// 2) ordinary tool failure does NOT block subsequent calls in the same turn;
// 3) handoff (409/125) DOES stop subsequent calls in the same turn.
{
  const results = [], executed = [], responded = [];
  const queue = createLiveTasks({
    current: () => true,
    emit: msg => results.push(msg),
    log() {},
    async respond(ev, output, meta) { responded.push({ id: ev.id, ok: output.ok, handoff: Boolean(output.handoff), last: meta.last }); },
    async executeTool(name, args) {
      executed.push(args.action);
      await delay(5);
      if (executed.length === 1) return { exitCode: 1, result: { ok: false, error: "Execution context was destroyed" } };
      if (executed.length === 2) return { ok: true };
      if (args.action === "click") return { exitCode: 1, result: { ok: false, error: "Locator.wait_for: Timeout 3500ms exceeded" } };
      return { ok: true };
    },
  });
  await Promise.all(["snapshot", "click", "type"].map((action, idx) =>
    queue.enqueue({ name: "browser", id: `${action}-${idx}`, args: action === "type" ? { action, value: "hi" } : { action } })));
  assert.deepEqual(executed, ["snapshot", "snapshot", "click", "type"]);
  assert.deepEqual(results.filter(e => e.type === "tool_result").map(e => e.ok), [true, false, true]);
  assert.deepEqual(responded.map(r => r.last), [false, false, true]);
  queue.complete();

  // Handoff 409/125 halts subsequent calls in the same turn without invoking executeTool again.
  const handoffExecuted = [], handoffResults = [];
  const handoffQueue = createLiveTasks({
    current: () => true,
    emit: msg => handoffResults.push(msg),
    log() {},
    async respond() {},
    async executeTool(name, args) {
      handoffExecuted.push(args.action);
      return { httpStatus: 409, exitCode: 125, handoff: true, result: { ok: false, handoff: true } };
    },
  });
  await Promise.all([
    handoffQueue.enqueue({ name: "browser", id: "h-1", args: { action: "click", ref: 1 } }),
    handoffQueue.enqueue({ name: "browser", id: "h-2", args: { action: "type", value: "blocked" } }),
  ]);
  assert.deepEqual(handoffExecuted, ["click"]);
  const trs = handoffResults.filter(e => e.type === "tool_result");
  assert.equal(trs.length, 2);
  assert.equal(trs[0].handoff, true);
  assert.equal(trs[1].handoff, true);
  assert.equal(handoffQueue.isHandoff(), true);
  assert.equal(handoffQueue.hasPending(), false);

  // receipt() preserves real exec stderr, stdout, and exitCode instead of "Missing successful tool receipt"
  {
    const npmErr = receipt({
      exitCode: 1,
      stdout: "resolving larkcli...\n",
      stderr: "npm warn deprecated demo\nnpm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/larkcli\n",
      timedOut: false,
    });
    assert.equal(npmErr.ok, false);
    assert.equal(npmErr.handoff, false);
    assert.equal(npmErr.exitCode, 1);
    assert.doesNotMatch(npmErr.error, /Missing successful tool receipt/);
    assert.match(npmErr.error, /E404/);
    assert.match(npmErr.error, /404 Not Found/);
    assert.match(npmErr.stderr, /npm error 404 Not Found/);
    assert.equal(npmErr.stdout, "resolving larkcli...");

    // Large stderr/stdout are tail-truncated to 1500 / 1000 chars
    const longErr = receipt({
      exitCode: 2,
      stderr: "A".repeat(2000) + "ROOT_CAUSE_TAIL",
      stdout: "B".repeat(1500) + "STDOUT_TAIL",
    });
    assert.equal(longErr.exitCode, 2);
    assert.ok(longErr.stderr.length <= 1500 && longErr.stderr.endsWith("ROOT_CAUSE_TAIL"));
    assert.ok(longErr.stdout.length <= 1000 && longErr.stdout.endsWith("STDOUT_TAIL"));

    // Empty stderr falls back to stdout tail, then exitCode message
    const stdoutOnly = receipt({ exitCode: 127, stderr: "", stdout: "bash: larkcli: command not found\n" });
    assert.equal(stdoutOnly.exitCode, 127);
    assert.match(stdoutOnly.error, /command not found/);

    const codeOnly = receipt({ exitCode: 126, stderr: "", stdout: "" });
    assert.equal(codeOnly.exitCode, 126);
    assert.equal(codeOnly.error, "Command failed with exit code 126");

    const timedOutExec = receipt({ exitCode: 124, timedOut: true, stderr: "", stdout: "" });
    assert.equal(timedOutExec.ok, false);
    assert.equal(timedOutExec.timedOut, true);
    assert.equal(timedOutExec.exitCode, 124);
    assert.equal(timedOutExec.error, "Command timed out");

    // Browser action with compact excerpt + elements preserves both (capped to 1800 chars / 45 items, rect stripped)
    const manyElements = Array.from({ length: 50 }, (_, i) => ({
      ref: i + 1,
      tag: "button",
      name: `Btn ${i + 1}`,
      rect: { x: 1, y: 2, w: 30, h: 20 },
      inViewport: true,
    }));
    const ctxReceipt = receipt({
      exitCode: 0,
      result: {
        ok: true,
        action: "open",
        url: "https://example.com",
        title: "Example",
        excerpt: "E".repeat(2200),
        elements: manyElements,
      },
    });
    assert.equal(ctxReceipt.ok, true);
    assert.equal(ctxReceipt.excerpt.length, 1801);
    assert.ok(ctxReceipt.excerpt.endsWith("…"));
    assert.equal(ctxReceipt.elements.length, 45);
    assert.equal(ctxReceipt.elements.at(-1).ref, 45);
    assert.deepEqual(ctxReceipt.elements[0], { ref: 1, tag: "button", name: "Btn 1" });
    assert.equal("rect" in ctxReceipt.elements[0], false);

    // Snapshot still drops duplicate elements array
    const snapReceipt = receipt({
      exitCode: 0,
      result: { ok: true, action: "snapshot", snapshot: "[1] <button>Go</button>", elements: manyElements },
    });
    assert.equal("elements" in snapReceipt, false);
  }

  // looksLikeUnfulfilledActionPromise positive & negative coverage
  {
    const positives = [
      "明白了，我这就去搜一下",
      "哦，是 larkcli 啊，我这就去搜",
      "我换个方式再试一次",
      "好，我这就用 sudo 再试一次安装",
      "我这就执行命令，装好后告诉你进度",
      "好的，我马上帮你打开设置",
      "现在就去查一下这个文档",
      "我来帮你安装一下",
      "刚才安装失败，我换种方式再试一下",
      "Let me search for that right now.",
      "I'll run the command for you now.",
      "Retrying with a different approach.",
    ];
    for (const s of positives) {
      assert.equal(looksLikeUnfulfilledActionPromise(s), true, `expected positive match for: ${s}`);
    }

    const negatives = [
      "",
      "好的",
      "明白了，需要我这就帮你搜索吗？",
      "要不要我这就帮你打开？",
      "我这就去搜，请问你要哪个版本？",
      "请确认一下是否需要安装这个包",
      "请把链接发我，我再帮你看",
      "请告诉我你要安装的包名",
      "当前页面需要扫码登录，等你操作完点击 Return to Agent",
      "已移交控制权，请你先完成登录",
      "抱歉，工具不可用，无法执行该命令。",
      "已经帮你打开好了，现在可以看到首页。",
      "我刚帮你查过了，当前没有新消息。",
      "Should I run that install command now?",
      "I cannot install that because the tool is unavailable.",
      "I have already opened the page for you.",
      "Waiting for you to sign in and return control.",
    ];
    for (const s of negatives) {
      assert.equal(looksLikeUnfulfilledActionPromise(s), false, `expected negative match for: ${s}`);
    }
  }

  // Anti-empty-promise auto-nudge in live-engine.mjs:
  // 1) Qwen verbal promise with 0 tool_call -> triggers exactly 1 action_nudge (capped at 1, never loops)
  // 2) Turn with real tool_call -> no nudge
  // 3) Turn after handoff (409/125) -> no nudge
  {
    const nudgeEvents = [];
    const nudgePeers = [];
    let forceHandoff = false;
    const nudgeClient = Object.assign(new EventEmitter(), {
      destroyed: false,
      setNoDelay() {},
      destroy() { this.destroyed = true; },
      write(chunk) {
        if (typeof chunk === "string") return;
        for (const f of decodeWsFrames(chunk).frames) {
          if (f.opcode === 1) nudgeEvents.push(JSON.parse(f.payload.toString("utf8")));
        }
      },
    });
    const nudgeEngine = createLiveEngine({
      env: { DASHSCOPE_API_KEY: "dummy-nudge" },
      heartbeatIntervalMs: 0,
      wsConnector() {
        const sent = [];
        const p = Object.assign(new EventEmitter(), {
          readyState: 1,
          sent,
          send(s) { sent.push(JSON.parse(s)); },
          close() {},
          deliver(msg) { this.emit("message", JSON.stringify(msg)); },
        });
        nudgePeers.push(p);
        return p;
      },
      executeTool: async (_name, args) => {
        if (forceHandoff) {
          return { httpStatus: 409, exitCode: 125, handoff: true, result: { ok: false, handoff: true } };
        }
        return { exitCode: 0, result: { ok: true, action: args.action } };
      },
    });
    nudgeEngine.handleUpgrade({ url: "/viewer/live?provider=qwen", headers: { "sec-websocket-key": "nudge" } }, nudgeClient);
    const p = nudgePeers[0];
    p.emit("open");
    p.deliver({ type: "session.updated" });

    // Case 1: Model makes empty promise -> auto-nudged ONCE; second empty promise in same user turn does NOT loop.
    p.deliver({ type: "input_audio_buffer.speech_started" });
    p.deliver({ type: "conversation.item.input_audio_transcription.completed", transcript: "帮我搜一下 larkcli 怎么装" });
    p.deliver({ type: "response.audio_transcript.delta", delta: "明白了，我这就去搜一下" });
    p.deliver({ type: "response.done" });
    const firstNudgeMsgs = p.sent.filter(m => m.type === "conversation.item.create" && m.item?.content?.[0]?.text?.includes("[系统纠偏]"));
    assert.equal(firstNudgeMsgs.length, 1);
    assert.equal(p.sent.filter(m => m.type === "response.create").length, 1);
    assert.ok(nudgeEvents.some(e => e.type === "task_state" && e.state === "running" && e.message.includes("自动催促")));
    assert.equal(nudgeEngine.debugApi("show").rows.filter(r => r.event === "action_nudge").length, 1);

    // Model STILL fails to call a tool and makes another verbal promise -> hard cap prevents a 2nd nudge!
    p.deliver({ type: "response.audio_transcript.delta", delta: "我换个方式再试一次" });
    p.deliver({ type: "response.done" });
    assert.equal(
      p.sent.filter(m => m.type === "conversation.item.create" && m.item?.content?.[0]?.text?.includes("[系统纠偏]")).length,
      1,
      "action_nudge must be capped at 1 per user turn to prevent infinite loops",
    );
    assert.equal(nudgeEngine.debugApi("show").rows.filter(r => r.event === "action_nudge").length, 1);

    // Case 2: Fresh turn where model makes a real tool_call alongside verbal promise -> NO nudge.
    p.deliver({ type: "input_audio_buffer.speech_started" });
    p.deliver({ type: "conversation.item.input_audio_transcription.completed", transcript: "帮我打开 bing" });
    p.deliver({ type: "response.created" });
    p.deliver({ type: "response.audio_transcript.delta", delta: "我这就帮你打开" });
    p.deliver({
      type: "response.output_item.done",
      item: { type: "function_call", name: "browser", call_id: "c-real-1", arguments: JSON.stringify({ action: "open", url: "https://cn.bing.com" }) },
    });
    await delay(10);
    p.deliver({ type: "response.done" });
    await delay(10);
    assert.equal(nudgeEngine.debugApi("show").rows.filter(r => r.event === "action_nudge").length, 1);

    // Case 3: Handoff turn (409/125) -> NO nudge even if model later speaks a promise.
    forceHandoff = true;
    p.deliver({ type: "input_audio_buffer.speech_started" });
    p.deliver({ type: "conversation.item.input_audio_transcription.completed", transcript: "点登录" });
    p.deliver({ type: "response.created" });
    p.deliver({
      type: "response.output_item.done",
      item: { type: "function_call", name: "browser", call_id: "c-ho-1", arguments: JSON.stringify({ action: "click", ref: 1 }) },
    });
    await delay(10);
    p.deliver({ type: "response.audio_transcript.delta", delta: "我这就帮你继续操作" });
    p.deliver({ type: "response.done" });
    await delay(10);
    assert.equal(nudgeEngine.debugApi("show").rows.filter(r => r.event === "action_nudge").length, 1);

    // Case 4: Question turn -> NO nudge.
    forceHandoff = false;
    p.deliver({ type: "input_audio_buffer.speech_started" });
    p.deliver({ type: "conversation.item.input_audio_transcription.completed", transcript: "安装一下" });
    p.deliver({ type: "response.audio_transcript.delta", delta: "要不要我这就帮你安装？" });
    p.deliver({ type: "response.done" });
    assert.equal(nudgeEngine.debugApi("show").rows.filter(r => r.event === "action_nudge").length, 1);

    nudgeEngine.shutdown();
  }

  // Explicit switch_tab / open / new_tab pins the browser tab for the rest of the turn,
  // preventing observe_current: true injection on subsequent snapshot/click/fill/type/press calls.
  const recorded = [];
  let failSwitch = true;
  const pinQueue = createLiveTasks({
    current: () => true,
    emit() {},
    log() {},
    async respond() {},
    async executeTool(name, args) {
      recorded.push({ name, action: args.action, observe_current: args.observe_current });
      if (args.action === "switch_tab" && failSwitch) {
        failSwitch = false;
        return { exitCode: 1, result: { ok: false, error: "No open tab matched 'missing'." } };
      }
      return { exitCode: 0, result: { ok: true, action: args.action } };
    },
  });
  await pinQueue.enqueue({ name: "browser", id: "p-0", args: { action: "snapshot" } });
  await pinQueue.enqueue({ name: "browser", id: "p-1", args: { action: "switch_tab", text: "missing" } });
  await pinQueue.enqueue({ name: "browser", id: "p-2", args: { action: "snapshot" } });
  await pinQueue.enqueue({ name: "browser", id: "p-3", args: { action: "switch_tab", text: "飞书" } });
  await pinQueue.enqueue({ name: "browser", id: "p-4", args: { action: "snapshot" } });
  await pinQueue.enqueue({ name: "browser", id: "p-5", args: { action: "click", ref: 3 } });
  await pinQueue.enqueue({ name: "browser", id: "p-6", args: { action: "fill", ref: 4, value: "demo" } });
  await pinQueue.enqueue({ name: "browser", id: "p-7", args: { action: "type", ref: 4, value: "demo2" } });
  await pinQueue.enqueue({ name: "browser", id: "p-8", args: { action: "press", key: "Enter" } });
  // Next turn resets pinnedBrowserTab -> observe_current: true restored.
  pinQueue.begin("next user utterance");
  await pinQueue.enqueue({ name: "browser", id: "p-9", args: { action: "snapshot" } });
  // open and new_tab also pin the tab for the rest of the turn.
  await pinQueue.enqueue({ name: "browser", id: "p-10", args: { action: "open", url: "https://demo.feishu.cn/next/messenger/" } });
  await pinQueue.enqueue({ name: "browser", id: "p-11", args: { action: "snapshot" } });
  pinQueue.begin("third turn");
  await pinQueue.enqueue({ name: "browser", id: "p-12", args: { action: "new_tab", url: "https://example.org" } });
  await pinQueue.enqueue({ name: "browser", id: "p-13", args: { action: "click", ref: 1 } });

  assert.deepEqual(recorded, [
    { name: "browser", action: "snapshot", observe_current: true },
    { name: "browser", action: "switch_tab", observe_current: undefined },
    { name: "browser", action: "snapshot", observe_current: true },
    { name: "browser", action: "switch_tab", observe_current: undefined },
    { name: "browser", action: "snapshot", observe_current: undefined },
    { name: "browser", action: "click", observe_current: undefined },
    { name: "browser", action: "fill", observe_current: undefined },
    { name: "browser", action: "type", observe_current: undefined },
    { name: "browser", action: "press", observe_current: undefined },
    { name: "browser", action: "snapshot", observe_current: true },
    { name: "browser", action: "open", observe_current: undefined },
    { name: "browser", action: "snapshot", observe_current: undefined },
    { name: "browser", action: "new_tab", observe_current: undefined },
    { name: "browser", action: "click", observe_current: undefined },
  ]);
}

// CLOSE_WAIT prevention: socket `end` (TCP half-close) AND WS Ping/Pong heartbeat timeout
// both cleanly tear down activeSessions, debug sessions, upstream WS, and server sockets.
{
  const upstreamClosed = [];
  const makeEngine = (heartbeatIntervalMs = 25_000) => createLiveEngine({
    env: { DASHSCOPE_API_KEY: "dummy" },
    heartbeatIntervalMs,
    wsConnector() {
      const peer = Object.assign(new EventEmitter(), {
        readyState: 1,
        closed: false,
        send() {},
        close() {
          this.closed = true;
          this.readyState = 3;
          upstreamClosed.push(peer);
        },
      });
      return peer;
    },
    executeTool: async () => ({ exitCode: 0, result: { ok: true } }),
  });

  // 1. Real TCP half-close (client FIN without WS close frame) on Node HTTP upgrade socket
  const tcpEngine = makeEngine(25_000);
  const srv = createServer();
  srv.on("upgrade", (req, sock, head) => tcpEngine.handleUpgrade(req, sock, head));
  await new Promise(resolve => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();
  try {
    const rawSock = netConnect({ host: "127.0.0.1", port });
    await new Promise((resolve, reject) => {
      rawSock.once("error", reject);
      rawSock.once("connect", () => {
        rawSock.write(
          "GET /viewer/live?provider=qwen HTTP/1.1\r\n" +
          `Host: 127.0.0.1:${port}\r\n` +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
          "Sec-WebSocket-Version: 13\r\n\r\n",
        );
      });
      let hdr = "";
      const onData = chunk => {
        hdr += chunk.toString("latin1");
        if (hdr.includes("\r\n\r\n")) {
          rawSock.off("data", onData);
          resolve();
        }
      };
      rawSock.on("data", onData);
    });
    assert.equal(tcpEngine.activeCount(), 1);
    assert.equal(tcpEngine.debugApi("status").sessions, 1);

    // Client sends FIN (half-close only, no WS 0x08 Close frame) -> server MUST NOT linger in CLOSE_WAIT.
    const fullyClosed = new Promise(resolve => rawSock.once("close", resolve));
    rawSock.end();
    await Promise.race([fullyClosed, delay(500)]);
    await delay(20);
    assert.equal(tcpEngine.activeCount(), 0);
    assert.equal(tcpEngine.debugApi("status").sessions, 0);
    assert.equal(upstreamClosed.length, 1);
    assert.equal(tcpEngine.debugApi("on").ok, true);
    rawSock.destroy();
  } finally {
    tcpEngine.shutdown();
    await new Promise(resolve => srv.close(resolve));
  }

  // 2. Server-side WS Ping/Pong heartbeat: responsive client (0x0a Pong) stays alive, silent client is reaped.
  upstreamClosed.length = 0;
  const hbEngine = makeEngine(35);
  const makeMockSocket = ({ autoPong = false } = {}) => {
    const sock = Object.assign(new EventEmitter(), {
      destroyed: false,
      readableEnded: false,
      pingsReceived: 0,
      setNoDelay() {},
      destroy() {
        this.destroyed = true;
      },
      write(chunk) {
        if (!Buffer.isBuffer(chunk)) return;
        const { frames } = decodeWsFrames(chunk);
        for (const f of frames) {
          if (f.opcode === 0x09) {
            this.pingsReceived++;
            if (autoPong && !this.destroyed) {
              // Masked RFC 6455 Pong frame (opcode 0x0a, masked empty payload)
              const maskedPong = Buffer.from([0x8a, 0x80, 0x12, 0x34, 0x56, 0x78]);
              this.emit("data", maskedPong);
            }
          }
        }
      },
    });
    return sock;
  };

  const aliveSock = makeMockSocket({ autoPong: true });
  const deadSock = makeMockSocket({ autoPong: false });
  hbEngine.handleUpgrade({ url: "/viewer/live?provider=qwen", headers: { "sec-websocket-key": "k1" } }, aliveSock);
  hbEngine.handleUpgrade({ url: "/viewer/live?provider=qwen", headers: { "sec-websocket-key": "k2" } }, deadSock);
  assert.equal(hbEngine.activeCount(), 2);
  assert.equal(hbEngine.debugApi("status").sessions, 2);
  assert.equal(hbEngine.debugApi("on").ok, false); // blocked while 2 sessions exist

  await delay(140);
  // Silent socket missed 2 consecutive heartbeats -> cleaned up automatically; responsive socket survived with Pong frames.
  assert.ok(aliveSock.pingsReceived >= 2, `expected >=2 pings, got ${aliveSock.pingsReceived}`);
  assert.equal(aliveSock.destroyed, false);
  assert.ok(deadSock.pingsReceived >= 2, `expected >=2 pings before cleanup, got ${deadSock.pingsReceived}`);
  assert.equal(deadSock.destroyed, true);
  assert.equal(hbEngine.activeCount(), 1);
  assert.equal(hbEngine.debugApi("status").sessions, 1);
  assert.equal(upstreamClosed.length, 1);
  assert.equal(hbEngine.debugApi("on").ok, true); // no longer blocked by stale zombie session!

  // Emitting `end` on the remaining socket immediately cleans it up as well.
  aliveSock.emit("end");
  assert.equal(aliveSock.destroyed, true);
  assert.equal(hbEngine.activeCount(), 0);
  assert.equal(hbEngine.debugApi("status").sessions, 0);
  assert.equal(upstreamClosed.length, 2);
  hbEngine.shutdown();
}

// Mac Chrome microphone permission handling:
// - On a new origin (permission.state === "prompt", device labels hidden), triggers getUserMedia
//   so Chrome pops up the native permission prompt, then immediately pins Mac built-in mic
//   (stopping any initial iPhone Continuity track immediately).
// - Only turns green ("聆听中") when live PCM packets arrive from the local track.
// - When permission.state === "denied", skips getUserMedia and shows Chrome site settings copy button.
{
  const { createVoiceSession } = await import("../runtime/live-audio.mjs");
  const makeDom = () => {
    const elements = new Map();
    globalThis.document = Object.assign(new EventTarget(), {
      hidden: false,
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, { style: {}, hidden: false, replaceChildren() {}, add() {} });
        return elements.get(id);
      },
    });
    globalThis.Option = class {};
  };

  // Case A: prompt on fresh CNB subdomain -> initial track lands on iPhone -> stopped & re-pinned to MacBook Air Mic ("3")
  makeDom();
  const permission = new EventTarget();
  permission.state = "prompt";
  let processor;
  const iphoneTrack = {
    readyState: "live", enabled: true, label: "iPhone Microphone",
    getSettings: () => ({ deviceId: "1" }),
    stop() { this.readyState = "ended"; },
  };
  const macTrack = {
    readyState: "live", enabled: true, label: "MacBook Air Microphone",
    getSettings: () => ({ deviceId: "3" }),
    stop() { this.readyState = "ended"; },
  };
  const audioNode = { connect() {}, disconnect() {} };
  globalThis.window = Object.assign(new EventTarget(), {
    AudioContext: class {
      sampleRate = 48000;
      createMediaStreamSource() { return audioNode; }
      createGain() { return { ...audioNode, gain: {} }; }
      createScriptProcessor() { return processor = { ...audioNode }; }
    },
  });
  const opened = [];
  let grantedOnce = false;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {
    platform: "MacIntel", userAgent: "Chrome/159", permissions: { query: async () => permission },
    mediaDevices: {
      enumerateDevices: async () => grantedOnce
        ? devices
        : [{ deviceId: "", kind: "audioinput", label: "" }],
      getUserMedia: async opts => {
        const exact = opts.audio?.deviceId?.exact || "default-prompt";
        opened.push(exact);
        grantedOnce = true;
        permission.state = "granted";
        const t = exact === "3" ? macTrack : iphoneTrack;
        return { getTracks: () => [t], getAudioTracks: () => [t] };
      },
    },
  } });
  const status = {}, indicator = {};
  const voice = createVoiceSession({ status, indicator, socket: () => null });
  voice.unlock();
  voice.handle({ type: "ready", provider: "qwen" });
  await delay(10);
  // First call unlocked permission (prompt), stopped iPhone track immediately, then re-opened built-in mic "3".
  assert.deepEqual(opened, ["default-prompt", "3"]);
  assert.equal(iphoneTrack.readyState, "ended");
  assert.equal(macTrack.readyState, "live");
  assert.equal(document.getElementById("micSettings").hidden, true);
  // Not green until real PCM arrives.
  assert.doesNotMatch(status.textContent, /聆听中/);
  processor.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(1024) } });
  assert.match(status.textContent, /聆听中/);
  // Revoking permission to denied releases track and surfaces settings button.
  permission.state = "denied";
  permission.dispatchEvent(new Event("change"));
  assert.equal(macTrack.readyState, "ended");
  assert.match(status.textContent, /未开麦/);
  assert.equal(document.getElementById("micSettings").hidden, false);
  voice.stop();

  // Case B: permission already denied -> does NOT call getUserMedia, shows settings button, auto-recovers on grant.
  makeDom();
  const deniedPerm = new EventTarget();
  deniedPerm.state = "denied";
  const deniedOpened = [];
  const macTrack2 = {
    readyState: "live", enabled: true, label: "MacBook Air Microphone",
    getSettings: () => ({ deviceId: "3" }),
    stop() { this.readyState = "ended"; },
  };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {
    platform: "MacIntel", userAgent: "Chrome/159", permissions: { query: async () => deniedPerm },
    mediaDevices: {
      enumerateDevices: async () => deniedPerm.state === "granted" ? devices : [],
      getUserMedia: async opts => {
        deniedOpened.push(opts.audio?.deviceId?.exact || "default");
        return { getTracks: () => [macTrack2], getAudioTracks: () => [macTrack2] };
      },
    },
  } });
  const status2 = {}, indicator2 = {};
  const voice2 = createVoiceSession({ status: status2, indicator: indicator2, socket: () => null });
  voice2.unlock();
  voice2.handle({ type: "ready", provider: "qwen" });
  await delay(10);
  assert.deepEqual(deniedOpened, []);
  assert.match(status2.textContent, /未开麦/);
  assert.equal(document.getElementById("micSettings").hidden, false);
  deniedPerm.state = "granted";
  deniedPerm.dispatchEvent(new Event("change"));
  await delay(10);
  assert.deepEqual(deniedOpened, ["3"]);
  voice2.stop();
}

// Voice turn auto-takeover: once before first desktop/browser tool when idle userControl & waitingCount===0;
// never steals external handoff waiters and never overrides mid-turn human click preemption.
{
  const runVoiceTakeoverCase = async ({ initialOwner, withWaiter = false, midTurnClickBeforeFirstTool = false, midTurnClickBeforeSecondTool = false }) => {
    const hub = createControlHub({ idleCheckIntervalMs: 0 });
    const controlEvents = [];
    hub.on("control", (ev) => controlEvents.push(ev));
    if (initialOwner === "user") hub.setOwner("user");

    let waitAbort = null;
    let waitPromise = null;
    if (withWaiter) {
      waitAbort = new AbortController();
      waitPromise = hub.waitForState({ until: "agent", timeoutMs: 5000, signal: waitAbort.signal });
    }

    let upstreamPeer = null;
    const toolExecs = [];
    const clientEvents = [];
    const voiceEngine = createLiveEngine({
      env: { DASHSCOPE_API_KEY: "sk-voice-takeover-1234" },
      controlHub: hub,
      wsConnector: () => {
        const p = Object.assign(new EventEmitter(), {
          readyState: 1,
          send(raw) {
            const msg = JSON.parse(raw);
            if (msg.type === "session.update") {
              queueMicrotask(() => p.emit("message", JSON.stringify({ type: "session.updated" })));
            }
          },
          close() { p.readyState = 3; },
        });
        upstreamPeer = p;
        queueMicrotask(() => p.emit("open"));
        return p;
      },
      executeTool: async (name, args) => {
        if (name === "browser" || name === "desktop") {
          const gate = hub.checkAgentAccess();
          if (!gate.allowed) {
            toolExecs.push({ name, action: args.action, allowed: false });
            return { httpStatus: 409, ok: false, handoff: true, exitCode: 125, error: gate.error };
          }
        }
        toolExecs.push({ name, action: args.action, allowed: true });
        if (midTurnClickBeforeSecondTool && toolExecs.length === 1) {
          hub.setOwner("user");
        }
        return { exitCode: 0, result: { ok: true, action: args.action } };
      },
    });

    const mockSock = Object.assign(new EventEmitter(), {
      destroyed: false,
      readableEnded: false,
      setNoDelay() {},
      destroy() { this.destroyed = true; },
      write(chunk) {
        if (!Buffer.isBuffer(chunk)) return;
        const { frames } = decodeWsFrames(chunk);
        for (const f of frames) {
          if (f.opcode === 0x01) {
            try { clientEvents.push(JSON.parse(f.payload.toString("utf8"))); } catch {}
          }
        }
      },
    });

    voiceEngine.handleUpgrade({ url: "/viewer/live?provider=qwen", headers: { "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } }, mockSock);
    await delay(20);

    // Start a fresh user turn via transcript
    upstreamPeer.emit("message", JSON.stringify({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "帮我打开页面再点击",
    }));
    if (midTurnClickBeforeFirstTool) {
      hub.setOwner("user");
    }

    // Tool call #1
    upstreamPeer.emit("message", JSON.stringify({
      type: "response.function_call_arguments.done",
      call_id: "vc_1",
      name: "browser",
      arguments: JSON.stringify({ action: "open", url: "https://example.com" }),
    }));
    await delay(30);

    if (midTurnClickBeforeSecondTool) {
      upstreamPeer.emit("message", JSON.stringify({
        type: "response.function_call_arguments.done",
        call_id: "vc_2",
        name: "browser",
        arguments: JSON.stringify({ action: "click", ref: 1 }),
      }));
      await delay(30);
    }

    if (waitAbort) {
      waitAbort.abort();
      await waitPromise;
    }
    voiceEngine.shutdown();
    hub.close();
    return { toolExecs, clientEvents, controlEvents };
  };

  // Case 1: Idle user control (waitingCount===0) -> auto-takeover ONCE for tool #1; mid-turn click still halts tool #2 with 409/125
  const r1 = await runVoiceTakeoverCase({ initialOwner: "user", midTurnClickBeforeSecondTool: true });
  assert.equal(r1.toolExecs.length, 2);
  assert.equal(r1.toolExecs[0].allowed, true);
  assert.equal(r1.toolExecs[1].allowed, false);
  assert.ok(r1.controlEvents.some((e) => e.autoTakeover === true && e.reason === "auto_takeover_voice"));
  assert.ok(r1.clientEvents.some((e) => e.type === "tool_result" && e.id === "vc_2" && e.handoff === true));

  // Case 2: Mid-turn user click BEFORE first tool -> must NOT auto-takeover; tool #1 immediately gets 409/125
  const r2 = await runVoiceTakeoverCase({ initialOwner: "agent", midTurnClickBeforeFirstTool: true });
  assert.equal(r2.toolExecs.length, 1);
  assert.equal(r2.toolExecs[0].allowed, false);
  assert.equal(r2.controlEvents.some((e) => e.autoTakeover === true), false);

  // Case 3: External handoff waiting (waitingCount > 0) -> must NOT steal control
  const r3 = await runVoiceTakeoverCase({ initialOwner: "user", withWaiter: true });
  assert.equal(r3.toolExecs.length, 1);
  assert.equal(r3.toolExecs[0].allowed, false);
  assert.equal(r3.controlEvents.some((e) => e.autoTakeover === true), false);
}

// ---------------------------------------------------------------------------
// Upstream reconnect resilience (stable-ready reset, 1000/1001/1005/go_away,
// exponential backoff capped at 5, non-recoverable auth/quota short-circuit)
// ---------------------------------------------------------------------------
{
  assert.equal(DEFAULT_MAX_RECOVERY_ATTEMPTS, 5);
  assert.equal(DEFAULT_HEARTBEAT_MISSED_LIMIT, 2);
  for (const code of [1000, 1001, 1005, 1006, 1011, 1012, 1013]) {
    assert.equal(RECOVERABLE_UPSTREAM_CLOSE_CODES.has(code), true, `Expected code ${code} recoverable`);
  }
  assert.deepEqual(
    [1, 2, 3, 4, 5].map((a) => computeRecoveryDelayMs(a)),
    [500, 1000, 2000, 4000, 6000],
  );
  assert.equal(isNonRecoverableUpstreamError("401 Unauthorized: invalid_api_key"), true);
  assert.equal(isNonRecoverableUpstreamError("Insufficient quota / billing arrears"), true);
  assert.equal(isNonRecoverableUpstreamError("账户余额不足，请充值"), true);
  assert.equal(isNonRecoverableUpstreamError("ECONNRESET"), false);
  assert.equal(isNonRecoverableUpstreamError("normal closure"), false);

  // Case A: Stable ready window resets recoveryAttempts -> survives > 5 sequential drops
  // across 1000 / 1001 / 1005 / 1006 / 1011 / 1012 / 1013 / go_away without ever exhausting budget!
  {
    const evs = [];
    const createdPeers = [];
    const sock = Object.assign(new EventEmitter(), {
      destroyed: false,
      readableEnded: false,
      setNoDelay() {},
      destroy() { this.destroyed = true; },
      write(chunk) {
        if (!Buffer.isBuffer(chunk)) return;
        for (const f of decodeWsFrames(chunk).frames) {
          if (f.opcode === 0x01) evs.push(JSON.parse(f.payload.toString("utf8")));
        }
      },
    });
    const eng = createLiveEngine({
      env: { GEMINI_API_KEY: "dummy-gemini-key" },
      heartbeatIntervalMs: 0,
      maxRecoveryAttempts: 5,
      recoveryBaseDelayMs: 15,
      recoveryMaxDelayMs: 60,
      recoveryStableWindowMs: 35,
      wsConnector() {
        const p = Object.assign(new EventEmitter(), {
          readyState: 1,
          send() {},
          close() { this.readyState = 3; },
          deliver(msg) { this.emit("message", JSON.stringify(msg)); },
        });
        createdPeers.push(p);
        return p;
      },
      executeTool: async () => ({ exitCode: 0, result: { ok: true } }),
    });
    eng.handleUpgrade({ url: "/viewer/live?provider=gemini", headers: { "sec-websocket-key": "stable" } }, sock);
    const makeReady = (p) => {
      p.emit("open");
      p.deliver({ setupComplete: {} });
    };
    makeReady(createdPeers[0]);

    const codes = [1000, 1001, 1005, 1006, 1011, 1012, 1013, 1000];
    for (let i = 0; i < codes.length; i += 1) {
      await delay(45); // stay stable past 35ms window so recoveryAttempts resets to 0
      const cur = createdPeers[i];
      if (i === 0) {
        // Test go_away forwarding before close
        cur.deliver({ goAway: { timeLeft: "15s" } });
      }
      cur.emit("close", { code: codes[i], reason: i === 0 ? "session expiring" : "" });
      await delay(30); // allow 15ms reconnect backoff to fire
      assert.equal(createdPeers.length, i + 2, `Should have reconnected after code ${codes[i]} (iteration ${i})`);
      makeReady(createdPeers[i + 1]);
    }
    const reconnectEvs = evs.filter((e) => e.type === "reconnecting");
    assert.equal(reconnectEvs.length, codes.length);
    assert.ok(reconnectEvs.every((e) => e.attempt === 1), `Every stable drop should reset attempt to 1: ${JSON.stringify(reconnectEvs)}`);
    assert.ok(evs.some((e) => e.type === "go_away" && e.timeLeft === "15s"));
    assert.equal(evs.some((e) => e.type === "closed"), false, "Stable recoveries must never emit closed");
    eng.shutdown();
  }

  // Case B: Rapid flapping (< recoveryStableWindowMs) does NOT reset counter -> caps at 5 attempts with backoff, then emits closed
  {
    const evs = [];
    const createdPeers = [];
    const sock = Object.assign(new EventEmitter(), {
      destroyed: false,
      readableEnded: false,
      setNoDelay() {},
      destroy() { this.destroyed = true; },
      write(chunk) {
        if (!Buffer.isBuffer(chunk)) return;
        for (const f of decodeWsFrames(chunk).frames) {
          if (f.opcode === 0x01) evs.push(JSON.parse(f.payload.toString("utf8")));
        }
      },
    });
    const eng = createLiveEngine({
      env: { DASHSCOPE_API_KEY: "dummy-flap" },
      heartbeatIntervalMs: 0,
      maxRecoveryAttempts: 5,
      recoveryBaseDelayMs: 10,
      recoveryMaxDelayMs: 40,
      recoveryStableWindowMs: 5000,
      wsConnector() {
        const p = Object.assign(new EventEmitter(), {
          readyState: 1,
          send() {},
          close() { this.readyState = 3; },
          deliver(msg) { this.emit("message", JSON.stringify(msg)); },
        });
        createdPeers.push(p);
        return p;
      },
      executeTool: async () => ({ exitCode: 0, result: { ok: true } }),
    });
    eng.handleUpgrade({ url: "/viewer/live?provider=qwen", headers: { "sec-websocket-key": "flap" } }, sock);
    for (let i = 0; i < 6; i += 1) {
      const p = createdPeers[i];
      p.emit("open");
      p.deliver({ type: "session.updated" }); // ready, but immediately drops (< 5000ms)
      p.emit("close", { code: 1006, reason: "abrupt" });
      if (i < 5) {
        await delay(55);
        assert.equal(createdPeers.length, i + 2, `Expected retry #${i + 1}`);
      }
    }
    await delay(55);
    assert.equal(createdPeers.length, 6, "Must stop after 5 recovery attempts (1 initial + 5 retries)");
    const reconnectEvs = evs.filter((e) => e.type === "reconnecting");
    assert.deepEqual(reconnectEvs.map((e) => e.attempt), [1, 2, 3, 4, 5]);
    assert.deepEqual(reconnectEvs.map((e) => e.delayMs), [10, 20, 40, 40, 40]);
    assert.equal(evs.filter((e) => e.type === "closed").length, 1);
    eng.shutdown();
  }

  // Case C: Non-recoverable auth / quota error before close must NOT auto-reconnect
  {
    const evs = [];
    const createdPeers = [];
    const sock = Object.assign(new EventEmitter(), {
      destroyed: false,
      readableEnded: false,
      setNoDelay() {},
      destroy() { this.destroyed = true; },
      write(chunk) {
        if (!Buffer.isBuffer(chunk)) return;
        for (const f of decodeWsFrames(chunk).frames) {
          if (f.opcode === 0x01) evs.push(JSON.parse(f.payload.toString("utf8")));
        }
      },
    });
    const eng = createLiveEngine({
      env: { DASHSCOPE_API_KEY: "dummy-auth" },
      heartbeatIntervalMs: 0,
      maxRecoveryAttempts: 5,
      recoveryBaseDelayMs: 10,
      wsConnector() {
        const p = Object.assign(new EventEmitter(), {
          readyState: 1,
          send() {},
          close() { this.readyState = 3; },
          deliver(msg) { this.emit("message", JSON.stringify(msg)); },
        });
        createdPeers.push(p);
        return p;
      },
      executeTool: async () => ({ exitCode: 0, result: { ok: true } }),
    });
    eng.handleUpgrade({ url: "/viewer/live?provider=qwen", headers: { "sec-websocket-key": "autherr" } }, sock);
    createdPeers[0].emit("open");
    createdPeers[0].deliver({ type: "error", error: { message: "Invalid API key (401 Unauthorized)" } });
    createdPeers[0].emit("close", { code: 1006, reason: "" });
    await delay(40);
    assert.equal(createdPeers.length, 1, "Auth failure must not trigger retry loop");
    assert.equal(evs.some((e) => e.type === "reconnecting"), false);
    assert.equal(evs.some((e) => e.type === "closed"), true);
    eng.shutdown();
  }
}

// ---------------------------------------------------------------------------
// Heartbeat tolerance (1 missed cycle survives, 2 consecutive cleans up) &
// JSON ping/pong interoperability (survives reverse proxy stripping 0x09/0x0a)
// ---------------------------------------------------------------------------
{
  const makeHbEngine = (hbMs, missedLimit = 2) => createLiveEngine({
    env: { DASHSCOPE_API_KEY: "dummy-hb" },
    heartbeatIntervalMs: hbMs,
    heartbeatMissedLimit: missedLimit,
    wsConnector() {
      return Object.assign(new EventEmitter(), { readyState: 1, send() {}, close() {} });
    },
    executeTool: async () => ({ exitCode: 0, result: { ok: true } }),
  });

  // 1) 1 missed heartbeat survives; JSON {"type":"pong"} alone (no 0x0a Pong) resets missed counter;
  //    client JSON {"type":"ping","ts":777} receives immediate {"type":"pong","ts":777}.
  const eng = makeHbEngine(40, 2);
  let jsonPingsSeen = 0;
  let ctrlPingsSeen = 0;
  const jsonRecv = [];
  const proxySock = Object.assign(new EventEmitter(), {
    destroyed: false,
    readableEnded: false,
    setNoDelay() {},
    destroy() { this.destroyed = true; },
    write(chunk) {
      if (!Buffer.isBuffer(chunk)) return;
      for (const f of decodeWsFrames(chunk).frames) {
        if (f.opcode === 0x09) {
          ctrlPingsSeen += 1;
          // Intentionally do NOT reply with 0x0a Pong (simulating CNB proxy stripping control frames)
        } else if (f.opcode === 0x01) {
          const msg = JSON.parse(f.payload.toString("utf8"));
          jsonRecv.push(msg);
          if (msg.type === "ping") {
            jsonPingsSeen += 1;
            // Skip replying to the 1st ping (1 missed cycle); reply JSON pong to the 2nd+ pings!
            if (jsonPingsSeen >= 2 && !this.destroyed) {
              this.emit("data", encodeWsFrame(0x01, JSON.stringify({ type: "pong", ts: msg.ts })));
            }
          }
        }
      }
    },
  });

  // Silent socket to confirm it survives 1 miss (~65ms) and is reaped on 2nd consecutive miss (~145ms)
  const silentSock = Object.assign(new EventEmitter(), {
    destroyed: false,
    readableEnded: false,
    setNoDelay() {},
    destroy() { this.destroyed = true; },
    write() {},
  });

  eng.handleUpgrade({ url: "/viewer/live?provider=qwen", headers: { "sec-websocket-key": "proxy" } }, proxySock);
  eng.handleUpgrade({ url: "/viewer/live?provider=qwen", headers: { "sec-websocket-key": "silent" } }, silentSock);

  // At ~65ms: 1st ping sent (~40ms), not yet missed twice -> both sockets MUST still be alive
  await delay(65);
  assert.equal(silentSock.destroyed, false, "Silent socket must survive after only 1 ping sent");
  assert.equal(proxySock.destroyed, false);

  // At ~160ms: 3rd tick fired (~120ms) -> silentSock hit 2 consecutive misses and is destroyed;
  // proxySock skipped 1st ping then answered via JSON pong on 2nd+ pings -> STILL ALIVE!
  await delay(100);
  assert.equal(silentSock.destroyed, true, "Silent socket must be cleaned up after 2 consecutive missed heartbeats");
  assert.equal(proxySock.destroyed, false, "Proxy socket answering JSON pong after 1 miss must stay alive");
  assert.ok(ctrlPingsSeen >= 2 && jsonPingsSeen >= 2, `Expected both 0x09 & JSON pings, got ctrl=${ctrlPingsSeen} json=${jsonPingsSeen}`);

  // Client-initiated JSON ping gets immediate JSON pong with preserved ts
  proxySock.emit("data", encodeWsFrame(0x01, JSON.stringify({ type: "ping", ts: 777 })));
  assert.ok(jsonRecv.some((m) => m.type === "pong" && m.ts === 777), `Expected JSON pong ts=777, got ${JSON.stringify(jsonRecv)}`);
  eng.shutdown();
}

// ---------------------------------------------------------------------------
// Frontend voice reconnect controller, live-audio.mjs JSON ping/pong & mute
// preservation across suspend/ready, and viewer.html static/security audit
// ---------------------------------------------------------------------------
{
  assert.deepEqual([...VOICE_RECONNECT_DELAYS_MS], [1000, 2000, 4000, 6000, 8000]);
  assert.equal(isNonRecoverableVoiceReason("401 unauthorized"), true);
  assert.equal(isNonRecoverableVoiceReason("quota exceeded"), true);
  assert.equal(isNonRecoverableVoiceReason("network error"), false);

  // Fake timers for deterministic frontend reconnect state machine testing
  let nextTid = 1;
  const scheduledTimers = new Map();
  const ctrl = createVoiceReconnectController({
    setTimer(fn, ms) {
      const id = nextTid++;
      scheduledTimers.set(id, { fn, ms });
      return id;
    },
    clearTimer(id) {
      scheduledTimers.delete(id);
    },
  });

  ctrl.beginSession();
  const fired = [];
  const delaysSeen = [];
  for (let i = 0; i < 5; i += 1) {
    const res = ctrl.scheduleReconnect({
      lifecyclePhase: "running",
      reason: "1006",
      onReconnect: (attempt, maxAttempts) => fired.push(`${attempt}/${maxAttempts}`),
    });
    assert.equal(res.scheduled, true);
    assert.equal(res.attempt, i + 1);
    assert.equal(res.maxAttempts, 5);
    delaysSeen.push(res.delayMs);
    const [tid, entry] = [...scheduledTimers.entries()][0];
    scheduledTimers.delete(tid);
    entry.fn();
  }
  assert.deepEqual(delaysSeen, [1000, 2000, 4000, 6000, 8000]);
  assert.deepEqual(fired, ["1/5", "2/5", "3/5", "4/5", "5/5"]);

  // 6th attempt is exhausted
  const exhausted = ctrl.scheduleReconnect({ lifecyclePhase: "running", reason: "1006" });
  assert.equal(exhausted.scheduled, false);
  assert.equal(exhausted.reason, "exhausted");

  // markReady resets retry counter to 0
  ctrl.markReady();
  assert.equal(ctrl.attempts, 0);
  const fresh = ctrl.scheduleReconnect({ lifecyclePhase: "running", reason: "1006" });
  assert.equal(fresh.scheduled, true);
  assert.equal(fresh.attempt, 1);
  assert.equal(fresh.delayMs, 1000);
  assert.equal(ctrl.pending, true);
  assert.equal(scheduledTimers.size, 1);

  // User stop immediately clears pending timer & blocks further reconnects
  ctrl.markUserStopped();
  assert.equal(ctrl.pending, false);
  assert.equal(scheduledTimers.size, 0);
  assert.equal(ctrl.scheduleReconnect({ lifecyclePhase: "running", reason: "1006" }).reason, "user_stopped");

  // Manual reconnect (beginSession) resets state; sessionExpired immediately halts loop
  ctrl.beginSession();
  const s1 = ctrl.scheduleReconnect({ lifecyclePhase: "running", reason: "1006" });
  assert.equal(s1.scheduled, true);
  ctrl.markSessionExpired();
  assert.equal(ctrl.pending, false);
  assert.equal(scheduledTimers.size, 0);
  assert.equal(ctrl.scheduleReconnect({ lifecyclePhase: "running", reason: "1006" }).reason, "session_expired");

  // Non-running lifecycle & non-recoverable errors do not schedule reconnects
  ctrl.beginSession();
  assert.equal(ctrl.scheduleReconnect({ lifecyclePhase: "saving", reason: "1006" }).reason, "not_running");
  assert.equal(ctrl.scheduleReconnect({ lifecyclePhase: "offline", reason: "1006" }).reason, "not_running");
  assert.equal(ctrl.scheduleReconnect({ lifecyclePhase: "running", reason: "401 invalid_api_key" }).reason, "non_recoverable");

  // createVoiceSession JSON ping->pong + suspend preserving muted state
  const { createVoiceSession } = await import("../runtime/live-audio.mjs");
  const elements = new Map();
  globalThis.document = Object.assign(new EventTarget(), {
    hidden: false,
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, { style: {}, hidden: false, replaceChildren() {}, add() {} });
      return elements.get(id);
    },
  });
  globalThis.Option = class {};
  let micStarts = 0;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      platform: "Linux",
      userAgent: "Chrome/159",
      mediaDevices: {
        enumerateDevices: async () => [],
        getUserMedia: async () => {
          micStarts += 1;
          const track = { readyState: "live", enabled: true, label: "Mic", getSettings: () => ({}), stop() {} };
          return { getTracks: () => [track], getAudioTracks: () => [track] };
        },
      },
    },
  });
  const sentFrames = [];
  const fakeWs = { readyState: 1, bufferedAmount: 0, send(raw) { sentFrames.push(JSON.parse(raw)); } };
  const stEl = { textContent: "" };
  const indEl = { className: "" };
  const sess = createVoiceSession({ socket: () => fakeWs, status: stEl, indicator: indEl });
  sess.unlock();
  sess.handle({ type: "ready", provider: "qwen", label: "Qwen" });
  await delay(15);
  assert.equal(micStarts, 1);
  assert.equal(sess.canSendFrame(), true);

  // Server ping -> immediate JSON pong without touching status label
  const prevStatus = stEl.textContent;
  sess.handle({ type: "ping", ts: 123456 });
  sess.handle({ type: "pong" });
  sess.handle({ type: "go_away", timeLeft: "10s" });
  assert.deepEqual(sentFrames.at(-1), { type: "pong", ts: 123456 });
  assert.equal(stEl.textContent, prevStatus);

  // Mute -> suspend -> ready preserves muted preference (does NOT re-open mic!)
  sess.mute(true);
  assert.equal(sess.isMuted(), true);
  sess.suspend("网络波动，正在自动重连 (1/5)…");
  assert.equal(sess.canSendFrame(), false);
  assert.equal(sess.isMuted(), true);
  assert.equal(stEl.textContent, "网络波动，正在自动重连 (1/5)…");
  sess.handle({ type: "ready", provider: "qwen", label: "Qwen" });
  await delay(15);
  assert.equal(micStarts, 1, "Muted preference must be respected after reconnect");
  assert.match(stEl.textContent, /已静音/);

  // Unmute -> suspend -> ready automatically restarts mic capture!
  sess.mute(false);
  await delay(15);
  assert.equal(micStarts, 2);
  sess.suspend("网络波动，正在自动重连 (1/5)…");
  assert.equal(sess.canSendFrame(), false);
  sess.handle({ type: "ready", provider: "qwen", label: "Qwen" });
  await delay(15);
  assert.equal(micStarts, 3, "Unmuted mic capture must automatically resume on ready after reconnect");
  sess.stop();

  // Static & zero-innerHTML audit of live-audio.mjs and viewer.html session/voice resilience hooks
  const liveAudioSrc = readFileSync(fileURLToPath(new URL("../runtime/live-audio.mjs", import.meta.url)), "utf8");
  assert.equal(liveAudioSrc.includes("innerHTML"), false, "live-audio.mjs must never use innerHTML");

  const viewerHtmlSrc = readFileSync(fileURLToPath(new URL("../runtime/viewer.html", import.meta.url)), "utf8");
  assert.ok(viewerHtmlSrc.includes('id="voiceReconnectBtn"'), "viewer.html missing #voiceReconnectBtn");
  assert.ok(viewerHtmlSrc.includes('id="voiceUnlockBtn"'), "viewer.html missing #voiceUnlockBtn");
  assert.ok(viewerHtmlSrc.includes('id="sessionUnlockBtn"'), "viewer.html missing #sessionUnlockBtn");
  assert.ok(viewerHtmlSrc.includes('withTicket("./session/refresh")'), "viewer.html must call POST ./session/refresh");
  assert.ok(viewerHtmlSrc.includes("visibilitychange"), "viewer.html must refresh session on visibilitychange");
  const viewerI18nSrc = readFileSync(fileURLToPath(new URL("../runtime/viewer-i18n.mjs", import.meta.url)), "utf8");
  assert.ok(
    viewerHtmlSrc.includes('t("lifecycle.sessionExpiredDesc")') &&
      viewerI18nSrc.includes("当前访问会话已过期，请重新打开 Viewer 链接或前往解锁页重新解锁"),
    "viewer.html missing explicit 401 expired guidance copy",
  );
  assert.ok(viewerHtmlSrc.includes("voiceUserStopped"), "viewer.html must distinguish user stop vs unexpected disconnect");
  assert.ok(viewerHtmlSrc.includes("createVoiceReconnectController"), "viewer.html must use createVoiceReconnectController");
  assert.ok(
    viewerHtmlSrc.includes('t("voice.reconnecting"') && viewerI18nSrc.includes("网络波动，正在自动重连"),
    "viewer.html missing auto-reconnect status copy",
  );
  const voiceBlock = viewerHtmlSrc.slice(viewerHtmlSrc.indexOf("function goToUnlockPage()"));
  assert.equal(voiceBlock.includes("innerHTML"), false, "new voice/session handlers in viewer.html must never use innerHTML");
}

// ---------------------------------------------------------------------------
// P1-9: Zero pageKey / errorSensitive leak into Live providers & URL sensitive query sanitization
// ---------------------------------------------------------------------------
{
  const rawReceipt = {
    ok: true,
    action: "open",
    url: "https://app.example.test/oauth/cb?code=live-secret-code&ok=1&access_token=tok_live_999#token=hash_live_tok",
    pageKey: "pk_live_internal_must_not_leak",
    errorSensitive: true,
    tabId: "t7",
    timeoutMs: 4000,
    tabs: ["0*: https://app.example.test/oauth/cb?code=live-secret-code&ok=1"],
    tabDetails: [{ index: 0, tabId: "t7", active: true, url: "https://app.example.test/?api_key=k123&ok=1", title: "App" }],
    popups: [{ index: 1, url: "https://idp.example.test/?sig=sig999&ok=1", title: "IdP", newFrom: 0 }],
    results: [{ step: 1, action: "click", ok: false, pageKey: "pk_step_secret", errorSensitive: true, timeoutMs: 4000, error: "err" }],
  };

  // 1. Direct buildToolResponseMessage & all 5 PROVIDER_ADAPTERS strip internal fields and redact URL secrets
  const gemMsg = buildToolResponseMessage("c1", "browser", rawReceipt);
  const gemJson = JSON.stringify(gemMsg);
  assert.doesNotMatch(gemJson, /pk_live_internal|pk_step_secret|errorSensitive|tabId|live-secret-code|tok_live_999|hash_live_tok|k123|sig999/);
  assert.match(gemJson, /ok=1/);
  for (const pid of ["gemini", "qwen", "glm", "openai", "custom"]) {
    const msgs = PROVIDER_ADAPTERS[pid].buildToolResponseMessages("c2", "browser", rawReceipt);
    const serialized = JSON.stringify(msgs);
    assert.doesNotMatch(serialized, /pk_live_internal|pk_step_secret|errorSensitive|live-secret-code|tok_live_999|k123|sig999/, `Provider ${pid} leaked internal or sensitive fields`);
    assert.match(serialized, /ok=1/, `Provider ${pid} must preserve non-sensitive query ok=1`);
  }

  // 2. End-to-end createLiveTasks -> respond receives sanitized payload (no pageKey, no errorSensitive, no raw URL code, no timeoutMs on sensitive error)
  const responded = [];
  const emitted = [];
  const tasks = createLiveTasks({
    executeTool: async () => ({
      exitCode: 1,
      result: {
        ok: false,
        action: "click",
        timeoutMs: 4000,
        pageKey: "pk_live_task_internal",
        url: "https://app.example.test/cb?code=secret_live_code&ok=1",
        error: "ElementHandle.click: Timeout 4000ms exceeded " + "z".repeat(600) + " password=live-tail-secret",
      },
    }),
    emit: (ev) => emitted.push(ev),
    current: () => true,
    respond: async (_ev, output) => responded.push(output),
    log: () => {},
  });
  tasks.begin("click");
  await tasks.enqueue({ id: "lt_1", name: "browser", args: { action: "click", ref: 1 } });
  assert.equal(responded.length, 1);
  assert.equal(responded[0].pageKey, undefined);
  assert.equal(responded[0].errorSensitive, undefined);
  assert.equal(responded[0].timeoutMs, undefined);
  assert.equal(responded[0].error, "[已隐藏]");
  assert.doesNotMatch(JSON.stringify(responded[0]), /pk_live_task_internal|live-tail-secret|secret_live_code/);
  const trEv = emitted.find((e) => e.type === "tool_result");
  assert.ok(trEv);
  assert.doesNotMatch(JSON.stringify(trEv), /live-tail-secret|secret_live_code/);

  // 3. Direct URL sanitizer preserves non-sensitive URLs & data: URLs verbatim
  assert.equal(sanitizeSensitiveUrl("https://example.test/page?ok=1"), "https://example.test/page?ok=1");
  assert.equal(sanitizeSensitiveUrl("data:text/plain,success"), "data:text/plain,success");
  assert.equal(sanitizeSensitiveUrl("https://user:pw@example.test/p?token=abc&ok=1"), "https://example.test/p?token=REDACTED&ok=1");
  assert.equal(sanitizeOutboundToolReceipt({ ok: true, pageKey: "pk_1", errorSensitive: true, timeoutMs: 1000 }).timeoutMs, undefined);

  // 4. P0-8 & P0-9: Live provider & createLiveTasks sanitize elements[].href, excerpt, text, snapshot, mixed #code=PRIVATE?x=1,
  //    AND continue_on_error outer ok=true batch with pure keyword-less secret ("AlphaValue42") vs unregistered control ("PlainValue77")!
  assert.equal(
    sanitizeSensitiveUrl("https://u:p@example.test/cb#code=PRIVATE?x=1"),
    "https://example.test/cb#code=REDACTED?x=1",
  );
  const liveRawSecret = "AlphaValue42";
  const liveUnregPlain = "PlainValue77";
  const snapAndBatchPayload = {
    ok: true,
    action: "batch",
    target: "ref:1 <button> Open https://u:p@example.test/btn?code=BTNPRIV",
    dialog: {
      pending: true,
      type: "prompt",
      message: "Confirm https://u:p@example.test/dlg?code=DLGPRIV",
      defaultValue: "https://a:b@example.test/def?ticket=DEFPRIV",
    },
    excerpt: "Excerpt link https://u:p@example.test/ex#code=EXPRIV?x=1&ok=1",
    elements: [
      { ref: 1, tag: "a", name: "Open https://u:p@example.test/nm#code=NMPRIV?x=1", href: "https://a:b@example.test/link#code=HREFPRIV?x=1&ok=1" },
    ],
    text: "Body URL https://u:p@example.test/body#code=BODYPRIV?x=1&ok=1",
    snapshot: "Page: Callback | https://u:p@example.test/callback#code=PRIVATE?x=1&ok=1\n[1] btn Go",
    results: [
      { step: 1, action: "click", ok: false, timeoutMs: 4000, error: `Click failed near ${liveRawSecret}` },
      { step: 2, action: "click", ok: false, timeoutMs: 3500, error: `Click failed near ${liveUnregPlain} at https://u:p@example.test/err?code=ERRPRIV` },
      {
        step: 3,
        action: "open",
        ok: true,
        excerpt: "Sub excerpt https://u:p@example.test/sub#code=SUBEX?x=1",
        elements: [{ ref: 2, tag: "a", href: "https://u:p@example.test/subh#code=SUBHREF?x=1" }],
        snapshot: "Page: CB | https://u:p@example.test/callback?code=PRIVATE&ok=1",
      },
    ],
  };
  for (const pid of ["gemini", "qwen", "glm", "openai", "custom"]) {
    const msgs = PROVIDER_ADAPTERS[pid].buildToolResponseMessages("c3", "browser", {
      ...snapAndBatchPayload,
      results: [{ ...snapAndBatchPayload.results[0], errorSensitive: true }, snapAndBatchPayload.results[1], snapAndBatchPayload.results[2]],
    });
    const serialized = JSON.stringify(msgs);
    assert.doesNotMatch(
      serialized,
      /u:p|a:b|PRIVATE|EXPRIV|NMPRIV|HREFPRIV|BODYPRIV|SUBEX|SUBHREF|BTNPRIV|DLGPRIV|DEFPRIV|ERRPRIV|AlphaValue42|4000|errorSensitive/,
      `Provider ${pid} leaked snapshot/elements/excerpt/target/dialog/sub-step secret`,
    );
    assert.match(serialized, /ok=1/);
    assert.match(serialized, /PlainValue77/, `Provider ${pid} must not falsely scrub unregistered plain text`);
  }
  const respondedCoe = [];
  const emittedCoe = [];
  const tasksCoe = createLiveTasks({
    executeTool: async () => ({ exitCode: 0, result: snapAndBatchPayload }),
    emit: (ev) => emittedCoe.push(ev),
    current: () => true,
    respond: async (_ev, output) => respondedCoe.push(output),
    log: () => {},
    getSecrets: () => [liveRawSecret],
  });
  tasksCoe.begin("batch");
  await tasksCoe.enqueue({
    id: "lt_coe",
    name: "browser",
    args: { action: "batch", continue_on_error: true, steps: [{ action: "click", ref: 1 }, { action: "click", ref: 2 }, { action: "open", url: "https://example.test" }] },
  });
  assert.equal(respondedCoe.length, 1);
  assert.equal(respondedCoe[0].ok, true);
  // Registered keyword-less secret scrubbed & timeoutMs removed:
  assert.equal(respondedCoe[0].results[0].error, "[已隐藏]");
  assert.equal(respondedCoe[0].results[0].timeoutMs, undefined);
  assert.equal(respondedCoe[0].results[0].errorSensitive, undefined);
  // Unregistered plain control preserved (with its embedded URL scrubbed!):
  assert.match(respondedCoe[0].results[1].error, /PlainValue77/);
  assert.equal(respondedCoe[0].results[1].timeoutMs, 3500);
  // All URL copies (target, dialog, error, snapshot, excerpt, elements[].href, text, mixed #code=PRIVATE?x=1) scrubbed!
  const respJson = JSON.stringify(respondedCoe[0]);
  assert.doesNotMatch(respJson, /AlphaValue42|u:p|a:b|PRIVATE|EXPRIV|NMPRIV|HREFPRIV|BODYPRIV|SUBEX|SUBHREF|BTNPRIV|DLGPRIV|DEFPRIV|ERRPRIV/);
  assert.match(respondedCoe[0].target, /https:\/\/example\.test\/btn\?code=REDACTED/);
  assert.match(respondedCoe[0].dialog.message, /https:\/\/example\.test\/dlg\?code=REDACTED/);
  assert.match(respondedCoe[0].dialog.defaultValue, /https:\/\/example\.test\/def\?ticket=REDACTED/);
  assert.match(respondedCoe[0].snapshot, /#code=REDACTED\?x=1&ok=1/);
  assert.match(respondedCoe[0].excerpt, /#code=REDACTED\?x=1&ok=1/);
  assert.match(respondedCoe[0].text, /#code=REDACTED\?x=1&ok=1/);
  assert.doesNotMatch(JSON.stringify(emittedCoe), /AlphaValue42|u:p|a:b|PRIVATE|EXPRIV|BTNPRIV|DLGPRIV|DEFPRIV|ERRPRIV/);

  // 5. P0-9: Depth-7+ nested evaluate.value, depth-35 "[truncated]", cyclic objects, malformed-port URLs,
  //    AND batch non-string `value` sanitized BEFORE JSON.stringify with unclosed URL truncation!
  assert.equal(
    sanitizeSensitiveUrl("https://u:p@example.test:bad/x?code=PRIVATE&ok=1"),
    "https://example.test:bad/x?code=REDACTED&ok=1",
  );
  assert.equal(sanitizeSensitiveUrl("https://u:p@:bad/x?code=PRIVATE"), "[url_redacted]");
  const cycObj = { url: "https://u:p@example.test/cyc?code=CYCPRIV" };
  cycObj.self = cycObj;
  const cleanCyc = sanitizeOutboundToolReceipt(cycObj);
  assert.equal(cleanCyc.url, "https://example.test/cyc?code=REDACTED");
  assert.equal(cleanCyc.self, "[circular]");

  let overDeep35 = { url: "https://u:p@example.test/d35?code=OVERDEEP35LIVE" };
  for (let i = 0; i < 35; i += 1) overDeep35 = { next: overDeep35 };
  const pad90kLive = "界".repeat(90000);
  const overUtf8In = `{"u": "https:\\/\\/utf8.test\\/?code\\u003dPRIVATE_UTF8L", "pad": "${pad90kLive}"}`;
  const overUtf8Exp = `{"u": "https://utf8.test/?code=REDACTED", "pad": "${pad90kLive}"}`;
  const overUtf8M1In = `{"u": "https:/\\u002fm1.test/?code\\u003dPRIVATE_M1L", "pad": "${pad90kLive}"}`;
  const overUtf8M1Exp = `{"u": "https://m1.test/?code=REDACTED", "pad": "${pad90kLive}"}`;
  const overUtf8M2In = `{"u": "https:\\u002f/m2.test/?code\\u003dPRIVATE_M2L", "pad": "${pad90kLive}"}`;
  const overUtf8M2Exp = `{"u": "https://m2.test/?code=REDACTED", "pad": "${pad90kLive}"}`;
  const overUtf8M3In = `{"u": "https:/\\/m3.test/?code\\u003dPRIVATE_M3L", "pad": "${pad90kLive}"}`;
  const overUtf8M3Exp = `{"u": "https://m3.test/?code=REDACTED", "pad": "${pad90kLive}"}`;
  const overUtf8U20In = `{"u": "https:\\/\\/sp.test\\/x\\u0020?code\\u003dPRIVATE_SP20L", "pad": "${pad90kLive}"}`;
  const overUtf8U20Exp = `{"u": "[url_redacted]", "pad": "${pad90kLive}"}`;
  const overNodesIn = `["https:\\/\\/nodes.test\\/?code\\u003dPRIVATE_NODESL", ${Array(10000).fill("0").join(", ")}]`;
  const overNodesExp = `["https://nodes.test/?code=REDACTED", ${Array(10000).fill("0").join(", ")}]`;
  const deepPayload = {
    ok: true,
    action: "batch",
    value: {
      url: "https://a.test/,https://o'neil:p@example.test/cb?code=CEAPRIVLIVE",
      href: "https://a.test/,https://o'neil:p@example.test/cb?code=CEAHREFLIVE",
      matchedUrl: "https://a.test/,https://o'neil:p@example.test/cb?code=CEAMATCHLIVE",
      quoteUser: "Contact https://o'neil:p@example.test/cb?code=QUOTLIVE and 'https://o'neil:p@example.test/q?code=WRAPPEDLIVE'",
      adjacent: "'https://a.test/','https://o'neil:p@example.test/cb?code=ADJPRIVLIVE'",
      tokenUrlQuery: "https://a.test/cb?token=https://files.test/PRIVATE_QL",
      tokenUrlHash: "https://a.test/cb#token=https://files.test/PRIVATE_HL",
      tokenUrlQueryOk: "https://a.test/cb?token=https://files.test/PRIVATE_QOL&ok=1",
      tokenUrlParen: "https://a.test/cb?token=(https://files.test/PRIVATE_PARENL)&ok=1",
      tokenUrlDquote: 'https://a.test/cb?token="https://files.test/PRIVATE_DQUOTEL"&ok=1',
      jsonEscapedDquote: '{"a":"https://a.test/cb?token=\\"https://files.test/PRIVATE_ESCJSONL\\"&ok=1","b":"https://b.test/"}',
      jsonEscapedSlash: '{"a":"https:\\/\\/a.test\\/?token=PRIVATE_SLASHL"}',
      jsonTruncPrefixEscaped: '{"a":"see https://a.test/?token=\\"PRIVATE_TPREFL\\""',
      jsonTruncUnclosedQuote: '{"a":"see https://a.test/?token=\\"PRIVATE_UNCLSL',
      jsonTruncPrefixEvenBs: '{"a":"see https://a.test/?token=\\\\","b":"https://b.test/"',
      jsonInf1e400: '{"n":1e400,"a":"https://a.test/?code=PRIVATE_INFL"}',
      jsonInf1e400NoUrlChange: '{"n":1e400,"a":"https://a.test/"}',
      jsonOver256kUtf8: overUtf8In,
      jsonOver256kUtf8Mixed1: overUtf8M1In,
      jsonOver256kUtf8Mixed2: overUtf8M2In,
      jsonOver256kUtf8Mixed3: overUtf8M3In,
      jsonOver256kUtf8U0020: overUtf8U20In,
      jsonOver10kNodes: overNodesIn,
      jsonStringBoundary: '{"a":"https://a.test/cb?token=SECRET_JSONLIVE","b":"https://b.test/"}',
      jsonEmptyToken: '{"a":"https://a.test/cb?token=","b":"https://b.test/"}',
      jsonTruncatedEscaped: '{"truncated":"https://a.test/cb?token=\\"https://files.test/PRIVATE_TRUNCL\\"&ok=1","b":"https://b.test/"',
      pathQhBeforeProto: "https://a.test/x%3Ftoken%3Dhttps%3A%2F%2Fb.test%2FPRIVATE_PQHL",
      pathHiddenKeylessUrl: "https://a.test/x%3Fhttps%3A%2F%2Fu%3Ap%40b.test%2F",
      keySideUrlWithCode: "https://a.test/?https://u:p@b.test/x?code=PRIVATE_KSL",
      keySideUrlEq1: "https://a.test/?https://u:p@b.test/=1",
      keySideSkDemo: "https://a.test/?https://u:p@b.test/=sk-demo",
      keySideEncCodeSkDemo: "https://a.test/?https%3A%2F%2Fu%3Ap%40b.test%2Fx%3Fcode%3DPRIVATE_KSEL=sk-demo",
      escapedSpaceAmbig: "https:\\/\\/a.test\\/x\\u0020?code\\u003dPRIVATE_U20L",
      nestedNextUrl: "https://a.test/cb?next=https://u:p@files.test/x?code=PRIVATE_NEXTL",
      nextMixedEncoded: "https://a.test/cb?next=https://files.test/x%3Fcode%3DPRIVATE_MIXL",
      nextMixedDepthQ: "https://a.test/cb?next=https%3A%2F%2Ffiles.test%2Fx%253Fcode%253DPRIVATE_MDQLIVE",
      nextMixedDepthPct2520Q: "https://a.test/cb?next=https%3A%2F%2Ffiles.test%2Fmy%2520file%253Fcode%253DPRIVATE_MD2520L",
      nextEncodedPct2520: "https://a.test/cb?next=https%3A%2F%2Ffiles.test%2Fmy%2520file%3Fcode%3DPRIVATE_PCT2520L",
      pathEncodedPct2520: "https://a.test/https%3A%2F%2Ffiles.test%2Fmy%2520file%3Fcode%3DPRIVATE_PATH2520L",
      nextEncodedRealSpace: "https://a.test/cb?next=https%3A%2F%2Ffiles.test%2Fmy%20file%3Fcode%3DPRIVATE_SPACEL",
      nextDoubleEncodedProto: "https://a.test/cb?next=https%253A%252F%252Fu%253Ap%2540files.test%252Fmy%252520file%253Fcode%253DPRIVATE_DBLLIVE",
      nextTripleEncodedProto: "https://a.test/cb?next=https%25253A%25252F%25252Fu%25253Ap%252540files.test%25252Fx%25253Fcode%25253DPRIVATE_TRPLIVE",
      pathEncodedUrl: "https://a.test/https%3A%2F%2Fu%3Ap%40files.test%2Fx%3Fcode%3DPRIVATE_PATHL",
      urlDepth4: "https://a.test/0?next=https://a.test/1?next=https://a.test/2?next=https://a.test/3?next=https://u:p@leaf.test/x?code=LEAF4LIVE",
      urlDepth5: "https://a.test/0?next=https://a.test/1?next=https://a.test/2?next=https://a.test/3?next=https://a.test/4?next=https://u:p@leaf.test/x?code=LEAF5LIVE",
      a: { b: { c: { d: { e: { f: {
        url: "See https://u:p@example.test/deep7?code=DEEP7LIVE&ok=1",
        badPort: "https://u:p@example.test:bad/x?code=BADPORTLIVE",
      } } } } } },
      overDeep35,
    },
    results: [
      {
        step: 1,
        action: "evaluate",
        ok: true,
        value: {
          pad: "q".repeat(360),
          link: "https://AlphaValue42:pw@example.test/very/long/boundary/path?code=BATCHVALLIVE",
        },
      },
    ],
  };
  const assertExactDeepValue = (val, label) => {
    assert.strictEqual(val.url, "https://a.test/,https://example.test/cb?code=REDACTED", `${label}: url`);
    assert.strictEqual(val.href, "https://a.test/,https://example.test/cb?code=REDACTED", `${label}: href`);
    assert.strictEqual(val.matchedUrl, "https://a.test/,https://example.test/cb?code=REDACTED", `${label}: matchedUrl`);
    assert.strictEqual(
      val.quoteUser,
      "Contact https://example.test/cb?code=REDACTED and 'https://example.test/q?code=REDACTED'",
      `${label}: quoteUser`,
    );
    assert.strictEqual(val.adjacent, "'https://a.test/','https://example.test/cb?code=REDACTED'", `${label}: adjacent`);
    assert.strictEqual(val.tokenUrlQuery, "https://a.test/cb?token=REDACTED", `${label}: tokenUrlQuery`);
    assert.strictEqual(val.tokenUrlHash, "https://a.test/cb#token=REDACTED", `${label}: tokenUrlHash`);
    assert.strictEqual(val.tokenUrlQueryOk, "https://a.test/cb?token=REDACTED&ok=1", `${label}: tokenUrlQueryOk`);
    assert.strictEqual(val.tokenUrlParen, "https://a.test/cb?token=REDACTED&ok=1", `${label}: tokenUrlParen`);
    assert.strictEqual(val.tokenUrlDquote, "https://a.test/cb?token=REDACTED&ok=1", `${label}: tokenUrlDquote`);
    const escJsonParsed = JSON.parse(val.jsonEscapedDquote);
    assert.strictEqual(escJsonParsed.a, "https://a.test/cb?token=REDACTED&ok=1", `${label}: jsonEscapedDquote.a`);
    assert.strictEqual(escJsonParsed.b, "https://b.test/", `${label}: jsonEscapedDquote.b`);
    const slashJsonParsed = JSON.parse(val.jsonEscapedSlash);
    assert.strictEqual(slashJsonParsed.a, "https://a.test/?token=REDACTED", `${label}: jsonEscapedSlash.a`);
    assert.strictEqual(val.jsonTruncPrefixEscaped, '{"a":"see https://a.test/?token=REDACTED"', `${label}: jsonTruncPrefixEscaped`);
    assert.strictEqual(val.jsonTruncUnclosedQuote, '{"a":"see https://a.test/?token=REDACTED', `${label}: jsonTruncUnclosedQuote`);
    assert.strictEqual(val.jsonTruncPrefixEvenBs, '{"a":"see https://a.test/?token=REDACTED","b":"https://b.test/"', `${label}: jsonTruncPrefixEvenBs`);
    assert.strictEqual(val.jsonInf1e400, '{"n":null,"a":"https://a.test/?code=REDACTED"}', `${label}: jsonInf1e400`);
    assert.strictEqual(val.jsonInf1e400NoUrlChange, '{"n":null,"a":"https://a.test/"}', `${label}: jsonInf1e400NoUrlChange`);
    assert.strictEqual(val.jsonOver256kUtf8, overUtf8Exp, `${label}: jsonOver256kUtf8`);
    assert.strictEqual(val.jsonOver256kUtf8Mixed1, overUtf8M1Exp, `${label}: jsonOver256kUtf8Mixed1`);
    assert.strictEqual(val.jsonOver256kUtf8Mixed2, overUtf8M2Exp, `${label}: jsonOver256kUtf8Mixed2`);
    assert.strictEqual(val.jsonOver256kUtf8Mixed3, overUtf8M3Exp, `${label}: jsonOver256kUtf8Mixed3`);
    assert.strictEqual(val.jsonOver256kUtf8U0020, overUtf8U20Exp, `${label}: jsonOver256kUtf8U0020`);
    assert.strictEqual(val.jsonOver10kNodes, overNodesExp, `${label}: jsonOver10kNodes`);
    assert.strictEqual(
      val.jsonStringBoundary,
      '{"a":"https://a.test/cb?token=REDACTED","b":"https://b.test/"}',
      `${label}: jsonStringBoundary`,
    );
    assert.strictEqual(
      val.jsonEmptyToken,
      '{"a":"https://a.test/cb?token=REDACTED","b":"https://b.test/"}',
      `${label}: jsonEmptyToken`,
    );
    assert.strictEqual(
      val.jsonTruncatedEscaped,
      '{"truncated":"https://a.test/cb?token=REDACTED&ok=1","b":"https://b.test/"',
      `${label}: jsonTruncatedEscaped`,
    );
    assert.strictEqual(val.pathQhBeforeProto, "https://a.test/x%3Ftoken%3DREDACTED", `${label}: pathQhBeforeProto`);
    assert.strictEqual(val.pathHiddenKeylessUrl, "https://a.test/x%3Fhttps%3A%2F%2Fb.test%2F", `${label}: pathHiddenKeylessUrl`);
    assert.strictEqual(val.keySideUrlWithCode, "https://a.test/?https://b.test/x?code=REDACTED", `${label}: keySideUrlWithCode`);
    assert.strictEqual(val.keySideUrlEq1, "https://a.test/?https://b.test/=1", `${label}: keySideUrlEq1`);
    assert.strictEqual(val.keySideSkDemo, "https://a.test/?https://b.test/=REDACTED", `${label}: keySideSkDemo`);
    assert.strictEqual(sanitizeSnapshotText(val.keySideSkDemo), val.keySideSkDemo, `${label}: keySideSkDemo idempotent`);
    assert.strictEqual(
      val.keySideEncCodeSkDemo,
      "https://a.test/?https%3A%2F%2Fb.test%2Fx%3Fcode%3DREDACTED=REDACTED",
      `${label}: keySideEncCodeSkDemo`,
    );
    assert.strictEqual(
      sanitizeSnapshotText(val.keySideEncCodeSkDemo),
      val.keySideEncCodeSkDemo,
      `${label}: keySideEncCodeSkDemo idempotent`,
    );
    assert.strictEqual(val.escapedSpaceAmbig, "[url_redacted]", `${label}: escapedSpaceAmbig`);
    assert.strictEqual(val.nestedNextUrl, "https://a.test/cb?next=https://files.test/x?code=REDACTED", `${label}: nestedNextUrl`);
    assert.strictEqual(val.nextMixedEncoded, "https://a.test/cb?next=https%3A%2F%2Ffiles.test%2Fx%3Fcode%3DREDACTED", `${label}: nextMixedEncoded`);
    assert.strictEqual(
      val.nextMixedDepthQ,
      "https://a.test/cb?next=https%3A%2F%2Ffiles.test%2Fx%253Fcode%253DREDACTED",
      `${label}: nextMixedDepthQ`,
    );
    assert.strictEqual(
      val.nextMixedDepthPct2520Q,
      "https://a.test/cb?next=https%3A%2F%2Ffiles.test%2Fmy%2520file%253Fcode%253DREDACTED",
      `${label}: nextMixedDepthPct2520Q`,
    );
    assert.strictEqual(
      val.nextEncodedPct2520,
      "https://a.test/cb?next=https%3A%2F%2Ffiles.test%2Fmy%2520file%3Fcode%3DREDACTED",
      `${label}: nextEncodedPct2520`,
    );
    assert.strictEqual(
      val.pathEncodedPct2520,
      "https://a.test/https%3A%2F%2Ffiles.test%2Fmy%2520file%3Fcode%3DREDACTED",
      `${label}: pathEncodedPct2520`,
    );
    assert.strictEqual(val.nextEncodedRealSpace, "https://a.test/cb?next=[url_redacted]", `${label}: nextEncodedRealSpace`);
    assert.strictEqual(
      val.nextDoubleEncodedProto,
      "https://a.test/cb?next=https%253A%252F%252Ffiles.test%252Fmy%252520file%253Fcode%253DREDACTED",
      `${label}: nextDoubleEncodedProto`,
    );
    assert.strictEqual(val.nextTripleEncodedProto, "https://a.test/cb?next=[url_redacted]", `${label}: nextTripleEncodedProto`);
    assert.strictEqual(val.pathEncodedUrl, "https://a.test/https%3A%2F%2Ffiles.test%2Fx%3Fcode%3DREDACTED", `${label}: pathEncodedUrl`);
    assert.strictEqual(
      val.urlDepth4,
      "https://a.test/0?next=https://a.test/1?next=https://a.test/2?next=https://a.test/3?next=https://leaf.test/x?code=REDACTED",
      `${label}: urlDepth4`,
    );
    assert.strictEqual(
      val.urlDepth5,
      "https://a.test/0?next=https://a.test/1?next=https://a.test/2?next=https://a.test/3?next=https://a.test/4?next=[url_redacted]",
      `${label}: urlDepth5`,
    );
    assert.strictEqual(val.a.b.c.d.e.f.url, "See https://example.test/deep7?code=REDACTED&ok=1", `${label}: deep7 url`);
    assert.strictEqual(val.a.b.c.d.e.f.badPort, "https://example.test:bad/x?code=REDACTED", `${label}: deep7 badPort`);
  };
  const leakPattern = /u:p|u%3Ap%40|o'neil|sk-demo|CEAPRIVLIVE|CEAHREFLIVE|CEAMATCHLIVE|QUOTLIVE|WRAPPEDLIVE|ADJPRIVLIVE|files\.test\/PRIVATE|PRIVATE_QL|PRIVATE_HL|PRIVATE_QOL|PRIVATE_PARENL|PRIVATE_DQUOTEL|PRIVATE_ESCJSONL|PRIVATE_SLASHL|PRIVATE_TPREFL|PRIVATE_UNCLSL|PRIVATE_INFL|PRIVATE_UTF8L|PRIVATE_M1L|PRIVATE_M2L|PRIVATE_M3L|PRIVATE_SP20L|PRIVATE_NODESL|PRIVATE_PQHL|PRIVATE_KSL|PRIVATE_KSEL|PRIVATE_U20L|PRIVATE_TRUNCL|SECRET_JSONLIVE|PRIVATE_NEXTL|PRIVATE_MIXL|PRIVATE_MDQLIVE|PRIVATE_MD2520L|PRIVATE_PCT2520L|PRIVATE_PATH2520L|PRIVATE_SPACEL|PRIVATE_DBLLIVE|PRIVATE_TRPLIVE|PRIVATE_PATHL|LEAF4LIVE|LEAF5LIVE|DEEP7LIVE|BADPORTLIVE|OVERDEEP35LIVE|AlphaValue42|BATCHVALLIVE/;
  for (const pid of ["gemini", "qwen", "glm", "openai", "custom"]) {
    const msgs = PROVIDER_ADAPTERS[pid].buildToolResponseMessages("c4", "browser", deepPayload);
    const serialized = JSON.stringify(msgs);
    assert.doesNotMatch(
      serialized,
      leakPattern,
      `Provider ${pid} leaked deep/malformed/single-quote/adjacent/encoded/paren/depth/batch value URL`,
    );
    // Parse out the exact structured receipt object for EACH provider and assert strictEqual per key!
    const parsedReceipt = pid === "gemini"
      ? msgs[0].toolResponse.functionResponses[0].response
      : JSON.parse(msgs[0].item.output);
    assertExactDeepValue(parsedReceipt.value, `provider:${pid}`);
    assert.match(JSON.stringify(parsedReceipt.value.overDeep35), /\[truncated\]/);
  }
  const respondedDeep = [];
  const tasksDeep = createLiveTasks({
    executeTool: async () => ({ exitCode: 0, result: deepPayload }),
    emit: () => {},
    current: () => true,
    respond: async (_ev, output) => respondedDeep.push(output),
    log: () => {},
  });
  tasksDeep.begin("batch");
  await tasksDeep.enqueue({ id: "lt_deep", name: "browser", args: { action: "batch", steps: [{ action: "evaluate", script: "x" }] } });
  assert.equal(respondedDeep.length, 1);
  assertExactDeepValue(respondedDeep[0].value, "liveTasks");
  assert.match(String(respondedDeep[0].results[0].value), /\[url_truncated\]/);
  assert.doesNotMatch(JSON.stringify(respondedDeep[0]), leakPattern);

  // 6. P1-9: Hard tree-wide node budget invariant (root + all containers + all scalars + all "[truncated]" <= 10,000)!
  const countTreeNodes = (node) => {
    if (Array.isArray(node)) {
      let sum = 1;
      for (const it of node) sum += countTreeNodes(it);
      return sum;
    }
    if (node && typeof node === "object") {
      let sum = 1;
      for (const v of Object.values(node)) sum += countTreeNodes(v);
      return sum;
    }
    return 1;
  };
  const wide10001 = Array.from({ length: 10_001 }, (_, i) => `item-${i}`);
  const cleanWide = sanitizeOutboundToolReceipt(wide10001);
  assert.ok(Array.isArray(cleanWide));
  assert.ok(cleanWide.length < 10_001, `Expected 10,001-string array truncated within 10,000 node budget, got ${cleanWide.length}`);
  assert.ok(countTreeNodes(cleanWide) <= 10_000, `Expected <= 10,000 total nodes, got ${countTreeNodes(cleanWide)}`);
  assert.equal(cleanWide[cleanWide.length - 1], "[truncated]");

  // 9,999 nested sub-arrays (first has 9,998 scalars, remaining 9,998 non-empty OR empty): MUST stay <= 10,000 total nodes!
  const nestedNonEmpty = [Array(9_998).fill("a"), ...Array.from({ length: 9_998 }, () => ["b"])];
  const cleanNestedNE = sanitizeOutboundToolReceipt(nestedNonEmpty);
  assert.ok(
    countTreeNodes(cleanNestedNE) <= 10_000,
    `9,999 nested non-empty sub-arrays exceeded 10,000 total nodes: ${countTreeNodes(cleanNestedNE)}`,
  );
  assert.ok(cleanNestedNE.includes("[truncated]"));

  const nestedMixedEmpty = [Array(9_998).fill("a"), ...Array.from({ length: 9_998 }, () => [])];
  const cleanNestedME = sanitizeOutboundToolReceipt(nestedMixedEmpty);
  assert.ok(countTreeNodes(cleanNestedME) <= 10_000);
  assert.equal(cleanNestedME[0], "[truncated]");
  assert.deepEqual(cleanNestedME[1], []);

  const nestedTwo = [Array(9_998).fill("a"), ["b"]];
  const cleanNestedTwo = sanitizeOutboundToolReceipt(nestedTwo);
  assert.ok(countTreeNodes(cleanNestedTwo) <= 10_000);
  assert.equal(cleanNestedTwo[1], "[truncated]");
}

// ---------------------------------------------------------------------------
// 7. Audit regression: probeLiveProviderConnection WS close object destructuring,
//    live-tasks observe_current exclusion for tabs/url/title, and batch modalKind scrubbing
// ---------------------------------------------------------------------------
{
  const { probeLiveProviderConnection } = await import("../runtime/live-providers.mjs");
  const probeRes = await probeLiveProviderConnection({
    provider: "openai",
    apiKey: "sk-probe-secret-1234",
    wsUrl: "wss://api.openai.com/v1/realtime",
    timeoutMs: 1000,
    wsConnector: () => {
      const ws = new EventEmitter();
      ws.close = () => {};
      setTimeout(() => ws.emit("close", { code: 4001, reason: "bad_auth_sk-probe-secret-1234" }), 10);
      return ws;
    },
  });
  assert.equal(probeRes.ok, false);
  assert.match(String(probeRes.message || ""), /bad_auth_\[REDACTED\]/);
  assert.equal(String(probeRes.message || "").includes("sk-probe-secret-1234"), false, "Probe message must redact API key");

  const probeCodeOnly = await probeLiveProviderConnection({
    provider: "openai",
    apiKey: "sk-probe-secret-1234",
    wsUrl: "wss://api.openai.com/v1/realtime",
    timeoutMs: 1000,
    wsConnector: () => {
      const ws = new EventEmitter();
      ws.close = () => {};
      setTimeout(() => ws.emit("close", { code: 4001, reason: "" }), 10);
      return ws;
    },
  });
  assert.equal(probeCodeOnly.ok, false);
  assert.match(String(probeCodeOnly.message || ""), /4001/);

  // tabs/url/title MUST NOT get observe_current: true injected
  const receivedArgs = [];
  const tasksObs = createLiveTasks({
    executeTool: async (_name, args) => {
      receivedArgs.push({ ...args });
      return { exitCode: 0, result: { ok: true, action: args.action } };
    },
    emit: () => {},
    current: () => true,
    respond: async () => {},
    log: () => {},
  });
  tasksObs.begin("obs-check");
  for (const act of ["tabs", "url", "title", "snapshot"]) {
    await tasksObs.enqueue({ id: `lt_${act}`, name: "browser", args: { action: act } });
  }
  const byAct = Object.fromEntries(receivedArgs.map((a) => [a.action, a]));
  assert.equal(byAct.tabs.observe_current, undefined, "tabs must not force observe_current=true");
  assert.equal(byAct.url.observe_current, undefined, "url must not force observe_current=true");
  assert.equal(byAct.title.observe_current, undefined, "title must not force observe_current=true");
  assert.equal(byAct.snapshot.observe_current, true, "snapshot should still get observe_current=true");

  // Sensitive batch sub-step must strip modalKind and modalCloseable
  const scrubbedBatchResponses = [];
  const tasksScrub = createLiveTasks({
    executeTool: async () => ({
      exitCode: 1,
      result: {
        action: "batch",
        results: [
          {
            step: 1,
            action: "click",
            ok: false,
            errorCategory: "pointer_intercepted_modal",
            modalKind: "payment",
            modalCloseable: false,
            errorSensitive: true,
            error: "blocked by sensitive modal",
          },
        ],
      },
    }),
    emit: () => {},
    current: () => true,
    respond: async (_ev, output) => scrubbedBatchResponses.push(output),
    log: () => {},
  });
  tasksScrub.begin("scrub-modal");
  await tasksScrub.enqueue({ id: "lt_sm", name: "browser", args: { action: "batch", steps: [{ action: "click", ref: 1 }] } });
  assert.equal(scrubbedBatchResponses.length, 1);
  const sub = scrubbedBatchResponses[0].results[0];
  assert.equal(sub.modalKind, undefined, "Sensitive batch sub-step must scrub modalKind");
  assert.equal(sub.modalCloseable, undefined, "Sensitive batch sub-step must scrub modalCloseable");
}
console.log("PASS test_live_reliability.mjs");
