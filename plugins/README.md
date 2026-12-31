# CloudDive Client Plugins (`plugins/`)

This directory hosts native client adapters and plugins for **CloudDive**, allowing different AI workspaces and host applications to control the same on-demand CNB / GitHub Codespaces cloud Linux desktops.

| Plugin | Host Client | Path | Highlights |
| --- | --- | --- | --- |
| **CloudDive for Cindy** | Cindy Desktop / Mobile (v3 plugin, `.cindy`) | [`plugins/cindy-clouddive/`](./cindy-clouddive/README.md) | Zero-CLI native Cindy v3 plugin (`id: "clouddive"`, preview `v0.6.1`): in-place Settings basic connection, CloudDive Console panel (`控制 / 连接 / 模型 / 偏好`) with 0-profile cold-start decluttering & scenario templates, native `recommendations`, human-safe Quick Start guide in `desktop-live`, layered namespace repo selector with `clouddive-` prefix toggle & smart host naming, two-step delete verification, max 3 concurrent running hosts cap, CPU-adaptive FPS, multi-AI & independent Live Voice management, built-in `desktop-live` & `quick-browser` views (`mcpApps.host.views`), interactive chat cards, and 9 Agent tools. |
| **CloudDive for Orca** | Orca Terminal / Workspace (`>= 1.4.276`) | [`plugins/orca-clouddive/`](./orca-clouddive/README.md) | Zero-CLI native Orca `trusted-worker` plugin (`id: "clouddive"`, preview `v0.6.1`), synced with the Cindy v0.6.1 core & right-sidebar UI (`node scripts/sync-orca-plugin.mjs`), using Orca OS-keyring secrets, isolated `~/.clouddive-orca-plugin` Vault home, one-click Orca embedded browser split-tab launch, status bar indicator, command palette actions, and built-in `clouddive mcp` registration. |
