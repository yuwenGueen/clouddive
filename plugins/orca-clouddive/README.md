# CloudDive Orca Plugin (`plugins/orca-clouddive`)

Right-sidebar control panel, status bar indicator, command palette actions, and automatic `clouddive mcp` registration for **Orca (`>= 1.4.276`)**.

## Sandbox Architecture Note

Orca sidebar panel frames enforce a strict **zero-network CSP** (external `fetch` and `WebSocket` requests inside panel frames are blocked by design). To deliver a smooth Skydive workflow while respecting Orca's security model:

1. **Sidebar Panel + Node Worker**: `src/worker.mjs` runs as a `trusted-worker`, querying `clouddive` locally for live status, wake/save/shutdown, control handoff, and auto-refreshing desktop preview snapshots pushed into the sidebar frame.
2. **Full 20fps H.264 / JPEG Skydive Stream inside Orca**: Clicking **Open Live H.264 Stream in Orca Tab** invokes `clouddive viewer --orca-tab --split right`, which opens the authenticated Live Viewer directly inside **Orca's native embedded Chromium browser tab** — with full WebCodecs H.264 streaming, Skydive SVG annotations, and zero-friction Direct Takeover.
3. **Automatic MCP Registration**: Installing this plugin automatically exposes `clouddive mcp` under **Orca Settings → MCP Servers → From plugins**.

## Install & Verify

```bash
# Validate plugin manifest and panel assets
orca plugin validate ./plugins/orca-clouddive --json
orca plugin check ./plugins/orca-clouddive --json

# Install locally (requires explicit approval for trusted-worker code)
orca plugin install ./plugins/orca-clouddive --approve

# Open the CloudDive right-sidebar panel
orca plugin open local.clouddive
```
