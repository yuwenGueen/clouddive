import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { createLiveEngine } from "../runtime/live-engine.mjs";
import { createLiveConfigManager } from "../runtime/live-providers.mjs";
import { redactText } from "../runtime/live-debug.mjs";

function connect(engine, id) {
  const socket = Object.assign(new EventEmitter(), {
    setNoDelay() {}, destroy() {}, write() {},
  });
  engine.handleUpgrade({ url: "/viewer/live?provider=" + id, headers: { "sec-websocket-key": "mock" } }, socket);
  socket.emit("close");
}

for (const [id, name] of Object.entries({
  qwen: "DASHSCOPE_API_KEY", glm: "ZHIPU_API_KEY", openai: "OPENAI_API_KEY", gemini: "GEMINI_API_KEY",
})) {
  test(id + " resolves current keys on discovery and websocket upgrade", t => {
    let extra;
    const seen = [];
    const env = Object.freeze({});
    const engine = createLiveEngine({
      env, getExtraEnv: () => extra,
      wsConnector(url, { headers }) {
        seen.push(new URL(url).searchParams.get("key") || headers.Authorization.slice(7));
        return Object.assign(new EventEmitter(), { close() {} });
      },
    });
    t.after(() => engine.shutdown());
    assert.equal(engine.getProvidersInfo().available, false);
    for (const key of [randomUUID(), randomUUID()]) {
      extra = { [name]: key, CLOUDDIVE_LIVE_MODEL: key, CLOUDDIVE_LIVE_WS_URL: key };
      const info = engine.getProvidersInfo();
      assert.equal(info.available, true);
      assert.equal(info.defaultProvider, id);
      assert.ok(!JSON.stringify(info).includes(key.slice(0, 8)));
      connect(engine, id);
      assert.equal(seen.at(-1), key);
    }
    extra = { [name]: "  " };
    assert.equal(engine.getProvidersInfo().available, false);
    assert.deepEqual(env, {});
  });
}

test("explicit overrides win, blank dynamic keys preserve the base env", () => {
  const env = Object.freeze({ OPENAI_API_KEY: "base" });
  for (const [dynamic, explicit, expected] of [["new", "direct", "direct"], ["new", "", "new"], [" ", "", "base"]]) {
    let auth;
    const engine = createLiveEngine({
      env, overrides: { openaiApiKey: explicit },
      getExtraEnv: () => ({ OPENAI_API_KEY: dynamic }),
      wsConnector(url, { headers }) {
        auth = headers.Authorization;
        return Object.assign(new EventEmitter(), { close() {} });
      },
    });
    connect(engine, "openai");
    engine.shutdown();
    assert.equal(auth, "Bearer " + expected);
  }
});

test("trusted liveConfigManager applies custom provider & disabled state without redacting non-secret config words", () => {
  const mgr = createLiveConfigManager({ env: Object.freeze({}) });
  mgr.updateConfig({
    enabled: true,
    provider: "custom",
    wsUrl: "wss://voice.example.test/v1/realtime",
    model: "my-realtime-v1",
    voice: "alloy",
    apiKey: "sk-live-secret-9988",
  });
  let connectedUrl = "";
  let connectedAuth = "";
  const engine = createLiveEngine({
    env: Object.freeze({}),
    liveConfigManager: mgr,
    wsConnector(url, { headers }) {
      connectedUrl = String(url);
      connectedAuth = headers.Authorization;
      return Object.assign(new EventEmitter(), { close() {} });
    },
  });
  try {
    const info = engine.getProvidersInfo();
    assert.equal(info.available, true);
    assert.equal(info.defaultProvider, "custom");
    connect(engine, "custom");
    assert.match(connectedUrl, /^wss:\/\/voice\.example\.test\/v1\/realtime/);
    assert.equal(connectedAuth, "Bearer sk-live-secret-9988");

    // Non-secret config words like "custom" or "alloy" must NOT appear in getSecretValues()
    const secrets = mgr.getSecretValues();
    assert.ok(secrets.includes("sk-live-secret-9988"));
    assert.equal(secrets.includes("custom"), false);
    assert.equal(secrets.includes("alloy"), false);
    assert.equal(redactText("custom voice alloy with sk-live-secret-9988", secrets), "custom voice alloy with [已隐藏]");

    // Explicitly disabling live config must hide providers even if base env has a key
    mgr.updateConfig({ enabled: false });
    assert.equal(engine.getProvidersInfo().available, false);
  } finally {
    engine.shutdown();
  }
});
