# CloudDive Client Plugins (`plugins/`)

This directory hosts native client adapters and plugins for **CloudDive**, allowing different AI workspaces and host applications to control the same on-demand CNB / GitHub Codespaces cloud Linux desktops.

| Plugin | Host Client | Path | Highlights |
| --- | --- | --- | --- |
| **CloudDive for Cindy** | Cindy Desktop / Mobile (v3 plugin, `.cindy`) | [`plugins/cindy-clouddive/`](./cindy-clouddive/README.md) | Zero-CLI, zero-dependency native Cindy v3 plugin (`id: "clouddive"`, preview `v0.5.10`): plugin-page "Use / 使用" workbench tab (`position: "tab"`) with 3-step consumer onboarding (0-profile auto-entry, CNB recommended with full built-in `?` visual guide modals for CNB token/org, GitHub PAT, Vault isolation, secret adoption & hybrid workflow, symmetric one-time CNB/GitHub token reuse, auto-discovered orgs & private repos with lossless existing-repo attach & `adopt-isolated` secret adoption), **host hybrid mode & global AI model memory-only hot-injection** (encrypted local `chat_api_key_bundle` in `~/.clouddive-plugin/vaults/<scope>/secrets.enc`, zero cloud model keys, live zero-restart sync), game-save **new-profile Vault isolation switch**, statusbar quick remote browser popover, right-sidebar 20fps `preview`, interactive chat cards (`card-update` v2), left-nav `mainView` Workspace Console, and 9 Agent tools. |
| **CloudDive for Orca** | Orca Terminal / Workspace | [`plugins/orca-clouddive/`](./orca-clouddive/README.md) | Native Orca workspace plugin with embedded Viewer panel and session commands. |
