# CloudDive Cindy Plugin (`plugins/cindy-clouddive`, v1.3.0)

Native **Cindy v3** plugin (`id: "clouddive"`) designed from the ground up for **zero-CLI new users**, turning CloudDive into a **built-in remote Web browser & persistent Linux cloud desktop** inside Cindy across **CNB** and **GitHub Codespaces**, backed by an **independent local plugin directory (`~/.clouddive-plugin`)** and a **pluggable `VaultProvider` abstraction**.

## Architecture

- **Pure zero-CLI experience**: Assumes users have never installed `clouddive` CLI or `~/.config/clouddive`. Zero `node_modules`, zero Python or CLI runtime prerequisites. Legacy CLI import is tucked into a collapsed bottom section (*Advanced & Migration*) in Settings.
- **Browser-sandbox brain (`main.js`)**:
  - Talks directly to `api.cnb.cool`, `api.github.com`, `*.cnb.run`, and `*.app.github.dev` through `cindy.fetch` with Cindy's encrypted vault (`cnb_token`, `github_token` with `gh-cli` priority for GitHub backend only, `clouddive_api_token`).
  - **Always-on redacted readiness diagnostics**: `clouddive_status` and `clouddive_manage({ operation: "doctor" })` always return pure-boolean `backends` (`cnb` / `github`), `secrets`, `pluginHome` (including active `VaultProvider`), and zero-CLI `nextStep` guidance even when no profiles are configured — and explicitly prevent `connect_account` from being called for CNB setup.
  - **Dynamic spec enforcement**: maps `default_cpus` / profile `cpus` to GitHub Codespaces SKUs and patches CNB `.cnb.yml` losslessly (never force-killing running workspaces; returns `restartRequired: true`). Auto-aligns `default_resolution` (including `auto`) via live Xtigervnc resize and syncs `auto_overlay`.
  - Opens 20fps remote browser streams inside Cindy's right sidebar via `cindy.preview` with graceful `HOST_NOT_READY` fallback.
- **Independent Plugin Home & Pluggable VaultProvider (`node/vault-provider.cjs` + `node/worker.cjs`)**:
  - Standalone plugin directory defaulting to `~/.clouddive-plugin` (overridable via `CLOUDDIVE_PLUGIN_HOME`), completely decoupled from `~/.config/clouddive`, strictly enforced at `0700` (dirs) / `0600` (metadata & encrypted vault files) with `realpathSync` confinement and symlink-escape blocking:
    - `manifest.json`, `profiles/index.json` (non-secret mirror of `/kv` profiles), `vault/provider.json`, `state/`.
  - Pluggable `VaultProvider` interface defaulting to **`cindy-vault`** (Cindy Host safeStorage), with standardized **`local-vault`** adapters (`file-encrypted` AES-256-GCM, loopback-only `local-http`, and off-by-default allowlisted `exec-bridge`). See [`docs/LOCAL_VAULT_CONTRACT.md`](./docs/LOCAL_VAULT_CONTRACT.md).
  - Method-scoped `node.secretBindings` (`cnb_git_token`, `gateway_sync_token`, `archive_key`, `github_sync_pat`) for zero-CLI CNB/GitHub private repo init and lossless `.cnb.yml` patching.
- **Native UI surfaces**:
  - **Plugin-Page "Use" Quick Workbench Panel (`panel` with `position: "tab"` → `ui/panel.html`)**: click **Use / 使用** directly on the CloudDive card in Cindy's Plugins page to slide open a compact all-in-one right workbench (hero status card with state-aware actions & graceful `HOST_NOT_READY` signed preview handoff, CNB pending-spec restart strip, multi-profile quick switcher chips, and 3 lightweight tabs: *Workbench* with URL direct bar / 2×3 live resolution grid / 2×2 quick actions & inline archive history, *New* with dual-backend credential badges & zero-CLI private repo init, and *Prefs* with live-synced preferences & independent `~/.clouddive-plugin` / Vault status).
  - **Statusbar Quick Remote Browser (`statusbar.trailing` popover → `ui/quick-browser.html`)**: native MCP Apps popover (`@modelcontextprotocol/ext-apps`) with URL go bar, CNB/GitHub profile switcher, live resolution chips, and one-click Sidebar Open / Save / Shut Down / Restart.
  - **Left-Nav Workspace Console (`mainView` → `ui/workspace.html`)**: zero-CLI onboarding empty state, top Remote Browser URL Go Bar, "+ New / Init Cloud Desktop" panel, multi-profile status grid, live resolution & CPU tuning, non-destructive restart prompt, and archive history viewer.
  - **Settings (`ui/settings.html` + `mcpApps.host.settings[]`)**: dual-backend overview, One-Click Private Repo Init wizard, credential vault, profiles & dynamic preferences, plus a collapsed *Advanced & Migration (Optional)* panel exposing Independent Plugin Home, VaultProvider status check, and optional legacy CLI migration.

## Verification

1. **Unit tests** (from repo root):
   ```bash
   node --test tests/test_cindy_plugin.mjs tests/test_viewer_browser_bar.mjs
   ```
2. **Forge preflight & packaging** (in Cindy):
   - `ghost_forge_pack({ dir: "<abs>/plugins/cindy-clouddive", intent: "check" })`
   - `ghost_forge_pack({ dir: "<abs>/plugins/cindy-clouddive" })` → outputs `clouddive-1.3.0.cindy`
