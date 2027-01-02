<p align="center"><a href="README.md">English</a> · <strong>简体中文</strong></p>

<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/clouddive-dark.svg">
    <img src="docs/brand/clouddive.svg" width="164" alt="CloudDive">
  </picture>
</h1>

给你和 AI 助手一台按需启动的 Linux 云桌面。浏览器里直接操作，个人桌面可加密保存登录态、文件和软件。

## Level 0 · 30 秒免安装尝鲜

打开 [CNB 公开仓](https://cnb.cool/yuwen-gueen/clouddive)，点 **执行 → 启动 CloudDive 云桌面（临时体验直开）**。口令留空，首访 0 点击直进桌面。无需本地安装，无需 Token。

临时桌面不存档。看不到按钮？当前仓库仅允许所有者、管理员和开发者执行，可直接用下面的个人桌面。

## Level 1 · 2 分钟搭好个人桌面

**1. 安装 CLI 和全局 Skill**（macOS / Linux，需 Git 和 Python 3）。选一个源即可。

```sh
# 国内 CNB
curl -fsSL https://cnb.cool/yuwen-gueen/clouddive/-/git/raw/main/install.sh | sh
# 海外 GitHub
curl -fsSL https://raw.githubusercontent.com/yuwenGueen/clouddive/main/install.sh | sh -s -- --mirror github
```

**2. 运行 `clouddive init`**。选 CNB，仓库一栏回车，按向导输入 Token。CLI 自动创建运行仓和私有密钥仓，同步成功后 **0 次网页粘贴**。选择 GitHub Codespaces 时可先运行 `gh auth login -s codespace,repo`。

<details>
<summary>CNB Token 勾选清单 · 资源范围选「全部资源」或「指定目标组织」</summary>

打开 [CNB Token 创建页](https://cnb.cool/profile/token)，按分组勾选。

| 分组 | 权限 |
|---|---|
| 仓库 · 基本信息、代码、制品 | `repo-basic-info:r` `repo-code:rw` `repo-release:rw` |
| 仓库 · 云原生构建 | `repo-cnb-trigger:rw` `repo-cnb-detail:r` `repo-cnb-history:r` |
| 账号 · 参与 | `account-engage:rw` |
| 组织 · 自动建仓 | `group-resource:rw`，已有私有仓可跳过 |

仅缺建仓权限时，粘贴已有私有运行仓链接或 slug，并用已有私有密钥仓。默认共享文件允许同组织 `clouddive-*` 仓使用密钥。请仅在可信组织使用。同步失败时先核实目标私有，再按[手动配置说明](docs/reference.zh-CN.md)操作。

</details>

初始化成功后，运行 `clouddive up && clouddive viewer --window` 打开桌面。在 Viewer 齿轮里填入百炼、智谱、OpenAI 或 Gemini 的一把 Key，即可供 AI 对话和 🎙️ 实时语音共用（需开通对应模型）。用完运行 `clouddive down` 保存并关机。

## 单机 Docker 一键启动（自有 VPS / 本地 Linux / macOS）

不用 `git clone`，不用先配 Token，一行 `docker run` 直接拉起单人桌面。CNB 与 GHCR 为完全同一份镜像，默认海外预设（Google + `en_US.UTF-8` + `UTC`），国内加 `-e CLOUDDIVE_REGION=cn` 一键切百度 + 中文 + 上海时区。容器自动在 `/workspace` 外生成持久化口令，按 4 档机型自动适配（`<=4C` 或 `<8 GiB` 自动选 `micro`/`lite` 档：`1280x800`、20fps 上限），闲置 `30m` 自动休眠、访问秒唤醒。

```sh
# 国内 CNB 镜像源（海外换 ghcr.io/yuwengueen/clouddive:latest；国内一键切百度+中文加 -e CLOUDDIVE_REGION=cn）
docker run -d --name clouddive --init --shm-size=1g -p 127.0.0.1:18866:18866 -v clouddive-workspace:/workspace -e CLOUDDIVE_REGION=cn docker.cnb.cool/yuwen-gueen/clouddive:latest

# 查看启动打印的 30 分钟 Viewer 链接，或随时续签新链接
docker logs clouddive
docker exec clouddive clouddive-viewer
```

**同镜像多语言与区域启动参数**（显式参数永远优先于 `CLOUDDIVE_REGION`）：

| 参数 | Docker 默认 | 常用取值 |
| --- | --- | --- |
| `CLOUDDIVE_REGION` | `auto`（海外） | `global`（Google + 英文 + UTC）/ `cn`（百度 + 中文 + 上海） |
| `CLOUDDIVE_TZ`（兼容 `TZ`） | `UTC` | `Asia/Shanghai`、`Asia/Tokyo`、`America/New_York` |
| `CLOUDDIVE_LANG` | `en_US.UTF-8` | 内置 8 种 UTF-8：`en`、`zh`、`zh-TW`、`ja`、`ko`、`fr`、`de`、`es` |
| `CLOUDDIVE_SEARCH_ENGINE` | `google` | `auto`、`google`、`baidu`、`bing`、`duckduckgo` |
| `CLOUDDIVE_VIEWER_LANG` | `auto`（跟浏览器） | `zh` / `en`（网页控制台默认语言，不覆盖用户手动切换） |

需要 Compose 托管（`./docker/deploy.sh up`）、[`docker/Caddyfile.example`](docker/Caddyfile.example) 自动 HTTPS 反代、通用事件 Webhook 通知、完整参数与多语端到端同步说明，或接入本机 CLI / MCP（`clouddive init --backend docker`），见 [全量配置参考](docs/CONFIGURATION.md) 与 [进阶配置](docs/advanced-setup.zh-CN.md)。

## Level 2 · 一句话交给 AI Agent

**CNB**

```text
从 https://cnb.cool/yuwen-gueen/clouddive 接入 CloudDive，使用 CNB。
先读 skills/clouddive/SKILL.md，按需安装并配置当前客户端。
引导我在本机输入 Token，验证私有仓和密钥同步后打开桌面。
```

**GitHub Codespaces**

```text
从 https://github.com/yuwenGueen/clouddive 接入 CloudDive，使用 Codespaces。
先读 skills/clouddive/SKILL.md，复用已有安装和 gh 登录。
为我创建独立私有仓，检查 Secrets 后打开桌面。
```

**已有环境加新 Bot**

```text
按已安装的 CloudDive Skill，给 <项目> 新增名为 <Bot> 的助手。
沿用当前后端，检查隔离模式与自动建仓设置，保留已有配置。
启动对应桌面并打开 Viewer。
```

[全量配置参考](docs/CONFIGURATION.md) · [安装与客户端、多 Bot、命令速查](docs/reference.zh-CN.md) · [完整提示词与 Fork](docs/agent-recipes.zh-CN.md) · [后端、架构与安全](docs/advanced-setup.zh-CN.md) · [语音、运行参数与排障](docs/runtime.zh-CN.md) · [Agent Skill](skills/clouddive/SKILL.md) · [MIT](LICENSE)
