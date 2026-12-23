/* global BroadcastChannel, fetch, crypto, navigator, document */
(function () {
  const CHANNEL_NAME = 'clouddive-plugin-v1';
  const bc = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;
  const pendingRpc = new Map();

  const STRINGS = {
    'zh-CN': {
      sec_credentials: '云端凭证与网关口令',
      sec_credentials_desc: '凭证由 Cindy 加密保险库保管，仅在请求对应官方域名时自动注入，插件代码无法读回明文。',
      btn_doctor: '运行体检',
      btn_doctor_running: '正在体检…',
      secret_cnb_label: 'CNB 访问令牌 (CNB_TOKEN)',
      secret_cnb_hint: '用于操控 CNB 私有运行仓与云原生开发实例。勾选 repo-basic-info:r、repo-code:rw、repo-release:rw、repo-cnb-trigger:rw、repo-cnb-detail:r、repo-cnb-history:r、account-engage:rw。',
      ph_secret_token: '粘贴令牌后点击保存',
      btn_save: '保存',
      btn_clear: '清除',
      link_cnb_token: '前往 CNB 控制台创建令牌 ↗',
      secret_gh_label: 'GitHub 凭证（Codespaces 后端）',
      secret_gh_hint: '本机已登录 gh CLI 时自动复用；未登录时可展开下方填写备用 PAT。',
      secret_gh_ready_cli: '已检测到本机 gh CLI，可直接使用 GitHub Codespaces。',
      secret_gh_managed: 'GitHub 连接由 Cindy 宿主统一管理；如需使用独立 PAT，可展开下方配置。',
      gh_fallback_summary: '其他连接方式：填写备用 GitHub PAT',
      secret_gh_pat_hint: '未安装或未登录本机 gh CLI 时生效，需要勾选 repo 与 codespace 权限。',
      ph_gh_pat: 'ghp_... 或 github_pat_...',
      link_gh_token: '前往 GitHub 创建 Classic PAT ↗',
      secret_api_label: 'CloudDive 网关口令 (CLOUDDIVE_API_TOKEN)',
      secret_api_hint: '必须与私有运行仓密钥中的 CLOUDDIVE_API_TOKEN 一致（建议 ≥ 24 位），用于鉴权访问 18866 云桌面网关。',
      ph_api_token: '粘贴网关口令，或点击右侧生成',
      btn_gen_token: '生成强口令',
      gen_token_notice: '已生成并存入 Cindy 保险库（仅本次显示，请同步填进私有运行仓的 CLOUDDIVE_API_TOKEN）：',
      btn_copy: '复制',
      btn_copied: '已复制',
      btn_hide: '隐藏',
      sec_profiles: '私有运行仓档案 (Profiles)',
      sec_profiles_desc: '每个档案绑定一个私有运行仓与独立加密存档，可随时切换默认档案或按本机项目目录自动匹配。',
      btn_import_cli: '从本机 ~/.config/clouddive 导入',
      btn_importing: '正在扫描…',
      add_profile_summary: '+ 添加或更新云桌面档案',
      f_profile_id: '档案标识 (ID)',
      f_backend: '云端后端',
      f_repo: '私有运行仓 (owner/repo)',
      f_branch: '分支',
      f_resolution: '覆盖分辨率（可选）',
      opt_follow_global: '跟随全局默认',
      f_workdir: '绑定本机项目目录（可选，用于按项目自动匹配）',
      btn_save_profile: '保存档案',
      sec_prefs: '默认桌面与交互偏好',
      sec_prefs_desc: '与 Cindy 统一设置保持实时同步，无需重启即可生效。',
      pref_backend: '默认云端后端',
      pref_resolution: '默认桌面分辨率',
      pref_cpus: '默认 CPU 核数',
      pref_viewer_mode: '默认画面打开方式',
      opt_sidebar: 'Cindy 右侧栏内嵌打开',
      opt_card: '仅在对话卡片提供入口',
      pref_strategy: '多任务实例策略',
      opt_strat_default: '使用默认选中档案（推荐）',
      opt_strat_workdir: '按本机项目目录匹配已绑定档案',
      pref_auto_handoff: '登录/扫码交接时自动在 Cindy 右侧栏展开实时云桌面',
      pref_auto_overlay: '在 AI 操控浏览器与桌面时自动显示 Skydive 滑行光标与步骤提示',
      pill_saved: '已保存',
      pill_unset: '未配置',
      pill_gh_cli: '已复用本机 gh',
      pill_default: '默认',
      btn_set_default: '设为默认',
      btn_delete: '删除',
      profile_empty: '暂无档案。请点击上方「从本机 ~/.config/clouddive 导入」或展开下方手动添加私有运行仓。',
      saved_toast: '已保存',
      import_empty: '未在 ~/.config/clouddive 中发现私有仓档案，请在下方手动添加。',
      import_done: (n, a, u) => `已扫描 ~/.config/clouddive：共发现 ${n} 个档案（新增 ${a}，更新 ${u}）。注：令牌需在上方凭证区单独保存到 Cindy 保险库。`,
      doctor_ok: '体检通过',
      doctor_fail: '体检发现问题',
    },
    en: {
      sec_credentials: 'Cloud Credentials & Gateway Token',
      sec_credentials_desc: 'Secrets stay in Cindy’s encrypted vault and are injected only on declared HTTPS hosts. Plugin code can never read them back.',
      btn_doctor: 'Run Doctor',
      btn_doctor_running: 'Checking…',
      secret_cnb_label: 'CNB Token (CNB_TOKEN)',
      secret_cnb_hint: 'Controls CNB private runner repositories and workspaces. Select repo-basic-info:r, repo-code:rw, repo-release:rw, repo-cnb-trigger:rw, repo-cnb-detail:r, repo-cnb-history:r, account-engage:rw.',
      ph_secret_token: 'Paste token and click Save',
      btn_save: 'Save',
      btn_clear: 'Clear',
      link_cnb_token: 'Open CNB Token Console ↗',
      secret_gh_label: 'GitHub Credentials (Codespaces Backend)',
      secret_gh_hint: 'Reuses local gh CLI login automatically; expand below only if you need a fallback PAT.',
      secret_gh_ready_cli: 'Local gh CLI login detected — GitHub Codespaces is ready.',
      secret_gh_managed: 'GitHub sign-in is managed by Cindy host. Expand below only to set a fallback PAT.',
      gh_fallback_summary: 'Other connection: fallback GitHub PAT',
      secret_gh_pat_hint: 'Used when local gh CLI is unavailable. Needs repo and codespace scopes.',
      ph_gh_pat: 'ghp_... or github_pat_...',
      link_gh_token: 'Create GitHub Classic PAT ↗',
      secret_api_label: 'CloudDive Gateway Token (CLOUDDIVE_API_TOKEN)',
      secret_api_hint: 'Must match CLOUDDIVE_API_TOKEN in your private runner repository secrets (24+ chars recommended).',
      ph_api_token: 'Paste gateway token or generate one',
      btn_gen_token: 'Generate Strong Token',
      gen_token_notice: 'Generated and saved to Cindy vault (shown once — copy into your private runner CLOUDDIVE_API_TOKEN secret):',
      btn_copy: 'Copy',
      btn_copied: 'Copied',
      btn_hide: 'Hide',
      sec_profiles: 'Private Runner Profiles',
      sec_profiles_desc: 'Each profile binds one private runner repository and encrypted archive. Switch default or match by local project folder.',
      btn_import_cli: 'Import from ~/.config/clouddive',
      btn_importing: 'Scanning…',
      add_profile_summary: '+ Add or update desktop profile',
      f_profile_id: 'Profile ID',
      f_backend: 'Backend',
      f_repo: 'Private Runner Repo (owner/repo)',
      f_branch: 'Branch',
      f_resolution: 'Resolution Override (Optional)',
      opt_follow_global: 'Follow global default',
      f_workdir: 'Bound Local Project Path (Optional)',
      btn_save_profile: 'Save Profile',
      sec_prefs: 'Default Desktop & Interaction Preferences',
      sec_prefs_desc: 'Synced live with Cindy unified Settings.',
      pref_backend: 'Default Backend',
      pref_resolution: 'Default Desktop Resolution',
      pref_cpus: 'Default CPU Cores',
      pref_viewer_mode: 'Viewer Open Mode',
      opt_sidebar: 'Open embedded in Cindy sidebar',
      opt_card: 'Show open button in chat card only',
      pref_strategy: 'Multi-task Profile Strategy',
      opt_strat_default: 'Use default selected profile (Recommended)',
      opt_strat_workdir: 'Match bound profile by local project directory',
      pref_auto_handoff: 'Automatically open sidebar Viewer on login / QR handoff',
      pref_auto_overlay: 'Show Skydive AI cursor & action hints during browser/desktop control',
      pill_saved: 'Saved',
      pill_unset: 'Not set',
      pill_gh_cli: 'Using gh CLI',
      pill_default: 'Default',
      btn_set_default: 'Set Default',
      btn_delete: 'Delete',
      profile_empty: 'No profiles yet. Click "Import from ~/.config/clouddive" above or add a private runner repository below.',
      saved_toast: 'Saved',
      import_empty: 'No profiles found under ~/.config/clouddive. Add one manually below.',
      import_done: (n, a, u) => `Scanned ~/.config/clouddive: found ${n} profile(s) (${a} added, ${u} updated). Note: save tokens in the Credentials vault above.`,
      doctor_ok: 'Doctor Passed',
      doctor_fail: 'Doctor Found Issues',
    },
  };

  let locale = 'zh-CN';
  let kvState = {
    default_backend: 'cnb',
    default_resolution: '1920x1080',
    default_cpus: 4,
    viewer_open_mode: 'sidebar',
    auto_open_on_handoff: true,
    profile_strategy: 'default',
    auto_overlay: true,
    defaultProfileId: '',
    profiles: [],
  };
  let toastTimer = null;

  function langPack() {
    return /^zh\b/i.test(locale) ? STRINGS['zh-CN'] : STRINGS.en;
  }

  function applyI18n() {
    const pack = langPack();
    document.documentElement.lang = /^zh\b/i.test(locale) ? 'zh-CN' : 'en';
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      const k = el.getAttribute('data-i18n');
      if (typeof pack[k] === 'string') el.textContent = pack[k];
    });
    document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
      const k = el.getAttribute('data-i18n-placeholder');
      if (typeof pack[k] === 'string') el.setAttribute('placeholder', pack[k]);
    });
    renderProfiles();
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

  function showToast(msg) {
    const el = document.getElementById('prefs-toast');
    if (!el) return;
    el.textContent = msg;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.textContent = ''; }, 2000);
  }

  async function rpcCall(method, params, timeoutMs) {
    if (!bc) throw new Error('BroadcastChannel unavailable');
    await fetch('/wake').catch(() => {});
    const reqId = `set-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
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
      }, timeoutMs || 35000);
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
        void refreshSecrets();
        return;
      }
      if (data.type === 'settings-changed') {
        void loadKv();
      }
    };
  }

  async function refreshSecrets() {
    const pack = langPack();
    try {
      const resp = await fetch('/secrets');
      if (!resp.ok) return;
      const list = await resp.json();
      if (!Array.isArray(list)) return;
      for (const item of list) {
        const pill = document.getElementById(`pill-${item.key}`);
        if (!pill) continue;
        pill.className = 'cd-pill';
        if (item.key === 'github_token') {
          const hint = document.getElementById('gh-status-hint');
          if (item.hostManagedSetup) {
            if (hint) hint.textContent = pack.secret_gh_managed;
            if (item.hostAvailable) {
              pill.textContent = pack.pill_gh_cli;
              pill.classList.add('cd-pill-ok');
            } else if (item.saved) {
              pill.textContent = item.tail ? `${pack.pill_saved} · ****${item.tail}` : pack.pill_saved;
              pill.classList.add('cd-pill-ok');
            } else {
              pill.textContent = pack.pill_unset;
              pill.classList.add('cd-pill-warn');
            }
          } else if (item.hostAvailable) {
            if (hint) hint.textContent = pack.secret_gh_ready_cli;
            pill.textContent = pack.pill_gh_cli;
            pill.classList.add('cd-pill-ok');
          } else if (item.saved) {
            if (hint) hint.textContent = pack.secret_gh_hint;
            pill.textContent = item.tail ? `${pack.pill_saved} · ****${item.tail}` : pack.pill_saved;
            pill.classList.add('cd-pill-ok');
          } else {
            if (hint) hint.textContent = pack.secret_gh_hint;
            pill.textContent = pack.pill_unset;
            pill.classList.add('cd-pill-warn');
          }
          continue;
        }
        if (item.saved) {
          pill.textContent = item.tail ? `${pack.pill_saved} · ****${item.tail}` : pack.pill_saved;
          pill.classList.add('cd-pill-ok');
        } else {
          pill.textContent = pack.pill_unset;
          pill.classList.add('cd-pill-warn');
        }
      }
    } catch {}
  }

  async function saveSecret(key, rawValue) {
    const val = String(rawValue || '').trim();
    if (!val) return false;
    const resp = await fetch(`/secrets/${encodeURIComponent(key)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: val }),
    });
    if (resp.ok) {
      const inp = document.getElementById(`input-${key}`);
      if (inp) inp.value = '';
      await refreshSecrets();
      return true;
    }
    return false;
  }

  async function deleteSecret(key) {
    const resp = await fetch(`/secrets/${encodeURIComponent(key)}`, { method: 'DELETE' });
    if (resp.ok) await refreshSecrets();
  }

  function generateStrongToken() {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  async function loadKv() {
    try {
      const resp = await fetch('/kv');
      if (resp.ok) {
        const raw = await resp.json();
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          kvState = {
            ...kvState,
            ...raw,
            profiles: Array.isArray(raw.profiles) ? raw.profiles : [],
          };
        }
      }
    } catch {}
    syncPrefsForm();
    renderProfiles();
  }

  async function persistKv(notifyToast) {
    const resp = await fetch('/kv', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(kvState),
    });
    if (resp.ok) {
      bc?.postMessage({ type: 'settings-changed' });
      if (notifyToast) showToast(langPack().saved_toast);
    }
  }

  function syncPrefsForm() {
    const setVal = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.value = String(v);
    };
    setVal('pref-defaultBackend', kvState.default_backend || 'cnb');
    setVal('pref-defaultResolution', kvState.default_resolution || '1920x1080');
    setVal('pref-defaultCpus', kvState.default_cpus || 4);
    setVal('pref-viewerOpenMode', kvState.viewer_open_mode || 'sidebar');
    setVal('pref-profileStrategy', kvState.profile_strategy || 'default');
    const h = document.getElementById('pref-autoOpenOnHandoff');
    if (h) h.checked = kvState.auto_open_on_handoff !== false;
    const o = document.getElementById('pref-autoOverlay');
    if (o) o.checked = kvState.auto_overlay !== false;
  }

  function renderProfiles() {
    const box = document.getElementById('profile-list');
    if (!box) return;
    const pack = langPack();
    box.textContent = '';
    const list = Array.isArray(kvState.profiles) ? kvState.profiles : [];
    if (list.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'cd-profile-empty';
      empty.textContent = pack.profile_empty;
      box.appendChild(empty);
      return;
    }

    for (const p of list) {
      const row = document.createElement('div');
      row.className = 'cd-profile-row';

      const meta = document.createElement('div');
      meta.className = 'cd-profile-meta';

      const title = document.createElement('div');
      title.className = 'cd-profile-title';
      const nameSpan = document.createElement('span');
      nameSpan.textContent = p.label || p.id;
      title.appendChild(nameSpan);

      const backendPill = document.createElement('span');
      backendPill.className = 'cd-pill cd-pill-brand';
      backendPill.textContent = (p.backend || 'cnb').toUpperCase();
      title.appendChild(backendPill);

      if (p.id === kvState.defaultProfileId) {
        const defPill = document.createElement('span');
        defPill.className = 'cd-pill cd-pill-ok';
        defPill.textContent = pack.pill_default;
        title.appendChild(defPill);
      }

      const sub = document.createElement('div');
      sub.className = 'cd-profile-sub';
      const parts = [p.repo, p.branch && p.branch !== 'main' ? `@${p.branch}` : '', p.resolution || kvState.default_resolution || '1920x1080'];
      if (p.workdirBinding) parts.push(`dir: ${p.workdirBinding}`);
      sub.textContent = parts.filter(Boolean).join(' · ');

      meta.appendChild(title);
      meta.appendChild(sub);

      const acts = document.createElement('div');
      acts.className = 'cd-profile-actions';

      if (p.id !== kvState.defaultProfileId) {
        const btnDef = document.createElement('button');
        btnDef.type = 'button';
        btnDef.className = 'cd-btn cd-btn-ghost';
        btnDef.textContent = pack.btn_set_default;
        btnDef.addEventListener('click', async () => {
          kvState.defaultProfileId = p.id;
          await persistKv(true);
          renderProfiles();
        });
        acts.appendChild(btnDef);
      }

      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'cd-btn cd-btn-danger';
      btnDel.textContent = pack.btn_delete;
      btnDel.addEventListener('click', async () => {
        kvState.profiles = kvState.profiles.filter((x) => x.id !== p.id);
        if (kvState.defaultProfileId === p.id) {
          kvState.defaultProfileId = kvState.profiles[0]?.id || '';
        }
        await persistKv(true);
        renderProfiles();
      });
      acts.appendChild(btnDel);

      row.appendChild(meta);
      row.appendChild(acts);
      box.appendChild(row);
    }
  }

  function bindEvents() {
    document.querySelectorAll('[data-save-secret]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const key = btn.getAttribute('data-save-secret');
        const inp = document.getElementById(`input-${key}`);
        if (!inp || !inp.value.trim()) return;
        btn.disabled = true;
        try {
          await saveSecret(key, inp.value);
        } finally {
          btn.disabled = false;
        }
      });
    });

    document.querySelectorAll('[data-del-secret]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const key = btn.getAttribute('data-del-secret');
        btn.disabled = true;
        try {
          await deleteSecret(key);
        } finally {
          btn.disabled = false;
        }
      });
    });

    const btnGen = document.getElementById('btn-gen-token');
    const genBox = document.getElementById('gen-token-box');
    const genVal = document.getElementById('gen-token-val');
    const btnCopyGen = document.getElementById('btn-copy-gen');
    const btnHideGen = document.getElementById('btn-hide-gen');

    if (btnGen) {
      btnGen.addEventListener('click', async () => {
        btnGen.disabled = true;
        try {
          const tok = generateStrongToken();
          const ok = await saveSecret('clouddive_api_token', tok);
          if (ok && genBox && genVal) {
            genVal.textContent = tok;
            genBox.hidden = false;
          }
        } finally {
          btnGen.disabled = false;
        }
      });
    }

    if (btnCopyGen && genVal) {
      btnCopyGen.addEventListener('click', async () => {
        const pack = langPack();
        try {
          await navigator.clipboard.writeText(genVal.textContent || '');
          btnCopyGen.textContent = pack.btn_copied;
          setTimeout(() => { btnCopyGen.textContent = pack.btn_copy; }, 1600);
        } catch {}
      });
    }

    if (btnHideGen && genBox && genVal) {
      btnHideGen.addEventListener('click', () => {
        genVal.textContent = '';
        genBox.hidden = true;
      });
    }

    const btnImport = document.getElementById('btn-import-cli');
    const importBanner = document.getElementById('import-status');
    if (btnImport && importBanner) {
      btnImport.addEventListener('click', async () => {
        const pack = langPack();
        btnImport.disabled = true;
        btnImport.textContent = pack.btn_importing;
        importBanner.hidden = true;
        try {
          const res = await rpcCall('ui/import_local_cli', {}, 25000);
          await loadKv();
          importBanner.hidden = false;
          if (!res.found) {
            importBanner.className = 'cd-banner';
            importBanner.textContent = pack.import_empty;
          } else {
            importBanner.className = 'cd-banner cd-banner-ok';
            importBanner.textContent = pack.import_done(res.found, res.added, res.updated);
          }
        } catch (err) {
          importBanner.hidden = false;
          importBanner.className = 'cd-banner cd-banner-err';
          importBanner.textContent = err instanceof Error ? err.message : String(err);
        } finally {
          btnImport.disabled = false;
          btnImport.textContent = pack.btn_import_cli;
        }
      });
    }

    const btnDoctor = document.getElementById('btn-doctor');
    const docBox = document.getElementById('doctor-output');
    if (btnDoctor && docBox) {
      btnDoctor.addEventListener('click', async () => {
        const pack = langPack();
        btnDoctor.disabled = true;
        btnDoctor.textContent = pack.btn_doctor_running;
        docBox.hidden = true;
        try {
          const res = await rpcCall('ui/doctor', {}, 30000);
          const lines = [res.ok ? `✓ ${pack.doctor_ok}` : `⚠ ${pack.doctor_fail}`];
          for (const c of (res.checks || [])) {
            lines.push(`${c.ok ? '✓' : '✗'} [${c.id}] ${c.detail}`);
          }
          docBox.className = `cd-banner ${res.ok ? 'cd-banner-ok' : 'cd-banner-err'}`;
          docBox.textContent = lines.join('\n');
          docBox.hidden = false;
        } catch (err) {
          docBox.className = 'cd-banner cd-banner-err';
          docBox.textContent = err instanceof Error ? err.message : String(err);
          docBox.hidden = false;
        } finally {
          btnDoctor.disabled = false;
          btnDoctor.textContent = pack.btn_doctor;
        }
      });
    }

    const form = document.getElementById('profile-form');
    if (form) {
      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const id = String(document.getElementById('pf-id')?.value || '').trim();
        const repo = String(document.getElementById('pf-repo')?.value || '').trim().replace(/^\/+|\/+$/g, '');
        if (!id || !repo || !repo.includes('/')) return;
        const backend = document.getElementById('pf-backend')?.value === 'github' ? 'github' : 'cnb';
        const branch = String(document.getElementById('pf-branch')?.value || 'main').trim() || 'main';
        const resolution = String(document.getElementById('pf-resolution')?.value || '').trim();
        const workdirBinding = String(document.getElementById('pf-workdir')?.value || '').trim();

        const next = {
          id,
          label: id,
          backend,
          repo,
          branch,
          port: '18866',
          stateTag: 'state-store',
          resolution,
          workdirBinding,
        };
        const idx = kvState.profiles.findIndex((x) => x.id === id);
        if (idx >= 0) kvState.profiles[idx] = { ...kvState.profiles[idx], ...next };
        else kvState.profiles.push(next);
        if (!kvState.defaultProfileId) kvState.defaultProfileId = id;
        await persistKv(true);
        renderProfiles();
        form.reset();
        const br = document.getElementById('pf-branch');
        if (br) br.value = 'main';
      });
    }

    const prefIds = [
      ['pref-defaultBackend', 'default_backend', 'str'],
      ['pref-defaultResolution', 'default_resolution', 'str'],
      ['pref-defaultCpus', 'default_cpus', 'num'],
      ['pref-viewerOpenMode', 'viewer_open_mode', 'str'],
      ['pref-profileStrategy', 'profile_strategy', 'str'],
      ['pref-autoOpenOnHandoff', 'auto_open_on_handoff', 'bool'],
      ['pref-autoOverlay', 'auto_overlay', 'bool'],
    ];
    for (const [elId, key, kind] of prefIds) {
      const el = document.getElementById(elId);
      if (!el) continue;
      el.addEventListener('change', async () => {
        if (kind === 'bool') kvState[key] = Boolean(el.checked);
        else if (kind === 'num') kvState[key] = Number(el.value) || 4;
        else kvState[key] = el.value;
        await persistKv(true);
      });
    }
  }

  bindEvents();
  void initLocale().then(() => Promise.all([refreshSecrets(), loadKv()]));
})();
