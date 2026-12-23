/* global cindy, BroadcastChannel, fetch */
// CloudDive Cindy Plugin Brain (browser sandbox — zero direct Node/network/fs; uses cindy.fetch, cindy.preview, cindy.node, /kv).

const PLUGIN_VERSION = '1.0.0';
const CHANNEL_NAME = 'clouddive-plugin-v1';
const CNB_API_BASE = 'https://api.cnb.cool';
const GITHUB_API_BASE = 'https://api.github.com';
const DEFAULT_PORT = '18866';
const DEFAULT_BRANCH = 'main';
const DEFAULT_STATE_TAG = 'state-store';
const DEFAULT_GITHUB_MACHINE = 'basicLinux32gb';
const DEFAULT_RESOLUTION = '1920x1080';
const GITHUB_ACTIVE_STATES = new Set(['Available', 'Starting', 'Rebuilding', 'Queued', 'Provisioning', 'Updating', 'Awaiting']);
const GITHUB_ERROR_STATES = new Set(['Failed', 'Unavailable', 'Deleted']);
const PRESET_RESOLUTIONS = ['1280x800', '1440x900', '1600x900', '1920x1080', '1920x1200', '2560x1440'];
const RESOLUTION_RE = /^(\d{3,4})x(\d{3,4})$/i;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/;
const GATEWAY_URL_RE = /^https:\/\/[a-z0-9-]+(?:\.cnb\.run|\.app\.github\.dev)$/i;

const DEFAULT_SETTINGS = {
  default_backend: 'cnb',
  default_resolution: DEFAULT_RESOLUTION,
  default_cpus: 4,
  viewer_open_mode: 'sidebar',
  auto_open_on_handoff: true,
  profile_strategy: 'default',
  auto_overlay: true,
  defaultProfileId: '',
  profiles: [],
};

// In-memory card & RPC tracking
const cardContexts = new Map(); // callId -> { profile, backend, repo, branch, port, baseUrl, viewerUrl, kind, message, title, sessionId }
const recentRpcIds = new Set();
let currentLocale = 'zh-CN';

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

class PluginError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.code = code || 'CLOUDDIVE_ERROR';
    this.details = details;
  }
}

async function readKvConfig() {
  try {
    const resp = await fetch('/kv');
    const raw = resp.ok ? await resp.json() : {};
    const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    return {
      ...DEFAULT_SETTINGS,
      ...obj,
      profiles: Array.isArray(obj.profiles) ? obj.profiles : [],
    };
  } catch {
    return { ...DEFAULT_SETTINGS, profiles: [] };
  }
}

async function writeKvConfig(nextCfg) {
  const resp = await fetch('/kv', {
    method: 'PUT',
    body: JSON.stringify(nextCfg),
  });
  if (!resp.ok) {
    throw new PluginError('KV_WRITE_FAILED', t(`保存配置失败（HTTP ${resp.status}）`, `Failed to save settings (HTTP ${resp.status})`));
  }
}

function resolveTargetProfile(cfg, args = {}, sessionCtx = null) {
  const profiles = Array.isArray(cfg.profiles) ? cfg.profiles : [];
  const reqProfile = String(args.profile || '').trim();
  const reqRepo = String(args.repo || '').trim();
  const reqBackend = args.backend === 'cnb' || args.backend === 'github' ? args.backend : '';

  let chosen = null;
  if (reqProfile) {
    chosen = profiles.find((p) => p.id === reqProfile || p.label === reqProfile || p.repo === reqProfile) || null;
  }
  if (!chosen && !reqRepo && cfg.profile_strategy === 'by-workdir' && sessionCtx?.workdir) {
    const wd = String(sessionCtx.workdir).replace(/\/+$/, '');
    chosen =
      profiles.find((p) => {
        const b = String(p.workdirBinding || '').trim().replace(/\/+$/, '');
        return b && (wd === b || wd.startsWith(`${b}/`));
      }) || null;
  }
  if (!chosen && !reqRepo && cfg.defaultProfileId) {
    chosen = profiles.find((p) => p.id === cfg.defaultProfileId) || null;
  }
  if (!chosen && !reqRepo && profiles.length > 0) {
    chosen = profiles[0];
  }

  const repoRaw = reqRepo || chosen?.repo || '';
  if (!repoRaw) {
    throw new PluginError(
      'PROFILE_NOT_CONFIGURED',
      t(
        '尚未配置 CloudDive 私有运行仓档案。请打开 Cindy 左侧栏「插件 → CloudDive 云桌面」设置页添加私有仓，或点击「从本机 ~/.config/clouddive 导入档案」。',
        'No CloudDive private runner profile is configured yet. Open Plugins → CloudDive Desktop Settings to add a private repo or import from ~/.config/clouddive.',
      ),
    );
  }

  const repo = normalizeRepoSlug(repoRaw);
  const backend = reqBackend || (chosen?.backend === 'github' ? 'github' : chosen?.backend === 'cnb' ? 'cnb' : cfg.default_backend === 'github' ? 'github' : 'cnb');
  return {
    id: chosen?.id || reqProfile || repo,
    label: chosen?.label || chosen?.id || repo,
    backend,
    repo,
    branch: String(args.branch || chosen?.branch || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH,
    port: String(chosen?.port || DEFAULT_PORT).trim() || DEFAULT_PORT,
    stateTag: String(chosen?.stateTag || DEFAULT_STATE_TAG).trim() || DEFAULT_STATE_TAG,
    resolution: chosen?.resolution || cfg.default_resolution || DEFAULT_RESOLUTION,
    cpus: chosen?.cpus || cfg.default_cpus || 4,
    machine: String(args.machine || chosen?.machine || DEFAULT_GITHUB_MACHINE).trim() || DEFAULT_GITHUB_MACHINE,
    location: String(args.location !== undefined ? args.location : chosen?.location || '').trim(),
  };
}

function classifyFetchFailure(res, backendHint) {
  const msg = String(res?.message || '');
  if (/凭证|secret|未配置|not configured|token/i.test(msg)) {
    const keyHint =
      backendHint === 'github'
        ? t('请在本机登录 gh CLI（gh auth login -s codespace,repo）或在插件设置页填写备用 GitHub PAT。', 'Sign in with gh CLI (gh auth login -s codespace,repo) or save a fallback GitHub PAT in plugin settings.')
        : backendHint === 'gateway'
          ? t('请在「插件 → CloudDive 云桌面」设置页填写与私有仓一致的 CLOUDDIVE_API_TOKEN。', 'Save your CLOUDDIVE_API_TOKEN in Plugins → CloudDive Desktop Settings.')
          : t('请在「插件 → CloudDive 云桌面」设置页填写 CNB 访问令牌（cnb_token）。', 'Save your CNB access token (cnb_token) in Plugins → CloudDive Desktop Settings.');
    return new PluginError('CREDENTIALS_MISSING', `${msg} ${keyHint}`.trim());
  }
  return new PluginError(res?.errorCode || 'NETWORK_ERROR', msg || t('网络请求失败', 'Network request failed'));
}

async function hostFetchJson(url, { method = 'GET', headers = {}, body, timeoutMs = 30000, callId, backendHint = 'cnb' } = {}) {
  const req = {
    url,
    method,
    headers,
    timeoutMs,
  };
  if (body !== undefined) {
    req.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  if (callId) req.callId = callId;
  const res = await cindy.fetch(req);
  if (!res || !res.ok) {
    throw classifyFetchFailure(res, backendHint);
  }
  const parsed = safeJsonParse(res.body);
  return {
    status: res.status,
    headers: res.headers || {},
    data: parsed !== null ? parsed : { raw: String(res.body || '').slice(0, 600) },
    rawBody: res.body || '',
  };
}

async function cnbApi(method, apiPath, { body, timeoutMs = 30000, callId } = {}) {
  const headers = { Accept: 'application/vnd.cnb.api+json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return hostFetchJson(`${CNB_API_BASE}${apiPath}`, {
    method,
    headers,
    body,
    timeoutMs,
    callId,
    backendHint: 'cnb',
  });
}

async function githubApi(method, apiPath, { body, timeoutMs = 30000, callId } = {}) {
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
  });
}

async function gatewayApi(baseUrl, method, apiPath, { body, headers = {}, timeoutMs = 30000, callId } = {}) {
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

// ---------------------------------------------------------------------------
// Backend adapters (CNB & GitHub Codespaces)
// ---------------------------------------------------------------------------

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
  const parts = repo.split('/');
  if (parts.length !== 2) {
    throw new PluginError('INVALID_REPO', t(`GitHub 仓库格式应为 owner/repo：${repo}`, `GitHub repo must be owner/repo: ${repo}`));
  }
  return [encodeURIComponent(parts[0]), encodeURIComponent(parts[1])];
}

async function verifyPrivateRepo(target, callId) {
  if (target.backend === 'github') {
    const [owner, name] = splitGithubRepo(target.repo);
    const res = await githubApi('GET', `/repos/${owner}/${name}`, { callId });
    if (res.status === 401 || res.status === 403) {
      throw new PluginError(
        'GITHUB_AUTH_FAILED',
        t(`GitHub 鉴权失败（HTTP ${res.status}），请确认 gh CLI 已授 repo/codespace 权限或在插件设置填入有效 PAT。`, `GitHub auth failed (HTTP ${res.status}). Ensure gh CLI has repo & codespace scopes or configure a PAT in Settings.`),
      );
    }
    if (res.status !== 200) {
      throw new PluginError('REPO_NOT_FOUND', t(`无法读取 GitHub 仓库 ${target.repo}（HTTP ${res.status}）。`, `Cannot access GitHub repo ${target.repo} (HTTP ${res.status}).`));
    }
    if (res.data?.private !== true) {
      throw new PluginError(
        'PUBLIC_REPO_REFUSED',
        t(`安全拦截：${target.repo} 是公开仓库！CloudDive 严禁使用公开仓库运行或存储加密状态，请改用私有仓库。`, `SECURITY REFUSAL: ${target.repo} is a public repository. CloudDive only allows private runner repositories.`),
      );
    }
    return { private: true, visibility: 'private', defaultBranch: res.data?.default_branch || 'main' };
  }

  const res = await cnbApi('GET', `/${target.repo}`, { callId });
  if (res.status === 401 || res.status === 403) {
    throw new PluginError(
      'CNB_AUTH_FAILED',
      t(`CNB 鉴权失败（HTTP ${res.status}），请检查插件设置中的 CNB_TOKEN 是否有效且包含所需权限。`, `CNB auth failed (HTTP ${res.status}). Verify cnb_token and its scopes in Settings.`),
    );
  }
  if (res.status !== 200) {
    throw new PluginError('REPO_NOT_FOUND', t(`无法读取 CNB 仓库 ${target.repo}（HTTP ${res.status}）。`, `Cannot access CNB repo ${target.repo} (HTTP ${res.status}).`));
  }
  const vis = String(res.data?.visibility_level || '').toLowerCase();
  if (vis && vis !== 'private') {
    throw new PluginError(
      'PUBLIC_REPO_REFUSED',
      t(`安全拦截：${target.repo} 的可见性为 ${res.data?.visibility_level}（非私有仓）。CloudDive 严禁在公开仓库运行，请改用私有仓库。`, `SECURITY REFUSAL: ${target.repo} visibility is ${res.data?.visibility_level} (not Private).`),
    );
  }
  return { private: true, visibility: res.data?.visibility_level || 'Private' };
}

async function listRunningWorkspaces(target, callId) {
  if (target.backend === 'github') {
    const [owner, name] = splitGithubRepo(target.repo);
    const res = await githubApi('GET', `/repos/${owner}/${name}/codespaces`, { callId });
    if (res.status === 401 || res.status === 403) {
      throw new PluginError(
        'GITHUB_AUTH_FAILED',
        t(`GitHub Codespaces 鉴权失败（HTTP ${res.status}），请执行 gh auth refresh -s codespace 或更新 PAT。`, `GitHub Codespaces auth failed (HTTP ${res.status}). Run gh auth refresh -s codespace or update PAT.`),
      );
    }
    if (res.status !== 200) {
      throw new PluginError('BACKEND_API_ERROR', t(`查询 GitHub Codespaces 失败（HTTP ${res.status}）。`, `Failed to list Codespaces (HTTP ${res.status}).`));
    }
    const all = Array.isArray(res.data?.codespaces) ? res.data.codespaces : [];
    return {
      all,
      running: all
        .filter((c) => GITHUB_ACTIVE_STATES.has(String(c.state || '')))
        .map((c) => ({
          sn: c.name,
          state: c.state,
          branch: c.git_status?.ref || target.branch,
          machine: c.machine?.name || '',
          location: c.location || '',
          createTime: c.created_at || '',
          webideUrl: c.web_url || '',
          baseUrl: githubBaseUrl(c, target.port),
          raw: c,
        })),
    };
  }

  const slugQ = encodeURIComponent(target.repo);
  const res = await cnbApi('GET', `/workspace/list?slug=${slugQ}&status=running&page_size=20`, { callId });
  if (res.status === 401 || res.status === 403) {
    throw new PluginError(
      'CNB_AUTH_FAILED',
      t(`CNB 鉴权失败（HTTP ${res.status}），请确认插件设置中的 CNB_TOKEN 含 account-engage:rw 权限。`, `CNB auth failed (HTTP ${res.status}). Ensure cnb_token includes account-engage:rw.`),
    );
  }
  if (res.status !== 200) {
    throw new PluginError('BACKEND_API_ERROR', t(`查询 CNB 云桌面列表失败（HTTP ${res.status}）。`, `Failed to list CNB workspaces (HTTP ${res.status}).`));
  }
  const items = Array.isArray(res.data?.list) ? res.data.list : [];
  const running = items
    .filter((w) => w.slug === target.repo && w.status === 'running')
    .map((w) => ({
      sn: w.sn,
      businessId: w.business_id || '',
      pipelineId: w.pipeline_id || '',
      state: w.status,
      branch: w.branch || target.branch,
      createTime: w.create_time || '',
      baseUrl: cnbBaseUrl(w, target.port),
      raw: w,
    }));
  return { all: items, running };
}

async function resolveActiveWorkspace(target, callId) {
  const { running } = await listRunningWorkspaces(target, callId);
  if (running.length === 0) {
    throw new PluginError(
      'NOT_RUNNING',
      t(`档案「${target.label}」（${target.repo}）当前没有运行中的云桌面，请先调用 clouddive_up 唤醒。`, `No running CloudDive workspace for '${target.label}' (${target.repo}). Call clouddive_up first.`),
    );
  }
  const active = running.find((w) => w.state === 'Available' || w.businessId) || running[0];
  if (!active.baseUrl) {
    throw new PluginError('NO_GATEWAY_URL', t(`实例 ${active.sn} 尚未分配访问地址，请稍候重试。`, `Workspace ${active.sn} has no gateway URL yet.`));
  }
  return active;
}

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

async function mintViewerTicket(baseUrl, { mode, callId } = {}) {
  const res = await gatewayApi(baseUrl, 'POST', '/viewer-ticket', { body: {}, timeoutMs: 25000, callId });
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
  if (typeof cindy.preview !== 'function' || !viewerUrl) return { ok: false, skipped: true };
  try {
    const req = { url: viewerUrl, reuseExisting: true };
    if (sessionId) req.sessionId = sessionId;
    return await cindy.preview(req);
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

// ---------------------------------------------------------------------------
// Core Operations
// ---------------------------------------------------------------------------

async function opUp(cfg, args = {}, { callId, sessionId, sessionCtx } = {}) {
  const target = resolveTargetProfile(cfg, args, sessionCtx);
  const reqRes = args.resolution ? normalizeResolution(args.resolution) : '';
  const waitSec = Math.max(15, Math.min(300, Number(args.waitSeconds) || 180));
  const shouldOpen = args.openViewer !== undefined ? Boolean(args.openViewer) : cfg.viewer_open_mode !== 'card';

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

  await verifyPrivateRepo(target, callId);
  const { all, running } = await listRunningWorkspaces(target, callId);
  let startedNew = false;
  let sn = '';
  let baseUrl = '';
  let webideUrl = '';

  if (running.length > 0) {
    const active = running.find((w) => w.state === 'Available' || w.businessId) || running[0];
    sn = active.sn;
    baseUrl = active.baseUrl;
    webideUrl = active.webideUrl || '';
  } else if (target.backend === 'github') {
    const [owner, name] = splitGithubRepo(target.repo);
    const stopped = all.find((c) => c.state === 'Shutdown');
    if (stopped && stopped.name) {
      sn = stopped.name;
      const startRes = await githubApi('POST', `/user/codespaces/${encodeURIComponent(sn)}/start`, { callId, timeoutMs: 45000 });
      if (![200, 201, 202].includes(startRes.status)) {
        throw new PluginError('UP_FAILED', t(`恢复 Codespace ${sn} 失败（HTTP ${startRes.status}）。`, `Failed to start Codespace ${sn} (HTTP ${startRes.status}).`));
      }
      startedNew = true;
    } else {
      const payload = {
        ref: target.branch,
        machine: target.machine || DEFAULT_GITHUB_MACHINE,
        idle_timeout_minutes: 30,
        retention_period_minutes: 1440,
      };
      if (target.location) payload.location = target.location;
      const createRes = await githubApi('POST', `/repos/${owner}/${name}/codespaces`, { body: payload, callId, timeoutMs: 45000 });
      if (![200, 201, 202].includes(createRes.status) || !createRes.data?.name) {
        throw new PluginError('UP_FAILED', t(`创建 GitHub Codespace 失败（HTTP ${createRes.status}）。`, `Failed to create Codespace (HTTP ${createRes.status}).`));
      }
      sn = createRes.data.name;
      webideUrl = createRes.data.web_url || '';
      startedNew = true;
    }
  } else {
    const startRes = await cnbApi('POST', `/${target.repo}/-/workspace/start`, {
      body: { branch: target.branch },
      callId,
      timeoutMs: 45000,
    });
    if (![200, 201].includes(startRes.status) || !startRes.data?.sn) {
      throw new PluginError('UP_FAILED', t(`启动 CNB 云桌面失败（HTTP ${startRes.status}）。`, `Failed to start CNB workspace (HTTP ${startRes.status}).`));
    }
    sn = startRes.data.sn;
    startedNew = true;
  }

  const deadline = Date.now() + waitSec * 1000;
  let lastProgressAt = Date.now();

  // Wait for running state & gateway URL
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
        const info = await githubApi('GET', `/user/codespaces/${encodeURIComponent(sn)}`, { callId });
        if (info.status === 200 && info.data) {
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
        const cur = await listRunningWorkspaces(target, callId);
        const hit = cur.running.find((w) => w.sn === sn) || cur.running[0];
        if (hit && hit.baseUrl) {
          sn = hit.sn;
          baseUrl = hit.baseUrl;
          break;
        }
        const binfo = await cnbApi('GET', `/${target.repo}/-/build/status/${encodeURIComponent(sn)}`, { callId });
        if (binfo.status === 200 && ['error', 'failed', 'cancel'].includes(String(binfo.data?.status || ''))) {
          throw new PluginError('BOOT_FAILED', t(`CNB 构建 ${sn} 异常结束（status=${binfo.data?.status}）。`, `CNB build ${sn} failed (status=${binfo.data?.status}).`));
        }
      }
      await sleep(2500);
    }
  }

  if (!baseUrl) {
    throw new PluginError('BOOT_TIMEOUT', t(`等待云桌面 ${sn} 分配网关地址超时。`, `Timed out waiting for workspace ${sn} gateway URL.`));
  }

  // Wait for /health ready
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
  let lastHealthErr = '';
  while (Date.now() < deadline) {
    if (Date.now() - lastProgressAt > 15000) {
      sendProgress(callId, 3, 4, t('正在恢复桌面与 Chrome…', 'Restoring desktop & Chrome…'));
      lastProgressAt = Date.now();
    }
    try {
      const hRes = await gatewayApi(baseUrl, 'GET', '/health', { timeoutMs: 8000, callId });
      if (hRes.status === 200 && hRes.data?.ok && hRes.data?.ready) {
        health = hRes.data;
        if (health.chrome && health.viewer && (health.runtime === undefined || health.runtime)) {
          break;
        }
      } else {
        lastHealthErr = `HTTP ${hRes.status}`;
      }
    } catch (err) {
      lastHealthErr = err instanceof Error ? err.message : String(err);
    }
    await sleep(2000);
  }

  if (!health) {
    throw new PluginError('HEALTH_TIMEOUT', t(`等待云桌面就绪超时（${lastHealthErr}）。`, `Timed out waiting for desktop health (${lastHealthErr}).`));
  }

  // Optional live resolution switch if user explicitly asked for a different resolution and Xtigervnc supports it
  let liveResized = false;
  if (reqRes && reqRes !== 'auto' && health.resolutionSwitchable && health.resolution !== reqRes) {
    try {
      const sw = await gatewayApi(baseUrl, 'POST', '/resolution', { body: { resolution: reqRes }, timeoutMs: 15000, callId });
      if (sw.status === 200 && sw.data?.ok) {
        health.resolution = sw.data.resolution || reqRes;
        health.width = sw.data.width || health.width;
        health.height = sw.data.height || health.height;
        liveResized = true;
      }
    } catch {}
  }

  let statusData = {};
  try {
    const sRes = await gatewayApi(baseUrl, 'GET', '/status', { timeoutMs: 15000, callId });
    if (sRes.status === 200 && sRes.data && typeof sRes.data === 'object') {
      statusData = sRes.data;
    }
  } catch {}

  const ticket = await mintViewerTicket(baseUrl, { callId });
  let previewResult = null;
  if (shouldOpen) {
    previewResult = await openSidebarPreview(ticket.viewerUrl, sessionId);
  }

  const cardState = {
    profile: target.id,
    label: target.label,
    backend: target.backend,
    repo: target.repo,
    branch: target.branch,
    port: target.port,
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
        resolution: health.resolution || statusData.resolution || DEFAULT_RESOLUTION,
        cpus: statusData.cpus || target.cpus,
        displayBackend: health.displayBackend || statusData.displayBackend || '',
        restoreFailed: Boolean(health.restoreFailed || statusData.restoreFailed),
        idleText: formatIdleMinutes(statusData.idleMs ?? health.idleMs, statusData.idleTimeoutMs ?? health.idleTimeoutMs),
        viewerUrl: ticket.viewerUrl,
        running: true,
        note: liveResized ? t(`已无重启热切至 ${health.resolution}`, `Live-switched to ${health.resolution}`) : '',
      }),
      188,
    );
  }

  return {
    ok: true,
    profile: target.id,
    backend: target.backend,
    repo: target.repo,
    startedNew,
    sn,
    baseUrl,
    webideUrl,
    viewerUrl: ticket.viewerUrl,
    previewOpened: Boolean(previewResult?.ok),
    liveResized,
    health,
    restoreFailed: Boolean(health.restoreFailed || statusData.restoreFailed),
    resolution: health.resolution || statusData.resolution || DEFAULT_RESOLUTION,
    cpus: statusData.cpus || target.cpus,
  };
}

async function opStatus(cfg, args = {}, { callId, sessionCtx } = {}) {
  const listProfiles = Boolean(args.listProfiles);
  const profileSummaries = (cfg.profiles || []).map((p) => ({
    id: p.id,
    label: p.label || p.id,
    backend: p.backend || 'cnb',
    repo: p.repo,
    resolution: p.resolution || cfg.default_resolution || DEFAULT_RESOLUTION,
    cpus: p.cpus || cfg.default_cpus || 4,
    isDefault: p.id === cfg.defaultProfileId,
  }));

  let target;
  try {
    target = resolveTargetProfile(cfg, args, sessionCtx);
  } catch (err) {
    if (listProfiles) {
      return { ok: true, configured: false, profiles: profileSummaries, runningCount: 0, workspaces: [] };
    }
    throw err;
  }

  const { running } = await listRunningWorkspaces(target, callId);
  const workspaces = [];
  for (const w of running) {
    const entry = {
      sn: w.sn,
      branch: w.branch,
      state: w.state,
      createTime: w.createTime,
      baseUrl: w.baseUrl,
    };
    if (w.baseUrl) {
      try {
        const hRes = await gatewayApi(w.baseUrl, 'GET', '/health', { timeoutMs: 8000, callId });
        if (hRes.status === 200) entry.health = hRes.data;
      } catch (err) {
        entry.healthError = err instanceof Error ? err.message : String(err);
      }
      try {
        const sRes = await gatewayApi(w.baseUrl, 'GET', '/status', { timeoutMs: 10000, callId });
        if (sRes.status === 200) entry.gatewayStatus = sRes.data;
      } catch (err) {
        entry.statusError = err instanceof Error ? err.message : String(err);
      }
    }
    workspaces.push(entry);
  }

  return {
    ok: true,
    profile: target.id,
    backend: target.backend,
    repo: target.repo,
    defaultResolution: target.resolution || DEFAULT_RESOLUTION,
    runningCount: workspaces.length,
    workspaces,
    ...(listProfiles ? { profiles: profileSummaries } : {}),
  };
}

async function opOpenViewer(cfg, args = {}, { callId, sessionId, sessionCtx } = {}) {
  const target = resolveTargetProfile(cfg, args, sessionCtx);
  const active = await resolveActiveWorkspace(target, callId);
  const ticket = await mintViewerTicket(active.baseUrl, { mode: args.mode, callId });
  const openInSidebar = args.openInSidebar !== false;
  const preview = openInSidebar ? await openSidebarPreview(ticket.viewerUrl, sessionId) : null;

  let health = {};
  try {
    const hRes = await gatewayApi(active.baseUrl, 'GET', '/health', { timeoutMs: 8000, callId });
    if (hRes.status === 200) health = hRes.data || {};
  } catch {}

  if (callId) {
    cardContexts.set(callId, {
      profile: target.id,
      label: target.label,
      backend: target.backend,
      repo: target.repo,
      branch: target.branch,
      port: target.port,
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
    previewResult: preview,
  };
}

async function opHandoff(cfg, args = {}, { callId, sessionId, sessionCtx } = {}) {
  const target = resolveTargetProfile(cfg, args, sessionCtx);
  let active;
  let startedNew = false;
  try {
    active = await resolveActiveWorkspace(target, callId);
  } catch (err) {
    if (err?.code === 'NOT_RUNNING') {
      const booted = await opUp(cfg, { ...args, openViewer: false }, { callId, sessionId, sessionCtx });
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
    });
    if (nav.status === 409) {
      await gatewayApi(active.baseUrl, 'POST', '/control', { body: { control: 'agent' }, callId });
      await gatewayApi(active.baseUrl, 'POST', '/browser', {
        body: { args: { action: 'open', url: targetUrl } },
        timeoutMs: 60000,
        callId,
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
  });
  const ctrlRes = await gatewayApi(active.baseUrl, 'POST', '/control', { body: { control: 'user' }, callId });
  const ticket = await mintViewerTicket(active.baseUrl, { callId });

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
      branch: target.branch,
      port: target.port,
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
        { timeoutMs: sliceMs + 10000, callId },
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
      await gatewayApi(active.baseUrl, 'DELETE', `/overlay?id=${encodeURIComponent(handoffId)}`, { callId });
    } catch {}
    try {
      const ev = await gatewayApi(active.baseUrl, 'POST', '/browser', {
        body: { args: { action: 'evaluate', script: 'null', observe_current: true } },
        timeoutMs: 12000,
        callId,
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
  const active = await resolveActiveWorkspace(target, callId);
  const limit = Math.max(1, Math.min(10, Number(args.limit) || 6));
  const body = { query, limit };
  if (args.quiet || cfg.auto_overlay === false) body.quiet = true;
  const res = await gatewayApi(active.baseUrl, 'POST', '/web-search', { body, timeoutMs: 30000, callId });
  if (res.status !== 200) {
    throw new PluginError('SEARCH_FAILED', t(`网关搜索失败（HTTP ${res.status}）。`, `Gateway web search failed (HTTP ${res.status}).`));
  }
  return res.data;
}

async function opBrowser(cfg, args = {}, { callId, sessionCtx } = {}) {
  const target = resolveTargetProfile(cfg, args, sessionCtx);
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
    timeoutMs: 180000,
    callId,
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
  if (resultObj.screenshot) {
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
    timeoutMs: 180000,
    callId,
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
  if (resultObj.screenshot) {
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
  const active = await resolveActiveWorkspace(target, callId);
  const timeoutSec = Math.max(1, Math.min(300, Number(args.timeoutSeconds) || 120));
  const res = await gatewayApi(active.baseUrl, 'POST', '/exec', {
    body: { command, cwd: args.cwd || '/workspace', timeoutMs: timeoutSec * 1000 },
    timeoutMs: Math.min(320000, (timeoutSec + 20) * 1000),
    callId,
  });
  if (res.status !== 200) {
    throw new PluginError('EXEC_FAILED', t(`容器命令执行失败（HTTP ${res.status}）。`, `Container exec failed (HTTP ${res.status}).`));
  }
  return res.data;
}

async function opSave(target, active, { force = false, restartChrome = true, willShutdown = false, reason = 'manual', callId } = {}) {
  const res = await gatewayApi(active.baseUrl, 'POST', '/save', {
    body: { reason, force: Boolean(force), restartChrome: Boolean(restartChrome), willShutdown: Boolean(willShutdown) },
    timeoutMs: 180000,
    callId,
  });
  if (res.status !== 200 || !res.data?.ok) {
    throw new PluginError(
      'SAVE_FAILED',
      t(`加密存档失败（HTTP ${res.status}）：${res.data?.error || '请检查 restoreFailed 状态或日志'}`, `Encrypted save failed (HTTP ${res.status}): ${res.data?.error || ''}`),
      res.data,
    );
  }
  return res.data;
}

async function opDown(target, { noSave = false, force = false, callId } = {}) {
  const { running } = await listRunningWorkspaces(target, callId);
  if (running.length === 0) {
    return { ok: true, alreadyStopped: true, backend: target.backend, repo: target.repo, stopped: [] };
  }
  const stopped = [];
  for (const w of running) {
    if (!noSave && w.baseUrl) {
      sendProgress(callId, 1, 2, t(`正在为 ${w.sn} 执行加密存档…`, `Encrypt-saving ${w.sn} before teardown…`));
      await opSave(target, w, { force, restartChrome: false, willShutdown: true, reason: 'down', callId });
    }
    sendProgress(callId, 2, 2, t(`正在停止并销毁 ${w.sn}…`, `Stopping and destroying ${w.sn}…`));
    if (target.backend === 'github') {
      const delRes = await githubApi('DELETE', `/user/codespaces/${encodeURIComponent(w.sn)}`, { callId });
      if (![200, 202, 204].includes(delRes.status)) {
        const stopRes = await githubApi('POST', `/user/codespaces/${encodeURIComponent(w.sn)}/stop`, { callId });
        if (![200, 202, 204].includes(stopRes.status)) {
          throw new PluginError('DOWN_FAILED', t(`销毁 Codespace ${w.sn} 失败（HTTP ${delRes.status}/${stopRes.status}）。`, `Failed to destroy Codespace ${w.sn}.`));
        }
      }
      stopped.push(w.sn);
    } else {
      const stopRes = await cnbApi('POST', '/workspace/stop', { body: { sn: w.sn }, callId });
      if (![200, 204].includes(stopRes.status)) {
        throw new PluginError('DOWN_FAILED', t(`停止 CNB 实例 ${w.sn} 失败（HTTP ${stopRes.status}）。`, `Failed to stop CNB workspace ${w.sn}.`));
      }
      for (let i = 0; i < 15; i += 1) {
        const cur = await listRunningWorkspaces(target, callId);
        if (!cur.running.some((x) => x.sn === w.sn)) break;
        await sleep(1000);
      }
      await cnbApi('POST', '/workspace/delete', { body: { sn: w.sn }, callId }).catch(() => {});
      stopped.push(w.sn);
    }
  }
  return { ok: true, alreadyStopped: false, backend: target.backend, repo: target.repo, stopped };
}

async function opArchives(target, { callId } = {}) {
  if (target.backend === 'github') {
    const [owner, name] = splitGithubRepo(target.repo);
    const res = await githubApi('GET', `/repos/${owner}/${name}/releases/tags/${encodeURIComponent(target.stateTag)}`, { callId });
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

  const res = await cnbApi('GET', `/${target.repo}/-/releases?page=1&page_size=20`, { callId });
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
  const checks = [];
  let target = null;
  try {
    target = resolveTargetProfile(cfg, args, sessionCtx);
    checks.push({ id: 'profile', ok: true, detail: `${target.label} (${target.backend} · ${target.repo})` });
  } catch (err) {
    checks.push({ id: 'profile', ok: false, detail: err.message });
    return { ok: false, checks };
  }

  // 1. Platform token + repo privacy
  try {
    const priv = await verifyPrivateRepo(target, callId);
    checks.push({ id: 'repo_privacy', ok: true, detail: `${target.repo} (${priv.visibility})` });
  } catch (err) {
    checks.push({ id: 'repo_privacy', ok: false, code: err.code, detail: err.message });
  }

  // 2. Active workspace & gateway health
  try {
    const { running } = await listRunningWorkspaces(target, callId);
    if (running.length === 0) {
      checks.push({ id: 'workspace', ok: true, status: 'idle', detail: t('当前无运行中实例（按需唤醒）', 'No running workspace (on-demand)') });
    } else {
      const w = running[0];
      const hRes = await gatewayApi(w.baseUrl, 'GET', '/health', { timeoutMs: 8000, callId });
      const sRes = await gatewayApi(w.baseUrl, 'GET', '/status', { timeoutMs: 8000, callId });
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
          ? `${w.sn} · ${hRes.data?.resolution || '?'} · ${hRes.data?.displayBackend || '?'} · sha=${String(hRes.data?.imageSha || '').slice(0, 8)}`
          : t(`网关状态异常（health=${hRes.status}, status=${sRes.status}；请核对 CLOUDDIVE_API_TOKEN）`, `Gateway check failed (health=${hRes.status}, status=${sRes.status}; verify CLOUDDIVE_API_TOKEN)`),
      });
    }
  } catch (err) {
    checks.push({ id: 'workspace', ok: false, code: err.code, detail: err.message });
  }

  return {
    ok: checks.every((c) => c.ok),
    profile: target.id,
    backend: target.backend,
    repo: target.repo,
    pluginVersion: PLUGIN_VERSION,
    checks,
  };
}

async function opManage(cfg, args = {}, { callId, sessionId, sessionCtx } = {}) {
  const op = String(args.operation || '').trim().toLowerCase();
  if (op === 'doctor') {
    return opDoctor(cfg, args, { callId, sessionCtx });
  }
  const target = resolveTargetProfile(cfg, args, sessionCtx);

  if (op === 'archives') return opArchives(target, { callId });
  if (op === 'down') {
    const res = await opDown(target, { noSave: Boolean(args.noSave), force: Boolean(args.force), callId });
    return res;
  }

  const active = await resolveActiveWorkspace(target, callId);

  if (op === 'save') {
    return opSave(target, active, { force: Boolean(args.force), restartChrome: true, willShutdown: false, reason: 'manual', callId });
  }
  if (op === 'set_resolution') {
    const cleanRes = normalizeResolution(args.resolution);
    if (!cleanRes) throw new PluginError('INVALID_ARGS', t('请提供目标分辨率 resolution（如 1920x1080）。', 'Provide target resolution (e.g. 1920x1080).'));
    const res = await gatewayApi(active.baseUrl, 'POST', '/resolution', { body: { resolution: cleanRes }, timeoutMs: 20000, callId });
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
      const res = await gatewayApi(active.baseUrl, 'GET', '/control', { callId });
      return res.data;
    }
    if (owner !== 'user' && owner !== 'agent') {
      throw new PluginError('INVALID_ARGS', t('owner 只能为 status / user / agent。', 'owner must be status, user, or agent.'));
    }
    const res = await gatewayApi(active.baseUrl, 'POST', '/control', { body: { control: owner }, callId });
    return res.data;
  }
  if (op === 'overlay') {
    const ov = args.overlay && typeof args.overlay === 'object' ? args.overlay : { type: 'list' };
    const ovType = String(ov.type || 'list').toLowerCase();
    if (ovType === 'list') {
      return (await gatewayApi(active.baseUrl, 'GET', '/overlay', { callId })).data;
    }
    if (ovType === 'clear') {
      const q = ov.id ? `?id=${encodeURIComponent(ov.id)}` : '';
      return (await gatewayApi(active.baseUrl, 'DELETE', `/overlay${q}`, { callId })).data;
    }
    return (await gatewayApi(active.baseUrl, 'POST', '/overlay', { body: ov, callId })).data;
  }
  if (op === 'packages') {
    const pAct = String(args.packageAction || 'list').toLowerCase();
    if (pAct === 'list') return (await gatewayApi(active.baseUrl, 'GET', '/packages', { callId })).data;
    if (pAct === 'sync') return (await gatewayApi(active.baseUrl, 'POST', '/packages/sync', { body: {}, timeoutMs: 180000, callId })).data;
    const specs = Array.isArray(args.specs) ? args.specs.map((s) => String(s).trim()).filter(Boolean) : [];
    if (specs.length === 0) throw new PluginError('INVALID_ARGS', t('请提供至少一个软件包 spec（如 apt:htop）。', 'Provide at least one package spec (e.g. apt:htop).'));
    if (pAct === 'install') {
      return (await gatewayApi(active.baseUrl, 'POST', '/packages/install', { body: { specs, persist: true }, timeoutMs: 180000, callId })).data;
    }
    if (pAct === 'remove') {
      return (await gatewayApi(active.baseUrl, 'POST', '/packages/remove', { body: { specs, uninstall: false }, timeoutMs: 120000, callId })).data;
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
      const putRes = await gatewayApi(active.baseUrl, 'PUT', `/file?path=${encodeURIComponent(remotePath)}`, {
        body: readRes.result.content,
        headers: { 'Content-Type': 'application/octet-stream' },
        timeoutMs: 60000,
        callId,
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
      });
      if (dlRes.status !== 200) {
        throw new PluginError('DOWNLOAD_FAILED', t(`下载失败（HTTP ${dlRes.status}）。`, `Download failed (HTTP ${dlRes.status}).`));
      }
      const writeRes = await cindy.node.request({
        method: 'local/write_workdir_file',
        params: { workdir: sessionCtx.workdir, localPath, content: dlRes.rawBody },
        callId,
        cancelWithCall: Boolean(callId),
      });
      if (!writeRes?.ok) throw new PluginError('LOCAL_WRITE_FAILED', writeRes?.message || 'Failed to write local file.');
      return { ok: true, direction: 'download', remotePath, localPath: writeRes.result.localPath, bytes: writeRes.result.bytes };
    }
    throw new PluginError('INVALID_ARGS', t('fileAction 仅支持 upload 或 download。', 'fileAction must be upload or download.'));
  }

  throw new PluginError('INVALID_ARGS', t(`不支持的管理操作：${op}`, `Unsupported operation: ${op}`));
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
  const cfg = await readKvConfig();
  const target = {
    id: cardCtx.profile,
    label: cardCtx.label,
    backend: cardCtx.backend,
    repo: cardCtx.repo,
    branch: cardCtx.branch || DEFAULT_BRANCH,
    port: cardCtx.port || DEFAULT_PORT,
    stateTag: DEFAULT_STATE_TAG,
  };

  try {
    if (action === 'open_viewer') {
      const ticket = await mintViewerTicket(cardCtx.baseUrl);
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
      await gatewayApi(cardCtx.baseUrl, 'POST', '/control', { body: { control: 'agent' } });
      await gatewayApi(cardCtx.baseUrl, 'DELETE', '/overlay?id=handoff-callout').catch(() => {});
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
      const hRes = await gatewayApi(cardCtx.baseUrl, 'GET', '/health', { timeoutMs: 8000 }).catch(() => ({ data: {} }));
      updateCard(
        msg.callId,
        renderDesktopCard({
          callId: msg.callId,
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
      );
      return;
    }

    if (action === 'down') {
      await opDown(target, { noSave: false, force: false });
      updateCard(
        msg.callId,
        renderDesktopCard({
          callId: msg.callId,
          label: cardCtx.label,
          repo: cardCtx.repo,
          backend: cardCtx.backend,
          sn: cardCtx.sn,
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
// BroadcastChannel RPC Bridge for ui/settings.html & ui/workspace.html
// ---------------------------------------------------------------------------

const bc = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;

async function handleUiRpc(msg) {
  const { reqId, method, params } = msg;
  if (!reqId || recentRpcIds.has(reqId)) return;
  recentRpcIds.add(reqId);
  if (recentRpcIds.size > 200) {
    const first = recentRpcIds.values().next().value;
    recentRpcIds.delete(first);
  }

  const reply = (ok, payload) => {
    bc?.postMessage({
      type: 'rpc-reply',
      reqId,
      ok,
      ...(ok ? { result: payload } : { error: payload }),
    });
  };

  try {
    const cfg = await readKvConfig();
    if (method === 'ui/import_local_cli') {
      const scan = await cindy.node.request({ method: 'local/scan_clouddive_home', params: {} });
      if (!scan?.ok) throw new PluginError('SCAN_FAILED', scan?.message || 'Failed to scan ~/.config/clouddive');
      const found = Array.isArray(scan.result?.profiles) ? scan.result.profiles : [];
      const existing = Array.isArray(cfg.profiles) ? [...cfg.profiles] : [];
      const byId = new Map(existing.map((p) => [p.id, p]));
      let added = 0;
      let updated = 0;
      for (const p of found) {
        const prev = byId.get(p.id);
        const merged = {
          id: p.id,
          label: p.label || p.id,
          backend: p.backend,
          repo: p.repo,
          branch: p.branch || DEFAULT_BRANCH,
          port: p.port || DEFAULT_PORT,
          stateTag: p.stateTag || DEFAULT_STATE_TAG,
          resolution: p.resolution || prev?.resolution || '',
          cpus: p.cpus || prev?.cpus || null,
          machine: p.machine || prev?.machine || '',
          location: p.location || prev?.location || '',
          workdirBinding: prev?.workdirBinding || '',
        };
        if (prev) updated += 1;
        else added += 1;
        byId.set(p.id, merged);
      }
      const nextProfiles = [...byId.values()];
      const nextDefault = cfg.defaultProfileId && byId.has(cfg.defaultProfileId)
        ? cfg.defaultProfileId
        : (nextProfiles.find((p) => p.id.includes('cindy'))?.id || nextProfiles[0]?.id || '');
      const nextCfg = {
        ...cfg,
        profiles: nextProfiles,
        defaultProfileId: nextDefault,
      };
      await writeKvConfig(nextCfg);
      bc?.postMessage({ type: 'settings-changed' });
      reply(true, {
        homeExists: Boolean(scan.result?.homeExists),
        found: found.length,
        added,
        updated,
        defaultProfileId: nextDefault,
        profiles: nextProfiles,
      });
      return;
    }

    if (method === 'ui/doctor') {
      const result = await opDoctor(cfg, { profile: params?.profile, repo: params?.repo, backend: params?.backend }, {});
      reply(true, result);
      return;
    }

    if (method === 'ui/list_statuses') {
      const list = Array.isArray(cfg.profiles) ? cfg.profiles : [];
      const results = await Promise.all(
        list.slice(0, 12).map(async (p) => {
          try {
            const st = await opStatus(cfg, { profile: p.id }, {});
            return { id: p.id, label: p.label || p.id, backend: p.backend, repo: p.repo, ok: true, ...st };
          } catch (err) {
            return {
              id: p.id,
              label: p.label || p.id,
              backend: p.backend,
              repo: p.repo,
              ok: false,
              errorCode: err?.code || 'ERROR',
              error: err instanceof Error ? err.message : String(err),
              runningCount: 0,
              workspaces: [],
            };
          }
        }),
      );
      reply(true, { profiles: results, defaultProfileId: cfg.defaultProfileId });
      return;
    }

    if (method === 'ui/up') {
      const result = await opUp(cfg, { profile: params?.profile, resolution: params?.resolution, openViewer: params?.openViewer !== false }, {});
      reply(true, result);
      return;
    }

    if (method === 'ui/open_viewer') {
      const result = await opOpenViewer(cfg, { profile: params?.profile, openInSidebar: true }, {});
      reply(true, result);
      return;
    }

    if (method === 'ui/set_resolution') {
      const result = await opManage(cfg, { operation: 'set_resolution', profile: params?.profile, resolution: params?.resolution }, {});
      reply(true, result);
      return;
    }

    if (method === 'ui/save') {
      const result = await opManage(cfg, { operation: 'save', profile: params?.profile }, {});
      reply(true, result);
      return;
    }

    if (method === 'ui/down') {
      const result = await opManage(cfg, { operation: 'down', profile: params?.profile }, {});
      reply(true, result);
      return;
    }

    if (method === 'ui/archives') {
      const result = await opManage(cfg, { operation: 'archives', profile: params?.profile }, {});
      reply(true, result);
      return;
    }

    reply(false, `Unknown UI RPC method: ${method}`);
  } catch (err) {
    reply(false, err instanceof Error ? err.message : String(err));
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

cindy.onHostMessage(async (msg) => {
  if (!msg || typeof msg !== 'object') return;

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
      default:
        throw new PluginError('UNKNOWN_TOOL', `Unknown tool: ${msg.tool}`);
    }

    await cindy.send({ type: 'tool-result', callId, ok: true, result });
  } catch (err) {
    const code = err instanceof PluginError ? err.code : 'CLOUDDIVE_ERROR';
    const message = err instanceof Error ? err.message : String(err);
    await cindy.send({
      type: 'tool-result',
      callId,
      ok: false,
      errorCode: code,
      message,
    });
  }
});
