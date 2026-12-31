[返回首页](../README.zh-CN.md) · [English](reference.md)

## 安装与客户端接入

- 先用 `sh install.sh --dry-run` 预览。脚本优先复用当前可信仓库，否则从 `--mirror cnb|github`（或 `CLOUDDIVE_MIRROR`）安装到 `--dir`（或 `CLOUDDIVE_INSTALL_DIR`，默认 `~/.local/share/clouddive`）。已有安装仅快进更新干净的 main。
- `clouddive setup --dry-run --json` 检查客户端。`clouddive setup --client auto` 自动配置 Claude Code、Cursor 和 Codex，也可单选 `claude-code|cursor|codex`。原文件备份在同目录，合并已有 TOML 需 Python 3.11+。冲突项保留并标记 `review`。
- `clouddive setup --client cindy` 仅提示使用 CLI 和全局 Skill（若 Cindy 已安装原生 `clouddive` 插件，则优先直接调用 `ghost_call(ghost_id="clouddive")` 插件工具，无需 CLI）。Orca 自动检测只检查，审阅插件后运行 `clouddive setup --client orca` 会批准安装内置插件并注册 MCP。
- 默认同步到 `<组织>/secrets` 的 `main:clouddive-bots.yml`。可用 `--secrets-repo` 和 `--secrets-file` 指定其他目标。共享模式允许同组织下所有 `clouddive-*` 仓使用同一对密钥，仅在信任这些仓库时启用。已有运行仓请核对 `.cnb.yml` 的 `imports`。
- 同步要求经认证的仓库可见性为私有，匿名访问返回 401、403 或 404。失败时检查 `secretsSyncNote`，先确认仓库私有，再在本地终端查看并合并 YAML。不要分享包含密钥的 JSON 或日志。手动模式用 `CLOUDDIVE_CNB_AUTO_SYNC=0`。
- 若远端存档密钥不同，CLI 拒绝自动覆盖。换电脑应恢复原密钥对。仅在已备份密钥与存档且明确要换密钥时使用 `--force`。

## 日常常用命令速查

| 场景 | 命令示例 | 说明 |
| :--- | :--- | :--- |
| 初始化（3 步向导 / 自动建私仓） | `clouddive init`（交互向导）<br>`clouddive init --backend cnb --create-repo --auto-create --generate-keys`<br>`clouddive init --backend github --create-repo --auto-create --generate-keys` | 3 步新手向导或一键初始化；支持 `--create-repo`（自动建私有仓并推送引导文件，重名自动规避）、`--bot`/`--name`、`--owner`、`--image`、`--cpus`、`--resolution`、`--auto-create`、`--secrets-file` |
| 一键只读体检 | `clouddive doctor` / `clouddive doctor --json`（支持 `--project` / `--profile` / `--mode`） | 体检配置初始化、CNB/GitHub Token 只读验活与 `X-OAuth-Scopes`（`codespace`/`repo`）、`CLOUDDIVE_API_TOKEN`、`secrets.env` `0600` 权限、本机依赖及非阻塞可选 `voice` 状态（绝不打印密钥） |
| 多服务 / 多 Bot 隔离与自动建仓 | `clouddive [--project <服务>] profile mode shared\|isolated [--auto-create] [--secrets-file clouddive-bots.yml]`<br>`clouddive [--project <服务>] profile init <bot> --create-repo`<br>`clouddive [--project <服务>] [--profile <bot>] profile sync-triggers [--dry-run]`<br>`clouddive project list` / `profile status --all` | 二级 `--project` + `--profile` 唯一命名空间（如 `<服务>/<bot>` → `clouddive-<服务>-<bot>`），分项目独立开关，自动继承顶层 Token 与 `shared-secrets.env`；`profile sync-triggers` 可为已有私有 CNB 仓一键无损补齐网页「执行 ▾」按钮与临时调参 |
| 开机 / 查看状态 / 关机 | `clouddive up [--cpus <N>] [--resolution default\|auto\|WxH]`（GitHub 另支持 `--machine` / `--location`）<br>`clouddive status` / `clouddive down` | 自动复用运行中实例；显式传 `--cpus`/`--resolution` 仅在变化时无损更新引导文件（CNB `.cnb.yml` / GitHub `devcontainer.json` 的 `containerEnv.CLOUDDIVE_RESOLUTION`），且不强重启运行中实例（8c = 2×、16c = 4× 4 核核时）。在 `Xtigervnc`（默认 `auto`）下也可于 Viewer 设置或 `POST /viewer/resolution` / `POST /resolution` 无重启热切分辨率（`Xvfb` 回退仍为启动期生效）。`down` 先加密存档再彻底销毁（GitHub 直接 `DELETE` 避免占 15GB 免费存储） |
| 手动触发一次加密存档 | `clouddive save` | 不关机，立刻上传最新快照到私有 `state-store` Release |
| 查看实时画面（含内置 🎙️ 语音与工具抽屉） | `clouddive viewer --window` / `--orca-tab --split right` | 支持 `--mode auto\|h264\|jpeg\|novnc`、`?overlay=0` 静默开关、HUD 可折叠 **工具** 抽屉（AI 对话 / 文件 / 剪贴板 / 终端 / 设置）、窄屏永不隐藏顶栏声音开关与有声悬浮轻提示，以及 `--embed` 纯画布模式 |
| 内置 AI 对话配置、状态与日志 | `printf '%s' "$API_KEY" \| clouddive chat setup --provider qwen --scope independent --api-key-stdin [--apply-live] [--json]`<br>`clouddive chat status [--json]`<br>`clouddive chat logs [--limit 20] [--json]`（同义别名：`chat history`） | 配置 Viewer「AI 对话」多步 ReAct 助手（9 供应商：`qwen`/`deepseek`/`ark`/`zhipu`/`openai`/`gemini`/`openrouter`/`cnb`/`custom`；默认上限 40 轮，可通过 `CLOUDDIVE_CHAT_MAX_ITERATIONS` 调 1–100），支持写入独立/公共私有 CNB Secret 仓（强校验 `private` 并自动无损补 `.cnb.yml` `imports:`）、GitHub Codespaces Secrets 或本机 `0600` `secrets.env`，支持 `--apply-live` 经 Bearer `POST /chat/config` 免重启热推，并可通过 `chat logs` / `chat history` 经 Bearer `GET /chat/history` 一键排查脱敏时间线、工具耗时/退出码/错误与 `autoTakeover`/`handoff`/`aborted` 标记 |
| 语音副驾配置向导 | `clouddive live setup`（3 步向导）<br>`clouddive live setup --provider qwen\|glm\|gemini\|openai\|custom --target local\|cloud\|both [--api-key-stdin] [--sync-github] [--json]` | 无损写入本机 `config.env` 与 `0600` `secrets.env`，输出 CNB 占位符 YAML 与精确链接，或经 `gh` stdin 安全同步 GitHub Codespaces Secrets（绝不回显明文） |
| 本机独立语音副驾驶 | `clouddive live --window`<br>`clouddive live --provider auto\|qwen\|glm\|gemini\|openai\|custom --window` | 自动加载 `config.env`/`secrets.env` 语音配置与 Key（shell 环境变量优先），API Key 仅留本机 `127.0.0.1`，端口占用自动避让 `18868..18920` |
| 实时语音调试日志 | `clouddive live debug [show\|status\|on\|off\|clear] [--limit N] [--session ID] [--json]` | 查看或控制纯内存脱敏实时语音调试记录（默认开启，设 `CLOUDDIVE_LIVE_DEBUG=0` 可默认关闭；默认输出简洁时间线，`--json` 原样输出接口 JSON） |
| 一键极速登录交接 | `clouddive handoff --url <网址> --message "<提示>" --open orca-tab --json` | 单次调用完成开机、开页、弹提示、复用画面、交权与阻塞等待，用户点交还后毫秒唤醒并自动清浮层 |
| 极速联网搜索 | `clouddive search "<关键词>" [--limit 6] [--quiet] [--json]` | 走网关 `POST /web-search` 免开浏览器直查标题、真实目标 URL 与摘要（SearXNG → Tavily → 国内直连 Bing CN → Bing Global，自动还原 `ck/a` 跳转并滤除广告）；同步开放为 MCP `clouddive_web_search` 与实时语音 `web_search` |
| 浏览器操作 | `clouddive browser open\|snapshot\|click\|type\|wait\|dialog\|fetch\|screenshot ... [--no-context] [--quiet]`<br>`clouddive browser snapshot --scope viewport` · `click --role button --name "登录"`<br>`clouddive browser wait --state hidden --selector ".loading" --url-wait "/dashboard"`<br>`clouddive browser dialog --accept [--prompt-text "..."]` / `--dismiss`<br>`clouddive browser fetch "/api/me" [--method POST --header "X-A: 1" --body '{"k":1}']`<br>`clouddive browser batch --steps '[{"action":"click","role":"button","name":"删除"},{"action":"dialog","accept":true},{"action":"wait","state":"hidden","selector":".spin"}]' [--continue-on-error] [--quiet]` | 通过 Playwright/CDP 驱动云端有头 Chrome，支持**多步 `batch` 本地连跑**（单次最多 40 步，支持串联 `dialog`/`fetch`/条件 `wait`、每步实时拟人光标反馈与秒级 `409/125` 人工急停）、**全局 Hover 显现自动悬停**（无活动弹窗下对被非弹窗遮挡的悬停按钮返回 `clickStrategy: "hover_reveal"`，绝不使用 `force=True` 穿透弹窗）、**智能聚焦恢复（`focusStrategy`）与结构化弹窗诊断（`errorCategory`/`modalKind`）**、**条件等待 `wait`**（`state="visible"|"hidden"` + `url` 匹配，跨 `iframe` 支持）、**防死锁 JS 原生弹窗捕获与 `dialog` 响应**（`alert`/`confirm`/`prompt` 不卡锁）、**复用登录态页内 `fetch`**（原生 `window.fetch()`、24k 文本截断、二进制仅返元信息、禁 `file://`/`javascript:`/`data:`）、**视口优先 `snapshot --scope viewport`** 与 **无障碍 `role`/`name` 定位器（跨 `iframe` 自动回退）**、**人工接管/空闲按需 `browser.detach`**、崩溃标签页自愈与陈旧锁清理；页面动作默认自动附带精简 `excerpt` 与视口优先 `elements`（`--no-context` / `include_context: false` 可关） |
| 全桌面跨软件 GUI 操作 | `clouddive desktop screenshot --grid --out /tmp/clouddive-<project>-<bot>-grid.jpg`<br>`clouddive desktop click --x 640 --y 400 --intent "点击确认" [--quiet]`<br>`clouddive desktop windows` / `launch "<命令>"` | 操控任意 X11 桌面窗口，自动广播 AI 光标波纹（支持 `--quiet` / MCP `quiet`）；人类一接管立即 `409` 中断保护；省略 `--out` 自动写入唯一临时路径 |
| 屏幕动态标注 | `clouddive overlay box\|arrow\|callout\|cursor\|list\|clear` | 在实时画面叠加高亮框、箭头、步骤条或 AI 光标 |
| 控制权切换与等待 | `clouddive control user\|agent`<br>`clouddive control wait --until agent --timeout 300` | 手动移交/回收控制权，或长轮询等待人类交还 |
| 云端命令与文件传输 | `clouddive exec "<bash 命令>"`<br>`clouddive upload <本地> <远端>` / `download <远端> <本地>` | `/exec` 自动剥离全部密钥；`/workspace/.clouddive/local/bin` 自动在 `PATH` 中 |
| 持久化软件管理 | `clouddive install apt:jq pip:httpx npm:tsx`<br>`clouddive packages list\|remove\|sync` | 写入 `/workspace/.clouddive/packages.txt`，开机后台异步幂等恢复 |
| 存档与构建日志 | `clouddive archives` / `clouddive logs` | 查看私有加密快照列表（CNB / GitHub Releases）与工作区状态日志 |
| 脱敏意见反馈 | `clouddive feedback "<描述>" [--type feature\|bug\|ux\|question] [--title "..."] [--dry-run] [--json]` | 向 CNB 或 GitHub 上游仓库提交脱敏后的需求/缺陷反馈（`--dry-run` 仅预览不提交），自动剔除密钥与私有仓信息 |

### 跟 AI Agent 用自然语言怎么说？

接好 Skill 或 MCP 后，直接跟你的 Agent 说大白话即可：

- **需要登录网站继续干活**：
  > “用 CloudDive 打开 XXX 网站让我扫个码登录，我点完 Return to Agent 后你帮我导出本月数据保存到 `/workspace`。”
- **远程打开桌面工具排障**：
  > “唤醒 CloudDive，帮我装一下 `apt:htop` 和 `pip:rich`，再打开终端和文件管理器放到屏幕上让我看。”
- **出门用手机接管或直接开麦语音指挥**：
  > “在 CloudDive 打开后台发我 viewer 链接，我在手机 Safari 上直接点 🎙️ 语音边看边操作。”

> **手机端操作小贴士**：手机打开画面后默认折叠右上角悬浮胶囊（不挡内容）；配置了实时语音 Key 后胶囊里直接带 **🎙️** 按钮一键开麦，字幕条位于顶部且可折叠，绝不挡住底部的绿色交还条或快捷栏；点 **`Menu` → `↻ 横屏`** 一键 90° 横屏铺满，需要输入中文或粘贴验证码时点 **`Menu` → `Keys` → `粘贴/输中文`**。

---

## 主流 AI 客户端接入指引

CloudDive 原生支持 **Orca、Cindy、WorkBuddy、T3 Code、OpenClaw、Claude Code、Codex** 等支持 Agent Skill 或 MCP 协议的客户端：

### 1. 安装通用 Agent Skill（推荐）

将 [`skills/clouddive/SKILL.md`](../skills/clouddive/SKILL.md) 复制到本机统一技能目录（多数主流客户端会自动发现）：

```bash
mkdir -p ~/.agents/skills/clouddive
cp /path/to/clouddive/skills/clouddive/SKILL.md ~/.agents/skills/clouddive/SKILL.md
```

安装后，Agent 会自动掌握 CloudDive 的标准工作流（例如登录验证优先一步调用 `clouddive handoff`，绝不碎步多轮截大图拖慢响应）。

### 2. 配置标准 stdio MCP Server（18 个工具）

在任意支持 **stdio MCP** 的客户端（**Orca、Claude Code、Codex、Cursor、WorkBuddy、T3 Code、OpenClaw** 等）中加入如下配置：

> **Cindy 用户说明**：若 Cindy 中已安装原生 `clouddive` 插件，直接调用 `ghost_call(ghost_id="clouddive")` 插件工具即可，无需安装 CLI。未安装插件时请注意 Cindy 当前 MCP 设置仅支持 **HTTP/SSE（不支持 stdio）**，安装第 1 节的通用 Skill（`~/.agents/skills/clouddive/SKILL.md`）并直接调用 `clouddive` CLI 即可，无需也不要尝试在 Cindy 中登记 stdio MCP。

```json
{
  "mcpServers": {
    "clouddive": {
      "command": "clouddive",
      "args": ["mcp"]
    }
  }
}
```

如果在同一台电脑上同时为多个支持 stdio MCP 的服务（Orca、Codex、Cursor、OpenClaw 等）下的多个 Bot 配置，只需同时加上 `--project <服务名>` 和 `--profile <bot名>`（或 `CLOUDDIVE_PROJECT` + `CLOUDDIVE_PROFILE` 环境变量）：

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

> 也可通过环境变量传入：`"env": { "CLOUDDIVE_PROJECT": "<服务名>", "CLOUDDIVE_PROFILE": "<bot名>" }`。执行 `clouddive --project <服务名> profile mode shared|isolated`（或修改顶层模式）后，已启动的 MCP 进程会在下一次工具调用时自动热生效，无需重启。

内置全部 18 个工具：`clouddive_up`、`clouddive_status`、`clouddive_exec`、`clouddive_web_search`、`clouddive_browser`、`clouddive_desktop`、`clouddive_overlay`、`clouddive_upload`、`clouddive_download`、`clouddive_viewer`、`clouddive_control`、`clouddive_handoff`、`clouddive_wait_control`、`clouddive_install`、`clouddive_packages`、`clouddive_save`、`clouddive_down`、`clouddive_archives`。

### 3. 多服务（`--project`）+ 多 Bot（`--profile`）二级隔离与自动建私有仓

| 范围 / 模式 | 切换命令 | 路由与目录层级 |
| :--- | :--- | :--- |
| **顶层默认命名空间（不传 `--project`）** | `clouddive profile mode shared\|isolated` | 100% 向后兼容：共用路由到 `~/.config/clouddive/`，隔离路由到 `~/.config/clouddive/profiles/<bot>/`（自动推导 `<owner>/clouddive-<bot>`）。 |
| **分项目 `shared`（项目内共用）** | `clouddive --project orca profile mode shared` | 该项目下所有 Bot 路由到 `~/.config/clouddive/projects/orca/`（若未给该项目单独 `init` 专属仓，自动向下继承 `~/.config/clouddive/` 默认桌面）；修改 `orca` 开关绝不影响 `cindy` 或顶层！ |
| **分项目 `isolated`（项目内各 Bot 独立）** | `clouddive --project <服务名> profile mode isolated [--auto-create]` | `--project <服务名> --profile <bot>` 路由到 `~/.config/clouddive/projects/<服务名>/profiles/<bot>/`，自动推导全局唯一私有仓 `<owner>/clouddive-<服务名>-<bot>`（若未传 profile 则 `<owner>/clouddive-<服务名>`）。未单独覆盖时自动继承顶层 `CLOUDDIVE_AUTO_CREATE_REPO`、`CLOUDDIVE_SECRETS_REPO`、`CLOUDDIVE_SECRETS_FILE`、`CNB_TOKEN`/`GITHUB_TOKEN` 与 `shared-secrets.env`，开箱零点击建仓！ |
| **跨项目总览** | `clouddive project list [--json]`<br>`clouddive profile status --all [--json]` | 一次列出 `default` 与 `~/.config/clouddive/projects/*` 下所有项目、各自 `botMode` 与全部子 profile（严禁输出任何密钥）。 |

**自动建私有运行仓能力（`--create-repo` 与 `CLOUDDIVE_AUTO_CREATE_REPO`）及双后端差异**：
- **唯一仓名推导、重名自动规避与硬安全红线**：执行 `clouddive init --create-repo` 或 `clouddive [--project <服务名>] profile init <bot名> --create-repo` 时，省略 `--repo` 会从项目/顶层配置或当前认证用户/组织提取 `<owner>`，自动推导为 `<owner>/clouddive-<小写slug>`（未指定项目；`init` 未指定 `--bot` 时兜底 `<owner>/clouddive-default`）或 `<owner>/clouddive-<服务名>-<小写slug>`（指定项目，全部命中 CNB `allow_slugs: ["<owner>/clouddive-*"]`）。**新建/首次自动推导场景**会先探测远端（含公开仓、已有私有仓）及本机其他 `(project, profile)` 是否已占用，若冲突或建仓遇到 `409`/`422` 竞态，自动按 `-2`..`-9` 及短随机 4 位 hex 顺延规避（返回 `requestedRepo` 与 `renamedDueToCollision: true`）；**当前 `(project, profile)` 已绑定的私有仓**则幂等复用。若**显式指定 `--repo <公开仓>`**（含公开 Fork），绝不自动改名掩盖意图，**立即抛 `SECURITY REFUSAL` 拒绝执行**。CNB `403` 缺少 `group-resource:rw` 时直接报错并给出补权限链接，绝不静默回退公开仓或默认仓。
- **动态默认镜像推导（零 `Sync fork` 冲突）**：默认镜像优先级为 `--image` > `CLOUDDIVE_IMAGE` > 当前仓库 `git remote origin`（`github.com/<owner>/<repo>` → `ghcr.io/<owner>/<repo>:latest`；`cnb.cool/<slug>` → `docker.cnb.cool/<slug>:latest`，支持 HTTPS/SSH/`ssh://` 与 CNB 多级子组，全小写）> 官方默认镜像。检测到非上游 Fork 镜像时，`init` / `profile init` / `doctor` 会输出非阻塞提示。
- **GitHub Codespaces（`--backend github`）—— 100% 端到端全自动**：通过 `POST /user/repos`（个人）或 `POST /orgs/<owner>/repos`（组织）创建私有仓，幂等写入 `.devcontainer/devcontainer.json`，写入 `0600` 本机 profile（自动继承项目/顶层 `GITHUB_TOKEN`/`gh auth token` 并独立生成新密钥），并通过 `gh secret set ... --app codespaces` 走 **stdin 管道**自动注入 `CLOUDDIVE_API_TOKEN` 与 `CLOUDDIVE_ARCHIVE_KEY`。开启 `--auto-create` 且 `secretsSynced` 成功时，首次 `clouddive up` 即可零手工干预直接开机。
- **CNB（`--backend cnb`）—— 支持共享通配符密钥（100% 零网页全自动）或按 Bot 独立密钥**：
  - **零网页全自动通配符模式（`--secrets-file` / `CLOUDDIVE_SECRETS_FILE`）**：在 CNB 密钥仓（如 `https://cnb.cool/<org>/secrets/-/blob/main/clouddive-bots.yml`）一次性创建共享密钥文件并写入 `allow_slugs: ["<org>/clouddive-*"]`（带短横线 `-` 天然**安全排除** `<org>/clouddive` 公开仓，同时通吃所有 `<org>/clouddive-<服务名>-<bot名>` 私有仓！），将成对密钥存于本机 `~/.config/clouddive/shared-secrets.env`（`0600`）并开启 `--auto-create --secrets-file clouddive-bots.yml`。此后任意新项目/新 Bot 自动继承顶层 Token 与 `shared-secrets.env`（`secretsMode: "shared-file"`、`needsSecretsPaste: false`、`secretsSynced: true`），CLI `clouddive up` 与 MCP `clouddive_up` **100% 零网页点击、自动建私有仓并直接开机**！
  - **按 Bot 独立密钥模式（`profile mode isolated --no-secrets-file`）**：通过 `POST /<owner>/-/repos` 创建私有仓，借助用完立即 `finally` 删除的 `0700` 临时 `GIT_ASKPASS` 脚本幂等推送 `.cnb.yml`（指向 `https://cnb.cool/<secrets-repo>/-/blob/main/clouddive-[<project>-]<slug>.yml`），默认自动同步，手动模式下返回 `secretsFileUrl` 与 3 行 YAML，粘贴后再执行 `clouddive [--project <服务名>] up --profile <bot名>` 即可开机。
- **优先级与向后兼容**：显式传入 `CLOUDDIVE_CONFIG_DIR` 环境变量始终最高优先（100% 向后兼容）；其余按 `--mode` > `CLOUDDIVE_BOT_MODE` > `<project_home>/config.env` > `~/.config/clouddive/config.env` > **默认 `isolated`** 解析（未传 `--profile` 的 `default` 主配置继续正常路由；已有 `CLOUDDIVE_BOT_MODE=shared` 配置严格保持共用）。`CLOUDDIVE_AUTO_CREATE_REPO` 默认为 `false`（不静默在 `up` 时建远端仓），可通过 `clouddive init --auto-create` 或 `clouddive profile mode isolated --auto-create` 显式开启。`clouddive profile status --json`、`clouddive status --json`、`clouddive up --json` 与 MCP `clouddive_status` 同步返回 `"project"`、`"profile"`、`"identity"`（如 `"cindy/ops"` 或 `"default"`）与 `"botMode"`。

### 4. Orca 深度集成（内嵌分屏页、新建 Bot 模板与右侧栏插件）

如果你使用 **Orca**，还可以进一步启用内嵌浏览器分屏直出、新建 Orca Bot 一键复制模板与开源右侧栏控制面板插件（`plugins/orca-clouddive/`），详见专门的中文指南：[`docs/orca.md`](orca.md)。

---

## 本地测试

```bash
node tests/test_crypto_stream.mjs
node tests/test_cleanroom_modules.mjs
python3 -B -m unittest discover -s tests -p 'test_*.py' -v
node tests/test_server_idle.mjs
node tests/test_skydive.mjs
node tests/test_ephemeral_and_env.mjs
node tests/test_quiet_overlays.mjs
node tests/test_build_info.mjs
node tests/test_clipboard_and_files.mjs
node tests/test_viewer_tools.mjs
node tests/test_live_resolution.mjs
node tests/test_privilege_drop.mjs
node tests/test_audio_stream.mjs
node tests/test_live_copilot.mjs
node tests/test_live_reliability.mjs
node tests/test_live_debug.mjs
node tests/test_web_search.mjs
node tests/test_chat_agent.mjs
node tests/test_web_triggers_and_unlock.mjs
node tests/test_wave1_smooth.mjs
node tests/test_wave2_smooth.mjs
```

---

## 开源协议

本项目基于 **MIT License** 开源，详见 [`LICENSE`](../LICENSE)。
