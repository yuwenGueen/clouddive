# CloudDive Cindy 插件上手与配置指南

## 1. 首次配置（30 秒就绪）

在 Cindy 左侧栏「插件 → CloudDive 云桌面」设置区中完成以下两项即可使用：

1. **凭证入库（Cindy 加密保险库）**：
   - **CNB 后端（国内免费直连）**：填写 `cnb_token`（前往 `https://cnb.cool/profile/token` 生成）与 `clouddive_api_token`（与你私有运行仓 Secret 中的 `CLOUDDIVE_API_TOKEN` 一致，至少 16 位）。
   - **GitHub Codespaces 后端（海外免费额度）**：如本机已运行 `gh auth login -s codespace,repo`，`github_token` 会自动复用无需填写；否则粘贴备用 PAT，并填写 `clouddive_api_token`。
2. **添加或导入私有运行仓档案**：
   - 如本机此前使用过 `clouddive` CLI / Orca，点击设置页 **「从本机 `~/.config/clouddive` 导入档案」** 即可一键导入所有项目与 Bot 档案（仅读取仓库、后端、分辨率等非敏感配置，不读取任何本地明文密钥）。
   - 也可直接在设置页手动添加 `<owner>/<private-repo>` 私有运行仓并设为默认档案。

## 2. 安全红线

- **严禁向公开仓库写入状态或配置**：调用 `clouddive_manage({ operation: "doctor" })` 可先只读校验仓库私有性与令牌连通性。
- **严禁强制覆盖恢复失败的存档**：若 `clouddive_up` 或 `clouddive_status` 返回 `restoreFailed: true`，禁止执行 `clouddive_manage({ operation: "save", force: true })`，应先提示用户检查远端 `state-store` 快照。

## 3. 多档案与规格覆盖

- 默认严格沿用档案与插件设置（全局默认分辨率 `1920x1080`，保留 `1280x800` 等常见预设及 `auto` 按核数自适应）。
- 仅在用户明确要求切换高配或更改分辨率时传递 `resolution` / `machine` / `location`。运行中实例支持在 `Xtigervnc` 下通过 `clouddive_manage({ operation: "set_resolution", resolution: "1920x1080" })` 无重启热切分辨率。
- 交互任务结束后默认保持云桌面在线（容器闲置 30 分钟会自动加密存档并销毁），仅在用户明确要求关机时调用 `clouddive_manage({ operation: "down" })`。
