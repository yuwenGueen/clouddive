# CloudDive Cindy 插件上手与配置指南 (v1.4 · 纯新用户零 CLI 视角)

CloudDive Cindy 插件完全独立运行，**无需安装 `clouddive` CLI**，也不假设本机存在 `~/.config/clouddive`。所有凭证默认托管于 Cindy 加密保险库，本机元数据与多隔离 Vault 域保存在独立插件目录 `~/.clouddive-plugin/`（支持 `CLOUDDIVE_PLUGIN_HOME` 覆盖）。

## 1. 强约束：配置 CNB 严禁调用 `connect_account`

- **先体检再引导**：首次配置或排查问题时，先调用 `clouddive_manage({ operation: "doctor" })` 或 `clouddive_status`。即使插件内尚未配置任何档案，两者也会返回完整脱敏的 `backends`、`secrets`、`pluginHome`（含多域 `scopes`）与 `nextStep`（零明文、零尾号）。
- **CNB 后端严禁调用 `connect_account`**：
  - 本插件仅对可选的 GitHub Codespaces 后端声明了 `gh-cli` 复用，对未选 GitHub 的用户调用 `connect_account` 会直接弹出 **GitHub 登录窗**，严重打扰想配置 CNB 的用户。
  - 引导配置 CNB 时，可建议用户直接在插件页点 **「使用」→「新建」** 原地保存 `CNB_TOKEN` 并一键建档，或调用 `get_settings_link({ page: "ghosts", query: "CloudDive" })` 打开插件设置页保存 `cnb_token` 并一键初始化私有仓。
- **GitHub 后端**：仅当用户明确选择 GitHub Codespaces 且 `backends.github.ghCliAvailable` 为 `false`（或要求重新授权 `gh`）时，才可调用 `connect_account`；或者引导用户在设置页折叠区粘贴备用 PAT。
- **绝不在聊天中索取密钥**：任何 Token 或密钥只能由用户在插件工作台面板或设置页填入。

## 2. 纯新用户 2 步完成零 CLI 开机

打开「插件 → CloudDive 云桌面」点击 **「使用」** 唤出快捷工作台（或点击插件卡片上的设置按钮 / 左侧 **CloudDive** 主视图）：

1. **第 1 步：原地保存平台凭证**
   - **CNB（国内免费直连，推荐默认）**：在工作台 **「新建」** 页点击链接前往 `https://cnb.cool/profile/token` 创建令牌（勾选 `repo-basic-info:r`、`repo-code:rw`、`repo-release:rw`、`repo-cnb-trigger:rw`、`repo-cnb-detail:r`、`repo-cnb-history:r`、`account-engage:rw`；一键自动建私有仓再勾选 `group-resource:rw`），直接在面板原地输入框粘贴保存即可（只写进入 Cindy 加密保险库并同步 `cnb_git_token`）。
   - **GitHub Codespaces（海外免费额度，可选）**：本机已登录 `gh` 时自动复用，否则在插件设置页折叠区粘贴含 `repo` 与 `codespace` 权限的备用 PAT。
2. **第 2 步：一键创建并初始化私有运行仓**
   - 填写 Owner（可点 **自动识别**）、私有仓名称、档案 ID、核数与分辨率后提交。
   - CNB 建档默认派生独立密钥文件名 `clouddive-<id>.yml`（可在可选折叠区自定义 `secretsRepo` / `secretsFile`），避免多档冲突；已有旧档继续兼容 `clouddive.yml`。
   - 插件会自动生成高强度 `CLOUDDIVE_API_TOKEN` 与 `CLOUDDIVE_ARCHIVE_KEY`、创建或校验 **Private** 仓库、写入启动配置并将密钥同步至远端私有仓。
3. **开始使用**：直接说「帮我拉起云桌面并打开 example.com」，或在工作台 / 状态栏右侧 **CloudDive** 入口输入网址直达远程浏览器。

## 3. 游戏建档式局部独立 Vault（多账号 / 多项目隔离）

- **建档时一键决定**：仅在新建档案表单中提供开关 **「为该档案新开局部独立 Vault」**（默认关闭，对纯新用户零认知负担）：
  - **关闭（默认）**：继承全局 `default` Vault（Cindy 内置加密保险库），省事直接复用。
  - **开启**：为该档案创建独立隔离域 `~/.clouddive-plugin/vaults/<scope>/`（支持 **本地独立加密 Vault AES-256-GCM** 或 **本地回环 HTTP Vault 服务**），并在建档时写入该域专属平台令牌；网关口令与存档密钥直接在本地 Worker 内随机生成并加密落盘，明文绝不离开 Worker、绝不写入 `/kv`、绝不污染全局保险库。
- **建好后只读展示，禁止随意切域**：已有档案卡片仅只读展示「全局 Vault」或「独立 Vault · `<scope>`」徽章，避免切换导致旧存档密钥失配；如需更换某独立域令牌，可使用卡片或「偏好 / 设置」中的「更新局部令牌」入口，仅覆盖该 `<scope>` 内指定键。
- **Fail-Closed 严格不串读**：独立 Vault 档案仅从 `vaults/<scope>/` 读取凭证并通过受限白名单代理通道请求 CNB / GitHub / 网关；若该域缺密钥，直接报含 `<scope>` 的缺密错误，**绝不回退借用全局默认 Vault**。详见包内 `docs/LOCAL_VAULT_CONTRACT.md`。

## 4. 配置动态生效与安全红线

- **CPU 核数**：GitHub 自动映射 `2→basicLinux32gb`、`4→standardLinux32gb`、`8→premiumLinux`、`16→largePremiumLinux`；CNB 修改核数时无损 patch `.cnb.yml`，运行中不强杀（返回 `restartRequired: true`）。
- **分辨率（含 `auto`）与 `auto_overlay`**：唤醒就绪后自动在 Xtigervnc 下无重启热切对齐目标分辨率，并实时同步 AI 光标标注偏好。
- **多任务隔离策略（`profile_strategy`）**：支持 `default`、`by-workdir` 与 `by-session`。
- **安全红线**：严禁使用公开仓库运行或同步密钥；若返回 `restoreFailed: true`，严禁执行 `save(force: true)`。
