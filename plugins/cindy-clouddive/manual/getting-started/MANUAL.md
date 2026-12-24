# CloudDive Cindy 插件上手与配置指南 (v1.1)

## 1. 零 CLI 一键初始化（CNB / GitHub 双后端）

在 Cindy 左侧栏「插件 → CloudDive 云桌面」设置页或左侧 **CloudDive** 工作台即可完成全链路初始化，无需终端运行 `clouddive init`：

1. **保存平台凭证（Cindy 加密保险库）**：
   - **CNB 后端（国内免费直连）**：填写 `cnb_token`（前往 `https://cnb.cool/profile/token` 生成，勾选 `repo-basic-info:r`、`repo-code:rw`、`repo-release:rw`、`repo-cnb-trigger:rw`、`repo-cnb-detail:r`、`repo-cnb-history:r`、`account-engage:rw`；如需一键自动建私有仓再勾选 `group-resource:rw`）。保存时会自动写入受限方法级 `cnb_git_token`。
   - **GitHub Codespaces 后端（海外免费额度）**：如本机已登录 `gh auth login -s codespace,repo`，`github_token` 自动复用无需填写；也可在折叠区填入备用 PAT。
2. **一键创建并初始化私有运行仓**：
   - 在设置页或工作台点击 **「一键初始化私有仓」**，选择 CNB 或 GitHub，点 **自动识别 Owner**，填写私有仓名与核数/分辨率。
   - 插件会自动生成高强度 `CLOUDDIVE_API_TOKEN` 与 `CLOUDDIVE_ARCHIVE_KEY`（存入 Cindy 加密保险库，绝不写入 `/kv`），创建或校验 **Private** 仓库，写入 `.cnb.yml` / `.cnb/web_trigger.yml` / `.cnb/api_trigger.yml` 或 `.devcontainer/devcontainer.json`，并将密钥同步至远端私有仓。
3. **老 CLI 用户零摩擦共存**：
   - 点击 **「从本机 `~/.config/clouddive` 导入」** 可导入全部非敏感档案（不读取本机明文 `secrets.env`）。

## 2. 配置动态真生效

- **CPU 核数（`default_cpus` / 档案核数）**：
  - GitHub 自动映射 `2→basicLinux32gb`、`4→standardLinux32gb`、`8→premiumLinux`、`16→largePremiumLinux`（支持档案显式 `machine` 覆盖）。
  - CNB 修改核数时无损 patch 私有仓 `.cnb.yml` 中的 `runner.cpus`；若实例运行中绝不强杀，返回 `restartRequired: true` 并提供一键 **「存档并按新规格重启」**。
- **分辨率（`default_resolution` / 档案分辨率 / `auto`）**：
  - `clouddive_up` 就绪后按「显式参数 > 档案覆盖 > 全局默认」解析目标分辨率（`auto` 按 `<=2` 核→`1280x800`、`>=4` 核→`1920x1200`），在 Xtigervnc 下自动调用 `POST /resolution` 无重启热切对齐。
- **AI 光标标注（`auto_overlay`）**：唤醒后和修改偏好时实时同步到云桌面网关。
- **多任务策略（`profile_strategy`）**：支持 `default`、`by-workdir`（按本机项目目录）与 `by-session`（按当前会话 ID / 任务类型 `companion` 等隔离匹配）。

## 3. 安全红线

- **严禁向公开仓库写入状态或配置**：初始化与唤醒前均强制校验私有可见性；CNB 密钥同步额外执行匿名访问拒绝验证，且拒绝静默轮换已存在的不同 `CLOUDDIVE_ARCHIVE_KEY`。
- **严禁强制覆盖恢复失败的存档**：若返回 `restoreFailed: true`，禁止执行 `save(force: true)`。
