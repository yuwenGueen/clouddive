<p align="center"><a href="README.md">English</a> · <strong>简体中文</strong></p>

<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/clouddive-dark.svg">
    <img src="docs/brand/clouddive.svg" width="164" alt="CloudDive">
  </picture>
</h1>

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
   - 若返回 `needsSecretsPaste: true`，把返回的 `secretsFileUrl` 与 YAML 片段展示给我以便一次性粘贴。切勿把公开仓传给 `--repo`。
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
   - 运行 `clouddive init --backend cnb --create-repo --auto-create --generate-keys`（默认 `isolated` 模式；CNB 组织名 = `https://cnb.cool/<这里>/clouddive` 的第一段，不是用户名/昵称；按需加 `--owner <your-org>`、`--bot <name>` 且重名自动规避，或加 `--secrets-file clouddive-bots.yml` 复用通配符密钥）。切勿把公开 Fork 传给 `--repo`；若返回 `needsSecretsPaste: true`，展示返回的 `secretsFileUrl` 与 YAML 片段以便一次性粘贴。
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
     * **CNB**：已配通配符共享 `secretsFile`（如 `clouddive-bots.yml` + 本机 `shared-secrets.env`）时零点击自动同步（`secretsSynced: true`）；按 Bot 独立密钥或首次配置通配符时返回 `needsSecretsPaste: true`、`secretsFileUrl` 与 3 行 YAML 片段。
     * 只要出现 `needsSecretsPaste: true`，将返回的 `secretsSettingsUrl` / `secretsFileUrl` 与片段展示给用户，待填入一次后重跑 `up`。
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

## 为什么做 CloudDive？

平时让 AI Agent 帮你上网查资料、登录后台、跑脚本或操作桌面软件，经常会遇到几个头疼问题：

- **抢电脑**：本地浏览器自动化一来，鼠标焦点被抢、窗口乱跳，你根本没法同时干别的；
- **离不了本机**：合上电脑盖子或出门只带手机时，没法随时派活，也没法顺手帮 AI 扫个登录码；
- **常驻云主机太贵**：租一台 24 小时挂着的云桌面，绝大多数时间都在吃灰白花钱；
- **临时容器用完就忘**：普通沙箱一关机，网站登录态、自己装的工具和工作区文件全没了。

**CloudDive 的解法很简单**：同一份开源基础镜像同时兼容 **[CNB (`cnb.cool`)](https://cnb.cool) 国内免费工作区** 与 **[GitHub Codespaces](https://github.com/features/codespaces) 海外免费工作区**，通过 `--backend cnb`（默认）或 `--backend github` 一键切换，全部 `search` / `browser` / `desktop` / `overlay` / `handoff` / `viewer` / `live` 命令与 18 个 MCP 工具零差异复用。平时 **0 实例、0 常驻月租**；要用时约 **35~60 秒**按需拉起一台完整的 Linux 桌面（默认 `1280×800`，支持 `--resolution` 配置），自动从你自己的私有 Release 解密恢复 Chrome 登录态、软件工具和文件；用完直接销毁，或放着不管 **闲置 30 分钟自动加密存档并销毁实例**。

---

## CNB 国内免费方案 vs GitHub Codespaces 海外免费方案

| 对比维度 | CNB 后端（`--backend cnb`，默认） | GitHub Codespaces 后端（`--backend github`） |
| :--- | :--- | :--- |
| **网络与访问区域** | 国内直连极速（适合访问国内网站、飞书、微信/企微生态） | 海外原生节点（可选 `SoutheastAsia` / `WestUs2` / `WestEurope` 等，适合访问海外站点与 API） |
| **免费额度参考** | CNB 免费个人云原生开发额度 | GitHub Free 每月 **120 核小时**（默认 2 核 `basicLinux32gb` 可用 **60 小时/月**）+ **15 GB** 免费存储 |
| **默认机器规格** | 既有仓沿用 `.cnb.yml` 中的 `cpus`（新建仓默认 4 核；`--cpus` 仅在值变化时无损局部修改 `runner.cpus`；注意 8c = 2×、16c = 4× 4 核核时消耗） | 2 核 `basicLinux32gb`（支持 `--machine` / `--cpus` / `--location`；`--machine` 优先，`--cpus` 动态查询 `/codespaces/machines` 并含静态回退；120 核小时/月 ≈ 2c 60h、4c 30h、8c 15h、16c 7.5h） |
| **公开基础镜像源** | `docker.cnb.cool/yuwen-gueen/clouddive:latest`（Fork 目录内自动推导为 `docker.cnb.cool/<slug>:latest`） | `ghcr.io/yuwengueen/clouddive:latest`（Fork 后自带 GitHub Actions 自动构建，Fork 目录内自动推导） |
| **加密状态存档** | 私有 CNB 仓库 Release（`state-store`） | 私有 GitHub 仓库 Release（`state-store`），同一 `CLDVGCM1` AES-256-GCM 加密格式 |
| **密钥注入方式** | 私有 CNB 密钥仓（`allow_slugs` 白名单） | 私有 GitHub 仓库 `Settings -> Secrets -> Codespaces` |
| **关机与防计费机制** | `clouddive down` 先存档再停机并删记录；闲置 30 分钟容器自驱停机 | `clouddive down` 先存档再 **`DELETE` 直接销毁**（避免停机残留吃满 15GB 免费存储）；闲置 30 分钟容器优先自销毁，无删权时降级停机 |
| **适合人群** | 国内主力日常使用、追求 35 秒极速冷启 | 海外网络访问需求、习惯 GitHub 生态或作为跨区域备用云桌面 |

---

## 核心亮点

- **不占本机、零常驻月租**：云端独立运行，本地电脑合盖或只用手机也能随时派活、随时接管；默认闲置 30 分钟由容器自动完成加密存档并关机销毁，无需本机挂定时任务。
- **20fps WebCodecs H.264 + 4:4:4 高清静止补帧**：内置低延迟视频流引擎，默认 **HD 高清档**（支持一键切换 **SD 省流量**），画面静止约 350ms 自动补发一帧 `yuvj444p` 4:4:4 无损色度清晰静止帧，小号中文字体依然锐利；浏览器不支持 WebCodecs 时自动无感降级 MJPEG 或 noVNC，断线与关机自动冻结最后一帧并弹出磨砂提示卡，绝不闪黑屏。
- **多厂商实时语音 + 视觉内置副驾驶（电脑 & iPhone 同一链接直开 🎙️）**：
  - 实时语音引擎已合并进容器主网关 `:18866`（`WSS /viewer/live`），无需额外起本地服务或暴露新端口；
  - 纯 WebSocket 零重依赖直连 **4+1 路主流实时模型**：**阿里云百炼 Qwen-Omni（国内直连）**、**智谱 GLM-Realtime（国内直连）**、**Google Gemini 4 Live**、**OpenAI Realtime** 及 **Custom 自定义兼容端点**；
  - 在私有密钥仓或 GitHub Codespaces Secrets 配置任意 1 个或多个 Key 后，电脑（Orca 标签页/独立窗）与 **iPhone Safari** 打开云桌面链接即可直接点 **🎙️ 语音** 开麦对话、看屏操作并随时下拉切换厂商；内置全链路防断连自愈（上游 `1000/1001/1005/1006/1011/1012/1013` 与 `go_away` 指数退避最多 5 次重连且稳定 `ready` 10s 自动清零计数、WS 控制帧 Ping + JSON `ping/pong` 双心跳与连续 2 周期失联容错防反代吞帧误杀、前端 `voiceWs` 自动退避重连与语音条一键 **重连** 按钮，遇到 `401` 会话过期立即停止循环并引导一键重新解锁）；未配置 Key 时按钮自动隐藏、零打扰；
  - 也完整保留可选本机模式 **`clouddive live`**，方便只愿把 API Key 留在本机 `127.0.0.1` 的用户。
- **Skydive 桌面动态标注浮层与拟人缓动光标**：通过实时 SSE 通道在视频画面上精准叠加 SVG/HTML 标注——高亮框（`box`）、箭头指引（`arrow`）、顶部步骤说明卡（`callout`）以及支持 **180–360ms 三次缓动滑行（`requestAnimationFrame` 微弧轨迹 + `prefers-reduced-motion` 自动降级）**、光标旁防溢出极简微标签与柔和淡蓝点击光晕波纹的 AI 虚拟光标。日常 `browser` 交互（`click`/`fill`/`type`/`hover`/`select`/`scroll` 及 `batch` 各步在未传 `--intent` 时）克制地仅呈现滑行光标 + 3~12 字微标签，告别顶部横幅与大红框遮挡网页，同时完整保留显式 `--intent`、`open`/`new_tab` 导航轻提示、显式 `POST /overlay` 与 `handoff` 警告条；并支持 3 层按需静默：容器环境变量 `CLOUDDIVE_AUTO_OVERLAY=0`、单次调用 `--quiet`（API `quiet`/`no_overlay`、MCP `quiet: true`）与 Viewer 端 `?overlay=0` / `localStorage` 开关（始终保留 `handoff` 人工接管警告条）。
- **Viewer 内置独立 AI 自然语言对话框 + 全工具多步 ReAct 引擎（`viewer-chat.mjs` + `chat-agent.mjs` + `chat-secrets.mjs`）**：点击顶部 HUD 的 **对话** 按钮（或侧栏第 1 个 Tab **AI 对话**，侧栏默认保持收起）即可直接用自然语言指挥云桌面，内置文字与步骤卡片交错流式排版（有序 `segments` 同时保留向后兼容的 `content`/`steps`）、**紧凑单行可折叠步骤徽章**与**对话底部实时计时运行胶囊**（脉冲圆点 + 实时步进摘要如 `批量操作浏览器 · 4/12 · 点击「美食」` + 实时秒表 `M:SS` + 一键停止，任务完成自动收起；严格零 `innerHTML` 防 XSS）、15s SSE 心跳保活、断流自动同步最新历史与手动停止区分、复用完整 `web_search` / `browser` / `exec` / `desktop` / `overlay` / `control` 工具集（单轮硬上限 12 次迭代防死循环，`AbortController` 随时中断，发新指令自动接管闲置人工控制权、执行中途遇点击/双按 `Esc` 立即 `409/125` 急停且绝不抢外部 `handoff` 等待）、可选附带当前 640p 桌面截图（`attachScreen`）及纯内存有界 40 条对话历史（绝不落盘 `/workspace` 或 Release）。支持 8 大 OpenAI 兼容供应商自动发现（`qwen`、`deepseek`、`ark`、`zhipu`、`openai`、`gemini`、`openrouter`、`custom`），兼容标准 `OPENAI_BASE_URL` / `OPENAI_API_BASE`（支持 userinfo 脱敏与本地 `127.0.0.1`/`localhost` 无鉴权 LiteLLM / One-API / Ollama 网关自动发现），三层优先级（`内存覆盖 > CLOUDDIVE_CHAT_* > 外部通用 LLM Key`），内置**带实时搜索的快捷模型下拉选择器**（点击当前模型胶囊调用 `GET /viewer/chat/models` 拉取上游 `/v1/models` 列表、内置 30s 缓存与一键刷新，失败平滑回退预设推荐，底部支持手动输入任意模型 ID 回车直切且完整保留既有 `baseUrl`/`apiKey`/`visionModel`），界面与接口永不回显明文（仅显示 `****1234` 脱敏尾号），并支持三档保存模式（`仅本次内存生效` / `独立私有 Secret 仓与文件`自动补齐 `.cnb.yml` `imports:` / `公共私有 Secret 文件`无损合并），写入任何 CNB Secret 仓前强校验 `visibility === "private"`（公开仓硬性 `403` 拒绝）。同步提供本机 CLI 命令 **`clouddive chat setup`**（支持 `--scope independent|shared|local` 与 `--apply-live` 经 Bearer `POST /chat/config` 免重启热推）、**`clouddive chat status`** 与 **`clouddive chat logs` / `chat history`**（经 Bearer `GET /chat/history` 一键排查时间线与工具步骤）。
- **Viewer 大屏并排分屏停靠模式（`left | right | overlay`）、无重启热切分辨率与按需远程音频回传**：点击顶部 HUD 的 **对话** 或 **工具** 按钮（默认收起）打开毛玻璃侧栏。视口宽度 `>= 1024px` 时默认启用 **并排分屏停靠（左聊右屏 `dock-left`，一键切换「停靠左侧 / 停靠右侧 / 浮层覆盖」并记忆到 `localStorage`，支持拖拽分隔条调宽，`< 1024px` 窄屏/手机自动回落浮层）**，云桌面 100% 自适应缩放绝不被遮挡，HUD 始终居中于画布上方，并由 `ResizeObserver` 实时同步指针与 Skydive 标注坐标零偏差。内置 **AI 对话**、**文件**（严格限制在 `/workspace` 根目录内防穿越/防符号链接逃逸、一键下载、拖拽/选择上传默认限 100 MiB、新建文件夹、安全重命名、弹窗二次确认删除及安全只读文本/光栅图片预览，SVG/HTML 一律按纯文本返回源码防 XSS）、**剪贴板**（云端 ↔ 本机双向 UTF-8 剪贴板同步 `GET/POST /viewer/clipboard` 及 Bearer `/clipboard`，支持写入并触发 `Ctrl+V` 与接管模式 `Ctrl/Cmd+C` 一键拉取提示）、**终端**（复用 `shell-runner.mjs` 与 `env-policy.mjs` 脱敏环境的受限 `/viewer/exec`）与 **设置 / 状态**（基于 `Xtigervnc` + `xrandr` 的无重启热切分辨率预设 `1280×800` / `1440×900` / `1600×900` / `1920×1080` / `1920×1200` / `2560×1440` 与「适配窗口」一键切换，不支持时自动退回 `Xvfb + x11vnc` 只读提示；基于 PulseAudio `clouddive_sink` → `WSS /viewer/audio` → Web Audio API `viewer-audio.mjs` 的按需桌面声音回传开关，默认静音、零收听零采集开销，开启实时语音副驾时自动静音防回声啸叫；本浏览器/服务端自动标注开关；空闲自动交还控制权开关（默认 60s，经 `POST /viewer/preferences` 热切换）；及镜像版本/短 SHA/构建时间、显示后端、安全模式、音频就绪、持久/临时模式、Dock、时区、语言、脱敏代理与健康状态）。全部 `/viewer/*` HTTP 与 WebSocket 接口均受 `viewerAuthorized` 保护且绝不暴露 `CLOUDDIVE_API_TOKEN`。
- **原生临时 / 嵌入式镜像模式（`CLOUDDIVE_EPHEMERAL=1`）、可选非 root 降权加固与桌面环境参数化**：外部 CNB / Docker 仓库可直接 1 行嵌入启动官方镜像（`CLOUDDIVE_EPHEMERAL=1 CLOUDDIVE_API_TOKEN=... clouddive-boot`），无需手写假存档脚本、无需 `CLOUDDIVE_ARCHIVE_KEY` 或平台 Token，自动跳过远端恢复与上传同时保留网关鉴权；可选开启 `CLOUDDIVE_DROP_PRIVILEGES=1` 后，所有桌面进程（X Server、D-Bus、PulseAudio、Openbox/tint2/fcitx5、Chrome、websockify、automation daemon）及 `/exec`、`/viewer/exec`、`xclip`、`xdotool`、`xrandr`、`ffmpeg` 子进程均经 `setpriv --no-new-privs` 降权至 uid `1000` 普通用户 `clouddive` 运行（默认 `0`，确保 CNB、Codespaces 与 DinD 外部嵌入零回归）；同时原生支持显示后端（`CLOUDDIVE_DISPLAY_BACKEND=auto|xtigervnc|xvfb`）、远程音频（`CLOUDDIVE_AUDIO=1|0`）、`CLOUDDIVE_HIDE_DOCK=1`、`TZ`/`CLOUDDIVE_TZ`、`CLOUDDIVE_LANG` 及 `CLOUDDIVE_PROXY`（强制脱敏）。
- **零摩擦接管、两层智能自动接管与一键 `clouddive handoff` 极速登录交接**：
  - 需要你扫码登录、输密码或过验证码时，Agent 只需**一次调用** `clouddive handoff`（或 MCP `clouddive_handoff`），自动完成开机、打开目标网页、弹出指引提示、打开或复用画面、移交控制权并进入等待；
  - 你随时可以在画面上**直接点击/输入**或**连按两下 `Esc`** 毫秒级抢回控制权（立即中断 AI 操作并返回 `HTTP 409`）；
  - 随手点画面接管后即使忘了点 **`Return to Agent`**，在 Viewer 内发新对话/新语音轮次会自动接管一次并弹轻提示，空闲无键鼠操作 60s（`CLOUDDIVE_AUTO_RETURN_MS`，抽屉「设置」可一键开关）也会自动交还给 AI——同时**执行途中点画面/双按 `Esc` 仍毫秒级 `409/125` 急停**，且**外部 `clouddive handoff` 等待期间（`waitingCount > 0`）绝不误抢权**；
  - 显式登录交接完成后点击画面底部醒目的脉冲按钮 **`✓ Done · Return to Agent`**（或按 `Alt+Shift+R`），毫秒级唤醒等待中的 Bot 自动继续往下执行，不用再回聊天框打字催促。
- **完整可持久化 Linux 桌面**：基于 Debian 12 Bookworm 打造的轻量完整桌面壳——`openbox` 窗口管理器（正常可切换的最大化 Chrome + 右键应用菜单）、深色 `tint2` 任务栏、`xfce4-terminal` 终端、`pcmanfm` 文件管理器、`mousepad` 编辑器、`fcitx5` 中文拼音输入法（`Ctrl+Space` 切换）；通过流式 `AES-256-GCM (CLDVGCM1) + zstd` 加密存档与 **Chromium 白名单清单模型（Allowlist Manifest）** 持久化：
  - Chrome 关键登录态与持久化数据（`Local State`、`Cookies` / `Network/Cookies`、`Login Data`、`Web Data`、`Preferences` / `Secure Preferences`、`Bookmarks`、`Local Storage`、`Session Storage`、限额 `IndexedDB`、会话与扩展存储，天然跳过庞大缓存目录，归档更小更快）；
  - `/workspace` 工作区文件；
  - `/workspace/.clouddive/local/bin` 用户自装便携工具（自动加入 `PATH`）；
  - `/workspace/.clouddive/config` 桌面软件配置；
  - `/workspace/.clouddive/packages.txt` 声明式软件包（用 `clouddive install apt:... pip:... npm:...` 安装后，下次重建容器开机后台自动补装，重启不丢软件）。
- **手机端开箱即用**：手机浏览器打开实时画面自动适配刘海与底部安全区（四边零裁切），顶部控制栏默认折叠成右上角极简胶囊；支持**一键 90° 横屏铺满**（竖屏画面面积放大 2.5 倍以上，触控点击与滑动滚动方向精确对齐），在 iOS Safari / 微信 / WebView 中自动隐藏无效全屏按钮，切横屏或切换画质后自动收起菜单；自带底部快捷按键栏（`Esc / Enter / ⌫ / Tab / 粘贴或输中文 / 🎙️ 语音 / 2x 缩放平移 / 横屏 / PgUp / PgDn`），手机登录网站、输中文验证码、语音指挥同样顺手。
- **零依赖单文件 CLI + 18 工具 MCP + 通用 Skill + 可选 Orca 插件**：
  - 本地 CLI 仅依赖 Python 3 标准库，单文件直接运行，同时内置标准 JSON-RPC 2.0 `stdio` MCP Server（共 18 个 `clouddive_*` 工具，含 `clouddive_web_search`）与通用 [`skills/clouddive/SKILL.md`](skills/clouddive/SKILL.md)；
  - 提供独立弹窗（`--window`）、Orca 内嵌分屏页（`--orca-tab`）、无边框嵌入协议（`?embed=1`）以及可选的 Orca 右侧栏插件（`plugins/orca-clouddive/`）。
  - > **说明**：实时语音模型与 Orca 插件均**完全可选**。不配置任何模型 API Key、不安装插件时，CloudDive 的全部核心云桌面、高清流、标注、接管与持久化能力均 100% 独立可用。

---

## 整体架构与公私仓安全隔离

```mermaid
flowchart LR
    subgraph Local["本机 / 手机浏览器 / AI Agent 客户端"]
        CLI["clouddive CLI 与 stdio MCP（18 个工具）"]
        CFG["本机配置 ~/.config/clouddive（0600 权限）"]
        BROWSER["电脑 / iPhone Safari 同一 HTTPS 链接（画面 + 内置 🎙️ 语音）"]
        LIVE["可选：本机 clouddive live（127.0.0.1:18867，Key 仅留本机）"]
    end

    subgraph Public["公开开源仓（不含任何个人数据）"]
        IMG["公开基础镜像：CNB Docker / GHCR（ghcr.io/{owner}/clouddive:latest）"]
    end

    subgraph Private["你自己的私有仓库（CNB 私有仓 或 GitHub 私有仓）"]
        SEC["私有密钥（CNB 密钥仓 allow_slugs 或 GitHub Codespaces Secrets）"]
        GW["单端口鉴权网关 :18866（内存控制状态机 + Node X11 输入桥接 + WSS 视频流 + SSE 标注 + WSS /viewer/live）"]
        DESK["X11 :99 完整 Linux 桌面，默认 1280×800（UDS JSON-RPC 2.0 自动化守护 + Openbox + tint2 + fcitx5 + Chrome）"]
        REL["私有 Release: state-store（CNB / GitHub Releases，CLDVGCM1 AES-256-GCM + zstd 加密存档）"]
    end

    CFG -. "读取配置与 Token" .-> CLI
    CLI -- "HTTPS Bearer :18866" --> GW
    BROWSER -- "HTTPS + WSS（画面 + 内置语音）" --> GW
    LIVE -. "本机转发工具调用" .-> GW
    IMG -- "拉取纯净基础环境" --> GW
    SEC -- "注入网关 Token / 存档密钥 / 可选实时语音 Key" --> GW
    GW -- "严格剥离全部密钥后派生子进程" --> DESK
    DESK <-- "开机解密恢复 / 关机或闲置加密上传" --> REL
```

### 公私仓严格隔离原则

> **重要安全提示**：公开仓只放开源代码与纯净空镜像；你的个人 Cookie、网站登录态、工作区文件和密钥**必须保存在你自己的私有仓库（私有 CNB 仓库/密钥仓 或 私有 GitHub 仓库/Codespaces Secrets）中**，切勿将任何私密存档或密钥写入公开仓库！

| 组件 | 存放位置 | 包含内容 | 安全边界 |
| :--- | :--- | :--- | :--- |
| **公开代码与基础镜像** | 公开仓库（CNB / GitHub + GHCR） | 源码、`Dockerfile`、`.github/workflows/build-image.yml`、桌面默认配置、CLI/MCP、测试与文档 | 零密钥、零个人存档、零隐私痕迹；任意 Fork 均可自动构建自己的 GHCR 镜像 |
| **个人运行仓** | **你自己的私有 CNB 或 GitHub 仓库**（如 `<组织或用户名>/my-clouddive`） | CNB 放 `.cnb.yml`；GitHub 放 `.devcontainer/devcontainer.json`，及私有 `state-store` Release | 仅本人/授权成员可访问；最多保留最近 3 份加密快照 |
| **加密存档文件** | 私有运行仓的 `state-store` Release | Chromium 白名单持久化数据、`/workspace`、`.clouddive/local`、`.clouddive/config`、`packages.txt` | 流式 `CLDVGCM1` 加密（PBKDF2-SHA256 20 万次迭代 + AES-256-GCM），恢复异常时自动写 `restore-failed` 保护远端旧档不被覆盖 |
| **访问凭证与实时模型密钥** | **CNB 私有密钥仓 / GitHub Codespaces Secrets** + 本机 `0600` 文件 | `CLOUDDIVE_API_TOKEN`、`CLOUDDIVE_ARCHIVE_KEY`、`CNB_TOKEN` / `GITHUB_TOKEN` / `GH_TOKEN` / `CLOUDDIVE_GH_TOKEN`，以及可选的 8 类大模型 API Key | 统一策略模块 `env-policy.mjs` 在向 `/exec`、Chrome、桌面应用、UDS 自动化守护进程与 `packages.py` 派发子进程前强制剥离全部 CNB/GitHub/Codespaces 凭据、CNB/IDE 注入凭证（`ACC_PRODUCT_CONFIG*`、`CODEBUDDY_TOKEN`）及 8 类模型 Key；`/viewer/live/providers` 仅返回厂商元数据，绝不返回任何 Key 明文或前缀 |

---

## 3 分钟快速上手

> **零基础 3 步交互向导**：装好本机 CLI 后，直接在终端运行 **`clouddive init`** 即可进入 3 步新手向导——第 1 步选平台（`1=cnb` 国内免费 / `2=github` 海外 Codespaces 免费 60h/月），第 2 步直给创建 Token 链接或自动探测 `gh` 并做轻量只读验活（含检查 GitHub `X-OAuth-Scopes`），第 3 步自动生成强随机密钥。配置完成后随时可运行 **`clouddive doctor`**（或 `clouddive doctor --json`）一键只读体检。

### 方案 A：CNB 国内免费后端（默认 `--backend cnb`）

#### 第 1 步：创建你自己的私有 CNB 运行仓、私有密钥仓与 `CNB_TOKEN`

1. 在 [CNB (`cnb.cool`)](https://cnb.cool) 新建一个**私有仓库**作为你的个人云桌面运行仓，例如 `<你的组织>/my-clouddive`。
2. 复制本仓库的 [`template/.cnb.yml`](template/.cnb.yml) 到你的私有仓库根目录 `.cnb.yml`，将其中 `imports:` 的地址改成你自己的私有密钥文件地址。
3. 在你自己的私有密钥仓库（如 `<你的组织>/secrets`）中，参考 [`template/secrets.example.yml`](template/secrets.example.yml) 新建 `clouddive.yml`，并将 `allow_slugs` 改成 `["<你的组织>/my-clouddive"]`（如需手机/电脑直接开麦语音副驾驶，可在此文件按注释补充任意 1 个或多个实时模型 Key）。
4. 打开 CNB Token 创建直达页 [`https://cnb.cool/profile/token`](https://cnb.cool/profile/token) 生成 `CNB_TOKEN`（已对照 `api.cnb.cool/swagger.json` 核实；CNB Token 页面暂不支持 URL 参数预勾选）：
   - **最小必勾权限**：`repo-basic-info:r`（读仓库与私有性校验）、`repo-code:rw`（读写 `.cnb.yml`）、`repo-release:rw`（加密存档 Release 读写）、`repo-cnb-trigger:rw`（启停云桌面与查构建状态/日志）、`repo-cnb-detail:r`（获取访问地址）、`repo-cnb-history:r`（查构建历史）、`account-engage:rw`（列出/停删云桌面与探测顶层组织）
   - **自动建私有仓必勾（`--create-repo` / `--auto-create` 需要）**：额外勾选 `group-resource:rw`
   - **可选**：`account-profile:r`（仅旧接口回退 `GET /user` 时需要；`GET /user/token/introspect` 为零 scope）
   - **使用范围**：选择**「全部资源」**或**「指定目标组织（Group）」**（勿选 `none` 仅公开资源或单个仓库）
   - CNB 组织名 = `https://cnb.cool/<这里>/clouddive` 的第一段（不是用户名/昵称）。

#### 第 2 步：安装本机 CLI、初始化 CNB 配置并运行 `doctor` 体检

CloudDive CLI 是单文件 Python 3 脚本，**零第三方依赖**，macOS / Linux 开箱即用：

```bash
# 从 CNB 克隆（国内推荐），或从 GitHub 克隆
git clone https://cnb.cool/yuwen-gueen/clouddive.git
# git clone https://github.com/yuwenGueen/clouddive.git

mkdir -p ~/.local/bin
ln -sf "$(pwd)/clouddive/cli/clouddive" ~/.local/bin/clouddive

# 确保 ~/.local/bin 在 PATH 中，检查版本
clouddive --version

# 初始化 ~/.config/clouddive/{config.env, secrets.env (0600)}
# 方式 1（推荐）：自动创建独立私有运行仓 + 推送 .cnb.yml + 生成密钥（需 CNB Token 勾选 group-resource:rw）
clouddive init --backend cnb --owner <你的组织> --create-repo --auto-create --generate-keys
# 方式 2：绑定已有私有仓
# clouddive init --backend cnb --repo <你的组织>/my-clouddive --generate-keys
# 方式 3：直接运行交互式 3 步新手向导（仓库留空直接回车即可引导自动建私有仓）：
# clouddive init

# 一键只读体检（校验配置、CNB /user/token/introspect 权限与资源范围及 /user 回退、secrets.env 0600 权限与本机依赖，绝不打印密钥）
clouddive doctor
```

将终端输出的 `CLOUDDIVE_API_TOKEN` 和 `CLOUDDIVE_ARCHIVE_KEY` 填入第 1 步的私有密钥文件 `clouddive.yml` 即可完成绑定。

---

### 方案 B：GitHub Codespaces 海外免费后端（`--backend github`）

#### 第 1 步：准备 GitHub 授权，并选择自动建私有仓（推荐）或手动准备

> **一步省心方式（推荐）**：安装 CLI 并完成下方 `gh` 授权后，直接运行 `clouddive init --backend github --create-repo --auto-create --generate-keys`，CLI 会自动新建独立**私有** GitHub 仓（如 `<你的用户名>/clouddive-default` 或通过 `--bot <name>` 命名，重名自动规避）、写入带解析镜像的 `.devcontainer/devcontainer.json`，并通过 `gh` 自动同步 `CLOUDDIVE_API_TOKEN` 与 `CLOUDDIVE_ARCHIVE_KEY` 到 Codespaces Secrets，可跳过下方手动步骤 1、2、4。

1. 在 GitHub 独立新建一个**私有仓库**，例如 `<你的用户名>/my-clouddive`（切勿直接复用公开 Fork 仓——**GitHub 公开 Fork 无法直接转私有**）。
2. 复制本仓库根目录的 [`.devcontainer/devcontainer.json`](.devcontainer/devcontainer.json) 到你的私有仓库 `.devcontainer/devcontainer.json`（默认使用公开镜像 `ghcr.io/yuwengueen/clouddive:latest`；若你 Fork 了本仓库，`Build & Publish CloudDive Image (GHCR)` 会推送 `ghcr.io/<owner>/<repo>:latest`（改名亦匹配），在 Fork 目录内 CLI 会自动推导）。
3. 准备 GitHub 鉴权（必含 **`repo`** 与 **`codespace`** 两个权限）：
   - **推荐（已装 `gh` CLI）**：执行 `gh auth login -s codespace,repo`（已登录过则执行 `gh auth refresh -s codespace` 补权）；
   - **无 `gh` CLI（一键预勾权限 PAT 直达链接）**：打开 [`https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive`](https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive)，页面已自动预勾 `repo` 与 `codespace`，生成后复制即可。
4. 进入该私有仓库 **Settings → Secrets and variables → Codespaces**，添加以下 Repository Secrets：
   - `CLOUDDIVE_API_TOKEN`：网关访问 Bearer Token（由下方 `clouddive init` 生成）
   - `CLOUDDIVE_ARCHIVE_KEY`：加密存档主密钥（由下方 `clouddive init` 生成）
   - 可选 `CLOUDDIVE_GH_TOKEN`：若希望容器闲置 30 分钟时具备 `DELETE` 自销毁权限（默认内置 `GITHUB_TOKEN` 仅能读写当前仓 Release 与停机），可补充一个带 `codespace` + `repo` 权限的 PAT；
   - 可选实时语音 Key：`DASHSCOPE_API_KEY` / `ZHIPU_API_KEY` / `GEMINI_API_KEY` / `OPENAI_API_KEY` 等。

#### 第 2 步：安装本机 CLI、授权 `gh`、初始化 GitHub 后端并运行 `doctor` 体检

```bash
# 如尚未安装本机 CLI，可从 GitHub 或 CNB 克隆并建立软链
git clone https://github.com/yuwenGueen/clouddive.git
# 或：git clone https://cnb.cool/yuwen-gueen/clouddive.git
mkdir -p ~/.local/bin
ln -sf "$(pwd)/clouddive/cli/clouddive" ~/.local/bin/clouddive

# 1. 重要：为本机 GitHub CLI 授权 codespace + repo 权限（默认 gh 登录不含 codespace scope！）
gh auth login -s codespace,repo
# （若已登录过 gh，直接补权：gh auth refresh -s codespace）
# （若未装 gh，请打开预勾权限 PAT 直达链接：https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive）

# 2. 初始化 GitHub 后端配置
# 方式 1（推荐）：自动创建独立私有运行仓 + 写 .devcontainer + gh 自动同步 Codespaces Secrets
#   （默认 isolated 模式；可用 --bot <name> 命名私有仓，如 <user>/clouddive-<name>；省略 --auto-create 仅手动逐个建仓）
clouddive init --backend github --create-repo --auto-create --generate-keys
# 方式 2：绑定已有私有仓（切勿填入公开 Fork 仓，CLI 会以 SECURITY REFUSAL 拒绝）
# clouddive init --backend github --repo <你的用户名>/my-clouddive --generate-keys
# 如同时使用 CNB 与 GitHub，可用 CLOUDDIVE_CONFIG_DIR 区分配置目录，互不干扰：
# CLOUDDIVE_CONFIG_DIR=~/.config/clouddive-gh clouddive init --backend github --repo <你的用户名>/my-clouddive --generate-keys

# 3. 一键只读体检（自动校验配置、GitHub /user 验活 + X-OAuth-Scopes 是否含 codespace/repo、0600 权限与本机依赖）
clouddive doctor
```

若未使用 `gh`（或采用手动绑定已有仓），将生成的 `CLOUDDIVE_API_TOKEN` 和 `CLOUDDIVE_ARCHIVE_KEY` 填入第 1 步的 GitHub Codespaces Secrets（使用 `--create-repo` 且本机有 `gh` 时会自动同步），随后即可一键唤醒：

```bash
# 按需创建 2 核 basicLinux32gb Codespace（吃满免费 60 小时/月），支持 --machine 与 --location 覆盖
clouddive up --backend github
# 指定亚太节点、机型 SKU 或核数/分辨率示例（分辨率为启动期生效）：
# clouddive up --backend github --location SoutheastAsia --machine basicLinux32gb
# clouddive up --backend github --cpus 4 --resolution 1920x1080

# 用完立即存档并直接 DELETE 销毁 Codespace（释放存储，不占每月 15GB 免费上限）
clouddive down --backend github
```

> **GitHub Codespaces 防踩坑提示**：
> 1. **`gh` 权限范围**：若 `clouddive up --backend github` 或 `--create-repo` 返回 `HTTP 401/403`（或 `clouddive doctor` 提示缺少权限），请先运行 `gh auth refresh -s codespace`（或 `gh auth login -s codespace,repo`），或使用预勾权限 PAT 链接 [`https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive`](https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive)。
> 2. **GitHub Fork 必读**：① **GitHub 公开 Fork 无法直接转私有**，务必通过 `--create-repo` 或单独新建私有运行仓（将公开 Fork 传给 `--repo` 会触发 `SECURITY REFUSAL`）。② 首次 Fork 如要使用自建 GHCR 镜像（`ghcr.io/<owner>/<repo>:latest`），需到 Fork 仓库的 **Actions** 页启用 workflow 并手动/推送触发一次 **`Build & Publish CloudDive Image (GHCR)`**，并确认该 GHCR Package 可被新建私有运行仓拉取（设为公开或在 Package 设置中授权访问），或暂用 `--image ghcr.io/yuwengueen/clouddive:latest` / `CLOUDDIVE_IMAGE=ghcr.io/yuwengueen/clouddive:latest`。
> 3. **15GB 存储防爆**：GitHub Free 每月免费存储仅 15GB，停机但未删除的 Codespace 仍持续计入磁盘占用；CloudDive 的 `clouddive down` 会先将加密快照上传至私有 GitHub Release 再**直接 `DELETE` 销毁实例**（除非显式传入 `--keep-record`）。
> 4. **端口公开与安全鉴权**：`.devcontainer/devcontainer.json` 与 `boot.sh` / `clouddive up` 会将 `:18866` 端口设为 `public`，以便本机 CLI 与手机 Safari 直连；该端口全程受强随机 `CLOUDDIVE_API_TOKEN` Bearer 鉴权 + 30 分钟短效 HMAC URL 分享票据保护（打开或解锁后自动换发 12 小时滑动续期 `HttpOnly` 会话 Cookie，经 `POST /viewer/session/refresh` 保活），未经鉴权或已过期请求一律返回 `401`。

---

### 第 3 步（双后端完全通用）：开机、看画面、派活与持久化

```bash
# 1. 按需唤醒云端 Linux 桌面（约 35~60 秒就绪，自动解密恢复上次状态与软件）
clouddive up
# 可选规格/分辨率覆盖（按需传递，默认 1280x800；运行中实例改配不强重启，需 down 后再 up 生效）：
# clouddive up --cpus 8 --resolution auto   # 预设：1280x800 / 1440x900 / 1600x1000 / 1920x1080 / 1920x1200 / 2560x1440，或 640..3840 x 480..2160 偶数 WxH

# 2. 直接展开实时高清画面（无需复制外链；若私有密钥已配语音 Key，页面内自带 🎙️ 一键开麦）
clouddive viewer --window                  # 弹出无地址栏原生感独立小窗
clouddive viewer --orca-tab --split right  # 在 Orca 内嵌分屏标签页中直接打开

# 3. 打开网页或启动任意 Linux 桌面软件
clouddive browser open "https://example.com"
clouddive desktop launch "xfce4-terminal --working-directory=/workspace"
clouddive desktop launch "pcmanfm /workspace"

# 4. 需要人工登录/扫码/过验证码时：一条命令极速接管并等待自动续跑
clouddive handoff --url "https://example.com/login" --message "请完成登录后点击底部 Done 按钮" --open window --json

# 5. 安装常用软件并持久化（容器销毁重建后开机自动恢复）
clouddive install apt:htop pip:rich

# 6. 用完立即存档关机（或者直接不管，闲置 30 分钟自动存档销毁）
clouddive down
```

---

### 方案 C：本地 Docker / 自建服务器（10 秒一键体验）

想在本机或自建服务器零配置快速体验完整 CloudDive 桌面与实时流？直接使用仓库根目录内置的 [`docker-compose.yml`](docker-compose.yml)（默认拉取 `ghcr.io/yuwengueen/clouddive:latest`、仅绑定 `127.0.0.1:18866`、`shm_size: 1gb`、本地持久化命名卷挂 `/workspace`、内置 `healthcheck` 与 `CLOUDDIVE_EPHEMERAL=1`）：

```bash
# 1. 使用 Docker Compose 一键启动（传入至少 16 位强随机 Token，或写入同目录 .env）
export CLOUDDIVE_API_TOKEN="$(openssl rand -hex 24)"
docker compose up -d
# 国内推荐改用 CNB 公开镜像源：
# CLOUDDIVE_IMAGE=docker.cnb.cool/yuwen-gueen/clouddive:latest docker compose up -d

# 或使用 `docker run` 一行体验：
docker run -d --name clouddive --init --shm-size=1g \
  -p 127.0.0.1:18866:18866 \
  -v clouddive-workspace:/workspace \
  -e CLOUDDIVE_EPHEMERAL=1 \
  -e CLOUDDIVE_IDLE_TIMEOUT_MS=0 \
  -e CLOUDDIVE_API_TOKEN="$CLOUDDIVE_API_TOKEN" \
  ghcr.io/yuwengueen/clouddive:latest \
  /bin/bash -lc '/usr/local/bin/clouddive-boot && tail -f /tmp/clouddive/server.log'

# 2. 获取 30 分钟签权 Viewer 链接（在浏览器打开返回的 viewerUrl 即可操作）
curl -fsS -X POST http://127.0.0.1:18866/viewer-ticket \
  -H "Authorization: Bearer ${CLOUDDIVE_API_TOKEN}"
```

---

## 实时语音 + 视觉副驾驶（4+1 路纯 WebSocket，支持手机直开）

CloudDive 内置共享多厂商实时语音+视觉引擎，支持两种使用模式，按你的隐私与设备习惯任选（也可同时使用）：

### 支持的 5 路纯 WebSocket 厂商

| 厂商 ID | 平台与网络 | 默认模型 | 环境变量 | 默认音色 | 采样率（入 / 出） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`qwen`** | 阿里云百炼 通义千问 Qwen-Omni-Realtime（**国内直连**） | `qwen3.8-omni-flash-realtime` | `DASHSCOPE_API_KEY` | `Tina` | 16kHz / 24kHz |
| **`glm`** | 智谱 AI GLM-Realtime（**国内直连**） | `glm-realtime-air` | `ZHIPU_API_KEY` | `tongtong` | 16kHz / 24kHz |
| **`gemini`** | Google Gemini 4 Live（v1beta BidiGenerateContent） | `gemini-4-live` | `GEMINI_API_KEY` | `Aoede` | 16kHz / 24kHz |
| **`openai`** | OpenAI Realtime API（兼容 GA & Beta 事件） | `gpt-realtime` | `OPENAI_API_KEY` | `alloy` | 24kHz / 24kHz |
| **`custom`** | 任意兼容 OpenAI Realtime 协议的自定义端点 | `CLOUDDIVE_LIVE_MODEL` | `CLOUDDIVE_LIVE_WS_URL` + 可选 `CLOUDDIVE_LIVE_API_KEY` | `alloy` | 24kHz / 24kHz |

> **关于火山引擎豆包 SeedRealtime 的调研说明**：经核查官方实时对话文档，其 WebSocket 通道采用自定义二进制协议帧与多组应用鉴权头，且主要面向纯语音对话，多模态实时视频流仍强依赖重型 RTC SDK。为保持 CloudDive 零重依赖与极简镜像体积，暂未强塞 RTC SDK，优先原生支持上述 5 路轻量纯 WebSocket 实时多模态协议。

### 一键语音配置向导：`clouddive live setup`

直接运行 3 步交互向导（或非交互参数）即可一次性完成 **本机 (`local`)**、**云端内嵌 (`cloud`)** 或 **双端 (`both`)** 语音配置，全程隐藏输入且 stdout/JSON 绝不回显任何密钥明文：

```bash
# 交互式 3 步向导（TTY）：
#   1) 展示 4+1 厂商（标明中国大陆直连推荐阿里云百炼 Qwen 3.8、海外推荐 Google Gemini 4 Live）及各家官方 API Key 直达链接
#   2) 确认默认音色/模型并通过 getpass 隐藏输入密钥（支持直接回车跳过仅输出指引）
#   3) 按 target 落地：无损更新本机 config.env & 0600 secrets.env，并输出 CNB 占位符 YAML / GitHub `gh secret set` 指引
clouddive live setup

# 非交互脚本化配置（密钥经 stdin 管道传入，绝不留在命令行参数与历史记录中）
printf '%s' "$DASHSCOPE_API_KEY" | clouddive live setup --provider qwen --voice Tina --target both --api-key-stdin --json

# GitHub Codespaces 后端：通过 `gh secret set --app codespaces --repo <repo>` 的 stdin 管道一键安全同步云端密钥
printf '%s' "$GEMINI_API_KEY" | clouddive live setup --backend github --provider gemini --target both --api-key-stdin --sync-github

# 随时用只读体检核查语音配置（非阻塞：未配置记为 info，绝不影响纯云桌面体检通过）
clouddive doctor --json
```

### 麦克风与操作回执

- Mac 优先使用内置麦克风并避开 iPhone 连续互通麦克风。首次打开新子域名（权限为 `prompt` 且设备名未解锁）时正常弹出浏览器授权框，授权后立刻锁定非 iPhone 的 Mac 内置麦克风（若初始轨道误落到 iPhone 立即停轨重选）。仅在网站权限被阻止（`denied`）时提示点「复制设置地址」去 Chrome 设置改为允许；回到页面自动重检，收到真实音频后才显示「聆听中」。可手选其他本地输入，选择只保存在当前网站。静音会释放麦克风。
- 云端和本机窗口都会单独显示工具执行状态。工具报错会立刻回传给模型，便于在多步任务中自然说明并换方法纠错；仅在用户接管（`409/125` handoff）时停止同轮后续调用。页面跳转导致只读查询失败时可自动重试一次。执行回执只代表该步骤的结果，请以页面确认最终业务状态。
- 千问报告 300 秒无响应时进入休眠。未静音时网页仍在本地检测声音，可以开口、输入文字或点「继续」建立新会话。停止语音可完全关闭麦克风。重连不回放旧操作，图片解码异常时会暂时切换为纯语音。

### 模式一：云端内置语音（推荐，电脑与 iPhone Safari 同一链接直接点 🎙️）

1. 运行 `clouddive live setup --target cloud`（或 `both`），按当前后端自动拿到精确的 **CNB 密钥文件直达链接与占位符 YAML 模板**（自动感知 `CLOUDDIVE_SECRETS_REPO` 与 `CLOUDDIVE_SECRETS_FILE`）或通过 `--sync-github` 同步 **GitHub Codespaces Secrets**；也可参考 [`template/secrets.example.yml`](template/secrets.example.yml) 手动填写。
2. 唤醒云桌面后，无论在电脑浏览器、Orca 内嵌分屏页还是 **iPhone Safari** 打开同一个 `clouddive viewer` 链接：
   - 顶部 HUD 与手机底部快捷栏会自动出现 **🎙️ 语音** 按钮与厂商切换下拉框；
   - 点击 **🎙️ 语音** 即在用户点击手势内同步解锁音频上下文（深度适配 iOS Safari `AudioWorklet` + `ScriptProcessorNode` 自动降级），立即开始边看画面边说话指挥 AI 操作浏览器/桌面；
   - 对话中随时可在下拉框切换厂商（例如从 `qwen` 切到 `glm` 或 `gemini`），自动无缝重连并适配采样率；
   - 说话打断模型（VAD `interrupted`）瞬间清空音频播放队列；活跃语音交互期间自动续命防闲置误关机；
   - 所有实时模型 Key 仅由 `:18866` 网关进程在内存中用于建立出站 WSS，向 `/exec` 终端、Chrome 与全部桌面子进程派发前**强制剥离**，云端终端与网页绝对不可见。

#### 语音会话调试

实时语音内存脱敏调试记录现已**默认开启**（如需默认关闭，可在容器或本机设置环境变量 `CLOUDDIVE_LIVE_DEBUG=0` / `false` / `no` / `off`）。建立语音连接后，Viewer 与本机面板中的「调试日志」会自动同步为勾选态；你可随时取消勾选停止当前会话记录，或在断开前点击「导出本次」「清空本次」。记录包含可用的转写、文字指令、模型回复（`blocked` 表示被网关拦截）、工具调用摘要、耗时与失败类别；全程严格仅驻留进程内存——绝不输出到 stdout、绝不落盘到 `/workspace`、绝不进入加密存档——不含原始音视频、工具输入值或完整网页，并经 `redactText` / `safeArgs` 自动脱敏。分享导出文件前请复核内容。

在云端网关上可通过 `clouddive live debug` 查看或控制实时语音调试日志（需网关 Bearer 鉴权；原 `clouddive logs --voice ...` 继续兼容保留）：

```bash
# 打印最近 100 条脱敏文本时间线（默认动作 show）
clouddive [--project <服务>] [--profile <bot>] live debug
clouddive live debug show --limit 200 --session <ID> --json

# 查询状态、开启/预约记录、关闭当前在线会话记录、清空内存缓存
clouddive live debug status [--json]
clouddive live debug on
clouddive live debug off
clouddive live debug clear
```

单次会话最长记录 30 分钟，进程内存中最多保留 60 分钟且跨会话上限 600 条，服务重启即清空。

### 模式二：本机 `clouddive live`（Key 严格留在本机 `127.0.0.1`）

如果你希望模型 API Key 完全不放进云端密钥仓、只保留在自己电脑内存中，先跑一次 `clouddive live setup --target local`，之后直接运行 `clouddive live` 即可自动加载当前有效 `config.env` / `secrets.env` 中的 `CLOUDDIVE_LIVE_*` 与对应厂商 Key（当前 shell 显式环境变量与命令行参数始终优先于文件）：

```bash
# 1. 一次配置（无损写入本机 config.env 与 0600 secrets.env，保留原有全部 Token）
clouddive live setup --target local

# 2. 直接启动（自动继承已保存的厂商、音色与本机 Key）
clouddive live --window

# 也可随时通过环境变量或命令行参数临时覆盖：
clouddive live --provider glm --window
clouddive live --provider gemini --voice Aoede --window
clouddive live --provider custom --ws-url "wss://your-host/v1/realtime" --model "your-model" --window
```

本机启动 `http://127.0.0.1:18867` 双栏界面（未显式指定 `--port` 且 `18867` 被占用时，自动顺序探测 `18868..18920` 空闲端口并在 stderr 打印实际端口；显式 `--port` 冲突时明确报错）：左侧嵌入 `?embed=1` 云桌面，右侧支持厂商下拉热切换、麦克风采集、文字指令与实时工具日志。

---

## 容器运行参数、3 层静默标注、轻工具抽屉与临时嵌入模式

### 容器环境变量参数化

| 环境变量 | 默认值 | 说明与安全约束 |
| :--- | :--- | :--- |
| `CLOUDDIVE_EPHEMERAL` | `0` | 设为 `1`/`true`/`yes`/`on` 启用原生临时/嵌入式模式：仍强制校验 `CLOUDDIVE_API_TOKEN`（网关不裸奔），跳过 `CLOUDDIVE_ARCHIVE_KEY` 与 `CNB_TOKEN`/`GITHUB_TOKEN` 检查及远端恢复；`POST /save`、闲置自动关机存档与 `endstage-save.sh` 安全跳过上传并返回 `{"ok":true,"skipped":true,"reason":"ephemeral"}`。 |
| `CLOUDDIVE_AUTO_OVERLAY` | `1` | 设为 `0`/`false`/`off`/`none` 关闭 `/browser` 与 `/desktop` 的自动弹字、AI 光标与目标高亮框，但完整保留显式 `POST /overlay` 与 `handoff` 警告条；支持运行期通过 `POST /viewer/preferences` 热切换。 |
| `CLOUDDIVE_AUTO_RETURN_MS` | `60000` | 人工接管态下无键鼠操作自动交还控制权给 AI 的阈值毫秒数（默认 60s；设为 `0`/`off`/`false` 关闭，正数钳位于 `5000..3600000`）；外部 `clouddive handoff` 等待期间（`waitingCount > 0`）绝不生效，支持运行期在 Viewer「设置」或经 `POST /viewer/preferences` 热切换。 |
| `CLOUDDIVE_HIDE_DOCK` | `0` | 默认桌面配备居中自适应宽度的现代深色半透明圆角浮空 Dock（`tint2rc`，`rounded = 14`、`panel_shrink = 1`，绝不覆盖用户已持久化的自定义配置）；设为 `1`/`true`/`yes`/`on` 启动时无损更新为 `autohide = 1`（设为 `0` 恢复 `autohide = 0`）。 |
| `CLOUDDIVE_TZ` / `TZ` | *（UTC）* | 严格校验合法 IANA 时区（如 `Asia/Shanghai`、`America/New_York`、`UTC`）并透传至桌面会话、`/exec` 与 Chrome；非法字符串自动忽略。 |
| `CLOUDDIVE_LANG` | `C.UTF-8` | 兼容 `zh_CN.UTF-8`、`en_US.UTF-8`、`zh-CN`、`en-US` 等写法，自动映射到桌面 `LANG`（清除冲突的 `LC_ALL`）与 Chrome `--lang=`。 |
| `CLOUDDIVE_PROXY` | *（空）* | 校验 `http://`、`https://`、`socks5://`、`socks5h://`（防参数注入），透传至 Chrome（`--proxy-server=` + 回环绕过 `127.0.0.1;localhost;::1`）及必要代理变量；使用 `socks5://` / `socks5h://` 时自动为 Chrome 补加 `--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1, EXCLUDE localhost` 实现 DNS 防泄漏（不影响 HTTP/HTTPS 及直连）。任何日志、`/status`、`/viewer/state` 强制脱敏为 `scheme://***@host:port`。 |
| `CLOUDDIVE_CDP_IDLE_DETACH_MS` | `45000` | 人工接管 / `handoff` 或浏览器空闲超过该毫秒数且无在途请求时，自动调用 `browser.detach` 释放 Playwright CDP 连接（绝不关闭 Chrome；`0`/`off` 关闭空闲断开；下次调用毫秒无缝重连）。 |
| `CLOUDDIVE_DISPLAY_BACKEND` | `auto` | 显示服务后端：`auto`（默认优先 `Xtigervnc`，单进程监听 `:99` 与本地回环 RFB `:5900` 并支持 `xrandr` 无重启热切分辨率，不可用时自动退回 `Xvfb + x11vnc`）、`xtigervnc` 或 `xvfb`。热切路由为 `POST /viewer/resolution`（Viewer 鉴权）与 `POST /resolution`（Bearer 鉴权）；`xvfb` 下优雅返回 `501` 与 `restartRequired: true`。 |
| `CLOUDDIVE_DROP_PRIVILEGES` | `0` | 可选非 root 降权加固：设为 `1` 且容器以 root 启动时，通过 `setpriv` 将 X Server、D-Bus、PulseAudio、Openbox/tint2/fcitx5、Chrome、websockify、automation daemon 与 `/exec`、`/viewer/exec`、`xclip`、`xdotool`、`xrandr`、`ffmpeg` 子进程降权至 `CLOUDDIVE_DESKTOP_USER` 运行；默认 `0` 保证现有 CNB / Codespaces / DinD 场景零回归。 |
| `CLOUDDIVE_DESKTOP_USER` | `clouddive` | 开启降权后的目标非 root Linux 用户名（镜像已预建 uid `1000` `clouddive`、`/home/clouddive`、`/bin/bash`），严格正则校验。 |
| `CLOUDDIVE_ALLOW_SUDO` | `0` | 为 `0` 且开启降权时，降权执行附带 `setpriv --no-new-privs` 锁死 setuid 提权，并清理该用户的 sudoers 授权。 |
| `CLOUDDIVE_AUDIO` | `1` | 幂等启动 headless PulseAudio 与虚拟声卡 `clouddive_sink`（导出无敏 `PULSE_SERVER` / `PULSE_SINK`），支持按需通过 `WSS /viewer/audio` 回传声音并在 PulseAudio 断开或 `ffmpeg` 异常退出时自动触发带冷却节流的 `ensure-audio` 自愈重连（零观看者不启动 `ffmpeg`，0% 额外 CPU）；设为 `0`/`false`/`off` 可关闭。 |
| `CLOUDDIVE_LIVE_DEBUG` | `1` | 默认为每个新实时语音会话开启纯内存脱敏调试记录（上限 600 条、单次 30 分钟 / 保留 60 分钟，绝不写 stdout、不落盘 `/workspace`、不进加密存档）；设为 `0`/`false`/`no`/`off` 可关闭默认记录。 |
| `SEARXNG_URL` / `TAVILY_API_KEY` | *（空）* | `POST /web-search`（`clouddive search`、MCP `clouddive_web_search` 与实时语音 `web_search`）的可选上游搜索源，按 `SEARXNG_URL` → `TAVILY_API_KEY` → 零配置国内直连 Bing（`cn.bing.com`）→ `www.bing.com` 自动降级；`TAVILY_API_KEY` 经 `env-policy.mjs` 强制剥离，不进桌面与 `/exec` 子进程。 |
| `CLOUDDIVE_CHAT_*` / `OPENAI_BASE_URL` | *（自动）* | Viewer 内置「AI 对话」独立配置与密钥环境变量（`CLOUDDIVE_CHAT_PROVIDER`、`CLOUDDIVE_CHAT_API_KEY`、`CLOUDDIVE_CHAT_BASE_URL`、`CLOUDDIVE_CHAT_MODEL`、`CLOUDDIVE_CHAT_VISION_MODEL`、`CLOUDDIVE_CHAT_SECRETS_REPO`、`CLOUDDIVE_CHAT_SECRETS_FILE`），优先级：内存覆盖 > `CLOUDDIVE_CHAT_*` > 外部通用 LLM Key（`DASHSCOPE_API_KEY` / `DEEPSEEK_API_KEY` / `ARK_API_KEY` / `ZHIPU_API_KEY` / `OPENAI_API_KEY` / `GEMINI_API_KEY` / `OPENROUTER_API_KEY`）；同时兼容标准 `OPENAI_BASE_URL` / `OPENAI_API_BASE`（仅允许 `http://`/`https://` 且自动脱敏 userinfo）作为 `openai` 默认 `baseUrl`（支持本地回环 `127.0.0.1`/`localhost` 无鉴权 LiteLLM / One-API / Ollama 网关自动发现）；敏感密钥已完整纳入 `env-policy.mjs` 剥离列表，桌面 Chrome、终端、`/exec`、`/viewer/exec` 均读不到，绝不落盘 `/workspace` 或进 Release。 |
| `CLOUDDIVE_KEEP_ALIVE` / `CLOUDDIVE_IDLE_SHUTDOWN` | `30m` / `1` | `CLOUDDIVE_KEEP_ALIVE` 支持时长字符串（`30m`、`1h`、`2h`、`6h`、`12h`、`45s` 或整数毫秒），当 `CLOUDDIVE_IDLE_TIMEOUT_MS` 未设或为 `auto` 时自动换算并对齐 CNB `keepAliveTimeout` 与容器闲置关机时间；设 `CLOUDDIVE_IDLE_SHUTDOWN=0`（`false`/`off`）则关闭容器闲置自动关机。 |
| `CLOUDDIVE_START_URL` | *（空）* | 可选：Chrome 启动后自动打开的初始网址（仅允许 `http://` 或 `https://`，严格防注入，上限 2048 字符；在 `/status`、`/viewer/state` 与日志中脱敏为 `origin + pathname`，绝不暴露 query 敏感参数）。 |
| `CLOUDDIVE_VIEWER_UPLOAD_MAX_BYTES` | `104857600` | `POST /viewer/files/upload` 单文件大小上限（默认 100 MiB，可配）。 |
| `CLOUDDIVE_VIEWER_SESSION_TTL_MS` | `43200000` | 浏览器 `clouddive_viewer` `HttpOnly` 会话 Cookie 有效期毫秒数（默认 12 小时；`POST /viewer-ticket` 签发的 URL 分享票据仍保持 30 分钟短效安全边界）。运行期通过 `POST /viewer/session/refresh`（不重置 `idleMs`）及活跃 Viewer 请求自动滑动续期，已过期 Cookie 严格返回 `401` 绝不续命。 |

### CNB 网页自定义按钮（Web Trigger）、4 分组临时调参与 `GET /` 口令解锁页

CloudDive 原生内置 **CNB 仓库页「执行 ▾」自定义按钮**、4 分组可折叠临时调参表单，以及零外链深色 **`GET /` 口令解锁页**（`POST /viewer/login` 采用 `timingSafeEqual` + 单 IP 纯内存防爆破限流 + `Path=/` `HttpOnly` Cookie，刷新 `/` 自动 `302` 直达 `/viewer/index.html`，且 Bearer-only 接口绝不接受 Viewer Cookie）：

- **公开主仓（`.cnb/web_trigger.yml` + `.cnb.yml`）**：
  - **「启动 CloudDive 云桌面（临时体验直开）」**（`onlyPreview: true`、监听 `8686`、仅公开体验流水线强制开启 `CLOUDDIVE_EPHEMERAL=1` + `CLOUDDIVE_DEMO_AUTO_CLAIM=1`，严禁在任何私有仓模板中开启）：`CLOUDDIVE_API_TOKEN` 留空时，启动阶段自动在内存中生成 32 位高熵随机强口令（绝不落盘、绝不进日志），首个打开预览页 `/` 的浏览器将经 `POST /viewer/demo-claim` 0 点击一次性自动解锁签发 `Path=/` `HttpOnly` Cookie 并立即上锁（`GET`/`HEAD` 健康探针绝不误消耗名额）；也可主动填入 ≥16 位自定义口令关闭自动认领、改走手动口令解锁，并按需调整 4 分组临时参数。
  - **「手动构建并发布 CloudDive 镜像」**：一键触发构建、容器自检并推送最新基础镜像。
- **私有运行仓（`template/.cnb/web_trigger.yml` + `template/.cnb.yml`）**：
  - 通过 `clouddive init --backend cnb --create-repo` 或 `profile init --create-repo` 新建私有 CNB 仓时，会自动在同一次提交中写入带 `imports: &clouddive_imports` 锚点的 `.cnb.yml`、`.cnb/web_trigger.yml` 与 `.cnb/api_trigger.yml`。
  - 提供 **「启动 CloudDive 云桌面（浏览器直开）」**（`8686` 仅预览）与 **「启动 CloudDive 云桌面（完整模式 · 含 CLI/Agent + WebIDE）」**（`18866` 完整模式）两个按钮，自动安全复用私有 Secret（表单绝不暴露口令输入框），完整支持 4 分组临时调参（含 `CLOUDDIVE_CHAT_PROVIDER="auto"` 与 `CLOUDDIVE_LIVE_PROVIDER="auto"` 自动探测）。
  - **已有私有 CNB 仓一键无损补齐**（先强校验目标仓 `visibility === "private"`，保留原有自定义 `cpus`/`image`/`imports`/`env` 与注释）：
    ```bash
    # 先预览变更（不提交不推送）
    clouddive [--project <服务>] [--profile <bot>] profile sync-triggers --dry-run
    # 一键无损补齐 `&clouddive_imports` 锚点、触发流水线与 `.cnb/{web,api}_trigger.yml`
    clouddive [--project <服务>] [--profile <bot>] profile sync-triggers
    ```

### 外部 CNB / Docker 仓库 1 行嵌入启动示例（临时模式）

无需绕开 `boot.sh` 或手写假存档脚本，直接通过镜像内置入口 `/usr/local/bin/clouddive-boot` 一行拉起完整带鉴权云桌面：

```bash
# 在外部 CNB 流水线或任意 Docker 容器中启动（CLOUDDIVE_API_TOKEN 至少 16 位强随机字符）：
CLOUDDIVE_EPHEMERAL=1 CLOUDDIVE_API_TOKEN="replace-with-random-token-16plus" \
  CLOUDDIVE_HIDE_DOCK=1 CLOUDDIVE_TZ="Asia/Shanghai" CLOUDDIVE_LANG="zh_CN.UTF-8" \
  CLOUDDIVE_IDLE_TIMEOUT_MS=0 clouddive-boot
```

### 3 层静默自动标注与 Viewer 可折叠工具抽屉

- **第 1 层（容器 / 服务端）**：启动时设置 `CLOUDDIVE_AUTO_OVERLAY=0`，或在运行中调用 `POST /viewer/preferences`（`{"autoOverlay": false}`）动态切换；显式 `POST /overlay` 与 `handoff` 警告条始终保留。
- **第 2 层（单次调用）**：CLI 支持 `clouddive browser ... --quiet` 与 `clouddive desktop ... --quiet`；MCP `clouddive_browser` / `clouddive_desktop` 支持可选布尔字段 `quiet: true`；HTTP `POST /browser` 与 `POST /desktop` 支持 `quiet: true`（及兼容别名 `no_overlay: true`）。
- **第 3 层（Viewer 浏览器侧）**：支持 URL 参数 `?overlay=0`（经过票据重定向自动保留）与 `localStorage` 记忆，或在抽屉「设置 / 状态」Tab 一键切换；关闭时隐藏普通自动标注/光标，始终保护 `handoff` 人工接管警告条不被误伤。
- **轻量 Web 工具抽屉**：默认完全收起，不影响极简桌面流与手机横屏体验；点击 HUD **工具** 按钮（或点击分辨率胶囊）从右侧滑出毛玻璃面板（前端已零构建拆分为 `viewer-drawer.mjs`、`viewer-overlay.mjs` 与 `viewer-audio.mjs`，严格登记于 `CLIENT_VIEWER_MODULES` 显式白名单，完整阻断键鼠/滚轮穿透到 X11，按 `Esc` 收起并恢复焦点），包含 **文件**（`GET /viewer/files`、`POST /viewer/files/upload`、`GET /viewer/files/download`、`POST /viewer/files/mkdir`、`POST /viewer/files/rename`、`DELETE /viewer/files`、`GET /viewer/files/preview`）、**剪贴板**（`GET/POST /viewer/clipboard` 及 Bearer `/clipboard`，支持 `xsel` 兜底、写入并粘贴 `Ctrl+V` 与接管模式 `Ctrl/Cmd+C` 一键拉取提示）、**终端**（`POST /viewer/exec`，复用 `env-policy.mjs` 脱敏环境与有界超时/输出）与 **设置**（基于 `Xtigervnc` + `xrandr` 的无重启热切分辨率预设与「适配窗口」、默认静音的按需远程音频开关与语音副驾防啸叫联动、标注开关、镜像版本/短 SHA/构建时间、显示后端、降权安全模式与运行健康状态）四个 Tab。运行 `clouddive status` 时也会自动检测远端 `/health` 版本信息，镜像版本缺失或落后于本地 CLI 时给出清晰非阻塞升级提醒。

---

## 日常常用命令速查

| 场景 | 命令示例 | 说明 |
| :--- | :--- | :--- |
| 初始化（3 步向导 / 自动建私仓） | `clouddive init`（交互向导）<br>`clouddive init --backend cnb --create-repo --auto-create --generate-keys`<br>`clouddive init --backend github --create-repo --auto-create --generate-keys` | 3 步新手向导或一键初始化；支持 `--create-repo`（自动建私有仓并推送引导文件，重名自动规避）、`--bot`/`--name`、`--owner`、`--image`、`--cpus`、`--resolution`、`--auto-create`、`--secrets-file` |
| 一键只读体检 | `clouddive doctor` / `clouddive doctor --json`（支持 `--project` / `--profile` / `--mode`） | 体检配置初始化、CNB/GitHub Token 只读验活与 `X-OAuth-Scopes`（`codespace`/`repo`）、`CLOUDDIVE_API_TOKEN`、`secrets.env` `0600` 权限、本机依赖及非阻塞可选 `voice` 状态（绝不打印密钥） |
| 多服务 / 多 Bot 隔离与自动建仓 | `clouddive [--project <服务>] profile mode shared\|isolated [--auto-create] [--secrets-file clouddive-bots.yml]`<br>`clouddive [--project <服务>] profile init <bot> --create-repo`<br>`clouddive [--project <服务>] [--profile <bot>] profile sync-triggers [--dry-run]`<br>`clouddive project list` / `profile status --all` | 二级 `--project` + `--profile` 唯一命名空间（如 `<服务>/<bot>` → `clouddive-<服务>-<bot>`），分项目独立开关，自动继承顶层 Token 与 `shared-secrets.env`；`profile sync-triggers` 可为已有私有 CNB 仓一键无损补齐网页「执行 ▾」按钮与临时调参 |
| 开机 / 查看状态 / 关机 | `clouddive up [--cpus <N>] [--resolution default\|auto\|WxH]`（GitHub 另支持 `--machine` / `--location`）<br>`clouddive status` / `clouddive down` | 自动复用运行中实例；显式传 `--cpus`/`--resolution` 仅在变化时无损更新引导文件（CNB `.cnb.yml` / GitHub `devcontainer.json` 的 `containerEnv.CLOUDDIVE_RESOLUTION`），且不强重启运行中实例（8c = 2×、16c = 4× 4 核核时）。在 `Xtigervnc`（默认 `auto`）下也可于 Viewer 设置或 `POST /viewer/resolution` / `POST /resolution` 无重启热切分辨率（`Xvfb` 回退仍为启动期生效）。`down` 先加密存档再彻底销毁（GitHub 直接 `DELETE` 避免占 15GB 免费存储） |
| 手动触发一次加密存档 | `clouddive save` | 不关机，立刻上传最新快照到私有 `state-store` Release |
| 查看实时画面（含内置 🎙️ 语音与工具抽屉） | `clouddive viewer --window` / `--orca-tab --split right` | 支持 `--mode auto\|h264\|jpeg\|novnc`、`?overlay=0` 静默开关、HUD 可折叠 **工具** 抽屉（文件 / 终端 / 设置）与 `--embed` 纯画布模式 |
| 内置 AI 对话配置、状态与日志 | `printf '%s' "$API_KEY" \| clouddive chat setup --provider qwen --scope independent --api-key-stdin [--apply-live] [--json]`<br>`clouddive chat status [--json]`<br>`clouddive chat logs [--limit 20] [--json]`（同义别名：`chat history`） | 配置 Viewer「AI 对话」多步 ReAct 助手（8 供应商），支持写入独立/公共私有 CNB Secret 仓（强校验 `private` 并自动无损补 `.cnb.yml` `imports:`）、GitHub Codespaces Secrets 或本机 `0600` `secrets.env`，支持 `--apply-live` 经 Bearer `POST /chat/config` 免重启热推，并可通过 `chat logs` / `chat history` 经 Bearer `GET /chat/history` 一键排查脱敏时间线、工具耗时/退出码/错误与 `autoTakeover`/`handoff`/`aborted` 标记 |
| 语音副驾配置向导 | `clouddive live setup`（3 步向导）<br>`clouddive live setup --provider qwen\|glm\|gemini\|openai\|custom --target local\|cloud\|both [--api-key-stdin] [--sync-github] [--json]` | 无损写入本机 `config.env` 与 `0600` `secrets.env`，输出 CNB 占位符 YAML 与精确链接，或经 `gh` stdin 安全同步 GitHub Codespaces Secrets（绝不回显明文） |
| 本机独立语音副驾驶 | `clouddive live --window`<br>`clouddive live --provider auto\|qwen\|glm\|gemini\|openai\|custom --window` | 自动加载 `config.env`/`secrets.env` 语音配置与 Key（shell 环境变量优先），API Key 仅留本机 `127.0.0.1`，端口占用自动避让 `18868..18920` |
| 实时语音调试日志 | `clouddive live debug [show\|status\|on\|off\|clear] [--limit N] [--session ID] [--json]` | 查看或控制纯内存脱敏实时语音调试记录（默认开启，设 `CLOUDDIVE_LIVE_DEBUG=0` 可默认关闭；默认输出简洁时间线，`--json` 原样输出接口 JSON） |
| 一键极速登录交接 | `clouddive handoff --url <网址> --message "<提示>" --open orca-tab --json` | 单次调用完成开机、开页、弹提示、复用画面、交权与阻塞等待，用户点交还后毫秒唤醒并自动清浮层 |
| 极速联网搜索 | `clouddive search "<关键词>" [--limit 6] [--quiet] [--json]` | 走网关 `POST /web-search` 免开浏览器直查标题、真实目标 URL 与摘要（SearXNG → Tavily → 国内直连 Bing CN → Bing Global，自动还原 `ck/a` 跳转并滤除广告）；同步开放为 MCP `clouddive_web_search` 与实时语音 `web_search` |
| 浏览器操作 | `clouddive browser open\|snapshot\|click\|type\|wait\|dialog\|fetch\|screenshot ... [--no-context] [--quiet]`<br>`clouddive browser snapshot --scope viewport` · `click --role button --name "登录"`<br>`clouddive browser wait --state hidden --selector ".loading" --url-wait "/dashboard"`<br>`clouddive browser dialog --accept [--prompt-text "..."]` / `--dismiss`<br>`clouddive browser fetch "/api/me" [--method POST --header "X-A: 1" --body '{"k":1}']`<br>`clouddive browser batch --steps '[{"action":"click","role":"button","name":"删除"},{"action":"dialog","accept":true},{"action":"wait","state":"hidden","selector":".spin"}]' [--continue-on-error] [--quiet]` | 通过 Playwright/CDP 驱动云端有头 Chrome，支持**多步 `batch` 本地连跑**（单次最多 40 步，支持串联 `dialog`/`fetch`/条件 `wait`、每步实时拟人光标反馈与秒级 `409/125` 人工急停）、**条件等待 `wait`**（`state="visible"|"hidden"` + `url` 匹配，跨 `iframe` 支持）、**防死锁 JS 原生弹窗捕获与 `dialog` 响应**（`alert`/`confirm`/`prompt` 不卡锁）、**复用登录态页内 `fetch`**（原生 `window.fetch()`、24k 文本截断、二进制仅返元信息、禁 `file://`/`javascript:`/`data:`）、**视口优先 `snapshot --scope viewport`** 与 **无障碍 `role`/`name` 定位器（跨 `iframe` 自动回退）**、**人工接管/空闲按需 `browser.detach`**、崩溃标签页自愈与陈旧锁清理；页面动作默认自动附带精简 `excerpt` 与视口优先 `elements`（`--no-context` / `include_context: false` 可关） |
| 全桌面跨软件 GUI 操作 | `clouddive desktop screenshot --grid --out /tmp/clouddive-<project>-<bot>-grid.jpg`<br>`clouddive desktop click --x 640 --y 400 --intent "点击确认" [--quiet]`<br>`clouddive desktop windows` / `launch "<命令>"` | 操控任意 X11 桌面窗口，自动广播 AI 光标波纹（支持 `--quiet` / MCP `quiet`）；人类一接管立即 `409` 中断保护；省略 `--out` 自动写入唯一临时路径 |
| 屏幕动态标注 | `clouddive overlay box\|arrow\|callout\|cursor\|list\|clear` | 在实时画面叠加高亮框、箭头、步骤条或 AI 光标 |
| 控制权切换与等待 | `clouddive control user\|agent`<br>`clouddive control wait --until agent --timeout 300` | 手动移交/回收控制权，或长轮询等待人类交还 |
| 云端命令与文件传输 | `clouddive exec "<bash 命令>"`<br>`clouddive upload <本地> <远端>` / `download <远端> <本地>` | `/exec` 自动剥离全部密钥；`/workspace/.clouddive/local/bin` 自动在 `PATH` 中 |
| 持久化软件管理 | `clouddive install apt:jq pip:httpx npm:tsx`<br>`clouddive packages list\|remove\|sync` | 写入 `/workspace/.clouddive/packages.txt`，开机后台异步幂等恢复 |
| 存档与构建日志 | `clouddive archives` / `clouddive logs` | 查看私有加密快照列表（CNB / GitHub Releases）与工作区状态日志 |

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

将 [`skills/clouddive/SKILL.md`](skills/clouddive/SKILL.md) 复制到本机统一技能目录（多数主流客户端会自动发现）：

```bash
mkdir -p ~/.agents/skills/clouddive
cp /path/to/clouddive/skills/clouddive/SKILL.md ~/.agents/skills/clouddive/SKILL.md
```

安装后，Agent 会自动掌握 CloudDive 的标准工作流（例如登录验证优先一步调用 `clouddive handoff`，绝不碎步多轮截大图拖慢响应）。

### 2. 配置标准 stdio MCP Server（18 个工具）

在任意支持 **stdio MCP** 的客户端（**Orca、Claude Code、Codex、Cursor、WorkBuddy、T3 Code、OpenClaw** 等）中加入如下配置：

> **Cindy 用户说明**：Cindy 当前 MCP 设置仅支持 **HTTP/SSE（不支持 stdio）**。在 Cindy 中只需安装第 1 节的通用 Skill（`~/.agents/skills/clouddive/SKILL.md`）并直接调用 `clouddive` CLI 即可，无需也不要尝试在 Cindy 中登记 stdio MCP。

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
  - **按 Bot 独立密钥模式（未配置 `CLOUDDIVE_SECRETS_FILE` 时的默认行为）**：通过 `POST /<owner>/-/repos` 创建私有仓，借助用完立即 `finally` 删除的 `0700` 临时 `GIT_ASKPASS` 脚本幂等推送 `.cnb.yml`（指向 `https://cnb.cool/<secrets-repo>/-/blob/main/clouddive-[<project>-]<slug>.yml`），返回 `secretsFileUrl` 与 3 行 YAML，粘贴后再执行 `clouddive [--project <服务名>] up --profile <bot名>` 即可开机。
- **优先级与向后兼容**：显式传入 `CLOUDDIVE_CONFIG_DIR` 环境变量始终最高优先（100% 向后兼容）；其余按 `--mode` > `CLOUDDIVE_BOT_MODE` > `<project_home>/config.env` > `~/.config/clouddive/config.env` > **默认 `isolated`** 解析（未传 `--profile` 的 `default` 主配置继续正常路由；已有 `CLOUDDIVE_BOT_MODE=shared` 配置严格保持共用）。`CLOUDDIVE_AUTO_CREATE_REPO` 默认为 `false`（不静默在 `up` 时建远端仓），可通过 `clouddive init --auto-create` 或 `clouddive profile mode isolated --auto-create` 显式开启。`clouddive profile status --json`、`clouddive status --json`、`clouddive up --json` 与 MCP `clouddive_status` 同步返回 `"project"`、`"profile"`、`"identity"`（如 `"cindy/ops"` 或 `"default"`）与 `"botMode"`。

### 4. Orca 深度集成（内嵌分屏页、新建 Bot 模板与右侧栏插件）

如果你使用 **Orca**，还可以进一步启用内嵌浏览器分屏直出、新建 Orca Bot 一键复制模板与开源右侧栏控制面板插件（`plugins/orca-clouddive/`），详见专门的中文指南：[`docs/orca.md`](docs/orca.md)。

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

本项目基于 **MIT License** 开源，详见 [`LICENSE`](LICENSE)。
