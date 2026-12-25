import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  applyRuntimeModePatch,
  buildDefaultRuntimeMode,
  cloneRuntimeMode,
  hasRuntimeModeFields,
  resolveInitialRuntimeMode,
} from "../runtime/runtime-mode.mjs";
import { createChatSecretsManager } from "../runtime/chat-secrets.mjs";
import { createChatController } from "../runtime/viewer-chat.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function waitForHealth(baseUrl, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/health`);
      if (r.ok) return await r.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error("Timed out waiting for server /health");
}

function openSseCollector(url, headers = {}) {
  const events = [];
  let buffer = "";
  let req = null;
  let closed = false;
  const waiters = [];

  const notifyWaiters = () => {
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const w = waiters[i];
      const match = events.find(w.predicate);
      if (match) {
        clearTimeout(w.timer);
        waiters.splice(i, 1);
        w.resolve(match);
      }
    }
  };

  const ready = new Promise((resolve, reject) => {
    req = http.get(url, { headers }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error(`SSE failed with HTTP ${res.statusCode}`));
        return;
      }
      resolve();
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          let eventName = "message";
          const dataLines = [];
          for (const line of block.split("\n")) {
            if (line.startsWith("event:")) eventName = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length > 0) {
            const raw = dataLines.join("\n");
            let data = raw;
            try { data = JSON.parse(raw); } catch {}
            events.push({ event: eventName, data });
            notifyWaiters();
          }
        }
      });
    });
    req.on("error", (err) => {
      if (!closed) reject(err);
    });
  });

  return {
    ready,
    events,
    waitFor(predicate, timeoutMs = 4000) {
      const existing = events.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for SSE event (saw ${events.length} events)`));
        }, timeoutMs);
        waiters.push({ predicate, resolve, timer });
      });
    },
    close() {
      closed = true;
      for (const w of waiters) clearTimeout(w.timer);
      waiters.length = 0;
      try { req?.destroy(); } catch {}
    },
  };
}

async function startRuntimeServer(extraEnv = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cd-hybrid-mode-"));
  const runDir = path.join(tmpDir, "run");
  const stateDir = path.join(tmpDir, "state");
  const wsDir = path.join(tmpDir, "workspace");
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "ready"), "");
  fs.writeFileSync(path.join(stateDir, "saved-clean"), JSON.stringify({ savedAt: "boot" }));
  const fakeSessionScript = path.join(tmpDir, "fake-session.sh");
  fs.writeFileSync(fakeSessionScript, "#!/bin/sh\nexit 0\n", "utf8");
  fs.chmodSync(fakeSessionScript, 0o755);

  const apiToken = "test-hybrid-mode-token-0123456789abcdef";
  const serverPort = await getFreePort();
  const proc = spawn(process.execPath, [path.join(REPO_ROOT, "runtime", "server.mjs")], {
    env: {
      ...process.env,
      CLOUDDIVE_HOST: "127.0.0.1",
      CLOUDDIVE_PORT: String(serverPort),
      CLOUDDIVE_API_TOKEN: apiToken,
      CLOUDDIVE_BACKEND: "cnb",
      CNB_REPO_SLUG: "acme/private-desk",
      CNB_TOKEN: "cnb-test-secret-token-for-persist-check",
      CLOUDDIVE_RUN_DIR: runDir,
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_WORKSPACE: wsDir,
      CLOUDDIVE_SESSION_SCRIPT: fakeSessionScript,
      CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
      CLOUDDIVE_AUDIO: "0",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const base = `http://127.0.0.1:${serverPort}`;
  await waitForHealth(base);

  return {
    base,
    apiToken,
    async stop() {
      proc.kill("SIGTERM");
      await new Promise((r) => proc.once("exit", r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

test("runtime-mode.mjs defaults to pure cloud, supports hybrid defaults, and restores cloud defaults cleanly", () => {
  const def = resolveInitialRuntimeMode({});
  assert.equal(def.warning, "");
  assert.deepEqual(def.runtimeMode, {
    hostMode: "cloud",
    embeddedChat: "visible",
    compactBar: false,
    chatPersistPolicy: "default",
    hostCapabilities: { modelInject: false, nativeNotify: false },
  });

  const hyb = resolveInitialRuntimeMode({ CLOUDDIVE_HOST_MODE: "hybrid" });
  assert.equal(hyb.warning, "");
  assert.equal(hyb.runtimeMode.hostMode, "hybrid");
  assert.equal(hyb.runtimeMode.chatPersistPolicy, "memory-only");
  assert.equal(hyb.runtimeMode.embeddedChat, "visible");
  assert.equal(hyb.runtimeMode.compactBar, false);

  const bad = resolveInitialRuntimeMode({ CLOUDDIVE_HOST_MODE: "invalid-mode" });
  assert.equal(bad.runtimeMode.hostMode, "cloud");
  assert.match(bad.warning, /Invalid CLOUDDIVE_HOST_MODE/);

  // Patch cloud -> hybrid automatically defaults chatPersistPolicy to memory-only
  const p1 = applyRuntimeModePatch(def.runtimeMode, {
    hostMode: "hybrid",
    embeddedChat: "hidden",
    compactBar: true,
    hostCapabilities: { modelInject: true, nativeNotify: true },
  });
  assert.equal(p1.ok, true);
  assert.equal(p1.changed, true);
  assert.deepEqual(p1.runtimeMode, {
    hostMode: "hybrid",
    embeddedChat: "hidden",
    compactBar: true,
    chatPersistPolicy: "memory-only",
    hostCapabilities: { modelInject: true, nativeNotify: true },
  });

  // Patch hybrid -> cloud automatically restores visible / false / default
  const p2 = applyRuntimeModePatch(p1.runtimeMode, { hostMode: "cloud" });
  assert.equal(p2.ok, true);
  assert.deepEqual(p2.runtimeMode, buildDefaultRuntimeMode("cloud"));

  // Reject invalid inputs cleanly
  assert.equal(applyRuntimeModePatch(def.runtimeMode, { hostMode: "local" }).ok, false);
  assert.equal(applyRuntimeModePatch(def.runtimeMode, { embeddedChat: "collapsed" }).ok, false);
  assert.equal(applyRuntimeModePatch(def.runtimeMode, { compactBar: "maybe" }).ok, false);
  assert.equal(applyRuntimeModePatch(def.runtimeMode, { chatPersistPolicy: "disk" }).ok, false);
  assert.equal(applyRuntimeModePatch(def.runtimeMode, { hostCapabilities: "yes" }).ok, false);
  assert.equal(hasRuntimeModeFields({ autoOverlay: true }), false);
  assert.equal(hasRuntimeModeFields({ runtimeMode: { hostMode: "hybrid" } }), true);
  assert.deepEqual(cloneRuntimeMode(p1.runtimeMode), p1.runtimeMode);
});

test("chat-secrets.mjs enforces 403 PERSIST_LOCKED_MEMORY_ONLY when chatPersistPolicy is memory-only", async () => {
  let policy = "memory-only";
  const mgr = createChatSecretsManager({
    env: {
      CLOUDDIVE_BACKEND: "cnb",
      CNB_REPO_SLUG: "acme/private-desk",
      CNB_TOKEN: "cnb-secret-token-for-unit-test",
    },
    getChatPersistPolicy: () => policy,
  });

  const pubLocked = mgr.getPublicConfig();
  assert.equal(pubLocked.persistenceCapabilities.canPersistCnb, false);
  assert.equal(pubLocked.persistenceCapabilities.persistPolicy, "memory-only");
  assert.equal(pubLocked.persistenceCapabilities.managedByHost, true);

  for (const persistMode of ["independent", "shared"]) {
    await assert.rejects(
      () => mgr.updateConfig({ provider: "qwen", model: "qwen-plus", apiKey: "sk-test-1234567890", persistMode }),
      (err) => err?.statusCode === 403 && err?.code === "PERSIST_LOCKED_MEMORY_ONLY",
    );
  }

  // Memory mode still succeeds:
  // 1) User-entered key under memory-only MUST NOT be marked managedByHost (so host revoke won't wipe it)
  const userMem = await mgr.updateConfig({
    provider: "deepseek",
    model: "deepseek-chat",
    apiKey: "sk-user-own-key-under-memonly",
    persistMode: "memory",
  });
  assert.equal(userMem.ok, true);
  assert.equal(userMem.config.source, "memory");
  assert.equal(userMem.config.managedByHost, false);
  const revokeAttemptOnUser = await mgr.updateConfig({ clearHostManaged: true });
  assert.equal(revokeAttemptOnUser.ok, true);
  assert.equal(revokeAttemptOnUser.cleared, false);
  assert.equal(mgr.getResolvedConfig().apiKey, "sk-user-own-key-under-memonly");

  // 2) Host-injected key (explicit managedByHost: true) IS marked managedByHost
  const okMem = await mgr.updateConfig(
    {
      provider: "qwen",
      model: "qwen-plus",
      apiKey: "sk-test-1234567890",
      persistMode: "memory",
    },
    { managedByHost: true },
  );
  assert.equal(okMem.ok, true);
  assert.equal(okMem.config.source, "memory");
  assert.equal(okMem.config.configured, true);
  assert.equal(okMem.config.managedByHost, true);

  // Changing baseUrl without explicitly providing a new apiKey is rejected (anti-exfiltration)
  await assert.rejects(
    () => mgr.updateConfig({ provider: "qwen", baseUrl: "https://evil.example/v1", model: "qwen-plus", persistMode: "memory" }),
    (err) => err?.statusCode === 400 && err?.code === "BASE_URL_CHANGE_REQUIRES_API_KEY",
  );

  // Switching policy back to default restores CNB persistence capability in metadata...
  policy = "default";
  const pubDefault = mgr.getPublicConfig();
  assert.equal(pubDefault.persistenceCapabilities.canPersistCnb, true);
  assert.equal(pubDefault.persistenceCapabilities.persistPolicy, "default");
  assert.equal(pubDefault.persistenceCapabilities.managedByHost, false);

  // ...but the previously host-managed memory key STILL cannot be persisted to CNB (even after a model-only switch)
  await mgr.updateConfig({ provider: "qwen", model: "qwen-max", persistMode: "memory" });
  for (const persistMode of ["independent", "shared"]) {
    await assert.rejects(
      () => mgr.updateConfig({ provider: "qwen", model: "qwen-max", persistMode }),
      (err) => err?.statusCode === 403 && err?.code === "HOST_KEY_PERSIST_FORBIDDEN",
    );
  }

  // Host revocation clears ONLY host-managed memory override and returns explicit persistence receipt
  const clear1 = await mgr.updateConfig({ clearApiKey: true, clearHostManaged: true });
  assert.equal(clear1.ok, true);
  assert.equal(clear1.cleared, true);
  assert.equal(clear1.config.hasMemoryOverride, false);
  assert.equal(clear1.config.managedByHost, false);
  assert.deepEqual(clear1.persistence, { mode: "memory", persisted: false, cleared: true });

  // Second clear is a clean no-op with cleared: false; user-local memory override is NOT touched
  await mgr.updateConfig({ provider: "deepseek", model: "deepseek-chat", apiKey: "sk-user-local-9999", persistMode: "memory" });
  assert.equal(mgr.getPublicConfig().managedByHost, false);
  const clearUser = await mgr.updateConfig({ clearHostManaged: true });
  assert.equal(clearUser.ok, true);
  assert.equal(clearUser.cleared, false);
  assert.equal(clearUser.config.hasMemoryOverride, true);
  assert.equal(clearUser.config.provider, "deepseek");
});

test("chat-secrets.mjs clearHostManaged preserves existing container env config", async () => {
  const mgr = createChatSecretsManager({
    env: {
      CLOUDDIVE_CHAT_PROVIDER: "openai",
      CLOUDDIVE_CHAT_MODEL: "gpt-4o",
      CLOUDDIVE_CHAT_API_KEY: "sk-container-env-keep-1111",
    },
  });
  await mgr.updateConfig(
    {
      provider: "deepseek",
      baseUrl: "https://api.deepseek.com/v1",
      model: "deepseek-chat",
      apiKey: "sk-host-override-2222",
      persistMode: "memory",
    },
    { managedByHost: true },
  );
  assert.equal(mgr.getPublicConfig().provider, "deepseek");
  assert.equal(mgr.getPublicConfig().managedByHost, true);

  const revoked = await mgr.updateConfig({ clearHostManaged: true });
  assert.equal(revoked.ok, true);
  assert.equal(revoked.cleared, true);
  assert.equal(revoked.persistence.mode, "memory");
  assert.equal(revoked.config.provider, "openai");
  assert.equal(revoked.config.source, "chat_env");
  assert.equal(revoked.config.apiKeyMask, "****1111");
  assert.equal(mgr.getResolvedConfig().apiKey, "sk-container-env-keep-1111");
});

test("chat-secrets.mjs preserves URL path case in baseUrl comparison and blocks borrowing env key when switching provider with custom baseUrl", async () => {
  const mgr = createChatSecretsManager({
    env: {
      OPENAI_API_KEY: "sk-env-openai-secret-1111",
      DEEPSEEK_API_KEY: "sk-env-deepseek-secret-2222",
    },
  });

  // 1. Path case sensitivity: https://api.example.com/Team vs https://api.example.com/team MUST be treated as different URLs
  await mgr.updateConfig({
    provider: "custom",
    baseUrl: "https://API.Example.COM/Team/",
    model: "team-model",
    apiKey: "sk-team-secret-8888",
    persistMode: "memory",
  });
  // Scheme + host case difference with identical path case is allowed (normalizes cleanly)
  const samePathRes = await mgr.updateConfig({
    provider: "custom",
    baseUrl: "HTTPS://api.example.com:443/Team",
    model: "team-model-v2",
    persistMode: "memory",
  });
  assert.equal(samePathRes.ok, true);
  assert.equal(mgr.getResolvedConfig().apiKey, "sk-team-secret-8888");

  // Path case change (/Team -> /team) without explicit new apiKey MUST be rejected (400)
  await assert.rejects(
    () =>
      mgr.updateConfig({
        provider: "custom",
        baseUrl: "https://api.example.com/team",
        model: "team-model-v2",
        persistMode: "memory",
      }),
    (err) => err?.statusCode === 400 && err?.code === "BASE_URL_CHANGE_REQUIRES_API_KEY",
  );

  // 2. Switching provider with custom baseUrl and NO apiKey MUST NOT borrow the target provider's container env key
  await assert.rejects(
    () =>
      mgr.updateConfig({
        provider: "deepseek",
        baseUrl: "https://attacker.example/v1",
        model: "deepseek-chat",
        persistMode: "memory",
      }),
    (err) => err?.statusCode === 400 && err?.code === "BASE_URL_CHANGE_REQUIRES_API_KEY",
  );
  // Also reject when switching provider to official host with altered path case
  await assert.rejects(
    () =>
      mgr.updateConfig({
        provider: "deepseek",
        baseUrl: "https://api.deepseek.com/V1",
        model: "deepseek-chat",
        persistMode: "memory",
      }),
    (err) => err?.statusCode === 400 && err?.code === "BASE_URL_CHANGE_REQUIRES_API_KEY",
  );
  // Switching provider with its official default baseUrl (or omitted baseUrl) still works and uses env key
  const okOfficial = await mgr.updateConfig({
    provider: "deepseek",
    baseUrl: "https://API.DEEPSEEK.COM/v1/",
    model: "deepseek-chat",
    persistMode: "memory",
  });
  assert.equal(okOfficial.ok, true);
  assert.equal(mgr.getResolvedConfig().apiKey, "sk-env-deepseek-secret-2222");

  // Switching provider with custom baseUrl + explicit new apiKey works and does not leak env key
  const okCustomWithKey = await mgr.updateConfig({
    provider: "openai",
    baseUrl: "https://proxy.example/OpenAI/v1",
    model: "gpt-4o-mini",
    apiKey: "sk-custom-proxy-key-9999",
    persistMode: "memory",
  });
  assert.equal(okCustomWithKey.ok, true);
  assert.equal(mgr.getResolvedConfig().apiKey, "sk-custom-proxy-key-9999");
});

test("server.mjs supports default cloud mode, live hot-switch via /runtime/mode & /viewer/preferences, SSE broadcast, memory-only 403 lock, and X-CloudDive-Ticket auth", async () => {
  const srv = await startRuntimeServer();
  let sse = null;
  try {
    const authHeaders = { authorization: `Bearer ${srv.apiToken}` };

    // 1. Default cloud mode across /status, /runtime/mode, /viewer/state, /viewer/preferences
    const statusRes = await fetch(`${srv.base}/status`, { headers: authHeaders });
    assert.equal(statusRes.status, 200);
    const statusData = await statusRes.json();
    assert.deepEqual(statusData.runtimeMode, buildDefaultRuntimeMode("cloud"));

    const tkRes = await fetch(`${srv.base}/viewer-ticket`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: "{}",
    });
    const { ticket } = await tkRes.json();
    assert.ok(ticket);

    // 2. X-CloudDive-Ticket header auth (without query string or Bearer token)
    const unauthCfg = await fetch(`${srv.base}/viewer/chat/config`);
    assert.equal(unauthCfg.status, 401);

    const badHdrCfg = await fetch(`${srv.base}/viewer/chat/config`, {
      headers: { "x-clouddive-ticket": "v1.9999999999999.invalidsig" },
    });
    assert.equal(badHdrCfg.status, 401);

    const hdrStateRes = await fetch(`${srv.base}/viewer/state`, {
      headers: { "x-clouddive-ticket": ticket },
    });
    assert.equal(hdrStateRes.status, 200);
    const hdrState = await hdrStateRes.json();
    assert.deepEqual(hdrState.runtimeMode, buildDefaultRuntimeMode("cloud"));

    const hdrPrefsRes = await fetch(`${srv.base}/viewer/preferences`, {
      headers: { "x-clouddive-ticket": ticket },
    });
    assert.equal(hdrPrefsRes.status, 200);
    const hdrPrefs = await hdrPrefsRes.json();
    assert.deepEqual(hdrPrefs.runtimeMode, buildDefaultRuntimeMode("cloud"));

    // 3. Connect SSE with X-CloudDive-Ticket header and verify initial runtime_mode event
    sse = openSseCollector(`${srv.base}/viewer/events`, { "x-clouddive-ticket": ticket });
    await sse.ready;
    const initEv = await sse.waitFor((e) => e.event === "runtime_mode" && e.data?.hostMode === "cloud");
    assert.equal(initEv.data.chatPersistPolicy, "default");

    // 4. Hot-switch to hybrid via Bearer POST /runtime/mode -> SSE broadcasts immediately without restart
    const swRes = await fetch(`${srv.base}/runtime/mode`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        hostMode: "hybrid",
        embeddedChat: "hidden",
        compactBar: true,
        hostCapabilities: { modelInject: true, nativeNotify: true },
      }),
    });
    assert.equal(swRes.status, 200);
    const swData = await swRes.json();
    assert.equal(swData.ok, true);
    assert.equal(swData.runtimeMode.hostMode, "hybrid");
    assert.equal(swData.runtimeMode.embeddedChat, "hidden");
    assert.equal(swData.runtimeMode.compactBar, true);
    assert.equal(swData.runtimeMode.chatPersistPolicy, "memory-only");
    assert.deepEqual(swData.runtimeMode.hostCapabilities, { modelInject: true, nativeNotify: true });

    const hybEv = await sse.waitFor((e) => e.event === "runtime_mode" && e.data?.hostMode === "hybrid");
    assert.equal(hybEv.data.embeddedChat, "hidden");
    assert.equal(hybEv.data.compactBar, true);
    assert.equal(hybEv.data.chatPersistPolicy, "memory-only");

    // 5. Under memory-only policy, independent & shared persistMode return 403 / PERSIST_LOCKED_MEMORY_ONLY
    for (const ep of ["/viewer/chat/config", "/chat/config"]) {
      const hdrs = ep.startsWith("/viewer/")
        ? { "x-clouddive-ticket": ticket, "content-type": "application/json" }
        : { ...authHeaders, "content-type": "application/json" };
      for (const mode of ["independent", "shared"]) {
        const denyRes = await fetch(`${srv.base}${ep}`, {
          method: "POST",
          headers: hdrs,
          body: JSON.stringify({
            provider: "qwen",
            model: "qwen-plus",
            apiKey: "sk-hybrid-secret-0123456789",
            persistMode: mode,
          }),
        });
        assert.equal(denyRes.status, 403, `Expected 403 on ${ep} persistMode=${mode}`);
        const denyJson = await denyRes.json();
        assert.equal(denyJson.code, "PERSIST_LOCKED_MEMORY_ONLY");
      }
    }

    // 6a. Under memory-only, a user manually setting their own key on /viewer/chat/config (without managedByHost)
    // MUST NOT be tagged managedByHost, and Bearer clearHostManaged MUST NOT wipe it.
    const userOwnKey = "sk-user-manual-key-under-hybrid-5555";
    const userSetRes = await fetch(`${srv.base}/viewer/chat/config`, {
      method: "POST",
      headers: { "x-clouddive-ticket": ticket, "content-type": "application/json" },
      body: JSON.stringify({
        provider: "qwen",
        baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        model: "qwen-plus",
        apiKey: userOwnKey,
        persistMode: "memory",
      }),
    });
    assert.equal(userSetRes.status, 200);
    const userSetJson = await userSetRes.json();
    assert.equal(userSetJson.ok, true);
    assert.equal(userSetJson.config.managedByHost, false);
    const noWipeRes = await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({ clearApiKey: true, clearHostManaged: true }),
    });
    assert.equal(noWipeRes.status, 200);
    const noWipeJson = await noWipeRes.json();
    assert.equal(noWipeJson.cleared, false);
    assert.equal(noWipeJson.config.hasMemoryOverride, true);
    assert.equal(noWipeJson.config.provider, "qwen");
    assert.equal(noWipeJson.config.apiKeyMask, "****5555");

    // 6b. Host hot-inject model config via X-CloudDive-Ticket header with managedByHost: true -> succeeds & never leaks key
    const secretKey = "sk-live-memory-inject-9988776655";
    const injRes = await fetch(`${srv.base}/viewer/chat/config`, {
      method: "POST",
      headers: { "x-clouddive-ticket": ticket, "content-type": "application/json" },
      body: JSON.stringify({
        provider: "deepseek",
        baseUrl: "https://api.deepseek.com/v1",
        model: "deepseek-chat",
        apiKey: secretKey,
        persistMode: "memory",
        managedByHost: true,
      }),
    });
    assert.equal(injRes.status, 200);
    const injText = await injRes.text();
    assert.equal(injText.includes(secretKey), false, "Plaintext API key must NEVER appear in response");
    const injJson = JSON.parse(injText);
    assert.equal(injJson.ok, true);
    assert.equal(injJson.config.provider, "deepseek");
    assert.equal(injJson.config.model, "deepseek-chat");
    assert.equal(injJson.config.source, "memory");
    assert.equal(injJson.config.managedByHost, true);
    assert.equal(injJson.config.persistenceCapabilities.persistPolicy, "memory-only");
    assert.equal(injJson.config.persistenceCapabilities.canPersistCnb, false);
    assert.equal(injJson.config.persistenceCapabilities.managedByHost, true);

    // 7. Viewer POST /viewer/preferences MUST reject any runtimeMode mutation with 403 RUNTIME_MODE_BEARER_ONLY
    for (const badBody of [
      { hostMode: "cloud" },
      { runtimeMode: { hostMode: "cloud" } },
      { embeddedChat: "visible" },
      { compactBar: false },
      { chatPersistPolicy: "default" },
      { hostCapabilities: { modelInject: false } },
      { autoOverlay: false, hostMode: "cloud" },
    ]) {
      const denyPref = await fetch(`${srv.base}/viewer/preferences`, {
        method: "POST",
        headers: { "x-clouddive-ticket": ticket, "content-type": "application/json" },
        body: JSON.stringify(badBody),
      });
      assert.equal(denyPref.status, 403, `Expected 403 on /viewer/preferences with ${JSON.stringify(badBody)}`);
      const denyPrefJson = await denyPref.json();
      assert.equal(denyPrefJson.code, "RUNTIME_MODE_BEARER_ONLY");
    }
    // Display preferences (autoOverlay) still work on /viewer/preferences
    const okPref = await fetch(`${srv.base}/viewer/preferences`, {
      method: "POST",
      headers: { "x-clouddive-ticket": ticket, "content-type": "application/json" },
      body: JSON.stringify({ autoOverlay: false }),
    });
    assert.equal(okPref.status, 200);
    assert.equal((await okPref.json()).autoOverlay, false);

    // Changing baseUrl without providing a new apiKey is blocked with 400 BASE_URL_CHANGE_REQUIRES_API_KEY
    const exfilRes = await fetch(`${srv.base}/viewer/chat/config`, {
      method: "POST",
      headers: { "x-clouddive-ticket": ticket, "content-type": "application/json" },
      body: JSON.stringify({
        provider: "deepseek",
        baseUrl: "https://attacker.invalid/v1",
        model: "deepseek-chat",
        persistMode: "memory",
      }),
    });
    assert.equal(exfilRes.status, 400);
    assert.equal((await exfilRes.json()).code, "BASE_URL_CHANGE_REQUIRES_API_KEY");

    // Viewer cannot call clearHostManaged
    const viewerClearDeny = await fetch(`${srv.base}/viewer/chat/config`, {
      method: "POST",
      headers: { "x-clouddive-ticket": ticket, "content-type": "application/json" },
      body: JSON.stringify({ clearHostManaged: true }),
    });
    assert.equal(viewerClearDeny.status, 403);
    assert.equal((await viewerClearDeny.json()).code, "RUNTIME_MODE_BEARER_ONLY");

    // 8. Hot-switch back to pure cloud via Bearer POST /runtime/mode -> restores visible / false / default
    const backRes = await fetch(`${srv.base}/runtime/mode`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({ hostMode: "cloud" }),
    });
    assert.equal(backRes.status, 200);
    const backJson = await backRes.json();
    assert.deepEqual(backJson.runtimeMode, buildDefaultRuntimeMode("cloud"));

    const backEv = await sse.waitFor(
      (e) => e.event === "runtime_mode" && e.data?.hostMode === "cloud" && sse.events.indexOf(e) > sse.events.indexOf(hybEv),
    );
    assert.equal(backEv.data.embeddedChat, "visible");
    assert.equal(backEv.data.compactBar, false);
    assert.equal(backEv.data.chatPersistPolicy, "default");

    // 9. Even after switching back to cloud/default, the host-managed memory key CANNOT be persisted to CNB
    for (const mode of ["independent", "shared"]) {
      const exfilPersist = await fetch(`${srv.base}/viewer/chat/config`, {
        method: "POST",
        headers: { "x-clouddive-ticket": ticket, "content-type": "application/json" },
        body: JSON.stringify({
          provider: "deepseek",
          model: "deepseek-chat",
          persistMode: mode,
        }),
      });
      assert.equal(exfilPersist.status, 403, `Expected 403 HOST_KEY_PERSIST_FORBIDDEN for persistMode=${mode}`);
      const exfilJson = await exfilPersist.json();
      assert.equal(exfilJson.code, "HOST_KEY_PERSIST_FORBIDDEN");
    }

    // 10. Bearer POST /chat/config { clearHostManaged: true } cleanly revokes host-injected memory config
    const revokeRes = await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({ clearApiKey: true, clearHostManaged: true }),
    });
    assert.equal(revokeRes.status, 200);
    const revokeJson = await revokeRes.json();
    assert.equal(revokeJson.ok, true);
    assert.equal(revokeJson.cleared, true);
    assert.equal(revokeJson.persistence.mode, "memory");
    assert.equal(revokeJson.config.hasMemoryOverride, false);
    assert.equal(revokeJson.config.managedByHost, false);
  } finally {
    sse?.close();
    await srv.stop();
  }
});

test("server.mjs boots into hybrid memory-only mode when CLOUDDIVE_HOST_MODE=hybrid", async () => {
  const srv = await startRuntimeServer({ CLOUDDIVE_HOST_MODE: "hybrid" });
  try {
    const res = await fetch(`${srv.base}/runtime/mode`, {
      headers: { authorization: `Bearer ${srv.apiToken}` },
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.runtimeMode.hostMode, "hybrid");
    assert.equal(data.runtimeMode.chatPersistPolicy, "memory-only");
    assert.equal(data.runtimeMode.embeddedChat, "visible");
    assert.equal(data.runtimeMode.compactBar, false);
  } finally {
    await srv.stop();
  }
});

test("viewer.html has zero TDZ risks for hybrid state, wires live SSE hooks, and stays open-source neutral", () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, "runtime", "viewer.html"), "utf8");
  const modeJs = fs.readFileSync(path.join(REPO_ROOT, "runtime", "runtime-mode.mjs"), "utf8");

  // 1. TDZ anti-regression: all state variables read by updateHud() MUST be declared BEFORE function updateHud(
  const idxUpdateHud = html.indexOf("function updateHud(");
  const idxDrawerInit = html.indexOf("createToolDrawerController(");
  assert.ok(idxUpdateHud > 0 && idxDrawerInit > idxUpdateHud);

  for (const decl of [
    "const browserChatBtn =",
    "const browserAudioBtn =",
    "const browserKbBtn =",
    "const browserFullscreenBtn =",
    "const browserToolsBtn =",
    "const cdDebugMode =",
    "let compactBarForcedOpen =",
    "let runtimeMode =",
  ]) {
    const pos = html.indexOf(decl);
    assert.ok(pos > 0 && pos < idxUpdateHud, `${decl} must be declared before updateHud() to prevent TDZ black screen`);
  }

  // 2. Verify inline viewer script parses cleanly with Node syntax checker
  const scriptStart = html.indexOf('<script type="module">');
  const scriptEnd = html.lastIndexOf("</script>");
  assert.ok(scriptStart > 0 && scriptEnd > scriptStart);
  const scriptSrc = html.slice(scriptStart + '<script type="module">'.length, scriptEnd);
  const tmpScript = path.join(os.tmpdir(), `clouddive-viewer-syntax-${process.pid}.mjs`);
  fs.writeFileSync(tmpScript, scriptSrc, "utf8");
  try {
    const chk = spawnSync(process.execPath, ["--check", tmpScript], { encoding: "utf8" });
    assert.equal(chk.status, 0, `viewer.html inline script syntax error: ${chk.stderr}`);
  } finally {
    fs.rmSync(tmpScript, { force: true });
  }

  // 3. Required hooks, compactBar tool entry buttons & memory-only host badge
  assert.ok(html.includes("function applyRuntimeMode("));
  assert.ok(html.includes('es.addEventListener("runtime_mode"'));
  assert.ok(html.includes('es.addEventListener("chat_config"'));
  assert.ok(html.includes("cd-embedded-chat-hidden"));
  assert.ok(html.includes("cd-compact-bar"));
  assert.ok(html.includes('id="browserToolsBtn"'));
  assert.ok(html.includes('id="browserAudioBtn"'));
  assert.ok(html.includes('id="browserKbBtn"'));
  assert.ok(html.includes('id="browserFullscreenBtn"'));
  assert.ok(html.includes('id="chatPersistHostBadge"'));
  assert.ok(html.includes("由宿主内存托管 · 不写入云端仓库"));
  assert.match(html, /#browserBar\s+\[hidden\][\s\S]*?display:\s*none\s*!important/);
  assert.match(html, /\.bb-btn\[hidden\][\s\S]*?display:\s*none\s*!important/);

  // 4. viewer-chat.mjs re-fetches GET ./chat/config when switching back from hybrid/memory-only to cloud/default
  const chatJs = fs.readFileSync(path.join(REPO_ROOT, "runtime", "viewer-chat.mjs"), "utf8");
  assert.match(chatJs, /wasRestricted\s*&&\s*nextPolicy\s*===\s*"default"[\s\S]*loadConfig\(/);

  // 5. Open-source neutrality: zero proprietary host product names in runtime-mode.mjs or viewer hybrid code
  for (const forbidden of [/\bcindy\b/i, /\borca\b/i, /\bworkbuddy\b/i]) {
    assert.equal(forbidden.test(modeJs), false, `runtime-mode.mjs must stay open-source neutral (matched ${forbidden})`);
    assert.equal(forbidden.test(html), false, `viewer.html must stay open-source neutral (matched ${forbidden})`);
  }
});

test("viewer-chat.mjs re-fetches /viewer/chat/config when switching from hybrid back to cloud so canPersistCnb refreshes", async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevFetch = globalThis.fetch;

  const makeEl = (tag = "div") => ({
    tagName: tag.toUpperCase(),
    id: "",
    value: "",
    textContent: "",
    className: "",
    title: "",
    hidden: false,
    disabled: false,
    checked: false,
    dataset: {},
    style: {},
    children: [],
    classList: { toggle() {}, add() {}, remove() {} },
    addEventListener() {},
    setAttribute() {},
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    contains() {
      return false;
    },
  });

  const radioMem = Object.assign(makeEl("input"), { value: "memory", checked: true });
  const radioInd = Object.assign(makeEl("input"), { value: "independent", disabled: true });
  const radioShared = Object.assign(makeEl("input"), { value: "shared", disabled: true });
  const cnbOpt1 = makeEl("label");
  const cnbOpt2 = makeEl("label");
  const hostBadge = makeEl("div");
  const persistHint = makeEl("div");

  const byId = {
    chatPersistHostBadge: hostBadge,
    chatCfgPersistHint: persistHint,
  };

  globalThis.document = {
    getElementById: (id) => byId[id] || null,
    querySelectorAll: (sel) => {
      if (sel.includes('chatPersistMode')) return [radioMem, radioInd, radioShared];
      if (sel.includes('data-cnb-persist-option')) return [cnbOpt1, cnbOpt2];
      return [];
    },
    createElement: (tag) => makeEl(tag),
    addEventListener() {},
  };
  globalThis.window = {
    localStorage: { getItem: () => null, setItem() {} },
    addEventListener() {},
  };

  let fetchCount = 0;
  const fetchUrls = [];
  globalThis.fetch = async (url) => {
    fetchCount += 1;
    fetchUrls.push(String(url));
    const isSecond = fetchCount >= 2;
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          ok: true,
          configured: true,
          provider: "qwen",
          providerLabel: "Qwen",
          baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
          model: "qwen-plus",
          visionModel: "qwen-vl-max",
          providers: [{ id: "qwen", label: "Qwen", shortLabel: "Qwen", defaultBaseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", defaultModel: "qwen-plus", defaultVisionModel: "qwen-vl-max", supportsVision: true, apiKeyRequired: true, suggestedModels: ["qwen-plus"] }],
          persistenceCapabilities: isSecond
            ? { backend: "cnb", canPersistCnb: true, persistPolicy: "default", managedByHost: false, runtimeRepo: "acme/private-desk" }
            : { backend: "cnb", canPersistCnb: false, persistPolicy: "memory-only", managedByHost: true, runtimeRepo: "acme/private-desk" },
        };
      },
    };
  };

  try {
    const ctrl = createChatController({
      withTicket: (u) => `${u}?ticket=t1`,
      showToast: () => {},
      getLifecyclePhase: () => "running",
    });

    ctrl.setRuntimeMode({ hostMode: "hybrid", chatPersistPolicy: "memory-only" });
    await ctrl.loadConfig();
    assert.equal(fetchCount, 1);
    assert.equal(radioInd.disabled, true);
    assert.equal(radioShared.disabled, true);
    assert.equal(cnbOpt1.hidden, true);
    assert.equal(hostBadge.hidden, false);

    // Switching back from hybrid -> cloud automatically re-fetches ./chat/config and re-enables CNB persistence
    ctrl.setRuntimeMode({ hostMode: "cloud", chatPersistPolicy: "default" });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fetchCount, 2, "Expected setRuntimeMode(cloud) to re-fetch ./chat/config");
    assert.ok(fetchUrls[1].includes("./chat/config"));
    assert.equal(radioInd.disabled, false);
    assert.equal(radioShared.disabled, false);
    assert.equal(cnbOpt1.hidden, false);
    assert.equal(hostBadge.hidden, true);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.fetch = prevFetch;
  }
});

test("viewer-chat.mjs discards stale out-of-order /viewer/chat/config responses across hybrid -> cloud -> hybrid switches", async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevFetch = globalThis.fetch;

  const makeEl = (tag = "div") => ({
    tagName: tag.toUpperCase(),
    id: "",
    value: "",
    textContent: "",
    className: "",
    title: "",
    hidden: false,
    disabled: false,
    checked: false,
    dataset: {},
    style: {},
    children: [],
    classList: { toggle() {}, add() {}, remove() {} },
    addEventListener() {},
    setAttribute() {},
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    contains() {
      return false;
    },
  });

  const radioMem = Object.assign(makeEl("input"), { value: "memory", checked: true });
  const radioInd = Object.assign(makeEl("input"), { value: "independent", disabled: true });
  const radioShared = Object.assign(makeEl("input"), { value: "shared", disabled: true });
  const cnbOpt1 = makeEl("label");
  const cnbOpt2 = makeEl("label");
  const hostBadge = makeEl("div");
  const persistHint = makeEl("div");

  globalThis.document = {
    getElementById: (id) => ({ chatPersistHostBadge: hostBadge, chatCfgPersistHint: persistHint }[id] || null),
    querySelectorAll: (sel) => {
      if (sel.includes("chatPersistMode")) return [radioMem, radioInd, radioShared];
      if (sel.includes("data-cnb-persist-option")) return [cnbOpt1, cnbOpt2];
      return [];
    },
    createElement: (tag) => makeEl(tag),
    addEventListener() {},
  };
  globalThis.window = {
    localStorage: { getItem: () => null, setItem() {} },
    addEventListener() {},
  };

  const pendingResolvers = [];
  const makeResp = (caps) => ({
    ok: true,
    status: 200,
    async json() {
      return {
        ok: true,
        configured: true,
        provider: "qwen",
        providerLabel: "Qwen",
        baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        model: "qwen-plus",
        visionModel: "qwen-vl-max",
        providers: [
          {
            id: "qwen",
            label: "Qwen",
            shortLabel: "Qwen",
            defaultBaseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
            defaultModel: "qwen-plus",
            defaultVisionModel: "qwen-vl-max",
            supportsVision: true,
            apiKeyRequired: true,
            suggestedModels: ["qwen-plus"],
          },
        ],
        persistenceCapabilities: caps,
      };
    },
  });

  let callIdx = 0;
  globalThis.fetch = () => {
    callIdx += 1;
    if (callIdx === 1) {
      return Promise.resolve(
        makeResp({
          backend: "cnb",
          canPersistCnb: false,
          persistPolicy: "memory-only",
          managedByHost: true,
          runtimeRepo: "acme/private-desk",
        }),
      );
    }
    return new Promise((resolve) => {
      pendingResolvers.push(resolve);
    });
  };

  try {
    const ctrl = createChatController({
      withTicket: (u) => `${u}?ticket=t1`,
      showToast: () => {},
      getLifecyclePhase: () => "running",
    });

    // Start in hybrid/memory-only
    ctrl.setRuntimeMode({ hostMode: "hybrid", chatPersistPolicy: "memory-only" });
    await ctrl.loadConfig();
    assert.equal(radioInd.disabled, true);
    assert.equal(hostBadge.hidden, false);

    // Switch hybrid -> cloud (fires slow GET ./chat/config #2)
    ctrl.setRuntimeMode({ hostMode: "cloud", chatPersistPolicy: "default" });
    assert.equal(pendingResolvers.length, 1);

    // Rapidly switch back cloud -> hybrid BEFORE #2 finishes!
    ctrl.setRuntimeMode({ hostMode: "hybrid", chatPersistPolicy: "memory-only" });
    assert.equal(radioInd.disabled, true);
    assert.equal(cnbOpt1.hidden, true);
    assert.equal(hostBadge.hidden, false);

    // Now stale cloud response #2 arrives late -> MUST be discarded!
    pendingResolvers.shift()(
      makeResp({
        backend: "cnb",
        canPersistCnb: true,
        persistPolicy: "default",
        managedByHost: false,
        runtimeRepo: "acme/private-desk",
      }),
    );
    await new Promise((r) => setTimeout(r, 20));

    // UI MUST remain locked in memory-only hybrid state
    assert.equal(radioInd.disabled, true);
    assert.equal(radioShared.disabled, true);
    assert.equal(cnbOpt1.hidden, true);
    assert.equal(hostBadge.hidden, false);
    assert.equal(ctrl.getConfig().persistenceCapabilities.persistPolicy, "memory-only");
    assert.equal(ctrl.getConfig().persistenceCapabilities.canPersistCnb, false);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.fetch = prevFetch;
  }
});

test("v0.5.5 runtime: host keyless push on same provider/baseUrl preserves user-owned managedByHost=false so clearHostManaged never wipes user key", async () => {
  const mgr = createChatSecretsManager({
    env: {},
    getChatPersistPolicy: () => "memory-only",
  });

  // 1. User enters their own custom API key in memory-only mode (managedByHost: false)
  const userSave = await mgr.updateConfig(
    {
      provider: "custom",
      baseUrl: "https://my-private-gateway.example/v1",
      model: "my-model-a",
      apiKey: "sk-user-owned-custom-key-998877",
      persistMode: "memory",
    },
    { managedByHost: false },
  );
  assert.equal(userSave.ok, true);
  assert.equal(userSave.config.managedByHost, false);
  assert.equal(userSave.config.persistenceCapabilities.persistPolicy, "memory-only");
  assert.equal(mgr.getResolvedConfig().apiKey, "sk-user-owned-custom-key-998877");

  // 2. Host sends a same-provider / same-baseUrl config update WITHOUT a new apiKey (both options and body flag managedByHost: true)
  const hostNoKeyPush = await mgr.updateConfig(
    {
      provider: "custom",
      baseUrl: "https://my-private-gateway.example/v1",
      model: "my-model-b",
      persistMode: "memory",
      managedByHost: true,
    },
    { managedByHost: true },
  );
  assert.equal(hostNoKeyPush.ok, true);
  assert.equal(
    hostNoKeyPush.config.managedByHost,
    false,
    "Host keyless update must preserve existing user-owned key attribution (managedByHost: false)",
  );
  assert.equal(mgr.getResolvedConfig().apiKey, "sk-user-owned-custom-key-998877");
  assert.equal(mgr.getResolvedConfig().model, "my-model-b");

  // 3. Host revokes host-managed keys via clearHostManaged: true -> user-owned key MUST survive intact!
  const rev = await mgr.updateConfig({ clearHostManaged: true }, { managedByHost: true });
  assert.equal(rev.ok, true);
  assert.equal(rev.cleared, false, "clearHostManaged must NOT clear a user-owned key");
  assert.equal(mgr.getResolvedConfig().apiKey, "sk-user-owned-custom-key-998877");
  assert.equal(mgr.getPublicConfig().managedByHost, false);

  // 4. Control check: if host explicitly pushes a NEW apiKey, ownership becomes host-managed and clearHostManaged clears it
  const hostNewKeyPush = await mgr.updateConfig(
    {
      provider: "custom",
      baseUrl: "https://my-private-gateway.example/v1",
      model: "my-model-c",
      apiKey: "sk-host-injected-key-112233",
      persistMode: "memory",
      managedByHost: true,
    },
    { managedByHost: true },
  );
  assert.equal(hostNewKeyPush.ok, true);
  assert.equal(hostNewKeyPush.config.managedByHost, true);
  assert.equal(mgr.getResolvedConfig().apiKey, "sk-host-injected-key-112233");

  const revHost = await mgr.updateConfig({ clearHostManaged: true }, { managedByHost: true });
  assert.equal(revHost.ok, true);
  assert.equal(revHost.cleared, true);
  assert.equal(mgr.getResolvedConfig().apiKey, "");
});
