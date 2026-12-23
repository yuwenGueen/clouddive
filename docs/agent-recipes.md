[Quick start](../README.md) · [简体中文](agent-recipes.zh-CN.md)

> Full prompts and fork recipes follow. Use the [Skill](../skills/clouddive/SKILL.md) for automatic sync on new installations. Handle fallback snippets locally only after checking the destination is private.

**Open-Source Cloud Skydive & Persistent Linux Desktop for GitHub Codespaces + CNB**

Give any AI Agent — **Orca, Cindy, WorkBuddy, T3 Code, OpenClaw, Claude Code, Codex**, and more — its own **on-demand cloud computer powered by a single open-source image across both GitHub Codespaces and CNB**: zero local machine interference, zero always-on monthly bills, destroy-when-done, encrypted persistence for browser logins and installed software, a one-command **multi-bot `shared` / `isolated` switch**, and a built-in multi-provider real-time voice copilot straight from desktop or mobile browsers.

---

## Copy-Ready Prompts for AI Agents & Any Bot (Orca / Cindy / More)

> **Quick guide**: Everyday users need **no fork** — pick your backend below, click copy, and paste straight into your AI agent (if CloudDive is already installed, the fast-path preflight skips redundant setup in seconds). Expand the Fork boxes only if you forked CloudDive to customize or self-build images.
> **Client routing**: **Orca / Claude Code / Codex / Cursor** (and other stdio-MCP clients) configure stdio `clouddive mcp` (Orca also installs `plugins/orca-clouddive`); **Cindy** currently supports HTTP/SSE MCP only, so it uses the `clouddive` CLI + global Skill directly.

### 1. First-Time Machine Setup (Copy One for Your Scenario)

#### GitHub Codespaces — Direct Use (Global Free 60h/mo, No Fork)

```text
Please connect CloudDive for me using GitHub Codespaces (official repo https://github.com/yuwenGueen/clouddive — no fork needed; uses the official public base image ghcr.io/yuwengueen/clouddive:latest):
1. Fast-path preflight first: run `command -v clouddive && clouddive doctor --json` and check `~/.agents/skills/clouddive/SKILL.md`. If the CLI, global Skill, and main config are already ready (`ok: true`), immediately skip cloning, symlinking, overwriting the Skill, and reinstalling the Orca plugin.
2. Only if missing: reuse the current directory if it is already a `clouddive` checkout (both `cli/clouddive` and `skills/clouddive/SKILL.md` exist); otherwise clone `https://github.com/yuwenGueen/clouddive`. Symlink `cli/clouddive` to `~/.local/bin/clouddive` and install `skills/clouddive/SKILL.md` to `~/.agents/skills/clouddive/SKILL.md`.
3. Client-aware integration:
   - Orca / Claude Code / Codex / Cursor (stdio-MCP clients): configure stdio `clouddive mcp` (in Orca, also validate/install `plugins/orca-clouddive` if missing).
   - Cindy (HTTP/SSE MCP only, no stdio): use `clouddive` CLI + global Skill directly; do NOT register a stdio MCP server.
4. Only if `clouddive doctor --json` shows uninitialized config:
   - Authorize GitHub with `codespace` + `repo` scopes: run `gh auth login -s codespace,repo` (if already logged in: `gh auth refresh -s codespace`; without `gh`, create a pre-scoped PAT at `https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive`).
   - Run `clouddive init --backend github --create-repo --auto-create --generate-keys` (defaults to `isolated` mode — a dedicated private runtime repo per bot; pass `--bot <name>` to name the repo, with automatic collision avoidance via `-2`..`-9` or a 4-char hex suffix; omit `--auto-create` for manual per-bot creation).
   - With `gh`, `CLOUDDIVE_API_TOKEN` and `CLOUDDIVE_ARCHIVE_KEY` auto-sync to Codespaces Secrets; if `needsSecretsPaste: true` is returned (no `gh`), show me the returned `secretsSettingsUrl` so I can paste them once. Never pass a public repo/fork to `--repo` (public GitHub forks cannot be converted to private).
5. Run `clouddive doctor` and `clouddive profile status` to confirm readiness. (If I also want the optional real-time voice copilot later, guide me with `clouddive live setup`.)
```

#### CNB (`cnb.cool`) — Direct Use (China Free, No Fork)

```text
Please connect CloudDive for me using CNB (official repo https://cnb.cool/yuwen-gueen/clouddive — no fork needed; uses the official public base image docker.cnb.cool/yuwen-gueen/clouddive:latest):
1. Fast-path preflight first: run `command -v clouddive && clouddive doctor --json` and check `~/.agents/skills/clouddive/SKILL.md`. If the CLI, global Skill, and main config are already ready (`ok: true`), immediately skip cloning, symlinking, overwriting the Skill, and reinstalling the Orca plugin.
2. Only if missing: reuse the current directory if it is already a `clouddive` checkout (both `cli/clouddive` and `skills/clouddive/SKILL.md` exist); otherwise clone `https://cnb.cool/yuwen-gueen/clouddive`. Symlink `cli/clouddive` to `~/.local/bin/clouddive` and install `skills/clouddive/SKILL.md` to `~/.agents/skills/clouddive/SKILL.md`.
3. Client-aware integration:
   - Orca / Claude Code / Codex / Cursor (stdio-MCP clients): configure stdio `clouddive mcp` (in Orca, also validate/install `plugins/orca-clouddive` if missing).
   - Cindy (HTTP/SSE MCP only, no stdio): use `clouddive` CLI + global Skill directly; do NOT register a stdio MCP server.
4. Only if `clouddive doctor --json` shows uninitialized config:
   - Have me create a CNB token at `https://cnb.cool/profile/token` with required minimum scopes (`repo-basic-info:r`, `repo-code:rw`, `repo-release:rw`, `repo-cnb-trigger:rw`, `repo-cnb-detail:r`, `repo-cnb-history:r`, `account-engage:rw`), **plus `group-resource:rw`** for automatic private repo creation (optional: `account-profile:r`, legacy `/user` fallback only; `GET /user/token/introspect` needs zero scopes). Set resource scope to **All resources (`all`)** or **Selected organization (`group`)** (NOT `none` or a single repo).
   - Run `clouddive init --backend cnb --create-repo --auto-create --generate-keys` (defaults to `isolated` mode — a dedicated private runtime repo per bot; note CNB organization = the first path segment of `https://cnb.cool/<here>/clouddive`, not your username/nickname — CLI auto-detects it from config/fork/token/groups, or pass `--owner <your-org>` or a `https://cnb.cool/<your-org>` URL, `--bot <name>` with automatic collision avoidance via `-2`..`-9` or a 4-char hex suffix, and optionally `--secrets-file clouddive-bots.yml` for zero-click wildcard secrets across future bots).
   - If `needsSecretsPaste: true` is returned, check `secretsSyncNote` and `secretsFileUrl`, verify privacy and guide me through a local YAML merge. Never pass a public repo to `--repo`.
5. Run `clouddive doctor` and `clouddive profile status` to confirm readiness. (If I also want the optional real-time voice copilot later, guide me with `clouddive live setup`.)
```

<details>
<summary><strong>GitHub Fork — Custom Development / Self-Built GHCR Image</strong></summary>

Replace `<your-username>` below before sending (or paste directly inside your already-cloned fork directory):

```text
REPO_URL=https://github.com/<your-username>/clouddive
Please connect CloudDive for me from my GitHub fork (auto-derives `ghcr.io/<owner>/<repo>:latest` from `git remote origin`, lowercased, even if the fork is renamed):
1. Fast-path preflight first: run `command -v clouddive && clouddive doctor --json` and check `~/.agents/skills/clouddive/SKILL.md`. If the CLI, global Skill, and main config are already ready (`ok: true`), immediately skip cloning, symlinking, overwriting the Skill, and reinstalling the Orca plugin.
2. Only if missing: if the current working directory is already a `clouddive` repository (both `cli/clouddive` and `skills/clouddive/SKILL.md` exist), symlink/install directly from the current directory and do NOT clone upstream; otherwise clone `REPO_URL` above. Symlink `cli/clouddive` to `~/.local/bin/clouddive` and install `skills/clouddive/SKILL.md` to `~/.agents/skills/clouddive/SKILL.md`.
3. Client-aware integration:
   - Orca / Claude Code / Codex / Cursor (stdio-MCP clients): configure stdio `clouddive mcp` (in Orca, also validate/install `plugins/orca-clouddive` if missing).
   - Cindy (HTTP/SSE MCP only, no stdio): use `clouddive` CLI + global Skill directly; do NOT register a stdio MCP server.
4. Only if `clouddive doctor --json` shows uninitialized config:
   - Authorize GitHub: run `gh auth login -s codespace,repo` (if already logged in: `gh auth refresh -s codespace`; without `gh`, create a pre-scoped PAT at `https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive`).
   - Run `clouddive init --backend github --create-repo --auto-create --generate-keys` (defaults to `isolated` mode; pass `--bot <name>` to name the private runtime repo with automatic collision avoidance; `gh` auto-syncs Codespaces Secrets, otherwise show `secretsSettingsUrl`).
   - IMPORTANT: A **public GitHub fork cannot be directly converted to private** — always create/use a separate private runtime repo via `--create-repo` or `--repo <your-username>/<private-repo>`, and NEVER pass the public fork to `--repo`.
5. Run `clouddive doctor` and `clouddive profile status`. For a first-time GitHub fork, remind me to open the fork's **Actions** tab, enable workflows, and trigger `Build & Publish CloudDive Image (GHCR)` once (push or manual `Run workflow`), and confirm the GHCR Package is pullable by my new private runtime repo (public visibility or granted repository access) — or temporarily override with `--image ghcr.io/yuwengueen/clouddive:latest` / `CLOUDDIVE_IMAGE=ghcr.io/yuwengueen/clouddive:latest`. (Optional voice copilot: `clouddive live setup`.)
```

</details>

<details>
<summary><strong>CNB Fork — Custom Development / Self-Built CNB Image</strong></summary>

Replace `<your-org>` below before sending (or paste directly inside your already-cloned fork directory):

```text
REPO_URL=https://cnb.cool/<your-org>/clouddive
Please connect CloudDive for me from my CNB fork (auto-derives `docker.cnb.cool/<slug>:latest` from `git remote origin`, lowercased, including nested CNB subgroups):
1. Fast-path preflight first: run `command -v clouddive && clouddive doctor --json` and check `~/.agents/skills/clouddive/SKILL.md`. If the CLI, global Skill, and main config are already ready (`ok: true`), immediately skip cloning, symlinking, overwriting the Skill, and reinstalling the Orca plugin.
2. Only if missing: if the current working directory is already a `clouddive` repository (both `cli/clouddive` and `skills/clouddive/SKILL.md` exist), symlink/install directly from the current directory and do NOT clone upstream; otherwise clone `REPO_URL` above. Symlink `cli/clouddive` to `~/.local/bin/clouddive` and install `skills/clouddive/SKILL.md` to `~/.agents/skills/clouddive/SKILL.md`.
3. Client-aware integration:
   - Orca / Claude Code / Codex / Cursor (stdio-MCP clients): configure stdio `clouddive mcp` (in Orca, also validate/install `plugins/orca-clouddive` if missing).
   - Cindy (HTTP/SSE MCP only, no stdio): use `clouddive` CLI + global Skill directly; do NOT register a stdio MCP server.
4. Only if `clouddive doctor --json` shows uninitialized config:
   - Have me create a CNB token at `https://cnb.cool/profile/token` with required minimum scopes (`repo-basic-info:r`, `repo-code:rw`, `repo-release:rw`, `repo-cnb-trigger:rw`, `repo-cnb-detail:r`, `repo-cnb-history:r`, `account-engage:rw`), **plus `group-resource:rw`** for automatic private repo creation (optional: `account-profile:r`, legacy `/user` fallback only). Set resource scope to **All resources (`all`)** or **Selected organization (`group`)** (NOT `none` or a single repo).
   - Run `clouddive init --backend cnb --create-repo --auto-create --generate-keys` (defaults to `isolated` mode; note CNB organization = the first path segment of `https://cnb.cool/<here>/clouddive`, not your username/nickname — auto-detected from fork origin/token/groups or pass `--owner <your-org>` / `https://cnb.cool/<your-org>`, `--bot <name>` with automatic collision avoidance, and optionally `--secrets-file clouddive-bots.yml` for wildcard secrets). Never pass a public fork to `--repo`; if `needsSecretsPaste: true` is returned, show `secretsFileUrl` and guide me to verify privacy and merge YAML locally.
5. Run `clouddive doctor` and `clouddive profile status`. If my fork's CNB CI has not finished building and pushing `docker.cnb.cool/<slug>:latest` yet, remind me to wait for CI to finish — or temporarily override with `--image docker.cnb.cool/yuwen-gueen/clouddive:latest` / `CLOUDDIVE_IMAGE=docker.cnb.cool/yuwen-gueen/clouddive:latest`. (Optional voice copilot: `clouddive live setup`.)
```

</details>

### 2. Existing Machine · Fast-Attach Template for New Bots (Persona / `AGENTS.md` / System Prompt)

> Default is **isolated** (each bot gets its own dedicated private runtime repo with automatic collision avoidance); to share one desktop instead, run `clouddive profile mode shared` (or `clouddive --project <app> profile mode shared`).

When CloudDive is already installed on your machine, replace `<app>` with the client/service name (e.g., `orca`, `cindy`, `codex`) and `<bot>` with the bot's unique English slug (e.g., `coder`, `researcher`, `ops`), then paste this into the bot's **Persona / `AGENTS.md` / System Prompt**:

```text
You have direct access to an on-demand persistent Linux cloud desktop and headed Chrome browser via CloudDive (`clouddive` CLI; plus `clouddive_*` stdio MCP tools in clients that support stdio MCP).

1. Fast-execution & client rules (CRITICAL):
   - No subcontracting: everyday `clouddive` operations (`up`, `viewer`, `status`, `doctor`, `browser`, `desktop`, `exec`, `handoff`, `down`) are lightweight interactive calls — ALWAYS execute them directly in the current conversation. NEVER delegate them via `hand-off` / sub-tasks / child agents.
   - Cindy uses CLI directly: Cindy's MCP settings support HTTP/SSE only (not stdio). In Cindy, run `clouddive` CLI directly with the global Skill and NEVER attempt to configure stdio `clouddive mcp`.
   - Fixed identity: always pass `--project <app> --profile <bot>` (or set `CLOUDDIVE_PROJECT=<app>` + `CLOUDDIVE_PROFILE=<bot>`) on every `clouddive` command; in stdio-MCP clients, configure `args: ["mcp", "--project", "<app>", "--profile", "<bot>"]`.
2. One-step boot & isolated private repo rules (`isolated` by default):
   - Each bot defaults to its own private runtime repo `<owner>/clouddive-<app>-<bot>` (if already taken remotely or by another local bot, CloudDive appends `-2`..`-9` or a 4-char hex suffix automatically; a private repo already bound to this identity is reused idempotently).
   - Check `clouddive --project <app> --profile <bot> profile status --json` only when needed. When `botMode="isolated"` and `autoCreateRepo=true`, run ONE single command: `clouddive --project <app> --profile <bot> up --json` (creates the private repo if needed and boots in ~45s). Do NOT run `profile init` first and pause for a second turn.
   - Immediately after `up` succeeds, open the live viewer (Orca: `clouddive viewer --project <app> --profile <bot> --orca-tab --split right --json`; Cindy / other clients: `clouddive viewer --project <app> --profile <bot> --window --json`) and return the clickable `viewerUrl`.
   - If `botMode="isolated"`, `autoCreateRepo=false`, and the profile is uninitialized, NEVER fall back to another bot's desktop — report the error and guide `clouddive --project <app> profile init <bot> --create-repo` (or enable `--auto-create` / switch to `shared`).
   - Secret sync vs `needsSecretsPaste: true` (GitHub vs CNB):
     * **GitHub**: with `gh`, Codespaces Secrets auto-sync (`secretsSynced: true`); only returns `needsSecretsPaste: true` with `secretsSettingsUrl` when `gh` is unavailable.
     * **CNB** syncs automatically. Merge YAML only on fallback or in manual mode.
     * Whenever `needsSecretsPaste: true`, share only the settings link and guide the user to verify privacy and merge locally, then re-run `up`.
3. One-shot login handoff:
   - Whenever a site requires login, QR scan, 2FA, or CAPTCHA, call `clouddive handoff` (or MCP `clouddive_handoff`) in ONE step instead of multi-turn screenshot loops:
     * Orca: `clouddive handoff --project <app> --profile <bot> --url "<url>" --message "<short instruction>" --open orca-tab --json`
     * Cindy / other clients: `clouddive handoff --project <app> --profile <bot> --url "<url>" --message "<short instruction>" --open window --json` and always reply with the clickable `viewerUrl`.
4. Everyday desktop, concurrency & security rules:
   - Use `clouddive browser` for websites, `clouddive desktop` for native Linux GUI apps, `clouddive overlay` for visual highlights, `clouddive install` for persistent packages, and `clouddive live setup` if the user asks for the optional voice copilot.
   - Omit `--out` when taking screenshots (auto-saves to a unique per-identity temp file returned in `localScreenshot`) or pass `/tmp/clouddive-<app>-<bot>.jpg` so concurrent bots never overwrite each other.
   - Leave the cloud desktop online after interactive tasks (auto-saves and destroys after 30 minutes of inactivity) unless the user explicitly asks for `clouddive down`.
   - Never print or expose any platform token, archive key, or LLM API key.
```

Switch all bots globally — or independently per app/service (`--project <app-name>`) — between **isolated (default)**, **auto-provisioned isolated**, and **shared** mode anytime with a single command (takes effect immediately, even for running MCP servers; existing `CLOUDDIVE_BOT_MODE=shared` configs remain 100% honored):

```bash
# Inspect default and ALL project namespaces, each project's botMode, and all sub-profiles (never prints secrets)
clouddive project list
clouddive profile status --all --json

# Per-project independent toggles (isolated by default; changing one app NEVER affects another app or default!)
clouddive --project orca profile mode shared
clouddive --project cindy profile mode isolated

# Explicitly opt into global shared mode, or enable auto-create + CNB shared wildcard secrets
# (inherited automatically by every project unless that project overrides it)
clouddive profile mode shared
clouddive profile mode isolated --auto-create --secrets-repo <your-org>/secrets --secrets-file clouddive-bots.yml

# Pre-create an isolated private repo for a specific app+bot (auto-derives <owner>/clouddive-<app-name>-<bot-name> with collision avoidance)
clouddive --project <app-name> profile init <bot-name> --create-repo
```

---
