import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { Playback, Resampler, microphoneOptions } from "../runtime/live-audio.mjs";
import { createLiveEngine, safeDiagnostic, validVisionFrame } from "../runtime/live-engine.mjs";
import { PROVIDER_ADAPTERS } from "../runtime/live-providers.mjs";
import { createLiveTasks } from "../runtime/live-tasks.mjs";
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
peer.deliver({ type: "conversation.item.input_audio_transcription.completed", transcript: "请帮我点一下搜索框" });
peer.deliver({ type: "response.audio_transcript.delta", delta: "我先帮你看一下页面" });
peer.deliver({ type: "response.audio.delta", delta: "AAAA" });
peer.deliver({ type: "response.done" });
assert.ok(events.some(e => e.type === "audio" && e.data === "AAAA"));
assert.ok(events.some(e => e.type === "transcript" && e.role === "model" && e.text === "我先帮你看一下页面"));
assert.equal(events.filter(e => e.type === "interrupted").length, 1);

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
await delay(460);
assert.equal(peers.length, 3);
const trace = engine.debugApi("show").rows;
assert.ok(trace.some(r => r.event === "user" && r.text === "请帮我点一下搜索框"));
assert.ok(trace.some(r => r.event === "model" && !r.blocked && r.text === "我先帮你看一下页面"));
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
console.log("PASS test_live_reliability.mjs");
