#!/usr/bin/env node
// Unit & integration tests for CloudDive CNB Web Triggers runtime support:
//   1. parseDurationMs & resolveIdleTimeoutMs (CLOUDDIVE_KEEP_ALIVE alignment + CLOUDDIVE_IDLE_SHUTDOWN=0)
//   2. validateStartUrl & redactStartUrl (http/https allowlist, injection rejection, query redaction, --session-env)
//   3. CLOUDDIVE_CHAT_PROVIDER="auto" & CLOUDDIVE_LIVE_PROVIDER="auto" normalization
//   4. patchCnbYmlImports & extractCnbYmlImports preserving `&clouddive_imports` YAML anchor
//   5. GET / unlock page, POST /viewer/login (JSON + form-urlencoded, timingSafeEqual, 401, 429 rate-limit,
//      Path=/ HttpOnly cookie, Bearer-only isolation, GET / 302 auto-redirect, zero token/ticket log leak)
//   6. boot.sh CNB_VSCODE_PROXY_URI sanitization & desktop-session.sh DESK_START_URL pass-through audit

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_IDLE_TIMEOUT_MS,
  parseDurationMs,
  redactStartUrl,
  resolveDesktopEnv,
  resolveIdleTimeoutMs,
  toPublicDesktopEnvMeta,
  validateStartUrl,
} from "../runtime/desktop-env.mjs";
import {
  createChatSecretsManager,
  extractCnbYmlImports,
  patchCnbYmlImports,
} from "../runtime/chat-secrets.mjs";
import { resolveLiveProviderConfig } from "../runtime/live-providers.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SERVER_SCRIPT = join(ROOT, "runtime", "server.mjs");
const DESKTOP_ENV_SCRIPT = join(ROOT, "runtime", "desktop-env.mjs");
const BOOT_SCRIPT = join(ROOT, "runtime", "boot.sh");
const SESSION_SCRIPT = join(ROOT, "runtime", "desktop-session.sh");

const tmpRoot = mkdtempSync(join(tmpdir(), "clouddive-web-triggers-"));

try {
  // -------------------------------------------------------------------------
  // 1. parseDurationMs & resolveIdleTimeoutMs
  // -------------------------------------------------------------------------
  assert.equal(parseDurationMs("30m"), 1_800_000);
  assert.equal(parseDurationMs("1h"), 3_600_000);
  assert.equal(parseDurationMs("2h"), 7_200_000);
  assert.equal(parseDurationMs("6h"), 21_600_000);
  assert.equal(parseDurationMs("12h"), 43_200_000);
  assert.equal(parseDurationMs("45s"), 45_000);
  assert.equal(parseDurationMs("500ms"), 500);
  assert.equal(parseDurationMs("1800000"), 1_800_000);
  assert.equal(parseDurationMs("0"), 0);
  assert.equal(parseDurationMs(2500), 2500);
  assert.equal(parseDurationMs("1.5h"), 5_400_000);
  for (const bad of ["", "auto", "-5m", "abc", "10x", null, undefined, true, false, NaN]) {
    assert.equal(parseDurationMs(bad), null, `Expected null for ${String(bad)}`);
  }

  assert.equal(resolveIdleTimeoutMs({}), DEFAULT_IDLE_TIMEOUT_MS);
  assert.equal(resolveIdleTimeoutMs({ CLOUDDIVE_KEEP_ALIVE: "2h" }), 7_200_000);
  assert.equal(resolveIdleTimeoutMs({ CLOUDDIVE_IDLE_TIMEOUT_MS: "auto", CLOUDDIVE_KEEP_ALIVE: "6h" }), 21_600_000);
  assert.equal(resolveIdleTimeoutMs({ CLOUDDIVE_IDLE_TIMEOUT_MS: "AUTO", CLOUDDIVE_KEEP_ALIVE: "45s" }), 45_000);
  assert.equal(resolveIdleTimeoutMs({ CLOUDDIVE_IDLE_TIMEOUT_MS: "2500", CLOUDDIVE_KEEP_ALIVE: "6h" }), 2500);
  assert.equal(resolveIdleTimeoutMs({ CLOUDDIVE_IDLE_TIMEOUT_MS: "0", CLOUDDIVE_KEEP_ALIVE: "6h" }), 0);
  for (const offVal of ["0", "false", "FALSE", "off", "OFF", "no", "none", false]) {
    assert.equal(
      resolveIdleTimeoutMs({
        CLOUDDIVE_IDLE_SHUTDOWN: offVal,
        CLOUDDIVE_IDLE_TIMEOUT_MS: "1800000",
        CLOUDDIVE_KEEP_ALIVE: "2h",
      }),
      0,
      `CLOUDDIVE_IDLE_SHUTDOWN=${String(offVal)} must disable idle shutdown`,
    );
  }
  assert.equal(
    resolveIdleTimeoutMs({ CLOUDDIVE_IDLE_SHUTDOWN: "1", CLOUDDIVE_IDLE_TIMEOUT_MS: "auto", CLOUDDIVE_KEEP_ALIVE: "1h" }),
    3_600_000,
  );

  // -------------------------------------------------------------------------
  // 2. validateStartUrl & redactStartUrl & desktop-env CLI output
  // -------------------------------------------------------------------------
  const emptyStart = validateStartUrl("");
  assert.equal(emptyStart.valid, true);
  assert.equal(emptyStart.startUrlConfigured, false);
  assert.equal(emptyStart.startUrlRedacted, null);

  const secretQuery = "SecretStartParam887766";
  const goodStart = validateStartUrl(`https://user:SecretPass@example.com:8443/app/home?token=${secretQuery}#sec`);
  assert.equal(goodStart.valid, true);
  assert.equal(goodStart.startUrlConfigured, true);
  assert.equal(goodStart.startUrlRedacted, "https://example.com:8443/app/home");
  assert.equal(goodStart.startUrlRedacted.includes(secretQuery), false);
  assert.equal(goodStart.startUrlRedacted.includes("SecretPass"), false);
  assert.equal(validateStartUrl("http://127.0.0.1:3000/").startUrlRedacted, "http://127.0.0.1:3000");
  assert.equal(redactStartUrl("javascript:alert(1)"), "[redacted-invalid-url]");

  for (const badUrl of [
    "javascript:alert(1)",
    "file:///etc/passwd",
    "ftp://example.com/file",
    "chrome://settings",
    "--no-sandbox",
    "https://example.com --evil-flag",
    "https://example.com;id",
    "https://example.com/$(whoami)",
    `https://example.com/'${secretQuery}'`,
    `https://example.com/"${secretQuery}"`,
    `https://example.com/\n${secretQuery}`,
    `https://example.com/${"a".repeat(2040)}`,
  ]) {
    const r = validateStartUrl(badUrl);
    assert.equal(r.valid, false, `Should reject start URL: ${badUrl.slice(0, 60)}`);
    assert.equal(r.startUrl, "");
    assert.equal(r.startUrlConfigured, false);
    assert.ok(r.warning);
    assert.equal(r.warning.includes(secretQuery), false, "Warning must never echo secret query");
  }

  const resolvedEnv = resolveDesktopEnv({
    CLOUDDIVE_START_URL: `https://example.com/desk?k=${secretQuery}`,
    CLOUDDIVE_KEEP_ALIVE: "2h",
  });
  assert.equal(resolvedEnv.idleTimeoutMs, 7_200_000);
  const pubMeta = toPublicDesktopEnvMeta(resolvedEnv);
  assert.equal(pubMeta.startUrlConfigured, true);
  assert.equal(pubMeta.startUrlRedacted, "https://example.com/desk");
  assert.equal(JSON.stringify(pubMeta).includes(secretQuery), false);

  const cliJson = spawnSync(process.execPath, [DESKTOP_ENV_SCRIPT, "--json"], {
    env: { ...process.env, CLOUDDIVE_START_URL: `https://example.com/desk?k=${secretQuery}` },
    encoding: "utf8",
  });
  assert.equal(cliJson.status, 0, cliJson.stderr);
  assert.equal(cliJson.stdout.includes(secretQuery), false);
  const parsedCliMeta = JSON.parse(cliJson.stdout);
  assert.equal(parsedCliMeta.startUrlConfigured, true);
  assert.equal(parsedCliMeta.startUrlRedacted, "https://example.com/desk");

  const sessionEnvRun = spawnSync(process.execPath, [DESKTOP_ENV_SCRIPT, "--session-env"], {
    env: { ...process.env, CLOUDDIVE_START_URL: "https://example.com/launch?tab=1" },
    encoding: "utf8",
  });
  assert.equal(sessionEnvRun.status, 0, sessionEnvRun.stderr);
  const tokens = sessionEnvRun.stdout.split("\0");
  const sessionMap = {};
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    if (tokens[i]) sessionMap[tokens[i]] = tokens[i + 1];
  }
  assert.equal(sessionMap.DESK_START_URL, "https://example.com/launch?tab=1");
  assert.equal(sessionMap.DESK_START_URL_REDACTED, "https://example.com/launch");

  // -------------------------------------------------------------------------
  // 3. CLOUDDIVE_CHAT_PROVIDER="auto" & CLOUDDIVE_LIVE_PROVIDER="auto"
  // -------------------------------------------------------------------------
  const chatAutoNone = createChatSecretsManager({
    env: { CLOUDDIVE_CHAT_PROVIDER: "auto" },
  }).getResolvedConfig();
  assert.equal(chatAutoNone.configured, false);
  assert.equal(chatAutoNone.source, "none");

  const chatAutoQwen = createChatSecretsManager({
    env: { CLOUDDIVE_CHAT_PROVIDER: "AUTO", DASHSCOPE_API_KEY: "sk-auto-qwen-123" },
  }).getResolvedConfig();
  assert.equal(chatAutoQwen.configured, true);
  assert.equal(chatAutoQwen.provider, "qwen");
  assert.equal(chatAutoQwen.source, "provider_env");

  const chatAutoWithModel = createChatSecretsManager({
    env: {
      CLOUDDIVE_CHAT_PROVIDER: "auto",
      CLOUDDIVE_CHAT_MODEL: "qwen-max",
      DASHSCOPE_API_KEY: "sk-auto-qwen-456",
    },
  }).getResolvedConfig();
  assert.equal(chatAutoWithModel.configured, true);
  assert.equal(chatAutoWithModel.provider, "qwen");
  assert.equal(chatAutoWithModel.model, "qwen-max");

  const chatAutoFromUrl = createChatSecretsManager({
    env: {
      CLOUDDIVE_CHAT_PROVIDER: "auto",
      CLOUDDIVE_CHAT_BASE_URL: "https://api.deepseek.com/v1",
      CLOUDDIVE_CHAT_API_KEY: "sk-ds-url-123",
      CLOUDDIVE_CHAT_MODEL: "deepseek-reasoner",
    },
  }).getResolvedConfig();
  assert.equal(chatAutoFromUrl.configured, true);
  assert.equal(chatAutoFromUrl.provider, "deepseek");
  assert.equal(chatAutoFromUrl.model, "deepseek-reasoner");

  const liveAutoGlm = resolveLiveProviderConfig({
    CLOUDDIVE_LIVE_PROVIDER: "AUTO",
    ZHIPU_API_KEY: "zhipu-auto-key-123",
  }).publicInfo;
  assert.equal(liveAutoGlm.available, true);
  assert.equal(liveAutoGlm.defaultProvider, "glm");

  const liveAutoOverride = resolveLiveProviderConfig(
    { OPENAI_API_KEY: "oai-auto-key-123" },
    { provider: "Auto" },
  ).publicInfo;
  assert.equal(liveAutoOverride.defaultProvider, "openai");

  // -------------------------------------------------------------------------
  // 4. patchCnbYmlImports & extractCnbYmlImports preserving `&clouddive_imports`
  // -------------------------------------------------------------------------
  const imp1 = "https://cnb.cool/acme/secrets/-/blob/main/clouddive.yml";
  const imp2 = "https://cnb.cool/acme/secrets/-/blob/main/clouddive-chat-desk.yml";

  const anchoredBlockYaml = [
    "$:",
    "  vscode:",
    "    - runner:",
    "        cpus: 4",
    "      imports: &clouddive_imports",
    `        - ${imp1}`,
    "      env:",
    '        CLOUDDIVE_PORT: "18866"',
    "main:",
    "  web_trigger_clouddive_preview:",
    "    - imports: *clouddive_imports",
    "",
  ].join("\n");

  assert.deepEqual(extractCnbYmlImports(anchoredBlockYaml), [imp1]);
  const patchedAnchored = patchCnbYmlImports(anchoredBlockYaml, imp2);
  assert.equal(patchedAnchored.changed, true);
  assert.ok(patchedAnchored.content.includes("imports: &clouddive_imports\n"), patchedAnchored.content);
  assert.ok(patchedAnchored.content.includes(`- ${imp1}\n`), patchedAnchored.content);
  assert.ok(patchedAnchored.content.includes(`- ${imp2}\n`), patchedAnchored.content);
  assert.ok(patchedAnchored.content.includes("imports: *clouddive_imports"), patchedAnchored.content);
  assert.deepEqual(extractCnbYmlImports(patchedAnchored.content), [imp1, imp2]);
  assert.equal(patchCnbYmlImports(patchedAnchored.content, imp2).changed, false);

  const anchoredFlowYaml = `$:\n  vscode:\n    - imports: &clouddive_imports [${imp1}]\n`;
  assert.deepEqual(extractCnbYmlImports(anchoredFlowYaml), [imp1]);
  const patchedFlow = patchCnbYmlImports(anchoredFlowYaml, imp2);
  assert.equal(patchedFlow.changed, true);
  assert.ok(patchedFlow.content.includes("imports: &clouddive_imports\n"), patchedFlow.content);
  assert.deepEqual(extractCnbYmlImports(patchedFlow.content), [imp1, imp2]);

  const anchoredSingleYaml = `$:\n  vscode:\n    - imports: &clouddive_imports ${imp1}\n`;
  assert.deepEqual(extractCnbYmlImports(anchoredSingleYaml), [imp1]);
  const patchedSingle = patchCnbYmlImports(anchoredSingleYaml, imp2);
  assert.equal(patchedSingle.changed, true);
  assert.ok(patchedSingle.content.includes("imports: &clouddive_imports\n"), patchedSingle.content);
  assert.deepEqual(extractCnbYmlImports(patchedSingle.content), [imp1, imp2]);

  // -------------------------------------------------------------------------
  // 5. server.mjs E2E: GET /, POST /viewer/login, Path=/, rate limit, Bearer isolation
  // -------------------------------------------------------------------------
  const stateDir = join(tmpRoot, "srv-state");
  const runDir = join(tmpRoot, "srv-run");
  const workDir = join(tmpRoot, "srv-work");
  const probe = createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const gwPort = probe.address().port;
  await new Promise((r) => probe.close(r));

  const apiToken = "unlock-secret-token-0123456789abcdef";
  const wrongToken = "wrong-token-attempt-should-not-log";
  const startSecret = "StartUrlSensitiveParam98765";

  const srv = spawn(process.execPath, [SERVER_SCRIPT], {
    env: {
      ...process.env,
      CLOUDDIVE_HOST: "127.0.0.1",
      CLOUDDIVE_PORT: String(gwPort),
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_RUN_DIR: runDir,
      CLOUDDIVE_CWD: workDir,
      CLOUDDIVE_API_TOKEN: apiToken,
      CLOUDDIVE_EPHEMERAL: "1",
      CLOUDDIVE_IDLE_TIMEOUT_MS: "auto",
      CLOUDDIVE_KEEP_ALIVE: "2h",
      CLOUDDIVE_START_URL: `https://example.com/welcome?secret=${startSecret}`,
      CLOUDDIVE_LOGIN_MAX_ATTEMPTS: "3",
      CLOUDDIVE_LOGIN_WINDOW_MS: "60000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let srvLogs = "";
  srv.stdout.on("data", (d) => (srvLogs += d.toString()));
  srv.stderr.on("data", (d) => (srvLogs += d.toString()));

  const base = `http://127.0.0.1:${gwPort}`;
  try {
    let health = null;
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`${base}/health`);
        if (r.status === 200) {
          health = await r.json();
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(health, `Gateway never became healthy. Logs:\n${srvLogs}`);
    assert.equal(health.ok, true);
    assert.equal(health.ephemeral, true);
    assert.equal(health.idleTimeoutMs, 7_200_000, "CLOUDDIVE_KEEP_ALIVE=2h should resolve to 7200000ms");

    // 5a. GET / without cookie serves dark unlock HTML with strict security headers & zero external links
    const rootUnauth = await fetch(`${base}/`, { redirect: "manual" });
    assert.equal(rootUnauth.status, 200);
    assert.equal(rootUnauth.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(rootUnauth.headers.get("cache-control"), "no-store");
    assert.equal(rootUnauth.headers.get("x-frame-options"), "SAMEORIGIN");
    assert.equal(rootUnauth.headers.get("x-content-type-options"), "nosniff");
    const csp = rootUnauth.headers.get("content-security-policy") || "";
    assert.ok(csp.includes("default-src 'none'"), `Missing strict CSP: ${csp}`);
    const rootHtml = await rootUnauth.text();
    assert.ok(rootHtml.includes('autocomplete="current-password"'));
    assert.ok(rootHtml.includes('action="/viewer/login"'));
    assert.ok(rootHtml.includes("临时体验模式"));
    assert.ok(rootHtml.includes(`v${health.version}`));
    assert.equal(rootHtml.includes(apiToken), false, "Unlock page must never contain API token");
    assert.equal(/https?:\/\//i.test(rootHtml), false, "Unlock page must have zero external links");

    // 5b. Wrong token returns 401 and triggers per-IP 429 rate limit after 3 failures
    for (let i = 0; i < 3; i++) {
      const bad = await fetch(`${base}/viewer/login`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.10" },
        body: JSON.stringify({ token: wrongToken }),
      });
      assert.equal(bad.status, 401, `Attempt ${i + 1} should be 401`);
      assert.equal(bad.headers.get("set-cookie"), null);
      const badText = await bad.text();
      assert.equal(badText.includes(wrongToken), false);
      assert.equal(badText.includes(apiToken), false);
    }
    const limited = await fetch(`${base}/viewer/login`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.10" },
      body: JSON.stringify({ token: apiToken }),
    });
    assert.equal(limited.status, 429, "4th attempt from rate-limited IP must return 429");
    const retryAfter = Number(limited.headers.get("retry-after"));
    assert.ok(Number.isFinite(retryAfter) && retryAfter >= 1, `Expected Retry-After header, got ${limited.headers.get("retry-after")}`);

    // 5c. Different IP succeeds with JSON { token } -> 200 + Path=/ HttpOnly cookie, no ticket/token in body
    const okLogin = await fetch(`${base}/viewer/login`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.20" },
      body: JSON.stringify({ token: apiToken }),
    });
    assert.equal(okLogin.status, 200);
    const setCookie = okLogin.headers.get("set-cookie") || "";
    assert.ok(setCookie.startsWith("clouddive_viewer="), `Missing clouddive_viewer cookie: ${setCookie}`);
    assert.ok(setCookie.includes("Path=/;"), `Cookie must have Path=/ : ${setCookie}`);
    assert.ok(setCookie.includes("HttpOnly"), `Cookie must be HttpOnly: ${setCookie}`);
    const okLoginRaw = await okLogin.text();
    assert.equal(okLoginRaw.includes(apiToken), false);
    assert.equal(okLoginRaw.includes("v1."), false, "Login JSON body must not leak signed ticket");
    const okLoginJson = JSON.parse(okLoginRaw);
    assert.deepEqual(okLoginJson, { ok: true, redirect: "/viewer/index.html" });

    const cookiePair = setCookie.split(";")[0];

    // 5d. Form-urlencoded POST /viewer/login returns 302 redirect to /viewer/index.html + Path=/ cookie
    const formLogin = await fetch(`${base}/viewer/login`, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "text/html",
        "x-forwarded-for": "203.0.113.21",
      },
      body: `token=${encodeURIComponent(apiToken)}`,
    });
    assert.equal(formLogin.status, 302);
    assert.equal(formLogin.headers.get("location"), "/viewer/index.html");
    assert.ok((formLogin.headers.get("set-cookie") || "").includes("Path=/;"));

    // 5e. GET / WITH cookie immediately 302 redirects to /viewer/index.html
    const rootAuthed = await fetch(`${base}/`, {
      redirect: "manual",
      headers: { cookie: cookiePair },
    });
    assert.equal(rootAuthed.status, 302);
    assert.equal(rootAuthed.headers.get("location"), "/viewer/index.html");
    assert.equal(rootAuthed.headers.get("cache-control"), "no-store");

    // 5f. Viewer cookie works on /viewer/state and NEVER authorizes Bearer-only endpoints like /status or /exec
    const vsCookie = await fetch(`${base}/viewer/state`, { headers: { cookie: cookiePair } });
    assert.equal(vsCookie.status, 200);
    const vsText = await vsCookie.text();
    assert.equal(vsText.includes(startSecret), false, "/viewer/state must redact start URL query");
    assert.equal(vsText.includes(apiToken), false);
    const vsJson = JSON.parse(vsText);
    assert.equal(vsJson.startUrlConfigured, true);
    assert.equal(vsJson.startUrlRedacted, "https://example.com/welcome");

    const bearerStatusWithCookie = await fetch(`${base}/status`, { headers: { cookie: cookiePair } });
    assert.equal(bearerStatusWithCookie.status, 401, "Bearer-only /status must NEVER accept viewer cookie");
    const bearerExecWithCookie = await fetch(`${base}/exec`, {
      method: "POST",
      headers: { cookie: cookiePair, "content-type": "application/json" },
      body: JSON.stringify({ command: "id" }),
    });
    assert.equal(bearerExecWithCookie.status, 401, "Bearer-only /exec must NEVER accept viewer cookie");

    // 5g. Bearer /status returns redacted startUrl and aligned idleTimeoutMs
    const statusOk = await fetch(`${base}/status`, { headers: { authorization: `Bearer ${apiToken}` } });
    assert.equal(statusOk.status, 200);
    const statusRaw = await statusOk.text();
    assert.equal(statusRaw.includes(startSecret), false, "/status must redact start URL query");
    assert.equal(statusRaw.includes(apiToken), false);
    const statusJson = JSON.parse(statusRaw);
    assert.equal(statusJson.startUrlConfigured, true);
    assert.equal(statusJson.startUrlRedacted, "https://example.com/welcome");
    assert.equal(statusJson.idleTimeoutMs, 7_200_000);
    assert.equal(statusJson.demoClaimArmed, false, "Custom token mode must NEVER arm demo auto-claim");

    // 5g2. POST /viewer/demo-claim returns 403 when not armed
    const unarmedClaim = await fetch(`${base}/viewer/demo-claim`, { method: "POST" });
    assert.equal(unarmedClaim.status, 403);
    assert.equal(unarmedClaim.headers.get("set-cookie"), null);
    assert.equal((await fetch(`${base}/viewer/demo-claim`, { method: "GET" })).status, 405);

    // 5h. Server logs MUST NEVER contain API token, wrong token, ticket, or start URL query secret
    assert.equal(srvLogs.includes(apiToken), false, "server logs leaked API token");
    assert.equal(srvLogs.includes(wrongToken), false, "server logs leaked wrong token");
    assert.equal(srvLogs.includes(startSecret), false, "server logs leaked start URL query");
    assert.ok(srvLogs.includes("startUrl=https://example.com/welcome"), srvLogs);
  } finally {
    srv.kill("SIGKILL");
  }

  // -------------------------------------------------------------------------
  // 5b. Demo auto-claim security boundary E2E:
  //     - Non-ephemeral + CLOUDDIVE_DEMO_CLAIM_ARMED=1 MUST stay disarmed (403)
  //     - Ephemeral + CLOUDDIVE_DEMO_CLAIM_ARMED=1: GET/HEAD probes do NOT consume claim,
  //       first POST /viewer/demo-claim succeeds once with Path=/ HttpOnly cookie,
  //       second/concurrent POST returns 403, subsequent GET / shows manual unlock form,
  //       and viewer cookie remains strictly isolated from Bearer-only routes.
  // -------------------------------------------------------------------------
  {
    const nonEphProbe = createServer();
    await new Promise((r) => nonEphProbe.listen(0, "127.0.0.1", r));
    const nonEphPort = nonEphProbe.address().port;
    await new Promise((r) => nonEphProbe.close(r));

    const nonEphSrv = spawn(process.execPath, [SERVER_SCRIPT], {
      env: {
        ...process.env,
        CLOUDDIVE_HOST: "127.0.0.1",
        CLOUDDIVE_PORT: String(nonEphPort),
        CLOUDDIVE_STATE_DIR: join(tmpRoot, "noneph-state"),
        CLOUDDIVE_RUN_DIR: join(tmpRoot, "noneph-run"),
        CLOUDDIVE_CWD: join(tmpRoot, "noneph-work"),
        CLOUDDIVE_API_TOKEN: apiToken,
        CLOUDDIVE_EPHEMERAL: "0",
        CLOUDDIVE_DEMO_CLAIM_ARMED: "1",
        CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const nonEphBase = `http://127.0.0.1:${nonEphPort}`;
    try {
      for (let i = 0; i < 40; i++) {
        try {
          if ((await fetch(`${nonEphBase}/health`)).status === 200) break;
        } catch {}
        await new Promise((r) => setTimeout(r, 80));
      }
      const st = await fetch(`${nonEphBase}/status`, { headers: { authorization: `Bearer ${apiToken}` } }).then((r) => r.json());
      assert.equal(st.ephemeral, false);
      assert.equal(st.demoClaimArmed, false, "Non-ephemeral server MUST ignore CLOUDDIVE_DEMO_CLAIM_ARMED=1");
      const cl = await fetch(`${nonEphBase}/viewer/demo-claim`, { method: "POST" });
      assert.equal(cl.status, 403);
      const html = await fetch(`${nonEphBase}/`).then((r) => r.text());
      assert.equal(html.includes('id="autoClaimBox"'), false);
    } finally {
      nonEphSrv.kill("SIGKILL");
    }

    const demoProbe = createServer();
    await new Promise((r) => demoProbe.listen(0, "127.0.0.1", r));
    const demoPort = demoProbe.address().port;
    await new Promise((r) => demoProbe.close(r));

    const demoTok = "demo-auto-claim-secret-0123456789ab";
    const demoSrv = spawn(process.execPath, [SERVER_SCRIPT], {
      env: {
        ...process.env,
        CLOUDDIVE_HOST: "127.0.0.1",
        CLOUDDIVE_PORT: String(demoPort),
        CLOUDDIVE_STATE_DIR: join(tmpRoot, "demo-state"),
        CLOUDDIVE_RUN_DIR: join(tmpRoot, "demo-run"),
        CLOUDDIVE_CWD: join(tmpRoot, "demo-work"),
        CLOUDDIVE_API_TOKEN: demoTok,
        CLOUDDIVE_EPHEMERAL: "1",
        CLOUDDIVE_DEMO_CLAIM_ARMED: "1",
        CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let demoLogs = "";
    demoSrv.stdout.on("data", (d) => (demoLogs += d.toString()));
    demoSrv.stderr.on("data", (d) => (demoLogs += d.toString()));

    const demoBase = `http://127.0.0.1:${demoPort}`;
    try {
      for (let i = 0; i < 40; i++) {
        try {
          if ((await fetch(`${demoBase}/health`)).status === 200) break;
        } catch {}
        await new Promise((r) => setTimeout(r, 80));
      }

      // Repeated HEAD / and GET / health probes MUST NOT consume the one-time demo claim!
      for (let i = 0; i < 3; i++) {
        const headRes = await fetch(`${demoBase}/`, { method: "HEAD", redirect: "manual" });
        assert.equal(headRes.status, 200);
        assert.equal(headRes.headers.get("cache-control"), "no-store");
        assert.equal(headRes.headers.get("set-cookie"), null);
        const getRes = await fetch(`${demoBase}/`, { redirect: "manual" });
        assert.equal(getRes.status, 200);
        assert.equal(getRes.headers.get("cache-control"), "no-store");
        assert.ok((getRes.headers.get("content-security-policy") || "").includes("default-src 'none'"));
        const body = await getRes.text();
        assert.ok(body.includes('id="autoClaimBox"'), "Armed GET / must render auto-claim transition");
        assert.ok(body.includes('fetch("/viewer/demo-claim"'), "Armed GET / must auto-POST /viewer/demo-claim");
        assert.equal(body.includes(demoTok), false, "Armed GET / must never leak token");
        assert.equal(/https?:\/\//i.test(body), false, "Armed GET / must have zero external links");
      }

      // /status reports demoClaimArmed: true before claim and never leaks token
      const stBeforeText = await fetch(`${demoBase}/status`, {
        headers: { authorization: `Bearer ${demoTok}` },
      }).then((r) => r.text());
      assert.equal(stBeforeText.includes(demoTok), false);
      assert.equal(JSON.parse(stBeforeText).demoClaimArmed, true);

      // Concurrent POST /viewer/demo-claim: strictly ONE succeeds (200) and ALL others fail (403)
      const [c1, c2, c3] = await Promise.all([
        fetch(`${demoBase}/viewer/demo-claim`, { method: "POST" }),
        fetch(`${demoBase}/viewer/demo-claim`, { method: "POST" }),
        fetch(`${demoBase}/viewer/demo-claim`, { method: "POST" }),
      ]);
      const statuses = [c1.status, c2.status, c3.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [200, 403, 403], `Exactly one claim must succeed, got ${statuses}`);

      const winner = [c1, c2, c3].find((r) => r.status === 200);
      const losers = [c1, c2, c3].filter((r) => r.status !== 200);
      for (const l of losers) {
        assert.equal(l.headers.get("set-cookie"), null);
        const lj = await l.json();
        assert.equal(lj.ok, false);
        assert.equal(lj.error, "demo auto-claim is not available");
      }

      const claimCookie = winner.headers.get("set-cookie") || "";
      assert.ok(claimCookie.startsWith("clouddive_viewer="));
      assert.ok(claimCookie.includes("Path=/;"));
      assert.ok(claimCookie.includes("HttpOnly"));
      const winnerRaw = await winner.text();
      assert.equal(winnerRaw.includes(demoTok), false);
      assert.equal(winnerRaw.includes("v1."), false);
      assert.deepEqual(JSON.parse(winnerRaw), { ok: true, redirect: "/viewer/index.html" });

      const claimCookiePair = claimCookie.split(";")[0];

      // After claim: /viewer/state reports demoClaimArmed: false, GET / with cookie 302s,
      // GET / without cookie shows manual unlock card, and cookie cannot hit Bearer-only routes
      const vsAfter = await fetch(`${demoBase}/viewer/state`, { headers: { cookie: claimCookiePair } }).then((r) => r.json());
      assert.equal(vsAfter.ok, true);
      assert.equal(vsAfter.demoClaimArmed, false);

      const stAfter = await fetch(`${demoBase}/status`, { headers: { authorization: `Bearer ${demoTok}` } }).then((r) => r.json());
      assert.equal(stAfter.demoClaimArmed, false);

      const rootWithCookie = await fetch(`${demoBase}/`, { redirect: "manual", headers: { cookie: claimCookiePair } });
      assert.equal(rootWithCookie.status, 302);
      assert.equal(rootWithCookie.headers.get("location"), "/viewer/index.html");

      const rootWithoutCookie = await fetch(`${demoBase}/`, { redirect: "manual" });
      assert.equal(rootWithoutCookie.status, 200);
      const afterHtml = await rootWithoutCookie.text();
      assert.equal(afterHtml.includes('id="autoClaimBox"'), false, "Disarmed GET / must show manual unlock card");
      assert.ok(afterHtml.includes('id="unlockForm"'));

      assert.equal((await fetch(`${demoBase}/status`, { headers: { cookie: claimCookiePair } })).status, 401);
      assert.equal(demoLogs.includes(demoTok), false);
    } finally {
      demoSrv.kill("SIGKILL");
    }
  }

  // -------------------------------------------------------------------------
  // 6. boot.sh proxy base sanitization & desktop-session.sh DESK_START_URL audit
  // -------------------------------------------------------------------------
  const bootSrc = readFileSync(BOOT_SCRIPT, "utf8");
  assert.ok(bootSrc.includes('export CLOUDDIVE_PORT="$PORT"'));
  assert.ok(bootSrc.includes('_proxy_base="${_proxy_base%%\\?*}"'));
  assert.ok(bootSrc.includes('_proxy_base="${_proxy_base%/}/"'));

  const proxySanitizeTest = spawnSync(
    "bash",
    [
      "-euo",
      "pipefail",
      "-c",
      `
      PORT="8686"
      CNB_VSCODE_PROXY_URI="https://cnb-bid-{{port}}.cnb.run/?ticket=SecretTicket123#frag"
      _proxy_base="\${CNB_VSCODE_PROXY_URI//\\{\\{port\\}\\}/\${PORT}}"
      _proxy_base="\${_proxy_base%%\\?*}"
      _proxy_base="\${_proxy_base%%#*}"
      _proxy_base="\${_proxy_base%/}/"
      printf '%s' "\$_proxy_base"
      `,
    ],
    { encoding: "utf8" },
  );
  assert.equal(proxySanitizeTest.status, 0, proxySanitizeTest.stderr);
  assert.equal(proxySanitizeTest.stdout, "https://cnb-bid-8686.cnb.run/");

  const sessionSrc = readFileSync(SESSION_SCRIPT, "utf8");
  assert.ok(sessionSrc.includes("DESK_START_URL)"));
  assert.ok(sessionSrc.includes('chrome_args+=("$DESK_START_URL")'));

  console.log(
    "PASS test_web_triggers_and_unlock.mjs (duration/keep-alive alignment, startUrl validation/redaction, auto provider normalization, &clouddive_imports anchor patch, GET / unlock + POST /viewer/login + one-time POST /viewer/demo-claim safety boundary E2E, boot.sh/session audit)",
  );
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
