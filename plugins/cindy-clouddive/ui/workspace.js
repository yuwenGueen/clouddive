/* global BroadcastChannel, fetch, document */
(function () {
  const CHANNEL_NAME = 'clouddive-plugin-v1';
  const PRESET_RESOLUTIONS = ['1920x1080', '1280x800', '1440x900', '1600x900', '1920x1200', '2560x1440'];
  const bc = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;
  const pendingRpc = new Map();

  const STRINGS = {
    'zh-CN': {
      title: 'CloudDive 云桌面控制台',
      subtitle: '按需拉起 CNB 与 GitHub Codespaces 持久化 Linux 桌面，在 Cindy 右侧栏实时交互。',
      btn_import: '导入本机 CLI 档案',
      btn_importing: '正在导入…',
      btn_refresh: '刷新状态',
      btn_refreshing: '刷新中…',
      btn_close: '关闭',
      status_running: '运行中',
      status_idle: '已休眠',
      status_error: '查询异常',
      pill_default: '默认',
      pill_restore_warn: '恢复异常（勿强存）',
      res_label: '热切分辨率：',
      btn_wake: '唤醒并打开',
      btn_waking: '唤醒中…',
      btn_open: '右侧栏打开',
      btn_save: '加密存档',
      btn_saving: '存档中…',
      btn_down: '存档并关机',
      btn_downing: '关机中…',
      btn_archives: '存档历史',
      btn_doctor: '体检',
      empty_title: '尚未配置 CloudDive 私有运行仓档案',
      empty_desc: '点击下方一键导入本机 ~/.config/clouddive 档案，或前往左侧栏「插件 → CloudDive 云桌面」设置页添加私有仓与凭证。',
      archives_header: (id, tag) => `${id} · 远端加密快照（${tag}）`,
      archives_empty: '当前 Release 中暂无加密存档文件。',
      banner_import_ok: (n) => `已同步 ${n} 个本机 CLI 档案。请确认已在「插件 → CloudDive 云桌面」设置页配置对应凭证。`,
      banner_import_none: '未在本机 ~/.config/clouddive 找到档案，请前往插件设置页手动添加私有仓。',
      banner_saved: (id) => `${id} 加密存档完成。`,
      banner_down: (id) => `${id} 已存档并销毁云端实例。`,
      banner_resized: (id, r) => `${id} 已无重启热切至 ${r}。`,
      banner_opened: (id) => `已在 Cindy 右侧栏展开 ${id} 实时云桌面。`,
      loading: '正在加载云桌面状态…',
    },
    en: {
      title: 'CloudDive Workspace Console',
      subtitle: 'Launch persistent CNB & GitHub Codespaces Linux desktops on demand and interact inside Cindy’s sidebar.',
      btn_import: 'Import Local CLI Profiles',
      btn_importing: 'Importing…',
      btn_refresh: 'Refresh',
      btn_refreshing: 'Refreshing…',
      btn_close: 'Close',
      status_running: 'Running',
      status_idle: 'Stopped',
      status_error: 'Error',
      pill_default: 'Default',
      pill_restore_warn: 'Restore Failed',
      res_label: 'Live resize:',
      btn_wake: 'Wake & Open',
      btn_waking: 'Waking…',
      btn_open: 'Open in Sidebar',
      btn_save: 'Save State',
      btn_saving: 'Saving…',
      btn_down: 'Save & Shut Down',
      btn_downing: 'Shutting down…',
      btn_archives: 'Archives',
      btn_doctor: 'Doctor',
      empty_title: 'No CloudDive Runner Profiles Configured',
      empty_desc: 'Import profiles from local ~/.config/clouddive below, or open Plugins → CloudDive Desktop Settings to add a private runner repository and credentials.',
      archives_header: (id, tag) => `${id} · Encrypted Archives (${tag})`,
      archives_empty: 'No encrypted archives found in this release tag yet.',
      banner_import_ok: (n) => `Imported ${n} local CLI profile(s). Make sure tokens are saved in Plugins → CloudDive Desktop Settings.`,
      banner_import_none: 'No profiles found in ~/.config/clouddive. Add one in plugin Settings.',
      banner_saved: (id) => `Encrypted archive saved for ${id}.`,
      banner_down: (id) => `${id} saved and destroyed cleanly.`,
      banner_resized: (id, r) => `${id} live-resized to ${r}.`,
      banner_opened: (id) => `Opened ${id} in Cindy sidebar.`,
      loading: 'Loading desktop statuses…',
    },
  };

  let locale = 'zh-CN';
  let state = { profiles: [], defaultProfileId: '', loaded: false };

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
    renderGrid();
  }

  function showBanner(text, kind) {
    const el = document.getElementById('global-banner');
    if (!el) return;
    if (!text) {
      el.hidden = true;
      el.textContent = '';
      return;
    }
    el.hidden = false;
    el.className = `cd-banner ${kind === 'ok' ? 'cd-banner-ok' : kind === 'err' ? 'cd-banner-err' : ''}`;
    el.textContent = text;
  }

  function formatBytes(n) {
    const num = Number(n) || 0;
    if (num >= 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(1)} MiB`;
    if (num >= 1024) return `${(num / 1024).toFixed(1)} KiB`;
    return `${num} B`;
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
      }, timeoutMs || 45000);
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
        loaded: true,
      };
      renderGrid();
    } catch (err) {
      showBanner(err instanceof Error ? err.message : String(err), 'err');
      state.loaded = true;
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
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cd-btn cd-btn-primary';
      btn.textContent = p.btn_import;
      btn.addEventListener('click', () => { void runImport(); });
      empty.appendChild(h);
      empty.appendChild(desc);
      empty.appendChild(btn);
      grid.appendChild(empty);
      return;
    }

    for (const item of state.profiles) {
      const ws = Array.isArray(item.workspaces) && item.workspaces.length > 0 ? item.workspaces[0] : null;
      const health = ws?.health || {};
      const running = Boolean(ws);
      const curRes = health.resolution || item.defaultResolution || '1920x1080';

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

      if (item.id === state.defaultProfileId) {
        const def = document.createElement('span');
        def.className = 'cd-pill cd-pill-brand';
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
      repoEl.textContent = `${(item.backend || 'cnb').toUpperCase()} · ${item.repo}${ws?.sn ? ` · ${ws.sn}` : ''}`;
      card.appendChild(repoEl);

      const meta = document.createElement('div');
      meta.className = 'cd-meta-row';
      const resPill = document.createElement('span');
      resPill.className = 'cd-pill';
      resPill.textContent = curRes;
      meta.appendChild(resPill);

      if (health.displayBackend) {
        const dp = document.createElement('span');
        dp.className = 'cd-pill';
        dp.textContent = health.displayBackend;
        meta.appendChild(dp);
      }
      if (health.imageSha) {
        const sp = document.createElement('span');
        sp.className = 'cd-pill';
        sp.textContent = `sha ${String(health.imageSha).slice(0, 7)}`;
        meta.appendChild(sp);
      }
      if (health.restoreFailed) {
        const rw = document.createElement('span');
        rw.className = 'cd-pill cd-pill-warn';
        rw.textContent = p.pill_restore_warn;
        meta.appendChild(rw);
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
            await rpcCall('ui/open_viewer', { profile: item.id }, 30000);
            showBanner(p.banner_opened(item.id), 'ok');
          } catch (err) {
            showBanner(err instanceof Error ? err.message : String(err), 'err');
          } finally {
            btnOpen.disabled = false;
          }
        });
        actions.appendChild(btnOpen);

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
            await rpcCall('ui/up', { profile: item.id, openViewer: true }, 210000);
            showBanner(p.banner_opened(item.id), 'ok');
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

  document.getElementById('btn-refresh')?.addEventListener('click', () => { void refreshStatuses(); });
  document.getElementById('btn-import')?.addEventListener('click', () => { void runImport(); });
  document.getElementById('btn-close-archives')?.addEventListener('click', () => {
    const panel = document.getElementById('archives-panel');
    if (panel) panel.hidden = true;
  });

  void initLocale().then(() => refreshStatuses());
})();
