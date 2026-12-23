# CloudDive 自动化编排与人机交接规范

## 1. 工具分工原则

- **查资料 / 找命令 / 查文档**：优先调用 `clouddive_web_search`，零浏览器开销直接拿真实标题、链接和摘要。
- **网页交互 / 登录 / 填表**：使用 `clouddive_browser`。页面动作（`open`/`click`/`fill`/`type`/`press`/`switch_tab` 等）默认返回精简正文 `excerpt` 和核心元素 `ref`，同页多步确定性操作优先合并为 `action: "batch"`（最多 40 步）。
- **原生 Linux 桌面软件**：仅对非浏览器 GUI 使用 `clouddive_desktop`，定位困难时传 `action: "screenshot", grid: true` 获取 100px 坐标网格图。
- **命令行 / 脚本 / 代码**：使用 `clouddive_exec`（默认 `/workspace`）；需要与本机当前工作目录互传文本文件时使用 `clouddive_manage({ operation: "files", fileAction: "upload"|"download", localPath, remotePath })`。

## 2. 一步登录 / 扫码 / 验证码交接

遇到任何需要人类登录、扫码、短信验证码或图形验证码的页面，禁止拆成多轮截图与状态查询，直接一步调用：

```json
{
  "url": "https://example.com/login",
  "message": "请完成扫码或账号登录，完成后点击卡片或画面底部的「交还控制权」",
  "wait": true,
  "timeoutSeconds": 300
}
```

调用 `clouddive_handoff` 后插件会自动：
1. 确保云桌面在线并在 Chrome 打开目标网址；
2. 推送桌面顶部 `warning` 指引条并移交控制权给用户；
3. 在 Cindy 右侧栏直接展开 20fps 云桌面，并在对话末尾展示带「打开右侧栏」和「已完成 · 交还控制权」按钮的交互卡片；
4. 收到交还后自动清理提示条并返回最新页面 URL 与标题。

## 3. 人工抢权（HTTP 409）与错误处理

- 当 `clouddive_browser` 或 `clouddive_desktop` 返回 `HUMAN_CONTROL_ACTIVE`（底层 HTTP 409）时，表示用户正在手动操作云桌面，立即停止后续自动化操作并等待用户交还。
- 如返回 `CREDENTIALS_MISSING` 或 `PROFILE_NOT_CONFIGURED`，清晰提示用户前往「插件 → CloudDive 云桌面」设置页填写对应凭证或导入档案，不要要求用户把任何 Token 粘贴到聊天消息里。
