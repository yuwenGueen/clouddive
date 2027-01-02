<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong><br>
  <sub>内置 8 种桌面与浏览器语言：EN · 简体中文 · 繁體中文 · 日本語 · 한국어 · Français · Deutsch · Español</sub>
</p>

<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/clouddive-dark.svg">
    <img src="docs/brand/clouddive.svg" width="164" alt="CloudDive">
  </picture>
</h1>

<p align="center">
  <a href="https://clouddive.app"><img src="https://img.shields.io/badge/Website-clouddive.app-2563eb?style=flat-square" alt="Website"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-10b981?style=flat-square" alt="MIT License"></a>
  <a href="https://clouddive.app/discord"><img src="https://img.shields.io/badge/Discord-Join%20Community-5865F2?style=flat-square&logo=discord&logoColor=white" alt="Discord"></a>
</p>

给你和 AI 助手一台按需启动的真实 Chrome 与 Linux 云桌面。浏览器里直接操作，登录态和文件持久化保存；遇到登录或人工验证 5 秒一键接管，操作完秒还给 AI 续跑。

**3 种运行方式**：① **自部署 Docker & 快捷应用面板**（推荐 · 任意 VPS / 本地 / NAS，支持 Portainer / Coolify / Dokploy / CasaOS / 1Panel，见 [自部署快捷应用指南](docs/quick-deploy.md)） · ② **免费 GitHub Codespaces**（每月 60 小时免费，免服务器） · ③ **免费 CNB 云端工作区**（下方 Level 0/1，国内直连提速）。

## Level 0 · 30 秒免安装尝鲜（CNB 免费云端工作区）

打开 [CNB 公开仓](https://cnb.cool/yuwen-gueen/clouddive)，点 **执行 → 启动 CloudDive 云桌面（临时体验直开）**。口令留空，首访 0 点击直进桌面。无需本地安装，无需 Token。

临时桌面不存档。看不到按钮？当前仓库仅允许所有者、管理员和开发者执行，可直接用下面的个人桌面。

## Level 1 · 2 分钟搭好个人桌面（CNB / GitHub Codespaces）

**1. 安装 CLI 和全局 Skill**（macOS / Linux，需 Git 和 Python 3）。选一个源即可。

```sh
# 国内 CNB
curl -fsSL https://cnb.cool/yuwen-gueen/clouddive/-/git/raw/main/install.sh | sh
# 海外 GitHub
curl -fsSL https://raw.githubusercontent.com/yuwenGueen/clouddive/main/install.sh | sh -s -- --mirror github
```

**2. 运行 `clouddive init`**。选 CNB 时仓库一栏回车，按向导输入 Token，CLI 自动创建运行仓和私有密钥仓，同步成功后 **0 次网页粘贴**；选 GitHub Codespaces 时先运行 `gh auth login -s codespace,repo` 即可一键初始化。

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

初始化成功后，运行 `clouddive up && clouddive viewer --window` 打开桌面；可用 `clouddive locale set --lang ja --tz Asia/Tokyo --apply` 运行期热同步 8 语桌面、Chrome 与时区。在 Viewer 设置里填入 OpenAI、Gemini、百炼、智谱或 OpenAI 兼容 Key 即可开启内置对话与 🎙️ 实时语音（需开通对应模型），配置 `CLOUDDIVE_NOTIFY_WEBHOOK` 可将接管与完成事件推送到 Slack / Discord / n8n。用完运行 `clouddive down` 保存并关机。

## 自部署 Docker 与快捷应用面板（自有 VPS / 本地 / NAS）

不用 `git clone`，一行 `docker run` 直接拉起单人桌面；CNB 与 GHCR 为同一份镜像，默认海外预设（Google + `en_US.UTF-8` + `UTC`），国内加 `-e CLOUDDIVE_REGION=cn` 一键切百度 + 中文 + 上海时区。闲置 `30m` 自动休眠省 ~90% 内存、访问秒唤醒；要 24/7 常驻设 `-e CLOUDDIVE_DESKTOP_SLEEP_MS=0`。使用 **Portainer / Coolify / Dokploy / CasaOS / 1Panel** 可直接按 [自部署快捷应用指南](docs/quick-deploy.md) 粘贴部署。

```sh
# 国内 CNB 镜像源（海外换 ghcr.io/yuwengueen/clouddive:latest；国内一键切百度+中文加 -e CLOUDDIVE_REGION=cn）
docker run -d --name clouddive --init --shm-size=1g -p 127.0.0.1:18866:18866 \
  -v clouddive-workspace:/workspace -v clouddive-state:/var/lib/clouddive \
  -e CLOUDDIVE_REGION=cn docker.cnb.cool/yuwen-gueen/clouddive:latest

# 获取 30 分钟 Viewer 直达链接（反代域名加 --url https://your-domain.com）
docker exec clouddive clouddive-viewer
```

支持 `./docker/deploy.sh up` 交互向导、[`docker/Caddyfile.example`](docker/Caddyfile.example) 自动 HTTPS 反代、`CLOUDDIVE_NOTIFY_WEBHOOK` 通用事件通知及 8 语端到端热同步，详见 [全量配置参考](docs/CONFIGURATION.md) 与 [进阶配置](docs/advanced-setup.zh-CN.md)。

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

## 版本对照（Editions）

> **单机版 CloudDive（真实 Chrome、Linux 桌面、18 MCP 工具、5s 接管、空闲休眠与本地 CLI Playbooks）永久 MIT 开源，永不设付费墙。**

| 能力 | Community (MIT) | Self-Hosted Team / Scale | Enterprise / Air-Gapped |
| --- | --- | --- | --- |
| **运行与桌面** | 单机 Chrome/桌面/18 MCP/5s 接管/休眠（永久免费） | 多机 Live Fleet 巡检与一键接管 | 大规模多区域 / 离线隔离部署 |
| **Playbooks** | 开放 `clouddive.playbook.yaml` v1 + 单次 CLI 运行 | 可视化共享模板库、定时调度与限流队列 | 跨项目编排、自定义出口与审计归档 |
| **模板治理** | 本地自定义镜像与 `config.env` | 平台默认模板与项目级舰队隔离 | 专属定制模板与 OEM 品牌定制 |
| **认证权限** | 单机 Bearer Token + 零停机热轮换 | OIDC SSO、成员与项目权限 | SAML/SCIM、离线 `.lic` 与细粒度策略 |
| **凭证审批** | 单机隔离存储 + 5s 接管 + 通用 Webhook | Zero-Plaintext Vault + Slack/Discord 审批 | 企业密钥管理与合规审批流 |
| **审计存储** | 本地日志与 `/workspace` 卷 | 团队操作记录与集中管理面板 | S3/R2 审计归档与专属 SLA |

完整版本对比与授权见 [clouddive.app/#pricing](https://clouddive.app/#pricing)。

## 完整文档

[自部署快捷应用指南](docs/quick-deploy.md) · [Playbooks 规范与运行器](docs/playbooks.zh-CN.md) · [全量配置参考](docs/CONFIGURATION.md) · [安装与客户端、多 Bot、命令速查](docs/reference.zh-CN.md) · [完整提示词与 Fork](docs/agent-recipes.zh-CN.md) · [后端、架构与安全](docs/advanced-setup.zh-CN.md) · [语音、运行参数与排障](docs/runtime.zh-CN.md) · [Agent Skill](skills/clouddive/SKILL.md) · [MIT](LICENSE)
