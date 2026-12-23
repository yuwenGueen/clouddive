[返回首页](../README.zh-CN.md) · [English](agent-recipes.md)

> 下方为完整提示词和 Fork 细则。新安装优先使用 [Skill](../skills/clouddive/SKILL.md) 的自动同步流程。仅在同步失败且确认目标私有时，才在本地处理密钥片段。

**支持 CNB + GitHub Codespaces 双后端的开源云端 Skydive 与持久化 Linux 桌面**

给 **Orca、Cindy、WorkBuddy、T3 Code、OpenClaw、Claude Code、Codex** 等任意 AI Agent 配一台**一套镜像通吃 CNB 与 GitHub Codespaces、按需唤醒、不占本机、用完即毁、加密保留登录态与软件、支持多 Bot 共用/独立一键开关、且电脑/手机直开多厂商实时语音副驾驶**的云电脑。

---

## 一键复制给任意 AI Agent / Bot（Orca / Cindy / 通用）

> **使用提示**：普通用户**无需 Fork**，按平台直接复制下方对应提示词发给 AI 即可（若本机已装好，开头 Fast-path 预检会秒跳冗余步骤）；仅在需要二开或自建镜像时再展开 Fork 折叠框。
> **客户端分流**：**Orca / Claude Code / Codex / Cursor** 等支持 stdio MCP 的客户端走 `clouddive mcp`（Orca 同步按需安装 `plugins/orca-clouddive`）；**Cindy** 当前 MCP 仅支持 HTTP/SSE（不支持 stdio），直接使用 `clouddive` CLI + 全局 Skill。

### 1. 全新电脑首次安装（按场景一键复制）

#### CNB 国内直用版（国内免费 · 无需 Fork）

```text
请帮我接入 CloudDive，使用 CNB 后端（官方公开仓 https://cnb.cool/yuwen-gueen/clouddive，无需 Fork，使用官方基础镜像 docker.cnb.cool/yuwen-gueen/clouddive:latest）：
1. 先做秒级预检 Fast-path：运行 `command -v clouddive && clouddive doctor --json` 并检查 `~/.agents/skills/clouddive/SKILL.md`；若 CLI、全局 Skill 与主配置已就绪（`ok: true`），立刻跳过克隆、软链、覆盖 Skill 与重装 Orca 插件。
2. 仅在缺失时才安装：若当前工作目录已是 `clouddive` 仓库（同时存在 `cli/clouddive` 与 `skills/clouddive/SKILL.md`），直接复用当前目录安装；否则克隆 `https://cnb.cool/yuwen-gueen/clouddive`。将 `cli/clouddive` 软链到 `~/.local/bin/clouddive`，把 `skills/clouddive/SKILL.md` 安装到 `~/.agents/skills/clouddive/SKILL.md`。
3. 按客户端能力接入：
   - Orca / Claude Code / Codex / Cursor（支持 stdio MCP）：配置 stdio `clouddive mcp`（在 Orca 中同步校验并按需安装 `plugins/orca-clouddive` 插件）；
   - Cindy（MCP 仅支持 HTTP/SSE，不支持 stdio）：直接使用 `clouddive` CLI + 全局 Skill，不要尝试登记 stdio MCP。
4. 仅在 `clouddive doctor --json` 提示未初始化时：
   - 引导我在 `https://cnb.cool/profile/token` 创建 CNB Token，勾选最小必勾权限（`repo-basic-info:r`、`repo-code:rw`、`repo-release:rw`、`repo-cnb-trigger:rw`、`repo-cnb-detail:r`、`repo-cnb-history:r`、`account-engage:rw`），**务必额外勾选 `group-resource:rw`**（用于自动创建私有仓；`account-profile:r` 为可选，仅旧接口回退需要）；使用范围选择**「全部资源」或「指定目标组织（Group）」**（勿选 `none` 仅公开资源或单仓库）。
   - 运行 `clouddive init --backend cnb --create-repo --auto-create --generate-keys`（默认 `isolated` 模式，每个 Bot 拥有独立私有运行仓；CNB 组织名 = `https://cnb.cool/<这里>/clouddive` 的第一段，不是用户名/昵称——CLI 会按配置/Fork/Token/组织列表自动探测，也可用 `--owner <your-org>` 或直接粘贴 `https://cnb.cool/<your-org>` 链接指定；可用 `--bot <name>` 命名私有仓且重名自动按 `-2`..`-9` 或 4 位 hex 规避；如需后续新 Bot 零点击复用通配符密钥可加 `--secrets-file clouddive-bots.yml`）。
   - 若返回 `needsSecretsPaste: true`，先检查 `secretsSyncNote` 与 `secretsFileUrl`，确认私有后引导我在本地终端合并 YAML。切勿把公开仓传给 `--repo`。
5. 运行 `clouddive doctor` 与 `clouddive profile status` 确认状态就绪。（若后续需要可选的实时语音副驾，再引导运行 `clouddive live setup`。）
```

#### GitHub Codespaces 直用版（海外免费 60h/月 · 无需 Fork）

```text
请帮我接入 CloudDive，使用 GitHub Codespaces 后端（官方公开仓 https://github.com/yuwenGueen/clouddive，无需 Fork，使用官方基础镜像 ghcr.io/yuwengueen/clouddive:latest）：
1. 先做秒级预检 Fast-path：运行 `command -v clouddive && clouddive doctor --json` 并检查 `~/.agents/skills/clouddive/SKILL.md`；若 CLI、全局 Skill 与主配置已就绪（`ok: true`），立刻跳过克隆、软链、覆盖 Skill 与重装 Orca 插件。
2. 仅在缺失时才安装：若当前工作目录已是 `clouddive` 仓库（同时存在 `cli/clouddive` 与 `skills/clouddive/SKILL.md`），直接复用当前目录安装；否则克隆 `https://github.com/yuwenGueen/clouddive`。将 `cli/clouddive` 软链到 `~/.local/bin/clouddive`，把 `skills/clouddive/SKILL.md` 安装到 `~/.agents/skills/clouddive/SKILL.md`。
3. 按客户端能力接入：
   - Orca / Claude Code / Codex / Cursor（支持 stdio MCP）：配置 stdio `clouddive mcp`（在 Orca 中同步校验并按需安装 `plugins/orca-clouddive` 插件）；
   - Cindy（MCP 仅支持 HTTP/SSE，不支持 stdio）：直接使用 `clouddive` CLI + 全局 Skill，不要尝试登记 stdio MCP。
4. 仅在 `clouddive doctor --json` 提示未初始化时：
   - 为 GitHub 授权 `codespace` + `repo` 权限：运行 `gh auth login -s codespace,repo`（已登录过则 `gh auth refresh -s codespace`；无 `gh` 时用预勾权限 PAT 链接 `https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive`）。
   - 运行 `clouddive init --backend github --create-repo --auto-create --generate-keys`（默认 `isolated` 模式，每个 Bot 拥有独立私有运行仓；可用 `--bot <name>` 命名私有仓且重名自动按 `-2`..`-9` 或 4 位 hex 规避；省略 `--auto-create` 可改为手动逐个建仓）。
   - 已装 `gh` 时会自动同步 `CLOUDDIVE_API_TOKEN` 与 `CLOUDDIVE_ARCHIVE_KEY` 到 Codespaces Secrets；若返回 `needsSecretsPaste: true`（无 `gh`），把返回的 `secretsSettingsUrl` 展示给我以便一次性粘贴。切勿把公开仓或公开 Fork 传给 `--repo`（GitHub 公开 Fork 无法直接转私有）。
5. 运行 `clouddive doctor` 与 `clouddive profile status` 确认状态就绪。（若后续需要可选的实时语音副驾，再引导运行 `clouddive live setup`。）
```

<details>
<summary><strong>CNB Fork 二开 / 自建镜像版</strong></summary>

发送前把首行 `<your-org>` 替换为你的 CNB 组织/组名（若当前目录已是你 clone 的 Fork 仓，直接粘贴即可自动复用）：

```text
REPO_URL=https://cnb.cool/<your-org>/clouddive
请帮我从我的 CNB Fork 接入 CloudDive（CLI 会按 `git remote origin` 自动推导 `docker.cnb.cool/<slug>:latest`，全小写，支持 CNB 多级子组）：
1. 先做秒级预检 Fast-path：运行 `command -v clouddive && clouddive doctor --json` 并检查 `~/.agents/skills/clouddive/SKILL.md`；若 CLI、全局 Skill 与主配置已就绪（`ok: true`），立刻跳过克隆、软链、覆盖 Skill 与重装 Orca 插件。
2. 仅在缺失时才安装：若当前工作目录已是 `clouddive` 仓库（同时存在 `cli/clouddive` 与 `skills/clouddive/SKILL.md`），直接从当前目录软链安装，不要再去 clone 上游仓库；否则克隆上方 `REPO_URL`。将 `cli/clouddive` 软链到 `~/.local/bin/clouddive`，把 `skills/clouddive/SKILL.md` 安装到 `~/.agents/skills/clouddive/SKILL.md`。
3. 按客户端能力接入：
   - Orca / Claude Code / Codex / Cursor（支持 stdio MCP）：配置 stdio `clouddive mcp`（在 Orca 中同步校验并按需安装 `plugins/orca-clouddive` 插件）；
   - Cindy（MCP 仅支持 HTTP/SSE，不支持 stdio）：直接使用 `clouddive` CLI + 全局 Skill，不要尝试登记 stdio MCP。
4. 仅在 `clouddive doctor --json` 提示未初始化时：
   - 引导我在 `https://cnb.cool/profile/token` 创建 CNB Token（最小必勾权限：`repo-basic-info:r`、`repo-code:rw`、`repo-release:rw`、`repo-cnb-trigger:rw`、`repo-cnb-detail:r`、`repo-cnb-history:r`、`account-engage:rw`；自动建私仓必勾 **`group-resource:rw`**；`account-profile:r` 可选；使用范围选**「全部资源」或「指定目标组织（Group）」**，勿选 `none` 或单仓库）。
   - 运行 `clouddive init --backend cnb --create-repo --auto-create --generate-keys`（默认 `isolated` 模式；CNB 组织名 = `https://cnb.cool/<这里>/clouddive` 的第一段，不是用户名/昵称；按需加 `--owner <your-org>`、`--bot <name>` 且重名自动规避，或加 `--secrets-file clouddive-bots.yml` 复用通配符密钥）。切勿把公开 Fork 传给 `--repo`；若返回 `needsSecretsPaste: true`，展示返回的 `secretsFileUrl` ，核实仓库私有后在本地合并 YAML。
5. 运行 `clouddive doctor` 与 `clouddive profile status`。若我的 Fork 尚未完成 CNB CI 镜像构建与推送（`docker.cnb.cool/<slug>:latest`），提醒我等待 CI 完成，或暂用 `--image docker.cnb.cool/yuwen-gueen/clouddive:latest` / `CLOUDDIVE_IMAGE=docker.cnb.cool/yuwen-gueen/clouddive:latest` 兜底。（可选实时语音副驾：`clouddive live setup`。）
```

</details>

<details>
<summary><strong>GitHub Fork 二开 / 自建镜像版（GHCR）</strong></summary>

发送前把首行 `<your-username>` 替换为你的 GitHub 用户名/组织名（若当前目录已是你 clone 的 Fork 仓，直接粘贴即可自动复用）：

```text
REPO_URL=https://github.com/<your-username>/clouddive
请帮我从我的 GitHub Fork 接入 CloudDive（CLI 会按 `git remote origin` 自动推导 `ghcr.io/<owner>/<repo>:latest`，全小写，Fork 后改名同样匹配）：
1. 先做秒级预检 Fast-path：运行 `command -v clouddive && clouddive doctor --json` 并检查 `~/.agents/skills/clouddive/SKILL.md`；若 CLI、全局 Skill 与主配置已就绪（`ok: true`），立刻跳过克隆、软链、覆盖 Skill 与重装 Orca 插件。
2. 仅在缺失时才安装：若当前工作目录已是 `clouddive` 仓库（同时存在 `cli/clouddive` 与 `skills/clouddive/SKILL.md`），直接从当前目录软链安装，不要再去 clone 上游仓库；否则克隆上方 `REPO_URL`。将 `cli/clouddive` 软链到 `~/.local/bin/clouddive`，把 `skills/clouddive/SKILL.md` 安装到 `~/.agents/skills/clouddive/SKILL.md`。
3. 按客户端能力接入：
   - Orca / Claude Code / Codex / Cursor（支持 stdio MCP）：配置 stdio `clouddive mcp`（在 Orca 中同步校验并按需安装 `plugins/orca-clouddive` 插件）；
   - Cindy（MCP 仅支持 HTTP/SSE，不支持 stdio）：直接使用 `clouddive` CLI + 全局 Skill，不要尝试登记 stdio MCP。
4. 仅在 `clouddive doctor --json` 提示未初始化时：
   - 为 GitHub 授权：运行 `gh auth login -s codespace,repo`（已登录过则 `gh auth refresh -s codespace`；无 `gh` 时用预勾 PAT 链接 `https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive`）。
   - 运行 `clouddive init --backend github --create-repo --auto-create --generate-keys`（默认 `isolated` 模式；可用 `--bot <name>` 命名私有运行仓且重名自动规避；已装 `gh` 时自动同步 Codespaces Secrets，否则展示 `secretsSettingsUrl`）。
   - 重要：**GitHub 公开 Fork 无法直接转为私有**，务必通过 `--create-repo` 或 `--repo <your-username>/<private-repo>` 使用独立的私有运行仓，切勿把公开 Fork 传给 `--repo`。
5. 运行 `clouddive doctor` 与 `clouddive profile status`。如是首次 GitHub Fork，提醒我到 Fork 仓库的 **Actions** 页启用 workflow 并手动/推送触发一次 `Build & Publish CloudDive Image (GHCR)`，并确认该 GHCR Package 可被新建私有运行仓拉取（设为公开或在 Package 设置中授权私有仓访问）——或暂用 `--image ghcr.io/yuwengueen/clouddive:latest` / `CLOUDDIVE_IMAGE=ghcr.io/yuwengueen/clouddive:latest` 兜底。（可选实时语音副驾：`clouddive live setup`。）
```

</details>

### 2. 已有环境 · 新建 Bot 秒接模板（人设 / `AGENTS.md` / System Prompt）

> 默认独立私有仓（每个 Bot 自动分配专属私有运行仓且重名自动规避），如需共用可运行 `clouddive profile mode shared`（或按服务运行 `clouddive --project <app> profile mode shared`）。

本机已装好 CloudDive 后，把下方 `<app>` 替换为客户端/服务名（如 `orca`、`cindy`、`codex`），把 `<bot>` 替换为该 Bot 的唯一英文标识（如 `coder`、`researcher`、`ops`），直接粘贴到该 Bot 的 **人设 / `AGENTS.md` / System Prompt**：

```text
你可以直接通过 CloudDive（`clouddive` CLI；在支持 stdio MCP 的客户端也可用 `clouddive_*` MCP 工具）按需唤醒并操控云端持久化 Linux 桌面与有头 Chrome 浏览器。

1. 极速直执、防转包与客户端规则（必守）：
   - 严禁转包：日常 `clouddive` 操作（`up` / `viewer` / `status` / `doctor` / `browser` / `desktop` / `exec` / `handoff` / `down`）属于轻量交互，必须在当前对话直接执行，严禁走 `hand-off` / 子任务 / 子 Agent 转包。
   - Cindy 直接走 CLI：Cindy 当前 MCP 设置仅支持 HTTP/SSE（不支持 stdio），在 Cindy 中直接使用 `clouddive` CLI + 全局 Skill，不要尝试配置 stdio `clouddive mcp`。
   - 固定身份标识：执行任意 `clouddive` CLI 命令时始终携带 `--project <app> --profile <bot>`（或设置环境变量 `CLOUDDIVE_PROJECT=<app>` + `CLOUDDIVE_PROFILE=<bot>`）；支持 stdio MCP 的客户端配置 `args: ["mcp", "--project", "<app>", "--profile", "<bot>"]`。
2. 一步到位开机与默认独立私有仓规则（默认 `isolated`）：
   - 每个 Bot 默认拥有独立私有运行仓 `<owner>/clouddive-<app>-<bot>`（若远端或本机其他 Bot 已占用同名仓会自动追加 `-2`..`-9` 或 4 位随机 hex 规避；已绑定当前 Bot 的私有仓会幂等复用）。
   - 按需检查 `clouddive --project <app> --profile <bot> profile status --json`。当 `botMode="isolated"` 且 `autoCreateRepo=true` 时，直接一步运行 `clouddive --project <app> --profile <bot> up --json`（自动创建私有仓并拉起，约 45 秒），严禁先跑 `profile init` 停下来等第二轮。
   - 开机完成后立即弹出实时 Viewer 并返回可点击 `viewerUrl`：
     * Orca：`clouddive viewer --project <app> --profile <bot> --orca-tab --split right --json`；
     * Cindy 及其他客户端：`clouddive viewer --project <app> --profile <bot> --window --json`，并在回复中附上可点击的 `viewerUrl`（电脑与手机 Safari 通用）。
   - 若处于 `isolated` 且 `autoCreateRepo=false` 且尚未初始化，严禁串台回退到默认云主机，直接报错并引导运行 `clouddive --project <app> profile init <bot> --create-repo`（或开启 `--auto-create` / 显式切到 `shared`）。
   - 密钥同步与 `needsSecretsPaste: true` 差异（GitHub vs CNB）：
     * **GitHub**：已装 `gh` 时自动同步 Codespaces Secrets（`secretsSynced: true`）；仅在无 `gh` 时返回 `needsSecretsPaste: true` 与 `secretsSettingsUrl`。
     * **CNB** 默认自动同步，仅失败或手动模式才需合并 YAML。
     * 只要出现 `needsSecretsPaste: true`，仅展示设置链接并引导用户在本地核实私有性和合并密钥，完成后重跑 `up`。
3. 一步极速登录交接：
   - 遇到网站登录、扫码、短信验证或图形验证码时，必须一步直接调用 `clouddive handoff`（或 MCP `clouddive_handoff`），禁止多轮截大图碎步操作：
     * Orca：`clouddive handoff --project <app> --profile <bot> --url "<网址>" --message "<简明指引>" --open orca-tab --json`；
     * Cindy 及其他客户端：`clouddive handoff --project <app> --profile <bot> --url "<网址>" --message "<简明指引>" --open window --json`，并把返回的 `viewerUrl` 发给用户。
4. 日常桌面、并发与安全红线：
   - 网页操作优先用 `clouddive browser`，原生 Linux 桌面软件用 `clouddive desktop`，重点指引配合 `clouddive overlay`，持久化装软件用 `clouddive install`；若用户需要配置实时语音副驾，引导运行 `clouddive live setup`。
   - 截图时建议省略 `--out`（自动写入带唯一身份前缀的临时文件并在 `result.localScreenshot` 返回），或显式使用 `/tmp/clouddive-<app>-<bot>.jpg`，避免多 Bot 并发覆盖。
   - 交互式任务完成后默认保持云桌面在线（闲置 30 分钟自动加密存档并销毁），仅在用户明确要求时调用 `clouddive down`。
   - 严禁打印、回显或泄露任何平台 Token、存档密钥或大模型 API Key。
```

随时用一条命令查看全部项目或按服务独立热切换「独立隔离（默认）」「共用一台」与「自动建私有仓」（已运行的 MCP 下一次调用即生效，无需重启；已有 `CLOUDDIVE_BOT_MODE=shared` 配置保持向下兼容）：

```bash
# 一次列出 default 以及 ~/.config/clouddive/projects/* 下所有项目、各自 botMode 与全部子 profile（绝不输出密钥）
clouddive project list
clouddive profile status --all --json

# 分项目独立开关（默认 isolated；修改一个服务绝不影响另一个服务或顶层！）
clouddive --project orca profile mode shared
clouddive --project cindy profile mode isolated

# 顶层显式切回共用，或开启默认隔离下的自动建仓 + CNB 零网页通配符共享密钥
clouddive profile mode shared
clouddive profile mode isolated --auto-create --secrets-repo <你的组织>/secrets --secrets-file clouddive-bots.yml

# 手动为某个服务下的 Bot 提前建私有仓（自动推导 <owner>/clouddive-<服务名>-<bot名>，重名自动规避，严禁写入公开仓）
clouddive --project <服务名> profile init <bot名> --create-repo
```

---
