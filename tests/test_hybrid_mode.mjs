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

  // Memory mode still succeeds
  const okMem = await mgr.updateConfig({
    provider: "qwen",
    model: "qwen-plus",
    apiKey: "sk-test-1234567890",
    persistMode: "memory",
  });
  assert.equal(okMem.ok, true);
  assert.equal(okMem.config.source, "memory");
  assert.equal(okMem.config.configured, true);

  // Switching policy back to default restores CNB persistence capability
  policy = "default";
  const pubDefault = mgr.getPublicConfig();
  assert.equal(pubDefault.persistenceCapabilities.canPersistCnb, true);
  assert.equal(pubDefault.persistenceCapabilities.persistPolicy, "default");
  assert.equal(pubDefault.persistenceCapabilities.managedByHost, false);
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

    // 6. Hot-inject model config via X-CloudDive-Ticket header in memory mode -> succeeds & never leaks key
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
    assert.equal(injJson.config.persistenceCapabilities.persistPolicy, "memory-only");
    assert.equal(injJson.config.persistenceCapabilities.canPersistCnb, false);
    assert.equal(injJson.config.persistenceCapabilities.managedByHost, true);

    // 7. Hot-switch back to pure cloud via POST /viewer/preferences -> restores visible / false / default
    const backRes = await fetch(`${srv.base}/viewer/preferences`, {
      method: "POST",
      headers: { "x-clouddive-ticket": ticket, "content-type": "application/json" },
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

  // 3. Required hooks & memory-only host badge
  assert.ok(html.includes("function applyRuntimeMode("));
  assert.ok(html.includes('es.addEventListener("runtime_mode"'));
  assert.ok(html.includes('es.addEventListener("chat_config"'));
  assert.ok(html.includes("cd-embedded-chat-hidden"));
  assert.ok(html.includes("cd-compact-bar"));
  assert.ok(html.includes('id="chatPersistHostBadge"'));
  assert.ok(html.includes("由宿主内存托管 · 不写入云端仓库"));

  // 4. Open-source neutrality: zero proprietary host product names in runtime-mode.mjs or viewer hybrid code
  for (const forbidden of [/\bcindy\b/i, /\borca\b/i, /\bworkbuddy\b/i]) {
    assert.equal(forbidden.test(modeJs), false, `runtime-mode.mjs must stay open-source neutral (matched ${forbidden})`);
    assert.equal(forbidden.test(html), false, `viewer.html must stay open-source neutral (matched ${forbidden})`);
  }
});
