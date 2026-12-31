# CloudDive 自动化编排、内置远程浏览器与人机交接规范

## 1. Cindy 内置云桌面快捷入口

- **右上角 🌐 / 快捷键 `⌘+⌥+⇧+D`**：随时秒开内置云桌面（休眠自动唤醒，零外链确认弹窗）。
- **右侧 CloudDive 四栏控制面板（插件详情页点蓝色「使用」）& 底栏 `CloudDive` 快捷控制**：在 `控制 / 连接 / 模型 / 偏好` 四栏中管理 CNB / GitHub 云主机档案、无重启热切分辨率与自适应帧率、调整 CPU 规格、配置多 AI 与独立实时语音模型、查看加密存档快照、运行体检或安全关机；点击「打开云桌面 / 唤醒云电脑」直接在 Cindy 内置页签展开。
- **Viewer 远程浏览器地址栏**：在 Cindy 内置页签打开云桌面后，顶部内置紧凑浏览器控制条，支持实时 URL 显示/编辑回车导航、后退/前进/刷新/新建标签、下拉切换 Chrome 标签、后端标识（CNB/GitHub）、热切分辨率与接管/交还控制权。

## 2. 工具分工原则

- **打开 / 启动 / 连接 / 查看云电脑**：直接一步调用 `clouddive_up`（唯一首选入口，无需先调用 `clouddive_status`，严禁误调 `clouddive_handoff`）。
- **查资料 / 找命令 / 查文档**：优先调用 `clouddive_web_search`，零浏览器开销直接拿真实标题、链接和摘要。
- **网页交互 / 登录 / 填表 / 关标签页**：使用 `clouddive_browser`（同页多步确定性操作合并为 `action: "batch"`，最多 40 步；关闭网页标签页优先使用 `action: "close_tab"`，严禁用 `clouddive_exec` 强杀整个 Chrome 进程以免破坏 CDP 9222 自动化通道）。
- **原生 Linux 桌面软件**：仅对非浏览器 GUI 使用 `clouddive_desktop`，定位困难时传 `action: "screenshot", grid: true`。
- **命令行 / 文件传输 / 规格调优**：容器命令用 `clouddive_exec`；动态调核数或分辨率用 `clouddive_manage({ operation: "update_spec", cpus, resolution })`（运行中改核数返回 `restartRequired: true`，绝不强杀）；本机工作目录文本文件互传用 `clouddive_manage({ operation: "files", ... })`；精确存档/销毁指定实例可传 `sn`（批量销毁传 `all: true`）。

## 3. 一步登录 / 扫码 / 验证码交接

**仅在自动化执行中**遇到需要人类登录、扫码、短信验证码或图形验证码的页面，需要暂停自动化移交控制权并等待交还时，调用 `clouddive_handoff({ url, message, wait: true, timeoutSeconds: 300 })`（若用户只是说「帮我打开云电脑」，严禁调用 `clouddive_handoff`，直接调用 `clouddive_up`）：
- **必须保持 `wait: true`（默认）**：这样用户在云桌面点击「交还控制权」后本工具会自动无缝唤醒继续执行，无需用户切回聊天再打字提醒；切勿随意传 `wait: false`。
- **尽量传入当前 `url`**：确保目标登录页置顶在 Chrome 前台，不被其他旧标签遮挡。
- 交还恢复后，`clouddive_browser` 会自动对齐用户当前真实停留的 Chrome 前台标签页，直接读取最新状态即可。

## 4. 人工抢权（HTTP 409）与错误处理

- 当 `clouddive_browser` 或 `clouddive_desktop` 返回 `HUMAN_CONTROL_ACTIVE`（HTTP 409）时，先暂停后续自动化操作并等待用户交还；但若用户已在聊天中明确确认「已交还 / 已登录你继续」，可直接调用 `clouddive_manage({ operation: "control", owner: "agent" })` 接回控制权并立刻继续任务，避免让用户反复点击。
- 遇到 `CREDENTIALS_MISSING` 或 `PROFILE_NOT_CONFIGURED` 时，先查 `clouddive_manage({ operation: "doctor" })` 或 `clouddive_status` 获取 `backends`、`secrets`、`pluginHome` 与 `nextStep`：配置 CNB **严禁调用 `connect_account`**（否则会误弹 GitHub 登录窗），直接用 `get_settings_link({ page: "ghosts", query: "CloudDive" })` 引导用户在插件设置页完成零 CLI 一键初始化，也绝不要让用户把任何 Token 粘贴到聊天消息里。
