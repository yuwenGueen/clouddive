import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildChatCompletionsUrl, createChatAgent, probeChatModel } from "../runtime/chat-agent.mjs";
import {
  classifyChatModelCapability, createChatSecretsManager, fetchAvailableModels, isCnbPipelineAiAvailable,
} from "../runtime/chat-secrets.mjs";
import { createChatController } from "../runtime/viewer-chat.mjs";

const token = randomUUID();
const env = { CNB_TOKEN: token, CNB_REPO_SLUG: "team/desktop", CNB_BUILD_ID: "42" };
const endpoint = "https://api.cnb.cool/team/desktop/-/ai/chat/completions";
const manager = (extra = {}) => createChatSecretsManager({ env: { ...env, ...extra } });
const noToken = (data) => assert.ok(!JSON.stringify(data).includes(token));

test("CNB requires a pipeline, a repo and its injected token, never a personal token", async () => {
  for (const k of Object.keys(env)) {
    const partial = { ...env, [k]: "  ", CLOUDDIVE_CNB_TOKEN: randomUUID() };
    assert.equal(isCnbPipelineAiAvailable(partial), false);
    const mgr = manager(partial);
    const status = mgr.getPublicConfig();
    assert.equal(status.configured, false);
    assert.equal(status.providers.find((p) => p.id === "cnb").keyConfigured, false);
    await assert.rejects(mgr.updateConfig({ provider: "cnb" }), /仅在 CNB 流水线/);
    const cfg = manager({ ...partial, CLOUDDIVE_CHAT_PROVIDER: "cnb", CLOUDDIVE_CHAT_API_KEY: randomUUID() }).getResolvedConfig();
    assert.equal(cfg.configured, false);
    assert.equal(cfg.apiKey, "");
    assert.match((await probeChatModel(cfg, assert.fail)).message, /仅在 CNB 流水线/);
    const models = await mgr.fetchAvailableModels({ provider: "cnb", fetchImpl: assert.fail });
    assert.equal(models.available, false);
    assert.match(models.message, /仅在 CNB 流水线/);
  }
  assert.equal(manager({ CLOUDDIVE_CHAT_CNB_AUTO: "0" }).getPublicConfig().configured, false);
  assert.equal(manager({ CLOUDDIVE_DEMO_AUTO_CLAIM: "1" }).getPublicConfig().configured, false);
  assert.equal(manager({ CLOUDDIVE_DEMO_AUTO_CLAIM: "1", CLOUDDIVE_CHAT_CNB_AUTO: "1" }).getPublicConfig().provider, "cnb");
});

test("memory > explicit settings > third-party keys or loopback > pipeline fallback", async () => {
  for (const [key, provider] of Object.entries({
    DASHSCOPE_API_KEY: "qwen", DEEPSEEK_API_KEY: "deepseek", ARK_API_KEY: "ark",
    ZHIPU_API_KEY: "zhipu", OPENAI_API_KEY: "openai", GEMINI_API_KEY: "gemini", OPENROUTER_API_KEY: "openrouter",
  })) {
    const mgr = manager({ [key]: randomUUID(), CLOUDDIVE_CHAT_PROVIDER: "auto" });
    assert.equal(mgr.getPublicConfig().provider, provider);
    await mgr.updateConfig({ provider: "cnb" });
    assert.equal(mgr.getPublicConfig().source, "memory");
    assert.equal(mgr.getResolvedConfig().apiKey, token);
    assert.equal(mgr.clearMemoryOverride().config.provider, provider);
  }
  assert.equal(manager({ OPENAI_BASE_URL: "http://localhost:8000" }).getPublicConfig().provider, "openai");
  const explicit = manager({
    CLOUDDIVE_CHAT_PROVIDER: "cnb", DASHSCOPE_API_KEY: randomUUID(),
    CLOUDDIVE_CHAT_BASE_URL: "https://untrusted.invalid", CLOUDDIVE_CHAT_API_KEY: randomUUID(),
  });
  assert.equal(explicit.getPublicConfig().source, "chat_env");
  assert.equal(explicit.getResolvedConfig().apiKey, token);
  assert.equal(buildChatCompletionsUrl(explicit.getResolvedConfig().baseUrl), endpoint);
  await explicit.updateConfig({ provider: "qwen" });
  assert.equal(explicit.getPublicConfig().provider, "qwen");
  noToken(explicit.getLiveEnvOverrides());
  const mgr = manager({ CNB_API_ENDPOINT: "https://cnb.invalid///", CNB_REPO_SLUG: "team/a b/desk" });
  const status = mgr.getPublicConfig();
  assert.equal(status.source, "cnb_pipeline");
  assert.equal(status.provider, "cnb");
  assert.equal(status.configured, true);
  assert.equal(status.keyConfigured, true);
  assert.equal(status.model, "hy4-flash");
  assert.equal(status.visionModel, "hy4-flash");
  assert.equal(status.apiKeyMask, "");
  assert.equal(status.baseUrl, "https://cnb.invalid/team/a%20b/desk/-/ai");
  const cnb = status.providers.find((p) => p.id === "cnb");
  assert.ok(cnb.pipelineManaged && cnb.available && !cnb.apiKeyRequired);
  assert.ok(mgr.getSecretValues().includes(token));
  assert.deepEqual(mgr.getLiveEnvOverrides(), {});
  noToken(status);
  await mgr.updateConfig({ provider: "cnb", baseUrl: "https://untrusted.invalid", apiKey: randomUUID() });
  assert.equal(mgr.getResolvedConfig().baseUrl, status.baseUrl);
  assert.equal(mgr.getResolvedConfig().apiKey, token);
  await mgr.updateConfig({ provider: "custom", baseUrl: "https://untrusted.invalid", model: "x" });
  assert.equal(mgr.getResolvedConfig().apiKey, "");
  await assert.rejects(mgr.updateConfig({ provider: "openai", apiKey: token }), /流水线凭据/);
  await assert.rejects(mgr.updateConfig({ provider: "cnb", model: token }), /流水线凭据/);
  const alias = manager({ CLOUDDIVE_CHAT_PROVIDER: "openai", CLOUDDIVE_CHAT_API_KEY: token });
  assert.equal(alias.getResolvedConfig().apiKey, "");
  assert.deepEqual(alias.getLiveEnvOverrides(), {});
});

test("CNB model metadata is local and marks HY4 as recommended with vision", async () => {
  let calls = 0;
  const fetchImpl = () => { calls++; };
  for (const list of [
    await fetchAvailableModels({ provider: "cnb", env, fetchImpl }),
    await manager().fetchAvailableModels({ provider: "cnb", fetchImpl }),
  ]) {
    assert.equal(list.available, true);
    assert.deepEqual(list.models, ["hy4-flash"]);
    assert.equal(list.items[0].tier, "recommended");
    assert.equal(list.items[0].vision, true);
    noToken(list);
  }
  assert.equal(calls, 0);
  assert.equal(classifyChatModelCapability("hy4-preview", "cnb").vision, true);
  assert.equal(classifyChatModelCapability("hy4-preview", "custom").vision, null);
});

test("persisting the active pipeline selection writes no credential or derived address", async (t) => {
  const runDir = mkdtempSync(join(tmpdir(), "chat-cnb-"));
  t.after(() => rmSync(runDir, { recursive: true, force: true }));
  const bare = join(runDir, "team/secrets.git");
  execFileSync("git", ["init", "--bare", "-q", bare]);
  const mgr = createChatSecretsManager({
    env, runDir, cnbGitBaseUrl: "file://" + runDir,
    fetchImpl: async () => Response.json({ visibility_level: "Private" }),
  });
  for (const apiKey of [undefined, token]) {
    const saved = await mgr.updateConfig({
      provider: "cnb", persistMode: "shared", secretsRepo: "team/secrets", secretsFile: "chat.yml", apiKey,
    });
    assert.ok(saved.persistence.persisted);
    noToken(saved);
    const yaml = execFileSync("git", ["--git-dir", bare, "show", "main:chat.yml"], { encoding: "utf8" });
    assert.match(yaml, /CLOUDDIVE_CHAT_PROVIDER: "cnb"/);
    assert.match(yaml, /CLOUDDIVE_CHAT_MODEL: "hy4-flash"/);
    assert.doesNotMatch(yaml, /CNB_TOKEN|CLOUDDIVE_CHAT_(API_KEY|BASE_URL)/);
    noToken(yaml);
  }
});

function sse(...chunks) {
  const lines = chunks.map((item) => "data: " + JSON.stringify(item) + "\r\n\r\n").join("") + "data: [DONE]\n\n";
  const bytes = new TextEncoder().encode(lines);
  return new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 17) controller.enqueue(bytes.slice(i, i + 17));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
}
const delta = (part, finish_reason = "") => ({ choices: [{ delta: { content: "", tool_calls: [], ...part }, finish_reason }] });
const usage = { choices: [], usage: { completion_tokens_details: { reasoning_tokens: 81 } } };
function toolStream(name, args) {
  return sse(
    delta({ reasoning_content: "private reasoning" }),
    delta({ tool_calls: [{ index: 0, id: "t1", type: "function", function: { name: name.slice(0, 2), arguments: "{" } }] }),
    delta({ tool_calls: [{ index: 0, function: { name: name.slice(2), arguments: JSON.stringify(args).slice(1) } }] }),
    delta({}, "tool_calls"), usage,
  );
}

test("probe streams CNB immediately, retries incompatible non-stream gateways only once", async () => {
  const cfg = manager().getResolvedConfig();
  const sent = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    sent.push({ url, init, body });
    if (!body.stream) return Response.json({ msg: "Non-stream chat request is currently not supported" }, { status: 400 });
    return toolStream("ping", {});
  };
  const result = await probeChatModel(cfg, fetchImpl);
  assert.ok(result.ok && result.reachable && result.toolsSupported && result.vision);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, endpoint);
  assert.equal(sent[0].init.headers.authorization, "Bearer " + token);
  assert.equal(sent[0].init.redirect, "error");
  assert.equal(sent[0].body.stream, true);
  assert.equal(sent[0].body.max_tokens, 512);
  noToken(result);
  const custom = { ...cfg, provider: "custom", apiKey: "", baseUrl: "https://example.invalid" };
  assert.ok((await probeChatModel(custom, fetchImpl)).toolsSupported);
  assert.deepEqual(sent.map(({ body }) => body.stream), [true, false, true]);
  assert.equal((await probeChatModel(cfg, async () => toolStream("other", {}))).ok, false);
  noToken(await probeChatModel(cfg, async () => sse({ error: { message: token } })));
});

test("HY4 screenshot, tool call, tool receipt and final text round trip", async () => {
  const requests = [], events = [], calls = [];
  const jpeg = "/9j/" + "A".repeat(120);
  const agent = createChatAgent({
    chatSecrets: manager(), captureFrameBase64: async () => jpeg,
    executeTool: async (name, args) => {
      calls.push({ name, args });
      return { exitCode: 0, stdout: "demo-result", stderr: "" };
    },
    fetchImpl: async (url, init) => {
      requests.push({ url, init, body: JSON.parse(init.body) });
      if (requests.length === 1) return toolStream("exec", { command: "pwd" });
      return sse(delta({ reasoning_content: "private reasoning" }), delta({ content: "完成" }, "stop"), usage);
    },
  });
  await agent.sendMessage({ message: "看图并检查工作目录", attachScreen: true, emit: (event, data) => events.push({ event, data }) });
  assert.equal(requests.length, 2);
  for (const { url, init, body } of requests) {
    assert.equal(url, endpoint);
    assert.equal(init.headers.authorization, "Bearer " + token);
    assert.equal(init.redirect, "error");
    assert.equal(body.stream, true);
    assert.equal(body.model, "hy4-flash");
    assert.equal(body.messages[1].content[1].image_url.url, "data:image/jpeg;base64," + jpeg);
    noToken(body);
  }
  assert.deepEqual(calls, [{ name: "exec", args: { command: "pwd" } }]);
  const messages = requests[1].body.messages;
  assert.equal(messages.at(-2).tool_calls[0].id, "t1");
  assert.equal(messages.at(-1).role, "tool");
  assert.equal(messages.at(-1).tool_call_id, "t1");
  assert.match(messages.at(-1).content, /demo-result/);
  assert.equal(events.find(({ event }) => event === "delta").data.text, "完成");
  assert.equal(events.at(-1).data.reason, "stop");
  assert.doesNotMatch(JSON.stringify([events, agent.getPublicHistory()]), /private reasoning/);
  noToken([events, agent.getPublicHistory()]);
});

test("upstream HTTP and stream errors never echo pipeline credentials", async () => {
  for (const resp of [Response.json({ msg: token }, { status: 403 }), sse({ error: { message: token } })]) {
    const events = [];
    const agent = createChatAgent({ chatSecrets: manager(), executeTool: assert.fail, fetchImpl: async () => resp });
    await agent.sendMessage({ message: "hi", emit: (event, data) => events.push({ event, data }) });
    assert.equal(events.at(-1).event, "error");
    noToken([events, agent.getPublicHistory()]);
  }
});

test("Viewer switches and saves CNB without key or base URL, and flags unavailable pipelines", async (t) => {
  const source = readFileSync(new URL("../runtime/viewer-chat.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /innerHTML/);
  const element = () => ({
    value: "", children: [], handlers: {},
    set textContent(value) { this.children = []; this.text = value; },
    get textContent() { return this.text; },
    appendChild(item) { this.children.push(item); },
    addEventListener(name, fn) { this.handlers[name] = fn; },
  });
  const elements = {};
  for (const name of ["QuickProvider", "CfgProvider", "CfgModel", "CfgApiKey", "CfgKeyStatus", "CfgBaseUrl", "CfgSaveBtn"]) {
    elements["chat" + name] = element();
  }
  globalThis.document = { getElementById: (id) => elements[id], querySelectorAll: () => [], createElement: element };
  t.after(() => { delete globalThis.document; });
  let mgr = manager({ OPENAI_API_KEY: randomUUID() });
  const posts = [];
  t.mock.method(globalThis, "fetch", async (_, options) => {
    if (options.method !== "POST") return Response.json({ ok: true, ...mgr.getPublicConfig() });
    posts.push(JSON.parse(options.body));
    return Response.json(await mgr.updateConfig(posts.at(-1)));
  });
  const ctrl = createChatController({ withTicket: (url) => url });
  await ctrl.loadConfig();
  const quick = elements.chatQuickProvider;
  const cnbOption = () => quick.children.find(({ value }) => value === "cnb");
  assert.match(cnbOption().textContent, /CNB 内置 AI.*✓/);
  quick.value = "cnb";
  await quick.handlers.change();
  assert.equal(ctrl.getConfig().provider, "cnb");
  assert.equal(elements.chatCfgApiKey.disabled, true);
  assert.equal(elements.chatCfgBaseUrl.disabled, true);
  assert.match(elements.chatCfgApiKey.placeholder, /自动鉴权/);
  assert.match(elements.chatCfgKeyStatus.textContent, /每月免费 AI Credits/);
  elements.chatCfgSaveBtn.handlers.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(posts.length, 2);
  for (const body of posts) assert.ok(!("apiKey" in body) && !("baseUrl" in body));
  mgr = manager({ CNB_BUILD_ID: "" });
  await ctrl.loadConfig();
  assert.ok(cnbOption().disabled);
  assert.match(cnbOption().textContent, /仅 CNB 流水线可用/);
});
