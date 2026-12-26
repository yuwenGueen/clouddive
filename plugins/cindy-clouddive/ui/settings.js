/* global fetch, navigator, document, window */
// CloudDive Cindy Plugin Settings v0.6.0
(function () {
  const shared = window.CloudDiveUiShared || {};
  const deriveScopeSlug = shared.deriveScopeSlug;
  const deriveSecretsFilePlaceholder = shared.deriveSecretsFilePlaceholder;
  const generateStrongToken = shared.generateStrongToken;

  const STRINGS = {
    'zh-CN': {
      sec_backends: 'CNB / GitHub 双后端总览',
      sec_backends_desc: '双后端可同时配置并随时一键无感切换，私有运行仓与加密快照彼此隔离。',
      btn_switch_cnb: '切换默认到 CNB',
      btn_switch_github: '切换默认到 GitHub',
      btn_active_backend: '当前默认后端',
      sec_init: '3 步接入已有私有仓或新建私有仓',
      sec_init_desc: '无需安装任何命令行工具：选 CNB（推荐）或 GitHub → 连一次默认令牌自动复用 → 自动拉取我的组织与私有仓，一键无损接入或新建私有仓。',
      btn_refresh_repos: '拉取我的组织与私有仓',
      mode_attach: '接入已有仓库',
      mode_create: '新建私有仓',
      btn_discover_iso: '用该独立令牌拉取仓库',
      f_secret_adoption: '密钥续接方式',
      f_user_api_token: '粘贴该仓原有 CLOUDDIVE_API_TOKEN',
      ph_user_api_token: '至少 16 位；仅写入本地保险库，不改远端',
      btn_attach_submit: '一键安全接入',
      btn_attach_init_submit: '初始化模板并接入',
      btn_attaching: '正在安全接入…',
      f_owner: '组织 / 用户名 (Owner)',
      btn_discover: '自动识别',
      btn_discovering: '识别中…',
      f_repo_name: '私有仓名称',
      f_cpus: 'CPU 核数',
      f_init_res: '默认分辨率',
      f_secrets_repo: 'CNB 私有密钥仓（默认 <owner>/secrets）',
      f_secrets_file: 'CNB 独立密钥文件名',
      sec_cnb_secrets_adv: '可选：自定义 CNB 密钥仓与独立密钥文件名（默认 clouddive-<id>.yml）',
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
      vault_badge_global: '全局 Vault',
      vault_badge_isolated: (s) => `独立 Vault · ${s}`,
      btn_update_iso_token: '更新局部令牌',
      ph_iso_token: '输入新令牌覆盖该隔离域',
      msg_iso_token_updated: (scope, key) => `✓ 已更新局部独立 Vault「${scope}」中的 ${key}（未影响全局与其他档案）。`,
      msg_need_iso_token: '开启本地独立加密 Vault 时，请填写该隔离域专属平台令牌（绝不借用全局保险库）。',
      msg_need_iso_endpoint: '选择本地回环 HTTP Vault 时，请填写回环服务地址（如 http://127.0.0.1:8200）。',
      pill_home_err: '读取失败',
      scope_default_tag: '全局默认域',
      btn_init_repo: '一键创建并初始化私有仓',
      btn_initializing: '正在建仓并同步密钥…',
      sec_credentials: '云端凭证与加密密钥保险库',
      sec_credentials_desc: '凭证由 Cindy 加密保险库保管，绝不写入 /kv 或日志；保存令牌时自动同步受限方法级建仓/改配绑定。',
      btn_doctor: '运行体检',
      btn_doctor_running: '正在体检…',
      secret_cnb_label: 'CNB 访问令牌 (CNB_TOKEN)',
      secret_cnb_hint: '最省心：资源范围选「全部」，下面授权范围每一行直接把最右边一列点满即可（点「?」看完整示意图）。仅写入 Cindy 加密保险库。',
      secret_cnb_git_upgrade: '已保留旧版令牌；如需一键建仓、读取远端密钥或自动更新 .cnb.yml 核数，请在此重新粘贴保存一次以启用 Git 同步绑定。',
      guide_help_aria: '查看 CNB 令牌权限勾选示例',
      guide_link_trigger: '查看权限勾选示意图',
      guide_modal_title: 'CNB 令牌权限勾选参考',
      guide_modal_tip: 'CNB 权限项可能随时调整，最省心做法：到期时间选永久有效、资源范围选「全部」，下方每一行授权范围直接把最右边一列全点满即可（介意删除权限可跳过 *-delete 项）。',
      guide_zoom_hint_fit: '点击图片可切换放大查看完整细节',
      guide_zoom_hint_zoomed: '当前已放大查看（可滚动平移，点击还原适应宽度）',
      guide_zoom_in: '放大查看',
      guide_zoom_out: '适应宽度',
      guide_open_cnb: '前往 CNB 控制台创建 ↗',
      guide_img_alt: 'CNB 访问令牌权限勾选参考示意图',
      guide_gh_link_trigger: '查看 PAT 创建示意图',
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
      f_ai_provider: '模型供应商 (Provider)',
      f_ai_model: '模型名称 (Model)',
      f_ai_base_url: 'Base URL（可选）',
      f_ai_vision_model: '视觉模型（可选）',
      f_ai_api_key: '模型 API Key（仅加密存本机 default Vault，绝不写入 /kv 或云仓）',
      f_ai_iso_key: '专属模型 API Key（仅存该独立 Vault）',
      confirm_iso_inherit_global: '确认授权该隔离档案跨域读取全局 default Vault 的 AI 模型密钥',
      ph_ai_api_key: '输入新 Key（留空保留已存密钥）',
      sec_hybrid_ai: '宿主半云模式（Hybrid）与全局 AI 模型网关',
      sec_hybrid_ai_desc: '全局模型 API Key 仅加密保存在本机 ~/.clouddive-plugin/vaults/default/secrets.enc（0600 + AES-256-GCM），开机自动以纯内存模式热注入容器，云端私有仓彻底零模型密钥。',
      pill_ai_key_set: '已存本机密钥',
      pill_ai_key_unset: '未设密钥',
      pill_ai_key_cnb: 'CNB 内置免密',
      pref_hybrid_mode: '启用宿主半云模式（Hybrid · 锁定云端纯内存托管，不写云端密钥仓；关闭可切回纯云模式）',
      pref_hybrid_hide_chat: '隐藏云端内置聊天抽屉（防侧栏对话套娃，释放 100% 画布；取消勾选可随时呼出）',
      pref_hybrid_compact_bar: '启用精简云端顶栏（保留地址栏、标签、分辨率与交还按钮，隐藏冗余外层控件）',
      pref_global_ai_enabled: '开启全局 AI 模型配置（开机自动以纯内存模式热注入运行中云桌面）',
      pref_ai_inject_boot: '每次云桌面唤醒就绪后自动内存注入（injectOnBoot）',
      btn_save_ai: '保存全局模型配置',
      btn_saving_ai: '保存中…',
      btn_sync_running: '立即同步到运行中云桌面',
      btn_syncing_running: '同步中…',
      btn_clear_key: '清除已存密钥',
      btn_close: '关闭',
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
      sec_init: '3-Step Attach Existing or Create Private Repo',
      sec_init_desc: 'Zero CLI required: choose CNB (recommended) or GitHub → connect token once (reused by default) → auto-discover your orgs & private repos to attach safely or create a new one.',
      btn_refresh_repos: 'Fetch Orgs & Private Repos',
      mode_attach: 'Attach Existing',
      mode_create: 'Create New Private',
      btn_discover_iso: 'Fetch Repos w/ Token',
      f_secret_adoption: 'Secret Adoption Mode',
      f_user_api_token: 'Paste existing CLOUDDIVE_API_TOKEN',
      ph_user_api_token: '>= 16 chars; stored locally only, remote untouched',
      btn_attach_submit: 'Attach Safely',
      btn_attach_init_submit: 'Initialize & Attach',
      btn_attaching: 'Attaching…',
      f_owner: 'Owner / Org',
      btn_discover: 'Auto-Detect',
      btn_discovering: 'Detecting…',
      f_repo_name: 'Private Repo Name',
      f_cpus: 'CPU Cores',
      f_init_res: 'Default Resolution',
      f_secrets_repo: 'CNB Secrets Repo (default <owner>/secrets)',
      f_secrets_file: 'CNB Independent Secrets File',
      sec_cnb_secrets_adv: 'Optional: Custom CNB Secrets Repo & Filename (default clouddive-<id>.yml)',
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
      vault_badge_global: 'Global Vault',
      vault_badge_isolated: (s) => `Isolated Vault · ${s}`,
      btn_update_iso_token: 'Update Scoped Token',
      ph_iso_token: 'Enter new token for this isolated scope',
      msg_iso_token_updated: (scope, key) => `✓ Updated ${key} in isolated Vault '${scope}' (global & other scopes untouched).`,
      msg_need_iso_token: 'Please enter the dedicated platform token for this isolated encrypted Vault (global Vault is never borrowed).',
      msg_need_iso_endpoint: 'Please enter a loopback HTTP Vault endpoint (e.g. http://127.0.0.1:8200).',
      pill_home_err: 'Read Error',
      scope_default_tag: 'Global Default',
      btn_init_repo: 'One-Click Create & Initialize Private Repo',
      btn_initializing: 'Provisioning & syncing secrets…',
      sec_credentials: 'Cloud Credentials & Encryption Vault',
      sec_credentials_desc: 'Secrets stay in Cindy’s encrypted vault and never enter /kv or logs; saving mirrors method-scoped Node bindings for zero-CLI setup.',
      btn_doctor: 'Run Doctor',
      btn_doctor_running: 'Checking…',
      secret_cnb_label: 'CNB Token (CNB_TOKEN)',
      secret_cnb_hint: 'Easiest setup: choose "All" resources and select the rightmost option on every permission row (click "?" for the visual guide). Saved only to Cindy encrypted vault.',
      secret_cnb_git_upgrade: 'Legacy token retained. Re-save once here to enable zero-CLI Git bootstrap, remote secret inspection, and automatic .cnb.yml CPU patching.',
      guide_help_aria: 'View CNB token permission guide',
      guide_link_trigger: 'View permission guide',
      guide_modal_title: 'CNB Token Permission Guide',
      guide_modal_tip: 'CNB permission items may change anytime. Easiest setup: set expiration to never expire, choose "All" resources, and select the rightmost option on every permission row below (skip *-delete rows if you prefer no delete scopes).',
      guide_zoom_hint_fit: 'Click the image to zoom in for full detail',
      guide_zoom_hint_zoomed: 'Zoomed in (scroll to pan, click to fit width)',
      guide_zoom_in: 'Zoom In',
      guide_zoom_out: 'Fit Width',
      guide_open_cnb: 'Open CNB Token Console ↗',
      guide_img_alt: 'CNB access token permission checklist reference screenshot',
      guide_gh_link_trigger: 'View PAT Visual Guide',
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
      f_ai_provider: 'AI Provider',
      f_ai_model: 'Model ID',
      f_ai_base_url: 'Base URL (optional)',
      f_ai_vision_model: 'Vision Model (optional)',
      f_ai_api_key: 'Model API Key (encrypted in local default Vault; never in /kv or cloud repos)',
      f_ai_iso_key: 'Dedicated API Key (stored only in isolated Vault)',
      confirm_iso_inherit_global: 'Confirm allowing this isolated profile to read the global default Vault AI key',
      ph_ai_api_key: 'Paste new key (leave blank to keep existing)',
      sec_hybrid_ai: 'Host Hybrid Mode & Global AI Model Gateway',
      sec_hybrid_ai_desc: 'Global AI API key stays encrypted locally in ~/.clouddive-plugin/vaults/default/secrets.enc (0600 + AES-256-GCM) and hot-injects into container RAM on boot—zero model keys in cloud repos.',
      pill_ai_key_set: 'Local Key Saved',
      pill_ai_key_unset: 'No Key',
      pill_ai_key_cnb: 'CNB Built-in',
      pref_hybrid_mode: 'Enable Host Hybrid Mode (lock memory-only chat policy; turn off for pure cloud mode)',
      pref_hybrid_hide_chat: 'Hide cloud built-in chat drawer (avoid nested chat; uncheck anytime to show)',
      pref_hybrid_compact_bar: 'Compact cloud top bar (keep URL, tabs, resolution & handoff; hide redundant outer chrome)',
      pref_global_ai_enabled: 'Enable Global AI Model (auto memory-only hot injection on desktop wake)',
      pref_ai_inject_boot: 'Inject automatically whenever desktop wakes (injectOnBoot)',
      btn_save_ai: 'Save Global AI Config',
      btn_saving_ai: 'Saving…',
      btn_sync_running: 'Sync Running Desktops Now',
      btn_syncing_running: 'Syncing…',
      btn_clear_key: 'Clear Saved Key',
      btn_close: 'Close',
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
  let lastPluginHomeError = '';
  let initScopeManuallyEdited = false;
  let setWizardMode = 'create';
  let setDiscoveryCache = { cnb: null, github: null };
  let setSelectedAttachSlug = '';
  let setSelectedInspect = null;
  let setInspecting = false;
  let setUserPickedRepo = false;
  let setUserPickedOwner = false;
  const setDiscoverGuard = shared.createRequestGuard();
  const setInspectGuard = shared.createRequestGuard();
  let kvState = {
    default_backend: 'cnb',
    default_resolution: '1920x1080',
    default_cpus: 4,
    viewer_open_mode: 'sidebar',
    auto_open_on_handoff: true,
    profile_strategy: 'default',
    auto_overlay: true,
    hybrid_mode_enabled: true,
    hybrid_embedded_chat: 'hidden',
    hybrid_compact_bar: true,
    global_ai: { enabled: false, provider: 'qwen', baseUrl: '', model: 'qwen-plus', visionModel: '', injectOnBoot: true },
    defaultProfileId: '',
    profiles: [],
  };
  let toastTimer = null;
  let setAiKeyConfigured = false;
  let setAiKeyMeta = { exists: false, pushable: false, needsResave: false, unverified: false, blocked: false, errorCode: '', error: '' };
  const AI_PROVIDER_DEFAULTS = {
    qwen: { model: 'qwen-plus', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
    deepseek: { model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com/v1' },
    ark: { model: '', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' },
    zhipu: { model: 'glm-4.5', baseUrl: 'https://open.bigmodel.cn/api/paas/v4' },
    openai: { model: 'gpt-4o-mini', baseUrl: 'https://api.openai.com/v1' },
    gemini: { model: 'gemini-2.5-flash', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
    openrouter: { model: 'anthropic/claude-3.5-sonnet', baseUrl: 'https://openrouter.ai/api/v1' },
    cnb: { model: 'hunyuan-a13b', baseUrl: '' },
    custom: { model: '', baseUrl: '' },
  };

  function isZh() {
    return /^zh\b/i.test(locale);
  }

  function langPack() {
    return isZh() ? STRINGS['zh-CN'] : STRINGS.en;
  }

  const setGuideModal = shared.createGuideModalController({
    getPack: langPack,
    isZh,
    anchorToTrigger: true,
  });

  function applyI18n() {
    const pack = langPack();
    document.documentElement.lang = isZh() ? 'zh-CN' : 'en';
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      const k = el.getAttribute('data-i18n');
      if (typeof pack[k] === 'string') el.textContent = pack[k];
    });
    document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
      const k = el.getAttribute('data-i18n-placeholder');
      if (typeof pack[k] === 'string') el.setAttribute('placeholder', pack[k]);
    });
    document.querySelectorAll('.cd-help-btn[data-open-cnb-guide]').forEach((btn) => {
      btn.setAttribute('aria-label', pack.guide_help_aria);
      btn.setAttribute('title', pack.guide_help_aria);
    });
    const closeGuideBtn = document.getElementById('btn-close-cnb-guide');
    if (closeGuideBtn) {
      closeGuideBtn.setAttribute('aria-label', pack.btn_close);
      closeGuideBtn.setAttribute('title', pack.btn_close);
    }
    const guideImg = document.getElementById('cnb-guide-img');
    if (guideImg) guideImg.setAttribute('alt', pack.guide_img_alt);
    setGuideModal.refreshLocale();
    syncSetGlobalAiUi();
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

  const rpcClient = shared.createRpcClient({
    prefix: 'set',
    isZh,
    onBroadcast(data) {
      if (data.type === 'locale-changed' && data.context) {
        locale = data.context.uiLocale || data.context.locale || locale;
        applyI18n();
        void refreshSecrets();
        return;
      }
      if (data.type === 'vault-scopes-changed') {
        void refreshPluginHome();
        return;
      }
      if (data.type === 'settings-changed') {
        void Promise.all([loadKv(), refreshSetAiStatus()]);
      }
    },
  });
  const rpcCall = rpcClient.rpcCall;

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
    const onboardingDetails = document.getElementById('set-onboarding-details');
    if (onboardingDetails && !onboardingDetails.dataset.userToggled) {
      onboardingDetails.open = profiles.length === 0;
    }
    const btnQuickStart = document.getElementById('btn-set-quick-start');
    if (btnQuickStart) {
      const defB = kvState.default_backend === 'github' ? 'github' : 'cnb';
      const credsOk = defB === 'github' ? ghCredOk : (cnbTokenOk && cnbGitOk);
      const qsDecision = typeof shared.computeQuickStartDecision === 'function'
        ? shared.computeQuickStartDecision({
            backend: defB,
            credsReady: credsOk,
            discovery: setDiscoveryCache[defB] || null,
            selectedOwner: setUserPickedOwner ? String(document.getElementById('init-owner')?.value || '').trim() : '',
            selectedRepo: setUserPickedRepo ? (setSelectedAttachSlug || '') : '',
            userPickedOwner: setUserPickedOwner,
            userPickedRepo: setUserPickedRepo,
            isZh: /^zh\b/i.test(locale),
          })
        : null;
      const showQs = profiles.length === 0 && Boolean(qsDecision?.canOneClick);
      btnQuickStart.hidden = !showQs;
      if (showQs && qsDecision?.buttonLabel) btnQuickStart.textContent = qsDecision.buttonLabel;
    }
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
      if (!resp.ok) return { ok: false, error: `HTTP ${resp.status}` };
      const list = await resp.json();
      if (!Array.isArray(list)) return { ok: false, error: 'Invalid /secrets payload' };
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
      return { ok: true, map: secretsStatus };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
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
    const mirror = SECRET_MIRRORS[key] || '';
    const pairRes = await shared.saveSecretPair(key, mirror, val, { isZh: isZh() });
    await refreshSecrets();
    if (!pairRes.ok) {
      const initOutput = document.getElementById('init-output');
      if (initOutput) {
        initOutput.hidden = false;
        initOutput.className = 'cd-banner cd-banner-err';
        initOutput.textContent = pairRes.error || `Failed to save ${key}`;
      }
      showToast(pairRes.error || `Failed to save ${key}`);
      return false;
    }
    const inp = document.getElementById(`input-${key}`);
    if (inp) inp.value = '';
    return true;
  }

  async function deleteSecret(key) {
    const resp = await fetch(`/secrets/${encodeURIComponent(key)}`, { method: 'DELETE' });
    const mirror = SECRET_MIRRORS[key];
    if (mirror) await fetch(`/secrets/${encodeURIComponent(mirror)}`, { method: 'DELETE' }).catch(() => {});
    if (resp.ok) await refreshSecrets();
  }

  let pendingOpsInspectItems = null;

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
    const hasPendingOps =
      (kvState._bootstrapPending && Object.keys(kvState._bootstrapPending).length > 0) ||
      (kvState._launchPending && Object.keys(kvState._launchPending).length > 0);
    if (hasPendingOps) {
      try {
        const insp = await rpcCall('ui/reconcile_pending_op', { action: 'inspect' }, 10000);
        pendingOpsInspectItems = Array.isArray(insp?.items) ? insp.items : null;
      } catch {
        pendingOpsInspectItems = null;
      }
    } else {
      pendingOpsInspectItems = null;
    }
    syncPrefsForm();
    renderBackendSummary();
    renderPendingOps();
    renderProfiles();
    if (typeof renderPluginHomeState === 'function') renderPluginHomeState();
  }

  function renderPendingOps() {
    const box = document.getElementById('pending-ops-box');
    if (!box) return;
    box.textContent = '';
    const now = Date.now();
    const stuck = [];
    if (Array.isArray(pendingOpsInspectItems)) {
      for (const item of pendingOpsInspectItems) {
        if (!item || typeof item !== 'object') continue;
        const needsRec =
          item.reconcileRequired === true ||
          item.devcontainerWriteReconcileRequired === true ||
          (Number(item.expiresAt || 0) <= now && item.postSent === true);
        if (needsRec) {
          stuck.push(item);
        }
      }
    } else {
      for (const field of ['_bootstrapPending', '_launchPending']) {
        const map = kvState[field] && typeof kvState[field] === 'object' ? kvState[field] : {};
        for (const [k, item] of Object.entries(map)) {
          if (!item || typeof item !== 'object') continue;
          const needsRec = item.reconcileRequired === true || (Number(item.expiresAt || 0) <= now && item.postSent === true);
          if (needsRec) {
            stuck.push({ field, lockKey: item.lockKey || k, ...item });
          }
        }
      }
    }
    if (stuck.length === 0) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    const zh = isZh();
    for (const op of stuck) {
      const card = document.createElement('div');
      card.className = 'cd-banner cd-banner-warn';
      card.dataset.reconcileLockKey = op.lockKey;

      const isDevcontainerReconcile =
        op.field === '_bootstrapPending' &&
        (op.devcontainerWriteReconcileRequired === true ||
          op.stage === 'devcontainer_reconcile_required' ||
          op.stage === 'putting_github_devcontainer');

      const msg = document.createElement('div');
      msg.textContent = isDevcontainerReconcile
        ? (zh
          ? `模板写入待对账：${op.repo || op.lockKey}（stage=${op.stage}）。前次写入 .devcontainer/devcontainer.json 回执缺失或结果未知，禁止直接解除锁定；请点击「核验模板并同步对账」验证远端可信模板并同步收敛隔离域与锁定状态。`
          : `Template write reconcile required: ${op.repo || op.lockKey} (stage=${op.stage}). Plain clear is disabled; run Verify Template & Reconcile to verify remote template SHA and converge both journal and lock.`)
        : (zh
          ? `待对账锁定：${op.repo || op.lockKey}（${op.field === '_launchPending' ? '启动' : '建仓/引导'} · stage=${op.stage || 'reconcile_required'}）。请先点「自动核验对账」，若已确认远端无冲突可勾选后解除锁定。`
          : `Reconcile required: ${op.repo || op.lockKey} (${op.field === '_launchPending' ? 'launch' : 'bootstrap'} · stage=${op.stage || 'reconcile_required'}). Run Reconcile first or confirm and clear.`);
      card.appendChild(msg);

      const actRow = document.createElement('div');
      actRow.className = 'cd-banner-actions';

      if (isDevcontainerReconcile) {
        const btnDcRec = document.createElement('button');
        btnDcRec.type = 'button';
        btnDcRec.className = 'cd-btn cd-btn-primary cd-btn-sm';
        btnDcRec.dataset.reconcileAction = 'reconcile_devcontainer';
        btnDcRec.textContent = zh ? '核验模板并同步对账' : 'Verify Template & Reconcile';
        btnDcRec.addEventListener('click', async () => {
          btnDcRec.disabled = true;
          try {
            const res = await rpcCall(
              'ui/reconcile_pending_op',
              {
                action: 'reconcile_devcontainer',
                field: op.field,
                lockKey: op.lockKey,
                opId: op.opId,
                generation: op.generation,
                repo: op.repo || '',
                branch: op.branch || 'main',
                expectedRepoStableId: op.repoStableId || '',
                vaultScope: op.vaultScope || '',
              },
              25000,
            );
            await loadKv();
            const banner = document.getElementById('profile-banner');
            if (banner) {
              banner.hidden = false;
              banner.className = 'cd-banner cd-banner-ok';
              banner.textContent = zh
                ? `✓ 已核验远端模板（SHA ${String(res?.templateSha || '').slice(0, 12)}）并同步收敛锁定，可重新继续初始化。`
                : `✓ Verified remote template (${String(res?.templateSha || '').slice(0, 12)}) and converged lock; ready to resume init.`;
            }
          } catch (err) {
            showToast(err instanceof Error ? err.message : String(err));
          } finally {
            btnDcRec.disabled = false;
          }
        });
        actRow.appendChild(btnDcRec);
      } else {
        const btnRec = document.createElement('button');
        btnRec.type = 'button';
        btnRec.className = 'cd-btn cd-btn-primary cd-btn-sm';
        btnRec.textContent = zh ? '自动核验对账' : 'Auto Reconcile';
        btnRec.addEventListener('click', async () => {
          btnRec.disabled = true;
          try {
            const res = await rpcCall(
              'ui/reconcile_pending_op',
              { action: 'reconcile', field: op.field, lockKey: op.lockKey, opId: op.opId, generation: op.generation },
              25000,
            );
            await loadKv();
            const banner = document.getElementById('profile-banner');
            if (banner) {
              banner.hidden = false;
              banner.className = `cd-banner ${res?.reconciled ? 'cd-banner-ok' : 'cd-banner-warn'}`;
              banner.textContent = res?.reconciled
                ? (zh ? `✓ 已自动对账并解除锁定（${res.reason || 'ok'}）。` : `✓ Reconciled and cleared lock (${res.reason || 'ok'}).`)
                : (zh ? `远端状态仍需人工确认（${res?.reason || 'unconfirmed'}）；请核对平台后手动解除。` : `Remote state still needs manual check (${res?.reason || 'unconfirmed'}).`);
            }
          } catch (err) {
            showToast(err instanceof Error ? err.message : String(err));
          } finally {
            btnRec.disabled = false;
          }
        });
        actRow.appendChild(btnRec);

        const cbWrap = document.createElement('label');
        cbWrap.className = 'cd-check';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        const cbTxt = document.createElement('span');
        cbTxt.textContent = zh ? '已核对远端无重复实例/仓库' : 'Verified remote platform state';
        cbWrap.appendChild(cb);
        cbWrap.appendChild(cbTxt);
        actRow.appendChild(cbWrap);

        const btnClear = document.createElement('button');
        btnClear.type = 'button';
        btnClear.className = 'cd-btn cd-btn-ghost cd-btn-sm';
        btnClear.disabled = true;
        btnClear.textContent = zh ? '解除锁定' : 'Clear Lock';
        cb.addEventListener('change', () => { btnClear.disabled = !cb.checked; });
        btnClear.addEventListener('click', async () => {
          if (!cb.checked) return;
          btnClear.disabled = true;
          try {
            await rpcCall(
              'ui/reconcile_pending_op',
              { action: 'clear', field: op.field, lockKey: op.lockKey, opId: op.opId, generation: op.generation, confirmCheckedRemote: true },
              20000,
            );
            await loadKv();
            showToast(zh ? '✓ 已解除待对账锁定' : '✓ Cleared pending lock');
          } catch (err) {
            showToast(err instanceof Error ? err.message : String(err));
          } finally {
            btnClear.disabled = !cb.checked;
          }
        });
        actRow.appendChild(btnClear);
      }

      card.appendChild(actRow);
      box.appendChild(card);
    }
  }

  async function applyProfileMutation(payload, { notifyToast = true } = {}) {
    const res = await rpcCall('ui/mutate_profiles', payload, 25000);
    if (!res || res.ok !== true) {
      throw new Error(res?.error || (isZh() ? '保存档案变更失败' : 'Failed to mutate profiles'));
    }
    if (Array.isArray(res.profiles)) kvState.profiles = res.profiles;
    if (typeof res.defaultProfileId === 'string') kvState.defaultProfileId = res.defaultProfileId;
    if (res.default_backend === 'cnb' || res.default_backend === 'github') kvState.default_backend = res.default_backend;
    if (notifyToast) showToast(langPack().saved_toast);
    return res;
  }

  function deriveSettingsProfileId(backend, slugOrLeaf) {
    return shared.deriveRepoProfileId(
      backend,
      slugOrLeaf,
      (Array.isArray(kvState.profiles) ? kvState.profiles : []).map((x) => x.id),
    );
  }

  function syncSetGlobalAiUi() {
    const pack = langPack();
    const ai = kvState.global_ai && typeof kvState.global_ai === 'object' ? kvState.global_ai : {};
    const prov = String(ai.provider || 'qwen');
    const enEl = document.getElementById('set-ai-enabled');
    const provEl = document.getElementById('set-ai-provider');
    const modEl = document.getElementById('set-ai-model');
    const baseEl = document.getElementById('set-ai-base-url');
    const visEl = document.getElementById('set-ai-vision-model');
    const bootEl = document.getElementById('set-ai-inject-boot');
    const keyWrap = document.getElementById('set-ai-key-wrap');
    const pill = document.getElementById('pill-set-ai-key');
    const clearBtn = document.getElementById('btn-set-clear-ai-key');
    if (enEl) enEl.checked = Boolean(ai.enabled);
    if (provEl) provEl.value = prov;
    if (modEl && document.activeElement !== modEl) {
      modEl.value = ai.model || '';
      modEl.placeholder = AI_PROVIDER_DEFAULTS[prov]?.model || 'model-id';
    }
    if (baseEl && document.activeElement !== baseEl) {
      baseEl.value = ai.baseUrl || '';
      baseEl.placeholder = AI_PROVIDER_DEFAULTS[prov]?.baseUrl || 'https://...';
    }
    if (visEl && document.activeElement !== visEl) visEl.value = ai.visionModel || '';
    if (bootEl) bootEl.checked = ai.injectOnBoot !== false;
    if (keyWrap) keyWrap.hidden = prov === 'cnb';
    if (pill) {
      if (prov === 'cnb') {
        pill.className = 'cd-pill cd-pill-ok';
        pill.textContent = pack.pill_ai_key_cnb;
      } else if (setAiKeyMeta.errorCode && (setAiKeyMeta.unverified || setAiKeyMeta.needsResave || setAiKeyMeta.blocked || !setAiKeyMeta.pushable)) {
        pill.className = 'cd-pill cd-pill-warn';
        pill.textContent = isZh()
          ? `需重新保存 (${setAiKeyMeta.errorCode})`
          : `Re-save required (${setAiKeyMeta.errorCode})`;
      } else {
        pill.className = `cd-pill ${setAiKeyConfigured ? 'cd-pill-ok' : ''}`;
        pill.textContent = setAiKeyConfigured ? pack.pill_ai_key_set : pack.pill_ai_key_unset;
      }
    }
    if (clearBtn) clearBtn.hidden = !(setAiKeyConfigured || setAiKeyMeta.exists || setAiKeyMeta.unverified);
  }

  async function refreshSetAiStatus() {
    try {
      const res = await rpcCall('ui/get_ai_config', {}, 15000);
      if (res && res.ok) {
        setAiKeyConfigured = Boolean(res.keyConfigured);
        setAiKeyMeta = {
          exists: Boolean(res.exists),
          pushable: Boolean(res.pushable),
          needsResave: Boolean(res.needsResave),
          unverified: Boolean(res.unverified),
          blocked: Boolean(res.blocked),
          errorCode: String(res.errorCode || ''),
          error: String(res.error || ''),
        };
        if (res.global_ai && typeof res.global_ai === 'object') {
          kvState.global_ai = res.global_ai;
        }
        syncSetGlobalAiUi();
      }
    } catch {}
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
    const hm = document.getElementById('pref-hybridMode');
    const hybridOn = kvState.hybrid_mode_enabled !== false;
    if (hm) hm.checked = hybridOn;
    const hc = document.getElementById('pref-hybridHideChat');
    if (hc) {
      hc.checked = kvState.hybrid_embedded_chat !== 'visible';
      hc.disabled = !hybridOn;
    }
    const hb = document.getElementById('pref-hybridCompactBar');
    if (hb) {
      hb.checked = kvState.hybrid_compact_bar !== false;
      hb.disabled = !hybridOn;
    }
    syncSetGlobalAiUi();
  }

  function syncSetAttachAiOverrideUi() {
    const isIso = Boolean(document.getElementById('init-vault-isolated')?.checked);
    shared.syncIsolatedAiPolicyControl({
      isIso,
      modeEl: document.getElementById('set-attach-ai-override-mode'),
      customBox: document.getElementById('set-attach-ai-override-custom'),
      confirmWrap: document.getElementById('set-attach-allow-global-inherit-wrap'),
      confirmCheckbox: document.getElementById('set-attach-allow-global-inherit'),
    });
  }

  function syncInitBackendVisibility() {
    const pack = langPack();
    const isGh = document.getElementById('init-backend')?.value === 'github';
    const isIso = Boolean(document.getElementById('init-vault-isolated')?.checked);
    const vMode = document.getElementById('init-vault-mode')?.value === 'local-http' ? 'local-http' : 'file-encrypted';

    const cnbDetails = document.getElementById('init-cnb-secrets-details');
    if (cnbDetails) cnbDetails.hidden = isGh;

    const isoBox = document.getElementById('init-vault-config');
    if (isoBox) isoBox.hidden = !isIso;

    const tokWrap = document.getElementById('init-vault-token-wrap');
    const tokLabel = document.getElementById('init-vault-token-label');
    const isoGuideBtn = document.getElementById('btn-cnb-guide-iso');
    const epWrap = document.getElementById('init-vault-endpoint-wrap');
    const envWrap = document.getElementById('init-vault-token-env-wrap');
    if (tokWrap) tokWrap.hidden = vMode !== 'file-encrypted';
    if (epWrap) epWrap.hidden = vMode !== 'local-http';
    if (envWrap) envWrap.hidden = vMode !== 'local-http';
    if (tokLabel) tokLabel.textContent = isGh ? pack.f_vault_token_gh : pack.f_vault_token_cnb;
    if (isoGuideBtn) {
      isoGuideBtn.hidden = false;
      isoGuideBtn.dataset.openGuide = isGh ? 'github-pat' : 'cnb-token';
    }
    const ownerGuideBtn = document.getElementById('btn-set-cnb-owner-guide');
    if (ownerGuideBtn) ownerGuideBtn.hidden = isGh;

    shared.syncIsolatedAiPolicyControl({
      isIso,
      modeEl: document.getElementById('set-init-ai-override-mode'),
      customBox: document.getElementById('set-init-ai-override-custom'),
      confirmWrap: document.getElementById('set-init-allow-global-inherit-wrap'),
      confirmCheckbox: document.getElementById('set-init-allow-global-inherit'),
    });
    syncSetAttachAiOverrideUi();

    const activeProfVal =
      setWizardMode === 'attach'
        ? String(document.getElementById('set-attach-profile-id')?.value || '').trim()
        : String(document.getElementById('init-profile-id')?.value || '').trim();
    const scopeEl = document.getElementById('init-vault-scope');
    if (scopeEl && !initScopeManuallyEdited) {
      scopeEl.value = deriveScopeSlug(activeProfVal || 'cindy-desktop');
    }
    const sfEl = document.getElementById('init-secrets-file');
    if (sfEl) sfEl.placeholder = deriveSecretsFilePlaceholder(String(document.getElementById('init-profile-id')?.value || '').trim() || 'cindy-desktop');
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

      const isIso = p.vaultMode === 'isolated' && Boolean(p.vaultScope);
      const vaultPill = document.createElement('span');
      vaultPill.className = `cd-pill ${isIso ? 'cd-pill-iso' : ''}`;
      vaultPill.textContent = isIso ? pack.vault_badge_isolated(p.vaultScope) : pack.vault_badge_global;
      title.appendChild(vaultPill);

      if (p.id === kvState.defaultProfileId) {
        const defPill = document.createElement('span');
        defPill.className = 'cd-pill cd-pill-ok';
        defPill.textContent = pack.pill_default;
        title.appendChild(defPill);
      }

      const isPendingSecrets = Boolean(p.pendingSecretsSync?.required === true);
      if (isPendingSecrets) {
        const pendPill = document.createElement('span');
        pendPill.className = 'cd-pill cd-pill-warn';
        pendPill.textContent = isZh() ? '待补齐密钥 · 已锁出站' : 'Secrets Pending · Locked';
        title.appendChild(pendPill);
      } else if (p.secretBindingUnverified === true) {
        const unvPill = document.createElement('span');
        unvPill.className = 'cd-pill cd-pill-warn';
        unvPill.textContent = isZh() ? '密钥未核验' : 'Secret Unverified';
        title.appendChild(unvPill);
      }

      const effCpus = Number(p.cpus || kvState.default_cpus || 4);
      const sub = document.createElement('div');
      sub.className = 'cd-profile-sub';
      const parts = [
        p.repo,
        p.branch && p.branch !== 'main' ? `@${p.branch}` : '',
        `${effCpus}c${isGh ? ` (${p.machine || mapGithubSkuLabel(effCpus)})` : ''}`,
        p.resolution || kvState.default_resolution || '1920x1080',
        !isGh && p.secretsFile ? `secrets: ${p.secretsFile}` : '',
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
          btnDef.disabled = true;
          try {
            await applyProfileMutation({ action: 'set_default', profileId: p.id });
            syncPrefsForm();
            renderBackendSummary();
            renderProfiles();
          } catch (err) {
            showToast(err instanceof Error ? err.message : String(err));
          } finally {
            btnDef.disabled = false;
          }
        });
        acts.appendChild(btnDef);
      }

      let isoFormEl = null;
      if (isIso) {
        const btnIsoTok = document.createElement('button');
        btnIsoTok.type = 'button';
        btnIsoTok.className = 'cd-btn cd-btn-ghost cd-btn-sm';
        btnIsoTok.textContent = pack.btn_update_iso_token;
        acts.appendChild(btnIsoTok);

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
        inp.placeholder = pack.ph_iso_token;

        const saveBtn = document.createElement('button');
        saveBtn.type = 'submit';
        saveBtn.className = 'cd-btn cd-btn-primary cd-btn-sm';
        saveBtn.textContent = pack.btn_save;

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
            await rpcCall('ui/vault_set_secret', { scope: p.vaultScope, key: keySel.value, value: val }, 20000);
            inp.value = '';
            isoFormEl.hidden = true;
            const banner = document.getElementById('profile-banner');
            if (banner) {
              banner.hidden = false;
              banner.className = 'cd-banner cd-banner-ok';
              banner.textContent = pack.msg_iso_token_updated(p.vaultScope, keySel.value);
            }
            void refreshPluginHome();
          } catch (err) {
            const banner = document.getElementById('profile-banner');
            if (banner) {
              banner.hidden = false;
              banner.className = 'cd-banner cd-banner-err';
              banner.textContent = err instanceof Error ? err.message : String(err);
            }
          } finally {
            saveBtn.disabled = false;
          }
        });
      }

      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'cd-btn cd-btn-danger cd-btn-sm';
      btnDel.textContent = pack.btn_delete;
      btnDel.addEventListener('click', async () => {
        btnDel.disabled = true;
        try {
          await applyProfileMutation({ action: 'delete', profileId: p.id });
          renderBackendSummary();
          renderProfiles();
        } catch (err) {
          showToast(err instanceof Error ? err.message : String(err));
        } finally {
          btnDel.disabled = false;
        }
      });
      acts.appendChild(btnDel);

      row.appendChild(meta);
      row.appendChild(acts);
      if (isoFormEl) row.appendChild(isoFormEl);

      // P0-8: Real interactive pendingSecretsSync unlock card passing exact pendingOpId / pendingGeneration / repoStableId / credentialSource / vaultScope!
      if (isPendingSecrets) {
        const ps = p.pendingSecretsSync || {};
        const zh = isZh();
        const unlockBox = document.createElement('div');
        unlockBox.className = 'cd-banner cd-banner-warn cd-pending-unlock-box';
        unlockBox.dataset.pendingUnlockProfile = p.id;

        const credSrc = ps.credentialSource || (isIso ? 'isolated-vault' : 'global-vault');
        const vScope = ps.vaultScope || (isIso ? p.vaultScope : 'default');
        const secretsUrl = ps.secretsUrl || (isGh ? `https://github.com/${p.repo}/settings/secrets/codespaces` : '');

        const intro = document.createElement('div');
        intro.textContent = zh
          ? `密钥同步待补齐：目标私有仓 ${p.repo}（凭证源：${credSrc} / Vault 域：${vScope}）。因平台不自动覆写 CLOUDDIVE_ARCHIVE_KEY，请在完成平台密钥配置后勾选下方全部确认项并点击核验解锁。`
          : `Pending secrets sync for ${p.repo} (credentialSource: ${credSrc} / vaultScope: ${vScope}). Configure secrets on the platform, check all boxes below, and verify to unlock.`;
        unlockBox.appendChild(intro);

        if (secretsUrl) {
          const linkRow = document.createElement('div');
          linkRow.className = 'cd-link-row';
          const link = document.createElement('a');
          link.className = 'cd-link';
          link.href = secretsUrl;
          link.textContent = zh ? `前往 ${p.repo} 配置 Codespaces Secrets ↗` : `Open Codespaces Secrets for ${p.repo} ↗`;
          linkRow.appendChild(link);
          unlockBox.appendChild(linkRow);
        }

        const checksWrap = document.createElement('div');
        checksWrap.className = 'cd-pending-checks';
        const mkCheck = (key, labelText) => {
          const lbl = document.createElement('label');
          lbl.className = 'cd-check';
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.dataset.pendingCheck = key;
          cb.dataset.profileId = p.id;
          const sp = document.createElement('span');
          sp.textContent = labelText;
          lbl.appendChild(cb);
          lbl.appendChild(sp);
          checksWrap.appendChild(lbl);
          return cb;
        };
        const cbRepo = mkCheck('confirmTargetRepo', zh ? `已确认目标私有仓为 ${p.repo}` : `Confirmed target private repo is ${p.repo}`);
        const cbApi = mkCheck('confirmApiTokenConfigured', zh ? '已确认 CLOUDDIVE_API_TOKEN 已与本机凭证源一致配置' : 'Confirmed CLOUDDIVE_API_TOKEN matches local credential source');
        const cbArch = mkCheck('confirmArchiveKeyConfigured', zh ? '已确认 CLOUDDIVE_ARCHIVE_KEY 已在平台配置完成' : 'Confirmed CLOUDDIVE_ARCHIVE_KEY is configured on platform');
        unlockBox.appendChild(checksWrap);

        const unlockBtn = document.createElement('button');
        unlockBtn.type = 'button';
        unlockBtn.className = 'cd-btn cd-btn-primary cd-btn-sm';
        unlockBtn.dataset.pendingUnlockBtn = p.id;
        unlockBtn.disabled = true;
        unlockBtn.textContent = zh ? '确认已完成 GitHub 密钥配置并核验解锁' : 'Confirm Secrets Configured & Verify Unlock';

        const syncUnlockBtn = () => {
          unlockBtn.disabled = !(cbRepo.checked && cbApi.checked && cbArch.checked);
        };
        cbRepo.addEventListener('change', syncUnlockBtn);
        cbApi.addEventListener('change', syncUnlockBtn);
        cbArch.addEventListener('change', syncUnlockBtn);

        unlockBtn.addEventListener('click', async () => {
          if (!(cbRepo.checked && cbApi.checked && cbArch.checked)) return;
          unlockBtn.disabled = true;
          try {
            const res = await rpcCall(
              'ui/confirm_pending_secrets_sync',
              {
                profileId: p.id,
                expectedPendingOpId: String(ps.pendingOpId || ''),
                expectedPendingGeneration: Number(ps.pendingGeneration || 1),
                expectedRepo: String(p.repo || ''),
                expectedRepoStableId: String(ps.repoStableId || p.repoStableId || ''),
                expectedCredentialSource: credSrc,
                expectedVaultScope: vScope,
                confirmTargetRepo: true,
                confirmApiTokenConfigured: true,
                confirmArchiveKeyConfigured: true,
              },
              35000,
            );
            await loadKv();
            const banner = document.getElementById('profile-banner');
            if (banner) {
              banner.hidden = false;
              banner.className = 'cd-banner cd-banner-ok';
              banner.textContent = zh
                ? `✓ 档案「${res?.profileId || p.id}」密钥配置核验通过并已解锁，可立即启动云桌面。`
                : `✓ Profile '${res?.profileId || p.id}' verified and unlocked.`;
            }
          } catch (err) {
            const banner = document.getElementById('profile-banner');
            if (banner) {
              banner.hidden = false;
              banner.className = 'cd-banner cd-banner-err';
              banner.textContent = err instanceof Error ? err.message : String(err);
            }
            syncUnlockBtn();
          }
        });
        unlockBox.appendChild(unlockBtn);
        row.appendChild(unlockBox);
      }

      box.appendChild(row);
    }
  }

  function switchDefaultBackend(nextBackend) {
    const b = nextBackend === 'github' ? 'github' : 'cnb';
    void applyProfileMutation({ action: 'switch_default_backend', backend: b })
      .then(() => {
        syncPrefsForm();
        renderBackendSummary();
        renderProfiles();
      })
      .catch((err) => {
        showToast(err instanceof Error ? err.message : String(err));
      });
  }

  function renderSettingsVaultScopes(scopes) {
    const box = document.getElementById('settings-vault-scopes');
    if (!box) return;
    const pack = langPack();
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

      const head = document.createElement('div');
      head.className = 'cd-scope-head';
      const name = document.createElement('span');
      name.className = 'cd-scope-name';
      name.textContent = sc.isDefault ? `default (${pack.scope_default_tag})` : sc.scope;
      const pill = document.createElement('span');
      pill.className = `cd-pill ${sc.healthy ? 'cd-pill-ok' : 'cd-pill-warn'}`;
      pill.textContent = `${sc.provider || 'local-vault'} · ${sc.healthy ? pack.pill_vault_ok : pack.pill_vault_err}`;
      head.appendChild(name);
      head.appendChild(pill);
      item.appendChild(head);

      const meta = document.createElement('div');
      meta.className = 'cd-scope-meta';
      const flags = sc.keys
        ? ['cnb_token', 'github_token', 'clouddive_api_token', 'archive_key']
            .map((k) => `${k}=${sc.keys[k] ? '✓' : '✗'}`)
            .join(' · ')
        : '';
      meta.textContent = [sc.mode || '', sc.isDefault ? sc.detail || '' : flags, !sc.isDefault && !sc.healthy ? sc.detail || '' : '']
        .filter(Boolean)
        .join(' · ');
      item.appendChild(meta);

      if (!sc.isDefault) {
        const editForm = document.createElement('form');
        editForm.className = 'cd-iso-inline-form';
        editForm.autocomplete = 'off';

        const keySel = document.createElement('select');
        keySel.className = 'cd-select cd-select-mini';
        for (const k of ['cnb_token', 'github_token', 'clouddive_api_token', 'archive_key']) {
          const opt = document.createElement('option');
          opt.value = k;
          opt.textContent = k;
          keySel.appendChild(opt);
        }
        const inp = document.createElement('input');
        inp.type = 'password';
        inp.className = 'cd-input';
        inp.autocomplete = 'off';
        inp.spellcheck = false;
        inp.placeholder = pack.ph_iso_token;
        const saveBtn = document.createElement('button');
        saveBtn.type = 'submit';
        saveBtn.className = 'cd-btn cd-btn-primary cd-btn-sm';
        saveBtn.textContent = pack.btn_update_iso_token;

        editForm.appendChild(keySel);
        editForm.appendChild(inp);
        editForm.appendChild(saveBtn);
        editForm.addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const val = String(inp.value || '').trim();
          if (!val) return;
          saveBtn.disabled = true;
          try {
            await rpcCall('ui/vault_set_secret', { scope: sc.scope, key: keySel.value, value: val }, 20000);
            inp.value = '';
            const out = document.getElementById('vault-status-output');
            if (out) {
              out.hidden = false;
              out.className = 'cd-banner cd-banner-ok';
              out.textContent = pack.msg_iso_token_updated(sc.scope, keySel.value);
            }
            await refreshPluginHome();
          } catch (err) {
            const out = document.getElementById('vault-status-output');
            if (out) {
              out.hidden = false;
              out.className = 'cd-banner cd-banner-err';
              out.textContent = err instanceof Error ? err.message : String(err);
            }
          } finally {
            saveBtn.disabled = false;
          }
        });
        item.appendChild(editForm);
      }

      box.appendChild(item);
    }
  }

  function renderPluginHomeState(info) {
    if (info) {
      lastPluginHomeInfo = info;
      lastPluginHomeError = '';
    }
    const cur = lastPluginHomeInfo;
    const pack = langPack();
    const pathEl = document.getElementById('plugin-home-path');
    const homePill = document.getElementById('pill-plugin-home');
    const vaultPill = document.getElementById('pill-vault-health');
    const provName = document.getElementById('vault-provider-name');
    if (pathEl && cur?.path) pathEl.textContent = cur.path;
    if (homePill) {
      if (!cur && lastPluginHomeError) {
        homePill.className = 'cd-pill cd-pill-warn';
        homePill.textContent = pack.pill_home_err;
      } else {
        homePill.className = `cd-pill ${cur?.initialized ? 'cd-pill-ok' : 'cd-pill-warn'}`;
        homePill.textContent = cur?.initialized ? pack.pill_home_ready : pack.pill_home_uninit;
      }
    }
    if (vaultPill) {
      vaultPill.className = `cd-pill ${cur?.vaultHealthy ? 'cd-pill-ok' : 'cd-pill-warn'}`;
      vaultPill.textContent = cur?.vaultHealthy ? pack.pill_vault_ok : pack.pill_vault_err;
    }
    if (provName) {
      const active = cur?.activeVaultProvider || 'cindy-vault';
      provName.textContent = active === 'local-vault' ? pack.vault_local_label(cur?.vaultMode || 'file-encrypted') : pack.vault_cindy_label;
    }
    renderSettingsVaultScopes(cur?.scopes || []);
  }

  async function refreshPluginHome(attempt = 1) {
    try {
      const res = await rpcCall('ui/plugin_home_status', {}, 20000);
      renderPluginHomeState(res);
    } catch (err) {
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 600));
        return refreshPluginHome(attempt + 1);
      }
      lastPluginHomeError = err instanceof Error ? err.message : String(err);
      renderPluginHomeState();
    }
  }

  function setSettingsMode(nextMode) {
    setWizardMode = nextMode === 'attach' ? 'attach' : 'create';
    const tabA = document.getElementById('set-mode-attach');
    const tabC = document.getElementById('set-mode-create');
    const paneA = document.getElementById('set-attach-pane');
    const formC = document.getElementById('init-form');
    if (tabA) {
      tabA.classList.toggle('is-active', setWizardMode === 'attach');
      tabA.setAttribute('aria-selected', setWizardMode === 'attach' ? 'true' : 'false');
    }
    if (tabC) {
      tabC.classList.toggle('is-active', setWizardMode === 'create');
      tabC.setAttribute('aria-selected', setWizardMode === 'create' ? 'true' : 'false');
    }
    if (paneA) paneA.hidden = setWizardMode !== 'attach';
    if (formC) formC.hidden = setWizardMode !== 'create';
    syncInitBackendVisibility();
  }

  function renderSettingsAttachConfirm() {
    const form = document.getElementById('set-attach-form');
    if (!form) return;
    const backend = document.getElementById('init-backend')?.value === 'github' ? 'github' : 'cnb';
    const cached = setDiscoveryCache[backend];
    const repo = (cached?.repos || []).find((r) => r.slug === setSelectedAttachSlug);
    if (!repo || repo.alreadyBoundProfileId) {
      form.hidden = true;
      return;
    }
    form.hidden = false;
    const pack = langPack();
    const zh = isZh();
    const isIso = Boolean(document.getElementById('init-vault-isolated')?.checked);
    const slugEl = document.getElementById('set-attach-slug');
    if (slugEl) slugEl.textContent = repo.slug;

    const adoptWrap = document.getElementById('set-attach-adopt-wrap');
    const modeSel = document.getElementById('set-attach-adoption-mode');
    const tokWrap = document.getElementById('set-attach-user-tok-wrap');
    const hintEl = document.getElementById('set-attach-hint');
    const btn = document.getElementById('btn-set-attach-submit');
    syncSetAttachAiOverrideUi();

    const effProbeState =
      setSelectedInspect && setSelectedInspect.repo === repo.slug && setSelectedInspect.probeState
        ? setSelectedInspect.probeState
        : repo.probeState || (repo.isCloudDive ? 'confirmed_clouddive' : 'unprobed');

    if (setInspecting || effProbeState === 'unprobed') {
      if (adoptWrap) adoptWrap.hidden = true;
      if (tokWrap) tokWrap.hidden = true;
      if (hintEl) hintEl.textContent = zh ? '正在实时探测仓库模板与远端密钥状态，请稍候…' : 'Probing repository template & secrets status…';
      if (btn) {
        btn.disabled = true;
        btn.textContent = zh ? '正在探测…' : 'Probing…';
      }
      return;
    }

    if (effProbeState === 'probe_failed') {
      if (adoptWrap) adoptWrap.hidden = true;
      if (tokWrap) tokWrap.hidden = true;
      const errMsg = setSelectedInspect?.probeError || repo.probeError || '';
      if (hintEl) {
        hintEl.textContent = zh
          ? `模板探测失败${errMsg ? `（${errMsg}）` : ''}：为防止误把已有仓当空仓覆盖，已阻止接入。请检查网络或令牌权限后重新点击该仓库复检。`
          : `Template probe failed${errMsg ? ` (${errMsg})` : ''}: attach blocked to prevent overwriting an existing repo. Check network/permissions and click the repo to re-probe.`;
      }
      if (btn) {
        btn.disabled = true;
        btn.textContent = zh ? '探测失败 · 禁止盲接' : 'Probe Failed';
      }
      return;
    }

    if (btn) btn.disabled = false;

    if (effProbeState === 'confirmed_empty') {
      if (adoptWrap) adoptWrap.hidden = true;
      if (tokWrap) tokWrap.hidden = true;
      if (hintEl) hintEl.textContent = zh ? '已明确确认该私有仓暂无 CloudDive 模板，接入时将写入启动配置并仅同步网关口令（不覆写既有存档密钥）。' : 'Confirmed empty private repo: attaching will bootstrap templates & sync gateway token (never overwrites existing archive key).';
      if (btn) btn.textContent = pack.btn_attach_init_submit;
      return;
    }

    if (adoptWrap) adoptWrap.hidden = false;
    if (btn) btn.textContent = pack.btn_attach_submit;
    if (!modeSel) return;

    const prev = modeSel.value;
    modeSel.textContent = '';
    const opts = [];
    if (backend === 'cnb') {
      const sec = setSelectedInspect?.secretsInspect;
      const matched = Boolean(!isIso && sec?.exists && sec?.hasApiToken && sec?.matchesLocalGatewayToken);
      if (matched) opts.push(['inherit-global', zh ? '沿用全局 Vault 无损绑定（指纹一致 · 推荐）' : 'Bind w/ Global Vault (Matched · Recommended)']);
      opts.push(['adopt-isolated', zh ? '独立 Vault 无损承接原密钥（推荐 · 不改远端）' : 'Adopt into Isolated Vault (Recommended · Zero Remote Edits)']);
      if (!isIso) opts.push(['sync-api-token-only', zh ? '仅同步本地全局网关口令（保留存档密钥不动）' : 'Sync API Token Only (Keep Remote Archive Key)']);
      opts.push(['user-supplied-token', zh ? '手动粘贴该仓原有 CLOUDDIVE_API_TOKEN' : 'Paste Existing CLOUDDIVE_API_TOKEN']);
      for (const [v, lbl] of opts) {
        const o = document.createElement('option');
        o.value = v;
        o.textContent = lbl;
        modeSel.appendChild(o);
      }
      modeSel.value = prev && opts.some(([v]) => v === prev) ? prev : matched ? 'inherit-global' : 'adopt-isolated';
    } else {
      const hasGw = Boolean(secretsStatus.clouddive_api_token?.saved);
      if (!isIso && hasGw) opts.push(['reuse-local', zh ? '沿用本地网关口令直接绑定（不改远端）' : 'Reuse Local Gateway Token (Remote Untouched)']);
      opts.push(['user-supplied-token', zh ? '粘贴该仓原有 CLOUDDIVE_API_TOKEN（不改远端）' : 'Paste Existing CLOUDDIVE_API_TOKEN']);
      opts.push(['sync-api-token-only', zh ? '仅同步新 CLOUDDIVE_API_TOKEN（不动存档密钥）' : 'Sync CLOUDDIVE_API_TOKEN Only (Keep Archive Key)']);
      for (const [v, lbl] of opts) {
        const o = document.createElement('option');
        o.value = v;
        o.textContent = lbl;
        modeSel.appendChild(o);
      }
      modeSel.value = prev && opts.some(([v]) => v === prev) ? prev : !isIso && hasGw ? 'reuse-local' : 'user-supplied-token';
    }
    if (tokWrap) tokWrap.hidden = modeSel.value !== 'user-supplied-token';
    if (hintEl) {
      hintEl.textContent = zh
        ? '接入已有仓绝不覆盖 .cnb.yml / devcontainer.json，也绝不覆写远端 CLOUDDIVE_ARCHIVE_KEY。'
        : 'Attaching never overwrites .cnb.yml / devcontainer.json or remote CLOUDDIVE_ARCHIVE_KEY.';
    }
  }

  function renderSettingsDiscovery() {
    const backend = document.getElementById('init-backend')?.value === 'github' ? 'github' : 'cnb';
    const cached = setDiscoveryCache[backend];
    const wrap = document.getElementById('set-discover-wrap');
    const statusEl = document.getElementById('set-discover-status');
    const countEl = document.getElementById('set-attach-count');
    const listEl = document.getElementById('set-attach-repo-list');
    if (!wrap) return;
    const zeroOrgBanner = document.getElementById('set-cnb-zero-org-banner');
    if (zeroOrgBanner) {
      const owners = Array.isArray(cached?.owners) ? cached.owners : [];
      zeroOrgBanner.hidden = !(backend === 'cnb' && Boolean(cached) && cached.ownersUnknown !== true && owners.length === 0);
    }
    if (!cached) {
      wrap.hidden = true;
      setSettingsMode('create');
      return;
    }
    wrap.hidden = false;
    const zh = /^zh\b/i.test(locale);
    const repos = Array.isArray(cached.repos) ? cached.repos : [];
    const unboundCd = repos.filter((r) => r.isCloudDive && !r.alreadyBoundProfileId).length;
    if (countEl) {
      countEl.hidden = repos.length === 0;
      countEl.textContent = String(repos.length);
    }
    if (statusEl) {
      const login = cached.account?.login ? `@${cached.account.login} · ` : '';
      statusEl.textContent = zh
        ? `${login}已发现 ${repos.length} 个私有仓${unboundCd > 0 ? `（含 ${unboundCd} 个未绑定 CloudDive 仓）` : ''}`
        : `${login}Found ${repos.length} private repo(s)${unboundCd > 0 ? ` (${unboundCd} unbound CloudDive)` : ''}`;
    }
    // P0-3: ONLY auto-fill owner input when ownersComplete === true && owners.length === 1 (NEVER on multi-org or incomplete discovery!)
    const ownerInput = document.getElementById('init-owner');
    const cachedOwners = Array.isArray(cached.owners) ? cached.owners : [];
    if (
      ownerInput &&
      !ownerInput.value.trim() &&
      cached.ownersComplete === true &&
      cachedOwners.length === 1 &&
      cached.suggestedOwner
    ) {
      ownerInput.value = cached.suggestedOwner;
    }
    if (listEl) {
      listEl.textContent = '';
      for (const r of repos) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `cd-repo-item ${setSelectedAttachSlug === r.slug ? 'is-selected' : ''}`;
        const top = document.createElement('div');
        top.className = 'cd-secret-top';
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
          ? zh ? `已绑定 · ${r.alreadyBoundProfileId}` : `Bound · ${r.alreadyBoundProfileId}`
          : pState === 'confirmed_clouddive'
            ? 'CloudDive'
            : pState === 'confirmed_empty'
              ? zh ? '空私有仓' : 'Empty Private'
              : pState === 'probe_failed'
                ? zh ? '探测失败' : 'Probe Failed'
                : zh ? '点击探测' : 'Click to Probe';
        top.appendChild(pill);
        btn.appendChild(top);
        const sub = document.createElement('div');
        sub.className = 'cd-hint cd-hint-tight';
        sub.textContent = [r.detected?.cpus ? `${r.detected.cpus}c` : '', r.detected?.resolution || '', r.detected?.secretsFile || ''].filter(Boolean).join(' · ');
        if (sub.textContent) btn.appendChild(sub);
        btn.addEventListener('click', () => {
          setSelectedAttachSlug = r.slug;
          setUserPickedRepo = true;
          setSelectedInspect = null;
          const pidEl = document.getElementById('set-attach-profile-id');
          if (pidEl) pidEl.value = deriveSettingsProfileId(backend, r.slug);
          renderSettingsDiscovery();
          renderBackendSummary();
          syncInitBackendVisibility();
          if (!r.alreadyBoundProfileId) void inspectSettingsRepo(r);
        });
        listEl.appendChild(btn);
      }
    }
    setSettingsMode(setWizardMode);
    renderSettingsAttachConfirm();
  }

  async function inspectSettingsRepo(repo) {
    const token = setInspectGuard.next();
    setInspecting = true;
    renderSettingsAttachConfirm();
    const backend = document.getElementById('init-backend')?.value === 'github' ? 'github' : 'cnb';
    const isIso = Boolean(document.getElementById('init-vault-isolated')?.checked);
    const isoTok = isIso ? String(document.getElementById('init-vault-token')?.value || '').trim() : '';
    try {
      const res = await rpcCall(
        'ui/inspect_existing_repo',
        {
          backend,
          repo: repo.slug,
          ...(repo.branch ? { branch: repo.branch } : {}),
          ...(repo.detected?.secretsRepo ? { secretsRepo: repo.detected.secretsRepo } : {}),
          ...(repo.detected?.secretsFile ? { secretsFile: repo.detected.secretsFile } : {}),
          ...(isoTok ? { ephemeralToken: isoTok } : {}),
        },
        35000,
      );
      if (!setInspectGuard.isCurrent(token)) return;
      setSelectedInspect = res;
      if (res) {
        if (res.branch) repo.branch = res.branch;
        repo.probeState = res.probeState || (res.isCloudDive ? 'confirmed_clouddive' : 'confirmed_empty');
        repo.isCloudDive = repo.probeState === 'confirmed_clouddive';
        repo.probeError = res.probeError || '';
        if (res.detected) repo.detected = res.detected;
      }
    } catch (err) {
      if (!setInspectGuard.isCurrent(token)) return;
      repo.probeState = 'probe_failed';
      repo.probeError = err instanceof Error ? err.message : String(err);
      setSelectedInspect = { ok: false, repo: repo.slug, probeState: 'probe_failed', probeError: repo.probeError };
    } finally {
      if (setInspectGuard.isCurrent(token)) {
        setInspecting = false;
        renderSettingsDiscovery();
      }
    }
  }

  async function discoverSettingsAccountRepos({ ephemeralToken = '' } = {}) {
    const token = setDiscoverGuard.next();
    setUserPickedRepo = false;
    setUserPickedOwner = false;
    const backend = document.getElementById('init-backend')?.value === 'github' ? 'github' : 'cnb';
    const initOutput = document.getElementById('init-output');
    try {
      const res = await rpcCall('ui/discover_account_repos', { backend, ...(ephemeralToken ? { ephemeralToken } : {}) }, 35000);
      if (!setDiscoverGuard.isCurrent(token)) return;
      setDiscoveryCache[backend] = res;
      const unboundCdList = (res?.repos || []).filter((r) => r.isCloudDive && !r.alreadyBoundProfileId);
      const suspectCount = Array.isArray(res?.suspectCloudDive) ? res.suspectCloudDive.length : 0;
      const discoveryClean = Boolean(
        res?.enumerationComplete === true &&
          !(Number(res?.unprobedCount) > 0) &&
          !(Number(res?.probeFailedCount) > 0) &&
          !(Number(res?.unknownVisibilityCount) > 0),
      );
      const singleCleanTrusted =
        discoveryClean &&
        unboundCdList.length === 1 &&
        suspectCount === 0 &&
        unboundCdList[0].trustedAutoAttach !== false;
      setWizardMode = unboundCdList.length > 0 ? 'attach' : 'create';
      if (singleCleanTrusted) {
        const onlyCd = unboundCdList[0];
        setSelectedAttachSlug = onlyCd.slug;
        const pidEl = document.getElementById('set-attach-profile-id');
        if (pidEl) pidEl.value = deriveSettingsProfileId(backend, onlyCd.slug);
        void inspectSettingsRepo(onlyCd);
      } else {
        setSelectedAttachSlug = '';
        setSelectedInspect = null;
      }
      renderSettingsDiscovery();
      renderBackendSummary();
    } catch (err) {
      if (!setDiscoverGuard.isCurrent(token)) return;
      if (initOutput) {
        initOutput.hidden = false;
        initOutput.className = 'cd-banner cd-banner-err';
        initOutput.textContent = err instanceof Error ? err.message : String(err);
      }
    }
  }

  function bindEvents() {
    document.getElementById('btn-use-cnb')?.addEventListener('click', () => switchDefaultBackend('cnb'));
    document.getElementById('btn-use-github')?.addEventListener('click', () => switchDefaultBackend('github'));
    document.getElementById('set-onboarding-details')?.addEventListener('toggle', (ev) => {
      if (ev.currentTarget) ev.currentTarget.dataset.userToggled = '1';
    });
    document.getElementById('btn-set-quick-start')?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget;
      const defB = kvState.default_backend === 'github' ? 'github' : 'cnb';
      const cnbOk = Boolean(secretsStatus.cnb_token?.saved && secretsStatus.cnb_git_token?.saved);
      const ghOk = Boolean(secretsStatus.github_token?.hostAvailable || secretsStatus.github_token?.saved);
      const qsDecision = typeof shared.computeQuickStartDecision === 'function'
        ? shared.computeQuickStartDecision({
            backend: defB,
            credsReady: defB === 'github' ? ghOk : cnbOk,
            discovery: setDiscoveryCache[defB] || null,
            selectedOwner: setUserPickedOwner ? String(document.getElementById('init-owner')?.value || '').trim() : '',
            selectedRepo: setUserPickedRepo ? (setSelectedAttachSlug || '') : '',
            userPickedOwner: setUserPickedOwner,
            userPickedRepo: setUserPickedRepo,
            isZh: isZh(),
          })
        : null;
      if (!qsDecision?.canOneClick || !qsDecision.submitParams) return;
      const docBox = document.getElementById('doctor-output');
      if (btn) {
        btn.disabled = true;
        btn.textContent = isZh() ? '正在一键快速启动…' : 'Starting…';
      }
      try {
        const res = await rpcCall('ui/up', qsDecision.submitParams, 240000);
        await Promise.all([loadKv(), refreshSecrets(), refreshPluginHome()]);
        if (docBox) {
          docBox.hidden = false;
          docBox.className = 'cd-banner cd-banner-ok';
          docBox.textContent = isZh()
            ? `✓ 已一键启动云桌面：${res?.repo || res?.profile || ''}`
            : `✓ Cloud desktop started: ${res?.repo || res?.profile || ''}`;
        }
      } catch (err) {
        if (docBox) {
          docBox.hidden = false;
          docBox.className = 'cd-banner cd-banner-warn';
          docBox.textContent = err instanceof Error ? err.message : String(err);
        }
        const onboard = document.getElementById('set-onboarding-details');
        if (onboard) onboard.open = true;
      } finally {
        if (btn) btn.disabled = false;
        renderBackendSummary();
      }
    });
    document.getElementById('init-backend')?.addEventListener('change', () => {
      setDiscoverGuard.next();
      setInspectGuard.next();
      const b = document.getElementById('init-backend')?.value === 'github' ? 'github' : 'cnb';
      setDiscoveryCache[b] = null;
      setUserPickedRepo = false;
      setUserPickedOwner = false;
      const ownerInp = document.getElementById('init-owner');
      if (ownerInp) ownerInp.value = '';
      syncInitBackendVisibility();
      setSelectedAttachSlug = '';
      setSelectedInspect = null;
      renderSettingsDiscovery();
      renderBackendSummary();
    });
    document.getElementById('init-owner')?.addEventListener('input', (ev) => {
      setUserPickedOwner = Boolean(String(ev.target?.value || '').trim());
      renderBackendSummary();
    });
    document.getElementById('init-vault-isolated')?.addEventListener('change', () => {
      setDiscoverGuard.next();
      setInspectGuard.next();
      const b = document.getElementById('init-backend')?.value === 'github' ? 'github' : 'cnb';
      setDiscoveryCache[b] = null;
      setUserPickedRepo = false;
      setUserPickedOwner = false;
      setSelectedAttachSlug = '';
      setSelectedInspect = null;
      syncInitBackendVisibility();
      renderSettingsDiscovery();
      renderBackendSummary();
    });
    document.getElementById('init-vault-mode')?.addEventListener('change', syncInitBackendVisibility);
    document.getElementById('init-profile-id')?.addEventListener('input', syncInitBackendVisibility);
    document.getElementById('set-attach-profile-id')?.addEventListener('input', syncInitBackendVisibility);
    document.getElementById('set-attach-ai-override-mode')?.addEventListener('change', syncSetAttachAiOverrideUi);
    document.getElementById('init-vault-scope')?.addEventListener('input', () => { initScopeManuallyEdited = true; });
    document.getElementById('set-mode-attach')?.addEventListener('click', () => setSettingsMode('attach'));
    document.getElementById('set-mode-create')?.addEventListener('click', () => setSettingsMode('create'));
    document.getElementById('btn-set-attach-manual-lookup')?.addEventListener('click', async () => {
      const backend = document.getElementById('init-backend')?.value === 'github' ? 'github' : 'cnb';
      const inp = document.getElementById('set-attach-manual-repo-input');
      const initOutput = document.getElementById('init-output');
      const slug = String(inp?.value || '').trim().replace(/^\/+|\/+$/g, '');
      if (!slug || !slug.includes('/')) {
        if (initOutput) {
          initOutput.hidden = false;
          initOutput.className = 'cd-banner cd-banner-warn';
          initOutput.textContent = isZh() ? '请输入完整仓库路径（如 owner/repo 或 team/sub/repo）。' : 'Enter a full repo slug such as owner/repo or team/sub/repo.';
        }
        return;
      }
      if (!setDiscoveryCache[backend]) {
        setDiscoveryCache[backend] = { backend, owners: [], repos: [] };
      }
      const repos = setDiscoveryCache[backend].repos || (setDiscoveryCache[backend].repos = []);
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
      setSelectedAttachSlug = slug;
      setUserPickedRepo = true;
      setSelectedInspect = null;
      const pidEl = document.getElementById('set-attach-profile-id');
      if (pidEl) pidEl.value = deriveSettingsProfileId(backend, entry.slug);
      setWizardMode = 'attach';
      renderSettingsDiscovery();
      syncInitBackendVisibility();
      await inspectSettingsRepo(entry);
    });
    document.getElementById('set-attach-adoption-mode')?.addEventListener('change', () => {
      const wrap = document.getElementById('set-attach-user-tok-wrap');
      if (wrap) wrap.hidden = document.getElementById('set-attach-adoption-mode')?.value !== 'user-supplied-token';
    });
    document.getElementById('btn-discover-repos')?.addEventListener('click', () => {
      const isIso = Boolean(document.getElementById('init-vault-isolated')?.checked);
      const tok = isIso ? String(document.getElementById('init-vault-token')?.value || '').trim() : '';
      if (isIso && !tok) {
        const out = document.getElementById('init-output');
        if (out) { out.hidden = false; out.className = 'cd-banner cd-banner-warn'; out.textContent = langPack().msg_need_iso_token; }
        return;
      }
      void discoverSettingsAccountRepos({ ephemeralToken: tok });
    });
    document.getElementById('btn-discover-iso')?.addEventListener('click', () => {
      const tok = String(document.getElementById('init-vault-token')?.value || '').trim();
      if (!tok) {
        const out = document.getElementById('init-output');
        if (out) { out.hidden = false; out.className = 'cd-banner cd-banner-warn'; out.textContent = langPack().msg_need_iso_token; }
        return;
      }
      void discoverSettingsAccountRepos({ ephemeralToken: tok });
    });
    document.getElementById('set-attach-form')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const backend = document.getElementById('init-backend')?.value === 'github' ? 'github' : 'cnb';
      const cached = setDiscoveryCache[backend];
      const repo = (cached?.repos || []).find((r) => r.slug === setSelectedAttachSlug);
      if (!repo || repo.alreadyBoundProfileId) return;
      const pack = langPack();
      const initOutput = document.getElementById('init-output');
      const btn = document.getElementById('btn-set-attach-submit');
      const profileId = String(document.getElementById('set-attach-profile-id')?.value || '').trim();
      if (!profileId) return;
      const isIso = Boolean(document.getElementById('init-vault-isolated')?.checked);
      const vaultProviderMode = document.getElementById('init-vault-mode')?.value === 'local-http' ? 'local-http' : 'file-encrypted';
      const vaultScope = isIso ? String(document.getElementById('init-vault-scope')?.value || '').trim() || deriveScopeSlug(profileId) : '';
      const tokEl = document.getElementById('init-vault-token');
      const vaultPlatformToken = isIso && vaultProviderMode === 'file-encrypted' ? String(tokEl?.value || '').trim() : '';
      const vaultEndpoint = isIso && vaultProviderMode === 'local-http' ? String(document.getElementById('init-vault-endpoint')?.value || '').trim() : '';
      const vaultTokenEnv = isIso && vaultProviderMode === 'local-http' ? String(document.getElementById('init-vault-token-env')?.value || '').trim() : '';
      const effProbeState =
        setSelectedInspect && setSelectedInspect.repo === repo.slug && setSelectedInspect.probeState
          ? setSelectedInspect.probeState
          : repo.probeState || (repo.isCloudDive ? 'confirmed_clouddive' : 'unprobed');
      if (effProbeState !== 'confirmed_clouddive' && effProbeState !== 'confirmed_empty') {
        if (initOutput) {
          initOutput.hidden = false;
          initOutput.className = 'cd-banner cd-banner-warn';
          initOutput.textContent = isZh()
            ? '请等待仓库模板探测确认后再接入，严禁把探测失败当作空仓初始化。'
            : 'Wait for template probe confirmation before attaching.';
        }
        return;
      }
      const isConfirmedCd = effProbeState === 'confirmed_clouddive';
      const adoptionMode = isConfirmedCd ? String(document.getElementById('set-attach-adoption-mode')?.value || 'auto') : 'auto';
      const userTokEl = document.getElementById('set-attach-user-token');
      const userApiToken = adoptionMode === 'user-supplied-token' ? String(userTokEl?.value || '').trim() : '';
      if (isConfirmedCd && adoptionMode === 'user-supplied-token' && userApiToken.length < 16) {
        if (initOutput) {
          initOutput.hidden = false;
          initOutput.className = 'cd-banner cd-banner-warn';
          initOutput.textContent = isZh() ? '请填入至少 16 位 CLOUDDIVE_API_TOKEN。' : 'CLOUDDIVE_API_TOKEN >= 16 chars required.';
        }
        userTokEl?.focus();
        return;
      }
      const aiOvMode = String(document.getElementById('set-attach-ai-override-mode')?.value || (isIso ? 'disabled' : 'inherit-global'));
      const attachAiOverride = shared.buildProfileAiOverride({
        isIso,
        mode: aiOvMode,
        allowGlobalInheritConfirmed: Boolean(document.getElementById('set-attach-allow-global-inherit')?.checked),
        provider: String(document.getElementById('set-attach-ai-provider')?.value || 'qwen'),
        model: String(document.getElementById('set-attach-ai-model')?.value || '').trim(),
        baseUrl: String(document.getElementById('set-attach-ai-base-url')?.value || '').trim(),
      });
      const attachAiApiKey = isIso && aiOvMode === 'isolated-custom' ? String(document.getElementById('set-attach-ai-api-key')?.value || '').trim() : '';

      if (btn) { btn.disabled = true; btn.textContent = pack.btn_attaching; }
      try {
        // P0-7: NEVER mutate global /secrets BEFORE coordination & attach validation!
        if ((!isConfirmedCd || adoptionMode === 'sync-api-token-only') && !isIso) {
          const gwSaved = Boolean(secretsStatus.clouddive_api_token?.saved && secretsStatus.gateway_sync_token?.saved);
          if (!gwSaved) {
            const advSec = document.getElementById('advanced-gateway-secrets-details');
            if (advSec) advSec.open = true;
            throw new Error(
              isZh()
                ? '全局保险库尚未配置 CLOUDDIVE_API_TOKEN，请先在下方「高级密钥管理」生成/保存网关口令，或勾选「独立 Vault」。'
                : 'Global vault lacks CLOUDDIVE_API_TOKEN; generate/save it explicitly in Advanced Secrets below or enable Isolated Vault.',
            );
          }
        }
        const res = await rpcCall(
          'ui/attach_existing_repo',
          {
            backend,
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
        await shared.finalizeAttachManualToken(res, {
          isConfirmedCd,
          adoptionMode,
          isIso,
          userApiToken,
          saveTokenFn: (tok) => shared.saveSecretPair('clouddive_api_token', 'gateway_sync_token', tok, { isZh: isZh() }),
          completeAttachFn: (fencePayload) => rpcCall('ui/complete_user_token_attach', fencePayload, 25000),
          isZh: isZh(),
        });
        if (userTokEl) userTokEl.value = '';
        if (tokEl) tokEl.value = '';
        const aiKeyEl = document.getElementById('set-attach-ai-api-key');
        if (aiKeyEl) aiKeyEl.value = '';
        await Promise.all([loadKv(), refreshPluginHome()]);
        if (initOutput) {
          initOutput.hidden = false;
          const zh = isZh();
          if (res?.needsManualSecrets) {
            initOutput.className = 'cd-banner cd-banner-warn';
            initOutput.textContent = zh
              ? `已建档（${res.profileId}），但本机缺少 gh CLI 或密钥同步失败，密钥待手动同步/未验证：${res.secretsUrl || ''}`
              : `Profile (${res.profileId}) created, but secrets require manual sync (unverified): ${res.secretsUrl || ''}`;
          } else {
            initOutput.className = 'cd-banner cd-banner-ok';
            initOutput.textContent = zh
              ? `✓ 已安全接入 ${res.backend.toUpperCase()} 私有仓 ${res.repo}（档案 ${res.profileId}${res.vaultMode === 'isolated' ? ` · 独立 Vault: ${res.vaultScope}` : ''} · ${res.strategy}）`
              : `✓ Safely attached ${res.backend.toUpperCase()} private repo ${res.repo} (profile ${res.profileId}${res.vaultMode === 'isolated' ? ` · Isolated Vault: ${res.vaultScope}` : ''} · ${res.strategy})`;
          }
        }
      } catch (err) {
        if (initOutput) {
          initOutput.hidden = false;
          initOutput.className = 'cd-banner cd-banner-err';
          initOutput.textContent = err instanceof Error ? err.message : String(err);
        }
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = pack.btn_attach_submit; }
      }
    });

    const btnDiscover = document.getElementById('btn-discover-owner');
    const ownerInput = document.getElementById('init-owner');
    const initOutput = document.getElementById('init-output');
    if (btnDiscover && ownerInput) {
      btnDiscover.addEventListener('click', async () => {
        const pack = langPack();
        const backend = document.getElementById('init-backend')?.value || 'cnb';
        if (document.getElementById('init-vault-isolated')?.checked) {
          if (initOutput) {
            initOutput.hidden = false;
            initOutput.className = 'cd-banner cd-banner-warn';
            initOutput.textContent = /^zh\b/i.test(locale)
              ? '已开启局部独立 Vault：请直接填写目标 Owner，建档时绝不借用全局保险库。'
              : 'Isolated Vault is enabled: enter your target Owner directly (global Vault is never borrowed).';
          }
          ownerInput.focus();
          return;
        }
        btnDiscover.disabled = true;
        btnDiscover.textContent = pack.btn_discovering;
        try {
          const res = await rpcCall('ui/discover_owner', { backend }, 25000);
          // P0-3: ONLY prefill owner input when ownersComplete === true && owners.length === 1!
          if (res?.ownersComplete === true && Array.isArray(res?.owners) && res.owners.length === 1 && res?.suggestedOwner) {
            ownerInput.value = res.suggestedOwner;
            setUserPickedOwner = false;
          }
          if (initOutput && Array.isArray(res?.owners) && res.owners.length > 0) {
            initOutput.hidden = false;
            initOutput.className = 'cd-banner cd-banner-ok';
            initOutput.textContent = /^zh\b/i.test(locale)
              ? (res.owners.length > 1
                  ? `已识别 ${res.owners.length} 个可用 Owner（请手动填写目标，绝不自动预选）：${res.owners.join(', ')}`
                  : `已识别可用 Owner：${res.owners.join(', ')}`)
              : (res.owners.length > 1
                  ? `Detected ${res.owners.length} owners (enter one explicitly; never auto-selected): ${res.owners.join(', ')}`
                  : `Detected owner: ${res.owners.join(', ')}`);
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
        const secretsFile = String(document.getElementById('init-secrets-file')?.value || '').trim();
        const isIso = Boolean(document.getElementById('init-vault-isolated')?.checked);
        const vaultScope = isIso ? String(document.getElementById('init-vault-scope')?.value || '').trim() || deriveScopeSlug(profileId) : 'default';
        const vaultProviderMode = document.getElementById('init-vault-mode')?.value === 'local-http' ? 'local-http' : 'file-encrypted';
        const tokEl = document.getElementById('init-vault-token');
        const vaultPlatformToken = isIso && vaultProviderMode === 'file-encrypted' ? String(tokEl?.value || '').trim() : '';
        const vaultEndpoint = isIso && vaultProviderMode === 'local-http' ? String(document.getElementById('init-vault-endpoint')?.value || '').trim() : '';
        const vaultTokenEnv = isIso && vaultProviderMode === 'local-http' ? String(document.getElementById('init-vault-token-env')?.value || '').trim() : '';
        if (!owner || !repoName || !profileId) return;

        if (isIso && vaultProviderMode === 'file-encrypted' && !vaultPlatformToken) {
          initOutput.hidden = false;
          initOutput.className = 'cd-banner cd-banner-warn';
          initOutput.textContent = pack.msg_need_iso_token;
          tokEl?.focus();
          return;
        }
        if (isIso && vaultProviderMode === 'local-http' && !vaultEndpoint) {
          initOutput.hidden = false;
          initOutput.className = 'cd-banner cd-banner-warn';
          initOutput.textContent = pack.msg_need_iso_endpoint;
          document.getElementById('init-vault-endpoint')?.focus();
          return;
        }

        initBtn.disabled = true;
        initBtn.textContent = pack.btn_initializing;
        initOutput.hidden = true;
        try {
          // P0-7: NEVER mutate global /secrets BEFORE coordination & confirmation!
          // Read-only check: for CNB global mode require pre-saved gateway/archive secrets (or recommend Isolated Vault);
          // for GitHub global mode defer secrets to pendingSecretsSync when local API token is not saved (0 early PUT /secrets!).
          if (!isIso && backend === 'cnb') {
            const gwSaved = Boolean(secretsStatus.clouddive_api_token?.saved && secretsStatus.gateway_sync_token?.saved);
            const archSaved = Boolean(secretsStatus.archive_key?.saved);
            if (!gwSaved || !archSaved) {
              const advSec = document.getElementById('advanced-gateway-secrets-details');
              if (advSec) advSec.open = true;
              throw new Error(
                isZh()
                  ? '全局保险库尚未配置完整的 CLOUDDIVE_API_TOKEN 与 CLOUDDIVE_ARCHIVE_KEY。为避免提前盲写全局密钥，请先在下方「高级密钥管理」明确生成/保存密钥，或勾选「独立 Vault」自动隔离生成。'
                  : 'Global vault is missing CLOUDDIVE_API_TOKEN or CLOUDDIVE_ARCHIVE_KEY. Generate/save them explicitly in Advanced Secrets below, or enable Isolated Vault.',
              );
            }
          }

          const aiOvMode = String(document.getElementById('set-init-ai-override-mode')?.value || (isIso ? 'disabled' : 'inherit-global'));
          const aiOverride = shared.buildProfileAiOverride({
            isIso,
            mode: aiOvMode,
            allowGlobalInheritConfirmed: Boolean(document.getElementById('set-init-allow-global-inherit')?.checked),
            provider: String(document.getElementById('set-init-ai-provider')?.value || 'qwen'),
            model: String(document.getElementById('set-init-ai-model')?.value || '').trim(),
            baseUrl: String(document.getElementById('set-init-ai-base-url')?.value || '').trim(),
          });
          const aiOverrideApiKey =
            isIso && aiOvMode === 'isolated-custom' ? String(document.getElementById('set-init-ai-api-key')?.value || '').trim() : '';

          const res = await rpcCall(
            'ui/init_repo',
            {
              backend,
              owner,
              repoName,
              profileId,
              cpus,
              resolution,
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
              ...(backend === 'cnb' ? { secretsRepo: secretsRepo || `${owner}/secrets`, ...(secretsFile ? { secretsFile } : {}) } : {}),
              ...(backend === 'github'
                ? {
                    forbidArchiveKeyWrite: true,
                    ...(!isIso && !secretsStatus.clouddive_api_token?.saved ? { deferGithubSecretsToPending: true } : {}),
                  }
                : {}),
              setDefault: true,
            },
            90000,
          );
          if (tokEl) tokEl.value = '';
          const setAiKeyEl = document.getElementById('set-init-ai-api-key');
          if (setAiKeyEl) setAiKeyEl.value = '';
          const isoCb = document.getElementById('init-vault-isolated');
          if (isoCb) isoCb.checked = false;
          initScopeManuallyEdited = false;
          syncInitBackendVisibility();
          await Promise.all([loadKv(), refreshPluginHome()]);
          const zh = /^zh\b/i.test(locale);
          const vSuffix = res.vaultMode === 'isolated' ? (zh ? ` · 独立 Vault: ${res.vaultScope}` : ` · Isolated Vault: ${res.vaultScope}`) : '';
          const lines = [];
          if (backend === 'cnb') {
            lines.push(zh
              ? `✓ CNB 私有运行仓 ${res.repo} 初始化完成（${res.repoCreated ? '新建私有仓' : '已校验私有仓'} · ${res.cpus}c · ${res.resolution}${vSuffix}）`
              : `✓ CNB private runner ${res.repo} ready (${res.repoCreated ? 'created' : 'verified'} · ${res.cpus}c · ${res.resolution}${vSuffix})`);
            lines.push(zh
              ? `✓ 密钥已同步至 ${res.secretsRepo}/${res.secretsFile}；写入模板：${(res.bootstrapFiles || []).join(', ') || '已存在'}`
              : `✓ Secrets synced to ${res.secretsRepo}/${res.secretsFile}; templates: ${(res.bootstrapFiles || []).join(', ') || 'already present'}`);
          } else {
            lines.push(zh
              ? `✓ GitHub 私有运行仓 ${res.repo} 初始化完成（${res.repoCreated ? '新建私有仓' : '已校验私有仓'} · ${res.cpus}c → ${res.mappedMachine} · ${res.resolution}${vSuffix}）`
              : `✓ GitHub private runner ${res.repo} ready (${res.repoCreated ? 'created' : 'verified'} · ${res.cpus}c → ${res.mappedMachine} · ${res.resolution}${vSuffix})`);
            if (res.needsManualSecrets) {
              lines.push(zh
                ? `⚠ 为防非原子覆写，CLOUDDIVE_ARCHIVE_KEY 绝不自动代写。请前往 ${res.secretsUrl} 补齐密钥并在下方档案卡片点击「确认已完成 GitHub 密钥配置并核验解锁」。`
                : `⚠ CLOUDDIVE_ARCHIVE_KEY is never auto-written to GitHub. Add required secrets at ${res.secretsUrl} and click Confirm & Unlock in the profile card below.`);
            } else {
              lines.push(zh
                ? '✓ 已同步 CLOUDDIVE_API_TOKEN（保留既有 CLOUDDIVE_ARCHIVE_KEY 未动）。'
                : '✓ Synced CLOUDDIVE_API_TOKEN (existing CLOUDDIVE_ARCHIVE_KEY untouched).');
            }
          }
          initOutput.hidden = false;
          initOutput.className = `cd-banner ${res.needsManualSecrets ? 'cd-banner-warn' : 'cd-banner-ok'}`;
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
          const ok = await saveSecret(key, inp.value);
          if (ok && (key === 'cnb_token' || key === 'github_token')) {
            const curBackend = document.getElementById('init-backend')?.value === 'github' ? 'github' : 'cnb';
            if ((key === 'cnb_token' && curBackend === 'cnb') || (key === 'github_token' && curBackend === 'github')) {
              void discoverSettingsAccountRepos();
            }
          }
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
          } else if (res.skippedConflicts > 0) {
            importBanner.className = 'cd-banner cd-banner-warn';
            importBanner.textContent = `${pack.import_done(res.found, res.added, res.updated)} ${isZh() ? `（已拦截 ${res.skippedConflicts} 个同名异仓冲突，保留原有 Vault 档案）` : `(${res.skippedConflicts} same-ID repo conflict(s) skipped to protect existing Vaults)`}`;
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

          // Targeted auto-expand of the exact relevant credentials/Vault details based on doctor findings
          if (!res.ok) {
            const nsCode = String(res.nextStep?.code || '');
            const missingGatewaySec = Boolean(
              (nsCode === 'SETUP_MISSING_SECRETS' && res.secrets && res.secrets.clouddive_api_token === false) ||
                (res.checks || []).some((c) => !c.ok && /CLOUDDIVE_API_TOKEN|CLOUDDIVE_ARCHIVE_KEY/i.test(String(c.detail || ''))),
            );
            const missingGhPat = Boolean(
              nsCode === 'SETUP_GITHUB_CREDENTIALS' ||
                (nsCode === 'SETUP_MISSING_SECRETS' && res.backend === 'github' && res.backends?.github && !res.backends.github.ghCliAvailable && !res.backends.github.patReady),
            );
            const isoScopeFail = Boolean((res.checks || []).some((c) => !c.ok && c.id === 'vault_scope'));
            if (missingGatewaySec) {
              const gwDetails = document.getElementById('advanced-gateway-secrets-details');
              if (gwDetails) gwDetails.open = true;
            }
            if (missingGhPat) {
              const ghDetails = document.getElementById('gh-fallback-details');
              if (ghDetails) ghDetails.open = true;
            }
            if (isoScopeFail) {
              const advDetails = document.getElementById('advanced-migration-details');
              if (advDetails) advDetails.open = true;
            }
          }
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
        try {
          await applyProfileMutation({ action: 'upsert_profile', profile: next });
          renderBackendSummary();
          renderProfiles();
          form.reset();
          const br = document.getElementById('pf-branch');
          if (br) br.value = 'main';
        } catch (err) {
          const banner = document.getElementById('profile-banner');
          if (banner) {
            banner.hidden = false;
            banner.className = 'cd-banner cd-banner-err';
            banner.textContent = err instanceof Error ? err.message : String(err);
          }
          showToast(err instanceof Error ? err.message : String(err));
        }
      });
    }

    document.getElementById('set-init-ai-override-mode')?.addEventListener('change', syncInitBackendVisibility);

    const prefIds = [
      ['pref-defaultBackend', 'default_backend', 'str'],
      ['pref-defaultResolution', 'default_resolution', 'str'],
      ['pref-defaultCpus', 'default_cpus', 'num'],
      ['pref-viewerOpenMode', 'viewer_open_mode', 'str'],
      ['pref-profileStrategy', 'profile_strategy', 'str'],
      ['pref-autoOpenOnHandoff', 'auto_open_on_handoff', 'bool'],
      ['pref-autoOverlay', 'auto_overlay', 'bool'],
      ['pref-hybridMode', 'hybrid_mode_enabled', 'bool'],
      ['pref-hybridCompactBar', 'hybrid_compact_bar', 'bool'],
    ];

    async function applyPreferenceUpdate(key, nextVal) {
      const res = await rpcCall('ui/update_preferences', { [key]: nextVal }, 65000);
      if (res?.preferences && typeof res.preferences === 'object') {
        kvState = { ...kvState, ...res.preferences };
      } else {
        kvState[key] = nextVal;
      }
      syncPrefsForm();
      renderBackendSummary();
      renderProfiles();
      const summary = shared.formatPreferenceSyncMessage(res, { isZh: isZh() });
      showToast(summary.text);
      const restartPid = res?.specSync?.profile || res?.specSync?.profileId;
      if (res?.specSync?.restartRequired && restartPid) {
        showRestartBanner(restartPid, res.specSync.cpus || kvState.default_cpus);
      }
      return res;
    }

    for (const [elId, key, kind] of prefIds) {
      const el = document.getElementById(elId);
      if (!el) continue;
      el.addEventListener('change', async () => {
        const nextVal = kind === 'bool' ? Boolean(el.checked) : kind === 'num' ? (Number(el.value) || 4) : el.value;
        el.disabled = true;
        try {
          await applyPreferenceUpdate(key, nextVal);
        } catch (err) {
          syncPrefsForm();
          showToast(err instanceof Error ? err.message : String(err));
        } finally {
          el.disabled = false;
          syncPrefsForm();
        }
      });
    }

    document.getElementById('pref-hybridHideChat')?.addEventListener('change', async (ev) => {
      const el = ev.target;
      const val = el.checked ? 'hidden' : 'visible';
      el.disabled = true;
      try {
        await applyPreferenceUpdate('hybrid_embedded_chat', val);
      } catch (err) {
        syncPrefsForm();
        showToast(err instanceof Error ? err.message : String(err));
      } finally {
        el.disabled = false;
        syncPrefsForm();
      }
    });

    document.getElementById('set-ai-provider')?.addEventListener('change', (ev) => {
      const prov = String(ev.target.value || 'qwen');
      const def = AI_PROVIDER_DEFAULTS[prov] || {};
      const modEl = document.getElementById('set-ai-model');
      const baseEl = document.getElementById('set-ai-base-url');
      if (modEl) {
        modEl.placeholder = def.model || 'model-id';
        if (!modEl.value.trim() || Object.values(AI_PROVIDER_DEFAULTS).some((d) => d.model && d.model === modEl.value.trim())) {
          modEl.value = def.model || '';
        }
      }
      if (baseEl) baseEl.placeholder = def.baseUrl || 'https://...';
      const keyWrap = document.getElementById('set-ai-key-wrap');
      if (keyWrap) keyWrap.hidden = prov === 'cnb';
    });

    document.getElementById('set-global-ai-form')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const btn = document.getElementById('btn-set-save-ai');
      const keyInp = document.getElementById('set-ai-api-key');
      const outEl = document.getElementById('set-ai-output');
      const pack = langPack();
      if (!btn) return;
      btn.disabled = true;
      btn.textContent = pack.btn_saving_ai;
      try {
        const apiKey = String(keyInp?.value || '').trim();
        const res = await rpcCall(
          'ui/save_ai_config',
          {
            global_ai: {
              enabled: Boolean(document.getElementById('set-ai-enabled')?.checked),
              provider: String(document.getElementById('set-ai-provider')?.value || 'qwen'),
              model: String(document.getElementById('set-ai-model')?.value || '').trim(),
              baseUrl: String(document.getElementById('set-ai-base-url')?.value || '').trim(),
              visionModel: String(document.getElementById('set-ai-vision-model')?.value || '').trim(),
              injectOnBoot: document.getElementById('set-ai-inject-boot')?.checked !== false,
            },
            ...(apiKey ? { apiKey } : {}),
          },
          25000,
        );
        if (keyInp) keyInp.value = '';
        if (res?.global_ai) kvState.global_ai = res.global_ai;
        setAiKeyConfigured = Boolean(res?.keyConfigured);
        syncSetGlobalAiUi();
        if (outEl) {
          outEl.hidden = false;
          const rev = res?.revocation;
          const revOk = Array.isArray(rev?.revokedInstances) ? rev.revokedInstances.length : 0;
          const revFail = Array.isArray(rev?.failedRevocations) ? rev.failedRevocations.length : 0;
          const revOff = Array.isArray(rev?.unrevokedOffline) ? rev.unrevokedOffline.length : 0;
          outEl.className = `cd-banner ${revFail > 0 ? 'cd-banner-warn' : 'cd-banner-ok'}`;
          const zh = isZh();
          const revNote = rev
            ? zh
              ? ` · 已撤销运行中实例内存密钥 ${revOk} 台${revFail > 0 ? `（失败 ${revFail} 台）` : ''}${revOff > 0 ? `（${revOff} 台离线未撤销）` : ''}`
              : ` · Revoked on ${revOk} running${revFail > 0 ? ` (${revFail} failed)` : ''}${revOff > 0 ? ` (${revOff} offline unrevoked)` : ''}`
            : '';
          outEl.textContent = zh
            ? `✓ 全局 AI 模型配置已保存${apiKey ? '（密钥已加密存入本机 vaults/default/secrets.enc，绝不写云端仓库）' : ''}${revNote}。`
            : `✓ Global AI config saved${apiKey ? ' (API key encrypted in local vaults/default/secrets.enc; never written to cloud repos)' : ''}${revNote}.`;
        }
      } catch (err) {
        if (outEl) {
          outEl.hidden = false;
          outEl.className = 'cd-banner cd-banner-err';
          outEl.textContent = err instanceof Error ? err.message : String(err);
        }
      } finally {
        btn.disabled = false;
        btn.textContent = pack.btn_save_ai;
      }
    });

    document.getElementById('btn-set-sync-ai')?.addEventListener('click', async () => {
      const btn = document.getElementById('btn-set-sync-ai');
      const outEl = document.getElementById('set-ai-output');
      const pack = langPack();
      if (!btn) return;
      btn.disabled = true;
      btn.textContent = pack.btn_syncing_running;
      try {
        const res = await rpcCall('ui/sync_hybrid_and_ai', { syncMode: true, syncAi: true, forceAi: true }, 45000);
        const rc = Number(res?.runningCount || 0);
        const mc = Array.isArray(res?.syncedModeProfiles) ? res.syncedModeProfiles.length : 0;
        const ac = Array.isArray(res?.syncedAiProfiles) ? res.syncedAiProfiles.length : 0;
        const zh = /^zh\b/i.test(locale);
        if (outEl) {
          outEl.hidden = false;
          outEl.className = `cd-banner ${res?.errors?.length ? 'cd-banner-warn' : 'cd-banner-ok'}`;
          outEl.textContent =
            rc === 0
              ? zh
                ? '当前暂无运行中的云桌面；配置已保存，下次唤醒时自动生效。'
                : 'No running desktops right now; settings will apply on next wake.'
              : zh
                ? `✓ 已即时同步 ${rc} 台运行中云桌面（半云模式 ${mc} 台 · AI 内存注入 ${ac} 台），无需重启容器。`
                : `✓ Synced ${rc} running desktop(s) (mode: ${mc}, AI memory inject: ${ac}) with zero restart.`;
        }
      } catch (err) {
        if (outEl) {
          outEl.hidden = false;
          outEl.className = 'cd-banner cd-banner-err';
          outEl.textContent = err instanceof Error ? err.message : String(err);
        }
      } finally {
        btn.disabled = false;
        btn.textContent = pack.btn_sync_running;
      }
    });

    document.getElementById('btn-set-clear-ai-key')?.addEventListener('click', async () => {
      const outEl = document.getElementById('set-ai-output');
      try {
        const res = await rpcCall('ui/save_ai_config', { clearApiKey: true }, 25000);
        setAiKeyConfigured = false;
        syncSetGlobalAiUi();
        if (outEl) {
          const rev = res?.revocation;
          const revOk = Array.isArray(rev?.revokedInstances) ? rev.revokedInstances.length : 0;
          const revFail = Array.isArray(rev?.failedRevocations) ? rev.failedRevocations.length : 0;
          const revOff = Array.isArray(rev?.unrevokedOffline) ? rev.unrevokedOffline.length : 0;
          outEl.hidden = false;
          outEl.className = `cd-banner ${revFail > 0 || revOff > 0 ? 'cd-banner-warn' : 'cd-banner-ok'}`;
          outEl.textContent = isZh()
            ? `已清除本机默认 Vault 中的全局 AI 模型密钥 · 运行中实例撤销成功 ${revOk} 台${revFail > 0 ? ` / 失败 ${revFail} 台` : ''}${revOff > 0 ? `（${revOff} 台离线，下次唤醒不会再注入）` : ''}。`
            : `Cleared global AI API key from default local Vault · revoked on ${revOk} running${revFail > 0 ? ` / ${revFail} failed` : ''}${revOff > 0 ? ` (${revOff} offline unrevoked)` : ''}.`;
        }
      } catch (err) {
        if (outEl) {
          outEl.hidden = false;
          outEl.className = 'cd-banner cd-banner-err';
          outEl.textContent = err instanceof Error ? err.message : String(err);
        }
      }
    });

    // Universal Visual Guide Lightbox Modal via shared.js (includes collapsed CNB least-privilege scopes & anchored settings iframe support)
    setGuideModal.bindDomEvents();
  }

  bindEvents();
  syncInitBackendVisibility();
  void initLocale().then(() => Promise.all([refreshSecrets(), loadKv(), refreshPluginHome(), refreshSetAiStatus()]));
})();
