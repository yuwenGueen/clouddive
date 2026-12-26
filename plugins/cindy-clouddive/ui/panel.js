/* global BroadcastChannel, fetch, crypto, document, window */
// CloudDive Cindy Plugin Panel v0.6.0 — One-Click Quick Start, Progressive Onboarding, Hybrid AI & Workbench
(function () {
  const shared = window.CloudDiveUiShared || {};
  const CHANNEL_NAME = shared.CHANNEL_NAME || 'clouddive-plugin-v1';
  const PRESET_RESOLUTIONS = ['1920x1080', '1280x800', '1440x900', '1600x900', '1920x1200', '2560x1440'];
  const rpcClient = shared.createRpcClient({
    channelName: CHANNEL_NAME,
    prefix: 'pnl',
    isZh: () => /^zh\b/i.test(locale),
    onBroadcast: (data) => handleChannelBroadcast(data),
  });
  const bc = rpcClient.bc;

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
      btn_init_now: '开始 3 步引导',
      btn_quick_start: '一键快速启动',
      btn_starting_quick: '正在快速启动…',
      btn_check_creds: '检查凭证状态',
      sec_create_vault_adv: '高级选项：多账号独立 Vault 隔离（可选）',
      sec_attach_adv: '高级选项：密钥续接方式',
      sec_init_spec_adv: '可选：自定义 CPU 核数 / 分辨率（默认 4 核 · 1920×1080）',
      sec_prefs_more: '更多交互与多任务偏好',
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
      ph_url_empty: '请先在 3 步引导中接入或新建私有仓',
      btn_go: '直达',
      btn_going: '打开中…',
      sec_resolution: '快捷分辨率',
      res_hint_live: '运行中无重启热切',
      res_hint_next: '下次唤醒自动对齐',
      res_hint_empty: '建档后可用',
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
      wb_iso_vault_title: '局部独立 Vault 凭证',
      iso_vault_readonly_hint: '该档案建档时已绑定独立 Vault 域，只读展示归属；更新令牌仅覆盖该域，绝不影响全局或其他档案。',
      ph_iso_token_update: '输入新令牌覆盖该隔离域',
      btn_update_token: '更新令牌',
      btn_updating: '更新中…',
      // 3-Step Consumer Onboarding
      step1_title: '选择云端后端',
      badge_recommended: '推荐',
      backend_cnb_sub: '国内直连 · 免费算力',
      backend_gh_sub: '海外网络 · 免费额度',
      step2_title: '连接账号令牌',
      step2_reuse_hint: '保存一次 · 默认复用',
      btn_rotate_token: '更换令牌',
      btn_use_pat_instead: '改用备用 PAT',
      btn_rotate_pat: '更换 PAT',
      btn_recheck: '重新检测',
      btn_recheck_gh: '重新检测本机 gh',
      btn_cancel: '取消',
      step2_connected_cnb: (login, orgCount) =>
        `已连接 CNB${login ? `（@${login}${orgCount > 0 ? ` · ${orgCount} 个组织` : ''}）` : ''} · 以后新建默认复用`,
      step2_connected_gh_cli: (login) =>
        `已通过本机 gh 连接 GitHub${login ? `（@${login}）` : ''} · 默认复用`,
      step2_connected_gh_pat: (login) =>
        `已连接 GitHub${login ? `（@${login} · PAT）` : '（PAT）'} · 以后新建默认复用`,
      step2_iso_note: '当前已开启「独立账号 / 局部独立 Vault」：下方填写的专属令牌将用于拉取与建档，绝不读取或覆盖全局默认令牌。',
      inline_cnb_title: '连接 CNB 访问令牌',
      inline_cnb_hint: '最省心：资源范围选「全部」，下面授权范围每一行直接把最右边一列点满即可（点「?」看完整示意图）。仅写入 Cindy 加密保险库。',
      inline_cnb_git_hint: '检测到旧版 CNB 令牌，在此再保存一次即可同步启用 Git 建仓与密钥读取绑定。',
      guide_help_aria: '查看 CNB 令牌权限勾选示例',
      guide_modal_title: 'CNB 令牌权限勾选参考',
      guide_modal_tip: 'CNB 权限项可能随时调整，最省心做法：到期时间选永久有效、资源范围选「全部」，下方每一行授权范围直接把最右边一列全点满即可（介意删除权限可跳过 *-delete 项）。',
      guide_zoom_hint_fit: '点击图片可切换 100% 放大查看',
      guide_zoom_hint_zoomed: '当前 100% 原图（可上下左右拖动查看，点击还原）',
      guide_zoom_in: '放大 100%',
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
      f_ai_vision_model: '视觉模型（可选）',
      f_ai_api_key: '模型 API Key（加密存本机 Vault）',
      f_ai_iso_key: '专属模型 API Key（仅存该独立 Vault）',
      confirm_iso_inherit_global: '确认授权该隔离档案跨域读取全局 default Vault 的 AI 模型密钥',
      ph_ai_api_key: '输入新 Key（留空保留已存密钥）',
      sec_hybrid_ai: '半云模式与全局 AI 模型',
      pill_ai_key_set: '已存本机密钥',
      pill_ai_key_unset: '未设密钥',
      pill_ai_key_cnb: 'CNB 内置免密',
      pref_hybrid_mode: '宿主半云模式（Hybrid）',
      pref_hybrid_mode_sub: '密钥留本机、锁定云端不写模型密钥；关闭可切回纯云',
      pref_hybrid_hide_chat: '隐藏云端内置聊天框（防套娃）',
      pref_hybrid_hide_chat_sub: '释放 100% 桌面画布；关闭即可随时呼出云端对话',
      pref_hybrid_compact_bar: '精简云端顶栏',
      pref_hybrid_compact_bar_sub: '保留地址栏、标签、分辨率与交还，收起冗余外层控件',
      pref_global_ai_enabled: '全局 AI 模型开机内存热注入',
      pref_global_ai_sub: '仅加密存本机 vaults/default/secrets.enc，绝不写云仓',
      sec_ai_adv: '可选：自定义 Base URL / 视觉模型 / 开机注入开关',
      pref_ai_inject_boot: '唤醒就绪后自动内存注入',
      btn_save_ai: '保存模型配置',
      btn_saving_ai: '保存中…',
      btn_sync_running: '立即同步到运行中云桌面',
      btn_syncing_running: '同步中…',
      btn_clear_key: '清除密钥',
      msg_ai_saved: (k) => (k ? '✓ 全局 AI 模型配置与本机加密密钥已保存（不写入云端仓库）。' : '✓ 全局 AI 模型配置已保存。'),
      msg_ai_key_cleared: '已清除本机默认 Vault 中的全局 AI 模型密钥。',
      msg_sync_done: (rc, mc, ac) =>
        rc === 0
          ? '当前暂无运行中的云桌面；配置已保存，下次唤醒时自动生效。'
          : `✓ 已同步 ${rc} 台运行中云桌面（模式更新 ${mc} 台 · AI 内存注入 ${ac} 台），无需重启容器。`,
      btn_close: '关闭',
      ph_cnb_token: '粘贴 CNB_TOKEN',
      btn_connect_cnb: '保存并连接 CNB',
      inline_gh_title: '连接 GitHub 访问令牌 (PAT)',
      inline_gh_hint: '未检测到本机 gh 登录。勾选 repo 与 codespace 权限粘贴后即可自动拉取仓库（也可先在终端运行 gh auth login 后点重新检测）。仅写入 Cindy 加密保险库。',
      ph_gh_token: '粘贴 ghp_... 或 github_pat_...',
      btn_connect_gh: '保存并连接 GitHub',
      btn_saving_secret: '连接中…',
      btn_save: '保存',
      link_cnb_token: '前往 CNB 创建令牌 ↗',
      link_gh_token: '前往 GitHub 创建 PAT ↗',
      vault_iso_toggle: '为该档案新开局部独立 Vault / 使用独立账号',
      vault_iso_sub: '默认关闭 = 复用全局默认令牌；开启 = 独立目录与独立密钥，多账号彻底不串号',
      f_vault_scope: '局部 Vault 域名称',
      f_vault_provider: '独立 Vault 提供方',
      opt_vault_enc: '本地独立加密 Vault（AES-256-GCM，推荐）',
      opt_vault_http: '本地回环 HTTP Vault 服务（如自建/企业 Vault）',
      f_vault_token_cnb: '该隔离域专属 CNB_TOKEN',
      f_vault_token_gh: '该隔离域专属 GitHub PAT',
      ph_vault_token: '仅加密存入 vaults/<scope>/secrets.enc，不污染全局',
      btn_discover_iso: '使用该独立令牌拉取组织与仓库',
      btn_discovering_iso: '正在用独立令牌拉取…',
      f_vault_endpoint: '回环 Vault 服务地址',
      f_vault_token_env: '鉴权令牌环境变量名（可选）',
      step3_title: '选择或新建私有仓',
      btn_refresh_repos: '刷新列表',
      mode_attach: '接入已有仓库',
      mode_create: '新建私有仓',
      discover_need_token: (b) => (b === 'github' ? '请先在第 2 步连接 GitHub 账号，连接后将自动拉取你的组织与私有仓。' : '请先在第 2 步保存 CNB 令牌，连接后将自动拉取你的组织与私有仓。'),
      discover_need_iso_token: '已开启独立账号模式：请在上方填入专属令牌并点「使用该独立令牌拉取组织与仓库」。',
      discover_loading: '正在拉取我的组织与私有仓库…',
      discover_done: (total, cdCount, unboundCount) =>
        unboundCount > 0
          ? `已发现 ${total} 个私有仓（含 ${unboundCount} 个未绑定的已有 CloudDive 仓，已为你置顶高亮）`
          : cdCount > 0
            ? `已发现 ${total} 个私有仓（${cdCount} 个 CloudDive 仓已全部绑定）`
            : `已发现 ${total} 个私有仓（未检测到已有 CloudDive 仓，可直接新建或选下方空仓初始化）`,
      discover_empty_priv: '当前账号下暂无私有仓库，建议直接切换到「新建私有仓」一键创建。',
      btn_goto_create: '切到「新建私有仓」',
      filter_all_owners: '全部组织 / 账号',
      badge_private: 'Private',
      badge_clouddive: 'CloudDive',
      badge_bound: (id) => `已绑定 · ${id}`,
      badge_other_priv: '私有仓',
      attach_already_bound_msg: (id) => `该仓库已绑定到档案「${id}」，无需重复建档。`,
      btn_switch_bound: '切换到该档案',
      f_secret_adoption: '密钥续接方式',
      f_user_api_token: '粘贴该仓原有 CLOUDDIVE_API_TOKEN',
      ph_user_api_token: '至少 16 位；仅写入本地保险库，不改远端',
      attach_inspecting: '正在核验私有仓属性与远端密钥指纹…',
      attach_cnb_matched: (fp) => `✓ 远端密钥与本地全局网关口令一致（指纹 ${fp}），将直接无损绑定（不改 .cnb.yml 与远端密钥）。`,
      attach_cnb_mismatch: (fp, hasAk) =>
        `检测到远端已有密钥（网关指纹 ${fp || '已有'}${hasAk ? ' · 含加密存档密钥' : ''}），默认推荐「独立 Vault 无损承接」，不断连运行中实例且不改动远端！`,
      attach_cnb_no_remote_sec: '未在远端密钥仓找到对应密钥文件，接入时将补充写入密钥（绝不覆盖 .cnb.yml）。',
      attach_gh_info: (hasLocal) =>
        hasLocal
          ? 'GitHub Codespaces Secrets 只写不可读。本地已有网关口令，可直接沿用绑定，或选择下方其他安全续接方式（绝不覆盖 .devcontainer 与存档密钥）。'
          : 'GitHub Codespaces Secrets 只写不可读。请粘贴该仓原有 CLOUDDIVE_API_TOKEN，或选择仅同步新网关口令（不动已有存档密钥）。',
      opt_adopt_inherit: '直接沿用全局 Vault 无损绑定（指纹一致 · 推荐）',
      opt_adopt_isolated: '独立 Vault 无损承接原密钥（推荐 · 不改远端/不断连）',
      opt_adopt_sync_api: '仅同步本地全局网关口令到远端（保留存档密钥不动）',
      opt_adopt_user_tok: '手动粘贴该仓原有 CLOUDDIVE_API_TOKEN（不改远端）',
      opt_gh_reuse: '沿用本地已保存网关口令直接绑定（不改远端）',
      opt_gh_user_tok: '粘贴该仓原有 CLOUDDIVE_API_TOKEN（不改远端）',
      opt_gh_sync_api: '重新生成并仅同步 CLOUDDIVE_API_TOKEN（不动存档密钥）',
      hint_adopt_isolated: '零破坏：在本地 Worker 进程内把远端原密钥直接加密存入独立 Vault，明文不离 Worker，不影响 CLI、其他设备或运行中实例。',
      hint_adopt_sync_api: '保留远端 CLOUDDIVE_ARCHIVE_KEY 绝对不动（历史加密存档不受影响）；若该仓当前正在运行，新网关口令将在下次重启后生效。',
      hint_adopt_user_tok: '将你粘贴的原网关口令写入本地保险库后直接绑定，不改动远端任何文件或密钥。',
      hint_adopt_inherit: '远端与本地口令完全匹配，直接绑定档案即可立即使用。',
      hint_gh_reuse: '直接绑定档案并沿用本地已保存的 CLOUDDIVE_API_TOKEN，不修改远端任何配置或 Secrets。',
      hint_gh_sync_api: '仅更新 GitHub Codespaces 的 CLOUDDIVE_API_TOKEN（绝不盲覆已有 CLOUDDIVE_ARCHIVE_KEY）；运行中 Codespace 下次重启生效。',
      attach_empty_warn: '该私有仓尚未包含 CloudDive 启动模板，接入时将自动写入配置并同步密钥（严禁公开仓）。',
      btn_attach_submit: '一键安全接入',
      btn_attach_init_submit: '初始化模板并接入',
      btn_attaching: '正在安全接入…',
      f_owner: '组织 / 用户名 (Owner)',
      opt_custom_owner: '手动输入其他组织…',
      btn_discover: '识别',
      btn_discovering: '识别中…',
      f_repo: '私有仓名称',
      f_profile: '档案 ID',
      f_cpus: 'CPU 核数',
      f_resolution: '默认分辨率',
      opt_cpu_2: '2 核',
      opt_cpu_4: '4 核',
      opt_cpu_8: '8 核',
      opt_cpu_16: '16 核',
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
      msg_cnb_saved: '✓ CNB 访问令牌已保存为默认复用凭证，正在自动拉取你的组织与私有仓…',
      msg_cnb_save_err: '保存 CNB 访问令牌失败，请重试或通过插件卡片上的设置按钮进入完整设置页保存。',
      msg_gh_saved: '✓ GitHub PAT 已保存为默认复用凭证，正在自动拉取你的组织与私有仓…',
      msg_gh_save_err: '保存 GitHub PAT 失败，请重试或通过插件卡片上的设置按钮进入完整设置页保存。',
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
        `✓ 已创建并初始化 ${b.toUpperCase()} 私有仓 ${repo}（档案 ${id}${isoScope ? ` · 独立 Vault: ${isoScope}` : ''}），现在可直接点上方「唤醒并打开」。`,
      msg_attach_done: (b, repo, id, isoScope, strategy) =>
        `✓ 已安全接入 ${b.toUpperCase()} 私有仓 ${repo}（档案 ${id}${isoScope ? ` · 独立 Vault: ${isoScope}` : ''} · ${strategy}），未修改原有启动配置与存档密钥，现在可直接点上方「唤醒并打开」。`,
      msg_need_user_api_tok: '请先输入该仓原有的 CLOUDDIVE_API_TOKEN（至少 16 位）。',
      msg_need_iso_token: '开启本地独立加密 Vault 时，请填写该隔离域专属平台令牌（绝不借用全局保险库）。',
      msg_need_iso_endpoint: '选择本地回环 HTTP Vault 时，请填写回环服务地址（如 http://127.0.0.1:8200）。',
      refresh_title: '刷新状态',
      add_profile_title: '新建或接入云桌面档案',
      empty_sub_hint: '3 步快速开始 · 选 CNB（推荐）→ 连一次令牌 → 接入或新建私有仓',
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
      btn_init_now: 'Start 3-Step Setup',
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
      ph_url_empty: 'Attach or create a private repo in 3-step setup first',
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
      wb_iso_vault_title: 'Isolated Vault Credentials',
      iso_vault_readonly_hint: 'Bound to an isolated Vault scope on creation (read-only). Updating a token overwrites only this scope.',
      ph_iso_token_update: 'Enter new token for this isolated scope',
      btn_update_token: 'Update Token',
      btn_updating: 'Updating…',
      step1_title: 'Choose Cloud Backend',
      badge_recommended: 'Recommended',
      backend_cnb_sub: 'Direct CN · Free compute',
      backend_gh_sub: 'Global · Free quota',
      step2_title: 'Connect Account Token',
      step2_reuse_hint: 'Save once · Reused by default',
      btn_rotate_token: 'Change Token',
      btn_use_pat_instead: 'Use Fallback PAT',
      btn_rotate_pat: 'Change PAT',
      btn_recheck: 'Recheck',
      btn_recheck_gh: 'Recheck local gh',
      btn_cancel: 'Cancel',
      step2_connected_cnb: (login, orgCount) =>
        `Connected CNB${login ? ` (@${login}${orgCount > 0 ? ` · ${orgCount} orgs` : ''})` : ''} · Reused by default`,
      step2_connected_gh_cli: (login) =>
        `Connected GitHub via local gh${login ? ` (@${login})` : ''} · Reused by default`,
      step2_connected_gh_pat: (login) =>
        `Connected GitHub${login ? ` (@${login} · PAT)` : ' (PAT)'} · Reused by default`,
      step2_iso_note: 'Isolated account / local Vault enabled: the dedicated token below will be used for discovery & setup without reading or modifying the global default token.',
      inline_cnb_title: 'Connect CNB Access Token',
      inline_cnb_hint: 'Easiest setup: choose "All" resources and select the rightmost option on every permission row (click "?" for the visual guide). Saved only to Cindy encrypted vault.',
      inline_cnb_git_hint: 'Legacy CNB token found; save once here to enable Git bootstrap & remote secret inspection.',
      guide_help_aria: 'View CNB token permission guide',
      guide_modal_title: 'CNB Token Permission Guide',
      guide_modal_tip: 'CNB permission items may change anytime. Easiest setup: set expiration to never expire, choose "All" resources, and select the rightmost option on every permission row below (skip *-delete rows if you prefer no delete scopes).',
      guide_zoom_hint_fit: 'Click the image to zoom to 100%',
      guide_zoom_hint_zoomed: '100% original size (scroll to pan, click to fit)',
      guide_zoom_in: 'Zoom 100%',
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
      f_ai_vision_model: 'Vision Model (optional)',
      f_ai_api_key: 'Model API Key (encrypted local Vault)',
      f_ai_iso_key: 'Dedicated API Key (stored only in isolated Vault)',
      confirm_iso_inherit_global: 'Confirm allowing this isolated profile to read the global default Vault AI key',
      ph_ai_api_key: 'Paste new key (leave blank to keep existing)',
      sec_hybrid_ai: 'Hybrid Mode & Global AI Model',
      pill_ai_key_set: 'Local Key Saved',
      pill_ai_key_unset: 'No Key',
      pill_ai_key_cnb: 'CNB Built-in',
      pref_hybrid_mode: 'Host Hybrid Mode',
      pref_hybrid_mode_sub: 'Keep keys local & lock cloud memory-only; turn off for pure cloud mode',
      pref_hybrid_hide_chat: 'Hide Cloud Built-in Chat Drawer',
      pref_hybrid_hide_chat_sub: 'Give 100% canvas to remote desktop; disable anytime to show cloud chat',
      pref_hybrid_compact_bar: 'Compact Cloud Top Bar',
      pref_hybrid_compact_bar_sub: 'Keep URL bar, tabs, resolution & handoff; hide redundant outer chrome',
      pref_global_ai_enabled: 'Auto Hot-Inject Global AI Model into RAM',
      pref_global_ai_sub: 'Encrypted only in local vaults/default/secrets.enc; never written to repos',
      sec_ai_adv: 'Optional: Custom Base URL / Vision Model / Boot Inject',
      pref_ai_inject_boot: 'Inject automatically when desktop wakes',
      btn_save_ai: 'Save AI Config',
      btn_saving_ai: 'Saving…',
      btn_sync_running: 'Sync Running Desktops Now',
      btn_syncing_running: 'Syncing…',
      btn_clear_key: 'Clear Key',
      msg_ai_saved: (k) => (k ? '✓ Global AI model config & encrypted local key saved (never written to cloud repos).' : '✓ Global AI model config saved.'),
      msg_ai_key_cleared: 'Cleared global AI API key from default local Vault.',
      msg_sync_done: (rc, mc, ac) =>
        rc === 0
          ? 'No running desktops right now; saved settings will apply automatically on next wake.'
          : `✓ Synced ${rc} running desktop(s) (mode: ${mc}, AI memory inject: ${ac}) with zero restart.`,
      btn_close: 'Close',
      ph_cnb_token: 'Paste CNB_TOKEN',
      btn_connect_cnb: 'Save & Connect CNB',
      inline_gh_title: 'Connect GitHub PAT',
      inline_gh_hint: 'No local gh login found. Paste a PAT with repo & codespace scopes to load your repos (or run gh auth login and click Recheck). Saved only in Cindy Vault.',
      ph_gh_token: 'Paste ghp_... or github_pat_...',
      btn_connect_gh: 'Save & Connect GitHub',
      btn_saving_secret: 'Connecting…',
      btn_save: 'Save',
      link_cnb_token: 'Create CNB Token ↗',
      link_gh_token: 'Create GitHub PAT ↗',
      vault_iso_toggle: 'Create isolated local Vault / separate account',
      vault_iso_sub: 'Off = reuse global token; On = separate directory & keys with zero cross-account mixing',
      f_vault_scope: 'Isolated Vault Scope',
      f_vault_provider: 'Isolated Vault Provider',
      opt_vault_enc: 'Local Encrypted Vault (AES-256-GCM, Recommended)',
      opt_vault_http: 'Local Loopback HTTP Vault Service',
      f_vault_token_cnb: 'Dedicated CNB_TOKEN for this Vault',
      f_vault_token_gh: 'Dedicated GitHub PAT for this Vault',
      ph_vault_token: 'Encrypted into vaults/<scope>/secrets.enc; never touches global Vault',
      btn_discover_iso: 'Fetch Orgs & Private Repos with This Token',
      btn_discovering_iso: 'Fetching with isolated token…',
      f_vault_endpoint: 'Loopback Vault Endpoint',
      f_vault_token_env: 'Auth Token Env Var (Optional)',
      step3_title: 'Attach Existing or Create Private Repo',
      btn_refresh_repos: 'Refresh',
      mode_attach: 'Attach Existing',
      mode_create: 'Create New Private',
      discover_need_token: (b) => (b === 'github' ? 'Connect GitHub in Step 2 first to load your orgs and private repos.' : 'Save your CNB token in Step 2 first to load your orgs and private repos.'),
      discover_need_iso_token: 'Isolated account mode is on: enter your dedicated token above and click Fetch Orgs & Private Repos.',
      discover_loading: 'Loading your organizations and private repos…',
      discover_done: (total, cdCount, unboundCount) =>
        unboundCount > 0
          ? `Found ${total} private repo(s), including ${unboundCount} unbound CloudDive repo(s) pinned at top`
          : cdCount > 0
            ? `Found ${total} private repo(s) (all ${cdCount} CloudDive repo(s) already bound)`
            : `Found ${total} private repo(s) (no CloudDive repo detected yet — create a new one or initialize an empty private repo)`,
      discover_empty_priv: 'No private repositories found in this account yet. Switch to "Create New Private" to create one.',
      btn_goto_create: 'Switch to Create New',
      filter_all_owners: 'All Organizations / Accounts',
      badge_private: 'Private',
      badge_clouddive: 'CloudDive',
      badge_bound: (id) => `Bound · ${id}`,
      badge_other_priv: 'Private Repo',
      attach_already_bound_msg: (id) => `Already bound to profile '${id}'.`,
      btn_switch_bound: 'Switch to Profile',
      f_secret_adoption: 'Secret Adoption Mode',
      f_user_api_token: 'Paste existing CLOUDDIVE_API_TOKEN',
      ph_user_api_token: '>= 16 chars; stored locally only, remote untouched',
      attach_inspecting: 'Checking private repo & remote secret fingerprint…',
      attach_cnb_matched: (fp) => `✓ Remote secret matches your local global gateway token (fp ${fp}). Lossless bind with zero remote edits.`,
      attach_cnb_mismatch: (fp, hasAk) =>
        `Remote secrets detected (fp ${fp || 'set'}${hasAk ? ' · archive key intact' : ''}). Recommended: lossless isolated Vault adoption (zero remote edits, running desktops stay connected).`,
      attach_cnb_no_remote_sec: 'Remote secrets file not found yet; attaching will sync secrets without modifying .cnb.yml.',
      attach_gh_info: (hasLocal) =>
        hasLocal
          ? 'GitHub Codespaces Secrets are write-only. Reuse your local gateway token directly, or pick another option below (never overwrites devcontainer or archive key).'
          : 'GitHub Codespaces Secrets are write-only. Paste the repo’s existing CLOUDDIVE_API_TOKEN or sync a new API token only (archive key untouched).',
      opt_adopt_inherit: 'Bind with Global Vault (Fingerprint Matched · Recommended)',
      opt_adopt_isolated: 'Adopt into Isolated Vault (Recommended · Zero Remote Edits)',
      opt_adopt_sync_api: 'Sync Global API Token Only (Keep Remote Archive Key)',
      opt_adopt_user_tok: 'Paste Existing CLOUDDIVE_API_TOKEN (Remote Untouched)',
      opt_gh_reuse: 'Reuse Local Gateway Token (Remote Untouched)',
      opt_gh_user_tok: 'Paste Existing CLOUDDIVE_API_TOKEN (Remote Untouched)',
      opt_gh_sync_api: 'Generate & Sync CLOUDDIVE_API_TOKEN Only (Keep Archive Key)',
      hint_adopt_isolated: 'Zero disruption: Worker copies remote secrets directly into an isolated encrypted Vault (plaintext never leaves Worker; CLI & running desktops stay intact).',
      hint_adopt_sync_api: 'Preserves remote CLOUDDIVE_ARCHIVE_KEY untouched so encrypted archives remain readable; running workspaces apply the new API token on next restart.',
      hint_adopt_user_tok: 'Saves your existing gateway token locally and binds immediately without touching remote files or secrets.',
      hint_adopt_inherit: 'Remote secret matches local global token — zero remote changes needed.',
      hint_gh_reuse: 'Binds profile using your existing local CLOUDDIVE_API_TOKEN without changing remote configs or Secrets.',
      hint_gh_sync_api: 'Updates only CLOUDDIVE_API_TOKEN in Codespaces Secrets (never blindly overwrites CLOUDDIVE_ARCHIVE_KEY).',
      attach_empty_warn: 'This private repo does not have CloudDive templates yet. Confirming will bootstrap templates and sync secrets (public repos refused).',
      btn_attach_submit: 'Attach Safely',
      btn_attach_init_submit: 'Initialize & Attach',
      btn_attaching: 'Attaching safely…',
      f_owner: 'Owner / Org',
      opt_custom_owner: 'Enter another org manually…',
      btn_discover: 'Detect',
      btn_discovering: 'Detecting…',
      f_repo: 'Private Repo Name',
      f_profile: 'Profile ID',
      f_cpus: 'CPU Cores',
      f_resolution: 'Default Resolution',
      opt_cpu_2: '2 cores',
      opt_cpu_4: '4 cores',
      opt_cpu_8: '8 cores',
      opt_cpu_16: '16 cores',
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
      msg_cnb_saved: '✓ CNB token saved as default. Loading your organizations & private repos…',
      msg_cnb_save_err: 'Failed to save CNB Token. Retry or open CloudDive Settings.',
      msg_gh_saved: '✓ GitHub PAT saved as default. Loading your organizations & private repos…',
      msg_gh_save_err: 'Failed to save GitHub PAT. Retry or open CloudDive Settings.',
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
        `✓ Created & initialized ${b.toUpperCase()} private repo ${repo} (profile ${id}${isoScope ? ` · Isolated Vault: ${isoScope}` : ''}). Click "Wake & Open" above to launch.`,
      msg_attach_done: (b, repo, id, isoScope, strategy) =>
        `✓ Safely attached ${b.toUpperCase()} private repo ${repo} (profile ${id}${isoScope ? ` · Isolated Vault: ${isoScope}` : ''} · ${strategy}) without modifying existing configs or archive keys. Click "Wake & Open" above.`,
      msg_need_user_api_tok: 'Enter the repo’s existing CLOUDDIVE_API_TOKEN (>= 16 chars).',
      msg_need_iso_token: 'Enter the dedicated platform token for this isolated encrypted Vault (global Vault is never borrowed).',
      msg_need_iso_endpoint: 'Enter a loopback HTTP Vault endpoint (e.g. http://127.0.0.1:8200).',
      refresh_title: 'Refresh Status',
      add_profile_title: 'New or Attach Cloud Desktop Profile',
      empty_sub_hint: '3-step quickstart · CNB (recommended) → Connect once → Attach or create private repo',
    },
  };

  let locale = 'zh-CN';
  let activeTab = 'workbench';
  let userSelectedTabManually = false;
  let selectedProfileId = '';
  let liveLoaded = false;
  let refreshInFlight = false;
  let pendingPrefWrites = 0;
  let toastTimer = null;
  let scrollTimer = null;
  let vaultScopeManuallyEdited = false;
  let globalAiKeyConfigured = false;
  let globalAiKeyMeta = { exists: false, pushable: false, needsResave: false, unverified: false, blocked: false, errorCode: '', error: '' };
  const discoveryGuard = shared.createRequestGuard();
  const inspectGuard = shared.createRequestGuard();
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

  // 3-step onboarding state
  let wizardBackend = 'cnb'; // default CNB (recommended)
  let wizardMode = 'create'; // 'attach' | 'create'
  let wizardModeUserChosen = false;
  let rotatingToken = false;
  const discoveryCache = {
    cnb: null,
    github: null,
  };
  let discoveryLoading = false;
  let discoveryError = '';
  let attachOwnerFilter = '';
  let selectedAttachSlug = '';
  let panelUserPickedRepo = false;
  let panelUserPickedOwner = false;
  let selectedInspectResult = null;
  let selectedInspectLoading = false;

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
  let liveProfilesById = new Map();
  let secretsStatus = {};
  let pluginHomeInfo = null;
  let pluginHomeStatus = 'loading';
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

  function deriveUniqueProfileId(backend, slugOrLeaf) {
    return shared.deriveRepoProfileId(
      backend,
      slugOrLeaf,
      (Array.isArray(kvState.profiles) ? kvState.profiles : []).map((x) => x.id),
    );
  }

  const generateStrongToken = shared.generateStrongToken;
  const deriveScopeSlug = shared.deriveScopeSlug;
  const deriveSecretsFilePlaceholder = shared.deriveSecretsFilePlaceholder;

  async function ensureInitSecretsReady({ apiTokenOnly = false } = {}) {
    return shared.ensureInitSecretsReady({ apiTokenOnly, isZh: isZh() });
  }

  async function saveGlobalGatewayToken(tok) {
    const clean = String(tok || '').trim();
    if (clean.length < 16) return { ok: false, primaryStatus: 0, mirrorStatus: 0, error: 'Token shorter than 16 chars' };
    const res = await shared.saveSecretPair('clouddive_api_token', 'gateway_sync_token', clean, { isZh: isZh() });
    if (!res.ok) throw new Error(res.error || 'Failed to save gateway token');
    return res;
  }

  function rpcCall(method, params, timeoutMs) {
    return rpcClient.rpcCall(method, params, timeoutMs);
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
          repoStableId: p.repoStableId || '',
          secretBindingVerified: p.secretBindingVerified === true,
          secretBindingUnverified: p.secretBindingUnverified === true,
          templateDriftFrozen: p.templateDriftFrozen === true,
          pendingSecretsSync: p.pendingSecretsSync || null,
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
        repoStableId: live.repoStableId || p.repoStableId || '',
        secretBindingVerified: live.secretBindingVerified !== undefined ? live.secretBindingVerified === true : p.secretBindingVerified === true,
        secretBindingUnverified: live.secretBindingUnverified !== undefined ? live.secretBindingUnverified === true : p.secretBindingUnverified === true,
        templateDriftFrozen: live.templateDriftFrozen !== undefined ? live.templateDriftFrozen === true : p.templateDriftFrozen === true,
        pendingSecretsSync: live.pendingSecretsSync || p.pendingSecretsSync || null,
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

  function isGlobalCredReadyFor(backend) {
    if (backend === 'github') {
      return Boolean(secretsStatus.github_token?.hostAvailable || secretsStatus.github_token?.saved);
    }
    return Boolean(secretsStatus.cnb_token?.saved && secretsStatus.cnb_git_token?.saved);
  }

  function setTab(nextTab, { auto = false } = {}) {
    if (!auto) userSelectedTabManually = true;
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
      renderOnboarding();
      if (!Boolean($('init-vault-isolated')?.checked) && isGlobalCredReadyFor(wizardBackend) && !discoveryCache[wizardBackend] && !discoveryLoading) {
        void discoverAccountRepos({ backend: wizardBackend });
      }
    } else if (nextTab === 'prefs' && pluginHomeStatus !== 'ready') {
      void refreshPluginHome();
    }
  }

  function setWizardBackend(nextBackend, { triggerDiscover = true } = {}) {
    const b = nextBackend === 'github' ? 'github' : 'cnb';
    wizardBackend = b;
    rotatingToken = false;
    wizardModeUserChosen = false;
    attachOwnerFilter = '';
    selectedAttachSlug = '';
    panelUserPickedRepo = false;
    panelUserPickedOwner = false;
    selectedInspectResult = null;
    discoveryError = '';
    // Clear stale candidates/owner and invalidate any in-flight discovery/inspect responses
    discoveryGuard.next();
    inspectGuard.next();
    discoveryCache[b] = null;
    const ownerInp = $('init-owner');
    if (ownerInp) ownerInp.value = '';
    const hiddenEl = $('init-backend');
    if (hiddenEl) hiddenEl.value = b;

    renderHero();
    renderOnboarding();

    const isIso = Boolean($('init-vault-isolated')?.checked);
    if (triggerDiscover && !isIso && isGlobalCredReadyFor(b)) {
      void discoverAccountRepos({ backend: b });
    }
  }

  function setWizardMode(nextMode, { user = false } = {}) {
    if (user) wizardModeUserChosen = true;
    wizardMode = nextMode === 'attach' ? 'attach' : 'create';
    const attachTab = $('mode-tab-attach');
    const createTab = $('mode-tab-create');
    const attachPane = $('step3-attach-pane');
    const createPane = $('panel-init-form');
    if (attachTab) {
      attachTab.classList.toggle('is-active', wizardMode === 'attach');
      attachTab.setAttribute('aria-selected', wizardMode === 'attach' ? 'true' : 'false');
    }
    if (createTab) {
      createTab.classList.toggle('is-active', wizardMode === 'create');
      createTab.setAttribute('aria-selected', wizardMode === 'create' ? 'true' : 'false');
    }
    if (attachPane) attachPane.hidden = wizardMode !== 'attach';
    if (createPane) createPane.hidden = wizardMode !== 'create';
    syncWizardVaultScopeDefault();
    syncAttachAiOverrideUi();
  }

  const guideModalCtrl = shared.createGuideModalController({
    getPack: () => pack(),
    isZh: () => isZh(),
    anchorToTrigger: false,
  });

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
    document.querySelectorAll('[data-open-cnb-guide]').forEach((btn) => {
      btn.setAttribute('aria-label', p.guide_help_aria);
      btn.setAttribute('title', p.guide_help_aria);
    });
    const closeGuideBtn = $('btn-close-cnb-guide');
    if (closeGuideBtn) {
      closeGuideBtn.setAttribute('aria-label', p.btn_close);
      closeGuideBtn.setAttribute('title', p.btn_close);
    }
    guideModalCtrl.refreshLocale();
    syncGlobalAiUi();
    renderAll();
  }

  function openGuideModal(guideKey, triggerEl) {
    guideModalCtrl.open(guideKey || 'cnb-token', triggerEl);
  }

  function closeCnbGuideModal() {
    guideModalCtrl.close();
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
    const pendingUnlockBox = $('panel-pending-unlock-box');

    if (!prof) {
      if (pendingUnlockBox) {
        pendingUnlockBox.hidden = true;
        pendingUnlockBox.textContent = '';
      }
      const qsDecision = typeof shared.computeQuickStartDecision === 'function'
        ? shared.computeQuickStartDecision({
            backend: wizardBackend,
            credsReady: isGlobalCredReadyFor(wizardBackend),
            discovery: discoveryCache[wizardBackend] || null,
            selectedOwner: panelUserPickedOwner ? String($('init-owner')?.value || '').trim() : '',
            selectedRepo: panelUserPickedRepo ? (selectedAttachSlug || '') : '',
            userPickedOwner: panelUserPickedOwner,
            userPickedRepo: panelUserPickedRepo,
            isZh: isZh(),
          })
        : null;
      if (nameEl) nameEl.textContent = p.unconfigured_name;
      if (backendBadge) backendBadge.hidden = true;
      if (vaultBadge) vaultBadge.hidden = true;
      if (setDefBtn) setDefBtn.hidden = true;
      if (capsule) capsule.className = 'cd-status-capsule is-warn';
      if (dot) dot.className = 'cd-dot is-warn';
      if (statusTxt) statusTxt.textContent = liveLoaded ? p.status_unconfigured : p.loading_status;
      if (restoreWarn) restoreWarn.hidden = true;
      if (subEl) {
        subEl.textContent = qsDecision?.hint || p.empty_sub_hint;
        subEl.hidden = false;
      }
      if (restartStrip) restartStrip.hidden = true;
      if (primaryBtn) {
        primaryBtn.className = 'cd-btn cd-btn-primary';
        primaryBtn.textContent = qsDecision?.buttonLabel || p.btn_quick_start || p.btn_init_now;
        primaryBtn.dataset.action = 'quick-start';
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

    const isPendingSecrets = Boolean(prof.pendingSecretsSync?.required === true);
    if (isPendingSecrets) {
      const ps = prof.pendingSecretsSync || {};
      const credSrc = ps.credentialSource || (isIso ? 'isolated-vault' : 'global-vault');
      const vScope = ps.vaultScope || (isIso ? prof.vaultScope : 'default');
      const secretsUrl = ps.secretsUrl || (isGh ? `https://github.com/${prof.repo}/settings/secrets/codespaces` : '');
      if (capsule) capsule.className = 'cd-status-capsule is-warn';
      if (dot) dot.className = 'cd-dot is-warn';
      if (statusTxt) statusTxt.textContent = isZh() ? '待补齐密钥 · 已锁出站' : 'Secrets Pending · Locked';
      if (restartStrip) restartStrip.hidden = true;
      if (primaryBtn) {
        primaryBtn.className = 'cd-btn cd-btn-primary';
        primaryBtn.textContent = isZh() ? '展开下方核验解锁' : 'Verify & Unlock Below';
        primaryBtn.dataset.action = 'pending-secrets-guide';
        primaryBtn.disabled = false;
      }
      if (secondaryBtn) {
        secondaryBtn.className = 'cd-btn cd-btn-secondary';
        secondaryBtn.textContent = p.btn_doctor;
        secondaryBtn.dataset.action = 'doctor';
        secondaryBtn.disabled = false;
      }
      // P2-1 & P1-3: Render interactive 3-checkbox + fenced 6-tuple unlock card directly in Panel!
      if (pendingUnlockBox) {
        pendingUnlockBox.hidden = false;
        pendingUnlockBox.textContent = '';
        pendingUnlockBox.dataset.pendingUnlockProfile = prof.id;
        const zh = isZh();
        const intro = document.createElement('div');
        intro.className = 'cd-card-note';
        intro.textContent = zh
          ? `待补齐密钥（${prof.repo} · ${credSrc}/${vScope}）：请在平台配置 CLOUDDIVE_API_TOKEN 与 CLOUDDIVE_ARCHIVE_KEY 后勾选下方全部确认项并原地核验解锁。`
          : `Pending secrets (${prof.repo} · ${credSrc}/${vScope}): configure secrets on platform, check all boxes, then unlock here.`;
        pendingUnlockBox.appendChild(intro);
        if (secretsUrl) {
          const link = document.createElement('a');
          link.className = 'cd-link-inline';
          link.href = secretsUrl;
          link.textContent = zh ? `前往配置 Codespaces Secrets ↗` : `Open Codespaces Secrets ↗`;
          pendingUnlockBox.appendChild(link);
        }
        const mkCb = (key, labelTxt) => {
          const lbl = document.createElement('label');
          lbl.className = 'cd-check';
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.dataset.pendingCheck = key;
          cb.dataset.profileId = prof.id;
          const sp = document.createElement('span');
          sp.textContent = labelTxt;
          lbl.appendChild(cb);
          lbl.appendChild(sp);
          pendingUnlockBox.appendChild(lbl);
          return cb;
        };
        const c1 = mkCb('confirmTargetRepo', zh ? `已确认目标仓库 ${prof.repo}` : `Confirmed target repo ${prof.repo}`);
        const c2 = mkCb('confirmApiTokenConfigured', zh ? '已确认 CLOUDDIVE_API_TOKEN 一致' : 'Confirmed CLOUDDIVE_API_TOKEN');
        const c3 = mkCb('confirmArchiveKeyConfigured', zh ? '已确认 CLOUDDIVE_ARCHIVE_KEY 已配置' : 'Confirmed CLOUDDIVE_ARCHIVE_KEY');
        const uBtn = document.createElement('button');
        uBtn.type = 'button';
        uBtn.className = 'cd-btn cd-btn-primary cd-btn-sm';
        uBtn.dataset.pendingUnlockBtn = prof.id;
        uBtn.disabled = true;
        uBtn.textContent = zh ? '确认已完成密钥配置并核验解锁' : 'Confirm Secrets & Verify Unlock';
        const syncU = () => { uBtn.disabled = !(c1.checked && c2.checked && c3.checked); };
        c1.addEventListener('change', syncU);
        c2.addEventListener('change', syncU);
        c3.addEventListener('change', syncU);
        uBtn.addEventListener('click', async () => {
          if (!(c1.checked && c2.checked && c3.checked)) return;
          uBtn.disabled = true;
          try {
            await rpcCall(
              'ui/confirm_pending_secrets_sync',
              {
                profileId: prof.id,
                expectedPendingOpId: String(ps.pendingOpId || ''),
                expectedPendingGeneration: Number(ps.pendingGeneration || 1),
                expectedRepo: String(prof.repo || ''),
                expectedRepoStableId: String(ps.repoStableId || prof.repoStableId || ''),
                expectedCredentialSource: credSrc,
                expectedVaultScope: vScope,
                confirmTargetRepo: true,
                confirmApiTokenConfigured: true,
                confirmArchiveKeyConfigured: true,
              },
              35000,
            );
            showNotice(zh ? `✓ 档案「${prof.id}」密钥核验通过并已解锁` : `✓ Profile '${prof.id}' verified and unlocked`, 'ok');
            await Promise.all([loadKv(), refreshStatuses()]);
          } catch (err) {
            showNotice(err instanceof Error ? err.message : String(err), 'err');
            syncU();
          }
        });
        pendingUnlockBox.appendChild(uBtn);
      }
      return;
    }
    if (pendingUnlockBox) {
      pendingUnlockBox.hidden = true;
      pendingUnlockBox.textContent = '';
    }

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

    const urlInput = $('panel-url-input');
    const urlGo = $('panel-url-go');
    if (urlInput) {
      urlInput.disabled = !prof;
      urlInput.placeholder = prof ? p.ph_url : p.ph_url_empty;
    }
    if (urlGo) urlGo.disabled = !prof;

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

    const btnSave = $('btn-act-save');
    const btnArchives = $('btn-act-archives');
    if (btnSave) btnSave.disabled = !running;
    if (btnArchives) {
      btnArchives.disabled = !prof;
      btnArchives.classList.toggle('is-open', archivesOpen);
      btnArchives.setAttribute('aria-expanded', archivesOpen ? 'true' : 'false');
    }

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

  // -------------------------------------------------------------------------
  // 3-Step Consumer Onboarding Rendering & Account Repo Discovery
  // -------------------------------------------------------------------------

  function renderStep1And2() {
    const p = pack();
    const b = wizardBackend;
    const isIso = Boolean($('init-vault-isolated')?.checked);
    const vMode = $('init-vault-mode')?.value === 'local-http' ? 'local-http' : 'file-encrypted';

    // Step 1 backend cards
    const cnbCard = $('btn-pick-cnb');
    const ghCard = $('btn-pick-github');
    if (cnbCard) {
      cnbCard.classList.toggle('is-selected', b === 'cnb');
      cnbCard.setAttribute('aria-checked', b === 'cnb' ? 'true' : 'false');
    }
    if (ghCard) {
      ghCard.classList.toggle('is-selected', b === 'github');
      ghCard.setAttribute('aria-checked', b === 'github' ? 'true' : 'false');
    }

    // Step 2 symmetric CNB / GitHub credential state
    const cnbTokenOk = Boolean(secretsStatus.cnb_token?.saved);
    const cnbGitOk = Boolean(secretsStatus.cnb_git_token?.saved);
    const ghCliOk = Boolean(secretsStatus.github_token?.hostAvailable);
    const ghPatOk = Boolean(secretsStatus.github_token?.saved);
    const credReady = b === 'github' ? (ghCliOk || ghPatOk) : (cnbTokenOk && cnbGitOk);

    const step2Num = $('step-2-num');
    const connStrip = $('step2-connected-strip');
    const connText = $('step2-connected-text');
    const rotateBtn = $('btn-step2-rotate');
    const isoNote = $('step2-iso-note');
    const cnbBox = $('panel-cnb-token-box');
    const cnbHint = $('inline-cnb-hint');
    const cnbCancel = $('btn-cancel-cnb-rotate');
    const ghBox = $('panel-gh-token-box');
    const ghCancel = $('btn-cancel-gh-rotate');

    if (step2Num) {
      step2Num.className = `cd-step-num ${isIso ? 'is-done' : credReady ? 'is-ok' : ''}`;
    }

    if (isoNote) isoNote.hidden = !isIso;

    if (isIso) {
      if (connStrip) connStrip.hidden = true;
      if (cnbBox) cnbBox.hidden = true;
      if (ghBox) ghBox.hidden = true;
    } else if (credReady && !rotatingToken) {
      const cached = discoveryCache[b];
      const login = cached?.account?.login || '';
      const orgCount = Array.isArray(cached?.owners) ? cached.owners.length : 0;
      if (connStrip) connStrip.hidden = false;
      if (connText) {
        if (b === 'cnb') connText.textContent = p.step2_connected_cnb(login, orgCount);
        else if (ghCliOk) connText.textContent = p.step2_connected_gh_cli(login);
        else connText.textContent = p.step2_connected_gh_pat(login);
      }
      if (rotateBtn) {
        rotateBtn.textContent = b === 'cnb' ? p.btn_rotate_token : ghCliOk ? p.btn_use_pat_instead : p.btn_rotate_pat;
      }
      if (cnbBox) cnbBox.hidden = true;
      if (ghBox) ghBox.hidden = true;
    } else {
      if (connStrip) connStrip.hidden = true;
      if (cnbBox) cnbBox.hidden = b !== 'cnb';
      if (ghBox) ghBox.hidden = b !== 'github';
      if (b === 'cnb' && cnbHint) {
        cnbHint.textContent = cnbTokenOk && !cnbGitOk ? p.inline_cnb_git_hint : p.inline_cnb_hint;
      }
      if (cnbCancel) cnbCancel.hidden = !credReady;
      if (ghCancel) ghCancel.hidden = !credReady;
    }

    // Isolated Vault toggle UI
    const isoBox = $('init-vault-config');
    if (isoBox) isoBox.hidden = !isIso;
    const tokWrap = $('init-vault-token-wrap');
    const tokLabel = $('init-vault-token-label');
    const isoGuideBtn = $('btn-cnb-guide-iso');
    const httpWrap = $('init-vault-http-wrap');
    if (tokWrap) tokWrap.hidden = vMode !== 'file-encrypted';
    if (httpWrap) httpWrap.hidden = vMode !== 'local-http';
    if (tokLabel) tokLabel.textContent = b === 'github' ? p.f_vault_token_gh : p.f_vault_token_cnb;
    if (isoGuideBtn) {
      isoGuideBtn.hidden = false;
      isoGuideBtn.dataset.openGuide = b === 'github' ? 'github-pat' : 'cnb-token';
    }
    const ownerGuideBtn = $('btn-cnb-owner-guide');
    if (ownerGuideBtn) ownerGuideBtn.hidden = b !== 'cnb';
    syncInitAiOverrideUi();
    syncAttachAiOverrideUi();
    syncWizardVaultScopeDefault();

    const profVal = String($('init-profile')?.value || '').trim();
    const cnbAdv = $('init-cnb-secrets-details');
    if (cnbAdv) cnbAdv.hidden = b !== 'cnb';
    const secFileInput = $('init-secrets-file');
    if (secFileInput) {
      secFileInput.placeholder = deriveSecretsFilePlaceholder(profVal || 'cindy-desktop');
    }
  }

  function syncWizardVaultScopeDefault() {
    const scopeInput = $('init-vault-scope');
    if (!scopeInput || vaultScopeManuallyEdited) return;
    const attachProf = String($('attach-profile-id')?.value || '').trim();
    const createProf = String($('init-profile')?.value || '').trim();
    const activeProfileId = wizardMode === 'attach' && attachProf ? attachProf : createProf || 'cindy-desktop';
    scopeInput.value = deriveScopeSlug(activeProfileId);
  }

  function syncAttachAiOverrideUi() {
    const isIso = Boolean($('init-vault-isolated')?.checked);
    shared.syncIsolatedAiPolicyControl({
      isIso,
      modeEl: $('attach-ai-override-mode'),
      customBox: $('attach-ai-override-custom'),
      confirmWrap: $('attach-allow-global-inherit-wrap'),
      confirmCheckbox: $('attach-allow-global-inherit'),
    });
  }

  function renderOwnerControls(owners, { ownersComplete = true } = {}) {
    const p = pack();
    const sel = $('init-owner-select');
    const manualWrap = $('init-owner-manual-wrap');
    const ownerInp = $('init-owner');
    const list = Array.isArray(owners) ? owners : [];

    if (!sel || !manualWrap || !ownerInp) return;
    if (list.length === 0) {
      sel.hidden = true;
      manualWrap.hidden = false;
      return;
    }

    const prevVal = String(ownerInp.value || '').trim();
    sel.textContent = '';
    if (list.length > 1 || !ownersComplete) {
      const ph = document.createElement('option');
      ph.value = '';
      ph.textContent = isZh() ? `请选择组织（共 ${list.length} 个）…` : `Select an org (${list.length} available)…`;
      sel.appendChild(ph);
    }
    for (const o of list) {
      const opt = document.createElement('option');
      opt.value = o;
      opt.textContent = o;
      sel.appendChild(opt);
    }
    const customOpt = document.createElement('option');
    customOpt.value = '__custom__';
    customOpt.textContent = p.opt_custom_owner;
    sel.appendChild(customOpt);

    sel.hidden = false;
    if (prevVal && list.includes(prevVal)) {
      sel.value = prevVal;
      manualWrap.hidden = true;
    } else if (!prevVal && ownersComplete && list.length === 1) {
      sel.value = list[0];
      ownerInp.value = list[0];
      manualWrap.hidden = true;
    } else if (!prevVal) {
      // NEVER pre-select owners[0] as authorized when multiple orgs exist or ownersComplete is false!
      sel.value = '';
      ownerInp.value = '';
      manualWrap.hidden = true;
    } else {
      sel.value = '__custom__';
      manualWrap.hidden = false;
    }
  }

  function renderAdoptionHint() {
    const p = pack();
    const modeSel = $('attach-adoption-mode');
    const hintEl = $('attach-adoption-hint');
    const tokWrap = $('attach-user-token-wrap');
    if (!modeSel || !hintEl || !tokWrap) return;
    const val = modeSel.value;
    tokWrap.hidden = val !== 'user-supplied-token';
    if (val === 'inherit-global') hintEl.textContent = p.hint_adopt_inherit;
    else if (val === 'adopt-isolated') hintEl.textContent = p.hint_adopt_isolated;
    else if (val === 'sync-api-token-only') hintEl.textContent = wizardBackend === 'github' ? p.hint_gh_sync_api : p.hint_adopt_sync_api;
    else if (val === 'user-supplied-token') hintEl.textContent = p.hint_adopt_user_tok;
    else if (val === 'reuse-local') hintEl.textContent = p.hint_gh_reuse;
    else hintEl.textContent = '';
  }

  function renderAttachConfirmBox() {
    const p = pack();
    const form = $('panel-attach-form');
    if (!form) return;
    const cached = discoveryCache[wizardBackend];
    const repos = Array.isArray(cached?.repos) ? cached.repos : [];
    const repo = repos.find((r) => r.slug === selectedAttachSlug);

    if (!repo) {
      form.hidden = true;
      return;
    }
    form.hidden = false;

    const slugEl = $('attach-selected-slug');
    if (slugEl) slugEl.textContent = repo.slug;

    const boundBox = $('attach-already-bound-box');
    const boundTxt = $('attach-already-bound-text');
    const unboundFields = $('attach-unbound-fields');
    if (repo.alreadyBoundProfileId) {
      if (boundBox) boundBox.hidden = false;
      if (boundTxt) boundTxt.textContent = p.attach_already_bound_msg(repo.alreadyBoundProfileId);
      if (unboundFields) unboundFields.hidden = true;
      return;
    }

    if (boundBox) boundBox.hidden = true;
    if (unboundFields) unboundFields.hidden = false;

    const cdBox = $('attach-clouddive-box');
    const emptyBox = $('attach-empty-repo-box');
    const submitBtn = $('btn-attach-submit');
    const isIso = Boolean($('init-vault-isolated')?.checked);
    const effProbeState =
      selectedInspectResult && selectedInspectResult.repo === repo.slug && selectedInspectResult.probeState
        ? selectedInspectResult.probeState
        : repo.probeState || (repo.isCloudDive ? 'confirmed_clouddive' : 'unprobed');
    const effProbeError =
      (selectedInspectResult && selectedInspectResult.repo === repo.slug ? selectedInspectResult.probeError : '') ||
      repo.probeError ||
      '';

    if (selectedInspectLoading || effProbeState === 'unprobed') {
      if (cdBox) cdBox.hidden = false;
      if (emptyBox) emptyBox.hidden = true;
      const statusEl = $('attach-inspect-status');
      if (statusEl) {
        statusEl.className = 'cd-adopt-status';
        statusEl.textContent = p.attach_inspecting;
      }
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = p.attach_inspecting;
      }
      return;
    }

    if (effProbeState === 'probe_failed') {
      if (cdBox) cdBox.hidden = false;
      if (emptyBox) emptyBox.hidden = true;
      const statusEl = $('attach-inspect-status');
      if (statusEl) {
        statusEl.className = 'cd-adopt-status is-warn';
        statusEl.textContent = isZh()
          ? `探测仓库模板失败（${effProbeError || '网络/权限异常'}），为防覆盖已有配置或存档密钥已禁止当作空仓初始化；请点击刷新重试。`
          : `Template probe failed (${effProbeError || 'network/auth error'}). Refusing to initialize as empty; retry refresh.`;
      }
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = isZh() ? '探测失败，暂不可接入' : 'Probe Failed';
      }
      return;
    }

    if (submitBtn) submitBtn.disabled = false;

    if (effProbeState !== 'confirmed_clouddive') {
      if (cdBox) cdBox.hidden = true;
      if (emptyBox) emptyBox.hidden = false;
      if (submitBtn) submitBtn.textContent = p.btn_attach_init_submit;
      return;
    }

    if (cdBox) cdBox.hidden = false;
    if (emptyBox) emptyBox.hidden = true;
    if (submitBtn) submitBtn.textContent = p.btn_attach_submit;

    const statusEl = $('attach-inspect-status');
    const modeSel = $('attach-adoption-mode');
    if (!statusEl || !modeSel) return;

    if (selectedInspectLoading) {
      statusEl.className = 'cd-adopt-status';
      statusEl.textContent = p.attach_inspecting;
    }

    const prevSelectedMode = modeSel.value;
    modeSel.textContent = '';

    if (wizardBackend === 'cnb') {
      const secInsp = selectedInspectResult?.secretsInspect;
      const matched = Boolean(!isIso && secInsp?.exists && secInsp?.hasApiToken && secInsp?.matchesLocalGatewayToken);
      if (!selectedInspectLoading) {
        if (matched) {
          statusEl.className = 'cd-adopt-status is-ok';
          statusEl.textContent = p.attach_cnb_matched(secInsp.apiTokenFingerprint || '');
        } else if (secInsp && !secInsp.exists) {
          statusEl.className = 'cd-adopt-status is-warn';
          statusEl.textContent = p.attach_cnb_no_remote_sec;
        } else {
          statusEl.className = 'cd-adopt-status is-warn';
          statusEl.textContent = p.attach_cnb_mismatch(secInsp?.apiTokenFingerprint || '', Boolean(secInsp?.hasArchiveKey));
        }
      }

      const opts = [];
      if (matched) {
        opts.push(['inherit-global', p.opt_adopt_inherit]);
      }
      opts.push(['adopt-isolated', p.opt_adopt_isolated]);
      if (!isIso) {
        opts.push(['sync-api-token-only', p.opt_adopt_sync_api]);
      }
      opts.push(['user-supplied-token', p.opt_adopt_user_tok]);

      for (const [val, label] of opts) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = label;
        modeSel.appendChild(opt);
      }
      if (prevSelectedMode && opts.some(([v]) => v === prevSelectedMode)) {
        modeSel.value = prevSelectedMode;
      } else {
        modeSel.value = matched ? 'inherit-global' : 'adopt-isolated';
      }
    } else {
      const hasLocalGw = Boolean(
        selectedInspectResult?.localGatewayTokenPresent !== undefined
          ? selectedInspectResult.localGatewayTokenPresent
          : secretsStatus.clouddive_api_token?.saved,
      );
      if (!selectedInspectLoading) {
        statusEl.className = `cd-adopt-status ${hasLocalGw ? 'is-ok' : 'is-warn'}`;
        statusEl.textContent = p.attach_gh_info(hasLocalGw);
      }
      const opts = [];
      if (!isIso && hasLocalGw) {
        opts.push(['reuse-local', p.opt_gh_reuse]);
      }
      opts.push(['user-supplied-token', p.opt_gh_user_tok]);
      opts.push(['sync-api-token-only', p.opt_gh_sync_api]);
      for (const [val, label] of opts) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = label;
        modeSel.appendChild(opt);
      }
      if (prevSelectedMode && opts.some(([v]) => v === prevSelectedMode)) {
        modeSel.value = prevSelectedMode;
      } else {
        modeSel.value = !isIso && hasLocalGw ? 'reuse-local' : 'user-supplied-token';
      }
    }

    renderAdoptionHint();
  }

  function renderStep3Repos() {
    const p = pack();
    const b = wizardBackend;
    const isIso = Boolean($('init-vault-isolated')?.checked);
    const credReady = isGlobalCredReadyFor(b);
    const cached = discoveryCache[b];

    const step3Num = $('step-3-num');
    const bar = $('discover-status-bar');
    const countBadge = $('mode-attach-count');
    const ownerWrap = $('attach-owner-filter-wrap');
    const ownerFilterEl = $('attach-owner-filter');
    const listEl = $('attach-repo-list');

    const repos = Array.isArray(cached?.repos) ? cached.repos : [];
    const owners = Array.isArray(cached?.owners) ? cached.owners : [];
    const cdCount = repos.filter((r) => r.isCloudDive).length;
    const unboundCdCount = repos.filter((r) => r.isCloudDive && !r.alreadyBoundProfileId).length;

    if (step3Num) {
      step3Num.className = `cd-step-num ${repos.length > 0 ? 'is-done' : ''}`;
    }

    if (countBadge) {
      countBadge.hidden = repos.length === 0;
      countBadge.textContent = String(repos.length);
    }

    if (bar) {
      if (discoveryLoading) {
        bar.hidden = false;
        bar.className = 'cd-discover-bar';
        bar.textContent = p.discover_loading;
      } else if (discoveryError) {
        bar.hidden = false;
        bar.className = 'cd-discover-bar is-err';
        bar.textContent = discoveryError;
      } else if (isIso && !cached) {
        bar.hidden = false;
        bar.className = 'cd-discover-bar';
        bar.textContent = p.discover_need_iso_token;
      } else if (!isIso && !credReady) {
        bar.hidden = false;
        bar.className = 'cd-discover-bar';
        bar.textContent = p.discover_need_token(b);
      } else if (cached) {
        bar.hidden = false;
        bar.className = `cd-discover-bar ${unboundCdCount > 0 ? 'is-ok' : ''}`;
        bar.textContent = repos.length > 0 ? p.discover_done(repos.length, cdCount, unboundCdCount) : p.discover_empty_priv;
      } else {
        bar.hidden = true;
      }
    }

    // Owner filter dropdown in Attach pane
    if (ownerWrap && ownerFilterEl) {
      if (owners.length > 1) {
        ownerWrap.hidden = false;
        ownerFilterEl.textContent = '';
        const allOpt = document.createElement('option');
        allOpt.value = '';
        allOpt.textContent = p.filter_all_owners;
        ownerFilterEl.appendChild(allOpt);
        for (const o of owners) {
          const opt = document.createElement('option');
          opt.value = o;
          opt.textContent = o;
          if (attachOwnerFilter === o) opt.selected = true;
          ownerFilterEl.appendChild(opt);
        }
      } else {
        ownerWrap.hidden = true;
      }
    }

    // Populate Create New owner select too
    renderOwnerControls(owners, { ownersComplete: cached?.ownersComplete === true });

    // Show bright CNB zero-org creation guidance banner ONLY when CNB discovery confirmed 0 orgs (not on API failure!)
    const zeroOrgBanner = $('cnb-zero-org-banner');
    if (zeroOrgBanner) {
      zeroOrgBanner.hidden = !(
        b === 'cnb' &&
        !discoveryLoading &&
        !discoveryError &&
        Boolean(cached) &&
        cached.ownersUnknown !== true &&
        owners.length === 0
      );
    }

    // Render private repo cards in Attach pane
    if (listEl) {
      listEl.textContent = '';
      const filtered = attachOwnerFilter
        ? repos.filter((r) => r.owner.toLowerCase() === attachOwnerFilter.toLowerCase())
        : repos;

      if (filtered.length === 0) {
        const emptyBox = document.createElement('div');
        emptyBox.className = 'cd-repo-empty-box';
        const txt = document.createElement('div');
        txt.textContent = discoveryLoading
          ? p.discover_loading
          : !isIso && !credReady
            ? p.discover_need_token(b)
            : p.discover_empty_priv;
        emptyBox.appendChild(txt);
        if (!discoveryLoading && (isIso || credReady)) {
          const switchBtn = document.createElement('button');
          switchBtn.type = 'button';
          switchBtn.className = 'cd-btn cd-btn-secondary cd-btn-compact';
          switchBtn.textContent = p.btn_goto_create;
          switchBtn.addEventListener('click', () => setWizardMode('create', { user: true }));
          emptyBox.appendChild(switchBtn);
        }
        listEl.appendChild(emptyBox);
      } else {
        for (const repo of filtered) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = `cd-repo-item ${selectedAttachSlug === repo.slug ? 'is-selected' : ''}`;

          const top = document.createElement('div');
          top.className = 'cd-repo-item-top';

          const slugEl = document.createElement('span');
          slugEl.className = 'cd-repo-slug';
          slugEl.textContent = repo.slug;
          top.appendChild(slugEl);

          const badges = document.createElement('span');
          badges.className = 'cd-repo-badges';
          const pState = repo.probeState || (repo.isCloudDive ? 'confirmed_clouddive' : 'unprobed');
          if (pState === 'confirmed_clouddive') {
            const cdBadge = document.createElement('span');
            cdBadge.className = 'cd-badge cd-badge-cnb';
            cdBadge.textContent = p.badge_clouddive;
            badges.appendChild(cdBadge);
          } else if (pState === 'probe_failed') {
            const failBadge = document.createElement('span');
            failBadge.className = 'cd-badge cd-badge-warn';
            failBadge.textContent = isZh() ? '探测失败' : 'Probe Failed';
            badges.appendChild(failBadge);
          } else if (pState === 'unprobed') {
            const uBadge = document.createElement('span');
            uBadge.className = 'cd-badge';
            uBadge.textContent = isZh() ? '待检测' : 'Unprobed';
            badges.appendChild(uBadge);
          } else {
            const prBadge = document.createElement('span');
            prBadge.className = 'cd-badge';
            prBadge.textContent = p.badge_other_priv;
            badges.appendChild(prBadge);
          }
          if (repo.alreadyBoundProfileId) {
            const bBadge = document.createElement('span');
            bBadge.className = 'cd-badge cd-badge-ok';
            bBadge.textContent = p.badge_bound(repo.alreadyBoundProfileId);
            badges.appendChild(bBadge);
          }
          top.appendChild(badges);
          btn.appendChild(top);

          const metaParts = [];
          if (repo.detected?.cpus) metaParts.push(`${repo.detected.cpus}${isZh() ? '核' : 'c'}`);
          if (repo.detected?.resolution) metaParts.push(repo.detected.resolution.replace('x', '×'));
          if (repo.detected?.secretsFile) metaParts.push(`secrets: ${repo.detected.secretsFile}`);
          if (metaParts.length === 0 && repo.description) metaParts.push(repo.description);
          if (metaParts.length > 0) {
            const meta = document.createElement('div');
            meta.className = 'cd-repo-meta';
            meta.textContent = metaParts.join(' · ');
            btn.appendChild(meta);
          }

          btn.addEventListener('click', () => {
            selectAttachRepo(repo, { user: true });
          });
          listEl.appendChild(btn);
        }
      }
    }

    setWizardMode(wizardMode);
    renderAttachConfirmBox();
  }

  function selectAttachRepo(repo, { user = false } = {}) {
    if (!repo) return;
    selectedAttachSlug = repo.slug;
    if (user) panelUserPickedRepo = true;
    selectedInspectResult = null;
    const pidEl = $('attach-profile-id');
    if (pidEl) {
      pidEl.value = deriveUniqueProfileId(wizardBackend, repo.slug || repo.name);
    }
    syncWizardVaultScopeDefault();
    const modeSel = $('attach-adoption-mode');
    if (modeSel) modeSel.value = '';
    const tokEl = $('attach-user-token');
    if (tokEl) tokEl.value = '';

    renderHero();
    renderStep3Repos();

    // Live-inspect ANY selected unbound repo (including beyond first 12 / unprobed / probe_failed) so we never mistake unprobed/error for empty!
    if (!repo.alreadyBoundProfileId) {
      void inspectSelectedRepo(repo);
    }
  }

  async function inspectSelectedRepo(repo) {
    const seq = inspectGuard.next();
    selectedInspectLoading = true;
    renderAttachConfirmBox();
    try {
      const isIso = Boolean($('init-vault-isolated')?.checked);
      const isoTok = isIso ? String($('init-vault-token')?.value || '').trim() : '';
      const res = await rpcCall(
        'ui/inspect_existing_repo',
        {
          backend: wizardBackend,
          repo: repo.slug,
          ...(repo.branch ? { branch: repo.branch } : {}),
          ...(repo.detected?.secretsRepo ? { secretsRepo: repo.detected.secretsRepo } : {}),
          ...(repo.detected?.secretsFile ? { secretsFile: repo.detected.secretsFile } : {}),
          ...(isoTok ? { ephemeralToken: isoTok } : {}),
        },
        35000,
      );
      if (!inspectGuard.isCurrent(seq)) return;
      selectedInspectResult = res;
      if (res && res.ok) {
        if (res.branch) repo.branch = res.branch;
        repo.isCloudDive = Boolean(res.isCloudDive);
        repo.probeState = res.probeState || (res.isCloudDive ? 'confirmed_clouddive' : 'confirmed_empty');
        repo.probeError = res.probeError || '';
        if (res.detected) repo.detected = res.detected;
      }
    } catch (err) {
      if (!inspectGuard.isCurrent(seq)) return;
      repo.probeState = 'probe_failed';
      repo.probeError = err instanceof Error ? err.message : String(err);
      selectedInspectResult = { ok: false, repo: repo.slug, probeState: 'probe_failed', probeError: repo.probeError };
    } finally {
      if (inspectGuard.isCurrent(seq)) {
        selectedInspectLoading = false;
        renderStep3Repos();
      }
    }
  }

  async function discoverAccountRepos({ backend = wizardBackend, ephemeralToken = '' } = {}) {
    const seq = discoveryGuard.next();
    discoveryLoading = true;
    discoveryError = '';
    panelUserPickedRepo = false;
    panelUserPickedOwner = false;
    renderStep1And2();
    renderStep3Repos();
    try {
      const res = await rpcCall(
        'ui/discover_account_repos',
        {
          backend,
          ...(ephemeralToken ? { ephemeralToken } : {}),
        },
        35000,
      );
      if (!discoveryGuard.isCurrent(seq)) return;
      discoveryCache[backend] = res;
      discoveryError = '';

      const repos = Array.isArray(res?.repos) ? res.repos : [];
      const unboundCdList = repos.filter((r) => r.isCloudDive && !r.alreadyBoundProfileId);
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
      if (!wizardModeUserChosen) {
        wizardMode = unboundCdList.length > 0 ? 'attach' : 'create';
      }
      // P0-3: Only auto-focus the single unambiguous trusted repo when discovery is 100% clean;
      // NEVER pre-select repos[0] on multi-repo, suspect, or incomplete/unprobed discovery!
      if (singleCleanTrusted) {
        const firstUnboundCd = unboundCdList[0];
        selectedAttachSlug = firstUnboundCd.slug;
        const pidEl = $('attach-profile-id');
        if (pidEl) pidEl.value = deriveUniqueProfileId(backend, firstUnboundCd.slug || firstUnboundCd.name);
        syncWizardVaultScopeDefault();
        void inspectSelectedRepo(firstUnboundCd);
      } else {
        selectedAttachSlug = '';
        selectedInspectResult = null;
      }
      renderHero();
    } catch (err) {
      if (!discoveryGuard.isCurrent(seq)) return;
      discoveryError = err instanceof Error ? err.message : String(err);
    } finally {
      if (discoveryGuard.isCurrent(seq)) {
        discoveryLoading = false;
        renderStep1And2();
        renderStep3Repos();
      }
    }
  }

  function renderOnboarding() {
    renderStep1And2();
    renderStep3Repos();
  }

  // -------------------------------------------------------------------------
  // Tab 3: Preferences & Independent Plugin Home / Vault
  // -------------------------------------------------------------------------

  function syncInitAiOverrideUi() {
    const isIso = Boolean($('init-vault-isolated')?.checked);
    shared.syncIsolatedAiPolicyControl({
      isIso,
      modeEl: $('init-ai-override-mode'),
      customBox: $('init-ai-override-custom'),
      confirmWrap: $('init-allow-global-inherit-wrap'),
      confirmCheckbox: $('init-allow-global-inherit'),
    });
  }

  function syncGlobalAiUi() {
    const p = pack();
    const ai = kvState.global_ai && typeof kvState.global_ai === 'object' ? kvState.global_ai : {};
    const prov = String(ai.provider || 'qwen');
    const enEl = $('global-ai-enabled');
    const provEl = $('global-ai-provider');
    const modEl = $('global-ai-model');
    const baseEl = $('global-ai-base-url');
    const visEl = $('global-ai-vision-model');
    const bootEl = $('global-ai-inject-boot');
    const keyWrap = $('global-ai-key-wrap');
    const pill = $('pill-global-ai-key');
    const clearBtn = $('btn-clear-global-ai-key');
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
        pill.className = 'cd-badge cd-badge-ok';
        pill.textContent = p.pill_ai_key_cnb;
      } else if (globalAiKeyMeta.errorCode && (globalAiKeyMeta.unverified || globalAiKeyMeta.needsResave || globalAiKeyMeta.blocked || !globalAiKeyMeta.pushable)) {
        pill.className = 'cd-badge cd-badge-warn';
        pill.textContent = isZh()
          ? `需重新保存 (${globalAiKeyMeta.errorCode})`
          : `Re-save required (${globalAiKeyMeta.errorCode})`;
      } else {
        pill.className = `cd-badge ${globalAiKeyConfigured ? 'cd-badge-ok' : ''}`;
        pill.textContent = globalAiKeyConfigured ? p.pill_ai_key_set : p.pill_ai_key_unset;
      }
    }
    if (clearBtn) clearBtn.hidden = !(globalAiKeyConfigured || globalAiKeyMeta.exists || globalAiKeyMeta.unverified);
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
    const hm = $('pref-hybrid-mode');
    const hybridOn = kvState.hybrid_mode_enabled !== false;
    if (hm) hm.checked = hybridOn;
    const hc = $('pref-hybrid-hide-chat');
    if (hc) {
      hc.checked = kvState.hybrid_embedded_chat !== 'visible';
      hc.disabled = !hybridOn;
    }
    const hb = $('pref-hybrid-compact-bar');
    if (hb) {
      hb.checked = kvState.hybrid_compact_bar !== false;
      hb.disabled = !hybridOn;
    }
    syncGlobalAiUi();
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

      if (!sc.isDefault) {
        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'cd-mini-link cd-align-start';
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
    renderOnboarding();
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
    // 0-profile auto-entry into 3-step onboarding flow!
    if (kvState.profiles.length === 0 && !userSelectedTabManually && activeTab !== 'create') {
      setTab('create', { auto: true });
    }
    renderAll();
  }

  async function refreshSecrets() {
    const next = await shared.fetchSecretsStatus();
    if (!next) return;
    secretsStatus = next;
    renderOnboarding();
    const isIso = Boolean($('init-vault-isolated')?.checked);
    if (
      activeTab === 'create' &&
      !isIso &&
      isGlobalCredReadyFor(wizardBackend) &&
      !discoveryCache[wizardBackend] &&
      !discoveryLoading
    ) {
      void discoverAccountRepos({ backend: wizardBackend });
    }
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

  async function refreshGlobalAiStatus() {
    try {
      const res = await rpcCall('ui/get_ai_config', {}, 15000);
      if (res && res.ok) {
        globalAiKeyConfigured = Boolean(res.keyConfigured);
        globalAiKeyMeta = {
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
        syncGlobalAiUi();
      }
    } catch {}
  }

  async function refreshAll() {
    await Promise.all([loadKv(), refreshSecrets()]);
    await Promise.all([refreshStatuses(), refreshPluginHome(), refreshGlobalAiStatus()]);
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
        const msg = shared.formatPreferenceSyncMessage(res, { isZh: isZh() });
        showPrefsToast(msg.text || p.toast_saved);
      }
      renderAll();
    } catch (err) {
      showNotice(err instanceof Error ? err.message : String(err), 'err');
    } finally {
      pendingPrefWrites = Math.max(0, pendingPrefWrites - 1);
    }
  }

  function bindEvents() {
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

    $('btn-restart-spec')?.addEventListener('click', async () => {
      const prof = getActiveProfile();
      const btn = $('btn-restart-spec');
      if (!prof || !btn) return;
      const p = pack();
      const activeWs = Array.isArray(prof.workspaces) && prof.workspaces.length > 0 ? prof.workspaces[0] : null;
      btn.disabled = true;
      btn.textContent = p.btn_restarting;
      try {
        const res = await rpcCall(
          'ui/restart_with_spec',
          { profile: prof.id, ...(activeWs?.sn ? { sn: activeWs.sn } : {}), openViewer: true },
          240000,
        );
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

    $('btn-hero-primary')?.addEventListener('click', async () => {
      const btn = $('btn-hero-primary');
      if (!btn) return;
      const action = btn.dataset.action;
      const p = pack();
      const prof = getActiveProfile();

      if (action === 'pending-secrets-guide' && prof) {
        const box = $('panel-pending-unlock-box');
        if (box) {
          box.hidden = false;
          const firstCb = box.querySelector?.('input[type="checkbox"]');
          firstCb?.focus?.();
        }
        return;
      }

      if (action === 'quick-start' || action === 'goto-init') {
        const qsDecision = typeof shared.computeQuickStartDecision === 'function'
          ? shared.computeQuickStartDecision({
              backend: wizardBackend,
              credsReady: isGlobalCredReadyFor(wizardBackend),
              discovery: discoveryCache[wizardBackend] || null,
              selectedOwner: panelUserPickedOwner ? String($('init-owner')?.value || '').trim() : '',
              selectedRepo: panelUserPickedRepo ? (selectedAttachSlug || '') : '',
              userPickedOwner: panelUserPickedOwner,
              userPickedRepo: panelUserPickedRepo,
              isZh: isZh(),
            })
          : null;
        if (qsDecision?.canOneClick && qsDecision.submitParams) {
          btn.disabled = true;
          btn.textContent = p.btn_starting_quick || p.btn_waking;
          try {
            const res = await rpcCall('ui/up', qsDecision.submitParams, 240000);
            handlePreviewOutcome(res, res?.profile || qsDecision.targetRepo || 'CloudDive');
            await loadKv();
            await refreshStatuses();
            setTab('workbench');
          } catch (err) {
            showNotice(err instanceof Error ? err.message : String(err), 'warn');
            setTab('create');
            if (isGlobalCredReadyFor(wizardBackend)) {
              void discoverAccountRepos({ backend: wizardBackend });
            }
          } finally {
            renderHero();
          }
          return;
        }
        setTab('create');
        const tokBox = wizardBackend === 'github' ? $('panel-gh-token-box') : $('panel-cnb-token-box');
        const tokInp = wizardBackend === 'github' ? $('panel-gh-token-input') : $('panel-cnb-token-input');
        if (tokBox && !tokBox.hidden && tokInp) tokInp.focus();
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
        const activeWs = Array.isArray(prof.workspaces) && prof.workspaces.length > 0 ? prof.workspaces[0] : null;
        try {
          const downRes = await rpcCall(
            'ui/down',
            { profile: prof.id, ...(activeWs?.sn ? { sn: activeWs.sn } : {}) },
            180000,
          );
          if (downRes && downRes.ok === false) {
            throw new Error(downRes.error || 'Shutdown failed');
          }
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

    $('btn-act-save')?.addEventListener('click', async () => {
      const prof = getActiveProfile();
      const btn = $('btn-act-save');
      if (!prof || !btn) return;
      const activeWs = Array.isArray(prof.workspaces) && prof.workspaces.length > 0 ? prof.workspaces[0] : null;
      const p = pack();
      const titleEl = btn.querySelector('.cd-tile-title');
      btn.disabled = true;
      if (titleEl) titleEl.textContent = p.act_saving;
      try {
        await rpcCall('ui/save', { profile: prof.id, ...(activeWs?.sn ? { sn: activeWs.sn } : {}) }, 180000);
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

    // -----------------------------------------------------------------------
    // Tab 2: 3-Step Consumer Onboarding Events
    // -----------------------------------------------------------------------

    // Step 1: Backend selection cards
    $('btn-pick-cnb')?.addEventListener('click', () => setWizardBackend('cnb'));
    $('btn-pick-github')?.addEventListener('click', () => setWizardBackend('github'));

    // Step 2: Rotate / recheck / cancel
    $('btn-step2-rotate')?.addEventListener('click', () => {
      rotatingToken = true;
      renderStep1And2();
      const inp = wizardBackend === 'github' ? $('panel-gh-token-input') : $('panel-cnb-token-input');
      inp?.focus();
    });
    $('btn-cancel-cnb-rotate')?.addEventListener('click', () => {
      rotatingToken = false;
      renderStep1And2();
    });
    $('btn-cancel-gh-rotate')?.addEventListener('click', () => {
      rotatingToken = false;
      renderStep1And2();
    });
    const handleRecheck = async () => {
      await refreshSecrets();
      if (!Boolean($('init-vault-isolated')?.checked) && isGlobalCredReadyFor(wizardBackend)) {
        await discoverAccountRepos({ backend: wizardBackend });
      }
    };
    $('btn-recheck-creds')?.addEventListener('click', () => { void handleRecheck(); });
    $('btn-recheck-gh')?.addEventListener('click', () => { void handleRecheck(); });

    // Step 2: In-place CNB token connect (strict dual-write to /secrets/cnb_token + /secrets/cnb_git_token)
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
          const pairRes = await shared.saveSecretPair('cnb_token', 'cnb_git_token', val, { isZh: isZh() });
          await refreshSecrets();
          if (!pairRes.ok) throw new Error(pairRes.error || p.msg_cnb_save_err);
          inpCnb.value = '';
          rotatingToken = false;
          discoveryCache.cnb = null;
          selectedAttachSlug = '';
          wizardModeUserChosen = false;
          showNotice(p.msg_cnb_saved, 'ok');
          await discoverAccountRepos({ backend: 'cnb' });
        } catch (err) {
          showNotice(err instanceof Error ? err.message : p.msg_cnb_save_err, 'err');
        } finally {
          btnSaveCnb.disabled = false;
          btnSaveCnb.textContent = p.btn_connect_cnb;
        }
      });
    }

    // Step 2: In-place GitHub PAT connect (strict dual-write to /secrets/github_token + /secrets/github_sync_pat)
    const btnSaveGh = $('btn-save-gh-token');
    const inpGh = $('panel-gh-token-input');
    if (btnSaveGh && inpGh) {
      btnSaveGh.addEventListener('click', async () => {
        const val = String(inpGh.value || '').trim();
        if (!val) return;
        const p = pack();
        btnSaveGh.disabled = true;
        btnSaveGh.textContent = p.btn_saving_secret;
        try {
          const pairRes = await shared.saveSecretPair('github_token', 'github_sync_pat', val, { isZh: isZh() });
          await refreshSecrets();
          if (!pairRes.ok) throw new Error(pairRes.error || p.msg_gh_save_err);
          inpGh.value = '';
          rotatingToken = false;
          discoveryCache.github = null;
          selectedAttachSlug = '';
          wizardModeUserChosen = false;
          showNotice(p.msg_gh_saved, 'ok');
          await discoverAccountRepos({ backend: 'github' });
        } catch (err) {
          showNotice(err instanceof Error ? err.message : p.msg_gh_save_err, 'err');
        } finally {
          btnSaveGh.disabled = false;
          btnSaveGh.textContent = p.btn_connect_gh;
        }
      });
    }

    // Multi-Account / Isolated Vault toggle & isolated discovery
    $('init-vault-isolated')?.addEventListener('change', () => {
      discoveryCache[wizardBackend] = null;
      selectedAttachSlug = '';
      panelUserPickedRepo = false;
      panelUserPickedOwner = false;
      selectedInspectResult = null;
      discoveryError = '';
      renderOnboarding();
      renderHero();
      if (!Boolean($('init-vault-isolated')?.checked) && isGlobalCredReadyFor(wizardBackend)) {
        void discoverAccountRepos({ backend: wizardBackend });
      }
    });
    $('init-vault-mode')?.addEventListener('change', renderStep1And2);
    $('init-profile')?.addEventListener('input', renderStep1And2);
    $('attach-profile-id')?.addEventListener('input', syncWizardVaultScopeDefault);
    $('attach-ai-override-mode')?.addEventListener('change', syncAttachAiOverrideUi);
    $('init-vault-scope')?.addEventListener('input', () => {
      vaultScopeManuallyEdited = true;
    });

    // Direct paste full owner/repo lookup (supports sub-orgs like team/sub/my-desktop)
    $('btn-attach-manual-lookup')?.addEventListener('click', async () => {
      const inp = $('attach-manual-repo-input');
      const slug = String(inp?.value || '').trim().replace(/^\/+|\/+$/g, '');
      if (!slug || !slug.includes('/')) {
        showNotice(isZh() ? '请输入完整的私有仓路径（如 team/sub/my-desktop）' : 'Enter full private repo path (e.g. team/sub/my-desktop)', 'warn');
        inp?.focus();
        return;
      }
      const lastSlash = slug.lastIndexOf('/');
      const owner = slug.slice(0, lastSlash);
      const name = slug.slice(lastSlash + 1);
      if (!discoveryCache[wizardBackend]) {
        discoveryCache[wizardBackend] = { ok: true, backend: wizardBackend, owners: owner ? [owner] : [], repos: [] };
      }
      const list = discoveryCache[wizardBackend].repos;
      let existing = list.find((r) => r.slug.toLowerCase() === slug.toLowerCase());
      if (!existing) {
        existing = {
          slug,
          owner,
          name,
          branch: '',
          private: true,
          isCloudDive: false,
          probeState: 'unprobed',
          probeError: '',
          alreadyBoundProfileId: (kvState.profiles || []).find((pr) => (pr.backend || 'cnb') === wizardBackend && String(pr.repo || '').toLowerCase() === slug.toLowerCase())?.id || '',
          detected: null,
        };
        list.unshift(existing);
      }
      selectAttachRepo(existing, { user: true });
    });

    const btnDiscoverIso = $('btn-discover-iso-repos');
    if (btnDiscoverIso) {
      btnDiscoverIso.addEventListener('click', async () => {
        const p = pack();
        const isoTok = String($('init-vault-token')?.value || '').trim();
        if (!isoTok) {
          showNotice(p.msg_need_iso_token, 'warn');
          $('init-vault-token')?.focus();
          return;
        }
        btnDiscoverIso.disabled = true;
        btnDiscoverIso.textContent = p.btn_discovering_iso;
        selectedAttachSlug = '';
        wizardModeUserChosen = false;
        try {
          await discoverAccountRepos({ backend: wizardBackend, ephemeralToken: isoTok });
        } finally {
          btnDiscoverIso.disabled = false;
          btnDiscoverIso.textContent = p.btn_discover_iso;
        }
      });
    }

    // Step 3: Refresh repos & mode tabs
    $('btn-discover-repos')?.addEventListener('click', () => {
      const isIso = Boolean($('init-vault-isolated')?.checked);
      if (isIso) {
        const isoTok = String($('init-vault-token')?.value || '').trim();
        if (!isoTok) {
          showNotice(pack().msg_need_iso_token, 'warn');
          $('init-vault-token')?.focus();
          return;
        }
        void discoverAccountRepos({ backend: wizardBackend, ephemeralToken: isoTok });
        return;
      }
      void discoverAccountRepos({ backend: wizardBackend });
    });

    $('mode-tab-attach')?.addEventListener('click', () => setWizardMode('attach', { user: true }));
    $('mode-tab-create')?.addEventListener('click', () => setWizardMode('create', { user: true }));

    $('attach-owner-filter')?.addEventListener('change', (ev) => {
      attachOwnerFilter = String(ev.target.value || '');
      renderStep3Repos();
    });

    $('attach-adoption-mode')?.addEventListener('change', renderAdoptionHint);

    $('btn-switch-bound-profile')?.addEventListener('click', () => {
      const cached = discoveryCache[wizardBackend];
      const repo = (cached?.repos || []).find((r) => r.slug === selectedAttachSlug);
      if (repo?.alreadyBoundProfileId) {
        selectedProfileId = repo.alreadyBoundProfileId;
        setTab('workbench');
        renderAll();
      }
    });

    // Step 3 Mode A: Attach Existing Private Repo submit
    const attachForm = $('panel-attach-form');
    const attachSubmit = $('btn-attach-submit');
    if (attachForm && attachSubmit) {
      attachForm.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const p = pack();
        const cached = discoveryCache[wizardBackend];
        const repo = (cached?.repos || []).find((r) => r.slug === selectedAttachSlug);
        if (!repo || repo.alreadyBoundProfileId) return;

        const profileId = String($('attach-profile-id')?.value || '').trim();
        if (!profileId) return;
        const isIso = Boolean($('init-vault-isolated')?.checked);
        const vaultProviderMode = $('init-vault-mode')?.value === 'local-http' ? 'local-http' : 'file-encrypted';
        const vaultScope = isIso ? String($('init-vault-scope')?.value || '').trim() || deriveScopeSlug(profileId) : '';
        const vaultTokenEl = $('init-vault-token');
        const vaultPlatformToken = isIso && vaultProviderMode === 'file-encrypted' ? String(vaultTokenEl?.value || '').trim() : '';
        const vaultEndpoint = isIso && vaultProviderMode === 'local-http' ? String($('init-vault-endpoint')?.value || '').trim() : '';
        const vaultTokenEnv = isIso && vaultProviderMode === 'local-http' ? String($('init-vault-token-env')?.value || '').trim() : '';

        if (isIso && vaultProviderMode === 'file-encrypted' && !vaultPlatformToken) {
          showNotice(p.msg_need_iso_token, 'warn');
          vaultTokenEl?.focus();
          return;
        }
        if (isIso && vaultProviderMode === 'local-http' && !vaultEndpoint) {
          showNotice(p.msg_need_iso_endpoint, 'warn');
          $('init-vault-endpoint')?.focus();
          return;
        }

        const effProbeState =
          selectedInspectResult && selectedInspectResult.repo === repo.slug && selectedInspectResult.probeState
            ? selectedInspectResult.probeState
            : repo.probeState || (repo.isCloudDive ? 'confirmed_clouddive' : 'unprobed');
        if (effProbeState !== 'confirmed_clouddive' && effProbeState !== 'confirmed_empty') {
          showNotice(isZh() ? '请等待仓库模板探测确认后再接入，严禁把探测失败当作空仓初始化。' : 'Wait for template probe confirmation before attaching.', 'warn');
          return;
        }
        const isConfirmedCd = effProbeState === 'confirmed_clouddive';
        const adoptionMode = isConfirmedCd ? String($('attach-adoption-mode')?.value || 'auto') : 'auto';
        const userTokEl = $('attach-user-token');
        const userApiToken = adoptionMode === 'user-supplied-token' ? String(userTokEl?.value || '').trim() : '';
        if (isConfirmedCd && adoptionMode === 'user-supplied-token' && userApiToken.length < 16) {
          showNotice(p.msg_need_user_api_tok, 'warn');
          userTokEl?.focus();
          return;
        }

        const aiOvMode = String($('attach-ai-override-mode')?.value || (isIso ? 'disabled' : 'inherit-global'));
        const attachAiOverride = shared.buildProfileAiOverride({
          isIso,
          mode: aiOvMode,
          allowGlobalInheritConfirmed: Boolean($('attach-allow-global-inherit')?.checked),
          provider: String($('attach-ai-provider')?.value || 'qwen'),
          model: String($('attach-ai-model')?.value || '').trim(),
          baseUrl: String($('attach-ai-base-url')?.value || '').trim(),
        });
        const attachAiApiKey = isIso && aiOvMode === 'isolated-custom' ? String($('attach-ai-api-key')?.value || '').trim() : '';

        attachSubmit.disabled = true;
        attachSubmit.textContent = p.btn_attaching;
        try {
          // P0-7: NEVER mutate global /secrets BEFORE coordination & attach validation!
          if ((!isConfirmedCd || adoptionMode === 'sync-api-token-only') && !isIso) {
            const gwSaved = Boolean(secretsStatus.clouddive_api_token?.saved && secretsStatus.gateway_sync_token?.saved);
            if (!gwSaved) {
              throw new Error(
                isZh()
                  ? '全局保险库尚未配置 CLOUDDIVE_API_TOKEN，请先在设置页「高级密钥管理」生成/保存网关口令，或勾选「独立 Vault」。'
                  : 'Global vault lacks CLOUDDIVE_API_TOKEN; configure it in Settings or enable Isolated Vault.',
              );
            }
          }

          const payload = {
            backend: wizardBackend,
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
              : {
                  confirmInitEmpty: true,
                  cpus: Number($('attach-init-cpus')?.value || 4),
                  resolution: String($('attach-init-res')?.value || '1920x1080'),
                }),
            ...(isIso
              ? {
                  vaultMode: 'isolated',
                  vaultScope,
                  vaultProviderMode,
                  ...(vaultPlatformToken ? { vaultPlatformToken } : {}),
                  ...(vaultEndpoint ? { vaultEndpoint, vaultTokenEnv } : {}),
                }
              : {}),
          };

          const res = await rpcCall('ui/attach_existing_repo', payload, 90000);
          // Only update global gateway token AFTER backend validation & res.ok === true!
          const tokRes = await shared.finalizeAttachManualToken(res, {
            isConfirmedCd,
            adoptionMode,
            isIso,
            userApiToken,
            saveTokenFn: (tok) => saveGlobalGatewayToken(tok),
            completeAttachFn: (fencePayload) => rpcCall('ui/complete_user_token_attach', fencePayload, 25000),
            isZh: isZh(),
          });
          if (tokRes.wroteGlobalToken) await refreshSecrets();
          if (userTokEl) userTokEl.value = '';
          if (vaultTokenEl) vaultTokenEl.value = '';
          const aiKeyEl = $('attach-ai-api-key');
          if (aiKeyEl) aiKeyEl.value = '';
          const isoToggle = $('init-vault-isolated');
          if (isoToggle) isoToggle.checked = false;
          vaultScopeManuallyEdited = false;
          discoveryCache[wizardBackend] = null;
          selectedAttachSlug = '';
          selectedProfileId = res?.profileId || profileId;
          await refreshAll();
          setTab('workbench');
          if (res?.needsManualSecrets) {
            showNotice(
              isZh()
                ? `已建档（${selectedProfileId}），但本机缺少 gh CLI 或密钥同步失败，密钥待手动同步/未验证：${res.secretsUrl || ''}`
                : `Profile (${selectedProfileId}) created, but secrets require manual sync (unverified): ${res.secretsUrl || ''}`,
              'warn',
            );
          } else {
            showNotice(
              p.msg_attach_done(
                res?.backend || wizardBackend,
                res?.repo || repo.slug,
                selectedProfileId,
                res?.vaultMode === 'isolated' ? res.vaultScope : '',
                res?.strategy || adoptionMode,
              ),
              'ok',
            );
          }
        } catch (err) {
          showNotice(err instanceof Error ? err.message : String(err), 'err');
        } finally {
          attachSubmit.disabled = false;
          renderAttachConfirmBox();
        }
      });
    }

    // Step 3 Mode B: Owner dropdown & manual input sync
    $('init-owner-select')?.addEventListener('change', (ev) => {
      const val = String(ev.target.value || '');
      const manualWrap = $('init-owner-manual-wrap');
      const ownerInp = $('init-owner');
      if (val === '__custom__') {
        panelUserPickedOwner = false;
        if (manualWrap) manualWrap.hidden = false;
        if (ownerInp) {
          ownerInp.value = '';
          ownerInp.focus();
        }
      } else {
        panelUserPickedOwner = Boolean(val.trim());
        if (manualWrap) manualWrap.hidden = true;
        if (ownerInp) ownerInp.value = val;
      }
      renderHero();
    });
    $('init-owner')?.addEventListener('input', (ev) => {
      panelUserPickedOwner = Boolean(String(ev.target?.value || '').trim());
      renderHero();
    });

    $('btn-discover-owner')?.addEventListener('click', async () => {
      const btn = $('btn-discover-owner');
      if (!btn) return;
      const p = pack();
      const isIso = Boolean($('init-vault-isolated')?.checked);
      const isoTok = isIso ? String($('init-vault-token')?.value || '').trim() : '';
      if (isIso && !isoTok) {
        showNotice(p.msg_need_iso_token, 'warn');
        $('init-vault-token')?.focus();
        return;
      }
      btn.disabled = true;
      btn.textContent = p.btn_discovering;
      try {
        await discoverAccountRepos({ backend: wizardBackend, ephemeralToken: isoTok });
      } finally {
        btn.disabled = false;
        btn.textContent = p.btn_discover;
      }
    });

    // Step 3 Mode B: Create New Private Repo submit
    const initForm = $('panel-init-form');
    const initSubmit = $('btn-init-submit');
    if (initForm && initSubmit) {
      initForm.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const p = pack();
        const backend = wizardBackend;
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
          // P0-7: NEVER mutate global /secrets BEFORE coordination & confirmation!
          if (!isIsolated && backend === 'cnb') {
            const gwSaved = Boolean(secretsStatus.clouddive_api_token?.saved && secretsStatus.gateway_sync_token?.saved);
            const archSaved = Boolean(secretsStatus.archive_key?.saved);
            if (!gwSaved || !archSaved) {
              throw new Error(
                isZh()
                  ? '全局保险库尚未配置完整的 CLOUDDIVE_API_TOKEN 与 CLOUDDIVE_ARCHIVE_KEY；请先在设置页「高级密钥管理」生成/保存密钥，或开启「独立 Vault」自动隔离生成。'
                  : 'Global vault lacks CLOUDDIVE_API_TOKEN or CLOUDDIVE_ARCHIVE_KEY; configure them in Settings or enable Isolated Vault.',
              );
            }
          }
          const aiOvMode = String($('init-ai-override-mode')?.value || (isIsolated ? 'disabled' : 'inherit-global'));
          const aiOverride = shared.buildProfileAiOverride({
            isIso: isIsolated,
            mode: aiOvMode,
            allowGlobalInheritConfirmed: Boolean($('init-allow-global-inherit')?.checked),
            provider: String($('init-ai-provider')?.value || 'qwen'),
            model: String($('init-ai-model')?.value || '').trim(),
            baseUrl: String($('init-ai-base-url')?.value || '').trim(),
          });
          const aiOverrideApiKey =
            isIsolated && aiOvMode === 'isolated-custom' ? String($('init-ai-api-key')?.value || '').trim() : '';

          const payload = {
            backend,
            owner,
            repoName,
            profileId,
            cpus,
            resolution,
            setDefault: true,
            vaultMode: isIsolated ? 'isolated' : 'inherit',
            aiOverride,
            ...(aiOverrideApiKey ? { aiOverrideApiKey } : {}),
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
            ...(backend === 'github'
              ? {
                  forbidArchiveKeyWrite: true,
                  ...(!isIsolated && !secretsStatus.clouddive_api_token?.saved ? { deferGithubSecretsToPending: true } : {}),
                }
              : {}),
          };
          const res = await rpcCall('ui/init_repo', payload, 90000);
          if (vaultTokenEl) vaultTokenEl.value = '';
          const aiKeyEl = $('init-ai-api-key');
          if (aiKeyEl) aiKeyEl.value = '';
          const isoToggle = $('init-vault-isolated');
          if (isoToggle) isoToggle.checked = false;
          vaultScopeManuallyEdited = false;
          discoveryCache[backend] = null;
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

    $('init-ai-override-mode')?.addEventListener('change', syncInitAiOverrideUi);

    // Tab 3: Core Dynamic Preferences
    const prefBindings = [
      ['pref-backend', 'default_backend', 'str'],
      ['pref-resolution', 'default_resolution', 'str'],
      ['pref-cpus', 'default_cpus', 'num'],
      ['pref-viewer-mode', 'viewer_open_mode', 'str'],
      ['pref-strategy', 'profile_strategy', 'str'],
      ['pref-auto-handoff', 'auto_open_on_handoff', 'bool'],
      ['pref-auto-overlay', 'auto_overlay', 'bool'],
      ['pref-hybrid-mode', 'hybrid_mode_enabled', 'bool'],
      ['pref-hybrid-compact-bar', 'hybrid_compact_bar', 'bool'],
    ];
    for (const [elId, key, kind] of prefBindings) {
      const el = $(elId);
      if (!el) continue;
      el.addEventListener('change', () => {
        const val = kind === 'bool' ? Boolean(el.checked) : kind === 'num' ? Number(el.value) || 4 : el.value;
        kvState[key] = val;
        if (key === 'hybrid_mode_enabled') syncPrefsForm();
        void savePreferencePatch({ [key]: val });
      });
    }
    $('pref-hybrid-hide-chat')?.addEventListener('change', (ev) => {
      const val = ev.target.checked ? 'hidden' : 'visible';
      kvState.hybrid_embedded_chat = val;
      void savePreferencePatch({ hybrid_embedded_chat: val });
    });

    $('global-ai-provider')?.addEventListener('change', (ev) => {
      const prov = String(ev.target.value || 'qwen');
      const def = AI_PROVIDER_DEFAULTS[prov] || {};
      const modEl = $('global-ai-model');
      const baseEl = $('global-ai-base-url');
      if (modEl) {
        modEl.placeholder = def.model || 'model-id';
        if (!modEl.value.trim() || Object.values(AI_PROVIDER_DEFAULTS).some((d) => d.model && d.model === modEl.value.trim())) {
          modEl.value = def.model || '';
        }
      }
      if (baseEl) baseEl.placeholder = def.baseUrl || 'https://...';
      const keyWrap = $('global-ai-key-wrap');
      if (keyWrap) keyWrap.hidden = prov === 'cnb';
    });

    $('panel-global-ai-form')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const btn = $('btn-save-global-ai');
      const keyInp = $('global-ai-api-key');
      const p = pack();
      if (!btn) return;
      btn.disabled = true;
      btn.textContent = p.btn_saving_ai;
      try {
        const apiKey = String(keyInp?.value || '').trim();
        const res = await rpcCall(
          'ui/save_ai_config',
          {
            global_ai: {
              enabled: Boolean($('global-ai-enabled')?.checked),
              provider: String($('global-ai-provider')?.value || 'qwen'),
              model: String($('global-ai-model')?.value || '').trim(),
              baseUrl: String($('global-ai-base-url')?.value || '').trim(),
              visionModel: String($('global-ai-vision-model')?.value || '').trim(),
              injectOnBoot: $('global-ai-inject-boot')?.checked !== false,
            },
            ...(apiKey ? { apiKey } : {}),
          },
          25000,
        );
        if (keyInp) keyInp.value = '';
        if (res?.global_ai) kvState.global_ai = res.global_ai;
        globalAiKeyConfigured = Boolean(res?.keyConfigured);
        syncGlobalAiUi();
        showNotice(p.msg_ai_saved(Boolean(apiKey)), 'ok');
      } catch (err) {
        showNotice(err instanceof Error ? err.message : String(err), 'err');
      } finally {
        btn.disabled = false;
        btn.textContent = p.btn_save_ai;
      }
    });

    $('btn-sync-hybrid-ai')?.addEventListener('click', async () => {
      const btn = $('btn-sync-hybrid-ai');
      const p = pack();
      if (!btn) return;
      btn.disabled = true;
      btn.textContent = p.btn_syncing_running;
      try {
        const res = await rpcCall('ui/sync_hybrid_and_ai', { syncMode: true, syncAi: true, forceAi: true }, 45000);
        const rc = Number(res?.runningCount || 0);
        const mc = Array.isArray(res?.syncedModeProfiles) ? res.syncedModeProfiles.length : 0;
        const ac = Array.isArray(res?.syncedAiProfiles) ? res.syncedAiProfiles.length : 0;
        showNotice(p.msg_sync_done(rc, mc, ac), res?.errors?.length ? 'warn' : 'ok');
      } catch (err) {
        showNotice(err instanceof Error ? err.message : String(err), 'err');
      } finally {
        btn.disabled = false;
        btn.textContent = p.btn_sync_running;
      }
    });

    $('btn-clear-global-ai-key')?.addEventListener('click', async () => {
      const p = pack();
      try {
        await rpcCall('ui/save_ai_config', { clearApiKey: true }, 20000);
        globalAiKeyConfigured = false;
        syncGlobalAiUi();
        showNotice(p.msg_ai_key_cleared, 'ok');
      } catch (err) {
        showNotice(err instanceof Error ? err.message : String(err), 'err');
      }
    });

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

    // Universal Visual Guide Lightbox Modal via shared.js (CNB token + collapsed min-scopes / CNB owner / GitHub PAT / Vault / Secret adoption / Hybrid workflow)
    guideModalCtrl.bindDomEvents();

    window.addEventListener('pagehide', () => {
      if (toastTimer) clearTimeout(toastTimer);
      if (scrollTimer) clearTimeout(scrollTimer);
      try {
        bc?.close();
      } catch {}
    });
  }

  function handleChannelBroadcast(data) {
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
      void Promise.all([loadKv(), refreshSecrets()]).then(() => Promise.all([refreshStatuses(), refreshPluginHome(), refreshGlobalAiStatus()]));
    }
  }

  bindEvents();
  void fetch('/wake').catch(() => {});
  void initLocale()
    .then(() => Promise.all([loadKv(), refreshSecrets()]))
    .then(() => {
      if (activeTab === 'create' && isGlobalCredReadyFor(wizardBackend) && !discoveryCache[wizardBackend]) {
        void discoverAccountRepos({ backend: wizardBackend });
      }
      return Promise.all([refreshStatuses(), refreshPluginHome(), refreshGlobalAiStatus()]);
    });
})();
