# CloudDive Client Plugins (`plugins/`)

This directory hosts native client adapters and plugins for **CloudDive**, allowing different AI workspaces and host applications to control the same on-demand CNB / GitHub Codespaces cloud Linux desktops.

| Plugin | Host Client | Path | Highlights |
| --- | --- | --- | --- |
| **CloudDive for Cindy** | Cindy Desktop / Mobile (v3 plugin, `.cindy`) | [`plugins/cindy-clouddive/`](./cindy-clouddive/README.md) | Zero-CLI, zero-dependency native Cindy v3 plugin (`id: "clouddive"`, v1.3.0): plugin-page "Use / 使用" quick workbench panel (`panel` / `position: "tab"`), one-click CNB/GitHub private repo init, statusbar quick remote browser popover, right-sidebar 20fps `preview`, interactive chat cards (`card-update` v2), independent `~/.clouddive-plugin` directory + pluggable `VaultProvider` base, left-nav `mainView` Workspace Console, and 9 Agent tools. |
| **CloudDive for Orca** | Orca Terminal / Workspace | [`plugins/orca-clouddive/`](./orca-clouddive/README.md) | Native Orca workspace plugin with embedded Viewer panel and session commands. |
