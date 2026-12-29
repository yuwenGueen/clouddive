#!/usr/bin/env node
// Tests for CloudDive CPU-adaptive FPS streaming, Chat AI connection test/model discovery,
// and independent Live Voice config manager + zero-audio WebSocket handshake probe.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { detectEffectiveCpuCount } from "../runtime/resolution.mjs";
import {
  buildH264Args,
  createStreamHub,
  normalizeFpsMode,
  resolveAdaptiveH264Fps,
  resolveEffectiveH264Fps,
  resolveH264EncodingSpec,
} from "../runtime/stream.mjs";
import {
  createChatSecretsManager,
  stripBearerPrefix,
  testChatConnection,
} from "../runtime/chat-secrets.mjs";
import {
  createLiveConfigManager,
  probeLiveProviderConnection,
  validateLiveWsUrl,
} from "../runtime/live-providers.mjs";

test("detectEffectiveCpuCount respects CLOUDDIVE_CPUS and Linux cgroup v2/v1 quotas", () => {
  const dir = mkdtempSync(join(tmpdir(), "cd-cpu-"));
  try {
    const v2 = join(dir, "cpu.max");
    writeFileSync(v2, "200000 100000\n", "utf8");
    assert.equal(detectEffectiveCpuCount({ env: { CLOUDDIVE_CPUS: "8" }, cgroupV2Path: v2 }), 8);
    assert.equal(detectEffectiveCpuCount({ env: {}, cgroupV2Path: v2 }), 2);

    writeFileSync(v2, "max 100000\n", "utf8");
    const q1 = join(dir, "quota");
    const p1 = join(dir, "period");
    writeFileSync(q1, "400000\n", "utf8");
    writeFileSync(p1, "100000\n", "utf8");
    const detected = detectEffectiveCpuCount({ env: {}, cgroupV2Path: v2, cgroupV1QuotaPath: q1, cgroupV1PeriodPath: p1 });
    assert.ok(detected >= 1 && detected <= 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveAdaptiveH264Fps matches CPU cores and resolution tiers and preserves 20fps legacy spec", () => {
  assert.equal(normalizeFpsMode("auto"), "auto");
  assert.equal(normalizeFpsMode("30"), 30);
  assert.equal(normalizeFpsMode(60), 60);
  assert.equal(normalizeFpsMode("45"), "auto");

  // <= 1080p tiers
  assert.equal(resolveAdaptiveH264Fps({ cpuCount: 2, width: 1920, height: 1080 }), 20);
  assert.equal(resolveAdaptiveH264Fps({ cpuCount: 4, width: 1920, height: 1080 }), 30);
  assert.equal(resolveAdaptiveH264Fps({ cpuCount: 8, width: 1920, height: 1080 }), 30);
  assert.equal(resolveAdaptiveH264Fps({ cpuCount: 16, width: 1920, height: 1080 }), 60);

  // > 1080p (2K / 1920x1200) caps at 30fps
  assert.equal(resolveAdaptiveH264Fps({ cpuCount: 4, width: 2560, height: 1440 }), 20);
  assert.equal(resolveAdaptiveH264Fps({ cpuCount: 8, width: 2560, height: 1440 }), 30);
  assert.equal(resolveAdaptiveH264Fps({ cpuCount: 16, width: 2560, height: 1440 }), 30);

  // Manual override wins over auto
  assert.equal(resolveEffectiveH264Fps(60, { cpuCount: 4, width: 1920, height: 1080 }), 60);

  // Legacy 20fps exact spec preserved; 60fps on 16C unlocks threads up to 8 and scales GOP
  const spec20 = resolveH264EncodingSpec("hd", 1920, 1080, 20, { cpuCount: 4 });
  assert.equal(spec20.bitrate, "5100k");
  assert.equal(spec20.gop, 120);

  const spec60 = resolveH264EncodingSpec("hd", 1920, 1080, 60, { cpuCount: 16 });
  assert.equal(spec60.threads, 8);
  assert.equal(spec60.gop, 300);
  const args60 = buildH264Args(":99", 1920, 1080, "hd", 60, { cpuCount: 16 });
  assert.equal(args60[args60.indexOf("-framerate") + 1], "60");
  assert.equal(args60[args60.indexOf("-g") + 1], "300");
});

test("createStreamHub adapts FPS to CPU/resolution and hot-switches on setFpsMode", () => {
  const starts = [];
  const hub = createStreamHub({
    width: 1920,
    height: 1080,
    cpuCount: 16,
    capabilitiesOverride: { hasFfmpeg: true, hasH264: true, hasPng: true },
    customProducerFactory: {
      startH264(opts) {
        starts.push(opts.fps);
        return { kill() {} };
      },
      captureStill: async () => null,
    },
  });
  try {
    assert.equal(hub.stats().fpsMode, "auto");
    assert.equal(hub.stats().autoFps, 60);
    assert.equal(hub.stats().fps, 60);

    const r1 = hub.setFpsMode(30);
    assert.equal(r1.fpsMode, 30);
    assert.equal(r1.fps, 30);
    assert.equal(r1.changed, true);

    const r2 = hub.setFpsMode("auto");
    assert.equal(r2.fpsMode, "auto");
    assert.equal(r2.fps, 60);

    // Switching to 2K while in auto mode caps autoFps to 30
    hub.setResolution(2560, 1440);
    assert.equal(hub.stats().autoFps, 30);
    assert.equal(hub.stats().fps, 30);
  } finally {
    hub.shutdown();
  }
});

test("testChatConnection strips Bearer, pulls live /models, falls back to completion probe, and redacts keys", async () => {
  assert.equal(stripBearerPrefix("Bearer sk-abc123"), "sk-abc123");

  // 1. CNB outside pipeline fails cleanly
  const cnbOut = await testChatConnection({ provider: "cnb", env: {} });
  assert.equal(cnbOut.ok, false);
  assert.equal(cnbOut.errorCode, "CNB_AI_UNAVAILABLE");

  // 2. GET /models succeeds (0 tokens spent)
  const calls = [];
  const okRes = await testChatConnection({
    provider: "qwen",
    apiKey: "Bearer sk-secret-qwen-9999",
    model: "qwen-plus",
    fetchImpl: async (url, init) => {
      calls.push({ url, auth: init.headers.authorization, redirect: init.redirect });
      return new Response(JSON.stringify({ data: [{ id: "qwen-plus" }, { id: "qwen-vl-max" }] }), { status: 200 });
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.liveModels, true);
  assert.deepEqual(okRes.models, ["qwen-plus", "qwen-vl-max"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].auth, "Bearer sk-secret-qwen-9999");
  assert.equal(calls[0].redirect, "error");

  // 3. 401 returns INVALID_API_KEY and redacts leaked key
  const badKey = await testChatConnection({
    provider: "openai",
    apiKey: "sk-leak-me-not-12345",
    model: "gpt-4o-mini",
    fetchImpl: async () => new Response("Incorrect API key sk-leak-me-not-12345", { status: 401 }),
  });
  assert.equal(badKey.ok, false);
  assert.equal(badKey.errorCode, "INVALID_API_KEY");
  assert.ok(!badKey.message.includes("sk-leak-me-not-12345"));

  // 4. /models 404 falls back to minimal max_tokens=1 completion probe
  let step = 0;
  const fallbackOk = await testChatConnection({
    provider: "ark",
    apiKey: "ark-key-1234",
    model: "ep-test-001",
    fetchImpl: async (url, init) => {
      step += 1;
      if (step === 1) return new Response("not found", { status: 404 });
      const body = JSON.parse(init.body);
      assert.equal(body.max_tokens, 1);
      assert.equal(body.model, "ep-test-001");
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
    },
  });
  assert.equal(fallbackOk.ok, true);
  assert.equal(step, 2);

  // 5. resolveForTest never leaks stored key to a different caller baseUrl
  const mgr = createChatSecretsManager({ env: {} });
  await mgr.updateConfig({ provider: "qwen", apiKey: "sk-stored-qwen-8888", model: "qwen-plus", persistMode: "memory" });
  const sameBase = mgr.resolveForTest({ provider: "qwen" });
  assert.equal(sameBase.apiKey, "sk-stored-qwen-8888");
  const diffBase = mgr.resolveForTest({ provider: "qwen", baseUrl: "https://evil.example.com/v1" });
  assert.equal(diffBase.apiKey, "");
});

test("createLiveConfigManager decouples Live Voice from Chat AI and probeLiveProviderConnection verifies handshake", async () => {
  assert.throws(() => validateLiveWsUrl("http://bad.example.com"), /wss:\/\//);
  assert.equal(validateLiveWsUrl("ws://127.0.0.1:9999/rt"), "ws://127.0.0.1:9999/rt");

  let chatLiveOverrides = { DASHSCOPE_API_KEY: "sk-chat-qwen-1111" };
  const liveMgr = createLiveConfigManager({
    env: {},
    getChatLiveEnvOverrides: () => chatLiveOverrides,
  });

  // Initially reuses chat key seamlessly
  assert.equal(liveMgr.getExtraEnv().DASHSCOPE_API_KEY, "sk-chat-qwen-1111");
  assert.equal(liveMgr.getPublicConfig().available, true);

  // Even when chat switches to CNB (no live env), independent Gemini voice config stays active!
  chatLiveOverrides = {};
  liveMgr.updateConfig({
    enabled: true,
    provider: "gemini",
    apiKey: "Bearer gem-indep-key-9999",
    model: "gemini-4-live",
    voice: "Aoede",
  });
  const pub = liveMgr.getPublicConfig();
  assert.equal(pub.enabled, true);
  assert.equal(pub.provider, "gemini");
  assert.equal(pub.available, true);
  assert.equal(pub.hasIndependentKey, true);
  assert.ok(!JSON.stringify(pub).includes("gem-indep-key-9999"), "public config must never leak plaintext key");
  assert.equal(liveMgr.getExtraEnv().GEMINI_API_KEY, "gem-indep-key-9999");

  // Disable explicitly clears availability
  liveMgr.updateConfig({ enabled: false });
  assert.equal(liveMgr.getPublicConfig().available, false);
  assert.deepEqual(liveMgr.getExtraEnv(), {});

  // Zero-audio WS handshake probe succeeds on setupComplete & classifies 401 cleanly
  const sentFrames = [];
  const okProbe = await probeLiveProviderConnection({
    provider: "qwen",
    apiKey: "sk-live-qwen-ok",
    voice: "Chelsie",
    wsConnector: () => {
      const em = new EventEmitter();
      em.send = (d) => sentFrames.push(d);
      em.close = () => {};
      setImmediate(() => {
        em.emit("open");
        setImmediate(() => em.emit("message", JSON.stringify({ type: "session.created" })));
      });
      return em;
    },
  });
  assert.equal(okProbe.ok, true);
  assert.ok(sentFrames.length >= 1);
  assert.ok(!sentFrames.some((s) => s.includes("input_audio_buffer.append")), "probe must send zero audio");

  const failProbe = await probeLiveProviderConnection({
    provider: "qwen",
    apiKey: "sk-bad-live-key",
    wsConnector: () => {
      const em = new EventEmitter();
      em.send = () => {};
      em.close = () => {};
      setImmediate(() => em.emit("error", new Error("401 Unauthorized sk-bad-live-key")));
      return em;
    },
  });
  assert.equal(failProbe.ok, false);
  assert.equal(failProbe.errorCode, "INVALID_API_KEY");
  assert.ok(!failProbe.message.includes("sk-bad-live-key"));
});


test("chat-secrets savedProfiles & viewer-chat quick dropdown dynamically filter usable models and support custom providers", async (t) => {
  const { createChatSecretsManager } = await import("../runtime/chat-secrets.mjs");
  const { createChatController } = await import("../runtime/viewer-chat.mjs");

  const mgr = createChatSecretsManager({
    env: {
      CNB_BUILD_ID: "b-1",
      CNB_REPO_SLUG: "acme/desk",
      CNB_TOKEN: "cnb-pipe-tok-123456",
    },
  });

  // Initially on CNB with no external keys: savedProfiles is empty, only CNB is usable
  const pub0 = mgr.getPublicConfig();
  assert.equal(pub0.provider, "cnb");
  assert.equal(pub0.savedProfiles.length, 0);

  // Add two distinct custom OpenAI-compatible providers in memory
  const s1 = await mgr.updateConfig({
    provider: "custom",
    profileId: "siliconflow",
    label: "硅基流动",
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "Qwen/Qwen2.5-72B-Instruct",
    apiKey: "sk-sf-secret-1111",
    persistMode: "memory",
  });
  assert.equal(s1.ok, true);
  assert.equal(s1.config.savedProfiles.length, 1);
  assert.equal(s1.config.activeProfileId, "siliconflow");
  assert.equal(JSON.stringify(s1.config).includes("sk-sf-secret-1111"), false);

  const s2 = await mgr.updateConfig({
    provider: "custom",
    profileId: "my-proxy",
    label: "自建代理",
    baseUrl: "https://proxy.example.com/v1",
    model: "claude-sonnet-4",
    apiKey: "sk-proxy-secret-2222",
    persistMode: "memory",
  });
  assert.equal(s2.config.savedProfiles.length, 2);
  assert.equal(s2.config.activeProfileId, "my-proxy");

  // Instant 1-click switch back to siliconflow without re-sending API key
  const sw = await mgr.updateConfig({ switchProfileId: "siliconflow" });
  assert.equal(sw.ok, true);
  assert.equal(sw.config.activeProfileId, "siliconflow");
  assert.equal(sw.config.model, "Qwen/Qwen2.5-72B-Instruct");
  assert.equal(mgr.getResolvedConfig().apiKey, "sk-sf-secret-1111");

  // Viewer quickProviderEl MUST filter out unconfigured static vendors and show ONLY usable models + "+ 新增"
  const mkEl = () => ({
    children: [],
    handlers: {},
    value: "",
    _text: "",
    get textContent() { return this._text; },
    set textContent(v) { this._text = String(v ?? ""); if (this._text === "") this.children.length = 0; },
    disabled: false,
    hidden: false,
    dataset: {},
    style: {},
    classList: { toggle() {}, add() {}, remove() {} },
    setAttribute() {},
    appendChild(c) { this.children.push(c); },
    addEventListener(n, fn) { this.handlers[n] = fn; },
    focus() {},
  });
  const els = {};
  for (const id of [
    "chatQuickProvider", "chatCfgProvider", "chatCfgLabel", "chatCfgLabelField",
    "chatCfgBaseUrl", "chatCfgModel", "chatCfgApiKey", "chatCfgKeyStatus",
    "chatSavedProfilesWrap", "chatConfigPanel", "chatModelBadge",
  ]) {
    els[id] = mkEl();
  }
  const prevDoc = globalThis.document;
  globalThis.document = { getElementById: (id) => els[id] || null, querySelectorAll: () => [], createElement: mkEl };
  t.after(() => {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  });

  t.mock.method(globalThis, "fetch", async (_url, opts) => {
    if (opts?.method === "POST") {
      return Response.json(await mgr.updateConfig(JSON.parse(opts.body)));
    }
    return Response.json({ ok: true, ...mgr.getPublicConfig() });
  });

  const ctrl = createChatController({ withTicket: (u) => u });
  await ctrl.loadConfig();

  const quickVals = els.chatQuickProvider.children.map((o) => o.value);
  assert.deepEqual(quickVals, ["cnb", "profile:siliconflow", "profile:my-proxy", "__add_provider__"]);
  assert.equal(quickVals.includes("qwen"), false, "Unconfigured Qwen must be filtered out of quick dropdown");
  assert.equal(quickVals.includes("deepseek"), false, "Unconfigured DeepSeek must be filtered out of quick dropdown");
  assert.equal(quickVals.includes("openai"), false, "Unconfigured OpenAI must be filtered out of quick dropdown");

  // Config template dropdown still lists all 9 templates so user can add any vendor
  assert.ok(els.chatCfgProvider.children.length >= 9);

  // Deleting a saved profile updates config and removes it cleanly from dropdown
  const del = await mgr.updateConfig({ deleteProfileId: "my-proxy" });
  assert.equal(del.deleted, true);
  ctrl.applyPublicConfig(del.config);
  assert.deepEqual(
    els.chatQuickProvider.children.map((o) => o.value),
    ["cnb", "profile:siliconflow", "__add_provider__"],
  );
});
