#!/usr/bin/env node
// Comprehensive unit & integration tests for CloudDive AI Chat:
//   1. runtime/chat-secrets.mjs: 4-tier priority, key masking, persistenceCapabilities (CNB/GitHub/ephemeral/local),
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
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildChatCompletionsUrl,
  buildChatSystemPrompt,
  createChatAgent,
  isVisionUnsupportedError,
  summarizeToolArgs,
  trimLlmHistory,
} from "../runtime/chat-agent.mjs";
import { createControlHub } from "../runtime/control-hub.mjs";
import {
  CHAT_PROVIDER_ORDER,
  ChatSecretError,
  buildModelsUrl,
  createChatSecretsManager,
  extractCnbYmlImports,
  fetchAvailableModels,
  maskApiKey,
  mergeChatSecretsYaml,
  patchCnbYmlImports,
  verifyCnbPrivateRepo,
} from "../runtime/chat-secrets.mjs";
import {
  appendChatStepSegment,
  appendChatTextSegment,
  buildInterleavedRenderItems,
  classifyChatStreamOutcome,
  filterChatModels,
  formatToolBadgeLabel,
  parseSseChunk,
  tokenizeChatMarkdown,
} from "../runtime/viewer-chat.mjs";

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
  // 1. chat-secrets.mjs: 4-tier priority, masking & persistenceCapabilities
  // -------------------------------------------------------------------------
  assert.deepEqual(CHAT_PROVIDER_ORDER, ["qwen", "deepseek", "ark", "zhipu", "openai", "gemini", "openrouter", "cnb", "custom"]);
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
  // 1b. Standard OPENAI_BASE_URL / OPENAI_API_BASE + buildModelsUrl + fetchAvailableModels
  // -------------------------------------------------------------------------
  {
    // OPENAI_BASE_URL + OPENAI_API_KEY auto-discovery
    const mgr1 = createChatSecretsManager({
      env: { OPENAI_BASE_URL: "https://litellm.example.com/v1/", OPENAI_API_KEY: "sk-litellm-1122" },
    });
    const pub1 = mgr1.getPublicConfig();
    assert.equal(pub1.provider, "openai");
    assert.equal(pub1.configured, true);
    assert.equal(pub1.baseUrl, "https://litellm.example.com/v1");
    assert.equal(pub1.providers.find((p) => p.id === "openai").defaultBaseUrl, "https://litellm.example.com/v1");

    // Alias OPENAI_API_BASE works when OPENAI_BASE_URL is absent
    const mgrAlias = createChatSecretsManager({
      env: { OPENAI_API_BASE: "https://oneapi.example.com/v1", OPENAI_API_KEY: "sk-oneapi-3344" },
    });
    assert.equal(mgrAlias.getPublicConfig().baseUrl, "https://oneapi.example.com/v1");

    // Higher-priority CLOUDDIVE_CHAT_BASE_URL overrides OPENAI_BASE_URL
    const mgrOverride = createChatSecretsManager({
      env: {
        OPENAI_BASE_URL: "https://lower.example.com/v1",
        OPENAI_API_KEY: "sk-oai-5566",
        CLOUDDIVE_CHAT_PROVIDER: "openai",
        CLOUDDIVE_CHAT_BASE_URL: "https://higher.example.com/v1",
      },
    });
    assert.equal(mgrOverride.getPublicConfig().baseUrl, "https://higher.example.com/v1");

    // Invalid OPENAI_BASE_URL (non-http scheme / whitespace) is safely ignored -> default OpenAI URL
    for (const bad of ["ftp://bad.example.com/v1", "javascript:alert(1)", "https://bad host/v1"]) {
      const mgrBad = createChatSecretsManager({ env: { OPENAI_BASE_URL: bad, OPENAI_API_KEY: "sk-safe-1234" } });
      assert.equal(mgrBad.getPublicConfig().baseUrl, "https://api.openai.com/v1", `Must ignore invalid ${bad}`);
    }

    // Userinfo in OPENAI_BASE_URL is strictly redacted in public config & fetch URL is userinfo-free
    const userinfoPass = "SuperSecretBaseUrlPass7788";
    const mgrUi = createChatSecretsManager({
      env: {
        OPENAI_BASE_URL: `https://alice:${userinfoPass}@gw.example.com/v1/`,
        OPENAI_API_KEY: "sk-ui-9900",
      },
    });
    const pubUi = mgrUi.getPublicConfig();
    assert.equal(pubUi.baseUrl, "https://***@gw.example.com/v1");
    assert.equal(JSON.stringify(pubUi).includes(userinfoPass), false, "Public config leaked URL userinfo password");
    assert.equal(JSON.stringify(pubUi).includes("alice"), false, "Public config leaked URL username");
    assert.equal(mgrUi.getResolvedConfig().baseUrl, "https://gw.example.com/v1");

    // Loopback keyless gateway discovery (Ollama / local LiteLLM on 127.0.0.1 / localhost)
    for (const loopUrl of ["http://127.0.0.1:11434/v1", "http://localhost:4000/v1"]) {
      const mgrLoop = createChatSecretsManager({ env: { OPENAI_BASE_URL: loopUrl } });
      const pubLoop = mgrLoop.getPublicConfig();
      assert.equal(pubLoop.provider, "openai");
      assert.equal(pubLoop.configured, true, `Loopback ${loopUrl} should auto-discover without API key`);
      assert.equal(pubLoop.keyConfigured, true);
      assert.equal(pubLoop.baseUrl, loopUrl);
      assert.equal(pubLoop.source, "provider_env");
      assert.equal(pubLoop.sourceDetail, "OPENAI_BASE_URL");
    }

    // Non-loopback OPENAI_BASE_URL without key does NOT mark configured, but sets openai defaultBaseUrl
    const mgrRemoteNoKey = createChatSecretsManager({ env: { OPENAI_BASE_URL: "https://remote.example.com/v1" } });
    assert.equal(mgrRemoteNoKey.getPublicConfig().configured, false);
    assert.equal(
      mgrRemoteNoKey.getPublicConfig().providers.find((p) => p.id === "openai").defaultBaseUrl,
      "https://remote.example.com/v1",
    );

    // Quick model switch preserves baseUrl, apiKey, visionModel & key source
    const mgrQuick = createChatSecretsManager({
      env: {
        CLOUDDIVE_CHAT_PROVIDER: "custom",
        CLOUDDIVE_CHAT_BASE_URL: "https://gw.example.com/v1",
        CLOUDDIVE_CHAT_API_KEY: "sk-keep-me-1234",
        CLOUDDIVE_CHAT_MODEL: "model-alpha",
        CLOUDDIVE_CHAT_VISION_MODEL: "model-vision-1",
      },
    });
    await mgrQuick.updateConfig({ model: "model-beta", persistMode: "memory" });
    const qRes = mgrQuick.getResolvedConfig();
    assert.equal(qRes.provider, "custom");
    assert.equal(qRes.baseUrl, "https://gw.example.com/v1");
    assert.equal(qRes.model, "model-beta");
    assert.equal(qRes.visionModel, "model-vision-1");
    assert.equal(qRes.apiKey, "sk-keep-me-1234");
    assert.equal(qRes.keySource, "chat_env");

    // buildModelsUrl pure tests
    assert.equal(buildModelsUrl("https://api.openai.com/v1"), "https://api.openai.com/v1/models");
    assert.equal(buildModelsUrl("https://api.openai.com/v1///"), "https://api.openai.com/v1/models");
    assert.equal(buildModelsUrl("https://api.openai.com/v1/chat/completions"), "https://api.openai.com/v1/models");
    assert.equal(buildModelsUrl("https://api.openai.com/v1/chat/completions/"), "https://api.openai.com/v1/models");
    assert.equal(buildModelsUrl("https://api.openai.com/v1/models"), "https://api.openai.com/v1/models");
    assert.equal(buildModelsUrl(""), "");

    // fetchAvailableModels: OpenAI { data: [{ id }] } parsing + deduplication + Bearer auth
    let capturedAuth = "";
    let capturedUrl = "";
    const liveDataRes = await fetchAvailableModels({
      provider: "openai",
      baseUrl: "https://api.openai.com/v1/chat/completions",
      apiKey: "sk-models-secret-9999",
      currentModel: "gpt-4o-mini",
      fetchImpl: async (u, init) => {
        capturedUrl = String(u);
        capturedAuth = String(init?.headers?.authorization || "");
        return {
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: "gpt-4.1" }, { id: "gpt-4o-mini" }, { id: "gpt-4.1" }, { id: "o3-mini" }],
          }),
        };
      },
    });
    assert.equal(capturedUrl, "https://api.openai.com/v1/models");
    assert.equal(capturedAuth, "Bearer sk-models-secret-9999");
    assert.equal(liveDataRes.ok, true);
    assert.equal(liveDataRes.live, true);
    assert.deepEqual(liveDataRes.models, ["gpt-4.1", "gpt-4o-mini", "o3-mini"]);
    assert.equal(liveDataRes.currentModel, "gpt-4o-mini");
    assert.equal(liveDataRes.fallbackReason, "");

    // fetchAvailableModels: { models: [{ id|name }] } parsing (including models/ prefix)
    const liveAltRes = await fetchAvailableModels({
      provider: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      apiKey: "gem-secret-1111",
      currentModel: "gemini-2.5-flash",
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          models: [{ name: "models/gemini-2.5-pro" }, { id: "gemini-2.5-flash" }, { name: "models/gemini-2.5-pro" }],
        }),
      }),
    });
    assert.equal(liveAltRes.live, true);
    assert.deepEqual(liveAltRes.models, ["gemini-2.5-pro", "gemini-2.5-flash"]);

    // fetchAvailableModels: HTTP failure smoothly falls back to currentModel + suggestedModels & redacts secret!
    const leakKey = "sk-must-redact-models-err-5555";
    const failRes = await fetchAvailableModels({
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKey: leakKey,
      currentModel: "my-current-model",
      fetchImpl: async () => ({
        ok: false,
        status: 401,
        text: async () => `{"error":{"message":"Invalid key ${leakKey} with Bearer ${leakKey}"}}`,
      }),
    });
    assert.equal(failRes.ok, true);
    assert.equal(failRes.live, false);
    assert.equal(failRes.models[0], "my-current-model");
    assert.ok(failRes.models.includes("gpt-4o-mini"));
    assert.equal(failRes.fallbackReason.includes(leakKey), false, "fallbackReason must NEVER leak API key");
    assert.ok(failRes.fallbackReason.includes("HTTP 401"));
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

  assert.equal(summarizeToolArgs("browser", { action: "press", key: "Enter", ref: 62 }), "Enter (ref #62)");
  assert.equal(summarizeToolArgs("browser", { action: "press", key: "Enter" }), "Enter");
  const originalZone = process.env.TZ;
  try {
    process.env.TZ = "Asia/Shanghai";
    const prompt = buildChatSystemPrompt(null, new Date("2026-12-23T03:15:00Z"));
    assert.ok(prompt.includes("2026-12-23（周三）11:15 (Asia/Shanghai)"));
    assert.match(prompt, /今天.*明天.*后天.*下周.*禁止猜测/);
    assert.match(prompt, /12306.*自动补全.*候选项.*查询.*tab.*URL/);
  } finally {
    if (originalZone == null) delete process.env.TZ;
    else process.env.TZ = originalZone;
  }

  // Verify the 3 practical cloud-desktop rules are present in buildChatSystemPrompt
  {
    const sysPrompt = buildChatSystemPrompt({ width: 1280, height: 800 });
    assert.ok(sysPrompt.includes("/workspace/.clouddive/local/bin/"));
    assert.ok(sysPrompt.includes("/usr/local/bin/"));
    assert.ok(sysPrompt.includes("nohup"));
    assert.ok(sysPrompt.includes("timeout"));
    assert.ok(sysPrompt.includes("raw.githubusercontent.com"));
    assert.ok(sysPrompt.includes("browser(action='read')"));
  }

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
    assert.equal(doneEv.d.abortReason, "user");
    assert.equal(agent.getPublicHistory()[1].abortReason, "user");

    // External signal abort (network disconnect, NOT abortActive()) marks abortReason: "disconnect"
    const extAc = new AbortController();
    const discEvents = [];
    const p2 = agent.sendMessage({
      message: "disconnect call",
      signal: extAc.signal,
      emit: (e, d) => discEvents.push({ e, d }),
    });
    await new Promise((r) => setTimeout(r, 25));
    extAc.abort();
    await p2;
    const discDone = discEvents.find((x) => x.e === "done");
    assert.equal(discDone.d.aborted, true);
    assert.equal(discDone.d.abortReason, "disconnect");
    assert.equal(agent.getPublicHistory()[3].abortReason, "disconnect");
  }

  // (e2) Two-tier auto-takeover in chat-agent.mjs + mid-turn handoff + external handoff protection
  {
    const hub = createControlHub({ idleCheckIntervalMs: 0 });
    const ctrlEvents = [];
    hub.on("control", (e) => ctrlEvents.push(e));
    const secretsMgr = createChatSecretsManager({ env: { OPENAI_API_KEY: "sk-oai-auto-1234" } });

    // Case 1: owner="user", waitingCount=0 -> auto-takeover ONCE before ReAct loop; mid-turn click still halts with 409/125
    hub.setOwner("user");
    let turnCall = 0;
    const agent = createChatAgent({
      chatSecrets: secretsMgr,
      controlHub: hub,
      executeTool: async (name) => {
        const gate = hub.checkAgentAccess();
        if (!gate.allowed) {
          return { httpStatus: 409, ok: false, handoff: true, exitCode: 125, error: gate.error };
        }
        // User clicks screen mid-turn after tool #1 executes!
        if (name === "browser") hub.setOwner("user");
        return { exitCode: 0, result: { ok: true, title: "Example" } };
      },
      fetchImpl: async () => {
        turnCall += 1;
        if (turnCall === 1) {
          return makeSseResponse([
            'data: {"choices":[{"delta":{"content":"我先帮你打开页面："}}]}\n\n',
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"at_1","type":"function","function":{"name":"browser","arguments":"{\\"action\\":\\"open\\",\\"url\\":\\"https://example.com\\"}"}}]}}]}\n\n',
            "data: [DONE]\n\n",
          ]);
        }
        return makeSseResponse([
          'data: {"choices":[{"delta":{"content":"接着点一下按钮："}}]}\n\n',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"at_2","type":"function","function":{"name":"browser","arguments":"{\\"action\\":\\"click\\",\\"ref\\":1}"}}]}}]}\n\n',
          "data: [DONE]\n\n",
        ]);
      },
    });

    const evs1 = [];
    await agent.sendMessage({ message: "打开页面并点击", emit: (e, d) => evs1.push({ e, d }) });
    const sess1 = evs1.find((x) => x.e === "session");
    assert.equal(sess1.d.autoTakeover, true);
    assert.ok(ctrlEvents.some((e) => e.autoTakeover === true && e.reason === "auto_takeover_prompt"));
    assert.ok(evs1.some((x) => x.e === "handoff"), "Mid-turn user click MUST trigger 409/125 handoff");

    const hist1 = agent.getPublicHistory();
    const ai1 = hist1[1];
    assert.equal(ai1.autoTakeover, true);
    assert.equal(ai1.handoff, true);
    // Interleaved segments preserve exact chronological order: text -> step -> text -> step
    assert.deepEqual(ai1.segments, [
      { type: "text", text: "我先帮你打开页面：" },
      { type: "step", stepId: "at_1" },
      { type: "text", text: "接着点一下按钮：" },
      { type: "step", stepId: "at_2" },
    ]);
    // Backward-compatible content and steps are preserved verbatim
    assert.equal(ai1.content, "我先帮你打开页面：接着点一下按钮：");
    assert.equal(ai1.steps.length, 2);

    // Case 2: owner="user", waitingCount > 0 (external handoff waiting) -> MUST NOT steal control, emits explicit notice
    hub.setOwner("user");
    const extAbort = new AbortController();
    const extWait = hub.waitForState({ until: "agent", timeoutMs: 5000, signal: extAbort.signal });
    assert.equal(hub.waitingCount(), 1);
    turnCall = 0;
    const evs2 = [];
    await agent.sendMessage({ message: "帮我继续操作", emit: (e, d) => evs2.push({ e, d }) });
    assert.equal(hub.isUserControl(), true, "External handoff waiting MUST NOT be stolen");
    assert.equal(hub.waitingCount(), 1);
    const sess2 = evs2.find((x) => x.e === "session");
    assert.equal(sess2.d.autoTakeover, false);
    assert.equal(sess2.d.externalHandoffWaiting, true);
    assert.equal(sess2.d.waitingCount, 1);
    assert.match(sess2.d.notice, /handoff/);
    assert.ok(evs2.some((x) => x.e === "handoff" && x.d.externalHandoffWaiting === true));

    extAbort.abort();
    await extWait;
    hub.close();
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

    // Searchable quick model picker filter helper
    const sampleModels = ["gpt-4o", "gpt-4o-mini", "gpt-4.1-mini", "qwen-vl-max", "deepseek-reasoner"];
    assert.deepEqual(filterChatModels(sampleModels, ""), sampleModels);
    assert.deepEqual(filterChatModels(sampleModels, "mini"), ["gpt-4o-mini", "gpt-4.1-mini"]);
    assert.deepEqual(filterChatModels(sampleModels, "GPT 4.1"), ["gpt-4.1-mini"]);
    assert.deepEqual(filterChatModels(sampleModels, "qwen vl"), ["qwen-vl-max"]);
    assert.deepEqual(filterChatModels(sampleModels, "nonexistent-xyz"), []);

    // Disconnect vs manual Stop classification
    assert.equal(classifyChatStreamOutcome({ userStopped: true, sawDone: false, sawError: false }), "user_stopped");
    assert.equal(classifyChatStreamOutcome({ userStopped: false, sawDone: true, sawError: false }), "complete");
    assert.equal(classifyChatStreamOutcome({ userStopped: false, sawDone: false, sawError: false }), "disconnected");
    assert.equal(
      classifyChatStreamOutcome({ userStopped: false, sawDone: false, sawError: false, error: new Error("network reset") }),
      "disconnected",
    );

    // Interleaved segment rendering + smooth legacy fallback
    const liveMsg = { content: "", steps: [], segments: [] };
    appendChatTextSegment(liveMsg, "第一段");
    appendChatTextSegment(liveMsg, "继续");
    liveMsg.steps.push({ id: "s1", name: "exec", ok: true });
    appendChatStepSegment(liveMsg, "s1");
    liveMsg.steps.push({ id: "s2", name: "browser", ok: true });
    appendChatStepSegment(liveMsg, "s2");
    appendChatTextSegment(liveMsg, "第二段总结");
    const interleaved = buildInterleavedRenderItems(liveMsg);
    assert.equal(interleaved.length, 3);
    assert.deepEqual(interleaved[0], { type: "text", text: "第一段继续" });
    assert.equal(interleaved[1].type, "steps");
    assert.deepEqual(interleaved[1].steps.map((s) => s.id), ["s1", "s2"]);
    assert.deepEqual(interleaved[2], { type: "text", text: "第二段总结" });

    // Legacy message without segments falls back to steps -> text
    const legacyItems = buildInterleavedRenderItems({
      content: "旧版回复",
      steps: [{ id: "old1", name: "exec", ok: true }],
    });
    assert.equal(legacyItems.length, 2);
    assert.equal(legacyItems[0].type, "steps");
    assert.deepEqual(legacyItems[1], { type: "text", text: "旧版回复" });

    const viewerChatSrc = readFileSync(join(ROOT, "runtime", "viewer-chat.mjs"), "utf8");
    assert.equal(viewerChatSrc.includes("innerHTML"), false, "viewer-chat.mjs must NEVER use innerHTML");
    assert.equal(viewerChatSrc.includes("CLOUDDIVE_API_TOKEN"), false);
  }

  // -------------------------------------------------------------------------
  // 6. Full server.mjs HTTP integration: auth, Bearer hot-push, /viewer/chat/models cache/refresh/fallback,
  //    live SSE ReAct + env strip
  // -------------------------------------------------------------------------
  let mockLlmCalls = 0;
  let mockModelsCalls = 0;
  const probes = [];
  const pipelineToken = crypto.randomUUID();
  let mockModelsFail = false;
  let lastModelsAuth = "";
  const mockLlmServer = createServer(async (req, res) => {
    if (req.method === "GET" && (req.url || "").startsWith("/v1/models")) {
      mockModelsCalls += 1;
      lastModelsAuth = String(req.headers.authorization || "");
      if (mockModelsFail) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: `upstream failure with ${lastModelsAuth}` } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            { id: "mock-react-model" },
            { id: "mock-fast-model" },
            { id: "mock-vision-model" },
            { id: "text-embedding-3-small" },
            { id: lastModelsAuth },
            { id: "mock-react-model" },
          ],
        }),
      );
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (req.url === "/team/desktop/-/ai/chat/completions") {
      assert.equal(req.headers.authorization, "Bearer " + pipelineToken);
      assert.equal(body.stream, true);
      if (body.tools[0].function.name === "ping") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"choices":[{"delta":{"tool_calls":[{"function":{"name":"ping"}}]}}]}\n\ndata: [DONE]\n\n');
      } else {
        res.writeHead(403);
        res.end(JSON.stringify({ msg: pipelineToken }));
      }
      return;
    }
    if (body.stream === false) {
      probes.push({ body, auth: req.headers.authorization });
      if (body.model === "mock-no-tools") {
        res.writeHead(422);
        res.end(JSON.stringify({ error: { message: "tool_choice not supported " + req.headers.authorization } }));
      } else {
        res.end(JSON.stringify({ choices: [{ message: { tool_calls: [{ function: { name: "ping" } }] } }] }));
      }
      return;
    }
    mockLlmCalls += 1;
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    if (mockLlmCalls === 1) {
      // Wait briefly so the 120ms SSE keepalive timer emits `: keepalive\n\n` during tool turn
      await new Promise((r) => setTimeout(r, 180));
      res.write('data: {"choices":[{"delta":{"content":"正在检查环境变量："}}]}\n\n');
      res.write(
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"srv_tc_1","type":"function","function":{"name":"exec","arguments":"{\\"command\\":\\"printf \\\\\\"CHATKEY=%s|OK\\\\\\" \\\\\\"${CLOUDDIVE_CHAT_API_KEY:-}\\\\\\"\\"}"}}]}}]}\n\n',
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    if (mockLlmCalls === 3) {
      // Second conversation turn triggers a failing tool so we verify sanitized stderr logging
      res.write(
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"srv_tc_err","type":"function","function":{"name":"exec","arguments":"{\\"command\\":\\"echo secret-token-sk-should-redact-123456 >&2; exit 2\\"}"}}]}}]}\n\n',
      );
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    const toolMsg = body.messages.find((m) => m.role === "tool" && m.tool_call_id === "srv_tc_1");
    if (toolMsg) {
      const parsed = JSON.parse(toolMsg.content);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `EXEC_OUT=${parsed.stdout}` } }] })}\n\n`);
    } else {
      res.write('data: {"choices":[{"delta":{"content":"已捕获命令失败"}}]}\n\n');
    }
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
      DASHSCOPE_API_KEY: "",
      ZHIPU_API_KEY: "",
      OPENAI_API_KEY: "",
      GEMINI_API_KEY: "",
      GOOGLE_API_KEY: "",
      CLOUDDIVE_LIVE_PROVIDER: "",
      CLOUDDIVE_LIVE_API_KEY: "",
      CLOUDDIVE_LIVE_WS_URL: "",
      CLOUDDIVE_HOST: "127.0.0.1",
      CLOUDDIVE_PORT: String(gwPort),
      CLOUDDIVE_STATE_DIR: stateDir,
      CLOUDDIVE_RUN_DIR: runDir,
      CLOUDDIVE_CWD: workDir,
      CLOUDDIVE_SESSION_SCRIPT: join(tmpRoot, "no-session.sh"),
      CLOUDDIVE_API_TOKEN: apiToken,
      CLOUDDIVE_EPHEMERAL: "1",
      CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
      CNB_API_ENDPOINT: `http://127.0.0.1:${mockLlmPort}`,
      CNB_BUILD_ID: "test-build",
      CNB_REPO_SLUG: "team/desktop",
      CNB_TOKEN: pipelineToken,
      CLOUDDIVE_CHAT_SSE_KEEPALIVE_MS: "120",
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
    assert.equal((await fetch(`${base}/viewer/chat/models`)).status, 401);
    assert.equal((await fetch(`${base}/viewer/chat/history`)).status, 401);
    assert.equal((await fetch(`${base}/viewer/chat/probe`, { method: "POST" })).status, 401);
    assert.equal((await fetch(`${base}/viewer/chat/send`, { method: "POST", body: "{}" })).status, 401);
    assert.equal((await fetch(`${base}/chat/config`)).status, 401);
    assert.equal((await fetch(`${base}/chat/history`)).status, 401);

    // Acquire viewer HMAC cookie
    const ticketJson = await fetch(`${base}/viewer-ticket`, { method: "POST", headers: bearerHeaders }).then((r) => r.json());
    const redir = await fetch(`${base}/viewer?ticket=${encodeURIComponent(ticketJson.ticket)}`, { redirect: "manual" });
    const cookieHeader = (redir.headers.get("set-cookie") || "").split(";")[0];
    const viewerHeaders = { cookie: cookieHeader, "content-type": "application/json" };

    // The client cannot redirect the short-lived pipeline token to a custom gateway.
    const switchCnb = await fetch(`${base}/viewer/chat/config`, {
      method: "POST", headers: viewerHeaders,
      body: JSON.stringify({ provider: "cnb", baseUrl: "http://127.0.0.1:1" }),
    }).then((r) => r.json());
    assert.equal(switchCnb.config.configured, true);
    assert.equal(switchCnb.config.apiKeyMask, "");
    assert.equal(JSON.stringify(switchCnb).includes(pipelineToken), false);
    const cnbModels = await fetch(`${base}/viewer/chat/models`, { headers: viewerHeaders }).then((r) => r.json());
    assert.equal(cnbModels.available, true);
    assert.deepEqual(cnbModels.models, ["hy4-flash"]);
    const cnbProbe = await fetch(`${base}/viewer/chat/probe`, {
      method: "POST", headers: viewerHeaders, body: JSON.stringify({ provider: "cnb" }),
    }).then((r) => r.json());
    assert.equal(cnbProbe.toolsSupported, true);
    const cnbError = await fetch(`${base}/viewer/chat/send`, {
      method: "POST", headers: viewerHeaders, body: JSON.stringify({ message: "test error" }),
    }).then((r) => r.text());
    assert.match(cnbError, /HTTP 403/);
    assert.equal(cnbError.includes(pipelineToken), false);
    await fetch(`${base}/viewer/chat/clear`, { method: "POST", headers: viewerHeaders });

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
    for (const model of ["mock-react-model", "mock-no-tools"]) {
      const raw = await fetch(`${base}/viewer/chat/probe`, {
        method: "POST", headers: viewerHeaders,
        body: JSON.stringify({ model, baseUrl: "http://127.0.0.1:1", apiKey: "ignored" }),
      }).then((r) => r.text());
      assert.equal(raw.includes(secretChatKey), false);
      const result = JSON.parse(raw);
      assert.equal(result.reachable, true);
      assert.equal(result.model, model);
      assert.equal(result.toolsSupported, model === "mock-react-model");
      if (!result.toolsSupported) assert.match(result.message, /不支持工具调用.*切换推荐模型/);
      assert.equal(probes.at(-1).auth, "Bearer " + secretChatKey);
      assert.equal(probes.at(-1).body.tools.length, 1);
      assert.equal(probes.at(-1).body.max_tokens, 16);
    }
    assert.equal(probes.length, 2);

    // GET /viewer/chat/models live fetch, 30s cache hit, ?refresh=1 force re-fetch, failure fallback & redaction
    const m1Text = await fetch(`${base}/viewer/chat/models`, { headers: viewerHeaders }).then((r) => r.text());
    assert.equal(m1Text.includes(secretChatKey), false, "/viewer/chat/models must NEVER return API key");
    const m1 = JSON.parse(m1Text);
    assert.equal(m1.ok, true);
    assert.equal(m1.live, true);
    assert.equal(m1.cached, false);
    assert.deepEqual(m1.models, ["mock-react-model", "mock-fast-model", "mock-vision-model"]);
    assert.equal(m1.currentModel, "mock-react-model");
    assert.equal(m1.filteredOutCount, 1);
    assert.deepEqual(m1.items.map((item) => item.id), m1.models);
    assert.equal(lastModelsAuth, `Bearer ${secretChatKey}`);
    assert.equal(mockModelsCalls, 1);

    // Second call uses 30s cache without hitting upstream again
    const m2 = await fetch(`${base}/viewer/chat/models`, { headers: viewerHeaders }).then((r) => r.json());
    assert.equal(m2.cached, true);
    assert.deepEqual(m2.items, m1.items);
    assert.equal(m2.filteredOutCount, m1.filteredOutCount);
    assert.equal(mockModelsCalls, 1);

    // ?refresh=1 bypasses cache and hits upstream again
    const m3 = await fetch(`${base}/viewer/chat/models?refresh=1`, { headers: viewerHeaders }).then((r) => r.json());
    assert.equal(m3.cached, false);
    assert.equal(mockModelsCalls, 2);

    // Quick model switch via POST /viewer/chat/config { model, persistMode: "memory" } preserves baseUrl & apiKey
    const qSwitch = await fetch(`${base}/viewer/chat/config`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({ model: "mock-fast-model", persistMode: "memory" }),
    }).then((r) => r.json());
    assert.equal(qSwitch.ok, true);
    assert.equal(qSwitch.config.model, "mock-fast-model");
    assert.equal(qSwitch.config.baseUrl, `http://127.0.0.1:${mockLlmPort}/v1`);
    assert.equal(qSwitch.config.apiKeyMask, "****6789");

    // Failure fallback on ?refresh=1 smoothly returns currentModel with redacted fallbackReason
    mockModelsFail = true;
    const mFailText = await fetch(`${base}/viewer/chat/models?refresh=1`, { headers: viewerHeaders }).then((r) => r.text());
    assert.equal(mFailText.includes(secretChatKey), false, "Fallback models response must redact API key");
    const mFail = JSON.parse(mFailText);
    assert.equal(mFail.ok, true);
    assert.equal(mFail.live, false);
    assert.equal(mFail.currentModel, "mock-fast-model");
    assert.ok(mFail.models.includes("mock-fast-model"));
    assert.ok(mFail.fallbackReason.includes("HTTP 500"));
    mockModelsFail = false;

    // Switch back to mock-react-model for ReAct E2E below
    await fetch(`${base}/viewer/chat/config`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({ model: "mock-react-model", persistMode: "memory" }),
    });

    // End-to-end SSE /viewer/chat/send runs real exec tool (with CLOUDDIVE_CHAT_API_KEY stripped!),
    // emits SSE keepalive, and auto-takes over idle user control!
    await fetch(`${base}/viewer/control`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({ control: "user" }),
    });
    await fetch(`${base}/overlay`, {
      method: "POST", headers: bearerHeaders,
      body: JSON.stringify({ id: "handoff-callout", type: "callout", title: "Action Needed", tone: "warning", ttlMs: 0 }),
    });
    const readOverlays = async () => (await (await fetch(`${base}/overlay`, { headers: bearerHeaders })).json()).items;
    assert.ok((await readOverlays()).some((item) => item.id === "handoff-callout"));
    const sendResp = await fetch(`${base}/viewer/chat/send`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({ message: "test exec secret strip UNIQUE_USER_PROMPT_PLAINTEXT" }),
    });
    assert.equal(sendResp.status, 200);
    assert.ok(!(await readOverlays()).some((item) => item.id === "handoff-callout"));
    const sseRaw = await sendResp.text();
    assert.ok(sseRaw.includes(": keepalive\n\n"), `Expected SSE keepalive comment in stream: ${sseRaw}`);
    assert.ok(sseRaw.includes('"autoTakeover":true'), `Expected autoTakeover:true in session SSE: ${sseRaw}`);
    assert.ok(sseRaw.includes("event: session"), sseRaw);
    assert.ok(sseRaw.includes("event: tool_call"), sseRaw);
    assert.ok(sseRaw.includes("event: tool_result"), sseRaw);
    assert.ok(sseRaw.includes("EXEC_OUT=CHATKEY=|OK"), `Expected stripped CLOUDDIVE_CHAT_API_KEY in exec output: ${sseRaw}`);
    assert.ok(sseRaw.includes("event: done"), sseRaw);

    // History persists in memory across /viewer/chat/history AND Bearer GET /chat/history (with segments & autoTakeover)
    const hist1 = await fetch(`${base}/viewer/chat/history`, { headers: viewerHeaders }).then((r) => r.json());
    const bearerHist1 = await fetch(`${base}/chat/history`, { headers: bearerHeaders }).then((r) => r.json());
    assert.deepEqual(bearerHist1, hist1);
    assert.equal(hist1.messages.length, 2);
    assert.equal(hist1.messages[1].autoTakeover, true);
    assert.equal(hist1.messages[1].steps.length, 1);
    assert.equal(hist1.messages[1].segments.length, 3);
    assert.equal(hist1.messages[1].segments[0].type, "text");
    assert.equal(hist1.messages[1].segments[1].type, "step");
    assert.equal(hist1.messages[1].segments[2].type, "text");

    // Second turn with failing tool emits sanitized [clouddive-chat] tool_error log (redacting sk-* and never logging user prompt)
    const sendResp2 = await fetch(`${base}/viewer/chat/send`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({ message: "trigger tool failure UNIQUE_USER_PROMPT_2" }),
    });
    assert.equal(sendResp2.status, 200);
    await sendResp2.text();
    assert.ok(srvLogs.includes("[clouddive-chat] tool_error"), `Expected [clouddive-chat] tool_error log, got: ${srvLogs}`);
    assert.equal(srvLogs.includes("sk-should-redact-123456"), false, "Server logs must redact sk-* secrets");
    assert.equal(srvLogs.includes("UNIQUE_USER_PROMPT_PLAINTEXT"), false, "Server logs must never log user prompt plaintext");
    assert.equal(srvLogs.includes("UNIQUE_USER_PROMPT_2"), false, "Server logs must never log user prompt plaintext");

    await fetch(`${base}/viewer/chat/clear`, { method: "POST", headers: viewerHeaders });
    const hist2 = await fetch(`${base}/viewer/chat/history`, { headers: viewerHeaders }).then((r) => r.json());
    assert.equal(hist2.messages.length, 0);

    // Unified AI Chat + Voice key bridge E2E:
    // 1) Custom/proxy chat config must NOT leak key to official live voice providers
    await fetch(`${base}/viewer/chat/config`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({
        provider: "openai",
        baseUrl: `http://127.0.0.1:${mockLlmPort}/v1`,
        model: "mock-react-model",
        apiKey: secretChatKey,
        persistMode: "memory",
      }),
    });
    const liveWithProxy = await fetch(`${base}/viewer/live/providers`, { headers: viewerHeaders }).then((r) => r.json());
    assert.equal(liveWithProxy.available, false);

    // 2) Saving an official Qwen/DashScope key via /viewer/chat/config immediately lights up GET /viewer/live/providers
    const sharedVoiceKey = "sk-shared-qwen-chat-voice-9876543210";
    const saveQwen = await fetch(`${base}/viewer/chat/config`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({ provider: "qwen", apiKey: sharedVoiceKey, model: "qwen-vl-max", persistMode: "memory" }),
    });
    assert.equal(saveQwen.status, 200);
    const liveAfterText = await fetch(`${base}/viewer/live/providers`, { headers: viewerHeaders }).then((r) => r.text());
    assert.equal(liveAfterText.includes(sharedVoiceKey), false, "/viewer/live/providers must NEVER echo plaintext key");
    const liveAfter = JSON.parse(liveAfterText);
    assert.equal(liveAfter.available, true);
    assert.equal(liveAfter.defaultProvider, "qwen");

    // 3) Switching to custom provider disables Qwen live voice key cleanly
    await fetch(`${base}/viewer/chat/config`, {
      method: "POST",
      headers: viewerHeaders,
      body: JSON.stringify({ provider: "custom", baseUrl: `http://127.0.0.1:${mockLlmPort}/v1`, model: "mock-react-model", persistMode: "memory" }),
    });
    const liveReset = await fetch(`${base}/viewer/live/providers`, { headers: viewerHeaders }).then((r) => r.json());
    assert.equal(liveReset.available, false);

    // DELETE /chat/config removes memory override
    const delJson = await fetch(`${base}/chat/config`, { method: "DELETE", headers: bearerHeaders }).then((r) => r.json());
    assert.equal(delJson.config.hasMemoryOverride, false);

    // Server logs must NEVER contain any plaintext chat key
    assert.equal(srvLogs.includes(pipelineToken), false);
    assert.equal(srvLogs.includes(secretChatKey), false);
    assert.equal(srvLogs.includes(sharedVoiceKey), false);
    assert.equal(srvLogs.includes("sk-env-chat-secret-1122"), false);
  } finally {
    child.kill("SIGKILL");
    mockLlmServer.close();
  }

  // -------------------------------------------------------------------------
  // 6b. Real server.mjs E2E: structured timeoutMs in server.log + private chat batch gate vs unaffected HTTP /browser batch
  // -------------------------------------------------------------------------
  {
    const bStateDir = join(tmpRoot, "batch-gate-state");
    const bRunDir = mkdtempSync("/tmp/cd-bg-");
    const bWorkDir = join(tmpRoot, "batch-gate-work");
    mkdirSync(bStateDir, { recursive: true });
    mkdirSync(bWorkDir, { recursive: true });
    writeFileSync(join(bStateDir, "ready"), "");
    const bAutoSock = join(bRunDir, "automation.sock");
    const bApiToken = "chat-batch-gate-token-0123456789abcdef";
    // Pure keyword-less secret (zero 'secret'/'token'/'key'/'password'/'sk-' words!) + unregistered control
    const bChatSecret = "AlphaValue42";
    const bUnregPlain = "UnregPlain99";

    const daemonCalls = [];
    const seenLlmBodies = [];
    let failMode = "non_modal";
    const mockUds = createNetServer((conn) => {
      let buf = "";
      conn.setEncoding("utf8");
      conn.on("data", (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const raw = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!raw) continue;
          const req = JSON.parse(raw);
          let result = { ok: true };
          if (req.method === "system.ping") {
            result = { ok: true, pid: process.pid, chromeConnected: true, display: ":99" };
          } else if (req.method === "browser.execute") {
            const bArgs = req.params?.args || {};
            daemonCalls.push(bArgs);
            if (failMode === "cdp_disconnect") {
              result = {
                exitCode: 1,
                result: {
                  ok: false,
                  action: bArgs.action,
                  error: "Target closed: browser has been closed",
                },
              };
            } else if (failMode === "raw_gate_secret") {
              // P0-8: Pure keyword-less registered secret (AlphaValue42) ONLY in _rawErrorForSecretGate past char 600
              // before pointer-intercepted template rewrite (zero password=/token=/secret keywords!).
              result = {
                exitCode: 1,
                _rawErrorForSecretGate: `ElementHandle.click: Timeout 4000ms exceeded. ${"q".repeat(650)} <div>${bChatSecret}</div> intercepts pointer events`,
                result: {
                  ok: false,
                  action: "click",
                  errorCategory: "pointer_intercepted_non_modal",
                  timeoutMs: 4000,
                  error: "ElementHandle.click: Timeout 4000ms exceeded. Blocked by non-modal container <div>.",
                },
              };
            } else if (failMode === "raw_gate_unregistered") {
              // Dual control: unregistered plain string past char 600 MUST NOT falsely suppress timeoutMs!
              result = {
                exitCode: 1,
                _rawErrorForSecretGate: `ElementHandle.click: Timeout 4000ms exceeded. ${"q".repeat(650)} <div>${bUnregPlain}</div> intercepts pointer events`,
                result: {
                  ok: false,
                  action: "click",
                  errorCategory: "pointer_intercepted_non_modal",
                  timeoutMs: 4000,
                  error: "ElementHandle.click: Timeout 4000ms exceeded. Blocked by non-modal container <div>.",
                },
              };
            } else if (failMode === "raw_gate_truncated") {
              // >65536B truncated raw error -> conservative suppression of timeoutMs + masked error!
              result = {
                exitCode: 1,
                _rawErrorForSecretGate: "ElementHandle.click: Timeout 4000ms exceeded.",
                _rawErrorTruncated: true,
                result: {
                  ok: false,
                  action: "click",
                  timeoutMs: 4000,
                  error: "ElementHandle.click: Timeout 4000ms exceeded.",
                },
              };
            } else if (failMode === "viewer_nav_secret") {
              result = {
                exitCode: 1,
                _rawErrorForSecretGate: `Page.goto failed with ${bChatSecret}`,
                result: {
                  ok: false,
                  action: bArgs.action,
                  error: `Page.goto failed with ${bChatSecret}`,
                },
              };
            } else if (failMode === "coe_batch_raw_secret") {
              if (bArgs.action === "click") {
                result = {
                  exitCode: 1,
                  _rawErrorForSecretGate: `ElementHandle.click failed near ${bChatSecret}`,
                  result: {
                    ok: false,
                    action: "click",
                    timeoutMs: 4000,
                    error: "ElementHandle.click failed.",
                  },
                };
              } else {
                result = { exitCode: 0, result: { ok: true, action: bArgs.action, url: "https://app.example.test/ok" } };
              }
            } else if (failMode === "sensitive") {
              result = {
                exitCode: 1,
                result: {
                  ok: false,
                  action: "click",
                  timeoutMs: 4000,
                  errorSensitive: true,
                  error: `ElementHandle.click: Timeout 4000ms exceeded. ${"x".repeat(650)} password=mysecret ${bChatSecret}`,
                },
              };
            } else {
              result = {
                exitCode: 1,
                result: {
                  ok: false,
                  action: "click",
                  errorCategory: "pointer_intercepted_non_modal",
                  timeoutMs: 4000,
                  clickStrategy: "standard",
                  pageKey: "pk_e2e_batch_gate_0001",
                  error: "ElementHandle.click: Timeout 4000ms exceeded. Blocked by non-modal container <div> (intercepts pointer events).",
                },
              };
            }
          }
          conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
        }
      });
    });
    await new Promise((r) => mockUds.listen(bAutoSock, r));

    let llmStep = 0;
    const mockGateLlm = createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      seenLlmBodies.push(body);
      const lastUser = [...(body.messages || [])].reverse().find((m) => m.role === "user")?.content || "";
      res.writeHead(200, { "content-type": "text/event-stream" });
      llmStep += 1;
      if (lastUser.includes("RUN_SENSITIVE_TIMEOUT")) {
        if (llmStep === 1) {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "sens_1", type: "function", function: { name: "browser", arguments: JSON.stringify({ action: "click", ref: 1 }) } }] } }] })}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "done" } }] })}\n\n`);
        }
      } else {
        res.write(`data: ${JSON.stringify({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: "bg_1",
                type: "function",
                function: {
                  name: "browser",
                  arguments: JSON.stringify({
                    action: "batch",
                    continue_on_error: true,
                    steps: [
                      { action: "click", ref: 1 },
                      { action: "click", ref: 2 },
                      { action: "click", ref: 3 },
                      { action: "click", ref: 4 },
                      { action: "click", ref: 5 },
                    ],
                  }),
                },
              }],
            },
          }],
        })}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
    await new Promise((r) => mockGateLlm.listen(0, "127.0.0.1", r));
    const bLlmPort = mockGateLlm.address().port;
    const bProbe = createServer();
    await new Promise((r) => bProbe.listen(0, "127.0.0.1", r));
    const bGwPort = bProbe.address().port;
    await new Promise((r) => bProbe.close(r));
    const bWakeMarker = join(tmpRoot, "b-session-wake-must-not-run");
    const bFakeSession = join(tmpRoot, "fake-b-session.sh");
    writeFileSync(bFakeSession, `#!/usr/bin/env bash\ntouch ${JSON.stringify(bWakeMarker)}\nexit 0\n`);
    chmodSync(bFakeSession, 0o755);
    const bChild = spawn(process.execPath, [SERVER_SCRIPT], {
      env: {
        ...process.env,
        CLOUDDIVE_HOST: "127.0.0.1",
        CLOUDDIVE_PORT: String(bGwPort),
        CLOUDDIVE_STATE_DIR: bStateDir,
        CLOUDDIVE_RUN_DIR: bRunDir,
        CLOUDDIVE_CWD: bWorkDir,
        CLOUDDIVE_SESSION_SCRIPT: bFakeSession,
        CLOUDDIVE_API_TOKEN: bApiToken,
        CLOUDDIVE_EPHEMERAL: "1",
        CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let bLogs = "";
    bChild.stdout.on("data", (d) => (bLogs += d.toString()));
    bChild.stderr.on("data", (d) => (bLogs += d.toString()));
    const bBase = `http://127.0.0.1:${bGwPort}`;
    const bBearer = { authorization: `Bearer ${bApiToken}`, "content-type": "application/json" };

    try {
      for (let i = 0; i < 40; i++) {
        try { if ((await fetch(`${bBase}/health`)).status === 200) break; } catch {}
        await new Promise((r) => setTimeout(r, 80));
      }
      await fetch(`${bBase}/chat/config`, {
        method: "POST",
        headers: bBearer,
        body: JSON.stringify({
          provider: "custom",
          baseUrl: `http://127.0.0.1:${bLlmPort}/v1`,
          model: "mock-gate-model",
          apiKey: bChatSecret,
          persistMode: "memory",
        }),
      });
      const bTicket = await fetch(`${bBase}/viewer-ticket`, { method: "POST", headers: bBearer }).then((r) => r.json());
      const bRedir = await fetch(`${bBase}/viewer?ticket=${encodeURIComponent(bTicket.ticket)}`, { redirect: "manual" });
      const bViewer = { cookie: (bRedir.headers.get("set-cookie") || "").split(";")[0], "content-type": "application/json" };

      // 1) Chat batch with continue_on_error: true MUST stop at step 4 (step 5 never sent to UDS!) and log structured timeoutMs=4000
      const r1 = await fetch(`${bBase}/viewer/chat/send`, {
        method: "POST",
        headers: bViewer,
        body: JSON.stringify({ message: "RUN_BATCH_GATE" }),
      });
      assert.equal(r1.status, 200);
      await r1.text();
      assert.deepEqual(daemonCalls.map((c) => c.ref), [1, 2, 3, 4], "Chat private batch gate must stop before step 5");
      assert.match(bLogs, /\[clouddive-chat\] tool_error name=browser action=batch ms=\d+ timeoutMs=4000(?: exit=\d+)? err=/, `Expected structured timeoutMs=4000 in server.log, got:\n${bLogs}`);

      // 2) External HTTP POST /browser batch with continue_on_error: true MUST remain unaffected (all 5 steps execute!)
      daemonCalls.length = 0;
      const extResp = await fetch(`${bBase}/browser`, {
        method: "POST",
        headers: bBearer,
        body: JSON.stringify({
          action: "batch",
          continue_on_error: true,
          steps: [
            { action: "click", ref: 1 },
            { action: "click", ref: 2 },
            { action: "click", ref: 3 },
            { action: "click", ref: 4 },
            { action: "click", ref: 5 },
          ],
        }),
      });
      assert.equal(extResp.status, 200);
      assert.deepEqual(daemonCalls.map((c) => c.ref), [1, 2, 3, 4, 5], "External /browser API must not be affected by chat private gate");

      // 3) Sensitive + secret mixed timeout error past 600 chars -> server.log AND model toolReceipt MUST both suppress timeoutMs and mask secrets!
      const logStart = bLogs.length;
      seenLlmBodies.length = 0;
      failMode = "sensitive";
      llmStep = 0;
      const r2 = await fetch(`${bBase}/viewer/chat/send`, {
        method: "POST",
        headers: bViewer,
        body: JSON.stringify({ message: "RUN_SENSITIVE_TIMEOUT" }),
      });
      assert.equal(r2.status, 200);
      await r2.text();
      const sensLogSlice = bLogs.slice(logStart);
      assert.match(sensLogSlice, /\[clouddive-chat\] tool_error name=browser action=click ms=\d+(?: exit=\d+)? err=\[已隐藏\]/);
      assert.doesNotMatch(sensLogSlice, /timeoutMs=/, "Sensitive error log must suppress timeoutMs");
      assert.equal(sensLogSlice.includes("mysecret"), false);
      assert.equal(sensLogSlice.includes(bChatSecret), false);
      const secondLlmMsgs = seenLlmBodies[1]?.messages || [];
      const modelToolMsg = [...secondLlmMsgs].reverse().find((m) => m.role === "tool");
      assert.ok(modelToolMsg, "Expected tool message sent back to model");
      const parsedModelTool = JSON.parse(modelToolMsg.content);
      assert.equal(parsedModelTool.timeoutMs, undefined, "Model toolReceipt must suppress timeoutMs when errorSensitive");
      assert.equal(parsedModelTool.errorSensitive, undefined, "Model toolReceipt must not leak errorSensitive");
      assert.doesNotMatch(modelToolMsg.content, /mysecret|password=/);

      // 3b) P0-8: Keyword-less known secret past char 600 / before pointer-template rewrite caught via _rawErrorForSecretGate
      //     in server.mjs: private field is immediately deleted, timeoutMs suppressed in BOTH server.log and model receipt!
      {
        const logStartRaw = bLogs.length;
        seenLlmBodies.length = 0;
        failMode = "raw_gate_secret";
        llmStep = 0;
        const rRaw = await fetch(`${bBase}/viewer/chat/send`, {
          method: "POST",
          headers: bViewer,
          body: JSON.stringify({ message: "RUN_SENSITIVE_TIMEOUT" }),
        });
        assert.equal(rRaw.status, 200);
        const sseText = await rRaw.text();
        assert.equal(sseText.includes("_rawErrorForSecretGate"), false);
        assert.equal(sseText.includes(bChatSecret), false);
        const rawLogSlice = bLogs.slice(logStartRaw);
        assert.match(rawLogSlice, /\[clouddive-chat\] tool_error name=browser action=click ms=\d+(?: exit=\d+)? err=\[已隐藏\]/);
        assert.doesNotMatch(rawLogSlice, /timeoutMs=/);
        assert.equal(rawLogSlice.includes(bChatSecret), false);
        assert.equal(rawLogSlice.includes("_rawErrorForSecretGate"), false);
        const mTool = [...(seenLlmBodies[1]?.messages || [])].reverse().find((m) => m.role === "tool");
        assert.ok(mTool);
        const parsedMTool = JSON.parse(mTool.content);
        assert.equal(parsedMTool.timeoutMs, undefined);
        assert.equal(parsedMTool.error, "[已隐藏]");
        assert.equal(parsedMTool._rawErrorForSecretGate, undefined);
        assert.equal(mTool.content.includes(bChatSecret), false);

        // 3b-control) Dual control: unregistered plain value (UnregPlain99) in _rawErrorForSecretGate MUST NOT falsely mask or drop timeoutMs!
        const logStartUnreg = bLogs.length;
        seenLlmBodies.length = 0;
        failMode = "raw_gate_unregistered";
        llmStep = 0;
        const rUnreg = await fetch(`${bBase}/viewer/chat/send`, {
          method: "POST",
          headers: bViewer,
          body: JSON.stringify({ message: "RUN_SENSITIVE_TIMEOUT" }),
        });
        assert.equal(rUnreg.status, 200);
        await rUnreg.text();
        assert.match(bLogs.slice(logStartUnreg), /\[clouddive-chat\] tool_error name=browser action=click ms=\d+ timeoutMs=4000/);

        // 3b-trunc) _rawErrorTruncated: true (>65536B) MUST conservatively suppress timeoutMs & mask error!
        const logStartTrunc = bLogs.length;
        seenLlmBodies.length = 0;
        failMode = "raw_gate_truncated";
        llmStep = 0;
        const rTrunc = await fetch(`${bBase}/viewer/chat/send`, {
          method: "POST",
          headers: bViewer,
          body: JSON.stringify({ message: "RUN_SENSITIVE_TIMEOUT" }),
        });
        assert.equal(rTrunc.status, 200);
        await rTrunc.text();
        assert.match(bLogs.slice(logStartTrunc), /err=\[已隐藏\]/);
        assert.doesNotMatch(bLogs.slice(logStartTrunc), /timeoutMs=/);
        const truncTool = JSON.parse([...(seenLlmBodies[1]?.messages || [])].reverse().find((m) => m.role === "tool").content);
        assert.equal(truncTool.timeoutMs, undefined);
        assert.equal(truncTool.error, "[已隐藏]");

        // 3c) P0-8: continue_on_error: true batch (outer ok===true) with failed sub-step carrying pure keyword-less secret
        //     via _rawErrorForSecretGate -> step 1 error="[已隐藏]", timeoutMs deleted, zero secret, ZERO errorSensitive in HTTP JSON!
        failMode = "coe_batch_raw_secret";
        const coeResp = await fetch(`${bBase}/browser`, {
          method: "POST",
          headers: bBearer,
          body: JSON.stringify({
            action: "batch",
            continue_on_error: true,
            steps: [{ action: "click", ref: 1 }, { action: "url" }],
          }),
        });
        assert.equal(coeResp.status, 200);
        const coeBody = await coeResp.json();
        const coeJson = JSON.stringify(coeBody);
        assert.equal(coeBody.result.ok, true);
        assert.equal(coeBody.result.results[0].error, "[已隐藏]");
        assert.equal(coeBody.result.results[0].timeoutMs, undefined);
        assert.equal(coeBody.result.results[0].errorSensitive, undefined, "HTTP /browser batch must strip errorSensitive");
        assert.equal(coeJson.includes("errorSensitive"), false, "HTTP /browser response must never expose errorSensitive");
        assert.equal(coeJson.includes(bChatSecret), false);
        assert.equal(coeJson.includes("_rawErrorForSecretGate"), false);

        // 3d) P0-8: Viewer nav (`POST /viewer/browser/open` & `POST /viewer/browser/nav`) shares the exact same UDS secret gate!
        //     Keyword-less registered secret AlphaValue42 MUST NOT leak in HTTP 502 error response!
        failMode = "viewer_nav_secret";
        for (const [ep, payload] of [
          ["/viewer/browser/open", { url: "https://example.test", newTab: false }],
          ["/viewer/browser/nav", { action: "open", url: "https://example.test" }],
        ]) {
          const vNav = await fetch(`${bBase}${ep}`, {
            method: "POST",
            headers: bViewer,
            body: JSON.stringify(payload),
          });
          assert.equal(vNav.status, 502);
          const vNavText = await vNav.text();
          assert.equal(vNavText.includes(bChatSecret), false, `${ep} 502 response leaked registered secret!`);
          assert.equal(vNavText.includes("_rawErrorForSecretGate"), false);
          assert.equal(JSON.parse(vNavText).error, "[已隐藏]");
        }
      }

      // 4) P0-3 & P0-1: Implicit-click / mutating browser actions (click, type, upload) AND protected open
      //    (expectedTabId / requireSafeNavigation) MUST NOT replay or invoke real recovery script on literal `Target closed`!
      rmSync(bWakeMarker, { force: true });
      failMode = "cdp_disconnect";
      for (const actBody of [
        { action: "click", ref: 1 },
        { action: "type", ref: 2, value: "hello" },
        { action: "upload", ref: 3, files: ["/tmp/demo.txt"] },
        { action: "open", url: "https://app.example.test/work", expectedTabId: "t1", requireSafeNavigation: true },
      ]) {
        daemonCalls.length = 0;
        const resp = await fetch(`${bBase}/browser`, {
          method: "POST",
          headers: bBearer,
          body: JSON.stringify(actBody),
        });
        assert.equal(resp.status, 200);
        const respJson = await resp.json();
        assert.match(String(respJson?.result?.error || ""), /Target closed/, `Action ${actBody.action} must see literal Target closed`);
        assert.equal(daemonCalls.length, 1, `Action ${actBody.action} must NOT replay whole-step on Target closed`);
        assert.equal(existsSync(bWakeMarker), false, `Action ${actBody.action} must NOT invoke ensureChromeReady / session recovery script`);
      }
    } finally {
      bChild.kill("SIGKILL");
      mockGateLlm.close();
      mockUds.close();
      rmSync(bRunDir, { recursive: true, force: true });
    }
  }

  // -------------------------------------------------------------------------
  // 6c. P0-1 Real server.mjs E2E: offline daemon pure read-only probes
  //     (single `observe_current: true` AND pure probe `batch`) NEVER wake services or markDirty!
  // -------------------------------------------------------------------------
  {
    const pStateDir = join(tmpRoot, "probe-offline-state");
    const pRunDir = mkdtempSync("/tmp/cd-po-");
    const pWorkDir = join(tmpRoot, "probe-offline-work");
    mkdirSync(pStateDir, { recursive: true });
    mkdirSync(pWorkDir, { recursive: true });
    writeFileSync(join(pStateDir, "ready"), "");
    const savedCleanPath = join(pStateDir, "saved-clean");
    writeFileSync(savedCleanPath, "clean\n");
    const wakeMarker = join(tmpRoot, "session-wake-must-not-run");
    const fakeSession = join(tmpRoot, "fake-probe-session.sh");
    writeFileSync(fakeSession, `#!/usr/bin/env bash\ntouch ${JSON.stringify(wakeMarker)}\nexit 0\n`);
    chmodSync(fakeSession, 0o755);

    const pProbe = createServer();
    await new Promise((r) => pProbe.listen(0, "127.0.0.1", r));
    const pPort = pProbe.address().port;
    await new Promise((r) => pProbe.close(r));
    const pToken = "probe-offline-token-0123456789abcdef";
    const pChild = spawn(process.execPath, [SERVER_SCRIPT], {
      env: {
        ...process.env,
        CLOUDDIVE_HOST: "127.0.0.1",
        CLOUDDIVE_PORT: String(pPort),
        CLOUDDIVE_STATE_DIR: pStateDir,
        CLOUDDIVE_RUN_DIR: pRunDir,
        CLOUDDIVE_CWD: pWorkDir,
        CLOUDDIVE_SESSION_SCRIPT: fakeSession,
        CLOUDDIVE_API_TOKEN: pToken,
        CLOUDDIVE_EPHEMERAL: "1",
        CLOUDDIVE_IDLE_TIMEOUT_MS: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const pBase = `http://127.0.0.1:${pPort}`;
    const pHeaders = { authorization: `Bearer ${pToken}`, "content-type": "application/json" };
    try {
      for (let i = 0; i < 40; i++) {
        try { if ((await fetch(`${pBase}/health`)).status === 200) break; } catch {}
        await new Promise((r) => setTimeout(r, 80));
      }
      // Single `url` with `observe_current: true` (WITHOUT `foreground_probe`) -> 0 wake, 0 markDirty!
      const obsSingle = await fetch(`${pBase}/browser`, {
        method: "POST",
        headers: pHeaders,
        body: JSON.stringify({ action: "url", observe_current: true }),
      });
      assert.equal(obsSingle.status, 200);
      const obsSingleJson = await obsSingle.json();
      assert.equal(obsSingleJson.result.foregroundKnown, false);
      assert.equal(obsSingleJson.result.foregroundReason, "daemon_unavailable");
      assert.equal(existsSync(wakeMarker), false, "observe_current:true probe must NOT wake desktop services");
      assert.equal(existsSync(savedCleanPath), true, "observe_current:true probe must NOT markDirty");

      // Pure read-only probe batch (`[{ action: "url", observe_current: true }]`) -> 0 wake, 0 markDirty!
      const obsBatch = await fetch(`${pBase}/browser`, {
        method: "POST",
        headers: pHeaders,
        body: JSON.stringify({ action: "batch", steps: [{ action: "url", observe_current: true }] }),
      });
      assert.equal(obsBatch.status, 200);
      const obsBatchJson = await obsBatch.json();
      assert.equal(obsBatchJson.result.ok, true);
      assert.equal(obsBatchJson.result.results[0].foregroundKnown, false);
      assert.equal(obsBatchJson.result.results[0].foregroundReason, "daemon_unavailable");
      assert.equal(existsSync(wakeMarker), false, "Pure read-only probe batch must NOT wake desktop services");
      assert.equal(existsSync(savedCleanPath), true, "Pure read-only probe batch must NOT markDirty");

      // P0-1: Daemon ONLINE while Chrome is OFFLINE -> `batch([{ action: "title", observe_current: true }])`
      // MUST NOT invoke ensureChromeReady / session script and MUST NOT markDirty!
      const pAutoSock = join(pRunDir, "automation.sock");
      const titleProbeCalls = [];
      const controlSyncEvents = [];
      const detachEvents = [];
      let pendingHoldReply = null;
      let onHoldEntered = null;
      let pUdsMode = "chrome_offline";
      const pOnlineUds = createNetServer((conn) => {
        conn.on("error", () => {});
        let buf = "";
        conn.setEncoding("utf8");
        conn.on("data", (chunk) => {
          buf += chunk;
          let nl;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const raw = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!raw) continue;
            const req = JSON.parse(raw);
            let result = { ok: true };
            if (req.method === "system.ping") {
              result = { ok: true, pid: process.pid, chromeConnected: pUdsMode === "online_ok" || pUdsMode === "hold_until_takeover_sync", display: ":99" };
            } else if (req.method === "control.sync") {
              controlSyncEvents.push({ params: req.params, whileInflight: Boolean(pendingHoldReply) });
              conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { ok: true } })}\n`);
              if (pendingHoldReply && req.params?.control === "user") {
                const finish = pendingHoldReply;
                pendingHoldReply = null;
                finish({
                  exitCode: 125,
                  handoff: true,
                  result: { ok: false, handoff: true, error: "Desktop is currently under human control (revision revoked)." },
                });
              }
              continue;
            } else if (req.method === "browser.detach") {
              detachEvents.push(Date.now());
              result = { ok: true };
            } else if (req.method === "browser.execute") {
              const reqArgs = req.params?.args || {};
              titleProbeCalls.push(reqArgs);
              if (pUdsMode === "hold_until_takeover_sync") {
                const reqId = req.id;
                pendingHoldReply = (resObj) => {
                  try {
                    conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: reqId, result: resObj })}\n`);
                  } catch {}
                };
                if (onHoldEntered) {
                  const cb = onHoldEntered;
                  onHoldEntered = null;
                  cb();
                }
                continue;
              } else if (pUdsMode === "target_closed") {
                result = {
                  exitCode: 1,
                  result: { ok: false, action: reqArgs.action || "open", error: "Target closed: browser has been closed" },
                };
              } else if (pUdsMode === "online_ok") {
                // Mirror Python strict boolean semantics (`args.get(...) is True`)!
                const pyStrictProbe = reqArgs.foreground_probe === true || reqArgs.observe_current === true;
                result = {
                  exitCode: 0,
                  result: {
                    ok: true,
                    action: reqArgs.action || "url",
                    url: "https://app.example.test/online",
                    pyStrictProbe,
                  },
                };
              } else {
                // Simulate Chrome offline / CDP disconnected error!
                result = {
                  exitCode: 1,
                  result: { ok: false, action: reqArgs.action || "title", error: "connect_over_cdp ECONNREFUSED 127.0.0.1:9222" },
                };
              }
            }
            conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
          }
        });
      });
      await new Promise((r) => pOnlineUds.listen(pAutoSock, r));
      try {
        pUdsMode = "chrome_offline";
        rmSync(wakeMarker, { force: true });
        writeFileSync(savedCleanPath, "clean\n");
        titleProbeCalls.length = 0;
        const titleBatchResp = await fetch(`${pBase}/browser`, {
          method: "POST",
          headers: pHeaders,
          body: JSON.stringify({ action: "batch", steps: [{ action: "title", observe_current: true }] }),
        });
        assert.equal(titleBatchResp.status, 200);
        assert.equal(titleProbeCalls.length, 1, "Pure read-only title probe batch must NOT retry after ensureChromeReady");
        assert.equal(existsSync(wakeMarker), false, "Pure read-only title probe batch must NOT trigger ensureChromeReady / session script");
        assert.equal(existsSync(savedCleanPath), true, "Pure read-only title probe batch must NOT markDirty");

        // P0-1 through real Node server.mjs: protected `open` returning literal `Target closed` ->
        // UDS calls === 1 AND real recovery script wakeMarker === false!
        pUdsMode = "target_closed";
        rmSync(wakeMarker, { force: true });
        titleProbeCalls.length = 0;
        const protOpenResp = await fetch(`${pBase}/browser`, {
          method: "POST",
          headers: pHeaders,
          body: JSON.stringify({
            action: "open",
            url: "https://app.example.test/work",
            expectedTabId: "t1",
            requireSafeNavigation: true,
          }),
        });
        assert.equal(protOpenResp.status, 200);
        const protOpenJson = await protOpenResp.json();
        assert.match(String(protOpenJson?.result?.error || ""), /Target closed/);
        assert.equal(titleProbeCalls.length, 1, "Protected open must execute UDS exactly ONCE on literal Target closed (0 replay)");
        assert.equal(existsSync(wakeMarker), false, "Protected open must NOT invoke ensureChromeReady / session script");

        // P0-1 strict boolean semantics in Node server.mjs (matching Python `is True`) using ONLINE mock UDS
        // returning normal ok:true responses (NEVER ECONNREFUSED) with per-case state reset!
        pUdsMode = "online_ok";
        // Positive control: boolean `observe_current: true` stays on pure read-only probe path (0 markDirty, 0 wake)
        rmSync(wakeMarker, { force: true });
        writeFileSync(savedCleanPath, "clean\n");
        titleProbeCalls.length = 0;
        const boolProbeResp = await fetch(`${pBase}/browser`, {
          method: "POST",
          headers: pHeaders,
          body: JSON.stringify({ action: "url", observe_current: true }),
        });
        assert.equal(boolProbeResp.status, 200);
        const boolProbeJson = await boolProbeResp.json();
        assert.equal(boolProbeJson.result.ok, true);
        assert.equal(boolProbeJson.result.pyStrictProbe, true);
        assert.equal(titleProbeCalls.length, 1);
        assert.equal(existsSync(wakeMarker), false);
        assert.equal(existsSync(savedCleanPath), true, "Boolean observe_current:true MUST NOT markDirty");

        // Negative cases: non-boolean `"true"` / `"false"` MUST NOT take pure read-only probe path on EITHER Node or Python!
        for (const nbPayload of [
          { action: "url", foreground_probe: "true" },
          { action: "url", observe_current: "true" },
          { action: "url", observe_current: "false" },
        ]) {
          rmSync(wakeMarker, { force: true });
          writeFileSync(savedCleanPath, "clean\n");
          titleProbeCalls.length = 0;
          const nbResp = await fetch(`${pBase}/browser`, {
            method: "POST",
            headers: pHeaders,
            body: JSON.stringify(nbPayload),
          });
          assert.equal(nbResp.status, 200);
          const nbJson = await nbResp.json();
          assert.equal(nbJson.result.ok, true, `Online mock must return normal ok:true for ${JSON.stringify(nbPayload)}`);
          assert.equal(nbJson.result.foregroundReason, undefined);
          assert.equal(nbJson.result.pyStrictProbe, false, `Python strict-bool parity for ${JSON.stringify(nbPayload)}`);
          assert.equal(titleProbeCalls.length, 1);
          assert.equal(existsSync(wakeMarker), false, "Online UDS must not invoke wake script");
          assert.equal(existsSync(savedCleanPath), false, `Non-boolean ${JSON.stringify(nbPayload)} must take non-probe path (markDirty removes saved-clean)`);
        }

        // P0-1 E2E through real Node server.mjs: human takeover while protected `open` is in-flight
        // (delayed detach) IMMEDIATELY pushes `control.sync { control: "user", revision >= 1 }` to daemon
        // while `browser.execute` is still in-flight, and returns HTTP 409 + handoff=true!
        pUdsMode = "hold_until_takeover_sync";
        controlSyncEvents.length = 0;
        detachEvents.length = 0;
        const holdEntered = new Promise((r) => { onHoldEntered = r; });
        const inflightOpenPromise = fetch(`${pBase}/browser`, {
          method: "POST",
          headers: pHeaders,
          body: JSON.stringify({
            action: "open",
            url: "https://app.example.test/work",
            expectedTabId: "t1",
            requireSafeNavigation: true,
          }),
        });
        await holdEntered;
        // Trigger human takeover while protected open is in-flight (server delays browser.detach!):
        const ctrlResp = await fetch(`${pBase}/control`, {
          method: "POST",
          headers: pHeaders,
          body: JSON.stringify({ control: "user" }),
        });
        assert.equal(ctrlResp.status, 200);
        const inflightOpenResp = await inflightOpenPromise;
        assert.equal(inflightOpenResp.status, 409, "Revoked in-flight protected open must return HTTP 409");
        const inflightOpenJson = await inflightOpenResp.json();
        assert.equal(inflightOpenJson.handoff, true);
        assert.ok(
          controlSyncEvents.some((e) => e.params?.control === "user" && e.whileInflight === true && Number(e.params?.revision) >= 1),
          `server.mjs must push control.sync(user) IMMEDIATELY while browser.execute is in-flight: ${JSON.stringify(controlSyncEvents)}`,
        );
      } finally {
        pOnlineUds.close();
      }
    } finally {
      pChild.kill("SIGKILL");
      rmSync(pRunDir, { recursive: true, force: true });
    }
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

  console.log("PASS test_chat_agent.mjs (4-tier chat-secrets, CNB private 403 gate, bare-git independent/shared persist, YAML/.cnb.yml merge, ReAct SSE loop/vision/cap/handoff/abort, viewer-chat XSS guard, server.mjs E2E)");
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
