# CloudDive Cindy 插件上手与配置指南 (v0.6.0 预览版 · 零档案极速一步启动与 3 步引导)

CloudDive Cindy 插件完全独立运行，**无需安装 `clouddive` CLI**，也不假设本机存在 `~/.config/clouddive`。当前为正式发版前的开发预览版 `v0.6.0`（严格 `< 1.0.0`）。所有凭证默认托管于 Cindy 加密保险库，本机元数据、全局 AI 模型密钥与多隔离 Vault 域保存在独立插件目录 `~/.clouddive-plugin/`（支持 `CLOUDDIVE_PLUGIN_HOME` 覆盖）。保存一次 CNB 令牌后，即使尚未建档也可直接调用 `clouddive_up` 自动发现已有私有仓无损接入或自动建仓一步开机。

## 1. 强约束：一步直达云电脑与 CNB 严禁调用 `connect_account`

- **打开 / 启动 / 连接 / 查看云电脑**：直接调用 `clouddive_up`（唯一首选一步直达入口），**无需**先调 `clouddive_status` 探测，更**严禁**误调 `clouddive_handoff`（`clouddive_handoff` 仅限自动化中途遇登录/扫码/验证码需要暂停移交控制权时使用）。
- **先体检再引导**：首次配置或排查问题时，先调用 `clouddive_manage({ operation: "doctor" })` 或 `clouddive_status`。即使插件内尚未配置任何档案，两者也会返回完整脱敏的 `backends`、`secrets`、`pluginHome`（含多域 `scopes`）与 `nextStep`（零明文、零尾号）。
- **CNB 后端严禁调用 `connect_account`**：
  - 本插件仅对可选的 GitHub Codespaces 后端声明了 `gh-cli` 复用，对未选 GitHub 的用户调用 `connect_account` 会直接弹出 **GitHub 登录窗**，严重打扰想配置 CNB 的用户。
  - 引导配置 CNB 时，调用 `get_settings_link({ page: "ghosts", query: "CloudDive" })` 引导用户在插件详情页点蓝色 **「使用」** 展开右侧 CloudDive 面板（`控制 / 连接 / 模型 / 偏好`），在 **「连接」** 页完成 3 步引导原地连接 CNB 并一键接入/新建私有仓（配置好后随时点窗口右上角 🌐 或按 `⌘+⌥+⇧+D` 秒开内置云桌面）。
- **GitHub 后端**：仅当用户明确选择 GitHub Codespaces 且 `backends.github.ghCliAvailable` 为 `false`（或要求重新授权 `gh`）时，才可调用 `connect_account`；或者引导用户在右侧 CloudDive 面板「连接」页粘贴含 `repo` 与 `codespace` 权限的备用 PAT。
- **绝不在聊天中索取密钥**：任何 Token 或密钥只能由用户在插件右侧面板「连接」或「模型」页填入。

## 2. 纯新用户 3 步完成零 CLI 上手

在「插件 → CloudDive 云桌面」详情页点击蓝色 **「使用」** 按钮展开右侧四栏面板（**控制 / 连接 / 模型 / 偏好**），在 **「连接」** 页按 3 步完成配置：

1. **第 1 步：选择云端后端（默认推荐 CNB）**
   - 默认选中 **CNB（推荐）**（国内直连、免费算力），也可随时切换为 **GitHub Codespaces**（海外网络）；切换时第 2 步与第 3 步立即同步更新。
2. **第 2 步：连接一次默认账号令牌（自动长期复用）**
   - **CNB**：原地点击 `https://cnb.cool/profile/token` 创建令牌——最省心做法是**到期时间选永久有效、资源范围选「全部」，下方每一行授权范围直接把最右边一列全点满**（介意删除权限可跳过 `*-delete` 项；也可点击界面 CNB 令牌旁的 **`?`** 问号按钮打开内置完整勾选示意图弹窗核对，最小权限参考为 `repo-basic-info:r`、`repo-code:rw`、`repo-contents:rw`、`repo-release:rw`、`repo-cnb-trigger:rw`、`repo-cnb-detail:r`、`repo-cnb-history:r`、`account-engage:rw`，一键建私有仓另需 `group-resource:rw`）。粘贴并点 **「保存并连接 CNB」**（只写进入 Cindy 加密保险库并同步 `cnb_git_token`）。连接后自动折叠为清爽的 **「已连接 CNB（@user · N 个组织）· 以后新建默认复用」** 状态条。
   - **GitHub（对称体验）**：若本机 `gh` CLI 已登录，直接显示 **「已通过本机 gh 连接 GitHub（@login）· 默认复用」** 并跳过填框；否则原地给出 `https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive` 链接与密码框 **「保存并连接 GitHub」**，连接后同样自动折叠复用。
3. **第 3 步：自动拉取「我的组织与私有仓库」，一键接入已有仓或新建私有仓**
   - 插件自动拉取账号名下组织与私有仓（**严格过滤公开仓**），并轻量探测已有 CloudDive 特征（`.cnb.yml` 核数/分辨率/密钥路径或 `.devcontainer/devcontainer.json`），将未绑定的已有 CloudDive 仓置顶高亮并优先展示 **「接入已有仓库」**；若暂无则默认落到 **「新建私有仓」**（组织下拉框自动预填）。
   - 接入或建档完成后，直接点窗口右上角 🌐（快捷键 `⌘+⌥+⇧+D`）或在右侧面板 **「控制」** 页点击 **「唤醒云电脑」** 即可内置开机。

## 3. 已有私有仓无损接入与密钥续接规则

- **绝不覆盖启动配置与存档密钥**：接入已有 CloudDive 仓时，**默认绝不覆写 `.cnb.yml` 或 `.devcontainer/devcontainer.json`**，也**绝不覆写远端已有 `CLOUDDIVE_ARCHIVE_KEY`**（避免历史加密存档无法解密），并再次强制校验目标仓为 **Private**（公开仓直接拒绝 `PUBLIC_REPO_REFUSED`）。
- **CNB 已有仓安全续接**：
  - 自动只读核验远端私有密钥仓指纹（仅返回布尔状态与 SHA-256 前 8 位，绝不回传明文）。若与本地全局网关口令一致，直接无损绑定全局 Vault。
  - 若本地缺口令或指纹不一致，默认推荐 **「独立 Vault 无损承接原密钥（`adopt-isolated`）」**：自动在 Worker 进程内把远端 `CLOUDDIVE_API_TOKEN`、`CLOUDDIVE_ARCHIVE_KEY` 与当前 `cnb_git_token` 加密写入 `~/.clouddive-plugin/vaults/<scope>/secrets.enc`（明文全程不离 Worker，不改远端、不影响 CLI 与运行中实例）；也可选 **「仅同步本地全局网关口令（`sync-api-token-only`）」**（保留远端 `CLOUDDIVE_ARCHIVE_KEY` 不动，运行中实例下次重启生效）或 **「粘贴原口令（`user-supplied-token`）」**。
- **GitHub 已有仓安全续接**：因 GitHub Codespaces Secrets 只写不可读，支持沿用本地网关口令直接绑定、原地粘贴该仓原有 `CLOUDDIVE_API_TOKEN`、或重新生成并仅同步 `CLOUDDIVE_API_TOKEN`（`apiTokenOnly: true`，严守不动已有 `CLOUDDIVE_ARCHIVE_KEY`）。

## 4. 游戏建档式局部独立 Vault（多账号 / 多项目隔离）

- **建档时一键决定**：仅在新建/接入档案流程中提供开关 **「为该档案新开局部独立 Vault / 使用独立账号」**（默认关闭）：开启并填入独立账号令牌后，可点击 **「使用该独立令牌拉取组织与仓库」**，直接拉出该独立账号的组织与私有仓，绝不与全局串号。
- **建好后只读展示，Fail-Closed 不串读**：已有档案锁定只读展示归属，支持在卡片或「偏好 / 设置」中单独更新该域令牌；缺失密钥时严格 Fail-Closed 报错，绝不回退借用全局默认 Vault。详见包内 `docs/LOCAL_VAULT_CONTRACT.md`。

## 5. 配置动态生效与安全红线

- **CPU 核数**：GitHub 自动映射 `2→basicLinux32gb`、`4→standardLinux32gb`、`8→premiumLinux`、`16→largePremiumLinux`；CNB 修改核数时无损 patch `.cnb.yml`，运行中不强杀（返回 `restartRequired: true`）。
- **分辨率（含 `auto`）与 `auto_overlay`**：唤醒就绪后自动在 Xtigervnc 下无重启热切对齐目标分辨率，并实时同步 AI 光标标注偏好。
- **多任务隔离策略（`profile_strategy`）**：支持 `default`、`by-workdir` 与 `by-session`。
- **安全红线**：严禁使用公开仓库运行或同步密钥；若返回 `restoreFailed: true`，严禁执行 `save(force: true)`。
