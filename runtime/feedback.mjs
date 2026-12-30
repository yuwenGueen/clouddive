#!/usr/bin/env node
// Server-side Feedback & Auto Issue Creation module for CloudDive.
// NEVER exposed under CLIENT_VIEWER_MODULES.
// Automatically routes issues to the matching CNB or GitHub repository based on the active backend,
// redacts all credentials and private runtime repository identifiers before submission,
// retries without labels for non-collaborator tokens, and falls back to pre-filled web issue URLs.

import { buildChatCompletionsUrl } from "./chat-agent.mjs";
import { redactChatSecrets } from "./chat-secrets.mjs";

export function detectFeedbackBackend(env = process.env) {
  const explicit = String(env?.CLOUDDIVE_BACKEND || "").trim().toLowerCase();
  if (explicit === "cnb" || explicit === "github") return explicit;
  if (String(env?.CODESPACES || "").trim().toLowerCase() === "true") return "github";
  if (String(env?.GITHUB_REPOSITORY || "").trim() && !String(env?.CNB_REPO_SLUG || "").trim()) return "github";
  if (
    String(env?.CNB_BUILD_ID || "").trim() ||
    String(env?.CNB_REPO_SLUG || "").trim() ||
    String(env?.CNB_TOKEN || "").trim() ||
    String(env?.CLOUDDIVE_CNB_TOKEN || "").trim()
  ) {
    return "cnb";
  }
  return "local";
}

function parseSseDataLines(chunkText, state) {
  const events = [];
  const combined = (state.buffer || "") + String(chunkText || "");
  const lines = combined.split(/\r?\n/);
  state.buffer = lines.pop() ?? "";
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload) continue;
    if (payload === "[DONE]") {
      events.push({ done: true });
      continue;
    }
    try {
      events.push({ done: false, data: JSON.parse(payload) });
    } catch {}
  }
  return events;
}

export const DEFAULT_CNB_FEEDBACK_REPO = "yuwen-gueen/clouddive";
export const DEFAULT_GITHUB_FEEDBACK_REPO = "yuwenGueen/clouddive";

const MAX_FEEDBACK_TITLE_CHARS = 140;
const MAX_FEEDBACK_BODY_CHARS = 24_000;
const MAX_PREFILL_URL_CHARS = 6_000;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX_CREATES = 5;

const SAFE_REPO_SLUG_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/;
const SAFE_LABEL_RE = /^[A-Za-z0-9\u4e00-\u9fff ._:/-]{1,40}$/;

export const FEEDBACK_TYPES = Object.freeze({
  feature: Object.freeze({
    id: "feature",
    label: "功能需求",
    labelEn: "Feature Request",
    prefix: "[Feature]",
    defaultLabels: Object.freeze(["enhancement"]),
    bodyHeading: "需求描述",
    bodyHeadingEn: "Feature Description",
  }),
  bug: Object.freeze({
    id: "bug",
    label: "Bug 反馈",
    labelEn: "Bug Report",
    prefix: "[Bug]",
    defaultLabels: Object.freeze(["bug"]),
    bodyHeading: "问题描述",
    bodyHeadingEn: "Problem Description",
  }),
  ux: Object.freeze({
    id: "ux",
    label: "体验优化",
    labelEn: "UX Improvement",
    prefix: "[UX]",
    defaultLabels: Object.freeze(["enhancement"]),
    bodyHeading: "优化建议",
    bodyHeadingEn: "Improvement Suggestion",
  }),
  question: Object.freeze({
    id: "question",
    label: "使用咨询",
    labelEn: "Question",
    prefix: "[Feedback]",
    defaultLabels: Object.freeze(["question"]),
    bodyHeading: "反馈内容",
    bodyHeadingEn: "Feedback",
  }),
});

function isEnglishLang(lang) {
  const s = String(lang || "").trim().toLowerCase();
  return s === "en" || s.startsWith("en-") || s.startsWith("en_");
}

export function normalizeFeedbackType(raw) {
  const key = String(raw || "").trim().toLowerCase();
  if (key === "bug" || key === "issue" || key === "error" || key === "defect") return "bug";
  if (key === "ux" || key === "ui" || key === "polish" || key === "improvement") return "ux";
  if (key === "question" || key === "help" || key === "other" || key === "docs") return "question";
  return "feature";
}

export function sanitizeRepoSlug(raw) {
  const clean = String(raw || "")
    .trim()
    .replace(/^https?:\/\/(?:cnb\.cool|github\.com)\//i, "")
    .replace(/\.git$/i, "")
    .replace(/^\/+|\/+$/g, "");
  if (!clean || clean.length > 180 || clean.includes("..")) return "";
  return SAFE_REPO_SLUG_RE.test(clean) ? clean : "";
}

function encodeSlugPath(slug) {
  return String(slug || "")
    .split("/")
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

export function deriveRepoFromImage(imageRef, platform) {
  const raw = String(imageRef || "").trim();
  if (!raw) return "";
  const withoutDigest = raw.split("@")[0];
  const lastColon = withoutDigest.lastIndexOf(":");
  const lastSlash = withoutDigest.lastIndexOf("/");
  const noTag = lastColon > lastSlash ? withoutDigest.slice(0, lastColon) : withoutDigest;

  if (platform === "cnb") {
    const m = noTag.match(/^docker\.cnb\.cool\/(.+)$/i);
    if (!m) return "";
    const slug = sanitizeRepoSlug(m[1]);
    return slug && !slug.includes("/clouddive-") ? slug : "";
  }
  if (platform === "github") {
    const m = noTag.match(/^ghcr\.io\/([^/]+\/[^/]+)$/i);
    if (!m) return "";
    const slug = sanitizeRepoSlug(m[1]);
    if (!slug || slug.includes("/clouddive-")) return "";
    if (slug.toLowerCase() === DEFAULT_GITHUB_FEEDBACK_REPO.toLowerCase()) {
      return DEFAULT_GITHUB_FEEDBACK_REPO;
    }
    return slug;
  }
  return "";
}

function normalizePlatformChoice(raw) {
  const v = String(raw || "").trim().toLowerCase();
  if (v === "cnb" || v === "github") return v;
  return "";
}

function resolveFeedbackToken(platform, env = process.env) {
  const read = (k) => String(env?.[k] ?? "").trim();
  const explicit = read("CLOUDDIVE_FEEDBACK_TOKEN");
  if (explicit) return { token: explicit, source: "feedback_token" };
  if (platform === "cnb") {
    const custom = read("CLOUDDIVE_CNB_TOKEN");
    if (custom) return { token: custom, source: "cnb_token" };
    const pipeline = read("CNB_TOKEN");
    if (pipeline) return { token: pipeline, source: "cnb_pipeline_token" };
    return { token: "", source: "" };
  }
  const ghCustom = read("CLOUDDIVE_GH_TOKEN") || read("CLOUDDIVE_GITHUB_TOKEN");
  if (ghCustom) return { token: ghCustom, source: "github_token" };
  const ghCli = read("GH_TOKEN");
  if (ghCli) return { token: ghCli, source: "gh_token" };
  const ghToken = read("GITHUB_TOKEN");
  if (ghToken) return { token: ghToken, source: "github_token" };
  return { token: "", source: "" };
}

export function resolveFeedbackTarget({ env = process.env, preferredPlatform = "" } = {}) {
  const detectedBackend = detectFeedbackBackend(env);
  const read = (k) => String(env?.[k] ?? "").trim();
  const explicitPlatform = normalizePlatformChoice(read("CLOUDDIVE_FEEDBACK_PLATFORM"));
  const requestedPlatform = normalizePlatformChoice(preferredPlatform);

  let platform;
  let configurablePlatform = false;
  if (detectedBackend === "cnb" || detectedBackend === "github") {
    platform = explicitPlatform || detectedBackend;
  } else {
    configurablePlatform = true;
    const hasGh = Boolean(read("CLOUDDIVE_GH_TOKEN") || read("GH_TOKEN") || read("GITHUB_TOKEN"));
    const hasCnb = Boolean(read("CLOUDDIVE_CNB_TOKEN") || read("CNB_TOKEN"));
    platform = requestedPlatform || explicitPlatform || (hasGh && !hasCnb ? "github" : "cnb");
  }

  const explicitRepo = sanitizeRepoSlug(read("CLOUDDIVE_FEEDBACK_REPO"));
  const platformRepo = sanitizeRepoSlug(
    platform === "cnb" ? read("CLOUDDIVE_FEEDBACK_CNB_REPO") : read("CLOUDDIVE_FEEDBACK_GITHUB_REPO"),
  );
  const imageDerivedRepo = deriveRepoFromImage(read("CLOUDDIVE_IMAGE"), platform);
  const defaultRepo = platform === "cnb" ? DEFAULT_CNB_FEEDBACK_REPO : DEFAULT_GITHUB_FEEDBACK_REPO;
  const repo = explicitRepo || platformRepo || imageDerivedRepo || defaultRepo;

  const apiBase =
    platform === "cnb"
      ? (read("CNB_API_ENDPOINT") || "https://api.cnb.cool").replace(/\/+$/, "")
      : (read("CLOUDDIVE_GITHUB_API_ENDPOINT") || read("GITHUB_API_URL") || "https://api.github.com").replace(/\/+$/, "");
  const webBase =
    platform === "cnb"
      ? (read("CLOUDDIVE_CNB_WEB_URL") || "https://cnb.cool").replace(/\/+$/, "")
      : (read("CLOUDDIVE_GITHUB_WEB_URL") || "https://github.com").replace(/\/+$/, "");

  const { token, source: tokenSource } = resolveFeedbackToken(platform, env);
  const webIssuesUrl = platform === "cnb" ? `${webBase}/${repo}/-/issues` : `${webBase}/${repo}/issues`;

  return {
    backend: detectedBackend,
    platform,
    platformLabel: platform === "cnb" ? "CNB" : "GitHub",
    repo,
    apiBase,
    webBase,
    webIssuesUrl,
    configurablePlatform,
    hasToken: Boolean(token),
    tokenSource,
    canAutoCreate: Boolean(token),
  };
}

export function deriveFeedbackTitle(rawTitle, description, type = "feature") {
  const spec = FEEDBACK_TYPES[normalizeFeedbackType(type)] || FEEDBACK_TYPES.feature;
  let candidate = String(rawTitle || "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!candidate) {
    const lines = String(description || "")
      .split(/\r?\n/)
      .map((line) => line.replace(/^[#>*\-\s\d.]+/, "").trim())
      .filter(Boolean);
    candidate = lines[0] || "CloudDive 使用反馈";
    if (candidate.length > 68) {
      candidate = `${candidate.slice(0, 67)}…`;
    }
  }

  if (!/^\[[^\]\r\n]{1,24}\]/.test(candidate)) {
    candidate = `${spec.prefix} ${candidate}`;
  }

  if (candidate.length > MAX_FEEDBACK_TITLE_CHARS) {
    candidate = `${candidate.slice(0, MAX_FEEDBACK_TITLE_CHARS - 1)}…`;
  }
  return candidate;
}

export function redactFeedbackText(text, { secrets = [], privateRepos = [] } = {}) {
  let out = redactChatSecrets(String(text ?? ""), secrets);
  // Also strip common PAT/token patterns and viewer tickets even if not in current env.
  out = out
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g, "[REDACTED]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED]")
    .replace(/\bticket=v1\.[0-9]+\.[A-Za-z0-9_-]+/g, "ticket=[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{12,}\b/gi, "Bearer [REDACTED]");
  for (const slug of privateRepos) {
    const s = String(slug || "").trim();
    if (s.length >= 4) {
      out = out.replaceAll(s, "[private-runtime-repo]");
    }
  }
  return out;
}

export function buildFeedbackIssueBody({
  type = "feature",
  description = "",
  steps = "",
  expected = "",
  includeEnv = true,
  envMeta = null,
  clientInfo = "",
  platform = "cnb",
  secrets = [],
  privateRepos = [],
  lang = "zh",
} = {}) {
  const en = isEnglishLang(lang);
  const spec = FEEDBACK_TYPES[normalizeFeedbackType(type)] || FEEDBACK_TYPES.feature;
  const clean = (val) => redactFeedbackText(String(val || "").trim(), { secrets, privateRepos });
  const descClean = clean(description);
  const stepsClean = clean(steps);
  const expectedClean = clean(expected);

  const sections = [];
  if (descClean) {
    if (/^#{1,3}\s+/.test(descClean)) {
      sections.push(descClean);
    } else {
      sections.push(`### ${en ? spec.bodyHeadingEn : spec.bodyHeading}\n\n${descClean}`);
    }
  }
  if (stepsClean) {
    sections.push(`### ${en ? "Steps to Reproduce / Context" : "复现步骤 / 使用场景"}\n\n${stepsClean}`);
  }
  if (expectedClean) {
    sections.push(`### ${en ? "Expected Behavior" : "期望效果"}\n\n${expectedClean}`);
  }

  if (includeEnv && envMeta && typeof envMeta === "object") {
    const rows = [];
    if (envMeta.version) rows.push(`- **Version**: \`${clean(envMeta.version)}\``);
    if (envMeta.imageSha) rows.push(`- **Image SHA**: \`${clean(envMeta.imageSha)}\``);
    if (envMeta.backend) rows.push(`- **Runtime Backend**: \`${clean(envMeta.backend)}\``);
    if (envMeta.displayBackend || envMeta.resolution) {
      const disp = [envMeta.displayBackend, envMeta.resolution].filter(Boolean).join(" · ");
      rows.push(`- **Display**: \`${clean(disp)}\``);
    }
    if (typeof envMeta.ephemeral === "boolean") {
      rows.push(`- **Mode**: \`${envMeta.ephemeral ? "ephemeral" : "persistent"}\``);
    }
    const safeClient = clean(String(clientInfo || "").slice(0, 140));
    if (safeClient) rows.push(`- **Client**: \`${safeClient}\``);
    if (rows.length > 0) {
      sections.push(`### ${en ? "Environment (Redacted)" : "运行环境（已脱敏）"}\n\n${rows.join("\n")}`);
    }
  }

  sections.push(`---\n_Submitted via CloudDive Feedback (${platform === "cnb" ? "CNB" : "GitHub"})_`);
  const full = sections.join("\n\n").trim();
  return full.length > MAX_FEEDBACK_BODY_CHARS ? `${full.slice(0, MAX_FEEDBACK_BODY_CHARS - 20)}\n\n…(truncated)` : full;
}

export function buildFeedbackPrefillUrl({ platform, repo, webBase, title = "", body = "", labels = [], lang = "zh" } = {}) {
  const en = isEnglishLang(lang);
  const truncSuffix = en
    ? "\n\n…(Truncated due to URL length; click \"Copy Markdown\" for the full text)"
    : "\n\n…（内容较长已截断，完整内容请点「复制 Markdown」粘贴）";
  const safeRepo = sanitizeRepoSlug(repo) || (platform === "github" ? DEFAULT_GITHUB_FEEDBACK_REPO : DEFAULT_CNB_FEEDBACK_REPO);
  const base =
    platform === "github"
      ? `${(webBase || "https://github.com").replace(/\/+$/, "")}/${safeRepo}/issues/new`
      : `${(webBase || "https://cnb.cool").replace(/\/+$/, "")}/${safeRepo}/-/issues/new`;

  let bodyText = String(body || "");
  const buildWithBody = (b) => {
    const params = new URLSearchParams();
    if (title) params.set("title", String(title));
    if (b) params.set("body", b);
    if (platform === "github" && Array.isArray(labels) && labels.length > 0) {
      params.set("labels", labels.join(","));
    }
    return `${base}?${params.toString()}`;
  };

  let url = buildWithBody(bodyText);
  if (url.length > MAX_PREFILL_URL_CHARS && bodyText.length > 200) {
    let low = 120;
    let high = bodyText.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      const cand = buildWithBody(`${bodyText.slice(0, mid)}${truncSuffix}`);
      if (cand.length <= MAX_PREFILL_URL_CHARS) low = mid;
      else high = mid - 1;
    }
    url = buildWithBody(`${bodyText.slice(0, low)}${truncSuffix}`);
  }
  return url;
}

function sanitizeLabels(rawLabels, type) {
  const spec = FEEDBACK_TYPES[normalizeFeedbackType(type)] || FEEDBACK_TYPES.feature;
  const input = Array.isArray(rawLabels) && rawLabels.length > 0 ? rawLabels : [...spec.defaultLabels];
  const out = [];
  const seen = new Set();
  for (const item of input) {
    const clean = String(item || "").trim();
    if (!clean || !SAFE_LABEL_RE.test(clean)) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 6) break;
  }
  return out;
}

function parseIssueErrorMessage(rawText, status, secrets) {
  let detail = "";
  try {
    const parsed = JSON.parse(rawText);
    detail = parsed?.errmsg || parsed?.message || parsed?.error?.message || parsed?.msg || "";
  } catch {
    detail = rawText;
  }
  const safe = redactFeedbackText(String(detail || "").replace(/\s+/g, " ").trim(), { secrets }).slice(0, 220);
  return safe || `HTTP ${status}`;
}

async function postIssueRequest({ platform, apiBase, repo, token, payload, fetchImpl, signal }) {
  const endpoint =
    platform === "cnb"
      ? `${apiBase}/${encodeSlugPath(repo)}/-/issues`
      : `${apiBase}/repos/${encodeSlugPath(repo)}/issues`;
  const headers =
    platform === "cnb"
      ? {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/vnd.cnb.api+json",
        }
      : {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "CloudDive-Feedback",
        };
  const resp = await fetchImpl(endpoint, {
    method: "POST",
    headers,
    redirect: "error",
    body: JSON.stringify(payload),
    signal,
  });
  const text = await resp.text().catch(() => "");
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {}
  return { ok: resp.ok, status: resp.status, text, data };
}

function extractCreatedIssueUrl({ platform, webBase, repo, data }) {
  const number = data?.number ?? data?.iid ?? data?.id ?? "";
  const candidateUrl = String(data?.html_url || data?.web_url || "").trim();
  if (/^https?:\/\//i.test(candidateUrl)) {
    return { number: String(number), url: candidateUrl };
  }
  const numStr = String(number || "").trim();
  if (!numStr) return { number: "", url: platform === "cnb" ? `${webBase}/${repo}/-/issues` : `${webBase}/${repo}/issues` };
  const fallback =
    platform === "cnb"
      ? `${webBase}/${repo}/-/issues/${encodeURIComponent(numStr)}`
      : `${webBase}/${repo}/issues/${encodeURIComponent(numStr)}`;
  return { number: numStr, url: fallback };
}

async function readCompletionText(resp, { signal } = {}) {
  const ctype = String(resp.headers?.get?.("content-type") || "").toLowerCase();
  if (ctype.includes("application/json") || !resp.body || typeof resp.body.getReader !== "function") {
    const data = await resp.json();
    return String(data?.choices?.[0]?.message?.content || "");
  }
  const reader = resp.body.getReader();
  const decoder = new TextDecoder("utf-8");
  const state = { buffer: "" };
  let out = "";
  try {
    while (true) {
      if (signal?.aborted) break;
      const { value, done } = await reader.read();
      const chunk = done ? `${decoder.decode()}\n` : decoder.decode(value, { stream: true });
      const events = parseSseDataLines(chunk, state);
      for (const ev of events) {
        if (ev.done) return out;
        const delta = ev.data?.choices?.[0]?.delta?.content ?? ev.data?.choices?.[0]?.message?.content;
        if (typeof delta === "string") out += delta;
      }
      if (done) break;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  return out;
}

export async function draftFeedbackWithAi({
  rawText,
  type = "feature",
  chatSecrets,
  fetchImpl = globalThis.fetch,
  signal = null,
  lang = "zh",
} = {}) {
  const en = isEnglishLang(lang);
  const input = String(rawText || "").trim();
  if (!input) {
    const err = new Error(en ? "Enter your request or problem first before using AI Draft." : "请先输入你的需求或问题描述，再使用 AI 整理。");
    err.statusCode = 400;
    throw err;
  }
  const cfg = chatSecrets?.getResolvedConfig?.();
  if (!cfg?.configured) {
    const err = new Error(en ? "No AI chat model configured. Fill out the form directly or configure a model first." : "当前未配置 AI 对话模型，请直接填写标题与描述提交，或先配置 AI 模型。");
    err.statusCode = 400;
    throw err;
  }
  const url = buildChatCompletionsUrl(cfg.baseUrl);
  if (!url) {
    const err = new Error(en ? "Invalid model endpoint URL." : "无效的模型接口地址。");
    err.statusCode = 400;
    throw err;
  }

  const secrets = chatSecrets?.getSecretValues?.() || [];
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 22_000);
  const onAbort = () => ac.abort();
  if (signal) {
    if (signal.aborted) ac.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }

  const systemPrompt =
    "你是开源项目 CloudDive 的产品经理与工程助手。请将用户的口语反馈整理成清晰、结构化的 GitHub/CNB Issue JSON。" +
    "只输出严格合法的 JSON 对象，不要包含 Markdown 代码围栏或额外说明，字段固定为：\n" +
    '{"type":"feature|bug|ux|question","title":"简明标题（不含[Bug]前缀，不超过50字）","body":"结构化 Markdown 正文（含背景/痛点、建议方案或复现步骤、验收标准，保持克制简洁）"}\n' +
    "规则：严格忠实于用户原意，不编造不存在的报错或环境，不包含任何密钥或隐私信息，跟随用户输入语言。";

  try {
    const headers = {
      "content-type": "application/json",
      accept: "text/event-stream, application/json",
    };
    if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
    const useStream = cfg.provider === "cnb";
    const body = {
      model: cfg.model,
      stream: useStream,
      max_tokens: 900,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: `类型提示：${normalizeFeedbackType(type)}\n\n原始描述：\n${input.slice(0, 6000)}` },
      ],
    };

    const resp = await fetchImpl(url, {
      method: "POST",
      headers,
      ...(cfg.provider === "cnb" ? { redirect: "error" } : {}),
      body: JSON.stringify(body),
      signal: ac.signal,
    });
    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      const detail = parseIssueErrorMessage(errText, resp.status, secrets);
      throw new Error(en ? `AI draft failed (HTTP ${resp.status}): ${detail}` : `AI 整理失败 (HTTP ${resp.status})：${detail}`);
    }

    const content = (await readCompletionText(resp, { signal: ac.signal })).trim();
    let parsed = null;
    const jsonMatch = content.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      try {
        parsed = JSON.parse(jsonMatch[0]);
      } catch {}
    }

    const nextType = normalizeFeedbackType(parsed?.type || type);
    const nextTitle = deriveFeedbackTitle(parsed?.title || "", input, nextType);
    const nextBody = redactFeedbackText(String(parsed?.body || content || input).trim(), { secrets });
    return {
      ok: true,
      type: nextType,
      title: nextTitle,
      body: nextBody,
      model: cfg.model,
    };
  } finally {
    clearTimeout(timer);
    if (signal) {
      try {
        signal.removeEventListener("abort", onAbort);
      } catch {}
    }
  }
}

export function createFeedbackController({
  env = process.env,
  getEnvMeta = () => ({}),
  getSecrets = () => [],
  chatSecrets = null,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
} = {}) {
  const createdTimestamps = [];

  function collectAllSecrets() {
    const list = [...(typeof getSecrets === "function" ? getSecrets() : [])];
    for (const k of [
      "CLOUDDIVE_FEEDBACK_TOKEN",
      "CLOUDDIVE_CNB_TOKEN",
      "CNB_TOKEN",
      "CLOUDDIVE_GH_TOKEN",
      "CLOUDDIVE_GITHUB_TOKEN",
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "CLOUDDIVE_API_TOKEN",
      "CLOUDDIVE_ARCHIVE_KEY",
    ]) {
      const v = String(env?.[k] ?? "").trim();
      if (v) list.push(v);
    }
    if (chatSecrets?.getSecretValues) {
      list.push(...chatSecrets.getSecretValues());
    }
    return list;
  }

  function collectPrivateRuntimeRepos(targetRepo) {
    const targetLower = String(targetRepo || "").toLowerCase();
    const out = [];
    for (const k of ["CNB_REPO_SLUG", "GITHUB_REPOSITORY", "CLOUDDIVE_REPO"]) {
      const v = sanitizeRepoSlug(env?.[k] || "");
      if (v && v.toLowerCase() !== targetLower && !out.includes(v)) {
        out.push(v);
      }
    }
    return out;
  }

  function pruneRateLimit() {
    const cutoff = now() - RATE_LIMIT_WINDOW_MS;
    while (createdTimestamps.length > 0 && createdTimestamps[0] < cutoff) {
      createdTimestamps.shift();
    }
  }

  function getPublicMeta(preferredPlatform = "") {
    const target = resolveFeedbackTarget({ env, preferredPlatform });
    const chatConfigured = Boolean(chatSecrets?.getPublicConfig?.()?.configured);
    const meta = getEnvMeta?.() || {};
    return {
      ok: true,
      backend: target.backend,
      platform: target.platform,
      platformLabel: target.platformLabel,
      repo: target.repo,
      webIssuesUrl: target.webIssuesUrl,
      configurablePlatform: target.configurablePlatform,
      canAutoCreate: target.canAutoCreate,
      aiDraftAvailable: chatConfigured,
      types: Object.values(FEEDBACK_TYPES).map(({ id, label, prefix }) => ({ id, label, prefix })),
      envSummary: {
        version: meta.version || "",
        imageSha: meta.imageSha || "",
        backend: target.backend,
        displayBackend: meta.displayBackend || "",
        resolution: meta.resolution || "",
        ephemeral: Boolean(meta.ephemeral),
      },
    };
  }

  async function draft({ text, type = "feature", signal = null, lang = "zh" } = {}) {
    return draftFeedbackWithAi({
      rawText: text,
      type,
      chatSecrets,
      fetchImpl,
      signal,
      lang,
    });
  }

  async function submit({
    type = "feature",
    title = "",
    body = "",
    description = "",
    steps = "",
    expected = "",
    includeEnv = true,
    clientInfo = "",
    platform: preferredPlatform = "",
    labels: rawLabels = [],
    signal = null,
    lang = "zh",
  } = {}) {
    const en = isEnglishLang(lang);
    const rawDesc = String(body || description || "").trim();
    const rawTitle = String(title || "").trim();
    if (!rawTitle && !rawDesc) {
      const err = new Error(en ? "Enter a feedback title or description." : "请填写反馈标题或需求描述。");
      err.statusCode = 400;
      throw err;
    }
    if (rawTitle.length > 300 || rawDesc.length > MAX_FEEDBACK_BODY_CHARS) {
      const err = new Error(
        en
          ? `Feedback is too long (max ${MAX_FEEDBACK_BODY_CHARS} characters).`
          : `反馈内容过长（正文上限 ${MAX_FEEDBACK_BODY_CHARS} 字符）。`,
      );
      err.statusCode = 400;
      throw err;
    }

    const target = resolveFeedbackTarget({ env, preferredPlatform });
    const normType = normalizeFeedbackType(type);
    const secrets = collectAllSecrets();
    const privateRepos = collectPrivateRuntimeRepos(target.repo);
    const envMeta = { ...(getEnvMeta?.() || {}), backend: target.backend };

    const safeTitle = redactFeedbackText(deriveFeedbackTitle(rawTitle, rawDesc, normType), {
      secrets,
      privateRepos,
    });
    const safeBody = buildFeedbackIssueBody({
      type: normType,
      description: rawDesc || rawTitle,
      steps,
      expected,
      includeEnv: includeEnv !== false,
      envMeta,
      clientInfo,
      platform: target.platform,
      secrets,
      privateRepos,
      lang,
    });
    const labels = sanitizeLabels(rawLabels, normType);
    const fallbackUrl = buildFeedbackPrefillUrl({
      platform: target.platform,
      repo: target.repo,
      webBase: target.webBase,
      title: safeTitle,
      body: safeBody,
      labels,
      lang,
    });

    const permissionHint =
      target.platform === "cnb"
        ? (en
            ? "To create CNB Issues automatically from the desktop, add a CLOUDDIVE_FEEDBACK_TOKEN or CLOUDDIVE_CNB_TOKEN with repo-issue:rw in your private Secret, or run `clouddive feedback` locally."
            : "如需在云桌面内一键直出 CNB Issue，请在私有 Secret 中添加具备 repo-issue:rw 权限的 CLOUDDIVE_FEEDBACK_TOKEN 或 CLOUDDIVE_CNB_TOKEN；也可直接在本机终端运行 `clouddive feedback`。")
        : (en
            ? "To create GitHub Issues automatically from the desktop, provide a CLOUDDIVE_FEEDBACK_TOKEN or GITHUB_TOKEN with public_repo/repo scope, or run `clouddive feedback` locally."
            : "如需在云桌面内一键直出 GitHub Issue，请确保环境变量中包含具备 public_repo/repo 权限的 CLOUDDIVE_FEEDBACK_TOKEN 或 GITHUB_TOKEN；也可直接在本机终端运行 `clouddive feedback`。");

    const { token } = resolveFeedbackToken(target.platform, env);
    if (!token) {
      return {
        ok: true,
        created: false,
        fallback: true,
        platform: target.platform,
        platformLabel: target.platformLabel,
        repo: target.repo,
        title: safeTitle,
        body: safeBody,
        fallbackUrl,
        reason: en
          ? `No token configured to create ${target.platformLabel} Issues automatically. Prepared a prefilled link instead.`
          : `当前容器未注入可创建 ${target.platformLabel} Issue 的凭据，已为你准备好预填链接。`,
        permissionHint,
      };
    }

    pruneRateLimit();
    if (createdTimestamps.length >= RATE_LIMIT_MAX_CREATES) {
      const err = new Error(
        en
          ? "Too many Issues created recently. Wait a moment or use the prefilled link."
          : "短时间内创建 Issue 过于频繁，请稍后再试或通过预填链接手动提交。",
      );
      err.statusCode = 429;
      throw err;
    }

    const basePayload = { title: safeTitle, body: safeBody };
    const payloadWithLabels = labels.length > 0 ? { ...basePayload, labels } : basePayload;

    let attempt = await postIssueRequest({
      platform: target.platform,
      apiBase: target.apiBase,
      repo: target.repo,
      token,
      payload: payloadWithLabels,
      fetchImpl,
      signal,
    });
    let labelsApplied = labels.length > 0 && attempt.ok;

    // Non-collaborators cannot attach labels on CNB (403) or GitHub (403/422) -> retry once without labels.
    if (!attempt.ok && labels.length > 0 && (attempt.status === 400 || attempt.status === 403 || attempt.status === 422)) {
      attempt = await postIssueRequest({
        platform: target.platform,
        apiBase: target.apiBase,
        repo: target.repo,
        token,
        payload: basePayload,
        fetchImpl,
        signal,
      });
      labelsApplied = false;
    }

    if (attempt.ok) {
      createdTimestamps.push(now());
      const { number, url } = extractCreatedIssueUrl({
        platform: target.platform,
        webBase: target.webBase,
        repo: target.repo,
        data: attempt.data,
      });
      return {
        ok: true,
        created: true,
        fallback: false,
        platform: target.platform,
        platformLabel: target.platformLabel,
        repo: target.repo,
        number,
        url,
        title: safeTitle,
        body: safeBody,
        labelsApplied,
      };
    }

    const reasonText = parseIssueErrorMessage(attempt.text, attempt.status, secrets);
    return {
      ok: true,
      created: false,
      fallback: true,
      platform: target.platform,
      platformLabel: target.platformLabel,
      repo: target.repo,
      title: safeTitle,
      body: safeBody,
      fallbackUrl,
      reason: en
        ? `${target.platformLabel} API returned ${attempt.status} (${reasonText}). Fell back to a prefilled page.`
        : `${target.platformLabel} API 返回 ${attempt.status}（${reasonText}），已回退为预填页面。`,
      permissionHint,
    };
  }

  return {
    getPublicMeta,
    draft,
    submit,
  };
}
