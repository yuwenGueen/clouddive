/* global cindy, BroadcastChannel, fetch */
// CloudDive Cindy Plugin Brain v0.6.1
// Browser sandbox — zero direct Node/network/fs; uses cindy.fetch (global Vault), cindy.node vault/proxy_fetch (isolated Vault), cindy.preview, cindy.ui, /kv, /secrets.

const PLUGIN_VERSION = '0.6.1';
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
const ALLOWED_LIVE_PROVIDERS = new Set(['qwen', 'glm', 'gemini', 'openai', 'custom']);
const ALLOWED_AI_OVERRIDE_MODES = new Set(['inherit-global', 'isolated-custom', 'disabled']);
const PROTECTED_CHAT_SECRET_KEYS = new Set(['chat_api_key', 'chat_api_key_origin', 'chat_api_key_bundle']);
const MAX_AI_BASE_URL_LENGTH = 512;
const MAX_PROFILE_LABEL_LEN = 10;
const MAX_CONCURRENT_RUNNING_HOSTS = 3;
const DEFAULT_GLOBAL_AI = Object.freeze({
  enabled: false,
  provider: 'qwen',
  baseUrl: '',
  model: 'qwen-plus',
  visionModel: '',
  injectOnBoot: true,
});
const DEFAULT_LIVE_VOICE = Object.freeze({
  enabled: false,
  provider: 'qwen',
  label: '千问 Qwen-Omni',
  model: 'qwen-omni-turbo-realtime',
  voice: 'Chelsie',
  wsUrl: '',
  reuseChatKey: true,
  verified: null,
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
  panel_theme: 'auto',
  statusbar_auto_dot: true,
  hybrid_mode_enabled: true,
  hybrid_intent_gen: 0,
  hybrid_embedded_chat: 'visible',
  hybrid_embedded_chat_explicit: false,
  hybrid_compact_bar: true,
  global_ai: { ...DEFAULT_GLOBAL_AI },
  ai_models: [],
  active_ai_model_id: 'cnb-default',
  live_voice: { ...DEFAULT_LIVE_VOICE },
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
let boundDesktopProfileId = '';
let lastStatusbarSummary = { running: false, backend: '', label: '', onlineCount: 0, autoDot: true };
let cachedGithubLogin = '';
let cachedGithubLoginAt = 0;
const GITHUB_LOGIN_CACHE_TTL_MS = 60_000;

function normalizeProfileLabel(raw, fallback = '') {
  const cleaned = String(raw ?? '').replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  const chars = [...cleaned];
  if (chars.length === 0) return String(fallback || '').trim();
  return chars.slice(0, MAX_PROFILE_LABEL_LEN).join('').trim();
}

function normalizeFpsModePlugin(raw) {
  if (raw === null || raw === undefined) return 'auto';
  const s = String(raw).trim().toLowerCase();
  if (!s || s === 'auto' || s === 'default') return 'auto';
  const n = Number(s);
  if (n === 20 || n === 30 || n === 60) return n;
  return 'auto';
}

function computeAdaptiveFpsPlugin(cpus = 4, resolution = DEFAULT_RESOLUTION) {
  const c = Math.max(1, Number(cpus) || 4);
  const m = RESOLUTION_RE.exec(String(resolution || DEFAULT_RESOLUTION).trim());
  const w = m ? Number(m[1]) : 1920;
  const h = m ? Number(m[2]) : 1080;
  if (w * h > 1920 * 1080) return c >= 8 ? 30 : 20;
  if (c >= 16) return 60;
  if (c >= 4) return 30;
  return 20;
}

function resolveEffectiveFpsPlugin(fpsMode, cpus = 4, resolution = DEFAULT_RESOLUTION) {
  const mode = normalizeFpsModePlugin(fpsMode);
  return mode === 'auto' ? computeAdaptiveFpsPlugin(cpus, resolution) : mode;
}

function sanitizeVerifiedMeta(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    ok: Boolean(raw.ok),
    latencyMs: Number.isFinite(Number(raw.latencyMs)) ? Math.max(0, Math.round(Number(raw.latencyMs))) : 0,
    errorCode: sanitizeSingleLineText(raw.errorCode || '', 64),
    message: sanitizeSingleLineText(raw.message || '', 180),
    at: Number.isFinite(Number(raw.at)) ? Number(raw.at) : Date.now(),
    ...(Array.isArray(raw.models) ? { models: raw.models.filter((x) => typeof x === 'string' && x.trim()).slice(0, 80) } : {}),
  };
}

function sanitizeAiModelsList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawList.slice(0, 32)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const id = String(item.id || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
    if (!id || id === 'cnb-default' || seen.has(id)) continue;
    const provider = String(item.provider || 'custom').trim().toLowerCase();
    if (!ALLOWED_AI_PROVIDERS.has(provider) || provider === 'cnb') continue;
    seen.add(id);
    out.push({
      id,
      label: sanitizeSingleLineText(item.label || item.model || provider, 32) || provider,
      provider,
      baseUrl: sanitizeSingleLineText(item.baseUrl || '', MAX_AI_BASE_URL_LENGTH),
      model: sanitizeSingleLineText(item.model || '', 160),
      visionModel: sanitizeSingleLineText(item.visionModel || '', 160),
      hasKey: Boolean(item.hasKey),
      keyMask: sanitizeSingleLineText(item.keyMask || '', 24),
      verified: sanitizeVerifiedMeta(item.verified),
    });
  }
  return out;
}

function sanitizeLiveVoiceConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const prov = String(src.provider || DEFAULT_LIVE_VOICE.provider).trim().toLowerCase();
  const provider = ALLOWED_LIVE_PROVIDERS.has(prov) ? prov : DEFAULT_LIVE_VOICE.provider;
  return {
    enabled: Boolean(src.enabled),
    provider,
    label: sanitizeSingleLineText(src.label || '', 32) || DEFAULT_LIVE_VOICE.label,
    model: sanitizeSingleLineText(src.model || '', 160),
    voice: sanitizeSingleLineText(src.voice || '', 64),
    wsUrl: sanitizeSingleLineText(src.wsUrl || '', MAX_AI_BASE_URL_LENGTH),
    reuseChatKey: src.reuseChatKey !== false,
    verified: sanitizeVerifiedMeta(src.verified),
  };
}

function resolveFilteredChatModelsForBackend(cfg, backend = 'cnb', keyStatusMap = null) {
  const isCnb = backend !== 'github';
  const saved = sanitizeAiModelsList(cfg?.ai_models);
  const cnbEntry = {
    id: 'cnb-default',
    label: t('CNB 内置默认 AI', 'CNB Built-in AI'),
    provider: 'cnb',
    baseUrl: '',
    model: 'hy4-flash',
    visionModel: 'hy4-flash',
    free: true,
    hasKey: isCnb,
    available: isCnb,
    unavailableReason: isCnb ? '' : t('仅 CNB 云主机可用', 'Only available on CNB hosts'),
    verified: isCnb ? { ok: true, latencyMs: 0, errorCode: '', message: t('CNB 流水线自动鉴权（免费额度）', 'CNB pipeline auto-auth (free credits)'), at: 0 } : null,
  };

  const mappedSaved = saved.map((m) => {
    const kInfo = keyStatusMap && keyStatusMap[m.id] ? keyStatusMap[m.id] : null;
    const hasKey = kInfo ? Boolean(kInfo.configured) : Boolean(m.hasKey);
    const keyMask = kInfo ? (kInfo.mask || '') : (m.keyMask || '');
    const keyInvalid = m.verified && m.verified.ok === false && ['INVALID_API_KEY', 'QUOTA_EXCEEDED', 'ACCESS_DENIED'].includes(m.verified.errorCode);
    const keylessCustom = m.provider === 'custom' && Boolean(m.baseUrl);
    const available = Boolean((hasKey || keylessCustom) && !keyInvalid);
    const unavailableReason = keyInvalid
      ? (m.verified.message || t('密钥校验未通过', 'Key validation failed'))
      : (!hasKey && !keylessCustom ? t('尚未保存 API Key', 'API Key missing') : '');
    return { ...m, hasKey, keyMask, available, unavailableReason };
  });

  const all = [cnbEntry, ...mappedSaved];
  const requestedId = String(cfg?.active_ai_model_id || 'cnb-default').trim();
  let effective = all.find((x) => x.id === requestedId && x.available) || null;
  let autoFallback = false;
  if (!effective) {
    effective = all.find((x) => x.available) || null;
    if (effective && effective.id !== requestedId) autoFallback = true;
  }
  return {
    backend: isCnb ? 'cnb' : 'github',
    requestedId,
    effectiveModel: effective,
    autoFallback,
    availableModels: all.filter((x) => x.available),
    unavailableModels: all.filter((x) => !x.available),
    allModels: all,
  };
}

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

function sanitizeProfileForKv(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const copy = { ...raw };
  // Never persist any secret key field on a profile object in /kv
  delete copy.apiKey;
  delete copy.chat_api_key;
  delete copy.aiOverrideApiKey;
  if (copy.aiOverride !== undefined) {
    const cleanAi = sanitizeProfileAiOverride(copy.aiOverride);
    if (cleanAi) copy.aiOverride = cleanAi;
    else delete copy.aiOverride;
  }
  if (copy.pendingSecretsSync !== undefined) {
    if (copy.pendingSecretsSync && typeof copy.pendingSecretsSync === 'object' && copy.pendingSecretsSync.required === true) {
      copy.pendingSecretsSync = {
        required: true,
        secretsUrl: sanitizeSingleLineText(copy.pendingSecretsSync.secretsUrl || '', 512),
      };
    } else {
      delete copy.pendingSecretsSync;
    }
  }
  if (copy.fpsMode !== undefined) {
    copy.fpsMode = normalizeFpsModePlugin(copy.fpsMode);
  }
  return copy;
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

function parseStrictBoolean(value, name, defaultValue = false) {
  if (value === undefined || value === null) return defaultValue;
  if (typeof value === 'boolean') return value;
  throw new PluginError(
    'INVALID_ARGUMENT',
    t(
      `参数 ${name} 必须为严格布尔值（true/false），禁止传入 ${typeof value}（如 "${String(value)}"）。`,
      `Argument '${name}' must be a strict boolean (true/false); received ${typeof value}.`,
    ),
    { argument: name, receivedType: typeof value },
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
    hybrid_embedded_chat: obj.hybrid_embedded_chat === 'hidden' && obj.hybrid_embedded_chat_explicit === true ? 'hidden' : 'visible',
    hybrid_embedded_chat_explicit: Boolean(obj.hybrid_embedded_chat_explicit),
    hybrid_compact_bar: obj.hybrid_compact_bar !== false,
    global_ai: sanitizeGlobalAiConfig(obj.global_ai),
    panel_theme: ['auto', 'light', 'dark'].includes(String(obj.panel_theme || '')) ? String(obj.panel_theme) : 'auto',
    statusbar_auto_dot: obj.statusbar_auto_dot !== false,
    ai_models: sanitizeAiModelsList(obj.ai_models),
    active_ai_model_id: sanitizeSingleLineText(obj.active_ai_model_id || 'cnb-default', 64) || 'cnb-default',
    live_voice: sanitizeLiveVoiceConfig(obj.live_voice),
    pending_ai_revocations: cleanPending,
    pending_ai_revocations_seq: seqRef.seq,
    ai_key_push_gates: sanitizeAiKeyPushGates(obj.ai_key_push_gates),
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
    hybrid_embedded_chat: nextCfg?.hybrid_embedded_chat === 'hidden' && nextCfg?.hybrid_embedded_chat_explicit === true ? 'hidden' : 'visible',
    hybrid_embedded_chat_explicit: Boolean(nextCfg?.hybrid_embedded_chat_explicit),
    hybrid_compact_bar: nextCfg?.hybrid_compact_bar !== false,
    global_ai: sanitizeGlobalAiConfig(nextCfg?.global_ai),
    pending_ai_revocations: cleanPending,
    pending_ai_revocations_seq: seqRef.seq,
    ai_key_push_gates: sanitizeAiKeyPushGates(nextCfg?.ai_key_push_gates),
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
    if (!Array.isArray(list)) return empty;
    const byKey = {};
    for (const item of list) {
      if (item && typeof item.key === 'string') {
        byKey[item.key] = item;
      }
    }
    // Strictly pure booleans only — NEVER read or emit secret values or tail fingerprints.
    return {
      available: true,
      ghCliAvailable: Boolean(byKey.github_token?.hostAvailable),
      secrets: {
        cnb_token: Boolean(byKey.cnb_token?.saved),
        github_token: Boolean(byKey.github_token?.saved),
        clouddive_api_token: Boolean(byKey.clouddive_api_token?.saved),
        archive_key: Boolean(byKey.archive_key?.saved),
        cnb_git_token: Boolean(byKey.cnb_git_token?.saved),
        gateway_sync_token: Boolean(byKey.gateway_sync_token?.saved),
        github_sync_pat: Boolean(byKey.github_sync_pat?.saved),
      },
    };
  } catch {
    return empty;
  }
}

async function readHostSavedSecrets() {
  const r = await readSecretsReadiness();
  return {
    available: r.available,
    ghCliAvailable: r.ghCliAvailable,
    cnb_git_token: Boolean(r.secrets.cnb_git_token),
    gateway_sync_token: Boolean(r.secrets.gateway_sync_token),
    archive_key: Boolean(r.secrets.archive_key),
    github_sync_pat: Boolean(r.secrets.github_sync_pat),
  };
}

function selectCnbInspectGlobalMethod(hostSec) {
  const hasG = Boolean(hostSec?.gateway_sync_token);
  const hasA = Boolean(hostSec?.archive_key);
  if (hasG && hasA) return 'cnb/inspect_remote_secrets_global_both';
  if (hasG) return 'cnb/inspect_remote_secrets_global_gateway';
  if (hasA) return 'cnb/inspect_remote_secrets_global_archive';
  return 'cnb/inspect_remote_secrets_global';
}

function selectCnbSyncMethod({ vaultScope = '', apiTokenOnly = true } = {}) {
  if (vaultScope) return 'cnb/sync_secrets_scoped';
  return apiTokenOnly ? 'cnb/sync_secrets_api_only' : 'cnb/sync_secrets';
}

function selectGithubSyncMethod({ vaultScope = '', apiTokenOnly = true, hasHostPat = false } = {}) {
  if (vaultScope) return 'github/sync_secrets_scoped';
  if (hasHostPat) return apiTokenOnly ? 'github/sync_secrets_pat_api_only' : 'github/sync_secrets';
  return apiTokenOnly ? 'github/sync_secrets_gh_api_only' : 'github/sync_secrets_gh';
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
    vaultHealthy: true,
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
          'GitHub 凭证已就绪，但尚未创建私有运行仓档案。请打开插件详情页（get_settings_link(page="ghosts", query="CloudDive")），在「配置」区或点上方「使用」展开「CloudDive 控制台」（连接页）一键接入或新建私有仓即可零 CLI 开机。',
          'GitHub credentials are ready, but no private runner profile exists yet. Open CloudDive Settings (get_settings_link(page="ghosts", query="CloudDive")) to connect directly in Settings or click "Use" for CloudDive Console.',
        ),
        steps: [
          t('打开插件详情页「配置」区，或点上方「使用」展开「CloudDive 控制台」', 'Open CloudDive Settings or click "Use" to open CloudDive Console'),
          t('选择 GitHub 后端并一键接入或新建私有仓（网关口令与存档密钥将自动生成并同步）', 'Select GitHub and attach or create a private repo (gateway token and archive key auto-generate)'),
        ],
      };
    }

    // Default / CNB onboarding path (pure new user, zero CLI, NEVER connect_account)
    if (!backends.cnb.tokenReady) {
      return {
        ...base,
        code: 'SETUP_CNB_TOKEN',
        summary: t(
          '尚未配置 CNB 访问令牌与私有运行仓（无需安装 CloudDive CLI）。严禁对 CNB 配置调用 connect_account（否则会误弹 GitHub 登录窗）！请调用 get_settings_link(page="ghosts", query="CloudDive") 引导用户在插件详情页「配置」区（或点上方「使用」打开「CloudDive 控制台」）保存 CNB Token（cnb_token），随后一键接入或新建私有仓即可直接开机。',
          'CNB token and private runner repo are not configured yet (no CloudDive CLI required). NEVER call connect_account for CNB (it pops up a GitHub login dialog)! Call get_settings_link(page="ghosts", query="CloudDive") to guide the user to save cnb_token in Settings (or click "Use" for CloudDive Console) and attach or create a private repo.',
        ),
        steps: [
          t('调用 get_settings_link(page="ghosts", query="CloudDive") 打开「插件 → CloudDive 云桌面」详情页（严禁调用 connect_account）', 'Call get_settings_link(page="ghosts", query="CloudDive") to open CloudDive Settings (NEVER call connect_account)'),
          t('在详情页「配置」区或「CloudDive 控制台」粘贴并保存 CNB 访问令牌（cnb_token）', 'Paste and save your CNB Access Token (cnb_token) in Settings or CloudDive Console'),
          t('选择已有私有仓一键无损接入，或点击一键新建私有仓（自动生成并同步网关口令与存档密钥）', 'Attach an existing private repo or create a new private repo (auto-generates & syncs gateway token and archive key)'),
        ],
      };
    }
    if (!backends.cnb.gitSyncReady) {
      return {
        ...base,
        code: 'ENABLE_CNB_GIT_SYNC',
        summary: t(
          '已检测到 cnb_token，但尚未启用 CNB Git 同步绑定（cnb_git_token）。请通过 get_settings_link(page="ghosts", query="CloudDive") 打开插件详情页「配置」区或「CloudDive 控制台」重新保存一次 CNB 令牌，随后接入或新建私有仓。严禁对 CNB 调用 connect_account。',
          'cnb_token is saved, but CNB Git sync binding (cnb_git_token) is missing. Open CloudDive via get_settings_link(page="ghosts", query="CloudDive"), re-save your CNB Token once in Settings or CloudDive Console, then attach or create a private repo. NEVER call connect_account for CNB.',
        ),
        steps: [
          t('通过 get_settings_link(page="ghosts", query="CloudDive") 打开插件详情页「配置」区或点上方「使用」展开「CloudDive 控制台」（严禁调用 connect_account）', 'Open CloudDive via get_settings_link(page="ghosts", query="CloudDive") (NEVER call connect_account)'),
          t('重新保存一次 CNB Token，然后接入已有仓或新建私有仓', 'Re-save your CNB Token once, then attach or create a private repo'),
        ],
      };
    }
    return {
      ...base,
      code: 'INIT_PRIVATE_REPO',
      summary: t(
        'CNB 访问令牌已就绪！请通过 get_settings_link(page="ghosts", query="CloudDive") 打开插件详情页「配置」区或点上方「使用」展开「CloudDive 控制台」，接入已有私有仓或新建私有仓即可完成配置并开机。严禁对 CNB 调用 connect_account。',
        'CNB token is ready! Open CloudDive via get_settings_link(page="ghosts", query="CloudDive") to attach or create a private repo in Settings or CloudDive Console. NEVER call connect_account for CNB.',
      ),
      steps: [
        t('打开插件详情页「配置」区或点上方「使用」展开「CloudDive 控制台」（严禁调用 connect_account）', 'Open CloudDive Settings or click "Use" for CloudDive Console (NEVER call connect_account)'),
        t('选择已有私有仓接入，或一键新建私有仓', 'Attach an existing private repo or create a new private repo'),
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
    secretsFile: String(chosen?.secretsFile || 'clouddive.yml').trim() || 'clouddive.yml',
    vaultMode,
    vaultScope,
    vaultProviderMode: String(chosen?.vaultProviderMode || '').trim(),
    aiOverride: sanitizeProfileAiOverride(chosen?.aiOverride),
    pendingSecretsSync: chosen?.pendingSecretsSync?.required === true ? chosen.pendingSecretsSync : null,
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
    const clampedProxyMs = Math.max(1000, Math.min(115000, Number(timeoutMs) || 30000));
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
      timeoutMs: Math.min(120000, Math.max(clampedProxyMs + 5000, 30000)),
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

async function updateGithubDevcontainerResolution(repo, branch, resolution, { callId, vaultScope = '', initLease = null } = {}) {
  const cleanRes = normalizeResolution(resolution);
  const [owner, name] = splitGithubRepo(repo);
  const ref = String(branch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH;
  const contentPath = `/repos/${owner}/${name}/contents/.devcontainer/devcontainer.json`;
  const getRes = await githubApi('GET', `${contentPath}?ref=${encodeURIComponent(ref)}`, { callId, vaultScope });
  if (getRes.status !== 200 || !getRes.data?.content || !getRes.data?.sha) {
    return { updated: false, skipped: true, reason: `HTTP ${getRes.status}` };
  }
  const rawText = base64ToUtf8(getRes.data.content);
  const merged = mergeDevcontainerResolution(rawText, cleanRes);
  if (!merged.changed) {
    return { updated: false, file: '.devcontainer/devcontainer.json' };
  }
  const putRes = await githubApi('PUT', contentPath, {
    body: {
      message: `chore: set CloudDive resolution to ${cleanRes}`,
      content: utf8ToBase64(merged.text),
      sha: getRes.data.sha,
      branch: ref,
    },
    callId,
    vaultScope,
    ...(initLease ? { initLease } : {}),
  });
  if (![200, 201].includes(putRes.status)) {
    throw new PluginError('DEVCONTAINER_UPDATE_FAILED', t(`更新 .devcontainer/devcontainer.json 失败（HTTP ${putRes.status}）。`, `Failed to update .devcontainer/devcontainer.json (HTTP ${putRes.status}).`));
  }
  return { updated: true, file: '.devcontainer/devcontainer.json', resolution: cleanRes };
}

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
    if (v) return { ok: true, raw: data.visibility_level.trim(), vis: v, invalidType: false };
  }
  if (hasVis) {
    if (typeof data.visibility !== 'string') {
      return { ok: false, raw: data.visibility, vis: '', invalidType: true };
    }
    const v = data.visibility.trim().toLowerCase();
    if (v) return { ok: true, raw: data.visibility.trim(), vis: v, invalidType: false };
  }
  return { ok: false, raw: '', vis: '', invalidType: false };
}

const CNB_SECRET_REPO_ERR_RE = /secret\s+repos?(?:itory)?(?:\s*\(s\))?(?:\s+that)?\s+do(?:es)?\s+not\s+support\s+token\s+access/i;

function isCnbSecretRepoErrorMessage(msg) {
  const s = String(msg || '');
  if (!s) return false;
  return s.includes('CNB_SECRET_REPO_TOKEN_FORBIDDEN') || CNB_SECRET_REPO_ERR_RE.test(s);
}

function isCnbSecretRepoTokenForbidden(status, data) {
  if (status === 403 && data && typeof data === 'object') {
    if (Number(data.errcode) === 7) return true;
    if (typeof data.errmsg === 'string' && CNB_SECRET_REPO_ERR_RE.test(data.errmsg)) {
      return true;
    }
  }
  if (status === 200) {
    const visCheck = extractStrictCnbVisibility(data);
    if (visCheck.ok && visCheck.vis === 'secret') return true;
  }
  return false;
}

function normalizeCnbBranchRefName(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('refs/heads/')) {
    return trimmed.slice('refs/heads/'.length).trim();
  }
  return trimmed;
}

function validateCnbSecretsFileName(raw) {
  const s = String(raw || '').trim();
  const lower = s.toLowerCase();
  if (
    !s ||
    s.includes('/') ||
    s.includes('\\') ||
    s.includes('..') ||
    lower === '.cnb.yml' ||
    lower === '.cnb.yaml' ||
    lower.startsWith('.git') ||
    !/^[A-Za-z0-9_.-]+\.ya?ml$/i.test(s)
  ) {
    throw new PluginError(
      'INVALID_SECRETS_FILE',
      t(
        `CNB 密钥文件名「${raw}」非法：必须为仓库根目录单层 .yml/.yaml 文件（不含 / 或 ..，且不能为 .cnb.yml）。`,
        `Invalid CNB secrets filename '${raw}': must be a single root-level .yml/.yaml file (no '/', '..', or '.cnb.yml').`,
      ),
      { secretsFile: raw },
    );
  }
  return s;
}

function getHeaderCI(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const target = String(name || '').toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === target) return String(v ?? '').trim();
  }
  return '';
}

async function fetchCnbHeadBranch({ fullRepo, apiOpts }) {
  try {
    const res = await cnbApi('GET', `/${encodeSlugPath(fullRepo)}/-/git/head`, apiOpts);
    if (res.status === 404) {
      return { ok: true, found: false, name: '', status: 404 };
    }
    if (res.status !== 200 || res.truncated) {
      return {
        ok: false,
        found: false,
        name: '',
        status: res.status || 0,
        error: res.truncated ? 'CNB /-/git/head response truncated' : `CNB /-/git/head HTTP ${res.status || 0}`,
      };
    }
    const d = res.data;
    if (!d || typeof d !== 'object' || Array.isArray(d)) {
      return { ok: false, found: false, name: '', status: 200, error: 'Invalid CNB /-/git/head payload' };
    }
    const hasErr =
      d.ok === false ||
      d.success === false ||
      Boolean(d.error) ||
      Boolean(d.errmsg) ||
      (d.errcode !== undefined && d.errcode !== null && d.errcode !== 0 && d.errcode !== '0');
    if (hasErr) {
      return { ok: false, found: false, name: '', status: 200, error: String(d.error || d.errmsg || d.message || 'CNB /-/git/head error') };
    }
    const name = normalizeCnbBranchRefName(d.name);
    if (!name) {
      return { ok: false, found: false, name: '', status: 200, error: 'CNB /-/git/head missing branch name' };
    }
    return { ok: true, found: true, name, status: 200 };
  } catch (err) {
    return { ok: false, found: false, name: '', status: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

async function fetchCnbPaginatedList(basePath, apiOpts, { maxPages = 5, pageSize = 50 } = {}) {
  const items = [];
  const sep = basePath.includes('?') ? '&' : '?';
  for (let page = 1; page <= maxPages; page += 1) {
    let res;
    try {
      res = await cnbApi('GET', `${basePath}${sep}page=${page}&page_size=${pageSize}`, apiOpts);
    } catch (err) {
      return { complete: false, items, status: 0, reason: err instanceof Error ? err.message : String(err) };
    }
    if (res.status !== 200 || res.truncated) {
      return {
        complete: false,
        items,
        status: res.status || 0,
        reason: res.truncated ? 'truncated' : `HTTP ${res.status || 0}`,
      };
    }
    const d = res.data;
    let arr = null;
    if (Array.isArray(d)) {
      arr = d;
    } else if (d && typeof d === 'object') {
      const hasErr =
        d.ok === false ||
        d.success === false ||
        Boolean(d.error) ||
        (typeof d.errmsg === 'string' && d.errmsg.trim().length > 0) ||
        (d.errcode !== undefined && d.errcode !== null && d.errcode !== 0 && d.errcode !== '0') ||
        (d.code !== undefined && d.code !== null && d.code !== 0 && d.code !== '0');
      if (hasErr) {
        return {
          complete: false,
          items,
          status: 200,
          reason: `HTTP 200 error payload: ${String(d.errmsg || d.error || d.message || d.errcode || d.code || 'ok:false')}`,
        };
      }
      if (Array.isArray(d.list)) arr = d.list;
      else if (Array.isArray(d.data)) arr = d.data;
    }
    if (!Array.isArray(arr)) {
      return { complete: false, items, status: 200, reason: 'invalid-list-payload' };
    }
    items.push(...arr);
    const totalRaw = getHeaderCI(res.headers, 'x-cnb-total') || getHeaderCI(res.headers, 'x-total') || getHeaderCI(res.headers, 'x-total-count');
    const total = /^\d+$/.test(totalRaw) ? Number(totalRaw) : null;
    if (total !== null) {
      if (items.length >= total) return { complete: true, items, status: 200, reason: '' };
      if (arr.length === 0) return { complete: false, items, status: 200, reason: `short-page(${items.length}/${total})` };
    } else if (arr.length < pageSize) {
      return { complete: true, items, status: 200, reason: '' };
    }
    if (page === maxPages) {
      return { complete: false, items, status: 200, reason: 'page-cap-reached' };
    }
  }
  return { complete: true, items, status: 200, reason: '' };
}

async function fetchGithubPaginatedList(basePath, apiOpts, { maxPages = 5, perPage = 50 } = {}) {
  const items = [];
  const sep = basePath.includes('?') ? '&' : '?';
  for (let page = 1; page <= maxPages; page += 1) {
    let res;
    try {
      res = await githubApi('GET', `${basePath}${sep}per_page=${perPage}&page=${page}`, apiOpts);
    } catch (err) {
      return { complete: false, items, status: 0, reason: err instanceof Error ? err.message : String(err) };
    }
    if (res.status !== 200 || res.truncated || !Array.isArray(res.data)) {
      return {
        complete: false,
        items,
        status: res.status || 0,
        reason: res.truncated ? 'truncated' : `HTTP ${res.status || 0}`,
      };
    }
    items.push(...res.data);
    const hasNext = hasNextLinkHeader(res.headers);
    if (!hasNext) return { complete: true, items, status: 200, reason: '' };
    if (page === maxPages) {
      return { complete: false, items, status: 200, reason: 'page-cap-reached' };
    }
  }
  return { complete: true, items, status: 200, reason: '' };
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
    return { private: true, visibility: 'private', defaultBranch: res.data?.default_branch || 'main' };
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
  return { private: true, visibility: visCheck.raw || 'Private' };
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
    if (!isGithub && wantAllStatuses && wantBranch && !rec.rawBranch) {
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
        branch: rec.rawBranch || target.branch,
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

const STALE_GATEWAY_HTTP_STATUSES = new Set([502, 503, 504]);

function isStaleGatewayResponse(res, { allow404 = true } = {}) {
  if (!res) return false;
  if (STALE_GATEWAY_HTTP_STATUSES.has(res.status)) return true;
  if (allow404 && res.status === 404) {
    // CloudDive's own HTTP server returns JSON { error: "..." } on 404 (e.g. missing file or unknown route on older image);
    // treat 404 as stale only when it looks like a dead edge/proxy 404 (HTML/empty/CNB proxy payload without CloudDive error string).
    const d = res.data;
    const isCloudDiveApp404 = Boolean(d && typeof d === 'object' && typeof d.error === 'string' && d.error.length > 0);
    return !isCloudDiveApp404;
  }
  return false;
}

function isStaleGatewayNetworkError(err) {
  if (!err) return false;
  const code = String(err.code || '').toUpperCase();
  const msg = String(err.message || '');
  if (
    code.includes('TIMEOUT') ||
    code === 'ABORTED' ||
    code === 'CANCELLED' ||
    code === 'CREDENTIALS_MISSING' ||
    code === 'VAULT_SECRET_MISSING' ||
    code === 'VAULT_PROXY_UNAVAILABLE' ||
    /timed?\s*out|timeout|aborted|cancelled|canceled/i.test(msg)
  ) {
    return false;
  }
  if (code === 'NETWORK_ERROR' || code === 'FETCH_FAILED') return true;
  return /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ECONNRESET|socket hang up|fetch failed/i.test(msg);
}

function tryGetCachedActiveWorkspace(target, { sn = '' } = {}) {
  const pid = String(target?.id || '').trim();
  if (!pid) return null;
  const cached = knownActiveWorkspaces.get(pid);
  if (!cached || !cached.baseUrl) return null;
  if (Date.now() - cached.verifiedAt >= KNOWN_ACTIVE_WORKSPACE_TTL_MS) return null;
  if (cached.repo !== target.repo || cached.backend !== target.backend) return null;
  const cleanSn = String(sn || '').trim();
  if (cleanSn && cached.sn !== cleanSn) return null;
  return {
    sn: cached.sn,
    baseUrl: cached.baseUrl,
    backend: cached.backend,
    repo: cached.repo,
    label: cached.label,
    cpus: target.cpus,
    fromCache: true,
  };
}

async function resolveActiveWorkspace(target, callId, { sn = '', useCache = false } = {}) {
  if (useCache) {
    const cached = tryGetCachedActiveWorkspace(target, { sn });
    if (cached) return cached;
  }
  const { running } = await listRunningWorkspaces(target, callId);
  if (running.length === 0) {
    forgetActiveWorkspace({ profileId: target.id });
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
  rememberActiveWorkspace(target.id, {
    sn: active.sn,
    baseUrl: active.baseUrl,
    backend: target.backend,
    label: target.label,
    repo: target.repo,
  });
  return active;
}

async function invokeGatewayWithActiveCache(target, callId, fn, { sn = '', allow404 = true } = {}) {
  let active = await resolveActiveWorkspace(target, callId, { sn, useCache: true });
  let res;
  let staleHit = false;
  try {
    res = await fn(active);
    if (active.fromCache && isStaleGatewayResponse(res, { allow404 })) {
      staleHit = true;
    }
  } catch (err) {
    if (active.fromCache && isStaleGatewayNetworkError(err)) {
      staleHit = true;
    } else {
      throw err;
    }
  }
  if (staleHit) {
    forgetActiveWorkspace({ profileId: target.id, sn: active.sn, baseUrl: active.baseUrl });
    active = await resolveActiveWorkspace(target, callId, { sn, useCache: false });
    res = await fn(active);
  }
  if (res && !isStaleGatewayResponse(res, { allow404 })) {
    rememberActiveWorkspace(target.id, {
      sn: active.sn,
      baseUrl: active.baseUrl,
      backend: target.backend,
      label: target.label,
      repo: target.repo,
    });
  }
  return { active, res };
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
    embeddedChat: cfg?.hybrid_embedded_chat === 'hidden' && cfg?.hybrid_embedded_chat_explicit === true ? 'hidden' : 'visible',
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

function unwrapNodeResult(resp) {
  if (!resp || typeof resp !== 'object') return resp;
  if (resp.ok === false) return resp;
  if (resp.result && typeof resp.result === 'object' && !Array.isArray(resp.result)) {
    return resp.result;
  }
  return resp;
}

function canHostPushAiToProfile(cfg, target, profRec) {
  if (cfg?.hybrid_mode_enabled === false) return false;
  if (profRec?.aiOverride?.mode === 'disabled') return false;
  if (target?.vaultMode === 'isolated' && profRec?.aiOverride?.allowGlobalInherit !== true) return false;
  return true;
}

async function resolveModelPushPreconditions(baseUrl, cfg, { callId, vaultScope = '', initialModeRes = null } = {}) {
  if (initialModeRes) {
    if (
      initialModeRes.canInjectHostKey &&
      isValidModeBootId(initialModeRes.modeBootId) &&
      isValidModeEpoch(initialModeRes.modeEpoch)
    ) {
      return {
        allow: true,
        preconditions: {
          expectedBootId: initialModeRes.modeBootId.trim(),
          expectedModeEpoch: initialModeRes.modeEpoch,
          expectedHostMode: 'hybrid',
        },
      };
    }
    if (initialModeRes.unsupportedImage) {
      return { allow: true, legacy: true, preconditions: {} };
    }
    return { allow: false, preconditions: {} };
  }
  const snap = await readRuntimeModeSnapshotFromGateway(baseUrl, { callId, vaultScope });
  if (snap.unsupportedImage) {
    return { allow: true, legacy: true, preconditions: {} };
  }
  if (!snap.ok) {
    return { allow: false, preconditions: {} };
  }
  if (snap.hostMode === 'hybrid' && snap.chatPersistPolicy === 'memory-only') {
    return {
      allow: true,
      preconditions: {
        expectedBootId: snap.modeBootId,
        expectedModeEpoch: snap.modeEpoch,
        expectedHostMode: 'hybrid',
      },
    };
  }
  if (cfg?.hybrid_mode_enabled === false) {
    return { allow: false, preconditions: {} };
  }
  const synced = await syncRuntimeModeToGateway(baseUrl, cfg, {
    callId,
    vaultScope,
    expectedBootId: snap.modeBootId,
    expectedModeEpoch: snap.modeEpoch,
    expectedHostMode: snap.hostMode,
  });
  if (synced.canInjectHostKey && isValidModeBootId(synced.modeBootId) && isValidModeEpoch(synced.modeEpoch)) {
    return {
      allow: true,
      preconditions: {
        expectedBootId: synced.modeBootId,
        expectedModeEpoch: synced.modeEpoch,
        expectedHostMode: 'hybrid',
      },
    };
  }
  return { allow: false, preconditions: {} };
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
          } else if (unknownStatusSns.length === 0 && conflictedSns.length === 0 && ownershipInvalidSns.length === 0) {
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
        if (paginationComplete === true && syncMode && freshInitCfg.hybrid_mode_enabled === false) {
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
          } else if (unknownStatusSns.length === 0 && conflictedSns.length === 0 && ownershipInvalidSns.length === 0) {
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
  const isWaking = Boolean(lastStatusbarSummary.waking);
  const isRunning = Boolean(lastStatusbarSummary.running);
  const onlineCount = Math.max(0, Number(lastStatusbarSummary.onlineCount) || (isRunning ? 1 : 0));
  const autoDot = lastStatusbarSummary.autoDot !== false;
  const bTag = lastStatusbarSummary.backend === 'github' ? 'GH' : 'CNB';
  const shortLabel = normalizeProfileLabel(lastStatusbarSummary.label || '', '');
  return Promise.all([
    cindy.ui
      .updateContribution('statusbar-browser', () => {
        if (isWaking) {
          return { title: `${autoDot ? '🟡 ' : ''}CloudDive · ${t('唤醒中…', 'Waking…')}`, visible: true, disabled: false };
        }
        if (isRunning) {
          const suffix = onlineCount >= 2 ? ` (${onlineCount})` : '';
          const namePart = shortLabel || bTag;
          return { title: `${autoDot ? '🟢 ' : ''}CloudDive · ${namePart}${suffix}`, visible: true, disabled: false };
        }
        return { title: `${autoDot ? '⚪ ' : ''}CloudDive`, visible: true, disabled: false };
      })
      .catch(() => {}),
    cindy.ui
      .updateContribution('titlebar-desktop', () => {
        if (isWaking) return { title: t('云桌面 · 唤醒中…', 'Desktop · Waking…'), visible: true, disabled: false };
        if (isRunning) return { title: t('云桌面 · 在线（一键打开）', 'Desktop · Online'), visible: true, disabled: false };
        return { title: t('一键唤醒云桌面', 'Wake CloudDive Desktop'), visible: true, disabled: false };
      })
      .catch(() => {}),
    cindy.ui
      .updateContribution('session-header-desktop', () => {
        if (isWaking) return { title: t('云桌面 · 唤醒中…', 'Desktop · Waking…'), visible: true, disabled: false };
        if (isRunning) return { title: t('云桌面 · 在线', 'Desktop · On'), visible: true, disabled: false };
        return { title: t('云桌面', 'Desktop'), visible: true, disabled: false };
      })
      .catch(() => {}),
  ]);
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

const cardLastSentAt = new Map();

function updateCard(callId, html, height = 220, state) {
  if (!callId) return;
  try {
    cardLastSentAt.set(callId, Date.now());
    cindy.send({ type: 'card-update', v: 2, callId, html, height, ...(state ? { state } : {}) });
    if (state === 'done') cardLastSentAt.delete(callId);
  } catch {}
}

async function updateCardFinal(callId, html, height = 220) {
  if (!callId) return;
  const prev = cardLastSentAt.get(callId);
  if (prev) {
    const gap = 1080 - (Date.now() - prev);
    if (gap > 0) await sleep(gap);
  }
  updateCard(callId, html, height, 'done');
}

function formatIdleMinutes(idleMs, timeoutMs) {
  if (!timeoutMs || timeoutMs <= 0) return t('不自动关机', 'Auto-shutdown off');
  const remMin = Math.max(0, Math.round((timeoutMs - (idleMs || 0)) / 60000));
  return t(`剩余约 ${remMin} 分钟自动存档`, `~${remMin}m until auto-save`);
}

function renderProgressCard({ label, repo, backend, stageText, step, totalSteps }) {
  const pct = Math.min(95, Math.max(8, Math.round((step / totalSteps) * 100)));
  return `
<div data-ghost-width="full" data-ghost-placement="turn-end" data-ghost-status="running" style="padding:14px 16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:inherit">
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

function encodeCardActionRef(action, callId, profileId) {
  const safeCall = String(callId || 'live').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'live';
  const pid = String(profileId || '').trim();
  if (pid) {
    try {
      const b64u = utf8ToBase64(pid).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
      const full = `${action}:${safeCall}:${b64u}`;
      if (full.length <= 128 && /^[A-Za-z0-9_:-]+$/.test(full)) return full;
    } catch {}
  }
  return `${action}:${safeCall}`;
}

function decodeCardActionProfile(rawB64u) {
  const s = String(rawB64u || '').trim();
  if (!s || !/^[A-Za-z0-9_-]+$/.test(s)) return '';
  try {
    const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
    return base64ToUtf8(s.replace(/-/g, '+').replace(/_/g, '/') + pad).trim();
  } catch {
    return '';
  }
}

function renderDesktopCard({
  callId,
  profileId = '',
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
  const openAct = encodeCardActionRef('open_viewer', callId, profileId);
  const saveAct = encodeCardActionRef('save', callId, profileId);
  const downAct = encodeCardActionRef('down', callId, profileId);
  const dotColor = !running ? '#94a3b8' : restoreFailed ? '#ef4444' : '#22c55e';
  const cardStatus = !running ? 'cancelled' : restoreFailed ? 'failure' : 'success';
  const statusText = !running
    ? t('已停止并销毁', 'Stopped & destroyed')
    : restoreFailed
      ? t('在线（存档恢复失败 · 请勿强制覆盖）', 'Online (restore failed — do NOT force save)')
      : t('运行中', 'Running');

  const actionsHtml = running
    ? `
      <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:12px">
        <button data-ghost-action="${escHtml(openAct)}" data-ghost-primary data-ghost-pending-label="${escHtml(t('打开中…', 'Opening…'))}" data-ghost-task-shortcut="globe" data-ghost-task-shortcut-title="${escHtml(t('打开云桌面', 'Open Desktop'))}" style="padding:6px 12px;border-radius:8px;border:none;background:#1949E7;color:#fff;font-size:12px;font-weight:600;cursor:pointer">
          ${escHtml(t('打开云桌面', 'Open Desktop'))}
        </button>
        <button data-ghost-action="${escHtml(saveAct)}" data-ghost-pending-label="${escHtml(t('存档中…', 'Saving…'))}" style="padding:6px 10px;border-radius:8px;border:1px solid rgba(128,128,128,0.3);background:transparent;color:inherit;font-size:12px;cursor:pointer">
          ${escHtml(t('立即存档', 'Save State'))}
        </button>
        <button data-ghost-action="${escHtml(downAct)}" data-ghost-pending-label="${escHtml(t('关机中…', 'Shutting down…'))}" style="padding:6px 10px;border-radius:8px;border:1px solid rgba(239,68,68,0.45);background:transparent;color:#ef4444;font-size:12px;cursor:pointer">
          ${escHtml(t('存档并关机', 'Save & Shut Down'))}
        </button>
        ${viewerUrl ? `<a href="${escHtml(viewerUrl)}" style="padding:6px 10px;border-radius:8px;border:1px solid rgba(128,128,128,0.25);text-decoration:none;color:inherit;font-size:12px">${escHtml(t('浏览器打开 ↗', 'Browser ↗'))}</a>` : ''}
      </div>`
    : `
      <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:12px">
        <button data-ghost-action="${escHtml(openAct)}" data-ghost-primary data-ghost-pending-label="${escHtml(t('唤醒中…', 'Waking…'))}" data-ghost-task-shortcut="globe" data-ghost-task-shortcut-title="${escHtml(t('唤醒云桌面', 'Wake Desktop'))}" style="padding:6px 12px;border-radius:8px;border:none;background:#1949E7;color:#fff;font-size:12px;font-weight:600;cursor:pointer">
          ${escHtml(t('重新唤醒并打开', 'Wake & Open'))}
        </button>
      </div>`;

  return `
<div data-ghost-width="full" data-ghost-placement="turn-end" data-ghost-status="${cardStatus}" style="padding:14px 16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:inherit">
  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
    <span ${running ? 'data-ghost-live' : ''} style="width:10px;height:10px;border-radius:999px;background:${dotColor};display:inline-block;flex:0 0 auto"></span>
    <span style="font-weight:600;font-size:14px">CloudDive · ${escHtml(label)}</span>
    <span style="font-size:11px;padding:2px 8px;border-radius:999px;background:rgba(128,128,128,0.14)">${escHtml(backend.toUpperCase())}</span>
    <span ${running ? `data-ghost-live-label="${escHtml(statusText)}"` : ''} style="font-size:12px;opacity:0.8;margin-left:auto">${escHtml(statusText)}</span>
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

function renderHandoffCard({ callId, profileId = '', label, title, message, url, viewerUrl, state = 'waiting', pageTitle = '' }) {
  const openAct = encodeCardActionRef('open_viewer', callId || 'handoff', profileId);
  const returnAct = encodeCardActionRef('return_control', callId || 'handoff', profileId);
  const waiting = state === 'waiting';
  const dotColor = waiting ? '#f59e0b' : state === 'returned' ? '#22c55e' : '#94a3b8';
  const handoffStatus = waiting ? 'waiting' : state === 'returned' ? 'success' : 'cancelled';
  const badge = waiting
    ? t('等待人工操作', 'Waiting for you')
    : state === 'returned'
      ? t('已交还给 AI', 'Returned to Agent')
      : t('等待超时', 'Timed out');

  return `
<div data-ghost-width="full" data-ghost-placement="turn-end" data-ghost-status="${handoffStatus}" style="padding:14px 16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:inherit">
  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
    <span ${waiting ? 'data-ghost-live' : ''} style="width:10px;height:10px;border-radius:999px;background:${dotColor};display:inline-block;flex:0 0 auto"></span>
    <span style="font-weight:600;font-size:14px">${escHtml(title || t('需要你接管云桌面', 'Action Needed on CloudDive'))}</span>
    <span ${waiting ? `data-ghost-live-label="${escHtml(badge)}"` : ''} style="font-size:11px;padding:2px 8px;border-radius:999px;background:rgba(245,158,11,0.16);margin-left:auto">${escHtml(badge)}</span>
  </div>
  <div style="font-size:13px;margin-top:8px;line-height:1.5">${escHtml(message)}</div>
  ${url ? `<div style="font-size:11px;opacity:0.65;margin-top:4px;word-break:break-all">${escHtml(url)}</div>` : ''}
  ${pageTitle && !waiting ? `<div style="font-size:12px;opacity:0.8;margin-top:6px">${escHtml(t('当前页面：', 'Current page: '))}${escHtml(pageTitle)}</div>` : ''}
  ${
    waiting
      ? `<div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:12px">
          <button data-ghost-action="${escHtml(openAct)}" data-ghost-primary data-ghost-pending-label="${escHtml(t('正在展开…', 'Opening…'))}" data-ghost-task-shortcut="globe" data-ghost-task-shortcut-title="${escHtml(t('打开云桌面登录', 'Open Desktop Login'))}" style="padding:6px 12px;border-radius:8px;border:none;background:#1949E7;color:#fff;font-size:12px;font-weight:600;cursor:pointer">
            ${escHtml(t('右侧栏打开并操作', 'Open in Sidebar'))}
          </button>
          <button data-ghost-action="${escHtml(returnAct)}" data-ghost-pending-label="${escHtml(t('正在交还…', 'Returning…'))}" style="padding:6px 12px;border-radius:8px;border:none;background:#16a34a;color:#fff;font-size:12px;font-weight:600;cursor:pointer">
            ${escHtml(t('✓ 已完成 · 交还控制权', '✓ Done · Return to Agent'))}
          </button>
          ${viewerUrl ? `<a href="${escHtml(viewerUrl)}" style="padding:6px 10px;border-radius:8px;border:1px solid rgba(128,128,128,0.25);text-decoration:none;color:inherit;font-size:12px">${escHtml(t('外部浏览器 ↗', 'External ↗'))}</a>` : ''}
        </div>`
      : ''
  }
  <div style="font-size:11px;opacity:0.55;margin-top:8px">CloudDive · ${escHtml(label)}</div>
</div>`;
}

async function mintViewerTicket(baseUrl, { mode, callId, vaultScope = '', timeoutMs = 25000 } = {}) {
  const res = await gatewayApi(baseUrl, 'POST', '/viewer-ticket', { body: {}, timeoutMs, callId, vaultScope });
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

const PREVIEW_COOKIE_REUSE_TTL_MS = 4 * 60 * 60 * 1000;
const KNOWN_ACTIVE_WORKSPACE_TTL_MS = 25 * 60 * 1000;
const KNOWN_ACTIVE_FAST_VERIFY_MS = 90 * 1000;
const PREVIEW_RATE_LIMIT_MS = 5200;
const previewCookieSeeded = new Map();
const knownActiveWorkspaces = new Map();
const inFlightUiQuickOpen = new Map();
const inFlightUiEnsureLive = new Map();
let lastPreviewSentAt = 0;
let lastPreviewOpenedMeta = null;

function rememberActiveWorkspace(profileId, { sn = '', baseUrl = '', backend = 'cnb', label = '', repo = '' } = {}) {
  const pid = String(profileId || '').trim();
  const cleanBase = baseUrl ? String(baseUrl).trim().replace(/\/+$/, '') : '';
  if (!pid || !cleanBase) return;
  knownActiveWorkspaces.set(pid, {
    sn: String(sn || '').trim(),
    baseUrl: cleanBase,
    backend: backend === 'github' ? 'github' : 'cnb',
    label: String(label || pid),
    repo: String(repo || ''),
    verifiedAt: Date.now(),
  });
}

function buildCleanViewerUrl(baseUrl, mode = '') {
  const cleanBase = assertValidGatewayUrl(baseUrl);
  const cleanMode = mode && ['auto', 'h264', 'jpeg', 'novnc'].includes(mode) ? mode : '';
  return `${cleanBase}/viewer/index.html${cleanMode ? `?mode=${encodeURIComponent(cleanMode)}` : ''}`;
}

function clearPreviewCookieCache({ profileId = '', sn = '', baseUrl = '' } = {}) {
  const normBase = baseUrl ? String(baseUrl).replace(/\/+$/, '') : '';
  for (const [k, v] of previewCookieSeeded.entries()) {
    if ((sn && v.sn === sn) || (normBase && v.baseUrl === normBase)) {
      previewCookieSeeded.delete(k);
    }
  }
  if (lastPreviewOpenedMeta && ((sn && lastPreviewOpenedMeta.sn === sn) || (normBase && lastPreviewOpenedMeta.baseUrl === normBase))) {
    lastPreviewOpenedMeta = null;
  }
  if (profileId) knownActiveWorkspaces.delete(profileId);
  for (const [pid, w] of knownActiveWorkspaces.entries()) {
    if ((sn && w.sn === sn) || (normBase && w.baseUrl === normBase)) {
      knownActiveWorkspaces.delete(pid);
    }
  }
}

function forgetActiveWorkspace({ profileId = '', sn = '', baseUrl = '' } = {}) {
  clearPreviewCookieCache({ profileId, sn, baseUrl });
}

function hasSeededPreviewCookie({ baseUrl = '', sn = '', mode = '', sessionId = '' } = {}) {
  const rawBase = baseUrl ? String(baseUrl).trim().replace(/\/+$/, '') : '';
  if (!rawBase) return false;
  const key = `${String(sessionId || '').trim() || '__fg__'}::${rawBase}`;
  const cached = previewCookieSeeded.get(key);
  return Boolean(
    cached &&
      cached.sn === String(sn || '').trim() &&
      cached.mode === String(mode || '').trim() &&
      Date.now() - cached.seededAt < PREVIEW_COOKIE_REUSE_TTL_MS,
  );
}

async function openSidebarPreview(viewerUrl, sessionId, mobilePageId, meta = null) {
  if (typeof cindy.preview !== 'function' || !viewerUrl) {
    return { ok: false, skipped: true, errorCode: 'PREVIEW_UNAVAILABLE' };
  }
  const cleanMobilePageId = typeof mobilePageId === 'string' ? mobilePageId.trim() : '';
  const cleanSessionId = typeof sessionId === 'string' ? sessionId.trim() : '';
  const rawBase = meta && typeof meta.baseUrl === 'string' && meta.baseUrl.trim() ? meta.baseUrl.trim().replace(/\/+$/, '') : '';
  const rawSn = meta && typeof meta.sn === 'string' ? meta.sn.trim() : '';
  const rawMode = meta && typeof meta.mode === 'string' ? meta.mode.trim() : '';
  const forceFreshTicket = Boolean(meta?.forceFreshTicket);
  const cookieKey = rawBase ? `${cleanSessionId || '__fg__'}::${rawBase}` : '';

  let targetUrl = viewerUrl;
  let reusedCleanUrl = false;
  if (!cleanMobilePageId && !forceFreshTicket && cookieKey) {
    const cached = previewCookieSeeded.get(cookieKey);
    if (
      cached &&
      cached.sn === rawSn &&
      cached.mode === rawMode &&
      Date.now() - cached.seededAt < PREVIEW_COOKIE_REUSE_TTL_MS
    ) {
      try {
        targetUrl = buildCleanViewerUrl(rawBase, rawMode);
        reusedCleanUrl = true;
      } catch {}
    }
  }

  const now = Date.now();
  if (
    !cleanMobilePageId &&
    !forceFreshTicket &&
    lastPreviewOpenedMeta &&
    now - lastPreviewOpenedMeta.at < PREVIEW_RATE_LIMIT_MS &&
    rawSn &&
    lastPreviewOpenedMeta.sn === rawSn &&
    lastPreviewOpenedMeta.sessionId === (cleanSessionId || '__fg__')
  ) {
    return { ok: true, opened: true, alreadyOpened: true, reusedCleanUrl: true };
  }

  const req = {
    url: targetUrl,
    reuseExisting: true,
    ...(!cleanMobilePageId ? { slot: 'desktop' } : {}),
    ...(cleanSessionId ? { sessionId: cleanSessionId } : {}),
    ...(cleanMobilePageId ? { mobilePageId: cleanMobilePageId } : {}),
  };

  try {
    // Cindy Host's GhostPreviewSlot records lastAttemptAt BEFORE checking the 5s window,
    // so firing inside the window fails AND resets the 5s clock. Pace cross-session calls first.
    if (!cleanMobilePageId && lastPreviewSentAt > 0) {
      const sinceLast = Date.now() - lastPreviewSentAt;
      if (sinceLast < PREVIEW_RATE_LIMIT_MS) {
        await sleep(PREVIEW_RATE_LIMIT_MS - sinceLast + 50);
      }
    }
    let res = await cindy.preview(req);
    if (res && !res.ok && res.errorCode === 'RATE_LIMITED') {
      await sleep(PREVIEW_RATE_LIMIT_MS + 50);
      res = await cindy.preview(req);
    }
    if (!res || !res.ok) {
      return {
        ok: false,
        errorCode: res?.errorCode || 'HOST_NOT_READY',
        message: res?.message || t('当前没有处于台前的任务会话，无法自动展开右侧栏预览。', 'No active foreground task to host sidebar preview.'),
      };
    }
    lastPreviewSentAt = Date.now();
    if (!cleanMobilePageId) {
      lastPreviewOpenedMeta = {
        at: lastPreviewSentAt,
        sn: rawSn,
        baseUrl: rawBase,
        sessionId: cleanSessionId || '__fg__',
      };
    }
    if (!cleanMobilePageId && rawBase) {
      const entry = { sn: rawSn, baseUrl: rawBase, mode: rawMode, seededAt: Date.now() };
      previewCookieSeeded.set(cookieKey, entry);
      if (cleanSessionId) {
        previewCookieSeeded.set(`__fg__::${rawBase}`, entry);
      }
    }
    return { ...res, reusedCleanUrl };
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

function parseCnbYmlMetadata(rawYml) {
  const text = String(rawYml || '');
  const isCloudDive = /(?:boot-clouddive|\/opt\/clouddive|CLOUDDIVE_PORT|CLOUDDIVE_STATE_TAG|clouddive-boot|web_trigger_clouddive|\/clouddive(?::|\s|$))/i.test(text);
  let cpus = null;
  // Prefer runner.cpus inside the $: -> vscode: section when present
  const runnerCpuM = /runner\s*:\s*(?:#[^\r\n]*)?\r?\n\s+cpus\s*:\s*(\d{1,3})/m.exec(text) || /^\s*cpus\s*:\s*(\d{1,3})\b/m.exec(text);
  if (runnerCpuM) {
    const n = Number(runnerCpuM[1]);
    if (Number.isInteger(n) && n >= 1 && n <= 128) cpus = n;
  }
  let resolution = DEFAULT_RESOLUTION;
  const resM = /^\s*CLOUDDIVE_RESOLUTION\s*:\s*["']?([^"'\r\n#]+)["']?/m.exec(text);
  if (resM) {
    try {
      const norm = normalizeResolution(resM[1].trim());
      if (norm) resolution = norm;
    } catch {}
  }
  let stateTag = DEFAULT_STATE_TAG;
  const tagM = /^\s*CLOUDDIVE_STATE_TAG\s*:\s*["']?([^"'\r\n#]+)["']?/m.exec(text);
  if (tagM && tagM[1].trim()) stateTag = tagM[1].trim();
  let port = DEFAULT_PORT;
  const portM = /^\s*CLOUDDIVE_PORT\s*:\s*["']?(\d{2,5})["']?/m.exec(text);
  if (portM && portM[1].trim()) port = portM[1].trim();

  let secretsRepo = '';
  let secretsBranch = DEFAULT_BRANCH;
  let secretsFile = '';
  const nonCommentText = text
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');
  const importRe = /https:\/\/cnb\.cool\/([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)\/-\/blob\/([^/\s"'#]+)\/([^\s"'#]+\.ya?ml)\b/gi;
  let im;
  while ((im = importRe.exec(nonCommentText)) !== null) {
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

  return {
    isCloudDive,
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

  return { isCloudDive, cpus, machine, resolution, stateTag, port };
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

function extractCnbArray(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.list)) return data.list;
  if (Array.isArray(data?.data)) return data.data;
  return [];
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

async function opDiscoverAccountRepos(cfg, params = {}, { callId } = {}) {
  const backend = params.backend === 'github' ? 'github' : 'cnb';
  const probeAll = Boolean(params.probeAll);
  const maxProbes = probeAll ? 60 : 12;
  const ownerFilter = String(params.owner || '').trim().replace(/^\/+|\/+$/g, '');
  const rawScope = String(params.vaultScope || '').trim();
  const vaultScope = rawScope && rawScope !== DEFAULT_VAULT_SCOPE ? validateIsolatedVaultScope(rawScope) : '';
  const ephemeralToken = !vaultScope && typeof params.ephemeralToken === 'string' ? params.ephemeralToken.trim() : '';
  const apiOpts = { callId, vaultScope, ephemeralToken, timeoutMs: 18000 };

  const boundMap = new Map();
  for (const p of Array.isArray(cfg.profiles) ? cfg.profiles : []) {
    if ((p.backend || 'cnb') === backend && p.repo) {
      boundMap.set(String(p.repo).trim().toLowerCase(), p.id);
    }
  }

  if (backend === 'github') {
    const userRes = await githubApi('GET', '/user', apiOpts);
    if (userRes.status === 401 || userRes.status === 403) {
      throw new PluginError(
        'GITHUB_AUTH_FAILED',
        t(`GitHub 鉴权失败（HTTP ${userRes.status}），请检查本机 gh 登录或备用 PAT。`, `GitHub auth failed (HTTP ${userRes.status}). Check local gh login or PAT.`),
      );
    }
    if (userRes.status !== 200 || !userRes.data?.login) {
      throw new PluginError('GITHUB_API_ERROR', t(`无法读取 GitHub 账号信息（HTTP ${userRes.status}）。`, `Failed to query GitHub user (HTTP ${userRes.status}).`));
    }
    const login = String(userRes.data.login).trim();
    const displayName = String(userRes.data.name || login).trim();
    const owners = [login];

    const [orgsRes, reposPage] = await Promise.all([
      githubApi('GET', '/user/orgs?per_page=30', apiOpts).catch(() => ({ status: 0, data: [] })),
      fetchGithubPaginatedList('/user/repos?visibility=private&affiliation=owner,organization_member&sort=updated', apiOpts, { maxPages: 5, perPage: 50 }),
    ]);

    if (orgsRes.status === 200 && Array.isArray(orgsRes.data)) {
      for (const o of orgsRes.data) {
        const l = String(o?.login || '').trim();
        if (l && !owners.includes(l)) owners.push(l);
      }
    }

    const enumerationComplete = Boolean(reposPage.complete);
    const enumerationReason = reposPage.complete ? '' : `repos:${reposPage.reason || 'incomplete'}`;

    const dedup = new Map();
    for (const r of reposPage.items) {
      // Strict private-only enforcement: NEVER list public repositories
      if (r?.private !== true) continue;
      const slug = String(r.full_name || '').trim().replace(/^\/+|\/+$/g, '');
      if (!slug || !REPO_SLUG_RE.test(slug)) continue;
      const lastSlash = slug.lastIndexOf('/');
      const rOwner = slug.slice(0, lastSlash);
      const rName = slug.slice(lastSlash + 1);
      if (ownerFilter && rOwner.toLowerCase() !== ownerFilter.toLowerCase()) continue;
      const key = slug.toLowerCase();
      if (dedup.has(key)) continue;
      dedup.set(key, {
        slug,
        owner: rOwner,
        name: rName,
        branch: String(r.default_branch || '').trim(),
        private: true,
        updatedAt: String(r.updated_at || r.pushed_at || r.created_at || ''),
        description: String(r.description || '').slice(0, 140),
        isCloudDive: false,
        probeState: 'unprobed',
        probeError: '',
        alreadyBoundProfileId: boundMap.get(key) || '',
        detected: null,
      });
    }

    const repoList = [...dedup.values()];
    const candidates = pickProbeCandidates(repoList, maxProbes);
    await mapWithConcurrency(candidates, 4, async (item) => {
      try {
        if (!item.branch) {
          const list = await inspectBranchesList({ backend: 'github', fullRepo: item.slug, apiOpts: { ...apiOpts, timeoutMs: 10000 } });
          if (!list.trusted) {
            item.isCloudDive = false;
            item.probeState = 'probe_failed';
            item.probeError = list.error || 'Untrusted branches list';
            item.detected = null;
            return;
          }
          if (list.names.length === 0) {
            item.isCloudDive = false;
            item.probeState = 'confirmed_empty';
            item.detected = null;
            return;
          }
          if (list.names.length > 1) {
            item.isCloudDive = false;
            item.probeState = 'probe_failed';
            item.probeError = `Multiple branches without default (${list.names.slice(0, 4).join(', ')})`;
            item.detected = null;
            return;
          }
          item.branch = list.names[0];
        }
        const [oEnc, nEnc] = splitGithubRepo(item.slug);
        const dcRes = await githubApi(
          'GET',
          `/repos/${oEnc}/${nEnc}/contents/.devcontainer/devcontainer.json?ref=${encodeURIComponent(item.branch)}`,
          { ...apiOpts, timeoutMs: 10000 },
        );
        if (dcRes.status === 200 && dcRes.data?.content) {
          const raw = String(dcRes.data.encoding || 'base64').toLowerCase() === 'base64'
            ? base64ToUtf8(dcRes.data.content)
            : String(dcRes.data.content);
          const meta = parseDevcontainerMetadata(raw);
          if (meta.parseError) {
            item.isCloudDive = false;
            item.probeState = 'probe_failed';
            item.probeError = 'Invalid or corrupted .devcontainer/devcontainer.json';
            item.detected = null;
          } else {
            item.isCloudDive = meta.isCloudDive;
            item.probeState = meta.isCloudDive ? 'confirmed_clouddive' : 'confirmed_empty';
            item.detected = meta.isCloudDive ? meta : null;
          }
        } else if (dcRes.status === 404) {
          const msgLower = String(dcRes.data?.message || '').toLowerCase();
          if (msgLower.includes('no commit found for the ref') || msgLower.includes('branch not found')) {
            item.isCloudDive = false;
            item.probeState = 'probe_failed';
            item.probeError = String(dcRes.data?.message || 'Branch/ref not found');
          } else {
            item.isCloudDive = false;
            item.probeState = 'confirmed_empty';
          }
        } else {
          item.isCloudDive = false;
          item.probeState = 'probe_failed';
          item.probeError = `HTTP ${dcRes.status}`;
        }
      } catch (err) {
        item.isCloudDive = false;
        item.probeState = 'probe_failed';
        item.probeError = err instanceof Error ? err.message : String(err);
      }
    });

    const sortedRepos = sortDiscoveredRepos(repoList);
    const unprobedCount = sortedRepos.filter((r) => r.probeState === 'unprobed').length;
    const probeFailedCount = sortedRepos.filter((r) => r.probeState === 'probe_failed').length;
    const cloudDiveRepos = sortedRepos.filter((r) => r.isCloudDive);
    return {
      ok: true,
      backend: 'github',
      account: { login, name: displayName },
      suggestedOwner: owners[0] || login,
      owners,
      repos: sortedRepos,
      enumerationComplete,
      ...(enumerationReason ? { enumerationReason } : {}),
      unprobedCount,
      probeFailedCount,
      cloudDiveRepos,
      unboundCloudDiveCount: cloudDiveRepos.filter((r) => !r.alreadyBoundProfileId).length,
    };
  }

  // CNB account, groups & private repos discovery (paginated with complete coverage tracking)
  const [userRes, groupsPage] = await Promise.all([
    cnbApi('GET', '/user', apiOpts),
    fetchCnbPaginatedList('/user/groups', apiOpts, { maxPages: 5, pageSize: 50 }),
  ]);

  if (userRes.status === 401 || userRes.status === 403) {
    throw new PluginError(
      'CNB_AUTH_FAILED',
      t(`CNB 鉴权失败（HTTP ${userRes.status}），请检查 CNB_TOKEN 是否有效。`, `CNB auth failed (HTTP ${userRes.status}). Check your CNB_TOKEN.`),
    );
  }
  if (userRes.status !== 200 && groupsPage.status !== 200) {
    throw new PluginError(
      'CNB_API_ERROR',
      t(`无法连接 CNB 账号接口（HTTP ${userRes.status}/${groupsPage.status}），请稍后重试。`, `Failed to query CNB account API (HTTP ${userRes.status}/${groupsPage.status}).`),
    );
  }
  const login = String(userRes.data?.username || userRes.data?.login || '').trim();
  const displayName = String(userRes.data?.nickname || userRes.data?.name || login).trim();

  const owners = [];
  let ownersUnknown = false;
  let ownersError = '';
  const enumerationReasons = [];
  if (groupsPage.status === 200 && (groupsPage.complete || groupsPage.items.length > 0)) {
    for (const g of groupsPage.items) {
      const slug = String(g?.full_path || g?.path || g?.name || '').trim().replace(/^\/+|\/+$/g, '');
      if (slug && !owners.includes(slug)) owners.push(slug);
    }
    if (!groupsPage.complete) {
      enumerationReasons.push(`groups:${groupsPage.reason || 'incomplete'}`);
    }
  } else {
    ownersUnknown = true;
    ownersError = groupsPage.reason || `HTTP ${groupsPage.status || 0}`;
    enumerationReasons.push(`groups:${ownersError}`);
  }
  // Do NOT stuff personal login into CNB owners when /user/groups is empty so 0-org creation guidance triggers accurately!

  const groupCap = probeAll ? 50 : 10;
  if (!ownerFilter && owners.length > groupCap) {
    enumerationReasons.push(`groups-capped(${groupCap}/${owners.length})`);
  }
  const groupTargets = owners.slice(0, groupCap);
  if (ownerFilter && !groupTargets.some((g) => g.toLowerCase() === ownerFilter.toLowerCase())) {
    groupTargets.unshift(ownerFilter);
  }

  const endpoints = [
    { group: '', label: 'user/repos', path: '/user/repos' },
    ...groupTargets.map((g) => ({ group: g, label: `${g}/-/repos`, path: `/${encodeSlugPath(g)}/-/repos` })),
  ];

  const fetchedPages = await mapWithConcurrency(endpoints, 4, async (ep) => {
    const pageRes = await fetchCnbPaginatedList(ep.path, { ...apiOpts, timeoutMs: 12000 }, { maxPages: 5, pageSize: 50 });
    if (!pageRes.complete) {
      enumerationReasons.push(`${ep.label}:${pageRes.reason || 'incomplete'}`);
    }
    return pageRes.items.map((item) => ({ item, group: ep.group }));
  });

  const enumerationComplete = enumerationReasons.length === 0;
  const enumerationReason = enumerationReasons.join('; ');

  const dedup = new Map();
  for (const page of fetchedPages) {
    for (const { item: r, group } of page) {
      if (!r || typeof r !== 'object') continue;
      // Strict private-only enforcement: naturally skips Public and Secret repositories
      const visCheck = extractStrictCnbVisibility(r);
      if (!visCheck.ok || visCheck.vis !== 'private') continue;

      let slug = String(r.full_path || r.path || r.slug || '').trim().replace(/^\/+|\/+$/g, '');
      if (!slug && group && r.name) slug = `${group}/${String(r.name).trim()}`;
      if (!slug || !REPO_SLUG_RE.test(slug)) continue;
      const lastSlash = slug.lastIndexOf('/');
      const rOwner = slug.slice(0, lastSlash);
      const rName = slug.slice(lastSlash + 1);
      if (ownerFilter && rOwner.toLowerCase() !== ownerFilter.toLowerCase() && !slug.toLowerCase().startsWith(`${ownerFilter.toLowerCase()}/`)) {
        continue;
      }
      const key = slug.toLowerCase();
      if (dedup.has(key)) continue;
      const listBranch = normalizeCnbBranchRefName(r.default_branch) || normalizeCnbBranchRefName(r.head_ref);
      dedup.set(key, {
        slug,
        owner: rOwner,
        name: rName,
        branch: listBranch,
        _listBranch: listBranch,
        private: true,
        updatedAt: String(r.last_updated_at || r.updated_at || r.last_update_time || r.created_at || ''),
        description: String(r.description || '').slice(0, 140),
        isCloudDive: false,
        probeState: 'unprobed',
        probeError: '',
        alreadyBoundProfileId: boundMap.get(key) || '',
        detected: null,
      });
    }
  }

  const repoList = [...dedup.values()];
  const candidates = pickProbeCandidates(repoList, maxProbes);
  await mapWithConcurrency(candidates, 4, async (item) => {
    try {
      const probeOpts = { ...apiOpts, timeoutMs: 10000 };
      let branchConfirmed = false;
      if (!item._listBranch) {
        const head = await fetchCnbHeadBranch({ fullRepo: item.slug, apiOpts: probeOpts });
        if (!head.ok) {
          item.isCloudDive = false;
          item.probeState = 'probe_failed';
          item.probeError = head.error || 'CNB /-/git/head failed';
          return;
        }
        if (head.found) {
          item.branch = head.name;
          branchConfirmed = true;
        } else {
          const list = await inspectBranchesList({ backend: 'cnb', fullRepo: item.slug, apiOpts: probeOpts });
          if (!list.trusted) {
            item.isCloudDive = false;
            item.probeState = 'probe_failed';
            item.probeError = list.error || 'Untrusted branches list';
            return;
          }
          if (list.names.length === 0) {
            item.isCloudDive = false;
            item.probeState = 'confirmed_empty';
            return;
          }
          if (list.names.length > 1) {
            item.isCloudDive = false;
            item.probeState = 'probe_failed';
            item.probeError = `Multiple branches without default/HEAD (${list.names.slice(0, 4).join(', ')})`;
            return;
          }
          item.branch = list.names[0];
          branchConfirmed = true;
        }
      }

      const ymlRes = await cnbApi(
        'GET',
        `/${encodeSlugPath(item.slug)}/-/git/contents/.cnb.yml?ref=${encodeURIComponent(item.branch)}`,
        probeOpts,
      );
      if (ymlRes.status === 200) {
        if (ymlRes.data && typeof ymlRes.data === 'object' && String(ymlRes.data.type || '').toLowerCase() === 'empty') {
          item.isCloudDive = false;
          item.probeState = 'confirmed_empty';
        } else if (!ymlRes.truncated && typeof ymlRes.data?.content === 'string') {
          const raw = String(ymlRes.data.encoding || 'base64').toLowerCase() === 'base64'
            ? base64ToUtf8(ymlRes.data.content)
            : String(ymlRes.data.content);
          const meta = parseCnbYmlMetadata(raw);
          item.isCloudDive = meta.isCloudDive;
          item.probeState = meta.isCloudDive ? 'confirmed_clouddive' : 'confirmed_empty';
          item.detected = meta.isCloudDive ? meta : null;
        } else {
          item.isCloudDive = false;
          item.probeState = 'probe_failed';
          item.probeError = 'Missing or truncated .cnb.yml content';
        }
      } else if (ymlRes.status === 404) {
        if (branchConfirmed) {
          item.isCloudDive = false;
          item.probeState = 'confirmed_empty';
        } else {
          const exact = await verifyExactBranch({ backend: 'cnb', fullRepo: item.slug, branch: item.branch, apiOpts: probeOpts });
          if (exact.verified && exact.exists) {
            item.isCloudDive = false;
            item.probeState = 'confirmed_empty';
          } else {
            item.isCloudDive = false;
            item.probeState = 'probe_failed';
            item.probeError = exact.error || `Branch '${item.branch}' unverified on 404`;
          }
        }
      } else {
        item.isCloudDive = false;
        item.probeState = 'probe_failed';
        item.probeError = `HTTP ${ymlRes.status}`;
      }
    } catch (err) {
      item.isCloudDive = false;
      item.probeState = 'probe_failed';
      item.probeError = err instanceof Error ? err.message : String(err);
    }
  });
  for (const item of repoList) delete item._listBranch;

  const sortedRepos = sortDiscoveredRepos(repoList);
  const unprobedCount = sortedRepos.filter((r) => r.probeState === 'unprobed').length;
  const probeFailedCount = sortedRepos.filter((r) => r.probeState === 'probe_failed').length;
  const cloudDiveRepos = sortedRepos.filter((r) => r.isCloudDive);
  return {
    ok: true,
    backend: 'cnb',
    account: { login, name: displayName },
    suggestedOwner: owners[0] || '',
    owners,
    ownersUnknown,
    ...(ownersError ? { ownersError } : {}),
    needsOrgCreation: !ownersUnknown && owners.length === 0,
    repos: sortedRepos,
    enumerationComplete,
    ...(enumerationReason ? { enumerationReason } : {}),
    unprobedCount,
    probeFailedCount,
    cloudDiveRepos,
    unboundCloudDiveCount: cloudDiveRepos.filter((r) => !r.alreadyBoundProfileId).length,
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
  for (const hName of ['x-cnb-total', 'x-total', 'x-total-count', 'x-page-total']) {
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
      const rawName = typeof item === 'string' ? item : typeof item?.name === 'string' ? item.name : '';
      const n = backend === 'cnb' ? normalizeCnbBranchRefName(rawName) : rawName.trim();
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
    const returnedName =
      backend === 'cnb'
        ? normalizeCnbBranchRefName(d.name)
        : (typeof d.name === 'string' ? d.name.trim() : '');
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

  if (!targetBranch && backend === 'cnb') {
    const head = await fetchCnbHeadBranch({ fullRepo, apiOpts });
    if (!head.ok) {
      return {
        branch: '',
        repoDefaultBranch,
        repoStableId,
        emptyRepoConfirmed: false,
        branchVerified: false,
        probeState: 'probe_failed',
        probeError: t(
          `仓库 ${fullRepo} 查询默认分支 /-/git/head 失败（${head.error || `HTTP ${head.status || 0}`}），拒绝盲目默认 main。`,
          `Repo ${fullRepo} failed to resolve /-/git/head (${head.error || `HTTP ${head.status || 0}`}); refusing to guess branch.`,
        ),
        detected: emptyDetected,
        templateRes: null,
      };
    }
    if (head.found) {
      targetBranch = head.name;
    }
  }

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
      if (ymlRes.data && typeof ymlRes.data === 'object' && String(ymlRes.data.type || '').toLowerCase() === 'empty') {
        return {
          branch: targetBranch,
          repoDefaultBranch,
          repoStableId,
          emptyRepoConfirmed: true,
          branchVerified: true,
          probeState: 'confirmed_empty',
          probeError: '',
          detected: emptyDetected,
          templateRes: ymlRes,
        };
      }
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

function isSafeUrlPathSegments(raw, { minSegments = 1, maxSegments = 20 } = {}) {
  const s = String(raw || '');
  if (!s || /[\s\x00-\x1f\x7f#?%\\]/.test(s) || s.includes('..')) return false;
  const parts = s.split('/');
  if (parts.length < minSegments || parts.length > maxSegments) return false;
  return parts.every((seg) => Boolean(seg) && seg !== '.' && seg !== '..' && /^[A-Za-z0-9._-]+$/.test(seg));
}

function buildTrustedCnbSecretsFileUrl(detected) {
  const rawRepo = String(detected?.secretsRepo || '').trim();
  const rawFile = String(detected?.secretsFile || '').trim();
  const rawBranch = String(detected?.secretsBranch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH;
  if (!rawRepo || !rawFile) return '';
  if (!isSafeUrlPathSegments(rawRepo, { minSegments: 2 })) return '';
  if (!isSafeUrlPathSegments(rawBranch, { minSegments: 1 })) return '';
  if (!isSafeUrlPathSegments(rawFile, { minSegments: 1 }) || !/\.ya?ml$/i.test(rawFile)) return '';
  return `https://cnb.cool/${rawRepo}/-/blob/${rawBranch}/${rawFile}`;
}

function buildTrustedGithubSecretsManageUrl(fullRepo) {
  const clean = String(fullRepo || '').trim();
  if (!isSafeUrlPathSegments(clean, { minSegments: 2, maxSegments: 2 })) return '';
  return `https://github.com/${clean}/settings/secrets/codespaces`;
}

async function findLocalCliMatch(backend, fullRepo) {
  if (!cindy.node || typeof cindy.node.request !== 'function') return null;
  try {
    const res = await cindy.node.request({ method: 'local/scan_clouddive_home', params: {}, timeoutMs: 8000 });
    const list = Array.isArray(res?.result?.profiles) ? res.result.profiles : [];
    const targetLower = String(fullRepo || '').trim().replace(/^\/+|\/+$/g, '').toLowerCase();
    const matches = list.filter((p) => {
      if (!p || p.explicitRepo !== true || p.hasLocalSecrets !== true) return false;
      const pBackend = p.backend === 'github' ? 'github' : 'cnb';
      if (pBackend !== backend) return false;
      const pRepo = String(p.repo || '').trim().replace(/^\/+|\/+$/g, '').toLowerCase();
      return pRepo === targetLower;
    });
    if (matches.length === 0) return null;
    return {
      profileId: String(matches[0].id || 'default'),
      hasLocalSecrets: true,
      matchCount: matches.length,
    };
  } catch {
    return null;
  }
}

function extractUserIdentity(backend, data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { id: '', login: '' };
  const id = data.id !== undefined && data.id !== null ? String(data.id).trim() : '';
  const login =
    backend === 'github'
      ? String(data.login || '').trim().toLowerCase()
      : String(data.username || data.login || '').trim().toLowerCase();
  return { id, login };
}

function isSameAccountIdentity(a, b) {
  if (!a || !b || !(a.id || a.login) || !(b.id || b.login)) return false;
  let compared = false;
  if (a.id && b.id) {
    if (a.id !== b.id) return false;
    compared = true;
  }
  if (a.login && b.login) {
    if (a.login !== b.login) return false;
    compared = true;
  }
  return compared;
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
    const secretsManageUrl = buildTrustedGithubSecretsManageUrl(fullRepo);
    const localCliMatch = probe.probeState === 'confirmed_clouddive' ? await findLocalCliMatch('github', fullRepo) : null;
    return {
      ok: true,
      backend: 'github',
      repo: fullRepo,
      repoStableId: probe.repoStableId,
      branch: probe.branch,
      emptyRepoConfirmed: probe.emptyRepoConfirmed,
      private: true,
      isCloudDive: probe.probeState === 'confirmed_clouddive',
      probeState: probe.probeState,
      ...(probe.errorCode ? { errorCode: probe.errorCode } : {}),
      ...(probe.branches ? { branches: probe.branches } : {}),
      ...(probe.probeError ? { probeError: probe.probeError } : {}),
      detected: probe.probeState === 'confirmed_clouddive' ? probe.detected : null,
      localGatewayTokenPresent,
      secretsManageUrl,
      ...(localCliMatch ? { localCliMatch } : {}),
      recommendedAdoptionMode:
        probe.probeState === 'probe_failed'
          ? 'probe-failed'
          : probe.probeState === 'confirmed_clouddive'
            ? (localCliMatch && !vaultScope && !ephemeralToken
                ? 'adopt-local-cli'
                : localGatewayTokenPresent && !vaultScope && !ephemeralToken
                  ? 'reuse-local'
                  : 'user-supplied-token')
            : 'init-empty',
    };
  }

  // CNB private check + unified branch & .cnb.yml probe + Worker read-only remote secrets inspection
  const repoRes = await cnbApi('GET', `/${encodeSlugPath(fullRepo)}`, apiOpts);
  if (isCnbSecretRepoTokenForbidden(repoRes.status, repoRes.data)) {
    throw new PluginError(
      'CNB_SECRET_REPO_TOKEN_FORBIDDEN',
      t(
        `CNB 仓库 ${fullRepo} 属于 Secret 密钥仓（禁止 Token 读取），不能直接作为运行仓接入。`,
        `CNB repo '${fullRepo}' is a Secret repository that forbids token access.`,
      ),
      { repo: fullRepo, status: repoRes.status },
    );
  }
  if (repoRes.status === 401 || repoRes.status === 403) {
    throw new PluginError('CNB_AUTH_FAILED', t(`CNB 鉴权失败（HTTP ${repoRes.status}）。`, `CNB auth failed (HTTP ${repoRes.status}).`));
  }
  if (repoRes.status !== 200) {
    throw new PluginError('REPO_NOT_FOUND', t(`无法读取 CNB 仓库 ${fullRepo}（HTTP ${repoRes.status}）。`, `Cannot access CNB repo ${fullRepo} (HTTP ${repoRes.status}).`));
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
  let secretsInspectErrorCode = '';
  const detected = probe.detected;
  const secretsFileUrl = probe.probeState === 'confirmed_clouddive' ? buildTrustedCnbSecretsFileUrl(detected) : '';
  const secretsRepo = String(params.secretsRepo || detected.secretsRepo || `${owner}/secrets`).trim();
  const secretsFile = String(params.secretsFile || detected.secretsFile || 'clouddive.yml').trim();
  const secretsBranch = String(detected.secretsBranch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH;

  if (probe.probeState === 'confirmed_clouddive' && cindy.node && typeof cindy.node.request === 'function') {
    try {
      // Isolated/ephemeral uses unbound cnb/inspect_remote_secrets; global selects exact Host secretBindings subset
      let nodeMethod = 'cnb/inspect_remote_secrets';
      if (!vaultScope && !ephemeralToken) {
        const hostSec = await readHostSavedSecrets();
        nodeMethod = selectCnbInspectGlobalMethod(hostSec);
      }
      const nodeParams = {
        repo: fullRepo,
        secretsRepo,
        secretsFile,
        branch: secretsBranch,
        ...(vaultScope ? { vaultScope } : {}),
        ...(ephemeralToken ? { ephemeralToken } : {}),
      };
      const insp = await cindy.node.request({ method: nodeMethod, params: nodeParams, timeoutMs: 35000 });
      if (insp?.ok && insp.result) {
        secretsInspect = insp.result;
      } else {
        secretsInspectError = insp?.message || 'Failed to inspect remote CNB secrets';
        secretsInspectErrorCode = String(insp?.errorCode || '').trim();
      }
    } catch (err) {
      secretsInspectError = err instanceof Error ? err.message : String(err);
      secretsInspectErrorCode = typeof err?.code === 'string' ? err.code : '';
    }
  }
  if (secretsInspectErrorCode === 'CNB_SECRET_REPO_TOKEN_FORBIDDEN' || isCnbSecretRepoErrorMessage(secretsInspectError)) {
    secretsInspectErrorCode = 'CNB_SECRET_REPO_TOKEN_FORBIDDEN';
  }
  const secretsRepoTokenForbidden = secretsInspectErrorCode === 'CNB_SECRET_REPO_TOKEN_FORBIDDEN';
  const localCliMatch =
    probe.probeState === 'confirmed_clouddive' && secretsInspectErrorCode !== 'PERMISSION_DENIED'
      ? await findLocalCliMatch('cnb', fullRepo)
      : null;
  const secretsRepoGuidance = secretsRepoTokenForbidden
    ? t(
        `CNB 密钥仓 ${secretsRepo} 属于 Secret 仓，不能通过令牌直接读取。${localCliMatch ? '已检测到本机 CLI 保存了该仓配置，可在设置页直接选「使用本机已存密码接入」（adopt-local-cli），或' : '请'}${secretsFileUrl ? `在网页打开密钥文件（${secretsFileUrl}）复制 CLOUDDIVE_API_TOKEN 粘回设置页接入（不改原仓）` : '在设置页手动粘贴原连接密码接入（不改原仓）'}，也可新建独立私有仓（createNew: true）。`,
        `CNB secrets repo '${secretsRepo}' is a Secret repo that forbids token reads. ${localCliMatch ? 'Local CLI credentials were detected for this repo — select adopt-local-cli in Settings, or ' : ''}${secretsFileUrl ? `open ${secretsFileUrl} to copy CLOUDDIVE_API_TOKEN and paste it in Settings (remote untouched)` : 'paste your existing CLOUDDIVE_API_TOKEN in Settings (remote untouched)'}, or pass createNew: true to create a fresh private repo.`,
      )
    : '';

  let recommendedAdoptionMode = probe.probeState === 'probe_failed' ? 'probe-failed' : 'init-empty';
  if (probe.probeState === 'confirmed_clouddive') {
    if (secretsRepoTokenForbidden) {
      recommendedAdoptionMode = localCliMatch && !vaultScope && !ephemeralToken ? 'adopt-local-cli' : 'user-supplied-token';
    } else if (secretsInspectError) {
      recommendedAdoptionMode = 'inspect-failed';
    } else if (secretsInspect?.exists && secretsInspect?.hasApiToken) {
      recommendedAdoptionMode =
        !vaultScope && !ephemeralToken && secretsInspect.localGatewayTokenPresent === true && secretsInspect.matchesLocalGatewayToken === true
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
    probeState: probe.probeState,
    ...(probe.errorCode ? { errorCode: probe.errorCode } : {}),
    ...(probe.branches ? { branches: probe.branches } : {}),
    ...(probe.probeError ? { probeError: probe.probeError } : {}),
    detected: probe.probeState === 'confirmed_clouddive' ? { ...detected, secretsRepo, secretsFile, secretsBranch } : null,
    secretsFileUrl,
    ...(localCliMatch ? { localCliMatch } : {}),
    secretsInspect,
    ...(secretsInspectError ? { secretsInspectError } : {}),
    ...(secretsInspectErrorCode ? { secretsInspectErrorCode } : {}),
    ...(secretsRepoTokenForbidden ? { secretsRepoTokenForbidden: true, secretsRepoGuidance } : {}),
    recommendedAdoptionMode,
  };
}

async function opAttachExistingRepo(cfg, params = {}, { callId } = {}) {
  const backend = params.backend === 'github' ? 'github' : 'cnb';
  const fullRepo = normalizeRepoSlug(params.repo);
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
  const wantIsolated = params.vaultMode === 'isolated' || params.isolateVault === true;
  const vaultProviderMode = params.vaultProviderMode === 'local-http' ? 'local-http' : 'file-encrypted';
  const vaultPlatformToken = typeof params.vaultPlatformToken === 'string' ? params.vaultPlatformToken.trim() : '';
  const userApiToken = typeof params.userApiToken === 'string' ? params.userApiToken.trim() : '';
  const adoptionMode = String(params.secretAdoptionMode || 'auto').trim();

  // Check existing profile repo binding & Vault immutability upfront: forbid reusing same profileId for a different repo/backend!
  const existingProfile = (Array.isArray(cfg.profiles) ? cfg.profiles : []).find((p) => p.id === profileId);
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
  const ephemeralForProbe = wantIsolated && vaultPlatformToken ? vaultPlatformToken : '';
  const probeScope = wantIsolated && !ephemeralForProbe && rawScopeParam && rawScopeParam !== DEFAULT_VAULT_SCOPE
    ? validateIsolatedVaultScope(rawScopeParam)
    : '';
  const inspected = await opInspectExistingRepo(
    cfg,
    {
      backend,
      repo: fullRepo,
      branch: params.branch,
      secretsRepo: params.secretsRepo,
      secretsFile: params.secretsFile,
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

  // Confirmed empty non-CloudDive private repo: require explicit confirmation before delegating to opInitRepo
  if (inspected.probeState === 'confirmed_empty') {
    if (adoptionMode === 'adopt-local-cli') {
      throw new PluginError(
        'LOCAL_CLI_ADOPT_REQUIRES_CLOUDDIVE_REPO',
        t(
          `私有仓 ${fullRepo} 尚未初始化 CloudDive 启动模板，不能使用本机 CLI 密码复用（已中止，未建仓、未同步密钥、未写入模板）。`,
          `Private repo ${fullRepo} is confirmed empty of CloudDive templates; refusing adopt-local-cli without initializing repo.`,
        ),
        { probeState: 'confirmed_empty', repo: fullRepo, backend },
      );
    }
    if (backend === 'cnb' && adoptionMode === 'inherit-global') {
      throw new PluginError(
        'INHERIT_GLOBAL_MISMATCH',
        t(
          `私有仓 ${fullRepo} 尚未初始化 CloudDive 启动模板，无法使用 inherit-global 继承绑定（已中止，未建仓、未同步密钥、未写入模板）。`,
          `Private repo ${fullRepo} is confirmed empty of CloudDive templates; refusing inherit-global without creating repos, syncing secrets, or writing templates.`,
        ),
        { probeState: 'confirmed_empty', repo: fullRepo, backend },
      );
    }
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
    return opInitRepo(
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
      },
      { callId },
    );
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

  if (adoptionMode === 'adopt-local-cli') {
    if (wantIsolated && vaultProviderMode === 'local-http') {
      throw new PluginError('VAULT_MODE_FORBIDDEN', t('本机 CLI 密码复用仅支持 file-encrypted 独立域，禁止与 local-http 混用。', 'adopt-local-cli forbids local-http mode.'));
    }
    if (existingProfile) {
      throw new PluginError('PROFILE_ALREADY_EXISTS', t(`档案「${profileId}」已存在，请换用新档案 ID。`, `Profile '${profileId}' already exists.`), { profileId });
    }
    let cnbSecretsRepo = '';
    let cnbSecretsFile = '';
    let cnbSecretsBranch = DEFAULT_BRANCH;
    if (backend === 'cnb') {
      cnbSecretsRepo = normalizeRepoSlug(params.secretsRepo || detected.secretsRepo || `${owner}/secrets`);
      if (cnbSecretsRepo.toLowerCase() === fullRepo.toLowerCase()) {
        throw new PluginError('INVALID_SECRETS_REPO', t(`安全拦截：CNB 密钥仓不能与运行仓 ${fullRepo} 相同。`, `CNB secrets repo cannot match '${fullRepo}'.`), { repo: fullRepo, secretsRepo: cnbSecretsRepo });
      }
      cnbSecretsFile = validateCnbSecretsFileName(params.secretsFile || detected.secretsFile || 'clouddive.yml');
      cnbSecretsBranch = String(detected.secretsBranch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH;
    }

    const finalVaultScope = allocateUniqueIsolatedScope(cfg, rawScopeParam, profileId);
    assertVaultScopeNotInUse(cfg, finalVaultScope, profileId);
    const hostUserRes = backend === 'github' ? await githubApi('GET', '/user', { callId, timeoutMs: 15000 }) : await cnbApi('GET', '/user', { callId, timeoutMs: 15000 });
    if (hostUserRes.status === 401 || hostUserRes.status === 403) {
      throw new PluginError(backend === 'github' ? 'GITHUB_AUTH_FAILED' : 'CNB_AUTH_FAILED', t(`核验当前账号失败（HTTP ${hostUserRes.status}）。`, `Failed to verify current account (HTTP ${hostUserRes.status}).`));
    }
    const hostIdentity = hostUserRes.status === 200 ? extractUserIdentity(backend, hostUserRes.data) : { id: '', login: '' };
    if (!hostIdentity.id && !hostIdentity.login) {
      throw new PluginError('ACCOUNT_VERIFY_FAILED', t('无法读取当前账号身份，已中止本机 CLI 密码复用。', 'Could not resolve current Host account identity.'));
    }

    const adoptRes = await cindy.node.request({
      method: 'local/adopt_cli_secrets_to_scope',
      params: {
        backend, repo: fullRepo, targetScope: finalVaultScope, ownerProfileId: profileId, mode: 'file-encrypted',
        branch: effectiveBranch, repoStableId: inspected.repoStableId || '',
        ...(backend === 'cnb' ? { secretsRepo: cnbSecretsRepo, secretsBranch: cnbSecretsBranch, secretsFile: cnbSecretsFile } : {}),
        ...(params.vaultPassphraseEnv ? { passphraseEnv: String(params.vaultPassphraseEnv).trim() } : {}),
        pluginVersion: PLUGIN_VERSION,
      },
      timeoutMs: 30000,
    });
    if (!adoptRes?.ok || !adoptRes.result?.adopted || !adoptRes.result.initOpId || !adoptRes.result.leaseToken) {
      throw new PluginError(adoptRes?.errorCode || 'LOCAL_CLI_ADOPT_FAILED', adoptRes?.message || t('无法从本机 CLI 配置复用该仓密码。', 'Failed to adopt local CLI credentials.'));
    }
    const { initOpId, leaseToken } = adoptRes.result;
    const generation = Number.isSafeInteger(Number(adoptRes.result.generation)) ? Number(adoptRes.result.generation) : 1;

    let kvCommitted = false;
    let skipRollbackForUnknownKv = false;
    try {
      const pendingApiOpts = { callId, vaultScope: finalVaultScope, initLease: { initOpId, generation, leaseToken }, timeoutMs: 15000 };
      const cliUserRes = backend === 'github' ? await githubApi('GET', '/user', pendingApiOpts) : await cnbApi('GET', '/user', pendingApiOpts);
      if (cliUserRes.status === 401 || cliUserRes.status === 403) {
        throw new PluginError('LOCAL_CLI_TOKEN_INVALID', t('本机 CLI 保存的平台令牌已失效，已清理临时配置；请改用手动粘贴密码。', 'Local CLI platform token is invalid; rolled back pending scope.'));
      }
      if (cliUserRes.status !== 200 || !isSameAccountIdentity(hostIdentity, extractUserIdentity(backend, cliUserRes.data))) {
        throw new PluginError(cliUserRes.status !== 200 ? 'LOCAL_CLI_ACCOUNT_VERIFY_FAILED' : 'LOCAL_CLI_ACCOUNT_MISMATCH', t('安全拦截：本机 CLI 配置账号与当前登录账号不一致，已拒绝并清理临时配置。', 'SECURITY REFUSAL: Local CLI account mismatch; rolled back pending scope.'));
      }
      const cliRepoRes = backend === 'github'
        ? (() => { const [oEnc, nEnc] = splitGithubRepo(fullRepo); return githubApi('GET', `/repos/${oEnc}/${nEnc}`, pendingApiOpts); })()
        : cnbApi('GET', `/${encodeSlugPath(fullRepo)}`, pendingApiOpts);
      const repoCheckRes = await cliRepoRes;
      if (repoCheckRes.status === 401 || repoCheckRes.status === 403) {
        throw new PluginError('LOCAL_CLI_TOKEN_INVALID', t(`本机 CLI 令牌无权访问 ${fullRepo}（HTTP ${repoCheckRes.status}），已清理临时配置。`, `Local CLI token cannot access '${fullRepo}'.`));
      }
      if (repoCheckRes.status !== 200) {
        throw new PluginError('LOCAL_CLI_REPO_VERIFY_FAILED', t(`核验私有仓 ${fullRepo} 失败（HTTP ${repoCheckRes.status}），已清理临时配置。`, `Failed to verify '${fullRepo}' (HTTP ${repoCheckRes.status}).`));
      }
      const isPriv = backend === 'github' ? repoCheckRes.data?.private === true : (() => { const v = extractStrictCnbVisibility(repoCheckRes.data); return v.ok && v.vis === 'private'; })();
      if (!isPriv) throw new PluginError('PUBLIC_REPO_REFUSED', t(`安全拦截：${fullRepo} 不是明确私有仓，已清理临时配置。`, `SECURITY REFUSAL: '${fullRepo}' is not private.`));
      const cliSlug = extractRepoSlugFromMeta(backend, repoCheckRes.data);
      const cliStableId = extractRepoStableId(backend, repoCheckRes.data);
      if (!cliSlug || cliSlug.toLowerCase() !== fullRepo.toLowerCase() || !inspected.repoStableId || !cliStableId || cliStableId !== inspected.repoStableId) {
        throw new PluginError('REPO_IDENTITY_MISMATCH', t(`安全拦截：仓库身份与目标仓 ${fullRepo} 不一致，已中止并清理临时配置。`, `SECURITY REFUSAL: Repo identity mismatch for '${fullRepo}'.`));
      }

      const entry = {
        id: profileId, label: String(params.label || profileId).trim() || profileId, backend, repo: fullRepo,
        branch: effectiveBranch, port: effectivePort, stateTag: effectiveStateTag, cpus: effectiveCpus, resolution: effectiveResolution,
        ...(backend === 'cnb' ? { secretsRepo: cnbSecretsRepo, secretsFile: cnbSecretsFile } : { machine: String(params.machine || detected.machine || '').trim(), location: String(params.location || '').trim() }),
        vaultMode: 'isolated', vaultScope: finalVaultScope, vaultProviderMode: 'file-encrypted',
        ...(attachAiOverride ? { aiOverride: attachAiOverride } : {}),
        workdirBinding: String(params.workdirBinding || '').trim(), sessionBinding: String(params.sessionBinding || '').trim(), taskKindBinding: String(params.taskKindBinding || '').trim(),
      };
      let nextDefault = profileId;
      try {
        await mutateKvConfig((latestCfg) => {
          const latestProfiles = Array.isArray(latestCfg.profiles) ? latestCfg.profiles : [];
          if (latestProfiles.some((p) => p.id === profileId)) {
            throw new PluginError('PROFILE_ALREADY_EXISTS', t(`档案「${profileId}」已被并发占用，已中止并回滚。`, `Profile '${profileId}' concurrently claimed.`), { profileId });
          }
          assertVaultScopeNotInUse(latestCfg, finalVaultScope, profileId);
          nextDefault = setDefault || !latestCfg.defaultProfileId ? profileId : latestCfg.defaultProfileId;
          return { ...latestCfg, default_backend: setDefault ? backend : latestCfg.default_backend, defaultProfileId: nextDefault, profiles: [...latestProfiles, entry] };
        });
        kvCommitted = true;
      } catch (kvErr) {
        const verifyCfg = await readKvConfig().catch(() => null);
        if (!verifyCfg) { skipRollbackForUnknownKv = true; throw kvErr; }
        if ((Array.isArray(verifyCfg.profiles) ? verifyCfg.profiles : []).some((p) => p.id === profileId && p.vaultScope === finalVaultScope)) {
          kvCommitted = true;
          nextDefault = verifyCfg.defaultProfileId || profileId;
        } else {
          throw kvErr;
        }
      }

      const commitRes = await cindy.node.request({
        method: 'vault/commit_scope',
        params: { scope: finalVaultScope, initOpId, generation, leaseToken, ownerProfileId: profileId },
        timeoutMs: 15000,
      });
      if (!commitRes?.ok) {
        throw new PluginError(commitRes?.errorCode || 'VAULT_COMMIT_FAILED', commitRes?.message || t(`提交独立保险库「${finalVaultScope}」失败。`, `Failed to commit scope '${finalVaultScope}'.`));
      }
      if (attachAiOverride?.mode === 'isolated-custom' && attachAiOverrideApiKey) {
        await saveChatApiKeyWithFence({
          scope: finalVaultScope, apiKey: attachAiOverrideApiKey, provider: attachAiOverride.provider || '',
          baseUrl: attachAiOverride.baseUrl || '', expectedEntryClearSeq: getAiKeyPushGate(cfg, finalVaultScope).clearSeq,
        });
      }
      bc?.postMessage({ type: 'settings-changed' });
      bc?.postMessage({ type: 'vault-scopes-changed', scope: finalVaultScope });
      return {
        ok: true, attached: true, backend, profileId, repo: fullRepo, branch: effectiveBranch, cpus: effectiveCpus, resolution: effectiveResolution,
        ...(backend === 'cnb' ? { secretsRepo: cnbSecretsRepo, secretsFile: cnbSecretsFile } : {}),
        strategy: 'adopt-local-cli', cliProfileId: adoptRes.result.cliProfileId || '', vaultMode: 'isolated', vaultScope: finalVaultScope, vaultProviderMode: 'file-encrypted',
        apiTokenFingerprint: adoptRes.result.apiTokenFingerprint || '', hasArchiveKey: Boolean(adoptRes.result.hasArchiveKey),
        touchedRunnerRepo: false, touchedSecretsRepo: false, touchedArchiveKey: false,
        ...(inspected.secretsInspectErrorCode ? { secretsInspectErrorCode: inspected.secretsInspectErrorCode } : {}),
        ...(inspected.secretsRepoTokenForbidden ? { secretsRepoTokenForbidden: true } : {}),
        defaultProfileId: nextDefault,
      };
    } catch (adoptErr) {
      if (!kvCommitted && !skipRollbackForUnknownKv) {
        await cindy.node.request({ method: 'vault/rollback_scope', params: { scope: finalVaultScope, initOpId, generation, leaseToken, ownerProfileId: profileId }, timeoutMs: 15000 }).catch(() => null);
      }
      throw adoptErr;
    }
  }

  if (backend === 'cnb') {
    const secretsRepo = normalizeRepoSlug(params.secretsRepo || detected.secretsRepo || `${owner}/secrets`);
    if (secretsRepo.toLowerCase() === fullRepo.toLowerCase()) {
      throw new PluginError(
        'INVALID_SECRETS_REPO',
        t(`安全拦截：CNB 密钥仓不能与运行仓 ${fullRepo} 相同。`, `SECURITY REFUSAL: CNB secrets repo cannot be the same as runner repo '${fullRepo}'.`),
        { repo: fullRepo, secretsRepo },
      );
    }
    const secretsFile = validateCnbSecretsFileName(params.secretsFile || detected.secretsFile || 'clouddive.yml');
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
      !wantIsolated &&
      secInsp?.exists &&
      secInsp?.hasApiToken &&
      secInsp?.localGatewayTokenPresent === true &&
      secInsp?.matchesLocalGatewayToken === true,
    );

    const assertCnbSecretsInspected = () => {
      if (inspected.secretsRepoTokenForbidden || inspected.secretsInspectErrorCode === 'CNB_SECRET_REPO_TOKEN_FORBIDDEN') {
        throw new PluginError(
          'CNB_SECRET_REPO_TOKEN_FORBIDDEN',
          inspected.secretsRepoGuidance ||
            t(
              `CNB 密钥仓 ${secretsRepo} 属于 Secret 仓，不能通过令牌直接读取。请在设置页使用本机已存密码或手动粘贴原连接密码无损接入（不改原仓），也可新建独立私有仓（createNew: true）。`,
              `CNB secrets repo '${secretsRepo}' is a Secret repo forbidding token reads. Reuse your local CLI password or paste the existing gateway password in Settings (remote untouched), or pass createNew: true.`,
            ),
          {
            secretsRepo,
            secretsFile,
            secretsFileUrl: inspected.secretsFileUrl || '',
            ...(inspected.localCliMatch ? { localCliMatch: inspected.localCliMatch } : {}),
            secretsInspectErrorCode: 'CNB_SECRET_REPO_TOKEN_FORBIDDEN',
            secretsRepoTokenForbidden: true,
            detail: inspected.secretsInspectError || '',
          },
        );
      }
      if (inspected.secretsInspectError || !secInsp) {
        throw new PluginError(
          'REMOTE_SECRETS_INSPECT_FAILED',
          t(
            `探测远端 CNB 密钥仓 ${secretsRepo}/${secretsFile} 失败（${inspected.secretsInspectError || '无法确认远端密钥状态'}），为防止误判缺密钥并覆写远端网关口令，已中止接入；请检查令牌权限后重试。`,
            `Failed to inspect remote CNB secrets repo '${secretsRepo}/${secretsFile}' (${inspected.secretsInspectError || 'unknown status'}); refusing to sync or overwrite remote gateway token.`,
          ),
          {
            secretsRepo,
            secretsFile,
            ...(inspected.secretsInspectErrorCode ? { secretsInspectErrorCode: inspected.secretsInspectErrorCode } : {}),
            detail: inspected.secretsInspectError || '',
          },
        );
      }
    };

    if (adoptionMode === 'user-supplied-token') {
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
    } else if (adoptionMode === 'sync-api-token-only') {
      // NEVER bypass CNB remote secrets inspect failure (403/500/network) even when sync-api-token-only is passed explicitly!
      assertCnbSecretsInspected();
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
          method: 'cnb/sync_secrets_scoped',
          params: {
            secretsRepo,
            secretsFile,
            branch: secretsBranch,
            allowSlugs: [fullRepo],
            apiTokenOnly: true,
            vaultScope: finalVaultScope,
            autoGenerateSecrets: !userApiToken,
          },
          timeoutMs: 60000,
        });
        if (!syncRes?.ok) {
          throw new PluginError('CNB_SECRETS_SYNC_FAILED', syncRes?.message || t('仅同步网关口令失败。', 'Failed to sync API token only.'));
        }
        touchedSecretsRepo = Boolean(syncRes.result?.updated);
      } else {
        assertVaultImmutable('inherit', DEFAULT_VAULT_SCOPE);
        const syncRes = await cindy.node.request({
          method: 'cnb/sync_secrets_api_only',
          params: {
            secretsRepo,
            secretsFile,
            branch: secretsBranch,
            allowSlugs: [fullRepo],
            apiTokenOnly: true,
          },
          timeoutMs: 60000,
        });
        if (!syncRes?.ok) {
          throw new PluginError('CNB_SECRETS_SYNC_FAILED', syncRes?.message || t('仅同步网关口令失败。', 'Failed to sync API token only.'));
        }
        touchedSecretsRepo = Boolean(syncRes.result?.updated);
      }
    } else if (adoptionMode === 'inherit-global') {
      assertCnbSecretsInspected();
      if (wantIsolated) {
        throw new PluginError(
          'INHERIT_GLOBAL_CONFLICT',
          t(
            'inherit-global 模式不支持同时开启独立 Vault；请改用 adopt-isolated 或关闭独立 Vault。',
            'inherit-global mode cannot be combined with isolated Vault; use adopt-isolated or disable isolated Vault.',
          ),
        );
      }
      if (!secInsp?.exists || !secInsp?.hasApiToken) {
        throw new PluginError(
          'INHERIT_GLOBAL_MISMATCH',
          t(
            `远端 CNB 密钥文件 ${secretsRepo}/${secretsFile} 缺少有效的 CLOUDDIVE_API_TOKEN，无法沿用全局口令继承绑定（已中止，未修改远端）。`,
            `Remote CNB secrets '${secretsRepo}/${secretsFile}' does not contain a valid CLOUDDIVE_API_TOKEN; aborting inherit-global without writing remote secrets.`,
          ),
        );
      }
      if (secInsp.localGatewayTokenPresent !== true || secInsp.matchesLocalGatewayToken !== true) {
        throw new PluginError(
          'INHERIT_GLOBAL_MISMATCH',
          t(
            secInsp.localGatewayTokenPresent !== true
              ? '本机尚未保存全局网关口令同步副本（gateway_sync_token），无法核对远端密钥是否一致；已中止继承绑定（未修改远端），请改用 adopt-isolated 或先在设置页保存网关口令。'
              : `本机全局网关口令与远端 ${secretsRepo}/${secretsFile} 中的 CLOUDDIVE_API_TOKEN 不一致；已中止继承绑定（未修改远端），请改用 adopt-isolated 无损承接或 user-supplied-token。`,
            secInsp.localGatewayTokenPresent !== true
              ? 'Local gateway_sync_token is not saved, so global token match cannot be verified; aborting inherit-global without writing remote secrets.'
              : `Local global gateway token does not match remote CLOUDDIVE_API_TOKEN in '${secretsRepo}/${secretsFile}'; aborting inherit-global without writing remote secrets.`,
          ),
          {
            secretsRepo,
            secretsFile,
            localGatewayTokenPresent: Boolean(secInsp.localGatewayTokenPresent),
            matchesLocalGatewayToken: Boolean(secInsp.matchesLocalGatewayToken),
          },
        );
      }
      strategy = 'matched-global';
      finalVaultMode = 'inherit';
      finalVaultScope = DEFAULT_VAULT_SCOPE;
      finalProviderMode = 'host-safe-storage';
      assertVaultImmutable('inherit', DEFAULT_VAULT_SCOPE);
    } else if (adoptionMode === 'auto' && canMatchGlobal) {
      strategy = 'matched-global';
      finalVaultMode = 'inherit';
      finalVaultScope = DEFAULT_VAULT_SCOPE;
      finalProviderMode = 'host-safe-storage';
      assertVaultImmutable('inherit', DEFAULT_VAULT_SCOPE);
    } else if (adoptionMode === 'adopt-isolated' || (adoptionMode === 'auto' && secInsp?.exists && secInsp?.hasApiToken)) {
      assertCnbSecretsInspected();
      strategy = 'adopt-isolated';
      finalVaultMode = 'isolated';
      finalVaultScope = allocateUniqueIsolatedScope(cfg, rawScopeParam, profileId);
      finalProviderMode = vaultProviderMode;
      assertVaultImmutable('isolated', finalVaultScope);

      let adoptRes;
      if (wantIsolated) {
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
            secretsRepo,
            secretsFile,
            branch: secretsBranch,
            pluginVersion: PLUGIN_VERSION,
          },
          timeoutMs: 60000,
        });
      } else {
        // Global CNB token source -> dedicated cnb_git_token-only global adopt method
        adoptRes = await cindy.node.request({
          method: 'cnb/adopt_remote_secrets_to_scope_global',
          params: {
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
            secretsRepo,
            secretsFile,
            branch: secretsBranch,
            pluginVersion: PLUGIN_VERSION,
          },
          timeoutMs: 60000,
        });
      }
      if (!adoptRes?.ok || !adoptRes.result?.adopted) {
        throw new PluginError(
          adoptRes?.errorCode || 'CNB_ADOPT_SECRETS_FAILED',
          adoptRes?.message || t('从远端 CNB 密钥仓无损承接密钥失败。', 'Failed to adopt secrets from remote CNB secrets repo.'),
        );
      }
      apiTokenFingerprint = adoptRes.result.apiTokenFingerprint || apiTokenFingerprint;
      hasArchiveKey = Boolean(adoptRes.result.hasArchiveKey);
      touchedSecretsRepo = false;
    } else {
      // NEVER treat a CNB remote secrets inspect error (403/500/network) as "missing secrets" and overwrite remote gateway token!
      assertCnbSecretsInspected();
      if (adoptionMode !== 'auto') {
        throw new PluginError(
          'INVALID_ADOPTION_MODE',
          t(`不支持的密钥续接方式：${adoptionMode}`, `Unsupported secretAdoptionMode '${adoptionMode}'.`),
        );
      }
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
        method: selectCnbSyncMethod({
          vaultScope: finalVaultMode === 'isolated' ? finalVaultScope : '',
          apiTokenOnly: !allowArchiveInit,
        }),
        params: {
          secretsRepo,
          secretsFile,
          branch: secretsBranch,
          allowSlugs: [fullRepo],
          apiTokenOnly: !allowArchiveInit,
          ...(allowArchiveInit ? { allowArchiveKeyWrite: true } : {}),
          ...(finalVaultMode === 'isolated' ? { vaultScope: finalVaultScope, autoGenerateSecrets: true } : {}),
        },
        timeoutMs: 60000,
      });
      if (!syncRes?.ok) {
        throw new PluginError('CNB_SECRETS_SYNC_FAILED', syncRes?.message || t('同步 CNB 私有密钥仓失败。', 'Failed to sync CNB secrets repo.'));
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
      secretsFile,
      vaultMode: finalVaultMode,
      vaultScope: finalVaultScope,
      vaultProviderMode: finalProviderMode,
      ...(attachAiOverride ? { aiOverride: attachAiOverride } : {}),
      workdirBinding: String(params.workdirBinding || '').trim(),
      sessionBinding: String(params.sessionBinding || '').trim(),
      taskKindBinding: String(params.taskKindBinding || '').trim(),
    };

    let nextDefault = profileId;
    await mutateKvConfig((latestCfg) => {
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
    });
    bc?.postMessage({ type: 'settings-changed' });
    if (finalVaultMode === 'isolated') bc?.postMessage({ type: 'vault-scopes-changed', scope: finalVaultScope });

    return {
      ok: true,
      attached: true,
      backend: 'cnb',
      profileId,
      repo: fullRepo,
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
      ...(inspected.secretsInspectErrorCode ? { secretsInspectErrorCode: inspected.secretsInspectErrorCode } : {}),
      ...(inspected.secretsRepoTokenForbidden ? { secretsRepoTokenForbidden: true } : {}),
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
    const ghHostSec = !wantIsolated ? await readHostSavedSecrets() : null;
    const sRes = await cindy.node.request({
      method: selectGithubSyncMethod({
        vaultScope: wantIsolated ? finalVaultScope : '',
        apiTokenOnly: true,
        hasHostPat: Boolean(ghHostSec?.github_sync_pat),
      }),
      params: {
        repo: fullRepo,
        apiTokenOnly: true,
        ...(wantIsolated ? { vaultScope: finalVaultScope, autoGenerateSecrets: !userApiToken } : {}),
      },
      timeoutMs: 45000,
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
    ...(attachAiOverride ? { aiOverride: attachAiOverride } : {}),
    workdirBinding: String(params.workdirBinding || '').trim(),
    sessionBinding: String(params.sessionBinding || '').trim(),
    taskKindBinding: String(params.taskKindBinding || '').trim(),
  };

  let nextDefault = profileId;
  await mutateKvConfig((latestCfg) => {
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
  });
  bc?.postMessage({ type: 'settings-changed' });
  if (finalVaultMode === 'isolated') bc?.postMessage({ type: 'vault-scopes-changed', scope: finalVaultScope });

  const ghPendingManual = Boolean(secretsSync && (!secretsSync.synced || secretsSync.needsManualSecrets));
  return {
    ok: true,
    attached: true,
    backend: 'github',
    profileId,
    repo: fullRepo,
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
}

async function opDiscoverOwner(backend, { callId, vaultScope = '' } = {}) {
  const b = backend === 'github' ? 'github' : 'cnb';
  if (b === 'github') {
    const userRes = await githubApi('GET', '/user', { callId, vaultScope });
    if (userRes.status !== 200 || !userRes.data?.login) {
      throw new PluginError('GITHUB_AUTH_FAILED', t(`无法读取 GitHub 账号信息（HTTP ${userRes.status}）。请先登录 gh CLI 或保存备用 PAT。`, `Failed to query GitHub user (HTTP ${userRes.status}).`));
    }
    const login = String(userRes.data.login).trim();
    if (!vaultScope && login) {
      cachedGithubLogin = login;
      cachedGithubLoginAt = Date.now();
    }
    const owners = [login];
    try {
      const orgsRes = await githubApi('GET', '/user/orgs?per_page=30', { callId, vaultScope });
      if (orgsRes.status === 200 && Array.isArray(orgsRes.data)) {
        for (const o of orgsRes.data) {
          const l = String(o?.login || '').trim();
          if (l && !owners.includes(l)) owners.push(l);
        }
      }
    } catch {}
    return { ok: true, backend: 'github', suggestedOwner: login, login, owners };
  }

  const owners = [];
  let groupsError = '';
  try {
    const gRes = await cnbApi('GET', '/user/groups?page=1&page_size=50', { callId, vaultScope });
    if (gRes.status === 200) {
      const arr = Array.isArray(gRes.data) ? gRes.data : Array.isArray(gRes.data?.list) ? gRes.data.list : Array.isArray(gRes.data?.data) ? gRes.data.data : [];
      for (const g of arr) {
        const slug = String(g?.full_path || g?.path || g?.name || '').trim().replace(/^\/+|\/+$/g, '');
        if (slug && !owners.includes(slug)) owners.push(slug);
      }
    } else {
      groupsError = `HTTP ${gRes.status}`;
    }
  } catch (err) {
    groupsError = err instanceof Error ? err.message : String(err);
  }
  const ownersUnknown = Boolean(groupsError);
  return {
    ok: true,
    backend: 'cnb',
    suggestedOwner: owners[0] || '',
    owners,
    ownersUnknown,
    ...(groupsError ? { ownersError: groupsError } : {}),
    needsOrgCreation: !ownersUnknown && owners.length === 0,
    ...(groupsError && owners.length === 0 ? { note: groupsError } : {}),
  };
}

async function probeCnbPrivateRepo(repoSlug, { callId, vaultScope = '', ephemeralToken = '' } = {}) {
  const clean = normalizeRepoSlug(repoSlug);
  const getRes = await cnbApi('GET', `/${encodeSlugPath(clean)}`, { callId, vaultScope, ephemeralToken });
  if (isCnbSecretRepoTokenForbidden(getRes.status, getRes.data)) {
    throw new PluginError(
      'CNB_SECRET_REPO_TOKEN_FORBIDDEN',
      t(
        `CNB 仓库 ${clean} 属于 Secret 密钥仓（HTTP ${getRes.status}${getRes.data?.errcode !== undefined ? `, errcode=${getRes.data.errcode}` : ''}），CNB 禁止通过访问令牌读取或推送 Secret 仓。`,
        `CNB repo '${clean}' is a Secret repository (HTTP ${getRes.status}) that forbids token access.`,
      ),
      { repo: clean, status: getRes.status, errcode: getRes.data?.errcode },
    );
  }
  if (getRes.status === 200) {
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

async function probeGithubPrivateRepo(repoSlug, { callId, vaultScope = '', ephemeralToken = '' } = {}) {
  const clean = normalizeRepoSlug(repoSlug);
  const [ownerQ, nameQ] = splitGithubRepo(clean);
  const getRes = await githubApi('GET', `/repos/${ownerQ}/${nameQ}`, { callId, vaultScope, ephemeralToken });
  if (getRes.status === 200) {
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
async function verifyCreatedPrivateRepoIdentity({ backend, fullRepo, createRes, probeFn, apiOpts = {} }) {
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
  // Real api.cnb.cool returns 201 Created with an empty response body: verify via read-only GET + empty branches check!
  if (backend === 'cnb' && !createRes.truncated && typeof createRes.rawBody === 'string' && createRes.rawBody === '') {
    let readback = null;
    try {
      readback = await probeFn(clean);
      if (!readback?.exists) {
        await sleep(500);
        readback = await probeFn(clean);
      }
    } catch (err) {
      throw new PluginError(
        'REPO_IDENTITY_MISMATCH',
        t(
          `安全拦截：新建 CNB 仓库 ${clean} 空体 201 回查失败（${err instanceof Error ? err.message : String(err)}）。`,
          `SECURITY REFUSAL: Read-only verification failed after CNB empty-body 201 for '${clean}': ${err instanceof Error ? err.message : String(err)}`,
        ),
        { cause: err?.code },
      );
    }
    const rbSlug = String(readback?.returnedSlug || '').trim();
    const rbId = String(readback?.repoStableId || '').trim();
    if (!readback?.exists || readback.visibility !== 'Private' || !rbSlug || rbSlug.toLowerCase() !== clean.toLowerCase() || !rbId) {
      throw new PluginError(
        'REPO_IDENTITY_MISMATCH',
        t(
          `安全拦截：新建 CNB 仓库 ${clean} 空体 201 回查未确认私有身份（slug=${rbSlug || '<missing>'}, id=${rbId || '<missing>'}, visibility=${readback?.visibility || '<missing>'}）。`,
          `SECURITY REFUSAL: CNB empty-body 201 readback for '${clean}' failed private identity check.`,
        ),
      );
    }
    const brList = await inspectBranchesList({ backend: 'cnb', fullRepo: clean, apiOpts });
    if (!brList.trusted || brList.names.length !== 0) {
      throw new PluginError(
        'REPO_IDENTITY_MISMATCH',
        t(
          `安全拦截：新建 CNB 仓库 ${clean} 空体 201 分支核验非空或不可信（trusted=${brList.trusted}, branches=${brList.names.length}），拒绝授予归档写权限。`,
          `SECURITY REFUSAL: CNB empty-body 201 repo '${clean}' is not confirmed empty (trusted=${brList.trusted}, branches=${brList.names.length}).`,
        ),
      );
    }
    return {
      repo: clean,
      created: true,
      status: 201,
      visibility: 'Private',
      defaultBranch: '',
      repoStableId: rbId,
      returnedSlug: rbSlug,
      repoMeta: readback.repoMeta,
    };
  }
  if (backend === 'github') {
    if (typeof createRes.data?.private !== 'boolean') {
      throw new PluginError('REPO_VISIBILITY_UNKNOWN', t(`安全拦截：新建仓库 ${clean} 未返回明确 private 可见性。`, `SECURITY REFUSAL: Created repo ${clean} did not return explicit private visibility.`));
    }
    if (createRes.data.private !== true) {
      throw new PluginError('PUBLIC_REPO_REFUSED', t(`安全拦截：新建仓库 ${clean} 未确认为私有。`, `SECURITY REFUSAL: Created repo ${clean} did not confirm private=true.`));
    }
  } else {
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
    apiOpts: { callId, vaultScope, ephemeralToken },
  });
}

async function ensureCnbPrivateRepoExists(repoSlug, description, { callId, vaultScope = '', ephemeralToken = '' } = {}) {
  const probe = await probeCnbPrivateRepo(repoSlug, { callId, vaultScope, ephemeralToken });
  if (probe.exists) {
    return { repo: probe.repo, created: false, visibility: 'Private', defaultBranch: probe.defaultBranch };
  }
  return createCnbPrivateRepo(repoSlug, description, { callId, vaultScope, ephemeralToken });
}

async function opInitRepo(cfg, params = {}, { callId } = {}) {
  const backend = params.backend === 'github' ? 'github' : 'cnb';
  const ownerRaw = String(params.owner || '').trim().replace(/^\/+|\/+$/g, '');
  const repoNameRaw = String(params.repoName || '').trim().replace(/^\/+|\/+$/g, '') || (!params.repo && ownerRaw ? formatLocalTimestampRepoName() : '');
  const fullRepo = params.repo ? normalizeRepoSlug(params.repo) : normalizeRepoSlug(`${ownerRaw}/${repoNameRaw}`);
  const lastSlash = fullRepo.lastIndexOf('/');
  const owner = fullRepo.slice(0, lastSlash);
  const repoLeaf = fullRepo.slice(lastSlash + 1);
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
  const isIsolated = params.vaultMode === 'isolated' || params.isolateVault === true;
  const vaultMode = isIsolated ? 'isolated' : 'inherit';
  const vaultScope = isIsolated
    ? validateIsolatedVaultScope(params.vaultScope || deriveVaultScopeSlug(profileId))
    : DEFAULT_VAULT_SCOPE;
  const vaultProviderMode = isIsolated
    ? (params.vaultProviderMode === 'local-http' ? 'local-http' : 'file-encrypted')
    : 'host-safe-storage';

  const existingProfile = (Array.isArray(cfg.profiles) ? cfg.profiles : []).find((p) => p.id === profileId);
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
  const useHostCnbTokenForIsolated = Boolean(isIsolated && backend === 'cnb' && !scopedToken && params.useHostCnbTokenForIsolated === true);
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
  const myActiveOpRecord = { status: 'running', initOpId: '', generation: 0, leaseToken: '' };
  if (isIsolated) activeInitOps.set(vaultScope, myActiveOpRecord);

  let isolatedScopeReady = false;
  let createdIsolatedScopeInThisCall = false;
  let remoteSideEffectOccurred = false;
  let remoteSecretsAttempted = false;
  let externalSecretsWritten = false;
  let initOpId = '';
  let initGeneration = 0;
  let initLeaseToken = '';
  let initLeaseActive = false;
  let activeJournal = null;
  let keepDrainingOnExit = false;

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

  const runTrackedKvCommit = async (mutatorFn) => {
    if (!isIsolated || !initOpId || !initLeaseToken) {
      return mutateKvConfig(mutatorFn);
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
      return await mutateKvConfig(mutatorFn);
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
    const steps = journalDoc.steps || {};
    bc?.postMessage({ type: 'settings-changed' });
    return {
      ok: true,
      alreadyCompletedSameOp: true,
      backend,
      profileId,
      repo: fullRepo,
      branch: committedProf.branch || journalDoc.targetBranch || DEFAULT_BRANCH,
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
    if (isIsolated && cindy.node && typeof cindy.node.request === 'function') {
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
      // Short-circuit BEFORE any remote preflight/patchJournal when mark_scope_ready already committed on disk!
      if (inspectedScope?.exists && inspectedScope.initState === 'ready') {
        const completedShort = await tryAlreadyCompletedSameOpShortCircuit(inspectedScope.initState, inspectedScope.journal);
        if (completedShort) return completedShort;
      }
      // Tokenless isolated init: ONLY allowed when reading an existing same-target bound scope that already has the platform token
      // (or internal zero-profile CNB single-token bootstrap via cnb/sync_secrets action='prepare_isolated_new')!
      if (!scopedToken && !useHostCnbTokenForIsolated) {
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

    const isPendingResume = Boolean(isIsolated && inspectedScope?.exists && inspectedScope.initState === 'pending');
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
      if (!isIsolated || isolatedScopeReady) return { created: false, resumed: false, initState: activeJournal?.initState || '', journal: activeJournal };
      const initialSecrets = {};
      if (scopedToken) {
        initialSecrets[backend === 'github' ? 'github_token' : 'cnb_token'] = scopedToken;
      }
      const sharedInitParams = {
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
        pluginVersion: PLUGIN_VERSION,
      };
      const initVaultRes = useHostCnbTokenForIsolated
        ? await cindy.node.request({
            method: 'cnb/prepare_isolated_new',
            params: { ...sharedInitParams },
            timeoutMs: 25000,
          })
        : await cindy.node.request({
            method: 'vault/init_scope',
            params: {
              ...sharedInitParams,
              ...(Object.keys(initialSecrets).length > 0 ? { initialSecrets } : {}),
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

    // Preflight API options: use ephemeralToken when isolated+token so remote failures leave ZERO local files;
    // for zero-profile CNB single-token bootstrap, preflight uses Host cnb_token before provisioning the new isolated scope!
    const preflightApiOpts = isIsolated && scopedToken
      ? { callId, ephemeralToken: scopedToken }
      : (useHostCnbTokenForIsolated ? { callId } : { callId, vaultScope: effectiveScope });

    if (backend === 'cnb') {
      const hasExplicitSecretsRepo = Boolean(String(params.secretsRepo || '').trim());
      let secretsRepo = normalizeRepoSlug(hasExplicitSecretsRepo ? params.secretsRepo : `${owner}/secrets`);
      if (secretsRepo.toLowerCase() === fullRepo.toLowerCase()) {
        throw new PluginError(
          'INVALID_SECRETS_REPO',
          t(`安全拦截：CNB 密钥仓不能与运行仓 ${fullRepo} 相同。`, `SECURITY REFUSAL: CNB secrets repo cannot equal runner repo '${fullRepo}'.`),
          { repo: fullRepo, secretsRepo },
        );
      }
      const explicitFile = String(params.secretsFile || '').trim();
      const secretsFile = validateCnbSecretsFileName(explicitFile || deriveCnbSecretsFilename(profileId));
      const secretsBranch = 'main';
      let secretsFileUrl = `https://cnb.cool/${secretsRepo}/-/blob/${secretsBranch}/${secretsFile}`;

      // 1. Unified remote preflight BEFORE creating local isolated Vault
      const runnerProbe = await probeCnbPrivateRepo(fullRepo, preflightApiOpts);
      let resolvedBranch = explicitBranch || DEFAULT_BRANCH;
      let emptyRepoConfirmed = !runnerProbe.exists;
      let repoStableId = runnerProbe.repoStableId || '';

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
      }
      let secretsProbe;
      try {
        secretsProbe = await probeCnbPrivateRepo(secretsRepo, preflightApiOpts);
      } catch (err) {
        if (!hasExplicitSecretsRepo && err instanceof PluginError && err.code === 'CNB_SECRET_REPO_TOKEN_FORBIDDEN') {
          secretsRepo = normalizeRepoSlug(`${owner}/clouddive-secrets`);
          if (secretsRepo.toLowerCase() === fullRepo.toLowerCase()) {
            throw new PluginError(
              'INVALID_SECRETS_REPO',
              t(`安全拦截：自动回退的 CNB 密钥仓不能与运行仓 ${fullRepo} 相同。`, `SECURITY REFUSAL: Fallback secrets repo cannot equal runner repo '${fullRepo}'.`),
              { repo: fullRepo, secretsRepo },
            );
          }
          secretsFileUrl = `https://cnb.cool/${secretsRepo}/-/blob/${secretsBranch}/${secretsFile}`;
          secretsProbe = await probeCnbPrivateRepo(secretsRepo, preflightApiOpts);
        } else {
          throw err;
        }
      }

      const willCreateRunnerRepo = !runnerProbe.exists;

      // 2. Provision or resume isolated Vault scope + operation journal
      // NEVER treat willCreateRunnerRepo as already created, and NEVER allow existing repos to overwrite CLOUDDIVE_ARCHIVE_KEY!
      const scopeInit = await ensureIsolatedScopeReady({
        repoStableId,
        repoExistsNow: runnerProbe.exists,
        runnerRepoCreateState: willCreateRunnerRepo ? 'pending_create' : 'not_needed',
        remoteSideEffectOccurred: false,
        createdRunnerRepo: false,
        allowArchiveKeyInit: false,
        targetBranch: resolvedBranch,
        emptyRepoConfirmed,
        secretsRepo,
        secretsBranch,
        secretsFile,
      });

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

      // Journal's createdRunnerRepo / allowArchiveKeyInit / emptyRepoConfirmed are authoritative across resumes;
      // existing repos NEVER allow archive key overwrite via params.force / params.allowArchiveKeyInit!
      let effectiveCreatedRunnerRepo = activeJournal ? Boolean(activeJournal.createdRunnerRepo) : false;
      let effectiveAllowArchiveKeyInit = activeJournal
        ? Boolean(activeJournal.createdRunnerRepo && activeJournal.allowArchiveKeyInit)
        : false;
      let effectiveEmptyRepoConfirmed = activeJournal ? Boolean(activeJournal.emptyRepoConfirmed) : emptyRepoConfirmed;

      if (!runnerProbe.exists) {
        // Persist attempted_unknown + remoteSideEffectOccurred BEFORE sending create request!
        remoteSideEffectOccurred = true;
        if (isIsolated) {
          await patchJournal({
            runnerRepoCreateState: 'attempted_unknown',
            remoteSideEffectOccurred: true,
            createdRunnerRepo: false,
            allowArchiveKeyInit: false,
          });
        }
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

      const secretsRepoRes = secretsProbe.exists
        ? { repo: secretsProbe.repo, created: false, visibility: 'Private' }
        : await createCnbPrivateRepo(secretsRepo, 'CloudDive private secrets repository', {
            callId,
            vaultScope: effectiveScope,
            initLease: isIsolated ? getLeaseFields() : null,
          });
      if (isIsolated && !activeJournal?.steps?.secretsRepo) {
        await patchJournal({ steps: { secretsRepo: true } });
      }

      // 3. GPT Fix 2 Fixed First-Sync Sequence:
      //    (a) vault/prepare_init_secrets writes & verifies local keys + marks remoteSecretsAttempted: true
      //    (b) read-only remote reconciliation if resuming from unknown/attempted state (strictly checks gateway token, archive key, AND repoAllowed!)
      //    (c) cnb/sync_secrets with autoGenerateSecrets: false!
      const protectExistingArchiveKey = !effectiveAllowArchiveKeyInit;
      let syncResult = { synced: true, touchedArchiveKey: effectiveAllowArchiveKeyInit };
      if (!activeJournal?.steps?.secretsSynced) {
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
            timeoutMs: 25000,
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
              vaultScope: effectiveScope,
            },
            timeoutMs: 35000,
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
              await patchJournal({ remoteSecretsSyncUnknown: false, steps: { secretsSynced: true } });
            }
          }
        }

        if (!alreadySyncedRemotely) {
          if (isIsolated) {
            await patchJournal({ remoteSecretsSyncUnknown: true });
          }
          const syncRes = await cindy.node.request({
            method: selectCnbSyncMethod({
              vaultScope: effectiveScope,
              apiTokenOnly: protectExistingArchiveKey,
            }),
            params: {
              secretsRepo,
              secretsFile,
              branch: secretsBranch,
              allowSlugs: [fullRepo],
              apiTokenOnly: protectExistingArchiveKey,
              ...(!protectExistingArchiveKey ? { allowArchiveKeyWrite: true } : {}),
              ...(effectiveScope ? { vaultScope: effectiveScope, autoGenerateSecrets: false, ...getLeaseFields() } : {}),
            },
            timeoutMs: 60000,
          });
          if (!syncRes?.ok) {
            throw new PluginError(
              syncRes?.errorCode || 'CNB_SECRETS_SYNC_FAILED',
              syncRes?.message || t('同步 CNB 私有密钥仓失败。', 'Failed to sync CNB private secrets repository.'),
            );
          }
          syncResult = syncRes.result || syncResult;
          if (isIsolated) {
            await patchJournal({ remoteSecretsSyncUnknown: false, steps: { secretsSynced: true } });
          }
        }
      }

      // 4. Bootstrap .cnb.yml, .cnb/web_trigger.yml, .cnb/api_trigger.yml (with explicit allowCreateBranch!)
      let bootstrapFiles = [];
      if (!activeJournal?.steps?.bootstrapped) {
        const allowCreateBranch = Boolean(effectiveCreatedRunnerRepo || effectiveEmptyRepoConfirmed);
        const bootRes = await cindy.node.request({
          method: effectiveScope ? 'cnb/bootstrap_repo_scoped' : 'cnb/bootstrap_repo',
          params: {
            repo: fullRepo,
            branch: resolvedBranch,
            allowCreateBranch,
            secretsFileUrl,
            cpus,
            resolution,
            port: DEFAULT_PORT,
            stateTag: DEFAULT_STATE_TAG,
            image: DEFAULT_CNB_IMAGE,
            ...(effectiveScope ? { vaultScope: effectiveScope, ...getLeaseFields() } : {}),
          },
          timeoutMs: 60000,
        });
        if (!bootRes?.ok) {
          throw new PluginError(
            bootRes?.errorCode || 'CNB_BOOTSTRAP_FAILED',
            bootRes?.message || t('写入 CNB 私有仓启动模板失败。', 'Failed to bootstrap CNB runner repository files.'),
          );
        }
        bootstrapFiles = bootRes.result?.written || [];
        if (isIsolated) {
          await patchJournal({ steps: { bootstrapped: true } });
        }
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
        secretsFile,
        vaultMode,
        vaultScope,
        vaultProviderMode,
        ...(initOpId ? { initOpId } : {}),
        ...(validatedAiOverride ? { aiOverride: validatedAiOverride } : {}),
        workdirBinding: String(params.workdirBinding || '').trim(),
        sessionBinding: String(params.sessionBinding || '').trim(),
        taskKindBinding: String(params.taskKindBinding || '').trim(),
      };
      let nextDefault = profileId;
      await runTrackedKvCommit((latestCfg) => {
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
        branch: resolvedBranch,
        repoCreated: effectiveCreatedRunnerRepo,
        secretsRepo,
        secretsRepoCreated: secretsRepoRes.created,
        secretsFile,
        secretsFileUrl,
        secretsSynced: Boolean(syncResult?.synced !== false),
        touchedArchiveKey: !protectExistingArchiveKey && syncResult?.touchedArchiveKey !== false,
        bootstrapFiles,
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
    const [ownerQ, nameQ] = splitGithubRepo(fullRepo);
    const contentPath = `/repos/${ownerQ}/${nameQ}/contents/.devcontainer/devcontainer.json`;
    let actualBranch = explicitBranch || DEFAULT_BRANCH;
    let emptyRepoConfirmed = false;
    let repoStableId = '';
    let ghAuthLogin = '';
    let preflightDcCheck = null;

    const checkRes = await githubApi('GET', `/repos/${ownerQ}/${nameQ}`, preflightApiOpts);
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
      emptyRepoConfirmed = true;
    } else {
      throw new PluginError('GITHUB_API_ERROR', t(`检查 GitHub 仓库 ${fullRepo} 失败（HTTP ${checkRes.status}）。`, `Failed to inspect GitHub repo ${fullRepo} (HTTP ${checkRes.status}).`));
    }

    const willCreateGhRepo = checkRes.status === 404;

    // Provision or resume isolated Vault scope + journal (NEVER treat willCreateGhRepo as already created,
    // and NEVER allow existing repos to overwrite CLOUDDIVE_ARCHIVE_KEY!)
    const scopeInit = await ensureIsolatedScopeReady({
      repoStableId,
      repoExistsNow: !willCreateGhRepo,
      runnerRepoCreateState: willCreateGhRepo ? 'pending_create' : 'not_needed',
      remoteSideEffectOccurred: false,
      createdRunnerRepo: false,
      allowArchiveKeyInit: false,
      targetBranch: actualBranch,
      emptyRepoConfirmed,
      secretsRepo: '',
      secretsBranch: '',
      secretsFile: '',
    });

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
    let effectiveGhAllowArchive = activeJournal
      ? Boolean(activeJournal.createdRunnerRepo && activeJournal.allowArchiveKeyInit)
      : false;

    if (checkRes.status === 404) {
      remoteSideEffectOccurred = true;
      if (isIsolated) {
        await patchJournal({
          runnerRepoCreateState: 'attempted_unknown',
          remoteSideEffectOccurred: true,
          createdRunnerRepo: false,
          allowArchiveKeyInit: false,
        });
      }
      const createPath = ghAuthLogin.toLowerCase() === owner.toLowerCase() ? '/user/repos' : `/orgs/${ownerQ}/repos`;
      const cRes = await githubApi('POST', createPath, {
        body: {
          name: repoLeaf,
          private: true,
          auto_init: true,
          description: `CloudDive isolated private desktop (${profileId})`,
        },
        callId,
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
      effectiveGhAllowArchive = true;
      actualBranch = String(verifiedGh.defaultBranch || actualBranch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH;
      repoStableId = verifiedGh.repoStableId || repoStableId;
      await patchJournal({
        runnerRepoCreateState: 'confirmed_created',
        remoteSideEffectOccurred: true,
        createdRunnerRepo: true,
        allowArchiveKeyInit: true,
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

    // Write or update .devcontainer/devcontainer.json via GitHub Contents API (skip if already bootstrapped in journal)
    let devcontainerWritten = Boolean(activeJournal?.steps?.bootstrapped);
    if (!activeJournal?.steps?.bootstrapped) {
      const dcCheck = preflightDcCheck || (await githubApi('GET', `${contentPath}?ref=${encodeURIComponent(actualBranch)}`, { callId, vaultScope: effectiveScope }));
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
          const pRes = await githubApi('PUT', contentPath, {
            body: putPayload,
            callId,
            vaultScope: effectiveScope,
            initLease: isIsolated ? getLeaseFields() : null,
          });
          lastStatus = pRes.status;
          if ([200, 201].includes(pRes.status)) {
            devcontainerWritten = true;
            break;
          }
          if (i + 1 < attempts && [404, 409, 422].includes(pRes.status)) {
            await sleep(800);
          }
        }
        if (!devcontainerWritten) {
          throw new PluginError('DEVCONTAINER_WRITE_FAILED', t(`写入 .devcontainer/devcontainer.json 失败（HTTP ${lastStatus}）。`, `Failed to write .devcontainer/devcontainer.json (HTTP ${lastStatus}).`));
        }
      } else if (dcCheck.status === 200) {
        // Never overwrite an existing .devcontainer/devcontainer.json on an existing repository!
        devcontainerWritten = false;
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
      if (isIsolated) {
        await patchJournal({ steps: { bootstrapped: true } });
      }
    }

    // GPT Fix 2 Fixed First-Sync Sequence for GitHub Codespaces Secrets + strict manual_sync_required vs retryable_sync_failed split!
    const protectGhExistingArchiveKey = !effectiveGhAllowArchive;
    let secretsSync = {
      synced: Boolean(activeJournal?.steps?.secretsSynced),
      status: activeJournal?.steps?.secretsManualRequired ? 'manual_sync_required' : 'synced',
      needsManualSecrets: Boolean(activeJournal?.steps?.secretsManualRequired),
      touchedArchiveKey: effectiveGhAllowArchive,
      secretsUrl: `https://github.com/${fullRepo}/settings/secrets/codespaces`,
      reason: '',
    };

    if (!activeJournal?.steps?.secretsSynced && !activeJournal?.steps?.secretsManualRequired) {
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
          timeoutMs: 25000,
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

      const ghSecReady = !isIsolated ? await readSecretsReadiness() : null;
      const missingLocalGhSecrets = Boolean(
        !isIsolated &&
          ghSecReady?.available &&
          (!ghSecReady.secrets.gateway_sync_token || (!protectGhExistingArchiveKey && !ghSecReady.secrets.archive_key)),
      );

      if (missingLocalGhSecrets) {
        secretsSync = {
          synced: false,
          status: 'manual_sync_required',
          needsManualSecrets: true,
          touchedArchiveKey: false,
          secretsUrl: `https://github.com/${fullRepo}/settings/secrets/codespaces`,
          reason: t(
            '本机尚未配齐网关口令（gateway_sync_token）或存档密钥（archive_key），已先保存档案防止孤儿仓；请在设置页补齐密钥并同步至 GitHub Codespaces Secrets 后再开机。',
            'Local gateway_sync_token or archive_key is not configured yet. Profile saved without leaving an orphan repo; configure keys in Settings and sync to GitHub Codespaces Secrets before booting.',
          ),
        };
      } else {
        if (isIsolated) {
          await patchJournal({ remoteSecretsSyncUnknown: true });
        }
        const sRes = await cindy.node.request({
          method: selectGithubSyncMethod({
            vaultScope: effectiveScope,
            apiTokenOnly: protectGhExistingArchiveKey,
            hasHostPat: Boolean(ghSecReady?.secrets?.github_sync_pat),
          }),
          params: {
            repo: fullRepo,
            apiTokenOnly: protectGhExistingArchiveKey,
            ...(!protectGhExistingArchiveKey ? { allowArchiveKeyWrite: true } : {}),
            ...(effectiveScope ? { vaultScope: effectiveScope, autoGenerateSecrets: false, ...getLeaseFields() } : {}),
          },
          timeoutMs: 45000,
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
            if (secretsSync.status === 'manual_sync_required' || (!secretsSync.synced && secretsSync.needsManualSecrets)) {
              await patchJournal({ remoteSecretsSyncUnknown: false, steps: { secretsManualRequired: true } });
            } else {
              await patchJournal({ remoteSecretsSyncUnknown: false, steps: { secretsSynced: true } });
            }
          }
        } else if (sRes?.errorCode === 'GH_NOT_INSTALLED') {
          secretsSync = {
            synced: false,
            status: 'manual_sync_required',
            needsManualSecrets: true,
            touchedArchiveKey: false,
            secretsUrl: `https://github.com/${fullRepo}/settings/secrets/codespaces`,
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

    const ghPendingManual = !secretsSync.synced || Boolean(secretsSync.needsManualSecrets);
    const pendingSecretsSync = ghPendingManual
      ? { required: true, secretsUrl: secretsSync.secretsUrl || `https://github.com/${fullRepo}/settings/secrets/codespaces` }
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
      pendingSecretsSync,
      ...(initOpId ? { initOpId } : {}),
      ...(validatedAiOverride ? { aiOverride: validatedAiOverride } : {}),
      workdirBinding: String(params.workdirBinding || '').trim(),
      sessionBinding: String(params.sessionBinding || '').trim(),
      taskKindBinding: String(params.taskKindBinding || '').trim(),
    };
    let nextDefault = profileId;
    await runTrackedKvCommit((latestCfg) => {
      const latestPrev = (Array.isArray(latestCfg.profiles) ? latestCfg.profiles : []).find((p) => p.id === profileId);
      assertInitProfileRepoNotConflicting(latestPrev);
      if (isIsolated) assertVaultScopeNotInUse(latestCfg, vaultScope, profileId);
      const nextProfiles = Array.isArray(latestCfg.profiles) ? [...latestCfg.profiles] : [];
      const idx = nextProfiles.findIndex((p) => p.id === profileId);
      const mergedEntry = sanitizeProfileForKv(idx >= 0 ? { ...nextProfiles[idx], ...entry } : entry);
      if (idx >= 0) nextProfiles[idx] = mergedEntry;
      else nextProfiles.push(mergedEntry);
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
      branch: actualBranch,
      repoCreated: effectiveGhCreated,
      devcontainerWritten,
      secretsSynced: Boolean(secretsSync.synced),
      needsManualSecrets: ghPendingManual,
      secretsStatus: ghPendingManual ? 'pending_manual_sync' : (secretsSync.synced ? 'synced' : 'unverified'),
      ...(pendingSecretsSync ? { pendingSecretsSync } : {}),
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

async function opUpdateSpec(cfg, args = {}, { callId, sessionCtx } = {}) {
  const target = resolveTargetProfile(cfg, args, sessionCtx);
  const vaultScope = getIsolatedVaultScope(target);
  const hasCpus = args.cpus !== undefined && args.cpus !== null && args.cpus !== '';
  const hasRes = args.resolution !== undefined && args.resolution !== null && String(args.resolution).trim() !== '';
  const hasMachine = args.machine !== undefined;
  const hasFpsMode = args.fpsMode !== undefined && args.fpsMode !== null && String(args.fpsMode).trim() !== '';

  const nextCpus = hasCpus ? normalizeCpus(args.cpus, target.cpus) : target.cpus;
  const nextRes = hasRes ? normalizeResolution(args.resolution) : target.resolutionSpec;
  const nextMachineExplicit = hasMachine ? String(args.machine || '').trim() : target.machineExplicit;
  const curProfObj = (cfg.profiles || []).find((p) => p.id === target.id);
  const nextFpsMode = hasFpsMode ? normalizeFpsModePlugin(args.fpsMode) : normalizeFpsModePlugin(curProfObj?.fpsMode);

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
      ...(hasFpsMode ? { fpsMode: nextFpsMode } : {}),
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
  let liveResized = false;
  let liveResolution = '';
  let mappedMachine = '';

  if (target.backend === 'cnb') {
    if (hasCpus || hasRes) {
      const patchRes = await cindy.node.request({
        method: vaultScope ? 'cnb/patch_spec_scoped' : 'cnb/patch_spec',
        params: {
          repo: target.repo,
          branch: target.branch,
          ...(hasCpus ? { cpus: nextCpus } : {}),
          ...(hasRes ? { resolution: nextRes } : {}),
          ...(vaultScope ? { vaultScope } : {}),
        },
        timeoutMs: 60000,
      });
      if (!patchRes?.ok) {
        throw new PluginError('CNB_PATCH_SPEC_FAILED', patchRes?.message || t('更新 .cnb.yml 规格失败。', 'Failed to patch .cnb.yml spec.'));
      }
      repoFileUpdated = Boolean(patchRes.result?.updated);
      repoChanges = Array.isArray(patchRes.result?.changes) ? patchRes.result.changes : [];
    }
  } else {
    mappedMachine = nextMachineExplicit || (await resolveGithubMachineForCpus(target.repo, nextCpus, { location: target.location, callId, vaultScope })).machine;
    if (hasRes) {
      try {
        const dcRes = await updateGithubDevcontainerResolution(target.repo, target.branch, nextRes, { callId, vaultScope });
        repoFileUpdated = Boolean(dcRes.updated);
        if (repoFileUpdated) repoChanges.push('resolution');
      } catch (err) {
        repoNote = err instanceof Error ? err.message : String(err);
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

  // If currently running and fpsMode changed, live-switch FPS immediately without container restart!
  let liveFpsSwitched = false;
  let liveFps = resolveEffectiveFpsPlugin(nextFpsMode, active?.cpus || nextCpus, liveResolution || nextRes);
  if (active && active.baseUrl && hasFpsMode) {
    try {
      const fpsRes = await gatewayApi(active.baseUrl, 'POST', '/fps', {
        body: { fpsMode: nextFpsMode },
        timeoutMs: 10000,
        callId,
        vaultScope,
      });
      if (fpsRes.status === 200 && fpsRes.data?.ok) {
        liveFpsSwitched = true;
        if (Number(fpsRes.data.fps) > 0) liveFps = Number(fpsRes.data.fps);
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
    fpsMode: nextFpsMode,
    fps: liveFps,
    autoFps: computeAdaptiveFpsPlugin(nextCpus, liveResolution || nextRes),
    liveFpsSwitched,
    ...(mappedMachine ? { mappedMachine } : {}),
    repoFileUpdated,
    repoChanges,
    ...(repoNote ? { repoNote } : {}),
    liveResized,
    ...(liveResolution ? { liveResolution } : {}),
    running: Boolean(active),
    restartRequired,
    ...(active ? { runningWorkspace: { sn: active.sn, baseUrl: active.baseUrl } } : {}),
  };
}

// ---------------------------------------------------------------------------
// Real-Time Boot Progress & Log Buffer (in-memory, redacted, 0 extra permissions)
// ---------------------------------------------------------------------------

const MAX_BOOT_LOG_ENTRIES = 60;
const bootLogBuffers = new Map();
let lastBootLogProfileId = '';

function sanitizeBootLogLine(raw) {
  let s = String(raw || '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  s = s
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1[REDACTED]')
    .replace(/((?:CLOUDDIVE_API_TOKEN|CLOUDDIVE_ARCHIVE_KEY|CNB_TOKEN|GITHUB_TOKEN|api[_-]?token|token|ticket)\s*[=:]\s*)[^\s&"';,]{4,}/gi, '$1[REDACTED]')
    .replace(/([?&](?:ticket|token)=)[^&#\s]+/gi, '$1[REDACTED]');
  return s.slice(0, 240);
}

function buildTrustedCnbBuildLogUrl(repo, sn, rawUrl = '') {
  const candidate = String(rawUrl || '').trim();
  if (candidate && candidate.startsWith('https://cnb.cool/') && !/[\s\x00-\x1f\x7f#?%\\]/.test(candidate) && !candidate.includes('..')) {
    return candidate;
  }
  const cleanRepo = String(repo || '').trim().replace(/^\/+|\/+$/g, '');
  const cleanSn = String(sn || '').trim();
  if (isSafeUrlPathSegments(cleanRepo, { minSegments: 2 }) && /^[A-Za-z0-9._-]{1,128}$/.test(cleanSn)) {
    return `https://cnb.cool/${cleanRepo}/-/build/logs/${cleanSn}`;
  }
  return '';
}

function extractCnbBuildStageInfo(data) {
  const status = String(data?.status || '').trim();
  const pipelines = data?.pipelinesStatus;
  let stageName = '';
  let stageStatus = '';
  let pipelineId = '';
  let stageId = '';
  let hasFailedPipeline = false;
  const inspectStages = (pId, stages) => {
    const arr = Array.isArray(stages) ? stages : (stages && typeof stages === 'object' ? Object.values(stages) : []);
    for (const st of arr) {
      if (!st || typeof st !== 'object') continue;
      const stState = String(st.status || st.state || '').trim().toLowerCase();
      const stName = String(st.name || st.id || '').trim();
      const stId = String(st.id || '').trim();
      if (['error', 'failed', 'cancel'].includes(stState)) {
        stageName = stName;
        stageStatus = stState;
        pipelineId = pId;
        stageId = stId;
        return true;
      }
      if (!stageName && ['running', 'pending', 'building', 'in_progress'].includes(stState)) {
        stageName = stName;
        stageStatus = stState;
        pipelineId = pId;
        stageId = stId;
      }
    }
    return false;
  };
  if (pipelines && typeof pipelines === 'object') {
    const entries = Array.isArray(pipelines) ? pipelines.map((p, idx) => [String(p?.id || idx), p]) : Object.entries(pipelines);
    for (const [pKey, pVal] of entries) {
      if (!pVal || typeof pVal !== 'object') continue;
      const pId = String(pVal.id || pKey || '').trim();
      const pState = String(pVal.status || pVal.state || '').trim().toLowerCase();
      if (['error', 'failed', 'cancel'].includes(pState)) hasFailedPipeline = true;
      if (inspectStages(pId, pVal.stages)) break;
    }
  }
  if (!stageName && data?.stages) inspectStages(String(data.pipelineId || ''), data.stages);
  return { status, stageName, stageStatus, pipelineId, stageId, hasFailedPipeline };
}

async function fetchCnbFailedStageTail(target, sn, stageInfo, { callId, vaultScope } = {}) {
  const pId = String(stageInfo?.pipelineId || '').trim();
  const sId = String(stageInfo?.stageId || '').trim();
  if (!sn || !pId || !sId) return [];
  try {
    const res = await cnbApi(
      'GET',
      `/${encodeSlugPath(target.repo)}/-/build/logs/stage/${encodeURIComponent(sn)}/${encodeURIComponent(pId)}/${encodeURIComponent(sId)}`,
      { callId, vaultScope, timeoutMs: 5000 },
    );
    if (res.status !== 200) return [];
    let lines = [];
    if (Array.isArray(res.data?.content)) {
      lines = res.data.content.map((item) => (typeof item === 'string' ? item : item?.content || item?.message || ''));
    } else if (typeof res.data?.content === 'string') {
      lines = res.data.content.split(/\r?\n/);
    } else if (typeof res.rawBody === 'string' && !res.rawBody.trim().startsWith('{')) {
      lines = res.rawBody.split(/\r?\n/);
    }
    return lines.map((l) => sanitizeBootLogLine(l)).filter(Boolean).slice(-15);
  } catch {
    return [];
  }
}

function createBootLogger(target) {
  const now = new Date().toISOString();
  const rec = {
    profileId: target.id,
    label: target.label || target.id,
    backend: target.backend,
    repo: target.repo,
    sn: '',
    buildLogUrl: '',
    running: true,
    done: false,
    ok: false,
    stage: 'check',
    startedAt: now,
    updatedAt: now,
    entries: [],
  };
  bootLogBuffers.set(target.id, rec);
  lastBootLogProfileId = target.id;
  let lastDedupeKey = '';

  const push = (stage, message, { level = 'info', sn, buildLogUrl, dedupeKey = '', done = false, ok = false } = {}) => {
    const cleanMsg = sanitizeBootLogLine(message);
    if (!cleanMsg) return;
    if (sn) rec.sn = String(sn).trim();
    if (buildLogUrl) rec.buildLogUrl = String(buildLogUrl).trim();
    if (dedupeKey && dedupeKey === lastDedupeKey && !done) return;
    lastDedupeKey = dedupeKey || '';
    const ts = new Date().toISOString();
    rec.stage = stage;
    rec.done = Boolean(done);
    rec.ok = Boolean(ok);
    rec.running = !rec.done;
    rec.updatedAt = ts;
    const entry = { ts, stage, level, message: cleanMsg, sn: rec.sn, buildLogUrl: rec.buildLogUrl };
    rec.entries.push(entry);
    if (rec.entries.length > MAX_BOOT_LOG_ENTRIES) {
      rec.entries.splice(0, rec.entries.length - MAX_BOOT_LOG_ENTRIES);
    }
    bc?.postMessage({
      type: 'boot-log',
      profileId: rec.profileId,
      label: rec.label,
      backend: rec.backend,
      repo: rec.repo,
      sn: rec.sn,
      buildLogUrl: rec.buildLogUrl,
      stage: rec.stage,
      running: rec.running,
      done: rec.done,
      ok: rec.ok,
      entry,
      entries: rec.entries,
    });
  };
  return { rec, push };
}

function getBootLogSnapshot(profileId = '') {
  const cleanId = String(profileId || '').trim();
  const targetId = cleanId || lastBootLogProfileId;
  const rec = targetId ? bootLogBuffers.get(targetId) : null;
  if (!rec) {
    return { ok: true, hasLogs: false, profileId: cleanId, entries: [], profiles: [...bootLogBuffers.keys()] };
  }
  return {
    ok: true,
    hasLogs: rec.entries.length > 0,
    profileId: rec.profileId,
    label: rec.label,
    backend: rec.backend,
    repo: rec.repo,
    sn: rec.sn,
    buildLogUrl: rec.buildLogUrl,
    stage: rec.stage,
    running: rec.running,
    done: rec.done,
    okState: rec.ok,
    startedAt: rec.startedAt,
    updatedAt: rec.updatedAt,
    entries: [...rec.entries],
    profiles: [...bootLogBuffers.keys()],
  };
}

// ---------------------------------------------------------------------------
// Core Operations
// ---------------------------------------------------------------------------

function formatLocalTimestampRepoName(now = new Date(), { withSeconds = false } = {}) {
  const d = now && typeof now.getTime === 'function' && !Number.isNaN(now.getTime()) ? now : new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const base = `clouddive-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  return withSeconds ? `${base}${pad(d.getSeconds())}` : base;
}

async function pickAvailablePrivateRepoName(backend, owner, { callId, now = new Date() } = {}) {
  const cleanOwner = String(owner || '').trim().replace(/^\/+|\/+$/g, '');
  const probeFn = backend === 'github' ? probeGithubPrivateRepo : probeCnbPrivateRepo;
  const base = formatLocalTimestampRepoName(now);
  const withSec = formatLocalTimestampRepoName(now, { withSeconds: true });
  const candidates = [base];
  if (withSec !== base) candidates.push(withSec);
  candidates.push(`${base}-2`, `${base}-3`);
  for (let i = 0; i < 3; i += 1) {
    const hex = Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0');
    candidates.push(`${base}-${hex}`);
  }
  for (const name of candidates) {
    const slug = `${cleanOwner}/${name}`;
    try {
      const p = await probeFn(slug, { callId });
      if (!p.exists) return slug;
    } catch (err) {
      if (
        err instanceof PluginError &&
        (err.code === 'PUBLIC_REPO_REFUSED' || err.code === 'CNB_SECRET_REPO_TOKEN_FORBIDDEN' || err.code === 'REPO_VISIBILITY_UNKNOWN')
      ) {
        continue;
      }
      throw err;
    }
  }
  throw new PluginError(
    'REPO_NAME_COLLISION',
    t(`在 ${cleanOwner} 下未能找到可用私有仓名（${base} 及递增/随机后缀均已存在），请手动指定 repo。`, `Could not allocate a free private repo name under '${cleanOwner}' (${base}); pass repo explicitly.`),
    { owner: cleanOwner },
  );
}

async function runZeroProfileAutoBootstrap(cfg, args = {}, { callId, sessionId, sessionCtx, mobilePageId } = {}) {
  const backend = args.backend === 'github' ? 'github' : args.backend === 'cnb' ? 'cnb' : (cfg.default_backend === 'github' ? 'github' : 'cnb');
  const diag = await buildReadinessDiagnostics(cfg, { backend });

  // Strictly validate target backend credentials — NEVER silently switch backend, NEVER suggest connect_account for CNB!
  if (backend === 'cnb') {
    if (!diag.backends.cnb.tokenReady || !diag.backends.cnb.gitSyncReady) {
      throw new PluginError(
        'PROFILE_NOT_CONFIGURED',
        t(
          '尚未配置 CNB 访问令牌或 Git 同步绑定（cnb_token / cnb_git_token）。严禁对 CNB 调用 connect_account（否则会误弹 GitHub 登录窗）！请使用 get_settings_link(page="ghosts", query="CloudDive") 打开插件设置页保存 CNB 令牌后直接重试 clouddive_up。',
          'CNB credentials (cnb_token / cnb_git_token) are not configured yet. NEVER call connect_account for CNB (it triggers GitHub sign-in)! Open CloudDive Settings via get_settings_link(page="ghosts", query="CloudDive") to save your CNB token, then retry clouddive_up.',
        ),
        { backend: 'cnb', backends: diag.backends, settingsLink: { page: 'ghosts', query: 'CloudDive' }, forbidConnectAccountForCnb: true, nextStep: diag.nextStep },
      );
    }
  } else if (!diag.backends.github.ghCliAvailable && !diag.backends.github.patReady) {
    throw new PluginError(
      'PROFILE_NOT_CONFIGURED',
      t(
        '尚未配置 GitHub 凭证（缺少本机 gh 登录或备用 PAT）。请先登录 gh CLI，或通过 get_settings_link(page="ghosts", query="CloudDive") 打开插件设置页填写备用 PAT 后再启动。',
        'GitHub credentials are not configured (no local gh login or PAT). Sign in with gh CLI or save a PAT via get_settings_link(page="ghosts", query="CloudDive").',
      ),
      { backend: 'github', backends: diag.backends, settingsLink: { page: 'ghosts', query: 'CloudDive' }, nextStep: diag.nextStep },
    );
  }

  const attachAndBootExistingCnb = async (repoSlug, branchHint = '') => {
    const insp = await opInspectExistingRepo(cfg, { backend: 'cnb', repo: repoSlug, branch: branchHint }, { callId });
    if (insp.probeState === 'probe_failed') {
      throw new PluginError(
        insp.errorCode || 'REPO_PROBE_FAILED',
        insp.probeError || t(`探测 CNB 私有仓 ${insp.repo} 失败。`, `Failed to probe CNB repo '${insp.repo}'.`),
        { repo: insp.repo, backend: 'cnb' },
      );
    }
    if (insp.probeState !== 'confirmed_clouddive') {
      throw new PluginError(
        'EXISTING_REPO_NOT_INITIALIZED',
        t(
          `私有仓 ${insp.repo} 尚未初始化 CloudDive 启动模板，为避免静默改写已有仓库，请前往插件设置页确认初始化，或传 createNew: true 新建独立私仓。`,
          `Private repo '${insp.repo}' is not initialized with CloudDive templates. Confirm initialization in Settings or pass createNew: true to create a fresh private repo.`,
        ),
        { repo: insp.repo, backend: 'cnb', branch: insp.branch },
      );
    }
    if (insp.secretsRepoTokenForbidden || insp.secretsInspectErrorCode === 'CNB_SECRET_REPO_TOKEN_FORBIDDEN') {
      throw new PluginError(
        'CNB_SECRET_REPO_TOKEN_FORBIDDEN',
        insp.secretsRepoGuidance ||
          t(
            `CNB 密钥仓 ${insp.detected?.secretsRepo || ''} 属于 Secret 仓，不能通过令牌直接读取。请前往设置页选择使用本机已存密码或手动粘贴原连接密码接入（不改原仓），或传 createNew: true 新建独立私仓。`,
            `CNB secrets repo '${insp.detected?.secretsRepo || ''}' is a Secret repo forbidding token reads. Open CloudDive Settings to reuse your local password or paste your existing gateway password (remote untouched), or pass createNew: true.`,
          ),
        {
          repo: insp.repo,
          secretsRepo: insp.detected?.secretsRepo || '',
          secretsFileUrl: insp.secretsFileUrl || '',
          ...(insp.localCliMatch ? { localCliMatch: insp.localCliMatch } : {}),
          secretsInspectErrorCode: 'CNB_SECRET_REPO_TOKEN_FORBIDDEN',
          secretsRepoTokenForbidden: true,
          settingsLink: { page: 'ghosts', query: 'CloudDive' },
        },
      );
    }
    if (insp.secretsInspect?.exists && insp.secretsInspect?.hasApiToken) {
      const attached = await opAttachExistingRepo(
        cfg,
        {
          backend: 'cnb',
          repo: insp.repo,
          branch: insp.branch,
          secretAdoptionMode: 'adopt-isolated',
          setDefault: true,
        },
        { callId },
      );
      const latestCfg = await readKvConfig();
      const booted = await opUp(
        latestCfg,
        { ...args, profile: attached.profileId, repo: undefined, branch: attached.branch, autoBootstrap: false, skipTemplateWrite: true },
        { callId, sessionId, sessionCtx, mobilePageId },
      );
      return { ...booted, bootstrapped: true, attachedExisting: true };
    }
    if (insp.secretsInspectError) {
      throw new PluginError('REMOTE_SECRETS_INSPECT_FAILED', insp.secretsInspectError, {
        repo: insp.repo,
        ...(insp.secretsInspectErrorCode ? { secretsInspectErrorCode: insp.secretsInspectErrorCode } : {}),
      });
    }
    throw new PluginError(
      'EXISTING_REPO_REQUIRES_SECRET_CHOICE',
      t(
        `已发现 CloudDive 仓库 ${insp.repo}，但远端缺少可读网关口令。请前往插件设置页确认密钥续接方式，或传 createNew: true 新建独立私仓。`,
        `Found CloudDive repo '${insp.repo}', but remote gateway token is missing. Confirm secret adoption in Settings or pass createNew: true.`,
      ),
      { repo: insp.repo, backend: 'cnb', branch: insp.branch, settingsLink: { page: 'ghosts', query: 'CloudDive' } },
    );
  };

  // 1. Explicit args.repo provided
  const explicitRepo = String(args.repo || '').trim();
  if (explicitRepo) {
    const cleanRepo = normalizeRepoSlug(explicitRepo);
    if (backend === 'github') {
      throw new PluginError(
        'EXISTING_REPO_REQUIRES_SECRET_CHOICE',
        t(
          `GitHub 仓库 ${cleanRepo} 的 Codespaces Secrets 只写不可读，请通过 get_settings_link(page="ghosts", query="CloudDive") 前往插件设置页确认网关口令来源后接入，或传 createNew: true 新建私有仓。`,
          `GitHub repo '${cleanRepo}' has write-only Codespaces Secrets. Confirm your gateway token source in CloudDive Settings or pass createNew: true.`,
        ),
        { backend: 'github', repo: cleanRepo, settingsLink: { page: 'ghosts', query: 'CloudDive' } },
      );
    }
    return attachAndBootExistingCnb(cleanRepo, String(args.branch || '').trim());
  }

  // 2. Auto-discover existing CloudDive repos (unless createNew === true)
  let disc = null;
  if (args.createNew !== true) {
    disc = await opDiscoverAccountRepos(cfg, { backend, owner: args.owner, probeAll: true }, { callId });
    const foundCd = (disc.cloudDiveRepos || disc.repos.filter((r) => r.isCloudDive)).map((r) => ({
      slug: r.slug,
      branch: r.branch,
    }));
    if (!disc.enumerationComplete || disc.unprobedCount > 0 || disc.probeFailedCount > 0) {
      throw new PluginError(
        'EXISTING_REPO_DISCOVERY_AMBIGUOUS',
        t(
          `仓库探测不完整（完整枚举=${disc.enumerationComplete}，未探测=${disc.unprobedCount}，探测失败=${disc.probeFailedCount}），为防止重复建仓已中止自动新建。请指定 repo、重试，或传 createNew: true 显式新建独立私仓。`,
          `Repository discovery was incomplete (enumerationComplete=${disc.enumerationComplete}, unprobed=${disc.unprobedCount}, probeFailed=${disc.probeFailedCount}); refusing implicit creation. Specify repo, retry, or pass createNew: true.`,
        ),
        {
          backend,
          enumerationComplete: disc.enumerationComplete,
          enumerationReason: disc.enumerationReason || '',
          unprobedCount: disc.unprobedCount,
          probeFailedCount: disc.probeFailedCount,
          candidates: foundCd,
        },
      );
    }
    if (foundCd.length === 1) {
      const sole = foundCd[0];
      if (backend === 'github') {
        throw new PluginError(
          'EXISTING_REPO_REQUIRES_SECRET_CHOICE',
          t(
            `已发现 GitHub CloudDive 私有仓 ${sole.slug}（分支 ${sole.branch}），因 GitHub Secrets 只写不可读，请前往插件设置页确认口令来源后接入，或传 createNew: true 新建独立私仓。`,
            `Found existing GitHub CloudDive repo '${sole.slug}' (branch '${sole.branch}'). Confirm gateway token source in Settings or pass createNew: true.`,
          ),
          { backend: 'github', repo: sole.slug, branch: sole.branch, candidates: foundCd, settingsLink: { page: 'ghosts', query: 'CloudDive' } },
        );
      }
      const reqBranch = String(args.branch || '').trim();
      return attachAndBootExistingCnb(sole.slug, reqBranch || sole.branch);
    }
    if (foundCd.length >= 2) {
      throw new PluginError(
        'MULTIPLE_EXISTING_REPOS',
        t(
          `发现 ${foundCd.length} 个已有 CloudDive 私有仓（${foundCd.map((c) => c.slug).join(', ')}），请指定 repo 参数选择要接入的仓库，或传 createNew: true 新建独立私仓。`,
          `Found ${foundCd.length} existing CloudDive private repos (${foundCd.map((c) => c.slug).join(', ')}). Pass repo to select one, or pass createNew: true.`,
        ),
        { backend, candidates: foundCd },
      );
    }
  }

  // 3. Zero existing CloudDive repos (or createNew === true): pick owner, allocate repo name, init & boot!
  const reqOwner = String(args.owner || '').trim().replace(/^\/+|\/+$/g, '');
  let chosenOwner = '';
  if (backend === 'cnb') {
    let owners = [];
    if (disc && !disc.ownersUnknown && disc.enumerationComplete) {
      owners = Array.isArray(disc.owners) ? disc.owners : [];
    } else {
      const gPage = await fetchCnbPaginatedList('/user/groups', { callId, timeoutMs: 18000 }, { maxPages: 5, pageSize: 50 });
      if (!gPage.complete) {
        throw new PluginError('CNB_API_ERROR', t(`查询 CNB 组织列表失败（${gPage.reason || `HTTP ${gPage.status}`}）。`, `Failed to query CNB organizations (${gPage.reason || `HTTP ${gPage.status}`}).`));
      }
      for (const g of gPage.items) {
        const slug = String(g?.full_path || g?.path || g?.name || '').trim().replace(/^\/+|\/+$/g, '');
        if (slug && !owners.includes(slug)) owners.push(slug);
      }
    }
    if (owners.length === 0) {
      throw new PluginError(
        'CNB_ORG_REQUIRED',
        t('当前 CNB 账号尚未创建任何组织，请先前往 https://cnb.cool 点左上角「+」创建免费组织后再重试 clouddive_up。', 'No CNB organization found. Create a free org at https://cnb.cool first, then retry clouddive_up.'),
        { backend: 'cnb', createOrgUrl: 'https://cnb.cool' },
      );
    }
    if (reqOwner) {
      const hit = owners.find((o) => o.toLowerCase() === reqOwner.toLowerCase());
      if (!hit) {
        throw new PluginError(
          'CNB_OWNER_REQUIRED',
          t(`指定的 CNB 组织「${reqOwner}」不在当前账号组织列表中（可选：${owners.join(', ')}）。`, `Specified CNB org '${reqOwner}' was not found in your organizations (${owners.join(', ')}).`),
          { backend: 'cnb', owner: reqOwner, owners },
        );
      }
      chosenOwner = hit;
    } else if (owners.length === 1) {
      chosenOwner = owners[0];
    } else {
      throw new PluginError(
        'CNB_OWNER_REQUIRED',
        t(`检测到多个 CNB 组织（${owners.join(', ')}），请传 owner 参数指定建仓组织。`, `Multiple CNB organizations found (${owners.join(', ')}); pass owner to choose one.`),
        { backend: 'cnb', owners },
      );
    }
  } else {
    let accountLogin = disc?.account?.login || '';
    if (!accountLogin) {
      const uRes = await githubApi('GET', '/user', { callId, timeoutMs: 15000 });
      if (uRes.status !== 200 || !uRes.data?.login) {
        throw new PluginError('GITHUB_AUTH_FAILED', t(`无法读取 GitHub 账号信息（HTTP ${uRes.status}）。`, `Failed to query GitHub user (HTTP ${uRes.status}).`));
      }
      accountLogin = String(uRes.data.login).trim();
    }
    chosenOwner = reqOwner || accountLogin;
  }

  const targetRepo = await pickAvailablePrivateRepoName(backend, chosenOwner, { callId });
  const repoLeaf = targetRepo.slice(targetRepo.lastIndexOf('/') + 1);
  const profileId = deriveRepoProfileId(backend, targetRepo, []);

  if (backend === 'cnb') {
    const initRes = await opInitRepo(
      cfg,
      {
        backend: 'cnb',
        repo: targetRepo,
        owner: chosenOwner,
        repoName: repoLeaf,
        branch: args.branch,
        cpus: args.cpus,
        resolution: args.resolution,
        profileId,
        vaultMode: 'isolated',
        useHostCnbTokenForIsolated: true,
        setDefault: true,
      },
      { callId },
    );
    const latestCfg = await readKvConfig();
    const booted = await opUp(
      latestCfg,
      { ...args, profile: initRes.profileId, repo: undefined, autoBootstrap: false },
      { callId, sessionId, sessionCtx, mobilePageId },
    );
    return { ...booted, bootstrapped: true, repoCreated: Boolean(initRes.repoCreated), secretsRepo: initRes.secretsRepo };
  }

  const initRes = await opInitRepo(
    cfg,
    {
      backend: 'github',
      repo: targetRepo,
      owner: chosenOwner,
      repoName: repoLeaf,
      branch: args.branch,
      cpus: args.cpus,
      resolution: args.resolution,
      machine: args.machine,
      location: args.location,
      profileId,
      setDefault: true,
    },
    { callId },
  );
  if (initRes.secretsStatus === 'pending_manual_sync' || initRes.needsManualSecrets) {
    return {
      ok: true,
      bootstrapped: true,
      startedNew: false,
      profile: initRes.profileId,
      backend: 'github',
      repo: initRes.repo,
      branch: initRes.branch,
      repoCreated: Boolean(initRes.repoCreated),
      secretsSynced: false,
      needsManualSecrets: true,
      secretsStatus: 'pending_manual_sync',
      secretsUrl: initRes.secretsUrl,
      pendingSecretsSync: initRes.pendingSecretsSync || { required: true, secretsUrl: initRes.secretsUrl },
      message: t(
        `已自动创建 GitHub 私有仓 ${initRes.repo} 并保存档案「${initRes.profileId}」，但尚需补齐本地网关口令与远端 Secrets（${initRes.secretsUrl}）。请在插件设置页配置并同步完成后再启动云桌面。`,
        `Created private GitHub repo '${initRes.repo}' and saved profile '${initRes.profileId}', but local/remote Codespaces Secrets are pending (${initRes.secretsUrl}). Complete secrets setup in Settings before booting.`,
      ),
    };
  }
  const latestCfg = await readKvConfig();
  const booted = await opUp(
    latestCfg,
    { ...args, profile: initRes.profileId, repo: undefined, autoBootstrap: false },
    { callId, sessionId, sessionCtx, mobilePageId },
  );
  return { ...booted, bootstrapped: true, repoCreated: Boolean(initRes.repoCreated) };
}

async function opUp(cfg, args = {}, { callId, sessionId, sessionCtx, mobilePageId } = {}) {
  const existingProfiles = Array.isArray(cfg?.profiles) ? cfg.profiles : [];
  const hasExplicitProfile = Boolean(String(args.profile || '').trim());
  if (existingProfiles.length === 0 && !hasExplicitProfile && args.autoBootstrap !== false) {
    return runZeroProfileAutoBootstrap(cfg, args, { callId, sessionId, sessionCtx, mobilePageId });
  }

  const startHybridIntentGen = normalizeNonNegInt(cfg?.hybrid_intent_gen, 0);
  const target = resolveTargetProfile(cfg, args, sessionCtx);
  if (target.pendingSecretsSync?.required === true) {
    const sUrl = target.pendingSecretsSync.secretsUrl || (target.backend === 'github' ? `https://github.com/${target.repo}/settings/secrets/codespaces` : '');
    throw new PluginError(
      'PENDING_SECRETS_SYNC',
      t(
        `档案「${target.id}」（${target.repo}）尚未完成远端密钥同步，已阻止开机。请先前往插件设置页补齐本地网关口令与存档密钥并同步至 ${sUrl || '远端 Secrets'}，解除待同步标记后再启动。`,
        `Profile '${target.id}' (${target.repo}) is pending remote secrets sync. Configure local keys in CloudDive Settings, sync to ${sUrl || 'remote Codespaces Secrets'}, and clear pending status before booting.`,
      ),
      { profile: target.id, repo: target.repo, backend: target.backend, secretsUrl: sUrl, pendingSecretsSync: target.pendingSecretsSync },
    );
  }
  const skipTemplateWrite = args.skipTemplateWrite === true;
  const vaultScope = getIsolatedVaultScope(target);
  const waitSec = Math.max(15, Math.min(300, Number(args.waitSeconds) || 180));
  const shouldOpen = args.openViewer !== undefined ? Boolean(args.openViewer) : cfg.viewer_open_mode !== 'card';
  const bootLog = createBootLogger(target);

  try {
  bootLog.push('check', t(`开始唤醒 ${target.label}（${target.repo}），正在检查已有运行中实例…`, `Waking ${target.label} (${target.repo}), checking running workspaces…`));

  // Defer emitting progress card until actual cold-start (!baseUrl) so fast reuse (<1s) never hits Cindy's >=1s card-update throttle and drops the final desktop card.
  sendProgress(callId, 1, 4, t('检查云桌面状态…', 'Checking workspace state…'));

  await verifyPrivateRepo(target, callId);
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
  let cnbStartRequestedAt = 0;
  let cnbTransientErrCount = 0;
  let sn = '';
  let baseUrl = '';
  let webideUrl = '';
  let buildLogUrl = '';
  let chosenMachine = '';
  let specSyncNote = '';

  // P0-2 (GitHub only): mandatory full-status integrity pre-check BEFORE selecting running, resumableOffline, or cold-creating!
  // Strictly scoped to GitHub so CNB default non-all-status listing (coverageComplete === false) is never falsely rejected.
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

  if (running.length > 0) {
    const active = running.find((w) => w.state === 'Available' || w.businessId) || running[0];
    sn = active.sn;
    baseUrl = active.baseUrl;
    webideUrl = active.webideUrl || '';
    chosenMachine = active.machine || '';
    if (target.backend === 'cnb') buildLogUrl = buildTrustedCnbBuildLogUrl(target.repo, sn);
    bootLog.push('reuse', t(`命中运行中实例 ${sn}，直接复用连接…`, `Reusing running workspace ${sn}…`), { sn, buildLogUrl });
  } else if (hasListIntegrityProblem) {
    // P0-2: strictly distinguish truly clean empty list vs list containing conflicts / ownership anomalies / incomplete pages!
    // Abort BEFORE any .devcontainer/devcontainer.json write, machine query, POST /start, or POST /codespaces cold-create!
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
    // Enforce max concurrent running cloud hosts cap (at most 3 hosts online simultaneously)
    const peerProfiles = (Array.isArray(cfg.profiles) ? cfg.profiles : []).filter(
      (p) => p && typeof p.id === 'string' && p.id && p.id !== target.id,
    );
    if (peerProfiles.length >= MAX_CONCURRENT_RUNNING_HOSTS) {
      const runningPeers = [];
      await Promise.all(
        peerProfiles.slice(0, 12).map(async (peer) => {
          try {
            const pt = resolveTargetProfile(cfg, { profile: peer.id });
            const peerList = await listRunningWorkspaces(pt, callId);
            if (Array.isArray(peerList?.running) && peerList.running.length > 0) {
              runningPeers.push({
                id: peer.id,
                label: peer.label || peer.id,
                backend: peer.backend || 'cnb',
                sn: peerList.running[0].sn,
              });
            }
          } catch {}
        }),
      );
      if (runningPeers.length >= MAX_CONCURRENT_RUNNING_HOSTS) {
        const names = runningPeers.map((r) => `「${r.label}」`).join('、');
        throw new PluginError(
          'MAX_CONCURRENT_HOSTS_REACHED',
          t(
            `当前已有 ${runningPeers.length} 台云主机同时在线（${names}），最多同时开启 ${MAX_CONCURRENT_RUNNING_HOSTS} 台。请先存档关机其中 1 台后再唤醒「${target.label}」。`,
            `${runningPeers.length} cloud hosts are already running (${runningPeers.map((r) => r.label).join(', ')}). Maximum concurrent hosts is ${MAX_CONCURRENT_RUNNING_HOSTS}; please stop one before waking '${target.label}'.`,
          ),
          {
            maxConcurrentHosts: MAX_CONCURRENT_RUNNING_HOSTS,
            runningCount: runningPeers.length,
            runningProfiles: runningPeers,
          },
        );
      }
    }

  if (target.backend === 'github') {
    const [owner, name] = splitGithubRepo(target.repo);
    const desiredMachine = target.machineExplicit
      ? target.machineExplicit
      : (await resolveGithubMachineForCpus(target.repo, target.cpus, { location: target.location, callId, vaultScope })).machine;
    chosenMachine = desiredMachine;

    const wantBranch = String(target.branch || '').trim();
    // P0-2: ONLY select from verified conflict-free, ownership-matching resumableOffline candidates!
    const stopped = resumableOffline.find((c) => {
      const stLower = typeof c?.state === 'string' ? c.state.trim().toLowerCase() : '';
      if (stLower !== 'shutdown') return false;
      const ref = typeof c?.git_status?.ref === 'string' ? c.git_status.ref.trim() : '';
      return !wantBranch || (Boolean(ref) && ref === wantBranch);
    });
    const stoppedMatchesMachine = Boolean(stopped && (!desiredMachine || !stopped.machine?.name || stopped.machine.name === desiredMachine));
    if (stopped && stopped.name && stoppedMatchesMachine) {
      sn = String(stopped.name).trim();
      // Strict pre-start detail verification (name, repository.full_name, branch, and Shutdown state) BEFORE POST /start!
      const preStartInfo = await githubApi('GET', `/user/codespaces/${encodeURIComponent(sn)}`, { callId, vaultScope });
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
      const startRes = await githubApi('POST', `/user/codespaces/${encodeURIComponent(sn)}/start`, { callId, timeoutMs: 45000, vaultScope });
      if (![200, 201, 202].includes(startRes.status)) {
        throw new PluginError('UP_FAILED', t(`恢复 Codespace ${sn} 失败（HTTP ${startRes.status}）。`, `Failed to start Codespace ${sn} (HTTP ${startRes.status}).`));
      }
      if (startRes.data && typeof startRes.data === 'object' && !Array.isArray(startRes.data) && Object.keys(startRes.data).length > 0) {
        assertGithubCodespaceDetailMatches(startRes.data, sn, target.repo, wantBranch, { stage: 'post-start-response', requireFields: true });
      }
      resumedFromOffline = true;
      startedNew = true;
      bootLog.push('start', t(`已触发恢复已有 Codespace（${sn}）`, `Triggered resume of Codespace (${sn})`), { sn });
    } else {
      // Truly clean empty list with no matching offline candidate -> update devcontainer resolution (best-effort) & cold-create!
      if (target.resolutionSpec && !skipTemplateWrite) {
        await updateGithubDevcontainerResolution(target.repo, target.branch, target.resolutionSpec, { callId, vaultScope }).catch(() => {});
      }
      const payload = {
        ref: target.branch,
        machine: desiredMachine || DEFAULT_GITHUB_MACHINE,
        idle_timeout_minutes: 30,
        retention_period_minutes: 1440,
      };
      if (target.location) payload.location = target.location;
      const createRes = await githubApi('POST', `/repos/${owner}/${name}/codespaces`, { body: payload, callId, timeoutMs: 45000, vaultScope });
      if (![200, 201, 202].includes(createRes.status) || !createRes.data?.name) {
        throw new PluginError('UP_FAILED', t(`创建 GitHub Codespace 失败（HTTP ${createRes.status}）。`, `Failed to create Codespace (HTTP ${createRes.status}).`));
      }
      sn = createRes.data.name;
      webideUrl = createRes.data.web_url || '';
      startedNew = true;
      bootLog.push('start', t(`已触发创建 Codespace（${sn}）`, `Created Codespace (${sn})`), { sn });
    }
  } else {
    // Cold-starting CNB: best-effort sync .cnb.yml runner.cpus / CLOUDDIVE_RESOLUTION if differs from desired config (skipped on lossless attach!)
    if (!skipTemplateWrite) {
      try {
        const fst = await cnbApi('GET', `/${encodeSlugPath(target.repo)}/-/git/contents/.cnb.yml?ref=${encodeURIComponent(target.branch)}`, { callId, vaultScope });
        let needsPatch = false;
        if (fst.status === 200 && fst.data?.content) {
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
          const pRes = await cindy.node.request({
            method: vaultScope ? 'cnb/patch_spec_scoped' : 'cnb/patch_spec',
            params: {
              repo: target.repo,
              branch: target.branch,
              cpus: target.cpus,
              resolution: target.resolutionSpec,
              ...(vaultScope ? { vaultScope } : {}),
            },
            timeoutMs: 45000,
          });
          if (!pRes?.ok && pRes?.message) {
            specSyncNote = pRes.message;
          }
        }
      } catch {}
    }

    const startRes = await cnbApi('POST', `/${encodeSlugPath(target.repo)}/-/workspace/start`, {
      body: { branch: target.branch },
      callId,
      timeoutMs: 45000,
      vaultScope,
    });
    if (![200, 201].includes(startRes.status) || !startRes.data?.sn) {
      throw new PluginError('UP_FAILED', t(`启动 CNB 云桌面失败（HTTP ${startRes.status}）。`, `Failed to start CNB workspace (HTTP ${startRes.status}).`));
    }
    sn = startRes.data.sn;
    buildLogUrl = buildTrustedCnbBuildLogUrl(target.repo, sn, startRes.data.buildLogUrl);
    startedNew = true;
    cnbStartRequestedAt = Date.now();
    cnbTransientErrCount = 0;
    bootLog.push('start', t(`已触发云端容器创建（${sn}）`, `Triggered cloud container creation (${sn})`), { sn, buildLogUrl });
  }
  }

  restartRequiredProfiles.delete(target.id);
  const deadline = Date.now() + waitSec * 1000;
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
    while (Date.now() < deadline) {
      if (Date.now() - lastProgressAt > 15000) {
        sendProgress(callId, 2, 4, t(`等待云桌面启动（${sn}）…`, `Waiting for workspace (${sn})…`));
        lastProgressAt = Date.now();
      }
      if (target.backend === 'github') {
        const info = await githubApi('GET', `/user/codespaces/${encodeURIComponent(sn)}`, { callId, vaultScope });
        if (info.status === 200 && info.data) {
          assertGithubCodespaceDetailMatches(info.data, sn, target.repo, String(target.branch || '').trim(), {
            stage: resumedFromOffline ? 'post-start-poll' : 'post-create-poll',
            requireFields: resumedFromOffline,
          });
          const st = String(info.data.state || '');
          if (st) {
            bootLog.push('build', t(`Codespace 状态：${st}`, `Codespace state: ${st}`), { dedupeKey: `gh-st:${st}` });
          }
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
        const cur = await listRunningWorkspaces(target, callId);
        // Strictly match the exact launched sn; NEVER silently fall back to another running instance!
        const hit = cur.running.find((w) => w.sn === sn);
        if (hit && hit.baseUrl) {
          cnbTransientErrCount = 0;
          sn = hit.sn;
          baseUrl = hit.baseUrl;
          break;
        }
        const binfo = await cnbApi('GET', `/${encodeSlugPath(target.repo)}/-/build/status/${encodeURIComponent(sn)}`, { callId, vaultScope });
        if (binfo.status === 200 && binfo.data && typeof binfo.data === 'object') {
          const stInfo = extractCnbBuildStageInfo(binfo.data);
          const statusLower = String(stInfo.status || '').toLowerCase();
          const isBuildErr = ['error', 'failed', 'cancel'].includes(statusLower);
          if (isBuildErr) {
            const hasConcreteFailure = ['error', 'failed', 'cancel'].includes(stInfo.stageStatus) || stInfo.hasFailedPipeline;
            if (!hasConcreteFailure && startedNew && cnbTransientErrCount + 1 < 3 && (Date.now() - cnbStartRequestedAt) < 10000) {
              cnbTransientErrCount += 1;
              bootLog.push(
                'build',
                t('CNB 构建记录初始化中，正在二次确认…', 'CNB build record initializing, re-checking…'),
                { dedupeKey: 'cnb-build-transient-init' },
              );
            } else {
              const stageSuffix = stInfo.stageName ? ` · ${t('阶段', 'stage')}: ${stInfo.stageName}` : '';
              bootLog.push(
                'build',
                t(`CNB 构建状态：${stInfo.status || 'error'}${stageSuffix}`, `CNB build: ${stInfo.status || 'error'}${stageSuffix}`),
                { dedupeKey: `cnb-build:${stInfo.status}:${stInfo.stageName}:${stInfo.stageStatus}` },
              );
              const tailLines = await fetchCnbFailedStageTail(target, sn, stInfo, { callId, vaultScope });
              for (const line of tailLines) {
                bootLog.push('build', line, { level: 'warn' });
              }
              throw new PluginError(
                'BOOT_FAILED',
                t(`CNB 构建 ${sn} 异常结束（status=${stInfo.status}${stInfo.stageName ? ` · ${stInfo.stageName}` : ''}）。`, `CNB build ${sn} failed (status=${stInfo.status}${stInfo.stageName ? ` · ${stInfo.stageName}` : ''}).`),
              );
            }
          } else {
            if (['pending', 'running', 'success', 'building', 'in_progress'].includes(statusLower)) {
              cnbTransientErrCount = 0;
            }
            if (stInfo.status || stInfo.stageName) {
              const stageSuffix = stInfo.stageName ? ` · ${t('阶段', 'stage')}: ${stInfo.stageName}` : '';
              bootLog.push(
                'build',
                t(`CNB 构建状态：${stInfo.status || 'running'}${stageSuffix}`, `CNB build: ${stInfo.status || 'running'}${stageSuffix}`),
                { dedupeKey: `cnb-build:${stInfo.status}:${stInfo.stageName}:${stInfo.stageStatus}` },
              );
            }
          }
        }
      }
      await sleep(2500);
    }
  }

  if (!baseUrl) {
    throw new PluginError('BOOT_TIMEOUT', t(`等待云桌面 ${sn} 分配网关地址超时。`, `Timed out waiting for workspace ${sn} gateway URL.`));
  }
  bootLog.push('gateway', t('网关地址已就绪，开始等待云桌面服务健康检查…', 'Gateway URL ready, waiting for desktop health…'));

  if (callId && startedNew) {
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
  let lastHealthErr = '';
  while (Date.now() < deadline) {
    if (Date.now() - lastProgressAt > 15000) {
      sendProgress(callId, 3, 4, t('正在恢复桌面与 Chrome…', 'Restoring desktop & Chrome…'));
      lastProgressAt = Date.now();
    }
    try {
      const hRes = await gatewayApi(baseUrl, 'GET', '/health', { timeoutMs: 8000, callId, vaultScope });
      if (hRes.status === 200 && hRes.data && typeof hRes.data === 'object') {
        const hd = hRes.data;
        const parts = [
          `${t('画面流', 'Viewer')} ${hd.viewer ? '✓' : t('启动中', 'starting')}`,
          `Chrome ${hd.chrome ? '✓' : t('启动中', 'starting')}`,
          ...(hd.restoring ? [t('存档恢复中', 'restoring archive')] : hd.runtime === false ? [t('运行时启动中', 'runtime starting')] : []),
        ];
        bootLog.push('health', parts.join(' · '), { dedupeKey: `health:${parts.join('|')}` });
        if (hd.ok && hd.ready) {
          health = hd;
          if (health.chrome && health.viewer && (health.runtime === undefined || health.runtime)) {
            break;
          }
        }
      } else {
        lastHealthErr = `HTTP ${hRes.status}`;
        bootLog.push('health', t(`等待网关端口监听（HTTP ${hRes.status}）`, `Waiting for gateway listener (HTTP ${hRes.status})`), { dedupeKey: `health-http:${hRes.status}` });
      }
    } catch (err) {
      lastHealthErr = err instanceof Error ? err.message : String(err);
      bootLog.push('health', t(`等待网关端口监听（${lastHealthErr}）`, `Waiting for gateway listener (${lastHealthErr})`), { dedupeKey: `health-err:${lastHealthErr.slice(0, 60)}` });
    }
    await sleep(2000);
  }

  if (!health) {
    throw new PluginError('HEALTH_TIMEOUT', t(`等待云桌面就绪超时（${lastHealthErr}）。`, `Timed out waiting for desktop health (${lastHealthErr}).`));
  }

  let statusData = {};
  try {
    const sRes = await gatewayApi(baseUrl, 'GET', '/status', { timeoutMs: 15000, callId, vaultScope });
    if (sRes.status === 200 && sRes.data && typeof sRes.data === 'object') {
      statusData = sRes.data;
    }
  } catch {}

  // Dynamic resolution alignment: explicit arg > profile override > global default_resolution (with 'auto' resolved by actual CPUs!)
  const actualCpus = Number(statusData.cpus || health.cpus || target.cpus || cfg.default_cpus || 4);
  const desiredResolution = resolveConcreteResolution(target.resolutionSpec, actualCpus);
  let liveResized = false;
  if (desiredResolution && health.resolutionSwitchable && health.resolution !== desiredResolution) {
    try {
      const sw = await gatewayApi(baseUrl, 'POST', '/resolution', {
        body: { resolution: desiredResolution },
        timeoutMs: 15000,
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
  // so any epoch drift / DELETE / reboot occurring during viewer-ticket minting or revocation is caught reliably!
  let baselineMode = extractModeSnapshotFromPayload(statusData);
  if (!baselineMode) {
    baselineMode = await readRuntimeModeSnapshotFromGateway(baseUrl, { callId, vaultScope });
  }

  const ticket = await mintViewerTicket(baseUrl, { callId, vaultScope });

  // Unified per-instance mutex-serialized pipeline:
  // Re-reads latest /kv inside lock -> verifies baselineMode drift, hybrid_intent_gen & MODE_ALREADY_SWITCHED_TO_CLOUD ->
  // syncs overlay -> revokes pending/cloud (strictly validating exact +1 step against baselineMode before writing) ->
  // syncs runtime mode with mandatory expectedBootId/expectedModeEpoch -> pushes memory-only AI config.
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

  // Push per-profile FPS preference, host-filtered Multi-AI model, and independent Live Voice config (best-effort, never blocks boot)
  try {
    const freshCfg = await readKvConfig();
    const profRec = (freshCfg.profiles || []).find((p) => p.id === target.id);
    const profFpsMode = normalizeFpsModePlugin(profRec?.fpsMode);
    if (profFpsMode !== 'auto') {
      await gatewayApi(baseUrl, 'POST', '/fps', { body: { fpsMode: profFpsMode }, timeoutMs: 8000, callId, vaultScope }).catch(() => {});
    }
    const viewerTk = extractTicketFromViewerResult(ticket);
    const allowHostAiPush = canHostPushAiToProfile(freshCfg, target, profRec);
    if (allowHostAiPush && cindy.node && typeof cindy.node.request === 'function') {
      const pushPre = await resolveModelPushPreconditions(baseUrl, freshCfg, {
        callId,
        vaultScope,
        initialModeRes: runtimeModeSync,
      });
      // Multi-AI filtered hot-injection (only when user has configured multi-AI entries, policy allows, and legacy global_ai didn't already inject)
      if (pushPre.allow && !aiInject.injected && Array.isArray(freshCfg.ai_models) && freshCfg.ai_models.length > 0) {
        const filtered = resolveFilteredChatModelsForBackend(freshCfg, target.backend);
        const externalAvail = (filtered.availableModels || []).filter((m) => m.id !== 'cnb-default').slice(0, 6);
        const effId = filtered.effectiveModel?.id || '';
        const ordered = [
          ...externalAvail.filter((m) => m.id !== effId),
          ...externalAvail.filter((m) => m.id === effId),
        ];
        for (const em of ordered) {
          await cindy.node.request({
            method: 'vault/push_model_config',
            params: {
              baseUrl,
              ...(vaultScope ? { vaultScope } : { viewerTicket: viewerTk }),
              ...pushPre.preconditions,
              provider: em.provider,
              modelEntryId: em.id,
              label: em.label || '',
              modelBaseUrl: em.baseUrl,
              model: em.model,
              visionModel: em.visionModel,
            },
            timeoutMs: 12000,
          }).catch(() => {});
        }
        if (effId === 'cnb-default' && ordered.length > 0) {
          await cindy.node.request({
            method: 'vault/push_model_config',
            params: {
              baseUrl,
              ...(vaultScope ? { vaultScope } : { viewerTicket: viewerTk }),
              ...pushPre.preconditions,
              provider: 'cnb',
              model: 'hy4-flash',
              visionModel: 'hy4-flash',
            },
            timeoutMs: 12000,
          }).catch(() => {});
        }
      }
      // Independent Live Voice hot-injection (decoupled from Chat AI so CNB-default users can still use Qwen-Omni / Gemini Live)
      const lv = sanitizeLiveVoiceConfig(freshCfg.live_voice);
      if (lv.enabled) {
        const reuseModel = (freshCfg.ai_models || []).find((m) => {
          const mp = String(m.provider || '').toLowerCase();
          return (lv.provider === 'glm' && mp === 'zhipu') || mp === lv.provider;
        });
        await cindy.node.request({
          method: 'vault/push_live_config',
          params: {
            baseUrl,
            ...(vaultScope ? { vaultScope } : { viewerTicket: viewerTk }),
            enabled: true,
            provider: lv.provider,
            label: lv.label,
            model: lv.model,
            voice: lv.voice,
            wsUrl: lv.wsUrl,
            reuseChatKey: lv.reuseChatKey,
            ...(reuseModel ? { reuseModelEntryId: reuseModel.id } : {}),
          },
          timeoutMs: 12000,
        }).catch(() => {});
      }
    }
  } catch {}

  let previewResult = null;
  if (shouldOpen) {
    previewResult = await openSidebarPreview(ticket.viewerUrl, sessionId, mobilePageId, {
      baseUrl,
      sn,
      mode: args.mode || '',
      forceFreshTicket: Boolean(startedNew),
    });
  }

  rememberActiveWorkspace(target.id, { sn, baseUrl, backend: target.backend, label: target.label, repo: target.repo });
  void publishStatusbarContribution({ waking: false, running: true, backend: target.backend, label: target.label });

  const cardState = {
    profile: target.id,
    label: target.label,
    backend: target.backend,
    repo: target.repo,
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
    await updateCardFinal(
      callId,
      renderDesktopCard({
        callId,
        profileId: target.id,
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

  const finalRes = health.resolution || statusData.resolution || desiredResolution;
  bootLog.push(
    'ready',
    t(
      `云桌面已就绪（${finalRes} · ${actualCpus}核${liveResized ? ' · 已自动对齐分辨率' : ''}）`,
      `Cloud desktop ready (${finalRes} · ${actualCpus}c${liveResized ? ' · auto-resized' : ''})`,
    ),
    { level: 'ok', done: true, ok: true },
  );

  return {
    ok: true,
    profile: target.id,
    backend: target.backend,
    repo: target.repo,
    vaultMode: target.vaultMode,
    vaultScope: target.vaultScope,
    startedNew,
    sn,
    baseUrl,
    webideUrl,
    ...(buildLogUrl ? { buildLogUrl } : {}),
    viewerUrl: ticket.viewerUrl,
    previewOpened: Boolean(previewResult?.ok),
    ...(previewResult && !previewResult.ok ? { previewErrorCode: previewResult.errorCode || 'HOST_NOT_READY', previewMessage: previewResult.message || '' } : {}),
    liveResized,
    targetResolution: desiredResolution,
    autoOverlaySynced: Boolean(overlaySync.synced || overlaySync.alreadyMatched),
    runtimeModeSynced: Boolean(runtimeModeSync?.synced),
    ...(runtimeModeSync?.code ? { runtimeModeCode: runtimeModeSync.code } : {}),
    ...(lockedSync.revocationRes ? { revocation: lockedSync.revocationRes } : {}),
    aiConfigInjected: Boolean(aiInject?.injected),
    ...(aiInject?.injected ? { aiProvider: aiInject.provider, aiModel: aiInject.model } : {}),
    ...(!aiInject?.injected && aiInject?.reason ? { aiInjectReason: aiInject.reason } : {}),
    ...(!aiInject?.injected && aiInject?.errorCode ? { aiInjectErrorCode: aiInject.errorCode } : {}),
    ...(chosenMachine ? { machine: chosenMachine } : {}),
    ...(specSyncNote ? { specSyncNote } : {}),
    health,
    control: statusData?.control?.control || (statusData?.control?.userControl ? 'user' : 'agent'),
    userControl: Boolean(statusData?.control?.userControl),
    ...(statusData?.control?.userControl
      ? {
          controlNote: t(
            '当前云桌面处于人工接管状态，如需 Agent 操控请先确认用户已交还控制权（用户明确口头确认已交还时，可调用 clouddive_manage(operation="control", owner="agent") 接回）。',
            'Desktop is currently under human control. Ask the user to return control, or call clouddive_manage(operation="control", owner="agent") once the user explicitly confirms in chat.',
          ),
        }
      : {}),
    restoreFailed: Boolean(health.restoreFailed || statusData.restoreFailed),
    resolution: finalRes,
    cpus: actualCpus,
  };
  } catch (err) {
    bootLog.push('error', err instanceof Error ? err.message : String(err), { level: 'error', done: true, ok: false });
    throw err;
  }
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

async function opOpenViewer(cfg, args = {}, { callId, sessionId, sessionCtx, mobilePageId } = {}) {
  const target = resolveTargetProfile(cfg, args, sessionCtx);
  const vaultScope = getIsolatedVaultScope(target);
  const openInSidebar = args.openInSidebar !== false;
  let active;
  let ticket;
  try {
    active = await resolveActiveWorkspace(target, callId, { useCache: true });
    try {
      ticket = await mintViewerTicket(active.baseUrl, { mode: args.mode, callId, vaultScope });
    } catch (ticketErr) {
      if (active.fromCache) {
        forgetActiveWorkspace({ profileId: target.id, sn: active.sn, baseUrl: active.baseUrl });
        active = await resolveActiveWorkspace(target, callId, { useCache: false });
        ticket = await mintViewerTicket(active.baseUrl, { mode: args.mode, callId, vaultScope });
      } else {
        throw ticketErr;
      }
    }
  } catch (err) {
    if (args.autoWake !== false && err instanceof PluginError && (err.code === 'NOT_RUNNING' || err.code === 'NO_RUNNING_WORKSPACE')) {
      return opUp(
        cfg,
        {
          profile: target.id,
          repo: args.repo,
          backend: args.backend,
          branch: args.branch,
          mode: args.mode,
          openViewer: openInSidebar,
        },
        { callId, sessionId, sessionCtx, mobilePageId },
      );
    }
    throw err;
  }
  rememberActiveWorkspace(target.id, { sn: active.sn, baseUrl: active.baseUrl, backend: target.backend, label: target.label, repo: target.repo });
  const preview = openInSidebar
    ? await openSidebarPreview(ticket.viewerUrl, sessionId, mobilePageId, {
        baseUrl: active.baseUrl,
        sn: active.sn,
        mode: args.mode || '',
      })
    : null;

  let health = {};
  if (callId) {
    try {
      const hRes = await gatewayApi(active.baseUrl, 'GET', '/health', { timeoutMs: 8000, callId, vaultScope });
      if (hRes.status === 200) health = hRes.data || {};
    } catch {}
  }

  if (callId) {
    cardContexts.set(callId, {
      profile: target.id,
      label: target.label,
      backend: target.backend,
      repo: target.repo,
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
        profileId: target.id,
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
      'done',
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

async function opBrowseUrl(cfg, args = {}, { callId, sessionId, sessionCtx, mobilePageId } = {}) {
  const url = normalizeBrowseUrl(args.url);
  const target = resolveTargetProfile(cfg, args, sessionCtx);
  const vaultScope = getIsolatedVaultScope(target);
  let active = null;
  let startedNew = false;

  try {
    active = await resolveActiveWorkspace(target, callId, { useCache: true });
  } catch (err) {
    if (err?.code === 'NOT_RUNNING') {
      const booted = await opUp(cfg, { ...args, openViewer: false }, { callId, sessionId, sessionCtx, mobilePageId });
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
  const runNav = (cur) =>
    gatewayApi(cur.baseUrl, 'POST', '/viewer/browser/nav', {
      body: { action: 'goto', url },
      timeoutMs: 45000,
      callId,
      vaultScope,
    });
  try {
    let navRes;
    let navStale = false;
    try {
      navRes = await runNav(active);
      if (active.fromCache && isStaleGatewayResponse(navRes)) navStale = true;
    } catch (navErr) {
      if (active.fromCache && isStaleGatewayNetworkError(navErr)) {
        navStale = true;
      } else {
        throw navErr;
      }
    }
    if (navStale) {
      forgetActiveWorkspace({ profileId: target.id, sn: active.sn, baseUrl: active.baseUrl });
      try {
        active = await resolveActiveWorkspace(target, callId, { useCache: false });
      } catch (reErr) {
        if (reErr?.code === 'NOT_RUNNING') {
          const booted = await opUp(cfg, { ...args, openViewer: false }, { callId, sessionId, sessionCtx, mobilePageId });
          active = { sn: booted.sn, baseUrl: booted.baseUrl };
          startedNew = true;
        } else {
          throw reErr;
        }
      }
      navRes = await runNav(active);
    }
    if (navRes?.status === 200 && navRes.data?.ok) {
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
  const preview = await openSidebarPreview(ticket.viewerUrl, sessionId, mobilePageId, {
    baseUrl: active.baseUrl,
    sn: active.sn,
    forceFreshTicket: Boolean(startedNew),
  });
  rememberActiveWorkspace(target.id, { sn: active.sn, baseUrl: active.baseUrl, backend: target.backend, label: target.label, repo: target.repo });
  void publishStatusbarContribution({ waking: false, running: true, backend: target.backend, label: target.label });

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

async function opHandoff(cfg, args = {}, { callId, sessionId, sessionCtx, mobilePageId } = {}) {
  const target = resolveTargetProfile(cfg, args, sessionCtx);
  const vaultScope = getIsolatedVaultScope(target);
  let active;
  let startedNew = false;
  try {
    active = await resolveActiveWorkspace(target, callId, { useCache: true });
  } catch (err) {
    if (err?.code === 'NOT_RUNNING') {
      const booted = await opUp(cfg, { ...args, openViewer: false }, { callId, sessionId, sessionCtx, mobilePageId });
      active = { sn: booted.sn, baseUrl: booted.baseUrl };
      startedNew = true;
    } else {
      throw err;
    }
  }

  const refreshHandoffActive = async () => {
    forgetActiveWorkspace({ profileId: target.id, sn: active.sn, baseUrl: active.baseUrl });
    try {
      active = await resolveActiveWorkspace(target, callId, { useCache: false });
    } catch (reErr) {
      if (reErr?.code === 'NOT_RUNNING') {
        const booted = await opUp(cfg, { ...args, openViewer: false }, { callId, sessionId, sessionCtx, mobilePageId });
        active = { sn: booted.sn, baseUrl: booted.baseUrl };
        startedNew = true;
      } else {
        throw reErr;
      }
    }
  };

  const targetUrl = String(args.url || '').trim();
  if (targetUrl) {
    let nav;
    let navStale = false;
    try {
      nav = await gatewayApi(active.baseUrl, 'POST', '/browser', {
        body: { args: { action: 'open', url: targetUrl } },
        timeoutMs: 60000,
        callId,
        vaultScope,
      });
      if (active.fromCache && isStaleGatewayResponse(nav)) navStale = true;
    } catch (navErr) {
      if (active.fromCache && isStaleGatewayNetworkError(navErr)) {
        navStale = true;
      } else {
        throw navErr;
      }
    }
    if (navStale) {
      await refreshHandoffActive();
      nav = await gatewayApi(active.baseUrl, 'POST', '/browser', {
        body: { args: { action: 'open', url: targetUrl } },
        timeoutMs: 60000,
        callId,
        vaultScope,
      });
    }
    if (nav.status === 409) {
      await gatewayApi(active.baseUrl, 'POST', '/control', { body: { control: 'agent' }, callId, vaultScope });
      await gatewayApi(active.baseUrl, 'POST', '/browser', {
        body: { args: { action: 'open', url: targetUrl } },
        timeoutMs: 60000,
        callId,
        vaultScope,
      });
    }
  } else {
    // Even when url is omitted, bring the active browser tab visibly to front so the user never sees a stale tab.
    let focusStale = false;
    try {
      const focusRes = await gatewayApi(active.baseUrl, 'POST', '/browser', {
        body: { args: { action: 'focus_tab' } },
        timeoutMs: 8000,
        callId,
        vaultScope,
      });
      if (active.fromCache && isStaleGatewayResponse(focusRes)) focusStale = true;
    } catch (focusErr) {
      if (active.fromCache && isStaleGatewayNetworkError(focusErr)) focusStale = true;
    }
    if (focusStale) {
      await refreshHandoffActive();
      try {
        await gatewayApi(active.baseUrl, 'POST', '/browser', {
          body: { args: { action: 'focus_tab' } },
          timeoutMs: 8000,
          callId,
          vaultScope,
        });
      } catch {}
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
  rememberActiveWorkspace(target.id, { sn: active.sn, baseUrl: active.baseUrl, backend: target.backend, label: target.label, repo: target.repo });

  const openSidebar = cfg.auto_open_on_handoff !== false;
  const preview = openSidebar
    ? await openSidebarPreview(ticket.viewerUrl, sessionId, mobilePageId, {
        baseUrl: active.baseUrl,
        sn: active.sn,
        forceFreshTicket: Boolean(startedNew),
      })
    : null;

  try {
    await cindy.send({ type: 'notify', text: `${title}：${message.slice(0, 140)}`, tone: 'warning' });
  } catch {}

  if (callId) {
    cardContexts.set(callId, {
      profile: target.id,
      label: target.label,
      backend: target.backend,
      repo: target.repo,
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
      renderHandoffCard({ callId, profileId: target.id, label: target.label, title, message, url: targetUrl, viewerUrl: ticket.viewerUrl, state: 'waiting' }),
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
    const sliceMs = Math.floor(Math.min(25000, Math.max(2000, deadline - Date.now())));
    sendProgress(callId, 1, 2, t('等待你在云桌面完成操作并交还控制权…', 'Waiting for you to finish and return control…'));
    try {
      const waitRes = await gatewayApi(
        active.baseUrl,
        'GET',
        `/control/wait?until=agent&timeout=${sliceMs}`,
        { timeoutMs: sliceMs + 10000, callId, vaultScope },
      );
      if (waitRes.status === 200 && waitRes.data) {
        lastControl = waitRes.data;
        if (waitRes.data.matched || waitRes.data.control === 'agent') {
          matched = true;
          break;
        }
      } else if (waitRes.status === 401 || waitRes.status === 403) {
        break;
      } else {
        await sleep(1500);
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
        profileId: target.id,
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
  const vaultScope = getIsolatedVaultScope(target);
  const limit = Math.max(1, Math.min(10, Number(args.limit) || 6));
  const body = { query, limit };
  if (args.quiet || cfg.auto_overlay === false) body.quiet = true;
  const { res } = await invokeGatewayWithActiveCache(target, callId, (active) =>
    gatewayApi(active.baseUrl, 'POST', '/web-search', { body, timeoutMs: 30000, callId, vaultScope }),
  );
  if (res.status !== 200) {
    throw new PluginError('SEARCH_FAILED', t(`网关搜索失败（HTTP ${res.status}）。`, `Gateway web search failed (HTTP ${res.status}).`));
  }
  return res.data;
}

function compactBrowserToolOutput(out, action) {
  if (!out || typeof out !== 'object') return out;
  const resultObj = out.result && typeof out.result === 'object' ? out.result : out;
  const effAction = String(action || resultObj.action || '').trim().toLowerCase();

  // Keep full tab metadata only when explicitly listing tabs; otherwise deduplicate tabs/tabDetails vs tabsSummary.
  if (effAction !== 'tabs') {
    if (Array.isArray(resultObj.tabsSummary) || (resultObj.url && resultObj.title !== undefined)) {
      delete resultObj.tabs;
      delete resultObj.tabDetails;
    }
  }
  // snapshot already embeds numbered refs; avoid sending duplicate elements array.
  if (typeof resultObj.snapshot === 'string' && resultObj.snapshot) {
    delete resultObj.elements;
  }
  // For batch responses (including against older container images), strip repeated per-step tabsSummary and duplicate last-step context.
  if (effAction === 'batch' && Array.isArray(resultObj.results)) {
    let lastCtxIdx = -1;
    for (let i = 0; i < resultObj.results.length; i += 1) {
      const st = resultObj.results[i];
      if (!st || typeof st !== 'object') continue;
      delete st.tabsSummary;
      if (st.excerpt !== undefined || Array.isArray(st.elements)) {
        lastCtxIdx = i;
      }
    }
    if (lastCtxIdx >= 0) {
      const st = resultObj.results[lastCtxIdx];
      if (resultObj.excerpt !== undefined && st.excerpt === resultObj.excerpt) {
        delete st.excerpt;
      }
      if (Array.isArray(resultObj.elements) && Array.isArray(st.elements) && st.elements.length === resultObj.elements.length) {
        delete st.elements;
      }
    }
  }
  return out;
}

async function opBrowser(cfg, args = {}, { callId, sessionCtx } = {}) {
  const target = resolveTargetProfile(cfg, args, sessionCtx);
  const vaultScope = getIsolatedVaultScope(target);
  const payload = { ...args };
  delete payload.profile;
  delete payload.repo;
  delete payload.backend;
  delete payload.session_context;
  delete payload.cindy_ui;
  if (payload.quiet === undefined && cfg.auto_overlay === false) {
    payload.quiet = true;
  }
  const { active, res } = await invokeGatewayWithActiveCache(target, callId, (cur) =>
    gatewayApi(cur.baseUrl, 'POST', '/browser', {
      body: { args: payload },
      timeoutMs: vaultScope ? 115000 : 180000,
      callId,
      vaultScope,
    }),
  );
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
  return compactBrowserToolOutput(out, payload.action);
}

async function opDesktop(cfg, args = {}, { callId, sessionCtx } = {}) {
  const target = resolveTargetProfile(cfg, args, sessionCtx);
  const vaultScope = getIsolatedVaultScope(target);
  const payload = { ...args };
  delete payload.profile;
  delete payload.repo;
  delete payload.backend;
  delete payload.session_context;
  delete payload.cindy_ui;
  if (payload.quiet === undefined && cfg.auto_overlay === false) {
    payload.quiet = true;
  }
  const { active, res } = await invokeGatewayWithActiveCache(target, callId, (cur) =>
    gatewayApi(cur.baseUrl, 'POST', '/desktop', {
      body: { args: payload },
      timeoutMs: vaultScope ? 115000 : 180000,
      callId,
      vaultScope,
    }),
  );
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
  const vaultScope = getIsolatedVaultScope(target);
  const timeoutSec = Math.max(1, Math.min(300, Number(args.timeoutSeconds) || 120));
  const { res } = await invokeGatewayWithActiveCache(target, callId, (cur) =>
    gatewayApi(cur.baseUrl, 'POST', '/exec', {
      body: { command, cwd: args.cwd || '/workspace', timeoutMs: timeoutSec * 1000 },
      timeoutMs: vaultScope ? Math.min(115000, (timeoutSec + 10) * 1000) : Math.min(320000, (timeoutSec + 20) * 1000),
      callId,
      vaultScope,
    }),
  );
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
    forgetActiveWorkspace({ profileId: target.id });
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
  for (const w of toStop) {
    clearPreviewCookieCache({ profileId: target.id, sn: w.sn || '', baseUrl: w.baseUrl || '' });
  }
  clearPreviewCookieCache({ profileId: target.id });
  restartRequiredProfiles.delete(target.id);
  void publishStatusbarContribution({ waking: false, running: false, backend: target.backend, label: target.label });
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
  return opUp(cfg, hasNamedProfile ? { ...args, profile: target.id } : { ...args, repo: target.repo, backend: target.backend }, ctx);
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

  try {
    const priv = await verifyPrivateRepo(target, callId);
    checks.push({ id: 'repo_privacy', ok: true, detail: `${target.repo} (${priv.visibility})` });
  } catch (err) {
    checks.push({ id: 'repo_privacy', ok: false, code: err.code, detail: err.message });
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
  if (op === 'save') {
    const active = await resolveActiveWorkspace(target, callId, { sn: reqSn, useCache: false });
    return opSave(target, active, { force: parseStrictBoolean(args.force, 'force', false), restartChrome: true, willShutdown: false, reason: 'manual', callId });
  }
  if (op === 'set_resolution') {
    const cleanSpec = normalizeResolution(args.resolution);
    if (!cleanSpec) throw new PluginError('INVALID_ARGS', t('请提供目标分辨率 resolution（如 1920x1080）。', 'Provide target resolution (e.g. 1920x1080).'));
    const { res } = await invokeGatewayWithActiveCache(
      target,
      callId,
      (cur) => {
        const concreteRes = resolveConcreteResolution(cleanSpec, cur.cpus || target.cpus);
        return gatewayApi(cur.baseUrl, 'POST', '/resolution', { body: { resolution: concreteRes }, timeoutMs: 20000, callId, vaultScope });
      },
      { sn: reqSn },
    );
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
    if (owner === 'status') {
      const { res } = await invokeGatewayWithActiveCache(target, callId, (cur) => gatewayApi(cur.baseUrl, 'GET', '/status', { callId, vaultScope }), { sn: reqSn });
      const raw = res.data && typeof res.data === 'object' ? res.data : {};
      if (res.status !== 200 || raw.ok === false) {
        return {
          ok: false,
          status: res.status,
          error: raw.error || t(`查询控制态失败（HTTP ${res.status}）。`, `Failed to query control state (HTTP ${res.status}).`),
        };
      }
      const ctrlObj = raw.control && typeof raw.control === 'object' ? raw.control : null;
      const control =
        typeof ctrlObj?.control === 'string'
          ? ctrlObj.control
          : typeof raw.control === 'string'
            ? raw.control
            : raw.userControl === true
              ? 'user'
              : 'agent';
      const userControl =
        typeof ctrlObj?.userControl === 'boolean'
          ? ctrlObj.userControl
          : typeof raw.userControl === 'boolean'
            ? raw.userControl
            : control === 'user';
      const revision =
        typeof ctrlObj?.revision === 'number'
          ? ctrlObj.revision
          : typeof raw.revision === 'number'
            ? raw.revision
            : 0;
      const autoReturnMs =
        typeof ctrlObj?.autoReturnMs === 'number'
          ? ctrlObj.autoReturnMs
          : typeof raw.autoReturnMs === 'number'
            ? raw.autoReturnMs
            : undefined;
      return {
        ok: true,
        control,
        userControl,
        revision,
        ...(autoReturnMs !== undefined ? { autoReturnMs, autoReturnEnabled: autoReturnMs > 0 } : {}),
        ...(typeof raw.waitingCount === 'number' ? { waitingCount: raw.waitingCount } : {}),
        ...(typeof raw.interactiveWaitingCount === 'number' ? { interactiveWaitingCount: raw.interactiveWaitingCount } : {}),
      };
    }
    if (owner !== 'user' && owner !== 'agent') {
      throw new PluginError('INVALID_ARGS', t('owner 只能为 status / user / agent。', 'owner must be status, user, or agent.'));
    }
    const { res } = await invokeGatewayWithActiveCache(target, callId, (cur) => gatewayApi(cur.baseUrl, 'POST', '/control', { body: { control: owner }, callId, vaultScope }), { sn: reqSn });
    return res.data;
  }
  if (op === 'overlay') {
    const ov = args.overlay && typeof args.overlay === 'object' ? args.overlay : { type: 'list' };
    const ovType = String(ov.type || 'list').toLowerCase();
    if (ovType === 'list') {
      const { res } = await invokeGatewayWithActiveCache(target, callId, (cur) => gatewayApi(cur.baseUrl, 'GET', '/overlay', { callId, vaultScope }), { sn: reqSn });
      return res.data;
    }
    if (ovType === 'clear') {
      const q = ov.id ? `?id=${encodeURIComponent(ov.id)}` : '';
      const { res } = await invokeGatewayWithActiveCache(target, callId, (cur) => gatewayApi(cur.baseUrl, 'DELETE', `/overlay${q}`, { callId, vaultScope }), { sn: reqSn });
      return res.data;
    }
    const { res } = await invokeGatewayWithActiveCache(target, callId, (cur) => gatewayApi(cur.baseUrl, 'POST', '/overlay', { body: ov, callId, vaultScope }), { sn: reqSn });
    return res.data;
  }
  if (op === 'packages') {
    const pAct = String(args.packageAction || 'list').toLowerCase();
    if (pAct === 'list') {
      const { res } = await invokeGatewayWithActiveCache(target, callId, (cur) => gatewayApi(cur.baseUrl, 'GET', '/packages', { callId, vaultScope }), { sn: reqSn });
      return res.data;
    }
    if (pAct === 'sync') {
      const { res } = await invokeGatewayWithActiveCache(target, callId, (cur) => gatewayApi(cur.baseUrl, 'POST', '/packages/sync', { body: {}, timeoutMs: vaultScope ? 115000 : 180000, callId, vaultScope }), { sn: reqSn });
      return res.data;
    }
    const specs = Array.isArray(args.specs) ? args.specs.map((s) => String(s).trim()).filter(Boolean) : [];
    if (specs.length === 0) throw new PluginError('INVALID_ARGS', t('请提供至少一个软件包 spec（如 apt:htop）。', 'Provide at least one package spec (e.g. apt:htop).'));
    if (pAct === 'install') {
      const { res } = await invokeGatewayWithActiveCache(target, callId, (cur) => gatewayApi(cur.baseUrl, 'POST', '/packages/install', { body: { specs, persist: true }, timeoutMs: vaultScope ? 115000 : 180000, callId, vaultScope }), { sn: reqSn });
      return res.data;
    }
    if (pAct === 'remove') {
      const { res } = await invokeGatewayWithActiveCache(target, callId, (cur) => gatewayApi(cur.baseUrl, 'POST', '/packages/remove', { body: { specs, uninstall: false }, timeoutMs: vaultScope ? 115000 : 120000, callId, vaultScope }), { sn: reqSn });
      return res.data;
    }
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
      const { res: putRes } = await invokeGatewayWithActiveCache(
        target,
        callId,
        (cur) =>
          gatewayApi(cur.baseUrl, 'PUT', `/file?path=${encodeURIComponent(remotePath)}`, {
            body: readRes.result.content,
            headers: { 'Content-Type': 'application/octet-stream' },
            timeoutMs: 60000,
            callId,
            vaultScope,
          }),
        { sn: reqSn },
      );
      if (putRes.status < 200 || putRes.status >= 300) {
        throw new PluginError('UPLOAD_FAILED', t(`上传失败（HTTP ${putRes.status}）。`, `Upload failed (HTTP ${putRes.status}).`));
      }
      return { ok: true, direction: 'upload', localPath: readRes.result.localPath, remotePath, bytes: readRes.result.bytes };
    }
    if (fAct === 'download') {
      if (sessionCtx.workdir_is_read_only) {
        throw new PluginError('WORKDIR_READ_ONLY', t('当前会话工作目录为只读模式，禁止写入本机文件。', 'Current workdir is read-only; cannot write downloaded file.'));
      }
      const { res: dlRes } = await invokeGatewayWithActiveCache(
        target,
        callId,
        (cur) =>
          gatewayApi(cur.baseUrl, 'GET', `/file?path=${encodeURIComponent(remotePath)}`, {
            timeoutMs: 60000,
            callId,
            vaultScope,
          }),
        { sn: reqSn },
      );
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

  if (op === 'locale') {
    const rawAct = String(args.localeAction || '').trim().toLowerCase();
    const hasMut =
      args.lang !== undefined ||
      args.tz !== undefined ||
      args.viewerLang !== undefined ||
      args.searchEngine !== undefined ||
      args.chromeTranslate !== undefined;
    const action = rawAct || (hasMut ? 'set' : 'get');
    if (action !== 'get' && action !== 'set') {
      throw new PluginError('INVALID_ARGS', t('localeAction 仅支持 get 或 set。', 'localeAction must be get or set.'));
    }
    if (action === 'get') {
      const { res } = await invokeGatewayWithActiveCache(
        target,
        callId,
        (cur) => gatewayApi(cur.baseUrl, 'GET', '/desktop/locale', { callId, vaultScope }),
        { sn: reqSn },
      );
      if (res.status !== 200 || !res.data?.ok) {
        throw new PluginError('LOCALE_QUERY_FAILED', res.data?.error || t(`查询远程语言失败（HTTP ${res.status}）。`, `Failed to query remote locale (HTTP ${res.status}).`));
      }
      return res.data;
    }
    const payload = {
      applyToDesktop: args.applyToDesktop === undefined ? true : parseStrictBoolean(args.applyToDesktop, 'applyToDesktop', true),
    };
    if (typeof args.lang === 'string' && args.lang.trim()) payload.lang = args.lang.trim();
    if (typeof args.tz === 'string' && args.tz.trim()) payload.tz = args.tz.trim();
    if (typeof args.viewerLang === 'string' && args.viewerLang.trim()) payload.viewerLang = args.viewerLang.trim();
    if (typeof args.searchEngine === 'string' && args.searchEngine.trim()) payload.searchEngine = args.searchEngine.trim();
    if (args.chromeTranslate !== undefined) {
      payload.chromeTranslate = parseStrictBoolean(args.chromeTranslate, 'chromeTranslate', false);
    }
    if (Object.keys(payload).length <= 1) {
      throw new PluginError('INVALID_ARGS', t('locale set 至少需要提供 lang、tz、viewerLang、searchEngine 或 chromeTranslate 之一。', 'locale set requires at least one of lang, tz, viewerLang, searchEngine, or chromeTranslate.'));
    }
    const { res } = await invokeGatewayWithActiveCache(
      target,
      callId,
      (cur) => gatewayApi(cur.baseUrl, 'POST', '/desktop/locale', { body: payload, timeoutMs: 90000, callId, vaultScope }),
      { sn: reqSn },
    );
    if (res.status !== 200 || !res.data?.ok) {
      throw new PluginError('LOCALE_UPDATE_FAILED', res.data?.error || t(`同步远程语言失败（HTTP ${res.status}）。`, `Failed to sync remote locale (HTTP ${res.status}).`));
    }
    return res.data;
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

async function resolveGithubLoginSoft(backends, { callId } = {}) {
  if (!backends?.github?.ghCliAvailable && !backends?.github?.patReady) {
    return '';
  }
  if (cachedGithubLogin && Date.now() - cachedGithubLoginAt < GITHUB_LOGIN_CACHE_TTL_MS) {
    return cachedGithubLogin;
  }
  try {
    const userRes = await githubApi('GET', '/user', { callId, timeoutMs: 2500 });
    if (userRes?.status === 200 && userRes.data?.login) {
      cachedGithubLogin = String(userRes.data.login).trim();
      cachedGithubLoginAt = Date.now();
      return cachedGithubLogin;
    }
  } catch {}
  return cachedGithubLogin || '';
}

function buildHumanUiBackends(rawBackends, ghLogin = '') {
  const cnb = rawBackends?.cnb || {};
  const gh = rawBackends?.github || {};
  return {
    cnb: {
      tokenReady: Boolean(cnb.tokenReady),
      gitSyncReady: Boolean(cnb.gitSyncReady),
      hasProfile: Boolean(cnb.hasProfile),
      ready: Boolean(cnb.ready),
    },
    github: {
      ghCliAvailable: Boolean(gh.ghCliAvailable),
      patReady: Boolean(gh.patReady),
      login: String(ghLogin || gh.login || '').trim(),
      hasProfile: Boolean(gh.hasProfile),
      ready: Boolean(gh.ready),
    },
  };
}

function buildHumanNotConfiguredMessage({ backend = 'cnb', backends }) {
  const b = backend === 'github' ? 'github' : 'cnb';
  const cnb = backends?.cnb || {};
  const gh = backends?.github || {};
  const ghReady = Boolean(gh.ghCliAvailable || gh.patReady);
  const cnbReady = Boolean(cnb.tokenReady && cnb.gitSyncReady);
  const ghTag = gh.login ? ` (@${gh.login})` : '';

  if (b === 'cnb') {
    if (ghReady) {
      return t(
        `尚未配置 CNB 令牌。检测到你本机已登录 GitHub${ghTag}，可直接用当前 GitHub 一键启动，或先去插件详情页「配置」区保存 CNB 令牌。`,
        `CNB token isn't saved yet. Local GitHub${ghTag} is ready—launch directly with GitHub, or save a CNB token in the plugin's Settings section.`,
      );
    }
    if (cnb.tokenReady && !cnb.gitSyncReady) {
      return t(
        'CNB 令牌需要重新保存一次以启用建仓权限。请前往插件详情页「配置」区或「CloudDive 控制台」重新保存后点击「重新连接」。',
        'Please re-save your CNB token once in the plugin Settings section or CloudDive Console, then click Reconnect.',
      );
    }
    return t(
      '首次使用只需一步：前往插件详情页「配置」区（或点上方「使用」打开「CloudDive 控制台」）保存 CNB 令牌，回来点「重新连接」即可开机。',
      'One quick step to get started: save your CNB token in the plugin Settings section (or click Use for CloudDive Console), then click Reconnect.',
    );
  }
  if (cnbReady) {
    return t(
      '尚未检测到本机 GitHub 登录，但你的 CNB 令牌已就绪，可直接改用 CNB（国内免费直连）一键启动。',
      'No local GitHub login was found, but your CNB token is ready—launch directly with CNB instead.',
    );
  }
  return t(
    '尚未检测到 GitHub 登录。可在本机登录 GitHub，或前往插件详情页「配置」区填入备用 PAT / 改用 CNB（国内免费直连）。',
    'No GitHub login detected. Sign in locally with gh, save a fallback PAT, or switch to CNB in the plugin Settings section.',
  );
}

const AGENT_DIRECTIVE_LEAK_RE = /connect_account|get_settings_link|clouddive_up|clouddive_manage|clouddive_status|严禁对\s*CNB|NEVER\s+call\s+connect_account/i;

function sanitizeUiErrorMessage(rawMessage, code, { backend = 'cnb', backends = null } = {}) {
  if (code === 'PROFILE_NOT_CONFIGURED') {
    return buildHumanNotConfiguredMessage({ backend, backends });
  }
  const msg = String(rawMessage || '').trim();
  if (!msg || AGENT_DIRECTIVE_LEAK_RE.test(msg)) {
    if (code === 'CREDENTIALS_MISSING' || code === 'CNB_TOKEN_INVALID' || code === 'GITHUB_AUTH_FAILED') {
      return t(
        '云平台凭证尚未就绪或已失效，请前往插件详情页「配置」区或「CloudDive 控制台」更新令牌后重试。',
        'Cloud credentials are missing or expired. Update your token in the plugin Settings section or CloudDive Console, then retry.',
      );
    }
    return t(
      '云桌面暂未就绪，请前往插件详情页「配置」区检查连接后点击重试。',
      'Cloud desktop is not ready yet. Check your connection in the plugin Settings section and retry.',
    );
  }
  return msg;
}

function buildHumanUiNextStep({ backend = 'cnb', backends, userMessage }) {
  const ghReady = Boolean(backends?.github?.ghCliAvailable || backends?.github?.patReady);
  const cnbReady = Boolean(backends?.cnb?.tokenReady && backends?.cnb?.gitSyncReady);
  const code =
    backend === 'cnb'
      ? !backends?.cnb?.tokenReady
        ? 'SETUP_CNB_TOKEN'
        : !backends?.cnb?.gitSyncReady
          ? 'ENABLE_CNB_GIT_SYNC'
          : 'INIT_PRIVATE_REPO'
      : !ghReady
        ? 'SETUP_GITHUB_CREDENTIALS'
        : 'INIT_PRIVATE_REPO';
  return {
    code,
    recommendedBackend: !cnbReady && ghReady ? 'github' : backend,
    summary: userMessage,
  };
}

async function opUiState(cfg, args = {}, { callId, sessionCtx } = {}) {
  const effectiveCtx = sessionCtx || {
    session_id: args.sessionId || '',
    workdir: args.workingDir || '',
  };
  const profiles = (cfg.profiles || []).map((p) => {
    const vMode = p.vaultMode === 'isolated' ? 'isolated' : 'inherit';
    const cpus = normalizeCpus(p.cpus ?? cfg.default_cpus ?? 4, 4);
    const resolution = p.resolution || cfg.default_resolution || DEFAULT_RESOLUTION;
    const fpsMode = normalizeFpsModePlugin(p.fpsMode);
    const autoFps = computeAdaptiveFpsPlugin(cpus, resolution);
    const effectiveFps = resolveEffectiveFpsPlugin(fpsMode, cpus, resolution);
    const cached = knownActiveWorkspaces.get(p.id);
    const cachedAlive = Boolean(cached && Date.now() - cached.verifiedAt < KNOWN_ACTIVE_WORKSPACE_TTL_MS);
    return {
      id: p.id,
      label: p.label || p.id,
      backend: p.backend || 'cnb',
      repo: p.repo,
      cpus,
      resolution,
      fpsMode,
      autoFps,
      effectiveFps,
      running: cachedAlive,
      vaultMode: vMode,
      vaultScope: vMode === 'isolated' ? (p.vaultScope || '') : DEFAULT_VAULT_SCOPE,
      isDefault: p.id === cfg.defaultProfileId,
      restartRequired: restartRequiredProfiles.has(p.id),
      sessionBinding: p.sessionBinding || '',
    };
  });

  if (profiles.length === 0) {
    let backends = buildHumanUiBackends(null, '');
    let userMessage = '';
    let nextStep = null;
    try {
      const diag = await buildReadinessDiagnostics(cfg, args);
      const ghLogin = await resolveGithubLoginSoft(diag.backends, { callId });
      backends = buildHumanUiBackends(diag.backends, ghLogin);
      userMessage = buildHumanNotConfiguredMessage({ backend: diag.preferredBackend, backends });
      nextStep = buildHumanUiNextStep({ backend: diag.preferredBackend, backends, userMessage });
    } catch {
      userMessage = buildHumanNotConfiguredMessage({ backend: cfg.default_backend || 'cnb', backends });
      nextStep = buildHumanUiNextStep({ backend: cfg.default_backend || 'cnb', backends, userMessage });
    }
    void publishStatusbarContribution({ running: false, onlineCount: 0, autoDot: cfg.statusbar_auto_dot !== false, label: '' });
    return {
      ok: true,
      configured: false,
      defaultBackend: cfg.default_backend || 'cnb',
      defaultProfileId: '',
      panelTheme: cfg.panel_theme || 'auto',
      statusbarAutoDot: cfg.statusbar_auto_dot !== false,
      onlineCount: 0,
      activeProfile: null,
      profiles: [],
      running: false,
      presets: PRESET_RESOLUTIONS,
      backends,
      userMessage,
      nextStep,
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
  try {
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
  }

  const isRunning = Boolean(ws);
  if (isRunning && ws?.baseUrl) {
    rememberActiveWorkspace(target.id, { sn: ws.sn, baseUrl: ws.baseUrl, backend: target.backend, label: target.label, repo: target.repo });
  } else if (!statusError) {
    knownActiveWorkspaces.delete(target.id);
  }
  const activeEntry = profiles.find((x) => x.id === target.id);
  if (activeEntry) activeEntry.running = isRunning;

  // When scanning multi-profile panel state (includeAllStatus: true), refresh peer online dots in parallel (bounded to 6)
  if (args.includeAllStatus === true && profiles.length > 1) {
    const peers = profiles.filter((x) => x.id !== target.id).slice(0, 5);
    await Promise.all(
      peers.map(async (peer) => {
        try {
          const pt = resolveTargetProfile(cfg, { profile: peer.id });
          const { running: pr } = await listRunningWorkspaces(pt, callId);
          const peerUp = pr.length > 0;
          peer.running = peerUp;
          if (peerUp && pr[0]?.baseUrl) {
            rememberActiveWorkspace(peer.id, { sn: pr[0].sn, baseUrl: pr[0].baseUrl, backend: pt.backend, label: pt.label, repo: pt.repo });
          } else {
            knownActiveWorkspaces.delete(peer.id);
          }
        } catch {}
      }),
    );
  }
  const onlineCount = profiles.filter((x) => x.running).length;
  const defSummary = profiles.find((x) => x.isDefault) || activeEntry || profiles[0];
  void publishStatusbarContribution({
    running: onlineCount > 0,
    onlineCount,
    autoDot: cfg.statusbar_auto_dot !== false,
    backend: (isRunning ? target.backend : defSummary?.backend) || target.backend,
    label: (isRunning ? target.label : defSummary?.label) || target.label,
  });

  const activeCpus = Number(gatewayStatus?.cpus || health?.cpus || target.cpus || 4);
  const activeRes = health?.resolution || gatewayStatus?.resolution || target.resolution;
  const activeFpsMode = normalizeFpsModePlugin(health?.fpsMode ?? activeEntry?.fpsMode ?? 'auto');
  const activeAutoFps = Number(health?.autoFps) || computeAdaptiveFpsPlugin(activeCpus, activeRes);
  const activeEffFps = Number(health?.fps) || resolveEffectiveFpsPlugin(activeFpsMode, activeCpus, activeRes);

  return {
    ok: true,
    configured: true,
    defaultBackend: cfg.default_backend || 'cnb',
    defaultProfileId: cfg.defaultProfileId || '',
    boundDesktopProfileId: boundDesktopProfileId || cfg.defaultProfileId || '',
    panelTheme: cfg.panel_theme || 'auto',
    statusbarAutoDot: cfg.statusbar_auto_dot !== false,
    onlineCount,
    profileStrategy: cfg.profile_strategy || 'default',
    profiles,
    activeProfile: {
      id: target.id,
      label: target.label,
      backend: target.backend,
      repo: target.repo,
      vaultMode: target.vaultMode,
      vaultScope: target.vaultScope,
      cpus: activeCpus,
      resolution: activeRes,
      fpsMode: activeFpsMode,
      autoFps: activeAutoFps,
      effectiveFps: activeEffFps,
      resolutionSwitchable: Boolean(health?.resolutionSwitchable),
      displayBackend: health?.displayBackend || '',
      restoreFailed: Boolean(health?.restoreFailed),
      restartRequired: restartRequiredProfiles.has(target.id),
      sn: ws?.sn || '',
      idleText: isRunning ? formatIdleMinutes(gatewayStatus?.idleMs ?? health?.idleMs, gatewayStatus?.idleTimeoutMs ?? health?.idleTimeoutMs) : '',
    },
    running: isRunning,
    presets: PRESET_RESOLUTIONS,
    ...(statusError ? { statusError } : {}),
  };
}

async function opUiAction(cfg, args = {}, { callId, sessionId, sessionCtx, mobilePageId } = {}) {
  const act = String(args.action || '').trim().toLowerCase();
  const hostUiSessionId = typeof args.cindy_ui?.sessionId === 'string' && args.cindy_ui.sessionId.trim() ? args.cindy_ui.sessionId.trim() : '';
  const effSessionId = String(args.sessionId || hostUiSessionId || sessionId || '').trim() || undefined;
  const fromHostButton = Boolean((args.cindy_ui && typeof args.cindy_ui === 'object') || !args.profile);
  const ctx = { callId, sessionId: effSessionId, sessionCtx, mobilePageId };

  if (act === 'browse') {
    return opBrowseUrl(cfg, { profile: args.profile, repo: args.repo, backend: args.backend, branch: args.branch, url: args.url }, ctx);
  }
  if (act === 'ensure_live') {
    // Dedicated zero-cooldown fast-path for ui/desktop-live.html (never calls cindy.preview -> zero 5s RATE_LIMITED!)
    const effectiveArgs =
      !args.profile && !args.repo && boundDesktopProfileId && (cfg.profiles || []).some((p) => p.id === boundDesktopProfileId)
        ? { ...args, profile: boundDesktopProfileId }
        : args;
    const ensureKey = `${String(effectiveArgs.profile || '').trim()}::${String(effectiveArgs.repo || '').trim()}::${effectiveArgs.createNew === true ? 'new' : ''}`;
    const existingEnsure = inFlightUiEnsureLive.get(ensureKey);
    if (existingEnsure) {
      return existingEnsure;
    }
    const runEnsure = (async () => {
      const canTryFastPath = Array.isArray(cfg.profiles) && cfg.profiles.length > 0 && !effectiveArgs.repo && effectiveArgs.createNew !== true;
      if (canTryFastPath) {
        let fastTarget = null;
        try {
          fastTarget = resolveTargetProfile(cfg, effectiveArgs, sessionCtx);
        } catch {}
        const hasPendingObs = fastTarget ? getProfileObligations(cfg, fastTarget.id).length > 0 : true;
        if (fastTarget && !hasPendingObs) {
          const fastVaultScope = getIsolatedVaultScope(fastTarget);
          const cached = knownActiveWorkspaces.get(fastTarget.id);
          if (cached && Date.now() - cached.verifiedAt < KNOWN_ACTIVE_WORKSPACE_TTL_MS) {
            try {
              const tk = await mintViewerTicket(cached.baseUrl, { vaultScope: fastVaultScope, timeoutMs: 8000 });
              rememberActiveWorkspace(fastTarget.id, cached);
              void publishStatusbarContribution({ waking: false, running: true, backend: fastTarget.backend, label: fastTarget.label });
              return {
                ok: true,
                profile: fastTarget.id,
                backend: fastTarget.backend,
                repo: fastTarget.repo,
                sn: cached.sn,
                baseUrl: cached.baseUrl,
                viewerUrl: tk.viewerUrl,
                startedNew: false,
                fastOpened: true,
              };
            } catch {
              clearPreviewCookieCache({ profileId: fastTarget.id, sn: cached.sn, baseUrl: cached.baseUrl });
            }
          }
          try {
            const { running } = await listRunningWorkspaces(fastTarget, callId);
            if (running.length > 0 && running[0]?.baseUrl) {
              const w0 = running[0];
              const tk = await mintViewerTicket(w0.baseUrl, { vaultScope: fastVaultScope, timeoutMs: 8000 });
              rememberActiveWorkspace(fastTarget.id, {
                sn: w0.sn,
                baseUrl: w0.baseUrl,
                backend: fastTarget.backend,
                label: fastTarget.label,
                repo: fastTarget.repo,
              });
              void publishStatusbarContribution({ waking: false, running: true, backend: fastTarget.backend, label: fastTarget.label });
              return {
                ok: true,
                profile: fastTarget.id,
                backend: fastTarget.backend,
                repo: fastTarget.repo,
                sn: w0.sn,
                baseUrl: w0.baseUrl,
                viewerUrl: tk.viewerUrl,
                startedNew: false,
                fastOpened: true,
              };
            }
          } catch {}
        }
      }
      void publishStatusbarContribution({ waking: true });
      try {
        return await opUp(
          cfg,
          {
            profile: effectiveArgs.profile,
            repo: effectiveArgs.repo,
            backend: effectiveArgs.backend,
            branch: effectiveArgs.branch,
            ...(effectiveArgs.createNew === true ? { createNew: true } : {}),
            openViewer: false,
          },
          ctx,
        );
      } finally {
        if (lastStatusbarSummary.waking) {
          void publishStatusbarContribution({ waking: false });
        }
      }
    })();
    inFlightUiEnsureLive.set(ensureKey, runEnsure);
    try {
      return await runEnsure;
    } finally {
      if (inFlightUiEnsureLive.get(ensureKey) === runEnsure) {
        inFlightUiEnsureLive.delete(ensureKey);
      }
    }
  }
  if (act === 'up') {
    if (args.openViewer === false) {
      void publishStatusbarContribution({ waking: true });
      try {
        return await opUp(
          cfg,
          {
            profile: args.profile,
            repo: args.repo,
            backend: args.backend,
            branch: args.branch,
            ...(args.createNew === true ? { createNew: true } : {}),
            autoBootstrap: args.autoBootstrap !== false,
            openViewer: false,
          },
          ctx,
        );
      } finally {
        if (lastStatusbarSummary.waking) {
          void publishStatusbarContribution({ waking: false });
        }
      }
    }
    const dedupeKey = `${effSessionId || '__fg__'}::${String(args.profile || '').trim()}`;
    const existingFlight = inFlightUiQuickOpen.get(dedupeKey);
    if (existingFlight) {
      return existingFlight;
    }
    const runQuickUp = (async () => {
      const emitPreviewFeedback = async (booted) => {
        if (!fromHostButton) return;
        if (booted?.previewOpened === false) {
          const errCode = String(booted.previewErrorCode || '');
          const tip =
            errCode === 'HOST_NOT_READY'
              ? t(
                  '新对话请先发送一条消息创建会话后再点右上角展开云桌面，或点左侧「CloudDive」进入工作台。',
                  'Send a message to start the chat before opening the sidebar preview, or open CloudDive from the left navigation.',
                )
              : errCode === 'RATE_LIMITED'
                ? t('点击太快啦，请稍等 5 秒后再点打开云桌面。', 'Clicked too quickly — wait 5 seconds and try again.')
                : t(
                    `云桌面已就绪，但当前页无法自动展开右侧栏（${booted.previewMessage || errCode || 'HOST_NOT_READY'}）。`,
                    `CloudDive desktop is ready, but preview could not open here (${booted.previewMessage || errCode || 'HOST_NOT_READY'}).`,
                  );
          try {
            await cindy.send({
              type: 'notify',
              text: tip,
              tone: 'warning',
              ...(mobilePageId ? { mobilePageId } : {}),
            });
          } catch {}
        } else if (booted?.startedNew) {
          try {
            await cindy.send({
              type: 'notify',
              text: t('云桌面已重新唤醒并在右侧栏展开。', 'CloudDive desktop woke up and opened in the sidebar.'),
              tone: 'info',
              ...(mobilePageId ? { mobilePageId } : {}),
            });
          } catch {}
        }
      };

      try {
        // Instant fast-path for already-running desktops (0 Worker lock, 0 CNB verify, 0 false "唤醒中…" flash!)
        const canTryFastPath =
          Array.isArray(cfg.profiles) &&
          cfg.profiles.length > 0 &&
          !args.repo;
        if (canTryFastPath) {
          let fastTarget = null;
          try {
            fastTarget = resolveTargetProfile(cfg, args, sessionCtx);
          } catch {}
          const hasPendingObs = fastTarget ? getProfileObligations(cfg, fastTarget.id).length > 0 : true;
          if (fastTarget && !hasPendingObs) {
            const fastVaultScope = getIsolatedVaultScope(fastTarget);
            let fastActive = null;
            const cached = knownActiveWorkspaces.get(fastTarget.id);
            const cacheFresh = Boolean(cached && Date.now() - cached.verifiedAt < KNOWN_ACTIVE_WORKSPACE_TTL_MS);

            // 1A: Ultra-fast <10ms path when running desktop was recently verified AND desktop cookie is already seeded!
            if (
              cacheFresh &&
              !mobilePageId &&
              Date.now() - cached.verifiedAt < KNOWN_ACTIVE_FAST_VERIFY_MS &&
              hasSeededPreviewCookie({ baseUrl: cached.baseUrl, sn: cached.sn, sessionId: effSessionId })
            ) {
              const cleanUrl = buildCleanViewerUrl(cached.baseUrl);
              const preview = await openSidebarPreview(cleanUrl, effSessionId, '', {
                baseUrl: cached.baseUrl,
                sn: cached.sn,
              });
              void publishStatusbarContribution({ waking: false, running: true, backend: fastTarget.backend, label: fastTarget.label });
              // Silent background liveness check so stale cache auto-evicts if container just slept
              void gatewayApi(cached.baseUrl, 'GET', '/health', { timeoutMs: 4000, vaultScope: fastVaultScope })
                .then((hRes) => {
                  if (hRes.status === 200 && hRes.data?.ready) {
                    rememberActiveWorkspace(fastTarget.id, cached);
                  } else {
                    clearPreviewCookieCache({ profileId: fastTarget.id, sn: cached.sn, baseUrl: cached.baseUrl });
                  }
                })
                .catch(() => {
                  clearPreviewCookieCache({ profileId: fastTarget.id, sn: cached.sn, baseUrl: cached.baseUrl });
                });
              const fastOut = {
                ok: true,
                profile: fastTarget.id,
                backend: fastTarget.backend,
                repo: fastTarget.repo,
                sn: cached.sn,
                baseUrl: cached.baseUrl,
                viewerUrl: cleanUrl,
                startedNew: false,
                fastOpened: true,
                previewOpened: Boolean(preview?.ok),
                ...(preview && !preview.ok
                  ? { previewErrorCode: preview.errorCode || 'HOST_NOT_READY', previewMessage: preview.message || '' }
                  : {}),
              };
              await emitPreviewFeedback(fastOut);
              return fastOut;
            }

            // 1B: Hot cache hit needing fresh ticket (e.g. brand-new conversation!) -> 1 fast gateway call (~150ms)
            if (cacheFresh) {
              try {
                const tk = await mintViewerTicket(cached.baseUrl, { vaultScope: fastVaultScope, timeoutMs: 8000 });
                rememberActiveWorkspace(fastTarget.id, cached);
                fastActive = { sn: cached.sn, baseUrl: cached.baseUrl, ticket: tk };
              } catch {
                clearPreviewCookieCache({ profileId: fastTarget.id, sn: cached.sn, baseUrl: cached.baseUrl });
              }
            }

            // 1C: Cold plugin restart (empty hot cache) -> 1 lightweight running check before ever showing "唤醒中…"
            if (!fastActive) {
              try {
                const { running } = await listRunningWorkspaces(fastTarget, callId);
                if (running.length > 0 && running[0]?.baseUrl) {
                  const w0 = running[0];
                  const tk = await mintViewerTicket(w0.baseUrl, { vaultScope: fastVaultScope, timeoutMs: 8000 });
                  rememberActiveWorkspace(fastTarget.id, {
                    sn: w0.sn,
                    baseUrl: w0.baseUrl,
                    backend: fastTarget.backend,
                    label: fastTarget.label,
                    repo: fastTarget.repo,
                  });
                  fastActive = { sn: w0.sn, baseUrl: w0.baseUrl, ticket: tk };
                }
              } catch {}
            }

            if (fastActive) {
              const preview = await openSidebarPreview(fastActive.ticket.viewerUrl, effSessionId, mobilePageId, {
                baseUrl: fastActive.baseUrl,
                sn: fastActive.sn,
              });
              void publishStatusbarContribution({ waking: false, running: true, backend: fastTarget.backend, label: fastTarget.label });
              const fastOut = {
                ok: true,
                profile: fastTarget.id,
                backend: fastTarget.backend,
                repo: fastTarget.repo,
                sn: fastActive.sn,
                baseUrl: fastActive.baseUrl,
                viewerUrl: fastActive.ticket.viewerUrl,
                startedNew: false,
                fastOpened: true,
                previewOpened: Boolean(preview?.ok),
                ...(preview && !preview.ok
                  ? { previewErrorCode: preview.errorCode || 'HOST_NOT_READY', previewMessage: preview.message || '' }
                  : {}),
              };
              await emitPreviewFeedback(fastOut);
              return fastOut;
            }
          }
        }

        // Only show "唤醒中…" when desktop is genuinely sleeping / unconfigured and needs full opUp boot!
        void publishStatusbarContribution({ waking: true });
        const booted = await opUp(
          cfg,
          { profile: args.profile, repo: args.repo, backend: args.backend, branch: args.branch, openViewer: true },
          ctx,
        );
        await emitPreviewFeedback(booted);
        return booted;
      } catch (err) {
        if (fromHostButton) {
          const msgText = err instanceof Error ? err.message : String(err);
          try {
            await cindy.send({
              type: 'notify',
              text: t(`无法打开云桌面：${msgText.slice(0, 140)}`, `Could not open CloudDive: ${msgText.slice(0, 140)}`),
              tone: 'warning',
              ...(mobilePageId ? { mobilePageId } : {}),
            });
          } catch {}
        }
        throw err;
      } finally {
        if (lastStatusbarSummary.waking) {
          void publishStatusbarContribution({ waking: false });
        }
        if (inFlightUiQuickOpen.get(dedupeKey) === runQuickUp) {
          inFlightUiQuickOpen.delete(dedupeKey);
        }
      }
    })();
    inFlightUiQuickOpen.set(dedupeKey, runQuickUp);
    return runQuickUp;
  }
  if (act === 'open_viewer') {
    return opOpenViewer(cfg, { profile: args.profile, repo: args.repo, backend: args.backend, branch: args.branch, openInSidebar: true, autoWake: true }, ctx);
  }
  if (act === 'set_resolution') {
    return opManage(cfg, { operation: 'set_resolution', profile: args.profile, repo: args.repo, backend: args.backend, branch: args.branch, resolution: args.resolution }, ctx);
  }
  if (act === 'update_spec') {
    return opManage(
      cfg,
      {
        operation: 'update_spec',
        profile: args.profile,
        repo: args.repo,
        backend: args.backend,
        branch: args.branch,
        ...(args.cpus !== undefined ? { cpus: args.cpus } : {}),
        ...(args.resolution !== undefined ? { resolution: args.resolution } : {}),
        ...(args.fpsMode !== undefined ? { fpsMode: args.fpsMode } : {}),
      },
      ctx,
    );
  }
  if (act === 'archives') {
    return opManage(cfg, { operation: 'archives', profile: args.profile, repo: args.repo, backend: args.backend, branch: args.branch }, ctx);
  }
  if (act === 'doctor') {
    return opDoctor(cfg, { profile: args.profile, repo: args.repo, backend: args.backend }, ctx);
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
        openViewer: args.openViewer !== false,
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
  const parts = actionStr.split(':');
  const action = parts[0] || '';
  const ctxKey = parts[1] ? decodeURIComponent(parts[1]) : msg.callId;
  const encodedProfileId = parts[2] ? decodeCardActionProfile(parts[2]) : '';
  let cardCtx = cardContexts.get(ctxKey) || cardContexts.get(msg.callId);
  let recoveredCfg = null;

  // Survive on-demand plugin sleep / hot-update / restart: rehydrate card context from /kv profile metadata
  if (!cardCtx) {
    try {
      recoveredCfg = await readKvConfig();
      const profiles = Array.isArray(recoveredCfg?.profiles) ? recoveredCfg.profiles : [];
      const matchedProf = encodedProfileId
        ? profiles.find((p) => p && p.id === encodedProfileId) || null
        : action === 'open_viewer' && profiles.length === 1
          ? profiles[0]
          : null;
      if (matchedProf) {
        const resolvedTarget = resolveTargetProfile(recoveredCfg, { profile: matchedProf.id });
        cardCtx = {
          profile: resolvedTarget.id,
          label: resolvedTarget.label,
          backend: resolvedTarget.backend,
          repo: resolvedTarget.repo,
          branch: resolvedTarget.branch || DEFAULT_BRANCH,
          port: resolvedTarget.port || DEFAULT_PORT,
          vaultMode: resolvedTarget.vaultMode,
          vaultScope: resolvedTarget.vaultScope,
          sn: '',
          baseUrl: '',
          viewerUrl: '',
          sessionId: msg.sessionId || undefined,
          kind: 'desktop',
        };
      }
    } catch {}
  }

  if (!cardCtx) {
    ack('rejected', t('该卡片上下文已过期，请刷新状态或重新打开云桌面。', 'Card context expired. Refresh status or reopen desktop.'));
    return;
  }

  ack('accepted');
  const target = {
    id: cardCtx.profile,
    label: cardCtx.label,
    backend: cardCtx.backend,
    repo: cardCtx.repo,
    branch: cardCtx.branch || DEFAULT_BRANCH,
    port: cardCtx.port || DEFAULT_PORT,
    stateTag: DEFAULT_STATE_TAG,
    vaultMode: cardCtx.vaultMode === 'isolated' ? 'isolated' : 'inherit',
    vaultScope: cardCtx.vaultMode === 'isolated' ? cardCtx.vaultScope : DEFAULT_VAULT_SCOPE,
  };
  const vaultScope = getIsolatedVaultScope(target);

  try {
    if (action === 'open_viewer') {
      let ticket = null;
      if (cardCtx.baseUrl) {
        try {
          ticket = await mintViewerTicket(cardCtx.baseUrl, { vaultScope });
        } catch {}
      }
      if (!ticket) {
        try {
          const active = await resolveActiveWorkspace(target);
          cardCtx.sn = active.sn;
          cardCtx.baseUrl = active.baseUrl;
          ticket = await mintViewerTicket(active.baseUrl, { vaultScope });
        } catch (err) {
          if (err instanceof PluginError && (err.code === 'NOT_RUNNING' || err.code === 'NO_RUNNING_WORKSPACE')) {
            const cfgForWake = recoveredCfg || (await readKvConfig());
            void publishStatusbarContribution({ waking: true });
            let booted;
            try {
              booted = await opUp(
                cfgForWake,
                { profile: target.id, openViewer: true },
                { sessionId: msg.sessionId || cardCtx.sessionId, mobilePageId: msg.mobilePageId },
              );
            } catch (wakeErr) {
              void publishStatusbarContribution({ waking: false });
              throw wakeErr;
            }
            cardCtx.sn = booted.sn || '';
            cardCtx.baseUrl = booted.baseUrl || '';
            cardCtx.viewerUrl = booted.viewerUrl || '';
            if (ctxKey) cardContexts.set(ctxKey, cardCtx);
            if (msg.callId && cardCtx.kind !== 'handoff') {
              updateCard(
                msg.callId,
                renderDesktopCard({
                  callId: msg.callId,
                  profileId: target.id,
                  label: cardCtx.label,
                  repo: cardCtx.repo,
                  backend: cardCtx.backend,
                  sn: cardCtx.sn,
                  resolution: booted.resolution || '',
                  cpus: booted.cpus || 0,
                  displayBackend: booted.displayBackend || '',
                  restoreFailed: Boolean(booted.restoreFailed),
                  idleText: '',
                  viewerUrl: cardCtx.viewerUrl,
                  running: true,
                  note: t('已自动重新唤醒，当前链接已刷新。', 'Auto-waked desktop and refreshed link.'),
                }),
                195,
                'done',
              );
            }
            if (!booted.previewOpened) {
              ack('rejected', t('云桌面已唤醒，但无法自动打开预览，请点击「浏览器打开 ↗」。', 'Desktop woke up, but preview could not open; use Browser link.'));
              return;
            }
            ack('done');
            return;
          }
          throw err;
        }
      }
      cardCtx.viewerUrl = ticket.viewerUrl;
      if (ctxKey) cardContexts.set(ctxKey, cardCtx);
      const prev = await openSidebarPreview(ticket.viewerUrl, msg.sessionId || cardCtx.sessionId, msg.mobilePageId, {
        baseUrl: cardCtx.baseUrl,
        sn: cardCtx.sn || '',
      });
      if (msg.callId && cardCtx.kind !== 'handoff') {
        updateCard(
          msg.callId,
          renderDesktopCard({
            callId: msg.callId,
            profileId: target.id,
            label: cardCtx.label,
            repo: cardCtx.repo,
            backend: cardCtx.backend,
            sn: cardCtx.sn || '',
            resolution: '',
            cpus: 0,
            displayBackend: '',
            restoreFailed: false,
            idleText: '',
            viewerUrl: ticket.viewerUrl,
            running: true,
          }),
          180,
          'done',
        );
      }
      if (!prev?.ok) {
        ack('rejected', t('无法自动打开云桌面预览，请点击「浏览器打开 ↗」。', 'Could not open desktop preview; use Browser link.'));
        return;
      }
      ack('done');
      return;
    }

    if (!cardCtx.baseUrl) {
      const active = await resolveActiveWorkspace(target);
      cardCtx.sn = active.sn;
      cardCtx.baseUrl = active.baseUrl;
    }

    if (action === 'return_control') {
      await gatewayApi(cardCtx.baseUrl, 'POST', '/control', { body: { control: 'agent' }, vaultScope });
      await gatewayApi(cardCtx.baseUrl, 'DELETE', '/overlay?id=handoff-callout', { vaultScope }).catch(() => {});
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
      const saved = await opSave(target, { sn: cardCtx.sn, baseUrl: cardCtx.baseUrl }, { reason: 'card-save' });
      const hRes = await gatewayApi(cardCtx.baseUrl, 'GET', '/health', { timeoutMs: 8000, vaultScope }).catch(() => ({ data: {} }));
      updateCard(
        msg.callId,
        renderDesktopCard({
          callId: msg.callId,
          profileId: target.id,
          label: cardCtx.label,
          repo: cardCtx.repo,
          backend: cardCtx.backend,
          sn: cardCtx.sn,
          resolution: hRes.data?.resolution || DEFAULT_RESOLUTION,
          displayBackend: hRes.data?.displayBackend || '',
          restoreFailed: Boolean(hRes.data?.restoreFailed),
          idleText: formatIdleMinutes(hRes.data?.idleMs, hRes.data?.idleTimeoutMs),
          viewerUrl: cardCtx.viewerUrl,
          running: true,
          note: t(`已加密存档：${saved.archive || '最新快照'}`, `Encrypted save complete: ${saved.archive || 'latest snapshot'}`),
        }),
        210,
        'done',
      );
      return;
    }

    if (action === 'down') {
      const downRes = await opDown(target, { noSave: false, force: false, sn: cardCtx.sn || '' });
      if (!downRes || downRes.ok !== true) {
        ack('rejected', (downRes?.error || t('实例已停止但销毁失败，请稍后重试。', 'Workspace stopped but destroy failed.')).slice(0, 180));
        return;
      }
      cardCtx.sn = '';
      cardCtx.baseUrl = '';
      cardCtx.viewerUrl = '';
      if (ctxKey) cardContexts.set(ctxKey, cardCtx);
      updateCard(
        msg.callId,
        renderDesktopCard({
          callId: msg.callId,
          profileId: target.id,
          label: cardCtx.label,
          repo: cardCtx.repo,
          backend: cardCtx.backend,
          sn: '',
          viewerUrl: '',
          running: false,
          note: t('已完成加密存档并安全销毁云端实例。', 'Encrypted archive saved and cloud workspace destroyed.'),
        }),
        175,
        'done',
      );
      return;
    }

    ack('rejected', `Unknown action: ${action}`);
  } catch (err) {
    ack('rejected', (err instanceof Error ? err.message : String(err)).slice(0, 180));
  }
}

// ---------------------------------------------------------------------------
// BroadcastChannel RPC Bridge for ui/settings.html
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
    const rpcMobilePageId =
      (typeof msg.mobilePageId === 'string' && msg.mobilePageId.trim()) ||
      (typeof params?.mobilePageId === 'string' && params.mobilePageId.trim()) ||
      undefined;
    const rpcCtx = rpcMobilePageId ? { mobilePageId: rpcMobilePageId } : {};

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

    if (method === 'ui/init_repo') {
      const safeInitParams = params && typeof params === 'object' ? { ...params } : {};
      delete safeInitParams.useHostCnbTokenForIsolated;
      delete safeInitParams.force;
      delete safeInitParams.allowArchiveKeyInit;
      const result = await opInitRepo(cfg, safeInitParams, {});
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
        rpcCtx,
      );
      reply(true, result);
      return;
    }

    if (method === 'ui/browse' || method === 'ui/open_url') {
      const result = await opBrowseUrl(
        cfg,
        {
          profile: params?.profile,
          repo: params?.repo,
          backend: params?.backend,
          branch: params?.branch,
          url: params?.url,
        },
        rpcCtx,
      );
      reply(true, result);
      return;
    }

    if (method === 'ui/mutate_profiles') {
      const input = params && typeof params === 'object' ? params : {};
      const action = String(input.action || '').trim();
      const allowedActions = new Set(['set_default', 'delete', 'rename', 'switch_default_backend', 'upsert_profile', 'clear_pending_secrets']);
      if (!allowedActions.has(action)) {
        throw new PluginError('INVALID_ARGUMENT', t(`不支持的档案变更操作：${action}`, `Unsupported profile mutation action: ${action}`));
      }

      let disabledAiProfileId = '';
      let disabledAiExpectedObs = null;
      const nextCfg = await mutateKvConfig((latestCfg) => {
        const list = Array.isArray(latestCfg.profiles) ? [...latestCfg.profiles] : [];
        if (action === 'rename') {
          const pid = String(input.profileId || input.profile || '').trim();
          const idx = list.findIndex((p) => p.id === pid);
          if (idx < 0) {
            throw new PluginError('PROFILE_NOT_FOUND', t(`未找到档案「${pid}」。`, `Profile '${pid}' not found.`), { profile: pid });
          }
          const rawLabel = String(input.label ?? input.name ?? '').replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
          if (!rawLabel) {
            throw new PluginError('INVALID_ARGUMENT', t('云主机名称不能为空。', 'Machine name cannot be empty.'));
          }
          if ([...rawLabel].length > MAX_PROFILE_LABEL_LEN) {
            throw new PluginError('NAME_TOO_LONG', t(`云主机名称最多 ${MAX_PROFILE_LABEL_LEN} 个字。`, `Machine name must be at most ${MAX_PROFILE_LABEL_LEN} characters.`));
          }
          const dup = list.find((p) => p.id !== pid && String(p.label || p.id).trim().toLowerCase() === rawLabel.toLowerCase());
          if (dup) {
            throw new PluginError('DUPLICATE_LABEL', t(`已有叫「${rawLabel}」的云主机，请换一个名称。`, `A machine named '${rawLabel}' already exists.`));
          }
          list[idx] = { ...list[idx], label: rawLabel };
          return { ...latestCfg, profiles: list };
        }
        if (action === 'clear_pending_secrets') {
          const pid = String(input.profileId || input.profile || '').trim();
          const idx = list.findIndex((p) => p.id === pid);
          if (idx < 0) {
            throw new PluginError('PROFILE_NOT_FOUND', t(`未找到档案「${pid}」。`, `Profile '${pid}' not found.`), { profile: pid });
          }
          const copy = { ...list[idx] };
          delete copy.pendingSecretsSync;
          list[idx] = copy;
          return { ...latestCfg, profiles: list };
        }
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

      if (action === 'rename') {
        const renamedProf = (nextCfg.profiles || []).find((p) => p.id === String(input.profileId || input.profile || '').trim());
        if (renamedProf && (renamedProf.id === nextCfg.defaultProfileId || knownActiveWorkspaces.has(renamedProf.id))) {
          const cached = knownActiveWorkspaces.get(renamedProf.id);
          if (cached) cached.label = renamedProf.label || renamedProf.id;
          void publishStatusbarContribution({
            label: renamedProf.label || renamedProf.id,
            autoDot: nextCfg.statusbar_auto_dot !== false,
          });
        }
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
      const list = Array.isArray(cfg.profiles) ? cfg.profiles : [];
      for (const p of list.slice(0, 6)) {
        try {
          const target = resolveTargetProfile(cfg, { profile: p.id });
          const vaultScope = getIsolatedVaultScope(target);
          const { running } = await listRunningWorkspaces(target);
          if (running.length > 0 && running[0].baseUrl) {
            const res = await syncAutoOverlayToGateway(running[0].baseUrl, wantOverlay, undefined, undefined, vaultScope);
            if (res.synced) syncedProfiles.push(p.id);
          }
        } catch {}
      }
      reply(true, { ok: true, autoOverlay: wantOverlay, syncedProfiles });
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
        if (input.panel_theme === 'auto' || input.panel_theme === 'light' || input.panel_theme === 'dark') {
          if (draft.panel_theme !== input.panel_theme) changedKeys.push('panel_theme');
          draft.panel_theme = input.panel_theme;
        }
        if (typeof input.statusbar_auto_dot === 'boolean') {
          if (draft.statusbar_auto_dot !== input.statusbar_auto_dot) changedKeys.push('statusbar_auto_dot');
          draft.statusbar_auto_dot = input.statusbar_auto_dot;
          void publishStatusbarContribution({ autoDot: input.statusbar_auto_dot });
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
          if ((draft.hybrid_embedded_chat || 'visible') !== input.hybrid_embedded_chat) changedKeys.push('hybrid_embedded_chat');
          draft.hybrid_embedded_chat = input.hybrid_embedded_chat;
          draft.hybrid_embedded_chat_explicit = true;
        }
        if (typeof input.hybrid_compact_bar === 'boolean') {
          if ((draft.hybrid_compact_bar !== false) !== input.hybrid_compact_bar) changedKeys.push('hybrid_compact_bar');
          draft.hybrid_compact_bar = input.hybrid_compact_bar;
        }
        if (typeof input.default_remote_lang === 'string') {
          const cleanLang = input.default_remote_lang.trim();
          if (cleanLang === 'auto' || /^[A-Za-z]{2,3}(?:[_-][A-Za-z]{2,4})?(?:\.[A-Za-z0-9-]+)?$/.test(cleanLang)) {
            if ((draft.default_remote_lang || 'auto') !== cleanLang) changedKeys.push('default_remote_lang');
            draft.default_remote_lang = cleanLang;
          }
        }
        if (typeof input.default_remote_tz === 'string') {
          const cleanTz = input.default_remote_tz.trim();
          if (cleanTz === 'auto' || /^(?:UTC|GMT|PRC|Etc\/UTC|[A-Za-z][A-Za-z0-9_+-]{0,23}(?:\/[A-Za-z0-9_+-]{1,32}){1,2})$/.test(cleanTz)) {
            if ((draft.default_remote_tz || 'auto') !== cleanTz) changedKeys.push('default_remote_tz');
            draft.default_remote_tz = cleanTz;
          }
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
                } else if (unknownStatusSns.length === 0 && conflictedSns.length === 0 && ownershipInvalidSns.length === 0) {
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
          hybrid_embedded_chat: nextCfg.hybrid_embedded_chat === 'hidden' && nextCfg.hybrid_embedded_chat_explicit === true ? 'hidden' : 'visible',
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
        hybrid_embedded_chat: cfg.hybrid_embedded_chat === 'hidden' && cfg.hybrid_embedded_chat_explicit === true ? 'hidden' : 'visible',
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
      await mutateKvConfig((latestCfg) => {
        const existing = Array.isArray(latestCfg.profiles) ? [...latestCfg.profiles] : [];
        const byId = new Map(existing.map((p) => [p.id, p]));
        added = 0;
        updated = 0;
        conflicts = [];
        for (const p of found) {
          const prev = byId.get(p.id);
          if (prev) {
            const prevRepoNorm = normSlugSafe(prev.repo);
            const nextRepoNorm = normSlugSafe(p.repo);
            const prevBackend = prev.backend === 'github' ? 'github' : 'cnb';
            const nextBackend = p.backend === 'github' ? 'github' : 'cnb';
            if (prevRepoNorm !== nextRepoNorm || prevBackend !== nextBackend) {
              conflicts.push({
                code: 'PROFILE_REPO_CONFLICT',
                profileId: p.id,
                existingRepo: prev.repo,
                existingBackend: prevBackend,
                importedRepo: p.repo,
                importedBackend: nextBackend,
                reason: t(
                  `档案「${p.id}」已绑定 ${prevBackend.toUpperCase()} 仓库 ${prev.repo}，拒绝被本地 CLI 的 ${nextBackend.toUpperCase()} 仓库 ${p.repo} 覆盖（防止继承旧 Vault 域）。`,
                  `Profile '${p.id}' is already bound to ${prevBackend} repo '${prev.repo}'; refusing overwrite with CLI ${nextBackend} repo '${p.repo}'.`,
                ),
              });
              continue;
            }
          }
          // Same repo & backend (or brand-new ID): strictly preserve existing profile's Vault ownership, AI override, disabled-AI flags, and secrets metadata!
          const merged = {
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
          };
          if (prev) updated += 1;
          else added += 1;
          byId.set(p.id, merged);
        }
        nextProfiles = [...byId.values()];
        nextDefault = latestCfg.defaultProfileId && byId.has(latestCfg.defaultProfileId)
          ? latestCfg.defaultProfileId
          : (nextProfiles.find((p) => p.id.includes('cindy'))?.id || nextProfiles[0]?.id || '');
        return {
          ...latestCfg,
          profiles: nextProfiles,
          defaultProfileId: nextDefault,
        };
      });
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
      const [results, homeSummary, diagSummary] = await Promise.all([
        Promise.all(
          list.slice(0, 12).map(async (p) => {
            const vMode = p.vaultMode === 'isolated' ? 'isolated' : 'inherit';
            const vScope = vMode === 'isolated' ? (p.vaultScope || '') : DEFAULT_VAULT_SCOPE;
            try {
              const st = await opStatus(cfg, { profile: p.id }, {});
              const effCpus = normalizeCpus(st?.workspaces?.[0]?.cpus ?? p.cpus ?? cfg.default_cpus ?? 4, 4);
              const effRes = st?.workspaces?.[0]?.resolution || p.resolution || cfg.default_resolution || DEFAULT_RESOLUTION;
              const fpsMode = normalizeFpsModePlugin(p.fpsMode);
              const autoFps = computeAdaptiveFpsPlugin(effCpus, effRes);
              const effectiveFps = resolveEffectiveFpsPlugin(fpsMode, effCpus, effRes);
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
                cpus: effCpus,
                resolution: effRes,
                fpsMode,
                autoFps,
                effectiveFps,
                machine: p.machine || (p.backend === 'github' ? resolveGithubMachineStatic(p.cpus ?? cfg.default_cpus ?? 4).machine : ''),
                ok: true,
                ...st,
              };
            } catch (err) {
              const effCpus = normalizeCpus(p.cpus ?? cfg.default_cpus ?? 4, 4);
              const effRes = p.resolution || cfg.default_resolution || DEFAULT_RESOLUTION;
              const fpsMode = normalizeFpsModePlugin(p.fpsMode);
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
                cpus: effCpus,
                resolution: effRes,
                fpsMode,
                autoFps: computeAdaptiveFpsPlugin(effCpus, effRes),
                effectiveFps: resolveEffectiveFpsPlugin(fpsMode, effCpus, effRes),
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
        buildReadinessDiagnostics(cfg, {}).catch(() => null),
      ]);
      const ghLogin = diagSummary?.backends ? await resolveGithubLoginSoft(diagSummary.backends, {}) : '';
      const uiBackends = diagSummary?.backends ? buildHumanUiBackends(diagSummary.backends, ghLogin) : null;
      const onlineList = results.filter((r) => (r.runningCount || 0) > 0);
      const onlineCount = onlineList.length;
      const defProf = results.find((r) => r.id === cfg.defaultProfileId) || onlineList[0] || results[0];
      void publishStatusbarContribution({
        running: onlineCount > 0,
        onlineCount,
        autoDot: cfg.statusbar_auto_dot !== false,
        backend: (onlineList[0]?.backend || defProf?.backend || cfg.default_backend || 'cnb'),
        label: (defProf && (defProf.runningCount || 0) > 0 ? defProf.label : onlineList[0]?.label) || defProf?.label || '',
      });
      reply(true, {
        profiles: results,
        onlineCount,
        maxConcurrentHosts: MAX_CONCURRENT_RUNNING_HOSTS,
        defaultProfileId: cfg.defaultProfileId,
        boundDesktopProfileId: boundDesktopProfileId || cfg.defaultProfileId || '',
        defaultBackend: cfg.default_backend || 'cnb',
        panelTheme: cfg.panel_theme || 'auto',
        statusbarAutoDot: cfg.statusbar_auto_dot !== false,
        autoOverlay: cfg.auto_overlay !== false,
        hybridEmbeddedChat: cfg.hybrid_embedded_chat || 'visible',
        profileStrategy: cfg.profile_strategy || 'default',
        defaultResolution: cfg.default_resolution || DEFAULT_RESOLUTION,
        defaultCpus: cfg.default_cpus || 4,
        defaultRemoteLang: cfg.default_remote_lang || 'auto',
        defaultRemoteTz: cfg.default_remote_tz || 'auto',
        ...(uiBackends ? { backends: uiBackends } : {}),
        ...(homeSummary ? { pluginHome: homeSummary } : {}),
      });
      return;
    }

    if (method === 'ui/set_locale') {
      const result = await opManage(
        cfg,
        {
          operation: 'locale',
          localeAction: 'set',
          profile: params?.profile,
          lang: params?.lang,
          tz: params?.tz,
          viewerLang: params?.viewerLang,
          applyToDesktop: params?.applyToDesktop !== false,
        },
        rpcCtx,
      );
      reply(true, result);
      return;
    }

    if (method === 'ui/up') {
      const result = await opUp(
        cfg,
        {
          profile: params?.profile,
          repo: params?.repo,
          owner: params?.owner,
          createNew: params?.createNew,
          autoBootstrap: params?.autoBootstrap,
          backend: params?.backend,
          branch: params?.branch,
          resolution: params?.resolution,
          cpus: params?.cpus,
          machine: params?.machine,
          location: params?.location,
          waitSeconds: params?.waitSeconds,
          openViewer: params?.openViewer !== false,
        },
        rpcCtx,
      );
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
        rpcCtx,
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

    if (method === 'ui/get_boot_logs') {
      reply(true, getBootLogSnapshot(params?.profile || ''));
      return;
    }

    if (method === 'ui/bind_desktop_profile') {
      const pid = String(params?.profileId || params?.profile || '').trim();
      const found = (cfg.profiles || []).find((p) => p.id === pid);
      if (!found) {
        throw new PluginError('PROFILE_NOT_FOUND', t(`未找到档案「${pid}」。`, `Profile '${pid}' not found.`));
      }
      boundDesktopProfileId = found.id;
      bc?.postMessage({ type: 'settings-changed' });
      reply(true, { ok: true, boundDesktopProfileId, label: found.label || found.id });
      return;
    }

    if (method === 'ui/models_state') {
      const reqPid = String(params?.profile || cfg.defaultProfileId || '').trim();
      const prof = (cfg.profiles || []).find((p) => p.id === reqPid) || (cfg.profiles || [])[0] || null;
      const backend = String(params?.backend || prof?.backend || cfg.default_backend || 'cnb').toLowerCase() === 'github' ? 'github' : 'cnb';
      const savedModels = sanitizeAiModelsList(cfg.ai_models);
      let keyStatusMap = {};
      let liveKeys = {};
      if (cindy.node && typeof cindy.node.request === 'function') {
        try {
          if (savedModels.length > 0) {
            const lkRaw = await cindy.node.request({ method: 'vault/list_model_keys', params: { ids: savedModels.map((m) => m.id) }, timeoutMs: 8000 });
            const lk = unwrapNodeResult(lkRaw);
            if (lkRaw?.ok !== false && lk?.ok && lk.keys) keyStatusMap = lk.keys;
          }
          const lvsRaw = await cindy.node.request({ method: 'vault/live_key_status', params: {}, timeoutMs: 8000 });
          const lvs = unwrapNodeResult(lvsRaw);
          if (lvsRaw?.ok !== false && lvs?.ok && lvs.providers) liveKeys = lvs.providers;
        } catch {}
      }
      const filtered = resolveFilteredChatModelsForBackend(cfg, backend, keyStatusMap);
      const liveVoice = sanitizeLiveVoiceConfig(cfg.live_voice);
      const reusableChatByProvider = {};
      for (const vp of ['qwen', 'glm', 'gemini', 'openai']) {
        const hit = filtered.availableModels.find((m) => {
          const mp = String(m.provider || '').toLowerCase();
          return m.id !== 'cnb-default' && m.hasKey && ((vp === 'glm' && mp === 'zhipu') || mp === vp);
        });
        if (hit) {
          reusableChatByProvider[vp] = { id: hit.id, label: hit.label || hit.provider };
        }
      }
      const matchingChat = reusableChatByProvider[liveVoice.provider] || null;
      reply(true, {
        ok: true,
        backend,
        profileId: prof?.id || '',
        profileLabel: prof?.label || prof?.id || '',
        ...filtered,
        liveVoice: {
          ...liveVoice,
          hasIndependentKey: Boolean(liveKeys[liveVoice.provider]?.configured),
          keyMask: liveKeys[liveVoice.provider]?.mask || '',
          canReuseChatKey: Boolean(matchingChat && liveVoice.provider !== 'custom'),
          reusableChatLabel: matchingChat?.label || '',
          reusableChatId: matchingChat?.id || '',
          reusableChatByProvider,
          keyStatuses: liveKeys,
        },
      });
      return;
    }

    if (method === 'ui/save_chat_model') {
      const input = params && typeof params === 'object' ? params : {};
      const provider = String(input.provider || 'custom').trim().toLowerCase();
      if (!ALLOWED_AI_PROVIDERS.has(provider) || provider === 'cnb') {
        throw new PluginError('INVALID_ARGUMENT', t(`不支持添加该供应商：${provider}`, `Unsupported provider: ${provider}`));
      }
      const rawId = String(input.id || `${provider}-${Date.now().toString(36)}`).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
      if (!rawId || rawId === 'cnb-default') throw new PluginError('INVALID_ARGUMENT', t('模型标识无效。', 'Invalid model entry ID.'));
      const label = sanitizeSingleLineText(input.label || input.model || provider, 32) || provider;
      const baseUrl = sanitizeSingleLineText(input.baseUrl || '', MAX_AI_BASE_URL_LENGTH);
      const model = sanitizeSingleLineText(input.model || '', 160);
      const visionModel = sanitizeSingleLineText(input.visionModel || '', 160);
      const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
      let keyMask = '';
      let hasKey = false;
      if (apiKey) {
        if (!cindy.node || typeof cindy.node.request !== 'function') {
          throw new PluginError('NODE_WORKER_UNAVAILABLE', t('本机加密库不可用。', 'Local vault worker unavailable.'));
        }
        const savedRaw = await cindy.node.request({
          method: 'vault/set_model_key',
          params: { id: rawId, provider, baseUrl, apiKey },
          timeoutMs: 10000,
        });
        const saved = unwrapNodeResult(savedRaw);
        if (savedRaw?.ok === false || !saved?.ok) {
          throw new PluginError('VAULT_ERROR', saved?.message || savedRaw?.message || t('保存 API Key 失败。', 'Failed to store API key.'));
        }
        hasKey = true;
        keyMask = saved.mask || '';
      }
      const nextCfg = await mutateKvConfig((latestCfg) => {
        const list = sanitizeAiModelsList(latestCfg.ai_models);
        const idx = list.findIndex((m) => m.id === rawId);
        const prev = idx >= 0 ? list[idx] : null;
        const entry = {
          id: rawId,
          label,
          provider,
          baseUrl,
          model,
          visionModel,
          hasKey: hasKey || Boolean(prev?.hasKey),
          keyMask: keyMask || prev?.keyMask || '',
          verified: input.verified !== undefined ? sanitizeVerifiedMeta(input.verified) : (prev?.verified || null),
        };
        if (idx >= 0) list[idx] = entry;
        else list.push(entry);
        return {
          ...latestCfg,
          ai_models: list,
          ...(input.setActive ? { active_ai_model_id: rawId } : {}),
        };
      });
      bc?.postMessage({ type: 'settings-changed' });
      let hotPushed = false;
      if (input.setActive && input.profile) {
        try {
          const target = resolveTargetProfile(nextCfg, { profile: input.profile });
          const profRec = (nextCfg.profiles || []).find((p) => p.id === target.id);
          if (canHostPushAiToProfile(nextCfg, target, profRec)) {
            const { running } = await listRunningWorkspaces(target);
            if (running.length > 0 && running[0].baseUrl) {
              const vs = getIsolatedVaultScope(target);
              const pushPre = await resolveModelPushPreconditions(running[0].baseUrl, nextCfg, { vaultScope: vs });
              if (pushPre.allow) {
                const tk = vs ? '' : extractTicketFromViewerResult(await mintViewerTicket(running[0].baseUrl, { vaultScope: vs }));
                const prRaw = await cindy.node.request({
                  method: 'vault/push_model_config',
                  params: {
                    baseUrl: running[0].baseUrl,
                    ...(vs ? { vaultScope: vs } : { viewerTicket: tk }),
                    ...pushPre.preconditions,
                    provider,
                    modelEntryId: rawId,
                    label,
                    modelBaseUrl: baseUrl,
                    model,
                    visionModel,
                  },
                  timeoutMs: 12000,
                });
                const pr = unwrapNodeResult(prRaw);
                hotPushed = Boolean(prRaw?.ok !== false && pr?.ok);
              }
            }
          }
        } catch {}
      }
      reply(true, { ok: true, id: rawId, hotPushed, ai_models: nextCfg.ai_models, active_ai_model_id: nextCfg.active_ai_model_id });
      return;
    }

    if (method === 'ui/delete_chat_model') {
      const id = String(params?.id || '').trim();
      if (!id || id === 'cnb-default') throw new PluginError('INVALID_ARGUMENT', t('不能删除 CNB 内置默认模型。', 'Cannot delete CNB built-in model.'));
      if (cindy.node && typeof cindy.node.request === 'function') {
        await cindy.node.request({ method: 'vault/delete_model_key', params: { id }, timeoutMs: 8000 }).catch(() => {});
      }
      const nextCfg = await mutateKvConfig((latestCfg) => {
        const list = sanitizeAiModelsList(latestCfg.ai_models).filter((m) => m.id !== id);
        const nextActive = latestCfg.active_ai_model_id === id ? 'cnb-default' : latestCfg.active_ai_model_id;
        return { ...latestCfg, ai_models: list, active_ai_model_id: nextActive };
      });
      bc?.postMessage({ type: 'settings-changed' });
      reply(true, { ok: true, id, ai_models: nextCfg.ai_models, active_ai_model_id: nextCfg.active_ai_model_id });
      return;
    }

    if (method === 'ui/select_chat_model') {
      const id = String(params?.id || 'cnb-default').trim();
      const targetProfileId = String(params?.profile || cfg.defaultProfileId || '').trim();
      const prof = (cfg.profiles || []).find((p) => p.id === targetProfileId) || (cfg.profiles || [])[0] || null;
      const backend = prof?.backend === 'github' ? 'github' : 'cnb';
      if (id === 'cnb-default' && backend === 'github') {
        throw new PluginError('MODEL_UNAVAILABLE_ON_HOST', t('CNB 内置 AI 仅在 CNB 云主机可用，GitHub 主机请添加外部模型。', 'CNB built-in AI is unavailable on GitHub hosts.'));
      }
      const nextCfg = await mutateKvConfig((latestCfg) => {
        if (id !== 'cnb-default' && !sanitizeAiModelsList(latestCfg.ai_models).some((m) => m.id === id)) {
          throw new PluginError('MODEL_NOT_FOUND', t('未找到指定模型配置。', 'Model entry not found.'));
        }
        return { ...latestCfg, active_ai_model_id: id };
      });
      bc?.postMessage({ type: 'settings-changed' });
      let hotPushed = false;
      if (prof) {
        try {
          const target = resolveTargetProfile(nextCfg, { profile: prof.id });
          const profRec = (nextCfg.profiles || []).find((p) => p.id === target.id);
          if (canHostPushAiToProfile(nextCfg, target, profRec)) {
            const { running } = await listRunningWorkspaces(target);
            if (running.length > 0 && running[0].baseUrl) {
              const vs = getIsolatedVaultScope(target);
              const pushPre = await resolveModelPushPreconditions(running[0].baseUrl, nextCfg, { vaultScope: vs });
              if (pushPre.allow) {
                const tk = vs ? '' : extractTicketFromViewerResult(await mintViewerTicket(running[0].baseUrl, { vaultScope: vs }));
                const entry = id === 'cnb-default' ? { provider: 'cnb', baseUrl: '', model: 'hy4-flash', visionModel: 'hy4-flash' } : sanitizeAiModelsList(nextCfg.ai_models).find((m) => m.id === id);
                if (entry) {
                  const prRaw = await cindy.node.request({
                    method: 'vault/push_model_config',
                    params: {
                      baseUrl: running[0].baseUrl,
                      ...(vs ? { vaultScope: vs } : { viewerTicket: tk }),
                      ...pushPre.preconditions,
                      provider: entry.provider,
                      ...(id !== 'cnb-default' ? { modelEntryId: id, label: entry.label || '' } : {}),
                      modelBaseUrl: entry.baseUrl,
                      model: entry.model,
                      visionModel: entry.visionModel,
                    },
                    timeoutMs: 12000,
                  });
                  const pr = unwrapNodeResult(prRaw);
                  hotPushed = Boolean(prRaw?.ok !== false && pr?.ok);
                }
              }
            }
          }
        } catch {}
      }
      reply(true, { ok: true, active_ai_model_id: id, hotPushed });
      return;
    }

    if (method === 'ui/test_chat_model') {
      const input = params && typeof params === 'object' ? params : {};
      const provider = String(input.provider || 'openai').trim().toLowerCase();
      const targetPid = String(input.profile || cfg.defaultProfileId || '').trim();
      const prof = (cfg.profiles || []).find((p) => p.id === targetPid) || null;
      // Prefer testing via running cloud desktop gateway when available (measures real cloud egress!)
      let testResult = null;
      if (prof && input.preferCloud !== false) {
        try {
          const target = resolveTargetProfile(cfg, { profile: prof.id });
          const cached = knownActiveWorkspaces.get(target.id);
          if (cached?.baseUrl && Date.now() - cached.verifiedAt < KNOWN_ACTIVE_WORKSPACE_TTL_MS && (!input.modelEntryId || input.apiKey)) {
            const vs = getIsolatedVaultScope(target);
            const resp = await gatewayApi(cached.baseUrl, 'POST', '/chat/test', {
              body: {
                provider,
                ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
                ...(input.apiKey ? { apiKey: input.apiKey } : {}),
                ...(input.model ? { model: input.model } : {}),
              },
              timeoutMs: 10000,
              vaultScope: vs,
            });
            if (resp.status === 200 && resp.data) {
              testResult = { ...resp.data, via: 'cloud' };
            }
          }
        } catch {}
      }
      if (!testResult) {
        if (!cindy.node || typeof cindy.node.request !== 'function') {
          throw new PluginError('NODE_WORKER_UNAVAILABLE', t('本机校验通道不可用。', 'Local probe worker unavailable.'));
        }
        const localRaw = await cindy.node.request({
          method: 'ai/test_chat',
          params: {
            provider,
            baseUrl: input.baseUrl || '',
            apiKey: input.apiKey || '',
            model: input.model || '',
            ...(input.modelEntryId ? { modelEntryId: input.modelEntryId } : {}),
          },
          timeoutMs: 16000,
        });
        const localRes = unwrapNodeResult(localRaw);
        testResult = {
          ...(localRes && typeof localRes === 'object' ? localRes : { ok: false, message: localRaw?.message || t('校验无响应', 'Probe returned no response') }),
          via: 'local',
        };
      }
      // Persist verification badge if testing an existing saved model entry
      if (input.modelEntryId && input.modelEntryId !== 'cnb-default') {
        const entryId = String(input.modelEntryId).trim();
        await mutateKvConfig((latestCfg) => {
          const list = sanitizeAiModelsList(latestCfg.ai_models);
          const idx = list.findIndex((m) => m.id === entryId);
          if (idx < 0) return null;
          list[idx] = {
            ...list[idx],
            verified: sanitizeVerifiedMeta({
              ok: Boolean(testResult.ok),
              latencyMs: testResult.latencyMs || 0,
              errorCode: testResult.errorCode || '',
              message: testResult.message || '',
              models: Array.isArray(testResult.models) ? testResult.models : undefined,
              at: Date.now(),
            }),
          };
          return { ...latestCfg, ai_models: list };
        }).catch(() => {});
      }
      reply(true, testResult);
      return;
    }

    if (method === 'ui/save_live_voice') {
      const input = params && typeof params === 'object' ? params : {};
      const curLv = sanitizeLiveVoiceConfig(cfg.live_voice);
      const nextLv = sanitizeLiveVoiceConfig({ ...curLv, ...input });
      const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
      if (apiKey && cindy.node && typeof cindy.node.request === 'function') {
        const savedRaw = await cindy.node.request({
          method: 'vault/set_live_key',
          params: { provider: nextLv.provider, wsUrl: nextLv.wsUrl, apiKey },
          timeoutMs: 10000,
        });
        const saved = unwrapNodeResult(savedRaw);
        if (savedRaw?.ok === false || !saved?.ok) {
          throw new PluginError('VAULT_ERROR', saved?.message || savedRaw?.message || t('保存语音 API Key 失败。', 'Failed to store live voice key.'));
        }
      }
      const nextCfg = await mutateKvConfig((latestCfg) => ({ ...latestCfg, live_voice: nextLv }));
      bc?.postMessage({ type: 'settings-changed' });
      let hotPushed = false;
      const targetPid = String(input.profile || nextCfg.defaultProfileId || '').trim();
      const prof = (nextCfg.profiles || []).find((p) => p.id === targetPid) || null;
      if (prof && cindy.node && typeof cindy.node.request === 'function') {
        try {
          const target = resolveTargetProfile(nextCfg, { profile: prof.id });
          if (canHostPushAiToProfile(nextCfg, target, prof)) {
            const { running } = await listRunningWorkspaces(target);
            if (running.length > 0 && running[0].baseUrl) {
              const vs = getIsolatedVaultScope(target);
              const tk = vs ? '' : extractTicketFromViewerResult(await mintViewerTicket(running[0].baseUrl, { vaultScope: vs }));
              const reuseModel = sanitizeAiModelsList(nextCfg.ai_models).find((m) => {
                const mp = String(m.provider || '').toLowerCase();
                return m.hasKey && ((nextLv.provider === 'glm' && mp === 'zhipu') || mp === nextLv.provider);
              });
              const prRaw = await cindy.node.request({
                method: 'vault/push_live_config',
                params: {
                  baseUrl: running[0].baseUrl,
                  ...(vs ? { vaultScope: vs } : { viewerTicket: tk }),
                  enabled: nextLv.enabled,
                  provider: nextLv.provider,
                  label: nextLv.label,
                  model: nextLv.model,
                  voice: nextLv.voice,
                  wsUrl: nextLv.wsUrl,
                  reuseChatKey: nextLv.reuseChatKey,
                  ...(reuseModel ? { reuseModelEntryId: reuseModel.id } : {}),
                },
                timeoutMs: 12000,
              });
              const pr = unwrapNodeResult(prRaw);
              hotPushed = Boolean(prRaw?.ok !== false && pr?.ok);
            }
          }
        } catch {}
      }
      reply(true, { ok: true, liveVoice: nextLv, hotPushed });
      return;
    }

    if (method === 'ui/clear_live_voice_key') {
      const provider = String(params?.provider || cfg.live_voice?.provider || 'qwen').trim().toLowerCase();
      if (cindy.node && typeof cindy.node.request === 'function') {
        await cindy.node.request({ method: 'vault/clear_live_key', params: { provider }, timeoutMs: 8000 }).catch(() => {});
      }
      bc?.postMessage({ type: 'settings-changed' });
      reply(true, { ok: true, provider, cleared: true });
      return;
    }

    if (method === 'ui/test_live_voice') {
      const input = params && typeof params === 'object' ? params : {};
      const provider = String(input.provider || cfg.live_voice?.provider || 'qwen').trim().toLowerCase();
      const reuseModel = input.reuseChatKey !== false
        ? sanitizeAiModelsList(cfg.ai_models).find((m) => {
            const mp = String(m.provider || '').toLowerCase();
            return m.hasKey && ((provider === 'glm' && mp === 'zhipu') || mp === provider);
          })
        : null;
      if (!cindy.node || typeof cindy.node.request !== 'function') {
        throw new PluginError('NODE_WORKER_UNAVAILABLE', t('本机语音校验通道不可用。', 'Local voice probe worker unavailable.'));
      }
      const rawRes = await cindy.node.request({
        method: 'ai/test_live',
        params: {
          provider,
          wsUrl: input.wsUrl || '',
          apiKey: input.apiKey || '',
          model: input.model || '',
          voice: input.voice || '',
          ...(reuseModel ? { reuseModelEntryId: reuseModel.id } : {}),
        },
        timeoutMs: 15000,
      });
      const res = unwrapNodeResult(rawRes);
      const finalRes = res && typeof res === 'object'
        ? res
        : { ok: false, message: rawRes?.message || t('语音校验无响应', 'Voice probe returned no response') };
      await mutateKvConfig((latestCfg) => ({
        ...latestCfg,
        live_voice: {
          ...sanitizeLiveVoiceConfig(latestCfg.live_voice),
          verified: sanitizeVerifiedMeta({
            ok: Boolean(finalRes?.ok),
            latencyMs: finalRes?.latencyMs || 0,
            errorCode: finalRes?.errorCode || '',
            message: finalRes?.message || '',
            at: Date.now(),
          }),
        },
      })).catch(() => {});
      reply(true, finalRes);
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
  const uiSessionId = typeof args.cindy_ui?.sessionId === 'string' && args.cindy_ui.sessionId.trim() ? args.cindy_ui.sessionId.trim() : undefined;
  const msgSessionId = typeof msg.sessionId === 'string' && msg.sessionId.trim() ? msg.sessionId.trim() : undefined;
  const sessionId = sessionCtx?.session_id || uiSessionId || msgSessionId || undefined;
  const mobilePageId = typeof msg.mobilePageId === 'string' && msg.mobilePageId.trim() ? msg.mobilePageId.trim() : undefined;
  const ctx = { callId, sessionId, sessionCtx, ...(mobilePageId ? { mobilePageId } : {}) };

  const isAppUiTool = msg.tool === 'clouddive_ui_state' || msg.tool === 'clouddive_ui_action';

  try {
    const cfg = await readKvConfig();
    let result;
    switch (msg.tool) {
      case 'clouddive_up':
        result = await opUp(cfg, args, ctx);
        break;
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
    const message = err instanceof Error ? err.message : String(err);
    if (isAppUiTool) {
      const errDetails = err instanceof PluginError && err.details && typeof err.details === 'object' ? err.details : {};
      const errBackend = typeof errDetails.backend === 'string' && errDetails.backend ? errDetails.backend : (args.backend === 'github' ? 'github' : 'cnb');
      let uiBackends = null;
      if (code === 'PROFILE_NOT_CONFIGURED' || code === 'CREDENTIALS_MISSING') {
        try {
          const baseBackends = errDetails.backends || (await buildReadinessDiagnostics(await readKvConfig().catch(() => ({})), { backend: errBackend })).backends;
          const ghLogin = await resolveGithubLoginSoft(baseBackends, { callId });
          uiBackends = buildHumanUiBackends(baseBackends, ghLogin);
        } catch {
          uiBackends = buildHumanUiBackends(errDetails.backends || null, '');
        }
      }
      const userMessage = sanitizeUiErrorMessage(message, code, { backend: errBackend, backends: uiBackends });
      const extraDetails = {
        ...(errBackend && (errDetails.backend || code === 'PROFILE_NOT_CONFIGURED') ? { backend: errBackend } : {}),
        ...(uiBackends ? { backends: uiBackends } : {}),
        ...(Array.isArray(errDetails.candidates)
          ? {
              candidates: errDetails.candidates
                .filter((c) => c && typeof c.slug === 'string' && c.slug.trim())
                .map((c) => ({ slug: String(c.slug).trim(), branch: String(c.branch || 'main').trim() || 'main' })),
            }
          : {}),
        ...(typeof errDetails.repo === 'string' && errDetails.repo ? { repo: errDetails.repo } : {}),
        ...(typeof errDetails.branch === 'string' && errDetails.branch ? { branch: errDetails.branch } : {}),
        ...(typeof errDetails.maxRunning === 'number' ? { maxRunning: errDetails.maxRunning } : {}),
        ...(Array.isArray(errDetails.runningHosts) ? { runningHosts: errDetails.runningHosts } : {}),
      };
      await cindy.send({
        type: 'tool-result',
        callId,
        ok: true,
        result: wrapMcpToolResult({ ok: false, errorCode: code, error: userMessage, userMessage, ...extraDetails }, true),
      });
      return;
    }
    await cindy.send({
      type: 'tool-result',
      callId,
      ok: false,
      errorCode: code,
      message,
    });
  }
});
