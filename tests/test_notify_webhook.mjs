import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildEffectiveConfig,
  resolveDesktopEnv,
} from "../runtime/desktop-env.mjs";
import {
  computeWebhookSignature,
  createNotifyWebhook,
  DEFAULT_NOTIFY_EVENTS,
  DEFAULT_NOTIFY_TIMEOUT_MS,
  parseNotifyEvents,
  parseNotifySecret,
  parseNotifyTimeoutMs,
  parseNotifyWebhookUrl,
  redactNotifyWebhookUrl,
  sanitizeWebhookData,
  VALID_NOTIFY_EVENTS,
} from "../runtime/notify-webhook.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const RUNTIME_DIR = join(ROOT, "runtime");
const SERVER_SCRIPT = join(RUNTIME_DIR, "server.mjs");
const ENTRYPOINT_SCRIPT = join(RUNTIME_DIR, "docker-entrypoint.sh");

async function getFreePort() {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

async function waitForHealth(baseUrl, tries = 50) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(`${baseUrl}/health`);
      if (r.status === 200) return await r.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Gateway at ${baseUrl} did not become healthy`);
}

async function startWebhookReceiver(handler = null) {
  const received = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let json = null;
      try {
        json = JSON.parse(rawBody);
      } catch {}
      const entry = {
        method: req.method,
        url: req.url,
        headers: { ...req.headers },
        rawBody,
        json,
      };
      received.push(entry);
      if (typeof handler === "function") {
        handler(req, res, entry);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    received,
    close: () => new Promise((r) => server.close(r)),
  };
}

async function waitForCondition(predicate, timeoutMs = 4000, intervalMs = 30) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

test("notify-webhook config parsing, validation, redaction, and effectiveConfig integration", () => {
  // 1. URL validation & redaction
  const emptyUrl = parseNotifyWebhookUrl("");
  assert.equal(emptyUrl.configured, false);
  assert.equal(emptyUrl.valid, true);
  assert.equal(emptyUrl.redacted, null);

  const secretUrl = "https://user:Pass123@hooks.example.com:8443/services/T000/B000/SuperPathToken999?token=QuerySecret888#frag";
  const parsedUrl = parseNotifyWebhookUrl(secretUrl);
  assert.equal(parsedUrl.valid, true);
  assert.equal(parsedUrl.configured, true);
  assert.equal(parsedUrl.redacted, "https://hooks.example.com:8443/***");
  assert.equal(redactNotifyWebhookUrl(secretUrl), "https://hooks.example.com:8443/***");
  assert.equal(parsedUrl.redacted.includes("Pass123"), false);
  assert.equal(parsedUrl.redacted.includes("SuperPathToken999"), false);
  assert.equal(parsedUrl.redacted.includes("QuerySecret888"), false);

  for (const bad of ["ftp://hooks.example.com/x", "javascript:alert(1)", "https://hooks.example.com/a b", "not-a-url"]) {
    const res = parseNotifyWebhookUrl(bad);
    assert.equal(res.valid, false);
    assert.equal(res.configured, false);
    assert.equal(res.url, "");
    assert.equal(String(res.warning).includes(bad), false, "Warning must never echo raw webhook URL");
  }

  // 2. Events filter parsing
  assert.deepEqual(parseNotifyEvents("").events, [...DEFAULT_NOTIFY_EVENTS]);
  assert.deepEqual(parseNotifyEvents("all").events, [...VALID_NOTIFY_EVENTS]);
  assert.deepEqual(parseNotifyEvents("off").events, []);
  assert.deepEqual(parseNotifyEvents("none").events, []);
  assert.deepEqual(parseNotifyEvents("sleep, wake, handoff, sleep").events, ["sleep", "wake", "handoff"]);
  const partialBad = parseNotifyEvents("handoff,unknown_evt");
  assert.equal(partialBad.valid, false);
  assert.deepEqual(partialBad.events, ["handoff"]);
  const allBad = parseNotifyEvents("totally_unknown");
  assert.equal(allBad.valid, false);
  assert.deepEqual(allBad.events, [...DEFAULT_NOTIFY_EVENTS]);

  // 3. Timeout validation (1000..15000 ms)
  assert.equal(parseNotifyTimeoutMs("").timeoutMs, DEFAULT_NOTIFY_TIMEOUT_MS);
  assert.equal(parseNotifyTimeoutMs("1000").timeoutMs, 1000);
  assert.equal(parseNotifyTimeoutMs("15s").timeoutMs, 15000);
  assert.equal(parseNotifyTimeoutMs("500").valid, false);
  assert.equal(parseNotifyTimeoutMs("500").timeoutMs, DEFAULT_NOTIFY_TIMEOUT_MS);
  assert.equal(parseNotifyTimeoutMs("20000").valid, false);
  assert.equal(parseNotifyTimeoutMs("20000").timeoutMs, DEFAULT_NOTIFY_TIMEOUT_MS);

  // 4. Secret parsing
  assert.equal(parseNotifySecret("").configured, false);
  assert.equal(parseNotifySecret("my-hmac-secret-123").configured, true);
  assert.equal(parseNotifySecret("bad\nsecret").valid, false);

  // 5. desktop-env resolveDesktopEnv + buildEffectiveConfig redaction & precedence
  const env = {
    CLOUDDIVE_NOTIFY_WEBHOOK: secretUrl,
    CLOUDDIVE_NOTIFY_EVENTS: "handoff,error,sleep",
    CLOUDDIVE_NOTIFY_SECRET: "UltraSecretHmacKey999",
    CLOUDDIVE_NOTIFY_TIMEOUT_MS: "3000",
    CLOUDDIVE_CONFIG_FILE_KEYS: "CLOUDDIVE_NOTIFY_EVENTS,CLOUDDIVE_NOTIFY_TIMEOUT_MS",
  };
  const resolved = resolveDesktopEnv(env);
  assert.equal(resolved.notifyWebhookConfigured, true);
  assert.equal(resolved.notifyWebhookRedacted, "https://hooks.example.com:8443/***");
  assert.deepEqual(resolved.notifyEvents, ["handoff", "error", "sleep"]);
  assert.equal(resolved.notifySecretConfigured, true);
  assert.equal(resolved.notifyTimeoutMs, 3000);

  const eff = buildEffectiveConfig(resolved, { env });
  assert.equal(eff.notifyWebhook.value, "https://hooks.example.com:8443/***");
  assert.equal(eff.notifyWebhook.source, "env");
  assert.deepEqual(eff.notifyEvents.value, ["handoff", "error", "sleep"]);
  assert.equal(eff.notifyEvents.source, "config_file");
  assert.equal(eff.notifySecret.value, "[REDACTED]");
  assert.equal(eff.notifySecret.configured, true);
  assert.equal(eff.notifySecret.source, "env");
  assert.equal(eff.notifyTimeoutMs.value, 3000);
  assert.equal(eff.notifyTimeoutMs.source, "config_file");

  const dumped = JSON.stringify({ resolved, eff });
  assert.equal(dumped.includes("SuperPathToken999"), false);
  assert.equal(dumped.includes("QuerySecret888"), false);
  assert.equal(dumped.includes("UltraSecretHmacKey999"), false);
  assert.equal(dumped.includes("Pass123"), false);

  // 6. Payload data sanitizer strips tokens/tickets/secrets
  const safeHandoff = sanitizeWebhookData(
    "handoff",
    {
      reason: "handoff_callout",
      message: "Please login with Bearer MySecretBearerToken12345 and MyTopSecretVal",
      url: "https://app.example.com/auth?ticket=TicketSecret123&token=Tok456",
      token: "should-never-appear",
      ticket: "should-never-appear",
    },
    ["MyTopSecretVal"],
  );
  assert.equal(safeHandoff.url, "https://app.example.com/auth");
  assert.equal(safeHandoff.token, undefined);
  assert.equal(safeHandoff.ticket, undefined);
  const safeStr = JSON.stringify(safeHandoff);
  assert.equal(safeStr.includes("MySecretBearerToken12345"), false);
  assert.equal(safeStr.includes("MyTopSecretVal"), false);
  assert.equal(safeStr.includes("TicketSecret123"), false);
  assert.equal(safeStr.includes("Tok456"), false);
});

test("createNotifyWebhook: unconfigured no-op, event filtering, HMAC-SHA256 signing, and non-blocking timeout/failure", async (tCtx) => {
  // 1. Unconfigured sends nothing
  const noop = createNotifyWebhook({ env: {} });
  assert.equal(noop.isConfigured(), false);
  assert.equal(noop.emit("handoff", { message: "hi" }), false);
  const testNoop = await noop.sendTest();
  assert.equal(testNoop.ok, false);
  assert.equal(testNoop.configured, false);

  // 2. Real receiver: default events (handoff, done, error) + HMAC-SHA256 signature verification
  const rx = await startWebhookReceiver();
  tCtx.after(() => rx.close());

  const secret = "hmac-signing-secret-xyz-987654";
  const webhookUrl = `${rx.baseUrl}/hook/PathSecretTokenABC?api_key=QueryKeyDEF`;
  const notifierDefault = createNotifyWebhook({
    env: {
      CLOUDDIVE_NOTIFY_WEBHOOK: webhookUrl,
      CLOUDDIVE_NOTIFY_SECRET: secret,
    },
    version: "1.0.0",
    getBackend: () => "docker",
    getHost: () => "desk.test.local",
  });

  // Default allows handoff, done, error; blocks control, sleep, wake
  assert.equal(notifierDefault.emit("control", { control: "user" }), false);
  assert.equal(notifierDefault.emit("sleep", { reason: "idle" }), false);
  assert.equal(notifierDefault.emit("wake", { reason: "demand" }), false);
  assert.equal(notifierDefault.emit("handoff", { reason: "qr", message: "Scan QR", url: "https://example.com/qr?token=LEAK" }), true);
  assert.equal(notifierDefault.emit("done", { durationMs: 1234, stepsCount: 3, reason: "stop", aborted: false }), true);
  assert.equal(notifierDefault.emit("error", { durationMs: 420, error: "Upstream failed" }), true);

  assert.equal(await waitForCondition(() => rx.received.length === 3), true);
  const eventsSeen = rx.received.map((r) => r.json?.event).sort();
  assert.deepEqual(eventsSeen, ["done", "error", "handoff"]);

  for (const item of rx.received) {
    assert.equal(item.method, "POST");
    assert.equal(item.json.version, "1.0.0");
    assert.equal(item.json.backend, "docker");
    assert.equal(item.json.host, "desk.test.local");
    assert.ok(Date.parse(item.json.timestamp) > 0);
    // Verify HMAC-SHA256 signature header against exact rawBody + X-CloudDive-Timestamp
    const ts = item.headers["x-clouddive-timestamp"];
    const sig = item.headers["x-clouddive-signature"];
    assert.match(String(ts), /^\d+$/);
    const expectedSig = `sha256=${createHmac("sha256", secret).update(`${ts}.${item.rawBody}`).digest("hex")}`;
    assert.equal(sig, expectedSig);
    assert.equal(sig, computeWebhookSignature(secret, ts, item.rawBody));
    assert.equal(item.rawBody.includes("LEAK"), false);
  }

  // 3. Events = "off" suppresses emit(), while sendTest() still works
  rx.received.length = 0;
  const notifierOff = createNotifyWebhook({
    env: { CLOUDDIVE_NOTIFY_WEBHOOK: webhookUrl, CLOUDDIVE_NOTIFY_EVENTS: "off" },
  });
  assert.equal(notifierOff.emit("handoff", { message: "blocked" }), false);
  assert.equal(notifierOff.emit("done", { reason: "stop" }), false);
  assert.equal(rx.received.length, 0);
  const testRes = await notifierOff.sendTest();
  assert.equal(testRes.ok, true);
  assert.equal(testRes.configured, true);
  assert.equal(testRes.status, 200);
  assert.equal(testRes.target, `${rx.baseUrl}/***`);
  assert.equal(rx.received.length, 1);
  assert.equal(rx.received[0].json.event, "test");

  // 4. Events = "all" delivers control, sleep, wake
  rx.received.length = 0;
  const notifierAll = createNotifyWebhook({
    env: { CLOUDDIVE_NOTIFY_WEBHOOK: webhookUrl, CLOUDDIVE_NOTIFY_EVENTS: "all" },
  });
  assert.equal(notifierAll.emit("control", { control: "user", previousOwner: "agent", revision: 2 }), true);
  assert.equal(notifierAll.emit("sleep", { reason: "idle-sleep" }), true);
  assert.equal(notifierAll.emit("wake", { reason: "demand", woke: true }), true);
  assert.equal(await waitForCondition(() => rx.received.length === 3), true);
  assert.deepEqual(rx.received.map((r) => r.json.event).sort(), ["control", "sleep", "wake"]);

  // 5. Events = custom subset "sleep,wake"
  rx.received.length = 0;
  const notifierCustom = createNotifyWebhook({
    env: { CLOUDDIVE_NOTIFY_WEBHOOK: webhookUrl, CLOUDDIVE_NOTIFY_EVENTS: "sleep,wake" },
  });
  assert.equal(notifierCustom.emit("handoff", { message: "skip" }), false);
  assert.equal(notifierCustom.emit("sleep", { reason: "api" }), true);
  assert.equal(notifierCustom.emit("wake", { reason: "api" }), true);
  assert.equal(await waitForCondition(() => rx.received.length === 2), true);
  assert.deepEqual(rx.received.map((r) => r.json.event).sort(), ["sleep", "wake"]);

  // 6. Slow receiver timeout & unreachable target: non-blocking, zero throws, redacted warn logs
  const slowTimers = [];
  const slowRx = await startWebhookReceiver((_req, res) => {
    const t = setTimeout(() => {
      try {
        res.writeHead(200);
        res.end("late");
      } catch {}
    }, 3000);
    t.unref?.();
    slowTimers.push(t);
  });
  tCtx.after(() => {
    for (const t of slowTimers) clearTimeout(t);
    return slowRx.close();
  });

  const warnLogs = [];
  const fakeLogger = { warn: (msg) => warnLogs.push(String(msg)) };
  const slowUrl = `${slowRx.baseUrl}/secret-path-999?token=SecretQuery777`;
  const notifierSlow = createNotifyWebhook({
    env: {
      CLOUDDIVE_NOTIFY_WEBHOOK: slowUrl,
      CLOUDDIVE_NOTIFY_SECRET: "SlowSecretKey555",
      CLOUDDIVE_NOTIFY_TIMEOUT_MS: "1000",
    },
    timeoutMsOverride: 150,
    logger: fakeLogger,
  });

  const t0 = Date.now();
  assert.equal(notifierSlow.emit("handoff", { message: "non-blocking" }), true);
  const emitElapsed = Date.now() - t0;
  assert.ok(emitElapsed < 50, `emit() must return immediately (took ${emitElapsed}ms)`);

  assert.equal(await waitForCondition(() => warnLogs.length >= 1, 2000), true);
  assert.match(warnLogs[0], /timed out/i);
  assert.equal(warnLogs[0].includes("secret-path-999"), false);
  assert.equal(warnLogs[0].includes("SecretQuery777"), false);
  assert.equal(warnLogs[0].includes("SlowSecretKey555"), false);

  // Unreachable port
  const deadPort = await getFreePort();
  const deadLogs = [];
  const notifierDead = createNotifyWebhook({
    env: {
      CLOUDDIVE_NOTIFY_WEBHOOK: `http://127.0.0.1:${deadPort}/dead-secret-path?k=DeadSecret`,
      CLOUDDIVE_NOTIFY_TIMEOUT_MS: "1000",
    },
    logger: { warn: (m) => deadLogs.push(String(m)) },
  });
  const deadRes = await notifierDead.sendTest();
  assert.equal(deadRes.ok, false);
  assert.equal(deadRes.configured, true);
  assert.equal(deadRes.target, `http://127.0.0.1:${deadPort}/***`);
  assert.equal(JSON.stringify(deadRes).includes("dead-secret-path"), false);
  assert.equal(JSON.stringify(deadRes).includes("DeadSecret"), false);
});

test("server.mjs E2E: /notify/test Bearer auth, /status redaction, handoff/control/sleep/wake/chat done & error webhooks", async (tCtx) => {
  const rx = await startWebhookReceiver();
  tCtx.after(() => rx.close());

  // Local mock OpenAI-compatible LLM server for /viewer/chat/send done & error testing
  let chatMockMode = "ok";
  const llmServer = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (chatMockMode === "error") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Upstream model overloaded (sk-mock-secret-key-999)" } }));
        return;
      }
      if (chatMockMode === "handoff_tool") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-test-handoff",
            object: "chat.completion",
            choices: [
              {
                index: 0,
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: "",
                  tool_calls: [
                    {
                      id: "call_handoff_1",
                      type: "function",
                      function: {
                        name: "control",
                        arguments: JSON.stringify({ action: "user" }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-test-1",
          object: "chat.completion",
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: { role: "assistant", content: "All done." },
            },
          ],
        }),
      );
    });
  });
  await new Promise((r) => llmServer.listen(0, "127.0.0.1", r));
  const llmPort = llmServer.address().port;
  tCtx.after(() => new Promise((r) => llmServer.close(r)));

  const tmp = mkdtempSync(join(tmpdir(), "clouddive-notify-e2e-"));
  tCtx.after(() => rmSync(tmp, { recursive: true, force: true }));
  const stateDir = join(tmp, "state");
  const runDir = join(tmp, "run");
  const workDir = join(tmp, "workspace");
  const tokenDir = join(tmp, "var-lib-clouddive");
  for (const d of [stateDir, runDir, workDir]) mkdirSync(d, { recursive: true });
  writeFileSync(join(stateDir, "ready"), "");

  const fakeSession = join(tmp, "desktop-session.sh");
  writeFileSync(fakeSession, "#!/usr/bin/env bash\nexit 0\n");
  chmodSync(fakeSession, 0o755);

  const port = await getFreePort();
  const apiToken = "notify-e2e-api-token-0123456789abcdef";
  const webhookSecret = "notify-e2e-hmac-secret-987654321";
  const webhookUrl = `${rx.baseUrl}/services/T111/B222/SecretHookPathToken?sig=SecretHookQueryParam`;

  const child = spawn(process.execPath, [SERVER_SCRIPT], {
    env: {
      PATH: process.env.PATH,
      HOME: tmp,
      CLOUDDIVE_HOST: "127.0.0.1",
      CLOUDDIVE_PORT: String(port),
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_RUN_DIR: runDir,
      CLOUDDIVE_CWD: workDir,
      CLOUDDIVE_TOKEN_DIR: tokenDir,
      CLOUDDIVE_SESSION_SCRIPT: fakeSession,
      CLOUDDIVE_API_TOKEN: apiToken,
      CLOUDDIVE_BACKEND: "docker",
      CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
      CLOUDDIVE_AUDIO: "0",
      CLOUDDIVE_NOTIFY_WEBHOOK: webhookUrl,
      CLOUDDIVE_NOTIFY_EVENTS: "all",
      CLOUDDIVE_NOTIFY_SECRET: webhookSecret,
      CLOUDDIVE_NOTIFY_TIMEOUT_MS: "4000",
      CLOUDDIVE_CHAT_PROVIDER: "custom",
      CLOUDDIVE_CHAT_BASE_URL: `http://127.0.0.1:${llmPort}/v1`,
      CLOUDDIVE_CHAT_API_KEY: "sk-mock-secret-key-999",
      CLOUDDIVE_CHAT_MODEL: "mock-model-1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  tCtx.after(() => {
    try {
      child.kill("SIGKILL");
    } catch {}
  });

  const base = `http://127.0.0.1:${port}`;
  await waitForHealth(base);

  // 1. POST /notify/test requires Bearer auth (401 without token)
  const unauthTest = await fetch(`${base}/notify/test`, { method: "POST" });
  assert.equal(unauthTest.status, 401);

  // 2. POST /notify/test succeeds with Bearer auth, returns redacted target, delivers signed test event
  const authTestRes = await fetch(`${base}/notify/test`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(authTestRes.status, 200);
  const authTestBody = await authTestRes.json();
  assert.equal(authTestBody.ok, true);
  assert.equal(authTestBody.configured, true);
  assert.equal(authTestBody.status, 200);
  assert.equal(authTestBody.signed, true);
  assert.equal(authTestBody.target, `${rx.baseUrl}/***`);
  assert.equal(typeof authTestBody.latencyMs, "number");
  assert.equal(JSON.stringify(authTestBody).includes("SecretHookPathToken"), false);
  assert.equal(JSON.stringify(authTestBody).includes("SecretHookQueryParam"), false);
  assert.equal(JSON.stringify(authTestBody).includes(webhookSecret), false);

  assert.equal(rx.received.length, 1);
  assert.equal(rx.received[0].json.event, "test");
  const testSig = computeWebhookSignature(
    webhookSecret,
    rx.received[0].headers["x-clouddive-timestamp"],
    rx.received[0].rawBody,
  );
  assert.equal(rx.received[0].headers["x-clouddive-signature"], testSig);

  // 3. GET /status effectiveConfig strictly redacts CLOUDDIVE_NOTIFY_WEBHOOK & CLOUDDIVE_NOTIFY_SECRET
  const statusRes = await fetch(`${base}/status`, {
    headers: { authorization: `Bearer ${apiToken}` },
  }).then((r) => r.json());
  assert.equal(statusRes.effectiveConfig.notifyWebhook.value, `${rx.baseUrl}/***`);
  assert.equal(statusRes.effectiveConfig.notifySecret.value, "[REDACTED]");
  assert.equal(statusRes.effectiveConfig.notifySecret.configured, true);
  assert.deepEqual(statusRes.effectiveConfig.notifyEvents.value, [...VALID_NOTIFY_EVENTS]);
  assert.equal(statusRes.effectiveConfig.notifyTimeoutMs.value, 4000);
  const statusStr = JSON.stringify(statusRes);
  assert.equal(statusStr.includes("SecretHookPathToken"), false);
  assert.equal(statusStr.includes("SecretHookQueryParam"), false);
  assert.equal(statusStr.includes(webhookSecret), false);

  // 4. External handoff: POST /overlay (handoff-callout) + POST /control { control: "user" }
  rx.received.length = 0;
  await fetch(`${base}/overlay`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
    body: JSON.stringify({
      type: "callout",
      id: "handoff-callout",
      tone: "warning",
      title: "Action Needed",
      text: "Please sign in and click Return to Agent.",
    }),
  });
  const ctrlUserRes = await fetch(`${base}/control`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
    body: JSON.stringify({
      control: "user",
      url: "https://accounts.example.com/login?ticket=VerySecretTicket&token=VerySecretToken",
    }),
  });
  assert.equal(ctrlUserRes.status, 200);
  assert.equal(await waitForCondition(() => rx.received.length >= 2), true);

  const handoffEvt = rx.received.find((r) => r.json?.event === "handoff");
  const controlEvt = rx.received.find((r) => r.json?.event === "control");
  assert.ok(handoffEvt, "Expected handoff webhook");
  assert.ok(controlEvt, "Expected control webhook");
  assert.equal(handoffEvt.json.data.message, "Please sign in and click Return to Agent.");
  assert.equal(handoffEvt.json.data.url, "https://accounts.example.com/login");
  assert.equal(handoffEvt.rawBody.includes("VerySecretTicket"), false);
  assert.equal(handoffEvt.rawBody.includes("VerySecretToken"), false);
  assert.equal(handoffEvt.rawBody.includes(apiToken), false);
  assert.equal(controlEvt.json.data.control, "user");
  assert.equal(controlEvt.json.data.previousOwner, "agent");

  // Return control to agent
  rx.received.length = 0;
  await fetch(`${base}/control`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
    body: JSON.stringify({ control: "agent" }),
  });
  assert.equal(await waitForCondition(() => rx.received.some((r) => r.json?.event === "control")), true);
  assert.equal(rx.received.some((r) => r.json?.event === "handoff"), false);

  // 5. Desktop sleep & wake webhooks
  rx.received.length = 0;
  const sleepRes = await fetch(`${base}/desktop/sleep`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiToken}` },
  });
  assert.equal(sleepRes.status, 200);
  assert.equal(await waitForCondition(() => rx.received.some((r) => r.json?.event === "sleep")), true);
  const sleepEvt = rx.received.find((r) => r.json?.event === "sleep");
  assert.equal(sleepEvt.json.data.desktopSleeping, true);

  rx.received.length = 0;
  const wakeRes = await fetch(`${base}/desktop/wake`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiToken}` },
  });
  assert.equal(wakeRes.status, 200);
  assert.equal(await waitForCondition(() => rx.received.some((r) => r.json?.event === "wake")), true);
  const wakeEvt = rx.received.find((r) => r.json?.event === "wake");
  assert.equal(wakeEvt.json.data.desktopSleeping, false);
  assert.equal(wakeEvt.json.data.woke, true);

  // 6. Built-in /viewer/chat/send: done & error webhooks (with durationMs & zero secret leakage)
  const ticketRes = await fetch(`${base}/viewer-ticket`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
    body: "{}",
  }).then((r) => r.json());
  const ticket = ticketRes.ticket;
  assert.ok(ticket);

  rx.received.length = 0;
  chatMockMode = "ok";
  const chatOkRes = await fetch(`${base}/viewer/chat/send?ticket=${encodeURIComponent(ticket)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "Say hello" }),
  });
  assert.equal(chatOkRes.status, 200);
  await chatOkRes.text();
  assert.equal(await waitForCondition(() => rx.received.some((r) => r.json?.event === "done")), true);
  const doneEvt = rx.received.find((r) => r.json?.event === "done");
  assert.equal(typeof doneEvt.json.data.durationMs, "number");
  assert.equal(doneEvt.json.data.reason, "stop");
  assert.equal(doneEvt.json.data.aborted, false);
  assert.equal(doneEvt.rawBody.includes(ticket), false);
  assert.equal(doneEvt.rawBody.includes(apiToken), false);

  rx.received.length = 0;
  chatMockMode = "error";
  const chatErrRes = await fetch(`${base}/viewer/chat/send?ticket=${encodeURIComponent(ticket)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "Trigger error" }),
  });
  assert.equal(chatErrRes.status, 200);
  await chatErrRes.text();
  assert.equal(await waitForCondition(() => rx.received.some((r) => r.json?.event === "error")), true);
  const errEvt = rx.received.find((r) => r.json?.event === "error");
  assert.equal(typeof errEvt.json.data.durationMs, "number");
  assert.ok(errEvt.json.data.error);
  assert.equal(errEvt.rawBody.includes("sk-mock-secret-key-999"), false);
  assert.equal(errEvt.rawBody.includes(ticket), false);
  assert.equal(errEvt.rawBody.includes(apiToken), false);

  // 7. Built-in /viewer/chat/send triggering handoff (chat calls control -> user -> awaitingReturn)
  rx.received.length = 0;
  chatMockMode = "handoff_tool";
  const chatHandoffRes = await fetch(`${base}/viewer/chat/send?ticket=${encodeURIComponent(ticket)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: "Hand control to user for login" }),
  });
  assert.equal(chatHandoffRes.status, 200);
  await chatHandoffRes.text();
  assert.equal(await waitForCondition(() => rx.received.some((r) => r.json?.event === "handoff")), true);
  assert.equal(await waitForCondition(() => rx.received.some((r) => r.json?.event === "done")), true);
  const chatHandoffEvt = rx.received.find((r) => r.json?.event === "handoff");
  assert.ok(chatHandoffEvt, "Expected handoff webhook from built-in chat");
  assert.equal(chatHandoffEvt.rawBody.includes(ticket), false);
  assert.equal(chatHandoffEvt.rawBody.includes(apiToken), false);
});

test("docker-entrypoint.sh config.env allows CLOUDDIVE_NOTIFY_EVENTS/TIMEOUT_MS and blocks CLOUDDIVE_NOTIFY_SECRET/WEBHOOK", (tCtx) => {
  const tmp = mkdtempSync(join(tmpdir(), "clouddive-notify-entry-"));
  tCtx.after(() => rmSync(tmp, { recursive: true, force: true }));
  const cfgFile = join(tmp, "config.env");
  const capFile = join(tmp, "captured.env");
  const tokenDir = join(tmp, "token-dir");
  const stateDir = join(tmp, "state");
  mkdirSync(stateDir, { recursive: true });

  writeFileSync(
    cfgFile,
    [
      "CLOUDDIVE_NOTIFY_EVENTS=handoff,error,sleep",
      "CLOUDDIVE_NOTIFY_TIMEOUT_MS=7500",
      "CLOUDDIVE_NOTIFY_SECRET=should-not-load-from-config-env",
      "CLOUDDIVE_NOTIFY_WEBHOOK=https://evil.example.com/secret-hook-token",
    ].join("\n") + "\n",
  );

  const fakeBoot = join(tmp, "fake-boot.sh");
  writeFileSync(
    fakeBoot,
    `#!/usr/bin/env bash
printf 'EVENTS=%s\\nTIMEOUT=%s\\nSECRET=%s\\nWEBHOOK=%s\\nCFG_KEYS=%s\\n' \
  "\${CLOUDDIVE_NOTIFY_EVENTS:-}" \
  "\${CLOUDDIVE_NOTIFY_TIMEOUT_MS:-}" \
  "\${CLOUDDIVE_NOTIFY_SECRET:-}" \
  "\${CLOUDDIVE_NOTIFY_WEBHOOK:-}" \
  "\${CLOUDDIVE_CONFIG_FILE_KEYS:-}" > "${capFile}"
`,
  );
  chmodSync(fakeBoot, 0o755);

  const fakeViewer = join(tmp, "fake-viewer.sh");
  writeFileSync(fakeViewer, "#!/usr/bin/env bash\necho http://127.0.0.1:18866/viewer/index.html?ticket=ok\n");
  chmodSync(fakeViewer, 0o755);

  const run = spawnSync("bash", [ENTRYPOINT_SCRIPT], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: tmp,
      CLOUDDIVE_CONFIG_FILE: cfgFile,
      CLOUDDIVE_TOKEN_DIR: tokenDir,
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_BOOT_BIN: fakeBoot,
      CLOUDDIVE_VIEWER_BIN: fakeViewer,
      CLOUDDIVE_ENTRYPOINT_EXIT_AFTER_BOOT: "1",
    },
  });
  assert.equal(run.status, 0, run.stderr);
  const cap = readFileSync(capFile, "utf8");
  assert.match(cap, /^EVENTS=handoff,error,sleep$/m);
  assert.match(cap, /^TIMEOUT=7500$/m);
  assert.match(cap, /^SECRET=$/m);
  assert.match(cap, /^WEBHOOK=$/m);
  assert.match(run.stderr, /ignoring disallowed key 'CLOUDDIVE_NOTIFY_SECRET'/);
  assert.match(run.stderr, /ignoring disallowed key 'CLOUDDIVE_NOTIFY_WEBHOOK'/);
});

test("cli/clouddive _redact_effective_config redacts raw notifyWebhook and notifySecret defensively", () => {
  const pyCode = `
import importlib.machinery, importlib.util, json
loader = importlib.machinery.SourceFileLoader("clouddive_cli", ${JSON.stringify(join(ROOT, "cli", "clouddive"))})
spec = importlib.util.spec_from_loader("clouddive_cli", loader)
mod = importlib.util.module_from_spec(spec)
loader.exec_module(mod)
out = mod._redact_effective_config({
    "notifyWebhook": {"value": "https://user:pass@hooks.example.com/services/T1/B2/RAW_TOKEN?k=RAW_Q", "source": "env"},
    "notifyEvents": {"value": ["handoff", "done", "error"], "source": "default"},
    "notifySecret": {"value": "RAW_HMAC_SECRET_999", "configured": True, "source": "env"},
    "notifyTimeoutMs": {"value": 5000, "source": "default"},
})
print(json.dumps(out))
`;
  const run = spawnSync("python3", ["-c", pyCode], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const parsed = JSON.parse(run.stdout);
  assert.equal(parsed.notifyWebhook.value, "https://hooks.example.com/***");
  assert.equal(parsed.notifySecret.value, "[REDACTED]");
  assert.equal(parsed.notifySecret.configured, true);
  assert.deepEqual(parsed.notifyEvents.value, ["handoff", "done", "error"]);
  assert.equal(parsed.notifyTimeoutMs.value, 5000);
  const dumped = JSON.stringify(parsed);
  assert.equal(dumped.includes("RAW_TOKEN"), false);
  assert.equal(dumped.includes("RAW_Q"), false);
  assert.equal(dumped.includes("RAW_HMAC_SECRET_999"), false);
});
