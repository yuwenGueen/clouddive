---
name: clouddive
description: 通过 `clouddive` CLI 或 `clouddive mcp`（18 工具 stdio MCP Server，含极速免浏览器 `clouddive_web_search` 与多步 `browser batch` 零往返连跑；注：若在 Cindy 中已安装 `clouddive` 原生插件，优先直接调用 `ghost_call(ghost_id="clouddive")` 插件工具，跳过本 CLI Skill；仅未装插件时在 Cindy 中使用 `clouddive` CLI）操控支持 CNB、GitHub Codespaces 与单机 Docker 三后端（`--backend cnb|github|docker`）的开源按需云桌面 CloudDive：支持秒级预检 Fast-path（`command -v clouddive && clouddive doctor --json`）、新手 3 步交互向导 `clouddive init`、CNB 网页自定义按钮与 4 分组临时调参（公开体验支持留空自动生成 32 位强口令 + 首访 0 点击一次性 `POST /viewer/demo-claim` 自动进桌面并立即上锁；`GET /` 深色口令解锁页 + `POST /viewer/login` 防爆破限流 + `clouddive profile sync-triggers [--dry-run]` 为已有私有 CNB 仓一键无损补齐按钮）、大屏并排分屏停靠模式（`>=1024px` 默认左屏右聊 `dock-right`，支持 `left|right|overlay` 切换、`localStorage` 记忆与 `ResizeObserver` 零偏差坐标映射）、拟人三次缓动滑行光标 + 随行微标签 + 柔蓝点击光晕 + 克制自动标注策略、内置 AI 对话底部实时计时运行胶囊与配置/日志排查 `clouddive chat setup` / `chat status` / `chat logs`（Viewer 独立「AI 对话」Tab + 9 供应商含 CNB 内置免费 AI + 标准 `OPENAI_BASE_URL` 兼容 + 带实时搜索的 `/v1/models` 快捷模型下拉选择器 + 文字与步骤交错流式排版 + 紧凑单行步骤徽章 + 15s SSE 心跳与断流自动同步 + 多步 ReAct 全工具循环默认每轮上限 40 步与 `tool_progress` 实时连跑进度 + 强校验私有仓实时持久化与免重启热推）、浏览器多步连跑与增强原语（`browser batch` 最多 40 步本地连跑、Hover 显现型行内按钮自动悬停点击 `clickStrategy: "hover_reveal"`、无模态占位符浮层快速聚焦 `focusStrategy`、结构化弹窗/非弹窗遮挡诊断 `errorCategory`/`modalKind`、条件等待 `wait --state visible|hidden` / `--url-wait`、防死锁 JS 原生弹窗捕获与 `browser dialog`、复用登录态页内 `browser fetch`、视口优先 `snapshot --scope viewport` 与跨 `iframe` 无障碍 `role`+`name` 定位）、人工接管/空闲自动 `browser.detach`（`CLOUDDIVE_CDP_IDLE_DETACH_MS`）、Chrome 陈旧锁清理与 SOCKS5 DNS 隔离、PulseAudio 虚拟音频自愈重启 + 服务端有声探测 `audioPlaying` + 窄屏顶栏/设置抽屉同步声音开关 + 悬浮有声轻提示与 `localStorage` 首次手势自动开声 + 现代居中浮空 Dock、两层智能自动接管与 60s 空闲自动交还控制权（不抢外部 `handoff` 等待，执行中途点击仍毫秒 `409/125` 急停）、崩溃浏览器标签页自愈、语音副驾 3 步配置向导 `clouddive live setup` 与含非阻塞 `voice` 项的只读体检 `clouddive doctor [--json]`、按需唤醒与加密持久化 Linux 桌面（openbox + tint2 + xfce4-terminal + pcmanfm + mousepad + fcitx5 中文输入法 + 有头 Chrome + 声明式软件持久化 `clouddive install`）、多服务/多 Bot 二级命名空间隔离与私有仓自动创建（`--project <app>` / `CLOUDDIVE_PROJECT` + `--profile <name>` / `CLOUDDIVE_PROFILE` + `clouddive project list` + `clouddive [--project <app>] profile mode shared|isolated [--auto-create] [--secrets-file clouddive-bots.yml]`）、防转包直执与一步到位开机、本机并发零冲突（`live` 端口自动避让 `18868..18920` + 唯一默认截图路径）、一步极速登录交接（`clouddive handoff` / `clouddive_handoff`）、20fps H.264/4:4:4 清晰静止帧流、Skydive SVG 桌面标注（`overlay`）、零摩擦接管与毫秒唤醒（`control wait`）、Orca 内嵌分屏 / 独立小窗直出（`viewer --orca-tab` / `--window`），以及电脑/手机 Viewer 内置 🎙️ 多厂商实时语音副驾驶（Qwen-Omni / GLM-Realtime / Gemini 4 Live / OpenAI Realtime / Custom）与自动继承配置的本机 `clouddive live`、以及产品反馈 `clouddive feedback`。
---

# CloudDive — 支持 CNB + GitHub Codespaces + 单机 Docker 三后端的开源云端 Skydive 与持久化 Linux 桌面

CloudDive 同一份纯净公开基础镜像（CNB Docker / GHCR）同时支持 **CNB（`cnb.cool`，`--backend cnb`，默认）**、**GitHub Codespaces（`--backend github`）** 与 **单机自建 Docker（`--backend docker`）** 三大后端：CNB/GitHub 从你自己的私有仓库 Release（`state-store`）自动解密恢复状态，单机 Docker 直接挂本地 `/workspace` 卷实时持久化并支持 `CLOUDDIVE_PROFILE=lite` 低配预设与 `CLOUDDIVE_DESKTOP_SLEEP_MS` 闲置桌面休眠秒唤醒；统一通过单端口鉴权网关（`:18866`）提供 WebCodecs H.264 + 4:4:4 高清静止补帧、Skydive 屏幕标注、内置 🎙️ 多厂商实时语音+视觉副驾驶（电脑与 iPhone 同一链接直开）与零摩擦接管能力。

原生兼容 **Orca、Cindy、Claude Code、Codex、Cursor、WorkBuddy、T3 Code、OpenClaw**（支持 `clouddive` CLI；在支持 stdio MCP 的客户端也支持 `clouddive mcp` 18 个标准 JSON-RPC 2.0 stdio MCP 工具）。

## 极速接入、防转包与一步开机硬性规范（必读）

为避免重复安装、多轮传话或拆步开机白白浪费数分钟，所有 Agent 必须严格遵守以下 4 条快速执行规范：

1. **秒级预检 Fast-path 与本地 Fork 优先**：收到接入或使用请求时，先运行 `command -v clouddive && clouddive doctor --json`（并检查 `~/.agents/skills/clouddive/SKILL.md`）。若 CLI、全局 Skill 与主配置已就绪（`ok: true`），**立刻跳过克隆仓库、软链、覆盖 Skill 与重装 Orca 插件**，直接进入业务操作。仅在缺失需要安装时：若当前工作目录已是 `clouddive` 仓库（存在 `cli/clouddive` 与 `skills/clouddive/SKILL.md`），直接从当前目录软链安装，不要再去 clone 上游仓库；否则若用户提供了 `REPO_URL`（如 `https://github.com/<your-username>/clouddive` 或 `https://cnb.cool/<your-org>/clouddive`）则克隆该地址，未提供时才克隆官方公开仓。
   - 从可信的本地仓库执行 `sh install.sh --dry-run` 和 `sh install.sh`，也可以使用 README 中的官方一行安装命令。可选 `--mirror cnb|github` 与 `--dir`，对应 `CLOUDDIVE_MIRROR`、`CLOUDDIVE_INSTALL_DIR`。检查 `~/.local/bin` 在 PATH 中，并确认全局 Skill 已安装。
   - 运行 `clouddive setup --dry-run --json`，按当前客户端执行 `clouddive setup --client cindy|codex|cursor|claude-code|orca`（只选一项）。仅在用户要求配置所有已发现客户端时用 `--client auto`。配置冲突会标记 `review`，保留已有条目。显式选 Orca 会批准安装可信插件，先确认用户已同意。已初始化则执行 `clouddive doctor`，否则继续 `clouddive init`。
2. **客户端能力区分（Cindy 已装插件直接走插件，未装插件走 CLI）**：
   - **Cindy（已安装 `clouddive` 原生插件时）**：**严禁再读取本 CLI Skill 或通过终端跑 `clouddive` CLI**，直接一步调用 `ghost_call(ghost_id="clouddive", tool="clouddive_up" / "clouddive_browser" / "clouddive_handoff" / "clouddive_manage", ...)`，避免凭证冲突或白耗 15~20 秒；
   - **Cindy（未安装插件时）**：Cindy 当前 MCP 设置仅支持 **HTTP/SSE（不支持 stdio）**，直接使用 `clouddive` CLI + 全局 Skill，**严禁尝试登记 stdio MCP**；
   - **Orca / Claude Code / Codex / Cursor** 等支持 stdio MCP 的客户端：可配置 `clouddive mcp`（Orca 同步校验 `plugins/orca-clouddive`）。
3. **防转包规则**：日常 `clouddive` 开关机、状态检查、开 Viewer、操控浏览器/桌面、执行命令与人工交接（`up` / `viewer` / `status` / `doctor` / `browser` / `desktop` / `exec` / `handoff` / `down`）属于轻量交互，**必须在当前对话直接执行，严禁走 `hand-off` / 子任务 / 子 Agent 转包**。
4. **一步到位开机规则**：当 `clouddive [--project <服务名>] --profile <bot名> profile status --json` 显示 `botMode="isolated"` 且 `autoCreateRepo=true`（GitHub `gh` 或 CNB 自动同步）时，**直接一步运行 `clouddive --project <服务名> --profile <bot名> up --json`**（自动创建私有仓并拉起，约 45 秒），**严禁先跑 `profile init` 停下来等第二轮**；开机后立刻弹 Viewer（Orca 用 `viewer --orca-tab --split right` / `handoff --open orca-tab`，Cindy 及其他客户端用 `viewer --window` / `handoff --open window`）并在回复中给出可点击的 `viewerUrl`。

## Agent 执行边界与可视化操作规范（必读）

为确保需登录站点与用户可见任务始终在前台可视浏览器中规范执行、避免隐蔽后台请求影响会话稳定性或导致用户盯着静止画面不知进度，所有客户端（CLI / MCP / 内置 AI 对话）必须严格遵守以下执行边界：

1. **严禁绕过可见浏览器抓包**：凡涉及需登录账号、社交/电商/内容站点（如小红书、微博、B站、知乎、淘宝、X 等），或用户要求在桌面查看/操作的任务，**严禁**使用 `exec` 执行 `curl` / `python requests` / RSS XML 或调用 `browser fetch` 绕过可见 Chrome 直接请求接口（容易中断站点会话且用户看不到桌面操作画面）。
2. **可视桌面优先**：只要用户要求「帮我搜 / 点开 / 浏览 / 操作 / 接管」，优先在前台可见 Chrome（`browser`）或真实桌面键鼠（`desktop`）完成，让用户实时看到每一步操作与光标轨迹。
3. **遇到 `HUMAN_CONTROL_ACTIVE`（`409/125`）严禁偷跑旁路**：绝不可因为桌面已被用户接管就转去后台运行 `exec curl` / `python requests` / RSS / `web_search` 偷跑数据，必须立即停止并等待用户点击 `Return to Agent` 或给出明确口令交还后再继续操作桌面。
4. **明确 `web_search` 适用边界**：`clouddive search` / `clouddive_web_search` **仅用于纯公开技术资料、安装命令、CLI 文档、报错排查等无登录态快速检索，且用户未要求看桌面时**；一旦结果质量差、需要翻页登录或需要交互验证，立即切换到前台可见 Chrome，遇到登录/扫码/验证码走 `clouddive handoff`。
5. **服务端硬执行策略（`CLOUDDIVE_AGENT_POLICY`）与拟人节奏（`CLOUDDIVE_HUMAN_PACING`）**：
   - `standard`（默认）：全功能开放，按上述规范执行；
   - `visual-browser`（推荐可视浏览模式）：服务端硬拦截 `POST /web-search` 与 `browser(action="fetch")` 返回 `403 AGENT_POLICY_BLOCKED`，并默认开启 `CLOUDDIVE_HUMAN_PACING`（操作前自动加入温和的 80–260ms 拟人停顿与平滑光标反馈）；
   - `strict-gui`（最严纯键鼠模式）：进一步拦截 CDP DOM 写入类操作（如 `click`/`fill`/`type`/`evaluate`/`batch`），仅放行只读观察（`snapshot`/`read`/`url`/`title`/`tabs`/`screenshot`）与 `/desktop` 真实 X11 键鼠。遇到 `403 AGENT_POLICY_BLOCKED` 时直接切至可见桌面操作，禁止走旁路绕过。

## 极速登录交接硬性规范（必读）

凡是需要用户**登录网站、扫码、输短信验证码或过图形验证码**的场景：
- **严禁**拆成 4~5 轮碎步操作（`browser open` → 截图 → 读图 → `status` / `orca tab list` → `overlay` → `control user` → `control wait`）。交给人工登录前反复截大图拖慢高推理模型数分钟，纯属无效开销。
- **必须一步调用复合命令 `clouddive handoff`（或 MCP 工具 `clouddive_handoff`）**：
  ```bash
  # 在 Orca 中（自动开机、开目标网址、推送指引条、复用已有 Orca 标签页或右分屏打开、移交控制权、底部弹出醒目绿色 Return 悬浮条、阻塞等待并自动清理浮层）：
  clouddive handoff --url "https://example.com/login" --message "请完成扫码/账号登录，完成后点击画面底部绿色按钮交还控制权" --open orca-tab --json

  # 在 Cindy 及其他非 Orca 客户端中（弹出无地址栏独立小窗，并务必把返回的 viewerUrl 链接发给用户）：
  clouddive handoff --url "https://example.com/login" --message "请完成登录，完成后点底部按钮交还" --open window --json
  ```

## 前置条件与多服务（`--project`）/ 多 Bot 共用与隔离开关

### 零基础首次引导规范（必读）

当任意 Agent 首次使用前发现本机尚未配置 `clouddive`（或运行只读体检 `clouddive doctor --json` 报告 `ok: false` / 缺失 `CLOUDDIVE_REPO` / 缺失平台 Token / GitHub 缺少 `codespace` 权限）时，**严禁替用户盲选平台**，必须按以下步骤清晰引导用户一步不卡顿完成初始化：

1. **确认后端（若用户消息/提示词已明确指定后端则直接执行对应分支，未指定时再主动询问）**：
   - **方案 1 · CNB（国内免费直连，推荐国内日常主力）**：~35 秒极速冷启，直连国内网站与飞书/企微生态（新建私有仓默认 4 核，已有仓沿用 `.cnb.yml`）。
   - **方案 2 · GitHub Codespaces（海外免费 60 小时/月，默认 2 核 `basicLinux32gb`）**：原生海外节点，适合海外站点与 GitHub 生态。
   - **方案 3 · 单机 Docker 独立部署（自有 VPS / 本地 Linux / macOS，`--backend docker`）**：在宿主机运行 `./docker/deploy.sh up [--mirror cnb] [--name <name>] [--profile lite|standard] [--resolution <WxH>] [--fps auto|20|30|60] [--quality sd|hd|ultra] [--policy standard|visual-browser|strict-gui] [--bitrate <kbps>] [--config-file <path>]`（默认绑定 `127.0.0.1:18866`、`/workspace` 卷本地持久化、无参自动按 4 档机型 `micro`/`lite`/`standard`/`performance` 适配分辨率/帧率/码率与 Chrome 渲染进程数、支持只读挂载 `/etc/clouddive/config.env` 声明式配置且显式 `-e` 永远优先、默认 `30m` 闲置休眠秒唤醒；远程访问配合 `docker/Caddyfile.example` 启 HTTPS 反代），本机用 `clouddive init --backend docker --docker-url <url> --api-token <token>` 接入（远程非回环 `http://` 默认拒绝，需 `https://` 或显式 `--allow-insecure-http`）。支持零停机热轮换口令：`docker exec clouddive clouddive-rotate-token`、`./docker/deploy.sh rotate-token` 或 `clouddive rotate-token`（旧 Token / 旧 Ticket / 旧 Cookie 毫秒作废、不断开 Chrome 页面，且带重启防回滚保护）。`clouddive up` 自动唤醒休眠桌面，`clouddive down` 触发 `POST /desktop/sleep` 休眠释放内存而不杀容器，`clouddive save`/`archives` 提示本地卷已实时落盘。
2. **给出所选平台的一键创建 Token 直达链接与必勾权限清单**：
   - **若用户选 CNB**：
     - Token 创建直达链接：`https://cnb.cool/profile/token`（暂不支持 URL 参数预勾选）
     - 最小必勾权限：`repo-basic-info:r`（读仓库与私有性校验）、`repo-code:rw`（读写 `.cnb.yml`）、`repo-release:rw`（加密存档 Release 读写）、`repo-cnb-trigger:rw`（启停云桌面与构建状态/日志）、`repo-cnb-detail:r`（获取访问地址）、`repo-cnb-history:r`（查构建历史）、`account-engage:rw`（列出/停删云桌面与探测顶层组织）
     - **自动建私有仓（推荐 `--create-repo` / `--auto-create`）务必额外勾选**：`group-resource:rw`
     - 可选：`account-profile:r`（仅旧接口回退 `GET /user` 时需要；`GET /user/token/introspect` 为零 scope）
     - **使用范围**：选择**「全部资源」或「指定目标组织（Group）」**（勿选 `none` 仅公开资源或单个仓库）
     - CNB 组织名 = `https://cnb.cool/<这里>/clouddive` 的第一段（不是用户名/昵称）。
     - 拿到 Token 后，优先引导自动创建独立私有运行仓：`clouddive init --backend cnb --owner <你的组织> --create-repo --auto-create --generate-keys`（`--owner` 支持直接粘贴 `https://cnb.cool/<你的组织>` 链接，省略时按配置/Fork/Token 资源范围/顶层组织列表自动探测；新配置默认启用 `--secrets-file clouddive-bots.yml`；也可通过 `--repo <你的组织>/<已有私有仓>` 绑定已有私有仓，或运行交互式 3 步向导 `clouddive init` 并在仓库提示直接回车自动探测建仓）。
   - **若用户选 GitHub Codespaces**：
     - 方式 A（已装 `gh` CLI，推荐）：引导运行 `gh auth login -s codespace,repo`（已登录过则运行 `gh auth refresh -s codespace` 补充 `codespace` scope）；
     - 方式 B（未装 `gh` CLI，一键预勾权限 PAT 直达链接）：`https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive`（确保包含 `repo` 与 `codespace`）；
     - 拿到后优先引导自动创建独立私有运行仓：`clouddive init --backend github --create-repo --auto-create --generate-keys`（支持 `--bot <name>` 命名；有 `gh` 时自动同步 Codespaces Secrets；也可省略 `--auto-create` 仅手动逐个建仓，或传 `--repo <你的用户名>/<已有私有仓>`）。**注意：GitHub 公开 Fork 无法直接转私有，切勿传公开 Fork 仓给 `--repo`。**
   - 平台 Token 仅由用户在本机向导或凭据管理器输入，不要要求贴到对话中。CNB 仅缺 `group-resource:rw` 时，可粘贴已有私有运行仓链接或 slug，并通过 `--secrets-repo` 指定已有私有密钥仓。
   - CNB 默认自动创建或校验私有密钥仓，认证元数据必须为 Private，匿名访问必须返回 401、403 或 404。同步到 `main` 时保留已有厂商 Key，合并 `allow_slugs` 和两项桌面密钥。成功返回 `secretsSynced: true`、`needsSecretsPaste: false`，直接继续。遇到 `SECURITY REFUSAL` 禁止向该地址写入或粘贴。其他失败查看 `secretsSyncNote`，仅确认仓库私有后才能指导用户在本机终端按 `secretsFileUrl` 合并 `secretsSnippet`。不可把含密钥的 JSON 或 YAML 发到聊天、日志或公开仓库。已有仓库检查 `.cnb.yml` 的 `imports`。兼容手动模式用 `CLOUDDIVE_CNB_AUTO_SYNC=0`。
   - 配置 Viewer 时百炼、智谱、OpenAI 或 Gemini 的同一把 Key 可用于 AI 对话和实时语音，前提是账号拥有相应模型的访问权限。
3. **体检核验与 Fork 镜像提示**：
   - 初始化完成后立即运行只读体检 `clouddive doctor --json`（支持 `--project` / `--profile` / `--mode`）确认配置、Token 只读验活、GitHub `codespace`/`repo` scope、`CLOUDDIVE_API_TOKEN`、`secrets.env` 的 `0600` 权限、动态镜像推导及本机依赖全部就绪；若从非上游 GitHub Fork 安装且 `doctor` 返回非阻塞 `image` 提示，告知用户到 Fork 仓库的 **Actions** 页启用 workflow 并触发一次 `Build & Publish CloudDive Image (GHCR)`、确认 GHCR Package 可被新建私有运行仓拉取，或用 `--image ghcr.io/yuwengueen/clouddive:latest` / `CLOUDDIVE_IMAGE` 暂用官方镜像（CNB Fork 则等待 CI 完成或用 `--image` / `CLOUDDIVE_IMAGE` 覆盖）。
   - 如用户想关闭自动建仓或切回共用一台桌面，可运行 `clouddive profile mode isolated --no-auto-create` 或 `clouddive profile mode shared`；CNB 通配符共享密钥可运行 `clouddive profile mode isolated --auto-create --secrets-repo <org>/secrets --secrets-file clouddive-bots.yml`。

### 环境与多服务（`--project`）/ 多 Bot 隔离配置

- `clouddive` 已在 `PATH` 中（例如 `~/.local/bin/clouddive`）。
- 本机默认配置存在于 `~/.config/clouddive/config.env`（`CLOUDDIVE_BACKEND=cnb|github`、`CLOUDDIVE_REPO=<组织或用户名>/<私有仓>`、`CLOUDDIVE_BOT_MODE=shared|isolated`）与 `~/.config/clouddive/secrets.env`（`0600` 权限，含 `CNB_TOKEN` 或 `GITHUB_TOKEN` 与 `CLOUDDIVE_API_TOKEN`）。
- 随时可用 `clouddive doctor [--json]`（只读，绝不输出任何密钥明文）检查配置、Token 有效性、GitHub `X-OAuth-Scopes`、`secrets.env` 权限与本机依赖。
- 若尚未初始化（也可直接运行 `clouddive init` 进入交互式 3 步向导，或在非交互场景指定参数；支持 `--create-repo`、`--bot`/`--name`、`--owner`、`--image`、`--cpus`、`--resolution`、`--auto-create`、`--secrets-repo`、`--secrets-file`）：
  - CNB 后端：先到 `https://cnb.cool/profile/token` 创建 Token（使用范围选「全部资源」或「指定目标组织（Group）」；最小必勾 `repo-basic-info:r`、`repo-code:rw`、`repo-release:rw`、`repo-cnb-trigger:rw`、`repo-cnb-detail:r`、`repo-cnb-history:r`、`account-engage:rw`，自动建仓加勾 `group-resource:rw`），再执行 `clouddive init --backend cnb --owner <你的组织> --create-repo --auto-create --generate-keys`（CNB 组织名 = `https://cnb.cool/<这里>/clouddive` 的第一段，不是用户名/昵称；或 `--repo <你的组织>/<已有私有仓>`）
  - GitHub Codespaces 后端：先执行 `gh auth login -s codespace,repo`（或 `gh auth refresh -s codespace`，无 `gh` 时使用预勾权限链接 `https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive`），再执行 `clouddive init --backend github --create-repo --auto-create --generate-keys`（或 `--repo <你的用户名>/<已有私有仓>`；默认 `basicLinux32gb` 2 核吃满免费 60 小时/月，支持 `clouddive up --machine ... --location ...`）。
- **多服务（`--project`）+ 多 Bot（`--profile`）二级隔离与自动建私有仓**：
  - 全局参数 `--project <服务名>`（对应环境变量 `CLOUDDIVE_PROJECT`，如 `orca`、`cindy`、`codex`）与 `--profile <bot名>` / `--mode <shared|isolated>`（对应 `CLOUDDIVE_PROFILE` / `CLOUDDIVE_BOT_MODE`，同样支持 `clouddive mcp --project <服务名> --profile <bot名>` 且零重启热生效）。
  - **目录层级与向下继承**：未指定 `--project` 时 100% 沿用 `~/.config/clouddive/` 及 `~/.config/clouddive/profiles/<bot>/`；指定非默认 `--project <服务名>` 时使用 `~/.config/clouddive/projects/<服务名>/`（独立保存本项目的 `config.env` 与 `profiles/<bot>/`）。本项目未显式覆盖 `CLOUDDIVE_BOT_MODE`、`CLOUDDIVE_AUTO_CREATE_REPO`、`CLOUDDIVE_SECRETS_REPO`、`CLOUDDIVE_SECRETS_FILE`、`CLOUDDIVE_BACKEND`、`<owner>`、平台 Token 或 `shared-secrets.env` 时，自动向下继承顶层 `~/.config/clouddive/`，实现零重复配置且分项目互不干扰（修改 Cindy 绝不影响 Orca）。
  - **唯一自动仓名推导与重名自动规避**：未指定 `--project` 推导 `<owner>/clouddive-<bot>`（`init` 未指定 `--bot` 兜底 `<owner>/clouddive-default`）；指定 `--project` 推导 `<owner>/clouddive-<服务名>-<bot>`（若 `profile` 为空/`default` 则 `<owner>/clouddive-<服务名>`），全部匹配 CNB `allow_slugs: ["<org>/clouddive-*"]` 通配符。Bot 名会规范化为小写 `[a-z0-9-]`（空值兜底 `bot` 并限制长度）。新建/首次自动推导场景若远端（含公开仓/已有私有仓）或本机其他 `(project, profile)` 已占用，或建仓遇到 `409`/`422` 竞态，自动追加 `-2`..`-9` 或 4 位随机 hex 规避（JSON 返回 `requestedRepo` 与 `renamedDueToCollision: true`）；当前 `(project, profile)` 已绑定的私有仓幂等复用。
  - **动态镜像推导**：默认镜像按 `--image` > `CLOUDDIVE_IMAGE` > 当前仓库 `git remote origin`（`github.com/<owner>/<repo>` → `ghcr.io/<owner>/<repo>:latest`，`cnb.cool/<slug>` → `docker.cnb.cool/<slug>:latest`，全小写，支持 HTTPS/SSH/`ssh://` 及 CNB 多级子组）> 官方默认镜像解析；使用非上游 Fork 镜像时 `init` / `profile init` / `doctor` 输出非阻塞提示。
  - 路由优先级：显式 `CLOUDDIVE_CONFIG_DIR` 始终优先（100% 向后兼容）> 有效模式（`--mode` > `CLOUDDIVE_BOT_MODE` > `<project_home>/config.env` > 顶层 `config.env` > **默认 `isolated`**）。
  - **`isolated` 模式（默认，各 Bot 各用各的）**：带 `--profile <bot>` 的 Bot 路由到 `<project_home>/profiles/<bot>/`（未传 `--profile` 的 `default` 主配置继续正常路由）；**`CLOUDDIVE_AUTO_CREATE_REPO` 默认为 `false`**，未开启且该 profile 未初始化时直接报错并拒绝静默串台到默认云主机，请引导用户运行 `clouddive [--project <服务名>] profile init <bot> --create-repo`、通过 `init --auto-create` / `profile mode isolated --auto-create` 开启自动建仓，或显式切到 `shared`。
  - **`shared` 模式（显式开关，向下兼容）**：执行 `clouddive [--project <服务名>] profile mode shared` 或已有 `CLOUDDIVE_BOT_MODE=shared` 时，该项目下所有 Bot 路由到 `<project_home>/`（未单独给项目 `init` 专属仓时自动继承顶层默认桌面）。
  - **自动建私有仓（`--create-repo` / `CLOUDDIVE_AUTO_CREATE_REPO=true`）与 CNB 通配符共享密钥**：
    - **显式 `--repo` 硬安全红线**：若显式传入非私有仓（CNB `visibility_level != Private` 或 GitHub `private !== true`，含公开 Fork），绝不自动改名，立即 `SECURITY REFUSAL` 拒写；CNB `403` 缺 `group-resource:rw` 时给出补权限链接并停止，不静默回退公开仓或默认仓。
    - **GitHub 后端（100% 全自动）**：自动建私有仓 + 幂等写 `.devcontainer/devcontainer.json` + 若 `gh` 可用则经 stdin 自动注入 Codespaces Secrets（`secretsSynced: true`）。
    - **CNB 默认共享密钥**：新安装自动同步至 `<org>/secrets` 的 `clouddive-bots.yml`，本机保存在 `shared-secrets.env`（0600）。`allow_slugs: ["<org>/clouddive-*"]` 允许所有匹配仓读取，须信任这些仓。可用 `--secrets-file` 或 `CLOUDDIVE_SECRETS_FILE` 指定其他文件。
    - **CNB 按 Bot 独立密钥**：先执行 `clouddive profile mode isolated --no-secrets-file`。新 Bot 的独立文件通过临时 `GIT_ASKPASS` 自动同步。仅在同步失败或手动模式下按上述降级流程处理。
  - 常用命令：
    ```bash
    clouddive project list --json
    clouddive profile status --all --json
    clouddive --project cindy profile mode isolated
    clouddive --project orca profile mode shared
    clouddive profile mode isolated --auto-create [--secrets-repo <org>/secrets] [--secrets-file clouddive-bots.yml]
    clouddive [--project <服务名>] profile init <bot> --create-repo [--image <url>] [--cpus <N>] [--resolution <WxH|auto|default>] [--secrets-repo <org>/secrets] [--secrets-file clouddive-bots.yml]
    clouddive [--project <服务名>] [--profile <bot>] profile sync-triggers [--dry-run] [--json]
    clouddive [--project <服务名>] profile delete <bot>
    ```
  - **CNB 网页按钮与已有私有仓同步**：新建 CNB 私有仓会在单次提交中同步带齐 `.cnb.yml`（含 `imports: &clouddive_imports` 锚点及预览/完整触发流水线，严禁开启 `CLOUDDIVE_DEMO_AUTO_CLAIM`）、`.cnb/web_trigger.yml`（4 分组临时调参，复用私有 Secret 绝不放口令框）与 `.cnb/api_trigger.yml`；对已有私有 CNB 仓可运行 `clouddive [--project <服务名>] [--profile <bot>] profile sync-triggers [--dry-run] [--json]`（强校验 `visibility === "private"`，无损保留原有配置）。CNB `onlyPreview: true` 预览页直开 `GET /` 提供深色口令解锁页（`POST /viewer/login` 防爆破限流并签发 `Path=/` `HttpOnly` Cookie，Bearer-only 接口不受影响）；仅公开主仓临时体验按钮支持 `CLOUDDIVE_API_TOKEN` 留空时在内存中自动生成 32 位随机强口令并首访经 `POST /viewer/demo-claim` 0 点击一次性解锁后立即上锁（`GET`/`HEAD` 健康探针不消耗名额）。
  - `clouddive profile status --json`、`clouddive status --json`、`clouddive up --json` 与 MCP `clouddive_status` 均返回 `"project"`、`"profile"`、`"identity"`（如 `"cindy/ops"` 或 `"default"`）与 `"botMode"`（严禁输出任何密钥值）。

## 标准工作流

1. **按需唤醒（或自动复用）云端 Linux 桌面**：
   ```bash
   clouddive up --json
   ```
   - 务必检查 `status.restoreFailed`：若为 `true`，**禁止**执行 `save --force`，先提醒用户以保护远端已有加密快照。
   - `/workspace/.clouddive/packages.txt` 中的声明式软件包会在开机后后台异步补装，不阻塞就绪；可通过 `clouddive status --json`（`packages` 字段）或 `clouddive packages list` 查看进度。
   - **CPU 规格与桌面分辨率开关（`--cpus` / `--machine` / `--resolution`，跨后端通用）**：
     - **Agent 行为守则（必守）**：**默认严格沿用当前配置，绝不擅自帮用户升配、改分辨率或强重启正在运行的实例**；仅当用户明确要求高配（如 8 核 / 16 核）、高分辨率或重负载任务时，才在 `init` / `profile init` / `up`（或 MCP `clouddive_up`）传入 `--cpus` / `--machine` / `--resolution`。
     - **默认值与继承优先级**：未显式指定时，分辨率默认保持 **`1920×1080`**（原默认 `1280×800` 保留在预设中，随时可热切或通过 `--resolution 1280x800` / `--resolution auto` 切回）；CNB 沿用私有仓 `.cnb.yml` 已有 `cpus`（新建仓默认 `4`），GitHub 默认 2 核 `basicLinux32gb`。优先级：`CLI 参数 (--cpus / --machine / --resolution)` > `环境变量 (CLOUDDIVE_CPUS / CLOUDDIVE_GITHUB_MACHINE / CLOUDDIVE_RESOLUTION)` > `profile config.env` > `project config.env` > `顶层 config.env` > `后端默认`（`init` / `profile init` 显式传入时写入 `config.env`；`up` 仅在显式传入且确有变化时才会无损更新远端引导文件，未传时不触碰远端文件）。
     - **分辨率取值、热切与回退**：`--resolution` 支持 `default`（`1920x1080`）、`auto`（`<=2` 核用 `1280x800`，`>=4` 核用 `1920x1200`）、常见预设（`1280x800` / `1440x900` / `1600x900` / `1920x1080` / `1920x1200` / `2560x1440`）或 `640..3840 × 480..2160` 范围内的任意偶数 `WxH`。默认显示后端 `CLOUDDIVE_DISPLAY_BACKEND=auto` 优先启用 `Xtigervnc`（支持通过 Viewer 设置 / `#resBadge`、`POST /viewer/resolution` 或 Bearer `POST /resolution` 走 `xrandr` **无重启热切分辨率**，同步更新视频流编码器、H.264 Level、坐标映射与 Chrome 窗口）；当退回 `Xvfb` 时保持启动期生效并在热切请求返回 `501` + `restartRequired: true`。若通过 `clouddive up` 调整 CPU 或引导配置且实例已在运行，`up` **不会强重启**，而是返回 `restartRequired: true` 由用户决定是否重启。
     - **双后端差异与核时消耗提醒**：
       - **CNB**：`--cpus` 接受任意正整数（不写死枚举，常见 2/4/8/16/32/64），仅在值确有变化时通过临时 `0700` `GIT_ASKPASS` 无损局部替换 `.cnb.yml` 的 `runner.cpus`（`--resolution` 更新 `env.CLOUDDIVE_RESOLUTION`），保留全部注释与用户自定义字段；缺少锚点时直接报错绝不覆盖整文件。**核时消耗提醒**：`8c` = `4c` 的 **2×**、`16c` = `4c` 的 **4×**。
       - **GitHub Codespaces**：`--machine` 始终最高优先；仅传 `--cpus` 时优先查询 `GET /repos/{owner}/{repo}/codespaces/machines` 匹配 `cpus >= 目标` 的最接近可用 SKU（API 不可用时安全回退静态映射 `2→basicLinux32gb`、`4→standardLinux32gb`、`8→premiumLinux`、`16→largePremiumLinux`）；`--resolution` 仅在显式变更且非默认时无损 JSON 合并进 `.devcontainer/devcontainer.json` 的 `containerEnv.CLOUDDIVE_RESOLUTION`。**核时消耗提醒**：GitHub Free 每月 120 核小时（2c ≈ 60h、4c ≈ 30h、8c ≈ 15h、16c ≈ 7.5h）。

2. **直接展开实时云桌面画面（无需复制外链）**：
   - 在 **Orca** 内（直接在右侧分屏内嵌标签页展开）：
     ```bash
     clouddive viewer --orca-tab --split right --json
     ```
   - 弹出原生感无地址栏独立桌面窗口：
     ```bash
     clouddive viewer --window --json
     ```
   - 生成可发给手机 Safari 或浏览器打开的 30 分钟短效签权链接（打开或解锁后自动换发 12 小时 `HttpOnly` 会话 Cookie，可由 `CLOUDDIVE_VIEWER_SESSION_TTL_MS` 配置，运行期经 `POST /viewer/session/refresh` 自动滑动续期且不重置 `idleMs`；若会话过期返回 `401`，界面立即停重连并提示一键跳转 `/` 重新解锁）：
     ```bash
     clouddive viewer
     ```

3. **极速联网搜索、操作浏览器、完整 Linux 桌面 GUI、实时标注与持久化软件**：
   - **极速免浏览器联网搜索（查资料 / 安装命令 / 文档 / 报错优先）**：
     ```bash
     clouddive search "lark-cli install" --limit 6
     clouddive search "Python 3.14 release notes" --json
     ```
     - 网关 `POST /web-search` 按 `SEARXNG_URL` → `TAVILY_API_KEY` → 零配置国内直连 Bing（`cn.bing.com`）→ `www.bing.com` 自动降级，自动还原 Bing `ck/a` 目标 URL 并过滤广告；全渠道（CLI `clouddive search`、MCP `clouddive_web_search`、实时语音 `web_search`、REST）一致可用。
   - **浏览器（Playwright/CDP，页内内存引用表零 DOM 污染，网页交互任务优先）**：
     ```bash
     # 建议省略 --out（自动写入带 <project>-<bot>-browser-<ts>-<rand> 唯一前缀的临时文件并在 result.localScreenshot 返回），
     # 或显式指定唯一前缀路径，避免多 Bot 并发互相覆盖：
     clouddive browser open "https://example.com" --screenshot --out /tmp/clouddive-<project>-<bot>-page.jpg
     clouddive browser snapshot --scope viewport   # 复杂长页仅采当前视口元素降噪省 Token（默认 full_page）
     clouddive browser snapshot --scope subtree --root '@12'  # 已观察到的弹窗或 iframe
     clouddive browser click --target 'text="查看详情"' --follow-popup --label "查看订单详情"
     clouddive browser type "上海" --target '@21' --clear --submit
     clouddive browser wait --condition 'document.readyState === "complete"'
     clouddive browser upload --target '@9' --files /workspace/report.pdf /tmp/notes.txt
     clouddive browser click --ref 5 --intent "打开登录入口"
     clouddive browser click --role button --name "登录" --exact
     clouddive browser fill "hello world" --ref 8 --submit
     clouddive browser type "hello world" --ref 8 --submit
     clouddive browser wait --state hidden --selector ".loading" --url-wait "/dashboard" --timeout-seconds 15
     clouddive browser dialog --accept --prompt-text "确认备注"   # 或 --dismiss 处理 JS alert/confirm/prompt
     clouddive browser fetch "/api/me" --method GET --timeout-ms 10000   # 复用当前页面登录态读取同源 JSON/文本
     clouddive browser tabs
     clouddive browser switch_tab 0
     clouddive browser eval "document.title"
     # 多步确定性网页操作优先用 batch 一次连跑（最多 40 步，支持串联 dialog/fetch/条件 wait，每步实时光标反馈且支持 409/125 秒级急停）：
     clouddive browser batch --steps '[{"action":"type","target":"@21","value":"上海","clear":true,"submit":true},{"action":"click","target":"@24","label":"查询可用车次"},{"action":"snapshot","scope":"viewport"}]'
     ```
     - **同页连跑**。优先用 `browser batch` 或 MCP `clouddive_browser(action="batch", steps=[...])` 合并填表、点击、条件等待和最后观察。最多 40 步，不嵌套。仅在中间结果决定后续分支时拆开。票务、城市选择与搜索建议等自动补全框用 `type(clear=true, submit=true)` 触发真实 keyup 和回车，核实选中项，别只用 `fill`。
     - **先观察再定位**。优先 `snapshot(scope='viewport')`，弹窗或 iframe 用 `snapshot(scope='subtree', root='@12')`，必要时用 `full_page`（别名 `full`）。用最新快照替换示例目标。`target` 支持 `@21`、`ref=21`、`text=部分`、`text="精确"`、`loc=role:button[name='查询']`、`loc=href:...`、`css=...`、`:has-text(...)`、`>> nth=N`，兼容原有 `ref/selector/role+name/text`。上传的 `files` 仅用容器内 `/workspace` 或 `/tmp` 下的文件，旧 `paths` 仍可用。
     - **等待、Hover 显现与遮挡纠错**。`wait` 只等已知元素出现或消失（`state='hidden'`）、已知 URL 变化或明确 JS `condition`（`wait` 最多 30 秒，`dialog` 最多 10 秒），严禁猜测选择器或 URL。`click`（含 `batch` 内 `click`）对列表/表格/卡片中默认 `opacity: 0` 或悬停才显现的非弹窗操作按钮自动先悬停父行再标准点击（绝不 `force` 穿透弹窗），成功时返回 `clickStrategy: "hover_reveal"`；对输入框上方无害占位符 `<label>` 浮层自动快速聚焦并返回 `focusStrategy`。若遇真实模态弹窗拦截（`errorCategory: "pointer_intercepted_modal"` 及 `modalKind` / `modalCloseable`），严禁反复重试被挡目标，按 `modalKind`（如 `auth`）直接走 `clouddive handoff` 或按 `Escape` 关闭弹窗。点击后检查 `popups` 与 `tabsSummary` 的 `newFrom`，立即 `switch_tab` 查看新页，或对 click、press、batch 预设 `follow_popup=true`。下载路径看 `download`。click/fill/type/hover 自动滚动，无需预先 scroll。关键操作可附 3–6 词中文 `label`，不要包含输入值。
     - **会话和交接**。遇 `dialog.pending=true` 用 `browser dialog` 处理原生弹窗。`browser fetch` 复用登录态发起同源请求。人工接管或空闲超 `CLOUDDIVE_CDP_IDLE_DETACH_MS`（默认 45000 ms，0/off 关闭）自动 `browser.detach` 释放连接并保留 Chrome，下次操作自动重连。AI 对话默认每轮最多 40 次工具迭代（`CLOUDDIVE_CHAT_MAX_ITERATIONS` 可调 1–100），同一调用连续失败两次提示换策略，三次停止。成功或更换操作参数后重新计数。
     - **全渠道默认附带页面摘要与可交互 `ref`**：`open`/`new_tab`/`click`/`fill`/`type`/`press`/`switch_tab`/`back`/`forward`/`reload` 默认自动带回精简正文摘录 `excerpt`（约 1200 字）和视口优先的前 ~30 个核心可交互 `elements`（含已刷新 `window.__cdRefMap` 与跨 `iframe` 引用表的有效 `ref`，可直接紧接 `click --ref` / `fill --ref`，免去每次操作后再多跑一轮 `snapshot`）；若脚本只需极简输出，可传 CLI `--no-context`、MCP `include_context: false` 或 REST `include_context: false` 按需关闭。
     - **拟人缓动光标与克制自动标注**：日常 `browser` 交互（`click`/`fill`/`type`/`hover`/`select`/`scroll` 及 `batch` 各步在未传 `--intent` 时）克制地仅推送拟人三次缓动滑行 AI 光标 + 3~12 字微标签 + 柔蓝点击光晕（不弹顶部大横幅/大高亮框挡内容，`fill`/`type` 绝不回显明文），同时完整保留显式 `--intent`、`open`/`new_tab` 导航轻提示（脱敏为 `origin + pathname`）、显式 `POST /overlay` 与 `handoff` 警告条；支持可选 `--intent "<步骤说明>"`（MCP `clouddive_browser` 同名参数 `intent`）与单次静默 `--quiet`（MCP `quiet: true` / API `quiet` 或 `no_overlay`；容器级可设 `CLOUDDIVE_AUTO_OVERLAY=0`，Viewer 端支持 `?overlay=0` 与抽屉开关，且始终保留 `handoff` 警告条）。
   - **全桌面跨软件 GUI（`openbox` + `tint2` + `xfce4-terminal` + `pcmanfm` + `mousepad` + `fcitx5` 中文输入法，`:99` 默认 `1920×1080`，支持 `--resolution` 配置）**：
     ```bash
     # 同样建议省略 --out（自动返回唯一 result.localScreenshot），或使用带唯一身份前缀的路径：
     clouddive desktop screenshot --grid --out /tmp/clouddive-<project>-<bot>-grid.jpg
     clouddive desktop launch "xfce4-terminal --working-directory=/workspace"
     clouddive desktop launch "pcmanfm /workspace"
     clouddive desktop windows
     clouddive desktop focus "Terminal"
     clouddive desktop click --x 420 --y 310 --intent "点击确认按钮"
     clouddive desktop hotkey "ctrl+l"
     clouddive desktop type "https://example.com" --submit
     ```
     - 坐标操作会自动在实时画面渲染 Skydive AI 虚拟光标与点击波纹（支持 `--quiet` / MCP `quiet: true` 跳过当次自动标注）；一旦人类接管，立即返回 `HTTP 409` / 退出码 `125` 退让。
   - **屏幕动态标注（`overlay`）**：
     ```bash
     clouddive overlay callout "第 1 步：打开账单设置" --step 1 --total-steps 3
     clouddive overlay box --x 200 --y 140 --width 260 --height 60 --label "目标按钮"
     clouddive overlay arrow --from-x 120 --from-y 120 --to-x 300 --to-y 180 --label "点这里"
     clouddive overlay clear
     ```
   - **持久化软件与用户工具链（重启不丢）**：
     ```bash
     clouddive install apt:htop pip:rich npm:cowsay
     clouddive packages list
     clouddive packages remove apt:htop
     ```
     - 放入 `/workspace/.clouddive/local/bin/` 的自定义脚本/二进制自动在 `PATH` 中并随加密存档持久化。
     - `/workspace/.clouddive/config/` 下的桌面应用配置自动软链至 `~/.config/` 并持久化。
   - **Viewer 大屏并排分屏停靠面板（含内置「AI 对话」多步 ReAct 助手与底部实时计时运行胶囊）、双向剪贴板同步、无重启热切分辨率、按需远程音频与非 root 降权加固**：
     - Viewer 顶部 HUD 与远程浏览器顶栏提供紧凑「对话」按钮（一键展开面板切至第 1 个 Tab「AI 对话」）、默认收起的「工具」按钮、可点击的分辨率胶囊 `#resBadge` 与默认静音的远程音频按钮（`#audioBtn` 与窄屏/侧边栏永不隐藏的顶栏 `#browserAudioBtn`、以及抽屉「设置」页实时同步的 `#drawerAudioToggle`；服务端节流探测 PulseAudio 活跃声道并在 `/health`、`/status`、`/viewer/state` 与 SSE `audio_state` 透传 `audioPlaying` / `audio.playing`，有声且静音时在画面下方展示可关闭双语轻提示条 `#audioPromptBar`，同时将开关偏好持久化到 `localStorage("clouddive_viewer_audio_pref")` 并在偏好为 `"on"` 时于下次首次用户手势自动解锁播放；前端已零构建模块化为 `viewer-chat.mjs`、`viewer-drawer.mjs`、`viewer-overlay.mjs` 与 `viewer-audio.mjs` 且严格登记于 `CLIENT_VIEWER_MODULES` 白名单，服务端 `chat-agent.mjs`/`chat-secrets.mjs` 绝不对外暴露）。大屏 `>= 1024px` 时面板默认采用**左屏右聊并排分屏停靠（`left | right | overlay` 一键切换、`localStorage` 持久化、可拖拽分隔条调宽、`ResizeObserver` 零偏差同步坐标映射、HUD 居中画布上方，`< 1024px` 自动回落浮层）**。
     - 展开后侧栏提供 5 栏：**AI 对话**（流式自然语言多步 ReAct 引擎，文字与紧凑单行步骤徽章按 `segments` 交错排版、底部实时计时运行胶囊显示脉冲圆点/当前进度如 `4/40` 步/秒表与快捷停止按钮且严格零 `innerHTML`、15s SSE 心跳保活、断流自动同步 `./chat/history` 与手动停止严格区分、复用 `web_search`/`browser`/`exec`/`desktop`/`overlay`/`control` 全工具集、默认单轮上限 40 步可由 `CLOUDDIVE_CHAT_MAX_ITERATIONS` 调至 1–100、随时停止、发新指令自动接管闲置人工控制权而中途点画面/双按 `Esc` 仍立即 `409/125` 暂停且绝不抢外部 `handoff` 等待、可选附带 640p 画面截图、支持 9 供应商含 CNB 内置免费 AI 与标准 `OPENAI_BASE_URL` / `OPENAI_API_BASE` 兼容含本地回环无鉴权网关发现、点击模型胶囊展开带搜索的 `/v1/models` 快捷模型选择器 `GET /viewer/chat/models` 支持 30s 缓存/刷新/失败回退与手动输入模型 ID 回车直切、3 档 Secret 持久化且写入 CNB 前强校验 `private` 仓、绝不落盘 `/workspace` 或 Release、界面永不回显明文 Key）、**文件**（`/workspace` 防穿越/防符号链接逃逸列表、一键下载、拖拽/选择上传、新建文件夹 `mkdir`、安全重命名 `rename`、弹窗二次确认删除 `DELETE /viewer/files` 且保护根目录与 `.clouddive`、以及安全只读 `preview` 文本/光栅图片预览且 SVG/HTML 按纯文本返回防 XSS）、**剪贴板**（云端 ↔ 本机双向 UTF-8 同步 `GET/POST /viewer/clipboard` 及 Bearer 自动化接口 `GET/POST /clipboard`，支持可选写入并粘贴 `Ctrl+V` 与接管模式 `Ctrl/Cmd+C` 一键拉取提示）、**终端**（经 `env-policy.mjs` 脱敏的受限 `/viewer/exec`）与 **设置**（`Xtigervnc` 下预设分辨率与「适配窗口」无重启热切、`WSS /viewer/audio` 按需 PulseAudio 桌面音频开关及有声状态实时同步且在实时语音副驾开启时自动静音防回声啸叫、本浏览器 `?overlay=0` 与服务端 `autoOverlay` 开关、空闲自动交还控制权开关默认 60s 联动 `POST /viewer/preferences`、查看镜像版本/短 SHA/构建时间、显示后端、非 root 降权安全模式、音频就绪/播放态、持久/临时模式、Dock、时区、语言、脱敏代理与服务健康）。
     - 本机配置、免重启热推与日志排查内置 AI 对话（`clouddive chat setup` / `chat status` / `chat logs`）：
       ```bash
       # 写入独立私有 Secret（CNB 自动强校验 private 仓 + 无损补 .cnb.yml imports；GitHub 写 Codespaces Secrets）并顺手免重启热推运行中云桌面：
       printf '%s' "$DASHSCOPE_API_KEY" | clouddive [--project <服务>] [--profile <bot>] chat setup --provider qwen --scope independent --api-key-stdin --apply-live --json
       # 合并写入公共私有 Secret 文件（无损保留其他 Key）或仅写本机 0600 secrets.env：
       printf '%s' "$DEEPSEEK_API_KEY" | clouddive chat setup --provider deepseek --scope shared --api-key-stdin --json
       printf '%s' "$OPENAI_API_KEY" | clouddive chat setup --provider openai --scope local --api-key-stdin --no-apply-live --json
       # 查看本机与云端脱敏 Chat 状态（绝不输出明文 Key）：
       clouddive [--project <服务>] [--profile <bot>] chat status --json
       # 一键拉取云端内存脱敏 AI 对话时间线与工具步骤（同义别名 chat history）：
       clouddive [--project <服务>] [--profile <bot>] chat logs [--limit 20] [--json]
       ```
     - `clouddive status`（含 `--json`）会自动检测远端 `/health` 的 `version`/`imageSha`，当旧镜像缺失版本字段或落后于本地 CLI `VERSION` 时输出清晰非阻塞 `versionDrift` / `upgradeHint` 升级提醒。
     - 支持外部 CNB / Docker 仓库原生临时嵌入模式与根目录 `docker-compose.yml` 10 秒本地体验（`CLOUDDIVE_EPHEMERAL=1` + `CLOUDDIVE_API_TOKEN`，默认 `127.0.0.1:18866`、`shm_size: 1gb`、本地持久化命名卷挂 `/workspace`、内置 `healthcheck`，默认 `ghcr.io/yuwengueen/clouddive:latest` 且注释提供 CNB 国内镜像 `docker.cnb.cool/yuwen-gueen/clouddive:latest`）；同时支持容器环境变量 `CLOUDDIVE_DISPLAY_BACKEND=auto|xtigervnc|xvfb`、`CLOUDDIVE_DROP_PRIVILEGES=0|1`（默认 `0` 兼容 CNB/Codespaces/DinD；开启后配合 `CLOUDDIVE_DESKTOP_USER=clouddive` 与 `CLOUDDIVE_ALLOW_SUDO=0` 经 `setpriv --no-new-privs` 降权运行桌面与 `/exec` 子进程）、`CLOUDDIVE_AUDIO=1|0`（零观看者不启动 `ffmpeg` 采集，支持 `desktop-session.sh ensure-audio` 冷却自愈重连、`CLOUDDIVE_AUDIO_FRAGMENT_MS` 默认 40ms 调优，并在 `/health`、`/status`、`/viewer/state` 与 SSE `audio_state` 透传 `audioPlaying` / `audio.playing`）、`CLOUDDIVE_CDP_IDLE_DETACH_MS=45000`（`0`/`off` 关闭空闲自动断开 CDP）、`CLOUDDIVE_AUTO_OVERLAY=0|1`、`CLOUDDIVE_AUTO_RETURN_MS=60000`（`0`/`off` 关闭空闲自动交还，默认 60s，外部 `handoff` 等待期间不生效）、`CLOUDDIVE_KEEP_ALIVE` / `CLOUDDIVE_IDLE_SHUTDOWN=0|1`（`CLOUDDIVE_IDLE_TIMEOUT_MS` 未设或为 `auto` 时按 `CLOUDDIVE_KEEP_ALIVE` 自动对齐 CNB 保活与闲置关机时长）、`CLOUDDIVE_START_URL`（仅允许 `http://`/`https://`，自动脱敏 query）、`CLOUDDIVE_CHAT_PROVIDER=auto` / `CLOUDDIVE_LIVE_PROVIDER=auto`、`CLOUDDIVE_HIDE_DOCK=0|1`（默认居中圆角浮空 Dock）、`TZ`/`CLOUDDIVE_TZ`、`CLOUDDIVE_LANG` 与 `CLOUDDIVE_PROXY`（日志及 `/status`、`/viewer/state` 强制脱敏，`socks5://`/`socks5h://` 自动注入 Chrome `--host-resolver-rules` DNS 隔离，启动前无运行中 Chrome 时自动清理陈旧锁文件）。
   - **命令执行与文件收发**：
     ```bash
     clouddive exec "ls -la /workspace"
     clouddive upload ./local.csv /workspace/input.csv
     clouddive download /workspace/output.pdf ./output.pdf
     clouddive feedback "需求或问题简述" --type feature --dry-run --json
     ```

4. **人机接管与自动续跑（登录 / 扫码 / 验证码）**：
   - 优先**一步调用** `clouddive handoff --url "<url>" --message "<简明提示>" --open orca-tab --timeout 300 --json`（在 Cindy 及其他非 Orca 客户端用 `--open window` 并把返回的 `viewerUrl` 发给用户；MCP 用 `clouddive_handoff`）。
   - 该命令会在几秒内完成开机、打开页面、挂起指引条、复用/打开画面、移交控制权并推 SSE `waitingCount: 1`，画面底部弹出绿色脉冲 **`Bot waiting for you · [ ✓ Done · Return to Agent ]`** 悬浮条；用户点击后毫秒级唤醒返回最新页面 URL/标题并自动清空提示浮层。
   - 若超时（`timedOut: true`，退出码 `124`），礼貌提醒用户并询问是否继续等待。
   - 用户也可随时直接在画面点击/输入（Direct Takeover）或**连按两下 `Esc`** 主动抢权；若随手接管后忘记点击 `Return to Agent`，在 Viewer 内发新对话/新语音轮次会自动接管一次，空闲 60s 无键鼠操作也会自动交还控制权给 AI（可在抽屉「设置」关闭，且外部 `handoff` 等待期间绝不误抢权，AI 执行途中点画面/双按 `Esc` 仍毫秒级 `409/125` 急停）；需要底层控制权原语时可用 `clouddive control user|agent` 与 `clouddive control wait --until agent --timeout 300 --json`。

5. **实时语音 + 视觉副驾驶（4+1 路纯 WebSocket，完全可选，优先引导 `clouddive live setup`）**：
   - 支持 **阿里云百炼 Qwen-Omni（`qwen`，默认 `qwen3.8-omni-flash-realtime` / `Tina` / `DASHSCOPE_API_KEY`，中国大陆直连推荐）**、**智谱 GLM-Realtime（`glm`，默认 `glm-realtime-air` / `tongtong` / `ZHIPU_API_KEY`，国内直连）**、**Google Gemini 4 Live（`gemini`，默认 `gemini-4-live` / `Aoede` / `GEMINI_API_KEY`，海外推荐）**、**OpenAI Realtime（`openai`，默认 `gpt-realtime` / `alloy` / `OPENAI_API_KEY`）** 与 **自定义兼容端点（`custom`，`CLOUDDIVE_LIVE_WS_URL` + 可选 `CLOUDDIVE_LIVE_API_KEY` + `CLOUDDIVE_LIVE_MODEL`）**。
   - **一键语音配置入口（`clouddive live setup`）**：当用户询问如何开启/切换语音副驾时，优先引导运行 `clouddive live setup`（支持全局 `--project`/`--profile`/`--mode`）：
     ```bash
     # 交互式 3 步向导（列 4+1 厂商与官方 API Key 链接 -> 确认默认音色/模型 + getpass 隐藏输入密钥 -> 落地本机/云端）
     clouddive live setup

     # 非交互模式（stdin 安全传 Key，绝不出现在命令行或日志中；CNB 仅输出占位符 YAML 与精确密钥文件链接；GitHub 支持 --sync-github）
     printf '%s' "$DASHSCOPE_API_KEY" | clouddive live setup --provider qwen --voice Tina --target both --api-key-stdin --json
     printf '%s' "$GEMINI_API_KEY" | clouddive live setup --backend github --provider gemini --target both --api-key-stdin --sync-github
     ```
   - **可选只读语音体检**：`clouddive doctor [--json]` 内置非阻塞 `voice` 项（报告 `provider`/`voice`/`localKeyConfigured` 布尔值，绝不打印密钥或片段；未配置记为 `info` 绝不导致 `doctor` 失败；配了 provider 但缺本机 Key 时记为 `warn` 并给修复命令）。
   - **方式 A（云端内置语音，电脑和 iPhone 同一链接直开）**：按 `clouddive live setup --target cloud`（或 `both`）指引填入私有 CNB 密钥文件（或 GitHub `--sync-github`），重启后在 Viewer 页面（含 iPhone Safari）直接点击 **🎙️ 语音** 开麦，并可下拉即时切换厂商。内置全链路防断连自愈（上游 `1000/1001/1005/1006/1011/1012/1013` 与 `go_away` 最多 5 次指数退避重连且稳定 `ready` 10s 自动清零计数、WS Ping + JSON `ping/pong` 双心跳与连续 2 周期失联容错防反代吞帧误杀、前端 `voiceWs` 自动退避重连 + 语音条一键「重连」按钮与 `401` 过期停循环提示）。未配 Key 时按钮自动隐藏。
   - **方式 B（本机 `clouddive live`，Key 仅留本机 `127.0.0.1`，默认端口 `18867` 被占用时自动避让 `18868..18920`）**：
     - `clouddive live` 会自动注入当前有效 `config.env` / `secrets.env` 中的 `CLOUDDIVE_LIVE_*` 及对应语音 Provider Key（当前 shell 显式环境变量优先于文件），完成 `clouddive live setup` 后可直接运行：
     ```bash
     clouddive live --window
     # 或临时指定厂商：qwen / glm / gemini / openai / custom
     clouddive live --provider qwen --window
     ```
   - **实时语音内存脱敏调试日志（默认开启，可设 `CLOUDDIVE_LIVE_DEBUG=0` 关闭）**：
     - 新建实时语音会话默认开启纯内存脱敏记录（绝不写 stdout、不落盘 `/workspace`、不进加密存档，上限 600 条、单次 30 分钟 / 保留 60 分钟，Viewer「调试日志」勾选框自动同步且可随时取消、清空或导出）；通过 `clouddive live debug` 随时查看脱敏文本时间线或控制开关：
     ```bash
     clouddive [--project <服务>] [--profile <bot>] live debug [show|status|on|off|clear] [--limit 100] [--session <ID>] [--json]
     ```

6. **存档与关机**：
   ```bash
   clouddive save
   clouddive down
   clouddive status --json
   clouddive archives --json
   ```
   - **交互任务默认保持在线**：交互浏览或桌面协作结束后不要擅自立刻关机，留给用户继续查看或追问（容器会在闲置 30 分钟后自动加密存档并关机销毁；语音活跃期间会自动刷新活跃度防误关）。仅在用户明确要求关机或纯无头批处理任务结束时调用 `clouddive down`。

## MCP 工具列表（18 个，仅限支持 stdio MCP 的客户端）

通过 `clouddive mcp`（或按服务与 Bot 唯一标识配置 `clouddive mcp --project <服务名> --profile <bot名>` / `CLOUDDIVE_PROJECT=<服务名>` + `CLOUDDIVE_PROFILE=<bot名>`，项目与全局模式切换零重启热生效）接入 Orca / Claude Code / Codex / Cursor 等支持 stdio MCP 的客户端时可直接调用（**Cindy 仅支持 HTTP/SSE MCP，请直接使用 `clouddive` CLI**）：
- 生命周期与终端：`clouddive_up`（支持可选 `cpus` / `resolution` / `machine` / `location`，仅在用户明确要求时传递）、`clouddive_status`、`clouddive_exec`、`clouddive_save`、`clouddive_down`、`clouddive_archives`
- 联网搜索、浏览器、全桌面与标注：`clouddive_web_search`（免开浏览器极速查资料/安装命令）、`clouddive_browser`（0 新增必填字段，支持 `batch` 最多 40 步连跑、条件等待 `wait` `state="visible"|"hidden"`/`url`、防死锁 JS 弹窗 `dialog`、复用登录态 `fetch`、`snapshot(scope="viewport"|"full_page")`、无障碍 `role`/`name` 跨 `iframe` 定位，默认自动带回 `excerpt` + 核心 `ref` `elements`，支持可选 `include_context`、`intent` 与 `quiet`）、`clouddive_desktop`（支持可选 `intent` 与 `quiet`）、`clouddive_overlay`
- 持久化软件：`clouddive_install`、`clouddive_packages`
- 文件传输：`clouddive_upload`、`clouddive_download`
- 人机共驾：`clouddive_handoff`（首选一步登录交接）、`clouddive_viewer`、`clouddive_control`、`clouddive_wait_control`

## 安全红线

- 严禁打印、回显或提交 `CNB_TOKEN`、`GITHUB_TOKEN`、`GH_TOKEN`、`CLOUDDIVE_GH_TOKEN`、`CLOUDDIVE_API_TOKEN`、`CLOUDDIVE_ARCHIVE_KEY`、`ACC_PRODUCT_CONFIG*`、`CODEBUDDY_TOKEN` 及任何 AI 对话/实时语音模型 API Key（`CLOUDDIVE_CHAT_API_KEY` / `DASHSCOPE_API_KEY` / `DEEPSEEK_API_KEY` / `ARK_API_KEY` / `ZHIPU_API_KEY` / `GEMINI_API_KEY` / `OPENAI_API_KEY` / `OPENROUTER_API_KEY` / `CLOUDDIVE_LIVE_API_KEY`）；`env-policy.mjs` 已强制剥离 CNB/IDE 注入凭证与全部模型 Key，任何 Chat API Key 严禁落盘 `/workspace` 或打入 Release 存档，写入 CNB Secret 仓前必须强校验目标仓 `visibility === "private"`。
- `restoreFailed` 为 `true` 时，未经用户明确确认严禁执行 `clouddive save --force`。
- `CLOUDDIVE_REPO` 必须指向用户自己的**私有**仓库（CNB 或 GitHub），切勿把个人加密存档写入公开仓库；GitHub Codespaces 场景用完务必 `clouddive down`（直接 `DELETE` 销毁，避免停机吃满每月 15GB 免费存储）。
