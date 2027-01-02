<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/clouddive-dark.svg">
    <img src="docs/brand/clouddive.svg" width="164" alt="CloudDive">
  </picture>
</h1>

An on-demand Linux desktop and headed Chrome browser for you and your AI agent. Run on **Standalone Docker** (self-hosted VPS, local Linux, or macOS) or **GitHub Codespaces** (60h/mo free tier), with persistent sessions, live screen overlays, and one-step human-in-the-loop handoff for interactive sign-in or manual verification.

## Quick Start · Standalone Docker (Recommended, One-Line Start)

Start a single-user desktop with one command — no `git clone`, no cloud account required. Auto-generates a root-only gateway token outside `/workspace`, auto-adapts across 4 resource tiers (`micro` / `lite` / `standard` / `performance`), persists `/workspace` locally, and automatically sleeps the desktop after `30m` idle (waking on demand in seconds).

```sh
# Pull and start from GHCR (global defaults: Google + en_US.UTF-8 + UTC)
docker run -d --name clouddive --init --shm-size=1g \
  -p 127.0.0.1:18866:18866 \
  -v clouddive-workspace:/workspace \
  ghcr.io/yuwengueen/clouddive:latest

# Open the 30-min Viewer link (or mint a fresh link anytime)
docker logs clouddive
docker exec clouddive clouddive-viewer

# Zero-downtime API token hot rotation (keeps Chrome tabs running)
docker exec clouddive clouddive-rotate-token
```

**Single-Image Language & Region Flags** (explicit flags always override `CLOUDDIVE_REGION`):

| Env var | Default (Docker) | Examples / Options |
| --- | --- | --- |
| `CLOUDDIVE_REGION` | `auto` (`global`) | `global` (Google + EN + UTC) / `cn` |
| `CLOUDDIVE_TZ` (or `TZ`) | `UTC` | `America/New_York`, `Europe/London`, `Asia/Tokyo` |
| `CLOUDDIVE_LANG` | `en_US.UTF-8` | 8 built-in UTF-8 locales: `en`, `zh`, `zh-TW`, `ja`, `ko`, `fr`, `de`, `es` |
| `CLOUDDIVE_SEARCH_ENGINE` | `google` | `auto`, `google`, `bing`, `duckduckgo` |
| `CLOUDDIVE_VIEWER_LANG` | `auto` (browser) | `en` / `zh` (initial Viewer UI language; never overrides manual toggle) |

For Docker Compose management (`./docker/deploy.sh up`), remote HTTPS via [`docker/Caddyfile.example`](docker/Caddyfile.example), webhook notifications, or full customizable parameters & end-to-end locale sync, see the [Configuration Reference](docs/CONFIGURATION.md) and [advanced setup](docs/advanced-setup.md).

## Connect CLI & MCP (Standalone Docker or GitHub Codespaces)

**1. Install the zero-dependency CLI & 18-tool stdio MCP server** on macOS or Linux (Git + Python 3):

```sh
curl -fsSL https://raw.githubusercontent.com/yuwenGueen/clouddive/main/install.sh | sh -s -- --mirror github
```

**2. Initialize your preferred backend**:

```sh
# Option A: Standalone Docker (connect to your container or HTTPS reverse proxy)
clouddive init --backend docker --docker-url http://127.0.0.1:18866 --api-token "<token>"

# Option B: GitHub Codespaces (60h/mo free on 2-core, encrypted private Release snapshots)
gh auth login -s codespace,repo
clouddive init --backend github --create-repo --auto-create --generate-keys

# Verify setup anytime (read-only)
clouddive doctor
```

**3. Boot, wake, stream, and rotate**:

```sh
clouddive up && clouddive viewer --window   # Boot Codespace or wake sleeping Docker desktop
clouddive rotate-token                      # Zero-downtime Docker token rotation + updates 0600 secrets.env
clouddive down                              # Sleeps Docker desktop (frees RAM) or saves & destroys Codespace
```

Enter an OpenAI, Gemini, DashScope, or Zhipu API key in Viewer settings for built-in AI chat and real-time voice (subject to model access). Live Viewer supports desktop mouse drag-to-select text (`mouse_down` / `move` / `mouse_up`, separated from touch scrolling) with HTTP copy fallback.

## Ask an AI Agent

**Standalone Docker**

```text
Connect to my Standalone Docker CloudDive desktop (https://github.com/yuwenGueen/clouddive).
Verify with `clouddive doctor --json`, wake the desktop with `clouddive up`, and open Live Viewer.
Pause with non-blocking human handoff whenever interactive sign-in or manual verification appears.
```

**GitHub Codespaces**

```text
Set up CloudDive on GitHub Codespaces from https://github.com/yuwenGueen/clouddive.
Reuse my `gh` login to create a dedicated private repo, sync Codespaces Secrets, and open my desktop.
```

**Add an isolated profile for another workspace**

```text
Use CloudDive to add profile <name> under project <project>.
Keep my backend and configuration, check isolation, start the matching desktop, and open Viewer.
```

[Configuration Reference](docs/CONFIGURATION.md) · [Installation, clients, bots and commands](docs/reference.md) · [Full prompts and forks](docs/agent-recipes.md) · [Backends, architecture and security](docs/advanced-setup.md) · [Voice, runtime and troubleshooting](docs/runtime.md) · [Plugins](plugins/README.md) · [MIT](LICENSE)
