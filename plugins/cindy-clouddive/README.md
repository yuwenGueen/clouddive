# CloudDive Cindy Plugin (`plugins/cindy-clouddive`, v0.6.1)

Native **Cindy v3** plugin (`id: "clouddive"`, pre-release `v0.6.1` strictly `< 1.0.0`) designed from the ground up for **zero-profile one-step launch**, **zero-CLI consumer onboarding**, **host hybrid mode with memory-only global AI model hot-injection**, and **multi-scope isolated workspaces**, turning CloudDive into a **built-in remote Web browser & persistent Linux cloud desktop** inside Cindy across **CNB (recommended)** and **GitHub Codespaces**, backed by an **independent local plugin directory (`~/.clouddive-plugin`)** and **multi-scope isolated `VaultProvider` domains (`vaults/<scope>/`)**.

## Architecture

- **3-Step Consumer Onboarding (0-Profile Auto-Entry)**:
  1. **Step 1 — Cloud Backend**: Two-card selector defaulting to **CNB (Recommended)** (direct CN access, free compute) with **GitHub Codespaces** side by side.
  2. **Step 2 — Connect Once, Reuse by Default**: Symmetric CNB & GitHub in-place credential onboarding (write-only to Cindy encrypted vault; CNB inputs include a circular **`?`** help button launching a built-in visual token permission guide modal backed by `assets/cnb-token-guide.jpg`; GitHub automatically detects local `gh` CLI login to skip PAT entry). Once connected, collapses cleanly into a status strip with one-click token rotation and auto-reuses credentials for every future profile.
  3. **Step 3 — Auto-Discover Orgs & Private Repos (`ui/discover_account_repos`)**: Lists only **Private** repositories (public repos strictly filtered), lightly probes `.cnb.yml` / `.devcontainer/devcontainer.json` with bounded concurrency, pins unbound existing CloudDive repos at the top, and offers dual-mode **Attach Existing Repo** (`ui/attach_existing_repo`) vs **Create New Private Repo** (`ui/init_repo`).
- **Lossless Existing Repo Attachment & Secret Adoption**:
  - Never overwrites existing `.cnb.yml`, `.devcontainer/devcontainer.json`, or remote `CLOUDDIVE_ARCHIVE_KEY`; re-verifies `Private` visibility (`PUBLIC_REPO_REFUSED` on public repos).
  - **CNB**: Worker read-only remote secret inspection (`cnb/inspect_remote_secrets` for isolated/ephemeral scopes; `cnb/inspect_remote_secrets_global*` for global Vault matching exact saved Host secret bindings) returns only booleans and 8-char SHA-256 fingerprints (zero plaintext). Matches bind seamlessly to global Vault; mismatches default to **lossless isolated Vault adoption** (`cnb/adopt_remote_secrets_to_scope` / `cnb/adopt_remote_secrets_to_scope_global`), copying remote `CLOUDDIVE_API_TOKEN` & `CLOUDDIVE_ARCHIVE_KEY` directly into `vaults/<scope>/secrets.enc` inside Worker without touching remote repos, CLI configs, or running workspaces. Also supports `sync-api-token-only` (`cnb/sync_secrets_api_only` / `cnb/sync_secrets_scoped`, keeping remote `CLOUDDIVE_ARCHIVE_KEY` untouched) and `user-supplied-token`.
  - **GitHub**: Supports reusing local `CLOUDDIVE_API_TOKEN`, pasting the repo's original token, or syncing `CLOUDDIVE_API_TOKEN` only (`github/sync_secrets_gh_api_only` / `github/sync_secrets_pat_api_only` / `github/sync_secrets_scoped`, never overwriting `CLOUDDIVE_ARCHIVE_KEY`).
- **Independent Plugin Home & Multi-Scope Isolated VaultProvider (`node/vault-provider.cjs` + `node/worker.cjs`)**:
  - Standalone plugin directory defaulting to `~/.clouddive-plugin` (`CLOUDDIVE_PLUGIN_HOME` override), schema v2, `0700`/`0600` permissions, `realpathSync` confinement, and three-layer Fail-Closed isolation (`vaults/<scope>/`). Supports multi-account discovery via isolated tokens without touching global Vault. See [`docs/LOCAL_VAULT_CONTRACT.md`](./docs/LOCAL_VAULT_CONTRACT.md).
  - Hardcoded-allowlist `vault/proxy_fetch` matching `ghost.json` (`api.cnb.cool`, `api.github.com`, `*.cnb.run`, `*.app.github.dev`), rejecting custom `Host`/`Authorization` headers and `3xx` redirects, with secret scrubbing on all responses and errors.
- **Native UI surfaces**:
  - **Right-Side CloudDive Console (`panel` `position: "tab"` → `ui/panel.html`)**: opened by clicking the「使用 / Use」button on the plugin page (decluttered 0-profile cold start with collapsible expert options, collapsible "Try these workflows" scenario templates, Light/Dark/Auto theme toggle, explicit online/offline avatar dots, 10-char host naming & inline rename, CPU-adaptive FPS (`2C→20 / 4-8C→30 / 16C+→60`) & live switching, host-aware filtered Chat AI models with live verification & custom OpenAI-compatible providers, independent Live Voice configuration & WS handshake probe, and Preferences).
  - **Built-in Live Cloud Desktop (`mcpApps.host.views` global `desktop-live` → `ui/desktop-live.html`)**: zero-cooldown, zero external-link popup built-in cloud desktop opened from top-right titlebar 🌐, session header, `⌘+⌥+⇧+D`, or statusbar popover; renders a clean human-friendly Quick Start card on `PROFILE_NOT_CONFIGURED` (with one-click local GitHub launch or CNB guide, never exposing internal Agent directives).
  - **Statusbar Quick Control (`statusbar.trailing` popover → `ui/quick-browser.html`)**: compact MCP Apps popover (`@modelcontextprotocol/ext-apps`) with automatic online/offline dot indicator, profile switcher, live resolution chips, built-in desktop launch, and lifecycle controls.
  - **In-Place Basic Connection Settings (`ui/settings.html` + `mcpApps.host.settings[]`)**: platform selection (CNB / GitHub with local `gh` detection), CNB token saving with inline scope guide image, one-click private repo attach/create, and compact configured overview pointing to CloudDive Console.
  - **Native Recommendations (`ghost.json` `recommendations`)**: 5 ready-to-run cloud desktop workflows localized in `zh-CN` and `en`.

## Verification

1. **Unit tests** (from repo root):
   ```bash
   node --test tests/test_cindy_plugin.mjs tests/test_orca_plugin.mjs tests/test_viewer_browser_bar.mjs
   ```
2. **Forge preflight & packaging** (in Cindy):
   - `ghost_forge_pack({ dir: "<abs>/plugins/cindy-clouddive", intent: "check" })`
   - `ghost_forge_pack({ dir: "<abs>/plugins/cindy-clouddive" })` → outputs `clouddive-0.6.1.cindy`
