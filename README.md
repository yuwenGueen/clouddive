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

## Self-Hosted Docker (VPS / Local Linux / macOS)

Run a single-user desktop on your own Docker host with local `/workspace` persistence, auto `lite` preset on low-spec hosts (`<=4C` or `<6 GiB` RAM: `1280x800`, 20fps cap, low-memory Chrome), and idle desktop sleep (`30m` default, instant wake on demand).

```sh
git clone https://github.com/yuwenGueen/clouddive.git && cd clouddive
./docker/deploy.sh up                 # Global GHCR (use `--mirror cnb` in China)
./docker/deploy.sh viewer             # Mint a 30-min Viewer link anytime
```

Expose remotely over HTTPS with [`docker/Caddyfile.example`](docker/Caddyfile.example) (port `18866` binds to `127.0.0.1` only), then connect the CLI or MCP from any machine:

```sh
clouddive init --backend docker --docker-url https://<your-domain> --api-token <token-from-.env>
clouddive up && clouddive viewer --window
```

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
