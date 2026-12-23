# CloudDive Cindy Plugin (`plugins/cindy-clouddive`)

Native **Cindy v3** plugin (`id: "clouddive"`) for on-demand, encrypted, persistent Linux cloud desktops powered by [CloudDive](../../README.md) across **CNB** and **GitHub Codespaces**.

## Architecture

- **Zero external dependencies**: No `node_modules`, no Python or `clouddive` CLI required at runtime.
- **Browser-sandbox brain (`main.js`)**:
  - Talks directly to `api.cnb.cool`, `api.github.com`, `*.cnb.run`, and `*.app.github.dev` through `cindy.fetch` with Cindy's encrypted secret vault (`cnb_token`, `github_token` with `gh-cli` priority, `clouddive_api_token`).
  - Launches 20fps live desktop streams inside Cindy's right sidebar via `cindy.preview`.
  - Renders live progress, desktop status, and human-in-the-loop handoff chat cards (`card-update` v2 + `card-action`).
  - Deposits browser/desktop screenshots directly into Cindy's media vault (`as: "media"` → `xdt_image_urls`).
- **Minimal built-in Node JSON-RPC worker (`node/worker.cjs`)**:
  - `local/scan_clouddive_home`: allowlisted read-only scan of `~/.config/clouddive` non-sensitive config (`config.env` / `profile.env` / `active.env`), strictly never reading `secrets.env`.
  - `local/read_workdir_file` / `local/write_workdir_file`: `realpath`-confined text file transfer between the current local Cindy workdir and cloud `/workspace`.
- **Native UI surfaces**:
  - `ui/settings.html` + `mcpApps.host.settings[]`: credential vault management, one-click strong gateway token generator, profile manager + `~/.config/clouddive` importer, unified searchable preferences (`default_resolution = 1920x1080`), and built-in Doctor.
  - `ui/workspace.html` (`mainView` with dual-theme `assets/nav.svg`): multi-profile dashboard with live wake, sidebar open, Xtigervnc live resolution switching, encrypted save/teardown, and archive viewer.

## Directory Layout

```text
plugins/cindy-clouddive/
├── ghost.json                # Cindy v3 manifest (9 tools, preview, network, node, mainView, settingsHtml, mcpApps.host.settings, locales, readme, manual)
├── main.js                   # Browser-sandbox plugin brain
├── node/worker.cjs           # Pure Node JSON-RPC 2.0 helper (zero dependencies)
├── ui/
│   ├── settings.html|css|js  # Plugin detail settings page
│   └── workspace.html|css|js # Left-nav Workspace Console (mainView)
├── assets/
│   ├── icon.png              # Brand mark (≤ 180 KiB)
│   └── nav.svg               # Dual-theme light/dark navigation SVG
├── locales/
│   ├── en.json
│   └── zh-CN.json
├── intro/
│   ├── en.md
│   └── zh-CN.md
└── manual/
    ├── getting-started/MANUAL.md
    └── automation/MANUAL.md
```

## Development & Verification

1. **Syntax & unit tests** (from repo root):
   ```bash
   node --test tests/test_cindy_plugin.mjs
   ```
2. **Preflight validation in Cindy** (via Forge):
   - `ghost_forge_pack({ dir: "<abs>/plugins/cindy-clouddive", intent: "check" })`
3. **Install locally into Cindy**:
   - `ghost_forge_install({ dir: "<abs>/plugins/cindy-clouddive" })`
4. **Package distributable `.cindy`**:
   - `ghost_forge_pack({ dir: "<abs>/plugins/cindy-clouddive" })` → outputs `clouddive-<version>.cindy` (gitignored).
