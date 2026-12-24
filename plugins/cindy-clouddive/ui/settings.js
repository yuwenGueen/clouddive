/* global BroadcastChannel, fetch, crypto, navigator, document */
(function () {
  const CHANNEL_NAME = 'clouddive-plugin-v1';
  const bc = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;
  const pendingRpc = new Map();

  const STRINGS = {
    'zh-CN': {
      sec_backends: 'CNB / GitHub 双后端总览',
      sec_backends_desc: '双后端可同时配置并随时一键无感切换，私有运行仓与加密快照彼此隔离。',
      btn_switch_cnb: '切换默认到 CNB',
      btn_switch_github: '切换默认到 GitHub',
      btn_active_backend: '当前默认后端',
      sec_init: '一键初始化私有运行仓',
      sec_init_desc: '无需安装任何命令行工具：2 步完成开机——先保存 CNB 令牌（或 GitHub 凭证），再一键创建或复用私有仓并自动同步网关口令与存档密钥。',
      f_owner: '组织 / 用户名 (Owner)',
      btn_discover: '自动识别',
      btn_discovering: '识别中…',
      f_repo_name: '私有仓名称',
      f_cpus: 'CPU 核数',
      f_init_res: '默认分辨率',
      f_secrets_repo: 'CNB 私有密钥仓（默认 <owner>/secrets）',
      f_secrets_file: 'CNB 密钥文件名',
      btn_init_repo: '一键创建并初始化私有仓',
      btn_initializing: '正在建仓并同步密钥…',
      sec_credentials: '云端凭证与加密密钥保险库',
      sec_credentials_desc: '凭证由 Cindy 加密保险库保管，绝不写入 /kv 或日志；保存令牌时自动同步受限方法级建仓/改配绑定。',
      btn_doctor: '运行体检',
      btn_doctor_running: '正在体检…',
      secret_cnb_label: 'CNB 访问令牌 (CNB_TOKEN)',
      secret_cnb_hint: '勾选 repo-basic-info:r、repo-code:rw、repo-release:rw、repo-cnb-trigger:rw、repo-cnb-detail:r、repo-cnb-history:r、account-engage:rw；一键建仓请加选 group-resource:rw。',
      secret_cnb_git_upgrade: '已保留 v1.0 令牌；如需一键建仓或自动更新 .cnb.yml 核数，请在此重新粘贴保存一次以启用 Git 同步绑定。',
      ph_secret_token: '粘贴令牌后点击保存',
      btn_save: '保存',
      btn_clear: '清除',
      link_cnb_token: '前往 CNB 控制台创建令牌 ↗',
      secret_gh_label: 'GitHub 凭证（仅 GitHub Codespaces 后端需要）',
      secret_gh_hint: '若使用国内直连 CNB 后端可直接跳过本项；使用 GitHub 后端时会自动复用本机 gh 登录，也可展开填写备用 PAT。',
      secret_gh_ready_cli: '已检测到本机 gh CLI，可直接使用 GitHub Codespaces。',
      secret_gh_managed: 'GitHub 连接由 Cindy 宿主统一管理；如需使用独立 PAT，可展开下方配置。',
      gh_fallback_summary: '其他连接方式：填写备用 GitHub PAT',
      secret_gh_pat_hint: '未安装或未登录本机 gh CLI 时生效，需要勾选 repo 与 codespace 权限。',
      ph_gh_pat: 'ghp_... 或 github_pat_...',
      link_gh_token: '前往 GitHub 创建 Classic PAT ↗',
      secret_api_label: 'CloudDive 网关口令 (CLOUDDIVE_API_TOKEN)',
      secret_api_hint: '与私有运行仓密钥中的 CLOUDDIVE_API_TOKEN 一致（建议 ≥ 24 位），一键初始化时若未填将自动生成并同步。',
      ph_api_token: '粘贴网关口令，或点击右侧生成',
      btn_gen_token: '生成强口令',
      gen_token_notice: '已生成并存入 Cindy 保险库（仅本次显示，建议备份保存）：',
      secret_archive_label: '加密存档密钥 (CLOUDDIVE_ARCHIVE_KEY)',
      secret_archive_hint: '用于加密云端持久化快照。一键初始化时若未设置将自动生成并同步；如已有旧存档，请粘贴原密钥避免无法解密。',
      ph_archive_key: '粘贴存档密钥，或点击生成',
      btn_gen_archive: '生成存档密钥',
      btn_copy: '复制',
      btn_copied: '已复制',
      btn_hide: '隐藏',
      sec_profiles: '私有运行仓档案 (Profiles)',
      sec_profiles_desc: '每个档案绑定一个私有运行仓与独立加密存档，可直接调整核数/分辨率并实时同步到云端配置。',
      btn_import_cli: '从本机 ~/.config/clouddive 导入',
      btn_importing: '正在扫描…',
      btn_restart_spec: '存档并按新规格重启',
      btn_restarting: '正在重启…',
      add_profile_summary: '+ 手动添加或编辑已有云桌面档案',
      f_profile_id: '档案标识 (ID)',
      f_backend: '云端后端',
      f_repo: '私有运行仓 (owner/repo)',
      f_branch: '分支',
      f_cpus_opt: '覆盖 CPU 核数（可选）',
      f_resolution: '覆盖分辨率（可选）',
      f_machine: 'GitHub 机型覆盖（可选）',
      f_task_kind: '任务类型匹配（可选）',
      opt_none: '不限定',
      opt_follow_global: '跟随全局默认',
      f_workdir: '绑定本机项目目录（可选，用于按项目自动匹配）',
      btn_save_profile: '保存并同步规格',
      sec_prefs: '默认桌面与交互偏好（动态真生效）',
      sec_prefs_desc: '修改核数、分辨率或光标标注时实时同步到运行中云桌面与私有仓配置。',
      pref_backend: '默认云端后端',
      pref_resolution: '默认桌面分辨率',
      pref_cpus: '默认 CPU 核数',
      pref_viewer_mode: '默认画面打开方式',
      opt_sidebar: 'Cindy 右侧栏内嵌打开',
      opt_card: '仅在对话卡片提供入口',
      pref_strategy: '多任务实例策略',
      opt_strat_default: '使用默认选中档案（推荐）',
      opt_strat_workdir: '按本机项目目录匹配已绑定档案',
      opt_strat_session: '按当前会话 / 任务类型优先匹配已绑定档案',
      pref_auto_handoff: '登录/扫码交接时自动在 Cindy 右侧栏展开实时云桌面',
      pref_auto_overlay: '在 AI 操控浏览器与桌面时自动显示 Skydive 滑行光标与步骤提示（实时同步容器）',
      pill_saved: '已保存',
      pill_unset: '未配置',
      pill_gh_cli: '已复用本机 gh',
      pill_default: '默认',
      pill_ready: '就绪',
      pill_need_setup: '待配置',
      btn_set_default: '设为默认',
      btn_delete: '删除',
      profile_empty: '暂无档案。请先保存平台凭证，再使用上方「一键初始化私有运行仓」创建你的第一个云桌面。',
      saved_toast: '已保存',
      synced_toast: '已同步生效',
      sec_advanced: '高级与迁移（可选）：独立插件目录、本地 Vault 接入与旧版 CLI 导入',
      adv_home_title: '独立插件本机目录与 Vault 接入底座',
      adv_home_desc: '插件拥有独立于 CLI 的本机数据目录（默认 ~/.clouddive-plugin，支持 CLOUDDIVE_PLUGIN_HOME 覆盖，权限 0700/0600）。默认使用 Cindy 内置加密保险库，也可通过 vault/provider.json 接入本地加密 Vault 或回环 HTTP Vault。',
      adv_home_path_label: '插件目录：',
      adv_vault_provider_label: '当前 Vault：',
      btn_init_home: '一键初始化插件目录',
      btn_init_home_busy: '正在初始化…',
      btn_check_vault: '检查 Vault 状态',
      btn_check_vault_busy: '检查中…',
      pill_home_ready: '目录已就绪',
      pill_home_uninit: '待初始化',
      pill_vault_ok: 'Vault 健康',
      pill_vault_err: 'Vault 异常',
      vault_cindy_label: 'Cindy 内置加密保险库 (cindy-vault)',
      vault_local_label: (mode) => `本地 Vault 适配器 (local-vault · ${mode})`,
      adv_cli_title: '从旧版 CloudDive CLI 迁移档案（可选）',
      adv_cli_desc: '仅适用于此前在本机安装过命令行版 CloudDive 的老用户；新用户无需此步骤。只导入非敏感仓库配置，绝不读取本机明文密钥文件。',
      import_empty: '未在本机发现旧版 ~/.config/clouddive 档案，请直接使用上方「一键初始化私有运行仓」。',
      import_done: (n, a, u) => `已迁移 ${n} 个旧版档案（新增 ${a}，更新 ${u}）。注：令牌需在上方凭证区保存至 Cindy 保险库。`,
      doctor_ok: '体检通过',
      doctor_fail: '体检发现问题',
      restart_notice: (id, cpus) => `档案「${id}」的新规格（${cpus} 核）已写入私有仓配置。为避免丢失会话，运行中实例未被强杀；点击下方按钮即可安全存档并按新规格重启。`,
    },
    en: {
      sec_backends: 'CNB & GitHub Dual-Backend Overview',
      sec_backends_desc: 'Configure CNB and GitHub side by side and switch default backends seamlessly.',
      btn_switch_cnb: 'Use CNB as Default',
      btn_switch_github: 'Use GitHub as Default',
      btn_active_backend: 'Active Default',
      sec_init: 'One-Click Private Runner Setup',
      sec_init_desc: 'No CLI installation needed: 2 quick steps — save your CNB token (or GitHub credentials), then create/verify a Private repo and sync gateway & archive secrets automatically.',
      f_owner: 'Owner / Org',
      btn_discover: 'Auto-Detect',
      btn_discovering: 'Detecting…',
      f_repo_name: 'Private Repo Name',
      f_cpus: 'CPU Cores',
      f_init_res: 'Default Resolution',
      f_secrets_repo: 'CNB Secrets Repo (default <owner>/secrets)',
      f_secrets_file: 'CNB Secrets File',
      btn_init_repo: 'One-Click Create & Initialize Private Repo',
      btn_initializing: 'Provisioning & syncing secrets…',
      sec_credentials: 'Cloud Credentials & Encryption Vault',
      sec_credentials_desc: 'Secrets stay in Cindy’s encrypted vault and never enter /kv or logs; saving mirrors method-scoped Node bindings for zero-CLI setup.',
      btn_doctor: 'Run Doctor',
      btn_doctor_running: 'Checking…',
      secret_cnb_label: 'CNB Token (CNB_TOKEN)',
      secret_cnb_hint: 'Select repo-basic-info:r, repo-code:rw, repo-release:rw, repo-cnb-trigger:rw, repo-cnb-detail:r, repo-cnb-history:r, account-engage:rw; add group-resource:rw for auto repo creation.',
      secret_cnb_git_upgrade: 'v1.0 token retained. Re-save once here to enable zero-CLI Git bootstrap and automatic .cnb.yml CPU patching.',
      ph_secret_token: 'Paste token and click Save',
      btn_save: 'Save',
      btn_clear: 'Clear',
      link_cnb_token: 'Open CNB Token Console ↗',
      secret_gh_label: 'GitHub Credentials (GitHub Codespaces Backend Only)',
      secret_gh_hint: 'Skip this if you use CNB. For GitHub Codespaces, local gh CLI login is reused automatically or expand below for a fallback PAT.',
      secret_gh_ready_cli: 'Local gh CLI login detected — GitHub Codespaces is ready.',
      secret_gh_managed: 'GitHub sign-in is managed by Cindy host. Expand below only for a fallback PAT.',
      gh_fallback_summary: 'Other connection: fallback GitHub PAT',
      secret_gh_pat_hint: 'Used when local gh CLI is unavailable. Needs repo and codespace scopes.',
      ph_gh_pat: 'ghp_... or github_pat_...',
      link_gh_token: 'Create GitHub Classic PAT ↗',
      secret_api_label: 'CloudDive Gateway Token (CLOUDDIVE_API_TOKEN)',
      secret_api_hint: 'Must match CLOUDDIVE_API_TOKEN in your private runner secrets (24+ chars). Auto-generated if unset during one-click init.',
      ph_api_token: 'Paste gateway token or generate one',
      btn_gen_token: 'Generate Strong Token',
      gen_token_notice: 'Generated and saved to Cindy vault (shown once — back up if needed):',
      secret_archive_label: 'Encrypted Archive Key (CLOUDDIVE_ARCHIVE_KEY)',
      secret_archive_hint: 'Encrypts persistent snapshots. Auto-generated during one-click setup; paste existing key if migrating old archives.',
      ph_archive_key: 'Paste archive key or generate one',
      btn_gen_archive: 'Generate Archive Key',
      btn_copy: 'Copy',
      btn_copied: 'Copied',
      btn_hide: 'Hide',
      sec_profiles: 'Private Runner Profiles',
      sec_profiles_desc: 'Each profile binds a private runner repository and encrypted archive with live CPU/resolution sync.',
      btn_import_cli: 'Import from ~/.config/clouddive',
      btn_importing: 'Scanning…',
      btn_restart_spec: 'Save & Restart with New Spec',
      btn_restarting: 'Restarting…',
      add_profile_summary: '+ Manually add or edit existing profile',
      f_profile_id: 'Profile ID',
      f_backend: 'Backend',
      f_repo: 'Private Runner Repo (owner/repo)',
      f_branch: 'Branch',
      f_cpus_opt: 'CPU Override (Optional)',
      f_resolution: 'Resolution Override (Optional)',
      f_machine: 'GitHub Machine Override (Optional)',
      f_task_kind: 'Task Kind Match (Optional)',
      opt_none: 'Any',
      opt_follow_global: 'Follow global default',
      f_workdir: 'Bound Local Project Path (Optional)',
      btn_save_profile: 'Save & Sync Spec',
      sec_prefs: 'Default Desktop & Interaction Preferences (Live Sync)',
      sec_prefs_desc: 'CPU, resolution, and auto-overlay changes actively drive GitHub SKUs, CNB .cnb.yml, and running gateways.',
      pref_backend: 'Default Backend',
      pref_resolution: 'Default Desktop Resolution',
      pref_cpus: 'Default CPU Cores',
      pref_viewer_mode: 'Viewer Open Mode',
      opt_sidebar: 'Open embedded in Cindy sidebar',
      opt_card: 'Show open button in chat card only',
      pref_strategy: 'Multi-task Profile Strategy',
      opt_strat_default: 'Use default selected profile (Recommended)',
      opt_strat_workdir: 'Match bound profile by local project directory',
      opt_strat_session: 'Match by current session / task kind first, then workdir',
      pref_auto_handoff: 'Automatically open sidebar Viewer on login / QR handoff',
      pref_auto_overlay: 'Show Skydive AI cursor & action hints (synced live to container)',
      pill_saved: 'Saved',
      pill_unset: 'Not set',
      pill_gh_cli: 'Using gh CLI',
      pill_default: 'Default',
      pill_ready: 'Ready',
      pill_need_setup: 'Setup needed',
      btn_set_default: 'Set Default',
      btn_delete: 'Delete',
      profile_empty: 'No profiles yet. Save your platform token and use One-Click Private Runner Setup above to create your first cloud desktop.',
      saved_toast: 'Saved',
      synced_toast: 'Synced live',
      sec_advanced: 'Advanced & Migration (Optional): Plugin Home, Local Vault & Legacy CLI Import',
      adv_home_title: 'Independent Plugin Directory & Vault Provider Base',
      adv_home_desc: 'Standalone local directory decoupled from any CLI (default ~/.clouddive-plugin or CLOUDDIVE_PLUGIN_HOME, mode 0700/0600). Uses Cindy built-in vault by default; optionally attach a local encrypted or loopback HTTP Vault via vault/provider.json.',
      adv_home_path_label: 'Plugin Home: ',
      adv_vault_provider_label: 'Active Vault: ',
      btn_init_home: 'Initialize Plugin Directory',
      btn_init_home_busy: 'Initializing…',
      btn_check_vault: 'Check Vault Status',
      btn_check_vault_busy: 'Checking…',
      pill_home_ready: 'Directory Ready',
      pill_home_uninit: 'Not Initialized',
      pill_vault_ok: 'Vault Healthy',
      pill_vault_err: 'Vault Issue',
      vault_cindy_label: 'Cindy Built-in Encrypted Vault (cindy-vault)',
      vault_local_label: (mode) => `Local Vault Adapter (local-vault · ${mode})`,
      adv_cli_title: 'Migrate Profiles from Legacy CloudDive CLI (Optional)',
      adv_cli_desc: 'Only for existing CLI users migrating old configs; new users do not need this. Imports non-secret repo metadata only and never reads local plaintext secret files.',
      import_empty: 'No legacy ~/.config/clouddive profiles found. Use One-Click Setup above.',
      import_done: (n, a, u) => `Migrated ${n} legacy profile(s) (${a} added, ${u} updated). Save tokens in the Vault above.`,
      doctor_ok: 'Doctor Passed',
      doctor_fail: 'Doctor Found Issues',
      restart_notice: (id, cpus) => `Updated spec (${cpus}c) for '${id}'. Running instance was NOT killed; click below to save state and restart cleanly.`,
    },
  };

  let locale = 'zh-CN';
  let secretsStatus = {};
  let pendingRestartProfileId = '';
  let lastPluginHomeInfo = null;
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
    renderBackendSummary();
    renderProfiles();
    if (typeof renderPluginHomeState === 'function') renderPluginHomeState();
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
    toastTimer = setTimeout(() => { el.textContent = ''; }, 2400);
  }

  function showRestartBanner(profileId, cpus) {
    const box = document.getElementById('restart-banner');
    const txt = document.getElementById('restart-banner-text');
    if (!box || !txt) return;
    if (!profileId) {
      pendingRestartProfileId = '';
      box.hidden = true;
      return;
    }
    pendingRestartProfileId = profileId;
    txt.textContent = langPack().restart_notice(profileId, cpus);
    box.hidden = false;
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
        void refreshSecrets();
        return;
      }
      if (data.type === 'settings-changed') {
        void loadKv();
      }
    };
  }

  function renderBackendSummary() {
    const pack = langPack();
    const profiles = Array.isArray(kvState.profiles) ? kvState.profiles : [];
    const cnbCount = profiles.filter((p) => (p.backend || 'cnb') === 'cnb').length;
    const ghCount = profiles.filter((p) => p.backend === 'github').length;
    const cnbTokenOk = Boolean(secretsStatus.cnb_token?.saved);
    const cnbGitOk = Boolean(secretsStatus.cnb_git_token?.saved);
    const ghCredOk = Boolean(secretsStatus.github_token?.hostAvailable || secretsStatus.github_token?.saved);
    const gwOk = Boolean(secretsStatus.clouddive_api_token?.saved);

    const cnbReady = cnbTokenOk && gwOk && cnbCount > 0;
    const ghReady = ghCredOk && gwOk && ghCount > 0;

    const cnbPill = document.getElementById('pill-backend-cnb');
    const cnbDesc = document.getElementById('desc-backend-cnb');
    const cnbCard = document.getElementById('backend-card-cnb');
    const btnUseCnb = document.getElementById('btn-use-cnb');
    if (cnbPill) {
      cnbPill.className = `cd-pill ${cnbReady ? 'cd-pill-ok' : 'cd-pill-warn'}`;
      cnbPill.textContent = cnbReady ? pack.pill_ready : pack.pill_need_setup;
    }
    if (cnbDesc) {
      const zh = /^zh\b/i.test(locale);
      cnbDesc.textContent = zh
        ? `${cnbCount} 个档案 · 令牌${cnbTokenOk ? '已配' : '未配'} · Git同步${cnbGitOk ? '已就绪' : '待保存'}`
        : `${cnbCount} profile(s) · Token ${cnbTokenOk ? 'set' : 'missing'} · Git sync ${cnbGitOk ? 'ready' : 'pending'}`;
    }
    if (cnbCard) cnbCard.classList.toggle('active', kvState.default_backend !== 'github');
    if (btnUseCnb) {
      const isDef = kvState.default_backend !== 'github';
      btnUseCnb.disabled = isDef;
      btnUseCnb.textContent = isDef ? pack.btn_active_backend : pack.btn_switch_cnb;
    }

    const ghPill = document.getElementById('pill-backend-github');
    const ghDesc = document.getElementById('desc-backend-github');
    const ghCard = document.getElementById('backend-card-github');
    const btnUseGh = document.getElementById('btn-use-github');
    if (ghPill) {
      ghPill.className = `cd-pill ${ghReady ? 'cd-pill-ok' : 'cd-pill-warn'}`;
      ghPill.textContent = ghReady ? pack.pill_ready : pack.pill_need_setup;
    }
    if (ghDesc) {
      const zh = /^zh\b/i.test(locale);
      const ghSrc = secretsStatus.github_token?.hostAvailable ? 'gh CLI' : (secretsStatus.github_token?.saved ? 'PAT' : (zh ? '未配' : 'missing'));
      ghDesc.textContent = zh
        ? `${ghCount} 个档案 · 凭证: ${ghSrc} · 网关口令${gwOk ? '已配' : '未配'}`
        : `${ghCount} profile(s) · Auth: ${ghSrc} · Gateway ${gwOk ? 'set' : 'missing'}`;
    }
    if (ghCard) ghCard.classList.toggle('active', kvState.default_backend === 'github');
    if (btnUseGh) {
      const isDef = kvState.default_backend === 'github';
      btnUseGh.disabled = isDef;
      btnUseGh.textContent = isDef ? pack.btn_active_backend : pack.btn_switch_github;
    }
  }

  async function refreshSecrets() {
    const pack = langPack();
    try {
      const resp = await fetch('/secrets');
      if (!resp.ok) return;
      const list = await resp.json();
      if (!Array.isArray(list)) return;
      secretsStatus = {};
      for (const item of list) {
        secretsStatus[item.key] = item;
      }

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

      const cnbHint = document.getElementById('hint-cnb-git');
      if (cnbHint) {
        cnbHint.textContent =
          secretsStatus.cnb_token?.saved && !secretsStatus.cnb_git_token?.saved
            ? pack.secret_cnb_git_upgrade
            : pack.secret_cnb_hint;
      }
      renderBackendSummary();
    } catch {}
  }

  async function putSecretDirect(key, val) {
    const resp = await fetch(`/secrets/${encodeURIComponent(key)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: val }),
    });
    return resp.ok;
  }

  // Mirrors network secret into method-scoped Node secretBinding so zero-CLI init & spec patch work seamlessly
  const SECRET_MIRRORS = {
    cnb_token: 'cnb_git_token',
    clouddive_api_token: 'gateway_sync_token',
    github_token: 'github_sync_pat',
  };

  async function saveSecret(key, rawValue) {
    const val = String(rawValue || '').trim();
    if (!val) return false;
    const ok = await putSecretDirect(key, val);
    if (ok) {
      const mirror = SECRET_MIRRORS[key];
      if (mirror) await putSecretDirect(mirror, val).catch(() => {});
      const inp = document.getElementById(`input-${key}`);
      if (inp) inp.value = '';
      await refreshSecrets();
      return true;
    }
    return false;
  }

  async function deleteSecret(key) {
    const resp = await fetch(`/secrets/${encodeURIComponent(key)}`, { method: 'DELETE' });
    const mirror = SECRET_MIRRORS[key];
    if (mirror) await fetch(`/secrets/${encodeURIComponent(mirror)}`, { method: 'DELETE' }).catch(() => {});
    if (resp.ok) await refreshSecrets();
  }

  function generateStrongToken(numBytes = 24) {
    const bytes = new Uint8Array(numBytes);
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
    renderBackendSummary();
    renderProfiles();
    if (typeof renderPluginHomeState === 'function') renderPluginHomeState();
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

  function syncInitBackendVisibility() {
    const isGh = document.getElementById('init-backend')?.value === 'github';
    const srWrap = document.getElementById('init-secrets-repo-wrap');
    const sfWrap = document.getElementById('init-secrets-file-wrap');
    if (srWrap) srWrap.hidden = isGh;
    if (sfWrap) sfWrap.hidden = isGh;
  }

  function mapGithubSkuLabel(cpus) {
    const n = Number(cpus) || 4;
    if (n <= 2) return 'basicLinux32gb';
    if (n <= 4) return 'standardLinux32gb';
    if (n <= 8) return 'premiumLinux';
    return 'largePremiumLinux';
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

      const isGh = p.backend === 'github';
      const backendPill = document.createElement('span');
      backendPill.className = `cd-pill ${isGh ? 'cd-pill-gh' : 'cd-pill-brand'}`;
      backendPill.textContent = isGh ? 'GITHUB' : 'CNB';
      title.appendChild(backendPill);

      if (p.id === kvState.defaultProfileId) {
        const defPill = document.createElement('span');
        defPill.className = 'cd-pill cd-pill-ok';
        defPill.textContent = pack.pill_default;
        title.appendChild(defPill);
      }

      const effCpus = Number(p.cpus || kvState.default_cpus || 4);
      const sub = document.createElement('div');
      sub.className = 'cd-profile-sub';
      const parts = [
        p.repo,
        p.branch && p.branch !== 'main' ? `@${p.branch}` : '',
        `${effCpus}c${isGh ? ` (${p.machine || mapGithubSkuLabel(effCpus)})` : ''}`,
        p.resolution || kvState.default_resolution || '1920x1080',
      ];
      if (p.workdirBinding) parts.push(`dir: ${p.workdirBinding}`);
      if (p.taskKindBinding) parts.push(`kind: ${p.taskKindBinding}`);
      if (p.sessionBinding) parts.push(`session: ${String(p.sessionBinding).slice(0, 8)}…`);
      sub.textContent = parts.filter(Boolean).join(' · ');

      meta.appendChild(title);
      meta.appendChild(sub);

      const acts = document.createElement('div');
      acts.className = 'cd-profile-actions';

      // Quick inline CPU selector with live spec sync
      const cpuSel = document.createElement('select');
      cpuSel.className = 'cd-select cd-select-mini';
      cpuSel.setAttribute('aria-label', 'CPU');
      for (const c of [2, 4, 8, 16]) {
        const opt = document.createElement('option');
        opt.value = String(c);
        opt.textContent = `${c}c`;
        if (effCpus === c) opt.selected = true;
        cpuSel.appendChild(opt);
      }
      cpuSel.addEventListener('change', async () => {
        const nextCpus = Number(cpuSel.value) || 4;
        cpuSel.disabled = true;
        try {
          const res = await rpcCall('ui/update_spec', { profile: p.id, cpus: nextCpus }, 65000);
          await loadKv();
          showToast(pack.synced_toast);
          if (res?.restartRequired) {
            showRestartBanner(p.id, nextCpus);
          }
        } catch (err) {
          const banner = document.getElementById('profile-banner');
          if (banner) {
            banner.hidden = false;
            banner.className = 'cd-banner cd-banner-err';
            banner.textContent = err instanceof Error ? err.message : String(err);
          }
        } finally {
          cpuSel.disabled = false;
        }
      });
      acts.appendChild(cpuSel);

      if (p.id !== kvState.defaultProfileId) {
        const btnDef = document.createElement('button');
        btnDef.type = 'button';
        btnDef.className = 'cd-btn cd-btn-ghost cd-btn-sm';
        btnDef.textContent = pack.btn_set_default;
        btnDef.addEventListener('click', async () => {
          kvState.defaultProfileId = p.id;
          kvState.default_backend = p.backend === 'github' ? 'github' : 'cnb';
          await persistKv(true);
          syncPrefsForm();
          renderBackendSummary();
          renderProfiles();
        });
        acts.appendChild(btnDef);
      }

      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'cd-btn cd-btn-danger cd-btn-sm';
      btnDel.textContent = pack.btn_delete;
      btnDel.addEventListener('click', async () => {
        kvState.profiles = kvState.profiles.filter((x) => x.id !== p.id);
        if (kvState.defaultProfileId === p.id) {
          kvState.defaultProfileId = kvState.profiles[0]?.id || '';
        }
        await persistKv(true);
        renderBackendSummary();
        renderProfiles();
      });
      acts.appendChild(btnDel);

      row.appendChild(meta);
      row.appendChild(acts);
      box.appendChild(row);
    }
  }

  function switchDefaultBackend(nextBackend) {
    const b = nextBackend === 'github' ? 'github' : 'cnb';
    kvState.default_backend = b;
    const match = (kvState.profiles || []).find((p) => (p.backend || 'cnb') === b);
    if (match) kvState.defaultProfileId = match.id;
    void persistKv(true).then(() => {
      syncPrefsForm();
      renderBackendSummary();
      renderProfiles();
    });
  }

  function renderPluginHomeState(info) {
    if (info) lastPluginHomeInfo = info;
    const cur = lastPluginHomeInfo;
    const pack = langPack();
    const pathEl = document.getElementById('plugin-home-path');
    const homePill = document.getElementById('pill-plugin-home');
    const vaultPill = document.getElementById('pill-vault-health');
    const provName = document.getElementById('vault-provider-name');
    if (pathEl && cur?.path) pathEl.textContent = cur.path;
    if (homePill) {
      homePill.className = `cd-pill ${cur?.initialized ? 'cd-pill-ok' : 'cd-pill-warn'}`;
      homePill.textContent = cur?.initialized ? pack.pill_home_ready : pack.pill_home_uninit;
    }
    if (vaultPill) {
      vaultPill.className = `cd-pill ${cur?.vaultHealthy ? 'cd-pill-ok' : 'cd-pill-warn'}`;
      vaultPill.textContent = cur?.vaultHealthy ? pack.pill_vault_ok : pack.pill_vault_err;
    }
    if (provName) {
      const active = cur?.activeVaultProvider || 'cindy-vault';
      provName.textContent = active === 'local-vault' ? pack.vault_local_label(cur?.vaultMode || 'file-encrypted') : pack.vault_cindy_label;
    }
  }

  async function refreshPluginHome() {
    try {
      const res = await rpcCall('ui/plugin_home_status', {}, 15000);
      renderPluginHomeState(res);
    } catch {}
  }

  function bindEvents() {
    document.getElementById('btn-use-cnb')?.addEventListener('click', () => switchDefaultBackend('cnb'));
    document.getElementById('btn-use-github')?.addEventListener('click', () => switchDefaultBackend('github'));
    document.getElementById('init-backend')?.addEventListener('change', syncInitBackendVisibility);

    const btnDiscover = document.getElementById('btn-discover-owner');
    const ownerInput = document.getElementById('init-owner');
    const initOutput = document.getElementById('init-output');
    if (btnDiscover && ownerInput) {
      btnDiscover.addEventListener('click', async () => {
        const pack = langPack();
        const backend = document.getElementById('init-backend')?.value || 'cnb';
        btnDiscover.disabled = true;
        btnDiscover.textContent = pack.btn_discovering;
        try {
          const res = await rpcCall('ui/discover_owner', { backend }, 25000);
          if (res?.suggestedOwner) {
            ownerInput.value = res.suggestedOwner;
          }
          if (initOutput && Array.isArray(res?.owners) && res.owners.length > 0) {
            initOutput.hidden = false;
            initOutput.className = 'cd-banner cd-banner-ok';
            initOutput.textContent = /^zh\b/i.test(locale)
              ? `已识别可用 Owner：${res.owners.join(', ')}`
              : `Detected owner(s): ${res.owners.join(', ')}`;
          }
        } catch (err) {
          if (initOutput) {
            initOutput.hidden = false;
            initOutput.className = 'cd-banner cd-banner-err';
            initOutput.textContent = err instanceof Error ? err.message : String(err);
          }
        } finally {
          btnDiscover.disabled = false;
          btnDiscover.textContent = pack.btn_discover;
        }
      });
    }

    const initForm = document.getElementById('init-form');
    const initBtn = document.getElementById('btn-init-submit');
    if (initForm && initBtn && initOutput) {
      initForm.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const pack = langPack();
        const backend = document.getElementById('init-backend')?.value === 'github' ? 'github' : 'cnb';
        const owner = String(document.getElementById('init-owner')?.value || '').trim().replace(/^\/+|\/+$/g, '');
        const repoName = String(document.getElementById('init-repo-name')?.value || '').trim().replace(/^\/+|\/+$/g, '');
        const profileId = String(document.getElementById('init-profile-id')?.value || '').trim();
        const cpus = Number(document.getElementById('init-cpus')?.value || 4);
        const resolution = String(document.getElementById('init-resolution')?.value || '1920x1080');
        const secretsRepo = String(document.getElementById('init-secrets-repo')?.value || '').trim();
        const secretsFile = String(document.getElementById('init-secrets-file')?.value || 'clouddive.yml').trim();
        if (!owner || !repoName || !profileId) return;

        initBtn.disabled = true;
        initBtn.textContent = pack.btn_initializing;
        initOutput.hidden = true;
        try {
          await refreshSecrets();
          const generatedNotices = [];
          if (!secretsStatus.clouddive_api_token?.saved || !secretsStatus.gateway_sync_token?.saved) {
            const tok = generateStrongToken(24);
            await saveSecret('clouddive_api_token', tok);
            generatedNotices.push(`CLOUDDIVE_API_TOKEN=${tok}`);
          }
          if (!secretsStatus.archive_key?.saved) {
            const ak = generateStrongToken(24);
            await saveSecret('archive_key', ak);
            generatedNotices.push(`CLOUDDIVE_ARCHIVE_KEY=${ak}`);
          }
          if (generatedNotices.length > 0) {
            const genBox = document.getElementById('gen-token-box');
            const genVal = document.getElementById('gen-token-val');
            if (genBox && genVal) {
              genVal.textContent = generatedNotices.join('\n');
              genBox.hidden = false;
            }
          }

          const res = await rpcCall(
            'ui/init_repo',
            {
              backend,
              owner,
              repoName,
              profileId,
              cpus,
              resolution,
              ...(backend === 'cnb' ? { secretsRepo: secretsRepo || `${owner}/secrets`, secretsFile } : {}),
              setDefault: true,
            },
            90000,
          );
          await loadKv();
          const zh = /^zh\b/i.test(locale);
          const lines = [];
          if (backend === 'cnb') {
            lines.push(zh
              ? `✓ CNB 私有运行仓 ${res.repo} 初始化完成（${res.repoCreated ? '新建私有仓' : '已校验私有仓'} · ${res.cpus}c · ${res.resolution}）`
              : `✓ CNB private runner ${res.repo} ready (${res.repoCreated ? 'created' : 'verified'} · ${res.cpus}c · ${res.resolution})`);
            lines.push(zh
              ? `✓ 密钥已同步至 ${res.secretsRepo}/${res.secretsFile}；写入模板：${(res.bootstrapFiles || []).join(', ') || '已存在'}`
              : `✓ Secrets synced to ${res.secretsRepo}/${res.secretsFile}; templates: ${(res.bootstrapFiles || []).join(', ') || 'already present'}`);
          } else {
            lines.push(zh
              ? `✓ GitHub 私有运行仓 ${res.repo} 初始化完成（${res.repoCreated ? '新建私有仓' : '已校验私有仓'} · ${res.cpus}c → ${res.mappedMachine} · ${res.resolution}）`
              : `✓ GitHub private runner ${res.repo} ready (${res.repoCreated ? 'created' : 'verified'} · ${res.cpus}c → ${res.mappedMachine} · ${res.resolution})`);
            if (res.secretsSynced) {
              lines.push(zh ? '✓ CLOUDDIVE_API_TOKEN 与 CLOUDDIVE_ARCHIVE_KEY 已写入 Codespaces Secrets。' : '✓ Codespaces Secrets synced automatically.');
            } else {
              lines.push(zh
                ? `⚠ 未自动写入 Codespaces Secrets（${res.secretsSyncReason || '需本机 gh CLI'}），请前往 ${res.secretsUrl} 填入上方生成的密钥。`
                : `⚠ Could not auto-sync Codespaces Secrets (${res.secretsSyncReason || 'gh CLI unavailable'}). Add them at ${res.secretsUrl}.`);
            }
          }
          initOutput.hidden = false;
          initOutput.className = `cd-banner ${res.secretsSynced !== false ? 'cd-banner-ok' : 'cd-banner-warn'}`;
          initOutput.textContent = lines.join('\n');
        } catch (err) {
          initOutput.hidden = false;
          initOutput.className = 'cd-banner cd-banner-err';
          initOutput.textContent = err instanceof Error ? err.message : String(err);
        } finally {
          initBtn.disabled = false;
          initBtn.textContent = pack.btn_init_repo;
        }
      });
    }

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
    const btnGenArchive = document.getElementById('btn-gen-archive');
    const genBox = document.getElementById('gen-token-box');
    const genVal = document.getElementById('gen-token-val');
    const btnCopyGen = document.getElementById('btn-copy-gen');
    const btnHideGen = document.getElementById('btn-hide-gen');

    if (btnGen) {
      btnGen.addEventListener('click', async () => {
        btnGen.disabled = true;
        try {
          const tok = generateStrongToken(24);
          const ok = await saveSecret('clouddive_api_token', tok);
          if (ok && genBox && genVal) {
            genVal.textContent = `CLOUDDIVE_API_TOKEN=${tok}`;
            genBox.hidden = false;
          }
        } finally {
          btnGen.disabled = false;
        }
      });
    }

    if (btnGenArchive) {
      btnGenArchive.addEventListener('click', async () => {
        btnGenArchive.disabled = true;
        try {
          const ak = generateStrongToken(24);
          const ok = await saveSecret('archive_key', ak);
          if (ok && genBox && genVal) {
            genVal.textContent = `CLOUDDIVE_ARCHIVE_KEY=${ak}`;
            genBox.hidden = false;
          }
        } finally {
          btnGenArchive.disabled = false;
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

    const btnRestartSpec = document.getElementById('btn-restart-spec');
    if (btnRestartSpec) {
      btnRestartSpec.addEventListener('click', async () => {
        if (!pendingRestartProfileId) return;
        const pack = langPack();
        btnRestartSpec.disabled = true;
        btnRestartSpec.textContent = pack.btn_restarting;
        try {
          await rpcCall('ui/restart_with_spec', { profile: pendingRestartProfileId, openViewer: true }, 240000);
          showRestartBanner('', 0);
          showToast(pack.synced_toast);
        } catch (err) {
          const banner = document.getElementById('profile-banner');
          if (banner) {
            banner.hidden = false;
            banner.className = 'cd-banner cd-banner-err';
            banner.textContent = err instanceof Error ? err.message : String(err);
          }
        } finally {
          btnRestartSpec.disabled = false;
          btnRestartSpec.textContent = pack.btn_restart_spec;
        }
      });
    }

    const btnInitHome = document.getElementById('btn-init-plugin-home');
    const vaultOut = document.getElementById('vault-status-output');
    if (btnInitHome && vaultOut) {
      btnInitHome.addEventListener('click', async () => {
        const pack = langPack();
        btnInitHome.disabled = true;
        btnInitHome.textContent = pack.btn_init_home_busy;
        try {
          const res = await rpcCall('ui/init_plugin_home', {}, 20000);
          renderPluginHomeState(res);
          const zh = /^zh\b/i.test(locale);
          vaultOut.hidden = false;
          vaultOut.className = `cd-banner ${res.initialized && res.permissionsOk ? 'cd-banner-ok' : 'cd-banner-warn'}`;
          vaultOut.textContent = zh
            ? `✓ 独立插件目录已初始化：${res.path}（schema v${res.schemaVersion} · 权限 0700/0600 ${res.permissionsOk ? '通过' : '待核查'} · Vault: ${res.activeVaultProvider}/${res.vaultMode}）`
            : `✓ Plugin directory initialized at ${res.path} (schema v${res.schemaVersion} · permissions 0700/0600 ${res.permissionsOk ? 'ok' : 'check'} · Vault: ${res.activeVaultProvider}/${res.vaultMode})`;
        } catch (err) {
          vaultOut.hidden = false;
          vaultOut.className = 'cd-banner cd-banner-err';
          vaultOut.textContent = err instanceof Error ? err.message : String(err);
        } finally {
          btnInitHome.disabled = false;
          btnInitHome.textContent = pack.btn_init_home;
        }
      });
    }

    const btnCheckVault = document.getElementById('btn-check-vault');
    if (btnCheckVault && vaultOut) {
      btnCheckVault.addEventListener('click', async () => {
        const pack = langPack();
        btnCheckVault.disabled = true;
        btnCheckVault.textContent = pack.btn_check_vault_busy;
        try {
          const [homeRes, vaultRes] = await Promise.all([
            rpcCall('ui/plugin_home_status', {}, 15000),
            rpcCall('ui/vault_status', {}, 15000),
          ]);
          renderPluginHomeState(homeRes);
          const zh = /^zh\b/i.test(locale);
          const keyFlags = Object.entries(vaultRes?.keys || {})
            .map(([k, v]) => `${k}=${v ? '✓' : '✗'}`)
            .join(' · ');
          vaultOut.hidden = false;
          vaultOut.className = `cd-banner ${vaultRes?.healthy ? 'cd-banner-ok' : 'cd-banner-warn'}`;
          vaultOut.textContent = [
            `${vaultRes?.healthy ? '✓' : '⚠'} Vault: ${vaultRes?.provider || 'cindy-vault'} (${vaultRes?.mode || 'host-safe-storage'})`,
            vaultRes?.detail ? `${zh ? '详情' : 'Detail'}: ${vaultRes.detail}` : '',
            vaultRes?.provider === 'local-vault' && keyFlags ? `${zh ? '本地 Vault 键状态' : 'Local Vault keys'}: ${keyFlags}` : '',
          ].filter(Boolean).join('\n');
        } catch (err) {
          vaultOut.hidden = false;
          vaultOut.className = 'cd-banner cd-banner-err';
          vaultOut.textContent = err instanceof Error ? err.message : String(err);
        } finally {
          btnCheckVault.disabled = false;
          btnCheckVault.textContent = pack.btn_check_vault;
        }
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
          if (res.nextStep?.summary && !res.ok) {
            lines.push(`→ ${res.nextStep.summary}`);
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
        const cpusRaw = String(document.getElementById('pf-cpus')?.value || '').trim();
        const cpus = cpusRaw ? Number(cpusRaw) : null;
        const resolution = String(document.getElementById('pf-resolution')?.value || '').trim();
        const machine = String(document.getElementById('pf-machine')?.value || '').trim();
        const taskKindBinding = String(document.getElementById('pf-task-kind')?.value || '').trim();
        const workdirBinding = String(document.getElementById('pf-workdir')?.value || '').trim();

        const next = {
          id,
          label: id,
          backend,
          repo,
          branch,
          port: '18866',
          stateTag: 'state-store',
          cpus,
          resolution,
          machine,
          taskKindBinding,
          workdirBinding,
        };
        const idx = kvState.profiles.findIndex((x) => x.id === id);
        if (idx >= 0) kvState.profiles[idx] = { ...kvState.profiles[idx], ...next };
        else kvState.profiles.push(next);
        if (!kvState.defaultProfileId) kvState.defaultProfileId = id;
        await persistKv(true);
        renderBackendSummary();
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
        renderBackendSummary();
        renderProfiles();

        // Dynamically sync preferences to running gateways & default profile repos
        if (key === 'auto_overlay') {
          void rpcCall('ui/sync_preferences', { autoOverlay: kvState.auto_overlay }, 20000)
            .then(() => showToast(langPack().synced_toast))
            .catch(() => {});
        } else if (key === 'default_cpus' || key === 'default_resolution') {
          const defProf = (kvState.profiles || []).find((p) => p.id === kvState.defaultProfileId) || kvState.profiles?.[0];
          if (defProf) {
            const payload = { profile: defProf.id };
            if (key === 'default_cpus' && !defProf.cpus) payload.cpus = kvState.default_cpus;
            if (key === 'default_resolution' && !defProf.resolution) payload.resolution = kvState.default_resolution;
            if (payload.cpus !== undefined || payload.resolution !== undefined) {
              void rpcCall('ui/update_spec', payload, 65000)
                .then((res) => {
                  showToast(langPack().synced_toast);
                  if (res?.restartRequired) {
                    showRestartBanner(defProf.id, payload.cpus || defProf.cpus || kvState.default_cpus);
                  }
                })
                .catch(() => {});
            }
          }
        }
      });
    }
  }

  bindEvents();
  syncInitBackendVisibility();
  void initLocale().then(() => Promise.all([refreshSecrets(), loadKv(), refreshPluginHome()]));
})();
