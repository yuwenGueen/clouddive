# CloudDive for Codex

Give Codex an on-demand cloud Linux desktop and headed Chrome browser on **Standalone Docker** (self-hosted VPS, local Linux, or macOS) or **GitHub Codespaces** (60h/mo free), with persistent sessions (local `/workspace` volume or encrypted GitHub Release snapshots), live screen overlays, and non-blocking human-in-the-loop handoff for interactive sign-in or manual verification.

## Prerequisites

Install the zero-dependency `clouddive` CLI (macOS / Linux, Git + Python 3) and connect a backend:

```sh
# Install CLI & 18-tool stdio MCP server
curl -fsSL https://raw.githubusercontent.com/yuwenGueen/clouddive/main/install.sh | sh -s -- --mirror github
```

### Option 1: Standalone Docker (Recommended, One-Line Start)

Start a single-user desktop on a local machine or self-hosted server with zero cloud account setup:

```sh
# Launch container (auto-adapts across 4 resource tiers, persists /workspace)
docker run -d --name clouddive --init --shm-size=1g \
  -p 127.0.0.1:18866:18866 \
  -v clouddive-workspace:/workspace \
  ghcr.io/yuwengueen/clouddive:latest

# Connect CLI & MCP (`CLOUDDIVE_DOCKER_URL` / `CLOUDDIVE_API_TOKEN`)
clouddive init --backend docker --docker-url http://127.0.0.1:18866 --api-token "<token>"
```

- **Idle sleep & on-demand wake**: Standalone Docker puts X11/Chrome to `sleep` after 30 minutes idle to reclaim RAM while keeping the gateway up, and triggers `wake` automatically on `clouddive up`, `clouddive_up`, or Live Viewer visits.
- **Zero-downtime token rotation**: Rotate `CLOUDDIVE_API_TOKEN` without restarting the container or closing Chrome tabs using `clouddive rotate-token` (updates local `0600` `secrets.env`) or `docker exec clouddive clouddive-rotate-token`.
- **Desktop drag-select**: Live Viewer separates desktop mouse drag-to-select text (`mouse_down` / `move` / `mouse_up`) from touch scrolling with automatic button release and HTTP copy fallback.

### Option 2: GitHub Codespaces (60h/mo Free)

```sh
gh auth login -s codespace,repo
clouddive init --backend github --create-repo --auto-create --generate-keys
```

> If `clouddive` lives outside `PATH` or `~/.local/bin`, set `CLOUDDIVE_BIN` to its full path.

## Install in Codex

### Option 1: Directly from GitHub (Marketplace)

```sh
codex plugin marketplace add yuwenGueen/clouddive --ref main
codex plugin add clouddive@clouddive
```

### Option 2: From a Local Checkout

```sh
codex plugin marketplace add /path/to/clouddive
codex plugin add clouddive@clouddive
```

### Verify

```sh
codex plugin marketplace list
codex plugin list --marketplace clouddive
```

## Example Prompts

1. **Portal sign-in & organization**: "Launch my CloudDive desktop, open this admin portal, pause with handoff if interactive sign-in or QR scan is needed, then summarize the table in Markdown."
2. **Cross-site research**: "Use the CloudDive cloud browser to compare these three documentation pages and summarize the differences with source links."
3. **Isolated sandbox**: "Clone and test this GitHub repo inside my CloudDive Linux sandbox without touching my local machine."

## What's Included

- **Manifest (`.codex-plugin/plugin.json`)**: Plugin metadata, icon assets, starter prompts, and local executor declaration.
- **MCP Server (`.mcp.json` + `scripts/launch-mcp.mjs`)**: Launches `clouddive mcp` over stdio with 18 tools (`clouddive_up`, `clouddive_status`, `clouddive_web_search`, `clouddive_browser`, `clouddive_desktop`, `clouddive_overlay`, `clouddive_exec`, `clouddive_upload`, `clouddive_download`, `clouddive_handoff`, `clouddive_viewer`, `clouddive_control`, `clouddive_wait_control`, `clouddive_install`, `clouddive_packages`, `clouddive_save`, `clouddive_down`, `clouddive_archives`).
- **Skill (`skills/clouddive/SKILL.md`)**: Codex-tuned workflow covering Standalone Docker & GitHub Codespaces setup, fast `clouddive_up` startup/wake, minimal-turn `batch` browser actions, desktop drag-select (`mouse_down`/`mouse_up`), zero-downtime token rotation, non-blocking human-in-the-loop handoff (`open="window", wait=false`), clean resume (`clouddive_control(owner="agent")` + `clouddive_overlay(type="clear")`), and secret-handling guardrails.
- **Brand Assets (`assets/`)**: Reused directly from `docs/brand/` (`clouddive-mark.png`, `clouddive-mark.svg`, `clouddive-mono.svg`).

## Packaging for OpenAI Plugin Directory

To build a clean ZIP archive for submission (with `.codex-plugin/plugin.json` at archive root):

```sh
# 1. Run plugin tests
node --test tests/test_codex_plugin.mjs

# 2. Package plugins/codex-clouddive/
(cd plugins/codex-clouddive && zip -r ../../clouddive-codex-0.6.1.zip . -x "*.DS_Store")
```
