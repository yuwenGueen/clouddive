<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a><br>
  <sub>8 built-in desktop &amp; browser languages: EN · 简体中文 · 繁體中文 · 日本語 · 한국어 · Français · Deutsch · Español</sub>
</p>

<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/clouddive-dark.svg">
    <img src="docs/brand/clouddive.svg" width="164" alt="CloudDive">
  </picture>
</h1>

<p align="center">
  <a href="https://clouddive.app"><img src="https://img.shields.io/badge/Website-clouddive.app-2563eb?style=flat-square" alt="Website"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-10b981?style=flat-square" alt="MIT License"></a>
  <a href="https://github.com/yuwenGueen/clouddive/pkgs/container/clouddive"><img src="https://img.shields.io/badge/GHCR-ghcr.io%2Fyuwengueen%2Fclouddive-0f172a?style=flat-square&logo=docker&logoColor=white" alt="GHCR Image"></a>
  <a href="https://clouddive.app/discord"><img src="https://img.shields.io/badge/Discord-Join%20Community-5865F2?style=flat-square&logo=discord&logoColor=white" alt="Discord"></a>
</p>

<p align="center">
  <a href="https://codespaces.new/yuwenGueen/clouddive"><img src="https://github.com/codespaces/badge.svg" alt="Open in GitHub Codespaces"></a>
</p>

> **Not a headless browser — a real Chrome browser & Linux desktop you share with your AI agent.**
> Let Claude Code, Cursor, Codex, OpenClaw, or n8n browse real websites, keep logins persistent, and hand control to you in 5 seconds whenever sign-in or manual verification appears.

## Why CloudDive

- **Real Chrome + Full Linux Desktop** — A real headed Chrome browser inside a full Linux desktop, so your AI agent can work across both web apps and desktop apps.
- **5-Second Human Handoff** — Whenever a site asks for login, QR scan, or manual verification, your agent pauses and sends you a one-click takeover link; finish in your browser and hand control right back.
- **Smart Idle Sleep or 24/7 Always-On** — Sleeps automatically after `30m` idle to cut RAM usage by ~90% while keeping logins and files intact, waking on demand in seconds; set `CLOUDDIVE_DESKTOP_SLEEP_MS=0` for 24/7 always-on.
- **Works With Any AI Agent** — Ships 18 stdio MCP tools and a lightweight CLI that plug straight into Claude Code, Cursor, Codex, Antigravity, OpenClaw, and n8n.
- **Global & Self-Controlled** — Hot-switch 8 built-in OS and browser languages at runtime, bring your own OpenAI / Gemini / OpenAI-compatible key for built-in chat and voice, plug in optional webhook notifications, and stay 100% MIT open source with zero cloud lock-in.

## 3 Ways to Run CloudDive

| Option | Cost | Setup | Best For | Persistence |
| --- | --- | --- | --- | --- |
| **1. Self-Hosted Docker & Quick Apps** *(Recommended)* | Free (your VPS / local / NAS) | ~60 sec | Everyday use, always-on, full control | Local Docker volumes |
| **2. Free GitHub Codespaces** | 60h/month free | ~2 min | Zero server setup, instant cloud sandbox | Encrypted private repo snapshots |
| **3. Free CNB Cloud Workspace** *(Optional)* | Free tier | ~2 min | Extra free cloud hours or Asia-Pacific network acceleration | Encrypted private repo snapshots |

### Option 1 · Self-Hosted Docker & Quick Apps (Recommended · Any VPS / Local / NAS)

Copy and run one command — no `git clone`, no cloud account required:

```sh
# Pull and start from GHCR (global defaults: Google + en_US.UTF-8 + UTC)
docker run -d --name clouddive --init --shm-size=1g \
  -p 127.0.0.1:18866:18866 \
  -v clouddive-workspace:/workspace \
  -v clouddive-state:/var/lib/clouddive \
  ghcr.io/yuwengueen/clouddive:latest

# Print your instant Viewer link (or mint a fresh one anytime)
docker exec clouddive clouddive-viewer
```

**Quick-App / One-Click Panel Deploy** — Using a self-hosted server panel? Follow the copy-paste Compose guide in **[`docs/quick-deploy.md`](./docs/quick-deploy.md)** for **Portainer Stack, Coolify, Dokploy, CasaOS, and 1Panel**, or run the interactive `./docker/deploy.sh up` wizard from a clone.

### Option 2 · Free GitHub Codespaces (60h/month free · No Server Needed)

Try it straight in your browser or connect it as your personal cloud desktop with encrypted snapshots:

[![Open in GitHub Codespaces](https://github.com/codespaces/badge.svg)](https://codespaces.new/yuwenGueen/clouddive)

```sh
gh auth login -s codespace,repo
clouddive init --backend github --create-repo --auto-create --generate-keys
```

### Option 3 · Free CNB Cloud Workspace (Optional Free Cloud Alternative)

Need extra free cloud hours or faster Asia-Pacific network routing? CloudDive also supports **CNB Cloud Workspaces** as a free cloud alternative — run `clouddive init --backend cnb` or launch directly from the CNB public template with zero local setup. See [`README.zh-CN.md`](./README.zh-CN.md) for the complete CNB setup walkthrough.

## Connect to Your AI Agent (CLI & MCP)

Install the lightweight CLI and 18-tool stdio MCP server on macOS or Linux (Git + Python 3):

```sh
curl -fsSL https://raw.githubusercontent.com/yuwenGueen/clouddive/main/install.sh | sh -s -- --mirror github
```

Connect your desktop and run day-to-day commands:

```sh
# Connect to Self-Hosted Docker (or run `clouddive init` for the guided wizard)
clouddive init --backend docker --docker-url http://127.0.0.1:18866 --api-token "<token>"

# Boot or wake your desktop and open Live Viewer
clouddive up && clouddive viewer --window

# Hot-switch remote OS, Chrome, and timezone at runtime (8 built-in languages)
clouddive locale set --lang ja --tz Asia/Tokyo --apply

# Rotate API token with zero downtime, check setup health, or put desktop to sleep
clouddive rotate-token
clouddive doctor
clouddive down
```

Optional: add an OpenAI, Gemini, or OpenAI-compatible API key in Viewer Settings for built-in AI chat and real-time voice, or set `CLOUDDIVE_NOTIFY_WEBHOOK` to receive handoff and completion alerts in Slack, Discord, or n8n.

## Ask Your AI Agent

**Browse with automatic human handoff**

```text
Open my CloudDive desktop, go to my SaaS dashboard, and export this month's report.
If it asks for login or two-factor verification, pause and send me the Viewer link so I can sign in.
```

**Set up a free cloud desktop on GitHub Codespaces**

```text
Set up CloudDive on GitHub Codespaces from https://github.com/yuwenGueen/clouddive.
Reuse my GitHub CLI login to create a private repo, sync secrets, and open my desktop.
```

**Create a separate workspace profile for another project**

```text
Use CloudDive to add an isolated profile named "qa" for project "storefront",
start its desktop, and open Live Viewer so I can watch it run.
```

## Editions

> **Single-host CloudDive (real Chrome, Linux desktop, 18 MCP tools, 5s handoff, idle sleep, and local CLI Playbooks) is MIT open source forever — never paywalled.**

| Capability | Community (MIT) | Self-Hosted Team / Scale | Enterprise / Air-Gapped |
| --- | --- | --- | --- |
| **Runtime & Desktop** | Single-host real Chrome, Linux desktop, 18 MCP tools, 5s handoff & idle sleep (free forever) | Multi-host Live Fleet inspection & one-click takeover | Large-scale multi-region or air-gapped deployment |
| **Playbooks & Automation** | Open `clouddive.playbook.yaml` v1 + local one-shot `clouddive playbook run` | Visual Playbooks, shared template library, scheduling & platform rate-limit queues | Cross-project orchestration, custom egress policies & audit archiving |
| **Templates & Governance** | Local custom images & declarative `config.env` | Platform default templates & project-level fleet isolation | Custom branded templates & OEM white-labeling |
| **Auth & Access Control** | Single-host Bearer token & zero-downtime rotation | OIDC SSO, members & project-level permissions | SAML / SCIM, offline `.lic` licensing & fine-grained policies |
| **Credentials & Approvals** | Single-host isolated storage, 5s Viewer handoff & generic webhook | Zero-Plaintext Vault & Slack/Discord 5s approvals | Enterprise KMS integration & compliance approval workflows |
| **Audit & Storage** | Local container logs & `/workspace` volume | Team activity logs & centralized management console | S3 / R2 audit archiving & dedicated SLA support |

Compare editions and licensing at [clouddive.app/#pricing](https://clouddive.app/#pricing).

## Documentation

[Quick Deploy (Portainer / Coolify / Dokploy / CasaOS / 1Panel)](./docs/quick-deploy.md) · [Playbooks (YAML v1 & Local Runner)](./docs/playbooks.md) · [Configuration Reference](./docs/CONFIGURATION.md) · [Backends, Architecture & Security](./docs/advanced-setup.md) · [CLI, MCP Clients & Commands](./docs/reference.md) · [Agent Prompts & Recipes](./docs/agent-recipes.md) · [Voice, Runtime & Troubleshooting](./docs/runtime.md) · [Editor & Agent Plugins](./plugins/README.md) · [MIT License](./LICENSE)
