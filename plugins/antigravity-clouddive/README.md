# CloudDive for Antigravity

Give Antigravity an on-demand cloud Linux desktop and headed Chrome browser on **Standalone Docker** (self-hosted VPS, local Linux, or macOS) or **GitHub Codespaces** (60h/mo free), with persistent sessions (local `/workspace` volume or encrypted GitHub Release snapshots), live Skydive overlays, and one-step human-in-the-loop handoff for interactive sign-in or manual verification.

## Prerequisites

Install the zero-dependency `clouddive` CLI (macOS / Linux, Git + Python 3) and connect a backend:

```sh
# Install CLI & 18-tool stdio MCP server
curl -fsSL https://raw.githubusercontent.com/yuwenGueen/clouddive/main/install.sh | sh -s -- --mirror github
```

### Option 1: Standalone Docker (Recommended, One-Line Start)

Run a single-user desktop on your own Linux/macOS host or server with zero cloud account setup:

```sh
# Start the container (auto-adapts across 4 resource tiers, persists /workspace)
docker run -d --name clouddive --init --shm-size=1g \
  -p 127.0.0.1:18866:18866 \
  -v clouddive-workspace:/workspace \
  ghcr.io/yuwengueen/clouddive:latest

# Connect CLI & MCP (`CLOUDDIVE_DOCKER_URL` / `CLOUDDIVE_API_TOKEN`)
clouddive init --backend docker --docker-url http://127.0.0.1:18866 --api-token "<token>"
```

- **Idle sleep & on-demand wake**: Docker desktops automatically `sleep` after 30 minutes of inactivity to free RAM while the gateway stays up, and `wake` automatically on `clouddive up`, `clouddive_up`, or Live Viewer visits.
- **Zero-downtime token rotation**: Rotate gateway credentials anytime without restarting the container or closing tabs via `clouddive rotate-token` (updates local `0600` `secrets.env`) or `docker exec clouddive clouddive-rotate-token`.
- **Desktop drag-select**: Live Viewer separates desktop mouse drag-to-select text (`mouse_down` / `move` / `mouse_up`) from touch scrolling with automatic button release and HTTP copy fallback.

### Option 2: GitHub Codespaces (60h/mo Free)

```sh
gh auth login -s codespace,repo
clouddive init --backend github --create-repo --auto-create --generate-keys
```

> If `clouddive` is installed outside `PATH` or `~/.local/bin`, set `CLOUDDIVE_BIN` to its full path.

## Install in Antigravity

```sh
# From a local CloudDive checkout
agy plugin install ./plugins/antigravity-clouddive

# Or directly from GitHub
agy plugin install https://github.com/yuwenGueen/clouddive/tree/main/plugins/antigravity-clouddive

# Verify installation
agy plugin list
```

## Try These 4 Workflows

1. **Portal sign-in & data organization**: "Launch my CloudDive cloud desktop, open this admin portal, pause with handoff if interactive sign-in or QR scan is needed, then organize the table into Markdown."
2. **Cross-site browser research**: "Use the CloudDive cloud browser to compare these three documentation pages and summarize key differences with source links."
3. **Isolated cloud sandbox**: "Clone and test this GitHub repository inside my CloudDive Linux sandbox without touching my local machine."
4. **Webpage change check**: "Open my target webpage in CloudDive, check for new releases or status updates, and report only what changed."

## What's Included

- **MCP Server (`clouddive`)**: Launches `clouddive mcp` (18 standard stdio tools: `clouddive_up`, `clouddive_status`, `clouddive_web_search`, `clouddive_browser`, `clouddive_desktop`, `clouddive_overlay`, `clouddive_exec`, `clouddive_upload`, `clouddive_download`, `clouddive_handoff`, `clouddive_viewer`, `clouddive_control`, `clouddive_wait_control`, `clouddive_install`, `clouddive_packages`, `clouddive_save`, `clouddive_down`, `clouddive_archives`).
- **Skill (`skills/clouddive/SKILL.md`)**: Antigravity-focused workflow for fast preflight, Standalone Docker & GitHub Codespaces setup, browser batching, desktop drag-select, idle sleep/wake, token rotation, and one-step human-in-the-loop handoff.
- **Always-on Rule (`rules/AGENTS.md`)**: Guardrails for MCP-first execution, human-in-the-loop handoff, tab safety, and secret protection.

## Submitting to `antigravity-plugins-partners`

Before submitting to the official Antigravity Partner Marketplace:

1. Validate strictly with zero errors and zero warnings:
   ```sh
   agy plugin validate --strict --json ./plugins/antigravity-clouddive
   ```
2. Verify manifest metadata (`name`, `displayName`, `version`, `description`, `logo`, `suggestedPrompts` ≤ 3, `author`, `homepage`, `repository`, `license`) and executable permissions (`0755`) on `scripts/launch-mcp.mjs`.
3. Confirm clean public-repo hygiene (MIT license, no hardcoded credentials or internal references) and tag/push the release commit on GitHub.
4. Submit `https://github.com/yuwenGueen/clouddive/tree/main/plugins/antigravity-clouddive` via the [Antigravity Marketplace partner intake form](https://forms.gle/2EX5RFYPoJe1UgxR9).
5. Once listed, users can install via `agy plugin install clouddive@antigravity-plugins-partners`.
