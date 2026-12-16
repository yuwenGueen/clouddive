# 在 Orca 中深度接入 CloudDive

CloudDive 与 **Orca**（支持 `>= 1.4.276`，已在 `1.4.310` 全链路实测通过）提供 4 层深度协同能力，让你无需来回复制外链，直接在 Orca 窗口内像本地分屏一样观看、语音指挥并接管云端 Linux 桌面：

1. **通用 Agent Skill（`~/.agents/skills/clouddive/SKILL.md`）**：Orca 自动识别（可用 `orca skills installed` 验证），内置 `clouddive handoff` 一步极速登录交接与全桌面操控规范。
2. **Orca 内嵌浏览器分屏直出（`clouddive viewer --orca-tab --split right`）**：直接调用 `orca tab create` 把 20fps WebCodecs H.264 + 4:4:4 清晰静止帧 + SVG 标注 + 内置 🎙️ 多厂商语音副驾驶画面展开在 Orca 右侧分屏标签页内，告别丢外链。
3. **17 工具 stdio MCP Server（`clouddive mcp`）**：安装 Orca 插件时自动注册（含单次调用极速交接工具 `clouddive_handoff`），也可以在 Orca MCP 配置中手动添加。
4. **开源右侧栏控制面板插件（`plugins/orca-clouddive/`）**：在 Orca 右侧边栏常驻云桌面状态指示、一键开机 / 存档关机、控制权切换、实时桌面缩略预览以及一键在 Orca 内嵌分屏页或独立窗口打开实时流。

---

## 1. 安装 CloudDive Skill

```bash
mkdir -p ~/.agents/skills/clouddive
cp /path/to/clouddive/skills/clouddive/SKILL.md ~/.agents/skills/clouddive/SKILL.md
orca skills installed | grep -A 2 '^clouddive '
```

---

## 2. 安装 Orca 右侧栏插件（`local.clouddive`）

### 沙箱约束与架构说明

Orca 右侧栏面板的 iframe 遵循严格的**零外网 CSP 沙箱策略**（禁止面板 HTML 直接发起外部 `fetch` 或连接外部 `WebSocket`）。因此 `plugins/orca-clouddive` 严格采用 Orca 官方推荐的 `trusted-worker` 架构：

- **后台 Worker（`src/worker.mjs`）**：在本机通过 `clouddive` CLI 轮询云桌面运行状态、执行开机 / 存档关机、切换人类/Agent 控制权，并定时拉取桌面预览画面推送给侧栏 `panel/index.html` 展示。
- **一键联动内嵌高清实时流与内置语音**：点击面板中的 **Open in Orca Tab**（或直接执行 `clouddive viewer --orca-tab --split right`），即可在 Orca 内嵌 Chromium 分屏标签页中打开完整的 20fps WebCodecs H.264 + 4:4:4 清晰静止帧 + Skydive SVG 标注 + 零摩擦接管 + 内置 🎙️ 实时语音副驾驶体验。
- **自动暴露 17 个 MCP 工具**：插件清单中已声明 `contributes.mcpServers.clouddive`（`clouddive mcp`），安装并批准后 Orca 中的 Agent 即可直接调用全部 17 个 `clouddive_*` 工具。

### 校验、安装与打开

```bash
# 1. 校验插件清单与权限声明
orca plugin validate /path/to/clouddive/plugins/orca-clouddive --json

# 2. 安装插件（trusted-worker 权限需确认批准）
orca plugin install /path/to/clouddive/plugins/orca-clouddive --approve

# 3. 在 Orca 右侧边栏打开 CloudDive 面板
orca plugin open local.clouddive
```

> 若暂不需要右侧栏面板，也可以跳过本节，仅安装第 1 节的 `SKILL.md` 并配置 `clouddive mcp`，同样可以在 Orca 内使用 `--orca-tab` 分屏直出和全部核心功能。

---

## 3. 推荐的 Orca 人机共驾工作流

### 1）唤醒并在 Orca 右侧分屏展开

```bash
clouddive up --json
clouddive viewer --orca-tab --split right --json
```

### 2）一步极速登录交接（推荐默认用法）

当任务遇到网站登录、扫码、短信验证或图形验证码时，Agent 应**一步直接调用** `clouddive handoff`（或 MCP `clouddive_handoff`），而不是分多轮先后执行打开网页、截大图、读图、开浮层、切控制权：

```bash
clouddive handoff \
  --url "https://example.com/login" \
  --message "请完成登录，完成后点击画面底部的「✓ Done · Return to Agent」" \
  --open orca-tab \
  --json
```

执行后会自动完成整套衔接：
1. 若云桌面未开机则自动唤醒，并在云端 Chrome 打开目标网址；
2. 先检查 `orca tab list --json`，若当前云桌面已在 Orca 标签页打开则**直接复用，不重复开新 Tab**；
3. 推送醒目的 `warning` 级别指引条，切为人类控制，并通过 SSE 实时广播 `waitingCount: 1`；
4. 画面可视区底部居中立刻弹出绿色脉冲悬浮动作条 **`Bot waiting for you · Finish your action, then click [ ✓ Done · Return to Agent ] (Alt+Shift+R)`**，顶部 HUD 按钮同步脉冲提示，彻底消除“用户和 AI 互相等”的盲区；
5. 你在画面里完成操作后，点击悬浮按钮（或按 `Alt+Shift+R`），`clouddive handoff` 毫秒级唤醒返回当前页面标题与 URL 并自动清理本次接管浮层，Bot 立刻继续执行后续步骤。

### 3）在 Orca 分屏页或手机端直开 🎙️ 实时语音副驾驶

- **云端内置模式（零额外服务，电脑与手机共用同一链接）**：在你自己的私有 CNB 密钥文件（如 `secrets/clouddive.yml`）中配置任意 1 个或多个实时模型 Key（`DASHSCOPE_API_KEY` 阿里云百炼千问国内直连、`ZHIPU_API_KEY` 智谱 GLM 国内直连、`GEMINI_API_KEY`、`OPENAI_API_KEY` 或 `CLOUDDIVE_LIVE_WS_URL`），下次开机后在 Orca 内嵌分屏页或手机 Safari 上直接点 **🎙️ 语音** 即可边看边说，还能在下拉框里随时热切换厂商。
- **本机保留 Key 模式**：如果不想把模型 Key 写入 CNB 密钥仓，可在终端执行 `clouddive live --provider auto --window`（支持 `qwen` / `glm` / `gemini` / `openai` / `custom`），Key 仅留本机 `127.0.0.1`。
- > 说明：若 Orca 内嵌页面因宿主麦克风权限限制无法采集麦克风，仍可直接在语音条输入文字指令，或用系统 Chrome / 独立窗口（`--window`）/ iPhone Safari 直接开麦。

### 4）全桌面操控、实时标注与随时抢权

- **浏览器任务**：使用 `clouddive browser ...`（`clouddive_browser`）。
- **原生 Linux 桌面应用**：使用 `clouddive desktop ...`（`clouddive_desktop`）操作 `xfce4-terminal`、`pcmanfm`、`mousepad` 或你通过 `clouddive install` 持久化安装的任意 GUI 应用，坐标操作自动在画面上渲染 AI 虚拟光标与点击波纹。
- **重点区域标注**：使用 `clouddive overlay box|arrow|callout` 高亮关键按钮或展示当前步骤进度。
- **人类最高优先级接管（Direct Takeover）**：运行期间你在画布上任意点击、输入，或**连按两下 `Esc`**，都会立即触发网关内存状态机（`control-hub.mjs`）抢权并中断正在进行的 Agent 操作（网关返回 `HTTP 409 handoff`，CLI 退出码 `125`）。

### 5）交互结束后保持在线，交给自动闲置关机

交互式任务完成后无需每次立刻手动关机：默认保持在线，方便你继续追问或复查；若 **30 分钟无操作**（语音对话活跃期间自动刷新活跃时间，不会被误判闲置），容器会自动加密上传最新状态到你的私有 `state-store` Release 并销毁实例。关机过程中网关会广播 SSE `lifecycle` 事件，所有已打开的 Orca 标签页会平滑冻结最后一帧并显示磨砂状态卡（`Cloud Desktop Powered Off`），绝不闪现空白黑屏。

---

## 4. 新建 Bot 通用一键复制模板 & 多 Bot 共用/隔离与自动建私有仓

当你同时使用多个 AI Bot（例如 `coder`、`researcher`、`ops`），或者在 **Orca / Cindy / Claude Code / Codex** 等客户端之间协作时，只需给每个 Bot 配置自己的 profile 名，之后随时可以用一条命令切换 **所有 Bot 共用一台云桌面（`shared`）**、**各 Bot 各用各的独立云桌面（`isolated`）**，以及 **首次开机自动建远端私有仓（`--auto-create`）**。

### 1）一句话让任意 AI Agent 自动安装并接入 CloudDive（直接复制发送）

```text
请帮我安装并接入 CloudDive（仓库：https://cnb.cool/yuwen-gueen/clouddive 或 https://github.com/yuwenGueen/clouddive）：先克隆到本地，把 cli/clouddive 软链到 ~/.local/bin/clouddive，把 skills/clouddive/SKILL.md 安装到 ~/.agents/skills/clouddive/SKILL.md，校验并安装 plugins/orca-clouddive 插件（或在当前客户端配置 `clouddive mcp`），然后引导我用 `clouddive init --generate-keys` 初始化私有 CNB / GitHub Codespaces 运行仓，并运行 `clouddive profile status` 确认状态。
```

### 2）通用新建 Bot 一键复制系统指令（Orca / Cindy / 任意 AI Bot 适用）

把下面的 `<bot名>` 替换为该 Bot 的唯一英文标识（仅允许字母/数字/`._-`，如 `coder`、`ops`、`researcher`），整段粘贴到 **Orca、Cindy 或任意 AI Bot** 的 **System Prompt**：

```text
你可以使用 CloudDive（`clouddive` CLI 与 `clouddive_*` MCP 工具）按需唤醒并操控持久化 Linux 云桌面与有头 Chrome 浏览器。

1. 多 Bot 身份标识、共用/隔离开关与自动建私有仓：
   - 执行 `clouddive` CLI 时始终携带 `--profile <bot名>`（或设置环境变量 `CLOUDDIVE_PROFILE=<bot名>`）；若使用 MCP，对应配置为 `args: ["mcp", "--profile", "<bot名>"]`。
   - 用户通过全局开关随时决定所有 Bot 共用默认云桌面（`clouddive profile mode shared`，默认）还是各自独立隔离（`clouddive profile mode isolated`，可选 `--auto-create` 自动建私有仓）。
   - 若处于 `isolated` 模式且 `<bot名>` 尚未初始化，绝不串台使用默认云主机：
     * 未开自动建仓时，直接提示用户执行 `clouddive profile init <bot名> --create-repo`（或开启 `clouddive profile mode isolated --auto-create`、或切回 `clouddive profile mode shared`）；
     * 已开自动建仓且 `up` 返回 `needsSecretsPaste: true`（如 CNB 按 Bot 独立密钥或首次生成通配符 `clouddive-bots.yml`）时，向用户展示返回的 `secretsFileUrl` 与 YAML，待粘贴后再重跑 `up`；若已配 CNB 共享通配符密钥（`CLOUDDIVE_SECRETS_FILE`）或 GitHub `gh` 自动注密，`up` 将零点击直接建仓开机。
2. 一步极速登录交接（按客户端区分打开方式）：
   - 遇到网站登录、扫码、短信验证或图形验证码时，必须一步调用 `clouddive handoff`（或 MCP `clouddive_handoff`），禁止多轮截大图拖慢响应：
     * 在 **Orca** 中：使用 `--open orca-tab`（`clouddive handoff --profile <bot名> --url "<网址>" --message "<简明指引>" --open orca-tab --json`；直接看画面用 `clouddive viewer --profile <bot名> --orca-tab --split right`）；
     * 在 **Cindy 及其他客户端**中：使用 `--open window`（`clouddive handoff --profile <bot名> --url "<网址>" --message "<简明指引>" --open window --json`），并把返回的可访问 `viewerUrl` 链接发给用户。
3. 操作与安全规范：
   - 网页操作优先用 `clouddive browser` / `clouddive_browser`，原生 Linux 桌面软件用 `clouddive desktop` / `clouddive_desktop`，重点步骤配合 `clouddive overlay`，持久化安装软件用 `clouddive install`。
   - 交互式任务结束后默认保持云桌面在线（30 分钟无操作自动加密存档并销毁），仅在用户明确要求时调用 `clouddive down`。
   - 严禁打印、回显或提交任何平台 Token、存档密钥或大模型 API Key（仅在初始化全新 profile 时按需展示待粘贴的配置指引）。
```

### 3）为单个 Bot 配置带 `--profile` 的 MCP Server（两种等效写法）

**写法 A：命令行参数 `--profile`（推荐）**

```json
{
  "mcpServers": {
    "clouddive": {
      "command": "clouddive",
      "args": ["mcp", "--profile", "<bot名>"]
    }
  }
}
```

**写法 B：通过 `env` 注入 `CLOUDDIVE_PROFILE`**

```json
{
  "mcpServers": {
    "clouddive": {
      "command": "clouddive",
      "args": ["mcp"],
      "env": {
        "CLOUDDIVE_PROFILE": "<bot名>"
      }
    }
  }
}
```

> **零重启热生效**：`clouddive mcp` 在每次 `tools/call` 时会动态重新读取 `~/.config/clouddive/config.env` 中的 `CLOUDDIVE_BOT_MODE`、`CLOUDDIVE_AUTO_CREATE_REPO` 与 `CLOUDDIVE_SECRETS_FILE`。你在终端执行 `clouddive profile mode shared` 或 `clouddive profile mode isolated [--auto-create] [--secrets-file clouddive-bots.yml]` 后，无需重启 Orca / Cindy 或 Bot，下一次调用立即按新模式路由！如需强制单个 MCP 永远走隔离模式，也可写成 `"args": ["mcp", "--profile", "<bot名>", "--mode", "isolated"]`。

### 4）多 Bot 共用 / 隔离切换、自动建私有仓与全套管理命令

```bash
# 查看当前全局模式、自动建仓开关（autoCreateRepo）、密钥仓（secretsRepo）、共享密钥文件（secretsFile）与全部已初始化 profile（严禁打印任何密钥）
clouddive profile status
clouddive profile list --json

# 一键切回共用模式（默认）：所有 Bot 无论是否传 --profile，统一共用 ~/.config/clouddive/ 默认云桌面
clouddive profile mode shared

# 一键为某个 Bot 自动建远端私有仓并初始化独立 profile（省略 --repo 时自动推导 <owner>/clouddive-<slug>；
# 严禁写入任何公开仓，chmod 0600）
clouddive profile init coder --create-repo
# 可选指定 CNB 密钥仓、共享通配符密钥文件或自定义镜像：
# clouddive profile init coder --create-repo --secrets-repo <你的组织>/secrets --secrets-file clouddive-bots.yml --image docker.cnb.cool/yuwen-gueen/clouddive:latest
# GitHub Codespaces（100% 端到端全自动：建私有仓 + 写 .devcontainer + gh stdin 注入 Codespaces Secrets）：
# clouddive profile init coder --backend github --create-repo

# 开启隔离模式 + 自动建私有仓 + CNB 共享通配符密钥模式（100% 零网页点击全自动建仓开机）：
# 前提：在 CNB 密钥仓一次性创建 clouddive-bots.yml（allow_slugs: ["<你的组织>/clouddive-*"]，安全排除公开仓 <你的组织>/clouddive），
# 并在 ~/.config/clouddive/shared-secrets.env（0600）存入成对 CLOUDDIVE_API_TOKEN / CLOUDDIVE_ARCHIVE_KEY
clouddive profile mode isolated --auto-create --secrets-repo <你的组织>/secrets --secrets-file clouddive-bots.yml
# 随时可用 --no-secrets-file 退回按 Bot 独立密钥，或 --no-auto-create 关闭自动建仓：
# clouddive profile mode isolated --no-secrets-file
# clouddive profile mode isolated --no-auto-create

# 单次命令临时覆盖模式（不改动全局配置）
clouddive --mode shared --profile coder status --json

# 仅删除本机某个 profile 目录（不动远端仓库和加密存档）
clouddive profile delete coder
```

**CNB 与 GitHub 自动建私有仓差异 & 硬安全红线**：
1. **公开仓硬拒绝（`SECURITY REFUSAL`）**：无论 CNB 还是 GitHub，写入前必定先查目标仓可见性；若目标仓已存在且非私有（CNB `visibility_level != Private` 或 GitHub `private !== true`），立即拒绝报错，不写入任何远端或本地文件；
2. **GitHub Codespaces 全自动**：自动建私有仓（个人走 `POST /user/repos`，组织走 `POST /orgs/<owner>/repos`）+ 幂等写 `.devcontainer/devcontainer.json` + 通过 `gh secret set ... --app codespaces` 经 stdin 管道注入密钥；在 `--auto-create` 下若 `secretsSynced: true`，首次 `clouddive up` 直接完成开机；若 `gh` 不可用则优雅降级为 `secretsSynced: false` 并保留手动提示；
3. **CNB 共享通配符密钥模式（100% 零网页全自动）vs 按 Bot 独立密钥模式**：
   - **通配符共享密钥模式（`--secrets-file` / `CLOUDDIVE_SECRETS_FILE`）**：在 `<org>/secrets/-/blob/main/clouddive-bots.yml` 一次性配置 `allow_slugs: ["<org>/clouddive-*"]`（注意短横线 `-` 天然排除 `<org>/clouddive` 公开仓）+ 本机 `~/.config/clouddive/shared-secrets.env`（`0600`）后，执行 `clouddive profile mode isolated --auto-create --secrets-file clouddive-bots.yml`；新 Bot 首次 `clouddive up`（CLI/MCP）自动建私有仓、推送指向 `clouddive-bots.yml` 的 `.cnb.yml`、复用成对密钥写入 `profiles/<bot>/secrets.env`（`secretsMode: "shared-file"`, `needsSecretsPaste: false`, `secretsSynced: true`）并**零点击无缝开机**！（若本机尚无 `shared-secrets.env`，首次会自动生成保存并返回一次性通配符粘贴指引。）
   - **按 Bot 独立密钥模式（未设置 `CLOUDDIVE_SECRETS_FILE`）**：自动建私有仓 + 通过用完即删的 `0700` `GIT_ASKPASS` 幂等推送 `.cnb.yml`（指向 `https://cnb.cool/<secrets-repo>/-/blob/main/clouddive-<slug>.yml`），返回 `needsSecretsPaste: true`、`secretsFileUrl` 与 3 行 YAML，粘贴后执行 `clouddive up --profile <bot>` 即可开机；
4. **路由优先级与向后兼容**：显式 `CLOUDDIVE_CONFIG_DIR` 始终最高优先（100% 向后兼容）；否则按 `--mode` > `CLOUDDIVE_BOT_MODE` > 根 `config.env` > 默认 `shared` 解析；`clouddive status --json`、`clouddive up --json` 与 MCP `clouddive_status` 均附带 `"botMode"` 与 `"profile"`。
