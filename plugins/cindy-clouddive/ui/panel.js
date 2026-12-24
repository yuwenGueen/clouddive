/* global BroadcastChannel, fetch, crypto, document, window */
(function () {
  const CHANNEL_NAME = 'clouddive-plugin-v1';
  const PRESET_RESOLUTIONS = ['1920x1080', '1280x800', '1440x900', '1600x900', '1920x1200', '2560x1440'];
  const bc = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;
  const pendingRpc = new Map();

  const STRINGS = {
    'zh-CN': {
      loading_name: '正在连接…',
      loading_status: '同步状态中…',
      unconfigured_name: 'CloudDive 云桌面',
      status_unconfigured: '待初始化',
      status_sleeping: '已休眠',
      status_error: '查询异常',
      status_running_fmt: (res, cpus) => `运行中 · ${res.replace('x', '×')} · ${cpus}核`,
      pill_restore_warn: '恢复异常',
      vault_badge_global: '全局 Vault',
      vault_badge_isolated: (s) => `独立 Vault · ${s}`,
      btn_set_default: '设为默认',
      restart_strip_text: 'CNB 新规格已写入，重启后生效',
      btn_restart_spec: '按新规格重启',
      btn_restarting: '重启中…',
      btn_init_now: '立即初始化',
      btn_check_creds: '检查凭证状态',
      btn_checking: '检查中…',
      btn_wake: '唤醒并打开',
      btn_waking: '唤醒中…',
      btn_doctor: '运行体检',
      btn_open_remote: '打开远程画面',
      btn_opening: '正在打开…',
      btn_down: '存档关机',
      btn_downing: '关机中…',
      preview_ready_title: '云桌面已就绪',
      preview_host_not_ready: (url) =>
        `当前在插件页暂无台前任务可挂载右侧栏${url ? `（已打开 ${url}）` : ''}。可切到任意对话点击底栏右侧「CloudDive」在侧栏查看，或直接点击下方一次性安全预览入口。`,
      preview_link_label: '打开一次性安全预览入口 ↗',
      tab_workbench: '工作台',
      tab_create: '新建',
      tab_prefs: '偏好',
      sec_url_bar: '远程浏览器网址直达',
      url_bar_hint: '休眠时自动唤醒',
      ph_url: '输入网址回车直达（如 github.com）',
      ph_url_empty: '请先在「新建」页初始化私有运行仓',
      btn_go: '直达',
      btn_going: '打开中…',
      sec_resolution: '快捷分辨率',
      res_hint_live: '运行中无重启热切',
      res_hint_next: '下次唤醒自动对齐',
      res_hint_empty: '初始化后可用',
      sec_actions: '常用操作',
      act_save: '立即加密存档',
      act_save_sub: '推送当前桌面快照',
      act_saving: '存档中…',
      act_archives: '存档快照历史',
      act_archives_sub: '展开查看远端快照',
      act_doctor: '运行体检',
      act_doctor_sub: '检查凭证与实例',
      act_sync: '同步配置刷新',
      act_sync_sub: '重载档案与状态',
      archives_title: '远端加密快照',
      archives_header: (id, tag) => `${id} · 加密快照（${tag}）`,
      archives_empty: '当前 Release 中暂无加密存档文件。',
      archives_loading: '正在读取快照列表…',
      doctor_title: '体检报告',
      doctor_ok: '体检通过',
      doctor_fail: '体检发现待处理项',
      iso_vault_readonly_hint: '该档案建档时已绑定独立 Vault 域，只读展示归属；更新令牌仅覆盖该域，绝不影响全局或其他档案。',
      ph_iso_token_update: '输入新令牌覆盖该隔离域',
      btn_update_token: '更新令牌',
      btn_updating: '更新中…',
      sec_cred_status: '双后端凭证就绪态',
      btn_recheck: '重新检测',
      cred_cnb_ok: 'CNB 令牌 ✓',
      cred_cnb_missing: 'CNB 令牌 ✗',
      cred_gh_ok: 'GitHub gh/PAT ✓',
      cred_gh_missing: 'GitHub gh/PAT ✗',
      inline_cnb_title: '原地保存 CNB 访问令牌（免跳设置页）',
      inline_cnb_hint: '仅写入 Cindy 加密保险库（自动同步 Git 建仓绑定），绝不写入 /kv 或日志。',
      inline_cnb_git_hint: '已检测到旧版 CNB 令牌，在此再保存一次即可启用零 CLI Git 建仓绑定。',
      ph_cnb_token: '粘贴 CNB_TOKEN 后点保存',
      btn_save: '保存',
      btn_saving_secret: '保存中…',
      link_cnb_token: '前往 CNB 控制台创建 ↗',
      link_gh_token: '前往 GitHub 创建 Classic PAT ↗',
      cred_tip_gh_missing: '未检测到本机 gh 登录或备用 PAT：可点插件卡片上的设置按钮进入完整设置页配置 GitHub 凭证（如用国内直连，切回 CNB 即可原地填令牌建档）。',
      cred_tip_isolated_active: '已开启「局部独立 Vault」：下方填写的专属令牌将直接加密存入独立目录，不会借用或覆盖全局保险库。',
      sec_init_form: '零 CLI 一键建仓',
      init_form_hint: '自动生成并同步密钥',
      f_backend: '云端后端',
      opt_backend_cnb: 'CNB（国内直连）',
      opt_backend_gh: 'GitHub Codespaces（海外）',
      opt_cpu_2: '2 核',
      opt_cpu_4: '4 核',
      opt_cpu_8: '8 核',
      opt_cpu_16: '16 核',
      f_owner: '组织 / 用户名 (Owner)',
      btn_discover: '自动识别',
      btn_discovering: '识别中…',
      f_repo: '私有仓名称',
      f_profile: '档案 ID',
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
      sec_cnb_secrets_adv: '可选：自定义 CNB 密钥仓与独立密钥文件名',
      f_secrets_repo: 'CNB 私有密钥仓',
      f_secrets_file: 'CNB 独立密钥文件名',
      btn_init_submit: '一键创建并初始化私有仓',
      btn_init_running: '建仓并同步密钥中…',
      sec_prefs: '核心动态偏好',
      pref_backend: '默认后端',
      pref_resolution: '默认分辨率',
      pref_cpus: '默认 CPU 核数',
      pref_viewer_mode: '画面打开方式',
      opt_sidebar: '右侧栏内嵌',
      opt_card: '仅对话卡片',
      pref_strategy: '多任务策略',
      opt_strat_default: '默认档案',
      opt_strat_workdir: '按目录匹配',
      opt_strat_session: '按会话匹配',
      pref_handoff: '登录交接自动展栏',
      pref_handoff_sub: '扫码或验证码时自动展开右侧栏',
      pref_overlay: 'AI 光标标注',
      pref_overlay_sub: '操控桌面时显示滑行光标并实时同步',
      sec_plugin_home: '独立插件目录与 Vault',
      home_dir_label: '目录',
      home_vault_label: '默认 Vault',
      btn_init_home: '一键初始化目录',
      btn_init_home_busy: '初始化中…',
      btn_check_vault: '检查 Vault',
      pill_checking: '检测中…',
      pill_home_ready: '已就绪',
      pill_home_uninit: '待初始化',
      pill_home_err: '读取失败',
      pill_vault_state_fmt: (prov, healthy) => `${prov} · ${healthy ? '健康' : '异常'}`,
      pill_vault_err_only: '检测异常',
      scope_default_tag: '全局默认域',
      scope_iso_tag: '局部独立域',
      scope_update_btn: '更新令牌',
      toast_saved: '已保存并同步',
      toast_spec_restart: '已保存（重启生效）',
      msg_cnb_saved: '✓ CNB 访问令牌已存入 Cindy 加密保险库，现在可直接点下方「自动识别」并一键建档。',
      msg_cnb_save_err: '保存 CNB 访问令牌失败，请重试或通过插件卡片上的设置按钮进入完整设置页保存。',
      msg_iso_token_updated: (scope, key) => `✓ 已更新局部独立 Vault「${scope}」中的 ${key}（未影响全局与其他档案）。`,
      msg_opened: (id) => `已在 Cindy 右侧栏展开 ${id} 实时画面。`,
      msg_browsed: (id, url) => `已在 ${id} 打开 ${url} 并展开右侧栏。`,
      msg_resized_live: (id, r) => `${id} 已无重启热切至 ${r.replace('x', '×')}。`,
      msg_resized_saved: (id, r) => `${id} 分辨率已设为 ${r.replace('x', '×')}，下次唤醒自动对齐。`,
      msg_saved: (id) => `${id} 加密存档完成。`,
      msg_down: (id) => `${id} 已安全存档并关机。`,
      msg_restarted: (id) => `${id} 已按新规格重启就绪。`,
      msg_synced: '配置与云桌面状态已同步刷新。',
      msg_default_set: (id) => `已将「${id}」设为默认档案。`,
      msg_home_inited: (p) => `独立插件目录已初始化（0700/0600）：${p}`,
      msg_vault_checked: (prov, mode, healthy) => `Vault 状态：${prov} (${mode}) · ${healthy ? '健康' : '异常'}`,
      msg_init_done: (b, repo, id, isoScope) =>
        `✓ 已初始化 ${b.toUpperCase()} 私有仓 ${repo}（档案 ${id}${isoScope ? ` · 独立 Vault: ${isoScope}` : ''}），现在可直接点上方「唤醒并打开」。`,
      msg_discovered: (owners) => `已识别可用 Owner：${owners.join(', ')}`,
      msg_discover_iso_hint: '已开启局部独立 Vault：请直接填写目标 Owner（或先建档后再自动识别该隔离域）。',
      msg_need_iso_token: '开启本地独立加密 Vault 时，请填写该隔离域专属平台令牌（绝不借用全局保险库）。',
      msg_need_iso_endpoint: '选择本地回环 HTTP Vault 时，请填写回环服务地址（如 http://127.0.0.1:8200）。',
      refresh_title: '刷新状态',
      add_profile_title: '新建云桌面档案',
      empty_sub_hint: '零 CLI 2 步开机 · 选 CNB 或 GitHub 建档',
    },
    en: {
      loading_name: 'Connecting…',
      loading_status: 'Syncing state…',
      unconfigured_name: 'CloudDive Desktop',
      status_unconfigured: 'Not Initialized',
      status_sleeping: 'Sleeping',
      status_error: 'Check Error',
      status_running_fmt: (res, cpus) => `Running · ${res.replace('x', '×')} · ${cpus}c`,
      pill_restore_warn: 'Restore Failed',
      vault_badge_global: 'Global Vault',
      vault_badge_isolated: (s) => `Isolated Vault · ${s}`,
      btn_set_default: 'Set Default',
      restart_strip_text: 'New CNB spec saved; restart to apply',
      btn_restart_spec: 'Restart w/ Spec',
      btn_restarting: 'Restarting…',
      btn_init_now: 'Initialize Now',
      btn_check_creds: 'Check Credentials',
      btn_checking: 'Checking…',
      btn_wake: 'Wake & Open',
      btn_waking: 'Waking…',
      btn_doctor: 'Run Doctor',
      btn_open_remote: 'Open Remote View',
      btn_opening: 'Opening…',
      btn_down: 'Save & Shut Down',
      btn_downing: 'Shutting down…',
      preview_ready_title: 'Cloud Desktop Ready',
      preview_host_not_ready: (url) =>
        `No foreground task is active on the Plugins page to mount the sidebar${url ? ` (opened ${url})` : ''}. Switch to any task and click CloudDive in the status bar, or open the one-time signed preview link below.`,
      preview_link_label: 'Open One-Time Safe Preview ↗',
      tab_workbench: 'Workbench',
      tab_create: 'New',
      tab_prefs: 'Prefs',
      sec_url_bar: 'Remote Browser Direct URL',
      url_bar_hint: 'Auto-wakes if sleeping',
      ph_url: 'Enter URL & press Enter (e.g. github.com)',
      ph_url_empty: 'Initialize a private runner in New tab first',
      btn_go: 'Go',
      btn_going: 'Opening…',
      sec_resolution: 'Quick Resolution',
      res_hint_live: 'Live Xtigervnc hot-resize',
      res_hint_next: 'Applied on next wake',
      res_hint_empty: 'Available after setup',
      sec_actions: 'Quick Actions',
      act_save: 'Save Snapshot',
      act_save_sub: 'Encrypt & upload state',
      act_saving: 'Saving…',
      act_archives: 'Archive History',
      act_archives_sub: 'Inspect cloud snapshots',
      act_doctor: 'Run Doctor',
      act_doctor_sub: 'Check creds & desktop',
      act_sync: 'Sync & Refresh',
      act_sync_sub: 'Reload config & status',
      archives_title: 'Encrypted Snapshots',
      archives_header: (id, tag) => `${id} · Snapshots (${tag})`,
      archives_empty: 'No encrypted archives found in this release yet.',
      archives_loading: 'Loading snapshots…',
      doctor_title: 'Doctor Report',
      doctor_ok: 'All Checks Passed',
      doctor_fail: 'Action Needed',
      iso_vault_readonly_hint: 'Bound to an isolated Vault scope on creation (read-only). Updating a token overwrites only this scope.',
      ph_iso_token_update: 'Enter new token for this isolated scope',
      btn_update_token: 'Update Token',
      btn_updating: 'Updating…',
      sec_cred_status: 'Backend Credentials',
      btn_recheck: 'Recheck',
      cred_cnb_ok: 'CNB Token ✓',
      cred_cnb_missing: 'CNB Token ✗',
      cred_gh_ok: 'GitHub gh/PAT ✓',
      cred_gh_missing: 'GitHub gh/PAT ✗',
      inline_cnb_title: 'Save CNB Token In-Place',
      inline_cnb_hint: 'Write-only to Cindy Vault (mirrors Git sync binding). Never written to /kv or logs.',
      inline_cnb_git_hint: 'Legacy CNB token detected; save once here to enable zero-CLI Git bootstrap.',
      ph_cnb_token: 'Paste CNB_TOKEN and click Save',
      btn_save: 'Save',
      btn_saving_secret: 'Saving…',
      link_cnb_token: 'Create CNB Token ↗',
      link_gh_token: 'Create GitHub Classic PAT ↗',
      cred_tip_gh_missing: 'No local gh CLI login or fallback PAT detected: click the Settings button on the plugin card to configure GitHub credentials, or switch to CNB.',
      cred_tip_isolated_active: 'Isolated local Vault enabled: the scoped token below is encrypted into its own vault directory without touching the global Vault.',
      sec_init_form: 'Zero-CLI Private Repo Init',
      init_form_hint: 'Auto-generates & syncs keys',
      f_backend: 'Backend',
      opt_backend_cnb: 'CNB (Direct CN)',
      opt_backend_gh: 'GitHub Codespaces',
      opt_cpu_2: '2 cores',
      opt_cpu_4: '4 cores',
      opt_cpu_8: '8 cores',
      opt_cpu_16: '16 cores',
      f_owner: 'Owner / Org',
      btn_discover: 'Detect',
      btn_discovering: 'Detecting…',
      f_repo: 'Private Repo Name',
      f_profile: 'Profile ID',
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
      sec_cnb_secrets_adv: 'Optional: Custom CNB Secrets Repo & Filename',
      f_secrets_repo: 'CNB Private Secrets Repo',
      f_secrets_file: 'CNB Secrets Filename',
      btn_init_submit: 'Create & Initialize Private Repo',
      btn_init_running: 'Provisioning & syncing…',
      sec_prefs: 'Dynamic Preferences',
      pref_backend: 'Default Backend',
      pref_resolution: 'Default Resolution',
      pref_cpus: 'Default CPUs',
      pref_viewer_mode: 'Viewer Mode',
      opt_sidebar: 'Cindy Sidebar',
      opt_card: 'Chat Card Only',
      pref_strategy: 'Task Strategy',
      opt_strat_default: 'Default Profile',
      opt_strat_workdir: 'By Project Dir',
      opt_strat_session: 'By Session',
      pref_handoff: 'Auto-Open on Login Handoff',
      pref_handoff_sub: 'Expand sidebar for QR / CAPTCHA handoff',
      pref_overlay: 'AI Cursor Overlay',
      pref_overlay_sub: 'Show Skydive cursor and sync live',
      sec_plugin_home: 'Plugin Directory & Vault',
      home_dir_label: 'Dir',
      home_vault_label: 'Default Vault',
      btn_init_home: 'Init Directory',
      btn_init_home_busy: 'Initializing…',
      btn_check_vault: 'Check Vault',
      pill_checking: 'Checking…',
      pill_home_ready: 'Ready',
      pill_home_uninit: 'Not Initialized',
      pill_home_err: 'Read Error',
      pill_vault_state_fmt: (prov, healthy) => `${prov} · ${healthy ? 'Healthy' : 'Issue'}`,
      pill_vault_err_only: 'Check Error',
      scope_default_tag: 'Global Default',
      scope_iso_tag: 'Isolated Scope',
      scope_update_btn: 'Update Token',
      toast_saved: 'Saved & synced',
      toast_spec_restart: 'Saved (restart needed)',
      msg_cnb_saved: '✓ CNB Token saved to Cindy encrypted vault. Click Detect and initialize below.',
      msg_cnb_save_err: 'Failed to save CNB Token. Retry or click the Settings button on the plugin card.',
      msg_iso_token_updated: (scope, key) => `✓ Updated ${key} inside isolated Vault '${scope}' (global & other scopes untouched).`,
      msg_opened: (id) => `Opened ${id} live view in Cindy sidebar.`,
      msg_browsed: (id, url) => `Opened ${url} on ${id} in Cindy sidebar.`,
      msg_resized_live: (id, r) => `${id} live-resized to ${r.replace('x', '×')}.`,
      msg_resized_saved: (id, r) => `Saved ${r.replace('x', '×')} for ${id}; applied on next wake.`,
      msg_saved: (id) => `Encrypted snapshot saved for ${id}.`,
      msg_down: (id) => `${id} saved and shut down cleanly.`,
      msg_restarted: (id) => `${id} restarted with new spec.`,
      msg_synced: 'Config and cloud desktop status refreshed.',
      msg_default_set: (id) => `Set '${id}' as default profile.`,
      msg_home_inited: (p) => `Plugin directory initialized (0700/0600): ${p}`,
      msg_vault_checked: (prov, mode, healthy) => `Vault: ${prov} (${mode}) · ${healthy ? 'healthy' : 'issue'}`,
      msg_init_done: (b, repo, id, isoScope) =>
        `✓ Initialized ${b.toUpperCase()} private repo ${repo} (profile ${id}${isoScope ? ` · Isolated Vault: ${isoScope}` : ''}). Click "Wake & Open" above to launch.`,
      msg_discovered: (owners) => `Detected owner(s): ${owners.join(', ')}`,
      msg_discover_iso_hint: 'Isolated Vault is enabled: enter your target Owner directly (or detect after creating the scope).',
      msg_need_iso_token: 'Please enter the dedicated platform token for this isolated encrypted Vault (global Vault is never borrowed).',
      msg_need_iso_endpoint: 'Please enter a loopback HTTP Vault endpoint (e.g. http://127.0.0.1:8200).',
      refresh_title: 'Refresh Status',
      add_profile_title: 'New Cloud Desktop Profile',
      empty_sub_hint: 'Zero-CLI 2-step setup · Pick CNB or GitHub to create',
    },
  };

  let locale = 'zh-CN';
  let activeTab = 'workbench';
  let selectedProfileId = '';
  let liveLoaded = false;
  let refreshInFlight = false;
  let pendingPrefWrites = 0;
  let toastTimer = null;
  let scrollTimer = null;
  let vaultScopeManuallyEdited = false;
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
  let liveProfilesById = new Map();
  let secretsStatus = {};
  let pluginHomeInfo = null;
  let pluginHomeStatus = 'loading'; // 'loading' | 'ready' | 'error'
  let pluginHomeError = '';
  let archivesOpen = false;

  function pack() {
    return /^zh\b/i.test(locale) ? STRINGS['zh-CN'] : STRINGS.en;
  }

  function isZh() {
    return /^zh\b/i.test(locale);
  }

  function $(id) {
    return document.getElementById(id);
  }

  function formatBytes(n) {
    const num = Number(n) || 0;
    if (num >= 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(1)} MiB`;
    if (num >= 1024) return `${(num / 1024).toFixed(1)} KiB`;
    return `${num} B`;
  }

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
        await fetch('/secrets/clouddive_api_token', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ value: tok }),
        });
        await fetch('/secrets/gateway_sync_token', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ value: tok }),
        });
      }
      if (!map.archive_key?.saved) {
        const ak = generateStrongToken(24);
        await fetch('/secrets/archive_key', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ value: ak }),
        });
      }
    } catch {}
  }

  // Cindy §5 Communication: idempotent /wake before BroadcastChannel RPC with ack-aware retry
  async function rpcCall(method, params, timeoutMs) {
    if (!bc) throw new Error('BroadcastChannel unavailable');
    await fetch('/wake').catch(() => {});
    const reqId = `pnl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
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
        reject(new Error(isZh() ? '请求超时，请重试' : 'Request timed out'));
      }, timeoutMs || 65000);
      pendingRpc.set(reqId, {
        ack: () => {
          acked = true;
          clearInterval(retryTimer);
        },
        resolve: (val) => {
          clearInterval(retryTimer);
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearInterval(retryTimer);
          clearTimeout(timer);
          reject(err);
        },
      });
      sendOnce();
    });
  }

  function showNotice(text, kind) {
    const box = $('panel-notice');
    const txt = $('panel-notice-text');
    if (!box || !txt) return;
    if (!text) {
      box.hidden = true;
      txt.textContent = '';
      return;
    }
    box.hidden = false;
    box.className = `cd-notice ${kind === 'ok' ? 'is-ok' : kind === 'warn' ? 'is-warn' : kind === 'err' ? 'is-err' : ''}`;
    txt.textContent = text;
  }

  function showPreviewHandoff(viewerUrl, navigatedUrl) {
    const box = $('preview-box');
    const desc = $('preview-box-desc');
    const link = $('preview-box-link');
    if (!box || !desc || !link) return;
    const p = pack();
    if (!viewerUrl) {
      box.hidden = true;
      return;
    }
    desc.textContent = p.preview_host_not_ready(navigatedUrl || '');
    link.href = viewerUrl;
    link.textContent = p.preview_link_label;
    box.hidden = false;
  }

  function hidePreviewHandoff() {
    const box = $('preview-box');
    if (box) box.hidden = true;
  }

  function showPrefsToast(msg) {
    const el = $('prefs-toast');
    if (!el) return;
    el.textContent = msg;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.textContent = '';
    }, 2400);
  }

  function getMergedProfiles() {
    const kvList = Array.isArray(kvState.profiles) ? kvState.profiles : [];
    return kvList.map((p) => {
      const live = liveProfilesById.get(p.id);
      const vaultMode = p.vaultMode === 'isolated' ? 'isolated' : 'inherit';
      const vaultScope = vaultMode === 'isolated' ? (p.vaultScope || '') : 'default';
      if (!live) {
        return {
          id: p.id,
          label: p.label || p.id,
          backend: p.backend || 'cnb',
          repo: p.repo || '',
          vaultMode,
          vaultScope,
          vaultProviderMode: p.vaultProviderMode || (vaultMode === 'isolated' ? 'file-encrypted' : 'host-safe-storage'),
          secretsRepo: p.secretsRepo || '',
          secretsFile: p.secretsFile || 'clouddive.yml',
          cpus: Number(p.cpus || kvState.default_cpus || 4),
          defaultResolution: p.resolution || kvState.default_resolution || '1920x1080',
          workspaces: [],
          restartRequired: false,
          ok: true,
          hydrated: false,
        };
      }
      return {
        ...live,
        label: live.label || p.label || p.id,
        backend: live.backend || p.backend || 'cnb',
        repo: live.repo || p.repo || '',
        vaultMode: live.vaultMode || vaultMode,
        vaultScope: live.vaultScope || vaultScope,
        vaultProviderMode: live.vaultProviderMode || p.vaultProviderMode || '',
        secretsRepo: live.secretsRepo || p.secretsRepo || '',
        secretsFile: live.secretsFile || p.secretsFile || 'clouddive.yml',
        cpus: Number(live.workspaces?.[0]?.gatewayStatus?.cpus || live.cpus || p.cpus || kvState.default_cpus || 4),
        defaultResolution: live.defaultResolution || p.resolution || kvState.default_resolution || '1920x1080',
        hydrated: true,
      };
    });
  }

  function getActiveProfile() {
    const list = getMergedProfiles();
    if (list.length === 0) return null;
    const found = list.find((p) => p.id === selectedProfileId);
    if (found) return found;
    const def = list.find((p) => p.id === kvState.defaultProfileId);
    const chosen = def || list[0];
    selectedProfileId = chosen.id;
    return chosen;
  }

  function getProfileStateKind(prof) {
    if (!prof) return 'unconfigured';
    const ws = Array.isArray(prof.workspaces) && prof.workspaces.length > 0 ? prof.workspaces[0] : null;
    if (ws) return 'running';
    return 'sleeping';
  }

  function setTab(nextTab) {
    activeTab = nextTab;
    for (const name of ['workbench', 'create', 'prefs']) {
      const tabBtn = $(`tab-${name}`);
      const pane = $(`pane-${name}`);
      const active = name === nextTab;
      if (tabBtn) {
        tabBtn.classList.toggle('is-active', active);
        tabBtn.setAttribute('aria-selected', active ? 'true' : 'false');
      }
      if (pane) pane.hidden = !active;
    }
    if (nextTab === 'create') {
      syncCreateFormUi();
      renderCredBadges();
    } else if (nextTab === 'prefs' && pluginHomeStatus !== 'ready') {
      void refreshPluginHome();
    }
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
    const refreshBtn = $('btn-refresh');
    if (refreshBtn) {
      refreshBtn.title = p.refresh_title;
      refreshBtn.setAttribute('aria-label', p.refresh_title);
    }
    renderAll();
  }

  function renderHero() {
    const p = pack();
    const prof = getActiveProfile();
    const kind = getProfileStateKind(prof);
    const ws = prof && Array.isArray(prof.workspaces) && prof.workspaces.length > 0 ? prof.workspaces[0] : null;
    const health = ws?.health || {};
    const curRes = health.resolution || prof?.defaultResolution || kvState.default_resolution || '1920x1080';
    const curCpus = Number(ws?.gatewayStatus?.cpus || prof?.cpus || kvState.default_cpus || 4);

    const nameEl = $('hero-name');
    const backendBadge = $('hero-backend-badge');
    const vaultBadge = $('hero-vault-badge');
    const setDefBtn = $('btn-set-default');
    const capsule = $('hero-status-capsule');
    const dot = $('hero-dot');
    const statusTxt = $('hero-status-text');
    const restoreWarn = $('hero-restore-warn');
    const subEl = $('hero-sub');
    const restartStrip = $('hero-restart-strip');
    const primaryBtn = $('btn-hero-primary');
    const secondaryBtn = $('btn-hero-secondary');

    if (!prof) {
      if (nameEl) nameEl.textContent = p.unconfigured_name;
      if (backendBadge) backendBadge.hidden = true;
      if (vaultBadge) vaultBadge.hidden = true;
      if (setDefBtn) setDefBtn.hidden = true;
      if (capsule) capsule.className = 'cd-status-capsule is-warn';
      if (dot) dot.className = 'cd-dot is-warn';
      if (statusTxt) statusTxt.textContent = liveLoaded ? p.status_unconfigured : p.loading_status;
      if (restoreWarn) restoreWarn.hidden = true;
      if (subEl) {
        subEl.textContent = p.empty_sub_hint;
        subEl.hidden = false;
      }
      if (restartStrip) restartStrip.hidden = true;
      if (primaryBtn) {
        primaryBtn.className = 'cd-btn cd-btn-primary';
        primaryBtn.textContent = p.btn_init_now;
        primaryBtn.dataset.action = 'goto-init';
        primaryBtn.disabled = false;
      }
      if (secondaryBtn) {
        secondaryBtn.className = 'cd-btn cd-btn-secondary';
        secondaryBtn.textContent = p.btn_check_creds;
        secondaryBtn.dataset.action = 'check-creds';
        secondaryBtn.disabled = false;
      }
      return;
    }

    const isGh = prof.backend === 'github';
    const isIso = prof.vaultMode === 'isolated' && Boolean(prof.vaultScope);
    if (nameEl) nameEl.textContent = prof.label || prof.id;
    if (backendBadge) {
      backendBadge.hidden = false;
      backendBadge.textContent = isGh ? 'GitHub' : 'CNB';
      backendBadge.className = `cd-badge ${isGh ? 'cd-badge-gh' : 'cd-badge-cnb'}`;
    }
    if (vaultBadge) {
      vaultBadge.hidden = false;
      vaultBadge.className = `cd-badge ${isIso ? 'cd-badge-iso' : 'cd-badge-vault'}`;
      vaultBadge.textContent = isIso ? p.vault_badge_isolated(prof.vaultScope) : p.vault_badge_global;
    }
    if (setDefBtn) {
      setDefBtn.hidden = prof.id === kvState.defaultProfileId;
      setDefBtn.textContent = p.btn_set_default;
    }
    if (subEl) {
      subEl.textContent = `${prof.repo}${ws?.sn ? ` · ${ws.sn}` : ''}`;
      subEl.hidden = !prof.repo;
    }
    if (restoreWarn) restoreWarn.hidden = !Boolean(health.restoreFailed);

    if (kind === 'running') {
      if (capsule) capsule.className = 'cd-status-capsule is-running';
      if (dot) dot.className = 'cd-dot is-running';
      if (statusTxt) statusTxt.textContent = p.status_running_fmt(curRes, curCpus);
      if (restartStrip) restartStrip.hidden = !Boolean(prof.restartRequired);
      if (primaryBtn) {
        primaryBtn.className = 'cd-btn cd-btn-primary';
        primaryBtn.textContent = p.btn_open_remote;
        primaryBtn.dataset.action = 'open-remote';
        primaryBtn.disabled = false;
      }
      if (secondaryBtn) {
        secondaryBtn.className = 'cd-btn cd-btn-danger';
        secondaryBtn.textContent = p.btn_down;
        secondaryBtn.dataset.action = 'down';
        secondaryBtn.disabled = false;
      }
    } else {
      const hasErr = prof.hydrated && prof.ok === false;
      if (capsule) capsule.className = `cd-status-capsule ${hasErr ? 'is-warn' : ''}`;
      if (dot) dot.className = `cd-dot ${hasErr ? 'is-warn' : ''}`;
      if (statusTxt) {
        statusTxt.textContent = !liveLoaded
          ? p.loading_status
          : hasErr
            ? p.status_error
            : `${p.status_sleeping} · ${curCpus}${isZh() ? '核' : 'c'}`;
      }
      if (restartStrip) restartStrip.hidden = true;
      if (primaryBtn) {
        primaryBtn.className = 'cd-btn cd-btn-primary';
        primaryBtn.textContent = p.btn_wake;
        primaryBtn.dataset.action = 'wake';
        primaryBtn.disabled = false;
      }
      if (secondaryBtn) {
        secondaryBtn.className = 'cd-btn cd-btn-secondary';
        secondaryBtn.textContent = p.btn_doctor;
        secondaryBtn.dataset.action = 'doctor';
        secondaryBtn.disabled = false;
      }
    }
  }

  function renderProfileStrip() {
    const strip = $('profile-strip');
    if (!strip) return;
    const list = getMergedProfiles();
    strip.textContent = '';
    if (list.length === 0) {
      strip.hidden = true;
      return;
    }
    strip.hidden = false;
    const active = getActiveProfile();
    for (const item of list) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const running = Array.isArray(item.workspaces) && item.workspaces.length > 0;
      btn.className = `cd-profile-chip ${active && active.id === item.id ? 'is-selected' : ''}`;

      const dot = document.createElement('span');
      dot.className = `cd-dot ${running ? 'is-running' : ''}`;
      btn.appendChild(dot);

      const label = document.createElement('span');
      label.textContent = item.label || item.id;
      btn.appendChild(label);

      const tag = document.createElement('span');
      tag.className = 'cd-profile-chip-tag';
      tag.textContent = item.backend === 'github' ? 'GH' : 'CNB';
      btn.appendChild(tag);

      if (item.vaultMode === 'isolated' && item.vaultScope) {
        const iso = document.createElement('span');
        iso.className = 'cd-profile-chip-iso';
        iso.textContent = item.vaultScope;
        btn.appendChild(iso);
      }

      btn.addEventListener('click', () => {
        selectedProfileId = item.id;
        archivesOpen = false;
        const archDrawer = $('archives-drawer');
        if (archDrawer) archDrawer.hidden = true;
        hidePreviewHandoff();
        renderAll();
      });
      strip.appendChild(btn);
    }

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'cd-profile-chip cd-profile-add';
    addBtn.textContent = '+';
    addBtn.title = pack().add_profile_title;
    addBtn.setAttribute('aria-label', pack().add_profile_title);
    addBtn.addEventListener('click', () => {
      setTab('create');
      $('init-owner')?.focus();
    });
    strip.appendChild(addBtn);
  }

  function renderWorkbench() {
    const p = pack();
    const prof = getActiveProfile();
    const running = getProfileStateKind(prof) === 'running';
    const ws = prof && Array.isArray(prof.workspaces) && prof.workspaces.length > 0 ? prof.workspaces[0] : null;
    const health = ws?.health || {};
    const curRes = String(health.resolution || prof?.defaultResolution || kvState.default_resolution || '1920x1080').toLowerCase();

    // URL Bar state
    const urlInput = $('panel-url-input');
    const urlGo = $('panel-url-go');
    if (urlInput) {
      urlInput.disabled = !prof;
      urlInput.placeholder = prof ? p.ph_url : p.ph_url_empty;
    }
    if (urlGo) urlGo.disabled = !prof;

    // Resolution 2x3 grid
    const resHint = $('res-mode-hint');
    if (resHint) {
      resHint.textContent = !prof ? p.res_hint_empty : running ? p.res_hint_live : p.res_hint_next;
    }
    const grid = $('panel-res-grid');
    if (grid) {
      grid.textContent = '';
      for (const r of PRESET_RESOLUTIONS) {
        const btn = document.createElement('button');
        btn.type = 'button';
        const isCurrent = Boolean(prof) && curRes === r;
        btn.className = `cd-res-btn ${isCurrent ? 'is-active' : ''}`;
        btn.textContent = r.replace('x', '×');
        btn.disabled = !prof || (running && isCurrent);
        btn.addEventListener('click', async () => {
          if (!prof) return;
          btn.disabled = true;
          try {
            if (running) {
              await rpcCall('ui/set_resolution', { profile: prof.id, resolution: r }, 25000);
              showNotice(p.msg_resized_live(prof.label || prof.id, r), 'ok');
            } else {
              await rpcCall('ui/update_spec', { profile: prof.id, resolution: r }, 65000);
              showNotice(p.msg_resized_saved(prof.label || prof.id, r), 'ok');
            }
            await refreshAll();
          } catch (err) {
            showNotice(err instanceof Error ? err.message : String(err), 'err');
            renderWorkbench();
          }
        });
        grid.appendChild(btn);
      }
    }

    // 2x2 Quick Actions state
    const btnSave = $('btn-act-save');
    const btnArchives = $('btn-act-archives');
    if (btnSave) btnSave.disabled = !running;
    if (btnArchives) {
      btnArchives.disabled = !prof;
      btnArchives.classList.toggle('is-open', archivesOpen);
      btnArchives.setAttribute('aria-expanded', archivesOpen ? 'true' : 'false');
    }

    // Read-only isolated Vault card (for updating ONLY that scope's token)
    const isoCard = $('workbench-isolated-vault-card');
    const isoScopeBadge = $('wb-iso-vault-scope');
    const isoKeySel = $('wb-iso-token-key');
    if (isoCard) {
      const isIso = Boolean(prof && prof.vaultMode === 'isolated' && prof.vaultScope);
      isoCard.hidden = !isIso;
      if (isIso && isoScopeBadge) {
        isoScopeBadge.textContent = prof.vaultScope;
      }
      if (isIso && isoKeySel && !isoKeySel.dataset.userTouched) {
        isoKeySel.value = prof.backend === 'github' ? 'github_token' : 'cnb_token';
      }
    }
  }

  function syncCreateFormUi() {
    const p = pack();
    const backend = $('init-backend')?.value === 'github' ? 'github' : 'cnb';
    const isIsolated = Boolean($('init-vault-isolated')?.checked);
    const vaultMode = $('init-vault-mode')?.value === 'local-http' ? 'local-http' : 'file-encrypted';

    const isoBox = $('init-vault-config');
    if (isoBox) isoBox.hidden = !isIsolated;

    const tokWrap = $('init-vault-token-wrap');
    const tokLabel = $('init-vault-token-label');
    const httpWrap = $('init-vault-http-wrap');
    if (tokWrap) tokWrap.hidden = vaultMode !== 'file-encrypted';
    if (httpWrap) httpWrap.hidden = vaultMode !== 'local-http';
    if (tokLabel) {
      tokLabel.textContent = backend === 'github' ? p.f_vault_token_gh : p.f_vault_token_cnb;
    }

    const profVal = String($('init-profile')?.value || '').trim();
    const scopeInput = $('init-vault-scope');
    if (scopeInput && !vaultScopeManuallyEdited) {
      scopeInput.value = deriveScopeSlug(profVal || 'cindy-desktop');
    }

    const cnbAdv = $('init-cnb-secrets-details');
    if (cnbAdv) cnbAdv.hidden = backend !== 'cnb';
    const secFileInput = $('init-secrets-file');
    if (secFileInput) {
      secFileInput.placeholder = deriveSecretsFilePlaceholder(profVal || 'cindy-desktop');
    }
  }

  function renderCredBadges() {
    const p = pack();
    const cnbTokenOk = Boolean(secretsStatus.cnb_token?.saved);
    const cnbGitOk = Boolean(secretsStatus.cnb_git_token?.saved);
    const ghOk = Boolean(secretsStatus.github_token?.hostAvailable || secretsStatus.github_token?.saved);

    const cnbEl = $('cred-badge-cnb');
    const ghEl = $('cred-badge-gh');
    const inlineCnbBox = $('panel-cnb-token-box');
    const inlineCnbHint = $('inline-cnb-hint');
    const tipBox = $('cred-missing-tip');
    const tipText = $('cred-missing-tip-text');
    const ghLink = $('cred-gh-link');
    const selectedBackend = $('init-backend')?.value === 'github' ? 'github' : 'cnb';
    const isIsolated = Boolean($('init-vault-isolated')?.checked);

    if (cnbEl) {
      const ok = cnbTokenOk && cnbGitOk;
      cnbEl.className = `cd-cred-badge ${ok ? 'is-ok' : 'is-missing'}`;
      cnbEl.textContent = ok ? p.cred_cnb_ok : p.cred_cnb_missing;
    }
    if (ghEl) {
      ghEl.className = `cd-cred-badge ${ghOk ? 'is-ok' : 'is-missing'}`;
      ghEl.textContent = ghOk ? p.cred_gh_ok : p.cred_gh_missing;
    }

    // Bug 4 fix: in-place CNB_TOKEN save right inside the New tab when global CNB token is missing!
    if (inlineCnbBox) {
      const showInlineCnb = !isIsolated && selectedBackend === 'cnb' && (!cnbTokenOk || !cnbGitOk);
      inlineCnbBox.hidden = !showInlineCnb;
      if (showInlineCnb && inlineCnbHint) {
        inlineCnbHint.textContent = cnbTokenOk && !cnbGitOk ? p.inline_cnb_git_hint : p.inline_cnb_hint;
      }
    }

    if (tipBox && tipText) {
      if (isIsolated) {
        tipText.textContent = p.cred_tip_isolated_active;
        if (ghLink) ghLink.hidden = true;
        tipBox.hidden = false;
      } else if (selectedBackend === 'github' && !ghOk) {
        tipText.textContent = p.cred_tip_gh_missing;
        if (ghLink) ghLink.hidden = false;
        tipBox.hidden = false;
      } else {
        if (ghLink) ghLink.hidden = true;
        tipBox.hidden = true;
      }
    }
  }

  function syncPrefsForm() {
    const setVal = (id, v) => {
      const el = $(id);
      if (el) el.value = String(v);
    };
    setVal('pref-backend', kvState.default_backend || 'cnb');
    setVal('pref-resolution', kvState.default_resolution || '1920x1080');
    setVal('pref-cpus', kvState.default_cpus || 4);
    setVal('pref-viewer-mode', kvState.viewer_open_mode || 'sidebar');
    setVal('pref-strategy', kvState.profile_strategy || 'default');
    const h = $('pref-auto-handoff');
    if (h) h.checked = kvState.auto_open_on_handoff !== false;
    const o = $('pref-auto-overlay');
    if (o) o.checked = kvState.auto_overlay !== false;
  }

  function renderVaultScopesOverview(scopes) {
    const box = $('panel-vault-scopes');
    if (!box) return;
    const p = pack();
    box.textContent = '';
    const list = Array.isArray(scopes) ? scopes : [];
    if (list.length === 0) {
      box.hidden = true;
      return;
    }
    box.hidden = false;

    for (const sc of list) {
      const item = document.createElement('div');
      item.className = 'cd-scope-item';

      const top = document.createElement('div');
      top.className = 'cd-scope-top';

      const name = document.createElement('span');
      name.className = 'cd-scope-name';
      name.textContent = sc.isDefault ? `default (${p.scope_default_tag})` : sc.scope;
      top.appendChild(name);

      const badge = document.createElement('span');
      badge.className = `cd-badge ${sc.healthy ? 'cd-badge-ok' : 'cd-badge-warn'}`;
      badge.textContent = p.pill_vault_state_fmt(sc.provider || 'local-vault', Boolean(sc.healthy));
      top.appendChild(badge);
      item.appendChild(top);

      const meta = document.createElement('div');
      meta.className = 'cd-scope-meta';
      const keyParts = [];
      if (sc.keys) {
        for (const [k, label] of [
          ['cnb_token', 'CNB'],
          ['github_token', 'GH'],
          ['clouddive_api_token', 'GW'],
          ['archive_key', 'AK'],
        ]) {
          keyParts.push(`${label}:${sc.keys[k] ? '✓' : '✗'}`);
        }
      }
      meta.textContent = sc.isDefault
        ? `${sc.mode || 'host-safe-storage'}${sc.detail ? ` · ${sc.detail}` : ''}`
        : `${sc.mode || 'file-encrypted'}${keyParts.length ? ` · ${keyParts.join(' ')}` : ''}${!sc.healthy && sc.detail ? ` · ${sc.detail}` : ''}`;
      item.appendChild(meta);

      // Safe per-scope token update for isolated scopes only (never mutates global default)
      if (!sc.isDefault) {
        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'cd-mini-link';
        toggleBtn.style.alignSelf = 'flex-start';
        toggleBtn.textContent = p.scope_update_btn;

        const editForm = document.createElement('form');
        editForm.className = 'cd-scope-edit-form';
        editForm.hidden = true;
        editForm.autocomplete = 'off';

        const keySel = document.createElement('select');
        keySel.className = 'cd-select';
        for (const [k, lbl] of [
          ['cnb_token', 'cnb_token'],
          ['github_token', 'github_token'],
          ['clouddive_api_token', 'clouddive_api_token'],
          ['archive_key', 'archive_key'],
        ]) {
          const opt = document.createElement('option');
          opt.value = k;
          opt.textContent = lbl;
          keySel.appendChild(opt);
        }

        const row = document.createElement('div');
        row.className = 'cd-inline-input';
        const inp = document.createElement('input');
        inp.type = 'password';
        inp.className = 'cd-input';
        inp.autocomplete = 'off';
        inp.spellcheck = false;
        inp.placeholder = p.ph_iso_token_update;

        const saveBtn = document.createElement('button');
        saveBtn.type = 'submit';
        saveBtn.className = 'cd-btn cd-btn-primary cd-btn-compact';
        saveBtn.textContent = p.btn_save;

        row.appendChild(inp);
        row.appendChild(saveBtn);
        editForm.appendChild(keySel);
        editForm.appendChild(row);

        toggleBtn.addEventListener('click', () => {
          editForm.hidden = !editForm.hidden;
          if (!editForm.hidden) inp.focus();
        });

        editForm.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const val = String(inp.value || '').trim();
          if (!val) return;
          saveBtn.disabled = true;
          saveBtn.textContent = p.btn_updating;
          try {
            await rpcCall('ui/vault_set_secret', { scope: sc.scope, key: keySel.value, value: val }, 20000);
            inp.value = '';
            editForm.hidden = true;
            showNotice(p.msg_iso_token_updated(sc.scope, keySel.value), 'ok');
            await refreshPluginHome();
          } catch (err) {
            showNotice(err instanceof Error ? err.message : String(err), 'err');
          } finally {
            saveBtn.disabled = false;
            saveBtn.textContent = p.btn_save;
          }
        });

        item.appendChild(toggleBtn);
        item.appendChild(editForm);
      }

      box.appendChild(item);
    }
  }

  // Bug 2 fix: reliably render real home & Vault state (or concrete error), never stuck at "..."
  function renderPluginHome() {
    const p = pack();
    const cur = pluginHomeInfo;
    const pathEl = $('home-dir-path');
    const homePill = $('pill-home-state');
    const provEl = $('home-vault-provider');
    const vaultPill = $('pill-vault-state');
    const errEl = $('home-error-note');

    if (pathEl) pathEl.textContent = cur?.path || '~/.clouddive-plugin';

    if (pluginHomeStatus === 'error' && !cur) {
      if (homePill) {
        homePill.className = 'cd-badge cd-badge-warn';
        homePill.textContent = p.pill_home_err;
      }
      if (provEl) provEl.textContent = 'default';
      if (vaultPill) {
        vaultPill.className = 'cd-badge cd-badge-warn';
        vaultPill.textContent = p.pill_vault_err_only;
      }
      if (errEl) {
        errEl.textContent = pluginHomeError || p.pill_home_err;
        errEl.hidden = false;
      }
      renderVaultScopesOverview([]);
      return;
    }

    if (!cur) {
      if (homePill) {
        homePill.className = 'cd-badge';
        homePill.textContent = p.pill_checking;
      }
      if (provEl) provEl.textContent = 'default';
      if (vaultPill) {
        vaultPill.className = 'cd-badge';
        vaultPill.textContent = p.pill_checking;
      }
      if (errEl) errEl.hidden = true;
      renderVaultScopesOverview([]);
      return;
    }

    if (homePill) {
      const ok = Boolean(cur.initialized);
      homePill.className = `cd-badge ${ok ? 'cd-badge-ok' : 'cd-badge-warn'}`;
      homePill.textContent = ok ? p.pill_home_ready : p.pill_home_uninit;
    }
    const activeProv = cur.activeVaultProvider || 'cindy-vault';
    const healthy = Boolean(cur.vaultHealthy);
    if (provEl) {
      provEl.textContent = cur.vaultMode && cur.vaultMode !== 'host-safe-storage' ? `default (${cur.vaultMode})` : 'default';
    }
    if (vaultPill) {
      vaultPill.className = `cd-badge ${healthy ? 'cd-badge-ok' : 'cd-badge-warn'}`;
      vaultPill.textContent = p.pill_vault_state_fmt(activeProv, healthy);
    }
    if (errEl) {
      const detailErr = cur.error || (!healthy ? cur.vaultDetail || cur.vault?.detail || '' : '');
      errEl.textContent = detailErr;
      errEl.hidden = !detailErr;
    }
    renderVaultScopesOverview(cur.scopes || []);
  }

  function renderAll() {
    renderHero();
    renderProfileStrip();
    renderWorkbench();
    syncCreateFormUi();
    renderCredBadges();
    syncPrefsForm();
    renderPluginHome();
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
    if (!selectedProfileId || !kvState.profiles.some((x) => x.id === selectedProfileId)) {
      selectedProfileId = kvState.defaultProfileId || kvState.profiles[0]?.id || '';
    }
    renderAll();
  }

  async function refreshSecrets() {
    try {
      const resp = await fetch('/secrets');
      if (!resp.ok) return;
      const list = await resp.json();
      if (!Array.isArray(list)) return;
      const next = {};
      for (const item of list) {
        if (item && item.key) {
          next[item.key] = {
            saved: Boolean(item.saved),
            hostAvailable: Boolean(item.hostAvailable),
          };
        }
      }
      secretsStatus = next;
      renderCredBadges();
    } catch {}
  }

  async function refreshPluginHome(attempt = 1) {
    try {
      const res = await rpcCall('ui/plugin_home_status', {}, 20000);
      if (res && typeof res === 'object') {
        pluginHomeInfo = res;
        pluginHomeStatus = 'ready';
        pluginHomeError = '';
        renderPluginHome();
        return;
      }
      throw new Error(isZh() ? '返回了空的插件目录状态' : 'Empty plugin home status response');
    } catch (err) {
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 600));
        return refreshPluginHome(attempt + 1);
      }
      pluginHomeStatus = 'error';
      pluginHomeError = err instanceof Error ? err.message : String(err);
      renderPluginHome();
    }
  }

  async function refreshStatuses() {
    if (refreshInFlight) return;
    refreshInFlight = true;
    const refreshBtn = $('btn-refresh');
    if (refreshBtn) {
      refreshBtn.disabled = true;
      refreshBtn.classList.add('is-spinning');
    }
    try {
      const res = await rpcCall('ui/list_statuses', {}, 40000);
      const nextMap = new Map();
      for (const item of Array.isArray(res?.profiles) ? res.profiles : []) {
        nextMap.set(item.id, item);
      }
      liveProfilesById = nextMap;
      if (res?.defaultProfileId) kvState.defaultProfileId = res.defaultProfileId;
      if (res?.defaultBackend) kvState.default_backend = res.defaultBackend;
      if (res?.pluginHome && typeof res.pluginHome === 'object') {
        pluginHomeInfo = res.pluginHome;
        pluginHomeStatus = 'ready';
        pluginHomeError = '';
      }
      liveLoaded = true;
      renderAll();
    } catch (err) {
      liveLoaded = true;
      renderAll();
      showNotice(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      refreshInFlight = false;
      if (refreshBtn) {
        refreshBtn.disabled = false;
        refreshBtn.classList.remove('is-spinning');
      }
    }
  }

  async function refreshAll() {
    await Promise.all([loadKv(), refreshSecrets()]);
    await Promise.all([refreshStatuses(), refreshPluginHome()]);
  }

  function handlePreviewOutcome(res, profileLabel, navigatedUrl) {
    const p = pack();
    if (res && res.previewOpened === false) {
      if (res.viewerUrl) {
        showPreviewHandoff(res.viewerUrl, navigatedUrl);
        showNotice('', '');
        return;
      }
      hidePreviewHandoff();
      showNotice(res.previewMessage || p.preview_host_not_ready(navigatedUrl), 'warn');
      return;
    }
    hidePreviewHandoff();
    if (navigatedUrl) showNotice(p.msg_browsed(profileLabel, navigatedUrl), 'ok');
    else showNotice(p.msg_opened(profileLabel), 'ok');
  }

  function renderDoctorDrawer(res) {
    const drawer = $('doctor-drawer');
    const title = $('doctor-drawer-title');
    const list = $('doctor-list');
    if (!drawer || !title || !list) return;
    const p = pack();
    title.textContent = res?.ok ? `${p.doctor_title} · ${p.doctor_ok}` : `${p.doctor_title} · ${p.doctor_fail}`;
    list.textContent = '';
    for (const c of Array.isArray(res?.checks) ? res.checks : []) {
      const row = document.createElement('div');
      row.className = 'cd-doctor-row';
      const mark = document.createElement('span');
      mark.className = `cd-doctor-mark ${c.ok ? 'is-ok' : 'is-fail'}`;
      mark.textContent = c.ok ? '✓' : '✗';
      const detail = document.createElement('span');
      detail.textContent = `[${c.id}] ${c.detail}`;
      row.appendChild(mark);
      row.appendChild(detail);
      list.appendChild(row);
    }
    if (!res?.ok && res?.nextStep?.summary) {
      const tip = document.createElement('div');
      tip.className = 'cd-empty-note';
      tip.textContent = `→ ${res.nextStep.summary}`;
      list.appendChild(tip);
    }
    drawer.hidden = false;
  }

  async function runDoctor(profileId) {
    const res = await rpcCall('ui/doctor', profileId ? { profile: profileId } : {}, 30000);
    if (res?.pluginHome) {
      pluginHomeInfo = res.pluginHome;
      pluginHomeStatus = 'ready';
      pluginHomeError = '';
      renderPluginHome();
    }
    setTab('workbench');
    renderDoctorDrawer(res);
    return res;
  }

  async function toggleArchivesDrawer() {
    const prof = getActiveProfile();
    const drawer = $('archives-drawer');
    const title = $('archives-drawer-title');
    const list = $('archives-list');
    if (!prof || !drawer || !title || !list) return;

    if (archivesOpen) {
      archivesOpen = false;
      drawer.hidden = true;
      renderWorkbench();
      return;
    }

    const p = pack();
    archivesOpen = true;
    renderWorkbench();
    drawer.hidden = false;
    title.textContent = p.archives_title;
    list.textContent = '';
    const loading = document.createElement('div');
    loading.className = 'cd-empty-note';
    loading.textContent = p.archives_loading;
    list.appendChild(loading);

    try {
      const res = await rpcCall('ui/archives', { profile: prof.id }, 30000);
      title.textContent = p.archives_header(prof.label || prof.id, res?.tag || 'state-store');
      list.textContent = '';
      const items = Array.isArray(res?.archives) ? res.archives : [];
      if (items.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'cd-empty-note';
        empty.textContent = p.archives_empty;
        list.appendChild(empty);
      } else {
        for (const a of items) {
          const row = document.createElement('div');
          row.className = 'cd-archive-item';
          const name = document.createElement('span');
          name.className = 'cd-archive-name';
          name.textContent = a.name || '(archive)';
          const meta = document.createElement('span');
          meta.className = 'cd-archive-meta';
          meta.textContent = `${formatBytes(a.size)}${a.updatedAt ? ` · ${String(a.updatedAt).slice(0, 19).replace('T', ' ')}` : ''}`;
          row.appendChild(name);
          row.appendChild(meta);
          list.appendChild(row);
        }
      }
    } catch (err) {
      archivesOpen = false;
      drawer.hidden = true;
      renderWorkbench();
      showNotice(err instanceof Error ? err.message : String(err), 'err');
    }
  }

  async function savePreferencePatch(patch) {
    const p = pack();
    pendingPrefWrites += 1;
    try {
      const prof = getActiveProfile();
      const res = await rpcCall(
        'ui/update_preferences',
        {
          ...patch,
          ...(prof ? { profile: prof.id } : {}),
        },
        65000,
      );
      if (pendingPrefWrites <= 1 && res?.preferences) {
        kvState = { ...kvState, ...res.preferences };
      }
      if (res?.specSync?.restartRequired) {
        showPrefsToast(p.toast_spec_restart);
        void refreshStatuses();
      } else {
        showPrefsToast(p.toast_saved);
      }
      renderAll();
    } catch (err) {
      showNotice(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      pendingPrefWrites = Math.max(0, pendingPrefWrites - 1);
    }
  }

  function bindEvents() {
    // Scrollbar reveal per Cindy §5
    document.body.addEventListener(
      'scroll',
      () => {
        document.body.classList.add('is-scrolling');
        if (scrollTimer) clearTimeout(scrollTimer);
        scrollTimer = setTimeout(() => {
          document.body.classList.remove('is-scrolling');
        }, 2000);
      },
      { passive: true },
    );

    // Tab switching
    for (const name of ['workbench', 'create', 'prefs']) {
      $(`tab-${name}`)?.addEventListener('click', () => setTab(name));
    }

    $('btn-refresh')?.addEventListener('click', () => {
      void refreshAll();
    });

    $('btn-close-notice')?.addEventListener('click', () => showNotice('', ''));
    $('btn-close-preview')?.addEventListener('click', hidePreviewHandoff);
    $('btn-close-archives')?.addEventListener('click', () => {
      archivesOpen = false;
      const d = $('archives-drawer');
      if (d) d.hidden = true;
      renderWorkbench();
    });
    $('btn-close-doctor')?.addEventListener('click', () => {
      const d = $('doctor-drawer');
      if (d) d.hidden = true;
    });

    $('btn-set-default')?.addEventListener('click', async () => {
      const prof = getActiveProfile();
      if (!prof) return;
      try {
        await rpcCall('ui/update_preferences', { defaultProfileId: prof.id, default_backend: prof.backend }, 20000);
        kvState.defaultProfileId = prof.id;
        kvState.default_backend = prof.backend;
        renderAll();
        showNotice(pack().msg_default_set(prof.label || prof.id), 'ok');
      } catch (err) {
        showNotice(err instanceof Error ? err.message : String(err), 'err');
      }
    });

    // Pending CNB Spec Restart Strip
    $('btn-restart-spec')?.addEventListener('click', async () => {
      const prof = getActiveProfile();
      const btn = $('btn-restart-spec');
      if (!prof || !btn) return;
      const p = pack();
      btn.disabled = true;
      btn.textContent = p.btn_restarting;
      try {
        const res = await rpcCall('ui/restart_with_spec', { profile: prof.id, openViewer: true }, 240000);
        handlePreviewOutcome(res, prof.label || prof.id);
        showNotice(p.msg_restarted(prof.label || prof.id), 'ok');
        await refreshStatuses();
      } catch (err) {
        showNotice(err instanceof Error ? err.message : String(err), 'err');
      } finally {
        btn.disabled = false;
        btn.textContent = p.btn_restart_spec;
      }
    });

    // Hero Primary Action
    $('btn-hero-primary')?.addEventListener('click', async () => {
      const btn = $('btn-hero-primary');
      if (!btn) return;
      const action = btn.dataset.action;
      const p = pack();
      const prof = getActiveProfile();

      if (action === 'goto-init') {
        setTab('create');
        const tokInp = $('panel-cnb-token-input');
        const tokBox = $('panel-cnb-token-box');
        if (tokBox && !tokBox.hidden && tokInp) tokInp.focus();
        else $('init-owner')?.focus();
        return;
      }

      if (!prof) return;
      btn.disabled = true;
      if (action === 'wake') {
        btn.textContent = p.btn_waking;
        try {
          const res = await rpcCall('ui/up', { profile: prof.id, openViewer: true }, 210000);
          handlePreviewOutcome(res, prof.label || prof.id);
          await refreshStatuses();
        } catch (err) {
          showNotice(err instanceof Error ? err.message : String(err), 'err');
          renderHero();
        }
      } else if (action === 'open-remote') {
        btn.textContent = p.btn_opening;
        try {
          const res = await rpcCall('ui/open_viewer', { profile: prof.id }, 30000);
          handlePreviewOutcome(res, prof.label || prof.id);
        } catch (err) {
          showNotice(err instanceof Error ? err.message : String(err), 'err');
        } finally {
          renderHero();
        }
      }
    });

    // Hero Secondary Action
    $('btn-hero-secondary')?.addEventListener('click', async () => {
      const btn = $('btn-hero-secondary');
      if (!btn) return;
      const action = btn.dataset.action;
      const p = pack();
      const prof = getActiveProfile();
      btn.disabled = true;

      if (action === 'check-creds') {
        btn.textContent = p.btn_checking;
        try {
          await refreshSecrets();
          await runDoctor('');
        } catch (err) {
          showNotice(err instanceof Error ? err.message : String(err), 'err');
        } finally {
          renderHero();
        }
        return;
      }

      if (action === 'doctor') {
        btn.textContent = p.btn_checking;
        try {
          await runDoctor(prof?.id || '');
        } catch (err) {
          showNotice(err instanceof Error ? err.message : String(err), 'err');
        } finally {
          renderHero();
        }
        return;
      }

      if (action === 'down' && prof) {
        btn.textContent = p.btn_downing;
        try {
          await rpcCall('ui/down', { profile: prof.id }, 180000);
          hidePreviewHandoff();
          showNotice(p.msg_down(prof.label || prof.id), 'ok');
          await refreshStatuses();
        } catch (err) {
          showNotice(err instanceof Error ? err.message : String(err), 'err');
          renderHero();
        }
      }
    });

    // Tab 1: Remote Browser Direct URL
    const urlForm = $('panel-url-form');
    const urlInput = $('panel-url-input');
    const urlGo = $('panel-url-go');
    if (urlForm && urlInput && urlGo) {
      urlForm.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const prof = getActiveProfile();
        const raw = String(urlInput.value || '').trim();
        if (!prof || !raw) return;
        const p = pack();
        urlGo.disabled = true;
        urlGo.textContent = p.btn_going;
        try {
          const res = await rpcCall('ui/browse', { profile: prof.id, url: raw }, 240000);
          handlePreviewOutcome(res, prof.label || prof.id, res?.url || raw);
          await refreshStatuses();
        } catch (err) {
          showNotice(err instanceof Error ? err.message : String(err), 'err');
        } finally {
          urlGo.disabled = false;
          urlGo.textContent = p.btn_go;
        }
      });
    }

    // Tab 1: 2x2 Quick Actions
    $('btn-act-save')?.addEventListener('click', async () => {
      const prof = getActiveProfile();
      const btn = $('btn-act-save');
      if (!prof || !btn) return;
      const p = pack();
      const titleEl = btn.querySelector('.cd-tile-title');
      btn.disabled = true;
      if (titleEl) titleEl.textContent = p.act_saving;
      try {
        await rpcCall('ui/save', { profile: prof.id }, 180000);
        showNotice(p.msg_saved(prof.label || prof.id), 'ok');
        await refreshStatuses();
      } catch (err) {
        showNotice(err instanceof Error ? err.message : String(err), 'err');
      } finally {
        if (titleEl) titleEl.textContent = p.act_save;
        renderWorkbench();
      }
    });

    $('btn-act-archives')?.addEventListener('click', () => {
      void toggleArchivesDrawer();
    });

    $('btn-act-doctor')?.addEventListener('click', async () => {
      const btn = $('btn-act-doctor');
      if (!btn) return;
      btn.disabled = true;
      try {
        await runDoctor(getActiveProfile()?.id || '');
      } catch (err) {
        showNotice(err instanceof Error ? err.message : String(err), 'err');
      } finally {
        btn.disabled = false;
      }
    });

    $('btn-act-sync')?.addEventListener('click', async () => {
      const btn = $('btn-act-sync');
      if (!btn) return;
      btn.disabled = true;
      try {
        await refreshAll();
        showNotice(pack().msg_synced, 'ok');
      } finally {
        btn.disabled = false;
      }
    });

    // Tab 1: Update isolated Vault token for active profile
    $('wb-iso-token-key')?.addEventListener('change', (ev) => {
      ev.target.dataset.userTouched = '1';
    });
    const wbIsoForm = $('wb-iso-token-form');
    const wbIsoSave = $('btn-wb-iso-save');
    if (wbIsoForm && wbIsoSave) {
      wbIsoForm.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const prof = getActiveProfile();
        if (!prof || prof.vaultMode !== 'isolated' || !prof.vaultScope) return;
        const key = String($('wb-iso-token-key')?.value || 'cnb_token');
        const valEl = $('wb-iso-token-val');
        const val = String(valEl?.value || '').trim();
        if (!val) return;
        const p = pack();
        wbIsoSave.disabled = true;
        wbIsoSave.textContent = p.btn_updating;
        try {
          await rpcCall('ui/vault_set_secret', { scope: prof.vaultScope, key, value: val }, 20000);
          if (valEl) valEl.value = '';
          showNotice(p.msg_iso_token_updated(prof.vaultScope, key), 'ok');
          await Promise.all([refreshPluginHome(), refreshStatuses()]);
        } catch (err) {
          showNotice(err instanceof Error ? err.message : String(err), 'err');
        } finally {
          wbIsoSave.disabled = false;
          wbIsoSave.textContent = p.btn_update_token;
        }
      });
    }

    // Tab 2: In-place write-only CNB_TOKEN save (Bug 4 fix)
    const btnSaveCnb = $('btn-save-cnb-token');
    const inpCnb = $('panel-cnb-token-input');
    if (btnSaveCnb && inpCnb) {
      btnSaveCnb.addEventListener('click', async () => {
        const val = String(inpCnb.value || '').trim();
        if (!val) return;
        const p = pack();
        btnSaveCnb.disabled = true;
        btnSaveCnb.textContent = p.btn_saving_secret;
        try {
          const r1 = await fetch('/secrets/cnb_token', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ value: val }),
          });
          if (!r1.ok) throw new Error(p.msg_cnb_save_err);
          await fetch('/secrets/cnb_git_token', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ value: val }),
          }).catch(() => {});
          inpCnb.value = '';
          await refreshSecrets();
          showNotice(p.msg_cnb_saved, 'ok');
          $('init-owner')?.focus();
        } catch (err) {
          showNotice(err instanceof Error ? err.message : p.msg_cnb_save_err, 'err');
        } finally {
          btnSaveCnb.disabled = false;
          btnSaveCnb.textContent = p.btn_save;
        }
      });
    }

    // Tab 2: Create / Zero-CLI Init + Vault isolation toggle
    $('btn-recheck-creds')?.addEventListener('click', () => {
      void refreshSecrets();
    });
    $('init-backend')?.addEventListener('change', () => {
      syncCreateFormUi();
      renderCredBadges();
    });
    $('init-vault-isolated')?.addEventListener('change', () => {
      syncCreateFormUi();
      renderCredBadges();
    });
    $('init-vault-mode')?.addEventListener('change', () => {
      syncCreateFormUi();
    });
    $('init-profile')?.addEventListener('input', () => {
      syncCreateFormUi();
    });
    $('init-vault-scope')?.addEventListener('input', () => {
      vaultScopeManuallyEdited = true;
    });

    $('btn-discover-owner')?.addEventListener('click', async () => {
      const btn = $('btn-discover-owner');
      const ownerEl = $('init-owner');
      const backend = $('init-backend')?.value === 'github' ? 'github' : 'cnb';
      const isIsolated = Boolean($('init-vault-isolated')?.checked);
      if (!btn) return;
      const p = pack();
      if (isIsolated) {
        showNotice(p.msg_discover_iso_hint, 'warn');
        ownerEl?.focus();
        return;
      }
      btn.disabled = true;
      btn.textContent = p.btn_discovering;
      try {
        const res = await rpcCall('ui/discover_owner', { backend }, 25000);
        if (ownerEl && res?.suggestedOwner) ownerEl.value = res.suggestedOwner;
        if (Array.isArray(res?.owners) && res.owners.length > 0) {
          showNotice(p.msg_discovered(res.owners), 'ok');
        }
      } catch (err) {
        showNotice(err instanceof Error ? err.message : String(err), 'err');
      } finally {
        btn.disabled = false;
        btn.textContent = p.btn_discover;
      }
    });

    const initForm = $('panel-init-form');
    const initSubmit = $('btn-init-submit');
    if (initForm && initSubmit) {
      initForm.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const p = pack();
        const backend = $('init-backend')?.value === 'github' ? 'github' : 'cnb';
        const owner = String($('init-owner')?.value || '').trim().replace(/^\/+|\/+$/g, '');
        const repoName = String($('init-repo')?.value || '').trim().replace(/^\/+|\/+$/g, '');
        const profileId = String($('init-profile')?.value || '').trim();
        const cpus = Number($('init-cpus')?.value || 4);
        const resolution = String($('init-resolution')?.value || '1920x1080');
        const isIsolated = Boolean($('init-vault-isolated')?.checked);
        const vaultScope = isIsolated ? String($('init-vault-scope')?.value || '').trim() || deriveScopeSlug(profileId) : 'default';
        const vaultProviderMode = $('init-vault-mode')?.value === 'local-http' ? 'local-http' : 'file-encrypted';
        const vaultTokenEl = $('init-vault-token');
        const vaultPlatformToken = isIsolated && vaultProviderMode === 'file-encrypted' ? String(vaultTokenEl?.value || '').trim() : '';
        const vaultEndpoint = isIsolated && vaultProviderMode === 'local-http' ? String($('init-vault-endpoint')?.value || '').trim() : '';
        const vaultTokenEnv = isIsolated && vaultProviderMode === 'local-http' ? String($('init-vault-token-env')?.value || '').trim() : '';
        const secretsRepo = backend === 'cnb' ? String($('init-secrets-repo')?.value || '').trim() : '';
        const secretsFile = backend === 'cnb' ? String($('init-secrets-file')?.value || '').trim() : '';
        if (!owner || !repoName || !profileId) return;

        if (isIsolated && vaultProviderMode === 'file-encrypted' && !vaultPlatformToken) {
          showNotice(p.msg_need_iso_token, 'warn');
          vaultTokenEl?.focus();
          return;
        }
        if (isIsolated && vaultProviderMode === 'local-http' && !vaultEndpoint) {
          showNotice(p.msg_need_iso_endpoint, 'warn');
          $('init-vault-endpoint')?.focus();
          return;
        }

        initSubmit.disabled = true;
        initSubmit.textContent = p.btn_init_running;
        try {
          if (!isIsolated) {
            await ensureInitSecretsReady();
          }
          const payload = {
            backend,
            owner,
            repoName,
            profileId,
            cpus,
            resolution,
            setDefault: true,
            vaultMode: isIsolated ? 'isolated' : 'inherit',
            ...(isIsolated
              ? {
                  vaultScope,
                  vaultProviderMode,
                  ...(vaultPlatformToken ? { vaultPlatformToken } : {}),
                  ...(vaultEndpoint ? { vaultEndpoint, vaultTokenEnv } : {}),
                }
              : {}),
            ...(backend === 'cnb' && secretsRepo ? { secretsRepo } : {}),
            ...(backend === 'cnb' && secretsFile ? { secretsFile } : {}),
          };
          const res = await rpcCall('ui/init_repo', payload, 90000);
          if (vaultTokenEl) vaultTokenEl.value = '';
          const isoToggle = $('init-vault-isolated');
          if (isoToggle) isoToggle.checked = false;
          vaultScopeManuallyEdited = false;
          selectedProfileId = res?.profileId || profileId;
          await refreshAll();
          setTab('workbench');
          showNotice(
            p.msg_init_done(
              res?.backend || backend,
              res?.repo || `${owner}/${repoName}`,
              selectedProfileId,
              res?.vaultMode === 'isolated' ? res.vaultScope : '',
            ),
            'ok',
          );
        } catch (err) {
          showNotice(err instanceof Error ? err.message : String(err), 'err');
        } finally {
          initSubmit.disabled = false;
          initSubmit.textContent = p.btn_init_submit;
        }
      });
    }

    // Tab 3: Core Dynamic Preferences (immediate save & cross-surface sync)
    const prefBindings = [
      ['pref-backend', 'default_backend', 'str'],
      ['pref-resolution', 'default_resolution', 'str'],
      ['pref-cpus', 'default_cpus', 'num'],
      ['pref-viewer-mode', 'viewer_open_mode', 'str'],
      ['pref-strategy', 'profile_strategy', 'str'],
      ['pref-auto-handoff', 'auto_open_on_handoff', 'bool'],
      ['pref-auto-overlay', 'auto_overlay', 'bool'],
    ];
    for (const [elId, key, kind] of prefBindings) {
      const el = $(elId);
      if (!el) continue;
      el.addEventListener('change', () => {
        const val = kind === 'bool' ? Boolean(el.checked) : kind === 'num' ? Number(el.value) || 4 : el.value;
        kvState[key] = val;
        void savePreferencePatch({ [key]: val });
      });
    }

    // Tab 3: Plugin Home Init & Vault Check
    $('btn-init-home')?.addEventListener('click', async () => {
      const btn = $('btn-init-home');
      if (!btn) return;
      const p = pack();
      btn.disabled = true;
      btn.textContent = p.btn_init_home_busy;
      try {
        const res = await rpcCall('ui/init_plugin_home', {}, 20000);
        pluginHomeInfo = res || pluginHomeInfo;
        pluginHomeStatus = 'ready';
        pluginHomeError = '';
        renderPluginHome();
        showNotice(p.msg_home_inited(res?.path || '~/.clouddive-plugin'), 'ok');
      } catch (err) {
        showNotice(err instanceof Error ? err.message : String(err), 'err');
      } finally {
        btn.disabled = false;
        btn.textContent = p.btn_init_home;
      }
    });

    $('btn-check-vault')?.addEventListener('click', async () => {
      const btn = $('btn-check-vault');
      if (!btn) return;
      btn.disabled = true;
      try {
        const [homeRes, vaultRes] = await Promise.all([
          rpcCall('ui/plugin_home_status', {}, 15000),
          rpcCall('ui/vault_status', {}, 15000),
        ]);
        pluginHomeInfo = homeRes || pluginHomeInfo;
        pluginHomeStatus = 'ready';
        pluginHomeError = '';
        renderPluginHome();
        showNotice(
          pack().msg_vault_checked(
            vaultRes?.provider || 'cindy-vault',
            vaultRes?.mode || 'host-safe-storage',
            Boolean(vaultRes?.healthy),
          ),
          vaultRes?.healthy ? 'ok' : 'warn',
        );
      } catch (err) {
        pluginHomeStatus = 'error';
        pluginHomeError = err instanceof Error ? err.message : String(err);
        renderPluginHome();
        showNotice(err instanceof Error ? err.message : String(err), 'err');
      } finally {
        btn.disabled = false;
      }
    });

    // Clean up BroadcastChannel on unmount / leaving Plugins page
    window.addEventListener('pagehide', () => {
      if (toastTimer) clearTimeout(toastTimer);
      if (scrollTimer) clearTimeout(scrollTimer);
      try {
        bc?.close();
      } catch {}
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
      if (data.type === 'vault-scopes-changed') {
        void refreshPluginHome();
        return;
      }
      if (data.type === 'settings-changed') {
        if (pendingPrefWrites > 0) return;
        void Promise.all([loadKv(), refreshSecrets()]).then(() => Promise.all([refreshStatuses(), refreshPluginHome()]));
      }
    };
  }

  // Cold-load bootstrap: wake brain idempotently & immediately hydrate local, live & plugin home state
  bindEvents();
  void fetch('/wake').catch(() => {});
  void initLocale()
    .then(() => Promise.all([loadKv(), refreshSecrets()]))
    .then(() => Promise.all([refreshStatuses(), refreshPluginHome()]));
})();
