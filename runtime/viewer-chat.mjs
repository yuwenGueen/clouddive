// Collapsible AI Chat tab controller for CloudDive Live Viewer.
// Pure browser ES Module (zero build tools, strict DOM-only textContent/createElement XSS safety).
// Pure helpers are exported for Node unit testing.

export function parseSseChunk(chunkText, state) {
  const events = [];
  const combined = (state.buffer || "") + String(chunkText || "");
  const normalized = combined.replace(/\r\n/g, "\n");
  const blocks = normalized.split("\n\n");
  state.buffer = blocks.pop() ?? "";
  for (const block of blocks) {
    if (!block.trim()) continue;
    let eventName = "message";
    const dataLines = [];
    for (const line of block.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim() || "message";
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const rawData = dataLines.join("\n");
    try {
      events.push({ event: eventName, data: JSON.parse(rawData) });
    } catch {
      events.push({ event: eventName, data: { raw: rawData } });
    }
  }
  return events;
}

export function tokenizeChatMarkdown(rawText) {
  const text = String(rawText || "");
  if (!text) return [];
  const blocks = [];
  const fenceRe = /```([A-Za-z0-9_+-]*)\n?([\s\S]*?)```/g;
  let lastIndex = 0;
  let match;
  while ((match = fenceRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      blocks.push({ type: "text", text: text.slice(lastIndex, match.index) });
    }
    blocks.push({ type: "code", lang: match[1] || "", code: match[2].replace(/\n$/, "") });
    lastIndex = fenceRe.lastIndex;
  }
  if (lastIndex < text.length) {
    blocks.push({ type: "text", text: text.slice(lastIndex) });
  }
  return blocks;
}

export function formatToolBadgeLabel(name, action) {
  const n = String(name || "tool");
  const a = String(action || "");
  if (n === "web_search") return "web_search";
  return a ? `${n} · ${a}` : n;
}

export function formatElapsedTimer(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function formatLiveRunPillText({ phase = "thinking", step = null, progress = null } = {}) {
  const clip = (val, max = 36) => {
    const s = String(val || "").replace(/\s+/g, " ").trim();
    if (!s) return "";
    return s.length > max ? `${s.slice(0, Math.max(1, max - 1))}…` : s;
  };
  if (step && step.running) {
    if (step.name === "browser" && step.action === "batch") {
      const cur = Number(progress?.stepIndex);
      const tot = Number(progress?.totalSteps);
      const stepDesc = clip(progress?.stepLabel || progress?.stepAction || "", 18);
      if (Number.isFinite(cur) && Number.isFinite(tot) && tot > 0) {
        return `批量操作浏览器 · ${cur}/${tot}${stepDesc ? ` · ${stepDesc}` : ""}`;
      }
      return "批量操作浏览器…";
    }
    if (step.name === "web_search") {
      const q = clip(step.argsSummary, 28);
      return q ? `联网搜索 · ${q}` : "联网搜索中…";
    }
    if (step.name === "browser") {
      const act = String(step.action || "操作");
      const arg = clip(step.argsSummary, 24);
      return arg ? `操作浏览器 · ${act} · ${arg}` : `操作浏览器 · ${act}`;
    }
    if (step.name === "exec") {
      const cmd = clip(step.argsSummary, 28);
      return cmd ? `执行命令 · ${cmd}` : "执行命令中…";
    }
    if (step.name === "desktop") {
      return `操作桌面 · ${step.action || "GUI"}`;
    }
    return `执行 ${formatToolBadgeLabel(step.name, step.action)}…`;
  }
  if (phase === "streaming") return "生成回复中…";
  return "思考中…";
}

export function filterChatModels(models, query) {
  const list = Array.isArray(models)
    ? models.map((m) => (typeof m === "string" ? m.trim() : "")).filter(Boolean)
    : [];
  const q = String(query || "").trim().toLowerCase();
  if (!q) return list;
  const terms = q.split(/\s+/).filter(Boolean);
  return list.filter((id) => {
    const lower = id.toLowerCase();
    return terms.every((t) => lower.includes(t));
  });
}

export function classifyChatStreamOutcome({ userStopped = false, sawDone = false, sawError = false, error = null } = {}) {
  if (userStopped) return "user_stopped";
  if (sawDone || sawError) return "complete";
  if (error) return "disconnected";
  return "disconnected";
}

export function appendChatTextSegment(msg, chunk) {
  const text = String(chunk || "");
  if (!text || !msg) return;
  if (!Array.isArray(msg.segments)) msg.segments = [];
  const last = msg.segments[msg.segments.length - 1];
  if (last && last.type === "text") {
    last.text += text;
  } else {
    msg.segments.push({ type: "text", text });
  }
}

export function appendChatStepSegment(msg, stepId) {
  const id = String(stepId || "");
  if (!id || !msg) return;
  if (!Array.isArray(msg.segments)) msg.segments = [];
  if (!msg.segments.some((seg) => seg.type === "step" && seg.stepId === id)) {
    msg.segments.push({ type: "step", stepId: id });
  }
}

export function buildInterleavedRenderItems(msg) {
  if (!msg || typeof msg !== "object") return [];
  const steps = Array.isArray(msg.steps) ? msg.steps : [];
  const segments = Array.isArray(msg.segments) ? msg.segments : [];
  const items = [];

  if (segments.length > 0) {
    const stepById = new Map();
    for (const st of steps) {
      if (st && st.id !== undefined) stepById.set(String(st.id), st);
    }
    const usedIds = new Set();
    for (const seg of segments) {
      if (!seg || typeof seg !== "object") continue;
      if (seg.type === "text") {
        const text = String(seg.text || "");
        if (!text) continue;
        const prev = items[items.length - 1];
        if (prev && prev.type === "text") {
          prev.text += text;
        } else {
          items.push({ type: "text", text });
        }
      } else if (seg.type === "step" && seg.stepId !== undefined) {
        const key = String(seg.stepId);
        const st = stepById.get(key);
        if (!st || usedIds.has(key)) continue;
        usedIds.add(key);
        const prev = items[items.length - 1];
        if (prev && prev.type === "steps") {
          prev.steps.push(st);
        } else {
          items.push({ type: "steps", steps: [st] });
        }
      }
    }
    const leftoverSteps = steps.filter((st) => st && !usedIds.has(String(st.id)));
    if (leftoverSteps.length > 0) {
      const prev = items[items.length - 1];
      if (prev && prev.type === "steps") {
        prev.steps.push(...leftoverSteps);
      } else {
        items.push({ type: "steps", steps: leftoverSteps });
      }
    }
    return items;
  }

  // Smooth backward-compatible fallback when segments are absent
  if (steps.length > 0) {
    items.push({ type: "steps", steps: [...steps] });
  }
  if (msg.content) {
    items.push({ type: "text", text: String(msg.content) });
  }
  return items;
}

export function normalizeSafeHttpUrl(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed || trimmed.length > 4096 || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    return null;
  }
  return parsed.href;
}

export function normalizeWorkspacePath(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed || trimmed.length > 1024 || /[\x00-\x1f\x7f\s`'"<>|?*]/.test(trimmed)) return null;
  if (trimmed !== "/workspace" && !trimmed.startsWith("/workspace/")) return null;
  const isExplicitDir = trimmed === "/workspace" || trimmed.endsWith("/");
  const clean = trimmed.replace(/\/+$/, "");
  const suffix = clean.slice("/workspace".length).replace(/^\/+/, "");
  if (suffix) {
    const segs = suffix.split("/");
    if (segs.some((s) => !s || s === "." || s === "..")) return null;
  }
  return {
    displayPath: trimmed,
    relPath: suffix,
    isExplicitDir,
  };
}

function countChar(str, ch) {
  let n = 0;
  for (let i = 0; i < str.length; i += 1) {
    if (str[i] === ch) n += 1;
  }
  return n;
}

export function splitTrailingUrlPunctuation(rawUrl) {
  let url = String(rawUrl || "");
  let trailing = "";
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (".,;:!?'\"`".includes(last)) {
      trailing = last + trailing;
      url = url.slice(0, -1);
      continue;
    }
    if (last === ")" && countChar(url, ")") > countChar(url, "(")) {
      trailing = last + trailing;
      url = url.slice(0, -1);
      continue;
    }
    if (last === "]" && countChar(url, "]") > countChar(url, "[")) {
      trailing = last + trailing;
      url = url.slice(0, -1);
      continue;
    }
    if (last === "}" && countChar(url, "}") > countChar(url, "{")) {
      trailing = last + trailing;
      url = url.slice(0, -1);
      continue;
    }
    break;
  }
  return { url, trailing };
}

const URL_STOP_RE = /[\s<>"'`\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/;
const WS_PATH_STOP_RE = /[\s`'"<>|?*\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/;
const WS_PATH_PREV_RE = /[A-Za-z0-9_.\-/]/;

function pushInlineText(tokens, text) {
  if (!text) return;
  const prev = tokens[tokens.length - 1];
  if (prev && prev.type === "text") {
    prev.text += text;
  } else {
    tokens.push({ type: "text", text });
  }
}

function parseMarkdownLinkAt(line, start) {
  if (line[start] !== "[") return null;
  let labelEnd = -1;
  let bracketDepth = 0;
  for (let i = start; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]") {
      bracketDepth -= 1;
      if (bracketDepth === 0) {
        labelEnd = i;
        break;
      }
    }
  }
  if (labelEnd <= start + 1 || line[labelEnd + 1] !== "(") return null;
  const rawLabel = line.slice(start + 1, labelEnd).trim();
  if (!rawLabel) return null;

  const urlStart = labelEnd + 2;
  let rawUrl = "";
  let closeParen = -1;

  if (line[urlStart] === "<") {
    const gt = line.indexOf(">", urlStart + 1);
    if (gt === -1 || line[gt + 1] !== ")") return null;
    rawUrl = line.slice(urlStart + 1, gt);
    closeParen = gt + 1;
  } else {
    let parenDepth = 1;
    for (let i = urlStart; i < line.length; i += 1) {
      const ch = line[i];
      if (/\s/.test(ch)) return null;
      if (ch === "(") {
        parenDepth += 1;
      } else if (ch === ")") {
        parenDepth -= 1;
        if (parenDepth === 0) {
          closeParen = i;
          break;
        }
      }
    }
    if (closeParen === -1) return null;
    rawUrl = line.slice(urlStart, closeParen);
  }

  const fullMatch = line.slice(start, closeParen + 1);
  const safeUrl = normalizeSafeHttpUrl(rawUrl);
  if (!safeUrl) {
    return { token: { type: "text", text: fullMatch }, nextIndex: closeParen + 1 };
  }
  let label = rawLabel;
  let bold = false;
  if (label.startsWith("**") && label.endsWith("**") && label.length > 4) {
    label = label.slice(2, -2);
    bold = true;
  }
  return {
    token: { type: "link", label, url: safeUrl, ...(bold ? { bold: true } : {}) },
    nextIndex: closeParen + 1,
  };
}

export function tokenizeChatInline(line, { allowBold = true, allowCode = true } = {}) {
  const src = String(line || "");
  if (!src) return [];
  const tokens = [];
  let i = 0;

  while (i < src.length) {
    // 1. Inline code (`...`): upgrade pure http(s) URLs & /workspace paths to clickable chips
    if (allowCode && src[i] === "`") {
      const end = src.indexOf("`", i + 1);
      if (end > i + 1) {
        const inner = src.slice(i + 1, end);
        const trimmed = inner.trim();
        if (trimmed && !/\s/.test(trimmed)) {
          const safeUrl = normalizeSafeHttpUrl(trimmed);
          if (safeUrl) {
            tokens.push({ type: "link", label: trimmed, url: safeUrl, isCode: true });
            i = end + 1;
            continue;
          }
          const ws = normalizeWorkspacePath(trimmed);
          if (ws) {
            tokens.push({ type: "workspace_path", ...ws, isCode: true });
            i = end + 1;
            continue;
          }
        }
        tokens.push({ type: "code", text: inner });
        i = end + 1;
        continue;
      }
    }

    // 2. Markdown link [label](https://...)
    if (src[i] === "[") {
      const parsed = parseMarkdownLinkAt(src, i);
      if (parsed) {
        if (parsed.token.type === "text") {
          pushInlineText(tokens, parsed.token.text);
        } else {
          tokens.push(parsed.token);
        }
        i = parsed.nextIndex;
        continue;
      }
    }

    // 3. Bold **...** (recursively parses inner links / inline code / workspace paths)
    if (allowBold && src.startsWith("**", i)) {
      const end = src.indexOf("**", i + 2);
      if (end > i + 2) {
        const inner = src.slice(i + 2, end);
        tokens.push({
          type: "bold",
          children: tokenizeChatInline(inner, { allowBold: false, allowCode }),
        });
        i = end + 2;
        continue;
      }
    }

    // 4. Bare http:// or https:// URL
    if (src.startsWith("https://", i) || src.startsWith("http://", i)) {
      let end = i;
      while (end < src.length && !URL_STOP_RE.test(src[end])) {
        end += 1;
      }
      const rawSlice = src.slice(i, end);
      const { url: candidate } = splitTrailingUrlPunctuation(rawSlice);
      const safeUrl = normalizeSafeHttpUrl(candidate);
      if (safeUrl && candidate.length > 0) {
        tokens.push({ type: "link", label: candidate, url: safeUrl });
        i += candidate.length;
        continue;
      }
    }

    // 5. Bare /workspace/... path
    if (
      src.startsWith("/workspace", i) &&
      (i === 0 || !WS_PATH_PREV_RE.test(src[i - 1])) &&
      (i + 10 >= src.length || src[i + 10] === "/" || WS_PATH_STOP_RE.test(src[i + 10]) || ".,;:!?)]}".includes(src[i + 10]))
    ) {
      let end = i + 10;
      while (end < src.length && !WS_PATH_STOP_RE.test(src[end])) {
        end += 1;
      }
      const rawSlice = src.slice(i, end);
      const { url: candidate } = splitTrailingUrlPunctuation(rawSlice);
      const ws = normalizeWorkspacePath(candidate);
      if (ws && candidate.length > 0) {
        tokens.push({ type: "workspace_path", ...ws });
        i += candidate.length;
        continue;
      }
    }

    pushInlineText(tokens, src[i]);
    i += 1;
  }

  return tokens;
}

export function formatChatLinkDisplay(rawLabel, url, { maxLen = 56 } = {}) {
  const label = String(rawLabel ?? "").trim();
  const safeUrl = String(url ?? "").trim();
  if (!label || !/^https?:\/\//i.test(label) || label.length <= maxLen) {
    return { text: label || safeUrl, compacted: false };
  }
  try {
    const parsed = new URL(safeUrl || label);
    const host = parsed.hostname.replace(/^www\./i, "");
    const cleanPath = (parsed.pathname || "").replace(/\/+$/, "");

    const cnbNew = cleanPath.match(/^\/([^/]+(?:\/[^/]+)+)\/-\/issues\/new$/i);
    if (cnbNew) {
      return { text: `${host}/${cnbNew[1]} · 新建 Issue`, compacted: true };
    }
    const ghNew = cleanPath.match(/^\/([^/]+\/[^/]+)\/issues\/new$/i);
    if (ghNew) {
      return { text: `${host}/${ghNew[1]} · 新建 Issue`, compacted: true };
    }
    const cnbIssue = cleanPath.match(/^\/([^/]+(?:\/[^/]+)+)\/-\/(?:issues|pulls)\/(\d+)$/i);
    if (cnbIssue) {
      return { text: `${host}/${cnbIssue[1]}#${cnbIssue[2]}`, compacted: true };
    }
    const ghIssue = cleanPath.match(/^\/([^/]+\/[^/]+)\/(?:issues|pull)\/(\d+)$/i);
    if (ghIssue) {
      return { text: `${host}/${ghIssue[1]}#${ghIssue[2]}`, compacted: true };
    }

    let readablePath = cleanPath;
    try {
      readablePath = decodeURIComponent(cleanPath);
    } catch {}
    if (/[\x00-\x1f\x7f]/.test(readablePath)) readablePath = cleanPath;

    let display = `${host}${readablePath}`;
    if (parsed.search) display += "…";
    const cap = Math.max(24, Math.round(Number(maxLen) || 56) - 4);
    if (display.length > cap) {
      display = `${display.slice(0, cap - 1)}…`;
    }
    return { text: display, compacted: true };
  } catch {
    const cap = Math.max(24, Math.round(Number(maxLen) || 56) - 4);
    return {
      text: `${label.slice(0, cap - 1)}…`,
      compacted: true,
    };
  }
}

function buildLinkGroupEl(token, handlers) {
  const group = document.createElement("span");
  group.className = "chat-link-group";

  const formatted = formatChatLinkDisplay(token.label, token.url);
  const link = document.createElement("a");
  link.className = token.isCode
    ? `chat-link code-link${formatted.compacted ? " compact-url" : ""}`
    : formatted.compacted
      ? "chat-link compact-url"
      : "chat-link";
  link.href = token.url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.title = `点击在云端 Chrome 新标签页打开 · Cmd/Ctrl+点击在本机浏览器打开\n${token.url}`;
  if (formatted.compacted) {
    const ico = document.createElement("span");
    ico.className = "chat-link-ico";
    ico.setAttribute("aria-hidden", "true");
    ico.textContent = "🔗";
    link.appendChild(ico);
    const lbl = document.createElement("span");
    lbl.textContent = formatted.text;
    link.appendChild(lbl);
  } else if (token.bold) {
    const strong = document.createElement("strong");
    strong.textContent = formatted.text;
    link.appendChild(strong);
  } else {
    link.textContent = formatted.text;
  }
  link.addEventListener("click", (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    void handlers?.openCloudUrl?.(token.url, link);
  });
  group.appendChild(link);

  const ext = document.createElement("a");
  ext.className = "chat-link-ext";
  ext.href = token.url;
  ext.target = "_blank";
  ext.rel = "noopener noreferrer";
  ext.title = "在本机浏览器新标签页打开";
  ext.setAttribute("aria-label", "在本机浏览器新标签页打开");
  ext.textContent = "↗";
  group.appendChild(ext);

  return group;
}

function buildWorkspacePathChipEl(token, handlers) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "chat-path-chip";
  btn.dataset.workspacePath = token.relPath || "";
  btn.title = token.isExplicitDir
    ? `点击在「文件」面板中打开目录：${token.displayPath}`
    : `点击在「文件」面板中定位并预览：${token.displayPath}`;
  const icon = document.createElement("span");
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = token.isExplicitDir ? "📁" : "📄";
  const text = document.createElement("span");
  text.textContent = token.displayPath;
  btn.appendChild(icon);
  btn.appendChild(text);
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    void handlers?.openWorkspacePath?.(token.relPath, token.displayPath);
  });
  return btn;
}

function appendInlineTokens(parent, tokens, handlers) {
  for (const tok of tokens) {
    if (!tok) continue;
    if (tok.type === "text") {
      parent.appendChild(document.createTextNode(tok.text));
    } else if (tok.type === "code") {
      const code = document.createElement("code");
      code.className = "chat-inline-code";
      code.textContent = tok.text;
      parent.appendChild(code);
    } else if (tok.type === "bold") {
      const strong = document.createElement("strong");
      appendInlineTokens(strong, tok.children || [], handlers);
      parent.appendChild(strong);
    } else if (tok.type === "link") {
      parent.appendChild(buildLinkGroupEl(tok, handlers));
    } else if (tok.type === "workspace_path") {
      parent.appendChild(buildWorkspacePathChipEl(tok, handlers));
    }
  }
}

function appendInlineFormattedText(parent, text, handlers, options = {}) {
  const lines = String(text || "").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    if (i > 0) parent.appendChild(document.createElement("br"));
    const tokens = tokenizeChatInline(lines[i], options);
    appendInlineTokens(parent, tokens, handlers);
  }
}

function renderMessageTextSafe(container, rawText, showToast, handlers) {
  container.textContent = "";
  const blocks = tokenizeChatMarkdown(rawText);
  if (blocks.length === 0) return;
  for (const blk of blocks) {
    if (blk.type === "code") {
      const wrap = document.createElement("div");
      wrap.className = "chat-code-wrap";
      const bar = document.createElement("div");
      bar.className = "chat-code-bar";
      const langSpan = document.createElement("span");
      langSpan.textContent = blk.lang || "code";
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "drawer-btn mini";
      copyBtn.textContent = "复制";
      copyBtn.addEventListener("click", async () => {
        try {
          await navigator.clipboard?.writeText(blk.code);
          showToast?.("已复制代码块", 1400);
        } catch {
          showToast?.("请手动选中代码复制", 1600);
        }
      });
      bar.appendChild(langSpan);
      bar.appendChild(copyBtn);
      const pre = document.createElement("pre");
      pre.className = "chat-code";
      const codeEl = document.createElement("code");
      codeEl.textContent = blk.code;
      pre.appendChild(codeEl);
      wrap.appendChild(bar);
      wrap.appendChild(pre);
      container.appendChild(wrap);
    } else {
      const p = document.createElement("div");
      p.className = "chat-text-seg";
      appendInlineFormattedText(p, blk.text, handlers);
      container.appendChild(p);
    }
  }
}

function formatStepMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return "";
  return n < 1000 ? `${Math.round(n)}ms` : `${(n / 1000).toFixed(1)}s`;
}

export const MAX_PENDING_ATTACHMENTS = 4;
export const MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
export const MAX_CHAT_INPUT_CHARS = 32_000;
export const LONG_USER_MSG_CHAR_LIMIT = 600;
export const LONG_USER_MSG_LINE_LIMIT = 10;
const CHAT_IMAGE_MIME_RE = /^image\/(png|jpe?g|webp|gif)$/i;
const CHAT_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;
const GENERIC_PASTE_NAME_RE = /^(?:image|blob|clipboard|screenshot|pasted[-_ ]?image)(?:\.[a-z0-9]{1,8})?$/i;

export function computeChatInputHeight({
  scrollHeight = 52,
  minHeight = 52,
  maxHeight = 220,
  manualHeight = null,
  expanded = false,
  expandedHeight = 300,
} = {}) {
  const minH = Math.max(40, Math.round(Number(minHeight) || 52));
  const maxH = Math.max(minH, Math.round(Number(maxHeight) || 220));
  const contentH = Math.max(minH, Math.ceil(Number(scrollHeight) || minH));
  let target;
  if (expanded) {
    const expH = Math.max(minH, Math.min(maxH, Math.round(Number(expandedHeight) || maxH)));
    target = Math.max(expH, Math.min(maxH, contentH));
  } else if (Number.isFinite(Number(manualHeight)) && Number(manualHeight) > 0) {
    target = Math.max(minH, Math.min(maxH, Math.round(Number(manualHeight))));
  } else {
    target = Math.max(minH, Math.min(maxH, contentH));
  }
  return {
    height: target,
    overflowY: contentH > target + 2 ? "auto" : "hidden",
  };
}

export function formatChatInputCounter(rawText, maxChars = MAX_CHAT_INPUT_CHARS) {
  const text = String(rawText ?? "");
  const chars = text.length;
  const lines = text ? text.split(/\r?\n/).length : 0;
  const overLimit = chars > maxChars;
  const warnLimit = Math.floor(maxChars * 0.75);
  const visible = chars >= 120 || lines >= 4 || overLimit;
  let label = "";
  if (overLimit) {
    label = `超出 ${chars.toLocaleString()} / ${maxChars.toLocaleString()} 字`;
  } else if (chars > warnLimit) {
    label = `${chars.toLocaleString()} / ${maxChars.toLocaleString()} 字`;
  } else if (lines >= 2) {
    label = `${chars.toLocaleString()} 字 · ${lines} 行`;
  } else {
    label = `${chars.toLocaleString()} 字`;
  }
  return {
    visible,
    chars,
    lines,
    overLimit,
    tone: overLimit ? "err" : chars > warnLimit ? "warn" : "normal",
    text: label,
  };
}

export function shouldCollapseLongUserMessage(rawText) {
  const text = String(rawText ?? "");
  if (!text) return false;
  if (text.length > LONG_USER_MSG_CHAR_LIMIT) return true;
  return text.split(/\r?\n/).length > LONG_USER_MSG_LINE_LIMIT;
}

export function shouldSendChatOnKeydown({
  key = "",
  shiftKey = false,
  ctrlKey = false,
  metaKey = false,
  isComposing = false,
  expanded = false,
} = {}) {
  if (key !== "Enter" || isComposing) return false;
  if (ctrlKey || metaKey) return true;
  if (expanded) return false;
  return !shiftKey;
}

export function isChatImageFile(file) {
  if (!file || typeof file !== "object") return false;
  const mime = String(file.type || "").trim();
  if (CHAT_IMAGE_MIME_RE.test(mime)) return true;
  const name = String(file.name || "").trim();
  return CHAT_IMAGE_EXT_RE.test(name);
}

export function formatAttachmentBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function extFromChatMime(mime) {
  const m = String(mime || "").toLowerCase();
  if (m === "image/jpeg" || m === "image/jpg") return ".jpg";
  if (m === "image/webp") return ".webp";
  if (m === "image/gif") return ".gif";
  if (m === "image/png") return ".png";
  if (m === "application/pdf") return ".pdf";
  if (m === "text/plain") return ".txt";
  if (m === "text/csv") return ".csv";
  if (m === "application/json") return ".json";
  return "";
}

function splitNameExt(name) {
  const idx = name.lastIndexOf(".");
  if (idx <= 0 || idx === name.length - 1 || name.length - idx > 10) {
    return { stem: name, ext: "" };
  }
  return { stem: name.slice(0, idx), ext: name.slice(idx) };
}

export function buildChatUploadFilename(file, { now = new Date(), existingNames = null } = {}) {
  const rawName = String(file?.name || "")
    .replace(/^.*[/\\]/, "")
    .replace(/[\x00-\x1f\x7f]+/g, "")
    .trim();
  const mime = String(file?.type || "").trim().toLowerCase();
  let baseName = rawName;
  if (!baseName || GENERIC_PASTE_NAME_RE.test(baseName)) {
    const d = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
    const pad = (v) => String(v).padStart(2, "0");
    const stamp =
      `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
      `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    const ext = extFromChatMime(mime) || splitNameExt(rawName).ext || (isChatImageFile(file) ? ".png" : ".bin");
    baseName = `paste-${stamp}${ext}`;
  }
  baseName = baseName.replace(/[/\\]+/g, "_").slice(0, 160);
  if (!baseName || baseName === "." || baseName === "..") {
    baseName = `attachment-${Date.now()}.bin`;
  }
  if (!existingNames || typeof existingNames.has !== "function") return baseName;
  const lowerHas = (candidate) => existingNames.has(candidate.toLowerCase());
  if (!lowerHas(baseName)) return baseName;
  const { stem, ext } = splitNameExt(baseName);
  for (let idx = 2; idx < 1000; idx += 1) {
    const candidate = `${stem}-${idx}${ext}`;
    if (!lowerHas(candidate)) return candidate;
  }
  return `${stem}-${Date.now()}${ext}`;
}

export function extractClipboardFiles(clipboardData) {
  if (!clipboardData) return [];
  const out = [];
  const items = clipboardData.items ? Array.from(clipboardData.items) : [];
  for (const item of items) {
    if (item && item.kind === "file" && typeof item.getAsFile === "function") {
      const f = item.getAsFile();
      if (f) out.push(f);
    }
  }
  if (out.length === 0 && clipboardData.files) {
    for (const f of Array.from(clipboardData.files)) {
      if (f) out.push(f);
    }
  }
  return out;
}

export function shouldAutoResumeChatOnControl({
  prevUserControl = false,
  event = null,
  awaitingReturn = false,
  busy = false,
  lifecyclePhase = "running",
} = {}) {
  if (lifecyclePhase !== "running" || busy || !event || event.userControl !== false) return false;
  if (event.autoReturned === true || event.autoTakeover === true) return false;
  const transitionedFromUser = prevUserControl === true || event.previousOwner === "user";
  if (!transitionedFromUser) return false;
  const resumedSelf = Array.isArray(event.resumedInteractiveWaiters) && event.resumedInteractiveWaiters.includes("chat");
  return Boolean(awaitingReturn || resumedSelf);
}

export function createChatController({
  withTicket,
  showToast,
  getLifecyclePhase,
  onReturnToAgent,
  onConfigChange,
  onConfigSaved,
  onCloudLinkOpened,
  onOpenWorkspacePath,
  onPreviewWorkspaceFile,
} = {}) {
  const paneChatEl = document.getElementById("drawerPaneChat");
  const quickProviderEl = document.getElementById("chatQuickProvider");
  const modelBadgeEl = document.getElementById("chatModelBadge");
  const configToggleBtn = document.getElementById("chatConfigToggleBtn");
  const clearBtn = document.getElementById("chatClearBtn");

  // Searchable quick model picker popover
  const modelPickerEl = document.getElementById("chatModelPicker");
  const modelSearchInput = document.getElementById("chatModelSearchInput");
  const modelRefreshBtn = document.getElementById("chatModelRefreshBtn");
  const modelMetaEl = document.getElementById("chatModelMeta");
  const modelListEl = document.getElementById("chatModelList");
  const modelManualInput = document.getElementById("chatModelManualInput");
  const modelManualApplyBtn = document.getElementById("chatModelManualApplyBtn");

  // Collapsible config panel
  const configPanel = document.getElementById("chatConfigPanel");
  const savedProfilesWrapEl = document.getElementById("chatSavedProfilesWrap");
  const cfgProviderEl = document.getElementById("chatCfgProvider");
  const cfgLabelFieldEl = document.getElementById("chatCfgLabelField");
  const cfgLabelEl = document.getElementById("chatCfgLabel");
  const cfgBaseUrlEl = document.getElementById("chatCfgBaseUrl");
  const cfgModelEl = document.getElementById("chatCfgModel");
  const cfgModelHintEl = document.getElementById("chatCfgModelHint");
  const cfgVisionModelEl = document.getElementById("chatCfgVisionModel");
  const cfgApiKeyEl = document.getElementById("chatCfgApiKey");
  const cfgKeyStatusEl = document.getElementById("chatCfgKeyStatus");
  const cfgPersistRadios = Array.from(document.querySelectorAll('input[name="chatPersistMode"]'));
  const cfgCnbPersistOptions = Array.from(document.querySelectorAll('[data-cnb-persist-option="1"]'));
  const cfgPersistHostBadge = document.getElementById("chatPersistHostBadge");
  const cfgSecretTargets = document.getElementById("chatCfgSecretTargets");
  const cfgSecretsRepoEl = document.getElementById("chatCfgSecretsRepo");
  const cfgSecretsFileEl = document.getElementById("chatCfgSecretsFile");
  const cfgPersistHintEl = document.getElementById("chatCfgPersistHint");
  const cfgProbeBtn = document.getElementById("chatCfgProbeBtn");
  const screenHintEl = document.getElementById("chatScreenHint");
  const cfgSaveBtn = document.getElementById("chatCfgSaveBtn");
  const cfgClearOverrideBtn = document.getElementById("chatCfgClearOverrideBtn");
  const cfgFeedbackEl = document.getElementById("chatCfgFeedback");

  // Messages, compact live running pill & composer
  const messagesEl = document.getElementById("chatMessages");
  const handoffNoticeEl = document.getElementById("chatHandoffNotice");
  const handoffReturnBtn = document.getElementById("chatHandoffReturnBtn");
  const runPillEl = document.getElementById("chatRunPill");
  const runStatusEl = document.getElementById("chatRunStatus");
  const runTimerEl = document.getElementById("chatRunTimer");
  const runStopBtn = document.getElementById("chatRunStopBtn");
  const composerEl = document.getElementById("chatComposer");
  const composerResizerEl = document.getElementById("chatComposerResizer");
  const pendingAttachmentsEl = document.getElementById("chatPendingAttachments");
  const attachBtn = document.getElementById("chatAttachBtn");
  const fileInputEl = document.getElementById("chatFileInput");
  const inputEl = document.getElementById("chatInput");
  const attachScreenEl = document.getElementById("chatAttachScreen");
  const expandBtn = document.getElementById("chatExpandBtn");
  const charCounterEl = document.getElementById("chatCharCounter");
  const sendBtn = document.getElementById("chatSendBtn");
  const stopBtn = document.getElementById("chatStopBtn");

  let configState = null;
  let hostRuntimeMode = "cloud";
  let hostPersistPolicy = "default";
  let configRefreshSeq = 0;
  let configOpen = false;
  let pendingDeleteProfileId = "";
  let pendingDeleteTimer = null;
  let clearOverrideArmed = false;
  let clearOverrideTimer = null;
  let modelPickerOpen = false;
  let modelsLoading = false;
  let modelsApplying = false;
  let modelsFetchSeq = 0;
  let modelsState = {
    provider: "",
    live: false,
    models: [],
    fallbackReason: "",
    loaded: false,
  };
  let loadedOnce = false;
  let busy = false;
  let uploadingAttachments = false;
  let composerExpanded = false;
  let manualInputHeight = null;
  let inputOverLimit = false;
  let awaitingReturn = false;
  let awaitingReturnRevision = null;
  let streamAbortController = null;
  let userStoppedActiveRun = false;
  let runStartedAt = 0;
  let runTimerHandle = null;
  let activeRunPhase = "thinking";
  let activeRunStep = null;
  let activeRunProgress = null;
  let messages = [];
  let pendingAttachments = [];
  let pendingSeq = 0;
  let chatDragDepth = 0;
  const expandedUserMsgIds = new Set();

  function updateRunPillUi() {
    if (!runPillEl) return;
    runPillEl.hidden = !busy;
    if (!busy) return;
    const text = formatLiveRunPillText({
      phase: activeRunPhase,
      step: activeRunStep,
      progress: activeRunProgress,
    });
    if (runStatusEl) {
      runStatusEl.textContent = text;
      runStatusEl.title = text;
    }
    if (runTimerEl) {
      runTimerEl.textContent = formatElapsedTimer(Date.now() - runStartedAt);
    }
  }

  function startRunPill() {
    runStartedAt = Date.now();
    activeRunPhase = "thinking";
    activeRunStep = null;
    activeRunProgress = null;
    if (runTimerHandle) clearInterval(runTimerHandle);
    updateRunPillUi();
    runTimerHandle = setInterval(() => {
      if (!busy) {
        stopRunPill();
        return;
      }
      updateRunPillUi();
    }, 500);
  }

  function stopRunPill() {
    if (runTimerHandle) {
      clearInterval(runTimerHandle);
      runTimerHandle = null;
    }
    activeRunPhase = "thinking";
    activeRunStep = null;
    activeRunProgress = null;
    if (runPillEl) runPillEl.hidden = true;
  }

  function findProviderSpec(providerId) {
    return (configState?.providers || []).find((p) => p.id === providerId) || null;
  }

  function getSelectedPersistMode() {
    const checked = cfgPersistRadios.find((r) => r.checked);
    return checked ? checked.value : "memory";
  }

  function setSelectedPersistMode(mode) {
    for (const r of cfgPersistRadios) {
      r.checked = r.value === mode;
    }
    syncSecretTargetInputs();
  }

  function syncSecretTargetInputs() {
    const mode = getSelectedPersistMode();
    const caps = configState?.persistenceCapabilities || {};
    const memoryOnly = Boolean(caps.persistPolicy === "memory-only" || caps.managedByHost || hostPersistPolicy === "memory-only");
    if (cfgSecretTargets) {
      cfgSecretTargets.hidden = mode === "memory" || !caps.canPersistCnb || memoryOnly;
    }
    if (mode === "independent" && caps.canPersistCnb) {
      if (cfgSecretsRepoEl && !cfgSecretsRepoEl.dataset.userEdited) {
        cfgSecretsRepoEl.value = caps.defaultIndependentRepo || "";
      }
      if (cfgSecretsFileEl && !cfgSecretsFileEl.dataset.userEdited) {
        cfgSecretsFileEl.value = caps.defaultIndependentFile || "";
      }
    } else if (mode === "shared" && caps.canPersistCnb) {
      if (cfgSecretsRepoEl && !cfgSecretsRepoEl.dataset.userEdited) {
        cfgSecretsRepoEl.value = caps.defaultSharedRepo || "";
      }
      if (cfgSecretsFileEl && !cfgSecretsFileEl.dataset.userEdited) {
        cfgSecretsFileEl.value = caps.defaultSharedFile || "";
      }
    }
  }

  function setConfigOpen(open) {
    configOpen = Boolean(open);
    if (configOpen && modelPickerOpen) setModelPickerOpen(false);
    if (configPanel) configPanel.hidden = !configOpen;
    if (configToggleBtn) configToggleBtn.classList.toggle("primary", configOpen);
  }

  function renderModelPickerList() {
    if (!modelListEl) return;
    if (modelMetaEl) {
      modelMetaEl.textContent = "";
      const srcBadge = document.createElement("span");
      if (modelsLoading) {
        srcBadge.className = "chat-mp-source";
        srcBadge.textContent = "加载中…";
      } else if (modelsState.live) {
        srcBadge.className = "chat-mp-source live";
        srcBadge.textContent = "实时 /v1/models";
      } else {
        srcBadge.className = "chat-mp-source fallback";
        srcBadge.textContent = "预设推荐";
        if (modelsState.fallbackReason) {
          srcBadge.title = `回退原因：${modelsState.fallbackReason}`;
        }
      }
      modelMetaEl.appendChild(srcBadge);

      const filteredCount = filterChatModels(modelsState.models, modelSearchInput?.value || "").length;
      const countSpan = document.createElement("span");
      countSpan.textContent = modelsLoading
        ? "正在拉取模型列表…"
        : `${filteredCount}/${modelsState.models.length} 个模型`;
      if (!modelsLoading && modelsState.filteredOutCount) countSpan.textContent += ` · 已过滤 ${modelsState.filteredOutCount} 个专用模型`;
      modelMetaEl.appendChild(countSpan);
    }

    modelListEl.textContent = "";
    if (modelsLoading && modelsState.models.length === 0) {
      const empty = document.createElement("div");
      empty.className = "chat-mp-empty";
      empty.textContent = "正在从上游获取可用模型列表…";
      modelListEl.appendChild(empty);
      return;
    }

    const query = modelSearchInput?.value || "";
    const filtered = filterChatModels(modelsState.models, query);
    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "chat-mp-empty";
      empty.textContent = query.trim()
        ? "无匹配模型，可在下方直接输入自定义模型 ID 回车应用"
        : "暂无候选模型，可在下方手动输入模型 ID";
      modelListEl.appendChild(empty);
      return;
    }

    const activeModel = String(configState?.model || "").trim();
    const groups = { recommended: "推荐 · 桌面全能", text_only: "仅文本（不可看图）", other: "其他（未验证）" };
    let previousTier = "";
    for (const modelId of filtered) {
      const capability = modelsState.capabilities?.get(modelId);
      const tier = capability?.tier || "other";
      if (tier !== previousTier) {
        const heading = document.createElement("div");
        heading.className = "chat-mp-group";
        heading.setAttribute("role", "presentation");
        heading.textContent = groups[tier];
        modelListEl.appendChild(heading);
        previousTier = tier;
      }
      const isCurrent = Boolean(activeModel && modelId === activeModel);
      const itemBtn = document.createElement("button");
      itemBtn.type = "button";
      itemBtn.setAttribute("role", "option");
      itemBtn.setAttribute("aria-selected", isCurrent ? "true" : "false");
      itemBtn.className = `chat-mp-item${isCurrent ? " active" : ""}`;
      itemBtn.disabled = modelsApplying;

      const idSpan = document.createElement("span");
      idSpan.className = "chat-mp-item-id";
      idSpan.textContent = modelId;
      idSpan.title = modelId;
      itemBtn.appendChild(idSpan);
      const badge = document.createElement("span");
      badge.className = `chat-mp-source ${tier === "recommended" ? "live" : tier === "text_only" ? "fallback" : ""}`;
      badge.textContent = capability?.badge || "未验证";
      itemBtn.appendChild(badge);

      if (isCurrent) {
        const chk = document.createElement("span");
        chk.className = "chat-mp-item-check";
        chk.textContent = "✓";
        chk.setAttribute("aria-hidden", "true");
        itemBtn.appendChild(chk);
      }

      itemBtn.addEventListener("click", () => {
        void applyQuickModel(modelId);
      });
      modelListEl.appendChild(itemBtn);
    }
  }

  async function loadAvailableModels({ refresh = false } = {}) {
    if (!modelPickerEl) return;
    const targetProvider = configState?.provider || "";
    const seq = ++modelsFetchSeq;
    modelsLoading = true;
    if (modelRefreshBtn) modelRefreshBtn.disabled = true;
    renderModelPickerList();
    try {
      const params = new URLSearchParams();
      if (targetProvider) params.set("provider", targetProvider);
      if (refresh) params.set("refresh", "1");
      const q = params.toString();
      const res = await fetch(withTicket(`./chat/models${q ? `?${q}` : ""}`), { cache: "no-store" });
      const data = await res.json().catch(() => null);
      if (seq !== modelsFetchSeq) return;
      if (res.ok && data?.ok && Array.isArray(data.models)) {
        modelsState = {
          provider: data.provider || targetProvider,
          live: Boolean(data.live),
          models: Array.isArray(data.items) ? data.items.map((item) => item.id) : data.models,
          capabilities: new Map((data.items || []).map((item) => [item.id, item])),
          filteredOutCount: data.filteredOutCount || 0,
          fallbackReason: String(data.fallbackReason || ""),
          loaded: true,
        };
      } else {
        const spec = findProviderSpec(targetProvider);
        const fallback = [];
        if (configState?.model) fallback.push(configState.model);
        for (const m of spec?.suggestedModels || []) {
          if (!fallback.includes(m)) fallback.push(m);
        }
        modelsState = {
          provider: targetProvider,
          live: false,
          models: fallback,
          fallbackReason: data?.error || `HTTP ${res.status}`,
          loaded: true,
        };
      }
    } catch (err) {
      if (seq !== modelsFetchSeq) return;
      const spec = findProviderSpec(targetProvider);
      const fallback = [];
      if (configState?.model) fallback.push(configState.model);
      for (const m of spec?.suggestedModels || []) {
        if (!fallback.includes(m)) fallback.push(m);
      }
      modelsState = {
        provider: targetProvider,
        live: false,
        models: fallback,
        fallbackReason: err instanceof Error ? err.message : "network_error",
        loaded: true,
      };
    } finally {
      if (seq === modelsFetchSeq) {
        modelsLoading = false;
        if (modelRefreshBtn) modelRefreshBtn.disabled = false;
        renderModelPickerList();
      }
    }
  }

  async function applyQuickModel(rawModelId) {
    const modelId = String(rawModelId || "").trim();
    if (!modelId) {
      showToast?.("请输入有效的模型 ID", 1600);
      modelManualInput?.focus({ preventScroll: true });
      return;
    }
    if (modelsApplying) return;
    modelsApplying = true;
    if (modelManualApplyBtn) modelManualApplyBtn.disabled = true;
    renderModelPickerList();
    try {
      const res = await fetch(withTicket("./chat/config"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: modelId, persistMode: "memory" }),
      });
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || data?.ok === false) {
        showToast?.(`切换模型失败：${data?.error || `HTTP ${res.status}`}`, 2400);
        return;
      }
      configRefreshSeq += 1;
      configState = data.config;
      if (!modelsState.live) modelsState.loaded = false;
      syncConfigUi({ saved: true });
      setModelPickerOpen(false);
      showToast?.(`已切换对话模型：${configState.model || modelId}`, 1800);
      renderMessages({ scrollToBottom: false });
    } catch (err) {
      showToast?.(`切换模型失败：${err instanceof Error ? err.message : String(err)}`, 2200);
    } finally {
      modelsApplying = false;
      if (modelManualApplyBtn) modelManualApplyBtn.disabled = false;
      if (modelPickerOpen) renderModelPickerList();
    }
  }

  function setModelPickerOpen(open) {
    if (!modelPickerEl) return;
    const next = Boolean(open);
    if (next && configOpen) setConfigOpen(false);
    modelPickerOpen = next;
    modelPickerEl.hidden = !modelPickerOpen;
    modelBadgeEl?.setAttribute("aria-expanded", modelPickerOpen ? "true" : "false");
    if (modelPickerOpen) {
      if (modelSearchInput) modelSearchInput.value = "";
      if (modelManualInput) modelManualInput.value = "";
      const activeProv = configState?.provider || "";
      if (!modelsState.loaded || modelsState.provider !== activeProv) {
        modelsState = { provider: activeProv, live: false, models: [], fallbackReason: "", loaded: false };
      }
      renderModelPickerList();
      void loadAvailableModels({ refresh: false });
      modelSearchInput?.focus({ preventScroll: true });
    }
  }

  function populateProviderSelects() {
    const providers = configState?.providers || [];
    const savedProfiles = Array.isArray(configState?.savedProfiles) ? configState.savedProfiles : [];

    // 1. Top quick-switch dropdown (#chatQuickProvider):
    //    Strictly realtime config-driven — show ONLY usable/configured models & providers
    //    (plus CNB unavailable status note when off-CNB, and "+ 添加模型提供商…" entry).
    if (quickProviderEl) {
      quickProviderEl.textContent = "";
      const renderedOpts = [];
      const addOpt = (value, text, { disabled = false } = {}) => {
        const opt = document.createElement("option");
        opt.value = value;
        opt.textContent = text;
        opt.disabled = Boolean(disabled);
        quickProviderEl.appendChild(opt);
        renderedOpts.push(opt);
      };

      const cnbSpec = providers.find((p) => p.pipelineManaged);
      if (cnbSpec) {
        addOpt(
          cnbSpec.id,
          cnbSpec.available ? "CNB 内置 AI · 免费 AI Credits ✓" : "CNB 内置 AI · 仅 CNB 流水线可用",
          { disabled: !cnbSpec.available },
        );
      }

      const savedProviderIds = new Set();
      for (const sp of savedProfiles) {
        if (!sp || !sp.id) continue;
        savedProviderIds.add(sp.provider);
        const modelTag = sp.model ? ` · ${sp.model}` : "";
        addOpt(`profile:${sp.id}`, `${sp.label || sp.provider}${modelTag} ✓`);
      }

      for (const p of providers) {
        if (p.pipelineManaged) continue;
        const isActiveSingle = configState?.provider === p.id && !configState?.activeProfileId && configState?.configured;
        const usableEnvOrKey = Boolean(p.keyConfigured || p.detectedInEnv);
        if (!usableEnvOrKey && !isActiveSingle) continue;
        if (savedProviderIds.has(p.id) && !p.detectedInEnv) continue;
        const badge = p.keyConfigured ? " ✓" : p.detectedInEnv ? " (环境)" : "";
        addOpt(p.id, `${p.shortLabel} · ${p.regionHint}${badge}`);
      }

      const hasAnyUsable = renderedOpts.some((o) => !o.disabled);
      if (!hasAnyUsable) {
        addOpt("", "暂无可用对话模型（请添加）", { disabled: true });
      }
      addOpt("__add_provider__", "＋ 新增 / 添加模型提供商…");

      const activeSavedValue = configState?.activeProfileId ? `profile:${configState.activeProfileId}` : "";
      if (activeSavedValue && renderedOpts.some((o) => o.value === activeSavedValue)) {
        quickProviderEl.value = activeSavedValue;
      } else if (configState?.provider && renderedOpts.some((o) => o.value === configState.provider && !o.disabled)) {
        quickProviderEl.value = configState.provider;
      } else {
        const firstEnabled = renderedOpts.find((o) => !o.disabled && o.value !== "__add_provider__");
        quickProviderEl.value = firstEnabled ? firstEnabled.value : "__add_provider__";
      }
    }

    // 2. Config panel template dropdown (#chatCfgProvider):
    //    Always lists ALL provider templates so user can add any vendor or Custom OpenAI-compatible host.
    if (cfgProviderEl) {
      cfgProviderEl.textContent = "";
      const renderedOpts = [];
      for (const p of providers) {
        const opt = document.createElement("option");
        opt.value = p.id;
        const badge = p.keyConfigured ? " ✓" : p.detectedInEnv ? " (环境)" : "";
        opt.disabled = Boolean(p.pipelineManaged && !p.available);
        opt.textContent = p.pipelineManaged
          ? `CNB 内置 AI · ${p.available ? "免费 AI Credits ✓" : "仅 CNB 流水线可用"}`
          : `${p.shortLabel} · ${p.regionHint}${badge}`;
        cfgProviderEl.appendChild(opt);
        renderedOpts.push(opt);
      }
      if (configState?.provider && renderedOpts.some((o) => o.value === configState.provider)) {
        cfgProviderEl.value = configState.provider;
      } else {
        const firstEnabled = renderedOpts.find((o) => !o.disabled);
        if (firstEnabled) cfgProviderEl.value = firstEnabled.value;
      }
    }
  }

  function renderSavedProfilesList() {
    if (!savedProfilesWrapEl) return;
    const savedProfiles = Array.isArray(configState?.savedProfiles) ? configState.savedProfiles : [];
    const cnbSpec = (configState?.providers || []).find((p) => p.pipelineManaged && p.available);
    savedProfilesWrapEl.textContent = "";
    if (savedProfiles.length === 0 && !cnbSpec) {
      savedProfilesWrapEl.hidden = true;
      return;
    }
    savedProfilesWrapEl.hidden = false;

    const head = document.createElement("div");
    head.className = "chat-saved-head";
    const headTitle = document.createElement("span");
    headTitle.textContent = `当前可用模型（${savedProfiles.length + (cnbSpec ? 1 : 0)}）`;
    head.appendChild(headTitle);
    const addNewBtn = document.createElement("button");
    addNewBtn.type = "button";
    addNewBtn.className = "drawer-btn mini";
    addNewBtn.textContent = "+ 新增自定义";
    addNewBtn.addEventListener("click", () => {
      if (cfgProviderEl) cfgProviderEl.value = "custom";
      fillConfigFormFromProvider("custom", { preserveCurrent: false });
      if (cfgLabelEl) cfgLabelEl.value = "";
      if (cfgBaseUrlEl) cfgBaseUrlEl.focus?.({ preventScroll: true });
    });
    head.appendChild(addNewBtn);
    savedProfilesWrapEl.appendChild(head);

    if (cnbSpec) {
      const isAct = configState?.provider === "cnb";
      const row = document.createElement("div");
      row.className = `chat-saved-item${isAct ? " active" : ""}`;
      const main = document.createElement("div");
      main.className = "chat-saved-main";
      const tEl = document.createElement("div");
      tEl.className = "chat-saved-title";
      tEl.textContent = "CNB 内置 AI · hy4-flash";
      const sEl = document.createElement("div");
      sEl.className = "chat-saved-sub";
      sEl.textContent = "免费 AI Credits · CNB 流水线自动鉴权";
      main.appendChild(tEl);
      main.appendChild(sEl);
      row.appendChild(main);
      const act = document.createElement("div");
      act.className = "chat-saved-actions";
      if (isAct) {
        const pill = document.createElement("span");
        pill.className = "drawer-pill ok";
        pill.textContent = "使用中";
        act.appendChild(pill);
      } else {
        const useBtn = document.createElement("button");
        useBtn.type = "button";
        useBtn.className = "drawer-btn mini primary";
        useBtn.textContent = "切换";
        useBtn.addEventListener("click", () => void switchToProviderOrProfile({ provider: "cnb" }));
        act.appendChild(useBtn);
      }
      row.appendChild(act);
      savedProfilesWrapEl.appendChild(row);
    }

    for (const sp of savedProfiles) {
      const row = document.createElement("div");
      row.className = `chat-saved-item${sp.active ? " active" : ""}`;
      const main = document.createElement("div");
      main.className = "chat-saved-main";
      const tEl = document.createElement("div");
      tEl.className = "chat-saved-title";
      tEl.textContent = `${sp.label || sp.provider}${sp.model ? ` · ${sp.model}` : ""}`;
      const sEl = document.createElement("div");
      sEl.className = "chat-saved-sub";
      sEl.textContent = `${sp.baseUrl || sp.provider}${sp.apiKeyMask ? ` · ${sp.apiKeyMask}` : ""}`;
      main.appendChild(tEl);
      main.appendChild(sEl);
      row.appendChild(main);

      const act = document.createElement("div");
      act.className = "chat-saved-actions";
      if (sp.active) {
        const pill = document.createElement("span");
        pill.className = "drawer-pill ok";
        pill.textContent = "使用中";
        act.appendChild(pill);
      } else {
        const useBtn = document.createElement("button");
        useBtn.type = "button";
        useBtn.className = "drawer-btn mini primary";
        useBtn.textContent = "切换";
        useBtn.addEventListener("click", () => void switchToProviderOrProfile({ switchProfileId: sp.id }));
        act.appendChild(useBtn);
      }
      const isArmedDel = pendingDeleteProfileId === sp.id;
      if (isArmedDel) {
        const confirmDelBtn = document.createElement("button");
        confirmDelBtn.type = "button";
        confirmDelBtn.className = "drawer-btn mini danger";
        confirmDelBtn.textContent = "确认删除";
        confirmDelBtn.title = "第 2 步：再次点击确认移除该模型";
        confirmDelBtn.addEventListener("click", () => {
          clearPendingDeleteArm();
          void deleteSavedProfile(sp.id);
        });
        const cancelDelBtn = document.createElement("button");
        cancelDelBtn.type = "button";
        cancelDelBtn.className = "drawer-btn mini";
        cancelDelBtn.textContent = "取消";
        cancelDelBtn.addEventListener("click", () => {
          clearPendingDeleteArm();
          renderSavedProfiles();
        });
        act.appendChild(confirmDelBtn);
        act.appendChild(cancelDelBtn);
      } else {
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "drawer-btn mini danger";
        delBtn.textContent = "删";
        delBtn.title = "移除该模型配置（需二次确认）";
        delBtn.addEventListener("click", () => armPendingDeleteProfile(sp.id));
        act.appendChild(delBtn);
      }
      row.appendChild(act);
      savedProfilesWrapEl.appendChild(row);
    }
  }

  function clearPendingDeleteArm() {
    pendingDeleteProfileId = "";
    if (pendingDeleteTimer) {
      clearTimeout(pendingDeleteTimer);
      pendingDeleteTimer = null;
    }
  }

  function armPendingDeleteProfile(profileId) {
    clearPendingDeleteArm();
    pendingDeleteProfileId = String(profileId || "");
    renderSavedProfiles();
    pendingDeleteTimer = setTimeout(() => {
      pendingDeleteProfileId = "";
      pendingDeleteTimer = null;
      renderSavedProfiles();
    }, 5000);
  }

  function resetClearOverrideArm() {
    clearOverrideArmed = false;
    if (clearOverrideTimer) {
      clearTimeout(clearOverrideTimer);
      clearOverrideTimer = null;
    }
    if (cfgClearOverrideBtn) cfgClearOverrideBtn.textContent = "清除内存覆盖";
  }

  async function switchToProviderOrProfile(body) {
    try {
      const res = await fetch(withTicket("./chat/config"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, persistMode: "memory" }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.ok) {
        configRefreshSeq += 1;
        configState = data.config;
        modelsState.loaded = false;
        syncConfigUi({ saved: true });
        showToast?.(`已切换对话模型为 ${configState.providerLabel} (${configState.model})`, 1800);
        return true;
      }
      showToast?.(data?.error || "切换模型失败", 2200);
    } catch (err) {
      showToast?.(err instanceof Error ? err.message : "切换模型失败", 2200);
    }
    return false;
  }

  async function deleteSavedProfile(profileId) {
    try {
      const res = await fetch(withTicket("./chat/config"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deleteProfileId: profileId }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.ok) {
        configRefreshSeq += 1;
        configState = data.config;
        modelsState.loaded = false;
        syncConfigUi({ saved: true });
        showToast?.("已移除该模型提供商", 1800);
      }
    } catch {}
  }

  function fillConfigFormFromProvider(providerId, { preserveCurrent = false } = {}) {
    const spec = findProviderSpec(providerId);
    const managed = Boolean(spec?.pipelineManaged);
    const sameAsActive = preserveCurrent && configState && configState.provider === providerId;
    if (cfgLabelFieldEl) cfgLabelFieldEl.hidden = managed;
    if (cfgLabelEl) {
      cfgLabelEl.value = sameAsActive && !managed ? (configState.providerLabel || "") : "";
    }
    if (cfgBaseUrlEl) {
      cfgBaseUrlEl.value = sameAsActive ? configState.baseUrl || "" : spec?.defaultBaseUrl || "";
      cfgBaseUrlEl.disabled = managed;
      cfgBaseUrlEl.placeholder = managed ? "由当前 CNB 仓库自动推导" : spec?.defaultBaseUrl || "https://your-openai-compatible-host/v1";
    }
    if (cfgModelEl) {
      cfgModelEl.value = sameAsActive ? configState.model || "" : spec?.defaultModel || "";
      cfgModelEl.placeholder = spec?.modelHint || spec?.defaultModel || "输入模型名称 / 接入点 ID";
    }
    if (cfgModelHintEl) {
      cfgModelHintEl.textContent = spec?.modelHint || (spec?.suggestedModels?.length ? `推荐：${spec.suggestedModels.join(" / ")}` : "");
    }
    if (cfgVisionModelEl) {
      cfgVisionModelEl.value = sameAsActive ? configState.visionModel || "" : spec?.defaultVisionModel || "";
      cfgVisionModelEl.placeholder = spec?.defaultVisionModel || "可选：附带截图时使用的视觉模型";
    }
    const authHint = "CNB 流水线自动鉴权，无需填写密钥";
    if (cfgApiKeyEl) {
      cfgApiKeyEl.value = "";
      cfgApiKeyEl.disabled = managed;
      cfgApiKeyEl.placeholder = managed ? authHint : "输入新 Key（留空保留已有 Key）";
    }
    if (cfgKeyStatusEl) {
      if (managed) {
        cfgKeyStatusEl.textContent = spec.available
          ? `${authHint}。接口地址由当前 CNB 仓库自动推导，使用 CNB 组织每月免费 AI Credits。`
          : "CNB 内置 AI 仅在 CNB 流水线中可用，请切换供应商。";
      } else if (sameAsActive && configState?.apiKeyMask) {
        const srcText =
          configState.keySource === "memory"
            ? "本次内存"
            : configState.keySource === "chat_env"
              ? "独立 Chat Secret"
              : configState.sourceDetail || "外部环境变量";
        cfgKeyStatusEl.textContent = `已配置 (${configState.apiKeyMask} · 来源: ${srcText})，留空保存将保留现有 Key`;
      } else if (spec?.detectedInEnv) {
        cfgKeyStatusEl.textContent = "已从环境检测到该供应商通用 Key，留空保存将直接复用";
      } else if (spec && !spec.apiKeyRequired) {
        cfgKeyStatusEl.textContent = "可选：本地或无需鉴权的 OpenAI 兼容接口可留空";
      } else {
        cfgKeyStatusEl.textContent = "未配置 API Key（仅加密传输，界面永不回显明文）";
      }
    }
  }

  function syncConfigUi({ saved = false } = {}) {
    if (!configState) return;
    populateProviderSelects();
    renderSavedProfilesList();
    fillConfigFormFromProvider(configState.provider, { preserveCurrent: true });

    if (modelBadgeEl) {
      if (configState.configured) {
        const srcTag = configState.hasMemoryOverride ? "内存" : configState.source === "chat_env" ? "Chat Secret" : "环境";
        modelBadgeEl.textContent = `${configState.model} ▾`;
        const badge = configState.modelCapability?.badge || "未验证";
        modelBadgeEl.className = "drawer-pill ok chat-model-trigger";
        modelBadgeEl.title = `${configState.providerLabel} · ${badge} · ${srcTag} (${configState.baseUrl}) — 点击搜索或切换模型`;
      } else if (configState.needsModel) {
        modelBadgeEl.textContent = "请填模型 ID ▾";
        modelBadgeEl.className = "drawer-pill warn chat-model-trigger";
        modelBadgeEl.title = "点击选择或输入模型 ID";
      } else {
        modelBadgeEl.textContent = "未配置模型 ▾";
        modelBadgeEl.className = "drawer-pill warn chat-model-trigger";
        modelBadgeEl.title = "点击选择模型或展开右上角齿轮配置 API Key";
      }
      modelBadgeEl.setAttribute("aria-expanded", modelPickerOpen ? "true" : "false");
    }

    const caps = configState.persistenceCapabilities || {};
    const memoryOnly = Boolean(caps.persistPolicy === "memory-only" || caps.managedByHost || hostPersistPolicy === "memory-only");
    const canCnb = Boolean(caps.canPersistCnb) && !memoryOnly;
    for (const optEl of cfgCnbPersistOptions) {
      optEl.hidden = memoryOnly;
    }
    if (cfgPersistHostBadge) {
      cfgPersistHostBadge.hidden = !memoryOnly;
    }
    for (const r of cfgPersistRadios) {
      if (r.value === "independent" || r.value === "shared") {
        r.disabled = !canCnb;
      }
    }
    if (!canCnb && getSelectedPersistMode() !== "memory") {
      setSelectedPersistMode("memory");
    }
    if (cfgSecretsRepoEl) delete cfgSecretsRepoEl.dataset.userEdited;
    if (cfgSecretsFileEl) delete cfgSecretsFileEl.dataset.userEdited;
    syncSecretTargetInputs();

    if (cfgPersistHintEl) {
      if (memoryOnly) {
        cfgPersistHintEl.textContent = "由宿主内存托管 · 当前模型配置仅在运行内存中生效，不会写入任何云端仓库。";
        cfgPersistHintEl.className = "drawer-hint";
      } else if (canCnb) {
        cfgPersistHintEl.textContent =
          `CNB 持久化就绪（运行仓 ${caps.runtimeRepo}）：写入前强制校验目标仓为 private，绝不写入公开仓或 Release。`;
        cfgPersistHintEl.className = "drawer-hint";
      } else {
        cfgPersistHintEl.textContent = caps.reason || "当前环境仅支持内存生效。";
        cfgPersistHintEl.className = "drawer-hint warn-text";
      }
    }

    if (cfgClearOverrideBtn) {
      cfgClearOverrideBtn.hidden = !configState.hasMemoryOverride;
    }

    const screen = configState.screenCapability;
    const blocked = screen?.vision === false;
    let hint = "";
    if (screen?.tier === "excluded") hint = "该专用模型不支持桌面对话，请切换推荐模型。";
    else if (blocked) hint = "仅文本模型，不支持画面截图。请在配置中指定视觉模型。";
    else if (screen?.tier === "other") hint = "截图能力未验证，请先确认模型支持图片。";
    else if (configState.visionModel && configState.visionModel !== configState.model) {
      hint = `附带截图时将使用 ${configState.visionModel}`;
    }
    if (attachScreenEl) {
      attachScreenEl.disabled = blocked;
      if (blocked) attachScreenEl.checked = false;
      attachScreenEl.title = hint;
    }
    if (screenHintEl) {
      screenHintEl.hidden = !hint || !configState.configured;
      screenHintEl.textContent = hint;
      screenHintEl.className = blocked ? "drawer-hint warn-text" : "drawer-hint";
    }

    onConfigChange?.(configState);
    if (saved && onConfigSaved) {
      // A separate voice refresh must not turn a successful save into an error.
      const snapshot = configState;
      Promise.resolve().then(() => onConfigSaved(snapshot)).catch(() => {});
    }
  }

  function syncChatComposerLayout() {
    if (!inputEl) return;
    const val = String(inputEl.value || "");
    const counter = formatChatInputCounter(val, MAX_CHAT_INPUT_CHARS);
    inputOverLimit = counter.overLimit;
    if (charCounterEl) {
      charCounterEl.hidden = !counter.visible;
      charCounterEl.textContent = counter.text;
      charCounterEl.className = `chat-char-counter${counter.tone !== "normal" ? ` ${counter.tone}` : ""}`;
    }

    const wasNearBottom =
      messagesEl && messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 64;

    const paneH = paneChatEl?.clientHeight || 640;
    const normalMax = Math.max(120, Math.min(240, Math.round(paneH * 0.36)));
    const expandedMax = Math.max(220, Math.min(520, Math.round(paneH * 0.6)));
    const expandedBase = Math.max(180, Math.min(expandedMax, Math.round(paneH * 0.44)));

    if (inputEl.style) {
      inputEl.style.height = "auto";
      const measured = inputEl.scrollHeight || 52;
      const { height, overflowY } = computeChatInputHeight({
        scrollHeight: measured,
        minHeight: 52,
        maxHeight: composerExpanded ? expandedMax : normalMax,
        manualHeight: composerExpanded ? null : manualInputHeight,
        expanded: composerExpanded,
        expandedHeight: expandedBase,
      });
      inputEl.style.height = `${height}px`;
      inputEl.style.overflowY = overflowY;
    }

    if (wasNearBottom && messagesEl) {
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }
    syncBusyUi();
  }

  function setComposerExpanded(next) {
    composerExpanded = Boolean(next);
    if (composerExpanded) manualInputHeight = null;
    composerEl?.classList?.toggle?.("expanded", composerExpanded);
    if (expandBtn) {
      expandBtn.classList.toggle("active", composerExpanded);
      expandBtn.setAttribute("aria-pressed", composerExpanded ? "true" : "false");
      expandBtn.textContent = composerExpanded ? "⤡ 收起" : "⤢ 展开";
    }
    if (inputEl) {
      inputEl.placeholder = composerExpanded
        ? "长文本编辑模式：Enter 换行，Cmd/Ctrl+Enter 或点击「发送」发送…"
        : "用自然语言指挥云桌面… 支持粘贴截图或拖拽图片/文件 (Enter 发送，Shift+Enter 换行)";
    }
    syncChatComposerLayout();
    inputEl?.focus?.({ preventScroll: true });
  }

  function syncBusyUi() {
    const disabled = getLifecyclePhase?.() !== "running";
    const sendLocked = disabled || busy || uploadingAttachments;
    if (sendBtn) {
      sendBtn.hidden = busy;
      sendBtn.disabled = sendLocked || inputOverLimit;
      sendBtn.textContent = uploadingAttachments ? "上传中…" : composerExpanded ? "发送 ⌘↵" : "发送";
      sendBtn.title = composerExpanded ? "Cmd/Ctrl+Enter 发送" : "Enter 发送（Shift+Enter 换行）";
    }
    if (stopBtn) {
      stopBtn.hidden = !busy;
      stopBtn.disabled = !busy;
    }
    if (runStopBtn) runStopBtn.disabled = !busy;
    if (runPillEl) runPillEl.hidden = !busy;
    if (inputEl) inputEl.disabled = disabled || uploadingAttachments;
    if (attachBtn) {
      attachBtn.disabled = sendLocked;
      attachBtn.textContent =
        pendingAttachments.length > 0
          ? `📎 附件 (${pendingAttachments.length}/${MAX_PENDING_ATTACHMENTS})`
          : "📎 附件";
    }
    if (expandBtn) expandBtn.disabled = disabled || uploadingAttachments;
    if (clearBtn) clearBtn.disabled = disabled || uploadingAttachments;
  }

  function revokePendingPreview(item) {
    if (item?.previewUrl && typeof URL?.revokeObjectURL === "function") {
      try {
        URL.revokeObjectURL(item.previewUrl);
      } catch {}
    }
  }

  function clearPendingAttachments() {
    for (const item of pendingAttachments) revokePendingPreview(item);
    pendingAttachments = [];
    renderPendingAttachments();
    syncBusyUi();
  }

  function removePendingAttachment(id) {
    const idx = pendingAttachments.findIndex((item) => item.id === id);
    if (idx === -1) return;
    const [removed] = pendingAttachments.splice(idx, 1);
    revokePendingPreview(removed);
    renderPendingAttachments();
    syncBusyUi();
  }

  function renderPendingAttachments() {
    if (!pendingAttachmentsEl) return;
    pendingAttachmentsEl.textContent = "";
    pendingAttachmentsEl.hidden = pendingAttachments.length === 0;
    for (const item of pendingAttachments) {
      const chip = document.createElement("div");
      chip.className = "chat-att-chip";
      chip.setAttribute("role", "listitem");

      if (item.kind === "image" && item.previewUrl) {
        const img = document.createElement("img");
        img.className = "chat-att-thumb";
        img.src = item.previewUrl;
        img.alt = item.name;
        chip.appendChild(img);
      } else {
        const icon = document.createElement("span");
        icon.className = "chat-att-icon";
        icon.setAttribute("aria-hidden", "true");
        icon.textContent = item.kind === "image" ? "🖼️" : "📄";
        chip.appendChild(icon);
      }

      const info = document.createElement("div");
      info.className = "chat-att-info";
      const nameEl = document.createElement("span");
      nameEl.className = "chat-att-name";
      nameEl.textContent = item.name;
      nameEl.title = item.name;
      const metaEl = document.createElement("span");
      metaEl.className = "chat-att-meta";
      metaEl.textContent = `${item.kind === "image" ? "图片" : "文件"} · ${formatAttachmentBytes(item.size)}`;
      info.appendChild(nameEl);
      info.appendChild(metaEl);
      chip.appendChild(info);

      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = "chat-att-remove";
      rmBtn.title = `移除 ${item.name}`;
      rmBtn.setAttribute("aria-label", `移除 ${item.name}`);
      rmBtn.textContent = "✕";
      rmBtn.disabled = uploadingAttachments;
      rmBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!uploadingAttachments) removePendingAttachment(item.id);
      });
      chip.appendChild(rmBtn);

      pendingAttachmentsEl.appendChild(chip);
    }
  }

  function addPendingFiles(fileList, { source = "picker" } = {}) {
    if (getLifecyclePhase?.() !== "running") {
      showToast?.("云桌面未运行，暂时无法添加附件", 1800);
      return 0;
    }
    if (uploadingAttachments) {
      showToast?.("正在上传附件，请稍候", 1500);
      return 0;
    }
    const files = Array.from(fileList || []).filter((f) => f && typeof f.size === "number");
    if (files.length === 0) return 0;

    const existingNames = new Set(pendingAttachments.map((item) => item.name.toLowerCase()));
    let added = 0;
    let skippedCap = 0;
    let skippedSize = 0;

    for (const file of files) {
      if (pendingAttachments.length >= MAX_PENDING_ATTACHMENTS) {
        skippedCap += 1;
        continue;
      }
      if (file.size > MAX_ATTACHMENT_BYTES) {
        skippedSize += 1;
        continue;
      }
      const name = buildChatUploadFilename(file, { existingNames });
      existingNames.add(name.toLowerCase());
      const kind = isChatImageFile(file) ? "image" : "file";
      let previewUrl = "";
      if (kind === "image" && typeof URL?.createObjectURL === "function") {
        try {
          previewUrl = URL.createObjectURL(file);
        } catch {}
      }
      pendingSeq += 1;
      pendingAttachments.push({
        id: `att_${pendingSeq}_${Date.now()}`,
        file,
        name,
        size: file.size,
        mime: String(file.type || "").trim().toLowerCase(),
        kind,
        previewUrl,
      });
      added += 1;
    }

    if (added > 0) {
      renderPendingAttachments();
      syncBusyUi();
      if (source === "paste") {
        showToast?.(
          added === 1 ? "已粘贴附件到输入框，可直接按 Enter 发送" : `已粘贴 ${added} 个附件到输入框`,
          1800,
        );
      } else if (source === "drop") {
        showToast?.(added === 1 ? "已添加拖拽附件" : `已添加 ${added} 个附件`, 1600);
      }
      inputEl?.focus({ preventScroll: true });
    }
    if (skippedSize > 0) {
      showToast?.(`有 ${skippedSize} 个文件超过 100 MiB 限制，已忽略`, 2400);
    } else if (skippedCap > 0) {
      showToast?.(`单条消息最多附带 ${MAX_PENDING_ATTACHMENTS} 个附件`, 2200);
    }
    return added;
  }

  async function buildVisionDataUrl(file, { maxLongEdge = 1280, quality = 0.84 } = {}) {
    if (!file || !isChatImageFile(file)) return "";
    if (typeof document !== "undefined" && typeof document.createElement === "function") {
      let source = null;
      let closeSource = () => {};
      try {
        if (typeof createImageBitmap === "function") {
          const bmp = await createImageBitmap(file);
          source = bmp;
          closeSource = () => {
            try { bmp.close(); } catch {}
          };
        } else if (typeof Image === "function" && typeof URL?.createObjectURL === "function") {
          const tmpUrl = URL.createObjectURL(file);
          closeSource = () => {
            try { URL.revokeObjectURL(tmpUrl); } catch {}
          };
          source = await new Promise((resolve, reject) => {
            const img = new Image();
            img.onload = () => resolve(img);
            img.onerror = () => reject(new Error("image_decode_failed"));
            img.src = tmpUrl;
          });
        }
        if (source) {
          const rawW = Number(source.naturalWidth || source.width) || 0;
          const rawH = Number(source.naturalHeight || source.height) || 0;
          if (rawW > 0 && rawH > 0) {
            const renderJpeg = (limit, q) => {
              const scale = Math.min(1, limit / Math.max(rawW, rawH));
              const w = Math.max(1, Math.round(rawW * scale));
              const h = Math.max(1, Math.round(rawH * scale));
              const canvas = document.createElement("canvas");
              canvas.width = w;
              canvas.height = h;
              const ctx = canvas.getContext("2d");
              if (!ctx) return "";
              ctx.fillStyle = "#ffffff";
              ctx.fillRect(0, 0, w, h);
              ctx.drawImage(source, 0, 0, w, h);
              return canvas.toDataURL("image/jpeg", q);
            };
            let dataUrl = renderJpeg(maxLongEdge, quality);
            if (dataUrl && dataUrl.length > 1_800_000) {
              dataUrl = renderJpeg(960, 0.72);
            }
            if (dataUrl && dataUrl.startsWith("data:image/jpeg;base64,") && dataUrl.length <= 2 * 1024 * 1024) {
              return dataUrl;
            }
          }
        }
      } catch {
      } finally {
        closeSource();
      }
    }
    if (file.size <= 1_200_000 && typeof FileReader === "function") {
      try {
        const dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ""));
          reader.onerror = () => reject(new Error("file_read_failed"));
          reader.readAsDataURL(file);
        });
        if (/^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(dataUrl)) {
          return dataUrl;
        }
      } catch {}
    }
    return "";
  }

  async function openUrlInCloudBrowser(url, triggerEl) {
    if (getLifecyclePhase?.() !== "running") {
      showToast?.("云桌面未运行，无法在云端浏览器打开", 2000);
      return false;
    }
    if (triggerEl?.dataset?.opening === "1") return false;
    if (triggerEl?.dataset) triggerEl.dataset.opening = "1";
    triggerEl?.classList?.add?.("opening");
    showToast?.("正在云端 Chrome 新标签页打开…", 1600);
    try {
      const res = await fetch(withTicket("./browser/open"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url, newTab: true }),
      });
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || data?.ok === false) {
        showToast?.(`云端浏览器打开失败：${data?.error || `HTTP ${res.status}`}`, 2600);
        return false;
      }
      const label = String(data?.title || url).replace(/\s+/g, " ").trim();
      showToast?.(`已在云端 Chrome 打开：${label.length > 56 ? `${label.slice(0, 55)}…` : label}`, 2200);
      onCloudLinkOpened?.({ url: data?.url || url, title: data?.title || "" });
      return true;
    } catch (err) {
      showToast?.(`云端浏览器打开失败：${err instanceof Error ? err.message : String(err)}`, 2600);
      return false;
    } finally {
      if (triggerEl?.dataset) delete triggerEl.dataset.opening;
      triggerEl?.classList?.remove?.("opening");
    }
  }

  const inlineHandlers = {
    openCloudUrl: openUrlInCloudBrowser,
    openWorkspacePath: async (relPath, displayPath) => {
      if (typeof onOpenWorkspacePath === "function") {
        await onOpenWorkspacePath(relPath, displayPath);
      } else {
        showToast?.(`路径：${displayPath || `/workspace/${relPath}`}`, 1800);
      }
    },
  };

  function buildStepCardEl(step) {
    const details = document.createElement("details");
    details.className = "chat-step";
    details.dataset.stepId = step.id || "";

    const summary = document.createElement("summary");
    summary.className = "chat-step-head";

    const badge = document.createElement("span");
    badge.className = `chat-step-status ${
      step.running ? "running" : step.handoff ? "handoff" : step.ok ? "ok" : "err"
    }`;
    badge.textContent = step.running
      ? step.progressLabel || "…"
      : step.handoff
        ? "接管"
        : step.ok
          ? "✓"
          : "✕";
    summary.appendChild(badge);

    const nameEl = document.createElement("span");
    nameEl.className = "chat-step-name";
    nameEl.textContent = formatToolBadgeLabel(step.name, step.action);
    summary.appendChild(nameEl);

    const briefPreview = step.running
      ? step.argsSummary || ""
      : step.argsSummary || step.summary || "";
    if (briefPreview) {
      const argEl = document.createElement("span");
      argEl.className = "chat-step-arg";
      argEl.textContent = briefPreview;
      argEl.title = briefPreview;
      summary.appendChild(argEl);
    }

    if (step.ms !== undefined && !step.running) {
      const msEl = document.createElement("span");
      msEl.className = "chat-step-ms";
      msEl.textContent = formatStepMs(step.ms);
      summary.appendChild(msEl);
    }

    const caret = document.createElement("span");
    caret.className = "chat-step-caret";
    caret.setAttribute("aria-hidden", "true");
    caret.textContent = "▸";
    summary.appendChild(caret);

    details.appendChild(summary);

    const body = document.createElement("div");
    body.className = "chat-step-body";
    if (step.argsSummary) {
      const line = document.createElement("div");
      line.textContent = `参数：${step.argsSummary}`;
      body.appendChild(line);
    }
    if (step.url) {
      const line = document.createElement("div");
      const safeStepUrl = normalizeSafeHttpUrl(step.url);
      if (safeStepUrl) {
        line.appendChild(document.createTextNode("页面："));
        line.appendChild(buildLinkGroupEl({ type: "link", label: step.url, url: safeStepUrl }, inlineHandlers));
      } else {
        line.textContent = `页面：${step.url}`;
      }
      body.appendChild(line);
    }
    if (Number.isInteger(step.exitCode)) {
      const line = document.createElement("div");
      line.textContent = `退出码：${step.exitCode}`;
      body.appendChild(line);
    }
    if (step.summary) {
      const line = document.createElement("div");
      line.className = "chat-step-summary";
      line.textContent = `结果：${step.summary}`;
      body.appendChild(line);
    }
    if (step.error && !step.ok) {
      const line = document.createElement("div");
      line.className = "chat-step-error";
      line.textContent = `错误：${step.error}`;
      body.appendChild(line);
    }
    details.appendChild(body);
    return details;
  }

  function renderMessages({ scrollToBottom = true } = {}) {
    if (!messagesEl) return;
    const wasNearBottom =
      messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 64;

    messagesEl.textContent = "";
    if (messages.length === 0) {
      const empty = document.createElement("div");
      empty.className = "chat-welcome";
      const title = document.createElement("div");
      title.className = "chat-welcome-title";
      title.textContent = "CloudDive 内置 AI 自然语言助手";
      const desc = document.createElement("div");
      desc.className = "chat-welcome-desc";
      desc.textContent = configState?.configured
        ? "支持多步工具协同：联网搜索 (web_search)、操控浏览器 (browser)、执行命令 (exec)、桌面 GUI (desktop) 与 Skydive 标注。"
        : "请先点击右上角「⚙ 配置」选择供应商。CNB 流水线可直接使用内置 AI。";
      empty.appendChild(title);
      empty.appendChild(desc);

      const starters = [
        "帮我检查 /workspace 目录和系统资源使用情况",
        "帮我联网搜索最新的 Node.js LTS 版本号",
        "查看云端浏览器当前打开了哪些标签页",
      ];
      const chips = document.createElement("div");
      chips.className = "chat-starter-chips";
      for (const s of starters) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "drawer-chip";
        b.textContent = s;
        b.addEventListener("click", () => {
          if (inputEl) inputEl.value = s;
          void sendCurrentInput();
        });
        chips.appendChild(b);
      }
      empty.appendChild(chips);
      messagesEl.appendChild(empty);
      return;
    }

    for (const msg of messages) {
      const row = document.createElement("div");
      row.className = `chat-msg ${msg.role === "user" ? "user" : "assistant"}`;

      if (msg.role === "user") {
        if (msg.attachedScreen) {
          const tag = document.createElement("div");
          tag.className = "chat-attach-tag";
          tag.textContent = "📷 已附带当前桌面截图";
          row.appendChild(tag);
        }
        const bubble = document.createElement("div");
        bubble.className = "chat-bubble";
        const atts = Array.isArray(msg.attachments) ? msg.attachments : [];
        if (atts.length > 0) {
          const attList = document.createElement("div");
          attList.className = "chat-msg-attachments";
          for (const att of atts) {
            if (!att || !att.relPath) continue;
            if (att.kind === "image") {
              const imgBtn = document.createElement("button");
              imgBtn.type = "button";
              imgBtn.className = "chat-msg-att-img-btn";
              imgBtn.title = `点击预览大图 · ${att.path || `/workspace/${att.relPath}`}`;
              const img = document.createElement("img");
              img.className = "chat-msg-att-img";
              img.alt = att.name || "图片附件";
              img.loading = "lazy";
              img.src = withTicket(`./files/preview?path=${encodeURIComponent(att.relPath)}`);
              imgBtn.appendChild(img);
              const cap = document.createElement("span");
              cap.className = "chat-msg-att-caption";
              cap.textContent = att.name || att.relPath;
              imgBtn.appendChild(cap);
              imgBtn.addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (typeof onPreviewWorkspaceFile === "function") {
                  void onPreviewWorkspaceFile(att.relPath, att.name || att.relPath);
                } else {
                  void inlineHandlers.openWorkspacePath(att.relPath, att.path || `/workspace/${att.relPath}`);
                }
              });
              attList.appendChild(imgBtn);
            } else {
              const fileBtn = document.createElement("button");
              fileBtn.type = "button";
              fileBtn.className = "chat-msg-att-file";
              fileBtn.title = `点击在「文件」面板中定位并预览 · ${att.path || `/workspace/${att.relPath}`}`;
              const ico = document.createElement("span");
              ico.setAttribute("aria-hidden", "true");
              ico.textContent = "📎";
              const lbl = document.createElement("span");
              lbl.className = "chat-msg-att-file-name";
              lbl.textContent = att.name || att.relPath;
              fileBtn.appendChild(ico);
              fileBtn.appendChild(lbl);
              if (Number(att.size) > 0) {
                const sz = document.createElement("span");
                sz.className = "chat-msg-att-file-size";
                sz.textContent = formatAttachmentBytes(att.size);
                fileBtn.appendChild(sz);
              }
              fileBtn.addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                void inlineHandlers.openWorkspacePath(att.relPath, att.path || `/workspace/${att.relPath}`);
              });
              attList.appendChild(fileBtn);
            }
          }
          bubble.appendChild(attList);
        }
        if (msg.content) {
          const isLong = shouldCollapseLongUserMessage(msg.content);
          const msgKey = String(msg.id || "");
          const isExpanded = msgKey ? expandedUserMsgIds.has(msgKey) : false;
          const textEl = document.createElement("div");
          textEl.className = isLong && !isExpanded ? "chat-user-text collapsible" : "chat-user-text";
          appendInlineFormattedText(textEl, msg.content, inlineHandlers, { allowBold: false, allowCode: false });
          bubble.appendChild(textEl);
          if (isLong) {
            const toggleBtn = document.createElement("button");
            toggleBtn.type = "button";
            toggleBtn.className = "chat-user-expand-btn";
            toggleBtn.textContent = isExpanded ? "收起" : `展开全部（共 ${msg.content.length.toLocaleString()} 字）`;
            toggleBtn.addEventListener("click", (e) => {
              e.preventDefault();
              e.stopPropagation();
              if (msgKey) {
                if (expandedUserMsgIds.has(msgKey)) expandedUserMsgIds.delete(msgKey);
                else expandedUserMsgIds.add(msgKey);
              }
              renderMessages({ scrollToBottom: false });
            });
            bubble.appendChild(toggleBtn);
          }
        }
        row.appendChild(bubble);
      } else {
        const card = document.createElement("div");
        card.className = "chat-bubble";

        const renderItems = buildInterleavedRenderItems(msg);
        for (const item of renderItems) {
          if (item.type === "steps") {
            const stepsWrap = document.createElement("div");
            stepsWrap.className = "chat-steps";
            for (const st of item.steps) {
              stepsWrap.appendChild(buildStepCardEl(st));
            }
            card.appendChild(stepsWrap);
          } else if (item.type === "text") {
            const textHost = document.createElement("div");
            textHost.className = "chat-msg-text";
            renderMessageTextSafe(textHost, item.text, showToast, inlineHandlers);
            card.appendChild(textHost);
          }
        }

        if (msg.streaming && !runPillEl) {
          const hasRunningStep = Boolean(msg.steps?.some((s) => s.running));
          const lastItem = renderItems[renderItems.length - 1];
          if (renderItems.length === 0 || hasRunningStep || lastItem?.type === "steps") {
            const statusHost = document.createElement("div");
            statusHost.className = "chat-msg-text";
            const typing = document.createElement("span");
            typing.className = "chat-typing";
            typing.textContent = hasRunningStep ? "正在执行工具…" : renderItems.length === 0 ? "思考中…" : "继续生成中…";
            statusHost.appendChild(typing);
            card.appendChild(statusHost);
          }
        }

        if (msg.externalHandoffNotice) {
          const ext = document.createElement("div");
          ext.className = "chat-msg-banner warn";
          ext.textContent = msg.externalHandoffNotice;
          card.appendChild(ext);
        }
        if (msg.sessionNotice && msg.sessionNotice !== msg.externalHandoffNotice) {
          const sn = document.createElement("div");
          sn.className = "chat-msg-banner warn";
          sn.textContent = msg.sessionNotice;
          card.appendChild(sn);
        }
        if (msg.handoff) {
          const ho = document.createElement("div");
          ho.className = "chat-msg-banner warn";
          ho.textContent = msg.handoffMessage || "已因人工接管暂停后续操作；完成桌面操作后请点击「Return to Agent」再继续。";
          card.appendChild(ho);
        }
        if (msg.disconnectNotice) {
          const dc = document.createElement("div");
          dc.className = "chat-msg-banner warn";
          dc.textContent = msg.disconnectNotice;
          card.appendChild(dc);
        }
        if (msg.aborted) {
          const ab = document.createElement("div");
          ab.className = msg.abortReason === "disconnect" ? "chat-msg-banner warn" : "chat-msg-banner muted";
          ab.textContent =
            msg.abortReason === "disconnect"
              ? "流连接中断，已同步服务端最新状态（未手动停止）。"
              : "已手动停止本轮回复。";
          card.appendChild(ab);
        }
        if (msg.error) {
          const er = document.createElement("div");
          er.className = "chat-msg-banner err";
          er.textContent = msg.error;
          card.appendChild(er);
        }
        row.appendChild(card);
      }
      messagesEl.appendChild(row);
    }

    if (scrollToBottom || wasNearBottom) {
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }
  }

  async function loadConfig({ openIfUnconfigured = false, expectedHostMode = null, expectedPolicy = null } = {}) {
    const reqSeq = ++configRefreshSeq;
    const modeAtStart = expectedHostMode ?? hostRuntimeMode;
    const policyAtStart = expectedPolicy ?? hostPersistPolicy;
    try {
      const res = await fetch(withTicket("./chat/config"), { cache: "no-store" });
      const data = await res.json().catch(() => null);
      if (reqSeq !== configRefreshSeq) return;
      if (hostRuntimeMode !== modeAtStart || hostPersistPolicy !== policyAtStart) return;
      if (res.ok && data?.ok) {
        configState = data;
        const serverPolicy = data.persistenceCapabilities?.persistPolicy;
        if (serverPolicy === "memory-only" || serverPolicy === "default") {
          hostPersistPolicy = serverPolicy;
        }
        syncConfigUi();
        if (openIfUnconfigured && !configState.configured) {
          setConfigOpen(true);
        }
      }
    } catch {}
  }

  async function loadHistory() {
    try {
      const res = await fetch(withTicket("./chat/history"), { cache: "no-store" });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.ok && Array.isArray(data.messages)) {
        messages = data.messages.map((m) => ({
          ...m,
          ...(Array.isArray(m.attachments) ? { attachments: m.attachments.map((a) => ({ ...a })) } : {}),
          steps: Array.isArray(m.steps) ? m.steps.map((s) => ({ ...s })) : [],
          segments: Array.isArray(m.segments) ? m.segments.map((seg) => ({ ...seg })) : [],
        }));
        awaitingReturn = Boolean(data.awaitingReturn);
        awaitingReturnRevision = data.pendingReturn?.revision ?? null;
        if (handoffNoticeEl) handoffNoticeEl.hidden = !awaitingReturn;
        renderMessages({ scrollToBottom: true });
      }
    } catch {}
  }

  async function refresh() {
    const first = !loadedOnce;
    loadedOnce = true;
    await Promise.all([
      loadConfig({ openIfUnconfigured: first }),
      loadHistory(),
    ]);
    syncBusyUi();
  }

  async function testChatDraftConnection() {
    const cfgTestBtn = document.getElementById("chatCfgTestBtn");
    const provider = cfgProviderEl?.value || configState?.provider || "openai";
    const baseUrl = (cfgBaseUrlEl?.value || "").trim();
    const apiKey = (cfgApiKeyEl?.value || "").trim();
    const model = (cfgModelEl?.value || "").trim();
    const spec = findProviderSpec(provider);
    if (spec?.pipelineManaged && !spec.available) {
      if (cfgFeedbackEl) {
        cfgFeedbackEl.textContent = "CNB 内置 AI 仅在 CNB 主机可用，请切换其他厂商或自定义接口。";
        cfgFeedbackEl.className = "drawer-hint warn-text";
      }
      return;
    }
    if (cfgTestBtn) cfgTestBtn.disabled = true;
    if (cfgFeedbackEl) {
      cfgFeedbackEl.textContent = "正在校验连接并拉取可用模型…";
      cfgFeedbackEl.className = "drawer-hint";
    }
    try {
      const res = await fetch(withTicket("./chat/test"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provider,
          ...(baseUrl ? { baseUrl } : {}),
          ...(apiKey ? { apiKey } : {}),
          ...(model ? { model } : {}),
        }),
      });
      const data = await res.json().catch(() => ({ ok: false, message: `HTTP ${res.status}` }));
      if (Array.isArray(data.models) && data.models.length > 0) {
        modelsState = {
          provider,
          live: Boolean(data.liveModels),
          models: data.models,
          fallbackReason: "",
          loaded: true,
        };
        if (cfgModelEl && !cfgModelEl.value.trim()) {
          cfgModelEl.value = data.model || data.models[0];
        }
        renderModelPickerList();
      }
      if (cfgFeedbackEl) {
        cfgFeedbackEl.textContent = data.ok ? `✓ ${data.message}` : `✕ ${data.message || "校验失败"}`;
        cfgFeedbackEl.className = data.ok ? "drawer-hint ok-text" : "drawer-hint err-text";
      }
    } catch {
      if (cfgFeedbackEl) {
        cfgFeedbackEl.textContent = "连接测试失败，请检查网络。";
        cfgFeedbackEl.className = "drawer-hint err-text";
      }
    } finally {
      if (cfgTestBtn) cfgTestBtn.disabled = false;
    }
  }

  async function probeModel() {
    const model = cfgModelEl.value.trim();
    const current = configState;
    if (!current?.keyConfigured || cfgProviderEl.value !== current.provider ||
        cfgBaseUrlEl.value.trim() !== current.baseUrl || cfgApiKeyEl.value.trim()) {
      cfgFeedbackEl.textContent = "请先保存供应商配置，再检测模型。";
      cfgFeedbackEl.className = "drawer-hint warn-text";
      return;
    }
    if (!model) {
      cfgModelEl.focus();
      return;
    }
    cfgProbeBtn.disabled = true;
    cfgFeedbackEl.textContent = "正在检测工具调用能力…";
    cfgFeedbackEl.className = "drawer-hint";
    try {
      const response = await fetch(withTicket("./chat/probe"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, provider: current.provider }),
      });
      const data = await response.json();
      if (current !== configState) return;
      cfgFeedbackEl.textContent = `${model} · ${data.message || "检测失败，请稍后重试。"}`;
      cfgFeedbackEl.className = data.ok ? "drawer-hint ok-text" : "drawer-hint warn-text";
    } catch {
      if (current === configState) cfgFeedbackEl.textContent = "检测失败，请检查网络连接。";
    } finally {
      cfgProbeBtn.disabled = false;
    }
  }

  async function saveConfigFromForm() {
    if (!cfgProviderEl) return;
    const provider = cfgProviderEl.value;
    const baseUrl = (cfgBaseUrlEl?.value || "").trim();
    const model = (cfgModelEl?.value || "").trim();
    const visionModel = (cfgVisionModelEl?.value || "").trim();
    const managed = findProviderSpec(provider)?.pipelineManaged;
    const persistMode = getSelectedPersistMode();
    const payload = {
      provider,
      model,
      visionModel,
      persistMode,
    };
    if (!managed) {
      payload.baseUrl = baseUrl;
      const customLabel = (cfgLabelEl?.value || "").trim();
      if (customLabel) payload.label = customLabel;
      const apiKey = (cfgApiKeyEl?.value || "").trim();
      if (apiKey) payload.apiKey = apiKey;
    }
    if (persistMode === "independent" || persistMode === "shared") {
      const sr = (cfgSecretsRepoEl?.value || "").trim();
      const sf = (cfgSecretsFileEl?.value || "").trim();
      if (sr) payload.secretsRepo = sr;
      if (sf) payload.secretsFile = sf;
    }

    if (cfgSaveBtn) cfgSaveBtn.disabled = true;
    if (cfgFeedbackEl) {
      cfgFeedbackEl.textContent = persistMode === "memory" ? "正在保存内存配置…" : "正在校验私有仓并实时保存 Secret…";
      cfgFeedbackEl.className = "drawer-hint";
    }
    try {
      const res = await fetch(withTicket("./chat/config"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || data.ok === false) {
        const errMsg = data.error || `HTTP ${res.status}`;
        if (cfgFeedbackEl) {
          cfgFeedbackEl.textContent = `保存失败：${errMsg}`;
          cfgFeedbackEl.className = "drawer-hint err-text";
        }
        showToast?.(`保存失败：${errMsg}`, 2800);
        return;
      }
      configRefreshSeq += 1;
      configState = data.config;
      modelsState.loaded = false;
      syncConfigUi({ saved: true });
      const p = data.persistence || {};
      let okText = "已更新本次内存配置（立即生效）";
      if (p.persisted) {
        okText =
          p.mode === "independent"
            ? `已写入独立私有 Secret (${p.secretsRepo}/${p.secretsFile})${p.cnbYmlUpdated ? " 并更新 .cnb.yml imports" : ""}`
            : `已无损合并到公共私有 Secret (${p.secretsRepo}/${p.secretsFile})`;
      }
      if (cfgFeedbackEl) {
        cfgFeedbackEl.textContent = okText;
        cfgFeedbackEl.className = "drawer-hint ok-text";
      }
      showToast?.(okText, 2400);
      if (configState.configured) {
        setConfigOpen(false);
      }
      renderMessages({ scrollToBottom: false });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (cfgFeedbackEl) {
        cfgFeedbackEl.textContent = `网络异常：${msg}`;
        cfgFeedbackEl.className = "drawer-hint err-text";
      }
      showToast?.(`保存失败：${msg}`, 2400);
    } finally {
      if (cfgSaveBtn) cfgSaveBtn.disabled = false;
    }
  }

  async function clearMemoryOverride() {
    if (!clearOverrideArmed) {
      clearOverrideArmed = true;
      if (cfgClearOverrideBtn) cfgClearOverrideBtn.textContent = "再次点击确认清除";
      clearOverrideTimer = setTimeout(resetClearOverrideArm, 5000);
      return;
    }
    resetClearOverrideArm();
    if (cfgClearOverrideBtn) cfgClearOverrideBtn.disabled = true;
    try {
      const res = await fetch(withTicket("./chat/config"), { method: "DELETE" });
      const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || data.ok === false) {
        showToast?.(`清除失败：${data.error || `HTTP ${res.status}`}`, 2200);
        return;
      }
      configRefreshSeq += 1;
      configState = data.config;
      modelsState.loaded = false;
      syncConfigUi({ saved: true });
      if (cfgFeedbackEl) {
        cfgFeedbackEl.textContent = "已清除本次内存覆盖，回落至外部 Secret / 环境变量配置。";
        cfgFeedbackEl.className = "drawer-hint";
      }
      showToast?.("已清除本次内存覆盖", 1800);
    } finally {
      if (cfgClearOverrideBtn) cfgClearOverrideBtn.disabled = false;
    }
  }

  async function stopActiveRun() {
    if (!busy) return;
    userStoppedActiveRun = true;
    try {
      streamAbortController?.abort();
    } catch {}
    try {
      await fetch(withTicket("./chat/abort"), { method: "POST" });
    } catch {}
  }

  async function syncHistoryAfterDisconnect(aiMsg) {
    try {
      let data = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const res = await fetch(withTicket("./chat/history"), { cache: "no-store" });
        const parsed = await res.json().catch(() => null);
        if (res.ok && parsed?.ok && Array.isArray(parsed.messages)) {
          data = parsed;
          if (!parsed.busy) break;
        }
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 300));
        }
      }
      if (data && Array.isArray(data.messages)) {
        messages = data.messages.map((m) => ({
          ...m,
          ...(Array.isArray(m.attachments) ? { attachments: m.attachments.map((a) => ({ ...a })) } : {}),
          steps: Array.isArray(m.steps) ? m.steps.map((s) => ({ ...s })) : [],
          segments: Array.isArray(m.segments) ? m.segments.map((seg) => ({ ...seg })) : [],
        }));
        const last = messages[messages.length - 1];
        if (last && last.role === "assistant" && last.aborted && !last.abortReason) {
          last.abortReason = "disconnect";
        }
        renderMessages({ scrollToBottom: true });
        return true;
      }
    } catch {}
    if (aiMsg) {
      aiMsg.disconnectNotice = "流连接中断，同步最新状态失败，请刷新页面或重新发送。";
      renderMessages({ scrollToBottom: true });
    }
    return false;
  }

  async function clearConversation() {
    if (busy) await stopActiveRun();
    try {
      await fetch(withTicket("./chat/clear"), { method: "POST" });
      messages = [];
      awaitingReturn = false;
      awaitingReturnRevision = null;
      if (handoffNoticeEl) handoffNoticeEl.hidden = true;
      renderMessages({ scrollToBottom: false });
      showToast?.("已清空对话历史（仅内存）", 1600);
    } catch {
      showToast?.("清空对话失败", 1800);
    }
  }

  async function runChatStream({ payload, userMsg, isResume = false }) {
    const aiMsg = {
      id: `local_a_${Date.now()}`,
      role: "assistant",
      content: "",
      steps: [],
      segments: [],
      streaming: true,
      handoff: false,
      aborted: false,
      error: "",
    };
    messages.push(userMsg, aiMsg);
    busy = true;
    awaitingReturn = false;
    awaitingReturnRevision = null;
    if (handoffNoticeEl) handoffNoticeEl.hidden = true;
    userStoppedActiveRun = false;
    syncBusyUi();
    startRunPill();
    renderMessages({ scrollToBottom: true });

    const ac = new AbortController();
    streamAbortController = ac;
    let sawDone = false;
    let sawError = false;

    try {
      const res = await fetch(withTicket("./chat/send"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: ac.signal,
      });

      const ctype = (res.headers.get("content-type") || "").toLowerCase();
      if (!res.ok || !ctype.includes("text/event-stream") || !res.body) {
        const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
        if (isResume && res.ok && data?.alreadyResumed) {
          messages = messages.filter((m) => m !== userMsg && m !== aiMsg);
          renderMessages({ scrollToBottom: false });
          void loadHistory();
          return;
        }
        aiMsg.streaming = false;
        aiMsg.error = data.error || `请求失败 (HTTP ${res.status})`;
        if (data.needsConfig) setConfigOpen(true);
        renderMessages({ scrollToBottom: true });
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder("utf-8");
      const sseState = { buffer: "" };

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        const events = parseSseChunk(chunk, sseState);
        for (const ev of events) {
          const d = ev.data || {};
          if (ev.event === "session") {
            userMsg.attachedScreen = Boolean(d.attachedScreen);
            if (Array.isArray(d.attachments) && d.attachments.length > 0) {
              userMsg.attachments = d.attachments.map((a) => ({ ...a }));
            }
            if (d.autoTakeover === true) aiMsg.autoTakeover = true;
            if (d.externalHandoffWaiting === true) {
              aiMsg.externalHandoffWaiting = true;
              aiMsg.externalHandoffNotice =
                d.notice || "当前存在外部 handoff 等待中，未自动接管控制权；请先完成桌面操作并点击「Return to Agent」。";
              if (handoffNoticeEl) handoffNoticeEl.hidden = false;
              showToast?.(aiMsg.externalHandoffNotice, 3000);
            } else if (typeof d.notice === "string" && d.notice) {
              aiMsg.sessionNotice = d.notice;
              showToast?.(d.notice, 3200);
            }
          } else if (ev.event === "delta") {
            const deltaText = String(d.text || "");
            aiMsg.content += deltaText;
            appendChatTextSegment(aiMsg, deltaText);
            activeRunPhase = "streaming";
            activeRunStep = null;
            activeRunProgress = null;
            updateRunPillUi();
          } else if (ev.event === "tool_call") {
            const newStep = {
              id: d.id,
              name: d.name,
              action: d.action,
              argsSummary: d.argsSummary || "",
              running: true,
              ok: false,
            };
            aiMsg.steps.push(newStep);
            appendChatStepSegment(aiMsg, d.id);
            activeRunPhase = "tool";
            activeRunStep = newStep;
            activeRunProgress = null;
            updateRunPillUi();
          } else if (ev.event === "tool_progress") {
            const target = aiMsg.steps.find((s) => s.id === d.id);
            if (target && target.running) {
              const cur = Number(d.stepIndex);
              const tot = Number(d.totalSteps);
              const act = d.stepLabel
                ? ` · ${String(d.stepLabel)}`
                : d.stepAction
                  ? ` · ${String(d.stepAction)}`
                  : "";
              target.progressLabel = Number.isFinite(cur) && Number.isFinite(tot) && tot > 0 ? `${cur}/${tot}${act}` : "…";
              activeRunPhase = "tool";
              activeRunStep = target;
              activeRunProgress = {
                stepIndex: d.stepIndex,
                totalSteps: d.totalSteps,
                stepAction: d.stepAction,
                stepLabel: d.stepLabel,
              };
              updateRunPillUi();
            }
          } else if (ev.event === "tool_result") {
            const target = aiMsg.steps.find((s) => s.id === d.id);
            if (target) {
              delete target.progressLabel;
              Object.assign(target, d, { running: false });
            } else {
              aiMsg.steps.push({ ...d, running: false });
              appendChatStepSegment(aiMsg, d.id);
            }
            if (activeRunStep && activeRunStep.id === d.id) {
              activeRunStep = null;
              activeRunProgress = null;
              activeRunPhase = "thinking";
              updateRunPillUi();
            }
          } else if (ev.event === "handoff") {
            aiMsg.handoff = true;
            if (typeof d.message === "string" && d.message) {
              aiMsg.handoffMessage = d.message;
            }
            if (handoffNoticeEl) handoffNoticeEl.hidden = false;
          } else if (ev.event === "error") {
            sawError = true;
            aiMsg.error = String(d.message || "模型请求出错");
          } else if (ev.event === "done") {
            sawDone = true;
            aiMsg.streaming = false;
            if (d.aborted) {
              aiMsg.aborted = true;
              aiMsg.abortReason = d.abortReason || (userStoppedActiveRun ? "user" : "disconnect");
            }
            if (d.handoff) aiMsg.handoff = true;
            if (d.awaitingReturn === true) {
              awaitingReturn = true;
              awaitingReturnRevision = d.awaitingReturnRevision ?? null;
              if (handoffNoticeEl) handoffNoticeEl.hidden = false;
            }
          }
        }
        renderMessages({ scrollToBottom: true });
      }
      aiMsg.streaming = false;
      const outcome = classifyChatStreamOutcome({
        userStopped: userStoppedActiveRun,
        sawDone,
        sawError,
      });
      if (outcome === "user_stopped") {
        aiMsg.aborted = true;
        aiMsg.abortReason = "user";
        renderMessages({ scrollToBottom: true });
      } else if (outcome === "disconnected") {
        aiMsg.disconnectNotice = "流连接中断，正在同步最新状态…";
        renderMessages({ scrollToBottom: true });
        await syncHistoryAfterDisconnect(aiMsg);
      } else {
        renderMessages({ scrollToBottom: true });
      }
    } catch (err) {
      aiMsg.streaming = false;
      const outcome = classifyChatStreamOutcome({
        userStopped: userStoppedActiveRun,
        sawDone,
        sawError,
        error: err,
      });
      if (outcome === "user_stopped") {
        aiMsg.aborted = true;
        aiMsg.abortReason = "user";
        renderMessages({ scrollToBottom: true });
      } else {
        aiMsg.disconnectNotice = "流连接中断，正在同步最新状态…";
        renderMessages({ scrollToBottom: true });
        await syncHistoryAfterDisconnect(aiMsg);
      }
    } finally {
      if (streamAbortController === ac) streamAbortController = null;
      userStoppedActiveRun = false;
      busy = false;
      stopRunPill();
      syncBusyUi();
    }
  }

  async function sendCurrentInput() {
    if (busy || uploadingAttachments || getLifecyclePhase?.() !== "running") return;
    const text = String(inputEl?.value || "").trim();
    const hasPending = pendingAttachments.length > 0;
    if (!text && !hasPending) return;
    if (text.length > MAX_CHAT_INPUT_CHARS) {
      showToast?.(`消息超出 ${MAX_CHAT_INPUT_CHARS.toLocaleString()} 字上限，请精简后再发送`, 2600);
      return;
    }

    if (!configState) await loadConfig();
    if (!configState?.configured) {
      setConfigOpen(true);
      showToast?.("请先完成供应商与模型配置", 2200);
      return;
    }

    const attachScreen = Boolean(attachScreenEl?.checked && !attachScreenEl.disabled);
    let uploadedAttachments = [];
    let publicAttachments = [];

    if (hasPending) {
      uploadingAttachments = true;
      renderPendingAttachments();
      syncBusyUi();
      try {
        const snapshot = [...pendingAttachments];
        const results = await Promise.all(
          snapshot.map(async (item) => {
            const qs = new URLSearchParams({ dir: "uploads", name: item.name });
            const [uploadRes, visionDataUrl] = await Promise.all([
              fetch(withTicket(`./files/upload?${qs.toString()}`), {
                method: "POST",
                headers: { "content-type": "application/octet-stream" },
                body: item.file,
              }).then(async (res) => {
                const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
                if (!res.ok || data.ok === false) {
                  throw new Error(`${item.name}: ${data.error || `HTTP ${res.status}`}`);
                }
                return data;
              }),
              item.kind === "image" ? buildVisionDataUrl(item.file) : Promise.resolve(""),
            ]);
            const base = {
              name: uploadRes.name || item.name,
              path: uploadRes.path || `/workspace/${uploadRes.relPath || `uploads/${item.name}`}`,
              relPath: uploadRes.relPath || `uploads/${uploadRes.name || item.name}`,
              size: Number(uploadRes.size) || item.size || 0,
              mime: item.mime || "",
              kind: item.kind,
            };
            return {
              publicMeta: base,
              wireMeta: visionDataUrl ? { ...base, visionDataUrl } : base,
            };
          }),
        );
        publicAttachments = results.map((r) => r.publicMeta);
        uploadedAttachments = results.map((r) => r.wireMeta);
      } catch (err) {
        uploadingAttachments = false;
        renderPendingAttachments();
        syncBusyUi();
        showToast?.(`附件上传失败：${err instanceof Error ? err.message : String(err)}`, 3000);
        return;
      }
      uploadingAttachments = false;
      clearPendingAttachments();
    }

    if (inputEl) inputEl.value = "";
    if (composerExpanded) {
      setComposerExpanded(false);
    } else {
      syncChatComposerLayout();
    }

    const userMsg = {
      id: `local_u_${Date.now()}`,
      role: "user",
      content: text,
      attachedScreen: attachScreen,
      ...(publicAttachments.length > 0 ? { attachments: publicAttachments } : {}),
    };
    await runChatStream({
      payload: {
        message: text,
        attachScreen,
        ...(uploadedAttachments.length > 0 ? { attachments: uploadedAttachments } : {}),
      },
      userMsg,
      isResume: false,
    });
  }

  async function resumeAfterReturn(revision = null) {
    if (busy || getLifecyclePhase?.() !== "running") return;
    showToast?.("已感知交还控制权，AI 自动继续处理中…", 2400);
    const userMsg = {
      id: `local_u_${Date.now()}`,
      role: "user",
      content: "✓ 已交还控制权，继续任务",
      attachedScreen: false,
      resumedFromHandoff: true,
    };
    await runChatStream({
      payload: {
        resumeFromHandoff: true,
        ...(revision !== null && revision !== undefined ? { resumeRevision: revision } : {}),
      },
      userMsg,
      isResume: true,
    });
  }

  function handleControlEvent(event, prevUserControl = false) {
    if (!event || typeof event !== "object") return false;
    if (event.userControl === false && (event.autoReturned === true || event.autoTakeover === true)) {
      awaitingReturn = false;
      awaitingReturnRevision = null;
      if (handoffNoticeEl) handoffNoticeEl.hidden = true;
      return false;
    }
    if (
      shouldAutoResumeChatOnControl({
        prevUserControl,
        event,
        awaitingReturn,
        busy,
        lifecyclePhase: getLifecyclePhase?.() || "running",
      })
    ) {
      void resumeAfterReturn(event.revision ?? awaitingReturnRevision);
      return true;
    }
    return false;
  }

  // Wire listeners
  configToggleBtn?.addEventListener("click", () => setConfigOpen(!configOpen));
  clearBtn?.addEventListener("click", () => void clearConversation());

  modelBadgeEl?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (getLifecyclePhase?.() !== "running") return;
    setModelPickerOpen(!modelPickerOpen);
  });

  if (modelPickerEl) {
    for (const evName of ["pointerdown", "mousedown", "click", "wheel", "keyup", "keypress"]) {
      modelPickerEl.addEventListener(evName, (evt) => {
        evt.stopPropagation();
      });
    }
    modelPickerEl.addEventListener("keydown", (evt) => {
      evt.stopPropagation();
      if (evt.key === "Escape" && !evt.isComposing) {
        evt.preventDefault();
        setModelPickerOpen(false);
        modelBadgeEl?.focus({ preventScroll: true });
      }
    });
  }

  modelSearchInput?.addEventListener("input", () => {
    renderModelPickerList();
  });
  modelSearchInput?.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      const filtered = filterChatModels(modelsState.models, modelSearchInput.value);
      if (filtered.length === 1) {
        void applyQuickModel(filtered[0]);
      } else {
        const exact = filtered.find((m) => m.toLowerCase() === modelSearchInput.value.trim().toLowerCase());
        if (exact) void applyQuickModel(exact);
      }
    }
  });
  modelRefreshBtn?.addEventListener("click", () => {
    void loadAvailableModels({ refresh: true });
  });
  modelManualApplyBtn?.addEventListener("click", () => {
    void applyQuickModel(modelManualInput?.value || "");
  });
  modelManualInput?.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      void applyQuickModel(modelManualInput.value);
    }
  });

  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener(
      "pointerdown",
      (evt) => {
        if (!modelPickerOpen) return;
        const target = evt.target;
        if (modelPickerEl?.contains(target) || modelBadgeEl?.contains(target)) return;
        setModelPickerOpen(false);
      },
      true,
    );
  }

  quickProviderEl?.addEventListener("change", async () => {
    const nextProv = quickProviderEl.value;
    if (!nextProv) return;
    setModelPickerOpen(false);
    modelsState.loaded = false;
    if (nextProv === "__add_provider__") {
      // Restore quick dropdown to currently active model and open add-provider config form
      populateProviderSelects();
      const firstUnconfigured = (configState?.providers || []).find((p) => !p.pipelineManaged && !p.keyConfigured);
      const targetTpl = firstUnconfigured?.id || "custom";
      if (cfgProviderEl) cfgProviderEl.value = targetTpl;
      fillConfigFormFromProvider(targetTpl, { preserveCurrent: false });
      setConfigOpen(true);
      if (targetTpl === "custom") cfgBaseUrlEl?.focus?.({ preventScroll: true });
      else cfgApiKeyEl?.focus?.({ preventScroll: true });
      return;
    }
    if (nextProv.startsWith("profile:")) {
      const switchProfileId = nextProv.slice("profile:".length);
      await switchToProviderOrProfile({ switchProfileId });
      return;
    }
    if (cfgProviderEl) cfgProviderEl.value = nextProv;
    fillConfigFormFromProvider(nextProv, { preserveCurrent: false });
    const spec = findProviderSpec(nextProv);
    // If target provider already has an env key and a default model (or CNB pipeline AI), switch immediately in memory;
    // otherwise open config form so user can fill key/model cleanly.
    if (spec?.keyConfigured && spec.defaultModel) {
      const ok = await switchToProviderOrProfile({ provider: nextProv });
      if (ok) return;
    }
    setConfigOpen(true);
    cfgApiKeyEl?.focus?.({ preventScroll: true });
  });

  cfgProviderEl?.addEventListener("change", () => {
    fillConfigFormFromProvider(cfgProviderEl.value, { preserveCurrent: true });
  });

  for (const radio of cfgPersistRadios) {
    radio.addEventListener("change", () => {
      if (cfgSecretsRepoEl) delete cfgSecretsRepoEl.dataset.userEdited;
      if (cfgSecretsFileEl) delete cfgSecretsFileEl.dataset.userEdited;
      syncSecretTargetInputs();
    });
  }
  cfgSecretsRepoEl?.addEventListener("input", () => {
    cfgSecretsRepoEl.dataset.userEdited = "1";
  });
  cfgSecretsFileEl?.addEventListener("input", () => {
    cfgSecretsFileEl.dataset.userEdited = "1";
  });

  cfgProbeBtn?.addEventListener("click", () => void probeModel());
  document.getElementById("chatCfgTestBtn")?.addEventListener("click", () => void testChatDraftConnection());
  cfgSaveBtn?.addEventListener("click", () => void saveConfigFromForm());
  cfgClearOverrideBtn?.addEventListener("click", () => void clearMemoryOverride());
  sendBtn?.addEventListener("click", () => void sendCurrentInput());
  stopBtn?.addEventListener("click", () => void stopActiveRun());
  runStopBtn?.addEventListener("click", () => void stopActiveRun());

  handoffReturnBtn?.addEventListener("click", async () => {
    await onReturnToAgent?.();
    if (handoffNoticeEl) handoffNoticeEl.hidden = true;
  });

  inputEl?.addEventListener("input", () => {
    syncChatComposerLayout();
  });

  inputEl?.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (
      shouldSendChatOnKeydown({
        key: e.key,
        shiftKey: e.shiftKey,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        isComposing: e.isComposing,
        expanded: composerExpanded,
      })
    ) {
      e.preventDefault();
      void sendCurrentInput();
    }
  });

  expandBtn?.addEventListener("click", (e) => {
    e.preventDefault();
    setComposerExpanded(!composerExpanded);
  });

  if (composerResizerEl && inputEl) {
    let resizeDrag = null;
    composerResizerEl.addEventListener("pointerdown", (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      resizeDrag = {
        pointerId: e.pointerId,
        startY: e.clientY,
        startHeight: inputEl.getBoundingClientRect().height || 52,
      };
      composerEl?.classList?.add?.("resizing");
      try { composerResizerEl.setPointerCapture?.(e.pointerId); } catch {}
    });
    composerResizerEl.addEventListener("pointermove", (e) => {
      if (!resizeDrag || resizeDrag.pointerId !== e.pointerId) return;
      e.preventDefault();
      const paneH = paneChatEl?.clientHeight || 640;
      const maxH = Math.max(160, Math.min(480, Math.round(paneH * 0.58)));
      const nextH = Math.max(52, Math.min(maxH, Math.round(resizeDrag.startHeight + (resizeDrag.startY - e.clientY))));
      if (composerExpanded) composerExpanded = false;
      composerEl?.classList?.remove?.("expanded");
      if (expandBtn) {
        expandBtn.classList.remove("active");
        expandBtn.setAttribute("aria-pressed", "false");
        expandBtn.textContent = "⤢ 展开";
      }
      manualInputHeight = nextH;
      syncChatComposerLayout();
    });
    const endResize = (e) => {
      if (!resizeDrag || resizeDrag.pointerId !== e.pointerId) return;
      resizeDrag = null;
      composerEl?.classList?.remove?.("resizing");
      try { composerResizerEl.releasePointerCapture?.(e.pointerId); } catch {}
    };
    composerResizerEl.addEventListener("pointerup", endResize);
    composerResizerEl.addEventListener("pointercancel", endResize);
    composerResizerEl.addEventListener("dblclick", (e) => {
      e.preventDefault();
      manualInputHeight = null;
      if (composerExpanded) setComposerExpanded(false);
      else syncChatComposerLayout();
    });
  }

  if (paneChatEl && typeof ResizeObserver === "function") {
    const chatResizeObserver = new ResizeObserver(() => {
      syncChatComposerLayout();
    });
    chatResizeObserver.observe(paneChatEl);
  }

  attachBtn?.addEventListener("click", (e) => {
    e.preventDefault();
    if (busy || uploadingAttachments || getLifecyclePhase?.() !== "running") return;
    fileInputEl?.click();
  });

  fileInputEl?.addEventListener("change", () => {
    const picked = fileInputEl.files;
    if (picked && picked.length > 0) {
      addPendingFiles(picked, { source: "picker" });
    }
    fileInputEl.value = "";
  });

  const pasteHostEl = paneChatEl || inputEl;
  pasteHostEl?.addEventListener("paste", (e) => {
    const target = e.target;
    if (configPanel?.contains?.(target) || modelPickerEl?.contains?.(target)) return;
    const files = extractClipboardFiles(e.clipboardData);
    if (files.length === 0) return;
    e.preventDefault();
    e.stopPropagation();
    addPendingFiles(files, { source: "paste" });
  });

  const dropHostEl = paneChatEl || composerEl;
  const hasDraggedFiles = (evt) => {
    const types = evt?.dataTransfer?.types;
    if (!types) return false;
    return Array.from(types).includes("Files");
  };
  const setChatDragOver = (on) => {
    paneChatEl?.classList?.toggle?.("drag-over", Boolean(on));
    composerEl?.classList?.toggle?.("drag-over", Boolean(on));
  };
  if (dropHostEl) {
    dropHostEl.addEventListener("dragenter", (e) => {
      if (!hasDraggedFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      chatDragDepth += 1;
      setChatDragOver(true);
    });
    dropHostEl.addEventListener("dragover", (e) => {
      if (!hasDraggedFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      setChatDragOver(true);
    });
    dropHostEl.addEventListener("dragleave", (e) => {
      if (!hasDraggedFiles(e)) return;
      chatDragDepth = Math.max(0, chatDragDepth - 1);
      if (chatDragDepth === 0) setChatDragOver(false);
    });
    dropHostEl.addEventListener("drop", (e) => {
      chatDragDepth = 0;
      setChatDragOver(false);
      if (!hasDraggedFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      addPendingFiles(e.dataTransfer?.files, { source: "drop" });
    });
    dropHostEl.addEventListener("dragend", () => {
      chatDragDepth = 0;
      setChatDragOver(false);
    });
  }

  syncChatComposerLayout();
  syncBusyUi();

  function setRuntimeMode(nextMode) {
    if (!nextMode || typeof nextMode !== "object") return;
    const prevHostMode = hostRuntimeMode;
    const prevPolicy = hostPersistPolicy;
    const nextHostMode = nextMode.hostMode === "hybrid" ? "hybrid" : "cloud";
    const nextPolicy = nextMode.chatPersistPolicy === "memory-only" ? "memory-only" : "default";
    const modeChanged = prevHostMode !== nextHostMode || prevPolicy !== nextPolicy;
    const wasRestricted =
      prevHostMode === "hybrid" ||
      prevPolicy === "memory-only" ||
      configState?.persistenceCapabilities?.persistPolicy === "memory-only" ||
      configState?.persistenceCapabilities?.managedByHost === true;
    if (modeChanged) {
      configRefreshSeq += 1;
    }
    hostRuntimeMode = nextHostMode;
    hostPersistPolicy = nextPolicy;
    if (configState) {
      const prevCaps = configState.persistenceCapabilities || {};
      configState = {
        ...configState,
        persistenceCapabilities: {
          ...prevCaps,
          persistPolicy: nextPolicy,
          managedByHost: nextPolicy === "memory-only",
          canPersistCnb: nextPolicy === "memory-only" ? false : prevCaps.canPersistCnb,
        },
      };
      syncConfigUi({ saved: false });
    }
    if (wasRestricted && nextPolicy === "default") {
      void loadConfig({
        openIfUnconfigured: false,
        expectedHostMode: nextHostMode,
        expectedPolicy: nextPolicy,
      });
    }
  }

  function applyPublicConfig(nextConfig) {
    if (!nextConfig || typeof nextConfig !== "object") return;
    configRefreshSeq += 1;
    configState = nextConfig;
    const serverPolicy = nextConfig.persistenceCapabilities?.persistPolicy;
    if (serverPolicy === "memory-only" || serverPolicy === "default") {
      hostPersistPolicy = serverPolicy;
    }
    modelsState.loaded = false;
    syncConfigUi({ saved: false });
  }

  return {
    refresh,
    loadConfig,
    setRuntimeMode,
    applyPublicConfig,
    handleControlEvent,
    addPendingFiles,
    getPendingAttachments: () => pendingAttachments.map(({ id, name, size, mime, kind }) => ({ id, name, size, mime, kind })),
    clearPendingAttachments,
    setComposerExpanded,
    isComposerExpanded: () => composerExpanded,
    focusInput: () => inputEl?.focus({ preventScroll: true }),
    syncLifecycle: () => syncBusyUi(),
    isBusy: () => busy || uploadingAttachments,
    isAwaitingReturn: () => awaitingReturn,
    isModelPickerOpen: () => modelPickerOpen,
    closeModelPicker: () => setModelPickerOpen(false),
    getConfig: () => configState,
  };
}
