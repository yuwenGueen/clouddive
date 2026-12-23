# CloudDive Client Plugins (`plugins/`)

This directory hosts native client adapters and plugins for **CloudDive**, allowing different AI workspaces and host applications to control the same on-demand CNB / GitHub Codespaces cloud Linux desktops.

| Plugin | Host Client | Path | Highlights |
| --- | --- | --- | --- |
| **CloudDive for Cindy** | Cindy Desktop / Mobile (v3 plugin, `.cindy`) | [`plugins/cindy-clouddive/`](./cindy-clouddive/README.md) | Zero-dependency native Cindy v3 plugin (`id: "clouddive"`): right-sidebar 20fps `preview`, interactive chat cards (`card-update` v2), Vault secrets (`cnb_token`, `gh-cli`, `clouddive_api_token`), unified settings + `settingsHtml`, left-nav `mainView` Workspace Console, `~/.config/clouddive` non-secret profile import, and 9 Agent tools. |
| **CloudDive for Orca** | Orca Terminal / Workspace | [`plugins/orca-clouddive/`](./orca-clouddive/README.md) | Native Orca workspace plugin with embedded Viewer panel and session commands. |
