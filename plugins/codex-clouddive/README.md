# CloudDive for Codex

Give Codex an on-demand cloud Linux desktop and headed Chrome browser on **CNB** (China-direct, free) or **GitHub Codespaces** (60h/mo free), with encrypted persistent logins, live screen overlays, and non-blocking human handoff for QR logins or CAPTCHAs.

## Prerequisites

Install the zero-dependency `clouddive` CLI (macOS / Linux, Git + Python 3) and run initial setup once:

```sh
# GitHub (global)
curl -fsSL https://raw.githubusercontent.com/yuwenGueen/clouddive/main/install.sh | sh -s -- --mirror github
# CNB (China direct)
curl -fsSL https://cnb.cool/yuwen-gueen/clouddive/-/git/raw/main/install.sh | sh

# Interactive 3-step setup (creates private runtime & secrets repos)
clouddive init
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

1. **Portal login & extraction**: "Launch my CloudDive desktop, open this admin portal, pause with handoff if QR login is needed, then summarize the table in Markdown."
2. **Cross-site research**: "Use the CloudDive cloud browser to compare these three pricing pages and summarize the differences with source links."
3. **Isolated sandbox**: "Clone and test this GitHub repo inside my CloudDive Linux sandbox without touching my local machine."

## What's Included

- **Manifest (`.codex-plugin/plugin.json`)**: Plugin metadata, icon assets, starter prompts, and local executor declaration.
- **MCP Server (`.mcp.json` + `scripts/launch-mcp.mjs`)**: Launches `clouddive mcp` over stdio with 18 tools (`clouddive_up`, `clouddive_status`, `clouddive_web_search`, `clouddive_browser`, `clouddive_desktop`, `clouddive_overlay`, `clouddive_exec`, `clouddive_upload`, `clouddive_download`, `clouddive_handoff`, `clouddive_viewer`, `clouddive_control`, `clouddive_wait_control`, `clouddive_install`, `clouddive_packages`, `clouddive_save`, `clouddive_down`, `clouddive_archives`).
- **Skill (`skills/clouddive/SKILL.md`)**: Codex-tuned workflow covering fast `clouddive_up` startup, minimal-turn `batch` browser actions, non-blocking human handoff (`open="window", wait=false`), clean resume (`clouddive_control(owner="agent")` + `clouddive_overlay(type="clear")`), and secret-handling guardrails.
- **Brand Assets (`assets/`)**: Reused directly from `docs/brand/` (`clouddive-mark.png`, `clouddive-mark.svg`, `clouddive-mono.svg`).

## Packaging for OpenAI Plugin Directory

To build a clean ZIP archive for submission (with `.codex-plugin/plugin.json` at archive root):

```sh
# 1. Run plugin tests
node --test tests/test_codex_plugin.mjs

# 2. Package plugins/codex-clouddive/
(cd plugins/codex-clouddive && zip -r ../../clouddive-codex-0.6.1.zip . -x "*.DS_Store")
```
