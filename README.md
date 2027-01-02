<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/clouddive-dark.svg">
    <img src="docs/brand/clouddive.svg" width="164" alt="CloudDive">
  </picture>
</h1>

An on-demand Linux desktop for you and your AI agent. Work in the browser and save logins, files and installed software in encrypted snapshots.

## Level 0 · Try it in 30 seconds

Open the [public CNB repository](https://cnb.cool/yuwen-gueen/clouddive). Choose **执行 → 启动 CloudDive 云桌面（临时体验直开）**. Leave the passphrase blank for zero-click entry on the first visit. No local installation or token required.

The demo does not save snapshots. Missing the button? This repository currently limits execution to owners, maintainers and developers. You can start with a personal desktop below.

## Level 1 · Set up a personal desktop in 2 minutes

**1. Install the CLI and global Skill** on macOS or Linux with Git and Python 3. Pick one mirror.

```sh
# CNB (China)
curl -fsSL https://cnb.cool/yuwen-gueen/clouddive/-/git/raw/main/install.sh | sh
# GitHub (global)
curl -fsSL https://raw.githubusercontent.com/yuwenGueen/clouddive/main/install.sh | sh -s -- --mirror github
```

**2. Run `clouddive init`**. Choose CNB, press Enter at the repository prompt and enter your token. The CLI creates the runtime repo and private secrets repo. Successful sync requires **zero web pastes**. For GitHub Codespaces, you can run `gh auth login -s codespace,repo` first.

<details>
<summary>CNB token checklist · Choose all resources or the target organization</summary>

Open the [CNB token page](https://cnb.cool/profile/token) and select the following scopes.

| Group | Scopes |
|---|---|
| Repository · metadata, code and releases | `repo-basic-info:r` `repo-code:rw` `repo-release:rw` |
| Repository · builds | `repo-cnb-trigger:rw` `repo-cnb-detail:r` `repo-cnb-history:r` |
| Account · participation | `account-engage:rw` |
| Organization · repo creation | `group-resource:rw` (optional with existing private repos) |

If only creation permission is missing, paste an existing private runtime repo URL or slug and use an existing private vault. The shared file allows matching `clouddive-*` repos in your organization to use the keys. Use this only in a trusted organization. On sync failure, verify privacy before following the [manual instructions](docs/reference.md).

</details>

After setup, open your desktop with `clouddive up && clouddive viewer --window`. Enter one DashScope, Zhipu, OpenAI or Gemini key in Viewer settings for both AI chat and 🎙️ live voice, subject to model access. Run `clouddive down` to save and shut down.

## Self-Hosted Docker (One-Line Start, VPS / Local Linux / macOS)

Start a single-user desktop with one command — no `git clone`, no token setup needed. Both GHCR and CNB ship the same image (defaults to global: Google + `en_US.UTF-8` + `UTC`; pass `-e CLOUDDIVE_REGION=cn` for Baidu + `zh_CN.UTF-8` + `Asia/Shanghai`). Auto-generates a root-only token outside `/workspace`, auto-adapts across 4 tiers (`micro`/`lite` on `<=4C` or `<8 GiB` RAM: `1280x800`, 20fps cap), and sleeps the desktop after `30m` idle.

```sh
# Global (GHCR) — China mirror: docker.cnb.cool/yuwen-gueen/clouddive:latest (add `-e CLOUDDIVE_REGION=cn` in China)
docker run -d --name clouddive --init --shm-size=1g -p 127.0.0.1:18866:18866 -v clouddive-workspace:/workspace ghcr.io/yuwengueen/clouddive:latest

# Open the 30-min Viewer link (or mint a fresh link anytime)
docker logs clouddive
docker exec clouddive clouddive-viewer
```

**Single-Image Language & Region Flags** (explicit flags always override `CLOUDDIVE_REGION`):

| Env var | Default (Docker) | Examples / Options |
| --- | --- | --- |
| `CLOUDDIVE_REGION` | `auto` (global) | `global` (Google + EN + UTC) / `cn` (Baidu + ZH + Shanghai) |
| `CLOUDDIVE_TZ` (or `TZ`) | `UTC` | `Asia/Tokyo`, `Asia/Shanghai`, `America/New_York` |
| `CLOUDDIVE_LANG` | `en_US.UTF-8` | 8 built-in UTF-8 locales: `en`, `zh`, `zh-TW`, `ja`, `ko`, `fr`, `de`, `es` |
| `CLOUDDIVE_SEARCH_ENGINE` | `google` | `auto`, `google`, `baidu`, `bing`, `duckduckgo` |
| `CLOUDDIVE_VIEWER_LANG` | `auto` (browser) | `zh` / `en` (initial Viewer UI language; never overrides manual toggle) |

For Compose management (`./docker/deploy.sh up`), remote HTTPS with [`docker/Caddyfile.example`](docker/Caddyfile.example), or connecting local CLI/MCP (`clouddive init --backend docker`), see [advanced setup](docs/advanced-setup.md).

## Level 2 · Ask an AI agent

**CNB**

```text
Set up CloudDive on CNB from https://cnb.cool/yuwen-gueen/clouddive.
Read skills/clouddive/SKILL.md first, install as needed and configure this client.
Guide me through local token entry, verify private repos and sync, then open the desktop.
```

**GitHub Codespaces**

```text
Set up CloudDive on Codespaces from https://github.com/yuwenGueen/clouddive.
Read skills/clouddive/SKILL.md first and reuse my installation and gh login.
Create a dedicated private repo, check Secrets and open my desktop.
```

**Add a bot to an existing installation**

```text
Use my installed CloudDive Skill to add <bot> to <project>.
Keep my backend and configuration. Check isolation and automatic repo creation.
Start the matching desktop and open Viewer.
```

[Installation, clients, bots and commands](docs/reference.md) · [Full prompts and forks](docs/agent-recipes.md) · [Backends, architecture and security](docs/advanced-setup.md) · [Voice, runtime and troubleshooting](docs/runtime.md) · [Agent Skill](skills/clouddive/SKILL.md) · [MIT](LICENSE)
