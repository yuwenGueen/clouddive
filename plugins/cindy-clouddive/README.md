# CloudDive Cindy Plugin (`plugins/cindy-clouddive`, v1.4.0)

Native **Cindy v3** plugin (`id: "clouddive"`) designed from the ground up for **zero-CLI new users** and **multi-scope isolated workspaces**, turning CloudDive into a **built-in remote Web browser & persistent Linux cloud desktop** inside Cindy across **CNB** and **GitHub Codespaces**, backed by an **independent local plugin directory (`~/.clouddive-plugin`)** and **multi-scope isolated `VaultProvider` domains (`vaults/<scope>/`)**.

## Architecture

- **Pure zero-CLI experience**: Assumes users have never installed `clouddive` CLI or `~/.config/clouddive`. Zero `node_modules`, zero Python or CLI runtime prerequisites. Legacy CLI import is tucked into a collapsed bottom section (*Advanced & Migration*) in Settings.
- **Browser-sandbox brain (`main.js`)**:
  - For **global-inherit profiles** (`vaultMode: "inherit"`, default): talks directly to `api.cnb.cool`, `api.github.com`, `*.cnb.run`, and `*.app.github.dev` through `cindy.fetch` with Cindy's encrypted vault (`cnb_token`, `github_token` with `gh-cli` priority for GitHub backend only, `clouddive_api_token`).
  - For **isolated-Vault profiles** (`vaultMode: "isolated"`, `vaultScope: "<scope>"`): strictly routes API & gateway requests through Node Worker's hardcoded-allowlist `vault/proxy_fetch` (Fail-Closed, never falls back to global Cindy Vault).
  - **Always-on redacted readiness diagnostics**: `clouddive_status` and `clouddive_manage({ operation: "doctor" })` always return pure-boolean `backends` (`cnb` / `github`), `secrets`, `pluginHome` (including multi-scope `scopes`), and zero-CLI `nextStep` guidance even when no profiles are configured — and explicitly prevent `connect_account` from being called for CNB setup.
  - **Dynamic spec enforcement**: maps `default_cpus` / profile `cpus` to GitHub Codespaces SKUs and patches CNB `.cnb.yml` losslessly (never force-killing running workspaces; returns `restartRequired: true`). Auto-aligns `default_resolution` (including `auto`) via live Xtigervnc resize and syncs `auto_overlay`.
  - **Independent CNB secret filenames**: newly created CNB profiles automatically derive `clouddive-<safe-profile-id>.yml` (customizable in the optional collapsible section), while existing legacy profiles remain backward compatible with `clouddive.yml`.
- **Independent Plugin Home & Multi-Scope Isolated VaultProvider (`node/vault-provider.cjs` + `node/worker.cjs`)**:
  - Standalone plugin directory defaulting to `~/.clouddive-plugin` (overridable via `CLOUDDIVE_PLUGIN_HOME`), schema v2, strictly enforced at `0700` (dirs) / `0600` (metadata, keyfiles & encrypted vault files) with `realpathSync` confinement and symlink-escape blocking:
    - `manifest.json` (`schemaVersion: 2`, `defaultVaultScope: "default"`), `profiles/index.json` (non-secret mirror of `/kv` profiles), `vaults/default/provider.json`, `vaults/<isolated-scope>/`, `state/`.
  - Three-layer Fail-Closed isolation for isolated scopes (`vaults/<scope>/`): physical directory confinement, cryptographic isolation (per-scope `.master.key` or `passphraseEnv` + AES-256-GCM + scrypt + scope-bound AAD), and zero fallback to global `default` Vault. See [`docs/LOCAL_VAULT_CONTRACT.md`](./docs/LOCAL_VAULT_CONTRACT.md).
  - Hardcoded-allowlist `vault/proxy_fetch` matching `ghost.json` (`api.cnb.cool`, `api.github.com`, `*.cnb.run`, `*.app.github.dev`), rejecting custom `Host`/`Authorization` headers and `3xx` redirects, with secret scrubbing on all responses and errors.
- **Native UI surfaces**:
  - **Plugin-Page "Use" Quick Workbench Panel (`panel` with `position: "tab"` → `ui/panel.html`)**: compact all-in-one right workbench with wrapping hero status card & read-only Vault badge, CNB pending-spec restart strip, multi-profile switcher chips, and 3 lightweight tabs: *Workbench* (URL direct bar, 2×3 live resolution grid, 2×2 quick actions, inline archive/doctor drawers, read-only isolated Vault token updater), *New* (in-place write-only `CNB_TOKEN` save, zero-CLI private repo init, **new-profile Vault isolation switch**, optional custom CNB secrets repo/filename), and *Prefs* (narrow-column stacked full-width preference controls, reliable plugin home & multi-scope Vault overview with per-scope token update).
  - **Statusbar Quick Remote Browser (`statusbar.trailing` popover → `ui/quick-browser.html`)**: native MCP Apps popover (`@modelcontextprotocol/ext-apps`) with URL go bar, CNB/GitHub profile switcher, live resolution chips, and one-click Sidebar Open / Save / Shut Down / Restart.
  - **Left-Nav Workspace Console (`mainView` → `ui/workspace.html`)**: zero-CLI onboarding empty state, top Remote Browser URL Go Bar, "+ New / Init Cloud Desktop" panel with Vault isolation switch, multi-profile status grid with read-only Vault badges & per-scope token updater, live resolution & CPU tuning, non-destructive restart prompt, and archive history viewer.
  - **Settings (`ui/settings.html` + `mcpApps.host.settings[]`)**: dual-backend overview, One-Click Private Repo Init wizard with Vault isolation switch, credential vault, read-only Vault badges on profiles & dynamic preferences, plus a collapsed *Advanced & Migration (Optional)* panel exposing Independent Plugin Home, multi-scope Vault overview, and optional legacy CLI migration.

## Verification

1. **Unit tests** (from repo root):
   ```bash
   node --test tests/test_cindy_plugin.mjs tests/test_viewer_browser_bar.mjs
   ```
2. **Forge preflight & packaging** (in Cindy):
   - `ghost_forge_pack({ dir: "<abs>/plugins/cindy-clouddive", intent: "check" })`
   - `ghost_forge_pack({ dir: "<abs>/plugins/cindy-clouddive" })` → outputs `clouddive-1.4.0.cindy`
