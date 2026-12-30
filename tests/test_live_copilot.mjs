#!/usr/bin/env node
// Comprehensive unit + Mock-WS integration tests for CloudDive Multi-Provider Realtime Engine:
//   - All 5 pure-WS providers: gemini, qwen, glm, openai, custom
//   - Auth headers / query strings, setup payloads, audio/video input (incl. Qwen silent PCM primer)
//   - Tool call + tool response, interrupt / response.cancel, hot switch_provider mid-session
//   - Local live/copilot-server.mjs zero key exposure in HTML & /api/session-info
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  COPILOT_FUNCTION_DECLARATIONS,
  DEFAULT_LIVE_MODEL,
  GEMINI_LIVE_WS_BASE,
  GLM_REALTIME_WS_BASE,
  OPENAI_REALTIME_WS_BASE,
  PROVIDER_ADAPTERS,
  PROVIDER_ORDER,
  QWEN_REALTIME_WS_BASE,
  buildDefaultSystemInstruction,
  buildGeminiSetupMessage,
  buildRealtimeAudioMessage,
  buildRealtimeTextMessage,
  buildRealtimeVideoMessage,
  buildToolResponseMessage,
  createCopilotServer,
  mapCopilotToolToGatewayRequest,
  normalizeCopilotToolCall,
  resolveLiveProviderConfig,
  safeJsonParse,
} from "../live/copilot-server.mjs";
import { createLiveEngine } from "../runtime/live-engine.mjs";
import { connectUpstreamWebSocket, isSecretEnvKey } from "../runtime/live-providers.mjs";
import { decodeWsFrames, encodeWsFrame } from "../runtime/stream.mjs";

const JPEG = "/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYzLjEuMTAxAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAEsAAQEAAAAAAAAAAAAAAAAAAAAIAQEAAAAAAAAAAAAAAAAAAAAAEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgAEAAQAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8An8AH/9k=";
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
assert.deepEqual(decls.map((d) => d.name), ["web_search", "browser", "desktop", "exec", "overlay", "control"]);
for (const d of decls) {
  assert.equal(d.behavior, "NON_BLOCKING", `Tool ${d.name} must declare behavior=NON_BLOCKING for Gemini 4 Live`);
}
assert.equal(COPILOT_FUNCTION_DECLARATIONS.length, 6);

// 1b. Qwen 3.8 Realtime defaults & system instruction guidance
assert.equal(PROVIDER_ADAPTERS.qwen.defaultModel, "qwen3.8-omni-flash-realtime");
assert.equal(PROVIDER_ADAPTERS.qwen.defaultVoice, "Tina");
assert.deepEqual(PROVIDER_ADAPTERS.qwen.voices, ["Tina", "Serena", "Ryan", "Aiden"]);
const qwenConn = PROVIDER_ADAPTERS.qwen.buildConnection({ apiKey: "sk-test" });
assert.ok(qwenConn.url.includes("model=qwen3.8-omni-flash-realtime"));
const qwenSetup = PROVIDER_ADAPTERS.qwen.buildSetupMessages({});
assert.equal(qwenSetup[0].session.voice, "Tina");
assert.equal(qwenSetup[0].session.tools[0].name, "web_search");
assert.equal(qwenSetup[0].session.tools[1].name, "browser");
const zhInst = buildDefaultSystemInstruction("cmn-CN");
const originalZone = process.env.TZ;
try {
  process.env.TZ = "America/Los_Angeles";
  const now = new Date("2026-12-23T03:15:00Z");
  const localZh = buildDefaultSystemInstruction("cmn-CN", null, now);
  const localEn = buildDefaultSystemInstruction("en-US", null, now);
  assert.ok(localZh.includes("2026-12-22（周二）19:15 (America/Los_Angeles)"));
  assert.ok(localEn.includes("2026-12-22 (Tue) 19:15 (America/Los_Angeles)"));
  assert.match(localZh, /明天.*下周.*禁止猜测/);
  assert.match(localZh, /12306.*自动补全.*候选项.*查询.*tab.*URL/);
  assert.match(localEn, /tomorrow.*next week.*autocomplete.*tab and URL/);
} finally {
  if (originalZone == null) delete process.env.TZ;
  else process.env.TZ = originalZone;
}
assert.ok(zhInst.includes("web_search") && zhInst.includes("browser") && zhInst.includes("xdg-open"));
assert.ok(zhInst.includes("excerpt") && zhInst.includes("elements"));
assert.ok(zhInst.includes("snapshot") && zhInst.includes("Control+k") && zhInst.includes("ok=false"));
assert.doesNotMatch(zhInst, /douyin|抖音/i);
assert.ok(zhInst.includes("cn.bing.com"));
assert.ok(zhInst.includes("严禁嘴炮") && zhInst.includes("闲聊"));
const enInst = buildDefaultSystemInstruction("en-US");
assert.ok(enInst.includes("web_search") && enInst.includes("browser") && enInst.includes("xdg-open"));
assert.ok(enInst.includes("excerpt") && enInst.includes("elements"));
assert.ok(enInst.includes("snapshot") && enInst.includes("Control+k") && enInst.includes("ok=false"));
assert.doesNotMatch(enInst, /douyin|抖音/i);
assert.ok(enInst.includes("cn.bing.com"));
assert.ok(/no empty promises/i.test(enInst) && /background/i.test(enInst));
assert.doesNotMatch(JSON.stringify(COPILOT_FUNCTION_DECLARATIONS), /douyin|抖音/i);

// 1c. Truncated JSON repair & delta argument accumulation (including call_id/item_id aliasing & dedup)
assert.deepEqual(
  safeJsonParse('{"action": "launch", "command": "xdg-open https://www.douyin.com", "intent": "打开抖音网页'),
  { action: "launch", command: "xdg-open https://www.douyin.com", intent: "打开抖音网页" },
);
assert.deepEqual(safeJsonParse('{"action":"open","url":"https://www.douyin.com"'), {
  action: "open",
  url: "https://www.douyin.com",
});
assert.deepEqual(safeJsonParse('{"action":"open","url":"https://www.douyin.com\\'), {
  action: "open",
  url: "https://www.douyin.com",
});
assert.deepEqual(safeJsonParse('{"action":"click","x":100,"y":200,'), {
  action: "click",
  x: 100,
  y: 200,
});
assert.deepEqual(safeJsonParse('{"action":'), { raw: '{"action":' });
assert.deepEqual(safeJsonParse(""), {});

// Test delta accumulation with empty `done.arguments`, item_id/call_id aliasing, and output_item.done dedup
{
  const pendingCalls = new Map();
  const state = { pendingCalls };
  assert.deepEqual(
    PROVIDER_ADAPTERS.qwen.parseServerMessage(
      {
        type: "response.output_item.added",
        item: { id: "item_dy_1", call_id: "call_dy_1", type: "function_call", name: "browser", arguments: "" },
      },
      state,
    ),
    [],
  );
  // Delta arrives with only item_id in chunk 1 and call_id in chunk 2 (missing closing `"}`)
  assert.deepEqual(
    PROVIDER_ADAPTERS.qwen.parseServerMessage(
      {
        type: "response.function_call_arguments.delta",
        item_id: "item_dy_1",
        delta: '{"action":"open","url":"https://www.',
      },
      state,
    ),
    [],
  );
  assert.deepEqual(
    PROVIDER_ADAPTERS.qwen.parseServerMessage(
      {
        type: "response.function_call_arguments.delta",
        call_id: "call_dy_1",
        delta: "douyin.com",
      },
      state,
    ),
    [],
  );
  // `done` has empty `arguments: ""` -> falls back to buffered deltas + repairs truncated JSON
  const doneEvents = PROVIDER_ADAPTERS.qwen.parseServerMessage(
    {
      type: "response.function_call_arguments.done",
      item_id: "item_dy_1",
      arguments: "",
    },
    state,
  );
  assert.equal(doneEvents.length, 1);
  assert.equal(doneEvents[0].type, "tool_call");
  assert.equal(doneEvents[0].id, "call_dy_1");
  assert.equal(doneEvents[0].name, "browser");
  assert.deepEqual(doneEvents[0].args, { action: "open", url: "https://www.douyin.com" });

  // Subsequent `response.output_item.done` for same call MUST NOT dispatch a duplicate tool_call
  const dupEvents = PROVIDER_ADAPTERS.qwen.parseServerMessage(
    {
      type: "response.output_item.done",
      item: {
        id: "item_dy_1",
        call_id: "call_dy_1",
        type: "function_call",
        name: "browser",
        arguments: '{"action":"open","url":"https://www.douyin.com"}',
      },
    },
    state,
  );
  assert.deepEqual(dupEvents, [], "output_item.done after function_call_arguments.done must not duplicate tool_call");
}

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
assert.deepEqual(mapCopilotToolToGatewayRequest("web_search", { query: "lark-cli install", limit: 5 }), {
  method: "POST",
  path: "/web-search",
  body: { query: "lark-cli install", limit: 5 },
});
// web_search alias normalization (q / keyword / text -> query) and limit clamping
assert.deepEqual(normalizeCopilotToolCall("web_search", { q: "node 22", limit: 99 }), {
  name: "web_search",
  args: { query: "node 22", limit: 10 },
});
assert.deepEqual(normalizeCopilotToolCall("web_search", { keyword: "clouddive" }), {
  name: "web_search",
  args: { query: "clouddive" },
});
assert.deepEqual(normalizeCopilotToolCall("web_search", { text: "bing search" }), {
  name: "web_search",
  args: { query: "bing search" },
});
assert.throws(() => normalizeCopilotToolCall("web_search", {}), /Missing required 'query'/);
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

// 3b. Smart desktop(launch, xdg-open/google-chrome/open <url>) -> browser(open, url) fallback & strict action validation
assert.deepEqual(
  mapCopilotToolToGatewayRequest("desktop", {
    action: "launch",
    command: "xdg-open https://www.douyin.com",
    intent: "打开抖音",
  }),
  {
    method: "POST",
    path: "/browser",
    body: { args: { action: "open", url: "https://www.douyin.com", intent: "打开抖音" } },
  },
);
assert.deepEqual(
  mapCopilotToolToGatewayRequest("desktop", {
    action: "launch",
    command: "google-chrome --new-tab 'https://www.xiaohongshu.com/explore'",
  }),
  {
    method: "POST",
    path: "/browser",
    body: { args: { action: "open", url: "https://www.xiaohongshu.com/explore" } },
  },
);
assert.deepEqual(
  mapCopilotToolToGatewayRequest("desktop", {
    action: "launch",
    command: "open https://www.baidu.com",
  }),
  {
    method: "POST",
    path: "/browser",
    body: { args: { action: "open", url: "https://www.baidu.com" } },
  },
);
// Normal desktop app launch stays on /desktop
assert.deepEqual(
  mapCopilotToolToGatewayRequest("desktop", {
    action: "launch",
    command: "xfce4-terminal --working-directory=/workspace",
  }),
  {
    method: "POST",
    path: "/desktop",
    body: { args: { action: "launch", command: "xfce4-terminal --working-directory=/workspace" } },
  },
);
// Empty {} or unparsed { raw } MUST be rejected (not silently treated as screenshot!)
assert.throws(
  () => mapCopilotToolToGatewayRequest("desktop", {}),
  /Missing required 'action'.*browser.*example\.com/,
);
assert.throws(
  () => mapCopilotToolToGatewayRequest("desktop", { raw: '{"action":' }),
  /Malformed JSON arguments/,
);
assert.throws(
  () => mapCopilotToolToGatewayRequest("browser", {}),
  /Missing required 'action'.*browser.*example\.com/,
);
assert.throws(
  () => mapCopilotToolToGatewayRequest("browser", { raw: "broken" }),
  /Malformed JSON arguments/,
);
assert.equal(
  normalizeCopilotToolCall("desktop", { action: "launch", command: "xdg-open https://www.douyin.com" }).name,
  "browser",
);
// type / fill parameter normalization accepts value, content, or text
assert.equal(
  normalizeCopilotToolCall("browser", { action: "type", ref: 5, text: "中文搜索" }).args.value,
  "中文搜索",
);
assert.equal(
  normalizeCopilotToolCall("browser", { action: "fill", selector: "#kw", content: "测试内容" }).args.value,
  "测试内容",
);
assert.equal(
  normalizeCopilotToolCall("browser", { action: "type", text: "焦点输入" }).args.value,
  "焦点输入",
);
assert.equal(
  normalizeCopilotToolCall("desktop", { action: "type", content: "桌面中文" }).args.value,
  "桌面中文",
);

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
  rec.sendJson = msg => sendJson(msg);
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
        } else if (msg.type === "conversation.item.create" && msg.item?.type === "message") {
          const txt = msg.item?.content?.[0]?.text || "";
          rec.lastUserText = txt;
        } else if (msg.type === "response.create" && !rec.sentTool) {
          rec.sentTool = true;
          if (rec.lastUserText === "test-empty-args") {
            sendJson({
              type: "response.function_call_arguments.done",
              call_id: "qwen-empty-1",
              name: "desktop",
              arguments: "{}",
            });
          } else if (rec.lastUserText === "test-xdg-open-truncated") {
            sendJson({
              type: "response.output_item.added",
              item: { id: "item-xdg-1", call_id: "call-xdg-1", type: "function_call", name: "desktop", arguments: "" },
            });
            sendJson({
              type: "response.function_call_arguments.delta",
              item_id: "item-xdg-1",
              delta: '{"action":"launch","command":"xdg-open https://www.douyin.com","intent":"打开抖音网页',
            });
            sendJson({
              type: "response.function_call_arguments.done",
              item_id: "item-xdg-1",
              arguments: "",
            });
            sendJson({
              type: "response.output_item.done",
              item: { id: "item-xdg-1", call_id: "call-xdg-1", type: "function_call", name: "desktop", arguments: "" },
            });
          } else if (rec.lastUserText === "test-handoff-409") {
            sendJson({
              type: "response.function_call_arguments.done",
              call_id: "qwen-handoff-1",
              name: "browser",
              arguments: JSON.stringify({ action: "open", url: "https://www.douyin.com" }),
            });
          } else if (dialect === "glm") {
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
let simulateHandoff = false;
const liveEngine = createLiveEngine({
  env: mockEnv,
  executeTool: async (name, args) => {
    toolCalls.push({ name, args });
    if (simulateHandoff) {
      return { ok: false, httpStatus: 409, exitCode: 125, handoff: true, error: "Human controls desktop" };
    }
    return { ok: true, count: 1, items: [args], url: args?.url };
  },
  captureFrameBase64: async () => JPEG,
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

  // Test LiveEngine rejecting empty {} desktop args (MUST return ok=false & NOT call executeTool!)
  {
    const callsBefore = toolCalls.length;
    const { ws: ews, waitFor: ewait } = await openClientWs(`ws://127.0.0.1:${engPort}/viewer/live?provider=qwen`);
    await ewait((e) => e.type === "ready" && e.provider === "qwen");
    ews.send(JSON.stringify({ type: "text", text: "test-empty-args" }));
    const tr = await ewait((e) => e.type === "tool_result" && e.id === "qwen-empty-1");
    assert.equal(tr.ok, false, "Empty {} args MUST fail with ok=false");
    assert.equal(tr.handoff, false);
    assert.ok(String(tr.error || "").includes("Missing required 'action'"));
    assert.equal(toolCalls.length, callsBefore, "Rejected empty {} call must NOT reach executeTool");
    ews.close(1000, "done");
    await new Promise((r) => setTimeout(r, 40));
  }

  // Test LiveEngine delta buffering + truncated JSON repair + desktop(launch, xdg-open) auto-routing to browser.open
  {
    const callsBefore = toolCalls.length;
    const { ws: xws, waitFor: xwait } = await openClientWs(`ws://127.0.0.1:${engPort}/viewer/live?provider=qwen`);
    await xwait((e) => e.type === "ready" && e.provider === "qwen");
    xws.send(JSON.stringify({ type: "text", text: "test-xdg-open-truncated" }));
    const tr = await xwait((e) => e.type === "tool_result" && e.id === "call-xdg-1");
    assert.equal(tr.ok, true);
    assert.equal(tr.url, "https://www.douyin.com");
    assert.equal(toolCalls.length, callsBefore + 1, "Must execute exactly once (no duplicate from output_item.done)");
    assert.equal(toolCalls[callsBefore].name, "browser");
    assert.deepEqual(toolCalls[callsBefore].args, {
      action: "open",
      url: "https://www.douyin.com",
      intent: "打开抖音网页",
    });
    xws.close(1000, "done");
    await new Promise((r) => setTimeout(r, 40));
  }

  // Test LiveEngine forwarding handoff: true in tool_result on 409/125 takeover
  {
    simulateHandoff = true;
    try {
      const { ws: hws, waitFor: hwait } = await openClientWs(`ws://127.0.0.1:${engPort}/viewer/live?provider=qwen`);
      await hwait((e) => e.type === "ready" && e.provider === "qwen");
      hws.send(JSON.stringify({ type: "text", text: "test-handoff-409" }));
      const tr = await hwait((e) => e.type === "tool_result" && e.id === "qwen-handoff-1");
      assert.equal(tr.ok, false);
      assert.equal(tr.handoff, true, "tool_result must propagate handoff: true on 409/125");
      assert.ok(String(tr.error || "").includes("409/125"));
      hws.close(1000, "done");
      await new Promise((r) => setTimeout(r, 40));
    } finally {
      simulateHandoff = false;
    }
  }
  // Test Qwen silent PCM16 primer after turn_complete and after audio silence timeout
  {
    const qwenPrimerEngine = createLiveEngine({
      env: mockEnv,
      executeTool: async (name, args) => ({ ok: true, name, args }),
      captureFrameBase64: async () => JPEG,
      qwenAudioPrimerWindowMs: 80,
    });
    const primerSrv = createServer();
    primerSrv.on("upgrade", (req, sock, head) => qwenPrimerEngine.handleUpgrade(req, sock, head));
    await new Promise((r) => primerSrv.listen(0, "127.0.0.1", r));
    const primerPort = primerSrv.address().port;
    try {
      const sessIdx = mockSessions.length;
      const { ws: qws, events: qev, waitFor: qwait } = await openClientWs(
        `ws://127.0.0.1:${primerPort}/viewer/live?provider=qwen`,
      );
      await qwait((e) => e.type === "ready" && e.provider === "qwen");
      await qwait((e) => e.type === "vision_frame");
      const rec = mockSessions[sessIdx];

      // 1. Send fresh audio, then immediately send a client frame within window -> NO extra silent primer
      qws.send(JSON.stringify({ type: "audio", data: "BBBBBB==" }));
      await new Promise((r) => setTimeout(r, 15));
      const beforeImmediateIdx = rec.messages.length;
      qws.send(JSON.stringify({ type: "frame", data: JPEG, force: true }));
      await qwait((e) => e.type === "vision_frame" && e.count >= 2);
      await new Promise((r) => setTimeout(r, 20));
      const immediateSlice = rec.messages.slice(beforeImmediateIdx);
      assert.equal(
        immediateSlice.filter((m) => m.type === "input_audio_buffer.append").length,
        0,
        "Fresh audio within window should not inject redundant silent primer",
      );
      assert.equal(immediateSlice.filter((m) => m.type === "input_image_buffer.append").length, 1);

      // 2. Complete a turn (response.done -> turn_complete resets hasSentAudio) -> next frame MUST prepend silent primer
      qws.send(JSON.stringify({ type: "text", text: "qwen-turn-reset" }));
      await qwait((e) => e.type === "turn_state" && e.turnComplete === true);
      const beforeAfterTurnIdx = rec.messages.length;
      qws.send(JSON.stringify({ type: "frame", data: JPEG, force: true }));
      await qwait((e) => e.type === "vision_frame" && e.count >= 3);
      await new Promise((r) => setTimeout(r, 20));
      const afterTurnSlice = rec.messages.slice(beforeAfterTurnIdx);
      const turnPrimerIdx = afterTurnSlice.findIndex((m) => m.type === "input_audio_buffer.append");
      const turnImgIdx = afterTurnSlice.findIndex((m) => m.type === "input_image_buffer.append");
      assert.ok(
        turnPrimerIdx >= 0 && turnImgIdx > turnPrimerIdx,
        `Qwen must prepend silent audio primer before image after turn_complete, got: ${JSON.stringify(afterTurnSlice)}`,
      );

      // 3. Wait past audio silence window (> 80ms) without any audio -> next frame MUST also prepend silent primer
      await new Promise((r) => setTimeout(r, 110));
      const beforeStaleIdx = rec.messages.length;
      qws.send(JSON.stringify({ type: "frame", data: JPEG, force: true }));
      await qwait((e) => e.type === "vision_frame" && e.count >= 4);
      await new Promise((r) => setTimeout(r, 20));
      const staleSlice = rec.messages.slice(beforeStaleIdx);
      const stalePrimerIdx = staleSlice.findIndex((m) => m.type === "input_audio_buffer.append");
      const staleImgIdx = staleSlice.findIndex((m) => m.type === "input_image_buffer.append");
      assert.ok(
        stalePrimerIdx >= 0 && staleImgIdx > stalePrimerIdx,
        `Qwen must prepend silent audio primer when audio is stale, got: ${JSON.stringify(staleSlice)}`,
      );

      for (const event of ["committed", "cleared"]) {
        rec.sendJson({ type: "input_audio_buffer." + event });
        const start = rec.messages.length;
        await new Promise(r => setTimeout(r, 25));
        qws.send(JSON.stringify({ type: "frame", data: JPEG, force: true }));
        await qwait(e => e.type === "vision_frame" && e.count >= (event === "committed" ? 5 : 6));
        await new Promise(r => setTimeout(r, 10));
        assert.deepEqual(rec.messages.slice(start).map(m => m.type), ["input_audio_buffer.append", "input_image_buffer.append"]);
      }
      qws.close(1000, "done");
      await new Promise((r) => setTimeout(r, 40));
    } finally {
      qwenPrimerEngine.shutdown();
      primerSrv.close();
    }
  }
} finally {
  liveEngine.shutdown();
  engineSrv.close();
  mockUpstream.close();
}

// 5b. Verify viewer.html shows Return to Agent toast when tool_result has handoff: true
{
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const viewerHtml = readFileSync(join(repoRoot, "runtime/viewer.html"), "utf8");
  const i18nSrc = readFileSync(join(repoRoot, "runtime/viewer-i18n.mjs"), "utf8");
  assert.ok(
    viewerHtml.includes('showToast(t("toast.userInControlReturnToAgent"), 4000)') &&
      i18nSrc.includes("当前由你控制画面，点击底部 Return to Agent 后 AI 才能操作"),
    "viewer.html must show Return to Agent toast on handoff tool_result",
  );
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
  assert.ok(html.includes('href="/favicon.svg"'));
  const icon = await fetch(`http://127.0.0.1:${port}/favicon.svg`);
  assert.equal(icon.headers.get("content-type"), "image/svg+xml");
  assert.equal(await icon.text(), readFileSync(new URL("../docs/brand/clouddive-mark.svg", import.meta.url), "utf8"));
  assert.ok(html.includes('id="micDevice"'));
  assert.ok((await fetch(`http://127.0.0.1:${port}/live-audio.mjs`).then(r => r.text())).includes("createVoiceSession"));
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
