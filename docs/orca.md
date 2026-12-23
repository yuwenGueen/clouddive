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
# 仅在用户明确要求高配或高分辨率时传递（默认 1920x1080；8c=2×、16c=4× 4 核核时；运行中改配不强重启，需 down 后再 up 生效）：
# clouddive up --cpus 8 --resolution 1920x1200 --json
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

- **一键配置向导（推荐）**：直接运行 `clouddive live setup`（3 步交互向导，或传 `--provider qwen|glm|gemini|openai|custom --target local|cloud|both --api-key-stdin [--sync-github] --json`）：
  - 完整对齐 4+1 纯 WebSocket 厂商（国内直连推荐阿里云百炼 `qwen`/`qwen3.8-omni-flash-realtime`/`Tina`/`DASHSCOPE_API_KEY` 与智谱 `glm`/`glm-realtime-air`/`tongtong`/`ZHIPU_API_KEY`，海外推荐 `gemini`/`gemini-4-live`/`Aoede`/`GEMINI_API_KEY` 与 `openai`/`gpt-realtime`/`alloy`/`OPENAI_API_KEY`，外加 `custom`）；
  - 本机模式无损写入当前生效目录的 `config.env` 与 `0600` `secrets.env`（保留原有全部 Token）；云端模式为 CNB 给出精确密钥文件链接与占位符 YAML（严禁明文），为 GitHub 支持 `--sync-github` 经 `gh` stdin 安全同步；
  - 随时可用 `clouddive doctor --json` 查看非阻塞 `voice` 状态（未配置记为 `info`，绝不阻塞纯云桌面用户）。
- **云端内置模式（零额外服务，电脑与手机共用同一链接）**：按 `clouddive live setup --target cloud`（或 `both`）指引填入私有 CNB 密钥文件或 GitHub Codespaces Secrets 后，重启云桌面即可在 Orca 内嵌分屏页或手机 Safari 上直接点 **🎙️ 语音** 边看边说，并可在下拉框热切换厂商。
- **本机保留 Key 模式**：完成 `clouddive live setup --target local` 后直接运行 `clouddive live --window` 即可自动加载 `config.env`/`secrets.env` 中的语音配置与 Key（当前 shell 显式环境变量优先于文件），Key 仅留本机 `127.0.0.1`。
- > 说明：若 Orca 内嵌页面因宿主麦克风权限限制无法采集麦克风，仍可直接在语音条输入文字指令，或用系统 Chrome / 独立窗口（`--window`）/ iPhone Safari 直接开麦。

### 4）全桌面操控、实时标注与随时抢权

- **浏览器任务**：使用 `clouddive browser ...`（`clouddive_browser`）。
- **原生 Linux 桌面应用**：使用 `clouddive desktop ...`（`clouddive_desktop`）操作 `xfce4-terminal`、`pcmanfm`、`mousepad` 或你通过 `clouddive install` 持久化安装的任意 GUI 应用，坐标操作自动在画面上渲染 AI 虚拟光标与点击波纹。
- **重点区域标注**：使用 `clouddive overlay box|arrow|callout` 高亮关键按钮或展示当前步骤进度。
- **人类最高优先级接管（Direct Takeover）**：运行期间你在画布上任意点击、输入，或**连按两下 `Esc`**，都会立即触发网关内存状态机（`control-hub.mjs`）抢权并中断正在进行的 Agent 操作（网关返回 `HTTP 409 handoff`，CLI 退出码 `125`）。

### 5）交互结束后保持在线，交给自动闲置关机

交互式任务完成后无需每次立刻手动关机：默认保持在线，方便你继续追问或复查；若 **30 分钟无操作**（语音对话活跃期间自动刷新活跃时间，不会被误判闲置），容器会自动加密上传最新状态到你的私有 `state-store` Release 并销毁实例。关机过程中网关会广播 SSE `lifecycle` 事件，所有已打开的 Orca 标签页会平滑冻结最后一帧并显示磨砂状态卡（`Cloud Desktop Powered Off`），绝不闪现空白黑屏。

---

## 4. 新建 Bot 通用一键复制模板 & 多服务（`--project`）/ 多 Bot 共用隔离与自动建私有仓

当你在一台电脑上同时运行多个服务（**Orca、Cindy、Claude Code、Codex、Cursor、OpenClaw** 等）下的多个 AI Bot（例如 `coder`、`researcher`、`ops`），只需给每个 Bot 配置 `--project <服务名> --profile <bot名>`，即可让每个服务拥有独立开关、全局唯一私有仓名（`<org>/clouddive-<服务名>-<bot名>`，全部兼容同一份 CNB `allow_slugs: ["<org>/clouddive-*"]`）且互不干扰。

### 1）全新电脑首次安装：一句话自动安装并接入 CloudDive（带秒级预检）

> **开始前说明**（如需按 CNB / GitHub 与是否 Fork 拆分的独立一键复制框，也可直接查看 [`README.zh-CN.md`](../README.zh-CN.md) 顶部）：
> - **仅使用无需 Fork**：直接复制下方提示词安装即可，CLI 会使用官方公开基础镜像并为你新建独立的私有运行仓（切勿将个人存档/密钥写入公开 Fork 仓，**GitHub 公开 Fork 无法直接转私有**）。
> - **已 Fork 二开 / 自建镜像**：先 clone 你自己的 Fork（如 `https://github.com/<your-username>/clouddive` 或 `https://cnb.cool/<your-org>/clouddive`），并在该仓库目录内直接把下方提示词发给 AI（或把提示词首行的 `REPO_URL=` 替换成你的 Fork 地址）；CLI 会按 `git remote origin` 自动推导 Fork 镜像（`ghcr.io/<owner>/<repo>:latest` / `docker.cnb.cool/<slug>:latest`，改名亦匹配）。
> - **GitHub Fork 提示**：首次 Fork 如需使用自建 GHCR 镜像，需到 Fork 仓库的 **Actions** 页启用 workflow 并触发一次 `Build & Publish CloudDive Image (GHCR)`，并确认 GHCR Package 可被新建私有运行仓拉取，或暂用 `--image ghcr.io/yuwengueen/clouddive:latest` / `CLOUDDIVE_IMAGE`。

```text
REPO_URL=
请帮我接入 CloudDive（可选：在上方 REPO_URL 填写 Fork 地址如 https://github.com/<your-username>/clouddive；留空且当前目录已是 CloudDive 仓库则直接复用当前目录；否则使用官方公开仓 https://cnb.cool/yuwen-gueen/clouddive 或 https://github.com/yuwenGueen/clouddive）：
1. 先做秒级预检 Fast-path：运行 `command -v clouddive && clouddive doctor --json` 并检查 `~/.agents/skills/clouddive/SKILL.md`；若 CLI、全局 Skill 与主配置已就绪（`ok: true`），立刻跳过克隆、软链、Skill 覆盖与 Orca 插件重装。
2. 仅在缺失时才安装：若当前工作目录已是 `clouddive` 仓库（存在 `cli/clouddive` 与 `skills/clouddive/SKILL.md`），直接从当前目录软链安装，不要再去 clone 上游仓库；否则若首行提供了 `REPO_URL` 则克隆该地址；未提供时再克隆官方公开仓（`https://cnb.cool/yuwen-gueen/clouddive` 或 `https://github.com/yuwenGueen/clouddive`）。把 `cli/clouddive` 软链到 `~/.local/bin/clouddive`，把 `skills/clouddive/SKILL.md` 安装到 `~/.agents/skills/clouddive/SKILL.md`。
3. 按客户端区分集成方式：
   - Orca / Claude Code / Codex / Cursor（支持 stdio MCP 的客户端）：配置 stdio `clouddive mcp`（若在 Orca 中同步校验并按需安装 `plugins/orca-clouddive` 插件）；
   - Cindy：Cindy 当前 MCP 设置仅支持 HTTP/SSE（不支持 stdio），直接使用 `clouddive` CLI + 全局 Skill，不要尝试登记 stdio MCP。
4. 仅在 `doctor` 显示未初始化时：CloudDive 默认采用 `isolated`（每个 Bot 独立私有运行仓，按 `--bot` / `--profile` 命名、重名自动规避）。先询问我选择 CNB（国内免费）还是 GitHub Codespaces（海外免费 60h/月）：
   - CNB：在 `https://cnb.cool/profile/token` 创 Token（最小必勾 `repo-basic-info:r`、`repo-code:rw`、`repo-release:rw`、`repo-cnb-trigger:rw`、`repo-cnb-detail:r`、`repo-cnb-history:r`、`account-engage:rw`，**自动建私仓务必加勾 `group-resource:rw`**，`account-profile:r` 可选；使用范围选**「全部资源」或「指定目标组织（Group）」**），运行 `clouddive init --backend cnb --create-repo --auto-create --generate-keys`（CNB 组织名 = `https://cnb.cool/<这里>/clouddive` 的第一段，不是用户名/昵称；可选 `--secrets-file clouddive-bots.yml`）；
   - GitHub Codespaces：先运行 `gh auth login -s codespace,repo`（已登录过则 `gh auth refresh -s codespace`；无 `gh` 用预勾 PAT 链接 `https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive`），再运行 `clouddive init --backend github --create-repo --auto-create --generate-keys`（有 `gh` 时自动同步 Codespaces Secrets；切勿把公开 Fork 传给 `--repo`）。
5. 最后跑 `clouddive doctor` 与 `clouddive profile status` 确认状态（若从首次 GitHub Fork 安装且 `doctor` 提示镜像来自 Fork，提醒在 Actions 启用并运行一次 `Build & Publish CloudDive Image (GHCR)` 且确认 GHCR Package 可被私有仓拉取，或暂用 `--image ghcr.io/yuwengueen/clouddive:latest` / `CLOUDDIVE_IMAGE`；CNB Fork 镜像尚未推送完成时等待 CI 完成或暂用 `--image docker.cnb.cool/yuwen-gueen/clouddive:latest` / `CLOUDDIVE_IMAGE`；如需配实时语音副驾再引导 `clouddive live setup`）。
```

### 2）已有本机环境新建 Bot 秒接模板（推荐直接复制进人设 / `AGENTS.md` / System Prompt）

把下面的 `<服务名>` 替换为所属客户端/服务名（如 `orca`、`cindy`、`codex`），把 `<bot名>` 替换为该 Bot 的唯一英文标识（仅允许字母/数字/`._-`，如 `coder`、`ops`、`researcher`），整段粘贴到 **Orca、Cindy 或任意 AI Bot** 的 **人设 / `AGENTS.md` / System Prompt**（默认 `isolated`：每个 Bot 独立私有运行仓、按 Bot 名命名且重名自动规避；如需共用可显式运行 `clouddive [--project <服务名>] profile mode shared`）：

```text
你可以直接通过 CloudDive（`clouddive` CLI；支持 stdio MCP 的客户端也可用 `clouddive_*` MCP 工具）按需唤醒并操控持久化 Linux 云桌面与有头 Chrome 浏览器。

1. 极速直执、防转包与客户端规则（必守）：
   - 严禁转包：日常 `clouddive` 开关机、状态检查、开 Viewer、操控浏览器/桌面、执行命令与人工交接（`up` / `viewer` / `status` / `doctor` / `browser` / `desktop` / `exec` / `handoff` / `down`）属于轻量交互，直接在当前对话执行，严禁走 `hand-off` / 子任务转包！
   - Cindy 直接走 CLI：Cindy 当前 MCP 设置仅支持 HTTP/SSE（不支持 stdio），在 Cindy 中直接使用 `clouddive` CLI + 全局 Skill，不要尝试配 stdio `clouddive mcp`。
   - 固定二级身份标识：执行 `clouddive` CLI 时始终携带 `--project <服务名> --profile <bot名>`（或设置环境变量 `CLOUDDIVE_PROJECT=<服务名>` + `CLOUDDIVE_PROFILE=<bot名>`）；支持 stdio MCP 的客户端配置 `args: ["mcp", "--project", "<服务名>", "--profile", "<bot名>"]`。
2. 一步到位开机与默认隔离建仓规则（默认 `isolated`）：
   - 默认每个 Bot 拥有独立私有仓（自动推导 `<owner>/clouddive-<服务名>-<bot名>`，若远端或本机其他 Bot 已占用同名仓会自动追加 `-2`..`-9` 或 4 位随机 hex 规避；已绑定当前 Bot 的私有仓幂等复用）。
   - 当 `clouddive --project <服务名> --profile <bot名> profile status --json` 显示 `botMode="isolated"` 且 `autoCreateRepo=true`（GitHub `gh` 或 CNB 已配 `secretsFile` 通配符）时，直接一步运行 `clouddive --project <服务名> --profile <bot名> up --json`（自动建私有仓并拉起，约 45 秒），不要先跑 `profile init` 停下来等第二轮！
   - 开机后立即弹出 Viewer 并返回可点击 `viewerUrl`：
     * 在 **Orca** 中：`clouddive viewer --project <服务名> --profile <bot名> --orca-tab --split right --json`；
     * 在 **Cindy 及其他客户端**中：`clouddive viewer --project <服务名> --profile <bot名> --window --json`，并附上可点击的 `viewerUrl` 链接。
   - 若处于 `isolated` 模式且 `autoCreateRepo=false` 且尚未初始化，严禁串台回退到默认云主机，请直接报错并引导执行 `clouddive --project <服务名> profile init <bot名> --create-repo`（GitHub 通过 `gh` 自动同步 Codespaces Secrets；CNB 需 `group-resource:rw`；或开启 `--auto-create` / 显式切到 `shared`）。
   - 若 `up` 返回 `needsSecretsPaste: true`（GitHub 有 `gh` 时自动同步，仅无 `gh` 需手填 `secretsSettingsUrl`；CNB 已配通配符 `secretsFile` + `shared-secrets.env` 时自动同步，按 Bot 独立密钥或首次配置通配符需手填 `secretsFileUrl`），向用户展示返回的链接与密钥片段，待填入后重跑 `up`。
3. 一步极速登录交接（按客户端区分打开方式）：
   - 遇到网站登录、扫码、短信验证或图形验证码时，必须一步调用 `clouddive handoff`（或 MCP `clouddive_handoff`），禁止多轮截大图拖慢响应：
     * 在 **Orca** 中：`clouddive handoff --project <服务名> --profile <bot名> --url "<网址>" --message "<简明指引>" --open orca-tab --json`；
     * 在 **Cindy 及其他客户端**中：`clouddive handoff --project <服务名> --profile <bot名> --url "<网址>" --message "<简明指引>" --open window --json`，并把返回的 `viewerUrl` 链接发给用户。
4. 操作、语音引导、并发防冲突与安全规范：
   - 网页操作优先用 `clouddive browser`，原生 Linux 桌面软件用 `clouddive desktop`，重点步骤配合 `clouddive overlay`，持久化安装软件用 `clouddive install`；需要语音副驾时引导运行 `clouddive live setup`。
   - 截图时建议省略 `--out`（自动写入带唯一身份前缀的临时文件并在 `result.localScreenshot` 返回），或显式传 `/tmp/clouddive-<服务名>-<bot名>.jpg`，避免并发覆盖。
   - 交互式任务结束后默认保持云桌面在线（30 分钟无操作自动加密存档并销毁），仅在用户明确要求时调用 `clouddive down`。
   - 严禁打印、回显或提交任何平台 Token、存档密钥或大模型 API Key。
```

### 3）为单个 Bot 配置带 `--project` 与 `--profile` 的 stdio MCP Server（仅适用于支持 stdio MCP 的客户端）

> **说明**：适用于 **Orca、Claude Code、Codex、Cursor、WorkBuddy、T3 Code、OpenClaw** 等支持 stdio MCP 的客户端；**Cindy 当前 MCP 设置仅支持 HTTP/SSE（不支持 stdio）**，在 Cindy 中请直接使用 `clouddive` CLI + 全局 Skill，不要配置本节 stdio JSON。

**写法 A：命令行参数 `--project` + `--profile`（推荐）**

```json
{
  "mcpServers": {
    "clouddive": {
      "command": "clouddive",
      "args": ["mcp", "--project", "<服务名>", "--profile", "<bot名>"]
    }
  }
}
```

**写法 B：通过 `env` 注入 `CLOUDDIVE_PROJECT` 与 `CLOUDDIVE_PROFILE`**

```json
{
  "mcpServers": {
    "clouddive": {
      "command": "clouddive",
      "args": ["mcp"],
      "env": {
        "CLOUDDIVE_PROJECT": "<服务名>",
        "CLOUDDIVE_PROFILE": "<bot名>"
      }
    }
  }
}
```

> **零重启热生效**：`clouddive mcp` 在每次 `tools/call` 时会动态重新读取 `~/.config/clouddive/projects/<服务名>/config.env` 与顶层 `~/.config/clouddive/config.env` 中的 `CLOUDDIVE_BOT_MODE`、`CLOUDDIVE_AUTO_CREATE_REPO` 与 `CLOUDDIVE_SECRETS_FILE`。你在终端执行 `clouddive --project cindy profile mode isolated` 或 `clouddive --project orca profile mode shared` 后，无需重启 Orca / Cindy 或 Bot，下一次调用立即按新模式路由！如需强制单个 MCP 永远走隔离模式，也可写成 `"args": ["mcp", "--project", "<服务名>", "--profile", "<bot名>", "--mode", "isolated"]`。

### 4）多项目总览、分项目独立切换、自动建私有仓与全套管理命令

```bash
# 只读一键体检（校验配置、Token 只读验活、GitHub X-OAuth-Scopes、secrets.env 0600 权限、本机依赖及非阻塞可选 voice 状态，绝不打印密钥）
clouddive doctor
clouddive --project orca doctor --json

# 可选：实时语音副驾 3 步配置向导（4+1 服务商：qwen / glm / gemini / openai / custom，支持 --target local|cloud|both 与 --sync-github）
clouddive live setup

# 新手交互式 3 步初始化向导（选 CNB 国内免费 / GitHub Codespaces 海外免费 -> 直给 Token 链接或自动探测 gh + 只读验活 -> 生成密钥）
#   CNB Token 创建页：https://cnb.cool/profile/token
#     最小必勾权限：repo-basic-info:r, repo-code:rw, repo-release:rw, repo-cnb-trigger:rw, repo-cnb-detail:r, repo-cnb-history:r, account-engage:rw
#     自动建私仓加勾：group-resource:rw（可选：account-profile:r，仅旧接口回退需要）；使用范围选「全部资源」或「指定目标组织（Group）」
#     CNB 组织名 = https://cnb.cool/<这里>/clouddive 的第一段（不是用户名/昵称）
#   GitHub 授权：gh auth login -s codespace,repo（或 gh auth refresh -s codespace）
#     无 gh 预勾权限 PAT 链接：https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive
clouddive init
# 或非交互直接自动创建独立私有仓 + 开启新 Bot 自动建仓：
# clouddive init --backend cnb --owner <你的组织> --create-repo --auto-create --generate-keys
# clouddive init --backend github --create-repo --auto-create --generate-keys

# 一次查看 default 与 ~/.config/clouddive/projects/* 下所有项目、各自 botMode 与全部子 profile（严禁打印密钥）
clouddive project list
clouddive profile status --all --json

# 查看当前（或指定项目）的模式、自动建仓开关、密钥仓/共享密钥文件与子 profile
clouddive profile status
clouddive --project <服务名> profile status --json

# 分项目独立切换：例如让不同服务分别采用共用或独立隔离且互不干扰
clouddive --project orca profile mode shared
clouddive --project cindy profile mode isolated

# 顶层一键开启隔离 + 自动建仓 + CNB 共享通配符密钥（各项目未单独覆盖时自动向下继承 Token 与 shared-secrets.env）
clouddive profile mode isolated --auto-create --secrets-repo <你的组织>/secrets --secrets-file clouddive-bots.yml

# 为指定服务下的某个 Bot 提前自动建远端私有仓（自动推导 <owner>/clouddive-<服务名>-<bot名>，严禁写入公开仓；可选 --cpus / --resolution，默认沿用已有配置）
clouddive --project <服务名> profile init coder --create-repo
# GitHub Codespaces（100% 端到端全自动：建私有仓 + 写 .devcontainer + gh stdin 注入 Codespaces Secrets）：
# clouddive --project <服务名> profile init coder --backend github --create-repo

# 随时可用 --no-secrets-file 退回按 Bot 独立密钥，或 --no-auto-create 关闭自动建仓（支持按项目独立设置）
# clouddive --project cindy profile mode isolated --no-secrets-file
# clouddive --project cindy profile mode isolated --no-auto-create

# 单次命令临时覆盖模式（不改动配置）
clouddive --project cindy --mode shared --profile coder status --json

# 仅删除本机某个项目下的 profile 目录（不动其他项目，也不动远端仓库和加密存档）
clouddive --project cindy profile delete coder
```

**CNB 与 GitHub 自动建私有仓差异 & 硬安全红线**：
1. **默认 `isolated`、重名自动规避与公开仓硬拒绝（`SECURITY REFUSAL`）**：`DEFAULT_BOT_MODE` 默认为 `isolated`（每个 Bot 独立私有仓；已有 `CLOUDDIVE_BOT_MODE=shared` 配置保持兼容），`CLOUDDIVE_AUTO_CREATE_REPO` 默认为 `false`（通过 `init --auto-create` 或 `profile mode isolated --auto-create` 显式开启）。新建/首次自动推导仓名时，若远端（含公开仓/已有私有仓）或本机其他 `(project, profile)` 已占用同名仓，或建仓遇到 `409`/`422` 竞态，自动按 `-2`..`-9` 及 4 位随机 hex 规避；已绑定当前 `(project, profile)` 的私有仓幂等复用。若**显式指定 `--repo`** 为非私有仓（含公开 Fork），立即 `SECURITY REFUSAL` 拒绝，绝不自动改名掩盖意图；CNB 缺 `group-resource:rw` 返回 `403` 时给出补权限链接并停止；
2. **GitHub Codespaces 全自动**：自动建私有仓（个人走 `POST /user/repos`，组织走 `POST /orgs/<owner>/repos`）+ 幂等写 `.devcontainer/devcontainer.json` + 通过 `gh secret set ... --app codespaces` 经 stdin 管道注入密钥；在 `--auto-create` 下若 `secretsSynced: true`，首次 `clouddive up` 直接完成开机；若 `gh` 不可用则优雅降级为 `secretsSynced: false` 并保留手动提示；
3. **CNB 共享通配符密钥模式（100% 零网页全自动）vs 按 Bot 独立密钥模式**：
   - **通配符共享密钥模式（`--secrets-file` / `CLOUDDIVE_SECRETS_FILE`）**：在 `<org>/secrets/-/blob/main/clouddive-bots.yml` 一次性配置 `allow_slugs: ["<org>/clouddive-*"]`（注意短横线 `-` 天然排除 `<org>/clouddive` 公开仓，同时通配所有 `<org>/clouddive-<服务名>-<bot名>` 私有仓）+ 本机 `~/.config/clouddive/shared-secrets.env`（`0600`）后，执行 `clouddive profile mode isolated --auto-create --secrets-file clouddive-bots.yml`；新项目/新 Bot 自动向下继承顶层 Token 与 `shared-secrets.env`，首次 `clouddive up`（CLI/MCP）自动建私有仓并**零点击无缝开机**！
   - **按 Bot 独立密钥模式（未设置 `CLOUDDIVE_SECRETS_FILE`）**：自动建私有仓 + 通过用完即删的 `0700` `GIT_ASKPASS` 幂等推送 `.cnb.yml`（指向 `https://cnb.cool/<secrets-repo>/-/blob/main/clouddive-[<project>-]<slug>.yml`），返回 `needsSecretsPaste: true`、`secretsFileUrl` 与 3 行 YAML，粘贴后执行 `clouddive [--project <服务名>] up --profile <bot>` 即可开机；
4. **路由优先级、并发防冲突与向后兼容**：显式 `CLOUDDIVE_CONFIG_DIR` 始终最高优先（100% 向后兼容）；未传 `--project` 时行为与原有 `~/.config/clouddive/`、`~/.config/clouddive/profiles/<name>/` 100% 一致；`clouddive status --json`、`clouddive up --json`、`clouddive profile status --json` 与 MCP `clouddive_status` 均附带 `"project"`、`"profile"`、`"identity"` 与 `"botMode"`；本机 `clouddive live` 端口占用自动避让 `18868..18920`，截图省略 `--out` 自动写唯一临时路径，彻底消除多 Bot 并发冲突。
