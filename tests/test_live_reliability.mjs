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
  executeTool: async (name, args) => { calls.push(args.action); return { exitCode: 0, result: { ok: true, url: args.url } }; },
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
peer.deliver({ type: "input_audio_buffer.speech_started" });
peer.deliver({ type: "conversation.item.input_audio_transcription.completed", transcript: "请帮我打开示例网站" });
peer.deliver({ type: "response.audio_transcript.delta", delta: "已经打开了" });
peer.deliver({ type: "response.audio.delta", delta: "AAAA" });
peer.deliver({ type: "response.done" });
assert.ok(!events.some(e => e.type === "audio" || e.role === "model"));
assert.equal(peer.sent.filter(m => m.type === "response.create").length, 1);
const item = { type: "function_call", name: "browser", call_id: "open-1",
  arguments: JSON.stringify({ action: "open", url: "https://example.org" }) };
peer.deliver({ type: "response.done", response: { output: [item] } });
peer.deliver({ type: "response.output_item.done", item });
await delay(5);
assert.deepEqual(calls, ["open"]);
assert.equal(events.filter(e => e.type === "tool_result" && e.ok).length, 1);
peer.deliver({ type: "response.audio.delta", delta: "AAAA" });
assert.equal(events.at(-1).type, "audio");
input({ type: "text", text: "刷新网页" });
peer.deliver({ type: "response.done" });
peer.deliver({ type: "response.done" });
assert.ok(events.some(e => e.type === "task_state" && e.state === "failed"));
assert.deepEqual(calls, ["open"]);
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
assert.ok(trace.some(r => r.event === "user" && r.text === "请帮我打开示例网站"));
assert.ok(trace.some(r => r.event === "model" && r.blocked && r.text === "已经打开了"));
assert.ok(trace.some(r => r.event === "missing_tool_retry"));
assert.equal(trace.filter(r => r.event === "tool_call").length, 1);
assert.ok(trace.some(r => r.event === "tool_result" && r.ok && r.action === "open" && r.turn === 1));
assert.ok(!JSON.stringify(trace).includes("AAAA"));
input({ type: "debug", action: "off" });
assert.equal(events.at(-1).enabled, false);
input({ type: "debug", action: "clear" });
assert.equal(engine.debugApi("show").entries, 0);
engine.shutdown();

const results = [], executed = [];
const queue = createLiveTasks({
  current: () => true, emit: msg => results.push(msg), log() {}, async respond() {},
  retry: () => assert.fail("must not retry a failed mutation"),
  async executeTool(name, args) {
    executed.push(args.action);
    await delay(5);
    if (executed.length === 2) return { ok: true };
    return { exitCode: 1, result: { ok: false, error: "Execution context was destroyed" } };
  },
});
await Promise.all(["snapshot", "click", "type"].map(action => queue.enqueue({ name: "browser", id: action, args: { action } })));
assert.deepEqual(executed, ["snapshot", "snapshot", "click"]);
assert.deepEqual(results.filter(e => e.type === "tool_result").map(e => e.ok), [true, false, false]);
assert.equal(queue.blockReply(), true);
queue.complete();

// A ready model, incoming speech or a permission change alone cannot turn the
// listening indicator green. Only packets from a live local track can do so.
{
  const { createVoiceSession } = await import("../runtime/live-audio.mjs");
  const permission = new EventTarget();
  permission.state = "prompt";
  const elements = new Map();
  globalThis.document = Object.assign(new EventTarget(), {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, { style: {}, replaceChildren() {}, add() {} });
      return elements.get(id);
    },
  });
  globalThis.Option = class {};
  let processor;
  const track = { readyState: "live", enabled: true, label: "MacBook Air Microphone", stop() { this.readyState = "ended"; } };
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
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: {
    platform: "MacIntel", userAgent: "Chrome/159", permissions: { query: async () => permission },
    mediaDevices: {
      enumerateDevices: async () => permission.state === "granted" ? devices : [],
      getUserMedia: async opts => {
        opened.push(opts.audio.deviceId.exact);
        return { getTracks: () => [track], getAudioTracks: () => [track] };
      },
    },
  } });
  const status = {}, indicator = {};
  const voice = createVoiceSession({ status, indicator, socket: () => null });
  voice.unlock();
  voice.handle({ type: "ready", provider: "qwen" });
  await delay(0);
  voice.handle({ type: "transcript", role: "model", text: "test" });
  assert.match(status.textContent, /未开麦/);
  assert.equal(document.getElementById("micSettings").hidden, false);
  assert.deepEqual(opened, []);
  permission.state = "granted";
  permission.dispatchEvent(new Event("change"));
  await delay(0);
  assert.deepEqual(opened, ["3"]);
  assert.doesNotMatch(status.textContent, /聆听中/);
  processor.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(1024) } });
  assert.match(status.textContent, /聆听中/);
  permission.state = "denied";
  permission.dispatchEvent(new Event("change"));
  assert.equal(track.readyState, "ended");
  assert.match(status.textContent, /未开麦/);
  voice.stop();
}
console.log("PASS test_live_reliability.mjs");
