# CloudDive Orca Plugin (`plugins/orca-clouddive`, v0.6.1)

Native **Orca (`>= 1.4.276`)** right-sidebar control panel, status bar indicator, command palette actions, and automatic `clouddive mcp` registration — kept in full feature parity with **CloudDive Cindy Plugin v0.6.1**.

## Highlights

- **Zero-CLI Multi-Host Control Panel (`控制 / 连接 / 模型 / 偏好`)**:
  - Works out of the box without installing `clouddive` CLI (uses the same CloudDive v0.6.1 core engine, isolated Orca Vault home `~/.clouddive-orca-plugin`, Orca OS-keyring `secrets:own`, and `storage:own` — never colliding with Cindy's `~/.clouddive-plugin`).
  - **Control (`控制`)**: multi-host avatar strip with online/offline dots, 10-char host naming & inline rename, max 3 concurrent running hosts cap, CPU-adaptive FPS (`2C→20 / 4·8C→30 / 16C+→60fps`) & live switching, live resolution resize, encrypted snapshot archives, doctor diagnostics, real-time boot logs, two-step delete verification, plus Orca-native quick actions (**Open in Orca Split Tab**, **Pop Out Window**, **Take/Return Control**, **Clear Overlays**).
  - **Connect (`连接`)**: CNB (recommended) & GitHub Codespaces dual backend, layered org/namespace repo selector with default `clouddive-` prefix filter toggle, matching new-private-repo prefix toggle & smart host naming, and lossless existing-repo secret adoption.
  - **Models (`模型`)**: host-filtered chat AI models, custom OpenAI-compatible providers with live validation, and independent Live Voice configuration & WebSocket handshake test.
  - **Preferences (`偏好`)**: light/dark/auto theme synced with Orca, status bar online dot, AI cursor overlay, in-desktop chat bar, and default specs.
- **Native Orca Embedded Browser Stream**: clicking **在 Orca 分屏打开** (or waking a host) opens/reuses the authenticated 20fps H.264/JPEG Skydive Viewer directly inside an Orca split tab via `orca tab create` (with standalone window fallback).
- **Automatic MCP Registration**: exposes `clouddive mcp` under **Orca Settings → MCP Servers → From plugins**.

## Sync from `plugins/cindy-clouddive`

Shared core runtime (`core/main.js`, `core/node/worker.cjs`, `core/node/vault-provider.cjs`, `core/secret-bindings.json`) and right-sidebar UI (`panel/panel.css`, `panel/shared.js`, `panel/panel.js`, `panel/assets/cnb-token-guide.jpg`) are synced deterministically:

```bash
node scripts/sync-orca-plugin.mjs
node scripts/sync-orca-plugin.mjs --check
```

## Validate, Test & Install

```bash
# Validate manifest, capabilities, and panel scripts
orca plugin validate ./plugins/orca-clouddive --json

# Run worker tests against Orca's official mock host
orca plugin test ./plugins/orca-clouddive

# Install or update locally (trusted-worker requires approval)
orca plugin install ./plugins/orca-clouddive --approve
# or when already installed:
orca plugin update local.clouddive --approve

# Open the CloudDive right-sidebar panel
orca plugin open local.clouddive
```
