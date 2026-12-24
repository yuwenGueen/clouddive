/* global BroadcastChannel, fetch, crypto, document */
(function () {
  const CHANNEL_NAME = 'clouddive-plugin-v1';
  const PRESET_RESOLUTIONS = ['1920x1080', '1280x800', '1440x900', '1600x900', '1920x1200', '2560x1440'];
  const bc = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;
  const pendingRpc = new Map();

  const STRINGS = {
    'zh-CN': {
      title: 'CloudDive 云桌面控制台',
      subtitle: '无需安装 CLI，在 Cindy 内按需拉起持久化 Linux 云桌面与内置远程浏览器。',
      btn_init_toggle: '+ 新建 / 初始化云桌面',
      btn_refresh: '刷新状态',
      btn_refreshing: '刷新中…',
      btn_close: '关闭',
      ph_url_go: '输入任意网址回车直达云端 Chrome（休眠自动唤醒，如 github.com）',
      btn_url_go: '直达浏览',
      btn_url_going: '正在打开…',
      init_panel_title: '新建 / 初始化云桌面私有运行仓',
      f_backend: '云端后端',
      f_owner: '组织 / 用户名 (Owner)',
      btn_discover: '自动识别',
      f_repo_name: '私有仓名称',
      f_profile_id: '档案标识 (ID)',
      f_cpus: 'CPU 核数',
      f_resolution: '默认分辨率',
      vault_iso_toggle: '为该档案新开局部独立 Vault',
      vault_iso_sub: '关闭 = 继承全局 Vault（省事）；开启 = 独立目录与独立密钥，与全局和其他档案彻底隔离',
      f_vault_scope: '局部 Vault 域名称',
      f_vault_provider: '独立 Vault 提供方',
      opt_vault_enc: '本地独立加密 Vault（AES-256-GCM，推荐）',
      opt_vault_http: '本地回环 HTTP Vault 服务（如自建/企业 Vault）',
      f_vault_token_cnb: '该隔离域专属 CNB_TOKEN',
      f_vault_token_gh: '该隔离域专属 GitHub PAT',
      ph_vault_token: '仅加密存入 vaults/<scope>/secrets.enc，不污染全局保险库',
      f_vault_endpoint: '回环 Vault 服务地址',
      f_vault_token_env: '鉴权令牌环境变量名（可选）',
      sec_cnb_secrets_adv: '可选：自定义 CNB 密钥仓与独立密钥文件名（默认 clouddive-<id>.yml）',
      f_secrets_repo: 'CNB 私有密钥仓',
      f_secrets_file: 'CNB 独立密钥文件名',
      vault_badge_global: '全局 Vault',
      vault_badge_isolated: (s) => `独立 Vault · ${s}`,
      btn_update_iso_token: '更新局部令牌',
      btn_save_token: '保存',
      ph_iso_token: '输入新令牌覆盖该隔离域',
      banner_iso_token_updated: (scope, key) => `✓ 已更新局部独立 Vault「${scope}」中的 ${key}（不影响全局与其他档案）。`,
      msg_need_iso_token: '开启本地独立加密 Vault 时，请填写该隔离域专属平台令牌（绝不借用全局保险库）。',
      msg_need_iso_endpoint: '选择本地回环 HTTP Vault 时，请填写回环服务地址（如 http://127.0.0.1:8200）。',
      btn_init_submit: '一键创建并初始化',
      btn_init_running: '初始化中…',
      status_running: '运行中',
      status_idle: '已休眠',
      status_error: '查询异常',
      pill_default: '默认',
      pill_restore_warn: '恢复异常（勿强存）',
      pill_restart_req: '待按新规格重启',
      res_label: '热切分辨率：',
      cpu_label: '核数：',
      btn_wake: '唤醒并打开',
      btn_waking: '唤醒中…',
      btn_open: '右侧栏打开',
      btn_restart_spec: '存档并按新规格重启',
      btn_restarting: '重启中…',
      btn_save: '加密存档',
      btn_saving: '存档中…',
      btn_down: '存档并关机',
      btn_downing: '关机中…',
      btn_archives: '存档历史',
      btn_doctor: '体检',
      btn_ext_open: '在外部浏览器打开 ↗',
      empty_title: '开启你的第一台 CloudDive 云桌面',
      empty_desc: '2 步即可开机（无需安装任何命令行工具）：1) 在「插件 → CloudDive 云桌面」设置页保存 CNB 令牌或 GitHub 凭证；2) 点击下方按钮一键创建并初始化私有运行仓。',
      archives_header: (id, tag) => `${id} · 远端加密快照（${tag}）`,
      archives_empty: '当前 Release 中暂无加密存档文件。',
      banner_saved: (id) => `${id} 加密存档完成。`,
      banner_down: (id) => `${id} 已存档并销毁云端实例。`,
      banner_resized: (id, r) => `${id} 已无重启热切至 ${r}。`,
      banner_opened: (id) => `已在 Cindy 右侧栏展开 ${id} 实时云桌面。`,
      banner_browsed: (id, url) => `已在 ${id} 导航至 ${url} 并展开右侧栏。`,
      banner_host_not_ready: (url) =>
        `云桌面已就绪${url ? `（已导航至 ${url}）` : ''}，但当前主视图没有台前对话任务可挂载右侧栏预览。\n提示：请切到任意对话任务后点击底栏右侧的「CloudDive」快捷入口，或直接点击下方在外部浏览器打开。`,
      banner_spec_updated: (id, c) => `${id} 已更新为 ${c} 核配置。`,
      banner_spec_restart: (id, c) => `${id} 已将 ${c} 核写入私有仓配置，当前实例未强杀，可点击卡片上的「存档并按新规格重启」生效。`,
      loading: '正在加载云桌面状态…',
    },
    en: {
      title: 'CloudDive Workspace Console',
      subtitle: 'Zero-CLI persistent Linux cloud desktop & built-in remote browser hub inside Cindy.',
      btn_init_toggle: '+ New / Init Cloud Desktop',
      btn_refresh: 'Refresh',
      btn_refreshing: 'Refreshing…',
      btn_close: 'Close',
      ph_url_go: 'Enter any URL to open in cloud Chrome (auto-wakes if sleeping, e.g. github.com)',
      btn_url_go: 'Open URL',
      btn_url_going: 'Opening…',
      init_panel_title: 'Create / Initialize Private Cloud Desktop Repo',
      f_backend: 'Backend',
      f_owner: 'Owner / Org',
      btn_discover: 'Detect',
      f_repo_name: 'Private Repo Name',
      f_profile_id: 'Profile ID',
      f_cpus: 'CPU Cores',
      f_resolution: 'Default Resolution',
      vault_iso_toggle: 'Create isolated local Vault for this profile',
      vault_iso_sub: 'Off = inherit global Vault (easy); On = isolated directory & keys, separated from global and other profiles',
      f_vault_scope: 'Isolated Vault Scope',
      f_vault_provider: 'Isolated Vault Provider',
      opt_vault_enc: 'Local Encrypted Vault (AES-256-GCM, Recommended)',
      opt_vault_http: 'Local Loopback HTTP Vault Service',
      f_vault_token_cnb: 'Scoped CNB_TOKEN for this Vault',
      f_vault_token_gh: 'Scoped GitHub PAT for this Vault',
      ph_vault_token: 'Encrypted into vaults/<scope>/secrets.enc; never touches global Vault',
      f_vault_endpoint: 'Loopback Vault Endpoint',
      f_vault_token_env: 'Auth Token Env Var (Optional)',
      sec_cnb_secrets_adv: 'Optional: Custom CNB Secrets Repo & Filename (default clouddive-<id>.yml)',
      f_secrets_repo: 'CNB Private Secrets Repo',
      f_secrets_file: 'CNB Secrets Filename',
      vault_badge_global: 'Global Vault',
      vault_badge_isolated: (s) => `Isolated Vault · ${s}`,
      btn_update_iso_token: 'Update Scoped Token',
      btn_save_token: 'Save',
      ph_iso_token: 'Enter new token for this isolated scope',
      banner_iso_token_updated: (scope, key) => `✓ Updated ${key} in isolated Vault '${scope}' (global & other scopes untouched).`,
      msg_need_iso_token: 'Please enter the dedicated platform token for this isolated encrypted Vault (global Vault is never borrowed).',
      msg_need_iso_endpoint: 'Please enter a loopback HTTP Vault endpoint (e.g. http://127.0.0.1:8200).',
      btn_init_submit: 'Create & Initialize',
      btn_init_running: 'Initializing…',
      status_running: 'Running',
      status_idle: 'Stopped',
      status_error: 'Error',
      pill_default: 'Default',
      pill_restore_warn: 'Restore Failed',
      pill_restart_req: 'Restart Required',
      res_label: 'Live resize:',
      cpu_label: 'CPUs:',
      btn_wake: 'Wake & Open',
      btn_waking: 'Waking…',
      btn_open: 'Open in Sidebar',
      btn_restart_spec: 'Save & Restart with Spec',
      btn_restarting: 'Restarting…',
      btn_save: 'Save State',
      btn_saving: 'Saving…',
      btn_down: 'Save & Shut Down',
      btn_downing: 'Shutting down…',
      btn_archives: 'Archives',
      btn_doctor: 'Doctor',
      btn_ext_open: 'Open in External Browser ↗',
      empty_title: 'Launch Your First CloudDive Desktop',
      empty_desc: '2 quick steps with zero CLI required: 1) Save your CNB token or GitHub credentials in Plugins → CloudDive Desktop Settings; 2) Click below to create & initialize your private runner repository.',
      archives_header: (id, tag) => `${id} · Encrypted Archives (${tag})`,
      archives_empty: 'No encrypted archives found in this release tag yet.',
      banner_saved: (id) => `Encrypted archive saved for ${id}.`,
      banner_down: (id) => `${id} saved and destroyed cleanly.`,
      banner_resized: (id, r) => `${id} live-resized to ${r}.`,
      banner_opened: (id) => `Opened ${id} in Cindy sidebar.`,
      banner_browsed: (id, url) => `Navigated ${id} to ${url} and opened sidebar.`,
      banner_host_not_ready: (url) =>
        `Desktop is ready${url ? ` (${url})` : ''}, but no foreground task is active to host sidebar preview.\nTip: switch to any task and click the status-bar CloudDive button, or open directly in your external browser below.`,
      banner_spec_updated: (id, c) => `Updated ${id} spec to ${c} cores.`,
      banner_spec_restart: (id, c) => `Updated ${id} repo config to ${c} cores without killing running desktop. Click "Save & Restart with Spec" on the card when ready.`,
      loading: 'Loading desktop statuses…',
    },
  };

  let locale = 'zh-CN';
  let wsScopeManuallyEdited = false;
  let state = { profiles: [], defaultProfileId: '', defaultBackend: 'cnb', loaded: false };

  function deriveScopeSlug(raw) {
    let s = String(raw || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/-{2,}/g, '-')
      .replace(/^[-_]+|[-_]+$/g, '')
      .slice(0, 48);
    if (!s || s === 'default') s = s === 'default' ? 'profile-isolated' : 'isolated-vault';
    return s;
  }

  function deriveSecretsFilePlaceholder(profileId) {
    const safe = String(profileId || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/-{2,}/g, '-')
      .replace(/^[-_]+|[-_]+$/g, '')
      .slice(0, 48);
    return safe ? `clouddive-${safe}.yml` : 'clouddive.yml';
  }

  function pack() {
    return /^zh\b/i.test(locale) ? STRINGS['zh-CN'] : STRINGS.en;
  }

  function applyI18n() {
    const p = pack();
    document.documentElement.lang = /^zh\b/i.test(locale) ? 'zh-CN' : 'en';
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      const k = el.getAttribute('data-i18n');
      if (typeof p[k] === 'string') el.textContent = p[k];
    });
    document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
      const k = el.getAttribute('data-i18n-placeholder');
      if (typeof p[k] === 'string') el.setAttribute('placeholder', p[k]);
    });
    renderUrlBar();
    renderGrid();
  }

  function showBanner(text, kind, { viewerUrl = '' } = {}) {
    const el = document.getElementById('global-banner');
    const txt = document.getElementById('global-banner-text');
    const links = document.getElementById('global-banner-links');
    if (!el || !txt || !links) return;
    links.textContent = '';
    if (!text) {
      el.hidden = true;
      txt.textContent = '';
      return;
    }
    el.hidden = false;
    el.className = `cd-banner ${kind === 'ok' ? 'cd-banner-ok' : kind === 'warn' ? 'cd-banner-warn' : kind === 'err' ? 'cd-banner-err' : ''}`;
    txt.textContent = text;
    if (viewerUrl) {
      const a = document.createElement('a');
      a.className = 'cd-link-btn';
      a.href = viewerUrl;
      a.textContent = pack().btn_ext_open;
      links.appendChild(a);
    }
  }

  function formatBytes(n) {
    const num = Number(n) || 0;
    if (num >= 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(1)} MiB`;
    if (num >= 1024) return `${(num / 1024).toFixed(1)} KiB`;
    return `${num} B`;
  }

  function generateStrongToken(numBytes = 24) {
    const bytes = new Uint8Array(numBytes);
    crypto.getRandomValues(bytes);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  async function ensureInitSecretsReady() {
    try {
      const resp = await fetch('/secrets');
      if (!resp.ok) return;
      const list = await resp.json();
      const map = Object.fromEntries((Array.isArray(list) ? list : []).map((x) => [x.key, x]));
      if (!map.clouddive_api_token?.saved || !map.gateway_sync_token?.saved) {
        const tok = generateStrongToken(24);
        await fetch('/secrets/clouddive_api_token', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: tok }) });
        await fetch('/secrets/gateway_sync_token', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: tok }) });
      }
      if (!map.archive_key?.saved) {
        const ak = generateStrongToken(24);
        await fetch('/secrets/archive_key', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: ak }) });
      }
    } catch {}
  }

  async function rpcCall(method, params, timeoutMs) {
    if (!bc) throw new Error('BroadcastChannel unavailable');
    await fetch('/wake').catch(() => {});
    const reqId = `ws-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    return new Promise((resolve, reject) => {
      let attempts = 0;
      let acked = false;
      const sendOnce = () => {
        attempts += 1;
        bc.postMessage({ type: 'rpc-call', reqId, method, params: params || {} });
      };
      const retryTimer = setInterval(() => {
        if (!pendingRpc.has(reqId) || acked || attempts >= 18) {
          clearInterval(retryTimer);
          return;
        }
        sendOnce();
      }, 350);
      const timer = setTimeout(() => {
        clearInterval(retryTimer);
        pendingRpc.delete(reqId);
        reject(new Error('Request timed out'));
      }, timeoutMs || 65000);
      pendingRpc.set(reqId, {
        ack: () => { acked = true; clearInterval(retryTimer); },
        resolve: (val) => { clearInterval(retryTimer); clearTimeout(timer); resolve(val); },
        reject: (err) => { clearInterval(retryTimer); clearTimeout(timer); reject(err); },
      });
      sendOnce();
    });
  }

  if (bc) {
    bc.onmessage = (ev) => {
      const data = ev?.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'rpc-ack' && data.reqId && pendingRpc.has(data.reqId)) {
        pendingRpc.get(data.reqId).ack?.();
        return;
      }
      if (data.type === 'rpc-reply' && data.reqId && pendingRpc.has(data.reqId)) {
        const h = pendingRpc.get(data.reqId);
        pendingRpc.delete(data.reqId);
        if (data.ok) h.resolve(data.result);
        else h.reject(new Error(data.error || 'RPC failed'));
        return;
      }
      if (data.type === 'locale-changed' && data.context) {
        locale = data.context.uiLocale || data.context.locale || locale;
        applyI18n();
        return;
      }
      if (data.type === 'settings-changed') {
        void refreshStatuses();
      }
    };
  }

  async function initLocale() {
    try {
      const resp = await fetch('/app-context');
      if (resp.ok) {
        const ctx = await resp.json();
        locale = ctx?.uiLocale || ctx?.locale || 'zh-CN';
      }
    } catch {}
    applyI18n();
  }

  function renderUrlBar() {
    const sel = document.getElementById('ws-url-profile');
    const strip = document.getElementById('backend-strip');
    const goBtn = document.getElementById('ws-url-go');
    if (sel) {
      const prev = sel.value;
      sel.textContent = '';
      if (state.profiles.length === 0) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = /^zh\b/i.test(locale) ? '尚未配置档案' : 'No profiles';
        sel.appendChild(opt);
        sel.disabled = true;
        if (goBtn) goBtn.disabled = true;
      } else {
        sel.disabled = false;
        if (goBtn) goBtn.disabled = false;
        for (const item of state.profiles) {
          const opt = document.createElement('option');
          opt.value = item.id;
          const bTag = item.backend === 'github' ? '[GH]' : '[CNB]';
          const running = Array.isArray(item.workspaces) && item.workspaces.length > 0;
          opt.textContent = `${bTag} ${item.label || item.id}${running ? ' ●' : ''}`;
          if ((prev && prev === item.id) || (!prev && item.id === state.defaultProfileId)) {
            opt.selected = true;
          }
          sel.appendChild(opt);
        }
      }
    }
    if (strip) {
      strip.textContent = '';
      const cnbCount = state.profiles.filter((x) => (x.backend || 'cnb') === 'cnb').length;
      const ghCount = state.profiles.filter((x) => x.backend === 'github').length;
      const runningCount = state.profiles.filter((x) => Array.isArray(x.workspaces) && x.workspaces.length > 0).length;
      const addPill = (txt, cls) => {
        const sp = document.createElement('span');
        sp.className = `cd-pill ${cls || ''}`;
        sp.textContent = txt;
        strip.appendChild(sp);
      };
      addPill(`CNB: ${cnbCount}`, cnbCount > 0 ? 'cd-pill-brand' : '');
      addPill(`GitHub: ${ghCount}`, ghCount > 0 ? 'cd-pill-gh' : '');
      addPill(/^zh\b/i.test(locale) ? `运行中: ${runningCount}` : `Running: ${runningCount}`, runningCount > 0 ? 'cd-pill-ok' : '');
    }
  }

  async function refreshStatuses() {
    const p = pack();
    const btn = document.getElementById('btn-refresh');
    if (btn) {
      btn.disabled = true;
      btn.textContent = p.btn_refreshing;
    }
    try {
      const res = await rpcCall('ui/list_statuses', {}, 40000);
      state = {
        profiles: Array.isArray(res?.profiles) ? res.profiles : [],
        defaultProfileId: res?.defaultProfileId || '',
        defaultBackend: res?.defaultBackend || 'cnb',
        loaded: true,
      };
      renderUrlBar();
      renderGrid();
    } catch (err) {
      showBanner(err instanceof Error ? err.message : String(err), 'err');
      state.loaded = true;
      renderUrlBar();
      renderGrid();
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = p.btn_refresh;
      }
    }
  }

  function handlePreviewFeedback(res, id, url = '') {
    const p = pack();
    if (res && res.previewOpened === false && res.viewerUrl) {
      showBanner(p.banner_host_not_ready(url), 'warn', { viewerUrl: res.viewerUrl });
      return;
    }
    if (url) showBanner(p.banner_browsed(id, url), 'ok');
    else showBanner(p.banner_opened(id), 'ok');
  }

  async function openArchives(profileId) {
    const p = pack();
    const panel = document.getElementById('archives-panel');
    const title = document.getElementById('archives-title');
    const list = document.getElementById('archives-list');
    if (!panel || !title || !list) return;
    try {
      const res = await rpcCall('ui/archives', { profile: profileId }, 30000);
      title.textContent = p.archives_header(profileId, res.tag || 'state-store');
      list.textContent = '';
      const items = Array.isArray(res.archives) ? res.archives : [];
      if (items.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'cd-card-note';
        empty.textContent = p.archives_empty;
        list.appendChild(empty);
      } else {
        for (const a of items) {
          const row = document.createElement('div');
          row.className = 'cd-archive-row';
          const left = document.createElement('span');
          left.textContent = a.name || '(archive)';
          const right = document.createElement('span');
          right.textContent = `${formatBytes(a.size)}${a.updatedAt ? ` · ${String(a.updatedAt).slice(0, 19).replace('T', ' ')}` : ''}`;
          row.appendChild(left);
          row.appendChild(right);
          list.appendChild(row);
        }
      }
      panel.hidden = false;
    } catch (err) {
      showBanner(err instanceof Error ? err.message : String(err), 'err');
    }
  }

  function renderGrid() {
    const grid = document.getElementById('profiles-grid');
    if (!grid) return;
    const p = pack();
    grid.textContent = '';

    if (!state.loaded) {
      const loading = document.createElement('div');
      loading.className = 'cd-empty';
      loading.textContent = p.loading;
      grid.appendChild(loading);
      return;
    }

    if (state.profiles.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'cd-empty';
      const h = document.createElement('h2');
      h.className = 'cd-h2';
      h.textContent = p.empty_title;
      const desc = document.createElement('p');
      desc.textContent = p.empty_desc;
      const acts = document.createElement('div');
      acts.className = 'cd-empty-actions';
      const btnInit = document.createElement('button');
      btnInit.type = 'button';
      btnInit.className = 'cd-btn cd-btn-primary';
      btnInit.textContent = p.btn_init_toggle;
      btnInit.addEventListener('click', () => {
        const panel = document.getElementById('ws-init-panel');
        if (panel) panel.hidden = false;
      });
      acts.appendChild(btnInit);
      empty.appendChild(h);
      empty.appendChild(desc);
      empty.appendChild(acts);
      grid.appendChild(empty);
      return;
    }

    for (const item of state.profiles) {
      const ws = Array.isArray(item.workspaces) && item.workspaces.length > 0 ? item.workspaces[0] : null;
      const health = ws?.health || {};
      const running = Boolean(ws);
      const curRes = health.resolution || item.defaultResolution || '1920x1080';
      const curCpus = Number(ws?.gatewayStatus?.cpus || item.cpus || 4);
      const isGh = item.backend === 'github';

      const card = document.createElement('article');
      card.className = 'cd-card';

      const head = document.createElement('div');
      head.className = 'cd-card-head';

      const titleWrap = document.createElement('div');
      titleWrap.className = 'cd-card-title';
      const dot = document.createElement('span');
      dot.className = `cd-dot ${running ? 'cd-dot-on' : item.ok ? '' : 'cd-dot-warn'}`;
      titleWrap.appendChild(dot);

      const labelEl = document.createElement('span');
      labelEl.textContent = item.label || item.id;
      titleWrap.appendChild(labelEl);

      const bPill = document.createElement('span');
      bPill.className = `cd-pill ${isGh ? 'cd-pill-gh' : 'cd-pill-brand'}`;
      bPill.textContent = isGh ? 'GITHUB' : 'CNB';
      titleWrap.appendChild(bPill);

      const isIso = item.vaultMode === 'isolated' && Boolean(item.vaultScope);
      const vPill = document.createElement('span');
      vPill.className = `cd-pill ${isIso ? 'cd-pill-iso' : ''}`;
      vPill.textContent = isIso ? p.vault_badge_isolated(item.vaultScope) : p.vault_badge_global;
      titleWrap.appendChild(vPill);

      if (item.id === state.defaultProfileId) {
        const def = document.createElement('span');
        def.className = 'cd-pill cd-pill-ok';
        def.textContent = p.pill_default;
        titleWrap.appendChild(def);
      }

      const statusPill = document.createElement('span');
      statusPill.className = `cd-pill ${running ? 'cd-pill-ok' : item.ok ? '' : 'cd-pill-warn'}`;
      statusPill.textContent = running ? p.status_running : item.ok ? p.status_idle : p.status_error;

      head.appendChild(titleWrap);
      head.appendChild(statusPill);
      card.appendChild(head);

      const repoEl = document.createElement('div');
      repoEl.className = 'cd-repo';
      repoEl.textContent = `${item.repo}${ws?.sn ? ` · ${ws.sn}` : ''}`;
      card.appendChild(repoEl);

      const meta = document.createElement('div');
      meta.className = 'cd-meta-row';
      const resPill = document.createElement('span');
      resPill.className = 'cd-pill';
      resPill.textContent = curRes;
      meta.appendChild(resPill);

      const cpuLabel = document.createElement('span');
      cpuLabel.className = 'cd-res-label';
      cpuLabel.textContent = p.cpu_label;
      meta.appendChild(cpuLabel);

      const cpuSel = document.createElement('select');
      cpuSel.className = 'cd-select cd-select-mini';
      for (const c of [2, 4, 8, 16]) {
        const opt = document.createElement('option');
        opt.value = String(c);
        opt.textContent = `${c}c`;
        if (curCpus === c) opt.selected = true;
        cpuSel.appendChild(opt);
      }
      cpuSel.addEventListener('change', async () => {
        const nextCpus = Number(cpuSel.value) || 4;
        cpuSel.disabled = true;
        try {
          const res = await rpcCall('ui/update_spec', { profile: item.id, cpus: nextCpus }, 65000);
          if (res?.restartRequired) {
            showBanner(p.banner_spec_restart(item.id, nextCpus), 'warn');
          } else {
            showBanner(p.banner_spec_updated(item.id, nextCpus), 'ok');
          }
          await refreshStatuses();
        } catch (err) {
          showBanner(err instanceof Error ? err.message : String(err), 'err');
        } finally {
          cpuSel.disabled = false;
        }
      });
      meta.appendChild(cpuSel);

      if (isGh && item.machine) {
        const mp = document.createElement('span');
        mp.className = 'cd-pill';
        mp.textContent = item.machine;
        meta.appendChild(mp);
      }
      if (health.displayBackend) {
        const dp = document.createElement('span');
        dp.className = 'cd-pill';
        dp.textContent = health.displayBackend;
        meta.appendChild(dp);
      }
      if (health.restoreFailed) {
        const rw = document.createElement('span');
        rw.className = 'cd-pill cd-pill-warn';
        rw.textContent = p.pill_restore_warn;
        meta.appendChild(rw);
      }
      if (item.restartRequired && running) {
        const rr = document.createElement('span');
        rr.className = 'cd-pill cd-pill-warn';
        rr.textContent = p.pill_restart_req;
        meta.appendChild(rr);
      }
      card.appendChild(meta);

      if (!item.ok && item.error) {
        const errEl = document.createElement('div');
        errEl.className = 'cd-card-note';
        errEl.textContent = item.error;
        card.appendChild(errEl);
      }

      if (running && health.resolutionSwitchable) {
        const resBar = document.createElement('div');
        resBar.className = 'cd-res-bar';
        const lbl = document.createElement('span');
        lbl.className = 'cd-res-label';
        lbl.textContent = p.res_label;
        resBar.appendChild(lbl);
        for (const r of PRESET_RESOLUTIONS) {
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = `cd-chip ${curRes === r ? 'cd-chip-active' : ''}`;
          chip.textContent = r;
          chip.disabled = curRes === r;
          chip.addEventListener('click', async () => {
            chip.disabled = true;
            try {
              await rpcCall('ui/set_resolution', { profile: item.id, resolution: r }, 25000);
              showBanner(p.banner_resized(item.id, r), 'ok');
              await refreshStatuses();
            } catch (err) {
              showBanner(err instanceof Error ? err.message : String(err), 'err');
              chip.disabled = false;
            }
          });
          resBar.appendChild(chip);
        }
        card.appendChild(resBar);
      }

      const actions = document.createElement('div');
      actions.className = 'cd-actions';

      if (running) {
        const btnOpen = document.createElement('button');
        btnOpen.type = 'button';
        btnOpen.className = 'cd-btn cd-btn-primary';
        btnOpen.textContent = p.btn_open;
        btnOpen.addEventListener('click', async () => {
          btnOpen.disabled = true;
          try {
            const res = await rpcCall('ui/open_viewer', { profile: item.id }, 30000);
            handlePreviewFeedback(res, item.id);
          } catch (err) {
            showBanner(err instanceof Error ? err.message : String(err), 'err');
          } finally {
            btnOpen.disabled = false;
          }
        });
        actions.appendChild(btnOpen);

        if (item.restartRequired) {
          const btnRestart = document.createElement('button');
          btnRestart.type = 'button';
          btnRestart.className = 'cd-btn cd-btn-warn';
          btnRestart.textContent = p.btn_restart_spec;
          btnRestart.addEventListener('click', async () => {
            btnRestart.disabled = true;
            btnRestart.textContent = p.btn_restarting;
            try {
              const res = await rpcCall('ui/restart_with_spec', { profile: item.id, openViewer: true }, 240000);
              handlePreviewFeedback(res, item.id);
              await refreshStatuses();
            } catch (err) {
              showBanner(err instanceof Error ? err.message : String(err), 'err');
            } finally {
              btnRestart.disabled = false;
              btnRestart.textContent = p.btn_restart_spec;
            }
          });
          actions.appendChild(btnRestart);
        }

        const btnSave = document.createElement('button');
        btnSave.type = 'button';
        btnSave.className = 'cd-btn cd-btn-ghost';
        btnSave.textContent = p.btn_save;
        btnSave.addEventListener('click', async () => {
          btnSave.disabled = true;
          btnSave.textContent = p.btn_saving;
          try {
            await rpcCall('ui/save', { profile: item.id }, 180000);
            showBanner(p.banner_saved(item.id), 'ok');
            await refreshStatuses();
          } catch (err) {
            showBanner(err instanceof Error ? err.message : String(err), 'err');
          } finally {
            btnSave.disabled = false;
            btnSave.textContent = p.btn_save;
          }
        });
        actions.appendChild(btnSave);

        const btnDown = document.createElement('button');
        btnDown.type = 'button';
        btnDown.className = 'cd-btn cd-btn-danger';
        btnDown.textContent = p.btn_down;
        btnDown.addEventListener('click', async () => {
          btnDown.disabled = true;
          btnDown.textContent = p.btn_downing;
          try {
            await rpcCall('ui/down', { profile: item.id }, 180000);
            showBanner(p.banner_down(item.id), 'ok');
            await refreshStatuses();
          } catch (err) {
            showBanner(err instanceof Error ? err.message : String(err), 'err');
          } finally {
            btnDown.disabled = false;
            btnDown.textContent = p.btn_down;
          }
        });
        actions.appendChild(btnDown);
      } else {
        const btnWake = document.createElement('button');
        btnWake.type = 'button';
        btnWake.className = 'cd-btn cd-btn-primary';
        btnWake.textContent = p.btn_wake;
        btnWake.addEventListener('click', async () => {
          btnWake.disabled = true;
          btnWake.textContent = p.btn_waking;
          try {
            const res = await rpcCall('ui/up', { profile: item.id, openViewer: true }, 210000);
            handlePreviewFeedback(res, item.id);
            await refreshStatuses();
          } catch (err) {
            showBanner(err instanceof Error ? err.message : String(err), 'err');
          } finally {
            btnWake.disabled = false;
            btnWake.textContent = p.btn_wake;
          }
        });
        actions.appendChild(btnWake);
      }

      const btnArch = document.createElement('button');
      btnArch.type = 'button';
      btnArch.className = 'cd-btn cd-btn-ghost';
      btnArch.textContent = p.btn_archives;
      btnArch.addEventListener('click', () => { void openArchives(item.id); });
      actions.appendChild(btnArch);

      const btnDoc = document.createElement('button');
      btnDoc.type = 'button';
      btnDoc.className = 'cd-btn cd-btn-ghost';
      btnDoc.textContent = p.btn_doctor;
      btnDoc.addEventListener('click', async () => {
        btnDoc.disabled = true;
        try {
          const res = await rpcCall('ui/doctor', { profile: item.id }, 30000);
          const lines = (res.checks || []).map((c) => `${c.ok ? '✓' : '✗'} [${c.id}] ${c.detail}`);
          showBanner(lines.join('\n'), res.ok ? 'ok' : 'err');
        } catch (err) {
          showBanner(err instanceof Error ? err.message : String(err), 'err');
        } finally {
          btnDoc.disabled = false;
        }
      });
      actions.appendChild(btnDoc);

      // Safe read-only per-scope token update for isolated Vault profiles (no inherit <-> isolated switch!)
      let isoFormEl = null;
      if (isIso) {
        const btnIsoTok = document.createElement('button');
        btnIsoTok.type = 'button';
        btnIsoTok.className = 'cd-btn cd-btn-ghost';
        btnIsoTok.textContent = p.btn_update_iso_token;
        actions.appendChild(btnIsoTok);

        isoFormEl = document.createElement('form');
        isoFormEl.className = 'cd-iso-inline-form';
        isoFormEl.hidden = true;
        isoFormEl.autocomplete = 'off';

        const keySel = document.createElement('select');
        keySel.className = 'cd-select cd-select-mini';
        for (const k of ['cnb_token', 'github_token', 'clouddive_api_token', 'archive_key']) {
          const opt = document.createElement('option');
          opt.value = k;
          opt.textContent = k;
          if ((isGh && k === 'github_token') || (!isGh && k === 'cnb_token')) opt.selected = true;
          keySel.appendChild(opt);
        }
        const inp = document.createElement('input');
        inp.type = 'password';
        inp.className = 'cd-input';
        inp.autocomplete = 'off';
        inp.spellcheck = false;
        inp.placeholder = p.ph_iso_token;

        const saveBtn = document.createElement('button');
        saveBtn.type = 'submit';
        saveBtn.className = 'cd-btn cd-btn-primary';
        saveBtn.textContent = p.btn_save_token;

        isoFormEl.appendChild(keySel);
        isoFormEl.appendChild(inp);
        isoFormEl.appendChild(saveBtn);

        btnIsoTok.addEventListener('click', () => {
          isoFormEl.hidden = !isoFormEl.hidden;
          if (!isoFormEl.hidden) inp.focus();
        });
        isoFormEl.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const val = String(inp.value || '').trim();
          if (!val) return;
          saveBtn.disabled = true;
          try {
            await rpcCall('ui/vault_set_secret', { scope: item.vaultScope, key: keySel.value, value: val }, 20000);
            inp.value = '';
            isoFormEl.hidden = true;
            showBanner(p.banner_iso_token_updated(item.vaultScope, keySel.value), 'ok');
            await refreshStatuses();
          } catch (err) {
            showBanner(err instanceof Error ? err.message : String(err), 'err');
          } finally {
            saveBtn.disabled = false;
          }
        });
      }

      card.appendChild(actions);
      if (isoFormEl) card.appendChild(isoFormEl);
      grid.appendChild(card);
    }
  }

  function syncWsInitFormUi() {
    const p = pack();
    const backend = document.getElementById('ws-init-backend')?.value === 'github' ? 'github' : 'cnb';
    const isIso = Boolean(document.getElementById('ws-init-vault-isolated')?.checked);
    const vMode = document.getElementById('ws-init-vault-mode')?.value === 'local-http' ? 'local-http' : 'file-encrypted';

    const isoBox = document.getElementById('ws-init-vault-config');
    if (isoBox) isoBox.hidden = !isIso;

    const tokWrap = document.getElementById('ws-init-vault-token-wrap');
    const tokLabel = document.getElementById('ws-init-vault-token-label');
    const epWrap = document.getElementById('ws-init-vault-endpoint-wrap');
    const envWrap = document.getElementById('ws-init-vault-token-env-wrap');
    if (tokWrap) tokWrap.hidden = vMode !== 'file-encrypted';
    if (epWrap) epWrap.hidden = vMode !== 'local-http';
    if (envWrap) envWrap.hidden = vMode !== 'local-http';
    if (tokLabel) tokLabel.textContent = backend === 'github' ? p.f_vault_token_gh : p.f_vault_token_cnb;

    const profVal = String(document.getElementById('ws-init-profile')?.value || '').trim();
    const scEl = document.getElementById('ws-init-vault-scope');
    if (scEl && !wsScopeManuallyEdited) {
      scEl.value = deriveScopeSlug(profVal || 'cindy-desktop');
    }
    const cnbAdv = document.getElementById('ws-init-cnb-secrets-details');
    if (cnbAdv) cnbAdv.hidden = backend !== 'cnb';
    const sfEl = document.getElementById('ws-init-secrets-file');
    if (sfEl) sfEl.placeholder = deriveSecretsFilePlaceholder(profVal || 'cindy-desktop');
  }

  document.getElementById('ws-init-backend')?.addEventListener('change', syncWsInitFormUi);
  document.getElementById('ws-init-vault-isolated')?.addEventListener('change', syncWsInitFormUi);
  document.getElementById('ws-init-vault-mode')?.addEventListener('change', syncWsInitFormUi);
  document.getElementById('ws-init-profile')?.addEventListener('input', syncWsInitFormUi);
  document.getElementById('ws-init-vault-scope')?.addEventListener('input', () => { wsScopeManuallyEdited = true; });

  // Bind top-level controls
  document.getElementById('btn-refresh')?.addEventListener('click', () => { void refreshStatuses(); });
  document.getElementById('btn-close-archives')?.addEventListener('click', () => {
    const panel = document.getElementById('archives-panel');
    if (panel) panel.hidden = true;
  });
  document.getElementById('btn-toggle-init')?.addEventListener('click', () => {
    const panel = document.getElementById('ws-init-panel');
    if (panel) {
      panel.hidden = !panel.hidden;
      if (!panel.hidden) syncWsInitFormUi();
    }
  });
  document.getElementById('btn-close-init')?.addEventListener('click', () => {
    const panel = document.getElementById('ws-init-panel');
    if (panel) panel.hidden = true;
  });

  const urlForm = document.getElementById('ws-url-form');
  const urlInput = document.getElementById('ws-url-input');
  const urlGo = document.getElementById('ws-url-go');
  const urlProfile = document.getElementById('ws-url-profile');
  if (urlForm && urlInput && urlGo) {
    urlForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const raw = String(urlInput.value || '').trim();
      const pid = String(urlProfile?.value || state.defaultProfileId || '').trim();
      if (!raw || !pid) return;
      const p = pack();
      urlGo.disabled = true;
      urlGo.textContent = p.btn_url_going;
      try {
        const res = await rpcCall('ui/browse', { profile: pid, url: raw }, 240000);
        handlePreviewFeedback(res, pid, res.url || raw);
        await refreshStatuses();
      } catch (err) {
        showBanner(err instanceof Error ? err.message : String(err), 'err');
      } finally {
        urlGo.disabled = false;
        urlGo.textContent = p.btn_url_go;
      }
    });
  }

  document.getElementById('ws-btn-discover')?.addEventListener('click', async () => {
    const backend = document.getElementById('ws-init-backend')?.value || 'cnb';
    const ownerEl = document.getElementById('ws-init-owner');
    if (document.getElementById('ws-init-vault-isolated')?.checked) {
      showBanner(/^zh\b/i.test(locale) ? '已开启局部独立 Vault：请直接填写目标 Owner。' : 'Isolated Vault enabled: enter your target Owner directly.', 'warn');
      ownerEl?.focus();
      return;
    }
    try {
      const res = await rpcCall('ui/discover_owner', { backend }, 25000);
      if (ownerEl && res?.suggestedOwner) ownerEl.value = res.suggestedOwner;
      if (Array.isArray(res?.owners) && res.owners.length > 0) {
        showBanner((/^zh\b/i.test(locale) ? '已识别 Owner：' : 'Detected owner(s): ') + res.owners.join(', '), 'ok');
      }
    } catch (err) {
      showBanner(err instanceof Error ? err.message : String(err), 'err');
    }
  });

  const wsInitForm = document.getElementById('ws-init-form');
  const wsInitSubmit = document.getElementById('ws-init-submit');
  if (wsInitForm && wsInitSubmit) {
    wsInitForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const p = pack();
      const backend = document.getElementById('ws-init-backend')?.value === 'github' ? 'github' : 'cnb';
      const owner = String(document.getElementById('ws-init-owner')?.value || '').trim();
      const repoName = String(document.getElementById('ws-init-repo')?.value || '').trim();
      const profileId = String(document.getElementById('ws-init-profile')?.value || '').trim();
      const cpus = Number(document.getElementById('ws-init-cpus')?.value || 4);
      const resolution = String(document.getElementById('ws-init-res')?.value || '1920x1080');
      const isIso = Boolean(document.getElementById('ws-init-vault-isolated')?.checked);
      const vaultScope = isIso ? String(document.getElementById('ws-init-vault-scope')?.value || '').trim() || deriveScopeSlug(profileId) : 'default';
      const vaultProviderMode = document.getElementById('ws-init-vault-mode')?.value === 'local-http' ? 'local-http' : 'file-encrypted';
      const tokEl = document.getElementById('ws-init-vault-token');
      const vaultPlatformToken = isIso && vaultProviderMode === 'file-encrypted' ? String(tokEl?.value || '').trim() : '';
      const vaultEndpoint = isIso && vaultProviderMode === 'local-http' ? String(document.getElementById('ws-init-vault-endpoint')?.value || '').trim() : '';
      const vaultTokenEnv = isIso && vaultProviderMode === 'local-http' ? String(document.getElementById('ws-init-vault-token-env')?.value || '').trim() : '';
      const secretsRepo = backend === 'cnb' ? String(document.getElementById('ws-init-secrets-repo')?.value || '').trim() : '';
      const secretsFile = backend === 'cnb' ? String(document.getElementById('ws-init-secrets-file')?.value || '').trim() : '';
      if (!owner || !repoName || !profileId) return;
      if (isIso && vaultProviderMode === 'file-encrypted' && !vaultPlatformToken) {
        showBanner(p.msg_need_iso_token, 'warn');
        tokEl?.focus();
        return;
      }
      if (isIso && vaultProviderMode === 'local-http' && !vaultEndpoint) {
        showBanner(p.msg_need_iso_endpoint, 'warn');
        document.getElementById('ws-init-vault-endpoint')?.focus();
        return;
      }
      wsInitSubmit.disabled = true;
      wsInitSubmit.textContent = p.btn_init_running;
      try {
        if (!isIso) await ensureInitSecretsReady();
        const res = await rpcCall(
          'ui/init_repo',
          {
            backend,
            owner,
            repoName,
            profileId,
            cpus,
            resolution,
            setDefault: true,
            vaultMode: isIso ? 'isolated' : 'inherit',
            ...(isIso
              ? {
                  vaultScope,
                  vaultProviderMode,
                  ...(vaultPlatformToken ? { vaultPlatformToken } : {}),
                  ...(vaultEndpoint ? { vaultEndpoint, vaultTokenEnv } : {}),
                }
              : {}),
            ...(backend === 'cnb' && secretsRepo ? { secretsRepo } : {}),
            ...(backend === 'cnb' && secretsFile ? { secretsFile } : {}),
          },
          90000,
        );
        if (tokEl) tokEl.value = '';
        const isoBox = document.getElementById('ws-init-vault-isolated');
        if (isoBox) isoBox.checked = false;
        wsScopeManuallyEdited = false;
        const panel = document.getElementById('ws-init-panel');
        if (panel) panel.hidden = true;
        showBanner(
          /^zh\b/i.test(locale)
            ? `✓ 已初始化 ${res.backend.toUpperCase()} 私有运行仓 ${res.repo}（档案 ${res.profileId} · ${res.cpus}c · ${res.resolution}${res.vaultMode === 'isolated' ? ` · 独立 Vault: ${res.vaultScope}` : ''}）`
            : `✓ Initialized ${res.backend.toUpperCase()} private repo ${res.repo} (profile ${res.profileId} · ${res.cpus}c · ${res.resolution}${res.vaultMode === 'isolated' ? ` · Isolated Vault: ${res.vaultScope}` : ''})`,
          'ok',
        );
        await refreshStatuses();
      } catch (err) {
        showBanner(err instanceof Error ? err.message : String(err), 'err');
      } finally {
        wsInitSubmit.disabled = false;
        wsInitSubmit.textContent = p.btn_init_submit;
      }
    });
  }

  syncWsInitFormUi();
  void initLocale().then(() => refreshStatuses());
})();
