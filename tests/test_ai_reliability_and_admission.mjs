#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import {
  classifyChatModelCapability, filterAndRankChatModels, createChatSecretsManager,
} from "../runtime/chat-secrets.mjs";
import {
  buildChatSystemPrompt, createChatAgent, isToolsUnsupportedError, probeChatModel,
} from "../runtime/chat-agent.mjs";
import { createChatController } from "../runtime/viewer-chat.mjs";

const excluded = [
  "text-embedding-3-small", "qwen3-embedding-8b", "gte-rerank", "bge-reranker-v2-m3", "tts-1",
  "whisper-1", "cosyvoice-v2", "paraformer-v2", "sensevoice-v1", "fun-asr", "sambert-zh",
  "wanx2.1", "dall-e-3", "imagen-3", "cogview-3", "cogvideo", "flux.1", "sdxl", "sora",
  "veo-2", "kling", "omni-moderation-latest", "gpt-4o-realtime-preview", "audio-only",
  "qwen-vl-ocr", "qwen-mt-turbo", "translation", "gpt-4o-mini-tts", "gpt-4o-transcribe", "gemini-2.5-flash-image", "gemini-2.5-flash-image-generation",
];
const vision = [
  "Qwen-VL-Max", "qwen-vl-plus", "qwen2.5-vl-72b", "qwen3-vl", "gpt-4o", "openai/gpt-4o-mini",
  "gpt-4.1", "gpt-5-mini", "google/gemini-2.5-flash", "gemini-2.5-pro", "gemini-3-pro",
  "claude-3.5-sonnet", "claude-3-7-sonnet", "claude-sonnet-4", "claude-opus-4", "glm-4v", "glm-4.5v",
  "doubao-seed-1-6-250615", "doubao-1-5-vision",
];
const text = [
  "qwen-plus", "qwen-max", "qwen-turbo", "qwen3-coder", "deepseek-chat", "glm-4-plus", "glm-4-air",
  "doubao-1-5-pro-32k",
];
const other = ["ep-123", "ep-ocr-123", "private/innovator", "fluxion", "custom-gpt-4o", "ocrane"];
const ranked = filterAndRankChatModels([...other, ...excluded, ...text, ...vision, ...text], "custom", "ep-123");
assert.deepEqual(ranked.models, [...vision, ...text, ...other]);
assert.equal(ranked.filteredOutCount, excluded.length);
assert.deepEqual(ranked.items.map((item) => item.id), ranked.models);
for (const item of ranked.items) {
  assert.ok(item.badge);
  assert.equal(item.tier, vision.includes(item.id) ? "recommended" : text.includes(item.id) ? "text_only" : "other");
  assert.equal(item.toolsExpected, other.includes(item.id) ? null : true);
  assert.equal(item.vision, other.includes(item.id) ? null : vision.includes(item.id));
}
assert.equal(classifyChatModelCapability("ep-unknown", "ark").tier, "other");

for (const [provider, name] of Object.entries({
  qwen: "DASHSCOPE_API_KEY", zhipu: "ZHIPU_API_KEY", openai: "OPENAI_API_KEY", gemini: "GEMINI_API_KEY",
})) {
  const mgr = createChatSecretsManager({ env: {} });
  const apiKey = randomUUID();
  const response = await mgr.updateConfig({ provider, apiKey });
  assert.deepEqual(mgr.getLiveEnvOverrides(), { [name]: apiKey });
  mgr.getLiveEnvOverrides()[name] = "changed";
  assert.equal(mgr.getLiveEnvOverrides()[name], apiKey);
  assert.ok(!JSON.stringify([response, mgr.getPublicConfig()]).includes(apiKey));
  await mgr.updateConfig({ provider, apiKey, baseUrl: "http://127.0.0.1:4000/v1" });
  assert.deepEqual(mgr.getLiveEnvOverrides(), {});
  mgr.clearMemoryOverride();
  assert.deepEqual(mgr.getLiveEnvOverrides(), {});
}

const prompt = buildChatSystemPrompt();
assert.match(prompt, /看不到图像像素/);
assert.match(prompt, /本轮实时.*严禁仅凭上一轮对话历史/);
assert.match(prompt, /禁止用 desktop click/);

const chatSecrets = createChatSecretsManager({ env: { DASHSCOPE_API_KEY: randomUUID() } });
for (const model of ["qwen-plus", "qwen-vl-max"]) {
  await chatSecrets.updateConfig({ model, visionModel: "" });
  const calls = [];
  let frames = 0;
  const agent = createChatAgent({
    chatSecrets,
    captureFrameBase64: async () => { frames++; return "A".repeat(150); },
    executeTool: async () => ({
      exitCode: 0, result: { ok: true, screenshot: "/tmp/screen.jpg", width: 1280, imageVisibleToModel: true },
    }),
    fetchImpl: async (_, init) => {
      calls.push(JSON.parse(init.body));
      const message = calls.length === 1 ? {
        tool_calls: ["desktop", "browser"].map((name) => ({
          id: name, type: "function", function: { name, arguments: JSON.stringify({ action: "screenshot" }) },
        })),
      } : { content: "ok" };
      return Response.json({ choices: [{ message }] });
    },
  });
  await agent.sendMessage({ message: "打开网页" });
  assert.equal(frames, 0);
  assert.equal(calls.length, 2);
  const receipts = calls[1].messages.filter((msg) => msg.role === "tool");
  assert.equal(receipts.length, 2);
  for (const msg of receipts) {
    const result = JSON.parse(msg.content);
    assert.equal(result.imageVisibleToModel, false);
    assert.match(result.warning, /绝对看不到.*browser.*windows/);
    assert.equal(result.width, 1280);
  }
  assert.ok(!JSON.stringify(calls).includes("image_url"));
  const errors = [];
  await agent.sendMessage({ message: "看看屏幕", attachScreen: true, emit: (e, d) => e === "error" && errors.push(d.message) });
  if (model === "qwen-plus") {
    assert.equal(frames, 0);
    assert.equal(calls.length, 2);
    assert.match(errors[0], /仅文本模型/);
  } else {
    assert.equal(frames, 1);
    assert.equal(calls.at(-1).messages.at(-1).content[1].type, "image_url");
    await agent.sendMessage({ message: "继续" });
    assert.ok(!JSON.stringify(calls.at(-1)).includes("image_url"));
  }
}

assert.ok(isToolsUnsupportedError(400, "Function calling is not supported"));
assert.ok(isToolsUnsupportedError(422, "不支持工具调用"));
assert.ok(!isToolsUnsupportedError(401, "tools not supported"));
assert.ok(!isToolsUnsupportedError(400, "invalid schema in tools[0]"));
const cfg = chatSecrets.getResolvedConfig();
const unreachable = await probeChatModel(cfg, async () => { throw Error(cfg.apiKey); });
assert.equal(unreachable.reachable, false);
assert.ok(!JSON.stringify(unreachable).includes(cfg.apiKey));
const ignored = await probeChatModel(cfg, async () => Response.json({ choices: [{ message: { content: "OK" } }] }));
assert.equal(ignored.reachable, true);
assert.equal(ignored.toolsSupported, null);
const detail = { error: { message: "tools are not supported " + cfg.apiKey } };
for (const fetchImpl of [
  async () => Response.json(detail, { status: 400 }),
  async () => Response.json(detail),
  async () => new Response("data: " + JSON.stringify(detail), { headers: { "content-type": "text/event-stream" } }),
  async () => new Response("data: " + JSON.stringify(detail) + "\n\n", { headers: { "content-type": "text/event-stream" } }),
]) {
  const events = [];
  const agent = createChatAgent({ chatSecrets, executeTool: assert.fail, fetchImpl });
  await agent.sendMessage({ message: "打开网页", emit: (e, d) => events.push([e, d]) });
  assert.match(events.find(([e]) => e === "error")[1].message, /不支持工具调用.*切换推荐模型/);
  assert.ok(!JSON.stringify(events).includes(cfg.apiKey));
}

// Exercise the real controller with only the drawer elements it needs.
const html = readFileSync(new URL("../runtime/viewer.html", import.meta.url), "utf8");
const elements = new Map();
function element() {
  return {
    value: "", children: [], listeners: {}, dataset: {}, classList: { toggle() {} },
    setAttribute() {}, focus() {}, appendChild(child) { this.children.push(child); },
    addEventListener(name, handler) { this.listeners[name] = handler; },
    set textContent(text) { this.children = []; this.text = text; },
    get textContent() { return this.text; },
  };
}
for (const name of [
  "ModelList", "ModelBadge", "ModelPicker", "CfgProbeBtn", "CfgFeedback", "CfgProvider", "CfgBaseUrl",
  "CfgApiKey", "CfgModel", "CfgSaveBtn", "CfgVisionModel", "ScreenHint", "AttachScreen",
]) {
  assert.ok(html.includes('id="chat' + name + '"'));
  elements.set("chat" + name, element());
}
const previousFetch = globalThis.fetch;
globalThis.document = {
  getElementById: (id) => elements.get(id), querySelectorAll: () => [], createElement: element,
};
try {
  const get = (name) => elements.get("chat" + name);
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  await chatSecrets.updateConfig({ model: "qwen-plus", visionModel: "" });
  const saves = [];
  globalThis.fetch = async (url, options) => {
    if (url.startsWith("./chat/models")) return Response.json({ ok: true, live: true, ...ranked });
    if (url === "./chat/probe") return Response.json({ ok: true, message: "验证通过" });
    if (options?.method === "POST") return Response.json(await chatSecrets.updateConfig(JSON.parse(options.body)));
    return Response.json({ ok: true, ...chatSecrets.getPublicConfig() });
  };
  const ctrl = createChatController({
    withTicket: (url) => url, getLifecyclePhase: () => "running", onConfigSaved: (cfg) => saves.push(cfg.model),
  });
  get("AttachScreen").checked = true;
  await ctrl.loadConfig();
  assert.equal(get("AttachScreen").disabled, true);
  assert.equal(get("AttachScreen").checked, false);
  assert.match(get("ScreenHint").textContent, /仅文本模型，不支持画面截图/);
  assert.equal(saves.length, 0);
  get("ModelBadge").listeners.click({ stopPropagation() {} });
  await tick();
  assert.deepEqual(get("ModelList").children.filter((e) => e.className === "chat-mp-group").map((e) => e.textContent),
    ["推荐 · 桌面全能", "仅文本（不可看图）", "其他（未验证）"]);
  get("CfgProbeBtn").listeners.click();
  await tick();
  assert.match(get("CfgFeedback").textContent, /验证通过/);
  get("CfgVisionModel").value = "qwen-vl-max";
  get("CfgSaveBtn").listeners.click();
  await tick();
  assert.deepEqual(saves, ["qwen-plus"]);
  assert.equal(get("AttachScreen").disabled, false);
} finally {
  delete globalThis.document;
  globalThis.fetch = previousFetch;
}
const serverSrc = readFileSync(new URL("../runtime/server.mjs", import.meta.url), "utf8");
assert.match(serverSrc, /getChatLiveEnvOverrides:\s*\(\)\s*=>\s*chatSecrets\.getLiveEnvOverrides\(\)/);
assert.match(serverSrc, /getExtraEnv:\s*\(\)\s*=>\s*liveConfigManager\.getExtraEnv\(\)/);
assert.match(html, /onConfigSaved:\s*\(\)\s*=>\s*\{\s*void fetchLiveProviders\(\);\s*\}/);
console.log("PASS test_ai_reliability_and_admission.mjs");
