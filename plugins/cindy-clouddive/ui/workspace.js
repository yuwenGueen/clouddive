/* global fetch, document, window */
// CloudDive Cindy Plugin Workspace Console v0.6.0
(function () {
  const shared = window.CloudDiveUiShared || {};
  const PRESET_RESOLUTIONS = ['1920x1080', '1280x800', '1440x900', '1600x900', '1920x1200', '2560x1440'];
  const deriveScopeSlug = shared.deriveScopeSlug;
  const deriveSecretsFilePlaceholder = shared.deriveSecretsFilePlaceholder;

  const STRINGS = {
    'zh-CN': {
      title: 'CloudDive 云桌面',
      subtitle: '选平台 → 贴令牌 → 选仓开机',
      btn_init_toggle: '+ 接入 / 新建云桌面',
      btn_refresh: '刷新状态',
      btn_refreshing: '刷新中…',
      btn_close: '关闭',
      ph_url_go: '输入网址回车直开云端浏览器（如 github.com）',
      btn_url_go: '直达浏览',
      btn_url_going: '正在打开…',
      init_panel_title: '3 步配置云桌面',
      step1_title: '选择平台',
      badge_recommended: '推荐',
      backend_cnb_sub: '国内直连 · 免费算力',
      backend_gh_sub: '海外网络 · 免费额度',
      step2_title: '贴 1 个令牌（存一次，以后自动用）',
      btn_rotate_token: '更换令牌',
      btn_use_pat: '改用备用 PAT',
      btn_recheck: '重新检测',
      btn_cancel: '取消',
      inline_cnb_title: '连接 CNB 访问令牌',
      inline_cnb_hint: '最省心：资源范围选「全部」，下面授权范围每一行直接把最右边一列点满即可（点「?」看完整示意图）。仅写入 Cindy 加密保险库。',
      guide_help_aria: '查看 CNB 令牌权限勾选示例',
      guide_modal_title: 'CNB 令牌权限勾选参考',
      guide_modal_tip: 'CNB 权限项可能随时调整，最省心做法：到期时间选永久有效、资源范围选「全部」，下方每一行授权范围直接把最右边一列全点满即可（介意删除权限可跳过 *-delete 项）。',
      guide_zoom_hint_fit: '点击图片可切换放大查看完整细节',
      guide_zoom_hint_zoomed: '当前已放大查看（可滚动平移，点击还原适应宽度）',
      guide_zoom_in: '放大查看',
      guide_zoom_out: '适应宽度',
      guide_open_cnb: '前往 CNB 控制台创建 ↗',
      guide_img_alt: 'CNB 访问令牌权限勾选参考示意图',
      guide_cnb_owner_title: 'CNB 组织（Owner）获取指南',
      guide_cnb_owner_tip: 'CNB 仓库必须归属在免费组织名下：注册 CNB 后点左上角「+」新建免费组织，浏览器地址栏 cnb.cool/<组织名> 即为 Owner，回到插件点刷新即可自动拉出。',
      guide_cnb_owner_link: '前往 cnb.cool 创建组织 ↗',
      guide_gh_pat_title: 'GitHub Classic PAT 创建要点',
      guide_gh_pat_tip: '直达链接会自动预选 Classic Token 并勾选 repo 与 codespace；选好有效期后点底部 Generate token，立刻复制仅显示一次的 ghp_... 贴回插件。',
      guide_gh_pat_link: '前往 GitHub 创建 Classic PAT ↗',
      guide_vault_iso_title: '全局 Vault vs 局部独立 Vault',
      guide_vault_iso_tip: '像游戏建档一样：单账号保持关闭复用全局令牌最省心；多账号或团队隔离再开启独立 Vault，密钥分目录域绑定加密，绝不串号。',
      guide_secret_adopt_title: '已有私有仓安全续接对照',
      guide_secret_adopt_tip: '安全铁律：CLOUDDIVE_ARCHIVE_KEY 永不覆写！接入已有仓不会改写 .cnb.yml / devcontainer.json，历史加密存档绝对安全。',
      guide_hybrid_title: '半云模式 · 多任务策略 · 扫码交接',
      guide_hybrid_tip: '全局配置与模型 API Key 仅留本机，开机按需内存热注入云端；遇扫码自动展右侧栏，扫完一键交还 AI 继续。',
      cnb_zero_org_tip: '未检测到 CNB 组织：请先前往 cnb.cool 点左上角「+」新建免费组织，再点刷新。',
      link_cnb_create_org: '前往 cnb.cool 创建免费组织 ↗',
      create_ai_inherit_note: '默认继承插件全局 AI 模型配置（开机内存热注入，不写入云端仓库）。',
      sec_ai_override_adv: '可选：为该档案覆盖或关闭 AI 模型注入',
      f_ai_override_mode: '该档案 AI 模型策略',
      opt_ai_inherit: '继承插件全局 AI 模型（推荐）',
      opt_ai_disabled: '该档案不自动注入 AI 模型',
      opt_ai_iso_custom: '独立 Vault 专属模型与密钥（需开启上方独立 Vault）',
      f_ai_provider: '模型供应商',
      f_ai_model: '模型名称',
      f_ai_base_url: 'Base URL（可选）',
      f_ai_api_key: '独立域模型 API Key（仅加密存该独立 Vault）',
      f_ai_iso_key: '专属模型 API Key（仅存该独立 Vault）',
      confirm_iso_inherit_global: '确认授权该隔离档案跨域读取全局 default Vault 的 AI 模型密钥',
      ph_cnb_token: '粘贴 CNB_TOKEN',
      btn_connect_cnb: '保存并连接 CNB',
      link_cnb_token: '前往 CNB 创建令牌 ↗',
      inline_gh_title: '连接 GitHub 令牌 (PAT)',
      inline_gh_hint: '未登录本机 gh 时，贴一个含 repo、codespace 权限的 PAT 即可。',
      ph_gh_token: '粘贴 ghp_... 或 github_pat_...',
      btn_connect_gh: '保存并连接 GitHub',
      link_gh_token: '前往 GitHub 创建 PAT ↗',
      step3_title: '选已有仓或新建',
      btn_refresh_repos: '刷新我的仓库',
      mode_attach: '接入已有仓库',
      mode_create: '新建私有仓',
      btn_discover_iso: '用该独立令牌拉取仓库',
      f_secret_adoption: '密码接入方式',
      f_user_api_token: '粘贴原连接密码（CLOUDDIVE_API_TOKEN）',
      ph_user_api_token: '至少 16 位，仅存本机，不改原仓',
      btn_attach_submit: '一键安全接入',
      btn_attach_init_submit: '初始化模板并接入',
      btn_attaching: '正在接入…',
      f_backend: '云端后端',
      f_owner: '组织 / 用户名 (Owner)',
      btn_discover: '自动识别',
      f_repo_name: '私有仓名称',
      btn_repo_ts: '按时间生成',
      f_profile_id: '档案标识 (ID)',
      f_cpus: 'CPU 核数',
      f_resolution: '默认分辨率',
      vault_iso_summary: '高级选项：多账号隔离（通常不用管）',
      vault_iso_toggle: '启用多账号隔离',
      vault_iso_sub: '关闭 = 用默认账号；开启 = 单独存密钥，不串号',
      f_vault_scope: '局部 Vault 域名称',
      f_vault_provider: '独立 Vault 提供方',
      opt_vault_enc: '本地独立加密 Vault（AES-256-GCM，推荐）',
      opt_vault_http: '本地回环 HTTP Vault 服务（如自建/企业 Vault）',
      f_vault_token_cnb: '该隔离域专属 CNB_TOKEN',
      f_vault_token_gh: '该隔离域专属 GitHub PAT',
      ph_vault_token: '仅加密存入 vaults/<scope>/secrets.enc，不污染全局',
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
      btn_init_submit: '一键创建并初始化私有仓',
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
      empty_title: '打开你的第一台云桌面',
      empty_desc: '在上方选平台、贴令牌，再选已有仓或新建就能直接开机。',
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
      title: 'CloudDive Desktop',
      subtitle: 'Pick a platform → Paste token → Launch',
      btn_init_toggle: '+ Attach / New Desktop',
      btn_refresh: 'Refresh',
      btn_refreshing: 'Refreshing…',
      btn_close: 'Close',
      ph_url_go: 'Enter a URL to open in cloud browser (e.g. github.com)',
      btn_url_go: 'Open URL',
      btn_url_going: 'Opening…',
      init_panel_title: '3-Step Setup',
      step1_title: 'Choose Platform',
      badge_recommended: 'Recommended',
      backend_cnb_sub: 'Direct CN · Free compute',
      backend_gh_sub: 'Global · Free quota',
      step2_title: 'Connect Token (Saved Once)',
      btn_rotate_token: 'Change Token',
      btn_use_pat: 'Use Fallback PAT',
      btn_recheck: 'Recheck',
      btn_cancel: 'Cancel',
      inline_cnb_title: 'Connect CNB Access Token',
      inline_cnb_hint: 'Easiest setup: choose "All" resources and select the rightmost option on every permission row (click "?" for the visual guide). Saved only to Cindy encrypted vault.',
      guide_help_aria: 'View CNB token permission guide',
      guide_modal_title: 'CNB Token Permission Guide',
      guide_modal_tip: 'CNB permission items may change anytime. Easiest setup: set expiration to never expire, choose "All" resources, and select the rightmost option on every permission row below (skip *-delete rows if you prefer no delete scopes).',
      guide_zoom_hint_fit: 'Click the image to zoom in for full detail',
      guide_zoom_hint_zoomed: 'Zoomed in (scroll to pan, click to fit width)',
      guide_zoom_in: 'Zoom In',
      guide_zoom_out: 'Fit Width',
      guide_open_cnb: 'Open CNB Token Console ↗',
      guide_img_alt: 'CNB access token permission checklist reference screenshot',
      guide_cnb_owner_title: 'How to Get Your CNB Organization (Owner)',
      guide_cnb_owner_tip: 'CNB repos live under a free organization: click "+" at top-left on cnb.cool to create one; the URL cnb.cool/<org> is your Owner. Then click Refresh here.',
      guide_cnb_owner_link: 'Open cnb.cool to Create Org ↗',
      guide_gh_pat_title: 'GitHub Classic PAT Quick Guide',
      guide_gh_pat_tip: 'The direct link pre-selects Classic Token with repo + codespace scopes. Pick an expiration, click Generate token at the bottom, and copy ghp_... right back here.',
      guide_gh_pat_link: 'Open GitHub Classic PAT Console ↗',
      guide_vault_iso_title: 'Global Vault vs Isolated Local Vault',
      guide_vault_iso_tip: 'Single-account users should keep this off to reuse global tokens. Turn it on for separate work/personal accounts—secrets stay physically isolated with scope-bound AES-256-GCM.',
      guide_secret_adopt_title: 'Lossless Secret Adoption Safety Guide',
      guide_secret_adopt_tip: 'Hard guarantee: CLOUDDIVE_ARCHIVE_KEY is NEVER overwritten and existing .cnb.yml / devcontainer.json files stay untouched.',
      guide_hybrid_title: 'Hybrid Mode · Multi-Task Strategy · Login Handoff',
      guide_hybrid_tip: 'Global AI config & keys stay local and hot-inject into container RAM on wake. QR/CAPTCHA handoffs auto-open the sidebar and resume once you return control.',
      cnb_zero_org_tip: 'No CNB organization found: click "+" at top-left on cnb.cool to create a free org, then refresh.',
      link_cnb_create_org: 'Open cnb.cool to Create Free Org ↗',
      create_ai_inherit_note: 'Inherits global plugin AI model config by default (memory-only hot injection on boot; never written to cloud repos).',
      sec_ai_override_adv: 'Optional: Override or disable AI model injection for this profile',
      f_ai_override_mode: 'Profile AI Model Policy',
      opt_ai_inherit: 'Inherit global AI model (recommended)',
      opt_ai_disabled: 'Disable auto AI injection for this profile',
      opt_ai_iso_custom: 'Isolated Vault custom model & key (requires Isolated Vault)',
      f_ai_provider: 'Provider',
      f_ai_model: 'Model ID',
      f_ai_base_url: 'Base URL (optional)',
      f_ai_api_key: 'Isolated Scope Model API Key (encrypted in this scope only)',
      f_ai_iso_key: 'Dedicated API Key (stored only in isolated Vault)',
      confirm_iso_inherit_global: 'Confirm allowing this isolated profile to read the global default Vault AI key',
      ph_cnb_token: 'Paste CNB_TOKEN',
      btn_connect_cnb: 'Save & Connect CNB',
      link_cnb_token: 'Create CNB Token ↗',
      inline_gh_title: 'Connect GitHub PAT',
      inline_gh_hint: 'Paste a PAT with repo & codespace scopes if local gh is not signed in.',
      ph_gh_token: 'Paste ghp_... or github_pat_...',
      btn_connect_gh: 'Save & Connect GitHub',
      link_gh_token: 'Create GitHub PAT ↗',
      step3_title: 'Pick or Create Repo',
      btn_refresh_repos: 'Refresh Repos',
      mode_attach: 'Attach Existing',
      mode_create: 'Create New Private',
      btn_discover_iso: 'Fetch Repos w/ Token',
      f_secret_adoption: 'Password Setup',
      f_user_api_token: 'Paste existing gateway password (CLOUDDIVE_API_TOKEN)',
      ph_user_api_token: '16+ chars, saved locally only, remote untouched',
      btn_attach_submit: 'Attach Safely',
      btn_attach_init_submit: 'Initialize & Attach',
      btn_attaching: 'Attaching…',
      f_backend: 'Backend',
      f_owner: 'Owner / Org',
      btn_discover: 'Detect',
      f_repo_name: 'Private Repo Name',
      btn_repo_ts: 'Timestamp',
      f_profile_id: 'Profile ID',
      f_cpus: 'CPU Cores',
      f_resolution: 'Default Resolution',
      vault_iso_summary: 'Advanced: Multi-account isolation (optional)',
      vault_iso_toggle: 'Use a separate account / vault',
      vault_iso_sub: 'Off = reuse default token; On = keep keys separate',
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
      btn_init_submit: 'Create & Initialize Private Repo',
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
      empty_title: 'Launch Your First Cloud Desktop',
      empty_desc: 'Pick a platform, paste a token, then attach or create a repo above.',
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
  let wsWizardBackend = 'cnb';
  let wsBackendUserChosen = false;
  let wsWizardMode = 'create';
  let wsModeUserChosen = false;
  let wsRotatingToken = false;
  let wsSecretsStatus = {};
  const wsDiscoveryCache = { cnb: null, github: null };
  let wsDiscoveryLoading = false;
  let wsDiscoveryError = '';
  let wsSelectedAttachSlug = '';
  let wsSelectedInspect = null;
  let wsInspecting = false;
  const wsDiscoverGuard = shared.createRequestGuard();
  const wsInspectGuard = shared.createRequestGuard();
  let wsInitPanelAutoOpened = false;
  let state = { profiles: [], defaultProfileId: '', defaultBackend: 'cnb', loaded: false };

  function isZh() {
    return /^zh\b/i.test(locale);
  }

  function pack() {
    return isZh() ? STRINGS['zh-CN'] : STRINGS.en;
  }

  const wsGuideModal = shared.createGuideModalController({
    getPack: pack,
    isZh,
    anchorToTrigger: false,
  });

  function deriveUniqueProfileId(backend, slugOrLeaf) {
    return shared.deriveRepoProfileId(
      backend,
      slugOrLeaf,
      (Array.isArray(state.profiles) ? state.profiles : []).map((x) => x.id),
    );
  }

  function isCredReady(backend) {
    if (backend === 'github') {
      return Boolean(wsSecretsStatus.github_token?.hostAvailable || wsSecretsStatus.github_token?.saved);
    }
    return Boolean(wsSecretsStatus.cnb_token?.saved && wsSecretsStatus.cnb_git_token?.saved);
  }

  function applyI18n() {
    const p = pack();
    document.documentElement.lang = isZh() ? 'zh-CN' : 'en';
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      const k = el.getAttribute('data-i18n');
      if (typeof p[k] === 'string') el.textContent = p[k];
    });
    document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
      const k = el.getAttribute('data-i18n-placeholder');
      if (typeof p[k] === 'string') el.setAttribute('placeholder', p[k]);
    });
    document.querySelectorAll('[data-open-cnb-guide]').forEach((btn) => {
      btn.setAttribute('aria-label', p.guide_help_aria);
      btn.setAttribute('title', p.guide_help_aria);
    });
    const closeGuideBtn = document.getElementById('btn-close-cnb-guide');
    if (closeGuideBtn) {
      closeGuideBtn.setAttribute('aria-label', p.btn_close);
      closeGuideBtn.setAttribute('title', p.btn_close);
    }
    const guideImg = document.getElementById('cnb-guide-img');
    if (guideImg) guideImg.setAttribute('alt', p.guide_img_alt);
    wsGuideModal.refreshLocale();
    renderUrlBar();
    renderGrid();
    syncWsInitFormUi();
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

  async function ensureInitSecretsReady({ apiTokenOnly = false } = {}) {
    return shared.ensureInitSecretsReady({ apiTokenOnly, isZh: isZh() });
  }

  async function saveGlobalGatewayToken(tok) {
    const clean = String(tok || '').trim();
    if (clean.length < 16) return false;
    const res = await shared.saveSecretPair('clouddive_api_token', 'gateway_sync_token', clean, { isZh: isZh() });
    if (!res.ok) throw new Error(res.error || 'Failed to save gateway token pair');
    return true;
  }

  async function refreshWsSecrets() {
    const next = await shared.fetchSecretsStatus();
    if (!next) return;
    wsSecretsStatus = next;
    syncWsInitFormUi();
  }

  const rpcClient = shared.createRpcClient({
    prefix: 'ws',
    isZh,
    onBroadcast(data) {
      if (wsBootLogCtrl?.handleBroadcast(data)) return;
      if (data.type === 'locale-changed' && data.context) {
        locale = data.context.uiLocale || data.context.locale || locale;
        applyI18n();
        wsBootLogCtrl?.render();
        return;
      }
      if (data.type === 'settings-changed') {
        void Promise.all([refreshWsSecrets(), refreshStatuses()]);
      }
    },
  });
  const rpcCall = rpcClient.rpcCall;
  const wsBootLogCtrl = shared.createBootLogController({
    containerId: 'ws-boot-log-box',
    isZh,
    getActiveProfileId: () => document.getElementById('ws-url-profile')?.value || state.defaultProfileId || '',
    rpcCall,
  });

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
        opt.textContent = isZh() ? '尚未配置档案' : 'No profiles';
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
      addPill(isZh() ? `运行中: ${runningCount}` : `Running: ${runningCount}`, runningCount > 0 ? 'cd-pill-ok' : '');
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
        defaultBackend: res?.defaultBackend === 'github' ? 'github' : 'cnb',
        loaded: true,
      };
      if (!wsBackendUserChosen) {
        wsWizardBackend = state.defaultBackend;
        const hiddenEl = document.getElementById('ws-init-backend');
        if (hiddenEl) hiddenEl.value = wsWizardBackend;
      }
      // Auto-open 3-step onboarding when 0 profiles exist
      if (state.profiles.length === 0 && !wsInitPanelAutoOpened) {
        wsInitPanelAutoOpened = true;
        const initPanel = document.getElementById('ws-init-panel');
        if (initPanel) {
          initPanel.hidden = false;
          syncWsInitFormUi();
          if (isCredReady(wsWizardBackend) && !wsDiscoveryCache[wsWizardBackend]) {
            void wsDiscoverAccountRepos({ backend: wsWizardBackend });
          }
        }
      }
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
    const isMob = Boolean(typeof window !== 'undefined' && window.cindyMobile);
    if (res && res.previewOpened === false && res.viewerUrl) {
      showBanner(p.banner_host_not_ready(url), 'warn', { viewerUrl: res.viewerUrl });
      return;
    }
    const opts = isMob && res?.viewerUrl ? { viewerUrl: res.viewerUrl } : undefined;
    if (url) showBanner(p.banner_browsed(id, url), 'ok', opts);
    else showBanner(p.banner_opened(id), 'ok', opts);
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

  async function runWsQuickUp(extraParams = {}, triggerBtn = null) {
    const zh = isZh();
    const backend = extraParams.backend || (wsBackendUserChosen ? wsWizardBackend : (state.defaultBackend || wsWizardBackend || 'cnb'));
    const prevText = triggerBtn ? triggerBtn.textContent : '';
    if (triggerBtn) {
      triggerBtn.disabled = true;
      triggerBtn.textContent = zh ? '正在智能启动…' : 'Launching…';
    }
    try {
      const res = await rpcCall(
        'ui/up',
        { backend, autoBootstrap: true, openViewer: true, ...extraParams },
        240000,
      );
      if (res?.secretsStatus === 'pending_manual_sync' || res?.needsManualSecrets) {
        showBanner(res.message || (zh ? '已建仓并保存档案，请补齐远端 Secrets 后再启动。' : 'Repo created; complete remote Secrets setup before booting.'), 'warn');
        const linksEl = document.getElementById('global-banner-links');
        if (linksEl && res.secretsUrl) {
          const a = document.createElement('a');
          a.className = 'cd-link-btn';
          a.href = res.secretsUrl;
          a.textContent = zh ? '前往配置 GitHub Codespaces Secrets ↗' : 'Open GitHub Secrets ↗';
          linksEl.appendChild(a);
        }
      } else {
        handlePreviewFeedback(res, res?.profile || res?.repo || 'CloudDive');
      }
      await refreshStatuses();
    } catch (err) {
      const code = err?.code || '';
      const details = err?.details || {};
      const msg = err instanceof Error ? err.message : String(err);
      showBanner(msg, code === 'MULTIPLE_EXISTING_REPOS' || code === 'CNB_OWNER_REQUIRED' ? 'warn' : 'err');
      const linksEl = document.getElementById('global-banner-links');
      if (linksEl) {
        const addActionBtn = (label, params) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'cd-btn cd-btn-secondary cd-btn-sm';
          b.textContent = label;
          b.addEventListener('click', () => void runWsQuickUp(params, b));
          linksEl.appendChild(b);
        };
        if (code === 'MULTIPLE_EXISTING_REPOS' && Array.isArray(details.candidates)) {
          for (const c of details.candidates.slice(0, 8)) {
            addActionBtn(`${c.slug}${c.branch ? ` (${c.branch})` : ''}`, { backend, repo: c.slug, branch: c.branch });
          }
          addActionBtn(zh ? '新建独立私仓' : 'Create New Private Repo', { backend, createNew: true });
        } else if (code === 'CNB_OWNER_REQUIRED' && Array.isArray(details.owners)) {
          for (const org of details.owners.slice(0, 8)) {
            addActionBtn(org, { backend: 'cnb', owner: org, createNew: true });
          }
        } else if (code === 'EXISTING_REPO_DISCOVERY_AMBIGUOUS') {
          addActionBtn(zh ? '新建独立私仓' : 'Create New Private Repo', { backend, createNew: true });
        } else {
          const panel = document.getElementById('ws-init-panel');
          if (panel) {
            panel.hidden = false;
            syncWsInitFormUi();
          }
        }
      }
    } finally {
      if (triggerBtn) {
        triggerBtn.disabled = false;
        triggerBtn.textContent = prevText;
      }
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

      const btnQuickUp = document.createElement('button');
      btnQuickUp.type = 'button';
      btnQuickUp.id = 'btn-ws-quick-up';
      btnQuickUp.className = 'cd-btn cd-btn-primary';
      btnQuickUp.textContent = isZh() ? '一键启动云桌面' : 'One-Click Launch Desktop';
      btnQuickUp.addEventListener('click', () => {
        void runWsQuickUp({}, btnQuickUp);
      });
      acts.appendChild(btnQuickUp);

      const btnInit = document.createElement('button');
      btnInit.type = 'button';
      btnInit.className = 'cd-btn cd-btn-ghost';
      btnInit.textContent = p.btn_init_toggle;
      btnInit.addEventListener('click', () => {
        const panel = document.getElementById('ws-init-panel');
        if (panel) {
          panel.hidden = false;
          syncWsInitFormUi();
        }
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
          if (res?.restartRequired) showBanner(p.banner_spec_restart(item.id, nextCpus), 'warn');
          else showBanner(p.banner_spec_updated(item.id, nextCpus), 'ok');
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
            const res = await rpcCall('ui/open_viewer', { profile: item.id }, 210000);
            handlePreviewFeedback(res, item.id);
            if (res?.startedNew) await refresh();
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
              const res = await rpcCall(
                'ui/restart_with_spec',
                { profile: item.id, ...(ws?.sn ? { sn: ws.sn } : {}), openViewer: true },
                240000,
              );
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
            await rpcCall('ui/save', { profile: item.id, ...(ws?.sn ? { sn: ws.sn } : {}) }, 180000);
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
            const downRes = await rpcCall('ui/down', { profile: item.id, ...(ws?.sn ? { sn: ws.sn } : {}) }, 180000);
            if (downRes && downRes.ok === false) {
              showBanner(downRes.error || (isZh() ? '关机销毁未完全成功' : 'Shutdown/destroy failed'), 'err');
              await refreshStatuses();
              return;
            }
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

  // -------------------------------------------------------------------------
  // 3-Step Onboarding Panel Logic
  // -------------------------------------------------------------------------

  function setWsBackend(nextBackend, { triggerDiscover = true, user = true } = {}) {
    if (user) wsBackendUserChosen = true;
    wsWizardBackend = nextBackend === 'github' ? 'github' : 'cnb';
    wsRotatingToken = false;
    wsModeUserChosen = false;
    wsSelectedAttachSlug = '';
    wsSelectedInspect = null;
    resetWsAttachSelectionUi();
    wsDiscoveryError = '';
    const hiddenEl = document.getElementById('ws-init-backend');
    if (hiddenEl) hiddenEl.value = wsWizardBackend;
    syncWsInitFormUi();
    if (triggerDiscover && !document.getElementById('ws-init-vault-isolated')?.checked && isCredReady(wsWizardBackend)) {
      void wsDiscoverAccountRepos({ backend: wsWizardBackend });
    }
  }

  function setWsMode(nextMode, { user = false } = {}) {
    if (user) wsModeUserChosen = true;
    wsWizardMode = nextMode === 'attach' ? 'attach' : 'create';
    const tabA = document.getElementById('ws-mode-attach');
    const tabC = document.getElementById('ws-mode-create');
    const paneA = document.getElementById('ws-attach-pane');
    const paneC = document.getElementById('ws-init-form');
    if (tabA) {
      tabA.classList.toggle('is-active', wsWizardMode === 'attach');
      tabA.setAttribute('aria-selected', wsWizardMode === 'attach' ? 'true' : 'false');
    }
    if (tabC) {
      tabC.classList.toggle('is-active', wsWizardMode === 'create');
      tabC.setAttribute('aria-selected', wsWizardMode === 'create' ? 'true' : 'false');
    }
    if (paneA) paneA.hidden = wsWizardMode !== 'attach';
    if (paneC) paneC.hidden = wsWizardMode !== 'create';
    if (wsWizardMode === 'create') applyWsTimestampRepoName();
    if (!wsScopeManuallyEdited) {
      const activePid =
        wsWizardMode === 'attach'
          ? String(document.getElementById('ws-attach-profile-id')?.value || '').trim()
          : String(document.getElementById('ws-init-profile')?.value || '').trim();
      const scEl = document.getElementById('ws-init-vault-scope');
      if (scEl) scEl.value = deriveScopeSlug(activePid || 'cindy-desktop');
    }
  }

  function syncWsAttachAiOverrideUi() {
    const isIso = Boolean(document.getElementById('ws-init-vault-isolated')?.checked);
    shared.syncIsolatedAiPolicyControl({
      isIso,
      modeEl: document.getElementById('ws-attach-ai-override-mode'),
      customBox: document.getElementById('ws-attach-ai-override-custom'),
      confirmWrap: document.getElementById('ws-attach-allow-global-inherit-wrap'),
      confirmCheckbox: document.getElementById('ws-attach-allow-global-inherit'),
    });
  }

  let wsLastAttachUiState = null;

  function resetWsAttachSelectionUi() {
    wsLastAttachUiState = null;
    const modeSel = document.getElementById('ws-attach-adoption-mode');
    if (modeSel) {
      modeSel.textContent = '';
      modeSel.value = '';
    }
    const tokEl = document.getElementById('ws-attach-user-token');
    if (tokEl) tokEl.value = '';
    const tokWrap = document.getElementById('ws-attach-user-tok-wrap');
    if (tokWrap) tokWrap.hidden = true;
    shared.renderAttachExtraBox(document.getElementById('ws-attach-secret-link-box'), null);
  }

  function renderWsAttachConfirm() {
    const form = document.getElementById('ws-attach-form');
    if (!form) return;
    const cached = wsDiscoveryCache[wsWizardBackend];
    const repo = (cached?.repos || []).find((r) => r.slug === wsSelectedAttachSlug);
    if (!repo || repo.alreadyBoundProfileId) {
      form.hidden = true;
      shared.renderAttachExtraBox(document.getElementById('ws-attach-secret-link-box'), null);
      return;
    }
    form.hidden = false;
    const p = pack();
    const isIso = Boolean(document.getElementById('ws-init-vault-isolated')?.checked);
    const slugEl = document.getElementById('ws-attach-slug');
    if (slugEl) slugEl.textContent = repo.slug;

    const adoptWrap = document.getElementById('ws-attach-adopt-wrap');
    const modeSel = document.getElementById('ws-attach-adoption-mode');
    const tokWrap = document.getElementById('ws-attach-user-tok-wrap');
    const hintEl = document.getElementById('ws-attach-hint');
    const linkBox = document.getElementById('ws-attach-secret-link-box');
    const submitBtn = document.getElementById('ws-attach-submit');
    syncWsAttachAiOverrideUi();

    const effInspect = wsSelectedInspect && wsSelectedInspect.repo === repo.slug ? wsSelectedInspect : null;
    const effProbeState = effInspect?.probeState || repo.probeState || (repo.isCloudDive ? 'confirmed_clouddive' : 'unprobed');

    if (wsInspecting || effProbeState === 'unprobed') {
      if (adoptWrap) adoptWrap.hidden = true;
      if (tokWrap) tokWrap.hidden = true;
      shared.renderAttachExtraBox(linkBox, null);
      if (hintEl) hintEl.textContent = isZh() ? '正在检查仓库配置与密码状态…' : 'Checking repository template & password status…';
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = isZh() ? '正在探测…' : 'Probing…';
      }
      return;
    }

    if (effProbeState === 'probe_failed') {
      if (adoptWrap) adoptWrap.hidden = true;
      if (tokWrap) tokWrap.hidden = true;
      shared.renderAttachExtraBox(linkBox, null);
      const errMsg = effInspect?.probeError || repo.probeError || '';
      if (hintEl) {
        hintEl.textContent = isZh()
          ? `检查仓库配置失败${errMsg ? `（${errMsg}）` : ''}：为防误改原仓已暂停接入，请重新点击该仓库重试。`
          : `Template probe failed${errMsg ? ` (${errMsg})` : ''}: attach blocked to prevent overwriting an existing repo. Click the repo to re-probe.`;
      }
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = isZh() ? '探测失败 · 禁止盲接' : 'Probe Failed';
      }
      return;
    }

    if (submitBtn) submitBtn.disabled = false;

    if (effProbeState === 'confirmed_empty') {
      if (adoptWrap) adoptWrap.hidden = true;
      if (tokWrap) tokWrap.hidden = true;
      shared.renderAttachExtraBox(linkBox, null);
      const br = effInspect?.branch || repo.branch || '';
      if (hintEl) {
        hintEl.textContent = isZh()
          ? `该私有仓${br ? `（分支 ${br}）` : ''}暂未配置 CloudDive，继续接入会写入启动配置；如需全新隔离环境可切到「新建私有仓」。`
          : `This private repo${br ? ` (branch ${br})` : ''} has no CloudDive config yet. Continuing will write startup files, or switch to "Create New Private" for a fresh repo.`;
      }
      if (submitBtn) submitBtn.textContent = p.btn_attach_init_submit;
      return;
    }

    if (adoptWrap) adoptWrap.hidden = false;
    if (submitBtn) submitBtn.textContent = p.btn_attach_submit;
    if (!modeSel) return;

    const uiState = shared.deriveAttachSecretUiState(effInspect, {
      backend: wsWizardBackend,
      isIso,
      localGatewayTokenPresent: Boolean(wsSecretsStatus.clouddive_api_token?.saved),
      zh: isZh(),
    });
    wsLastAttachUiState = uiState;

    const prev = modeSel.value;
    modeSel.textContent = '';
    for (const [v, lbl] of uiState.options) {
      const o = document.createElement('option');
      o.value = v;
      o.textContent = lbl;
      modeSel.appendChild(o);
    }
    modeSel.value = prev && uiState.options.some(([v]) => v === prev) ? prev : uiState.defaultMode;
    if (tokWrap) tokWrap.hidden = modeSel.value !== 'user-supplied-token';
    if (hintEl) {
      hintEl.textContent = uiState.statusText;
    }
    shared.renderAttachExtraBox(linkBox, uiState, {
      onSwitchToCreate: () => setWsMode('create', { user: true }),
    });
  }

  function syncWsInitFormUi() {
    const p = pack();
    const b = wsWizardBackend;
    const isIso = Boolean(document.getElementById('ws-init-vault-isolated')?.checked);
    const vMode = document.getElementById('ws-init-vault-mode')?.value === 'local-http' ? 'local-http' : 'file-encrypted';
    const ready = isCredReady(b);
    const ghCli = Boolean(wsSecretsStatus.github_token?.hostAvailable);

    const pickCnb = document.getElementById('ws-pick-cnb');
    const pickGh = document.getElementById('ws-pick-github');
    if (pickCnb) {
      pickCnb.classList.toggle('is-selected', b === 'cnb');
      pickCnb.setAttribute('aria-checked', b === 'cnb' ? 'true' : 'false');
    }
    if (pickGh) {
      pickGh.classList.toggle('is-selected', b === 'github');
      pickGh.setAttribute('aria-checked', b === 'github' ? 'true' : 'false');
    }

    const s2Num = document.getElementById('ws-step2-num');
    const connStrip = document.getElementById('ws-step2-connected');
    const connText = document.getElementById('ws-step2-connected-text');
    const rotBtn = document.getElementById('ws-btn-rotate-tok');
    const cnbBox = document.getElementById('ws-cnb-token-box');
    const ghBox = document.getElementById('ws-gh-token-box');
    const cancelCnb = document.getElementById('ws-btn-cancel-cnb');
    const cancelGh = document.getElementById('ws-btn-cancel-gh');

    if (s2Num) s2Num.className = `cd-step-num ${isIso ? 'is-done' : ready ? 'is-ok' : ''}`;
    if (isIso) {
      if (connStrip) connStrip.hidden = true;
      if (cnbBox) cnbBox.hidden = true;
      if (ghBox) ghBox.hidden = true;
    } else if (ready && !wsRotatingToken) {
      const cached = wsDiscoveryCache[b];
      const login = cached?.account?.login || '';
      const orgN = Array.isArray(cached?.owners) ? cached.owners.length : 0;
      const orgSummary = cached?.ownersUnknown
        ? (isZh() ? ' · 组织列表暂不可用' : ' · orgs unavailable')
        : ` · ${orgN}${isZh() ? ' 个组织' : ' orgs'}`;
      if (connStrip) connStrip.hidden = false;
      if (connText) {
        if (b === 'cnb') connText.textContent = isZh() ? `已连接 CNB${login ? `（@${login}${orgSummary}）` : ''} · 以后新建默认复用` : `Connected CNB${login ? ` (@${login}${orgSummary})` : ''} · Reused by default`;
        else if (ghCli) connText.textContent = isZh() ? `已通过本机 gh 连接 GitHub${login ? `（@${login}）` : ''} · 默认复用` : `Connected GitHub via gh${login ? ` (@${login})` : ''} · Reused`;
        else connText.textContent = isZh() ? `已连接 GitHub${login ? `（@${login} · PAT）` : '（PAT）'} · 以后新建默认复用` : `Connected GitHub${login ? ` (@${login} · PAT)` : ' (PAT)'} · Reused`;
      }
      if (rotBtn) rotBtn.textContent = b === 'github' && ghCli ? p.btn_use_pat : p.btn_rotate_token;
      if (cnbBox) cnbBox.hidden = true;
      if (ghBox) ghBox.hidden = true;
    } else {
      if (connStrip) connStrip.hidden = true;
      if (cnbBox) cnbBox.hidden = b !== 'cnb';
      if (ghBox) ghBox.hidden = b !== 'github';
      if (cancelCnb) cancelCnb.hidden = !ready;
      if (cancelGh) cancelGh.hidden = !ready;
    }

    const isoBox = document.getElementById('ws-init-vault-config');
    if (isoBox) isoBox.hidden = !isIso;
    const tokWrap = document.getElementById('ws-init-vault-token-wrap');
    const tokLabel = document.getElementById('ws-init-vault-token-label');
    const isoGuideBtn = document.getElementById('ws-btn-cnb-guide-iso');
    const epWrap = document.getElementById('ws-init-vault-endpoint-wrap');
    const envWrap = document.getElementById('ws-init-vault-token-env-wrap');
    if (tokWrap) tokWrap.hidden = vMode !== 'file-encrypted';
    if (epWrap) epWrap.hidden = vMode !== 'local-http';
    if (envWrap) envWrap.hidden = vMode !== 'local-http';
    if (tokLabel) tokLabel.textContent = b === 'github' ? p.f_vault_token_gh : p.f_vault_token_cnb;
    if (isoGuideBtn) {
      isoGuideBtn.hidden = false;
      isoGuideBtn.dataset.openGuide = b === 'github' ? 'github-pat' : 'cnb-token';
    }
    const ownerGuideBtn = document.getElementById('ws-btn-cnb-owner-guide');
    if (ownerGuideBtn) ownerGuideBtn.hidden = b !== 'cnb';

    shared.syncIsolatedAiPolicyControl({
      isIso,
      modeEl: document.getElementById('ws-init-ai-override-mode'),
      customBox: document.getElementById('ws-init-ai-override-custom'),
      confirmWrap: document.getElementById('ws-init-allow-global-inherit-wrap'),
      confirmCheckbox: document.getElementById('ws-init-allow-global-inherit'),
    });

    const profVal =
      wsWizardMode === 'attach'
        ? String(document.getElementById('ws-attach-profile-id')?.value || '').trim()
        : String(document.getElementById('ws-init-profile')?.value || '').trim();
    const scEl = document.getElementById('ws-init-vault-scope');
    if (scEl && !wsScopeManuallyEdited) scEl.value = deriveScopeSlug(profVal || 'cindy-desktop');
    const cnbAdv = document.getElementById('ws-init-cnb-secrets-details');
    if (cnbAdv) cnbAdv.hidden = b !== 'cnb';
    const sfEl = document.getElementById('ws-init-secrets-file');
    if (sfEl) sfEl.placeholder = deriveSecretsFilePlaceholder(String(document.getElementById('ws-init-profile')?.value || '').trim() || 'cindy-desktop');
    syncWsAttachAiOverrideUi();

    // Step 3 discovery status, owner select & attach list
    const cached = wsDiscoveryCache[b];
    const repos = Array.isArray(cached?.repos) ? cached.repos : [];
    const owners = Array.isArray(cached?.owners) ? cached.owners : [];
    const bar = document.getElementById('ws-discover-bar');
    const countBadge = document.getElementById('ws-attach-count');
    const s3Num = document.getElementById('ws-step3-num');
    if (s3Num) s3Num.className = `cd-step-num ${repos.length > 0 ? 'is-done' : ''}`;
    if (countBadge) {
      countBadge.hidden = repos.length === 0;
      countBadge.textContent = String(repos.length);
    }
    if (bar) {
      if (wsDiscoveryLoading) {
        bar.hidden = false;
        bar.className = 'cd-discover-bar';
        bar.textContent = isZh() ? '正在拉取组织与私有仓库…' : 'Loading organizations & private repos…';
      } else if (wsDiscoveryError) {
        bar.hidden = false;
        bar.className = 'cd-discover-bar is-err';
        bar.textContent = wsDiscoveryError;
      } else if (cached) {
        const unboundCd = repos.filter((r) => r.isCloudDive && !r.alreadyBoundProfileId).length;
        bar.hidden = false;
        bar.className = `cd-discover-bar ${unboundCd > 0 ? 'is-ok' : ''}`;
        bar.textContent = isZh()
          ? `已发现 ${repos.length} 个私有仓${unboundCd > 0 ? `（含 ${unboundCd} 个未绑定 CloudDive 仓，已置顶）` : ''}`
          : `Found ${repos.length} private repo(s)${unboundCd > 0 ? ` (${unboundCd} unbound CloudDive repo(s) pinned)` : ''}`;
      } else {
        bar.hidden = true;
      }
    }

    const ownerSel = document.getElementById('ws-init-owner-select');
    const ownerManual = document.getElementById('ws-init-owner-manual-wrap');
    const ownerInp = document.getElementById('ws-init-owner');
    const wsZeroOrgBanner = document.getElementById('ws-cnb-zero-org-banner');
    if (wsZeroOrgBanner) {
      wsZeroOrgBanner.hidden = !(
        b === 'cnb' &&
        !wsDiscoveryLoading &&
        !wsDiscoveryError &&
        Boolean(cached) &&
        cached.ownersUnknown !== true &&
        owners.length === 0
      );
    }
    if (ownerSel && ownerManual && ownerInp) {
      if (owners.length > 0) {
        const prevO = String(ownerInp.value || '').trim();
        ownerSel.textContent = '';
        for (const o of owners) {
          const opt = document.createElement('option');
          opt.value = o;
          opt.textContent = o;
          ownerSel.appendChild(opt);
        }
        const cust = document.createElement('option');
        cust.value = '__custom__';
        cust.textContent = isZh() ? '手动输入其他组织…' : 'Enter another org…';
        ownerSel.appendChild(cust);
        ownerSel.hidden = false;
        if (prevO && owners.includes(prevO)) {
          ownerSel.value = prevO;
          ownerManual.hidden = true;
        } else if (!prevO) {
          ownerSel.value = owners[0];
          ownerInp.value = owners[0];
          ownerManual.hidden = true;
        } else {
          ownerSel.value = '__custom__';
          ownerManual.hidden = false;
        }
      } else {
        ownerSel.hidden = true;
        ownerManual.hidden = false;
      }
    }

    const repoListEl = document.getElementById('ws-attach-repo-list');
    if (repoListEl) {
      repoListEl.textContent = '';
      for (const r of repos) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `cd-repo-item ${wsSelectedAttachSlug === r.slug ? 'is-selected' : ''}`;
        const top = document.createElement('div');
        top.className = 'cd-inline-row-between';
        top.style.width = '100%';
        const slugEl = document.createElement('strong');
        slugEl.textContent = r.slug;
        top.appendChild(slugEl);
        const pState = r.probeState || (r.isCloudDive ? 'confirmed_clouddive' : 'unprobed');
        const pill = document.createElement('span');
        pill.className = `cd-pill ${
          r.alreadyBoundProfileId
            ? 'cd-pill-ok'
            : pState === 'confirmed_clouddive'
              ? 'cd-pill-brand'
              : pState === 'probe_failed'
                ? 'cd-pill-warn'
                : ''
        }`;
        pill.textContent = r.alreadyBoundProfileId
          ? isZh() ? `已绑定 · ${r.alreadyBoundProfileId}` : `Bound · ${r.alreadyBoundProfileId}`
          : pState === 'confirmed_clouddive'
            ? 'CloudDive'
            : pState === 'confirmed_empty'
              ? isZh() ? '空私有仓' : 'Empty Private'
              : pState === 'probe_failed'
                ? isZh() ? '探测失败' : 'Probe Failed'
                : isZh() ? '点击探测' : 'Click to Probe';
        top.appendChild(pill);
        btn.appendChild(top);
        const sub = document.createElement('div');
        sub.className = 'cd-check-sub';
        if (pState === 'confirmed_clouddive' && r.detected) {
          sub.textContent = [r.detected.cpus ? `${r.detected.cpus}c` : '', r.detected.resolution || '', r.detected.secretsFile || ''].filter(Boolean).join(' · ');
        } else {
          sub.textContent = r.description || (r.branch ? `${isZh() ? '分支' : 'branch'} ${r.branch}` : '');
        }
        if (sub.textContent) btn.appendChild(sub);
        btn.addEventListener('click', () => {
          wsSelectedAttachSlug = r.slug;
          wsSelectedInspect = null;
          resetWsAttachSelectionUi();
          const pidEl = document.getElementById('ws-attach-profile-id');
          if (pidEl) pidEl.value = deriveUniqueProfileId(b, r.slug || r.name);
          syncWsInitFormUi();
          if (!r.alreadyBoundProfileId) void wsInspectSelectedRepo(r);
        });
        repoListEl.appendChild(btn);
      }
    }

    setWsMode(wsWizardMode);
    renderWsAttachConfirm();
  }

  async function wsInspectSelectedRepo(repo) {
    const token = wsInspectGuard.next();
    wsInspecting = true;
    renderWsAttachConfirm();
    try {
      const isIso = Boolean(document.getElementById('ws-init-vault-isolated')?.checked);
      const isoTok = isIso ? String(document.getElementById('ws-init-vault-token')?.value || '').trim() : '';
      const confirmedBranch =
        (repo.probeState === 'confirmed_clouddive' || repo.probeState === 'confirmed_empty') && repo.branch
          ? repo.branch
          : '';
      const res = await rpcCall(
        'ui/inspect_existing_repo',
        {
          backend: wsWizardBackend,
          repo: repo.slug,
          ...(confirmedBranch ? { branch: confirmedBranch } : {}),
          ...(repo.probeState === 'confirmed_clouddive' && repo.detected?.secretsRepo ? { secretsRepo: repo.detected.secretsRepo } : {}),
          ...(repo.probeState === 'confirmed_clouddive' && repo.detected?.secretsFile ? { secretsFile: repo.detected.secretsFile } : {}),
          ...(isoTok ? { ephemeralToken: isoTok } : {}),
        },
        35000,
      );
      if (!wsInspectGuard.isCurrent(token)) return;
      wsSelectedInspect = res;
      if (res) {
        if (res.branch) repo.branch = res.branch;
        repo.probeState = res.probeState || (res.isCloudDive ? 'confirmed_clouddive' : 'confirmed_empty');
        repo.isCloudDive = repo.probeState === 'confirmed_clouddive';
        repo.probeError = res.probeError || '';
        repo.detected = repo.probeState === 'confirmed_clouddive' ? (res.detected || null) : null;
      }
    } catch (err) {
      if (!wsInspectGuard.isCurrent(token)) return;
      repo.probeState = 'probe_failed';
      repo.probeError = err instanceof Error ? err.message : String(err);
      wsSelectedInspect = { ok: false, repo: repo.slug, probeState: 'probe_failed', probeError: repo.probeError };
    } finally {
      if (wsInspectGuard.isCurrent(token)) {
        wsInspecting = false;
        syncWsInitFormUi();
      }
    }
  }

  async function wsDiscoverAccountRepos({ backend = wsWizardBackend, ephemeralToken = '' } = {}) {
    const token = wsDiscoverGuard.next();
    wsDiscoveryLoading = true;
    wsDiscoveryError = '';
    syncWsInitFormUi();
    try {
      const res = await rpcCall('ui/discover_account_repos', { backend, ...(ephemeralToken ? { ephemeralToken } : {}) }, 35000);
      if (!wsDiscoverGuard.isCurrent(token)) return;
      wsDiscoveryCache[backend] = res;
      const firstCd = (res?.repos || []).find((r) => r.isCloudDive && !r.alreadyBoundProfileId);
      if (!wsModeUserChosen) wsWizardMode = firstCd ? 'attach' : 'create';
      if (firstCd && !wsSelectedAttachSlug) {
        wsSelectedAttachSlug = firstCd.slug;
        const pidEl = document.getElementById('ws-attach-profile-id');
        if (pidEl) pidEl.value = deriveUniqueProfileId(backend, firstCd.slug || firstCd.name);
        void wsInspectSelectedRepo(firstCd);
      }
    } catch (err) {
      if (!wsDiscoverGuard.isCurrent(token)) return;
      wsDiscoveryError = err instanceof Error ? err.message : String(err);
    } finally {
      if (wsDiscoverGuard.isCurrent(token)) {
        wsDiscoveryLoading = false;
        syncWsInitFormUi();
      }
    }
  }

  // Bind 3-step onboarding events
  document.getElementById('ws-pick-cnb')?.addEventListener('click', () => setWsBackend('cnb'));
  document.getElementById('ws-pick-github')?.addEventListener('click', () => setWsBackend('github'));
  document.getElementById('ws-btn-rotate-tok')?.addEventListener('click', () => {
    wsRotatingToken = true;
    syncWsInitFormUi();
  });
  document.getElementById('ws-btn-cancel-cnb')?.addEventListener('click', () => { wsRotatingToken = false; syncWsInitFormUi(); });
  document.getElementById('ws-btn-cancel-gh')?.addEventListener('click', () => { wsRotatingToken = false; syncWsInitFormUi(); });
  document.getElementById('ws-btn-recheck-tok')?.addEventListener('click', async () => {
    await refreshWsSecrets();
    if (isCredReady(wsWizardBackend)) await wsDiscoverAccountRepos({ backend: wsWizardBackend });
  });

  document.getElementById('ws-btn-save-cnb')?.addEventListener('click', async () => {
    const inp = document.getElementById('ws-cnb-token-input');
    const val = String(inp?.value || '').trim();
    if (!val) return;
    const pairRes = await shared.saveSecretPair('cnb_token', 'cnb_git_token', val, { isZh: isZh() });
    if (!pairRes.ok) {
      showBanner(pairRes.error || 'Failed to save CNB token pair', 'err');
      await refreshWsSecrets();
      return;
    }
    if (inp) inp.value = '';
    wsRotatingToken = false;
    wsDiscoveryCache.cnb = null;
    await refreshWsSecrets();
    await wsDiscoverAccountRepos({ backend: 'cnb' });
  });

  document.getElementById('ws-btn-save-gh')?.addEventListener('click', async () => {
    const inp = document.getElementById('ws-gh-token-input');
    const val = String(inp?.value || '').trim();
    if (!val) return;
    const pairRes = await shared.saveSecretPair('github_token', 'github_sync_pat', val, { isZh: isZh() });
    if (!pairRes.ok) {
      showBanner(pairRes.error || 'Failed to save GitHub PAT pair', 'err');
      await refreshWsSecrets();
      return;
    }
    if (inp) inp.value = '';
    wsRotatingToken = false;
    wsDiscoveryCache.github = null;
    await refreshWsSecrets();
    await wsDiscoverAccountRepos({ backend: 'github' });
  });

  document.getElementById('ws-init-vault-isolated')?.addEventListener('change', () => {
    wsDiscoveryCache[wsWizardBackend] = null;
    wsSelectedAttachSlug = '';
    syncWsInitFormUi();
    if (!document.getElementById('ws-init-vault-isolated')?.checked && isCredReady(wsWizardBackend)) {
      void wsDiscoverAccountRepos({ backend: wsWizardBackend });
    }
  });
  document.getElementById('ws-init-vault-mode')?.addEventListener('change', syncWsInitFormUi);
  let wsRepoNameUserEdited = false;
  let wsProfileIdUserEdited = false;

  function applyWsTimestampRepoName({ force = false } = {}) {
    if (!force && wsRepoNameUserEdited) return;
    const repoEl = document.getElementById('ws-init-repo');
    const profEl = document.getElementById('ws-init-profile');
    const name = shared.generateTimestampRepoName();
    if (repoEl) repoEl.value = name;
    if (profEl && !wsProfileIdUserEdited) profEl.value = name;
    syncWsInitFormUi();
  }

  document.getElementById('ws-btn-init-repo-ts')?.addEventListener('click', () => {
    wsRepoNameUserEdited = false;
    applyWsTimestampRepoName({ force: true });
  });
  document.getElementById('ws-init-repo')?.addEventListener('input', () => {
    wsRepoNameUserEdited = true;
    const raw = String(document.getElementById('ws-init-repo')?.value || '').trim();
    const profEl = document.getElementById('ws-init-profile');
    if (profEl && !wsProfileIdUserEdited && raw) profEl.value = shared.deriveScopeSlug(raw);
    syncWsInitFormUi();
  });
  document.getElementById('ws-init-profile')?.addEventListener('input', () => {
    wsProfileIdUserEdited = true;
    syncWsInitFormUi();
  });
  document.getElementById('ws-url-profile')?.addEventListener('change', () => {
    void wsBootLogCtrl.syncFromBackend();
  });
  document.getElementById('ws-attach-profile-id')?.addEventListener('input', syncWsInitFormUi);
  document.getElementById('ws-attach-ai-override-mode')?.addEventListener('change', syncWsAttachAiOverrideUi);
  document.getElementById('ws-init-vault-scope')?.addEventListener('input', () => { wsScopeManuallyEdited = true; });
  document.getElementById('ws-btn-attach-manual-lookup')?.addEventListener('click', async () => {
    const inp = document.getElementById('ws-attach-manual-repo-input');
    const slug = String(inp?.value || '').trim().replace(/^\/+|\/+$/g, '');
    if (!slug || !slug.includes('/')) {
      showBanner(isZh() ? '请输入完整仓库路径（如 owner/repo 或 team/sub/repo）。' : 'Enter a full repo slug such as owner/repo or team/sub/repo.', 'warn');
      return;
    }
    if (!wsDiscoveryCache[wsWizardBackend]) {
      wsDiscoveryCache[wsWizardBackend] = { backend: wsWizardBackend, owners: [], repos: [] };
    }
    const repos = wsDiscoveryCache[wsWizardBackend].repos || (wsDiscoveryCache[wsWizardBackend].repos = []);
    let entry = repos.find((r) => r.slug === slug);
    if (!entry) {
      const parts = slug.split('/');
      entry = {
        slug,
        name: parts[parts.length - 1],
        owner: parts.slice(0, -1).join('/'),
        branch: '',
        isCloudDive: false,
        probeState: 'unprobed',
        alreadyBoundProfileId: '',
      };
      repos.unshift(entry);
    }
    wsSelectedAttachSlug = slug;
    wsSelectedInspect = null;
    resetWsAttachSelectionUi();
    const pidEl = document.getElementById('ws-attach-profile-id');
    if (pidEl) pidEl.value = deriveUniqueProfileId(wsWizardBackend, entry.slug || entry.name);
    setWsMode('attach', { user: true });
    syncWsInitFormUi();
    await wsInspectSelectedRepo(entry);
  });
  document.getElementById('ws-btn-discover-iso')?.addEventListener('click', () => {
    const tok = String(document.getElementById('ws-init-vault-token')?.value || '').trim();
    if (!tok) { showBanner(pack().msg_need_iso_token, 'warn'); return; }
    void wsDiscoverAccountRepos({ backend: wsWizardBackend, ephemeralToken: tok });
  });
  document.getElementById('ws-btn-discover-repos')?.addEventListener('click', () => {
    const isIso = Boolean(document.getElementById('ws-init-vault-isolated')?.checked);
    const tok = isIso ? String(document.getElementById('ws-init-vault-token')?.value || '').trim() : '';
    if (isIso && !tok) { showBanner(pack().msg_need_iso_token, 'warn'); return; }
    void wsDiscoverAccountRepos({ backend: wsWizardBackend, ephemeralToken: tok });
  });
  document.getElementById('ws-mode-attach')?.addEventListener('click', () => setWsMode('attach', { user: true }));
  document.getElementById('ws-mode-create')?.addEventListener('click', () => setWsMode('create', { user: true }));
  document.getElementById('ws-attach-adoption-mode')?.addEventListener('change', () => {
    const val = document.getElementById('ws-attach-adoption-mode')?.value || '';
    const tokWrap = document.getElementById('ws-attach-user-tok-wrap');
    if (tokWrap) tokWrap.hidden = val !== 'user-supplied-token';
    const hintEl = document.getElementById('ws-attach-hint');
    if (hintEl && wsLastAttachUiState?.hintsByMode?.[val]) {
      hintEl.textContent = wsLastAttachUiState.hintsByMode[val];
    }
  });
  document.getElementById('ws-init-owner-select')?.addEventListener('change', (ev) => {
    const v = String(ev.target.value || '');
    const mWrap = document.getElementById('ws-init-owner-manual-wrap');
    const inp = document.getElementById('ws-init-owner');
    if (v === '__custom__') {
      if (mWrap) mWrap.hidden = false;
      if (inp) { inp.value = ''; inp.focus(); }
    } else {
      if (mWrap) mWrap.hidden = true;
      if (inp) inp.value = v;
    }
  });

  document.getElementById('ws-attach-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const cached = wsDiscoveryCache[wsWizardBackend];
    const repo = (cached?.repos || []).find((r) => r.slug === wsSelectedAttachSlug);
    if (!repo || repo.alreadyBoundProfileId) return;
    const p = pack();
    const profileId = String(document.getElementById('ws-attach-profile-id')?.value || '').trim();
    if (!profileId) return;
    const isIso = Boolean(document.getElementById('ws-init-vault-isolated')?.checked);
    const vaultProviderMode = document.getElementById('ws-init-vault-mode')?.value === 'local-http' ? 'local-http' : 'file-encrypted';
    const vaultScope = isIso ? String(document.getElementById('ws-init-vault-scope')?.value || '').trim() || deriveScopeSlug(profileId) : '';
    const tokEl = document.getElementById('ws-init-vault-token');
    const vaultPlatformToken = isIso && vaultProviderMode === 'file-encrypted' ? String(tokEl?.value || '').trim() : '';
    const vaultEndpoint = isIso && vaultProviderMode === 'local-http' ? String(document.getElementById('ws-init-vault-endpoint')?.value || '').trim() : '';
    const vaultTokenEnv = isIso && vaultProviderMode === 'local-http' ? String(document.getElementById('ws-init-vault-token-env')?.value || '').trim() : '';
    const effProbeState =
      wsSelectedInspect && wsSelectedInspect.repo === repo.slug && wsSelectedInspect.probeState
        ? wsSelectedInspect.probeState
        : repo.probeState || (repo.isCloudDive ? 'confirmed_clouddive' : 'unprobed');
    if (effProbeState !== 'confirmed_clouddive' && effProbeState !== 'confirmed_empty') {
      showBanner(isZh() ? '请等待仓库模板探测确认后再接入，严禁把探测失败当作空仓初始化。' : 'Wait for template probe confirmation before attaching.', 'warn');
      return;
    }
    const isConfirmedCd = effProbeState === 'confirmed_clouddive';
    const adoptionMode = isConfirmedCd ? String(document.getElementById('ws-attach-adoption-mode')?.value || 'auto') : 'auto';
    const userTokEl = document.getElementById('ws-attach-user-token');
    const userApiToken = adoptionMode === 'user-supplied-token' ? String(userTokEl?.value || '').trim() : '';
    if (isConfirmedCd && adoptionMode === 'user-supplied-token' && userApiToken.length < 16) {
      showBanner(isZh() ? '请填入至少 16 位 CLOUDDIVE_API_TOKEN' : 'Enter >=16 char CLOUDDIVE_API_TOKEN', 'warn');
      userTokEl?.focus();
      return;
    }
    const aiOvMode = String(document.getElementById('ws-attach-ai-override-mode')?.value || (isIso ? 'disabled' : 'inherit-global'));
    const attachAiOverride = shared.buildProfileAiOverride({
      isIso,
      mode: aiOvMode,
      allowGlobalInheritConfirmed: Boolean(document.getElementById('ws-attach-allow-global-inherit')?.checked),
      provider: String(document.getElementById('ws-attach-ai-provider')?.value || 'qwen'),
      model: String(document.getElementById('ws-attach-ai-model')?.value || '').trim(),
      baseUrl: String(document.getElementById('ws-attach-ai-base-url')?.value || '').trim(),
    });
    const attachAiApiKey = isIso && aiOvMode === 'isolated-custom' ? String(document.getElementById('ws-attach-ai-api-key')?.value || '').trim() : '';

    const btn = document.getElementById('ws-attach-submit');
    if (btn) { btn.disabled = true; btn.textContent = p.btn_attaching; }
    try {
      // NEVER overwrite global /secrets/clouddive_api_token BEFORE ui/attach_existing_repo validates and succeeds!
      if (!isConfirmedCd && !isIso) await ensureInitSecretsReady({ apiTokenOnly: true });
      else if (isConfirmedCd && adoptionMode === 'sync-api-token-only' && !isIso) {
        await ensureInitSecretsReady({ apiTokenOnly: true });
      }
      const res = await rpcCall(
        'ui/attach_existing_repo',
        {
          backend: wsWizardBackend,
          repo: repo.slug,
          ...(repo.branch ? { branch: repo.branch } : {}),
          profileId,
          setDefault: true,
          aiOverride: attachAiOverride,
          ...(attachAiApiKey ? { aiOverrideApiKey: attachAiApiKey } : {}),
          ...(isConfirmedCd
            ? {
                secretAdoptionMode: adoptionMode,
                ...(repo.detected?.secretsRepo ? { secretsRepo: repo.detected.secretsRepo } : {}),
                ...(repo.detected?.secretsFile ? { secretsFile: repo.detected.secretsFile } : {}),
                ...(isIso && userApiToken ? { userApiToken } : {}),
              }
            : { confirmInitEmpty: true, cpus: 4, resolution: '1920x1080' }),
          ...(isIso
            ? {
                vaultMode: 'isolated',
                vaultScope,
                vaultProviderMode,
                ...(vaultPlatformToken ? { vaultPlatformToken } : {}),
                ...(vaultEndpoint ? { vaultEndpoint, vaultTokenEnv } : {}),
              }
            : {}),
        },
        90000,
      );
      const tokRes = await shared.finalizeAttachManualToken(res, {
        isConfirmedCd,
        adoptionMode,
        isIso,
        userApiToken,
        saveTokenFn: (tok) => saveGlobalGatewayToken(tok),
        isZh: isZh(),
      });
      if (tokRes.wroteGlobalToken) await refreshWsSecrets();
      if (userTokEl) userTokEl.value = '';
      if (tokEl) tokEl.value = '';
      const aiKeyEl = document.getElementById('ws-attach-ai-api-key');
      if (aiKeyEl) aiKeyEl.value = '';
      const panel = document.getElementById('ws-init-panel');
      if (panel) panel.hidden = true;
      if (res?.needsManualSecrets) {
        showBanner(
          isZh()
            ? `已建档（${res.profileId}），但本机缺少 gh CLI 或密钥同步失败，密钥待手动同步/未验证：${res.secretsUrl || ''}`
            : `Profile (${res.profileId}) created, but secrets require manual sync (unverified): ${res.secretsUrl || ''}`,
          'warn',
        );
      } else {
        showBanner(
          isZh()
            ? `✓ 已安全接入 ${res.backend.toUpperCase()} 私有仓 ${res.repo}（档案 ${res.profileId}${res.vaultMode === 'isolated' ? ` · 独立 Vault: ${res.vaultScope}` : ''}）`
            : `✓ Safely attached ${res.backend.toUpperCase()} private repo ${res.repo} (profile ${res.profileId}${res.vaultMode === 'isolated' ? ` · Isolated Vault: ${res.vaultScope}` : ''})`,
          'ok',
        );
      }
      await refreshStatuses();
    } catch (err) {
      showBanner(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = p.btn_attach_submit; }
    }
  });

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
      if (!panel.hidden) {
        syncWsInitFormUi();
        if (!document.getElementById('ws-init-vault-isolated')?.checked && isCredReady(wsWizardBackend) && !wsDiscoveryCache[wsWizardBackend]) {
          void wsDiscoverAccountRepos({ backend: wsWizardBackend });
        }
      }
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
    const isIso = Boolean(document.getElementById('ws-init-vault-isolated')?.checked);
    const tok = isIso ? String(document.getElementById('ws-init-vault-token')?.value || '').trim() : '';
    if (isIso && !tok) { showBanner(pack().msg_need_iso_token, 'warn'); return; }
    await wsDiscoverAccountRepos({ backend: wsWizardBackend, ephemeralToken: tok });
  });

  const wsInitForm = document.getElementById('ws-init-form');
  const wsInitSubmit = document.getElementById('ws-init-submit');
  if (wsInitForm && wsInitSubmit) {
    wsInitForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const p = pack();
      const backend = wsWizardBackend;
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
        const aiOvMode = String(document.getElementById('ws-init-ai-override-mode')?.value || (isIso ? 'disabled' : 'inherit-global'));
        const aiOverride = shared.buildProfileAiOverride({
          isIso,
          mode: aiOvMode,
          allowGlobalInheritConfirmed: Boolean(document.getElementById('ws-init-allow-global-inherit')?.checked),
          provider: String(document.getElementById('ws-init-ai-provider')?.value || 'qwen'),
          model: String(document.getElementById('ws-init-ai-model')?.value || '').trim(),
          baseUrl: String(document.getElementById('ws-init-ai-base-url')?.value || '').trim(),
        });
        const aiOverrideApiKey =
          isIso && aiOvMode === 'isolated-custom' ? String(document.getElementById('ws-init-ai-api-key')?.value || '').trim() : '';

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
            aiOverride,
            ...(aiOverrideApiKey ? { aiOverrideApiKey } : {}),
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
        const wsAiKeyEl = document.getElementById('ws-init-ai-api-key');
        if (wsAiKeyEl) wsAiKeyEl.value = '';
        const isoBox = document.getElementById('ws-init-vault-isolated');
        if (isoBox) isoBox.checked = false;
        wsScopeManuallyEdited = false;
        wsRepoNameUserEdited = false;
        wsProfileIdUserEdited = false;
        applyWsTimestampRepoName({ force: true });
        const panel = document.getElementById('ws-init-panel');
        if (panel) panel.hidden = true;
        showBanner(
          isZh()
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

  document.getElementById('ws-init-ai-override-mode')?.addEventListener('change', syncWsInitFormUi);

  // Universal Visual Guide Lightbox Modal via shared.js (includes collapsed CNB least-privilege scopes)
  wsGuideModal.bindDomEvents();

  applyWsTimestampRepoName();
  syncWsInitFormUi();
  void initLocale().then(() => Promise.all([refreshWsSecrets(), refreshStatuses()])).then(() => wsBootLogCtrl.syncFromBackend());
})();
