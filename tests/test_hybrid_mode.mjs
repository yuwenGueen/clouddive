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
  bumpRuntimeModeEpoch,
  checkRuntimeModePreconditions,
  cloneRuntimeMode,
  hasRuntimeModeFields,
  isHybridMemoryOnlyMode,
  isValidModeBootId,
  isValidModeEpoch,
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

test("runtime-mode.mjs defaults to pure cloud with modeBootId/modeEpoch, supports hybrid defaults, enforces preconditions, and rejects client version overrides", () => {
  const def = resolveInitialRuntimeMode({});
  assert.equal(def.warning, "");
  assert.ok(isValidModeBootId(def.runtimeMode.modeBootId));
  assert.equal(def.runtimeMode.modeEpoch, 0);
  assert.equal(def.runtimeMode.hostMode, "cloud");
  assert.equal(def.runtimeMode.embeddedChat, "visible");
  assert.equal(def.runtimeMode.compactBar, false);
  assert.equal(def.runtimeMode.chatPersistPolicy, "default");
  assert.deepEqual(def.runtimeMode.hostCapabilities, { modelInject: false, nativeNotify: false });

  const hyb = resolveInitialRuntimeMode({ CLOUDDIVE_HOST_MODE: "hybrid" });
  assert.equal(hyb.warning, "");
  assert.ok(isValidModeBootId(hyb.runtimeMode.modeBootId));
  assert.notEqual(hyb.runtimeMode.modeBootId, def.runtimeMode.modeBootId, "Each boot generates an unpredictable unique modeBootId");
  assert.equal(hyb.runtimeMode.modeEpoch, 0);
  assert.equal(hyb.runtimeMode.hostMode, "hybrid");
  assert.equal(hyb.runtimeMode.chatPersistPolicy, "memory-only");
  assert.equal(hyb.runtimeMode.embeddedChat, "visible");
  assert.equal(hyb.runtimeMode.compactBar, false);
  assert.equal(isHybridMemoryOnlyMode(hyb.runtimeMode), true);

  const bad = resolveInitialRuntimeMode({ CLOUDDIVE_HOST_MODE: "invalid-mode" });
  assert.equal(bad.runtimeMode.hostMode, "cloud");
  assert.match(bad.warning, /Invalid CLOUDDIVE_HOST_MODE/);

  // Patch cloud -> hybrid automatically defaults chatPersistPolicy to memory-only, preserves modeBootId, increments modeEpoch
  const p1 = applyRuntimeModePatch(def.runtimeMode, {
    hostMode: "hybrid",
    embeddedChat: "hidden",
    compactBar: true,
    hostCapabilities: { modelInject: true, nativeNotify: true },
  });
  assert.equal(p1.ok, true);
  assert.equal(p1.changed, true);
  assert.equal(p1.exitedHybridMemoryOnly, false);
  assert.deepEqual(p1.runtimeMode, {
    hostMode: "hybrid",
    embeddedChat: "hidden",
    compactBar: true,
    chatPersistPolicy: "memory-only",
    hostCapabilities: { modelInject: true, nativeNotify: true },
    scopedHostKeyFence: true,
    monotonicRevokeWatermarks: true,
    modeBootId: def.runtimeMode.modeBootId,
    modeEpoch: 1,
  });

  // Patch hybrid -> cloud restores visible / false / default while preserving modeBootId and advancing modeEpoch
  const p2 = applyRuntimeModePatch(p1.runtimeMode, { hostMode: "cloud" });
  assert.equal(p2.ok, true);
  assert.equal(p2.exitedHybridMemoryOnly, true);
  assert.deepEqual(p2.runtimeMode, buildDefaultRuntimeMode("cloud", { modeBootId: def.runtimeMode.modeBootId, modeEpoch: 2 }));

  // Nested runtimeMode patch preserves server modeBootId and advances modeEpoch
  const p3 = applyRuntimeModePatch(p1.runtimeMode, { runtimeMode: { chatPersistPolicy: "default" } });
  assert.equal(p3.ok, true);
  assert.equal(p3.exitedHybridMemoryOnly, true);
  assert.equal(p3.runtimeMode.modeBootId, def.runtimeMode.modeBootId);
  assert.equal(p3.runtimeMode.modeEpoch, 2);

  // Client-supplied modeBootId / modeEpoch (top-level or nested) MUST be rejected with 400 MODE_VERSION_READONLY
  for (const badVersionBody of [
    { hostMode: "hybrid", modeBootId: "attacker-boot" },
    { hostMode: "hybrid", modeEpoch: 0 },
    { runtimeMode: { hostMode: "hybrid", modeBootId: "attacker-boot" } },
    { runtimeMode: { hostMode: "hybrid", modeEpoch: 99 } },
  ]) {
    const r = applyRuntimeModePatch(def.runtimeMode, badVersionBody);
    assert.equal(r.ok, false);
    assert.equal(r.statusCode, 400);
    assert.equal(r.code, "MODE_VERSION_READONLY");
  }

  // Preconditions return 409 MODE_EPOCH_CONFLICT with current runtimeMode on mismatch
  const c1 = applyRuntimeModePatch(p1.runtimeMode, { hostMode: "cloud", expectedModeEpoch: 0 });
  assert.equal(c1.ok, false);
  assert.equal(c1.statusCode, 409);
  assert.equal(c1.code, "MODE_EPOCH_CONFLICT");
  assert.equal(c1.runtimeMode.modeEpoch, 1);

  const c2 = applyRuntimeModePatch(p1.runtimeMode, { hostMode: "cloud", expectedBootId: "wrong-boot" });
  assert.equal(c2.ok, false);
  assert.equal(c2.statusCode, 409);
  assert.equal(c2.code, "MODE_EPOCH_CONFLICT");

  const c3 = applyRuntimeModePatch(p1.runtimeMode, { hostMode: "cloud", expectedHostMode: "cloud" });
  assert.equal(c3.ok, false);
  assert.equal(c3.statusCode, 409);
  assert.equal(c3.code, "MODE_EPOCH_CONFLICT");

  // Reject invalid inputs cleanly
  assert.equal(applyRuntimeModePatch(def.runtimeMode, { hostMode: "local" }).ok, false);
  assert.equal(applyRuntimeModePatch(def.runtimeMode, { embeddedChat: "collapsed" }).ok, false);
  assert.equal(applyRuntimeModePatch(def.runtimeMode, { compactBar: "maybe" }).ok, false);
  assert.equal(applyRuntimeModePatch(def.runtimeMode, { chatPersistPolicy: "disk" }).ok, false);
  assert.equal(applyRuntimeModePatch(def.runtimeMode, { hostCapabilities: "yes" }).ok, false);
  assert.equal(hasRuntimeModeFields({ autoOverlay: true }), false);
  assert.equal(hasRuntimeModeFields({ runtimeMode: { hostMode: "hybrid" } }), true);
  assert.equal(hasRuntimeModeFields({ modeEpoch: 1 }), true);
  assert.equal(hasRuntimeModeFields({ expectedBootId: "x" }), true);
  assert.deepEqual(cloneRuntimeMode(p1.runtimeMode), p1.runtimeMode);
  assert.equal(bumpRuntimeModeEpoch(p1.runtimeMode).modeEpoch, 2);
  assert.equal(isValidModeEpoch(0), true);
  assert.equal(isValidModeEpoch(-1), false);
  assert.equal(isValidModeEpoch("0"), false);
  assert.equal(checkRuntimeModePreconditions(p1.runtimeMode, { expectedBootId: p1.runtimeMode.modeBootId, expectedModeEpoch: 1 }, { requireVersion: true, requireHybridMemoryOnly: true }).ok, true);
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

    // 1. Default cloud mode across /status, /runtime/mode, /viewer/state, /viewer/preferences (consistent modeBootId + modeEpoch=0)
    const statusRes = await fetch(`${srv.base}/status`, { headers: authHeaders });
    assert.equal(statusRes.status, 200);
    const statusData = await statusRes.json();
    const bootId = statusData.runtimeMode.modeBootId;
    assert.ok(isValidModeBootId(bootId));
    assert.equal(statusData.runtimeMode.modeEpoch, 0);
    assert.deepEqual(statusData.runtimeMode, buildDefaultRuntimeMode("cloud", { modeBootId: bootId, modeEpoch: 0 }));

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
    assert.deepEqual(hdrState.runtimeMode, buildDefaultRuntimeMode("cloud", { modeBootId: bootId, modeEpoch: 0 }));

    const hdrPrefsRes = await fetch(`${srv.base}/viewer/preferences`, {
      headers: { "x-clouddive-ticket": ticket },
    });
    assert.equal(hdrPrefsRes.status, 200);
    const hdrPrefs = await hdrPrefsRes.json();
    assert.deepEqual(hdrPrefs.runtimeMode, buildDefaultRuntimeMode("cloud", { modeBootId: bootId, modeEpoch: 0 }));

    // 3. Connect SSE with X-CloudDive-Ticket header and verify initial runtime_mode event
    sse = openSseCollector(`${srv.base}/viewer/events`, { "x-clouddive-ticket": ticket });
    await sse.ready;
    const initEv = await sse.waitFor((e) => e.event === "runtime_mode" && e.data?.hostMode === "cloud");
    assert.equal(initEv.data.chatPersistPolicy, "default");
    assert.equal(initEv.data.modeBootId, bootId);
    assert.equal(initEv.data.modeEpoch, 0);

    // 4. Hot-switch to hybrid via Bearer POST /runtime/mode -> SSE broadcasts immediately without restart
    const swRes = await fetch(`${srv.base}/runtime/mode`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        hostMode: "hybrid",
        embeddedChat: "hidden",
        compactBar: true,
        hostCapabilities: { modelInject: true, nativeNotify: true },
        expectedBootId: bootId,
        expectedModeEpoch: 0,
      }),
    });
    assert.equal(swRes.status, 200);
    const swData = await swRes.json();
    assert.equal(swData.ok, true);
    assert.equal(swData.clearedHostManaged, false);
    assert.equal(swData.runtimeMode.hostMode, "hybrid");
    assert.equal(swData.runtimeMode.embeddedChat, "hidden");
    assert.equal(swData.runtimeMode.compactBar, true);
    assert.equal(swData.runtimeMode.chatPersistPolicy, "memory-only");
    assert.equal(swData.runtimeMode.modeBootId, bootId);
    assert.equal(swData.runtimeMode.modeEpoch, 1);
    assert.deepEqual(swData.runtimeMode.hostCapabilities, { modelInject: true, nativeNotify: true });

    const hybEv = await sse.waitFor((e) => e.event === "runtime_mode" && e.data?.hostMode === "hybrid");
    assert.equal(hybEv.data.embeddedChat, "hidden");
    assert.equal(hybEv.data.compactBar, true);
    assert.equal(hybEv.data.chatPersistPolicy, "memory-only");
    assert.equal(hybEv.data.modeBootId, bootId);
    assert.equal(hybEv.data.modeEpoch, 1);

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
    // MUST NOT be tagged managedByHost, and Bearer clearHostManaged MUST NOT wipe it (while still advancing modeEpoch!).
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
    assert.equal(noWipeJson.modeBootId, bootId);
    assert.equal(noWipeJson.modeEpoch, 2);
    assert.equal(noWipeJson.persistence.mode, "memory");
    assert.equal(noWipeJson.persistence.persisted, false);
    assert.equal(noWipeJson.config.hasMemoryOverride, true);
    assert.equal(noWipeJson.config.provider, "qwen");
    assert.equal(noWipeJson.config.apiKeyMask, "****5555");

    // 6b. Host hot-inject model config via X-CloudDive-Ticket header with managedByHost: true + version fence -> succeeds & never leaks key
    // Missing expectedBootId/expectedModeEpoch MUST fail with 409 MODE_EPOCH_CONFLICT!
    const missingVerRes = await fetch(`${srv.base}/viewer/chat/config`, {
      method: "POST",
      headers: { "x-clouddive-ticket": ticket, "content-type": "application/json" },
      body: JSON.stringify({
        provider: "deepseek",
        baseUrl: "https://api.deepseek.com/v1",
        model: "deepseek-chat",
        apiKey: "sk-missing-version-should-fail",
        persistMode: "memory",
        managedByHost: true,
      }),
    });
    assert.equal(missingVerRes.status, 409);
    assert.equal((await missingVerRes.json()).code, "MODE_EPOCH_CONFLICT");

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
        expectedBootId: bootId,
        expectedModeEpoch: 2,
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

    // 8. Hot-switch back to pure cloud via Bearer POST /runtime/mode -> ATOMICALLY clears host-managed key, advances modeEpoch, and restores cloud defaults!
    const preBackIdx = sse.events.length;
    const backRes = await fetch(`${srv.base}/runtime/mode`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({ hostMode: "cloud", expectedBootId: bootId, expectedModeEpoch: 2 }),
    });
    assert.equal(backRes.status, 200);
    const backJson = await backRes.json();
    assert.equal(backJson.ok, true);
    assert.equal(backJson.clearedHostManaged, true);
    assert.deepEqual(backJson.runtimeMode, buildDefaultRuntimeMode("cloud", { modeBootId: bootId, modeEpoch: 3 }));

    // Verify consistent SSE ordering on exit: chat_config -> runtime_mode -> preferences
    const backPrefEv = await sse.waitFor(
      (e) => e.event === "preferences" && e.data?.runtimeMode?.modeEpoch === 3,
    );
    const tailEvents = sse.events.slice(preBackIdx);
    const idxChat = tailEvents.findIndex((e) => e.event === "chat_config" && e.data?.managedByHost === false && e.data?.hasMemoryOverride === false);
    const idxMode = tailEvents.findIndex((e) => e.event === "runtime_mode" && e.data?.modeEpoch === 3);
    const idxPref = tailEvents.indexOf(backPrefEv);
    assert.ok(idxChat >= 0 && idxMode > idxChat && idxPref > idxMode, `Expected chat_config -> runtime_mode -> preferences order, got ${tailEvents.map((e) => e.event).join(",")}`);
    assert.equal(tailEvents[idxMode].data.embeddedChat, "visible");
    assert.equal(tailEvents[idxMode].data.compactBar, false);
    assert.equal(tailEvents[idxMode].data.chatPersistPolicy, "default");

    // 9. After atomic switch to cloud, host-managed key is ALREADY gone (hasMemoryOverride=false)
    const afterCloudCfg = await (await fetch(`${srv.base}/chat/config`, { headers: authHeaders })).json();
    assert.equal(afterCloudCfg.hasMemoryOverride, false);
    assert.equal(afterCloudCfg.managedByHost, false);

    // 10. Repeat Bearer POST /chat/config { clearHostManaged: true } cleanly returns cleared: false and advances modeEpoch -> 4
    const revokeRes = await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({ clearApiKey: true, clearHostManaged: true }),
    });
    assert.equal(revokeRes.status, 200);
    const revokeJson = await revokeRes.json();
    assert.equal(revokeJson.ok, true);
    assert.equal(revokeJson.cleared, false);
    assert.equal(revokeJson.modeBootId, bootId);
    assert.equal(revokeJson.modeEpoch, 4);
    assert.equal(revokeJson.persistence.mode, "memory");
    assert.equal(revokeJson.persistence.persisted, false);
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

test("v0.5.6 Group 1 (runtime): dual-route late injection, revoke->reinject->cloud, stale up conflict, container restart modeBootId change, and chatPersistPolicy=default atomic exit", async () => {
  const srv1 = await startRuntimeServer();
  let sse = null;
  try {
    const authHeaders = { authorization: `Bearer ${srv1.apiToken}` };
    const tkRes = await fetch(`${srv1.base}/viewer-ticket`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: "{}",
    });
    const { ticket } = await tkRes.json();
    const viewerHeaders = { "x-clouddive-ticket": ticket, "content-type": "application/json" };
    const bearerJsonHeaders = { ...authHeaders, "content-type": "application/json" };

    sse = openSseCollector(`${srv1.base}/viewer/events`, { "x-clouddive-ticket": ticket });
    await sse.ready;

    // 1. Switch cloud -> hybrid (epoch 0 -> 1)
    const m0 = (await (await fetch(`${srv1.base}/runtime/mode`, { headers: authHeaders })).json()).runtimeMode;
    const boot1 = m0.modeBootId;
    assert.equal(m0.modeEpoch, 0);

    const toHyb = await (await fetch(`${srv1.base}/runtime/mode`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({ hostMode: "hybrid", embeddedChat: "hidden", compactBar: true, expectedBootId: boot1, expectedModeEpoch: 0 }),
    })).json();
    assert.equal(toHyb.ok, true);
    assert.equal(toHyb.runtimeMode.modeEpoch, 1);

    // 2. Host injects key at epoch=1, then revokes (epoch 1 -> 2), then dual-route late injections at stale epoch=1 MUST both 409 with 0 writes
    const inj1 = await fetch(`${srv1.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "qwen",
        baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        model: "qwen-plus",
        apiKey: "sk-host-v1-1111",
        persistMode: "memory",
        managedByHost: true,
        expectedBootId: boot1,
        expectedModeEpoch: 1,
      }),
    });
    assert.equal(inj1.status, 200);
    assert.equal((await inj1.json()).config.managedByHost, true);

    const rev1 = await (await fetch(`${srv1.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({ clearHostManaged: true, expectedModeEpoch: 999 }), // clearHostManaged MUST NOT be blocked by stale expectedModeEpoch!
    })).json();
    assert.equal(rev1.ok, true);
    assert.equal(rev1.cleared, true);
    assert.equal(rev1.modeBootId, boot1);
    assert.equal(rev1.modeEpoch, 2);

    // Dual-route late injections (Bearer + Viewer) using stale epoch=1 -> BOTH 409 MODE_EPOCH_CONFLICT, 0 writes
    const [lateBearer, lateViewer] = await Promise.all([
      fetch(`${srv1.base}/chat/config`, {
        method: "POST",
        headers: bearerJsonHeaders,
        body: JSON.stringify({
          provider: "qwen",
          model: "qwen-plus",
          apiKey: "sk-stale-bearer-9999",
          persistMode: "memory",
          managedByHost: true,
          expectedBootId: boot1,
          expectedModeEpoch: 1,
        }),
      }),
      fetch(`${srv1.base}/viewer/chat/config`, {
        method: "POST",
        headers: viewerHeaders,
        body: JSON.stringify({
          provider: "qwen",
          model: "qwen-plus",
          apiKey: "sk-stale-viewer-9999",
          persistMode: "memory",
          managedByHost: true,
          expectedBootId: boot1,
          expectedModeEpoch: 1,
        }),
      }),
    ]);
    assert.equal(lateBearer.status, 409);
    assert.equal((await lateBearer.json()).code, "MODE_EPOCH_CONFLICT");
    assert.equal(lateViewer.status, 409);
    assert.equal((await lateViewer.json()).code, "MODE_EPOCH_CONFLICT");
    const afterLate = await (await fetch(`${srv1.base}/chat/config`, { headers: authHeaders })).json();
    assert.equal(afterLate.hasMemoryOverride, false);
    assert.equal(afterLate.managedByHost, false);

    // 3. New injection at epoch=2, then relax ONLY chatPersistPolicy -> 'default' (leaving hostMode='hybrid') -> ATOMICALLY clears host key, advances epoch -> 3, broadcasts chat_config -> runtime_mode -> preferences
    const inj2 = await fetch(`${srv1.base}/viewer/chat/config`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({
        provider: "deepseek",
        baseUrl: "https://api.deepseek.com/v1",
        model: "deepseek-chat",
        apiKey: "sk-host-v2-2222",
        persistMode: "memory",
        managedByHost: true,
        expectedBootId: boot1,
        expectedModeEpoch: 2,
      }),
    });
    assert.equal(inj2.status, 200);

    const preRelaxIdx = sse.events.length;
    const relaxRes = await fetch(`${srv1.base}/runtime/mode`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({ chatPersistPolicy: "default", expectedBootId: boot1, expectedModeEpoch: 2 }),
    });
    assert.equal(relaxRes.status, 200);
    const relaxJson = await relaxRes.json();
    assert.equal(relaxJson.ok, true);
    assert.equal(relaxJson.clearedHostManaged, true);
    assert.equal(relaxJson.runtimeMode.hostMode, "hybrid");
    assert.equal(relaxJson.runtimeMode.chatPersistPolicy, "default");
    assert.equal(relaxJson.runtimeMode.modeEpoch, 3);

    await sse.waitFor((e) => e.event === "preferences" && e.data?.runtimeMode?.modeEpoch === 3);
    const relaxTail = sse.events.slice(preRelaxIdx);
    const rIdxChat = relaxTail.findIndex((e) => e.event === "chat_config" && e.data?.hasMemoryOverride === false);
    const rIdxMode = relaxTail.findIndex((e) => e.event === "runtime_mode" && e.data?.modeEpoch === 3);
    const rIdxPref = relaxTail.findIndex((e) => e.event === "preferences" && e.data?.runtimeMode?.modeEpoch === 3);
    assert.ok(rIdxChat >= 0 && rIdxMode > rIdxChat && rIdxPref > rIdxMode);

    // Host injection under hybrid + default MUST be rejected 409 MODE_EPOCH_CONFLICT
    const injUnderDefault = await fetch(`${srv1.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "deepseek",
        model: "deepseek-chat",
        apiKey: "sk-must-not-write",
        persistMode: "memory",
        managedByHost: true,
        expectedBootId: boot1,
        expectedModeEpoch: 3,
      }),
    });
    assert.equal(injUnderDefault.status, 409);
    assert.equal((await injUnderDefault.json()).code, "MODE_EPOCH_CONFLICT");

    // 4. Re-enter hybrid+memory-only (epoch 4), inject key, switch to cloud (epoch 5), then stale `up` tries to re-switch to hybrid with old epoch 3 -> 409 zero-change!
    const reHyb = await (await fetch(`${srv1.base}/runtime/mode`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({ hostMode: "hybrid", chatPersistPolicy: "memory-only", expectedBootId: boot1, expectedModeEpoch: 3 }),
    })).json();
    assert.equal(reHyb.runtimeMode.modeEpoch, 4);

    assert.equal(
      (await fetch(`${srv1.base}/chat/config`, {
        method: "POST",
        headers: bearerJsonHeaders,
        body: JSON.stringify({
          provider: "qwen",
          model: "qwen-plus",
          apiKey: "sk-host-v3-3333",
          persistMode: "memory",
          managedByHost: true,
          expectedBootId: boot1,
          expectedModeEpoch: 4,
        }),
      })).status,
      200,
    );

    const toCloud = await (await fetch(`${srv1.base}/runtime/mode`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({ hostMode: "cloud", expectedBootId: boot1, expectedModeEpoch: 4 }),
    })).json();
    assert.equal(toCloud.ok, true);
    assert.equal(toCloud.clearedHostManaged, true);
    assert.equal(toCloud.runtimeMode.modeEpoch, 5);

    const staleUp = await fetch(`${srv1.base}/runtime/mode`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({ hostMode: "hybrid", expectedBootId: boot1, expectedModeEpoch: 3 }),
    });
    assert.equal(staleUp.status, 409);
    const staleUpJson = await staleUp.json();
    assert.equal(staleUpJson.code, "MODE_EPOCH_CONFLICT");
    assert.equal(staleUpJson.runtimeMode.hostMode, "cloud");
    assert.equal(staleUpJson.runtimeMode.modeEpoch, 5);

    // Verify all GET endpoints agree on modeBootId & modeEpoch=5
    const [gStatus, gMode, gVState, gVPrefs, gChat, gVChat] = await Promise.all([
      fetch(`${srv1.base}/status`, { headers: authHeaders }).then((r) => r.json()),
      fetch(`${srv1.base}/runtime/mode`, { headers: authHeaders }).then((r) => r.json()),
      fetch(`${srv1.base}/viewer/state`, { headers: { "x-clouddive-ticket": ticket } }).then((r) => r.json()),
      fetch(`${srv1.base}/viewer/preferences`, { headers: { "x-clouddive-ticket": ticket } }).then((r) => r.json()),
      fetch(`${srv1.base}/chat/config`, { headers: authHeaders }).then((r) => r.json()),
      fetch(`${srv1.base}/viewer/chat/config`, { headers: { "x-clouddive-ticket": ticket } }).then((r) => r.json()),
    ]);
    for (const snap of [gStatus.runtimeMode, gMode.runtimeMode, gVState.runtimeMode, gVPrefs.runtimeMode, gChat.runtimeMode, gVChat.runtimeMode]) {
      assert.equal(snap.modeBootId, boot1);
      assert.equal(snap.modeEpoch, 5);
      assert.equal(snap.hostMode, "cloud");
    }
    assert.equal(gChat.hasMemoryOverride, false);
    assert.equal(gChat.managedByHost, false);
  } finally {
    sse?.close();
    await srv1.stop();
  }

  // 5. Simulated container restart: new server starts in hybrid with same modeEpoch=0 but DIFFERENT modeBootId -> old bootId MUST 409!
  const srv2 = await startRuntimeServer({ CLOUDDIVE_HOST_MODE: "hybrid" });
  try {
    const authHeaders = { authorization: `Bearer ${srv2.apiToken}` };
    const m2 = (await (await fetch(`${srv2.base}/runtime/mode`, { headers: authHeaders })).json()).runtimeMode;
    assert.equal(m2.modeEpoch, 0);
    assert.equal(m2.hostMode, "hybrid");
    assert.equal(m2.chatPersistPolicy, "memory-only");

    const staleBootInject = await fetch(`${srv2.base}/chat/config`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        provider: "qwen",
        model: "qwen-plus",
        apiKey: "sk-wrong-boot-id-key",
        persistMode: "memory",
        managedByHost: true,
        expectedBootId: "00000000-0000-4000-8000-000000000000",
        expectedModeEpoch: 0,
      }),
    });
    assert.equal(staleBootInject.status, 409);
    assert.equal((await staleBootInject.json()).code, "MODE_EPOCH_CONFLICT");
    assert.equal((await (await fetch(`${srv2.base}/chat/config`, { headers: authHeaders })).json()).hasMemoryOverride, false);
  } finally {
    await srv2.stop();
  }
});

test("v0.5.6 Group 2 (runtime): CLI unmarked Bearer call stays managedByHost=false, Viewer user-key survives host keyless push & cloud exit, repeat clear=false still bumps epoch", async () => {
  const srv = await startRuntimeServer({ CLOUDDIVE_HOST_MODE: "hybrid" });
  try {
    const authHeaders = { authorization: `Bearer ${srv.apiToken}` };
    const bearerJsonHeaders = { ...authHeaders, "content-type": "application/json" };
    const { ticket } = await (await fetch(`${srv.base}/viewer-ticket`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: "{}",
    })).json();
    const viewerHeaders = { "x-clouddive-ticket": ticket, "content-type": "application/json" };

    const m0 = (await (await fetch(`${srv.base}/runtime/mode`, { headers: authHeaders })).json()).runtimeMode;
    const bootId = m0.modeBootId;
    assert.equal(m0.modeEpoch, 0);

    // 1. CLI unmarked Bearer call (matches cli/clouddive:6455: no managedByHost, no expected*) -> succeeds, managedByHost=false!
    const cliRes = await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "qwen",
        baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        model: "qwen-plus",
        apiKey: "sk-cli-user-key-7777",
        persistMode: "memory",
      }),
    });
    assert.equal(cliRes.status, 200);
    const cliJson = await cliRes.json();
    assert.equal(cliJson.ok, true);
    assert.equal(cliJson.config.managedByHost, false);
    assert.equal(cliJson.config.apiKeyMask, "****7777");

    // 2. Host sends explicit keyless push (same provider/baseUrl + valid bootId/epoch) -> preserves user-owned managedByHost=false!
    const hostKeyless = await fetch(`${srv.base}/viewer/chat/config`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({
        provider: "qwen",
        baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        model: "qwen-max",
        persistMode: "memory",
        managedByHost: true,
        expectedBootId: bootId,
        expectedModeEpoch: 0,
      }),
    });
    assert.equal(hostKeyless.status, 200);
    const hostKeylessJson = await hostKeyless.json();
    assert.equal(hostKeylessJson.config.managedByHost, false);
    assert.equal(hostKeylessJson.config.model, "qwen-max");
    assert.equal(hostKeylessJson.config.apiKeyMask, "****7777");

    // 3. Repeat clearHostManaged=true returns cleared=false, preserves user key, AND advances modeEpoch (0 -> 1 -> 2)!
    const clr1 = await (await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({ clearHostManaged: true }),
    })).json();
    assert.equal(clr1.ok, true);
    assert.equal(clr1.cleared, false);
    assert.equal(clr1.modeEpoch, 1);
    assert.equal(clr1.config.apiKeyMask, "****7777");

    const clr2 = await (await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({ clearHostManaged: true }),
    })).json();
    assert.equal(clr2.ok, true);
    assert.equal(clr2.cleared, false);
    assert.equal(clr2.modeEpoch, 2);
    assert.equal(clr2.config.apiKeyMask, "****7777");

    // 4. Switching hybrid -> cloud atomically preserves user-owned key (clearedHostManaged=false) and advances epoch -> 3!
    const toCloud = await (await fetch(`${srv.base}/runtime/mode`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({ hostMode: "cloud", expectedBootId: bootId, expectedModeEpoch: 2 }),
    })).json();
    assert.equal(toCloud.ok, true);
    assert.equal(toCloud.clearedHostManaged, false);
    assert.equal(toCloud.runtimeMode.modeEpoch, 3);
    const finalCfg = await (await fetch(`${srv.base}/chat/config`, { headers: authHeaders })).json();
    assert.equal(finalCfg.hasMemoryOverride, true);
    assert.equal(finalCfg.managedByHost, false);
    assert.equal(finalCfg.apiKeyMask, "****7777");
  } finally {
    await srv.stop();
  }
});

test("v0.5.7 P0-1 (runtime): shared DELETE on /chat/config & /viewer/chat/config bumps modeEpoch + flushes cache + ordered SSE, and nested expected* payloads return 400 with 0 writes", async () => {
  const srv = await startRuntimeServer({ CLOUDDIVE_HOST_MODE: "hybrid" });
  let sse = null;
  try {
    const authHeaders = { authorization: `Bearer ${srv.apiToken}` };
    const bearerJsonHeaders = { ...authHeaders, "content-type": "application/json" };
    const { ticket } = await (await fetch(`${srv.base}/viewer-ticket`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: "{}",
    })).json();
    const viewerHeaders = { "x-clouddive-ticket": ticket, "content-type": "application/json" };

    sse = openSseCollector(`${srv.base}/viewer/events`, { "x-clouddive-ticket": ticket });
    await sse.ready;

    const m0 = (await (await fetch(`${srv.base}/runtime/mode`, { headers: authHeaders })).json()).runtimeMode;
    const bootId = m0.modeBootId;
    assert.equal(m0.modeEpoch, 0);

    // 1. Host injects key at epoch=0, then Bearer DELETE /chat/config clears it, bumps epoch 0 -> 1, and emits ordered SSE
    const inj1 = await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "qwen",
        baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        model: "qwen-plus",
        apiKey: "sk-host-del-1111",
        persistMode: "memory",
        managedByHost: true,
        expectedBootId: bootId,
        expectedModeEpoch: 0,
      }),
    });
    assert.equal(inj1.status, 200);

    const preDel1 = sse.events.length;
    const del1Res = await fetch(`${srv.base}/chat/config`, {
      method: "DELETE",
      headers: authHeaders,
    });
    assert.equal(del1Res.status, 200);
    const del1 = await del1Res.json();
    assert.equal(del1.ok, true);
    assert.equal(del1.cleared, true);
    assert.equal(del1.modeBootId, bootId);
    assert.equal(del1.modeEpoch, 1);
    assert.equal(del1.runtimeMode?.modeEpoch, 1);
    assert.equal(del1.config?.hasMemoryOverride, false);

    await sse.waitFor((e) => e.event === "preferences" && e.data?.runtimeMode?.modeEpoch === 1);
    const tail1 = sse.events.slice(preDel1);
    const iChat1 = tail1.findIndex((e) => e.event === "chat_config" && e.data?.hasMemoryOverride === false);
    const iMode1 = tail1.findIndex((e) => e.event === "runtime_mode" && e.data?.modeEpoch === 1);
    const iPref1 = tail1.findIndex((e) => e.event === "preferences" && e.data?.runtimeMode?.modeEpoch === 1);
    assert.ok(iChat1 >= 0 && iMode1 > iChat1 && iPref1 > iMode1, "DELETE /chat/config must emit chat_config -> runtime_mode -> preferences");

    // Stale host injection at epoch=0 MUST now 409 MODE_EPOCH_CONFLICT!
    const staleAfterDel1 = await fetch(`${srv.base}/viewer/chat/config`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({
        provider: "qwen",
        model: "qwen-plus",
        apiKey: "sk-stale-after-del1",
        persistMode: "memory",
        managedByHost: true,
        expectedBootId: bootId,
        expectedModeEpoch: 0,
      }),
    });
    assert.equal(staleAfterDel1.status, 409);
    assert.equal((await staleAfterDel1.json()).code, "MODE_EPOCH_CONFLICT");

    // 2. User sets own key (managedByHost=false) -> Viewer DELETE /viewer/chat/config clears ANY override (including user-owned), bumps epoch 1 -> 2, emits ordered SSE
    const userSet = await fetch(`${srv.base}/viewer/chat/config`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({
        provider: "qwen",
        baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        model: "qwen-plus",
        apiKey: "sk-user-del-2222",
        persistMode: "memory",
      }),
    });
    assert.equal(userSet.status, 200);
    assert.equal((await userSet.json()).config.managedByHost, false);

    const preDel2 = sse.events.length;
    const del2Res = await fetch(`${srv.base}/viewer/chat/config`, {
      method: "DELETE",
      headers: { "x-clouddive-ticket": ticket },
    });
    assert.equal(del2Res.status, 200);
    const del2 = await del2Res.json();
    assert.equal(del2.ok, true);
    assert.equal(del2.cleared, true);
    assert.equal(del2.modeBootId, bootId);
    assert.equal(del2.modeEpoch, 2);
    assert.equal(del2.runtimeMode?.modeEpoch, 2);
    assert.equal(del2.config?.hasMemoryOverride, false);

    await sse.waitFor((e) => e.event === "preferences" && e.data?.runtimeMode?.modeEpoch === 2);
    const tail2 = sse.events.slice(preDel2);
    const iChat2 = tail2.findIndex((e) => e.event === "chat_config" && e.data?.hasMemoryOverride === false);
    const iMode2 = tail2.findIndex((e) => e.event === "runtime_mode" && e.data?.modeEpoch === 2);
    const iPref2 = tail2.findIndex((e) => e.event === "preferences" && e.data?.runtimeMode?.modeEpoch === 2);
    assert.ok(iChat2 >= 0 && iMode2 > iChat2 && iPref2 > iMode2, "DELETE /viewer/chat/config must emit chat_config -> runtime_mode -> preferences");

    // Stale host injection at epoch=1 MUST now 409 MODE_EPOCH_CONFLICT!
    const staleAfterDel2 = await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "qwen",
        model: "qwen-plus",
        apiKey: "sk-stale-after-del2",
        persistMode: "memory",
        managedByHost: true,
        expectedBootId: bootId,
        expectedModeEpoch: 1,
      }),
    });
    assert.equal(staleAfterDel2.status, 409);
    assert.equal((await staleAfterDel2.json()).code, "MODE_EPOCH_CONFLICT");

    // 3. Nested expected* / managedByHost payloads on BOTH routes MUST return 400 (NEVER bypass version fencing as user write!)
    const bypassBodies = [
      {
        provider: "qwen",
        model: "qwen-plus",
        apiKey: "sk-bypass-nested-rm",
        persistMode: "memory",
        runtimeMode: { expectedBootId: "wrong-boot", expectedModeEpoch: 0 },
      },
      {
        provider: "qwen",
        model: "qwen-plus",
        apiKey: "sk-bypass-nested-expected",
        persistMode: "memory",
        expected: { expectedBootId: bootId, expectedModeEpoch: 0 },
      },
      {
        provider: "qwen",
        model: "qwen-plus",
        apiKey: "sk-bypass-expected-alias",
        persistMode: "memory",
        expected: { bootId, modeEpoch: 0 },
      },
      {
        provider: "qwen",
        model: "qwen-plus",
        apiKey: "sk-bypass-deep-nested",
        persistMode: "memory",
        meta: { expectedHostMode: "hybrid" },
      },
      {
        provider: "qwen",
        model: "qwen-plus",
        apiKey: "sk-bypass-managed-false-with-expected",
        persistMode: "memory",
        managedByHost: false,
        expectedBootId: bootId,
        expectedModeEpoch: 0,
      },
    ];

    for (const [ep, hdrs] of [["/chat/config", bearerJsonHeaders], ["/viewer/chat/config", viewerHeaders]]) {
      for (const payload of bypassBodies) {
        const resp = await fetch(`${srv.base}${ep}`, {
          method: "POST",
          headers: hdrs,
          body: JSON.stringify(payload),
        });
        assert.equal(resp.status, 400, `Expected 400 for nested/conflicting precondition on ${ep}: ${JSON.stringify(payload)}`);
        const bodyJson = await resp.json();
        assert.equal(bodyJson.ok, false);
        assert.ok(
          bodyJson.code === "INVALID_NESTED_PRECONDITION" || bodyJson.code === "INVALID_ARGUMENT",
          `Unexpected error code: ${bodyJson.code}`,
        );
      }
    }

    // POST /runtime/mode MUST also reject nested expected wrapper with 400
    const badModeRes = await fetch(`${srv.base}/runtime/mode`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({ hostMode: "cloud", expected: { expectedBootId: "bad", expectedModeEpoch: 99 } }),
    });
    assert.equal(badModeRes.status, 400);
    assert.equal((await badModeRes.json()).code, "INVALID_NESTED_PRECONDITION");

    // Verify 0 keys were written by any of the bypass payloads and mode remained hybrid at epoch=2
    const checkCfg = await (await fetch(`${srv.base}/chat/config`, { headers: authHeaders })).json();
    assert.equal(checkCfg.hasMemoryOverride, false);
    assert.equal(checkCfg.managedByHost, false);
    assert.equal(checkCfg.runtimeMode.hostMode, "hybrid");
    assert.equal(checkCfg.runtimeMode.modeEpoch, 2);
  } finally {
    sse?.close();
    await srv.stop();
  }
});

test("v0.5.8 P1-4 (runtime): depth-exceeded (>8) payloads on /chat/config & /viewer/chat/config AND runtimeMode.expected* wrappers on /runtime/mode return 400 INVALID_NESTED_PRECONDITION with 0 writes", async () => {
  const srv = await startRuntimeServer({ CLOUDDIVE_HOST_MODE: "hybrid" });
  try {
    const authHeaders = { authorization: `Bearer ${srv.apiToken}` };
    const bearerJsonHeaders = { ...authHeaders, "content-type": "application/json" };
    const { ticket } = await (await fetch(`${srv.base}/viewer-ticket`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: "{}",
    })).json();
    const viewerHeaders = { "x-clouddive-ticket": ticket, "content-type": "application/json" };

    const m0 = (await (await fetch(`${srv.base}/runtime/mode`, { headers: authHeaders })).json()).runtimeMode;
    const bootId = m0.modeBootId;
    assert.equal(m0.modeEpoch, 0);

    // Build depth-10 nested object hiding expectedBootId/expectedModeEpoch past the depth-8 limit
    const wrapDeep = (inner, levels = 10) => {
      let cur = inner;
      for (let i = 0; i < levels; i += 1) {
        cur = { [`lvl${i}`]: cur };
      }
      return cur;
    };

    const deepPayloads = [
      {
        provider: "qwen",
        model: "qwen-plus",
        apiKey: "sk-deep-bypass-fenced",
        persistMode: "memory",
        extra: wrapDeep({ expectedBootId: "wrong-boot", expectedModeEpoch: 0 }, 10),
      },
      {
        provider: "qwen",
        model: "qwen-plus",
        apiKey: "sk-deep-bypass-plain",
        persistMode: "memory",
        extra: wrapDeep({ harmless: true }, 10),
      },
      {
        provider: "qwen",
        model: "qwen-plus",
        apiKey: "sk-empty-expected-wrapper",
        persistMode: "memory",
        expected: {},
      },
    ];

    for (const [ep, hdrs] of [["/chat/config", bearerJsonHeaders], ["/viewer/chat/config", viewerHeaders]]) {
      for (const payload of deepPayloads) {
        const resp = await fetch(`${srv.base}${ep}`, {
          method: "POST",
          headers: hdrs,
          body: JSON.stringify(payload),
        });
        assert.equal(resp.status, 400, `Depth > 8 or expected wrapper MUST 400 on ${ep}`);
        const data = await resp.json();
        assert.equal(data.ok, false);
        assert.equal(data.code, "INVALID_NESTED_PRECONDITION");
      }
    }

    // runtimeMode.expected* wrappers & deep nesting on applyRuntimeModePatch + POST /runtime/mode MUST 400 INVALID_NESTED_PRECONDITION
    const badModeBodies = [
      { runtimeMode: { hostMode: "cloud", expected: { expectedBootId: bootId, expectedModeEpoch: 0 } } },
      { runtimeMode: { hostMode: "cloud", expected: { bootId, modeEpoch: 0 } } },
      { runtimeMode: { hostMode: "cloud", expected: {} } },
      { runtimeMode: { hostMode: "cloud", expectedBootId: bootId, expectedModeEpoch: 0 } },
      { runtimeMode: { hostMode: "cloud", expectedModeEpoch: 0 } },
      { runtimeMode: { hostMode: "cloud", expectedHostMode: "hybrid" } },
      { hostMode: "cloud", extra: wrapDeep({ note: "too-deep" }, 10) },
    ];

    for (const body of badModeBodies) {
      const unitRes = applyRuntimeModePatch(m0, body);
      assert.equal(unitRes.ok, false, `applyRuntimeModePatch MUST reject ${JSON.stringify(body)}`);
      assert.equal(unitRes.statusCode, 400);
      assert.equal(unitRes.code, "INVALID_NESTED_PRECONDITION");

      const httpRes = await fetch(`${srv.base}/runtime/mode`, {
        method: "POST",
        headers: bearerJsonHeaders,
        body: JSON.stringify(body),
      });
      assert.equal(httpRes.status, 400, `POST /runtime/mode MUST 400 for ${JSON.stringify(body)}`);
      const httpJson = await httpRes.json();
      assert.equal(httpJson.ok, false);
      assert.equal(httpJson.code, "INVALID_NESTED_PRECONDITION");
    }

    // Confirm 0 keys written and runtimeMode stayed hybrid@0
    const afterCfg = await (await fetch(`${srv.base}/chat/config`, { headers: authHeaders })).json();
    assert.equal(afterCfg.hasMemoryOverride, false);
    assert.equal(afterCfg.runtimeMode.hostMode, "hybrid");
    assert.equal(afterCfg.runtimeMode.modeEpoch, 0);
  } finally {
    await srv.stop();
  }
});

test("v0.5.9 P0-4 (runtime): scopedHostKeyFence readonly capability, hostKeySource/hostKeyGen/hostInjectSeq preservation vs user-owned isolation, and Branch A/B/C clearHostManaged fencing", async () => {
  const srv = await startRuntimeServer({
    CLOUDDIVE_HOST_MODE: "hybrid",
    CNB_TOKEN: "cnb-test-tok-for-builtin-ai",
    CNB_API_ENDPOINT: "https://api.cnb.cool",
    CNB_REPO_SLUG: "acme/v059-test",
    CNB_BUILD_ID: "42",
  });
  try {
    const authHeaders = { authorization: `Bearer ${srv.apiToken}` };
    const bearerJsonHeaders = { ...authHeaders, "content-type": "application/json" };
    const { ticket } = await (await fetch(`${srv.base}/viewer-ticket`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: "{}",
    })).json();
    const viewerHeaders = { "x-clouddive-ticket": ticket, "content-type": "application/json" };

    // 1. scopedHostKeyFence === true on /status, GET /runtime/mode, GET /chat/config, and client cannot forge/override it
    const st = await (await fetch(`${srv.base}/status`, { headers: authHeaders })).json();
    assert.equal(st.runtimeMode.scopedHostKeyFence, true);
    const rm0 = (await (await fetch(`${srv.base}/runtime/mode`, { headers: authHeaders })).json()).runtimeMode;
    assert.equal(rm0.scopedHostKeyFence, true);
    const bootId = rm0.modeBootId;
    let epoch = rm0.modeEpoch;
    assert.equal(epoch, 0);

    for (const forgeBody of [
      { hostMode: "hybrid", scopedHostKeyFence: false },
      { runtimeMode: { hostMode: "hybrid", scopedHostKeyFence: false } },
      { hostCapabilities: { modelInject: true, scopedHostKeyFence: false } },
    ]) {
      const r = await fetch(`${srv.base}/runtime/mode`, {
        method: "POST",
        headers: bearerJsonHeaders,
        body: JSON.stringify(forgeBody),
      });
      assert.equal(r.status, 400, `Forging scopedHostKeyFence MUST 400: ${JSON.stringify(forgeBody)}`);
      assert.equal((await r.json()).code, "MODE_VERSION_READONLY");
    }

    // 2. Invalid fence arguments on clearHostManaged & injection MUST return 400 INVALID_ARGUMENT
    for (const badClear of [
      { clearHostManaged: true, maxHostKeyGen: 0 }, // missing hostKeySource
      { clearHostManaged: true, hostKeySource: "scope:default" }, // missing maxHostKeyGen
      { clearHostManaged: true, hostKeySource: "scope:default", maxHostKeyGen: -1 },
      { clearHostManaged: true, hostKeySource: "scope:default", maxHostKeyGen: "0" },
      { clearHostManaged: true, maxHostInjectSeq: -1 },
      { clearHostManaged: true, maxHostInjectSeq: "1" },
    ]) {
      const r = await fetch(`${srv.base}/chat/config`, {
        method: "POST",
        headers: bearerJsonHeaders,
        body: JSON.stringify(badClear),
      });
      assert.equal(r.status, 400, `Invalid clearHostManaged fence MUST 400: ${JSON.stringify(badClear)}`);
      assert.equal((await r.json()).code, "INVALID_ARGUMENT");
    }
    const badCombo = await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "deepseek",
        model: "deepseek-chat",
        apiKey: "sk-bad-combo",
        managedByHost: false,
        hostKeySource: "scope:default",
        hostKeyGen: 1,
      }),
    });
    assert.equal(badCombo.status, 400);
    assert.equal((await badCombo.json()).code, "INVALID_ARGUMENT");

    // 3. Legacy untagged host override cleared by maxHostKeyGen=0 BEFORE any source watermark is recorded in this boot
    const legacyUntagged = await (await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "deepseek",
        model: "deepseek-chat",
        apiKey: "sk-legacy-untagged-host",
        persistMode: "memory",
        managedByHost: true,
        expectedBootId: bootId,
        expectedModeEpoch: epoch,
      }),
    })).json();
    assert.equal(legacyUntagged.ok, true);
    assert.equal(legacyUntagged.config.hostKeySource, undefined);
    assert.equal(legacyUntagged.config.hostKeyGen, undefined);

    const clearLegacyZero = await (await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        clearApiKey: true,
        clearHostManaged: true,
        hostKeySource: "scope:legacy-clean",
        maxHostKeyGen: 0,
        maxSourceInjectSeq: 0,
      }),
    })).json();
    assert.equal(clearLegacyZero.ok, true);
    assert.equal(clearLegacyZero.cleared, true);
    assert.equal(clearLegacyZero.watermarkRecorded, true);
    assert.equal(clearLegacyZero.modeEpoch, epoch + 1);
    epoch = clearLegacyZero.modeEpoch;

    // 4. Branch A cross-scope protection: inject scope:isolated@1, then late default@9 revoke MUST be ignored (source-mismatch, 0 epoch bump)
    //    AND records monotonic watermark default@9 so subsequent untagged & default@1 injections in the same boot are rejected with 409!
    const injIso = await (await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "deepseek",
        model: "deepseek-chat",
        apiKey: "sk-isolated-gen1-secret",
        persistMode: "memory",
        managedByHost: true,
        hostKeySource: "scope:isolated",
        hostKeyGen: 1,
        hostInjectSeq: 1,
        expectedBootId: bootId,
        expectedModeEpoch: epoch,
      }),
    })).json();
    assert.equal(injIso.ok, true);
    assert.equal(injIso.config.managedByHost, true);
    assert.equal(injIso.config.hostKeySource, "scope:isolated");
    assert.equal(injIso.config.hostKeyGen, 1);
    assert.equal(injIso.config.hostInjectSeq, 1);

    const lateDefaultRevoke = await (await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        clearApiKey: true,
        clearHostManaged: true,
        hostKeySource: "scope:default",
        maxHostKeyGen: 9,
        maxSourceInjectSeq: 1,
      }),
    })).json();
    assert.equal(lateDefaultRevoke.ok, true);
    assert.equal(lateDefaultRevoke.cleared, false);
    assert.equal(lateDefaultRevoke.staleRevokeIgnored, true);
    assert.equal(lateDefaultRevoke.watermarkRecorded, true);
    assert.equal(lateDefaultRevoke.reason, "source-mismatch");
    assert.equal(lateDefaultRevoke.modeEpoch, epoch, "staleRevokeIgnored MUST NOT bump modeEpoch");
    assert.equal(lateDefaultRevoke.config.hasMemoryOverride, true);
    assert.equal(lateDefaultRevoke.config.managedByHost, true);
    assert.equal(lateDefaultRevoke.config.hostKeySource, "scope:isolated");

    // Same boot AFTER default@9 watermark: untagged keyed injection AND default@1 keyed injection MUST 409 STALE_HOST_INJECT_REJECTED!
    const untaggedAfterWm = await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "deepseek",
        model: "deepseek-chat",
        apiKey: "sk-untagged-bypass-attempt",
        persistMode: "memory",
        managedByHost: true,
        expectedBootId: bootId,
        expectedModeEpoch: epoch,
      }),
    });
    assert.equal(untaggedAfterWm.status, 409);
    const untaggedAfterWmJson = await untaggedAfterWm.json();
    assert.equal(untaggedAfterWmJson.code, "STALE_HOST_INJECT_REJECTED");
    assert.equal(untaggedAfterWmJson.reason, "missing-host-key-source");

    const staleDefaultAfterWm = await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "deepseek",
        model: "deepseek-chat",
        apiKey: "sk-default-gen1-stale",
        persistMode: "memory",
        managedByHost: true,
        hostKeySource: "scope:default",
        hostKeyGen: 1,
        hostInjectSeq: 2,
        expectedBootId: bootId,
        expectedModeEpoch: epoch,
      }),
    });
    assert.equal(staleDefaultAfterWm.status, 409);
    const staleDefaultAfterWmJson = await staleDefaultAfterWm.json();
    assert.equal(staleDefaultAfterWmJson.code, "STALE_HOST_INJECT_REJECTED");
    assert.equal(staleDefaultAfterWmJson.reason, "revoked-source-key-gen-watermark");

    // 5. Reusing existing host-managed key / changing only model & visionModel preserves hostKeySource, hostKeyGen, hostInjectSeq
    const modelOnlyViewer = await (await fetch(`${srv.base}/viewer/chat/config`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({
        provider: "deepseek",
        model: "deepseek-reasoner",
        visionModel: "deepseek-chat",
        persistMode: "memory",
      }),
    })).json();
    assert.equal(modelOnlyViewer.ok, true);
    assert.equal(modelOnlyViewer.config.managedByHost, true);
    assert.equal(modelOnlyViewer.config.model, "deepseek-reasoner");
    assert.equal(modelOnlyViewer.config.hostKeySource, "scope:isolated");
    assert.equal(modelOnlyViewer.config.hostKeyGen, 1);
    assert.equal(modelOnlyViewer.config.hostInjectSeq, 1);

    // Same-source newer-key-gen protection: maxHostKeyGen=0 MUST NOT clear hostKeyGen=1
    const staleGenRevoke = await (await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        clearApiKey: true,
        clearHostManaged: true,
        hostKeySource: "scope:isolated",
        maxHostKeyGen: 0,
        maxSourceInjectSeq: 0,
      }),
    })).json();
    assert.equal(staleGenRevoke.staleRevokeIgnored, true);
    assert.equal(staleGenRevoke.watermarkRecorded, true);
    assert.equal(staleGenRevoke.reason, "newer-key-gen");
    assert.equal(staleGenRevoke.modeEpoch, epoch);

    // Matching scope:isolated maxHostKeyGen=1 DOES clear and bumps epoch
    const okGenRevoke = await (await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        clearApiKey: true,
        clearHostManaged: true,
        hostKeySource: "scope:isolated",
        maxHostKeyGen: 1,
        maxSourceInjectSeq: 1,
      }),
    })).json();
    assert.equal(okGenRevoke.ok, true);
    assert.equal(okGenRevoke.cleared, true);
    assert.equal(okGenRevoke.watermarkRecorded, true);
    assert.notEqual(okGenRevoke.staleRevokeIgnored, true);
    assert.equal(okGenRevoke.modeEpoch, epoch + 1);
    epoch = okGenRevoke.modeEpoch;

    // 6. Branch B (maxHostInjectSeq): late disable revoke (maxHostInjectSeq=1) MUST NOT clear re-injected key (hostInjectSeq=2)
    //    Use scope:default gen=10 (> default@9 watermark) so monotonic watermark is never lowered!
    const injK1Seq2 = await (await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "deepseek",
        model: "deepseek-chat",
        apiKey: "sk-same-key-k1",
        persistMode: "memory",
        managedByHost: true,
        hostKeySource: "scope:default",
        hostKeyGen: 10,
        hostInjectSeq: 2,
        expectedBootId: bootId,
        expectedModeEpoch: epoch,
      }),
    })).json();
    assert.equal(injK1Seq2.ok, true);
    assert.equal(injK1Seq2.config.hostInjectSeq, 2);

    const lateDisableRevoke = await (await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        clearApiKey: true,
        clearHostManaged: true,
        maxHostInjectSeq: 1,
      }),
    })).json();
    assert.equal(lateDisableRevoke.ok, true);
    assert.equal(lateDisableRevoke.cleared, false);
    assert.equal(lateDisableRevoke.staleRevokeIgnored, true);
    assert.equal(lateDisableRevoke.watermarkRecorded, true);
    assert.equal(lateDisableRevoke.reason, "newer-inject-seq");
    assert.equal(lateDisableRevoke.modeEpoch, epoch);
    assert.equal(lateDisableRevoke.config.hasMemoryOverride, true);
    assert.equal(lateDisableRevoke.config.managedByHost, true);

    // Branch C (unconditional clearHostManaged: true without fences) clears unconditionally and bumps epoch
    const uncondRevoke = await (await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({ clearApiKey: true, clearHostManaged: true }),
    })).json();
    assert.equal(uncondRevoke.ok, true);
    assert.equal(uncondRevoke.cleared, true);
    assert.equal(uncondRevoke.modeEpoch, epoch + 1);
    epoch = uncondRevoke.modeEpoch;

    // 7. User-owned key (managedByHost: false) NEVER inherits hostKeySource / hostKeyGen / hostInjectSeq
    const userOwn = await (await fetch(`${srv.base}/viewer/chat/config`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({
        provider: "deepseek",
        model: "deepseek-chat",
        apiKey: "sk-user-owned-key",
        persistMode: "memory",
      }),
    })).json();
    assert.equal(userOwn.ok, true);
    assert.equal(userOwn.config.managedByHost, false);
    assert.equal(userOwn.config.hostKeySource, undefined);
    assert.equal(userOwn.config.hostKeyGen, undefined);
    assert.equal(userOwn.config.hostInjectSeq, undefined);

    // Host pushes keyless update on top of user-owned key (fresh gen/seq above watermarks) -> stays managedByHost: false and NEVER inherits host fence fields!
    const hostOnUser = await (await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "deepseek",
        model: "deepseek-reasoner",
        persistMode: "memory",
        managedByHost: true,
        hostKeySource: "scope:default",
        hostKeyGen: 11,
        hostInjectSeq: 9,
        expectedBootId: bootId,
        expectedModeEpoch: epoch,
      }),
    })).json();
    assert.equal(hostOnUser.ok, true);
    assert.equal(hostOnUser.config.managedByHost, false);
    assert.equal(hostOnUser.config.hostKeySource, undefined);
    assert.equal(hostOnUser.config.hostKeyGen, undefined);
    assert.equal(hostOnUser.config.hostInjectSeq, undefined);
  } finally {
    await srv.stop();
  }

  // Independent boot for CNB keyless override (v0.5.9 legacy missing maxSourceInjectSeq vs explicit maxSourceInjectSeq=2)
  const srvCnb = await startRuntimeServer({
    CLOUDDIVE_HOST_MODE: "hybrid",
    CNB_TOKEN: "cnb-test-tok-for-builtin-ai",
    CNB_API_ENDPOINT: "https://api.cnb.cool",
    CNB_REPO_SLUG: "acme/v059-cnb-boot",
    CNB_BUILD_ID: "43",
  });
  try {
    const authHeaders = { authorization: `Bearer ${srvCnb.apiToken}` };
    const bearerJsonHeaders = { ...authHeaders, "content-type": "application/json" };
    const rm0 = (await (await fetch(`${srvCnb.base}/runtime/mode`, { headers: authHeaders })).json()).runtimeMode;
    const bootId = rm0.modeBootId;
    let epoch = rm0.modeEpoch;

    const cnbZeroGen = await (await fetch(`${srvCnb.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "cnb",
        persistMode: "memory",
        managedByHost: true,
        hostKeySource: "scope:default",
        hostKeyGen: 0,
        hostInjectSeq: 2,
        expectedBootId: bootId,
        expectedModeEpoch: epoch,
      }),
    })).json();
    assert.equal(cnbZeroGen.ok, true);
    assert.equal(cnbZeroGen.config.hostKeyGen, 0, "hostKeyGen=0 MUST be preserved and not omitted");
    assert.equal(cnbZeroGen.config.hostKeySource, "scope:default");
    assert.equal(cnbZeroGen.config.hostInjectSeq, 2);

    // Legacy v0.5.9 revoke missing maxSourceInjectSeq MUST NOT wipe CNB keyless override with seq=2!
    const clearCnbLegacyPartial = await (await fetch(`${srvCnb.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        clearApiKey: true,
        clearHostManaged: true,
        hostKeySource: "scope:default",
        maxHostKeyGen: 0,
      }),
    })).json();
    assert.equal(clearCnbLegacyPartial.ok, true);
    assert.equal(clearCnbLegacyPartial.cleared, false);
    assert.equal(clearCnbLegacyPartial.staleRevokeIgnored, true);
    assert.equal(clearCnbLegacyPartial.keyedWatermarkRecorded, true);
    assert.equal(clearCnbLegacyPartial.keylessWatermarkRecorded, false);
    assert.equal(clearCnbLegacyPartial.watermarkRecorded, false);
    assert.equal(clearCnbLegacyPartial.partialLegacyFence, true);
    assert.equal(clearCnbLegacyPartial.modeEpoch, epoch);

    // Explicit maxSourceInjectSeq=2 clears CNB keyless override and records full watermark!
    const clearCnbExplicit = await (await fetch(`${srvCnb.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        clearApiKey: true,
        clearHostManaged: true,
        hostKeySource: "scope:default",
        maxHostKeyGen: 0,
        maxSourceInjectSeq: 2,
      }),
    })).json();
    assert.equal(clearCnbExplicit.ok, true);
    assert.equal(clearCnbExplicit.cleared, true);
    assert.equal(clearCnbExplicit.keyedWatermarkRecorded, true);
    assert.equal(clearCnbExplicit.keylessWatermarkRecorded, true);
    assert.equal(clearCnbExplicit.watermarkRecorded, true);
    assert.equal(clearCnbExplicit.modeEpoch, epoch + 1);
  } finally {
    await srvCnb.stop();
  }
});

test("v0.5.10 (runtime): monotonicRevokeWatermarks readonly capability, reverse-race paused injection 409, CNB keyless watermarks + Viewer model-change preservation, early-return no-op watermarkRecorded, and clearHostManaged nested fence 400", async () => {
  // Boot 1: capability forgery, Branch A/B orthogonal & nested fence 400, paused injection vs cross-source stale revoke -> 409
  const srv1 = await startRuntimeServer({
    CLOUDDIVE_HOST_MODE: "hybrid",
    CNB_TOKEN: "cnb-test-tok-v0510-1",
    CNB_API_ENDPOINT: "https://api.cnb.cool",
    CNB_REPO_SLUG: "acme/v0510-boot1",
    CNB_BUILD_ID: "5101",
  });
  try {
    const authHeaders = { authorization: `Bearer ${srv1.apiToken}` };
    const bearerJsonHeaders = { ...authHeaders, "content-type": "application/json" };
    const st = await (await fetch(`${srv1.base}/status`, { headers: authHeaders })).json();
    assert.equal(st.runtimeMode.scopedHostKeyFence, true);
    assert.equal(st.runtimeMode.monotonicRevokeWatermarks, true);
    const rm0 = (await (await fetch(`${srv1.base}/runtime/mode`, { headers: authHeaders })).json()).runtimeMode;
    assert.equal(rm0.monotonicRevokeWatermarks, true);
    const bootId = rm0.modeBootId;
    let epoch = rm0.modeEpoch;

    // 1. Client cannot forge monotonicRevokeWatermarks anywhere
    for (const forgeBody of [
      { hostMode: "hybrid", monotonicRevokeWatermarks: false },
      { runtimeMode: { hostMode: "hybrid", monotonicRevokeWatermarks: false } },
      { hostCapabilities: { modelInject: true, monotonicRevokeWatermarks: false } },
    ]) {
      const r = await fetch(`${srv1.base}/runtime/mode`, {
        method: "POST",
        headers: bearerJsonHeaders,
        body: JSON.stringify(forgeBody),
      });
      assert.equal(r.status, 400, `Forging monotonicRevokeWatermarks MUST 400: ${JSON.stringify(forgeBody)}`);
      assert.equal((await r.json()).code, "MODE_VERSION_READONLY");
    }

    // 2. Branch A/B orthogonal validation & maxSourceInjectSeq validation
    for (const badBody of [
      { clearHostManaged: true, hostKeySource: "scope:default", maxHostKeyGen: 1, maxHostInjectSeq: 1 },
      { clearHostManaged: true, hostKeySource: "scope:default", maxHostKeyGen: 1, maxSourceInjectSeq: 1, maxHostInjectSeq: 2 },
      { clearHostManaged: true, maxSourceInjectSeq: 1 },
      { clearHostManaged: true, hostKeySource: "scope:default", maxHostKeyGen: 1, maxSourceInjectSeq: -1 },
      { clearHostManaged: true, hostKeySource: "scope:default", maxHostKeyGen: 1, maxSourceInjectSeq: "1" },
      { provider: "deepseek", model: "deepseek-chat", maxSourceInjectSeq: 1, managedByHost: true, expectedBootId: bootId, expectedModeEpoch: epoch },
    ]) {
      const r = await fetch(`${srv1.base}/chat/config`, {
        method: "POST",
        headers: bearerJsonHeaders,
        body: JSON.stringify(badBody),
      });
      assert.equal(r.status, 400, `Invalid orthogonal/maxSourceInjectSeq body MUST 400: ${JSON.stringify(badBody)}`);
      assert.equal((await r.json()).code, "INVALID_ARGUMENT");
    }

    // 3. P1-2: top-level clearHostManaged: true paired with nested fence fields (including maxSourceInjectSeq) MUST 400 BEFORE clearHostManaged branch!
    const seedIso = await (await fetch(`${srv1.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "deepseek",
        model: "deepseek-chat",
        apiKey: "sk-iso-must-survive-nested",
        persistMode: "memory",
        managedByHost: true,
        hostKeySource: "scope:iso-a",
        hostKeyGen: 1,
        hostInjectSeq: 1,
        expectedBootId: bootId,
        expectedModeEpoch: epoch,
      }),
    })).json();
    assert.equal(seedIso.ok, true);

    for (const nestedClear of [
      { clearHostManaged: true, runtimeMode: { hostKeySource: "scope:iso-a", maxHostKeyGen: 1 } },
      { clearHostManaged: true, chatConfig: { maxSourceInjectSeq: 1 } },
      { clearHostManaged: true, chatConfig: { maxHostInjectSeq: 1 } },
      { clearHostManaged: true, extra: { maxHostKeyGen: 5, maxSourceInjectSeq: 5 } },
    ]) {
      const r = await fetch(`${srv1.base}/chat/config`, {
        method: "POST",
        headers: bearerJsonHeaders,
        body: JSON.stringify(nestedClear),
      });
      assert.equal(r.status, 400, `Top-level clearHostManaged + nested fence MUST 400: ${JSON.stringify(nestedClear)}`);
      assert.equal((await r.json()).code, "INVALID_NESTED_PRECONDITION");
    }
    const afterNestedCfg = await (await fetch(`${srv1.base}/chat/config`, { headers: authHeaders })).json();
    assert.equal(afterNestedCfg.hasMemoryOverride, true, "Rejected nested clear MUST NOT clear existing override");
    assert.equal(afterNestedCfg.hostKeySource, "scope:iso-a");
    assert.equal(afterNestedCfg.runtimeMode.modeEpoch, epoch);

    // 4. Reverse-race: paused old injection (scope:default@1) -> cross-source stale revoke (default@3, seq=3) does NOT bump E & records watermark ->
    //    resumed old injection MUST 409 STALE_HOST_INJECT_REJECTED while scope:iso-a@1 stays intact!
    const staleCrossRevoke = await (await fetch(`${srv1.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        clearApiKey: true,
        clearHostManaged: true,
        hostKeySource: "scope:default",
        maxHostKeyGen: 3,
        maxSourceInjectSeq: 3,
      }),
    })).json();
    assert.equal(staleCrossRevoke.ok, true);
    assert.equal(staleCrossRevoke.cleared, false);
    assert.equal(staleCrossRevoke.staleRevokeIgnored, true);
    assert.equal(staleCrossRevoke.reason, "source-mismatch");
    assert.equal(staleCrossRevoke.watermarkRecorded, true);
    assert.equal(staleCrossRevoke.modeEpoch, epoch, "Cross-source stale revoke MUST NOT bump modeEpoch");

    // Resumed delayed old injection for scope:default@1 -> 409 STALE_HOST_INJECT_REJECTED!
    const resumedOldInj = await fetch(`${srv1.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "deepseek",
        model: "deepseek-chat",
        apiKey: "sk-old-default-gen1",
        persistMode: "memory",
        managedByHost: true,
        hostKeySource: "scope:default",
        hostKeyGen: 1,
        hostInjectSeq: 2,
        expectedBootId: bootId,
        expectedModeEpoch: epoch,
      }),
    });
    assert.equal(resumedOldInj.status, 409);
    const resumedOldJson = await resumedOldInj.json();
    assert.equal(resumedOldJson.code, "STALE_HOST_INJECT_REJECTED");
    assert.equal(resumedOldJson.reason, "revoked-source-key-gen-watermark");

    // Explicit keyed injection missing hostKeySource MUST 409 (cannot bypass source watermark!)
    const missingSrcInj = await fetch(`${srv1.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "deepseek",
        model: "deepseek-chat",
        apiKey: "sk-no-source-bypass",
        persistMode: "memory",
        managedByHost: true,
        hostInjectSeq: 99,
        expectedBootId: bootId,
        expectedModeEpoch: epoch,
      }),
    });
    assert.equal(missingSrcInj.status, 409);
    const missingSrcJson = await missingSrcInj.json();
    assert.equal(missingSrcJson.code, "STALE_HOST_INJECT_REJECTED");
    assert.equal(missingSrcJson.reason, "missing-host-key-source");

    // Original scope:iso-a@1 override MUST remain completely intact & modeEpoch unchanged!
    const stillIso = await (await fetch(`${srv1.base}/chat/config`, { headers: authHeaders })).json();
    assert.equal(stillIso.hasMemoryOverride, true);
    assert.equal(stillIso.hostKeySource, "scope:iso-a");
    assert.equal(stillIso.hostKeyGen, 1);
    assert.equal(stillIso.runtimeMode.modeEpoch, epoch);
  } finally {
    await srv1.stop();
  }

  // Boot 2: No-host-override early-return valid no-op records watermarks, keyless CNB watermark interception,
  //         new keyless seq=2 succeeds, late old clear doesn't wipe seq=2, P1-3 Viewer CNB model-change preserves metadata!
  const srv2 = await startRuntimeServer({
    CLOUDDIVE_HOST_MODE: "hybrid",
    CNB_TOKEN: "cnb-test-tok-v0510-2",
    CNB_API_ENDPOINT: "https://api.cnb.cool",
    CNB_REPO_SLUG: "acme/v0510-boot2",
    CNB_BUILD_ID: "5102",
  });
  try {
    const authHeaders = { authorization: `Bearer ${srv2.apiToken}` };
    const bearerJsonHeaders = { ...authHeaders, "content-type": "application/json" };
    const { ticket } = await (await fetch(`${srv2.base}/viewer-ticket`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: "{}",
    })).json();
    const viewerHeaders = { "x-clouddive-ticket": ticket, "content-type": "application/json" };

    const rm0 = (await (await fetch(`${srv2.base}/runtime/mode`, { headers: authHeaders })).json()).runtimeMode;
    const bootId = rm0.modeBootId;
    let epoch = rm0.modeEpoch;

    // 1. No host override present -> early return STILL records watermarks, returns watermarkRecorded: true valid no-op, bumps epoch!
    const noopRevoke = await (await fetch(`${srv2.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        clearApiKey: true,
        clearHostManaged: true,
        hostKeySource: "scope:default",
        maxHostKeyGen: 0,
        maxSourceInjectSeq: 1,
      }),
    })).json();
    assert.equal(noopRevoke.ok, true);
    assert.equal(noopRevoke.cleared, false);
    assert.equal(noopRevoke.staleRevokeIgnored, false);
    assert.equal(noopRevoke.watermarkRecorded, true);
    assert.equal(noopRevoke.keyedWatermarkRecorded, true);
    assert.equal(noopRevoke.keylessWatermarkRecorded, true);
    assert.equal(noopRevoke.modeEpoch, epoch + 1);
    epoch = noopRevoke.modeEpoch;

    // 2. Stale keyless CNB (seq=1 <= watermark 1) -> 409 STALE_HOST_INJECT_REJECTED!
    const oldCnb = await fetch(`${srv2.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "cnb",
        persistMode: "memory",
        managedByHost: true,
        hostKeySource: "scope:default",
        hostKeyGen: 0,
        hostInjectSeq: 1,
        expectedBootId: bootId,
        expectedModeEpoch: epoch,
      }),
    });
    assert.equal(oldCnb.status, 409);
    const oldCnbJson = await oldCnb.json();
    assert.equal(oldCnbJson.code, "STALE_HOST_INJECT_REJECTED");
    assert.equal(oldCnbJson.reason, "revoked-source-inject-seq-watermark");

    // Keyless CNB missing hostKeySource -> 409 missing-host-key-source!
    const untaggedCnb = await fetch(`${srv2.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "cnb",
        persistMode: "memory",
        managedByHost: true,
        hostKeyGen: 0,
        hostInjectSeq: 2,
        expectedBootId: bootId,
        expectedModeEpoch: epoch,
      }),
    });
    assert.equal(untaggedCnb.status, 409);
    assert.equal((await untaggedCnb.json()).reason, "missing-host-key-source");

    // 3. New keyless CNB (seq=2 > watermark 1) -> succeeds!
    const newCnb = await (await fetch(`${srv2.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "cnb",
        model: "hunyuan-a13b",
        persistMode: "memory",
        managedByHost: true,
        hostKeySource: "scope:default",
        hostKeyGen: 0,
        hostInjectSeq: 2,
        expectedBootId: bootId,
        expectedModeEpoch: epoch,
      }),
    })).json();
    assert.equal(newCnb.ok, true);
    assert.equal(newCnb.config.managedByHost, true);
    assert.equal(newCnb.config.hostKeySource, "scope:default");
    assert.equal(newCnb.config.hostKeyGen, 0);
    assert.equal(newCnb.config.hostInjectSeq, 2);

    // 4. P1-3: Ordinary Viewer changing ONLY model on CNB keyless host override preserves hostKeySource/hostKeyGen(0)/hostInjectSeq
    //    AND is NOT rejected by active host revocation watermarks!
    const viewerCnbModel = await (await fetch(`${srv2.base}/viewer/chat/config`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({
        provider: "cnb",
        model: "hunyuan-t1-latest",
        persistMode: "memory",
      }),
    })).json();
    assert.equal(viewerCnbModel.ok, true);
    assert.equal(viewerCnbModel.config.model, "hunyuan-t1-latest");
    assert.equal(viewerCnbModel.config.managedByHost, true, "P1-3: CNB model-only Viewer update MUST stay managedByHost: true");
    assert.equal(viewerCnbModel.config.hostKeySource, "scope:default", "P1-3: MUST preserve hostKeySource");
    assert.equal(viewerCnbModel.config.hostKeyGen, 0, "P1-3: MUST preserve hostKeyGen: 0");
    assert.equal(viewerCnbModel.config.hostInjectSeq, 2, "P1-3: MUST preserve hostInjectSeq: 2");

    // 5. Late old clear (maxSourceInjectSeq=1) MUST NOT wipe CNB seq=2!
    const lateOldCnbClear = await (await fetch(`${srv2.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        clearApiKey: true,
        clearHostManaged: true,
        hostKeySource: "scope:default",
        maxHostKeyGen: 0,
        maxSourceInjectSeq: 1,
      }),
    })).json();
    assert.equal(lateOldCnbClear.ok, true);
    assert.equal(lateOldCnbClear.cleared, false);
    assert.equal(lateOldCnbClear.staleRevokeIgnored, true);
    assert.equal(lateOldCnbClear.reason, "newer-inject-seq");
    assert.equal(lateOldCnbClear.watermarkRecorded, true);
    assert.equal(lateOldCnbClear.modeEpoch, epoch);

    // 6. Branch B global disable-seq watermark on no-override early return blocks stale seq and allows seq+1!
    const clearCnb2 = await (await fetch(`${srv2.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({ clearApiKey: true, clearHostManaged: true, maxHostInjectSeq: 4 }),
    })).json();
    assert.equal(clearCnb2.ok, true);
    assert.equal(clearCnb2.cleared, true);
    assert.equal(clearCnb2.injectSeqWatermarkRecorded, true);
    assert.equal(clearCnb2.watermarkRecorded, true);
    epoch = clearCnb2.modeEpoch;

    const staleGlobalSeq = await fetch(`${srv2.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "cnb",
        persistMode: "memory",
        managedByHost: true,
        hostKeySource: "scope:default",
        hostKeyGen: 0,
        hostInjectSeq: 4,
        expectedBootId: bootId,
        expectedModeEpoch: epoch,
      }),
    });
    assert.equal(staleGlobalSeq.status, 409);
    assert.equal((await staleGlobalSeq.json()).reason, "revoked-inject-seq-watermark");

    // User-owned key via Viewer NEVER blocked by host watermarks and NEVER inherits host metadata!
    const userOwnedAfterWm = await (await fetch(`${srv2.base}/viewer/chat/config`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({
        provider: "deepseek",
        model: "deepseek-chat",
        apiKey: "sk-user-immune-to-host-wm",
        persistMode: "memory",
      }),
    })).json();
    assert.equal(userOwnedAfterWm.ok, true);
    assert.equal(userOwnedAfterWm.config.managedByHost, false);
    assert.equal(userOwnedAfterWm.config.hostKeySource, undefined);
    assert.equal(userOwnedAfterWm.config.hostKeyGen, undefined);
    assert.equal(userOwnedAfterWm.config.hostInjectSeq, undefined);
  } finally {
    await srv2.stop();
  }
});

test("v0.5.11 (runtime): P0-6 omitted hostKeyGen normalized to 0 ONLY on keyless host overrides while reusing keyed K2 preserves gen=2 & rejects contradictory metadata + P2 pre-merge recursive hostCapabilities forgery guard", async () => {
  // 1. P2: Pre-merge recursive inspection of hostCapabilities forgery in runtime-mode.mjs
  const baseMode = buildDefaultRuntimeMode("hybrid", { modeBootId: "boot-p2-caps", modeEpoch: 1 });
  for (const forgedPayload of [
    { hostMode: "hybrid", hostCapabilities: {}, runtimeMode: { hostCapabilities: { scopedHostKeyFence: false } } },
    { hostMode: "hybrid", hostCapabilities: {}, runtimeMode: { hostCapabilities: { monotonicRevokeWatermarks: false } } },
    { hostMode: "hybrid", hostCapabilities: { modelInject: true }, runtimeMode: { hostCapabilities: { scopedHostKeyFence: true } } },
    { hostMode: "hybrid", hostCapabilities: { nested: { monotonicRevokeWatermarks: false } } },
    { hostMode: "hybrid", runtimeMode: { hostCapabilities: { modeEpoch: 99 } }, hostCapabilities: {} },
  ]) {
    const out = applyRuntimeModePatch(baseMode, forgedPayload);
    assert.equal(out.ok, false, `Forged payload MUST be rejected before merge: ${JSON.stringify(forgedPayload)}`);
    assert.equal(out.statusCode, 400);
    assert.equal(out.code, "MODE_VERSION_READONLY");
  }
  const badNestedCaps = applyRuntimeModePatch(baseMode, {
    hostMode: "hybrid",
    hostCapabilities: {},
    runtimeMode: { hostCapabilities: "invalid" },
  });
  assert.equal(badNestedCaps.ok, false);
  assert.equal(badNestedCaps.statusCode, 400);
  assert.equal(badNestedCaps.code, "INVALID_ARGUMENT");

  // 2. P0-6 Part A: Fresh boot, first CNB keyless host inject with seq=2 OMITTING hostKeyGen ->
  //    normalizes hostKeyGen=0; legacy fence (missing maxSourceInjectSeq) & explicit maxSourceInjectSeq=0
  //    BOTH return staleRevokeIgnored=true (NOT wiped); explicit maxSourceInjectSeq=2 clears it!
  const srvA = await startRuntimeServer({
    CLOUDDIVE_HOST_MODE: "hybrid",
    CNB_TOKEN: "cnb-test-tok-v0511-a",
    CNB_API_ENDPOINT: "https://api.cnb.cool",
    CNB_REPO_SLUG: "acme/v0511-boot-a",
    CNB_BUILD_ID: "5111",
  });
  try {
    const authHeaders = { authorization: `Bearer ${srvA.apiToken}` };
    const bearerJsonHeaders = { ...authHeaders, "content-type": "application/json" };
    const rm0 = (await (await fetch(`${srvA.base}/runtime/mode`, { headers: authHeaders })).json()).runtimeMode;
    const bootId = rm0.modeBootId;
    let epoch = rm0.modeEpoch;

    // Also verify HTTP /runtime/mode rejects outer empty hostCapabilities masking inner forgery with 400
    const httpForge = await fetch(`${srvA.base}/runtime/mode`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        hostMode: "hybrid",
        hostCapabilities: {},
        runtimeMode: { hostCapabilities: { scopedHostKeyFence: false } },
        expectedBootId: bootId,
        expectedModeEpoch: epoch,
      }),
    });
    assert.equal(httpForge.status, 400);
    assert.equal((await httpForge.json()).code, "MODE_VERSION_READONLY");

    const cnbOmitGen = await (await fetch(`${srvA.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "cnb",
        model: "hunyuan-a13b",
        persistMode: "memory",
        managedByHost: true,
        hostKeySource: "scope:default",
        hostInjectSeq: 2,
        expectedBootId: bootId,
        expectedModeEpoch: epoch,
      }),
    })).json();
    assert.equal(cnbOmitGen.ok, true);
    assert.equal(cnbOmitGen.config.managedByHost, true);
    assert.equal(cnbOmitGen.config.hostKeySource, "scope:default");
    assert.equal(cnbOmitGen.config.hostKeyGen, 0, "Keyless explicit host inject omitting hostKeyGen MUST persist hostKeyGen: 0");
    assert.equal(cnbOmitGen.config.hostInjectSeq, 2);

    // Legacy fence missing maxSourceInjectSeq -> staleRevokeIgnored: true, NOT wiped!
    const revLegacyMissing = await (await fetch(`${srvA.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        clearApiKey: true,
        clearHostManaged: true,
        hostKeySource: "scope:default",
        maxHostKeyGen: 0,
      }),
    })).json();
    assert.equal(revLegacyMissing.ok, true);
    assert.equal(revLegacyMissing.cleared, false);
    assert.equal(revLegacyMissing.staleRevokeIgnored, true);
    assert.equal(revLegacyMissing.reason, "missing-max-source-inject-seq");
    assert.equal(revLegacyMissing.modeEpoch, epoch);

    // Explicit maxSourceInjectSeq: 0 (< 2) -> staleRevokeIgnored: true, NOT wiped!
    const revSeqZero = await (await fetch(`${srvA.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        clearApiKey: true,
        clearHostManaged: true,
        hostKeySource: "scope:default",
        maxHostKeyGen: 0,
        maxSourceInjectSeq: 0,
      }),
    })).json();
    assert.equal(revSeqZero.ok, true);
    assert.equal(revSeqZero.cleared, false);
    assert.equal(revSeqZero.staleRevokeIgnored, true);
    assert.equal(revSeqZero.reason, "newer-inject-seq");
    assert.equal(revSeqZero.modeEpoch, epoch);

    // Explicit maxSourceInjectSeq: 2 -> clears CNB override cleanly!
    const revSeqTwo = await (await fetch(`${srvA.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        clearApiKey: true,
        clearHostManaged: true,
        hostKeySource: "scope:default",
        maxHostKeyGen: 0,
        maxSourceInjectSeq: 2,
      }),
    })).json();
    assert.equal(revSeqTwo.ok, true);
    assert.equal(revSeqTwo.cleared, true);
    assert.equal(revSeqTwo.staleRevokeIgnored, false);
    assert.equal(revSeqTwo.watermarkRecorded, true);
    assert.equal(revSeqTwo.modeEpoch, epoch + 1);
  } finally {
    await srvA.stop();
  }

  // 3. P0-6 Part B: Keyed K2 (gen=2) reused with model-only update (no apiKey, no hostKeyGen) ->
  //    MUST preserve hostKeyGen=2 (NEVER overwrite to 0!), reject contradictory source/gen with 400,
  //    ignore stale maxHostKeyGen=1 revoke, AND keep user-owned key isolation intact!
  const srvB = await startRuntimeServer({ CLOUDDIVE_HOST_MODE: "hybrid" });
  try {
    const authHeaders = { authorization: `Bearer ${srvB.apiToken}` };
    const bearerJsonHeaders = { ...authHeaders, "content-type": "application/json" };
    const { ticket } = await (await fetch(`${srvB.base}/viewer-ticket`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: "{}",
    })).json();
    const viewerHeaders = { "x-clouddive-ticket": ticket, "content-type": "application/json" };

    const rm0 = (await (await fetch(`${srvB.base}/runtime/mode`, { headers: authHeaders })).json()).runtimeMode;
    const bootId = rm0.modeBootId;
    let epoch = rm0.modeEpoch;

    // Seed host-managed keyed K2 (scope:default, gen=2, seq=3)
    const seedK2 = await (await fetch(`${srvB.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "deepseek",
        model: "deepseek-chat",
        apiKey: "sk-host-k2-secret-2222",
        persistMode: "memory",
        managedByHost: true,
        hostKeySource: "scope:default",
        hostKeyGen: 2,
        hostInjectSeq: 3,
        expectedBootId: bootId,
        expectedModeEpoch: epoch,
      }),
    })).json();
    assert.equal(seedK2.ok, true);
    assert.equal(seedK2.config.hostKeySource, "scope:default");
    assert.equal(seedK2.config.hostKeyGen, 2);
    assert.equal(seedK2.config.hostInjectSeq, 3);

    // Explicit host model-only update reusing K2 (no apiKey, no hostKeyGen, same source, seq=4) -> MUST keep hostKeyGen=2!
    const hostModelOnly = await (await fetch(`${srvB.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "deepseek",
        model: "deepseek-reasoner",
        persistMode: "memory",
        managedByHost: true,
        hostKeySource: "scope:default",
        hostInjectSeq: 4,
        expectedBootId: bootId,
        expectedModeEpoch: epoch,
      }),
    })).json();
    assert.equal(hostModelOnly.ok, true);
    assert.equal(hostModelOnly.config.model, "deepseek-reasoner");
    assert.equal(hostModelOnly.config.managedByHost, true);
    assert.equal(hostModelOnly.config.hostKeySource, "scope:default");
    assert.equal(hostModelOnly.config.hostKeyGen, 2, "Reusing keyed K2 without apiKey/hostKeyGen MUST preserve gen=2 and NEVER downgrade to 0");
    assert.equal(hostModelOnly.config.hostInjectSeq, 4);

    // Contradictory source or contradictory/zero hostKeyGen while reusing K2 without new apiKey -> MUST 400!
    for (const badReuse of [
      { provider: "deepseek", model: "deepseek-chat", persistMode: "memory", managedByHost: true, hostKeySource: "scope:other", hostInjectSeq: 5, expectedBootId: bootId, expectedModeEpoch: epoch },
      { provider: "deepseek", model: "deepseek-chat", persistMode: "memory", managedByHost: true, hostKeySource: "scope:default", hostKeyGen: 0, hostInjectSeq: 5, expectedBootId: bootId, expectedModeEpoch: epoch },
      { provider: "deepseek", model: "deepseek-chat", persistMode: "memory", managedByHost: true, hostKeySource: "scope:default", hostKeyGen: 1, hostInjectSeq: 5, expectedBootId: bootId, expectedModeEpoch: epoch },
    ]) {
      const rBad = await fetch(`${srvB.base}/chat/config`, {
        method: "POST",
        headers: bearerJsonHeaders,
        body: JSON.stringify(badReuse),
      });
      assert.equal(rBad.status, 400, `Contradictory reuse MUST 400: ${JSON.stringify(badReuse)}`);
      assert.equal((await rBad.json()).code, "INVALID_ARGUMENT");
    }

    // Stale revoke maxHostKeyGen=1 MUST return staleRevokeIgnored=true and leave K2 intact!
    const staleRevK2 = await (await fetch(`${srvB.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        clearApiKey: true,
        clearHostManaged: true,
        hostKeySource: "scope:default",
        maxHostKeyGen: 1,
        maxSourceInjectSeq: 99,
      }),
    })).json();
    assert.equal(staleRevK2.ok, true);
    assert.equal(staleRevK2.cleared, false);
    assert.equal(staleRevK2.staleRevokeIgnored, true);
    assert.equal(staleRevK2.reason, "newer-key-gen");
    assert.equal(staleRevK2.modeEpoch, epoch);

    const k2AfterStale = await (await fetch(`${srvB.base}/chat/config`, { headers: authHeaders })).json();
    assert.equal(k2AfterStale.hasMemoryOverride, true);
    assert.equal(k2AfterStale.managedByHost, true);
    assert.equal(k2AfterStale.hostKeyGen, 2);
    assert.equal(k2AfterStale.apiKeyMask, "****2222");

    // User-owned key isolation still preserved: host model-only update on top of user-owned key NEVER inherits hostKeyGen=0 or managedByHost=true!
    const userKey = await (await fetch(`${srvB.base}/viewer/chat/config`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({
        provider: "deepseek",
        model: "deepseek-chat",
        apiKey: "sk-user-own-iso-9999",
        persistMode: "memory",
      }),
    })).json();
    assert.equal(userKey.ok, true);
    assert.equal(userKey.config.managedByHost, false);
    assert.equal(userKey.config.hostKeyGen, undefined);

    const hostPushOnUser = await (await fetch(`${srvB.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "deepseek",
        model: "deepseek-reasoner",
        persistMode: "memory",
        managedByHost: true,
        hostKeySource: "scope:default",
        hostInjectSeq: 100,
        expectedBootId: bootId,
        expectedModeEpoch: epoch,
      }),
    })).json();
    assert.equal(hostPushOnUser.ok, true);
    assert.equal(hostPushOnUser.config.managedByHost, false);
    assert.equal(hostPushOnUser.config.hostKeySource, undefined);
    assert.equal(hostPushOnUser.config.hostKeyGen, undefined);
    assert.equal(hostPushOnUser.config.hostInjectSeq, undefined);
    assert.equal(hostPushOnUser.config.apiKeyMask, "****9999");
  } finally {
    await srvB.stop();
  }
});

test("v0.5.12 (runtime): P1-2 rejects positive hostKeyGen (> 0) on final keyless host-managed overrides (400 INVALID_HOST_KEY_METADATA), always persists hostKeyGen=0 on keyless overrides without inheriting positive gen, routes revocation via maxSourceInjectSeq, and preserves user-owned key reuse", async () => {
  const srv = await startRuntimeServer({
    CLOUDDIVE_HOST_MODE: "hybrid",
    CNB_TOKEN: "cnb-test-tok-v0512-p12",
    CNB_API_ENDPOINT: "https://api.cnb.cool",
    CNB_REPO_SLUG: "acme/v0512-p12",
    CNB_BUILD_ID: "5121",
  });
  try {
    const authHeaders = { authorization: `Bearer ${srv.apiToken}` };
    const bearerJsonHeaders = { ...authHeaders, "content-type": "application/json" };
    const { ticket } = await (await fetch(`${srv.base}/viewer-ticket`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: "{}",
    })).json();
    const viewerHeaders = { "x-clouddive-ticket": ticket, "content-type": "application/json" };

    const rm0 = (await (await fetch(`${srv.base}/runtime/mode`, { headers: authHeaders })).json()).runtimeMode;
    const bootId = rm0.modeBootId;
    let epoch = rm0.modeEpoch;

    // 1. Keyless CNB override passing positive hostKeyGen: 1 -> MUST reject 400 INVALID_HOST_KEY_METADATA
    const badCnbPosGen = await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "cnb",
        model: "hunyuan-a13b",
        persistMode: "memory",
        managedByHost: true,
        hostKeySource: "scope:default",
        hostKeyGen: 1,
        hostInjectSeq: 1,
        expectedBootId: bootId,
        expectedModeEpoch: epoch,
      }),
    });
    assert.equal(badCnbPosGen.status, 400, "Keyless CNB host override with hostKeyGen=1 MUST return 400");
    assert.equal((await badCnbPosGen.json()).code, "INVALID_HOST_KEY_METADATA");

    // 2. Keyless non-CNB override (no apiKey, no prior memory key) passing hostKeyGen: 1 -> MUST reject 400 INVALID_HOST_KEY_METADATA
    const badCustomPosGen = await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "custom",
        baseUrl: "https://llm.example.com/v1",
        model: "local-model",
        persistMode: "memory",
        managedByHost: true,
        hostKeySource: "scope:default",
        hostKeyGen: 1,
        hostInjectSeq: 1,
        expectedBootId: bootId,
        expectedModeEpoch: epoch,
      }),
    });
    assert.equal(badCustomPosGen.status, 400, "Keyless custom host override with hostKeyGen=1 MUST return 400");
    assert.equal((await badCustomPosGen.json()).code, "INVALID_HOST_KEY_METADATA");

    // 3. Seed keyed K3 (hostKeyGen=3), then clearApiKey=true with hostKeyGen=1 -> rejected 400;
    //    then clearApiKey=true omitting hostKeyGen -> persists hostKeyGen=0 (NEVER inherits 3!),
    //    and revocation MUST follow keyless maxSourceInjectSeq branch (NOT wiped by maxHostKeyGen=5, maxSourceInjectSeq=1)!
    const seedK3 = await (await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "deepseek",
        model: "deepseek-chat",
        apiKey: "sk-host-k3-3333",
        persistMode: "memory",
        managedByHost: true,
        hostKeySource: "scope:default",
        hostKeyGen: 3,
        hostInjectSeq: 2,
        expectedBootId: bootId,
        expectedModeEpoch: epoch,
      }),
    })).json();
    assert.equal(seedK3.ok, true);
    assert.equal(seedK3.config.hostKeyGen, 3);

    const badClearPosGen = await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "deepseek",
        model: "deepseek-chat",
        clearApiKey: true,
        persistMode: "memory",
        managedByHost: true,
        hostKeySource: "scope:default",
        hostKeyGen: 1,
        hostInjectSeq: 3,
        expectedBootId: bootId,
        expectedModeEpoch: epoch,
      }),
    });
    assert.equal(badClearPosGen.status, 400, "Keyless clearApiKey=true host override with hostKeyGen=1 MUST return 400");
    assert.equal((await badClearPosGen.json()).code, "INVALID_HOST_KEY_METADATA");

    // Switching from keyed K3 to keyless CNB (seq=4, omitting hostKeyGen) MUST persist hostKeyGen: 0 (never inherit 3)
    const switchKeyless = await (await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "cnb",
        model: "hunyuan-a13b",
        persistMode: "memory",
        managedByHost: true,
        hostKeySource: "scope:default",
        hostInjectSeq: 4,
        expectedBootId: bootId,
        expectedModeEpoch: epoch,
      }),
    })).json();
    assert.equal(switchKeyless.ok, true);
    assert.equal(switchKeyless.config.managedByHost, true);
    assert.equal(switchKeyless.config.hostKeyGen, 0, "Final keyless host override MUST persist hostKeyGen: 0");
    assert.equal(switchKeyless.config.hostInjectSeq, 4);

    // Revoke with huge maxHostKeyGen=99 but stale maxSourceInjectSeq=2 (< 4) -> MUST NOT wipe keyless override!
    const staleRev = await (await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        clearApiKey: true,
        clearHostManaged: true,
        hostKeySource: "scope:default",
        maxHostKeyGen: 99,
        maxSourceInjectSeq: 2,
      }),
    })).json();
    assert.equal(staleRev.ok, true);
    assert.equal(staleRev.cleared, false, "Stale maxSourceInjectSeq=2 MUST NOT wipe keyless override with hostInjectSeq=4 even when maxHostKeyGen=99");
    assert.equal(staleRev.staleRevokeIgnored, true);
    assert.equal(staleRev.reason, "newer-inject-seq");
    assert.equal(staleRev.modeEpoch, epoch);

    // Matching maxSourceInjectSeq=4 cleanly clears keyless override and bumps epoch
    const validRev = await (await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        clearApiKey: true,
        clearHostManaged: true,
        hostKeySource: "scope:default",
        maxHostKeyGen: 0,
        maxSourceInjectSeq: 4,
      }),
    })).json();
    assert.equal(validRev.ok, true);
    assert.equal(validRev.cleared, true);
    assert.equal(validRev.staleRevokeIgnored, false);
    assert.equal(validRev.modeEpoch, epoch + 1);
    epoch = validRev.modeEpoch;

    // 4. User-owned key reuse with host pushing positive hostKeyGen=120 MUST still succeed (nextManagedByHost===false, 0 host metadata)
    const userOwn = await (await fetch(`${srv.base}/viewer/chat/config`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({
        provider: "deepseek",
        model: "deepseek-chat",
        apiKey: "sk-user-p12-8888",
        persistMode: "memory",
      }),
    })).json();
    assert.equal(userOwn.ok, true);
    assert.equal(userOwn.config.managedByHost, false);

    const hostOnUser = await (await fetch(`${srv.base}/chat/config`, {
      method: "POST",
      headers: bearerJsonHeaders,
      body: JSON.stringify({
        provider: "deepseek",
        model: "deepseek-reasoner",
        persistMode: "memory",
        managedByHost: true,
        hostKeySource: "scope:default",
        hostKeyGen: 120,
        hostInjectSeq: 10,
        expectedBootId: bootId,
        expectedModeEpoch: epoch,
      }),
    })).json();
    assert.equal(hostOnUser.ok, true);
    assert.equal(hostOnUser.config.managedByHost, false);
    assert.equal(hostOnUser.config.hostKeySource, undefined);
    assert.equal(hostOnUser.config.hostKeyGen, undefined);
    assert.equal(hostOnUser.config.hostInjectSeq, undefined);
    assert.equal(hostOnUser.config.apiKeyMask, "****8888");
  } finally {
    await srv.stop();
  }
});
