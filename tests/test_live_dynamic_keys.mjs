import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { createLiveEngine } from "../runtime/live-engine.mjs";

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
