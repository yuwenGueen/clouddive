# CloudDive Cindy 插件上手与配置指南 (v1.3 · 纯新用户零 CLI 视角)

CloudDive Cindy 插件完全独立运行，**无需安装 `clouddive` CLI**，也不假设本机存在 `~/.config/clouddive`。所有凭证默认托管于 Cindy 加密保险库，本机元数据保存在独立插件目录 `~/.clouddive-plugin/`（支持 `CLOUDDIVE_PLUGIN_HOME` 覆盖）。

## 1. 强约束：配置 CNB 严禁调用 `connect_account`

- **先体检再引导**：首次配置或排查问题时，先调用 `clouddive_manage({ operation: "doctor" })` 或 `clouddive_status`。即使插件内尚未配置任何档案，两者也会返回完整脱敏的 `backends`、`secrets`、`pluginHome` 与 `nextStep`（零明文、零尾号）。
- **CNB 后端严禁调用 `connect_account`**：
  - 本插件仅对可选的 GitHub Codespaces 后端声明了 `gh-cli` 复用，对未选 GitHub 的用户调用 `connect_account` 会直接弹出 **GitHub 登录窗**，严重打扰想配置 CNB 的用户。
  - 引导配置 CNB 时，必须直接调用 `get_settings_link({ page: "ghosts", query: "CloudDive" })` 打开插件设置页，请用户在设置页保存 `cnb_token` 并使用「一键创建并初始化私有仓」。
- **GitHub 后端**：仅当用户明确选择 GitHub Codespaces 且 `backends.github.ghCliAvailable` 为 `false`（或要求重新授权 `gh`）时，才可调用 `connect_account`；或者引导用户在设置页折叠区粘贴备用 PAT。
- **绝不在聊天中索取密钥**：任何 Token 或密钥只能由用户在插件设置页填入。

## 2. 纯新用户 2 步完成零 CLI 开机

打开「插件 → CloudDive 云桌面」点击 **「使用」** 唤出快捷工作台（或进入设置页 / 左侧 **CloudDive** 主视图）：

1. **第 1 步：保存平台凭证（Cindy 加密保险库）**
   - **CNB（国内免费直连，推荐默认）**：前往 `https://cnb.cool/profile/token` 创建令牌，勾选 `repo-basic-info:r`、`repo-code:rw`、`repo-release:rw`、`repo-cnb-trigger:rw`、`repo-cnb-detail:r`、`repo-cnb-history:r`、`account-engage:rw`；如需插件一键自动建私有仓再勾选 `group-resource:rw`。在插件设置页粘贴保存即可（自动同步方法级 `cnb_git_token` 绑定）。
   - **GitHub Codespaces（海外免费额度，可选）**：本机已登录 `gh` 时自动复用，否则展开折叠区粘贴含 `repo` 与 `codespace` 权限的备用 PAT。
2. **第 2 步：一键创建并初始化私有运行仓**
   - 在设置页或左侧 **CloudDive** 工作台点击 **「+ 新建 / 初始化云桌面」**，选择 CNB 或 GitHub，点 **自动识别 Owner**，填写私有仓名称、核数与分辨率后提交。
   - 插件会自动生成高强度 `CLOUDDIVE_API_TOKEN` 与 `CLOUDDIVE_ARCHIVE_KEY`（存入 Cindy 加密保险库，绝不写入 `/kv`），创建或校验 **Private** 仓库，写入 `.cnb.yml` / `.cnb/web_trigger.yml` / `.cnb/api_trigger.yml` 或 `.devcontainer/devcontainer.json`，并将密钥同步至远端私有仓。
3. **开始使用**：直接说「帮我拉起云桌面并打开 example.com」，或点击任务底栏右侧 **CloudDive** 快捷入口输入网址直达远程浏览器。

## 3. 独立插件目录与可插拔本地 Vault 底座

- 独立目录默认位于 `~/.clouddive-plugin/`（可通过环境变量 `CLOUDDIVE_PLUGIN_HOME` 覆盖），目录权限严格 `0700`、敏感元数据 `0600`，包含 `manifest.json`、`profiles/`（仅同步非敏感档案元数据）、`vault/` 与 `state/`。
- 默认 Vault 提供方始终为 **`cindy-vault`**（Cindy 内置加密保险库）；如需对接本地加密文件（AES-256-GCM）、回环地址 HTTP Vault 或白名单 `exec-bridge`，可在设置页底部折叠区「高级与迁移（可选）」查看目录/Vault 状态，详见包内 `docs/LOCAL_VAULT_CONTRACT.md`。
- 旧版 CLI 档案迁移仅保留在设置页底部折叠区，默认收起不打扰新用户。

## 4. 配置动态生效与安全红线

- **CPU 核数**：GitHub 自动映射 `2→basicLinux32gb`、`4→standardLinux32gb`、`8→premiumLinux`、`16→largePremiumLinux`；CNB 修改核数时无损 patch `.cnb.yml`，运行中不强杀（返回 `restartRequired: true`）。
- **分辨率（含 `auto`）与 `auto_overlay`**：唤醒就绪后自动在 Xtigervnc 下无重启热切对齐目标分辨率，并实时同步 AI 光标标注偏好。
- **多任务隔离策略（`profile_strategy`）**：支持 `default`、`by-workdir` 与 `by-session`。
- **安全红线**：严禁使用公开仓库运行或同步密钥；若返回 `restoreFailed: true`，严禁执行 `save(force: true)`。
