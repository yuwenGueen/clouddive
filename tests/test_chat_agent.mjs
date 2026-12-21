#!/usr/bin/env node
// Comprehensive unit & integration tests for CloudDive AI Chat:
//   1. runtime/chat-secrets.mjs: 3-tier priority, key masking, persistenceCapabilities (CNB/GitHub/ephemeral/local),
//      CNB private repo 403 gate (public & check failure refused), lossless YAML merge, lossless .cnb.yml imports
//      (single string / flow list / block list / missing), and real bare-git CNB independent & shared push + cleanup
//   2. runtime/chat-agent.mjs: streaming SSE multi-step ReAct loop (web_search/browser/exec), attachScreen multimodal
//      + vision-unsupported friendly error, maxIterations hard cap, AbortController abort, handoff 409/125 halt,
//      bounded 40-msg history trimming (no orphaned tool messages) & clearHistory
//   3. runtime/viewer-chat.mjs: pure SSE/Markdown/tool-badge helpers & strict zero-innerHTML XSS guard
//   4. runtime/server.mjs end-to-end: /viewer/chat/* cookie auth, Bearer /chat/config hot-push, /viewer/chat/send
//      live streaming ReAct with real /exec secret stripping, history restore, clear & packaging audit

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildChatCompletionsUrl,
  createChatAgent,
  isVisionUnsupportedError,
  trimLlmHistory,
} from "../runtime/chat-agent.mjs";
import {
  CHAT_PROVIDER_ORDER,
  ChatSecretError,
  createChatSecretsManager,
  extractCnbYmlImports,
  maskApiKey,
  mergeChatSecretsYaml,
  patchCnbYmlImports,
  verifyCnbPrivateRepo,
} from "../runtime/chat-secrets.mjs";
import { formatToolBadgeLabel, parseSseChunk, tokenizeChatMarkdown } from "../runtime/viewer-chat.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SERVER_SCRIPT = join(ROOT, "runtime", "server.mjs");

const tmpRoot = mkdtempSync(join(tmpdir(), "clouddive-chat-test-"));

function runGit(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function initBareRepoWithFile(bareDir, branch, files) {
  mkdirSync(bareDir, { recursive: true });
  runGit(["init", "--bare", bareDir]);
  const seed = mkdtempSync(join(tmpRoot, "seed-"));
  try {
    runGit(["init"], seed);
    runGit(["checkout", "-B", branch], seed);
    for (const [rel, content] of Object.entries(files)) {
      const full = join(seed, rel);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, content, "utf8");
    }
    runGit(["add", "."], seed);
    runGit(
      ["-c", "commit.gpgsign=false", "-c", "user.name=Test", "-c", "user.email=test@example.local", "commit", "-m", "seed"],
      seed,
    );
    runGit(["remote", "add", "origin", bareDir], seed);
    runGit(["push", "-u", "origin", branch], seed);
  } finally {
    rmSync(seed, { recursive: true, force: true });
  }
}

function readFileFromBareRepo(bareDir, branch, relPath) {
  return runGit(["--git-dir", bareDir, "show", `${branch}:${relPath}`]);
}

try {
  // -------------------------------------------------------------------------
  // 1. chat-secrets.mjs: 3-tier priority, masking & persistenceCapabilities
  // -------------------------------------------------------------------------
  assert.equal(CHAT_PROVIDER_ORDER.length, 8);
  assert.equal(maskApiKey(""), "");
  assert.equal(maskApiKey("abc"), "****");
  assert.equal(maskApiKey("123456"), "****56");
  assert.equal(maskApiKey("sk-secret-key-98761234"), "****1234");

  // Priority 3: external generic LLM key auto-discovery
  {
    const dsKey = "sk-deepseek-env-secret-5566";
    const mgr = createChatSecretsManager({ env: { DEEPSEEK_API_KEY: dsKey } });
    const pub = mgr.getPublicConfig();
    assert.equal(pub.configured, true);
    assert.equal(pub.provider, "deepseek");
    assert.equal(pub.model, "deepseek-chat");
    assert.equal(pub.source, "provider_env");
    assert.equal(pub.apiKeyMask, "****5566");
    assert.equal(JSON.stringify(pub).includes(dsKey), false, "Public config must NEVER expose plaintext key");
  }

  // Ark key without model reports needsModel: true until model is provided
  {
    const arkKey = "ark-secret-token-7788";
    const mgr = createChatSecretsManager({ env: { ARK_API_KEY: arkKey } });
    const pub = mgr.getPublicConfig();
    assert.equal(pub.provider, "ark");
    assert.equal(pub.configured, false);
    assert.equal(pub.needsModel, true);
    assert.equal(pub.apiKeyMask, "****7788");
    await mgr.updateConfig({ provider: "ark", model: "ep-20260101-demo", persistMode: "memory" });
    const pub2 = mgr.getPublicConfig();
    assert.equal(pub2.configured, true);
    assert.equal(pub2.model, "ep-20260101-demo");
    assert.equal(pub2.apiKeyMask, "****7788");
    assert.equal(mgr.getResolvedConfig().apiKey, arkKey, "Updating model with blank apiKey must preserve existing key");
  }

  // Priority 2 (CLOUDDIVE_CHAT_*) > Priority 3 (DASHSCOPE_API_KEY), and Priority 1 (memory) > Priority 2
  {
    const envQwen = "sk-dashscope-generic-1111";
    const chatKey = "sk-chat-dedicated-2222";
    const memKey = "sk-memory-override-3333";
    const mgr = createChatSecretsManager({
      env: {
        DASHSCOPE_API_KEY: envQwen,
        CLOUDDIVE_CHAT_PROVIDER: "openai",
        CLOUDDIVE_CHAT_API_KEY: chatKey,
        CLOUDDIVE_CHAT_MODEL: "gpt-4o",
      },
    });
    const p2 = mgr.getPublicConfig();
    assert.equal(p2.provider, "openai");
    assert.equal(p2.model, "gpt-4o");
    assert.equal(p2.source, "chat_env");
    assert.equal(p2.apiKeyMask, "****2222");

    await mgr.updateConfig({
      provider: "zhipu",
      model: "glm-4-plus",
      apiKey: memKey,
      persistMode: "memory",
    });
    const p1 = mgr.getPublicConfig();
    assert.equal(p1.provider, "zhipu");
    assert.equal(p1.source, "memory");
    assert.equal(p1.hasMemoryOverride, true);
    assert.equal(p1.apiKeyMask, "****3333");
    assert.equal(JSON.stringify(p1).includes(memKey), false);

    // Clearing memory override falls back cleanly to CLOUDDIVE_CHAT_*
    mgr.clearMemoryOverride();
    const pBack = mgr.getPublicConfig();
    assert.equal(pBack.provider, "openai");
    assert.equal(pBack.source, "chat_env");
    assert.equal(pBack.hasMemoryOverride, false);
    assert.equal(pBack.apiKeyMask, "****2222");
  }

  // Persistence capabilities for GitHub, Ephemeral, Local Docker, and CNB
  {
    const ghCaps = createChatSecretsManager({
      env: { CODESPACES: "true", GITHUB_REPOSITORY: "alice/desk" },
    }).getPersistenceCapabilities();
    assert.equal(ghCaps.canPersistCnb, false);
    assert.equal(ghCaps.backend, "github");
    assert.match(ghCaps.reason, /clouddive chat setup/);

    const ephCaps = createChatSecretsManager({
      env: { CLOUDDIVE_EPHEMERAL: "1", CNB_TOKEN: "tok", CNB_REPO_SLUG: "org/desk" },
    }).getPersistenceCapabilities();
    assert.equal(ephCaps.canPersistCnb, false);
    assert.match(ephCaps.reason, /\.env/);

    const localCaps = createChatSecretsManager({ env: {} }).getPersistenceCapabilities();
    assert.equal(localCaps.canPersistCnb, false);
    assert.match(localCaps.reason, /\.env/);

    const cnbCaps = createChatSecretsManager({
      env: { CNB_TOKEN: "tok-cnb", CNB_REPO_SLUG: "acme/desk-alpha" },
    }).getPersistenceCapabilities();
    assert.equal(cnbCaps.canPersistCnb, true);
    assert.equal(cnbCaps.defaultIndependentRepo, "acme/secrets");
    assert.equal(cnbCaps.defaultIndependentFile, "clouddive-chat-desk-alpha.yml");
  }

  // -------------------------------------------------------------------------
  // 2. Lossless YAML merge & .cnb.yml imports patching (string / flow / block)
  // -------------------------------------------------------------------------
  {
    const origShared = [
      "# Shared team secrets",
      'allow_slugs: ["acme/*"]',
      'CLOUDDIVE_API_TOKEN: "keep-api-token"',
      'CLOUDDIVE_ARCHIVE_KEY: "keep-archive-key"',
      'DASHSCOPE_API_KEY: "keep-dashscope-key"',
      'CLOUDDIVE_CHAT_MODEL: "old-model"',
      'CLOUDDIVE_CHAT_VISION_MODEL: "old-vl"',
      "",
    ].join("\n");
    const merged = mergeChatSecretsYaml(
      origShared,
      {
        CLOUDDIVE_CHAT_PROVIDER: "qwen",
        CLOUDDIVE_CHAT_MODEL: "qwen-max",
        CLOUDDIVE_CHAT_VISION_MODEL: null,
        CLOUDDIVE_CHAT_API_KEY: "sk-new-chat-key",
      },
      { allowSlug: "acme/desk-1", isNewFile: false },
    );
    assert.equal(merged.changed, true);
    assert.ok(merged.content.includes("# Shared team secrets"));
    assert.ok(merged.content.includes('allow_slugs: ["acme/*"]'), "Wildcard allow_slugs must stay untouched");
    assert.ok(merged.content.includes('CLOUDDIVE_API_TOKEN: "keep-api-token"'));
    assert.ok(merged.content.includes('DASHSCOPE_API_KEY: "keep-dashscope-key"'));
    assert.ok(merged.content.includes('CLOUDDIVE_CHAT_MODEL: "qwen-max"'));
    assert.equal(merged.content.includes("CLOUDDIVE_CHAT_VISION_MODEL"), false, "Null key should be removed");
    assert.ok(merged.content.includes('CLOUDDIVE_CHAT_API_KEY: "sk-new-chat-key"'));

    // Brand new independent file automatically includes allow_slugs
    const brandNew = mergeChatSecretsYaml(
      "",
      { CLOUDDIVE_CHAT_PROVIDER: "deepseek", CLOUDDIVE_CHAT_MODEL: "deepseek-chat" },
      { allowSlug: "acme/desk-1", isNewFile: true },
    );
    assert.ok(brandNew.content.includes('allow_slugs: ["acme/desk-1"]'));
    assert.ok(brandNew.content.includes('CLOUDDIVE_CHAT_PROVIDER: "deepseek"'));
  }

  // .cnb.yml imports patching: single string, block array, flow array, and idempotency
  {
    const imp1 = "https://cnb.cool/acme/secrets/-/blob/main/clouddive.yml";
    const imp2 = "https://cnb.cool/acme/secrets/-/blob/main/clouddive-chat-desk.yml";

    // Single string -> upgraded to 2-item block list
    const singleYaml = `$:\n  vscode:\n    - runner:\n        cpus: 4\n      imports: ${imp1}\n      env:\n        CLOUDDIVE_PORT: "18866"\n`;
    const rSingle = patchCnbYmlImports(singleYaml, imp2);
    assert.equal(rSingle.changed, true);
    assert.deepEqual(extractCnbYmlImports(rSingle.content), [imp1, imp2]);
    assert.ok(rSingle.content.includes('CLOUDDIVE_PORT: "18866"'));
    // Idempotent second call
    assert.equal(patchCnbYmlImports(rSingle.content, imp2).changed, false);

    // Block list -> appends preserving indent
    const blockYaml = `$:\n  vscode:\n    - imports:\n        - ${imp1}\n      stages:\n        - name: boot\n`;
    const rBlock = patchCnbYmlImports(blockYaml, imp2);
    assert.equal(rBlock.changed, true);
    assert.deepEqual(extractCnbYmlImports(rBlock.content), [imp1, imp2]);
    assert.ok(rBlock.content.includes("        - " + imp2));

    // Inline flow array -> upgraded cleanly
    const flowYaml = `$:\n  vscode:\n    - imports: ["${imp1}"]\n`;
    const rFlow = patchCnbYmlImports(flowYaml, imp2);
    assert.equal(rFlow.changed, true);
    assert.deepEqual(extractCnbYmlImports(rFlow.content), [imp1, imp2]);

    // Missing imports -> inserted after docker:
    const noImpYaml = `$:\n  vscode:\n    - docker:\n        image: demo:latest\n      stages:\n        - name: boot\n`;
    const rNoImp = patchCnbYmlImports(noImpYaml, imp2);
    assert.equal(rNoImp.changed, true);
    assert.deepEqual(extractCnbYmlImports(rNoImp.content), [imp2]);
  }

  // -------------------------------------------------------------------------
  // 3. CNB Private Repo Strict Gate (403) + Real Bare-Git Independent & Shared Persist
  // -------------------------------------------------------------------------
  {
    // Public repo MUST be hard-rejected with 403
    await assert.rejects(
      () =>
        verifyCnbPrivateRepo({
          apiBase: "https://api.cnb.test",
          cnbToken: "cnb-tok-1234",
          repoSlug: "acme/public-secrets",
          fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ visibility_level: "Public" }) }),
        }),
      (err) => err instanceof ChatSecretError && err.statusCode === 403 && err.code === "PRIVATE_REPO_REQUIRED",
    );

    // API failure (500/404) MUST also hard-reject with 403
    await assert.rejects(
      () =>
        verifyCnbPrivateRepo({
          apiBase: "https://api.cnb.test",
          cnbToken: "cnb-tok-1234",
          repoSlug: "acme/missing-secrets",
          fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({ errmsg: "not found" }) }),
        }),
      (err) => err instanceof ChatSecretError && err.statusCode === 403 && err.code === "PRIVATE_REPO_CHECK_FAILED",
    );
  }

  // Real local bare git repos for CNB independent & shared persistence + temp cleanup check
  {
    const gitBase = join(tmpRoot, "cnb-git-host");
    const secretsBare = join(gitBase, "acme", "secrets.git");
    const runtimeBare = join(gitBase, "acme", "desk-one.git");
    const runDir = join(tmpRoot, "run-dir");
    mkdirSync(runDir, { recursive: true });

    initBareRepoWithFile(secretsBare, "main", {
      "clouddive-bots.yml": [
        'allow_slugs: ["acme/*"]',
        'CLOUDDIVE_API_TOKEN: "shared-api-tok-keep"',
        'DASHSCOPE_API_KEY: "shared-dash-keep"',
        "",
      ].join("\n"),
    });
    initBareRepoWithFile(runtimeBare, "main", {
      ".cnb.yml": [
        "$:",
        "  vscode:",
        "    - runner:",
        "        cpus: 4",
        "      imports: https://cnb.cool/acme/secrets/-/blob/main/clouddive-bots.yml",
        "      stages:",
        "        - name: boot",
        "          script: bash /opt/clouddive/runtime/boot.sh",
        "",
      ].join("\n"),
    });

    const repoVisibility = {
      "acme/secrets": "Private",
      "acme/desk-one": "Private",
      "acme/pub-secrets": "Public",
    };

    const mockFetch = async (url) => {
      const u = String(url);
      for (const [slug, vis] of Object.entries(repoVisibility)) {
        if (u.endsWith(`/${slug}`)) {
          return { ok: true, status: 200, json: async () => ({ slug, visibility_level: vis }) };
        }
      }
      if (u.includes("/-/git/contents/.cnb.yml")) {
        const content = readFileFromBareRepo(runtimeBare, "main", ".cnb.yml");
        return {
          ok: true,
          status: 200,
          json: async () => ({ encoding: "base64", content: Buffer.from(content, "utf8").toString("base64") }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const mgr = createChatSecretsManager({
      env: {
        CNB_TOKEN: "cnb-real-tok-9999",
        CNB_REPO_SLUG: "acme/desk-one",
        CNB_API_ENDPOINT: "https://api.cnb.cool",
      },
      runDir,
      fetchImpl: mockFetch,
      cnbGitBaseUrl: `file://${gitBase}`,
    });

    // Attempting to persist to a PUBLIC repo fails 403 and does NOT mutate memory override
    await assert.rejects(
      () =>
        mgr.updateConfig({
          provider: "deepseek",
          model: "deepseek-chat",
          apiKey: "sk-must-not-leak-public",
          persistMode: "independent",
          secretsRepo: "acme/pub-secrets",
          secretsFile: "chat.yml",
        }),
      (err) => err instanceof ChatSecretError && err.statusCode === 403,
    );
    assert.equal(mgr.getPublicConfig().hasMemoryOverride, false, "Failed 403 persist must not partially mutate memory");

    // Independent mode: creates clouddive-chat-desk-one.yml and upgrades runtime .cnb.yml single-string imports -> array
    const indRes = await mgr.updateConfig({
      provider: "qwen",
      model: "qwen-plus",
      visionModel: "qwen-vl-max",
      apiKey: "sk-independent-secret-4321",
      persistMode: "independent",
    });
    assert.equal(indRes.ok, true);
    assert.equal(indRes.persistence.persisted, true);
    assert.equal(indRes.persistence.mode, "independent");
    assert.equal(indRes.persistence.secretsRepo, "acme/secrets");
    assert.equal(indRes.persistence.secretsFile, "clouddive-chat-desk-one.yml");
    assert.equal(indRes.persistence.cnbYmlUpdated, true);
    assert.equal(JSON.stringify(indRes).includes("sk-independent-secret-4321"), false);

    const writtenInd = readFileFromBareRepo(secretsBare, "main", "clouddive-chat-desk-one.yml");
    assert.ok(writtenInd.includes('allow_slugs: ["acme/desk-one"]'));
    assert.ok(writtenInd.includes('CLOUDDIVE_CHAT_API_KEY: "sk-independent-secret-4321"'));
    assert.ok(writtenInd.includes('CLOUDDIVE_CHAT_MODEL: "qwen-plus"'));
    assert.ok(writtenInd.includes('CLOUDDIVE_CHAT_VISION_MODEL: "qwen-vl-max"'));

    const updatedCnbYml = readFileFromBareRepo(runtimeBare, "main", ".cnb.yml");
    assert.deepEqual(extractCnbYmlImports(updatedCnbYml), [
      "https://cnb.cool/acme/secrets/-/blob/main/clouddive-bots.yml",
      "https://cnb.cool/acme/secrets/-/blob/main/clouddive-chat-desk-one.yml",
    ]);

    // Shared mode: auto-discovers clouddive-bots.yml from .cnb.yml and merges losslessly
    const shRes = await mgr.updateConfig({
      provider: "deepseek",
      model: "deepseek-chat",
      apiKey: "sk-shared-secret-8765",
      persistMode: "shared",
    });
    assert.equal(shRes.ok, true);
    assert.equal(shRes.persistence.persisted, true);
    assert.equal(shRes.persistence.secretsFile, "clouddive-bots.yml");
    const writtenShared = readFileFromBareRepo(secretsBare, "main", "clouddive-bots.yml");
    assert.ok(writtenShared.includes('CLOUDDIVE_API_TOKEN: "shared-api-tok-keep"'));
    assert.ok(writtenShared.includes('DASHSCOPE_API_KEY: "shared-dash-keep"'));
    assert.ok(writtenShared.includes('CLOUDDIVE_CHAT_PROVIDER: "deepseek"'));
    assert.ok(writtenShared.includes('CLOUDDIVE_CHAT_API_KEY: "sk-shared-secret-8765"'));

    // Temporary git & askpass directories MUST be completely removed by finally
    const leftover = readdirSync(runDir).filter((n) => n.startsWith("chat-secrets-"));
    assert.deepEqual(leftover, [], `Leftover temp git dirs found: ${leftover}`);
  }

  // -------------------------------------------------------------------------
  // 4. chat-agent.mjs: streaming ReAct, attachScreen, maxIterations, abort, handoff, history
  // -------------------------------------------------------------------------
  assert.equal(buildChatCompletionsUrl("https://api.openai.com/v1/"), "https://api.openai.com/v1/chat/completions");
  assert.equal(
    buildChatCompletionsUrl("https://api.openai.com/v1/chat/completions"),
    "https://api.openai.com/v1/chat/completions",
  );
  assert.equal(isVisionUnsupportedError(400, "Model does not support image_url input"), true);
  assert.equal(isVisionUnsupportedError(400, "Invalid API key"), false);

  function makeSseResponse(chunks) {
    const enc = new TextEncoder();
    let idx = 0;
    return {
      ok: true,
      status: 200,
      headers: { get: (h) => (h.toLowerCase() === "content-type" ? "text/event-stream; charset=utf-8" : null) },
      body: {
        getReader() {
          return {
            async read() {
              if (idx >= chunks.length) return { done: true, value: undefined };
              const val = enc.encode(chunks[idx++]);
              return { done: false, value: val };
            },
            releaseLock() {},
          };
        },
      },
    };
  }

  // (a) Multi-step ReAct loop: web_search -> exec -> final streamed reply
  {
    const llmRequests = [];
    let callNum = 0;
    const toolLog = [];
    const secretsMgr = createChatSecretsManager({
      env: { DASHSCOPE_API_KEY: "sk-qwen-react-1234" },
    });
    const agent = createChatAgent({
      chatSecrets: secretsMgr,
      captureFrameBase64: async () => "A".repeat(200),
      getDesktopSize: () => ({ width: 1280, height: 800 }),
      executeTool: async (name, args) => {
        toolLog.push({ name, args });
        if (name === "web_search") {
          return {
            ok: true,
            provider: "bing",
            results: [{ title: "Node LTS", url: "https://nodejs.org", snippet: "v22 LTS" }],
          };
        }
        if (name === "exec") {
          return { exitCode: 1, stdout: "", stderr: "command not found: foo", timedOut: false, durationMs: 12 };
        }
        return { ok: true };
      },
      fetchImpl: async (_url, init) => {
        llmRequests.push(JSON.parse(init.body));
        callNum += 1;
        if (callNum === 1) {
          return makeSseResponse([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc_1","type":"function","function":{"name":"web_search","arguments":"{\\"query\\":"}}]}}]}\n\n',
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"node lts\\"}"}}]}}]}\n\n',
            "data: [DONE]\n\n",
          ]);
        }
        if (callNum === 2) {
          return makeSseResponse([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc_2","type":"function","function":{"name":"exec","arguments":"{\\"command\\":\\"foo --version\\"}"}}]}}]}\n\n',
            "data: [DONE]\n\n",
          ]);
        }
        return makeSseResponse([
          'data: {"choices":[{"delta":{"content":"查到 Node v22，"}}]}\n\n',
          'data: {"choices":[{"delta":{"content":"不过 foo 命令不存在。"}}]}\n\n',
          "data: [DONE]\n\n",
        ]);
      },
    });

    const events = [];
    await agent.sendMessage({
      message: "帮我查 Node LTS 并检查 foo",
      attachScreen: true,
      emit: (event, data) => events.push({ event, data }),
    });

    // Vision model was automatically chosen because attachScreen=true on qwen
    assert.equal(llmRequests[0].model, "qwen-vl-max");
    const firstUserMsg = llmRequests[0].messages.find((m) => m.role === "user");
    assert.ok(Array.isArray(firstUserMsg.content) && firstUserMsg.content[1].type === "image_url");

    // Exec non-zero exitCode + stderr was preserved in tool message sent back to LLM
    const execToolMsg = llmRequests[2].messages.find((m) => m.role === "tool" && m.tool_call_id === "tc_2");
    const parsedExecReceipt = JSON.parse(execToolMsg.content);
    assert.equal(parsedExecReceipt.ok, false);
    assert.equal(parsedExecReceipt.exitCode, 1);
    assert.ok(parsedExecReceipt.stderr.includes("command not found: foo"));

    assert.equal(toolLog.length, 2);
    const doneEv = events.find((e) => e.event === "done");
    assert.equal(doneEv.data.reason, "stop");
    assert.equal(doneEv.data.iterations, 2);
    assert.equal(doneEv.data.toolCallsCount, 2);

    const hist = agent.getPublicHistory();
    assert.equal(hist.length, 2);
    assert.equal(hist[1].content, "查到 Node v22，不过 foo 命令不存在。");
    assert.equal(hist[1].steps.length, 2);

    // Clear history empties memory
    agent.clearHistory();
    assert.equal(agent.getPublicHistory().length, 0);
  }

  // (b) attachScreen vision unsupported model returns clear friendly error
  {
    const secretsMgr = createChatSecretsManager({ env: { DEEPSEEK_API_KEY: "sk-ds-9999" } });
    const agent = createChatAgent({
      chatSecrets: secretsMgr,
      captureFrameBase64: async () => "B".repeat(200),
      executeTool: async () => ({ ok: true }),
      fetchImpl: async () => ({
        ok: false,
        status: 400,
        text: async () => '{"error":{"message":"deepseek-chat does not support image_url"}}',
      }),
    });
    const events = [];
    await agent.sendMessage({
      message: "看看屏幕",
      attachScreen: true,
      emit: (event, data) => events.push({ event, data }),
    });
    const errEv = events.find((e) => e.event === "error");
    assert.ok(errEv, "Expected error event");
    assert.match(errEv.data.message, /不支持图片输入/);
    assert.match(errEv.data.message, /Vision Model/);
  }

  // (c) Max tool iterations hard cap prevents infinite loops
  {
    const secretsMgr = createChatSecretsManager({ env: { OPENAI_API_KEY: "sk-oai-cap-1234" } });
    let execCount = 0;
    const agent = createChatAgent({
      chatSecrets: secretsMgr,
      maxIterations: 2,
      executeTool: async () => {
        execCount += 1;
        return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
      },
      fetchImpl: async () =>
        makeSseResponse([
          `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc_${execCount + 1}","type":"function","function":{"name":"exec","arguments":"{\\"command\\":\\"echo hi\\"}"}}]}}]}\n\n`,
          "data: [DONE]\n\n",
        ]),
    });
    const events = [];
    await agent.sendMessage({ message: "loop forever", emit: (e, d) => events.push({ e, d }) });
    assert.equal(execCount, 2, "Must enforce hard cap of 2 tool iterations");
    const doneEv = events.find((x) => x.e === "done");
    assert.equal(doneEv.d.reason, "max_iterations");
    assert.equal(doneEv.d.maxIterationsReached, true);
  }

  // (d) Handoff (409/125) immediately halts remaining tools in batch and stops loop
  {
    const secretsMgr = createChatSecretsManager({ env: { OPENAI_API_KEY: "sk-oai-ho-1234" } });
    let toolExecs = 0;
    let llmCalls = 0;
    const agent = createChatAgent({
      chatSecrets: secretsMgr,
      executeTool: async () => {
        toolExecs += 1;
        return { httpStatus: 409, ok: false, handoff: true, exitCode: 125, error: "Human took control" };
      },
      fetchImpl: async () => {
        llmCalls += 1;
        return makeSseResponse([
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc_a","type":"function","function":{"name":"browser","arguments":"{\\"action\\":\\"click\\",\\"ref\\":1}"}},{"index":1,"id":"tc_b","type":"function","function":{"name":"browser","arguments":"{\\"action\\":\\"click\\",\\"ref\\":2}"}}]}}]}\n\n',
          "data: [DONE]\n\n",
        ]);
      },
    });
    const events = [];
    await agent.sendMessage({ message: "点按钮", emit: (e, d) => events.push({ e, d }) });
    assert.equal(toolExecs, 1, "Second tool call in batch must NOT execute after handoff");
    assert.equal(llmCalls, 1, "Must NOT invoke LLM again after handoff");
    assert.ok(events.some((x) => x.e === "handoff"), "Must emit handoff event");
    const doneEv = events.find((x) => x.e === "done");
    assert.equal(doneEv.d.reason, "handoff");
    assert.equal(doneEv.d.handoff, true);
  }

  // (e) AbortController interrupts in-flight stream cleanly
  {
    const secretsMgr = createChatSecretsManager({ env: { OPENAI_API_KEY: "sk-oai-ab-1234" } });
    const agent = createChatAgent({
      chatSecrets: secretsMgr,
      executeTool: async () => ({ ok: true }),
      fetchImpl: async (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => {
            const e = new Error("aborted");
            e.name = "AbortError";
            reject(e);
          });
        }),
    });
    const events = [];
    const p = agent.sendMessage({ message: "slow call", emit: (e, d) => events.push({ e, d }) });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(agent.isBusy(), true);
    assert.equal(agent.abortActive().aborted, true);
    await p;
    assert.equal(agent.isBusy(), false);
    const doneEv = events.find((x) => x.e === "done");
    assert.equal(doneEv.d.reason, "aborted");
    assert.equal(doneEv.d.aborted, true);
  }

  // (f) History trimming never leaves orphaned `role: "tool"` messages
  {
    const msgs = [
      { role: "user", content: "q1" },
      { role: "assistant", content: "", tool_calls: [{ id: "1", type: "function", function: { name: "exec", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "1", name: "exec", content: '{"ok":true}' },
      { role: "assistant", content: "a1" },
      { role: "user", content: "q2" },
    ];
    const trimmed = trimLlmHistory(msgs, 3);
    assert.equal(trimmed[0].role, "assistant");
    assert.equal(trimmed.some((m) => m.role === "tool"), false);
  }

  // -------------------------------------------------------------------------
  // 5. viewer-chat.mjs pure helpers & zero-innerHTML XSS guard
  // -------------------------------------------------------------------------
  {
    const sseState = { buffer: "" };
    const evs1 = parseSseChunk('event: delta\ndata: {"text":"hi"}\n\nevent: tool', sseState);
    assert.equal(evs1.length, 1);
    assert.deepEqual(evs1[0], { event: "delta", data: { text: "hi" } });
    const evs2 = parseSseChunk('_call\ndata: {"name":"exec"}\n\n', sseState);
    assert.deepEqual(evs2[0], { event: "tool_call", data: { name: "exec" } });

    const toks = tokenizeChatMarkdown("前文\n```bash\necho 1\n```\n后文");
    assert.equal(toks.length, 3);
    assert.equal(toks[1].type, "code");
    assert.equal(toks[1].lang, "bash");
    assert.equal(toks[1].code, "echo 1");

    assert.equal(formatToolBadgeLabel("web_search", "search"), "web_search");
    assert.equal(formatToolBadgeLabel("browser", "open"), "browser · open");

    const viewerChatSrc = readFileSync(join(ROOT, "runtime", "viewer-chat.mjs"), "utf8");
    assert.equal(viewerChatSrc.includes("innerHTML"), false, "viewer-chat.mjs must NEVER use innerHTML");
    assert.equal(viewerChatSrc.includes("CLOUDDIVE_API_TOKEN"), false);
  }

  // -------------------------------------------------------------------------
  // 6. Full server.mjs HTTP integration: auth, Bearer hot-push, live SSE ReAct + env strip
  // -------------------------------------------------------------------------
  let mockLlmCalls = 0;
  const mockLlmServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    mockLlmCalls += 1;
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    if (mockLlmCalls === 1) {
      res.write(
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"srv_tc_1","type":"function","function":{"name":"exec","arguments":"{\\"command\\":\\"printf \\\\\\"CHATKEY=%s|OK\\\\\\" \\\\\\"${CLOUDDIVE_CHAT_API_KEY:-}\\\\\\"\\"}"}}]}}]}\n\n',
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    const toolMsg = body.messages.find((m) => m.role === "tool" && m.tool_call_id === "srv_tc_1");
    const parsed = JSON.parse(toolMsg.content);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `EXEC_OUT=${parsed.stdout}` } }] })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  });
  await new Promise((r) => mockLlmServer.listen(0, "127.0.0.1", r));
  const mockLlmPort = mockLlmServer.address().port;

  const probe = createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const gwPort = probe.address().port;
  await new Promise((r) => probe.close(r));

  const stateDir = join(tmpRoot, "srv-state");
  const runDir = join(tmpRoot, "srv-run");
  const workDir = join(tmpRoot, "srv-work");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(stateDir, "ready"), "");

  const apiToken = "chat-srv-api-token-0123456789abcdef";
  const secretChatKey = "sk-live-hotpush-secret-6789";

  const child = spawn(process.execPath, [SERVER_SCRIPT], {
    env: {
      ...process.env,
      CLOUDDIVE_HOST: "127.0.0.1",
      CLOUDDIVE_PORT: String(gwPort),
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_RUN_DIR: runDir,
      CLOUDDIVE_CWD: workDir,
      CLOUDDIVE_SESSION_SCRIPT: join(tmpRoot, "no-session.sh"),
      CLOUDDIVE_API_TOKEN: apiToken,
      CLOUDDIVE_EPHEMERAL: "1",
      CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
      CLOUDDIVE_CHAT_API_KEY: "sk-env-chat-secret-1122",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let srvLogs = "";
  child.stdout.on("data", (d) => (srvLogs += d.toString()));
  child.stderr.on("data", (d) => (srvLogs += d.toString()));

  const base = `http://127.0.0.1:${gwPort}`;
  const bearerHeaders = { authorization: `Bearer ${apiToken}`, "content-type": "application/json" };

  try {
    for (let i = 0; i < 40; i++) {
      try {
        if ((await fetch(`${base}/health`)).status === 200) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 80));
    }

    // Strict 401 on unauthenticated chat routes
    assert.equal((await fetch(`${base}/viewer/chat/config`)).status, 401);
    assert.equal((await fetch(`${base}/viewer/chat/history`)).status, 401);
    assert.equal((await fetch(`${base}/viewer/chat/send`, { method: "POST", body: "{}" })).status, 401);
    assert.equal((await fetch(`${base}/chat/config`)).status, 401);

    // Acquire viewer HMAC cookie
    const ticketJson = await fetch(`${base}/viewer-ticket`, { method: "POST", headers: bearerHeaders }).then((r) => r.json());
    const redir = await fetch(`${base}/viewer?ticket=${encodeURIComponent(ticketJson.ticket)}`, { redirect: "manual" });
    const cookieHeader = (redir.headers.get("set-cookie") || "").split(";")[0];
    const viewerHeaders = { cookie: cookieHeader, "content-type": "application/json" };

    // Bearer hot-push POST /chat/config
    const pushResp = await fetch(`${base}/chat/config`, {
      method: "POST",
      headers: bearerHeaders,
      body: JSON.stringify({
        provider: "custom",
        baseUrl: `http://127.0.0.1:${mockLlmPort}/v1`,
        model: "mock-react-model",
        apiKey: secretChatKey,
        persistMode: "memory",
      }),
    });
    assert.equal(pushResp.status, 200);
    const pushText = await pushResp.text();
    assert.equal(pushText.includes(secretChatKey), false, "POST /chat/config must NEVER echo plaintext key");
    const pushJson = JSON.parse(pushText);
    assert.equal(pushJson.config.configured, true);
    assert.equal(pushJson.config.apiKeyMask, "****6789");

    // Viewer cookie GET /viewer/chat/config reflects hot-pushed config (still masked)
    const vcText = await fetch(`${base}/viewer/chat/config`, { headers: viewerHeaders }).then((r) => r.text());
    assert.equal(vcText.includes(secretChatKey), false);
    const vcJson = JSON.parse(vcText);
    assert.equal(vcJson.configured, true);
    assert.equal(vcJson.model, "mock-react-model");
    assert.equal(vcJson.persistenceCapabilities.canPersistCnb, false);

    // End-to-end SSE /viewer/chat/send runs real exec tool (with CLOUDDIVE_CHAT_API_KEY stripped!)
    const sendResp = await fetch(`${base}/viewer/chat/send`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({ message: "test exec secret strip" }),
    });
    assert.equal(sendResp.status, 200);
    const sseRaw = await sendResp.text();
    assert.ok(sseRaw.includes("event: session"), sseRaw);
    assert.ok(sseRaw.includes("event: tool_call"), sseRaw);
    assert.ok(sseRaw.includes("event: tool_result"), sseRaw);
    assert.ok(sseRaw.includes("EXEC_OUT=CHATKEY=|OK"), `Expected stripped CLOUDDIVE_CHAT_API_KEY in exec output: ${sseRaw}`);
    assert.ok(sseRaw.includes("event: done"), sseRaw);

    // History persists in memory across requests and clears cleanly
    const hist1 = await fetch(`${base}/viewer/chat/history`, { headers: viewerHeaders }).then((r) => r.json());
    assert.equal(hist1.messages.length, 2);
    assert.equal(hist1.messages[1].steps.length, 1);

    await fetch(`${base}/viewer/chat/clear`, { method: "POST", headers: viewerHeaders });
    const hist2 = await fetch(`${base}/viewer/chat/history`, { headers: viewerHeaders }).then((r) => r.json());
    assert.equal(hist2.messages.length, 0);

    // DELETE /chat/config removes memory override
    const delJson = await fetch(`${base}/chat/config`, { method: "DELETE", headers: bearerHeaders }).then((r) => r.json());
    assert.equal(delJson.config.hasMemoryOverride, false);

    // Server logs must NEVER contain any plaintext chat key
    assert.equal(srvLogs.includes(secretChatKey), false);
    assert.equal(srvLogs.includes("sk-env-chat-secret-1122"), false);
  } finally {
    child.kill("SIGKILL");
    mockLlmServer.close();
  }

  // -------------------------------------------------------------------------
  // 7. Packaging & CLIENT_VIEWER_MODULES security audit
  // -------------------------------------------------------------------------
  const serverSrc = readFileSync(SERVER_SCRIPT, "utf8");
  const clientModsBlock = serverSrc.match(/const CLIENT_VIEWER_MODULES = new Set\(\[[\s\S]*?\]\);/);
  assert.ok(clientModsBlock, "CLIENT_VIEWER_MODULES not found");
  assert.match(clientModsBlock[0], /\/viewer-chat\.mjs/);
  assert.doesNotMatch(clientModsBlock[0], /chat-agent\.mjs/);
  assert.doesNotMatch(clientModsBlock[0], /chat-secrets\.mjs/);

  for (const rel of ["runtime/boot.sh", "docker/Dockerfile", ".cnb.yml", ".github/workflows/build-image.yml"]) {
    const src = readFileSync(join(ROOT, rel), "utf8");
    assert.match(src, /viewer-chat\.mjs/, `${rel} must include viewer-chat.mjs`);
  }
  for (const rel of ["docker/Dockerfile", ".cnb.yml", ".github/workflows/build-image.yml"]) {
    const src = readFileSync(join(ROOT, rel), "utf8");
    assert.match(src, /chat-secrets\.mjs/, `${rel} must verify chat-secrets.mjs`);
    assert.match(src, /chat-agent\.mjs/, `${rel} must verify chat-agent.mjs`);
  }

  console.log("PASS test_chat_agent.mjs (3-tier chat-secrets, CNB private 403 gate, bare-git independent/shared persist, YAML/.cnb.yml merge, ReAct SSE loop/vision/cap/handoff/abort, viewer-chat XSS guard, server.mjs E2E)");
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
