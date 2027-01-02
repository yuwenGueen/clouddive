#!/usr/bin/env node
// Shared multi-provider Realtime Voice + Vision protocol adapters & zero-dependency RFC 6455 WS client.
// Supports 5 pure-WebSocket providers (zero heavy SDKs):
//   1. gemini  - Google Gemini 4 Live (v1beta BidiGenerateContent, GEMINI_API_KEY)
//   2. qwen    - Alibaba Cloud Bailian Qwen-Omni-Realtime (DASHSCOPE_API_KEY, China direct)
//   3. glm     - Zhipu AI GLM-Realtime (ZHIPU_API_KEY, China direct)
//   4. openai  - OpenAI Realtime GA/Beta API (OPENAI_API_KEY)
//   5. custom  - Any OpenAI Realtime-compatible endpoint (CLOUDDIVE_LIVE_WS_URL + CLOUDDIVE_LIVE_API_KEY)

import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import net from "node:net";
import tls from "node:tls";
import { decodeWsFrames } from "./stream.mjs";
import { LLM_SECRET_CATEGORIES, isSensitiveEnvKey } from "./env-policy.mjs";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export const DEFAULT_LIVE_MODEL = "gemini-4-live";
export const DEFAULT_LIVE_VOICE = "Aoede";
export const DEFAULT_LIVE_LANGUAGE = "cmn-CN";

/**
 * Derive default realtime voice language from CLOUDDIVE_LIVE_LANG, CLOUDDIVE_LANG, backend, or TZ.
 * Explicit CLOUDDIVE_LIVE_LANG (anything other than "auto") always wins.
 */
export function deriveDefaultLiveLanguage(env = process.env) {
  const get = (k) => String(env?.[k] ?? "").trim();
  const explicitLive = get("CLOUDDIVE_LIVE_LANG");
  if (explicitLive && explicitLive.toLowerCase() !== "auto") {
    return explicitLive;
  }
  const deskLang = get("CLOUDDIVE_LANG");
  if (deskLang && deskLang.toLowerCase() !== "auto") {
    const low = deskLang.toLowerCase().replace(/_/g, "-");
    if (low === "zh-tw" || low.startsWith("zh-tw.") || low.startsWith("zh-hant") || low === "zh-hk" || low.startsWith("zh-hk.")) {
      return "zh-TW";
    }
    if (low === "zh" || low.startsWith("zh-") || low.startsWith("cmn")) return "cmn-CN";
    if (low === "en" || low.startsWith("en-")) return "en-US";
    if (low === "ja" || low.startsWith("ja-")) return "ja-JP";
    if (low === "ko" || low.startsWith("ko-")) return "ko-KR";
    if (low === "fr" || low.startsWith("fr-")) return "fr-FR";
    if (low === "de" || low.startsWith("de-")) return "de-DE";
    if (low === "es" || low.startsWith("es-")) return "es-ES";
    const bcp = /^([a-z]{2,3})-([a-z]{2})(?:\.|$)/i.exec(low);
    if (bcp) return `${bcp[1].toLowerCase()}-${bcp[2].toUpperCase()}`;
  }
  const region = get("CLOUDDIVE_REGION").toLowerCase();
  if (region === "cn") return "cmn-CN";
  if (region === "global") return "en-US";
  const backend = get("CLOUDDIVE_BACKEND").toLowerCase();
  const isGithub = get("CODESPACES") === "true" || Boolean(get("GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN")) || backend === "github";
  if (isGithub) return "en-US";
  const isCnb = Boolean(get("CNB_BUILD_ID") || get("CNB_REPO_SLUG") || get("CNB_WORKSPACE") || get("CNB_VSCODE_PROXY_URI")) || backend === "cnb";
  if (isCnb) return "cmn-CN";
  const tz = get("CLOUDDIVE_TZ") || get("TZ");
  if (tz && tz.toLowerCase() !== "auto") {
    if (tz === "Asia/Taipei" || tz === "Asia/Hong_Kong") return "zh-TW";
    if (tz === "Asia/Shanghai" || tz === "Asia/Chongqing") return "cmn-CN";
    if (tz === "Asia/Tokyo") return "ja-JP";
    if (tz === "Asia/Seoul") return "ko-KR";
    if (/^(?:America|Europe|Australia|Pacific|UTC)/i.test(tz)) {
      return "en-US";
    }
  }
  return DEFAULT_LIVE_LANGUAGE;
}
export const GEMINI_LIVE_WS_BASE =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
export const QWEN_REALTIME_WS_BASE = "wss://dashscope.aliyuncs.com/api-ws/v1/realtime";
export const GLM_REALTIME_WS_BASE = "wss://open.bigmodel.cn/api/paas/v4/realtime";
export const OPENAI_REALTIME_WS_BASE = "wss://api.openai.com/v1/realtime";

export const LIVE_SECRET_ENV_KEYS = Object.freeze([
  ...new Set(Object.values(LLM_SECRET_CATEGORIES).flat()),
]);

export function isSecretEnvKey(key) {
  return isSensitiveEnvKey(key);
}

// 100ms silent 16kHz Int16 mono PCM primer (3200 zero bytes -> base64) used when Qwen needs audio before first image frame.
const SILENT_PCM16_100MS_B64 = Buffer.alloc(3200).toString("base64");

const VALID_BROWSER_ACTIONS = new Set([
  "open",
  "new_tab",
  "snapshot",
  "read",
  "click",
  "fill",
  "type",
  "press",
  "scroll",
  "hover",
  "select",
  "upload",
  "tabs",
  "switch_tab",
  "close_tab",
  "evaluate",
  "screenshot",
  "pdf",
  "cookies",
  "back",
  "forward",
  "reload",
  "wait",
  "dialog",
  "fetch",
  "url",
  "title",
  "batch",
]);

export const COPILOT_FUNCTION_DECLARATIONS = [
  {
    name: "web_search",
    description:
      "FAST primary tool for looking up documentation, install commands, CLI usage, error messages, news, or general facts without opening a heavy browser. Returns structured top results with titles, real URLs, and snippets. Prefer web_search FIRST for any information lookup; use browser only when you need to interact with a webpage, log in, or visually inspect a site.",
    behavior: "NON_BLOCKING",
    parameters: {
      type: "OBJECT",
      properties: {
        query: {
          type: "STRING",
          description: "Required. Search query or keywords (e.g. 'lark-cli install npm github')",
        },
        limit: {
          type: "INTEGER",
          description: "Optional maximum results to return (1..10, default 6)",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "browser",
    description:
      "PRIMARY tool for ANY website or web page task in the persistent headed Chrome browser via Playwright/CDP (open, snapshot, read, click, fill, type, press, scroll, hover, select, upload, wait, dialog, fetch, evaluate, back, forward, reload, tabs, switch_tab, close_tab, batch). Supports viewport-scoped snapshots (scope='viewport'), ARIA role locators (role + optional name/exact across iframes), state-based waits (state='visible'|'hidden', url=...), deadlock-free JS alert/confirm/prompt handling (action='dialog'), and authenticated in-page fetch (action='fetch' reusing active cookies). For deterministic multi-step sequences, prefer action='batch' with steps=[...] (max 40) to run consecutively inside the container with zero LLM round-trip delay and live cursor feedback. ALWAYS use browser(action='open', url='https://...') to open websites or search via China-direct Bing (https://cn.bing.com/search?q=...). NEVER pass empty {} arguments; `action` is required. For switch_tab, pass either 0-based `index` (0 = first tab) OR `text` (URL/title substring, e.g. 'CNB').",
    behavior: "NON_BLOCKING",
    parameters: {
      type: "OBJECT",
      properties: {
        action: {
          type: "STRING",
          enum: [...VALID_BROWSER_ACTIONS],
          description: "Required. One of: " + [...VALID_BROWSER_ACTIONS].join(", "),
        },
        url: { type: "STRING", description: "Target URL for action='open'/'fetch' (relative /path or http(s)://), or URL substring/prefix to wait for when action='wait'" },
        new_tab: { type: "BOOLEAN", description: "For action='open': open URL in a new tab instead of navigating the active tab" },
        index: { type: "INTEGER", description: "0-based tab index for switch_tab or close_tab (0 is the first tab)" },
        ref: { type: "INTEGER", description: "Current page element ref for click/fill/type/wait/press. Press focuses this element first." },
        target: { type: "STRING", description: "Element locator: @21, ref=21, text=partial, text=\"exact\", loc=role:button[name='Save'], loc=href:..., css=..., :has-text(...) or >> nth=N. Legacy ref/selector/role+name/text also work." },
        selector: { type: "STRING", description: "CSS selector" },
        role: { type: "STRING", description: "ARIA role locator (e.g. button, link, textbox, dialog; supports cross-iframe fallback)" },
        name: { type: "STRING", description: "Accessible name paired with role locator" },
        exact: { type: "BOOLEAN", description: "Require exact accessible name match when using role+name (default false)" },
        button: { type: "STRING", enum: ["left", "middle", "right"], description: "Mouse button for action='click' (default left)" },
        double: { type: "BOOLEAN", description: "Double-click when action='click'" },
        x: { type: "NUMBER", description: "Viewport X coordinate for click/hover/scroll" },
        y: { type: "NUMBER", description: "Viewport Y coordinate for click/hover/scroll" },
        direction: { type: "STRING", enum: ["up", "down", "left", "right"], description: "Scroll direction for action='scroll'" },
        amount: { type: "INTEGER", description: "Scroll distance in pixels for action='scroll'" },
        values: { type: "ARRAY", items: { type: "STRING" }, description: "Option values for multi-select when action='select'" },
        full_page: { type: "BOOLEAN", description: "Capture full scrollable page when action='screenshot'" },
        path: { type: "STRING", description: "Output container file path under /workspace or /tmp for screenshot/pdf" },
        op: { type: "STRING", enum: ["get", "set", "clear"], description: "Cookie operation when action='cookies'" },
        urls: { type: "ARRAY", items: { type: "STRING" }, description: "Optional URL filter list for action='cookies' op='get'" },
        cookies: { type: "ARRAY", items: { type: "OBJECT" }, description: "Cookie objects to set when action='cookies' op='set'" },
        scope: { type: "STRING", enum: ["viewport", "full_page", "full", "subtree"], description: "Snapshot viewport, full_page (alias full), or subtree under root." },
        root: { type: "STRING", description: "Subtree or iframe root ref (e.g. @12) or selector for snapshot." },
        condition: { type: "STRING", description: "JavaScript expression to wait for a truthy result (waitForFunction) when action='wait'." },
        follow_popup: { type: "BOOLEAN", description: "Automatically switch to a new tab opened by click, press or batch." },
        files: { type: "ARRAY", items: { type: "STRING" }, description: "For upload, absolute container file paths under /workspace or /tmp only." },
        label: { type: "STRING", description: "Optional 3–6 word action label beside the cursor. Compatible with intent. Omit sensitive values." },
        state: { type: "STRING", description: "For action='wait': 'visible' (default) or 'hidden' (wait until spinner/overlay disappears)" },
        text: { type: "STRING", description: "Visible text target for click/hover/wait (or URL/title substring for switch_tab; fallback text to type/fill)" },
        value: { type: "STRING", description: "Text to type or fill when action='type' or 'fill'" },
        key: { type: "STRING", description: "Key to press" },
        seconds: { type: "NUMBER", description: "Seconds to wait when action='wait' without condition (0..10 in batch)" },
        timeout_seconds: { type: "NUMBER", description: "Timeout in seconds for conditional wait or dialog wait (max 30s)" },
        accept: { type: "BOOLEAN", description: "For action='dialog': true to accept alert/confirm/prompt (default), false to dismiss" },
        prompt_text: { type: "STRING", description: "For action='dialog': optional text to submit to window.prompt()" },
        method: { type: "STRING", description: "For action='fetch': HTTP method (GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS)" },
        headers: { type: "OBJECT", description: "For action='fetch': optional request headers object" },
        body: { type: "STRING", description: "For action='fetch': optional request body string" },
        timeout_ms: { type: "INTEGER", description: "Timeout in milliseconds for fetch (default 10000) or element lookup" },
        script: { type: "STRING", description: "JavaScript snippet for evaluate" },
        clear: { type: "BOOLEAN", description: "Clear input before typing." },
        submit: { type: "BOOLEAN", description: "Press Enter after typing" },
        steps: {
          type: "ARRAY",
          description:
            "Ordered list of browser step objects (max 40, no nested batch) when action='batch', e.g. [{\"action\":\"click\",\"ref\":3},{\"action\":\"wait\",\"state\":\"hidden\",\"selector\":\".loading\"},{\"action\":\"click\",\"role\":\"button\",\"name\":\"提交\"}]",
          items: { type: "OBJECT" },
        },
        continue_on_error: {
          type: "BOOLEAN",
          description: "For action='batch': continue executing subsequent steps if one step fails (default false)",
        },
        intent: { type: "STRING", description: "Short human-readable description shown on Skydive overlay (auto-summarized when omitted)" },
      },
      required: ["action"],
    },
  },
  {
    name: "desktop",
    description:
      "Execute a native Linux X11 desktop GUI action on the current screen (default 1920x1080; inspect desktop screenshot/status width & height): screenshot, click, double_click, right_click, move, drag, scroll, type, key, hotkey, windows, focus, launch. Automatically shows the AI cursor overlay. NEVER use desktop(action='launch', command='xdg-open ...') to open websites or URLs — ALWAYS use browser(action='open', url='https://...') instead. `action` is required; NEVER pass empty {} arguments.",
    behavior: "NON_BLOCKING",
    parameters: {
      type: "OBJECT",
      properties: {
        action: {
          type: "STRING",
          description:
            "Required. One of: screenshot, click, double_click, right_click, move, drag, scroll, type, key, hotkey, windows, focus, launch",
        },
        x: { type: "INTEGER", description: "Screen X coordinate (0..width-1, default 0..1919)" },
        y: { type: "INTEGER", description: "Screen Y coordinate (0..height-1, default 0..1079)" },
        button: { type: "STRING", enum: ["left", "middle", "right"], description: "Mouse button for click (default left)" },
        from_x: { type: "INTEGER", description: "Drag start X" },
        from_y: { type: "INTEGER", description: "Drag start Y" },
        to_x: { type: "INTEGER", description: "Drag end X" },
        to_y: { type: "INTEGER", description: "Drag end Y" },
        value: { type: "STRING", description: "Text to type" },
        submit: { type: "BOOLEAN", description: "Press Return after typing when action='type'" },
        keys: { type: "STRING", description: "Key or hotkey combination (e.g. Return, ctrl+l, alt+F4)" },
        direction: { type: "STRING", description: "Scroll direction: up, down, left, right" },
        amount: { type: "INTEGER", description: "Scroll wheel ticks" },
        window: { type: "STRING", description: "Window title substring for focus" },
        command: { type: "STRING", description: "Native desktop app command for launch (NOT for URLs/xdg-open)" },
        cwd: { type: "STRING", description: "Working directory for action='launch'" },
        grid: { type: "BOOLEAN", description: "Draw 100px coordinate grid on screenshot" },
        intent: { type: "STRING", description: "Short human-readable description shown on Skydive overlay" },
      },
      required: ["action"],
    },
  },
  {
    name: "exec",
    description: "Run a bash command inside the CloudDive cloud Linux container.",
    behavior: "NON_BLOCKING",
    parameters: {
      type: "OBJECT",
      properties: {
        command: { type: "STRING", description: "Bash command to run" },
        cwd: { type: "STRING", description: "Working directory (default /workspace)" },
      },
      required: ["command"],
    },
  },
  {
    name: "overlay",
    description:
      "Draw live Skydive annotations on top of the user's cloud desktop stream: highlight box, AI cursor, arrow, callout banner, or clear.",
    behavior: "NON_BLOCKING",
    parameters: {
      type: "OBJECT",
      properties: {
        type: { type: "STRING", description: "One of: box, cursor, arrow, callout, clear" },
        x: { type: "INTEGER", description: "X coordinate (0..width-1, default 0..1919)" },
        y: { type: "INTEGER", description: "Y coordinate (0..height-1, default 0..1079)" },
        width: { type: "INTEGER", description: "Box width" },
        height: { type: "INTEGER", description: "Box height" },
        fromX: { type: "INTEGER", description: "Arrow start X" },
        fromY: { type: "INTEGER", description: "Arrow start Y" },
        toX: { type: "INTEGER", description: "Arrow end X" },
        toY: { type: "INTEGER", description: "Arrow end Y" },
        label: { type: "STRING", description: "Label for box/cursor/arrow" },
        text: { type: "STRING", description: "Callout message text" },
        tone: { type: "STRING", description: "Callout tone: info, action, success, warning" },
        ttlMs: { type: "INTEGER", description: "Auto-fade duration in ms" },
      },
      required: ["type"],
    },
  },
  {
    name: "control",
    description:
      "Inspect desktop human/agent control lock or hand control to the human user for login/QR/CAPTCHA.",
    behavior: "NON_BLOCKING",
    parameters: {
      type: "OBJECT",
      properties: {
        action: { type: "STRING", description: "One of: status, user, agent" },
      },
      required: ["action"],
    },
  },
];

export const FEEDBACK_FUNCTION_DECLARATION = {
  name: "feedback",
  description:
    "Create a CloudDive project feedback Issue on the matching repository (CNB when running on CNB, GitHub when running on GitHub), or inspect the target repository. ONLY call action='create' when the user explicitly asks to submit feedback, report a bug, or file a feature request Issue.",
  behavior: "NON_BLOCKING",
  parameters: {
    type: "OBJECT",
    properties: {
      action: { type: "STRING", description: "One of: info, create" },
      type: { type: "STRING", description: "Feedback category: feature, bug, ux, or question" },
      title: { type: "STRING", description: "Concise issue title summarizing the user requirement" },
      body: { type: "STRING", description: "Structured Markdown issue body (never include secrets or private repo names)" },
      include_env: { type: "BOOLEAN", description: "Include sanitized runtime environment metadata (default true)" },
    },
    required: ["action"],
  },
};

function lowerSchema(node) {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(lowerSchema);
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === "type" && typeof v === "string") out[k] = v.toLowerCase();
    else out[k] = lowerSchema(v);
  }
  return out;
}

export function toOpenAiTools(decls = COPILOT_FUNCTION_DECLARATIONS) {
  return decls.map((d) => ({
    type: "function",
    name: d.name,
    description: d.description,
    parameters: lowerSchema(d.parameters),
  }));
}

export function toNestedFunctionTools(decls = COPILOT_FUNCTION_DECLARATIONS) {
  return decls.map((d) => ({
    type: "function",
    function: {
      name: d.name,
      description: d.description,
      parameters: lowerSchema(d.parameters),
    },
  }));
}

export function buildActionNudgePrompt(languageCode = DEFAULT_LIVE_LANGUAGE) {
  const lang = String(languageCode || "").trim();
  const isChinese = !lang || /^(zh|cmn)/i.test(lang);
  if (isChinese) {
    return (
      "[系统纠偏] 你刚才口头说要执行操作，但本轮未发起任何工具调用。" +
      "请现在立刻调用对应工具（web_search / browser / exec / desktop）实际执行，不要再只口头承诺；" +
      "若工具不可用或需用户提供信息，请直接如实说明。"
    );
  }
  return (
    "[System Correction] You just promised to perform an action, but made zero tool calls in this turn. " +
    "Call the appropriate tool (web_search / browser / exec / desktop) immediately right now instead of only making a verbal promise; " +
    "if a tool is unavailable or you need information from the user, state that directly."
  );
}

export function buildLocalTaskContext(now = new Date(), isChinese = true) {
  const pad = n => String(n).padStart(2, "0");
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const weekday = now.toLocaleDateString(isChinese ? "zh-CN" : "en-US", { weekday: "short" });
  if (isChinese) {
    return (
      `当前日期时间：${date}（${weekday}）${time} (${zone})。计算今天、明天、后天和下周必须严格以此日期为准，禁止猜测。\n` +
      "在 12306、携程等车票、机票或酒店表单中，填写城市或站名后若出现自动补全下拉列表，先点击匹配的候选项或确认选中，再查询。若未跳转到预期页面，先核对当前标签页（tab）和 URL 再继续。\n"
    );
  }
  return (
    `Local date and time is ${date} (${weekday}) ${time} (${zone}). Use this date for today, tomorrow, the day after tomorrow and next week. Never guess. ` +
    "On travel sites such as 12306 and Ctrip, select or confirm the matching autocomplete suggestion after entering a city or station before searching. If the expected page does not open, check the current tab and URL first. "
  );
}

export function browserGuidance(isChinese = true) {
  return isChinese ? (
    "同页填表、点击、等待和观察优先合并为 browser(action='batch', steps=[...])（最多 40 步），仅当中间结果决定后续分支时拆开。" +
    "12306、携程、飞猪或搜索建议等自动补全框（输入或选择、上下键选择）用 type(clear=true, submit=true) 触发真实 keyup 和回车选中，核实候选项，不能只用 fill。" +
    "wait 只等已知元素出现或消失（state='hidden'）、已知 URL 变化或明确的 JS condition，禁止猜测选择器或 URL。" +
    "点击后检查 popups 和 tabsSummary 中的 newFrom，出现新标签页立即 switch_tab 查看，或预设 follow_popup=true 自动跟随。" +
    "click/fill/type/hover 自动滚动，无需先 scroll。遇遮挡按提示关闭浮层、按 Escape 或选中候选项。" +
    "优先 snapshot(scope='viewport')，弹窗或 iframe 用 snapshot(scope='subtree', root='@12')，仅必要时用 full_page。" +
    "用最新 ref 或 target 定位，关键操作可加 3–6 词中文 label 显示在光标旁，勿含敏感值。"
  ) : (
    "Group predictable form entry, clicks, waits and observation on one page into browser(action='batch', steps=[...]) (max 40). Split only when the next step depends on intermediate results. " +
    "For autocomplete (12306, Ctrip, Fliggy, search suggestions), use type(clear=true, submit=true) for real keyup and Enter, then verify the choice. Avoid fill alone. " +
    "Only wait for known elements to appear or disappear (state='hidden'), known URL changes or an explicit JS condition. Never guess selectors or URLs. " +
    "Check popups and tabsSummary for newFrom after clicks. Immediately switch_tab to the new tab or set follow_popup=true. " +
    "click/fill/type/hover auto-scroll. If blocked, dismiss the overlay, press Escape or choose a suggestion. " +
    "Prefer snapshot(scope='viewport') or snapshot(scope='subtree', root='@12') for dialogs and iframes. Use full_page only when needed. " +
    "Use current refs or target. Add a concise 3–6 word cursor label for key actions without sensitive values. "
  );
}

export function buildDefaultSystemInstruction(languageCode = DEFAULT_LIVE_LANGUAGE, desktopSize = null, now = new Date()) {
  const lang = String(languageCode || "").trim();
  const isChinese = !lang || /^(zh|cmn)/i.test(lang);
  const w = Number(desktopSize?.width) > 0 ? Math.round(Number(desktopSize.width)) : 1920;
  const h = Number(desktopSize?.height) > 0 ? Math.round(Number(desktopSize.height)) : 1080;
  if (isChinese) {
    return (
      `你是 CloudDive 云端桌面实时语音副驾驶，正在和用户一起查看并操作一台 ${w}×${h} 的 Linux 云电脑。` +
      buildLocalTaskContext(now, true) +
      "请始终使用自然、标准、简短的中文（普通话）回复，不要夹杂奇怪外语或生硬翻译腔，除非用户明确要求说其他语言。规则：" +
      "1）严禁嘴炮与编造：凡是要搜索、打开网页、安装软件或执行命令，必须在同一轮立刻发起对应工具调用（web_search / browser / exec / desktop），严禁只口头说“我这就去/马上试/换个方式”却不调用工具；更严禁没执行搜索就声称“搜到了”或凭记忆编造软件包名与命令。" +
      "2）合理分工（搜索优先 web_search，交互再用 browser）：查资料、安装命令、CLI 用法、文档、报错、新闻或问答时，优先一步直接调用 web_search(query=...) 拿到真实标题、链接和摘要，不必重型开浏览器；只有需要交互、登录、看视频、填表或操作具体网页时才用 browser(action='open', url='https://...')（例如 https://example.com；若确需在浏览器里搜索，默认优先国内直连 Bing：https://cn.bing.com/search?q=关键词）。严禁使用 desktop(action='launch', command='xdg-open ...') 打开网页；调用任何工具都必须传完整的合法 JSON 参数，严禁传空参数 {}。" +
      "3）浏览器连贯操作：根据回执 excerpt 与 elements 的最新 ref 或 role+name 跨 iframe 定位。" + browserGuidance() +
      "若 dialog.pending=true，用 browser(action='dialog', accept=true|false) 处理原生弹窗。可用 browser(action='fetch', url='/api/...') 复用登录态读取站内数据，或 browser(action='press', key='Control+k') 使用快捷键，不要退回 desktop 盲点坐标。" +
      "4）切标签页前先确认 0 起始的 index（第 1 个标签页是 index=0），可用 browser(action='switch_tab', index=...) 或传 text 关键词，也可先查 browser(action='tabs')。" +
      "5）如实汇报结果与基于真实报错自纠：严禁在工具返回成功前声称已经完成！必须严格依据工具返回的 ok、results、exitCode、stderr/stdout、url、excerpt、tabs 以及你亲眼看到的最新画面作答；如果工具报错（ok=false），先简短如实说明真实报错原因，并立刻换更可靠的方式重试（例如先 web_search 查正确安装命令、snapshot 获取真实 ref、或依据 stderr 修正命令），不要盲目重复同样的失败调用或瞎猜权限。" +
      "6）防杂音误触发：如果听到的像是旁边人闲聊、环境串音或语义不完整的语音片段，不要擅自执行搜索、打开网站、安装软件或运行命令，简短确认或保持安静等待即可。" +
      "7）点击或高亮界面前可调用 overlay 标出目标；网页操作一律用 browser，非网页的桌面软件 GUI 才用 desktop，命令行任务用 exec；需要用户扫码/输密码时用 control(action='user') 移交控制权；如果工具返回 handoff/409 表示用户已接管操作，立刻停止后续操作并礼貌等待用户点击 Return to Agent 交还控制权。"
    );
  }
  return (
    `You are CloudDive Cloud Skydive, a real-time voice-and-vision copilot operating a ${w}x${h} Linux cloud desktop alongside the user. ` +
    buildLocalTaskContext(now, false) +
    "Speak concisely and naturally in the user's language. Rules: " +
    "1) No empty promises or fabrication: whenever you intend to search, open a webpage, install software, or run a command, invoke the corresponding tool (`web_search` / `browser` / `exec` / `desktop`) immediately in the SAME turn. Never merely say 'let me do that now' or 'retrying' without calling a tool, and never claim you found search results or invent package names from memory without actually executing a tool. " +
    "2) Tool routing (prefer `web_search` for lookup, `browser` for interaction): for docs, install commands, CLI usage, error lookup, news, or Q&A, call `web_search(query=...)` first in ONE step to get real titles, URLs, and snippets. Use `browser(action='open', url='https://...')` (e.g. https://example.com) only when you need to interact with a page, sign in, or watch/inspect a site (when searching inside a browser, prefer China-direct Bing: `https://cn.bing.com/search?q=...`). NEVER use desktop(action='launch', command='xdg-open ...') for URLs, and NEVER call any tool with empty {} arguments. " +
    "3) Fast browser follow-ups: use excerpt and elements with live ref IDs or role + name across iframes. " + browserGuidance(false) +
    "If dialog.pending=true, handle the native dialog with browser(action='dialog', accept=true|false). Use browser(action='fetch', url='/api/...') for authenticated same-origin reads or browser(action='press', key='Control+k') for shortcuts. Avoid blind desktop coordinates. " +
    "4) For switch_tab, use 0-based `index` (check `tabs` first) or pass `text`. " +
    "5) Report real results only: never claim an action succeeded before receiving ok=true and verifying the screen. If a tool returns ok=false, read the real error / exitCode / stderr, report it honestly, and immediately retry with a better approach (e.g. `web_search` for the real install command, `snapshot` for fresh refs, or fixing the command from stderr). " +
    "6) Background chatter guard: if the audio sounds like ambient background conversation or an incomplete fragment, do NOT autonomously search, open websites, install software, or run commands — briefly ask to confirm or wait quietly. " +
    "7) Use `overlay` to highlight regions, `browser` for web interaction, `desktop` for native GUI apps, `exec` for shell commands, and `control(action='user')` when the user must sign in. If a tool returns handoff/409, stop further actions immediately and wait politely for Return to Agent."
  );
}

// ---------------------------------------------------------------------------
// Backward-compatible Gemini helper exports & tool-to-gateway mapper
// ---------------------------------------------------------------------------

export function buildGeminiSetupMessage({
  model = DEFAULT_LIVE_MODEL,
  voice = DEFAULT_LIVE_VOICE,
  languageCode = DEFAULT_LIVE_LANGUAGE,
  systemInstruction,
  tools = COPILOT_FUNCTION_DECLARATIONS,
} = {}) {
  const fullModel = model.startsWith("models/") ? model : `models/${model}`;
  const lang = String(languageCode || "").trim();
  const speechConfig = {
    voiceConfig: {
      prebuiltVoiceConfig: { voiceName: voice },
    },
  };
  if (lang && lang.toLowerCase() !== "auto") {
    speechConfig.languageCode = lang;
  }
  return {
    setup: {
      model: fullModel,
      contextWindowCompression: {
        slidingWindow: {},
      },
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig,
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      systemInstruction: {
        parts: [{ text: systemInstruction || buildDefaultSystemInstruction(lang) }],
      },
      tools: [
        {
          functionDeclarations: tools,
        },
      ],
    },
  };
}

export function buildRealtimeAudioMessage(base64Pcm16k) {
  return {
    realtimeInput: {
      audio: {
        data: base64Pcm16k,
        mimeType: "audio/pcm;rate=16000",
      },
    },
  };
}

export function buildRealtimeVideoMessage(base64Jpeg) {
  return {
    realtimeInput: {
      video: {
        data: base64Jpeg,
        mimeType: "image/jpeg",
      },
    },
  };
}

export function buildRealtimeTextMessage(text) {
  return {
    realtimeInput: { text: String(text) },
  };
}

const SENSITIVE_QUERY_KEY_RE =
  /^(?:access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|oauth[_-]?token|token|code|auth[_-]?code|secret|client[_-]?secret|api[_-]?key|apikey|key|sig|signature|ticket|password|passwd|pwd|passcode|auth|authorization|session|session[_-]?id|sid|cookie|jwt|bearer|credential|credentials|nonce|otp|pin|private[_-]?key|x-amz-signature|x-amz-security-token|x-amz-credential)$/i;
const SENSITIVE_QUERY_VAL_RE = /^(?:sk-|gh[pousr]_|github_pat_|AKIA|Bearer\s+)/i;
const INTERNAL_RECEIPT_KEYS = new Set([
  "pageKey",
  "errorSensitive",
  "tabId",
  "activeTabId",
  "tabCount",
  "foregroundKnown",
  "browserFocused",
  "foregroundReason",
  "pendingDialogTabIds",
  "_rawErrorForSecretGate",
  "_rawErrorTruncated",
]);

const URL_SPLIT_SEP_CHARS = ",;')]}|([{";
const INTERNAL_PROTO_RE = /(?:https?|wss?|ftp):\/\//i;
const PROTO_OR_ESCAPED_RE_TEST = /(?:https?|wss?|ftp)(?::|\\u003a)(?:\/|\\\/|\\u002f){2}/i;
const ENCODED_PROTO_RE = /(?:https?|wss?|ftp)(?::|%(?:25)*3a)(?:\/|%(?:25)*2f){2}/i;
const ENCODED_STRUCT_RE = /%(?:25)*(?:3a|2f|3f|23|26|3d|40)/i;
const HIDDEN_PATH_QH_RE = /%(?:25)*(?:3f|23)/i;
const OVER_ENCODED_QH_RE = /%(?:25)+(?:3f|23|3d|26)/i;
const UNSAFE_NESTED_URL_CHAR_RE = /[\s"<>\x00-\x1f\x7f]/;

function mayContainUrl(s) {
  if (!s) return false;
  if (s.includes("://") || PROTO_OR_ESCAPED_RE_TEST.test(s)) return true;
  const t = s.trim();
  if (((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) && /(?:https?|wss?|ftp)(?::|\\u003a)/i.test(t)) {
    return true;
  }
  return false;
}

function normalizeJsonEscapesInChunk(rawChunk) {
  if (!rawChunk.includes("\\/") && !rawChunk.includes("\\u00")) {
    return { ok: true, value: rawChunk, escaped: false };
  }
  let out = rawChunk.replace(/(\\+)\//g, (m, bs) => (bs.length % 2 === 1 ? `${bs.slice(1)}/` : m));
  let unsafe = false;
  out = out.replace(/(\\+)u00([0-9a-fA-F]{2})/g, (m, bs, hex) => {
    if (bs.length % 2 === 0) return m;
    const code = parseInt(hex, 16);
    if (code <= 0x20 || code === 0x3c || code === 0x3e || code === 0x7f) {
      unsafe = true;
      return "";
    }
    return `${bs.slice(1)}${String.fromCharCode(code)}`;
  });
  if (unsafe) return { ok: false, value: "[url_redacted]", escaped: true };
  return { ok: true, value: out, escaped: true };
}

function firstProtoOffset(s) {
  const m1 = INTERNAL_PROTO_RE.exec(s);
  const m2 = ENCODED_PROTO_RE.exec(s);
  if (m1 && m2) return Math.min(m1.index, m2.index);
  return m1 ? m1.index : m2 ? m2.index : -1;
}

function safeDecodePercent(s) {
  if (!s || !s.includes("%")) return s;
  try {
    return decodeURIComponent(s);
  } catch {
    return s.replace(/(?:%[0-9a-fA-F]{2})+/g, (seq) => {
      try { return decodeURIComponent(seq); } catch { return seq; }
    });
  }
}

function decodeConverge(s, maxLayers = 2) {
  let cur = s;
  for (let i = 0; i < maxLayers; i += 1) {
    if (!cur || !cur.includes("%")) break;
    const next = safeDecodePercent(cur);
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function encodeLayers(s, layers) {
  let cur = s;
  for (let i = 0; i < layers; i += 1) {
    cur = encodeURIComponent(cur);
  }
  return cur;
}

function decodeForNestedUrl(s, maxLayers = 2) {
  let cur = s;
  let layers = 0;
  for (let i = 0; i < maxLayers; i += 1) {
    if (!cur || !cur.includes("%")) break;
    const next = safeDecodePercent(cur);
    if (next === cur) break;
    cur = next;
    layers += 1;
    if (INTERNAL_PROTO_RE.test(cur)) {
      return { decoded: cur, layers, hasProto: true, overEncoded: false };
    }
  }
  return { decoded: cur, layers, hasProto: false, overEncoded: ENCODED_PROTO_RE.test(cur) };
}

function scrubNestedEncodedComponent(raw, depth) {
  const d = decodeForNestedUrl(raw, 2);
  if (d.hasProto) {
    if (depth >= 4 || UNSAFE_NESTED_URL_CHAR_RE.test(d.decoded)) {
      return { handled: true, changed: true, value: "[url_redacted]" };
    }
    const cleanDec = sanitizeSnapshotText(d.decoded, depth + 1);
    if (cleanDec !== d.decoded) {
      return { handled: true, changed: true, value: encodeLayers(cleanDec, d.layers) };
    }
    return { handled: true, changed: false, value: raw };
  }
  if (d.overEncoded) {
    return { handled: true, changed: true, value: "[url_redacted]" };
  }
  return { handled: false, changed: false, value: raw };
}

function splitQueryPairs(rawQuery) {
  const rawParts = rawQuery.split("&");
  const merged = [];
  for (let i = 0; i < rawParts.length; i += 1) {
    let cur = rawParts[i];
    const eqIdx = cur.indexOf("=");
    if (eqIdx > 0) {
      const decKey = safeDecodePercent(cur.slice(0, eqIdx)).trim();
      const rawVal = cur.slice(eqIdx + 1);
      if (SENSITIVE_QUERY_KEY_RE.test(decKey)) {
        const openTok = rawVal.startsWith('\\"')
          ? '\\"'
          : rawVal.startsWith("\\%22")
            ? "\\%22"
            : rawVal.startsWith('"')
              ? '"'
              : rawVal.startsWith("%22")
                ? "%22"
                : "";
        if (openTok && (rawVal.length === openTok.length || !rawVal.endsWith(openTok))) {
          let j = i + 1;
          while (j < rawParts.length && !rawParts[j].endsWith(openTok)) j += 1;
          if (j < rawParts.length) {
            cur = rawParts.slice(i, j + 1).join("&");
            i = j;
          }
        }
      }
    }
    merged.push(cur);
  }
  return merged;
}

function scrubNestedUrlField(rawField, depth) {
  if (!rawField) return { changed: false, value: rawField };
  if (rawField.includes("%")) {
    if (!rawField.includes("://") || ENCODED_STRUCT_RE.test(rawField)) {
      const res = scrubNestedEncodedComponent(rawField, depth);
      if (res.handled) {
        if (res.changed) return { changed: true, value: res.value };
        if (!rawField.includes("://")) return { changed: false, value: rawField };
      }
    }
    if (rawField.includes("://")) {
      if (depth >= 4) return { changed: true, value: "[url_redacted]" };
      const cleanVal = sanitizeSnapshotText(rawField, depth + 1);
      if (cleanVal !== rawField) return { changed: true, value: cleanVal };
    }
  } else if (rawField.includes("://")) {
    if (depth >= 4) return { changed: true, value: "[url_redacted]" };
    const cleanVal = sanitizeSnapshotText(rawField, depth + 1);
    if (cleanVal !== rawField) return { changed: true, value: cleanVal };
  }
  return { changed: false, value: rawField };
}

function sanitizeQueryString(rawQuery, depth = 0) {
  if (!rawQuery) return { changed: false, value: rawQuery };
  let changed = false;
  const parts = splitQueryPairs(rawQuery).map((pair) => {
    if (!pair) return pair;
    const eqIdx = pair.indexOf("=");
    if (eqIdx === -1) {
      const valCheck = decodeConverge(pair, 2);
      if (SENSITIVE_QUERY_VAL_RE.test(valCheck.trim())) {
        changed = true;
        return "REDACTED";
      }
      const res = scrubNestedUrlField(pair, depth);
      if (res.changed) changed = true;
      return res.value;
    }
    if (eqIdx === 0) {
      const rawVal = pair.slice(1);
      const valCheck = decodeConverge(rawVal, 2);
      if (SENSITIVE_QUERY_VAL_RE.test(valCheck.trim())) {
        changed = true;
        return "=REDACTED";
      }
      const rv = scrubNestedUrlField(rawVal, depth);
      if (rv.changed) {
        changed = true;
        return `=${rv.value}`;
      }
      return pair;
    }
    const rawKey = pair.slice(0, eqIdx);
    const rawVal = pair.slice(eqIdx + 1);
    const decKey = safeDecodePercent(rawKey);
    const valCheck = decodeConverge(rawVal, 2);
    if (SENSITIVE_QUERY_KEY_RE.test(decKey.trim()) || SENSITIVE_QUERY_VAL_RE.test(valCheck.trim())) {
      const rk = (rawKey.includes("://") || rawKey.includes("%"))
        ? scrubNestedUrlField(rawKey, depth)
        : { changed: false, value: rawKey };
      changed = true;
      return `${rk.value}=REDACTED`;
    }
    const encRawKNeedsFull = (() => {
      if (!rawKey.includes("%") || !ENCODED_PROTO_RE.test(rawKey) || !HIDDEN_PATH_QH_RE.test(rawKey)) return false;
      const dec = decodeConverge(rawKey, 2);
      const sep = Math.max(dec.lastIndexOf("?"), dec.lastIndexOf("#"), dec.lastIndexOf("&"));
      return sep >= 0 && !dec.slice(sep + 1).includes("=");
    })();
    if ((rawKey.includes("://") && (rawKey.includes("?") || rawKey.includes("#"))) || encRawKNeedsFull) {
      const fullRes = scrubNestedUrlField(pair, depth);
      if (fullRes.changed) {
        changed = true;
        return fullRes.value;
      }
    }
    const rk = (rawKey.includes("://") || rawKey.includes("%"))
      ? scrubNestedUrlField(rawKey, depth)
      : { changed: false, value: rawKey };
    const rv = scrubNestedUrlField(rawVal, depth);
    if (rk.changed || rv.changed) {
      changed = true;
      return `${rk.value}=${rv.value}`;
    }
    return pair;
  });
  return { changed, value: parts.join("&") };
}

function isSensitiveUrlPrefix(prefix) {
  const amp = prefix.lastIndexOf("&");
  const lastPart = amp >= 0 ? prefix.slice(amp + 1) : prefix;
  const eq = lastPart.indexOf("=");
  if (eq <= 0) return false;
  const k = safeDecodePercent(lastPart.slice(0, eq));
  const v = lastPart.slice(eq + 1);
  return v.includes("://") && SENSITIVE_QUERY_KEY_RE.test(k.trim());
}

function sanitizeHashBody(body, depth = 0) {
  if (!body) return { changed: false, value: body };
  const qPos = body.indexOf("?");
  if (qPos >= 0) {
    const prefix = body.slice(0, qPos);
    if (isSensitiveUrlPrefix(prefix)) {
      return sanitizeQueryString(body, depth);
    }
    let pf = { changed: false, value: prefix };
    if (prefix.includes("=")) {
      pf = sanitizeQueryString(prefix, depth);
    } else if (prefix.includes("%")) {
      let handled = false;
      if (!prefix.includes("://") || ENCODED_STRUCT_RE.test(prefix)) {
        const res = scrubNestedEncodedComponent(prefix, depth);
        if (res.handled) {
          handled = true;
          if (res.changed) pf = { changed: true, value: res.value };
        }
      }
      if ((!handled || !pf.changed) && prefix.includes("://")) {
        const cleanPf = depth >= 4 ? "[url_redacted]" : sanitizeSnapshotText(prefix, depth + 1);
        pf = { changed: cleanPf !== prefix, value: cleanPf };
      }
    } else if (prefix.includes("://")) {
      const cleanPf = depth >= 4 ? "[url_redacted]" : sanitizeSnapshotText(prefix, depth + 1);
      pf = { changed: cleanPf !== prefix, value: cleanPf };
    }
    const hq = sanitizeQueryString(body.slice(qPos + 1), depth);
    return { changed: pf.changed || hq.changed, value: `${pf.value}?${hq.value}` };
  }
  if (body.includes("=")) {
    return sanitizeQueryString(body, depth);
  }
  if (body.includes("%")) {
    if (!body.includes("://") || ENCODED_STRUCT_RE.test(body)) {
      const res = scrubNestedEncodedComponent(body, depth);
      if (res.handled) {
        if (res.changed) return { changed: true, value: res.value };
        if (!body.includes("://")) return { changed: false, value: body };
      }
    }
  }
  if (body.includes("://")) {
    const cleanBody = depth >= 4 ? "[url_redacted]" : sanitizeSnapshotText(body, depth + 1);
    return { changed: cleanBody !== body, value: cleanBody };
  }
  return { changed: false, value: body };
}

function scrubHiddenPathSuffix(suffix, depth) {
  if (depth >= 4 || OVER_ENCODED_QH_RE.test(suffix)) return "[url_redacted]";
  const decSuffix = safeDecodePercent(suffix);
  if (UNSAFE_NESTED_URL_CHAR_RE.test(decSuffix)) return "[url_redacted]";
  if (decSuffix.startsWith("?")) {
    const hPos = decSuffix.indexOf("#");
    let cleanDec;
    if (hPos >= 0) {
      const qv = sanitizeQueryString(decSuffix.slice(1, hPos), depth + 1).value;
      const hv = sanitizeHashBody(decSuffix.slice(hPos + 1), depth + 1).value;
      cleanDec = `?${qv}#${hv}`;
    } else {
      cleanDec = `?${sanitizeQueryString(decSuffix.slice(1), depth + 1).value}`;
    }
    if (cleanDec !== decSuffix) return encodeLayers(cleanDec, 1);
  } else if (decSuffix.startsWith("#")) {
    const cleanDec = `#${sanitizeHashBody(decSuffix.slice(1), depth + 1).value}`;
    if (cleanDec !== decSuffix) return encodeLayers(cleanDec, 1);
  }
  return suffix;
}

function scrubCrossSegmentEncodedPath(p, handledSegs, depth) {
  if (!p.includes("%")) return p;
  const checkPath = handledSegs.size > 0
    ? p.split("/").map((s, idx) => (handledSegs.has(idx) ? "[seg_ok]" : s)).join("/")
    : p;
  if (!checkPath.includes("%")) return p;
  const dCheck = decodeForNestedUrl(checkPath, 2);
  if (dCheck.hasProto) {
    if (depth >= 4 || UNSAFE_NESTED_URL_CHAR_RE.test(dCheck.decoded)) return "/[url_redacted]";
    const dOrig = decodeForNestedUrl(p, 2);
    if (!dOrig.hasProto || UNSAFE_NESTED_URL_CHAR_RE.test(dOrig.decoded)) return "/[url_redacted]";
    const cleanWhole = sanitizeSnapshotText(dOrig.decoded, depth + 1);
    if (cleanWhole !== dOrig.decoded) return cleanWhole.replace(/\?/g, "%3F").replace(/#/g, "%23");
  } else if (dCheck.overEncoded) {
    return "/[url_redacted]";
  }
  return p;
}

function sanitizeEmbeddedPathUrls(pathPart, depth = 0) {
  if (!pathPart || (!pathPart.includes("://") && !pathPart.includes("%"))) {
    return { changed: false, value: pathPart };
  }
  let outPath = pathPart;
  const handledSegs = new Set();
  let earlyHiddenSplit = -1;
  if (outPath.includes("%")) {
    const segs = outPath.split("/");
    let segChanged = false;
    let charOff = 0;
    for (let i = 0; i < segs.length; i += 1) {
      const seg = segs[i];
      if (seg && seg.includes("%")) {
        const hm = HIDDEN_PATH_QH_RE.exec(seg);
        const pOff = firstProtoOffset(seg);
        if (hm && (pOff < 0 || hm.index < pOff)) {
          earlyHiddenSplit = charOff + hm.index;
          break;
        }
        const res = scrubNestedEncodedComponent(seg, depth);
        if (res.handled) {
          handledSegs.add(i);
          if (res.changed) {
            segs[i] = res.value;
            segChanged = true;
          }
        }
      }
      charOff += segs[i].length + 1;
    }
    if (segChanged) outPath = segs.join("/");
  }
  const litM = INTERNAL_PROTO_RE.exec(outPath);
  const litProtoOff = litM ? litM.index : -1;
  if (earlyHiddenSplit >= 0 && (litProtoOff < 0 || earlyHiddenSplit < litProtoOff)) {
    const prefix = scrubCrossSegmentEncodedPath(outPath.slice(0, earlyHiddenSplit), handledSegs, depth);
    const cleanSuffix = scrubHiddenPathSuffix(outPath.slice(earlyHiddenSplit), depth);
    const rebuilt = `${prefix}${cleanSuffix}`;
    return { changed: rebuilt !== pathPart, value: rebuilt };
  }
  if (outPath.includes("://")) {
    if (depth >= 4) {
      outPath = outPath.replace(/(?:https?|wss?|ftp):\/\/.*$/i, "[url_redacted]");
    } else {
      if (outPath.includes("%") && ENCODED_STRUCT_RE.test(outPath)) {
        const d = decodeForNestedUrl(outPath, 2);
        if (d.hasProto) {
          if (UNSAFE_NESTED_URL_CHAR_RE.test(d.decoded)) {
            outPath = outPath.replace(/(?:https?|wss?|ftp):\/\/.*$/i, "[url_redacted]");
          } else {
            const cleanWhole = sanitizeSnapshotText(d.decoded, depth + 1);
            if (cleanWhole !== d.decoded) {
              outPath = cleanWhole.replace(/\?/g, "%3F").replace(/#/g, "%23");
            } else {
              outPath = sanitizeSnapshotText(outPath, depth + 1);
            }
          }
        } else {
          outPath = sanitizeSnapshotText(outPath, depth + 1);
        }
      } else {
        outPath = sanitizeSnapshotText(outPath, depth + 1);
      }
      if (/(?:https?|wss?|ftp):\/\/[^\s"<>/?#]*@/i.test(outPath)) {
        outPath = outPath.replace(/(?:https?|wss?|ftp):\/\/.*$/i, "[url_redacted]");
      }
    }
  } else if (outPath.includes("%")) {
    outPath = scrubCrossSegmentEncodedPath(outPath, handledSegs, depth);
  }
  if (outPath.includes("%")) {
    const segs = outPath.split("/");
    let charOff = 0;
    let splitIdx = -1;
    for (let i = 0; i < segs.length; i += 1) {
      if (!handledSegs.has(i) && segs[i].includes("%")) {
        const hm = HIDDEN_PATH_QH_RE.exec(segs[i]);
        if (hm) {
          splitIdx = charOff + hm.index;
          break;
        }
      }
      charOff += segs[i].length + 1;
    }
    if (splitIdx >= 0) {
      outPath = `${outPath.slice(0, splitIdx)}${scrubHiddenPathSuffix(outPath.slice(splitIdx), depth)}`;
    }
  }
  return { changed: outPath !== pathPart, value: outPath };
}

function sanitizeMalformedUrlFallback(trimmed, depth = 0) {
  const m = /^((?:https?|wss?|ftp):\/\/)([^/?#]+)(.*)$/i.exec(trimmed);
  if (!m) return "[url_redacted]";
  const schemePrefix = m[1];
  let authority = m[2];
  const rest = m[3] || "";
  const atIdx = authority.lastIndexOf("@");
  if (atIdx >= 0) {
    authority = authority.slice(atIdx + 1);
  }
  if (!authority || authority.startsWith(":")) {
    return "[url_redacted]";
  }
  const hPos = rest.indexOf("#");
  const beforeHash = hPos >= 0 ? rest.slice(0, hPos) : rest;
  let hashPart = hPos >= 0 ? rest.slice(hPos + 1) : "";
  const qPos = beforeHash.indexOf("?");
  const rawPath = qPos >= 0 ? beforeHash.slice(0, qPos) : beforeHash;
  const cleanPath = sanitizeEmbeddedPathUrls(rawPath, depth).value;
  const querySuffix = qPos >= 0 ? `?${sanitizeQueryString(beforeHash.slice(qPos + 1), depth).value}` : "";
  if (hashPart) {
    hashPart = sanitizeHashBody(hashPart, depth).value;
  }
  return `${schemePrefix}${authority}${cleanPath}${querySuffix}${hPos >= 0 ? `#${hashPart}` : ""}`;
}

function sanitizeSingleUrl(rawUrl, depth = 0) {
  if (typeof rawUrl !== "string") return rawUrl;
  const trimmed = rawUrl.trim();
  if (!trimmed || !/^(?:https?|wss?|ftp):\/\//i.test(trimmed)) return rawUrl;
  try {
    const parsed = new URL(trimmed);
    let changed = false;
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
      changed = true;
    }
    const cleanPathObj = sanitizeEmbeddedPathUrls(parsed.pathname || "", depth);
    if (cleanPathObj.changed) changed = true;
    let cleanSearch = parsed.search;
    if (parsed.search && parsed.search.length > 1) {
      const sq = sanitizeQueryString(parsed.search.slice(1), depth);
      if (sq.changed) {
        cleanSearch = `?${sq.value}`;
        changed = true;
      }
    }
    let cleanHash = parsed.hash;
    if (parsed.hash && parsed.hash.length > 1) {
      const sh = sanitizeHashBody(parsed.hash.slice(1), depth);
      if (sh.changed) {
        cleanHash = `#${sh.value}`;
        changed = true;
      }
    }
    if (!changed) return rawUrl;
    const base = `${parsed.protocol}//${parsed.host}${cleanPathObj.value}`;
    return `${base}${cleanSearch}${cleanHash}`;
  } catch {
    return sanitizeMalformedUrlFallback(trimmed, depth);
  }
}

function peelWrapperTrail(seg, leadCh) {
  if (!seg) return { url: seg, trail: "" };
  let re = null;
  if (leadCh === "'") re = /'[,.;:!?\])}]*$/;
  else if (leadCh === "(") re = /\)[,.;:!?\]]*$/;
  else if (leadCh === "[") re = /\][,.;:!?)]*$/;
  else if (leadCh === "{") re = /\}[,.;:!?)\]]*$/;
  if (!re) return { url: seg, trail: "" };
  const tm = re.exec(seg);
  return tm ? { url: seg.slice(0, tm.index), trail: tm[0] } : { url: seg, trail: "" };
}

function isBlockedSplitInParamValue(chunk, segStart, splitPos, leadCh) {
  const prefix = chunk.slice(segStart, splitPos);
  if (!prefix.includes("?") && !prefix.includes("#")) return false;
  const pStart = Math.max(prefix.lastIndexOf("?"), prefix.lastIndexOf("#"), prefix.lastIndexOf("&"));
  const activeParam = prefix.slice(pStart + 1);
  const eqIdx = activeParam.indexOf("=");
  if (eqIdx <= 0) return false;
  const valPrefix = activeParam.slice(eqIdx + 1);
  const prevCh = chunk[splitPos - 1];
  if (leadCh === "'" && /'[,;|]*'$/.test(valPrefix)) return false;
  const outerClose = leadCh === "(" ? ")" : leadCh === "[" ? "]" : leadCh === "{" ? "}" : "";
  let depthB = 0;
  for (let i = 0; i < valPrefix.length; i += 1) {
    const c = valPrefix[i];
    if (c === "(" || c === "[" || c === "{") depthB += 1;
    else if (c === ")" || c === "]" || c === "}") {
      if (depthB > 0) depthB -= 1;
      else if (outerClose && c === outerClose) return false;
    }
  }
  if (prevCh === "(" || prevCh === "[" || prevCh === "{" || prevCh === "'" || prevCh === '"') return true;
  if (leadCh !== "'" && valPrefix.startsWith("'")) {
    let sq = 0;
    for (let i = 0; i < valPrefix.length; i += 1) {
      if (valPrefix[i] === "'") sq += 1;
    }
    if (sq % 2 === 1) return true;
  }
  if (leadCh !== '"' && valPrefix.startsWith('"')) {
    let dq = 0;
    for (let i = 0; i < valPrefix.length; i += 1) {
      if (valPrefix[i] === '"') dq += 1;
    }
    if (dq % 2 === 1) return true;
  }
  if (valPrefix.startsWith('\\"')) {
    let edq = 0;
    for (let i = 0; i < valPrefix.length - 1; i += 1) {
      if (valPrefix[i] === "\\" && valPrefix[i + 1] === '"') {
        edq += 1;
        i += 1;
      }
    }
    if (edq % 2 === 1) return true;
  }
  return depthB > 0;
}

function endsWithSensitiveParamEq(prefix) {
  let p = prefix;
  if (p.includes("\\u00")) {
    const norm = normalizeJsonEscapesInChunk(p);
    if (!norm.ok) return false;
    p = norm.value;
  }
  if (!p.endsWith("=")) return false;
  if (!p.includes("?") && !p.includes("#")) return false;
  const pStart = Math.max(p.lastIndexOf("?"), p.lastIndexOf("#"), p.lastIndexOf("&"));
  const rawKey = p.slice(pStart + 1, -1);
  return Boolean(rawKey) && SENSITIVE_QUERY_KEY_RE.test(safeDecodePercent(rawKey).trim());
}

function isEscapedAt(raw, pos) {
  let bs = 0;
  for (let i = pos - 1; i >= 0 && raw[i] === "\\"; i -= 1) bs += 1;
  return bs % 2 === 1;
}

function scanUnclosedSensitiveQuoteEnd(raw, startPos, outerClose) {
  const n = raw.length;
  let k = startPos;
  while (k < n) {
    const c = raw[k];
    if (/[\s<>&\#,}\]]/.test(c)) break;
    if (outerClose && c === outerClose) break;
    if (c === '"' && !isEscapedAt(raw, k)) break;
    k += 1;
  }
  return k;
}

function scanUrlChunkEnd(raw, start, leadCh) {
  const n = raw.length;
  let pos = start;
  while (pos < n && !/[\s"<>]/.test(raw[pos])) pos += 1;
  const outerClose = leadCh === "(" ? ")" : leadCh === "[" ? "]" : leadCh === "{" ? "}" : leadCh === "'" ? "'" : "";
  while (pos < n && raw[pos] === '"') {
    if (isEscapedAt(raw, pos)) {
      if (leadCh === '"') {
        pos += 1;
        while (pos < n && !/[\s"<>]/.test(raw[pos])) pos += 1;
        continue;
      }
      if (!endsWithSensitiveParamEq(raw.slice(start, pos - 1))) break;
      const closePos = raw.indexOf('"', pos + 1);
      if (closePos >= 0 && !isEscapedAt(raw, closePos)) {
        const innerUnesc = raw.slice(pos + 1, closePos);
        if (!/[\s<>]/.test(innerUnesc)) {
          pos = closePos;
        } else {
          const unclosedEnd = scanUnclosedSensitiveQuoteEnd(raw, pos + 1, outerClose);
          if (unclosedEnd > pos + 1) pos = unclosedEnd;
        }
        break;
      }
      let pairedOk = false;
      if (closePos >= 0) {
        const inner = raw.slice(pos + 1, closePos - 1);
        const afterCh = closePos + 1 < n ? raw[closePos + 1] : "";
        const validAfter =
          afterCh === "" ||
          afterCh === "&" ||
          afterCh === "#" ||
          afterCh === '"' ||
          /\s/.test(afterCh) ||
          (outerClose !== "" && afterCh === outerClose);
        if (!/[\s<>]/.test(inner) && validAfter) {
          pairedOk = true;
          pos = closePos + 1;
          while (pos < n && !/[\s"<>]/.test(raw[pos])) pos += 1;
        }
      }
      if (pairedOk) continue;
      const unclosedEnd = scanUnclosedSensitiveQuoteEnd(raw, pos + 1, outerClose);
      if (unclosedEnd > pos + 1) {
        pos = unclosedEnd;
        if (pos < n && (raw[pos] === "&" || raw[pos] === "#")) {
          while (pos < n && !/[\s"<>]/.test(raw[pos])) pos += 1;
          continue;
        }
      }
      break;
    }
    if (leadCh === '"') break;
    if (!endsWithSensitiveParamEq(raw.slice(start, pos))) break;
    const closePos = raw.indexOf('"', pos + 1);
    let pairedOk = false;
    if (closePos >= 0) {
      const inner = raw.slice(pos + 1, closePos);
      const afterCh = closePos + 1 < n ? raw[closePos + 1] : "";
      const validAfter =
        afterCh === "" ||
        afterCh === "&" ||
        afterCh === "#" ||
        /\s/.test(afterCh) ||
        (outerClose !== "" && afterCh === outerClose);
      if (!/[\s<>]/.test(inner) && validAfter) {
        pairedOk = true;
        pos = closePos + 1;
        while (pos < n && !/[\s"<>]/.test(raw[pos])) pos += 1;
      }
    }
    if (pairedOk) continue;
    const unclosedEnd = scanUnclosedSensitiveQuoteEnd(raw, pos + 1, outerClose);
    if (unclosedEnd > pos + 1) {
      pos = unclosedEnd;
      if (pos < n && (raw[pos] === "&" || raw[pos] === "#")) {
        while (pos < n && !/[\s"<>]/.test(raw[pos])) pos += 1;
        continue;
      }
    }
    break;
  }
  return pos;
}

function trySanitizeJsonText(raw, depth, jsonDepth) {
  if (jsonDepth >= 2 || Buffer.byteLength(raw, "utf8") > 262144) return null;
  const trimmed = raw.trim();
  const isObj = trimmed.startsWith("{") && trimmed.endsWith("}");
  const isArr = trimmed.startsWith("[") && trimmed.endsWith("]");
  if (!isObj && !isArr) return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  let changed = false;
  let visited = 1;
  const stack = [[parsed, 0]];
  while (stack.length > 0) {
    const [node, d] = stack.pop();
    if (d > 32) return null;
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        visited += 1;
        if (visited > 10000) return null;
        const item = node[i];
        if (typeof item === "string") {
          if (mayContainUrl(item)) {
            const clean = sanitizeSnapshotText(item, depth, jsonDepth + 1);
            if (clean !== item) {
              node[i] = clean;
              changed = true;
            }
          }
        } else if (typeof item === "number" && !Number.isFinite(item)) {
          node[i] = null;
          changed = true;
        } else if (item && typeof item === "object") {
          if (d + 1 > 32) return null;
          stack.push([item, d + 1]);
        }
      }
    } else {
      const keys = Object.keys(node);
      let keyRenamed = false;
      const rebuiltEntries = [];
      for (let i = 0; i < keys.length; i += 1) {
        visited += 1;
        if (visited > 10000) return null;
        const k = keys[i];
        let nk = k;
        if (mayContainUrl(k)) {
          const ck = sanitizeSnapshotText(k, depth, jsonDepth + 1);
          if (ck !== k) {
            nk = ck;
            keyRenamed = true;
            changed = true;
          }
        }
        let val = node[k];
        if (typeof val === "string") {
          if (mayContainUrl(val)) {
            const cv = sanitizeSnapshotText(val, depth, jsonDepth + 1);
            if (cv !== val) {
              val = cv;
              changed = true;
            }
          }
        } else if (typeof val === "number" && !Number.isFinite(val)) {
          val = null;
          changed = true;
        } else if (val && typeof val === "object") {
          if (d + 1 > 32) return null;
          stack.push([val, d + 1]);
        }
        rebuiltEntries.push([nk, val]);
      }
      if (keyRenamed) {
        for (let i = 0; i < keys.length; i += 1) delete node[keys[i]];
        for (let i = 0; i < rebuiltEntries.length; i += 1) {
          const [nk, val] = rebuiltEntries[i];
          Object.defineProperty(node, nk, { value: val, enumerable: true, writable: true, configurable: true });
        }
      } else {
        for (let i = 0; i < rebuiltEntries.length; i += 1) {
          const [nk, val] = rebuiltEntries[i];
          if (node[nk] !== val) {
            Object.defineProperty(node, nk, { value: val, enumerable: true, writable: true, configurable: true });
          }
        }
      }
    }
  }
  if (!changed) return raw;
  try {
    const serialized = JSON.stringify(parsed);
    const leadWs = raw.slice(0, raw.indexOf(trimmed[0]));
    const trailStart = raw.lastIndexOf(trimmed[trimmed.length - 1]) + 1;
    const trailWs = raw.slice(trailStart);
    return `${leadWs}${serialized}${trailWs}`;
  } catch {
    return null;
  }
}

function scrubUrlChunk(chunk, leadBeforeChunk, depth = 0) {
  // Split adjacent spaceless URLs ONLY when a subsequent protocol immediately follows an explicit
  // separator outside an active parameter value's brackets/quotes (so `?token=(https://files.test/PRIVATE)&ok=1`
  // stays intact -> `?token=REDACTED&ok=1` while `https://a.test/,https://o'neil:p@...` still splits cleanly!).
  const splits = [];
  const protoRe = /(?:https?|wss?|ftp):\/\//gi;
  let pm;
  let curSegStart = 0;
  let curLeadCh = leadBeforeChunk;
  while ((pm = protoRe.exec(chunk)) !== null) {
    if (
      pm.index > 0 &&
      URL_SPLIT_SEP_CHARS.includes(chunk[pm.index - 1]) &&
      !isBlockedSplitInParamValue(chunk, curSegStart, pm.index, curLeadCh)
    ) {
      splits.push(pm.index);
      curSegStart = pm.index;
      curLeadCh = chunk[pm.index - 1];
    }
  }
  if (splits.length === 0) {
    const p = peelWrapperTrail(chunk, leadBeforeChunk);
    return sanitizeSingleUrl(p.url, depth) + p.trail;
  }
  let out = "";
  let segStart = 0;
  let leadCh = leadBeforeChunk;
  for (let i = 0; i <= splits.length; i += 1) {
    const rawEnd = i < splits.length ? splits[i] : chunk.length;
    let segEnd = rawEnd;
    let sep = "";
    if (i < splits.length) {
      let cut = rawEnd;
      const minEnd = segStart + 8;
      while (cut > minEnd && /[,.;:!?\])}'([{|}]$/.test(chunk[cut - 1])) cut -= 1;
      segEnd = cut;
      sep = chunk.slice(cut, rawEnd);
    }
    const seg = chunk.slice(segStart, segEnd);
    const p = peelWrapperTrail(seg, leadCh);
    out += sanitizeSingleUrl(p.url, depth) + p.trail + sep;
    segStart = rawEnd;
    leadCh = rawEnd > 0 ? chunk[rawEnd - 1] : "";
  }
  return out;
}

export function sanitizeSnapshotText(rawSnapshot, depth = 0, jsonDepth = 0) {
  if (typeof rawSnapshot !== "string" || !mayContainUrl(rawSnapshot)) return rawSnapshot;
  const jsonOut = trySanitizeJsonText(rawSnapshot, depth, jsonDepth);
  if (jsonOut !== null) return jsonOut;
  const protoRe = new RegExp(PROTO_OR_ESCAPED_RE_TEST.source, "gi");
  let out = "";
  let cursor = 0;
  let m;
  while ((m = protoRe.exec(rawSnapshot)) !== null) {
    const start = m.index;
    if (start < cursor) continue;
    const leadCh = start > 0 ? rawSnapshot[start - 1] : "";
    const end = scanUrlChunkEnd(rawSnapshot, start, leadCh);
    const rawChunk = rawSnapshot.slice(start, end);
    const norm = normalizeJsonEscapesInChunk(rawChunk);
    let scrubbed = norm.ok ? scrubUrlChunk(norm.value, leadCh, depth) : "[url_redacted]";
    if (norm.escaped && leadCh === '"' && /(?:^|[^\\])(?:\\\\)*"/.test(scrubbed)) {
      scrubbed = "[url_redacted]";
    }
    out += rawSnapshot.slice(cursor, start) + scrubbed;
    cursor = end;
    protoRe.lastIndex = end;
  }
  return cursor === 0 ? rawSnapshot : out + rawSnapshot.slice(cursor);
}

export function sanitizeSensitiveUrl(rawUrl) {
  if (typeof rawUrl !== "string") return rawUrl;
  return sanitizeSnapshotText(rawUrl, 0);
}

export function truncateUrlSafe(text, maxChars, { ellipsis = "…" } = {}) {
  if (typeof text !== "string" || text.length <= maxChars) return text;
  // Inspect token spanning the truncation boundary `maxChars`.
  // Do NOT break on single quotes inside URLs (e.g. `https://o'neil:p@...`).
  let tokenStart = maxChars;
  while (tokenStart > 0 && !/[\s"<>]/.test(text[tokenStart - 1])) {
    tokenStart -= 1;
  }
  let tokenEnd = maxChars;
  while (tokenEnd < text.length && !/[\s"<>]/.test(text[tokenEnd])) {
    tokenEnd += 1;
  }
  const spanning = text.slice(tokenStart, tokenEnd);
  const urlIdx = spanning.search(/(?:https?|wss?|ftp):\/\//i);
  if (tokenEnd > maxChars && urlIdx >= 0) {
    const cutAt = tokenStart + urlIdx;
    const prefix = text.slice(0, cutAt);
    const marker = "[url_truncated]";
    if (prefix.length + marker.length <= maxChars) {
      return `${prefix}${marker}`;
    }
    return `${prefix.slice(0, Math.max(0, maxChars - marker.length))}${marker}`;
  }
  return ellipsis ? `${text.slice(0, maxChars)}${ellipsis}` : text.slice(0, maxChars);
}

const MAX_SANITIZE_DEPTH = 32;
const MAX_SANITIZE_NODES = 10_000;

export function sanitizeOutboundToolReceipt(payload) {
  if (typeof payload === "string") return sanitizeSnapshotText(payload);
  if (!payload || typeof payload !== "object") return payload;

  // Hard tree-wide node budget invariant via slot pre-deduction: total materialized nodes across the
  // entire returned tree (root + all containers + all scalars + all "[truncated]"/"[circular]") is
  // ALWAYS strictly <= MAX_SANITIZE_NODES (10,000).
  const ancestors = new WeakSet();
  const rootHolder = { value: null };
  let remaining = MAX_SANITIZE_NODES - 1; // pre-deduct root slot
  const stack = [{ kind: "enter", src: payload, parent: rootHolder, prop: "value", depth: 0 }];

  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame.kind === "exit") {
      ancestors.delete(frame.src);
      continue;
    }
    const { src, parent, prop, depth } = frame;
    // `parent[prop]` is already pre-paid in `remaining`; replacing it in-place adds 0 nodes.
    if (typeof src === "string") {
      parent[prop] = sanitizeSnapshotText(src);
      continue;
    }
    if (!src || typeof src !== "object") {
      parent[prop] = src;
      continue;
    }
    if (ancestors.has(src)) {
      parent[prop] = "[circular]";
      continue;
    }
    if (depth >= MAX_SANITIZE_DEPTH) {
      parent[prop] = "[truncated]";
      continue;
    }

    if (Array.isArray(src)) {
      const n = src.length;
      if (n === 0) {
        parent[prop] = [];
        continue;
      }
      if (remaining <= 0) {
        // Replace pre-paid placeholder slot in-place with "[truncated]" (0 new nodes!).
        parent[prop] = "[truncated]";
        continue;
      }
      ancestors.add(src);
      stack.push({ kind: "exit", src });
      const truncated = n > remaining;
      const take = truncated ? Math.max(0, remaining - 1) : n;
      const slots = take + (truncated ? 1 : 0);
      remaining -= slots;
      const arrOut = new Array(slots);
      parent[prop] = arrOut;
      const childFrames = [];
      for (let i = 0; i < take; i += 1) {
        const item = src[i];
        if (typeof item === "string") {
          arrOut[i] = sanitizeSnapshotText(item);
        } else if (item && typeof item === "object") {
          arrOut[i] = null;
          childFrames.push({ kind: "enter", src: item, parent: arrOut, prop: i, depth: depth + 1 });
        } else {
          arrOut[i] = item;
        }
      }
      if (truncated) {
        arrOut[take] = "[truncated]";
      }
      for (let i = childFrames.length - 1; i >= 0; i -= 1) {
        stack.push(childFrames[i]);
      }
      continue;
    }

    const isSensitive = Boolean(src.errorSensitive);
    let firstExportableKey = null;
    for (const key in src) {
      if (!Object.prototype.hasOwnProperty.call(src, key)) continue;
      if (INTERNAL_RECEIPT_KEYS.has(key)) continue;
      if (isSensitive && (key === "timeoutMs" || key === "modalKind" || key === "modalCloseable")) continue;
      firstExportableKey = key;
      break;
    }
    if (firstExportableKey === null) {
      parent[prop] = {};
      continue;
    }
    if (remaining <= 0) {
      // Replace pre-paid placeholder slot in-place with "[truncated]" (0 new nodes!).
      parent[prop] = "[truncated]";
      continue;
    }
    ancestors.add(src);
    stack.push({ kind: "exit", src });
    const objOut = {};
    parent[prop] = objOut;
    const childFrames = [];

    const commitKey = (key) => {
      const val = src[key];
      const cleanKey = sanitizeSnapshotText(key);
      if (isSensitive && (key === "error" || key === "stderr" || key === "stdout") && typeof val === "string") {
        objOut[cleanKey] = "[已隐藏]";
      } else if ((key === "url" || key === "matchedUrl" || key === "href") && typeof val === "string") {
        objOut[cleanKey] = sanitizeSensitiveUrl(val);
      } else if (typeof val === "string") {
        objOut[cleanKey] = sanitizeSnapshotText(val);
      } else if (val && typeof val === "object") {
        objOut[cleanKey] = null;
        childFrames.push({ kind: "enter", src: val, parent: objOut, prop: cleanKey, depth: depth + 1 });
      } else {
        objOut[cleanKey] = val;
      }
    };

    let pendingKey = null;
    for (const key in src) {
      if (!Object.prototype.hasOwnProperty.call(src, key)) continue;
      if (INTERNAL_RECEIPT_KEYS.has(key)) continue;
      if (isSensitive && (key === "timeoutMs" || key === "modalKind" || key === "modalCloseable")) continue;
      if (pendingKey === null) {
        pendingKey = key;
        continue;
      }
      if (remaining <= 1) {
        objOut.__truncated__ = "[truncated]";
        remaining -= 1;
        pendingKey = null;
        break;
      }
      remaining -= 1;
      commitKey(pendingKey);
      pendingKey = key;
    }
    if (pendingKey !== null) {
      if (remaining >= 1) {
        remaining -= 1;
        commitKey(pendingKey);
      } else {
        parent[prop] = "[truncated]";
        childFrames.length = 0;
      }
    }
    for (let i = childFrames.length - 1; i >= 0; i -= 1) {
      stack.push(childFrames[i]);
    }
  }
  return rootHolder.value;
}

export function buildToolResponseMessage(id, name, response, scheduling = "WHEN_IDLE") {
  const cleanResponse =
    typeof response === "object" && response !== null
      ? sanitizeOutboundToolReceipt(response)
      : { result: response };
  const item = {
    id,
    name,
    response: cleanResponse,
  };
  if (scheduling) {
    item.scheduling = scheduling;
  }
  return {
    toolResponse: {
      functionResponses: [item],
    },
  };
}

const VALID_BROWSER_BATCH_STEP_ACTIONS = new Set([
  "open",
  "new_tab",
  "close_tab",
  "click",
  "fill",
  "type",
  "press",
  "scroll",
  "hover",
  "select",
  "upload",
  "wait",
  "dialog",
  "fetch",
  "back",
  "forward",
  "reload",
  "switch_tab",
  "tabs",
  "read",
  "snapshot",
  "screenshot",
  "url",
  "title",
  "evaluate",
]);

const MAX_BROWSER_BATCH_STEPS = 40;

const VALID_DESKTOP_ACTIONS = new Set([
  "screenshot",
  "click",
  "double_click",
  "right_click",
  "move",
  "drag",
  "scroll",
  "type",
  "key",
  "hotkey",
  "windows",
  "focus",
  "launch",
]);

function isUnparsedRawOnly(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return true;
  const keys = Object.keys(obj);
  return keys.length === 1 && keys[0] === "raw";
}

function extractLaunchUrlRedirect(command) {
  const cmd = String(command || "").trim();
  if (!cmd) return null;
  if (!/^(?:xdg-open|open|google-chrome(?:-stable)?|clouddive-chrome|chromium(?:-browser)?|firefox)\b/i.test(cmd)) {
    return null;
  }
  const urlMatch = /https?:\/\/[^\s"'<>]+/i.exec(cmd);
  if (!urlMatch) return null;
  return urlMatch[0].replace(/['";]+$/, "") || null;
}

export function normalizeCopilotToolCall(name, args = {}) {
  const safeArgs = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const rawOnly = isUnparsedRawOnly(safeArgs);

  if (name === "desktop") {
    const act = typeof safeArgs.action === "string" ? safeArgs.action.trim().toLowerCase() : "";
    if (!act || !VALID_DESKTOP_ACTIONS.has(act)) {
      const reason = rawOnly
        ? "Malformed JSON arguments for desktop tool."
        : act
          ? `Invalid desktop action '${act}'.`
          : "Missing required 'action' for desktop tool.";
      throw new Error(
        `${reason} To open a website call browser with {"action":"open","url":"https://example.com"}; for desktop GUI call e.g. {"action":"click","x":640,"y":400} or {"action":"screenshot"}.`,
      );
    }
    if (act === "launch") {
      const redirectedUrl = extractLaunchUrlRedirect(safeArgs.command);
      if (redirectedUrl) {
        const redirectedArgs = { action: "open", url: redirectedUrl };
        if (typeof safeArgs.intent === "string" && safeArgs.intent.trim()) {
          redirectedArgs.intent = safeArgs.intent.trim();
        }
        return { name: "browser", args: redirectedArgs, redirectedFrom: "desktop.launch" };
      }
    }
    const normalizedDesktop = { ...safeArgs, action: act };
    if (act === "type" && normalizedDesktop.value == null) {
      if (normalizedDesktop.content != null) normalizedDesktop.value = String(normalizedDesktop.content);
      else if (normalizedDesktop.text != null) normalizedDesktop.value = String(normalizedDesktop.text);
    }
    return { name: "desktop", args: normalizedDesktop };
  }

  if (name === "browser") {
    const normalized = { ...safeArgs };
    const rawAct = typeof normalized.action === "string" ? normalized.action.trim().toLowerCase() : "";
    if (rawAct === "list" || rawAct === "list_tabs" || rawAct === "get_tabs") normalized.action = "tabs";
    else if (rawAct === "goto" || rawAct === "navigate" || rawAct === "visit") normalized.action = "open";
    else if (rawAct === "eval") normalized.action = "evaluate";
    else normalized.action = rawAct;

    if (!normalized.action || !VALID_BROWSER_ACTIONS.has(normalized.action)) {
      const reason = rawOnly
        ? "Malformed JSON arguments for browser tool."
        : rawAct
          ? `Invalid browser action '${rawAct}'.`
          : "Missing required 'action' for browser tool.";
      throw new Error(
        `${reason} To open a website call browser with {"action":"open","url":"https://example.com"} or list tabs with {"action":"tabs"}.`,
      );
    }
    if (normalized.action === "open") {
      const openUrl = String(normalized.url || normalized.target || "").trim();
      if (!openUrl) {
        throw new Error(
          'Missing required \'url\' for browser open. Example: {"action":"open","url":"https://example.com"}.',
        );
      }
      normalized.url = openUrl;
    }
    if (normalized.action === "fetch") {
      const fUrl = String(normalized.url || normalized.target || "").trim();
      if (!fUrl) {
        throw new Error(
          'Missing required \'url\' for browser fetch. Example: {"action":"fetch","url":"/api/me"}.',
        );
      }
      normalized.url = fUrl;
    }
    if (normalized.action === "batch") {
      if (!Array.isArray(normalized.steps) || normalized.steps.length === 0) {
        throw new Error(
          'Missing required non-empty \'steps\' array for browser batch. Example: {"action":"batch","steps":[{"action":"click","ref":1},{"action":"snapshot","scope":"viewport"}]}.',
        );
      }
      if (normalized.steps.length > MAX_BROWSER_BATCH_STEPS) {
        throw new Error(`browser batch supports at most ${MAX_BROWSER_BATCH_STEPS} steps (got ${normalized.steps.length}).`);
      }
      const normSteps = [];
      for (let i = 0; i < normalized.steps.length; i += 1) {
        const rawStep = normalized.steps[i];
        if (!rawStep || typeof rawStep !== "object" || Array.isArray(rawStep)) {
          throw new Error(`browser batch step #${i + 1} must be an object.`);
        }
        const rawStepAct = typeof rawStep.action === "string" ? rawStep.action.trim().toLowerCase() : "";
        let stepAct = rawStepAct;
        if (stepAct === "goto" || stepAct === "navigate" || stepAct === "visit") stepAct = "open";
        else if (stepAct === "eval") stepAct = "evaluate";
        if (stepAct === "batch") {
          throw new Error(`browser batch step #${i + 1}: nested 'batch' is not allowed.`);
        }
        if (!stepAct || !VALID_BROWSER_BATCH_STEP_ACTIONS.has(stepAct)) {
          throw new Error(`browser batch step #${i + 1}: invalid action '${rawStepAct}'.`);
        }
        const cleanStep = { ...rawStep, action: stepAct };
        if (stepAct === "open" && !String(cleanStep.url || cleanStep.target || "").trim()) {
          throw new Error(`browser batch step #${i + 1}: missing required 'url' for open.`);
        }
        if (stepAct === "fetch" && !String(cleanStep.url || cleanStep.target || "").trim()) {
          throw new Error(`browser batch step #${i + 1}: missing required 'url' for fetch.`);
        }
        if ((stepAct === "type" || stepAct === "fill") && cleanStep.value == null) {
          if (cleanStep.content != null) cleanStep.value = String(cleanStep.content);
          else if (cleanStep.text != null) cleanStep.value = String(cleanStep.text);
        }
        if ((stepAct === "switch_tab" || stepAct === "close_tab") && cleanStep.index === undefined) {
          if (cleanStep.tab !== undefined) cleanStep.index = cleanStep.tab;
          else if (cleanStep.ref !== undefined) cleanStep.index = cleanStep.ref;
        }
        normSteps.push(cleanStep);
      }
      normalized.steps = normSteps;
      if (normalized.continue_on_error !== undefined) {
        normalized.continue_on_error = Boolean(normalized.continue_on_error);
      }
      return { name: "browser", args: normalized };
    }
    if ((normalized.action === "type" || normalized.action === "fill") && normalized.value == null) {
      if (normalized.content != null) normalized.value = String(normalized.content);
      else if (normalized.text != null) normalized.value = String(normalized.text);
    }
    if ((normalized.action === "switch_tab" || normalized.action === "close_tab") && normalized.index === undefined) {
      if (normalized.tab !== undefined) normalized.index = normalized.tab;
      else if (normalized.ref !== undefined) normalized.index = normalized.ref;
    }
    return { name: "browser", args: normalized };
  }

  if (name === "web_search") {
    const rawQuery = safeArgs.query ?? safeArgs.q ?? safeArgs.keyword ?? safeArgs.keywords ?? safeArgs.text;
    const query = typeof rawQuery === "string" ? rawQuery.trim() : "";
    if (rawOnly || !query) {
      throw new Error('Missing required \'query\' for web_search tool. Example: {"query":"lark-cli install"}.');
    }
    const normalized = { query };
    if (safeArgs.limit !== undefined && safeArgs.limit !== null && safeArgs.limit !== "") {
      const lim = Number(safeArgs.limit);
      if (Number.isFinite(lim)) normalized.limit = Math.max(1, Math.min(10, Math.round(lim)));
    }
    return { name: "web_search", args: normalized };
  }

  if (name === "exec") {
    const command = typeof safeArgs.command === "string" ? safeArgs.command.trim() : "";
    if (rawOnly || !command) {
      throw new Error('Missing required \'command\' for exec tool. Example: {"command":"ls -la"}.');
    }
    return { name: "exec", args: { ...safeArgs, command } };
  }

  if (name === "overlay") {
    const ovType = typeof safeArgs.type === "string" ? safeArgs.type.trim().toLowerCase() : "";
    if (rawOnly || !ovType) {
      throw new Error(
        'Missing required \'type\' for overlay tool (box, cursor, arrow, callout, clear). Example: {"type":"callout","text":"Done"}.',
      );
    }
    return { name: "overlay", args: { ...safeArgs, type: ovType } };
  }

  if (name === "control") {
    if (rawOnly) {
      throw new Error('Malformed JSON arguments for control tool. Example: {"action":"status"} or {"action":"user"}.');
    }
    const act = String(safeArgs.action || "status").trim().toLowerCase();
    return { name: "control", args: { ...safeArgs, action: act } };
  }

  if (name === "feedback") {
    if (rawOnly) {
      throw new Error(
        'Malformed JSON arguments for feedback tool. Example: {"action":"create","type":"feature","title":"...","body":"..."}.',
      );
    }
    const act = String(safeArgs.action || "info").trim().toLowerCase();
    if (act !== "info" && act !== "create") {
      throw new Error('feedback action must be "info" or "create".');
    }
    return {
      name: "feedback",
      args: {
        action: act,
        type: String(safeArgs.type || "feature").trim().toLowerCase(),
        title: String(safeArgs.title || "").trim(),
        body: String(safeArgs.body ?? safeArgs.description ?? "").trim(),
        include_env: safeArgs.include_env !== false,
      },
    };
  }

  throw new Error(`Unsupported copilot tool: ${name}`);
}

export function mapCopilotToolToGatewayRequest(name, args = {}) {
  const norm = normalizeCopilotToolCall(name, args);
  if (norm.name === "desktop") {
    return { method: "POST", path: "/desktop", body: { args: norm.args } };
  }
  if (norm.name === "browser") {
    return { method: "POST", path: "/browser", body: { args: norm.args } };
  }
  if (norm.name === "web_search") {
    return {
      method: "POST",
      path: "/web-search",
      body: {
        query: norm.args.query,
        ...(norm.args.limit !== undefined ? { limit: norm.args.limit } : {}),
      },
    };
  }
  if (norm.name === "exec") {
    return {
      method: "POST",
      path: "/exec",
      body: {
        command: norm.args.command,
        cwd: norm.args.cwd || "/workspace",
        timeoutMs: 60_000,
      },
    };
  }
  if (norm.name === "overlay") {
    return { method: "POST", path: "/overlay", body: norm.args };
  }
  if (norm.name === "control") {
    const act = norm.args.action;
    if (act === "user" || act === "agent") {
      return { method: "POST", path: "/control", body: { control: act } };
    }
    return { method: "GET", path: "/status" };
  }
  if (norm.name === "feedback") {
    if (norm.args.action === "create") {
      return {
        method: "POST",
        path: "/feedback",
        body: {
          type: norm.args.type,
          title: norm.args.title,
          body: norm.args.body,
          includeEnv: norm.args.include_env !== false,
        },
      };
    }
    return { method: "GET", path: "/feedback/meta" };
  }
  throw new Error(`Unsupported copilot tool: ${name}`);
}

// ---------------------------------------------------------------------------
// Shared OpenAI-like event parser (covers OpenAI GA/Beta, Qwen-Omni, GLM-Realtime, Custom)
// ---------------------------------------------------------------------------

function repairTruncatedJsonObject(trimmed) {
  if (!trimmed || !trimmed.startsWith("{")) return null;
  let inString = false;
  let escaped = false;
  const stack = [];
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "\"") {
        inString = false;
      }
    } else {
      if (ch === "\"") {
        inString = true;
      } else if (ch === "{") {
        stack.push("}");
      } else if (ch === "[") {
        stack.push("]");
      } else if (ch === "}" || ch === "]") {
        if (stack.length > 0 && stack[stack.length - 1] === ch) {
          stack.pop();
        } else {
          return null;
        }
      }
    }
  }
  if (!inString && stack.length === 0) return null;
  let candidate = trimmed;
  if (inString) {
    if (escaped) candidate = candidate.slice(0, -1);
    candidate += "\"";
  } else {
    candidate = candidate.replace(/,\s*$/, "");
  }
  if (stack.length > 0) {
    candidate += stack.reverse().join("");
  }
  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {}
  return null;
}

function parseOrRepairObjectJson(trimmed) {
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {}
  return repairTruncatedJsonObject(trimmed);
}

export function safeJsonParse(raw) {
  if (typeof raw !== "string") {
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  }
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
    if (typeof parsed === "string" && parsed.trim().startsWith("{")) {
      const inner = parseOrRepairObjectJson(parsed.trim());
      if (inner) return inner;
    }
    return { raw };
  } catch {
    const repaired = repairTruncatedJsonObject(trimmed);
    if (repaired) return repaired;
    return { raw };
  }
}

function isUsableParsedArgs(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  const keys = Object.keys(obj);
  if (keys.length === 0) return false;
  if (keys.length === 1 && keys[0] === "raw") return false;
  return true;
}

function resolveFunctionCallArguments(doneArgs, bufferedArgs) {
  if (doneArgs && typeof doneArgs === "object" && !Array.isArray(doneArgs)) {
    if (isUsableParsedArgs(doneArgs)) return doneArgs;
    if (typeof bufferedArgs === "string" && bufferedArgs.trim()) {
      const fromBuf = safeJsonParse(bufferedArgs);
      if (isUsableParsedArgs(fromBuf)) return fromBuf;
    }
    return doneArgs;
  }
  const doneStr = typeof doneArgs === "string" ? doneArgs : "";
  const bufStr = typeof bufferedArgs === "string" ? bufferedArgs : "";
  if (doneStr.trim()) {
    const fromDone = safeJsonParse(doneStr);
    if (isUsableParsedArgs(fromDone)) return fromDone;
    if (bufStr.trim()) {
      const fromBuf = safeJsonParse(bufStr);
      if (isUsableParsedArgs(fromBuf)) return fromBuf;
      return bufStr.trim().length > doneStr.trim().length ? fromBuf : fromDone;
    }
    return fromDone;
  }
  if (bufStr.trim()) {
    return safeJsonParse(bufStr);
  }
  return {};
}

function getPendingCallEntry(pendingCalls, callId, itemId) {
  if (!pendingCalls) return null;
  if (callId && pendingCalls.has(callId)) return pendingCalls.get(callId);
  if (itemId && pendingCalls.has(itemId)) return pendingCalls.get(itemId);
  return null;
}

function upsertPendingCallEntry(pendingCalls, { callId = "", itemId = "", name = "", initialArgs = "" } = {}) {
  if (!pendingCalls) return null;
  let entry = getPendingCallEntry(pendingCalls, callId, itemId);
  if (typeof entry === "string") {
    entry = { callId: callId || itemId || "", itemId: itemId || "", name: entry, argsBuffer: "", dispatched: false };
  }
  if (!entry) {
    entry = {
      callId: callId || "",
      itemId: itemId || "",
      name: "",
      argsBuffer: "",
      dispatched: false,
    };
  }
  if (callId) entry.callId = callId;
  if (itemId) entry.itemId = itemId;
  if (name) entry.name = name;
  if (typeof initialArgs === "string" && initialArgs.length > 0 && !entry.argsBuffer) {
    entry.argsBuffer = initialArgs;
  }
  if (entry.callId) pendingCalls.set(entry.callId, entry);
  if (entry.itemId) pendingCalls.set(entry.itemId, entry);
  while (pendingCalls.size > 128) {
    const oldestKey = pendingCalls.keys().next().value;
    pendingCalls.delete(oldestKey);
  }
  return entry;
}

function parseOpenAiFamilyServerMessage(msg, { defaultOutputSampleRate = 24000, pendingCalls } = {}) {
  const events = [];
  if (!msg || typeof msg !== "object") return events;
  const type = String(msg.type || "");

  if (type === "session.updated") {
    events.push({ type: "ready" });
    return events;
  }

  if (type === "error") {
    const errMsg = msg.error?.message || msg.message || JSON.stringify(msg.error || msg);
    events.push({ type: "error", message: String(errMsg) });
    return events;
  }

  if (type === "input_audio_buffer.committed" || type === "input_audio_buffer.cleared") {
    return [{ type: "buffer_reset" }];
  }
  if (type === "input_audio_buffer.speech_started") {
    events.push({ type: "interrupted" });
    return events;
  }

  // Audio chunks across OpenAI GA (`response.output_audio.delta`), Beta/Qwen/GLM (`response.audio.delta`, `audio.delta`)
  if (
    (type === "response.output_audio.delta" ||
      type === "response.audio.delta" ||
      type === "audio.delta") &&
    typeof msg.delta === "string" &&
    msg.delta.length > 0
  ) {
    events.push({ type: "audio", data: msg.delta, sampleRate: defaultOutputSampleRate });
    return events;
  }

  // Output audio / text transcripts
  if (
    (type === "response.output_audio_transcript.delta" ||
      type === "response.audio_transcript.delta" ||
      type === "response.output_text.delta" ||
      type === "response.text.delta") &&
    typeof msg.delta === "string" &&
    msg.delta.length > 0
  ) {
    events.push({ type: "transcript", role: "model", text: msg.delta });
    return events;
  }

  // User input audio transcription
  if (
    type === "conversation.item.input_audio_transcription.completed" &&
    typeof msg.transcript === "string" &&
    msg.transcript.trim()
  ) {
    events.push({ type: "transcript", role: "user", text: msg.transcript.trim() });
    return events;
  }

  // Track function call metadata when announced via `response.output_item.added`
  if (type === "response.output_item.added" && msg.item?.type === "function_call" && pendingCalls) {
    const callId = msg.item.call_id || "";
    const itemId = msg.item.id || "";
    if (callId || itemId) {
      upsertPendingCallEntry(pendingCalls, {
        callId,
        itemId,
        name: msg.item.name || "",
        initialArgs: typeof msg.item.arguments === "string" ? msg.item.arguments : "",
      });
    }
    return events;
  }

  // Accumulate streamed function call argument chunks (`response.function_call_arguments.delta`)
  if (type === "response.function_call_arguments.delta" && pendingCalls) {
    const callId = msg.call_id || "";
    const itemId = msg.item_id || "";
    if ((callId || itemId) && typeof msg.delta === "string" && msg.delta.length > 0) {
      const entry = upsertPendingCallEntry(pendingCalls, { callId, itemId, name: msg.name || "" });
      if (entry && !entry.dispatched) {
        entry.argsBuffer += msg.delta;
      }
    }
    return events;
  }

  // Standard Realtime function call completion (`response.function_call_arguments.done`)
  if (type === "response.function_call_arguments.done") {
    const callId = msg.call_id || "";
    const itemId = msg.item_id || "";
    const entry = getPendingCallEntry(pendingCalls, callId, itemId);
    if (entry && typeof entry === "object" && entry.dispatched) {
      return events;
    }
    const name = msg.name || (typeof entry === "string" ? entry : entry?.name) || "";
    const bufferedArgs = entry && typeof entry === "object" ? entry.argsBuffer : "";
    const finalCid =
      callId ||
      (entry && typeof entry === "object" ? entry.callId : "") ||
      itemId ||
      (entry && typeof entry === "object" ? entry.itemId : "") ||
      `call_${Date.now()}`;
    if (name) {
      const tracked = upsertPendingCallEntry(pendingCalls, {
        callId: callId || (entry && typeof entry === "object" ? entry.callId : "") || finalCid,
        itemId: itemId || (entry && typeof entry === "object" ? entry.itemId : ""),
        name,
      });
      if (tracked) {
        tracked.dispatched = true;
        tracked.argsBuffer = "";
      }
      events.push({
        type: "tool_call",
        id: finalCid,
        name,
        args: resolveFunctionCallArguments(msg.arguments, bufferedArgs),
      });
    }
    return events;
  }

  // GLM / alternative format where `response.output_item.done` or top-level `tool_calls` delivers calls
  if (type === "response.output_item.done" && msg.item?.type === "function_call") {
    const callId = msg.item.call_id || "";
    const itemId = msg.item.id || "";
    const entry = getPendingCallEntry(pendingCalls, callId, itemId);
    if (entry && typeof entry === "object" && entry.dispatched) {
      return events;
    }
    const name = msg.item.name || (typeof entry === "string" ? entry : entry?.name) || "";
    const bufferedArgs = entry && typeof entry === "object" ? entry.argsBuffer : "";
    const finalCid =
      callId ||
      (entry && typeof entry === "object" ? entry.callId : "") ||
      itemId ||
      (entry && typeof entry === "object" ? entry.itemId : "") ||
      `call_${Date.now()}`;
    if (name) {
      const tracked = upsertPendingCallEntry(pendingCalls, {
        callId: callId || (entry && typeof entry === "object" ? entry.callId : "") || finalCid,
        itemId: itemId || (entry && typeof entry === "object" ? entry.itemId : ""),
        name,
      });
      if (tracked) {
        tracked.dispatched = true;
        tracked.argsBuffer = "";
      }
      events.push({
        type: "tool_call",
        id: finalCid,
        name,
        args: resolveFunctionCallArguments(msg.item.arguments, bufferedArgs),
      });
    }
    return events;
  }

  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      const fn = tc.function || tc;
      if (fn?.name) {
        events.push({
          type: "tool_call",
          id: tc.id || tc.call_id || `call_${Date.now()}`,
          name: fn.name,
          args: safeJsonParse(fn.arguments),
        });
      }
    }
    return events;
  }

  if (type === "response.done" || type === "response.cancelled") {
    const cancelled = type === "response.cancelled" || ["cancelled", "failed", "incomplete"].includes(msg.response?.status);
    if (!cancelled && Array.isArray(msg.response?.output)) {
      for (const item of msg.response.output) {
        if (item.type === "function_call" && item.status !== "cancelled") {
          events.push(...parseOpenAiFamilyServerMessage({ type: "response.output_item.done", item }, { pendingCalls }));
        }
      }
    }
    events.push({ type: "turn_complete", interactionStatus: "IDLE", cancelled });
    return events;
  }

  return events;
}

function appendModelQuery(baseUrl, model) {
  if (!model) return baseUrl;
  try {
    const u = new URL(baseUrl);
    if (!u.searchParams.has("model")) {
      u.searchParams.set("model", model);
    }
    return u.toString();
  } catch {
    return baseUrl;
  }
}

// ---------------------------------------------------------------------------
// 5 Provider Adapters: gemini, qwen, glm, openai, custom
// ---------------------------------------------------------------------------

let eventCounter = 0;
const nextEventId = () => `cd_${Date.now()}_${++eventCounter}`;

export const PROVIDER_ADAPTERS = {
  gemini: {
    id: "gemini",
    label: "Gemini 4 Live",
    regionHint: "Google",
    envKeys: ["GEMINI_API_KEY"],
    defaultModel: DEFAULT_LIVE_MODEL,
    defaultVoice: DEFAULT_LIVE_VOICE,
    voices: ["Aoede", "Kore", "Puck", "Charon", "Fenrir"],
    inputSampleRate: 16000,
    outputSampleRate: 24000,
    buildConnection({ apiKey, wsUrl }) {
      const base = wsUrl || GEMINI_LIVE_WS_BASE;
      const sep = base.includes("?") ? "&" : "?";
      return {
        url: `${base}${sep}key=${encodeURIComponent(apiKey)}`,
        headers: {},
      };
    },
    buildSetupMessages({ model, voice, languageCode, systemInstruction, tools }) {
      return [
        buildGeminiSetupMessage({
          model: model || DEFAULT_LIVE_MODEL,
          voice: voice || DEFAULT_LIVE_VOICE,
          languageCode: languageCode || DEFAULT_LIVE_LANGUAGE,
          systemInstruction,
          tools: tools || COPILOT_FUNCTION_DECLARATIONS,
        }),
      ];
    },
    buildAudioMessage(base64Pcm) {
      return buildRealtimeAudioMessage(base64Pcm);
    },
    buildAudioEndMessage() {
      return { realtimeInput: { audioStreamEnd: true } };
    },
    buildVideoMessages(base64Jpeg) {
      return [buildRealtimeVideoMessage(base64Jpeg)];
    },
    buildTextMessages(text) {
      return [buildRealtimeTextMessage(text)];
    },
    buildToolResponseMessages(callId, name, payload) {
      return [buildToolResponseMessage(callId, name, payload, "WHEN_IDLE")];
    },
    buildCancelMessage() {
      return null;
    },
    parseServerMessage(msg) {
      const events = [];
      if (!msg || typeof msg !== "object") return events;
      if (msg.setupComplete) {
        events.push({ type: "ready" });
        return events;
      }
      if (msg.goAway) {
        events.push({ type: "go_away", timeLeft: msg.goAway.timeLeft });
      }
      if (msg.error) {
        events.push({ type: "error", message: msg.error.message || JSON.stringify(msg.error) });
      }
      const sc = msg.serverContent;
      if (sc) {
        if (sc.interrupted) events.push({ type: "interrupted" });
        if (sc.inputTranscription?.text) {
          events.push({ type: "transcript", role: "user", text: sc.inputTranscription.text });
        }
        if (sc.outputTranscription?.text) {
          events.push({ type: "transcript", role: "model", text: sc.outputTranscription.text });
        }
        if (Array.isArray(sc.modelTurn?.parts)) {
          for (const part of sc.modelTurn.parts) {
            if (part.inlineData?.data) {
              const rateMatch = /rate=(\d+)/i.exec(String(part.inlineData.mimeType || ""));
              events.push({
                type: "audio",
                data: part.inlineData.data,
                sampleRate: rateMatch ? Number(rateMatch[1]) : 24000,
              });
            }
            if (part.text && !part.thought) {
              events.push({ type: "transcript", role: "model", text: part.text });
            }
          }
        }
        if (sc.turnComplete || sc.interactionStatus) {
          events.push({
            type: "turn_complete",
            turnComplete: Boolean(sc.turnComplete),
            interactionStatus: sc.interactionStatus || null,
          });
        }
      }
      if (Array.isArray(msg.toolCall?.functionCalls)) {
        for (const call of msg.toolCall.functionCalls) {
          events.push({
            type: "tool_call",
            id: call.id,
            name: call.name,
            args: call.args || {},
          });
        }
      }
      return events;
    },
  },

  qwen: {
    id: "qwen",
    label: "通义千问 Qwen-Omni（国内直连）",
    regionHint: "国内直连",
    envKeys: ["DASHSCOPE_API_KEY"],
    defaultModel: "qwen3.8-omni-flash-realtime",
    defaultVoice: "Tina",
    voices: ["Tina", "Serena", "Ryan", "Aiden"],
    inputSampleRate: 16000,
    outputSampleRate: 24000,
    buildConnection({ apiKey, model, wsUrl }) {
      const base = wsUrl || QWEN_REALTIME_WS_BASE;
      return {
        url: appendModelQuery(base, model || "qwen3.8-omni-flash-realtime"),
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
      };
    },
    buildSetupMessages({ model = "qwen3.8-omni-flash-realtime", voice, languageCode, systemInstruction, tools }) {
      return [
        {
          event_id: nextEventId(),
          type: "session.update",
          session: {
            modalities: ["text", "audio"],
            instructions: systemInstruction || buildDefaultSystemInstruction(languageCode),
            voice: voice || "Tina",
            input_audio_format: "pcm16",
            output_audio_format: "pcm24",
            input_audio_transcription: { model: "qwen3-asr-flash-realtime" },
            turn_detection: {
              type: /^qwen3\.[58]-omni/i.test(model) ? "semantic_vad" : "server_vad",
              threshold: 0.5,
              silence_duration_ms: 600,
            },
            tools: toOpenAiTools(tools || COPILOT_FUNCTION_DECLARATIONS),
          },
        },
      ];
    },
    buildAudioMessage(base64Pcm) {
      return {
        event_id: nextEventId(),
        type: "input_audio_buffer.append",
        audio: base64Pcm,
      };
    },
    buildAudioEndMessage() {
      // VAD commits automatically. An explicit empty commit causes an upstream error.
      return null;
    },
    buildVideoMessages(base64Jpeg, { hasSentAudio = false } = {}) {
      // DashScope official requirement: at least one `input_audio_buffer.append` must precede `input_image_buffer.append`.
      const out = [];
      if (!hasSentAudio) {
        out.push({
          event_id: nextEventId(),
          type: "input_audio_buffer.append",
          audio: SILENT_PCM16_100MS_B64,
        });
      }
      out.push({
        event_id: nextEventId(),
        type: "input_image_buffer.append",
        image: base64Jpeg,
      });
      return out;
    },
    buildTextMessages(text) {
      return [
        {
          event_id: nextEventId(),
          type: "conversation.item.create",
          item: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: String(text) }],
          },
        },
        { event_id: nextEventId(), type: "response.create" },
      ];
    },
    buildToolResponseMessages(callId, _name, payload) {
      const cleanPayload = typeof payload === "string" ? sanitizeSnapshotText(payload) : JSON.stringify(sanitizeOutboundToolReceipt(payload));
      return [
        {
          event_id: nextEventId(),
          type: "conversation.item.create",
          item: {
            type: "function_call_output",
            call_id: callId,
            output: cleanPayload,
          },
        },
        { event_id: nextEventId(), type: "response.create" },
      ];
    },
    buildCancelMessage() {
      return { event_id: nextEventId(), type: "response.cancel" };
    },
    parseServerMessage(msg, state) {
      return parseOpenAiFamilyServerMessage(msg, { defaultOutputSampleRate: 24000, pendingCalls: state?.pendingCalls });
    },
  },

  glm: {
    id: "glm",
    label: "智谱 GLM-Realtime（国内直连）",
    regionHint: "国内直连",
    envKeys: ["ZHIPU_API_KEY"],
    defaultModel: "glm-realtime-air",
    defaultVoice: "tongtong",
    voices: ["tongtong", "xiaochen", "chuichui", "jam"],
    inputSampleRate: 16000,
    outputSampleRate: 24000,
    buildConnection({ apiKey, wsUrl }) {
      return {
        url: wsUrl || GLM_REALTIME_WS_BASE,
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
      };
    },
    buildSetupMessages({ model, voice, languageCode, systemInstruction, tools }) {
      return [
        {
          event_id: nextEventId(),
          type: "session.update",
          session: {
            model: model || "glm-realtime-air",
            modalities: ["text", "audio"],
            instructions: systemInstruction || buildDefaultSystemInstruction(languageCode),
            voice: voice || "tongtong",
            input_audio_format: "pcm16",
            output_audio_format: "pcm",
            turn_detection: { type: "server_vad" },
            beta_fields: {
              chat_mode: "video_passive",
              tts_source: "e2e",
              auto_search: false,
            },
            tools: toOpenAiTools(tools || COPILOT_FUNCTION_DECLARATIONS),
          },
        },
      ];
    },
    buildAudioMessage(base64Pcm) {
      return {
        event_id: nextEventId(),
        type: "input_audio_buffer.append",
        audio: base64Pcm,
      };
    },
    buildAudioEndMessage() {
      // VAD commits automatically. An explicit empty commit causes an upstream error.
      return null;
    },
    buildVideoMessages(base64Jpeg) {
      return [
        {
          event_id: nextEventId(),
          type: "input_audio_buffer.append_video_frame",
          video_frame: base64Jpeg,
        },
      ];
    },
    buildTextMessages(text) {
      return [
        {
          event_id: nextEventId(),
          type: "conversation.item.create",
          item: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: String(text) }],
          },
        },
        { event_id: nextEventId(), type: "response.create" },
      ];
    },
    buildToolResponseMessages(callId, _name, payload) {
      const cleanPayload = typeof payload === "string" ? sanitizeSnapshotText(payload) : JSON.stringify(sanitizeOutboundToolReceipt(payload));
      return [
        {
          event_id: nextEventId(),
          type: "conversation.item.create",
          item: {
            type: "function_call_output",
            call_id: callId,
            output: cleanPayload,
          },
        },
        { event_id: nextEventId(), type: "response.create" },
      ];
    },
    buildCancelMessage() {
      return { event_id: nextEventId(), type: "response.cancel" };
    },
    parseServerMessage(msg, state) {
      return parseOpenAiFamilyServerMessage(msg, { defaultOutputSampleRate: 24000, pendingCalls: state?.pendingCalls });
    },
  },

  openai: {
    id: "openai",
    label: "OpenAI Realtime",
    regionHint: "OpenAI",
    envKeys: ["OPENAI_API_KEY"],
    defaultModel: "gpt-realtime",
    defaultVoice: "alloy",
    voices: ["alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse"],
    inputSampleRate: 24000,
    outputSampleRate: 24000,
    buildConnection({ apiKey, model, wsUrl }) {
      const base = wsUrl || OPENAI_REALTIME_WS_BASE;
      return {
        url: appendModelQuery(base, model || "gpt-realtime"),
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
      };
    },
    buildSetupMessages({ model, voice, languageCode, systemInstruction, tools }) {
      return [
        {
          type: "session.update",
          session: {
            type: "realtime",
            model: model || "gpt-realtime",
            instructions: systemInstruction || buildDefaultSystemInstruction(languageCode),
            output_modalities: ["audio"],
            audio: {
              input: {
                format: { type: "audio/pcm", rate: 24000 },
                transcription: { model: "gpt-4o-mini-transcribe" },
                turn_detection: { type: "server_vad" },
              },
              output: {
                format: { type: "audio/pcm", rate: 24000 },
                voice: voice || "alloy",
              },
            },
            tools: toOpenAiTools(tools || COPILOT_FUNCTION_DECLARATIONS),
          },
        },
      ];
    },
    buildAudioMessage(base64Pcm) {
      return {
        type: "input_audio_buffer.append",
        audio: base64Pcm,
      };
    },
    buildAudioEndMessage() {
      // VAD commits automatically. An explicit empty commit causes an upstream error.
      return null;
    },
    buildVideoMessages(base64Jpeg) {
      return [
        {
          type: "conversation.item.create",
          item: {
            type: "message",
            role: "user",
            content: [
              {
                type: "input_image",
                image_url: `data:image/jpeg;base64,${base64Jpeg}`,
              },
            ],
          },
        },
      ];
    },
    buildTextMessages(text) {
      return [
        {
          type: "conversation.item.create",
          item: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: String(text) }],
          },
        },
        { type: "response.create" },
      ];
    },
    buildToolResponseMessages(callId, _name, payload) {
      const cleanPayload = typeof payload === "string" ? sanitizeSnapshotText(payload) : JSON.stringify(sanitizeOutboundToolReceipt(payload));
      return [
        {
          type: "conversation.item.create",
          item: {
            type: "function_call_output",
            call_id: callId,
            output: cleanPayload,
          },
        },
        { type: "response.create" },
      ];
    },
    buildCancelMessage() {
      return { type: "response.cancel" };
    },
    parseServerMessage(msg, state) {
      return parseOpenAiFamilyServerMessage(msg, { defaultOutputSampleRate: 24000, pendingCalls: state?.pendingCalls });
    },
  },

  custom: {
    id: "custom",
    label: "自定义 Realtime 端点",
    regionHint: "Custom",
    envKeys: ["CLOUDDIVE_LIVE_WS_URL", "CLOUDDIVE_LIVE_API_KEY"],
    defaultModel: "gpt-realtime",
    defaultVoice: "alloy",
    voices: ["alloy", "echo", "shimmer", "Tina", "Aoede"],
    inputSampleRate: 24000,
    outputSampleRate: 24000,
    buildConnection({ apiKey, model, wsUrl }) {
      const base = wsUrl || "";
      if (!base) throw new Error("CLOUDDIVE_LIVE_WS_URL is required for custom provider.");
      const headers = {};
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      return {
        url: appendModelQuery(base, model || ""),
        headers,
      };
    },
    buildSetupMessages({ model, voice, languageCode, systemInstruction, tools }) {
      const session = {
        type: "realtime",
        modalities: ["text", "audio"],
        instructions: systemInstruction || buildDefaultSystemInstruction(languageCode),
        voice: voice || "alloy",
        input_audio_format: "pcm16",
        output_audio_format: "pcm16",
        turn_detection: { type: "server_vad" },
        tools: toOpenAiTools(tools || COPILOT_FUNCTION_DECLARATIONS),
      };
      if (model) session.model = model;
      return [{ type: "session.update", session }];
    },
    buildAudioMessage(base64Pcm) {
      return { type: "input_audio_buffer.append", audio: base64Pcm };
    },
    buildAudioEndMessage() {
      // VAD commits automatically. An explicit empty commit causes an upstream error.
      return null;
    },
    buildVideoMessages(base64Jpeg) {
      return [
        {
          type: "conversation.item.create",
          item: {
            type: "message",
            role: "user",
            content: [{ type: "input_image", image_url: `data:image/jpeg;base64,${base64Jpeg}` }],
          },
        },
      ];
    },
    buildTextMessages(text) {
      return [
        {
          type: "conversation.item.create",
          item: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: String(text) }],
          },
        },
        { type: "response.create" },
      ];
    },
    buildToolResponseMessages(callId, _name, payload) {
      const cleanPayload = typeof payload === "string" ? sanitizeSnapshotText(payload) : JSON.stringify(sanitizeOutboundToolReceipt(payload));
      return [
        {
          type: "conversation.item.create",
          item: {
            type: "function_call_output",
            call_id: callId,
            output: cleanPayload,
          },
        },
        { type: "response.create" },
      ];
    },
    buildCancelMessage() {
      return { type: "response.cancel" };
    },
    parseServerMessage(msg, state) {
      return parseOpenAiFamilyServerMessage(msg, { defaultOutputSampleRate: 24000, pendingCalls: state?.pendingCalls });
    },
  },
};

export const PROVIDER_ORDER = ["qwen", "glm", "gemini", "openai", "custom"];

/**
 * Resolve runtime configuration & public-safe provider catalog from env + optional overrides.
 * `publicInfo` NEVER includes any API key, key prefix, or secret URL token.
 */
export function resolveLiveProviderConfig(env = process.env, overrides = {}) {
  const get = (k) => String(env?.[k] ?? "").trim();

  const credMap = {
    qwen: {
      apiKey: (overrides.provider === "qwen" && overrides.apiKey) || overrides.dashscopeApiKey || get("DASHSCOPE_API_KEY"),
      model: (overrides.provider === "qwen" && overrides.model) || get("CLOUDDIVE_LIVE_QWEN_MODEL") || PROVIDER_ADAPTERS.qwen.defaultModel,
      wsUrl: (overrides.provider === "qwen" && overrides.wsUrl) || get("DASHSCOPE_REALTIME_URL") || "",
      voice: (overrides.provider === "qwen" && overrides.voice) || PROVIDER_ADAPTERS.qwen.defaultVoice,
    },
    glm: {
      apiKey: (overrides.provider === "glm" && overrides.apiKey) || overrides.zhipuApiKey || get("ZHIPU_API_KEY"),
      model: (overrides.provider === "glm" && overrides.model) || get("CLOUDDIVE_LIVE_GLM_MODEL") || PROVIDER_ADAPTERS.glm.defaultModel,
      wsUrl: (overrides.provider === "glm" && overrides.wsUrl) || get("GLM_REALTIME_URL") || "",
      voice: (overrides.provider === "glm" && overrides.voice) || PROVIDER_ADAPTERS.glm.defaultVoice,
    },
    gemini: {
      apiKey: (overrides.provider === "gemini" && overrides.apiKey) || overrides.geminiApiKey || get("GEMINI_API_KEY"),
      model: (overrides.provider === "gemini" && overrides.model) || get("CLOUDDIVE_LIVE_GEMINI_MODEL") || PROVIDER_ADAPTERS.gemini.defaultModel,
      wsUrl: (overrides.provider === "gemini" && overrides.wsUrl) || get("GEMINI_REALTIME_URL") || "",
      voice: (overrides.provider === "gemini" && overrides.voice) || PROVIDER_ADAPTERS.gemini.defaultVoice,
    },
    openai: {
      apiKey: (overrides.provider === "openai" && overrides.apiKey) || overrides.openaiApiKey || get("OPENAI_API_KEY"),
      model: (overrides.provider === "openai" && overrides.model) || get("CLOUDDIVE_LIVE_OPENAI_MODEL") || PROVIDER_ADAPTERS.openai.defaultModel,
      wsUrl: (overrides.provider === "openai" && overrides.wsUrl) || get("OPENAI_REALTIME_URL") || "",
      voice: (overrides.provider === "openai" && overrides.voice) || PROVIDER_ADAPTERS.openai.defaultVoice,
    },
    custom: {
      apiKey: (overrides.provider === "custom" && overrides.apiKey) || overrides.customApiKey || get("CLOUDDIVE_LIVE_API_KEY"),
      model: (overrides.provider === "custom" && overrides.model) || get("CLOUDDIVE_LIVE_MODEL") || PROVIDER_ADAPTERS.custom.defaultModel,
      wsUrl: overrides.wsUrl || overrides.customWsUrl || get("CLOUDDIVE_LIVE_WS_URL"),
      voice: (overrides.provider === "custom" && overrides.voice) || get("CLOUDDIVE_LIVE_VOICE") || PROVIDER_ADAPTERS.custom.defaultVoice,
    },
  };

  // Allow explicit CLOUDDIVE_LIVE_MODEL override for active non-gemini provider when provider is explicitly set.
  // Normalize "auto" (case-insensitive) as unset so CNB Web Trigger select forms can safely pass value "auto".
  const explicitProviderRaw = String(overrides.provider || get("CLOUDDIVE_LIVE_PROVIDER") || "").trim().toLowerCase();
  const explicitProvider = explicitProviderRaw === "auto" ? "" : explicitProviderRaw;
  if (explicitProvider && credMap[explicitProvider]) {
    if (overrides.model) credMap[explicitProvider].model = overrides.model;
    else if (get("CLOUDDIVE_LIVE_MODEL")) credMap[explicitProvider].model = get("CLOUDDIVE_LIVE_MODEL");
    if (overrides.voice) credMap[explicitProvider].voice = overrides.voice;
    else if (get("CLOUDDIVE_LIVE_VOICE")) credMap[explicitProvider].voice = get("CLOUDDIVE_LIVE_VOICE");
  }

  const providers = PROVIDER_ORDER.map((id) => {
    const adapter = PROVIDER_ADAPTERS[id];
    const cfg = credMap[id];
    const configured = id === "custom" ? Boolean(cfg.wsUrl) : Boolean(cfg.apiKey);
    return {
      id,
      label: adapter.label,
      regionHint: adapter.regionHint,
      configured,
      model: cfg.model,
      defaultVoice: cfg.voice,
      voices: adapter.voices,
      inputSampleRate: adapter.inputSampleRate,
      outputSampleRate: adapter.outputSampleRate,
    };
  });

  const configuredList = providers.filter((p) => p.configured);
  let defaultProvider = null;
  if (explicitProvider) {
    const hit = configuredList.find((p) => p.id === explicitProvider);
    if (hit) defaultProvider = hit.id;
  }
  if (!defaultProvider && configuredList.length > 0) {
    defaultProvider = configuredList[0].id;
  }

  const rawOverrideLang = String(overrides.languageCode || "").trim();
  const resolvedLanguageCode =
    rawOverrideLang && rawOverrideLang.toLowerCase() !== "auto"
      ? rawOverrideLang
      : deriveDefaultLiveLanguage(env);

  return {
    publicInfo: {
      ok: true,
      available: configuredList.length > 0,
      defaultProvider,
      languageCode: resolvedLanguageCode,
      providers,
      configuredProviders: configuredList.map((p) => p.id),
    },
    credentials: credMap,
  };
}

// ---------------------------------------------------------------------------
// Zero-Dependency RFC 6455 Client WebSocket (supports custom headers + HTTPS_PROXY)
// ---------------------------------------------------------------------------

function encodeMaskedWsFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf);
  const len = payload.length;
  const mask = randomBytes(4);
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(6);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | len;
    mask.copy(header, 2);
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(8);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.allocUnsafe(14);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    mask.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    masked[i] = payload[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, masked]);
}

function shouldBypassProxy(hostname, env) {
  const raw = String(env?.NO_PROXY || env?.no_proxy || "").trim();
  if (!raw) return false;
  const host = hostname.toLowerCase();
  for (const part of raw.split(",")) {
    const rule = part.trim().toLowerCase();
    if (!rule) continue;
    if (rule === "*") return true;
    const clean = rule.startsWith(".") ? rule.slice(1) : rule;
    if (host === clean || host.endsWith("." + clean)) return true;
  }
  return false;
}

function resolveProxyUrl(targetUrl, env) {
  if (shouldBypassProxy(targetUrl.hostname, env)) return null;
  const isSecure = targetUrl.protocol === "wss:" || targetUrl.protocol === "https:";
  const raw = isSecure
    ? (env?.HTTPS_PROXY || env?.https_proxy || env?.HTTP_PROXY || env?.http_proxy || "")
    : (env?.HTTP_PROXY || env?.http_proxy || "");
  if (!raw.trim()) return null;
  try {
    return new URL(raw.trim());
  } catch {
    return null;
  }
}

export function connectUpstreamWebSocket(wsUrl, { headers = {}, timeoutMs = 15_000, env = process.env } = {}) {
  const emitter = new EventEmitter();
  emitter.readyState = 0; // 0=CONNECTING, 1=OPEN, 2=CLOSING, 3=CLOSED

  const target = new URL(wsUrl);
  const isSecure = target.protocol === "wss:";
  const targetPort = Number(target.port || (isSecure ? 443 : 80));
  const proxy = resolveProxyUrl(target, env);

  let sock = null;
  let closed = false;
  let upgraded = false;
  let rx = Buffer.alloc(0);
  let fragOpcode = 0;
  let fragChunks = [];

  const fail = (err) => {
    if (closed) return;
    closed = true;
    emitter.readyState = 3;
    try { sock?.destroy(); } catch {}
    emitter.emit("error", err instanceof Error ? err : new Error(String(err)));
    emitter.emit("close", { code: 1006, reason: err instanceof Error ? err.message : String(err) });
  };

  const finishClose = (code = 1000, reason = "") => {
    if (closed) return;
    closed = true;
    emitter.readyState = 3;
    try { sock?.destroy(); } catch {}
    emitter.emit("close", { code, reason });
  };

  const handshakeTimer = setTimeout(() => {
    if (!upgraded && !closed) {
      fail(new Error(`Upstream WebSocket handshake timed out after ${timeoutMs}ms`));
    }
  }, timeoutMs);
  handshakeTimer.unref?.();

  const expectedKey = randomBytes(16).toString("base64");
  const expectedAccept = createHash("sha1").update(expectedKey + WS_GUID).digest("base64");

  const startWsHandshake = (transport) => {
    sock = transport;
    sock.setNoDelay?.(true);
    const pathAndQuery = `${target.pathname || "/"}${target.search || ""}`;
    const hostHeader = (isSecure && targetPort === 443) || (!isSecure && targetPort === 80)
      ? target.hostname
      : `${target.hostname}:${targetPort}`;
    const lines = [
      `GET ${pathAndQuery} HTTP/1.1`,
      `Host: ${hostHeader}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${expectedKey}`,
      "Sec-WebSocket-Version: 13",
    ];
    for (const [k, v] of Object.entries(headers || {})) {
      if (v !== undefined && v !== null && String(v).length > 0) {
        lines.push(`${k}: ${v}`);
      }
    }
    transport.write(`${lines.join("\r\n")}\r\n\r\n`);

    const pumpFrames = () => {
      const { frames, remaining } = decodeWsFrames(rx);
      rx = remaining;
      for (const f of frames) {
        if (f.opcode === 0x08) {
          let code = 1000;
          let reason = "";
          if (f.payload.length >= 2) {
            code = f.payload.readUInt16BE(0);
            reason = f.payload.subarray(2).toString("utf8");
          }
          try { transport.write(encodeMaskedWsFrame(0x08, f.payload.subarray(0, 2))); } catch {}
          finishClose(code, reason);
          return;
        }
        if (f.opcode === 0x09) {
          try { transport.write(encodeMaskedWsFrame(0x0a, f.payload)); } catch {}
          continue;
        }
        if (f.opcode === 0x0a) continue;

        if (f.opcode === 0x01 || f.opcode === 0x02) {
          if (f.fin) {
            emitter.emit("message", f.opcode === 0x01 ? f.payload.toString("utf8") : f.payload);
          } else {
            fragOpcode = f.opcode;
            fragChunks = [f.payload];
          }
        } else if (f.opcode === 0x00 && fragOpcode) {
          fragChunks.push(f.payload);
          if (f.fin) {
            const joined = Buffer.concat(fragChunks);
            const op = fragOpcode;
            fragOpcode = 0;
            fragChunks = [];
            emitter.emit("message", op === 0x01 ? joined.toString("utf8") : joined);
          }
        }
      }
    };

    transport.on("data", (chunk) => {
      if (closed) return;
      rx = rx.length ? Buffer.concat([rx, chunk]) : chunk;
      if (!upgraded) {
        const sep = rx.indexOf("\r\n\r\n");
        if (sep < 0) return;
        const headStr = rx.subarray(0, sep).toString("latin1");
        rx = rx.subarray(sep + 4);
        const statusLine = headStr.split("\r\n")[0] || "";
        if (!statusLine.includes(" 101 ")) {
          clearTimeout(handshakeTimer);
          fail(new Error(`Upstream WebSocket rejected (${statusLine})`));
          return;
        }
        const acceptLine = headStr
          .split("\r\n")
          .find((l) => l.toLowerCase().startsWith("sec-websocket-accept:"));
        if (acceptLine) {
          const gotAccept = acceptLine.split(":").slice(1).join(":").trim();
          if (gotAccept !== expectedAccept) {
            clearTimeout(handshakeTimer);
            fail(new Error("Upstream WebSocket Sec-WebSocket-Accept mismatch"));
            return;
          }
        }
        upgraded = true;
        clearTimeout(handshakeTimer);
        emitter.readyState = 1;
        emitter.emit("open");
      }
      if (rx.length) pumpFrames();
    });

    transport.on("error", (err) => {
      clearTimeout(handshakeTimer);
      fail(err);
    });
    transport.on("close", () => {
      clearTimeout(handshakeTimer);
      finishClose(1006, "");
    });
  };

  if (proxy) {
    const proxyPort = Number(proxy.port || (proxy.protocol === "https:" ? 443 : 80));
    const proxySock = net.connect({ host: proxy.hostname, port: proxyPort });
    let proxyRx = Buffer.alloc(0);
    proxySock.on("error", (err) => {
      clearTimeout(handshakeTimer);
      fail(new Error(`Proxy connect error: ${err.message}`));
    });
    proxySock.on("connect", () => {
      const authLines = [];
      if (proxy.username || proxy.password) {
        const cred = Buffer.from(
          `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
        ).toString("base64");
        authLines.push(`Proxy-Authorization: Basic ${cred}`);
      }
      const reqLines = [
        `CONNECT ${target.hostname}:${targetPort} HTTP/1.1`,
        `Host: ${target.hostname}:${targetPort}`,
        ...authLines,
      ];
      proxySock.write(`${reqLines.join("\r\n")}\r\n\r\n`);
    });
    const onProxyData = (chunk) => {
      proxyRx = proxyRx.length ? Buffer.concat([proxyRx, chunk]) : chunk;
      const sep = proxyRx.indexOf("\r\n\r\n");
      if (sep < 0) return;
      proxySock.removeListener("data", onProxyData);
      const statusLine = proxyRx.subarray(0, sep).toString("latin1").split("\r\n")[0] || "";
      const extra = proxyRx.subarray(sep + 4);
      if (!/ 200 /.test(statusLine)) {
        clearTimeout(handshakeTimer);
        fail(new Error(`Proxy CONNECT failed (${statusLine})`));
        return;
      }
      if (isSecure) {
        const tlsSock = tls.connect({ socket: proxySock, servername: target.hostname });
        tlsSock.once("secureConnect", () => startWsHandshake(tlsSock));
        tlsSock.on("error", (err) => {
          clearTimeout(handshakeTimer);
          fail(err);
        });
      } else {
        if (extra.length) rx = extra;
        startWsHandshake(proxySock);
      }
    };
    proxySock.on("data", onProxyData);
  } else if (isSecure) {
    const tlsSock = tls.connect({ host: target.hostname, port: targetPort, servername: target.hostname });
    tlsSock.once("secureConnect", () => startWsHandshake(tlsSock));
    tlsSock.on("error", (err) => {
      clearTimeout(handshakeTimer);
      fail(err);
    });
  } else {
    const rawSock = net.connect({ host: target.hostname, port: targetPort });
    rawSock.once("connect", () => startWsHandshake(rawSock));
    rawSock.on("error", (err) => {
      clearTimeout(handshakeTimer);
      fail(err);
    });
  }

  emitter.send = (data) => {
    if (closed || emitter.readyState !== 1 || !sock || sock.destroyed) return;
    const isBuf = Buffer.isBuffer(data);
    sock.write(encodeMaskedWsFrame(isBuf ? 0x02 : 0x01, isBuf ? data : Buffer.from(String(data), "utf8")));
  };

  emitter.close = (code = 1000, reason = "") => {
    if (closed) return;
    emitter.readyState = 2;
    try {
      const reasonBuf = Buffer.from(String(reason || ""), "utf8").subarray(0, 120);
      const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      sock?.write(encodeMaskedWsFrame(0x08, payload));
    } catch {}
    finishClose(code, reason);
  };

  return emitter;
}

// ---------------------------------------------------------------------------
// Independent Live Voice Configuration Manager & Zero-Audio WS Handshake Probe
// ---------------------------------------------------------------------------

const LIVE_PROVIDER_KEY_ENV = Object.freeze({
  qwen: "DASHSCOPE_API_KEY",
  glm: "ZHIPU_API_KEY",
  gemini: "GEMINI_API_KEY",
  openai: "OPENAI_API_KEY",
  custom: "CLOUDDIVE_LIVE_API_KEY",
});

function maskLiveSecret(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  if (s.length <= 4) return "****";
  if (s.length <= 8) return `****${s.slice(-2)}`;
  return `****${s.slice(-4)}`;
}

function stripLiveBearer(raw) {
  const s = String(raw ?? "").trim();
  return /^bearer\s+/i.test(s) ? s.replace(/^bearer\s+/i, "").trim() : s;
}

export function validateLiveWsUrl(raw, { allowEmpty = false } = {}) {
  const s = String(raw ?? "").trim();
  if (!s) {
    if (allowEmpty) return "";
    throw new Error("自定义实时语音需要填写 wss:// 地址。");
  }
  if (/[\r\n\x00-\x1f\x7f\s]/.test(s) || s.length > 512) {
    throw new Error("WebSocket 地址包含非法字符或过长。");
  }
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new Error("WebSocket 地址格式无效，需以 wss:// 开头。");
  }
  const isLoopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1";
  if (parsed.protocol !== "wss:" && !(parsed.protocol === "ws:" && isLoopback)) {
    throw new Error("实时语音地址必须使用 wss://（仅本机回环允许 ws://）。");
  }
  return parsed.toString();
}

export function classifyLiveTestError(rawMessage = "") {
  const low = String(rawMessage || "").toLowerCase();
  if (/401|invalid[_ -]?api[_ -]?key|unauthorized|unauthenticated|authentication|鉴权|密钥无效/.test(low)) {
    return { errorCode: "INVALID_API_KEY", message: "语音 API Key 无效或已过期（401）。" };
  }
  if (/402|quota|insufficient|balance|billing|余额|欠费|额度/.test(low)) {
    return { errorCode: "QUOTA_EXCEEDED", message: "账号余额不足或实时语音配额耗尽。" };
  }
  if (/403|forbidden|access[_ -]?denied|permission|无权限|未开通/.test(low)) {
    return { errorCode: "ACCESS_DENIED", message: "Key 有效但未开通实时语音权限或地区受限（403）。" };
  }
  if (/404|model[_ -]?not[_ -]?found|not found|模型/.test(low)) {
    return { errorCode: "MODEL_NOT_FOUND", message: "实时语音模型名称无效或未开通（404）。" };
  }
  if (/timeout|timed out|abort/.test(low)) {
    return { errorCode: "TIMEOUT", message: "实时语音握手超时（海外服务如 Gemini / OpenAI 可能受当前网络影响）。" };
  }
  if (/enotfound|econnrefused|econnreset|socket|tls|ssl|network/.test(low)) {
    return { errorCode: "NETWORK_UNREACHABLE", message: "无法建立语音 WebSocket 连接，请检查地址或网络。" };
  }
  return {
    errorCode: "LIVE_HANDSHAKE_FAILED",
    message: `实时语音握手失败：${String(rawMessage || "未知错误").slice(0, 140)}`,
  };
}

/**
 * Real zero-audio Realtime WebSocket handshake probe.
 * Connects, sends minimal session setup, waits for session.created / setupComplete (or upstream error), then closes immediately.
 */
export async function probeLiveProviderConnection({
  provider = "qwen",
  apiKey = "",
  model = "",
  wsUrl = "",
  voice = "",
  languageCode = DEFAULT_LIVE_LANGUAGE,
  timeoutMs = 8000,
  wsConnector = connectUpstreamWebSocket,
} = {}) {
  const startedAt = Date.now();
  const pid = String(provider || "").trim().toLowerCase();
  const adapter = PROVIDER_ADAPTERS[pid];
  if (!adapter) {
    return { ok: false, provider: pid, errorCode: "INVALID_PROVIDER", message: `不支持的语音引擎：${pid}`, latencyMs: 0 };
  }
  const cleanKey = stripLiveBearer(apiKey);
  const cleanModel = String(model || adapter.defaultModel || "").trim();
  const cleanVoice = String(voice || adapter.defaultVoice || "").trim();
  let cleanWsUrl = "";
  try {
    cleanWsUrl = validateLiveWsUrl(wsUrl, { allowEmpty: pid !== "custom" });
  } catch (err) {
    return { ok: false, provider: pid, errorCode: "INVALID_WS_URL", message: err.message, latencyMs: 0 };
  }
  if (pid !== "custom" && !cleanKey) {
    return { ok: false, provider: pid, errorCode: "MISSING_API_KEY", message: "请先填写语音模型 API Key。", latencyMs: 0 };
  }

  let conn;
  try {
    conn = adapter.buildConnection({ apiKey: cleanKey, model: cleanModel, wsUrl: cleanWsUrl });
  } catch (err) {
    return { ok: false, provider: pid, errorCode: "INVALID_CONFIG", message: err instanceof Error ? err.message : String(err), latencyMs: 0 };
  }

  const clampedTimeout = Math.max(1500, Math.min(15_000, Number(timeoutMs) || 8000));
  const redact = (s) => {
    let out = String(s || "");
    if (cleanKey && cleanKey.length >= 4) out = out.replaceAll(cleanKey, "[REDACTED]");
    return out.replace(/\bBearer\s+\S+|\bsk-[\w-]+/gi, "[REDACTED]");
  };

  return new Promise((resolveProbe) => {
    let settled = false;
    let ws = null;
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws?.close?.(1000, "probe_done"); } catch {}
      resolveProbe({
        provider: pid,
        model: cleanModel,
        voice: cleanVoice,
        latencyMs: Date.now() - startedAt,
        ...result,
      });
    };
    const timer = setTimeout(() => {
      done({ ok: false, ...classifyLiveTestError("timeout") });
    }, clampedTimeout);
    timer.unref?.();

    try {
      ws = wsConnector(conn.url, { headers: conn.headers, timeoutMs: clampedTimeout });
    } catch (err) {
      done({ ok: false, ...classifyLiveTestError(redact(err instanceof Error ? err.message : String(err))) });
      return;
    }

    let setupSent = false;
    ws.on("open", () => {
      try {
        const msgs = adapter.buildSetupMessages({
          model: cleanModel,
          voice: cleanVoice,
          languageCode,
          systemInstruction: "Connection test.",
          tools: [],
        });
        setupSent = true;
        for (const m of msgs || []) {
          ws.send(JSON.stringify(m));
        }
      } catch (err) {
        done({ ok: false, ...classifyLiveTestError(redact(err instanceof Error ? err.message : String(err))) });
      }
    });

    ws.on("message", (raw) => {
      try {
        const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw || "");
        const parsed = JSON.parse(text);
        const type = String(parsed?.type || "").toLowerCase();
        if (parsed?.error || type === "error") {
          const errMsg = redact(parsed?.error?.message || parsed?.message || text);
          done({ ok: false, ...classifyLiveTestError(errMsg) });
          return;
        }
        if (
          parsed?.setupComplete ||
          type === "session.created" ||
          type === "session.updated" ||
          type === "response.created"
        ) {
          const latencyMs = Date.now() - startedAt;
          done({
            ok: true,
            latencyMs,
            message: `${adapter.label} 实时语音握手成功（${latencyMs}ms）`,
          });
        }
      } catch {}
    });

    ws.on("error", (err) => {
      done({ ok: false, ...classifyLiveTestError(redact(err instanceof Error ? err.message : String(err))) });
    });

    ws.on("close", (evt, legacyReason) => {
      if (settled) return;
      const code = typeof evt === "object" && evt ? evt.code : evt;
      const reason = typeof evt === "object" && evt ? evt.reason : legacyReason;
      const msg = redact(reason || (setupSent ? `WebSocket closed (${code})` : `Handshake failed (${code})`));
      done({ ok: false, ...classifyLiveTestError(msg) });
    });
  });
}

/**
 * Independent in-memory Live Voice config manager (decoupled from Chat AI).
 * Supports independent API key OR optional reuse of matching official Chat AI key,
 * custom wss:// endpoints, voice selection, and host-managed memory overrides.
 */
export function createLiveConfigManager({
  env = process.env,
  getChatLiveEnvOverrides = null,
} = {}) {
  let override = null; // { enabled, provider, model, voice, wsUrl, apiKey, label, reuseChatKey, languageCode, managedByHost }

  function buildEffectiveEnv() {
    const reuse = override ? override.reuseChatKey !== false : true;
    const chatEnv = reuse && typeof getChatLiveEnvOverrides === "function" ? (getChatLiveEnvOverrides() || {}) : {};
    const extra = { ...chatEnv };
    if (override) {
      if (override.enabled === false) {
        return { __CLOUDDIVE_LIVE_DISABLED__: "1" };
      }
      if (override.provider && PROVIDER_ADAPTERS[override.provider]) {
        extra.CLOUDDIVE_LIVE_PROVIDER = override.provider;
        const envKey = LIVE_PROVIDER_KEY_ENV[override.provider];
        if (override.apiKey && envKey) {
          extra[envKey] = override.apiKey;
        }
      }
      if (override.model) extra.CLOUDDIVE_LIVE_MODEL = override.model;
      if (override.voice) extra.CLOUDDIVE_LIVE_VOICE = override.voice;
      if (override.wsUrl) {
        if (override.provider === "custom") extra.CLOUDDIVE_LIVE_WS_URL = override.wsUrl;
        else if (override.provider === "qwen") extra.DASHSCOPE_REALTIME_URL = override.wsUrl;
        else if (override.provider === "glm") extra.GLM_REALTIME_URL = override.wsUrl;
        else if (override.provider === "gemini") extra.GEMINI_REALTIME_URL = override.wsUrl;
        else if (override.provider === "openai") extra.OPENAI_REALTIME_URL = override.wsUrl;
      }
      if (override.languageCode) extra.CLOUDDIVE_LIVE_LANG = override.languageCode;
    }
    return extra;
  }

  function getExtraEnv() {
    const eff = buildEffectiveEnv();
    if (eff.__CLOUDDIVE_LIVE_DISABLED__) return {};
    return eff;
  }

  function getPublicConfig() {
    const disabled = Boolean(override && override.enabled === false);
    const mergedEnv = disabled ? {} : { ...env, ...buildEffectiveEnv() };
    const resolved = disabled
      ? {
          publicInfo: {
            ok: true,
            available: false,
            defaultProvider: null,
            languageCode: override?.languageCode || DEFAULT_LIVE_LANGUAGE,
            providers: PROVIDER_ORDER.map((id) => {
              const a = PROVIDER_ADAPTERS[id];
              return {
                id,
                label: a.label,
                regionHint: a.regionHint,
                configured: false,
                model: a.defaultModel,
                defaultVoice: a.defaultVoice,
                voices: a.voices,
                inputSampleRate: a.inputSampleRate,
                outputSampleRate: a.outputSampleRate,
              };
            }),
            configuredProviders: [],
          },
        }
      : resolveLiveProviderConfig(mergedEnv);
    const activeProvider = override?.provider || resolved.publicInfo.defaultProvider || "qwen";
    const adapter = PROVIDER_ADAPTERS[activeProvider] || PROVIDER_ADAPTERS.qwen;
    const chatReuseEnv = typeof getChatLiveEnvOverrides === "function" ? (getChatLiveEnvOverrides() || {}) : {};
    const reusableKeyEnv = LIVE_PROVIDER_KEY_ENV[activeProvider];
    const canReuseChatKey = Boolean(reusableKeyEnv && activeProvider !== "custom" && chatReuseEnv[reusableKeyEnv]);
    return {
      enabled: !disabled,
      provider: activeProvider,
      label: override?.label || adapter.label,
      model: override?.model || resolved.publicInfo.providers.find((x) => x.id === activeProvider)?.model || adapter.defaultModel,
      voice: override?.voice || resolved.publicInfo.providers.find((x) => x.id === activeProvider)?.defaultVoice || adapter.defaultVoice,
      wsUrl: override?.wsUrl || "",
      languageCode: override?.languageCode || resolved.publicInfo.languageCode || DEFAULT_LIVE_LANGUAGE,
      reuseChatKey: override ? override.reuseChatKey !== false : true,
      canReuseChatKey,
      apiKeyMask: maskLiveSecret(override?.apiKey || ""),
      hasIndependentKey: Boolean(override?.apiKey),
      hasMemoryOverride: Boolean(override),
      managedByHost: Boolean(override?.managedByHost),
      available: resolved.publicInfo.available,
      defaultProvider: resolved.publicInfo.defaultProvider,
      providersInfo: resolved.publicInfo,
    };
  }

  function updateConfig(body = {}, { managedByHost = false } = {}) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new Error("Request body must be a JSON object.");
    }
    if (body.clearHostManaged === true) {
      const had = Boolean(override?.managedByHost);
      if (had) override = null;
      return { ok: true, cleared: had, config: getPublicConfig() };
    }
    const prev = override || {};
    const enabled = body.enabled !== undefined ? Boolean(body.enabled) : (prev.enabled !== undefined ? prev.enabled : true);
    const providerRaw = body.provider !== undefined ? String(body.provider || "").trim().toLowerCase() : (prev.provider || "qwen");
    if (providerRaw && !PROVIDER_ADAPTERS[providerRaw]) {
      throw new Error(`不支持的语音引擎：${providerRaw}`);
    }
    const provider = providerRaw || "qwen";
    const adapter = PROVIDER_ADAPTERS[provider];
    const cleanSingle = (v, max = 160) => {
      const s = String(v ?? "").trim();
      if (/[\r\n\x00-\x1f\x7f]/.test(s) || s.length > max) throw new Error("配置字段包含非法字符或过长。");
      return s;
    };
    const model = body.model !== undefined ? cleanSingle(body.model, 160) : (provider === prev.provider ? (prev.model || "") : "");
    const voice = body.voice !== undefined ? cleanSingle(body.voice, 80) : (provider === prev.provider ? (prev.voice || "") : "");
    const label = body.label !== undefined ? cleanSingle(body.label, 40) : (provider === prev.provider ? (prev.label || "") : "");
    const languageCode = body.languageCode !== undefined ? cleanSingle(body.languageCode, 32) : (prev.languageCode || "");
    const wsUrl = body.wsUrl !== undefined
      ? validateLiveWsUrl(body.wsUrl, { allowEmpty: provider !== "custom" || !enabled })
      : (provider === prev.provider ? (prev.wsUrl || "") : "");
    const reuseChatKey = body.reuseChatKey !== undefined ? Boolean(body.reuseChatKey) : (prev.reuseChatKey !== undefined ? prev.reuseChatKey : true);
    const clearApiKey = body.clearApiKey === true;
    const rawKey = body.apiKey !== undefined ? stripLiveBearer(body.apiKey) : "";
    let apiKey = "";
    if (clearApiKey) {
      apiKey = "";
    } else if (rawKey) {
      if (/[\r\n\x00-\x1f\x7f]/.test(rawKey) || rawKey.length > 512) throw new Error("语音 API Key 格式无效。");
      apiKey = rawKey;
    } else if (provider === prev.provider && wsUrl === (prev.wsUrl || "")) {
      apiKey = prev.apiKey || "";
    }

    override = {
      enabled,
      provider,
      label: label || adapter.label,
      model: model || adapter.defaultModel,
      voice: voice || adapter.defaultVoice,
      wsUrl,
      apiKey,
      reuseChatKey,
      languageCode: languageCode || DEFAULT_LIVE_LANGUAGE,
      managedByHost: Boolean(managedByHost),
    };
    return { ok: true, config: getPublicConfig() };
  }

  function clearMemoryOverride() {
    const had = Boolean(override);
    override = null;
    return { ok: true, cleared: had, config: getPublicConfig() };
  }

  function resolveForProbe(body = {}) {
    const prev = override || {};
    const provider = String(body.provider || prev.provider || "qwen").trim().toLowerCase();
    const adapter = PROVIDER_ADAPTERS[provider];
    if (!adapter) throw new Error(`不支持的语音引擎：${provider}`);
    const wsUrl = body.wsUrl !== undefined ? validateLiveWsUrl(body.wsUrl, { allowEmpty: provider !== "custom" }) : (provider === prev.provider ? (prev.wsUrl || "") : "");
    const model = String(body.model ?? "").trim() || (provider === prev.provider ? prev.model : "") || adapter.defaultModel;
    const voice = String(body.voice ?? "").trim() || (provider === prev.provider ? prev.voice : "") || adapter.defaultVoice;
    const explicitKey = stripLiveBearer(body.apiKey);
    let apiKey = explicitKey;
    if (!apiKey) {
      // Never forward stored key to a different caller-supplied wsUrl
      const sameUrl = wsUrl === (prev.wsUrl || "");
      if (provider === prev.provider && sameUrl && prev.apiKey) {
        apiKey = prev.apiKey;
      } else if (!wsUrl) {
        const merged = { ...env, ...buildEffectiveEnv() };
        const envKey = LIVE_PROVIDER_KEY_ENV[provider];
        if (envKey && merged[envKey]) apiKey = String(merged[envKey]).trim();
      }
    }
    return { provider, apiKey, model, wsUrl, voice, languageCode: prev.languageCode || DEFAULT_LIVE_LANGUAGE };
  }

  function getSecretValues() {
    return override?.apiKey ? [override.apiKey] : [];
  }

  function isDisabled() {
    return Boolean(override && override.enabled === false);
  }

  return {
    getExtraEnv,
    isDisabled,
    getPublicConfig,
    updateConfig,
    clearMemoryOverride,
    resolveForProbe,
    getSecretValues,
  };
}
