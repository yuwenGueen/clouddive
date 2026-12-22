#!/usr/bin/env node
// Server-side AI Chat configuration, multi-provider auto-discovery, masked public view,
// and CNB private-repo secret persistence (memory / independent / shared) for CloudDive.
// NEVER exposed under CLIENT_VIEWER_MODULES. Never writes keys to /workspace, Release, or stdout.

import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { LLM_SECRET_CATEGORIES } from "./env-policy.mjs";
import { parseEphemeralFlag } from "./desktop-env.mjs";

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

export class ChatSecretError extends Error {
  constructor(message, statusCode = 400, code = "CHAT_CONFIG_ERROR") {
    super(message);
    this.name = "ChatSecretError";
    this.statusCode = statusCode;
    this.code = code;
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
    throw new ChatSecretError(`Invalid baseUrl '${s}'. Expected an http:// or https:// URL.`, 400, "INVALID_BASE_URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ChatSecretError("baseUrl must use http:// or https://.", 400, "INVALID_BASE_URL");
  }
  if (!parsed.hostname) {
    throw new ChatSecretError("baseUrl must include a hostname.", 400, "INVALID_BASE_URL");
  }
  return s.replace(/\/+$/, "");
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
} = {}) {
  let memoryOverride = null;

  const getEnv = (key) => String(env?.[key] ?? "").trim();

  function detectProviderEnvKey(providerId) {
    const spec = CHAT_PROVIDERS[providerId];
    if (!spec) return { apiKey: "", envName: "" };
    for (const keyName of spec.envKeys) {
      if (keyName === "CLOUDDIVE_CHAT_API_KEY") continue;
      const val = getEnv(keyName);
      if (val) return { apiKey: val, envName: keyName };
    }
    return { apiKey: "", envName: "" };
  }

  function resolveFromEnvOnly() {
    const rawChatProvider = getEnv("CLOUDDIVE_CHAT_PROVIDER").toLowerCase();
    const chatProviderRaw = rawChatProvider === "auto" ? "" : rawChatProvider;
    const chatApiKey = getEnv("CLOUDDIVE_CHAT_API_KEY");
    const chatBaseUrl = getEnv("CLOUDDIVE_CHAT_BASE_URL");
    const chatModel = getEnv("CLOUDDIVE_CHAT_MODEL");
    const chatVisionModel = getEnv("CLOUDDIVE_CHAT_VISION_MODEL");

    const hasChatEnv = Boolean(chatProviderRaw || chatApiKey || chatBaseUrl || chatModel || chatVisionModel);
    if (hasChatEnv) {
      let providerId = CHAT_PROVIDERS[chatProviderRaw] ? chatProviderRaw : "";
      if (!providerId) {
        if (chatBaseUrl) {
          const normBase = chatBaseUrl.replace(/\/+$/, "").toLowerCase();
          const matchedByUrl = CHAT_PROVIDER_ORDER.find(
            (id) => id !== "custom" && CHAT_PROVIDERS[id].defaultBaseUrl && CHAT_PROVIDERS[id].defaultBaseUrl.toLowerCase() === normBase,
          );
          providerId = matchedByUrl || "custom";
        } else {
          // Try to align with any generic env key if provider omitted, else custom/openai
          const matchedGeneric = CHAT_PROVIDER_ORDER.find((id) => id !== "custom" && detectProviderEnvKey(id).apiKey);
          providerId = matchedGeneric || "openai";
        }
      }
      const spec = CHAT_PROVIDERS[providerId];
      const genericKey = detectProviderEnvKey(providerId);
      const apiKey = chatApiKey || genericKey.apiKey;
      const baseUrl = (chatBaseUrl || spec.defaultBaseUrl).replace(/\/+$/, "");
      const model = chatModel || spec.defaultModel;
      const visionModel = chatVisionModel || spec.defaultVisionModel || "";
      const keySource = chatApiKey ? "chat_env" : genericKey.apiKey ? "provider_env" : "none";
      const sourceDetail = chatApiKey
        ? "CLOUDDIVE_CHAT_API_KEY"
        : genericKey.envName || (chatProviderRaw ? "CLOUDDIVE_CHAT_PROVIDER" : "CLOUDDIVE_CHAT_BASE_URL");
      const keyConfigured = providerId === "custom" ? Boolean(baseUrl) : Boolean(apiKey);
      const configured = Boolean(baseUrl && model && (providerId === "custom" || apiKey));
      return {
        provider: providerId,
        providerSpec: spec,
        baseUrl,
        model,
        visionModel,
        apiKey,
        keyConfigured,
        configured,
        needsModel: Boolean(baseUrl && (providerId === "custom" || apiKey) && !model),
        source: "chat_env",
        keySource,
        sourceDetail,
        hasMemoryOverride: false,
      };
    }

    // Priority 3: Auto-discover from external generic LLM keys
    let firstKeyOnly = null;
    for (const providerId of CHAT_PROVIDER_ORDER) {
      if (providerId === "custom") continue;
      const spec = CHAT_PROVIDERS[providerId];
      const found = detectProviderEnvKey(providerId);
      if (!found.apiKey) continue;
      const candidate = {
        provider: providerId,
        providerSpec: spec,
        baseUrl: spec.defaultBaseUrl,
        model: spec.defaultModel,
        visionModel: spec.defaultVisionModel || "",
        apiKey: found.apiKey,
        keyConfigured: true,
        configured: Boolean(spec.defaultBaseUrl && spec.defaultModel),
        needsModel: Boolean(spec.defaultBaseUrl && !spec.defaultModel),
        source: "provider_env",
        keySource: "provider_env",
        sourceDetail: found.envName,
        hasMemoryOverride: false,
      };
      if (candidate.configured) return candidate;
      if (!firstKeyOnly) firstKeyOnly = candidate;
    }

    if (firstKeyOnly) return firstKeyOnly;

    const fallbackSpec = CHAT_PROVIDERS.qwen;
    return {
      provider: fallbackSpec.id,
      providerSpec: fallbackSpec,
      baseUrl: fallbackSpec.defaultBaseUrl,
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
    const envResolved = resolveFromEnvOnly();
    if (!memoryOverride) return envResolved;

    const providerId = CHAT_PROVIDERS[memoryOverride.provider] ? memoryOverride.provider : envResolved.provider;
    const spec = CHAT_PROVIDERS[providerId];
    const baseUrl = (memoryOverride.baseUrl !== undefined ? memoryOverride.baseUrl : spec.defaultBaseUrl).replace(/\/+$/, "");
    const model = memoryOverride.model !== undefined ? memoryOverride.model : spec.defaultModel;
    const visionModel =
      memoryOverride.visionModel !== undefined ? memoryOverride.visionModel : spec.defaultVisionModel || "";

    let apiKey = "";
    let keySource = "none";
    let sourceDetail = "memory";

    if (memoryOverride.clearApiKey) {
      apiKey = "";
      keySource = "none";
      sourceDetail = "memory";
    } else if (memoryOverride.apiKey) {
      apiKey = memoryOverride.apiKey;
      keySource = "memory";
      sourceDetail = "memory";
    } else if (envResolved.provider === providerId && envResolved.apiKey) {
      apiKey = envResolved.apiKey;
      keySource = envResolved.keySource;
      sourceDetail = envResolved.sourceDetail;
    } else {
      const generic = detectProviderEnvKey(providerId);
      if (generic.apiKey) {
        apiKey = generic.apiKey;
        keySource = "provider_env";
        sourceDetail = generic.envName;
      }
    }

    const keyConfigured = providerId === "custom" ? Boolean(baseUrl) : Boolean(apiKey);
    const configured = Boolean(baseUrl && model && (providerId === "custom" || apiKey));

    return {
      provider: providerId,
      providerSpec: spec,
      baseUrl,
      model,
      visionModel,
      apiKey,
      keyConfigured,
      configured,
      needsModel: Boolean(baseUrl && (providerId === "custom" || apiKey) && !model),
      source: "memory",
      keySource,
      sourceDetail,
      hasMemoryOverride: true,
    };
  }

  function getPersistenceCapabilities() {
    const backend = detectRuntimeBackend(env);
    const ephemeral = parseEphemeralFlag(env?.CLOUDDIVE_EPHEMERAL);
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

    if (backend === "github") {
      return {
        backend: "github",
        ephemeral,
        canPersistCnb: false,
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

  function getPublicConfig() {
    const resolved = getResolvedConfig();
    const providers = CHAT_PROVIDER_ORDER.map((id) => {
      const spec = CHAT_PROVIDERS[id];
      const envHit = detectProviderEnvKey(id);
      const activeForProvider = resolved.provider === id;
      const keyAvailable =
        (activeForProvider && Boolean(resolved.apiKey)) ||
        Boolean(envHit.apiKey) ||
        (getEnv("CLOUDDIVE_CHAT_PROVIDER").toLowerCase() === id && Boolean(getEnv("CLOUDDIVE_CHAT_API_KEY")));
      return {
        id: spec.id,
        label: spec.label,
        shortLabel: spec.shortLabel,
        regionHint: spec.regionHint,
        defaultBaseUrl: spec.defaultBaseUrl,
        defaultModel: spec.defaultModel,
        defaultVisionModel: spec.defaultVisionModel,
        supportsVision: spec.supportsVision,
        apiKeyRequired: spec.apiKeyRequired,
        modelHint: spec.modelHint || "",
        suggestedModels: spec.suggestedModels,
        detectedInEnv: Boolean(envHit.apiKey),
        keyConfigured: id === "custom" ? Boolean(activeForProvider ? resolved.baseUrl : getEnv("CLOUDDIVE_CHAT_BASE_URL")) : keyAvailable,
      };
    });

    return {
      configured: resolved.configured,
      keyConfigured: resolved.keyConfigured,
      needsModel: resolved.needsModel,
      provider: resolved.provider,
      providerLabel: resolved.providerSpec.label,
      baseUrl: resolved.baseUrl,
      model: resolved.model,
      visionModel: resolved.visionModel,
      apiKeyMask: maskApiKey(resolved.apiKey),
      source: resolved.source,
      keySource: resolved.keySource,
      sourceDetail: resolved.sourceDetail,
      hasMemoryOverride: resolved.hasMemoryOverride,
      providers,
      persistenceCapabilities: getPersistenceCapabilities(),
    };
  }

  function getSecretValues() {
    const vals = new Set();
    const current = getResolvedConfig();
    if (current.apiKey) vals.add(current.apiKey);
    if (memoryOverride?.apiKey) vals.add(memoryOverride.apiKey);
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

  async function updateConfig(body = {}) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new ChatSecretError("Request body must be a JSON object.", 400, "INVALID_BODY");
    }

    const current = getResolvedConfig();
    const rawProvider = body.provider !== undefined ? String(body.provider).trim().toLowerCase() : current.provider;
    if (!CHAT_PROVIDERS[rawProvider]) {
      throw new ChatSecretError(
        `Unsupported provider '${rawProvider}'. Supported: ${CHAT_PROVIDER_ORDER.join(", ")}.`,
        400,
        "INVALID_PROVIDER",
      );
    }
    const spec = CHAT_PROVIDERS[rawProvider];
    const sameProviderAsCurrent = rawProvider === current.provider;

    const baseUrl =
      body.baseUrl !== undefined
        ? String(body.baseUrl).trim() !== ""
          ? validateHttpBaseUrl(body.baseUrl)
          : spec.defaultBaseUrl
        : sameProviderAsCurrent && current.baseUrl
          ? current.baseUrl
          : spec.defaultBaseUrl;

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

    const clearApiKey = body.clearApiKey === true;
    const rawApiKey =
      body.apiKey !== undefined ? validateSingleLine(body.apiKey, "apiKey", { allowEmpty: true, maxLen: 512 }) : "";

    // Determine effective key (without leaking keys across unrelated providers)
    let effectiveKey = "";
    let storedMemKey = "";
    if (clearApiKey) {
      effectiveKey = "";
      storedMemKey = "";
    } else if (rawApiKey) {
      effectiveKey = rawApiKey;
      storedMemKey = rawApiKey;
    } else if (memoryOverride && memoryOverride.provider === rawProvider && memoryOverride.apiKey) {
      effectiveKey = memoryOverride.apiKey;
      storedMemKey = memoryOverride.apiKey;
    } else {
      const envOnly = resolveFromEnvOnly();
      if (envOnly.provider === rawProvider && envOnly.apiKey) {
        effectiveKey = envOnly.apiKey;
      } else {
        effectiveKey = detectProviderEnvKey(rawProvider).apiKey;
      }
    }

    const persistMode = String(body.persistMode || "memory").trim().toLowerCase();
    if (!["memory", "independent", "shared"].includes(persistMode)) {
      throw new ChatSecretError("persistMode must be one of: memory, independent, shared.", 400, "INVALID_PERSIST_MODE");
    }

    let persistence = { mode: "memory", persisted: false };
    if (persistMode === "independent" || persistMode === "shared") {
      persistence = await persistToCnb({
        persistMode,
        nextConfig: {
          provider: rawProvider,
          baseUrl,
          model,
          visionModel,
          apiKey: effectiveKey,
          clearApiKey,
        },
        secretsRepoInput: body.secretsRepo,
        secretsFileInput: body.secretsFile,
      });
    }

    memoryOverride = {
      provider: rawProvider,
      baseUrl,
      model,
      visionModel,
      apiKey: storedMemKey,
      clearApiKey,
    };

    return {
      ok: true,
      config: getPublicConfig(),
      persistence,
    };
  }

  function clearMemoryOverride() {
    memoryOverride = null;
    return {
      ok: true,
      config: getPublicConfig(),
    };
  }

  return {
    getResolvedConfig,
    getPublicConfig,
    getPersistenceCapabilities,
    getSecretValues,
    updateConfig,
    clearMemoryOverride,
  };
}
