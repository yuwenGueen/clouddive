import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import vm from 'node:vm';
import { buildExecEnv, openInOrcaTab, openInStandaloneWindow } from './orca-viewer.mjs';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

const KV_STORAGE_KEY = 'clouddive_kv_v1';
const ALLOWED_SECRET_KEYS = [
  'cnb_token',
  'github_token',
  'clouddive_api_token',
  'archive_key',
  'cnb_git_token',
  'gateway_sync_token',
  'github_sync_pat',
];

const FETCH_HOST_RULES = [
  { test: (h) => h === 'api.cnb.cool', secretKey: 'cnb_token', fallbackGh: false },
  { test: (h) => h === 'api.github.com', secretKey: 'github_token', fallbackGh: true },
  { test: (h) => /^[a-z0-9-]+\.cnb\.run$/i.test(h), secretKey: 'clouddive_api_token', fallbackGh: false },
  { test: (h) => /^[a-z0-9-]+\.app\.github\.dev$/i.test(h), secretKey: 'clouddive_api_token', fallbackGh: false },
];

const DEFAULT_SECRET_BINDINGS = {
  cnb_git_token: [
    'cnb/bootstrap_repo',
    'cnb/patch_spec',
    'cnb/inspect_remote_secrets_global',
    'cnb/inspect_remote_secrets_global_gateway',
    'cnb/inspect_remote_secrets_global_archive',
    'cnb/inspect_remote_secrets_global_both',
    'cnb/adopt_remote_secrets_to_scope_global',
    'cnb/prepare_isolated_new',
    'cnb/sync_secrets_api_only',
    'cnb/sync_secrets',
  ],
  gateway_sync_token: [
    'cnb/inspect_remote_secrets_global_gateway',
    'cnb/inspect_remote_secrets_global_both',
    'cnb/sync_secrets_api_only',
    'cnb/sync_secrets',
    'github/sync_secrets_gh_api_only',
    'github/sync_secrets_gh',
    'github/sync_secrets_pat_api_only',
    'github/sync_secrets',
  ],
  archive_key: [
    'cnb/inspect_remote_secrets_global_archive',
    'cnb/inspect_remote_secrets_global_both',
    'cnb/sync_secrets',
    'github/sync_secrets_gh',
    'github/sync_secrets',
  ],
  github_sync_pat: [
    'github/sync_secrets_pat_api_only',
    'github/sync_secrets',
  ],
};

function loadSecretBindingsMap(pluginRoot) {
  const map = new Map();
  let source = DEFAULT_SECRET_BINDINGS;
  const jsonPath = path.join(pluginRoot, 'core', 'secret-bindings.json');
  if (fs.existsSync(jsonPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        source = parsed;
      }
    } catch {}
  }
  for (const [key, methods] of Object.entries(source)) {
    if (!Array.isArray(methods)) continue;
    for (const m of methods) {
      if (!map.has(m)) map.set(m, []);
      if (!map.get(m).includes(key)) map.get(m).push(key);
    }
  }
  return map;
}

function scrubSecrets(text, secretValues) {
  let out = String(text ?? '');
  for (const val of secretValues) {
    if (typeof val === 'string' && val.length >= 6) {
      out = out.split(val).join('[REDACTED]');
    }
  }
  return out;
}

function cloneJson(val) {
  if (val === undefined) return null;
  return JSON.parse(JSON.stringify(val));
}

function makeFakeResponse(status, bodyObjOrText) {
  const raw = typeof bodyObjOrText === 'string' ? bodyObjOrText : JSON.stringify(bodyObjOrText ?? {});
  const ok = status >= 200 && status < 300;
  return {
    ok,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    async text() {
      return raw;
    },
    async json() {
      return JSON.parse(raw);
    },
  };
}

export async function createCloudDiveBridge(
  orca,
  {
    pluginRoot,
    pluginHome = process.env.CLOUDDIVE_PLUGIN_HOME || path.join(os.homedir(), '.clouddive-orca-plugin'),
    fetchImpl = globalThis.fetch,
    openOrcaTabImpl = openInOrcaTab,
    openWindowImpl = openInStandaloneWindow,
  } = {},
) {
  // Isolate Orca plugin vault/locks from Cindy (~/.clouddive-plugin) so services never collide.
  process.env.CLOUDDIVE_WORKER_NO_AUTOSTART = '1';
  process.env.CLOUDDIVE_PLUGIN_HOME = pluginHome;

  const coreWorkerPath = path.join(pluginRoot, 'core', 'node', 'worker.cjs');
  const coreMainPath = path.join(pluginRoot, 'core', 'main.js');
  const workerMod = require(coreWorkerPath);
  const methodSecretBindings = loadSecretBindingsMap(pluginRoot);

  // Cached local gh CLI token check (15s TTL; never exposed to UI)
  let ghTokenCache = { checkedAt: 0, token: '' };
  async function readGhCliToken({ force = false } = {}) {
    const now = Date.now();
    if (!force && now - ghTokenCache.checkedAt < 15_000) {
      return ghTokenCache.token;
    }
    try {
      const { stdout } = await execFileAsync('gh', ['auth', 'token'], {
        timeout: 4000,
        env: buildExecEnv(),
      });
      const tok = String(stdout || '').trim();
      ghTokenCache = { checkedAt: now, token: tok };
      return tok;
    } catch {
      ghTokenCache = { checkedAt: now, token: '' };
      return '';
    }
  }

  async function readOrcaSetting(key, fallback) {
    try {
      const all = await orca.settings.get();
      const bag = all && typeof all.settings === 'object' ? all.settings : all;
      const val = bag && typeof bag === 'object' ? bag[key] : undefined;
      return val !== undefined && val !== null && val !== '' ? val : fallback;
    } catch {
      return fallback;
    }
  }

  async function getSecretRaw(key) {
    try {
      const res = await orca.secrets.get(key);
      if (typeof res === 'string') return res.trim();
      if (res && typeof res === 'object' && typeof res.value === 'string') return res.value.trim();
      return '';
    } catch {
      return '';
    }
  }

  async function setSecretRaw(key, value) {
    if (!ALLOWED_SECRET_KEYS.includes(key)) {
      throw new Error(`Unsupported secret key: ${key}`);
    }
    const clean = String(value || '').trim();
    if (!clean) throw new Error('Secret value cannot be empty');
    await orca.secrets.set(key, clean);
    // Keep github_sync_pat mirrored when saving github_token so worker secret sync works seamlessly.
    if (key === 'github_token') {
      await orca.secrets.set('github_sync_pat', clean).catch(() => {});
    }
    return { ok: true };
  }

  async function deleteSecretRaw(key) {
    if (!ALLOWED_SECRET_KEYS.includes(key)) {
      throw new Error(`Unsupported secret key: ${key}`);
    }
    await orca.secrets.delete(key);
    if (key === 'github_token') {
      await orca.secrets.delete('github_sync_pat').catch(() => {});
    }
    return { ok: true };
  }

  async function getSecretsStatusList() {
    const [values, ghTok] = await Promise.all([
      Promise.all(ALLOWED_SECRET_KEYS.map(async (key) => [key, Boolean(await getSecretRaw(key))])),
      readGhCliToken().catch(() => ''),
    ]);
    return values.map(([key, saved]) => ({
      key,
      saved,
      hostAvailable: key === 'github_token' ? Boolean(ghTok) : false,
    }));
  }

  // Statusbar updater bridge
  async function updateOrcaStatusBarFromTitle(titleRaw, { running = false, waking = false } = {}) {
    const cleaned = String(titleRaw || 'CloudDive')
      .replace(/^[🟢🟡⚪🔴⚫🔵●•\s]+/u, '')
      .trim()
      .slice(0, 64) || 'CloudDive';
    const tone = waking ? 'warning' : running ? 'success' : 'neutral';
    try {
      await orca.host.call('statusBar.update', {
        id: 'clouddive-status',
        text: cleaned,
        icon: 'cloud',
        tone,
        tooltip: running
          ? `${cleaned} — 点击在 Orca 分屏打开云桌面`
          : 'CloudDive 云桌面 — 点击打开侧边栏配置或唤醒',
      });
    } catch (err) {
      orca.log?.(`statusBar.update skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // In-process BroadcastChannel hub connecting VM brain <-> Orca panels
  const channelSubscribers = new Map();
  class InProcessBroadcastChannel {
    constructor(name) {
      this.name = String(name || 'default');
      this.onmessage = null;
      if (!channelSubscribers.has(this.name)) channelSubscribers.set(this.name, new Set());
      channelSubscribers.get(this.name).add(this);
    }
    postMessage(data) {
      const peers = channelSubscribers.get(this.name);
      if (!peers) return;
      for (const peer of peers) {
        if (peer === this) continue;
        if (typeof peer.onmessage === 'function') {
          queueMicrotask(() => {
            try {
              peer.onmessage({ data });
            } catch {}
          });
        }
      }
    }
    close() {
      channelSubscribers.get(this.name)?.delete(this);
    }
  }

  const hostChannel = new InProcessBroadcastChannel('clouddive-plugin-v1');
  const pendingRpc = new Map();
  const pendingToolCalls = new Map();
  let hostMessageHandler = null;

  hostChannel.onmessage = (ev) => {
    const data = ev?.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'rpc-ack') return;
    if (data.type === 'rpc-reply' && data.reqId && pendingRpc.has(data.reqId)) {
      const entry = pendingRpc.get(data.reqId);
      pendingRpc.delete(data.reqId);
      clearTimeout(entry.timer);
      if (data.ok) {
        entry.resolve(cloneJson(data.result));
      } else {
        const err = new Error(String(data.error || 'RPC failed'));
        if (data.errorCode) err.code = String(data.errorCode);
        if (data.details !== undefined) err.details = cloneJson(data.details);
        entry.reject(err);
      }
      return;
    }
    // Forward boot-log / settings-changed / vault-scopes-changed broadcasts to open Orca panels
    try {
      orca.panels.post('clouddive.broadcast', cloneJson(data));
    } catch {}
  };

  // Virtual local fetch for /kv and /secrets inside main.js
  async function vmFetch(url, options = {}) {
    const target = String(url || '');
    const method = String(options?.method || 'GET').toUpperCase();
    if (target === '/kv') {
      if (method === 'PUT' || method === 'POST') {
        const rawBody = typeof options?.body === 'string' ? options.body : JSON.stringify(options?.body ?? {});
        const parsed = JSON.parse(rawBody);
        await orca.storage.set(KV_STORAGE_KEY, parsed);
        return makeFakeResponse(200, { ok: true });
      }
      const existing = await orca.storage.get(KV_STORAGE_KEY);
      if (existing === null || existing === undefined) {
        return makeFakeResponse(404, { error: 'not found' });
      }
      const val = existing && typeof existing === 'object' && 'value' in existing && Object.keys(existing).length === 1
        ? existing.value
        : existing;
      if (val === null || val === undefined) {
        return makeFakeResponse(404, { error: 'not found' });
      }
      return makeFakeResponse(200, val);
    }
    if (target === '/secrets') {
      const list = await getSecretsStatusList();
      return makeFakeResponse(200, list);
    }
    throw new Error(`Disallowed sandbox fetch target: ${target}`);
  }

  // Host-mediated HTTPS fetch matching Cindy's cindy.fetch contract & allowlist
  async function cindyFetchShim(req = {}) {
    const rawUrl = String(req?.url || '').trim();
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { ok: false, errorCode: 'INVALID_URL', message: 'Invalid request URL' };
    }
    if (parsed.protocol !== 'https:') {
      return { ok: false, errorCode: 'DISALLOWED_PROTOCOL', message: 'Only HTTPS requests are permitted' };
    }
    const host = parsed.hostname.toLowerCase();
    const rule = FETCH_HOST_RULES.find((r) => r.test(host));
    if (!rule) {
      return { ok: false, errorCode: 'HOST_NOT_ALLOWED', message: `Host not in CloudDive allowlist: ${host}` };
    }

    let token = await getSecretRaw(rule.secretKey);
    if (!token && rule.fallbackGh) {
      token = await readGhCliToken();
    }
    if (!token) {
      return {
        ok: false,
        errorCode: 'CREDENTIALS_MISSING',
        message: `缺少必需凭证 ${rule.secretKey}（请在「连接」页配置）`,
      };
    }

    const reqHeaders = {};
    for (const [k, v] of Object.entries(req.headers || {})) {
      const lower = k.toLowerCase();
      if (lower === 'authorization' || lower === 'host') continue;
      reqHeaders[k] = String(v);
    }
    reqHeaders.Authorization = `Bearer ${token}`;

    const timeoutMs = Math.max(2000, Math.min(120_000, Number(req.timeoutMs) || 30_000));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const resp = await fetchImpl(parsed.toString(), {
        method: String(req.method || 'GET').toUpperCase(),
        headers: reqHeaders,
        ...(req.body !== undefined ? { body: typeof req.body === 'string' ? req.body : JSON.stringify(req.body) } : {}),
        redirect: 'manual',
        signal: controller.signal,
      });
      const respBody = await resp.text();
      const respHeaders = {};
      resp.headers.forEach((v, k) => {
        respHeaders[k] = v;
      });
      return {
        ok: true,
        status: resp.status,
        headers: respHeaders,
        body: scrubSecrets(respBody, [token]),
        truncated: false,
      };
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const isAbort = err?.name === 'AbortError' || /abort|timeout/i.test(rawMsg);
      return {
        ok: false,
        errorCode: isAbort ? 'TIMEOUT' : 'NETWORK_ERROR',
        message: scrubSecrets(rawMsg, [token]),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  // In-process Node worker RPC with exact method-scoped secretBindings
  async function cindyNodeRequestShim({ method, params = {} } = {}) {
    const boundKeys = methodSecretBindings.get(method) || [];
    const injectedSecrets = {};
    const secretValues = [];
    for (const key of boundKeys) {
      let val = await getSecretRaw(key);
      if (!val && key === 'github_sync_pat') {
        val = await getSecretRaw('github_token');
      }
      if (!val) {
        return {
          ok: false,
          errorCode: 'PERMISSION_DENIED',
          message: `Node 请求需要先配置凭证「${key}」`,
        };
      }
      injectedSecrets[key] = val;
      secretValues.push(val);
    }
    try {
      const result = await workerMod.handleRpcMethod(method, params, { secrets: injectedSecrets }, { fromStdio: false });
      const isPlainObj = Boolean(result && typeof result === 'object' && !Array.isArray(result));
      return isPlainObj ? { ok: true, ...result, result } : { ok: true, result };
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const code = err?.errorCode || err?.code || 'WORKER_ERROR';
      return {
        ok: false,
        errorCode: typeof code === 'string' ? code : 'WORKER_ERROR',
        message: scrubSecrets(rawMsg, secretValues),
        ...(err?.data !== undefined ? { data: err.data } : {}),
      };
    }
  }

  async function openViewerWithMode(viewerUrl, baseUrl, { openMode = 'orca-tab', split = '' } = {}) {
    if (openMode === 'window') {
      return openWindowImpl(viewerUrl);
    }
    const defaultSplit = await readOrcaSetting('defaultSplit', 'right');
    const orcaCliPath = await readOrcaSetting('orcaCliPath', '');
    return openOrcaTabImpl(viewerUrl, baseUrl, {
      split: split || defaultSplit || 'right',
      orcaCliPath,
    });
  }

  let pendingViewerPrefs = null;

  const cindyHostApi = {
    fetch: cindyFetchShim,
    node: {
      request: cindyNodeRequestShim,
    },
    async preview(req) {
      const url = String(req?.url || '').trim();
      if (!url) return { ok: false, errorCode: 'NO_URL', message: 'Missing viewer URL' };
      const prefs = pendingViewerPrefs || { openMode: 'orca-tab', split: '' };
      pendingViewerPrefs = null;
      return openViewerWithMode(url, req?.baseUrl || '', prefs);
    },
    ui: {
      async updateContribution(id, updater) {
        if (id !== 'statusbar-browser') return { ok: true };
        const patch = typeof updater === 'function' ? updater() : updater;
        const title = String(patch?.title || 'CloudDive');
        const waking = /唤醒中|Waking/i.test(title);
        const running = !waking && /🟢|·/.test(title);
        await updateOrcaStatusBarFromTitle(title, { running, waking });
        return { ok: true };
      },
    },
    async request(req) {
      if (req?.kind === 'app-context') {
        return { ok: true, context: { locale: 'zh-CN', uiLocale: 'zh-CN', host: 'orca' } };
      }
      return { ok: false };
    },
    async ping() {
      return { ok: true };
    },
    async send(msg) {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'notify' && msg.text) {
        try {
          await orca.host.call('notifications.show', { title: 'CloudDive', body: String(msg.text) });
        } catch {}
        return;
      }
      if (msg.type === 'tool-result' && msg.callId && pendingToolCalls.has(msg.callId)) {
        const entry = pendingToolCalls.get(msg.callId);
        pendingToolCalls.delete(msg.callId);
        clearTimeout(entry.timer);
        if (msg.ok) entry.resolve(cloneJson(msg.result));
        else {
          const err = new Error(String(msg.message || 'Tool failed'));
          if (msg.errorCode) err.code = String(msg.errorCode);
          entry.reject(err);
        }
      }
    },
    onHostMessage(fn) {
      hostMessageHandler = fn;
    },
  };

  // Boot core/main.js inside isolated VM context
  const vmContext = vm.createContext({
    cindy: cindyHostApi,
    fetch: vmFetch,
    BroadcastChannel: InProcessBroadcastChannel,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    Headers,
    Response,
    AbortController,
    AbortSignal,
    crypto: globalThis.crypto || crypto.webcrypto,
    atob: globalThis.atob,
    btoa: globalThis.btoa,
    Buffer,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    queueMicrotask,
    structuredClone,
    console: {
      log: (...a) => orca.log?.(a.map(String).join(' ')),
      warn: (...a) => orca.log?.(`[warn] ${a.map(String).join(' ')}`),
      error: (...a) => orca.log?.(`[err] ${a.map(String).join(' ')}`),
    },
  });

  const mainSource = fs.readFileSync(coreMainPath, 'utf8');
  const script = new vm.Script(mainSource, { filename: 'clouddive-core-main.js' });
  script.runInContext(vmContext);

  function rawBroadcastRpc(method, params = {}, timeoutMs = 120_000) {
    const reqId = `orca-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpc.delete(reqId);
        reject(new Error(`RPC timeout (${method})`));
      }, Math.max(5000, Number(timeoutMs) || 65_000));
      pendingRpc.set(reqId, { resolve, reject, timer });
      hostChannel.postMessage({ type: 'rpc-call', reqId, method, params });
    });
  }

  async function callTool(tool, args = {}, timeoutMs = 330_000) {
    if (typeof hostMessageHandler !== 'function') {
      throw new Error('CloudDive brain not initialized');
    }
    const callId = `orca-tool-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingToolCalls.delete(callId);
        reject(new Error(`Tool timeout (${tool})`));
      }, Math.max(5000, Number(timeoutMs) || 120_000));
      pendingToolCalls.set(callId, { resolve, reject, timer });
      void Promise.resolve(hostMessageHandler({ type: 'tool-call', callId, tool, args })).catch((err) => {
        if (pendingToolCalls.has(callId)) {
          pendingToolCalls.delete(callId);
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  async function callUiRpc(method, params = {}, timeoutMs = 120_000) {
    if (method === 'ui/open_viewer') {
      const res = await callTool(
        'clouddive_open_viewer',
        {
          profile: params?.profile,
          repo: params?.repo,
          backend: params?.backend,
          branch: params?.branch,
          mode: params?.mode,
          openInSidebar: false,
        },
        Math.max(45_000, timeoutMs),
      );
      if (res?.viewerUrl) {
        const previewResult = await openViewerWithMode(res.viewerUrl, res.baseUrl || '', {
          openMode: params?.openMode === 'window' ? 'window' : 'orca-tab',
          split: params?.split || '',
        });
        return { ...res, previewOpened: Boolean(previewResult?.ok), previewResult };
      }
      return res;
    }

    if (method === 'ui/up') {
      const wantOpen = params?.openViewer !== false;
      const upRes = await rawBroadcastRpc('ui/up', { ...params, openViewer: false }, Math.max(330_000, timeoutMs));
      if (wantOpen) {
        const viewerUrl = upRes?.viewerUrl || '';
        const baseUrl = upRes?.baseUrl || '';
        if (viewerUrl) {
          const previewResult = await openViewerWithMode(viewerUrl, baseUrl, {
            openMode: params?.openMode === 'window' ? 'window' : 'orca-tab',
            split: params?.split || '',
          });
          return { ...upRes, previewOpened: Boolean(previewResult?.ok), previewResult };
        }
        try {
          const openRes = await callUiRpc(
            'ui/open_viewer',
            { profile: params?.profile || upRes?.profile, openMode: params?.openMode || 'orca-tab', split: params?.split || '' },
            45_000,
          );
          return { ...upRes, previewOpened: Boolean(openRes?.previewOpened), previewResult: openRes?.previewResult };
        } catch {}
      }
      return upRes;
    }

    if (method === 'ui/control') {
      return callTool(
        'clouddive_manage',
        {
          operation: 'control',
          profile: params?.profile,
          owner: params?.owner === 'user' ? 'user' : params?.owner === 'agent' ? 'agent' : 'status',
        },
        30_000,
      );
    }

    if (method === 'ui/overlay_clear') {
      return callTool(
        'clouddive_manage',
        {
          operation: 'overlay',
          profile: params?.profile,
          overlay: { type: 'clear' },
        },
        20_000,
      );
    }

    return rawBroadcastRpc(method, params, timeoutMs);
  }

  return {
    callUiRpc,
    callTool,
    readOrcaSetting,
    getSecretsStatus: getSecretsStatusList,
    setSecret: setSecretRaw,
    deleteSecret: deleteSecretRaw,
    async refreshStatusBar() {
      try {
        await rawBroadcastRpc('ui/list_statuses', {}, 25_000);
      } catch {}
    },
    dispose() {
      hostChannel.close();
      for (const entry of pendingRpc.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error('CloudDive worker disposed'));
      }
      pendingRpc.clear();
      for (const entry of pendingToolCalls.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error('CloudDive worker disposed'));
      }
      pendingToolCalls.clear();
    },
  };
}
