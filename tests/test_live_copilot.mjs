#!/usr/bin/env node
// Comprehensive unit + Mock-WS integration tests for CloudDive Multi-Provider Realtime Engine:
//   - All 5 pure-WS providers: gemini, qwen, glm, openai, custom
//   - Auth headers / query strings, setup payloads, audio/video input (incl. Qwen silent PCM primer)
//   - Tool call + tool response, interrupt / response.cancel, hot switch_provider mid-session
//   - Local live/copilot-server.mjs zero key exposure in HTML & /api/session-info
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import {
  COPILOT_FUNCTION_DECLARATIONS,
  DEFAULT_LIVE_MODEL,
  GEMINI_LIVE_WS_BASE,
  GLM_REALTIME_WS_BASE,
  OPENAI_REALTIME_WS_BASE,
  PROVIDER_ADAPTERS,
  PROVIDER_ORDER,
  QWEN_REALTIME_WS_BASE,
  buildGeminiSetupMessage,
  buildRealtimeAudioMessage,
  buildRealtimeTextMessage,
  buildRealtimeVideoMessage,
  buildToolResponseMessage,
  createCopilotServer,
  mapCopilotToolToGatewayRequest,
  resolveLiveProviderConfig,
} from "../live/copilot-server.mjs";
import { createLiveEngine } from "../runtime/live-engine.mjs";
import { connectUpstreamWebSocket, isSecretEnvKey } from "../runtime/live-providers.mjs";
import { decodeWsFrames, encodeWsFrame } from "../runtime/stream.mjs";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

// 1. Protocol & adapter metadata assertions
assert.equal(DEFAULT_LIVE_MODEL, "gemini-4-live");
assert.ok(GEMINI_LIVE_WS_BASE.includes("v1beta.GenerativeService.BidiGenerateContent"));
assert.ok(QWEN_REALTIME_WS_BASE.includes("dashscope.aliyuncs.com/api-ws/v1/realtime"));
assert.ok(GLM_REALTIME_WS_BASE.includes("open.bigmodel.cn/api/paas/v4/realtime"));
assert.ok(OPENAI_REALTIME_WS_BASE.includes("api.openai.com/v1/realtime"));
assert.deepEqual(PROVIDER_ORDER, ["qwen", "glm", "gemini", "openai", "custom"]);

const setup = buildGeminiSetupMessage({ model: "gemini-4-live", voice: "Kore" });
assert.equal(setup.setup.model, "models/gemini-4-live");
assert.deepEqual(setup.setup.contextWindowCompression, { slidingWindow: {} });
assert.deepEqual(setup.setup.generationConfig.responseModalities, ["AUDIO"]);
assert.equal(setup.setup.generationConfig.speechConfig.languageCode, "cmn-CN");
assert.equal(setup.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, "Kore");
assert.ok(setup.setup.inputAudioTranscription);
assert.ok(setup.setup.outputAudioTranscription);

const decls = setup.setup.tools[0].functionDeclarations;
assert.deepEqual(decls.map((d) => d.name), ["desktop", "browser", "exec", "overlay", "control"]);
for (const d of decls) {
  assert.equal(d.behavior, "NON_BLOCKING", `Tool ${d.name} must declare behavior=NON_BLOCKING for Gemini 4 Live`);
}
assert.equal(COPILOT_FUNCTION_DECLARATIONS.length, 5);

// 2. Realtime input builders & secret env detector
const audMsg = buildRealtimeAudioMessage("AAAA");
assert.deepEqual(audMsg, { realtimeInput: { audio: { data: "AAAA", mimeType: "audio/pcm;rate=16000" } } });
const vidMsg = buildRealtimeVideoMessage("BBBB");
assert.deepEqual(vidMsg, { realtimeInput: { video: { data: "BBBB", mimeType: "image/jpeg" } } });
assert.deepEqual(buildRealtimeTextMessage("open settings"), { realtimeInput: { text: "open settings" } });
assert.deepEqual(buildToolResponseMessage("call-1", "desktop", { ok: true }), {
  toolResponse: { functionResponses: [{ id: "call-1", name: "desktop", response: { ok: true }, scheduling: "WHEN_IDLE" }] },
});

for (const k of [
  "CNB_TOKEN",
  "CLOUDDIVE_API_TOKEN",
  "CLOUDDIVE_ARCHIVE_KEY",
  "GEMINI_API_KEY",
  "DASHSCOPE_API_KEY",
  "ZHIPU_API_KEY",
  "OPENAI_API_KEY",
  "CLOUDDIVE_LIVE_API_KEY",
  "CLOUDDIVE_LIVE_WS_URL",
]) {
  assert.equal(isSecretEnvKey(k), true, `${k} must be classified as a secret env key`);
}
assert.equal(isSecretEnvKey("PATH"), false);
assert.equal(isSecretEnvKey("HOME"), false);

// 3. Tool routing to CloudDive gateway
assert.deepEqual(mapCopilotToolToGatewayRequest("desktop", { action: "click", x: 10, y: 20 }), {
  method: "POST",
  path: "/desktop",
  body: { args: { action: "click", x: 10, y: 20 } },
});
assert.deepEqual(mapCopilotToolToGatewayRequest("browser", { action: "open", url: "https://example.com" }), {
  method: "POST",
  path: "/browser",
  body: { args: { action: "open", url: "https://example.com" } },
});
assert.deepEqual(mapCopilotToolToGatewayRequest("exec", { command: "ls -la" }), {
  method: "POST",
  path: "/exec",
  body: { command: "ls -la", cwd: "/workspace", timeoutMs: 60000 },
});
assert.deepEqual(mapCopilotToolToGatewayRequest("overlay", { type: "clear" }), {
  method: "POST",
  path: "/overlay",
  body: { type: "clear" },
});
assert.deepEqual(mapCopilotToolToGatewayRequest("control", { action: "user" }), {
  method: "POST",
  path: "/control",
  body: { control: "user" },
});
assert.deepEqual(mapCopilotToolToGatewayRequest("control", { action: "status" }), {
  method: "GET",
  path: "/status",
});
assert.throws(() => mapCopilotToolToGatewayRequest("unknown_tool", {}));

// 4. Qwen precondition check: sends 100ms silent PCM16 primer BEFORE first image if no audio sent yet
const qwenVidNoAudio = PROVIDER_ADAPTERS.qwen.buildVideoMessages("FAKEJPEG", { hasSentAudio: false });
assert.equal(qwenVidNoAudio.length, 2, "Qwen must prepend silent PCM primer before first image when no audio sent");
assert.equal(qwenVidNoAudio[0].type, "input_audio_buffer.append");
assert.equal(qwenVidNoAudio[1].type, "input_image_buffer.append");
assert.equal(qwenVidNoAudio[1].image, "FAKEJPEG");
const qwenVidWithAudio = PROVIDER_ADAPTERS.qwen.buildVideoMessages("FAKEJPEG", { hasSentAudio: true });
assert.equal(qwenVidWithAudio.length, 1);
assert.equal(qwenVidWithAudio[0].type, "input_image_buffer.append");

// GLM video frame check
const glmVid = PROVIDER_ADAPTERS.glm.buildVideoMessages("GLMJPEG");
assert.equal(glmVid[0].type, "input_audio_buffer.append_video_frame");
assert.equal(glmVid[0].video_frame, "GLMJPEG");

// OpenAI video frame check
const oaVid = PROVIDER_ADAPTERS.openai.buildVideoMessages("OAIJPEG");
assert.equal(oaVid[0].type, "conversation.item.create");
assert.equal(oaVid[0].item.content[0].image_url, "data:image/jpeg;base64,OAIJPEG");

// 5. Full Mock Realtime WS Server testing ALL 5 providers + tools + interrupt + hot switch_provider
const mockSessions = [];
const mockUpstream = createServer();
mockUpstream.on("upgrade", (req, sock, head) => {
  const wsKey = req.headers["sec-websocket-key"];
  const accept = createHash("sha1").update(wsKey + WS_GUID).digest("base64");
  sock.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  const url = new URL(req.url || "/", "http://127.0.0.1");
  const dialect = url.pathname.replace(/^\/+/, "").split("/")[0] || "custom";
  const rec = {
    dialect,
    url: req.url,
    auth: req.headers.authorization || "",
    messages: [],
  };
  mockSessions.push(rec);

  const sendJson = (obj) => {
    if (!sock.destroyed) sock.write(encodeWsFrame(0x01, Buffer.from(JSON.stringify(obj), "utf8")));
  };

  let rx = head?.length ? Buffer.from(head) : Buffer.alloc(0);
  const onData = () => {
    const { frames, remaining } = decodeWsFrames(rx);
    rx = remaining;
    for (const f of frames) {
      if (f.opcode === 0x08) { sock.destroy(); return; }
      if (f.opcode !== 0x01) continue;
      const msg = JSON.parse(f.payload.toString("utf8"));
      rec.messages.push(msg);

      if (dialect === "gemini") {
        if (msg.setup) {
          sendJson({ setupComplete: {} });
        } else if (msg.realtimeInput?.text) {
          sendJson({
            toolCall: {
              functionCalls: [{ id: "g-call-1", name: "overlay", args: { type: "callout", text: "hi-gemini" } }],
            },
          });
        } else if (msg.toolResponse) {
          sendJson({
            serverContent: {
              outputTranscription: { text: "Gemini完成" },
              modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AQIDBA==" } }] },
              turnComplete: true,
            },
          });
        } else if (msg.realtimeInput?.audio) {
          sendJson({ serverContent: { interrupted: true } });
        }
      } else {
        // OpenAI / Qwen / GLM / Custom dialect
        if (msg.type === "session.update") {
          sendJson({ type: "session.updated", session: msg.session });
        } else if (msg.type === "response.create" && !rec.sentTool) {
          rec.sentTool = true;
          if (dialect === "glm") {
            sendJson({
              type: "response.output_item.added",
              item: { type: "function_call", call_id: `${dialect}-call-1`, name: "overlay" },
            });
            sendJson({
              type: "response.output_item.done",
              item: {
                type: "function_call",
                call_id: `${dialect}-call-1`,
                name: "overlay",
                arguments: JSON.stringify({ type: "callout", text: `hi-${dialect}` }),
              },
            });
          } else {
            sendJson({
              type: "response.function_call_arguments.done",
              call_id: `${dialect}-call-1`,
              name: "overlay",
              arguments: JSON.stringify({ type: "callout", text: `hi-${dialect}` }),
            });
          }
        } else if (msg.type === "conversation.item.create" && msg.item?.type === "function_call_output") {
          const audioEvt = dialect === "openai" ? "response.output_audio.delta" : "response.audio.delta";
          const txEvt = dialect === "openai" ? "response.output_audio_transcript.delta" : "response.audio_transcript.delta";
          sendJson({ type: audioEvt, delta: "AQIDBA==" });
          sendJson({ type: txEvt, delta: `${dialect}完成` });
          sendJson({ type: "response.done" });
        } else if (msg.type === "input_audio_buffer.append" && !rec.sentInterrupt) {
          rec.sentInterrupt = true;
          sendJson({ type: "input_audio_buffer.speech_started" });
        } else if (msg.type === "response.cancel") {
          sendJson({ type: "response.cancelled" });
        }
      }
    }
  };
  onData();
  sock.on("data", (chunk) => {
    rx = Buffer.concat([rx, chunk]);
    onData();
  });
});
await new Promise((r) => mockUpstream.listen(0, "127.0.0.1", r));
const upPort = mockUpstream.address().port;

const toolCalls = [];
const mockEnv = {
  DASHSCOPE_API_KEY: "sk-test-qwen-secret",
  ZHIPU_API_KEY: "sk-test-glm-secret",
  GEMINI_API_KEY: "dummy-test-gemini-key",
  OPENAI_API_KEY: "sk-test-openai-secret",
  CLOUDDIVE_LIVE_WS_URL: `ws://127.0.0.1:${upPort}/custom`,
  CLOUDDIVE_LIVE_API_KEY: "sk-test-custom-secret",
  CLOUDDIVE_LIVE_MODEL: "my-custom-realtime",
  DASHSCOPE_REALTIME_URL: `ws://127.0.0.1:${upPort}/qwen`,
  GLM_REALTIME_URL: `ws://127.0.0.1:${upPort}/glm`,
  GEMINI_REALTIME_URL: `ws://127.0.0.1:${upPort}/gemini`,
  OPENAI_REALTIME_URL: `ws://127.0.0.1:${upPort}/openai`,
};

// Verify zero secret leakage in resolveLiveProviderConfig().publicInfo
const cfgCheck = resolveLiveProviderConfig(mockEnv);
assert.equal(cfgCheck.publicInfo.available, true);
assert.equal(cfgCheck.publicInfo.defaultProvider, "qwen");
const pubText = JSON.stringify(cfgCheck.publicInfo);
for (const secret of [
  "sk-test-qwen-secret",
  "sk-test-glm-secret",
  "dummy-test-gemini-key",
  "sk-test-openai-secret",
  "sk-test-custom-secret",
]) {
  assert.ok(!pubText.includes(secret), `Secret leaked in publicInfo: ${secret}`);
}

// Mount liveEngine on a local HTTP test server
const liveEngine = createLiveEngine({
  env: mockEnv,
  executeTool: async (name, args) => {
    toolCalls.push({ name, args });
    return { ok: true, count: 1, items: [args] };
  },
  captureFrameBase64: async () => "RkFLRUpQRUc=",
});
const engineSrv = createServer();
engineSrv.on("upgrade", (req, sock, head) => liveEngine.handleUpgrade(req, sock, head));
await new Promise((r) => engineSrv.listen(0, "127.0.0.1", r));
const engPort = engineSrv.address().port;

async function openClientWs(url) {
  const ws = connectUpstreamWebSocket(url);
  const events = [];
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  ws.on("message", (raw) => {
    events.push(JSON.parse(raw.toString("utf8")));
  });
  const waitFor = async (pred, timeoutMs = 3000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const hit = events.find(pred);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`Timed out waiting for event. Seen: ${JSON.stringify(events)}`);
  };
  return { ws, events, waitFor };
}

try {
  // Test each of the 5 providers end-to-end (handshake + auth + setup + vision + text->tool->audio+transcript + interrupt)
  for (const pid of ["qwen", "glm", "gemini", "openai", "custom"]) {
    const sessBefore = mockSessions.length;
    const { ws, events, waitFor } = await openClientWs(`ws://127.0.0.1:${engPort}/viewer/live?provider=${pid}`);
    const ready = await waitFor((e) => e.type === "ready" && e.provider === pid);
    assert.equal(ready.inputSampleRate, pid === "openai" || pid === "custom" ? 24000 : 16000);
    if (pid === "gemini") {
      assert.equal(ready.model, "gemini-4-live", "CLOUDDIVE_LIVE_MODEL for custom must not override gemini model");
    }
    await waitFor((e) => e.type === "vision_frame");

    // Trigger text -> mock upstream emits tool_call -> liveEngine runs overlay -> returns tool_result -> mock emits audio+transcript
    ws.send(JSON.stringify({ type: "text", text: `hello-${pid}` }));
    const tr = await waitFor((e) => e.type === "tool_result" && e.name === "overlay");
    assert.equal(tr.ok, true);
    const aud = await waitFor((e) => e.type === "audio");
    assert.equal(aud.data, "AQIDBA==");
    const tx = await waitFor((e) => e.type === "transcript" && e.role === "model");
    assert.ok(tx.text.includes("完成"), `Unexpected transcript for ${pid}: ${tx.text}`);

    // Send audio -> triggers interrupted; send interrupt -> verifies response.cancel on OpenAI-family
    ws.send(JSON.stringify({ type: "audio", data: "AAAAAA==" }));
    await waitFor((e) => e.type === "interrupted");
    ws.send(JSON.stringify({ type: "interrupt" }));
    await new Promise((r) => setTimeout(r, 60));

    const rec = mockSessions[sessBefore];
    assert.equal(rec.dialect, pid);
    if (pid === "gemini") {
      assert.ok(rec.url.includes("key=dummy-test-gemini-key"));
    } else {
      assert.ok(rec.auth.startsWith("Bearer sk-test-"), `Missing Bearer auth header for ${pid}: ${rec.auth}`);
      assert.ok(rec.messages.some((m) => m.type === "response.cancel"), `Missing response.cancel for ${pid}`);
    }
    if (pid === "qwen") {
      const firstAudioIdx = rec.messages.findIndex((m) => m.type === "input_audio_buffer.append");
      const firstImgIdx = rec.messages.findIndex((m) => m.type === "input_image_buffer.append");
      assert.ok(firstAudioIdx >= 0 && firstImgIdx > firstAudioIdx, "Qwen must send silent audio primer before image frame");
    }
    ws.close(1000, "done");
    await new Promise((r) => setTimeout(r, 40));
  }

  // Test hot switch_provider mid-session (qwen -> glm -> openai on the SAME client WebSocket!)
  const { ws: sws, events: sev, waitFor: swait } = await openClientWs(`ws://127.0.0.1:${engPort}/viewer/live?provider=qwen`);
  await swait((e) => e.type === "ready" && e.provider === "qwen");
  sws.send(JSON.stringify({ type: "switch_provider", provider: "glm" }));
  const glmReady = await swait((e) => e.type === "ready" && e.provider === "glm");
  assert.equal(glmReady.inputSampleRate, 16000);
  sws.send(JSON.stringify({ type: "switch_provider", provider: "openai" }));
  const oaReady = await swait((e) => e.type === "ready" && e.provider === "openai");
  assert.equal(oaReady.inputSampleRate, 24000);
  sws.close(1000, "done");
  assert.ok(sev.some((e) => e.type === "session_meta" && e.provider === "openai"));
} finally {
  liveEngine.shutdown();
  engineSrv.close();
  mockUpstream.close();
}

// 6. Local live/copilot-server.mjs serves multi-provider UI and NEVER leaks any API key or token
const { server } = createCopilotServer({
  host: "127.0.0.1",
  port: 0,
  env: {},
  gatewayUrl: "https://example.cnb.run",
  apiToken: "super-secret-clouddive-token-1234",
  viewerEmbedUrl: "https://example.cnb.run/viewer/index.html?embed=1",
  dashscopeApiKey: "sk-dashscope-super-secret",
  geminiApiKey: "dummy-super-secret-gemini-key",
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
try {
  const html = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text());
  assert.ok(html.includes("CloudDive Live"));
  assert.ok(html.includes('id="providerSelect"'));
  assert.ok(!html.includes("dummy-super-secret-gemini-key"));
  assert.ok(!html.includes("sk-dashscope-super-secret"));
  assert.ok(!html.includes("super-secret-clouddive-token-1234"));

  const infoText = await fetch(`http://127.0.0.1:${port}/api/session-info`).then((r) => r.text());
  assert.ok(!infoText.includes("dummy-super-secret-gemini-key"), "GEMINI_API_KEY leaked!");
  assert.ok(!infoText.includes("sk-dashscope-super-secret"), "DASHSCOPE_API_KEY leaked!");
  assert.ok(!infoText.includes("super-secret-clouddive-token-1234"), "CLOUDDIVE_API_TOKEN leaked!");
  const info = JSON.parse(infoText);
  assert.equal(info.available, true);
  assert.equal(info.hasGeminiKey, true);
  assert.equal(info.defaultProvider, "qwen");
  assert.equal(info.providers.length, 5);
} finally {
  server.close();
}

console.log("PASS test_live_copilot.mjs (5 providers Mock WS: qwen/glm/gemini/openai/custom, Qwen audio primer, tools, interrupt, hot switch_provider, zero key leak)");
