#!/usr/bin/env node
// Zero-dependency OpenAI-compatible streaming multi-step ReAct Chat Agent for CloudDive.
// NEVER exposed under CLIENT_VIEWER_MODULES. Keeps history strictly in memory (never writes /workspace or Release).

import { createHash, randomUUID } from "node:crypto";
import {
  COPILOT_FUNCTION_DECLARATIONS,
  FEEDBACK_FUNCTION_DECLARATION,
  browserGuidance,
  buildLocalTaskContext,
  normalizeCopilotToolCall,
  safeJsonParse,
  toNestedFunctionTools,
} from "./live-providers.mjs";
import { receipt } from "./live-tasks.mjs";
import { CNB_AI_UNAVAILABLE, classifyChatModelCapability, redactChatSecrets } from "./chat-secrets.mjs";

export const MAX_CHAT_ITERATIONS = 40;
export const MAX_CHAT_HISTORY_MESSAGES = 40;
export const MAX_CHAT_ATTACHMENTS = 4;
export const DEFAULT_RETURN_RESUME_MESSAGE = "✓ 已交还控制权，继续任务";
export const DEFAULT_RETURN_RESUME_PROMPT =
  "用户已完成桌面手动操作并点击了 Return to Agent 交还控制权。请先通过 browser(action='snapshot') 或 read 检查当前最新页面状态（切勿沿用交接前的旧页面假设），确认结果后直接继续完成刚才未完成的任务。";
const MAX_USER_MESSAGE_CHARS = 32_000;
const MAX_TOOL_CONTENT_CHARS = 12_000;
const MAX_ATTACHMENT_VISION_DATA_URL_CHARS = 2 * 1024 * 1024;
const SAFE_VISION_DATA_URL_RE = /^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/;
const RASTER_MIME_RE = /^image\/(png|jpe?g|webp|gif)$/i;

function formatAttachmentSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function normalizeChatAttachments(rawAttachments) {
  if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawAttachments) {
    if (out.length >= MAX_CHAT_ATTACHMENTS) break;
    if (!item || typeof item !== "object") continue;
    const relRaw = String(item.relPath ?? "").trim().replace(/^\/+/, "");
    if (!relRaw || relRaw.length > 512 || /[\x00-\x1f\x7f\\]/.test(relRaw)) continue;
    const segments = relRaw.split("/");
    if (segments.some((seg) => !seg || seg === "." || seg === "..")) continue;
    const relPath = segments.join("/");
    if (seen.has(relPath)) continue;
    seen.add(relPath);

    const rawName = String(item.name ?? "")
      .replace(/[\x00-\x1f\x7f/\\]+/g, "_")
      .trim()
      .slice(0, 180);
    const name = rawName || segments[segments.length - 1];
    const sizeNum = Number(item.size);
    const size = Number.isFinite(sizeNum) && sizeNum > 0 ? Math.round(sizeNum) : 0;
    const mime = String(item.mime ?? "")
      .replace(/[\x00-\x1f\x7f]+/g, "")
      .trim()
      .toLowerCase()
      .slice(0, 120);

    const rawVision = typeof item.visionDataUrl === "string" ? item.visionDataUrl.trim() : "";
    const visionDataUrl =
      rawVision &&
      rawVision.length <= MAX_ATTACHMENT_VISION_DATA_URL_CHARS &&
      SAFE_VISION_DATA_URL_RE.test(rawVision)
        ? rawVision
        : "";
    const isImage = Boolean(visionDataUrl) || item.kind === "image" || RASTER_MIME_RE.test(mime);

    out.push({
      name,
      path: `/workspace/${relPath}`,
      relPath,
      size,
      mime,
      kind: isImage ? "image" : "file",
      visionDataUrl,
    });
  }
  return out;
}

function stripAttachmentVision(att) {
  return {
    name: att.name,
    path: att.path,
    relPath: att.relPath,
    size: att.size,
    mime: att.mime,
    kind: att.kind,
  };
}

const LOOP_WARNING = "相同调用已连续失败 2 次，请勿原样重试。根据报错改策略或参数。网页操作请检查 popups、tabsSummary 和遮挡浮层，用 snapshot(scope='viewport') 或 snapshot(scope='subtree', root=已知目标) 核实元素，联想框用 type(clear=true, submit=true) 替代 fill。";

function iterationLimit(value) {
  const n = Number(value);
  if (!String(value ?? "").trim() || !Number.isFinite(n)) return MAX_CHAT_ITERATIONS;
  return Math.max(1, Math.min(100, Math.trunc(n)));
}

// Cursor captions do not change the action. Keep nested data (e.g. request headers)
// and array order significant, but never retain input values in the retry counter.
function failureSignature(name, args) {
  function browserStep(step) {
    if (!step || typeof step !== "object") return step;
    const { label, intent, ...params } = step;
    if (Array.isArray(params.steps)) params.steps = params.steps.map(browserStep);
    return params;
  }
  const normalized = name === "browser" || name === "desktop" ? browserStep(args) : args;
  const canonical = JSON.stringify([name, normalized], (_, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
  return createHash("sha256").update(canonical).digest("hex");
}

function redactFailure(error, args, secrets) {
  let message = redactChatSecrets(error, secrets);
  // A browser or driver error can quote the failed input verbatim.
  const steps = Array.isArray(args.steps) ? args.steps : [args];
  for (const step of steps) {
    if (!["type", "fill", "dialog"].includes(step?.action)) continue;
    const input = step.prompt_text ?? step.value ?? step.content ?? step.text;
    if (typeof input === "string" && input) message = message.replaceAll(input, "[REDACTED]");
  }
  return message;
}

export function buildChatCompletionsUrl(baseUrl) {
  const clean = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!clean) return "";
  if (/\/chat\/completions$/i.test(clean)) return clean;
  return `${clean}/chat/completions`;
}

export function buildChatSystemPrompt(desktopSize = null, now = new Date()) {
  const w = Number(desktopSize?.width) > 0 ? Math.round(Number(desktopSize.width)) : 1920;
  const h = Number(desktopSize?.height) > 0 ? Math.round(Number(desktopSize.height)) : 1080;
  return (
    `你是 CloudDive 云端桌面内置 AI 助手，正在直接协助用户查看并操控一台 ${w}×${h} 的持久化 Linux 云电脑。` +
    buildLocalTaskContext(now) +
    "请使用清晰、简洁、准确的语言回复（默认跟随用户语言）。核心工作准则：\n" +
    "1. 工具路由：查资料、文档、安装命令、CLI 用法、报错排查或事实问答时，优先调用 `web_search` 一步拿真实标题、链接和摘要；" +
    "需要操作网页、登录、填表、看页面内容时使用 `browser`（每次 open/click/fill/type 等都会自动带回精简正文 `excerpt` 与可交互元素 `elements` 及 `ref`，可直接据此连续操作，必要时用 `browser(action='snapshot')` 获取完整 ref）；" +
    "命令行、文件读写、安装软件、代码运行使用 `exec`（会返回真实 `exitCode`、`stdout`、`stderr`）；" +
    "非浏览器的 Linux 原生桌面窗口 GUI 操作使用 `desktop`；高亮提示用户关注位置可使用 `overlay`；" +
    "遇到登录/扫码/验证码需要人类亲自操作时，先用 `control(action='user')` 移交控制权并简短提醒用户完成后点击 Return to Agent（点击后系统会实时自动唤醒你继续，无需用户再打字回复）。\n" +
    "2. 绝不编造与如实自纠：绝不凭空编造命令输出、网页内容或搜索结果；每次操作必须依据工具真实返回值（ok/exitCode/stderr/stdout/url/excerpt/results）作答。" +
    "如果工具返回失败，先看清真实报错并尝试修正重试，不要盲目重复同样的失败调用。\n" +
    "3. 尊重人工接管：若任何工具返回 `handoff: true`（409/125），表示用户正在手动操作桌面，必须立即停止后续操作并礼貌等待用户交还控制权。\n" +
    "4. 禁止泄露凭证：绝不尝试读取或回显系统密钥、环境变量 Token 或认证凭据。\n" +
    "5. 持久化 CLI 路径：手动下载或安装的 CLI 二进制文件优先放到 `/workspace/.clouddive/local/bin/`（已在 `PATH` 中且会随加密存档持久化），避免装到容器重启会被清空的 `/usr/local/bin/`。\n" +
    "6. 阻塞式 OAuth / 扫码登录：执行会阻塞等待回调的登录命令（如 `lark-cli config init --new`、`gh auth login` 等）时，必须后台保活并重定向日志（例如 `nohup <cmd> > /tmp/auth.log 2>&1 </dev/null & sleep 2 && cat /tmp/auth.log`），拿到授权链接后用 `browser(action='open')` 打开并调用 `control(action='user')` 交给人扫码，严禁用 `timeout` 杀掉轮询进程。\n" +
    "7. 高效读取项目文档：读取开源项目 README / Releases / 文档数据时，优先使用 `exec` 配合 `curl` 调用 GitHub API / `raw.githubusercontent.com`，或直接用 `browser(action='read')`，不要在复杂网页文件树里连续盲点 `ref` 消耗迭代步数。\n" +
    "8. 浏览器操作：" + browserGuidance() +
    "也可用 role+name 跨 iframe 定位。" +
    "若回执出现 `dialog: { pending: true }`（JS 原生 `alert/confirm/prompt`），用 `browser(action='dialog', accept=true|false, prompt_text=...)` 可控处理；" +
    "需要复用当前站点登录态调接口读取数据时，可用 `browser(action='fetch', url='/api/...')` 直接在页面上下文发起原生同源请求。\n" +
    "9. 截图工具只返回文件路径，你看不到图像像素。严禁根据 desktop(action='screenshot') 或 browser(action='screenshot') 猜测画面。只有本轮消息实际附带的图片才可用于视觉判断。\n" +
    "10. 用户要求打开或查看网站时，必须以本轮实时 browser(action='open') 或 browser(action='url'|'tabs'|'snapshot'|'read') 的结果为准，严禁仅凭上一轮对话历史宣称已经打开。未经确认坐标，禁止用 desktop click 猜地址栏位置。\n" +
    "11. 产品反馈与建 Issue：仅当用户明确要求提交 CloudDive 反馈、报 Bug 或创建 Issue 时，才调用 `feedback(action='create', type='feature|bug|ux|question', title=..., body=...)`；调用前自动根据需求整理清晰标题与结构化 Markdown 正文，系统会按当前后端自动路由到 CNB 或 GitHub 仓库创建 Issue（或返回预填链接）。展示返回的链接时务必写成简短 Markdown 超链接（如 `[打开 CNB Issue #12](url)` 或 `[打开预填 Issue](url)`），严禁贴出超长裸链接，严禁自行编造其他仓库地址，严禁包含任何密钥、Token 或私有运行仓名。"
  );
}

const SCREENSHOT_WARNING = "截图仅保存到本地路径，工具回执不包含图像像素，你绝对看不到截图画面内容。严禁声称看到了网页、文字、标识或窗口。请用 browser(action='url'|'tabs'|'snapshot'|'read') 或 desktop(action='windows') 核实真实状态。";
const TOOLS_UNSUPPORTED = "该模型不支持工具调用，无法操控云桌面，请切换推荐模型。";

export function isToolsUnsupportedError(status, detail) {
  if (status !== 400 && status !== 422) return false;
  return /\btools?\b|tool_choice|function[ _-]?call(?:ing|s)?|\bfunctions\b|工具调用|函数调用/i.test(detail) &&
    /unsupported|not[ _-]?(?:supported|support|allowed|available|permitted|implemented)|doesn['’]t support|unknown (?:parameter|field|argument)|unrecognized|extra inputs are not permitted|不支持|不允许/i.test(detail);
}

// Probe the configured endpoint only. Never relay upstream bodies or errors to the viewer.
export async function probeChatModel(cfg, fetchImpl = globalThis.fetch) {
  const { model, provider, baseUrl, apiKey } = cfg;
  const { tier, vision } = classifyChatModelCapability(model, provider);
  const result = { ok: false, reachable: false, toolsSupported: null, model, tier, vision };
  if (provider === "cnb" && !cfg.keyConfigured) return { ...result, message: CNB_AI_UNAVAILABLE };
  if (!cfg.keyConfigured || !baseUrl || !model) return { ...result, message: "请先保存模型和接口配置。" };
  if (tier === "excluded") return { ...result, message: "该专用模型无法用于桌面对话，请切换推荐模型。" };
  const request = async (stream) => {
    const signal = AbortSignal.timeout(stream ? 15_000 : 8000);
    const resp = await fetchImpl(buildChatCompletionsUrl(baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json", ...(apiKey ? { authorization: "Bearer " + apiKey } : {}) },
      redirect: "error",
      signal,
      body: JSON.stringify({
        // Leave room for reasoning tokens before the first tool call.
        model, stream, max_tokens: stream ? 512 : 16, tool_choice: "auto",
        messages: [{ role: "user", content: "Call ping once." }],
        tools: [{ type: "function", function: { name: "ping", parameters: { type: "object", properties: {} } } }],
      }),
    });
    result.reachable = true;
    if (!resp.ok) {
      const detail = await resp.text();
      if (!stream && resp.status === 400 &&
          /non[- ]?stream(?:ing)?.*?(?:not supported|unsupported)|only supports? stream(?:ing)?/i.test(detail)) {
        return request(true);
      }
      if (isToolsUnsupportedError(resp.status, detail)) {
        return { ...result, toolsSupported: false, message: TOOLS_UNSUPPORTED };
      }
      return { ...result, message: "接口返回 HTTP " + resp.status + "，请检查模型名称、密钥和接口配置。" };
    }
    const { toolCalls } = await readChatCompletion(resp, { signal, secrets: [apiKey], stream });
    if (toolCalls.some((call) => call.function.name === "ping")) {
      return { ...result, ok: true, toolsSupported: true, message: "已验证工具调用。视觉能力未实测。" };
    }
    return { ...result, message: "接口可达，但未返回预期工具调用，能力未验证。" };
  };
  try {
    return await request(provider === "cnb");
  } catch (err) {
    if (err?.message === TOOLS_UNSUPPORTED) return { ...result, toolsSupported: false, message: TOOLS_UNSUPPORTED };
    return { ...result, message: result.reachable ? "模型响应无效或超时。" : "无法连接模型接口，请检查地址或稍后重试。" };
  }
}

export function isVisionUnsupportedError(status, rawErrorText) {
  if (status !== 400 && status !== 415 && status !== 422) return false;
  const text = String(rawErrorText || "").toLowerCase();
  return (
    /image_url|multimodal|vision|does not support image|doesn't support image|not support image|unsupported.*image|invalid.*image|content must be a string|expected.*string.*content|input_image|cannot read image/i.test(
      text,
    ) || /不支持图片|不支持视觉|不支持多模态/.test(text)
  );
}

function truncateText(text, maxLen) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  return s.length > maxLen ? `${s.slice(0, Math.max(1, maxLen - 1))}…` : s;
}

export function summarizeToolArgs(name, args = {}, secrets = []) {
  const clean = (val, maxLen = 120) => truncateText(redactChatSecrets(val, secrets), maxLen);
  if (name === "web_search") {
    return clean(args.query || "", 100);
  }
  if (name === "browser") {
    const act = String(args.action || "");
    if (act === "open" || act === "new_tab") {
      try {
        const u = new URL(String(args.url || ""));
        return clean(`${u.origin}${u.pathname}`, 110);
      } catch {
        return clean(args.url || "", 110);
      }
    }
    if (act === "fetch") {
      const m = String(args.method || "GET").toUpperCase();
      const rawUrl = String(args.url || "");
      let safeUrl = rawUrl.split(/[?#]/)[0];
      try {
        if (!rawUrl.startsWith("/")) {
          const u = new URL(rawUrl);
          safeUrl = `${u.origin}${u.pathname}`;
        }
      } catch {}
      return clean(`${m} ${safeUrl}`, 110);
    }
    if (act === "dialog") {
      return args.accept === false ? "dismiss" : "accept";
    }
    if (act === "snapshot" && args.scope) {
      return clean(args.scope === "subtree" ? `subtree ${args.root ?? args.target ?? ""}` : args.scope, 80);
    }
    if (act === "upload") {
      const files = args.files ?? args.paths;
      const target = args.target ?? (args.ref != null ? `ref #${args.ref}` : args.selector);
      return clean(`上传 ${Array.isArray(files) ? files.length : 0} 个文件 ${target || ""}`, 100);
    }
    if (act === "press") {
      const key = args.key || args.keys || "press";
      if (args.target) return clean(`${key} (${args.target})`, 80);
      return clean(args.ref == null ? key : `${key} (ref #${args.ref})`, 80);
    }
    if (act === "wait") {
      const st = args.state === "hidden" ? "hidden " : "";
      if (args.condition) return clean(`condition ${String(args.condition).replace(/(["'`]).*?\1/g, "…")}`, 80);
      if (args.url) return clean(`url ${args.url}`, 80);
      if (args.target) return clean(st + args.target, 80);
      if (args.ref !== undefined) return `${st}ref #${args.ref}`;
      if (args.role) return clean(`${st}role=${args.role}${args.name ? ` "${args.name}"` : ""}`, 80);
      if (args.selector) return clean(`${st}${args.selector}`, 80);
      if (args.text) return clean(`${st}"${args.text}"`, 80);
      if (args.seconds !== undefined) return `${args.seconds}s`;
      return "wait";
    }
    if (act === "batch") {
      const steps = Array.isArray(args.steps) ? args.steps : [];
      const preview = steps
        .slice(0, 4)
        .map((s) => String(s?.action || "?"))
        .join(" → ");
      const suffix = steps.length > 4 ? " → …" : "";
      return `${steps.length} 步连跑${preview ? ` (${preview}${suffix})` : ""}`;
    }
    if (act === "fill" || act === "type") {
      // Never echo typed/filled text in UI logs in case it is sensitive.
      if (args.target) return `${clean(args.target, 60)} (input redacted)`;
      if (args.ref !== undefined) return `ref #${args.ref} (input redacted)`;
      if (args.selector) return `${clean(args.selector, 60)} (input redacted)`;
      if (args.role) return `${clean(`role=${args.role}`, 60)} (input redacted)`;
      return "(input redacted)";
    }
    if (args.target) return clean(args.target, 80);
    if (args.ref !== undefined) return `ref #${args.ref}`;
    if (args.selector) return clean(args.selector, 80);
    if (args.role) return clean(`role=${args.role}${args.name ? ` "${args.name}"` : ""}`, 80);
    if (args.text) return `"${clean(args.text, 60)}"`;
    if (args.index !== undefined) return `tab #${args.index}`;
    if (args.key) return clean(args.key, 40);
    return act;
  }
  if (name === "exec") {
    const firstLine = String(args.command || "").split(/\r?\n/)[0] || "";
    const masked = firstLine.replace(
      /\b([A-Za-z_][A-Za-z0-9_]*=)(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|[^\s;|&]+)/g,
      "$1[REDACTED]",
    );
    return clean(masked, 120);
  }
  if (name === "desktop") {
    const act = String(args.action || "");
    if (act === "type") return "(text redacted)";
    if (args.x !== undefined && args.y !== undefined) return `(${args.x}, ${args.y})`;
    if (args.keys) return clean(args.keys, 50);
    if (args.window) return clean(args.window, 60);
    if (args.command) return clean(args.command, 80);
    return act;
  }
  if (name === "overlay") {
    return clean(args.text || args.label || args.type || "", 90);
  }
  if (name === "control") {
    return clean(args.action || "status", 40);
  }
  if (name === "feedback") {
    if (args.action === "create") {
      return clean(args.title || args.body || args.type || "create", 90);
    }
    return clean(args.action || "info", 40);
  }
  return "";
}

export function summarizeToolResult(name, action, out = {}, secrets = []) {
  const summary = summarizeOutcome(name, action, out, secrets);
  if (name !== "browser" || out.handoff) return summary;
  const events = new Set();
  const steps = action === "batch" && Array.isArray(out.results) ? out.results : [];
  for (const item of [out, ...steps]) {
    for (const popup of Array.isArray(item?.popups) ? item.popups : []) {
      const index = popup?.index ?? popup?.tabIndex ?? (Number.isInteger(popup) ? popup : null);
      events.add(index == null ? "新开标签页" : `新开 tab #${index}`);
    }
    if (item?.download) {
      const d = item.download;
      const file = typeof d === "string" ? d : d.filename || d.fileName || d.suggestedFilename || d.path;
      events.add(`已下载 ${String(file || "文件").split("/").pop()}`);
    }
  }
  if (!events.size) return summary;
  const detail = truncateText(redactChatSecrets([...events].join(" · "), secrets), 140);
  return summary === `${action} 完成` ? detail : `${summary} · ${detail}`;
}

function summarizeOutcome(name, action, out, secrets) {
  const clean = (val, maxLen = 220) => truncateText(redactChatSecrets(val, secrets), maxLen);
  if (out.handoff) {
    return "人工接管中（409/125），等待 Return to Agent";
  }
  if (!out.ok) {
    const parts = [];
    if (Number.isInteger(out.exitCode)) parts.push(`exit ${out.exitCode}`);
    const errText = out.error || out.stderr || out.stdout || "执行失败";
    parts.push(clean(errText, 200));
    return parts.join(" · ");
  }
  if (name === "web_search") {
    const results = Array.isArray(out.results) ? out.results : [];
    const topTitles = results
      .slice(0, 2)
      .map((r) => clean(r?.title || r?.url || "", 50))
      .filter(Boolean)
      .join(" / ");
    return `返回 ${results.length} 条结果${topTitles ? `：${topTitles}` : ""}`;
  }
  if (name === "browser") {
    if (action === "batch") {
      const doneCount = Number.isInteger(out.completedSteps) ? out.completedSteps : (Array.isArray(out.results) ? out.results.length : 0);
      const totalCount = Number.isInteger(out.totalSteps) ? out.totalSteps : doneCount;
      const pieces = [`完成 ${doneCount}/${totalCount} 步`];
      if (Number.isInteger(out.failedSteps) && out.failedSteps > 0) {
        pieces.push(`${out.failedSteps} 步失败`);
      }
      const title = clean(out.title || "", 50);
      const url = clean(out.url || "", 70);
      if (title) pieces.push(title);
      else if (url) pieces.push(url);
      return pieces.join(" · ");
    }
    if (action === "fetch") {
      const status = Number.isInteger(out.status) ? `HTTP ${out.status}` : "fetch 完成";
      const size = Number.isFinite(Number(out.bytes)) ? `${out.bytes} B` : "";
      return [status, size, out.truncated ? "已截断" : ""].filter(Boolean).join(" · ");
    }
    if (action === "dialog") {
      if (out.handled) {
        return `弹窗(${out.type || "dialog"}) 已${out.accepted ? "确认" : "取消"}`;
      }
      return "无挂起弹窗";
    }
    const title = clean(out.title || "", 60);
    const url = clean(out.url || "", 80);
    const elemCount = Array.isArray(out.elements) ? out.elements.length : 0;
    const pieces = [];
    if (out.dialog?.pending) pieces.push(`待处理弹窗(${out.dialog.type || "dialog"})`);
    if (title) pieces.push(title);
    else if (url) pieces.push(url);
    if (elemCount > 0) pieces.push(`${elemCount} 个可交互元素`);
    if (pieces.length === 0 && out.excerpt) pieces.push(clean(out.excerpt, 140));
    return pieces.join(" · ") || `${action} 完成`;
  }
  if (name === "exec") {
    const code = Number.isInteger(out.exitCode) ? out.exitCode : 0;
    const preview = clean(out.stdout || out.stderr || "", 180);
    return preview ? `exit ${code} · ${preview}` : `exit ${code}`;
  }
  if (name === "control") {
    const owner = out.control?.control || out.control || "";
    return owner ? `控制权: ${owner}` : "状态已查询";
  }
  if (name === "feedback") {
    if (out.created && out.url) {
      return `已创建 ${out.platformLabel || out.platform || ""} Issue${out.number ? ` #${out.number}` : ""} (${out.repo || ""})`;
    }
    if (out.fallback && out.fallbackUrl) {
      return `已生成 ${out.platformLabel || out.platform || ""} 预填 Issue 链接 (${out.repo || ""})`;
    }
    if (out.repo) {
      return `反馈目标: ${out.platformLabel || out.platform || ""} · ${out.repo}`;
    }
    return `${action} 完成`;
  }
  return `${action} 完成`;
}

export function trimLlmHistory(messages, maxMessages = MAX_CHAT_HISTORY_MESSAGES) {
  if (!Array.isArray(messages) || messages.length <= maxMessages) return Array.isArray(messages) ? [...messages] : [];
  let sliced = messages.slice(-maxMessages);
  // Never start on orphaned `tool` messages (OpenAI API requires every `tool` message to follow an assistant `tool_calls` message).
  while (sliced.length > 0 && sliced[0]?.role === "tool") {
    sliced.shift();
  }
  return sliced;
}

function sanitizeHistoryForOpenAi(messages) {
  // Repair any incomplete assistant tool_calls at the tail (e.g. after an abrupt abort)
  const out = [];
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (msg.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      const expectedIds = new Set(msg.tool_calls.map((tc) => tc.id));
      const matchedTools = [];
      let j = i + 1;
      while (j < messages.length && messages[j]?.role === "tool") {
        if (expectedIds.has(messages[j].tool_call_id)) {
          matchedTools.push(messages[j]);
        }
        j += 1;
      }
      if (matchedTools.length === expectedIds.size) {
        out.push(msg, ...matchedTools);
      } else if (msg.content && String(msg.content).trim()) {
        out.push({ role: "assistant", content: String(msg.content) });
      }
      i = j - 1;
      continue;
    }
    if (msg.role === "tool") continue;
    out.push(msg);
  }
  return out;
}

function parseSseDataEvents(chunkText, lineState) {
  const events = [];
  const combined = lineState.buffer + chunkText;
  const parts = combined.split(/\r?\n/);
  lineState.buffer = parts.pop() ?? "";
  for (const rawLine of parts) {
    const line = rawLine.trim();
    if (!line || line.startsWith(":")) continue;
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload) continue;
    if (payload === "[DONE]") {
      events.push({ done: true });
      continue;
    }
    try {
      events.push({ data: JSON.parse(payload) });
    } catch {
      // Ignore malformed/partial SSE JSON lines safely
    }
  }
  return events;
}

function accumulateToolCallDelta(toolCallMap, tcDelta) {
  if (!tcDelta || typeof tcDelta !== "object") return;
  let idx;
  if (Number.isInteger(tcDelta.index) && tcDelta.index >= 0) {
    idx = tcDelta.index;
  } else if (tcDelta.id) {
    idx = toolCallMap.size;
  } else {
    idx = Math.max(0, toolCallMap.size - 1);
  }

  let entry = toolCallMap.get(idx);
  if (!entry) {
    entry = {
      id: tcDelta.id || `call_${idx}_${randomUUID().slice(0, 8)}`,
      type: "function",
      function: { name: "", arguments: "" },
    };
    toolCallMap.set(idx, entry);
  }
  if (tcDelta.id) entry.id = String(tcDelta.id);
  if (tcDelta.function?.name) {
    entry.function.name += String(tcDelta.function.name);
  }
  if (typeof tcDelta.function?.arguments === "string") {
    entry.function.arguments += tcDelta.function.arguments;
  }
}

async function streamChatCompletion({
  url,
  provider,
  apiKey,
  model,
  messages,
  tools,
  signal,
  fetchImpl,
  onDelta,
  secrets,
  screenAttached,
}) {
  const headers = {
    "content-type": "application/json",
    accept: "text/event-stream, application/json",
  };
  if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
  }

  const body = {
    model,
    messages,
    stream: true,
  };
  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = "auto";
  }

  let resp;
  try {
    resp = await fetchImpl(url, {
      method: "POST",
      headers,
      ...(provider === "cnb" ? { redirect: "error" } : {}),
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if (signal?.aborted || err?.name === "AbortError") {
      const abortErr = new Error("Request aborted.");
      abortErr.name = "AbortError";
      throw abortErr;
    }
    throw new Error(`连接模型接口失败：${redactChatSecrets(err instanceof Error ? err.message : String(err), secrets)}`);
  }

  if (!resp.ok) {
    const errRaw = await resp.text().catch(() => "");
    if (isToolsUnsupportedError(resp.status, errRaw)) throw new Error(TOOLS_UNSUPPORTED);
    const safeErr = redactChatSecrets(errRaw, secrets).slice(0, 600);
    if (screenAttached && isVisionUnsupportedError(resp.status, errRaw)) {
      throw new Error(
        `当前模型 (${model}) 不支持图片输入；请取消勾选「附带画面截图」或移除图片附件，或在设置中配置支持视觉的模型（Vision Model，如 qwen-vl-max / gpt-4o-mini / gemini-2.5-flash）。`,
      );
    }
    let detail = safeErr;
    try {
      const parsed = JSON.parse(errRaw);
      const msg = parsed?.error?.message || parsed?.message || parsed?.msg;
      if (msg) detail = redactChatSecrets(String(msg), secrets);
    } catch {}
    throw new Error(`模型接口返回 HTTP ${resp.status}${detail ? `：${truncateText(detail, 260)}` : ""}`);
  }

  return readChatCompletion(resp, { model, signal, secrets, screenAttached, onDelta });
}

async function readChatCompletion(resp, { model, signal, secrets, screenAttached, onDelta, stream = true }) {
  const ctype = String(resp.headers?.get?.("content-type") || "").toLowerCase();

  // Fallback for proxies/providers that return plain JSON instead of SSE
  if (!stream || ctype.includes("application/json") || !resp.body || typeof resp.body.getReader !== "function") {
    const data = await resp.json();
    if (data?.error) {
      if (isToolsUnsupportedError(400, JSON.stringify(data.error))) throw new Error(TOOLS_UNSUPPORTED);
      throw new Error("模型接口返回错误，请检查配置。");
    }
    const choice = data?.choices?.[0];
    const msg = choice?.message || {};
    const content = typeof msg.content === "string" ? msg.content : "";
    if (content) onDelta?.(content);
    const toolCalls = Array.isArray(msg.tool_calls)
      ? msg.tool_calls.map((tc, i) => ({
          id: tc.id || `call_${i}_${randomUUID().slice(0, 8)}`,
          type: "function",
          function: {
            name: String(tc.function?.name || ""),
            arguments:
              typeof tc.function?.arguments === "string"
                ? tc.function.arguments
                : JSON.stringify(tc.function?.arguments || {}),
          },
        }))
      : [];
    return { content, toolCalls, finishReason: choice?.finish_reason || "stop" };
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder("utf-8");
  const lineState = { buffer: "" };
  let content = "";
  let finishReason = "";
  const toolCallMap = new Map();

  try {
    readLoop: while (true) {
      if (signal?.aborted) {
        const abortErr = new Error("Request aborted.");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      const { value, done } = await reader.read();
      // Flush the final line through the same error handling even if the
      // provider closed the stream without a trailing newline.
      const chunkText = done ? decoder.decode() + "\n" : decoder.decode(value, { stream: true });
      const events = parseSseDataEvents(chunkText, lineState);
      for (const ev of events) {
        if (ev.done) {
          try { await reader.cancel?.(); } catch {}
          break readLoop;
        }
        const parsed = ev.data;
        if (!parsed || typeof parsed !== "object") continue;
        if (parsed.error) {
          const msg = parsed.error.message || JSON.stringify(parsed.error);
          if (isToolsUnsupportedError(400, JSON.stringify(parsed.error))) throw new Error(TOOLS_UNSUPPORTED);
          if (screenAttached && isVisionUnsupportedError(400, msg)) {
            throw new Error(
              `当前模型 (${model}) 不支持图片输入；请取消勾选「附带画面截图」或移除图片附件，或在设置中配置支持视觉的模型（Vision Model）。`,
            );
          }
          throw new Error(`模型流报错：${truncateText(redactChatSecrets(String(msg), secrets), 260)}`);
        }
        const choice = parsed.choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason) finishReason = String(choice.finish_reason);
        const delta = choice.delta || choice.message;
        if (!delta) continue;
        if (typeof delta.content === "string" && delta.content.length > 0) {
          content += delta.content;
          onDelta?.(delta.content);
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tcDelta of delta.tool_calls) {
            accumulateToolCallDelta(toolCallMap, tcDelta);
          }
        }
      }
      if (done) break;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }

  const toolCalls = [...toolCallMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, entry]) => entry)
    .filter((entry) => entry.function.name);

  return { content, toolCalls, finishReason: finishReason || (toolCalls.length > 0 ? "tool_calls" : "stop") };
}

function serializeReceiptForModel(toolReceipt) {
  const raw = JSON.stringify(toolReceipt);
  if (raw.length <= MAX_TOOL_CONTENT_CHARS) return raw;
  if (toolReceipt.imageVisibleToModel === false || toolReceipt.loopWarning) {
    const { ok, handoff, warning, imageVisibleToModel, loopWarning, error, failedStep } = toolReceipt;
    return JSON.stringify({ ok, handoff, warning, imageVisibleToModel, loopWarning, error, failedStep, truncated: true });
  }
  return `${raw.slice(0, MAX_TOOL_CONTENT_CHARS)}…`;
}

function appendAssistantTextSegment(entry, chunk) {
  const text = String(chunk || "");
  if (!text) return;
  if (!Array.isArray(entry.segments)) entry.segments = [];
  const last = entry.segments[entry.segments.length - 1];
  if (last && last.type === "text") {
    last.text += text;
  } else {
    entry.segments.push({ type: "text", text });
  }
}

function appendAssistantStepSegment(entry, stepId) {
  const id = String(stepId || "");
  if (!id) return;
  if (!Array.isArray(entry.segments)) entry.segments = [];
  if (!entry.segments.some((seg) => seg.type === "step" && seg.stepId === id)) {
    entry.segments.push({ type: "step", stepId: id });
  }
}

export function createChatAgent({
  chatSecrets,
  executeTool,
  controlHub = null,
  captureFrameBase64 = null,
  getDesktopSize = null,
  onActivity = null,
  fetchImpl = globalThis.fetch,
  maxIterations = process.env.CLOUDDIVE_CHAT_MAX_ITERATIONS,
  maxHistoryMessages = MAX_CHAT_HISTORY_MESSAGES,
} = {}) {
  let llmMessages = [];
  let publicHistory = [];
  let activeRun = null;
  let historyEpoch = 0;
  let pendingReturn = null;

  function clearPendingReturn() {
    pendingReturn = null;
    controlHub?.setInteractiveWaiting?.("chat", false);
  }

  function getPendingReturn() {
    return pendingReturn ? { ...pendingReturn } : null;
  }

  function consumePendingReturn(revision = null) {
    if (!pendingReturn) return null;
    if (
      revision !== null &&
      revision !== undefined &&
      Number.isFinite(Number(revision)) &&
      Number(revision) < pendingReturn.revision
    ) {
      return null;
    }
    const consumed = { ...pendingReturn };
    clearPendingReturn();
    return consumed;
  }

  controlHub?.on?.("returned", (info) => {
    if (info?.autoTakeover || info?.autoReturned) {
      clearPendingReturn();
    }
  });

  const toolsPayload = toNestedFunctionTools([...COPILOT_FUNCTION_DECLARATIONS, FEEDBACK_FUNCTION_DECLARATION]);

  function pushPublicMessage(item) {
    publicHistory.push(item);
    if (publicHistory.length > maxHistoryMessages) {
      publicHistory = publicHistory.slice(-maxHistoryMessages);
    }
  }

  function isBusy() {
    return Boolean(activeRun);
  }

  function getPublicHistory() {
    return publicHistory.map((m) => ({
      ...m,
      ...(Array.isArray(m.attachments) ? { attachments: m.attachments.map((a) => ({ ...a })) } : {}),
      ...(Array.isArray(m.steps) ? { steps: m.steps.map((s) => ({ ...s })) } : {}),
      ...(Array.isArray(m.segments) ? { segments: m.segments.map((seg) => ({ ...seg })) } : {}),
    }));
  }

  function abortActive() {
    clearPendingReturn();
    if (!activeRun) return { aborted: false };
    const run = activeRun;
    run.abortedByUser = true;
    try {
      run.controller.abort();
    } catch {}
    return { aborted: true, runId: run.id };
  }

  function clearHistory() {
    historyEpoch += 1;
    clearPendingReturn();
    abortActive();
    llmMessages = [];
    publicHistory = [];
    return { cleared: true };
  }

  async function sendMessage({
    message,
    attachScreen = false,
    attachments = [],
    resumeFromHandoff = false,
    resumeRevision = null,
    signal = null,
    emit = () => {},
  } = {}) {
    let userText = String(message ?? "").trim();
    let displayUserText = userText;
    const normalizedAttachments = resumeFromHandoff === true ? [] : normalizeChatAttachments(attachments);
    if (resumeFromHandoff === true) {
      const consumed = consumePendingReturn(resumeRevision);
      if (!consumed) {
        return { ok: true, alreadyResumed: true };
      }
      userText = userText || DEFAULT_RETURN_RESUME_PROMPT;
      displayUserText = DEFAULT_RETURN_RESUME_MESSAGE;
    } else {
      clearPendingReturn();
      if (!userText && normalizedAttachments.length === 0) {
        const err = new Error("请输入消息内容或添加附件。");
        err.statusCode = 400;
        throw err;
      }
      if (!userText && normalizedAttachments.length > 0) {
        const allImages = normalizedAttachments.every((a) => a.kind === "image");
        userText = allImages
          ? "请查看我刚发送的图片附件，并直接告诉我重点内容或按上下文协助处理。"
          : "请查看我刚上传到云桌面的附件，先确认文件内容再按需协助处理。";
      }
    }
    if (userText.length > MAX_USER_MESSAGE_CHARS) {
      const err = new Error(`消息过长（上限 ${MAX_USER_MESSAGE_CHARS} 字符）。`);
      err.statusCode = 400;
      throw err;
    }
    if (activeRun) {
      const err = new Error("当前已有对话正在执行，请先点击「停止」或等待完成。");
      err.statusCode = 409;
      throw err;
    }

    const cfg = chatSecrets.getResolvedConfig();
    if (!cfg.configured) {
      const err = new Error(
        cfg.provider === "cnb" ? CNB_AI_UNAVAILABLE : cfg.needsModel
          ? `已检测到 ${cfg.providerSpec.label} 的密钥，请先点击右上角齿轮填写模型名称 / 接入点 ID（如 ep-...）。`
          : "尚未配置 AI 对话模型与密钥，请点击右上角齿轮（⚙）配置供应商和 API Key。",
      );
      err.statusCode = 400;
      throw err;
    }

    const completionsUrl = buildChatCompletionsUrl(cfg.baseUrl);
    if (!completionsUrl) {
      const err = new Error("无效的模型 Base URL，请在设置中检查。");
      err.statusCode = 400;
      throw err;
    }

    const candidateVisionAttachments = normalizedAttachments.filter((a) => Boolean(a.visionDataUrl));
    const wantsVision = Boolean(attachScreen || candidateVisionAttachments.length > 0);
    const selectedModel = wantsVision && cfg.visionModel ? cfg.visionModel : cfg.model;
    const capability = classifyChatModelCapability(selectedModel, cfg.provider);
    if (capability.tier === "excluded") {
      emit("error", { message: "该专用模型无法用于桌面对话，请切换推荐模型。" });
      return;
    }
    if (attachScreen && capability.vision === false) {
      emit("error", { message: "仅文本模型不支持图片输入，请取消「附带画面截图」或配置视觉模型（Vision Model）。" });
      return;
    }
    const visionAttachments = capability.vision === false ? [] : candidateVisionAttachments;
    const textOnlyAttachmentNotice =
      candidateVisionAttachments.length > 0 && capability.vision === false
        ? `当前模型 (${selectedModel}) 为仅文本模型，无法直接识别图片像素；原图已保存到 /workspace/uploads/，可切换视觉模型或让 AI 通过工具处理文件。`
        : "";

    onActivity?.();
    const runEpoch = historyEpoch;
    const runId = randomUUID();
    const controller = new AbortController();
    const runState = { id: runId, controller, abortedByUser: false };
    activeRun = runState;

    const onExternalAbort = () => {
      try {
        controller.abort();
      } catch {}
    };
    if (signal) {
      if (signal.aborted) onExternalAbort();
      else signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const secrets = chatSecrets.getSecretValues();
    let autoTakeover = false;
    let externalHandoffWaiting = false;
    let externalWaitingCount = 0;
    if (controlHub && typeof controlHub.getState === "function") {
      const ctrlState = controlHub.getState();
      const waiting = typeof controlHub.waitingCount === "function" ? controlHub.waitingCount() : 0;
      if (ctrlState?.userControl === true) {
        if (waiting === 0) {
          controlHub.setOwner("agent", undefined, {
            reason: "auto_takeover_prompt",
            autoTakeover: true,
          });
          autoTakeover = true;
        } else {
          externalHandoffWaiting = true;
          externalWaitingCount = waiting;
        }
      }
    }

    let screenBase64 = "";
    let screenAttached = false;
    if (attachScreen && !externalHandoffWaiting && !controller.signal.aborted && typeof captureFrameBase64 === "function") {
      try {
        const revision = controlHub?.getState?.().revision;
        const b64 = await captureFrameBase64();
        const stillAllowed = controlHub?.checkAgentAccess?.(revision).allowed ?? true;
        if (stillAllowed && typeof b64 === "string" && b64.length > 100) {
          screenBase64 = b64;
          screenAttached = true;
        }
      } catch {}
    }

    const hasVisionInput = Boolean(screenAttached || visionAttachments.length > 0);
    const activeModel = hasVisionInput ? selectedModel : cfg.model;
    const publicAttachments = normalizedAttachments.map(stripAttachmentVision);
    const visionRelSet = new Set(visionAttachments.map((a) => a.relPath));

    let attBlock = "";
    if (normalizedAttachments.length > 0) {
      const lines = normalizedAttachments.map((att, idx) => {
        const kindLabel =
          att.kind === "image"
            ? (visionRelSet.has(att.relPath) ? "图片 · 本轮已附带像素可直接视觉识别" : "图片 · 仅文件路径，当前模型未收到像素")
            : "文件";
        const meta = [kindLabel, att.mime || null, formatAttachmentSize(att.size) || null].filter(Boolean).join(", ");
        return `${idx + 1}. ${att.name} -> ${att.path} (${meta})`;
      });
      attBlock =
        "[用户已上传以下附件到云桌面工作区，可直接用 browser(action='upload', path='...') 或 exec 读取处理]\n" +
        lines.join("\n") +
        (textOnlyAttachmentNotice ? `\n[注意：${textOnlyAttachmentNotice} 严禁猜测图片内容。]` : "");
    }

    const promptForLlm = attBlock ? `${attBlock}\n\n${userText}` : userText;

    const userPublicEntry = {
      id: `u_${runId.slice(0, 8)}`,
      role: "user",
      content: displayUserText,
      attachedScreen: screenAttached,
      ...(publicAttachments.length > 0 ? { attachments: publicAttachments } : {}),
      ...(resumeFromHandoff === true ? { resumedFromHandoff: true } : {}),
      ts: Date.now(),
    };
    const assistantPublicEntry = {
      id: `a_${runId.slice(0, 8)}`,
      role: "assistant",
      content: "",
      steps: [],
      segments: [],
      model: activeModel,
      provider: cfg.provider,
      autoTakeover,
      ...(externalHandoffWaiting ? { externalHandoffWaiting: true } : {}),
      handoff: false,
      aborted: false,
      error: "",
      ts: Date.now(),
    };
    pushPublicMessage(userPublicEntry);
    pushPublicMessage(assistantPublicEntry);

    const userLlmIndex = llmMessages.length;
    const storedUserText = screenAttached ? `[已附带当前桌面截图]\n${promptForLlm}` : promptForLlm;
    let activeUserContent = promptForLlm;
    if (hasVisionInput) {
      const parts = [{ type: "text", text: promptForLlm }];
      if (screenAttached) {
        parts.push({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${screenBase64}` } });
      }
      for (const att of visionAttachments) {
        parts.push({ type: "image_url", image_url: { url: att.visionDataUrl } });
      }
      activeUserContent = parts;
    }

    llmMessages.push({ role: "user", content: activeUserContent });

    const sessionNotices = [];
    if (externalHandoffWaiting) {
      sessionNotices.push("当前存在外部 handoff 等待中，未自动接管控制权；请先完成桌面操作并点击「Return to Agent」。");
    }
    if (textOnlyAttachmentNotice) {
      sessionNotices.push(textOnlyAttachmentNotice);
    }

    emit("session", {
      runId,
      provider: cfg.provider,
      model: activeModel,
      attachedScreen: screenAttached,
      ...(publicAttachments.length > 0 ? { attachments: publicAttachments, visionAttachmentsCount: visionAttachments.length } : {}),
      autoTakeover,
      ...(externalHandoffWaiting
        ? {
            externalHandoffWaiting: true,
            waitingCount: externalWaitingCount,
          }
        : {}),
      ...(sessionNotices.length > 0 ? { notice: sessionNotices.join(" ") } : {}),
    });

    let iterations = 0;
    let toolCallsCount = 0;
    let handoffTriggered = false;
    let handedControlToUser = false;
    let maxIterationsReached = false;
    let lastFailure = null;
    let consecutiveFailures = 0;
    let loopDetected = false;
    let aborted = false;

    try {
      const cap = iterationLimit(maxIterations);

      while (true) {
        if (controller.signal.aborted) {
          aborted = true;
          break;
        }
        onActivity?.();

        const reqMessages = [
          { role: "system", content: buildChatSystemPrompt(getDesktopSize?.()) },
          ...sanitizeHistoryForOpenAi(llmMessages),
        ];

        const turn = await streamChatCompletion({
          url: completionsUrl,
          provider: cfg.provider,
          apiKey: cfg.apiKey,
          model: activeModel,
          messages: reqMessages,
          tools: toolsPayload,
          signal: controller.signal,
          fetchImpl,
          secrets,
          screenAttached: hasVisionInput,
          onDelta: (chunk) => {
            assistantPublicEntry.content += chunk;
            appendAssistantTextSegment(assistantPublicEntry, chunk);
            emit("delta", { text: chunk });
          },
        });

        if (controller.signal.aborted) {
          aborted = true;
          break;
        }

        const assistantMsg = {
          role: "assistant",
          content: turn.content || "",
        };
        if (turn.toolCalls.length > 0) {
          assistantMsg.tool_calls = turn.toolCalls;
        }
        if (historyEpoch === runEpoch) {
          llmMessages.push(assistantMsg);
        }

        if (turn.toolCalls.length === 0) {
          break;
        }

        if (iterations >= cap) {
          // Undo the unexecuted tool_calls from llmMessages so history stays schema-valid.
          if (historyEpoch === runEpoch) {
            llmMessages.pop();
            if (turn.content) {
              llmMessages.push({ role: "assistant", content: turn.content });
            }
          }
          maxIterationsReached = true;
          const notice = `\n\n（已达到单轮最大工具迭代上限 ${cap} 次，已自动停止以防止死循环。）`;
          assistantPublicEntry.content += notice;
          appendAssistantTextSegment(assistantPublicEntry, notice);
          emit("delta", { text: notice });
          break;
        }

        iterations += 1;

        for (let idx = 0; idx < turn.toolCalls.length; idx += 1) {
          const tc = turn.toolCalls[idx];
          if (controller.signal.aborted) {
            aborted = true;
            break;
          }

          if (handoffTriggered) {
            if (historyEpoch === runEpoch) {
              llmMessages.push({
                role: "tool",
                tool_call_id: tc.id,
                name: tc.function.name,
                content: JSON.stringify({
                  ok: false,
                  handoff: true,
                  error: "Skipped because human currently holds desktop control (409/125).",
                }),
              });
            }
            continue;
          }

          toolCallsCount += 1;
          const startedAt = Date.now();
          let normName = tc.function.name;
          let normArgs = {};
          let toolReceipt = null;
          let actionLabel = "command";
          let argsSummary = "";

          const parsed = safeJsonParse(tc.function.arguments);
          try {
            const normalized = normalizeCopilotToolCall(tc.function.name, parsed);
            normName = normalized.name;
            normArgs = normalized.args;
            actionLabel = normArgs.action || normArgs.type || (normName === "web_search" ? "search" : "command");
            argsSummary = summarizeToolArgs(normName, normArgs, secrets);

            emit("tool_call", {
              id: tc.id,
              name: normName,
              action: actionLabel,
              argsSummary,
              iteration: iterations,
            });

            const rawRes = await executeTool(normName, normArgs, {
              signal: controller.signal,
              onProgress: (prog) => {
                if (!prog || typeof prog !== "object" || controller.signal.aborted) return;
                emit("tool_progress", {
                  id: tc.id,
                  name: normName,
                  action: actionLabel,
                  stepIndex: prog.stepIndex,
                  totalSteps: prog.totalSteps,
                  stepAction: prog.action,
                  ...(prog.stepLabel ? { stepLabel: String(prog.stepLabel) } : {}),
                  status: prog.status,
                  ...(prog.ok !== undefined ? { ok: Boolean(prog.ok) } : {}),
                  ...(Number.isFinite(prog.ms) ? { ms: prog.ms } : {}),
                });
              },
            });
            toolReceipt = receipt(rawRes);
          } catch (err) {
            if (controller.signal.aborted || err?.name === "AbortError") {
              aborted = true;
              break;
            }
            const errMsg = redactChatSecrets(err instanceof Error ? err.message : String(err), secrets).slice(0, 500);
            actionLabel = normArgs.action || normArgs.type || (normName === "web_search" ? "search" : "command");
            argsSummary = argsSummary || summarizeToolArgs(normName, normArgs, secrets);
            toolReceipt = { ok: false, handoff: false, error: errMsg };
          }

          if (controller.signal.aborted) {
            aborted = true;
            break;
          }

          if ((normName === "desktop" || normName === "browser") &&
              (actionLabel === "screenshot" || toolReceipt.screenshot ||
                (actionLabel === "batch" && normArgs.steps?.some((step) => step.action === "screenshot")))) {
            const warning = toolReceipt.handoff ? "截图回执不含像素。人工接管中，立即停止操作。"
              : toolReceipt.ok ? SCREENSHOT_WARNING : "截图失败，没有图像像素。严禁猜测画面。";
            // Put the guard before potentially large context, even on vision-capable models.
            delete toolReceipt.imageVisibleToModel;
            delete toolReceipt.warning;
            toolReceipt = { imageVisibleToModel: false, warning, ...toolReceipt };
          }

          if (toolReceipt.ok || toolReceipt.handoff) {
            lastFailure = null;
            consecutiveFailures = 0;
          } else {
            const failedArgs = Object.keys(normArgs).length ? normArgs : parsed;
            toolReceipt.error = redactFailure(toolReceipt.error, failedArgs, secrets);
            const signature = failureSignature(normName, failedArgs);
            consecutiveFailures = signature === lastFailure ? consecutiveFailures + 1 : 1;
            lastFailure = signature;
            if (consecutiveFailures === 2) toolReceipt = { loopWarning: LOOP_WARNING, ...toolReceipt };
            loopDetected = consecutiveFailures >= 3;
          }

          const ms = Date.now() - startedAt;
          const summary = summarizeToolResult(normName, actionLabel, toolReceipt, secrets);
          const safeError = toolReceipt.error ? redactChatSecrets(toolReceipt.error, secrets) : undefined;

          const stepRecord = {
            id: tc.id,
            name: normName,
            action: actionLabel,
            argsSummary,
            ok: Boolean(toolReceipt.ok),
            ms,
            handoff: Boolean(toolReceipt.handoff),
            ...(toolReceipt.timedOut ? { timedOut: true } : {}),
            exitCode: Number.isInteger(toolReceipt.exitCode) ? toolReceipt.exitCode : undefined,
            error: safeError,
            url: toolReceipt.url,
            summary,
            iteration: iterations,
          };
          assistantPublicEntry.steps.push(stepRecord);
          appendAssistantStepSegment(assistantPublicEntry, stepRecord.id);

          emit("tool_result", stepRecord);

          if (historyEpoch === runEpoch) {
            llmMessages.push({
              role: "tool",
              tool_call_id: tc.id,
              name: tc.function.name,
              content: serializeReceiptForModel(toolReceipt),
            });
          }

          if (loopDetected) {
            // Only retain calls paired with actual tool replies, even in a multi-call turn.
            assistantMsg.tool_calls = turn.toolCalls.slice(0, idx + 1);
            const substep = Number.isInteger(toolReceipt.failedStep) ? ` 中的第 ${toolReceipt.failedStep} 步` : "";
            const step = `${normName}.${actionLabel}${substep}`;
            const notice = `\n\n第 ${toolCallsCount} 步（${step}）连续失败 3 次，已停止本轮操作。原因：${truncateText(safeError || "执行失败", 200)}。请提供新的操作线索，或接管桌面处理后让我继续。`;
            assistantPublicEntry.content += notice;
            appendAssistantTextSegment(assistantPublicEntry, notice);
            emit("delta", { text: notice });
            if (historyEpoch === runEpoch) llmMessages.push({ role: "assistant", content: notice });
            break;
          }

          if (normName === "control" && normArgs.action === "user" && toolReceipt.ok) {
            handedControlToUser = true;
          }

          if (toolReceipt.handoff) {
            handoffTriggered = true;
            assistantPublicEntry.handoff = true;
            const extWaiting = Boolean(controlHub?.waitingCount?.() > 0);
            emit("handoff", {
              message: extWaiting
                ? "当前存在外部 handoff 等待中（409/125），未自动接管控制权。请先完成桌面操作并点击「Return to Agent」再继续。"
                : "用户正在接管云桌面控制权（409/125），已停止后续工具调用。操作完成后请点击「Return to Agent」再继续。",
              externalHandoffWaiting: extWaiting,
              toolName: normName,
              action: actionLabel,
            });
          }
        }

        if (aborted || handoffTriggered || loopDetected) {
          break;
        }
      }

      if (aborted) {
        assistantPublicEntry.aborted = true;
        assistantPublicEntry.abortReason = runState.abortedByUser ? "user" : "disconnect";
      }

      let awaitingReturn = false;
      let awaitingReturnRevision = null;
      const currentCtrl = controlHub?.getState?.();
      if (
        !aborted &&
        !loopDetected &&
        historyEpoch === runEpoch &&
        currentCtrl?.userControl === true &&
        (handedControlToUser || (handoffTriggered && !externalHandoffWaiting))
      ) {
        awaitingReturn = true;
        awaitingReturnRevision = currentCtrl.revision;
        pendingReturn = {
          runId,
          revision: currentCtrl.revision,
          reason: handedControlToUser ? "agent_handoff" : "user_takeover",
          createdAt: Date.now(),
        };
        controlHub?.setInteractiveWaiting?.("chat", true);
      }

      emit("done", {
        runId,
        reason: aborted ? "aborted" : handoffTriggered ? "handoff" : loopDetected ? "repeated_failure" : maxIterationsReached ? "max_iterations" : "stop",
        aborted,
        ...(aborted ? { abortReason: runState.abortedByUser ? "user" : "disconnect" } : {}),
        handoff: handoffTriggered,
        awaitingReturn,
        ...(awaitingReturn ? { awaitingReturnRevision } : {}),
        maxIterationsReached,
        iterations,
        toolCallsCount,
      });
    } catch (err) {
      if (controller.signal.aborted || err?.name === "AbortError") {
        assistantPublicEntry.aborted = true;
        assistantPublicEntry.abortReason = runState.abortedByUser ? "user" : "disconnect";
        emit("done", {
          runId,
          reason: "aborted",
          aborted: true,
          abortReason: runState.abortedByUser ? "user" : "disconnect",
          handoff: false,
          maxIterationsReached: false,
          iterations,
          toolCallsCount,
        });
      } else {
        const safeMsg = redactChatSecrets(err instanceof Error ? err.message : String(err), secrets);
        assistantPublicEntry.error = safeMsg;
        emit("error", { message: safeMsg });
      }
    } finally {
      // Replace multimodal base64 image in stored history with lightweight text marker so memory stays bounded.
      if (historyEpoch === runEpoch) {
        if (llmMessages[userLlmIndex]?.role === "user") {
          llmMessages[userLlmIndex] = { role: "user", content: storedUserText };
        }
        llmMessages = trimLlmHistory(sanitizeHistoryForOpenAi(llmMessages), maxHistoryMessages);
      }
      if (signal) {
        try {
          signal.removeEventListener("abort", onExternalAbort);
        } catch {}
      }
      if (activeRun === runState) {
        activeRun = null;
      }
    }
  }

  return {
    isBusy,
    getPublicHistory,
    getPendingReturn,
    consumePendingReturn,
    clearPendingReturn,
    clearHistory,
    abortActive,
    sendMessage,
  };
}
