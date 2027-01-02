#!/usr/bin/env node
// Unit test for server.mjs:
//   - Bearer 401 on /status, /exec, and /control/wait
//   - /exec secret stripping
//   - GET /control/wait instant wakeup (<300ms) on POST /viewer/control { control: "agent" }
//   - GET /control/wait timeout (matched: false) and after_revision filtering
//   - Read-only /status and /control/wait probes excluded from idle timer
//   - Container self-driven idle auto-shutdown triggering CNB stop API
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { connectUpstreamWebSocket } from "../runtime/live-providers.mjs";
import { decodeWsFrames, encodeWsFrame } from "../runtime/stream.mjs";

const SERVER_SCRIPT = fileURLToPath(new URL("../runtime/server.mjs", import.meta.url));
const stateDir = mkdtempSync(join(tmpdir(), "clouddive-server-test-"));
const runDir = mkdtempSync(join(tmpdir(), "clouddive-run-test-"));
const workDir = mkdtempSync(join(tmpdir(), "clouddive-work-test-"));

// Mock CNB API server to observe self-stop call
const stopCalls = [];
const mockCnb = createServer((req, res) => {
  stopCalls.push({ method: req.method, url: req.url, auth: req.headers.authorization || "" });
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
});
await new Promise((resolve) => mockCnb.listen(0, "127.0.0.1", resolve));
const mockPort = mockCnb.address().port;

// Lightweight mock upstream realtime WS server for testing :18866 WSS /viewer/live
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const liveMockUpstream = createServer();
liveMockUpstream.on("upgrade", (req, sock, head) => {
  const wsKey = req.headers["sec-websocket-key"];
  const accept = createHash("sha1").update(wsKey + WS_GUID).digest("base64");
  sock.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  const sendJson = (obj) => {
    if (!sock.destroyed) sock.write(encodeWsFrame(0x01, Buffer.from(JSON.stringify(obj), "utf8")));
  };
  let rx = head?.length ? Buffer.from(head) : Buffer.alloc(0);
  const pump = () => {
    const { frames, remaining } = decodeWsFrames(rx);
    rx = remaining;
    for (const f of frames) {
      if (f.opcode === 0x08) { sock.destroy(); return; }
      if (f.opcode !== 0x01) continue;
      const msg = JSON.parse(f.payload.toString("utf8"));
      if (msg.type === "session.update") {
        sendJson({ type: "session.updated" });
      } else if (msg.type === "response.create") {
        sendJson({
          type: "response.function_call_arguments.done",
          call_id: "gw-live-call-1",
          name: "overlay",
          arguments: JSON.stringify({ type: "callout", text: "from-gateway-live" }),
        });
      } else if (msg.type === "conversation.item.create" && msg.item?.type === "function_call_output") {
        sendJson({ type: "response.output_audio.delta", delta: "AQIDBA==" });
        sendJson({ type: "response.output_audio_transcript.delta", delta: "网关语音就绪" });
        sendJson({ type: "response.done" });
      }
    }
  };
  pump();
  sock.on("data", (c) => { rx = Buffer.concat([rx, c]); pump(); });
});
await new Promise((resolve) => liveMockUpstream.listen(0, "127.0.0.1", resolve));
const liveMockPort = liveMockUpstream.address().port;

// Pick a free port for CloudDive gateway
const probeServer = createServer();
await new Promise((resolve) => probeServer.listen(0, "127.0.0.1", resolve));
const gwPort = probeServer.address().port;
await new Promise((resolve) => probeServer.close(resolve));

// Pre-mark ready and saved-clean
writeFileSync(join(stateDir, "ready"), "");
writeFileSync(join(stateDir, "saved-clean"), JSON.stringify({ savedAt: "boot-clean", reason: "boot" }));

const apiToken = "test-api-token-0123456789abcdef";
const cnbToken = "test-cnb-token-secret-value";
const archiveKey = "test-archive-key-0123456789abcdef";

const child = spawn(process.execPath, [SERVER_SCRIPT], {
  env: {
    ...process.env,
    CLOUDDIVE_HOST: "127.0.0.1",
    CLOUDDIVE_PORT: String(gwPort),
    CLOUDDIVE_STATE_DIR: stateDir,
    CLOUDDIVE_RUN_DIR: runDir,
    CLOUDDIVE_CWD: workDir,
    CLOUDDIVE_API_TOKEN: apiToken,
    CLOUDDIVE_ARCHIVE_KEY: archiveKey,
    CLOUDDIVE_IDLE_TIMEOUT_MS: "2600",
    CLOUDDIVE_IDLE_CHECK_INTERVAL_MS: "1000",
    CNB_API_ENDPOINT: `http://127.0.0.1:${mockPort}`,
    CNB_REPO_SLUG: "demo-org/demo-private",
    CNB_BUILD_ID: "cnb-test-sn-123",
    CNB_TOKEN: cnbToken,
    GEMINI_API_KEY: "dummy-gemini-key-should-strip",
    DASHSCOPE_API_KEY: "sk-secret-dashscope-should-strip",
    ZHIPU_API_KEY: "sk-secret-zhipu-should-strip",
    OPENAI_API_KEY: "sk-secret-openai-should-strip",
    ANTHROPIC_API_KEY: "sk-secret-anthropic-should-strip",
    ARK_API_KEY: "sk-secret-ark-should-strip",
    DEEPSEEK_API_KEY: "sk-secret-deepseek-should-strip",
    CLOUDDIVE_LIVE_API_KEY: "sk-secret-custom-should-strip",
    CLOUDDIVE_LIVE_WS_URL: `ws://127.0.0.1:${liveMockPort}/v1/realtime`,
    CLOUDDIVE_LIVE_MODEL: "mock-gw-realtime",
  },
  stdio: ["ignore", "pipe", "pipe"],
});

let logs = "";
child.stdout.on("data", (d) => (logs += d.toString()));
child.stderr.on("data", (d) => (logs += d.toString()));

const authHeaders = { authorization: `Bearer ${apiToken}`, "content-type": "application/json" };

async function waitHealthy() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${gwPort}/health`);
      if (r.status === 200) return r.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Gateway never became healthy. Logs:\n${logs}`);
}

try {
  const health = await waitHealthy();
  assert.equal(health.ok, true);
  assert.equal(health.ready, true);
  assert.equal(health.idleTimeoutMs, 2600);

  // 1. Unauthenticated /status, /control, /runtime/control, /exec, /control/wait, and /viewer/live/providers must return 401
  assert.equal((await fetch(`http://127.0.0.1:${gwPort}/status`)).status, 401);
  assert.equal((await fetch(`http://127.0.0.1:${gwPort}/control`)).status, 401);
  assert.equal((await fetch(`http://127.0.0.1:${gwPort}/runtime/control`)).status, 401);
  assert.equal((await fetch(`http://127.0.0.1:${gwPort}/control/wait?until=agent&timeout=500`)).status, 401);
  assert.equal((await fetch(`http://127.0.0.1:${gwPort}/viewer/live/providers`)).status, 401);
  const debugUrl = `http://127.0.0.1:${gwPort}/live/debug`;
  for (const path of ["/favicon.svg", "/favicon.ico"]) {
    const icon = await fetch(`http://127.0.0.1:${gwPort}${path}`);
    assert.equal(icon.status, 200);
    assert.equal(icon.headers.get("content-type"), "image/svg+xml");
    assert.ok((await icon.text()).includes('aria-label="CloudDive"'));
  }
  assert.equal((await fetch(debugUrl)).status, 401);
  assert.equal((await fetch(debugUrl, { method: "POST", body: '{"action":"on"}' })).status, 401);
  assert.equal((await fetch(`http://127.0.0.1:${gwPort}/web-search`, { method: "POST", body: '{"query":"hi"}' })).status, 401);
  assert.equal(
    (await fetch(`http://127.0.0.1:${gwPort}/web-search`, { method: "POST", headers: authHeaders, body: "{}" })).status,
    400,
  );
  assert.equal((await fetch(debugUrl + "?action=clear", { headers: authHeaders })).status, 400);
  for (const action of ["on", "off"]) {
    const res = await fetch(debugUrl, { method: "POST", headers: authHeaders, body: JSON.stringify({ action }) });
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal((await res.json()).armed, action === "on");
  }
  // Unauthenticated WSS /viewer/live upgrade must return 401
  await new Promise((resolve, reject) => {
    const ws = connectUpstreamWebSocket(`ws://127.0.0.1:${gwPort}/viewer/live?provider=custom`);
    ws.once("open", () => reject(new Error("Unauthed /viewer/live must not open")));
    ws.once("error", (err) => {
      assert.ok(String(err.message).includes("401"), `Expected 401 on unauthed /viewer/live, got: ${err.message}`);
      resolve();
    });
  });
  const unauthExec = await fetch(`http://127.0.0.1:${gwPort}/exec`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ command: "echo hi" }),
  });
  assert.equal(unauthExec.status, 401);

  // 1b. Authenticated /viewer/live/providers returns provider metadata and NEVER leaks any key
  const provResp = await fetch(`http://127.0.0.1:${gwPort}/viewer/live/providers`, {
    headers: { authorization: `Bearer ${apiToken}` },
  });
  assert.equal(provResp.status, 200);
  const provText = await provResp.text();
  for (const s of [
    "dummy-gemini-key-should-strip",
    "sk-secret-dashscope-should-strip",
    "sk-secret-zhipu-should-strip",
    "sk-secret-openai-should-strip",
    "sk-secret-custom-should-strip",
    apiToken,
  ]) {
    assert.ok(!provText.includes(s), `Secret leaked in /viewer/live/providers: ${s}`);
  }
  const provJson = JSON.parse(provText);
  assert.equal(provJson.available, true);
  assert.equal(provJson.providers.length, 5);

  // 1c. Authenticated WSS /viewer/live runs full tool + audio + transcript pipeline inside :18866 gateway
  await new Promise((resolve, reject) => {
    const ws = connectUpstreamWebSocket(`ws://127.0.0.1:${gwPort}/viewer/live?provider=custom`, {
      headers: { Authorization: `Bearer ${apiToken}` },
    });
    const evs = [];
    ws.on("error", reject);
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString("utf8"));
      evs.push(m);
      if (m.type === "ready") {
        ws.send(JSON.stringify({ type: "text", text: "draw callout" }));
      } else if (m.type === "transcript" && m.text.includes("网关语音就绪")) {
        assert.ok(evs.some((x) => x.type === "tool_result" && x.name === "overlay" && x.ok === true));
        assert.ok(evs.some((x) => x.type === "audio" && x.data === "AQIDBA=="));
        ws.close(1000, "ok");
        resolve();
      }
    });
    setTimeout(() => reject(new Error(`Timed out waiting for /viewer/live E2E. Events: ${JSON.stringify(evs)}`)), 4000);
  });

  // 2. Authenticated /exec must strip CNB_TOKEN, CLOUDDIVE_*, and ALL 8 LLM provider API key categories
  const execRes = await fetch(`http://127.0.0.1:${gwPort}/exec`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      command:
        "printf 'CNB=%s|API=%s|KEY=%s|GEM=%s|QWEN=%s|GLM=%s|OAI=%s|ANT=%s|ARK=%s|DS=%s|CKEY=%s|CWS=%s' " +
        "\"$CNB_TOKEN\" \"$CLOUDDIVE_API_TOKEN\" \"$CLOUDDIVE_ARCHIVE_KEY\" " +
        "\"$GEMINI_API_KEY\" \"$DASHSCOPE_API_KEY\" \"$ZHIPU_API_KEY\" \"$OPENAI_API_KEY\" " +
        "\"$ANTHROPIC_API_KEY\" \"$ARK_API_KEY\" \"$DEEPSEEK_API_KEY\" \"$CLOUDDIVE_LIVE_API_KEY\" \"$CLOUDDIVE_LIVE_WS_URL\"",
    }),
  });
  assert.equal(execRes.status, 200);
  const execBody = await execRes.json();
  assert.equal(execBody.exitCode, 0);
  assert.equal(
    execBody.stdout,
    "CNB=|API=|KEY=|GEM=|QWEN=|GLM=|OAI=|ANT=|ARK=|DS=|CKEY=|CWS=",
    `Secret leaked in /exec: ${execBody.stdout}`,
  );

  // 3. Switch to user control (pure in-memory ControlHub — zero disk lock files!)
  const ctrlInitial = await fetch(`http://127.0.0.1:${gwPort}/control`, {
    headers: { authorization: `Bearer ${apiToken}` },
  }).then((r) => r.json());
  assert.equal(ctrlInitial.ok, true);
  assert.equal(ctrlInitial.control, "agent");
  assert.equal(ctrlInitial.userControl, false);
  assert.equal(ctrlInitial.revision, 0);
  assert.equal(typeof ctrlInitial.autoReturnMs, "number");
  assert.equal(typeof ctrlInitial.autoReturnEnabled, "boolean");

  const take1 = await fetch(`http://127.0.0.1:${gwPort}/control`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ control: "user" }),
  }).then((r) => r.json());
  assert.equal(take1.userControl, true);
  assert.equal(take1.revision, 1);
  assert.equal(existsSync(join(stateDir, "user-control")), false, "Legacy user-control file must NOT exist");
  assert.equal(existsSync(join(stateDir, "control-revision")), false, "Legacy control-revision file must NOT exist");
  assert.equal(existsSync(join(runDir, "control-ro.sock")), true, "Read-only control UDS socket must be active");

  // GET /control & GET /runtime/control read-only aliases reflect user takeover
  for (const ctrlPath of ["/control", "/runtime/control"]) {
    const ctrlSnap = await fetch(`http://127.0.0.1:${gwPort}${ctrlPath}`, {
      headers: { authorization: `Bearer ${apiToken}` },
    }).then((r) => r.json());
    assert.equal(ctrlSnap.ok, true);
    assert.equal(ctrlSnap.control, "user");
    assert.equal(ctrlSnap.userControl, true);
    assert.equal(ctrlSnap.revision, 1);
    assert.equal(ctrlSnap.waitingCount, 0);
    assert.equal(ctrlSnap.interactiveWaitingCount, 0);
  }

  const timeoutResp = await fetch(`http://127.0.0.1:${gwPort}/control/wait?until=agent&timeout=250`, {
    headers: { authorization: `Bearer ${apiToken}` },
  }).then((r) => r.json());
  assert.equal(timeoutResp.ok, true);
  assert.equal(timeoutResp.matched, false);
  assert.equal(timeoutResp.control, "user");
  assert.equal(timeoutResp.revision, 1);
  assert.ok(timeoutResp.elapsedMs >= 200, `Expected >=200ms timeout, got ${timeoutResp.elapsedMs}`);

  // Legacy plugin compat: timeoutMs fallback works, and timeout takes precedence over timeoutMs
  const legacyTimeoutStart = Date.now();
  const legacyTimeoutResp = await fetch(`http://127.0.0.1:${gwPort}/control/wait?until=agent&timeoutMs=220`, {
    headers: { authorization: `Bearer ${apiToken}` },
  }).then((r) => r.json());
  const legacyTimeoutWall = Date.now() - legacyTimeoutStart;
  assert.equal(legacyTimeoutResp.ok, true);
  assert.equal(legacyTimeoutResp.matched, false);
  assert.ok(legacyTimeoutWall < 2000, `timeoutMs fallback should respect 220ms instead of 25s default (got ${legacyTimeoutWall}ms)`);

  const precedenceStart = Date.now();
  const precedenceResp = await fetch(`http://127.0.0.1:${gwPort}/control/wait?until=agent&timeout=200&timeoutMs=20000`, {
    headers: { authorization: `Bearer ${apiToken}` },
  }).then((r) => r.json());
  const precedenceWall = Date.now() - precedenceStart;
  assert.equal(precedenceResp.ok, true);
  assert.equal(precedenceResp.matched, false);
  assert.ok(precedenceWall < 2000, `timeout must take precedence over timeoutMs (got ${precedenceWall}ms)`);

  assert.equal(
    (await fetch(`http://127.0.0.1:${gwPort}/control/wait?until=agent&timeoutMs=-5`, {
      headers: { authorization: `Bearer ${apiToken}` },
    })).status,
    400,
  );

  // 4. Hanging GET /control/wait wakes in <300ms when POST /viewer/control returns control to agent
  const waitPromise = fetch(`http://127.0.0.1:${gwPort}/control/wait?until=agent&timeout=10000`, {
    headers: { authorization: `Bearer ${apiToken}` },
  }).then(async (r) => ({ status: r.status, body: await r.json(), receivedAt: Date.now() }));

  await new Promise((r) => setTimeout(r, 120));
  const stWaiting = await fetch(`http://127.0.0.1:${gwPort}/status`, {
    headers: { authorization: `Bearer ${apiToken}` },
  }).then((r) => r.json());
  assert.equal(stWaiting.waitingCount, 1, "waitingCount should reflect 1 pending waiter");

  const viewerStateWaiting = await fetch(`http://127.0.0.1:${gwPort}/viewer/state`, {
    headers: { authorization: `Bearer ${apiToken}` },
  }).then((r) => r.json());
  assert.equal(viewerStateWaiting.waitingCount, 1);

  const clickAt = Date.now();
  const returnRes = await fetch(`http://127.0.0.1:${gwPort}/viewer/control`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ control: "agent" }),
  }).then((r) => r.json());
  assert.equal(returnRes.userControl, false);
  assert.equal(returnRes.control, "agent");
  assert.equal(returnRes.resumedWaiters, 1);
  assert.equal(returnRes.waitingCount, 0);

  const woken = await waitPromise;
  const wakeupLatencyMs = woken.receivedAt - clickAt;
  assert.equal(woken.status, 200);
  assert.equal(woken.body.ok, true);
  assert.equal(woken.body.matched, true);
  assert.equal(woken.body.control, "agent");
  assert.equal(woken.body.userControl, false);
  assert.equal(woken.body.revision, 1);
  assert.ok(wakeupLatencyMs < 300, `Expected <300ms wakeup latency, got ${wakeupLatencyMs}ms`);

  // 5. after_revision filter: currently agent @ revision=1; waiting with after_revision=1 must block
  // until a new takeover (revision=2) and subsequent return to agent (revision=2 > 1).
  const afterWaitPromise = fetch(`http://127.0.0.1:${gwPort}/control/wait?until=agent&after_revision=1&timeout=5000`, {
    headers: { authorization: `Bearer ${apiToken}` },
  }).then(async (r) => ({ body: await r.json(), receivedAt: Date.now() }));

  await new Promise((r) => setTimeout(r, 120));
  const stAfter = await fetch(`http://127.0.0.1:${gwPort}/status`, {
    headers: { authorization: `Bearer ${apiToken}` },
  }).then((r) => r.json());
  assert.equal(stAfter.waitingCount, 1, "after_revision=1 should keep waiter blocked at revision 1");

  // Trigger new user takeover (revision -> 2), waiter should still wait for agent
  await fetch(`http://127.0.0.1:${gwPort}/control`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ control: "user" }),
  });
  await new Promise((r) => setTimeout(r, 100));
  const stDuringUser2 = await fetch(`http://127.0.0.1:${gwPort}/status`, {
    headers: { authorization: `Bearer ${apiToken}` },
  }).then((r) => r.json());
  assert.equal(stDuringUser2.waitingCount, 1);
  assert.equal(stDuringUser2.control.revision, 2);

  // Return to agent at revision=2 -> now revision (2) > after_revision (1), must wake immediately!
  const click2At = Date.now();
  await fetch(`http://127.0.0.1:${gwPort}/viewer/control`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ control: "agent" }),
  });
  const woken2 = await afterWaitPromise;
  assert.equal(woken2.body.matched, true);
  assert.equal(woken2.body.revision, 2);
  assert.equal(woken2.body.control, "agent");
  assert.ok(woken2.receivedAt - click2At < 300, "after_revision wakeup should also be <300ms");

  // 6. Read-only /status and /control/wait probes must NOT reset idleMs, and idle watchdog must fire CNB stop API
  writeFileSync(join(stateDir, "saved-clean"), JSON.stringify({ savedAt: "test-clean", reason: "test" }));
  const idleWaitPromise = fetch(`http://127.0.0.1:${gwPort}/control/wait?until=user&timeout=1200`, {
    headers: { authorization: `Bearer ${apiToken}` },
  }).then((r) => r.json());

  let idleIncreased = false;
  let prevIdle = 0;
  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setTimeout(r, 350));
    await fetch(`http://127.0.0.1:${gwPort}/control`, {
      headers: { authorization: `Bearer ${apiToken}` },
    });
    await fetch(`http://127.0.0.1:${gwPort}/viewer/live/providers`, {
      headers: { authorization: `Bearer ${apiToken}` },
    });
    const st = await fetch(`http://127.0.0.1:${gwPort}/status`, {
      headers: { authorization: `Bearer ${apiToken}` },
    }).then((r) => r.json());
    if (st.idleMs > prevIdle) idleIncreased = true;
    prevIdle = st.idleMs;
    if (stopCalls.length > 0) break;
  }

  const idleWaitOut = await idleWaitPromise;
  assert.equal(idleWaitOut.matched, false);
  assert.equal(idleIncreased, true, "idleMs should advance despite /status and /control/wait polling");
  assert.ok(stopCalls.length >= 1, `Idle watchdog should have called CNB stop API. Logs:\n${logs}`);
  assert.equal(stopCalls[0].method, "POST");
  assert.equal(stopCalls[0].url, "/demo-org/demo-private/-/build/stop/cnb-test-sn-123");
  assert.equal(stopCalls[0].auth, `Bearer ${cnbToken}`);

  console.log(
    `PASS test_server_idle.mjs CNB phase (auth 401, /viewer/live + /viewer/live/providers, secret stripping, /control/wait wakeup=${wakeupLatencyMs}ms, timeout, after_revision, idle probe exclusion, self-stop API)`,
  );
} finally {
  child.kill("SIGKILL");
  mockCnb.close();
  liveMockUpstream.close();
  rmSync(stateDir, { recursive: true, force: true });
  rmSync(runDir, { recursive: true, force: true });
  rmSync(workDir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// Phase 2: GitHub Codespaces self-driven idle destroy + 403 fallback to stop
//          + zero GITHUB_TOKEN / GH_TOKEN / CLOUDDIVE_GH_TOKEN leakage in /exec
// ---------------------------------------------------------------------------
async function runGitHubIdleScenario({ forbidDelete }) {
  const ghStateDir = mkdtempSync(join(tmpdir(), "clouddive-gh-state-"));
  const ghRunDir = mkdtempSync(join(tmpdir(), "clouddive-gh-run-"));
  const ghWorkDir = mkdtempSync(join(tmpdir(), "clouddive-gh-work-"));
  writeFileSync(join(ghStateDir, "ready"), "");
  writeFileSync(join(ghStateDir, "saved-clean"), JSON.stringify({ savedAt: "boot-clean", reason: "boot" }));

  const ghCalls = [];
  const mockGh = createServer((req, res) => {
    ghCalls.push({ method: req.method, url: req.url, auth: req.headers.authorization || "" });
    if (req.method === "DELETE" && forbidDelete) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "Resource not accessible by integration" }));
      return;
    }
    res.writeHead(req.method === "DELETE" ? 202 : 200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => mockGh.listen(0, "127.0.0.1", r));
  const mockGhPort = mockGh.address().port;

  const probe2 = createServer();
  await new Promise((r) => probe2.listen(0, "127.0.0.1", r));
  const ghGwPort = probe2.address().port;
  await new Promise((r) => probe2.close(r));

  const ghApiTok = "gh-test-api-token-0123456789abcdef";
  const ghChild = spawn(process.execPath, [SERVER_SCRIPT], {
    env: {
      ...process.env,
      CLOUDDIVE_HOST: "127.0.0.1",
      CLOUDDIVE_PORT: String(ghGwPort),
      CLOUDDIVE_STATE_DIR: ghStateDir,
      CLOUDDIVE_RUN_DIR: ghRunDir,
      CLOUDDIVE_CWD: ghWorkDir,
      CLOUDDIVE_API_TOKEN: ghApiTok,
      CLOUDDIVE_ARCHIVE_KEY: "gh-archive-key-0123456789abcdef",
      CLOUDDIVE_IDLE_TIMEOUT_MS: "1600",
      CLOUDDIVE_IDLE_CHECK_INTERVAL_MS: "1000",
      CLOUDDIVE_BACKEND: "github",
      CODESPACES: "true",
      CODESPACE_NAME: "demo-user-desk-cs99",
      GITHUB_REPOSITORY: "demo-user/private-desk",
      CLOUDDIVE_GITHUB_API_ENDPOINT: `http://127.0.0.1:${mockGhPort}`,
      GITHUB_TOKEN: "ghp_default_secret_token",
      GH_TOKEN: "ghp_cli_secret_token",
      CLOUDDIVE_GH_TOKEN: "ghp_override_secret_token",
      CODESPACES_TOKEN: "cs_internal_secret_token",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let ghLogs = "";
  ghChild.stdout.on("data", (d) => (ghLogs += d.toString()));
  ghChild.stderr.on("data", (d) => (ghLogs += d.toString()));

  try {
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${ghGwPort}/health`);
        if (r.status === 200) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 80));
    }

    // Verify /status detects github backend + Codespaces publicBaseUrl
    const st = await fetch(`http://127.0.0.1:${ghGwPort}/status`, {
      headers: { authorization: `Bearer ${ghApiTok}` },
    }).then((r) => r.json());
    assert.equal(st.backend, "github");
    assert.equal(st.sn, "demo-user-desk-cs99");
    assert.equal(st.repo, "demo-user/private-desk");
    assert.equal(st.publicBaseUrl, `https://demo-user-desk-cs99-${ghGwPort}.app.github.dev`);

    // Verify /exec strictly strips GITHUB_TOKEN, GH_TOKEN, CLOUDDIVE_GH_TOKEN, and CODESPACES_TOKEN
    const ex = await fetch(`http://127.0.0.1:${ghGwPort}/exec`, {
      method: "POST",
      headers: { authorization: `Bearer ${ghApiTok}`, "content-type": "application/json" },
      body: JSON.stringify({
        command: "printf 'GH=%s|GHT=%s|CGH=%s|CST=%s' \"$GITHUB_TOKEN\" \"$GH_TOKEN\" \"$CLOUDDIVE_GH_TOKEN\" \"$CODESPACES_TOKEN\"",
      }),
    }).then((r) => r.json());
    assert.equal(ex.exitCode, 0);
    assert.equal(ex.stdout, "GH=|GHT=|CGH=|CST=", `GitHub secret leaked into /exec: ${ex.stdout}`);

    // Mark clean so idle shutdown invokes self-stop without running real state.py
    writeFileSync(join(ghStateDir, "saved-clean"), JSON.stringify({ savedAt: "clean", reason: "test" }));
    for (let i = 0; i < 15; i++) {
      if (forbidDelete ? ghCalls.length >= 2 : ghCalls.length >= 1) break;
      await new Promise((r) => setTimeout(r, 300));
    }

    assert.ok(ghCalls.length >= 1, `GitHub idle self-shutdown never fired. Logs:\n${ghLogs}`);
    assert.equal(ghCalls[0].method, "DELETE");
    assert.equal(ghCalls[0].url, "/user/codespaces/demo-user-desk-cs99");
    assert.equal(ghCalls[0].auth, "Bearer ghp_override_secret_token");
    if (forbidDelete) {
      assert.ok(ghCalls.length >= 2, `Expected fallback POST /stop after 403 DELETE. Calls: ${JSON.stringify(ghCalls)}`);
      assert.equal(ghCalls[1].method, "POST");
      assert.equal(ghCalls[1].url, "/user/codespaces/demo-user-desk-cs99/stop");
    }
  } finally {
    ghChild.kill("SIGKILL");
    mockGh.close();
    rmSync(ghStateDir, { recursive: true, force: true });
    rmSync(ghRunDir, { recursive: true, force: true });
    rmSync(ghWorkDir, { recursive: true, force: true });
  }
}

await runGitHubIdleScenario({ forbidDelete: false });
await runGitHubIdleScenario({ forbidDelete: true });
console.log("PASS test_server_idle.mjs GitHub Codespaces phase (DELETE self-destroy, 403->POST /stop fallback, zero GITHUB_TOKEN /exec leak)");
