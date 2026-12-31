[Quick start](../README.md) · [简体中文](reference.zh-CN.md)

## Installation and client setup

- Preview with `sh install.sh --dry-run`. The installer reuses a trusted local checkout first. Otherwise `--mirror cnb|github` (or `CLOUDDIVE_MIRROR`) selects the source and `--dir` (or `CLOUDDIVE_INSTALL_DIR`) overrides `~/.local/share/clouddive`. Updates require a clean main branch and fast-forward only.
- Preview clients with `clouddive setup --dry-run --json`. Run `clouddive setup --client auto` to configure Claude Code, Cursor and Codex, or select `claude-code|cursor|codex`. Backups are adjacent to originals. Merging existing TOML requires Python 3.11+. Conflicts stay intact with status `review`.
- `clouddive setup --client cindy` only recommends the CLI and global Skill (when the native `clouddive` Cindy plugin is installed, Cindy prioritizes `ghost_call(ghost_id="clouddive")` directly without needing the CLI). Auto detection checks Orca. After reviewing the plugin, `clouddive setup --client orca` approves installation of the bundled plugin with MCP registration.
- CNB defaults to `main:clouddive-bots.yml` in `<org>/secrets`. Override with `--secrets-repo` and `--secrets-file`. All matching `clouddive-*` repos in your organization can use the shared pair. Use this only with trusted repos. Check `.cnb.yml` imports on existing runtime repos.
- Sync requires authenticated private visibility and anonymous HTTP 401, 403 or 404. On failure, read `secretsSyncNote`, verify privacy and merge the YAML from your local terminal. Keep JSON and logs containing secrets private. Use `CLOUDDIVE_CNB_AUTO_SYNC=0` for manual mode.
- A different archive key blocks sync to preserve encrypted snapshots. Restore the original pair on a new machine. Use `--force` for deliberate key rotation only after backing up keys and archives.

## Command Cheat Sheet

| Use Case | Command Example | Notes |
| :--- | :--- | :--- |
| Initialize (Wizard / Auto-Create) | `clouddive init` (3-step wizard)<br>`clouddive init --backend github --create-repo --auto-create --generate-keys`<br>`clouddive init --backend cnb --create-repo --auto-create --generate-keys` | Interactive 3-step onboarding or one-shot setup; supports `--create-repo` (auto-creates private repo with collision avoidance), `--bot`/`--name`, `--owner`, `--image`, `--cpus`, `--resolution`, `--auto-create`, `--secrets-file` |
| Read-Only Health Check | `clouddive doctor` / `clouddive doctor --json` (supports `--project` / `--profile` / `--mode`) | Checks config, CNB/GitHub `/user` token validity & `X-OAuth-Scopes` (`codespace`/`repo`), `CLOUDDIVE_API_TOKEN`, `secrets.env` `0600` mode, local deps, and non-blocking optional `voice` status (never prints secrets) |
| Multi-App & Multi-Bot Profiles | `clouddive [--project <app>] profile mode shared\|isolated [--auto-create] [--secrets-file clouddive-bots.yml]`<br>`clouddive [--project <app>] profile init <bot> --create-repo`<br>`clouddive [--project <app>] [--profile <bot>] profile sync-triggers [--dry-run]`<br>`clouddive project list` / `profile status --all` | Two-level `--project <app>` + `--profile <bot>` isolation (e.g. `<app>/<bot>` -> `clouddive-<app>-<bot>`) with per-project `shared`/`isolated` switches, automatic inheritance of root tokens & `shared-secrets.env`, and `profile sync-triggers` to losslessly add CNB Web Trigger buttons to existing private CNB repos |
| Boot / Status / Teardown | `clouddive up [--cpus <N>] [--resolution default\|auto\|WxH]` (GitHub also supports `--machine` / `--location`)<br>`clouddive status` / `clouddive down` | Reuses running instances; explicit `--cpus`/`--resolution` losslessly patches bootstrap files only when changed (CNB `.cnb.yml` / GitHub `devcontainer.json` `containerEnv.CLOUDDIVE_RESOLUTION`) and never force-restarts running instances (8c = 2× and 16c = 4× 4c core-hours). On `Xtigervnc` (default `auto`), resolutions can also be switched live without restart from Viewer Settings or `POST /viewer/resolution` / `POST /resolution` (`Xvfb` fallback remains boot-time only). `down` encrypt-saves then destroys (GitHub runs `DELETE` directly to protect the 15 GB cap) |
| Manual Encrypted Snapshot | `clouddive save` | Uploads a fresh snapshot to your private `state-store` Release without shutting down |
| Live Stream (+ Built-in 🎙️ Voice & Tool Drawer) | `clouddive viewer --window` / `--orca-tab --split right` | Supports `--mode auto\|h264\|jpeg\|novnc`, `?overlay=0` quiet viewer toggle, collapsible HUD **工具** drawer (AI Chat / Files / Clipboard / Terminal / Settings), narrow-screen persistent top-bar audio toggle + active-audio prompt bar, and `--embed` chromeless canvas mode |
| Built-in AI Chat Setup, Status & Logs | `printf '%s' "$API_KEY" \| clouddive chat setup --provider qwen --scope independent --api-key-stdin [--apply-live] [--json]`<br>`clouddive chat status [--json]`<br>`clouddive chat logs [--limit 20] [--json]` (alias: `chat history`) | Configures the Viewer **AI 对话** ReAct assistant (9 providers: `qwen`/`deepseek`/`ark`/`zhipu`/`openai`/`gemini`/`openrouter`/`cnb`/`custom`; default 40 iterations, configurable 1–100 via `CLOUDDIVE_CHAT_MAX_ITERATIONS`), writes independent or shared private CNB Secrets (enforcing a strict `visibility === "private"` gate and auto-patching `.cnb.yml` `imports:`) or GitHub Codespaces Secrets / local `0600` `secrets.env`, hot-pushes memory config via Bearer `POST /chat/config`, and inspects bounded redacted in-memory chat timelines, tool steps, and `autoTakeover`/`handoff`/`aborted` flags via Bearer `GET /chat/history` |
| Voice Copilot Setup Wizard | `clouddive live setup` (3-step TTY wizard)<br>`clouddive live setup --provider qwen\|glm\|gemini\|openai\|custom --target local\|cloud\|both [--api-key-stdin] [--sync-github] [--json]` | Losslessly saves `config.env` + `0600` `secrets.env`, outputs placeholder CNB YAML & exact secrets URL, or syncs GitHub Codespaces Secrets via `gh` stdin (zero key echo) |
| Local Voice Copilot | `clouddive live --window`<br>`clouddive live --provider auto\|qwen\|glm\|gemini\|openai\|custom --window` | Auto-loads saved voice config/keys from `config.env`/`secrets.env` (shell env wins), keeps API keys strictly on `127.0.0.1`, auto-falls back ports `18867..18920` |
| Voice Debug Timeline | `clouddive live debug [show\|status\|on\|off\|clear] [--limit N] [--session ID] [--json]` | Inspects or controls volatile redacted in-memory realtime voice diagnostics (enabled by default; disable default with `CLOUDDIVE_LIVE_DEBUG=0`; prints concise timeline or raw JSON) |
| One-Shot Login Handoff | `clouddive handoff --url <url> --message "<hint>" --open orca-tab --json` | Single call to boot, open URL, show callout, reuse viewer, hand over control, wait, and clear overlays on return |
| Fast Web Search | `clouddive search "<query>" [--limit 6] [--quiet] [--json]` | Zero-browser structured web search via `POST /web-search` (SearXNG → Tavily → China-direct Bing CN → Bing Global; unwraps Bing `ck/a` URLs and filters ads); also exposed as MCP `clouddive_web_search` and realtime voice `web_search` |
| Browser Automation | `clouddive browser open\|snapshot\|click\|type\|wait\|dialog\|fetch\|screenshot ... [--no-context] [--quiet]`<br>`clouddive browser snapshot --scope viewport` · `click --role button --name "Sign in"`<br>`clouddive browser wait --state hidden --selector ".loading" --url-wait "/dashboard"`<br>`clouddive browser dialog --accept [--prompt-text "..."]` / `--dismiss`<br>`clouddive browser fetch "/api/me" [--method POST --header "X-A: 1" --body '{"k":1}']`<br>`clouddive browser batch --steps '[{"action":"click","role":"button","name":"Delete"},{"action":"dialog","accept":true},{"action":"wait","state":"hidden","selector":".spin"}]' [--continue-on-error] [--quiet]` | Drives headed Chrome via Playwright/CDP with **multi-step `batch` execution** (up to 40 consecutive local steps, now including `dialog`, `fetch`, and state-based `wait`, per-step smooth cursor overlays, and instant `409/125` human-takeover preemption), **global hover-reveal auto-hover** (`clickStrategy: "hover_reveal"` when non-modal hover-revealed controls are occluded, never bypassing active modals or using `force=True`), **smart focus recovery** (`focusStrategy`) and structured modal diagnostics (`errorCategory` / `modalKind`), **state-based `wait`** (`state="visible"|"hidden"` + `url` match across iframes), **deadlock-free JS `alert`/`confirm`/`prompt` capture & `dialog` control**, **authenticated in-page `fetch`** (same-session `window.fetch()`, 24k text truncation, binary metadata only, rejects `file://`/`javascript:`/`data:`), **viewport-scoped `snapshot --scope viewport`** + **ARIA `role`/`name` locator with cross-`iframe` fallback**, **on-demand `browser.detach`**, crashed-tab self-healing, and stale Chrome lock cleanup. Page actions automatically return compact `excerpt` + viewport-prioritized interactive `elements` (`--no-context` / `include_context: false` to omit) |
| Full-Desktop GUI Control | `clouddive desktop screenshot --grid --out /tmp/clouddive-<project>-<bot>-grid.jpg`<br>`clouddive desktop click --x 640 --y 400 --intent "Click Confirm" [--quiet]`<br>`clouddive desktop windows` / `launch "<cmd>"` | Operates any X11 window with live AI cursor ripples (supports `--quiet` / MCP `quiet`); immediate `409` abort when a human takes over; omitting `--out` saves to a unique temp path |
| Dynamic Screen Overlays | `clouddive overlay box\|arrow\|callout\|cursor\|list\|clear` | Renders highlight boxes, arrows, step callouts, and AI cursor on the live stream |
| Control Handoff & Wait | `clouddive control user\|agent`<br>`clouddive control wait --until agent --timeout 300` | Manually transfer/reclaim control or long-poll until the human returns control |
| Remote Exec & File Transfer | `clouddive exec "<bash cmd>"`<br>`clouddive upload <local> <remote>` / `download <remote> <local>` | `/exec` strips all secrets; `/workspace/.clouddive/local/bin` is automatically on `PATH` |
| Persistent Packages | `clouddive install apt:jq pip:httpx npm:tsx`<br>`clouddive packages list\|remove\|sync` | Persisted in `/workspace/.clouddive/packages.txt` and idempotently restored in the background on boot |
| Archives & Logs | `clouddive archives` / `clouddive logs` | Lists private encrypted snapshots (GitHub / CNB Releases) and workspace status logs |
| Sanitized Feedback Issue | `clouddive feedback "<text>" [--type feature\|bug\|ux\|question] [--title "..."] [--dry-run] [--json]` | Files a redacted feedback/bug issue to the upstream CNB or GitHub repo (or previews with `--dry-run`) without leaking tokens or private slugs |

### Natural Language Prompt Examples

Once the Skill or MCP server is installed, just talk to your AI Agent naturally:

- **Login & continue automating**:
  > "Open example.com in CloudDive so I can sign in. Once I click Return to Agent, export this month's report and save it to `/workspace`."
- **Remote desktop tooling & troubleshooting**:
  > "Boot CloudDive, install `apt:htop` and `pip:rich`, then open a terminal and file manager on screen so I can inspect them."
- **Take over or steer by voice from your phone**:
  > "Open the admin dashboard in CloudDive and send me the viewer link — I'll tap 🎙️ Voice on iPhone Safari and walk you through it."

> **Mobile Tip**: On mobile browsers the HUD collapses into a top-right floating pill to keep the viewport unobstructed. When a voice key is configured, **🎙️** appears directly inside the pill with a collapsible top caption strip that never blocks the bottom green return bar or quick-action toolbar. Tap **`Menu` → `↻ Landscape`** for instant 90° full-bleed rotation, and **`Menu` → `Keys` → `Paste / Text`** to paste OTPs or enter CJK text.

---

## AI Client Integration

CloudDive works natively with **Orca, Cindy, WorkBuddy, T3 Code, OpenClaw, Claude Code, Codex**, and any client supporting Agent Skills or MCP:

### 1. Install the Universal Agent Skill (Recommended)

Copy [`skills/clouddive/SKILL.md`](../skills/clouddive/SKILL.md) into the shared local skills directory (auto-discovered by most modern coding agents):

```bash
mkdir -p ~/.agents/skills/clouddive
cp /path/to/clouddive/skills/clouddive/SKILL.md ~/.agents/skills/clouddive/SKILL.md
```

This teaches your Agent the optimal CloudDive workflow (such as using single-shot `clouddive handoff` for logins instead of slow multi-turn screenshot loops).

### 2. Configure the Standard stdio MCP Server (18 Tools)

Add the following configuration to any client that supports **stdio MCP** (**Orca, Claude Code, Codex, Cursor, WorkBuddy, T3 Code, OpenClaw**, etc.):

> **Note for Cindy users**: When the native `clouddive` Cindy plugin is installed, invoke its plugin tools (`ghost_call(ghost_id="clouddive")`) directly without installing the CLI. If the plugin is not installed, note that Cindy's MCP settings currently support **HTTP/SSE only (stdio is not supported)** — install the global Skill (`~/.agents/skills/clouddive/SKILL.md`) and invoke the `clouddive` CLI directly instead of registering a stdio MCP server.

```json
{
  "mcpServers": {
    "clouddive": {
      "command": "clouddive",
      "args": ["mcp"]
    }
  }
}
```

When wiring up multiple bots across multiple apps/services on the same machine (e.g. Orca, Codex, Cursor, OpenClaw), pass both `--project <app-name>` and `--profile <bot-name>` (or `CLOUDDIVE_PROJECT` + `CLOUDDIVE_PROFILE` environment variables):

```json
{
  "mcpServers": {
    "clouddive": {
      "command": "clouddive",
      "args": ["mcp", "--project", "<app-name>", "--profile", "<bot-name>"]
    }
  }
}
```

> Or via environment variables: `"env": { "CLOUDDIVE_PROJECT": "<app-name>", "CLOUDDIVE_PROFILE": "<bot-name>" }`. Running `clouddive --project <app-name> profile mode shared|isolated` (or updating root mode) reloads dynamically on the next MCP tool call with zero restart needed.

Included 18 tools: `clouddive_up`, `clouddive_status`, `clouddive_exec`, `clouddive_web_search`, `clouddive_browser`, `clouddive_desktop`, `clouddive_overlay`, `clouddive_upload`, `clouddive_download`, `clouddive_viewer`, `clouddive_control`, `clouddive_handoff`, `clouddive_wait_control`, `clouddive_install`, `clouddive_packages`, `clouddive_save`, `clouddive_down`, `clouddive_archives`.

### 3. Multi-App (`--project`) & Multi-Bot (`--profile`) Isolation + Automatic Private Repo Provisioning

| Scope / Mode | Command | Routing & Directory Layout |
| :--- | :--- | :--- |
| **Default namespace (no `--project`)** | `clouddive profile mode shared\|isolated` | 100% backward compatible: uses `~/.config/clouddive/` (shared) and `~/.config/clouddive/profiles/<bot>/` (isolated, auto-derives `<owner>/clouddive-<bot>`). |
| **Per-project `shared`** | `clouddive --project orca profile mode shared` | Routes all bots under `--project orca` to `~/.config/clouddive/projects/orca/` (automatically inheriting `~/.config/clouddive/` if `projects/orca/config.env` has no dedicated `CLOUDDIVE_REPO`). Changing `orca` never affects `cindy` or `default`. |
| **Per-project `isolated`** | `clouddive --project <app> profile mode isolated [--auto-create]` | Routes `--project <app> --profile <bot>` to `~/.config/clouddive/projects/<app>/profiles/<bot>/`, auto-deriving unique private repo `<owner>/clouddive-<app>-<bot>` (or `<owner>/clouddive-<app>` when profile is empty/`default`). Automatically inherits root `CLOUDDIVE_AUTO_CREATE_REPO`, `CLOUDDIVE_SECRETS_REPO`, `CLOUDDIVE_SECRETS_FILE`, `CNB_TOKEN`/`GITHUB_TOKEN`, and `shared-secrets.env` unless overridden in that project. |
| **Cross-project overview** | `clouddive project list [--json]`<br>`clouddive profile status --all [--json]` | Lists `default` and every project under `~/.config/clouddive/projects/*` along with each project's `botMode` and all sub-profiles (never prints secrets). |

**Automatic Private Repo Provisioning (`--create-repo` / `CLOUDDIVE_AUTO_CREATE_REPO`)**:
- **Auto-derived repo, collision avoidance & strict privacy red line**: `clouddive init --create-repo` and `clouddive [--project <app>] profile init <bot> --create-repo` derive `<owner>/clouddive-<slug>` (default namespace; `init` without `--bot` falls back to `<owner>/clouddive-default`) or `<owner>/clouddive-<app>-<slug>` (project namespace, all matching CNB `allow_slugs: ["<owner>/clouddive-*"]`) from your project/root config or authenticated user/org. For **new / first-time auto-derived bindings**, CloudDive probes whether the target slug already exists remotely (including public repos and existing private repos) or is bound to another local `(project, profile)`, and automatically skips collisions (and `409`/`422` creation races) via `-2`..`-9` followed by a 4-char random hex suffix (returning `requestedRepo` and `renamedDueToCollision: true`). A private repo **already bound to the current `(project, profile)`** is reused idempotently. When **`--repo <public-repo>` is passed explicitly** (including a public fork), CloudDive never renames it — it **immediately aborts with `SECURITY REFUSAL`**. If CNB returns `403` due to missing `group-resource:rw`, it stops with a clear scope fix link instead of falling back.
- **Dynamic default image derivation (zero `Sync fork` conflicts)**: Base image precedence is `--image` > `CLOUDDIVE_IMAGE` > `git remote origin` of the CloudDive checkout (`github.com/<owner>/<repo>` → `ghcr.io/<owner>/<repo>:latest`; `cnb.cool/<slug>` → `docker.cnb.cool/<slug>:latest`, supporting HTTPS, SSH, `ssh://`, and multi-level CNB subgroups, lowercased) > official default image. When a non-upstream fork image is used, `init`, `profile init`, and `doctor` display a non-blocking hint.
- **GitHub Codespaces (`--backend github`) — 100% End-to-End Automatic**: Creates the private repo via `POST /user/repos` (personal) or `POST /orgs/<owner>/repos` (org), idempotently writes `.devcontainer/devcontainer.json` via the Contents API, writes `0600` local profile files reusing your `GITHUB_TOKEN`/`gh auth token` with fresh dedicated keys, and injects `CLOUDDIVE_API_TOKEN` & `CLOUDDIVE_ARCHIVE_KEY` into Codespaces Secrets via `gh secret set` over **stdin** (never in argv). Under `--auto-create`, when `secretsSynced` succeeds, `clouddive up` continues straight into booting the Codespace with zero manual steps (and gracefully falls back to manual instructions if `gh` is unavailable or lacks scope).
- **CNB (`--backend cnb`) — Shared Wildcard Secrets Mode (100% Zero-Click) or Per-Bot Secret Paste**:
  - **Zero-Click Shared Wildcard Mode (`--secrets-file` / `CLOUDDIVE_SECRETS_FILE`)**: Create one shared secrets file in your CNB secret vault (e.g. `https://cnb.cool/<org>/secrets/-/blob/main/clouddive-bots.yml`) with `allow_slugs: ["<org>/clouddive-*"]` (the trailing `-` **safely excludes** the public `<org>/clouddive` repo while matching every `<org>/clouddive-<app>-<bot>` repo!) and store the matching `CLOUDDIVE_API_TOKEN` & `CLOUDDIVE_ARCHIVE_KEY` in `~/.config/clouddive/shared-secrets.env` (`chmod 0600`), then enable `clouddive profile mode isolated --auto-create --secrets-repo <org>/secrets --secrets-file clouddive-bots.yml`. Every new project/bot automatically inherits root tokens and `shared-secrets.env` (`secretsMode: "shared-file"`, `needsSecretsPaste: false`, `secretsSynced: true`), so `clouddive up` / MCP `clouddive_up` creates the private repo and boots straight through with **zero web clicks**!
  - **Per-Bot Independent Secrets Mode (`profile mode isolated --no-secrets-file`)**: Creates the private repo via `POST /<owner>/-/repos`, idempotently pushes `.cnb.yml` (pointing to `https://cnb.cool/<secrets-repo>/-/blob/main/clouddive-[<project>-]<slug>.yml`) via a one-shot `0700` `GIT_ASKPASS` script deleted immediately in `finally` (never placing `CNB_TOKEN` in CLI args, URLs, or logs), writes `0600` local profile files with fresh dedicated keys, and syncs automatically. Manual mode returns `secretsFileUrl` + the exact 3-line YAML snippet (`needsSecretsPaste: true`). Paste once, then run `clouddive [--project <app>] up --profile <bot>`.
- **Per-command overrides & backward compatibility**: Explicit `CLOUDDIVE_CONFIG_DIR` keeps highest priority (100% backward compatible); otherwise mode precedence is `--mode` > `CLOUDDIVE_BOT_MODE` > `<project_home>/config.env` > `~/.config/clouddive/config.env` > **`isolated` (default)** (unprofiled `default` usage continues routing normally, and existing `CLOUDDIVE_BOT_MODE=shared` configs stay shared). `CLOUDDIVE_AUTO_CREATE_REPO` defaults to `false` (no silent repo creation on `up` without opt-in) and can be enabled via `clouddive init --auto-create` or `clouddive profile mode isolated --auto-create`. `clouddive profile status --json`, `clouddive status --json`, `clouddive up --json`, and MCP `clouddive_status` include `"project"`, `"profile"`, `"identity"` (e.g. `"cindy/ops"` or `"default"`), and `"botMode"`.

### 4. Deep Orca Integration (Embedded Split Tab, Bot Templates & Sidebar Plugin)

If you use **Orca**, you can also enable embedded browser split tabs (`--orca-tab`), copy-ready new Bot templates, and the open-source right-sidebar control panel plugin (`plugins/orca-clouddive/`). See the dedicated guide: [`docs/orca.md`](orca.md) *(Chinese)*.

---

## Local Tests

```bash
node tests/test_crypto_stream.mjs
node tests/test_cleanroom_modules.mjs
python3 -B -m unittest discover -s tests -p 'test_*.py' -v
node tests/test_server_idle.mjs
node tests/test_skydive.mjs
node tests/test_ephemeral_and_env.mjs
node tests/test_quiet_overlays.mjs
node tests/test_build_info.mjs
node tests/test_clipboard_and_files.mjs
node tests/test_viewer_tools.mjs
node tests/test_live_resolution.mjs
node tests/test_privilege_drop.mjs
node tests/test_audio_stream.mjs
node tests/test_live_copilot.mjs
node tests/test_live_reliability.mjs
node tests/test_live_debug.mjs
node tests/test_web_search.mjs
node tests/test_chat_agent.mjs
node tests/test_web_triggers_and_unlock.mjs
node tests/test_wave1_smooth.mjs
node tests/test_wave2_smooth.mjs
```

---

## License

Released under the **MIT License**. See [`LICENSE`](../LICENSE) for details.
