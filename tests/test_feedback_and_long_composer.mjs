import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_CNB_FEEDBACK_REPO,
  DEFAULT_GITHUB_FEEDBACK_REPO,
  buildFeedbackIssueBody,
  buildFeedbackPrefillUrl,
  createFeedbackController,
  deriveFeedbackTitle,
  deriveRepoFromImage,
  draftFeedbackWithAi,
  redactFeedbackText,
  resolveFeedbackTarget,
} from "../runtime/feedback.mjs";
import { createChatSecretsManager } from "../runtime/chat-secrets.mjs";
import {
  MAX_CHAT_INPUT_CHARS,
  computeChatInputHeight,
  formatChatInputCounter,
  formatChatLinkDisplay,
  shouldCollapseLongUserMessage,
  shouldSendChatOnKeydown,
} from "../runtime/viewer-chat.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

test("resolveFeedbackTarget routes CNB to CNB repo, GitHub to GitHub repo, and supports fork image & env overrides", () => {
  const cnbTarget = resolveFeedbackTarget({
    env: { CNB_BUILD_ID: "cnb-123", CNB_REPO_SLUG: "alice/clouddive-bot1", CNB_TOKEN: "tok-cnb" },
  });
  assert.equal(cnbTarget.platform, "cnb");
  assert.equal(cnbTarget.repo, DEFAULT_CNB_FEEDBACK_REPO);
  assert.equal(cnbTarget.configurablePlatform, false);
  assert.equal(cnbTarget.canAutoCreate, true);

  const ghTarget = resolveFeedbackTarget({
    env: { CODESPACES: "true", GITHUB_REPOSITORY: "alice/clouddive-bot1", GITHUB_TOKEN: "tok-gh" },
  });
  assert.equal(ghTarget.platform, "github");
  assert.equal(ghTarget.repo, DEFAULT_GITHUB_FEEDBACK_REPO);
  assert.equal(ghTarget.configurablePlatform, false);
  assert.equal(ghTarget.canAutoCreate, true);

  const cnbFork = resolveFeedbackTarget({
    env: {
      CNB_BUILD_ID: "cnb-123",
      CLOUDDIVE_IMAGE: "docker.cnb.cool/my-org/clouddive:latest",
    },
  });
  assert.equal(cnbFork.repo, "my-org/clouddive");

  const ghFork = resolveFeedbackTarget({
    env: {
      CODESPACES: "true",
      CLOUDDIVE_IMAGE: "ghcr.io/my-user/clouddive:sha123",
    },
  });
  assert.equal(ghFork.repo, "my-user/clouddive");

  // Private runtime repo images (clouddive-*) must not hijack feedback repo
  assert.equal(deriveRepoFromImage("docker.cnb.cool/my-org/clouddive-cindy:latest", "cnb"), "");
  assert.equal(deriveRepoFromImage("ghcr.io/yuwengueen/clouddive:latest", "github"), DEFAULT_GITHUB_FEEDBACK_REPO);

  const explicit = resolveFeedbackTarget({
    env: { CLOUDDIVE_BACKEND: "cnb", CLOUDDIVE_FEEDBACK_REPO: "https://cnb.cool/custom/repo.git" },
  });
  assert.equal(explicit.repo, "custom/repo");

  // Local Docker allows switching platform
  const localGh = resolveFeedbackTarget({ env: {}, preferredPlatform: "github" });
  assert.equal(localGh.configurablePlatform, true);
  assert.equal(localGh.platform, "github");
  assert.equal(localGh.repo, DEFAULT_GITHUB_FEEDBACK_REPO);
});

test("feedback formatting redacts secrets and private runtime repos while generating clean title and prefill URL", () => {
  const title = deriveFeedbackTitle("", "- 支持自定义字体持久化\n第二行详细说明", "feature");
  assert.equal(title, "[Feature] 支持自定义字体持久化");

  const redacted = redactFeedbackText(
    "repo=org/clouddive-private-bot token=super-secret-token-xyz pat=ghp_1234567890abcdef12345678 ticket=v1.999.abc_DEF-1",
    { secrets: ["super-secret-token-xyz"], privateRepos: ["org/clouddive-private-bot"] },
  );
  assert.equal(redacted.includes("super-secret-token-xyz"), false);
  assert.equal(redacted.includes("ghp_1234567890"), false);
  assert.equal(redacted.includes("v1.999.abc_DEF-1"), false);
  assert.equal(redacted.includes("org/clouddive-private-bot"), false);
  assert.match(redacted, /\[private-runtime-repo\]/);

  const body = buildFeedbackIssueBody({
    type: "bug",
    description: "在 org/clouddive-private-bot 上粘贴长文本时输入框太矮",
    includeEnv: true,
    envMeta: { version: "1.0.0", imageSha: "abcdef12", backend: "cnb", displayBackend: "xtigervnc", resolution: "1280x800", ephemeral: false },
    platform: "cnb",
    privateRepos: ["org/clouddive-private-bot"],
  });
  assert.match(body, /### 问题描述/);
  assert.match(body, /### 运行环境（已脱敏）/);
  assert.equal(body.includes("org/clouddive-private-bot"), false);

  const ghUrl = buildFeedbackPrefillUrl({
    platform: "github",
    repo: DEFAULT_GITHUB_FEEDBACK_REPO,
    title: "[Bug] 长文本太矮",
    body: "内容",
    labels: ["bug"],
  });
  assert.ok(ghUrl.startsWith("https://github.com/yuwenGueen/clouddive/issues/new?"));
  assert.match(ghUrl, /labels=bug/);

  const cnbUrl = buildFeedbackPrefillUrl({
    platform: "cnb",
    repo: DEFAULT_CNB_FEEDBACK_REPO,
    title: "[Feature] 测试",
    body: "A".repeat(12_000),
  });
  assert.ok(cnbUrl.startsWith("https://cnb.cool/yuwen-gueen/clouddive/-/issues/new?"));
  assert.ok(cnbUrl.length <= 6000, `prefill URL must stay bounded, got ${cnbUrl.length}`);
});

test("createFeedbackController retries without labels on CNB 403, enforces rate limit, and degrades cleanly on missing token", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, headers: init.headers, body, redirect: init.redirect });
    if (calls.length === 1 && body.labels) {
      return new Response(JSON.stringify({ errmsg: "labels require Reporter role" }), { status: 403 });
    }
    return new Response(JSON.stringify({ number: "42", title: body.title }), { status: 201 });
  };

  let fakeNow = 1_000_000;
  const ctrl = createFeedbackController({
    env: {
      CNB_BUILD_ID: "cnb-1",
      CNB_REPO_SLUG: "yuwen-gueen/clouddive-cindy-bot",
      CNB_TOKEN: "cnb-secret-token-123456",
    },
    getEnvMeta: () => ({ version: "1.0.0", imageSha: "9ffde69", displayBackend: "xtigervnc", resolution: "1280x800" }),
    fetchImpl,
    now: () => fakeNow,
  });

  const res = await ctrl.submit({
    type: "feature",
    body: "请帮我支持在 yuwen-gueen/clouddive-cindy-bot 里自动建反馈 Issue（不要泄露 cnb-secret-token-123456）",
  });
  assert.equal(res.ok, true);
  assert.equal(res.created, true);
  assert.equal(res.platform, "cnb");
  assert.equal(res.repo, DEFAULT_CNB_FEEDBACK_REPO);
  assert.equal(res.number, "42");
  assert.equal(res.url, "https://cnb.cool/yuwen-gueen/clouddive/-/issues/42");
  assert.equal(res.labelsApplied, false);
  assert.equal(calls.length, 2, "should retry once without labels after 403");
  assert.equal(calls[0].headers.accept, "application/vnd.cnb.api+json", "CNB strictly requires a single Accept media type");
  assert.equal(calls[0].headers["content-type"], "application/json");
  assert.equal(calls[0].redirect, "error");
  assert.equal("labels" in calls[1].body, false);
  assert.equal(calls[1].body.body.includes("cnb-secret-token-123456"), false);
  assert.equal(calls[1].body.body.includes("yuwen-gueen/clouddive-cindy-bot"), false);

  // Rate limit kicks in after 5 creates within 10 minutes
  for (let i = 0; i < 4; i += 1) {
    fakeNow += 1000;
    const more = await ctrl.submit({ type: "ux", title: `优化 ${i}`, body: `详情 ${i}` });
    assert.equal(more.created, true);
  }
  await assert.rejects(
    () => ctrl.submit({ type: "ux", title: "第 6 条", body: "超频" }),
    (err) => err.statusCode === 429,
  );

  // Missing token falls back cleanly to prefill URL
  const noTokCtrl = createFeedbackController({
    env: { CODESPACES: "true", GITHUB_REPOSITORY: "alice/clouddive-bot" },
  });
  const fb = await noTokCtrl.submit({ type: "bug", body: "按钮点击无响应" });
  assert.equal(fb.ok, true);
  assert.equal(fb.created, false);
  assert.equal(fb.fallback, true);
  assert.equal(fb.platform, "github");
  assert.ok(fb.fallbackUrl.startsWith("https://github.com/yuwenGueen/clouddive/issues/new?"));
});

test("draftFeedbackWithAi structures raw text via JSON and CNB SSE responses", async () => {
  const secrets = createChatSecretsManager({
    env: {
      OPENAI_API_KEY: "sk-draft-test-key",
      CLOUDDIVE_CHAT_PROVIDER: "openai",
      CLOUDDIVE_CHAT_MODEL: "gpt-4o-mini",
    },
  });
  const drafted = await draftFeedbackWithAi({
    rawText: "长输入框太矮了看不过来，想自动变高",
    type: "ux",
    chatSecrets: secrets,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  type: "ux",
                  title: "对话框输入内容较多时支持自动增高与大框展开",
                  body: "### 背景\n输入多行内容时受限于两行高度。\n\n### 期望\n支持自动增高与一键展开大输入框。",
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });
  assert.equal(drafted.ok, true);
  assert.equal(drafted.type, "ux");
  assert.equal(drafted.title, "[UX] 对话框输入内容较多时支持自动增高与大框展开");
  assert.match(drafted.body, /### 背景/);
});

test("long-input chat composer helpers handle auto-grow, expanded mode, counter, and long user message collapse", () => {
  // Auto-grow clamps nicely
  assert.deepEqual(computeChatInputHeight({ scrollHeight: 40, minHeight: 52, maxHeight: 220 }), {
    height: 52,
    overflowY: "hidden",
  });
  assert.deepEqual(computeChatInputHeight({ scrollHeight: 150, minHeight: 52, maxHeight: 220 }), {
    height: 150,
    overflowY: "hidden",
  });
  assert.deepEqual(computeChatInputHeight({ scrollHeight: 360, minHeight: 52, maxHeight: 220 }), {
    height: 220,
    overflowY: "auto",
  });

  // Manual height & expanded mode
  assert.deepEqual(computeChatInputHeight({ scrollHeight: 80, minHeight: 52, maxHeight: 400, manualHeight: 180 }), {
    height: 180,
    overflowY: "hidden",
  });
  assert.deepEqual(computeChatInputHeight({ scrollHeight: 90, minHeight: 52, maxHeight: 420, expanded: true, expandedHeight: 300 }), {
    height: 300,
    overflowY: "hidden",
  });

  // Character counter thresholds
  assert.equal(formatChatInputCounter("你好").visible, false);
  const multiLine = formatChatInputCounter("a\nb\nc\nd");
  assert.equal(multiLine.visible, true);
  assert.equal(multiLine.tone, "normal");
  assert.match(multiLine.text, /4 行/);

  const warn = formatChatInputCounter("x".repeat(25_000));
  assert.equal(warn.tone, "warn");
  assert.equal(warn.overLimit, false);

  const over = formatChatInputCounter("x".repeat(MAX_CHAT_INPUT_CHARS + 5));
  assert.equal(over.tone, "err");
  assert.equal(over.overLimit, true);

  // Long user message collapse threshold
  assert.equal(shouldCollapseLongUserMessage("短消息"), false);
  assert.equal(shouldCollapseLongUserMessage("a".repeat(650)), true);
  assert.equal(shouldCollapseLongUserMessage(Array(12).fill("line").join("\n")), true);

  // Keydown behavior: normal vs expanded mode
  assert.equal(shouldSendChatOnKeydown({ key: "Enter", expanded: false }), true);
  assert.equal(shouldSendChatOnKeydown({ key: "Enter", shiftKey: true, expanded: false }), false);
  assert.equal(shouldSendChatOnKeydown({ key: "Enter", isComposing: true, expanded: false }), false);
  assert.equal(shouldSendChatOnKeydown({ key: "Enter", expanded: true }), false);
  assert.equal(shouldSendChatOnKeydown({ key: "Enter", metaKey: true, expanded: true }), true);
  assert.equal(shouldSendChatOnKeydown({ key: "Enter", ctrlKey: true, expanded: true }), true);

  // Long bare URL compaction vs preserving short URLs & custom labels
  assert.deepEqual(
    formatChatLinkDisplay("12306 官网", "https://www.12306.cn/very/long/path?a=1&b=2&c=3&d=4&e=5&f=6"),
    { text: "12306 官网", compacted: false },
  );
  assert.deepEqual(
    formatChatLinkDisplay("https://kyfw.12306.cn/otn/resources/login.html", "https://kyfw.12306.cn/otn/resources/login.html"),
    { text: "https://kyfw.12306.cn/otn/resources/login.html", compacted: false },
  );
  const longCnbIssue =
    "https://cnb.cool/yuwen-gueen/clouddive/-/issues/new?title=%5BTEST%5D&body=" + "A".repeat(400);
  assert.deepEqual(formatChatLinkDisplay(longCnbIssue, longCnbIssue), {
    text: "cnb.cool/yuwen-gueen/clouddive · 新建 Issue",
    compacted: true,
  });
  const longGhIssue =
    "https://github.com/yuwenGueen/clouddive/issues/new?title=bug&body=" + "B".repeat(400);
  assert.deepEqual(formatChatLinkDisplay(longGhIssue, longGhIssue), {
    text: "github.com/yuwenGueen/clouddive · 新建 Issue",
    compacted: true,
  });
  const longGeneric =
    "https://www.example.com/docs/very/deep/nested/section/page?token=abc&ref=1234567890&utm_source=test";
  const compactedGeneric = formatChatLinkDisplay(longGeneric, longGeneric);
  assert.equal(compactedGeneric.compacted, true);
  assert.ok(compactedGeneric.text.startsWith("example.com/"));
  assert.ok(compactedGeneric.text.length <= 52);
});

async function startFeedbackServerTest(extraEnv, mockHandler) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cd-fb-e2e-"));
  const stateDir = path.join(tmpDir, "state");
  const runDir = path.join(tmpDir, "run");
  const workDir = path.join(tmpDir, "workspace");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "ready"), "");

  const mockSrv = http.createServer(mockHandler);
  await new Promise((r) => mockSrv.listen(0, "127.0.0.1", r));
  const mockPort = mockSrv.address().port;

  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const srvPort = probe.address().port;
  await new Promise((r) => probe.close(r));

  const apiToken = "fb-e2e-api-token-0123456789abcdef";
  const child = spawn(process.execPath, [path.join(REPO_ROOT, "runtime", "server.mjs")], {
    env: {
      PATH: process.env.PATH,
      HOME: tmpDir,
      CLOUDDIVE_HOST: "127.0.0.1",
      CLOUDDIVE_PORT: String(srvPort),
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_RUN_DIR: runDir,
      CLOUDDIVE_CWD: workDir,
      CLOUDDIVE_SESSION_SCRIPT: path.join(tmpDir, "no-session.sh"),
      CLOUDDIVE_API_TOKEN: apiToken,
      CLOUDDIVE_EPHEMERAL: "1",
      CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
      CLOUDDIVE_AUTO_OVERLAY: "0",
      CLOUDDIVE_CLIPBOARD_POLL_MS: "0",
      ...extraEnv(mockPort),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const baseUrl = `http://127.0.0.1:${srvPort}`;
  for (let i = 0; i < 60; i += 1) {
    try {
      if ((await fetch(`${baseUrl}/health`)).status === 200) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }

  const ticketJson = await fetch(`${baseUrl}/viewer-ticket`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
  }).then((r) => r.json());
  const redir = await fetch(`${baseUrl}/viewer?ticket=${encodeURIComponent(ticketJson.ticket)}`, { redirect: "manual" });
  const cookieHeader = (redir.headers.get("set-cookie") || "").split(";")[0];

  const cleanup = async () => {
    child.kill("SIGKILL");
    await new Promise((r) => mockSrv.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  return { baseUrl, apiToken, cookieHeader, cleanup };
}

test("server.mjs E2E: CNB backend routes /viewer/feedback & Chat feedback tool to CNB repo and blocks /viewer/feedback.mjs", async () => {
  const cnbRequests = [];
  const srv = await startFeedbackServerTest(
    (mockPort) => ({
      CNB_BUILD_ID: "cnb-test-1",
      CNB_REPO_SLUG: "yuwen-gueen/clouddive-cindy-test",
      CNB_TOKEN: "cnb-e2e-token-999999",
      CNB_API_ENDPOINT: `http://127.0.0.1:${mockPort}`,
      CLOUDDIVE_CHAT_PROVIDER: "openai",
      CLOUDDIVE_CHAT_BASE_URL: `http://127.0.0.1:${mockPort}/v1`,
      CLOUDDIVE_CHAT_MODEL: "gpt-4o-mini",
      OPENAI_API_KEY: "sk-chat-e2e-key",
    }),
    (req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c.toString("utf8")));
      req.on("end", () => {
        const body = raw ? JSON.parse(raw) : {};
        if (req.url === "/yuwen-gueen/clouddive/-/issues") {
          cnbRequests.push({ url: req.url, auth: req.headers.authorization, body });
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ number: String(100 + cnbRequests.length), title: body.title }));
          return;
        }
        if (req.url === "/v1/chat/completions") {
          const hasToolMsg = Array.isArray(body.messages) && body.messages.some((m) => m.role === "tool");
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
          if (!hasToolMsg) {
            res.write(
              'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"fb_tc_1","type":"function","function":{"name":"feedback","arguments":"{\\"action\\":\\"create\\",\\"type\\":\\"feature\\",\\"title\\":\\"支持反馈自动建单\\",\\"body\\":\\"用户希望一键建 CNB Issue\\"}"}}]}}]}\n\n',
            );
          } else {
            const tm = body.messages.find((m) => m.role === "tool");
            const parsed = JSON.parse(tm.content);
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `已创建：${parsed.url}` } }] })}\n\n`);
          }
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });
    },
  );

  try {
    // Unauthenticated routes must return 401
    assert.equal((await fetch(`${srv.baseUrl}/viewer/feedback/meta`)).status, 401);
    assert.equal((await fetch(`${srv.baseUrl}/viewer/feedback`, { method: "POST", body: "{}" })).status, 401);
    // Server-only feedback.mjs must NEVER be exposed under /viewer/ (neither via cookie nor Bearer)
    assert.equal((await fetch(`${srv.baseUrl}/viewer/feedback.mjs`, { headers: { cookie: srv.cookieHeader } })).status, 401);
    assert.equal(
      (await fetch(`${srv.baseUrl}/viewer/feedback.mjs`, { headers: { authorization: `Bearer ${srv.apiToken}` } })).status,
      404,
    );

    // 1. Meta reports CNB repo without leaking tokens
    const meta = await fetch(`${srv.baseUrl}/viewer/feedback/meta`, {
      headers: { cookie: srv.cookieHeader },
    }).then((r) => r.json());
    assert.equal(meta.ok, true);
    assert.equal(meta.platform, "cnb");
    assert.equal(meta.repo, DEFAULT_CNB_FEEDBACK_REPO);
    assert.equal(JSON.stringify(meta).includes("cnb-e2e-token-999999"), false);

    // 2. Direct Viewer submission creates CNB Issue
    const sub = await fetch(`${srv.baseUrl}/viewer/feedback`, {
      method: "POST",
      headers: { cookie: srv.cookieHeader, "content-type": "application/json" },
      body: JSON.stringify({ type: "ux", body: "优化长文本输入框" }),
    }).then((r) => r.json());
    assert.equal(sub.ok, true);
    assert.equal(sub.created, true);
    assert.equal(sub.number, "101");
    assert.equal(sub.url, "https://cnb.cool/yuwen-gueen/clouddive/-/issues/101");

    // 3. Chat AI feedback tool creates CNB Issue automatically
    const chatSse = await fetch(`${srv.baseUrl}/viewer/chat/send`, {
      method: "POST",
      headers: { cookie: srv.cookieHeader, "content-type": "application/json" },
      body: JSON.stringify({ message: "帮我提个需求 Issue：支持反馈自动建单" }),
    }).then((r) => r.text());
    assert.match(chatSse, /https:\/\/cnb\.cool\/yuwen-gueen\/clouddive\/-\/issues\/102/);
    assert.equal(cnbRequests.length, 2);
  } finally {
    await srv.cleanup();
  }
});

test("server.mjs E2E: GitHub backend routes /viewer/feedback to GitHub repo", async () => {
  const ghRequests = [];
  const srv = await startFeedbackServerTest(
    (mockPort) => ({
      CODESPACES: "true",
      GITHUB_REPOSITORY: "yuwenGueen/clouddive-bot-gh",
      GITHUB_TOKEN: "ghp_e2e_secret_token_9876543210",
      CLOUDDIVE_GITHUB_API_ENDPOINT: `http://127.0.0.1:${mockPort}`,
    }),
    (req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c.toString("utf8")));
      req.on("end", () => {
        const body = raw ? JSON.parse(raw) : {};
        if (req.url === "/repos/yuwenGueen/clouddive/issues") {
          ghRequests.push({ url: req.url, auth: req.headers.authorization, body });
          res.writeHead(201, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              number: 88,
              html_url: "https://github.com/yuwenGueen/clouddive/issues/88",
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });
    },
  );

  try {
    const meta = await fetch(`${srv.baseUrl}/viewer/feedback/meta`, {
      headers: { cookie: srv.cookieHeader },
    }).then((r) => r.json());
    assert.equal(meta.platform, "github");
    assert.equal(meta.repo, DEFAULT_GITHUB_FEEDBACK_REPO);

    const sub = await fetch(`${srv.baseUrl}/viewer/feedback`, {
      method: "POST",
      headers: { cookie: srv.cookieHeader, "content-type": "application/json" },
      body: JSON.stringify({ type: "bug", title: "Codespaces 测试", body: "描述信息" }),
    }).then((r) => r.json());
    assert.equal(sub.ok, true);
    assert.equal(sub.created, true);
    assert.equal(sub.platform, "github");
    assert.equal(sub.url, "https://github.com/yuwenGueen/clouddive/issues/88");
    assert.equal(ghRequests.length, 1);
    assert.equal(ghRequests[0].body.body.includes("ghp_e2e_secret_token"), false);
  } finally {
    await srv.cleanup();
  }
});

test("viewer.html, viewer-chat.mjs, and viewer-drawer.mjs wire feedback & long composer with zero innerHTML", () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, "runtime", "viewer.html"), "utf8");
  const chatSrc = fs.readFileSync(path.join(REPO_ROOT, "runtime", "viewer-chat.mjs"), "utf8");
  const drawerSrc = fs.readFileSync(path.join(REPO_ROOT, "runtime", "viewer-drawer.mjs"), "utf8");

  for (const [name, src] of [
    ["viewer.html", html],
    ["viewer-chat.mjs", chatSrc],
    ["viewer-drawer.mjs", drawerSrc],
  ]) {
    assert.equal(src.includes("innerHTML"), false, `${name} must never use innerHTML`);
  }

  assert.match(html, /id="feedbackBtn"/);
  assert.match(html, /id="drawerFeedbackBtn"/);
  assert.match(html, /id="feedbackBackdrop"/);
  assert.match(html, /id="chatComposerResizer"/);
  assert.match(html, /id="chatExpandBtn"/);
  assert.match(html, /id="chatCharCounter"/);
  assert.match(chatSrc, /computeChatInputHeight/);
  assert.match(chatSrc, /shouldCollapseLongUserMessage/);
  assert.match(drawerSrc, /openFeedbackModal/);
  assert.match(drawerSrc, /\.\/feedback\/draft/);
});
