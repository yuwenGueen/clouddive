/* global BroadcastChannel, fetch, crypto, document */
(function () {
  const CHANNEL_NAME = 'clouddive-plugin-v1';
  const PRESET_RESOLUTIONS = ['1920x1080', '1280x800', '1440x900', '1600x900', '1920x1200', '2560x1440'];
  const bc = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;
  const pendingRpc = new Map();

  const STRINGS = {
    'zh-CN': {
      title: 'CloudDive 云桌面控制台',
      subtitle: 'Cindy 内置远程浏览器与 CNB / GitHub Codespaces 持久化 Linux 桌面总控台。',
      btn_init_toggle: '+ 一键初始化私有仓',
      btn_import: '导入本机 CLI 档案',
      btn_importing: '正在导入…',
      btn_refresh: '刷新状态',
      btn_refreshing: '刷新中…',
      btn_close: '关闭',
      ph_url_go: '输入任意网址回车直达云端 Chrome（休眠自动唤醒，如 github.com）',
      btn_url_go: '直达浏览',
      btn_url_going: '正在打开…',
      init_panel_title: '零 CLI 一键初始化私有运行仓',
      f_backend: '云端后端',
      f_owner: '组织 / 用户名 (Owner)',
      btn_discover: '自动识别',
      f_repo_name: '私有仓名称',
      f_profile_id: '档案标识 (ID)',
      f_cpus: 'CPU 核数',
      f_resolution: '默认分辨率',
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
      empty_title: '尚未配置 CloudDive 私有运行仓档案',
      empty_desc: '点击下方一键初始化私有运行仓（支持 CNB / GitHub），或导入本机 ~/.config/clouddive 档案。',
      archives_header: (id, tag) => `${id} · 远端加密快照（${tag}）`,
      archives_empty: '当前 Release 中暂无加密存档文件。',
      banner_import_ok: (n) => `已同步 ${n} 个本机 CLI 档案。请确认已在「插件 → CloudDive 云桌面」设置页配置对应凭证。`,
      banner_import_none: '未在本机 ~/.config/clouddive 找到档案，可直接点击上方「+ 一键初始化私有仓」。',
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
      subtitle: 'Built-in remote browser & persistent CNB / GitHub Codespaces Linux desktop hub inside Cindy.',
      btn_init_toggle: '+ One-Click Init Repo',
      btn_import: 'Import Local CLI Profiles',
      btn_importing: 'Importing…',
      btn_refresh: 'Refresh',
      btn_refreshing: 'Refreshing…',
      btn_close: 'Close',
      ph_url_go: 'Enter any URL to open in cloud Chrome (auto-wakes if sleeping, e.g. github.com)',
      btn_url_go: 'Open URL',
      btn_url_going: 'Opening…',
      init_panel_title: 'Zero-CLI One-Click Private Runner Setup',
      f_backend: 'Backend',
      f_owner: 'Owner / Org',
      btn_discover: 'Detect',
      f_repo_name: 'Private Repo Name',
      f_profile_id: 'Profile ID',
      f_cpus: 'CPU Cores',
      f_resolution: 'Default Resolution',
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
      empty_title: 'No CloudDive Runner Profiles Configured',
      empty_desc: 'Run One-Click Init below (CNB or GitHub) or import profiles from ~/.config/clouddive.',
      archives_header: (id, tag) => `${id} · Encrypted Archives (${tag})`,
      archives_empty: 'No encrypted archives found in this release tag yet.',
      banner_import_ok: (n) => `Imported ${n} local CLI profile(s). Make sure tokens are saved in Plugins → CloudDive Desktop Settings.`,
      banner_import_none: 'No profiles found in ~/.config/clouddive. Use One-Click Init above.',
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
  let state = { profiles: [], defaultProfileId: '', defaultBackend: 'cnb', loaded: false };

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
      const sendOnce = () => {
        attempts += 1;
        bc.postMessage({ type: 'rpc-call', reqId, method, params: params || {} });
      };
      const retryTimer = setInterval(() => {
        if (!pendingRpc.has(reqId) || attempts >= 6) {
          clearInterval(retryTimer);
          return;
        }
        sendOnce();
      }, 500);
      const timer = setTimeout(() => {
        clearInterval(retryTimer);
        pendingRpc.delete(reqId);
        reject(new Error('Request timed out'));
      }, timeoutMs || 65000);
      pendingRpc.set(reqId, {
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

  async function runImport() {
    const p = pack();
    const btn = document.getElementById('btn-import');
    if (btn) {
      btn.disabled = true;
      btn.textContent = p.btn_importing;
    }
    try {
      const res = await rpcCall('ui/import_local_cli', {}, 25000);
      if (res?.found > 0) showBanner(p.banner_import_ok(res.found), 'ok');
      else showBanner(p.banner_import_none, '');
      await refreshStatuses();
    } catch (err) {
      showBanner(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = p.btn_import;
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
      const btnImp = document.createElement('button');
      btnImp.type = 'button';
      btnImp.className = 'cd-btn cd-btn-secondary';
      btnImp.textContent = p.btn_import;
      btnImp.addEventListener('click', () => { void runImport(); });
      acts.appendChild(btnInit);
      acts.appendChild(btnImp);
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

      card.appendChild(actions);
      grid.appendChild(card);
    }
  }

  // Bind top-level controls
  document.getElementById('btn-refresh')?.addEventListener('click', () => { void refreshStatuses(); });
  document.getElementById('btn-import')?.addEventListener('click', () => { void runImport(); });
  document.getElementById('btn-close-archives')?.addEventListener('click', () => {
    const panel = document.getElementById('archives-panel');
    if (panel) panel.hidden = true;
  });
  document.getElementById('btn-toggle-init')?.addEventListener('click', () => {
    const panel = document.getElementById('ws-init-panel');
    if (panel) panel.hidden = !panel.hidden;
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
      if (!owner || !repoName || !profileId) return;
      wsInitSubmit.disabled = true;
      wsInitSubmit.textContent = p.btn_init_running;
      try {
        await ensureInitSecretsReady();
        const res = await rpcCall(
          'ui/init_repo',
          { backend, owner, repoName, profileId, cpus, resolution, setDefault: true },
          90000,
        );
        const panel = document.getElementById('ws-init-panel');
        if (panel) panel.hidden = true;
        showBanner(
          /^zh\b/i.test(locale)
            ? `✓ 已初始化 ${res.backend.toUpperCase()} 私有运行仓 ${res.repo}（档案 ${res.profileId} · ${res.cpus}c · ${res.resolution}）`
            : `✓ Initialized ${res.backend.toUpperCase()} private repo ${res.repo} (profile ${res.profileId} · ${res.cpus}c · ${res.resolution})`,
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

  void initLocale().then(() => refreshStatuses());
})();
