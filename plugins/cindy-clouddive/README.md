# CloudDive Cindy Plugin (`plugins/cindy-clouddive`, v1.1.0)

Native **Cindy v3** plugin (`id: "clouddive"`) turning CloudDive into a **built-in remote Web browser & persistent Linux cloud desktop** inside Cindy across **CNB** and **GitHub Codespaces** with zero-CLI setup.

## Architecture

- **Zero external runtime dependencies**: No `node_modules`, no Python or `clouddive` CLI required.
- **Browser-sandbox brain (`main.js`)**:
  - Talks directly to `api.cnb.cool`, `api.github.com`, `*.cnb.run`, and `*.app.github.dev` through `cindy.fetch` with Cindy's encrypted vault (`cnb_token`, `github_token` with `gh-cli` priority, `clouddive_api_token`).
  - **Dynamic spec enforcement**: maps `default_cpus` / profile `cpus` to GitHub Codespaces SKUs (`basicLinux32gb` / `standardLinux32gb` / `premiumLinux` / `largePremiumLinux`) and patches CNB `.cnb.yml` losslessly (never force-killing running workspaces; returns `restartRequired: true`). Auto-aligns `default_resolution` (including `auto`) via live Xtigervnc resize and syncs `auto_overlay` to the running gateway.
  - Opens 20fps remote browser streams inside Cindy's right sidebar via `cindy.preview` with graceful `HOST_NOT_READY` guidance when triggered from `mainView` without a foreground task.
  - Supports `default`, `by-workdir`, and `by-session` (`session_id` / `task_kind` / `workdir`) profile matching using only host-forged `sessionContext` fields.
- **Built-in Node JSON-RPC worker (`node/worker.cjs`)**:
  - Method-scoped `node.secretBindings` (`cnb_git_token`, `gateway_sync_token`, `archive_key`, `github_sync_pat`) injected by Cindy Host only on allowlisted bootstrap/sync/patch RPC methods (zero secrets in `/kv`, `BroadcastChannel`, or logs).
  - `cnb/bootstrap_repo`, `cnb/sync_secrets` (with fail-closed anonymous access verification & archive-key rotation guard), `cnb/patch_spec` (lossless `.cnb.yml` patcher), `github/sync_secrets` (via `gh secret set --app codespaces` stdin pipe).
  - `local/scan_clouddive_home` (non-secret `~/.config/clouddive` importer) and `realpath`-confined `local/read_workdir_file` / `local/write_workdir_file`.
- **Native UI surfaces**:
  - **Statusbar Quick Remote Browser (`statusbar.trailing` popover → `ui/quick-browser.html`)**: native MCP Apps popover (`@modelcontextprotocol/ext-apps`) with URL go bar, CNB/GitHub profile switcher, live resolution chips, and one-click Sidebar Open / Save / Shut Down / Restart.
  - **Settings (`ui/settings.html` + `mcpApps.host.settings[]`)**: dual-backend readiness summary, Zero-CLI One-Click Private Repo Init wizard, credential vault & archive-key management, `~/.config/clouddive` importer, per-profile CPU/resolution tuning, and built-in Doctor.
  - **Left-Nav Workspace Console (`mainView` → `ui/workspace.html`)**: top Remote Browser URL Go Bar, one-click Init modal, multi-profile status grid, live resolution & CPU tuning, non-destructive restart prompt, and archive history viewer.

## Verification

1. **Unit tests** (from repo root):
   ```bash
   node --test tests/test_cindy_plugin.mjs tests/test_viewer_browser_bar.mjs
   ```
2. **Forge preflight & packaging** (in Cindy):
   - `ghost_forge_pack({ dir: "<abs>/plugins/cindy-clouddive", intent: "check" })`
   - `ghost_forge_pack({ dir: "<abs>/plugins/cindy-clouddive" })` → outputs `clouddive-1.1.0.cindy`
