#!/usr/bin/env node
// Server-side AI Chat configuration, multi-provider auto-discovery, masked public view,
// and CNB private-repo secret persistence (memory / independent / shared) for CloudDive.
// NEVER exposed under CLIENT_VIEWER_MODULES. Never writes keys to /workspace, Release, or stdout.

import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { LLM_SECRET_CATEGORIES } from "./env-policy.mjs";
import { parseEphemeralFlag, parseTruthyFlag } from "./desktop-env.mjs";

const execFileAsync = promisify(execFile);

export const CHAT_SECRET_ENV_KEYS = Object.freeze([
  ...new Set([
    ...(LLM_SECRET_CATEGORIES.chatConfig || []),
    ...Object.values(LLM_SECRET_CATEGORIES).flat(),
  ]),
]);

export const CHAT_PROVIDER_ORDER = Object.freeze([
  "qwen",
  "deepseek",
  "ark",
  "zhipu",
  "openai",
  "gemini",
  "openrouter",
  "cnb",
  "custom",
]);

export const CHAT_PROVIDERS = Object.freeze({
  qwen: Object.freeze({
    id: "qwen",
    label: "通义千问 (Qwen / 阿里云百炼)",
    shortLabel: "Qwen",
    regionHint: "中国直连",
    envKeys: Object.freeze(["DASHSCOPE_API_KEY"]),
    defaultBaseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultModel: "qwen-plus",
    defaultVisionModel: "qwen-vl-max",
    supportsVision: true,
    apiKeyRequired: true,
    suggestedModels: Object.freeze(["qwen-plus", "qwen-max", "qwen-turbo", "qwen-vl-max"]),
  }),
  deepseek: Object.freeze({
    id: "deepseek",
    label: "DeepSeek",
    shortLabel: "DeepSeek",
    regionHint: "中国直连",
    envKeys: Object.freeze(["DEEPSEEK_API_KEY"]),
    defaultBaseUrl: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
    defaultVisionModel: "",
    supportsVision: false,
    apiKeyRequired: true,
    suggestedModels: Object.freeze(["deepseek-chat", "deepseek-reasoner"]),
  }),
  ark: Object.freeze({
    id: "ark",
    label: "火山方舟 (豆包 / Ark)",
    shortLabel: "Ark",
    regionHint: "中国直连",
    envKeys: Object.freeze(["ARK_API_KEY", "VOLC_API_KEY", "DOUBAO_API_KEY", "VOLCENGINE_API_KEY"]),
    defaultBaseUrl: "https://ark.cn-beijing.volces.com/api/v3",
    defaultModel: "",
    defaultVisionModel: "",
    supportsVision: true,
    apiKeyRequired: true,
    modelHint: "需填模型名或接入点 ID (如 ep-... / doubao-seed-1-6-250615)",
    suggestedModels: Object.freeze(["doubao-seed-1-6-250615", "doubao-1-5-pro-32k-250115"]),
  }),
  zhipu: Object.freeze({
    id: "zhipu",
    label: "智谱 AI (GLM)",
    shortLabel: "GLM",
    regionHint: "中国直连",
    envKeys: Object.freeze(["ZHIPU_API_KEY"]),
    defaultBaseUrl: "https://open.bigmodel.cn/api/paas/v4",
    defaultModel: "glm-4-plus",
    defaultVisionModel: "glm-4v-plus",
    supportsVision: true,
    apiKeyRequired: true,
    suggestedModels: Object.freeze(["glm-4-plus", "glm-4-air", "glm-4v-plus"]),
  }),
  openai: Object.freeze({
    id: "openai",
    label: "OpenAI",
    shortLabel: "OpenAI",
    regionHint: "Global",
    envKeys: Object.freeze(["OPENAI_API_KEY"]),
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o-mini",
    defaultVisionModel: "gpt-4o-mini",
    supportsVision: true,
    apiKeyRequired: true,
    suggestedModels: Object.freeze(["gpt-4o-mini", "gpt-4o", "gpt-4.1-mini"]),
  }),
  gemini: Object.freeze({
    id: "gemini",
    label: "Google Gemini",
    shortLabel: "Gemini",
    regionHint: "Global",
    envKeys: Object.freeze(["GEMINI_API_KEY", "GOOGLE_API_KEY"]),
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    defaultModel: "gemini-2.5-flash",
    defaultVisionModel: "gemini-2.5-flash",
    supportsVision: true,
    apiKeyRequired: true,
    suggestedModels: Object.freeze(["gemini-2.5-flash", "gemini-2.5-pro"]),
  }),
  openrouter: Object.freeze({
    id: "openrouter",
    label: "OpenRouter",
    shortLabel: "OpenRouter",
    regionHint: "Global",
    envKeys: Object.freeze(["OPENROUTER_API_KEY"]),
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "openai/gpt-4o-mini",
    defaultVisionModel: "openai/gpt-4o-mini",
    supportsVision: true,
    apiKeyRequired: true,
    suggestedModels: Object.freeze([
      "openai/gpt-4o-mini",
      "anthropic/claude-3.7-sonnet",
      "google/gemini-2.5-flash",
    ]),
  }),
  cnb: Object.freeze({
    id: "cnb",
    label: "CNB 内置 AI (免费 AI Credits)",
    shortLabel: "CNB AI",
    regionHint: "CNB 流水线直连",
    envKeys: Object.freeze([]),
    defaultBaseUrl: "",
    defaultModel: "hy4-flash",
    defaultVisionModel: "hy4-flash",
    supportsVision: true,
    apiKeyRequired: false,
    pipelineManaged: true,
    suggestedModels: Object.freeze(["hy4-flash"]),
  }),
  custom: Object.freeze({
    id: "custom",
    label: "自定义 OpenAI 兼容接口",
    shortLabel: "Custom",
    regionHint: "自定义",
    envKeys: Object.freeze(["CLOUDDIVE_CHAT_API_KEY"]),
    defaultBaseUrl: "",
    defaultModel: "",
    defaultVisionModel: "",
    supportsVision: true,
    apiKeyRequired: false,
    suggestedModels: Object.freeze([]),
  }),
});

export const CNB_AI_UNAVAILABLE = "CNB 内置 AI 仅在 CNB 流水线中可用，请检查流水线环境或切换供应商。";

export function isCnbPipelineAiAvailable(env = process.env) {
  return ["CNB_BUILD_ID", "CNB_REPO_SLUG", "CNB_TOKEN"].every((key) => Boolean(String(env?.[key] ?? "").trim()));
}

export class ChatSecretError extends Error {
  constructor(message, statusCode = 400, code = "CHAT_CONFIG_ERROR", details = null) {
    super(message);
    this.name = "ChatSecretError";
    this.statusCode = statusCode;
    this.code = code;
    if (details && typeof details === "object") {
      if (typeof details.reason === "string" && details.reason) this.reason = details.reason;
      this.details = details;
    }
  }
}

export function maskApiKey(key) {
  const s = String(key ?? "").trim();
  if (!s) return "";
  if (s.length <= 4) return "****";
  if (s.length <= 8) return `****${s.slice(-2)}`;
  return `****${s.slice(-4)}`;
}

export function redactChatSecrets(text, secrets = []) {
  let out = String(text ?? "");
  for (const s of secrets) {
    const clean = String(s ?? "").trim();
    if (clean.length >= 4) {
      out = out.replaceAll(clean, "[REDACTED]");
    }
  }
  return out
    .replace(/\b(https?:\/\/)[^/\s@]+@/gi, "$1***@")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|AKIA)[A-Za-z0-9._-]+/g, "[REDACTED]");
}

function validateSingleLine(raw, label, { allowEmpty = false, maxLen = 256 } = {}) {
  if (raw === undefined || raw === null) {
    if (allowEmpty) return "";
    throw new ChatSecretError(`${label} is required.`, 400, "INVALID_ARGUMENT");
  }
  const s = String(raw).trim();
  if (!s) {
    if (allowEmpty) return "";
    throw new ChatSecretError(`${label} cannot be empty.`, 400, "INVALID_ARGUMENT");
  }
  if (/[\r\n\x00-\x1f\x7f]/.test(s)) {
    throw new ChatSecretError(`${label} must be a single line without control characters.`, 400, "INVALID_ARGUMENT");
  }
  if (s.length > maxLen) {
    throw new ChatSecretError(`${label} exceeds maximum length (${maxLen}).`, 400, "INVALID_ARGUMENT");
  }
  return s;
}

export function validateHttpBaseUrl(raw, { allowEmpty = false } = {}) {
  const s = validateSingleLine(raw, "baseUrl", { allowEmpty, maxLen: 512 });
  if (!s) return "";
  if (/\s/.test(s)) {
    throw new ChatSecretError("baseUrl must not contain whitespace.", 400, "INVALID_BASE_URL");
  }
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new ChatSecretError(`Invalid baseUrl '${redactChatSecrets(s)}'. Expected an http:// or https:// URL.`, 400, "INVALID_BASE_URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ChatSecretError("baseUrl must use http:// or https://.", 400, "INVALID_BASE_URL");
  }
  if (!parsed.hostname) {
    throw new ChatSecretError("baseUrl must include a hostname.", 400, "INVALID_BASE_URL");
  }
  return s.replace(/\/+$/, "");
}

export function redactBaseUrl(rawUrl) {
  const s = String(rawUrl ?? "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "[redacted-invalid-url]";
    const pathname = u.pathname && u.pathname !== "/" ? u.pathname.replace(/\/+$/, "") : "";
    if (u.username || u.password) {
      return `${u.protocol}//***@${u.host}${pathname}`;
    }
    return `${u.origin}${pathname}`;
  } catch {
    return s.replace(/\b(https?:\/\/)[^/\s@]+@/gi, "$1***@").replace(/\/+$/, "");
  }
}

function stripBaseUrlUserinfo(rawUrl) {
  const s = String(rawUrl ?? "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    const pathname = u.pathname && u.pathname !== "/" ? u.pathname.replace(/\/+$/, "") : "";
    return `${u.origin}${pathname}`;
  } catch {
    return "";
  }
}

function extractUrlSecretParts(rawUrl) {
  const s = String(rawUrl ?? "").trim();
  if (!s) return [];
  try {
    const u = new URL(s);
    if (!u.username && !u.password) return [];
    const out = [];
    if (u.password) {
      out.push(u.password);
      try {
        const dec = decodeURIComponent(u.password);
        if (dec && dec !== u.password) out.push(dec);
      } catch {}
    }
    if (u.username && u.password) {
      out.push(`${u.username}:${u.password}`);
    }
    return out;
  } catch {
    return [];
  }
}

export function isLoopbackHttpUrl(rawUrl) {
  const s = String(rawUrl ?? "").trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (host === "localhost" || host === "127.0.0.1" || host === "::1") return true;
    const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (m) {
      return Number(m[1]) <= 255 && Number(m[2]) <= 255 && Number(m[3]) <= 255;
    }
    return false;
  } catch {
    return false;
  }
}

export function resolveOpenAiEnvBaseUrl(env = process.env) {
  const candidates = [
    ["OPENAI_BASE_URL", String(env?.OPENAI_BASE_URL ?? "").trim()],
    ["OPENAI_API_BASE", String(env?.OPENAI_API_BASE ?? "").trim()],
  ];
  for (const [envName, raw] of candidates) {
    if (!raw) continue;
    try {
      const valid = validateHttpBaseUrl(raw);
      if (!valid) continue;
      const parsed = new URL(valid);
      const hasUserinfo = Boolean(parsed.username || parsed.password);
      const fetchBaseUrl = hasUserinfo ? stripBaseUrlUserinfo(valid) : valid;
      const redactedBaseUrl = redactBaseUrl(valid);
      return {
        baseUrl: fetchBaseUrl,
        redactedBaseUrl,
        envName,
        hasUserinfo,
        isLoopback: isLoopbackHttpUrl(fetchBaseUrl),
        secretParts: extractUrlSecretParts(valid),
      };
    } catch {
      // Invalid URL in OPENAI_BASE_URL / OPENAI_API_BASE is safely ignored
    }
  }
  return {
    baseUrl: "",
    redactedBaseUrl: "",
    envName: "",
    hasUserinfo: false,
    isLoopback: false,
    secretParts: [],
  };
}

export function buildModelsUrl(baseUrl) {
  const clean = String(baseUrl ?? "").trim().replace(/\/+$/, "");
  if (!clean) return "";
  const stripped = clean.replace(/\/chat\/completions$/i, "").replace(/\/+$/, "");
  if (!stripped) return "";
  if (/\/models$/i.test(stripped)) return stripped;
  return `${stripped}/models`;
}

export function extractModelIdsFromPayload(payload) {
  if (!payload || typeof payload !== "object") return [];
  const rawList = Array.isArray(payload)
    ? payload
    : Array.isArray(payload.data)
      ? payload.data
      : Array.isArray(payload.models)
        ? payload.models
        : [];
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    let id = "";
    if (typeof item === "string") {
      id = item.trim();
    } else if (item && typeof item === "object") {
      if (typeof item.id === "string" && item.id.trim()) {
        id = item.id.trim();
      } else if (typeof item.name === "string" && item.name.trim()) {
        id = item.name.trim().replace(/^models\//, "");
      }
    }
    if (!id || id.length > 160 || /[\r\n\x00-\x1f\x7f]/.test(id)) continue;
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

// Match the model family, not an arbitrary gateway namespace. Opaque endpoints
// cannot be classified safely from their provider alone.
const SPECIALIZED_MODEL = /(?:^|[-_.:])(?:embeddings?|rerank(?:er)?|tts|asr|transcribe|whisper|cosyvoice|paraformer|sensevoice|sambert|wanx|dall-?e|imagen|cogview|cogvideo|flux|sdxl|sora|veo|kling|moderation|realtime|audio-only|ocr|translation|qwen(?:\d+(?:\.\d+)?)?-mt|gpt-image|qwen-image|image-generation|gemini-[0-9.]+-(?:flash|pro)-image)(?=$|[-_.:\d])/i;
const VISION_CHAT = /^(?:qwen(?:\d+(?:\.\d+)?)?-vl|gpt-(?:4o|4\.1|5(?:\.\d+)?)|gemini-(?:2\.5-(?:flash|pro)|3(?:\.\d+)?)|claude-(?:3[.-][57]-sonnet|(?:sonnet|opus)-4)|glm-4(?:\.5)?v|doubao-(?:seed-1-6|1-5-vision))(?=$|[-_:])/i;
const TEXT_CHAT = /^(?:qwen-(?:plus|max|turbo)|qwen3-coder|deepseek-(?:chat|reasoner)|glm-4-(?:plus|air)|doubao-1-5-pro)(?=$|[-_:])/i;

export function classifyChatModelCapability(modelId, provider) {
  const id = String(modelId ?? "").trim();
  const name = id.split("/").pop().replaceAll("_", "-");
  if (!name || (!/^ep-/i.test(name) && SPECIALIZED_MODEL.test(name))) {
    return { id, tier: "excluded", vision: false, toolsExpected: false, badge: "专用模型" };
  }
  if (VISION_CHAT.test(name) || (provider === "cnb" && /^hy4/i.test(name))) {
    return { id, tier: "recommended", vision: true, toolsExpected: true, badge: "工具 + 视觉" };
  }
  if (TEXT_CHAT.test(name)) {
    return { id, tier: "text_only", vision: false, toolsExpected: true, badge: "仅文本" };
  }
  return { id, tier: "other", vision: null, toolsExpected: null, badge: "未验证" };
}

export function filterAndRankChatModels(modelIds, provider, currentModel = "") {
  const ids = extractModelIdsFromPayload(modelIds);
  const items = [];
  const rank = { recommended: 0, text_only: 1, other: 2 };
  for (const id of ids) {
    const item = classifyChatModelCapability(id, provider);
    if (item.tier !== "excluded") items.push(item);
  }
  // Keep the upstream order within each tier, including on cached responses.
  items.sort((a, b) => rank[a.tier] - rank[b.tier]);
  return { models: items.map(({ id }) => id), items, filteredOutCount: ids.length - items.length, currentModel };
}

function buildFallbackModelsList(currentModel, suggestedModels = []) {
  const seen = new Set();
  const out = [];
  for (const candidate of [currentModel, ...(Array.isArray(suggestedModels) ? suggestedModels : [])]) {
    const id = String(candidate ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function stripBearerPrefix(raw) {
  const s = String(raw ?? "").trim();
  return /^bearer\s+/i.test(s) ? s.replace(/^bearer\s+/i, "").trim() : s;
}

export function classifyChatTestError(status, detail = "") {
  const low = `${status || ""} ${detail || ""}`.toLowerCase();
  if (status === 401 || /invalid[_ -]?api[_ -]?key|unauthorized|unauthenticated|incorrect api key|authentication|鉴权|密钥无效/.test(low)) {
    return { errorCode: "INVALID_API_KEY", message: "API Key 无效或已过期，请检查后重试。" };
  }
  if (status === 402 || /insufficient[_ -]?(?:quota|balance|credit|funds)|billing|arrears|余额不足|欠费|配额|额度/.test(low)) {
    return { errorCode: "QUOTA_EXCEEDED", message: "账号余额不足或额度已用尽。" };
  }
  if (status === 403 || /forbidden|access[_ -]?denied|permission[_ -]?denied|无权限/.test(low)) {
    return { errorCode: "ACCESS_DENIED", message: "API Key 无权访问该模型或接口（HTTP 403）。" };
  }
  if (status === 404 || /model[_ -]?not[_ -]?found|does not exist|not found|模型不存在/.test(low)) {
    return { errorCode: "MODEL_NOT_FOUND", message: "模型名称不存在或尚未开通，请检查模型 ID。" };
  }
  if (status === 429 || /rate[_ -]?limit|too many requests|限流/.test(low)) {
    return { errorCode: "RATE_LIMITED", message: "请求被限流（HTTP 429），密钥有效但当前频率受限。" };
  }
  if (/timeout|timed out|abort|etimedout/.test(low)) {
    return { errorCode: "TIMEOUT", message: "连接接口超时（如为海外模型，可能受当前出口网络限制）。" };
  }
  if (/enotfound|econnrefused|econnreset|fetch failed|network|dns/.test(low)) {
    return { errorCode: "NETWORK_UNREACHABLE", message: "无法连接到接口地址，请检查 Base URL 或当前网络。" };
  }
  return {
    errorCode: status ? `HTTP_${status}` : "CONNECTION_FAILED",
    message: detail ? `连接校验失败：${detail.slice(0, 140)}` : "连接校验失败，请检查配置。",
  };
}

/**
 * Live connectivity & model discovery check for any Chat AI provider.
 * Uses GET /models first (0 token cost), falling back to a minimal max_tokens=1 completion probe when needed.
 * Never follows HTTP redirects (prevents credential exfiltration) and redacts all secrets.
 */
export async function testChatConnection({
  provider = "openai",
  baseUrl = "",
  apiKey = "",
  model = "",
  env = process.env,
  fetchImpl = globalThis.fetch,
  timeoutMs = 8000,
} = {}) {
  const startedAt = Date.now();
  const providerId = String(provider || "openai").trim().toLowerCase() || "openai";
  const spec = CHAT_PROVIDERS[providerId] || null;
  if (!spec) {
    return { ok: false, errorCode: "INVALID_PROVIDER", message: `不支持的模型供应商：${providerId}`, latencyMs: 0, models: [] };
  }

  const cleanModel = String(model ?? "").trim();
  const cleanKey = stripBearerPrefix(apiKey);
  const secrets = [...new Set([cleanKey, ...extractUrlSecretParts(baseUrl), String(env?.CNB_TOKEN || "").trim()].filter(Boolean))];
  const clampedTimeout = Math.max(1000, Math.min(20_000, Number(timeoutMs) || 8000));

  if (spec.pipelineManaged) {
    const avail = isCnbPipelineAiAvailable(env);
    if (!avail) {
      return {
        ok: false,
        provider: providerId,
        errorCode: "CNB_AI_UNAVAILABLE",
        message: CNB_AI_UNAVAILABLE,
        latencyMs: Date.now() - startedAt,
        models: [],
      };
    }
    const endpoint = (String(env?.CNB_API_ENDPOINT || "").trim() || "https://api.cnb.cool").replace(/\/+$/, "");
    const cnbBase = `${endpoint}/${encodeSlugPath(String(env?.CNB_REPO_SLUG || "").trim())}/-/ai`;
    const targetModel = cleanModel || spec.defaultModel;
    const cnbToken = String(env?.CNB_TOKEN || "").trim();
    try {
      const resp = await fetchImpl(`${cnbBase}/chat/completions`, {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          authorization: `Bearer ${cnbToken}`,
        },
        body: JSON.stringify({
          model: targetModel,
          messages: [{ role: "user", content: "ping" }],
          max_tokens: 1,
          stream: false,
        }),
        signal: AbortSignal.timeout(clampedTimeout),
      });
      const latencyMs = Date.now() - startedAt;
      if (resp && resp.ok) {
        return {
          ok: true,
          provider: providerId,
          model: targetModel,
          latencyMs,
          models: [...spec.suggestedModels],
          liveModels: false,
          message: `CNB 内置 AI 连通正常（${latencyMs}ms）`,
        };
      }
      const txt = await resp?.text?.().catch(() => "") || "";
      const classified = classifyChatTestError(resp?.status || 0, redactChatSecrets(txt, secrets));
      return {
        ok: false,
        provider: providerId,
        status: resp?.status || 0,
        latencyMs,
        models: [...spec.suggestedModels],
        ...classified,
      };
    } catch (err) {
      const msg = redactChatSecrets(err instanceof Error ? err.message : String(err), secrets);
      return {
        ok: false,
        provider: providerId,
        latencyMs: Date.now() - startedAt,
        models: [...spec.suggestedModels],
        ...classifyChatTestError(0, msg),
      };
    }
  }

  const rawBase = String(baseUrl || spec.defaultBaseUrl || "").trim();
  let validatedBase;
  try {
    validatedBase = validateHttpBaseUrl(rawBase);
  } catch (err) {
    return {
      ok: false,
      provider: providerId,
      errorCode: "INVALID_BASE_URL",
      message: err instanceof Error ? err.message : "Base URL 格式无效（须为 https:// 地址）。",
      latencyMs: Date.now() - startedAt,
      models: [],
    };
  }
  const safeBase = stripBaseUrlUserinfo(validatedBase) || validatedBase;
  const keylessOk = providerId === "custom" || (providerId === "openai" && isLoopbackHttpUrl(safeBase));
  if (!cleanKey && !keylessOk) {
    return {
      ok: false,
      provider: providerId,
      errorCode: "MISSING_API_KEY",
      message: "请先填写 API Key。",
      latencyMs: Date.now() - startedAt,
      models: [],
    };
  }

  const headers = { accept: "application/json" };
  if (cleanKey) headers.authorization = `Bearer ${cleanKey}`;

  // Step 1: Try GET /models (0 token cost + live model discovery)
  const modelsUrl = buildModelsUrl(safeBase);
  let discoveredModels = [];
  let modelsHttpStatus = 0;
  let modelsErrDetail = "";
  if (modelsUrl) {
    try {
      const resp = await fetchImpl(modelsUrl, {
        method: "GET",
        redirect: "error",
        headers,
        signal: AbortSignal.timeout(Math.min(clampedTimeout, 6000)),
      });
      modelsHttpStatus = resp?.status ?? 0;
      if (resp && resp.ok) {
        const data = await resp.json().catch(() => null);
        const rawList = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
        const ids = [];
        const seen = new Set();
        for (const item of rawList) {
          const id = typeof item === "string" ? item.trim() : String(item?.id ?? item?.name ?? "").trim();
          if (!id || seen.has(id) || id.length > 160 || /[\r\n\x00-\x1f\x7f]/.test(id)) continue;
          seen.add(id);
          ids.push(id);
          if (ids.length >= 120) break;
        }
        discoveredModels = ids;
        const latencyMs = Date.now() - startedAt;
        // If no explicit model given, or explicit model is verified in returned /models list -> immediate success (0 tokens spent!)
        if (!cleanModel || discoveredModels.includes(cleanModel)) {
          return {
            ok: true,
            provider: providerId,
            model: cleanModel || discoveredModels[0] || spec.defaultModel,
            latencyMs,
            models: discoveredModels,
            liveModels: true,
            message: `校验通过（${latencyMs}ms，发现 ${discoveredModels.length} 个可用模型）`,
          };
        }
      } else if (modelsHttpStatus === 401 || modelsHttpStatus === 402 || modelsHttpStatus === 403) {
        const txt = await resp?.text?.().catch(() => "") || "";
        const classified = classifyChatTestError(modelsHttpStatus, redactChatSecrets(txt, secrets));
        return {
          ok: false,
          provider: providerId,
          status: modelsHttpStatus,
          latencyMs: Date.now() - startedAt,
          models: [],
          ...classified,
        };
      } else {
        modelsErrDetail = await resp?.text?.().catch(() => "") || "";
      }
    } catch (err) {
      modelsErrDetail = redactChatSecrets(err instanceof Error ? err.message : String(err), secrets);
    }
  }

  // Step 2: Minimal completion probe (max_tokens=1) when model wasn't in /models or /models isn't supported (e.g. Ark / proxies)
  const targetModel = cleanModel || spec.defaultModel;
  if (!targetModel) {
    if (modelsHttpStatus >= 200 && modelsHttpStatus < 300) {
      const latencyMs = Date.now() - startedAt;
      return { ok: true, provider: providerId, latencyMs, models: discoveredModels, liveModels: discoveredModels.length > 0, message: `连通正常（${latencyMs}ms），请填写模型 ID` };
    }
    return {
      ok: false,
      provider: providerId,
      status: modelsHttpStatus,
      latencyMs: Date.now() - startedAt,
      models: discoveredModels,
      ...classifyChatTestError(modelsHttpStatus, modelsErrDetail),
    };
  }

  const chatUrl = `${safeBase.replace(/\/+$/, "")}/chat/completions`;
  try {
    const resp = await fetchImpl(chatUrl, {
      method: "POST",
      redirect: "error",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({
        model: targetModel,
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 1,
        stream: false,
      }),
      signal: AbortSignal.timeout(clampedTimeout),
    });
    const latencyMs = Date.now() - startedAt;
    if (resp && resp.ok) {
      return {
        ok: true,
        provider: providerId,
        model: targetModel,
        latencyMs,
        models: discoveredModels.length ? discoveredModels : [targetModel],
        liveModels: discoveredModels.length > 0,
        message: `校验通过（${latencyMs}ms）`,
      };
    }
    const status = resp?.status ?? 0;
    const rawTxt = await resp?.text?.().catch(() => "") || "";
    let detail = rawTxt;
    try {
      const parsed = JSON.parse(rawTxt);
      detail = String(parsed?.error?.message || parsed?.message || parsed?.msg || rawTxt);
    } catch {}
    const classified = classifyChatTestError(status, redactChatSecrets(detail, secrets));
    return {
      ok: false,
      provider: providerId,
      model: targetModel,
      status,
      latencyMs,
      models: discoveredModels,
      ...classified,
    };
  } catch (err) {
    const msg = redactChatSecrets(err instanceof Error ? err.message : String(err), secrets);
    return {
      ok: false,
      provider: providerId,
      model: targetModel,
      latencyMs: Date.now() - startedAt,
      models: discoveredModels,
      ...classifyChatTestError(0, msg),
    };
  }
}

export async function fetchAvailableModels({
  provider = "openai",
  env = process.env,
  baseUrl = "",
  apiKey = "",
  currentModel = "",
  suggestedModels = undefined,
  secretValues = [],
  fetchImpl = globalThis.fetch,
  timeoutMs = 6000,
} = {}) {
  const providerId = String(provider || "openai").trim().toLowerCase() || "openai";
  const spec = CHAT_PROVIDERS[providerId] || null;
  // The pipeline endpoint supports streaming completions only, with no model listing.
  if (spec?.pipelineManaged) {
    const available = isCnbPipelineAiAvailable(env);
    return {
      ok: true, provider: providerId, available, live: false,
      ...filterAndRankChatModels(spec.suggestedModels, providerId, currentModel || spec.defaultModel),
      fallbackReason: available ? "" : CNB_AI_UNAVAILABLE,
      message: available ? "使用 CNB 组织每月免费 AI Credits，流水线自动鉴权。" : CNB_AI_UNAVAILABLE,
    };
  }
  const fallbackList = buildFallbackModelsList(
    currentModel,
    suggestedModels !== undefined ? suggestedModels : spec?.suggestedModels || [],
  );
  const effectiveCurrentModel = String(currentModel ?? "").trim();
  const allSecrets = [...new Set([apiKey, ...extractUrlSecretParts(baseUrl), ...(secretValues || [])].filter(Boolean))];

  const rankedFallback = filterAndRankChatModels(fallbackList, providerId, effectiveCurrentModel);
  const fallback = (reason) => ({
    ok: true,
    live: false,
    ...rankedFallback,
    // Legacy clients expect the current model first when discovery fails.
    models: fallbackList.filter((id) => rankedFallback.models.includes(id)),
    provider: providerId,
    fallbackReason: redactChatSecrets(String(reason || "unavailable"), allSecrets).slice(0, 200),
  });

  const rawBase = String(baseUrl ?? "").trim();
  if (!rawBase) return fallback("missing_base_url");

  let validatedBase;
  try {
    validatedBase = validateHttpBaseUrl(rawBase);
  } catch {
    return fallback("invalid_base_url");
  }
  const fetchSafeBase = stripBaseUrlUserinfo(validatedBase) || validatedBase;
  const modelsUrl = buildModelsUrl(fetchSafeBase);
  if (!modelsUrl) return fallback("invalid_models_url");

  const keylessAllowed = providerId === "custom" || (providerId === "openai" && isLoopbackHttpUrl(fetchSafeBase));
  const cleanKey = String(apiKey ?? "").trim();
  if (!cleanKey && !keylessAllowed) {
    return fallback("missing_api_key");
  }

  const headers = { accept: "application/json" };
  if (cleanKey) {
    headers.authorization = `Bearer ${cleanKey}`;
  }
  const clampedTimeout = Math.max(500, Math.min(30_000, Number(timeoutMs) || 6000));

  let resp;
  try {
    resp = await fetchImpl(modelsUrl, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(clampedTimeout),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return fallback(msg || "network_error");
  }

  if (!resp || !resp.ok) {
    const status = resp?.status ?? 0;
    let detail = "";
    try {
      const text = await resp.text();
      if (text) {
        try {
          const parsedErr = JSON.parse(text);
          detail = String(parsedErr?.error?.message || parsedErr?.message || parsedErr?.msg || text);
        } catch {
          detail = text;
        }
      }
    } catch {}
    const cleanDetail = redactChatSecrets(detail, allSecrets).replace(/\s+/g, " ").trim().slice(0, 140);
    return fallback(cleanDetail ? `HTTP ${status}: ${cleanDetail}` : `HTTP ${status}`);
  }

  let data;
  try {
    data = await resp.json();
  } catch {
    return fallback("invalid_json_response");
  }

  const models = extractModelIdsFromPayload(data);
  if (models.length === 0) {
    return fallback("empty_models_list");
  }

  return {
    ok: true,
    live: true,
    ...filterAndRankChatModels(models.filter((id) => !cleanKey || !id.includes(cleanKey)), providerId, effectiveCurrentModel),
    provider: providerId,
    fallbackReason: "",
  };
}

export function validateRepoSlug(raw, label = "secretsRepo") {
  const s = validateSingleLine(raw, label, { allowEmpty: false, maxLen: 200 }).replace(/^\/+|\/+$/g, "");
  const parts = s.split("/");
  if (parts.length < 2) {
    throw new ChatSecretError(
      `Invalid ${label} '${s}'. Expected '<owner>/<repo>' format.`,
      400,
      "INVALID_REPO_SLUG",
    );
  }
  for (const part of parts) {
    if (!part || part === "." || part === ".." || part === "-" || !/^[A-Za-z0-9._-]+$/.test(part)) {
      throw new ChatSecretError(`Invalid ${label} '${s}'.`, 400, "INVALID_REPO_SLUG");
    }
  }
  return s;
}

export function validateSecretsFileName(raw, label = "secretsFile") {
  const s = validateSingleLine(raw, label, { allowEmpty: false, maxLen: 200 }).replace(/^\/+/, "");
  if (!/\.ya?ml$/i.test(s)) {
    throw new ChatSecretError(`Invalid ${label} '${s}'. Must end with .yml or .yaml.`, 400, "INVALID_SECRETS_FILE");
  }
  const parts = s.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === ".." || !/^[A-Za-z0-9._-]+$/.test(part)) {
      throw new ChatSecretError(`Invalid ${label} '${s}'.`, 400, "INVALID_SECRETS_FILE");
    }
  }
  return s;
}

function encodeSlugPath(slug) {
  return String(slug || "")
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .split("/")
    .filter(Boolean)
    .map((p) => encodeURIComponent(p))
    .join("/");
}

function sanitizeSlugSegment(raw, fallback = "default") {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || fallback;
}

function parseCnbBlobUrl(raw) {
  const text = String(raw || "").trim();
  if (!/^https?:\/\//i.test(text)) return null;
  try {
    const u = new URL(text);
    const idx = u.pathname.indexOf("/-/blob/");
    if (idx <= 0) return null;
    const repo = u.pathname.slice(0, idx).replace(/^\/+|\/+$/g, "");
    const rest = u.pathname.slice(idx + "/-/blob/".length).replace(/^\/+/, "");
    const slash = rest.indexOf("/");
    if (!repo || slash <= 0) return null;
    const branch = rest.slice(0, slash);
    const file = rest.slice(slash + 1);
    if (!branch || !file) return null;
    return { origin: u.origin, repo, branch, file };
  } catch {
    return null;
  }
}

function detectRuntimeBackend(env = process.env) {
  const explicit = String(env?.CLOUDDIVE_BACKEND || "").trim().toLowerCase();
  if (["github", "gh", "codespaces", "codespace"].includes(explicit)) return "github";
  if (explicit === "cnb") return "cnb";
  if (String(env?.CODESPACES || "").trim().toLowerCase() === "true") return "github";
  if (env?.CODESPACE_NAME && !env?.CNB_BUILD_ID) return "github";
  if (env?.GITHUB_REPOSITORY && !env?.CNB_REPO_SLUG) return "github";
  if (env?.CNB_BUILD_ID || env?.CNB_REPO_SLUG || env?.CNB_TOKEN || env?.CLOUDDIVE_CNB_TOKEN) return "cnb";
  return "local";
}

function resolveCnbWebBase(env = process.env) {
  const apiBase = String(env?.CNB_API_ENDPOINT || "https://api.cnb.cool").trim().replace(/\/+$/, "");
  try {
    const u = new URL(apiBase);
    const host = u.host.startsWith("api.") ? u.host.slice(4) : u.host;
    return `${u.protocol}//${host}`;
  } catch {
    return "https://cnb.cool";
  }
}

function resolveCnbGitRemoteUrl({ apiBase, repoSlug, repoInfo = null, cnbGitBaseUrl = "", env = process.env }) {
  const overrideBase = String(cnbGitBaseUrl || env?.CLOUDDIVE_CNB_GIT_BASE_URL || "").trim().replace(/\/+$/, "");
  if (overrideBase) {
    return `${overrideBase}/${repoSlug}.git`;
  }
  if (repoInfo && typeof repoInfo === "object") {
    for (const key of ["git_url", "clone_url", "http_url_to_repo"]) {
      const val = String(repoInfo[key] || "").trim();
      if (val) {
        try {
          const parsed = new URL(val);
          if (!parsed.username && !parsed.password) return val;
        } catch {}
      }
    }
    const webUrl = String(repoInfo.web_url || "").trim().replace(/\/+$/, "");
    if (webUrl) {
      try {
        const parsed = new URL(webUrl);
        if (!parsed.username && !parsed.password) {
          return webUrl.endsWith(".git") ? webUrl : `${webUrl}.git`;
        }
      } catch {}
    }
  }
  try {
    const parsed = new URL(String(apiBase || "https://api.cnb.cool").trim());
    const host = parsed.host.startsWith("api.") ? parsed.host.slice(4) : parsed.host;
    return `${parsed.protocol}//${host}/${repoSlug}.git`;
  } catch {
    return `https://cnb.cool/${repoSlug}.git`;
  }
}

function globMatchesSlug(pattern, slug) {
  const pat = String(pattern || "").trim();
  const target = String(slug || "").trim();
  if (!pat || !target) return false;
  if (pat === target) return true;
  const escaped = pat.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "i").test(target);
}

function unquoteYamlScalar(raw) {
  const s = String(raw ?? "").trim();
  if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  if (s.length >= 2 && s[0] === "'" && s[s.length - 1] === "'") {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function splitYamlEol(line) {
  const body = line.replace(/\r?\n$/, "");
  return [body, line.slice(body.length)];
}

function yamlIndent(body) {
  const stripped = body.replace(/^ +/, "");
  if (stripped.startsWith("\t")) {
    throw new ChatSecretError("Tab indentation in YAML is not supported for automatic patching.", 400, "YAML_TAB_INDENT");
  }
  return body.length - stripped.length;
}

function isYamlBlankOrComment(body) {
  const s = body.trim();
  return !s || s.startsWith("#");
}

function yamlBlockEnd(lines, startIdx, parentIndent, { allowSameIndentSeq = false } = {}) {
  let i = startIdx;
  while (i < lines.length) {
    const [body] = splitYamlEol(lines[i]);
    if (!isYamlBlankOrComment(body)) {
      const ind = yamlIndent(body);
      if (ind < parentIndent) return i;
      if (ind === parentIndent) {
        if (!(allowSameIndentSeq && /^\s*-(?:\s|$)/.test(body))) {
          return i;
        }
      }
    }
    i += 1;
  }
  return lines.length;
}

function ensureAllowSlugInLines(lines, allowSlug, eol, { isNewFile = false } = {}) {
  if (!allowSlug) return false;
  let allowIdx = -1;
  let allowRest = "";
  for (let i = 0; i < lines.length; i += 1) {
    const [body] = splitYamlEol(lines[i]);
    if (isYamlBlankOrComment(body)) continue;
    if (yamlIndent(body) === 0) {
      const m = /^allow_slugs\s*:\s*(.*)$/.exec(body);
      if (m) {
        allowIdx = i;
        allowRest = m[1].trim();
        break;
      }
    }
  }
  if (allowIdx < 0) {
    if (!isNewFile) return false;
    let insertAt = 0;
    while (insertAt < lines.length) {
      const [body] = splitYamlEol(lines[insertAt]);
      if (body.trim().startsWith("#")) insertAt += 1;
      else break;
    }
    lines.splice(insertAt, 0, `allow_slugs: [${JSON.stringify(allowSlug)}]${eol}`);
    return true;
  }

  // Inline flow array: allow_slugs: ["org/a", "org/*"]
  const flowMatch = /^\[(.*)\](?:\s*#.*)?$/.exec(allowRest);
  if (flowMatch) {
    const inner = flowMatch[1].trim();
    const existing = inner
      ? inner
          .split(",")
          .map((item) => unquoteYamlScalar(item))
          .filter(Boolean)
      : [];
    if (existing.some((pat) => globMatchesSlug(pat, allowSlug))) return false;
    const nextList = [...existing, allowSlug].map((x) => JSON.stringify(x)).join(", ");
    const [, lineEol] = splitYamlEol(lines[allowIdx]);
    lines[allowIdx] = `allow_slugs: [${nextList}]${lineEol || eol}`;
    return true;
  }

  // Block list: allow_slugs:\n  - org/repo
  if (!allowRest || allowRest.startsWith("#")) {
    const endIdx = yamlBlockEnd(lines, allowIdx + 1, 0, { allowSameIndentSeq: true });
    const existing = [];
    let itemIndent = "  ";
    let lastItemIdx = allowIdx;
    for (let i = allowIdx + 1; i < endIdx; i += 1) {
      const [body] = splitYamlEol(lines[i]);
      if (isYamlBlankOrComment(body)) continue;
      const m = /^(\s*)-\s+(.*)$/.exec(body);
      if (m) {
        itemIndent = m[1];
        lastItemIdx = i;
        existing.push(unquoteYamlScalar(m[2].replace(/\s+#.*$/, "")));
      }
    }
    if (existing.some((pat) => globMatchesSlug(pat, allowSlug))) return false;
    const [lastBody, lastEol] = splitYamlEol(lines[lastItemIdx]);
    if (!lastEol) lines[lastItemIdx] = `${lastBody}${eol}`;
    lines.splice(lastItemIdx + 1, 0, `${itemIndent}- ${JSON.stringify(allowSlug)}${eol}`);
    return true;
  }

  // Single scalar value: allow_slugs: org/repo
  const single = unquoteYamlScalar(allowRest.replace(/\s+#.*$/, ""));
  if (globMatchesSlug(single, allowSlug)) return false;
  const [, lineEol] = splitYamlEol(lines[allowIdx]);
  lines[allowIdx] = `allow_slugs: [${JSON.stringify(single)}, ${JSON.stringify(allowSlug)}]${lineEol || eol}`;
  return true;
}

/**
 * Losslessly merge top-level key/value entries into a CNB secrets YAML file.
 * Preserves comments, blank lines, ordering, allow_slugs, and all unrelated keys.
 * A `null` value deletes the key if present; string values are double-quoted safely.
 */
export function mergeChatSecretsYaml(existingYaml = "", updates = {}, { allowSlug = "", isNewFile = false } = {}) {
  const raw = String(existingYaml || "");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw
    ? raw.match(/[^\r\n]*(?:\r?\n|$)/g).filter((seg, idx, arr) => seg.length > 0 || idx < arr.length - 1)
    : [];

  if (lines.length === 0 && isNewFile) {
    lines.push(`# CloudDive AI Chat Secrets (managed by CloudDive)${eol}`);
  }

  let changed = false;
  if (allowSlug) {
    if (ensureAllowSlugInLines(lines, allowSlug, eol, { isNewFile })) {
      changed = true;
    }
  }

  const remaining = new Map();
  for (const [k, v] of Object.entries(updates || {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      throw new ChatSecretError(`Invalid YAML env key '${k}'.`, 400, "INVALID_YAML_KEY");
    }
    if (v === undefined) continue;
    remaining.set(k, v === null ? null : String(v));
  }

  const handled = new Set();
  for (let i = 0; i < lines.length; i += 1) {
    const [body, lineEol] = splitYamlEol(lines[i]);
    if (isYamlBlankOrComment(body)) continue;
    if (body.startsWith(" ") || body.startsWith("\t")) continue;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*:(.*)$/.exec(body);
    if (!m) continue;
    const key = m[1];
    if (handled.has(key)) {
      lines.splice(i, 1);
      i -= 1;
      changed = true;
      continue;
    }
    if (!remaining.has(key)) continue;
    const nextVal = remaining.get(key);
    remaining.delete(key);
    handled.add(key);
    if (nextVal === null) {
      lines.splice(i, 1);
      i -= 1;
      changed = true;
      continue;
    }
    const formatted = `${key}: ${JSON.stringify(nextVal)}`;
    const curVal = unquoteYamlScalar(m[2].trim());
    if (curVal !== nextVal || body !== formatted) {
      lines[i] = `${formatted}${lineEol || eol}`;
      changed = true;
    }
  }

  const toAppend = [];
  for (const [key, val] of remaining.entries()) {
    if (val === null) continue;
    toAppend.push(`${key}: ${JSON.stringify(val)}${eol}`);
  }

  if (toAppend.length > 0) {
    if (lines.length > 0) {
      const [lastBody, lastEol] = splitYamlEol(lines[lines.length - 1]);
      if (!lastEol) lines[lines.length - 1] = `${lastBody}${eol}`;
    }
    lines.push(...toAppend);
    changed = true;
  }

  const content = lines.join("");
  return { content, changed: changed || content !== raw };
}

function findCnbVscodePipelineItem(lines) {
  let dollarIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const [body] = splitYamlEol(lines[i]);
    if (isYamlBlankOrComment(body)) continue;
    if (yamlIndent(body) === 0 && /^(?:\$|"\$"|'\$')\s*:(?:\s*(?:#.*)?)?$/.test(body)) {
      dollarIdx = i;
      break;
    }
  }
  if (dollarIdx < 0) {
    throw new ChatSecretError("Cannot safely patch .cnb.yml: missing top-level '$:' anchor.", 400, "CNB_YML_ANCHOR_MISSING");
  }
  const dollarEnd = yamlBlockEnd(lines, dollarIdx + 1, 0);
  let vscodeIdx = -1;
  let vscodeIndent = -1;
  let firstChildIndent = -1;
  for (let i = dollarIdx + 1; i < dollarEnd; i += 1) {
    const [body] = splitYamlEol(lines[i]);
    if (isYamlBlankOrComment(body)) continue;
    const ind = yamlIndent(body);
    if (firstChildIndent < 0) firstChildIndent = ind;
    if (ind === firstChildIndent) {
      const m = /^\s*vscode\s*:\s*(.*)$/.exec(body);
      if (m) {
        const rest = m[1].trim();
        if (rest && !rest.startsWith("#")) {
          throw new ChatSecretError("Cannot safely patch .cnb.yml: inline 'vscode:' is not supported.", 400, "CNB_YML_UNSUPPORTED");
        }
        vscodeIdx = i;
        vscodeIndent = ind;
        break;
      }
    }
  }
  if (vscodeIdx < 0) {
    throw new ChatSecretError("Cannot safely patch .cnb.yml: missing 'vscode:' under '$:'.", 400, "CNB_YML_ANCHOR_MISSING");
  }
  const vscodeEnd = yamlBlockEnd(lines, vscodeIdx + 1, vscodeIndent, { allowSameIndentSeq: true });
  let dashIdx = -1;
  let dashIndent = -1;
  let dashRest = "";
  let dashBody = "";
  for (let i = vscodeIdx + 1; i < vscodeEnd; i += 1) {
    const [body] = splitYamlEol(lines[i]);
    if (isYamlBlankOrComment(body)) continue;
    const m = /^(\s*)-(?:\s+(.*)|\s*)$/.exec(body);
    if (!m) {
      throw new ChatSecretError("Cannot safely patch .cnb.yml: expected pipeline item '- ...' under 'vscode:'.", 400, "CNB_YML_UNSUPPORTED");
    }
    dashIdx = i;
    dashIndent = m[1].length;
    dashRest = (m[2] || "").trim();
    dashBody = body;
    break;
  }
  if (dashIdx < 0) {
    throw new ChatSecretError("Cannot safely patch .cnb.yml: missing pipeline entry under '$ -> vscode:'.", 400, "CNB_YML_ANCHOR_MISSING");
  }
  const itemEnd = Math.min(vscodeEnd, yamlBlockEnd(lines, dashIdx + 1, dashIndent));
  let itemKeyIndent = -1;
  if (dashRest && !dashRest.startsWith("#")) {
    const afterDash = dashBody.slice(dashIndent + 1);
    itemKeyIndent = dashIndent + 1 + (afterDash.length - afterDash.replace(/^ +/, "").length);
  } else {
    for (let i = dashIdx + 1; i < itemEnd; i += 1) {
      const [body] = splitYamlEol(lines[i]);
      if (!isYamlBlankOrComment(body)) {
        itemKeyIndent = yamlIndent(body);
        break;
      }
    }
  }
  if (itemKeyIndent < 0) itemKeyIndent = dashIndent + 2;
  return { dashIdx, dashIndent, dashRest, itemEnd, itemKeyIndent };
}

function findPipelineKey(lines, item, key) {
  if (item.dashRest && !item.dashRest.startsWith("#")) {
    const mFirst = new RegExp(`^${key}\\s*:\\s*(.*)$`).exec(item.dashRest);
    if (mFirst) {
      const secEnd = Math.min(item.itemEnd, yamlBlockEnd(lines, item.dashIdx + 1, item.itemKeyIndent));
      return { idx: item.dashIdx, keyIndent: item.itemKeyIndent, secEnd, rest: mFirst[1], isOnDashLine: true };
    }
  }
  for (let i = item.dashIdx + 1; i < item.itemEnd; i += 1) {
    const [body] = splitYamlEol(lines[i]);
    if (isYamlBlankOrComment(body)) continue;
    if (yamlIndent(body) === item.itemKeyIndent) {
      const m = new RegExp(`^\\s*${key}\\s*:\\s*(.*)$`).exec(body);
      if (m) {
        const secEnd = Math.min(item.itemEnd, yamlBlockEnd(lines, i + 1, item.itemKeyIndent));
        return { idx: i, keyIndent: item.itemKeyIndent, secEnd, rest: m[1], isOnDashLine: false };
      }
    }
  }
  return null;
}

function splitYamlAnchor(rest) {
  const trimmed = String(rest ?? "").trim();
  const m = /^(&[A-Za-z0-9_-]+)(?:\s+(.*))?$/.exec(trimmed);
  if (!m) return { anchor: "", rest: trimmed };
  return { anchor: m[1], rest: (m[2] || "").trim() };
}

/**
 * Extract all `imports:` entries from a CNB `.cnb.yml` file under `$ -> vscode[0]`.
 * Supports single-string, flow-array `[...]`, multi-line block-array, and YAML anchors (`&...`).
 */
export function extractCnbYmlImports(rawYaml) {
  try {
    const raw = String(rawYaml || "");
    const lines = raw.match(/[^\r\n]*(?:\r?\n|$)/g).filter((seg, idx, arr) => seg.length > 0 || idx < arr.length - 1);
    const item = findCnbVscodePipelineItem(lines);
    const imp = findPipelineKey(lines, item, "imports");
    if (!imp) return [];
    const { rest } = splitYamlAnchor(imp.rest);
    if (rest && !rest.startsWith("#")) {
      const flowMatch = /^\[(.*)\](?:\s*#.*)?$/.exec(rest);
      if (flowMatch) {
        return flowMatch[1]
          .split(",")
          .map((s) => unquoteYamlScalar(s))
          .filter(Boolean);
      }
      const single = unquoteYamlScalar(rest.replace(/\s+#.*$/, ""));
      return single ? [single] : [];
    }
    const list = [];
    for (let i = imp.idx + 1; i < imp.secEnd; i += 1) {
      const [body] = splitYamlEol(lines[i]);
      if (isYamlBlankOrComment(body)) continue;
      const m = /^\s*-\s+(.*)$/.exec(body);
      if (m) {
        const val = unquoteYamlScalar(m[1].replace(/\s+#.*$/, ""));
        if (val) list.push(val);
      }
    }
    return list;
  } catch {
    return [];
  }
}

/**
 * Losslessly ensure `importUrl` is listed in `$ -> vscode[0] -> imports` in `.cnb.yml`.
 * Supports:
 *   - Block list (`imports:\n  - url1`) with or without YAML anchor (`imports: &clouddive_imports`)
 *   - Single string (`imports: url1` -> seamlessly upgraded to 2-item block list while preserving anchor)
 *   - Inline flow list (`imports: [url1]` -> upgrades to block list while preserving anchor)
 *   - Missing `imports:` key (inserts cleanly after `docker:` or at top of pipeline item)
 */
export function patchCnbYmlImports(rawYaml, importUrl) {
  const targetUrl = validateHttpBaseUrl(importUrl);
  const raw = String(rawYaml || "");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.match(/[^\r\n]*(?:\r?\n|$)/g).filter((seg, idx, arr) => seg.length > 0 || idx < arr.length - 1);
  const item = findCnbVscodePipelineItem(lines);
  const imp = findPipelineKey(lines, item, "imports");

  const ensureLineEol = (idx) => {
    const [b, le] = splitYamlEol(lines[idx]);
    if (!le) lines[idx] = `${b}${eol}`;
  };

  if (!imp) {
    // Insert right after docker: section if present, else after dash item line
    const dockerSec = findPipelineKey(lines, item, "docker");
    const insertIdx = dockerSec ? dockerSec.secEnd : item.dashIdx + 1;
    if (insertIdx > 0) ensureLineEol(insertIdx - 1);
    const pad = " ".repeat(item.itemKeyIndent);
    lines.splice(insertIdx, 0, `${pad}imports:${eol}`, `${pad}  - ${targetUrl}${eol}`);
    return { content: lines.join(""), changed: true };
  }

  const { anchor, rest } = splitYamlAnchor(imp.rest);
  const [hdrBody, hdrEol] = splitYamlEol(lines[imp.idx]);
  const keyPrefix = hdrBody.slice(0, hdrBody.indexOf("imports:") + "imports:".length);
  const anchorSuffix = anchor ? ` ${anchor}` : "";
  const itemPad = " ".repeat(imp.keyIndent + 2);

  // Case 1: Inline flow array `imports: [a, b]` (with optional anchor)
  const flowMatch = /^\[(.*)\](\s*#.*)?$/.exec(rest);
  if (flowMatch) {
    const existing = flowMatch[1]
      .split(",")
      .map((s) => unquoteYamlScalar(s))
      .filter(Boolean);
    if (existing.includes(targetUrl)) return { content: raw, changed: false };
    const comment = flowMatch[2] || "";
    const replacement = [
      `${keyPrefix}${anchorSuffix}${comment}${hdrEol || eol}`,
      ...existing.map((u) => `${itemPad}- ${u}${eol}`),
      `${itemPad}- ${targetUrl}${eol}`,
    ];
    lines.splice(imp.idx, 1, ...replacement);
    return { content: lines.join(""), changed: true };
  }

  // Case 2: Single string `imports: https://...` (with optional anchor)
  if (rest && !rest.startsWith("#")) {
    const commentMatch = /^((?:"(?:\\.|[^"])*"|'(?:''|[^'])*'|[^#]*?))(\s+#.*)?$/.exec(rest);
    const rawSingle = commentMatch ? commentMatch[1].trim() : rest;
    const comment = commentMatch?.[2] || "";
    const existingSingle = unquoteYamlScalar(rawSingle);
    if (existingSingle === targetUrl) return { content: raw, changed: false };
    const replacement = [
      `${keyPrefix}${anchorSuffix}${comment}${hdrEol || eol}`,
      `${itemPad}- ${existingSingle}${eol}`,
      `${itemPad}- ${targetUrl}${eol}`,
    ];
    lines.splice(imp.idx, 1, ...replacement);
    return { content: lines.join(""), changed: true };
  }

  // Case 3: Block list `imports:\n  - ...` (preserves `&clouddive_imports` anchor line untouched)
  let lastItemIdx = imp.idx;
  let detectedPad = itemPad;
  const existing = [];
  for (let i = imp.idx + 1; i < imp.secEnd; i += 1) {
    const [body] = splitYamlEol(lines[i]);
    if (isYamlBlankOrComment(body)) continue;
    const m = /^(\s*)-\s+(.*)$/.exec(body);
    if (m) {
      detectedPad = m[1];
      lastItemIdx = i;
      const val = unquoteYamlScalar(m[2].replace(/\s+#.*$/, ""));
      if (val) existing.push(val);
    }
  }
  if (existing.includes(targetUrl)) return { content: raw, changed: false };
  ensureLineEol(lastItemIdx);
  lines.splice(lastItemIdx + 1, 0, `${detectedPad}- ${targetUrl}${eol}`);
  return { content: lines.join(""), changed: true };
}

/**
 * STRICT CNB private repository gate.
 * Must pass HTTP 200 AND visibility_level/visibility === "private" (case-insensitive).
 * Any public/internal repo, 404, 403, or check error results in a hard 403 refusal.
 */
export async function verifyCnbPrivateRepo({
  apiBase = "https://api.cnb.cool",
  cnbToken,
  repoSlug,
  fetchImpl = globalThis.fetch,
} = {}) {
  const cleanRepo = validateRepoSlug(repoSlug, "repoSlug");
  const token = String(cnbToken || "").trim();
  if (!token) {
    throw new ChatSecretError(
      "SECURITY REFUSAL: Missing CNB_TOKEN; cannot verify target repository visibility.",
      403,
      "PRIVATE_REPO_CHECK_FAILED",
    );
  }
  const cleanApiBase = String(apiBase || "https://api.cnb.cool").trim().replace(/\/+$/, "");
  const url = `${cleanApiBase}/${encodeSlugPath(cleanRepo)}`;
  let resp;
  try {
    resp = await fetchImpl(url, {
      method: "GET",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
      },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new ChatSecretError(
      `SECURITY REFUSAL: Failed to verify visibility of CNB repository '${cleanRepo}': ${redactChatSecrets(err instanceof Error ? err.message : String(err), [token])}`,
      403,
      "PRIVATE_REPO_CHECK_FAILED",
    );
  }

  let data = null;
  try {
    data = await resp.json();
  } catch {}

  if (!resp.ok || !data || typeof data !== "object") {
    throw new ChatSecretError(
      `SECURITY REFUSAL: Unable to verify CNB repository '${cleanRepo}' as private (HTTP ${resp.status}). Refusing to write secrets.`,
      403,
      "PRIVATE_REPO_CHECK_FAILED",
    );
  }

  const visRaw = data.visibility_level ?? data.visibility ?? "";
  const visibility = String(visRaw).trim().toLowerCase();
  if (visibility !== "private") {
    throw new ChatSecretError(
      `SECURITY REFUSAL: Target CNB repository '${cleanRepo}' has visibility='${String(visRaw || "unknown")}' (must be 'private'). Refusing to write secrets to a non-private repository!`,
      403,
      "PRIVATE_REPO_REQUIRED",
    );
  }
  return { ok: true, repo: cleanRepo, visibility: "private", repoInfo: data };
}

async function withCnbGitSession({ cnbToken, runDir, env = process.env }, fn) {
  const baseRunDir = resolve(runDir || env?.CLOUDDIVE_RUN_DIR || "/tmp/clouddive-run");
  mkdirSync(baseRunDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(baseRunDir, 0o700);
  } catch {}
  const tmpDir = mkdtempSync(join(baseRunDir, "chat-secrets-"));
  const askpassPath = join(tmpDir, "askpass.sh");
  try {
    try {
      chmodSync(tmpDir, 0o700);
    } catch {}
    const script =
      "#!/bin/sh\n" +
      'case "$1" in\n' +
      '  *Username*|*username*) printf \'%s\\n\' "cnb" ;;\n' +
      '  *) printf \'%s\\n\' "$CLOUDDIVE_GIT_ASKPASS_TOKEN" ;;\n' +
      "esac\n";
    writeFileSync(askpassPath, script, { mode: 0o700, encoding: "utf8" });
    chmodSync(askpassPath, 0o700);

    const gitEnv = {
      ...env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: askpassPath,
      CLOUDDIVE_GIT_ASKPASS_TOKEN: cnbToken,
    };

    const runGit = async (args, { cwd = undefined, allowFailure = false } = {}) => {
      try {
        const res = await execFileAsync("git", ["-c", "credential.helper=", ...args], {
          cwd,
          env: gitEnv,
          timeout: 45_000,
          maxBuffer: 4 * 1024 * 1024,
        });
        return { ok: true, stdout: res.stdout || "", stderr: res.stderr || "", code: 0 };
      } catch (err) {
        if (allowFailure) {
          return {
            ok: false,
            stdout: err?.stdout || "",
            stderr: err?.stderr || err?.message || "",
            code: typeof err?.code === "number" ? err.code : 1,
          };
        }
        const detail = redactChatSecrets((err?.stderr || err?.stdout || err?.message || "git error").trim().slice(0, 320), [
          cnbToken,
        ]);
        throw new ChatSecretError(`git ${args[0]} failed: ${detail}`, 502, "GIT_OPERATION_FAILED");
      }
    };

    return await fn({ tmpDir, runGit });
  } finally {
    try {
      rmSync(askpassPath, { force: true });
    } catch {}
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

async function commitAndPushCnbRepoFile({
  remoteUrl,
  cnbToken,
  branch = "main",
  relFilePath,
  transformContent,
  commitMessage,
  runDir,
  env,
}) {
  return withCnbGitSession({ cnbToken, runDir, env }, async ({ tmpDir, runGit }) => {
    const workDir = join(tmpDir, "repo");
    const lsRes = await runGit(["ls-remote", "--heads", remoteUrl, branch], { allowFailure: true });
    const hasBranch = lsRes.ok && Boolean(lsRes.stdout.trim());

    if (hasBranch) {
      await runGit(["clone", "--depth", "1", "--branch", branch, "--single-branch", remoteUrl, workDir]);
    } else {
      mkdirSync(workDir, { recursive: true, mode: 0o700 });
      await runGit(["init"], { cwd: workDir });
      await runGit(["checkout", "-B", branch], { cwd: workDir });
      await runGit(["remote", "add", "origin", remoteUrl], { cwd: workDir });
    }

    const fullFilePath = resolve(workDir, relFilePath);
    if (!fullFilePath.startsWith(`${resolve(workDir)}/`)) {
      throw new ChatSecretError(`Unsafe file path '${relFilePath}'.`, 400, "INVALID_SECRETS_FILE");
    }
    const existed = existsSync(fullFilePath);
    const existingContent = existed ? readFileSync(fullFilePath, "utf8") : "";
    const { content: nextContent, changed } = await transformContent(existingContent, { existed });
    if (!changed && existed) {
      return { updated: false, created: false };
    }

    mkdirSync(dirname(fullFilePath), { recursive: true });
    writeFileSync(fullFilePath, nextContent, "utf8");
    await runGit(["add", relFilePath], { cwd: workDir });

    const diffCached = await runGit(["diff", "--cached", "--quiet"], { cwd: workDir, allowFailure: true });
    if (diffCached.ok) {
      return { updated: false, created: false };
    }

    await runGit(
      [
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.autocrlf=false",
        "-c",
        "user.name=CloudDive",
        "-c",
        "user.email=clouddive@noreply.local",
        "commit",
        "-m",
        commitMessage,
      ],
      { cwd: workDir },
    );

    if (hasBranch) {
      await runGit(["push", "origin", `HEAD:${branch}`], { cwd: workDir });
    } else {
      await runGit(["push", "-u", "origin", branch], { cwd: workDir });
    }
    return { updated: true, created: !existed };
  });
}

async function fetchCnbYmlContent({ apiBase, cnbToken, repoSlug, branch = "main", fetchImpl }) {
  try {
    const refQ = encodeURIComponent(branch);
    const resp = await fetchImpl(`${apiBase}/${encodeSlugPath(repoSlug)}/-/git/contents/.cnb.yml?ref=${refQ}`, {
      method: "GET",
      headers: { authorization: `Bearer ${cnbToken}`, accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!resp.ok) return "";
    const data = await resp.json().catch(() => null);
    if (!data || typeof data !== "object" || !data.content) return "";
    const enc = String(data.encoding || "base64").trim().toLowerCase();
    return enc === "base64" ? Buffer.from(String(data.content), "base64").toString("utf8") : String(data.content);
  } catch {
    return "";
  }
}

export function createChatSecretsManager({
  env = process.env,
  runDir = undefined,
  fetchImpl = globalThis.fetch,
  cnbGitBaseUrl = "",
  getChatPersistPolicy = () => "default",
} = {}) {
  let memoryOverride = null;
  // In-memory multi-provider registry so users can configure multiple providers (including arbitrary
  // custom OpenAI-compatible endpoints) and switch instantaneously without re-entering API keys.
  const savedProfiles = new Map();
  // Monotonic per-boot revocation watermarks (same lifetime as modeBootId):
  //   - revokedSourceKeyGenWatermarks: keyed host injections (non-empty apiKey or hostKeyGen > 0)
  //   - revokedSourceInjectSeqWatermarks: keyless host injections under a source (no apiKey & hostKeyGen === 0)
  //   - revokedInjectSeqWatermark: global disable-seq watermark across all host injections (-1 = unset)
  const revokedSourceKeyGenWatermarks = new Map();
  const revokedSourceInjectSeqWatermarks = new Map();
  let revokedInjectSeqWatermark = -1;

  const getEnv = (key) => String(env?.[key] ?? "").trim();
  const resolvePersistPolicy = () => {
    try {
      const raw = String(getChatPersistPolicy?.() ?? "default").trim().toLowerCase();
      return raw === "memory-only" ? "memory-only" : "default";
    } catch {
      return "default";
    }
  };

  function containsPipelineToken(value) {
    const token = getEnv("CNB_TOKEN");
    return Boolean(token && String(value ?? "").includes(token));
  }

  function getChatEnv(key) {
    const value = getEnv(key);
    return containsPipelineToken(value) ? "" : value;
  }

  function detectProviderEnvKey(providerId) {
    const spec = CHAT_PROVIDERS[providerId];
    if (!spec) return { apiKey: "", envName: "" };
    for (const keyName of spec.envKeys) {
      if (keyName === "CLOUDDIVE_CHAT_API_KEY") continue;
      const val = getChatEnv(keyName);
      if (val) return { apiKey: val, envName: keyName };
    }
    return { apiKey: "", envName: "" };
  }

  function getProviderDefaultBaseInfo(providerId) {
    const spec = CHAT_PROVIDERS[providerId];
    if (!spec) return { baseUrl: "", redactedBaseUrl: "", envName: "", isLoopback: false };
    if (spec.pipelineManaged) {
      const endpoint = (getEnv("CNB_API_ENDPOINT") || "https://api.cnb.cool").replace(/\/+$/, "");
      const baseUrl = isCnbPipelineAiAvailable(env) ? `${endpoint}/${encodeSlugPath(getEnv("CNB_REPO_SLUG"))}/-/ai` : "";
      return { baseUrl, redactedBaseUrl: redactBaseUrl(baseUrl), envName: "", isLoopback: false };
    }
    if (providerId === "openai") {
      const envOpenAi = resolveOpenAiEnvBaseUrl(env);
      if (envOpenAi.baseUrl) {
        return {
          baseUrl: envOpenAi.baseUrl,
          redactedBaseUrl: envOpenAi.redactedBaseUrl,
          envName: envOpenAi.envName,
          isLoopback: envOpenAi.isLoopback,
        };
      }
    }
    return {
      baseUrl: spec.defaultBaseUrl,
      redactedBaseUrl: spec.defaultBaseUrl,
      envName: "",
      isLoopback: isLoopbackHttpUrl(spec.defaultBaseUrl),
    };
  }

  function isKeylessAllowed(providerId, baseUrl) {
    return providerId === "custom" || (providerId === "openai" && isLoopbackHttpUrl(baseUrl));
  }

  // Resolve credentials and destination together, never from Viewer input or generic Chat overrides.
  function resolveCnbPipeline(source, overrides = {}) {
    const spec = CHAT_PROVIDERS.cnb;
    const { baseUrl, redactedBaseUrl } = getProviderDefaultBaseInfo(spec.id);
    const available = Boolean(baseUrl);
    return {
      provider: spec.id, providerSpec: spec, baseUrl, baseUrlRedacted: redactedBaseUrl,
      model: overrides.model || spec.defaultModel,
      visionModel: overrides.visionModel || spec.defaultVisionModel,
      apiKey: available ? getEnv("CNB_TOKEN") : "",
      keyConfigured: available, configured: available, needsModel: false,
      source, keySource: available ? "cnb_pipeline" : "none",
      sourceDetail: available ? spec.regionHint : CNB_AI_UNAVAILABLE,
      hasMemoryOverride: source === "memory",
    };
  }

  function normalizeBaseUrlForCompare(raw) {
    const s = String(raw || "").trim();
    if (!s) return "";
    try {
      const u = new URL(s);
      const pathname = u.pathname && u.pathname !== "/" ? u.pathname.replace(/\/+$/, "") : "";
      return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${pathname}${u.search}${u.hash}`;
    } catch {
      return s.replace(/\/+$/, "");
    }
  }

  function resolveFromEnvOnly() {
    const rawChatProvider = getEnv("CLOUDDIVE_CHAT_PROVIDER").toLowerCase();
    const chatProviderRaw = rawChatProvider === "auto" ? "" : rawChatProvider;
    const chatApiKey = getChatEnv("CLOUDDIVE_CHAT_API_KEY");
    const chatBaseUrlRaw = getChatEnv("CLOUDDIVE_CHAT_BASE_URL");
    const chatModel = getChatEnv("CLOUDDIVE_CHAT_MODEL");
    const chatVisionModel = getChatEnv("CLOUDDIVE_CHAT_VISION_MODEL");
    const openAiEnvBase = resolveOpenAiEnvBaseUrl(env);

    if (chatProviderRaw === "cnb") {
      return resolveCnbPipeline("chat_env", { model: chatModel, visionModel: chatVisionModel });
    }
    const hasChatEnv = Boolean(chatProviderRaw || chatApiKey || chatBaseUrlRaw || chatModel || chatVisionModel);
    if (hasChatEnv) {
      let providerId = CHAT_PROVIDERS[chatProviderRaw] ? chatProviderRaw : "";
      if (!providerId) {
        if (chatBaseUrlRaw) {
          const normBase = normalizeBaseUrlForCompare(chatBaseUrlRaw);
          const matchedByUrl = CHAT_PROVIDER_ORDER.find((id) => {
            if (id === "custom" || CHAT_PROVIDERS[id].pipelineManaged) return false;
            const defUrl = getProviderDefaultBaseInfo(id).baseUrl;
            return Boolean(defUrl && normalizeBaseUrlForCompare(defUrl) === normBase);
          });
          providerId = matchedByUrl || "custom";
        } else {
          // Try to align with any generic env key if provider omitted, else openai (including loopback OPENAI_BASE_URL)
          const matchedGeneric = CHAT_PROVIDER_ORDER.find((id) => id !== "custom" && detectProviderEnvKey(id).apiKey);
          providerId = matchedGeneric || "openai";
        }
      }
      const spec = CHAT_PROVIDERS[providerId];
      const genericKey = detectProviderEnvKey(providerId);
      const apiKey = chatApiKey || genericKey.apiKey;
      const defaultBaseInfo = getProviderDefaultBaseInfo(providerId);
      let baseUrl = defaultBaseInfo.baseUrl;
      let baseUrlRedacted = defaultBaseInfo.redactedBaseUrl;
      if (chatBaseUrlRaw) {
        const cleanRaw = chatBaseUrlRaw.replace(/\/+$/, "");
        baseUrl = stripBaseUrlUserinfo(cleanRaw) || cleanRaw;
        baseUrlRedacted = redactBaseUrl(cleanRaw);
      }
      const model = chatModel || spec.defaultModel;
      const visionModel = chatVisionModel || spec.defaultVisionModel || "";
      const keySource = chatApiKey ? "chat_env" : genericKey.apiKey ? "provider_env" : "none";
      const sourceDetail = chatApiKey
        ? "CLOUDDIVE_CHAT_API_KEY"
        : genericKey.envName ||
          (!chatBaseUrlRaw && defaultBaseInfo.envName ? defaultBaseInfo.envName : "") ||
          (chatProviderRaw ? "CLOUDDIVE_CHAT_PROVIDER" : "CLOUDDIVE_CHAT_BASE_URL");
      const keyless = isKeylessAllowed(providerId, baseUrl);
      const keyConfigured = keyless ? Boolean(baseUrl) : Boolean(apiKey);
      const configured = Boolean(baseUrl && model && (keyless || apiKey));
      return {
        provider: providerId,
        providerSpec: spec,
        baseUrl,
        baseUrlRedacted,
        model,
        visionModel,
        apiKey,
        keyConfigured,
        configured,
        needsModel: Boolean(baseUrl && (keyless || apiKey) && !model),
        source: "chat_env",
        keySource,
        sourceDetail,
        hasMemoryOverride: false,
      };
    }

    // Priority 3: Auto-discover from external generic LLM keys (or loopback OPENAI_BASE_URL gateway)
    let firstKeyOnly = null;
    for (const providerId of CHAT_PROVIDER_ORDER) {
      if (providerId === "custom" || CHAT_PROVIDERS[providerId].pipelineManaged) continue;
      const spec = CHAT_PROVIDERS[providerId];
      const found = detectProviderEnvKey(providerId);
      const baseInfo = getProviderDefaultBaseInfo(providerId);
      const allowLoopbackOpenAi = providerId === "openai" && !found.apiKey && openAiEnvBase.isLoopback;
      if (!found.apiKey && !allowLoopbackOpenAi) continue;
      const keyless = isKeylessAllowed(providerId, baseInfo.baseUrl);
      const candidate = {
        provider: providerId,
        providerSpec: spec,
        baseUrl: baseInfo.baseUrl,
        baseUrlRedacted: baseInfo.redactedBaseUrl,
        model: spec.defaultModel,
        visionModel: spec.defaultVisionModel || "",
        apiKey: found.apiKey,
        keyConfigured: true,
        configured: Boolean(baseInfo.baseUrl && spec.defaultModel && (keyless || found.apiKey)),
        needsModel: Boolean(baseInfo.baseUrl && (keyless || found.apiKey) && !spec.defaultModel),
        source: "provider_env",
        keySource: found.apiKey ? "provider_env" : "none",
        sourceDetail: found.envName || openAiEnvBase.envName,
        hasMemoryOverride: false,
      };
      if (candidate.configured) return candidate;
      if (!firstKeyOnly) firstKeyOnly = candidate;
    }

    // Preserve even an incomplete third-party setup (e.g. Ark without a model).
    if (firstKeyOnly) return firstKeyOnly;

    const demoAutoClaim = parseTruthyFlag(env.CLOUDDIVE_DEMO_AUTO_CLAIM, false);
    if (isCnbPipelineAiAvailable(env) && parseTruthyFlag(env.CLOUDDIVE_CHAT_CNB_AUTO, !demoAutoClaim)) {
      return resolveCnbPipeline("cnb_pipeline");
    }

    const fallbackSpec = CHAT_PROVIDERS.qwen;
    return {
      provider: fallbackSpec.id,
      providerSpec: fallbackSpec,
      baseUrl: fallbackSpec.defaultBaseUrl,
      baseUrlRedacted: fallbackSpec.defaultBaseUrl,
      model: fallbackSpec.defaultModel,
      visionModel: fallbackSpec.defaultVisionModel,
      apiKey: "",
      keyConfigured: false,
      configured: false,
      needsModel: false,
      source: "none",
      keySource: "none",
      sourceDetail: "",
      hasMemoryOverride: false,
    };
  }

  function getResolvedConfig() {
    if (memoryOverride?.provider === "cnb") return resolveCnbPipeline("memory", memoryOverride);
    const envResolved = resolveFromEnvOnly();
    if (!memoryOverride) return envResolved;

    const providerId = CHAT_PROVIDERS[memoryOverride.provider] ? memoryOverride.provider : envResolved.provider;
    const spec = CHAT_PROVIDERS[providerId];
    const defaultBaseInfo = getProviderDefaultBaseInfo(providerId);
    const hasMemBase = memoryOverride.baseUrl !== undefined && memoryOverride.baseUrl !== "";
    const baseUrl = (hasMemBase ? memoryOverride.baseUrl : defaultBaseInfo.baseUrl).replace(/\/+$/, "");
    const baseUrlRedacted =
      memoryOverride.baseUrlRedacted !== undefined && memoryOverride.baseUrlRedacted !== ""
        ? memoryOverride.baseUrlRedacted
        : hasMemBase
          ? redactBaseUrl(memoryOverride.baseUrl)
          : defaultBaseInfo.redactedBaseUrl;
    const model = memoryOverride.model !== undefined ? memoryOverride.model : spec.defaultModel;
    const visionModel =
      memoryOverride.visionModel !== undefined ? memoryOverride.visionModel : spec.defaultVisionModel || "";

    let apiKey = "";
    let keySource = "none";
    let sourceDetail = "memory";
    const resolvedBaseNorm = normalizeBaseUrlForCompare(baseUrl);

    if (memoryOverride.clearApiKey) {
      apiKey = "";
      keySource = "none";
      sourceDetail = "memory";
    } else if (memoryOverride.apiKey) {
      const boundMatches =
        !memoryOverride.managedByHost ||
        ((!memoryOverride.boundProvider || memoryOverride.boundProvider === providerId) &&
          (!memoryOverride.boundBaseUrl ||
            normalizeBaseUrlForCompare(memoryOverride.boundBaseUrl) === resolvedBaseNorm));
      if (boundMatches) {
        apiKey = memoryOverride.apiKey;
        keySource = "memory";
        sourceDetail = "memory";
      }
    } else if (
      envResolved.provider === providerId &&
      envResolved.apiKey &&
      normalizeBaseUrlForCompare(envResolved.baseUrl) === resolvedBaseNorm
    ) {
      apiKey = envResolved.apiKey;
      keySource = envResolved.keySource;
      sourceDetail = envResolved.sourceDetail;
    } else if (
      defaultBaseInfo.baseUrl &&
      normalizeBaseUrlForCompare(defaultBaseInfo.baseUrl) === resolvedBaseNorm
    ) {
      const generic = detectProviderEnvKey(providerId);
      if (generic.apiKey) {
        apiKey = generic.apiKey;
        keySource = "provider_env";
        sourceDetail = generic.envName;
      }
    }

    const keyless = isKeylessAllowed(providerId, baseUrl);
    const keyConfigured = keyless ? Boolean(baseUrl) : Boolean(apiKey);
    const configured = Boolean(baseUrl && model && (keyless || apiKey));

    return {
      provider: providerId,
      providerSpec: spec,
      baseUrl,
      baseUrlRedacted,
      model,
      visionModel,
      apiKey,
      keyConfigured,
      configured,
      needsModel: Boolean(baseUrl && (keyless || apiKey) && !model),
      source: "memory",
      keySource,
      sourceDetail,
      hasMemoryOverride: true,
      managedByHost: Boolean(memoryOverride.managedByHost),
    };
  }

  function getPersistenceCapabilities() {
    const backend = detectRuntimeBackend(env);
    const ephemeral = parseEphemeralFlag(env?.CLOUDDIVE_EPHEMERAL);
    const persistPolicy = resolvePersistPolicy();
    const cnbToken = getEnv("CLOUDDIVE_CNB_TOKEN") || getEnv("CNB_TOKEN");
    const runtimeRepo = (getEnv("CLOUDDIVE_REPO") || getEnv("CNB_REPO_SLUG") || getEnv("GITHUB_REPOSITORY")).replace(
      /^\/+|\/+$/g,
      "",
    );
    const runtimeBranch = getEnv("CNB_BRANCH") || getEnv("CLOUDDIVE_BRANCH") || "main";
    const owner = runtimeRepo.includes("/") ? runtimeRepo.slice(0, runtimeRepo.lastIndexOf("/")) : "";
    const leafSlug = runtimeRepo.includes("/")
      ? sanitizeSlugSegment(runtimeRepo.slice(runtimeRepo.lastIndexOf("/") + 1), "default")
      : "default";

    const rawChatSecretsRepo = getEnv("CLOUDDIVE_CHAT_SECRETS_REPO").replace(/^\/+|\/+$/g, "");
    const rawChatSecretsFile = getEnv("CLOUDDIVE_CHAT_SECRETS_FILE");
    const rawSharedSecretsRepo = getEnv("CLOUDDIVE_SECRETS_REPO").replace(/^\/+|\/+$/g, "");
    const rawSharedSecretsFile = getEnv("CLOUDDIVE_SECRETS_FILE");

    const parsedSharedBlob = parseCnbBlobUrl(rawSharedSecretsFile);
    const defaultIndependentRepo = rawChatSecretsRepo || rawSharedSecretsRepo || (owner ? `${owner}/secrets` : "");
    const defaultIndependentFile = rawChatSecretsFile
      ? (parseCnbBlobUrl(rawChatSecretsFile)?.file || rawChatSecretsFile.replace(/^\/+/, ""))
      : `clouddive-chat-${leafSlug}.yml`;
    const defaultSharedRepo = parsedSharedBlob?.repo || rawSharedSecretsRepo || (owner ? `${owner}/secrets` : "");
    const defaultSharedFile =
      parsedSharedBlob?.file || (rawSharedSecretsFile && !rawSharedSecretsFile.includes("://") ? rawSharedSecretsFile.replace(/^\/+/, "") : "clouddive.yml");

    if (persistPolicy === "memory-only") {
      return {
        backend,
        ephemeral,
        canPersistCnb: false,
        persistPolicy: "memory-only",
        managedByHost: true,
        reason: "由宿主内存托管 · 不写入云端仓库（memory-only 策略已禁止向远端写模型密钥）。",
        hint: "由宿主内存托管 · 不写入云端仓库",
        runtimeRepo,
        runtimeBranch,
        defaultIndependentRepo: "",
        defaultIndependentFile: "",
        defaultSharedRepo: "",
        defaultSharedFile: "",
      };
    }

    if (backend === "github") {
      return {
        backend: "github",
        ephemeral,
        canPersistCnb: false,
        persistPolicy: "default",
        managedByHost: false,
        reason:
          "GitHub Codespaces 不支持在容器内直写远端 Secret 仓；可先选「仅本次内存生效」，并在本机运行 `clouddive chat setup` 写入 Codespaces Secrets。",
        hint: "clouddive chat setup",
        runtimeRepo,
        runtimeBranch,
        defaultIndependentRepo: "",
        defaultIndependentFile: "",
        defaultSharedRepo: "",
        defaultSharedFile: "",
      };
    }

    if (ephemeral) {
      return {
        backend,
        ephemeral: true,
        canPersistCnb: false,
        persistPolicy: "default",
        managedByHost: false,
        reason:
          "当前为临时模式 (CLOUDDIVE_EPHEMERAL=1)，已禁用远端 Secret 仓写入；仅支持本次内存生效，本地 Docker 请写入 .env 文件。",
        hint: ".env",
        runtimeRepo,
        runtimeBranch,
        defaultIndependentRepo: "",
        defaultIndependentFile: "",
        defaultSharedRepo: "",
        defaultSharedFile: "",
      };
    }

    if (backend !== "cnb" || !cnbToken || !runtimeRepo || !runtimeRepo.includes("/")) {
      return {
        backend,
        ephemeral: false,
        canPersistCnb: false,
        persistPolicy: "default",
        managedByHost: false,
        reason:
          "当前环境缺少可写的 CNB Secret 仓凭据（CNB_TOKEN / CNB_REPO_SLUG）；仅支持本次内存生效，本地 Docker 请写入 .env 文件。",
        hint: ".env",
        runtimeRepo,
        runtimeBranch,
        defaultIndependentRepo: "",
        defaultIndependentFile: "",
        defaultSharedRepo: "",
        defaultSharedFile: "",
      };
    }

    return {
      backend: "cnb",
      ephemeral: false,
      canPersistCnb: true,
      persistPolicy: "default",
      managedByHost: false,
      reason: "",
      hint: "",
      runtimeRepo,
      runtimeBranch,
      defaultIndependentRepo,
      defaultIndependentFile,
      defaultSharedRepo,
      defaultSharedFile,
    };
  }

  function sanitizeSavedProfileId(rawId, provider, baseUrl) {
    const clean = String(rawId || "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64);
    if (clean && clean !== "cnb" && clean !== "cnb-default") return clean;
    const normBase = normalizeBaseUrlForCompare(baseUrl) || "default";
    let h = 0;
    for (let i = 0; i < normBase.length; i += 1) h = ((h * 31) + normBase.charCodeAt(i)) >>> 0;
    return `${provider}-${h.toString(36)}`.slice(0, 48);
  }

  function listSavedProfilesPublic(resolved) {
    const activeBaseNorm = normalizeBaseUrlForCompare(resolved?.baseUrl || "");
    const out = [];
    for (const sp of savedProfiles.values()) {
      const spBaseNorm = normalizeBaseUrlForCompare(sp.baseUrl || "");
      const isActive = Boolean(
        resolved?.hasMemoryOverride &&
          memoryOverride &&
          ((memoryOverride.profileId && memoryOverride.profileId === sp.id) ||
            (!memoryOverride.profileId &&
              resolved.provider === sp.provider &&
              spBaseNorm === activeBaseNorm &&
              (!sp.model || resolved.model === sp.model))),
      );
      out.push({
        id: sp.id,
        label: sp.label || CHAT_PROVIDERS[sp.provider]?.shortLabel || sp.provider,
        provider: sp.provider,
        baseUrl: sp.baseUrlRedacted || redactBaseUrl(sp.baseUrl),
        model: sp.model || "",
        visionModel: sp.visionModel || "",
        apiKeyMask: maskApiKey(sp.apiKey),
        keyConfigured: Boolean(sp.apiKey) || isKeylessAllowed(sp.provider, sp.baseUrl),
        managedByHost: Boolean(sp.managedByHost),
        active: isActive,
      });
    }
    return out;
  }

  function getPublicConfig() {
    const resolved = getResolvedConfig();
    const openAiEnvBase = resolveOpenAiEnvBaseUrl(env);
    const savedProfilesPub = listSavedProfilesPublic(resolved);
    const providers = CHAT_PROVIDER_ORDER.map((id) => {
      const spec = CHAT_PROVIDERS[id];
      const envHit = detectProviderEnvKey(id);
      const baseInfo = getProviderDefaultBaseInfo(id);
      const activeForProvider = resolved.provider === id;
      const loopbackOpenAi = id === "openai" && openAiEnvBase.isLoopback;
      const hasSavedForProvider = savedProfilesPub.some((sp) => sp.provider === id && sp.keyConfigured);
      const keyAvailable =
        (activeForProvider && Boolean(resolved.apiKey)) ||
        hasSavedForProvider ||
        Boolean(envHit.apiKey) ||
        loopbackOpenAi ||
        (getEnv("CLOUDDIVE_CHAT_PROVIDER").toLowerCase() === id && Boolean(getChatEnv("CLOUDDIVE_CHAT_API_KEY")));
      return {
        id: spec.id,
        label: spec.label,
        shortLabel: spec.shortLabel,
        regionHint: spec.regionHint,
        defaultBaseUrl: baseInfo.redactedBaseUrl,
        defaultModel: spec.defaultModel,
        defaultVisionModel: spec.defaultVisionModel,
        supportsVision: spec.supportsVision,
        apiKeyRequired: loopbackOpenAi ? false : spec.apiKeyRequired,
        modelHint: spec.modelHint || "",
        suggestedModels: spec.suggestedModels,
        ...(spec.pipelineManaged ? { pipelineManaged: true, available: Boolean(baseInfo.baseUrl) } : {}),
        detectedInEnv: spec.pipelineManaged ? Boolean(baseInfo.baseUrl) : Boolean(envHit.apiKey) || loopbackOpenAi,
        keyConfigured: spec.pipelineManaged ? Boolean(baseInfo.baseUrl)
          : id === "custom" ? Boolean(hasSavedForProvider || (activeForProvider ? resolved.baseUrl : getChatEnv("CLOUDDIVE_CHAT_BASE_URL"))) : keyAvailable,
      };
    });

    const activeSaved = savedProfilesPub.find((sp) => sp.active) || null;
    return {
      configured: resolved.configured,
      keyConfigured: resolved.keyConfigured,
      needsModel: resolved.needsModel,
      provider: resolved.provider,
      providerLabel: activeSaved?.label || resolved.providerSpec.label,
      activeProfileId: activeSaved?.id || "",
      savedProfiles: savedProfilesPub,
      baseUrl: resolved.baseUrlRedacted || redactBaseUrl(resolved.baseUrl),
      model: resolved.model,
      visionModel: resolved.visionModel,
      modelCapability: classifyChatModelCapability(resolved.model, resolved.provider),
      screenCapability: classifyChatModelCapability(resolved.visionModel || resolved.model, resolved.provider),
      apiKeyMask: resolved.providerSpec.pipelineManaged ? "" : maskApiKey(resolved.apiKey),
      source: resolved.source,
      keySource: resolved.keySource,
      sourceDetail: resolved.sourceDetail,
      hasMemoryOverride: resolved.hasMemoryOverride,
      managedByHost: Boolean(memoryOverride?.managedByHost),
      ...(memoryOverride?.managedByHost && typeof memoryOverride.hostKeySource === "string" && memoryOverride.hostKeySource
        ? { hostKeySource: memoryOverride.hostKeySource }
        : {}),
      ...(memoryOverride?.managedByHost && Number.isSafeInteger(memoryOverride.hostKeyGen) && memoryOverride.hostKeyGen >= 0
        ? { hostKeyGen: memoryOverride.hostKeyGen }
        : {}),
      ...(memoryOverride?.managedByHost && Number.isSafeInteger(memoryOverride.hostInjectSeq) && memoryOverride.hostInjectSeq >= 1
        ? { hostInjectSeq: memoryOverride.hostInjectSeq }
        : {}),
      providers,
      persistenceCapabilities: getPersistenceCapabilities(),
    };
  }

  function getSecretValues() {
    const vals = new Set();
    const current = getResolvedConfig();
    if (current.apiKey) vals.add(current.apiKey);
    if (memoryOverride?.apiKey) vals.add(memoryOverride.apiKey);
    for (const sp of savedProfiles.values()) {
      if (sp?.apiKey) vals.add(sp.apiKey);
    }
    const openAiEnvBase = resolveOpenAiEnvBaseUrl(env);
    for (const sp of openAiEnvBase.secretParts) {
      if (sp) vals.add(sp);
    }
    for (const sp of extractUrlSecretParts(getChatEnv("CLOUDDIVE_CHAT_BASE_URL"))) {
      if (sp) vals.add(sp);
    }
    for (const k of [
      "CNB_TOKEN",
      "CLOUDDIVE_CNB_TOKEN",
      "CLOUDDIVE_API_TOKEN",
      "CLOUDDIVE_ARCHIVE_KEY",
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "CLOUDDIVE_GH_TOKEN",
      ...CHAT_SECRET_ENV_KEYS,
    ]) {
      const v = getEnv(k);
      if (v) vals.add(v);
    }
    return [...vals];
  }

  async function persistToCnb({ persistMode, nextConfig, secretsRepoInput, secretsFileInput }) {
    const caps = getPersistenceCapabilities();
    if (!caps.canPersistCnb) {
      throw new ChatSecretError(caps.reason || "Remote CNB secret persistence is unavailable in this environment.", 400, "PERSIST_UNAVAILABLE");
    }

    const cnbToken = getEnv("CLOUDDIVE_CNB_TOKEN") || getEnv("CNB_TOKEN");
    const apiBase = (getEnv("CNB_API_ENDPOINT") || "https://api.cnb.cool").replace(/\/+$/, "");
    const webBase = resolveCnbWebBase(env);
    const runtimeRepo = caps.runtimeRepo;
    const runtimeBranch = caps.runtimeBranch || "main";

    let targetRepo = "";
    let targetFile = "";
    let targetBranch = "main";

    if (persistMode === "independent") {
      const parsedFromFile = parseCnbBlobUrl(secretsFileInput);
      targetRepo = validateRepoSlug(
        secretsRepoInput || parsedFromFile?.repo || caps.defaultIndependentRepo,
        "secretsRepo",
      );
      targetFile = validateSecretsFileName(
        parsedFromFile?.file || secretsFileInput || caps.defaultIndependentFile,
        "secretsFile",
      );
      if (parsedFromFile?.branch) targetBranch = parsedFromFile.branch;
    } else if (persistMode === "shared") {
      const parsedFromFile = parseCnbBlobUrl(secretsFileInput);
      if (secretsRepoInput || secretsFileInput) {
        targetRepo = validateRepoSlug(secretsRepoInput || parsedFromFile?.repo || caps.defaultSharedRepo, "secretsRepo");
        targetFile = validateSecretsFileName(parsedFromFile?.file || secretsFileInput || caps.defaultSharedFile, "secretsFile");
        if (parsedFromFile?.branch) targetBranch = parsedFromFile.branch;
      } else if (getEnv("CLOUDDIVE_SECRETS_FILE")) {
        targetRepo = validateRepoSlug(caps.defaultSharedRepo, "secretsRepo");
        targetFile = validateSecretsFileName(caps.defaultSharedFile, "secretsFile");
      } else {
        // Best-effort auto-discovery from runtime repo's `.cnb.yml` imports (e.g. clouddive-bots.yml)
        const cnbYml = await fetchCnbYmlContent({ apiBase, cnbToken, repoSlug: runtimeRepo, branch: runtimeBranch, fetchImpl });
        const imports = extractCnbYmlImports(cnbYml);
        const preferred =
          imports.map(parseCnbBlobUrl).find((b) => b && !/(?:^|\/)clouddive-chat-/i.test(b.file)) ||
          imports.map(parseCnbBlobUrl).find(Boolean);
        targetRepo = validateRepoSlug(preferred?.repo || caps.defaultSharedRepo, "secretsRepo");
        targetFile = validateSecretsFileName(preferred?.file || caps.defaultSharedFile, "secretsFile");
        if (preferred?.branch) targetBranch = preferred.branch;
      }
    } else {
      throw new ChatSecretError(`Unsupported persistMode '${persistMode}'.`, 400, "INVALID_PERSIST_MODE");
    }

    // HARD SECURITY GATE: verify target secrets repository is strictly private BEFORE any git write.
    const verifiedSecretRepo = await verifyCnbPrivateRepo({
      apiBase,
      cnbToken,
      repoSlug: targetRepo,
      fetchImpl,
    });

    // Also verify runtime repo is private before patching `.cnb.yml` in independent mode.
    let verifiedRuntimeRepo = null;
    if (persistMode === "independent") {
      verifiedRuntimeRepo = await verifyCnbPrivateRepo({
        apiBase,
        cnbToken,
        repoSlug: runtimeRepo,
        fetchImpl,
      });
    }

    const secretRemoteUrl = resolveCnbGitRemoteUrl({
      apiBase,
      repoSlug: targetRepo,
      repoInfo: verifiedSecretRepo.repoInfo,
      cnbGitBaseUrl,
      env,
    });

    const yamlUpdates = {
      CLOUDDIVE_CHAT_PROVIDER: nextConfig.provider,
      CLOUDDIVE_CHAT_BASE_URL: nextConfig.baseUrl || null,
      CLOUDDIVE_CHAT_MODEL: nextConfig.model || null,
      CLOUDDIVE_CHAT_VISION_MODEL: nextConfig.visionModel || null,
    };
    if (nextConfig.apiKey) {
      yamlUpdates.CLOUDDIVE_CHAT_API_KEY = nextConfig.apiKey;
    } else if (nextConfig.clearApiKey) {
      yamlUpdates.CLOUDDIVE_CHAT_API_KEY = null;
    }
    if (persistMode === "independent") {
      yamlUpdates.CLOUDDIVE_CHAT_SECRETS_REPO = targetRepo;
      yamlUpdates.CLOUDDIVE_CHAT_SECRETS_FILE = targetFile;
    }

    const secretPush = await commitAndPushCnbRepoFile({
      remoteUrl: secretRemoteUrl,
      cnbToken,
      branch: targetBranch,
      relFilePath: targetFile,
      commitMessage: `chore(chat): update CloudDive AI chat secrets (${targetFile})`,
      runDir,
      env,
      transformContent: (existingContent, { existed }) =>
        mergeChatSecretsYaml(existingContent, yamlUpdates, {
          allowSlug: runtimeRepo,
          isNewFile: !existed,
        }),
    });

    const importUrl = `${webBase}/${targetRepo}/-/blob/${targetBranch}/${targetFile}`;
    let cnbYmlUpdated = false;
    if (persistMode === "independent") {
      const runtimeRemoteUrl = resolveCnbGitRemoteUrl({
        apiBase,
        repoSlug: runtimeRepo,
        repoInfo: verifiedRuntimeRepo.repoInfo,
        cnbGitBaseUrl,
        env,
      });
      const runtimePush = await commitAndPushCnbRepoFile({
        remoteUrl: runtimeRemoteUrl,
        cnbToken,
        branch: runtimeBranch,
        relFilePath: ".cnb.yml",
        commitMessage: `chore(chat): import ${targetFile} in .cnb.yml`,
        runDir,
        env,
        transformContent: (existingContent, { existed }) => {
          if (!existed || !existingContent.trim()) {
            throw new ChatSecretError(
              `Cannot update .cnb.yml in '${runtimeRepo}' (branch '${runtimeBranch}'): file not found.`,
              400,
              "CNB_YML_MISSING",
            );
          }
          return patchCnbYmlImports(existingContent, importUrl);
        },
      });
      cnbYmlUpdated = runtimePush.updated;
    }

    return {
      mode: persistMode,
      persisted: true,
      secretsRepo: targetRepo,
      secretsFile: targetFile,
      secretsUrl: importUrl,
      secretFileUpdated: secretPush.updated,
      secretFileCreated: secretPush.created,
      runtimeRepo: persistMode === "independent" ? runtimeRepo : undefined,
      cnbYmlUpdated,
    };
  }

  function parseHostKeySourceField(raw, fieldName = "hostKeySource") {
    if (typeof raw !== "string") {
      throw new ChatSecretError(`${fieldName} must be a non-empty single-line string.`, 400, "INVALID_ARGUMENT");
    }
    const s = raw.trim();
    if (!s || s.length > 128 || /[\r\n\x00-\x1f\x7f]/.test(s)) {
      throw new ChatSecretError(`${fieldName} must be a non-empty single-line string (<= 128 chars).`, 400, "INVALID_ARGUMENT");
    }
    if (containsPipelineToken(s)) {
      throw new ChatSecretError(`Invalid ${fieldName} value.`, 400, "INVALID_ARGUMENT");
    }
    return s;
  }

  function parseNonNegSafeIntField(raw, fieldName) {
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
      throw new ChatSecretError(`${fieldName} must be a non-negative safe integer.`, 400, "INVALID_ARGUMENT");
    }
    return raw;
  }

  function parsePosSafeIntField(raw, fieldName) {
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1) {
      throw new ChatSecretError(`${fieldName} must be a positive safe integer.`, 400, "INVALID_ARGUMENT");
    }
    return raw;
  }

  function clearHostManagedMemoryOverride(fence = null) {
    const req = fence && typeof fence === "object" && !Array.isArray(fence) ? fence : {};
    const hasMaxKeyGen = Object.prototype.hasOwnProperty.call(req, "maxHostKeyGen") && req.maxHostKeyGen !== undefined;
    const hasKeySource = Object.prototype.hasOwnProperty.call(req, "hostKeySource") && req.hostKeySource !== undefined;
    const hasMaxSourceInjectSeq =
      Object.prototype.hasOwnProperty.call(req, "maxSourceInjectSeq") && req.maxSourceInjectSeq !== undefined;
    const hasMaxInjectSeq = Object.prototype.hasOwnProperty.call(req, "maxHostInjectSeq") && req.maxHostInjectSeq !== undefined;

    const hasBranchA = hasMaxKeyGen || hasKeySource || hasMaxSourceInjectSeq;
    if (hasBranchA && hasMaxInjectSeq) {
      throw new ChatSecretError(
        "Branch A (hostKeySource/maxHostKeyGen/maxSourceInjectSeq) cannot be combined with Branch B (maxHostInjectSeq).",
        400,
        "INVALID_ARGUMENT",
      );
    }

    let cleanHostKeySource = "";
    let cleanMaxHostKeyGen = null;
    let cleanMaxSourceInjectSeq = null;
    let cleanMaxHostInjectSeq = null;

    if (hasMaxSourceInjectSeq && (!hasMaxKeyGen || !hasKeySource)) {
      throw new ChatSecretError(
        "maxSourceInjectSeq requires both hostKeySource and maxHostKeyGen when clearing host-managed config.",
        400,
        "INVALID_ARGUMENT",
      );
    }
    if (hasMaxKeyGen) {
      cleanMaxHostKeyGen = parseNonNegSafeIntField(req.maxHostKeyGen, "maxHostKeyGen");
      if (!hasKeySource) {
        throw new ChatSecretError("maxHostKeyGen requires a non-empty hostKeySource.", 400, "INVALID_ARGUMENT");
      }
      cleanHostKeySource = parseHostKeySourceField(req.hostKeySource, "hostKeySource");
      if (hasMaxSourceInjectSeq) {
        cleanMaxSourceInjectSeq = parseNonNegSafeIntField(req.maxSourceInjectSeq, "maxSourceInjectSeq");
      }
    } else if (hasKeySource) {
      throw new ChatSecretError("hostKeySource requires maxHostKeyGen when clearing host-managed config.", 400, "INVALID_ARGUMENT");
    }

    if (hasMaxInjectSeq) {
      cleanMaxHostInjectSeq = parseNonNegSafeIntField(req.maxHostInjectSeq, "maxHostInjectSeq");
    }

    // ALWAYS record monotonic watermarks FIRST for every valid fenced revocation
    // (including no-host-override early returns and staleRevokeIgnored outcomes!).
    let keyedWatermarkRecorded = false;
    let keylessWatermarkRecorded = false;
    let injectSeqWatermarkRecorded = false;
    let watermarkRecorded = false;
    let partialLegacyFence = false;

    if (cleanMaxHostKeyGen !== null) {
      const prevKeyGenWm = revokedSourceKeyGenWatermarks.has(cleanHostKeySource)
        ? revokedSourceKeyGenWatermarks.get(cleanHostKeySource)
        : -1;
      revokedSourceKeyGenWatermarks.set(cleanHostKeySource, Math.max(prevKeyGenWm, cleanMaxHostKeyGen));
      keyedWatermarkRecorded = true;
      if (cleanMaxSourceInjectSeq !== null) {
        const prevSrcSeqWm = revokedSourceInjectSeqWatermarks.has(cleanHostKeySource)
          ? revokedSourceInjectSeqWatermarks.get(cleanHostKeySource)
          : -1;
        revokedSourceInjectSeqWatermarks.set(cleanHostKeySource, Math.max(prevSrcSeqWm, cleanMaxSourceInjectSeq));
        keylessWatermarkRecorded = true;
        watermarkRecorded = true;
      } else {
        // Legacy v0.5.9 fence missing maxSourceInjectSeq: NEVER guess 0 and NEVER record keyless watermark!
        keylessWatermarkRecorded = false;
        watermarkRecorded = false;
        partialLegacyFence = true;
      }
    } else if (cleanMaxHostInjectSeq !== null) {
      revokedInjectSeqWatermark = Math.max(revokedInjectSeqWatermark, cleanMaxHostInjectSeq);
      injectSeqWatermarkRecorded = true;
      watermarkRecorded = true;
    }

    const watermarkMeta = {
      watermarkRecorded,
      ...(cleanMaxHostKeyGen !== null ? { keyedWatermarkRecorded, keylessWatermarkRecorded } : {}),
      ...(cleanMaxHostInjectSeq !== null ? { injectSeqWatermarkRecorded } : {}),
      ...(partialLegacyFence ? { partialLegacyFence: true } : {}),
    };

    const hadHostManaged = Boolean(memoryOverride?.managedByHost);
    if (!hadHostManaged) {
      return {
        ok: true,
        cleared: false,
        staleRevokeIgnored: false,
        ...watermarkMeta,
        config: getPublicConfig(),
        persistence: { mode: "memory", persisted: false, cleared: false },
      };
    }

    // Branch A: scoped key-clear fence (hostKeySource + maxHostKeyGen + optional/v0.5.10 maxSourceInjectSeq)
    if (cleanMaxHostKeyGen !== null) {
      const curSource = typeof memoryOverride.hostKeySource === "string" ? memoryOverride.hostKeySource : "";
      if (curSource && curSource !== cleanHostKeySource) {
        return {
          ok: true,
          cleared: false,
          staleRevokeIgnored: true,
          reason: "source-mismatch",
          ...watermarkMeta,
          config: getPublicConfig(),
          persistence: { mode: "memory", persisted: false, cleared: false },
        };
      }
      const isCurrentKeyless = Boolean(!memoryOverride.apiKey);
      if (isCurrentKeyless) {
        const curSeq = Number.isSafeInteger(memoryOverride.hostInjectSeq) ? memoryOverride.hostInjectSeq : 0;
        if (cleanMaxSourceInjectSeq !== null) {
          if (curSeq > cleanMaxSourceInjectSeq) {
            return {
              ok: true,
              cleared: false,
              staleRevokeIgnored: true,
              reason: "newer-inject-seq",
              ...watermarkMeta,
              config: getPublicConfig(),
              persistence: { mode: "memory", persisted: false, cleared: false },
            };
          }
        } else if (curSeq > 0) {
          // Legacy v0.5.9 fence without maxSourceInjectSeq MUST NOT wipe a keyless override with hostInjectSeq > 0!
          return {
            ok: true,
            cleared: false,
            staleRevokeIgnored: true,
            reason: "missing-max-source-inject-seq",
            ...watermarkMeta,
            config: getPublicConfig(),
            persistence: { mode: "memory", persisted: false, cleared: false },
          };
        }
      } else if (Number.isSafeInteger(memoryOverride.hostKeyGen) && memoryOverride.hostKeyGen > cleanMaxHostKeyGen) {
        return {
          ok: true,
          cleared: false,
          staleRevokeIgnored: true,
          reason: "newer-key-gen",
          ...watermarkMeta,
          config: getPublicConfig(),
          persistence: { mode: "memory", persisted: false, cleared: false },
        };
      }
    }

    // Branch B: monotonic global disable fence (maxHostInjectSeq, including 0)
    if (cleanMaxHostInjectSeq !== null) {
      if (Number.isSafeInteger(memoryOverride.hostInjectSeq) && memoryOverride.hostInjectSeq > cleanMaxHostInjectSeq) {
        return {
          ok: true,
          cleared: false,
          staleRevokeIgnored: true,
          reason: "newer-inject-seq",
          ...watermarkMeta,
          config: getPublicConfig(),
          persistence: { mode: "memory", persisted: false, cleared: false },
        };
      }
    }

    // Branch A/B passed OR Branch C (explicit unconditional clear): clear host-managed override
    const clearedSource = memoryOverride?.hostKeySource || "";
    memoryOverride = null;
    for (const [spId, sp] of savedProfiles.entries()) {
      if (!sp?.managedByHost) continue;
      if (!clearedSource || !sp.hostKeySource || sp.hostKeySource === clearedSource) {
        savedProfiles.delete(spId);
      }
    }
    return {
      ok: true,
      cleared: true,
      staleRevokeIgnored: false,
      ...watermarkMeta,
      config: getPublicConfig(),
      persistence: { mode: "memory", persisted: false, cleared: true },
    };
  }

  async function updateConfig(body = {}, options = {}) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new ChatSecretError("Request body must be a JSON object.", 400, "INVALID_BODY");
    }

    // Host revocation path: remove ONLY a host-managed memory override without touching container env or user-local overrides.
    if (body.clearHostManaged === true) {
      return clearHostManagedMemoryOverride(body);
    }

    // Multi-provider quick-switch between already-saved in-memory profiles (zero key re-entry, origin-bound)
    if (typeof body.switchProfileId === "string" && body.switchProfileId.trim()) {
      const targetId = body.switchProfileId.trim();
      const sp = savedProfiles.get(targetId);
      if (!sp) {
        throw new ChatSecretError(`未找到已保存的模型配置：${targetId}`, 404, "PROFILE_NOT_FOUND");
      }
      memoryOverride = {
        profileId: sp.id,
        label: sp.label,
        provider: sp.provider,
        baseUrl: sp.baseUrl,
        baseUrlRedacted: sp.baseUrlRedacted,
        model: sp.model,
        visionModel: sp.visionModel,
        apiKey: sp.apiKey,
        clearApiKey: false,
        managedByHost: Boolean(sp.managedByHost),
        ...(sp.hostKeySource ? { hostKeySource: sp.hostKeySource } : {}),
        ...(Number.isSafeInteger(sp.hostKeyGen) ? { hostKeyGen: sp.hostKeyGen } : {}),
        ...(Number.isSafeInteger(sp.hostInjectSeq) ? { hostInjectSeq: sp.hostInjectSeq } : {}),
        boundProvider: sp.provider,
        boundBaseUrl: normalizeBaseUrlForCompare(sp.baseUrl),
      };
      return {
        ok: true,
        config: getPublicConfig(),
        persistence: { mode: "memory", persisted: false },
      };
    }

    // Delete a saved in-memory provider profile cleanly
    if (typeof body.deleteProfileId === "string" && body.deleteProfileId.trim()) {
      const delId = body.deleteProfileId.trim();
      const existed = savedProfiles.delete(delId);
      if (memoryOverride && memoryOverride.profileId === delId) {
        const fallback = [...savedProfiles.values()][0] || null;
        memoryOverride = fallback
          ? {
              profileId: fallback.id,
              label: fallback.label,
              provider: fallback.provider,
              baseUrl: fallback.baseUrl,
              baseUrlRedacted: fallback.baseUrlRedacted,
              model: fallback.model,
              visionModel: fallback.visionModel,
              apiKey: fallback.apiKey,
              clearApiKey: false,
              managedByHost: Boolean(fallback.managedByHost),
              boundProvider: fallback.provider,
              boundBaseUrl: normalizeBaseUrlForCompare(fallback.baseUrl),
            }
          : null;
      }
      return {
        ok: true,
        deleted: existed,
        config: getPublicConfig(),
        persistence: { mode: "memory", persisted: false },
      };
    }

    if (
      (Object.prototype.hasOwnProperty.call(body, "maxHostKeyGen") && body.maxHostKeyGen !== undefined) ||
      (Object.prototype.hasOwnProperty.call(body, "maxSourceInjectSeq") && body.maxSourceInjectSeq !== undefined) ||
      (Object.prototype.hasOwnProperty.call(body, "maxHostInjectSeq") && body.maxHostInjectSeq !== undefined)
    ) {
      throw new ChatSecretError(
        "maxHostKeyGen, maxSourceInjectSeq, and maxHostInjectSeq are only valid when clearHostManaged is true.",
        400,
        "INVALID_ARGUMENT",
      );
    }

    const hasHostKeySource = Object.prototype.hasOwnProperty.call(body, "hostKeySource") && body.hostKeySource !== undefined;
    const hasHostKeyGen = Object.prototype.hasOwnProperty.call(body, "hostKeyGen") && body.hostKeyGen !== undefined;
    const hasHostInjectSeq = Object.prototype.hasOwnProperty.call(body, "hostInjectSeq") && body.hostInjectSeq !== undefined;
    const parsedHostKeySource = hasHostKeySource ? parseHostKeySourceField(body.hostKeySource, "hostKeySource") : undefined;
    const parsedHostKeyGen = hasHostKeyGen ? parseNonNegSafeIntField(body.hostKeyGen, "hostKeyGen") : undefined;
    const parsedHostInjectSeq = hasHostInjectSeq ? parsePosSafeIntField(body.hostInjectSeq, "hostInjectSeq") : undefined;

    const current = getResolvedConfig();
    const rawProvider = body.provider !== undefined ? String(body.provider).trim().toLowerCase() : current.provider;
    const spec = CHAT_PROVIDERS[rawProvider];
    // Never accept pipeline credentials in fields that could be echoed or persisted.
    const fields = ["provider", "model", "visionModel", "secretsRepo", "secretsFile"];
    if (!spec?.pipelineManaged) fields.push("apiKey", "baseUrl");
    if (fields.some((key) => containsPipelineToken(body[key]))) {
      throw new ChatSecretError("请勿在对话配置中填写流水线凭据。", 400, "INVALID_ARGUMENT");
    }
    if (!spec) {
      throw new ChatSecretError(
        `Unsupported provider '${rawProvider}'. Supported: ${CHAT_PROVIDER_ORDER.join(", ")}.`,
        400,
        "INVALID_PROVIDER",
      );
    }
    const sameProviderAsCurrent = rawProvider === current.provider;
    const defaultBaseInfo = getProviderDefaultBaseInfo(rawProvider);

    let baseUrl = "";
    let baseUrlRedacted = "";
    if (spec.pipelineManaged) {
      if (!defaultBaseInfo.baseUrl) throw new ChatSecretError(CNB_AI_UNAVAILABLE, 400, "CNB_AI_UNAVAILABLE");
      baseUrl = defaultBaseInfo.baseUrl;
      baseUrlRedacted = defaultBaseInfo.redactedBaseUrl;
    } else if (body.baseUrl !== undefined) {
      const trimmedBase = String(body.baseUrl).trim();
      if (!trimmedBase) {
        baseUrl = defaultBaseInfo.baseUrl;
        baseUrlRedacted = defaultBaseInfo.redactedBaseUrl;
      } else if (sameProviderAsCurrent && trimmedBase === (current.baseUrlRedacted || redactBaseUrl(current.baseUrl))) {
        baseUrl = current.baseUrl;
        baseUrlRedacted = current.baseUrlRedacted || redactBaseUrl(current.baseUrl);
      } else {
        const validated = validateHttpBaseUrl(trimmedBase);
        baseUrl = stripBaseUrlUserinfo(validated) || validated;
        baseUrlRedacted = redactBaseUrl(validated);
      }
    } else if (sameProviderAsCurrent && current.baseUrl) {
      baseUrl = current.baseUrl;
      baseUrlRedacted = current.baseUrlRedacted || redactBaseUrl(current.baseUrl);
    } else {
      baseUrl = defaultBaseInfo.baseUrl;
      baseUrlRedacted = defaultBaseInfo.redactedBaseUrl;
    }

    if (!baseUrl) {
      throw new ChatSecretError(
        rawProvider === "custom"
          ? "Custom provider requires a valid http(s) baseUrl."
          : `Missing baseUrl for provider '${rawProvider}'.`,
        400,
        "MISSING_BASE_URL",
      );
    }

    const model =
      body.model !== undefined
        ? validateSingleLine(body.model, "model", { allowEmpty: true, maxLen: 160 })
        : sameProviderAsCurrent
          ? current.model
          : spec.defaultModel;

    const visionModel =
      body.visionModel !== undefined
        ? validateSingleLine(body.visionModel, "visionModel", { allowEmpty: true, maxLen: 160 })
        : sameProviderAsCurrent
          ? current.visionModel
          : spec.defaultVisionModel || "";

    const rawApiKey =
      !spec.pipelineManaged && body.apiKey !== undefined ? validateSingleLine(body.apiKey, "apiKey", { allowEmpty: true, maxLen: 512 }) : "";
    const clearApiKey =
      body.clearApiKey === true || (sameProviderAsCurrent && !rawApiKey && Boolean(memoryOverride?.clearApiKey));

    const nextBaseNorm = normalizeBaseUrlForCompare(baseUrl);
    const hasMemoryKeyForProvider = Boolean(
      !spec.pipelineManaged && !clearApiKey && memoryOverride && memoryOverride.provider === rawProvider && memoryOverride.apiKey,
    );

    const envOnly = resolveFromEnvOnly();
    const envTargetForProvider = (() => {
      if (envOnly.provider === rawProvider && envOnly.apiKey) {
        return { apiKey: envOnly.apiKey, baseUrl: envOnly.baseUrl };
      }
      const generic = detectProviderEnvKey(rawProvider);
      if (generic.apiKey) {
        return { apiKey: generic.apiKey, baseUrl: defaultBaseInfo.baseUrl };
      }
      return null;
    })();

    // Anti-exfiltration: refuse to silently forward an existing memory, current, or env API key to a different baseUrl.
    if (!spec.pipelineManaged && !clearApiKey && !rawApiKey && body.baseUrl !== undefined) {
      if (hasMemoryKeyForProvider) {
        const prevMemBaseNorm = normalizeBaseUrlForCompare(
          memoryOverride.boundBaseUrl || memoryOverride.baseUrl || current.baseUrl,
        );
        if (prevMemBaseNorm && nextBaseNorm && prevMemBaseNorm !== nextBaseNorm) {
          throw new ChatSecretError(
            "Changing baseUrl cannot reuse an existing in-memory API key; please provide a new apiKey explicitly.",
            400,
            "BASE_URL_CHANGE_REQUIRES_API_KEY",
          );
        }
      } else if (sameProviderAsCurrent && current.apiKey) {
        const prevCurBaseNorm = normalizeBaseUrlForCompare(current.baseUrl);
        if (prevCurBaseNorm && nextBaseNorm && prevCurBaseNorm !== nextBaseNorm) {
          throw new ChatSecretError(
            "Changing baseUrl cannot reuse an existing API key; please provide a new apiKey explicitly.",
            400,
            "BASE_URL_CHANGE_REQUIRES_API_KEY",
          );
        }
      } else if (envTargetForProvider) {
        const trustedEnvBaseNorm = normalizeBaseUrlForCompare(envTargetForProvider.baseUrl);
        if (!trustedEnvBaseNorm || (nextBaseNorm && trustedEnvBaseNorm !== nextBaseNorm)) {
          throw new ChatSecretError(
            "Switching provider with a custom baseUrl cannot reuse an environment API key; please provide a new apiKey explicitly.",
            400,
            "BASE_URL_CHANGE_REQUIRES_API_KEY",
          );
        }
      }
    }

    // Determine effective key (without leaking keys across unrelated providers or custom baseUrls)
    let effectiveKey = "";
    let storedMemKey = "";
    let reusedHostManagedKey = false;
    let reusedUserOwnedMemoryKey = false;
    if (spec.pipelineManaged || clearApiKey) {
      effectiveKey = "";
      storedMemKey = "";
    } else if (rawApiKey) {
      effectiveKey = rawApiKey;
      storedMemKey = rawApiKey;
      if (memoryOverride?.managedByHost && memoryOverride.apiKey && rawApiKey === memoryOverride.apiKey) {
        reusedHostManagedKey = true;
      }
    } else if (hasMemoryKeyForProvider) {
      effectiveKey = memoryOverride.apiKey;
      storedMemKey = memoryOverride.apiKey;
      reusedHostManagedKey = Boolean(memoryOverride.managedByHost);
      reusedUserOwnedMemoryKey = !memoryOverride.managedByHost;
    } else if (envTargetForProvider) {
      const trustedEnvBaseNorm = normalizeBaseUrlForCompare(envTargetForProvider.baseUrl);
      if (trustedEnvBaseNorm && trustedEnvBaseNorm === nextBaseNorm) {
        effectiveKey = envTargetForProvider.apiKey;
      }
    }

    const persistMode = String(body.persistMode || "memory").trim().toLowerCase();
    if (!["memory", "independent", "shared"].includes(persistMode)) {
      throw new ChatSecretError("persistMode must be one of: memory, independent, shared.", 400, "INVALID_PERSIST_MODE");
    }
    if (resolvePersistPolicy() === "memory-only" && (persistMode === "independent" || persistMode === "shared")) {
      throw new ChatSecretError(
        "Remote secret persistence is locked by host memory-only policy; only persistMode 'memory' is allowed.",
        403,
        "PERSIST_LOCKED_MEMORY_ONLY",
      );
    }

    if (!spec.pipelineManaged && rawApiKey && hasHostKeyGen && parsedHostKeyGen === 0) {
      throw new ChatSecretError(
        "Keyed host injection cannot specify hostKeyGen=0.",
        400,
        "INVALID_ARGUMENT",
      );
    }
    if (!rawApiKey && reusedHostManagedKey) {
      if (
        hasHostKeySource &&
        typeof memoryOverride?.hostKeySource === "string" &&
        memoryOverride.hostKeySource &&
        parsedHostKeySource !== memoryOverride.hostKeySource
      ) {
        throw new ChatSecretError(
          `Conflicting hostKeySource ('${parsedHostKeySource}' != '${memoryOverride.hostKeySource}') while reusing an existing host-managed API key without supplying a new apiKey.`,
          400,
          "INVALID_ARGUMENT",
        );
      }
      if (hasHostKeyGen) {
        if (parsedHostKeyGen === 0) {
          throw new ChatSecretError(
            "Cannot set hostKeyGen=0 while reusing an existing host-managed API key.",
            400,
            "INVALID_ARGUMENT",
          );
        }
        if (
          Number.isSafeInteger(memoryOverride?.hostKeyGen) &&
          memoryOverride.hostKeyGen > 0 &&
          parsedHostKeyGen !== memoryOverride.hostKeyGen
        ) {
          throw new ChatSecretError(
            `Conflicting hostKeyGen (${parsedHostKeyGen} != ${memoryOverride.hostKeyGen}) while reusing an existing host-managed API key without supplying a new apiKey.`,
            400,
            "INVALID_ARGUMENT",
          );
        }
      }
    }

    const prevHostManaged = Boolean(memoryOverride?.managedByHost);
    const prevBoundBase = normalizeBaseUrlForCompare(
      memoryOverride?.boundBaseUrl || memoryOverride?.baseUrl || current.baseUrl,
    );
    const sameProviderAndBase = Boolean(
      prevHostManaged &&
        sameProviderAsCurrent &&
        (!prevBoundBase || !nextBaseNorm || prevBoundBase === nextBaseNorm),
    );
    // Preserve host-managed state when ordinary Viewer changes only model/visionModel on an existing
    // keyless host override (e.g. CNB built-in AI) without submitting a new user-owned apiKey.
    const reusedHostManagedKeyless = Boolean(
      sameProviderAndBase &&
        !rawApiKey &&
        !clearApiKey &&
        body.managedByHost !== false &&
        (spec.pipelineManaged || !memoryOverride?.apiKey),
    );

    // Distinguish key origin from persistence policy: only host management injections
    // (Bearer /chat/config or explicit managedByHost: true) or updates reusing an existing
    // host-managed override are marked managedByHost. User-entered keys under memory-only stay user-owned;
    // when a host pushes a same-provider/same-baseUrl update without supplying a new apiKey, preserve
    // the existing user-owned key's managedByHost: false attribution so clearHostManaged cannot wipe it.
    const nextManagedByHost = reusedUserOwnedMemoryKey
      ? false
      : Boolean(
          options?.managedByHost === true ||
            body.managedByHost === true ||
            reusedHostManagedKey ||
            reusedHostManagedKeyless,
        );
    const persistedHostApiKey = spec.pipelineManaged ? "" : storedMemKey;
    const isFinalKeylessHostOverride = Boolean(!persistedHostApiKey && !reusedHostManagedKey);

    // Strictly reject positive hostKeyGen (> 0) ONLY on final keyless host-managed overrides
    // (preserves user-owned key reuse where nextManagedByHost === false).
    if (nextManagedByHost && isFinalKeylessHostOverride && hasHostKeyGen && parsedHostKeyGen > 0) {
      throw new ChatSecretError(
        `Keyless host-managed override cannot specify positive hostKeyGen (${parsedHostKeyGen} > 0).`,
        400,
        "INVALID_HOST_KEY_METADATA",
      );
    }

    // Pre-commit monotonic watermark interception on explicit host injections (isExplicitHostInject === true).
    // User-owned writes and Viewer model-only tweaks on an existing host override (isExplicitHostInject === false)
    // are NOT external host injections and are never intercepted by host revocation watermarks.
    const isExplicitHostInject = Boolean(
      options?.isExplicitHostInject === true ||
        options?.managedByHost === true ||
        body.managedByHost === true ||
        hasHostKeySource ||
        hasHostKeyGen ||
        hasHostInjectSeq,
    );
    if (isExplicitHostInject) {
      const incomingInjectSeq = parsedHostInjectSeq !== undefined ? parsedHostInjectSeq : 0;
      if (revokedInjectSeqWatermark >= 0 && incomingInjectSeq <= revokedInjectSeqWatermark) {
        throw new ChatSecretError(
          `Host injection rejected: hostInjectSeq (${incomingInjectSeq}) <= revokedInjectSeqWatermark (${revokedInjectSeqWatermark}).`,
          409,
          "STALE_HOST_INJECT_REJECTED",
          { reason: "revoked-inject-seq-watermark", hostInjectSeq: incomingInjectSeq, watermark: revokedInjectSeqWatermark },
        );
      }
      const isKeyedHostInject = Boolean(
        (!spec.pipelineManaged && (rawApiKey || reusedHostManagedKey)) ||
          (!nextManagedByHost && parsedHostKeyGen !== undefined && parsedHostKeyGen > 0),
      );
      if (isKeyedHostInject) {
        const wmSource =
          parsedHostKeySource ||
          (!rawApiKey && reusedHostManagedKey && typeof memoryOverride?.hostKeySource === "string" && memoryOverride.hostKeySource
            ? memoryOverride.hostKeySource
            : undefined);
        if (revokedSourceKeyGenWatermarks.size > 0 && !wmSource) {
          throw new ChatSecretError(
            "Host injection rejected: missing hostKeySource while keyed source revocation watermarks are active.",
            409,
            "STALE_HOST_INJECT_REJECTED",
            { reason: "missing-host-key-source" },
          );
        }
        if (wmSource && revokedSourceKeyGenWatermarks.has(wmSource)) {
          const wm = revokedSourceKeyGenWatermarks.get(wmSource);
          const incomingKeyGen =
            parsedHostKeyGen !== undefined
              ? parsedHostKeyGen
              : !rawApiKey && reusedHostManagedKey && Number.isSafeInteger(memoryOverride?.hostKeyGen)
                ? memoryOverride.hostKeyGen
                : 0;
          if (incomingKeyGen <= wm) {
            throw new ChatSecretError(
              `Host injection rejected: hostKeyGen (${incomingKeyGen}) <= revoked watermark (${wm}) for '${wmSource}'.`,
              409,
              "STALE_HOST_INJECT_REJECTED",
              { reason: "revoked-source-key-gen-watermark", hostKeySource: wmSource, hostKeyGen: incomingKeyGen, watermark: wm },
            );
          }
        }
      } else {
        if (revokedSourceInjectSeqWatermarks.size > 0 && !parsedHostKeySource) {
          throw new ChatSecretError(
            "Host injection rejected: missing hostKeySource while keyless source revocation watermarks are active.",
            409,
            "STALE_HOST_INJECT_REJECTED",
            { reason: "missing-host-key-source" },
          );
        }
        if (parsedHostKeySource && revokedSourceInjectSeqWatermarks.has(parsedHostKeySource)) {
          const wm = revokedSourceInjectSeqWatermarks.get(parsedHostKeySource);
          if (incomingInjectSeq <= wm) {
            throw new ChatSecretError(
              `Host injection rejected: hostInjectSeq (${incomingInjectSeq}) <= revoked keyless watermark (${wm}) for '${parsedHostKeySource}'.`,
              409,
              "STALE_HOST_INJECT_REJECTED",
              { reason: "revoked-source-inject-seq-watermark", hostKeySource: parsedHostKeySource, hostInjectSeq: incomingInjectSeq, watermark: wm },
            );
          }
        }
      }
    }

    if (
      (persistMode === "independent" || persistMode === "shared") &&
      (reusedHostManagedKey || reusedHostManagedKeyless || options?.managedByHost === true || body.managedByHost === true)
    ) {
      throw new ChatSecretError(
        "Host-managed memory API keys are permanently forbidden from persisting to remote CNB repositories.",
        403,
        "HOST_KEY_PERSIST_FORBIDDEN",
      );
    }

    let persistence = { mode: "memory", persisted: false };
    if (persistMode === "independent" || persistMode === "shared") {
      persistence = await persistToCnb({
        persistMode,
        nextConfig: spec.pipelineManaged
          ? {
              provider: rawProvider,
              model: model || spec.defaultModel,
              visionModel: visionModel === spec.defaultVisionModel ? "" : visionModel,
            }
          : { provider: rawProvider, baseUrl, model, visionModel, apiKey: effectiveKey, clearApiKey },
        secretsRepoInput: body.secretsRepo,
        secretsFileInput: body.secretsFile,
      });
    }

    // Preserve host source & dual-generation metadata when reusing an existing host-managed key
    // or updating only model/visionModel on the same host-managed provider/baseUrl (including keyless CNB).
    // User-owned overrides (nextManagedByHost === false) MUST NEVER inherit host metadata!
    let nextHostMeta = {};
    if (nextManagedByHost) {
      const canPreservePriorHostMeta = Boolean(
        prevHostManaged &&
          (reusedHostManagedKey || reusedHostManagedKeyless || (sameProviderAndBase && !rawApiKey && !clearApiKey)),
      );
      const resolvedHostKeySource = hasHostKeySource
        ? parsedHostKeySource
        : canPreservePriorHostMeta && typeof memoryOverride.hostKeySource === "string" && memoryOverride.hostKeySource
          ? memoryOverride.hostKeySource
          : undefined;
      const sameSourceAsPrev =
        !hasHostKeySource ||
        (typeof memoryOverride?.hostKeySource === "string" && memoryOverride.hostKeySource === parsedHostKeySource);
      const resolvedHostKeyGen = isFinalKeylessHostOverride
        ? 0
        : hasHostKeyGen
          ? parsedHostKeyGen
          : canPreservePriorHostMeta &&
              sameSourceAsPrev &&
              Number.isSafeInteger(memoryOverride.hostKeyGen) &&
              memoryOverride.hostKeyGen >= 0
            ? memoryOverride.hostKeyGen
            : undefined;
      const resolvedHostInjectSeq = hasHostInjectSeq
        ? parsedHostInjectSeq
        : canPreservePriorHostMeta &&
            sameSourceAsPrev &&
            Number.isSafeInteger(memoryOverride.hostInjectSeq) &&
            memoryOverride.hostInjectSeq >= 1
          ? memoryOverride.hostInjectSeq
          : undefined;
      nextHostMeta = {
        ...(resolvedHostKeySource !== undefined ? { hostKeySource: resolvedHostKeySource } : {}),
        ...(resolvedHostKeyGen !== undefined ? { hostKeyGen: resolvedHostKeyGen } : {}),
        ...(resolvedHostInjectSeq !== undefined ? { hostInjectSeq: resolvedHostInjectSeq } : {}),
      };
    }

    const profileLabel =
      !spec.pipelineManaged && body.label !== undefined
        ? validateSingleLine(body.label, "label", { allowEmpty: true, maxLen: 48 })
        : "";
    const nextProfileId = !spec.pipelineManaged
      ? sanitizeSavedProfileId(body.profileId || body.modelEntryId || "", rawProvider, baseUrl)
      : "";

    memoryOverride = spec.pipelineManaged
      ? {
          provider: rawProvider,
          model,
          visionModel,
          managedByHost: nextManagedByHost,
          ...nextHostMeta,
          boundProvider: rawProvider,
          boundBaseUrl: normalizeBaseUrlForCompare(baseUrl),
        }
      : {
          profileId: nextProfileId,
          label: profileLabel || spec.shortLabel,
          provider: rawProvider,
          baseUrl,
          baseUrlRedacted,
          model,
          visionModel,
          apiKey: storedMemKey,
          clearApiKey,
          managedByHost: nextManagedByHost,
          ...nextHostMeta,
          boundProvider: rawProvider,
          boundBaseUrl: nextBaseNorm,
        };

    // Remember configured non-CNB providers in multi-provider memory map for instant switching
    if (!spec.pipelineManaged && !clearApiKey && (effectiveKey || isKeylessAllowed(rawProvider, baseUrl))) {
      const prevSaved = savedProfiles.get(nextProfileId);
      savedProfiles.set(nextProfileId, {
        id: nextProfileId,
        label: profileLabel || prevSaved?.label || spec.shortLabel,
        provider: rawProvider,
        baseUrl,
        baseUrlRedacted,
        model,
        visionModel,
        apiKey: effectiveKey || storedMemKey || "",
        managedByHost: nextManagedByHost,
        ...(nextHostMeta.hostKeySource ? { hostKeySource: nextHostMeta.hostKeySource } : {}),
        ...(nextHostMeta.hostKeyGen !== undefined ? { hostKeyGen: nextHostMeta.hostKeyGen } : {}),
        ...(nextHostMeta.hostInjectSeq !== undefined ? { hostInjectSeq: nextHostMeta.hostInjectSeq } : {}),
        updatedAt: Date.now(),
      });
    } else if (!spec.pipelineManaged && clearApiKey && nextProfileId) {
      savedProfiles.delete(nextProfileId);
    }

    return {
      ok: true,
      config: getPublicConfig(),
      persistence,
    };
  }

  async function listAvailableModels({ provider = "", baseUrl = "", fetchImpl: overrideFetch = undefined, timeoutMs = 6000 } = {}) {
    const current = getResolvedConfig();
    const rawProvider = String(provider ?? "").trim().toLowerCase();
    const targetProvider = rawProvider || current.provider;
    if (!CHAT_PROVIDERS[targetProvider]) {
      throw new ChatSecretError(
        `Unsupported provider '${targetProvider}'. Supported: ${CHAT_PROVIDER_ORDER.join(", ")}.`,
        400,
        "INVALID_PROVIDER",
      );
    }
    const spec = CHAT_PROVIDERS[targetProvider];
    const sameProvider = targetProvider === current.provider;
    if (spec.pipelineManaged) {
      return fetchAvailableModels({ provider: targetProvider, env, currentModel: sameProvider ? current.model : spec.defaultModel });
    }
    const defaultBaseInfo = getProviderDefaultBaseInfo(targetProvider);

    let effectiveBaseUrl = "";
    if (String(baseUrl ?? "").trim()) {
      effectiveBaseUrl = validateHttpBaseUrl(baseUrl);
    } else if (sameProvider && current.baseUrl) {
      effectiveBaseUrl = current.baseUrl;
    } else {
      effectiveBaseUrl = defaultBaseInfo.baseUrl;
    }

    const effBaseNorm = normalizeBaseUrlForCompare(effectiveBaseUrl);
    let effectiveApiKey = "";
    if (sameProvider) {
      if (current.apiKey && normalizeBaseUrlForCompare(current.baseUrl) === effBaseNorm) {
        effectiveApiKey = current.apiKey;
      }
    } else if (memoryOverride && memoryOverride.provider === targetProvider && memoryOverride.apiKey) {
      if (normalizeBaseUrlForCompare(memoryOverride.boundBaseUrl || memoryOverride.baseUrl) === effBaseNorm) {
        effectiveApiKey = memoryOverride.apiKey;
      }
    } else {
      const envOnly = resolveFromEnvOnly();
      if (
        envOnly.provider === targetProvider &&
        envOnly.apiKey &&
        normalizeBaseUrlForCompare(envOnly.baseUrl) === effBaseNorm
      ) {
        effectiveApiKey = envOnly.apiKey;
      } else if (defaultBaseInfo.baseUrl && normalizeBaseUrlForCompare(defaultBaseInfo.baseUrl) === effBaseNorm) {
        effectiveApiKey = detectProviderEnvKey(targetProvider).apiKey;
      }
    }

    return fetchAvailableModels({
      provider: targetProvider,
      baseUrl: effectiveBaseUrl,
      apiKey: effectiveApiKey,
      currentModel: sameProvider ? current.model : spec.defaultModel,
      suggestedModels: spec.suggestedModels,
      secretValues: getSecretValues(),
      fetchImpl: overrideFetch || fetchImpl,
      timeoutMs,
    });
  }

  function clearMemoryOverride() {
    const hadOverride = Boolean(memoryOverride) || savedProfiles.size > 0;
    memoryOverride = null;
    savedProfiles.clear();
    return {
      ok: true,
      cleared: hadOverride,
      config: getPublicConfig(),
    };
  }

  // Server-only snapshot. Never merge into process.env, child processes or public config.
  // Only share a key with the matching official Realtime Voice endpoint (never forward custom proxy keys).
  function getLiveEnvOverrides() {
    const { provider, apiKey, baseUrl } = getResolvedConfig();
    if (!apiKey || containsPipelineToken(apiKey) || !["qwen", "zhipu", "openai", "gemini"].includes(provider)) return {};
    const spec = CHAT_PROVIDERS[provider];
    const officialBase = normalizeBaseUrlForCompare(spec.defaultBaseUrl);
    const activeBase = normalizeBaseUrlForCompare(baseUrl);
    if (officialBase && activeBase && activeBase !== officialBase) return {};
    return { [spec.envKeys[0]]: apiKey };
  }

  // Server-only helper for POST /chat/test and POST /viewer/chat/test.
  // Never forwards stored API keys to a different caller-supplied baseUrl!
  function resolveForTest({ provider = "", baseUrl = "", apiKey = "", model = "" } = {}) {
    const current = getResolvedConfig();
    const targetProvider = String(provider || current.provider || "openai").trim().toLowerCase();
    const spec = CHAT_PROVIDERS[targetProvider] || null;
    if (!spec) {
      throw new ChatSecretError(`不支持的模型供应商：${targetProvider}`, 400, "INVALID_PROVIDER");
    }
    const cleanModel = String(model ?? "").trim() || (targetProvider === current.provider ? current.model : spec.defaultModel);
    if (spec.pipelineManaged) {
      return { provider: targetProvider, baseUrl: "", apiKey: "", model: cleanModel };
    }
    const defaultInfo = getProviderDefaultBaseInfo(targetProvider);
    const effectiveBaseUrl = String(baseUrl ?? "").trim()
      ? validateHttpBaseUrl(String(baseUrl).trim())
      : (targetProvider === current.provider && current.baseUrl) || defaultInfo.baseUrl;
    const explicitKey = stripBearerPrefix(apiKey);
    let effectiveKey = explicitKey;
    if (!effectiveKey) {
      const effNorm = normalizeBaseUrlForCompare(effectiveBaseUrl);
      const curNorm = normalizeBaseUrlForCompare(current.baseUrl);
      const defNorm = normalizeBaseUrlForCompare(defaultInfo.baseUrl);
      if (targetProvider === current.provider && curNorm && effNorm === curNorm && current.apiKey) {
        effectiveKey = current.apiKey;
      } else if (defNorm && effNorm === defNorm) {
        effectiveKey = detectProviderEnvKey(targetProvider).apiKey;
      }
    }
    return {
      provider: targetProvider,
      baseUrl: effectiveBaseUrl,
      apiKey: effectiveKey,
      model: cleanModel,
    };
  }

  return {
    getLiveEnvOverrides,
    getResolvedConfig,
    getPublicConfig,
    getPersistenceCapabilities,
    getSecretValues,
    updateConfig,
    clearHostManagedMemoryOverride,
    clearMemoryOverride,
    fetchAvailableModels: listAvailableModels,
    resolveForTest,
  };
}
