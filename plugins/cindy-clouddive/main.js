/* global cindy, BroadcastChannel, fetch */
// CloudDive Cindy Plugin Brain v0.6.0
// Browser sandbox — zero direct Node/network/fs; uses cindy.fetch (global Vault), cindy.node vault/proxy_fetch (isolated Vault), cindy.preview, cindy.ui, /kv, /secrets.

const PLUGIN_VERSION = '0.6.0';
const CHANNEL_NAME = 'clouddive-plugin-v1';
const DEFAULT_VAULT_SCOPE = 'default';
const ISOLATED_SCOPE_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const CNB_API_BASE = 'https://api.cnb.cool';
const GITHUB_API_BASE = 'https://api.github.com';
const DEFAULT_PORT = '18866';
const DEFAULT_BRANCH = 'main';
const DEFAULT_STATE_TAG = 'state-store';
const DEFAULT_GITHUB_IMAGE = 'ghcr.io/yuwengueen/clouddive:latest';
const DEFAULT_CNB_IMAGE = 'docker.cnb.cool/yuwen-gueen/clouddive:latest';
const DEFAULT_GITHUB_MACHINE = 'basicLinux32gb';
const DEFAULT_RESOLUTION = '1920x1080';
const AUTO_HIGH_CPU_THRESHOLD = 4;
const AUTO_LOW_RESOLUTION = '1280x800';
const AUTO_HIGH_RESOLUTION = '1920x1200';
const GITHUB_STATIC_CPU_MACHINES = [
  [2, 'basicLinux32gb'],
  [4, 'standardLinux32gb'],
  [8, 'premiumLinux'],
  [16, 'largePremiumLinux'],
];
const GITHUB_ACTIVE_STATES = new Set(['Available', 'Starting', 'Rebuilding', 'Queued', 'Provisioning', 'Updating', 'Awaiting']);
const GITHUB_ERROR_STATES = new Set(['Failed', 'Unavailable', 'Deleted']);
const PRESET_RESOLUTIONS = ['1280x800', '1440x900', '1600x900', '1920x1080', '1920x1200', '2560x1440'];
const RESOLUTION_RE = /^(\d{3,4})x(\d{3,4})$/i;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/;
const GATEWAY_URL_RE = /^https:\/\/[a-z0-9-]+(?:\.cnb\.run|\.app\.github\.dev)$/i;
const VALID_TASK_KINDS = new Set(['chat', 'im', 'scheduler', 'companion', 'orca_lead', 'orca_worker', 'plugin_task', 'learn']);
const ALLOWED_AI_PROVIDERS = new Set(['qwen', 'deepseek', 'ark', 'zhipu', 'openai', 'gemini', 'openrouter', 'cnb', 'custom']);
const ALLOWED_AI_OVERRIDE_MODES = new Set(['inherit-global', 'isolated-custom', 'disabled']);
const PROTECTED_CHAT_SECRET_KEYS = new Set(['chat_api_key', 'chat_api_key_origin', 'chat_api_key_bundle']);
const MAX_AI_BASE_URL_LENGTH = 512;
const DEFAULT_GLOBAL_AI = Object.freeze({
  enabled: false,
  provider: 'qwen',
  baseUrl: '',
  model: 'qwen-plus',
  visionModel: '',
  injectOnBoot: true,
});

const DEFAULT_SETTINGS = {
  _kvRev: 0,
  default_backend: 'cnb',
  default_resolution: DEFAULT_RESOLUTION,
  default_cpus: 4,
  viewer_open_mode: 'sidebar',
  auto_open_on_handoff: true,
  profile_strategy: 'default',
  auto_overlay: true,
  hybrid_mode_enabled: true,
  hybrid_intent_gen: 0,
  hybrid_embedded_chat: 'hidden',
  hybrid_compact_bar: true,
  global_ai: { ...DEFAULT_GLOBAL_AI },
  pending_ai_revocations: {},
  pending_ai_revocations_seq: 0,
  ai_key_push_gates: {},
  defaultProfileId: '',
  profiles: [],
};

// In-memory card, RPC, per-instance mutex, active init lock & statusbar state
const cardContexts = new Map();
const recentRpcIds = new Set();
const restartRequiredProfiles = new Set(); // profileId -> true when CPU/machine spec updated while running
const instanceOperationLocks = new Map(); // canonical instance key -> Promise chain tail
const activeInitOps = new Map(); // isolated vaultScope -> { status: 'running'|'draining', initOpId, generation, leaseToken }
let currentLocale = 'zh-CN';
let lastStatusbarSummary = { running: false, backend: '', label: '' };

function isValidModeBootId(raw) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  return s.length > 0 && s.length <= 128 && !/[\r\n\x00-\x1f\x7f\s]/.test(s);
}

function isValidModeEpoch(raw) {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0;
}

function buildInstanceLockKey(target, sn = '', baseUrl = '') {
  const backend = target?.backend === 'github' ? 'github' : 'cnb';
  const normRepo = String(target?.repo || '').trim().replace(/^\/+|\/+$/g, '').toLowerCase();
  const cleanSn = String(sn || '').trim();
  const normBase = String(baseUrl || '').trim().toLowerCase().replace(/\/+$/, '');
  return `${backend}::${normRepo}::${cleanSn || normBase || 'default'}`;
}

function withInstanceLock(lockKey, fn) {
  const key = String(lockKey || 'default');
  const prev = instanceOperationLocks.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const cleanup = next.then(
    () => {
      if (instanceOperationLocks.get(key) === cleanup) instanceOperationLocks.delete(key);
    },
    () => {
      if (instanceOperationLocks.get(key) === cleanup) instanceOperationLocks.delete(key);
    },
  );
  instanceOperationLocks.set(key, cleanup);
  return next;
}

function assertNotProtectedChatKey(rawKey) {
  const k = String(rawKey ?? '').trim().toLowerCase();
  if (PROTECTED_CHAT_SECRET_KEYS.has(k)) {
    throw new PluginError(
      'VAULT_PROTECTED_KEY_USE_DEDICATED_API',
      t(
        `键名「${k}」为受保护的 AI 模型密钥，请使用专用的模型密钥保存/清除接口，禁止通过通用 Vault 键写入或删除。`,
        `Key '${k}' is a protected AI chat secret; use the dedicated chat API key endpoints instead of generic Vault secret operations.`,
      ),
    );
  }
  return k;
}

function validateStrictAiBaseUrl(raw, { allowEmpty = false, emptyErrorCode = 'INVALID_AI_BASE_URL' } = {}) {
  if (raw === undefined || raw === null) {
    if (allowEmpty) return '';
    throw new PluginError(emptyErrorCode, t('AI 接口地址（baseUrl）不能为空。', 'AI baseUrl is required.'));
  }
  if (typeof raw !== 'string') {
    throw new PluginError('INVALID_AI_BASE_URL', t('AI 接口地址（baseUrl）必须为字符串。', 'AI baseUrl must be a string.'));
  }
  if (raw.length === 0) {
    if (allowEmpty) return '';
    throw new PluginError(emptyErrorCode, t('AI 接口地址（baseUrl）不能为空。', 'AI baseUrl must be a non-empty http:// or https:// URL.'));
  }
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    throw new PluginError('INVALID_AI_BASE_URL', t('AI 接口地址包含非法控制字符。', 'AI baseUrl must not contain control characters.'));
  }
  if (/\s/.test(raw)) {
    throw new PluginError('INVALID_AI_BASE_URL', t('AI 接口地址不能包含空白字符。', 'AI baseUrl must not contain whitespace.'));
  }
  if (raw.length > MAX_AI_BASE_URL_LENGTH) {
    throw new PluginError(
      'INVALID_AI_BASE_URL',
      t(`AI 接口地址长度超过上限（${MAX_AI_BASE_URL_LENGTH} 字符），拒绝静默截断。`, `AI baseUrl exceeds maximum length (${MAX_AI_BASE_URL_LENGTH} chars); refusing silent truncation.`),
    );
  }
  if (raw.includes('?') || raw.includes('#')) {
    throw new PluginError('INVALID_AI_BASE_URL', t('AI 接口地址不能包含查询参数（?）或锚点（#）。', 'AI baseUrl must not contain query (?) or hash (#) components.'));
  }
  if (/^https?:\/\/[^/]*@/i.test(raw)) {
    throw new PluginError('INVALID_AI_BASE_URL', t('AI 接口地址禁止嵌入账密凭据（user:pass@）。', 'AI baseUrl must not embed credentials (user:pass@).'));
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new PluginError('INVALID_AI_BASE_URL', t('AI 接口地址格式无效，须为 http:// 或 https:// 地址。', 'Invalid AI baseUrl format; expected http:// or https:// URL.'));
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new PluginError('INVALID_AI_BASE_URL', t(`AI 接口地址仅允许 http:// 或 https://（收到 ${parsed.protocol}）。`, `AI baseUrl must use http:// or https:// (got ${parsed.protocol}).`));
  }
  if (!parsed.hostname) {
    throw new PluginError('INVALID_AI_BASE_URL', t('AI 接口地址缺少主机名。', 'AI baseUrl must include a hostname.'));
  }
  if (parsed.username || parsed.password) {
    throw new PluginError('INVALID_AI_BASE_URL', t('AI 接口地址禁止嵌入凭据。', 'AI baseUrl must not embed credentials.'));
  }
  if (parsed.search || parsed.hash) {
    throw new PluginError('INVALID_AI_BASE_URL', t('AI 接口地址不能包含 query 或 hash。', 'AI baseUrl must not contain query or hash.'));
  }
  const pathname = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname.replace(/\/+$/, '') : '';
  const normalized = `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}`;
  if (normalized.length > MAX_AI_BASE_URL_LENGTH) {
    throw new PluginError(
      'INVALID_AI_BASE_URL',
      t(
        `AI 接口地址经 URL 编码规范化后长度超过上限（${MAX_AI_BASE_URL_LENGTH} 字符），拒绝静默截断。`,
        `Normalized AI baseUrl exceeds maximum length (${MAX_AI_BASE_URL_LENGTH} chars after URL encoding); refusing silent truncation.`,
      ),
    );
  }
  return normalized;
}

function validateMergedAiConfig(aiCfg, { apiKey = '', allowClearKeyBypass = false, isGlobalAi = false } = {}) {
  if (allowClearKeyBypass) return { normalizedBaseUrl: undefined };
  if (!aiCfg || typeof aiCfg !== 'object') return { normalizedBaseUrl: undefined };
  const cleanKey = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (isGlobalAi) {
    if (Object.prototype.hasOwnProperty.call(aiCfg, 'mode') && aiCfg.mode !== undefined) {
      throw new PluginError(
        'INVALID_ARGUMENT',
        t('全局 AI 配置（global_ai）不允许传入 mode 字段。', "Global AI config (global_ai) does not accept a 'mode' field."),
      );
    }
  } else if (aiCfg.mode === 'disabled' || aiCfg.mode === 'inherit-global') {
    if (cleanKey) {
      throw new PluginError(
        'INVALID_ARGUMENT',
        t(`AI 覆盖模式为「${aiCfg.mode}」时禁止保存 API Key。`, `Cannot save an API key when AI override mode is '${aiCfg.mode}'.`),
      );
    }
    return { normalizedBaseUrl: undefined };
  }
  const provider = String(aiCfg.provider || '').trim().toLowerCase();
  if (provider && !ALLOWED_AI_PROVIDERS.has(provider)) {
    throw new PluginError('INVALID_ARGUMENT', t(`不支持的 AI 供应商「${provider}」。`, `Unsupported AI provider '${provider}'.`));
  }
  if (provider === 'cnb' && cleanKey) {
    throw new PluginError(
      'CHAT_PROVIDER_NO_MANUAL_KEY',
      t('CNB 内置 AI 使用流水线免费 Credits 自动鉴权，禁止保存手填 API Key。', "Provider 'cnb' uses built-in pipeline AI Credits and forbids saving a manual API key."),
    );
  }
  const rawBase = aiCfg.baseUrl === undefined || aiCfg.baseUrl === null ? '' : aiCfg.baseUrl;
  const hasNonEmptyBase = typeof rawBase === 'string' ? rawBase.length > 0 : rawBase !== '';
  if (hasNonEmptyBase) {
    // Always strictly validate any non-empty baseUrl (even when enabled === false or provider === 'cnb')
    const normalizedBaseUrl = validateStrictAiBaseUrl(rawBase, { allowEmpty: false });
    return { normalizedBaseUrl };
  }
  if (provider === 'custom' && aiCfg.enabled !== false) {
    const normalizedBaseUrl = validateStrictAiBaseUrl(rawBase, {
      allowEmpty: false,
      emptyErrorCode: 'CUSTOM_BASE_URL_REQUIRED',
    });
    return { normalizedBaseUrl };
  }
  return { normalizedBaseUrl: '' };
}

function isEnglish() {
  return !/^zh\b/i.test(String(currentLocale || 'zh-CN'));
}

function t(zh, en) {
  return isEnglish() ? en : zh;
}

function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeJsonParse(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

// Pure-JS UTF-8 <-> Base64 helpers (zero dependency on Node Buffer or DOM globals)
const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function utf8ToBytes(str) {
  const bytes = [];
  const s = String(str ?? '');
  for (let i = 0; i < s.length; i += 1) {
    let cp = s.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      }
    }
    if (cp <= 0x7f) bytes.push(cp);
    else if (cp <= 0x7ff) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp <= 0xffff) bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return bytes;
}

function bytesToUtf8(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length;) {
    const b0 = bytes[i++];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
      const b1 = bytes[i++];
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
      const b1 = bytes[i++];
      const b2 = bytes[i++];
      out += String.fromCharCode(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
    } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
      const b1 = bytes[i++];
      const b2 = bytes[i++];
      const b3 = bytes[i++];
      const cp = (((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f)) - 0x10000;
      out += String.fromCharCode(0xd800 | (cp >> 10), 0xdc00 | (cp & 0x3ff));
    }
  }
  return out;
}

function utf8ToBase64(str) {
  const bytes = utf8ToBytes(str);
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += B64_CHARS[(triple >> 18) & 63];
    out += B64_CHARS[(triple >> 12) & 63];
    out += i + 1 < bytes.length ? B64_CHARS[(triple >> 6) & 63] : '=';
    out += i + 2 < bytes.length ? B64_CHARS[triple & 63] : '=';
  }
  return out;
}

function base64ToUtf8(b64) {
  const clean = String(b64 || '').replace(/[\r\n\s]/g, '');
  const bytes = [];
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = B64_CHARS.indexOf(clean[i]);
    const c1 = B64_CHARS.indexOf(clean[i + 1]);
    const c2 = clean[i + 2] === '=' ? -1 : B64_CHARS.indexOf(clean[i + 2]);
    const c3 = clean[i + 3] === '=' ? -1 : B64_CHARS.indexOf(clean[i + 3]);
    if (c0 < 0 || c1 < 0) break;
    bytes.push((c0 << 2) | (c1 >> 4));
    if (c2 >= 0) bytes.push(((c1 & 15) << 4) | (c2 >> 2));
    if (c3 >= 0) bytes.push(((c2 & 3) << 6) | c3);
  }
  return bytesToUtf8(bytes);
}

class PluginError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.code = code || 'CLOUDDIVE_ERROR';
    this.details = details;
  }
}

function normalizeCpus(raw, fallback = 4) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 128) {
    throw new PluginError(
      'INVALID_CPUS',
      t(`无效 CPU 核数「${raw}」：请传 1..128 的整数（推荐 2 / 4 / 8 / 16）。`, `Invalid CPU count '${raw}'. Expected integer 1..128 (recommended 2 / 4 / 8 / 16).`),
    );
  }
  return n;
}

function normalizeResolution(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'default') return DEFAULT_RESOLUTION;
  if (s === 'auto') return 'auto';
  const m = RESOLUTION_RE.exec(s);
  if (m) {
    const w = Number(m[1]);
    const h = Number(m[2]);
    if (w >= 640 && w <= 3840 && h >= 480 && h <= 2160 && w % 2 === 0 && h % 2 === 0) {
      return `${w}x${h}`;
    }
  }
  throw new PluginError(
    'INVALID_RESOLUTION',
    t(
      `无效分辨率「${raw}」：请传 640..3840 × 480..2160 范围内的偶数 WxH（如 1920x1080、1280x800）或 auto。`,
      `Invalid resolution '${raw}'. Use even WxH in 640..3840 x 480..2160 (e.g. 1920x1080, 1280x800) or 'auto'.`,
    ),
  );
}

function resolveConcreteResolution(spec, cpus = 4) {
  const clean = normalizeResolution(spec || DEFAULT_RESOLUTION);
  if (!clean) return DEFAULT_RESOLUTION;
  if (clean === 'auto') {
    const c = Number(cpus);
    return Number.isFinite(c) && c >= AUTO_HIGH_CPU_THRESHOLD ? AUTO_HIGH_RESOLUTION : AUTO_LOW_RESOLUTION;
  }
  return clean;
}

function resolveGithubMachineStatic(targetCpus) {
  const want = normalizeCpus(targetCpus, 4);
  for (const [c, sku] of GITHUB_STATIC_CPU_MACHINES) {
    if (c >= want) {
      return { machine: sku, cpus: c, exact: c === want, source: 'static' };
    }
  }
  const [topC, topSku] = GITHUB_STATIC_CPU_MACHINES[GITHUB_STATIC_CPU_MACHINES.length - 1];
  return { machine: topSku, cpus: topC, exact: false, source: 'static' };
}

function normalizeBrowseUrl(rawInput) {
  const trimmed = String(rawInput ?? '').trim();
  if (!trimmed) {
    throw new PluginError('INVALID_URL', t('请输入要打开的网址。', 'Please enter a URL to open.'));
  }
  if (trimmed.length > 4096 || /[\x00-\x1f\x7f\s]/.test(trimmed)) {
    throw new PluginError('INVALID_URL', t(`网址格式不合法：${trimmed.slice(0, 80)}`, `Invalid URL: ${trimmed.slice(0, 80)}`));
  }
  let candidate = trimmed;
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(candidate)) {
    if (/^(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)(?::\d{1,5})?(?:[/?#].*)?$/i.test(candidate)) {
      const isLoop = /^(?:localhost|127(?:\.\d{1,3}){3})(?::\d{1,5})?(?:[/?#]|$)/i.test(candidate);
      candidate = `${isLoop ? 'http' : 'https'}://${candidate}`;
    } else if (!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(candidate)) {
      throw new PluginError('INVALID_URL', t('请输入有效的 http(s) 网址或域名（如 github.com）。', 'Enter a valid http(s) URL or domain (e.g. github.com).'));
    }
  }
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new PluginError('INVALID_URL', t(`无法解析网址：${trimmed}`, `Cannot parse URL: ${trimmed}`));
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw new PluginError('INVALID_URL', t('仅允许打开 http:// 或 https:// 网页地址。', 'Only http:// and https:// URLs are allowed.'));
  }
  return parsed.href;
}

function normalizeRepoSlug(raw) {
  const s = String(raw || '').trim().replace(/^\/+|\/+$/g, '');
  if (!s || !REPO_SLUG_RE.test(s) || s.includes('..')) {
    throw new PluginError(
      'INVALID_REPO',
      t(`仓库路径「${raw}」不合法，应为 owner/private-repo 格式。`, `Invalid repository slug '${raw}'. Expected owner/private-repo.`),
    );
  }
  return s;
}

function assertValidGatewayUrl(url) {
  const clean = String(url || '').trim().replace(/\/+$/, '');
  if (!GATEWAY_URL_RE.test(clean)) {
    throw new PluginError(
      'INVALID_GATEWAY_URL',
      t(`云桌面网关地址不受允许：${clean}`, `Gateway URL is outside allowed CloudDive hosts: ${clean}`),
    );
  }
  return clean;
}

function validateIsolatedVaultScope(rawScope) {
  const s = String(rawScope ?? '').trim();
  if (!s || s === DEFAULT_VAULT_SCOPE || s.includes('..') || s.includes('/') || s.includes('\\') || !ISOLATED_SCOPE_RE.test(s)) {
    throw new PluginError(
      'VAULT_INVALID_SCOPE',
      t(
        `无效的局部 Vault 域名称「${rawScope}」：须为小写字母/数字开头，仅含 a-z、0-9、-、_，长度 1–48，且不能为 default。`,
        `Invalid isolated Vault scope '${rawScope}'. Expected lowercase slug matching ^[a-z0-9][a-z0-9_-]{0,47}$ and not 'default'.`,
      ),
    );
  }
  return s;
}

function deriveVaultScopeSlug(raw) {
  let slug = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 48);
  if (!slug || slug === DEFAULT_VAULT_SCOPE || !ISOLATED_SCOPE_RE.test(slug)) {
    slug = slug === DEFAULT_VAULT_SCOPE ? 'profile-isolated' : 'isolated-vault';
  }
  return slug;
}

function deriveCnbSecretsFilename(profileId) {
  const safe = String(profileId ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 48);
  if (!safe) return 'clouddive.yml';
  return `clouddive-${safe}.yml`;
}

function stableHashHex6(raw) {
  const s = String(raw || '');
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= (ch + i) & 0xff;
    h2 = Math.imul(h2, 0x27d4eb2d) >>> 0;
  }
  return (((h1 ^ (h2 >>> 8)) >>> 0).toString(16).padStart(8, '0')).slice(0, 6);
}

function safeRandomHex(len = 4) {
  const n = Math.max(2, Math.min(64, Number(len) || 4));
  const byteCount = Math.ceil(n / 2);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const buf = new Uint8Array(byteCount);
    crypto.getRandomValues(buf);
    let out = '';
    for (let i = 0; i < buf.length; i += 1) out += buf[i].toString(16).padStart(2, '0');
    return out.slice(0, n);
  }
  throw new PluginError('CSPRNG_UNAVAILABLE', t('运行环境缺少加密安全随机源（crypto.getRandomValues），按 Fail-Closed 策略拒绝生成随机后缀。', 'CSPRNG (crypto.getRandomValues) is unavailable; refusing to generate insecure suffix.'));
}

function deriveAntiCollisionCnbSecretsFilename(profileId, seed = '') {
  const safe = String(profileId ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 32) || 'desktop';
  const hash6 = stableHashHex6(`${String(profileId || '')}|${String(seed || '')}`);
  return `clouddive-${safe}-${hash6}.yml`;
}

function getIsolatedVaultScope(target) {
  if (!target || target.vaultMode !== 'isolated') return '';
  const scope = String(target.vaultScope || '').trim();
  if (!scope || scope === DEFAULT_VAULT_SCOPE) {
    throw new PluginError(
      'VAULT_INVALID_SCOPE',
      t(`档案「${target.id || ''}」标记为局部独立 Vault 但缺少有效域名称。`, `Profile '${target.id || ''}' is marked isolated but lacks a valid vaultScope.`),
    );
  }
  return validateIsolatedVaultScope(scope);
}

function mergeDevcontainerResolution(rawText, resolution) {
  const cleanRes = normalizeResolution(resolution);
  let data;
  try {
    data = JSON.parse(rawText);
  } catch (err) {
    throw new PluginError(
      'INVALID_DEVCONTAINER',
      t(`.devcontainer/devcontainer.json 不是合法 JSON，请手动更新：${err.message}`, `Invalid .devcontainer/devcontainer.json: ${err.message}`),
    );
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new PluginError('INVALID_DEVCONTAINER', t('devcontainer.json 根节点必须为 JSON 对象。', 'devcontainer.json root must be a JSON object.'));
  }
  const cenv = data.containerEnv && typeof data.containerEnv === 'object' && !Array.isArray(data.containerEnv)
    ? { ...data.containerEnv }
    : {};
  const cur = String(cenv.CLOUDDIVE_RESOLUTION || '').trim().toLowerCase();
  if (cur === cleanRes || (!cur && cleanRes === DEFAULT_RESOLUTION)) {
    return { text: rawText, changed: false };
  }
  cenv.CLOUDDIVE_RESOLUTION = cleanRes;
  data.containerEnv = cenv;
  return { text: `${JSON.stringify(data, null, 2)}\n`, changed: true };
}

function renderDefaultDevcontainerJson({ port = DEFAULT_PORT, stateTag = DEFAULT_STATE_TAG, resolution = DEFAULT_RESOLUTION, image = DEFAULT_GITHUB_IMAGE } = {}) {
  const portInt = Number(port) || 18866;
  const cleanRes = normalizeResolution(resolution || DEFAULT_RESOLUTION) || DEFAULT_RESOLUTION;
  const cenv = {
    CLOUDDIVE_BACKEND: 'github',
    CLOUDDIVE_PORT: String(portInt),
    CLOUDDIVE_STATE_TAG: String(stateTag || DEFAULT_STATE_TAG),
    CLOUDDIVE_KEEP_SNAPSHOTS: '3',
    CLOUDDIVE_IDLE_TIMEOUT_MS: '1800000',
  };
  if (cleanRes && cleanRes !== DEFAULT_RESOLUTION) {
    cenv.CLOUDDIVE_RESOLUTION = cleanRes;
  }
  return `${JSON.stringify(
    {
      name: 'CloudDive Persistent Linux Desktop',
      image: image || DEFAULT_GITHUB_IMAGE,
      hostRequirements: { cpus: 2 },
      forwardPorts: [portInt],
      portsAttributes: {
        [String(portInt)]: {
          label: 'CloudDive Authenticated Gateway',
          onAutoForward: 'silent',
          visibility: 'public',
        },
      },
      containerEnv: cenv,
      postStartCommand: 'bash /opt/clouddive/runtime/boot.sh',
    },
    null,
    2,
  )}\n`;
}

// ---------------------------------------------------------------------------
// KV Config & Profile Resolution (supports default, by-workdir, by-session)
// ---------------------------------------------------------------------------

function sanitizeSingleLineText(raw, maxLen = 256) {
  if (typeof raw !== 'string') return '';
  const s = raw.trim();
  if (!s || /[\r\n\0]/.test(s)) return '';
  return s.slice(0, maxLen);
}

function sanitizeGlobalAiConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const prov = String(src.provider || DEFAULT_GLOBAL_AI.provider).trim().toLowerCase();
  const provider = ALLOWED_AI_PROVIDERS.has(prov) ? prov : DEFAULT_GLOBAL_AI.provider;
  return {
    enabled: Boolean(src.enabled),
    provider,
    baseUrl: sanitizeSingleLineText(src.baseUrl, MAX_AI_BASE_URL_LENGTH),
    model: sanitizeSingleLineText(src.model, 160),
    visionModel: sanitizeSingleLineText(src.visionModel, 160),
    injectOnBoot: src.injectOnBoot !== false,
  };
}

function sanitizeProfileAiOverride(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rawMode = String(raw.mode || 'inherit-global').trim();
  if (!ALLOWED_AI_OVERRIDE_MODES.has(rawMode)) return undefined;
  if (rawMode === 'inherit-global') {
    return { mode: 'inherit-global', ...(raw.allowGlobalInherit === true ? { allowGlobalInherit: true } : {}) };
  }
  if (rawMode === 'disabled') return { mode: 'disabled' };
  const prov = String(raw.provider || DEFAULT_GLOBAL_AI.provider).trim().toLowerCase();
  return {
    mode: 'isolated-custom',
    provider: ALLOWED_AI_PROVIDERS.has(prov) ? prov : DEFAULT_GLOBAL_AI.provider,
    baseUrl: sanitizeSingleLineText(raw.baseUrl, MAX_AI_BASE_URL_LENGTH),
    model: sanitizeSingleLineText(raw.model, 160),
    visionModel: sanitizeSingleLineText(raw.visionModel, 160),
    injectOnBoot: raw.injectOnBoot !== false,
  };
}

const ALLOWED_PENDING_SECRET_ITEM_STATES = new Set([
  'pending',
  'synced',
  'unknown',
  'failed',
  'manual_sync_required',
  'manual_required',
  'skipped',
  'exists',
  'unverified_reuse_local',
]);

function sha256HexSync(input) {
  // Pure-JS deterministic synchronous SHA-256 (FIPS 180-4) for browser-sandbox KV coordination keys
  const s = String(input ?? '');
  const bytes = [];
  for (let i = 0; i < s.length; i += 1) {
    let cp = s.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      }
    }
    if (cp < 0x80) bytes.push(cp);
    else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  const bitLen = bytes.length * 8;
  bytes.push(0x80);
  while ((bytes.length % 64) !== 56) bytes.push(0);
  const hiLen = Math.floor(bitLen / 0x100000000);
  const loLen = bitLen >>> 0;
  bytes.push((hiLen >>> 24) & 0xff, (hiLen >>> 16) & 0xff, (hiLen >>> 8) & 0xff, hiLen & 0xff);
  bytes.push((loLen >>> 24) & 0xff, (loLen >>> 16) & 0xff, (loLen >>> 8) & 0xff, loLen & 0xff);
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Int32Array(64);
  for (let off = 0; off < bytes.length; off += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = (bytes[off + i * 4] << 24) | (bytes[off + i * 4 + 1] << 16) | (bytes[off + i * 4 + 2] << 8) | bytes[off + i * 4 + 3];
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i] + w[i]) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((x) => (x >>> 0).toString(16).padStart(8, '0')).join('');
}

function canonicalCoordKey(rawKey) {
  // P2-2: Single canonical key function used by ALL writers, readers, and KV sanitizers.
  // Never blindly truncates at 160 chars; overlong keys get a deterministic SHA-256 suffix <= 160 chars!
  const clean = sanitizeSingleLineText(rawKey, 4096);
  if (!clean) return '';
  if (clean.length <= 160) return clean;
  return `${clean.slice(0, 88)}#h:${sha256HexSync(clean)}`;
}

function sanitizePendingSecretsSync(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  if (raw.required !== true) return undefined;
  const rawItems = raw.items && typeof raw.items === 'object' && !Array.isArray(raw.items) ? raw.items : {};
  const apiState = ALLOWED_PENDING_SECRET_ITEM_STATES.has(String(rawItems.apiToken || '').trim())
    ? String(rawItems.apiToken).trim()
    : 'pending';
  const akState = ALLOWED_PENDING_SECRET_ITEM_STATES.has(String(rawItems.archiveKey || '').trim())
    ? String(rawItems.archiveKey).trim()
    : 'pending';
  const cleanUrl = sanitizeSingleLineText(raw.secretsUrl, 512);
  const cleanSource = sanitizeSingleLineText(raw.credentialSource, 64);
  const cleanStableId = sanitizeSingleLineText(raw.repoStableId, 128);
  const cleanScope = sanitizeSingleLineText(raw.vaultScope, 64);
  const cleanPendingOpId = sanitizeSingleLineText(raw.pendingOpId, 128);
  const pendingGeneration = Number.isSafeInteger(raw.pendingGeneration) && raw.pendingGeneration >= 1 ? raw.pendingGeneration : 1;
  return {
    required: true,
    ...(cleanPendingOpId ? { pendingOpId: cleanPendingOpId } : {}),
    pendingGeneration,
    ...(cleanStableId ? { repoStableId: cleanStableId } : {}),
    ...(cleanSource ? { credentialSource: cleanSource } : {}),
    ...(cleanScope ? { vaultScope: cleanScope } : {}),
    ...(cleanUrl && cleanUrl.startsWith('https://') ? { secretsUrl: cleanUrl } : {}),
    items: {
      apiToken: apiState,
      archiveKey: akState,
    },
    updatedAt: Number.isSafeInteger(raw.updatedAt) ? raw.updatedAt : Date.now(),
  };
}

function sanitizeProfileForKv(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const copy = { ...raw };
  // Never persist any secret key field on a profile object in /kv
  delete copy.apiKey;
  delete copy.chat_api_key;
  delete copy.aiOverrideApiKey;
  delete copy.cnb_token;
  delete copy.github_token;
  delete copy.clouddive_api_token;
  delete copy.archive_key;
  delete copy.vaultPlatformToken;
  delete copy.userApiToken;
  if (copy.aiOverride !== undefined) {
    const cleanAi = sanitizeProfileAiOverride(copy.aiOverride);
    if (cleanAi) copy.aiOverride = cleanAi;
    else delete copy.aiOverride;
  }
  if (copy.repoStableId !== undefined) {
    const cleanId = sanitizeSingleLineText(String(copy.repoStableId || ''), 128);
    if (cleanId) copy.repoStableId = cleanId;
    else delete copy.repoStableId;
  }
  if (copy.secretBindingVerified !== undefined) {
    copy.secretBindingVerified = copy.secretBindingVerified === true;
  }
  if (copy.secretBindingUnverified !== undefined) {
    copy.secretBindingUnverified = copy.secretBindingUnverified === true;
  }
  if (copy.autoAttachedLossless !== undefined) {
    if (copy.autoAttachedLossless === true) copy.autoAttachedLossless = true;
    else delete copy.autoAttachedLossless;
  }
  if (copy.preserveRemoteTemplates !== undefined) {
    if (copy.preserveRemoteTemplates === true) copy.preserveRemoteTemplates = true;
    else delete copy.preserveRemoteTemplates;
  }
  if (copy.lastTemplateSha !== undefined) {
    const cleanSha = sanitizeSingleLineText(String(copy.lastTemplateSha || ''), 128);
    if (cleanSha && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(cleanSha)) copy.lastTemplateSha = cleanSha.toLowerCase();
    else delete copy.lastTemplateSha;
  }
  if (copy.templateDriftFrozen !== undefined) {
    if (copy.templateDriftFrozen === true) copy.templateDriftFrozen = true;
    else delete copy.templateDriftFrozen;
  }
  if (copy.templateDriftReason !== undefined) {
    const cleanReason = sanitizeSingleLineText(String(copy.templateDriftReason || ''), 128);
    if (cleanReason && copy.templateDriftFrozen === true) copy.templateDriftReason = cleanReason;
    else delete copy.templateDriftReason;
  }
  if (copy.secretsBranch !== undefined) {
    const cleanSb = sanitizeSingleLineText(String(copy.secretsBranch || ''), 128);
    if (cleanSb) copy.secretsBranch = cleanSb;
    else delete copy.secretsBranch;
  }
  if (copy.pendingTokenSave !== undefined) {
    const pts = copy.pendingTokenSave;
    if (pts && typeof pts === 'object' && !Array.isArray(pts)) {
      const opId = sanitizeSingleLineText(String(pts.opId || ''), 128);
      const generation = Number.isSafeInteger(pts.generation) && pts.generation >= 1 ? pts.generation : 0;
      const repo = sanitizeSingleLineText(String(pts.repo || ''), 160);
      const repoStableId = sanitizeSingleLineText(String(pts.repoStableId || ''), 128);
      const vaultScope = sanitizeSingleLineText(String(pts.vaultScope || DEFAULT_VAULT_SCOPE), 64) || DEFAULT_VAULT_SCOPE;
      if (opId && generation && repo && repoStableId) {
        const ALLOWED_SECRET_VER_FIELDS = new Set(['version', 'updatedAt', 'etag']);
        copy.pendingTokenSave = {
          opId,
          generation,
          repo,
          repoStableId,
          vaultScope,
          preMetaValid: pts.preMetaValid === true,
          ...(typeof pts.prePrimarySaved === 'boolean' ? { prePrimarySaved: pts.prePrimarySaved } : {}),
          ...(typeof pts.preMirrorSaved === 'boolean' ? { preMirrorSaved: pts.preMirrorSaved } : {}),
          ...(typeof pts.prePrimaryTail === 'string' && pts.prePrimaryTail ? { prePrimaryTail: sanitizeSingleLineText(pts.prePrimaryTail, 8) } : {}),
          ...(typeof pts.preMirrorTail === 'string' && pts.preMirrorTail ? { preMirrorTail: sanitizeSingleLineText(pts.preMirrorTail, 8) } : {}),
          ...(typeof pts.prePrimaryVersion === 'string' && pts.prePrimaryVersion ? { prePrimaryVersion: sanitizeSingleLineText(pts.prePrimaryVersion, 128) } : {}),
          ...(typeof pts.prePrimaryVersionField === 'string' && ALLOWED_SECRET_VER_FIELDS.has(pts.prePrimaryVersionField) ? { prePrimaryVersionField: pts.prePrimaryVersionField } : {}),
          ...(typeof pts.preMirrorVersion === 'string' && pts.preMirrorVersion ? { preMirrorVersion: sanitizeSingleLineText(pts.preMirrorVersion, 128) } : {}),
          ...(typeof pts.preMirrorVersionField === 'string' && ALLOWED_SECRET_VER_FIELDS.has(pts.preMirrorVersionField) ? { preMirrorVersionField: pts.preMirrorVersionField } : {}),
          updatedAt: Number.isFinite(Number(pts.updatedAt)) ? Number(pts.updatedAt) : Date.now(),
        };
      } else {
        delete copy.pendingTokenSave;
      }
    } else {
      delete copy.pendingTokenSave;
    }
  }
  if (copy.pendingSecretsSync !== undefined) {
    const cleanPending = sanitizePendingSecretsSync(copy.pendingSecretsSync);
    if (cleanPending) copy.pendingSecretsSync = cleanPending;
    else delete copy.pendingSecretsSync;
  }
  if (copy.gitignoreStatus !== undefined) {
    const cleanGi = sanitizeSingleLineText(String(copy.gitignoreStatus || ''), 64);
    if (cleanGi) copy.gitignoreStatus = cleanGi;
    else delete copy.gitignoreStatus;
  }
  return copy;
}

function sanitizePendingCoordMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = canonicalCoordKey(k);
    if (!key || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    const opId = sanitizeSingleLineText(v.opId, 128);
    const generation = Number.isSafeInteger(v.generation) && v.generation >= 1 ? v.generation : 0;
    if (!opId || !generation) continue;
    out[key] = {
      opId,
      generation,
      lockKey: canonicalCoordKey(v.lockKey || key),
      kind: sanitizeSingleLineText(v.kind || '', 48),
      backend: v.backend === 'github' ? 'github' : 'cnb',
      intent: sanitizeSingleLineText(v.intent || '', 48),
      owner: sanitizeSingleLineText(v.owner || '', 128),
      repo: sanitizeSingleLineText(v.repo || '', 160),
      branch: sanitizeSingleLineText(v.branch || '', 128),
      profileId: sanitizeSingleLineText(v.profileId || '', 64),
      vaultMode: v.vaultMode === 'isolated' ? 'isolated' : 'inherit',
      vaultScope: sanitizeSingleLineText(v.vaultScope || '', 64),
      stage: sanitizeSingleLineText(v.stage || '', 48),
      repoStableId: sanitizeSingleLineText(v.repoStableId || '', 128),
      sn: sanitizeSingleLineText(v.sn || '', 128),
      postSent: v.postSent === true,
      reconcileRequired: v.reconcileRequired === true,
      startedAt: Number.isSafeInteger(v.startedAt) ? v.startedAt : 0,
      expiresAt: Number.isSafeInteger(v.expiresAt) ? v.expiresAt : 0,
      updatedAt: Number.isSafeInteger(v.updatedAt) ? v.updatedAt : 0,
    };
  }
  return out;
}

function normalizeNonNegInt(raw, fallback = 0) {
  if (typeof raw === 'number' && (raw >= Number.MAX_SAFE_INTEGER || raw === Infinity)) {
    return raw;
  }
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : fallback;
}

function safeIncrementCounter(cur, name = 'counter') {
  if (typeof cur !== 'number' || !Number.isSafeInteger(cur) || cur < 0 || cur >= Number.MAX_SAFE_INTEGER) {
    throw new PluginError(
      'COUNTER_OVERFLOW',
      t(
        `计数器 ${name} 已达安全整数上限或非法（value=${String(cur)}），按 Fail-Closed 策略拒绝递增。`,
        `Counter '${name}' reached MAX_SAFE_INTEGER or is invalid (value=${String(cur)}); refusing increment fail-closed.`,
      ),
      { counter: name, value: cur, maxSafeInteger: Number.MAX_SAFE_INTEGER },
    );
  }
  return cur + 1;
}

function isStrictPosSafeInt(raw) {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0;
}

function isStrictNonNegSafeInt(raw) {
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0;
}

function isInvalidPendingProfileId(pid) {
  return !pid || pid === '[object Object]' || /[\r\n\0]/.test(pid);
}

// Discriminated revocation fence parser & legacy single-object migrator:
//   - New canonical modes:
//     * { mode: 'source-key-gen', hostKeySource, maxHostKeyGen, maxSourceInjectSeq }
//     * { mode: 'disable-seq', maxHostInjectSeq }
//   - Explicit legacy migration:
//     * { kind: 'key-clear', hostKeySource, maxHostKeyGen } (legacy missing maxSourceInjectSeq):
//       NEVER guesses 0; preserves hostKeySource/maxHostKeyGen with legacyPartialMissingSourceInjectSeq: true!
//     * { kind: 'disable-seq', maxHostInjectSeq } -> { mode: 'disable-seq', maxHostInjectSeq }
//   - Missing or invalid fence: NEVER omitted silently and NEVER guessed -> fenceInvalid: true!
function parseAndNormalizeRevokeFence(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      valid: false,
      fenceInvalid: true,
      fenceInvalidReason: raw === undefined || raw === null ? 'missing-revoke-fence' : 'invalid-revoke-fence',
      legacyPartialMissingSourceInjectSeq: false,
      revokeFence: null,
    };
  }
  const modeRaw = typeof raw.mode === 'string' ? raw.mode.trim() : '';
  const kindRaw = typeof raw.kind === 'string' ? raw.kind.trim() : '';
  let resolvedMode = '';
  if (modeRaw === 'source-key-gen' || modeRaw === 'disable-seq') {
    resolvedMode = modeRaw;
  } else if (kindRaw === 'key-clear' || kindRaw === 'source-key-gen') {
    resolvedMode = 'source-key-gen';
  } else if (kindRaw === 'disable-seq') {
    resolvedMode = 'disable-seq';
  } else {
    return {
      valid: false,
      fenceInvalid: true,
      fenceInvalidReason: 'unknown-revoke-fence-mode',
      legacyPartialMissingSourceInjectSeq: false,
      revokeFence: null,
    };
  }

  if (resolvedMode === 'source-key-gen') {
    if (Object.prototype.hasOwnProperty.call(raw, 'maxHostInjectSeq') && raw.maxHostInjectSeq !== undefined) {
      return {
        valid: false,
        fenceInvalid: true,
        fenceInvalidReason: 'mixed-fence-branches',
        legacyPartialMissingSourceInjectSeq: false,
        revokeFence: null,
      };
    }
    const hostKeySource = sanitizeSingleLineText(raw.hostKeySource || '', 128);
    if (!hostKeySource || !isStrictNonNegSafeInt(raw.maxHostKeyGen)) {
      return {
        valid: false,
        fenceInvalid: true,
        fenceInvalidReason: 'invalid-source-key-gen-fence',
        legacyPartialMissingSourceInjectSeq: false,
        revokeFence: null,
      };
    }
    const hasSrcSeq =
      Object.prototype.hasOwnProperty.call(raw, 'maxSourceInjectSeq') && raw.maxSourceInjectSeq !== undefined;
    if (hasSrcSeq) {
      if (!isStrictNonNegSafeInt(raw.maxSourceInjectSeq)) {
        return {
          valid: false,
          fenceInvalid: true,
          fenceInvalidReason: 'invalid-max-source-inject-seq',
          legacyPartialMissingSourceInjectSeq: false,
          revokeFence: null,
        };
      }
      return {
        valid: true,
        fenceInvalid: false,
        fenceInvalidReason: '',
        legacyPartialMissingSourceInjectSeq: false,
        revokeFence: {
          mode: 'source-key-gen',
          hostKeySource,
          maxHostKeyGen: raw.maxHostKeyGen,
          maxSourceInjectSeq: raw.maxSourceInjectSeq,
        },
      };
    }
    // Legacy source-key-gen missing maxSourceInjectSeq: preserve as partial (NEVER guess 0!)
    return {
      valid: true,
      fenceInvalid: false,
      fenceInvalidReason: '',
      legacyPartialMissingSourceInjectSeq: true,
      revokeFence: {
        mode: 'source-key-gen',
        hostKeySource,
        maxHostKeyGen: raw.maxHostKeyGen,
      },
    };
  }

  // resolvedMode === 'disable-seq'
  if (
    (Object.prototype.hasOwnProperty.call(raw, 'hostKeySource') && raw.hostKeySource !== undefined) ||
    (Object.prototype.hasOwnProperty.call(raw, 'maxHostKeyGen') && raw.maxHostKeyGen !== undefined) ||
    (Object.prototype.hasOwnProperty.call(raw, 'maxSourceInjectSeq') && raw.maxSourceInjectSeq !== undefined)
  ) {
    return {
      valid: false,
      fenceInvalid: true,
      fenceInvalidReason: 'mixed-fence-branches',
      legacyPartialMissingSourceInjectSeq: false,
      revokeFence: null,
    };
  }
  if (!isStrictNonNegSafeInt(raw.maxHostInjectSeq)) {
    return {
      valid: false,
      fenceInvalid: true,
      fenceInvalidReason: 'invalid-disable-seq-fence',
      legacyPartialMissingSourceInjectSeq: false,
      revokeFence: null,
    };
  }
  return {
    valid: true,
    fenceInvalid: false,
    fenceInvalidReason: '',
    legacyPartialMissingSourceInjectSeq: false,
    revokeFence: {
      mode: 'disable-seq',
      maxHostInjectSeq: raw.maxHostInjectSeq,
    },
  };
}

function generateObligationId(seq) {
  return `ob-${seq}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function normalizeSingleObligation(raw, pid, { seqRef = null, idx = 0, isLegacySingle = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const hasNewFields =
    Object.prototype.hasOwnProperty.call(raw, 'allInstances') ||
    Object.prototype.hasOwnProperty.call(raw, 'targetSns') ||
    Object.prototype.hasOwnProperty.call(raw, 'clearedSns');
  const rawTargets = Array.isArray(raw.targetSns)
    ? raw.targetSns
    : Array.isArray(raw.sns)
      ? raw.sns
      : [];
  const targetSns = [...new Set(rawTargets.map((s) => String(s || '').trim()).filter(Boolean))];
  const clearedSns = Array.isArray(raw.clearedSns)
    ? [...new Set(raw.clearedSns.map((s) => String(s || '').trim()).filter(Boolean))]
    : [];
  const keyedClearedSns = Array.isArray(raw.keyedClearedSns)
    ? [...new Set(raw.keyedClearedSns.map((s) => String(s || '').trim()).filter(Boolean))]
    : [];
  const allInstances = hasNewFields ? Boolean(raw.allInstances) : targetSns.length === 0;
  const gen = isStrictPosSafeInt(raw.gen)
    ? raw.gen
    : Number.isSafeInteger(Number(raw.gen)) && Number(raw.gen) >= 1
      ? Number(raw.gen)
      : 1;
  if (seqRef && typeof seqRef === 'object' && gen > seqRef.seq) {
    seqRef.seq = gen;
  }

  const parsedFence = parseAndNormalizeRevokeFence(raw.revokeFence);
  const explicitInvalid = raw.fenceInvalid === true;
  const fenceInvalid = explicitInvalid || parsedFence.fenceInvalid;
  const fenceInvalidReason = explicitInvalid
    ? sanitizeSingleLineText(raw.fenceInvalidReason || parsedFence.fenceInvalidReason || 'invalid-revoke-fence', 128) ||
      'invalid-revoke-fence'
    : parsedFence.fenceInvalidReason;
  const legacyPartialMissingSourceInjectSeq =
    !fenceInvalid && (raw.legacyPartialMissingSourceInjectSeq === true || parsedFence.legacyPartialMissingSourceInjectSeq === true);

  const explicitKind = sanitizeSingleLineText(raw.kind || '', 64);
  const rawFenceKind = raw.revokeFence && typeof raw.revokeFence === 'object' ? sanitizeSingleLineText(raw.revokeFence.kind || '', 64) : '';
  const kind =
    explicitKind ||
    rawFenceKind ||
    (parsedFence.revokeFence?.mode === 'source-key-gen'
      ? 'key-clear'
      : parsedFence.revokeFence?.mode === 'disable-seq'
        ? 'disable-seq'
        : 'legacy-invalid');

  const id =
    sanitizeSingleLineText(raw.id || '', 128) ||
    `legacy-${pid}-g${gen}${idx > 0 ? `-${idx}` : ''}`;
  const createdAt = Number.isFinite(Number(raw.createdAt))
    ? Number(raw.createdAt)
    : Number.isFinite(Number(raw.updatedAt))
      ? Number(raw.updatedAt)
      : Date.now();
  const updatedAt = Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : createdAt;

  let rawLegacy = null;
  if (raw.rawLegacy && typeof raw.rawLegacy === 'object' && !Array.isArray(raw.rawLegacy)) {
    rawLegacy = raw.rawLegacy;
  } else if (isLegacySingle || fenceInvalid || legacyPartialMissingSourceInjectSeq) {
    rawLegacy = {
      ...(raw.kind !== undefined ? { kind: raw.kind } : {}),
      ...(raw.scope !== undefined ? { scope: raw.scope } : {}),
      ...(raw.allInstances !== undefined ? { allInstances: raw.allInstances } : {}),
      ...(Array.isArray(raw.targetSns) ? { targetSns: [...raw.targetSns] } : {}),
      ...(Array.isArray(raw.sns) ? { sns: [...raw.sns] } : {}),
      ...(Array.isArray(raw.clearedSns) ? { clearedSns: [...raw.clearedSns] } : {}),
      ...(raw.gen !== undefined ? { gen: raw.gen } : {}),
      ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
      ...(raw.revokeFence !== undefined ? { revokeFence: raw.revokeFence } : {}),
    };
  }

  return {
    id,
    gen,
    kind,
    scope: sanitizeSingleLineText(raw.scope || 'all', 64) || 'all',
    allInstances,
    targetSns: allInstances ? [] : targetSns,
    revokeFence: fenceInvalid ? null : parsedFence.revokeFence,
    clearedSns,
    createdAt,
    updatedAt,
    reason: sanitizeSingleLineText(raw.reason || 'revoke-pending', 64) || 'revoke-pending',
    fenceInvalid,
    fenceInvalidReason: fenceInvalid ? fenceInvalidReason : '',
    ...(legacyPartialMissingSourceInjectSeq ? { legacyPartialMissingSourceInjectSeq: true } : {}),
    ...(legacyPartialMissingSourceInjectSeq || keyedClearedSns.length > 0 ? { keyedClearedSns } : {}),
    rawLegacy,
  };
}

function obligationContentFingerprint(ob) {
  return JSON.stringify({
    gen: ob.gen,
    kind: ob.kind,
    scope: ob.scope,
    allInstances: Boolean(ob.allInstances),
    targetSns: [...(Array.isArray(ob.targetSns) ? ob.targetSns : [])].sort(),
    clearedSns: [...(Array.isArray(ob.clearedSns) ? ob.clearedSns : [])].sort(),
    keyedClearedSns: [...(Array.isArray(ob.keyedClearedSns) ? ob.keyedClearedSns : [])].sort(),
    revokeFence: ob.revokeFence || null,
    reason: ob.reason || '',
    fenceInvalid: Boolean(ob.fenceInvalid),
    fenceInvalidReason: ob.fenceInvalidReason || '',
    legacyPartialMissingSourceInjectSeq: Boolean(ob.legacyPartialMissingSourceInjectSeq),
    rawLegacy: ob.rawLegacy || null,
  });
}

function sanitizePendingAiRevocations(raw, profiles = null, seqRef = null) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  const localSeq = { seq: seqRef && Number.isSafeInteger(seqRef.seq) && seqRef.seq >= 0 ? seqRef.seq : 0 };
  let badObjectEntry = null;

  for (const [rawPid, val] of Object.entries(raw)) {
    const pid = String(rawPid || '').trim().slice(0, 64);
    if (!pid || !val) continue;
    if (pid === '[object Object]') {
      badObjectEntry = val;
      const badGen = Number.isSafeInteger(Number(val?.gen)) && Number(val?.gen) >= 1 ? Number(val.gen) : 1;
      if (badGen > localSeq.seq) localSeq.seq = badGen;
      continue;
    }
    if (isInvalidPendingProfileId(pid)) continue;
    if (val === true) {
      const ob = normalizeSingleObligation(
        {
          id: `legacy-${pid}-g1`,
          gen: 1,
          kind: 'legacy-boolean',
          scope: 'all',
          allInstances: true,
          targetSns: [],
          clearedSns: [],
          reason: 'revoke-pending',
          fenceInvalid: true,
          fenceInvalidReason: 'legacy-boolean-missing-fence',
          rawLegacy: { legacyValue: true },
        },
        pid,
        { seqRef: localSeq, isLegacySingle: true },
      );
      if (ob) out[pid] = { obligations: [ob] };
      continue;
    }
    if (typeof val !== 'object' || Array.isArray(val)) continue;

    let obligations = [];
    if (Array.isArray(val.obligations)) {
      const groupedById = new Map();
      for (let i = 0; i < val.obligations.length; i += 1) {
        const rawEntry = val.obligations[i];
        const norm = normalizeSingleObligation(rawEntry, pid, { seqRef: localSeq, idx: i, isLegacySingle: false });
        if (!norm) continue;
        if (!groupedById.has(norm.id)) groupedById.set(norm.id, []);
        groupedById.get(norm.id).push({ norm, rawEntry });
      }
      for (const group of groupedById.values()) {
        if (group.length === 1) {
          obligations.push(group[0].norm);
          continue;
        }
        const anyAlreadyInvalid = group.some((g) => g.norm.fenceInvalid === true);
        const fingerprints = new Set(group.map((g) => obligationContentFingerprint(g.norm)));
        if (!anyAlreadyInvalid && fingerprints.size === 1) {
          // Exact idempotent duplicate (identical gen, identical valid semantic content) -> safe to collapse
          obligations.push(group[0].norm);
          continue;
        }
        // Duplicate obligation ID with conflicting gen OR conflicting content ->
        // quarantine EVERY conflicting copy as fenceInvalid: true (NEVER leave copy #1 executable!).
        const distinctGens = new Set(group.map((g) => g.norm.gen));
        const conflictReason =
          distinctGens.size > 1
            ? 'duplicate-obligation-id-different-gen'
            : 'duplicate-obligation-id-content-conflict';
        for (const { norm, rawEntry } of group) {
          const quarantinedCopy = {
            ...norm,
            revokeFence: null,
            fenceInvalid: true,
            fenceInvalidReason: conflictReason,
            rawLegacy:
              norm.rawLegacy ||
              (rawEntry && typeof rawEntry === 'object' && !Array.isArray(rawEntry) ? { ...rawEntry } : null),
          };
          delete quarantinedCopy.legacyPartialMissingSourceInjectSeq;
          obligations.push(quarantinedCopy);
        }
      }
    } else {
      // Explicit legacy single-object migration: preserves kind, scope, allInstances, targetSns, clearedSns, gen!
      const norm = normalizeSingleObligation(val, pid, { seqRef: localSeq, idx: 0, isLegacySingle: true });
      if (norm) obligations.push(norm);
    }

    if (obligations.length > 0) {
      obligations.sort((a, b) => a.gen - b.gen);
      out[pid] = { obligations };
    }
  }

  // Upgrade migration for historical '[object Object]' bad key:
  // NEVER silently drop it AND NEVER emit unfenced requests — conservatively rebuild fenceInvalid obligations for matching profiles!
  if (badObjectEntry) {
    const badScope =
      typeof badObjectEntry === 'object' && badObjectEntry !== null
        ? sanitizeSingleLineText(badObjectEntry.scope || 'all', 64) || 'all'
        : 'all';
    const badReason =
      typeof badObjectEntry === 'object' && badObjectEntry !== null
        ? sanitizeSingleLineText(badObjectEntry.reason || 'migrated-pending', 64) || 'migrated-pending'
        : 'migrated-pending';
    const profList = Array.isArray(profiles) ? profiles : [];
    const matched = badScope === 'all'
      ? profList
      : getProfilesUsingAiScope({ profiles: profList }, { onlyScope: badScope });
    const now = Date.now();
    const badFence = typeof badObjectEntry === 'object' && badObjectEntry !== null ? badObjectEntry.revokeFence : undefined;
    const badKind = typeof badObjectEntry === 'object' && badObjectEntry !== null ? badObjectEntry.kind : undefined;
    for (const p of matched) {
      const pid = String(p?.id || '').trim().slice(0, 64);
      if (isInvalidPendingProfileId(pid)) continue;
      localSeq.seq = safeIncrementCounter(localSeq.seq, 'pending_ai_revocations_seq');
      const migOb = normalizeSingleObligation(
        {
          id: `legacy-migrated-${pid}-g${localSeq.seq}`,
          gen: localSeq.seq,
          ...(badKind !== undefined ? { kind: badKind } : {}),
          scope: badScope,
          allInstances: true,
          targetSns: [],
          clearedSns: [],
          ...(badFence !== undefined ? { revokeFence: badFence } : {}),
          reason: badReason,
          createdAt: now,
          updatedAt: now,
          rawLegacy: typeof badObjectEntry === 'object' && badObjectEntry !== null ? badObjectEntry : { legacyValue: badObjectEntry },
        },
        pid,
        { seqRef: localSeq, isLegacySingle: true },
      );
      if (migOb) {
        const curObs = out[pid]?.obligations || [];
        out[pid] = { obligations: [...curObs, migOb].sort((a, b) => a.gen - b.gen) };
      }
    }
  }

  if (seqRef && typeof seqRef === 'object') {
    seqRef.seq = localSeq.seq;
  }
  return out;
}

// Strict two-layer validator for pendingClear against its owning gate's (clearSeq, minKeyGen) pair:
//   - Zero Number() coercion, zero || fallback!
//   - Requires strict positive safe integers AND exact equality with (gateClearSeq, gateMinKeyGen)!
function validatePendingClearAgainstGate(rawPendingClear, gateClearSeq, gateMinKeyGen) {
  if (rawPendingClear === null || rawPendingClear === undefined) {
    return { state: 'none', value: null, reason: '' };
  }
  if (typeof rawPendingClear !== 'object' || Array.isArray(rawPendingClear)) {
    return { state: 'corrupt', value: rawPendingClear, reason: 'pendingClear-not-object' };
  }
  const rawSeq = rawPendingClear.clearSeq;
  const rawMin = rawPendingClear.minKeyGen;
  if (!isStrictPosSafeInt(rawSeq)) {
    return { state: 'corrupt', value: { ...rawPendingClear }, reason: 'pendingClear-invalid-clearSeq' };
  }
  if (!isStrictPosSafeInt(rawMin)) {
    return { state: 'corrupt', value: { ...rawPendingClear }, reason: 'pendingClear-invalid-minKeyGen' };
  }
  if (!isStrictPosSafeInt(gateClearSeq) || !isStrictPosSafeInt(gateMinKeyGen)) {
    return { state: 'corrupt', value: { ...rawPendingClear }, reason: 'pendingClear-gate-tuple-invalid' };
  }
  if (rawSeq !== gateClearSeq || rawMin !== gateMinKeyGen) {
    return {
      state: 'corrupt',
      value: { ...rawPendingClear },
      reason: `pendingClear-gate-mismatch(pc=${rawSeq}/${rawMin},gate=${gateClearSeq}/${gateMinKeyGen})`,
    };
  }
  return {
    state: 'valid',
    value: {
      clearSeq: rawSeq,
      minKeyGen: rawMin,
      reason:
        typeof rawPendingClear.reason === 'string' && rawPendingClear.reason.trim()
          ? sanitizeSingleLineText(rawPendingClear.reason, 64) || 'key-cleared'
          : 'key-cleared',
    },
    reason: '',
  };
}

function parseStrictGateNonNegInt(raw, fieldName) {
  if (raw === undefined) {
    return { ok: true, present: false, value: 0, reason: '' };
  }
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) {
    return { ok: true, present: true, value: raw, reason: '' };
  }
  return {
    ok: false,
    present: true,
    value: raw,
    reason: `gate-invalid-${fieldName}(type=${raw === null ? 'null' : typeof raw})`,
  };
}

function assertGateAndPendingClearHealthy(gate, scope, stage = 'operation') {
  if (!gate || typeof gate !== 'object') return { state: 'none', value: null, reason: '' };
  if (gate.gateCorrupt === true) {
    const reason = gate.gateCorruptReason || 'gate-fields-corrupt';
    throw new PluginError(
      'PENDING_CLEAR_CORRUPT',
      t(
        `密钥闸门字段格式异常（${reason}），已拒绝执行（${stage}）并保留原记录。`,
        `Corrupt ai_key_push_gates fields detected before ${stage} (${reason}); aborting with 0 writes and preserving raw gate.`,
      ),
      { scope, stage, reason },
    );
  }
  const clearSeqChk = parseStrictGateNonNegInt(gate.clearSeq, 'clearSeq');
  const minKeyGenChk = parseStrictGateNonNegInt(gate.minKeyGen, 'minKeyGen');
  const lastVerifiedChk = parseStrictGateNonNegInt(gate.lastVerifiedKeyGen, 'lastVerifiedKeyGen');
  const nextIssuedChk = parseStrictGateNonNegInt(gate.nextIssuedKeyGen, 'nextIssuedKeyGen');
  const bad = [clearSeqChk, minKeyGenChk, lastVerifiedChk, nextIssuedChk].filter((c) => !c.ok);
  if (bad.length > 0) {
    const reason = bad.map((c) => c.reason).join(';');
    throw new PluginError(
      'PENDING_CLEAR_CORRUPT',
      t(
        `密钥闸门字段格式异常（${reason}），已拒绝执行（${stage}）并保留原记录。`,
        `Corrupt ai_key_push_gates fields detected before ${stage} (${reason}); aborting with 0 writes and preserving raw gate.`,
      ),
      { scope, stage, reason },
    );
  }
  const pcCheck = validatePendingClearAgainstGate(gate.pendingClear, clearSeqChk.value, minKeyGenChk.value);
  if (pcCheck.state === 'corrupt') {
    throw new PluginError(
      'PENDING_CLEAR_CORRUPT',
      t(
        `待确认清除记录 pendingClear 格式异常或与当前闸门不一致（${pcCheck.reason}），已拒绝执行（${stage}）并保留原记录。`,
        `Corrupt or mismatched pendingClear detected before ${stage} (${pcCheck.reason}); aborting with 0 writes and preserving raw record.`,
      ),
      { scope, stage, reason: pcCheck.reason },
    );
  }
  return pcCheck;
}

function sanitizeAiKeyPushGates(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [rawScope, val] of Object.entries(raw)) {
    const scope = String(rawScope || '').trim().slice(0, 64);
    if (!scope || !val || typeof val !== 'object' || Array.isArray(val)) continue;
    // Strict validation WITHOUT Number() washing: preserve valid initial 0 & compatible missing undefined,
    // while keeping non-safe-integers (e.g. "1"/"2") verbatim with gateCorrupt: true!
    const clearSeqChk = parseStrictGateNonNegInt(val.clearSeq, 'clearSeq');
    const minKeyGenChk = parseStrictGateNonNegInt(val.minKeyGen, 'minKeyGen');
    const lastVerifiedChk = parseStrictGateNonNegInt(val.lastVerifiedKeyGen, 'lastVerifiedKeyGen');
    const nextIssuedChk = parseStrictGateNonNegInt(val.nextIssuedKeyGen, 'nextIssuedKeyGen');
    const badChecks = [clearSeqChk, minKeyGenChk, lastVerifiedChk, nextIssuedChk].filter((c) => !c.ok);
    const gateCorrupt = badChecks.length > 0 || val.gateCorrupt === true;
    const gateCorruptReason =
      badChecks.length > 0
        ? badChecks.map((c) => c.reason).join(';')
        : (typeof val.gateCorruptReason === 'string' ? val.gateCorruptReason : '');

    if (gateCorrupt) {
      const pcCheck = validatePendingClearAgainstGate(
        val.pendingClear,
        clearSeqChk.ok ? clearSeqChk.value : val.clearSeq,
        minKeyGenChk.ok ? minKeyGenChk.value : val.minKeyGen,
      );
      out[scope] = {
        clearSeq: clearSeqChk.present ? val.clearSeq : 0,
        minKeyGen: minKeyGenChk.present ? val.minKeyGen : 0,
        nextIssuedKeyGen: nextIssuedChk.present ? val.nextIssuedKeyGen : 0,
        blocked: Boolean(val.blocked),
        lastVerifiedSaveOpId: sanitizeSingleLineText(val.lastVerifiedSaveOpId || '', 128),
        lastVerifiedKeyGen: lastVerifiedChk.present ? val.lastVerifiedKeyGen : 0,
        pendingOpId: sanitizeSingleLineText(val.pendingOpId || '', 128),
        pendingClear: val.pendingClear === undefined ? null : val.pendingClear,
        gateCorrupt: true,
        gateCorruptReason: gateCorruptReason || 'gate-fields-corrupt',
        ...(pcCheck.state === 'corrupt' ? { pendingClearCorrupt: true, pendingClearCorruptReason: pcCheck.reason } : {}),
        unverifiedWrite: Boolean(val.unverifiedWrite),
        reason: sanitizeSingleLineText(val.reason || '', 64),
        updatedAt: Number.isFinite(Number(val.updatedAt)) ? Number(val.updatedAt) : Date.now(),
      };
      continue;
    }

    const clearSeq = clearSeqChk.value;
    const minKeyGen = minKeyGenChk.value;
    const lastVerifiedKeyGen = lastVerifiedChk.value;
    const nextIssuedKeyGen = Math.max(nextIssuedChk.value, minKeyGen, lastVerifiedKeyGen);
    // Layer 1 (deserialization): strictly validate pendingClear WITHOUT Number() coercion or dropping corrupt values!
    // Corrupt pendingClear is preserved verbatim so Layer 2 (save/replay/clear) intercepts with PENDING_CLEAR_CORRUPT and 0 writes!
    const pcCheck = validatePendingClearAgainstGate(val.pendingClear, clearSeq, minKeyGen);
    const pendingClear = pcCheck.state === 'none' ? null : pcCheck.value;
    out[scope] = {
      clearSeq,
      minKeyGen,
      nextIssuedKeyGen,
      blocked: Boolean(val.blocked),
      lastVerifiedSaveOpId: sanitizeSingleLineText(val.lastVerifiedSaveOpId || '', 128),
      lastVerifiedKeyGen,
      pendingOpId: sanitizeSingleLineText(val.pendingOpId || '', 128),
      pendingClear,
      ...(pcCheck.state === 'corrupt' ? { pendingClearCorrupt: true, pendingClearCorruptReason: pcCheck.reason } : {}),
      unverifiedWrite: Boolean(val.unverifiedWrite),
      reason: sanitizeSingleLineText(val.reason || '', 64),
      updatedAt: Number.isFinite(Number(val.updatedAt)) ? Number(val.updatedAt) : Date.now(),
    };
  }
  return out;
}

function getAiKeyPushGate(cfg, scope) {
  const cleanScope = String(scope || DEFAULT_VAULT_SCOPE).trim() || DEFAULT_VAULT_SCOPE;
  const map = cfg?.ai_key_push_gates;
  if (!map || typeof map !== 'object' || !map[cleanScope]) {
    return {
      clearSeq: 0,
      minKeyGen: 0,
      nextIssuedKeyGen: 0,
      blocked: false,
      lastVerifiedSaveOpId: '',
      lastVerifiedKeyGen: 0,
      pendingOpId: '',
      pendingClear: null,
      gateCorrupt: false,
      gateCorruptReason: '',
      pendingClearCorrupt: false,
      pendingClearCorruptReason: '',
      unverifiedWrite: false,
      reason: '',
    };
  }
  const g = map[cleanScope];
  const clearSeqChk = parseStrictGateNonNegInt(g.clearSeq, 'clearSeq');
  const minKeyGenChk = parseStrictGateNonNegInt(g.minKeyGen, 'minKeyGen');
  const lastVerifiedChk = parseStrictGateNonNegInt(g.lastVerifiedKeyGen, 'lastVerifiedKeyGen');
  const nextIssuedChk = parseStrictGateNonNegInt(g.nextIssuedKeyGen, 'nextIssuedKeyGen');
  const badChecks = [clearSeqChk, minKeyGenChk, lastVerifiedChk, nextIssuedChk].filter((c) => !c.ok);
  const gateCorrupt = badChecks.length > 0 || g.gateCorrupt === true;
  const gateCorruptReason =
    badChecks.length > 0
      ? badChecks.map((c) => c.reason).join(';')
      : (typeof g.gateCorruptReason === 'string' ? g.gateCorruptReason : '');

  if (gateCorrupt) {
    const pcCheck = validatePendingClearAgainstGate(
      g.pendingClear,
      clearSeqChk.ok ? clearSeqChk.value : g.clearSeq,
      minKeyGenChk.ok ? minKeyGenChk.value : g.minKeyGen,
    );
    return {
      clearSeq: clearSeqChk.present ? g.clearSeq : 0,
      minKeyGen: minKeyGenChk.present ? g.minKeyGen : 0,
      nextIssuedKeyGen: nextIssuedChk.present ? g.nextIssuedKeyGen : 0,
      blocked: Boolean(g.blocked),
      lastVerifiedSaveOpId: typeof g.lastVerifiedSaveOpId === 'string' ? g.lastVerifiedSaveOpId : '',
      lastVerifiedKeyGen: lastVerifiedChk.present ? g.lastVerifiedKeyGen : 0,
      pendingOpId: typeof g.pendingOpId === 'string' ? g.pendingOpId : '',
      pendingClear: g.pendingClear === undefined ? null : g.pendingClear,
      gateCorrupt: true,
      gateCorruptReason: gateCorruptReason || 'gate-fields-corrupt',
      pendingClearCorrupt: pcCheck.state === 'corrupt',
      pendingClearCorruptReason: pcCheck.state === 'corrupt' ? pcCheck.reason : '',
      unverifiedWrite: Boolean(g.unverifiedWrite),
      reason: typeof g.reason === 'string' ? g.reason : '',
    };
  }

  const clearSeq = clearSeqChk.value;
  const minKeyGen = minKeyGenChk.value;
  const lastVerifiedKeyGen = lastVerifiedChk.value;
  const nextIssuedKeyGen = Math.max(nextIssuedChk.value, minKeyGen, lastVerifiedKeyGen);
  const pcCheck = validatePendingClearAgainstGate(g.pendingClear, clearSeq, minKeyGen);
  return {
    clearSeq,
    minKeyGen,
    nextIssuedKeyGen,
    blocked: Boolean(g.blocked),
    lastVerifiedSaveOpId: typeof g.lastVerifiedSaveOpId === 'string' ? g.lastVerifiedSaveOpId : '',
    lastVerifiedKeyGen,
    pendingOpId: typeof g.pendingOpId === 'string' ? g.pendingOpId : '',
    pendingClear: pcCheck.state === 'none' ? null : pcCheck.value,
    gateCorrupt: false,
    gateCorruptReason: '',
    pendingClearCorrupt: pcCheck.state === 'corrupt',
    pendingClearCorruptReason: pcCheck.state === 'corrupt' ? pcCheck.reason : '',
    unverifiedWrite: Boolean(g.unverifiedWrite),
    reason: typeof g.reason === 'string' ? g.reason : '',
  };
}

function getProfileObligations(cfg, profileId) {
  const pid = String(profileId || '').trim();
  if (!pid) return [];
  const entry = cfg?.pending_ai_revocations?.[pid];
  if (!entry || typeof entry !== 'object') return [];
  if (Array.isArray(entry.obligations)) return entry.obligations;
  const norm = normalizeSingleObligation(entry, pid, { isLegacySingle: true });
  return norm ? [norm] : [];
}

function isObligationApplicableToSn(ob, sn = '') {
  if (!ob || typeof ob !== 'object') return false;
  const cleanSn = String(sn || '').trim();
  if (ob.allInstances === true) return true;
  const targets = Array.isArray(ob.targetSns) ? ob.targetSns : [];
  if (!cleanSn) return targets.length > 0;
  return targets.includes(cleanSn);
}

function isObligationPendingForSn(ob, sn = '') {
  if (!ob || typeof ob !== 'object') return false;
  const cleanSn = String(sn || '').trim();
  const cleared = Array.isArray(ob.clearedSns) ? ob.clearedSns : [];
  if (ob.fenceInvalid === true || ob.legacyPartialMissingSourceInjectSeq === true) {
    return isObligationApplicableToSn(ob, cleanSn);
  }
  if (ob.allInstances === true) {
    if (!cleanSn) return true;
    return !cleared.includes(cleanSn);
  }
  const targets = Array.isArray(ob.targetSns) ? ob.targetSns : [];
  if (!cleanSn) return targets.some((s) => !cleared.includes(s));
  return targets.includes(cleanSn) && !cleared.includes(cleanSn);
}

function getApplicablePendingObligations(cfg, profileId, sn = '') {
  return getProfileObligations(cfg, profileId).filter((ob) => isObligationPendingForSn(ob, sn));
}

function getPendingProfilesForScope(cfg, targetScope = DEFAULT_VAULT_SCOPE) {
  const cleanScope = String(targetScope || DEFAULT_VAULT_SCOPE).trim() || DEFAULT_VAULT_SCOPE;
  const map = cfg?.pending_ai_revocations;
  if (!map || typeof map !== 'object') return { profileIds: [], expectedObligationsByProfile: {} };
  const allowedIds = new Set(getProfileIdsUsingAiScope(cfg, { onlyScope: cleanScope }));
  const profileIds = [];
  const expectedObligationsByProfile = {};
  for (const pid of Object.keys(map)) {
    if (!allowedIds.has(pid)) continue;
    const obs = getProfileObligations(cfg, pid).filter(
      (ob) => String(ob.scope || 'all').trim() === cleanScope && isObligationPendingForSn(ob, ''),
    );
    if (obs.length === 0) continue;
    profileIds.push(pid);
    expectedObligationsByProfile[pid] = obs.map((ob) => ({ id: ob.id, gen: ob.gen }));
  }
  return { profileIds, expectedObligationsByProfile };
}

function hasPendingForScope(cfg, targetScope = DEFAULT_VAULT_SCOPE) {
  return getPendingProfilesForScope(cfg, targetScope).profileIds.length > 0;
}

function hasPendingAiRevocation(cfg, profileId, sn = '') {
  return getApplicablePendingObligations(cfg, profileId, sn).length > 0;
}

function getProfilesUsingAiScope(cfg, optsOrScope = {}) {
  const opts = typeof optsOrScope === 'string'
    ? { onlyScope: optsOrScope }
    : (optsOrScope && typeof optsOrScope === 'object' ? optsOrScope : {});
  const profile = typeof opts.profile === 'string' ? opts.profile.trim() : '';
  const onlyScope = typeof opts.onlyScope === 'string' ? opts.onlyScope.trim() : '';
  const list = Array.isArray(cfg?.profiles) ? cfg.profiles : [];
  return list.filter((p) => {
    if (!p || typeof p !== 'object' || typeof p.id !== 'string' || !p.id.trim()) return false;
    if (profile && p.id !== profile) return false;
    if (onlyScope && onlyScope !== 'all') {
      if (onlyScope === DEFAULT_VAULT_SCOPE) {
        if (p.vaultMode === 'isolated') {
          return p.aiOverride?.mode === 'inherit-global' && p.aiOverride?.allowGlobalInherit === true;
        }
        return p.aiOverride?.mode !== 'disabled';
      }
      return p.vaultMode === 'isolated' && p.vaultScope === onlyScope;
    }
    return true;
  });
}

function getProfileIdsUsingAiScope(cfg, optsOrScope = {}) {
  return getProfilesUsingAiScope(cfg, optsOrScope).map((p) => p.id);
}

// Strict merge dominance check:
// ONLY merge/replace an existing obligation when:
//   - Neither old nor new is fenceInvalid or legacyPartialMissingSourceInjectSeq
//   - Same revokeFence.mode
//   - Same source + monotonic upper bounds (for source-key-gen: maxHostKeyGen >= old AND maxSourceInjectSeq >= old;
//     for disable-seq: maxHostInjectSeq >= old)
//   - Provable target scope coverage (newOb.allInstances === true OR (oldOb.allInstances === false && oldOb.targetSns ⊆ newOb.targetSns))
// Otherwise both obligations MUST coexist independently!
function canMergeObligation(oldOb, newOb) {
  if (!oldOb || !newOb) return false;
  if (oldOb.fenceInvalid === true || oldOb.legacyPartialMissingSourceInjectSeq === true) return false;
  if (newOb.fenceInvalid === true || newOb.legacyPartialMissingSourceInjectSeq === true) return false;
  const oldF = oldOb.revokeFence;
  const newF = newOb.revokeFence;
  if (!oldF || !newF || oldF.mode !== newF.mode) return false;

  if (oldF.mode === 'source-key-gen') {
    if (oldF.hostKeySource !== newF.hostKeySource) return false;
    if (!isStrictNonNegSafeInt(oldF.maxHostKeyGen) || !isStrictNonNegSafeInt(newF.maxHostKeyGen)) return false;
    if (!isStrictNonNegSafeInt(oldF.maxSourceInjectSeq) || !isStrictNonNegSafeInt(newF.maxSourceInjectSeq)) return false;
    if (newF.maxHostKeyGen < oldF.maxHostKeyGen || newF.maxSourceInjectSeq < oldF.maxSourceInjectSeq) return false;
  } else if (oldF.mode === 'disable-seq') {
    if (!isStrictNonNegSafeInt(oldF.maxHostInjectSeq) || !isStrictNonNegSafeInt(newF.maxHostInjectSeq)) return false;
    if (newF.maxHostInjectSeq < oldF.maxHostInjectSeq) return false;
  } else {
    return false;
  }

  if (newOb.allInstances === true) return true;
  if (oldOb.allInstances === false) {
    const newTargets = new Set(Array.isArray(newOb.targetSns) ? newOb.targetSns : []);
    const oldTargets = Array.isArray(oldOb.targetSns) ? oldOb.targetSns : [];
    return oldTargets.length > 0 && oldTargets.every((s) => newTargets.has(s));
  }
  return false;
}

function applyPendingRevocationsOnDraft(
  draft,
  items = [],
  { scope = 'all', reason = 'revoke-pending', sn = '', revokeFence = null, kind = '' } = {},
) {
  const seqRef = { seq: normalizeNonNegInt(draft.pending_ai_revocations_seq, 0) };
  const nextMap = sanitizePendingAiRevocations(draft.pending_ai_revocations, draft.profiles, seqRef);
  let seq = seqRef.seq;
  const defaultSn = String(sn || '').trim();
  const now = Date.now();
  const createdByProfile = {};

  for (const rawItem of items) {
    const isObj = rawItem && typeof rawItem === 'object';
    const rawPid = isObj ? (rawItem.profile ?? rawItem.id ?? '') : (rawItem ?? '');
    if (rawPid && typeof rawPid === 'object') {
      throw new PluginError('INVALID_PROFILE_ID', 'Refusing non-string profile object in pending_ai_revocations.');
    }
    const pid = String(rawPid || '').trim().slice(0, 64);
    if (isInvalidPendingProfileId(pid)) {
      throw new PluginError('INVALID_PROFILE_ID', `Refusing invalid pending revocation profile ID '${pid}'.`);
    }
    const itemScope = sanitizeSingleLineText((isObj && rawItem.scope) || scope || 'all', 64) || 'all';
    const itemReason = sanitizeSingleLineText((isObj && rawItem.reason) || reason || 'revoke-pending', 64) || 'revoke-pending';
    const rawTargetList = isObj && Array.isArray(rawItem.targetSns)
      ? rawItem.targetSns.map((s) => String(s || '').trim()).filter(Boolean)
      : [];
    const itemSn = isObj ? (rawItem.allInstances === true ? '' : String(rawItem.sn || '').trim()) : defaultSn;
    const allInstances = isObj
      ? (rawItem.allInstances === true ? true : (rawTargetList.length > 0 || Boolean(itemSn) ? false : true))
      : !itemSn;
    const targetSns = allInstances ? [] : [...new Set([...rawTargetList, ...(itemSn ? [itemSn] : [])])];

    const rawFence = (isObj && rawItem.revokeFence) || revokeFence;
    const parsedFence = parseAndNormalizeRevokeFence(rawFence);
    if (parsedFence.fenceInvalid || parsedFence.legacyPartialMissingSourceInjectSeq) {
      throw new PluginError(
        'INVALID_REVOKE_FENCE',
        t(
          `创建撤销义务失败：必须提供完整的撤销围栏（reason=${parsedFence.fenceInvalidReason || 'missing-max-source-inject-seq'}）。`,
          `Cannot create new revocation obligation without a complete valid revokeFence (reason=${parsedFence.fenceInvalidReason || 'missing-max-source-inject-seq'}).`,
        ),
      );
    }

    const existingObs = Array.isArray(nextMap[pid]?.obligations) ? [...nextMap[pid].obligations] : [];
    const maxProfileGen = existingObs.reduce((acc, ob) => Math.max(acc, ob.gen || 0), 0);
    seq = safeIncrementCounter(Math.max(seq, maxProfileGen), 'pending_ai_revocations_seq');
    const obKind =
      sanitizeSingleLineText((isObj && rawItem.kind) || kind || '', 64) ||
      (parsedFence.revokeFence.mode === 'source-key-gen' ? 'key-clear' : 'disable-seq');
    const newOb = {
      id: generateObligationId(seq),
      gen: seq,
      kind: obKind,
      scope: itemScope,
      allInstances,
      targetSns,
      revokeFence: parsedFence.revokeFence,
      clearedSns: [],
      createdAt: now,
      updatedAt: now,
      reason: itemReason,
      fenceInvalid: false,
      fenceInvalidReason: '',
      rawLegacy: null,
    };

    const keptObs = existingObs.filter((oldOb) => !canMergeObligation(oldOb, newOb));
    keptObs.push(newOb);
    keptObs.sort((a, b) => a.gen - b.gen);
    nextMap[pid] = { obligations: keptObs };
    if (!createdByProfile[pid]) createdByProfile[pid] = [];
    createdByProfile[pid].push({ id: newOb.id, gen: newOb.gen, obligation: newOb });
  }
  draft.pending_ai_revocations = nextMap;
  draft.pending_ai_revocations_seq = seq;
  return createdByProfile;
}

function applyKeyPushGateBlockOnDraft(draft, aiScope, reason = 'key-cleared') {
  const cleanScope = String(aiScope || DEFAULT_VAULT_SCOPE).trim() || DEFAULT_VAULT_SCOPE;
  const cleanReason = sanitizeSingleLineText(reason || 'key-cleared', 64) || 'key-cleared';
  const gates = sanitizeAiKeyPushGates(draft.ai_key_push_gates);
  const prev = gates[cleanScope] || getAiKeyPushGate({}, cleanScope);
  // Intercept corrupt gate fields or corrupt/mismatched pendingClear BEFORE any clearSeq increment or KV write!
  assertGateAndPendingClearHealthy(prev, cleanScope, 'clear-increment');
  const nextClearSeq = safeIncrementCounter(prev.clearSeq || 0, `ai_key_push_gates[${cleanScope}].clearSeq`);
  const baseKeyGen = Math.max(prev.minKeyGen || 0, prev.nextIssuedKeyGen || 0, prev.lastVerifiedKeyGen || 0);
  const nextMinKeyGen = safeIncrementCounter(baseKeyGen, `ai_key_push_gates[${cleanScope}].minKeyGen`);
  gates[cleanScope] = {
    clearSeq: nextClearSeq,
    minKeyGen: nextMinKeyGen,
    nextIssuedKeyGen: nextMinKeyGen,
    blocked: true,
    lastVerifiedSaveOpId: prev.lastVerifiedSaveOpId || '',
    lastVerifiedKeyGen: prev.lastVerifiedKeyGen || 0,
    pendingOpId: '',
    pendingClear: {
      clearSeq: nextClearSeq,
      minKeyGen: nextMinKeyGen,
      reason: cleanReason,
    },
    unverifiedWrite: false,
    reason: cleanReason,
    updatedAt: Date.now(),
  };
  draft.ai_key_push_gates = gates;
  return gates[cleanScope];
}

async function clearPendingClearOnKv(scope, expectedClearSeq) {
  const cleanScope = String(scope || DEFAULT_VAULT_SCOPE).trim() || DEFAULT_VAULT_SCOPE;
  if (!isStrictPosSafeInt(expectedClearSeq)) return;
  await mutateKvConfig((latestCfg) => {
    const gates = sanitizeAiKeyPushGates(latestCfg.ai_key_push_gates);
    const prev = gates[cleanScope];
    if (!prev || prev.gateCorrupt === true || !prev.pendingClear) return null;
    const pcCheck = validatePendingClearAgainstGate(prev.pendingClear, prev.clearSeq, prev.minKeyGen);
    if (pcCheck.state !== 'valid') return null;
    if (prev.clearSeq !== expectedClearSeq || pcCheck.value.clearSeq !== expectedClearSeq) return null;
    gates[cleanScope] = {
      ...prev,
      pendingClear: null,
      updatedAt: Date.now(),
    };
    delete gates[cleanScope].pendingClearCorrupt;
    delete gates[cleanScope].pendingClearCorruptReason;
    return { ...latestCfg, ai_key_push_gates: gates };
  });
}

function generateSaveOpId() {
  return `save-${Date.now()}-${Math.random().toString(36).slice(2, 10)}-${Math.random().toString(36).slice(2, 10)}`;
}

// Strict unified receipt verifiers shared across set_chat_api_key, pendingClear replay, and all 3 clear entries (P0-3):
function isVerifiedSetChatKeyReceipt(setRes, { scope, clearSeq, keyGen, saveOpId }) {
  const r = setRes?.result;
  return Boolean(
    setRes &&
      setRes.ok === true &&
      r &&
      typeof r === 'object' &&
      r.ok === true &&
      r.scope === scope &&
      r.configured === true &&
      r.pushable === true &&
      r.verifiedReadback === true &&
      Number.isSafeInteger(r.clearSeq) &&
      r.clearSeq === clearSeq &&
      Number.isSafeInteger(r.keyGen) &&
      r.keyGen === keyGen &&
      r.saveOpId === saveOpId,
  );
}

function classifyClearChatKeyReceipt(clr, { scope, clearSeq, minKeyGen }) {
  const r = clr?.result;
  if (
    clr &&
    clr.ok === true &&
    r &&
    typeof r === 'object' &&
    r.ok === true &&
    r.scope === scope &&
    r.staleClearIgnored === true
  ) {
    return { kind: 'stale-ignored', result: r };
  }
  const verified = Boolean(
    clr &&
      clr.ok === true &&
      r &&
      typeof r === 'object' &&
      r.ok === true &&
      r.scope === scope &&
      r.clearVerified === true &&
      Number.isSafeInteger(r.clearSeq) &&
      r.clearSeq === clearSeq &&
      Number.isSafeInteger(r.minKeyGen) &&
      r.minKeyGen === minKeyGen,
  );
  if (verified) {
    return { kind: 'verified', result: r };
  }
  return {
    kind: 'error',
    code: clr?.errorCode || 'VAULT_CLEAR_UNVERIFIED',
    message:
      clr?.message ||
      t(
        `清除 AI 模型密钥回执不完整或未验证（scope=${scope}, clearSeq=${clearSeq}, minKeyGen=${minKeyGen}）。`,
        `Incomplete or unverified vault/clear_chat_api_key receipt (scope=${scope}, clearSeq=${clearSeq}, minKeyGen=${minKeyGen}).`,
      ),
    result: r || null,
  };
}

// Unified fenced AI key save across ALL save entry points (global, isolated scope, opInitRepo, opAttachExistingRepo):
//   1. Two-layer strict validation of pendingClear against its owning gate's (clearSeq, minKeyGen) BEFORE reservation
//      and BEFORE replay — rejects corrupt/ahead/mismatched pendingClear with PENDING_CLEAR_CORRUPT (0 KV writes, 0 Worker calls, original preserved!)
//   2. Single atomic mutateKvConfig (under cross-VM KV mutex) applies optional config draftMutator AND reserves
//      (startClearSeq, saveOpId, issuedKeyGen) together — rejecting immediately with CHAT_KEY_SAVE_SUPERSEDED_BY_CLEAR
//      if expectedEntryClearSeq changed (NEVER auto-rebinding an old save intent to a newer clearSeq!)
//   3. Replays any unconfirmed KV pendingClear (with exact original clearSeq/minKeyGen, never double-bumping)
//      BEFORE writing the new key, and rejects ahead/behind clearSeq at Worker
//   4. Commits receipt in /kv ONLY when clearSeq === startClearSeq, verifiedReadback === true, saveOpId matches,
//      exact res.clearSeq === startClearSeq, exact Number.isSafeInteger(res.keyGen) && res.keyGen === issuedKeyGen,
//      no newer verified save exists, and res.keyGen >= latestGate.minKeyGen; discards late/incomplete receipts cleanly!
async function saveChatApiKeyWithFence({
  scope = DEFAULT_VAULT_SCOPE,
  apiKey,
  provider = '',
  baseUrl = '',
  getOrigin = null,
  leaseFields = null,
  expectedEntryClearSeq = undefined,
  draftMutator = null,
} = {}) {
  const cleanScope = String(scope || DEFAULT_VAULT_SCOPE).trim() || DEFAULT_VAULT_SCOPE;
  const saveOpId = generateSaveOpId();
  let startClearSeq = 0;
  let startMinKeyGen = 0;
  let issuedKeyGen = 1;
  let pendingClearToReplay = null;
  let reservedCfg = null;

  reservedCfg = await mutateKvConfig((latestCfg) => {
    const gates = sanitizeAiKeyPushGates(latestCfg.ai_key_push_gates);
    const prev = gates[cleanScope] || getAiKeyPushGate({}, cleanScope);
    // Layer 2a: strictly verify raw gate fields & pendingClear BEFORE any reservation, draftMutator, or KV write!
    assertGateAndPendingClearHealthy(prev, cleanScope, 'reservation');
    if (expectedEntryClearSeq !== undefined && (prev.clearSeq || 0) !== expectedEntryClearSeq) {
      throw new PluginError(
        'CHAT_KEY_SAVE_SUPERSEDED_BY_CLEAR',
        t(
          `保存模型密钥前已被新的清除操作取代（clearSeq ${expectedEntryClearSeq} -> ${prev.clearSeq || 0}），已中止旧保存意图。`,
          `AI key save intent superseded by newer clear before reservation (clearSeq ${expectedEntryClearSeq} -> ${prev.clearSeq || 0}); refusing to rebind.`,
        ),
        { scope: cleanScope, expectedEntryClearSeq, currentClearSeq: prev.clearSeq || 0 },
      );
    }
    const baseDraft = typeof draftMutator === 'function' ? draftMutator(latestCfg) : latestCfg;
    if (!baseDraft || typeof baseDraft !== 'object') {
      throw new PluginError('INVALID_STATE', 'Save draftMutator must return an updated config object.');
    }
    const draftGates = sanitizeAiKeyPushGates(baseDraft.ai_key_push_gates || latestCfg.ai_key_push_gates);
    const latestPrev = draftGates[cleanScope] || prev;
    const draftPcCheck = assertGateAndPendingClearHealthy(latestPrev, cleanScope, 'reservation-draft');
    startClearSeq = latestPrev.clearSeq || 0;
    startMinKeyGen = latestPrev.minKeyGen || 0;
    pendingClearToReplay = draftPcCheck.state === 'valid' ? { ...draftPcCheck.value } : null;
    const baseIssuedGen = Math.max(latestPrev.nextIssuedKeyGen || 0, latestPrev.lastVerifiedKeyGen || 0, latestPrev.minKeyGen || 0);
    issuedKeyGen = safeIncrementCounter(baseIssuedGen, `ai_key_push_gates[${cleanScope}].nextIssuedKeyGen`);
    draftGates[cleanScope] = {
      ...latestPrev,
      nextIssuedKeyGen: issuedKeyGen,
      pendingOpId: saveOpId,
      updatedAt: Date.now(),
    };
    return { ...baseDraft, ai_key_push_gates: draftGates };
  });

  const replayPendingClear = async (pcObj, expectedGateSeq, expectedGateMin) => {
    const pcCheck = validatePendingClearAgainstGate(pcObj, expectedGateSeq, expectedGateMin);
    if (pcCheck.state !== 'valid') {
      throw new PluginError(
        'PENDING_CLEAR_CORRUPT',
        t(
          `补放待确认清除缺少合法的正整数 clearSeq/minKeyGen 或与闸门不一致（${pcCheck.reason || 'invalid'}）。`,
          `Pending clear replay rejected due to corrupt or mismatched pendingClear (${pcCheck.reason || 'invalid'}).`,
        ),
        { scope: cleanScope, reason: pcCheck.reason || 'invalid' },
      );
    }
    const { clearSeq: pcSeq, minKeyGen: pcMin, reason: pcReason } = pcCheck.value;
    const clr = await cindy.node.request({
      method: 'vault/clear_chat_api_key',
      params: {
        scope: cleanScope,
        clearSeq: pcSeq,
        minKeyGen: pcMin,
        reason: pcReason || 'recover-pending-clear',
        ...(leaseFields && typeof leaseFields === 'object' ? leaseFields : {}),
      },
      timeoutMs: 15000,
    });
    const classified = classifyClearChatKeyReceipt(clr, { scope: cleanScope, clearSeq: pcSeq, minKeyGen: pcMin });
    if (classified.kind === 'stale-ignored') {
      throw new PluginError(
        'CHAT_KEY_SAVE_SUPERSEDED_BY_CLEAR',
        t('补放清除时检测到更新代次已生效，已中止旧密钥保存。', 'Detected newer key/clear generation during pending clear recovery; aborting stale save.'),
        { scope: cleanScope, startClearSeq, saveOpId },
      );
    }
    if (classified.kind !== 'verified') {
      throw new PluginError(
        classified.code || 'VAULT_CLEAR_UNVERIFIED',
        classified.message || t('补放待确认清除失败，已中止新密钥保存。', 'Pending clear recovery failed; refusing new key save until clear verifies.'),
      );
    }
    await clearPendingClearOnKv(cleanScope, pcSeq);
  };

  if (pendingClearToReplay !== null && pendingClearToReplay !== undefined) {
    await replayPendingClear(pendingClearToReplay, startClearSeq, startMinKeyGen);
  }

  const resolvedOrigin = typeof getOrigin === 'function' ? (getOrigin() || {}) : {};
  const effProvider = String(resolvedOrigin.provider ?? provider ?? '').trim();
  const effBaseUrl = String(resolvedOrigin.baseUrl ?? baseUrl ?? '').trim();

  const invokeSetKey = () =>
    cindy.node.request({
      method: 'vault/set_chat_api_key',
      params: {
        scope: cleanScope,
        apiKey,
        ...(effProvider ? { provider: effProvider } : {}),
        ...(effBaseUrl ? { baseUrl: effBaseUrl } : {}),
        minKeyGen: startMinKeyGen,
        expectedClearSeq: startClearSeq,
        saveOpId,
        keyGen: issuedKeyGen,
        ...(leaseFields && typeof leaseFields === 'object' ? leaseFields : {}),
        pluginVersion: PLUGIN_VERSION,
      },
      timeoutMs: 15000,
    });

  let setRes = await invokeSetKey();
  if (
    !setRes?.ok &&
    startClearSeq > 0 &&
    (setRes?.errorCode === 'CHAT_KEY_CLEAR_PENDING_REPLAY' || setRes?.errorCode === 'CHAT_KEY_CLEAR_UNVERIFIED')
  ) {
    await replayPendingClear(
      { clearSeq: startClearSeq, minKeyGen: startMinKeyGen, reason: 'recover-clear-sync' },
      startClearSeq,
      startMinKeyGen,
    );
    setRes = await invokeSetKey();
  }

  if (!setRes?.ok) {
    throw new PluginError(
      setRes?.errorCode || 'VAULT_WRITE_ERROR',
      setRes?.message || t('保存 AI 模型密钥失败。', 'Failed to save AI API key.'),
    );
  }

  const r = setRes.result || {};
  const receiptKeyGen = r.keyGen;
  const receiptClearSeq = r.clearSeq;
  const strictSetReceiptValid = isVerifiedSetChatKeyReceipt(setRes, {
    scope: cleanScope,
    clearSeq: startClearSeq,
    keyGen: issuedKeyGen,
    saveOpId,
  });
  let superseded = false;
  let incompleteReceipt = false;
  let supersededReason = '';
  let nextCfg = null;

  nextCfg = await mutateKvConfig((latestCfg) => {
    const latestGate = getAiKeyPushGate(latestCfg, cleanScope);
    if (latestGate.gateCorrupt === true) {
      throw new PluginError(
        'PENDING_CLEAR_CORRUPT',
        t(
          `提交密钥回执时检测到闸门字段损坏（${latestGate.gateCorruptReason || 'gate-corrupt'}），已拒绝修改闸门。`,
          `Corrupt gate detected during save receipt commit (${latestGate.gateCorruptReason || 'gate-corrupt'}); refusing mutation.`,
        ),
        { scope: cleanScope, reason: latestGate.gateCorruptReason || 'gate-corrupt' },
      );
    }
    const clearSeqChanged = latestGate.clearSeq !== startClearSeq;
    const exactKeyGenMatch = Number.isSafeInteger(receiptKeyGen) && receiptKeyGen === issuedKeyGen;
    const exactClearSeqMatch = Number.isSafeInteger(receiptClearSeq) && receiptClearSeq === startClearSeq;
    const newerSaveExists =
      Boolean(latestGate.lastVerifiedSaveOpId) &&
      latestGate.lastVerifiedSaveOpId !== saveOpId &&
      exactKeyGenMatch &&
      latestGate.lastVerifiedKeyGen >= receiptKeyGen;
    const receiptVerified = strictSetReceiptValid && receiptKeyGen >= latestGate.minKeyGen;

    if (clearSeqChanged || newerSaveExists || !receiptVerified) {
      superseded = true;
      incompleteReceipt = !clearSeqChanged && !newerSaveExists && !strictSetReceiptValid;
      supersededReason = clearSeqChanged
        ? `clearSeq advanced (${startClearSeq} -> ${latestGate.clearSeq})`
        : newerSaveExists
          ? `superseded by newer verified save (${latestGate.lastVerifiedSaveOpId}@gen=${latestGate.lastVerifiedKeyGen})`
          : !exactClearSeqMatch
            ? `receipt clearSeq mismatch (expected ${startClearSeq}, got ${String(receiptClearSeq)})`
            : !exactKeyGenMatch
              ? `receipt keyGen missing or mismatch (expected ${issuedKeyGen}, got ${String(receiptKeyGen)})`
              : !strictSetReceiptValid
                ? 'incomplete set_chat_api_key receipt (missing ok/scope/configured/pushable/verifiedReadback/saveOpId)'
                : 'unverified or stale save receipt';
      return null;
    }

    const gates = sanitizeAiKeyPushGates(latestCfg.ai_key_push_gates);
    const prev = gates[cleanScope] || latestGate;
    gates[cleanScope] = {
      ...prev,
      clearSeq: latestGate.clearSeq,
      minKeyGen: Math.max(latestGate.minKeyGen, receiptKeyGen),
      nextIssuedKeyGen: Math.max(prev.nextIssuedKeyGen || 0, receiptKeyGen),
      blocked: false,
      lastVerifiedSaveOpId: saveOpId,
      lastVerifiedKeyGen: receiptKeyGen,
      pendingOpId: prev.pendingOpId === saveOpId ? '' : (prev.pendingOpId || ''),
      pendingClear: null,
      unverifiedWrite: false,
      reason: 'verified-save',
      updatedAt: Date.now(),
    };
    delete gates[cleanScope].pendingClearCorrupt;
    delete gates[cleanScope].pendingClearCorruptReason;
    return { ...latestCfg, ai_key_push_gates: gates };
  });

  if (superseded) {
    throw new PluginError(
      incompleteReceipt ? 'VAULT_WRITE_UNVERIFIED' : 'CHAT_KEY_SAVE_SUPERSEDED_BY_CLEAR',
      t(
        `模型密钥保存回执未通过核验或已被更新操作取代（${supersededReason}），已保持当前闸门状态不变。`,
        `AI key save receipt rejected (${supersededReason}); current gate/key state preserved untouched.`,
      ),
      { scope: cleanScope, saveOpId, startClearSeq, savedKeyGen: receiptKeyGen },
    );
  }

  return {
    result: r,
    nextCfg,
    reservedCfg,
    saveOpId,
    keyGen: receiptKeyGen,
    clearSeq: startClearSeq,
  };
}

// Strict failure continuation inside KV lock (P1-1: exact quadruple (pid, id, gen, sn) OR expectedGen: null only when currently empty!):
//   - NEVER performs unconditional overwrite!
//   - When obligationId + expectedGen provided: strictly matches exact (pid, id, gen); skips if already settled/superseded.
//   - When expectedGen === null (caller saw no pending at start, e.g. repeat cloud sync list failure):
//     skips if KV now already has any obligation for pid OR if requireCloudMode && hybrid_mode_enabled !== false;
//     otherwise freezes current host_inject_seq inside the KV lock and writes a properly fenced disable-seq obligation!
async function recordObligationFailureInKv(entries = []) {
  const list = Array.isArray(entries) ? entries.filter((e) => e && typeof e.profile === 'string' && e.profile.trim()) : [];
  if (list.length === 0) return;
  await mutateKvConfig((latestCfg) => {
    const seqRef = { seq: normalizeNonNegInt(latestCfg.pending_ai_revocations_seq, 0) };
    const nextMap = sanitizePendingAiRevocations(latestCfg.pending_ai_revocations, latestCfg.profiles, seqRef);
    const draft = {
      ...latestCfg,
      pending_ai_revocations: nextMap,
      pending_ai_revocations_seq: seqRef.seq,
    };
    let mutated = false;
    const now = Date.now();
    for (const item of list) {
      const pid = String(item.profile || '').trim().slice(0, 64);
      if (isInvalidPendingProfileId(pid)) continue;
      const itemSn = item.allInstances === true ? '' : String(item.sn || '').trim();
      if (item.expectedGen === null) {
        // Strict expectedGen: null semantics -> if ANY obligation already exists for pid, SKIP without overwriting!
        const existingObs = draft.pending_ai_revocations[pid]?.obligations || [];
        if (existingObs.length > 0) continue;
        if (item.requireCloudMode === true && latestCfg.hybrid_mode_enabled !== false) continue;
        const frozenSeq = normalizeNonNegInt(latestCfg.host_inject_seq, 0);
        const fence = item.revokeFence || { mode: 'disable-seq', maxHostInjectSeq: frozenSeq };
        applyPendingRevocationsOnDraft(draft, [
          {
            profile: pid,
            allInstances: !itemSn,
            ...(itemSn ? { sn: itemSn } : {}),
            scope: item.scope || 'all',
            reason: item.reason || 'revoke-pending',
            revokeFence: fence,
          },
        ]);
        mutated = true;
        continue;
      }
      // Exact (pid, obligationId, expectedGen) matching!
      // P1-A invariant: failure continuation inside KV lock MUST NEVER expand targeted targetSns
      // with unrelated SNs and MUST NEVER revoke any already-verified SN from clearedSns!
      const obId = String(item.obligationId || '').trim();
      const expGen = item.expectedGen;
      if (!obId || !isStrictPosSafeInt(expGen)) continue;
      const entry = draft.pending_ai_revocations[pid];
      if (!entry || !Array.isArray(entry.obligations)) continue;
      const matched = entry.obligations.filter((o) => o.id === obId && o.gen === expGen);
      if (matched.length !== 1) continue;
      const prevOb = matched[0];
      if (prevOb.fenceInvalid === true) continue;
      // If itemSn is provided, verify it is actually applicable & still pending for prevOb:
      //   - For targeted obligations (allInstances === false), unrelated SNs not in targetSns are ignored (never added).
      //   - Already-cleared SNs in clearedSns are NEVER removed (never revoking verified watermark receipts).
      //   - Applicable un-cleared SNs already remain pending in KV untouched (no gen bump, no scope expansion).
    }
    return mutated ? draft : null;
  });
}

// Cloud-mode convergence without pending: inside cross-VM KV lock, verify config is STILL cloud,
// freeze current host_inject_seq, and create a targeted disable-seq obligation for sn (unless already covered/cleared)!
async function ensureCloudDisableObligationInKv(profileId, sn, { reason = 'cloud-converge' } = {}) {
  const pid = String(profileId || '').trim().slice(0, 64);
  const cleanSn = String(sn || '').trim();
  if (isInvalidPendingProfileId(pid) || !cleanSn) return { created: null, existing: null, abortedNotCloud: false, skipAlreadyCleared: false };
  let outcome = { created: null, existing: null, abortedNotCloud: false, skipAlreadyCleared: false };
  await mutateKvConfig((latestCfg) => {
    if (latestCfg.hybrid_mode_enabled !== false) {
      outcome = { created: null, existing: null, abortedNotCloud: true, skipAlreadyCleared: false };
      return null;
    }
    const seqRef = { seq: normalizeNonNegInt(latestCfg.pending_ai_revocations_seq, 0) };
    const nextMap = sanitizePendingAiRevocations(latestCfg.pending_ai_revocations, latestCfg.profiles, seqRef);
    const existingObs = nextMap[pid]?.obligations || [];
    const matchingDisable = existingObs.find(
      (ob) =>
        ob.fenceInvalid !== true &&
        ob.legacyPartialMissingSourceInjectSeq !== true &&
        ob.revokeFence?.mode === 'disable-seq' &&
        isObligationApplicableToSn(ob, cleanSn),
    );
    if (matchingDisable) {
      if ((matchingDisable.clearedSns || []).includes(cleanSn)) {
        outcome = { created: null, existing: matchingDisable, abortedNotCloud: false, skipAlreadyCleared: true };
      } else {
        outcome = { created: null, existing: matchingDisable, abortedNotCloud: false, skipAlreadyCleared: false };
      }
      return null;
    }
    const frozenSeq = normalizeNonNegInt(latestCfg.host_inject_seq, 0);
    const draft = {
      ...latestCfg,
      pending_ai_revocations: nextMap,
      pending_ai_revocations_seq: seqRef.seq,
    };
    const createdMap = applyPendingRevocationsOnDraft(draft, [
      {
        profile: pid,
        allInstances: false,
        targetSns: [cleanSn],
        scope: 'all',
        reason,
        revokeFence: { mode: 'disable-seq', maxHostInjectSeq: frozenSeq },
      },
    ]);
    outcome = {
      created: createdMap[pid]?.[0]?.obligation || null,
      existing: null,
      abortedNotCloud: false,
      skipAlreadyCleared: false,
    };
    return draft;
  });
  return outcome;
}

// Single-obligation single-instance settlement matching exact quadruple (pid, id, gen, sn):
//   - Hard receipt/terminal-delete boundary (P1-B): callers MUST explicitly prove ONE of:
//       * keyedOnly: true (legacyPartialMissingSourceInjectSeq keyed half only; NEVER settles obligation)
//       * verifiedWatermarkReceipt: true (genuine gateway revocation receipt with watermarkRecorded === true)
//       * terminalDeletedConfirmed: true (confirmed HTTP 200/204 terminal instance deletion; NEVER HTTP 202)
//   - Targeted obligation boundary (allInstances === false): may settle independently EVEN when listing had
//     filtered: true / coverageComplete: false ONLY once EVERY target in targetSns has individually received
//     a verified watermarkRecorded === true receipt (or confirmed terminal 200/204 deletion).
//   - Full-instance obligation (allInstances === true): NEVER removes the obligation here; only appends sn to clearedSns.
//   - NEVER touches invalid/partial/conflicting-duplicate obligations or any other obligation's clearedSns!
async function markObligationSnClearedInKv(
  profileId,
  obligationId,
  expectedGen,
  sn,
  { keyedOnly = false, verifiedWatermarkReceipt = false, terminalDeletedConfirmed = false } = {},
) {
  const pid = String(profileId || '').trim().slice(0, 64);
  const obId = String(obligationId || '').trim();
  const cleanSn = String(sn || '').trim();
  if (isInvalidPendingProfileId(pid) || !obId || !isStrictPosSafeInt(expectedGen) || !cleanSn) return;
  if (keyedOnly !== true && verifiedWatermarkReceipt !== true && terminalDeletedConfirmed !== true) return;
  await mutateKvConfig((latestCfg) => {
    const seqRef = { seq: normalizeNonNegInt(latestCfg.pending_ai_revocations_seq, 0) };
    const nextMap = sanitizePendingAiRevocations(latestCfg.pending_ai_revocations, latestCfg.profiles, seqRef);
    const entry = nextMap[pid];
    if (!entry || !Array.isArray(entry.obligations)) return null;
    const matchIndices = [];
    for (let i = 0; i < entry.obligations.length; i += 1) {
      if (entry.obligations[i].id === obId && entry.obligations[i].gen === expectedGen) matchIndices.push(i);
    }
    if (matchIndices.length !== 1) return null;
    const idx = matchIndices[0];
    const ob = entry.obligations[idx];

    if (keyedOnly === true) {
      if (ob.legacyPartialMissingSourceInjectSeq !== true) return null;
      const curKeyed = Array.isArray(ob.keyedClearedSns) ? ob.keyedClearedSns : [];
      if (curKeyed.includes(cleanSn)) return null;
      const nextObs = [...entry.obligations];
      nextObs[idx] = { ...ob, keyedClearedSns: [...curKeyed, cleanSn], updatedAt: Date.now() };
      nextMap[pid] = { obligations: nextObs };
      return { ...latestCfg, pending_ai_revocations: nextMap, pending_ai_revocations_seq: seqRef.seq };
    }

    if (ob.fenceInvalid === true || ob.legacyPartialMissingSourceInjectSeq === true) return null;

    if (ob.allInstances === true) {
      if ((ob.clearedSns || []).includes(cleanSn)) return null;
      const nextObs = [...entry.obligations];
      nextObs[idx] = { ...ob, clearedSns: [...(ob.clearedSns || []), cleanSn], updatedAt: Date.now() };
      nextMap[pid] = { obligations: nextObs };
      return { ...latestCfg, pending_ai_revocations: nextMap, pending_ai_revocations_seq: seqRef.seq };
    }

    // Targeted obligation (allInstances === false): settle independently ONLY when ALL targetSns
    // have individually received verified watermarkRecorded === true receipts (or confirmed terminal 200/204 deletes).
    const targets = Array.isArray(ob.targetSns) ? ob.targetSns : [];
    if (!targets.includes(cleanSn)) return null;
    const nextCleared = [...new Set([...(ob.clearedSns || []), cleanSn])];
    const allTargetsCleared = targets.length > 0 && targets.every((s) => nextCleared.includes(s));
    const nextObs = [...entry.obligations];
    if (allTargetsCleared) {
      nextObs.splice(idx, 1);
    } else {
      nextObs[idx] = { ...ob, clearedSns: nextCleared, updatedAt: Date.now() };
    }
    if (nextObs.length === 0) {
      delete nextMap[pid];
    } else {
      nextMap[pid] = { obligations: nextObs };
    }
    return { ...latestCfg, pending_ai_revocations: nextMap, pending_ai_revocations_seq: seqRef.seq };
  });
}

// Single-obligation full-profile settlement matching exact (pid, id, gen):
//   - Hard vetoes: paginationComplete === true, coverageComplete === true, failedCount === 0,
//     NOT fenceInvalid, NOT legacyPartialMissingSourceInjectSeq!
//   - NEVER shares succeededSns across obligations!
//   - Removes ONLY this obligation when all applicable targets are cleared (or terminal deleted/removed);
//     deletes pending_ai_revocations[pid] ONLY when obligations.length === 0!
async function finalizeObligationInKv(
  profileId,
  obligationId,
  expectedGen,
  {
    hasOfflineUnrevoked = true,
    paginationComplete = false,
    coverageComplete = false,
    runningSns = null,
    succeededSns = null,
    offlineSns = null,
    deletedSns = null,
    failedCount = 0,
  } = {},
) {
  const pid = String(profileId || '').trim().slice(0, 64);
  const obId = String(obligationId || '').trim();
  if (
    isInvalidPendingProfileId(pid) ||
    !obId ||
    !isStrictPosSafeInt(expectedGen) ||
    paginationComplete !== true ||
    coverageComplete !== true ||
    failedCount > 0
  ) {
    return;
  }
  await mutateKvConfig((latestCfg) => {
    const seqRef = { seq: normalizeNonNegInt(latestCfg.pending_ai_revocations_seq, 0) };
    const nextMap = sanitizePendingAiRevocations(latestCfg.pending_ai_revocations, latestCfg.profiles, seqRef);
    const entry = nextMap[pid];
    if (!entry || !Array.isArray(entry.obligations)) return null;
    const matchIndices = [];
    for (let i = 0; i < entry.obligations.length; i += 1) {
      if (entry.obligations[i].id === obId && entry.obligations[i].gen === expectedGen) matchIndices.push(i);
    }
    if (matchIndices.length !== 1) return null;
    const idx = matchIndices[0];
    const ob = entry.obligations[idx];
    if (ob.fenceInvalid === true || ob.legacyPartialMissingSourceInjectSeq === true) return null;

    const coveredSns = new Set([
      ...(Array.isArray(ob.clearedSns) ? ob.clearedSns : []),
      ...(Array.isArray(succeededSns) ? succeededSns : []),
    ]);
    const deletedSet = new Set(Array.isArray(deletedSns) ? deletedSns.map((s) => String(s || '').trim()).filter(Boolean) : []);
    const cleanRunning = Array.isArray(runningSns) ? runningSns.map((s) => String(s || '').trim()).filter(Boolean) : [];
    const cleanOffline = Array.isArray(offlineSns) ? offlineSns.map((s) => String(s || '').trim()).filter(Boolean) : [];

    if (ob.allInstances === true) {
      const unrevokedOffline = cleanOffline.filter((s) => !coveredSns.has(s));
      const effectiveOfflineUnrevoked =
        cleanOffline.length > 0 ? unrevokedOffline.length > 0 : Boolean(hasOfflineUnrevoked);
      if (effectiveOfflineUnrevoked) return null;
      if (cleanRunning.length === 0 && cleanOffline.length === 0 && deletedSet.size === 0) return null;
      if (!cleanRunning.every((s) => coveredSns.has(s))) return null;
    } else {
      const targets = Array.isArray(ob.targetSns) ? ob.targetSns : [];
      if (targets.length === 0) return null;
      const allCoveredOrDeleted = targets.every((s) => coveredSns.has(s) || deletedSet.has(s));
      if (!allCoveredOrDeleted) return null;
    }

    const nextObs = [...entry.obligations];
    nextObs.splice(idx, 1);
    if (nextObs.length === 0) {
      delete nextMap[pid];
    } else {
      nextMap[pid] = { obligations: nextObs };
    }
    return { ...latestCfg, pending_ai_revocations: nextMap, pending_ai_revocations_seq: seqRef.seq };
  });
}

// Explicit operator recovery for fenceInvalid or legacyPartialMissingSourceInjectSeq obligations:
//   - Requires exact (pid, obligationId, gen) AND explicit acknowledgeInvalidFence: true (or acknowledgeLegacyPartialFence: true)!
//   - Removes ONLY the specified obligation; NEVER guesses bounds and NEVER auto-skips!
async function recoverPendingRevocationObligationInKv({
  profileId = '',
  obligationId = '',
  gen = undefined,
  acknowledgeInvalidFence = false,
  acknowledgeLegacyPartialFence = false,
} = {}) {
  const pid = String(profileId || '').trim().slice(0, 64);
  const obId = String(obligationId || '').trim();
  if (isInvalidPendingProfileId(pid) || !obId || !isStrictPosSafeInt(gen)) {
    throw new PluginError(
      'INVALID_ARGUMENT',
      t(
        '显式恢复待撤销义务必须精确传入有效的 profileId、obligationId 和正整数 gen。',
        'Explicit obligation recovery requires exact profileId, obligationId, and positive safe integer gen.',
      ),
    );
  }
  let recoveredObligations = [];
  let remainingCount = 0;
  await mutateKvConfig((latestCfg) => {
    const seqRef = { seq: normalizeNonNegInt(latestCfg.pending_ai_revocations_seq, 0) };
    const nextMap = sanitizePendingAiRevocations(latestCfg.pending_ai_revocations, latestCfg.profiles, seqRef);
    const entry = nextMap[pid];
    const obs = Array.isArray(entry?.obligations) ? entry.obligations : [];
    // Match ALL copies sharing (obId, gen) so duplicate-id conflict copies are ALL covered (never mis-picked by findIndex!).
    const matched = obs.filter((o) => o.id === obId && o.gen === gen);
    if (matched.length === 0) {
      throw new PluginError(
        'OBLIGATION_NOT_FOUND',
        t(
          `未找到匹配的待撤销义务（profile=${pid}, id=${obId}, gen=${gen}）。`,
          `Pending revocation obligation not found (profile=${pid}, id=${obId}, gen=${gen}).`,
        ),
        { profile: pid, obligationId: obId, gen },
      );
    }
    for (const targetOb of matched) {
      if (targetOb.fenceInvalid === true) {
        if (acknowledgeInvalidFence !== true) {
          throw new PluginError(
            'EXPLICIT_RECOVERY_ACK_REQUIRED',
            t(
              '清理无效围栏义务必须显式传入 acknowledgeInvalidFence: true。',
              'Recovering a fenceInvalid obligation requires explicit acknowledgeInvalidFence: true.',
            ),
            { profile: pid, obligationId: obId, gen },
          );
        }
      } else if (targetOb.legacyPartialMissingSourceInjectSeq === true) {
        if (acknowledgeLegacyPartialFence !== true) {
          throw new PluginError(
            'EXPLICIT_RECOVERY_ACK_REQUIRED',
            t(
              '清理旧版缺 maxSourceInjectSeq 残缺义务必须显式传入 acknowledgeLegacyPartialFence: true。',
              'Recovering a legacy partial obligation missing maxSourceInjectSeq requires explicit acknowledgeLegacyPartialFence: true.',
            ),
            { profile: pid, obligationId: obId, gen },
          );
        }
      } else {
        throw new PluginError(
          'OBLIGATION_NOT_RECOVERABLE',
          t(
            '该义务拥有完整有效围栏，不能通过显式恢复跳过，必须执行正常带围栏撤销结清。',
            'Obligation has a complete valid fence and cannot be force-cleared; execute normal fenced revocation instead.',
          ),
          { profile: pid, obligationId: obId, gen },
        );
      }
    }
    recoveredObligations = matched;
    const nextObs = obs.filter((o) => !(o.id === obId && o.gen === gen));
    remainingCount = nextObs.length;
    if (nextObs.length === 0) {
      delete nextMap[pid];
    } else {
      nextMap[pid] = { obligations: nextObs };
    }
    return { ...latestCfg, pending_ai_revocations: nextMap, pending_ai_revocations_seq: seqRef.seq };
  });
  return {
    ok: true,
    recovered: true,
    profile: pid,
    obligationId: obId,
    gen,
    recoveredCount: recoveredObligations.length,
    remainingCount,
    recoveredObligation: recoveredObligations[0] || null,
    recoveredObligations,
  };
}

function deriveRepoProfileId(backend, slugOrLeaf, existingIds = []) {
  const b = backend === 'github' ? 'github' : 'cnb';
  const raw = String(slugOrLeaf || 'desktop').trim().replace(/^\/+|\/+$/g, '');
  const cleanSlug = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 40) || 'desktop';
  const base = (cleanSlug.startsWith(`${b}-`) ? cleanSlug : `${b}-${cleanSlug}`).slice(0, 48);
  const existing = new Set(Array.isArray(existingIds) ? existingIds : []);
  if (!existing.has(base)) return base;
  for (let i = 2; i <= 99; i += 1) {
    const suffix = `-${i}`;
    const cand = `${base.slice(0, Math.max(1, 48 - suffix.length))}${suffix}`;
    if (!existing.has(cand)) return cand;
  }
  return base;
}

let kvWriteQueue = Promise.resolve();

function parseStrictBoolean(value, name, defaultValue = false, { errorCode = 'INVALID_ARGUMENT' } = {}) {
  // P2-2: Explicit `null` is NEVER treated as undefined/default; must be a strict boolean!
  if (value === undefined) return defaultValue;
  if (typeof value === 'boolean') return value;
  throw new PluginError(
    errorCode,
    t(
      `参数 ${name} 必须为严格布尔值（true/false），禁止传入 ${value === null ? 'null' : typeof value}。`,
      `Argument '${name}' must be a strict boolean (true/false); received ${value === null ? 'null' : typeof value}.`,
    ),
    { argument: name, receivedType: value === null ? 'null' : typeof value },
  );
}

function runKvSerialized(fn) {
  const next = kvWriteQueue.then(fn, fn);
  kvWriteQueue = next.then(() => {}, () => {});
  return next;
}

async function readKvConfig() {
  let resp;
  try {
    resp = await fetch('/kv');
  } catch (err) {
    throw new PluginError(
      'KV_READ_FAILED',
      t(
        `读取本地配置失败（${err instanceof Error ? err.message : String(err)}），为防止覆盖现有档案已中止操作。`,
        `Failed to read /kv config (${err instanceof Error ? err.message : String(err)}); refusing to fall back to empty config.`,
      ),
    );
  }
  if (!resp || (!resp.ok && resp.status !== 404)) {
    throw new PluginError(
      'KV_READ_FAILED',
      t(
        `读取本地配置失败（HTTP ${resp?.status || 0}），为防止覆盖现有档案已中止操作。`,
        `Failed to read /kv config (HTTP ${resp?.status || 0}); refusing to fall back to empty config.`,
      ),
    );
  }
  let raw = {};
  if (resp.status !== 404) {
    try {
      raw = await resp.json();
    } catch (err) {
      throw new PluginError(
        'KV_READ_FAILED',
        t(
          `解析本地配置失败（${err instanceof Error ? err.message : String(err)}），为防止覆盖现有档案已中止操作。`,
          `Failed to parse /kv config JSON (${err instanceof Error ? err.message : String(err)}); refusing to fall back to empty config.`,
        ),
      );
    }
  }
  if (raw !== null && raw !== undefined && (typeof raw !== 'object' || Array.isArray(raw))) {
    throw new PluginError(
      'KV_READ_FAILED',
      t('本地配置格式异常，已中止写入以防数据损坏。', 'Unexpected /kv config format; aborting to prevent data corruption.'),
    );
  }
  const obj = raw && typeof raw === 'object' ? raw : {};
  if (obj.profiles !== undefined) {
    if (!Array.isArray(obj.profiles)) {
      throw new PluginError(
        'KV_CORRUPT_PROFILES',
        t(
          '本地配置中的 profiles 字段格式异常（非数组或为 null），已拒绝回退或覆盖以防清空现有档案。',
          'Malformed /kv profiles field (expected array); refusing to fall back to empty list.',
        ),
      );
    }
    for (let i = 0; i < obj.profiles.length; i += 1) {
      const item = obj.profiles[i];
      if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.id !== 'string' || !item.id.trim()) {
        throw new PluginError(
          'KV_CORRUPT_PROFILES',
          t(
            `本地配置中的 profiles[${i}] 格式损坏（非对象或缺少有效字符串 id），已拒绝读改以防数据丢失。`,
            `Malformed /kv profiles[${i}] entry (expected object with non-empty string id); aborting to prevent corruption.`,
          ),
          { index: i },
        );
      }
    }
  }
  const cleanProfiles = Array.isArray(obj.profiles) ? obj.profiles.map(sanitizeProfileForKv) : [];
  const seqRef = { seq: normalizeNonNegInt(obj.pending_ai_revocations_seq, 0) };
  const cleanPending = sanitizePendingAiRevocations(obj.pending_ai_revocations, cleanProfiles, seqRef);
  return {
    ...DEFAULT_SETTINGS,
    ...obj,
    _kvRev: normalizeNonNegInt(obj._kvRev, 0),
    host_inject_seq: normalizeNonNegInt(obj.host_inject_seq, 0),
    hybrid_mode_enabled: obj.hybrid_mode_enabled !== false,
    hybrid_intent_gen: normalizeNonNegInt(obj.hybrid_intent_gen, 0),
    hybrid_embedded_chat: obj.hybrid_embedded_chat === 'visible' ? 'visible' : 'hidden',
    hybrid_compact_bar: obj.hybrid_compact_bar !== false,
    global_ai: sanitizeGlobalAiConfig(obj.global_ai),
    pending_ai_revocations: cleanPending,
    pending_ai_revocations_seq: seqRef.seq,
    ai_key_push_gates: sanitizeAiKeyPushGates(obj.ai_key_push_gates),
    _bootstrapPending: sanitizePendingCoordMap(obj._bootstrapPending),
    _launchPending: sanitizePendingCoordMap(obj._launchPending),
    profiles: cleanProfiles,
  };
}

const KV_LOCK_CLIENT_ID = `vm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
const KV_LOCK_ACQUIRE_TIMEOUT_MS = 5000;

function generateKvLockId() {
  return `kvlock-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}-${Math.random().toString(36).slice(2, 10)}`;
}

function generateKvWriteId() {
  return `kvwrite-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}-${Math.random().toString(36).slice(2, 10)}`;
}

function assertCrossVmKvWriteAvailable() {
  const hasNodeRequest = Boolean(typeof cindy !== 'undefined' && cindy?.node && typeof cindy.node.request === 'function');
  const serverCasConfirmed = Boolean(typeof cindy !== 'undefined' && cindy?.kvCapabilities?.cas === true);
  if (!hasNodeRequest && !serverCasConfirmed) {
    throw new PluginError(
      'KV_CROSS_VM_LOCK_UNAVAILABLE',
      t(
        '当前环境缺少 Node Worker 跨 VM KV 锁（cindy.node.request）且未确认服务端条件 CAS，拒绝整包 PUT /kv 写入。',
        'Cross-VM KV mutex (cindy.node.request) is unavailable and server-side CAS is not confirmed; refusing whole-object PUT /kv write.',
      ),
    );
  }
  return { hasNodeRequest, serverCasConfirmed };
}

async function writeKvConfigUnlocked(nextCfg, { expectedRev = undefined, lockHandle = null } = {}) {
  const { hasNodeRequest } = assertCrossVmKvWriteAvailable();
  const cleanProfiles = Array.isArray(nextCfg?.profiles) ? nextCfg.profiles.map(sanitizeProfileForKv) : [];
  const seqRef = { seq: normalizeNonNegInt(nextCfg?.pending_ai_revocations_seq, 0) };
  const cleanPending = sanitizePendingAiRevocations(nextCfg?.pending_ai_revocations, cleanProfiles, seqRef);
  // Variable semantics (P0-3):
  //   - `expectedRev` (param) / `prevRev`: previous revision `r` (sent in X-CloudDive-Expected-Rev & stored as pendingPut.previousRev)
  //   - `nextRev`: target new revision `r + 1` (written to safeCfg._kvRev & stored as pendingPut.expectedRev)
  //   - Read-only GET /kv reconciliation ALWAYS strictly verifies `GET._kvRev === nextRev && GET._kvWriteId === writeId`!
  const rawNextRev = nextCfg?._kvRev;
  if (rawNextRev !== undefined && (typeof rawNextRev !== 'number' || !Number.isSafeInteger(rawNextRev) || rawNextRev < 0)) {
    throw new PluginError(
      'COUNTER_OVERFLOW',
      t(
        `KV 版本号 _kvRev 超出安全整数范围或非法（value=${String(rawNextRev)}），已拒绝写入。`,
        `KV revision _kvRev exceeds MAX_SAFE_INTEGER or is invalid (value=${String(rawNextRev)}); refusing write.`,
      ),
      { counter: '_kvRev', value: rawNextRev, maxSafeInteger: Number.MAX_SAFE_INTEGER },
    );
  }
  const nextRev = rawNextRev === undefined ? 0 : rawNextRev;
  const prevRev = typeof expectedRev === 'number' && Number.isSafeInteger(expectedRev) && expectedRev >= 0 ? expectedRev : nextRev;
  const writeId = generateKvWriteId();
  const safeCfg = {
    ...DEFAULT_SETTINGS,
    ...(nextCfg && typeof nextCfg === 'object' ? nextCfg : {}),
    _kvRev: nextRev,
    _kvWriteId: writeId,
    host_inject_seq: normalizeNonNegInt(nextCfg?.host_inject_seq, 0),
    hybrid_mode_enabled: nextCfg?.hybrid_mode_enabled !== false,
    hybrid_intent_gen: normalizeNonNegInt(nextCfg?.hybrid_intent_gen, 0),
    hybrid_embedded_chat: nextCfg?.hybrid_embedded_chat === 'visible' ? 'visible' : 'hidden',
    hybrid_compact_bar: nextCfg?.hybrid_compact_bar !== false,
    global_ai: sanitizeGlobalAiConfig(nextCfg?.global_ai),
    pending_ai_revocations: cleanPending,
    pending_ai_revocations_seq: seqRef.seq,
    ai_key_push_gates: sanitizeAiKeyPushGates(nextCfg?.ai_key_push_gates),
    _bootstrapPending: sanitizePendingCoordMap(nextCfg?._bootstrapPending),
    _launchPending: sanitizePendingCoordMap(nextCfg?._launchPending),
    profiles: cleanProfiles,
  };
  delete safeCfg.apiKey;
  delete safeCfg.chat_api_key;

  // Write-Ahead pendingPut protocol covering ALL whole-object PUT /kv writes:
  //   1. Persist pendingPut atomically into _kv.lock BEFORE sending PUT /kv and refresh (dev, ino)!
  //      If begin_kv_put fails -> 0 PUT /kv calls!
  if (lockHandle && hasNodeRequest) {
    let beg;
    try {
      beg = await cindy.node.request({
        method: 'vault/begin_kv_put',
        params: {
          lockId: lockHandle.lockId,
          writeId,
          expectedRev: nextRev,
          previousRev: prevRev,
          dev: lockHandle.dev,
          ino: lockHandle.ino,
        },
        timeoutMs: 5000,
      });
    } catch (err) {
      throw new PluginError(
        'KV_LOCK_FAILED',
        t(
          `写入前预记 pendingPut 失败（${err instanceof Error ? err.message : String(err)}），已中止 PUT /kv。`,
          `Failed to persist write-ahead pendingPut before PUT /kv (${err instanceof Error ? err.message : String(err)}); aborting with 0 PUTs.`,
        ),
        { lockId: lockHandle.lockId, writeId },
      );
    }
    if (
      !beg ||
      beg.ok !== true ||
      !beg.result ||
      beg.result.ok !== true ||
      typeof beg.result.dev !== 'number' ||
      typeof beg.result.ino !== 'number'
    ) {
      const code = beg?.errorCode === 'KV_LOCK_QUARANTINED_PUT_UNKNOWN' ? 'KV_LOCK_QUARANTINED_PUT_UNKNOWN' : 'KV_LOCK_FAILED';
      throw new PluginError(
        code,
        beg?.message ||
          t(
            '写入前预记 pendingPut 未确认有效 (dev, ino)，已拒绝执行 PUT /kv。',
            'Write-ahead begin_kv_put did not confirm updated (dev, ino); aborting with 0 PUTs.',
          ),
        { lockId: lockHandle.lockId, writeId },
      );
    }
    // Synchronously refresh lockHandle's (dev, ino) after atomic rename!
    lockHandle.dev = beg.result.dev;
    lockHandle.ino = beg.result.ino;
    lockHandle.pendingWriteId = writeId;
  }

  const commitPendingPutOnLock = async () => {
    if (!lockHandle || !hasNodeRequest || !lockHandle.pendingWriteId) return;
    let cmt;
    try {
      cmt = await cindy.node.request({
        method: 'vault/commit_kv_put',
        params: {
          lockId: lockHandle.lockId,
          writeId,
          expectedRev: nextRev,
          dev: lockHandle.dev,
          ino: lockHandle.ino,
        },
        timeoutMs: 5000,
      });
    } catch (err) {
      throw new PluginError(
        'KV_LOCK_FAILED',
        t(
          `提交清除 pendingPut 失败（${err instanceof Error ? err.message : String(err)}）。`,
          `Failed to commit/clear pendingPut (${err instanceof Error ? err.message : String(err)}).`,
        ),
        { lockId: lockHandle.lockId, writeId },
      );
    }
    if (
      !cmt ||
      cmt.ok !== true ||
      !cmt.result ||
      cmt.result.ok !== true ||
      cmt.result.committed !== true ||
      typeof cmt.result.dev !== 'number' ||
      typeof cmt.result.ino !== 'number'
    ) {
      throw new PluginError(
        'KV_LOCK_FAILED',
        cmt?.message || 'commit_kv_put did not return verified committed: true and refreshed (dev, ino).',
        { lockId: lockHandle.lockId, writeId },
      );
    }
    lockHandle.dev = cmt.result.dev;
    lockHandle.ino = cmt.result.ino;
    lockHandle.pendingWriteId = '';
  };

  const quarantineUnknownPutOutcome = async (reasonMsg) => {
    if (lockHandle) {
      lockHandle.quarantined = true;
      if (hasNodeRequest) {
        try {
          const qRes = await cindy.node.request({
            method: 'vault/quarantine_kv_put',
            params: {
              lockId: lockHandle.lockId,
              writeId,
              expectedRev: nextRev,
              previousRev: prevRev,
              dev: lockHandle.dev,
              ino: lockHandle.ino,
              reason: String(reasonMsg || 'put-outcome-unknown').slice(0, 160),
            },
            timeoutMs: 5000,
          });
          if (qRes?.ok === true && qRes.result?.ok === true && typeof qRes.result.dev === 'number' && typeof qRes.result.ino === 'number') {
            lockHandle.dev = qRes.result.dev;
            lockHandle.ino = qRes.result.ino;
          }
        } catch {
          // Even if quarantine RPC fails or VM crashes, pendingPut is ALREADY persisted on disk from begin_kv_put!
        }
      }
    }
    throw new PluginError(
      'KV_WRITE_OUTCOME_UNKNOWN',
      t(
        `保存配置 PUT /kv 结果未知（${reasonMsg}），且只读重查未观察到已提交版本（_kvRev=${nextRev}, _kvWriteId=${writeId}）；已持久隔离 KV 锁禁止后续盲覆盖。`,
        `PUT /kv outcome is unknown (${reasonMsg}) and read-only GET /kv did not observe committed (_kvRev=${nextRev}, _kvWriteId=${writeId}); KV lock quarantined.`,
      ),
      {
        lockId: lockHandle?.lockId || '',
        writeId,
        expectedRev: nextRev,
        previousRev: prevRev,
      },
    );
  };

  const putHeaders = {};
  if (typeof expectedRev === 'number' && Number.isSafeInteger(expectedRev) && expectedRev >= 0) {
    putHeaders['X-CloudDive-Expected-Rev'] = String(expectedRev);
  }

  let resp = null;
  let putUnknownError = null;
  try {
    resp = await fetch('/kv', {
      method: 'PUT',
      ...(Object.keys(putHeaders).length > 0 ? { headers: putHeaders } : {}),
      body: JSON.stringify(safeCfg),
    });
  } catch (err) {
    putUnknownError = err instanceof Error ? err.message : String(err);
  }

  const syncProfilesBestEffort = () => {
    try {
      if (hasNodeRequest) {
        void cindy.node
          .request({
            method: 'plugin/sync_profiles',
            params: {
              profiles: Array.isArray(safeCfg?.profiles) ? safeCfg.profiles : [],
              defaultProfileId: safeCfg?.defaultProfileId || '',
              pluginVersion: PLUGIN_VERSION,
            },
            timeoutMs: 8000,
          })
          .catch(() => {});
      }
    } catch {}
  };

  // Definite terminal states (P0-3):
  //   1. Explicit committed success: ONLY HTTP 200 / 201 / 204 (strictly EXCLUDING 202 Accepted!)
  //   2. Explicit rejected CAS conflict: ONLY HTTP 409 / 412
  //   3. EVERY OTHER status (202, 400/401/403/404/405/413/422, 408/429/500/502/503/504, thrown error, empty response)
  //      is treated as UNKNOWN outcome -> read-only GET /kv reconciliation inside the lock!
  const status = putUnknownError === null && resp && typeof resp.status === 'number' ? resp.status : 0;

  if (putUnknownError === null && (status === 200 || status === 201 || status === 204)) {
    await commitPendingPutOnLock();
    syncProfilesBestEffort();
    return safeCfg;
  }

  if (putUnknownError === null && (status === 409 || status === 412)) {
    await commitPendingPutOnLock();
    throw new PluginError(
      'KV_WRITE_CONFLICT',
      t(
        `本地配置并发写入冲突（HTTP ${status}，期望版本 _kvRev=${prevRev}），已拒绝覆盖以防旧操作重绑。`,
        `Concurrent /kv write conflict (HTTP ${status}, expected _kvRev=${prevRev}); write rejected without auto-rebind.`,
      ),
      { status, expectedRev: prevRev },
    );
  }

  // Unknown PUT outcome -> read-only GET /kv inside the lock:
  // ONLY if observed _kvRev === nextRev && _kvWriteId === writeId may we commit_kv_put & unlock;
  // observing old r, (nextRev, different writeId), 404, or read failure ALWAYS quarantines and throws KV_WRITE_OUTCOME_UNKNOWN!
  const unknownReason = putUnknownError || (!resp ? 'empty-response' : `HTTP ${status}`);
  let observedCommitted = false;
  try {
    const checkResp = await fetch('/kv');
    if (checkResp && checkResp.ok && checkResp.status !== 404) {
      const checkObj = await checkResp.json();
      if (
        checkObj &&
        typeof checkObj === 'object' &&
        !Array.isArray(checkObj) &&
        checkObj._kvRev === nextRev &&
        checkObj._kvWriteId === writeId
      ) {
        observedCommitted = true;
      }
    }
  } catch {}
  if (observedCommitted) {
    await commitPendingPutOnLock();
    syncProfilesBestEffort();
    return safeCfg;
  }
  await quarantineUnknownPutOutcome(unknownReason);
}

async function withCrossVmKvLock(fn) {
  const { hasNodeRequest } = assertCrossVmKvWriteAvailable();
  let lockHandle = null;
  if (hasNodeRequest) {
    const reqLockId = generateKvLockId();
    const notAfter = Date.now() + KV_LOCK_ACQUIRE_TIMEOUT_MS;
    const cancelUncertainAcquire = async (knownDev = undefined, knownIno = undefined) => {
      try {
        const rel = await cindy.node.request({
          method: 'vault/release_kv_lock',
          params: {
            lockId: reqLockId,
            cancelPending: true,
            notAfter,
            ...(knownDev !== undefined && knownIno !== undefined ? { dev: knownDev, ino: knownIno } : {}),
          },
          timeoutMs: 5000,
        });
        const effective = Boolean(
          rel &&
            rel.ok === true &&
            rel.result &&
            rel.result.ok === true &&
            rel.result.cancelled === true &&
            rel.result.cancelFileWritten === true &&
            rel.result.lockHeldBySelfAfterCheck === false,
        );
        if (!effective) {
          return {
            ok: false,
            lockReleaseError:
              rel?.message ||
              `Cancel release verification failed (ok=${rel?.ok}, cancelled=${rel?.result?.cancelled}, cancelFileWritten=${rel?.result?.cancelFileWritten}, lockHeldBySelfAfterCheck=${rel?.result?.lockHeldBySelfAfterCheck})`,
          };
        }
        return { ok: true, lockReleaseError: '' };
      } catch (relErr) {
        return { ok: false, lockReleaseError: relErr instanceof Error ? relErr.message : String(relErr) };
      }
    };

    let lk = null;
    try {
      lk = await cindy.node.request({
        method: 'vault/acquire_kv_lock',
        params: { waitMs: KV_LOCK_ACQUIRE_TIMEOUT_MS, lockId: reqLockId, clientId: KV_LOCK_CLIENT_ID, notAfter },
        timeoutMs: 8000,
      });
    } catch (err) {
      const cancelOut = await cancelUncertainAcquire();
      const causeCode = String(err?.code || 'RPC_ERROR');
      const extraDetails = {
        cause: causeCode,
        lockId: reqLockId,
        notAfter,
        ...(cancelOut.lockReleaseError ? { lockReleaseError: cancelOut.lockReleaseError } : {}),
      };
      if (
        causeCode === 'KV_LOCK_QUARANTINED_PUT_UNKNOWN' ||
        causeCode === 'KV_LOCK_ORPHANED_REQUIRES_RECOVERY' ||
        causeCode === 'KV_LOCK_REQUEST_EXPIRED' ||
        causeCode === 'KV_LOCK_CANCELLED'
      ) {
        throw new PluginError(causeCode, err instanceof Error ? err.message : String(err), extraDetails);
      }
      throw new PluginError(
        'KV_LOCK_FAILED',
        t(
          `获取跨 VM KV 互斥锁失败（${err instanceof Error ? err.message : String(err)}），按 Fail-Closed 策略中止写入。`,
          `Failed to acquire cross-VM KV mutex lock (${err instanceof Error ? err.message : String(err)}); refusing write fail-closed.`,
        ),
        extraDetails,
      );
    }

    const definiteNotAcquired = Boolean(
      lk &&
        lk.ok === true &&
        lk.result &&
        typeof lk.result === 'object' &&
        lk.result.ok === false &&
        lk.result.lockNotAcquired === true,
    );
    if (definiteNotAcquired) {
      // Structured definite refusal from worker.cjs before lock acquisition -> ZERO cancel tombstones!
      const errCode = String(lk.result.errorCode || lk?.errorCode || '');
      const errMsg = lk.result.message || lk?.message || errCode || 'KV lock was not acquired.';
      const extraDetails = {
        cause: errCode || 'LOCK_NOT_ACQUIRED',
        lockId: reqLockId,
        notAfter,
        lockNotAcquired: true,
        ...(lk.result.details && typeof lk.result.details === 'object' ? lk.result.details : {}),
      };
      if (
        errCode === 'KV_LOCK_QUARANTINED_PUT_UNKNOWN' ||
        errCode === 'KV_LOCK_ORPHANED_REQUIRES_RECOVERY' ||
        errCode === 'KV_LOCK_REQUEST_EXPIRED' ||
        errCode === 'KV_LOCK_CANCELLED'
      ) {
        throw new PluginError(errCode, errMsg, extraDetails);
      }
      throw new PluginError('KV_LOCK_FAILED', errMsg, extraDetails);
    }

    const strictAcquireOk = Boolean(
      lk &&
        lk.ok === true &&
        lk.result &&
        lk.result.ok === true &&
        lk.result.lockId === reqLockId &&
        typeof lk.result.dev === 'number' &&
        typeof lk.result.ino === 'number',
    );
    if (!strictAcquireOk) {
      const cancelOut = await cancelUncertainAcquire(lk?.result?.dev, lk?.result?.ino);
      const errCode = String(lk?.errorCode || '');
      const extraDetails = {
        cause: errCode || 'LOCK_ID_MISMATCH',
        lockId: reqLockId,
        notAfter,
        ...(cancelOut.lockReleaseError ? { lockReleaseError: cancelOut.lockReleaseError } : {}),
      };
      if (
        errCode === 'KV_LOCK_QUARANTINED_PUT_UNKNOWN' ||
        errCode === 'KV_LOCK_ORPHANED_REQUIRES_RECOVERY' ||
        errCode === 'KV_LOCK_REQUEST_EXPIRED' ||
        errCode === 'KV_LOCK_CANCELLED'
      ) {
        throw new PluginError(errCode, lk?.message || errCode, extraDetails);
      }
      throw new PluginError(
        'KV_LOCK_FAILED',
        lk?.message ||
          t(
            '获取跨 VM KV 互斥锁失败或返回 lockId/(dev,ino) 不匹配，按 Fail-Closed 策略中止写入。',
            'Cross-VM KV mutex lock acquisition failed or returned mismatched/missing lockId or (dev, ino); refusing write fail-closed.',
          ),
        extraDetails,
      );
    }
    lockHandle = {
      lockId: lk.result.lockId,
      clientId: lk.result.clientId || KV_LOCK_CLIENT_ID,
      dev: lk.result.dev,
      ino: lk.result.ino,
      notAfter,
      pendingWriteId: '',
      quarantined: false,
    };
  }

  let fnResult;
  let fnErr = null;
  try {
    fnResult = await fn(lockHandle);
  } catch (err) {
    fnErr = err;
  }

  // Normal release: ONLY when lock is NOT quarantined and has NO uncleared pendingWriteId!
  // Passes cancelPending: false (ZERO tombstones on normal release) and strictly verifies double-layer released === true!
  if (lockHandle && hasNodeRequest && !lockHandle.quarantined && !lockHandle.pendingWriteId) {
    let relErr = null;
    try {
      const rel = await cindy.node.request({
        method: 'vault/release_kv_lock',
        params: {
          lockId: lockHandle.lockId,
          dev: lockHandle.dev,
          ino: lockHandle.ino,
          cancelPending: false,
        },
        timeoutMs: 5000,
      });
      const releaseEffective = Boolean(rel && rel.ok === true && rel.result && rel.result.ok === true && rel.result.released === true);
      if (!releaseEffective) {
        relErr = new PluginError(
          'KV_LOCK_RELEASE_NOT_EFFECTIVE',
          t(
            `释放跨 VM KV 锁未生效（lockId=${lockHandle.lockId}，released=${String(rel?.result?.released)}）。`,
            `Normal release of cross-VM KV lock was not effective (lockId=${lockHandle.lockId}, released=${String(rel?.result?.released)}).`,
          ),
          { lockId: lockHandle.lockId, releaseResult: rel?.result || null },
        );
      }
    } catch (err) {
      relErr = new PluginError(
        'KV_LOCK_RELEASE_NOT_EFFECTIVE',
        t(
          `释放跨 VM KV 锁异常（${err instanceof Error ? err.message : String(err)}）。`,
          `Normal release of cross-VM KV lock failed (${err instanceof Error ? err.message : String(err)}).`,
        ),
        { lockId: lockHandle.lockId },
      );
    }
    if (relErr) {
      if (fnErr) {
        if (fnErr instanceof PluginError) {
          fnErr.details = { ...(fnErr.details || {}), lockReleaseError: relErr.message, lockReleaseErrorCode: relErr.code };
        }
        throw fnErr;
      }
      throw relErr;
    }
  }

  if (fnErr) throw fnErr;
  return fnResult;
}

async function writeKvConfig(nextCfg) {
  return runKvSerialized(() =>
    withCrossVmKvLock((lockHandle) => {
      const prevRev = normalizeNonNegInt(nextCfg?._kvRev, 0);
      const nextRev = safeIncrementCounter(prevRev, '_kvRev');
      return writeKvConfigUnlocked({ ...nextCfg, _kvRev: nextRev }, { expectedRev: prevRev, lockHandle });
    }),
  );
}

async function mutateKvConfig(mutatorFn) {
  return runKvSerialized(() =>
    withCrossVmKvLock(async (lockHandle) => {
      const latest = await readKvConfig();
      const readRev = normalizeNonNegInt(latest._kvRev, 0);
      const next = await mutatorFn(latest);
      if (next === null || next === undefined) return latest;
      const baseRev = Math.max(readRev, normalizeNonNegInt(next._kvRev, 0));
      const nextRev = safeIncrementCounter(baseRev, '_kvRev');
      return writeKvConfigUnlocked({ ...next, _kvRev: nextRev }, { expectedRev: readRev, lockHandle });
    }),
  );
}

// ---------------------------------------------------------------------------
// Redacted Readiness Diagnostics (Secrets, Backends, Independent Plugin Home & Vault)
// ---------------------------------------------------------------------------

const REQUIRED_SECRETS_ENDPOINT_KEYS = Object.freeze([
  'cnb_token',
  'github_token',
  'clouddive_api_token',
  'archive_key',
  'cnb_git_token',
  'gateway_sync_token',
  'github_sync_pat',
]);

async function readSecretsReadiness() {
  const empty = {
    available: false,
    ghCliAvailable: false,
    secrets: {
      cnb_token: false,
      github_token: false,
      clouddive_api_token: false,
      archive_key: false,
      cnb_git_token: false,
      gateway_sync_token: false,
      github_sync_pat: false,
    },
  };
  try {
    const resp = await fetch('/secrets');
    if (!resp || !resp.ok) return empty;
    const list = await resp.json();
    if (!Array.isArray(list) || list.length === 0) return empty;
    const byKey = {};
    for (const item of list) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return empty;
      if (typeof item.key !== 'string' || !item.key.trim()) return empty;
      const k = item.key.trim();
      // Reject duplicate keys and non-boolean saved / hostAvailable fields (fail closed as unknown!)
      if (Object.prototype.hasOwnProperty.call(byKey, k)) return empty;
      if (typeof item.saved !== 'boolean') return empty;
      if (item.hostAvailable !== undefined && typeof item.hostAvailable !== 'boolean') return empty;
      byKey[k] = item;
    }
    for (const reqKey of REQUIRED_SECRETS_ENDPOINT_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(byKey, reqKey)) return empty;
    }
    // Strictly pure booleans only — NEVER read or emit secret values or tail fingerprints.
    return {
      available: true,
      ghCliAvailable: byKey.github_token.hostAvailable === true,
      secrets: {
        cnb_token: byKey.cnb_token.saved === true,
        github_token: byKey.github_token.saved === true,
        clouddive_api_token: byKey.clouddive_api_token.saved === true,
        archive_key: byKey.archive_key.saved === true,
        cnb_git_token: byKey.cnb_git_token.saved === true,
        gateway_sync_token: byKey.gateway_sync_token.saved === true,
        github_sync_pat: byKey.github_sync_pat.saved === true,
      },
    };
  } catch {
    return empty;
  }
}

// Internal-only snapshot of /secrets metadata (saved + optional host-provided tail/version/updatedAt/etag)
// used strictly by pendingTokenSave / opCompleteUserTokenAttach to prove a new global token save took effect.
// NEVER emitted to doctor, status, logs, or UI cards.
async function readGatewaySecretsSnapshotMeta() {
  const fallback = {
    available: false,
    primary: { saved: false, tail: '', version: '', versionField: '' },
    mirror: { saved: false, tail: '', version: '', versionField: '' },
  };
  try {
    const resp = await fetch('/secrets');
    if (!resp || !resp.ok) return fallback;
    const list = await resp.json();
    if (!Array.isArray(list) || list.length === 0) return fallback;
    const byKey = Object.create(null);
    for (const item of list) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return fallback;
      if (typeof item.key !== 'string' || !item.key.trim()) return fallback;
      const k = item.key.trim();
      // P0-1: Reject ANY duplicate key or non-boolean saved/hostAvailable across the ENTIRE /secrets list!
      if (Object.prototype.hasOwnProperty.call(byKey, k)) return fallback;
      if (typeof item.saved !== 'boolean') return fallback;
      if (item.hostAvailable !== undefined && typeof item.hostAvailable !== 'boolean') return fallback;
      byKey[k] = item;
    }
    const extract = (keyName) => {
      const item = byKey[keyName];
      if (!item) return null;
      // P1-3 & Round 7 P1-2: Strictly validate tail/last4 and version/updatedAt/etag as non-blank scalars;
      // reject {}, [], boolean, NaN, OR explicit blank/whitespace strings (NEVER slide to the next field!).
      let chosenTail = '';
      for (const tf of ['tail', 'last4']) {
        if (!Object.prototype.hasOwnProperty.call(item, tf) || item[tf] === undefined || item[tf] === null) continue;
        if (typeof item[tf] !== 'string') return null;
        const trimmed = item[tf].trim();
        if (!trimmed || trimmed.length < 4) return null;
        if (!chosenTail) chosenTail = trimmed.slice(-4);
      }
      let chosenVer = '';
      let chosenVerField = '';
      for (const vf of ['version', 'updatedAt', 'etag']) {
        if (!Object.prototype.hasOwnProperty.call(item, vf) || item[vf] === undefined || item[vf] === null) continue;
        const v = item[vf];
        if (typeof v === 'string') {
          const trimmed = v.trim();
          if (!trimmed) return null;
          if (!chosenVer) {
            chosenVer = trimmed.slice(0, 128);
            chosenVerField = vf;
          }
        } else if (typeof v === 'number' && Number.isFinite(v)) {
          if (!chosenVer) {
            chosenVer = String(v);
            chosenVerField = vf;
          }
        } else {
          return null;
        }
      }
      return {
        saved: item.saved === true,
        tail: chosenTail,
        version: chosenVer,
        versionField: chosenVerField,
      };
    };
    const primary = extract('clouddive_api_token');
    const mirror = extract('gateway_sync_token');
    if (!primary || !mirror) return fallback;
    return { available: true, primary, mirror };
  } catch {
    return fallback;
  }
}

async function readPluginHomeSummary({ ensureInit = false } = {}) {
  const fallback = {
    path: '~/.clouddive-plugin',
    initialized: false,
    permissionsOk: false,
    schemaVersion: 2,
    defaultVaultScope: DEFAULT_VAULT_SCOPE,
    activeVaultProvider: 'cindy-vault',
    vaultMode: 'host-safe-storage',
    vaultHealthy: false,
    probeOk: false,
    vaultKeys: null,
    scopes: [],
    isolatedScopeCount: 0,
  };
  try {
    if (!cindy.node || typeof cindy.node.request !== 'function') return fallback;
    const res = await cindy.node.request({
      method: 'plugin/home_status',
      params: { ensureInit: Boolean(ensureInit), pluginVersion: PLUGIN_VERSION },
      timeoutMs: 10000,
    });
    if (!res?.ok || !res.result || typeof res.result !== 'object') return fallback;
    const r = res.result;
    return {
      path: typeof r.path === 'string' && r.path ? r.path : fallback.path,
      initialized: Boolean(r.initialized),
      permissionsOk: Boolean(r.permissionsOk),
      schemaVersion: Number(r.schemaVersion) || 2,
      defaultVaultScope: String(r.defaultVaultScope || DEFAULT_VAULT_SCOPE),
      activeVaultProvider: String(r.activeVaultProvider || 'cindy-vault'),
      vaultMode: String(r.vaultMode || 'host-safe-storage'),
      vaultHealthy: Boolean(r.vaultHealthy),
      probeOk: true,
      vaultKeys: r.vault && typeof r.vault.keys === 'object' ? r.vault.keys : null,
      scopes: Array.isArray(r.scopes) ? r.scopes : [],
      isolatedScopeCount: Number(r.isolatedScopeCount) || 0,
      ...(typeof r.vault?.detail === 'string' && r.vault.detail ? { vaultDetail: r.vault.detail } : {}),
    };
  } catch {
    return fallback;
  }
}

function buildZeroCliNextStep({ preferredBackend, backends, secrets, hasAnyProfile }) {
  const settingsLink = { page: 'ghosts', query: 'CloudDive' };
  const base = {
    recommendedBackend: preferredBackend,
    settingsLink,
    forbidConnectAccountForCnb: true,
    zeroCliRequired: true,
  };

  if (!hasAnyProfile) {
    if (preferredBackend === 'github') {
      if (!backends.github.ghCliAvailable && !backends.github.patReady) {
        return {
          ...base,
          code: 'SETUP_GITHUB_CREDENTIALS',
          summary: t(
            '尚未配置 GitHub 凭证与私有运行仓（无需安装 CLI）。如明确使用 GitHub Codespaces，可调用 connect_account 授权本机 gh，或通过 get_settings_link(page="ghosts", query="CloudDive") 打开插件设置页填写备用 PAT 后点击「一键创建并初始化私有仓」。若改用国内直连 CNB 后端，严禁调用 connect_account。',
            'GitHub credentials and private runner repo are not configured yet (no CLI needed). For GitHub Codespaces, either authorize gh via connect_account or open CloudDive Settings via get_settings_link(page="ghosts", query="CloudDive") to save a fallback PAT, then click One-Click Create & Initialize. NEVER call connect_account for CNB.',
          ),
          steps: [
            t('调用 get_settings_link(page="ghosts", query="CloudDive") 打开插件设置页（或仅在确认选用 GitHub 时授权 gh）', 'Open CloudDive Settings via get_settings_link(page="ghosts", query="CloudDive") (or authorize gh only when GitHub is chosen)'),
            t('在「零 CLI 一键初始化私有运行仓」中选择 GitHub，点「自动识别」→「一键创建并初始化私有仓」', 'Choose GitHub in One-Click Private Runner Setup, click Auto-Detect → Create & Initialize'),
          ],
        };
      }
      return {
        ...base,
        code: 'INIT_PRIVATE_REPO',
        summary: t(
          'GitHub 凭证已就绪，但尚未创建私有运行仓档案。请打开插件设置页（get_settings_link(page="ghosts", query="CloudDive")）或左侧 CloudDive 工作台，点击「一键创建并初始化私有仓」即可零 CLI 开机。',
          'GitHub credentials are ready, but no private runner profile exists yet. Open CloudDive Settings (get_settings_link(page="ghosts", query="CloudDive")) or the CloudDive Workspace and click One-Click Create & Initialize.',
        ),
        steps: [
          t('打开插件设置页或左侧「CloudDive」工作台', 'Open CloudDive Settings or the CloudDive Workspace'),
          t('选择 GitHub 后端并点击「一键创建并初始化私有仓」（网关口令与存档密钥将自动生成并同步）', 'Select GitHub and click One-Click Create & Initialize (gateway token and archive key auto-generate)'),
        ],
      };
    }

    // Default / CNB onboarding path (pure new user, zero CLI, NEVER connect_account)
    if (!backends.cnb.tokenReady) {
      return {
        ...base,
        code: 'SETUP_CNB_TOKEN',
        summary: t(
          '尚未配置 CNB 访问令牌与私有运行仓（无需安装 CloudDive CLI）。严禁对 CNB 配置调用 connect_account（否则会误弹 GitHub 登录窗）！请调用 get_settings_link(page="ghosts", query="CloudDive") 引导用户打开插件设置页：第 1 步保存 CNB Token（cnb_token），第 2 步点击「一键创建并初始化私有仓」即可直接开机。',
          'CNB token and private runner repo are not configured yet (no CloudDive CLI required). NEVER call connect_account for CNB (it pops up a GitHub login dialog)! Call get_settings_link(page="ghosts", query="CloudDive") to open CloudDive Settings: Step 1 save cnb_token; Step 2 click One-Click Create & Initialize Private Repo.',
        ),
        steps: [
          t('调用 get_settings_link(page="ghosts", query="CloudDive") 打开「插件 → CloudDive 云桌面」设置页（严禁调用 connect_account）', 'Call get_settings_link(page="ghosts", query="CloudDive") to open CloudDive Settings (NEVER call connect_account)'),
          t('在凭证区粘贴并保存 CNB 访问令牌（cnb_token）', 'Paste and save your CNB Access Token (cnb_token) in Credentials Vault'),
          t('在「零 CLI 一键初始化私有运行仓」点「自动识别」→「一键创建并初始化私有仓」（自动生成并同步网关口令与存档密钥）', 'Click Auto-Detect → One-Click Create & Initialize Private Repo (auto-generates & syncs gateway token and archive key)'),
        ],
      };
    }
    if (!backends.cnb.gitSyncReady) {
      return {
        ...base,
        code: 'ENABLE_CNB_GIT_SYNC',
        summary: t(
          '已检测到 cnb_token，但尚未启用 CNB Git 同步绑定（cnb_git_token）。请通过 get_settings_link(page="ghosts", query="CloudDive") 打开插件设置页重新保存一次 CNB 令牌，随后点击「一键创建并初始化私有仓」。严禁对 CNB 调用 connect_account。',
          'cnb_token is saved, but CNB Git sync binding (cnb_git_token) is missing. Open CloudDive Settings via get_settings_link(page="ghosts", query="CloudDive"), re-save your CNB Token once, then click One-Click Create & Initialize. NEVER call connect_account for CNB.',
        ),
        steps: [
          t('通过 get_settings_link(page="ghosts", query="CloudDive") 打开插件设置页（严禁调用 connect_account）', 'Open CloudDive Settings via get_settings_link(page="ghosts", query="CloudDive") (NEVER call connect_account)'),
          t('重新保存一次 CNB Token，然后点击「一键创建并初始化私有仓」', 'Re-save your CNB Token once, then click One-Click Create & Initialize'),
        ],
      };
    }
    return {
      ...base,
      code: 'INIT_PRIVATE_REPO',
      summary: t(
        'CNB 访问令牌已就绪！请通过 get_settings_link(page="ghosts", query="CloudDive") 打开插件设置页（或左侧「CloudDive」工作台），点击「一键创建并初始化私有仓」即可完成配置并开机。严禁对 CNB 调用 connect_account。',
        'CNB token is ready! Open CloudDive Settings via get_settings_link(page="ghosts", query="CloudDive") (or the CloudDive Workspace) and click One-Click Create & Initialize Private Repo. NEVER call connect_account for CNB.',
      ),
      steps: [
        t('打开插件设置页或左侧「CloudDive」工作台（严禁调用 connect_account）', 'Open CloudDive Settings or the CloudDive Workspace (NEVER call connect_account)'),
        t('点「自动识别」并点击「一键创建并初始化私有仓」', 'Click Auto-Detect and then One-Click Create & Initialize Private Repo'),
      ],
    };
  }

  // Profiles exist — check whether active backend secrets are complete
  if (preferredBackend === 'cnb' && (!backends.cnb.tokenReady || !secrets.clouddive_api_token)) {
    const missing = [];
    if (!backends.cnb.tokenReady) missing.push('cnb_token');
    if (!secrets.clouddive_api_token) missing.push('clouddive_api_token');
    return {
      ...base,
      code: 'SETUP_MISSING_SECRETS',
      summary: t(
        `已有 CNB 档案，但缺少必需凭证：${missing.join('、')}。严禁对 CNB 调用 connect_account！请通过 get_settings_link(page="ghosts", query="CloudDive") 打开插件设置页补齐凭证。`,
        `CNB profile exists, but required secret(s) are missing: ${missing.join(', ')}. NEVER call connect_account for CNB! Open CloudDive Settings via get_settings_link(page="ghosts", query="CloudDive") to save them.`,
      ),
      steps: [
        t(`通过 get_settings_link(page="ghosts", query="CloudDive") 打开插件设置页保存 ${missing.join(' 与 ')}`, `Open CloudDive Settings via get_settings_link(page="ghosts", query="CloudDive") and save ${missing.join(' & ')}`),
      ],
    };
  }

  if (preferredBackend === 'github' && ((!backends.github.ghCliAvailable && !backends.github.patReady) || !secrets.clouddive_api_token)) {
    return {
      ...base,
      code: 'SETUP_MISSING_SECRETS',
      summary: t(
        '已有 GitHub 档案，但缺少 GitHub 凭证或网关口令（clouddive_api_token）。请通过 get_settings_link(page="ghosts", query="CloudDive") 打开插件设置页补齐凭证（仅在需授权 gh 时使用 connect_account）。',
        'GitHub profile exists, but GitHub auth or clouddive_api_token is missing. Open CloudDive Settings via get_settings_link(page="ghosts", query="CloudDive") to complete setup (use connect_account only for gh auth).',
      ),
      steps: [
        t('打开插件设置页确认 GitHub 凭证与 clouddive_api_token 已就绪', 'Open CloudDive Settings and confirm GitHub credentials and clouddive_api_token are ready'),
      ],
    };
  }

  return {
    ...base,
    code: 'READY',
    summary: t(
      'CloudDive 凭证与私有运行仓已就绪，可直接调用 clouddive_up 唤醒云桌面，或点击任务底栏右侧「CloudDive」入口直达远程浏览器。',
      'CloudDive credentials and private runner profile are ready. Call clouddive_up to wake your desktop or click the statusbar CloudDive button to open any URL.',
    ),
    steps: [
      t('调用 clouddive_up 唤醒并展开右侧栏云桌面', 'Call clouddive_up to wake and open the sidebar desktop'),
    ],
  };
}

async function buildReadinessDiagnostics(cfg, args = {}) {
  const [cindySec, homeRaw] = await Promise.all([
    readSecretsReadiness(),
    readPluginHomeSummary({ ensureInit: false }),
  ]);

  const useLocalVault = homeRaw.activeVaultProvider === 'local-vault' && Boolean(homeRaw.vaultHealthy) && homeRaw.vaultKeys;
  const lk = useLocalVault ? homeRaw.vaultKeys : {};

  // Strictly pure booleans — zero plaintext, zero tail fingerprints
  const secrets = {
    cnb_token: Boolean(cindySec.secrets.cnb_token || lk.cnb_token),
    github_token: Boolean(cindySec.secrets.github_token || lk.github_token),
    clouddive_api_token: Boolean(cindySec.secrets.clouddive_api_token || lk.clouddive_api_token),
    archive_key: Boolean(cindySec.secrets.archive_key || lk.archive_key),
    cnb_git_token: Boolean(cindySec.secrets.cnb_git_token || lk.cnb_git_token),
    gateway_sync_token: Boolean(cindySec.secrets.gateway_sync_token || lk.gateway_sync_token),
  };

  const profiles = Array.isArray(cfg.profiles) ? cfg.profiles : [];
  const cnbHasProfile = profiles.some((p) => (p.backend || 'cnb') === 'cnb');
  const ghHasProfile = profiles.some((p) => p.backend === 'github');
  const ghCliAvailable = Boolean(cindySec.ghCliAvailable);

  const backends = {
    cnb: {
      tokenReady: secrets.cnb_token,
      gitSyncReady: secrets.cnb_git_token,
      hasProfile: cnbHasProfile,
      ready: Boolean(secrets.cnb_token && secrets.clouddive_api_token && cnbHasProfile),
    },
    github: {
      ghCliAvailable,
      patReady: secrets.github_token,
      hasProfile: ghHasProfile,
      ready: Boolean((ghCliAvailable || secrets.github_token) && secrets.clouddive_api_token && ghHasProfile),
    },
  };

  const pluginHome = {
    path: homeRaw.path,
    initialized: Boolean(homeRaw.initialized),
    permissionsOk: Boolean(homeRaw.permissionsOk),
    schemaVersion: homeRaw.schemaVersion,
    defaultVaultScope: homeRaw.defaultVaultScope || DEFAULT_VAULT_SCOPE,
    activeVaultProvider: homeRaw.activeVaultProvider,
    vaultMode: homeRaw.vaultMode,
    vaultHealthy: Boolean(homeRaw.vaultHealthy),
    probeOk: Boolean(homeRaw.probeOk),
    scopes: Array.isArray(homeRaw.scopes) ? homeRaw.scopes : [],
    isolatedScopeCount: Number(homeRaw.isolatedScopeCount) || 0,
    ...(homeRaw.vaultDetail ? { vaultDetail: homeRaw.vaultDetail } : {}),
  };

  const preferredBackend =
    args.backend === 'github'
      ? 'github'
      : args.backend === 'cnb'
        ? 'cnb'
        : cfg.default_backend === 'github'
          ? 'github'
          : 'cnb';

  const nextStep = buildZeroCliNextStep({
    preferredBackend,
    backends,
    secrets,
    hasAnyProfile: profiles.length > 0,
  });

  return {
    backends,
    secrets,
    pluginHome,
    nextStep,
    preferredBackend,
    secretsEndpointAvailable: cindySec.available,
  };
}

function matchProfileByWorkdir(profiles, workdir) {
  const wd = String(workdir || '').trim().replace(/\/+$/, '');
  if (!wd) return null;
  // Prefer longest matching workdir prefix
  let best = null;
  let bestLen = -1;
  for (const p of profiles) {
    const b = String(p.workdirBinding || '').trim().replace(/\/+$/, '');
    if (b && (wd === b || wd.startsWith(`${b}/`)) && b.length > bestLen) {
      best = p;
      bestLen = b.length;
    }
  }
  return best;
}

function resolveTargetProfile(cfg, args = {}, sessionCtx = null) {
  const profiles = Array.isArray(cfg.profiles) ? cfg.profiles : [];
  const reqProfile = String(args.profile || '').trim();
  const reqRepoRaw = String(args.repo || '').trim();
  const reqRepoNorm = reqRepoRaw ? normalizeRepoSlug(reqRepoRaw) : '';
  const reqBackend = args.backend === 'cnb' || args.backend === 'github' ? args.backend : '';
  const strategy = String(cfg.profile_strategy || 'default').trim();

  let chosen = null;
  let matchedBy = 'default';

  if (reqProfile) {
    // 1. Exact profile ID match first
    chosen = profiles.find((p) => p.id === reqProfile) || null;
    if (chosen) {
      matchedBy = 'explicit-id';
    } else {
      // 2. Unique alias (label) or repo slug match
      const aliasMatches = profiles.filter((p) => {
        const lblMatch = Boolean(p.label && p.label === reqProfile);
        const repoMatch = Boolean(p.repo && p.repo.toLowerCase() === reqProfile.toLowerCase());
        if (!lblMatch && !repoMatch) return false;
        return !reqBackend || p.backend === reqBackend;
      });
      if (aliasMatches.length === 1) {
        chosen = aliasMatches[0];
        matchedBy = 'explicit-alias';
      } else if (aliasMatches.length > 1) {
        throw new PluginError(
          'PROFILE_AMBIGUOUS',
          t(
            `档案标识「${reqProfile}」同时匹配多个档案（${aliasMatches.map((p) => p.id).join(', ')}），请使用精确档案 ID。`,
            `Profile '${reqProfile}' matches multiple profiles (${aliasMatches.map((p) => p.id).join(', ')}); specify exact profile ID.`,
          ),
          { profile: reqProfile, candidates: aliasMatches.map((p) => p.id) },
        );
      } else {
        // Explicit profile NOT found -> NEVER silently fall back to default profile!
        throw new PluginError(
          'PROFILE_NOT_FOUND',
          t(
            `未找到档案「${reqProfile}」，已拒绝静默回退到默认档案以防跨隔离域误操作。`,
            `Profile '${reqProfile}' not found; refusing silent fallback to default profile.`,
          ),
          { profile: reqProfile },
        );
      }
    }

    // Conflict check when explicit profile is combined with repo or backend
    if (reqRepoNorm && chosen.repo && normalizeRepoSlug(chosen.repo).toLowerCase() !== reqRepoNorm.toLowerCase()) {
      throw new PluginError(
        'TARGET_CONFLICT',
        t(
          `参数冲突：档案「${chosen.id}」绑定仓库为 ${chosen.repo}，与传入 repo=${reqRepoNorm} 不一致。`,
          `Target conflict: profile '${chosen.id}' is bound to '${chosen.repo}', conflicting with repo='${reqRepoNorm}'.`,
        ),
        { profile: chosen.id, profileRepo: chosen.repo, repo: reqRepoNorm },
      );
    }
    if (reqBackend && chosen.backend && chosen.backend !== reqBackend) {
      throw new PluginError(
        'TARGET_CONFLICT',
        t(
          `参数冲突：档案「${chosen.id}」后端为 ${chosen.backend}，与传入 backend=${reqBackend} 不一致。`,
          `Target conflict: profile '${chosen.id}' uses backend '${chosen.backend}', conflicting with backend='${reqBackend}'.`,
        ),
        { profile: chosen.id, profileBackend: chosen.backend, backend: reqBackend },
      );
    }
  } else if (reqRepoNorm) {
    // Repo-only targeting: preserve existing isolated profile ownership; reject multi-profile ambiguity!
    const repoMatches = profiles.filter((p) => {
      if (!p.repo) return false;
      try {
        if (normalizeRepoSlug(p.repo).toLowerCase() !== reqRepoNorm.toLowerCase()) return false;
      } catch {
        return false;
      }
      return !reqBackend || p.backend === reqBackend;
    });
    if (repoMatches.length === 1) {
      chosen = repoMatches[0];
      matchedBy = 'repo-exact';
    } else if (repoMatches.length > 1) {
      throw new PluginError(
        'TARGET_AMBIGUOUS',
        t(
          `仓库 ${reqRepoNorm} 对应多个已配置档案（${repoMatches.map((p) => p.id).join(', ')}），请显式指定 profile 以免误落入错误 Vault 域。`,
          `Repository '${reqRepoNorm}' matches multiple profiles (${repoMatches.map((p) => p.id).join(', ')}); pass an explicit profile.`,
        ),
        { repo: reqRepoNorm, candidates: repoMatches.map((p) => p.id) },
      );
    } else {
      matchedBy = 'ad-hoc-repo';
    }
  }

  const backendScopedProfiles = reqBackend
    ? profiles.filter((p) => (p.backend || 'cnb') === reqBackend)
    : profiles;

  if (!chosen && !reqRepoNorm && strategy === 'by-session' && sessionCtx) {
    const sid = String(sessionCtx.session_id || '').trim();
    const tkind = String(sessionCtx.task_kind || '').trim();
    if (sid) {
      chosen = backendScopedProfiles.find((p) => String(p.sessionBinding || '').trim() === sid) || null;
      if (chosen) matchedBy = 'session_id';
    }
    if (!chosen && tkind && VALID_TASK_KINDS.has(tkind)) {
      chosen = backendScopedProfiles.find((p) => String(p.taskKindBinding || '').trim() === tkind) || null;
      if (chosen) matchedBy = 'task_kind';
    }
    if (!chosen && sessionCtx.workdir) {
      chosen = matchProfileByWorkdir(backendScopedProfiles, sessionCtx.workdir);
      if (chosen) matchedBy = 'workdir';
    }
  }
  if (!chosen && !reqRepoNorm && strategy === 'by-workdir' && sessionCtx?.workdir) {
    chosen = matchProfileByWorkdir(backendScopedProfiles, sessionCtx.workdir);
    if (chosen) matchedBy = 'workdir';
  }
  if (!chosen && !reqRepoNorm && reqBackend) {
    // When caller requests a specific backend without naming a profile, prefer default if matching, else first profile on that backend.
    // If NO profile exists on that backend, fail with PROFILE_NOT_FOUND — NEVER borrow and mutate a profile from another backend!
    const defProf = profiles.find((p) => p.id === cfg.defaultProfileId);
    if (defProf && (defProf.backend || 'cnb') === reqBackend) {
      chosen = defProf;
      matchedBy = 'default-backend';
    } else {
      chosen = profiles.find((p) => (p.backend || 'cnb') === reqBackend) || null;
      if (chosen) matchedBy = 'backend-switch';
    }
    if (!chosen) {
      throw new PluginError(
        'PROFILE_NOT_FOUND',
        t(
          `当前账号下没有后端为 ${reqBackend.toUpperCase()} 的已配置档案，拒绝借用其他后端档案或跨后端改写目标。`,
          `No configured profile found for backend '${reqBackend}'; refusing to reuse or rewrite a profile from another backend.`,
        ),
        { backend: reqBackend },
      );
    }
  }
  if (!chosen && !reqRepoNorm && cfg.defaultProfileId) {
    chosen = profiles.find((p) => p.id === cfg.defaultProfileId) || null;
    if (chosen) matchedBy = 'default';
  }
  if (!chosen && !reqRepoNorm && profiles.length > 0) {
    chosen = profiles[0];
    matchedBy = 'first';
  }

  // Final defense-in-depth backend alignment guard across ALL profile strategies (default / by-session / by-workdir)
  if (chosen && reqBackend && (chosen.backend || 'cnb') !== reqBackend) {
    throw new PluginError(
      reqProfile ? 'TARGET_CONFLICT' : 'PROFILE_NOT_FOUND',
      t(
        `选中档案「${chosen.id}」后端为 ${(chosen.backend || 'cnb').toUpperCase()}，与显式指定的 backend=${reqBackend} 不一致，拒绝跨后端改写。`,
        `Selected profile '${chosen.id}' uses backend '${chosen.backend || 'cnb'}', which does not match requested backend '${reqBackend}'.`,
      ),
      { profile: chosen.id, profileBackend: chosen.backend || 'cnb', backend: reqBackend },
    );
  }

  const repoRaw = reqRepoNorm || chosen?.repo || '';
  if (!repoRaw) {
    throw new PluginError(
      'PROFILE_NOT_CONFIGURED',
      t(
        '尚未配置 CloudDive 私有运行仓档案（无需安装 CLI）。请用 get_settings_link(page="ghosts", query="CloudDive") 打开「插件 → CloudDive 云桌面」设置页保存凭证并点击「一键创建并初始化私有仓」（或打开左侧 CloudDive 工作台新建）。注意：配置 CNB 严禁调用 connect_account（否则会误弹 GitHub 登录窗）。',
        'No CloudDive private runner profile is configured yet (no CLI required). Open Plugins → CloudDive Settings via get_settings_link(page="ghosts", query="CloudDive") to save credentials and run One-Click Create & Initialize. Note: NEVER call connect_account for CNB setup (it opens a GitHub login dialog).',
      ),
    );
  }

  const repo = normalizeRepoSlug(repoRaw);
  const backend = reqBackend || (chosen?.backend === 'github' ? 'github' : chosen?.backend === 'cnb' ? 'cnb' : cfg.default_backend === 'github' ? 'github' : 'cnb');
  const effectiveCpus = normalizeCpus(args.cpus ?? chosen?.cpus ?? cfg.default_cpus ?? 4, 4);
  const explicitMachine = String(args.machine || chosen?.machine || '').trim();
  const staticMapped = resolveGithubMachineStatic(effectiveCpus);
  const resolutionSpec = normalizeResolution(args.resolution || chosen?.resolution || cfg.default_resolution || DEFAULT_RESOLUTION) || DEFAULT_RESOLUTION;

  const vaultMode = chosen?.vaultMode === 'isolated' ? 'isolated' : 'inherit';
  const vaultScope = vaultMode === 'isolated'
    ? validateIsolatedVaultScope(chosen?.vaultScope)
    : DEFAULT_VAULT_SCOPE;

  return {
    id: chosen?.id || reqProfile || repo,
    label: chosen?.label || chosen?.id || repo,
    backend,
    repo,
    branch: String(args.branch || chosen?.branch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH,
    port: String(chosen?.port || DEFAULT_PORT).trim() || DEFAULT_PORT,
    stateTag: String(chosen?.stateTag || DEFAULT_STATE_TAG).trim() || DEFAULT_STATE_TAG,
    resolution: resolutionSpec,
    resolutionSpec,
    hasExplicitResolution: Boolean(args.resolution || chosen?.resolution),
    cpus: effectiveCpus,
    hasExplicitCpus: Boolean(args.cpus !== undefined && args.cpus !== null && args.cpus !== '' || (chosen?.cpus !== undefined && chosen?.cpus !== null && chosen?.cpus !== '')),
    machineExplicit: explicitMachine,
    machine: explicitMachine || staticMapped.machine,
    location: String(args.location !== undefined ? args.location : chosen?.location || '').trim(),
    secretsRepo: String(chosen?.secretsRepo || '').trim(),
    secretsBranch: String(chosen?.secretsBranch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH,
    secretsFile: String(chosen?.secretsFile || 'clouddive.yml').trim() || 'clouddive.yml',
    vaultMode,
    vaultScope,
    vaultProviderMode: String(chosen?.vaultProviderMode || '').trim(),
    repoStableId: String(chosen?.repoStableId || '').trim(),
    secretBindingVerified: chosen?.secretBindingVerified === true,
    secretBindingUnverified: chosen?.secretBindingUnverified === true,
    autoAttachedLossless: chosen?.autoAttachedLossless === true,
    preserveRemoteTemplates: Boolean(chosen?.autoAttachedLossless === true || chosen?.preserveRemoteTemplates === true),
    lastTemplateSha: String(chosen?.lastTemplateSha || '').trim(),
    templateDriftFrozen: chosen?.templateDriftFrozen === true,
    templateDriftReason: String(chosen?.templateDriftReason || '').trim(),
    pendingTokenSave: chosen?.pendingTokenSave && typeof chosen.pendingTokenSave === 'object' ? chosen.pendingTokenSave : null,
    pendingSecretsSync: sanitizePendingSecretsSync(chosen?.pendingSecretsSync) || null,
    aiOverride: sanitizeProfileAiOverride(chosen?.aiOverride),
    matchedBy,
  };
}

// ---------------------------------------------------------------------------
// Host Fetch & Isolated-Vault Scoped Proxy Channel
// ---------------------------------------------------------------------------

function classifyFetchFailure(res, backendHint) {
  const msg = String(res?.message || '');
  if (/凭证|secret|未配置|not configured|token/i.test(msg)) {
    const keyHint =
      backendHint === 'github'
        ? t('仅在使用 GitHub 后端时可调用 connect_account 授权 gh，或通过 get_settings_link(page="ghosts", query="CloudDive") 打开设置页填写备用 GitHub PAT。', 'For GitHub backend only, authorize gh via connect_account or open CloudDive Settings via get_settings_link(page="ghosts", query="CloudDive") to save a fallback PAT.')
        : backendHint === 'gateway'
          ? t('请通过 get_settings_link(page="ghosts", query="CloudDive") 打开「插件 → CloudDive 云桌面」设置页填写与私有仓一致的 CLOUDDIVE_API_TOKEN（配置 CNB 严禁调用 connect_account）。', 'Open CloudDive Settings via get_settings_link(page="ghosts", query="CloudDive") and save your CLOUDDIVE_API_TOKEN (NEVER call connect_account for CNB).')
          : t('严禁对 CNB 调用 connect_account（会误弹 GitHub 登录窗）！请通过 get_settings_link(page="ghosts", query="CloudDive") 打开「插件 → CloudDive 云桌面」设置页保存 CNB 访问令牌（cnb_token）。', 'NEVER call connect_account for CNB (it triggers GitHub sign-in)! Open CloudDive Settings via get_settings_link(page="ghosts", query="CloudDive") and save your CNB token (cnb_token).');
    return new PluginError('CREDENTIALS_MISSING', `${msg} ${keyHint}`.trim());
  }
  return new PluginError(res?.errorCode || 'NETWORK_ERROR', msg || t('网络请求失败', 'Network request failed'));
}

async function hostFetchJson(
  url,
  { method = 'GET', headers = {}, body, timeoutMs = 30000, callId, backendHint = 'cnb', vaultScope = '', ephemeralToken = '', initLease = null } = {},
) {
  const cleanScope = String(vaultScope || '').trim();
  const cleanEphemeral = typeof ephemeralToken === 'string' ? ephemeralToken.trim() : '';

  // Isolated Vault scope OR ephemeral isolated-account discovery: strictly route through Node Worker vault/proxy_fetch; NEVER fall back to global cindy.fetch!
  if ((cleanScope && cleanScope !== DEFAULT_VAULT_SCOPE) || cleanEphemeral) {
    if (cleanScope && cleanScope !== DEFAULT_VAULT_SCOPE) {
      validateIsolatedVaultScope(cleanScope);
    }
    if (!cindy.node || typeof cindy.node.request !== 'function') {
      throw new PluginError(
        'VAULT_PROXY_UNAVAILABLE',
        t(`隔离 Vault 域「${cleanScope || 'ephemeral'}」需要 Node Worker 通道，当前不可用，拒绝回退到全局 Vault。`, `Isolated Vault scope '${cleanScope || 'ephemeral'}' requires Node Worker proxy; refusing fallback to global Vault.`),
      );
    }
    const clampedProxyMs = Math.max(1, Math.min(115000, Number(timeoutMs) || 30000));
    const res = await cindy.node.request({
      method: 'vault/proxy_fetch',
      params: {
        ...(cleanScope && cleanScope !== DEFAULT_VAULT_SCOPE ? { vaultScope: cleanScope } : { ephemeralToken: cleanEphemeral }),
        url,
        method,
        headers,
        ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
        ...(initLease && typeof initLease === 'object' ? { initLease } : {}),
        timeoutMs: clampedProxyMs,
      },
      timeoutMs: Math.min(120000, clampedProxyMs + 5000),
    });
    if (!res || !res.ok || !res.result) {
      const errMsg = String(res?.message || t(`隔离 Vault 域「${cleanScope || 'ephemeral'}」请求失败`, `Isolated Vault scope '${cleanScope || 'ephemeral'}' request failed`));
      const isMissing = /missing required|VAULT_SECRET_MISSING|VAULT_SCOPE_NOT_FOUND|does not exist/i.test(errMsg);
      throw new PluginError(
        isMissing ? 'VAULT_SECRET_MISSING' : res?.errorCode || 'VAULT_PROXY_ERROR',
        errMsg,
      );
    }
    const rawBody = String(res.result.body || '');
    const parsed = safeJsonParse(rawBody);
    return {
      status: Number(res.result.status || 0),
      headers: res.result.headers || {},
      data: parsed !== null ? parsed : { raw: rawBody.slice(0, 600) },
      rawBody,
      truncated: Boolean(res.result.truncated),
      ...(typeof res.result.expectedBytes === 'number' ? { expectedBytes: res.result.expectedBytes } : {}),
      ...(typeof res.result.receivedBytes === 'number' ? { receivedBytes: res.result.receivedBytes } : {}),
    };
  }

  // Global inherit scope: standard cindy.fetch path
  const req = { url, method, headers, timeoutMs };
  if (body !== undefined) {
    req.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  if (callId) req.callId = callId;
  const res = await cindy.fetch(req);
  if (!res || !res.ok) {
    throw classifyFetchFailure(res, backendHint);
  }
  const rawBody = String(res.body || '');
  const respHeaders = res.headers && typeof res.headers === 'object' ? res.headers : {};
  const clKey = Object.keys(respHeaders).find((k) => k.toLowerCase() === 'content-length');
  const ceKey = Object.keys(respHeaders).find((k) => k.toLowerCase() === 'content-encoding');
  const ceVal = ceKey ? String(respHeaders[ceKey] || '').trim().toLowerCase() : '';
  const clRaw = clKey ? String(respHeaders[clKey] || '').trim() : '';
  const expectedBytes = (!ceVal || ceVal === 'identity') && /^\d+$/.test(clRaw) ? Number(clRaw) : null;
  const actualBytes = utf8ToBytes(rawBody).length;
  const isTruncated = Boolean(res.truncated || (expectedBytes !== null && actualBytes !== expectedBytes));
  const parsed = safeJsonParse(rawBody);
  return {
    status: res.status,
    headers: respHeaders,
    data: parsed !== null ? parsed : { raw: rawBody.slice(0, 600) },
    rawBody,
    truncated: isTruncated,
    ...(expectedBytes !== null ? { expectedBytes } : {}),
    receivedBytes: actualBytes,
  };
}

async function cnbApi(method, apiPath, { body, timeoutMs = 30000, callId, vaultScope = '', ephemeralToken = '', initLease = null } = {}) {
  const headers = { Accept: 'application/vnd.cnb.api+json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return hostFetchJson(`${CNB_API_BASE}${apiPath}`, {
    method,
    headers,
    body,
    timeoutMs,
    callId,
    backendHint: 'cnb',
    vaultScope,
    ephemeralToken,
    initLease,
  });
}

async function githubApi(method, apiPath, { body, timeoutMs = 30000, callId, vaultScope = '', ephemeralToken = '', initLease = null } = {}) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return hostFetchJson(`${GITHUB_API_BASE}${apiPath}`, {
    method,
    headers,
    body,
    timeoutMs,
    callId,
    backendHint: 'github',
    vaultScope,
    ephemeralToken,
    initLease,
  });
}

async function gatewayApi(baseUrl, method, apiPath, { body, headers = {}, timeoutMs = 30000, callId, vaultScope = '' } = {}) {
  const cleanBase = assertValidGatewayUrl(baseUrl);
  const reqHeaders = { ...headers };
  if (body !== undefined && !reqHeaders['Content-Type']) {
    reqHeaders['Content-Type'] = 'application/json';
  }
  return hostFetchJson(`${cleanBase}${apiPath}`, {
    method,
    headers: reqHeaders,
    body,
    timeoutMs,
    callId,
    backendHint: 'gateway',
    vaultScope,
  });
}

async function fetchGatewayScreenshotAsMedia(baseUrl, remoteShotPath, { callId, label = 'CloudDive Screenshot' } = {}) {
  const cleanBase = assertValidGatewayUrl(baseUrl);
  const url = `${cleanBase}/file?path=${encodeURIComponent(remoteShotPath)}`;
  const res = await cindy.fetch({
    url,
    method: 'GET',
    as: 'media',
    label,
    timeoutMs: 45000,
    ...(callId ? { callId } : {}),
  });
  if (res && res.ok && res.media && res.media.url) {
    return res.media;
  }
  return null;
}

function encodeSlugPath(slug) {
  return String(slug || '')
    .split('/')
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/');
}

function cnbBaseUrl(ws, port) {
  const bid = String(ws?.business_id || '').trim();
  if (!bid) return '';
  return `https://${bid}-${port || DEFAULT_PORT}.cnb.run`;
}

function githubBaseUrl(cs, port) {
  const name = String(cs?.name || '').trim();
  if (!name) return '';
  return `https://${name}-${port || DEFAULT_PORT}.app.github.dev`;
}

function splitGithubRepo(repo) {
  const parts = String(repo || '').split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new PluginError('INVALID_REPO', t(`GitHub 仓库格式应为 owner/repo：${repo}`, `GitHub repo must be owner/repo: ${repo}`));
  }
  return [encodeURIComponent(parts[0]), encodeURIComponent(parts[1])];
}

async function resolveGithubMachineForCpus(repo, targetCpus, { location = '', callId, vaultScope = '' } = {}) {
  const want = normalizeCpus(targetCpus, 4);
  try {
    const [owner, name] = splitGithubRepo(repo);
    const basePath = `/repos/${owner}/${name}/codespaces/machines`;
    const paths = location ? [`${basePath}?location=${encodeURIComponent(location)}`, basePath] : [basePath];
    for (const p of paths) {
      const res = await githubApi('GET', p, { timeoutMs: 12000, callId, vaultScope });
      if (res.status !== 200 || !Array.isArray(res.data?.machines) || res.data.machines.length === 0) continue;
      const candidates = res.data.machines
        .filter((m) => m && typeof m.name === 'string' && Number.isInteger(m.cpus) && m.cpus >= want)
        .sort((a, b) => a.cpus - b.cpus || (a.memory_in_bytes || 0) - (b.memory_in_bytes || 0));
      if (candidates.length > 0) {
        return {
          machine: candidates[0].name,
          cpus: candidates[0].cpus,
          exact: candidates[0].cpus === want,
          source: 'api',
        };
      }
    }
  } catch {}
  return resolveGithubMachineStatic(want);
}

async function updateGithubDevcontainerResolution(
  repo,
  branch,
  resolution,
  { callId, vaultScope = '', initLease = null, deadline = 0, expectedTemplateSha = '' } = {},
) {
  const cleanRes = normalizeResolution(resolution);
  const cleanExpectedSha = String(expectedTemplateSha || '').trim().toLowerCase();
  const [owner, name] = splitGithubRepo(repo);
  const ref = String(branch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH;
  const contentPath = `/repos/${owner}/${name}/contents/.devcontainer/devcontainer.json`;
  assertWithinDeadline(deadline, 'github_get_devcontainer_resolution');
  const getRes = await githubApi('GET', `${contentPath}?ref=${encodeURIComponent(ref)}`, {
    callId,
    vaultScope,
    ...(deadline > 0 ? { timeoutMs: capTimeoutByDeadline(15000, deadline) } : {}),
  });
  if (getRes.status !== 200 || getRes.truncated || !getRes.data?.content || !getRes.data?.sha) {
    if (cleanExpectedSha) {
      throw new PluginError(
        'REPO_TEMPLATE_DRIFT',
        t(
          `安全拦截：修改前无法核验绑定模板 .devcontainer/devcontainer.json（HTTP ${getRes.status}），已拒绝 PUT 写入。`,
          `SECURITY REFUSAL: Failed to verify bound .devcontainer/devcontainer.json before PUT (HTTP ${getRes.status}); aborted with 0 PUTs.`,
        ),
        { repo, branch: ref, status: getRes.status },
      );
    }
    return { updated: false, skipped: true, reason: `HTTP ${getRes.status}` };
  }
  const actualGetSha = computeTemplateShaDigest(getRes.data);
  // P0-4: Verify actual GET snapshot blob SHA against expectedTemplateSha BEFORE any PUT!
  if (cleanExpectedSha && (!actualGetSha || actualGetSha !== cleanExpectedSha)) {
    throw new PluginError(
      'REPO_TEMPLATE_DRIFT',
      t(
        `安全拦截：修改 .devcontainer/devcontainer.json 前检测到远端模板 SHA 漂移（期望 ${cleanExpectedSha}，实际 ${actualGetSha || '<missing>'}），已拒绝 PUT 写入。`,
        `SECURITY REFUSAL: .devcontainer/devcontainer.json blob SHA drifted before PUT (expected '${cleanExpectedSha}', actual '${actualGetSha || '<missing>'}'); aborted with 0 PUTs.`,
      ),
      { repo, branch: ref, expectedTemplateSha: cleanExpectedSha, actualTemplateSha: actualGetSha },
    );
  }
  const rawText = base64ToUtf8(getRes.data.content);
  const merged = mergeDevcontainerResolution(rawText, cleanRes);
  if (!merged.changed) {
    return {
      updated: false,
      file: '.devcontainer/devcontainer.json',
      ...(actualGetSha ? { templateSha: actualGetSha } : {}),
    };
  }
  // P1-2: Re-verify absolute deadline AFTER GET and BEFORE PUT so expired callers never emit a remote PUT!
  assertWithinDeadline(deadline, 'github_put_devcontainer_resolution');
  const putRes = await githubApi('PUT', contentPath, {
    body: {
      message: `chore: set CloudDive resolution to ${cleanRes}`,
      content: utf8ToBase64(merged.text),
      sha: getRes.data.sha,
      branch: ref,
    },
    callId,
    vaultScope,
    ...(deadline > 0 ? { timeoutMs: capTimeoutByDeadline(20000, deadline) } : {}),
    ...(initLease ? { initLease } : {}),
  });
  if (![200, 201].includes(putRes.status)) {
    throw new PluginError(
      'DEVCONTAINER_UPDATE_FAILED',
      t(`更新 .devcontainer/devcontainer.json 失败（HTTP ${putRes.status}）。`, `Failed to update .devcontainer/devcontainer.json (HTTP ${putRes.status}).`),
      { repo, branch: ref, status: putRes.status },
    );
  }
  // P0-4 & P1-3: Strictly derive new templateSha ONLY from putRes.data?.content?.sha (never top-level putRes.data?.sha or unrelated re-GET!)
  const newTemplateSha =
    putRes.data?.content && typeof putRes.data.content === 'object' && !Array.isArray(putRes.data.content)
      ? computeTemplateShaDigest(putRes.data.content)
      : '';
  return {
    updated: true,
    file: '.devcontainer/devcontainer.json',
    resolution: cleanRes,
    ...(newTemplateSha ? { templateSha: newTemplateSha } : {}),
  };
}

const KNOWN_CNB_VISIBILITIES = new Set(['private', 'public', 'internal']);

function extractStrictCnbVisibility(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, raw: undefined, vis: '', invalidType: false };
  }
  const hasLevel =
    Object.prototype.hasOwnProperty.call(data, 'visibility_level') &&
    data.visibility_level !== undefined &&
    data.visibility_level !== null;
  const hasVis =
    Object.prototype.hasOwnProperty.call(data, 'visibility') &&
    data.visibility !== undefined &&
    data.visibility !== null;
  if (hasLevel) {
    if (typeof data.visibility_level !== 'string') {
      return { ok: false, raw: data.visibility_level, vis: '', invalidType: true };
    }
    const v = data.visibility_level.trim().toLowerCase();
    // P0-2: Only explicit known values ('private' | 'public' | 'internal') are accepted; 'unknown' / arbitrary strings MUST count as unknown!
    if (KNOWN_CNB_VISIBILITIES.has(v)) return { ok: true, raw: data.visibility_level.trim(), vis: v, invalidType: false };
    return { ok: false, raw: data.visibility_level.trim(), vis: '', invalidType: false };
  }
  if (hasVis) {
    if (typeof data.visibility !== 'string') {
      return { ok: false, raw: data.visibility, vis: '', invalidType: true };
    }
    const v = data.visibility.trim().toLowerCase();
    if (KNOWN_CNB_VISIBILITIES.has(v)) return { ok: true, raw: data.visibility.trim(), vis: v, invalidType: false };
    return { ok: false, raw: data.visibility.trim(), vis: '', invalidType: false };
  }
  return { ok: false, raw: '', vis: '', invalidType: false };
}

const CNB_KNOWN_OFFLINE_STATES = new Set([
  'closed',
  'stopped',
  'stopping',
  'starting',
  'pending',
  'queued',
  'creating',
  'building',
  'rebuilding',
  'paused',
  'suspended',
  'offline',
  'shutdown',
  'exited',
  'finished',
  'failed',
  'error',
  'cancelled',
  'canceled',
  'deleting',
]);
const CNB_KNOWN_DELETED_STATES = new Set(['deleted', 'removed']);
const GITHUB_ACTIVE_STATES_LOWER = new Set([
  'available',
  'starting',
  'rebuilding',
  'queued',
  'provisioning',
  'updating',
  'awaiting',
]);
const GITHUB_OFFLINE_STATES_LOWER = new Set([
  'created',
  'shutdown',
  'shuttingdown',
  'stopping',
  'stopped',
  'exporting',
  'moved',
  'archived',
  'failed',
  'unavailable',
]);
const GITHUB_DELETED_STATES_LOWER = new Set(['deleted', 'removed']);
const GITHUB_KNOWN_ALL_STATES = new Set([
  'Available',
  'Starting',
  'Rebuilding',
  'Queued',
  'Provisioning',
  'Updating',
  'Awaiting',
  'Created',
  'Shutdown',
  'ShuttingDown',
  'Stopping',
  'Stopped',
  'Exporting',
  'Moved',
  'Archived',
  'Deleted',
  'Removed',
  'Failed',
  'Unavailable',
]);

async function verifyPrivateRepo(target, callId) {
  const vaultScope = getIsolatedVaultScope(target);
  const expectedStableId = String(target.repoStableId || '').trim();
  if (target.backend === 'github') {
    const [owner, name] = splitGithubRepo(target.repo);
    const res = await githubApi('GET', `/repos/${owner}/${name}`, { callId, vaultScope });
    if (res.status === 401 || res.status === 403) {
      throw new PluginError(
        'GITHUB_AUTH_FAILED',
        t(`GitHub 鉴权失败（HTTP ${res.status}），请确认${vaultScope ? `隔离 Vault「${vaultScope}」中的 GitHub PAT` : ' gh CLI 已授 repo/codespace 权限或在插件设置填入有效 PAT'}。`, `GitHub auth failed (HTTP ${res.status}). Verify ${vaultScope ? `GitHub PAT in isolated Vault '${vaultScope}'` : 'gh CLI scopes or PAT in Settings'}.`),
      );
    }
    if (res.status !== 200) {
      throw new PluginError('REPO_NOT_FOUND', t(`无法读取 GitHub 仓库 ${target.repo}（HTTP ${res.status}）。`, `Cannot access GitHub repo ${target.repo} (HTTP ${res.status}).`));
    }
    if (typeof res.data?.private !== 'boolean') {
      throw new PluginError(
        'REPO_VISIBILITY_UNKNOWN',
        t(`安全拦截：GitHub 仓库 ${target.repo} 未返回明确的 private 可见性字段，按 Fail-Closed 策略拒绝操作。`, `SECURITY REFUSAL: GitHub repo ${target.repo} did not return explicit private visibility; refusing fail-closed.`),
      );
    }
    if (res.data.private !== true) {
      throw new PluginError(
        'PUBLIC_REPO_REFUSED',
        t(`安全拦截：${target.repo} 是公开仓库！CloudDive 严禁使用公开仓库运行或存储加密状态，请改用私有仓库。`, `SECURITY REFUSAL: ${target.repo} is a public repository. CloudDive only allows private runner repositories.`),
      );
    }
    const repoStableId = extractRepoStableId('github', res.data);
    if (expectedStableId && (!repoStableId || repoStableId !== expectedStableId)) {
      throw new PluginError(
        'REPO_STABLE_ID_MISMATCH',
        t(
          `安全拦截：GitHub 仓库 ${target.repo} 的稳定 ID 已漂移或缺失（预期 ${expectedStableId}，实际 ${repoStableId || '<missing>'}），疑似同名异仓替换，已阻断全部出站访问。`,
          `SECURITY REFUSAL: GitHub repo ${target.repo} stable ID mismatch (expected '${expectedStableId}', got '${repoStableId || '<missing>'}'); blocking outbound access.`,
        ),
        { repo: target.repo, expectedRepoStableId: expectedStableId, actualRepoStableId: repoStableId },
      );
    }
    return { private: true, visibility: 'private', defaultBranch: res.data?.default_branch || 'main', repoStableId };
  }

  const res = await cnbApi('GET', `/${encodeSlugPath(target.repo)}`, { callId, vaultScope });
  if (res.status === 401 || res.status === 403) {
    throw new PluginError(
      'CNB_AUTH_FAILED',
      t(`CNB 鉴权失败（HTTP ${res.status}），请检查${vaultScope ? `隔离 Vault「${vaultScope}」中的 CNB_TOKEN` : '插件设置中的 CNB_TOKEN'}是否有效且包含所需权限。`, `CNB auth failed (HTTP ${res.status}). Verify cnb_token ${vaultScope ? `in isolated Vault '${vaultScope}'` : 'in Settings'}.`),
    );
  }
  if (res.status !== 200) {
    throw new PluginError('REPO_NOT_FOUND', t(`无法读取 CNB 仓库 ${target.repo}（HTTP ${res.status}）。`, `Cannot access CNB repo ${target.repo} (HTTP ${res.status}).`));
  }
  if (res.truncated || isCnbBusinessErrorPayload(res.data)) {
    throw new PluginError(
      'CNB_API_ERROR',
      t(
        `安全拦截：CNB 仓库 ${target.repo} 元数据响应异常（${res.truncated ? 'truncated' : 'HTTP 200 业务错误'}），按 Fail-Closed 策略拒绝访问。`,
        `SECURITY REFUSAL: CNB repo ${target.repo} metadata returned ${res.truncated ? 'truncated payload' : 'HTTP 200 business error'}.`,
      ),
    );
  }
  const visCheck = extractStrictCnbVisibility(res.data);
  if (!visCheck.ok) {
    throw new PluginError(
      'REPO_VISIBILITY_UNKNOWN',
      t(
        `安全拦截：CNB 仓库 ${target.repo} 未返回明确的字符串可见性字段（visibility_level/visibility ${visCheck.invalidType ? '类型非法' : '为空'}），按 Fail-Closed 策略拒绝唤醒。`,
        `SECURITY REFUSAL: CNB repo ${target.repo} returned ${visCheck.invalidType ? 'non-string' : 'empty'} visibility; refusing fail-closed.`,
      ),
    );
  }
  if (visCheck.vis !== 'private') {
    throw new PluginError(
      'PUBLIC_REPO_REFUSED',
      t(`安全拦截：${target.repo} 的可见性为 ${visCheck.raw}（非私有仓）。CloudDive 严禁在公开仓库运行，请改用私有仓库。`, `SECURITY REFUSAL: ${target.repo} visibility is ${visCheck.raw} (not Private).`),
    );
  }
  const repoStableId = extractRepoStableId('cnb', res.data);
  if (expectedStableId && (!repoStableId || repoStableId !== expectedStableId)) {
    throw new PluginError(
      'REPO_STABLE_ID_MISMATCH',
      t(
        `安全拦截：CNB 仓库 ${target.repo} 的稳定 ID 已漂移或缺失（预期 ${expectedStableId}，实际 ${repoStableId || '<missing>'}），疑似同名异仓替换，已阻断全部出站访问。`,
        `SECURITY REFUSAL: CNB repo ${target.repo} stable ID mismatch (expected '${expectedStableId}', got '${repoStableId || '<missing>'}'); blocking outbound access.`,
      ),
      { repo: target.repo, expectedRepoStableId: expectedStableId, actualRepoStableId: repoStableId },
    );
  }
  return { private: true, visibility: visCheck.raw || 'Private', repoStableId };
}

function findMatchingProfilesForOutbound(cfg, target) {
  const list = Array.isArray(cfg?.profiles) ? cfg.profiles : [];
  const normRepo = target?.repo ? String(target.repo).trim().replace(/^\/+|\/+$/g, '').toLowerCase() : '';
  const targetBackend = target?.backend === 'github' ? 'github' : 'cnb';
  const targetStableId = String(target?.repoStableId || '').trim();
  const matches = [];
  for (const p of list) {
    if (!p || typeof p !== 'object') continue;
    const pBackend = p.backend === 'github' ? 'github' : 'cnb';
    const pRepo = p.repo ? String(p.repo).trim().replace(/^\/+|\/+$/g, '').toLowerCase() : '';
    const byId = Boolean(target?.id && p.id === target.id && target.matchedBy !== 'ad-hoc-repo');
    const byRepo = Boolean(normRepo && pRepo === normRepo && pBackend === targetBackend);
    const byStableId = Boolean(targetStableId && p.repoStableId && p.repoStableId === targetStableId && pBackend === targetBackend);
    if (byId || byRepo || byStableId) {
      matches.push(p);
    }
  }
  return matches;
}

const OUTBOUND_GATE_BLOCK_CODES = new Set([
  'SECRETS_SYNC_PENDING',
  'SECRET_BINDING_UNVERIFIED',
  'UNBOUND_REPO_REQUIRES_ATTACH',
  'EXISTING_REPO_REQUIRES_SECRET_CHOICE',
  'PUBLIC_REPO_REFUSED',
  'REPO_VISIBILITY_UNKNOWN',
  'REPO_STABLE_ID_MISMATCH',
  'REPO_NOT_FOUND',
  'CNB_AUTH_FAILED',
  'GITHUB_AUTH_FAILED',
]);

async function assertProfileOutboundAllowed(cfg, target, { callId, verifyPrivacy = true, allowLegacy = true } = {}) {
  const profiles = Array.isArray(cfg?.profiles) ? cfg.profiles : [];
  const matches = findMatchingProfilesForOutbound(cfg, target);

  // 1. Pending secrets sync blocks ALL outbound access (even via repo alias or autoBootstrap:false)
  const pendingMatch =
    (target?.pendingSecretsSync?.required ? { id: target.id, repo: target.repo, backend: target.backend, pendingSecretsSync: target.pendingSecretsSync } : null) ||
    matches.find((p) => p.pendingSecretsSync?.required === true);
  if (pendingMatch) {
    const ps = pendingMatch.pendingSecretsSync;
    const secretsUrl = ps.secretsUrl || (pendingMatch.backend === 'github' ? `https://github.com/${pendingMatch.repo}/settings/secrets/codespaces` : '');
    throw new PluginError(
      'SECRETS_SYNC_PENDING',
      t(
        `安全拦截：档案「${pendingMatch.id}」（${pendingMatch.repo}）尚有待完成的密钥同步（CLOUDDIVE_API_TOKEN / CLOUDDIVE_ARCHIVE_KEY），完成配置并核验解除 pending 前禁止访问云端实例与网关。${secretsUrl ? `请前往 ${secretsUrl} 配置密钥后在插件界面确认解除。` : ''}`,
        `SECURITY REFUSAL: Profile '${pendingMatch.id}' (${pendingMatch.repo}) has pending secrets sync (CLOUDDIVE_API_TOKEN / CLOUDDIVE_ARCHIVE_KEY); outbound instance and gateway access is blocked until verified and cleared.${secretsUrl ? ` Configure secrets at ${secretsUrl} then confirm in CloudDive.` : ''}`,
      ),
      {
        profileId: pendingMatch.id,
        repo: pendingMatch.repo,
        backend: pendingMatch.backend,
        pendingSecretsSync: ps,
        ...(secretsUrl ? { secretsUrl } : {}),
      },
    );
  }

  // 2. P0-1: ANY unbound ad-hoc repo (even when other profiles exist!) MUST NEVER borrow global Bearer!
  if (target?.matchedBy === 'ad-hoc-repo') {
    if (target.backend === 'github') {
      throw new PluginError(
        'EXISTING_REPO_REQUIRES_SECRET_CHOICE',
        t(
          `安全拦截：GitHub 仓库 ${target.repo} 尚未绑定本地档案与网关口令归属，严禁向未确认仓库试发全局 Bearer 口令。请在插件界面通过「接入已有仓库」提供原口令或独立 Vault 接入后再启动。`,
          `SECURITY REFUSAL: GitHub repo '${target.repo}' is unbound; refusing to send global Bearer token to an unverified repo. Attach it explicitly with its gateway token or an isolated Vault first.`,
        ),
        { backend: 'github', repo: target.repo },
      );
    }
    throw new PluginError(
      'UNBOUND_REPO_REQUIRES_ATTACH',
      t(
        `安全拦截：仓库 ${target.repo} 尚未通过安全接入/新建流程绑定密钥与仓库身份，严禁直接回退全局凭证访问网关。请先在插件界面安全接入后再操作。`,
        `SECURITY REFUSAL: Unbound repo '${target.repo}' is not bound to a verified profile; refusing global Bearer fallback. Attach or initialize it safely first.`,
      ),
      { backend: target.backend, repo: target.repo },
    );
  }

  // 3. Unverified manually upserted profile (created via raw ui/mutate_profiles without verified attach/init)
  // Legacy pre-v0.6.0 profiles have neither secretBindingVerified nor secretBindingUnverified -> permitted when allowLegacy=true.
  const boundProfile = matches.find((p) => p.id === target?.id) || matches[0] || null;
  const isExplicitlyUnverified = Boolean(
    target?.secretBindingUnverified === true ||
      boundProfile?.secretBindingUnverified === true ||
      (!allowLegacy && target?.secretBindingVerified !== true && boundProfile?.secretBindingVerified !== true),
  );
  if (isExplicitlyUnverified) {
    throw new PluginError(
      'SECRET_BINDING_UNVERIFIED',
      t(
        `安全拦截：档案「${target.id}」（${target.repo}）为手动写入且尚未经过密钥归属核验，禁止直接出站访问实例或网关；请通过「接入已有仓库」或「新建私有仓」完成安全核验绑定。`,
        `SECURITY REFUSAL: Profile '${target.id}' (${target.repo}) was saved without verified secret binding; complete safe repo attach or verification before outbound access.`,
      ),
      { profileId: target.id, repo: target.repo, backend: target.backend },
    );
  }

  // 3b. P0-6: Refuse all outbound access if profile was durably frozen after template drift!
  if (target?.templateDriftFrozen === true || boundProfile?.templateDriftFrozen === true) {
    throw new PluginError(
      'REPO_TEMPLATE_DRIFT',
      t(
        `安全拦截：档案「${target.id}」（${target.repo}）因检测到启动模板漂移已持久冻结，禁止继续开机或连接网关；请先核对远端模板变更并重新安全接入。`,
        `SECURITY REFUSAL: Profile '${target.id}' (${target.repo}) is durably frozen due to template drift (REPO_TEMPLATE_DRIFT); re-verify and re-attach before launching.`,
      ),
      { profileId: target.id, repo: target.repo, backend: target.backend, templateDriftFrozen: true },
    );
  }

  // 4. Live platform private-visibility + repoStableId drift verification
  if (verifyPrivacy) {
    const priv = await verifyPrivateRepo(target, callId);
    return { ok: true, privacy: priv };
  }
  return { ok: true };
}

async function persistProfileTemplateDriftFreeze(
  profileId,
  reason = 'REPO_TEMPLATE_DRIFT',
  {
    expectedRepo = '',
    expectedRepoStableId = '',
    expectedBranch = '',
    expectedLastTemplateSha = '',
    allowEmptyKvTemplateShaForInitOpId = '',
  } = {},
) {
  const pid = String(profileId || '').trim();
  const expRepoNorm = expectedRepo ? normalizeRepoSlug(expectedRepo).toLowerCase() : '';
  const expStableId = String(expectedRepoStableId || '').trim();
  const expBranch = String(expectedBranch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH;
  const expSha = String(expectedLastTemplateSha || '').trim().toLowerCase();
  const allowEmptyInitOpId = String(allowEmptyKvTemplateShaForInitOpId || '').trim();
  if (!pid || !expRepoNorm) return false;
  let frozen = false;
  await mutateKvConfig((latestCfg) => {
    const nextProfiles = Array.isArray(latestCfg.profiles) ? [...latestCfg.profiles] : [];
    const idx = nextProfiles.findIndex((p) => p.id === pid);
    if (idx < 0) return null;
    const cur = nextProfiles[idx];
    const curRepoNorm = cur.repo ? normalizeRepoSlug(cur.repo).toLowerCase() : '';
    const curStableId = String(cur.repoStableId || '').trim();
    const curBranch = String(cur.branch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH;
    const curSha = String(cur.lastTemplateSha || '').trim().toLowerCase();
    const curInitOpId = String(cur.initOpId || '').trim();
    // P1-1 & Round 8 P1: Conditional fence on (profileId, repo, repoStableId, branch, lastTemplateSha)
    // so a stale late drift failure from deleted/replaced profile A NEVER freezes recreated profile B;
    // allow legacy empty KV lastTemplateSha ONLY when caller proves exact non-empty (repoStableId, initOpId).
    const shaMatches =
      curSha === expSha ||
      Boolean(
        allowEmptyInitOpId &&
          !curSha &&
          curStableId &&
          curStableId === expStableId &&
          curInitOpId === allowEmptyInitOpId,
      );
    if (
      curRepoNorm !== expRepoNorm ||
      curStableId !== expStableId ||
      curBranch !== expBranch ||
      !shaMatches
    ) {
      return null;
    }
    nextProfiles[idx] = sanitizeProfileForKv({
      ...cur,
      templateDriftFrozen: true,
      templateDriftReason: String(reason || 'REPO_TEMPLATE_DRIFT').trim(),
    });
    frozen = true;
    return { ...latestCfg, profiles: nextProfiles };
  });
  if (frozen) {
    bc?.postMessage({ type: 'settings-changed' });
  }
  return frozen;
}

async function advanceProfileTemplateShaConditionally(
  profileId,
  newTemplateSha,
  { expectedRepo = '', expectedRepoStableId = '', expectedBranch = '', expectedLastTemplateSha = undefined } = {},
) {
  const pid = String(profileId || '').trim();
  const cleanSha = computeTemplateShaDigest({ sha: newTemplateSha });
  const expRepoNorm = expectedRepo ? normalizeRepoSlug(expectedRepo).toLowerCase() : '';
  const expStableId = String(expectedRepoStableId || '').trim();
  const expBranch = String(expectedBranch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH;
  const checkOldSha = expectedLastTemplateSha !== undefined;
  const expOldSha = checkOldSha ? String(expectedLastTemplateSha || '').trim().toLowerCase() : '';
  if (!pid || !cleanSha || !expRepoNorm) return false;
  let updated = false;
  await mutateKvConfig((latestCfg) => {
    const nextProfiles = Array.isArray(latestCfg.profiles) ? [...latestCfg.profiles] : [];
    const idx = nextProfiles.findIndex((p) => p.id === pid);
    if (idx < 0) return null;
    const cur = nextProfiles[idx];
    const curRepoNorm = cur.repo ? normalizeRepoSlug(cur.repo).toLowerCase() : '';
    const curStableId = String(cur.repoStableId || '').trim();
    const curBranch = String(cur.branch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH;
    const curSha = String(cur.lastTemplateSha || '').trim().toLowerCase();
    if (
      curRepoNorm !== expRepoNorm ||
      curStableId !== expStableId ||
      curBranch !== expBranch ||
      (checkOldSha && curSha !== expOldSha)
    ) {
      return null;
    }
    nextProfiles[idx] = sanitizeProfileForKv({
      ...cur,
      lastTemplateSha: cleanSha,
    });
    updated = true;
    return { ...latestCfg, profiles: nextProfiles };
  });
  if (updated) {
    bc?.postMessage({ type: 'settings-changed' });
  }
  return updated;
}

function hasNextLinkHeader(headers) {
  if (!headers || typeof headers !== 'object') return false;
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === 'link') {
      return /<[^>]+>\s*;\s*rel=["']?next["']?/i.test(String(v || ''));
    }
  }
  return false;
}

function parseNextPageHeader(headers) {
  if (!headers || typeof headers !== 'object') return null;
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === 'x-next-page') {
      const s = String(v || '').trim();
      if (!s || s === '0') return null;
      const n = Number(s);
      return Number.isInteger(n) && n > 0 ? n : null;
    }
  }
  return null;
}

async function listRunningWorkspaces(target, callId, { maxPages = 50, includeAllStatuses = false } = {}) {
  const vaultScope = getIsolatedVaultScope(target);
  const wantBranch = String(target.branch || '').trim();
  const isGithub = target.backend === 'github';
  const pageSize = isGithub ? 100 : 20;
  const pageCap = Math.max(1, Math.min(200, Number(maxPages) || 50));
  const wantAllStatuses = includeAllStatuses === true;

  // P0-5: Validate EVERY raw record's ID, ownership, and normalized status BEFORE deduplicating by SN/name!
  // Conflicting ownership or status for the same SN/name marks the record conflicted immediately, excludes it
  // from `running` (never revokes / never writes to clearedSns), and forces coverageComplete = false!
  const recordsById = new Map();
  let paginationComplete = true;
  let paginationReason = '';
  let paginationError = '';
  let reportedTotal = null;
  let prevPagePromisedNext = false;
  let statusCoverageIncomplete = false;
  let statusCoverageReason = '';
  let filtered = false;

  const isBusinessErrorPayload = (d) => {
    if (!d || typeof d !== 'object' || Array.isArray(d)) return false;
    const hasNonZeroErrCode =
      d.errcode !== undefined && d.errcode !== null && d.errcode !== 0 && d.errcode !== '0';
    const hasNonZeroCode =
      d.code !== undefined && d.code !== null && d.code !== 0 && d.code !== '0';
    return Boolean(
      d.ok === false ||
        d.success === false ||
        hasNonZeroErrCode ||
        hasNonZeroCode ||
        Boolean(d.error) ||
        Boolean(d.errmsg),
    );
  };

  const [ghOwner, ghName] = isGithub ? splitGithubRepo(target.repo) : ['', ''];
  const targetRepoLower = String(target.repo || '').trim().toLowerCase();
  const slugQ = isGithub ? '' : encodeURIComponent(target.repo);
  const cnbStatusQuery = wantAllStatuses ? '' : '&status=running';

  const classifyRawRecord = (item) => {
    const id = isGithub
      ? (typeof item?.name === 'string' ? item.name.trim() : '')
      : (typeof item?.sn === 'string' ? item.sn.trim() : '');
    if (!id) {
      return { missingId: true };
    }
    if (isGithub) {
      let ownershipInvalid = false;
      let ownershipReason = '';
      let normRepo = targetRepoLower; // proven by repo-scoped endpoint /repos/{owner}/{name}/codespaces
      if (item?.repository !== undefined && item.repository !== null) {
        if (typeof item.repository !== 'object' || Array.isArray(item.repository)) {
          ownershipInvalid = true;
          ownershipReason = `invalid-repository:${id}`;
        } else if (Object.prototype.hasOwnProperty.call(item.repository, 'full_name') && item.repository.full_name !== undefined) {
          const fullName = typeof item.repository.full_name === 'string' ? item.repository.full_name.trim().toLowerCase() : '';
          if (!fullName || fullName !== targetRepoLower) {
            ownershipInvalid = true;
            ownershipReason = `repository-mismatch:${id}`;
          }
          normRepo = fullName;
        }
      }
      const rawBranch = typeof item?.git_status?.ref === 'string' ? item.git_status.ref.trim() : '';
      const normSt = typeof item?.state === 'string' ? item.state.trim().toLowerCase() : '';
      let statusBucket = 'unknown';
      if (GITHUB_ACTIVE_STATES_LOWER.has(normSt)) statusBucket = 'running';
      else if (GITHUB_OFFLINE_STATES_LOWER.has(normSt)) statusBucket = 'offline';
      else if (GITHUB_DELETED_STATES_LOWER.has(normSt)) statusBucket = 'deleted';
      return {
        missingId: false,
        id,
        item,
        normRepo,
        rawBranch,
        ownershipInvalid,
        ownershipReason,
        belongsToTargetRepo: !ownershipInvalid && normRepo === targetRepoLower,
        normSt,
        statusBucket,
      };
    }

    // CNB: ownership proven by slug + branch; status normalized via trim().toLowerCase()
    const rawSlug = typeof item?.slug === 'string' ? item.slug.trim() : '';
    const normRepo = rawSlug.toLowerCase();
    const rawBranch = typeof item?.branch === 'string' ? item.branch.trim() : '';
    let ownershipInvalid = false;
    let ownershipReason = '';
    if (!normRepo) {
      ownershipInvalid = true;
      ownershipReason = `missing-slug:${id}`;
    }
    const normSt = typeof item?.status === 'string' ? item.status.trim().toLowerCase() : '';
    let statusBucket = 'unknown';
    if (normSt === 'running') statusBucket = 'running';
    else if (CNB_KNOWN_OFFLINE_STATES.has(normSt)) statusBucket = 'offline';
    else if (CNB_KNOWN_DELETED_STATES.has(normSt)) statusBucket = 'deleted';
    return {
      missingId: false,
      id,
      item,
      normRepo,
      rawBranch,
      ownershipInvalid,
      ownershipReason,
      belongsToTargetRepo: !ownershipInvalid && normRepo === targetRepoLower,
      normSt,
      statusBucket,
    };
  };

  for (let page = 1; page <= pageCap; page += 1) {
    let res;
    try {
      res = isGithub
        ? await githubApi('GET', `/repos/${ghOwner}/${ghName}/codespaces?per_page=${pageSize}&page=${page}`, { callId, vaultScope })
        : await cnbApi('GET', `/workspace/list?slug=${slugQ}${cnbStatusQuery}&page=${page}&page_size=${pageSize}`, { callId, vaultScope });
    } catch (err) {
      if (page === 1) throw err;
      paginationComplete = false;
      paginationReason = 'page-error';
      paginationError = err instanceof Error ? err.message : String(err);
      break;
    }

    if (page === 1) {
      if (res.status === 401 || res.status === 403) {
        throw isGithub
          ? new PluginError(
              'GITHUB_AUTH_FAILED',
              t(`GitHub Codespaces 鉴权失败（HTTP ${res.status}），请${vaultScope ? `更新隔离 Vault「${vaultScope}」中的 PAT` : '执行 gh auth refresh -s codespace 或更新 PAT'}。`, `GitHub Codespaces auth failed (HTTP ${res.status}).`),
            )
          : new PluginError(
              'CNB_AUTH_FAILED',
              t(`CNB 鉴权失败（HTTP ${res.status}），请确认${vaultScope ? `隔离 Vault「${vaultScope}」中的` : '插件设置中的'} CNB_TOKEN 含 account-engage:rw 权限。`, `CNB auth failed (HTTP ${res.status}). Ensure cnb_token includes account-engage:rw.`),
            );
      }
      if (res.status !== 200) {
        throw new PluginError(
          'BACKEND_API_ERROR',
          isGithub
            ? t(`查询 GitHub Codespaces 失败（HTTP ${res.status}）。`, `Failed to list Codespaces (HTTP ${res.status}).`)
            : t(`查询 CNB 云桌面列表失败（HTTP ${res.status}）。`, `Failed to list CNB workspaces (HTTP ${res.status}).`),
        );
      }
    } else if (res.status !== 200) {
      paginationComplete = false;
      paginationReason = 'page-error';
      paginationError = `Page ${page} returned HTTP ${res.status}`;
      break;
    }

    if (res.truncated) {
      paginationComplete = false;
      paginationReason = 'truncated-body';
      paginationError = `Page ${page} response body was truncated`;
      break;
    }

    // Verify business status on EVERY page (rejects HTTP 200 { ok: false, list: [] } / errcode / error / non-zero code!)
    if (isBusinessErrorPayload(res.data)) {
      paginationComplete = false;
      paginationReason = 'business-error';
      const errDetail = String(
        res.data?.error ||
          res.data?.errmsg ||
          res.data?.message ||
          (res.data?.errcode !== undefined && res.data?.errcode !== 0 ? `errcode=${res.data.errcode}` : '') ||
          (res.data?.code !== undefined && res.data?.code !== 0 ? `code=${res.data.code}` : '') ||
          'ok:false',
      );
      paginationError = `Page ${page} returned HTTP 200 business error payload (${errDetail})`;
      break;
    }

    const items = isGithub
      ? (Array.isArray(res.data?.codespaces) ? res.data.codespaces : null)
      : (Array.isArray(res.data?.list) ? res.data.list : null);
    if (!items) {
      paginationComplete = false;
      paginationReason = 'invalid-payload';
      paginationError = `Page ${page} missing expected list array`;
      break;
    }

    // Detect if backend response explicitly indicates filtered/partial status
    if (res.data && typeof res.data === 'object') {
      const respFilter = String(res.data.status_filter ?? res.data.statusFilter ?? '').trim().toLowerCase();
      if (res.data.filtered === true || ((wantAllStatuses || isGithub) && respFilter && respFilter !== 'all')) {
        filtered = true;
        statusCoverageIncomplete = true;
        statusCoverageReason = statusCoverageReason || `backend-filtered-status:${respFilter || 'filtered'}`;
      }
    }

    const rawTotal = isGithub
      ? res.data?.total_count
      : (res.data?.total !== undefined ? res.data.total : res.data?.total_count);
    const pageTotal =
      typeof rawTotal === 'number' && Number.isSafeInteger(rawTotal) && rawTotal >= 0
        ? rawTotal
        : (typeof rawTotal === 'string' && /^\d+$/.test(rawTotal.trim()) ? Number(rawTotal.trim()) : null);
    if (pageTotal !== null) {
      if (reportedTotal === null) {
        reportedTotal = pageTotal;
      } else if (reportedTotal !== pageTotal) {
        paginationComplete = false;
        paginationReason = 'total-mismatch';
        paginationError = `Inconsistent total across pages (${reportedTotal} vs ${pageTotal})`;
      }
    }

    const nextLink = hasNextLinkHeader(res.headers);
    const nextPageHdr = parseNextPageHeader(res.headers);
    if (nextPageHdr !== null && nextPageHdr <= page) {
      paginationComplete = false;
      paginationReason = 'non-advancing-page';
      paginationError = `X-Next-Page (${nextPageHdr}) did not advance past page ${page}`;
      break;
    }
    const bodyPage = Number(res.data?.page);
    if (Number.isInteger(bodyPage) && bodyPage > 0 && bodyPage !== page) {
      paginationComplete = false;
      paginationReason = 'page-mismatch';
      paginationError = `Response page (${bodyPage}) did not match requested page (${page})`;
      break;
    }

    // Validate EVERY raw record BEFORE merging/deduplicating by unique ID (SN / name)!
    let newIdsThisPage = 0;
    for (const item of items) {
      const rec = classifyRawRecord(item);
      if (rec.missingId) {
        paginationComplete = false;
        paginationReason = paginationReason || 'missing-instance-id';
        paginationError = paginationError || `Page ${page} contained an instance without a unique ID`;
        statusCoverageIncomplete = true;
        statusCoverageReason = statusCoverageReason || 'missing-instance-id';
        continue;
      }
      if (rec.ownershipInvalid) {
        statusCoverageIncomplete = true;
        statusCoverageReason = statusCoverageReason || rec.ownershipReason || `missing-ownership:${rec.id}`;
      }
      const existing = recordsById.get(rec.id);
      if (!existing) {
        recordsById.set(rec.id, { ...rec, conflicted: false, conflictReason: '' });
        newIdsThisPage += 1;
      } else {
        // Check for conflicting ownership OR conflicting status across duplicate records for the same SN/name!
        const ownershipConflict =
          existing.normRepo !== rec.normRepo ||
          existing.rawBranch !== rec.rawBranch ||
          existing.ownershipInvalid !== rec.ownershipInvalid;
        const statusConflict = existing.normSt !== rec.normSt || existing.statusBucket !== rec.statusBucket;
        if (ownershipConflict || statusConflict) {
          existing.conflicted = true;
          existing.conflictReason = ownershipConflict
            ? `conflicting-ownership:${rec.id}`
            : `conflicting-status:${rec.id}(${existing.normSt || '<empty>'}!=${rec.normSt || '<empty>'})`;
          statusCoverageIncomplete = true;
          statusCoverageReason = statusCoverageReason || existing.conflictReason;
        }
      }
    }

    // If previous page promised continuation (has_more/X-Next-Page/Link: rel="next") and this page yielded 0 valid new records -> incomplete!
    if (prevPagePromisedNext && newIdsThisPage === 0) {
      paginationComplete = false;
      paginationReason = items.length === 0 ? 'promised-next-empty' : 'duplicate-page';
      paginationError = `Page ${page} returned 0 new valid records after previous page declared continuation`;
      break;
    }

    if (items.length > 0 && newIdsThisPage === 0) {
      paginationComplete = false;
      paginationReason = 'duplicate-page';
      paginationError = `Page ${page} returned only duplicate instance IDs`;
      break;
    }

    const hasMoreTrue = res.data?.has_more === true || res.data?.hasMore === true;
    const hasMoreFalse = res.data?.has_more === false || res.data?.hasMore === false;
    const explicitNext = hasMoreTrue || nextLink || (nextPageHdr !== null && nextPageHdr > page);
    const explicitDone = hasMoreFalse && !nextLink && nextPageHdr === null;
    const needMoreByTotal = reportedTotal !== null && recordsById.size < reportedTotal;
    const fullPageHeuristic = !explicitDone && items.length >= pageSize && (reportedTotal === null || recordsById.size < reportedTotal);
    const shouldContinue = explicitNext || needMoreByTotal || fullPageHeuristic;

    if (!shouldContinue) break;

    if (items.length === 0) {
      paginationComplete = false;
      paginationReason = needMoreByTotal ? 'total-underflow' : 'empty-next-page';
      paginationError = `Page ${page} returned 0 items while more pages/records were indicated`;
      break;
    }
    if (page === pageCap) {
      paginationComplete = false;
      paginationReason = 'max-pages-exceeded';
      paginationError = `Reached max pagination limit (${pageCap} pages) with additional pages remaining`;
      break;
    }
    prevPagePromisedNext = explicitNext;
  }

  // Verify deduplicated total BEFORE branch filtering!
  if (reportedTotal !== null) {
    if (recordsById.size < reportedTotal) {
      paginationComplete = false;
      paginationReason = paginationReason || 'total-underflow';
      paginationError = paginationError || `Deduplicated count (${recordsById.size}) is less than reported total (${reportedTotal})`;
    } else if (recordsById.size > reportedTotal) {
      paginationComplete = false;
      paginationReason = paginationReason || 'total-overflow';
      paginationError = paginationError || `Deduplicated count (${recordsById.size}) exceeds reported total (${reportedTotal})`;
    }
  }

  const allUnique = [];
  const resumableOffline = [];
  const running = [];
  const offlineSns = [];
  const deletedSns = [];
  const unknownStatusSns = [];
  const conflictedSns = [];
  const ownershipInvalidSns = [];
  const unclassifiable = [];

  for (const rec of recordsById.values()) {
    if (rec.conflicted) {
      conflictedSns.push(rec.id);
      statusCoverageIncomplete = true;
      statusCoverageReason = statusCoverageReason || rec.conflictReason || `conflicting-instance:${rec.id}`;
      // NEVER put conflicted SN into `all`, `resumableOffline`, or `running`!
      continue;
    }
    if (rec.ownershipInvalid) {
      ownershipInvalidSns.push(rec.id);
      unclassifiable.push(rec.id);
      statusCoverageIncomplete = true;
      statusCoverageReason = statusCoverageReason || rec.ownershipReason || `missing-ownership:${rec.id}`;
      // NEVER put ownership-invalid SN into `all`, `resumableOffline`, or `running`!
      continue;
    }
    if (!rec.belongsToTargetRepo) continue;
    // GitHub P0-2: ANY entry lacking a valid non-empty git_status.ref (whether Available or Shutdown)
    // is unclassifiable (sets coverageComplete = false) and MUST NEVER enter all/running/resumableOffline!
    if (isGithub && !rec.rawBranch) {
      ownershipInvalidSns.push(rec.id);
      unclassifiable.push(rec.id);
      statusCoverageIncomplete = true;
      statusCoverageReason = statusCoverageReason || `missing-branch:${rec.id}`;
      continue;
    }
    if (wantBranch && rec.rawBranch && rec.rawBranch !== wantBranch) continue;
    if (!isGithub && wantBranch && !rec.rawBranch) {
      ownershipInvalidSns.push(rec.id);
      unclassifiable.push(rec.id);
      statusCoverageIncomplete = true;
      statusCoverageReason = statusCoverageReason || `missing-branch:${rec.id}`;
      continue;
    }

    if (rec.statusBucket === 'unknown') {
      unknownStatusSns.push(rec.id);
      unclassifiable.push(rec.id);
      statusCoverageIncomplete = true;
      statusCoverageReason = statusCoverageReason || `unknown-instance-status:${rec.id}`;
      continue;
    }
    if (rec.statusBucket === 'deleted') {
      deletedSns.push(rec.id);
      continue;
    }
    if (rec.statusBucket === 'offline') {
      offlineSns.push(rec.id);
      allUnique.push(rec.item);
      // Only verified conflict-free, ownership-matching, branch-matching GitHub Shutdown candidates enter resumableOffline!
      if (isGithub && rec.normSt === 'shutdown' && (!wantBranch || (Boolean(rec.rawBranch) && rec.rawBranch === wantBranch))) {
        resumableOffline.push(rec.item);
      }
      continue;
    }
    // rec.statusBucket === 'running'
    allUnique.push(rec.item);
    const item = rec.item;
    if (isGithub) {
      running.push({
        sn: rec.id,
        state: typeof item.state === 'string' ? item.state.trim() : '',
        branch: rec.rawBranch,
        machine: item.machine?.name || '',
        cpus: item.machine?.cpus || null,
        location: item.location || '',
        createTime: item.created_at || '',
        webideUrl: item.web_url || '',
        baseUrl: githubBaseUrl(item, target.port),
        raw: item,
      });
    } else {
      running.push({
        sn: rec.id,
        businessId: item.business_id || '',
        pipelineId: item.pipeline_id || '',
        state: typeof item.status === 'string' ? item.status.trim() : '',
        branch: rec.rawBranch,
        createTime: item.create_time || '',
        baseUrl: cnbBaseUrl(item, target.port),
        raw: item,
      });
    }
  }

  const hasCoverageAnomalies =
    filtered ||
    unknownStatusSns.length > 0 ||
    conflictedSns.length > 0 ||
    ownershipInvalidSns.length > 0 ||
    unclassifiable.length > 0 ||
    statusCoverageIncomplete;
  const coverageComplete = Boolean(
    paginationComplete === true &&
      wantAllStatuses === true &&
      !hasCoverageAnomalies &&
      !paginationReason,
  );
  const offlineCount = offlineSns.length;
  const hasOfflineUnrevoked =
    offlineCount > 0 || unknownStatusSns.length > 0 || conflictedSns.length > 0 || ownershipInvalidSns.length > 0;

  return {
    all: allUnique,
    resumableOffline,
    running,
    offlineCount,
    offlineSns,
    deletedSns,
    unknownStatusSns,
    conflictedSns,
    conflicts: conflictedSns,
    ownershipInvalidSns,
    unclassifiable,
    filtered,
    hasOfflineUnrevoked,
    paginationComplete,
    coverageComplete,
    uniqueCount: recordsById.size,
    ...(reportedTotal !== null ? { totalCount: reportedTotal } : {}),
    ...(paginationReason ? { paginationReason } : {}),
    ...(paginationError ? { paginationError } : {}),
    ...(statusCoverageReason ? { coverageReason: statusCoverageReason } : {}),
  };
}

async function resolveActiveWorkspace(target, callId, { sn = '' } = {}) {
  const { running } = await listRunningWorkspaces(target, callId);
  if (running.length === 0) {
    throw new PluginError(
      'NOT_RUNNING',
      t(`档案「${target.label}」（${target.repo}）当前没有运行中的云桌面，请先调用 clouddive_up 唤醒。`, `No running CloudDive workspace for '${target.label}' (${target.repo}). Call clouddive_up first.`),
    );
  }
  const cleanSn = String(sn || '').trim();
  let active;
  if (cleanSn) {
    active = running.find((w) => w.sn === cleanSn) || null;
    if (!active) {
      throw new PluginError(
        'INSTANCE_NOT_FOUND',
        t(
          `未在档案「${target.label}」的运行中实例里找到 SN=${cleanSn}（当前运行中：${running.map((w) => w.sn).join(', ')}），拒绝落到其他实例。`,
          `Running workspace SN '${cleanSn}' not found for profile '${target.label}' (running: ${running.map((w) => w.sn).join(', ')}); refusing to target another instance.`,
        ),
        { profile: target.id, sn: cleanSn, runningSns: running.map((w) => w.sn) },
      );
    }
  } else {
    active = running.find((w) => w.state === 'Available' || w.businessId) || running[0];
  }
  if (!active.baseUrl) {
    throw new PluginError('NO_GATEWAY_URL', t(`实例 ${active.sn} 尚未分配访问地址，请稍候重试。`, `Workspace ${active.sn} has no gateway URL yet.`));
  }
  return active;
}

async function syncAutoOverlayToGateway(baseUrl, desiredAutoOverlay, currentValue, callId, vaultScope = '') {
  const want = desiredAutoOverlay !== false;
  if (typeof currentValue === 'boolean' && currentValue === want) {
    return { synced: false, alreadyMatched: true, autoOverlay: want };
  }
  try {
    const res = await gatewayApi(baseUrl, 'POST', '/viewer/preferences', {
      body: { autoOverlay: want },
      timeoutMs: 10000,
      callId,
      vaultScope,
    });
    if (res.status === 200 && res.data?.ok) {
      return { synced: true, autoOverlay: Boolean(res.data.autoOverlay) };
    }
    return { synced: false, status: res.status };
  } catch (err) {
    return { synced: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function buildDesiredRuntimeMode(cfg) {
  if (cfg?.hybrid_mode_enabled === false) {
    return {
      hostMode: 'cloud',
      embeddedChat: 'visible',
      compactBar: false,
      chatPersistPolicy: 'default',
      hostCapabilities: { modelInject: false, nativeNotify: false },
    };
  }
  return {
    hostMode: 'hybrid',
    embeddedChat: cfg?.hybrid_embedded_chat === 'visible' ? 'visible' : 'hidden',
    compactBar: cfg?.hybrid_compact_bar !== false,
    chatPersistPolicy: 'memory-only',
    hostCapabilities: { modelInject: true, nativeNotify: true },
  };
}

function extractModeSnapshotFromPayload(payload) {
  const rm = payload?.runtimeMode && typeof payload.runtimeMode === 'object' && !Array.isArray(payload.runtimeMode)
    ? payload.runtimeMode
    : null;
  if (!rm || !isValidModeBootId(rm.modeBootId) || !isValidModeEpoch(rm.modeEpoch)) {
    return null;
  }
  const bootId = rm.modeBootId.trim();
  const epoch = rm.modeEpoch;
  return {
    ok: true,
    modeBootId: bootId,
    modeEpoch: epoch,
    hostMode: rm.hostMode === 'hybrid' ? 'hybrid' : 'cloud',
    chatPersistPolicy: rm.chatPersistPolicy === 'memory-only' ? 'memory-only' : 'default',
    runtimeMode: { ...rm, modeBootId: bootId, modeEpoch: epoch },
    status: 200,
  };
}

async function readRuntimeModeSnapshotFromGateway(baseUrl, { callId, vaultScope = '' } = {}) {
  try {
    const res = await gatewayApi(baseUrl, 'GET', '/runtime/mode', {
      timeoutMs: 10000,
      callId,
      vaultScope,
    });
    if (res.status === 404) {
      return { ok: false, unsupportedImage: true, status: 404, error: 'HTTP 404' };
    }
    if (res.status === 200 && res.data && typeof res.data === 'object' && res.data.ok === true && res.data.runtimeMode && typeof res.data.runtimeMode === 'object') {
      const rm = res.data.runtimeMode;
      const hasVersion = isValidModeBootId(rm.modeBootId) && isValidModeEpoch(rm.modeEpoch);
      if (!hasVersion) {
        return {
          ok: false,
          legacyUnversionedMode: true,
          runtimeMode: rm,
          status: 200,
          error: 'Legacy gateway missing modeBootId/modeEpoch.',
        };
      }
      return {
        ok: true,
        modeBootId: rm.modeBootId.trim(),
        modeEpoch: rm.modeEpoch,
        hostMode: rm.hostMode === 'hybrid' ? 'hybrid' : 'cloud',
        chatPersistPolicy: rm.chatPersistPolicy === 'memory-only' ? 'memory-only' : 'default',
        runtimeMode: rm,
        status: 200,
      };
    }
    return {
      ok: false,
      status: res.status || 0,
      error: res.data?.error || `HTTP ${res.status || 0}`,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function syncRuntimeModeToGateway(
  baseUrl,
  cfg,
  { callId, vaultScope = '', expectedBootId = '', expectedModeEpoch = undefined, expectedHostMode = '' } = {},
) {
  if (!isValidModeBootId(expectedBootId) || !isValidModeEpoch(expectedModeEpoch)) {
    return {
      synced: false,
      refused: true,
      code: 'MODE_VERSION_REQUIRED',
      memoryOnlyLocked: false,
      canInjectHostKey: false,
      error: 'POST /runtime/mode requires valid expectedBootId and expectedModeEpoch preconditions.',
    };
  }
  const desired = buildDesiredRuntimeMode(cfg);
  const body = {
    ...desired,
    expectedBootId: expectedBootId.trim(),
    expectedModeEpoch,
    ...(expectedHostMode === 'cloud' || expectedHostMode === 'hybrid' ? { expectedHostMode } : {}),
  };
  try {
    const res = await gatewayApi(baseUrl, 'POST', '/runtime/mode', {
      body,
      timeoutMs: 12000,
      callId,
      vaultScope,
    });
    if (res.status === 409) {
      const rm = res.data?.runtimeMode && typeof res.data.runtimeMode === 'object' ? res.data.runtimeMode : null;
      return {
        synced: false,
        conflict: true,
        code: res.data?.code || 'MODE_EPOCH_CONFLICT',
        runtimeMode: rm,
        memoryOnlyLocked: rm?.chatPersistPolicy === 'memory-only',
        canInjectHostKey: false,
        status: 409,
        error: res.data?.error || 'MODE_EPOCH_CONFLICT',
      };
    }
    if (
      res.status === 200 &&
      res.data &&
      typeof res.data === 'object' &&
      res.data.ok === true &&
      res.data.runtimeMode &&
      typeof res.data.runtimeMode === 'object'
    ) {
      const rm = res.data.runtimeMode;
      const hasVersion = isValidModeBootId(rm.modeBootId) && isValidModeEpoch(rm.modeEpoch);
      const isHybridMemOnly = rm.hostMode === 'hybrid' && rm.chatPersistPolicy === 'memory-only';
      return {
        synced: true,
        runtimeMode: rm,
        modeBootId: hasVersion ? rm.modeBootId.trim() : '',
        modeEpoch: hasVersion ? rm.modeEpoch : null,
        legacyUnversionedMode: !hasVersion,
        clearedHostManaged: Boolean(res.data.clearedHostManaged),
        memoryOnlyLocked: rm.chatPersistPolicy === 'memory-only',
        // Legacy gateways missing modeBootId/modeEpoch can still open desktop, but MUST NOT receive host-managed AI keys!
        canInjectHostKey: Boolean(hasVersion && isHybridMemOnly),
      };
    }
    return {
      synced: false,
      unsupportedImage: res.status === 404,
      memoryOnlyLocked: false,
      canInjectHostKey: false,
      status: res.status,
      error: res.data?.error || `HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      synced: false,
      memoryOnlyLocked: false,
      canInjectHostKey: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function hasFullHostFenceCapabilities(rm) {
  if (!rm || typeof rm !== 'object') return false;
  const hasScoped = rm.scopedHostKeyFence === true || rm.hostCapabilities?.scopedHostKeyFence === true;
  const hasMonotonic = rm.monotonicRevokeWatermarks === true || rm.hostCapabilities?.monotonicRevokeWatermarks === true;
  return Boolean(hasScoped && hasMonotonic);
}

async function revokeHostManagedChatOnGateway(
  baseUrl,
  { callId, vaultScope = '', revokeFence = null, knownRuntimeMode = null, precheckedModeSnap = null } = {},
) {
  // HARD RULE: Automatic/sync revocation paths MUST NEVER send unfenced { clearHostManaged: true }!
  const parsedFence = parseAndNormalizeRevokeFence(revokeFence);
  if (parsedFence.fenceInvalid || !parsedFence.revokeFence) {
    return {
      ok: false,
      code: 'REVOKE_FENCE_INVALID',
      fenceInvalid: true,
      status: 0,
      error: `REVOKE_FENCE_INVALID: Refusing unfenced clearHostManaged request (reason=${parsedFence.fenceInvalidReason || 'missing-revoke-fence'}).`,
    };
  }
  const cleanFence = parsedFence.revokeFence;

  // Dual capability pre-check: gateway MUST declare BOTH scopedHostKeyFence=true AND monotonicRevokeWatermarks=true!
  // Reuse caller-supplied precheckedModeSnap (from executeLockedInstanceSync's single GET /runtime/mode) when provided so
  // capability pre-check and baseline establishment NEVER issue duplicate GET /runtime/mode requests.
  let supported = hasFullHostFenceCapabilities(knownRuntimeMode);
  let capStatus = 0;
  let checkedRuntimeMode = knownRuntimeMode;
  if (!supported) {
    if (precheckedModeSnap && typeof precheckedModeSnap === 'object') {
      capStatus = precheckedModeSnap.status || 0;
      checkedRuntimeMode = precheckedModeSnap.runtimeMode || null;
      supported = hasFullHostFenceCapabilities(checkedRuntimeMode);
    } else {
      const snap = await readRuntimeModeSnapshotFromGateway(baseUrl, { callId, vaultScope });
      capStatus = snap?.status || 0;
      checkedRuntimeMode = snap?.runtimeMode || null;
      supported = hasFullHostFenceCapabilities(checkedRuntimeMode);
    }
  }
  if (!supported) {
    return {
      ok: false,
      code: 'GATEWAY_FENCE_UNSUPPORTED',
      fenceUnsupported: true,
      status: capStatus,
      error:
        'GATEWAY_FENCE_UNSUPPORTED: Target gateway must declare both scopedHostKeyFence=true and monotonicRevokeWatermarks=true; refusing revocation.',
    };
  }

  const reqBody = { clearApiKey: true, clearHostManaged: true };
  if (cleanFence.mode === 'source-key-gen') {
    reqBody.hostKeySource = cleanFence.hostKeySource;
    reqBody.maxHostKeyGen = cleanFence.maxHostKeyGen;
    if (isStrictNonNegSafeInt(cleanFence.maxSourceInjectSeq)) {
      reqBody.maxSourceInjectSeq = cleanFence.maxSourceInjectSeq;
    }
  } else if (cleanFence.mode === 'disable-seq') {
    reqBody.maxHostInjectSeq = cleanFence.maxHostInjectSeq;
  }

  try {
    const res = await gatewayApi(baseUrl, 'POST', '/chat/config', {
      body: reqBody,
      timeoutMs: 12000,
      callId,
      vaultScope,
    });
    const d = res.data;
    const rmObj = d?.runtimeMode && typeof d.runtimeMode === 'object' && !Array.isArray(d.runtimeMode) ? d.runtimeMode : null;
    const rmConflictsTop = Boolean(
      rmObj &&
        ((rmObj.modeBootId !== undefined &&
          (!isValidModeBootId(rmObj.modeBootId) || (isValidModeBootId(d?.modeBootId) && rmObj.modeBootId.trim() !== d.modeBootId.trim()))) ||
          (rmObj.modeEpoch !== undefined &&
            (!isValidModeEpoch(rmObj.modeEpoch) || (isValidModeEpoch(d?.modeEpoch) && rmObj.modeEpoch !== d.modeEpoch)))),
    );
    const strongReceipt = Boolean(
      res.status === 200 &&
        d &&
        typeof d === 'object' &&
        d.ok === true &&
        typeof d.cleared === 'boolean' &&
        d.persistence?.mode === 'memory' &&
        d.persistence?.persisted === false &&
        isValidModeBootId(d.modeBootId) &&
        isValidModeEpoch(d.modeEpoch) &&
        !rmConflictsTop,
    );
    if (strongReceipt) {
      return {
        ok: true,
        cleared: d.cleared,
        ...(d.staleRevokeIgnored === true ? { staleRevokeIgnored: true } : {}),
        ...(typeof d.reason === 'string' && d.reason ? { reason: d.reason } : {}),
        watermarkRecorded: d.watermarkRecorded === true,
        keyedWatermarkRecorded: d.keyedWatermarkRecorded === true,
        keylessWatermarkRecorded: d.keylessWatermarkRecorded === true,
        injectSeqWatermarkRecorded: d.injectSeqWatermarkRecorded === true,
        ...(d.partialLegacyFence === true ? { partialLegacyFence: true } : {}),
        modeBootId: d.modeBootId.trim(),
        modeEpoch: d.modeEpoch,
        runtimeMode: d.runtimeMode && typeof d.runtimeMode === 'object' ? d.runtimeMode : null,
        persistence: d.persistence,
      };
    }
    const reason =
      res.status === 200
        ? 'Weak revocation receipt: missing ok/cleared/persistence.persisted=false/modeBootId/modeEpoch.'
        : d?.error || `HTTP ${res.status}`;
    return {
      ok: false,
      ...(typeof d?.code === 'string' && d.code ? { code: d.code } : {}),
      weakReceipt: res.status === 200,
      status: res.status,
      error: reason,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function normalizeExpectedObligationsMap(raw) {
  if (!raw) return {};
  const entries = raw instanceof Map ? [...raw.entries()] : typeof raw === 'object' ? Object.entries(raw) : [];
  const out = {};
  for (const [k, v] of entries) {
    const pid = String(k || '').trim();
    if (!pid) continue;
    if (Array.isArray(v)) {
      const list = v
        .filter((o) => o && typeof o.id === 'string' && o.id.trim() && isStrictPosSafeInt(o.gen))
        .map((o) => ({ id: o.id.trim(), gen: o.gen }));
      if (list.length > 0) out[pid] = list;
    } else if (v && typeof v === 'object' && typeof v.id === 'string' && v.id.trim() && isStrictPosSafeInt(v.gen)) {
      out[pid] = [{ id: v.id.trim(), gen: v.gen }];
    }
  }
  return out;
}

function obligationKey(id, gen) {
  return `${String(id || '')}::${String(gen || '')}`;
}

async function revokeHostManagedChatOnRunningProfiles(
  cfg,
  {
    profile = '',
    onlyScope = '',
    onlyProfileIds = null,
    reason = 'revoke-pending',
    expectedObligations = null,
    alreadyPersistedPending = false,
    revokeFence = null,
  } = {},
) {
  let targets = getProfilesUsingAiScope(cfg, { profile, onlyScope });
  if (Array.isArray(onlyProfileIds)) {
    const idSet = new Set(onlyProfileIds.map((s) => String(s || '').trim()).filter(Boolean));
    targets = targets.filter((p) => idSet.has(p.id));
  }
  let activeObsByProfile = normalizeExpectedObligationsMap(expectedObligations);

  // Ensure pending_ai_revocations is durably persisted BEFORE attempting network revocation; propagate KV_WRITE_FAILED!
  if (!alreadyPersistedPending && targets.length > 0) {
    await mutateKvConfig((latestCfg) => {
      const draft = { ...latestCfg };
      const frozenFence = revokeFence || {
        mode: 'disable-seq',
        maxHostInjectSeq: normalizeNonNegInt(latestCfg.host_inject_seq, 0),
      };
      const createdMap = applyPendingRevocationsOnDraft(
        draft,
        targets.map((p) => p.id),
        { scope: onlyScope || 'all', reason, revokeFence: frozenFence },
      );
      activeObsByProfile = normalizeExpectedObligationsMap(createdMap);
      return draft;
    });
  }

  const revokedInstances = [];
  const failedRevocations = [];
  const unrevokedOffline = [];
  const skippedStaleInstances = [];
  const settlementErrors = [];

  const recordSettlementError = (profileId, sn, err) => {
    const code = err instanceof PluginError ? err.code : (err?.code || 'KV_WRITE_FAILED');
    const msg = err instanceof Error ? err.message : String(err);
    settlementErrors.push({ profile: profileId, ...(sn ? { sn } : {}), code, error: msg });
    failedRevocations.push({ profile: profileId, ...(sn ? { sn } : {}), code, error: msg });
  };

  for (const p of targets) {
    const expectedList = activeObsByProfile[p.id] || null;
    try {
      const latestForList = await readKvConfig();
      const curListObs = getProfileObligations(latestForList, p.id);
      const matchingListObs = expectedList
        ? curListObs.filter((ob) => expectedList.some((e) => e.id === ob.id && e.gen === ob.gen))
        : curListObs.filter((ob) => (!onlyScope || onlyScope === 'all' || ob.scope === onlyScope) && isObligationPendingForSn(ob, ''));
      if (expectedList && matchingListObs.length === 0) {
        skippedStaleInstances.push({ profile: p.id, reason: 'stale-obligation-superseded' });
        continue;
      }
      // P0-1: immutable snapshot of obligations that existed BEFORE listRunningWorkspaces!
      const preListEligibleObs = new Set(matchingListObs.map((ob) => `${p.id}:${ob.id}:${ob.gen}`));

      const target = resolveTargetProfile(latestForList, { profile: p.id });
      await assertProfileOutboundAllowed(latestForList, target, { verifyPrivacy: true });
      const vaultScope = getIsolatedVaultScope(target);
      const {
        running,
        offlineSns = [],
        deletedSns = [],
        unknownStatusSns = [],
        conflictedSns = [],
        ownershipInvalidSns = [],
        hasOfflineUnrevoked = false,
        paginationComplete,
        coverageComplete,
        paginationReason,
        paginationError,
        coverageReason,
      } = await listRunningWorkspaces(target, undefined, { includeAllStatuses: true });
      if (paginationComplete !== true) {
        failedRevocations.push({
          profile: p.id,
          error: paginationError || `Incomplete workspace list pagination (${paginationReason || 'incomplete'})`,
        });
      } else if (coverageComplete !== true) {
        failedRevocations.push({
          profile: p.id,
          code: 'INCOMPLETE_STATUS_COVERAGE',
          error: `Incomplete workspace status coverage (${coverageReason || 'coverage-incomplete'})`,
        });
      }
      for (const anomSn of [...unknownStatusSns, ...conflictedSns, ...ownershipInvalidSns]) {
        unrevokedOffline.push({ profile: p.id, sn: anomSn, repo: p.repo, reason: 'coverage-anomaly' });
      }
      if (running.length === 0) {
        // First settle eligible obligations under coverageComplete === true, then summarize unrevokedOffline strictly
        // from actually unsettled obligations / offline instances!
        let attemptedEmptyRunningSettle = false;
        if (paginationComplete === true && coverageComplete === true && deletedSns.length > 0) {
          for (const ob of matchingListObs) {
            if (!preListEligibleObs.has(`${p.id}:${ob.id}:${ob.gen}`)) continue;
            if (ob.fenceInvalid || ob.legacyPartialMissingSourceInjectSeq) continue;
            attemptedEmptyRunningSettle = true;
            try {
              await finalizeObligationInKv(p.id, ob.id, ob.gen, {
                hasOfflineUnrevoked,
                paginationComplete: true,
                coverageComplete: true,
                runningSns: [],
                succeededSns: [],
                offlineSns,
                deletedSns,
                failedCount: 0,
              });
            } catch (kvErr) {
              recordSettlementError(p.id, '', kvErr);
            }
          }
        }
        if (paginationComplete === true) {
          let remainingObsAfterSettle = matchingListObs;
          if (attemptedEmptyRunningSettle) {
            try {
              const postSettleCfg = await readKvConfig();
              const postObs = getProfileObligations(postSettleCfg, p.id);
              remainingObsAfterSettle = expectedList
                ? postObs.filter((ob) => expectedList.some((e) => e.id === ob.id && e.gen === ob.gen))
                : postObs.filter((ob) => !onlyScope || onlyScope === 'all' || ob.scope === onlyScope);
            } catch (kvErr) {
              recordSettlementError(p.id, '', kvErr);
            }
          }
          if (offlineSns.length > 0) {
            for (const offSn of offlineSns) {
              const stillUnrevoked =
                matchingListObs.length === 0 || remainingObsAfterSettle.some((ob) => isObligationPendingForSn(ob, offSn));
              if (stillUnrevoked) {
                unrevokedOffline.push({ profile: p.id, sn: offSn, repo: p.repo, reason: 'offline' });
              }
            }
          }
          // Explicitly report unobserved targeted SNs (e.g. only offline A seen while obligation targets B)
          // without mislabeling A as B or falsely claiming B is offline!
          const seenUnrevForP = new Set(unrevokedOffline.filter((u) => u.profile === p.id && u.sn).map((u) => u.sn));
          let reportedAnyTargetedUnobserved = false;
          for (const ob of remainingObsAfterSettle) {
            if (!ob.allInstances && Array.isArray(ob.targetSns)) {
              for (const tgtSn of ob.targetSns) {
                if (isObligationPendingForSn(ob, tgtSn) && !seenUnrevForP.has(tgtSn) && !offlineSns.includes(tgtSn)) {
                  unrevokedOffline.push({ profile: p.id, sn: tgtSn, repo: p.repo, reason: 'target-unobserved' });
                  seenUnrevForP.add(tgtSn);
                  reportedAnyTargetedUnobserved = true;
                }
              }
            }
          }
          if (
            offlineSns.length === 0 &&
            !reportedAnyTargetedUnobserved &&
            unknownStatusSns.length === 0 &&
            conflictedSns.length === 0 &&
            ownershipInvalidSns.length === 0
          ) {
            const hasUnsettledObligations = remainingObsAfterSettle.length > 0;
            const noTerminalDeletedObserved = matchingListObs.length === 0 && deletedSns.length === 0;
            if (hasUnsettledObligations || noTerminalDeletedObserved) {
              unrevokedOffline.push({ profile: p.id, repo: p.repo, reason: 'offline' });
            }
          }
        }
        continue;
      }

      if (offlineSns.length > 0) {
        for (const offSn of offlineSns) {
          const stillUnrevokedInAny = matchingListObs.some((ob) => isObligationPendingForSn(ob, offSn));
          if (stillUnrevokedInAny) {
            unrevokedOffline.push({ profile: p.id, sn: offSn, repo: p.repo, reason: 'offline' });
          }
        }
      }

      // Track per-obligation (id, gen) succeeded SNs and failure counts independently (NEVER shared across obligations!)
      const perObSucceeded = new Map();
      const perObFailures = new Map();
      const touchedObs = new Map();
      for (const ob of matchingListObs) {
        const k = obligationKey(ob.id, ob.gen);
        touchedObs.set(k, { id: ob.id, gen: ob.gen });
        perObSucceeded.set(k, new Set());
        perObFailures.set(k, 0);
      }

      for (const w of running) {
        if (!w.baseUrl) {
          // P1-A: re-read latest KV inside per-instance lock and ONLY count/record obligations applicable & pending for w.sn!
          const missingLockKey = buildInstanceLockKey(target, w.sn, '');
          await withInstanceLock(missingLockKey, async () => {
            const curCfg = await readKvConfig();
            const curObs = getProfileObligations(curCfg, p.id);
            const applicableForMissing = curObs.filter((ob) => {
              if (expectedList && !expectedList.some((e) => e.id === ob.id && e.gen === ob.gen)) return false;
              if (!expectedList && onlyScope && onlyScope !== 'all' && ob.scope !== onlyScope) return false;
              return isObligationPendingForSn(ob, w.sn);
            });
            if (applicableForMissing.length === 0) {
              skippedStaleInstances.push({ profile: p.id, sn: w.sn, reason: 'already-cleared-or-not-applicable' });
              return;
            }
            failedRevocations.push({ profile: p.id, sn: w.sn, error: 'Missing gateway baseUrl' });
            for (const ob of applicableForMissing) {
              const k = obligationKey(ob.id, ob.gen);
              if (!touchedObs.has(k)) {
                touchedObs.set(k, { id: ob.id, gen: ob.gen });
                perObSucceeded.set(k, new Set());
                perObFailures.set(k, 0);
              }
              perObFailures.set(k, (perObFailures.get(k) || 0) + 1);
              try {
                await recordObligationFailureInKv([{ profile: p.id, obligationId: ob.id, expectedGen: ob.gen, sn: w.sn }]);
              } catch (kvErr) {
                recordSettlementError(p.id, w.sn, kvErr);
              }
            }
          });
          continue;
        }
        const lockKey = buildInstanceLockKey(target, w.sn, w.baseUrl);
        await withInstanceLock(lockKey, async () => {
          const curCfg = await readKvConfig();
          const curObs = getProfileObligations(curCfg, p.id);
          const applicableNow = curObs.filter((ob) => {
            if (expectedList && !expectedList.some((e) => e.id === ob.id && e.gen === ob.gen)) return false;
            if (!expectedList && onlyScope && onlyScope !== 'all' && ob.scope !== onlyScope) return false;
            return isObligationPendingForSn(ob, w.sn);
          });
          if (applicableNow.length === 0) {
            skippedStaleInstances.push({ profile: p.id, sn: w.sn, reason: 'already-cleared-or-superseded' });
            return;
          }

          for (const ob of applicableNow) {
            const k = obligationKey(ob.id, ob.gen);
            if (!touchedObs.has(k)) {
              touchedObs.set(k, { id: ob.id, gen: ob.gen });
              perObSucceeded.set(k, new Set());
              perObFailures.set(k, 0);
            }
            if (ob.fenceInvalid === true) {
              perObFailures.set(k, (perObFailures.get(k) || 0) + 1);
              failedRevocations.push({
                profile: p.id,
                sn: w.sn,
                obligationId: ob.id,
                gen: ob.gen,
                code: 'REVOKE_FENCE_INVALID',
                error: `Pending obligation '${ob.id}' (gen=${ob.gen}) has invalid/missing revokeFence (${ob.fenceInvalidReason || 'invalid'}); refusing unfenced clear.`,
              });
              continue;
            }
            if (ob.legacyPartialMissingSourceInjectSeq === true) {
              // Execute provable keyed portion if not yet done for this SN, but NEVER auto-settle obligation!
              const alreadyKeyed = Array.isArray(ob.keyedClearedSns) && ob.keyedClearedSns.includes(w.sn);
              if (!alreadyKeyed) {
                const rvPartial = await revokeHostManagedChatOnGateway(w.baseUrl, { vaultScope, revokeFence: ob.revokeFence });
                if (rvPartial.ok && rvPartial.keyedWatermarkRecorded === true) {
                  try {
                    await markObligationSnClearedInKv(p.id, ob.id, ob.gen, w.sn, { keyedOnly: true });
                  } catch (kvErr) {
                    recordSettlementError(p.id, w.sn, kvErr);
                  }
                }
              }
              perObFailures.set(k, (perObFailures.get(k) || 0) + 1);
              failedRevocations.push({
                profile: p.id,
                sn: w.sn,
                obligationId: ob.id,
                gen: ob.gen,
                code: 'LEGACY_PARTIAL_FENCE_REQUIRES_RECOVERY',
                error: `Legacy obligation '${ob.id}' (gen=${ob.gen}) lacks maxSourceInjectSeq; keyless portion retained pending explicit recovery.`,
              });
              continue;
            }

            const rv = await revokeHostManagedChatOnGateway(w.baseUrl, { vaultScope, revokeFence: ob.revokeFence });
            if (rv.ok && rv.watermarkRecorded === true) {
              perObSucceeded.get(k).add(w.sn);
              revokedInstances.push({
                profile: p.id,
                sn: w.sn,
                obligationId: ob.id,
                gen: ob.gen,
                cleared: rv.cleared,
                watermarkRecorded: true,
                ...(rv.staleRevokeIgnored ? { staleRevokeIgnored: true, reason: rv.reason } : {}),
                modeBootId: rv.modeBootId,
                modeEpoch: rv.modeEpoch,
              });
              try {
                await markObligationSnClearedInKv(p.id, ob.id, ob.gen, w.sn, { verifiedWatermarkReceipt: true });
              } catch (kvErr) {
                perObFailures.set(k, (perObFailures.get(k) || 0) + 1);
                recordSettlementError(p.id, w.sn, kvErr);
              }
            } else {
              const failCode = rv.ok && rv.watermarkRecorded !== true ? 'WATERMARK_NOT_RECORDED' : (rv.code || 'REVOCATION_FAILED');
              const failErr =
                rv.ok && rv.watermarkRecorded !== true
                  ? 'Revocation response missing watermarkRecorded=true; refusing to settle obligation.'
                  : (rv.error || 'Revocation failed');
              perObFailures.set(k, (perObFailures.get(k) || 0) + 1);
              failedRevocations.push({
                profile: p.id,
                sn: w.sn,
                obligationId: ob.id,
                gen: ob.gen,
                code: failCode,
                error: failErr,
              });
              try {
                await recordObligationFailureInKv([{ profile: p.id, obligationId: ob.id, expectedGen: ob.gen, sn: w.sn }]);
              } catch (kvErr) {
                recordSettlementError(p.id, w.sn, kvErr);
              }
            }
          }
        });
      }

      // Independently finalize EACH touched obligation matching exact (pid, id, gen) ONLY when
      // it existed BEFORE listRunningWorkspaces (preListEligibleObs), coverageComplete === true, and per-ob failures === 0!
      if (paginationComplete === true && coverageComplete === true && running.length > 0) {
        const runningSnList = running.map((w) => w.sn).filter(Boolean);
        for (const [k, meta] of touchedObs.entries()) {
          if (!preListEligibleObs.has(`${p.id}:${meta.id}:${meta.gen}`)) continue;
          const obFailCount = perObFailures.get(k) || 0;
          if (obFailCount > 0) continue;
          try {
            await finalizeObligationInKv(p.id, meta.id, meta.gen, {
              hasOfflineUnrevoked,
              paginationComplete: true,
              coverageComplete: true,
              runningSns: runningSnList,
              succeededSns: [...(perObSucceeded.get(k) || [])],
              offlineSns,
              deletedSns,
              failedCount: obFailCount,
            });
          } catch (kvErr) {
            recordSettlementError(p.id, '', kvErr);
          }
        }
      }
    } catch (err) {
      if (
        err instanceof PluginError &&
        (err.code === 'KV_WRITE_FAILED' ||
          err.code === 'KV_READ_FAILED' ||
          err.code === 'KV_LOCK_FAILED' ||
          err.code === 'KV_WRITE_CONFLICT' ||
          err.code === 'KV_WRITE_OUTCOME_UNKNOWN' ||
          err.code === 'KV_LOCK_QUARANTINED_PUT_UNKNOWN' ||
          err.code === 'KV_CROSS_VM_LOCK_UNAVAILABLE')
      ) {
        recordSettlementError(p.id, '', err);
        continue;
      }
      failedRevocations.push({ profile: p.id, error: err instanceof Error ? err.message : String(err) });
      if (expectedList && expectedList.length > 0) {
        try {
          await recordObligationFailureInKv(
            expectedList.map((e) => ({ profile: p.id, obligationId: e.id, expectedGen: e.gen, sn: '' })),
          );
        } catch (kvErr) {
          recordSettlementError(p.id, '', kvErr);
        }
      }
    }
  }

  return {
    ok: failedRevocations.length === 0 && settlementErrors.length === 0,
    revokedInstances,
    failedRevocations,
    unrevokedOffline,
    ...(settlementErrors.length > 0 ? { settlementErrors } : {}),
    ...(skippedStaleInstances.length > 0 ? { skippedStaleInstances } : {}),
  };
}

function resolveEffectiveAiConfig(cfg, target) {
  const override = sanitizeProfileAiOverride(target?.aiOverride);
  if (override?.mode === 'disabled') {
    return { active: false, reason: 'profile-disabled' };
  }
  if (target?.vaultMode === 'isolated') {
    if (override?.mode === 'isolated-custom' && target?.vaultScope) {
      return {
        active: true,
        source: 'isolated-custom',
        provider: override.provider || DEFAULT_GLOBAL_AI.provider,
        baseUrl: override.baseUrl || '',
        model: override.model || '',
        visionModel: override.visionModel || '',
        injectOnBoot: override.injectOnBoot !== false,
        aiKeyScope: target.vaultScope,
      };
    }
    // Isolated Vault profile MUST NOT silently cross-read global 'default' AI key unless explicitly authorized!
    if (!(override?.mode === 'inherit-global' && override?.allowGlobalInherit === true)) {
      return { active: false, reason: 'isolated-vault-global-inherit-not-authorized' };
    }
  }
  const globalAi = sanitizeGlobalAiConfig(cfg?.global_ai);
  if (!globalAi.enabled) {
    return { active: false, reason: 'global-disabled' };
  }
  return {
    active: true,
    source: 'global',
    provider: globalAi.provider,
    baseUrl: globalAi.baseUrl,
    model: globalAi.model,
    visionModel: globalAi.visionModel,
    injectOnBoot: globalAi.injectOnBoot !== false,
    aiKeyScope: DEFAULT_VAULT_SCOPE,
  };
}

function extractTicketFromViewerResult(ticketRes) {
  if (!ticketRes || typeof ticketRes !== 'object') return '';
  if (typeof ticketRes.ticket === 'string' && ticketRes.ticket.trim()) return ticketRes.ticket.trim();
  const vp = String(ticketRes.viewerPath || ticketRes.viewerUrl || '');
  const m = vp.match(/[?&]ticket=([^&#]+)/);
  return m ? decodeURIComponent(m[1]) : '';
}

async function pushChatConfigToGateway(
  baseUrl,
  cfg,
  target,
  { callId, sn = '', ticket = '', force = false, runtimeModeSync = null } = {},
) {
  // Hard security gate 1: hybrid mode must be enabled
  if (cfg?.hybrid_mode_enabled === false) {
    return { injected: false, skipped: true, reason: 'hybrid-mode-disabled' };
  }
  // Hard security gate 2: NEVER push when this profile/sn still has ANY unsettled pending revocation obligation!
  if (hasPendingAiRevocation(cfg, target?.id, sn)) {
    return {
      injected: false,
      skipped: true,
      refused: true,
      errorCode: 'PENDING_REVOCATION_ACTIVE',
      reason: 'pending-revocation-active',
    };
  }
  const eff = resolveEffectiveAiConfig(cfg, target);
  if (!eff.active) {
    return { injected: false, skipped: true, reason: eff.reason };
  }
  if (!force && !eff.injectOnBoot) {
    return { injected: false, skipped: true, reason: 'inject-on-boot-disabled' };
  }

  // Hard security gate 3: check persisted ai_key_push_gates[aiKeyScope] BEFORE any outbound call!
  const gate = getAiKeyPushGate(cfg, eff.aiKeyScope);
  if (gate.gateCorrupt || gate.pendingClearCorrupt) {
    return {
      injected: false,
      skipped: true,
      refused: true,
      errorCode: 'PENDING_CLEAR_CORRUPT',
      reason: 'pending-clear-corrupt',
      keyScope: eff.aiKeyScope,
    };
  }
  if (eff.provider !== 'cnb' && gate.blocked) {
    return {
      injected: false,
      skipped: true,
      refused: true,
      errorCode: 'CHAT_KEY_PUSH_BLOCKED',
      reason: 'chat-key-push-blocked',
      keyScope: eff.aiKeyScope,
      minKeyGen: gate.minKeyGen,
    };
  }

  if (!cindy.node || typeof cindy.node.request !== 'function') {
    return { injected: false, skipped: true, reason: 'node-worker-unavailable' };
  }

  const vaultScope = getIsolatedVaultScope(target);
  // NEVER call POST /runtime/mode without version preconditions from pushChatConfigToGateway!
  let modeCheck = runtimeModeSync;
  if (!modeCheck) {
    const snap = await readRuntimeModeSnapshotFromGateway(baseUrl, { callId, vaultScope });
    if (snap.ok) {
      const isHybridMemOnly = snap.hostMode === 'hybrid' && snap.chatPersistPolicy === 'memory-only';
      modeCheck = {
        synced: true,
        runtimeMode: snap.runtimeMode,
        modeBootId: snap.modeBootId,
        modeEpoch: snap.modeEpoch,
        legacyUnversionedMode: false,
        memoryOnlyLocked: snap.chatPersistPolicy === 'memory-only',
        canInjectHostKey: isHybridMemOnly,
      };
    } else {
      modeCheck = {
        synced: false,
        unsupportedImage: Boolean(snap.unsupportedImage),
        legacyUnversionedMode: Boolean(snap.legacyUnversionedMode),
        memoryOnlyLocked: false,
        canInjectHostKey: false,
        error: snap.error || 'Failed to read runtime mode version.',
      };
    }
  }
  if (modeCheck?.conflict || modeCheck?.refused) {
    return {
      injected: false,
      skipped: modeCheck?.code === 'MODE_ALREADY_SWITCHED_TO_CLOUD' || modeCheck?.code === 'STALE_HYBRID_INTENT',
      refused: true,
      ...(modeCheck?.conflict ? { conflict: true } : {}),
      errorCode: modeCheck.code || 'MODE_EPOCH_CONFLICT',
      reason: modeCheck.code === 'MODE_ALREADY_SWITCHED_TO_CLOUD'
        ? 'mode-already-switched-to-cloud'
        : modeCheck.code === 'STALE_HYBRID_INTENT'
          ? 'stale-hybrid-intent'
          : 'mode-epoch-conflict',
      error: modeCheck.error || modeCheck.code || 'MODE_EPOCH_CONFLICT',
    };
  }
  if (
    !modeCheck?.synced ||
    !modeCheck?.canInjectHostKey ||
    modeCheck?.runtimeMode?.chatPersistPolicy !== 'memory-only' ||
    !isValidModeBootId(modeCheck?.modeBootId) ||
    !isValidModeEpoch(modeCheck?.modeEpoch)
  ) {
    return {
      injected: false,
      skipped: true,
      refused: true,
      reason: modeCheck?.unsupportedImage
        ? 'legacy-image-no-memory-only-lock'
        : modeCheck?.legacyUnversionedMode
          ? 'legacy-image-no-mode-version'
          : 'runtime-mode-not-memory-only',
      ...(modeCheck?.error ? { detail: modeCheck.error } : {}),
    };
  }

  // Dual capability pre-check BEFORE allocating host_inject_seq or injecting host AI config!
  if (!hasFullHostFenceCapabilities(modeCheck.runtimeMode)) {
    return {
      injected: false,
      skipped: false,
      refused: true,
      errorCode: 'GATEWAY_FENCE_UNSUPPORTED',
      reason: 'gateway-fence-unsupported',
      error:
        'GATEWAY_FENCE_UNSUPPORTED: Target gateway must declare both scopedHostKeyFence=true and monotonicRevokeWatermarks=true before accepting host AI injection.',
    };
  }

  try {
    if (eff.provider !== 'cnb') {
      const keyStatus = await cindy.node.request({
        method: 'vault/chat_key_status',
        params: { scope: eff.aiKeyScope, minKeyGen: gate.minKeyGen },
        timeoutMs: 10000,
      });
      if (!keyStatus?.ok) {
        return {
          injected: false,
          skipped: false,
          refused: true,
          errorCode: keyStatus?.errorCode || 'VAULT_READ_ERROR',
          error: keyStatus?.message || 'Failed to read Vault chat key status.',
          keyScope: eff.aiKeyScope,
        };
      }
      const ks = keyStatus.result || {};
      if (ks.ok === false || ks.unverified === true) {
        return {
          injected: false,
          skipped: false,
          refused: true,
          errorCode: ks.errorCode || 'VAULT_WRITE_UNVERIFIED',
          error: ks.error || 'Vault AI key state is unverified or corrupt.',
          keyScope: eff.aiKeyScope,
        };
      }
      if (ks.blocked === true || ks.errorCode === 'CHAT_KEY_PUSH_BLOCKED') {
        return {
          injected: false,
          skipped: true,
          refused: true,
          errorCode: 'CHAT_KEY_PUSH_BLOCKED',
          reason: 'chat-key-push-blocked',
          keyScope: eff.aiKeyScope,
        };
      }
      if (ks.exists === true && ks.pushable === false) {
        return {
          injected: false,
          skipped: false,
          refused: true,
          errorCode: ks.errorCode || 'CHAT_KEY_ORIGIN_UNVERIFIED',
          error: ks.error || 'Saved AI key requires re-save upgrade before pushing.',
          keyScope: eff.aiKeyScope,
        };
      }
      if (!ks.configured && eff.provider !== 'custom') {
        return { injected: false, skipped: true, reason: 'api-key-not-configured', keyScope: eff.aiKeyScope };
      }
    }

    let viewerTicket = '';
    if (!vaultScope) {
      viewerTicket = String(ticket || '').trim();
      if (!viewerTicket) {
        const minted = await mintViewerTicket(baseUrl, { callId });
        viewerTicket = extractTicketFromViewerResult(minted);
      }
      if (!viewerTicket) {
        return { injected: false, skipped: false, error: 'Failed to obtain viewerTicket for memory chat injection.' };
      }
    }

    // Atomically verify hybrid mode + zero applicable pending obligations + gate invariants inside cross-VM KV lock
    // and increment host_inject_seq BEFORE issuing the injection POST!
    let allocatedInjectSeq = 0;
    let injectGateAborted = null;
    await mutateKvConfig((latestCfg) => {
      if (latestCfg?.hybrid_mode_enabled === false) {
        injectGateAborted = { injected: false, skipped: true, reason: 'hybrid-mode-disabled' };
        return null;
      }
      if (hasPendingAiRevocation(latestCfg, target?.id, sn)) {
        injectGateAborted = {
          injected: false,
          skipped: true,
          refused: true,
          errorCode: 'PENDING_REVOCATION_ACTIVE',
          reason: 'pending-revocation-active',
        };
        return null;
      }
      const latestTarget = (latestCfg.profiles || []).some((p) => p.id === target?.id)
        ? resolveTargetProfile(latestCfg, { profile: target.id })
        : target;
      const latestEff = resolveEffectiveAiConfig(latestCfg, latestTarget);
      if (!latestEff.active || latestEff.aiKeyScope !== eff.aiKeyScope) {
        injectGateAborted = { injected: false, skipped: true, reason: latestEff.reason || 'ai-scope-changed' };
        return null;
      }
      const latestGate = getAiKeyPushGate(latestCfg, eff.aiKeyScope);
      if (eff.provider !== 'cnb' && latestGate.blocked) {
        injectGateAborted = {
          injected: false,
          skipped: true,
          refused: true,
          errorCode: 'CHAT_KEY_PUSH_BLOCKED',
          reason: 'chat-key-push-blocked',
          keyScope: eff.aiKeyScope,
          minKeyGen: latestGate.minKeyGen,
        };
        return null;
      }
      allocatedInjectSeq = safeIncrementCounter(normalizeNonNegInt(latestCfg.host_inject_seq, 0), 'host_inject_seq');
      return { ...latestCfg, host_inject_seq: allocatedInjectSeq };
    });
    if (injectGateAborted) {
      return injectGateAborted;
    }

    const res = await cindy.node.request({
      method: 'vault/push_chat_config',
      params: {
        baseUrl,
        ...(vaultScope ? { vaultScope } : { viewerTicket }),
        aiKeyScope: eff.aiKeyScope,
        hostKeySource: `scope:${eff.aiKeyScope}`,
        hostInjectSeq: allocatedInjectSeq,
        minKeyGen: gate.minKeyGen,
        provider: eff.provider,
        ...(eff.baseUrl ? { modelBaseUrl: eff.baseUrl } : {}),
        ...(eff.model ? { model: eff.model } : {}),
        ...(eff.visionModel ? { visionModel: eff.visionModel } : {}),
        persistMode: 'memory',
        expectedBootId: modeCheck.modeBootId,
        expectedModeEpoch: modeCheck.modeEpoch,
        expectedHostMode: 'hybrid',
      },
      timeoutMs: 20000,
    });
    if (!res?.ok || !res.result?.ok) {
      const errCode = res?.result?.code || res?.errorCode || '';
      return {
        injected: false,
        skipped: false,
        ...(errCode === 'MODE_EPOCH_CONFLICT' || errCode === 'STALE_HOST_INJECT_REJECTED' ? { conflict: true } : {}),
        provider: eff.provider,
        model: eff.model,
        ...(errCode ? { errorCode: errCode } : {}),
        ...(res?.result?.reason ? { reason: res.result.reason } : {}),
        error: res?.result?.error || res?.message || 'Chat config memory injection failed.',
      };
    }
    return {
      injected: true,
      provider: res.result.provider || eff.provider,
      model: res.result.model || eff.model,
      keyScope: res.result.keyScope || eff.aiKeyScope,
      hostKeySource: res.result.hostKeySource || `scope:${eff.aiKeyScope}`,
      hostInjectSeq: allocatedInjectSeq,
      ...(res.result.hostKeyGen !== undefined ? { hostKeyGen: res.result.hostKeyGen } : {}),
      ...(res.result.keyGen ? { keyGen: res.result.keyGen } : {}),
      persistMode: 'memory',
    };
  } catch (err) {
    return {
      injected: false,
      skipped: false,
      ...(err?.code ? { errorCode: err.code } : {}),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// Unified per-instance mutex-serialized pipeline with multi-obligation execution & one-way latch:
//   - Executes ALL applicable pending obligations sequentially (never swallowing later valid obligations!).
//   - Zero unfenced clears: cloud-mode convergence without pending freezes host_inject_seq inside KV lock first.
//   - Tracks continuous expectedEpoch (E -> E+1 -> E+2) with a strict one-way latch writeAndInjectBlocked:
//     missing baseline / invalid or partial obligation / missing watermarkRecorded / failure / staleRevokeIgnored /
//     epoch jump / boot change ALL permanently latch writeAndInjectBlocked = true (never cleared by later success!).
//   - Re-reads KV before mode write or host injection to verify zero remaining applicable obligations!
async function executeLockedInstanceSync(
  target,
  w,
  {
    syncMode = true,
    syncAi = false,
    forceAi = false,
    callId = undefined,
    ticket = '',
    expectedObligations = null,
    expectedBootId = '',
    expectedModeEpoch = undefined,
    expectedHostMode = '',
    startHybridIntentGen = undefined,
    explicitHybridEnable = false,
    initialModeSnap = null,
    baselineMode = null,
    requireBaseline = false,
    overlayTarget = undefined,
  } = {},
) {
  const vaultScope = getIsolatedVaultScope(target);
  const lockKey = buildInstanceLockKey(target, w.sn, w.baseUrl);

  const callerRawBaseline =
    baselineMode && typeof baselineMode === 'object'
      ? baselineMode
      : initialModeSnap && typeof initialModeSnap === 'object'
        ? initialModeSnap
        : null;
  const buildImmutableBaseline = (snap) =>
    snap &&
    snap.ok === true &&
    isValidModeBootId(snap.modeBootId) &&
    isValidModeEpoch(snap.modeEpoch)
      ? Object.freeze({
          modeBootId: snap.modeBootId.trim(),
          modeEpoch: snap.modeEpoch,
          hostMode: snap.hostMode === 'hybrid' ? 'hybrid' : 'cloud',
          chatPersistPolicy: snap.chatPersistPolicy === 'memory-only' ? 'memory-only' : 'default',
          runtimeMode: snap.runtimeMode ? { ...snap.runtimeMode } : null,
        })
      : null;

  return withInstanceLock(lockKey, async () => {
    // 1. Always re-read freshest /kv inside the per-instance lock!
    let latestCfg = await readKvConfig();
    const freshTarget = (latestCfg.profiles || []).some((p) => p.id === target.id)
      ? resolveTargetProfile(latestCfg, { profile: target.id })
      : target;

    let overlayRes = null;
    if (overlayTarget !== undefined) {
      overlayRes = await syncAutoOverlayToGateway(w.baseUrl, latestCfg.auto_overlay !== false, overlayTarget, callId, vaultScope);
    }

    let rawBaseline = callerRawBaseline;
    let immutableBaseline = buildImmutableBaseline(rawBaseline);
    const baselineEstablishedFromCaller = Boolean(callerRawBaseline);
    let expectedEpoch = immutableBaseline ? immutableBaseline.modeEpoch : null;
    let writeAndInjectBlocked = false;
    let blockCode = '';
    let blockError = '';
    let blockIsConflict = false;
    let blockIsRevokeFailed = false;

    // One-way latch: once writeAndInjectBlocked becomes true, subsequent successful obligations MUST NEVER clear it!
    const latchBlock = (code, error, { conflict = false, revokeFailedFlag = false } = {}) => {
      if (!writeAndInjectBlocked) {
        writeAndInjectBlocked = true;
        blockCode = code;
        blockError = error;
        blockIsConflict = conflict;
        blockIsRevokeFailed = revokeFailedFlag;
      } else {
        if (conflict) blockIsConflict = true;
        if (revokeFailedFlag) blockIsRevokeFailed = true;
      }
    };

    const baselineMissingFromCaller = Boolean((requireBaseline || baselineEstablishedFromCaller) && !immutableBaseline);
    if (baselineMissingFromCaller) {
      latchBlock(
        'BASELINE_MODE_MISSING',
        rawBaseline?.error || 'BASELINE_MODE_MISSING: Pre-ticket runtimeMode baseline unavailable; aborting mode write and host injection.',
      );
    }

    let fenceBootId = isValidModeBootId(expectedBootId) ? expectedBootId.trim() : '';
    let fenceModeEpoch = isValidModeEpoch(expectedModeEpoch) ? expectedModeEpoch : undefined;
    let fenceHostMode = expectedHostMode;
    let observedModeSnap = rawBaseline;
    let precheckedModeSnap = null;
    let knownCapabilityRuntimeMode = hasFullHostFenceCapabilities(observedModeSnap?.runtimeMode)
      ? observedModeSnap.runtimeMode
      : null;

    let wantCloud = latestCfg.hybrid_mode_enabled === false;
    let allObs = getProfileObligations(latestCfg, freshTarget.id);
    let applicableObs = allObs.filter((ob) => {
      if (Array.isArray(expectedObligations) && expectedObligations.length > 0) {
        if (!expectedObligations.some((e) => e.id === ob.id && e.gen === ob.gen)) return false;
      }
      return isObligationPendingForSn(ob, w.sn);
    });

    const obligationResults = [];
    const settlementErrors = [];
    let revocationRes = null;
    let revokeFailed = false;
    let anyRevokeAttempted = false;

    const recordInstanceSettlementError = (ob, err) => {
      const code = err instanceof PluginError ? err.code : (err?.code || 'KV_WRITE_FAILED');
      const msg = err instanceof Error ? err.message : String(err);
      settlementErrors.push({
        profile: freshTarget.id,
        sn: w.sn,
        ...(ob?.id ? { obligationId: ob.id } : {}),
        ...(ob?.gen !== undefined ? { gen: ob.gen } : {}),
        code,
        error: msg,
      });
      return { code, msg };
    };

    // Cloud mode without an applicable pending/already-cleared disable-seq obligation:
    // inside cross-VM KV lock verify still cloud, freeze current host_inject_seq, and create a targeted disable-seq obligation!
    if (wantCloud && (syncMode || applicableObs.length === 0)) {
      const hasApplicableDisableSeq = allObs.some(
        (ob) =>
          ob.fenceInvalid !== true &&
          ob.legacyPartialMissingSourceInjectSeq !== true &&
          ob.revokeFence?.mode === 'disable-seq' &&
          isObligationApplicableToSn(ob, w.sn),
      );
      if (!hasApplicableDisableSeq) {
        try {
          const ensured = await ensureCloudDisableObligationInKv(freshTarget.id, w.sn, { reason: 'cloud-converge' });
          if (ensured.abortedNotCloud) {
            latestCfg = await readKvConfig();
            wantCloud = latestCfg.hybrid_mode_enabled === false;
            allObs = getProfileObligations(latestCfg, freshTarget.id);
            applicableObs = allObs.filter((ob) => isObligationPendingForSn(ob, w.sn));
          } else if (ensured.created) {
            applicableObs = [...applicableObs, ensured.created].sort((a, b) => a.gen - b.gen);
          } else if (ensured.existing && !ensured.skipAlreadyCleared && !applicableObs.some((o) => o.id === ensured.existing.id && o.gen === ensured.existing.gen)) {
            applicableObs = [...applicableObs, ensured.existing].sort((a, b) => a.gen - b.gen);
          }
        } catch (kvErr) {
          const { code, msg } = recordInstanceSettlementError(null, kvErr);
          revokeFailed = true;
          latchBlock(code, msg, { revokeFailedFlag: true });
        }
      }
    }

    // 1b. Establish immutableBaseline ONCE before first revocation or mode/AI write for entries that did not pass
    //     a pre-ticket baselineMode (normal sync & preference sync), reusing the exact same GET /runtime/mode response
    //     for dual capability pre-check with zero duplicate requests!
    //     Missing/invalid modeBootId or modeEpoch immediately latches writeAndInjectBlocked = true (BASELINE_MODE_MISSING)
    //     while still permitting independent fenced revocations and independent KV settlement!
    if (!baselineEstablishedFromCaller && !immutableBaseline && (applicableObs.length > 0 || syncMode || syncAi)) {
      const fetchedBaseline = await readRuntimeModeSnapshotFromGateway(w.baseUrl, { callId, vaultScope });
      rawBaseline = fetchedBaseline;
      observedModeSnap = fetchedBaseline;
      precheckedModeSnap = fetchedBaseline;
      if (hasFullHostFenceCapabilities(fetchedBaseline?.runtimeMode)) {
        knownCapabilityRuntimeMode = fetchedBaseline.runtimeMode;
      }
      const frozen = buildImmutableBaseline(fetchedBaseline);
      if (frozen) {
        immutableBaseline = frozen;
        expectedEpoch = immutableBaseline.modeEpoch;
      } else {
        latchBlock(
          'BASELINE_MODE_MISSING',
          fetchedBaseline?.error || 'BASELINE_MODE_MISSING: Runtime mode baseline unavailable; aborting mode write and host injection.',
        );
      }
    }

    // 2. Execute ALL applicable obligations sequentially (invalid/partial/failed/settlement-error obligations latch block
    //    SYNCHRONOUSLY before any KV await and isolate KV errors per obligation, so remaining valid obligations STILL execute!).
    for (const ob of applicableObs) {
      if (ob.fenceInvalid === true) {
        revokeFailed = true;
        const errMsg = `Pending obligation '${ob.id}' (gen=${ob.gen}) has invalid/missing revokeFence (${ob.fenceInvalidReason || 'invalid'}); refusing unfenced clear.`;
        latchBlock('REVOKE_FENCE_INVALID', errMsg, { revokeFailedFlag: true });
        obligationResults.push({
          obligationId: ob.id,
          gen: ob.gen,
          ok: false,
          settled: false,
          code: 'REVOKE_FENCE_INVALID',
          error: errMsg,
        });
        continue;
      }

      if (ob.legacyPartialMissingSourceInjectSeq === true) {
        // Latch block synchronously BEFORE any await because the keyless half is unprovable and requires explicit operator recovery!
        const partialMsg = `Legacy obligation '${ob.id}' (gen=${ob.gen}) lacks maxSourceInjectSeq; keyless portion retained pending explicit recovery.`;
        latchBlock('LEGACY_PARTIAL_FENCE_REQUIRES_RECOVERY', partialMsg, { revokeFailedFlag: true });
        revokeFailed = true;
        const alreadyKeyed = Array.isArray(ob.keyedClearedSns) && ob.keyedClearedSns.includes(w.sn);
        let partialRv = null;
        if (!alreadyKeyed) {
          anyRevokeAttempted = true;
          partialRv = await revokeHostManagedChatOnGateway(w.baseUrl, {
            callId,
            vaultScope,
            revokeFence: ob.revokeFence,
            knownRuntimeMode: knownCapabilityRuntimeMode || observedModeSnap?.runtimeMode || null,
            ...(precheckedModeSnap ? { precheckedModeSnap } : {}),
          });
          if (hasFullHostFenceCapabilities(partialRv.runtimeMode)) {
            knownCapabilityRuntimeMode = partialRv.runtimeMode;
          }
          if (partialRv.runtimeMode && isValidModeBootId(partialRv.runtimeMode.modeBootId) && isValidModeEpoch(partialRv.runtimeMode.modeEpoch)) {
            observedModeSnap = {
              ok: true,
              modeBootId: partialRv.runtimeMode.modeBootId.trim(),
              modeEpoch: partialRv.runtimeMode.modeEpoch,
              hostMode: partialRv.runtimeMode.hostMode === 'hybrid' ? 'hybrid' : 'cloud',
              chatPersistPolicy: partialRv.runtimeMode.chatPersistPolicy === 'memory-only' ? 'memory-only' : 'default',
              runtimeMode: partialRv.runtimeMode,
              status: 200,
            };
          }
          if (partialRv.ok && partialRv.keyedWatermarkRecorded === true) {
            try {
              await markObligationSnClearedInKv(freshTarget.id, ob.id, ob.gen, w.sn, { keyedOnly: true });
            } catch (kvErr) {
              const { code, msg } = recordInstanceSettlementError(ob, kvErr);
              latchBlock(code, msg, { revokeFailedFlag: true });
            }
          }
        }
        obligationResults.push({
          obligationId: ob.id,
          gen: ob.gen,
          ok: false,
          settled: false,
          legacyPartial: true,
          keyedWatermarkRecorded: Boolean(alreadyKeyed || partialRv?.keyedWatermarkRecorded),
          watermarkRecorded: false,
          code: partialRv && !partialRv.ok ? (partialRv.code || 'REVOCATION_FAILED') : 'LEGACY_PARTIAL_FENCE_REQUIRES_RECOVERY',
          error: partialRv && !partialRv.ok ? (partialRv.error || partialMsg) : partialMsg,
        });
        continue;
      }

      // Normal complete fenced obligation
      anyRevokeAttempted = true;
      const rv = await revokeHostManagedChatOnGateway(w.baseUrl, {
        callId,
        vaultScope,
        revokeFence: ob.revokeFence,
        knownRuntimeMode: knownCapabilityRuntimeMode || observedModeSnap?.runtimeMode || null,
        ...(precheckedModeSnap ? { precheckedModeSnap } : {}),
      });

      if (hasFullHostFenceCapabilities(rv.runtimeMode)) {
        knownCapabilityRuntimeMode = rv.runtimeMode;
      }
      if (rv.runtimeMode && isValidModeBootId(rv.runtimeMode.modeBootId) && isValidModeEpoch(rv.runtimeMode.modeEpoch)) {
        observedModeSnap = {
          ok: true,
          modeBootId: rv.runtimeMode.modeBootId.trim(),
          modeEpoch: rv.runtimeMode.modeEpoch,
          hostMode: rv.runtimeMode.hostMode === 'hybrid' ? 'hybrid' : 'cloud',
          chatPersistPolicy: rv.runtimeMode.chatPersistPolicy === 'memory-only' ? 'memory-only' : 'default',
          runtimeMode: rv.runtimeMode,
          status: 200,
        };
      }

      if (!rv.ok) {
        revokeFailed = true;
        const failCode = rv.code === 'GATEWAY_FENCE_UNSUPPORTED' ? 'GATEWAY_FENCE_UNSUPPORTED' : 'REVOCATION_FAILED';
        const failErr = rv.error || failCode;
        latchBlock(failCode, failErr, { revokeFailedFlag: true });
        try {
          await recordObligationFailureInKv([{ profile: freshTarget.id, obligationId: ob.id, expectedGen: ob.gen, sn: w.sn }]);
        } catch (kvErr) {
          const { code, msg } = recordInstanceSettlementError(ob, kvErr);
          latchBlock(code, msg, { revokeFailedFlag: true });
        }
        obligationResults.push({
          obligationId: ob.id,
          gen: ob.gen,
          ok: false,
          settled: false,
          code: failCode,
          error: failErr,
          weakReceipt: Boolean(rv.weakReceipt),
        });
        continue;
      }

      if (rv.watermarkRecorded !== true) {
        // Hard credential: missing or false watermarkRecorded -> synchronously LATCH block before KV await, DO NOT settle!
        revokeFailed = true;
        const wmErr = `Revocation for obligation '${ob.id}' (gen=${ob.gen}) missing watermarkRecorded=true; refusing to settle.`;
        latchBlock('WATERMARK_NOT_RECORDED', wmErr, { revokeFailedFlag: true });
        try {
          await recordObligationFailureInKv([{ profile: freshTarget.id, obligationId: ob.id, expectedGen: ob.gen, sn: w.sn }]);
        } catch (kvErr) {
          const { code, msg } = recordInstanceSettlementError(ob, kvErr);
          latchBlock(code, msg, { revokeFailedFlag: true });
        }
        obligationResults.push({
          obligationId: ob.id,
          gen: ob.gen,
          ok: false,
          settled: false,
          watermarkRecorded: false,
          code: 'WATERMARK_NOT_RECORDED',
          error: wmErr,
        });
        continue;
      }

      if (rv.staleRevokeIgnored === true) {
        // P0-7: SYNCHRONOUSLY LATCH block BEFORE awaiting KV settlement, isolate KV errors per obligation,
        // never count failed KV write as settled, and NEVER abort the loop so later valid obligations still execute!
        latchBlock(
          'MODE_EPOCH_DRIFT_DURING_REVOKE',
          `Revocation returned staleRevokeIgnored=true (reason=${rv.reason || 'stale'}); refusing to proceed with mode write or host injection.`,
          { conflict: true },
        );
        let settledInKv = false;
        let kvSettlementErr = null;
        try {
          await markObligationSnClearedInKv(freshTarget.id, ob.id, ob.gen, w.sn, { verifiedWatermarkReceipt: true });
          settledInKv = true;
        } catch (kvErr) {
          kvSettlementErr = recordInstanceSettlementError(ob, kvErr);
          revokeFailed = true;
          latchBlock(kvSettlementErr.code, kvSettlementErr.msg, { revokeFailedFlag: true });
        }
        if (settledInKv) {
          obligationResults.push({
            obligationId: ob.id,
            gen: ob.gen,
            ok: true,
            settled: true,
            cleared: false,
            staleRevokeIgnored: true,
            watermarkRecorded: true,
            ...(rv.reason ? { reason: rv.reason } : {}),
            modeBootId: rv.modeBootId,
            modeEpoch: rv.modeEpoch,
          });
        } else {
          obligationResults.push({
            obligationId: ob.id,
            gen: ob.gen,
            ok: false,
            settled: false,
            cleared: false,
            staleRevokeIgnored: true,
            watermarkRecorded: true,
            settlementError: true,
            code: kvSettlementErr.code,
            error: kvSettlementErr.msg,
            ...(rv.reason ? { reason: rv.reason } : {}),
            modeBootId: rv.modeBootId,
            modeEpoch: rv.modeEpoch,
          });
        }
        continue;
      }

      // Non-stale with watermarkRecorded === true (covers both cleared: true AND effective no-op cleared: false!):
      // Unconditionally enforce strict continuous +1 continuity against immutableBaseline across ALL entries
      // (opUp, normal sync, preference sync) BEFORE awaiting KV settlement!
      let stepAdvancedFence = false;
      let nextFenceBootId = '';
      let nextFenceModeEpoch = undefined;
      const exactNextStep = Boolean(
        immutableBaseline !== null &&
          expectedEpoch !== null &&
          expectedEpoch < Number.MAX_SAFE_INTEGER &&
          rv.modeBootId === immutableBaseline.modeBootId &&
          rv.modeEpoch === expectedEpoch + 1,
      );
      if (!exactNextStep) {
        if (!immutableBaseline) {
          latchBlock(
            'BASELINE_MODE_MISSING',
            rawBaseline?.error || 'BASELINE_MODE_MISSING: Runtime mode baseline unavailable; aborting mode write and host injection.',
          );
        } else {
          latchBlock(
            'MODE_EPOCH_DRIFT_DURING_REVOKE',
            `Runtime mode drifted during revocation (baseline ${immutableBaseline.modeBootId}@${immutableBaseline.modeEpoch}, expected ${immutableBaseline.modeBootId}@${expectedEpoch !== null ? expectedEpoch + 1 : '?'}, got ${rv.modeBootId}@${rv.modeEpoch}).`,
            { conflict: true },
          );
        }
      } else {
        expectedEpoch += 1;
        stepAdvancedFence = true;
        nextFenceBootId = rv.modeBootId;
        nextFenceModeEpoch = expectedEpoch;
      }

      let settledInKv = false;
      let kvSettlementErr = null;
      try {
        await markObligationSnClearedInKv(freshTarget.id, ob.id, ob.gen, w.sn, { verifiedWatermarkReceipt: true });
        settledInKv = true;
      } catch (kvErr) {
        kvSettlementErr = recordInstanceSettlementError(ob, kvErr);
        revokeFailed = true;
        latchBlock(kvSettlementErr.code, kvSettlementErr.msg, { revokeFailedFlag: true });
      }

      if (settledInKv) {
        if (stepAdvancedFence && !writeAndInjectBlocked) {
          fenceBootId = nextFenceBootId;
          fenceModeEpoch = nextFenceModeEpoch;
          fenceHostMode = '';
        }
        obligationResults.push({
          obligationId: ob.id,
          gen: ob.gen,
          ok: true,
          settled: true,
          cleared: rv.cleared,
          staleRevokeIgnored: false,
          watermarkRecorded: true,
          modeBootId: rv.modeBootId,
          modeEpoch: rv.modeEpoch,
        });
      } else {
        obligationResults.push({
          obligationId: ob.id,
          gen: ob.gen,
          ok: false,
          settled: false,
          cleared: rv.cleared,
          staleRevokeIgnored: false,
          watermarkRecorded: true,
          settlementError: true,
          code: kvSettlementErr.code,
          error: kvSettlementErr.msg,
          modeBootId: rv.modeBootId,
          modeEpoch: rv.modeEpoch,
        });
      }
    }

    if (obligationResults.length > 0) {
      const firstFail = obligationResults.find((r) => !r.ok);
      const lastOk = [...obligationResults].reverse().find((r) => r.ok);
      if (firstFail) {
        revocationRes = {
          ok: false,
          code: firstFail.code || 'REVOCATION_FAILED',
          error: firstFail.error || 'Revocation failed',
          weakReceipt: Boolean(firstFail.weakReceipt),
          obligations: obligationResults,
        };
      } else if (lastOk) {
        revocationRes = {
          ok: true,
          cleared: obligationResults.some((r) => r.cleared === true),
          watermarkRecorded: obligationResults.every((r) => r.watermarkRecorded === true),
          ...(obligationResults.some((r) => r.staleRevokeIgnored === true)
            ? {
                staleRevokeIgnored: true,
                reason: obligationResults.find((r) => r.staleRevokeIgnored === true)?.reason || 'stale',
              }
            : {}),
          modeBootId: lastOk.modeBootId,
          modeEpoch: lastOk.modeEpoch,
          obligations: obligationResults,
        };
      }
    }

    // Re-read latest /kv AFTER all obligations and BEFORE any mode write or host injection!
    // Re-verify zero applicable pending obligations remain in KV!
    // P1-1: Wrap in try/catch so final GET /kv failure synchronously latches writeAndInjectBlocked=true,
    // preserves all previously accumulated per-obligation settlementErrors, appends KV_READ_FAILED, and returns cleanly!
    let postRevokeCfg = latestCfg;
    try {
      postRevokeCfg = await readKvConfig();
      const remainingPendingForSn = getApplicablePendingObligations(postRevokeCfg, freshTarget.id, w.sn);
      if (remainingPendingForSn.length > 0) {
        latchBlock(
          'PENDING_REVOCATION_ACTIVE',
          `Applicable pending revocation obligations (${remainingPendingForSn.map((o) => `${o.id}@${o.gen}`).join(', ')}) still remain in KV before mode write/injection.`,
          { revokeFailedFlag: revokeFailed },
        );
      }
    } catch (kvReadErr) {
      const readErrObj =
        kvReadErr instanceof PluginError && kvReadErr.code
          ? kvReadErr
          : new PluginError('KV_READ_FAILED', kvReadErr instanceof Error ? kvReadErr.message : String(kvReadErr));
      const { code, msg } = recordInstanceSettlementError(null, readErrObj);
      revokeFailed = true;
      latchBlock(code, msg, { revokeFailedFlag: true });
    }

    const effectiveWantCloud = postRevokeCfg.hybrid_mode_enabled === false;
    const latestIntentGen = normalizeNonNegInt(postRevokeCfg.hybrid_intent_gen, 0);
    const hybridIntentStale =
      !effectiveWantCloud &&
      startHybridIntentGen !== undefined &&
      normalizeNonNegInt(startHybridIntentGen, 0) !== latestIntentGen;

    let modeDriftBeforeWrite = false;
    let modeDriftBeforeWriteError = '';

    // Non-revocation path with immutableBaseline:
    //   - When caller supplied a pre-ticket baseline (opUp), re-verify live GET /runtime/mode has NOT drifted.
    //   - When baseline was just established inside this lock (normal/preference sync), reuse it directly with 0 extra GETs.
    if (!anyRevokeAttempted && immutableBaseline && !writeAndInjectBlocked) {
      if (baselineEstablishedFromCaller) {
        const liveModeSnap = await readRuntimeModeSnapshotFromGateway(w.baseUrl, { callId, vaultScope });
        if (!liveModeSnap?.ok) {
          observedModeSnap = liveModeSnap;
          modeDriftBeforeWrite = true;
          modeDriftBeforeWriteError = liveModeSnap?.error || 'Failed to verify live runtime mode against initial baseline.';
        } else if (
          liveModeSnap.modeBootId !== immutableBaseline.modeBootId ||
          liveModeSnap.modeEpoch !== immutableBaseline.modeEpoch
        ) {
          observedModeSnap = liveModeSnap;
          modeDriftBeforeWrite = true;
          modeDriftBeforeWriteError = `Runtime mode drifted before write (baseline ${immutableBaseline.modeBootId}@${immutableBaseline.modeEpoch}, current ${liveModeSnap.modeBootId}@${liveModeSnap.modeEpoch}).`;
        } else {
          observedModeSnap = liveModeSnap;
          if (!isValidModeBootId(fenceBootId)) fenceBootId = immutableBaseline.modeBootId;
          if (!isValidModeEpoch(fenceModeEpoch)) fenceModeEpoch = immutableBaseline.modeEpoch;
        }
      } else {
        if (!isValidModeBootId(fenceBootId)) fenceBootId = immutableBaseline.modeBootId;
        if (!isValidModeEpoch(fenceModeEpoch)) fenceModeEpoch = immutableBaseline.modeEpoch;
      }
    } else if (
      !writeAndInjectBlocked &&
      (syncMode || syncAi) &&
      !observedModeSnap &&
      (!effectiveWantCloud || !isValidModeBootId(fenceBootId) || !isValidModeEpoch(fenceModeEpoch))
    ) {
      observedModeSnap = await readRuntimeModeSnapshotFromGateway(w.baseUrl, { callId, vaultScope });
    }
    if (!writeAndInjectBlocked && !modeDriftBeforeWrite) {
      if (!isValidModeBootId(fenceBootId) && observedModeSnap?.ok) {
        fenceBootId = observedModeSnap.modeBootId;
      }
      if (!isValidModeEpoch(fenceModeEpoch) && observedModeSnap?.ok) {
        fenceModeEpoch = observedModeSnap.modeEpoch;
      }
    }

    const alreadySwitchedToCloudByOther = Boolean(
      !effectiveWantCloud &&
        explicitHybridEnable !== true &&
        observedModeSnap?.ok &&
        observedModeSnap.hostMode === 'cloud' &&
        observedModeSnap.modeEpoch > 0,
    );

    const isLegacyMissingBaseline =
      blockCode === 'BASELINE_MODE_MISSING' &&
      Boolean(rawBaseline?.unsupportedImage || (rawBaseline?.legacyUnversionedMode && !hasFullHostFenceCapabilities(rawBaseline?.runtimeMode)));

    // 3. Mode sync:
    //   - NEVER send POST /runtime/mode if writeAndInjectBlocked is latched!
    //   - ALWAYS carry expectedBootId + expectedModeEpoch!
    let modeRes = null;
    if (syncMode) {
      if (writeAndInjectBlocked) {
        modeRes = {
          synced: false,
          refused: !isLegacyMissingBaseline,
          ...(blockIsConflict ? { conflict: true } : {}),
          ...(blockIsRevokeFailed ? { revocationFailed: true } : {}),
          code: blockCode || 'REVOCATION_FAILED',
          ...(isLegacyMissingBaseline
            ? {
                unsupportedImage: Boolean(rawBaseline?.unsupportedImage),
                legacyUnversionedMode: Boolean(rawBaseline?.legacyUnversionedMode),
              }
            : {}),
          runtimeMode: observedModeSnap?.runtimeMode || null,
          memoryOnlyLocked: blockIsRevokeFailed ? true : observedModeSnap?.chatPersistPolicy === 'memory-only',
          canInjectHostKey: false,
          status: rawBaseline?.status || 0,
          error: blockError || blockCode || 'REVOCATION_FAILED',
        };
      } else if (modeDriftBeforeWrite) {
        modeRes = {
          synced: false,
          conflict: true,
          refused: true,
          code: 'MODE_EPOCH_DRIFT',
          runtimeMode: observedModeSnap?.runtimeMode || null,
          memoryOnlyLocked: observedModeSnap?.chatPersistPolicy === 'memory-only',
          canInjectHostKey: false,
          error: modeDriftBeforeWriteError || 'MODE_EPOCH_DRIFT',
        };
      } else if (hybridIntentStale) {
        modeRes = {
          synced: false,
          refused: true,
          code: 'STALE_HYBRID_INTENT',
          canInjectHostKey: false,
          error: `Stale hybrid sync intent aborted (startHybridIntentGen=${startHybridIntentGen}, current=${latestIntentGen}).`,
        };
      } else if (alreadySwitchedToCloudByOther) {
        modeRes = {
          synced: false,
          refused: true,
          code: 'MODE_ALREADY_SWITCHED_TO_CLOUD',
          runtimeMode: observedModeSnap.runtimeMode,
          memoryOnlyLocked: false,
          canInjectHostKey: false,
          error: 'MODE_ALREADY_SWITCHED_TO_CLOUD',
        };
      } else if (!isValidModeBootId(fenceBootId) || !isValidModeEpoch(fenceModeEpoch)) {
        modeRes = {
          synced: false,
          unsupportedImage: Boolean(observedModeSnap?.unsupportedImage),
          legacyUnversionedMode: Boolean(observedModeSnap?.legacyUnversionedMode),
          memoryOnlyLocked: false,
          canInjectHostKey: false,
          status: observedModeSnap?.status || 0,
          error: observedModeSnap?.error || 'Gateway missing versioned runtime mode snapshot (modeBootId/modeEpoch).',
        };
      } else {
        modeRes = await syncRuntimeModeToGateway(w.baseUrl, postRevokeCfg, {
          callId,
          vaultScope,
          expectedBootId: fenceBootId,
          expectedModeEpoch: fenceModeEpoch,
          expectedHostMode: fenceHostMode,
        });
      }
    } else if (syncAi) {
      if (writeAndInjectBlocked) {
        modeRes = {
          synced: false,
          refused: !isLegacyMissingBaseline,
          ...(blockIsConflict ? { conflict: true } : {}),
          ...(blockIsRevokeFailed ? { revocationFailed: true } : {}),
          code: blockCode || 'REVOCATION_FAILED',
          ...(isLegacyMissingBaseline
            ? {
                unsupportedImage: Boolean(rawBaseline?.unsupportedImage),
                legacyUnversionedMode: Boolean(rawBaseline?.legacyUnversionedMode),
              }
            : {}),
          canInjectHostKey: false,
          error: blockError || blockCode || 'REVOCATION_FAILED',
        };
      } else if (modeDriftBeforeWrite) {
        modeRes = {
          synced: false,
          conflict: true,
          refused: true,
          code: 'MODE_EPOCH_DRIFT',
          canInjectHostKey: false,
          error: modeDriftBeforeWriteError || 'MODE_EPOCH_DRIFT',
        };
      } else if (hybridIntentStale) {
        modeRes = {
          synced: false,
          refused: true,
          code: 'STALE_HYBRID_INTENT',
          canInjectHostKey: false,
          error: `Stale hybrid AI push aborted (startHybridIntentGen=${startHybridIntentGen}, current=${latestIntentGen}).`,
        };
      } else if (alreadySwitchedToCloudByOther) {
        modeRes = {
          synced: false,
          refused: true,
          code: 'MODE_ALREADY_SWITCHED_TO_CLOUD',
          runtimeMode: observedModeSnap.runtimeMode,
          memoryOnlyLocked: false,
          canInjectHostKey: false,
          error: 'MODE_ALREADY_SWITCHED_TO_CLOUD',
        };
      } else if (observedModeSnap?.ok && isValidModeBootId(fenceBootId) && isValidModeEpoch(fenceModeEpoch)) {
        const isHybridMemOnly =
          observedModeSnap.hostMode === 'hybrid' && observedModeSnap.chatPersistPolicy === 'memory-only';
        modeRes = {
          synced: true,
          runtimeMode: { ...observedModeSnap.runtimeMode, modeBootId: fenceBootId, modeEpoch: fenceModeEpoch },
          modeBootId: fenceBootId,
          modeEpoch: fenceModeEpoch,
          legacyUnversionedMode: false,
          memoryOnlyLocked: observedModeSnap.chatPersistPolicy === 'memory-only',
          canInjectHostKey: isHybridMemOnly,
        };
      } else {
        modeRes = {
          synced: false,
          unsupportedImage: Boolean(observedModeSnap?.unsupportedImage),
          legacyUnversionedMode: Boolean(observedModeSnap?.legacyUnversionedMode),
          memoryOnlyLocked: false,
          canInjectHostKey: false,
          error: observedModeSnap?.error || 'Gateway runtime mode version unavailable for AI push.',
        };
      }
    }

    // 4. AI injection (blocked whenever writeAndInjectBlocked is latched or modeRes refused/conflicted!)
    let aiRes = null;
    if (syncAi) {
      if (writeAndInjectBlocked) {
        if (isLegacyMissingBaseline) {
          aiRes = {
            injected: false,
            skipped: true,
            refused: true,
            reason: rawBaseline?.unsupportedImage ? 'legacy-image-no-memory-only-lock' : 'legacy-image-no-mode-version',
            detail: blockError,
          };
        } else {
          aiRes = {
            injected: false,
            skipped: blockCode === 'REVOCATION_FAILED' || blockCode === 'GATEWAY_FENCE_UNSUPPORTED' || blockCode === 'PENDING_REVOCATION_ACTIVE',
            refused: true,
            ...(blockIsConflict ? { conflict: true } : {}),
            errorCode: blockCode || 'REVOCATION_FAILED',
            reason:
              blockCode === 'GATEWAY_FENCE_UNSUPPORTED'
                ? 'gateway-fence-unsupported'
                : blockCode === 'BASELINE_MODE_MISSING'
                  ? 'baseline-mode-missing'
                  : blockCode === 'PENDING_REVOCATION_ACTIVE'
                    ? 'pending-revocation-active'
                    : blockCode === 'WATERMARK_NOT_RECORDED'
                      ? 'watermark-not-recorded'
                      : blockCode === 'REVOKE_FENCE_INVALID'
                        ? 'revoke-fence-invalid'
                        : blockCode === 'LEGACY_PARTIAL_FENCE_REQUIRES_RECOVERY'
                          ? 'legacy-partial-fence'
                          : blockIsConflict
                            ? 'mode-epoch-conflict'
                            : 'revocation-failed',
            error: blockError || blockCode || 'REVOCATION_FAILED',
          };
        }
      } else if (modeRes?.conflict || modeRes?.refused) {
        aiRes = {
          injected: false,
          skipped: modeRes?.code === 'MODE_ALREADY_SWITCHED_TO_CLOUD' || modeRes?.code === 'STALE_HYBRID_INTENT',
          refused: true,
          ...(modeRes?.conflict ? { conflict: true } : {}),
          errorCode: modeRes.code || 'MODE_EPOCH_CONFLICT',
          reason:
            modeRes.code === 'MODE_ALREADY_SWITCHED_TO_CLOUD'
              ? 'mode-already-switched-to-cloud'
              : modeRes.code === 'STALE_HYBRID_INTENT'
                ? 'stale-hybrid-intent'
                : 'mode-epoch-conflict',
          error: modeRes.error || modeRes.code || 'MODE_EPOCH_CONFLICT',
        };
      } else {
        const postCfg = await readKvConfig();
        const postTarget = (postCfg.profiles || []).some((p) => p.id === freshTarget.id)
          ? resolveTargetProfile(postCfg, { profile: freshTarget.id })
          : freshTarget;
        aiRes = await pushChatConfigToGateway(w.baseUrl, postCfg, postTarget, {
          callId,
          sn: w.sn,
          ticket,
          force: forceAi,
          runtimeModeSync: modeRes,
        });
      }
    }

    return {
      latestCfg: postRevokeCfg,
      wantCloud: effectiveWantCloud,
      overlayRes,
      revocationRes,
      obligationResults,
      settlementErrors,
      revokeFailed,
      writeAndInjectBlocked,
      modeRes,
      aiRes,
    };
  });
}

async function syncRunningProfilesHybridAndAi(
  cfg,
  { profile = '', syncMode = true, syncAi = false, forceAi = false, explicitHybridEnable = false } = {},
) {
  const freshInitCfg = await readKvConfig();
  const startHybridIntentGen = normalizeNonNegInt(freshInitCfg.hybrid_intent_gen, 0);
  const list = Array.isArray(freshInitCfg.profiles) ? freshInitCfg.profiles : [];
  const reqProfile = String(profile || '').trim();
  const targets = reqProfile ? list.filter((p) => p.id === reqProfile) : list;
  if (reqProfile && targets.length === 0) {
    throw new PluginError(
      'PROFILE_NOT_FOUND',
      t(`未找到档案「${reqProfile}」，已拒绝静默回退。`, `Profile '${reqProfile}' not found; refusing silent fallback.`),
      { profile: reqProfile },
    );
  }
  const syncedModeProfiles = [];
  const syncedAiProfiles = [];
  const skippedAiProfiles = [];
  const syncedInstances = [];
  const failedInstances = [];
  const skippedInstances = [];
  const revokedInstances = [];
  const failedRevocations = [];
  const unrevokedOffline = [];
  const settlementErrors = [];
  const errors = [];
  let runningCount = 0;

  for (const p of targets) {
    let startObs = getProfileObligations(freshInitCfg, p.id);
    try {
      // P0-1: snapshot obligations that existed strictly BEFORE listRunningWorkspaces into an immutable Set!
      const preListCfg = await readKvConfig();
      startObs = getProfileObligations(preListCfg, p.id);
      const preListEligibleObs = new Set(startObs.map((ob) => `${p.id}:${ob.id}:${ob.gen}`));
      const target = resolveTargetProfile(preListCfg, { profile: p.id });
      await assertProfileOutboundAllowed(preListCfg, target, { verifyPrivacy: true });
      const {
        running,
        offlineSns = [],
        deletedSns = [],
        unknownStatusSns = [],
        conflictedSns = [],
        ownershipInvalidSns = [],
        hasOfflineUnrevoked = false,
        paginationComplete,
        coverageComplete,
        paginationReason,
        paginationError,
        coverageReason,
      } = await listRunningWorkspaces(target, undefined, { includeAllStatuses: true });
      const needRevokeCoverage = freshInitCfg.hybrid_mode_enabled === false || startObs.length > 0;
      if (paginationComplete !== true) {
        const pErr = paginationError || `Incomplete workspace list pagination (${paginationReason || 'incomplete'})`;
        errors.push(`${p.id} (pagination): ${pErr}`);
        failedInstances.push({ profile: p.id, kind: 'pagination', error: pErr });
        failedRevocations.push({ profile: p.id, error: pErr });
        if (syncMode && freshInitCfg.hybrid_mode_enabled === false && startObs.length === 0) {
          try {
            await recordObligationFailureInKv([
              {
                profile: p.id,
                expectedGen: null,
                requireCloudMode: true,
                allInstances: true,
                scope: 'all',
                reason: 'hybrid-off',
              },
            ]);
          } catch (kvErr) {
            const kvMsg = kvErr instanceof Error ? kvErr.message : String(kvErr);
            const kvCode = kvErr instanceof PluginError ? kvErr.code : 'KV_WRITE_FAILED';
            settlementErrors.push({ profile: p.id, code: kvCode, error: kvMsg });
          }
        }
      } else if (coverageComplete !== true && needRevokeCoverage) {
        const cErr = `Incomplete workspace status coverage (${coverageReason || 'coverage-incomplete'})`;
        errors.push(`${p.id} (coverage): ${cErr}`);
        failedInstances.push({ profile: p.id, kind: 'coverage', code: 'INCOMPLETE_STATUS_COVERAGE', error: cErr });
        failedRevocations.push({ profile: p.id, code: 'INCOMPLETE_STATUS_COVERAGE', error: cErr });
      }
      if (needRevokeCoverage) {
        for (const anomSn of [...unknownStatusSns, ...conflictedSns, ...ownershipInvalidSns]) {
          unrevokedOffline.push({ profile: p.id, sn: anomSn, repo: p.repo, reason: 'coverage-anomaly' });
        }
      }
      if (running.length === 0) {
        if (paginationComplete === true) {
          skippedInstances.push({ profile: p.id, reason: 'offline' });
        }
        // P1-1 / P1-2: First settle pre-list eligible obligations under coverageComplete === true via finalizeObligationInKv
        // (even when running.length === 0, e.g. only deleted B), THEN summarize unrevokedOffline strictly from actually
        // unsettled obligations / offline instances so fully settled cloud-mode deleted-B profiles never emit SN-less placeholders!
        let attemptedEmptyRunningSettle = false;
        if (paginationComplete === true && coverageComplete === true && deletedSns.length > 0) {
          for (const ob of startObs) {
            if (!preListEligibleObs.has(`${p.id}:${ob.id}:${ob.gen}`)) continue;
            if (ob.fenceInvalid || ob.legacyPartialMissingSourceInjectSeq) continue;
            attemptedEmptyRunningSettle = true;
            try {
              await finalizeObligationInKv(p.id, ob.id, ob.gen, {
                hasOfflineUnrevoked,
                paginationComplete: true,
                coverageComplete: true,
                runningSns: [],
                succeededSns: [],
                offlineSns,
                deletedSns,
                failedCount: 0,
              });
            } catch (kvErr) {
              const msg = kvErr instanceof Error ? kvErr.message : String(kvErr);
              const code = kvErr instanceof PluginError ? kvErr.code : 'KV_WRITE_FAILED';
              settlementErrors.push({ profile: p.id, code, error: msg });
              errors.push(`${p.id} (settlement): ${msg}`);
              failedInstances.push({ profile: p.id, kind: 'settlement', code, error: msg });
              failedRevocations.push({ profile: p.id, code, error: msg });
            }
          }
        }
        if (paginationComplete === true && ((syncMode && freshInitCfg.hybrid_mode_enabled === false) || startObs.length > 0)) {
          let remainingObsAfterSettle = startObs;
          if (attemptedEmptyRunningSettle) {
            try {
              const postSettleCfg = await readKvConfig();
              remainingObsAfterSettle = getProfileObligations(postSettleCfg, p.id);
            } catch (kvErr) {
              const msg = kvErr instanceof Error ? kvErr.message : String(kvErr);
              const code = kvErr instanceof PluginError ? kvErr.code : 'KV_READ_FAILED';
              settlementErrors.push({ profile: p.id, code, error: msg });
              errors.push(`${p.id} (settlement): ${msg}`);
              failedInstances.push({ profile: p.id, kind: 'settlement', code, error: msg });
              failedRevocations.push({ profile: p.id, code, error: msg });
            }
          }
          if (offlineSns.length > 0) {
            for (const offSn of offlineSns) {
              const stillUnrevoked =
                startObs.length === 0 || remainingObsAfterSettle.some((ob) => isObligationPendingForSn(ob, offSn));
              if (stillUnrevoked) {
                unrevokedOffline.push({ profile: p.id, sn: offSn, repo: p.repo, reason: 'offline' });
              }
            }
          }
          // Explicitly report unobserved targeted SNs (e.g. only offline A seen while obligation targets B)
          // without mislabeling A as B or falsely claiming B is offline!
          const seenUnrevSyncP = new Set(unrevokedOffline.filter((u) => u.profile === p.id && u.sn).map((u) => u.sn));
          let reportedAnyTargetedUnobservedSync = false;
          for (const ob of remainingObsAfterSettle) {
            if (!ob.allInstances && Array.isArray(ob.targetSns)) {
              for (const tgtSn of ob.targetSns) {
                if (isObligationPendingForSn(ob, tgtSn) && !seenUnrevSyncP.has(tgtSn) && !offlineSns.includes(tgtSn)) {
                  unrevokedOffline.push({ profile: p.id, sn: tgtSn, repo: p.repo, reason: 'target-unobserved' });
                  seenUnrevSyncP.add(tgtSn);
                  reportedAnyTargetedUnobservedSync = true;
                }
              }
            }
          }
          if (
            offlineSns.length === 0 &&
            !reportedAnyTargetedUnobservedSync &&
            unknownStatusSns.length === 0 &&
            conflictedSns.length === 0 &&
            ownershipInvalidSns.length === 0
          ) {
            const hasUnsettledObligations = remainingObsAfterSettle.length > 0;
            const noTerminalDeletedObserved = startObs.length === 0 && deletedSns.length === 0;
            if (hasUnsettledObligations || noTerminalDeletedObserved) {
              unrevokedOffline.push({ profile: p.id, repo: p.repo, reason: 'offline' });
            }
          }
        }
        continue;
      }
      if (offlineSns.length > 0 && syncMode && freshInitCfg.hybrid_mode_enabled === false) {
        for (const offSn of offlineSns) {
          const stillUnrevoked = startObs.length === 0 || startObs.some((ob) => isObligationPendingForSn(ob, offSn));
          if (stillUnrevoked) {
            unrevokedOffline.push({ profile: p.id, sn: offSn, repo: p.repo, reason: 'offline' });
          }
        }
      }

      // Per-obligation independent tracking (NEVER share succeededSns across obligations!)
      const perObSucceeded = new Map();
      const perObFailures = new Map();
      const touchedObs = new Map();
      for (const ob of startObs) {
        const k = obligationKey(ob.id, ob.gen);
        touchedObs.set(k, { id: ob.id, gen: ob.gen });
        perObSucceeded.set(k, new Set());
        perObFailures.set(k, 0);
      }

      for (const w of running) {
        if (!w.baseUrl) {
          failedInstances.push({ profile: p.id, sn: w.sn, error: 'Missing gateway baseUrl' });
          // P1-A: inside per-instance lock re-check KV and ONLY count failures for obligations applicable & pending for w.sn!
          const missingLockKey = buildInstanceLockKey(target, w.sn, '');
          await withInstanceLock(missingLockKey, async () => {
            const curCfg = await readKvConfig();
            const applicableForMissing = getProfileObligations(curCfg, p.id).filter((ob) => isObligationPendingForSn(ob, w.sn));
            for (const ob of applicableForMissing) {
              const k = obligationKey(ob.id, ob.gen);
              if (!touchedObs.has(k)) {
                touchedObs.set(k, { id: ob.id, gen: ob.gen });
                perObSucceeded.set(k, new Set());
                perObFailures.set(k, 0);
              }
              perObFailures.set(k, (perObFailures.get(k) || 0) + 1);
            }
            if ((syncMode && curCfg.hybrid_mode_enabled === false) || applicableForMissing.length > 0) {
              failedRevocations.push({ profile: p.id, sn: w.sn, error: 'Missing gateway baseUrl' });
            }
          });
          continue;
        }
        runningCount += 1;
        const step = await executeLockedInstanceSync(target, w, {
          syncMode,
          syncAi,
          forceAi,
          startHybridIntentGen,
          explicitHybridEnable,
        });
        const seenSettlementObKeys = new Set();
        for (const obRes of step.obligationResults || []) {
          const k = obligationKey(obRes.obligationId, obRes.gen);
          if (!touchedObs.has(k)) {
            touchedObs.set(k, { id: obRes.obligationId, gen: obRes.gen });
            perObSucceeded.set(k, new Set());
            perObFailures.set(k, 0);
          }
          if (obRes.ok && obRes.settled) {
            perObSucceeded.get(k).add(w.sn);
            revokedInstances.push({
              profile: p.id,
              sn: w.sn,
              obligationId: obRes.obligationId,
              gen: obRes.gen,
              cleared: obRes.cleared,
              watermarkRecorded: true,
              ...(obRes.staleRevokeIgnored ? { staleRevokeIgnored: true, reason: obRes.reason } : {}),
            });
          } else {
            perObFailures.set(k, (perObFailures.get(k) || 0) + 1);
            if (obRes.settlementError) seenSettlementObKeys.add(k);
            const revErr = obRes.error || 'Revocation failed';
            failedRevocations.push({
              profile: p.id,
              sn: w.sn,
              obligationId: obRes.obligationId,
              gen: obRes.gen,
              ...(obRes.code ? { code: obRes.code } : {}),
              error: revErr,
            });
            errors.push(`${p.id} (${obRes.settlementError ? 'settlement' : 'revoke'}): ${revErr}`);
            failedInstances.push({
              profile: p.id,
              sn: w.sn,
              kind: obRes.settlementError ? 'settlement' : 'revoke',
              ...(obRes.code ? { code: obRes.code } : {}),
              error: revErr,
            });
          }
        }
        for (const se of step.settlementErrors || []) {
          settlementErrors.push(se);
          const seKey = se.obligationId && se.gen !== undefined ? obligationKey(se.obligationId, se.gen) : '';
          if (!seKey || !seenSettlementObKeys.has(seKey)) {
            errors.push(`${p.id} (settlement): ${se.error}`);
            failedInstances.push({
              profile: p.id,
              ...(se.sn ? { sn: se.sn } : {}),
              kind: 'settlement',
              code: se.code,
              error: se.error,
            });
            failedRevocations.push({
              profile: p.id,
              ...(se.sn ? { sn: se.sn } : {}),
              ...(se.obligationId ? { obligationId: se.obligationId } : {}),
              ...(se.gen !== undefined ? { gen: se.gen } : {}),
              code: se.code,
              error: se.error,
            });
          }
        }
        if (syncMode && step.modeRes && !step.modeRes.revocationFailed) {
          if (step.modeRes.synced) {
            if (!syncedModeProfiles.includes(p.id)) syncedModeProfiles.push(p.id);
            syncedInstances.push({ profile: p.id, sn: w.sn, kind: 'mode' });
          } else if (step.modeRes.error) {
            errors.push(`${p.id} (mode): ${step.modeRes.error}`);
            failedInstances.push({
              profile: p.id,
              sn: w.sn,
              kind: 'mode',
              ...(step.modeRes.code ? { code: step.modeRes.code } : {}),
              error: step.modeRes.error,
            });
          }
        }
        if (syncAi && step.aiRes) {
          if (step.aiRes.injected) {
            if (!syncedAiProfiles.includes(p.id)) syncedAiProfiles.push(p.id);
            syncedInstances.push({ profile: p.id, sn: w.sn, kind: 'ai' });
          } else if (step.aiRes.skipped) {
            skippedAiProfiles.push({
              id: p.id,
              sn: w.sn,
              reason: step.aiRes.reason,
              ...(step.aiRes.errorCode ? { errorCode: step.aiRes.errorCode } : {}),
            });
          } else if (step.aiRes.error) {
            errors.push(`${p.id} (ai): ${step.aiRes.error}`);
            failedInstances.push({
              profile: p.id,
              sn: w.sn,
              kind: 'ai',
              ...(step.aiRes.errorCode ? { errorCode: step.aiRes.errorCode } : {}),
              error: step.aiRes.error,
            });
          }
        }
      }

      if (paginationComplete === true && coverageComplete === true && running.length > 0) {
        const runningSnList = running.map((w) => w.sn).filter(Boolean);
        for (const [k, meta] of touchedObs.entries()) {
          // P0-1: NEVER finalize a newly-created obligation using a stale pre-list workspace inventory!
          if (!preListEligibleObs.has(`${p.id}:${meta.id}:${meta.gen}`)) continue;
          const obFailCount = perObFailures.get(k) || 0;
          if (obFailCount > 0) continue;
          try {
            await finalizeObligationInKv(p.id, meta.id, meta.gen, {
              hasOfflineUnrevoked,
              paginationComplete: true,
              coverageComplete: true,
              runningSns: runningSnList,
              succeededSns: [...(perObSucceeded.get(k) || [])],
              offlineSns,
              deletedSns,
              failedCount: obFailCount,
            });
          } catch (kvErr) {
            const msg = kvErr instanceof Error ? kvErr.message : String(kvErr);
            const code = kvErr instanceof PluginError ? kvErr.code : 'KV_WRITE_FAILED';
            settlementErrors.push({ profile: p.id, code, error: msg });
            errors.push(`${p.id} (settlement): ${msg}`);
            failedInstances.push({ profile: p.id, kind: 'settlement', code, error: msg });
            failedRevocations.push({ profile: p.id, code, error: msg });
          }
        }
      }
    } catch (err) {
      if (
        err instanceof PluginError &&
        (err.code === 'KV_WRITE_FAILED' ||
          err.code === 'KV_READ_FAILED' ||
          err.code === 'KV_LOCK_FAILED' ||
          err.code === 'KV_WRITE_CONFLICT' ||
          err.code === 'KV_WRITE_OUTCOME_UNKNOWN' ||
          err.code === 'KV_LOCK_QUARANTINED_PUT_UNKNOWN' ||
          err.code === 'KV_CROSS_VM_LOCK_UNAVAILABLE')
      ) {
        const msg = err.message;
        settlementErrors.push({ profile: p.id, code: err.code, error: msg });
        errors.push(`${p.id} (settlement): ${msg}`);
        failedInstances.push({ profile: p.id, kind: 'settlement', code: err.code, error: msg });
        failedRevocations.push({ profile: p.id, code: err.code, error: msg });
        continue;
      }
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`${p.id}: ${msg}`);
      failedInstances.push({ profile: p.id, error: msg });
      if (syncMode && freshInitCfg.hybrid_mode_enabled === false) {
        failedRevocations.push({ profile: p.id, error: msg });
        try {
          if (startObs.length > 0) {
            await recordObligationFailureInKv(
              startObs.map((obMeta) => ({ profile: p.id, obligationId: obMeta.id, expectedGen: obMeta.gen, sn: '' })),
            );
          } else {
            await recordObligationFailureInKv([
              {
                profile: p.id,
                expectedGen: null,
                requireCloudMode: true,
                allInstances: true,
                scope: 'all',
                reason: 'hybrid-off',
              },
            ]);
          }
        } catch (kvErr) {
          const kvMsg = kvErr instanceof Error ? kvErr.message : String(kvErr);
          const kvCode = kvErr instanceof PluginError ? kvErr.code : 'KV_WRITE_FAILED';
          settlementErrors.push({ profile: p.id, code: kvCode, error: kvMsg });
        }
      }
    }
  }
  return {
    ok: failedInstances.length === 0 && failedRevocations.length === 0 && settlementErrors.length === 0,
    runningCount,
    syncedInstances,
    failedInstances,
    skippedInstances,
    syncedModeProfiles,
    syncedAiProfiles,
    skippedAiProfiles,
    ...(settlementErrors.length > 0 ? { settlementErrors } : {}),
    ...(syncMode && freshInitCfg.hybrid_mode_enabled === false
      ? {
          revocation: {
            ok: failedRevocations.length === 0 && settlementErrors.length === 0,
            revokedInstances,
            failedRevocations,
            unrevokedOffline,
            ...(settlementErrors.length > 0 ? { settlementErrors } : {}),
          },
        }
      : {}),
    errors,
  };
}

// ---------------------------------------------------------------------------
// Statusbar Contribution Updater (native statusbar.trailing button)
// ---------------------------------------------------------------------------

function publishStatusbarContribution(nextSummary = null) {
  if (nextSummary) lastStatusbarSummary = { ...lastStatusbarSummary, ...nextSummary };
  if (!cindy.ui || typeof cindy.ui.updateContribution !== 'function') return Promise.resolve();
  return cindy.ui
    .updateContribution('statusbar-browser', () => {
      if (lastStatusbarSummary.running) {
        const bTag = lastStatusbarSummary.backend === 'github' ? 'GH' : 'CNB';
        return { title: `CloudDive · ${bTag}`, visible: true, disabled: false };
      }
      return { title: 'CloudDive', visible: true, disabled: false };
    })
    .catch(() => {});
}

// ---------------------------------------------------------------------------
// Cards & Progress Helpers
// ---------------------------------------------------------------------------

function sendProgress(callId, progress, total, message) {
  if (!callId) return;
  try {
    cindy.send({ type: 'tool-progress', callId, progress, total, message });
  } catch {}
}

function updateCard(callId, html, height = 220) {
  if (!callId) return;
  try {
    cindy.send({ type: 'card-update', v: 2, callId, html, height });
  } catch {}
}

function formatIdleMinutes(idleMs, timeoutMs) {
  if (!timeoutMs || timeoutMs <= 0) return t('不自动关机', 'Auto-shutdown off');
  const remMin = Math.max(0, Math.round((timeoutMs - (idleMs || 0)) / 60000));
  return t(`剩余约 ${remMin} 分钟自动存档`, `~${remMin}m until auto-save`);
}

function renderProgressCard({ label, repo, backend, stageText, step, totalSteps }) {
  const pct = Math.min(95, Math.max(8, Math.round((step / totalSteps) * 100)));
  return `
<div data-ghost-width="full" style="padding:14px 16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:inherit">
  <div style="display:flex;align-items:center;gap:10px;margin-bottom:10px">
    <span data-ghost-live style="width:10px;height:10px;border-radius:999px;background:#3b82f6;display:inline-block;flex:0 0 auto"></span>
    <div style="font-weight:600;font-size:14px;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
      CloudDive · ${escHtml(label)}
    </div>
    <span style="font-size:11px;padding:2px 8px;border-radius:999px;background:rgba(59,130,246,0.14);color:#2563eb;font-weight:600">
      ${escHtml(backend.toUpperCase())}
    </span>
  </div>
  <div style="font-size:13px;opacity:0.86;margin-bottom:8px">${escHtml(stageText)}</div>
  <div style="height:6px;border-radius:999px;background:rgba(128,128,128,0.18);overflow:hidden">
    <div style="height:100%;width:${pct}%;background:#3b82f6;border-radius:999px"></div>
  </div>
  <div style="font-size:11px;opacity:0.6;margin-top:6px">${escHtml(repo)}</div>
</div>`;
}

function renderDesktopCard({
  callId,
  label,
  repo,
  backend,
  sn,
  resolution,
  cpus,
  displayBackend,
  restoreFailed,
  idleText,
  viewerUrl,
  running = true,
  note = '',
}) {
  const key = encodeURIComponent(callId || 'live');
  const dotColor = !running ? '#94a3b8' : restoreFailed ? '#ef4444' : '#22c55e';
  const statusText = !running
    ? t('已停止并销毁', 'Stopped & destroyed')
    : restoreFailed
      ? t('在线（存档恢复失败 · 请勿强制覆盖）', 'Online (restore failed — do NOT force save)')
      : t('运行中', 'Running');

  const actionsHtml = running
    ? `
      <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:12px">
        <button data-ghost-action="open_viewer:${key}" data-ghost-pending-label="${escHtml(t('打开中…', 'Opening…'))}" data-ghost-task-shortcut="globe" data-ghost-task-shortcut-title="${escHtml(t('打开云桌面', 'Open Desktop'))}" style="padding:6px 12px;border-radius:8px;border:none;background:#1949E7;color:#fff;font-size:12px;font-weight:600;cursor:pointer">
          ${escHtml(t('右侧栏打开云桌面', 'Open in Sidebar'))}
        </button>
        <button data-ghost-action="save:${key}" data-ghost-pending-label="${escHtml(t('存档中…', 'Saving…'))}" style="padding:6px 10px;border-radius:8px;border:1px solid rgba(128,128,128,0.3);background:transparent;color:inherit;font-size:12px;cursor:pointer">
          ${escHtml(t('立即存档', 'Save State'))}
        </button>
        <button data-ghost-action="down:${key}" data-ghost-pending-label="${escHtml(t('关机中…', 'Shutting down…'))}" style="padding:6px 10px;border-radius:8px;border:1px solid rgba(239,68,68,0.45);background:transparent;color:#ef4444;font-size:12px;cursor:pointer">
          ${escHtml(t('存档并关机', 'Save & Shut Down'))}
        </button>
        ${viewerUrl ? `<a href="${escHtml(viewerUrl)}" style="padding:6px 10px;border-radius:8px;border:1px solid rgba(128,128,128,0.25);text-decoration:none;color:inherit;font-size:12px">${escHtml(t('浏览器打开 ↗', 'Browser ↗'))}</a>` : ''}
      </div>`
    : '';

  return `
<div data-ghost-width="full" style="padding:14px 16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:inherit">
  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
    <span ${running ? 'data-ghost-live' : ''} style="width:10px;height:10px;border-radius:999px;background:${dotColor};display:inline-block;flex:0 0 auto"></span>
    <span style="font-weight:600;font-size:14px">CloudDive · ${escHtml(label)}</span>
    <span style="font-size:11px;padding:2px 8px;border-radius:999px;background:rgba(128,128,128,0.14)">${escHtml(backend.toUpperCase())}</span>
    <span style="font-size:12px;opacity:0.8;margin-left:auto">${escHtml(statusText)}</span>
  </div>
  <div style="display:flex;flex-wrap:wrap;gap:12px;margin-top:8px;font-size:12px;opacity:0.82">
    ${resolution ? `<span>📐 ${escHtml(resolution)}</span>` : ''}
    ${cpus ? `<span>⚡ ${escHtml(String(cpus))}c</span>` : ''}
    ${displayBackend ? `<span>🖥 ${escHtml(displayBackend)}</span>` : ''}
    ${idleText ? `<span>⏱ ${escHtml(idleText)}</span>` : ''}
  </div>
  <div style="font-size:11px;opacity:0.6;margin-top:6px">${escHtml(repo)}${sn ? ` · ${escHtml(sn)}` : ''}</div>
  ${note ? `<div style="margin-top:8px;font-size:12px;padding:8px 10px;border-radius:8px;background:rgba(59,130,246,0.1)">${escHtml(note)}</div>` : ''}
  ${actionsHtml}
</div>`;
}

function renderHandoffCard({ callId, label, title, message, url, viewerUrl, state = 'waiting', pageTitle = '' }) {
  const key = encodeURIComponent(callId || 'handoff');
  const waiting = state === 'waiting';
  const dotColor = waiting ? '#f59e0b' : state === 'returned' ? '#22c55e' : '#94a3b8';
  const badge = waiting
    ? t('等待人工操作', 'Waiting for you')
    : state === 'returned'
      ? t('已交还给 AI', 'Returned to Agent')
      : t('等待超时', 'Timed out');

  return `
<div data-ghost-width="full" data-ghost-placement="turn-end" style="padding:14px 16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:inherit">
  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
    <span ${waiting ? 'data-ghost-live' : ''} style="width:10px;height:10px;border-radius:999px;background:${dotColor};display:inline-block;flex:0 0 auto"></span>
    <span style="font-weight:600;font-size:14px">${escHtml(title || t('需要你接管云桌面', 'Action Needed on CloudDive'))}</span>
    <span style="font-size:11px;padding:2px 8px;border-radius:999px;background:rgba(245,158,11,0.16);margin-left:auto">${escHtml(badge)}</span>
  </div>
  <div style="font-size:13px;margin-top:8px;line-height:1.5">${escHtml(message)}</div>
  ${url ? `<div style="font-size:11px;opacity:0.65;margin-top:4px;word-break:break-all">${escHtml(url)}</div>` : ''}
  ${pageTitle && !waiting ? `<div style="font-size:12px;opacity:0.8;margin-top:6px">${escHtml(t('当前页面：', 'Current page: '))}${escHtml(pageTitle)}</div>` : ''}
  ${
    waiting
      ? `<div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:12px">
          <button data-ghost-action="open_viewer:${key}" data-ghost-pending-label="${escHtml(t('正在展开…', 'Opening…'))}" data-ghost-task-shortcut="globe" data-ghost-task-shortcut-title="${escHtml(t('打开云桌面登录', 'Open Desktop Login'))}" style="padding:6px 12px;border-radius:8px;border:none;background:#1949E7;color:#fff;font-size:12px;font-weight:600;cursor:pointer">
            ${escHtml(t('右侧栏打开并操作', 'Open in Sidebar'))}
          </button>
          <button data-ghost-action="return_control:${key}" data-ghost-pending-label="${escHtml(t('正在交还…', 'Returning…'))}" style="padding:6px 12px;border-radius:8px;border:none;background:#16a34a;color:#fff;font-size:12px;font-weight:600;cursor:pointer">
            ${escHtml(t('✓ 已完成 · 交还控制权', '✓ Done · Return to Agent'))}
          </button>
          ${viewerUrl ? `<a href="${escHtml(viewerUrl)}" style="padding:6px 10px;border-radius:8px;border:1px solid rgba(128,128,128,0.25);text-decoration:none;color:inherit;font-size:12px">${escHtml(t('外部浏览器 ↗', 'External ↗'))}</a>` : ''}
        </div>`
      : ''
  }
  <div style="font-size:11px;opacity:0.55;margin-top:8px">CloudDive · ${escHtml(label)}</div>
</div>`;
}

async function mintViewerTicket(baseUrl, { mode, callId, vaultScope = '', deadline = 0 } = {}) {
  assertWithinDeadline(deadline, 'mint_viewer_ticket');
  const res = await gatewayApi(baseUrl, 'POST', '/viewer-ticket', {
    body: {},
    timeoutMs: capTimeoutByDeadline(25000, deadline),
    callId,
    vaultScope,
  });
  if (res.status !== 200 || !res.data?.viewerPath) {
    throw new PluginError('VIEWER_TICKET_FAILED', t(`签发 Viewer 票据失败（HTTP ${res.status}）。`, `Failed to mint viewer ticket (HTTP ${res.status}).`));
  }
  let viewerPath = String(res.data.viewerPath);
  if (mode && ['auto', 'h264', 'jpeg', 'novnc'].includes(mode)) {
    const sep = viewerPath.includes('?') ? '&' : '?';
    viewerPath += `${sep}mode=${encodeURIComponent(mode)}`;
  }
  const cleanBase = assertValidGatewayUrl(baseUrl);
  return {
    ...res.data,
    viewerPath,
    viewerUrl: `${cleanBase}${viewerPath}`,
  };
}

async function openSidebarPreview(viewerUrl, sessionId) {
  if (typeof cindy.preview !== 'function' || !viewerUrl) {
    return { ok: false, skipped: true, errorCode: 'PREVIEW_UNAVAILABLE' };
  }
  try {
    const req = { url: viewerUrl, reuseExisting: true };
    if (sessionId) req.sessionId = sessionId;
    const res = await cindy.preview(req);
    if (!res || !res.ok) {
      return {
        ok: false,
        errorCode: res?.errorCode || 'HOST_NOT_READY',
        message: res?.message || t('当前没有处于台前的任务会话，无法自动展开右侧栏预览。', 'No active foreground task to host sidebar preview.'),
      };
    }
    return res;
  } catch (err) {
    return {
      ok: false,
      errorCode: 'HOST_NOT_READY',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

// ---------------------------------------------------------------------------
// Zero-CLI Owner Discovery, Private Repo Init & Dynamic Spec Sync
// ---------------------------------------------------------------------------

async function mapWithConcurrency(items, limit, workerFn) {
  const list = Array.isArray(items) ? items : [];
  const results = new Array(list.length);
  const maxWorkers = Math.max(1, Math.min(limit || 4, list.length || 1));
  let cursor = 0;
  const runners = [];
  for (let w = 0; w < maxWorkers; w += 1) {
    runners.push(
      (async () => {
        while (cursor < list.length) {
          const idx = cursor;
          cursor += 1;
          results[idx] = await workerFn(list[idx], idx);
        }
      })(),
    );
  }
  await Promise.all(runners);
  return results;
}

const TRUSTED_CLOUDDIVE_IMAGE_RE = /^(?:docker\.cnb\.cool\/yuwen-gueen\/clouddive|ghcr\.io\/yuwengueen\/clouddive)(?::[A-Za-z0-9._-]+)?$/i;
const TRUSTED_CNB_IMPORT_URL_RE = /^https:\/\/cnb\.cool\/([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)\/-\/blob\/([^/\s"'#<>]+)\/([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.ya?ml)$/i;
const ALLOWED_TRUSTED_CNB_ENV_KEYS = new Set([
  'CLOUDDIVE_PORT',
  'CLOUDDIVE_STATE_TAG',
  'CLOUDDIVE_KEEP_SNAPSHOTS',
  'CLOUDDIVE_IDLE_TIMEOUT_MS',
  'CLOUDDIVE_RESOLUTION',
  'CLOUDDIVE_AUTO_OVERLAY',
  'CLOUDDIVE_HIDE_DOCK',
  'CLOUDDIVE_TZ',
  'CLOUDDIVE_LANG',
  'CLOUDDIVE_PROXY',
  'CLOUDDIVE_START_URL',
  'CLOUDDIVE_EPHEMERAL',
  'CLOUDDIVE_LIVE_PROVIDER',
  'CLOUDDIVE_CHAT_PROVIDER',
  'CLOUDDIVE_CHAT_MODEL',
  'CLOUDDIVE_AUTO_RETURN_MS',
  'CLOUDDIVE_IDLE_SHUTDOWN',
  'CLOUDDIVE_LIVE_DEBUG',
  'CLOUDDIVE_AUDIO',
  'CLOUDDIVE_DROP_PRIVILEGES',
  'CLOUDDIVE_DISPLAY_BACKEND',
]);
const ALLOWED_TRUSTED_GITHUB_ENV_KEYS = new Set([
  ...ALLOWED_TRUSTED_CNB_ENV_KEYS,
  'CLOUDDIVE_BACKEND',
  'CLOUDDIVE_CPUS',
  'CLOUDDIVE_GITHUB_MACHINE',
]);

function stripYamlCommentOutsideQuotes(line) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (line[i + 1] === "'") {
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteStrictYamlScalar(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('"')) {
    if (!s.endsWith('"') || s.length < 2) throw new Error('Unterminated double-quoted YAML scalar');
    return JSON.parse(s);
  }
  if (s.startsWith("'")) {
    if (!s.endsWith("'") || s.length < 2) throw new Error('Unterminated single-quoted YAML scalar');
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (/^[|>]/.test(s)) throw new Error('Block scalar (| / >) is forbidden in trusted template');
  if (/^[\[{]/.test(s)) throw new Error('Flow collection ([ / {) is forbidden in trusted template');
  if (/^!/.test(s)) throw new Error('YAML tag (!) is forbidden in trusted template');
  if (/(?:^|\s)[&*]/.test(s)) throw new Error(`Unexpected inline anchor/alias in scalar '${s.slice(0, 40)}'`);
  return s;
}

function parseStrictYamlKeyVal(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) throw new Error('Empty YAML entry');
  let key = '';
  let rest = '';
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const q = trimmed[0];
    let i = 1;
    let esc = false;
    let end = -1;
    for (; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (q === '"') {
        if (esc) { esc = false; continue; }
        if (ch === '\\') { esc = true; continue; }
        if (ch === '"') { end = i; break; }
      } else if (ch === "'") {
        if (trimmed[i + 1] === "'") { i += 1; continue; }
        end = i;
        break;
      }
    }
    if (end < 0) throw new Error('Unterminated quoted YAML key');
    key = unquoteStrictYamlScalar(trimmed.slice(0, end + 1));
    const after = trimmed.slice(end + 1);
    const cm = /^\s*:(?:\s+(.*)|\s*)$/.exec(after);
    if (!cm) throw new Error('Expected colon after quoted YAML key');
    rest = (cm[1] || '').trim();
  } else {
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) throw new Error(`Expected mapping key:value near '${trimmed.slice(0, 40)}'`);
    const afterChar = trimmed[colonIdx + 1];
    if (afterChar !== undefined && afterChar !== ' ' && afterChar !== '\t') {
      throw new Error(`Invalid key separator near '${trimmed.slice(0, 40)}'`);
    }
    key = trimmed.slice(0, colonIdx).trim();
    rest = trimmed.slice(colonIdx + 1).trim();
  }
  if (!key) throw new Error('Empty YAML mapping key');
  if (key === '<<') throw new Error('YAML merge key (<<) is forbidden');
  return { key, rest };
}

const YAML_ALIAS_SYM = Symbol('clouddive.yamlAlias');

function makeYamlAliasToken(name) {
  return Object.freeze({ [YAML_ALIAS_SYM]: name });
}

function getYamlAliasName(val) {
  return val && typeof val === 'object' && typeof val[YAML_ALIAS_SYM] === 'string' ? val[YAML_ALIAS_SYM] : '';
}

function parseStrictTrustedYaml(rawYml) {
  const raw = String(rawYml || '');
  if (!raw.trim()) throw new Error('YAML_EMPTY');
  if (raw.includes('\0')) throw new Error('YAML_NUL_BYTE');
  const lines = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const stripped = stripYamlCommentOutsideQuotes(rawLine);
    if (!stripped.trim()) continue;
    const leadMatch = /^([ \t]*)/.exec(stripped);
    const lead = leadMatch ? leadMatch[1] : '';
    if (lead.includes('\t')) throw new Error('YAML_TAB_INDENT_FORBIDDEN');
    const content = stripped.slice(lead.length).trimEnd();
    if (content === '---' || content === '...') throw new Error('YAML_DOC_MARKER_FORBIDDEN');
    lines.push({ indent: lead.length, text: content });
  }
  if (lines.length === 0) throw new Error('YAML_EMPTY');

  const anchors = [];
  const aliases = [];

  const parseValueExpr = (rest, parentIndent, idxRef, pathStr) => {
    if (!rest) {
      if (idxRef.i >= lines.length) return '';
      const next = lines[idxRef.i];
      if (next.indent > parentIndent || (next.indent === parentIndent && next.text.startsWith('-'))) {
        return parseBlock(idxRef, next.indent, pathStr);
      }
      return '';
    }
    const anchorM = /^&([A-Za-z0-9_-]+)$/.exec(rest);
    if (anchorM) {
      anchors.push({ name: anchorM[1], path: pathStr });
      if (idxRef.i >= lines.length) throw new Error('YAML_ANCHOR_MISSING_VALUE');
      const next = lines[idxRef.i];
      if (next.indent > parentIndent || (next.indent === parentIndent && next.text.startsWith('-'))) {
        return parseBlock(idxRef, next.indent, pathStr);
      }
      throw new Error('YAML_ANCHOR_MISSING_BLOCK');
    }
    const aliasM = /^\*([A-Za-z0-9_-]+)$/.exec(rest);
    if (aliasM) {
      aliases.push({ name: aliasM[1], path: pathStr });
      return makeYamlAliasToken(aliasM[1]);
    }
    return unquoteStrictYamlScalar(rest);
  };

  const parseMapping = (idxRef, baseIndent, pathStr, initialPair = null) => {
    const obj = Object.create(null);
    const addEntry = (key, val) => {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        throw new Error('DUPLICATE_YAML_KEY');
      }
      obj[key] = val;
    };
    if (initialPair) {
      const childPath = pathStr ? `${pathStr}.${initialPair.key}` : initialPair.key;
      const val = parseValueExpr(initialPair.rest, baseIndent, idxRef, childPath);
      addEntry(initialPair.key, val);
    }
    while (idxRef.i < lines.length) {
      const ln = lines[idxRef.i];
      if (ln.indent < baseIndent) break;
      if (ln.indent > baseIndent) throw new Error('YAML_UNEXPECTED_INDENT');
      if (ln.text === '-' || ln.text.startsWith('- ')) break;
      idxRef.i += 1;
      const { key, rest } = parseStrictYamlKeyVal(ln.text);
      const childPath = pathStr ? `${pathStr}.${key}` : key;
      const val = parseValueExpr(rest, baseIndent, idxRef, childPath);
      addEntry(key, val);
    }
    return obj;
  };

  const parseSequence = (idxRef, baseIndent, pathStr) => {
    const arr = [];
    while (idxRef.i < lines.length) {
      const ln = lines[idxRef.i];
      if (ln.indent < baseIndent) break;
      if (ln.indent > baseIndent) throw new Error('YAML_UNEXPECTED_INDENT');
      if (!(ln.text === '-' || ln.text.startsWith('- '))) break;
      const itemIdx = arr.length;
      const itemPath = `${pathStr}[${itemIdx}]`;
      idxRef.i += 1;
      const afterDash = ln.text.length > 1 ? ln.text.slice(2).trimStart() : '';
      if (!afterDash) {
        if (idxRef.i >= lines.length || lines[idxRef.i].indent <= baseIndent) {
          throw new Error('YAML_EMPTY_SEQ_ITEM');
        }
        arr.push(parseBlock(idxRef, lines[idxRef.i].indent, itemPath));
      } else if (/^["']?[^"':]+["']?\s*:(?:\s+.*|\s*)$/.test(afterDash) && !/^https?:\/\//i.test(afterDash)) {
        const inlineIndent = ln.indent + 2;
        const pair = parseStrictYamlKeyVal(afterDash);
        arr.push(parseMapping(idxRef, inlineIndent, itemPath, pair));
      } else {
        const val = parseValueExpr(afterDash, ln.indent + 2, idxRef, itemPath);
        arr.push(val);
      }
    }
    return arr;
  };

  const parseBlock = (idxRef, baseIndent, pathStr) => {
    const first = lines[idxRef.i];
    if (!first) return null;
    if (first.text === '-' || first.text.startsWith('- ')) {
      return parseSequence(idxRef, baseIndent, pathStr);
    }
    return parseMapping(idxRef, baseIndent, pathStr);
  };

  const idxRef = { i: 0 };
  if (lines[0].indent !== 0) throw new Error('YAML_ROOT_INDENT');
  const root = parseBlock(idxRef, 0, '');
  if (idxRef.i !== lines.length) throw new Error('YAML_TRAILING_CONTENT');
  return { root, anchors, aliases };
}

function mapYamlParseReasonCode(err) {
  const m = String(err instanceof Error ? err.message : err || '');
  if (/merge key|<<|YAML_MERGE/i.test(m)) return 'YAML_MERGE_KEY_FORBIDDEN';
  if (/DUPLICATE_YAML_KEY|duplicate/i.test(m)) return 'DUPLICATE_YAML_KEY';
  if (/anchor|alias/i.test(m)) return 'DISALLOWED_YAML_ANCHOR_OR_ALIAS';
  if (/flow collection/i.test(m)) return 'YAML_FLOW_COLLECTION_FORBIDDEN';
  if (/YAML_DOC_MARKER/i.test(m)) return 'YAML_DOC_MARKER_FORBIDDEN';
  return 'YAML_PARSE_ERROR';
}

function validateTrustedCnbTemplate(rawYml) {
  // P1-2: ALWAYS return fixed safe reason codes ONLY — NEVER interpolate private repo scripts, URLs, or keys!
  const fail = (reasonCode) => ({ trusted: false, variant: 'untrusted', reason: reasonCode });
  let parsed;
  try {
    parsed = parseStrictTrustedYaml(rawYml);
  } catch (err) {
    return fail(mapYamlParseReasonCode(err));
  }
  const { root, anchors, aliases } = parsed;
  if (!root || typeof root !== 'object' || Array.isArray(root)) {
    return fail('YAML_ROOT_NOT_MAPPING');
  }

  // 1. Validate exact anchor & alias allowlist, positions, and reference counts directly from parser records
  const anchorByName = new Map();
  for (const a of anchors) {
    if (anchorByName.has(a.name)) return fail('DUPLICATE_YAML_ANCHOR');
    if (a.name === 'clouddive_imports') {
      if (a.path !== '$.vscode[0].imports') return fail('DISALLOWED_YAML_ANCHOR_PATH');
    } else if (a.name === 'clouddive_preview_pipeline') {
      if (a.path !== 'main.web_trigger_clouddive_preview') return fail('DISALLOWED_YAML_ANCHOR_PATH');
    } else if (a.name === 'clouddive_full_pipeline') {
      if (a.path !== 'main.web_trigger_clouddive_full') return fail('DISALLOWED_YAML_ANCHOR_PATH');
    } else {
      return fail('DISALLOWED_YAML_ANCHOR');
    }
    anchorByName.set(a.name, a.path);
  }
  const aliasCounts = new Map();
  const aliasByPath = new Map();
  for (const al of aliases) {
    if (!anchorByName.has(al.name)) return fail('UNDEFINED_YAML_ALIAS');
    if (al.name === 'clouddive_imports') {
      if (al.path !== 'main.web_trigger_clouddive_preview[0].imports' && al.path !== 'main.web_trigger_clouddive_full[0].imports') {
        return fail('DISALLOWED_YAML_ALIAS_PATH');
      }
    } else if (al.name === 'clouddive_preview_pipeline') {
      if (al.path !== 'main.api_trigger_clouddive_preview') return fail('DISALLOWED_YAML_ALIAS_PATH');
    } else if (al.name === 'clouddive_full_pipeline') {
      if (al.path !== 'main.api_trigger_clouddive_full') return fail('DISALLOWED_YAML_ALIAS_PATH');
    } else {
      return fail('DISALLOWED_YAML_ALIAS');
    }
    aliasCounts.set(al.name, (aliasCounts.get(al.name) || 0) + 1);
    aliasByPath.set(al.path, al.name);
  }
  if ((aliasCounts.get('clouddive_imports') || 0) > 2) return fail('DISALLOWED_YAML_ALIAS_COUNT');
  if (anchorByName.has('clouddive_preview_pipeline') && aliasCounts.get('clouddive_preview_pipeline') !== 1) {
    return fail('DISALLOWED_YAML_ALIAS_COUNT');
  }
  if (anchorByName.has('clouddive_full_pipeline') && aliasCounts.get('clouddive_full_pipeline') !== 1) {
    return fail('DISALLOWED_YAML_ALIAS_COUNT');
  }

  // 2. Top-level keys strictly subset of ['$', 'main']
  const topKeys = Object.keys(root);
  if (!topKeys.includes('$')) return fail('MISSING_VSCODE_SECTION');
  for (const k of topKeys) {
    if (k !== '$' && k !== 'main') return fail('DISALLOWED_TOP_LEVEL_KEY');
  }

  const assertAllowedKeys = (obj, allowed) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return 'INVALID_MAPPING_STRUCTURE';
    for (const k of Object.keys(obj)) {
      if (!allowed.includes(k)) return 'DISALLOWED_YAML_KEY';
    }
    return '';
  };

  const validateEnvMap = (envObj) => {
    if (envObj === undefined) return '';
    if (!envObj || typeof envObj !== 'object' || Array.isArray(envObj)) return 'INVALID_ENV_MAPPING';
    for (const [k, v] of Object.entries(envObj)) {
      if (!ALLOWED_TRUSTED_CNB_ENV_KEYS.has(k)) return 'UNTRUSTED_ENV_KEY';
      if (typeof v !== 'string') return 'INVALID_ENV_VALUE';
    }
    return '';
  };

  const validateRunner = (runnerObj, { allowVar = false } = {}) => {
    if (runnerObj === undefined) return '';
    const ke = assertAllowedKeys(runnerObj, ['cpus']);
    if (ke) return ke;
    const rawCpus = String(runnerObj.cpus ?? '').trim();
    if (allowVar && rawCpus === '$CLOUDDIVE_RUNNER_CPUS') return '';
    const n = Number(rawCpus);
    if (!Number.isInteger(n) || n < 1 || n > 128) return 'INVALID_RUNNER_CPUS';
    return '';
  };

  const validateSingleScriptStage = (arr, expectedScript, { allowGoStage = false } = {}) => {
    if (!Array.isArray(arr) || arr.length === 0) return 'MISSING_STAGE';
    const maxLen = allowGoStage ? 2 : 1;
    if (arr.length > maxLen) return 'EXTRA_STAGE_FORBIDDEN';
    const s0 = arr[0];
    const ke0 = assertAllowedKeys(s0, ['name', 'script']);
    if (ke0) return ke0;
    if (String(s0.script || '').trim() !== expectedScript) {
      return 'UNTRUSTED_STAGE_SCRIPT';
    }
    if (arr.length === 2) {
      const s1 = arr[1];
      const ke1 = assertAllowedKeys(s1, ['name', 'type']);
      if (ke1) return ke1;
      if (String(s1.type || '').trim() !== 'vscode:go') {
        return 'UNTRUSTED_STAGE_TYPE';
      }
    }
    return '';
  };

  const validateVscodeService = (services, { previewMode = false } = {}) => {
    if (services === undefined) return '';
    if (!Array.isArray(services) || services.length !== 1) return 'UNTRUSTED_SERVICE';
    const svc = services[0];
    if (typeof svc === 'string') {
      if (previewMode) return 'UNTRUSTED_PREVIEW_SERVICE';
      return svc === 'vscode' ? '' : 'UNTRUSTED_SERVICE';
    }
    const ke = assertAllowedKeys(svc, ['name', 'options']);
    if (ke) return ke;
    if (String(svc.name || '').trim() !== 'vscode') return 'UNTRUSTED_SERVICE';
    if (svc.options !== undefined) {
      const allowedOpts = previewMode
        ? ['onlyPreview', 'launch', 'keepAliveTimeout', 'backup']
        : ['keepAliveTimeout', 'backup'];
      const oke = assertAllowedKeys(svc.options, allowedOpts);
      if (oke) return oke;
      if (previewMode) {
        if (String(svc.options.onlyPreview || '').trim() !== 'true') return 'UNTRUSTED_PREVIEW_SERVICE';
        if (String(svc.options.launch || '').trim() !== "bash -lc '/usr/local/bin/clouddive-boot'") {
          return 'UNTRUSTED_PREVIEW_LAUNCH';
        }
      }
      if (svc.options.backup !== undefined && !['false', 'true'].includes(String(svc.options.backup).trim().toLowerCase())) {
        return 'INVALID_SERVICE_OPTION';
      }
    } else if (previewMode) {
      return 'UNTRUSTED_PREVIEW_SERVICE';
    }
    return '';
  };

  // 3. Validate $ -> vscode[0]
  const dollar = root.$;
  const dke = assertAllowedKeys(dollar, ['vscode']);
  if (dke) return fail(dke);
  if (!Array.isArray(dollar.vscode) || dollar.vscode.length !== 1) {
    return fail('INVALID_VSCODE_PIPELINE');
  }
  const vs = dollar.vscode[0];
  const vke = assertAllowedKeys(vs, ['runner', 'docker', 'imports', 'services', 'env', 'stages', 'endStages']);
  if (vke) return fail(vke);

  const rErr = validateRunner(vs.runner);
  if (rErr) return fail(rErr);

  if (!vs.docker || typeof vs.docker !== 'object' || Array.isArray(vs.docker)) {
    return fail('MISSING_DOCKER_SECTION');
  }
  const dckErr = assertAllowedKeys(vs.docker, ['image']);
  if (dckErr) return fail(dckErr);
  const baseImage = String(vs.docker.image || '').trim();
  if (!TRUSTED_CLOUDDIVE_IMAGE_RE.test(baseImage)) {
    return fail('UNTRUSTED_CONTAINER_IMAGE');
  }

  if (!Array.isArray(vs.imports) || vs.imports.length !== 1 || typeof vs.imports[0] !== 'string') {
    return fail('UNTRUSTED_IMPORT_URL');
  }
  const importUrl = vs.imports[0].trim();
  const impM = TRUSTED_CNB_IMPORT_URL_RE.exec(importUrl);
  if (!impM || importUrl.includes('..')) {
    return fail('UNTRUSTED_IMPORT_URL');
  }
  const secretsRepo = impM[1];
  const secretsBranch = impM[2];
  const secretsFile = impM[3];

  const svcErr = validateVscodeService(vs.services, { previewMode: false });
  if (svcErr) return fail(svcErr);
  const envErr = validateEnvMap(vs.env);
  if (envErr) return fail(envErr);
  const stgErr = validateSingleScriptStage(vs.stages, 'bash /opt/clouddive/runtime/boot.sh');
  if (stgErr) return fail(stgErr);
  if (vs.endStages !== undefined) {
    const endErr = validateSingleScriptStage(vs.endStages, 'bash /opt/clouddive/runtime/endstage-save.sh');
    if (endErr) return fail(endErr);
  }

  // 4. Validate optional main section (Variant 2: complete bundled full template with ALL 4 paired triggers!)
  const hasMain = Object.prototype.hasOwnProperty.call(root, 'main');
  if (hasMain) {
    const mainObj = root.main;
    const requiredMainKeys = [
      'web_trigger_clouddive_preview',
      'api_trigger_clouddive_preview',
      'web_trigger_clouddive_full',
      'api_trigger_clouddive_full',
    ];
    const mke = assertAllowedKeys(mainObj, requiredMainKeys);
    if (mke) return fail(mke);
    // P1-2: Full template variant MUST declare ALL 4 paired triggers (removing full or preview pair is untrusted!)
    for (const rk of requiredMainKeys) {
      if (!Object.prototype.hasOwnProperty.call(mainObj, rk) || mainObj[rk] === undefined) {
        return fail('INCOMPLETE_MAIN_TRIGGERS');
      }
    }

    const validateTriggerImports = (impVal, expectedAliasPath) => {
      if (getYamlAliasName(impVal) === 'clouddive_imports' && aliasByPath.get(expectedAliasPath) === 'clouddive_imports') return '';
      if (Array.isArray(impVal) && impVal.length === 1 && typeof impVal[0] === 'string' && impVal[0].trim() === importUrl) return '';
      return 'UNTRUSTED_TRIGGER_IMPORTS';
    };

    if (!Array.isArray(mainObj.web_trigger_clouddive_preview) || mainObj.web_trigger_clouddive_preview.length !== 1) {
      return fail('INVALID_PREVIEW_TRIGGER');
    }
    const pv = mainObj.web_trigger_clouddive_preview[0];
    const pke = assertAllowedKeys(pv, ['name', 'runner', 'docker', 'imports', 'services', 'env', 'endStages']);
    if (pke) return fail(pke);
    const prErr = validateRunner(pv.runner, { allowVar: true });
    if (prErr) return fail(prErr);
    const pdErr = assertAllowedKeys(pv.docker, ['image']);
    if (pdErr) return fail(pdErr);
    const pvImg = String(pv.docker.image || '').trim();
    if (pvImg !== '$CLOUDDIVE_IMAGE' && !TRUSTED_CLOUDDIVE_IMAGE_RE.test(pvImg)) {
      return fail('UNTRUSTED_CONTAINER_IMAGE');
    }
    const piErr = validateTriggerImports(pv.imports, 'main.web_trigger_clouddive_preview[0].imports');
    if (piErr) return fail(piErr);
    const psErr = validateVscodeService(pv.services, { previewMode: true });
    if (psErr) return fail(psErr);
    const peErr = validateEnvMap(pv.env);
    if (peErr) return fail(peErr);
    if (pv.endStages !== undefined) {
      const pendErr = validateSingleScriptStage(pv.endStages, 'bash /opt/clouddive/runtime/endstage-save.sh');
      if (pendErr) return fail(pendErr);
    }

    if (
      getYamlAliasName(mainObj.api_trigger_clouddive_preview) !== 'clouddive_preview_pipeline' ||
      aliasByPath.get('main.api_trigger_clouddive_preview') !== 'clouddive_preview_pipeline'
    ) {
      return fail('INVALID_PREVIEW_ALIAS');
    }

    if (!Array.isArray(mainObj.web_trigger_clouddive_full) || mainObj.web_trigger_clouddive_full.length !== 1) {
      return fail('INVALID_FULL_TRIGGER');
    }
    const fl = mainObj.web_trigger_clouddive_full[0];
    const fke = assertAllowedKeys(fl, ['name', 'runner', 'docker', 'imports', 'services', 'env', 'stages', 'endStages']);
    if (fke) return fail(fke);
    const frErr = validateRunner(fl.runner, { allowVar: true });
    if (frErr) return fail(frErr);
    const fdErr = assertAllowedKeys(fl.docker, ['image']);
    if (fdErr) return fail(fdErr);
    const flImg = String(fl.docker.image || '').trim();
    if (flImg !== '$CLOUDDIVE_IMAGE' && !TRUSTED_CLOUDDIVE_IMAGE_RE.test(flImg)) {
      return fail('UNTRUSTED_CONTAINER_IMAGE');
    }
    const fiErr = validateTriggerImports(fl.imports, 'main.web_trigger_clouddive_full[0].imports');
    if (fiErr) return fail(fiErr);
    const fsErr = validateVscodeService(fl.services, { previewMode: false });
    if (fsErr) return fail(fsErr);
    const feErr = validateEnvMap(fl.env);
    if (feErr) return fail(feErr);
    const fstErr = validateSingleScriptStage(fl.stages, 'bash /opt/clouddive/runtime/boot.sh', { allowGoStage: true });
    if (fstErr) return fail(fstErr);
    if (fl.endStages !== undefined) {
      const fendErr = validateSingleScriptStage(fl.endStages, 'bash /opt/clouddive/runtime/endstage-save.sh');
      if (fendErr) return fail(fendErr);
    }

    if (
      getYamlAliasName(mainObj.api_trigger_clouddive_full) !== 'clouddive_full_pipeline' ||
      aliasByPath.get('main.api_trigger_clouddive_full') !== 'clouddive_full_pipeline'
    ) {
      return fail('INVALID_FULL_ALIAS');
    }
  }

  return {
    trusted: true,
    variant: hasMain ? 'full' : 'minimal',
    reason: '',
    importUrl,
    secretsRepo,
    secretsBranch,
    secretsFile,
  };
}

function validateTrustedGithubTemplate(rawJson) {
  const fail = (reason) => ({ trusted: false, reason });
  const data = safeJsonParse(rawJson);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return fail('devcontainer.json must be a valid JSON object');
  }
  const forbiddenKeys = [
    'build',
    'dockerFile',
    'dockerComposeFile',
    'initializeCommand',
    'onCreateCommand',
    'updateContentCommand',
    'postCreateCommand',
    'postAttachCommand',
    'features',
  ];
  for (const fk of forbiddenKeys) {
    if (Object.prototype.hasOwnProperty.call(data, fk)) {
      return fail(`Forbidden devcontainer key '${fk}'`);
    }
  }
  const imageStr = typeof data.image === 'string' ? data.image.trim() : '';
  if (!TRUSTED_CLOUDDIVE_IMAGE_RE.test(imageStr)) {
    return fail(`Untrusted devcontainer image '${imageStr || '<empty>'}'`);
  }
  const cenv = data.containerEnv;
  if (!cenv || typeof cenv !== 'object' || Array.isArray(cenv)) {
    return fail('Missing containerEnv object in devcontainer.json');
  }
  const cenvKeys = Object.keys(cenv);
  if (cenvKeys.length === 0) return fail('Empty containerEnv in devcontainer.json');
  for (const [k, v] of Object.entries(cenv)) {
    if (!ALLOWED_TRUSTED_GITHUB_ENV_KEYS.has(k)) {
      return fail(`Non-whitelisted containerEnv key '${k}'`);
    }
    if (typeof v !== 'string') {
      return fail(`Non-string containerEnv value for '${k}'`);
    }
  }
  if (!cenv.CLOUDDIVE_PORT && !cenv.CLOUDDIVE_STATE_TAG && !cenv.CLOUDDIVE_BACKEND) {
    return fail('containerEnv missing required CloudDive markers');
  }
  if (data.postStartCommand !== undefined) {
    if (typeof data.postStartCommand !== 'string' || data.postStartCommand.trim() !== 'bash /opt/clouddive/runtime/boot.sh') {
      return fail('Unexpected postStartCommand in devcontainer.json');
    }
  }
  if (data.hostRequirements !== undefined) {
    if (!data.hostRequirements || typeof data.hostRequirements !== 'object' || Array.isArray(data.hostRequirements)) {
      return fail('Invalid hostRequirements');
    }
    if (data.hostRequirements.cpus !== undefined) {
      const n = Number(data.hostRequirements.cpus);
      if (!Number.isInteger(n) || n < 1 || n > 128) return fail('Invalid hostRequirements.cpus');
    }
  }
  return { trusted: true, reason: '' };
}

function parseCnbYmlMetadata(rawYml) {
  const text = String(rawYml || '');
  const strippedLines = text
    .split(/\r?\n/)
    .map((l) => stripYamlCommentOutsideQuotes(l))
    .join('\n');
  const isCloudDive = /(?:boot-clouddive|\/opt\/clouddive|CLOUDDIVE_PORT|CLOUDDIVE_STATE_TAG|clouddive-boot|web_trigger_clouddive|\/clouddive(?::|\s|$))/i.test(strippedLines);
  const trustCheck = isCloudDive ? validateTrustedCnbTemplate(text) : { trusted: false, variant: 'non-clouddive', reason: '' };
  const trustedAutoAttach = Boolean(isCloudDive && trustCheck.trusted);
  const classification = trustedAutoAttach
    ? 'confirmed_trusted_clouddive'
    : isCloudDive
      ? 'suspect_untrusted_clouddive'
      : 'confirmed_non_clouddive';
  const untrustedReason = classification === 'suspect_untrusted_clouddive' ? (trustCheck.reason || 'Non-standard CloudDive .cnb.yml') : '';

  let cpus = null;
  // Prefer runner.cpus inside the $: -> vscode: section when present
  const runnerCpuM = /runner\s*:\s*(?:#[^\r\n]*)?\r?\n\s+cpus\s*:\s*(\d{1,3})/m.exec(strippedLines) || /^\s*cpus\s*:\s*(\d{1,3})\b/m.exec(strippedLines);
  if (runnerCpuM) {
    const n = Number(runnerCpuM[1]);
    if (Number.isInteger(n) && n >= 1 && n <= 128) cpus = n;
  }
  let resolution = DEFAULT_RESOLUTION;
  const resM = /^\s*CLOUDDIVE_RESOLUTION\s*:\s*["']?([^"'\r\n#]+)["']?/m.exec(strippedLines);
  if (resM) {
    try {
      const norm = normalizeResolution(resM[1].trim());
      if (norm) resolution = norm;
    } catch {}
  }
  let stateTag = DEFAULT_STATE_TAG;
  const tagM = /^\s*CLOUDDIVE_STATE_TAG\s*:\s*["']?([^"'\r\n#]+)["']?/m.exec(strippedLines);
  if (tagM && tagM[1].trim()) stateTag = tagM[1].trim();
  let port = DEFAULT_PORT;
  const portM = /^\s*CLOUDDIVE_PORT\s*:\s*["']?(\d{2,5})["']?/m.exec(strippedLines);
  if (portM && portM[1].trim()) port = portM[1].trim();

  let secretsRepo = trustCheck.secretsRepo || '';
  let secretsBranch = trustCheck.secretsBranch || DEFAULT_BRANCH;
  let secretsFile = trustCheck.secretsFile || '';
  if (!secretsRepo) {
    const importRe = /https:\/\/cnb\.cool\/([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)\/-\/blob\/([^/\s"'#]+)\/([^\s"'#]+\.ya?ml)\b/gi;
    let im;
    while ((im = importRe.exec(strippedLines)) !== null) {
      const candRepo = im[1];
      const candBranch = im[2];
      const candFile = im[3];
      if (candRepo.includes('<') || candRepo.includes('>') || candFile.includes('<') || candFile.includes('>')) {
        continue;
      }
      secretsRepo = candRepo;
      secretsBranch = candBranch || DEFAULT_BRANCH;
      secretsFile = candFile;
      break;
    }
  }

  return {
    isCloudDive,
    trustedAutoAttach,
    classification,
    ...(untrustedReason ? { untrustedReason } : {}),
    cpus,
    resolution,
    stateTag,
    port,
    secretsRepo,
    secretsBranch,
    secretsFile,
  };
}

function parseDevcontainerMetadata(rawJson) {
  const data = safeJsonParse(rawJson);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return {
      parseError: true,
      isCloudDive: false,
      trustedAutoAttach: false,
      classification: 'suspect_untrusted_clouddive',
      untrustedReason: 'Invalid or corrupted JSON in .devcontainer/devcontainer.json',
      cpus: null,
      machine: '',
      resolution: DEFAULT_RESOLUTION,
      stateTag: DEFAULT_STATE_TAG,
      port: DEFAULT_PORT,
    };
  }
  const cenv = data.containerEnv && typeof data.containerEnv === 'object' ? data.containerEnv : {};
  const imageStr = String(data.image || '');
  const nameStr = String(data.name || '');
  const postStr = String(data.postStartCommand || '');
  const isCloudDive = Boolean(
    /clouddive/i.test(imageStr) ||
    /clouddive/i.test(nameStr) ||
    /clouddive/i.test(postStr) ||
    cenv.CLOUDDIVE_BACKEND ||
    cenv.CLOUDDIVE_STATE_TAG ||
    cenv.CLOUDDIVE_PORT,
  );
  const trustCheck = isCloudDive ? validateTrustedGithubTemplate(rawJson) : { trusted: false, reason: '' };
  const trustedAutoAttach = Boolean(isCloudDive && trustCheck.trusted);
  const classification = trustedAutoAttach
    ? 'confirmed_trusted_clouddive'
    : isCloudDive
      ? 'suspect_untrusted_clouddive'
      : 'confirmed_non_clouddive';
  const untrustedReason = classification === 'suspect_untrusted_clouddive' ? (trustCheck.reason || 'Non-standard CloudDive devcontainer.json') : '';

  let cpus = null;
  const rawCpus = data.hostRequirements?.cpus ?? cenv.CLOUDDIVE_CPUS;
  if (rawCpus !== undefined && rawCpus !== null && String(rawCpus).trim() !== '') {
    const n = Number(rawCpus);
    if (Number.isInteger(n) && n >= 1 && n <= 128) cpus = n;
  }
  let resolution = DEFAULT_RESOLUTION;
  if (cenv.CLOUDDIVE_RESOLUTION) {
    try {
      const norm = normalizeResolution(cenv.CLOUDDIVE_RESOLUTION);
      if (norm) resolution = norm;
    } catch {}
  }
  const machine = String(cenv.CLOUDDIVE_GITHUB_MACHINE || '').trim() || (cpus ? resolveGithubMachineStatic(cpus).machine : '');
  const stateTag = String(cenv.CLOUDDIVE_STATE_TAG || DEFAULT_STATE_TAG).trim() || DEFAULT_STATE_TAG;
  const port = String(cenv.CLOUDDIVE_PORT || DEFAULT_PORT).trim() || DEFAULT_PORT;

  return {
    isCloudDive,
    trustedAutoAttach,
    classification,
    ...(untrustedReason ? { untrustedReason } : {}),
    cpus,
    machine,
    resolution,
    stateTag,
    port,
  };
}

function pickProbeCandidates(repos, maxCandidates = 12) {
  const cloudLikeRe = /clouddive|desktop|computer|sandbox|workstation/i;
  const sorted = [...repos].sort((a, b) => {
    const aLike = cloudLikeRe.test(a.slug) ? 0 : 1;
    const bLike = cloudLikeRe.test(b.slug) ? 0 : 1;
    if (aLike !== bLike) return aLike - bLike;
    return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  });
  return sorted.slice(0, maxCandidates);
}

function sortDiscoveredRepos(repos) {
  return [...repos].sort((a, b) => {
    const rank = (r) => {
      if (r.isCloudDive && !r.alreadyBoundProfileId) return 0;
      if (r.isCloudDive && r.alreadyBoundProfileId) return 1;
      if (!r.isCloudDive && r.alreadyBoundProfileId) return 2;
      return 3;
    };
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    const cmpDate = String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    if (cmpDate !== 0) return cmpDate;
    return String(a.slug || '').localeCompare(String(b.slug || ''));
  });
}

function isCnbBusinessErrorPayload(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  const hasNonZeroErrCode =
    data.errcode !== undefined && data.errcode !== null && data.errcode !== 0 && data.errcode !== '0';
  const hasNonZeroCode =
    data.code !== undefined && data.code !== null && data.code !== 0 && data.code !== '0';
  return Boolean(
    data.ok === false ||
      data.success === false ||
      hasNonZeroErrCode ||
      hasNonZeroCode ||
      (typeof data.error === 'string' && data.error.trim().length > 0),
  );
}

function extractCnbArrayStrict(data) {
  if (isCnbBusinessErrorPayload(data)) {
    return { ok: false, items: [], error: String(data.message || data.errmsg || data.error || 'cnb-business-error') };
  }
  if (Array.isArray(data)) return { ok: true, items: data, error: '' };
  if (Array.isArray(data?.list)) return { ok: true, items: data.list, error: '' };
  if (Array.isArray(data?.data)) return { ok: true, items: data.data, error: '' };
  return { ok: false, items: [], error: 'invalid-cnb-array-payload' };
}

function extractCnbArray(data) {
  const r = extractCnbArrayStrict(data);
  return r.ok ? r.items : [];
}

function assertVaultScopeNotInUse(cfg, scope, currentProfileId = '') {
  const cleanScope = validateIsolatedVaultScope(scope);
  const occupant = (Array.isArray(cfg?.profiles) ? cfg.profiles : []).find(
    (p) =>
      p.id !== currentProfileId &&
      p.vaultMode === 'isolated' &&
      String(p.vaultScope || '').trim().toLowerCase() === cleanScope.toLowerCase(),
  );
  if (occupant) {
    throw new PluginError(
      'VAULT_SCOPE_IN_USE',
      t(
        `独立 Vault 域「${cleanScope}」已被档案「${occupant.id}」占用，严禁多档共享同一隔离域；请更换独立域名称。`,
        `Isolated Vault scope '${cleanScope}' is already in use by profile '${occupant.id}'; choose a distinct scope.`,
      ),
      { scope: cleanScope, ownerProfileId: occupant.id },
    );
  }
  return cleanScope;
}

function allocateUniqueIsolatedScope(cfg, preferredScope, profileId) {
  const base = preferredScope ? validateIsolatedVaultScope(preferredScope) : deriveVaultScopeSlug(profileId);
  if (preferredScope) {
    return assertVaultScopeNotInUse(cfg, base, profileId);
  }
  const used = new Set(
    (Array.isArray(cfg.profiles) ? cfg.profiles : [])
      .filter((p) => p.id !== profileId && p.vaultMode === 'isolated' && p.vaultScope)
      .map((p) => String(p.vaultScope).toLowerCase()),
  );
  if (!used.has(base.toLowerCase())) return base;
  for (let i = 2; i <= 99; i += 1) {
    const suffix = `-${i}`;
    const candidate = `${base.slice(0, Math.max(1, 48 - suffix.length))}${suffix}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
  return validateIsolatedVaultScope(`${base.slice(0, 38)}-${Date.now().toString(36).slice(-6)}`);
}

function parseGithubLinkNextHeaderStrict(headers) {
  if (!headers || typeof headers !== 'object') return { nextPath: '', malformed: false };
  let linkVal = '';
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === 'link') {
      linkVal = String(v ?? '').trim();
      break;
    }
  }
  if (!linkVal) return { nextPath: '', malformed: false };
  // Split comma-separated RFC 5988 link entries; reject malformed entries or untrusted next URLs!
  const parts = linkVal.split(',');
  let foundNext = '';
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) return { nextPath: '', malformed: true };
    const m = /^<([^>\s]+)>\s*;(.+)$/.exec(part);
    if (!m) return { nextPath: '', malformed: true };
    const urlStr = m[1];
    const paramsStr = m[2];
    const isNext = /(?:^|;)\s*rel\s*=\s*(?:"next"|'next'|next)(?:\s*;|\s*$)/i.test(paramsStr);
    if (isNext) {
      let parsed;
      try {
        parsed = new URL(urlStr, GITHUB_API_BASE);
      } catch {
        return { nextPath: '', malformed: true };
      }
      if (parsed.origin !== GITHUB_API_BASE) {
        return { nextPath: '', malformed: true };
      }
      foundNext = `${parsed.pathname}${parsed.search}`;
    }
  }
  return { nextPath: foundNext, malformed: false };
}

function parseCnbPaginationHeadersStrict(headers, currentPage) {
  let malformed = false;
  let nextPage = null;
  let hasNextLink = false;
  if (!headers || typeof headers !== 'object') return { nextPage, hasNextLink, malformed };
  for (const [k, v] of Object.entries(headers)) {
    const lk = String(k).toLowerCase();
    if (lk === 'x-next-page') {
      const s = String(v ?? '').trim();
      if (!s || s === '0') continue;
      if (!/^\d+$/.test(s)) {
        malformed = true;
        continue;
      }
      const n = Number(s);
      if (!Number.isSafeInteger(n) || n <= currentPage) {
        malformed = true;
      } else {
        nextPage = n;
      }
    } else if (lk === 'link') {
      const s = String(v ?? '').trim();
      if (!s) continue;
      const parts = s.split(',');
      for (const rawPart of parts) {
        const part = rawPart.trim();
        if (!part || !/^<[^>\s]+>\s*;\s*.+$/.test(part)) {
          malformed = true;
        } else if (/(?:^|;)\s*rel\s*=\s*(?:"next"|'next'|next)(?:\s*;|\s*$)/i.test(part)) {
          hasNextLink = true;
        }
      }
    }
  }
  return { nextPage, hasNextLink, malformed };
}

const EXACT_GIT_HEX_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

function computeTemplateShaDigest(resData) {
  // P1-1 & P1-3: ONLY accept genuine exact 40-char (SHA-1) or 64-char (SHA-256) hex Git blob SHA from API!
  const apiSha = typeof resData?.sha === 'string' ? resData.sha.trim().toLowerCase() : '';
  return EXACT_GIT_HEX_SHA_RE.test(apiSha) ? apiSha : '';
}

async function opDiscoverAccountRepos(cfg, params = {}, { callId, deadline = 0 } = {}) {
  const backend = params.backend === 'github' ? 'github' : 'cnb';
  const ownerFilter = String(params.owner || '').trim().replace(/^\/+|\/+$/g, '');
  const probeAll = params.probeAll === true;
  const maxProbeCandidates = probeAll ? Math.max(1, Math.min(60, Number(params.maxProbes) || 60)) : Math.max(1, Math.min(60, Number(params.maxProbes) || 12));
  const rawProbeBudgetMs = probeAll ? Math.max(2000, Math.min(25000, Number(params.probeBudgetMs) || 20000)) : 20000;
  const effectiveDeadline = deadline > 0 ? deadline : Date.now() + 60000;
  const budgetTimeout = (capMs = 18000) => {
    if (deadline > 0) {
      return capTimeoutByDeadline(capMs, deadline);
    }
    const rem = effectiveDeadline - Date.now();
    if (rem <= 0) {
      throw new PluginError('BOOT_TIMEOUT', t('仓库发现超时预算已耗尽，已中止发现。', 'Operation deadline exceeded during repository discovery.'));
    }
    return Math.max(1, Math.min(capMs, rem));
  };
  const probeTimeout = (capMs, pDeadline, stage = 'discover_probe') => {
    if (deadline > 0) {
      assertWithinDeadline(deadline, stage);
    }
    const rem = pDeadline - Date.now();
    if (rem <= 0) {
      if (deadline > 0 && Date.now() >= deadline) {
        assertWithinDeadline(deadline, stage);
      }
      return 0;
    }
    return Math.max(1, Math.min(capMs, rem));
  };
  const rawScope = String(params.vaultScope || '').trim();
  const vaultScope = rawScope && rawScope !== DEFAULT_VAULT_SCOPE ? validateIsolatedVaultScope(rawScope) : '';
  const ephemeralToken = !vaultScope && typeof params.ephemeralToken === 'string' ? params.ephemeralToken.trim() : '';
  const apiOpts = { callId, vaultScope, ephemeralToken, timeoutMs: budgetTimeout(18000) };

  const boundMap = new Map();
  for (const p of Array.isArray(cfg.profiles) ? cfg.profiles : []) {
    if ((p.backend || 'cnb') === backend && p.repo) {
      boundMap.set(String(p.repo).trim().toLowerCase(), p.id);
    }
  }

  const summarizeProbeOutcomes = (sortedRepos) => {
    const unprobedCount = sortedRepos.filter((r) => r.probeState === 'unprobed').length;
    const probeFailedCount = sortedRepos.filter((r) => r.probeState === 'probe_failed').length;
    const trustedCloudDive = sortedRepos.filter((r) => r.classification === 'confirmed_trusted_clouddive');
    const suspectCloudDive = sortedRepos.filter((r) => r.classification === 'suspect_untrusted_clouddive');
    return {
      probeComplete: unprobedCount === 0,
      unprobedCount,
      probeFailedCount,
      trustedCloudDiveCount: trustedCloudDive.length,
      suspectCloudDiveCount: suspectCloudDive.length,
      trustedCloudDive: trustedCloudDive.map((r) => ({
        slug: r.slug,
        branch: r.branch,
        repoStableId: r.repoStableId || '',
        templateSha: r.templateSha || '',
        alreadyBoundProfileId: r.alreadyBoundProfileId || '',
      })),
      suspectCloudDive: suspectCloudDive.map((r) => ({ slug: r.slug, branch: r.branch, reason: r.untrustedReason || 'UNTRUSTED_TEMPLATE' })),
      unboundCloudDiveCount: sortedRepos.filter((r) => r.isCloudDive && !r.alreadyBoundProfileId).length,
    };
  };

  if (backend === 'github') {
    const userRes = await githubApi('GET', '/user', { ...apiOpts, timeoutMs: budgetTimeout(18000) });
    if (userRes.status === 401 || userRes.status === 403) {
      throw new PluginError(
        'GITHUB_AUTH_FAILED',
        t(`GitHub 鉴权失败（HTTP ${userRes.status}），请检查本机 gh 登录或备用 PAT。`, `GitHub auth failed (HTTP ${userRes.status}). Check local gh login or PAT.`),
      );
    }
    if (userRes.status !== 200 || !userRes.data?.login || typeof userRes.data.login !== 'string' || !userRes.data.login.trim()) {
      throw new PluginError('GITHUB_API_ERROR', t(`无法读取 GitHub 账号信息（HTTP ${userRes.status}）。`, `Failed to query GitHub user (HTTP ${userRes.status}).`));
    }
    const login = userRes.data.login.trim();
    const displayName = String(userRes.data.name || login).trim();
    const owners = [login];

    // Paginate /user/orgs (up to 5 pages), never swallowing errors or malformed Link headers!
    let ownersComplete = true;
    let ownersError = '';
    let orgNextPath = '/user/orgs?per_page=100';
    for (let page = 1; page <= 5 && orgNextPath; page += 1) {
      try {
        const orgsRes = await githubApi('GET', orgNextPath, { ...apiOpts, timeoutMs: budgetTimeout(18000) });
        if (orgsRes.status !== 200 || !Array.isArray(orgsRes.data) || orgsRes.truncated) {
          ownersComplete = false;
          ownersError = orgsRes.truncated ? 'Organizations response truncated' : `HTTP ${orgsRes.status}`;
          break;
        }
        for (const o of orgsRes.data) {
          if (!o || typeof o !== 'object' || Array.isArray(o)) {
            ownersComplete = false;
            ownersError = ownersError || 'malformed-org-entry';
            continue;
          }
          const l = String(o.login || '').trim();
          if (!l) {
            ownersComplete = false;
            ownersError = ownersError || 'malformed-org-entry';
            continue;
          }
          if (!owners.includes(l)) owners.push(l);
        }
        const linkParsed = parseGithubLinkNextHeaderStrict(orgsRes.headers);
        if (linkParsed.malformed) {
          ownersComplete = false;
          ownersError = 'Malformed Link pagination header';
          break;
        }
        if (linkParsed.nextPath && page === 5) {
          ownersComplete = false;
          ownersError = 'Organizations pagination cap exceeded';
          break;
        }
        orgNextPath = linkParsed.nextPath;
      } catch (err) {
        if (err instanceof PluginError && err.code === 'BOOT_TIMEOUT') throw err;
        ownersComplete = false;
        ownersError = err instanceof Error ? err.message : String(err);
        break;
      }
    }

    // Paginate /user/repos (up to 10 pages / 500 repos), never swallowing errors or malformed Link headers!
    let enumerationComplete = true;
    let enumerationReason = '';
    let unknownVisibilityCount = 0;
    const dedup = new Map();
    let repoNextPath = '/user/repos?visibility=private&affiliation=owner,organization_member&sort=updated&per_page=100';
    for (let page = 1; page <= 10 && repoNextPath; page += 1) {
      try {
        const reposRes = await githubApi('GET', repoNextPath, { ...apiOpts, timeoutMs: budgetTimeout(18000) });
        if (reposRes.status !== 200 || !Array.isArray(reposRes.data) || reposRes.truncated) {
          enumerationComplete = false;
          enumerationReason = reposRes.truncated ? 'repos-response-truncated' : `repos-http-${reposRes.status}`;
          break;
        }
        for (const r of reposRes.data) {
          if (!r || typeof r !== 'object' || Array.isArray(r)) {
            enumerationComplete = false;
            enumerationReason = enumerationReason || 'malformed-repo-entry';
            continue;
          }
          if (typeof r.private !== 'boolean') {
            unknownVisibilityCount += 1;
            continue;
          }
          // Strict private-only enforcement: NEVER list public repositories
          if (r.private !== true) continue;
          const slug = String(r.full_name || '').trim().replace(/^\/+|\/+$/g, '');
          if (!slug || !REPO_SLUG_RE.test(slug)) {
            enumerationComplete = false;
            enumerationReason = enumerationReason || 'malformed-private-repo-entry';
            continue;
          }
          const lastSlash = slug.lastIndexOf('/');
          const rOwner = slug.slice(0, lastSlash);
          const rName = slug.slice(lastSlash + 1);
          if (ownerFilter && rOwner.toLowerCase() !== ownerFilter.toLowerCase()) continue;
          const key = slug.toLowerCase();
          if (dedup.has(key)) continue;
          if (dedup.size >= 500) {
            enumerationComplete = false;
            enumerationReason = 'repos-cap-500';
            break;
          }
          dedup.set(key, {
            slug,
            owner: rOwner,
            name: rName,
            repoStableId: extractRepoStableId('github', r),
            branch: String(r.default_branch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH,
            private: true,
            updatedAt: String(r.updated_at || r.pushed_at || r.created_at || ''),
            description: String(r.description || '').slice(0, 140),
            isCloudDive: false,
            trustedAutoAttach: false,
            classification: 'unprobed',
            untrustedReason: '',
            templateSha: '',
            probeState: 'unprobed',
            probeError: '',
            alreadyBoundProfileId: boundMap.get(key) || '',
            detected: null,
          });
        }
        if (!enumerationComplete) break;
        const linkParsed = parseGithubLinkNextHeaderStrict(reposRes.headers);
        if (linkParsed.malformed) {
          enumerationComplete = false;
          enumerationReason = 'malformed-link-header';
          break;
        }
        if (linkParsed.nextPath && page === 10) {
          enumerationComplete = false;
          enumerationReason = 'repos-pagination-cap';
          break;
        }
        repoNextPath = linkParsed.nextPath;
      } catch (err) {
        if (err instanceof PluginError && err.code === 'BOOT_TIMEOUT') throw err;
        enumerationComplete = false;
        enumerationReason = err instanceof Error ? err.message : String(err);
        break;
      }
    }

    const repoList = [...dedup.values()];
    const candidates = pickProbeCandidates(repoList, maxProbeCandidates);
    const probeDeadline = Math.min(Date.now() + rawProbeBudgetMs, effectiveDeadline);
    await mapWithConcurrency(candidates, 4, async (item) => {
      const firstTimeoutMs = probeTimeout(10000, probeDeadline, 'discover_github_probe');
      if (firstTimeoutMs <= 0) return;
      try {
        const [oEnc, nEnc] = splitGithubRepo(item.slug);
        const dcRes = await githubApi(
          'GET',
          `/repos/${oEnc}/${nEnc}/contents/.devcontainer/devcontainer.json?ref=${encodeURIComponent(item.branch)}`,
          { ...apiOpts, timeoutMs: firstTimeoutMs },
        );
        if (dcRes.status === 200 && dcRes.data?.content && !dcRes.truncated) {
          const raw = String(dcRes.data.encoding || 'base64').toLowerCase() === 'base64'
            ? base64ToUtf8(dcRes.data.content)
            : String(dcRes.data.content);
          const meta = parseDevcontainerMetadata(raw);
          if (meta.parseError) {
            item.isCloudDive = false;
            item.trustedAutoAttach = false;
            item.classification = 'suspect_untrusted_clouddive';
            item.untrustedReason = meta.untrustedReason || 'INVALID_DEVCONTAINER_JSON';
            item.probeState = 'probe_failed';
            item.probeError = 'Invalid or corrupted .devcontainer/devcontainer.json';
            item.detected = null;
          } else {
            item.isCloudDive = meta.isCloudDive;
            item.trustedAutoAttach = Boolean(meta.trustedAutoAttach);
            item.classification = meta.classification || (meta.isCloudDive ? 'suspect_untrusted_clouddive' : 'confirmed_non_clouddive');
            item.untrustedReason = meta.untrustedReason || '';
            item.templateSha = computeTemplateShaDigest(dcRes.data);
            item.probeState = meta.isCloudDive ? 'confirmed_clouddive' : 'confirmed_empty';
            item.detected = meta;
          }
        } else if (dcRes.status === 404) {
          // P0-2: Generic 404 MUST verify target branch exists before classifying as confirmed_non_clouddive!
          const msgLower = String(dcRes.data?.message || '').toLowerCase();
          if (msgLower.includes('no commit found for the ref') || msgLower.includes('branch not found') || msgLower.includes('ref not found')) {
            item.isCloudDive = false;
            item.trustedAutoAttach = false;
            item.classification = 'probe_failed';
            item.probeState = 'probe_failed';
            item.probeError = 'Branch/ref not found';
          } else {
            const brTimeoutMs = probeTimeout(8000, probeDeadline, 'discover_github_probe_branch');
            if (brTimeoutMs <= 0) return;
            const brRes = await githubApi(
              'GET',
              `/repos/${oEnc}/${nEnc}/branches/${encodeURIComponent(item.branch)}`,
              { ...apiOpts, timeoutMs: brTimeoutMs },
            );
            const brValid = brRes.status === 200 && !brRes.truncated && brRes.data && typeof brRes.data.name === 'string' && brRes.data.name.trim() === item.branch;
            if (brValid) {
              item.isCloudDive = false;
              item.trustedAutoAttach = false;
              item.classification = 'confirmed_non_clouddive';
              item.probeState = 'confirmed_empty';
            } else {
              item.isCloudDive = false;
              item.trustedAutoAttach = false;
              item.classification = 'probe_failed';
              item.probeState = 'probe_failed';
              item.probeError = `Branch '${item.branch}' unverified on 404 (HTTP ${brRes.status})`;
            }
          }
        } else {
          item.isCloudDive = false;
          item.trustedAutoAttach = false;
          item.classification = 'probe_failed';
          item.probeState = 'probe_failed';
          item.probeError = dcRes.truncated ? 'Response truncated' : `HTTP ${dcRes.status}`;
        }
      } catch (err) {
        if (err instanceof PluginError && err.code === 'BOOT_TIMEOUT') throw err;
        item.isCloudDive = false;
        item.trustedAutoAttach = false;
        item.classification = 'probe_failed';
        item.probeState = 'probe_failed';
        item.probeError = err instanceof Error ? err.message : String(err);
      }
    });

    const sortedRepos = sortDiscoveredRepos(repoList);
    const summary = summarizeProbeOutcomes(sortedRepos);
    return {
      ok: true,
      backend: 'github',
      account: { login, name: displayName },
      // P0-3: suggestedOwner is non-empty ONLY when ownersComplete && owners.length === 1!
      suggestedOwner: ownersComplete && owners.length === 1 ? owners[0] : '',
      owners,
      ownersComplete,
      ...(ownersError ? { ownersError } : {}),
      enumerationComplete,
      ...(enumerationReason ? { enumerationReason } : {}),
      unknownVisibilityCount,
      repos: sortedRepos,
      ...summary,
    };
  }

  // CNB account, paginated groups & paginated private repos discovery (never silently swallowing errors!)
  // P0-2: Require strict HTTP 200 + non-error + non-empty account login from /user (NEVER continue with empty login!)
  const userRes = await cnbApi('GET', '/user', { ...apiOpts, timeoutMs: budgetTimeout(18000) });
  if (userRes.status === 401 || userRes.status === 403) {
    throw new PluginError(
      'CNB_AUTH_FAILED',
      t(`CNB 鉴权失败（HTTP ${userRes.status}），请检查 CNB_TOKEN 是否有效。`, `CNB auth failed (HTTP ${userRes.status}). Check your CNB_TOKEN.`),
    );
  }
  const login =
    userRes.status === 200 && !userRes.truncated && !isCnbBusinessErrorPayload(userRes.data)
      ? String(userRes.data?.username || userRes.data?.login || '').trim()
      : '';
  if (!login) {
    throw new PluginError(
      'CNB_API_ERROR',
      t(
        `无法确认 CNB 当前登录账号身份（/user HTTP ${userRes.status || 0}），已拒绝在缺失账号身份时继续发现或创建。`,
        `Failed to verify CNB account identity (/user HTTP ${userRes.status || 0}); refusing to continue with empty login.`,
      ),
    );
  }
  const displayName = String(userRes.data?.nickname || userRes.data?.name || login).trim();

  const owners = [];
  const seenGroupsInSource = new Set();
  let hasSourceGroupDup = false;
  let ownersComplete = true;
  let ownersUnknown = false;
  let ownersError = '';
  const cnbGroupPageSize = 50;
  let anyGroupPageOk = false;
  let knownGroupTotal = null;
  let seenRawGroups = 0;

  for (let page = 1; page <= 10; page += 1) {
    let gRes;
    try {
      gRes = await cnbApi('GET', `/user/groups?page=${page}&page_size=${cnbGroupPageSize}`, { ...apiOpts, timeoutMs: budgetTimeout(18000) });
    } catch (err) {
      if (err instanceof PluginError && err.code === 'BOOT_TIMEOUT') throw err;
      ownersComplete = false;
      ownersUnknown = !anyGroupPageOk;
      ownersError = err instanceof Error ? err.message : String(err);
      break;
    }
    if (gRes.status !== 200 || gRes.truncated) {
      ownersComplete = false;
      ownersUnknown = !anyGroupPageOk;
      ownersError = gRes.truncated ? 'Groups response truncated' : (gRes.data?.message || `HTTP ${gRes.status || 0}`);
      break;
    }
    const arrCheck = extractCnbArrayStrict(gRes.data);
    if (!arrCheck.ok) {
      ownersComplete = false;
      ownersUnknown = !anyGroupPageOk;
      ownersError = arrCheck.error || 'Groups business error payload';
      break;
    }
    anyGroupPageOk = true;
    const arr = arrCheck.items;
    const rawGroupPageLen = arr.length;
    seenRawGroups += rawGroupPageLen;
    for (const g of arr) {
      if (!g || typeof g !== 'object' || Array.isArray(g)) {
        ownersComplete = false;
        ownersError = ownersError || 'malformed-group-entry';
        continue;
      }
      const slug = String(g.full_path || g.path || g.name || '').trim().replace(/^\/+|\/+$/g, '');
      if (!slug) {
        ownersComplete = false;
        ownersError = ownersError || 'malformed-group-entry';
        continue;
      }
      const gKey = slug.toLowerCase();
      if (seenGroupsInSource.has(gKey)) {
        hasSourceGroupDup = true;
      } else {
        seenGroupsInSource.add(gKey);
        owners.push(slug);
      }
    }
    if (hasSourceGroupDup) {
      ownersComplete = false;
      ownersError = ownersError || 'groups-source-duplicate';
    }
    const pgHdr = parseCnbPaginationHeadersStrict(gRes.headers, page);
    if (pgHdr.malformed) {
      ownersComplete = false;
      ownersError = 'Malformed pagination header';
      break;
    }
    const hasMore = gRes.data?.has_more === true || gRes.data?.hasMore === true || (pgHdr.nextPage !== null && pgHdr.nextPage > page) || pgHdr.hasNextLink;
    const explicitDone = gRes.data?.has_more === false || gRes.data?.hasMore === false;
    const rawTotal = gRes.data?.total ?? gRes.data?.total_count;
    const hasRawTotal = rawTotal !== undefined && rawTotal !== null;
    const totalNum = typeof rawTotal === 'number' && Number.isSafeInteger(rawTotal) && rawTotal >= 0 ? rawTotal : null;
    if (hasRawTotal && (totalNum === null || totalNum < rawGroupPageLen)) {
      ownersComplete = false;
      ownersError = ownersError || 'contradictory-groups-total';
      break;
    }
    if (totalNum !== null) {
      if (knownGroupTotal !== null && knownGroupTotal !== totalNum) {
        ownersComplete = false;
        ownersError = ownersError || 'contradictory-groups-total';
        break;
      }
      knownGroupTotal = totalNum;
    }
    const needByTotal = knownGroupTotal !== null && (seenRawGroups < knownGroupTotal || seenGroupsInSource.size < knownGroupTotal);
    const shouldNext = hasMore || needByTotal || (!explicitDone && rawGroupPageLen >= cnbGroupPageSize);
    if (!shouldNext) {
      if (hasSourceGroupDup || (knownGroupTotal !== null && (seenRawGroups !== knownGroupTotal || seenGroupsInSource.size !== knownGroupTotal))) {
        ownersComplete = false;
        ownersError = ownersError || (hasSourceGroupDup ? 'groups-source-duplicate' : 'groups-total-mismatch');
      }
      break;
    }
    if (rawGroupPageLen === 0 || page === 10) {
      ownersComplete = false;
      ownersError = page === 10 ? 'Groups pagination cap exceeded' : 'Empty next groups page';
      break;
    }
  }

  const groupTargets = [...owners];
  if (ownerFilter && !groupTargets.some((g) => g.toLowerCase() === ownerFilter.toLowerCase())) {
    groupTargets.unshift(ownerFilter);
  }

  let enumerationComplete = ownersComplete;
  let enumerationReason = ownersComplete ? '' : (ownersError || 'owners-incomplete');
  let unknownVisibilityCount = 0;
  const dedup = new Map();
  const cnbRepoPageSize = 50;

  const sources = [
    { group: '', basePath: '/user/repos' },
    ...groupTargets.map((g) => ({ group: g, basePath: `/${encodeSlugPath(g)}/-/repos` })),
  ];

  await mapWithConcurrency(sources, 4, async (src) => {
    const seenPathsInSource = new Set();
    const seenIdsInSource = new Set();
    let hasSourceDup = false;
    let rawCountInSource = 0;
    let knownTotal = null;
    for (let page = 1; page <= 10; page += 1) {
      let res;
      try {
        res = await cnbApi('GET', `${src.basePath}?page=${page}&page_size=${cnbRepoPageSize}`, { ...apiOpts, timeoutMs: budgetTimeout(12000) });
      } catch (err) {
        if (err instanceof PluginError && err.code === 'BOOT_TIMEOUT') throw err;
        enumerationComplete = false;
        enumerationReason = enumerationReason || `${src.basePath}:${err instanceof Error ? err.message : String(err)}`;
        break;
      }
      if (res.status !== 200 || res.truncated) {
        enumerationComplete = false;
        enumerationReason = enumerationReason || `${src.basePath}:${res.truncated ? 'truncated' : `http-${res.status}`}`;
        break;
      }
      const arrCheck = extractCnbArrayStrict(res.data);
      if (!arrCheck.ok) {
        enumerationComplete = false;
        enumerationReason = enumerationReason || `${src.basePath}:${arrCheck.error}`;
        break;
      }
      const arr = arrCheck.items;
      const rawPageLen = arr.length;
      rawCountInSource += rawPageLen;
      for (const r of arr) {
        if (!r || typeof r !== 'object' || Array.isArray(r)) {
          enumerationComplete = false;
          enumerationReason = enumerationReason || `${src.basePath}:malformed-repo-entry`;
          continue;
        }
        // P0-2 & P1-1: Track BOTH normalized path AND non-empty scalar stable ID per source BEFORE public/private filtering!
        let rawSlug = String(r.full_path || r.path || r.slug || '').trim().replace(/^\/+|\/+$/g, '');
        if (!rawSlug && src.group && r.name) rawSlug = `${src.group}/${String(r.name).trim()}`;
        const rawStable = extractRepoStableId('cnb', r);
        const normPathKey = rawSlug ? rawSlug.toLowerCase() : '';
        if (normPathKey) {
          if (seenPathsInSource.has(normPathKey)) {
            hasSourceDup = true;
          } else {
            seenPathsInSource.add(normPathKey);
          }
        }
        if (rawStable) {
          if (seenIdsInSource.has(rawStable)) {
            hasSourceDup = true;
          } else {
            seenIdsInSource.add(rawStable);
          }
        }
        const visCheck = extractStrictCnbVisibility(r);
        if (!visCheck.ok) {
          unknownVisibilityCount += 1;
          continue;
        }
        if (visCheck.vis !== 'private') continue;

        const slug = rawSlug;
        if (!slug || !REPO_SLUG_RE.test(slug)) {
          enumerationComplete = false;
          enumerationReason = enumerationReason || `${src.basePath}:malformed-private-repo-entry`;
          continue;
        }
        const lastSlash = slug.lastIndexOf('/');
        const rOwner = slug.slice(0, lastSlash);
        const rName = slug.slice(lastSlash + 1);
        if (ownerFilter && rOwner.toLowerCase() !== ownerFilter.toLowerCase() && !slug.toLowerCase().startsWith(`${ownerFilter.toLowerCase()}/`)) {
          continue;
        }
        const key = slug.toLowerCase();
        if (dedup.has(key)) continue;
        if (dedup.size >= 500) {
          enumerationComplete = false;
          enumerationReason = enumerationReason || 'repos-cap-500';
          break;
        }
        dedup.set(key, {
          slug,
          owner: rOwner,
          name: rName,
          repoStableId: rawStable,
          branch: String(r.default_branch || r.head_ref || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH,
          private: true,
          updatedAt: String(r.last_updated_at || r.updated_at || r.last_update_time || r.created_at || ''),
          description: String(r.description || '').slice(0, 140),
          isCloudDive: false,
          trustedAutoAttach: false,
          classification: 'unprobed',
          untrustedReason: '',
          templateSha: '',
          probeState: 'unprobed',
          probeError: '',
          alreadyBoundProfileId: boundMap.get(key) || '',
          detected: null,
        });
      }
      if (hasSourceDup) {
        enumerationComplete = false;
        enumerationReason = enumerationReason || `${src.basePath}:source-duplicate`;
      }
      const pgHdr = parseCnbPaginationHeadersStrict(res.headers, page);
      if (pgHdr.malformed) {
        enumerationComplete = false;
        enumerationReason = enumerationReason || `${src.basePath}:malformed-pagination-header`;
        break;
      }
      const hasMore = res.data?.has_more === true || res.data?.hasMore === true || (pgHdr.nextPage !== null && pgHdr.nextPage > page) || pgHdr.hasNextLink;
      const explicitDone = res.data?.has_more === false || res.data?.hasMore === false;
      const rawTotal = res.data?.total ?? res.data?.total_count;
      const hasRawTotal = rawTotal !== undefined && rawTotal !== null;
      const totalNum = typeof rawTotal === 'number' && Number.isSafeInteger(rawTotal) && rawTotal >= 0 ? rawTotal : null;
      if (hasRawTotal && (totalNum === null || totalNum < rawPageLen)) {
        enumerationComplete = false;
        enumerationReason = enumerationReason || `${src.basePath}:contradictory-total`;
        break;
      }
      if (totalNum !== null) {
        if (knownTotal !== null && knownTotal !== totalNum) {
          enumerationComplete = false;
          enumerationReason = enumerationReason || `${src.basePath}:contradictory-total`;
          break;
        }
        knownTotal = totalNum;
      }
      // P0-2 & P1-1: Base pagination continuation on RAW page length BEFORE public-repo filtering, preserve knownTotal across pages, AND verify unique path+ID coverage inside this source!
      const uniqueTrackedInSource = Math.min(
        seenPathsInSource.size > 0 ? seenPathsInSource.size : rawCountInSource,
        seenIdsInSource.size > 0 ? seenIdsInSource.size : rawCountInSource,
      );
      const needByTotal = knownTotal !== null && (rawCountInSource < knownTotal || uniqueTrackedInSource < knownTotal);
      const shouldNext = hasMore || needByTotal || (!explicitDone && rawPageLen >= cnbRepoPageSize);
      if (!shouldNext) {
        if (hasSourceDup || (knownTotal !== null && (rawCountInSource !== knownTotal || uniqueTrackedInSource !== knownTotal))) {
          enumerationComplete = false;
          enumerationReason = enumerationReason || `${src.basePath}:${hasSourceDup ? 'source-duplicate' : 'total-mismatch'}`;
        }
        break;
      }
      if (rawPageLen === 0 || page === 10) {
        enumerationComplete = false;
        enumerationReason = enumerationReason || `${src.basePath}:${page === 10 ? 'pagination-cap' : 'empty-next-page'}`;
        break;
      }
    }
  });

  const repoList = [...dedup.values()];
  const candidates = pickProbeCandidates(repoList, maxProbeCandidates);
  const probeDeadline = Math.min(Date.now() + rawProbeBudgetMs, effectiveDeadline);
  await mapWithConcurrency(candidates, 4, async (item) => {
    const firstTimeoutMs = probeTimeout(10000, probeDeadline, 'discover_cnb_probe');
    if (firstTimeoutMs <= 0) return;
    try {
      const ymlRes = await cnbApi(
        'GET',
        `/${encodeSlugPath(item.slug)}/-/git/contents/.cnb.yml?ref=${encodeURIComponent(item.branch)}`,
        { ...apiOpts, timeoutMs: firstTimeoutMs },
      );
      if (ymlRes.status === 200 && ymlRes.data?.content && !ymlRes.truncated && !isCnbBusinessErrorPayload(ymlRes.data)) {
        const raw = String(ymlRes.data.encoding || 'base64').toLowerCase() === 'base64'
          ? base64ToUtf8(ymlRes.data.content)
          : String(ymlRes.data.content);
        const meta = parseCnbYmlMetadata(raw);
        item.isCloudDive = meta.isCloudDive;
        item.trustedAutoAttach = Boolean(meta.trustedAutoAttach);
        item.classification = meta.classification || (meta.isCloudDive ? 'suspect_untrusted_clouddive' : 'confirmed_non_clouddive');
        item.untrustedReason = meta.untrustedReason || '';
        item.templateSha = computeTemplateShaDigest(ymlRes.data);
        item.probeState = meta.isCloudDive ? 'confirmed_clouddive' : 'confirmed_empty';
        item.detected = meta;
      } else if (ymlRes.status === 404) {
        // P0-2: Generic 404 MUST verify target branch exists before classifying as confirmed_non_clouddive!
        const msgLower = String(ymlRes.data?.message || ymlRes.data?.errmsg || '').toLowerCase();
        if (msgLower.includes('branch') || msgLower.includes('reference') || msgLower.includes('revision') || msgLower.includes('ref not found')) {
          item.isCloudDive = false;
          item.trustedAutoAttach = false;
          item.classification = 'probe_failed';
          item.probeState = 'probe_failed';
          item.probeError = 'Branch/ref not found';
        } else {
          const brTimeoutMs = probeTimeout(8000, probeDeadline, 'discover_cnb_probe_branch');
          if (brTimeoutMs <= 0) return;
          const brRes = await cnbApi(
            'GET',
            `/${encodeSlugPath(item.slug)}/-/git/branches/${encodeURIComponent(item.branch)}`,
            { ...apiOpts, timeoutMs: brTimeoutMs },
          );
          const brOk =
            brRes.status === 200 &&
            !brRes.truncated &&
            !isCnbBusinessErrorPayload(brRes.data) &&
            brRes.data &&
            typeof brRes.data === 'object' &&
            String(brRes.data.name || brRes.data.branch || '').trim() === item.branch;
          if (brOk) {
            item.isCloudDive = false;
            item.trustedAutoAttach = false;
            item.classification = 'confirmed_non_clouddive';
            item.probeState = 'confirmed_empty';
          } else {
            item.isCloudDive = false;
            item.trustedAutoAttach = false;
            item.classification = 'probe_failed';
            item.probeState = 'probe_failed';
            item.probeError = `Branch '${item.branch}' unverified on 404 (HTTP ${brRes.status})`;
          }
        }
      } else {
        item.isCloudDive = false;
        item.trustedAutoAttach = false;
        item.classification = 'probe_failed';
        item.probeState = 'probe_failed';
        item.probeError = ymlRes.truncated ? 'Response truncated' : `HTTP ${ymlRes.status}`;
      }
    } catch (err) {
      if (err instanceof PluginError && err.code === 'BOOT_TIMEOUT') throw err;
      item.isCloudDive = false;
      item.trustedAutoAttach = false;
      item.classification = 'probe_failed';
      item.probeState = 'probe_failed';
      item.probeError = err instanceof Error ? err.message : String(err);
    }
  });

  const sortedRepos = sortDiscoveredRepos(repoList);
  const summary = summarizeProbeOutcomes(sortedRepos);
  return {
    ok: true,
    backend: 'cnb',
    account: { login, name: displayName },
    // P0-3: suggestedOwner is non-empty ONLY when ownersComplete && !ownersUnknown && owners.length === 1!
    suggestedOwner: ownersComplete && !ownersUnknown && owners.length === 1 ? owners[0] : '',
    owners,
    ownersComplete,
    ownersUnknown,
    ...(ownersError ? { ownersError } : {}),
    needsOrgCreation: ownersComplete && !ownersUnknown && owners.length === 0,
    enumerationComplete,
    ...(enumerationReason ? { enumerationReason } : {}),
    unknownVisibilityCount,
    repos: sortedRepos,
    ...summary,
  };
}

function extractScalarRepoId(raw) {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? String(raw) : '';
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : '';
  }
  return '';
}

function extractRepoStableId(backend, repoMeta) {
  if (!repoMeta || typeof repoMeta !== 'object' || Array.isArray(repoMeta)) return '';
  if (backend === 'github') {
    return extractScalarRepoId(repoMeta.id);
  }
  return (
    extractScalarRepoId(repoMeta.id) ||
    extractScalarRepoId(repoMeta.repo_id) ||
    extractScalarRepoId(repoMeta.repoId)
  );
}

function extractRepoSlugFromMeta(backend, repoMeta) {
  if (!repoMeta || typeof repoMeta !== 'object' || Array.isArray(repoMeta)) return '';
  const candidates =
    backend === 'github'
      ? [repoMeta.full_name]
      : [repoMeta.full_path, repoMeta.path, repoMeta.slug];
  for (const raw of candidates) {
    if (typeof raw === 'string') {
      const cleaned = raw.trim().replace(/^\/+|\/+$/g, '');
      if (cleaned) return cleaned;
    }
  }
  return '';
}

function isBranchesResponsePaginatedOrTruncated(res, arr, pageLimit = 100) {
  if (!res || res.truncated === true) return true;
  const headers = res.headers && typeof res.headers === 'object' ? res.headers : {};
  const headerVal = (name) => {
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (String(k).toLowerCase() === lower) return String(v ?? '').trim();
    }
    return '';
  };
  const link = headerVal('link');
  if (link && /rel=["']?next["']?/i.test(link)) return true;
  const nextPage = headerVal('x-next-page');
  if (nextPage && nextPage !== '0' && nextPage !== 'false') return true;
  for (const hName of ['x-total', 'x-total-count', 'x-page-total']) {
    const raw = headerVal(hName);
    if (/^\d+$/.test(raw) && Number(raw) > arr.length) return true;
  }
  if (res.data && typeof res.data === 'object' && !Array.isArray(res.data)) {
    const d = res.data;
    if (d.has_more === true || d.hasMore === true || (d.next_page && String(d.next_page) !== '0')) return true;
    const total = Number(d.total ?? d.total_count ?? d.totalCount);
    if (Number.isFinite(total) && total > arr.length) return true;
  }
  if (arr.length >= pageLimit) return true;
  return false;
}

async function inspectBranchesList({ backend, fullRepo, apiOpts }) {
  const PAGE_LIMIT = 100;
  try {
    let res;
    if (backend === 'github') {
      const [oEnc, nEnc] = splitGithubRepo(fullRepo);
      res = await githubApi('GET', `/repos/${oEnc}/${nEnc}/branches?per_page=${PAGE_LIMIT}`, apiOpts);
    } else {
      res = await cnbApi('GET', `/${encodeSlugPath(fullRepo)}/-/git/branches?page=1&page_size=${PAGE_LIMIT}`, apiOpts);
    }
    if (res.status !== 200) {
      return { trusted: false, names: [], status: res.status, error: `Branches list HTTP ${res.status}` };
    }
    if (res.truncated) {
      return { trusted: false, names: [], status: 200, error: 'Branches list response was truncated' };
    }
    let arr = null;
    if (backend === 'github') {
      if (Array.isArray(res.data)) arr = res.data;
    } else if (Array.isArray(res.data)) {
      arr = res.data;
    } else if (res.data && typeof res.data === 'object') {
      const d = res.data;
      const hasErr =
        d.ok === false ||
        Boolean(d.error) ||
        Boolean(d.errmsg) ||
        (d.errcode !== undefined && d.errcode !== null && d.errcode !== 0 && d.errcode !== '0');
      if (!hasErr) {
        if (Array.isArray(d.list)) arr = d.list;
        else if (Array.isArray(d.data)) arr = d.data;
        else if (Array.isArray(d.branches)) arr = d.branches;
      }
    }
    if (!Array.isArray(arr)) {
      return { trusted: false, names: [], status: 200, error: 'Invalid branches list payload (expected array)' };
    }
    const names = [];
    for (const item of arr) {
      const n = typeof item === 'string' ? item.trim() : typeof item?.name === 'string' ? item.name.trim() : '';
      if (!n) {
        return { trusted: false, names: [], status: 200, error: 'Malformed branch entry in branches list' };
      }
      if (!names.includes(n)) names.push(n);
    }
    const paginatedTruncated = isBranchesResponsePaginatedOrTruncated(res, arr, PAGE_LIMIT);
    if (paginatedTruncated) {
      return {
        trusted: false,
        paginatedTruncated: true,
        names,
        status: 200,
        error: 'Branches list is paginated or truncated; refusing to infer repository emptiness or sole branch.',
      };
    }
    return { trusted: true, paginatedTruncated: false, names, status: 200 };
  } catch (err) {
    return {
      trusted: false,
      names: [],
      status: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function verifyExactBranch({ backend, fullRepo, branch, apiOpts }) {
  const cleanBranch = String(branch || '').trim();
  if (!cleanBranch) {
    return { verified: false, exists: false, status: 0, error: 'Empty branch name' };
  }
  try {
    let res;
    if (backend === 'github') {
      const [oEnc, nEnc] = splitGithubRepo(fullRepo);
      res = await githubApi('GET', `/repos/${oEnc}/${nEnc}/branches/${encodeURIComponent(cleanBranch)}`, apiOpts);
    } else {
      res = await cnbApi('GET', `/${encodeSlugPath(fullRepo)}/-/git/branches/${encodeURIComponent(cleanBranch)}`, apiOpts);
    }
    if (res.status === 404) {
      return { verified: true, exists: false, status: 404 };
    }
    if (res.status !== 200 || res.truncated) {
      return {
        verified: false,
        exists: false,
        status: res.status || 0,
        error: res.truncated ? `Branch '${cleanBranch}' response truncated` : `Branch '${cleanBranch}' lookup HTTP ${res.status || 0}`,
      };
    }
    const d = res.data;
    if (!d || typeof d !== 'object' || Array.isArray(d)) {
      return {
        verified: false,
        exists: false,
        status: 200,
        error: `Branch '${cleanBranch}' lookup returned invalid JSON payload`,
      };
    }
    const hasErrorBody =
      d.ok === false ||
      d.success === false ||
      Boolean(d.error) ||
      Boolean(d.errmsg) ||
      (d.errcode !== undefined && d.errcode !== null && d.errcode !== 0 && d.errcode !== '0') ||
      (d.code !== undefined && d.code !== null && d.code !== 0 && d.code !== '0');
    if (hasErrorBody) {
      return {
        verified: false,
        exists: false,
        status: 200,
        error: `Branch '${cleanBranch}' lookup returned HTTP 200 error payload: ${String(d.error || d.errmsg || d.message || d.errcode || d.code || 'ok:false')}`,
      };
    }
    const returnedName = typeof d.name === 'string' ? d.name.trim() : '';
    if (returnedName !== cleanBranch) {
      return {
        verified: false,
        exists: false,
        status: 200,
        error: `Exact branch verification failed: expected '${cleanBranch}', got '${returnedName || '<missing>'}'`,
      };
    }
    return { verified: true, exists: true, status: 200, data: d };
  } catch (err) {
    return {
      verified: false,
      exists: false,
      status: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// Unified branch resolution & template probe shared by opInspectExistingRepo, opAttachExistingRepo, and opInitRepo:
// - Keeps explicitBranch unset until resolution finishes
// - Validates branches list structure + pagination completeness before trusting 0 or 1 branch
// - Always calls exact branch endpoint verifying name === branch (defeating tag/commit SHA impersonation on 200 and ambiguous 404)
// - Validates non-empty valid template content (and strict JSON for GitHub)
async function resolveBranchAndProbeTemplate({ backend, fullRepo, explicitBranch = '', repoMeta = {}, apiOpts }) {
  const cleanExplicit = String(explicitBranch || '').trim();
  const repoDefaultBranch = backend === 'github'
    ? String(repoMeta?.default_branch || '').trim()
    : String(repoMeta?.default_branch || repoMeta?.head_ref || '').trim();
  const repoStableId = extractRepoStableId(backend, repoMeta);
  const emptyDetected = backend === 'github'
    ? { isCloudDive: false, cpus: null, machine: '', resolution: DEFAULT_RESOLUTION, stateTag: DEFAULT_STATE_TAG, port: DEFAULT_PORT }
    : { isCloudDive: false, cpus: null, resolution: DEFAULT_RESOLUTION, stateTag: DEFAULT_STATE_TAG, port: DEFAULT_PORT, secretsRepo: '', secretsBranch: DEFAULT_BRANCH, secretsFile: '' };

  let targetBranch = cleanExplicit || repoDefaultBranch;
  let emptyRepoConfirmed = false;
  let branchListCache = null;

  const getBranchesList = async () => {
    if (!branchListCache) {
      branchListCache = await inspectBranchesList({ backend, fullRepo, apiOpts });
    }
    return branchListCache;
  };

  if (!targetBranch) {
    const list = await getBranchesList();
    if (!list.trusted) {
      return {
        branch: '',
        repoDefaultBranch,
        repoStableId,
        emptyRepoConfirmed: false,
        branchVerified: false,
        probeState: 'probe_failed',
        probeError: t(
          `仓库 ${fullRepo} 未配置默认分支且分支列表不可信（${list.error || '分页/截断或异常'}），拒绝盲目默认 main。`,
          `Repo ${fullRepo} has no default branch and branches list is untrusted (${list.error || 'truncated/error'}); refusing to guess branch.`,
        ),
        detected: emptyDetected,
        templateRes: null,
      };
    }
    if (list.names.length === 0) {
      return {
        branch: DEFAULT_BRANCH,
        repoDefaultBranch,
        repoStableId,
        emptyRepoConfirmed: true,
        branchVerified: false,
        probeState: 'confirmed_empty',
        probeError: '',
        detected: emptyDetected,
        templateRes: null,
      };
    }
    if (list.names.length > 1) {
      return {
        branch: '',
        repoDefaultBranch,
        repoStableId,
        emptyRepoConfirmed: false,
        branchVerified: false,
        probeState: 'probe_failed',
        errorCode: 'AMBIGUOUS_BRANCH',
        branches: list.names,
        probeError: t(
          `仓库 ${fullRepo} 无默认分支且存在多个分支（${list.names.slice(0, 6).join(', ')}），请显式指定目标分支。`,
          `Repo ${fullRepo} has no default branch and multiple branches (${list.names.slice(0, 6).join(', ')}); specify branch explicitly.`,
        ),
        detected: emptyDetected,
        templateRes: null,
      };
    }
    targetBranch = list.names[0];
  }

  // Always call exact branch verification (defeats tag/commit SHA impersonating 200 and ambiguous 404!)
  const exact = await verifyExactBranch({ backend, fullRepo, branch: targetBranch, apiOpts });
  if (!exact.verified) {
    return {
      branch: targetBranch,
      repoDefaultBranch,
      repoStableId,
      emptyRepoConfirmed: false,
      branchVerified: false,
      probeState: 'probe_failed',
      probeError: t(
        `精确核验分支「${targetBranch}」失败（${exact.error || `HTTP ${exact.status || 0}`}），已拒绝继续探测。`,
        `Exact branch verification failed for '${targetBranch}' (${exact.error || `HTTP ${exact.status || 0}`}).`,
      ),
      detected: emptyDetected,
      templateRes: null,
    };
  }
  if (!exact.exists) {
    // Only a trusted, non-truncated 0-branch repository may be treated as confirmed empty!
    const list = await getBranchesList();
    if (list.trusted && list.names.length === 0) {
      emptyRepoConfirmed = true;
      return {
        branch: targetBranch,
        repoDefaultBranch,
        repoStableId,
        emptyRepoConfirmed: true,
        branchVerified: false,
        probeState: 'confirmed_empty',
        probeError: '',
        detected: emptyDetected,
        templateRes: null,
      };
    }
    return {
      branch: targetBranch,
      repoDefaultBranch,
      repoStableId,
      emptyRepoConfirmed: false,
      branchVerified: false,
      probeState: 'probe_failed',
      probeError: t(
        `目标分支「${targetBranch}」不存在于 ${fullRepo}（精确分支接口返回 404${!list.trusted ? `；分支列表校验失败：${list.error || 'untrusted'}` : `；仓库已有分支：${list.names.slice(0, 6).join(', ')}`}），拒绝当作空仓或接受同名 tag/SHA。`,
        `Target branch '${targetBranch}' does not exist in ${fullRepo} (exact branch 404${!list.trusted ? `; branches list untrusted: ${list.error || 'untrusted'}` : `; existing branches: ${list.names.slice(0, 6).join(', ')}`}); refusing to treat as empty or accept tag/SHA.`,
      ),
      detected: emptyDetected,
      templateRes: null,
    };
  }

  // Branch is strictly verified to exist (name === targetBranch); now probe template file on that exact branch.
  try {
    if (backend === 'github') {
      const [oEnc, nEnc] = splitGithubRepo(fullRepo);
      const dcRes = await githubApi(
        'GET',
        `/repos/${oEnc}/${nEnc}/contents/.devcontainer/devcontainer.json?ref=${encodeURIComponent(targetBranch)}`,
        apiOpts,
      );
      if (dcRes.status === 200) {
        if (dcRes.truncated || typeof dcRes.data?.content !== 'string') {
          return {
            branch: targetBranch,
            repoDefaultBranch,
            repoStableId,
            emptyRepoConfirmed: false,
            branchVerified: true,
            probeState: 'probe_failed',
            probeError: t('读取 .devcontainer/devcontainer.json 内容缺失或响应被截断。', '.devcontainer/devcontainer.json content missing or truncated.'),
            detected: emptyDetected,
            templateRes: dcRes,
          };
        }
        const raw = String(dcRes.data.encoding || 'base64').toLowerCase() === 'base64'
          ? base64ToUtf8(dcRes.data.content)
          : String(dcRes.data.content);
        if (!raw.trim()) {
          return {
            branch: targetBranch,
            repoDefaultBranch,
            repoStableId,
            emptyRepoConfirmed: false,
            branchVerified: true,
            probeState: 'probe_failed',
            probeError: t('检测到 .devcontainer/devcontainer.json 为空内容，拒绝当作空仓覆盖。', '.devcontainer/devcontainer.json is empty; refusing to treat as empty repo.'),
            detected: emptyDetected,
            templateRes: dcRes,
          };
        }
        const detected = parseDevcontainerMetadata(raw);
        if (detected.parseError) {
          return {
            branch: targetBranch,
            repoDefaultBranch,
            repoStableId,
            emptyRepoConfirmed: false,
            branchVerified: true,
            probeState: 'probe_failed',
            probeError: t('检测到 .devcontainer/devcontainer.json 存在但 JSON 已损坏，拒绝当作空仓覆盖。', 'Existing .devcontainer/devcontainer.json is corrupted/invalid JSON; refusing to treat as empty.'),
            detected,
            templateRes: dcRes,
          };
        }
        return {
          branch: targetBranch,
          repoDefaultBranch,
          repoStableId,
          emptyRepoConfirmed: false,
          branchVerified: true,
          probeState: detected.isCloudDive ? 'confirmed_clouddive' : 'confirmed_empty',
          trustedAutoAttach: Boolean(detected.trustedAutoAttach),
          classification: detected.classification || (detected.isCloudDive ? 'suspect_untrusted_clouddive' : 'confirmed_non_clouddive'),
          ...(detected.untrustedReason ? { untrustedReason: detected.untrustedReason } : {}),
          templateSha: computeTemplateShaDigest(dcRes.data, raw),
          probeError: '',
          detected,
          templateRes: dcRes,
        };
      }
      if (dcRes.status === 404) {
        const msgLower = String(dcRes.data?.message || '').toLowerCase();
        if (msgLower.includes('no commit found for the ref') || msgLower.includes('branch not found') || msgLower.includes('ref not found')) {
          return {
            branch: targetBranch,
            repoDefaultBranch,
            repoStableId,
            emptyRepoConfirmed: false,
            branchVerified: false,
            probeState: 'probe_failed',
            probeError: String(dcRes.data?.message || `Branch '${targetBranch}' not found`),
            detected: emptyDetected,
            templateRes: dcRes,
          };
        }
        return {
          branch: targetBranch,
          repoDefaultBranch,
          repoStableId,
          emptyRepoConfirmed: false,
          branchVerified: true,
          probeState: 'confirmed_empty',
          probeError: '',
          detected: emptyDetected,
          templateRes: dcRes,
        };
      }
      return {
        branch: targetBranch,
        repoDefaultBranch,
        repoStableId,
        emptyRepoConfirmed: false,
        branchVerified: true,
        probeState: 'probe_failed',
        probeError: `HTTP ${dcRes.status}`,
        detected: emptyDetected,
        templateRes: dcRes,
      };
    }

    // CNB .cnb.yml probe
    const ymlRes = await cnbApi(
      'GET',
      `/${encodeSlugPath(fullRepo)}/-/git/contents/.cnb.yml?ref=${encodeURIComponent(targetBranch)}`,
      apiOpts,
    );
    if (ymlRes.status === 200) {
      if (ymlRes.truncated || typeof ymlRes.data?.content !== 'string') {
        return {
          branch: targetBranch,
          repoDefaultBranch,
          repoStableId,
          emptyRepoConfirmed: false,
          branchVerified: true,
          probeState: 'probe_failed',
          probeError: t('读取 .cnb.yml 内容缺失或响应被截断。', '.cnb.yml content missing or truncated.'),
          detected: emptyDetected,
          templateRes: ymlRes,
        };
      }
      const raw = String(ymlRes.data.encoding || 'base64').toLowerCase() === 'base64'
        ? base64ToUtf8(ymlRes.data.content)
        : String(ymlRes.data.content);
      if (!raw.trim()) {
        return {
          branch: targetBranch,
          repoDefaultBranch,
          repoStableId,
          emptyRepoConfirmed: false,
          branchVerified: true,
          probeState: 'probe_failed',
          probeError: t('检测到 .cnb.yml 为空内容，拒绝当作空仓覆盖。', '.cnb.yml is empty; refusing to treat as empty repo.'),
          detected: emptyDetected,
          templateRes: ymlRes,
        };
      }
      const detected = parseCnbYmlMetadata(raw);
      return {
        branch: targetBranch,
        repoDefaultBranch,
        repoStableId,
        emptyRepoConfirmed: false,
        branchVerified: true,
        probeState: detected.isCloudDive ? 'confirmed_clouddive' : 'confirmed_empty',
        trustedAutoAttach: Boolean(detected.trustedAutoAttach),
        classification: detected.classification || (detected.isCloudDive ? 'suspect_untrusted_clouddive' : 'confirmed_non_clouddive'),
        ...(detected.untrustedReason ? { untrustedReason: detected.untrustedReason } : {}),
        templateSha: computeTemplateShaDigest(ymlRes.data, raw),
        probeError: '',
        detected,
        templateRes: ymlRes,
      };
    }
    if (ymlRes.status === 404) {
      const msgLower = String(ymlRes.data?.message || ymlRes.data?.errmsg || '').toLowerCase();
      if (msgLower.includes('branch') || msgLower.includes('reference') || msgLower.includes('revision') || msgLower.includes('ref not found')) {
        return {
          branch: targetBranch,
          repoDefaultBranch,
          repoStableId,
          emptyRepoConfirmed: false,
          branchVerified: false,
          probeState: 'probe_failed',
          probeError: String(ymlRes.data?.message || ymlRes.data?.errmsg || `Branch '${targetBranch}' not found`),
          detected: emptyDetected,
          templateRes: ymlRes,
        };
      }
      return {
        branch: targetBranch,
        repoDefaultBranch,
        repoStableId,
        emptyRepoConfirmed: false,
        branchVerified: true,
        probeState: 'confirmed_empty',
        probeError: '',
        detected: emptyDetected,
        templateRes: ymlRes,
      };
    }
    return {
      branch: targetBranch,
      repoDefaultBranch,
      repoStableId,
      emptyRepoConfirmed: false,
      branchVerified: true,
      probeState: 'probe_failed',
      probeError: `HTTP ${ymlRes.status}`,
      detected: emptyDetected,
      templateRes: ymlRes,
    };
  } catch (err) {
    return {
      branch: targetBranch,
      repoDefaultBranch,
      repoStableId,
      emptyRepoConfirmed: false,
      branchVerified: true,
      probeState: 'probe_failed',
      probeError: err instanceof Error ? err.message : String(err),
      detected: emptyDetected,
      templateRes: null,
    };
  }
}

async function opInspectExistingRepo(cfg, params = {}, { callId } = {}) {
  const backend = params.backend === 'github' ? 'github' : 'cnb';
  const fullRepo = normalizeRepoSlug(params.repo);
  const lastSlash = fullRepo.lastIndexOf('/');
  const owner = fullRepo.slice(0, lastSlash);
  const rawScope = String(params.vaultScope || '').trim();
  const vaultScope = rawScope && rawScope !== DEFAULT_VAULT_SCOPE ? validateIsolatedVaultScope(rawScope) : '';
  const ephemeralToken = !vaultScope && typeof params.ephemeralToken === 'string' ? params.ephemeralToken.trim() : '';
  const apiOpts = { callId, vaultScope, ephemeralToken, timeoutMs: 15000 };
  const explicitBranch = String(params.branch || '').trim();

  if (backend === 'github') {
    const [oEnc, nEnc] = splitGithubRepo(fullRepo);
    const repoRes = await githubApi('GET', `/repos/${oEnc}/${nEnc}`, apiOpts);
    if (repoRes.status === 401 || repoRes.status === 403) {
      throw new PluginError('GITHUB_AUTH_FAILED', t(`GitHub 鉴权失败（HTTP ${repoRes.status}）。`, `GitHub auth failed (HTTP ${repoRes.status}).`));
    }
    if (repoRes.status !== 200) {
      throw new PluginError('REPO_NOT_FOUND', t(`无法读取 GitHub 仓库 ${fullRepo}（HTTP ${repoRes.status}）。`, `Cannot access GitHub repo ${fullRepo} (HTTP ${repoRes.status}).`));
    }
    if (typeof repoRes.data?.private !== 'boolean') {
      throw new PluginError('REPO_VISIBILITY_UNKNOWN', t(`安全拦截：GitHub 仓库 ${fullRepo} 未返回明确 private 可见性，拒绝接入！`, `SECURITY REFUSAL: GitHub repo ${fullRepo} did not return explicit private visibility.`));
    }
    if (repoRes.data.private !== true) {
      throw new PluginError('PUBLIC_REPO_REFUSED', t(`安全拦截：${fullRepo} 是公开仓库，严禁接入或写入 CloudDive！`, `SECURITY REFUSAL: ${fullRepo} is a public repository.`));
    }

    const probe = await resolveBranchAndProbeTemplate({
      backend: 'github',
      fullRepo,
      explicitBranch,
      repoMeta: repoRes.data,
      apiOpts,
    });

    const secReady = await readSecretsReadiness();
    const localGatewayTokenPresent = Boolean(secReady.secrets.clouddive_api_token);
    return {
      ok: true,
      backend: 'github',
      repo: fullRepo,
      repoStableId: probe.repoStableId,
      branch: probe.branch,
      emptyRepoConfirmed: probe.emptyRepoConfirmed,
      private: true,
      isCloudDive: probe.probeState === 'confirmed_clouddive',
      trustedAutoAttach: Boolean(probe.trustedAutoAttach),
      classification: probe.classification || (probe.probeState === 'confirmed_clouddive' ? 'suspect_untrusted_clouddive' : 'confirmed_non_clouddive'),
      ...(probe.untrustedReason ? { untrustedReason: probe.untrustedReason } : {}),
      templateSha: probe.templateSha || '',
      probeState: probe.probeState,
      ...(probe.errorCode ? { errorCode: probe.errorCode } : {}),
      ...(probe.branches ? { branches: probe.branches } : {}),
      ...(probe.probeError ? { probeError: probe.probeError } : {}),
      detected: probe.detected,
      localGatewayTokenPresent,
      recommendedAdoptionMode:
        probe.probeState === 'probe_failed'
          ? 'probe-failed'
          : probe.probeState === 'confirmed_clouddive'
            ? (localGatewayTokenPresent && !vaultScope && !ephemeralToken ? 'reuse-local' : 'user-supplied-token')
            : 'init-empty',
    };
  }

  // CNB private check + unified branch & .cnb.yml probe + Worker read-only remote secrets inspection
  const repoRes = await cnbApi('GET', `/${encodeSlugPath(fullRepo)}`, apiOpts);
  if (repoRes.status === 401 || repoRes.status === 403) {
    throw new PluginError('CNB_AUTH_FAILED', t(`CNB 鉴权失败（HTTP ${repoRes.status}）。`, `CNB auth failed (HTTP ${repoRes.status}).`));
  }
  if (repoRes.status !== 200) {
    throw new PluginError('REPO_NOT_FOUND', t(`无法读取 CNB 仓库 ${fullRepo}（HTTP ${repoRes.status}）。`, `Cannot access CNB repo ${fullRepo} (HTTP ${repoRes.status}).`));
  }
  if (repoRes.truncated || isCnbBusinessErrorPayload(repoRes.data)) {
    throw new PluginError(
      'CNB_API_ERROR',
      t(
        `安全拦截：CNB 仓库 ${fullRepo} 元数据返回异常（${repoRes.truncated ? 'truncated' : 'HTTP 200 业务错误'}），拒绝接入！`,
        `SECURITY REFUSAL: CNB repo ${fullRepo} returned ${repoRes.truncated ? 'truncated payload' : 'HTTP 200 business error'}.`,
      ),
    );
  }
  const visCheck = extractStrictCnbVisibility(repoRes.data);
  if (!visCheck.ok) {
    throw new PluginError(
      'REPO_VISIBILITY_UNKNOWN',
      t(
        `安全拦截：CNB 仓库 ${fullRepo} 未返回明确的字符串可见性字段（${visCheck.invalidType ? '类型非法' : '为空'}），拒绝接入！`,
        `SECURITY REFUSAL: CNB repo ${fullRepo} returned ${visCheck.invalidType ? 'non-string' : 'empty'} visibility.`,
      ),
    );
  }
  if (visCheck.vis !== 'private') {
    throw new PluginError('PUBLIC_REPO_REFUSED', t(`安全拦截：${fullRepo} 不是私有仓库（visibility=${visCheck.raw}），严禁接入！`, `SECURITY REFUSAL: ${fullRepo} is not private (visibility=${visCheck.raw}).`));
  }

  const probe = await resolveBranchAndProbeTemplate({
    backend: 'cnb',
    fullRepo,
    explicitBranch,
    repoMeta: repoRes.data,
    apiOpts,
  });

  let secretsInspect = null;
  let secretsInspectError = '';
  const detected = probe.detected;
  const secretsRepo = String(params.secretsRepo || detected.secretsRepo || `${owner}/secrets`).trim();
  const secretsFile = String(params.secretsFile || detected.secretsFile || 'clouddive.yml').trim();
  const secretsBranch = String(detected.secretsBranch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH;

  if (probe.probeState === 'confirmed_clouddive' && cindy.node && typeof cindy.node.request === 'function') {
    try {
      // Global Vault uses action-multiplexed cnb/sync_secrets (zero ghost.json permission changes); isolated uses cnb/inspect_remote_secrets
      const nodeMethod = vaultScope || ephemeralToken ? 'cnb/inspect_remote_secrets' : 'cnb/sync_secrets';
      const nodeParams = {
        ...(nodeMethod === 'cnb/sync_secrets' ? { action: 'inspect' } : {}),
        repo: fullRepo,
        secretsRepo,
        secretsFile,
        branch: secretsBranch,
        ...(params.requireExplicitAllowSlug === true ? { requireExplicitAllowSlug: true } : {}),
        ...(params.verifyAuthenticatedPrivacy === true ? { verifyAuthenticatedPrivacy: true } : {}),
        ...(params.expectedAccountLogin ? { expectedAccountLogin: params.expectedAccountLogin } : {}),
        ...(vaultScope ? { vaultScope } : {}),
        ...(ephemeralToken ? { ephemeralToken } : {}),
      };
      const insp = await cindy.node.request({ method: nodeMethod, params: nodeParams, timeoutMs: 35000 });
      if (insp?.ok && insp.result) {
        secretsInspect = insp.result;
      } else if (insp?.message) {
        secretsInspectError = insp.message;
      }
    } catch (err) {
      secretsInspectError = err instanceof Error ? err.message : String(err);
    }
  }

  let recommendedAdoptionMode = probe.probeState === 'probe_failed' ? 'probe-failed' : 'init-empty';
  if (probe.probeState === 'confirmed_clouddive') {
    if (secretsInspectError) {
      recommendedAdoptionMode = 'inspect-failed';
    } else if (secretsInspect?.exists && secretsInspect?.hasApiToken) {
      recommendedAdoptionMode = !vaultScope && !ephemeralToken && secretsInspect.matchesLocalGatewayToken
        ? 'inherit-global'
        : 'adopt-isolated';
    } else {
      recommendedAdoptionMode = 'sync-api-token-only';
    }
  }

  return {
    ok: true,
    backend: 'cnb',
    repo: fullRepo,
    repoStableId: probe.repoStableId,
    branch: probe.branch,
    emptyRepoConfirmed: probe.emptyRepoConfirmed,
    private: true,
    isCloudDive: probe.probeState === 'confirmed_clouddive',
    trustedAutoAttach: Boolean(probe.trustedAutoAttach),
    classification: probe.classification || (probe.probeState === 'confirmed_clouddive' ? 'suspect_untrusted_clouddive' : 'confirmed_non_clouddive'),
    ...(probe.untrustedReason ? { untrustedReason: probe.untrustedReason } : {}),
    templateSha: probe.templateSha || '',
    probeState: probe.probeState,
    ...(probe.errorCode ? { errorCode: probe.errorCode } : {}),
    ...(probe.branches ? { branches: probe.branches } : {}),
    ...(probe.probeError ? { probeError: probe.probeError } : {}),
    detected: { ...detected, secretsRepo, secretsFile, secretsBranch },
    secretsInspect,
    ...(secretsInspectError ? { secretsInspectError } : {}),
    recommendedAdoptionMode,
  };
}

const BOOTSTRAP_COORD_TTL_MS = 120000;
const LAUNCH_COORD_TTL_MS = 180000;
let coordOpSeq = 0;

function scrubSensitiveErrorText(text) {
  let s = String(text || '');
  if (!s) return '';
  s = s.replace(/https?:\/\/([^:@/\s]+):([^@/\s]+)@/gi, 'https://$1:***@');
  s = s.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]');
  s = s.replace(/\b(CLOUDDIVE_API_TOKEN|CLOUDDIVE_ARCHIVE_KEY|CNB_TOKEN|GH_TOKEN|GITHUB_TOKEN)\s*[:=]\s*['"]?[^\s'",;}{]+['"]?/gi, '$1=[REDACTED]');
  s = s.replace(/\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{12,}\b/g, '[REDACTED_GH_TOKEN]');
  s = s.replace(/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, '[REDACTED_GH_PAT]');
  s = s.replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_API_KEY]');
  return s;
}

function pickSafeErrorFieldsForMcp(details) {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return {};
  const allowed = [
    'backend',
    'repo',
    'branch',
    'profile',
    'profileId',
    'candidates',
    'trustedRepos',
    'suspectRepos',
    'owners',
    'counts',
    'enumerationReason',
    'nextStep',
    'secretsUrl',
    'pendingSecretsSync',
    'reason',
    'stage',
    'lockKey',
    'reconcileRequired',
    'probeState',
    'untrustedReason',
    'gitignoreStatus',
  ];
  const out = {};
  for (const k of allowed) {
    if (details[k] !== undefined) out[k] = details[k];
  }
  return out;
}

function buildBootstrapCoordKey(backend, repoSlug) {
  const b = backend === 'github' ? 'github' : 'cnb';
  const r = String(repoSlug || '').trim().replace(/^\/+|\/+$/g, '').toLowerCase();
  return canonicalCoordKey(`${b}:${r}`);
}

function buildBootstrapIntentCoordKey(backend, owner, baseRepoName = 'clouddive-desktop') {
  const b = backend === 'github' ? 'github' : 'cnb';
  const o = String(owner || '').trim().replace(/^\/+|\/+$/g, '').toLowerCase();
  const leaf = String(baseRepoName || 'clouddive-desktop').trim().replace(/^\/+|\/+$/g, '').toLowerCase();
  return canonicalCoordKey(`intent:${b}:${o}/${leaf}`);
}

function buildLaunchCoordKey(backend, repoSlug, branch) {
  const b = backend === 'github' ? 'github' : 'cnb';
  const r = String(repoSlug || '').trim().replace(/^\/+|\/+$/g, '').toLowerCase();
  const br = String(branch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH;
  return canonicalCoordKey(`${b}:${r}:${br}`);
}

function assertWithinDeadline(deadline, stage = '') {
  if (deadline > 0 && Date.now() >= deadline) {
    throw new PluginError(
      'BOOT_TIMEOUT',
      t(
        `操作已超出截止时间预算（阶段：${stage || 'unknown'}），为防超时后继续产生远端副作用已中止。`,
        `Operation exceeded deadline budget (stage: ${stage || 'unknown'}); aborting before remote write.`,
      ),
      { stage: stage || 'unknown' },
    );
  }
}

function capTimeoutByDeadline(baseMs, deadline) {
  if (!deadline || deadline <= 0) return baseMs;
  const rem = deadline - Date.now();
  if (rem <= 0) {
    throw new PluginError(
      'BOOT_TIMEOUT',
      t('操作截止时间预算已耗尽，拒绝延长超时或继续发起远端请求。', 'Operation deadline budget exhausted; refusing to clamp timeout upwards or issue remote call.'),
    );
  }
  return Math.max(1, Math.min(baseMs, rem));
}

function generateCoordOpId(prefix = 'op') {
  coordOpSeq += 1;
  let rand = '';
  try {
    rand = safeRandomHex(8);
  } catch {
    rand = `${Date.now().toString(36)}${coordOpSeq.toString(36)}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${coordOpSeq}-${rand}`;
}

function assertNoBootstrapConflictOnCfg(latestCfg, lockKey, { ownOpId = '', ownGeneration = 0 } = {}) {
  const map = sanitizePendingCoordMap(latestCfg?._bootstrapPending);
  const cur = map[lockKey];
  if (!cur) return;
  if (ownOpId && cur.opId === ownOpId && cur.generation === ownGeneration) return;
  const now = Date.now();
  if (cur.reconcileRequired === true || (cur.expiresAt <= now && cur.postSent === true)) {
    throw new PluginError(
      'BOOTSTRAP_RECONCILE_REQUIRED',
      t(
        `目标 ${lockKey} 存在未结清的远端创建/引导尝试（stage=${cur.stage || 'unknown'}，reconcile_required），为防重复创建或状态撕裂已拦截；请先核对远端仓库状态后再处理。`,
        `Target '${lockKey}' has an unreconciled remote bootstrap attempt (stage=${cur.stage || 'unknown'}, reconcile_required); refusing blind retry or overwrite.`,
      ),
      { lockKey, stage: cur.stage, postSent: cur.postSent, reconcileRequired: true },
    );
  }
  if (cur.expiresAt > now) {
    throw new PluginError(
      'BOOTSTRAP_IN_PROGRESS',
      t(
        `目标 ${lockKey} 正在执行引导/建档操作（stage=${cur.stage || 'running'}），请等待其完成后重试。`,
        `Target '${lockKey}' has an active bootstrap/init operation in progress (stage=${cur.stage || 'running'}).`,
      ),
      { lockKey, opId: cur.opId, generation: cur.generation, stage: cur.stage, expiresAt: cur.expiresAt },
    );
  }
}

async function acquirePendingCoord(field, lockKey, meta = {}, { ttlMs = BOOTSTRAP_COORD_TTL_MS, allowJournalResumeScope = null } = {}) {
  const isLaunch = field === '_launchPending';
  let acquired = null;
  await mutateKvConfig((latestCfg) => {
    const map = sanitizePendingCoordMap(latestCfg[field]);
    const cur = map[lockKey];
    const now = Date.now();
    if (cur) {
      // Round 10 P1: NEVER allow same-scope journal resume to overwrite/reset a devcontainer reconcile_required lock!
      const isDevcontainerReconcile =
        cur.stage === 'putting_github_devcontainer' || cur.stage === 'devcontainer_reconcile_required';
      const canJournalResume = Boolean(
        !isLaunch &&
          !isDevcontainerReconcile &&
          allowJournalResumeScope &&
          allowJournalResumeScope.profileId &&
          allowJournalResumeScope.vaultScope &&
          cur.kind === 'init_manual_repo' &&
          cur.profileId === allowJournalResumeScope.profileId &&
          cur.vaultScope === allowJournalResumeScope.vaultScope,
      );
      if (cur.reconcileRequired === true || (cur.expiresAt <= now && cur.postSent === true)) {
        if (!canJournalResume) {
          throw new PluginError(
            isLaunch
              ? 'LAUNCH_RECONCILE_REQUIRED'
              : isDevcontainerReconcile
                ? 'DEVCONTAINER_RECONCILE_REQUIRED'
                : 'BOOTSTRAP_RECONCILE_REQUIRED',
            isLaunch
              ? t(
                  `实例目标 ${lockKey} 前次启动请求已发出且租期到期，而平台列表尚未出现运行实例（reconcile_required），为防重复建机已中止自动重发；请稍后检查平台状态。`,
                  `Launch target '${lockKey}' expired after POST with empty platform list (reconcile_required); refusing blind duplicate create/start.`,
                )
              : isDevcontainerReconcile
                ? t(
                    `目标 ${lockKey} 前次写入 .devcontainer/devcontainer.json 缺失合法 content.sha 或结果不明（reconcile_required），禁止普通续作回填未知 SHA 或重发 PUT，请先完成显式对账。`,
                    `Target '${lockKey}' has an unreconciled .devcontainer/devcontainer.json write (DEVCONTAINER_RECONCILE_REQUIRED); refusing normal resume, GET backfill, or retry PUT until reconciled.`,
                  )
                : t(
                    `目标 ${lockKey} 前次建仓/同步请求已发出且状态未核销（reconcile_required），拒绝自动盲目重发；请先核对平台状态。`,
                    `Target '${lockKey}' expired after remote POST (reconcile_required); refusing blind retry.`,
                  ),
            { lockKey, stage: cur.stage, postSent: cur.postSent, reconcileRequired: true },
          );
        }
      } else if (cur.expiresAt > now) {
        throw new PluginError(
          isLaunch ? 'LAUNCH_IN_PROGRESS' : 'BOOTSTRAP_IN_PROGRESS',
          isLaunch
            ? t(
                `实例目标 ${lockKey} 已有另一个启动请求正在进行（stage=${cur.stage || 'launching'}），请稍候重试。`,
                `Launch target '${lockKey}' is already being started by another request (stage=${cur.stage || 'launching'}).`,
              )
            : t(
                `目标 ${lockKey} 已有另一个引导请求正在进行（stage=${cur.stage || 'bootstrapping'}），请稍候重试。`,
                `Target '${lockKey}' is already being bootstrapped by another request (stage=${cur.stage || 'bootstrapping'}).`,
              ),
          { lockKey, opId: cur.opId, generation: cur.generation, stage: cur.stage, expiresAt: cur.expiresAt },
        );
      }
    }
    const nextGeneration = cur ? cur.generation + 1 : 1;
    const opId = generateCoordOpId(isLaunch ? 'launch' : 'boot');
    const entry = {
      opId,
      generation: nextGeneration,
      lockKey,
      kind: String(meta.kind || (isLaunch ? 'launch' : 'bootstrap')),
      backend: meta.backend === 'github' ? 'github' : 'cnb',
      intent: String(meta.intent || ''),
      owner: String(meta.owner || ''),
      repo: String(meta.repo || ''),
      branch: String(meta.branch || ''),
      profileId: String(meta.profileId || ''),
      vaultMode: meta.vaultMode === 'isolated' ? 'isolated' : 'inherit',
      vaultScope: String(meta.vaultScope || ''),
      stage: String(meta.stage || 'acquired'),
      repoStableId: String(meta.repoStableId || ''),
      sn: String(meta.sn || ''),
      postSent: false,
      reconcileRequired: false,
      startedAt: now,
      expiresAt: now + Math.max(5000, Number(ttlMs) || BOOTSTRAP_COORD_TTL_MS),
      updatedAt: now,
    };
    map[lockKey] = entry;
    acquired = { field, lockKey, opId, generation: nextGeneration, entry };
    return { ...latestCfg, [field]: map };
  });
  return acquired;
}

async function advancePendingCoord(coord, patch = {}, { extendTtlMs = 0 } = {}) {
  if (!coord || !coord.field || !coord.lockKey) return null;
  let updatedEntry = null;
  await mutateKvConfig((latestCfg) => {
    const map = sanitizePendingCoordMap(latestCfg[coord.field]);
    const cur = map[coord.lockKey];
    if (!cur || cur.opId !== coord.opId || cur.generation !== coord.generation) {
      throw new PluginError(
        'STALE_OPERATION_FENCED',
        t(
          `并发代次围栏拦截：目标 ${coord.lockKey} 已被更新代次接管（expected gen=${coord.generation}，current gen=${cur?.generation || 0}），已中止迟到操作。`,
          `Stale operation fenced on '${coord.lockKey}' (expected opId=${coord.opId}/gen=${coord.generation}, current opId=${cur?.opId || 'none'}/gen=${cur?.generation || 0}).`,
        ),
        { lockKey: coord.lockKey, expectedGeneration: coord.generation, currentGeneration: cur?.generation || 0 },
      );
    }
    const now = Date.now();
    updatedEntry = {
      ...cur,
      ...patch,
      opId: coord.opId,
      generation: coord.generation,
      lockKey: coord.lockKey,
      postSent: cur.postSent === true || patch.postSent === true,
      updatedAt: now,
      ...(extendTtlMs > 0 ? { expiresAt: now + extendTtlMs } : {}),
    };
    map[coord.lockKey] = updatedEntry;
    return { ...latestCfg, [coord.field]: map };
  });
  return updatedEntry;
}

async function commitAndReleasePendingCoord(coord, mutatorFn) {
  return commitAndReleasePendingCoords(coord ? [coord] : [], mutatorFn);
}

async function advancePendingCoords(coords, patch = {}, opts = {}) {
  const list = (Array.isArray(coords) ? coords : [coords]).filter((c) => c && c.field && c.lockKey);
  if (list.length === 0) return [];
  const out = [];
  for (const c of list) {
    out.push(await advancePendingCoord(c, patch, opts));
  }
  return out;
}

async function commitAndReleasePendingCoords(coords, mutatorFn) {
  const list = (Array.isArray(coords) ? coords : [coords]).filter((c) => c && c.field && c.lockKey);
  if (list.length === 0) {
    return mutateKvConfig(mutatorFn);
  }
  return mutateKvConfig(async (latestCfg) => {
    for (const coord of list) {
      const map = sanitizePendingCoordMap(latestCfg[coord.field]);
      const cur = map[coord.lockKey];
      if (!cur || cur.opId !== coord.opId || cur.generation !== coord.generation) {
        throw new PluginError(
          'STALE_OPERATION_FENCED',
          t(
            `并发代次围栏拦截：提交时目标 ${coord.lockKey} 已被更新代次接管（expected gen=${coord.generation}，current gen=${cur?.generation || 0}），已拒绝落盘并保留新记录。`,
            `Stale commit fenced on '${coord.lockKey}' (expected opId=${coord.opId}/gen=${coord.generation}, current opId=${cur?.opId || 'none'}/gen=${cur?.generation || 0}).`,
          ),
          { lockKey: coord.lockKey, expectedGeneration: coord.generation, currentGeneration: cur?.generation || 0 },
        );
      }
    }
    const draft = await mutatorFn(latestCfg);
    if (draft === null || draft === undefined) return null;
    const nextDraft = { ...draft };
    for (const coord of list) {
      const nextMap = sanitizePendingCoordMap(nextDraft[coord.field] || latestCfg[coord.field]);
      delete nextMap[coord.lockKey];
      nextDraft[coord.field] = nextMap;
    }
    return nextDraft;
  });
}

async function releasePendingCoord(coord, { markReconcileIfPostSent = true, reason = '' } = {}) {
  if (!coord || !coord.field || !coord.lockKey) return { released: false, fenced: false };
  let outcome = { released: false, fenced: false, markedReconcile: false };
  await mutateKvConfig((latestCfg) => {
    const map = sanitizePendingCoordMap(latestCfg[coord.field]);
    const cur = map[coord.lockKey];
    if (!cur || cur.opId !== coord.opId || cur.generation !== coord.generation) {
      // NEVER delete or mutate a newer generation's record!
      outcome = { released: false, fenced: true, markedReconcile: false };
      return null;
    }
    if (markReconcileIfPostSent && cur.postSent === true) {
      // Round 11 P1-2: NEVER overwrite dedicated devcontainer_reconcile_required stage with a generic error code!
      const preservedStage =
        cur.stage === 'devcontainer_reconcile_required' || cur.stage === 'putting_github_devcontainer'
          ? 'devcontainer_reconcile_required'
          : (reason || cur.stage || 'reconcile_required');
      map[coord.lockKey] = {
        ...cur,
        reconcileRequired: true,
        stage: preservedStage,
        updatedAt: Date.now(),
      };
      outcome = { released: false, fenced: false, markedReconcile: true };
    } else {
      delete map[coord.lockKey];
      outcome = { released: true, fenced: false, markedReconcile: false };
    }
    return { ...latestCfg, [coord.field]: map };
  });
  return outcome;
}

async function clearPendingCoordFenced(field, lockKey, expectedOpId, expectedGeneration) {
  let cleared = false;
  await mutateKvConfig((latestCfg) => {
    const map = sanitizePendingCoordMap(latestCfg[field]);
    const cur = map[lockKey];
    if (!cur || cur.opId !== expectedOpId || cur.generation !== expectedGeneration) {
      cleared = false;
      return null;
    }
    delete map[lockKey];
    cleared = true;
    return { ...latestCfg, [field]: map };
  });
  return cleared;
}

async function tryAutoReconcilePendingCoord(field, lockKey, { target = null, callId, deadline = 0 } = {}) {
  const latestCfg = await readKvConfig();
  const map = sanitizePendingCoordMap(latestCfg[field]);
  const cur = map[lockKey];
  if (!cur) return { checked: false, reconciled: false };
  const now = Date.now();
  const needsReconcile = cur.reconcileRequired === true || (cur.expiresAt <= now && cur.postSent === true);
  if (!needsReconcile) return { checked: false, reconciled: false, entry: cur };

  if (cur.postSent !== true) {
    const cleared = await clearPendingCoordFenced(field, lockKey, cur.opId, cur.generation);
    return { checked: true, reconciled: cleared, reason: 'no_post_sent', entry: cur };
  }

  if (field === '_launchPending') {
    // P0-5: Strictly re-verify profile identity, non-empty repoStableId, vaultMode/vaultScope, and verified state BEFORE any outbound query!
    // NEVER probe a deleted-and-recreated unverified profile B or clear A's lock due to an unrelated running workspace!
    const curPid = String(cur.profileId || '').trim();
    const curRepoNorm = cur.repo ? normalizeRepoSlug(cur.repo).toLowerCase() : '';
    const curStableId = String(cur.repoStableId || '').trim();
    const curVaultMode = cur.vaultMode === 'isolated' ? 'isolated' : 'inherit';
    const curVaultScope = curVaultMode === 'isolated'
      ? String(cur.vaultScope || '').trim()
      : DEFAULT_VAULT_SCOPE;
    if (!curPid || !curRepoNorm || !curStableId) {
      return { checked: true, reconciled: false, reason: 'launch_coord_missing_identity', entry: cur };
    }
    const curProf = (latestCfg.profiles || []).find((p) => p.id === curPid);
    if (!curProf || !curProf.repo) {
      return { checked: true, reconciled: false, reason: 'missing_profile', entry: cur };
    }
    const profBackend = curProf.backend === 'github' ? 'github' : 'cnb';
    const profRepoNorm = normalizeRepoSlug(curProf.repo).toLowerCase();
    const profStableId = String(curProf.repoStableId || '').trim();
    const profVaultMode = curProf.vaultMode === 'isolated' ? 'isolated' : 'inherit';
    const profVaultScope = profVaultMode === 'isolated'
      ? String(curProf.vaultScope || '').trim()
      : DEFAULT_VAULT_SCOPE;
    if (
      profBackend !== cur.backend ||
      profRepoNorm !== curRepoNorm ||
      !profStableId ||
      profStableId !== curStableId ||
      profVaultMode !== curVaultMode ||
      profVaultScope !== curVaultScope ||
      curProf.secretBindingUnverified === true ||
      curProf.pendingSecretsSync?.required === true ||
      Boolean(curProf.pendingTokenSave) ||
      curProf.templateDriftFrozen === true
    ) {
      return { checked: true, reconciled: false, reason: 'launch_profile_identity_mismatch', entry: cur };
    }
    const resolved = resolveTargetProfile(latestCfg, { profile: curProf.id, ...(cur.branch ? { branch: cur.branch } : {}) });
    const origVaultScope = curVaultMode === 'isolated' ? curVaultScope : '';
    // Gate via original vaultScope privacy + exact repoStableId BEFORE listing or inspecting SN!
    try {
      const priv = await verifyPrivateRepo(resolved, callId);
      const liveId = String(priv?.repoStableId || '').trim();
      if (!liveId || liveId !== curStableId) {
        return { checked: true, reconciled: false, reason: 'launch_repo_stable_id_mismatch', entry: cur };
      }
    } catch {
      return { checked: true, reconciled: false, reason: 'launch_privacy_verify_failed', entry: cur };
    }

    if (cur.sn) {
      // P0-4: Exact SN reconciliation ONLY: never clear A because some other unrelated workspace is running,
      // and NEVER clear on single 404 or incomplete detail missing name / repository.full_name!
      try {
        const list = await listRunningWorkspaces(resolved, callId, resolved.backend === 'github' ? { includeAllStatuses: true } : {});
        const matchedRunning = (Array.isArray(list?.running) ? list.running : []).find((w) => {
          const wSn = String(w?.sn || '').trim();
          const wRepo = w?.repo ? normalizeRepoSlug(w.repo).toLowerCase() : curRepoNorm;
          return wSn === cur.sn && wRepo === curRepoNorm;
        });
        if (matchedRunning) {
          const cleared = await clearPendingCoordFenced(field, lockKey, cur.opId, cur.generation);
          return { checked: true, reconciled: cleared, reason: 'exact_sn_running_confirmed', sn: cur.sn, entry: cur };
        }
      } catch {}
      try {
        if (resolved.backend === 'github') {
          const info = await githubApi('GET', `/user/codespaces/${encodeURIComponent(cur.sn)}`, {
            callId,
            vaultScope: origVaultScope,
            timeoutMs: capTimeoutByDeadline(10000, deadline),
          });
          // P0-4: NEVER auto-clear on single 404; require HTTP 200 + !truncated + non-empty exact name + non-empty exact repository.full_name + authoritative terminal state!
          if (info.status === 200 && !info.truncated && info.data && typeof info.data === 'object' && !Array.isArray(info.data)) {
            const st = String(info.data.state || '').trim();
            const gotRepo =
              info.data.repository && typeof info.data.repository === 'object' && typeof info.data.repository.full_name === 'string'
                ? normalizeRepoSlug(info.data.repository.full_name).toLowerCase()
                : '';
            const gotName = typeof info.data.name === 'string' ? info.data.name.trim() : '';
            if (gotName === cur.sn && gotRepo === curRepoNorm && GITHUB_ERROR_STATES.has(st)) {
              const cleared = await clearPendingCoordFenced(field, lockKey, cur.opId, cur.generation);
              return { checked: true, reconciled: cleared, reason: `github_terminal_${st}`, entry: cur };
            }
          }
        } else {
          const binfo = await cnbApi('GET', `/${encodeSlugPath(resolved.repo)}/-/build/status/${encodeURIComponent(cur.sn)}`, {
            callId,
            vaultScope: origVaultScope,
            timeoutMs: capTimeoutByDeadline(10000, deadline),
          });
          const validCnb = binfo.status === 200 && !binfo.truncated && !isCnbBusinessErrorPayload(binfo.data) && binfo.data && typeof binfo.data === 'object';
          const gotSn = validCnb && typeof binfo.data.sn === 'string' ? binfo.data.sn.trim() : '';
          const bst = validCnb ? String(binfo.data.status || '').toLowerCase() : '';
          // P0-3: Strictly require NON-EMPTY exact gotSn === cur.sn on CNB terminal reconcile (never clear on missing sn)!
          if (validCnb && Boolean(gotSn) && gotSn === cur.sn && ['error', 'failed', 'cancel'].includes(bst)) {
            const cleared = await clearPendingCoordFenced(field, lockKey, cur.opId, cur.generation);
            return { checked: true, reconciled: cleared, reason: `cnb_terminal_${bst}`, entry: cur };
          }
        }
      } catch {}
      return { checked: true, reconciled: false, reason: 'launch_outcome_unconfirmed', entry: cur };
    }

    // P0-4: When POST timed out without returning an SN, NEVER auto-clear even if a running workspace exists
    // (another session's workspace cannot prove the fate of this timed-out POST)! Require explicit manual clear.
    return { checked: true, reconciled: false, reason: 'launch_sn_unknown_manual_clear_required', entry: cur };
  }

  // _bootstrapPending authoritative check (P0-4 & P0-5):
  // Round 11 P1-2: NEVER auto-clear a devcontainer_reconcile_required / putting_github_devcontainer lock via generic reconcile!
  if (cur.stage === 'devcontainer_reconcile_required' || cur.stage === 'putting_github_devcontainer') {
    return { checked: true, reconciled: false, reason: 'explicit_devcontainer_reconcile_required', entry: cur };
  }
  // 1. Only auto-clear if matching committed profile matches exact profileId + backend + repo + vaultMode + vaultScope + non-empty repoStableId (when recorded)!
  // 2. For postSent:true (timed-out create POST), ALWAYS probe with original vaultScope AND NEVER auto-clear on single HTTP 404!
  const checkRepo = String(cur.repo || '').trim();
  const checkRepoNorm = checkRepo ? normalizeRepoSlug(checkRepo).toLowerCase() : '';
  const curBootVaultMode = cur.vaultMode === 'isolated' ? 'isolated' : 'inherit';
  const curBootVaultScope = curBootVaultMode === 'isolated'
    ? String(cur.vaultScope || '').trim()
    : DEFAULT_VAULT_SCOPE;
  const origBootScope = curBootVaultMode === 'isolated' && curBootVaultScope && curBootVaultScope !== DEFAULT_VAULT_SCOPE
    ? curBootVaultScope
    : '';
  const curBootStableId = String(cur.repoStableId || '').trim();
  const profiles = Array.isArray(latestCfg.profiles) ? latestCfg.profiles : [];
  if (cur.profileId) {
    const matchedProf = profiles.find((p) => {
      if (!p || p.id !== cur.profileId) return false;
      const pBackend = p.backend === 'github' ? 'github' : 'cnb';
      const pRepoNorm = p.repo ? normalizeRepoSlug(p.repo).toLowerCase() : '';
      const pVaultMode = p.vaultMode === 'isolated' ? 'isolated' : 'inherit';
      const pVaultScope = pVaultMode === 'isolated' ? String(p.vaultScope || '').trim() : DEFAULT_VAULT_SCOPE;
      const pStableId = String(p.repoStableId || '').trim();
      if (pBackend !== cur.backend) return false;
      if (checkRepoNorm && pRepoNorm !== checkRepoNorm) return false;
      // P0-4: Global-vault pending op MUST NEVER match an isolated profile (and vice versa)!
      if (pVaultMode !== curBootVaultMode || pVaultScope !== curBootVaultScope) return false;
      // P0-3: Bootstrap reconcile strictly requires BOTH sides (lock & profile) to carry non-empty exact equal repoStableId!
      if (!curBootStableId || !pStableId || pStableId !== curBootStableId) return false;
      return true;
    });
    if (matchedProf) {
      const cleared = await clearPendingCoordFenced(field, lockKey, cur.opId, cur.generation);
      return { checked: true, reconciled: cleared, reason: 'profile_already_committed', entry: cur };
    }
  }
  if (checkRepo) {
    try {
      const apiOpts = { callId, vaultScope: origBootScope, timeoutMs: capTimeoutByDeadline(10000, deadline) };
      const probe = cur.backend === 'github'
        ? await probeGithubPrivateRepo(checkRepo, apiOpts)
        : await probeCnbPrivateRepo(checkRepo, apiOpts);
      if (!probe.exists) {
        // P0-5: Single HTTP 404 after a timed-out POST cannot prove remote absence -> NEVER auto-clear!
        return {
          checked: true,
          reconcileRequired: true,
          reconciled: false,
          reason: 'repo_absent_unconfirmed_manual_clear_required',
          repo: checkRepo,
          entry: cur,
        };
      }
      return { checked: true, reconciled: false, reason: 'repo_exists_without_profile', repo: checkRepo, entry: cur };
    } catch {}
  }
  return { checked: true, reconciled: false, reason: 'bootstrap_outcome_unconfirmed', entry: cur };
}

async function opReconcilePendingOp(cfg, params = {}, { callId } = {}) {
  const action = String(params.action || 'inspect').trim();
  if (!['inspect', 'reconcile', 'reconcile_devcontainer', 'clear'].includes(action)) {
    throw new PluginError('INVALID_ARGS', t(`不支持的对账操作：${action}`, `Unsupported reconcile action: ${action}`));
  }
  const latestCfg = await readKvConfig();
  const bootMap = sanitizePendingCoordMap(latestCfg._bootstrapPending);
  const launchMap = sanitizePendingCoordMap(latestCfg._launchPending);
  const now = Date.now();
  const toView = (field, map) =>
    Object.values(map).map((item) => ({
      field,
      lockKey: item.lockKey,
      opId: item.opId,
      generation: item.generation,
      kind: item.kind,
      backend: item.backend,
      owner: item.owner,
      repo: item.repo,
      branch: item.branch,
      profileId: item.profileId,
      vaultMode: item.vaultMode,
      vaultScope: item.vaultScope,
      repoStableId: item.repoStableId,
      sn: item.sn,
      stage: item.stage,
      postSent: item.postSent,
      reconcileRequired: item.reconcileRequired === true || (item.expiresAt <= now && item.postSent === true),
      expired: item.expiresAt <= now,
      startedAt: item.startedAt,
      expiresAt: item.expiresAt,
      updatedAt: item.updatedAt,
    }));

  if (action === 'inspect') {
    const items = [...toView('_bootstrapPending', bootMap), ...toView('_launchPending', launchMap)];
    // Round 12 P1-2: Enrich inspect items with isolated Vault journal devcontainerWriteReconcileRequired state
    // so Settings UI always renders the dedicated reconcile_devcontainer action even if legacy KV stage was altered!
    for (const item of items) {
      const isStageDc =
        item.field === '_bootstrapPending' &&
        (item.stage === 'devcontainer_reconcile_required' || item.stage === 'putting_github_devcontainer');
      if (isStageDc) {
        item.devcontainerWriteReconcileRequired = true;
      }
      if (
        item.field === '_bootstrapPending' &&
        item.backend === 'github' &&
        item.vaultMode === 'isolated' &&
        item.vaultScope &&
        cindy.node &&
        typeof cindy.node.request === 'function'
      ) {
        const scInsp = await cindy.node
          .request({ method: 'vault/inspect_init_scope', params: { scope: item.vaultScope }, timeoutMs: 5000 })
          .catch(() => null);
        const j = scInsp?.ok && scInsp.result?.exists ? scInsp.result.journal : null;
        if (j?.devcontainerWriteReconcileRequired === true) {
          item.devcontainerWriteReconcileRequired = true;
          item.reconcileRequired = true;
          if (!item.repoStableId && j.repoStableId) item.repoStableId = String(j.repoStableId).trim();
          if (!item.branch && j.targetBranch) item.branch = String(j.targetBranch).trim();
        }
      }
    }
    return { ok: true, action: 'inspect', items };
  }

  const field = params.field === '_launchPending' || params.field === 'launch' ? '_launchPending' : '_bootstrapPending';
  const rawKey = String(params.lockKey || '').trim();
  if (!rawKey) {
    throw new PluginError('INVALID_ARGS', t('请指定需要核销的 lockKey。', 'lockKey is required.'));
  }
  const lockKey = canonicalCoordKey(rawKey);
  const map = field === '_launchPending' ? launchMap : bootMap;
  const cur = map[lockKey];
  if (!cur) {
    if (action === 'reconcile_devcontainer') {
      throw new PluginError('PENDING_OP_NOT_FOUND', t(`未找到待对账锁定记录：${lockKey}`, `Pending op not found for '${lockKey}'.`));
    }
    return { ok: true, action, lockKey, field, alreadyCleared: true };
  }
  if (params.opId && String(params.opId).trim() !== cur.opId) {
    throw new PluginError('STALE_OPERATION_FENCED', t('待核销记录已变更（opId 不匹配），请刷新状态后重试。', 'Pending op changed (opId mismatch); refresh and retry.'));
  }
  if (params.generation !== undefined && Number(params.generation) !== cur.generation) {
    throw new PluginError('STALE_OPERATION_FENCED', t('待核销记录已变更（generation 不匹配），请刷新状态后重试。', 'Pending op changed (generation mismatch); refresh and retry.'));
  }

  const isDevcontainerLock =
    field === '_bootstrapPending' &&
    (cur.stage === 'devcontainer_reconcile_required' || cur.stage === 'putting_github_devcontainer');

  if (action === 'reconcile') {
    if (isDevcontainerLock) {
      return {
        ok: true,
        action: 'reconcile',
        field,
        lockKey,
        reconciled: false,
        reason: 'explicit_devcontainer_reconcile_required',
      };
    }
    if (
      field === '_bootstrapPending' &&
      cur.backend === 'github' &&
      cur.vaultMode === 'isolated' &&
      cur.vaultScope &&
      cindy.node &&
      typeof cindy.node.request === 'function'
    ) {
      const preInsp = await cindy.node
        .request({ method: 'vault/inspect_init_scope', params: { scope: cur.vaultScope }, timeoutMs: 10000 })
        .catch(() => null);
      if (!preInsp?.ok || (preInsp.result?.exists && preInsp.result.journal?.devcontainerWriteReconcileRequired === true)) {
        return {
          ok: true,
          action: 'reconcile',
          field,
          lockKey,
          reconciled: false,
          reason: 'explicit_devcontainer_reconcile_required',
        };
      }
    }
    const res = await tryAutoReconcilePendingCoord(field, lockKey, { callId });
    if (res.reconciled) {
      bc?.postMessage({ type: 'settings-changed' });
    }
    return {
      ok: true,
      action: 'reconcile',
      field,
      lockKey,
      reconciled: Boolean(res.reconciled),
      reason: res.reason || '',
      ...(res.repo ? { repo: res.repo } : {}),
    };
  }

  // Round 11 P1-2 & Round 12 P0/P1-1: Explicit verified devcontainer template reconciliation — converges BOTH Vault journal & KV _bootstrapPending!
  if (action === 'reconcile_devcontainer') {
    if (field !== '_bootstrapPending' || cur.backend !== 'github') {
      throw new PluginError('INVALID_ARGS', t('reconcile_devcontainer 仅适用于 GitHub 建仓/模板写待对账锁定。', 'reconcile_devcontainer only applies to GitHub _bootstrapPending locks.'));
    }
    // Round 12 P1-1: Strictly forbid external credential overrides (vaultPlatformToken / ephemeralToken);
    // remote verification MUST strictly use the bound lock's cur.vaultScope!
    const forbiddenVaultTok =
      typeof params.vaultPlatformToken === 'string'
        ? params.vaultPlatformToken.trim()
        : (params.vaultPlatformToken !== undefined && params.vaultPlatformToken !== null ? String(params.vaultPlatformToken).trim() : '');
    const forbiddenEphTok =
      typeof params.ephemeralToken === 'string'
        ? params.ephemeralToken.trim()
        : (params.ephemeralToken !== undefined && params.ephemeralToken !== null ? String(params.ephemeralToken).trim() : '');
    if (forbiddenVaultTok || forbiddenEphTok) {
      throw new PluginError(
        'INVALID_ARGS',
        t(
          '安全拦截：reconcile_devcontainer 禁止传入外部凭证覆盖（vaultPlatformToken / ephemeralToken），必须严格使用原绑定域（cur.vaultScope）凭据核验。',
          'SECURITY REFUSAL: reconcile_devcontainer forbids external credential overrides (vaultPlatformToken / ephemeralToken); verification must strictly use bound cur.vaultScope.',
        ),
        { field, lockKey, vaultScope: cur.vaultScope || DEFAULT_VAULT_SCOPE },
      );
    }
    const reqOpId = String(params.opId || '').trim();
    const reqGen = Number(params.generation);
    if (!reqOpId || reqOpId !== cur.opId || !Number.isSafeInteger(reqGen) || reqGen !== cur.generation) {
      throw new PluginError(
        'STALE_OPERATION_FENCED',
        t('显式模板对账必须提供精确匹配的 opId 与 generation。', 'Explicit reconcile_devcontainer requires exact matching opId and generation.'),
      );
    }
    if (cur.reconcileRequired !== true && cur.expiresAt > now) {
      throw new PluginError(
        'BOOTSTRAP_IN_PROGRESS',
        t('该模板写入操作仍在活跃租期内，请待其结束或超时后再对账。', 'Devcontainer write operation lease is still active; refusing reconcile while in-flight.'),
      );
    }
    const rawParamRepo = String(params.repo || '').trim();
    if (!rawParamRepo) {
      throw new PluginError('INVALID_ARGS', t('显式模板对账必须提供非空 repo。', 'Explicit reconcile_devcontainer requires a non-empty repo.'));
    }
    const wantRepo = normalizeRepoSlug(rawParamRepo);
    const curRepo = cur.repo ? normalizeRepoSlug(cur.repo) : '';
    if (!wantRepo || !curRepo || wantRepo.toLowerCase() !== curRepo.toLowerCase()) {
      throw new PluginError('STALE_OPERATION_FENCED', t('显式模板对账仓库与原待核销锁定不一致。', 'Repo mismatch on reconcile_devcontainer.'));
    }
    const wantBranch = String(params.branch || '').trim();
    if (!wantBranch) {
      throw new PluginError('INVALID_ARGS', t('显式模板对账必须提供非空 branch。', 'Explicit reconcile_devcontainer requires a non-empty branch.'));
    }
    if (cur.branch && wantBranch !== cur.branch) {
      throw new PluginError('STALE_OPERATION_FENCED', t('显式模板对账分支与原待核销锁定不一致。', 'Branch mismatch on reconcile_devcontainer.'));
    }
    const expectedStableId = String(params.expectedRepoStableId || params.repoStableId || '').trim();
    if (!expectedStableId) {
      throw new PluginError('REPO_STABLE_ID_MISSING', t('显式模板对账必须提供非空 expectedRepoStableId。', 'Explicit reconcile_devcontainer requires a non-empty expectedRepoStableId.'));
    }
    if (cur.repoStableId && cur.repoStableId !== expectedStableId) {
      throw new PluginError('REPO_STABLE_ID_MISMATCH', t('显式模板对账的 expectedRepoStableId 与锁定记录不一致。', 'expectedRepoStableId does not match pending lock record.'));
    }
    const isIsoScope = cur.vaultMode === 'isolated';
    const reqScope = String(params.vaultScope || '').trim();
    let inspectedJournal = null;
    if (isIsoScope) {
      if (!cur.vaultScope || !reqScope || reqScope !== cur.vaultScope) {
        throw new PluginError('STALE_OPERATION_FENCED', t('显式模板对账的 vaultScope 与隔离域锁定不一致。', 'vaultScope mismatch on isolated reconcile_devcontainer.'));
      }
      if (!cindy.node || typeof cindy.node.request !== 'function') {
        throw new PluginError('NODE_WORKER_UNAVAILABLE', t('Node Worker 不可用，无法对账隔离域日志。', 'Node worker unavailable for isolated journal reconciliation.'));
      }
      const inspRes = await cindy.node.request({
        method: 'vault/inspect_init_scope',
        params: { scope: cur.vaultScope },
        timeoutMs: 15000,
      });
      const sc = inspRes?.ok ? inspRes.result : null;
      if (!sc?.exists || sc.initState !== 'pending' || !sc.journal) {
        throw new PluginError('VAULT_SCOPE_NOT_PENDING', t(`隔离域「${cur.vaultScope}」不存在或非 pending 状态，拒绝模板对账。`, `Isolated scope '${cur.vaultScope}' is missing or not pending.`));
      }
      if (
        sc.activeLease &&
        ((sc.activeLease.activeOpsCount || 0) > 0 || (sc.activeLease.alive && !sc.activeLease.idleHandoverReady))
      ) {
        throw new PluginError('VAULT_INIT_IN_PROGRESS', t(`隔离域「${cur.vaultScope}」仍有活跃初始化租约，拒绝模板对账。`, `Isolated scope '${cur.vaultScope}' has an active init lease.`));
      }
      const j = sc.journal;
      if (
        j.ownerProfileId !== cur.profileId ||
        j.boundBackend !== 'github' ||
        normalizeRepoSlug(j.boundRepo || '').toLowerCase() !== wantRepo.toLowerCase() ||
        !j.repoStableId ||
        String(j.repoStableId).trim() !== expectedStableId ||
        (String(j.targetBranch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH) !== wantBranch
      ) {
        throw new PluginError('INIT_OWNERSHIP_CONFLICT', t('隔离域日志的档案/仓库/稳定ID/分支与待对账锁定不一致，拒绝收敛。', 'Isolated journal metadata does not match pending lock.'));
      }
      if (!isDevcontainerLock && j.devcontainerWriteReconcileRequired !== true) {
        throw new PluginError('DEVCONTAINER_NOT_IN_RECONCILE_STATE', t('当前锁定记录并非模板写入待对账状态，拒绝执行 reconcile_devcontainer。', 'Pending lock is not in devcontainer reconcile state.'));
      }
      inspectedJournal = j;
    } else {
      if (reqScope && reqScope !== DEFAULT_VAULT_SCOPE) {
        throw new PluginError('STALE_OPERATION_FENCED', t('全局域待对账锁不接受隔离域 vaultScope 参数。', 'Global pending lock cannot be reconciled with an isolated vaultScope.'));
      }
      if (!isDevcontainerLock) {
        throw new PluginError('DEVCONTAINER_NOT_IN_RECONCILE_STATE', t('当前锁定记录并非模板写入待对账状态，拒绝执行 reconcile_devcontainer。', 'Pending lock is not in devcontainer reconcile state.'));
      }
    }

    // Round 12 P1-1: Read-only remote verification strictly pinned to the bound scope's credentials (NO external token override):
    const verifyApiOpts = isIsoScope ? { callId, vaultScope: cur.vaultScope } : { callId };
    const liveProbe = await probeGithubPrivateRepo(wantRepo, verifyApiOpts);
    if (!liveProbe.exists || !liveProbe.repoStableId || liveProbe.repoStableId !== expectedStableId) {
      throw new PluginError(
        'REPO_STABLE_ID_MISMATCH',
        t(
          `显式模板对账失败：远端 GitHub 仓库 ${wantRepo} 不存在或稳定 ID 不匹配（期望 ${expectedStableId}，实时 ${liveProbe.exists ? (liveProbe.repoStableId || '<missing>') : '404'}），已保持双记录锁定。`,
          `Template reconciliation failed: remote repo '${wantRepo}' missing or repoStableId mismatch (expected '${expectedStableId}', live '${liveProbe.exists ? (liveProbe.repoStableId || '<missing>') : '404'}'); both records kept locked.`,
        ),
        { repo: wantRepo, expectedRepoStableId: expectedStableId, liveRepoStableId: liveProbe.repoStableId || '' },
      );
    }
    const [ownerQ, nameQ] = splitGithubRepo(wantRepo);
    const dcRes = await githubApi(
      'GET',
      `/repos/${ownerQ}/${nameQ}/contents/.devcontainer/devcontainer.json?ref=${encodeURIComponent(wantBranch)}`,
      verifyApiOpts,
    );
    if (dcRes.status !== 200 || dcRes.truncated || !dcRes.data?.content) {
      throw new PluginError(
        'DEVCONTAINER_SHA_MISSING',
        t(
          `显式模板对账失败：远端分支 ${wantBranch} 的 .devcontainer/devcontainer.json 不可读或不存在（HTTP ${dcRes.status}，truncated=${String(Boolean(dcRes.truncated))}），已保持双记录锁定。`,
          `Template reconciliation failed: .devcontainer/devcontainer.json unreadable or missing on '${wantBranch}' (HTTP ${dcRes.status}, truncated=${String(Boolean(dcRes.truncated))}); both records kept locked.`,
        ),
        { repo: wantRepo, branch: wantBranch, status: dcRes.status },
      );
    }
    const verifiedSha = computeTemplateShaDigest(dcRes.data);
    if (!verifiedSha) {
      throw new PluginError(
        'DEVCONTAINER_SHA_MISSING',
        t('显式模板对账失败：远端 .devcontainer/devcontainer.json 缺少合法 40/64 位十六进制 SHA，已保持双记录锁定。', 'Template reconciliation failed: missing valid 40/64-hex SHA; both records kept locked.'),
        { repo: wantRepo, branch: wantBranch },
      );
    }
    const rawDcText = String(dcRes.data.encoding || 'base64').toLowerCase() === 'base64'
      ? base64ToUtf8(dcRes.data.content)
      : String(dcRes.data.content);
    const parsedDc = parseDevcontainerMetadata(rawDcText);
    if (parsedDc.parseError) {
      throw new PluginError(
        'INVALID_DEVCONTAINER',
        t('显式模板对账失败：远端 .devcontainer/devcontainer.json 不是合法 JSON，已保持双记录锁定。', 'Template reconciliation failed: invalid JSON in .devcontainer/devcontainer.json; both records kept locked.'),
      );
    }
    // Round 12 P0: Unconditionally require trustedAutoAttach === true (NO confirmCustomTemplate bypass)!
    if (!parsedDc.trustedAutoAttach) {
      throw new PluginError(
        'UNTRUSTED_TEMPLATE',
        t(
          `显式模板对账失败：远端 .devcontainer/devcontainer.json 偏离标准可信 CloudDive 模板（${parsedDc.untrustedReason || 'UNTRUSTED_TEMPLATE'}），无条件拒绝收敛并保持双记录锁定。`,
          `Template reconciliation failed: remote .devcontainer/devcontainer.json failed trusted check (${parsedDc.untrustedReason || 'UNTRUSTED_TEMPLATE'}); unconditionally refusing convergence with both records kept locked.`,
        ),
        { repo: wantRepo, branch: wantBranch, templateSha: verifiedSha },
      );
    }

    // Re-check KV _bootstrapPending generation right before converging BOTH records!
    const preConvergeCfg = await readKvConfig();
    const preConvergeCur = sanitizePendingCoordMap(preConvergeCfg._bootstrapPending)[lockKey];
    if (!preConvergeCur || preConvergeCur.opId !== reqOpId || preConvergeCur.generation !== reqGen) {
      throw new PluginError('STALE_OPERATION_FENCED', t('对账收敛前锁定代次已变化，已中止收敛。', 'Pending lock generation changed before convergence.'));
    }

    let journalSnapshot = null;
    if (isIsoScope) {
      const jRes = await cindy.node.request({
        method: 'vault/reconcile_devcontainer_journal',
        params: {
          scope: cur.vaultScope,
          ownerProfileId: cur.profileId,
          expectedRepo: wantRepo,
          expectedRepoStableId: expectedStableId,
          expectedBranch: wantBranch,
          verifiedTemplateSha: verifiedSha,
          expectedInitOpId: inspectedJournal?.initOpId || '',
          expectedGeneration: inspectedJournal?.generation || 0,
        },
        timeoutMs: 15000,
      });
      if (!jRes?.ok || !jRes.result?.reconciled) {
        throw new PluginError(
          jRes?.errorCode || 'DEVCONTAINER_RECONCILE_FAILED',
          jRes?.message || t(`收敛隔离域「${cur.vaultScope}」模板日志失败。`, `Failed to converge isolated devcontainer journal for '${cur.vaultScope}'.`),
        );
      }
      journalSnapshot = jRes.result.journal || null;
    }

    const cleared = await clearPendingCoordFenced('_bootstrapPending', lockKey, reqOpId, reqGen);
    if (!cleared) {
      throw new PluginError('STALE_OPERATION_FENCED', t('收敛 KV 待核销锁时代次已变更。', 'KV pending lock changed during convergence.'));
    }
    bc?.postMessage({ type: 'settings-changed' });
    return {
      ok: true,
      action: 'reconcile_devcontainer',
      reconciled: true,
      field,
      lockKey,
      opId: reqOpId,
      generation: reqGen,
      repo: wantRepo,
      repoStableId: expectedStableId,
      branch: wantBranch,
      vaultScope: cur.vaultScope || DEFAULT_VAULT_SCOPE,
      templateSha: verifiedSha,
      ...(journalSnapshot ? { journal: journalSnapshot } : {}),
    };
  }

  // Round 11 P1-2: Plain 'clear' MUST refuse devcontainer template-write reconcile locks (both KV stage & isolated journal)!
  let journalRequiresDevcontainerReconcile = false;
  if (
    field === '_bootstrapPending' &&
    cur.backend === 'github' &&
    cur.vaultMode === 'isolated' &&
    cur.vaultScope
  ) {
    if (!cindy.node || typeof cindy.node.request !== 'function') {
      throw new PluginError(
        'EXPLICIT_TEMPLATE_RECONCILE_REQUIRED',
        t('无法校验隔离域日志状态，按 Fail-Closed 拒绝直接解除 GitHub 隔离域待对账锁。', 'Cannot verify isolated journal state; refusing plain clear for isolated GitHub pending lock.'),
      );
    }
    const scopeInsp = await cindy.node
      .request({ method: 'vault/inspect_init_scope', params: { scope: cur.vaultScope }, timeoutMs: 10000 })
      .catch(() => null);
    if (!scopeInsp?.ok) {
      throw new PluginError(
        'EXPLICIT_TEMPLATE_RECONCILE_REQUIRED',
        t('校验隔离域日志失败，按 Fail-Closed 拒绝直接解除 GitHub 隔离域待对账锁。', 'Failed to inspect isolated journal; refusing plain clear for isolated GitHub pending lock.'),
      );
    }
    journalRequiresDevcontainerReconcile = Boolean(
      scopeInsp.result?.exists && scopeInsp.result.journal?.devcontainerWriteReconcileRequired === true,
    );
  }
  if (isDevcontainerLock || journalRequiresDevcontainerReconcile) {
    throw new PluginError(
      'EXPLICIT_TEMPLATE_RECONCILE_REQUIRED',
      t(
        '安全拦截：该锁定属于 GitHub 模板写入待对账状态（devcontainer_reconcile_required），普通解除锁定已禁用（避免单删 KV 遗留锁死隔离域）；请改用「核验模板并同步对账」（action: reconcile_devcontainer）。',
        'SECURITY REFUSAL: Plain clear is forbidden for devcontainer_reconcile_required locks (prevents orphaned locked isolated journal); use explicit action: reconcile_devcontainer instead.',
      ),
      { field, lockKey, stage: cur.stage, vaultScope: cur.vaultScope || '', reconcileRequired: true },
    );
  }

  // Explicit manual clear: ONLY permitted when reconcileRequired or expired AND user explicitly confirmed!
  if (params.confirmCheckedRemote !== true) {
    throw new PluginError(
      'MANUAL_RECONCILE_CONFIRM_REQUIRED',
      t('手动解除待核销锁定必须显式确认已核对远端平台状态（confirmCheckedRemote: true）。', 'Manual clear requires confirmCheckedRemote: true.'),
    );
  }
  const isStuckOrExpired = cur.reconcileRequired === true || cur.expiresAt <= now;
  if (!isStuckOrExpired) {
    throw new PluginError(
      field === '_launchPending' ? 'LAUNCH_IN_PROGRESS' : 'BOOTSTRAP_IN_PROGRESS',
      t('该操作仍在活跃租期内，不允许强制清理。', 'Operation lease is still active; refusing forced clear.'),
    );
  }
  const cleared = await clearPendingCoordFenced(field, lockKey, cur.opId, cur.generation);
  if (!cleared) {
    throw new PluginError('STALE_OPERATION_FENCED', t('清理时记录已被新代次接管，已拒绝覆盖。', 'Pending op was taken over by a newer generation before clear.'));
  }
  bc?.postMessage({ type: 'settings-changed' });
  return { ok: true, action: 'clear', field, lockKey, cleared: true, opId: cur.opId, generation: cur.generation };
}

async function opAttachExistingRepo(cfg, params = {}, { callId, deadline = 0 } = {}) {
  const backend = params.backend === 'github' ? 'github' : 'cnb';
  const fullRepo = normalizeRepoSlug(params.repo);
  const readOnlyRemote = params.readOnlyRemote === true;
  const expectedAccountLogin = String(params.expectedAccountLogin || '').trim();
  const expectedRepoStableId = String(params.expectedRepoStableId || '').trim();
  const expectedBranch = String(params.expectedBranch || '').trim();
  const expectedTemplateSha = String(params.expectedTemplateSha || '').trim();
  let bootstrapCoord = params._bootstrapCoord && typeof params._bootstrapCoord === 'object' ? params._bootstrapCoord : null;
  let ownsBootstrapCoord = false;
  let attachCommitted = false;
  const repoCoordKey = buildBootstrapCoordKey(backend, fullRepo);
  const lastSlash = fullRepo.lastIndexOf('/');
  const owner = fullRepo.slice(0, lastSlash);
  const repoLeaf = fullRepo.slice(lastSlash + 1);
  const otherProfileIds = (Array.isArray(cfg.profiles) ? cfg.profiles : [])
    .filter((p) => {
      const pRepo = p.repo ? normalizeRepoSlug(p.repo).toLowerCase() : '';
      const pBackend = p.backend === 'github' ? 'github' : 'cnb';
      return !(pRepo === fullRepo.toLowerCase() && pBackend === backend);
    })
    .map((p) => p.id);
  const profileId = String(params.profileId || '').trim().slice(0, 64)
    || deriveRepoProfileId(backend, fullRepo, otherProfileIds);
  const setDefault = params.setDefault !== false;
  const wantIsolated = readOnlyRemote ? true : (params.vaultMode === 'isolated' || params.isolateVault === true);
  const vaultProviderMode = params.vaultProviderMode === 'local-http' ? 'local-http' : 'file-encrypted';
  const vaultPlatformToken = typeof params.vaultPlatformToken === 'string' ? params.vaultPlatformToken.trim() : '';
  const userApiToken = typeof params.userApiToken === 'string' ? params.userApiToken.trim() : '';
  const adoptionMode = readOnlyRemote ? 'adopt-isolated' : String(params.secretAdoptionMode || 'auto').trim();
  const allowedAdoptionModes = backend === 'github'
    ? new Set(['auto', 'reuse-local', 'user-supplied-token', 'sync-api-token-only'])
    : new Set(['auto', 'adopt-isolated', 'inherit-global', 'sync-api-token-only', 'user-supplied-token']);
  if (!allowedAdoptionModes.has(adoptionMode)) {
    throw new PluginError(
      'INVALID_ARGS',
      t(
        `不支持的密钥续接模式（${adoptionMode || '<empty>'}），已按 Fail-Closed 拒绝。`,
        `Unsupported secretAdoptionMode '${adoptionMode || '<empty>'}' for ${backend}; refusing fail-closed.`,
      ),
      { backend, secretAdoptionMode: adoptionMode },
    );
  }

  assertWithinDeadline(deadline, 'attach_preflight');
  assertNoBootstrapConflictOnCfg(cfg, repoCoordKey, {
    ownOpId: bootstrapCoord?.opId || '',
    ownGeneration: bootstrapCoord?.generation || 0,
  });

  // P0-7: Manual attach ALWAYS acquires cross-VM _bootstrapPending coord before mutating or writing!
  if (!bootstrapCoord) {
    bootstrapCoord = await acquirePendingCoord('_bootstrapPending', repoCoordKey, {
      kind: 'attach_existing_repo',
      backend,
      owner,
      repo: fullRepo,
      profileId,
      stage: 'attaching_manual',
    });
    ownsBootstrapCoord = true;
  }

  try {

  if (readOnlyRemote && backend === 'github') {
    throw new PluginError(
      'EXISTING_REPO_REQUIRES_SECRET_CHOICE',
      t(
        `检测到已有 GitHub CloudDive 私有仓 ${fullRepo}：由于 GitHub Codespaces Secrets 无法回读明文，为防破坏远端令牌或误发未验证口令，自动引导不会自动接入或轮换密钥；请在插件设置页确认凭据来源后手动接入。`,
        `Existing GitHub CloudDive private repo '${fullRepo}' requires explicit secret choice; auto-bootstrap never probes with global Bearer or rotates secrets automatically.`,
      ),
      { backend: 'github', repo: fullRepo, secretsUrl: `https://github.com/${fullRepo}/settings/secrets/codespaces` },
    );
  }

  // Check existing profile repo binding & Vault immutability upfront: forbid reusing same profileId for a different repo/backend!
  const existingProfile = (Array.isArray(cfg.profiles) ? cfg.profiles : []).find((p) => p.id === profileId);
  const existedBeforeCall = Boolean(existingProfile);
  const assertProfileRepoNotConflicting = (prevProf) => {
    if (!prevProf) return;
    const prevRepoNorm = prevProf.repo ? normalizeRepoSlug(prevProf.repo).toLowerCase() : '';
    const prevBackend = prevProf.backend || 'cnb';
    if ((prevRepoNorm && prevRepoNorm !== fullRepo.toLowerCase()) || prevBackend !== backend) {
      throw new PluginError(
        'PROFILE_REPO_CONFLICT',
        t(
          `档案标识「${profileId}」已绑定 ${prevBackend.toUpperCase()} 仓库 ${prevProf.repo}，禁止同 ID 换绑到 ${backend.toUpperCase()} 仓库 ${fullRepo}（防止复用旧 Vault 域与存档密钥）；请使用新的档案 ID。`,
          `Profile ID '${profileId}' is already bound to ${prevBackend} repo '${prevProf.repo}'; refusing to rebind to ${backend} repo '${fullRepo}'. Use a distinct profile ID.`,
        ),
        { profileId, existingRepo: prevProf.repo, existingBackend: prevBackend, repo: fullRepo, backend },
      );
    }
  };
  assertProfileRepoNotConflicting(existingProfile);

  // Upfront strict validation of merged AI override (especially custom baseUrl & cnb no manual key) BEFORE any local/remote side effects!
  const attachAiOverrideApiKey = typeof params.aiOverrideApiKey === 'string' ? params.aiOverrideApiKey.trim() : '';
  let attachAiOverride;
  if (params.aiOverride && typeof params.aiOverride === 'object' && !Array.isArray(params.aiOverride)) {
    const rawMergedAiOverride = {
      ...(existingProfile?.aiOverride && typeof existingProfile.aiOverride === 'object' ? existingProfile.aiOverride : {}),
      ...params.aiOverride,
    };
    const aiVal = validateMergedAiConfig(rawMergedAiOverride, { apiKey: attachAiOverrideApiKey });
    attachAiOverride = sanitizeProfileAiOverride({
      ...rawMergedAiOverride,
      ...(aiVal.normalizedBaseUrl !== undefined ? { baseUrl: aiVal.normalizedBaseUrl } : {}),
    });
  } else if (attachAiOverrideApiKey && existingProfile?.aiOverride) {
    validateMergedAiConfig(existingProfile.aiOverride, { apiKey: attachAiOverrideApiKey });
  }

  // Inspect repo privacy + existing CloudDive template WITHOUT writing anything to runner repo!
  const rawScopeParam = String(params.vaultScope || '').trim();
  const ephemeralForProbe = !readOnlyRemote && wantIsolated && vaultPlatformToken ? vaultPlatformToken : '';
  const probeScope = !readOnlyRemote && wantIsolated && !ephemeralForProbe && rawScopeParam && rawScopeParam !== DEFAULT_VAULT_SCOPE
    ? validateIsolatedVaultScope(rawScopeParam)
    : '';
  const inspected = await opInspectExistingRepo(
    cfg,
    {
      backend,
      repo: fullRepo,
      branch: params.branch,
      secretsRepo: readOnlyRemote ? '' : params.secretsRepo,
      secretsFile: readOnlyRemote ? '' : params.secretsFile,
      requireExplicitAllowSlug: readOnlyRemote,
      verifyAuthenticatedPrivacy: readOnlyRemote,
      ...(expectedAccountLogin ? { expectedAccountLogin } : {}),
      vaultScope: probeScope,
      ephemeralToken: ephemeralForProbe,
    },
    { callId },
  );

  // NEVER treat probe_failed or unprobed as an empty repo to initialize!
  if (inspected.probeState !== 'confirmed_clouddive' && inspected.probeState !== 'confirmed_empty') {
    throw new PluginError(
      'REPO_PROBE_FAILED',
      t(
        `无法确认私有仓 ${fullRepo} 是否已初始化 CloudDive 模板（${inspected.probeError || inspected.probeState}），为防止覆盖已有配置或存档密钥，已中止操作；请稍后重试。`,
        `Cannot confirm whether private repo ${fullRepo} already contains CloudDive templates (${inspected.probeError || inspected.probeState}); refusing to treat as empty.`,
      ),
      { probeState: inspected.probeState, probeError: inspected.probeError || '' },
    );
  }

  // Round 8 P0: Existing profile bound to repoStableId MUST match live repoStableId across ALL attach branches (0 secret writes, 0 rebind)!
  const existingAttachBoundStableId = String(existingProfile?.repoStableId || '').trim();
  const liveAttachStableId = String(inspected.repoStableId || '').trim();
  if (existingAttachBoundStableId && (!liveAttachStableId || liveAttachStableId !== existingAttachBoundStableId)) {
    throw new PluginError(
      'REPO_STABLE_ID_MISMATCH',
      t(
        `安全拦截：已有档案「${profileId}」绑定的原仓库 ${fullRepo} 稳定 ID 不一致（期望 ${existingAttachBoundStableId}，实时 ${liveAttachStableId || '<missing>'}），已中止接入（0 写密钥、0 换绑）。`,
        `SECURITY REFUSAL: Existing profile '${profileId}' bound repo '${fullRepo}' failed repoStableId verification (expected '${existingAttachBoundStableId}', live '${liveAttachStableId || '<missing>'}'); aborting attach with 0 secret writes.`,
      ),
      { backend, profileId, repo: fullRepo, expectedRepoStableId: existingAttachBoundStableId, liveRepoStableId: liveAttachStableId },
    );
  }

  // Round 8 P0: Helper enforced before EVERY secret-write RPC in opAttachExistingRepo (sync-api-token-only, bootstrap-missing-secrets, etc.)!
  const assertAttachSecretWriteIdentity = () => {
    const curLiveId = String(inspected.repoStableId || '').trim();
    if (!curLiveId) {
      throw new PluginError(
        'REPO_STABLE_ID_MISSING',
        t(
          `安全拦截：${backend.toUpperCase()} 仓库 ${fullRepo} 缺少非空标量稳定 ID（repoStableId），拒绝向 Worker 发起密钥同步（0 写密钥）。`,
          `SECURITY REFUSAL: ${backend.toUpperCase()} repo '${fullRepo}' lacks a non-empty scalar repoStableId; refusing secret sync (0 writes).`,
        ),
        { backend, repo: fullRepo },
      );
    }
    if (existingAttachBoundStableId && curLiveId !== existingAttachBoundStableId) {
      throw new PluginError(
        'REPO_STABLE_ID_MISMATCH',
        t(
          `安全拦截：已有档案「${profileId}」绑定的原仓库 ${fullRepo} 稳定 ID 不一致（期望 ${existingAttachBoundStableId}，实时 ${curLiveId}），拒绝写入密钥（0 写密钥）。`,
          `SECURITY REFUSAL: Existing profile '${profileId}' bound repo '${fullRepo}' repoStableId mismatch (expected '${existingAttachBoundStableId}', live '${curLiveId}'); refusing secret sync (0 writes).`,
        ),
        { backend, profileId, repo: fullRepo, expectedRepoStableId: existingAttachBoundStableId, liveRepoStableId: curLiveId },
      );
    }
    return curLiveId;
  };

  // Hard readOnlyRemote gate BEFORE any decision branch: physically forbid remote writes / init / untrusted templates / missing continuity evidence!
  if (readOnlyRemote) {
    if (inspected.probeState !== 'confirmed_clouddive') {
      throw new PluginError(
        'EXISTING_REPO_REQUIRES_MANUAL_CONFIRM',
        t(
          `安全拦截：私有仓 ${fullRepo} 未检测到可信 CloudDive 模板（probeState=${inspected.probeState}），自动接入已拒绝写入远端仓库。`,
          `SECURITY REFUSAL: Private repo '${fullRepo}' has no trusted CloudDive template (probeState=${inspected.probeState}); read-only auto-attach aborted.`,
        ),
        { backend, repo: fullRepo, probeState: inspected.probeState },
      );
    }
    if (inspected.trustedAutoAttach !== true) {
      throw new PluginError(
        'EXISTING_REPO_REQUIRES_MANUAL_CONFIRM',
        t(
          `安全拦截：私有仓 ${fullRepo} 的模板偏离标准可信 CloudDive 规范（${inspected.untrustedReason || 'UNTRUSTED_TEMPLATE'}），自动接入已阻断，请人工确认后在插件设置页手动接入。`,
          `SECURITY REFUSAL: Repo '${fullRepo}' template failed strict trusted check (${inspected.untrustedReason || 'UNTRUSTED_TEMPLATE'}); manual confirmation required.`,
        ),
        {
          backend,
          repo: fullRepo,
          untrustedReason: inspected.untrustedReason || 'UNTRUSTED_TEMPLATE',
          suspectRepos: [{ slug: fullRepo, branch: inspected.branch, untrustedReason: inspected.untrustedReason || 'UNTRUSTED_TEMPLATE' }],
        },
      );
    }
    // P1-3: Fail-Closed when repoStableId, real Git blob templateSha, or secretsOid is missing (NEVER skip comparison!)
    if (!inspected.repoStableId || !inspected.templateSha) {
      throw new PluginError(
        'EXISTING_REPO_REQUIRES_MANUAL_CONFIRM',
        t(
          `安全拦截：私有仓 ${fullRepo} 缺少必需的仓库稳定 ID 或真实模板 blob SHA 证据，自动无损接入已中止，请人工确认后手动接入。`,
          `SECURITY REFUSAL: Private repo '${fullRepo}' is missing required repoStableId or Git blob templateSha evidence; aborting automatic attach.`,
        ),
        { backend, repo: fullRepo, branch: inspected.branch, reason: !inspected.repoStableId ? 'missing_repo_stable_id' : 'missing_template_sha' },
      );
    }
    if (expectedRepoStableId && inspected.repoStableId !== expectedRepoStableId) {
      throw new PluginError(
        'REPO_STABLE_ID_MISMATCH',
        t(
          `安全拦截：私有仓 ${fullRepo} 的稳定 ID 发生漂移（期望 ${expectedRepoStableId}，实际 ${inspected.repoStableId}），已中止自动接入。`,
          `SECURITY REFUSAL: Repo '${fullRepo}' stable ID drifted (expected '${expectedRepoStableId}', got '${inspected.repoStableId}').`,
        ),
        { backend, repo: fullRepo },
      );
    }
    if (expectedBranch && inspected.branch !== expectedBranch) {
      throw new PluginError(
        'REPO_TEMPLATE_DRIFT',
        t(
          `安全拦截：私有仓 ${fullRepo} 的分支发生变更（期望 ${expectedBranch}，实际 ${inspected.branch}），已中止自动接入。`,
          `SECURITY REFUSAL: Repo '${fullRepo}' branch drifted (expected '${expectedBranch}', got '${inspected.branch}').`,
        ),
        { backend, repo: fullRepo, branch: inspected.branch },
      );
    }
    if (expectedTemplateSha && inspected.templateSha !== expectedTemplateSha) {
      throw new PluginError(
        'REPO_TEMPLATE_DRIFT',
        t(
          `安全拦截：私有仓 ${fullRepo} 的模板内容在发现与接入之间发生变更，已中止自动接入。`,
          `SECURITY REFUSAL: Repo '${fullRepo}' template digest changed between discovery and attach.`,
        ),
        { backend, repo: fullRepo, branch: inspected.branch },
      );
    }
    const secCheck = inspected.secretsInspect;
    if (
      inspected.secretsInspectError ||
      !secCheck ||
      secCheck.exists !== true ||
      secCheck.hasApiToken !== true ||
      secCheck.hasArchiveKey !== true ||
      secCheck.repoAllowed !== true ||
      secCheck.duplicateAllowSlugs === true ||
      !String(secCheck.secretsOid || '').trim()
    ) {
      const reason = inspected.secretsInspectError
        ? 'secrets_inspect_failed'
        : !secCheck || secCheck.exists !== true
          ? 'remote_secrets_file_missing'
          : secCheck.duplicateAllowSlugs === true
            ? 'duplicate_allow_slugs'
            : !String(secCheck.secretsOid || '').trim()
              ? 'missing_secrets_oid'
              : secCheck.hasApiToken !== true
                ? 'missing_api_token'
                : secCheck.hasArchiveKey !== true
                  ? 'missing_archive_key'
                  : 'allow_slugs_not_explicitly_matched';
      throw new PluginError(
        'EXISTING_REPO_REQUIRES_MANUAL_CONFIRM',
        t(
          `安全拦截：私有仓 ${fullRepo} 的远端密钥仓核验未满足自动无损接入条件（${reason}），已中止（0 远端写入）；请打开插件设置页确认后手动接入。`,
          `SECURITY REFUSAL: Remote CNB secrets check for '${fullRepo}' did not meet lossless auto-attach requirements (${reason}); aborted with 0 remote writes.`,
        ),
        { backend, repo: fullRepo, branch: inspected.branch, reason },
      );
    }
  }

  // Confirmed empty non-CloudDive private repo: require explicit confirmation before delegating to opInitRepo
  if (inspected.probeState === 'confirmed_empty') {
    if (params.confirmInitEmpty !== true) {
      return {
        ok: false,
        code: 'NOT_INITIALIZED_REPO',
        needsInitConfirm: true,
        probeState: 'confirmed_empty',
        backend,
        repo: fullRepo,
        branch: inspected.branch,
        message: t(
          `私有仓 ${fullRepo} 尚未初始化 CloudDive 启动模板，确认后将写入模板并同步网关口令（默认不覆写 CLOUDDIVE_ARCHIVE_KEY）。`,
          `Private repo ${fullRepo} is confirmed empty of CloudDive templates. Confirm to bootstrap templates and sync gateway token (CLOUDDIVE_ARCHIVE_KEY untouched by default).`,
        ),
      };
    }
    const initOut = await opInitRepo(
      cfg,
      {
        ...params,
        backend,
        repo: fullRepo,
        owner,
        repoName: repoLeaf,
        branch: inspected.branch,
        profileId,
        setDefault,
        isExistingRepoAttach: true,
        allowArchiveKeyInit: params.allowArchiveKeyInit === true,
        _bootstrapCoord: bootstrapCoord,
      },
      { callId, deadline },
    );
    attachCommitted = true;
    return initOut;
  }

  const detected = inspected.detected || {};
  const effectiveCpus = normalizeCpus(params.cpus ?? detected.cpus ?? cfg.default_cpus ?? 4, 4);
  const effectiveResolution = normalizeResolution(params.resolution || detected.resolution || cfg.default_resolution || DEFAULT_RESOLUTION) || DEFAULT_RESOLUTION;
  const effectiveBranch = inspected.branch || DEFAULT_BRANCH;
  const effectivePort = String(detected.port || DEFAULT_PORT);
  const effectiveStateTag = String(detected.stateTag || DEFAULT_STATE_TAG);

  const assertVaultImmutable = (finalMode, finalScope) => {
    if (finalMode === 'isolated') {
      assertVaultScopeNotInUse(cfg, finalScope, profileId);
    }
    if (!existingProfile) return;
    const prevMode = existingProfile.vaultMode === 'isolated' ? 'isolated' : 'inherit';
    const prevScope = prevMode === 'isolated' ? existingProfile.vaultScope : DEFAULT_VAULT_SCOPE;
    if (prevMode !== finalMode || prevScope !== finalScope) {
      throw new PluginError(
        'PROFILE_VAULT_IMMUTABLE',
        t(
          `档案「${profileId}」已绑定 ${prevMode === 'isolated' ? `独立 Vault (${prevScope})` : '全局 Vault'}，不支持原地切换 Vault 归属；请改用新档案 ID。`,
          `Profile '${profileId}' is already bound to ${prevMode === 'isolated' ? `isolated Vault (${prevScope})` : 'global Vault'}. Use a new profile ID.`,
        ),
      );
    }
  };

  const guardGlobalTokenOverwrite = () => {
    const otherGlobals = (Array.isArray(cfg.profiles) ? cfg.profiles : []).filter(
      (p) => p.id !== profileId && p.vaultMode !== 'isolated',
    );
    if (otherGlobals.length > 0 && params.confirmOverwriteGlobalToken !== true) {
      throw new PluginError(
        'GLOBAL_TOKEN_OVERWRITE_RISK',
        t(
          `当前已有 ${otherGlobals.length} 个档案共享全局 CLOUDDIVE_API_TOKEN（${otherGlobals.map((p) => p.id).join(', ')}）。为防止污染其他档案，请勾选「独立 Vault」接入，或显式确认覆写全局口令。`,
          `${otherGlobals.length} existing profile(s) share the global CLOUDDIVE_API_TOKEN. Enable Isolated Vault to avoid overwriting their token, or confirm global overwrite explicitly.`,
        ),
        { affectedProfiles: otherGlobals.map((p) => p.id) },
      );
    }
  };

  if (backend === 'cnb') {
    const secretsRepo = normalizeRepoSlug((readOnlyRemote ? '' : params.secretsRepo) || detected.secretsRepo || `${owner}/secrets`);
    const secretsFile = String((readOnlyRemote ? '' : params.secretsFile) || detected.secretsFile || 'clouddive.yml').trim().replace(/^\/+/, '') || 'clouddive.yml';
    const secretsBranch = String(detected.secretsBranch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH;
    const secInsp = inspected.secretsInspect;

    let finalVaultMode = wantIsolated ? 'isolated' : 'inherit';
    let finalVaultScope = wantIsolated ? allocateUniqueIsolatedScope(cfg, rawScopeParam, profileId) : DEFAULT_VAULT_SCOPE;
    let finalProviderMode = wantIsolated ? vaultProviderMode : 'host-safe-storage';
    let strategy = '';
    let touchedSecretsRepo = false;
    let apiTokenFingerprint = secInsp?.apiTokenFingerprint || '';
    let hasArchiveKey = Boolean(secInsp?.hasArchiveKey);

    const canMatchGlobal = Boolean(
      !readOnlyRemote &&
      !wantIsolated &&
      secInsp?.exists &&
      secInsp?.hasApiToken &&
      secInsp?.matchesLocalGatewayToken,
    );

    const assertCnbSecretsInspected = () => {
      if (inspected.secretsInspectError || !secInsp) {
        throw new PluginError(
          'REMOTE_SECRETS_INSPECT_FAILED',
          t(
            `探测远端 CNB 密钥仓 ${secretsRepo}/${secretsFile} 失败（${inspected.secretsInspectError || '无法确认远端密钥状态'}），为防止误判缺密钥并覆写远端网关口令，已中止接入；请检查令牌权限后重试。`,
            `Failed to inspect remote CNB secrets repo '${secretsRepo}/${secretsFile}' (${inspected.secretsInspectError || 'unknown status'}); refusing to sync or overwrite remote gateway token.`,
          ),
          { secretsRepo, secretsFile, detail: inspected.secretsInspectError || '' },
        );
      }
    };

    if (!readOnlyRemote && adoptionMode === 'user-supplied-token') {
      strategy = 'user-supplied-token';
      if (wantIsolated) {
        assertVaultImmutable('isolated', finalVaultScope);
        const initSecrets = {};
        if (vaultPlatformToken) initSecrets.cnb_token = vaultPlatformToken;
        if (userApiToken) initSecrets.clouddive_api_token = userApiToken;
        const initRes = await cindy.node.request({
          method: 'vault/init_scope',
          params: {
            scope: finalVaultScope,
            mode: finalProviderMode,
            ownerProfileId: profileId,
            createOnly: !existingProfile,
            ...(finalProviderMode === 'local-http'
              ? {
                  endpoint: String(params.vaultEndpoint || '').trim(),
                  tokenEnv: String(params.vaultTokenEnv || '').trim(),
                  tokenHeader: String(params.vaultTokenHeader || 'X-Vault-Token').trim(),
                }
              : { passphraseEnv: String(params.vaultPassphraseEnv || '').trim() }),
            ...(Object.keys(initSecrets).length > 0 ? { initialSecrets: initSecrets } : {}),
            pluginVersion: PLUGIN_VERSION,
          },
          timeoutMs: 25000,
        });
        if (!initRes?.ok) {
          throw new PluginError(initRes?.errorCode || 'VAULT_INIT_FAILED', initRes?.message || t('初始化独立 Vault 域失败。', 'Failed to initialize isolated Vault scope.'));
        }
      } else {
        assertVaultImmutable('inherit', DEFAULT_VAULT_SCOPE);
        guardGlobalTokenOverwrite();
      }
    } else if (!readOnlyRemote && adoptionMode === 'sync-api-token-only') {
      // NEVER bypass CNB remote secrets inspect failure (403/500/network) even when sync-api-token-only is passed explicitly!
      assertCnbSecretsInspected();
      // Round 8 P0: Require verified non-empty scalar repoStableId BEFORE creating vault scope or calling cnb/sync_secrets!
      const verifiedCnbSyncStableId = assertAttachSecretWriteIdentity();
      strategy = 'sync-api-token-only';
      if (wantIsolated) {
        assertVaultImmutable('isolated', finalVaultScope);
        const initSecrets = {};
        if (vaultPlatformToken) initSecrets.cnb_token = vaultPlatformToken;
        if (userApiToken) initSecrets.clouddive_api_token = userApiToken;
        const initRes = await cindy.node.request({
          method: 'vault/init_scope',
          params: {
            scope: finalVaultScope,
            mode: finalProviderMode,
            ownerProfileId: profileId,
            createOnly: !existingProfile,
            ...(Object.keys(initSecrets).length > 0 ? { initialSecrets: initSecrets } : {}),
            pluginVersion: PLUGIN_VERSION,
          },
          timeoutMs: 25000,
        });
        if (!initRes?.ok) {
          throw new PluginError(initRes?.errorCode || 'VAULT_INIT_FAILED', initRes?.message || t('初始化独立 Vault 域失败。', 'Failed to initialize isolated Vault scope.'));
        }
        const syncRes = await cindy.node.request({
          method: 'cnb/sync_secrets',
          params: {
            action: 'sync',
            secretsRepo,
            secretsFile,
            branch: secretsBranch,
            allowSlugs: [fullRepo],
            runnerRepo: fullRepo,
            runnerBranch: effectiveBranch,
            expectedRunnerRepoStableId: verifiedCnbSyncStableId,
            apiTokenOnly: true,
            vaultScope: finalVaultScope,
            autoGenerateSecrets: !userApiToken,
          },
          timeoutMs: 60000,
        });
        if (!syncRes?.ok) {
          throw new PluginError(syncRes?.errorCode || 'CNB_SECRETS_SYNC_FAILED', syncRes?.message || t('仅同步网关口令失败。', 'Failed to sync API token only.'));
        }
        touchedSecretsRepo = Boolean(syncRes.result?.updated);
      } else {
        assertVaultImmutable('inherit', DEFAULT_VAULT_SCOPE);
        const syncRes = await cindy.node.request({
          method: 'cnb/sync_secrets',
          params: {
            action: 'sync',
            secretsRepo,
            secretsFile,
            branch: secretsBranch,
            allowSlugs: [fullRepo],
            runnerRepo: fullRepo,
            runnerBranch: effectiveBranch,
            expectedRunnerRepoStableId: verifiedCnbSyncStableId,
            apiTokenOnly: true,
          },
          timeoutMs: 60000,
        });
        if (!syncRes?.ok) {
          throw new PluginError(syncRes?.errorCode || 'CNB_SECRETS_SYNC_FAILED', syncRes?.message || t('仅同步网关口令失败。', 'Failed to sync API token only.'));
        }
        touchedSecretsRepo = Boolean(syncRes.result?.updated);
      }
    } else if (!readOnlyRemote && (adoptionMode === 'auto' || adoptionMode === 'inherit-global') && canMatchGlobal) {
      strategy = 'matched-global';
      finalVaultMode = 'inherit';
      finalVaultScope = DEFAULT_VAULT_SCOPE;
      finalProviderMode = 'host-safe-storage';
      assertVaultImmutable('inherit', DEFAULT_VAULT_SCOPE);
    } else if (readOnlyRemote || adoptionMode === 'adopt-isolated' || (adoptionMode === 'auto' && secInsp?.exists && secInsp?.hasApiToken)) {
      assertCnbSecretsInspected();
      strategy = 'adopt-isolated';
      finalVaultMode = 'isolated';
      finalVaultScope = allocateUniqueIsolatedScope(cfg, rawScopeParam, profileId);
      finalProviderMode = vaultProviderMode;
      assertVaultImmutable('isolated', finalVaultScope);

      let adoptRes;
      if (!readOnlyRemote && wantIsolated) {
        // Explicit isolated-account attach: strictly seed/use targetScope (NEVER borrow global cnb_git_token!)
        const seedRes = await cindy.node.request({
          method: 'vault/init_scope',
          params: {
            scope: finalVaultScope,
            mode: finalProviderMode,
            ownerProfileId: profileId,
            createOnly: !existingProfile,
            ...(finalProviderMode === 'local-http'
              ? {
                  endpoint: String(params.vaultEndpoint || '').trim(),
                  tokenEnv: String(params.vaultTokenEnv || '').trim(),
                  tokenHeader: String(params.vaultTokenHeader || 'X-Vault-Token').trim(),
                }
              : { passphraseEnv: String(params.vaultPassphraseEnv || '').trim() }),
            ...(vaultPlatformToken ? { initialSecrets: { cnb_token: vaultPlatformToken } } : {}),
            pluginVersion: PLUGIN_VERSION,
          },
          timeoutMs: 25000,
        });
        if (!seedRes?.ok) {
          throw new PluginError(seedRes?.errorCode || 'VAULT_INIT_FAILED', seedRes?.message || t('初始化独立 Vault 域失败。', 'Failed to initialize isolated Vault scope.'));
        }
        adoptRes = await cindy.node.request({
          method: 'cnb/adopt_remote_secrets_to_scope',
          params: {
            sourceVaultScope: finalVaultScope,
            targetScope: finalVaultScope,
            ownerProfileId: profileId,
            mode: finalProviderMode,
            repo: fullRepo,
            secretsRepo,
            secretsFile,
            branch: secretsBranch,
            pluginVersion: PLUGIN_VERSION,
          },
          timeoutMs: 60000,
        });
      } else {
        // Global CNB token (including readOnlyRemote lossless auto-attach):
        // multiplex via cnb/sync_secrets (action='adopt_to_scope') for ZERO ghost.json permission changes!
        assertWithinDeadline(deadline, 'cnb_adopt_to_scope');
        adoptRes = await cindy.node.request({
          method: 'cnb/sync_secrets',
          params: {
            action: 'adopt_to_scope',
            targetScope: finalVaultScope,
            ownerProfileId: profileId,
            createOnly: !existingProfile,
            mode: finalProviderMode,
            ...(finalProviderMode === 'local-http'
              ? {
                  endpoint: String(params.vaultEndpoint || '').trim(),
                  tokenEnv: String(params.vaultTokenEnv || '').trim(),
                  tokenHeader: String(params.vaultTokenHeader || 'X-Vault-Token').trim(),
                }
              : { passphraseEnv: String(params.vaultPassphraseEnv || '').trim() }),
            repo: fullRepo,
            secretsRepo,
            secretsFile,
            branch: secretsBranch,
            ...(readOnlyRemote
              ? {
                  requireExplicitAllowSlug: true,
                  requireArchiveKey: true,
                  verifyAuthenticatedPrivacy: true,
                  ...(expectedAccountLogin ? { expectedAccountLogin } : {}),
                  ...(secInsp?.secretsOid ? { expectedSecretsOid: secInsp.secretsOid } : {}),
                }
              : {}),
            pluginVersion: PLUGIN_VERSION,
          },
          timeoutMs: capTimeoutByDeadline(60000, deadline),
        });
      }
      if (!adoptRes?.ok || !adoptRes.result?.adopted) {
        throw new PluginError(
          adoptRes?.errorCode || 'CNB_ADOPT_SECRETS_FAILED',
          adoptRes?.message || t('从远端 CNB 密钥仓无损承接密钥失败。', 'Failed to adopt secrets from remote CNB secrets repo.'),
        );
      }
      if (readOnlyRemote && (adoptRes.result.hasArchiveKey !== true || adoptRes.result.repoAllowed !== true)) {
        throw new PluginError(
          'EXISTING_REPO_REQUIRES_MANUAL_CONFIRM',
          t(
            `安全拦截：远端 CNB 密钥承接结果未满足双密钥或显式 allow_slugs 要求，已中止自动接入。`,
            `SECURITY REFUSAL: Remote CNB adopt receipt did not confirm archive key and explicit allow_slugs.`,
          ),
          { backend, repo: fullRepo },
        );
      }
      apiTokenFingerprint = adoptRes.result.apiTokenFingerprint || apiTokenFingerprint;
      hasArchiveKey = Boolean(adoptRes.result.hasArchiveKey);
      touchedSecretsRepo = false;
    } else {
      // Physically impossible when readOnlyRemote === true (belt-and-suspenders guard)
      if (readOnlyRemote) {
        throw new PluginError(
          'EXISTING_REPO_REQUIRES_MANUAL_CONFIRM',
          t(`安全拦截：只读自动接入禁止写入远端密钥仓 ${secretsRepo}。`, `SECURITY REFUSAL: readOnlyRemote auto-attach forbids writing remote secrets repo '${secretsRepo}'.`),
        );
      }
      // NEVER treat a CNB remote secrets inspect error (403/500/network) as "missing secrets" and overwrite remote gateway token!
      assertCnbSecretsInspected();
      // Round 8 P0: Require verified non-empty scalar repoStableId BEFORE creating vault/secretsRepo or calling cnb/sync_secrets!
      const verifiedCnbBootstrapStableId = assertAttachSecretWriteIdentity();
      // Existing CloudDive repo with confirmed-missing remote secrets: sync API token ONLY by default (NEVER overwrite CLOUDDIVE_ARCHIVE_KEY!)
      strategy = 'bootstrap-missing-secrets';
      assertVaultImmutable(finalVaultMode, finalVaultScope);
      if (wantIsolated) {
        const initRes = await cindy.node.request({
          method: 'vault/init_scope',
          params: {
            scope: finalVaultScope,
            mode: finalProviderMode,
            ownerProfileId: profileId,
            createOnly: !existingProfile,
            ...(vaultPlatformToken ? { initialSecrets: { cnb_token: vaultPlatformToken } } : {}),
            pluginVersion: PLUGIN_VERSION,
          },
          timeoutMs: 25000,
        });
        if (!initRes?.ok) {
          throw new PluginError(initRes?.errorCode || 'VAULT_INIT_FAILED', initRes?.message || t('初始化独立 Vault 域失败。', 'Failed to initialize isolated Vault scope.'));
        }
      }
      await ensureCnbPrivateRepoExists(secretsRepo, 'CloudDive private secrets repository', {
        callId,
        vaultScope: finalVaultMode === 'isolated' ? finalVaultScope : '',
      });
      const allowArchiveInit = params.allowArchiveKeyInit === true;
      const syncRes = await cindy.node.request({
        method: 'cnb/sync_secrets',
        params: {
          action: 'sync',
          secretsRepo,
          secretsFile,
          branch: secretsBranch,
          allowSlugs: [fullRepo],
          runnerRepo: fullRepo,
          runnerBranch: effectiveBranch,
          expectedRunnerRepoStableId: verifiedCnbBootstrapStableId,
          apiTokenOnly: !allowArchiveInit,
          ...(allowArchiveInit ? { allowArchiveKeyWrite: true } : {}),
          ...(finalVaultMode === 'isolated' ? { vaultScope: finalVaultScope, autoGenerateSecrets: true } : {}),
        },
        timeoutMs: 60000,
      });
      if (!syncRes?.ok) {
        throw new PluginError(syncRes?.errorCode || 'CNB_SECRETS_SYNC_FAILED', syncRes?.message || t('同步 CNB 私有密钥仓失败。', 'Failed to sync CNB secrets repo.'));
      }
      touchedSecretsRepo = Boolean(syncRes.result?.updated);
    }

    if (finalVaultMode === 'isolated' && attachAiOverride?.mode === 'isolated-custom' && attachAiOverrideApiKey) {
      await saveChatApiKeyWithFence({
        scope: finalVaultScope,
        apiKey: attachAiOverrideApiKey,
        provider: attachAiOverride.provider || '',
        baseUrl: attachAiOverride.baseUrl || '',
        expectedEntryClearSeq: getAiKeyPushGate(cfg, finalVaultScope).clearSeq,
      });
    }

    const cnbNeedsGlobalTokenFinalize = Boolean(!wantIsolated && strategy === 'user-supplied-token');
    if (cnbNeedsGlobalTokenFinalize && !inspected.repoStableId) {
      throw new PluginError(
        'REPO_IDENTITY_UNVERIFIED',
        t(
          `安全拦截：CNB 仓库 ${fullRepo} 缺少非空稳定 ID（repoStableId），无法签发全局口令回写围栏，已中止接入。`,
          `SECURITY REFUSAL: CNB repo '${fullRepo}' lacks a non-empty repoStableId required for fenced global token finalization.`,
        ),
        { backend: 'cnb', repo: fullRepo },
      );
    }
    let cnbPendingTokenSaveObj = null;
    if (cnbNeedsGlobalTokenFinalize) {
      const preMeta = await readGatewaySecretsSnapshotMeta();
      cnbPendingTokenSaveObj = {
        opId: generateCoordOpId('toksave'),
        generation: 1,
        repo: fullRepo,
        repoStableId: inspected.repoStableId,
        vaultScope: DEFAULT_VAULT_SCOPE,
        preMetaValid: Boolean(preMeta?.available),
        prePrimarySaved: preMeta.available ? preMeta.primary.saved : true,
        preMirrorSaved: preMeta.available ? preMeta.mirror.saved : true,
        ...(preMeta.available && preMeta.primary.tail ? { prePrimaryTail: preMeta.primary.tail } : {}),
        ...(preMeta.available && preMeta.mirror.tail ? { preMirrorTail: preMeta.mirror.tail } : {}),
        ...(preMeta.available && preMeta.primary.version && preMeta.primary.versionField
          ? { prePrimaryVersion: preMeta.primary.version, prePrimaryVersionField: preMeta.primary.versionField }
          : {}),
        ...(preMeta.available && preMeta.mirror.version && preMeta.mirror.versionField
          ? { preMirrorVersion: preMeta.mirror.version, preMirrorVersionField: preMeta.mirror.versionField }
          : {}),
        updatedAt: Date.now(),
      };
    }

    const entry = {
      id: profileId,
      label: String(params.label || profileId).trim() || profileId,
      backend: 'cnb',
      repo: fullRepo,
      branch: effectiveBranch,
      port: effectivePort,
      stateTag: effectiveStateTag,
      cpus: effectiveCpus,
      resolution: effectiveResolution,
      secretsRepo,
      secretsBranch,
      secretsFile,
      vaultMode: finalVaultMode,
      vaultScope: finalVaultScope,
      vaultProviderMode: finalProviderMode,
      ...(inspected.repoStableId ? { repoStableId: inspected.repoStableId } : {}),
      secretBindingVerified: !cnbNeedsGlobalTokenFinalize,
      secretBindingUnverified: cnbNeedsGlobalTokenFinalize,
      templateDriftFrozen: false,
      ...(cnbPendingTokenSaveObj ? { pendingTokenSave: cnbPendingTokenSaveObj } : {}),
      ...(readOnlyRemote ? { autoAttachedLossless: true, preserveRemoteTemplates: true } : {}),
      ...(inspected.templateSha ? { lastTemplateSha: inspected.templateSha } : {}),
      ...(attachAiOverride ? { aiOverride: attachAiOverride } : {}),
      workdirBinding: String(params.workdirBinding || '').trim(),
      sessionBinding: String(params.sessionBinding || '').trim(),
      taskKindBinding: String(params.taskKindBinding || '').trim(),
    };

    let nextDefault = profileId;
    const commitMutator = (latestCfg) => {
      assertNoBootstrapConflictOnCfg(latestCfg, repoCoordKey, {
        ownOpId: bootstrapCoord?.opId || '',
        ownGeneration: bootstrapCoord?.generation || 0,
      });
      const latestPrev = (Array.isArray(latestCfg.profiles) ? latestCfg.profiles : []).find((p) => p.id === profileId);
      assertProfileRepoNotConflicting(latestPrev);
      if (finalVaultMode === 'isolated') {
        assertVaultScopeNotInUse(latestCfg, finalVaultScope, profileId);
      }
      const nextProfiles = Array.isArray(latestCfg.profiles) ? [...latestCfg.profiles] : [];
      const idx = nextProfiles.findIndex((p) => p.id === profileId);
      if (idx >= 0) nextProfiles[idx] = { ...nextProfiles[idx], ...entry };
      else nextProfiles.push(entry);
      nextDefault = setDefault || !latestCfg.defaultProfileId ? profileId : latestCfg.defaultProfileId;
      return {
        ...latestCfg,
        default_backend: setDefault ? 'cnb' : latestCfg.default_backend,
        defaultProfileId: nextDefault,
        profiles: nextProfiles,
      };
    };
    assertWithinDeadline(deadline, 'attach_cnb_commit');
    if (bootstrapCoord) {
      await commitAndReleasePendingCoord(bootstrapCoord, commitMutator);
    } else {
      await mutateKvConfig(commitMutator);
    }
    attachCommitted = true;
    bc?.postMessage({ type: 'settings-changed' });
    if (finalVaultMode === 'isolated') bc?.postMessage({ type: 'vault-scopes-changed', scope: finalVaultScope });

    return {
      ok: true,
      attached: true,
      backend: 'cnb',
      profileId,
      repo: fullRepo,
      repoStableId: inspected.repoStableId || '',
      templateSha: inspected.templateSha || '',
      branch: effectiveBranch,
      cpus: effectiveCpus,
      resolution: effectiveResolution,
      secretsRepo,
      secretsFile,
      strategy,
      vaultMode: finalVaultMode,
      vaultScope: finalVaultScope,
      vaultProviderMode: finalProviderMode,
      apiTokenFingerprint,
      hasArchiveKey,
      touchedRunnerRepo: false,
      touchedSecretsRepo,
      touchedArchiveKey: false,
      secretBindingVerified: !cnbNeedsGlobalTokenFinalize,
      ...(cnbPendingTokenSaveObj
        ? {
            pendingTokenSaveOpId: cnbPendingTokenSaveObj.opId,
            pendingTokenSaveGeneration: cnbPendingTokenSaveObj.generation,
          }
        : {}),
      defaultProfileId: nextDefault,
    };
  }

  // GitHub existing CloudDive repo attach (never overwrites .devcontainer/devcontainer.json or CLOUDDIVE_ARCHIVE_KEY)
  const finalVaultMode = wantIsolated ? 'isolated' : 'inherit';
  const finalVaultScope = wantIsolated ? allocateUniqueIsolatedScope(cfg, rawScopeParam, profileId) : DEFAULT_VAULT_SCOPE;
  const finalProviderMode = wantIsolated ? vaultProviderMode : 'host-safe-storage';
  assertVaultImmutable(finalVaultMode, finalVaultScope);

  const ghMode = adoptionMode === 'auto'
    ? (inspected.localGatewayTokenPresent && !wantIsolated ? 'reuse-local' : 'user-supplied-token')
    : adoptionMode;

  if (!wantIsolated && ghMode === 'user-supplied-token') {
    guardGlobalTokenOverwrite();
  }
  // Round 8 P0: Validate non-empty scalar repoStableId BEFORE creating isolated vault scope or syncing GitHub secrets!
  const verifiedGhSyncStableId = ghMode === 'sync-api-token-only' ? assertAttachSecretWriteIdentity() : '';

  if (wantIsolated) {
    const initSecrets = {};
    if (vaultPlatformToken) initSecrets.github_token = vaultPlatformToken;
    if (userApiToken) initSecrets.clouddive_api_token = userApiToken;
    const initRes = await cindy.node.request({
      method: 'vault/init_scope',
      params: {
        scope: finalVaultScope,
        mode: finalProviderMode,
        ownerProfileId: profileId,
        createOnly: !existingProfile,
        ...(finalProviderMode === 'local-http'
          ? {
              endpoint: String(params.vaultEndpoint || '').trim(),
              tokenEnv: String(params.vaultTokenEnv || '').trim(),
              tokenHeader: String(params.vaultTokenHeader || 'X-Vault-Token').trim(),
            }
          : { passphraseEnv: String(params.vaultPassphraseEnv || '').trim() }),
        ...(Object.keys(initSecrets).length > 0 ? { initialSecrets: initSecrets } : {}),
        pluginVersion: PLUGIN_VERSION,
      },
      timeoutMs: 25000,
    });
    if (!initRes?.ok) {
      throw new PluginError(initRes?.errorCode || 'VAULT_INIT_FAILED', initRes?.message || t('初始化独立 Vault 域失败。', 'Failed to initialize isolated Vault scope.'));
    }
  }

  let secretsSync = null;
  let touchedSecretsRepo = false;
  if (ghMode === 'sync-api-token-only') {
    const sRes = await cindy.node.request({
      method: 'github/sync_secrets',
      params: {
        repo: fullRepo,
        apiTokenOnly: true,
        forbidArchiveKeyWrite: true,
        expectedRepoStableId: verifiedGhSyncStableId,
        ...(wantIsolated ? { vaultScope: finalVaultScope, autoGenerateSecrets: !userApiToken } : {}),
      },
      timeoutMs: 75000,
    });
    if (sRes?.ok && sRes.result) {
      if (sRes.result.status === 'retryable_sync_failed' || (sRes.result.ok === false && sRes.result.status !== 'manual_sync_required')) {
        throw new PluginError(
          'GITHUB_SECRETS_SYNC_FAILED',
          sRes.result.reason || t('同步 GitHub Codespaces 密钥失败（可重试），已中止接入。', 'Failed to sync GitHub Codespaces secrets (retryable).'),
          { secretsSync: sRes.result },
        );
      }
      secretsSync = sRes.result;
      touchedSecretsRepo = Boolean(sRes.result.synced);
    } else if (sRes?.errorCode === 'GH_NOT_INSTALLED') {
      secretsSync = {
        synced: false,
        status: 'manual_sync_required',
        apiTokenOnly: true,
        touchedArchiveKey: false,
        needsManualSecrets: true,
        secretsUrl: `https://github.com/${fullRepo}/settings/secrets/codespaces`,
        reason: sRes?.message || 'gh CLI not installed',
      };
    } else {
      throw new PluginError(
        sRes?.errorCode || 'GITHUB_SECRETS_SYNC_FAILED',
        sRes?.message || t('同步 GitHub Codespaces 密钥失败。', 'Failed to sync GitHub Codespaces secrets.'),
        { result: sRes?.result || null },
      );
    }
  }

  if (finalVaultMode === 'isolated' && attachAiOverride?.mode === 'isolated-custom' && attachAiOverrideApiKey) {
    await saveChatApiKeyWithFence({
      scope: finalVaultScope,
      apiKey: attachAiOverrideApiKey,
      provider: attachAiOverride.provider || '',
      baseUrl: attachAiOverride.baseUrl || '',
      expectedEntryClearSeq: getAiKeyPushGate(cfg, finalVaultScope).clearSeq,
    });
  }

  const ghPendingManual = Boolean(secretsSync && (!secretsSync.synced || secretsSync.needsManualSecrets));
  // P0-1: GitHub `reuse-local` only proves a local saved boolean, NEVER proves token ownership on remote repo -> NEVER issue secretBindingVerified:true!
  // AND non-isolated `user-supplied-token` MUST stay unverified until UI saves global `/secrets` AND calls fenced `ui/complete_user_token_attach`!
  const ghReuseLocalUnverified = ghMode === 'reuse-local';
  const ghNeedsGlobalTokenFinalize = Boolean(!wantIsolated && ghMode === 'user-supplied-token');
  if (ghNeedsGlobalTokenFinalize && !inspected.repoStableId) {
    throw new PluginError(
      'REPO_IDENTITY_UNVERIFIED',
      t(
        `安全拦截：GitHub 仓库 ${fullRepo} 缺少非空稳定 ID（repoStableId），无法签发全局口令回写围栏，已中止接入。`,
        `SECURITY REFUSAL: GitHub repo '${fullRepo}' lacks a non-empty repoStableId required for fenced global token finalization.`,
      ),
      { backend: 'github', repo: fullRepo },
    );
  }
  let ghPendingTokenSave = null;
  if (ghNeedsGlobalTokenFinalize) {
    const preMeta = await readGatewaySecretsSnapshotMeta();
    ghPendingTokenSave = {
      opId: generateCoordOpId('toksave'),
      generation: 1,
      repo: fullRepo,
      repoStableId: inspected.repoStableId,
      vaultScope: DEFAULT_VAULT_SCOPE,
      preMetaValid: Boolean(preMeta?.available),
      prePrimarySaved: preMeta.available ? preMeta.primary.saved : true,
      preMirrorSaved: preMeta.available ? preMeta.mirror.saved : true,
      ...(preMeta.available && preMeta.primary.tail ? { prePrimaryTail: preMeta.primary.tail } : {}),
      ...(preMeta.available && preMeta.mirror.tail ? { preMirrorTail: preMeta.mirror.tail } : {}),
      ...(preMeta.available && preMeta.primary.version && preMeta.primary.versionField
        ? { prePrimaryVersion: preMeta.primary.version, prePrimaryVersionField: preMeta.primary.versionField }
        : {}),
      ...(preMeta.available && preMeta.mirror.version && preMeta.mirror.versionField
        ? { preMirrorVersion: preMeta.mirror.version, preMirrorVersionField: preMeta.mirror.versionField }
        : {}),
      updatedAt: Date.now(),
    };
  }
  const ghPendingPayload = ghPendingManual
    ? {
        required: true,
        pendingOpId: generateCoordOpId('pend'),
        pendingGeneration: 1,
        repoStableId: inspected.repoStableId || '',
        credentialSource: finalVaultMode === 'isolated' ? 'isolated-vault' : 'global-vault',
        vaultScope: finalVaultScope,
        secretsUrl: secretsSync.secretsUrl || `https://github.com/${fullRepo}/settings/secrets/codespaces`,
        items: {
          apiToken: secretsSync?.items?.apiToken || 'pending',
          archiveKey: secretsSync?.items?.archiveKey || 'exists',
        },
        updatedAt: Date.now(),
      }
    : null;

  const entry = {
    id: profileId,
    label: String(params.label || profileId).trim() || profileId,
    backend: 'github',
    repo: fullRepo,
    branch: effectiveBranch,
    port: effectivePort,
    stateTag: effectiveStateTag,
    cpus: effectiveCpus,
    resolution: effectiveResolution,
    machine: String(params.machine || detected.machine || '').trim(),
    location: String(params.location || '').trim(),
    vaultMode: finalVaultMode,
    vaultScope: finalVaultScope,
    vaultProviderMode: finalProviderMode,
    ...(inspected.repoStableId ? { repoStableId: inspected.repoStableId } : {}),
    ...(inspected.templateSha ? { lastTemplateSha: inspected.templateSha } : {}),
    secretBindingVerified: !ghPendingManual && !ghReuseLocalUnverified && !ghNeedsGlobalTokenFinalize,
    secretBindingUnverified: ghReuseLocalUnverified || ghNeedsGlobalTokenFinalize,
    templateDriftFrozen: false,
    ...(ghPendingTokenSave ? { pendingTokenSave: ghPendingTokenSave } : {}),
    ...(ghPendingPayload ? { pendingSecretsSync: ghPendingPayload } : {}),
    ...(attachAiOverride ? { aiOverride: attachAiOverride } : {}),
    workdirBinding: String(params.workdirBinding || '').trim(),
    sessionBinding: String(params.sessionBinding || '').trim(),
    taskKindBinding: String(params.taskKindBinding || '').trim(),
  };

  let nextDefault = profileId;
  assertWithinDeadline(deadline, 'attach_github_commit');
  const ghCommitMutator = (latestCfg) => {
    assertNoBootstrapConflictOnCfg(latestCfg, repoCoordKey, {
      ownOpId: bootstrapCoord?.opId || '',
      ownGeneration: bootstrapCoord?.generation || 0,
    });
    const latestPrev = (Array.isArray(latestCfg.profiles) ? latestCfg.profiles : []).find((p) => p.id === profileId);
    assertProfileRepoNotConflicting(latestPrev);
    if (finalVaultMode === 'isolated') {
      assertVaultScopeNotInUse(latestCfg, finalVaultScope, profileId);
    }
    const nextProfiles = Array.isArray(latestCfg.profiles) ? [...latestCfg.profiles] : [];
    const idx = nextProfiles.findIndex((p) => p.id === profileId);
    if (idx >= 0) nextProfiles[idx] = { ...nextProfiles[idx], ...entry };
    else nextProfiles.push(entry);
    nextDefault = setDefault || !latestCfg.defaultProfileId ? profileId : latestCfg.defaultProfileId;
    return {
      ...latestCfg,
      default_backend: setDefault ? 'github' : latestCfg.default_backend,
      defaultProfileId: nextDefault,
      profiles: nextProfiles,
    };
  };
  if (bootstrapCoord) {
    await commitAndReleasePendingCoord(bootstrapCoord, ghCommitMutator);
  } else {
    await mutateKvConfig(ghCommitMutator);
  }
  attachCommitted = true;
  bc?.postMessage({ type: 'settings-changed' });
  if (finalVaultMode === 'isolated') bc?.postMessage({ type: 'vault-scopes-changed', scope: finalVaultScope });

  return {
    ok: true,
    attached: true,
    backend: 'github',
    profileId,
    repo: fullRepo,
    repoStableId: inspected.repoStableId || '',
    branch: effectiveBranch,
    cpus: effectiveCpus,
    resolution: effectiveResolution,
    machine: entry.machine,
    strategy: ghMode,
    vaultMode: finalVaultMode,
    vaultScope: finalVaultScope,
    vaultProviderMode: finalProviderMode,
    touchedRunnerRepo: false,
    touchedSecretsRepo,
    touchedArchiveKey: false,
    secretBindingVerified: !ghPendingManual && !ghReuseLocalUnverified && !ghNeedsGlobalTokenFinalize,
    ...(ghPendingTokenSave
      ? {
          pendingTokenSaveOpId: ghPendingTokenSave.opId,
          pendingTokenSaveGeneration: ghPendingTokenSave.generation,
        }
      : {}),
    ...(ghPendingPayload ? { pendingSecretsSync: ghPendingPayload } : {}),
    ...(secretsSync
      ? {
          secretsSynced: Boolean(secretsSync.synced),
          needsManualSecrets: ghPendingManual,
          secretsStatus: ghPendingManual ? 'pending_manual_sync' : (secretsSync.synced ? 'synced' : 'unverified'),
          secretsUrl: secretsSync.secretsUrl,
          secretsSyncReason: secretsSync.reason || '',
        }
      : {}),
    defaultProfileId: nextDefault,
  };
  } finally {
    if (ownsBootstrapCoord && bootstrapCoord && !attachCommitted) {
      await releasePendingCoord(bootstrapCoord, { markReconcileIfPostSent: true, reason: 'attach_aborted' }).catch(() => {});
    }
  }
}

async function opCompleteUserTokenAttach(cfg, params = {}) {
  const pid = String(params.profileId || params.profile || '').trim();
  const pendingOpId = String(params.pendingTokenSaveOpId || '').trim();
  const pendingGen = Number(params.pendingTokenSaveGeneration);
  const rawRepo = String(params.repo || '').trim();
  const repoStableId = String(params.repoStableId || '').trim();
  const vaultScope = String(params.vaultScope || '').trim();
  if (
    !pid ||
    !pendingOpId ||
    !Number.isSafeInteger(pendingGen) ||
    pendingGen < 1 ||
    !rawRepo ||
    !repoStableId ||
    vaultScope !== DEFAULT_VAULT_SCOPE
  ) {
    throw new PluginError(
      'INVALID_ARGS',
      t(
        '完成全局手动令牌授信需提供完整的围栏参数（profileId / pendingTokenSaveOpId / pendingTokenSaveGeneration / repo / repoStableId / vaultScope="default"）。',
        'Completing user-supplied-token attach requires complete fence fields (profileId, pendingTokenSaveOpId, pendingTokenSaveGeneration, repo, non-empty repoStableId, vaultScope="default").',
      ),
    );
  }
  // P0-1: Strictly require a dual-204 saveReceipt bound to THIS pendingTokenSaveOpId & generation!
  const receipt = params.saveReceipt && typeof params.saveReceipt === 'object' && !Array.isArray(params.saveReceipt)
    ? params.saveReceipt
    : null;
  if (
    !receipt ||
    String(receipt.opId || '').trim() !== pendingOpId ||
    Number(receipt.generation) !== pendingGen ||
    Number(receipt.primaryStatus) !== 204 ||
    Number(receipt.mirrorStatus) !== 204
  ) {
    throw new PluginError(
      'TOKEN_SAVE_UNVERIFIABLE',
      t(
        `安全拦截：全局手动口令写入回执缺失或未返回严格双 204（primary=${Number(receipt?.primaryStatus || 0)}, mirror=${Number(receipt?.mirrorStatus || 0)}），拒绝晋升已验证态。`,
        `SECURITY REFUSAL: Missing or non-204 global token saveReceipt (primary=${Number(receipt?.primaryStatus || 0)}, mirror=${Number(receipt?.mirrorStatus || 0)}); refusing verified promotion.`,
      ),
      { profileId: pid, repo: rawRepo },
    );
  }
  const rawSavedTail = typeof receipt.savedTail === 'string' ? receipt.savedTail.trim() : '';
  // P0-1: Strictly require a non-empty exact 4-character savedTail in saveReceipt!
  if (!rawSavedTail || rawSavedTail.length !== 4) {
    throw new PluginError(
      'TOKEN_SAVE_UNVERIFIABLE',
      t(
        '安全拦截：全局手动口令写入回执缺少合法 4 位尾号（savedTail），拒绝晋升已验证态。',
        'SECURITY REFUSAL: Global token saveReceipt lacks a valid 4-character savedTail; refusing verified promotion.',
      ),
      { profileId: pid, repo: rawRepo },
    );
  }
  const savedTail = rawSavedTail;
  const wantRepoNorm = normalizeRepoSlug(rawRepo).toLowerCase();
  // P0-1: Read a SINGLE authoritative post-save /secrets snapshot (no dual parallel GET /secrets!)
  const postMeta = await readGatewaySecretsSnapshotMeta();
  if (!postMeta.available) {
    throw new PluginError(
      'TOKEN_SAVE_UNVERIFIABLE',
      t(
        '安全拦截：全局保险库 /secrets 返回异常或存在重复/非布尔条目（available=false），拒绝晋升已验证态。',
        'SECURITY REFUSAL: Global /secrets snapshot is unavailable or malformed (duplicate keys / non-boolean saved); refusing verified promotion.',
      ),
      { profileId: pid, repo: rawRepo },
    );
  }
  if (postMeta.primary.saved !== true || postMeta.mirror.saved !== true) {
    throw new PluginError(
      'GLOBAL_TOKEN_NOT_SAVED',
      t(
        '全局保险库尚未完整保存 clouddive_api_token 与 gateway_sync_token，拒绝将手动令牌接入档案晋升为已验证状态。',
        'Global vault does not hold both clouddive_api_token and gateway_sync_token; refusing to promote user-supplied-token profile to verified.',
      ),
      { profileId: pid, repo: rawRepo },
    );
  }
  await mutateKvConfig((latestCfg) => {
    const nextProfiles = Array.isArray(latestCfg.profiles) ? [...latestCfg.profiles] : [];
    const idx = nextProfiles.findIndex((p) => p.id === pid);
    if (idx < 0) {
      throw new PluginError('PROFILE_NOT_FOUND', t(`未找到档案「${pid}」。`, `Profile '${pid}' not found.`), { profileId: pid });
    }
    const cur = nextProfiles[idx];
    const pts = cur.pendingTokenSave;
    const curRepoNorm = cur.repo ? normalizeRepoSlug(cur.repo).toLowerCase() : '';
    const curStableId = String(cur.repoStableId || '').trim();
    const curVaultMode = cur.vaultMode === 'isolated' ? 'isolated' : 'inherit';
    if (
      curVaultMode !== 'inherit' ||
      !pts ||
      typeof pts !== 'object' ||
      String(pts.opId || '').trim() !== pendingOpId ||
      Number(pts.generation) !== pendingGen ||
      curRepoNorm !== wantRepoNorm ||
      normalizeRepoSlug(String(pts.repo || '')).toLowerCase() !== wantRepoNorm ||
      !curStableId ||
      curStableId !== repoStableId ||
      String(pts.repoStableId || '').trim() !== repoStableId ||
      String(pts.vaultScope || '').trim() !== DEFAULT_VAULT_SCOPE
    ) {
      throw new PluginError(
        'STALE_OPERATION_FENCED',
        t(
          `安全拦截：全局手动令牌授信围栏校验失败（档案「${pid}」的 pendingTokenSaveOpId / generation / repo / repoStableId / vaultScope 不匹配），拒绝晋升已验证态。`,
          `SECURITY REFUSAL: Fenced user-supplied-token promotion failed for profile '${pid}' (opId/generation/repo/repoStableId/vaultScope mismatch).`,
        ),
        { profileId: pid, repo: rawRepo },
      );
    }

    // P0-1: Pre-save /secrets baseline snapshot MUST have been valid (NEVER treat pre-save read failure empty strings as a change!)
    if (pts.preMetaValid !== true) {
      throw new PluginError(
        'TOKEN_SAVE_UNVERIFIABLE',
        t(
          `安全拦截：写前 /secrets 基线快照不可用（preMetaValid=false），无法证明本次写入生效，档案「${pid}」保持未验证态（0 出站）。`,
          `SECURITY REFUSAL: Pre-save /secrets baseline snapshot was unavailable (preMetaValid=false); refusing verified promotion for profile '${pid}'.`,
        ),
        { profileId: pid, repo: rawRepo },
      );
    }

    // P0-1 & Round 7 P1-2: Prove THIS save actually took effect against the validated pre-attach baseline using the SINGLE postMeta snapshot!
    const prePrimaryVer = String(pts.prePrimaryVersion || '').trim();
    const prePrimaryVerField = String(pts.prePrimaryVersionField || '').trim();
    const preMirrorVer = String(pts.preMirrorVersion || '').trim();
    const preMirrorVerField = String(pts.preMirrorVersionField || '').trim();
    const prePrimaryTail = String(pts.prePrimaryTail || '').trim();
    const preMirrorTail = String(pts.preMirrorTail || '').trim();

    const postPrimarySaved = postMeta.primary.saved === true;
    const postMirrorSaved = postMeta.mirror.saved === true;
    const postPrimaryTail = String(postMeta.primary.tail || '').trim();
    const postMirrorTail = String(postMeta.mirror.tail || '').trim();
    const postPrimaryVer = String(postMeta.primary.version || '').trim();
    const postPrimaryVerField = String(postMeta.primary.versionField || '').trim();
    const postMirrorVer = String(postMeta.mirror.version || '').trim();
    const postMirrorVerField = String(postMeta.mirror.versionField || '').trim();

    const postBothTailMatch = Boolean(
      postPrimaryTail.length === 4 &&
        postMirrorTail.length === 4 &&
        postPrimaryTail === savedTail &&
        postMirrorTail === savedTail,
    );
    const postTailConsistentIfPresent =
      (!postPrimaryTail || postPrimaryTail === savedTail) &&
      (!postMirrorTail || postMirrorTail === savedTail);
    const postBothVerPresent = Boolean(postPrimaryVer && postPrimaryVerField && postMirrorVer && postMirrorVerField);

    // Proof 1 (absent -> saved): NEVER pass without verifiable post-save evidence on BOTH keys!
    // If a pre-save version existed on a key, require the EXACT SAME source field to change; never allow cross-field switch.
    const freshPrimaryVerOk = Boolean(
      postPrimaryVer &&
        postPrimaryVerField &&
        (!prePrimaryVer || (prePrimaryVerField === postPrimaryVerField && postPrimaryVer !== prePrimaryVer)),
    );
    const freshMirrorVerOk = Boolean(
      postMirrorVer &&
        postMirrorVerField &&
        (!preMirrorVer || (preMirrorVerField === postMirrorVerField && postMirrorVer !== preMirrorVer)),
    );
    const proofFreshBoth =
      pts.preMetaValid === true &&
      pts.prePrimarySaved === false &&
      pts.preMirrorSaved === false &&
      postPrimarySaved &&
      postMirrorSaved &&
      postTailConsistentIfPresent &&
      (postBothTailMatch || (postBothVerPresent && freshPrimaryVerOk && freshMirrorVerOk));
    // Proof 2 (existing -> version changed): BOTH pre & post versions non-empty AND from the EXACT SAME source field (version/updatedAt/etag) and changed on BOTH keys!
    const proofVersionChanged =
      Boolean(
        prePrimaryVerField &&
          postPrimaryVerField &&
          prePrimaryVerField === postPrimaryVerField &&
          prePrimaryVer &&
          postPrimaryVer &&
          prePrimaryVer !== postPrimaryVer,
      ) &&
      Boolean(
        preMirrorVerField &&
          postMirrorVerField &&
          preMirrorVerField === postMirrorVerField &&
          preMirrorVer &&
          postMirrorVer &&
          preMirrorVer !== postMirrorVer,
      ) &&
      postTailConsistentIfPresent;
    // Proof 3 (existing -> tail changed): BOTH pre & post tails non-empty 4-char, postTails === savedTail, and both differ from preTails!
    const proofTailChanged =
      postBothTailMatch &&
      Boolean(prePrimaryTail && preMirrorTail) &&
      postPrimaryTail !== prePrimaryTail &&
      postMirrorTail !== preMirrorTail;

    if (!proofFreshBoth && !proofVersionChanged && !proofTailChanged) {
      throw new PluginError(
        'TOKEN_SAVE_UNVERIFIABLE',
        t(
          `安全拦截：当前 /secrets 快照缺少可核验的双键写后证据（双键 4 位尾号匹配或非空版本号变化），档案「${pid}」保持未验证态（0 出站）。`,
          `SECURITY REFUSAL: Live /secrets snapshot lacks verifiable dual-key post-save evidence (4-char tail match or non-empty version change); profile '${pid}' remains unverified.`,
        ),
        { profileId: pid, repo: rawRepo },
      );
    }

    const updated = { ...cur };
    delete updated.pendingTokenSave;
    updated.secretBindingVerified = true;
    updated.secretBindingUnverified = false;
    nextProfiles[idx] = sanitizeProfileForKv(updated);
    return { ...latestCfg, profiles: nextProfiles };
  });
  bc?.postMessage({ type: 'settings-changed' });
  return {
    ok: true,
    verified: true,
    profileId: pid,
    repo: rawRepo,
    repoStableId,
    vaultScope: DEFAULT_VAULT_SCOPE,
  };
}

async function opDiscoverOwner(backend, { callId, vaultScope = '', deadline = 0 } = {}) {
  const b = backend === 'github' ? 'github' : 'cnb';
  assertWithinDeadline(deadline, 'discover_owner');
  if (b === 'github') {
    const userRes = await githubApi('GET', '/user', { callId, vaultScope, timeoutMs: capTimeoutByDeadline(12000, deadline) });
    if (userRes.status !== 200 || !userRes.data?.login) {
      throw new PluginError('GITHUB_AUTH_FAILED', t(`无法读取 GitHub 账号信息（HTTP ${userRes.status}）。请先登录 gh CLI 或保存备用 PAT。`, `Failed to query GitHub user (HTTP ${userRes.status}).`));
    }
    const login = String(userRes.data.login).trim();
    const owners = [login];
    let ownersComplete = true;
    let ownersError = '';
    let nextPath = '/user/orgs?per_page=100';
    for (let page = 1; page <= 5 && nextPath; page += 1) {
      try {
        const orgsRes = await githubApi('GET', nextPath, { callId, vaultScope, timeoutMs: capTimeoutByDeadline(12000, deadline) });
        if (orgsRes.status !== 200 || !Array.isArray(orgsRes.data) || orgsRes.truncated) {
          ownersComplete = false;
          ownersError = orgsRes.truncated ? 'Organizations truncated' : `HTTP ${orgsRes.status}`;
          break;
        }
        for (const o of orgsRes.data) {
          if (!o || typeof o !== 'object' || Array.isArray(o)) {
            ownersComplete = false;
            ownersError = ownersError || 'malformed-org-entry';
            continue;
          }
          const l = String(o.login || '').trim();
          if (!l) {
            ownersComplete = false;
            ownersError = ownersError || 'malformed-org-entry';
            continue;
          }
          if (!owners.includes(l)) owners.push(l);
        }
        const linkParsed = parseGithubLinkNextHeaderStrict(orgsRes.headers);
        if (linkParsed.malformed) {
          ownersComplete = false;
          ownersError = 'Malformed Link pagination header';
          break;
        }
        if (linkParsed.nextPath && page === 5) {
          ownersComplete = false;
          ownersError = 'Organizations pagination cap exceeded';
          break;
        }
        nextPath = linkParsed.nextPath;
      } catch (err) {
        ownersComplete = false;
        ownersError = err instanceof Error ? err.message : String(err);
        break;
      }
    }
    return {
      ok: true,
      backend: 'github',
      suggestedOwner: ownersComplete && owners.length === 1 ? owners[0] : '',
      login,
      owners,
      ownersComplete,
      ...(ownersError ? { ownersError } : {}),
    };
  }

  const owners = [];
  const seenOwnersSet = new Set();
  let hasSourceGroupDup = false;
  let ownersComplete = true;
  let groupsError = '';
  let anyPageOk = false;
  const pageSize = 50;
  let knownGroupTotal = null;
  let seenRawGroups = 0;
  for (let page = 1; page <= 10; page += 1) {
    let gRes;
    try {
      gRes = await cnbApi('GET', `/user/groups?page=${page}&page_size=${pageSize}`, { callId, vaultScope, timeoutMs: capTimeoutByDeadline(12000, deadline) });
    } catch (err) {
      if (err instanceof PluginError && err.code === 'BOOT_TIMEOUT') throw err;
      ownersComplete = false;
      groupsError = err instanceof Error ? err.message : String(err);
      break;
    }
    if (gRes.status !== 200 || gRes.truncated) {
      ownersComplete = false;
      groupsError = gRes.truncated ? 'Groups truncated' : `HTTP ${gRes.status}`;
      break;
    }
    const arrCheck = extractCnbArrayStrict(gRes.data);
    if (!arrCheck.ok) {
      ownersComplete = false;
      groupsError = arrCheck.error || 'Groups business error';
      break;
    }
    anyPageOk = true;
    const arr = arrCheck.items;
    const rawGroupPageLen = arr.length;
    seenRawGroups += rawGroupPageLen;
    for (const g of arr) {
      if (!g || typeof g !== 'object' || Array.isArray(g)) {
        ownersComplete = false;
        groupsError = groupsError || 'malformed-group-entry';
        continue;
      }
      const slug = String(g.full_path || g.path || g.name || '').trim().replace(/^\/+|\/+$/g, '');
      if (!slug) {
        ownersComplete = false;
        groupsError = groupsError || 'malformed-group-entry';
        continue;
      }
      const gKey = slug.toLowerCase();
      if (seenOwnersSet.has(gKey)) {
        hasSourceGroupDup = true;
      } else {
        seenOwnersSet.add(gKey);
        owners.push(slug);
      }
    }
    if (hasSourceGroupDup) {
      ownersComplete = false;
      groupsError = groupsError || 'groups-source-duplicate';
    }
    const pgHdr = parseCnbPaginationHeadersStrict(gRes.headers, page);
    if (pgHdr.malformed) {
      ownersComplete = false;
      groupsError = 'Malformed pagination header';
      break;
    }
    const hasMore = gRes.data?.has_more === true || gRes.data?.hasMore === true || (pgHdr.nextPage !== null && pgHdr.nextPage > page) || pgHdr.hasNextLink;
    const explicitDone = gRes.data?.has_more === false || gRes.data?.hasMore === false;
    const rawTotal = gRes.data?.total ?? gRes.data?.total_count;
    const hasRawTotal = rawTotal !== undefined && rawTotal !== null;
    const totalNum = typeof rawTotal === 'number' && Number.isSafeInteger(rawTotal) && rawTotal >= 0 ? rawTotal : null;
    if (hasRawTotal && (totalNum === null || totalNum < rawGroupPageLen)) {
      ownersComplete = false;
      groupsError = groupsError || 'contradictory-groups-total';
      break;
    }
    if (totalNum !== null) {
      if (knownGroupTotal !== null && knownGroupTotal !== totalNum) {
        ownersComplete = false;
        groupsError = groupsError || 'contradictory-groups-total';
        break;
      }
      knownGroupTotal = totalNum;
    }
    const needByTotal = knownGroupTotal !== null && (seenRawGroups < knownGroupTotal || seenOwnersSet.size < knownGroupTotal);
    const shouldNext = hasMore || needByTotal || (!explicitDone && rawGroupPageLen >= pageSize);
    if (!shouldNext) {
      if (hasSourceGroupDup || (knownGroupTotal !== null && (seenRawGroups !== knownGroupTotal || seenOwnersSet.size !== knownGroupTotal))) {
        ownersComplete = false;
        groupsError = groupsError || (hasSourceGroupDup ? 'groups-source-duplicate' : 'groups-total-mismatch');
      }
      break;
    }
    if (rawGroupPageLen === 0 || page === 10) {
      ownersComplete = false;
      groupsError = page === 10 ? 'Groups pagination cap exceeded' : 'Empty next groups page';
      break;
    }
  }
  const ownersUnknown = !anyPageOk && Boolean(groupsError);
  return {
    ok: true,
    backend: 'cnb',
    // P0-3: suggestedOwner is strictly "" whenever !ownersComplete || ownersUnknown || owners.length !== 1!
    suggestedOwner: ownersComplete && !ownersUnknown && owners.length === 1 ? owners[0] : '',
    owners,
    ownersComplete,
    ownersUnknown,
    ...(groupsError ? { ownersError: groupsError } : {}),
    needsOrgCreation: ownersComplete && !ownersUnknown && owners.length === 0,
    ...(groupsError && owners.length === 0 ? { note: groupsError } : {}),
  };
}

async function probeCnbPrivateRepo(repoSlug, { callId, vaultScope = '', ephemeralToken = '', timeoutMs = 15000 } = {}) {
  const clean = normalizeRepoSlug(repoSlug);
  const getRes = await cnbApi('GET', `/${encodeSlugPath(clean)}`, { callId, vaultScope, ephemeralToken, timeoutMs });
  if (getRes.status === 200) {
    if (getRes.truncated || isCnbBusinessErrorPayload(getRes.data)) {
      throw new PluginError(
        'CNB_API_ERROR',
        t(
          `安全拦截：探测 CNB 仓库 ${clean} 收到异常响应（${getRes.truncated ? 'truncated' : 'HTTP 200 业务错误'}），拒绝操作！`,
          `SECURITY REFUSAL: CNB repo probe for '${clean}' returned ${getRes.truncated ? 'truncated payload' : 'HTTP 200 business error'}.`,
        ),
      );
    }
    const visCheck = extractStrictCnbVisibility(getRes.data);
    if (!visCheck.ok) {
      throw new PluginError(
        'REPO_VISIBILITY_UNKNOWN',
        t(
          `安全拦截：CNB 仓库 ${clean} 未返回明确的字符串可见性字段（${visCheck.invalidType ? '类型非法' : '为空'}），拒绝写入配置或密钥！`,
          `SECURITY REFUSAL: CNB repo ${clean} returned ${visCheck.invalidType ? 'non-string' : 'empty'} visibility.`,
        ),
      );
    }
    if (visCheck.vis !== 'private') {
      throw new PluginError(
        'PUBLIC_REPO_REFUSED',
        t(`安全拦截：CNB 仓库 ${clean} 不是私有仓库（visibility=${visCheck.raw}），拒绝写入配置或密钥！`, `SECURITY REFUSAL: CNB repo ${clean} is not private (visibility=${visCheck.raw}).`),
      );
    }
    const defaultBranch = String(getRes.data?.default_branch || getRes.data?.head_ref || '').trim();
    const repoStableId = extractRepoStableId('cnb', getRes.data);
    const returnedSlug = extractRepoSlugFromMeta('cnb', getRes.data);
    return { repo: clean, exists: true, visibility: 'Private', defaultBranch, repoStableId, returnedSlug, repoMeta: getRes.data };
  }
  if (getRes.status === 404) {
    return { repo: clean, exists: false, visibility: '', defaultBranch: '', repoStableId: '', returnedSlug: '', repoMeta: null };
  }
  throw new PluginError('CNB_API_ERROR', t(`检查 CNB 仓库 ${clean} 失败（HTTP ${getRes.status}）。请核对 CNB_TOKEN 权限。`, `Failed to inspect CNB repo ${clean} (HTTP ${getRes.status}).`));
}

async function probeGithubPrivateRepo(repoSlug, { callId, vaultScope = '', ephemeralToken = '', timeoutMs = 15000 } = {}) {
  const clean = normalizeRepoSlug(repoSlug);
  const [ownerQ, nameQ] = splitGithubRepo(clean);
  const getRes = await githubApi('GET', `/repos/${ownerQ}/${nameQ}`, { callId, vaultScope, ephemeralToken, timeoutMs });
  if (getRes.status === 200) {
    if (getRes.truncated) {
      throw new PluginError('GITHUB_API_ERROR', t(`安全拦截：探测 GitHub 仓库 ${clean} 响应被截断。`, `SECURITY REFUSAL: GitHub repo probe for '${clean}' was truncated.`));
    }
    if (typeof getRes.data?.private !== 'boolean') {
      throw new PluginError(
        'REPO_VISIBILITY_UNKNOWN',
        t(`安全拦截：GitHub 仓库 ${clean} 未返回明确 private 可见性，拒绝操作！`, `SECURITY REFUSAL: GitHub repo ${clean} did not return explicit private visibility.`),
      );
    }
    if (getRes.data.private !== true) {
      throw new PluginError(
        'PUBLIC_REPO_REFUSED',
        t(`安全拦截：GitHub 仓库 ${clean} 是公开仓库，严禁写入 CloudDive 配置或密钥！`, `SECURITY REFUSAL: GitHub repo ${clean} is public.`),
      );
    }
    const defaultBranch = String(getRes.data?.default_branch || '').trim();
    const repoStableId = extractRepoStableId('github', getRes.data);
    const returnedSlug = extractRepoSlugFromMeta('github', getRes.data);
    return { repo: clean, exists: true, visibility: 'Private', defaultBranch, repoStableId, returnedSlug, repoMeta: getRes.data };
  }
  if (getRes.status === 404) {
    return { repo: clean, exists: false, visibility: '', defaultBranch: '', repoStableId: '', returnedSlug: '', repoMeta: null };
  }
  throw new PluginError('GITHUB_API_ERROR', t(`检查 GitHub 仓库 ${clean} 失败（HTTP ${getRes.status}）。`, `Failed to inspect GitHub repo ${clean} (HTTP ${getRes.status}).`));
}

// Unified 201 identity continuity proof (CNB & GitHub, global & isolated):
//   - 201 with matching slug === fullRepo AND valid scalar createdId -> confirmed_created
//   - 201 with valid scalar createdId but missing slug -> ONE read-only probePrivateRepo(fullRepo),
//     requiring readback.exists && readback.visibility === 'Private' && readback.returnedSlug === fullRepo && readback.repoStableId === createdId;
//     any mismatch / non-private / missing field -> REPO_IDENTITY_MISMATCH (stays attempted_unknown!)
//   - 201 missing valid scalar createdId -> NEVER substitute same-name GET readback; throw REPO_IDENTITY_UNVERIFIED!
async function verifyCreatedPrivateRepoIdentity({ backend, fullRepo, createRes, probeFn }) {
  const clean = normalizeRepoSlug(fullRepo);
  const repoLeaf = clean.slice(clean.lastIndexOf('/') + 1);
  if (createRes.status !== 201) {
    throw new PluginError(
      'REPO_CREATE_OUTCOME_UNKNOWN',
      t(
        `创建私有 ${backend.toUpperCase()} 仓库 ${clean} 未返回 HTTP 201（收到 HTTP ${createRes.status}），无法确认新建归属，拒绝授予归档写权限。`,
        `${backend.toUpperCase()} repo create for '${clean}' returned HTTP ${createRes.status} (expected 201); refusing to grant archive key write.`,
      ),
    );
  }
  if (backend === 'github') {
    if (typeof createRes.data?.private !== 'boolean') {
      throw new PluginError('REPO_VISIBILITY_UNKNOWN', t(`安全拦截：新建仓库 ${clean} 未返回明确 private 可见性。`, `SECURITY REFUSAL: Created repo ${clean} did not return explicit private visibility.`));
    }
    if (createRes.data.private !== true) {
      throw new PluginError('PUBLIC_REPO_REFUSED', t(`安全拦截：新建仓库 ${clean} 未确认为私有。`, `SECURITY REFUSAL: Created repo ${clean} did not confirm private=true.`));
    }
  } else {
    if (createRes.truncated || isCnbBusinessErrorPayload(createRes.data)) {
      throw new PluginError(
        'CNB_API_ERROR',
        t(`安全拦截：新建 CNB 仓库 ${clean} 返回了异常响应（${createRes.truncated ? 'truncated' : '业务错误'}）。`, `SECURITY REFUSAL: Created CNB repo '${clean}' returned ${createRes.truncated ? 'truncated payload' : 'business error'}.`),
      );
    }
    const visCheck = extractStrictCnbVisibility(createRes.data);
    if (!visCheck.ok) {
      throw new PluginError(
        'REPO_VISIBILITY_UNKNOWN',
        t(
          `安全拦截：新建 CNB 仓库 ${clean} 未返回明确的字符串可见性字段（${visCheck.invalidType ? '类型非法' : '为空'}）。`,
          `SECURITY REFUSAL: Created CNB repo ${clean} returned ${visCheck.invalidType ? 'non-string' : 'empty'} visibility.`,
        ),
      );
    }
    if (visCheck.vis !== 'private') {
      throw new PluginError('PUBLIC_REPO_REFUSED', t(`安全拦截：新建 CNB 仓库 ${clean} 未确认为私有（visibility=${visCheck.raw}）。`, `SECURITY REFUSAL: Created CNB repo ${clean} did not confirm Private visibility.`));
    }
  }
  const retName = typeof createRes.data?.name === 'string' ? createRes.data.name.trim() : '';
  if (retName && retName.toLowerCase() !== repoLeaf.toLowerCase()) {
    throw new PluginError(
      'REPO_IDENTITY_MISMATCH',
      t(`安全拦截：新建仓库返回名称 (${retName}) 与目标 (${repoLeaf}) 不一致，拒绝授予归档写权限。`, `SECURITY REFUSAL: Created repo name '${retName}' does not match requested '${repoLeaf}'.`),
    );
  }

  const createdId = extractRepoStableId(backend, createRes.data);
  if (!createdId) {
    throw new PluginError(
      'REPO_IDENTITY_UNVERIFIED',
      t(
        `安全拦截：新建私有仓库 ${clean} 虽返回 HTTP 201 但缺少有效标量 ID（严禁凭同名 GET 回查替代创建凭据），已保持 attempted_unknown 并拒绝授予归档写权限。`,
        `SECURITY REFUSAL: Created repo '${clean}' returned 201 without a valid scalar repoStableId; refusing GET-readback substitution and archive key write.`,
      ),
    );
  }

  const retSlug = extractRepoSlugFromMeta(backend, createRes.data);
  if (retSlug) {
    if (retSlug.toLowerCase() !== clean.toLowerCase()) {
      throw new PluginError(
        'REPO_IDENTITY_MISMATCH',
        t(`安全拦截：新建仓库返回 slug (${retSlug}) 与目标 (${clean}) 不一致，拒绝授予归档写权限。`, `SECURITY REFUSAL: Created repo slug '${retSlug}' does not match requested '${clean}'.`),
      );
    }
    return {
      repo: clean,
      created: true,
      status: 201,
      visibility: 'Private',
      defaultBranch: String(createRes.data?.default_branch || createRes.data?.head_ref || '').trim(),
      repoStableId: createdId,
      returnedSlug: retSlug,
      repoMeta: createRes.data,
    };
  }

  // 201 carried valid scalar createdId but omitted slug: perform ONE read-only probe verifying exact ID + slug + Private continuity!
  let readback;
  try {
    readback = await probeFn(clean);
  } catch (err) {
    if (err instanceof PluginError && (err.code === 'PUBLIC_REPO_REFUSED' || err.code === 'REPO_VISIBILITY_UNKNOWN')) {
      throw new PluginError('REPO_IDENTITY_MISMATCH', err.message, { cause: err.code });
    }
    throw new PluginError(
      'REPO_IDENTITY_MISMATCH',
      t(
        `安全拦截：新建仓库 ${clean}（ID=${createdId}）缺少 slug 且只读回查失败（${err instanceof Error ? err.message : String(err)}），拒绝授予归档写权限。`,
        `SECURITY REFUSAL: Created repo '${clean}' (id=${createdId}) omitted slug and read-only verification failed: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
  }
  const rbSlug = String(readback?.returnedSlug || '').trim();
  const rbId = String(readback?.repoStableId || '').trim();
  if (
    !readback?.exists ||
    readback.visibility !== 'Private' ||
    !rbSlug ||
    rbSlug.toLowerCase() !== clean.toLowerCase() ||
    !rbId ||
    rbId !== createdId
  ) {
    throw new PluginError(
      'REPO_IDENTITY_MISMATCH',
      t(
        `安全拦截：新建仓库 ${clean}（201 ID=${createdId}）回查身份不连续（readback id=${rbId || '<missing>'}, slug=${rbSlug || '<missing>'}, visibility=${readback?.visibility || '<missing>'}），拒绝授予归档写权限。`,
        `SECURITY REFUSAL: Created repo '${clean}' (201 id=${createdId}) failed readback identity continuity (got id='${rbId || '<missing>'}', slug='${rbSlug || '<missing>'}', visibility='${readback?.visibility || '<missing>'}').`,
      ),
    );
  }
  return {
    repo: clean,
    created: true,
    status: 201,
    visibility: 'Private',
    defaultBranch: String(createRes.data?.default_branch || createRes.data?.head_ref || readback.defaultBranch || '').trim(),
    repoStableId: createdId,
    returnedSlug: rbSlug,
    repoMeta: createRes.data,
  };
}

async function createCnbPrivateRepo(repoSlug, description, { callId, vaultScope = '', ephemeralToken = '', initLease = null } = {}) {
  const clean = normalizeRepoSlug(repoSlug);
  const lastSlash = clean.lastIndexOf('/');
  const owner = clean.slice(0, lastSlash);
  const name = clean.slice(lastSlash + 1);
  const createRes = await cnbApi('POST', `/${encodeSlugPath(owner)}/-/repos`, {
    body: { name, visibility: 'private', description: description || `CloudDive private repository (${name})` },
    callId,
    vaultScope,
    ephemeralToken,
    initLease,
  });
  if (![200, 201].includes(createRes.status)) {
    throw new PluginError(
      'CNB_CREATE_REPO_FAILED',
      t(`自动创建私有 CNB 仓库 ${clean} 失败（HTTP ${createRes.status}）。请确认 CNB_TOKEN 已勾选 group-resource:rw 权限，或先在 CNB 手动建好私有仓再点初始化。`, `Failed to create private CNB repo ${clean} (HTTP ${createRes.status}). Grant group-resource:rw or create the private repo first.`),
    );
  }
  return verifyCreatedPrivateRepoIdentity({
    backend: 'cnb',
    fullRepo: clean,
    createRes,
    probeFn: (slug) => probeCnbPrivateRepo(slug, { callId, vaultScope, ephemeralToken }),
  });
}

async function ensureCnbPrivateRepoExists(repoSlug, description, { callId, vaultScope = '', ephemeralToken = '' } = {}) {
  const probe = await probeCnbPrivateRepo(repoSlug, { callId, vaultScope, ephemeralToken });
  if (probe.exists) {
    return { repo: probe.repo, created: false, visibility: 'Private', defaultBranch: probe.defaultBranch };
  }
  return createCnbPrivateRepo(repoSlug, description, { callId, vaultScope, ephemeralToken });
}

async function verifyExistingCnbSecretsRepoPositiveProof(secretsRepo, secretsBranch, secretsProbe, apiOpts, deadline = 0) {
  assertWithinDeadline(deadline, 'verify_cnb_secrets_repo');
  const stableId = String(secretsProbe?.repoStableId || '').trim();
  if (!stableId) {
    throw new PluginError(
      'REPO_IDENTITY_UNVERIFIED',
      t(
        `安全拦截：已有 CNB 密钥仓 ${secretsRepo} 缺少有效标量稳定 ID，拒绝自动充当密钥仓。`,
        `SECURITY REFUSAL: Existing CNB secrets repo '${secretsRepo}' lacks a valid scalar repoStableId.`,
      ),
      { backend: 'cnb', secretsRepo },
    );
  }
  if (secretsProbe?.visibility !== 'Private') {
    throw new PluginError(
      'PUBLIC_REPO_REFUSED',
      t(
        `安全拦截：已有 CNB 密钥仓 ${secretsRepo} 未通过认证后私有可见性核验，拒绝写入密钥。`,
        `SECURITY REFUSAL: Existing CNB secrets repo '${secretsRepo}' failed authenticated private visibility check.`,
      ),
      { backend: 'cnb', secretsRepo },
    );
  }
  const listOpts = { ...apiOpts, timeoutMs: capTimeoutByDeadline(12000, deadline) };
  const rootPageSize = 100;
  const rootRes = await cnbApi(
    'GET',
    `/${encodeSlugPath(secretsRepo)}/-/git/contents?ref=${encodeURIComponent(secretsBranch)}&page=1&page_size=${rootPageSize}`,
    listOpts,
  );
  if (rootRes.status === 200 && !rootRes.truncated) {
    // P0-3: Reject HTTP 200 business errors FIRST and forbid fallback to `.entries`!
    if (isCnbBusinessErrorPayload(rootRes.data)) {
      throw new PluginError(
        'SECRETS_REPO_VERIFY_FAILED',
        t(
          `安全拦截：核验已有密钥仓 ${secretsRepo} 根目录收到 HTTP 200 业务错误，拒绝自动写入密钥。`,
          `SECURITY REFUSAL: Root directory check for existing secrets repo '${secretsRepo}' returned HTTP 200 business error.`,
        ),
        { backend: 'cnb', secretsRepo },
      );
    }
    const arrCheck = extractCnbArrayStrict(rootRes.data);
    if (!arrCheck.ok) {
      throw new PluginError(
        'SECRETS_REPO_VERIFY_FAILED',
        t(
          `安全拦截：无法严格解析已有密钥仓 ${secretsRepo} 根目录内容列表，拒绝自动写入密钥。`,
          `SECURITY REFUSAL: Unable to strictly parse root directory listing for existing secrets repo '${secretsRepo}'.`,
        ),
        { backend: 'cnb', secretsRepo },
      );
    }
    const entries = arrCheck.items;
    const rootPg = parseCnbPaginationHeadersStrict(rootRes.headers, 1);
    const rootHasMore =
      rootRes.data?.has_more === true ||
      rootRes.data?.hasMore === true ||
      rootPg.malformed ||
      rootPg.hasNextLink ||
      rootPg.nextPage !== null;
    const rootTotalRaw = rootRes.data?.total ?? rootRes.data?.total_count;
    const rootTotalMismatch =
      rootTotalRaw !== undefined &&
      rootTotalRaw !== null &&
      (!Number.isSafeInteger(Number(rootTotalRaw)) || Number(rootTotalRaw) !== entries.length);
    const rootFullPageUnproven =
      entries.length >= rootPageSize && rootRes.data?.has_more !== false && rootRes.data?.hasMore !== false;
    if (rootHasMore || rootTotalMismatch || rootFullPageUnproven) {
      throw new PluginError(
        'SECRETS_REPO_VERIFY_FAILED',
        t(
          `安全拦截：已有密钥仓 ${secretsRepo} 根目录未能证明完整枚举（存在分页截断、has_more 或总数不符），拒绝自动充当密钥仓。`,
          `SECURITY REFUSAL: Root directory listing for '${secretsRepo}' could not prove complete enumeration (has_more/pagination/total mismatch).`,
        ),
        { backend: 'cnb', secretsRepo },
      );
    }
    for (const item of entries) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new PluginError(
          'SECRETS_REPO_VERIFY_FAILED',
          t(`安全拦截：已有密钥仓 ${secretsRepo} 根目录包含畸形条目，拒绝自动充当密钥仓。`, `SECURITY REFUSAL: Existing secrets repo '${secretsRepo}' contains malformed directory entry.`),
          { backend: 'cnb', secretsRepo },
        );
      }
      // P1-3: Strict regular-file allowlist ONLY ('file' | 'blob'); reject missing type, symlink, dir, tree, submodule!
      if (typeof item.type !== 'string' || !item.type.trim()) {
        throw new PluginError(
          'SECRETS_REPO_VERIFY_FAILED',
          t(
            `安全拦截：已有仓库 ${secretsRepo} 根目录条目缺少合法 type 字段，按 Fail-Closed 拒绝充当密钥仓。`,
            `SECURITY REFUSAL: Existing repo '${secretsRepo}' root entry lacks a valid string type; refusing fail-closed.`,
          ),
          { backend: 'cnb', secretsRepo },
        );
      }
      const itemType = item.type.trim().toLowerCase();
      const itemName = String(item.name || item.path || '').trim();
      const lowerName = itemName.toLowerCase();
      if ((itemType !== 'file' && itemType !== 'blob') || !itemName) {
        throw new PluginError(
          'SECRETS_REPO_IS_CODE_REPO',
          t(
            `安全拦截：已有仓库 ${secretsRepo} 根目录包含非普通文件条目（type=${itemType || '<empty>'}），疑似目录/符号链接/子模块或普通代码仓，拒绝自动充当密钥仓。`,
            `SECURITY REFUSAL: Existing repo '${secretsRepo}' contains non-regular-file entry (type='${itemType || '<empty>'}'); refusing automatic use as secrets repo.`,
          ),
          { backend: 'cnb', secretsRepo, itemType },
        );
      }
      const isAllowedSecretYaml =
        (lowerName.endsWith('.yml') || lowerName.endsWith('.yaml')) &&
        lowerName !== '.cnb.yml' &&
        lowerName !== '.cnb.yaml' &&
        !lowerName.startsWith('.');
      if (!isAllowedSecretYaml) {
        throw new PluginError(
          'SECRETS_REPO_IS_CODE_REPO',
          t(
            `安全拦截：已有仓库 ${secretsRepo} 根目录包含非 CloudDive 密钥文件，疑似业务代码/文档仓，拒绝自动充当密钥仓；请指定专用私有密钥仓。`,
            `SECURITY REFUSAL: Existing repo '${secretsRepo}' contains non-secrets files (code/docs/.cnb.yml); refusing automatic use as secrets repo.`,
          ),
          { backend: 'cnb', secretsRepo },
        );
      }
    }
    return { verified: true, repoStableId: stableId, empty: entries.length === 0, entryCount: entries.length };
  }
  if (rootRes.status === 404) {
    // Only accept HTTP 404 if branch list explicitly proves an exact empty brand-new repo with complete enumeration!
    const brRes = await cnbApi('GET', `/${encodeSlugPath(secretsRepo)}/-/git/branches?page=1&page_size=20`, listOpts);
    const brPg = parseCnbPaginationHeadersStrict(brRes.headers, 1);
    const brArr =
      brRes.status === 200 && !brRes.truncated && !isCnbBusinessErrorPayload(brRes.data)
        ? extractCnbArrayStrict(brRes.data)
        : { ok: false, items: [] };
    const brHasMore =
      brRes.data?.has_more === true ||
      brRes.data?.hasMore === true ||
      brPg.malformed ||
      brPg.hasNextLink ||
      brPg.nextPage !== null;
    const brTotalRaw = brRes.data?.total ?? brRes.data?.total_count;
    const brTotalNonZero =
      brTotalRaw !== undefined &&
      brTotalRaw !== null &&
      (!Number.isSafeInteger(Number(brTotalRaw)) || Number(brTotalRaw) !== 0);
    if (brArr.ok && brArr.items.length === 0 && !brHasMore && !brTotalNonZero) {
      return { verified: true, repoStableId: stableId, empty: true, entryCount: 0 };
    }
    throw new PluginError(
      'SECRETS_REPO_VERIFY_FAILED',
      t(
        `安全拦截：已有仓库 ${secretsRepo} 根目录探测返回 404 且未能证实为空仓（分支探测 HTTP ${brRes.status}），拒绝自动充当密钥仓。`,
        `SECURITY REFUSAL: Existing repo '${secretsRepo}' root contents returned 404 and could not be positively proven empty (branches HTTP ${brRes.status}).`,
      ),
      { backend: 'cnb', secretsRepo },
    );
  }
  throw new PluginError(
    'SECRETS_REPO_VERIFY_FAILED',
    t(
      `安全拦截：正向核验已有密钥仓 ${secretsRepo} 根目录内容失败（HTTP ${rootRes.status}${rootRes.truncated ? ' truncated' : ''}），拒绝自动充当密钥仓。`,
      `SECURITY REFUSAL: Positive verification of existing secrets repo '${secretsRepo}' failed (HTTP ${rootRes.status}${rootRes.truncated ? ' truncated' : ''}).`,
    ),
    { backend: 'cnb', secretsRepo, status: rootRes.status },
  );
}

async function opInitRepo(cfg, params = {}, { callId, deadline = 0 } = {}) {
  const backend = params.backend === 'github' ? 'github' : 'cnb';
  const ownerRaw = String(params.owner || '').trim().replace(/^\/+|\/+$/g, '');
  const repoNameRaw = String(params.repoName || '').trim().replace(/^\/+|\/+$/g, '');
  let fullRepo = params.repo ? normalizeRepoSlug(params.repo) : normalizeRepoSlug(`${ownerRaw}/${repoNameRaw}`);
  let lastSlash = fullRepo.lastIndexOf('/');
  const owner = fullRepo.slice(0, lastSlash);
  let repoLeaf = fullRepo.slice(lastSlash + 1);
  const createOnlyNewRepo = params.createOnlyNewRepo === true;
  const autoPickAvailableName = params.autoPickAvailableName === true;
  const createOnlySecretsFile = params.createOnlySecretsFile === true || createOnlyNewRepo;
  const antiCollisionSecretsFile = params.antiCollisionSecretsFile === true || createOnlyNewRepo;
  const deferGithubSecretsToPending = params.deferGithubSecretsToPending === true;
  // P0-6: On GitHub, non-atomic CLOUDDIVE_ARCHIVE_KEY auto-write is ALWAYS forbidden!
  const forbidArchiveKeyWrite = backend === 'github' ? true : (params.forbidArchiveKeyWrite === true || createOnlyNewRepo);
  const expectedAccountLogin = String(params.expectedAccountLogin || '').trim();
  const preparedIsolatedLease =
    params.preparedIsolatedLease && typeof params.preparedIsolatedLease === 'object' ? params.preparedIsolatedLease : null;
  let bootstrapCoord =
    params._bootstrapCoord && typeof params._bootstrapCoord === 'object' ? params._bootstrapCoord : null;
  const intentBootstrapCoord =
    params._intentBootstrapCoord && typeof params._intentBootstrapCoord === 'object' ? params._intentBootstrapCoord : null;
  let ownsBootstrapCoord = false;
  assertWithinDeadline(deadline, 'init_preflight');

  // Keep explicitBranch unset until unified branch resolution finishes (Contract 4)
  const explicitBranch = String(params.branch || '').trim();
  const cpus = normalizeCpus(params.cpus ?? cfg.default_cpus ?? 4, 4);
  const resolution = normalizeResolution(params.resolution || cfg.default_resolution || DEFAULT_RESOLUTION) || DEFAULT_RESOLUTION;
  const otherProfileIds = (Array.isArray(cfg.profiles) ? cfg.profiles : [])
    .filter((p) => {
      const pRepo = p.repo ? normalizeRepoSlug(p.repo).toLowerCase() : '';
      const pBackend = p.backend === 'github' ? 'github' : 'cnb';
      return !(pRepo === fullRepo.toLowerCase() && pBackend === backend);
    })
    .map((p) => p.id);
  const profileId = String(params.profileId || '').trim().slice(0, 64)
    || deriveRepoProfileId(backend, fullRepo, otherProfileIds);
  const setDefault = params.setDefault !== false;

  // Game-save Vault isolation rule: chosen ONLY on profile creation; never flipped on existing profiles!
  const isIsolated = params.vaultMode === 'isolated' || params.isolateVault === true || Boolean(preparedIsolatedLease);
  const vaultMode = isIsolated ? 'isolated' : 'inherit';
  const vaultScope = isIsolated
    ? validateIsolatedVaultScope(preparedIsolatedLease?.vaultScope || params.vaultScope || deriveVaultScopeSlug(profileId))
    : DEFAULT_VAULT_SCOPE;
  const vaultProviderMode = isIsolated
    ? (params.vaultProviderMode === 'local-http' ? 'local-http' : 'file-encrypted')
    : 'host-safe-storage';

  const hasValidPreparedLease = Boolean(
    isIsolated &&
      preparedIsolatedLease &&
      preparedIsolatedLease.vaultScope === vaultScope &&
      typeof preparedIsolatedLease.initOpId === 'string' &&
      preparedIsolatedLease.initOpId.trim() &&
      Number.isSafeInteger(preparedIsolatedLease.generation) &&
      preparedIsolatedLease.generation >= 1 &&
      typeof preparedIsolatedLease.leaseToken === 'string' &&
      preparedIsolatedLease.leaseToken.trim(),
  );
  if (preparedIsolatedLease && !hasValidPreparedLease) {
    throw new PluginError(
      'INVALID_PREPARED_LEASE',
      t('预备独立 Vault 租约参数无效，已拒绝初始化。', 'Invalid preparedIsolatedLease passed to opInitRepo.'),
    );
  }

  let repoCoordKey = buildBootstrapCoordKey(backend, fullRepo);
  if (!isIsolated || createOnlyNewRepo) {
    assertNoBootstrapConflictOnCfg(cfg, repoCoordKey, {
      ownOpId: bootstrapCoord?.opId || '',
      ownGeneration: bootstrapCoord?.generation || 0,
    });
  }

  const existingProfile = (Array.isArray(cfg.profiles) ? cfg.profiles : []).find((p) => p.id === profileId);
  const existedBeforeCall = Boolean(existingProfile);
  const assertInitProfileRepoNotConflicting = (prevProf) => {
    if (!prevProf) return;
    const prevRepoNorm = prevProf.repo ? normalizeRepoSlug(prevProf.repo).toLowerCase() : '';
    const prevBackend = prevProf.backend || 'cnb';
    if ((prevRepoNorm && prevRepoNorm !== fullRepo.toLowerCase()) || prevBackend !== backend) {
      throw new PluginError(
        'PROFILE_REPO_CONFLICT',
        t(
          `档案标识「${profileId}」已绑定 ${prevBackend.toUpperCase()} 仓库 ${prevProf.repo}，禁止同 ID 换绑到 ${backend.toUpperCase()} 仓库 ${fullRepo}（防止复用旧 Vault 域与存档密钥）；请使用新的档案 ID。`,
          `Profile ID '${profileId}' is already bound to ${prevBackend} repo '${prevProf.repo}'; refusing to rebind to ${backend} repo '${fullRepo}'. Use a distinct profile ID.`,
        ),
        { profileId, existingRepo: prevProf.repo, existingBackend: prevBackend, repo: fullRepo, backend },
      );
    }
  };
  assertInitProfileRepoNotConflicting(existingProfile);
  if (existingProfile) {
    const prevMode = existingProfile.vaultMode === 'isolated' ? 'isolated' : 'inherit';
    const prevScope = prevMode === 'isolated' ? existingProfile.vaultScope : DEFAULT_VAULT_SCOPE;
    if (prevMode !== vaultMode || prevScope !== vaultScope) {
      throw new PluginError(
        'PROFILE_VAULT_IMMUTABLE',
        t(
          `档案「${profileId}」已绑定 ${prevMode === 'isolated' ? `独立 Vault (${prevScope})` : '全局 Vault'}，为防止存档密钥失配，不支持原地切换 Vault 归属；请改用新档案 ID 建档。`,
          `Profile '${profileId}' is already bound to ${prevMode === 'isolated' ? `isolated Vault (${prevScope})` : 'global Vault'}. Create a new profile ID instead of switching Vault ownership in place.`,
        ),
      );
    }
  }

  if (isIsolated) {
    assertVaultScopeNotInUse(cfg, vaultScope, profileId);
  }

  // Upfront strict validation of merged AI override (custom baseUrl & cnb no manual key) BEFORE any local/remote side effects!
  const initAiOverrideApiKey = typeof params.aiOverrideApiKey === 'string' ? params.aiOverrideApiKey.trim() : '';
  let validatedAiOverride;
  if (params.aiOverride && typeof params.aiOverride === 'object' && !Array.isArray(params.aiOverride)) {
    const rawMergedAiOverride = {
      ...(existingProfile?.aiOverride && typeof existingProfile.aiOverride === 'object' ? existingProfile.aiOverride : {}),
      ...params.aiOverride,
    };
    const aiVal = validateMergedAiConfig(rawMergedAiOverride, { apiKey: initAiOverrideApiKey });
    validatedAiOverride = sanitizeProfileAiOverride({
      ...rawMergedAiOverride,
      ...(aiVal.normalizedBaseUrl !== undefined ? { baseUrl: aiVal.normalizedBaseUrl } : {}),
    });
  } else if (initAiOverrideApiKey && existingProfile?.aiOverride) {
    validateMergedAiConfig(existingProfile.aiOverride, { apiKey: initAiOverrideApiKey });
  }

  const effectiveScope = isIsolated ? vaultScope : '';
  const scopedToken = typeof params.vaultPlatformToken === 'string' ? params.vaultPlatformToken.trim() : '';
  const userApiToken = typeof params.userApiToken === 'string' ? params.userApiToken.trim() : '';

  // In-process active-actor exclusivity guard (paired with cross-process .init-lease.json activeOps in Worker)
  if (isIsolated && activeInitOps.has(vaultScope)) {
    const existingEntry = activeInitOps.get(vaultScope);
    if (existingEntry?.status === 'running') {
      throw new PluginError(
        'VAULT_INIT_IN_PROGRESS',
        t(
          `隔离 Vault 域「${vaultScope}」当前有活动初始化正在执行，拒绝并发接管。`,
          `Isolated Vault scope '${vaultScope}' has an active initialization in progress; refusing concurrent takeover.`,
        ),
        { scope: vaultScope },
      );
    }
    // Previous call timed out at the outer RPC boundary ('draining'): check Worker's persistent lease before allowing recovery!
    if (existingEntry?.status === 'draining' && cindy.node && typeof cindy.node.request === 'function') {
      const drainCheck = await cindy.node.request({
        method: 'vault/inspect_init_scope',
        params: { scope: vaultScope },
        timeoutMs: 15000,
      });
      const leaseInfo = drainCheck?.ok ? drainCheck.result?.activeLease : null;
      if (leaseInfo && (leaseInfo.activeOpsCount > 0 || (leaseInfo.alive && leaseInfo.initOpId !== existingEntry.initOpId))) {
        throw new PluginError(
          'VAULT_INIT_IN_PROGRESS',
          t(
            `隔离 Vault 域「${vaultScope}」前一次超时操作的底层写入仍在进行（activeOps=${leaseInfo.activeOpsCount || 0}），拒绝并发接管。`,
            `Isolated Vault scope '${vaultScope}' still has an active underlying write draining (activeOps=${leaseInfo.activeOpsCount || 0}); refusing concurrent takeover.`,
          ),
          { scope: vaultScope, activeLease: leaseInfo },
        );
      }
      if (leaseInfo && leaseInfo.activeOpsCount === 0 && leaseInfo.initOpId === existingEntry.initOpId) {
        const relRes = await cindy.node.request({
          method: 'vault/release_init_lease',
          params: {
            scope: vaultScope,
            initOpId: existingEntry.initOpId,
            generation: existingEntry.generation,
            leaseToken: existingEntry.leaseToken,
          },
          timeoutMs: 10000,
        });
        if (!relRes?.ok) {
          throw new PluginError(
            relRes?.errorCode === 'VAULT_LEASE_OPERATION_STILL_ACTIVE' ? 'VAULT_INIT_IN_PROGRESS' : (relRes?.errorCode || 'VAULT_INIT_IN_PROGRESS'),
            relRes?.message || t(`隔离 Vault 域「${vaultScope}」旧租约尚未释放，拒绝接管。`, `Previous lease for '${vaultScope}' has not finished draining.`),
          );
        }
      }
      activeInitOps.delete(vaultScope);
    }
  }
  const myActiveOpRecord = {
    status: 'running',
    initOpId: hasValidPreparedLease ? preparedIsolatedLease.initOpId : '',
    generation: hasValidPreparedLease ? preparedIsolatedLease.generation : 0,
    leaseToken: hasValidPreparedLease ? preparedIsolatedLease.leaseToken : '',
  };
  if (isIsolated) activeInitOps.set(vaultScope, myActiveOpRecord);

  let isolatedScopeReady = hasValidPreparedLease;
  let createdIsolatedScopeInThisCall = hasValidPreparedLease;
  let remoteSideEffectOccurred = false;
  let remoteSecretsAttempted = false;
  let externalSecretsWritten = false;
  let initOpId = hasValidPreparedLease ? preparedIsolatedLease.initOpId : '';
  let initGeneration = hasValidPreparedLease ? preparedIsolatedLease.generation : 0;
  let initLeaseToken = hasValidPreparedLease ? preparedIsolatedLease.leaseToken : '';
  let initLeaseActive = hasValidPreparedLease;
  let activeJournal = hasValidPreparedLease ? (preparedIsolatedLease.journal || null) : null;
  let keepDrainingOnExit = false;
  let bootstrapCommitted = false;

  const isRpcTimeoutError = (err) => {
    const code = String(err?.code || '').toUpperCase();
    const msg = err instanceof Error ? err.message : String(err || '');
    return code === 'RPC_TIMEOUT' || code === 'PROXY_TIMEOUT' || code === 'ETIMEDOUT' || /timed?\s*out/i.test(msg);
  };

  const getLeaseFields = () => (
    isIsolated && initOpId
      ? { initOpId, generation: initGeneration, leaseToken: initLeaseToken, ownerProfileId: profileId }
      : {}
  );

  const advanceBootstrapCoords = async (patch = {}) =>
    advancePendingCoords([bootstrapCoord, intentBootstrapCoord], patch);

  const runTrackedKvCommit = async (mutatorFn) => {
    const allCoords = [bootstrapCoord, intentBootstrapCoord].filter(Boolean);
    const runCommit = () => (allCoords.length > 0 ? commitAndReleasePendingCoords(allCoords, mutatorFn) : mutateKvConfig(mutatorFn));
    if (!isIsolated || !initOpId || !initLeaseToken) {
      const out = await runCommit();
      bootstrapCommitted = true;
      return out;
    }
    const clientRequestId = `kv-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    let beg;
    try {
      beg = await cindy.node.request({
        method: 'vault/begin_init_op',
        params: {
          scope: vaultScope,
          initOpId,
          generation: initGeneration,
          leaseToken: initLeaseToken,
          kind: 'kv_commit',
          clientRequestId,
        },
        timeoutMs: 15000,
      });
    } catch (begErr) {
      // Dropped begin_init_op receipt recovery: idempotently clean orphaned clientRequestId not running in Worker memory!
      await cindy.node
        .request({
          method: 'vault/reconcile_init_op',
          params: {
            scope: vaultScope,
            initOpId,
            generation: initGeneration,
            leaseToken: initLeaseToken,
            clientRequestId,
          },
          timeoutMs: 10000,
        })
        .catch(() => {});
      throw begErr;
    }
    if (!beg?.ok || !beg.result?.opToken) {
      await cindy.node
        .request({
          method: 'vault/reconcile_init_op',
          params: {
            scope: vaultScope,
            initOpId,
            generation: initGeneration,
            leaseToken: initLeaseToken,
            clientRequestId,
          },
          timeoutMs: 10000,
        })
        .catch(() => {});
      throw new PluginError(
        beg?.errorCode || 'INIT_OWNERSHIP_CONFLICT',
        beg?.message || t(`登记初始化 KV 提交租约失败（${vaultScope}）。`, `Failed to register active KV commit op for '${vaultScope}'.`),
      );
    }
    const opToken = beg.result.opToken;
    let outcome = 'completed';
    try {
      const out = await runCommit();
      bootstrapCommitted = true;
      return out;
    } catch (err) {
      outcome = isRpcTimeoutError(err) ? 'timeout' : 'failed';
      throw err;
    } finally {
      await cindy.node
        .request({
          method: 'vault/end_init_op',
          params: {
            scope: vaultScope,
            initOpId,
            generation: initGeneration,
            leaseToken: initLeaseToken,
            opToken,
            outcome,
          },
          timeoutMs: 10000,
        })
        .catch(() => {});
    }
  };

  const patchJournal = async (patch) => {
    if (!isIsolated || !initOpId) return;
    const upd = await cindy.node.request({
      method: 'vault/update_init_journal',
      params: {
        scope: vaultScope,
        initOpId,
        generation: initGeneration,
        leaseToken: initLeaseToken,
        patch,
      },
      timeoutMs: 15000,
    });
    if (!upd?.ok) {
      throw new PluginError(
        upd?.errorCode || 'INIT_JOURNAL_UPDATE_FAILED',
        upd?.message || t(`更新初始化操作日志失败（${vaultScope}）。`, `Failed to update init journal for '${vaultScope}'.`),
      );
    }
    if (upd.result?.journal) activeJournal = upd.result.journal;
  };

  // Idempotent short-circuit for dropped mark_scope_ready response:
  // Fires BEFORE resumedFlag checks and BEFORE any patchJournal / remote write!
  // Round 7 P1-1: ALWAYS perform read-only remote privacy + repoStableId + bound lastTemplateSha verification
  // BEFORE returning { ok: true, alreadyCompletedSameOp: true }!
  const tryAlreadyCompletedSameOpShortCircuit = async (scopeState, journalDoc) => {
    if (!isIsolated || scopeState !== 'ready' || !journalDoc) return null;
    const completedOpId = String(journalDoc.lastCompletedInitOpId || journalDoc.initOpId || '').trim();
    if (!completedOpId) return null;
    if (journalDoc.ownerProfileId !== profileId) return null;
    if ((journalDoc.boundBackend || 'cnb') !== backend) return null;
    const boundRepoNorm = journalDoc.boundRepo ? normalizeRepoSlug(journalDoc.boundRepo).toLowerCase() : '';
    if (boundRepoNorm !== fullRepo.toLowerCase()) return null;
    if (explicitBranch && journalDoc.targetBranch && explicitBranch !== journalDoc.targetBranch) return null;
    if (backend === 'cnb') {
      const reqSecretsRepo = params.secretsRepo ? normalizeRepoSlug(params.secretsRepo).toLowerCase() : '';
      const reqSecretsFile = String(params.secretsFile || '').trim().replace(/^\/+/, '');
      if (reqSecretsRepo && journalDoc.secretsRepo && reqSecretsRepo !== normalizeRepoSlug(journalDoc.secretsRepo).toLowerCase()) {
        return null;
      }
      if (reqSecretsFile && journalDoc.secretsFile && reqSecretsFile !== journalDoc.secretsFile) {
        return null;
      }
    }
    const latestCfg = await readKvConfig();
    const committedProf = (Array.isArray(latestCfg.profiles) ? latestCfg.profiles : []).find((p) => p.id === profileId);
    if (
      !committedProf ||
      committedProf.initOpId !== completedOpId ||
      committedProf.vaultMode !== 'isolated' ||
      committedProf.vaultScope !== vaultScope
    ) {
      return null;
    }
    if (committedProf.templateDriftFrozen === true) {
      throw new PluginError(
        'REPO_TEMPLATE_DRIFT',
        t(
          `安全拦截：档案「${profileId}」已因模板漂移被冻结，拒绝幂等短路返回成功。`,
          `SECURITY REFUSAL: Profile '${profileId}' is frozen due to template drift; refusing alreadyCompletedSameOp short-circuit.`,
        ),
        { backend, profileId, repo: fullRepo, templateDriftFrozen: true },
      );
    }
    const verifyApiOpts = isIsolated && scopedToken
      ? { callId, ephemeralToken: scopedToken }
      : { callId, vaultScope: effectiveScope || vaultScope };
    const liveProbe = backend === 'github'
      ? await probeGithubPrivateRepo(fullRepo, verifyApiOpts)
      : await probeCnbPrivateRepo(fullRepo, verifyApiOpts);
    const expectedStableId = String(committedProf.repoStableId || journalDoc.repoStableId || '').trim();
    if (!liveProbe.exists || !liveProbe.repoStableId || (expectedStableId && liveProbe.repoStableId !== expectedStableId)) {
      throw new PluginError(
        'REPO_STABLE_ID_MISMATCH',
        t(
          `安全拦截：隔离域幂等恢复只读复查失败，仓库 ${fullRepo} 稳定 ID 不一致或已消失（期望 ${expectedStableId || '<non-empty>'}，实时 ${!liveProbe.exists ? 'HTTP 404 已消失' : (liveProbe.repoStableId || '<missing>')}），拒绝返回 alreadyCompletedSameOp。`,
          `SECURITY REFUSAL: Read-only remote verification failed for '${fullRepo}' before alreadyCompletedSameOp short-circuit (expected '${expectedStableId || '<non-empty>'}', live '${!liveProbe.exists ? 'HTTP 404 vanished' : (liveProbe.repoStableId || '<missing>')}').`,
        ),
        { backend, profileId, repo: fullRepo, expectedRepoStableId: expectedStableId, liveRepoStableId: liveProbe.repoStableId || '' },
      );
    }
    const targetBr = String(committedProf.branch || journalDoc.targetBranch || liveProbe.defaultBranch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH;
    const boundTplSha = String(committedProf.lastTemplateSha || journalDoc.runnerTemplateSha || journalDoc.bootstrapTemplateSha || '').trim().toLowerCase();
    if (boundTplSha) {
      let tplRes;
      if (backend === 'github') {
        const [ownerQ, nameQ] = splitGithubRepo(fullRepo);
        tplRes = await githubApi(
          'GET',
          `/repos/${ownerQ}/${nameQ}/contents/.devcontainer/devcontainer.json?ref=${encodeURIComponent(targetBr)}`,
          verifyApiOpts,
        );
      } else {
        tplRes = await cnbApi(
          'GET',
          `/${encodeSlugPath(fullRepo)}/-/git/contents/.cnb.yml?ref=${encodeURIComponent(targetBr)}`,
          verifyApiOpts,
        );
      }
      const tplOk200 =
        tplRes.status === 200 &&
        !tplRes.truncated &&
        (backend === 'github' || (!isCnbBusinessErrorPayload(tplRes.data) && Boolean(tplRes.data?.content)));
      const remoteTplSha = tplOk200 ? computeTemplateShaDigest(tplRes.data) : '';
      if (!tplOk200 || !remoteTplSha || remoteTplSha !== boundTplSha) {
        const frozenPersisted = await persistProfileTemplateDriftFreeze(profileId, 'REPO_TEMPLATE_DRIFT', {
          expectedRepo: fullRepo,
          expectedRepoStableId: expectedStableId || liveProbe.repoStableId,
          expectedBranch: targetBr,
          expectedLastTemplateSha: boundTplSha,
          allowEmptyKvTemplateShaForInitOpId: completedOpId,
        }).catch(() => false);
        throw new PluginError(
          'REPO_TEMPLATE_DRIFT',
          t(
            `安全拦截：隔离域幂等恢复只读复查发现绑定模板已缺失或 SHA 漂移（期望 ${boundTplSha}，实际 ${tplRes.status === 404 ? 'HTTP 404 已删除' : (remoteTplSha || `HTTP ${tplRes.status}`)}），${frozenPersisted ? '已冻结档案' : '条件冻结未命中'}并拒绝返回 alreadyCompletedSameOp。`,
            `SECURITY REFUSAL: Bound template for '${fullRepo}' (${targetBr}) vanished or drifted before alreadyCompletedSameOp short-circuit (expected '${boundTplSha}', got '${tplRes.status === 404 ? 'HTTP 404 missing' : (remoteTplSha || `HTTP ${tplRes.status}`)}'); ${frozenPersisted ? 'profile frozen' : 'conditional freeze skipped'}.`,
          ),
          { backend, profileId, repo: fullRepo, branch: targetBr, templateDriftFrozen: Boolean(frozenPersisted) },
        );
      }
    }
    const steps = journalDoc.steps || {};
    bc?.postMessage({ type: 'settings-changed' });
    return {
      ok: true,
      alreadyCompletedSameOp: true,
      backend,
      profileId,
      repo: fullRepo,
      branch: targetBr,
      repoCreated: Boolean(journalDoc.createdRunnerRepo),
      secretsSynced: Boolean(steps.secretsSynced),
      ...(steps.secretsManualRequired ? { needsManualSecrets: true, secretsStatus: 'pending_manual_sync' } : {}),
      touchedArchiveKey: Boolean(journalDoc.allowArchiveKeyInit),
      cpus: committedProf.cpus || cpus,
      resolution: committedProf.resolution || resolution,
      vaultMode,
      vaultScope,
      vaultProviderMode,
      initOpId: completedOpId,
      defaultProfileId: latestCfg.defaultProfileId || profileId,
    };
  };

  try {
    // Inspect existing isolated scope read-only BEFORE any dir creation or remote write
    let inspectedScope = null;
    if (isIsolated && !hasValidPreparedLease && cindy.node && typeof cindy.node.request === 'function') {
      const inspRes = await cindy.node.request({
        method: 'vault/inspect_init_scope',
        params: { scope: vaultScope },
        timeoutMs: 15000,
      });
      if (inspRes?.ok && inspRes.result) {
        inspectedScope = inspRes.result;
      }
      if (
        inspectedScope?.exists &&
        inspectedScope.activeLease &&
        ((inspectedScope.activeLease.activeOpsCount || 0) > 0 ||
          (inspectedScope.activeLease.alive && !inspectedScope.activeLease.idleHandoverReady))
      ) {
        throw new PluginError(
          'VAULT_INIT_IN_PROGRESS',
          t(
            `隔离 Vault 域「${vaultScope}」正由进程 PID=${inspectedScope.activeLease.ownerPid} 执行初始化，拒绝抢占接管。`,
            `Isolated Vault scope '${vaultScope}' is actively owned by PID=${inspectedScope.activeLease.ownerPid}; refusing takeover.`,
          ),
          { scope: vaultScope, activeLease: inspectedScope.activeLease },
        );
      }
      // Round 10 P1: Refuse normal resume upfront if isolated scope journal recorded devcontainerWriteReconcileRequired=true!
      if (inspectedScope?.exists && inspectedScope.journal?.devcontainerWriteReconcileRequired === true) {
        throw new PluginError(
          'DEVCONTAINER_RECONCILE_REQUIRED',
          t(
            `安全拦截：隔离域「${vaultScope}」前次写入 .devcontainer/devcontainer.json 缺失合法 content.sha 或结果不明（devcontainerWriteReconcileRequired=true），禁止普通续作回填未知 SHA 或重发 PUT（0 写入、0 密钥同步），请先完成显式对账。`,
            `SECURITY REFUSAL: Isolated scope '${vaultScope}' has devcontainerWriteReconcileRequired=true; refusing normal resume, GET backfill, or retry PUT until explicitly reconciled.`,
          ),
          { backend, profileId, repo: fullRepo, vaultScope, reconcileRequired: true },
        );
      }
      // Short-circuit BEFORE any remote preflight/patchJournal when mark_scope_ready already committed on disk!
      if (inspectedScope?.exists && inspectedScope.initState === 'ready') {
        const completedShort = await tryAlreadyCompletedSameOpShortCircuit(inspectedScope.initState, inspectedScope.journal);
        if (completedShort) return completedShort;
      }
      // Tokenless isolated init: ONLY allowed when reading an existing same-target bound scope that already has the platform token!
      if (!scopedToken) {
        const tokenKey = backend === 'github' ? 'github_token' : 'cnb_token';
        const hasStoredPlatformToken = Boolean(inspectedScope?.exists && inspectedScope.keys?.[tokenKey]);
        const matchesExistingTarget = Boolean(
          existingProfile &&
          existingProfile.vaultMode === 'isolated' &&
          existingProfile.vaultScope === vaultScope,
        );
        const matchesPendingTarget = Boolean(
          inspectedScope?.exists &&
          inspectedScope.initState === 'pending' &&
          inspectedScope.journal &&
          inspectedScope.journal.ownerProfileId === profileId &&
          inspectedScope.journal.boundBackend === backend &&
          normalizeRepoSlug(inspectedScope.journal.boundRepo || '').toLowerCase() === fullRepo.toLowerCase(),
        );
        if (!hasStoredPlatformToken || (!matchesExistingTarget && !matchesPendingTarget)) {
          throw new PluginError(
            'VAULT_TOKEN_REQUIRED',
            t(
              `初始化隔离 Vault 域「${vaultScope}」缺少平台令牌（vaultPlatformToken），且不存在同目标已绑定令牌域，已前置拦截（0 建域 / 0 远写）。`,
              `Isolated Vault init for '${vaultScope}' requires vaultPlatformToken (or an existing bound scope for the same target); aborted upfront with 0 side effects.`,
            ),
            { scope: vaultScope, backend, repo: fullRepo },
          );
        }
      }
    }

    const isPendingResume = Boolean(
      isIsolated &&
        !hasValidPreparedLease &&
        inspectedScope?.exists &&
        inspectedScope.initState === 'pending' &&
        inspectedScope.journal?.devcontainerWriteReconcileRequired !== true,
    );
    const canIdleHandover = Boolean(
      isPendingResume &&
        inspectedScope?.activeLease &&
        inspectedScope.activeLease.draining === true &&
        (inspectedScope.activeLease.activeOpsCount || 0) === 0 &&
        inspectedScope.activeLease.idleHandoverReady === true &&
        typeof inspectedScope.activeLease.initOpId === 'string' &&
        inspectedScope.activeLease.initOpId.trim() &&
        Number.isSafeInteger(inspectedScope.activeLease.generation) &&
        inspectedScope.activeLease.generation >= 1,
    );

    const ensureIsolatedScopeReady = async (journalMeta) => {
      if (!isIsolated || isolatedScopeReady) {
        if (hasValidPreparedLease && journalMeta) {
          await patchJournal({
            ...(journalMeta.repoStableId ? { repoStableId: journalMeta.repoStableId } : {}),
            ...(journalMeta.targetBranch ? { targetBranch: journalMeta.targetBranch } : {}),
            ...(journalMeta.secretsRepo ? { secretsRepo: journalMeta.secretsRepo } : {}),
            ...(journalMeta.secretsBranch ? { secretsBranch: journalMeta.secretsBranch } : {}),
            ...(journalMeta.secretsFile ? { secretsFile: journalMeta.secretsFile } : {}),
          });
        }
        return { created: hasValidPreparedLease, resumed: false, initState: activeJournal?.initState || 'pending', journal: activeJournal };
      }
      const initialSecrets = {};
      if (scopedToken) {
        initialSecrets[backend === 'github' ? 'github_token' : 'cnb_token'] = scopedToken;
      }
      const initVaultRes = await cindy.node.request({
        method: 'vault/init_scope',
        params: {
          scope: vaultScope,
          mode: vaultProviderMode,
          ownerProfileId: profileId,
          createOnly: !existingProfile && !isPendingResume,
          resumeInit: isPendingResume,
          allowIdleHandover: canIdleHandover,
          ...(canIdleHandover
            ? {
                expectedInitOpId: inspectedScope.activeLease.initOpId,
                expectedGeneration: inspectedScope.activeLease.generation,
              }
            : {}),
          initJournal: {
            ownerProfileId: profileId,
            boundBackend: backend,
            boundRepo: fullRepo,
            repoStableId: journalMeta.repoStableId || '',
            repoExistsNow: Boolean(journalMeta.repoExistsNow),
            runnerRepoCreateState: journalMeta.runnerRepoCreateState || 'not_needed',
            remoteSideEffectOccurred: Boolean(journalMeta.remoteSideEffectOccurred),
            createdRunnerRepo: Boolean(journalMeta.createdRunnerRepo),
            allowArchiveKeyInit: Boolean(journalMeta.allowArchiveKeyInit),
            ...(typeof params.allowArchiveKeyInit === 'boolean'
              ? { explicitAllowArchiveKeyInit: params.allowArchiveKeyInit }
              : {}),
            targetBranch: journalMeta.targetBranch || DEFAULT_BRANCH,
            emptyRepoConfirmed: Boolean(journalMeta.emptyRepoConfirmed),
            secretsRepo: journalMeta.secretsRepo || '',
            secretsBranch: journalMeta.secretsBranch || '',
            secretsFile: journalMeta.secretsFile || '',
          },
          ...(vaultProviderMode === 'local-http'
            ? {
                endpoint: String(params.vaultEndpoint || '').trim(),
                tokenEnv: String(params.vaultTokenEnv || '').trim(),
                tokenHeader: String(params.vaultTokenHeader || 'X-Vault-Token').trim(),
              }
            : {
                passphraseEnv: String(params.vaultPassphraseEnv || '').trim(),
              }),
          ...(Object.keys(initialSecrets).length > 0 ? { initialSecrets } : {}),
          pluginVersion: PLUGIN_VERSION,
        },
        timeoutMs: 25000,
      });
      if (!initVaultRes?.ok) {
        throw new PluginError(
          initVaultRes?.errorCode || 'VAULT_INIT_FAILED',
          initVaultRes?.message || t(`初始化局部独立 Vault 域「${vaultScope}」失败。`, `Failed to initialize isolated Vault scope '${vaultScope}'.`),
        );
      }
      const r = initVaultRes.result || {};
      isolatedScopeReady = true;
      // Trust explicit Worker return values (NEVER infer from !existingProfile!)
      createdIsolatedScopeInThisCall = Boolean(r.created);
      initOpId = String(r.initOpId || '');
      initGeneration = Number.isSafeInteger(r.generation) ? r.generation : 0;
      initLeaseToken = String(r.leaseToken || '');
      initLeaseActive = Boolean(initOpId && initLeaseToken);
      myActiveOpRecord.initOpId = initOpId;
      myActiveOpRecord.generation = initGeneration;
      myActiveOpRecord.leaseToken = initLeaseToken;
      activeJournal = r.journal || null;
      if (activeJournal?.remoteSideEffectOccurred) remoteSideEffectOccurred = true;
      if (activeJournal?.remoteSecretsAttempted) remoteSecretsAttempted = true;
      if (activeJournal?.externalSecretsWritten) externalSecretsWritten = true;
      return {
        created: Boolean(r.created),
        resumed: Boolean(r.resumed),
        initState: String(r.initState || activeJournal?.initState || ''),
        journal: activeJournal,
      };
    };

    // Idempotent recovery: if KV already committed THIS EXACT initOpId AND secrets+bootstrap steps are done,
    // finish ONLY mark_scope_ready without re-pushing secrets or re-bootstrapping!
    const tryIdempotentMarkReadyOnly = async (resumedFlag) => {
      if (!isIsolated || !resumedFlag || !initOpId || !activeJournal) return null;
      const steps = activeJournal.steps || {};
      const secretsDone = Boolean(steps.secretsSynced || steps.secretsManualRequired);
      if (!secretsDone || !steps.bootstrapped) return null;
      const latestCfg = await readKvConfig();
      const committedProf = (Array.isArray(latestCfg.profiles) ? latestCfg.profiles : []).find((p) => p.id === profileId);
      if (!committedProf || committedProf.initOpId !== initOpId) return null;
      if (committedProf.templateDriftFrozen === true) {
        throw new PluginError(
          'REPO_TEMPLATE_DRIFT',
          t(
            `安全拦截：档案「${profileId}」已因模板漂移被冻结，拒绝完成 mark_scope_ready 幂等恢复。`,
            `SECURITY REFUSAL: Profile '${profileId}' is frozen due to template drift; refusing mark_scope_ready recovery.`,
          ),
          { backend, profileId, repo: fullRepo, templateDriftFrozen: true },
        );
      }
      if (!steps.kvCommitted) {
        await patchJournal({ steps: { kvCommitted: true } });
      }
      const readyRes = await cindy.node.request({
        method: 'vault/mark_scope_ready',
        params: {
          scope: vaultScope,
          ownerProfileId: profileId,
          initOpId,
          generation: initGeneration,
          leaseToken: initLeaseToken,
          kvInitOpId: committedProf.initOpId,
        },
        timeoutMs: 15000,
      });
      if (!readyRes?.ok) {
        throw new PluginError(
          readyRes?.errorCode || 'VAULT_MARK_READY_FAILED',
          readyRes?.message || t(`标记隔离 Vault 域「${vaultScope}」为 ready 失败。`, `Failed to mark isolated Vault scope '${vaultScope}' ready.`),
        );
      }
      initLeaseActive = false;
      bc?.postMessage({ type: 'settings-changed' });
      return {
        ok: true,
        resumedMarkReadyOnly: true,
        backend,
        profileId,
        repo: fullRepo,
        branch: committedProf.branch || activeJournal.targetBranch || DEFAULT_BRANCH,
        repoCreated: Boolean(activeJournal.createdRunnerRepo),
        secretsSynced: Boolean(steps.secretsSynced),
        ...(steps.secretsManualRequired ? { needsManualSecrets: true, secretsStatus: 'pending_manual_sync' } : {}),
        touchedArchiveKey: Boolean(activeJournal.allowArchiveKeyInit),
        cpus: committedProf.cpus || cpus,
        resolution: committedProf.resolution || resolution,
        vaultMode,
        vaultScope,
        vaultProviderMode,
        initOpId,
        defaultProfileId: latestCfg.defaultProfileId || profileId,
      };
    };

    // Preflight API options: use ephemeralToken when isolated+token so remote failures leave ZERO local files!
    const preflightApiOpts = isIsolated && scopedToken
      ? { callId, ephemeralToken: scopedToken }
      : { callId, vaultScope: effectiveScope };

    if (backend === 'cnb') {
      const secretsRepo = normalizeRepoSlug(params.secretsRepo || `${owner}/secrets`);
      const explicitFile = String(params.secretsFile || '').trim().replace(/^\/+/, '');
      const secretsBranch = 'main';

      // P0-3 & P0-4 & P0-7: Acquire the EXACT real repo lock BEFORE authoritative existence GET & creation!
      // If createOnlyNewRepo && autoPickAvailableName needs to pick a free suffix, pick & then lock + re-probe inside the lock.
      let runnerProbe = null;
      if (createOnlyNewRepo && autoPickAvailableName) {
        runnerProbe = await probeCnbPrivateRepo(fullRepo, preflightApiOpts);
        if (runnerProbe.exists) {
          let foundFree = false;
          for (let attempt = 0; attempt < 3; attempt += 1) {
            const candidateLeaf = `${repoLeaf}-${safeRandomHex(4)}`;
            const candidateRepo = normalizeRepoSlug(`${owner}/${candidateLeaf}`);
            const pTry = await probeCnbPrivateRepo(candidateRepo, preflightApiOpts);
            if (!pTry.exists) {
              fullRepo = candidateRepo;
              lastSlash = fullRepo.lastIndexOf('/');
              repoLeaf = candidateLeaf;
              repoCoordKey = buildBootstrapCoordKey(backend, fullRepo);
              runnerProbe = pTry;
              foundFree = true;
              break;
            }
          }
          if (!foundFree) {
            throw new PluginError(
              'REPO_NAME_ALREADY_EXISTS',
              t(`组织 ${owner} 下候选默认仓名均已被占用，请显式指定新仓库名称。`, `Candidate repo names under '${owner}' are already taken; pass an explicit new repo name.`),
              { backend: 'cnb', owner, repo: fullRepo },
            );
          }
        }
      }

      if (!bootstrapCoord || bootstrapCoord.lockKey !== repoCoordKey) {
        if (ownsBootstrapCoord && bootstrapCoord) {
          await releasePendingCoord(bootstrapCoord, { markReconcileIfPostSent: false }).catch(() => {});
          bootstrapCoord = null;
          ownsBootstrapCoord = false;
        }
        bootstrapCoord = await acquirePendingCoord(
          '_bootstrapPending',
          repoCoordKey,
          {
            kind: createOnlyNewRepo ? 'init_new_repo' : 'init_manual_repo',
            backend: 'cnb',
            owner,
            repo: fullRepo,
            profileId,
            vaultMode,
            vaultScope,
            stage: 'preflight_cnb',
          },
          {
            allowJournalResumeScope: isPendingResume && !createOnlyNewRepo ? { profileId, vaultScope } : null,
          },
        );
        ownsBootstrapCoord = true;
      }
      let lockedExistingCnbProfile = null;
      // P0-3 & P0-4: Atomically re-check latest committed profiles INSIDE the real repo lock BEFORE any remote GET/POST!
      // If profile did not exist when opInitRepo started (!existedBeforeCall), ANY concurrent profile with same profileId or fullRepo MUST abort!
      {
        const latestLocked = await readKvConfig();
        const latestProfiles = Array.isArray(latestLocked.profiles) ? latestLocked.profiles : [];
        lockedExistingCnbProfile = latestProfiles.find((p) => p && p.id === profileId) || null;
        if (!existedBeforeCall && !isPendingResume) {
          if (lockedExistingCnbProfile) {
            throw new PluginError(
              'CONCURRENT_PROFILE_CREATED',
              t(
                `安全拦截：初始化锁内复查发现档案「${profileId}」已由并发流程创建提交，已中止重复建仓。`,
                `SECURITY REFUSAL: Profile '${profileId}' was concurrently created before lock acquisition; aborting duplicate init.`,
              ),
              { backend: 'cnb', repo: fullRepo, existingProfileId: lockedExistingCnbProfile.id },
            );
          }
        }
        const conflictingRepoProf = latestProfiles.find(
          (p) =>
            p &&
            (p.backend || 'cnb') === 'cnb' &&
            p.repo &&
            normalizeRepoSlug(p.repo).toLowerCase() === fullRepo.toLowerCase() &&
            (createOnlyNewRepo || !existedBeforeCall || p.id !== profileId),
        );
        if (conflictingRepoProf && !(isPendingResume && conflictingRepoProf.id === profileId)) {
          throw new PluginError(
            !existedBeforeCall && !createOnlyNewRepo ? 'CONCURRENT_PROFILE_CREATED' : 'REPO_ALREADY_EXISTS',
            t(
              `安全拦截：CNB 仓库 ${fullRepo} 已被档案「${conflictingRepoProf.id}」并发绑定，已中止重复建仓。`,
              `SECURITY REFUSAL: CNB repo '${fullRepo}' was concurrently bound by profile '${conflictingRepoProf.id}'; aborting duplicate creation.`,
            ),
            { backend: 'cnb', repo: fullRepo, existingProfileId: conflictingRepoProf.id },
          );
        }
      }
      // P0-3: Authoritative remote existence GET strictly INSIDE the real repo lock (never consume a stale pre-lock 404)!
      runnerProbe = await probeCnbPrivateRepo(fullRepo, preflightApiOpts);
      if (createOnlyNewRepo && runnerProbe.exists) {
        throw new PluginError(
          'REPO_ALREADY_EXISTS',
          t(`安全拦截：目标 CNB 私有仓 ${fullRepo} 已存在（createOnlyNewRepo 模式禁止写入或复用已有仓）。`, `SECURITY REFUSAL: CNB repo '${fullRepo}' already exists (createOnlyNewRepo refuses existing repos).`),
          { backend: 'cnb', repo: fullRepo },
        );
      }

      const secretsFile = explicitFile || (antiCollisionSecretsFile ? deriveAntiCollisionCnbSecretsFilename(profileId, fullRepo) : deriveCnbSecretsFilename(profileId));
      const secretsFileUrl = `https://cnb.cool/${secretsRepo}/-/blob/${secretsBranch}/${secretsFile}`;

      let resolvedBranch = explicitBranch || DEFAULT_BRANCH;
      let emptyRepoConfirmed = !runnerProbe.exists;
      let repoStableId = runnerProbe.repoStableId || '';
      let preflightCnbTemplateRes = null;

      if (runnerProbe.exists) {
        const branchProbe = await resolveBranchAndProbeTemplate({
          backend: 'cnb',
          fullRepo,
          explicitBranch,
          repoMeta: runnerProbe.repoMeta,
          apiOpts: preflightApiOpts,
        });
        if (branchProbe.probeState === 'probe_failed') {
          throw new PluginError(
            branchProbe.errorCode || 'REPO_PROBE_FAILED',
            branchProbe.probeError || t(`探测 CNB 仓库 ${fullRepo} 失败，已中止初始化。`, `Failed to probe CNB repo '${fullRepo}'; aborting init.`),
            { repo: fullRepo, branch: branchProbe.branch, ...(branchProbe.branches ? { branches: branchProbe.branches } : {}) },
          );
        }
        resolvedBranch = branchProbe.branch || resolvedBranch;
        emptyRepoConfirmed = Boolean(branchProbe.emptyRepoConfirmed);
        repoStableId = branchProbe.repoStableId || repoStableId;
        preflightCnbTemplateRes = branchProbe.templateRes || null;
      }

      // P0-1: Inside real repo lock, ALWAYS verify existingProfile.repoStableId against live private repo (independent of activeJournal / global vs isolated)!
      const existingBoundCnbStableId = String(lockedExistingCnbProfile?.repoStableId || existingProfile?.repoStableId || '').trim();
      const existingBoundCnbTemplateSha = String(lockedExistingCnbProfile?.lastTemplateSha || existingProfile?.lastTemplateSha || '').trim().toLowerCase();
      if (existingBoundCnbStableId) {
        if (!runnerProbe.exists || !repoStableId || repoStableId !== existingBoundCnbStableId) {
          throw new PluginError(
            'REPO_STABLE_ID_MISMATCH',
            t(
              `安全拦截：已有 CNB 档案「${profileId}」绑定的原仓库 ${fullRepo} 稳定 ID 核验失败（期望 ${existingBoundCnbStableId}，实时 ${!runnerProbe.exists ? 'HTTP 404 已消失' : (repoStableId || '<missing>')}），已中止初始化（0 写模板、0 密钥同步、0 自动换绑）。`,
              `SECURITY REFUSAL: Existing CNB profile '${profileId}' bound repo '${fullRepo}' failed repoStableId verification (expected '${existingBoundCnbStableId}', live '${!runnerProbe.exists ? 'HTTP 404 vanished' : (repoStableId || '<missing>')}'); refusing re-init with 0 writes and 0 secret syncs.`,
            ),
            {
              backend: 'cnb',
              profileId,
              repo: fullRepo,
              expectedRepoStableId: existingBoundCnbStableId,
              liveRepoStableId: repoStableId || '',
            },
          );
        }
      }
      // P1-1: If existing CNB profile (or resumed journal) is bound to lastTemplateSha, template GET 404 or SHA mismatch MUST freeze & reject REPO_TEMPLATE_DRIFT (0 bootstrap / 0 secrets sync)!
      const verifyBoundCnbTemplateReadOnly = async (boundSha, expectedId, allowEmptyInitOpId = '') => {
        if (!boundSha) return;
        const cnbTplRes = preflightCnbTemplateRes || (
          runnerProbe.exists
            ? await cnbApi('GET', `/${encodeSlugPath(fullRepo)}/-/git/contents/.cnb.yml?ref=${encodeURIComponent(resolvedBranch)}`, preflightApiOpts)
            : { status: 404, data: null }
        );
        const cnbTplOk200 =
          cnbTplRes.status === 200 &&
          !cnbTplRes.truncated &&
          !isCnbBusinessErrorPayload(cnbTplRes.data) &&
          Boolean(cnbTplRes.data?.content);
        const remoteCnbSha = cnbTplOk200 ? computeTemplateShaDigest(cnbTplRes.data) : '';
        if (!cnbTplOk200 || !remoteCnbSha || remoteCnbSha !== boundSha) {
          const frozenPersisted = await persistProfileTemplateDriftFreeze(profileId, 'REPO_TEMPLATE_DRIFT', {
            expectedRepo: fullRepo,
            expectedRepoStableId: expectedId || repoStableId,
            expectedBranch: resolvedBranch,
            expectedLastTemplateSha: boundSha,
            ...(allowEmptyInitOpId ? { allowEmptyKvTemplateShaForInitOpId: allowEmptyInitOpId } : {}),
          }).catch(() => false);
          throw new PluginError(
            'REPO_TEMPLATE_DRIFT',
            t(
              `安全拦截：已有 CNB 档案「${profileId}」绑定的模板 .cnb.yml 已缺失或 SHA 漂移（期望 ${boundSha}，实际 ${cnbTplRes.status === 404 ? 'HTTP 404 已删除' : (remoteCnbSha || `HTTP ${cnbTplRes.status}`)}），${frozenPersisted ? '已冻结档案' : '条件冻结未命中'}并拒绝覆写或恢复短路（0 写入、0 密钥同步）。`,
              `SECURITY REFUSAL: Bound .cnb.yml for profile '${profileId}' vanished or drifted (expected '${boundSha}', got '${cnbTplRes.status === 404 ? 'HTTP 404 missing' : (remoteCnbSha || `HTTP ${cnbTplRes.status}`)}'); ${frozenPersisted ? 'profile frozen' : 'conditional freeze skipped'} and default template rewrite/resume refused.`,
            ),
            { backend: 'cnb', repo: fullRepo, branch: resolvedBranch, templateDriftFrozen: Boolean(frozenPersisted) },
          );
        }
      };
      await verifyBoundCnbTemplateReadOnly(existingBoundCnbTemplateSha, existingBoundCnbStableId);
      const secretsProbe = await probeCnbPrivateRepo(secretsRepo, preflightApiOpts);
      // P0-4: On createOnlyNewRepo, positively prove existing <owner>/secrets is private, has scalar repoStableId,
      // and is empty or contains ONLY valid CloudDive .yml/.yaml secret files (403/500/code/README -> refuse)!
      if (createOnlyNewRepo && secretsProbe.exists) {
        await verifyExistingCnbSecretsRepoPositiveProof(secretsRepo, secretsBranch, secretsProbe, preflightApiOpts, deadline);
      }

      const willCreateRunnerRepo = !runnerProbe.exists;
      const explicitAllowArchiveOnExisting = Boolean(!willCreateRunnerRepo && (params.allowArchiveKeyInit === true || params.force === true));

      // 2. Provision or resume isolated Vault scope + operation journal
      // NEVER treat willCreateRunnerRepo as already created! Starts false until HTTP 201 + slug + repoStableId confirmed!
      const scopeInit = await ensureIsolatedScopeReady({
        repoStableId,
        repoExistsNow: runnerProbe.exists,
        runnerRepoCreateState: willCreateRunnerRepo ? 'pending_create' : 'not_needed',
        remoteSideEffectOccurred: false,
        createdRunnerRepo: false,
        allowArchiveKeyInit: explicitAllowArchiveOnExisting,
        targetBranch: resolvedBranch,
        emptyRepoConfirmed,
        secretsRepo,
        secretsBranch,
        secretsFile,
      });

      const journalBoundCnbTemplateSha = String(activeJournal?.runnerTemplateSha || activeJournal?.bootstrapTemplateSha || '').trim().toLowerCase();
      if (journalBoundCnbTemplateSha && journalBoundCnbTemplateSha !== existingBoundCnbTemplateSha) {
        await verifyBoundCnbTemplateReadOnly(
          journalBoundCnbTemplateSha,
          existingBoundCnbStableId || String(activeJournal?.repoStableId || '').trim(),
          String(activeJournal?.lastCompletedInitOpId || activeJournal?.initOpId || initOpId || '').trim(),
        );
      }

      const alreadyCompletedDone = await tryAlreadyCompletedSameOpShortCircuit(scopeInit.initState, activeJournal);
      if (alreadyCompletedDone) return alreadyCompletedDone;

      // Guard BEFORE ready short-circuit & BEFORE any remote write:
      // Reject vanished bound repo (404), 200 missing valid scalar repoStableId, stableId drift, or attempted_unknown!
      const cnbHadBoundRepo = Boolean(
        activeJournal?.repoStableId ||
          activeJournal?.steps?.runnerRepo === true ||
          activeJournal?.runnerRepoCreateState === 'confirmed_created',
      );
      if (cnbHadBoundRepo && !runnerProbe.exists) {
        throw new PluginError(
          'BOUND_REPO_VANISHED',
          t(
            `已绑定的 CNB 原仓库 ${fullRepo}（ID=${activeJournal?.repoStableId || 'unknown'}）已消失（HTTP 404），拒绝重建或沿用旧状态标 ready。`,
            `Bound CNB repo '${fullRepo}' (id=${activeJournal?.repoStableId || 'unknown'}) vanished (HTTP 404); refusing recreate or ready short-circuit.`,
          ),
        );
      }
      if (activeJournal?.runnerRepoCreateState === 'attempted_unknown' && runnerProbe.exists) {
        throw new PluginError(
          'REPO_CREATE_OUTCOME_UNKNOWN',
          t(
            `前次创建私有仓 ${fullRepo} 结果未知（attempted_unknown），现虽检测到同名仓但无法证实归属与稳定 ID，拒绝授予归档写权限。`,
            `Prior creation of '${fullRepo}' ended in 'attempted_unknown'; refusing to grant archive write authority to an unconfirmed same-named repo.`,
          ),
        );
      }
      if (activeJournal?.repoStableId && runnerProbe.exists && !repoStableId) {
        throw new PluginError(
          'REPO_IDENTITY_UNVERIFIED',
          t(
            `远端仓库 ${fullRepo} 返回 200 但缺少有效标量稳定 ID（预期 ${activeJournal.repoStableId}），拒绝续作或标 ready。`,
            `Remote repo '${fullRepo}' returned 200 without a valid scalar repoStableId (expected '${activeJournal.repoStableId}'); refusing resume.`,
          ),
        );
      }
      if (activeJournal?.repoStableId && runnerProbe.exists && repoStableId !== activeJournal.repoStableId) {
        throw new PluginError(
          'REPO_STABLE_ID_MISMATCH',
          t(
            `远端仓库 ${fullRepo} 的稳定 ID 已变更（预期 ${activeJournal.repoStableId}，实际 ${repoStableId}），疑似同名异仓替换，拒绝续作。`,
            `Remote repo '${fullRepo}' stable ID changed (expected '${activeJournal.repoStableId}', got '${repoStableId}'); refusing resume.`,
          ),
        );
      }

      const idempotentDone = await tryIdempotentMarkReadyOnly(scopeInit.resumed);
      if (idempotentDone) return idempotentDone;

      // Journal's createdRunnerRepo / allowArchiveKeyInit / emptyRepoConfirmed are authoritative across resumes!
      let effectiveCreatedRunnerRepo = activeJournal ? Boolean(activeJournal.createdRunnerRepo) : false;
      let effectiveAllowArchiveKeyInit = activeJournal ? Boolean(activeJournal.allowArchiveKeyInit) : explicitAllowArchiveOnExisting;
      let effectiveEmptyRepoConfirmed = activeJournal ? Boolean(activeJournal.emptyRepoConfirmed) : emptyRepoConfirmed;

      if (!runnerProbe.exists) {
        // Persist attempted_unknown + remoteSideEffectOccurred + cross-VM postSent BEFORE sending create request!
        if (bootstrapCoord || intentBootstrapCoord) {
          await advanceBootstrapCoords({ postSent: true, stage: 'creating_cnb_repo', repo: fullRepo, vaultMode, vaultScope });
        }
        remoteSideEffectOccurred = true;
        if (isIsolated) {
          await patchJournal({
            runnerRepoCreateState: 'attempted_unknown',
            remoteSideEffectOccurred: true,
            createdRunnerRepo: false,
            allowArchiveKeyInit: false,
          });
        }
        assertWithinDeadline(deadline, 'create_cnb_repo');
        const runnerRepoRes = await createCnbPrivateRepo(fullRepo, `CloudDive private desktop runner (${profileId})`, {
          callId,
          vaultScope: effectiveScope,
          initLease: isIsolated ? getLeaseFields() : null,
        });
        const createdStableId = String(runnerRepoRes.repoStableId || '').trim();
        effectiveCreatedRunnerRepo = true;
        effectiveAllowArchiveKeyInit = true;
        effectiveEmptyRepoConfirmed = true;
        repoStableId = createdStableId || repoStableId;
        if (bootstrapCoord || intentBootstrapCoord) {
          await advanceBootstrapCoords({ stage: 'cnb_repo_created', repoStableId });
        }
        await patchJournal({
          runnerRepoCreateState: 'confirmed_created',
          remoteSideEffectOccurred: true,
          createdRunnerRepo: true,
          allowArchiveKeyInit: true,
          emptyRepoConfirmed: true,
          ...(repoStableId ? { repoStableId } : {}),
          steps: { runnerRepo: true },
        });
      } else if (isIsolated && !activeJournal?.steps?.runnerRepo) {
        await patchJournal({
          ...(repoStableId ? { repoStableId } : {}),
          steps: { runnerRepo: true },
        });
      }

      const protectExistingArchiveKey = !effectiveAllowArchiveKeyInit;
      let secretsRepoRes = {
        repo: secretsRepo,
        created: false,
        visibility: 'Private',
        repoStableId: secretsProbe.repoStableId || '',
      };
      // NEVER default syncResult to { synced: true }: require explicit verified receipt from Worker!
      let syncResult = {
        ok: Boolean(activeJournal?.steps?.secretsSynced),
        synced: Boolean(activeJournal?.steps?.secretsSynced),
        apiTokenSynced: Boolean(activeJournal?.steps?.secretsSynced),
        archiveKeySynced: Boolean(activeJournal?.steps?.secretsSynced && effectiveAllowArchiveKeyInit),
        touchedArchiveKey: Boolean(activeJournal?.steps?.secretsSynced && effectiveAllowArchiveKeyInit),
      };
      let bootstrapFiles = [];
      let gitignoreStatus = String(activeJournal?.gitignoreStatus || '');
      let bootstrapCommitOid = String(activeJournal?.runnerTemplateCommitOid || activeJournal?.bootstrapCommitOid || '').trim().toLowerCase();
      let bootstrapTemplateSha = String(activeJournal?.runnerTemplateSha || activeJournal?.bootstrapTemplateSha || '').trim().toLowerCase();

      const runCnbBootstrapStep = async () => {
        if (activeJournal?.steps?.bootstrapped) return;
        assertWithinDeadline(deadline, 'cnb_bootstrap_repo');
        const allowCreateBranch = Boolean(effectiveCreatedRunnerRepo || effectiveEmptyRepoConfirmed);
        const bootRes = await cindy.node.request({
          method: 'cnb/bootstrap_repo',
          params: {
            repo: fullRepo,
            branch: resolvedBranch,
            allowCreateBranch,
            isNewlyCreatedRepo: Boolean(effectiveCreatedRunnerRepo),
            secretsFileUrl,
            cpus,
            resolution,
            port: DEFAULT_PORT,
            stateTag: DEFAULT_STATE_TAG,
            image: DEFAULT_CNB_IMAGE,
            ...(effectiveScope ? { vaultScope: effectiveScope, ...getLeaseFields() } : {}),
          },
          timeoutMs: capTimeoutByDeadline(60000, deadline),
        });
        if (!bootRes?.ok) {
          throw new PluginError(
            bootRes?.errorCode || 'CNB_BOOTSTRAP_FAILED',
            bootRes?.message || t('写入 CNB 私有仓启动模板失败。', 'Failed to bootstrap CNB runner repository files.'),
          );
        }
        const br = bootRes.result || {};
        bootstrapFiles = Array.isArray(br.written) ? br.written : [];
        if (typeof br.gitignoreStatus === 'string') {
          gitignoreStatus = br.gitignoreStatus;
        }
        const rawCommitOid = String(br.commitOid || '').trim().toLowerCase();
        const rawTemplateSha = String(br.templateSha || '').trim().toLowerCase();
        bootstrapCommitOid = EXACT_GIT_HEX_SHA_RE.test(rawCommitOid) ? rawCommitOid : '';
        bootstrapTemplateSha = EXACT_GIT_HEX_SHA_RE.test(rawTemplateSha) ? rawTemplateSha : '';

        // P0-4 & P1-1: On createOnlyNewRepo, verify actual template commit proof (NOT skippedExisting, all expected files written,
        // and exact 40/64-char hex commitOid & templateSha)!
        if (createOnlyNewRepo) {
          const expectedFiles = ['.cnb.yml', '.cnb/web_trigger.yml', '.cnb/api_trigger.yml'];
          if (effectiveCreatedRunnerRepo) expectedFiles.push('.gitignore');
          const missingFiles = expectedFiles.filter((f) => !bootstrapFiles.includes(f));
          if (br.skippedExisting === true || missingFiles.length > 0 || !bootstrapCommitOid || !bootstrapTemplateSha) {
            throw new PluginError(
              'CNB_BOOTSTRAP_UNVERIFIED',
              t(
                `安全拦截：CNB 新仓模板提交回执不完整或 SHA 格式非法（skippedExisting=${String(br.skippedExisting)}，缺少文件=${missingFiles.join(',') || '无'}，commitOid=${bootstrapCommitOid ? 'ok' : 'invalid/missing'}，templateSha=${bootstrapTemplateSha ? 'ok' : 'invalid/missing'}），拒绝继续写入密钥。`,
                `SECURITY REFUSAL: CNB bootstrap receipt did not prove fresh template commit with exact 40/64-hex SHAs (skippedExisting=${String(br.skippedExisting)}, missing=${missingFiles.join(',') || 'none'}, commitOid=${Boolean(bootstrapCommitOid)}, templateSha=${Boolean(bootstrapTemplateSha)}); refusing secrets authorization.`,
              ),
              { backend: 'cnb', repo: fullRepo },
            );
          }
        }
        if (isIsolated) {
          await patchJournal({
            ...(gitignoreStatus ? { gitignoreStatus } : {}),
            ...(bootstrapCommitOid ? { runnerTemplateCommitOid: bootstrapCommitOid } : {}),
            ...(bootstrapTemplateSha ? { runnerTemplateSha: bootstrapTemplateSha } : {}),
            steps: { bootstrapped: true },
          });
        }
      };

      const runCnbSecretsStep = async () => {
        if (!secretsProbe.exists) {
          assertWithinDeadline(deadline, 'create_cnb_secrets_repo');
        }
        secretsRepoRes = secretsProbe.exists
          ? { repo: secretsProbe.repo, created: false, visibility: 'Private', repoStableId: secretsProbe.repoStableId || '' }
          : await createCnbPrivateRepo(secretsRepo, 'CloudDive private secrets repository', {
              callId,
              vaultScope: effectiveScope,
              initLease: isIsolated ? getLeaseFields() : null,
            });
        const secretsRepoStableId = String(secretsRepoRes.repoStableId || secretsProbe.repoStableId || '').trim();
        if (createOnlyNewRepo && !secretsRepoStableId) {
          throw new PluginError(
            'REPO_IDENTITY_UNVERIFIED',
            t(`安全拦截：CNB 密钥仓 ${secretsRepo} 缺少有效标量稳定 ID，拒绝写入密钥。`, `SECURITY REFUSAL: CNB secrets repo '${secretsRepo}' lacks a valid scalar repoStableId.`),
            { backend: 'cnb', secretsRepo },
          );
        }
        if (isIsolated && !activeJournal?.steps?.secretsRepo) {
          await patchJournal({ steps: { secretsRepo: true } });
        }

        if (activeJournal?.steps?.secretsSynced) return;
        assertWithinDeadline(deadline, 'cnb_prepare_init_secrets');
        if (isIsolated) {
          const prepRes = await cindy.node.request({
            method: 'vault/prepare_init_secrets',
            params: {
              scope: vaultScope,
              initOpId,
              generation: initGeneration,
              leaseToken: initLeaseToken,
              ...(userApiToken ? { userApiToken } : {}),
            },
            timeoutMs: capTimeoutByDeadline(25000, deadline),
          });
          if (!prepRes?.ok) {
            throw new PluginError(
              prepRes?.errorCode || 'VAULT_PREPARE_SECRETS_FAILED',
              prepRes?.message || t('准备并核验本地初始化密钥失败。', 'Failed to prepare and verify local init secrets.'),
            );
          }
          remoteSecretsAttempted = true;
          remoteSideEffectOccurred = true;
          if (prepRes.result?.journal) activeJournal = prepRes.result.journal;
        } else {
          remoteSecretsAttempted = true;
          remoteSideEffectOccurred = true;
        }

        let alreadySyncedRemotely = false;
        if (
          isIsolated &&
          scopeInit.resumed &&
          (activeJournal?.remoteSecretsSyncUnknown || (activeJournal?.remoteSecretsAttempted && !activeJournal?.steps?.secretsSynced))
        ) {
          const reconRes = await cindy.node.request({
            method: 'cnb/inspect_remote_secrets',
            params: {
              repo: fullRepo,
              secretsRepo,
              secretsFile,
              branch: secretsBranch,
              requireExplicitAllowSlug: createOnlyNewRepo,
              verifyAuthenticatedPrivacy: createOnlyNewRepo,
              ...(expectedAccountLogin ? { expectedAccountLogin } : {}),
              vaultScope: effectiveScope,
            },
            timeoutMs: capTimeoutByDeadline(35000, deadline),
          });
          if (!reconRes?.ok || !reconRes.result) {
            throw new PluginError(
              'REMOTE_SECRETS_RECONCILE_FAILED',
              t(
                `续作前只读核对远端 CNB 密钥仓 ${secretsRepo}/${secretsFile} 失败（${reconRes?.message || '未知状态'}），拒绝盲目覆写或报成功。`,
                `Read-only reconciliation of remote CNB secrets '${secretsRepo}/${secretsFile}' failed (${reconRes?.message || 'unknown'}); refusing blind overwrite.`,
              ),
            );
          }
          const ri = reconRes.result;
          if (ri.exists) {
            if (ri.hasApiToken && ri.matchesLocalGatewayToken !== true) {
              throw new PluginError(
                'REMOTE_SECRETS_CONFLICT',
                t(
                  `远端 CNB 密钥文件 ${secretsRepo}/${secretsFile} 存在与本域准备密钥不一致的 CLOUDDIVE_API_TOKEN，拒绝盲目覆写。`,
                  `Remote CNB secrets file '${secretsRepo}/${secretsFile}' contains a different CLOUDDIVE_API_TOKEN; refusing blind overwrite.`,
                ),
              );
            }
            if (effectiveAllowArchiveKeyInit && ri.hasArchiveKey && ri.matchesLocalArchiveKey !== true) {
              throw new PluginError(
                'REMOTE_ARCHIVE_KEY_CONFLICT',
                t(
                  `远端 CNB 密钥文件 ${secretsRepo}/${secretsFile} 存在与本域不一致的 CLOUDDIVE_ARCHIVE_KEY，拒绝标记已同步或盲目覆写。`,
                  `Remote CNB secrets file '${secretsRepo}/${secretsFile}' contains a conflicting CLOUDDIVE_ARCHIVE_KEY; refusing to mark synced or overwrite.`,
                ),
              );
            }
            if (ri.repoAllowed !== true) {
              throw new PluginError(
                'REMOTE_SECRETS_REPO_NOT_ALLOWED',
                t(
                  `远端 CNB 密钥文件 ${secretsRepo}/${secretsFile} 的 allow_slugs 未授权运行仓 ${fullRepo}，拒绝标记就绪或自动扩权。`,
                  `Remote CNB secrets file '${secretsRepo}/${secretsFile}' does not authorize runner repo '${fullRepo}' in allow_slugs; refusing to mark ready or auto-expand authorization.`,
                ),
              );
            }
            if (
              ri.hasApiToken &&
              ri.matchesLocalGatewayToken === true &&
              ri.repoAllowed === true &&
              (!effectiveAllowArchiveKeyInit || (ri.hasArchiveKey && ri.matchesLocalArchiveKey === true))
            ) {
              alreadySyncedRemotely = true;
              syncResult = {
                ok: true,
                synced: true,
                apiTokenSynced: true,
                archiveKeySynced: effectiveAllowArchiveKeyInit,
                touchedArchiveKey: effectiveAllowArchiveKeyInit,
              };
              await patchJournal({ remoteSecretsSyncUnknown: false, steps: { secretsSynced: true } });
            }
          }
        }

        if (!alreadySyncedRemotely) {
          // P1-1: On createOnlyNewRepo (including resume!), NEVER omit expectedRunnerCommitOid & HEAD verification!
          if (createOnlyNewRepo && (!bootstrapCommitOid || !EXACT_GIT_HEX_SHA_RE.test(bootstrapCommitOid))) {
            throw new PluginError(
              'CNB_BOOTSTRAP_UNVERIFIED',
              t(
                `安全拦截：CNB 密钥同步前缺失有效的模板提交 OID 证明（runnerTemplateCommitOid），禁止跳过 HEAD 校验继续授予密钥。`,
                `SECURITY REFUSAL: Missing valid 40/64-hex runnerTemplateCommitOid before CNB secrets sync; refusing to skip HEAD continuity check.`,
              ),
              { backend: 'cnb', repo: fullRepo },
            );
          }
          // Round 7 P0-1: Compute effectiveSyncCnbStableId AFTER 201 creation (NEVER reuse stale pre-create snapshot!),
          // preferring locked existing profile's bound ID, else verified fresh repoStableId; refuse if empty!
          const effectiveSyncCnbStableId = String(existingBoundCnbStableId || repoStableId || '').trim();
          if (!effectiveSyncCnbStableId) {
            throw new PluginError(
              'REPO_STABLE_ID_MISSING',
              t(
                `安全拦截：CNB 运行仓 ${fullRepo} 缺少非空稳定 ID（repoStableId），拒绝向 Worker 发起密钥同步。`,
                `SECURITY REFUSAL: CNB runner repo '${fullRepo}' lacks a non-empty repoStableId; refusing to call cnb/sync_secrets.`,
              ),
              { backend: 'cnb', repo: fullRepo },
            );
          }
          assertWithinDeadline(deadline, 'cnb_sync_secrets');
          if (bootstrapCoord || intentBootstrapCoord) {
            await advanceBootstrapCoords({ postSent: true, stage: 'syncing_cnb_secrets' });
          }
          if (isIsolated) {
            await patchJournal({ remoteSecretsSyncUnknown: true });
          }
          assertWithinDeadline(deadline, 'cnb_sync_secrets');
          const syncRes = await cindy.node.request({
            method: 'cnb/sync_secrets',
            params: {
              action: 'sync',
              secretsRepo,
              secretsFile,
              branch: secretsBranch,
              allowSlugs: [fullRepo],
              force: Boolean(params.force),
              apiTokenOnly: protectExistingArchiveKey,
              ...(!protectExistingArchiveKey ? { allowArchiveKeyWrite: true } : {}),
              ...(createOnlySecretsFile ? { createOnlySecretsFile: true } : {}),
              verifyAuthenticatedPrivacy: Boolean(createOnlyNewRepo || bootstrapCommitOid),
              ...(secretsRepoStableId ? { expectedSecretsRepoStableId: secretsRepoStableId } : {}),
              runnerRepo: fullRepo,
              runnerBranch: resolvedBranch,
              expectedRunnerRepoStableId: effectiveSyncCnbStableId,
              ...(bootstrapCommitOid ? { expectedRunnerCommitOid: bootstrapCommitOid } : {}),
              ...(expectedAccountLogin ? { expectedAccountLogin } : {}),
              ...(effectiveScope ? { vaultScope: effectiveScope, autoGenerateSecrets: false, ...getLeaseFields() } : {}),
            },
            timeoutMs: capTimeoutByDeadline(60000, deadline),
          });
          if (!syncRes?.ok || !syncRes.result || typeof syncRes.result !== 'object') {
            throw new PluginError(
              syncRes?.errorCode || 'CNB_SECRETS_SYNC_FAILED',
              syncRes?.message || t('同步 CNB 私有密钥仓失败。', 'Failed to sync CNB private secrets repository.'),
            );
          }
          const sr = syncRes.result;
          // Strict explicit receipt verification: NEVER assume synced on omitted booleans!
          const strictSyncedOk = Boolean(
            sr.ok === true &&
              sr.synced === true &&
              sr.apiTokenSynced === true &&
              (protectExistingArchiveKey || sr.archiveKeySynced === true),
          );
          if (!strictSyncedOk) {
            throw new PluginError(
              'CNB_SECRETS_SYNC_UNVERIFIED',
              t(
                `远端 CNB 密钥仓回执未确认必需密钥已落盘（synced=${String(sr.synced)}, apiTokenSynced=${String(sr.apiTokenSynced)}, archiveKeySynced=${String(sr.archiveKeySynced)}），已按 Fail-Closed 中止。`,
                `CNB secrets sync receipt did not explicitly confirm required keys (synced=${String(sr.synced)}, apiTokenSynced=${String(sr.apiTokenSynced)}, archiveKeySynced=${String(sr.archiveKeySynced)}).`,
              ),
              { secretsRepo, secretsFile },
            );
          }
          syncResult = sr;
          if (isIsolated) {
            await patchJournal({ remoteSecretsSyncUnknown: false, steps: { secretsSynced: true } });
          }
        }
      };

      // 3 & 4. For createOnlyNewRepo (autoBootstrap / new-repo safe path): ALWAYS establish trusted template FIRST,
      // THEN create/authorize secrets repo so an unexpected existing template NEVER receives secrets!
      if (createOnlyNewRepo) {
        await runCnbBootstrapStep();
        await runCnbSecretsStep();
      } else {
        await runCnbSecretsStep();
        await runCnbBootstrapStep();
      }

      // 5. Optional isolated AI override API key (authorized via active init lease & fenced save)
      if (isIsolated && validatedAiOverride?.mode === 'isolated-custom' && initAiOverrideApiKey) {
        await saveChatApiKeyWithFence({
          scope: vaultScope,
          apiKey: initAiOverrideApiKey,
          provider: validatedAiOverride.provider || '',
          baseUrl: validatedAiOverride.baseUrl || '',
          leaseFields: getLeaseFields(),
          expectedEntryClearSeq: getAiKeyPushGate(cfg, vaultScope).clearSeq,
        });
      }

      // 6. Commit non-secret profile metadata into /kv with initOpId (tracked under active init op!), then mark isolated scope ready
      const entry = {
        id: profileId,
        label: String(params.label || profileId).trim() || profileId,
        backend: 'cnb',
        repo: fullRepo,
        branch: resolvedBranch,
        port: DEFAULT_PORT,
        stateTag: DEFAULT_STATE_TAG,
        cpus,
        resolution,
        secretsRepo,
        secretsBranch,
        secretsFile,
        vaultMode,
        vaultScope,
        vaultProviderMode,
        ...(repoStableId ? { repoStableId } : {}),
        ...(bootstrapTemplateSha ? { lastTemplateSha: bootstrapTemplateSha } : {}),
        secretBindingVerified: true,
        secretBindingUnverified: false,
        templateDriftFrozen: false,
        ...(gitignoreStatus ? { gitignoreStatus } : {}),
        ...(initOpId ? { initOpId } : {}),
        ...(validatedAiOverride ? { aiOverride: validatedAiOverride } : {}),
        workdirBinding: String(params.workdirBinding || '').trim(),
        sessionBinding: String(params.sessionBinding || '').trim(),
        taskKindBinding: String(params.taskKindBinding || '').trim(),
      };
      let nextDefault = profileId;
      assertWithinDeadline(deadline, 'cnb_init_kv_commit');
      await runTrackedKvCommit((latestCfg) => {
        assertNoBootstrapConflictOnCfg(latestCfg, repoCoordKey, {
          ownOpId: bootstrapCoord?.opId || '',
          ownGeneration: bootstrapCoord?.generation || 0,
        });
        const latestPrev = (Array.isArray(latestCfg.profiles) ? latestCfg.profiles : []).find((p) => p.id === profileId);
        assertInitProfileRepoNotConflicting(latestPrev);
        if (isIsolated) assertVaultScopeNotInUse(latestCfg, vaultScope, profileId);
        const nextProfiles = Array.isArray(latestCfg.profiles) ? [...latestCfg.profiles] : [];
        const idx = nextProfiles.findIndex((p) => p.id === profileId);
        if (idx >= 0) nextProfiles[idx] = { ...nextProfiles[idx], ...entry };
        else nextProfiles.push(entry);
        nextDefault = setDefault || !latestCfg.defaultProfileId ? profileId : latestCfg.defaultProfileId;
        return {
          ...latestCfg,
          default_backend: setDefault ? 'cnb' : latestCfg.default_backend,
          defaultProfileId: nextDefault,
          profiles: nextProfiles,
        };
      });

      if (isIsolated && initOpId) {
        await patchJournal({ steps: { kvCommitted: true } });
        const readyRes = await cindy.node.request({
          method: 'vault/mark_scope_ready',
          params: {
            scope: vaultScope,
            ownerProfileId: profileId,
            initOpId,
            generation: initGeneration,
            leaseToken: initLeaseToken,
            kvInitOpId: initOpId,
          },
          timeoutMs: 15000,
        });
        if (!readyRes?.ok) {
          throw new PluginError(
            readyRes?.errorCode || 'VAULT_MARK_READY_FAILED',
            readyRes?.message || t(`标记隔离 Vault 域「${vaultScope}」为 ready 失败。`, `Failed to mark isolated Vault scope '${vaultScope}' ready.`),
          );
        }
        initLeaseActive = false;
      }

      bc?.postMessage({ type: 'settings-changed' });

      return {
        ok: true,
        backend: 'cnb',
        profileId,
        repo: fullRepo,
        repoStableId,
        ...(bootstrapCommitOid ? { commitOid: bootstrapCommitOid } : {}),
        ...(bootstrapTemplateSha ? { templateSha: bootstrapTemplateSha } : {}),
        branch: resolvedBranch,
        repoCreated: effectiveCreatedRunnerRepo,
        secretsRepo,
        secretsRepoCreated: secretsRepoRes.created,
        secretsFile,
        secretsFileUrl,
        secretsSynced: Boolean(syncResult?.synced === true),
        apiTokenSynced: Boolean(syncResult?.apiTokenSynced === true),
        archiveKeySynced: Boolean(syncResult?.archiveKeySynced === true),
        touchedArchiveKey: !protectExistingArchiveKey && syncResult?.archiveKeySynced === true,
        bootstrapFiles,
        ...(gitignoreStatus ? { gitignoreStatus } : {}),
        cpus,
        resolution,
        vaultMode,
        vaultScope,
        vaultProviderMode,
        ...(initOpId ? { initOpId } : {}),
        defaultProfileId: nextDefault,
      };
    }

    // GitHub Codespaces zero-CLI private repo init — unified remote preflight BEFORE creating local isolated Vault!
    let [ownerQ, nameQ] = splitGithubRepo(fullRepo);
    let contentPath = `/repos/${ownerQ}/${nameQ}/contents/.devcontainer/devcontainer.json`;
    let gitignorePath = `/repos/${ownerQ}/${nameQ}/contents/.gitignore`;
    let actualBranch = explicitBranch || DEFAULT_BRANCH;
    let emptyRepoConfirmed = false;
    let repoStableId = '';
    let ghAuthLogin = '';
    let preflightDcCheck = null;

    let checkRes = null;
    if (createOnlyNewRepo && autoPickAvailableName) {
      checkRes = await githubApi('GET', `/repos/${ownerQ}/${nameQ}`, preflightApiOpts);
      if (checkRes.status === 200) {
        if (typeof checkRes.data?.private !== 'boolean') {
          throw new PluginError('REPO_VISIBILITY_UNKNOWN', t(`安全拦截：GitHub 仓库 ${fullRepo} 未返回明确 private 可见性，拒绝操作！`, `SECURITY REFUSAL: GitHub repo ${fullRepo} did not return explicit private visibility.`));
        }
        if (checkRes.data.private !== true) {
          throw new PluginError('PUBLIC_REPO_REFUSED', t(`安全拦截：GitHub 仓库 ${fullRepo} 是公开仓库，严禁写入 CloudDive 配置或密钥！`, `SECURITY REFUSAL: GitHub repo ${fullRepo} is public.`));
        }
        let foundFree = false;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const candidateLeaf = `${repoLeaf}-${safeRandomHex(4)}`;
          const candidateRepo = normalizeRepoSlug(`${owner}/${candidateLeaf}`);
          const [co, cn] = splitGithubRepo(candidateRepo);
          const tryRes = await githubApi('GET', `/repos/${co}/${cn}`, preflightApiOpts);
          if (tryRes.status === 404) {
            fullRepo = candidateRepo;
            lastSlash = fullRepo.lastIndexOf('/');
            repoLeaf = candidateLeaf;
            ownerQ = co;
            nameQ = cn;
            contentPath = `/repos/${ownerQ}/${nameQ}/contents/.devcontainer/devcontainer.json`;
            gitignorePath = `/repos/${ownerQ}/${nameQ}/contents/.gitignore`;
            repoCoordKey = buildBootstrapCoordKey(backend, fullRepo);
            checkRes = tryRes;
            foundFree = true;
            break;
          }
          if (tryRes.status === 200) {
            if (typeof tryRes.data?.private !== 'boolean') {
              throw new PluginError('REPO_VISIBILITY_UNKNOWN', t(`安全拦截：候选 GitHub 仓库 ${candidateRepo} 可见性未知。`, `Candidate GitHub repo ${candidateRepo} has unknown visibility.`));
            }
            if (tryRes.data.private !== true) {
              throw new PluginError('PUBLIC_REPO_REFUSED', t(`安全拦截：候选 GitHub 仓库 ${candidateRepo} 是公开仓。`, `Candidate GitHub repo ${candidateRepo} is public.`));
            }
            continue;
          }
          throw new PluginError('GITHUB_API_ERROR', t(`检查候选 GitHub 仓库 ${candidateRepo} 失败（HTTP ${tryRes.status}）。`, `Failed to inspect candidate GitHub repo ${candidateRepo} (HTTP ${tryRes.status}).`));
        }
        if (!foundFree) {
          throw new PluginError(
            'REPO_NAME_ALREADY_EXISTS',
            t(`账号 ${owner} 下候选默认仓名均已被占用，请显式指定新仓库名称。`, `Candidate repo names under '${owner}' are already taken; pass an explicit new repo name.`),
            { backend: 'github', owner, repo: fullRepo },
          );
        }
      }
    }

    // P0-3 & P0-4 & P0-7: Acquire the EXACT real repo lock BEFORE authoritative existence GET & creation!
    if (!bootstrapCoord || bootstrapCoord.lockKey !== repoCoordKey) {
      if (ownsBootstrapCoord && bootstrapCoord) {
        await releasePendingCoord(bootstrapCoord, { markReconcileIfPostSent: false }).catch(() => {});
        bootstrapCoord = null;
        ownsBootstrapCoord = false;
      }
      bootstrapCoord = await acquirePendingCoord(
        '_bootstrapPending',
        repoCoordKey,
        {
          kind: createOnlyNewRepo ? 'init_new_repo' : 'init_manual_repo',
          backend: 'github',
          owner,
          repo: fullRepo,
          profileId,
          vaultMode,
          vaultScope,
          stage: 'preflight_github',
        },
        {
          allowJournalResumeScope: isPendingResume && !createOnlyNewRepo ? { profileId, vaultScope } : null,
        },
      );
      ownsBootstrapCoord = true;
    }
    let lockedExistingGhProfile = null;
    // P0-3 & P0-4: Atomically re-check latest committed profiles INSIDE the real repo lock BEFORE any remote GET/POST!
    // If !existedBeforeCall, ANY newly committed profile with same profileId or same fullRepo MUST immediately abort!
    {
      const latestLocked = await readKvConfig();
      const latestProfiles = Array.isArray(latestLocked.profiles) ? latestLocked.profiles : [];
      lockedExistingGhProfile = latestProfiles.find((p) => p && p.id === profileId) || null;
      if (!existedBeforeCall && !isPendingResume) {
        if (lockedExistingGhProfile) {
          throw new PluginError(
            'CONCURRENT_PROFILE_CREATED',
            t(
              `安全拦截：初始化锁内复查发现档案「${profileId}」已由并发流程创建提交，已中止重复建仓。`,
              `SECURITY REFUSAL: Profile '${profileId}' was concurrently created before lock acquisition; aborting duplicate init.`,
            ),
            { backend: 'github', repo: fullRepo, existingProfileId: lockedExistingGhProfile.id },
          );
        }
      }
      const conflictingRepoProf = latestProfiles.find(
        (p) =>
          p &&
          p.backend === 'github' &&
          p.repo &&
          normalizeRepoSlug(p.repo).toLowerCase() === fullRepo.toLowerCase() &&
          (createOnlyNewRepo || !existedBeforeCall || p.id !== profileId),
      );
      if (conflictingRepoProf && !(isPendingResume && conflictingRepoProf.id === profileId)) {
        throw new PluginError(
          !existedBeforeCall && !createOnlyNewRepo ? 'CONCURRENT_PROFILE_CREATED' : 'REPO_ALREADY_EXISTS',
          t(
            `安全拦截：GitHub 仓库 ${fullRepo} 已被档案「${conflictingRepoProf.id}」并发绑定，已中止重复建仓。`,
            `SECURITY REFUSAL: GitHub repo '${fullRepo}' was concurrently bound by profile '${conflictingRepoProf.id}'; aborting duplicate creation.`,
          ),
          { backend: 'github', repo: fullRepo, existingProfileId: conflictingRepoProf.id },
        );
      }
    }
    // P0-3: Authoritative remote existence GET strictly INSIDE the real repo lock (never consume a stale pre-lock 404)!
    checkRes = await githubApi('GET', `/repos/${ownerQ}/${nameQ}`, preflightApiOpts);
    if (createOnlyNewRepo && checkRes.status === 200) {
      if (typeof checkRes.data?.private !== 'boolean') {
        throw new PluginError('REPO_VISIBILITY_UNKNOWN', t(`安全拦截：GitHub 仓库 ${fullRepo} 未返回明确 private 可见性，拒绝操作！`, `SECURITY REFUSAL: GitHub repo ${fullRepo} did not return explicit private visibility.`));
      }
      if (checkRes.data.private !== true) {
        throw new PluginError('PUBLIC_REPO_REFUSED', t(`安全拦截：GitHub 仓库 ${fullRepo} 是公开仓库，严禁写入 CloudDive 配置或密钥！`, `SECURITY REFUSAL: GitHub repo ${fullRepo} is public.`));
      }
      throw new PluginError(
        'REPO_ALREADY_EXISTS',
        t(`安全拦截：目标 GitHub 私有仓 ${fullRepo} 已存在（createOnlyNewRepo 模式禁止写入或复用已有仓）。`, `SECURITY REFUSAL: GitHub repo '${fullRepo}' already exists (createOnlyNewRepo refuses existing repos).`),
        { backend: 'github', repo: fullRepo },
      );
    }

    if (checkRes.status === 200) {
      if (typeof checkRes.data?.private !== 'boolean') {
        throw new PluginError('REPO_VISIBILITY_UNKNOWN', t(`安全拦截：GitHub 仓库 ${fullRepo} 未返回明确 private 可见性，拒绝操作！`, `SECURITY REFUSAL: GitHub repo ${fullRepo} did not return explicit private visibility.`));
      }
      if (checkRes.data.private !== true) {
        throw new PluginError(
          'PUBLIC_REPO_REFUSED',
          t(`安全拦截：GitHub 仓库 ${fullRepo} 是公开仓库，严禁写入 CloudDive 配置或密钥！`, `SECURITY REFUSAL: GitHub repo ${fullRepo} is public.`),
        );
      }
      const branchProbe = await resolveBranchAndProbeTemplate({
        backend: 'github',
        fullRepo,
        explicitBranch,
        repoMeta: checkRes.data,
        apiOpts: preflightApiOpts,
      });
      if (branchProbe.probeState === 'probe_failed') {
        throw new PluginError(
          branchProbe.errorCode || 'REPO_PROBE_FAILED',
          branchProbe.probeError || t(`探测 GitHub 仓库 ${fullRepo} 失败，已中止初始化。`, `Failed to probe GitHub repo '${fullRepo}'; aborting init.`),
          { repo: fullRepo, branch: branchProbe.branch, ...(branchProbe.branches ? { branches: branchProbe.branches } : {}) },
        );
      }
      actualBranch = branchProbe.branch || actualBranch;
      emptyRepoConfirmed = Boolean(branchProbe.emptyRepoConfirmed);
      repoStableId = branchProbe.repoStableId || '';
      preflightDcCheck = branchProbe.templateRes;
    } else if (checkRes.status === 404) {
      const uRes = await githubApi('GET', '/user', preflightApiOpts);
      if (uRes.status !== 200 || !uRes.data?.login) {
        throw new PluginError('GITHUB_AUTH_FAILED', t(`无法验证 GitHub 身份（HTTP ${uRes.status}）。请先登录 gh CLI 或保存备用 PAT。`, `Failed to authenticate with GitHub (HTTP ${uRes.status}).`));
      }
      ghAuthLogin = String(uRes.data.login).trim();
      if (expectedAccountLogin && ghAuthLogin.toLowerCase() !== expectedAccountLogin.toLowerCase()) {
        throw new PluginError(
          'GITHUB_ACCOUNT_MISMATCH',
          t(`安全拦截：当前 GitHub 账号 (${ghAuthLogin}) 与预期账号 (${expectedAccountLogin}) 不一致。`, `GitHub authenticated account '${ghAuthLogin}' does not match expected '${expectedAccountLogin}'.`),
        );
      }
      emptyRepoConfirmed = true;
    } else {
      throw new PluginError('GITHUB_API_ERROR', t(`检查 GitHub 仓库 ${fullRepo} 失败（HTTP ${checkRes.status}）。`, `Failed to inspect GitHub repo ${fullRepo} (HTTP ${checkRes.status}).`));
    }

    const willCreateGhRepo = checkRes.status === 404;
    const explicitGhAllowArchiveOnExisting = Boolean(!willCreateGhRepo && (params.allowArchiveKeyInit === true || params.force === true));

    // P0-1: Inside real repo lock, ALWAYS verify existingProfile.repoStableId against live private repo (independent of activeJournal / global vs isolated)!
    const existingBoundGhStableId = String(lockedExistingGhProfile?.repoStableId || existingProfile?.repoStableId || '').trim();
    const existingBoundGhTemplateSha = String(lockedExistingGhProfile?.lastTemplateSha || existingProfile?.lastTemplateSha || '').trim().toLowerCase();
    if (existingBoundGhStableId) {
      if (willCreateGhRepo || !repoStableId || repoStableId !== existingBoundGhStableId) {
        throw new PluginError(
          'REPO_STABLE_ID_MISMATCH',
          t(
            `安全拦截：已有 GitHub 档案「${profileId}」绑定的原仓库 ${fullRepo} 稳定 ID 核验失败（期望 ${existingBoundGhStableId}，实时 ${willCreateGhRepo ? 'HTTP 404 已消失' : (repoStableId || '<missing>')}），已中止初始化（0 写模板、0 密钥同步、0 自动换绑）。`,
            `SECURITY REFUSAL: Existing GitHub profile '${profileId}' bound repo '${fullRepo}' failed repoStableId verification (expected '${existingBoundGhStableId}', live '${willCreateGhRepo ? 'HTTP 404 vanished' : (repoStableId || '<missing>')}'); refusing re-init with 0 writes and 0 secret syncs.`,
          ),
          {
            backend: 'github',
            profileId,
            repo: fullRepo,
            expectedRepoStableId: existingBoundGhStableId,
            liveRepoStableId: repoStableId || '',
          },
        );
      }
    }
    // Round 7 P1-1 & Round 8 P1: Decouple GitHub bound template verification from steps.bootstrapped / devcontainerWritten / recovery short-circuits!
    // ALWAYS verify bound lastTemplateSha BEFORE ensureIsolatedScopeReady, tryAlreadyCompletedSameOpShortCircuit, tryIdempotentMarkReadyOnly, or any write!
    const verifyBoundGithubTemplateReadOnly = async (boundSha, expectedId, allowEmptyInitOpId = '') => {
      if (!boundSha) return;
      if (!preflightDcCheck && !willCreateGhRepo) {
        preflightDcCheck = await githubApi('GET', `${contentPath}?ref=${encodeURIComponent(actualBranch)}`, preflightApiOpts);
      }
      const dcVerifyRes = preflightDcCheck || { status: 404, data: null };
      const dcOk200 = dcVerifyRes.status === 200 && !dcVerifyRes.truncated;
      const remoteDcSha = dcOk200 ? computeTemplateShaDigest(dcVerifyRes.data) : '';
      if (willCreateGhRepo || !dcOk200 || !remoteDcSha || remoteDcSha !== boundSha) {
        const frozenPersisted = await persistProfileTemplateDriftFreeze(profileId, 'REPO_TEMPLATE_DRIFT', {
          expectedRepo: fullRepo,
          expectedRepoStableId: expectedId || repoStableId,
          expectedBranch: actualBranch,
          expectedLastTemplateSha: boundSha,
          ...(allowEmptyInitOpId ? { allowEmptyKvTemplateShaForInitOpId: allowEmptyInitOpId } : {}),
        }).catch(() => false);
        throw new PluginError(
          'REPO_TEMPLATE_DRIFT',
          t(
            `安全拦截：已有 GitHub 档案「${profileId}」绑定的模板 .devcontainer/devcontainer.json 已缺失或 SHA 漂移（期望 ${boundSha}，实际 ${willCreateGhRepo || dcVerifyRes.status === 404 ? 'HTTP 404 已删除' : (remoteDcSha || `HTTP ${dcVerifyRes.status}`)}），${frozenPersisted ? '已冻结档案' : '条件冻结未命中'}并拒绝覆写或恢复短路（0 PUT、0 密钥同步）。`,
            `SECURITY REFUSAL: Bound .devcontainer/devcontainer.json for profile '${profileId}' vanished or drifted (expected '${boundSha}', got '${willCreateGhRepo || dcVerifyRes.status === 404 ? 'HTTP 404 missing' : (remoteDcSha || `HTTP ${dcVerifyRes.status}`)}'); ${frozenPersisted ? 'profile frozen' : 'conditional freeze skipped'} and default template rewrite/resume refused (0 PUTs, 0 secret syncs).`,
          ),
          { backend: 'github', repo: fullRepo, branch: actualBranch, templateDriftFrozen: Boolean(frozenPersisted) },
        );
      }
    };
    await verifyBoundGithubTemplateReadOnly(existingBoundGhTemplateSha, existingBoundGhStableId);

    // Provision or resume isolated Vault scope + journal (NEVER treat willCreateGhRepo as already created!)
    const scopeInit = await ensureIsolatedScopeReady({
      repoStableId,
      repoExistsNow: !willCreateGhRepo,
      runnerRepoCreateState: willCreateGhRepo ? 'pending_create' : 'not_needed',
      remoteSideEffectOccurred: false,
      createdRunnerRepo: false,
      allowArchiveKeyInit: explicitGhAllowArchiveOnExisting,
      targetBranch: actualBranch,
      emptyRepoConfirmed,
      secretsRepo: '',
      secretsBranch: '',
      secretsFile: '',
    });

    // If an active resumed journal recorded a runnerTemplateSha (e.g. steps.bootstrapped===true before KV commit), verify it too!
    const journalBoundGhTemplateSha = String(activeJournal?.runnerTemplateSha || activeJournal?.bootstrapTemplateSha || '').trim().toLowerCase();
    if (journalBoundGhTemplateSha && journalBoundGhTemplateSha !== existingBoundGhTemplateSha) {
      await verifyBoundGithubTemplateReadOnly(
        journalBoundGhTemplateSha,
        existingBoundGhStableId || String(activeJournal?.repoStableId || '').trim(),
        String(activeJournal?.lastCompletedInitOpId || activeJournal?.initOpId || initOpId || '').trim(),
      );
    }

    // Round 10 P1: Belt-and-suspenders guard on activeJournal BEFORE any template GET SHA backfill or retry PUT!
    if (activeJournal?.devcontainerWriteReconcileRequired === true) {
      throw new PluginError(
        'DEVCONTAINER_RECONCILE_REQUIRED',
        t(
          `安全拦截：隔离域「${vaultScope}」存在未对账的 .devcontainer/devcontainer.json 写入记录（devcontainerWriteReconcileRequired=true），禁止普通续作回填未知 SHA 或重发 PUT，请先完成显式对账。`,
          `SECURITY REFUSAL: Isolated scope '${vaultScope}' has devcontainerWriteReconcileRequired=true; refusing GET SHA backfill or retry PUT until explicitly reconciled.`,
        ),
        { backend: 'github', profileId, repo: fullRepo, vaultScope, reconcileRequired: true },
      );
    }

    const alreadyCompletedGhDone = await tryAlreadyCompletedSameOpShortCircuit(scopeInit.initState, activeJournal);
    if (alreadyCompletedGhDone) return alreadyCompletedGhDone;

    // Guard BEFORE ready short-circuit & BEFORE any remote create/write:
    // Reject vanished bound repo (404), 200 missing valid scalar repoStableId, stableId drift, or attempted_unknown!
    const ghHadBoundRepo = Boolean(
      activeJournal?.repoStableId ||
        activeJournal?.steps?.runnerRepo === true ||
        activeJournal?.runnerRepoCreateState === 'confirmed_created',
    );
    if (ghHadBoundRepo && willCreateGhRepo) {
      throw new PluginError(
        'BOUND_REPO_VANISHED',
        t(
          `已绑定的 GitHub 原仓库 ${fullRepo}（ID=${activeJournal?.repoStableId || 'unknown'}）已消失（HTTP 404），拒绝重建新仓或沿用旧状态标 ready。`,
          `Bound GitHub repo '${fullRepo}' (id=${activeJournal?.repoStableId || 'unknown'}) vanished (HTTP 404); refusing recreate or ready short-circuit.`,
        ),
      );
    }
    if (activeJournal?.runnerRepoCreateState === 'attempted_unknown' && !willCreateGhRepo) {
      throw new PluginError(
        'REPO_CREATE_OUTCOME_UNKNOWN',
        t(
          `前次创建 GitHub 私有仓 ${fullRepo} 结果未知（attempted_unknown），拒绝授予归档写权限。`,
          `Prior creation of GitHub repo '${fullRepo}' ended in 'attempted_unknown'; refusing archive write authority.`,
        ),
      );
    }
    if (activeJournal?.repoStableId && !willCreateGhRepo && !repoStableId) {
      throw new PluginError(
        'REPO_IDENTITY_UNVERIFIED',
        t(
          `GitHub 仓库 ${fullRepo} 返回 200 但缺少有效标量稳定 ID（预期 ${activeJournal.repoStableId}），拒绝续作或标 ready。`,
          `GitHub repo '${fullRepo}' returned 200 without a valid scalar repoStableId (expected '${activeJournal.repoStableId}'); refusing resume.`,
        ),
      );
    }
    if (activeJournal?.repoStableId && !willCreateGhRepo && repoStableId !== activeJournal.repoStableId) {
      throw new PluginError(
        'REPO_STABLE_ID_MISMATCH',
        t(
          `GitHub 仓库 ${fullRepo} 的稳定 ID 已变更（预期 ${activeJournal.repoStableId}，实际 ${repoStableId}），拒绝续作。`,
          `GitHub repo '${fullRepo}' stable ID changed (expected '${activeJournal.repoStableId}', got '${repoStableId}'); refusing resume.`,
        ),
      );
    }

    const idempotentDone = await tryIdempotentMarkReadyOnly(scopeInit.resumed);
    if (idempotentDone) return idempotentDone;

    let effectiveGhCreated = activeJournal ? Boolean(activeJournal.createdRunnerRepo) : false;
    // P0-6: NEVER auto-write CLOUDDIVE_ARCHIVE_KEY on GitHub!
    let effectiveGhAllowArchive = false;
    let gitignoreStatus = String(activeJournal?.gitignoreStatus || '');

    if (checkRes.status === 404) {
      if (bootstrapCoord || intentBootstrapCoord) {
        await advanceBootstrapCoords({ postSent: true, stage: 'creating_github_repo', repo: fullRepo, vaultMode, vaultScope });
      }
      remoteSideEffectOccurred = true;
      if (isIsolated) {
        await patchJournal({
          runnerRepoCreateState: 'attempted_unknown',
          remoteSideEffectOccurred: true,
          createdRunnerRepo: false,
          allowArchiveKeyInit: false,
        });
      }
      assertWithinDeadline(deadline, 'create_github_repo');
      const createPath = ghAuthLogin.toLowerCase() === owner.toLowerCase() ? '/user/repos' : `/orgs/${ownerQ}/repos`;
      const cRes = await githubApi('POST', createPath, {
        body: {
          name: repoLeaf,
          private: true,
          auto_init: true,
          description: `CloudDive isolated private desktop (${profileId})`,
        },
        callId,
        timeoutMs: capTimeoutByDeadline(30000, deadline),
        vaultScope: effectiveScope,
        initLease: isIsolated ? getLeaseFields() : null,
      });
      if (![200, 201].includes(cRes.status)) {
        throw new PluginError(
          'GITHUB_CREATE_REPO_FAILED',
          t(`创建 GitHub 私有仓 ${fullRepo} 失败（HTTP ${cRes.status}）。请确认具备 repo 与 codespace 权限。`, `Failed to create private GitHub repo ${fullRepo} (HTTP ${cRes.status}).`),
        );
      }
      const verifiedGh = await verifyCreatedPrivateRepoIdentity({
        backend: 'github',
        fullRepo,
        createRes: cRes,
        probeFn: (slug) => probeGithubPrivateRepo(slug, { callId, vaultScope: effectiveScope }),
      });
      effectiveGhCreated = true;
      effectiveGhAllowArchive = false;
      actualBranch = String(verifiedGh.defaultBranch || actualBranch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH;
      repoStableId = verifiedGh.repoStableId || repoStableId;
      if (bootstrapCoord) {
        await advanceBootstrapCoords({ stage: 'github_repo_created', repoStableId, branch: actualBranch });
      }
      await patchJournal({
        runnerRepoCreateState: 'confirmed_created',
        remoteSideEffectOccurred: true,
        createdRunnerRepo: true,
        allowArchiveKeyInit: false,
        targetBranch: actualBranch,
        ...(repoStableId ? { repoStableId } : {}),
        steps: { runnerRepo: true },
      });
    } else if (isIsolated && !activeJournal?.steps?.runnerRepo) {
      await patchJournal({
        ...(repoStableId ? { repoStableId } : {}),
        steps: { runnerRepo: true },
      });
    }

    // Write or update .gitignore (newly created repo only) & .devcontainer/devcontainer.json via GitHub Contents API
    let devcontainerWritten = Boolean(activeJournal?.steps?.bootstrapped);
    let ghBoundTemplateSha = String(existingBoundGhTemplateSha || activeJournal?.runnerTemplateSha || activeJournal?.bootstrapTemplateSha || '').trim().toLowerCase();
    if (!activeJournal?.steps?.bootstrapped) {
      const dcCheck = preflightDcCheck || (await githubApi('GET', `${contentPath}?ref=${encodeURIComponent(actualBranch)}`, { callId, vaultScope: effectiveScope }));

      if (createOnlyNewRepo) {
        const giCheck = await githubApi('GET', `${gitignorePath}?ref=${encodeURIComponent(actualBranch)}`, { callId, vaultScope: effectiveScope });
        if (giCheck.status === 200 || dcCheck.status === 200) {
          throw new PluginError(
            'UNEXPECTED_EXISTING_TEMPLATE',
            t(
              `安全拦截：新建 GitHub 仓库 ${fullRepo} 分支 ${actualBranch} 意外已存在 ${giCheck.status === 200 ? '.gitignore' : '.devcontainer/devcontainer.json'}，已中止初始化（0 覆盖、0 写密钥）。`,
              `SECURITY REFUSAL: Newly created GitHub repo '${fullRepo}' (${actualBranch}) unexpectedly already has ${giCheck.status === 200 ? '.gitignore' : '.devcontainer/devcontainer.json'}; aborting with 0 writes.`,
            ),
            { backend: 'github', repo: fullRepo, branch: actualBranch },
          );
        }
        if (giCheck.status !== 404) {
          throw new PluginError('REPO_PROBE_FAILED', t(`检查新建 GitHub 仓库 .gitignore 失败（HTTP ${giCheck.status}）。`, `Failed to check .gitignore in new GitHub repo (HTTP ${giCheck.status}).`));
        }
        if (dcCheck.status !== 404) {
          throw new PluginError('REPO_PROBE_FAILED', t(`检查新建 GitHub 仓库 devcontainer.json 失败（HTTP ${dcCheck.status}）。`, `Failed to check devcontainer.json in new GitHub repo (HTTP ${dcCheck.status}).`));
        }
        // Write root-anchored .gitignore ONLY on exact 404 with NO sha; on 409/422 re-read and NEVER overwrite!
        assertWithinDeadline(deadline, 'github_put_gitignore');
        const giPut = await githubApi('PUT', gitignorePath, {
          body: {
            message: 'chore: add root-anchored .gitignore for CloudDive',
            content: utf8ToBase64('/.clouddive/\n'),
            branch: actualBranch,
          },
          callId,
          timeoutMs: capTimeoutByDeadline(20000, deadline),
          vaultScope: effectiveScope,
          initLease: isIsolated ? getLeaseFields() : null,
        });
        if ([200, 201].includes(giPut.status)) {
          gitignoreStatus = 'created';
        } else if ([409, 422].includes(giPut.status)) {
          const giRe = await githubApi('GET', `${gitignorePath}?ref=${encodeURIComponent(actualBranch)}`, { callId, vaultScope: effectiveScope });
          if (giRe.status === 200) {
            gitignoreStatus = 'conflict_preserved';
          } else {
            throw new PluginError('GITIGNORE_WRITE_FAILED', t(`写入 .gitignore 发生冲突且重读失败（HTTP ${giPut.status}/${giRe.status}）。`, `Failed writing .gitignore (HTTP ${giPut.status}/${giRe.status}).`));
          }
        } else {
          throw new PluginError('GITIGNORE_WRITE_FAILED', t(`写入 .gitignore 失败（HTTP ${giPut.status}）。`, `Failed to write .gitignore (HTTP ${giPut.status}).`));
        }
      }

      let ghWrittenTemplateSha = '';
      if (dcCheck.status === 404) {
        const devText = renderDefaultDevcontainerJson({ port: DEFAULT_PORT, stateTag: DEFAULT_STATE_TAG, resolution });
        const putPayload = {
          message: 'chore: bootstrap CloudDive .devcontainer/devcontainer.json',
          content: utf8ToBase64(devText),
          branch: actualBranch,
        };
        const attempts = effectiveGhCreated ? 3 : 1;
        let lastStatus = 0;
        for (let i = 0; i < attempts; i += 1) {
          assertWithinDeadline(deadline, 'github_put_devcontainer');
          remoteSideEffectOccurred = true;
          if (bootstrapCoord || intentBootstrapCoord) {
            await advanceBootstrapCoords({
              postSent: true,
              stage: 'putting_github_devcontainer',
              repo: fullRepo,
              branch: actualBranch,
              ...(repoStableId ? { repoStableId } : {}),
              vaultMode,
              vaultScope,
            });
          }
          // Round 10 P1: Persist devcontainerWriteReconcileRequired=true BEFORE issuing PUT so crash/timeout/missing-SHA
          // NEVER allows a subsequent normal resume to backfill an arbitrary GET 200 SHA or re-issue PUT!
          if (isIsolated) {
            await patchJournal({ devcontainerWriteReconcileRequired: true });
          }
          let pRes;
          try {
            pRes = await githubApi('PUT', contentPath, {
              body: putPayload,
              callId,
              timeoutMs: capTimeoutByDeadline(20000, deadline),
              vaultScope: effectiveScope,
              initLease: isIsolated ? getLeaseFields() : null,
            });
          } catch (putErr) {
            // Round 11 P1-1: Network timeout / disconnect / unknown transport error -> STOP IMMEDIATELY (0 retry PUTs!),
            // keep BOTH journal devcontainerWriteReconcileRequired=true AND _bootstrapPending stage='devcontainer_reconcile_required'!
            if (bootstrapCoord || intentBootstrapCoord) {
              await advanceBootstrapCoords({
                postSent: true,
                reconcileRequired: true,
                stage: 'devcontainer_reconcile_required',
                repo: fullRepo,
                branch: actualBranch,
                ...(repoStableId ? { repoStableId } : {}),
                vaultMode,
                vaultScope,
              }).catch(() => {});
            }
            if (isIsolated) {
              await patchJournal({ devcontainerWriteReconcileRequired: true }).catch(() => {});
            }
            throw putErr;
          }
          lastStatus = pRes.status;
          if ([200, 201].includes(pRes.status)) {
            // Round 9 P1 & Round 10 P1: Strictly require !pRes.truncated AND exact 40/64-char hex content.sha on PUT 200/201!
            // If missing, invalid, or truncated: persist reconcile_required in BOTH journal & _bootstrapPending,
            // throw DEVCONTAINER_SHA_MISSING immediately (0 retry PUTs, 0 steps.bootstrapped, 0 secret syncs, 0 profile commit)!
            const rawPutSha = !pRes.truncated && typeof pRes.data?.content?.sha === 'string'
              ? pRes.data.content.sha.trim().toLowerCase()
              : '';
            if (!rawPutSha || !EXACT_GIT_HEX_SHA_RE.test(rawPutSha)) {
              if (bootstrapCoord || intentBootstrapCoord) {
                await advanceBootstrapCoords({
                  postSent: true,
                  reconcileRequired: true,
                  stage: 'devcontainer_reconcile_required',
                  repo: fullRepo,
                  branch: actualBranch,
                  ...(repoStableId ? { repoStableId } : {}),
                  vaultMode,
                  vaultScope,
                }).catch(() => {});
              }
              if (isIsolated) {
                await patchJournal({ devcontainerWriteReconcileRequired: true }).catch(() => {});
              }
              throw new PluginError(
                'DEVCONTAINER_SHA_MISSING',
                t(
                  `安全拦截：写入 .devcontainer/devcontainer.json 返回 HTTP ${pRes.status}，但回执缺失合法 40/64 位十六进制 content.sha（truncated=${String(Boolean(pRes.truncated))}），无法锚定模板基线，已保留未决并中止初始化（0 密钥同步、0 建档、0 重试 PUT），请核对远端仓库后对账。`,
                  `SECURITY REFUSAL: PUT .devcontainer/devcontainer.json returned HTTP ${pRes.status} without a valid 40/64-hex content.sha (truncated=${String(Boolean(pRes.truncated))}); leaving init pending and aborting (0 secret syncs, 0 profile commits, 0 retry PUTs) for reconciliation.`,
                ),
                { backend: 'github', repo: fullRepo, branch: actualBranch, status: pRes.status, truncated: Boolean(pRes.truncated), reconcileRequired: true },
              );
            }
            devcontainerWritten = true;
            ghWrittenTemplateSha = rawPutSha;
            ghBoundTemplateSha = rawPutSha;
            break;
          }
          if (createOnlyNewRepo && [409, 422].includes(pRes.status)) {
            const dcRe = await githubApi('GET', `${contentPath}?ref=${encodeURIComponent(actualBranch)}`, { callId, vaultScope: effectiveScope });
            if (dcRe.status === 200) {
              throw new PluginError(
                'UNEXPECTED_EXISTING_TEMPLATE',
                t(`安全拦截：写入 .devcontainer/devcontainer.json 时发现远端并发已存在该文件，拒绝覆写。`, `Refusing to overwrite concurrently created .devcontainer/devcontainer.json.`),
              );
            }
          }
          // Round 11 P1-1: ONLY retry on exact GitHub propagation 404/409/422 where GitHub definitively rejected the write!
          // On ANY unknown-outcome / 5xx (500/502/503/504) or any other non-2xx status: STOP IMMEDIATELY (0 retry PUTs!),
          // preserve BOTH journal devcontainerWriteReconcileRequired=true AND _bootstrapPending stage='devcontainer_reconcile_required'!
          if ([404, 409, 422].includes(pRes.status)) {
            if (i + 1 < attempts) {
              await sleep(800);
              continue;
            }
            throw new PluginError('DEVCONTAINER_WRITE_FAILED', t(`写入 .devcontainer/devcontainer.json 失败（HTTP ${lastStatus}）。`, `Failed to write .devcontainer/devcontainer.json (HTTP ${lastStatus}).`));
          }
          if (bootstrapCoord || intentBootstrapCoord) {
            await advanceBootstrapCoords({
              postSent: true,
              reconcileRequired: true,
              stage: 'devcontainer_reconcile_required',
              repo: fullRepo,
              branch: actualBranch,
              ...(repoStableId ? { repoStableId } : {}),
              vaultMode,
              vaultScope,
            }).catch(() => {});
          }
          if (isIsolated) {
            await patchJournal({ devcontainerWriteReconcileRequired: true }).catch(() => {});
          }
          throw new PluginError(
            'DEVCONTAINER_RECONCILE_REQUIRED',
            t(
              `安全拦截：写入 .devcontainer/devcontainer.json 返回结果未知状态（HTTP ${lastStatus}），已立即中止（0 重试 PUT）并保留未核销对账状态，请先核验远端模板后再继续。`,
              `SECURITY REFUSAL: PUT .devcontainer/devcontainer.json returned unknown-outcome HTTP ${lastStatus}; stopped immediately (0 retry PUTs) with devcontainer_reconcile_required persisted.`,
            ),
            { backend: 'github', repo: fullRepo, branch: actualBranch, status: lastStatus, reconcileRequired: true },
          );
        }
        if (!devcontainerWritten) {
          throw new PluginError('DEVCONTAINER_WRITE_FAILED', t(`写入 .devcontainer/devcontainer.json 失败（HTTP ${lastStatus}）。`, `Failed to write .devcontainer/devcontainer.json (HTTP ${lastStatus}).`));
        }
      } else if (dcCheck.status === 200) {
        // P0-2: Existing .devcontainer/devcontainer.json MUST be preserved intact with 0 PUTs inside opInitRepo (use explicit opUpdateSpec instead)!
        devcontainerWritten = false;
        const existingDcSha = !dcCheck.truncated ? computeTemplateShaDigest(dcCheck.data) : '';
        if (existingDcSha) {
          ghWrittenTemplateSha = existingDcSha;
          ghBoundTemplateSha = existingDcSha;
        }
      } else {
        throw new PluginError(
          'REPO_PROBE_FAILED',
          t(
            `探测 GitHub 仓库 ${fullRepo} 模板（.devcontainer/devcontainer.json）失败（HTTP ${dcCheck.status}），为防止覆写已有仓库密钥已中止初始化。`,
            `Failed to probe .devcontainer/devcontainer.json in '${fullRepo}' (HTTP ${dcCheck.status}); aborting init before writing tokens.`,
          ),
          { repo: fullRepo, status: dcCheck.status },
        );
      }
      // Round 12 P1-2: Persist verified template SHA into isolated Vault journal FIRST!
      // Only advance KV _bootstrapPending stage to 'github_devcontainer_verified' AFTER patchJournal succeeds,
      // so any vault/update_init_journal failure leaves KV in 'putting_github_devcontainer' -> releasePendingCoord preserves 'devcontainer_reconcile_required'!
      if (isIsolated) {
        await patchJournal({
          devcontainerWriteReconcileRequired: false,
          ...(gitignoreStatus ? { gitignoreStatus } : {}),
          ...(ghWrittenTemplateSha ? { runnerTemplateSha: ghWrittenTemplateSha } : {}),
          steps: { bootstrapped: true },
        });
      }
      if (devcontainerWritten && (bootstrapCoord || intentBootstrapCoord)) {
        await advanceBootstrapCoords({ stage: 'github_devcontainer_verified' });
      }
    }

    const finalGhTemplateSha = EXACT_GIT_HEX_SHA_RE.test(ghBoundTemplateSha) ? ghBoundTemplateSha : '';
    const ghSecretsUrl = `https://github.com/${fullRepo}/settings/secrets/codespaces`;

    // Auto-bootstrap GitHub new repo: decide boundary BEFORE the first gh secret set!
    // ZERO automatic gh secret set calls; atomically commit profile WITH pendingSecretsSync & lastTemplateSha in ONE KV transaction!
    if (deferGithubSecretsToPending) {
      assertWithinDeadline(deadline, 'github_defer_pending_commit');
      const pendingPayload = {
        required: true,
        pendingOpId: generateCoordOpId('pend'),
        pendingGeneration: 1,
        repoStableId,
        credentialSource: vaultMode === 'isolated' ? 'isolated-vault' : 'global-vault',
        vaultScope,
        secretsUrl: ghSecretsUrl,
        items: { apiToken: 'pending', archiveKey: 'pending' },
        updatedAt: Date.now(),
      };
      const entry = {
        id: profileId,
        label: String(params.label || profileId).trim() || profileId,
        backend: 'github',
        repo: fullRepo,
        branch: actualBranch,
        port: DEFAULT_PORT,
        stateTag: DEFAULT_STATE_TAG,
        cpus,
        resolution,
        machine: String(params.machine || '').trim(),
        location: String(params.location || '').trim(),
        vaultMode,
        vaultScope,
        vaultProviderMode,
        ...(repoStableId ? { repoStableId } : {}),
        ...(finalGhTemplateSha ? { lastTemplateSha: finalGhTemplateSha } : {}),
        secretBindingVerified: false,
        secretBindingUnverified: false,
        templateDriftFrozen: false,
        pendingSecretsSync: pendingPayload,
        ...(gitignoreStatus ? { gitignoreStatus } : {}),
        ...(initOpId ? { initOpId } : {}),
        ...(validatedAiOverride ? { aiOverride: validatedAiOverride } : {}),
        workdirBinding: String(params.workdirBinding || '').trim(),
        sessionBinding: String(params.sessionBinding || '').trim(),
        taskKindBinding: String(params.taskKindBinding || '').trim(),
      };
      let nextDefault = profileId;
      await runTrackedKvCommit((latestCfg) => {
        assertNoBootstrapConflictOnCfg(latestCfg, repoCoordKey, {
          ownOpId: bootstrapCoord?.opId || '',
          ownGeneration: bootstrapCoord?.generation || 0,
        });
        const latestPrev = (Array.isArray(latestCfg.profiles) ? latestCfg.profiles : []).find((p) => p.id === profileId);
        assertInitProfileRepoNotConflicting(latestPrev);
        if (isIsolated) assertVaultScopeNotInUse(latestCfg, vaultScope, profileId);
        const nextProfiles = Array.isArray(latestCfg.profiles) ? [...latestCfg.profiles] : [];
        const idx = nextProfiles.findIndex((p) => p.id === profileId);
        if (idx >= 0) nextProfiles[idx] = { ...nextProfiles[idx], ...entry };
        else nextProfiles.push(entry);
        nextDefault = setDefault || !latestCfg.defaultProfileId ? profileId : latestCfg.defaultProfileId;
        return {
          ...latestCfg,
          default_backend: setDefault ? 'github' : latestCfg.default_backend,
          defaultProfileId: nextDefault,
          profiles: nextProfiles,
        };
      });
      if (isIsolated && initOpId) {
        await patchJournal({ steps: { secretsManualRequired: true, kvCommitted: true } });
        const readyRes = await cindy.node.request({
          method: 'vault/mark_scope_ready',
          params: {
            scope: vaultScope,
            ownerProfileId: profileId,
            initOpId,
            generation: initGeneration,
            leaseToken: initLeaseToken,
            kvInitOpId: initOpId,
          },
          timeoutMs: 15000,
        });
        if (!readyRes?.ok) {
          throw new PluginError(
            readyRes?.errorCode || 'VAULT_MARK_READY_FAILED',
            readyRes?.message || t(`标记隔离 Vault 域「${vaultScope}」为 ready 失败。`, `Failed to mark isolated Vault scope '${vaultScope}' ready.`),
          );
        }
        initLeaseActive = false;
      }
      bc?.postMessage({ type: 'settings-changed' });
      return {
        ok: true,
        backend: 'github',
        profileId,
        repo: fullRepo,
        repoStableId,
        ...(finalGhTemplateSha ? { templateSha: finalGhTemplateSha } : {}),
        branch: actualBranch,
        repoCreated: effectiveGhCreated,
        devcontainerWritten,
        ...(gitignoreStatus ? { gitignoreStatus } : {}),
        secretsSynced: false,
        needsManualSecrets: true,
        secretsStatus: 'pending_manual_sync',
        pendingSecretsSync: pendingPayload,
        touchedArchiveKey: false,
        secretsUrl: ghSecretsUrl,
        cpus,
        resolution,
        vaultMode,
        vaultScope,
        vaultProviderMode,
        ...(initOpId ? { initOpId } : {}),
        defaultProfileId: nextDefault,
      };
    }

    // P0-6: GitHub CLOUDDIVE_ARCHIVE_KEY is NEVER auto-written via non-atomic `gh secret set`!
    // Only CLOUDDIVE_API_TOKEN may be synced via `gh`, while CLOUDDIVE_ARCHIVE_KEY is ALWAYS manual on new GitHub repos!
    const protectGhExistingArchiveKey = true;
    let secretsSync = {
      synced: Boolean(activeJournal?.steps?.secretsSynced),
      apiTokenSynced: Boolean(activeJournal?.steps?.secretsSynced),
      archiveKeySynced: false,
      status: activeJournal?.steps?.secretsManualRequired ? 'manual_sync_required' : (activeJournal?.steps?.secretsSynced ? 'synced' : 'unverified'),
      needsManualSecrets: Boolean(activeJournal?.steps?.secretsManualRequired || effectiveGhCreated),
      touchedArchiveKey: false,
      secretsUrl: ghSecretsUrl,
      items: {
        apiToken: activeJournal?.steps?.secretsSynced ? 'synced' : 'pending',
        archiveKey: effectiveGhCreated ? 'pending' : 'manual_required',
      },
      reason: '',
    };

    if (!activeJournal?.steps?.secretsSynced && !activeJournal?.steps?.secretsManualRequired) {
      assertWithinDeadline(deadline, 'github_prepare_init_secrets');
      if (isIsolated) {
        const prepRes = await cindy.node.request({
          method: 'vault/prepare_init_secrets',
          params: {
            scope: vaultScope,
            initOpId,
            generation: initGeneration,
            leaseToken: initLeaseToken,
            ...(userApiToken ? { userApiToken } : {}),
          },
          timeoutMs: capTimeoutByDeadline(25000, deadline),
        });
        if (!prepRes?.ok) {
          throw new PluginError(
            prepRes?.errorCode || 'VAULT_PREPARE_SECRETS_FAILED',
            prepRes?.message || t('准备并核验本地初始化密钥失败。', 'Failed to prepare and verify local init secrets.'),
          );
        }
        remoteSecretsAttempted = true;
        if (prepRes.result?.journal) activeJournal = prepRes.result.journal;
      } else {
        remoteSecretsAttempted = true;
      }

      if (
        isIsolated &&
        scopeInit.resumed &&
        (activeJournal?.remoteSecretsSyncUnknown || (activeJournal?.remoteSecretsAttempted && !activeJournal?.steps?.secretsSynced))
      ) {
        const listRes = await githubApi('GET', `/repos/${ownerQ}/${nameQ}/codespaces/secrets`, { callId, vaultScope: effectiveScope });
        if (listRes.status !== 200 || !Array.isArray(listRes.data?.secrets)) {
          throw new PluginError(
            'REMOTE_SECRETS_RECONCILE_FAILED',
            t(
              `续作前只读核对 GitHub Codespaces Secrets 列表失败（HTTP ${listRes.status}），拒绝盲目覆写或报成功。`,
              `Read-only reconciliation of GitHub Codespaces secrets failed (HTTP ${listRes.status}); refusing blind overwrite.`,
            ),
          );
        }
        const existingNames = new Set(listRes.data.secrets.map((s) => String(s?.name || '').trim()));
        if (!effectiveGhCreated && existingNames.has('CLOUDDIVE_API_TOKEN')) {
          throw new PluginError(
            'REMOTE_SECRETS_CONFLICT',
            t(
              `已有仓库 ${fullRepo} 远端已存在 CLOUDDIVE_API_TOKEN 且前次同步结果未知，拒绝盲目覆写。`,
              `Existing repo '${fullRepo}' already has CLOUDDIVE_API_TOKEN with unknown prior sync state; refusing blind overwrite.`,
            ),
          );
        }
      }

      // Round 7 P0-1: Compute effectiveSyncGhStableId AFTER 201 creation (NEVER reuse stale pre-create snapshot!),
      // preferring locked existing profile's bound ID, else verified fresh repoStableId; refuse if empty!
      const effectiveSyncGhStableId = String(existingBoundGhStableId || repoStableId || '').trim();
      if (!effectiveSyncGhStableId) {
        throw new PluginError(
          'REPO_STABLE_ID_MISSING',
          t(
            `安全拦截：GitHub 仓库 ${fullRepo} 缺少非空稳定 ID（repoStableId），拒绝向 Worker 发起密钥同步。`,
            `SECURITY REFUSAL: GitHub repo '${fullRepo}' lacks a non-empty repoStableId; refusing to call github/sync_secrets.`,
          ),
          { backend: 'github', repo: fullRepo },
        );
      }
      assertWithinDeadline(deadline, 'github_sync_secrets');
      if (isIsolated) {
        await patchJournal({ remoteSecretsSyncUnknown: true });
      }
      // P0-6: NEVER pass allowArchiveKeyWrite: true to github/sync_secrets!
      const sRes = await cindy.node.request({
        method: 'github/sync_secrets',
        params: {
          repo: fullRepo,
          apiTokenOnly: true,
          forbidArchiveKeyWrite: true,
          ...(expectedAccountLogin ? { expectedAccountLogin } : {}),
          expectedRepoStableId: effectiveSyncGhStableId,
          ...(effectiveScope ? { vaultScope: effectiveScope, autoGenerateSecrets: false, ...getLeaseFields() } : {}),
        },
        timeoutMs: capTimeoutByDeadline(75000, deadline),
      });

      if (sRes?.ok && sRes.result) {
        if (sRes.result.status === 'retryable_sync_failed' || (sRes.result.ok === false && sRes.result.status !== 'manual_sync_required')) {
          throw new PluginError(
            'GITHUB_SECRETS_SYNC_FAILED',
            sRes.result.reason || t('同步 GitHub Codespaces 密钥失败（可重试），已中止初始化。', 'Failed to sync GitHub Codespaces secrets (retryable).'),
            { secretsSync: sRes.result },
          );
        }
        secretsSync = sRes.result;
        if (isIsolated) {
          if (effectiveGhCreated || secretsSync.status === 'manual_sync_required' || (!secretsSync.synced && secretsSync.needsManualSecrets)) {
            await patchJournal({ remoteSecretsSyncUnknown: false, steps: { secretsManualRequired: true } });
          } else {
            await patchJournal({ remoteSecretsSyncUnknown: false, steps: { secretsSynced: true } });
          }
        }
      } else if (sRes?.errorCode === 'GH_NOT_INSTALLED') {
        secretsSync = {
          synced: false,
          apiTokenSynced: false,
          archiveKeySynced: false,
          status: 'manual_sync_required',
          needsManualSecrets: true,
          touchedArchiveKey: false,
          secretsUrl: ghSecretsUrl,
          items: { apiToken: 'pending', archiveKey: 'pending' },
          reason: sRes?.message || 'gh CLI not installed',
        };
        if (isIsolated) {
          await patchJournal({ remoteSecretsSyncUnknown: false, steps: { secretsManualRequired: true } });
        }
      } else {
        throw new PluginError(
          sRes?.errorCode || 'GITHUB_SECRETS_SYNC_FAILED',
          sRes?.message || t('同步 GitHub Codespaces 密钥失败。', 'Failed to sync GitHub Codespaces secrets.'),
          { result: sRes?.result || null },
        );
      }
    }

    const mappedMachine = (await resolveGithubMachineForCpus(fullRepo, cpus, { location: params.location || '', callId, vaultScope: effectiveScope })).machine;
    if (isIsolated && validatedAiOverride?.mode === 'isolated-custom' && initAiOverrideApiKey) {
      await saveChatApiKeyWithFence({
        scope: vaultScope,
        apiKey: initAiOverrideApiKey,
        provider: validatedAiOverride.provider || '',
        baseUrl: validatedAiOverride.baseUrl || '',
        leaseFields: getLeaseFields(),
        expectedEntryClearSeq: getAiKeyPushGate(cfg, vaultScope).clearSeq,
      });
    }

    // P0-6: On any newly created GitHub repo, CLOUDDIVE_ARCHIVE_KEY is NEVER auto-written -> MUST commit pendingSecretsSync!
    const ghPendingManual = Boolean(effectiveGhCreated || secretsSync.synced !== true || secretsSync.needsManualSecrets);
    const ghPendingPayload = ghPendingManual
      ? {
          required: true,
          pendingOpId: generateCoordOpId('pend'),
          pendingGeneration: 1,
          repoStableId,
          credentialSource: vaultMode === 'isolated' ? 'isolated-vault' : 'global-vault',
          vaultScope,
          secretsUrl: secretsSync.secretsUrl || ghSecretsUrl,
          items: {
            apiToken: secretsSync?.items?.apiToken || (secretsSync.apiTokenSynced || secretsSync.synced ? 'synced' : 'pending'),
            archiveKey: 'pending',
          },
          updatedAt: Date.now(),
        }
      : null;

    const entry = {
      id: profileId,
      label: String(params.label || profileId).trim() || profileId,
      backend: 'github',
      repo: fullRepo,
      branch: actualBranch,
      port: DEFAULT_PORT,
      stateTag: DEFAULT_STATE_TAG,
      cpus,
      resolution,
      machine: String(params.machine || '').trim(),
      location: String(params.location || '').trim(),
      vaultMode,
      vaultScope,
      vaultProviderMode,
      ...(repoStableId ? { repoStableId } : {}),
      ...(finalGhTemplateSha ? { lastTemplateSha: finalGhTemplateSha } : {}),
      secretBindingVerified: !ghPendingManual,
      secretBindingUnverified: false,
      templateDriftFrozen: false,
      ...(ghPendingPayload ? { pendingSecretsSync: ghPendingPayload } : {}),
      ...(gitignoreStatus ? { gitignoreStatus } : {}),
      ...(initOpId ? { initOpId } : {}),
      ...(validatedAiOverride ? { aiOverride: validatedAiOverride } : {}),
      workdirBinding: String(params.workdirBinding || '').trim(),
      sessionBinding: String(params.sessionBinding || '').trim(),
      taskKindBinding: String(params.taskKindBinding || '').trim(),
    };
    let nextDefault = profileId;
    await runTrackedKvCommit((latestCfg) => {
      assertNoBootstrapConflictOnCfg(latestCfg, repoCoordKey, {
        ownOpId: bootstrapCoord?.opId || '',
        ownGeneration: bootstrapCoord?.generation || 0,
      });
      const latestPrev = (Array.isArray(latestCfg.profiles) ? latestCfg.profiles : []).find((p) => p.id === profileId);
      assertInitProfileRepoNotConflicting(latestPrev);
      if (isIsolated) assertVaultScopeNotInUse(latestCfg, vaultScope, profileId);
      const nextProfiles = Array.isArray(latestCfg.profiles) ? [...latestCfg.profiles] : [];
      const idx = nextProfiles.findIndex((p) => p.id === profileId);
      if (idx >= 0) nextProfiles[idx] = { ...nextProfiles[idx], ...entry };
      else nextProfiles.push(entry);
      nextDefault = setDefault || !latestCfg.defaultProfileId ? profileId : latestCfg.defaultProfileId;
      return {
        ...latestCfg,
        default_backend: setDefault ? 'github' : latestCfg.default_backend,
        defaultProfileId: nextDefault,
        profiles: nextProfiles,
      };
    });

    if (isIsolated && initOpId) {
      await patchJournal({ steps: { kvCommitted: true } });
      const readyRes = await cindy.node.request({
        method: 'vault/mark_scope_ready',
        params: {
          scope: vaultScope,
          ownerProfileId: profileId,
          initOpId,
          generation: initGeneration,
          leaseToken: initLeaseToken,
          kvInitOpId: initOpId,
        },
        timeoutMs: 15000,
      });
      if (!readyRes?.ok) {
        throw new PluginError(
          readyRes?.errorCode || 'VAULT_MARK_READY_FAILED',
          readyRes?.message || t(`标记隔离 Vault 域「${vaultScope}」为 ready 失败。`, `Failed to mark isolated Vault scope '${vaultScope}' ready.`),
        );
      }
      initLeaseActive = false;
    }

    bc?.postMessage({ type: 'settings-changed' });

    return {
      ok: true,
      backend: 'github',
      profileId,
      repo: fullRepo,
      repoStableId,
      branch: actualBranch,
      repoCreated: effectiveGhCreated,
      devcontainerWritten,
      ...(gitignoreStatus ? { gitignoreStatus } : {}),
      secretsSynced: Boolean(secretsSync.synced === true),
      needsManualSecrets: ghPendingManual,
      secretsStatus: ghPendingManual ? 'pending_manual_sync' : (secretsSync.synced ? 'synced' : 'unverified'),
      ...(ghPendingPayload ? { pendingSecretsSync: ghPendingPayload } : {}),
      touchedArchiveKey: !protectGhExistingArchiveKey && Boolean(secretsSync.touchedArchiveKey),
      secretsUrl: secretsSync.secretsUrl,
      secretsSyncReason: secretsSync.reason || '',
      cpus,
      mappedMachine,
      resolution,
      vaultMode,
      vaultScope,
      vaultProviderMode,
      ...(initOpId ? { initOpId } : {}),
      defaultProfileId: nextDefault,
    };
  } catch (err) {
    if (ownsBootstrapCoord && bootstrapCoord && !bootstrapCommitted) {
      await releasePendingCoord(bootstrapCoord, { markReconcileIfPostSent: true, reason: err?.code || 'init_failed' }).catch(() => {});
    }
    const timedOut = isRpcTimeoutError(err);
    // On outer RPC timeout: DO NOT clear local activeInitOps placeholder and DO NOT force-release lease!
    // Mark lease draining on disk so once activeOps drains to 0, an independent VM on the same host
    // can safely perform an atomic generation-bump handover (invalidating the old leaseToken)!
    if (isIsolated && initLeaseActive && initOpId && timedOut) {
      myActiveOpRecord.status = 'draining';
      keepDrainingOnExit = true;
      await cindy.node
        .request({
          method: 'vault/mark_init_lease_draining',
          params: {
            scope: vaultScope,
            initOpId,
            generation: initGeneration,
            leaseToken: initLeaseToken,
          },
          timeoutMs: 5000,
        })
        .catch(() => {});
      throw err;
    }
    // Strictly verify rollback RPC receipt (NEVER silently swallow rollback errors!);
    // NEVER roll back after remoteSideEffectOccurred / remoteSecretsAttempted / externalSecretsWritten!
    if (
      isIsolated &&
      createdIsolatedScopeInThisCall &&
      !remoteSideEffectOccurred &&
      !remoteSecretsAttempted &&
      !externalSecretsWritten &&
      initOpId
    ) {
      createdIsolatedScopeInThisCall = false;
      let rbRes;
      try {
        rbRes = await cindy.node.request({
          method: 'vault/rollback_scope',
          params: {
            scope: vaultScope,
            ownerProfileId: profileId,
            initOpId,
            generation: initGeneration,
            leaseToken: initLeaseToken,
          },
          timeoutMs: 15000,
        });
      } catch (rbErr) {
        initLeaseActive = false;
        const origMsg = err instanceof Error ? err.message : String(err);
        const rbMsg = rbErr instanceof Error ? rbErr.message : String(rbErr);
        throw new PluginError(
          'VAULT_ROLLBACK_FAILED',
          `${origMsg} (rollback failed: ${rbMsg})`,
          { causeCode: err?.code || 'ERROR', rollbackError: rbMsg },
        );
      }
      if (!rbRes?.ok) {
        const origMsg = err instanceof Error ? err.message : String(err);
        const rbMsg = rbRes?.message || 'Rollback returned ok=false';
        throw new PluginError(
          rbRes?.errorCode || 'VAULT_ROLLBACK_FAILED',
          `${origMsg} (rollback failed: ${rbMsg})`,
          { causeCode: err?.code || 'ERROR', rollbackErrorCode: rbRes?.errorCode || 'VAULT_ROLLBACK_FAILED', rollbackError: rbMsg },
        );
      }
      initLeaseActive = false;
    } else if (isIsolated && initLeaseActive && initOpId) {
      initLeaseActive = false;
      const relRes = await cindy.node
        .request({
          method: 'vault/release_init_lease',
          params: {
            scope: vaultScope,
            initOpId,
            generation: initGeneration,
            leaseToken: initLeaseToken,
          },
          timeoutMs: 10000,
        })
        .catch(() => null);
      if (relRes && !relRes.ok && relRes.errorCode === 'VAULT_LEASE_OPERATION_STILL_ACTIVE') {
        myActiveOpRecord.status = 'draining';
        keepDrainingOnExit = true;
      }
    }
    throw err;
  } finally {
    if (isIsolated && !keepDrainingOnExit && activeInitOps.get(vaultScope) === myActiveOpRecord) {
      activeInitOps.delete(vaultScope);
    }
  }
}

async function opConfirmPendingSecretsSync(cfg, params = {}, { callId } = {}) {
  const pid = String(params.profileId || params.profile || '').trim();
  if (!pid) {
    throw new PluginError('INVALID_ARGS', t('请指定需要核验解除 pendingSecretsSync 的档案 ID。', 'profileId is required.'));
  }
  const confirmTargetRepo = params.confirmTargetRepo === true;
  const confirmApiTokenConfigured = params.confirmApiTokenConfigured === true;
  const confirmArchiveKeyConfigured = params.confirmArchiveKeyConfigured === true;
  if (!confirmTargetRepo || !confirmApiTokenConfigured || !confirmArchiveKeyConfigured) {
    throw new PluginError(
      'MANUAL_SECRETS_CONFIRMATION_REQUIRED',
      t(
        '解除待补齐密钥锁定需同时明确确认目标仓库、CLOUDDIVE_API_TOKEN 与 CLOUDDIVE_ARCHIVE_KEY 均已在目标仓库与本机凭证源正确配置（GitHub API 仅列键名无法证明值一致）。',
        'Unlocking pendingSecretsSync requires explicit confirmation of target repo, CLOUDDIVE_API_TOKEN, and CLOUDDIVE_ARCHIVE_KEY (GitHub API only lists secret names, not values).',
      ),
      { profileId: pid },
    );
  }

  // P1-3: Require ALL 6 caller-supplied rendered-state snapshot fields BEFORE reading KV!
  // NEVER allow omitting snapshot fields and silently reading a recreated profile B as the initial snapshot!
  const pickCallerField = (primaryKey, aliasKey) => {
    const hasP = params[primaryKey] !== undefined && params[primaryKey] !== null && String(params[primaryKey]).trim() !== '';
    const hasA = aliasKey && params[aliasKey] !== undefined && params[aliasKey] !== null && String(params[aliasKey]).trim() !== '';
    if (hasP && hasA && String(params[primaryKey]).trim() !== String(params[aliasKey]).trim()) {
      throw new PluginError(
        'PENDING_CONFIRM_MISMATCH',
        t(`调用方传入的 ${primaryKey} 与 ${aliasKey} 冲突。`, `Conflicting ${primaryKey} and ${aliasKey} values.`),
        { profileId: pid },
      );
    }
    return hasP ? String(params[primaryKey]).trim() : (hasA ? String(params[aliasKey]).trim() : '');
  };
  const callerPendingOpId = pickCallerField('expectedPendingOpId', 'pendingOpId');
  const callerPendingGenRaw = pickCallerField('expectedPendingGeneration', 'pendingGeneration');
  const callerPendingGen = Number(callerPendingGenRaw);
  const callerRepoRaw = pickCallerField('expectedRepo', 'repo');
  const callerStableId = pickCallerField('expectedRepoStableId', 'repoStableId');
  const callerCredSource = pickCallerField('expectedCredentialSource', 'credentialSource');
  const callerVaultScope = pickCallerField('expectedVaultScope', 'vaultScope');

  if (
    !callerPendingOpId ||
    !callerPendingGenRaw ||
    !Number.isSafeInteger(callerPendingGen) ||
    callerPendingGen < 1 ||
    !callerRepoRaw ||
    !callerStableId ||
    !callerCredSource ||
    !callerVaultScope
  ) {
    throw new PluginError(
      'INVALID_ARGS',
      t(
        '核验解锁 pendingSecretsSync 必须提供完整 6 项渲染态快照（expectedPendingOpId / expectedPendingGeneration / expectedRepo / expectedRepoStableId / expectedCredentialSource / expectedVaultScope），缺任一项均拒绝解锁。',
        'Unlocking pendingSecretsSync requires all 6 rendered snapshot fields (expectedPendingOpId, expectedPendingGeneration, expectedRepo, non-empty expectedRepoStableId, expectedCredentialSource, expectedVaultScope).',
      ),
      { profileId: pid },
    );
  }
  const callerRepoNorm = normalizeRepoSlug(callerRepoRaw).toLowerCase();

  const latestBefore = await readKvConfig();
  const prof = (Array.isArray(latestBefore.profiles) ? latestBefore.profiles : []).find((p) => p.id === pid);
  if (!prof) {
    throw new PluginError('PROFILE_NOT_FOUND', t(`未找到档案「${pid}」。`, `Profile '${pid}' not found.`), { profileId: pid });
  }
  const pending = prof.pendingSecretsSync;
  if (!pending || pending.required !== true) {
    return { ok: true, profileId: pid, alreadyUnlocked: true, repo: prof.repo };
  }

  const target = resolveTargetProfile(latestBefore, { profile: pid });
  const vaultScope = getIsolatedVaultScope(target);
  const effectiveVaultScope = vaultScope || DEFAULT_VAULT_SCOPE;
  const credentialSource = vaultScope ? 'isolated-vault' : 'global-vault';

  // P0-8 & P1-3: Snapshot exact fence attributes BEFORE any network I/O and verify against mandatory caller 6-tuple!
  const snapPendingOpId = String(pending.pendingOpId || '').trim();
  const snapPendingGen = Number.isSafeInteger(pending.pendingGeneration) && pending.pendingGeneration >= 1 ? pending.pendingGeneration : 1;
  const snapRepoNorm = normalizeRepoSlug(target.repo).toLowerCase();
  const snapStableId = String(pending.repoStableId || prof.repoStableId || '').trim();
  const snapCredSource = String(pending.credentialSource || credentialSource).trim() || credentialSource;
  const snapVaultScope = String(pending.vaultScope || effectiveVaultScope).trim() || effectiveVaultScope;

  if (!snapStableId) {
    throw new PluginError(
      'REPO_IDENTITY_UNVERIFIED',
      t(`安全拦截：档案「${pid}」缺少非空仓库稳定 ID（repoStableId），拒绝解除待补齐锁定。`, `SECURITY REFUSAL: Profile '${pid}' lacks a non-empty repoStableId; refusing pending unlock.`),
      { profileId: pid, repo: target.repo },
    );
  }
  if (
    snapCredSource !== credentialSource ||
    snapVaultScope !== effectiveVaultScope ||
    callerPendingOpId !== snapPendingOpId ||
    callerPendingGen !== snapPendingGen ||
    callerRepoNorm !== snapRepoNorm ||
    callerStableId !== snapStableId ||
    callerCredSource !== snapCredSource ||
    callerVaultScope !== snapVaultScope
  ) {
    throw new PluginError(
      'PENDING_CONFIRM_MISMATCH',
      t(
        `安全拦截：调用方持有的待补齐解锁 6 元组快照与当前档案「${pid}」不匹配（档案可能已被删建替换或刷新过期），拒绝解锁。`,
        `SECURITY REFUSAL: Caller 6-tuple snapshot does not match current profile '${pid}' (profile may have been replaced); refresh and retry.`,
      ),
      { profileId: pid, repo: target.repo },
    );
  }

  // Element 1: Verify bound actual credential source holds clouddive_api_token
  if (vaultScope) {
    const scRes = await cindy.node.request({ method: 'vault/scope_status', params: { scope: vaultScope }, timeoutMs: 12000 });
    if (!scRes?.ok || !scRes.result?.healthy || !scRes.result?.keys?.clouddive_api_token) {
      throw new PluginError(
        'CREDENTIAL_SOURCE_NOT_BOUND',
        t(`独立 Vault 域「${vaultScope}」缺少健康可用的 clouddive_api_token，拒绝解除待补齐锁定。`, `Isolated Vault scope '${vaultScope}' lacks healthy clouddive_api_token.`),
        { profileId: pid, vaultScope },
      );
    }
  } else {
    const secReady = await readSecretsReadiness();
    if (!secReady.available || !secReady.secrets.clouddive_api_token) {
      throw new PluginError(
        'CREDENTIAL_SOURCE_NOT_BOUND',
        t('全局凭证源缺少已保存的 clouddive_api_token，拒绝解除待补齐锁定。', 'Global credentials vault lacks saved clouddive_api_token.'),
        { profileId: pid },
      );
    }
  }

  // Element 2: Live verifyPrivateRepo + non-empty exact repoStableId continuity check
  const priv = await verifyPrivateRepo(target, callId);
  const verifiedStableId = String(priv.repoStableId || '').trim();
  if (!verifiedStableId || verifiedStableId !== snapStableId) {
    throw new PluginError(
      'REPO_STABLE_ID_MISMATCH',
      t(
        `仓库 ${target.repo} 稳定 ID 核验不匹配（期望 ${snapStableId}，实际 ${verifiedStableId || '<missing>'}），拒绝解除锁定。`,
        `Repo '${target.repo}' stable ID mismatch (expected '${snapStableId}', got '${verifiedStableId || '<missing>'}').`,
      ),
      { profileId: pid, repo: target.repo },
    );
  }

  // Element 3: Platform secrets presence check (both CLOUDDIVE_API_TOKEN & CLOUDDIVE_ARCHIVE_KEY)
  if (target.backend === 'github') {
    const [oEnc, nEnc] = splitGithubRepo(target.repo);
    const listRes = await githubApi('GET', `/repos/${oEnc}/${nEnc}/codespaces/secrets`, { callId, vaultScope });
    if (listRes.status !== 200 || !Array.isArray(listRes.data?.secrets)) {
      throw new PluginError(
        'REMOTE_SECRETS_VERIFY_FAILED',
        t(`无法查询 GitHub Codespaces Secrets 列表（HTTP ${listRes.status}），拒绝解除锁定。`, `Failed to list GitHub Codespaces secrets (HTTP ${listRes.status}).`),
        { profileId: pid, repo: target.repo },
      );
    }
    const names = new Set(listRes.data.secrets.map((s) => String(s?.name || '').trim()));
    if (!names.has('CLOUDDIVE_API_TOKEN') || !names.has('CLOUDDIVE_ARCHIVE_KEY')) {
      throw new PluginError(
        'REMOTE_SECRETS_INCOMPLETE',
        t(
          `仓库 ${target.repo} 的 GitHub Codespaces Secrets 尚未同时包含 CLOUDDIVE_API_TOKEN 与 CLOUDDIVE_ARCHIVE_KEY，拒绝解除锁定。`,
          `GitHub Codespaces secrets for '${target.repo}' must contain both CLOUDDIVE_API_TOKEN and CLOUDDIVE_ARCHIVE_KEY before unlocking.`,
        ),
        {
          profileId: pid,
          repo: target.repo,
          secretsUrl: `https://github.com/${target.repo}/settings/secrets/codespaces`,
        },
      );
    }
  } else {
    const insp = await opInspectExistingRepo(
      latestBefore,
      {
        backend: 'cnb',
        repo: target.repo,
        branch: target.branch,
        secretsRepo: target.secretsRepo,
        secretsFile: target.secretsFile,
        requireExplicitAllowSlug: true,
        verifyAuthenticatedPrivacy: true,
        vaultScope,
      },
      { callId },
    );
    const si = insp.secretsInspect;
    if (insp.secretsInspectError || !si || !si.exists || !si.hasApiToken || !si.hasArchiveKey || !si.repoAllowed) {
      throw new PluginError(
        'REMOTE_SECRETS_INCOMPLETE',
        t(`CNB 远端密钥仓未同时验证通过双密钥与显式 allow_slugs，拒绝解除锁定。`, `CNB remote secrets check failed for '${target.repo}'.`),
        { profileId: pid, repo: target.repo },
      );
    }
  }

  // P0-8: Single atomic KV transaction with FULL generation / opId / repo / non-empty repoStableId / credentialSource / vaultScope fence!
  await mutateKvConfig((latestCfg) => {
    const nextProfiles = Array.isArray(latestCfg.profiles) ? [...latestCfg.profiles] : [];
    const idx = nextProfiles.findIndex((p) => p.id === pid);
    if (idx < 0) {
      throw new PluginError('PROFILE_NOT_FOUND', t(`提交时未找到档案「${pid}」。`, `Profile '${pid}' vanished before commit.`));
    }
    const cur = nextProfiles[idx];
    const curPending = cur.pendingSecretsSync;
    if (!curPending || curPending.required !== true) {
      throw new PluginError(
        'STALE_OPERATION_FENCED',
        t(`提交前检测到档案「${pid}」已被替换或已不再处于原待补齐锁定状态，拒绝覆盖。`, `Profile '${pid}' was replaced or is no longer in matching pendingSecretsSync state before commit.`),
        { profileId: pid },
      );
    }
    const curRepoNorm = cur.repo ? normalizeRepoSlug(cur.repo).toLowerCase() : '';
    const curPendingOpId = String(curPending.pendingOpId || '').trim();
    const curPendingGen = Number.isSafeInteger(curPending.pendingGeneration) && curPending.pendingGeneration >= 1 ? curPending.pendingGeneration : 1;
    const curStableId = String(curPending.repoStableId || cur.repoStableId || '').trim();
    const curVaultScope = cur.vaultMode === 'isolated' && cur.vaultScope ? String(cur.vaultScope).trim() : DEFAULT_VAULT_SCOPE;
    const curCredSource = String(curPending.credentialSource || (cur.vaultMode === 'isolated' ? 'isolated-vault' : 'global-vault')).trim();
    const curPendingVaultScope = String(curPending.vaultScope || curVaultScope).trim();

    if (
      curRepoNorm !== snapRepoNorm ||
      curPendingOpId !== snapPendingOpId ||
      curPendingGen !== snapPendingGen ||
      !curStableId ||
      curStableId !== snapStableId ||
      curStableId !== verifiedStableId ||
      curCredSource !== snapCredSource ||
      curVaultScope !== snapVaultScope ||
      curPendingVaultScope !== snapVaultScope
    ) {
      throw new PluginError(
        'STALE_OPERATION_FENCED',
        t(
          `安全拦截：核验期间档案「${pid}」发生并发变更或删建替换（opId/generation/repo/repoStableId/credentialSource/vaultScope 不一致），已拒绝解除锁定。`,
          `SECURITY REFUSAL: Profile '${pid}' changed or was deleted & recreated during verification (fence mismatch on opId/generation/repo/repoStableId/credentialSource/vaultScope); refusing unlock commit.`,
        ),
        { profileId: pid, repo: target.repo },
      );
    }
    const updated = { ...cur };
    delete updated.pendingSecretsSync;
    updated.repoStableId = verifiedStableId;
    updated.secretBindingVerified = true;
    updated.secretBindingUnverified = false;
    nextProfiles[idx] = sanitizeProfileForKv(updated);
    return { ...latestCfg, profiles: nextProfiles };
  });
  bc?.postMessage({ type: 'settings-changed' });

  return {
    ok: true,
    unlocked: true,
    profileId: pid,
    backend: target.backend,
    repo: target.repo,
    repoStableId: verifiedStableId,
    credentialSource: snapCredSource,
    vaultScope: snapVaultScope,
    pendingOpId: snapPendingOpId,
    pendingGeneration: snapPendingGen,
  };
}

async function opReverifyTemplateDrift(cfg, params = {}, { callId, deadline = 0 } = {}) {
  const pid = String(params?.profileId || params?.profile || '').trim();
  if (!pid) {
    throw new PluginError('INVALID_ARGS', t('缺少 profileId 参数。', 'Missing profileId parameter.'));
  }
  const latestBefore = await readKvConfig();
  const prof = (Array.isArray(latestBefore.profiles) ? latestBefore.profiles : []).find((p) => p.id === pid);
  if (!prof) {
    throw new PluginError('PROFILE_NOT_FOUND', t(`未找到档案「${pid}」。`, `Profile '${pid}' not found.`), { profileId: pid });
  }
  const target = resolveTargetProfile(latestBefore, { profile: pid });
  const vaultScope = getIsolatedVaultScope(target);
  const snapBackend = target.backend === 'github' ? 'github' : 'cnb';
  const snapRepoNorm = target.repo ? normalizeRepoSlug(target.repo).toLowerCase() : '';
  const snapBranch = String(target.branch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH;
  const snapStableId = String(prof.repoStableId || '').trim();
  const snapPrevSha = String(prof.lastTemplateSha || '').trim().toLowerCase();
  const snapVaultScope = vaultScope || DEFAULT_VAULT_SCOPE;

  if (!snapRepoNorm) {
    throw new PluginError('INVALID_PROFILE', t(`档案「${pid}」未绑定仓库，无法重新核验模板。`, `Profile '${pid}' has no bound repo.`));
  }
  if (!snapStableId) {
    throw new PluginError(
      'REPO_IDENTITY_UNVERIFIED',
      t(
        `安全拦截：档案「${pid}」缺少非空仓库稳定 ID（repoStableId），拒绝解除模板漂移冻结。`,
        `SECURITY REFUSAL: Profile '${pid}' lacks a non-empty repoStableId; refusing template drift unfreeze.`,
      ),
      { profileId: pid, repo: target.repo },
    );
  }
  if (params?.expectedRepo && normalizeRepoSlug(params.expectedRepo).toLowerCase() !== snapRepoNorm) {
    throw new PluginError('STALE_OPERATION_FENCED', t('档案绑定仓库已变化，请刷新后重试。', 'Profile repo mismatch; refresh and retry.'));
  }
  if (params?.expectedRepoStableId && String(params.expectedRepoStableId).trim() !== snapStableId) {
    throw new PluginError('STALE_OPERATION_FENCED', t('档案仓库稳定 ID 已变化，请刷新后重试。', 'Profile repoStableId mismatch; refresh and retry.'));
  }
  if (params?.expectedBranch && String(params.expectedBranch).trim() !== snapBranch) {
    throw new PluginError('STALE_OPERATION_FENCED', t('档案绑定分支已变化，请刷新后重试。', 'Profile branch mismatch; refresh and retry.'));
  }

  // 1. Live private-visibility + non-empty exact repoStableId verification
  assertWithinDeadline(deadline, 'reverify_template_privacy');
  const priv = await verifyPrivateRepo(target, callId);
  const verifiedStableId = String(priv?.repoStableId || '').trim();
  if (!verifiedStableId || verifiedStableId !== snapStableId) {
    throw new PluginError(
      'REPO_STABLE_ID_MISMATCH',
      t(
        `仓库 ${target.repo} 稳定 ID 核验不匹配（期望 ${snapStableId}，实际 ${verifiedStableId || '<missing>'}），拒绝解除模板漂移冻结。`,
        `Repo '${target.repo}' stable ID mismatch (expected '${snapStableId}', got '${verifiedStableId || '<missing>'}'); refusing template drift unfreeze.`,
      ),
      { profileId: pid, repo: target.repo },
    );
  }

  // 2. Live template fetch + strict CloudDive template validation on bound branch
  assertWithinDeadline(deadline, 'reverify_template_fetch');
  const tmplRes = snapBackend === 'github'
    ? await githubApi(
        'GET',
        `/repos/${splitGithubRepo(target.repo)[0]}/${splitGithubRepo(target.repo)[1]}/contents/.devcontainer/devcontainer.json?ref=${encodeURIComponent(snapBranch)}`,
        { callId, vaultScope, ...(deadline > 0 ? { timeoutMs: capTimeoutByDeadline(12000, deadline) } : {}) },
      )
    : await cnbApi(
        'GET',
        `/${encodeSlugPath(target.repo)}/-/git/contents/.cnb.yml?ref=${encodeURIComponent(snapBranch)}`,
        { callId, vaultScope, ...(deadline > 0 ? { timeoutMs: capTimeoutByDeadline(12000, deadline) } : {}) },
      );
  const tmplOk =
    tmplRes.status === 200 &&
    !tmplRes.truncated &&
    Boolean(tmplRes.data?.content) &&
    (snapBackend === 'github' || !isCnbBusinessErrorPayload(tmplRes.data));
  if (!tmplOk) {
    throw new PluginError(
      'REPO_TEMPLATE_VERIFY_FAILED',
      t(
        `无法读取仓库 ${target.repo}（分支 ${snapBranch}）启动模板（HTTP ${tmplRes.status}），拒绝解除冻结。`,
        `Failed to fetch template from '${target.repo}' (branch '${snapBranch}', HTTP ${tmplRes.status}); refusing unfreeze.`,
      ),
      { profileId: pid, repo: target.repo, branch: snapBranch, status: tmplRes.status },
    );
  }
  const liveTemplateSha = computeTemplateShaDigest(tmplRes.data);
  if (!liveTemplateSha) {
    throw new PluginError(
      'REPO_TEMPLATE_VERIFY_FAILED',
      t(`仓库 ${target.repo} 模板响应缺少合法 Git blob SHA，拒绝解除冻结。`, `Template response for '${target.repo}' lacked a valid Git blob SHA; refusing unfreeze.`),
      { profileId: pid, repo: target.repo, branch: snapBranch },
    );
  }
  const rawText = String(tmplRes.data.encoding || 'base64').toLowerCase() === 'base64'
    ? base64ToUtf8(tmplRes.data.content)
    : String(tmplRes.data.content);
  const meta = snapBackend === 'github' ? parseDevcontainerMetadata(rawText) : parseCnbYmlMetadata(rawText);
  if (meta.parseError || !meta.isCloudDive || !meta.trustedAutoAttach) {
    throw new PluginError(
      'REPO_TEMPLATE_UNTRUSTED',
      t(
        `安全拦截：仓库 ${target.repo}（分支 ${snapBranch}）远端启动模板未通过标准受信任 CloudDive 模板校验（${meta.untrustedReason || 'untrusted'}），拒绝解除冻结。`,
        `SECURITY REFUSAL: Remote template in '${target.repo}' (branch '${snapBranch}') failed trusted CloudDive template validation (${meta.untrustedReason || 'untrusted'}); refusing unfreeze.`,
      ),
      { profileId: pid, repo: target.repo, branch: snapBranch, reason: meta.untrustedReason || '' },
    );
  }
  const rawBoundSecretsRepo = typeof prof.secretsRepo === 'string' ? prof.secretsRepo.trim() : '';
  const rawBoundSecretsBranch = typeof prof.secretsBranch === 'string' ? prof.secretsBranch.trim() : '';
  const rawBoundSecretsFile = typeof prof.secretsFile === 'string' ? prof.secretsFile.trim() : '';
  const snapSecretsRepoNorm = rawBoundSecretsRepo ? normalizeRepoSlug(rawBoundSecretsRepo).toLowerCase() : '';
  const snapSecretsBranch = rawBoundSecretsBranch;
  const snapSecretsFileNorm = rawBoundSecretsFile.replace(/^\/+/, '').replace(/^\.\//, '');
  if (snapBackend === 'cnb') {
    // P1-2: Historical CNB profile MUST have ALL 3 secrets source fields non-empty (no empty/default self-compare pass)!
    if (!snapSecretsRepoNorm || !snapSecretsBranch || !snapSecretsFileNorm) {
      throw new PluginError(
        'SECRETS_SOURCE_UNBOUND',
        t(
          `安全拦截：CNB 档案「${pid}」缺少完整的历史密钥来源绑定（secretsRepo / secretsBranch / secretsFile 三项均须非空），拒绝直接解冻；请通过「接入已有仓库」重新核验授权与凭证归属。`,
          `SECURITY REFUSAL: CNB profile '${pid}' lacks complete historical secrets source binding (secretsRepo, secretsBranch, and secretsFile must all be non-empty); refusing unfreeze (re-attach required).`,
        ),
        {
          profileId: pid,
          repo: target.repo,
          boundSecretsRepo: rawBoundSecretsRepo,
          boundSecretsBranch: rawBoundSecretsBranch,
          boundSecretsFile: rawBoundSecretsFile,
        },
      );
    }
    const liveSecretsRepoNorm = meta.secretsRepo ? normalizeRepoSlug(meta.secretsRepo).toLowerCase() : '';
    const liveSecretsBranch = String(meta.secretsBranch || '').trim();
    const liveSecretsFileNorm = String(meta.secretsFile || '').trim().replace(/^\/+/, '').replace(/^\.\//, '');
    const repoChanged = !liveSecretsRepoNorm || liveSecretsRepoNorm !== snapSecretsRepoNorm;
    const branchChanged = !liveSecretsBranch || liveSecretsBranch !== snapSecretsBranch;
    const fileChanged = !liveSecretsFileNorm || liveSecretsFileNorm !== snapSecretsFileNorm;
    if (repoChanged || branchChanged || fileChanged) {
      throw new PluginError(
        'SECRETS_SOURCE_CHANGED',
        t(
          `安全拦截：.cnb.yml 引用的密钥来源（${meta.secretsRepo || '<missing>'}:${liveSecretsBranch || '<missing>'}/${meta.secretsFile || '<missing>'}）与档案绑定来源（${rawBoundSecretsRepo}:${snapSecretsBranch}/${snapSecretsFileNorm}）不一致，拒绝直接解冻；请重新核验授权并重新接入。`,
          `SECURITY REFUSAL: .cnb.yml secrets source ('${meta.secretsRepo || '<missing>'}:${liveSecretsBranch || '<missing>'}/${meta.secretsFile || '<missing>'}') differs from bound source ('${rawBoundSecretsRepo}:${snapSecretsBranch}/${snapSecretsFileNorm}'); refusing simple unfreeze (re-attach required).`,
        ),
        {
          profileId: pid,
          repo: target.repo,
          boundSecretsRepo: rawBoundSecretsRepo,
          boundSecretsBranch: snapSecretsBranch,
          boundSecretsFile: snapSecretsFileNorm,
          liveSecretsRepo: meta.secretsRepo || '',
          liveSecretsBranch,
          liveSecretsFile: liveSecretsFileNorm,
        },
      );
    }
  }

  // 3. Atomic conditional KV commit updating lastTemplateSha and clearing templateDriftFrozen
  await mutateKvConfig((latestCfg) => {
    const nextProfiles = Array.isArray(latestCfg.profiles) ? [...latestCfg.profiles] : [];
    const idx = nextProfiles.findIndex((p) => p.id === pid);
    if (idx < 0) {
      throw new PluginError('PROFILE_NOT_FOUND', t(`提交时未找到档案「${pid}」。`, `Profile '${pid}' vanished before commit.`));
    }
    const cur = nextProfiles[idx];
    const curBackend = cur.backend === 'github' ? 'github' : 'cnb';
    const curRepoNorm = cur.repo ? normalizeRepoSlug(cur.repo).toLowerCase() : '';
    const curBranch = String(cur.branch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH;
    const curStableId = String(cur.repoStableId || '').trim();
    const curPrevSha = String(cur.lastTemplateSha || '').trim().toLowerCase();
    const curVaultScope = cur.vaultMode === 'isolated' && cur.vaultScope ? String(cur.vaultScope).trim() : DEFAULT_VAULT_SCOPE;
    const curSecretsRepoNorm = typeof cur.secretsRepo === 'string' && cur.secretsRepo.trim() ? normalizeRepoSlug(cur.secretsRepo.trim()).toLowerCase() : '';
    const curSecretsBranch = typeof cur.secretsBranch === 'string' ? cur.secretsBranch.trim() : '';
    const curSecretsFileNorm = typeof cur.secretsFile === 'string' ? cur.secretsFile.trim().replace(/^\/+/, '').replace(/^\.\//, '') : '';
    if (
      curBackend !== snapBackend ||
      curRepoNorm !== snapRepoNorm ||
      curBranch !== snapBranch ||
      !curStableId ||
      curStableId !== snapStableId ||
      curStableId !== verifiedStableId ||
      curVaultScope !== snapVaultScope ||
      curPrevSha !== snapPrevSha ||
      (snapBackend === 'cnb' && (curSecretsRepoNorm !== snapSecretsRepoNorm || curSecretsBranch !== snapSecretsBranch || curSecretsFileNorm !== snapSecretsFileNorm))
    ) {
      throw new PluginError(
        'STALE_OPERATION_FENCED',
        t(
          `安全拦截：核验期间档案「${pid}」发生并发变更或替换，已拒绝写入新的模板 SHA 并解除冻结。`,
          `SECURITY REFUSAL: Profile '${pid}' changed concurrently during template re-verification; refusing unfreeze commit.`,
        ),
        { profileId: pid, repo: target.repo },
      );
    }
    nextProfiles[idx] = sanitizeProfileForKv({
      ...cur,
      lastTemplateSha: liveTemplateSha,
      templateDriftFrozen: false,
    });
    return { ...latestCfg, profiles: nextProfiles };
  });
  bc?.postMessage({ type: 'settings-changed' });

  return {
    ok: true,
    unfrozen: true,
    profileId: pid,
    backend: snapBackend,
    repo: target.repo,
    branch: snapBranch,
    repoStableId: verifiedStableId,
    lastTemplateSha: liveTemplateSha,
    templateDriftFrozen: false,
  };
}

async function opUpdateSpec(cfg, args = {}, { callId, sessionCtx } = {}) {
  const target = resolveTargetProfile(cfg, args, sessionCtx);
  await assertProfileOutboundAllowed(cfg, target, { callId, verifyPrivacy: true });
  const vaultScope = getIsolatedVaultScope(target);
  const hasCpus = args.cpus !== undefined && args.cpus !== null && args.cpus !== '';
  const hasRes = args.resolution !== undefined && args.resolution !== null && String(args.resolution).trim() !== '';
  const hasMachine = args.machine !== undefined;

  const nextCpus = hasCpus ? normalizeCpus(args.cpus, target.cpus) : target.cpus;
  const nextRes = hasRes ? normalizeResolution(args.resolution) : target.resolutionSpec;
  const nextMachineExplicit = hasMachine ? String(args.machine || '').trim() : target.machineExplicit;

  // Update profile in /kv via serialized incremental merge (never mutates vaultMode / vaultScope)
  let specKvUpdated = false;
  await mutateKvConfig((latestCfg) => {
    const profiles = Array.isArray(latestCfg.profiles) ? [...latestCfg.profiles] : [];
    const pIdx = profiles.findIndex((p) => p.id === target.id);
    if (pIdx < 0) return null;
    profiles[pIdx] = {
      ...profiles[pIdx],
      ...(hasCpus ? { cpus: nextCpus } : {}),
      ...(hasRes ? { resolution: nextRes } : {}),
      ...(hasMachine ? { machine: nextMachineExplicit } : {}),
    };
    specKvUpdated = true;
    return { ...latestCfg, profiles };
  });
  if (specKvUpdated) {
    bc?.postMessage({ type: 'settings-changed' });
  }

  // Inspect running workspace WITHOUT killing it!
  const { running } = await listRunningWorkspaces(target, callId);
  const active = running.length > 0 ? running[0] : null;
  let repoFileUpdated = false;
  let repoChanges = [];
  let repoNote = '';
  let nextTemplateSha = '';
  let liveResized = false;
  let liveResolution = '';
  let mappedMachine = '';

  if (target.backend === 'cnb') {
    if (hasCpus || hasRes) {
      const boundTemplateSha = String(target.lastTemplateSha || '').trim().toLowerCase();
      const patchRes = await cindy.node.request({
        method: 'cnb/patch_spec',
        params: {
          repo: target.repo,
          branch: target.branch,
          ...(hasCpus ? { cpus: nextCpus } : {}),
          ...(hasRes ? { resolution: nextRes } : {}),
          ...(boundTemplateSha ? { expectedTemplateSha: boundTemplateSha } : {}),
          ...(vaultScope ? { vaultScope } : {}),
        },
        timeoutMs: 60000,
      });
      if (!patchRes?.ok) {
        const isDrift =
          patchRes?.errorCode === 'REPO_TEMPLATE_DRIFT' ||
          patchRes?.error?.data?.code === 'REPO_TEMPLATE_DRIFT' ||
          /REPO_TEMPLATE_DRIFT/i.test(String(patchRes?.message || ''));
        if (isDrift) {
          const frozenPersisted = await persistProfileTemplateDriftFreeze(target.id, 'REPO_TEMPLATE_DRIFT', {
            expectedRepo: target.repo,
            expectedRepoStableId: target.repoStableId || '',
            expectedBranch: target.branch,
            expectedLastTemplateSha: boundTemplateSha,
          }).catch(() => false);
          throw new PluginError(
            'REPO_TEMPLATE_DRIFT',
            patchRes?.message || t(`安全拦截：.cnb.yml 远端模板在更新规格前已发生漂移，${frozenPersisted ? `已冻结档案「${target.id}」` : '条件冻结未命中'}并中止写入。`, `SECURITY REFUSAL: .cnb.yml drifted before spec update; ${frozenPersisted ? `profile '${target.id}' frozen` : 'conditional freeze skipped'} and aborted.`),
            { profileId: target.id, repo: target.repo, branch: target.branch, templateDriftFrozen: Boolean(frozenPersisted) },
          );
        }
        throw new PluginError('CNB_PATCH_SPEC_FAILED', patchRes?.message || t('更新 .cnb.yml 规格失败。', 'Failed to patch .cnb.yml spec.'));
      }
      repoFileUpdated = Boolean(patchRes.result?.updated);
      repoChanges = Array.isArray(patchRes.result?.changes) ? patchRes.result.changes : [];
      if (repoFileUpdated) {
        // P0-4, P1-2 & P1-3: ONLY advance lastTemplateSha from this exact commit/push receipt, propagate ALL KV write failures, and ONLY expose nextTemplateSha after KV confirms persistence!
        const pendingCnbSha = computeTemplateShaDigest({ sha: patchRes.result?.templateSha });
        if (pendingCnbSha) {
          const shaAdvanced = await advanceProfileTemplateShaConditionally(target.id, pendingCnbSha, {
            expectedRepo: target.repo,
            expectedRepoStableId: target.repoStableId || '',
            expectedBranch: target.branch,
            expectedLastTemplateSha: boundTemplateSha,
          });
          if (!shaAdvanced) {
            throw new PluginError(
              'TEMPLATE_SHA_KV_CONFLICT',
              t(
                `安全拦截：远端 .cnb.yml 已更新至新 SHA（${pendingCnbSha}），但本地档案「${target.id}」的绑定旧 SHA 或身份在并发期间已变化导致 KV 条件写未命中，请刷新并对账。`,
                `SECURITY REFUSAL: Remote .cnb.yml updated to '${pendingCnbSha}', but conditional KV CAS on profile '${target.id}' missed; refusing ok:true — reconcile required.`,
              ),
              { profileId: target.id, repo: target.repo, branch: target.branch, remoteTemplateSha: pendingCnbSha, kvUpdated: false },
            );
          }
          nextTemplateSha = pendingCnbSha;
        }
      }
    }
  } else {
    mappedMachine = nextMachineExplicit || (await resolveGithubMachineForCpus(target.repo, nextCpus, { location: target.location, callId, vaultScope })).machine;
    if (hasRes) {
      const boundTemplateSha = String(target.lastTemplateSha || '').trim().toLowerCase();
      let pendingGhSha = '';
      try {
        const dcRes = await updateGithubDevcontainerResolution(target.repo, target.branch, nextRes, {
          callId,
          vaultScope,
          ...(boundTemplateSha ? { expectedTemplateSha: boundTemplateSha } : {}),
        });
        repoFileUpdated = Boolean(dcRes.updated);
        if (repoFileUpdated) {
          repoChanges.push('resolution');
          // P0-4 & P1-3: ONLY accept content.sha from this exact PUT receipt!
          pendingGhSha = computeTemplateShaDigest({ sha: dcRes.templateSha });
        }
      } catch (err) {
        if (err instanceof PluginError && err.code === 'REPO_TEMPLATE_DRIFT') {
          const frozenPersisted = await persistProfileTemplateDriftFreeze(target.id, 'REPO_TEMPLATE_DRIFT', {
            expectedRepo: target.repo,
            expectedRepoStableId: target.repoStableId || '',
            expectedBranch: target.branch,
            expectedLastTemplateSha: boundTemplateSha,
          }).catch(() => false);
          err.details = { ...(err.details && typeof err.details === 'object' ? err.details : {}), templateDriftFrozen: Boolean(frozenPersisted) };
          throw err;
        }
        repoNote = err instanceof Error ? err.message : String(err);
      }
      // P1-2 & P1-3: Execute KV CAS strictly OUTSIDE try/catch so KV_WRITE_CONFLICT (409/412) or ANY KV write failure/unknown error is NEVER swallowed into repoNote or reported as ok:true!
      if (repoFileUpdated && pendingGhSha) {
        const shaAdvanced = await advanceProfileTemplateShaConditionally(target.id, pendingGhSha, {
          expectedRepo: target.repo,
          expectedRepoStableId: target.repoStableId || '',
          expectedBranch: target.branch,
          expectedLastTemplateSha: boundTemplateSha,
        });
        if (!shaAdvanced) {
          throw new PluginError(
            'TEMPLATE_SHA_KV_CONFLICT',
            t(
              `安全拦截：远端 .devcontainer/devcontainer.json 已更新至新 SHA（${pendingGhSha}），但本地档案「${target.id}」的绑定旧 SHA 或身份在并发期间已变化导致 KV 条件写未命中，请刷新并对账。`,
              `SECURITY REFUSAL: Remote devcontainer.json updated to '${pendingGhSha}', but conditional KV CAS on profile '${target.id}' missed; refusing ok:true — reconcile required.`,
            ),
            { profileId: target.id, repo: target.repo, branch: target.branch, remoteTemplateSha: pendingGhSha, kvUpdated: false },
          );
        }
        nextTemplateSha = pendingGhSha;
      }
    }
  }

  // If currently running and resolution changed, live-resize immediately under Xtigervnc!
  if (active && active.baseUrl && hasRes) {
    try {
      const hRes = await gatewayApi(active.baseUrl, 'GET', '/health', { timeoutMs: 8000, callId, vaultScope });
      const health = hRes.status === 200 ? hRes.data || {} : {};
      const concreteRes = resolveConcreteResolution(nextRes, active.cpus || nextCpus);
      if (health.resolutionSwitchable && health.resolution !== concreteRes) {
        const sw = await gatewayApi(active.baseUrl, 'POST', '/resolution', {
          body: { resolution: concreteRes },
          timeoutMs: 15000,
          callId,
          vaultScope,
        });
        if (sw.status === 200 && sw.data?.ok) {
          liveResized = true;
          liveResolution = sw.data.resolution || concreteRes;
        }
      }
    } catch {}
  }

  // Compute non-destructive restartRequired when compute spec (CPU/machine) changed while running
  const computeChanged = hasCpus || (target.backend === 'github' && hasMachine);
  const restartRequired = Boolean(active && computeChanged);
  if (restartRequired) {
    restartRequiredProfiles.add(target.id);
  } else if (!active) {
    restartRequiredProfiles.delete(target.id);
  }

  return {
    ok: true,
    profile: target.id,
    backend: target.backend,
    repo: target.repo,
    cpus: nextCpus,
    resolution: nextRes,
    ...(mappedMachine ? { mappedMachine } : {}),
    repoFileUpdated,
    repoChanges,
    ...(nextTemplateSha ? { lastTemplateSha: nextTemplateSha } : {}),
    ...(repoNote ? { repoNote } : {}),
    liveResized,
    ...(liveResolution ? { liveResolution } : {}),
    running: Boolean(active),
    restartRequired,
    ...(active ? { runningWorkspace: { sn: active.sn, baseUrl: active.baseUrl } } : {}),
  };
}

// ---------------------------------------------------------------------------
// Core Operations (v0.6.0 Auto-Bootstrap, Cross-VM Launch Fencing & Fast Path)
// ---------------------------------------------------------------------------

const inFlightUpPromises = new Map();

function buildInFlightUpKey(target) {
  return [
    String(target?.id || ''),
    target?.backend === 'github' ? 'github' : 'cnb',
    normalizeRepoSlug(target?.repo || '').toLowerCase(),
    String(target?.branch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH,
    String(target?.vaultScope || DEFAULT_VAULT_SCOPE).trim() || DEFAULT_VAULT_SCOPE,
  ].join('|');
}

function isGatewayFullyReady(h) {
  return Boolean(
    h &&
      typeof h === 'object' &&
      !Array.isArray(h) &&
      h.ok === true &&
      h.ready === true &&
      h.chrome === true &&
      h.viewer === true &&
      (h.runtime === undefined || h.runtime === true),
  );
}

function assertGatewayStatusIdentity(statusData, expectedSn, expectedRepo, { requireFields = true, checkReady = true } = {}) {
  if (!statusData || typeof statusData !== 'object' || Array.isArray(statusData)) {
    throw new PluginError(
      'GATEWAY_STATUS_UNVERIFIED',
      t('安全拦截：网关 /status 返回内容无效（非 JSON 对象），拒绝签发访问票据。', 'SECURITY REFUSAL: Gateway /status returned a non-object payload; refusing to mint viewer ticket.'),
    );
  }
  if (checkReady && statusData.ready === false) {
    throw new PluginError(
      'GATEWAY_STATUS_UNVERIFIED',
      t('安全拦截：网关 /status 报告 ready=false，拒绝签发访问票据。', 'SECURITY REFUSAL: Gateway /status reported ready=false; refusing to mint viewer ticket.'),
    );
  }
  const gotSn = typeof statusData.sn === 'string' ? statusData.sn.trim() : '';
  if (requireFields && expectedSn && !gotSn) {
    throw new PluginError(
      'GATEWAY_STATUS_UNVERIFIED',
      t(`安全拦截：网关 /status 缺失实例 sn 字段（期望 ${expectedSn}），拒绝签发访问票据。`, `SECURITY REFUSAL: Gateway /status is missing required sn field (expected '${expectedSn}').`),
      { expectedSn },
    );
  }
  if (gotSn && expectedSn && gotSn !== expectedSn) {
    throw new PluginError(
      'GATEWAY_IDENTITY_MISMATCH',
      t(
        `安全拦截：网关 /status 返回的实例 sn (${gotSn}) 与平台核验目标 (${expectedSn}) 不一致，已中止启动。`,
        `SECURITY REFUSAL: Gateway /status returned sn '${gotSn}' which does not match verified platform sn '${expectedSn}'.`,
      ),
      { expectedSn, gotSn },
    );
  }
  const gotRepoRaw = typeof statusData.repo === 'string' ? statusData.repo.trim() : '';
  if (requireFields && expectedRepo && !gotRepoRaw) {
    throw new PluginError(
      'GATEWAY_STATUS_UNVERIFIED',
      t(`安全拦截：网关 /status 缺失仓库 repo 字段（期望 ${expectedRepo}），拒绝签发访问票据。`, `SECURITY REFUSAL: Gateway /status is missing required repo field (expected '${expectedRepo}').`),
      { expectedRepo },
    );
  }
  if (gotRepoRaw && expectedRepo) {
    let gotNorm = '';
    try {
      gotNorm = normalizeRepoSlug(gotRepoRaw).toLowerCase();
    } catch {
      gotNorm = gotRepoRaw.toLowerCase();
    }
    const wantNorm = normalizeRepoSlug(expectedRepo).toLowerCase();
    if (gotNorm !== wantNorm) {
      throw new PluginError(
        'GATEWAY_IDENTITY_MISMATCH',
        t(
          `安全拦截：网关 /status 返回的仓库 (${gotRepoRaw}) 与目标仓库 (${expectedRepo}) 不一致，已中止启动。`,
          `SECURITY REFUSAL: Gateway /status returned repo '${gotRepoRaw}' which does not match target '${expectedRepo}'.`,
        ),
        { expectedRepo, gotRepo: gotRepoRaw },
      );
    }
  }
}

function assertStrictGatewayStatusResponse(sRes, expectedSn, expectedRepo) {
  if (!sRes || sRes.status !== 200 || sRes.truncated) {
    throw new PluginError(
      'GATEWAY_STATUS_UNVERIFIED',
      t(
        `安全拦截：网关 /status 核验失败（HTTP ${sRes?.status || 0}${sRes?.truncated ? ' truncated' : ''}），拒绝签发访问票据。`,
        `SECURITY REFUSAL: Gateway /status verification failed (HTTP ${sRes?.status || 0}${sRes?.truncated ? ' truncated' : ''}); refusing to mint viewer ticket.`,
      ),
      { status: sRes?.status || 0, truncated: Boolean(sRes?.truncated) },
    );
  }
  assertGatewayStatusIdentity(sRes.data, expectedSn, expectedRepo, { requireFields: true });
  return sRes.data;
}

function validateOptionalUpStringArg(val, name, { allowSlashes = false } = {}) {
  if (val === undefined) return '';
  if (typeof val !== 'string') {
    throw new PluginError('INVALID_ARGS', t(`参数 ${name} 必须为字符串。`, `Parameter '${name}' must be a string.`), { argument: name });
  }
  const s = val.trim();
  if (!s) {
    throw new PluginError('INVALID_ARGS', t(`参数 ${name} 不能为空白字符串。`, `Parameter '${name}' must not be blank.`), { argument: name });
  }
  if (/[\x00-\x1f\x7f]/.test(s) || s.includes('..') || s.includes('\\')) {
    throw new PluginError('INVALID_ARGS', t(`参数 ${name} 包含非法字符。`, `Parameter '${name}' contains invalid characters.`), { argument: name });
  }
  if (!allowSlashes && s.includes('/')) {
    throw new PluginError('INVALID_ARGS', t(`参数 ${name} 不允许包含斜杠。`, `Parameter '${name}' must not contain '/'.`), { argument: name });
  }
  return s;
}

function validateUpEntryArgs(args = {}, { allowAutoBootstrap = false } = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new PluginError('INVALID_ARGS', t('参数必须为对象。', 'Arguments must be an object.'));
  }
  // Never allow dangerous escalation flags through public up/autoBootstrap entry points
  for (const forbidden of ['force', 'confirmInitEmpty', 'allowArchiveKeyInit', 'confirmOverwriteGlobalToken']) {
    if (args[forbidden] !== undefined) {
      throw new PluginError(
        'INVALID_ARGS',
        t(`启动入口不允许透传受限参数 ${forbidden}。`, `Launch entry point does not accept privileged parameter '${forbidden}'.`),
        { argument: forbidden },
      );
    }
  }
  const autoBootstrap = parseStrictBoolean(args.autoBootstrap, 'autoBootstrap', allowAutoBootstrap, { errorCode: 'INVALID_ARGS' });
  const createNew = parseStrictBoolean(args.createNew, 'createNew', false, { errorCode: 'INVALID_ARGS' });
  const noTemplateWrite = parseStrictBoolean(args.noTemplateWrite, 'noTemplateWrite', false, { errorCode: 'INVALID_ARGS' });
  const openViewer = args.openViewer === undefined ? undefined : parseStrictBoolean(args.openViewer, 'openViewer', true, { errorCode: 'INVALID_ARGS' });

  const profile = validateOptionalUpStringArg(args.profile, 'profile', { allowSlashes: false });
  const branch = validateOptionalUpStringArg(args.branch, 'branch', { allowSlashes: true });
  const owner = validateOptionalUpStringArg(args.owner, 'owner', { allowSlashes: true }).replace(/^\/+|\/+$/g, '');
  if (args.owner !== undefined && !owner) {
    throw new PluginError('INVALID_ARGS', t('参数 owner 不能为空。', `Parameter 'owner' must not be empty.`), { argument: 'owner' });
  }
  let repo = '';
  if (args.repo !== undefined) {
    if (typeof args.repo !== 'string' || !args.repo.trim()) {
      throw new PluginError('INVALID_ARGS', t('参数 repo 必须为非空仓库路径（owner/repo）。', `Parameter 'repo' must be a non-empty owner/repo slug.`), { argument: 'repo' });
    }
    repo = normalizeRepoSlug(args.repo);
  }
  let backend = '';
  if (args.backend !== undefined) {
    if (typeof args.backend !== 'string' || (args.backend.trim() !== 'cnb' && args.backend.trim() !== 'github')) {
      throw new PluginError('INVALID_ARGS', t(`参数 backend 仅支持 "cnb" 或 "github"。`, `Parameter 'backend' must be 'cnb' or 'github'.`), { argument: 'backend' });
    }
    backend = args.backend.trim();
  }

  if (repo && createNew) {
    throw new PluginError('INVALID_ARGS', t('参数冲突：不能同时传入 repo 与 createNew: true。', 'Conflicting arguments: cannot combine repo with createNew: true.'));
  }
  if (profile && createNew) {
    throw new PluginError('INVALID_ARGS', t('参数冲突：不能同时传入 profile 与 createNew: true。', 'Conflicting arguments: cannot combine profile with createNew: true.'));
  }
  if (args.autoBootstrap === false && createNew) {
    throw new PluginError('INVALID_ARGS', t('参数冲突：autoBootstrap: false 时不能传入 createNew: true。', 'Conflicting arguments: createNew: true requires autoBootstrap enabled.'));
  }
  if (!allowAutoBootstrap && createNew) {
    throw new PluginError('INVALID_ARGS', t('内部调用入口不允许使用 createNew: true。', 'Internal up callers cannot enable createNew: true.'));
  }

  return {
    autoBootstrap: allowAutoBootstrap ? autoBootstrap : false,
    createNew,
    noTemplateWrite,
    openViewer,
    profile,
    repo,
    branch,
    owner,
    backend,
  };
}

async function runZeroProfileAutoBootstrap(cfg, parsedArgs, { callId, waitSeconds = 180, deadline = 0 } = {}) {
  assertWithinDeadline(deadline, 'auto_bootstrap_start');
  const backend = parsedArgs.backend || (cfg.default_backend === 'github' ? 'github' : 'cnb');
  const secReady = await readSecretsReadiness();
  if (!secReady.available) {
    const diag = await buildReadinessDiagnostics(cfg, { backend });
    throw new PluginError(
      'PROFILE_NOT_CONFIGURED',
      t(
        '无法读取凭证存储就绪状态（/secrets 异常或字段不完整），已中止自动引导。请打开 CloudDive 插件设置页核对凭证后重试。',
        'Unable to read credentials readiness (/secrets unavailable or malformed); auto-bootstrap aborted. Open CloudDive Settings to verify credentials.',
      ),
      { backend, nextStep: diag.nextStep },
    );
  }

  const cnbCredsReady = Boolean(secReady.secrets.cnb_token && secReady.secrets.cnb_git_token);
  const ghCredsReady = Boolean(secReady.ghCliAvailable || secReady.secrets.github_token);

  // Strict cross-backend isolation: NEVER silently switch backends when target backend creds are missing!
  if (backend === 'cnb' && !cnbCredsReady) {
    const diag = await buildReadinessDiagnostics(cfg, { backend: 'cnb' });
    const otherHint = ghCredsReady
      ? t('（检测到 GitHub 凭证已就绪；如需改用 GitHub 请显式传 backend="github"，插件不会静默跨平台切换。）', ' (GitHub credentials are ready; pass backend="github" explicitly to use GitHub—never auto-switched.)')
      : '';
    throw new PluginError(
      'PROFILE_NOT_CONFIGURED',
      `${diag.nextStep.summary}${otherHint}`,
      { backend: 'cnb', nextStep: diag.nextStep },
    );
  }
  if (backend === 'github' && !ghCredsReady) {
    const diag = await buildReadinessDiagnostics(cfg, { backend: 'github' });
    const otherHint = cnbCredsReady
      ? t('（检测到 CNB 凭证已就绪；如需改用 CNB 请显式传 backend="cnb"，插件不会静默跨平台切换。）', ' (CNB credentials are ready; pass backend="cnb" explicitly to use CNB—never auto-switched.)')
      : '';
    throw new PluginError(
      'PROFILE_NOT_CONFIGURED',
      `${diag.nextStep.summary}${otherHint}`,
      { backend: 'github', nextStep: diag.nextStep },
    );
  }

  const sendBootProgress = (msg) => {
    sendProgress(callId, 1, 4, msg);
    if (callId) {
      updateCard(
        callId,
        renderProgressCard({
          label: backend === 'github' ? 'GitHub Codespaces' : 'CNB CloudDive',
          repo: parsedArgs.repo || t('自动引导中…', 'Auto-bootstrapping…'),
          backend,
          stageText: msg,
          step: 1,
          totalSteps: 4,
        }),
        135,
      );
    }
  };

  // Branch 1B: explicit args.repo under 0 profiles
  if (parsedArgs.repo) {
    if (backend === 'github') {
      throw new PluginError(
        'EXISTING_REPO_REQUIRES_SECRET_CHOICE',
        t(
          `安全拦截：检测到指定的 GitHub 私有仓 ${parsedArgs.repo}。由于 GitHub Codespaces Secrets 无法回读明文，零档案自动启动不会盲试全局口令或自动轮换密钥；请打开 CloudDive 设置页确认凭据来源后手动接入。`,
          `SECURITY REFUSAL: Existing GitHub repo '${parsedArgs.repo}' requires explicit secret choice in CloudDive Settings; auto-bootstrap never probes with global Bearer or rotates secrets.`,
        ),
        { backend: 'github', repo: parsedArgs.repo, secretsUrl: `https://github.com/${parsedArgs.repo}/settings/secrets/codespaces` },
      );
    }
    sendBootProgress(t(`正在核验 CNB 私有仓 ${parsedArgs.repo} 并无损接入…`, `Verifying CNB private repo ${parsedArgs.repo} for lossless attach…`));
    assertWithinDeadline(deadline, 'auto_attach_explicit_user');
    const uRes = await cnbApi('GET', '/user', { callId, timeoutMs: capTimeoutByDeadline(12000, deadline) });
    if (uRes.status === 401 || uRes.status === 403) {
      throw new PluginError('CNB_AUTH_FAILED', t(`无法验证 CNB 账号身份（HTTP ${uRes.status}），已中止自动接入。`, `Failed to verify CNB account identity (HTTP ${uRes.status}).`));
    }
    const accountLogin =
      uRes.status === 200 && !uRes.truncated && !isCnbBusinessErrorPayload(uRes.data)
        ? String(uRes.data?.username || uRes.data?.login || '').trim()
        : '';
    if (!accountLogin) {
      throw new PluginError(
        'CNB_AUTH_FAILED',
        t(`无法确认 CNB 当前登录账号身份（HTTP ${uRes.status}${uRes.truncated ? ' truncated' : ''}，拒绝接受业务错误体或伪 nickname），已中止自动接入。`, `Failed to strictly verify CNB username/login (HTTP ${uRes.status}); aborting auto-attach.`),
      );
    }
    const coordKey = buildBootstrapCoordKey('cnb', parsedArgs.repo);
    await tryAutoReconcilePendingCoord('_bootstrapPending', coordKey, { callId, deadline }).catch(() => {});
    const coord = await acquirePendingCoord('_bootstrapPending', coordKey, {
      kind: 'auto_attach',
      backend: 'cnb',
      repo: parsedArgs.repo,
      branch: parsedArgs.branch || '',
      stage: 'attaching',
    });
    let attached = null;
    try {
      attached = await opAttachExistingRepo(
        cfg,
        {
          backend: 'cnb',
          repo: parsedArgs.repo,
          branch: parsedArgs.branch || '',
          readOnlyRemote: true,
          expectedAccountLogin: accountLogin,
          _bootstrapCoord: coord,
        },
        { callId, deadline },
      );
    } catch (err) {
      await releasePendingCoord(coord, { markReconcileIfPostSent: true, reason: err?.code || 'attach_failed' }).catch(() => {});
      throw err;
    }
    const freshCfg = await readKvConfig();
    return {
      cfg: freshCfg,
      profileId: attached.profileId,
      branch: attached.branch,
      repoStableId: attached.repoStableId || '',
      templateSha: attached.templateSha || '',
      action: 'attached',
      noTemplateWrite: true,
    };
  }

  // Branch 1A: zero profiles & no args.repo
  let accountLogin = '';
  let owners = [];
  let ownersComplete = false;
  let ownersError = '';

  if (parsedArgs.createNew !== true) {
    sendBootProgress(t(`正在扫描 ${backend.toUpperCase()} 账号下的私有 CloudDive 仓库…`, `Scanning private CloudDive repos on ${backend.toUpperCase()}…`));
    // NEVER pass parsedArgs.owner as a filter to account discovery!
    const disc = await opDiscoverAccountRepos(cfg, { backend, probeAll: true }, { callId, deadline });
    accountLogin = String(disc.account?.login || '').trim();
    if (!accountLogin) {
      throw new PluginError(
        backend === 'github' ? 'GITHUB_AUTH_FAILED' : 'CNB_AUTH_FAILED',
        t(`无法确认当前 ${backend.toUpperCase()} 登录账号身份（account.login 为空），已中止自动引导。`, `Failed to verify authenticated ${backend.toUpperCase()} account login (empty); aborting auto-bootstrap.`),
      );
    }
    owners = Array.isArray(disc.owners) ? disc.owners : [];
    ownersComplete = Boolean(disc.ownersComplete);
    ownersError = String(disc.ownersError || '');

    const trustedList = Array.isArray(disc.trustedCloudDive) ? disc.trustedCloudDive : [];
    const suspectList = Array.isArray(disc.suspectCloudDive) ? disc.suspectCloudDive : [];

    // Hard Gate 1: ANY suspect untrusted CloudDive repo blocks both implicit create and auto-attach!
    if (suspectList.length > 0) {
      const suspectDesc = suspectList.map((r) => `${r.slug} (${r.untrustedReason || 'UNTRUSTED_TEMPLATE'})`).join('; ');
      const trustedDesc = trustedList.length > 0 ? trustedList.map((r) => r.slug).join(', ') : t('无', 'none');
      throw new PluginError(
        'EXISTING_REPO_REQUIRES_MANUAL_CONFIRM',
        t(
          `安全拦截：发现 ${suspectList.length} 个偏离标准模板的疑似 CloudDive 私有仓（${suspectDesc}）；可信仓：${trustedDesc}。已阻断自动接入与隐式建仓，请人工确认后指定 repo 或在插件设置页手动接入。`,
          `SECURITY REFUSAL: Found ${suspectList.length} suspect non-standard CloudDive repo(s) (${suspectDesc}); trusted: ${trustedDesc}. Auto-attach and implicit creation are blocked; confirm manually.`,
        ),
        {
          backend,
          trustedRepos: trustedList.map((r) => ({ slug: r.slug, branch: r.branch })),
          suspectRepos: suspectList.map((r) => ({ slug: r.slug, branch: r.branch, untrustedReason: r.untrustedReason || 'UNTRUSTED_TEMPLATE' })),
          counts: {
            trusted: trustedList.length,
            suspect: suspectList.length,
            unprobed: disc.unprobedCount || 0,
            probeFailed: disc.probeFailedCount || 0,
            unknownVisibility: disc.unknownVisibilityCount || 0,
          },
        },
      );
    }

    // Hard Gate 2: Complete enumeration + complete owners + zero unprobed + zero probeFailed + zero unknownVisibility!
    const discoveryFullyClean = Boolean(
      disc.enumerationComplete === true &&
        disc.ownersComplete !== false &&
        (disc.unprobedCount || 0) === 0 &&
        (disc.probeFailedCount || 0) === 0 &&
        (disc.unknownVisibilityCount || 0) === 0,
    );
    if (!discoveryFullyClean) {
      const counts = {
        totalPrivate: disc.totalPrivate || 0,
        trusted: trustedList.length,
        unprobed: disc.unprobedCount || 0,
        probeFailed: disc.probeFailedCount || 0,
        unknownVisibility: disc.unknownVisibilityCount || 0,
      };
      throw new PluginError(
        'EXISTING_REPO_DISCOVERY_AMBIGUOUS',
        t(
          `仓库发现未完全覆盖（enumerationComplete=${String(disc.enumerationComplete)}，reason=${disc.enumerationReason || 'incomplete'}，未探测=${counts.unprobed}，探测失败=${counts.probeFailed}，可见性未知=${counts.unknownVisibility}），为防误建重复仓已中止隐式创建。可选操作：1) 显式传入已有 repo="owner/name"；2) 稍后重试；3) 明确传 createNew: true 创建全新私有仓。`,
          `Account repo discovery is incomplete (enumerationComplete=${String(disc.enumerationComplete)}, reason=${disc.enumerationReason || 'incomplete'}, unprobed=${counts.unprobed}, probeFailed=${counts.probeFailed}, unknownVisibility=${counts.unknownVisibility}). Refusing implicit creation. Next steps: 1) pass explicit repo="owner/name"; 2) retry; or 3) pass createNew: true to create a fresh private repo.`,
        ),
        {
          backend,
          counts,
          enumerationReason: disc.enumerationReason || 'incomplete',
          candidates: trustedList.map((r) => ({ slug: r.slug, branch: r.branch })),
        },
      );
    }

    // Exactly 1 trusted CloudDive repo
    if (trustedList.length === 1) {
      const only = trustedList[0];
      if (backend === 'github') {
        throw new PluginError(
          'EXISTING_REPO_REQUIRES_SECRET_CHOICE',
          t(
            `检测到已有 GitHub CloudDive 私有仓 ${only.slug}（分支 ${only.branch}）。因 GitHub Codespaces Secrets 不可回读，自动启动不会盲试全局口令或自动轮换密钥；请打开 CloudDive 插件设置页确认凭据来源后手动接入，或显式传 createNew: true 新建独立私有仓。`,
            `Found existing GitHub CloudDive private repo '${only.slug}' (${only.branch}). Auto-bootstrap never probes with global Bearer or rotates secrets; attach manually in CloudDive Settings or pass createNew: true.`,
          ),
          {
            backend: 'github',
            repo: only.slug,
            branch: only.branch,
            candidates: [{ slug: only.slug, branch: only.branch }],
            secretsUrl: `https://github.com/${only.slug}/settings/secrets/codespaces`,
          },
        );
      }
      // P1-3: Fail-Closed when discovered single trusted repo lacks repoStableId or real Git blob templateSha!
      if (!only.repoStableId || !only.templateSha) {
        throw new PluginError(
          'EXISTING_REPO_REQUIRES_MANUAL_CONFIRM',
          t(
            `安全拦截：发现的 CNB 私有仓 ${only.slug} 缺少必需的仓库稳定 ID 或真实模板 blob SHA 证据，拒绝自动接入，请人工核验后手动接入。`,
            `SECURITY REFUSAL: Discovered CNB repo '${only.slug}' is missing repoStableId or real Git blob templateSha; refusing automatic attach.`,
          ),
          { backend: 'cnb', repo: only.slug, branch: only.branch },
        );
      }
      // CNB single trusted repo -> lossless readOnlyRemote adopt-isolated attach!
      sendBootProgress(t(`已识别可信 CNB 私有仓 ${only.slug}，正在无损接入并启动…`, `Found trusted CNB repo ${only.slug}; attaching losslessly…`));
      const coordKey = buildBootstrapCoordKey('cnb', only.slug);
      await tryAutoReconcilePendingCoord('_bootstrapPending', coordKey, { callId, deadline }).catch(() => {});
      const coord = await acquirePendingCoord('_bootstrapPending', coordKey, {
        kind: 'auto_attach',
        backend: 'cnb',
        repo: only.slug,
        branch: only.branch,
        stage: 'attaching',
      });
      let attached = null;
      try {
        attached = await opAttachExistingRepo(
          cfg,
          {
            backend: 'cnb',
            repo: only.slug,
            branch: only.branch,
            readOnlyRemote: true,
            expectedAccountLogin: accountLogin,
            expectedRepoStableId: only.repoStableId,
            expectedBranch: only.branch,
            expectedTemplateSha: only.templateSha,
            _bootstrapCoord: coord,
          },
          { callId, deadline },
        );
      } catch (err) {
        await releasePendingCoord(coord, { markReconcileIfPostSent: true, reason: err?.code || 'attach_failed' }).catch(() => {});
        throw err;
      }
      const freshCfg = await readKvConfig();
      return {
        cfg: freshCfg,
        profileId: attached.profileId,
        branch: attached.branch,
        repoStableId: attached.repoStableId || '',
        templateSha: attached.templateSha || only.templateSha || '',
        action: 'attached',
        noTemplateWrite: true,
      };
    }

    // Multiple trusted CloudDive repos -> require explicit repo choice
    if (trustedList.length >= 2) {
      const cands = trustedList.map((r) => ({ slug: r.slug, branch: r.branch }));
      const listText = cands.map((c) => `${c.slug} (${c.branch})`).join('、');
      throw new PluginError(
        'MULTIPLE_EXISTING_REPOS',
        t(
          `发现 ${cands.length} 个已有可信 CloudDive 私有仓：${listText}。请显式传入 repo="owner/name" 选择要接入的仓库，或传 createNew: true 新建独立私有仓。`,
          `Found ${cands.length} trusted CloudDive private repos: ${cands.map((c) => `${c.slug} (${c.branch})`).join(', ')}. Pass repo="owner/name" to select one, or createNew: true to create a new private repo.`,
        ),
        { backend, candidates: cands },
      );
    }
    // trustedList.length === 0 -> fall through to safe auto-create below!
  } else {
    // Explicit createNew: true -> discover account login & full owner list
    const ownerDisc = await opDiscoverOwner(backend, { callId, deadline });
    owners = Array.isArray(ownerDisc.owners) ? ownerDisc.owners : [];
    ownersComplete = Boolean(ownerDisc.ownersComplete);
    ownersError = String(ownerDisc.ownersError || '');
    if (backend === 'github') {
      accountLogin = String(ownerDisc.login || ownerDisc.suggestedOwner || '').trim();
    } else {
      assertWithinDeadline(deadline, 'cnb_create_new_user_check');
      const uRes = await cnbApi('GET', '/user', { callId, timeoutMs: capTimeoutByDeadline(12000, deadline) });
      if (uRes.status === 401 || uRes.status === 403) {
        throw new PluginError('CNB_AUTH_FAILED', t(`无法验证 CNB 账号身份（HTTP ${uRes.status}）。`, `Failed to verify CNB account identity (HTTP ${uRes.status}).`));
      }
      accountLogin =
        uRes.status === 200 && !uRes.truncated && !isCnbBusinessErrorPayload(uRes.data)
          ? String(uRes.data?.username || uRes.data?.login || '').trim()
          : '';
      if (!accountLogin) {
        throw new PluginError(
          'CNB_AUTH_FAILED',
          t(`无法确认 CNB 当前登录账号身份（HTTP ${uRes.status}${uRes.truncated ? ' truncated' : ''}，拒绝接受业务错误体或伪 nickname）。`, `Failed to strictly verify CNB username/login (HTTP ${uRes.status}).`),
        );
      }
    }
  }

  // Safe auto-create owner resolution
  let chosenOwner = '';
  if (backend === 'cnb') {
    if (!ownersComplete) {
      throw new PluginError(
        'CNB_OWNER_DISCOVERY_FAILED',
        t(
          `查询 CNB 组织列表未完整成功（${ownersError || 'incomplete'}），已拒绝猜测目标组织；请稍后重试或打开插件设置页手动建仓。`,
          `Failed to fully enumerate CNB organizations (${ownersError || 'incomplete'}); refusing to guess target owner.`,
        ),
        { backend: 'cnb', owners, reason: ownersError || 'incomplete' },
      );
    }
    if (owners.length === 0) {
      throw new PluginError(
        'CNB_ORG_REQUIRED',
        t(
          '当前 CNB 账号名下尚未创建任何组织（Group）。请先在 https://cnb.cool 创建一个组织，再重新启动或创建私有云桌面仓。',
          'Your CNB account has no organizations yet. Create an organization at https://cnb.cool first, then retry.',
        ),
        { backend: 'cnb', owners: [] },
      );
    }
    if (parsedArgs.owner) {
      const matched = owners.find((o) => o.toLowerCase() === parsedArgs.owner.toLowerCase());
      if (!matched) {
        throw new PluginError(
          'CNB_OWNER_INVALID',
          t(
            `指定的 CNB 组织「${parsedArgs.owner}」不在当前账号完整组织列表中（可选组织：${owners.join('、')}）。`,
            `Requested CNB owner '${parsedArgs.owner}' is not in your account's organization list (available: ${owners.join(', ')}).`,
          ),
          { backend: 'cnb', owners },
        );
      }
      chosenOwner = matched;
    } else if (owners.length === 1) {
      chosenOwner = owners[0];
    } else {
      throw new PluginError(
        'CNB_OWNER_REQUIRED',
        t(
          `当前 CNB 账号下存在 ${owners.length} 个组织（${owners.join('、')}），请显式传入 owner 参数指定要在哪个组织下创建私有云桌面仓。`,
          `Your CNB account belongs to ${owners.length} organizations (${owners.join(', ')}); pass owner explicitly to choose where to create the new private repo.`,
        ),
        { backend: 'cnb', owners },
      );
    }
  } else {
    // GitHub owner resolution: default strictly to authenticated user login; explicit org must exist in full owners list
    if (!accountLogin) {
      throw new PluginError('GITHUB_AUTH_FAILED', t('无法确认当前 GitHub 登录账号。', 'Unable to verify authenticated GitHub login.'));
    }
    if (parsedArgs.owner) {
      if (parsedArgs.owner.toLowerCase() === accountLogin.toLowerCase()) {
        chosenOwner = accountLogin;
      } else {
        if (!ownersComplete) {
          throw new PluginError(
            'GITHUB_OWNER_DISCOVERY_FAILED',
            t(`无法完整核对 GitHub 组织列表（${ownersError || 'incomplete'}），拒绝向未核实组织 ${parsedArgs.owner} 建仓。`, `Failed to fully list GitHub organizations (${ownersError || 'incomplete'}).`),
            { backend: 'github', owners },
          );
        }
        const matched = owners.find((o) => o.toLowerCase() === parsedArgs.owner.toLowerCase());
        if (!matched) {
          throw new PluginError(
            'GITHUB_OWNER_INVALID',
            t(`指定的 GitHub owner「${parsedArgs.owner}」不在当前账号可用列表内（可选：${owners.join('、')}）。`, `Requested GitHub owner '${parsedArgs.owner}' is not in your accessible owners (${owners.join(', ')}).`),
            { backend: 'github', owners },
          );
        }
        chosenOwner = matched;
      }
    } else {
      chosenOwner = accountLogin;
    }
  }

  // P0-4 & P0-7: Acquire BOTH outer intent lock (`intent:<backend>:<owner>/<baseLeaf>`) AND real repo lock (`<backend>:<chosenRepo>`)!
  // Outer intent lock prevents timed-out POST retry from picking a new suffix;
  // Real repo lock serializes auto-create with concurrent manual opInitRepo/opAttachExistingRepo on the exact same repo!
  const baseLeaf = 'clouddive-desktop';
  const intentCoordKey = buildBootstrapIntentCoordKey(backend, chosenOwner, baseLeaf);
  await tryAutoReconcilePendingCoord('_bootstrapPending', intentCoordKey, { callId, deadline }).catch(() => {});
  const intentCoord = await acquirePendingCoord('_bootstrapPending', intentCoordKey, {
    kind: 'auto_create',
    intent: `${backend}:${chosenOwner}/${baseLeaf}`,
    backend,
    owner: chosenOwner,
    repo: normalizeRepoSlug(`${chosenOwner}/${baseLeaf}`),
    stage: 'probing_repo_name',
  });

  let chosenRepo = normalizeRepoSlug(`${chosenOwner}/${baseLeaf}`);
  let repoCoord = null;
  let activeCandCoord = null;
  let profileId = '';
  const acquireExactCandidateRepoCoord = async (candSlug) => {
    const rKey = buildBootstrapCoordKey(backend, candSlug);
    await tryAutoReconcilePendingCoord('_bootstrapPending', rKey, { callId, deadline }).catch(() => {});
    const acquired = await acquirePendingCoord('_bootstrapPending', rKey, {
      kind: 'auto_create_repo',
      intent: `${backend}:${chosenOwner}/${baseLeaf}`,
      backend,
      owner: chosenOwner,
      repo: candSlug,
      stage: 'probing_repo_name',
    });
    try {
      // P0-4: Immediately re-check latest committed profiles inside the real repo lock!
      const latestLocked = await readKvConfig();
      const lockedProfiles = Array.isArray(latestLocked.profiles) ? latestLocked.profiles : [];
      if (lockedProfiles.length > 0) {
        throw new PluginError(
          'CREATE_NEW_CONFLICT_WITH_EXISTING_PROFILES',
          t(
            `安全拦截：建仓锁内复查发现已有 ${lockedProfiles.length} 个云桌面档案并发提交，已中止自动新建。`,
            `SECURITY REFUSAL: Found ${lockedProfiles.length} concurrently committed profile(s) inside repo lock; aborting auto-create.`,
          ),
          { profileCount: lockedProfiles.length },
        );
      }
      return acquired;
    } catch (err) {
      // P2-1: Self-clean candidate lock immediately if ANY step after acquire (e.g. readKvConfig HTTP 500) throws before handoff!
      await releasePendingCoord(acquired, { markReconcileIfPostSent: false }).catch(() => {});
      throw err;
    }
  };
  try {
    assertWithinDeadline(deadline, 'auto_create_probe_name');
    const pickProbeFn = (slug) =>
      backend === 'github'
        ? probeGithubPrivateRepo(slug, { callId, timeoutMs: capTimeoutByDeadline(12000, deadline) })
        : probeCnbPrivateRepo(slug, { callId, timeoutMs: capTimeoutByDeadline(12000, deadline) });
    repoCoord = await acquireExactCandidateRepoCoord(chosenRepo);
    let preProbe = await pickProbeFn(chosenRepo);
    if (preProbe.exists) {
      await releasePendingCoord(repoCoord, { markReconcileIfPostSent: false }).catch(() => {});
      repoCoord = null;
      let foundFree = false;
      for (let i = 0; i < 3; i += 1) {
        assertWithinDeadline(deadline, 'auto_create_probe_suffix');
        const cand = normalizeRepoSlug(`${chosenOwner}/${baseLeaf}-${safeRandomHex(4)}`);
        activeCandCoord = await acquireExactCandidateRepoCoord(cand);
        const pTry = await pickProbeFn(cand);
        if (!pTry.exists) {
          chosenRepo = cand;
          repoCoord = activeCandCoord;
          activeCandCoord = null;
          foundFree = true;
          break;
        }
        const toRelease = activeCandCoord;
        activeCandCoord = null;
        await releasePendingCoord(toRelease, { markReconcileIfPostSent: false }).catch(() => {});
      }
      if (!foundFree) {
        throw new PluginError(
          'REPO_NAME_ALREADY_EXISTS',
          t(`组织/账号 ${chosenOwner} 下默认云桌面仓名均已被占用，请打开插件设置页自定义仓库名创建。`, `Default repo names under '${chosenOwner}' are all taken; choose a custom name in CloudDive Settings.`),
          { backend, owner: chosenOwner },
        );
      }
    }

    profileId = deriveRepoProfileId(backend, chosenRepo, []);
    await advancePendingCoords([intentCoord, repoCoord], { repo: chosenRepo, profileId, stage: 'preparing' });

    if (backend === 'cnb') {
      sendBootProgress(t(`正在为 ${chosenRepo} 准备独立加密密钥并创建 CNB 私有仓…`, `Preparing isolated encrypted Vault and creating CNB private repo ${chosenRepo}…`));
      const vaultScope = allocateUniqueIsolatedScope(cfg, '', profileId);
      const secretsRepo = normalizeRepoSlug(`${chosenOwner}/secrets`);
      const secretsFile = deriveAntiCollisionCnbSecretsFilename(profileId, chosenRepo);
      assertWithinDeadline(deadline, 'cnb_prepare_isolated_new');
      // Zero PUT /secrets: prepare isolated encrypted Vault scope directly inside Worker using cnb_git_token + randomBytes(32)
      const prepRes = await cindy.node.request({
        method: 'cnb/sync_secrets',
        params: {
          action: 'prepare_isolated_new',
          targetScope: vaultScope,
          ownerProfileId: profileId,
          repo: chosenRepo,
          boundRepo: chosenRepo,
          branch: parsedArgs.branch || DEFAULT_BRANCH,
          targetBranch: parsedArgs.branch || DEFAULT_BRANCH,
          secretsRepo,
          secretsBranch: DEFAULT_BRANCH,
          secretsFile,
          expectedAccountLogin: accountLogin,
          pluginVersion: PLUGIN_VERSION,
        },
        timeoutMs: capTimeoutByDeadline(30000, deadline),
      });
      if (!prepRes?.ok || !prepRes.result?.prepared) {
        throw new PluginError(
          prepRes?.errorCode || 'CNB_PREPARE_ISOLATED_FAILED',
          prepRes?.message || t(`准备 CNB 独立加密 Vault 域失败。`, 'Failed to prepare isolated CNB Vault scope.'),
        );
      }
      const preparedLease = {
        vaultScope: prepRes.result.vaultScope || vaultScope,
        initOpId: prepRes.result.initOpId,
        generation: prepRes.result.generation,
        leaseToken: prepRes.result.leaseToken,
        journal: prepRes.result.journal || null,
      };
      // Fence stale VM immediately before entering opInitRepo / probing or creating remote repos!
      await advancePendingCoords([intentCoord, repoCoord], { stage: 'initializing', vaultMode: 'isolated', vaultScope: preparedLease.vaultScope });

      const initRes = await opInitRepo(
        cfg,
        {
          backend: 'cnb',
          repo: chosenRepo,
          branch: parsedArgs.branch || DEFAULT_BRANCH,
          profileId,
          vaultMode: 'isolated',
          vaultScope: preparedLease.vaultScope,
          secretsRepo,
          secretsFile,
          createOnlyNewRepo: true,
          createOnlySecretsFile: true,
          antiCollisionSecretsFile: true,
          expectedAccountLogin: accountLogin,
          preparedIsolatedLease: preparedLease,
          _bootstrapCoord: repoCoord,
          _intentBootstrapCoord: intentCoord,
        },
        { callId, deadline },
      );

      if (!initRes?.ok || initRes.secretsSynced !== true || initRes.needsManualSecrets === true) {
        throw new PluginError(
          'CNB_AUTO_CREATE_INCOMPLETE',
          t('CNB 新仓自动初始化未完成必需密钥同步，已中止自动开机。', 'CNB auto-create did not verify secrets sync; aborting launch.'),
        );
      }

      const freshCfg = await readKvConfig();
      return {
        cfg: freshCfg,
        profileId: initRes.profileId,
        branch: initRes.branch,
        repoStableId: initRes.repoStableId || '',
        templateSha: initRes.templateSha || '',
        action: 'created',
        noTemplateWrite: true,
      };
    }

    // GitHub safe auto-create: 0 gh secret set calls -> atomic profile + pendingSecretsSync commit -> return SECRETS_SYNC_PENDING!
    sendBootProgress(t(`正在创建 GitHub 私有仓 ${chosenRepo} 并写入启动模板…`, `Creating GitHub private repo ${chosenRepo} and bootstrapping template…`));
    const ghInitRes = await opInitRepo(
      cfg,
      {
        backend: 'github',
        repo: chosenRepo,
        branch: parsedArgs.branch || DEFAULT_BRANCH,
        profileId,
        createOnlyNewRepo: true,
        deferGithubSecretsToPending: true,
        forbidArchiveKeyWrite: true,
        expectedAccountLogin: accountLogin,
        _bootstrapCoord: repoCoord,
        _intentBootstrapCoord: intentCoord,
      },
      { callId, deadline },
    );

    const ghSecretsUrl = ghInitRes?.secretsUrl || `https://github.com/${chosenRepo}/settings/secrets/codespaces`;
    throw new PluginError(
      'SECRETS_SYNC_PENDING',
      t(
        `已创建 GitHub 私有仓 ${chosenRepo} 并完成启动模板写入（档案 ${ghInitRes.profileId} 已保存为待补齐密钥状态，0 自动 gh secret set）。请前往 ${ghSecretsUrl} 配置 CLOUDDIVE_API_TOKEN 与 CLOUDDIVE_ARCHIVE_KEY，并在插件设置页确认本机凭证源后核验解锁即可开机。`,
        `Created GitHub private repo '${chosenRepo}' and bootstrapped template (profile '${ghInitRes.profileId}' saved in pendingSecretsSync with 0 automatic gh secret set). Configure CLOUDDIVE_API_TOKEN and CLOUDDIVE_ARCHIVE_KEY at ${ghSecretsUrl}, then verify & unlock in CloudDive Settings before starting.`,
      ),
      {
        backend: 'github',
        profileId: ghInitRes.profileId,
        repo: chosenRepo,
        branch: ghInitRes.branch,
        secretsUrl: ghSecretsUrl,
        pendingSecretsSync: ghInitRes.pendingSecretsSync,
        gitignoreStatus: ghInitRes.gitignoreStatus || '',
      },
    );
  } catch (err) {
    if (!(err instanceof PluginError && err.code === 'SECRETS_SYNC_PENDING')) {
      if (repoCoord) {
        await releasePendingCoord(repoCoord, { markReconcileIfPostSent: true, reason: err?.code || 'auto_create_failed' }).catch(() => {});
      }
      await releasePendingCoord(intentCoord, { markReconcileIfPostSent: true, reason: err?.code || 'auto_create_failed' }).catch(() => {});
    }
    throw err;
  } finally {
    // P2-1: Always release any untransferred candidate repo lock immediately if probing threw!
    if (activeCandCoord) {
      const leftover = activeCandCoord;
      activeCandCoord = null;
      await releasePendingCoord(leftover, { markReconcileIfPostSent: false }).catch(() => {});
    }
  }
}

async function opUp(cfg, args = {}, { callId, sessionId, sessionCtx, allowAutoBootstrap = false } = {}) {
  const opStartedAt = Date.now();
  const parsedArgs = validateUpEntryArgs(args, { allowAutoBootstrap });
  const waitSec = Math.max(15, Math.min(300, Number(args.waitSeconds) || 180));
  const deadline = opStartedAt + waitSec * 1000;
  // P1-2: NEVER clamp expired deadline (<= 0) up to 1000ms — throw BOOT_TIMEOUT immediately!
  const remainingMs = (capMs = 30000, stage = 'op_up') => {
    const rem = deadline - Date.now();
    if (rem <= 0) {
      throw new PluginError(
        'BOOT_TIMEOUT',
        t(`启动总预算已耗尽（阶段：${stage}），已中止后续远端调用。`, `Operation deadline exceeded (stage: ${stage}).`),
        { stage },
      );
    }
    return Math.max(1, Math.min(capMs, rem));
  };

  let activeCfg = cfg;
  let effectiveArgs = { ...args };
  let autoBootstrapMeta = null;

  // Explicit args.profile ALWAYS goes to resolveTargetProfile first (preserves PROFILE_NOT_FOUND / AMBIGUOUS / TARGET_CONFLICT)
  if (parsedArgs.profile) {
    resolveTargetProfile(activeCfg, effectiveArgs, sessionCtx);
  } else if ((Array.isArray(activeCfg.profiles) ? activeCfg.profiles : []).length > 0 && parsedArgs.createNew === true) {
    throw new PluginError(
      'CREATE_NEW_CONFLICT_WITH_EXISTING_PROFILES',
      t(
        `当前已存在 ${activeCfg.profiles.length} 个云桌面档案，禁止通过 createNew: true 在自动启动中新建或静默打开默认档案；请打开插件设置页新建档案，或不传 createNew 启动已有档案。`,
        `Cannot use createNew: true when ${activeCfg.profiles.length} profile(s) already exist; create additional profiles in CloudDive Settings or omit createNew to launch an existing profile.`,
      ),
      { profileCount: activeCfg.profiles.length },
    );
  } else if ((Array.isArray(activeCfg.profiles) ? activeCfg.profiles : []).length === 0 && parsedArgs.autoBootstrap === true) {
    autoBootstrapMeta = await runZeroProfileAutoBootstrap(activeCfg, parsedArgs, { callId, waitSeconds: waitSec, deadline });
    activeCfg = autoBootstrapMeta.cfg;
    // Re-resolve strictly by exact committed profileId & returned branch (never fall back to ambiguous lookup!)
    effectiveArgs = {
      ...args,
      profile: autoBootstrapMeta.profileId,
      branch: autoBootstrapMeta.branch || args.branch,
    };
    delete effectiveArgs.repo;
    delete effectiveArgs.owner;
    delete effectiveArgs.createNew;
  }

  // Capture startHybridIntentGen from the initial cfg before launch
  const startHybridIntentGen = normalizeNonNegInt(cfg?.hybrid_intent_gen, 0);
  const target = resolveTargetProfile(activeCfg, effectiveArgs, sessionCtx);
  if (autoBootstrapMeta?.repoStableId && target.repoStableId && target.repoStableId !== autoBootstrapMeta.repoStableId) {
    throw new PluginError(
      'REPO_STABLE_ID_MISMATCH',
      t('自动引导提交后重新读取档案时检测到仓库稳定 ID 不一致，已中止启动。', 'Profile repoStableId drifted after auto-bootstrap commit; aborting launch.'),
    );
  }
  const effectiveNoTemplateWrite = Boolean(
    parsedArgs.noTemplateWrite ||
      autoBootstrapMeta?.noTemplateWrite === true ||
      target.autoAttachedLossless === true ||
      target.preserveRemoteTemplates === true,
  );
  const vaultScope = getIsolatedVaultScope(target);
  const shouldOpen = parsedArgs.openViewer !== undefined ? parsedArgs.openViewer : activeCfg.viewer_open_mode !== 'card';

  if (callId) {
    updateCard(
      callId,
      renderProgressCard({
        label: target.label,
        repo: target.repo,
        backend: target.backend,
        stageText: t('正在检查运行中实例与仓库安全属性…', 'Checking running workspace and repository privacy…'),
        step: 1,
        totalSteps: 4,
      }),
      135,
    );
  }
  sendProgress(callId, 1, 4, t('检查云桌面状态…', 'Checking workspace state…'));

  assertWithinDeadline(deadline, 'up_privacy_verify');
  // STRICT SEQUENTIAL ORDER: ALWAYS verify outbound gate + private repo BEFORE listing workspaces (NEVER parallelize!)
  const outboundGate = await assertProfileOutboundAllowed(activeCfg, target, { callId, verifyPrivacy: true });
  if (autoBootstrapMeta?.repoStableId) {
    const liveStableId = String(outboundGate?.privacy?.repoStableId || '').trim();
    if (!liveStableId || liveStableId !== autoBootstrapMeta.repoStableId) {
      throw new PluginError(
        'REPO_STABLE_ID_MISMATCH',
        t(`开机前复核仓库 ${target.repo} 稳定 ID 不一致，已中止启动。`, `Live repoStableId mismatch before launch for '${target.repo}'; aborting.`),
      );
    }
  }
  // P0-6 & P1-3: Re-verify template blob SHA on the bound branch BEFORE launching/connecting on EVERY boot
  // for all profiles carrying persisted lastTemplateSha (or autoAttachedLossless / autoBootstrapMeta)!
  // On ANY mismatch or missing SHA -> durably persist templateDriftFrozen: true BEFORE throwing REPO_TEMPLATE_DRIFT!
  const expectedTemplateSha = String(autoBootstrapMeta?.templateSha || target.lastTemplateSha || '').trim();
  const freezeCond = {
    expectedRepo: target.repo,
    expectedRepoStableId: target.repoStableId || '',
    expectedBranch: target.branch,
    expectedLastTemplateSha: target.lastTemplateSha || '',
  };
  if (target.autoAttachedLossless === true && !expectedTemplateSha) {
    const frozenPersisted = await persistProfileTemplateDriftFreeze(target.id, 'REPO_TEMPLATE_DRIFT', freezeCond).catch(() => false);
    throw new PluginError(
      'REPO_TEMPLATE_DRIFT',
      t(
        `安全拦截：无损接入档案「${target.id}」（${target.repo}）缺少持久化模板 SHA 证明，${frozenPersisted ? '已冻结' : '条件冻结未命中'}并拒绝开机。`,
        `SECURITY REFUSAL: Lossless-attached profile '${target.id}' (${target.repo}) lacks persisted lastTemplateSha; ${frozenPersisted ? 'durably frozen' : 'conditional freeze skipped'}.`,
      ),
      { backend: target.backend, repo: target.repo, branch: target.branch, templateDriftFrozen: Boolean(frozenPersisted) },
    );
  }
  if (expectedTemplateSha) {
    assertWithinDeadline(deadline, 'up_template_sha_reverify');
    const tmplRes = target.backend === 'github'
      ? await githubApi(
          'GET',
          `/repos/${splitGithubRepo(target.repo)[0]}/${splitGithubRepo(target.repo)[1]}/contents/.devcontainer/devcontainer.json?ref=${encodeURIComponent(target.branch)}`,
          { callId, vaultScope, timeoutMs: remainingMs(12000) },
        )
      : await cnbApi(
          'GET',
          `/${encodeSlugPath(target.repo)}/-/git/contents/.cnb.yml?ref=${encodeURIComponent(target.branch)}`,
          { callId, vaultScope, timeoutMs: remainingMs(12000) },
        );
    const tmplOk =
      tmplRes.status === 200 &&
      !tmplRes.truncated &&
      (target.backend === 'github' || !isCnbBusinessErrorPayload(tmplRes.data));
    const liveTemplateSha = tmplOk ? computeTemplateShaDigest(tmplRes.data) : '';
    if (!liveTemplateSha || liveTemplateSha !== expectedTemplateSha) {
      const frozenPersisted = await persistProfileTemplateDriftFreeze(target.id, 'REPO_TEMPLATE_DRIFT', freezeCond).catch(() => false);
      throw new PluginError(
        'REPO_TEMPLATE_DRIFT',
        t(
          `安全拦截：开机前检测到仓库 ${target.repo}（分支 ${target.branch}）模板内容或 blob SHA 发生变更（${frozenPersisted ? `已持久冻结档案「${target.id}」` : '条件冻结未命中'}），已中止启动。`,
          `SECURITY REFUSAL: Template blob SHA drifted for '${target.repo}' (branch '${target.branch}'); ${frozenPersisted ? `profile '${target.id}' durably frozen` : 'conditional freeze skipped'} and launch aborted.`,
        ),
        { backend: target.backend, repo: target.repo, branch: target.branch, templateDriftFrozen: Boolean(frozenPersisted) },
      );
    }
  }

  // Per-target in-process single-flight keyed by (profileId, backend, normalizedRepo, branch, vaultScope):
  // Different profileId/vaultScope NEVER share results; ticket mint & sidebar preview remain per-caller sessionId!
  const flightKey = buildInFlightUpKey(target);
  let sharedFlight = inFlightUpPromises.get(flightKey);
  if (!sharedFlight) {
    const runBootPhase = async () => {
      const {
        running,
        resumableOffline = [],
        conflictedSns = [],
        conflicts = [],
        ownershipInvalidSns = [],
        unknownStatusSns = [],
        unclassifiable = [],
        filtered = false,
        paginationComplete,
        coverageComplete,
        paginationReason,
        paginationError,
        coverageReason,
      } = await listRunningWorkspaces(target, callId, target.backend === 'github' ? { includeAllStatuses: true } : {});

      const assertGithubCodespaceDetailMatches = (detail, expectedSn, targetRepo, targetBranch, { stage = 'detail', requireFields = true } = {}) => {
        if (!detail || typeof detail !== 'object' || Array.isArray(detail)) {
          throw new PluginError(
            'WORKSPACE_OWNERSHIP_MISMATCH',
            t(`Codespace ${expectedSn} 详情响应异常（${stage}），已中止启动。`, `Invalid Codespace detail response for ${expectedSn} (${stage}); aborting.`),
            { sn: expectedSn, stage },
          );
        }
        const gotName = typeof detail.name === 'string' ? detail.name.trim() : '';
        if ((requireFields && gotName !== expectedSn) || (gotName && gotName !== expectedSn)) {
          throw new PluginError(
            'WORKSPACE_OWNERSHIP_MISMATCH',
            t(`Codespace 详情 name 不符（期望 ${expectedSn}，实际 ${gotName || '<empty>'}，阶段 ${stage}），已中止启动。`, `Codespace name mismatch (${stage}: expected '${expectedSn}', got '${gotName}'); aborting.`),
            { sn: expectedSn, gotName, stage },
          );
        }
        const wantRepoLower = String(targetRepo || '').trim().toLowerCase();
        const hasRepoField =
          detail.repository !== undefined &&
          detail.repository !== null &&
          typeof detail.repository === 'object' &&
          !Array.isArray(detail.repository) &&
          typeof detail.repository.full_name === 'string' &&
          detail.repository.full_name.trim().length > 0;
        const gotRepoLower = hasRepoField ? detail.repository.full_name.trim().toLowerCase() : '';
        if (requireFields ? !gotRepoLower || gotRepoLower !== wantRepoLower : gotRepoLower && gotRepoLower !== wantRepoLower) {
          throw new PluginError(
            'WORKSPACE_OWNERSHIP_MISMATCH',
            t(
              `Codespace ${expectedSn} 归属仓库不符或缺失（期望 ${targetRepo}，实际 ${gotRepoLower || '<missing>'}，阶段 ${stage}），已中止启动。`,
              `Codespace ${expectedSn} repository mismatch or missing (${stage}: expected '${targetRepo}', got '${gotRepoLower || '<missing>'}'); aborting.`,
            ),
            { sn: expectedSn, expectedRepo: targetRepo, gotRepo: gotRepoLower, stage },
          );
        }
        const wantBr = String(targetBranch || '').trim();
        if (wantBr) {
          const gotRef = typeof detail.git_status?.ref === 'string' ? detail.git_status.ref.trim() : '';
          if (requireFields ? !gotRef || gotRef !== wantBr : gotRef && gotRef !== wantBr) {
            throw new PluginError(
              'WORKSPACE_OWNERSHIP_MISMATCH',
              t(
                `Codespace ${expectedSn} 目标分支不符或缺失（期望 ${wantBr}，实际 ${gotRef || '<missing>'}，阶段 ${stage}），已中止启动。`,
                `Codespace ${expectedSn} branch mismatch or missing (${stage}: expected '${wantBr}', got '${gotRef || '<missing>'}'); aborting.`,
              ),
              { sn: expectedSn, expectedBranch: wantBr, gotBranch: gotRef, stage },
            );
          }
        }
      };

      let startedNew = false;
      let resumedFromOffline = false;
      let sn = '';
      let baseUrl = '';
      let webideUrl = '';
      let chosenMachine = '';
      let specSyncNote = '';
      let launchCoord = null;
      let launchCompletedCleanly = false;

      // P0-2 (GitHub only): mandatory full-status integrity pre-check BEFORE selecting running, resumableOffline, or cold-creating!
      if (
        target.backend === 'github' &&
        !(coverageComplete === true && !filtered && conflicts.length === 0 && unclassifiable.length === 0)
      ) {
        const detailReason =
          coverageReason ||
          paginationError ||
          paginationReason ||
          (filtered
            ? 'filtered-response'
            : conflicts.length > 0
              ? `conflicted=${conflicts.join(',')}`
              : unclassifiable.length > 0
                ? `unclassifiable=${unclassifiable.join(',')}`
                : 'coverage-incomplete');
        throw new PluginError(
          'WORKSPACE_LIST_INTEGRITY_ERROR',
          t(
            `安全拦截：GitHub 全状态实例清单存在过滤、缺分支、冲突、归属不符或分页异常（${detailReason}），已中止复用/恢复/冷启建机以避免误操作。`,
            `SAFETY REFUSAL: GitHub full-status workspace list failed integrity pre-check (${detailReason}); aborting before selecting running/offline or cold-creating.`,
          ),
          {
            conflictedSns,
            conflicts,
            ownershipInvalidSns,
            unknownStatusSns,
            unclassifiable,
            filtered,
            paginationComplete,
            coverageComplete,
            paginationReason,
            coverageReason,
          },
        );
      }

      const hasListIntegrityProblem = Boolean(
        paginationComplete !== true ||
          conflictedSns.length > 0 ||
          ownershipInvalidSns.length > 0 ||
          unknownStatusSns.length > 0,
      );

      try {
        if (running.length > 0) {
          const active = running.find((w) => w.state === 'Available' || w.businessId) || running[0];
          sn = active.sn;
          baseUrl = active.baseUrl;
          webideUrl = active.webideUrl || '';
          chosenMachine = active.machine || '';
        } else if (hasListIntegrityProblem) {
          const detailReason =
            coverageReason ||
            paginationError ||
            paginationReason ||
            (conflictedSns.length > 0
              ? `conflicted=${conflictedSns.join(',')}`
              : ownershipInvalidSns.length > 0
                ? `ownership-invalid=${ownershipInvalidSns.join(',')}`
                : `unknown-status=${unknownStatusSns.join(',')}`);
          throw new PluginError(
            'WORKSPACE_LIST_INTEGRITY_ERROR',
            t(
              `安全拦截：实例列表存在冲突、归属不符或分页异常（${detailReason}），已中止恢复/冷启建机以避免误启动或重复建机。`,
              `SAFETY REFUSAL: Workspace list has conflicts, ownership anomalies, or incomplete pagination (${detailReason}); aborting resume/cold-create before any side effects.`,
            ),
            {
              conflictedSns,
              ownershipInvalidSns,
              unknownStatusSns,
              paginationComplete,
              paginationReason,
              coverageReason,
            },
          );
        } else {
          // Cross-VM atomic launch coordination keyed by canonical (backend, normalizedRepo, branch)!
          // Releases KV lock BEFORE network calls; enforces generation fencing + INSIDE-LOCK re-list BEFORE any POST!
          const launchKey = buildLaunchCoordKey(target.backend, target.repo, target.branch);
          await tryAutoReconcilePendingCoord('_launchPending', launchKey, { target, callId, deadline }).catch(() => {});
          assertWithinDeadline(deadline, 'acquire_launch_coord');
          launchCoord = await acquirePendingCoord(
            '_launchPending',
            launchKey,
            {
              kind: 'launch',
              backend: target.backend,
              repo: target.repo,
              branch: target.branch,
              profileId: target.id,
              repoStableId: target.repoStableId || String(outboundGate?.privacy?.repoStableId || ''),
              vaultMode: target.vaultMode,
              vaultScope: target.vaultScope,
              stage: 'preparing_launch',
            },
            { ttlMs: Math.max(LAUNCH_COORD_TTL_MS, waitSec * 1000) },
          );

          // P0-7: Strictly INSIDE _launchPending, re-list running workspaces so a delayed empty list from VM-B
          // NEVER triggers a duplicate POST after VM-A created & released!
          assertWithinDeadline(deadline, 'locked_relist_workspaces');
          const lockedList = await listRunningWorkspaces(
            target,
            callId,
            target.backend === 'github' ? { includeAllStatuses: true } : {},
          );
          if (
            target.backend === 'github' &&
            !(lockedList.coverageComplete === true && !lockedList.filtered && (lockedList.conflicts || []).length === 0 && (lockedList.unclassifiable || []).length === 0)
          ) {
            throw new PluginError(
              'WORKSPACE_LIST_INTEGRITY_ERROR',
              t('安全拦截：占位内复查 GitHub 全状态实例清单失败，已中止冷启建机。', 'SAFETY REFUSAL: Locked re-list integrity check failed for GitHub workspaces; aborting create/start.'),
            );
          }
          if (
            lockedList.paginationComplete !== true ||
            (lockedList.conflictedSns || []).length > 0 ||
            (lockedList.ownershipInvalidSns || []).length > 0 ||
            (lockedList.unknownStatusSns || []).length > 0
          ) {
            throw new PluginError(
              'WORKSPACE_LIST_INTEGRITY_ERROR',
              t('安全拦截：占位内复查实例列表存在冲突或分页异常，已中止建机。', 'SAFETY REFUSAL: Locked re-list integrity check failed; aborting create/start.'),
            );
          }
          const lockedRunning = Array.isArray(lockedList.running) ? lockedList.running : [];
          const lockedOffline = Array.isArray(lockedList.resumableOffline) ? lockedList.resumableOffline : [];

          if (lockedRunning.length > 0) {
            const active = lockedRunning.find((w) => w.state === 'Available' || w.businessId) || lockedRunning[0];
            sn = active.sn;
            baseUrl = active.baseUrl;
            webideUrl = active.webideUrl || '';
            chosenMachine = active.machine || '';
            launchCompletedCleanly = true;
            await releasePendingCoord(launchCoord, { markReconcileIfPostSent: false }).catch(() => {});
            launchCoord = null;
          } else if (target.backend === 'github') {
            const [owner, name] = splitGithubRepo(target.repo);
            const desiredMachine = target.machineExplicit
              ? target.machineExplicit
              : (await resolveGithubMachineForCpus(target.repo, target.cpus, { location: target.location, callId, vaultScope })).machine;
            chosenMachine = desiredMachine;

            const wantBranch = String(target.branch || '').trim();
            const stopped = lockedOffline.find((c) => {
              const stLower = typeof c?.state === 'string' ? c.state.trim().toLowerCase() : '';
              if (stLower !== 'shutdown') return false;
              const ref = typeof c?.git_status?.ref === 'string' ? c.git_status.ref.trim() : '';
              return !wantBranch || (Boolean(ref) && ref === wantBranch);
            });
            const stoppedMatchesMachine = Boolean(stopped && (!desiredMachine || !stopped.machine?.name || stopped.machine.name === desiredMachine));
            if (stopped && stopped.name && stoppedMatchesMachine) {
              sn = String(stopped.name).trim();
              const preStartInfo = await githubApi('GET', `/user/codespaces/${encodeURIComponent(sn)}`, { callId, vaultScope, timeoutMs: remainingMs(12000) });
              if (preStartInfo.status !== 200 || !preStartInfo.data) {
                throw new PluginError(
                  'WORKSPACE_OWNERSHIP_MISMATCH',
                  t(`恢复前核验 Codespace ${sn} 详情失败（HTTP ${preStartInfo.status}），已中止启动。`, `Pre-start verification of Codespace ${sn} failed (HTTP ${preStartInfo.status}); aborting.`),
                  { sn, status: preStartInfo.status, stage: 'pre-start' },
                );
              }
              assertGithubCodespaceDetailMatches(preStartInfo.data, sn, target.repo, wantBranch, { stage: 'pre-start', requireFields: true });
              const preStLower = typeof preStartInfo.data.state === 'string' ? preStartInfo.data.state.trim().toLowerCase() : '';
              if (preStLower !== 'shutdown') {
                throw new PluginError(
                  'WORKSPACE_OWNERSHIP_MISMATCH',
                  t(`Codespace ${sn} 恢复前状态已变更为 ${preStartInfo.data.state || '<empty>'}（非 Shutdown），已中止启动。`, `Codespace ${sn} state changed to '${preStartInfo.data.state || ''}' before start; aborting.`),
                  { sn, state: preStartInfo.data.state, stage: 'pre-start' },
                );
              }
              assertWithinDeadline(deadline, 'posting_github_start');
              await advancePendingCoord(launchCoord, { postSent: true, stage: 'posting_github_start', sn });
              // P1-2: Re-verify deadline IMMEDIATELY AFTER final KV await and BEFORE issuing POST!
              if (Date.now() >= deadline) {
                await releasePendingCoord(launchCoord, { markReconcileIfPostSent: false }).catch(() => {});
                launchCoord = null;
                assertWithinDeadline(deadline, 'posting_github_start_post_await');
              }
              const startRes = await githubApi('POST', `/user/codespaces/${encodeURIComponent(sn)}/start`, { callId, timeoutMs: remainingMs(45000, 'posting_github_start'), vaultScope });
              if (![200, 201, 202].includes(startRes.status)) {
                throw new PluginError('UP_FAILED', t(`恢复 Codespace ${sn} 失败（HTTP ${startRes.status}）。`, `Failed to start Codespace ${sn} (HTTP ${startRes.status}).`));
              }
              if (startRes.data && typeof startRes.data === 'object' && !Array.isArray(startRes.data) && Object.keys(startRes.data).length > 0) {
                assertGithubCodespaceDetailMatches(startRes.data, sn, target.repo, wantBranch, { stage: 'post-start-response', requireFields: true });
              }
              resumedFromOffline = true;
              startedNew = true;
            } else {
              // Auto-bootstrapped / lossless-attached / noTemplateWrite cold start: NEVER mutate repo template!
              if (target.resolutionSpec && !effectiveNoTemplateWrite) {
                assertWithinDeadline(deadline, 'github_update_devcontainer_res');
                const boundSha = String(target.lastTemplateSha || '').trim().toLowerCase();
                try {
                  const updRes = await updateGithubDevcontainerResolution(target.repo, target.branch, target.resolutionSpec, {
                    callId,
                    vaultScope,
                    deadline,
                    ...(boundSha ? { expectedTemplateSha: boundSha } : {}),
                  });
                  if (updRes?.updated) {
                    const nextSha = computeTemplateShaDigest({ sha: updRes.templateSha });
                    if (boundSha && !nextSha) {
                      throw new PluginError(
                        'TEMPLATE_SHA_UNVERIFIED',
                        t(`安全拦截：GitHub 冷启更新模板后未返回合法 content.sha，无法证明模板连续性，已中止建机（0 POST）。`, `SECURITY REFUSAL: GitHub cold-start template PUT lacked a valid content.sha; aborting launch (0 POSTs).`),
                        { profileId: target.id, repo: target.repo, branch: target.branch },
                      );
                    }
                    if (nextSha) {
                      const advanced = await advanceProfileTemplateShaConditionally(target.id, nextSha, {
                        expectedRepo: target.repo,
                        expectedRepoStableId: target.repoStableId || '',
                        expectedBranch: target.branch,
                        expectedLastTemplateSha: boundSha,
                      });
                      if (!advanced) {
                        throw new PluginError(
                          'TEMPLATE_SHA_KV_CONFLICT',
                          t(`安全拦截：GitHub 冷启更新模板后本地 KV 条件写未命中，已中止建机，请对账。`, `SECURITY REFUSAL: Conditional KV CAS missed after GitHub cold-start template PUT; aborting launch (0 POSTs).`),
                          { profileId: target.id, repo: target.repo, branch: target.branch, remoteTemplateSha: nextSha },
                        );
                      }
                    }
                  }
                } catch (updErr) {
                  if (updErr instanceof PluginError && updErr.code === 'REPO_TEMPLATE_DRIFT') {
                    const frozenPersisted = await persistProfileTemplateDriftFreeze(target.id, 'REPO_TEMPLATE_DRIFT', {
                      expectedRepo: target.repo,
                      expectedRepoStableId: target.repoStableId || '',
                      expectedBranch: target.branch,
                      expectedLastTemplateSha: boundSha,
                    }).catch(() => false);
                    updErr.details = { ...(updErr.details && typeof updErr.details === 'object' ? updErr.details : {}), templateDriftFrozen: Boolean(frozenPersisted) };
                  }
                  // P0-3: NEVER swallow 409 / DEVCONTAINER_UPDATE_FAILED / REPO_TEMPLATE_DRIFT / any write error and proceed to POST /codespaces!
                  throw updErr;
                }
              } else if (target.resolutionSpec && effectiveNoTemplateWrite) {
                specSyncNote = t('已跳过远端模板修改（启动后将自动热切分辨率）。', 'Skipped remote template edit (resolution will live-resize after boot).');
              }
              const payload = {
                ref: target.branch,
                machine: desiredMachine || DEFAULT_GITHUB_MACHINE,
                idle_timeout_minutes: 30,
                retention_period_minutes: 1440,
              };
              if (target.location) payload.location = target.location;
              assertWithinDeadline(deadline, 'posting_github_create');
              await advancePendingCoord(launchCoord, { postSent: true, stage: 'posting_github_create' });
              // P1-2: Re-verify deadline IMMEDIATELY AFTER final KV await and BEFORE issuing POST!
              if (Date.now() >= deadline) {
                await releasePendingCoord(launchCoord, { markReconcileIfPostSent: false }).catch(() => {});
                launchCoord = null;
                assertWithinDeadline(deadline, 'posting_github_create_post_await');
              }
              const createRes = await githubApi('POST', `/repos/${owner}/${name}/codespaces`, { body: payload, callId, timeoutMs: remainingMs(45000, 'posting_github_create'), vaultScope });
              if (![200, 201, 202].includes(createRes.status) || !createRes.data?.name) {
                throw new PluginError('UP_FAILED', t(`创建 GitHub Codespace 失败（HTTP ${createRes.status}）。`, `Failed to create Codespace (HTTP ${createRes.status}).`));
              }
              sn = createRes.data.name;
              webideUrl = createRes.data.web_url || '';
              startedNew = true;
              await advancePendingCoord(launchCoord, { stage: 'waiting_github_ready', sn }).catch(() => {});
            }
          } else {
            // Cold-starting CNB: skip template patch when effectiveNoTemplateWrite is enabled!
            if (!effectiveNoTemplateWrite) {
              const boundSha = String(target.lastTemplateSha || '').trim().toLowerCase();
              try {
                const fst = await cnbApi('GET', `/${encodeSlugPath(target.repo)}/-/git/contents/.cnb.yml?ref=${encodeURIComponent(target.branch)}`, { callId, vaultScope, timeoutMs: remainingMs(12000, 'cnb_read_spec') });
                // P0-3: Whenever profile carries bound lastTemplateSha, EVERY fresh .cnb.yml snapshot MUST re-verify blob SHA
                // regardless of whether needsPatch is true or false (and non-200/truncated/error aborts with 0 workspace/start POSTs)!
                if (boundSha) {
                  const fstValid = fst.status === 200 && !fst.truncated && !isCnbBusinessErrorPayload(fst.data) && Boolean(fst.data?.content);
                  const freshSha = fstValid ? computeTemplateShaDigest(fst.data) : '';
                  if (!fstValid || !freshSha || freshSha !== boundSha) {
                    const frozenPersisted = await persistProfileTemplateDriftFreeze(target.id, 'REPO_TEMPLATE_DRIFT', {
                      expectedRepo: target.repo,
                      expectedRepoStableId: target.repoStableId || '',
                      expectedBranch: target.branch,
                      expectedLastTemplateSha: boundSha,
                    }).catch(() => false);
                    throw new PluginError(
                      'REPO_TEMPLATE_DRIFT',
                      t(
                        `安全拦截：CNB 冷启二次快照核验 .cnb.yml 模板发生漂移或读取失败（期望 ${boundSha}，实际 ${freshSha || `HTTP ${fst.status}`}），${frozenPersisted ? `已冻结档案「${target.id}」` : '条件冻结未命中'}并中止开机（0 POST）。`,
                        `SECURITY REFUSAL: Cold-start .cnb.yml snapshot drifted or failed verification (expected '${boundSha}', got '${freshSha || `HTTP ${fst.status}`}'); ${frozenPersisted ? `profile '${target.id}' frozen` : 'conditional freeze skipped'} and launch aborted (0 POSTs).`,
                      ),
                      { profileId: target.id, repo: target.repo, branch: target.branch, templateDriftFrozen: Boolean(frozenPersisted) },
                    );
                  }
                }
                let needsPatch = false;
                if (fst.status === 200 && fst.data?.content && !fst.truncated && !isCnbBusinessErrorPayload(fst.data)) {
                  const rawYml = String(fst.data.encoding || 'base64').toLowerCase() === 'base64'
                    ? base64ToUtf8(fst.data.content)
                    : String(fst.data.content);
                  const cpuM = /^\s*cpus:\s*(\d+)/m.exec(rawYml);
                  const curCpus = cpuM ? Number(cpuM[1]) : null;
                  if (curCpus !== null && curCpus !== target.cpus) needsPatch = true;
                  const resM = /^\s*CLOUDDIVE_RESOLUTION:\s*["']?([^"'\r\n#]+)["']?/m.exec(rawYml);
                  const curRes = resM ? resM[1].trim().toLowerCase() : DEFAULT_RESOLUTION;
                  if (curRes !== target.resolutionSpec) needsPatch = true;
                }
                if (needsPatch) {
                  assertWithinDeadline(deadline, 'cnb_patch_spec_before_start');
                  const pRes = await cindy.node.request({
                    method: 'cnb/patch_spec',
                    params: {
                      repo: target.repo,
                      branch: target.branch,
                      cpus: target.cpus,
                      resolution: target.resolutionSpec,
                      ...(boundSha ? { expectedTemplateSha: boundSha } : {}),
                      ...(vaultScope ? { vaultScope } : {}),
                    },
                    timeoutMs: remainingMs(45000, 'cnb_patch_spec_before_start'),
                  });
                  if (!pRes?.ok) {
                    const isDrift =
                      pRes?.errorCode === 'REPO_TEMPLATE_DRIFT' ||
                      pRes?.error?.data?.code === 'REPO_TEMPLATE_DRIFT' ||
                      /REPO_TEMPLATE_DRIFT/i.test(String(pRes?.message || ''));
                    if (isDrift) {
                      const frozenPersisted = await persistProfileTemplateDriftFreeze(target.id, 'REPO_TEMPLATE_DRIFT', {
                        expectedRepo: target.repo,
                        expectedRepoStableId: target.repoStableId || '',
                        expectedBranch: target.branch,
                        expectedLastTemplateSha: boundSha,
                      }).catch(() => false);
                      throw new PluginError(
                        'REPO_TEMPLATE_DRIFT',
                        pRes?.message || t(`安全拦截：.cnb.yml 在冷启更新前发生漂移，${frozenPersisted ? `已冻结档案「${target.id}」` : '条件冻结未命中'}。`, `SECURITY REFUSAL: .cnb.yml drifted before cold-start patch; ${frozenPersisted ? `profile '${target.id}' frozen` : 'conditional freeze skipped'}.`),
                        { profileId: target.id, repo: target.repo, branch: target.branch, templateDriftFrozen: Boolean(frozenPersisted) },
                      );
                    }
                    if (boundSha) {
                      throw new PluginError(
                        'CNB_PATCH_SPEC_FAILED',
                        pRes?.message || t(`安全拦截：CNB 冷启同步 .cnb.yml 失败，无法保证绑定模板连续性，已中止开机（0 POST）。`, `SECURITY REFUSAL: Cold-start cnb/patch_spec failed on bound profile; aborting launch (0 POSTs).`),
                        { profileId: target.id, repo: target.repo, branch: target.branch },
                      );
                    }
                    if (pRes?.message) specSyncNote = pRes.message;
                  } else if (pRes.result?.updated) {
                    // P0-4 & P1-3: ONLY advance lastTemplateSha from this exact patch_spec commit receipt, and fail loudly if KV CAS misses!
                    const patchedSha = computeTemplateShaDigest({ sha: pRes.result?.templateSha });
                    if (boundSha && !patchedSha) {
                      throw new PluginError(
                        'TEMPLATE_SHA_UNVERIFIED',
                        t(`安全拦截：CNB 冷启更新 .cnb.yml 后未返回合法 templateSha，已中止开机（0 POST）。`, `SECURITY REFUSAL: Cold-start cnb/patch_spec lacked valid templateSha; aborting launch (0 POSTs).`),
                        { profileId: target.id, repo: target.repo, branch: target.branch },
                      );
                    }
                    if (patchedSha) {
                      const advanced = await advanceProfileTemplateShaConditionally(target.id, patchedSha, {
                        expectedRepo: target.repo,
                        expectedRepoStableId: target.repoStableId || '',
                        expectedBranch: target.branch,
                        expectedLastTemplateSha: boundSha,
                      });
                      if (!advanced) {
                        throw new PluginError(
                          'TEMPLATE_SHA_KV_CONFLICT',
                          t(`安全拦截：CNB 冷启更新 .cnb.yml 后本地 KV 条件写未命中，已中止开机，请对账。`, `SECURITY REFUSAL: Conditional KV CAS missed after CNB cold-start patch; aborting launch (0 POSTs).`),
                          { profileId: target.id, repo: target.repo, branch: target.branch, remoteTemplateSha: patchedSha },
                        );
                      }
                    }
                  }
                }
              } catch (patchErr) {
                if (
                  patchErr instanceof PluginError &&
                  ['BOOT_TIMEOUT', 'REPO_TEMPLATE_DRIFT', 'TEMPLATE_SHA_KV_CONFLICT', 'TEMPLATE_SHA_UNVERIFIED', 'CNB_PATCH_SPEC_FAILED'].includes(patchErr.code)
                ) {
                  throw patchErr;
                }
                if (boundSha) throw patchErr;
              }
            } else {
              specSyncNote = t('已保持原仓库 .cnb.yml 不变（启动后将自动热切分辨率）。', 'Preserved existing .cnb.yml untouched (resolution will live-resize after boot).');
            }

            assertWithinDeadline(deadline, 'posting_cnb_start');
            await advancePendingCoord(launchCoord, { postSent: true, stage: 'posting_cnb_start' });
            // P1-2: Re-verify deadline IMMEDIATELY AFTER final KV await and BEFORE issuing POST!
            if (Date.now() >= deadline) {
              await releasePendingCoord(launchCoord, { markReconcileIfPostSent: false }).catch(() => {});
              launchCoord = null;
              assertWithinDeadline(deadline, 'posting_cnb_start_post_await');
            }
            const startRes = await cnbApi('POST', `/${encodeSlugPath(target.repo)}/-/workspace/start`, {
              body: { branch: target.branch },
              callId,
              timeoutMs: remainingMs(45000, 'posting_cnb_start'),
              vaultScope,
            });
            if (![200, 201].includes(startRes.status) || !startRes.data?.sn) {
              throw new PluginError('UP_FAILED', t(`启动 CNB 云桌面失败（HTTP ${startRes.status}）。`, `Failed to start CNB workspace (HTTP ${startRes.status}).`));
            }
            sn = startRes.data.sn;
            startedNew = true;
            await advancePendingCoord(launchCoord, { stage: 'waiting_cnb_ready', sn }).catch(() => {});
          }
        }

        restartRequiredProfiles.delete(target.id);
        let lastProgressAt = Date.now();

        if (!baseUrl) {
          if (callId) {
            updateCard(
              callId,
              renderProgressCard({
                label: target.label,
                repo: target.repo,
                backend: target.backend,
                stageText: t(`正在拉起云端容器（${sn}）…`, `Starting cloud container (${sn})…`),
                step: 2,
                totalSteps: 4,
              }),
              135,
            );
          }
          const backoffSchedule = [1200, 1800, 2500];
          let pollIdx = 0;
          while (Date.now() < deadline) {
            if (Date.now() - lastProgressAt > 15000) {
              sendProgress(callId, 2, 4, t(`等待云桌面启动（${sn}）…`, `Waiting for workspace (${sn})…`));
              lastProgressAt = Date.now();
            }
            if (target.backend === 'github') {
              const info = await githubApi('GET', `/user/codespaces/${encodeURIComponent(sn)}`, { callId, vaultScope, timeoutMs: remainingMs(12000) });
              if (info.status === 200 && info.data) {
                // P1-1: ALWAYS require repository.full_name & git_status.ref on BOTH post-create & post-start polls!
                assertGithubCodespaceDetailMatches(info.data, sn, target.repo, String(target.branch || '').trim(), {
                  stage: resumedFromOffline ? 'post-start-poll' : 'post-create-poll',
                  requireFields: true,
                });
                const st = String(info.data.state || '');
                if (st === 'Available') {
                  baseUrl = githubBaseUrl(info.data, target.port);
                  webideUrl = info.data.web_url || webideUrl;
                  break;
                }
                if (GITHUB_ERROR_STATES.has(st)) {
                  throw new PluginError('BOOT_FAILED', t(`Codespace ${sn} 进入异常状态：${st}`, `Codespace ${sn} entered error state: ${st}`));
                }
              }
            } else {
              // Concurrent CNB polling (after private repo is already verified!) with independent error handling & conflict re-check
              const [listSettled, buildSettled] = await Promise.allSettled([
                listRunningWorkspaces(target, callId),
                cnbApi('GET', `/${encodeSlugPath(target.repo)}/-/build/status/${encodeURIComponent(sn)}`, {
                  callId,
                  vaultScope,
                  timeoutMs: remainingMs(12000),
                }),
              ]);
              const cur = listSettled.status === 'fulfilled' ? listSettled.value : null;
              const binfo = buildSettled.status === 'fulfilled' ? buildSettled.value : null;
              const hit = cur && Array.isArray(cur.running) ? cur.running.find((w) => w.sn === sn) : null;
              const buildStatus = binfo && binfo.status === 200 ? String(binfo.data?.status || '').toLowerCase() : '';
              const buildFailed = ['error', 'failed', 'cancel'].includes(buildStatus);

              if (hit && hit.baseUrl && !buildFailed) {
                sn = hit.sn;
                baseUrl = hit.baseUrl;
                break;
              }
              if (buildFailed) {
                if (hit && hit.baseUrl) {
                  // Conflict between running list and build status: re-check once before deciding
                  const recheck = await cnbApi('GET', `/${encodeSlugPath(target.repo)}/-/build/status/${encodeURIComponent(sn)}`, {
                    callId,
                    vaultScope,
                    timeoutMs: remainingMs(10000),
                  }).catch(() => null);
                  const reSt = recheck && recheck.status === 200 ? String(recheck.data?.status || '').toLowerCase() : buildStatus;
                  if (!['error', 'failed', 'cancel'].includes(reSt)) {
                    sn = hit.sn;
                    baseUrl = hit.baseUrl;
                    break;
                  }
                }
                throw new PluginError('BOOT_FAILED', t(`CNB 构建 ${sn} 异常结束（status=${binfo?.data?.status}）。`, `CNB build ${sn} failed (status=${binfo?.data?.status}).`));
              }
            }
            const baseDelay = backoffSchedule[Math.min(pollIdx, backoffSchedule.length - 1)];
            pollIdx += 1;
            const jitter = Math.floor(Math.random() * 250);
            const sleepMs = Math.min(baseDelay + jitter, Math.max(200, deadline - Date.now()));
            if (Date.now() >= deadline) break;
            await sleep(sleepMs);
          }
        }

        if (!baseUrl) {
          throw new PluginError('BOOT_TIMEOUT', t(`等待云桌面 ${sn} 分配网关地址超时。`, `Timed out waiting for workspace ${sn} gateway URL.`));
        }

        // Workspace is confirmed running at baseUrl -> release cross-VM launch lock cleanly before health wait
        if (launchCoord) {
          launchCompletedCleanly = true;
          await releasePendingCoord(launchCoord, { markReconcileIfPostSent: false }).catch(() => {});
          launchCoord = null;
        }

        if (callId) {
          updateCard(
            callId,
            renderProgressCard({
              label: target.label,
              repo: target.repo,
              backend: target.backend,
              stageText: t('正在恢复加密存档并等待 Chrome 与视频流就绪…', 'Restoring encrypted archive and waiting for Chrome & stream…'),
              step: 3,
              totalSteps: 4,
            }),
            135,
          );
        }
        sendProgress(callId, 3, 4, t('等待网关与加密存档恢复就绪…', 'Waiting for gateway & state restore…'));

        let health = null;
        let earlyStatusData = null;
        let lastHealthErr = '';

        // Hot-reuse fast path (!startedNew && baseUrl): concurrent first probe of GET /health & GET /status
        if (!startedNew && baseUrl && Date.now() < deadline) {
          const [hSettled, sSettled] = await Promise.allSettled([
            gatewayApi(baseUrl, 'GET', '/health', { timeoutMs: remainingMs(8000), callId, vaultScope }),
            gatewayApi(baseUrl, 'GET', '/status', { timeoutMs: remainingMs(8000), callId, vaultScope }),
          ]);
          const hRes = hSettled.status === 'fulfilled' ? hSettled.value : null;
          if (hRes && hRes.status === 200 && isGatewayFullyReady(hRes.data)) {
            health = hRes.data;
          } else if (hRes) {
            lastHealthErr = hRes.status === 200 ? 'incomplete readiness' : `HTTP ${hRes.status}`;
          } else if (hSettled.status === 'rejected') {
            lastHealthErr = hSettled.reason instanceof Error ? hSettled.reason.message : String(hSettled.reason);
          }

          const sRes = sSettled.status === 'fulfilled' ? sSettled.value : null;
          if (sRes && sRes.status === 200 && !sRes.truncated && sRes.data && typeof sRes.data === 'object' && !Array.isArray(sRes.data)) {
            // ALWAYS verify sn/repo identity immediately if /status returned them!
            assertGatewayStatusIdentity(sRes.data, sn, target.repo, { requireFields: false, checkReady: false });
            // ONLY reuse earlyStatusData when /health is ALREADY fully ready AND /status passes FULL strict identity + ready check!
            if (health) {
              try {
                earlyStatusData = assertStrictGatewayStatusResponse(sRes, sn, target.repo);
              } catch (stErr) {
                if (stErr instanceof PluginError && stErr.code === 'GATEWAY_IDENTITY_MISMATCH') throw stErr;
                earlyStatusData = null;
              }
            }
          }
        }

        const healthBackoff = [1200, 1800, 2000];
        let hIdx = 0;
        while (!health && Date.now() < deadline) {
          if (Date.now() - lastProgressAt > 15000) {
            sendProgress(callId, 3, 4, t('正在恢复桌面与 Chrome…', 'Restoring desktop & Chrome…'));
            lastProgressAt = Date.now();
          }
          try {
            const hRes = await gatewayApi(baseUrl, 'GET', '/health', { timeoutMs: remainingMs(8000), callId, vaultScope });
            // STRICT FULL READINESS PREDICATE: NEVER assign health on partial readiness (chrome/viewer/runtime missing)!
            if (hRes.status === 200 && isGatewayFullyReady(hRes.data)) {
              health = hRes.data;
              break;
            }
            lastHealthErr = hRes.status === 200 ? 'incomplete readiness (waiting for chrome/viewer/runtime)' : `HTTP ${hRes.status}`;
          } catch (err) {
            lastHealthErr = err instanceof Error ? err.message : String(err);
          }
          const delay = healthBackoff[Math.min(hIdx, healthBackoff.length - 1)];
          hIdx += 1;
          if (Date.now() >= deadline) break;
          await sleep(Math.min(delay, Math.max(200, deadline - Date.now())));
        }

        if (!health) {
          throw new PluginError('HEALTH_TIMEOUT', t(`等待云桌面就绪超时（${lastHealthErr}）。`, `Timed out waiting for desktop health (${lastHealthErr}).`));
        }

        // P1-1: Mandatory strict /status identity & readiness check BEFORE minting viewer ticket!
        // NEVER proceed with statusData = {} on failed / truncated / unready / missing sn or repo /status!
        let statusData = earlyStatusData;
        if (!statusData) {
          let sRes;
          try {
            sRes = await gatewayApi(baseUrl, 'GET', '/status', { timeoutMs: remainingMs(15000), callId, vaultScope });
          } catch (err) {
            if (err instanceof PluginError) throw err;
            throw new PluginError(
              'GATEWAY_STATUS_UNVERIFIED',
              t(`安全拦截：无法读取网关 /status 验证实例身份（${err instanceof Error ? err.message : String(err)}），拒绝签发访问票据。`, `SECURITY REFUSAL: Failed to fetch gateway /status for identity verification (${err instanceof Error ? err.message : String(err)}).`),
            );
          }
          statusData = assertStrictGatewayStatusResponse(sRes, sn, target.repo);
        }

        // Dynamic resolution alignment: explicit arg > profile override > global default_resolution (with 'auto' resolved by actual CPUs!)
        const actualCpus = Number(statusData.cpus || health.cpus || target.cpus || activeCfg.default_cpus || 4);
        const desiredResolution = resolveConcreteResolution(target.resolutionSpec, actualCpus);
        let liveResized = false;
        if (desiredResolution && health.resolutionSwitchable && health.resolution !== desiredResolution) {
          try {
            const sw = await gatewayApi(baseUrl, 'POST', '/resolution', {
              body: { resolution: desiredResolution },
              timeoutMs: remainingMs(15000),
              callId,
              vaultScope,
            });
            if (sw.status === 200 && sw.data?.ok) {
              health.resolution = sw.data.resolution || desiredResolution;
              health.width = sw.data.width || health.width;
              health.height = sw.data.height || health.height;
              liveResized = true;
            }
          } catch {}
        }

        // Establish immutable baselineMode directly from /status (or via GET /runtime/mode BEFORE minting viewer ticket!)
        let baselineMode = extractModeSnapshotFromPayload(statusData);
        if (!baselineMode) {
          baselineMode = await readRuntimeModeSnapshotFromGateway(baseUrl, { callId, vaultScope });
        }

        return {
          startedNew,
          sn,
          baseUrl,
          webideUrl,
          chosenMachine,
          specSyncNote,
          health,
          statusData,
          actualCpus,
          desiredResolution,
          liveResized,
          baselineMode,
        };
      } catch (err) {
        if (launchCoord && !launchCompletedCleanly) {
          await releasePendingCoord(launchCoord, { markReconcileIfPostSent: true, reason: err?.code || 'launch_failed' }).catch(() => {});
        }
        throw err;
      }
    };

    sharedFlight = runBootPhase().finally(() => {
      if (inFlightUpPromises.get(flightKey) === sharedFlight) {
        inFlightUpPromises.delete(flightKey);
      }
    });
    inFlightUpPromises.set(flightKey, sharedFlight);
  }

  const bootOut = await sharedFlight;
  // P1-2: Immediately re-verify THIS caller's own absolute deadline after waiting on a shared single-flight boot!
  assertWithinDeadline(deadline, 'up_post_shared_flight');
  const {
    startedNew,
    sn,
    baseUrl,
    webideUrl,
    chosenMachine,
    specSyncNote,
    health,
    statusData,
    actualCpus,
    desiredResolution,
    liveResized,
    baselineMode,
  } = bootOut;

  // Per-caller ticket minting, mutex-serialized sync, and per-session sidebar preview!
  const ticket = await mintViewerTicket(baseUrl, { callId, vaultScope, deadline });
  assertWithinDeadline(deadline, 'up_post_ticket_mint');

  const lockedSync = await executeLockedInstanceSync(
    target,
    { sn, baseUrl },
    {
      syncMode: true,
      syncAi: true,
      forceAi: false,
      callId,
      ticket: extractTicketFromViewerResult(ticket),
      startHybridIntentGen,
      explicitHybridEnable: false,
      initialModeSnap: baselineMode,
      baselineMode,
      requireBaseline: true,
      overlayTarget: statusData.autoOverlay,
    },
  );
  const overlaySync = lockedSync.overlayRes || { synced: false, alreadyMatched: false };
  const runtimeModeSync = lockedSync.modeRes || { synced: false };
  const aiInject = lockedSync.aiRes || { injected: false, skipped: true };
  const rawSettlementErrors = Array.isArray(lockedSync.settlementErrors) ? lockedSync.settlementErrors : [];
  const settlementErrors = rawSettlementErrors.map((e) => ({
    profile: String(e?.profile || target.id),
    obligationId: String(e?.obligationId || e?.id || ''),
    ...(Number.isSafeInteger(e?.gen) ? { gen: e.gen } : {}),
    code: String(e?.code || 'SETTLEMENT_ERROR'),
    message: scrubSensitiveErrorText(String(e?.message || 'Obligation settlement failed')),
  }));

  let previewResult = null;
  if (shouldOpen) {
    previewResult = await openSidebarPreview(ticket.viewerUrl, sessionId);
  }

  void publishStatusbarContribution({ running: true, backend: target.backend, label: target.label });

  const cardState = {
    profile: target.id,
    label: target.label,
    backend: target.backend,
    repo: target.repo,
    repoStableId: target.repoStableId || '',
    branch: target.branch,
    port: target.port,
    vaultMode: target.vaultMode,
    vaultScope: target.vaultScope,
    sn,
    baseUrl,
    viewerUrl: ticket.viewerUrl,
    sessionId,
    kind: 'desktop',
  };
  if (callId) {
    cardContexts.set(callId, cardState);
    updateCard(
      callId,
      renderDesktopCard({
        callId,
        label: target.label,
        repo: target.repo,
        backend: target.backend,
        sn,
        resolution: health.resolution || statusData.resolution || desiredResolution,
        cpus: actualCpus,
        displayBackend: health.displayBackend || statusData.displayBackend || '',
        restoreFailed: Boolean(health.restoreFailed || statusData.restoreFailed),
        idleText: formatIdleMinutes(statusData.idleMs ?? health.idleMs, statusData.idleTimeoutMs ?? health.idleTimeoutMs),
        viewerUrl: ticket.viewerUrl,
        running: true,
        note: liveResized ? t(`已自动无重启热切对齐至 ${health.resolution}`, `Auto live-resized to ${health.resolution}`) : '',
      }),
      188,
    );
  }

  return {
    ok: true,
    profile: target.id,
    backend: target.backend,
    repo: target.repo,
    vaultMode: target.vaultMode,
    vaultScope: target.vaultScope,
    ...(autoBootstrapMeta ? { autoBootstrapped: true, autoBootstrapAction: autoBootstrapMeta.action } : {}),
    startedNew,
    sn,
    baseUrl,
    webideUrl,
    viewerUrl: ticket.viewerUrl,
    previewOpened: Boolean(previewResult?.ok),
    ...(previewResult && !previewResult.ok ? { previewErrorCode: previewResult.errorCode || 'HOST_NOT_READY', previewMessage: previewResult.message || '' } : {}),
    liveResized,
    targetResolution: desiredResolution,
    autoOverlaySynced: Boolean(overlaySync.synced || overlaySync.alreadyMatched),
    runtimeModeSynced: Boolean(runtimeModeSync?.synced),
    ...(runtimeModeSync?.code ? { runtimeModeCode: runtimeModeSync.code } : {}),
    ...(lockedSync.revocationRes ? { revocation: lockedSync.revocationRes } : {}),
    ...(settlementErrors.length > 0 ? { settlementFailed: true, settlementErrors } : {}),
    aiConfigInjected: Boolean(aiInject?.injected),
    ...(aiInject?.injected ? { aiProvider: aiInject.provider, aiModel: aiInject.model } : {}),
    ...(!aiInject?.injected && aiInject?.reason ? { aiInjectReason: aiInject.reason } : {}),
    ...(!aiInject?.injected && aiInject?.errorCode ? { aiInjectErrorCode: aiInject.errorCode } : {}),
    ...(chosenMachine ? { machine: chosenMachine } : {}),
    ...(specSyncNote ? { specSyncNote } : {}),
    health,
    restoreFailed: Boolean(health.restoreFailed || statusData.restoreFailed),
    resolution: health.resolution || statusData.resolution || desiredResolution,
    cpus: actualCpus,
  };
}

async function opStatus(cfg, args = {}, { callId, sessionCtx } = {}) {
  const listProfiles = Boolean(args.listProfiles);
  const diag = await buildReadinessDiagnostics(cfg, args);
  const profileSummaries = (cfg.profiles || []).map((p) => {
    const effCpus = normalizeCpus(p.cpus ?? cfg.default_cpus ?? 4, 4);
    const vMode = p.vaultMode === 'isolated' ? 'isolated' : 'inherit';
    return {
      id: p.id,
      label: p.label || p.id,
      backend: p.backend || 'cnb',
      repo: p.repo,
      branch: p.branch || DEFAULT_BRANCH,
      resolution: p.resolution || cfg.default_resolution || DEFAULT_RESOLUTION,
      cpus: effCpus,
      machine: p.machine || (p.backend === 'github' ? resolveGithubMachineStatic(effCpus).machine : ''),
      secretsRepo: p.secretsRepo || '',
      secretsFile: p.secretsFile || 'clouddive.yml',
      vaultMode: vMode,
      vaultScope: vMode === 'isolated' ? (p.vaultScope || '') : DEFAULT_VAULT_SCOPE,
      vaultProviderMode: p.vaultProviderMode || (vMode === 'isolated' ? 'file-encrypted' : 'host-safe-storage'),
      workdirBinding: p.workdirBinding || '',
      sessionBinding: p.sessionBinding || '',
      taskKindBinding: p.taskKindBinding || '',
      restartRequired: restartRequiredProfiles.has(p.id),
      isDefault: p.id === cfg.defaultProfileId,
    };
  });

  let target;
  try {
    target = resolveTargetProfile(cfg, args, sessionCtx);
  } catch (err) {
    if (err instanceof PluginError && err.code === 'PROFILE_NOT_CONFIGURED') {
      return {
        ok: true,
        configured: false,
        defaultBackend: cfg.default_backend || 'cnb',
        profiles: profileSummaries,
        runningCount: 0,
        workspaces: [],
        backends: diag.backends,
        secrets: diag.secrets,
        pluginHome: diag.pluginHome,
        nextStep: diag.nextStep,
      };
    }
    throw err;
  }

  await assertProfileOutboundAllowed(cfg, target, { callId, verifyPrivacy: true });
  const vaultScope = getIsolatedVaultScope(target);
  const { running } = await listRunningWorkspaces(target, callId);
  const workspaces = [];
  for (const w of running) {
    const entry = {
      sn: w.sn,
      branch: w.branch,
      state: w.state,
      machine: w.machine || '',
      createTime: w.createTime,
      baseUrl: w.baseUrl,
    };
    if (w.baseUrl) {
      try {
        const hRes = await gatewayApi(w.baseUrl, 'GET', '/health', { timeoutMs: 8000, callId, vaultScope });
        if (hRes.status === 200) entry.health = hRes.data;
      } catch (err) {
        entry.healthError = err instanceof Error ? err.message : String(err);
      }
      try {
        const sRes = await gatewayApi(w.baseUrl, 'GET', '/status', { timeoutMs: 10000, callId, vaultScope });
        if (sRes.status === 200) entry.gatewayStatus = sRes.data;
      } catch (err) {
        entry.statusError = err instanceof Error ? err.message : String(err);
      }
    }
    workspaces.push(entry);
  }

  if (target.id === cfg.defaultProfileId || !cfg.defaultProfileId) {
    void publishStatusbarContribution({
      running: workspaces.length > 0,
      backend: target.backend,
      label: target.label,
    });
  }

  return {
    ok: true,
    configured: true,
    profile: target.id,
    backend: target.backend,
    repo: target.repo,
    vaultMode: target.vaultMode,
    vaultScope: target.vaultScope,
    vaultProviderMode: target.vaultProviderMode || (target.vaultMode === 'isolated' ? 'file-encrypted' : 'host-safe-storage'),
    secretsRepo: target.secretsRepo || '',
    secretsFile: target.secretsFile || 'clouddive.yml',
    cpus: target.cpus,
    machine: target.backend === 'github' ? target.machine : '',
    defaultResolution: target.resolution || DEFAULT_RESOLUTION,
    restartRequired: restartRequiredProfiles.has(target.id),
    runningCount: workspaces.length,
    workspaces,
    backends: diag.backends,
    secrets: diag.secrets,
    pluginHome: diag.pluginHome,
    nextStep: diag.nextStep,
    ...(listProfiles ? { profiles: profileSummaries } : {}),
  };
}

async function opOpenViewer(cfg, args = {}, { callId, sessionId, sessionCtx } = {}) {
  const target = resolveTargetProfile(cfg, args, sessionCtx);
  await assertProfileOutboundAllowed(cfg, target, { callId, verifyPrivacy: true });
  const vaultScope = getIsolatedVaultScope(target);
  const active = await resolveActiveWorkspace(target, callId);
  const ticket = await mintViewerTicket(active.baseUrl, { mode: args.mode, callId, vaultScope });
  const openInSidebar = args.openInSidebar !== false;
  const preview = openInSidebar ? await openSidebarPreview(ticket.viewerUrl, sessionId) : null;

  let health = {};
  try {
    const hRes = await gatewayApi(active.baseUrl, 'GET', '/health', { timeoutMs: 8000, callId, vaultScope });
    if (hRes.status === 200) health = hRes.data || {};
  } catch {}

  if (callId) {
    cardContexts.set(callId, {
      profile: target.id,
      label: target.label,
      backend: target.backend,
      repo: target.repo,
      repoStableId: target.repoStableId || '',
      branch: target.branch,
      port: target.port,
      vaultMode: target.vaultMode,
      vaultScope: target.vaultScope,
      sn: active.sn,
      baseUrl: active.baseUrl,
      viewerUrl: ticket.viewerUrl,
      sessionId,
      kind: 'desktop',
    });
    updateCard(
      callId,
      renderDesktopCard({
        callId,
        label: target.label,
        repo: target.repo,
        backend: target.backend,
        sn: active.sn,
        resolution: health.resolution || target.resolution,
        cpus: target.cpus,
        displayBackend: health.displayBackend || '',
        restoreFailed: Boolean(health.restoreFailed),
        idleText: formatIdleMinutes(health.idleMs, health.idleTimeoutMs),
        viewerUrl: ticket.viewerUrl,
        running: true,
      }),
      180,
    );
  }

  return {
    ok: true,
    profile: target.id,
    sn: active.sn,
    baseUrl: active.baseUrl,
    viewerUrl: ticket.viewerUrl,
    previewOpened: Boolean(preview?.ok),
    ...(preview && !preview.ok ? { previewErrorCode: preview.errorCode || 'HOST_NOT_READY', previewMessage: preview.message || '' } : {}),
    previewResult: preview,
  };
}

async function opBrowseUrl(cfg, args = {}, { callId, sessionId, sessionCtx } = {}) {
  const url = normalizeBrowseUrl(args.url);
  const target = resolveTargetProfile(cfg, args, sessionCtx);
  await assertProfileOutboundAllowed(cfg, target, { callId, verifyPrivacy: true });
  const vaultScope = getIsolatedVaultScope(target);
  let active = null;
  let startedNew = false;

  try {
    active = await resolveActiveWorkspace(target, callId);
  } catch (err) {
    if (err?.code === 'NOT_RUNNING') {
      const booted = await opUp(cfg, { ...args, autoBootstrap: false, openViewer: false }, { callId, sessionId, sessionCtx });
      active = { sn: booted.sn, baseUrl: booted.baseUrl };
      startedNew = true;
    } else {
      throw err;
    }
  }

  // Navigate cloud Chrome (prefer /viewer/browser/nav, fallback cleanly to /viewer/browser/open then /browser)
  let navOk = false;
  let finalUrl = url;
  let finalTitle = '';
  try {
    const navRes = await gatewayApi(active.baseUrl, 'POST', '/viewer/browser/nav', {
      body: { action: 'goto', url },
      timeoutMs: 45000,
      callId,
      vaultScope,
    });
    if (navRes.status === 200 && navRes.data?.ok) {
      navOk = true;
      finalUrl = navRes.data.url || url;
      finalTitle = navRes.data.title || '';
    }
  } catch {}

  if (!navOk) {
    try {
      const openRes = await gatewayApi(active.baseUrl, 'POST', '/viewer/browser/open', {
        body: { url, newTab: false },
        timeoutMs: 45000,
        callId,
        vaultScope,
      });
      if (openRes.status === 200 && openRes.data?.ok) {
        navOk = true;
        finalUrl = openRes.data.url || url;
        finalTitle = openRes.data.title || '';
      }
    } catch {}
  }

  if (!navOk) {
    const bRes = await gatewayApi(active.baseUrl, 'POST', '/browser', {
      body: { args: { action: 'open', url, include_context: false } },
      timeoutMs: 45000,
      callId,
      vaultScope,
    });
    if (bRes.status === 200 && bRes.data?.ok !== false) {
      navOk = true;
      finalUrl = bRes.data?.result?.url || url;
      finalTitle = bRes.data?.result?.title || '';
    }
  }

  const ticket = await mintViewerTicket(active.baseUrl, { callId, vaultScope });
  const preview = await openSidebarPreview(ticket.viewerUrl, sessionId);
  void publishStatusbarContribution({ running: true, backend: target.backend, label: target.label });

  return {
    ok: true,
    profile: target.id,
    backend: target.backend,
    repo: target.repo,
    sn: active.sn,
    startedNew,
    navigated: navOk,
    url: finalUrl,
    title: finalTitle,
    viewerUrl: ticket.viewerUrl,
    previewOpened: Boolean(preview?.ok),
    ...(preview && !preview.ok ? { previewErrorCode: preview.errorCode || 'HOST_NOT_READY', previewMessage: preview.message || '' } : {}),
  };
}

async function opHandoff(cfg, args = {}, { callId, sessionId, sessionCtx } = {}) {
  const target = resolveTargetProfile(cfg, args, sessionCtx);
  await assertProfileOutboundAllowed(cfg, target, { callId, verifyPrivacy: true });
  const vaultScope = getIsolatedVaultScope(target);
  let active;
  let startedNew = false;
  try {
    active = await resolveActiveWorkspace(target, callId);
  } catch (err) {
    if (err?.code === 'NOT_RUNNING') {
      const booted = await opUp(cfg, { ...args, autoBootstrap: false, openViewer: false }, { callId, sessionId, sessionCtx });
      active = { sn: booted.sn, baseUrl: booted.baseUrl };
      startedNew = true;
    } else {
      throw err;
    }
  }

  const targetUrl = String(args.url || '').trim();
  if (targetUrl) {
    const nav = await gatewayApi(active.baseUrl, 'POST', '/browser', {
      body: { args: { action: 'open', url: targetUrl } },
      timeoutMs: 60000,
      callId,
      vaultScope,
    });
    if (nav.status === 409) {
      await gatewayApi(active.baseUrl, 'POST', '/control', { body: { control: 'agent' }, callId, vaultScope });
      await gatewayApi(active.baseUrl, 'POST', '/browser', {
        body: { args: { action: 'open', url: targetUrl } },
        timeoutMs: 60000,
        callId,
        vaultScope,
      });
    }
  }

  const handoffId = 'handoff-callout';
  const title = String(args.title || '').trim() || t('需要你接管云桌面', 'Action Needed');
  const message =
    String(args.message || '').trim() ||
    t('请在云桌面完成登录或验证，完成后点击卡片或画面底部的「✓ 已完成 · 交还控制权」。', 'Complete sign-in or verification, then click "Done · Return to Agent".');

  await gatewayApi(active.baseUrl, 'POST', '/overlay', {
    body: { type: 'callout', id: handoffId, tone: 'warning', position: 'top', title, text: message, ttlMs: 0 },
    callId,
    vaultScope,
  });
  const ctrlRes = await gatewayApi(active.baseUrl, 'POST', '/control', { body: { control: 'user' }, callId, vaultScope });
  const ticket = await mintViewerTicket(active.baseUrl, { callId, vaultScope });

  const openSidebar = cfg.auto_open_on_handoff !== false;
  const preview = openSidebar ? await openSidebarPreview(ticket.viewerUrl, sessionId) : null;

  try {
    await cindy.send({ type: 'notify', text: `${title}：${message.slice(0, 140)}`, tone: 'warning' });
  } catch {}

  if (callId) {
    cardContexts.set(callId, {
      profile: target.id,
      label: target.label,
      backend: target.backend,
      repo: target.repo,
      repoStableId: target.repoStableId || '',
      branch: target.branch,
      port: target.port,
      vaultMode: target.vaultMode,
      vaultScope: target.vaultScope,
      sn: active.sn,
      baseUrl: active.baseUrl,
      viewerUrl: ticket.viewerUrl,
      title,
      message,
      url: targetUrl,
      sessionId,
      kind: 'handoff',
    });
    updateCard(
      callId,
      renderHandoffCard({ callId, label: target.label, title, message, url: targetUrl, viewerUrl: ticket.viewerUrl, state: 'waiting' }),
      195,
    );
  }

  if (args.wait === false) {
    return {
      ok: true,
      waiting: false,
      startedNew,
      navigatedUrl: targetUrl || null,
      control: ctrlRes.data?.control || 'user',
      revision: ctrlRes.data?.revision,
      viewerUrl: ticket.viewerUrl,
      previewOpened: Boolean(preview?.ok),
    };
  }

  const timeoutSec = Math.max(10, Math.min(600, Number(args.timeoutSeconds) || 300));
  const deadline = Date.now() + timeoutSec * 1000;
  let matched = false;
  let lastControl = ctrlRes.data || {};
  let pageInfo = null;

  while (Date.now() < deadline) {
    const sliceMs = Math.min(25000, Math.max(2000, deadline - Date.now()));
    sendProgress(callId, 1, 2, t('等待你在云桌面完成操作并交还控制权…', 'Waiting for you to finish and return control…'));
    try {
      const waitRes = await gatewayApi(
        active.baseUrl,
        'GET',
        `/control/wait?until=agent&timeoutMs=${sliceMs}`,
        { timeoutMs: sliceMs + 10000, callId, vaultScope },
      );
      if (waitRes.status === 200 && waitRes.data) {
        lastControl = waitRes.data;
        if (waitRes.data.matched || waitRes.data.control === 'agent') {
          matched = true;
          break;
        }
      }
    } catch {
      await sleep(1500);
    }
  }

  if (matched) {
    try {
      await gatewayApi(active.baseUrl, 'DELETE', `/overlay?id=${encodeURIComponent(handoffId)}`, { callId, vaultScope });
    } catch {}
    try {
      const ev = await gatewayApi(active.baseUrl, 'POST', '/browser', {
        body: { args: { action: 'evaluate', script: 'null', observe_current: true } },
        timeoutMs: 12000,
        callId,
        vaultScope,
      });
      if (ev.status === 200 && ev.data?.result) {
        pageInfo = { url: ev.data.result.url || '', title: ev.data.result.title || '' };
      }
    } catch {}
  }

  if (callId) {
    updateCard(
      callId,
      renderHandoffCard({
        callId,
        label: target.label,
        title,
        message,
        url: pageInfo?.url || targetUrl,
        viewerUrl: ticket.viewerUrl,
        state: matched ? 'returned' : 'timeout',
        pageTitle: pageInfo?.title || '',
      }),
      150,
    );
  }

  return {
    ok: matched,
    matched,
    timedOut: !matched,
    startedNew,
    navigatedUrl: targetUrl || null,
    control: lastControl.control || (matched ? 'agent' : 'user'),
    revision: lastControl.revision,
    page: pageInfo,
    viewerUrl: ticket.viewerUrl,
    previewOpened: Boolean(preview?.ok),
  };
}

async function opWebSearch(cfg, args = {}, { callId, sessionCtx } = {}) {
  const query = String(args.query || '').trim();
  if (!query) throw new PluginError('INVALID_ARGS', t('请提供非空搜索关键词 query。', 'query must be non-empty.'));
  const target = resolveTargetProfile(cfg, args, sessionCtx);
  await assertProfileOutboundAllowed(cfg, target, { callId, verifyPrivacy: true });
  const vaultScope = getIsolatedVaultScope(target);
  const active = await resolveActiveWorkspace(target, callId);
  const limit = Math.max(1, Math.min(10, Number(args.limit) || 6));
  const body = { query, limit };
  if (args.quiet || cfg.auto_overlay === false) body.quiet = true;
  const res = await gatewayApi(active.baseUrl, 'POST', '/web-search', { body, timeoutMs: 30000, callId, vaultScope });
  if (res.status !== 200) {
    throw new PluginError('SEARCH_FAILED', t(`网关搜索失败（HTTP ${res.status}）。`, `Gateway web search failed (HTTP ${res.status}).`));
  }
  return res.data;
}

async function opBrowser(cfg, args = {}, { callId, sessionCtx } = {}) {
  const target = resolveTargetProfile(cfg, args, sessionCtx);
  await assertProfileOutboundAllowed(cfg, target, { callId, verifyPrivacy: true });
  const vaultScope = getIsolatedVaultScope(target);
  const active = await resolveActiveWorkspace(target, callId);
  const payload = { ...args };
  delete payload.profile;
  delete payload.repo;
  delete payload.backend;
  if (payload.quiet === undefined && cfg.auto_overlay === false) {
    payload.quiet = true;
  }
  const res = await gatewayApi(active.baseUrl, 'POST', '/browser', {
    body: { args: payload },
    timeoutMs: vaultScope ? 115000 : 180000,
    callId,
    vaultScope,
  });
  if (res.status === 409) {
    throw new PluginError(
      'HUMAN_CONTROL_ACTIVE',
      t('云桌面正处于人工接管状态，请暂停操作并等待用户点击交还控制权。', 'Desktop is currently under human control (HTTP 409). Pause and wait for Return to Agent.'),
      res.data,
    );
  }
  if (res.status !== 200) {
    throw new PluginError('BROWSER_ERROR', t(`浏览器操作失败（HTTP ${res.status}）：${res.data?.error || ''}`, `Browser action failed (HTTP ${res.status}): ${res.data?.error || ''}`));
  }
  const out = res.data || {};
  const resultObj = out.result && typeof out.result === 'object' ? out.result : out;
  // Never call cindy.fetch({ as: 'media' }) for isolated Vault scopes (would inject global Cindy vault token!)
  if (resultObj.screenshot && !vaultScope) {
    const media = await fetchGatewayScreenshotAsMedia(active.baseUrl, resultObj.screenshot, {
      callId,
      label: `CloudDive browser ${payload.action || 'screenshot'}`,
    });
    if (media?.url) {
      out.xdt_image_urls = [media.url];
    }
  }
  return out;
}

async function opDesktop(cfg, args = {}, { callId, sessionCtx } = {}) {
  const target = resolveTargetProfile(cfg, args, sessionCtx);
  await assertProfileOutboundAllowed(cfg, target, { callId, verifyPrivacy: true });
  const vaultScope = getIsolatedVaultScope(target);
  const active = await resolveActiveWorkspace(target, callId);
  const payload = { ...args };
  delete payload.profile;
  delete payload.repo;
  delete payload.backend;
  if (payload.quiet === undefined && cfg.auto_overlay === false) {
    payload.quiet = true;
  }
  const res = await gatewayApi(active.baseUrl, 'POST', '/desktop', {
    body: { args: payload },
    timeoutMs: vaultScope ? 115000 : 180000,
    callId,
    vaultScope,
  });
  if (res.status === 409) {
    throw new PluginError(
      'HUMAN_CONTROL_ACTIVE',
      t('云桌面正处于人工接管状态，请暂停操作并等待用户点击交还控制权。', 'Desktop is currently under human control (HTTP 409).'),
      res.data,
    );
  }
  if (res.status !== 200) {
    throw new PluginError('DESKTOP_ERROR', t(`桌面操作失败（HTTP ${res.status}）：${res.data?.error || ''}`, `Desktop action failed (HTTP ${res.status}): ${res.data?.error || ''}`));
  }
  const out = res.data || {};
  const resultObj = out.result && typeof out.result === 'object' ? out.result : out;
  if (resultObj.screenshot && !vaultScope) {
    const media = await fetchGatewayScreenshotAsMedia(active.baseUrl, resultObj.screenshot, {
      callId,
      label: `CloudDive desktop ${payload.action || 'screenshot'}`,
    });
    if (media?.url) {
      out.xdt_image_urls = [media.url];
    }
  }
  return out;
}

async function opExec(cfg, args = {}, { callId, sessionCtx } = {}) {
  const command = String(args.command || '').trim();
  if (!command) throw new PluginError('INVALID_ARGS', t('请提供要执行的非空 command。', 'command must be non-empty.'));
  const target = resolveTargetProfile(cfg, args, sessionCtx);
  await assertProfileOutboundAllowed(cfg, target, { callId, verifyPrivacy: true });
  const vaultScope = getIsolatedVaultScope(target);
  const active = await resolveActiveWorkspace(target, callId);
  const timeoutSec = Math.max(1, Math.min(300, Number(args.timeoutSeconds) || 120));
  const res = await gatewayApi(active.baseUrl, 'POST', '/exec', {
    body: { command, cwd: args.cwd || '/workspace', timeoutMs: timeoutSec * 1000 },
    timeoutMs: vaultScope ? Math.min(115000, (timeoutSec + 10) * 1000) : Math.min(320000, (timeoutSec + 20) * 1000),
    callId,
    vaultScope,
  });
  if (res.status !== 200) {
    throw new PluginError('EXEC_FAILED', t(`容器命令执行失败（HTTP ${res.status}）。`, `Container exec failed (HTTP ${res.status}).`));
  }
  return res.data;
}

async function opSave(target, active, { force = false, restartChrome = true, willShutdown = false, reason = 'manual', callId } = {}) {
  const vaultScope = getIsolatedVaultScope(target);
  const res = await gatewayApi(active.baseUrl, 'POST', '/save', {
    body: { reason, force: Boolean(force), restartChrome: Boolean(restartChrome), willShutdown: Boolean(willShutdown) },
    timeoutMs: vaultScope ? 115000 : 180000,
    callId,
    vaultScope,
  });
  if (res.status !== 200 || !res.data?.ok) {
    throw new PluginError(
      'SAVE_FAILED',
      t(`加密存档失败（HTTP ${res.status}）：${res.data?.error || '请检查 restoreFailed 状态或日志'}`, `Encrypted save failed (HTTP ${res.status}): ${res.data?.error || ''}`),
      res.data,
    );
  }
  return { ...res.data, sn: active.sn };
}

async function opDown(target, { noSave = false, force = false, sn = '', all = false, allowSkippedSave = false, callId } = {}) {
  const cleanNoSave = parseStrictBoolean(noSave, 'noSave', false);
  const cleanForce = parseStrictBoolean(force, 'force', false);
  const cleanAll = parseStrictBoolean(all, 'all', false);
  const cleanAllowSkippedSave = parseStrictBoolean(allowSkippedSave, 'allowSkippedSave', false);
  const vaultScope = getIsolatedVaultScope(target);
  const reqSn = String(sn || '').trim();
  const stopAll = cleanAll;
  // Capture pre-delete pending obligation snapshots (id, gen) BEFORE calling listRunningWorkspaces so any concurrent
  // new pending obligation added during workspace listing is NEVER falsely settled by this teardown!
  const preDeleteCfg = await readKvConfig();
  const preDeleteObligations = getProfileObligations(preDeleteCfg, target.id).filter(
    (ob) => ob.fenceInvalid !== true && ob.legacyPartialMissingSourceInjectSeq !== true,
  );

  const { running } = await listRunningWorkspaces(target, callId);
  if (running.length === 0) {
    restartRequiredProfiles.delete(target.id);
    return { ok: true, alreadyStopped: true, backend: target.backend, repo: target.repo, stopped: [], deleted: [] };
  }

  let toStop;
  if (reqSn) {
    const exact = running.find((w) => w.sn === reqSn);
    if (!exact) {
      throw new PluginError(
        'INSTANCE_NOT_FOUND',
        t(
          `未找到运行中的目标实例 ${reqSn}（当前运行中：${running.map((w) => w.sn).join(', ')}）。`,
          `Target running instance '${reqSn}' not found (running: ${running.map((w) => w.sn).join(', ')}).`,
        ),
        { sn: reqSn, candidates: running.map((w) => ({ sn: w.sn, branch: w.branch, state: w.state, baseUrl: w.baseUrl || '' })) },
      );
    }
    toStop = [exact];
  } else if (running.length > 1 && !stopAll) {
    throw new PluginError(
      'MULTIPLE_RUNNING_INSTANCES',
      t(
        `仓库 ${target.repo} 当前存在 ${running.length} 台运行中实例（${running.map((w) => w.sn).join(', ')}），拒绝默认批量销毁；请明确指定目标 sn 或显式传入 all: true。`,
        `Repository ${target.repo} has ${running.length} running instances (${running.map((w) => w.sn).join(', ')}); refusing bulk teardown without explicit sn or all: true.`,
      ),
      {
        count: running.length,
        candidates: running.map((w) => ({ sn: w.sn, branch: w.branch, state: w.state, baseUrl: w.baseUrl || '' })),
      },
    );
  } else {
    toStop = stopAll ? running : [running[0]];
  }

  const stopped = [];
  const deleted = [];
  const deletePending = [];
  const deleteErrors = [];
  for (const w of toStop) {
    const preDeleteApplicableObs = preDeleteObligations
      .filter((ob) => isObligationPendingForSn(ob, w.sn))
      .map((ob) => ({ id: ob.id, gen: ob.gen }));
    if (!cleanNoSave) {
      if (!w.baseUrl) {
        throw new PluginError(
          'SAVE_REQUIRED_BEFORE_DOWN',
          t(
            `安全拦截：实例 ${w.sn} 缺少网关地址，无法执行关机前加密存档，已中止销毁以防数据丢失。如需跳过存档请显式传 noSave: true。`,
            `SAFETY REFUSAL: Workspace ${w.sn} has no gateway baseUrl for encrypted save before teardown; aborting destroy. Pass noSave: true explicitly to skip save.`,
          ),
          { sn: w.sn },
        );
      }
      sendProgress(callId, 1, 2, t(`正在为 ${w.sn} 执行加密存档…`, `Encrypt-saving ${w.sn} before teardown…`));
      let saveRes;
      try {
        saveRes = await opSave(target, w, { force: cleanForce, restartChrome: false, willShutdown: true, reason: 'down', callId });
      } catch (err) {
        throw new PluginError(
          'SAVE_REQUIRED_BEFORE_DOWN',
          t(
            `安全拦截：实例 ${w.sn} 关机前加密存档失败，已中止销毁：${err instanceof Error ? err.message : String(err)}`,
            `SAFETY REFUSAL: Encrypted save failed for ${w.sn} before teardown; aborting destroy: ${err instanceof Error ? err.message : String(err)}`,
          ),
          { sn: w.sn, cause: err?.code || 'SAVE_FAILED' },
        );
      }
      if (!saveRes || saveRes.ok !== true) {
        throw new PluginError(
          'SAVE_REQUIRED_BEFORE_DOWN',
          t(`安全拦截：实例 ${w.sn} 加密存档未返回明确 ok: true 回执，已中止销毁。`, `SAFETY REFUSAL: Encrypted save for ${w.sn} did not confirm ok: true; aborting destroy.`),
          { sn: w.sn, saveRes },
        );
      }
      if (saveRes.skipped === true && !cleanAllowSkippedSave) {
        throw new PluginError(
          'SAVE_SKIPPED_BEFORE_DOWN',
          t(
            `安全拦截：实例 ${w.sn} 关机前加密存档被跳过（reason=${saveRes.reason || 'skipped'}），尚未落盘，已中止销毁以防数据丢失。如需强制继续请显式传 allowSkippedSave: true 或 noSave: true。`,
            `SAFETY REFUSAL: Encrypted save for ${w.sn} was skipped (reason=${saveRes.reason || 'skipped'}) before teardown; aborting destroy. Pass allowSkippedSave: true or noSave: true explicitly to override.`,
          ),
          { sn: w.sn, reason: saveRes.reason || 'skipped', saveRes },
        );
      }
    }
    sendProgress(callId, 2, 2, t(`正在停止并销毁 ${w.sn}…`, `Stopping and destroying ${w.sn}…`));
    if (target.backend === 'github') {
      const delRes = await githubApi('DELETE', `/user/codespaces/${encodeURIComponent(w.sn)}`, { callId, vaultScope });
      if (delRes.status === 200 || delRes.status === 204) {
        stopped.push(w.sn);
        deleted.push(w.sn);
        for (const obMeta of preDeleteApplicableObs) {
          await markObligationSnClearedInKv(target.id, obMeta.id, obMeta.gen, w.sn, { terminalDeletedConfirmed: true });
        }
      } else if (delRes.status === 202) {
        // P1-B: HTTP 202 Accepted is NOT confirmed terminal deletion -> do NOT count in deleted, do NOT allow restart,
        // and do NOT prematurely settle revocation obligations!
        stopped.push(w.sn);
        deletePending.push(w.sn);
        deleteErrors.push({
          sn: w.sn,
          code: 'DELETE_ACCEPTED_NOT_CONFIRMED',
          status: 202,
          error: 'DELETE returned HTTP 202 Accepted; terminal deletion not yet confirmed',
        });
      } else {
        const stopRes = await githubApi('POST', `/user/codespaces/${encodeURIComponent(w.sn)}/stop`, { callId, vaultScope });
        if (![200, 202, 204].includes(stopRes.status)) {
          throw new PluginError('DOWN_FAILED', t(`销毁 Codespace ${w.sn} 失败（HTTP ${delRes.status}/${stopRes.status}）。`, `Failed to destroy Codespace ${w.sn}.`));
        }
        stopped.push(w.sn);
        deleteErrors.push({ sn: w.sn, error: `DELETE HTTP ${delRes.status} (stopped only)` });
      }
    } else {
      const stopRes = await cnbApi('POST', '/workspace/stop', { body: { sn: w.sn }, callId, vaultScope });
      if (![200, 204].includes(stopRes.status)) {
        throw new PluginError('DOWN_FAILED', t(`停止 CNB 实例 ${w.sn} 失败（HTTP ${stopRes.status}）。`, `Failed to stop CNB workspace ${w.sn}.`));
      }
      for (let i = 0; i < 15; i += 1) {
        const cur = await listRunningWorkspaces(target, callId);
        if (!cur.running.some((x) => x.sn === w.sn)) break;
        await sleep(1000);
      }
      let deleteOk = true;
      let deleteErr = '';
      let deleteErrCode = '';
      let deleteStatus = 0;
      try {
        const delRes = await cnbApi('POST', '/workspace/delete', { body: { sn: w.sn }, callId, vaultScope });
        deleteStatus = delRes.status;
        if (delRes.status === 202) {
          // P1-B: HTTP 202 Accepted is NOT confirmed terminal deletion -> do NOT count in deleted, do NOT allow restart,
          // and do NOT prematurely settle revocation obligations!
          deleteOk = false;
          deleteErrCode = 'DELETE_ACCEPTED_NOT_CONFIRMED';
          deleteErr = 'CNB workspace delete returned HTTP 202 Accepted; terminal deletion not yet confirmed';
          deletePending.push(w.sn);
        } else if (delRes.status !== 200 && delRes.status !== 204) {
          deleteOk = false;
          deleteErr = delRes.data?.error || delRes.data?.errmsg || delRes.data?.message || `HTTP ${delRes.status}`;
        } else if (delRes.data && typeof delRes.data === 'object') {
          const d = delRes.data;
          const hasNonZeroCode =
            (d.errcode !== undefined && d.errcode !== null && d.errcode !== 0 && d.errcode !== '0') ||
            (d.code !== undefined && d.code !== null && d.code !== 0 && d.code !== '0');
          const hasExplicitErr =
            d.ok === false ||
            d.success === false ||
            Boolean(d.error) ||
            Boolean(d.errmsg) ||
            hasNonZeroCode;
          if (hasExplicitErr) {
            deleteOk = false;
            deleteErr = String(
              d.error ||
                d.errmsg ||
                d.message ||
                (d.errcode !== undefined && d.errcode !== 0 ? `errcode=${d.errcode}` : '') ||
                (d.code !== undefined && d.code !== 0 ? `code=${d.code}` : '') ||
                'CNB workspace delete returned error payload',
            );
          }
        }
      } catch (err) {
        deleteOk = false;
        deleteErr = err instanceof Error ? err.message : String(err);
      }
      stopped.push(w.sn);
      if (deleteOk) {
        deleted.push(w.sn);
        for (const obMeta of preDeleteApplicableObs) {
          await markObligationSnClearedInKv(target.id, obMeta.id, obMeta.gen, w.sn, { terminalDeletedConfirmed: true });
        }
      } else {
        deleteErrors.push({
          sn: w.sn,
          ...(deleteErrCode ? { code: deleteErrCode } : {}),
          ...(deleteStatus ? { status: deleteStatus } : {}),
          error: deleteErr,
        });
      }
    }
  }
  restartRequiredProfiles.delete(target.id);
  void publishStatusbarContribution({ running: false, backend: target.backend, label: target.label });
  return {
    ok: deleteErrors.length === 0,
    alreadyStopped: false,
    backend: target.backend,
    repo: target.repo,
    stopped,
    deleted,
    ...(deletePending.length > 0 ? { deletePending } : {}),
    ...(deleteErrors.length > 0
      ? {
          deleteErrors,
          error: t(
            `实例已停止但删除未确认完成：${deleteErrors.map((e) => `${e.sn} (${e.error})`).join(', ')}`,
            `Workspace stopped but delete not confirmed: ${deleteErrors.map((e) => `${e.sn} (${e.error})`).join(', ')}`,
          ),
        }
      : {}),
  };
}

async function opRestartWithSpec(cfg, args = {}, ctx = {}) {
  const target = resolveTargetProfile(cfg, args, ctx.sessionCtx);
  await assertProfileOutboundAllowed(cfg, target, { callId: ctx.callId, verifyPrivacy: true });
  const downRes = await opDown(target, {
    noSave: parseStrictBoolean(args.noSave, 'noSave', false),
    force: parseStrictBoolean(args.force, 'force', false),
    allowSkippedSave: parseStrictBoolean(args.allowSkippedSave, 'allowSkippedSave', false),
    sn: typeof args.sn === 'string' ? args.sn : '',
    all: parseStrictBoolean(args.all, 'all', false),
    callId: ctx.callId,
  });
  if (!downRes || downRes.ok !== true) {
    throw new PluginError(
      'DOWN_FAILED',
      downRes?.error || t('旧实例停止/销毁阶段未完全成功，已中止重新拉起以免残留孤儿实例。', 'Teardown failed during restart; aborting new launch.'),
      { downRes },
    );
  }
  const hasNamedProfile = (Array.isArray(cfg.profiles) ? cfg.profiles : []).some((p) => p.id === target.id);
  return opUp(
    cfg,
    hasNamedProfile
      ? { ...args, profile: target.id, autoBootstrap: false }
      : { ...args, repo: target.repo, backend: target.backend, autoBootstrap: false },
    ctx,
  );
}

async function opArchives(target, { callId } = {}) {
  const vaultScope = getIsolatedVaultScope(target);
  if (target.backend === 'github') {
    const [owner, name] = splitGithubRepo(target.repo);
    const res = await githubApi('GET', `/repos/${owner}/${name}/releases/tags/${encodeURIComponent(target.stateTag)}`, { callId, vaultScope });
    if (res.status === 404) {
      return { ok: true, backend: 'github', repo: target.repo, tag: target.stateTag, archives: [] };
    }
    if (res.status !== 200) {
      throw new PluginError('ARCHIVES_FAILED', t(`读取 GitHub Release 存档失败（HTTP ${res.status}）。`, `Failed to read GitHub archives (HTTP ${res.status}).`));
    }
    const assets = Array.isArray(res.data?.assets) ? res.data.assets : [];
    return {
      ok: true,
      backend: 'github',
      repo: target.repo,
      tag: target.stateTag,
      archives: assets.map((a) => ({ name: a.name, size: a.size, updatedAt: a.updated_at || a.created_at })),
    };
  }

  const res = await cnbApi('GET', `/${encodeSlugPath(target.repo)}/-/releases?page=1&page_size=20`, { callId, vaultScope });
  if (res.status !== 200) {
    throw new PluginError('ARCHIVES_FAILED', t(`读取 CNB Release 存档失败（HTTP ${res.status}）。`, `Failed to read CNB archives (HTTP ${res.status}).`));
  }
  const list = Array.isArray(res.data) ? res.data : Array.isArray(res.data?.data) ? res.data.data : [];
  const rel = list.find((r) => r.tag_name === target.stateTag);
  const assets = Array.isArray(rel?.assets) ? rel.assets : [];
  return {
    ok: true,
    backend: 'cnb',
    repo: target.repo,
    tag: target.stateTag,
    archives: assets.map((a) => ({ name: a.name, size: a.size, updatedAt: a.updated_at || a.created_at })),
  };
}

async function opDoctor(cfg, args = {}, { callId, sessionCtx } = {}) {
  const diag = await buildReadinessDiagnostics(cfg, args);
  const checks = [];

  const anyBackendCredReady =
    diag.backends.cnb.tokenReady || diag.backends.github.ghCliAvailable || diag.backends.github.patReady;
  const secretsChecked = diag.secretsEndpointAvailable || diag.pluginHome.activeVaultProvider === 'local-vault';
  checks.push({
    id: 'secrets',
    ok: secretsChecked ? Boolean(anyBackendCredReady && diag.secrets.clouddive_api_token) : true,
    detail: secretsChecked
      ? t(
          `CNB(token=${diag.backends.cnb.tokenReady ? '✓' : '✗'}, gitSync=${diag.backends.cnb.gitSyncReady ? '✓' : '✗'}) · GitHub(gh=${diag.backends.github.ghCliAvailable ? '✓' : '✗'}, pat=${diag.backends.github.patReady ? '✓' : '✗'}) · 网关口令=${diag.secrets.clouddive_api_token ? '✓' : '✗'} · 存档密钥=${diag.secrets.archive_key ? '✓' : '✗'}`,
          `CNB(token=${diag.backends.cnb.tokenReady ? 'ok' : 'missing'}, gitSync=${diag.backends.cnb.gitSyncReady ? 'ok' : 'missing'}) · GitHub(gh=${diag.backends.github.ghCliAvailable ? 'ok' : 'missing'}, pat=${diag.backends.github.patReady ? 'ok' : 'missing'}) · gatewayToken=${diag.secrets.clouddive_api_token ? 'ok' : 'missing'} · archiveKey=${diag.secrets.archive_key ? 'ok' : 'missing'}`,
        )
      : t('宿主 /secrets 摘要不可用，将通过后续 API 连通性校验。', 'Host /secrets probe unavailable; verified via API checks.'),
  });

  checks.push({
    id: 'plugin_home',
    ok: Boolean(diag.pluginHome.vaultHealthy),
    detail: t(
      `目录 ${diag.pluginHome.path}（${diag.pluginHome.initialized ? '已初始化' : '待初始化'}）· Vault=${diag.pluginHome.activeVaultProvider}/${diag.pluginHome.vaultMode}（${diag.pluginHome.vaultHealthy ? '健康' : '异常'}）${diag.pluginHome.isolatedScopeCount ? ` · 隔离域 ${diag.pluginHome.isolatedScopeCount} 个` : ''}`,
      `Home ${diag.pluginHome.path} (${diag.pluginHome.initialized ? 'initialized' : 'not initialized'}) · Vault=${diag.pluginHome.activeVaultProvider}/${diag.pluginHome.vaultMode} (${diag.pluginHome.vaultHealthy ? 'healthy' : 'unhealthy'})${diag.pluginHome.isolatedScopeCount ? ` · ${diag.pluginHome.isolatedScopeCount} isolated scope(s)` : ''}`,
    ),
  });

  let target = null;
  try {
    target = resolveTargetProfile(cfg, args, sessionCtx);
    const vTag = target.vaultMode === 'isolated' ? `isolated:${target.vaultScope}` : 'global';
    checks.push({ id: 'profile', ok: true, detail: `${target.label} (${target.backend} · ${target.repo} · ${target.cpus}c · ${target.resolution} · vault=${vTag})` });
  } catch (err) {
    checks.push({ id: 'profile', ok: false, code: err.code || 'PROFILE_NOT_CONFIGURED', detail: diag.nextStep.summary });
    return {
      ok: false,
      configured: false,
      defaultBackend: cfg.default_backend || 'cnb',
      pluginVersion: PLUGIN_VERSION,
      backends: diag.backends,
      secrets: diag.secrets,
      secretsEndpointAvailable: diag.secretsEndpointAvailable,
      pluginHome: diag.pluginHome,
      nextStep: diag.nextStep,
      checks,
    };
  }

  const vaultScope = getIsolatedVaultScope(target);
  if (vaultScope) {
    try {
      const scRes = await cindy.node.request({
        method: 'vault/scope_status',
        params: { scope: vaultScope },
        timeoutMs: 12000,
      });
      if (!scRes?.ok || !scRes.result) {
        checks.push({
          id: 'vault_scope',
          ok: false,
          code: 'VAULT_SCOPE_NOT_FOUND',
          detail: scRes?.message || t(`隔离 Vault 域「${vaultScope}」不可用。`, `Isolated Vault scope '${vaultScope}' unavailable.`),
        });
      } else {
        const sr = scRes.result;
        const needKey = target.backend === 'github' ? 'github_token' : 'cnb_token';
        const hasPlatform = Boolean(sr.keys?.[needKey]);
        const hasGw = Boolean(sr.keys?.clouddive_api_token);
        const scopeOk = Boolean(sr.healthy && hasPlatform && hasGw);
        checks.push({
          id: 'vault_scope',
          ok: scopeOk,
          detail: t(
            `独立 Vault 域「${vaultScope}」（${sr.mode} · ${sr.healthy ? '健康' : '异常'}）· ${needKey}=${hasPlatform ? '✓' : '✗'} · 网关口令=${hasGw ? '✓' : '✗'} · 存档密钥=${sr.keys?.archive_key ? '✓' : '✗'}`,
            `Isolated Vault '${vaultScope}' (${sr.mode} · ${sr.healthy ? 'healthy' : 'unhealthy'}) · ${needKey}=${hasPlatform ? 'ok' : 'missing'} · gateway=${hasGw ? 'ok' : 'missing'} · archiveKey=${sr.keys?.archive_key ? 'ok' : 'missing'}`,
          ),
        });
      }
    } catch (err) {
      checks.push({ id: 'vault_scope', ok: false, code: err.code || 'VAULT_ERROR', detail: err instanceof Error ? err.message : String(err) });
    }
  }

  let outboundGatePassed = false;
  try {
    await assertProfileOutboundAllowed(cfg, target, { callId, verifyPrivacy: false });
    const priv = await verifyPrivateRepo(target, callId);
    checks.push({ id: 'repo_privacy', ok: true, detail: `${target.repo} (${priv.visibility})` });
    outboundGatePassed = true;
  } catch (err) {
    const checkId =
      err?.code === 'SECRETS_SYNC_PENDING' ||
      err?.code === 'SECRET_BINDING_UNVERIFIED' ||
      err?.code === 'UNBOUND_REPO_REQUIRES_ATTACH' ||
      err?.code === 'EXISTING_REPO_REQUIRES_SECRET_CHOICE'
        ? 'outbound_gate'
        : 'repo_privacy';
    checks.push({ id: checkId, ok: false, code: err.code, detail: err.message });
  }

  // Unified outbound gate: when privacy / pending / binding / repoStableId fails,
  // return redacted local diagnostics immediately with ZERO listRunningWorkspaces, ZERO /health, ZERO /status, ZERO tickets!
  if (!outboundGatePassed) {
    return {
      ok: false,
      configured: true,
      profile: target.id,
      backend: target.backend,
      repo: target.repo,
      vaultMode: target.vaultMode,
      vaultScope: target.vaultScope,
      pluginVersion: PLUGIN_VERSION,
      backends: diag.backends,
      secrets: diag.secrets,
      secretsEndpointAvailable: diag.secretsEndpointAvailable,
      pluginHome: diag.pluginHome,
      nextStep: diag.nextStep,
      checks,
    };
  }

  try {
    const { running } = await listRunningWorkspaces(target, callId);
    if (running.length === 0) {
      checks.push({ id: 'workspace', ok: true, status: 'idle', detail: t('当前无运行中实例（按需唤醒）', 'No running workspace (on-demand)') });
    } else {
      const w = running[0];
      const hRes = await gatewayApi(w.baseUrl, 'GET', '/health', { timeoutMs: 8000, callId, vaultScope });
      const sRes = await gatewayApi(w.baseUrl, 'GET', '/status', { timeoutMs: 8000, callId, vaultScope });
      const gwOk = hRes.status === 200 && sRes.status === 200;
      checks.push({
        id: 'workspace',
        ok: gwOk,
        status: gwOk ? 'running' : 'degraded',
        sn: w.sn,
        resolution: hRes.data?.resolution || '',
        imageSha: hRes.data?.imageSha || '',
        restoreFailed: Boolean(hRes.data?.restoreFailed),
        detail: gwOk
          ? `${w.sn} · ${hRes.data?.resolution || '?'} · ${sRes.data?.cpus || target.cpus}c · ${hRes.data?.displayBackend || '?'} · sha=${String(hRes.data?.imageSha || '').slice(0, 8)}`
          : t(`网关状态异常（health=${hRes.status}, status=${sRes.status}；请核对 CLOUDDIVE_API_TOKEN）`, `Gateway check failed (health=${hRes.status}, status=${sRes.status}; verify CLOUDDIVE_API_TOKEN)`),
      });
    }
  } catch (err) {
    checks.push({ id: 'workspace', ok: false, code: err.code, detail: err.message });
  }

  return {
    ok: checks.every((c) => c.ok),
    configured: true,
    profile: target.id,
    backend: target.backend,
    repo: target.repo,
    vaultMode: target.vaultMode,
    vaultScope: target.vaultScope,
    pluginVersion: PLUGIN_VERSION,
    backends: diag.backends,
    secrets: diag.secrets,
    secretsEndpointAvailable: diag.secretsEndpointAvailable,
    pluginHome: diag.pluginHome,
    nextStep: diag.nextStep,
    checks,
  };
}

async function opManage(cfg, args = {}, { callId, sessionId, sessionCtx } = {}) {
  const op = String(args.operation || '').trim().toLowerCase();
  if (op === 'doctor') return opDoctor(cfg, args, { callId, sessionCtx });
  if (op === 'update_spec') return opUpdateSpec(cfg, args, { callId, sessionCtx });

  const target = resolveTargetProfile(cfg, args, sessionCtx);
  await assertProfileOutboundAllowed(cfg, target, { callId, verifyPrivacy: true });
  const vaultScope = getIsolatedVaultScope(target);
  if (op === 'archives') return opArchives(target, { callId });
  if (op === 'down') {
    return opDown(target, {
      noSave: parseStrictBoolean(args.noSave, 'noSave', false),
      force: parseStrictBoolean(args.force, 'force', false),
      allowSkippedSave: parseStrictBoolean(args.allowSkippedSave, 'allowSkippedSave', false),
      sn: typeof args.sn === 'string' ? args.sn : '',
      all: parseStrictBoolean(args.all, 'all', false),
      callId,
    });
  }

  const reqSn = typeof args.sn === 'string' ? args.sn.trim() : '';
  const active = await resolveActiveWorkspace(target, callId, { sn: reqSn });
  if (op === 'save') {
    return opSave(target, active, { force: parseStrictBoolean(args.force, 'force', false), restartChrome: true, willShutdown: false, reason: 'manual', callId });
  }
  if (op === 'set_resolution') {
    const cleanSpec = normalizeResolution(args.resolution);
    if (!cleanSpec) throw new PluginError('INVALID_ARGS', t('请提供目标分辨率 resolution（如 1920x1080）。', 'Provide target resolution (e.g. 1920x1080).'));
    const concreteRes = resolveConcreteResolution(cleanSpec, active.cpus || target.cpus);
    const res = await gatewayApi(active.baseUrl, 'POST', '/resolution', { body: { resolution: concreteRes }, timeoutMs: 20000, callId, vaultScope });
    if (res.status === 501) {
      throw new PluginError('RESTART_REQUIRED', res.data?.error || t('当前 Xvfb 后端不支持热切，请调整设置后重启实例。', 'Live resize unavailable on Xvfb; restart required.'), res.data);
    }
    if (res.status !== 200 || !res.data?.ok) {
      throw new PluginError('RESIZE_FAILED', res.data?.error || t(`切换分辨率失败（HTTP ${res.status}）。`, `Resolution switch failed (HTTP ${res.status}).`));
    }
    return res.data;
  }
  if (op === 'control') {
    const owner = String(args.owner || 'status').trim().toLowerCase();
    if (owner === 'status') return (await gatewayApi(active.baseUrl, 'GET', '/control', { callId, vaultScope })).data;
    if (owner !== 'user' && owner !== 'agent') {
      throw new PluginError('INVALID_ARGS', t('owner 只能为 status / user / agent。', 'owner must be status, user, or agent.'));
    }
    return (await gatewayApi(active.baseUrl, 'POST', '/control', { body: { control: owner }, callId, vaultScope })).data;
  }
  if (op === 'overlay') {
    const ov = args.overlay && typeof args.overlay === 'object' ? args.overlay : { type: 'list' };
    const ovType = String(ov.type || 'list').toLowerCase();
    if (ovType === 'list') return (await gatewayApi(active.baseUrl, 'GET', '/overlay', { callId, vaultScope })).data;
    if (ovType === 'clear') {
      const q = ov.id ? `?id=${encodeURIComponent(ov.id)}` : '';
      return (await gatewayApi(active.baseUrl, 'DELETE', `/overlay${q}`, { callId, vaultScope })).data;
    }
    return (await gatewayApi(active.baseUrl, 'POST', '/overlay', { body: ov, callId, vaultScope })).data;
  }
  if (op === 'packages') {
    const pAct = String(args.packageAction || 'list').toLowerCase();
    if (pAct === 'list') return (await gatewayApi(active.baseUrl, 'GET', '/packages', { callId, vaultScope })).data;
    if (pAct === 'sync') return (await gatewayApi(active.baseUrl, 'POST', '/packages/sync', { body: {}, timeoutMs: vaultScope ? 115000 : 180000, callId, vaultScope })).data;
    const specs = Array.isArray(args.specs) ? args.specs.map((s) => String(s).trim()).filter(Boolean) : [];
    if (specs.length === 0) throw new PluginError('INVALID_ARGS', t('请提供至少一个软件包 spec（如 apt:htop）。', 'Provide at least one package spec (e.g. apt:htop).'));
    if (pAct === 'install') return (await gatewayApi(active.baseUrl, 'POST', '/packages/install', { body: { specs, persist: true }, timeoutMs: vaultScope ? 115000 : 180000, callId, vaultScope })).data;
    if (pAct === 'remove') return (await gatewayApi(active.baseUrl, 'POST', '/packages/remove', { body: { specs, uninstall: false }, timeoutMs: vaultScope ? 115000 : 120000, callId, vaultScope })).data;
    throw new PluginError('INVALID_ARGS', `Unknown packageAction: ${pAct}`);
  }
  if (op === 'files') {
    if (!sessionCtx?.workdir_is_local || !sessionCtx?.workdir) {
      throw new PluginError('WORKDIR_NOT_LOCAL', t('当前任务工作目录不是本机目录，无法执行本机文件传输。', 'Current session workdir is not local; local file transfer is unavailable.'));
    }
    const fAct = String(args.fileAction || '').toLowerCase();
    const localPath = String(args.localPath || '').trim();
    const remotePath = String(args.remotePath || '').trim();
    if (!localPath || !remotePath.startsWith('/')) {
      throw new PluginError('INVALID_ARGS', t('files 操作需提供相对本机路径 localPath 与容器绝对路径 remotePath（如 /workspace/a.txt）。', 'files requires relative localPath and absolute container remotePath.'));
    }
    if (fAct === 'upload') {
      const readRes = await cindy.node.request({
        method: 'local/read_workdir_file',
        params: { workdir: sessionCtx.workdir, localPath },
        callId,
        cancelWithCall: Boolean(callId),
      });
      if (!readRes?.ok) throw new PluginError('LOCAL_READ_FAILED', readRes?.message || 'Failed to read local file.');
      const putRes = await gatewayApi(active.baseUrl, 'PUT', `/file?path=${encodeURIComponent(remotePath)}`, {
        body: readRes.result.content,
        headers: { 'Content-Type': 'application/octet-stream' },
        timeoutMs: 60000,
        callId,
        vaultScope,
      });
      if (putRes.status < 200 || putRes.status >= 300) {
        throw new PluginError('UPLOAD_FAILED', t(`上传失败（HTTP ${putRes.status}）。`, `Upload failed (HTTP ${putRes.status}).`));
      }
      return { ok: true, direction: 'upload', localPath: readRes.result.localPath, remotePath, bytes: readRes.result.bytes };
    }
    if (fAct === 'download') {
      if (sessionCtx.workdir_is_read_only) {
        throw new PluginError('WORKDIR_READ_ONLY', t('当前会话工作目录为只读模式，禁止写入本机文件。', 'Current workdir is read-only; cannot write downloaded file.'));
      }
      const dlRes = await gatewayApi(active.baseUrl, 'GET', `/file?path=${encodeURIComponent(remotePath)}`, {
        timeoutMs: 60000,
        callId,
        vaultScope,
      });
      if (dlRes.status !== 200) {
        throw new PluginError('DOWNLOAD_FAILED', t(`下载失败（HTTP ${dlRes.status}）。`, `Download failed (HTTP ${dlRes.status}).`));
      }
      const actualBytes = utf8ToBytes(String(dlRes.rawBody || '')).length;
      const clKey = Object.keys(dlRes.headers || {}).find((k) => k.toLowerCase() === 'content-length');
      const ceKey = Object.keys(dlRes.headers || {}).find((k) => k.toLowerCase() === 'content-encoding');
      const ceVal = ceKey ? String(dlRes.headers[ceKey] || '').trim().toLowerCase() : '';
      const clRaw = clKey ? String(dlRes.headers[clKey] || '').trim() : '';
      const expectedBytes =
        typeof dlRes.expectedBytes === 'number'
          ? dlRes.expectedBytes
          : (!ceVal || ceVal === 'identity') && /^\d+$/.test(clRaw)
            ? Number(clRaw)
            : null;
      if (dlRes.truncated === true || (expectedBytes !== null && actualBytes !== expectedBytes)) {
        throw new PluginError(
          'DOWNLOAD_TRUNCATED',
          t(
            `下载响应被截断或长度不完整（实际 ${actualBytes} B${expectedBytes !== null ? `，声明 ${expectedBytes} B` : ''}），已拒绝写入并保护本机原文件。`,
            `Download response was truncated or incomplete (received ${actualBytes} B${expectedBytes !== null ? `, expected ${expectedBytes} B` : ''}); refusing to overwrite local file.`,
          ),
          { truncated: Boolean(dlRes.truncated), receivedBytes: actualBytes, expectedBytes },
        );
      }
      const writeRes = await cindy.node.request({
        method: 'local/write_workdir_file',
        params: {
          workdir: sessionCtx.workdir,
          localPath,
          content: dlRes.rawBody,
          truncated: false,
          ...(expectedBytes !== null ? { expectedBytes } : {}),
          overwrite: args.overwrite !== false,
        },
        callId,
        cancelWithCall: Boolean(callId),
      });
      if (!writeRes?.ok) throw new PluginError(writeRes?.errorCode || 'LOCAL_WRITE_FAILED', writeRes?.message || 'Failed to write local file.');
      return { ok: true, direction: 'download', remotePath, localPath: writeRes.result.localPath, bytes: writeRes.result.bytes };
    }
    throw new PluginError('INVALID_ARGS', t('fileAction 仅支持 upload 或 download。', 'fileAction must be upload or download.'));
  }

  throw new PluginError('INVALID_ARGS', t(`不支持的管理操作：${op}`, `Unsupported operation: ${op}`));
}

// ---------------------------------------------------------------------------
// App-Only Popover Tools (ui/quick-browser.html)
// ---------------------------------------------------------------------------

function wrapMcpToolResult(payload, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
    ...(isError ? { isError: true } : {}),
  };
}

async function opUiState(cfg, args = {}, { callId, sessionCtx } = {}) {
  const effectiveCtx = sessionCtx || {
    session_id: args.sessionId || '',
    workdir: args.workingDir || '',
  };
  const profiles = (cfg.profiles || []).map((p) => {
    const vMode = p.vaultMode === 'isolated' ? 'isolated' : 'inherit';
    return {
      id: p.id,
      label: p.label || p.id,
      backend: p.backend || 'cnb',
      repo: p.repo,
      cpus: normalizeCpus(p.cpus ?? cfg.default_cpus ?? 4, 4),
      resolution: p.resolution || cfg.default_resolution || DEFAULT_RESOLUTION,
      vaultMode: vMode,
      vaultScope: vMode === 'isolated' ? (p.vaultScope || '') : DEFAULT_VAULT_SCOPE,
      isDefault: p.id === cfg.defaultProfileId,
      restartRequired: restartRequiredProfiles.has(p.id),
      sessionBinding: p.sessionBinding || '',
    };
  });

  if (profiles.length === 0) {
    return {
      ok: true,
      configured: false,
      defaultBackend: cfg.default_backend || 'cnb',
      defaultProfileId: '',
      activeProfile: null,
      profiles: [],
      running: false,
    };
  }

  // NEVER silently discard a stale/non-existent explicit profileId; resolveTargetProfile throws PROFILE_NOT_FOUND!
  const target = resolveTargetProfile(
    cfg,
    {
      ...(args.profile !== undefined ? { profile: args.profile } : {}),
      ...(args.repo !== undefined ? { repo: args.repo } : {}),
      ...(args.backend !== undefined ? { backend: args.backend } : {}),
    },
    effectiveCtx,
  );
  const vaultScope = getIsolatedVaultScope(target);
  let ws = null;
  let health = null;
  let gatewayStatus = null;
  let statusError = '';
  let statusErrorCode = '';
  try {
    await assertProfileOutboundAllowed(cfg, target, { callId, verifyPrivacy: true });
    const { running } = await listRunningWorkspaces(target, callId);
    if (running.length > 0) {
      ws = running[0];
      if (ws.baseUrl) {
        const [hRes, sRes] = await Promise.all([
          gatewayApi(ws.baseUrl, 'GET', '/health', { timeoutMs: 6000, callId, vaultScope }).catch(() => null),
          gatewayApi(ws.baseUrl, 'GET', '/status', { timeoutMs: 6000, callId, vaultScope }).catch(() => null),
        ]);
        if (hRes?.status === 200) health = hRes.data;
        if (sRes?.status === 200) gatewayStatus = sRes.data;
      }
    }
  } catch (err) {
    statusError = err instanceof Error ? err.message : String(err);
    if (err instanceof PluginError && err.code) statusErrorCode = err.code;
  }

  const isRunning = Boolean(ws);
  void publishStatusbarContribution({ running: isRunning, backend: target.backend, label: target.label });

  return {
    ok: true,
    configured: true,
    defaultBackend: cfg.default_backend || 'cnb',
    defaultProfileId: cfg.defaultProfileId || '',
    profileStrategy: cfg.profile_strategy || 'default',
    profiles,
    activeProfile: {
      id: target.id,
      label: target.label,
      backend: target.backend,
      repo: target.repo,
      vaultMode: target.vaultMode,
      vaultScope: target.vaultScope,
      cpus: Number(gatewayStatus?.cpus || target.cpus || 4),
      resolution: health?.resolution || gatewayStatus?.resolution || target.resolution,
      resolutionSwitchable: Boolean(health?.resolutionSwitchable),
      displayBackend: health?.displayBackend || '',
      restoreFailed: Boolean(health?.restoreFailed),
      restartRequired: restartRequiredProfiles.has(target.id),
      sn: ws?.sn || '',
      idleText: isRunning ? formatIdleMinutes(gatewayStatus?.idleMs ?? health?.idleMs, gatewayStatus?.idleTimeoutMs ?? health?.idleTimeoutMs) : '',
    },
    running: isRunning,
    presets: PRESET_RESOLUTIONS,
    ...(target.pendingSecretsSync?.required ? { pendingSecretsSync: target.pendingSecretsSync } : {}),
    ...(statusError ? { statusError } : {}),
    ...(statusErrorCode ? { statusErrorCode } : {}),
  };
}

async function opUiAction(cfg, args = {}, { callId, sessionId, sessionCtx } = {}) {
  const act = String(args.action || '').trim().toLowerCase();
  const effSessionId = String(args.sessionId || sessionId || '').trim() || undefined;
  const ctx = { callId, sessionId: effSessionId, sessionCtx };

  if (act === 'browse') {
    return opBrowseUrl(cfg, { profile: args.profile, repo: args.repo, backend: args.backend, branch: args.branch, url: args.url }, ctx);
  }
  if (act === 'up') {
    const upArgs = {
      ...(args.profile !== undefined ? { profile: args.profile } : {}),
      ...(args.repo !== undefined ? { repo: args.repo } : {}),
      ...(args.backend !== undefined ? { backend: args.backend } : {}),
      ...(args.branch !== undefined ? { branch: args.branch } : {}),
      ...(args.owner !== undefined ? { owner: args.owner } : {}),
      ...(args.autoBootstrap !== undefined ? { autoBootstrap: args.autoBootstrap } : {}),
      ...(args.createNew !== undefined ? { createNew: args.createNew } : {}),
      openViewer: args.openViewer !== undefined ? args.openViewer : true,
    };
    return opUp(cfg, upArgs, { ...ctx, allowAutoBootstrap: true });
  }
  if (act === 'open_viewer') {
    return opOpenViewer(cfg, { profile: args.profile, repo: args.repo, backend: args.backend, branch: args.branch, openInSidebar: true }, ctx);
  }
  if (act === 'set_resolution') {
    return opManage(cfg, { operation: 'set_resolution', profile: args.profile, repo: args.repo, backend: args.backend, branch: args.branch, resolution: args.resolution }, ctx);
  }
  if (act === 'save') {
    return opManage(cfg, { operation: 'save', profile: args.profile, repo: args.repo, backend: args.backend, branch: args.branch, sn: typeof args.sn === 'string' ? args.sn : '', force: args.force }, ctx);
  }
  if (act === 'down') {
    return opManage(
      cfg,
      {
        operation: 'down',
        profile: args.profile,
        repo: args.repo,
        backend: args.backend,
        branch: args.branch,
        sn: args.sn,
        all: args.all,
        noSave: args.noSave,
        force: args.force,
        allowSkippedSave: args.allowSkippedSave,
      },
      ctx,
    );
  }
  if (act === 'restart_with_spec') {
    return opRestartWithSpec(
      cfg,
      {
        profile: args.profile,
        repo: args.repo,
        backend: args.backend,
        branch: args.branch,
        sn: args.sn,
        all: args.all,
        noSave: args.noSave,
        force: args.force,
        allowSkippedSave: args.allowSkippedSave,
        openViewer: true,
      },
      ctx,
    );
  }
  if (act === 'set_default') {
    const pid = String(args.profile || '').trim();
    let chosenProf = null;
    await mutateKvConfig((latestCfg) => {
      chosenProf = (latestCfg.profiles || []).find((p) => p.id === pid) || null;
      if (!chosenProf) throw new PluginError('PROFILE_NOT_FOUND', t(`未找到档案：${pid}`, `Profile not found: ${pid}`));
      return { ...latestCfg, defaultProfileId: chosenProf.id, default_backend: chosenProf.backend || latestCfg.default_backend };
    });
    bc?.postMessage({ type: 'settings-changed' });
    return { ok: true, defaultProfileId: chosenProf.id, backend: chosenProf.backend };
  }
  if (act === 'bind_session') {
    const pid = String(args.profile || '').trim();
    if (!effSessionId) throw new PluginError('NO_SESSION', t('当前无有效任务会话可绑定。', 'No active session available to bind.'));
    await mutateKvConfig((latestCfg) => {
      const nextProfiles = (latestCfg.profiles || []).map((p) => {
        if (p.id === pid) return { ...p, sessionBinding: effSessionId };
        if (p.sessionBinding === effSessionId) return { ...p, sessionBinding: '' };
        return p;
      });
      return { ...latestCfg, profile_strategy: 'by-session', profiles: nextProfiles };
    });
    bc?.postMessage({ type: 'settings-changed' });
    return { ok: true, profile: pid, sessionId: effSessionId, profileStrategy: 'by-session' };
  }
  throw new PluginError('INVALID_ARGS', `Unknown ui action: ${act}`);
}

// ---------------------------------------------------------------------------
// Card Action Handler (interactive buttons in chat cards)
// ---------------------------------------------------------------------------

async function handleCardAction(msg) {
  const clickId = msg.clickId;
  const ack = (status, note) => {
    if (!clickId) return;
    try {
      cindy.send({ type: 'card-action-ack', clickId, status, ...(note ? { note } : {}) });
    } catch {}
  };

  const actionStr = String(msg.actionId || '');
  const sepIdx = actionStr.indexOf(':');
  const action = sepIdx >= 0 ? actionStr.slice(0, sepIdx) : actionStr;
  const ctxKey = sepIdx >= 0 ? decodeURIComponent(actionStr.slice(sepIdx + 1)) : msg.callId;
  const cardCtx = cardContexts.get(ctxKey) || cardContexts.get(msg.callId);

  if (!cardCtx) {
    ack('rejected', t('该卡片上下文已过期，请刷新状态或重新打开云桌面。', 'Card context expired. Refresh status or reopen desktop.'));
    return;
  }

  ack('accepted');

  try {
    // Re-read latest /kv on EVERY card click: verify profile still exists, matches cardCtx identity & vault,
    // passes unified outbound gate (non-pending, private, repoStableId), and matches live platform sn + baseUrl!
    const latestCfg = await readKvConfig();
    const prof = (Array.isArray(latestCfg.profiles) ? latestCfg.profiles : []).find((p) => p.id === cardCtx.profile);
    if (!prof) {
      ack('rejected', t('该卡片绑定的档案已被删除，请重新打开云桌面。', 'Card profile no longer exists; reopen desktop.'));
      return;
    }
    const cardVaultMode = cardCtx.vaultMode === 'isolated' ? 'isolated' : 'inherit';
    const cardVaultScope = cardVaultMode === 'isolated' ? String(cardCtx.vaultScope || '').trim() : DEFAULT_VAULT_SCOPE;
    const profVaultMode = prof.vaultMode === 'isolated' ? 'isolated' : 'inherit';
    const profVaultScope = profVaultMode === 'isolated' ? String(prof.vaultScope || '').trim() : DEFAULT_VAULT_SCOPE;
    const cardRepoNorm = normalizeRepoSlug(cardCtx.repo).toLowerCase();
    const profRepoNorm = normalizeRepoSlug(prof.repo).toLowerCase();
    if (
      (prof.backend || 'cnb') !== (cardCtx.backend || 'cnb') ||
      profRepoNorm !== cardRepoNorm ||
      profVaultMode !== cardVaultMode ||
      profVaultScope !== cardVaultScope ||
      (cardCtx.repoStableId && prof.repoStableId && cardCtx.repoStableId !== prof.repoStableId) ||
      (prof.repoStableId && cardCtx.repoStableId && prof.repoStableId !== cardCtx.repoStableId)
    ) {
      ack('rejected', t('该卡片已过期（档案仓库/Vault/身份已变更），请刷新并重新打开。', 'Stale card rejected: profile repo/vault/identity changed.'));
      return;
    }
    const target = resolveTargetProfile(latestCfg, { profile: prof.id });
    await assertProfileOutboundAllowed(latestCfg, target, { callId: msg.callId, verifyPrivacy: true });
    const vaultScope = getIsolatedVaultScope(target);

    // Confirm live platform ownership of exact sn and baseUrl before ANY gateway request or ticket mint!
    const { running } = await listRunningWorkspaces(target, msg.callId);
    const liveWs = running.find((w) => w.sn === cardCtx.sn);
    if (!liveWs || !liveWs.baseUrl || liveWs.baseUrl !== cardCtx.baseUrl) {
      ack('rejected', t('该卡片对应的运行中实例已停止或网关地址已变更，已拒绝执行。', 'Stale card rejected: workspace is no longer running at that gateway URL.'));
      return;
    }

    if (action === 'open_viewer') {
      const ticket = await mintViewerTicket(liveWs.baseUrl, { vaultScope });
      cardCtx.viewerUrl = ticket.viewerUrl;
      const prev = await openSidebarPreview(ticket.viewerUrl, msg.sessionId || cardCtx.sessionId);
      if (!prev?.ok) {
        ack('rejected', t('无法自动展开右侧栏，请点击「浏览器打开 ↗」。', 'Could not open sidebar preview; use External link.'));
        return;
      }
      ack('done');
      return;
    }

    if (action === 'return_control') {
      await gatewayApi(liveWs.baseUrl, 'POST', '/control', { body: { control: 'agent' }, vaultScope });
      await gatewayApi(liveWs.baseUrl, 'DELETE', '/overlay?id=handoff-callout', { vaultScope }).catch(() => {});
      updateCard(
        msg.callId,
        renderHandoffCard({
          callId: msg.callId,
          label: cardCtx.label,
          title: cardCtx.title,
          message: cardCtx.message,
          url: cardCtx.url,
          viewerUrl: cardCtx.viewerUrl,
          state: 'returned',
        }),
        145,
      );
      return;
    }

    if (action === 'save') {
      const saved = await opSave(target, { sn: liveWs.sn, baseUrl: liveWs.baseUrl }, { reason: 'card-save' });
      const hRes = await gatewayApi(liveWs.baseUrl, 'GET', '/health', { timeoutMs: 8000, vaultScope }).catch(() => ({ data: {} }));
      updateCard(
        msg.callId,
        renderDesktopCard({
          callId: msg.callId,
          label: cardCtx.label,
          repo: cardCtx.repo,
          backend: cardCtx.backend,
          sn: liveWs.sn,
          resolution: hRes.data?.resolution || DEFAULT_RESOLUTION,
          displayBackend: hRes.data?.displayBackend || '',
          restoreFailed: Boolean(hRes.data?.restoreFailed),
          idleText: formatIdleMinutes(hRes.data?.idleMs, hRes.data?.idleTimeoutMs),
          viewerUrl: cardCtx.viewerUrl,
          running: true,
          note: t(`已加密存档：${saved.archive || '最新快照'}`, `Encrypted save complete: ${saved.archive || 'latest snapshot'}`),
        }),
        210,
      );
      return;
    }

    if (action === 'down') {
      const downRes = await opDown(target, { noSave: false, force: false, sn: liveWs.sn });
      if (!downRes || downRes.ok !== true) {
        ack('rejected', (downRes?.error || t('实例已停止但销毁失败，请稍后重试。', 'Workspace stopped but destroy failed.')).slice(0, 180));
        return;
      }
      updateCard(
        msg.callId,
        renderDesktopCard({
          callId: msg.callId,
          label: cardCtx.label,
          repo: cardCtx.repo,
          backend: cardCtx.backend,
          sn: liveWs.sn,
          viewerUrl: '',
          running: false,
          note: t('已完成加密存档并安全销毁云端实例。', 'Encrypted archive saved and cloud workspace destroyed.'),
        }),
        155,
      );
      return;
    }

    ack('rejected', `Unknown action: ${action}`);
  } catch (err) {
    ack('rejected', (err instanceof Error ? err.message : String(err)).slice(0, 180));
  }
}

// ---------------------------------------------------------------------------
// BroadcastChannel RPC Bridge for ui/panel.html, ui/settings.html & ui/workspace.html
// ---------------------------------------------------------------------------

const bc = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;

async function handleUiRpc(msg) {
  const { reqId, method, params } = msg;
  if (!reqId) return;
  if (recentRpcIds.has(reqId)) {
    // Re-ack duplicate retries so callers stop retrying while long operations run
    bc?.postMessage({ type: 'rpc-ack', reqId });
    return;
  }
  recentRpcIds.add(reqId);
  if (recentRpcIds.size > 200) {
    const first = recentRpcIds.values().next().value;
    recentRpcIds.delete(first);
  }
  // Immediate ack tells panel/settings/workspace that brain is awake and accepted this reqId
  bc?.postMessage({ type: 'rpc-ack', reqId });

  const reply = (ok, payload, meta = null) => {
    bc?.postMessage({
      type: 'rpc-reply',
      reqId,
      ok,
      ...(ok
        ? { result: payload }
        : {
            error: payload,
            ...(meta?.errorCode ? { errorCode: meta.errorCode } : {}),
            ...(meta?.details !== undefined ? { details: meta.details } : {}),
          }),
    });
  };

  try {
    const cfg = await readKvConfig();

    if (method === 'ui/discover_owner') {
      const rawScope = String(params?.vaultScope || '').trim();
      const vScope = rawScope && rawScope !== DEFAULT_VAULT_SCOPE ? validateIsolatedVaultScope(rawScope) : '';
      const result = await opDiscoverOwner(params?.backend, { vaultScope: vScope });
      reply(true, result);
      return;
    }

    if (method === 'ui/discover_account_repos') {
      const result = await opDiscoverAccountRepos(cfg, params || {}, {});
      reply(true, result);
      return;
    }

    if (method === 'ui/inspect_existing_repo') {
      const result = await opInspectExistingRepo(cfg, params || {}, {});
      reply(true, result);
      return;
    }

    if (method === 'ui/attach_existing_repo') {
      const result = await opAttachExistingRepo(cfg, params || {}, {});
      reply(true, result);
      return;
    }

    if (method === 'ui/complete_user_token_attach') {
      const result = await opCompleteUserTokenAttach(cfg, params || {});
      reply(true, result);
      return;
    }

    if (method === 'ui/init_repo') {
      const result = await opInitRepo(cfg, params || {}, {});
      reply(true, result);
      return;
    }

    if (method === 'ui/confirm_pending_secrets_sync') {
      const result = await opConfirmPendingSecretsSync(cfg, params || {}, {});
      reply(true, result);
      return;
    }

    if (method === 'ui/reverify_template_drift') {
      const result = await opReverifyTemplateDrift(cfg, params || {}, {});
      reply(true, result);
      return;
    }

    if (method === 'ui/reconcile_pending_op') {
      const p = params && typeof params === 'object' ? params : {};
      const result = await opReconcilePendingOp(
        cfg,
        {
          action: p.action,
          field: p.field,
          lockKey: p.lockKey,
          opId: p.opId,
          generation: p.generation,
          repo: p.repo,
          branch: p.branch,
          expectedRepoStableId: p.expectedRepoStableId,
          repoStableId: p.repoStableId,
          vaultScope: p.vaultScope,
          confirmCheckedRemote: p.confirmCheckedRemote,
          // Round 12 P0: confirmCustomTemplate intentionally omitted (removed bypass).
          // Round 12 P1-1: Forward external token override params solely so opReconcilePendingOp explicitly rejects them with INVALID_ARGS!
          ...(p.vaultPlatformToken !== undefined ? { vaultPlatformToken: p.vaultPlatformToken } : {}),
          ...(p.ephemeralToken !== undefined ? { ephemeralToken: p.ephemeralToken } : {}),
        },
        {},
      );
      reply(true, result);
      return;
    }

    if (method === 'ui/update_spec') {
      const result = await opUpdateSpec(cfg, params || {}, {});
      reply(true, result);
      return;
    }

    if (method === 'ui/restart_with_spec') {
      const result = await opRestartWithSpec(
        cfg,
        {
          profile: params?.profile,
          repo: params?.repo,
          backend: params?.backend,
          branch: params?.branch,
          sn: params?.sn,
          all: params?.all,
          noSave: params?.noSave,
          force: params?.force,
          allowSkippedSave: params?.allowSkippedSave,
          openViewer: params?.openViewer !== false,
        },
        {},
      );
      reply(true, result);
      return;
    }

    if (method === 'ui/browse') {
      const result = await opBrowseUrl(
        cfg,
        {
          profile: params?.profile,
          repo: params?.repo,
          backend: params?.backend,
          branch: params?.branch,
          url: params?.url,
        },
        {},
      );
      reply(true, result);
      return;
    }

    if (method === 'ui/mutate_profiles') {
      const input = params && typeof params === 'object' ? params : {};
      const action = String(input.action || '').trim();
      const allowedActions = new Set(['set_default', 'delete', 'switch_default_backend', 'upsert_profile']);
      if (!allowedActions.has(action)) {
        throw new PluginError('INVALID_ARGUMENT', t(`不支持的档案变更操作：${action}`, `Unsupported profile mutation action: ${action}`));
      }

      // P0-7: Acquire cross-VM _bootstrapPending coord BEFORE upsert_profile / delete mutations!
      let mutateCoord = null;
      let mutateCommitted = false;
      if (action === 'upsert_profile') {
        const rawProfPre = input.profile && typeof input.profile === 'object' ? input.profile : {};
        const prePid = String(rawProfPre.id || '').trim().slice(0, 64);
        const preRepo = normalizeRepoSlug(rawProfPre.repo);
        const preBackend = rawProfPre.backend === 'github' ? 'github' : 'cnb';
        if (!prePid) {
          throw new PluginError('INVALID_ARGUMENT', t('档案 ID 不能为空。', 'Profile ID is required.'));
        }
        mutateCoord = await acquirePendingCoord('_bootstrapPending', buildBootstrapCoordKey(preBackend, preRepo), {
          kind: 'mutate_upsert_profile',
          backend: preBackend,
          repo: preRepo,
          profileId: prePid,
          stage: 'mutating_profile',
        });
      } else if (action === 'delete') {
        const preDelPid = String(input.profileId || input.profile || '').trim();
        const curSnap = await readKvConfig();
        const delTarget = (Array.isArray(curSnap.profiles) ? curSnap.profiles : []).find((p) => p.id === preDelPid);
        if (delTarget && delTarget.repo) {
          const delBackend = delTarget.backend === 'github' ? 'github' : 'cnb';
          const delRepo = normalizeRepoSlug(delTarget.repo);
          mutateCoord = await acquirePendingCoord('_bootstrapPending', buildBootstrapCoordKey(delBackend, delRepo), {
            kind: 'mutate_delete_profile',
            backend: delBackend,
            repo: delRepo,
            profileId: preDelPid,
            stage: 'deleting_profile',
          });
        }
      }

      let disabledAiProfileId = '';
      let disabledAiExpectedObs = null;
      let nextCfg;
      try {
      const runMutate = (mutatorFn) =>
        mutateCoord ? commitAndReleasePendingCoord(mutateCoord, mutatorFn) : mutateKvConfig(mutatorFn);
      nextCfg = await runMutate((latestCfg) => {
        const list = Array.isArray(latestCfg.profiles) ? [...latestCfg.profiles] : [];
        if (action === 'set_default') {
          const pid = String(input.profileId || input.profile || '').trim();
          const found = list.find((p) => p.id === pid);
          if (!found) {
            throw new PluginError('PROFILE_NOT_FOUND', t(`未找到档案「${pid}」。`, `Profile '${pid}' not found.`), { profile: pid });
          }
          return {
            ...latestCfg,
            defaultProfileId: found.id,
            default_backend: found.backend === 'github' ? 'github' : 'cnb',
          };
        }
        if (action === 'delete') {
          const pid = String(input.profileId || input.profile || '').trim();
          const nextProfiles = list.filter((p) => p.id !== pid);
          const nextDefault = latestCfg.defaultProfileId === pid ? (nextProfiles[0]?.id || '') : latestCfg.defaultProfileId;
          const nextPending = sanitizePendingAiRevocations(latestCfg.pending_ai_revocations);
          delete nextPending[pid];
          return {
            ...latestCfg,
            profiles: nextProfiles,
            defaultProfileId: nextDefault,
            pending_ai_revocations: nextPending,
          };
        }
        if (action === 'switch_default_backend') {
          const nextBackend = input.backend === 'github' ? 'github' : 'cnb';
          const curDef = list.find((p) => p.id === latestCfg.defaultProfileId);
          const match = curDef && (curDef.backend || 'cnb') === nextBackend
            ? curDef
            : list.find((p) => (p.backend || 'cnb') === nextBackend);
          return {
            ...latestCfg,
            default_backend: nextBackend,
            ...(match ? { defaultProfileId: match.id } : {}),
          };
        }
        // upsert_profile
        const rawProf = input.profile && typeof input.profile === 'object' ? input.profile : {};
        const pid = String(rawProf.id || '').trim().slice(0, 64);
        const fullRepo = normalizeRepoSlug(rawProf.repo);
        const backend = rawProf.backend === 'github' ? 'github' : 'cnb';
        if (!pid) {
          throw new PluginError('INVALID_ARGUMENT', t('档案 ID 不能为空。', 'Profile ID is required.'));
        }
        assertNoBootstrapConflictOnCfg(latestCfg, buildBootstrapCoordKey(backend, fullRepo), {
          ownOpId: mutateCoord?.opId || '',
          ownGeneration: mutateCoord?.generation || 0,
        });
        const branch = String(rawProf.branch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH;
        const cpus = rawProf.cpus !== undefined && rawProf.cpus !== null && String(rawProf.cpus).trim() !== ''
          ? normalizeCpus(rawProf.cpus, latestCfg.default_cpus || 4)
          : null;
        const resolution = rawProf.resolution ? (normalizeResolution(rawProf.resolution) || '') : '';
        const idx = list.findIndex((p) => p.id === pid);
        const prev = idx >= 0 ? list[idx] : null;
        if (prev) {
          const prevRepoNorm = prev.repo ? normalizeRepoSlug(prev.repo).toLowerCase() : '';
          const prevBackend = prev.backend || 'cnb';
          if ((prevRepoNorm && prevRepoNorm !== fullRepo.toLowerCase()) || prevBackend !== backend) {
            throw new PluginError(
              'PROFILE_REPO_CONFLICT',
              t(
                `档案标识「${pid}」已绑定 ${prevBackend.toUpperCase()} 仓库 ${prev.repo}，禁止同 ID 换绑到 ${backend.toUpperCase()} 仓库 ${fullRepo}；请改用新档案 ID。`,
                `Profile ID '${pid}' is already bound to ${prevBackend} repo '${prev.repo}'; refusing to rebind to ${backend} repo '${fullRepo}'.`,
              ),
              { profileId: pid, existingRepo: prev.repo, existingBackend: prevBackend, repo: fullRepo, backend },
            );
          }
        }
        let nextAiOverride = prev?.aiOverride;
        if (rawProf.aiOverride && typeof rawProf.aiOverride === 'object' && !Array.isArray(rawProf.aiOverride)) {
          const mergedOverride = {
            ...(prev?.aiOverride && typeof prev.aiOverride === 'object' ? prev.aiOverride : {}),
            ...rawProf.aiOverride,
          };
          const ovVal = validateMergedAiConfig(mergedOverride);
          nextAiOverride = sanitizeProfileAiOverride({
            ...mergedOverride,
            ...(ovVal.normalizedBaseUrl !== undefined ? { baseUrl: ovVal.normalizedBaseUrl } : {}),
          });
        }
        const cleanEntry = sanitizeProfileForKv({
          ...(prev || {}),
          id: pid,
          label: String(rawProf.label || prev?.label || pid).trim() || pid,
          backend,
          repo: fullRepo,
          branch,
          port: String(rawProf.port || prev?.port || DEFAULT_PORT).trim() || DEFAULT_PORT,
          stateTag: String(rawProf.stateTag || prev?.stateTag || DEFAULT_STATE_TAG).trim() || DEFAULT_STATE_TAG,
          cpus,
          resolution,
          machine: String(rawProf.machine ?? prev?.machine ?? '').trim(),
          location: String(rawProf.location ?? prev?.location ?? '').trim(),
          taskKindBinding: String(rawProf.taskKindBinding ?? prev?.taskKindBinding ?? '').trim(),
          workdirBinding: String(rawProf.workdirBinding ?? prev?.workdirBinding ?? '').trim(),
          ...(nextAiOverride ? { aiOverride: nextAiOverride } : {}),
          vaultMode: prev ? (prev.vaultMode === 'isolated' ? 'isolated' : 'inherit') : 'inherit',
          vaultScope: prev ? (prev.vaultMode === 'isolated' ? prev.vaultScope : DEFAULT_VAULT_SCOPE) : DEFAULT_VAULT_SCOPE,
          // Normal ui/mutate_profiles upsert / delete-recreate / alias NEVER issues secretBindingVerified or clears pendingSecretsSync!
          ...(prev
            ? {
                ...(prev.repoStableId ? { repoStableId: prev.repoStableId } : {}),
                ...(prev.secretBindingVerified !== undefined ? { secretBindingVerified: prev.secretBindingVerified === true } : {}),
                ...(prev.secretBindingUnverified !== undefined ? { secretBindingUnverified: prev.secretBindingUnverified === true } : {}),
                ...(prev.pendingSecretsSync ? { pendingSecretsSync: prev.pendingSecretsSync } : {}),
              }
            : {
                secretBindingVerified: false,
                secretBindingUnverified: true,
              }),
        });
        if (idx >= 0) list[idx] = cleanEntry;
        else list.push(cleanEntry);
        const nextDefault = latestCfg.defaultProfileId || pid;
        const draft = {
          ...latestCfg,
          profiles: list,
          defaultProfileId: nextDefault,
        };
        if (nextAiOverride?.mode === 'disabled' && prev?.aiOverride?.mode !== 'disabled') {
          const disableSeqFence = { mode: 'disable-seq', maxHostInjectSeq: normalizeNonNegInt(latestCfg.host_inject_seq, 0) };
          const createdMap = applyPendingRevocationsOnDraft(draft, [
            { profile: pid, allInstances: true, scope: 'all', reason: 'profile-ai-disabled', revokeFence: disableSeqFence },
          ]);
          disabledAiProfileId = pid;
          disabledAiExpectedObs = createdMap[pid] || null;
        }
        return draft;
      });
      mutateCommitted = true;
      } finally {
        if (mutateCoord && !mutateCommitted) {
          await releasePendingCoord(mutateCoord, { markReconcileIfPostSent: false }).catch(() => {});
        }
      }

      let revocation = null;
      if (disabledAiProfileId) {
        const expObj = disabledAiExpectedObs ? { [disabledAiProfileId]: disabledAiExpectedObs } : null;
        revocation = await revokeHostManagedChatOnRunningProfiles(nextCfg, {
          profile: disabledAiProfileId,
          reason: 'profile-ai-disabled',
          expectedObligations: expObj,
          alreadyPersistedPending: true,
        });
      }

      bc?.postMessage({ type: 'settings-changed' });
      reply(true, {
        ok: true,
        action,
        defaultProfileId: nextCfg.defaultProfileId || '',
        default_backend: nextCfg.default_backend || 'cnb',
        profiles: nextCfg.profiles || [],
        ...(revocation ? { revocation } : {}),
      });
      return;
    }

    if (method === 'ui/sync_preferences') {
      const wantOverlay = params?.autoOverlay !== undefined ? Boolean(params.autoOverlay) : cfg.auto_overlay !== false;
      const syncedProfiles = [];
      const blockedProfiles = [];
      const list = Array.isArray(cfg.profiles) ? cfg.profiles : [];
      for (const p of list.slice(0, 6)) {
        try {
          const target = resolveTargetProfile(cfg, { profile: p.id });
          await assertProfileOutboundAllowed(cfg, target, { verifyPrivacy: true });
          const vaultScope = getIsolatedVaultScope(target);
          const { running } = await listRunningWorkspaces(target);
          if (running.length > 0 && running[0].baseUrl) {
            const res = await syncAutoOverlayToGateway(running[0].baseUrl, wantOverlay, undefined, undefined, vaultScope);
            if (res.synced) syncedProfiles.push(p.id);
          }
        } catch (err) {
          if (err instanceof PluginError && OUTBOUND_GATE_BLOCK_CODES.has(err.code)) {
            blockedProfiles.push({ profile: p.id, code: err.code });
          }
        }
      }
      reply(true, { ok: true, autoOverlay: wantOverlay, syncedProfiles, ...(blockedProfiles.length > 0 ? { blockedProfiles } : {}) });
      return;
    }

    if (method === 'ui/update_preferences') {
      const input = params && typeof params === 'object' ? params : {};
      const changedKeys = [];
      let prevHybridEnabled = cfg.hybrid_mode_enabled !== false;
      let prevGlobalAiEnabled = Boolean(cfg.global_ai?.enabled);
      let createdPendingObsMap = {};

      // Single atomic mutateKvConfig: validates merged global_ai BEFORE write AND atomically persists
      // turning-off intent + pending_ai_revocations together (KV write failure propagates KV_WRITE_FAILED and blocks cloud switch!).
      const nextCfg = await mutateKvConfig((latestCfg) => {
        prevHybridEnabled = latestCfg.hybrid_mode_enabled !== false;
        prevGlobalAiEnabled = Boolean(latestCfg.global_ai?.enabled);
        const draft = { ...latestCfg };

        if (input.default_backend === 'cnb' || input.default_backend === 'github') {
          if (draft.default_backend !== input.default_backend) changedKeys.push('default_backend');
          draft.default_backend = input.default_backend;
        }
        if (input.default_resolution !== undefined) {
          const normRes = normalizeResolution(input.default_resolution);
          if (normRes) {
            if (draft.default_resolution !== normRes) changedKeys.push('default_resolution');
            draft.default_resolution = normRes;
          }
        }
        if (input.default_cpus !== undefined) {
          const normCpus = normalizeCpus(input.default_cpus, latestCfg.default_cpus || 4);
          if (draft.default_cpus !== normCpus) changedKeys.push('default_cpus');
          draft.default_cpus = normCpus;
        }
        if (input.viewer_open_mode === 'sidebar' || input.viewer_open_mode === 'card') {
          if (draft.viewer_open_mode !== input.viewer_open_mode) changedKeys.push('viewer_open_mode');
          draft.viewer_open_mode = input.viewer_open_mode;
        }
        if (input.profile_strategy === 'default' || input.profile_strategy === 'by-workdir' || input.profile_strategy === 'by-session') {
          if (draft.profile_strategy !== input.profile_strategy) changedKeys.push('profile_strategy');
          draft.profile_strategy = input.profile_strategy;
        }
        if (typeof input.auto_open_on_handoff === 'boolean') {
          if (draft.auto_open_on_handoff !== input.auto_open_on_handoff) changedKeys.push('auto_open_on_handoff');
          draft.auto_open_on_handoff = input.auto_open_on_handoff;
        }
        if (typeof input.auto_overlay === 'boolean') {
          if (draft.auto_overlay !== input.auto_overlay) changedKeys.push('auto_overlay');
          draft.auto_overlay = input.auto_overlay;
        }
        if (typeof input.hybrid_mode_enabled === 'boolean') {
          if ((draft.hybrid_mode_enabled !== false) !== input.hybrid_mode_enabled) {
            changedKeys.push('hybrid_mode_enabled');
            draft.hybrid_intent_gen = safeIncrementCounter(normalizeNonNegInt(draft.hybrid_intent_gen, 0), 'hybrid_intent_gen');
          }
          draft.hybrid_mode_enabled = input.hybrid_mode_enabled;
        }
        if (input.hybrid_embedded_chat === 'hidden' || input.hybrid_embedded_chat === 'visible') {
          if ((draft.hybrid_embedded_chat || 'hidden') !== input.hybrid_embedded_chat) changedKeys.push('hybrid_embedded_chat');
          draft.hybrid_embedded_chat = input.hybrid_embedded_chat;
        }
        if (typeof input.hybrid_compact_bar === 'boolean') {
          if ((draft.hybrid_compact_bar !== false) !== input.hybrid_compact_bar) changedKeys.push('hybrid_compact_bar');
          draft.hybrid_compact_bar = input.hybrid_compact_bar;
        }
        if (input.global_ai && typeof input.global_ai === 'object' && !Array.isArray(input.global_ai)) {
          const rawMergedAi = { ...(draft.global_ai || DEFAULT_GLOBAL_AI), ...input.global_ai };
          const hasGlobalModeProp =
            Object.prototype.hasOwnProperty.call(input.global_ai, 'mode') && input.global_ai.mode !== undefined;
          const disablingOnly =
            !hasGlobalModeProp &&
            rawMergedAi.enabled === false &&
            input.global_ai.provider === undefined &&
            input.global_ai.baseUrl === undefined;
          const aiVal = disablingOnly
            ? { normalizedBaseUrl: undefined }
            : validateMergedAiConfig(rawMergedAi, { isGlobalAi: true });
          const cleanAi = sanitizeGlobalAiConfig({
            ...rawMergedAi,
            ...(aiVal.normalizedBaseUrl !== undefined ? { baseUrl: aiVal.normalizedBaseUrl } : {}),
          });
          if (JSON.stringify(draft.global_ai || DEFAULT_GLOBAL_AI) !== JSON.stringify(cleanAi)) changedKeys.push('global_ai');
          draft.global_ai = cleanAi;
        }
        if (typeof input.defaultProfileId === 'string' && input.defaultProfileId.trim()) {
          const reqPid = input.defaultProfileId.trim();
          const found = (Array.isArray(draft.profiles) ? draft.profiles : []).find((p) => p.id === reqPid);
          if (!found) {
            throw new PluginError('PROFILE_NOT_FOUND', t(`未找到档案「${reqPid}」。`, `Profile '${reqPid}' not found.`), { profile: reqPid });
          }
          if (draft.defaultProfileId !== found.id) changedKeys.push('defaultProfileId');
          draft.defaultProfileId = found.id;
        }

        const turningOffHybridHere = prevHybridEnabled && draft.hybrid_mode_enabled === false;
        const turningOffAiHere = prevGlobalAiEnabled && !draft.global_ai?.enabled;
        const disableSeqFence = { mode: 'disable-seq', maxHostInjectSeq: normalizeNonNegInt(latestCfg.host_inject_seq, 0) };
        const allProfs = Array.isArray(draft.profiles) ? draft.profiles : [];
        createdPendingObsMap = {};
        if (turningOffHybridHere && allProfs.length > 0) {
          createdPendingObsMap = applyPendingRevocationsOnDraft(
            draft,
            allProfs.map((p) => ({
              profile: p.id,
              allInstances: true,
              scope: 'all',
              reason: 'hybrid-off',
              revokeFence: disableSeqFence,
            })),
          );
        } else if (turningOffAiHere) {
          const affectedIds = getProfileIdsUsingAiScope(draft, { onlyScope: DEFAULT_VAULT_SCOPE });
          if (affectedIds.length > 0) {
            createdPendingObsMap = applyPendingRevocationsOnDraft(
              draft,
              affectedIds.map((pid) => ({
                profile: pid,
                allInstances: true,
                scope: DEFAULT_VAULT_SCOPE,
                reason: 'ai-disabled',
                revokeFence: disableSeqFence,
              })),
            );
          }
        }
        return draft;
      });
      bc?.postMessage({ type: 'settings-changed' });

      const syncedProfiles = [];
      const syncedModeProfiles = [];
      const syncedInstances = [];
      const failedInstances = [];
      const skippedInstances = [];
      const overlayTouched = typeof input.auto_overlay === 'boolean' || changedKeys.includes('auto_overlay');
      const hybridTouched =
        typeof input.hybrid_mode_enabled === 'boolean' ||
        input.hybrid_embedded_chat === 'hidden' ||
        input.hybrid_embedded_chat === 'visible' ||
        typeof input.hybrid_compact_bar === 'boolean' ||
        changedKeys.includes('hybrid_mode_enabled') ||
        changedKeys.includes('hybrid_embedded_chat') ||
        changedKeys.includes('hybrid_compact_bar');
      const turningHybridOff = prevHybridEnabled && nextCfg.hybrid_mode_enabled === false;
      const turningGlobalAiOff = prevGlobalAiEnabled && !nextCfg.global_ai?.enabled;
      const wantCloudMode = nextCfg.hybrid_mode_enabled === false;
      const explicitHybridEnable = input.hybrid_mode_enabled === true;
      const startHybridIntentGen = normalizeNonNegInt(nextCfg.hybrid_intent_gen, 0);
      let revocation = null;
      const ensureRevocationTracker = () => {
        if (!revocation) {
          revocation = { ok: true, revokedInstances: [], failedRevocations: [], unrevokedOffline: [] };
        }
        return revocation;
      };

      const settlementErrors = [];
      if (overlayTouched || hybridTouched) {
        const list = Array.isArray(nextCfg.profiles) ? nextCfg.profiles : [];
        for (const p of list) {
          const createdForP = Array.isArray(createdPendingObsMap[p.id]) ? createdPendingObsMap[p.id] : [];
          let startObsForP = createdForP.length > 0
            ? createdForP.map((x) => ({ id: x.id, gen: x.gen }))
            : getProfileObligations(nextCfg, p.id).map((o) => ({ id: o.id, gen: o.gen }));
          try {
            // P0-1: snapshot obligations existing strictly BEFORE listRunningWorkspaces into an immutable Set!
            const preListCfg = await readKvConfig();
            const preListObsForP = getProfileObligations(preListCfg, p.id);
            const preListEligibleObs = new Set(preListObsForP.map((ob) => `${p.id}:${ob.id}:${ob.gen}`));
            startObsForP = preListObsForP.map((o) => ({ id: o.id, gen: o.gen }));
            const target = resolveTargetProfile(preListCfg, { profile: p.id });
            await assertProfileOutboundAllowed(preListCfg, target, { verifyPrivacy: true });
            const {
              running,
              offlineSns = [],
              deletedSns = [],
              unknownStatusSns = [],
              conflictedSns = [],
              ownershipInvalidSns = [],
              hasOfflineUnrevoked = false,
              paginationComplete,
              coverageComplete,
              paginationReason,
              paginationError,
              coverageReason,
            } = await listRunningWorkspaces(target, undefined, { includeAllStatuses: true });
            const needCloudRevoke = turningHybridOff || (hybridTouched && wantCloudMode);
            if (paginationComplete !== true) {
              const pErr = paginationError || `Incomplete workspace list pagination (${paginationReason || 'incomplete'})`;
              failedInstances.push({ profile: p.id, kind: 'pagination', error: pErr });
              if (needCloudRevoke) {
                const revObj = ensureRevocationTracker();
                revObj.ok = false;
                revObj.failedRevocations.push({ profile: p.id, error: pErr });
              }
            } else if (coverageComplete !== true && needCloudRevoke) {
              const cErr = `Incomplete workspace status coverage (${coverageReason || 'coverage-incomplete'})`;
              failedInstances.push({ profile: p.id, kind: 'coverage', code: 'INCOMPLETE_STATUS_COVERAGE', error: cErr });
              const revObj = ensureRevocationTracker();
              revObj.ok = false;
              revObj.failedRevocations.push({ profile: p.id, code: 'INCOMPLETE_STATUS_COVERAGE', error: cErr });
            }
            if (needCloudRevoke) {
              for (const anomSn of [...unknownStatusSns, ...conflictedSns, ...ownershipInvalidSns]) {
                ensureRevocationTracker().unrevokedOffline.push({ profile: p.id, sn: anomSn, repo: p.repo, reason: 'coverage-anomaly' });
              }
            }
            if (running.length === 0) {
              if (paginationComplete === true) {
                skippedInstances.push({ profile: p.id, reason: 'offline' });
              }
              // P1-1 / P1-2: First settle pre-list eligible obligations under coverageComplete === true via finalizeObligationInKv
              // (even when running.length === 0, e.g. only deleted B), THEN summarize unrevokedOffline strictly from actually
              // unsettled obligations / offline instances so fully settled cloud-mode deleted-B profiles never emit SN-less placeholders!
              let attemptedEmptyRunningSettle = false;
              if (paginationComplete === true && coverageComplete === true && deletedSns.length > 0) {
                for (const ob of preListObsForP) {
                  if (!preListEligibleObs.has(`${p.id}:${ob.id}:${ob.gen}`)) continue;
                  if (ob.fenceInvalid || ob.legacyPartialMissingSourceInjectSeq) continue;
                  attemptedEmptyRunningSettle = true;
                  try {
                    await finalizeObligationInKv(p.id, ob.id, ob.gen, {
                      hasOfflineUnrevoked,
                      paginationComplete: true,
                      coverageComplete: true,
                      runningSns: [],
                      succeededSns: [],
                      offlineSns,
                      deletedSns,
                      failedCount: 0,
                    });
                  } catch (kvErr) {
                    const msg = kvErr instanceof Error ? kvErr.message : String(kvErr);
                    const code = kvErr instanceof PluginError ? kvErr.code : 'KV_WRITE_FAILED';
                    settlementErrors.push({ profile: p.id, code, error: msg });
                    failedInstances.push({ profile: p.id, kind: 'settlement', code, error: msg });
                    const revObj = ensureRevocationTracker();
                    revObj.ok = false;
                    revObj.failedRevocations.push({ profile: p.id, code, error: msg });
                  }
                }
              }
              if (paginationComplete === true && needCloudRevoke) {
                const revObj = ensureRevocationTracker();
                let remainingObsAfterSettle = preListObsForP;
                if (attemptedEmptyRunningSettle) {
                  try {
                    const postSettleCfg = await readKvConfig();
                    remainingObsAfterSettle = getProfileObligations(postSettleCfg, p.id);
                  } catch (kvErr) {
                    const msg = kvErr instanceof Error ? kvErr.message : String(kvErr);
                    const code = kvErr instanceof PluginError ? kvErr.code : 'KV_READ_FAILED';
                    settlementErrors.push({ profile: p.id, code, error: msg });
                    failedInstances.push({ profile: p.id, kind: 'settlement', code, error: msg });
                    revObj.ok = false;
                    revObj.failedRevocations.push({ profile: p.id, code, error: msg });
                  }
                }
                if (offlineSns.length > 0) {
                  for (const offSn of offlineSns) {
                    const stillUnrevoked =
                      preListObsForP.length === 0 || remainingObsAfterSettle.some((ob) => isObligationPendingForSn(ob, offSn));
                    if (stillUnrevoked) {
                      revObj.unrevokedOffline.push({ profile: p.id, sn: offSn, repo: p.repo, reason: 'offline' });
                    }
                  }
                }
                const seenUnrevPrefP = new Set(revObj.unrevokedOffline.filter((u) => u.profile === p.id && u.sn).map((u) => u.sn));
                let reportedAnyTargetedUnobservedPref = false;
                for (const ob of remainingObsAfterSettle) {
                  if (!ob.allInstances && Array.isArray(ob.targetSns)) {
                    for (const tgtSn of ob.targetSns) {
                      if (isObligationPendingForSn(ob, tgtSn) && !seenUnrevPrefP.has(tgtSn) && !offlineSns.includes(tgtSn)) {
                        revObj.unrevokedOffline.push({ profile: p.id, sn: tgtSn, repo: p.repo, reason: 'target-unobserved' });
                        seenUnrevPrefP.add(tgtSn);
                        reportedAnyTargetedUnobservedPref = true;
                      }
                    }
                  }
                }
                if (
                  offlineSns.length === 0 &&
                  !reportedAnyTargetedUnobservedPref &&
                  unknownStatusSns.length === 0 &&
                  conflictedSns.length === 0 &&
                  ownershipInvalidSns.length === 0
                ) {
                  const hasUnsettledObligations = remainingObsAfterSettle.length > 0;
                  const noTerminalDeletedObserved = preListObsForP.length === 0 && deletedSns.length === 0;
                  if (hasUnsettledObligations || noTerminalDeletedObserved) {
                    revObj.unrevokedOffline.push({ profile: p.id, repo: p.repo, reason: 'offline' });
                  }
                }
              }
              continue;
            }
            if (offlineSns.length > 0 && needCloudRevoke) {
              const curObsForP = getProfileObligations(nextCfg, p.id);
              for (const offSn of offlineSns) {
                const stillUnrevoked = curObsForP.length === 0 || curObsForP.some((ob) => isObligationPendingForSn(ob, offSn));
                if (stillUnrevoked) {
                  ensureRevocationTracker().unrevokedOffline.push({ profile: p.id, sn: offSn, repo: p.repo, reason: 'offline' });
                }
              }
            }

            const perObSucceeded = new Map();
            const perObFailures = new Map();
            const touchedObs = new Map();
            for (const obMeta of startObsForP) {
              const k = obligationKey(obMeta.id, obMeta.gen);
              touchedObs.set(k, { id: obMeta.id, gen: obMeta.gen });
              perObSucceeded.set(k, new Set());
              perObFailures.set(k, 0);
            }

            for (const w of running) {
              if (!w.baseUrl) {
                failedInstances.push({ profile: p.id, sn: w.sn, error: 'Missing gateway baseUrl' });
                // P1-A: inside per-instance lock re-check KV and ONLY count failures for obligations applicable & pending for w.sn!
                const missingLockKey = buildInstanceLockKey(target, w.sn, '');
                await withInstanceLock(missingLockKey, async () => {
                  const curCfg = await readKvConfig();
                  const applicableForMissing = getProfileObligations(curCfg, p.id).filter((ob) => isObligationPendingForSn(ob, w.sn));
                  for (const ob of applicableForMissing) {
                    const k = obligationKey(ob.id, ob.gen);
                    if (!touchedObs.has(k)) {
                      touchedObs.set(k, { id: ob.id, gen: ob.gen });
                      perObSucceeded.set(k, new Set());
                      perObFailures.set(k, 0);
                    }
                    perObFailures.set(k, (perObFailures.get(k) || 0) + 1);
                  }
                  if (needCloudRevoke || applicableForMissing.length > 0) {
                    const revObj = ensureRevocationTracker();
                    revObj.ok = false;
                    revObj.failedRevocations.push({ profile: p.id, sn: w.sn, error: 'Missing gateway baseUrl' });
                  }
                });
                continue;
              }
              const step = await executeLockedInstanceSync(target, w, {
                syncMode: hybridTouched,
                syncAi: false,
                startHybridIntentGen,
                explicitHybridEnable,
                overlayTarget: overlayTouched ? null : undefined,
              });
              if (overlayTouched && step.overlayRes) {
                if (step.overlayRes.synced) {
                  if (!syncedProfiles.includes(p.id)) syncedProfiles.push(p.id);
                  syncedInstances.push({ profile: p.id, sn: w.sn, kind: 'auto_overlay' });
                } else if (!step.overlayRes.alreadyMatched) {
                  failedInstances.push({
                    profile: p.id,
                    sn: w.sn,
                    kind: 'auto_overlay',
                    error: step.overlayRes.error || `HTTP ${step.overlayRes.status || 0}`,
                  });
                }
              }
              const seenSettlementObKeys = new Set();
              for (const obRes of step.obligationResults || []) {
                const k = obligationKey(obRes.obligationId, obRes.gen);
                if (!touchedObs.has(k)) {
                  touchedObs.set(k, { id: obRes.obligationId, gen: obRes.gen });
                  perObSucceeded.set(k, new Set());
                  perObFailures.set(k, 0);
                }
                const revObj = ensureRevocationTracker();
                if (obRes.ok && obRes.settled) {
                  perObSucceeded.get(k).add(w.sn);
                  revObj.revokedInstances.push({
                    profile: p.id,
                    sn: w.sn,
                    obligationId: obRes.obligationId,
                    gen: obRes.gen,
                    cleared: obRes.cleared,
                    watermarkRecorded: true,
                    ...(obRes.staleRevokeIgnored ? { staleRevokeIgnored: true, reason: obRes.reason } : {}),
                  });
                } else {
                  perObFailures.set(k, (perObFailures.get(k) || 0) + 1);
                  if (obRes.settlementError) seenSettlementObKeys.add(k);
                  const revErr = obRes.error || 'Revocation failed (kept memory-only locked)';
                  revObj.ok = false;
                  revObj.failedRevocations.push({
                    profile: p.id,
                    sn: w.sn,
                    obligationId: obRes.obligationId,
                    gen: obRes.gen,
                    ...(obRes.code ? { code: obRes.code } : {}),
                    error: revErr,
                  });
                  failedInstances.push({
                    profile: p.id,
                    sn: w.sn,
                    kind: obRes.settlementError ? 'settlement' : 'revoke',
                    ...(obRes.code ? { code: obRes.code } : {}),
                    error: revErr,
                  });
                }
              }
              for (const se of step.settlementErrors || []) {
                settlementErrors.push(se);
                const seKey = se.obligationId && se.gen !== undefined ? obligationKey(se.obligationId, se.gen) : '';
                if (!seKey || !seenSettlementObKeys.has(seKey)) {
                  failedInstances.push({
                    profile: p.id,
                    ...(se.sn ? { sn: se.sn } : {}),
                    kind: 'settlement',
                    code: se.code,
                    error: se.error,
                  });
                  const revObj = ensureRevocationTracker();
                  revObj.ok = false;
                  revObj.failedRevocations.push({
                    profile: p.id,
                    ...(se.sn ? { sn: se.sn } : {}),
                    ...(se.obligationId ? { obligationId: se.obligationId } : {}),
                    ...(se.gen !== undefined ? { gen: se.gen } : {}),
                    code: se.code,
                    error: se.error,
                  });
                }
              }
              if (hybridTouched && step.modeRes && !step.modeRes.revocationFailed) {
                if (step.modeRes.synced) {
                  if (!syncedModeProfiles.includes(p.id)) syncedModeProfiles.push(p.id);
                  syncedInstances.push({ profile: p.id, sn: w.sn, kind: 'runtime_mode' });
                } else {
                  failedInstances.push({
                    profile: p.id,
                    sn: w.sn,
                    kind: 'runtime_mode',
                    ...(step.modeRes.code ? { code: step.modeRes.code } : {}),
                    error: step.modeRes.error || `HTTP ${step.modeRes.status || 0}`,
                  });
                }
              }
            }

            if (paginationComplete === true && coverageComplete === true && running.length > 0) {
              const runningSnList = running.map((w) => w.sn).filter(Boolean);
              for (const [k, meta] of touchedObs.entries()) {
                // P0-1: NEVER finalize a newly-created obligation using a stale pre-list workspace inventory!
                if (!preListEligibleObs.has(`${p.id}:${meta.id}:${meta.gen}`)) continue;
                const obFailCount = perObFailures.get(k) || 0;
                if (obFailCount > 0) continue;
                try {
                  await finalizeObligationInKv(p.id, meta.id, meta.gen, {
                    hasOfflineUnrevoked,
                    paginationComplete: true,
                    coverageComplete: true,
                    runningSns: runningSnList,
                    succeededSns: [...(perObSucceeded.get(k) || [])],
                    offlineSns,
                    deletedSns,
                    failedCount: obFailCount,
                  });
                } catch (kvErr) {
                  const msg = kvErr instanceof Error ? kvErr.message : String(kvErr);
                  const code = kvErr instanceof PluginError ? kvErr.code : 'KV_WRITE_FAILED';
                  settlementErrors.push({ profile: p.id, code, error: msg });
                  failedInstances.push({ profile: p.id, kind: 'settlement', code, error: msg });
                  const revObj = ensureRevocationTracker();
                  revObj.ok = false;
                  revObj.failedRevocations.push({ profile: p.id, code, error: msg });
                }
              }
            }
          } catch (err) {
            if (
              err instanceof PluginError &&
              (err.code === 'KV_WRITE_FAILED' ||
                err.code === 'KV_READ_FAILED' ||
                err.code === 'KV_LOCK_FAILED' ||
                err.code === 'KV_WRITE_CONFLICT' ||
                err.code === 'KV_WRITE_OUTCOME_UNKNOWN' ||
                err.code === 'KV_LOCK_QUARANTINED_PUT_UNKNOWN' ||
                err.code === 'KV_CROSS_VM_LOCK_UNAVAILABLE')
            ) {
              settlementErrors.push({ profile: p.id, code: err.code, error: err.message });
              failedInstances.push({ profile: p.id, kind: 'settlement', code: err.code, error: err.message });
              const revObj = ensureRevocationTracker();
              revObj.ok = false;
              revObj.failedRevocations.push({ profile: p.id, code: err.code, error: err.message });
              continue;
            }
            const msg = err instanceof Error ? err.message : String(err);
            failedInstances.push({ profile: p.id, error: msg });
            if (hybridTouched && wantCloudMode) {
              const revObj = ensureRevocationTracker();
              revObj.ok = false;
              revObj.failedRevocations.push({ profile: p.id, error: msg });
              try {
                if (startObsForP.length > 0) {
                  await recordObligationFailureInKv(
                    startObsForP.map((obMeta) => ({
                      profile: p.id,
                      obligationId: obMeta.id,
                      expectedGen: obMeta.gen,
                      sn: '',
                    })),
                  );
                } else {
                  // P1-1: expectedGen: null ONLY creates a fenced disable-seq obligation if KV still has 0 obligations AND stays cloud!
                  await recordObligationFailureInKv([
                    {
                      profile: p.id,
                      expectedGen: null,
                      requireCloudMode: true,
                      allInstances: true,
                      scope: 'all',
                      reason: 'hybrid-off',
                    },
                  ]);
                }
              } catch (kvErr) {
                const kvMsg = kvErr instanceof Error ? kvErr.message : String(kvErr);
                const kvCode = kvErr instanceof PluginError ? kvErr.code : 'KV_WRITE_FAILED';
                settlementErrors.push({ profile: p.id, code: kvCode, error: kvMsg });
              }
            }
          }
        }
        if (settlementErrors.length > 0) {
          if (revocation) {
            revocation.ok = false;
            revocation.settlementErrors = settlementErrors;
          }
          throw new PluginError(
            settlementErrors[0].code || 'KV_WRITE_FAILED',
            settlementErrors[0].error || 'Settlement KV write failed',
            { settlementErrors, ...(revocation ? { revocation } : {}), syncedInstances, failedInstances },
          );
        }
      } else if (turningGlobalAiOff) {
        revocation = await revokeHostManagedChatOnRunningProfiles(nextCfg, {
          onlyScope: DEFAULT_VAULT_SCOPE,
          reason: 'ai-disabled',
          expectedObligations: createdPendingObsMap,
          alreadyPersistedPending: true,
        });
        for (const f of revocation.failedRevocations || []) {
          failedInstances.push({
            profile: f.profile,
            ...(f.sn ? { sn: f.sn } : {}),
            kind: 'revoke',
            error: f.error || 'Revocation failed',
          });
        }
      }

      let specSync = null;
      if (input.syncSpec !== false && (changedKeys.includes('default_cpus') || changedKeys.includes('default_resolution'))) {
        const list = Array.isArray(nextCfg.profiles) ? nextCfg.profiles : [];
        const reqTargetId = typeof input.profile === 'string' ? input.profile.trim() : '';
        const targetProf = reqTargetId
          ? list.find((p) => p.id === reqTargetId)
          : (list.find((p) => p.id === nextCfg.defaultProfileId) || list[0]);
        if (targetProf) {
          const specArgs = { profile: targetProf.id };
          if (changedKeys.includes('default_cpus') && !targetProf.cpus) specArgs.cpus = nextCfg.default_cpus;
          if (changedKeys.includes('default_resolution') && !targetProf.resolution) specArgs.resolution = nextCfg.default_resolution;
          if (specArgs.cpus !== undefined || specArgs.resolution !== undefined) {
            try {
              const sp = await opUpdateSpec(nextCfg, specArgs, {});
              specSync = {
                profile: targetProf.id,
                profileId: targetProf.id,
                ok: true,
                restartRequired: Boolean(sp?.restartRequired),
                liveResized: Boolean(sp?.liveResized),
                cpus: sp?.cpus,
                resolution: sp?.resolution,
              };
            } catch (err) {
              specSync = {
                profile: targetProf.id,
                profileId: targetProf.id,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              };
            }
          }
        }
      }

      reply(true, {
        ok: true,
        localSaved: true,
        changedKeys,
        preferences: {
          default_backend: nextCfg.default_backend || 'cnb',
          default_resolution: nextCfg.default_resolution || DEFAULT_RESOLUTION,
          default_cpus: normalizeCpus(nextCfg.default_cpus || 4, 4),
          viewer_open_mode: nextCfg.viewer_open_mode || 'sidebar',
          profile_strategy: nextCfg.profile_strategy || 'default',
          auto_open_on_handoff: nextCfg.auto_open_on_handoff !== false,
          auto_overlay: nextCfg.auto_overlay !== false,
          hybrid_mode_enabled: nextCfg.hybrid_mode_enabled !== false,
          hybrid_embedded_chat: nextCfg.hybrid_embedded_chat === 'visible' ? 'visible' : 'hidden',
          hybrid_compact_bar: nextCfg.hybrid_compact_bar !== false,
          global_ai: sanitizeGlobalAiConfig(nextCfg.global_ai),
          defaultProfileId: nextCfg.defaultProfileId || '',
        },
        syncedInstances,
        failedInstances,
        skippedInstances,
        syncedProfiles,
        syncedModeProfiles,
        ...(revocation ? { revocation } : {}),
        specSync,
      });
      return;
    }

    if (method === 'ui/get_ai_config') {
      const reqScope = String(params?.scope || DEFAULT_VAULT_SCOPE).trim() || DEFAULT_VAULT_SCOPE;
      const gate = getAiKeyPushGate(cfg, reqScope);
      let keyConfigured = false;
      let keyExists = false;
      let keyPushable = false;
      let needsResave = false;
      let unverified = false;
      let blocked = Boolean(gate.blocked);
      let keyErrorCode = '';
      let keyError = '';
      try {
        const st = await cindy.node.request({
          method: 'vault/chat_key_status',
          params: { scope: reqScope, minKeyGen: gate.minKeyGen },
          timeoutMs: 10000,
        });
        if (!st?.ok) {
          unverified = true;
          keyErrorCode = st?.errorCode || 'VAULT_READ_ERROR';
          keyError = st?.message || 'Failed to read AI API key status from Vault.';
        } else {
          const ks = st.result || {};
          keyConfigured = Boolean(ks.configured);
          keyExists = Boolean(ks.exists);
          keyPushable = Boolean(ks.pushable) && !gate.blocked;
          needsResave = Boolean(ks.needsResave);
          unverified = Boolean(ks.unverified || ks.ok === false);
          blocked = Boolean(gate.blocked || ks.blocked);
          keyErrorCode = ks.errorCode || (gate.blocked ? 'CHAT_KEY_PUSH_BLOCKED' : '');
          keyError = ks.error || '';
        }
      } catch (err) {
        unverified = true;
        keyErrorCode = err?.code || 'VAULT_READ_ERROR';
        keyError = err instanceof Error ? err.message : String(err);
      }
      reply(true, {
        ok: true,
        scope: reqScope,
        keyConfigured,
        exists: keyExists,
        pushable: keyPushable,
        needsResave,
        unverified,
        blocked,
        ...(keyErrorCode ? { errorCode: keyErrorCode } : {}),
        ...(keyError ? { error: keyError } : {}),
        hybrid_mode_enabled: cfg.hybrid_mode_enabled !== false,
        hybrid_embedded_chat: cfg.hybrid_embedded_chat === 'visible' ? 'visible' : 'hidden',
        hybrid_compact_bar: cfg.hybrid_compact_bar !== false,
        global_ai: sanitizeGlobalAiConfig(cfg.global_ai),
      });
      return;
    }

    if (method === 'ui/clear_ai_key') {
      const reqScope = String(params?.scope || DEFAULT_VAULT_SCOPE).trim() || DEFAULT_VAULT_SCOPE;
      const targetScope = reqScope === DEFAULT_VAULT_SCOPE ? DEFAULT_VAULT_SCOPE : validateIsolatedVaultScope(reqScope);
      let nextClearSeq = 0;
      let nextMinKeyGen = 0;
      let clearObsMap = {};
      const nextCfg = await mutateKvConfig((latestCfg) => {
        const draft = { ...latestCfg };
        const gateEntry = applyKeyPushGateBlockOnDraft(draft, targetScope, 'key-cleared');
        nextClearSeq = gateEntry.clearSeq;
        nextMinKeyGen = gateEntry.minKeyGen;
        // Freeze BOTH maxHostKeyGen AND current host_inject_seq inside the cross-VM KV lock!
        const keyClearFence = {
          mode: 'source-key-gen',
          hostKeySource: `scope:${targetScope}`,
          maxHostKeyGen: Math.max(0, nextMinKeyGen - 1),
          maxSourceInjectSeq: normalizeNonNegInt(latestCfg.host_inject_seq, 0),
        };
        const affectedIds = getProfileIdsUsingAiScope(draft, { onlyScope: targetScope });
        clearObsMap = {};
        if (affectedIds.length > 0) {
          clearObsMap = applyPendingRevocationsOnDraft(
            draft,
            affectedIds.map((pid) => ({
              profile: pid,
              allInstances: true,
              scope: targetScope,
              kind: 'key-clear',
              reason: 'key-cleared',
              revokeFence: keyClearFence,
            })),
          );
        }
        return draft;
      });
      let clearErr = null;
      let clearResult = null;
      let bookkeepingErr = null;
      try {
        const clr = await cindy.node.request({
          method: 'vault/clear_chat_api_key',
          params: { scope: targetScope, clearSeq: nextClearSeq, minKeyGen: nextMinKeyGen },
          timeoutMs: 15000,
        });
        const classified = classifyClearChatKeyReceipt(clr, {
          scope: targetScope,
          clearSeq: nextClearSeq,
          minKeyGen: nextMinKeyGen,
        });
        if (classified.kind === 'stale-ignored' || classified.kind === 'verified') {
          clearResult = classified.result;
        } else {
          clearErr = {
            code: classified.code || 'VAULT_CLEAR_UNVERIFIED',
            message: classified.message || t('清除 AI 模型密钥失败。', 'Failed to clear AI API key.'),
            result: classified.result,
          };
        }
      } catch (err) {
        clearErr = {
          code: err?.code || 'VAULT_CLEAR_INCOMPLETE',
          message: err instanceof Error ? err.message : String(err),
          result: null,
        };
      }
      if (!clearErr && clearResult?.staleClearIgnored !== true) {
        try {
          await clearPendingClearOnKv(targetScope, nextClearSeq);
        } catch (err) {
          bookkeepingErr = {
            code: err?.code || 'KV_WRITE_FAILED',
            message: err instanceof Error ? err.message : String(err),
          };
        }
      }
      const revocation =
        clearResult?.staleClearIgnored === true
          ? { ok: true, skippedStale: true, revokedInstances: [], failedRevocations: [], unrevokedOffline: [] }
          : await revokeHostManagedChatOnRunningProfiles(nextCfg, {
              onlyScope: targetScope,
              reason: 'key-cleared',
              expectedObligations: clearObsMap,
              alreadyPersistedPending: true,
            });
      bc?.postMessage({ type: targetScope === DEFAULT_VAULT_SCOPE ? 'settings-changed' : 'vault-scopes-changed', scope: targetScope });
      if (clearErr) {
        throw new PluginError(clearErr.code, clearErr.message, {
          localErr: clearErr,
          bookkeepingErr,
          revocation,
          vaultResult: clearErr.result,
        });
      }
      if (bookkeepingErr) {
        throw new PluginError(bookkeepingErr.code, bookkeepingErr.message, {
          localErr: null,
          bookkeepingErr,
          revocation,
          scope: targetScope,
          clearSeq: nextClearSeq,
          minKeyGen: nextMinKeyGen,
        });
      }
      reply(true, {
        ok: true,
        scope: targetScope,
        configured: false,
        clearSeq: nextClearSeq,
        minKeyGen: nextMinKeyGen,
        ...(clearResult || {}),
        revocation,
      });
      return;
    }

    if (method === 'ui/save_ai_config') {
      const input = params && typeof params === 'object' ? params : {};
      const isClearKey = input.clearApiKey === true;
      const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
      const aiPatch = input.global_ai && typeof input.global_ai === 'object' && !Array.isArray(input.global_ai)
        ? input.global_ai
        : input;
      const aiPatchFields = {};
      for (const k of ['enabled', 'provider', 'baseUrl', 'model', 'visionModel', 'injectOnBoot']) {
        if (Object.prototype.hasOwnProperty.call(aiPatch, k) && aiPatch[k] !== undefined) {
          aiPatchFields[k] = aiPatch[k];
        }
      }
      const hasGlobalModeProp = Object.prototype.hasOwnProperty.call(aiPatch, 'mode') && aiPatch.mode !== undefined;
      const entryClearSeq = getAiKeyPushGate(cfg, DEFAULT_VAULT_SCOPE).clearSeq;

      let nextGlobalAi = null;
      let prevAiEnabled = Boolean(cfg.global_ai?.enabled);
      let turningAiOff = false;
      let nextClearSeq = 0;
      let nextMinKeyGen = 0;
      let revokeObsMap = {};
      let nextCfg = cfg;
      let keyConfigured = false;
      let clearErr = null;
      let clearResult = null;
      let bookkeepingErr = null;
      let localErr = null;
      let kvCommittedForSave = false;

      const buildGlobalAiDraft = (latestCfg) => {
        prevAiEnabled = Boolean(latestCfg.global_ai?.enabled);
        const rawMergedAi = {
          ...(latestCfg.global_ai || DEFAULT_GLOBAL_AI),
          ...aiPatchFields,
          ...(hasGlobalModeProp ? { mode: aiPatch.mode } : {}),
        };
        const disablingOnly =
          !hasGlobalModeProp &&
          !apiKey &&
          rawMergedAi.enabled === false &&
          aiPatchFields.provider === undefined &&
          aiPatchFields.baseUrl === undefined;
        const aiVal = disablingOnly
          ? { normalizedBaseUrl: undefined }
          : validateMergedAiConfig(rawMergedAi, { apiKey, isGlobalAi: true });
        nextGlobalAi = sanitizeGlobalAiConfig({
          ...rawMergedAi,
          ...(aiVal.normalizedBaseUrl !== undefined ? { baseUrl: aiVal.normalizedBaseUrl } : {}),
        });
        const draft = {
          ...latestCfg,
          global_ai: nextGlobalAi,
        };
        turningAiOff = prevAiEnabled && !nextGlobalAi.enabled;
        revokeObsMap = {};
        if (turningAiOff) {
          const disableSeqFence = {
            mode: 'disable-seq',
            maxHostInjectSeq: normalizeNonNegInt(latestCfg.host_inject_seq, 0),
          };
          const affectedIds = getProfileIdsUsingAiScope(draft, { onlyScope: DEFAULT_VAULT_SCOPE });
          if (affectedIds.length > 0) {
            revokeObsMap = applyPendingRevocationsOnDraft(
              draft,
              affectedIds.map((pid) => ({
                profile: pid,
                allInstances: true,
                scope: DEFAULT_VAULT_SCOPE,
                reason: 'ai-disabled',
                revokeFence: disableSeqFence,
              })),
            );
          }
        }
        return draft;
      };

      if (isClearKey) {
        // When clearApiKey === true: IGNORE ALL attached config patches, atomically bump gate + pending_ai_revocations + full 3-tuple source-key-gen fence!
        nextCfg = await mutateKvConfig((latestCfg) => {
          prevAiEnabled = Boolean(latestCfg.global_ai?.enabled);
          nextGlobalAi = sanitizeGlobalAiConfig(latestCfg.global_ai);
          const draft = { ...latestCfg, global_ai: nextGlobalAi };
          const gateEntry = applyKeyPushGateBlockOnDraft(draft, DEFAULT_VAULT_SCOPE, 'key-cleared');
          nextClearSeq = gateEntry.clearSeq;
          nextMinKeyGen = gateEntry.minKeyGen;
          const keyClearFence = {
            mode: 'source-key-gen',
            hostKeySource: `scope:${DEFAULT_VAULT_SCOPE}`,
            maxHostKeyGen: Math.max(0, nextMinKeyGen - 1),
            maxSourceInjectSeq: normalizeNonNegInt(latestCfg.host_inject_seq, 0),
          };
          const affectedIds = getProfileIdsUsingAiScope(draft, { onlyScope: DEFAULT_VAULT_SCOPE });
          revokeObsMap = {};
          if (affectedIds.length > 0) {
            revokeObsMap = applyPendingRevocationsOnDraft(
              draft,
              affectedIds.map((pid) => ({
                profile: pid,
                allInstances: true,
                scope: DEFAULT_VAULT_SCOPE,
                kind: 'key-clear',
                reason: 'key-cleared',
                revokeFence: keyClearFence,
              })),
            );
          }
          return draft;
        });
        try {
          const clr = await cindy.node.request({
            method: 'vault/clear_chat_api_key',
            params: { scope: DEFAULT_VAULT_SCOPE, clearSeq: nextClearSeq, minKeyGen: nextMinKeyGen },
            timeoutMs: 15000,
          });
          const classified = classifyClearChatKeyReceipt(clr, {
            scope: DEFAULT_VAULT_SCOPE,
            clearSeq: nextClearSeq,
            minKeyGen: nextMinKeyGen,
          });
          if (classified.kind === 'stale-ignored' || classified.kind === 'verified') {
            clearResult = classified.result;
          } else {
            clearErr = {
              code: classified.code || 'VAULT_CLEAR_UNVERIFIED',
              message: classified.message || t('清除 AI 模型密钥失败。', 'Failed to clear AI API key.'),
              result: classified.result,
            };
          }
        } catch (err) {
          clearErr = {
            code: err?.code || 'VAULT_CLEAR_INCOMPLETE',
            message: err instanceof Error ? err.message : String(err),
            result: null,
          };
        }
        if (!clearErr && clearResult?.staleClearIgnored !== true) {
          try {
            await clearPendingClearOnKv(DEFAULT_VAULT_SCOPE, nextClearSeq);
          } catch (err) {
            bookkeepingErr = {
              code: err?.code || 'KV_WRITE_FAILED',
              message: err instanceof Error ? err.message : String(err),
            };
          }
        }
        keyConfigured = false;
      } else if (apiKey) {
        // Single atomic KV write: updates global_ai (+ pending_ai_revocations if turningAiOff) AND reserves save fence together!
        // Rejects immediately if clearSeq advanced since RPC entry (never auto-rebinds old save intent!).
        try {
          const saved = await saveChatApiKeyWithFence({
            scope: DEFAULT_VAULT_SCOPE,
            apiKey,
            getOrigin: () => ({
              provider: nextGlobalAi?.provider || '',
              baseUrl: nextGlobalAi?.baseUrl || '',
            }),
            expectedEntryClearSeq: entryClearSeq,
            draftMutator: (latestCfg) => {
              const draft = buildGlobalAiDraft(latestCfg);
              kvCommittedForSave = true;
              return draft;
            },
          });
          keyConfigured = Boolean(saved.result?.configured);
          nextCfg = saved.nextCfg;
        } catch (err) {
          localErr = err;
          if (kvCommittedForSave) {
            try {
              nextCfg = await readKvConfig();
            } catch {}
          }
        }
      } else {
        nextCfg = await mutateKvConfig((latestCfg) => {
          const draft = buildGlobalAiDraft(latestCfg);
          kvCommittedForSave = true;
          return draft;
        });
        try {
          const curGate = getAiKeyPushGate(nextCfg, DEFAULT_VAULT_SCOPE);
          const safeMinKeyGen = isStrictNonNegSafeInt(curGate.minKeyGen) ? curGate.minKeyGen : 0;
          const st = await cindy.node.request({
            method: 'vault/chat_key_status',
            params: { scope: DEFAULT_VAULT_SCOPE, minKeyGen: safeMinKeyGen },
            timeoutMs: 10000,
          });
          if (!st?.ok || st.result?.ok === false) {
            localErr = new PluginError(
              st?.result?.errorCode || st?.errorCode || 'VAULT_CORRUPT',
              st?.result?.error || st?.message || t('默认 Vault 域状态损坏或不可读，拒绝报告保存成功。', 'Default Vault scope is corrupt or unreadable.'),
            );
          } else {
            keyConfigured = Boolean(st.result?.configured);
          }
        } catch (err) {
          localErr =
            err instanceof PluginError
              ? err
              : new PluginError(err?.code || 'VAULT_CORRUPT', err instanceof Error ? err.message : String(err));
        }
      }

      bc?.postMessage({ type: 'settings-changed' });

      // Independently execute remote revocation BEFORE throwing any clearErr or localErr:
      //   - Clear key (unless Worker reported staleClearIgnored=true)
      //   - Turning AI off (even if Vault status check or new-key save failed!)
      //   - Repeat disable (global_ai.enabled === false) with existing scope-matching pending revocations (carrying original gens!)
      let revocation = null;
      if (isClearKey) {
        revocation =
          clearResult?.staleClearIgnored === true
            ? { ok: true, skippedStale: true, revokedInstances: [], failedRevocations: [], unrevokedOffline: [] }
            : await revokeHostManagedChatOnRunningProfiles(nextCfg, {
                onlyScope: DEFAULT_VAULT_SCOPE,
                reason: 'key-cleared',
                expectedObligations: revokeObsMap,
                alreadyPersistedPending: true,
              });
      } else if (kvCommittedForSave) {
        if (turningAiOff) {
          revocation = await revokeHostManagedChatOnRunningProfiles(nextCfg, {
            onlyScope: DEFAULT_VAULT_SCOPE,
            reason: 'ai-disabled',
            expectedObligations: revokeObsMap,
            alreadyPersistedPending: true,
          });
        } else if (nextGlobalAi && nextGlobalAi.enabled === false && hasPendingForScope(nextCfg, DEFAULT_VAULT_SCOPE)) {
          const repeatPending = getPendingProfilesForScope(nextCfg, DEFAULT_VAULT_SCOPE);
          revocation = await revokeHostManagedChatOnRunningProfiles(nextCfg, {
            onlyScope: DEFAULT_VAULT_SCOPE,
            onlyProfileIds: repeatPending.profileIds,
            reason: 'ai-disabled',
            expectedObligations: repeatPending.expectedObligationsByProfile,
            alreadyPersistedPending: true,
          });
        }
      }

      if (clearErr) {
        throw new PluginError(clearErr.code, clearErr.message, {
          localErr: clearErr,
          bookkeepingErr,
          revocation,
          vaultResult: clearErr.result,
        });
      }
      if (bookkeepingErr) {
        throw new PluginError(bookkeepingErr.code, bookkeepingErr.message, {
          localErr: null,
          bookkeepingErr,
          revocation,
          scope: DEFAULT_VAULT_SCOPE,
          clearSeq: nextClearSeq,
          minKeyGen: nextMinKeyGen,
        });
      }
      if (localErr) {
        const origCode =
          localErr instanceof PluginError
            ? localErr.code
            : (typeof localErr?.code === 'string' && localErr.code ? localErr.code : 'VAULT_ERROR');
        const origMsg = localErr instanceof Error ? localErr.message : String(localErr);
        const origDetails =
          localErr instanceof PluginError && localErr.details && typeof localErr.details === 'object'
            ? localErr.details
            : {};
        throw new PluginError(origCode, origMsg, {
          ...origDetails,
          localErr: { code: origCode, message: origMsg },
          ...(bookkeepingErr ? { bookkeepingErr } : {}),
          ...(revocation ? { revocation } : {}),
        });
      }

      let syncResult = null;
      if (input.syncRunning === true && nextGlobalAi.enabled && !isClearKey) {
        syncResult = await syncRunningProfilesHybridAndAi(nextCfg, {
          profile: typeof input.profile === 'string' ? input.profile.trim() : '',
          syncMode: true,
          syncAi: true,
          forceAi: true,
        });
      }

      reply(true, {
        ok: true,
        localSaved: true,
        global_ai: nextGlobalAi,
        keyConfigured,
        ...(clearResult?.staleClearIgnored ? { staleClearIgnored: true } : {}),
        ...(revocation ? { revocation } : {}),
        ...(syncResult ? { sync: syncResult } : {}),
      });
      return;
    }

    if (method === 'ui/sync_hybrid_and_ai') {
      const res = await syncRunningProfilesHybridAndAi(cfg, {
        profile: typeof params?.profile === 'string' ? params.profile.trim() : '',
        syncMode: params?.syncMode !== false,
        syncAi: params?.syncAi !== false,
        forceAi: params?.forceAi !== false,
        explicitHybridEnable: params?.explicitHybridEnable === true,
      });
      reply(true, res);
      return;
    }

    if (method === 'ui/set_scope_chat_api_key') {
      const scope = validateIsolatedVaultScope(params?.scope);
      const apiKey = typeof params?.apiKey === 'string' ? params.apiKey.trim() : '';
      if (!apiKey) throw new PluginError('VAULT_INVALID_VALUE', t('请输入非空模型 API Key。', 'AI API key must be non-empty.'));
      const ownerProf = (Array.isArray(cfg.profiles) ? cfg.profiles : []).find(
        (p) => p.vaultMode === 'isolated' && p.vaultScope === scope,
      );
      const effProv = String(params?.provider || ownerProf?.aiOverride?.provider || '').trim().toLowerCase();
      const rawEffBase = params?.baseUrl !== undefined ? params.baseUrl : (ownerProf?.aiOverride?.baseUrl ?? '');
      const aiVal = validateMergedAiConfig({ provider: effProv, baseUrl: rawEffBase }, { apiKey });
      const effBase = aiVal.normalizedBaseUrl !== undefined ? aiVal.normalizedBaseUrl : String(rawEffBase || '').trim();
      const entryClearSeq = getAiKeyPushGate(cfg, scope).clearSeq;
      const saved = await saveChatApiKeyWithFence({
        scope,
        apiKey,
        provider: effProv,
        baseUrl: effBase,
        expectedEntryClearSeq: entryClearSeq,
      });
      bc?.postMessage({ type: 'vault-scopes-changed', scope });
      reply(true, saved.result);
      return;
    }

    if (method === 'ui/clear_scope_chat_api_key') {
      const scope = validateIsolatedVaultScope(params?.scope);
      let nextClearSeq = 0;
      let nextMinKeyGen = 0;
      let clearObsMap = {};
      const nextCfg = await mutateKvConfig((latestCfg) => {
        const draft = { ...latestCfg };
        const gateEntry = applyKeyPushGateBlockOnDraft(draft, scope, 'key-cleared');
        nextClearSeq = gateEntry.clearSeq;
        nextMinKeyGen = gateEntry.minKeyGen;
        const keyClearFence = {
          mode: 'source-key-gen',
          hostKeySource: `scope:${scope}`,
          maxHostKeyGen: Math.max(0, nextMinKeyGen - 1),
          maxSourceInjectSeq: normalizeNonNegInt(latestCfg.host_inject_seq, 0),
        };
        const affectedIds = getProfileIdsUsingAiScope(draft, { onlyScope: scope });
        clearObsMap = {};
        if (affectedIds.length > 0) {
          clearObsMap = applyPendingRevocationsOnDraft(
            draft,
            affectedIds.map((pid) => ({
              profile: pid,
              allInstances: true,
              scope,
              kind: 'key-clear',
              reason: 'key-cleared',
              revokeFence: keyClearFence,
            })),
          );
        }
        return draft;
      });
      let clearErr = null;
      let clearResult = null;
      let bookkeepingErr = null;
      try {
        const res = await cindy.node.request({
          method: 'vault/clear_chat_api_key',
          params: { scope, clearSeq: nextClearSeq, minKeyGen: nextMinKeyGen },
          timeoutMs: 15000,
        });
        const classified = classifyClearChatKeyReceipt(res, {
          scope,
          clearSeq: nextClearSeq,
          minKeyGen: nextMinKeyGen,
        });
        if (classified.kind === 'stale-ignored' || classified.kind === 'verified') {
          clearResult = classified.result;
        } else {
          clearErr = {
            code: classified.code || 'VAULT_CLEAR_UNVERIFIED',
            message: classified.message || t('清除独立域模型密钥失败。', 'Failed to clear isolated AI API key.'),
            result: classified.result,
          };
        }
      } catch (err) {
        clearErr = {
          code: err?.code || 'VAULT_CLEAR_INCOMPLETE',
          message: err instanceof Error ? err.message : String(err),
          result: null,
        };
      }
      if (!clearErr && clearResult?.staleClearIgnored !== true) {
        try {
          await clearPendingClearOnKv(scope, nextClearSeq);
        } catch (err) {
          bookkeepingErr = {
            code: err?.code || 'KV_WRITE_FAILED',
            message: err instanceof Error ? err.message : String(err),
          };
        }
      }
      const revocation =
        clearResult?.staleClearIgnored === true
          ? { ok: true, skippedStale: true, revokedInstances: [], failedRevocations: [], unrevokedOffline: [] }
          : await revokeHostManagedChatOnRunningProfiles(nextCfg, {
              onlyScope: scope,
              reason: 'key-cleared',
              expectedObligations: clearObsMap,
              alreadyPersistedPending: true,
            });
      bc?.postMessage({ type: 'vault-scopes-changed', scope });
      if (clearErr) {
        throw new PluginError(clearErr.code, clearErr.message, {
          localErr: clearErr,
          bookkeepingErr,
          revocation,
          vaultResult: clearErr.result,
        });
      }
      if (bookkeepingErr) {
        throw new PluginError(bookkeepingErr.code, bookkeepingErr.message, {
          localErr: null,
          bookkeepingErr,
          revocation,
          scope,
          clearSeq: nextClearSeq,
          minKeyGen: nextMinKeyGen,
        });
      }
      reply(true, { ...(clearResult || {}), clearSeq: nextClearSeq, minKeyGen: nextMinKeyGen, revocation });
      return;
    }

    if (method === 'ui/recover_pending_revocation_obligation') {
      const pid = String(params?.profile || params?.profileId || params?.pid || '').trim();
      const obId = String(params?.obligationId || params?.id || '').trim();
      const gen = params?.gen;
      const out = await recoverPendingRevocationObligationInKv({
        profileId: pid,
        obligationId: obId,
        gen,
        acknowledgeInvalidFence: params?.acknowledgeInvalidFence === true,
        acknowledgeLegacyPartialFence: params?.acknowledgeLegacyPartialFence === true,
      });
      bc?.postMessage({ type: 'settings-changed' });
      reply(true, out);
      return;
    }

    if (method === 'ui/scope_chat_key_status') {
      const scope = String(params?.scope || DEFAULT_VAULT_SCOPE).trim() || DEFAULT_VAULT_SCOPE;
      const gate = getAiKeyPushGate(cfg, scope);
      const res = await cindy.node.request({
        method: 'vault/chat_key_status',
        params: { scope, minKeyGen: gate.minKeyGen },
        timeoutMs: 10000,
      });
      if (!res?.ok) {
        throw new PluginError(
          res?.errorCode || 'VAULT_STATUS_ERROR',
          res?.message || t('读取模型密钥状态失败。', 'Failed to check AI API key status.'),
        );
      }
      const ks = res.result || {};
      reply(true, {
        ...ks,
        gateBlocked: Boolean(gate.blocked),
        blocked: Boolean(gate.blocked || ks.blocked),
        pushable: Boolean(ks.pushable) && !gate.blocked,
        ...(gate.blocked && !ks.errorCode ? { errorCode: 'CHAT_KEY_PUSH_BLOCKED' } : {}),
      });
      return;
    }

    if (method === 'ui/import_local_cli') {
      const scan = await cindy.node.request({ method: 'local/scan_clouddive_home', params: {} });
      if (!scan?.ok) throw new PluginError('SCAN_FAILED', scan?.message || 'Failed to scan ~/.config/clouddive');
      const found = Array.isArray(scan.result?.profiles) ? scan.result.profiles : [];
      let added = 0;
      let updated = 0;
      let conflicts = [];
      let nextDefault = '';
      let nextProfiles = [];
      const normSlugSafe = (r) => {
        const s = String(r || '').trim().replace(/^\/+|\/+$/g, '');
        if (!s) return '';
        try {
          return normalizeRepoSlug(s).toLowerCase();
        } catch {
          return s.toLowerCase();
        }
      };
      // P0-7: Acquire cross-VM _bootstrapPending coords for all imported repos BEFORE mutating /kv!
      const importCoords = [];
      const importCoordByKey = new Map();
      let importCommitted = false;
      try {
        for (const p of found) {
          const impBackend = p.backend === 'github' ? 'github' : 'cnb';
          const lk = buildBootstrapCoordKey(impBackend, p.repo);
          if (importCoordByKey.has(lk)) continue;
          const c = await acquirePendingCoord('_bootstrapPending', lk, {
            kind: 'import_local_cli',
            backend: impBackend,
            repo: p.repo,
            profileId: p.id,
            stage: 'importing_cli_profiles',
          });
          importCoords.push(c);
          importCoordByKey.set(lk, c);
        }

        await mutateKvConfig((latestCfg) => {
          const existing = Array.isArray(latestCfg.profiles) ? [...latestCfg.profiles] : [];
          const byId = new Map(existing.map((p) => [p.id, p]));
          const pendingMap = sanitizePendingCoordMap(latestCfg._bootstrapPending);
          for (const c of importCoords) {
            const cur = pendingMap[c.lockKey];
            if (!cur || cur.opId !== c.opId || cur.generation !== c.generation) {
              throw new PluginError('STALE_OPERATION_FENCED', t('导入提交前检测到并发代次变更，已拒绝覆盖。', 'Stale import fenced before KV commit.'));
            }
          }
          added = 0;
          updated = 0;
          conflicts = [];
          for (const p of found) {
            const impBackend = p.backend === 'github' ? 'github' : 'cnb';
            const lk = buildBootstrapCoordKey(impBackend, p.repo);
            const ownC = importCoordByKey.get(lk);
            assertNoBootstrapConflictOnCfg(latestCfg, lk, {
              ownOpId: ownC?.opId || '',
              ownGeneration: ownC?.generation || 0,
            });
            const prev = byId.get(p.id);
            if (prev) {
              const prevRepoNorm = normSlugSafe(prev.repo);
              const nextRepoNorm = normSlugSafe(p.repo);
              const prevBackend = prev.backend === 'github' ? 'github' : 'cnb';
              if (prevRepoNorm !== nextRepoNorm || prevBackend !== impBackend) {
                conflicts.push({
                  code: 'PROFILE_REPO_CONFLICT',
                  profileId: p.id,
                  existingRepo: prev.repo,
                  existingBackend: prevBackend,
                  importedRepo: p.repo,
                  importedBackend: impBackend,
                  reason: t(
                    `档案「${p.id}」已绑定 ${prevBackend.toUpperCase()} 仓库 ${prev.repo}，拒绝被本地 CLI 的 ${impBackend.toUpperCase()} 仓库 ${p.repo} 覆盖（防止继承旧 Vault 域）。`,
                    `Profile '${p.id}' is already bound to ${prevBackend} repo '${prev.repo}'; refusing overwrite with CLI ${impBackend} repo '${p.repo}'.`,
                  ),
                });
                continue;
              }
            }
            // P0-1: Brand-new CLI-imported profiles MUST be explicitly marked secretBindingUnverified: true (never treated as verified)!
            const merged = sanitizeProfileForKv({
              ...(prev || {}),
              id: p.id,
              label: prev?.label || p.label || p.id,
              backend: p.backend,
              repo: p.repo,
              branch: p.branch || prev?.branch || DEFAULT_BRANCH,
              port: p.port || prev?.port || DEFAULT_PORT,
              stateTag: p.stateTag || prev?.stateTag || DEFAULT_STATE_TAG,
              resolution: p.resolution || prev?.resolution || '',
              cpus: p.cpus || prev?.cpus || null,
              machine: p.machine || prev?.machine || '',
              location: p.location || prev?.location || '',
              workdirBinding: prev?.workdirBinding || '',
              sessionBinding: prev?.sessionBinding || '',
              taskKindBinding: prev?.taskKindBinding || '',
              ...(prev?.vaultMode ? { vaultMode: prev.vaultMode } : {}),
              ...(prev?.vaultScope ? { vaultScope: prev.vaultScope } : {}),
              ...(prev?.vaultProviderMode ? { vaultProviderMode: prev.vaultProviderMode } : {}),
              ...(prev?.aiOverride ? { aiOverride: sanitizeProfileAiOverride(prev.aiOverride) } : {}),
              ...(prev?.aiDisabled !== undefined ? { aiDisabled: Boolean(prev.aiDisabled) } : {}),
              ...(prev?.secretsRepo ? { secretsRepo: prev.secretsRepo } : {}),
              ...(prev?.secretsFile ? { secretsFile: prev.secretsFile } : {}),
              ...(prev
                ? {
                    ...(prev.repoStableId ? { repoStableId: prev.repoStableId } : {}),
                    ...(prev.secretBindingVerified !== undefined ? { secretBindingVerified: prev.secretBindingVerified === true } : {}),
                    ...(prev.secretBindingUnverified !== undefined ? { secretBindingUnverified: prev.secretBindingUnverified === true } : {}),
                    ...(prev.pendingSecretsSync ? { pendingSecretsSync: prev.pendingSecretsSync } : {}),
                  }
                : {
                    secretBindingVerified: false,
                    secretBindingUnverified: true,
                  }),
            });
            if (prev) updated += 1;
            else added += 1;
            byId.set(p.id, merged);
          }
          nextProfiles = [...byId.values()];
          nextDefault = latestCfg.defaultProfileId && byId.has(latestCfg.defaultProfileId)
            ? latestCfg.defaultProfileId
            : (nextProfiles.find((p) => p.id.includes('cindy'))?.id || nextProfiles[0]?.id || '');
          for (const c of importCoords) {
            delete pendingMap[c.lockKey];
          }
          return {
            ...latestCfg,
            profiles: nextProfiles,
            defaultProfileId: nextDefault,
            _bootstrapPending: pendingMap,
          };
        });
        importCommitted = true;
      } finally {
        if (!importCommitted) {
          for (const c of importCoords) {
            await releasePendingCoord(c, { markReconcileIfPostSent: false }).catch(() => {});
          }
        }
      }
      bc?.postMessage({ type: 'settings-changed' });
      reply(true, {
        homeExists: Boolean(scan.result?.homeExists),
        found: found.length,
        added,
        updated,
        skippedConflicts: conflicts.length,
        conflicts,
        defaultProfileId: nextDefault,
        profiles: nextProfiles,
      });
      return;
    }

    if (method === 'ui/plugin_home_status') {
      const res = await cindy.node.request({
        method: 'plugin/home_status',
        params: { pluginVersion: PLUGIN_VERSION },
        timeoutMs: 15000,
      });
      if (!res?.ok) throw new PluginError('PLUGIN_HOME_ERROR', res?.message || 'Failed to inspect plugin home');
      reply(true, res.result);
      return;
    }

    if (method === 'ui/init_plugin_home') {
      const res = await cindy.node.request({
        method: 'plugin/init_home',
        params: { pluginVersion: PLUGIN_VERSION },
        timeoutMs: 15000,
      });
      if (!res?.ok) throw new PluginError('PLUGIN_HOME_INIT_ERROR', res?.message || 'Failed to initialize plugin home');
      await cindy.node
        .request({
          method: 'plugin/sync_profiles',
          params: {
            profiles: Array.isArray(cfg.profiles) ? cfg.profiles : [],
            defaultProfileId: cfg.defaultProfileId || '',
            pluginVersion: PLUGIN_VERSION,
          },
          timeoutMs: 10000,
        })
        .catch(() => {});
      reply(true, res.result);
      return;
    }

    if (method === 'ui/vault_status') {
      const scope = params?.scope ? String(params.scope).trim() : DEFAULT_VAULT_SCOPE;
      const res = await cindy.node.request({
        method: 'vault/status',
        params: { scope },
        timeoutMs: 15000,
      });
      if (!res?.ok) throw new PluginError('VAULT_STATUS_ERROR', res?.message || 'Failed to check Vault status');
      reply(true, res.result);
      return;
    }

    if (method === 'ui/vault_list_scopes') {
      const res = await cindy.node.request({
        method: 'vault/list_scopes',
        params: {},
        timeoutMs: 15000,
      });
      if (!res?.ok) throw new PluginError('VAULT_STATUS_ERROR', res?.message || 'Failed to list Vault scopes');
      reply(true, res.result);
      return;
    }

    if (method === 'ui/vault_scope_status') {
      const scope = String(params?.scope || DEFAULT_VAULT_SCOPE).trim();
      const res = await cindy.node.request({
        method: 'vault/scope_status',
        params: { scope },
        timeoutMs: 15000,
      });
      if (!res?.ok) throw new PluginError('VAULT_STATUS_ERROR', res?.message || 'Failed to inspect Vault scope');
      reply(true, res.result);
      return;
    }

    if (method === 'ui/vault_set_secret') {
      const scope = validateIsolatedVaultScope(params?.scope);
      const key = assertNotProtectedChatKey(params?.key);
      const value = typeof params?.value === 'string' ? params.value.trim() : '';
      if (!value) throw new PluginError('VAULT_INVALID_VALUE', t('请输入非空令牌值。', 'Token value must be non-empty.'));
      // Write strictly to isolated scope in Node Worker; NEVER store in /kv or return plaintext!
      const res = await cindy.node.request({
        method: 'vault/set_secret',
        params: { scope, key, value },
        timeoutMs: 15000,
      });
      if (!res?.ok) {
        throw new PluginError(
          res?.errorCode || 'VAULT_WRITE_ERROR',
          res?.message || t(`更新隔离 Vault 域「${scope}」令牌失败。`, `Failed to update secret in isolated Vault '${scope}'.`),
        );
      }
      bc?.postMessage({ type: 'vault-scopes-changed', scope });
      reply(true, res.result);
      return;
    }

    if (method === 'ui/vault_delete_scope') {
      const scope = validateIsolatedVaultScope(params?.scope);
      const res = await cindy.node.request({
        method: 'vault/delete_scope_manual',
        params: { scope },
        timeoutMs: 15000,
      });
      if (!res?.ok) {
        throw new PluginError(
          res?.errorCode || 'VAULT_DELETE_ERROR',
          res?.message || t(`删除隔离 Vault 域「${scope}」失败。`, `Failed to delete isolated Vault '${scope}'.`),
        );
      }
      bc?.postMessage({ type: 'vault-scopes-changed', scope });
      reply(true, res.result);
      return;
    }

    if (method === 'ui/doctor') {
      const result = await opDoctor(cfg, { profile: params?.profile, repo: params?.repo, backend: params?.backend, branch: params?.branch }, {});
      reply(true, result);
      return;
    }

    if (method === 'ui/list_statuses') {
      const list = Array.isArray(cfg.profiles) ? cfg.profiles : [];
      const [results, homeSummary] = await Promise.all([
        Promise.all(
          list.slice(0, 12).map(async (p) => {
            const vMode = p.vaultMode === 'isolated' ? 'isolated' : 'inherit';
            const vScope = vMode === 'isolated' ? (p.vaultScope || '') : DEFAULT_VAULT_SCOPE;
            try {
              const st = await opStatus(cfg, { profile: p.id }, {});
              return {
                id: p.id,
                label: p.label || p.id,
                backend: p.backend,
                repo: p.repo,
                vaultMode: vMode,
                vaultScope: vScope,
                vaultProviderMode: p.vaultProviderMode || (vMode === 'isolated' ? 'file-encrypted' : 'host-safe-storage'),
                secretsRepo: p.secretsRepo || '',
                secretsFile: p.secretsFile || 'clouddive.yml',
                repoStableId: p.repoStableId || '',
                secretBindingVerified: p.secretBindingVerified === true,
                secretBindingUnverified: p.secretBindingUnverified === true,
                templateDriftFrozen: p.templateDriftFrozen === true,
                ...(p.pendingSecretsSync ? { pendingSecretsSync: sanitizePendingSecretsSync(p.pendingSecretsSync) } : {}),
                cpus: normalizeCpus(p.cpus ?? cfg.default_cpus ?? 4, 4),
                machine: p.machine || (p.backend === 'github' ? resolveGithubMachineStatic(p.cpus ?? cfg.default_cpus ?? 4).machine : ''),
                ok: true,
                ...st,
              };
            } catch (err) {
              return {
                id: p.id,
                label: p.label || p.id,
                backend: p.backend,
                repo: p.repo,
                vaultMode: vMode,
                vaultScope: vScope,
                vaultProviderMode: p.vaultProviderMode || (vMode === 'isolated' ? 'file-encrypted' : 'host-safe-storage'),
                secretsRepo: p.secretsRepo || '',
                secretsFile: p.secretsFile || 'clouddive.yml',
                repoStableId: p.repoStableId || '',
                secretBindingVerified: p.secretBindingVerified === true,
                secretBindingUnverified: p.secretBindingUnverified === true,
                templateDriftFrozen: p.templateDriftFrozen === true,
                ...(p.pendingSecretsSync ? { pendingSecretsSync: sanitizePendingSecretsSync(p.pendingSecretsSync) } : {}),
                cpus: normalizeCpus(p.cpus ?? cfg.default_cpus ?? 4, 4),
                ok: false,
                errorCode: err?.code || 'ERROR',
                error: err instanceof Error ? err.message : String(err),
                restartRequired: restartRequiredProfiles.has(p.id),
                runningCount: 0,
                workspaces: [],
              };
            }
          }),
        ),
        readPluginHomeSummary({ ensureInit: false }).catch(() => null),
      ]);
      reply(true, {
        profiles: results,
        defaultProfileId: cfg.defaultProfileId,
        defaultBackend: cfg.default_backend || 'cnb',
        ...(homeSummary ? { pluginHome: homeSummary } : {}),
      });
      return;
    }

    if (method === 'ui/up') {
      const upArgs = {
        ...(params?.profile !== undefined ? { profile: params.profile } : {}),
        ...(params?.repo !== undefined ? { repo: params.repo } : {}),
        ...(params?.backend !== undefined ? { backend: params.backend } : {}),
        ...(params?.branch !== undefined ? { branch: params.branch } : {}),
        ...(params?.owner !== undefined ? { owner: params.owner } : {}),
        ...(params?.autoBootstrap !== undefined ? { autoBootstrap: params.autoBootstrap } : {}),
        ...(params?.createNew !== undefined ? { createNew: params.createNew } : {}),
        ...(params?.resolution !== undefined ? { resolution: params.resolution } : {}),
        ...(params?.cpus !== undefined ? { cpus: params.cpus } : {}),
        ...(params?.machine !== undefined ? { machine: params.machine } : {}),
        ...(params?.location !== undefined ? { location: params.location } : {}),
        ...(params?.waitSeconds !== undefined ? { waitSeconds: params.waitSeconds } : {}),
        ...(params?.noTemplateWrite !== undefined ? { noTemplateWrite: params.noTemplateWrite } : {}),
        openViewer: params?.openViewer !== undefined ? params.openViewer : true,
      };
      const result = await opUp(cfg, upArgs, { allowAutoBootstrap: true });
      reply(true, result);
      return;
    }

    if (method === 'ui/open_viewer') {
      const result = await opOpenViewer(
        cfg,
        {
          profile: params?.profile,
          repo: params?.repo,
          backend: params?.backend,
          branch: params?.branch,
          openInSidebar: true,
        },
        {},
      );
      reply(true, result);
      return;
    }

    if (method === 'ui/set_resolution') {
      const result = await opManage(
        cfg,
        {
          operation: 'set_resolution',
          profile: params?.profile,
          repo: params?.repo,
          backend: params?.backend,
          branch: params?.branch,
          resolution: params?.resolution,
        },
        {},
      );
      reply(true, result);
      return;
    }

    if (method === 'ui/save') {
      const result = await opManage(
        cfg,
        {
          operation: 'save',
          profile: params?.profile,
          repo: params?.repo,
          backend: params?.backend,
          branch: params?.branch,
          sn: typeof params?.sn === 'string' ? params.sn : '',
          force: params?.force,
        },
        {},
      );
      reply(true, result);
      return;
    }

    if (method === 'ui/down') {
      const result = await opManage(
        cfg,
        {
          operation: 'down',
          profile: params?.profile,
          repo: params?.repo,
          backend: params?.backend,
          branch: params?.branch,
          sn: typeof params?.sn === 'string' ? params.sn : '',
          all: params?.all,
          noSave: params?.noSave,
          force: params?.force,
          allowSkippedSave: params?.allowSkippedSave,
        },
        {},
      );
      reply(true, result);
      return;
    }

    if (method === 'ui/archives') {
      const result = await opManage(
        cfg,
        {
          operation: 'archives',
          profile: params?.profile,
          repo: params?.repo,
          backend: params?.backend,
          branch: params?.branch,
        },
        {},
      );
      reply(true, result);
      return;
    }

    reply(false, `Unknown UI RPC method: ${method}`, { errorCode: 'UNKNOWN_METHOD' });
  } catch (err) {
    const errorCode = err instanceof PluginError ? err.code : (typeof err?.code === 'string' ? err.code : '');
    const details = err instanceof PluginError ? err.details : undefined;
    reply(false, err instanceof Error ? err.message : String(err), { errorCode, details });
  }
}

if (bc) {
  bc.onmessage = (ev) => {
    const data = ev?.data;
    if (data && data.type === 'rpc-call') {
      void handleUiRpc(data);
    }
  };
}

// ---------------------------------------------------------------------------
// Main Cindy Host Message Dispatcher
// ---------------------------------------------------------------------------

async function initLocale() {
  try {
    const r = await cindy.request({ kind: 'app-context' });
    if (r?.ok && r.context) {
      currentLocale = r.context.uiLocale || r.context.locale || 'zh-CN';
    }
  } catch {}
}

void initLocale();
if (typeof cindy.ping === 'function') {
  void cindy.ping().then(() => publishStatusbarContribution()).catch(() => {});
}

cindy.onHostMessage(async (msg) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'ui-consumers') {
    void publishStatusbarContribution();
    return;
  }

  if (msg.type === 'host-context-changed' && msg.context) {
    currentLocale = msg.context.uiLocale || msg.context.locale || currentLocale;
    bc?.postMessage({ type: 'locale-changed', context: msg.context });
    return;
  }

  if (msg.type === 'event' && msg.name === 'card-action') {
    await handleCardAction(msg);
    return;
  }

  if (msg.type !== 'tool-call') return;

  const callId = msg.callId;
  const args = msg.args && typeof msg.args === 'object' ? msg.args : {};
  const sessionCtx = args.session_context && typeof args.session_context === 'object' ? args.session_context : null;
  const sessionId = sessionCtx?.session_id || undefined;
  const ctx = { callId, sessionId, sessionCtx };

  const isAppUiTool = msg.tool === 'clouddive_ui_state' || msg.tool === 'clouddive_ui_action';

  try {
    const cfg = await readKvConfig();
    let result;
    switch (msg.tool) {
      case 'clouddive_up': {
        const upArgs = {
          ...(args.profile !== undefined ? { profile: args.profile } : {}),
          ...(args.repo !== undefined ? { repo: args.repo } : {}),
          ...(args.backend !== undefined ? { backend: args.backend } : {}),
          ...(args.branch !== undefined ? { branch: args.branch } : {}),
          ...(args.owner !== undefined ? { owner: args.owner } : {}),
          ...(args.autoBootstrap !== undefined ? { autoBootstrap: args.autoBootstrap } : {}),
          ...(args.createNew !== undefined ? { createNew: args.createNew } : {}),
          ...(args.resolution !== undefined ? { resolution: args.resolution } : {}),
          ...(args.cpus !== undefined ? { cpus: args.cpus } : {}),
          ...(args.machine !== undefined ? { machine: args.machine } : {}),
          ...(args.location !== undefined ? { location: args.location } : {}),
          ...(args.waitSeconds !== undefined ? { waitSeconds: args.waitSeconds } : {}),
          ...(args.openViewer !== undefined ? { openViewer: args.openViewer } : {}),
          ...(args.noTemplateWrite !== undefined ? { noTemplateWrite: args.noTemplateWrite } : {}),
          ...(args.force !== undefined ? { force: args.force } : {}),
          ...(args.confirmInitEmpty !== undefined ? { confirmInitEmpty: args.confirmInitEmpty } : {}),
          ...(args.allowArchiveKeyInit !== undefined ? { allowArchiveKeyInit: args.allowArchiveKeyInit } : {}),
          ...(args.confirmOverwriteGlobalToken !== undefined ? { confirmOverwriteGlobalToken: args.confirmOverwriteGlobalToken } : {}),
        };
        result = await opUp(cfg, upArgs, { ...ctx, allowAutoBootstrap: true });
        break;
      }
      case 'clouddive_status':
        result = await opStatus(cfg, args, ctx);
        break;
      case 'clouddive_open_viewer':
        result = await opOpenViewer(cfg, args, ctx);
        break;
      case 'clouddive_handoff':
        result = await opHandoff(cfg, args, ctx);
        break;
      case 'clouddive_web_search':
        result = await opWebSearch(cfg, args, ctx);
        break;
      case 'clouddive_browser':
        result = await opBrowser(cfg, args, ctx);
        break;
      case 'clouddive_desktop':
        result = await opDesktop(cfg, args, ctx);
        break;
      case 'clouddive_exec':
        result = await opExec(cfg, args, ctx);
        break;
      case 'clouddive_manage':
        result = await opManage(cfg, args, ctx);
        break;
      case 'clouddive_ui_state':
        result = wrapMcpToolResult(await opUiState(cfg, args, ctx));
        break;
      case 'clouddive_ui_action':
        result = wrapMcpToolResult(await opUiAction(cfg, args, ctx));
        break;
      default:
        throw new PluginError('UNKNOWN_TOOL', `Unknown tool: ${msg.tool}`);
    }

    await cindy.send({ type: 'tool-result', callId, ok: true, result });
  } catch (err) {
    const code = err instanceof PluginError ? err.code : 'CLOUDDIVE_ERROR';
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMessage = scrubSensitiveErrorText(rawMsg);
    if (isAppUiTool) {
      const safeExtra = err instanceof PluginError ? pickSafeErrorFieldsForMcp(err.details) : {};
      await cindy.send({
        type: 'tool-result',
        callId,
        ok: true,
        result: wrapMcpToolResult({ ok: false, errorCode: code, error: safeMessage, ...safeExtra }, true),
      });
      return;
    }
    await cindy.send({
      type: 'tool-result',
      callId,
      ok: false,
      errorCode: code,
      message: safeMessage,
    });
  }
});
