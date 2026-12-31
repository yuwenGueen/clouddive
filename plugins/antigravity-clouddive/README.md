# CloudDive for Antigravity

Give Antigravity an on-demand cloud Linux desktop and headed Chrome browser on **CNB** (China-direct, free) or **GitHub Codespaces** (60h/mo free), with encrypted snapshots, live Skydive overlays, and one-step human handoff for logins or CAPTCHAs.

## Prerequisites

Install the zero-dependency `clouddive` CLI (macOS / Linux, Git + Python 3) and initialize once:

```sh
# GitHub (global)
curl -fsSL https://raw.githubusercontent.com/yuwenGueen/clouddive/main/install.sh | sh -s -- --mirror github
# CNB (China direct)
curl -fsSL https://cnb.cool/yuwen-gueen/clouddive/-/git/raw/main/install.sh | sh

# Interactive 3-step setup (creates private runtime & secrets repos)
clouddive init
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

1. **Portal login & data extraction**: "Launch my CloudDive cloud desktop, open this admin portal, pause with handoff if QR login is needed, then organize the table into Markdown."
2. **Cross-site browser research**: "Use the CloudDive cloud browser to compare these three pricing pages and summarize key differences with source links."
3. **Isolated cloud sandbox**: "Clone and test this GitHub repository inside my CloudDive Linux sandbox without touching my local machine."
4. **Webpage change check**: "Open my target webpage in CloudDive, check for new releases or pricing updates, and report only what changed."

## What's Included

- **MCP Server (`clouddive`)**: Launches `clouddive mcp` (18 standard stdio tools: `clouddive_up`, `clouddive_status`, `clouddive_web_search`, `clouddive_browser`, `clouddive_desktop`, `clouddive_overlay`, `clouddive_exec`, `clouddive_upload`, `clouddive_download`, `clouddive_handoff`, `clouddive_viewer`, `clouddive_control`, `clouddive_wait_control`, `clouddive_install`, `clouddive_packages`, `clouddive_save`, `clouddive_down`, `clouddive_archives`).
- **Skill (`skills/clouddive/SKILL.md`)**: Antigravity-focused workflow for fast preflight, dual-backend setup, browser batching, and one-step human handoff.
- **Always-on Rule (`rules/AGENTS.md`)**: Guardrails for MCP-first execution, human handoff, tab safety, and secret protection.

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
