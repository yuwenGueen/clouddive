<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/clouddive-dark.svg">
    <img src="docs/brand/clouddive.svg" width="164" alt="CloudDive">
  </picture>
</h1>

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
   - If `needsSecretsPaste: true` is returned, show me the returned `secretsFileUrl` and YAML snippet so I can paste it once. Never pass a public repo to `--repo`.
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
   - Run `clouddive init --backend cnb --create-repo --auto-create --generate-keys` (defaults to `isolated` mode; note CNB organization = the first path segment of `https://cnb.cool/<here>/clouddive`, not your username/nickname — auto-detected from fork origin/token/groups or pass `--owner <your-org>` / `https://cnb.cool/<your-org>`, `--bot <name>` with automatic collision avoidance, and optionally `--secrets-file clouddive-bots.yml` for wildcard secrets). Never pass a public fork to `--repo`; if `needsSecretsPaste: true` is returned, show `secretsFileUrl` and the YAML snippet so I can paste it once.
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
     * **CNB**: with a configured wildcard `secretsFile` (e.g. `clouddive-bots.yml` + local `shared-secrets.env`), secrets sync with zero clicks (`secretsSynced: true`); for per-bot secrets or first-time wildcard setup, `up` returns `needsSecretsPaste: true` with `secretsFileUrl` and a 3-line YAML snippet.
     * Whenever `needsSecretsPaste: true`, share the returned `secretsSettingsUrl` / `secretsFileUrl` and snippet so the user can add it once, then re-run `up`.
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

## Why CloudDive?

When asking an AI Agent to browse the web, log into dashboards, run scripts, or operate GUI software, you quickly hit four recurring pain points:

- **Fighting over your own machine**: Local browser automation steals window focus, hijacks your cursor, and interrupts whatever you are doing.
- **Tethered to your laptop**: Close your lid or step away with just your phone, and you can neither dispatch tasks nor scan a login QR code for your AI.
- **Always-on cloud VMs waste money**: Paying 24/7 for an idle cloud desktop that sits unused most of the day burns budget unnecessarily.
- **Ephemeral sandboxes forget everything**: Ordinary disposable containers wipe website sessions, installed CLI/GUI tools, and workspace files as soon as they shut down.

**CloudDive solves this cleanly**: one open-source base image works identically on both **[GitHub Codespaces](https://github.com/features/codespaces) (global free tier)** and **[CNB (`cnb.cool`)](https://cnb.cool) (China free tier)**. Switch backends anytime with `--backend github` or `--backend cnb` (default), reusing every `search`, `browser`, `desktop`, `overlay`, `handoff`, `viewer`, and `live` command plus all 18 MCP tools with zero differences. Keep **0 running instances and $0 always-on cost** when idle; boot a full Linux desktop (default `1280×800`, configurable via `--resolution`) on demand in **~35–60 seconds**, automatically decrypting and restoring Chrome logins, installed tools, and workspace files from your own private Release; tear it down immediately when finished — or walk away and let the container **auto-encrypt, upload, and destroy itself after 30 minutes of inactivity**.

---

## GitHub Codespaces vs CNB Backends

| Dimension | GitHub Codespaces (`--backend github`) | CNB (`--backend cnb`, CLI default) |
| :--- | :--- | :--- |
| **Network & Regions** | Global native regions (`SoutheastAsia`, `WestUs2`, `WestEurope`, etc.; ideal for global sites & APIs) | Direct high-speed access in mainland China (ideal for domestic sites, Feishu/Lark, WeChat/WeCom workflows) |
| **Free Tier Reference** | GitHub Free: **120 core-hours/month** (**60 hours/month** on default 2-core `basicLinux32gb`) + **15 GB** free storage | CNB free personal cloud-native development quota |
| **Default Machine Spec** | 2-core `basicLinux32gb` (overridable via `--machine` / `--cpus` / `--location`; `--machine` takes precedence, `--cpus` queries `/codespaces/machines` with static fallback; 120 core-hours/mo ≈ 60h @ 2c, 30h @ 4c, 15h @ 8c, 7.5h @ 16c) | Keeps existing `.cnb.yml` `cpus` (new repos default to 4 cores; overridable via `--cpus`, which losslessly patches `runner.cpus` only on change; note 8c = 2× and 16c = 4× 4c core-hour usage) |
| **Public Base Image** | `ghcr.io/yuwengueen/clouddive:latest` (auto-built on fork via GitHub Actions; auto-derived from fork `origin`) | `docker.cnb.cool/yuwen-gueen/clouddive:latest` (auto-derived as `docker.cnb.cool/<slug>:latest` from fork `origin`) |
| **Encrypted State Archive** | Private GitHub Release (`state-store`), same `CLDVGCM1` AES-256-GCM format | Private CNB Release (`state-store`), same `CLDVGCM1` AES-256-GCM format |
| **Secrets Injection** | Private GitHub repo `Settings -> Secrets -> Codespaces` | Private CNB secrets repo (`allow_slugs` allowlist) |
| **Shutdown & Anti-Billing** | `clouddive down` saves then **`DELETE`s the Codespace directly** (prevents stopped instances from exhausting the 15 GB storage cap); after 30m idle the container prefers self-delete and falls back to stop if lacking delete scope | `clouddive down` saves then stops and removes the workspace record; after 30m idle the container self-stops |
| **Best For** | Global network access, GitHub ecosystem users, or a cross-region backup cloud desktop | Daily driver in mainland China, ~35s ultra-fast cold starts |

---

## Key Features

- **Zero Local Interference, Zero Always-On Bills**: Runs independently in the cloud so you can dispatch tasks or take over even with your laptop closed or from a phone alone. After 30 minutes of inactivity by default, the container encrypts, uploads, and shuts itself down autonomously — no local cron job required.
- **20fps WebCodecs H.264 + 4:4:4 Lossless-Chroma Still Refinement**: Built-in low-latency video streaming defaults to **HD** (one-click switch to **SD** bandwidth-saver) and automatically pushes a crisp `yuvj444p` 4:4:4 still frame after ~350ms of stillness so fine code and CJK text remain razor-sharp. Automatically degrades to MJPEG or noVNC when WebCodecs is unsupported, and freezes the last frame with a frosted status card on disconnect or power-off — never flashing a black screen.
- **Built-in Multi-Provider Real-Time Voice + Vision Copilot (Same Link on Desktop & iPhone 🎙️)**:
  - Merged directly into the container's single authenticated gateway `:18866` (`WSS /viewer/live`) — no extra local service or extra port needed.
  - Pure WebSocket with zero heavy SDK dependencies across **4+1 real-time providers**: **Alibaba Cloud DashScope Qwen-Omni** (direct in China), **Zhipu GLM-Realtime** (direct in China), **Google Gemini 4 Live**, **OpenAI Realtime**, and **Custom** OpenAI-Realtime-compatible endpoints.
  - Add one or more API keys to your private GitHub Codespaces Secrets or CNB secrets repo, open the viewer URL on desktop (Orca tab / standalone window) or **iPhone Safari**, tap **🎙️ Voice** to talk while watching the screen, and hot-swap providers from the dropdown at any time. Built-in end-to-end resilience keeps long voice sessions alive: upstream `1000/1001/1005/1006/1011/1012/1013` & `go_away` exponential backoff reconnect (up to 5 attempts, auto-resetting after 10s in `ready`), dual RFC 6455 Ping + JSON `ping/pong` heartbeat with 2-miss tolerance against reverse-proxy control-frame stripping, plus frontend `voiceWs` backoff auto-reconnect, one-click **重连** button, and instant `401` session-expiry handling. When no voice keys are configured, the button stays hidden with zero clutter.
  - Also retains the optional local mode **`clouddive live`** for users who prefer keeping model API keys strictly on `127.0.0.1`.
- **Skydive Dynamic Desktop Annotation Overlay & Smooth Human-Like Cursor**: Overlays real-time SVG/HTML annotations onto the live stream over SSE — highlight boxes (`box`), directional arrows (`arrow`), top step callouts (`callout`), and an AI virtual cursor with **180–360ms cubic-eased smooth gliding (`requestAnimationFrame` with subtle micro-arc and `prefers-reduced-motion` fallback)**, an edge-clamped dark micro pill label beside the pointer, and a soft sky-blue click halo/ripple. Routine `browser` interactions (`click`/`fill`/`type`/`hover`/`select`/`scroll` and `batch` steps without `--intent`) stay visually restrained by emitting only the gliding cursor + micro pill label without obstructing the page with top banners or highlight boxes, while preserving explicit `--intent`, `open`/`new_tab` navigation callouts, explicit `POST /overlay`, and `handoff` warning banners. Supports 3-layer quiet suppression anytime: container env `CLOUDDIVE_AUTO_OVERLAY=0`, per-call `--quiet` (API `quiet`/`no_overlay`, MCP `quiet: true`), and Viewer `?overlay=0` / `localStorage` toggle (always keeping critical `handoff` warning banners visible).
- **Built-in AI Natural-Language Chat Drawer + Multi-Step ReAct Engine (`viewer-chat.mjs` + `chat-agent.mjs` + `chat-secrets.mjs`)**: Click **对话** in the top HUD (or open the side panel's 1st tab **AI 对话**, panel default stays collapsed) to command the cloud desktop in natural language with interleaved streaming replies, **compact single-line collapsible tool step cards**, and a **live bottom running timer pill** (pulsing dot + real-time step status such as `4/12 · 点击「美食」` + live `M:SS` stopwatch + one-tap stop, auto-hiding when done; strict zero-`innerHTML` XSS safety, `segments` with backward-compatible `content` & `steps`, 15s SSE keepalive heartbeats, disconnect auto-sync vs manual-stop distinction, `web_search` / `browser` / `exec` / `desktop` / `overlay` / `control`, capped at 12 tool iterations, instant `AbortController` stop, two-tier auto-takeover on fresh prompts when idle while immediately halting on mid-turn human takeover `409/125` and never stealing active `clouddive handoff` waiters), optional 640p desktop screenshot attachment (`attachScreen`), and strictly in-memory bounded history (never persisted to `/workspace` or `state-store` Releases). Auto-discovers 8 OpenAI-compatible providers (`qwen`, `deepseek`, `ark`, `zhipu`, `openai`, `gemini`, `openrouter`, `custom`) with standard `OPENAI_BASE_URL` / `OPENAI_API_BASE` support (including userinfo redaction and keyless loopback discovery for local LiteLLM / One-API / Ollama gateways), 3-tier precedence (`memory override > CLOUDDIVE_CHAT_* > generic LLM env keys`), a **searchable quick model picker** (`GET /viewer/chat/models` with 30s cache, `?refresh=1`, live `/v1/models` badge or preset fallback, plus bottom manual model ID input that switches in memory while preserving existing `baseUrl`/`apiKey`/`visionModel`), masked UI/API responses (`****1234`, zero plaintext echo), and 3-tier secret persistence (`memory` / `independent` private CNB secret file with auto `.cnb.yml` `imports:` patching / `shared` lossless YAML merge) guarded by a strict CNB private-repo `403` check. Also configurable and inspectable from your local terminal via **`clouddive chat setup`** (supports `--scope independent|shared|local` and `--apply-live` zero-restart Bearer hot-push), **`clouddive chat status`**, and **`clouddive chat logs` / `chat history`** (`GET /chat/history`).
- **Side-by-Side Docked Viewer Panel (`left | right | overlay`), Live Resolution Switching & On-Demand Remote Audio**: Click **工具** or **对话** in the top HUD (collapsed by default) to open the frosted-glass panel. On desktop viewports `>= 1024px`, the panel defaults to **Side-by-Side Docked Split Mode (`dock-left`, one-click switch between Left Dock / Right Dock / Overlay, persisted in `localStorage`, drag-resizable divider, automatic fallback to overlay `< 1024px`)** so the cloud desktop scales cleanly in the remaining space with zero occlusion, canvas-centered HUD, and `ResizeObserver`-synced 100% accurate pointer/overlay coordinate mapping. Includes **AI 对话**, **Files** (sandboxed `/workspace` listing with `realpath` traversal/symlink protection, drag-and-drop/picker upload up to 100 MiB, safe attachment download, new folder, rename, confirmed delete, and safe read-only text/raster-image preview with strict SVG/HTML XSS protection), **Clipboard** (Cloud ↔ Local bidirectional UTF-8 clipboard sync via `GET/POST /viewer/clipboard` & Bearer `/clipboard`, optional write-and-paste `Ctrl+V`, plus non-intrusive takeover `Ctrl/Cmd+C` sync hint), **Terminal** (bounded `/viewer/exec` running in the `env-policy.mjs` scrubbed environment), and **Settings / Status** (live restart-free resolution presets `1280×800` / `1440×900` / `1600×900` / `1920×1080` / `1920×1200` / `2560×1440` + **Fit to Window** powered by `Xtigervnc` + `xrandr` with automatic `Xvfb + x11vnc` fallback; on-demand remote desktop audio toggle via PulseAudio `clouddive_sink` → `WSS /viewer/audio` → Web Audio API `viewer-audio.mjs`, muted by default with 0% idle CPU overhead and automatic mute during Voice Copilot to prevent echo; local & server-side auto-overlay toggles; idle auto-return control toggle defaulting to 60s via `POST /viewer/preferences`; plus build version/short SHA/builtAt, display backend, security mode, audio readiness, persistent/ephemeral mode, Dock auto-hide, TZ, LANG, redacted proxy, idle timeout, and service health). All `/viewer/*` HTTP & WebSocket endpoints are strictly protected by `viewerAuthorized` and never expose `CLOUDDIVE_API_TOKEN`.
- **Native Ephemeral / Embedded Image Mode (`CLOUDDIVE_EPHEMERAL=1`), Optional Non-Root Privilege Drop & Desktop Parameterization**: External CNB/Docker repos can reuse the public CloudDive image with one command (`CLOUDDIVE_EPHEMERAL=1 CLOUDDIVE_API_TOKEN=... clouddive-boot`) without dummy archive scripts, archive keys, or remote tokens — skipping restore/upload cleanly while keeping gateway auth intact. Optional `CLOUDDIVE_DROP_PRIVILEGES=1` drops X11, D-Bus, PulseAudio, Chrome, automation daemon, `/exec`, `/viewer/exec`, and clipboard/xrandr subprocesses to uid `1000` `clouddive` via `setpriv --no-new-privs` (default `0` to preserve 100% compatibility with CNB, Codespaces, and Docker-in-Docker embeds). Container env vars also parameterize display backend (`CLOUDDIVE_DISPLAY_BACKEND=auto|xtigervnc|xvfb`), remote audio (`CLOUDDIVE_AUDIO=1|0`), Dock auto-hide (`CLOUDDIVE_HIDE_DOCK=1`), timezone (`TZ`/`CLOUDDIVE_TZ`), locale (`CLOUDDIVE_LANG`), and Chrome/session proxy (`CLOUDDIVE_PROXY`, strictly redacted in logs and status APIs).
- **Frictionless Takeover, Two-Tier Smart Auto-Takeover & One-Shot `clouddive handoff`**:
  - Whenever login, QR code scanning, 2FA, or a CAPTCHA is required, the Agent makes a **single call** to `clouddive handoff` (or MCP `clouddive_handoff`) to boot, open the target URL, display guidance, open or reuse the viewer, transfer control, and block until you finish.
  - Reclaim control in milliseconds at any moment by **clicking/typing directly on the stream** or **double-pressing `Esc`** (immediately interrupts in-flight AI actions with `HTTP 409`).
  - If you casually clicked the canvas and forgot to click **`Return to Agent`**, sending a new AI Chat prompt or Voice turn automatically reclaims control once (with a non-intrusive toast), and idle manual control automatically returns to AI after 60s of no human input (`CLOUDDIVE_AUTO_RETURN_MS`, toggleable in Viewer Settings) — while **mid-turn clicks / double-`Esc` always trigger instant `409/125` interruption** and **active external `clouddive handoff` waits (`waitingCount > 0`) are never preempted**.
  - Once done with an explicit handoff, click the pulsing **`✓ Done · Return to Agent`** bar at the bottom (or press `Alt+Shift+R`) to wake the waiting Agent in milliseconds — no need to switch back to chat and type "done".
- **Full Persistent Linux Desktop**: Lightweight Debian 12 Bookworm desktop shell featuring `openbox` (normal switchable maximized Chrome + right-click app menu), dark `tint2` taskbar, `xfce4-terminal`, `pcmanfm` file manager, `mousepad` editor, and `fcitx5` Chinese Pinyin IME (`Ctrl+Space`). Persisted with streaming `AES-256-GCM (CLDVGCM1) + zstd` archives and the **Chromium Allowlist Manifest**:
  - Essential Chrome logins and persistent profile data (`Local State`, `Cookies` / `Network/Cookies`, `Login Data`, `Web Data`, `Preferences` / `Secure Preferences`, `Bookmarks`, `Local Storage`, `Session Storage`, bounded `IndexedDB`, sessions, and extension storage — naturally skipping massive cache folders for smaller, faster snapshots);
  - `/workspace` project files;
  - `/workspace/.clouddive/local/bin` portable user binaries (automatically on `PATH`);
  - `/workspace/.clouddive/config` desktop application configs;
  - `/workspace/.clouddive/packages.txt` declarative packages (installed via `clouddive install apt:... pip:... npm:...` and asynchronously restored in the background whenever the container is rebuilt).
- **Mobile-Ready Out of the Box**: Automatically respects mobile notch and home-indicator safe areas (zero edge clipping) and collapses the top HUD into a compact top-right pill. Supports **one-tap 90° landscape fill** (2.5x+ larger viewing area in portrait with accurately remapped touch taps and swipe scrolling), hides unsupported fullscreen controls on iOS Safari / WeChat / WebViews, auto-collapses menus after toggling landscape or quality, and includes a quick-action bar (`Esc / Enter / ⌫ / Tab / Paste or CJK Input / 🎙️ Voice / 2x Zoom & Pan / Landscape / PgUp / PgDn`).
- **Zero-Dependency Single-File CLI + 18-Tool MCP + Universal Skill + Optional Orca Plugin**:
  - Local CLI depends only on the Python 3 standard library, runs as a single file, and ships with a standard JSON-RPC 2.0 `stdio` MCP Server (18 `clouddive_*` tools, including `clouddive_web_search`) plus a universal [`skills/clouddive/SKILL.md`](skills/clouddive/SKILL.md).
  - Supports standalone app windows (`--window`), Orca embedded split tabs (`--orca-tab`), chromeless embed mode (`?embed=1`), and an optional Orca sidebar plugin (`plugins/orca-clouddive/`).
  - > **Note**: Both real-time voice models and the Orca plugin are **completely optional**. Without configuring any LLM API key or installing any plugin, 100% of CloudDive's core cloud desktop, HD streaming, overlay, takeover, and encrypted persistence features work standalone.

---

## Architecture & Public/Private Security Isolation

```mermaid
flowchart LR
    subgraph Local["Local Machine / Mobile Browser / AI Agent Client"]
        CLI["clouddive CLI & stdio MCP (18 Tools)"]
        CFG["Local Config ~/.config/clouddive (0600 perms)"]
        BROWSER["Desktop / iPhone Safari Single HTTPS URL (Video + Built-in 🎙️ Voice)"]
        LIVE["Optional: Local clouddive live (127.0.0.1:18867, keys stay local)"]
    end

    subgraph Public["Public Open-Source Repo (Zero Personal Data)"]
        IMG["Public Base Image: GHCR (ghcr.io/{owner}/clouddive:latest) / CNB Docker"]
    end

    subgraph Private["Your Private Repo (GitHub Private Repo or CNB Private Repo)"]
        SEC["Private Secrets (GitHub Codespaces Secrets or CNB allow_slugs Vault)"]
        GW["Single-Port Auth Gateway :18866 (Control State Machine + Node X11 Bridge + WSS Video + SSE Overlays + WSS /viewer/live)"]
        DESK["X11 :99 Full Linux Desktop, default 1280x800 (UDS JSON-RPC 2.0 Daemon + Openbox + tint2 + fcitx5 + Chrome)"]
        REL["Private Release: state-store (GitHub / CNB Releases, CLDVGCM1 AES-256-GCM + zstd Encrypted Archive)"]
    end

    CFG -. "Read config & tokens" .-> CLI
    CLI -- "HTTPS Bearer :18866" --> GW
    BROWSER -- "HTTPS + WSS (Stream + Built-in Voice)" --> GW
    LIVE -. "Local tool-call relay" .-> GW
    IMG -- "Pull clean base image" --> GW
    SEC -- "Inject gateway token / archive key / optional voice keys" --> GW
    GW -- "Spawn child processes with all secrets stripped" --> DESK
    DESK <-- "Decrypt & restore on boot / Encrypt & upload on shutdown or idle" --> REL
```

### Strict Public/Private Repository Separation

> **Important Security Notice**: The public repository holds only open-source code and a clean base image. Your personal cookies, website sessions, workspace files, and secrets **must live exclusively in your own private repository (private GitHub repo + Codespaces Secrets, or private CNB repo + private CNB secrets vault)** — never write private snapshots or secrets into a public repository!

| Component | Location | Contents | Security Boundary |
| :--- | :--- | :--- | :--- |
| **Public Code & Base Image** | Public repository (GitHub + GHCR / CNB) | Source code, `Dockerfile`, `.github/workflows/build-image.yml`, desktop defaults, CLI/MCP, tests, docs | Zero secrets, zero personal snapshots, zero private artifacts; any fork can automatically build its own GHCR image |
| **Personal Runtime Repo** | **Your private GitHub or CNB repository** (e.g., `<user-or-org>/my-clouddive`) | `.devcontainer/devcontainer.json` (GitHub) or `.cnb.yml` (CNB), plus private `state-store` Release | Accessible only to you / authorized members; retains up to the latest 3 encrypted snapshots |
| **Encrypted State Archives** | `state-store` Release in your private runtime repo | Chromium allowlisted profile data, `/workspace`, `.clouddive/local`, `.clouddive/config`, `packages.txt` | Streaming `CLDVGCM1` encryption (PBKDF2-SHA256 200k iterations + AES-256-GCM); writes `restore-failed` guard on restore error so remote archives are never overwritten |
| **Access Tokens & Voice Keys** | **GitHub Codespaces Secrets / CNB Private Secrets Vault** + local `0600` file | `CLOUDDIVE_API_TOKEN`, `CLOUDDIVE_ARCHIVE_KEY`, `GITHUB_TOKEN` / `GH_TOKEN` / `CLOUDDIVE_GH_TOKEN` / `CNB_TOKEN`, plus optional 8 categories of LLM API keys | Unified policy module `env-policy.mjs` strips all GitHub/Codespaces/CNB credentials, CNB/IDE injected tokens (`ACC_PRODUCT_CONFIG*`, `CODEBUDDY_TOKEN`), and 8 LLM key categories before spawning `/exec`, Chrome, desktop apps, the UDS automation daemon, and `packages.py`; `/viewer/live/providers` returns provider metadata only, never raw keys or prefixes |

---

## 3-Minute Quick Start

> **First-Time Interactive Setup Wizard**: After installing the CLI below, you can simply run `clouddive init` in your terminal to launch the **3-step interactive onboarding wizard** — it asks you to pick **CNB** (`1`) or **GitHub Codespaces** (`2`), prints the direct token creation URL / auto-detects `gh` CLI and performs a read-only check (including GitHub `X-OAuth-Scopes`), and auto-generates strong random gateway & encryption keys. Anytime later, run **`clouddive doctor`** (or `clouddive doctor --json`) for a read-only health check.

### Option A: GitHub Codespaces (Global Free Tier, `--backend github`)

#### Step 1: Authorize GitHub & Choose Auto-Create (Recommended) or Manual Private Repo

> **Shortcut (recommended)**: After installing the CLI and authorizing `gh` below, running `clouddive init --backend github --create-repo --auto-create --generate-keys` automatically creates a separate **private** GitHub repo (e.g. `<your-username>/clouddive-default`, or `--bot <name>`, with automatic collision avoidance), writes `.devcontainer/devcontainer.json` using the resolved base image, and syncs `CLOUDDIVE_API_TOKEN` & `CLOUDDIVE_ARCHIVE_KEY` into Codespaces Secrets via `gh` — you can skip manual steps 1, 2, and 4.

1. Create a separate **private repository** on GitHub, e.g., `<your-username>/my-clouddive` (do **not** reuse a public fork — public GitHub forks cannot be directly converted to private).
2. Copy [`.devcontainer/devcontainer.json`](.devcontainer/devcontainer.json) from this repository into `.devcontainer/devcontainer.json` in your private repository (defaults to `ghcr.io/yuwengueen/clouddive:latest`; if you fork this repo, `Build & Publish CloudDive Image (GHCR)` publishes `ghcr.io/<owner>/<repo>:latest` — even when renamed — and the CLI auto-derives it when run from your fork checkout).
3. Prepare your GitHub authentication (requires **`repo`** and **`codespace`** scopes):
   - **Recommended (with `gh` CLI)**: run `gh auth login -s codespace,repo` (or `gh auth refresh -s codespace` if already logged in).
   - **Without `gh` CLI (pre-scoped PAT direct link)**: open [`https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive`](https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive) to generate a Personal Access Token with `repo` and `codespace` already checked.
4. Go to your private repo's **Settings → Secrets and variables → Codespaces** and add these Repository Secrets:
   - `CLOUDDIVE_API_TOKEN`: Bearer token guarding the `:18866` gateway (generated by `clouddive init` below)
   - `CLOUDDIVE_ARCHIVE_KEY`: Master key for streaming AES-256-GCM archive encryption (generated by `clouddive init` below)
   - Optional `CLOUDDIVE_GH_TOKEN`: A PAT with `codespace` + `repo` scopes if you want the container to self-`DELETE` after 30 minutes of inactivity (the default built-in `GITHUB_TOKEN` can upload Releases and stop, but cannot delete Codespaces)
   - Optional real-time voice keys: `GEMINI_API_KEY`, `OPENAI_API_KEY`, `DASHSCOPE_API_KEY`, `ZHIPU_API_KEY`, etc.

#### Step 2: Install Local CLI, Authorize `gh`, Initialize & Verify with `doctor`

CloudDive CLI is a single Python 3 script with **zero third-party dependencies** that works out of the box on macOS and Linux:

```bash
# Clone from GitHub (global) or CNB (China)
git clone https://github.com/yuwenGueen/clouddive.git
# git clone https://cnb.cool/yuwen-gueen/clouddive.git

mkdir -p ~/.local/bin
ln -sf "$(pwd)/clouddive/cli/clouddive" ~/.local/bin/clouddive

# Ensure ~/.local/bin is in your PATH and verify installation
clouddive --version

# 1. Authorize GitHub CLI with `codespace` + `repo` scopes (default `gh` login omits `codespace`!)
gh auth login -s codespace,repo
# (If already logged in: gh auth refresh -s codespace)
# (No `gh` CLI? Create a pre-scoped PAT at: https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive)

# 2. Initialize ~/.config/clouddive/{config.env, secrets.env (0600)}
# Option 1 (recommended): auto-create a private repo + write .devcontainer + sync Codespaces secrets via gh
#   (defaults to `isolated` mode; pass `--bot <name>` to name the repo, e.g. <user>/clouddive-<name>; omit `--auto-create` for manual per-bot creation)
clouddive init --backend github --create-repo --auto-create --generate-keys
# Option 2: bind an existing private repo (never pass a public fork — rejected with SECURITY REFUSAL)
# clouddive init --backend github --repo <your-username>/my-clouddive --generate-keys
# Or run the interactive 3-step wizard (press Enter on the repo prompt to auto-create one): `clouddive init`
# Tip: using both GitHub and CNB? Isolate config directories with CLOUDDIVE_CONFIG_DIR:
# CLOUDDIVE_CONFIG_DIR=~/.config/clouddive-gh clouddive init --backend github --repo <your-username>/my-clouddive --generate-keys

# 3. Run read-only health check (verifies config, live token + X-OAuth-Scopes, 0600 permissions, local tools)
clouddive doctor
```

If `gh` is not installed (or if you bound an existing repo manually), copy the generated `CLOUDDIVE_API_TOKEN` and `CLOUDDIVE_ARCHIVE_KEY` into your repo's GitHub Codespaces Secrets from Step 1 (when using `--create-repo` with `gh`, they are synced automatically). Then boot on demand:

```bash
# Launch a 2-core basicLinux32gb Codespace (maximizes the 60 free hours/month); override with --machine / --location
clouddive up --backend github
# Example specifying region, machine SKU, or CPU/resolution (resolution takes effect on boot/restart):
# clouddive up --backend github --location SoutheastAsia --machine basicLinux32gb
# clouddive up --backend github --cpus 4 --resolution 1920x1080

# Encrypt-save state and immediately DELETE the Codespace (reclaims storage so you stay under the 15 GB free cap)
clouddive down --backend github
```

> **GitHub Codespaces Tips**:
> 1. **`gh` Scope Requirement**: If `clouddive up --backend github` or `--create-repo` returns `HTTP 401/403` (or `clouddive doctor` reports missing scopes), run `gh auth refresh -s codespace` (or `gh auth login -s codespace,repo`) — or use the pre-scoped PAT link [`https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive`](https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive).
> 2. **Forking on GitHub**: ① **Public GitHub forks cannot be directly converted to private** — always let `--create-repo` create a separate private runtime repository (passing a public fork to `--repo` triggers `SECURITY REFUSAL`). ② If you want to use your fork's self-built GHCR image (`ghcr.io/<owner>/<repo>:latest`), open your fork's **Actions** tab, enable workflows, and run **`Build & Publish CloudDive Image (GHCR)`** once, and confirm the GHCR package is pullable by your new private runtime repo (public or granted repository access) — or temporarily override with `--image ghcr.io/yuwengueen/clouddive:latest` / `CLOUDDIVE_IMAGE=ghcr.io/yuwengueen/clouddive:latest`.
> 3. **15 GB Storage Protection**: Stopped-but-undeleted Codespaces still count toward GitHub Free's 15 GB storage limit. `clouddive down` always uploads an encrypted snapshot to your private GitHub Release first and then **directly `DELETE`s the instance** (unless `--keep-record` is explicitly passed).
> 4. **Public Port Forwarding & Auth**: `.devcontainer/devcontainer.json`, `boot.sh`, and `clouddive up` mark port `:18866` as `public` so your local CLI and iPhone Safari can connect directly. Every endpoint is strictly guarded by your high-entropy `CLOUDDIVE_API_TOKEN` Bearer token plus 30-minute HMAC-signed URL share tickets (exchanged on open/unlock for a 12-hour sliding `HttpOnly` session cookie renewed via `POST /viewer/session/refresh`) — unauthenticated or expired requests always receive `401`.

---

### Option B: CNB (`cnb.cool`) (China Free Tier, default `--backend cnb`)

#### Step 1: Create Your Private CNB Runtime Repo, Secrets Vault & `CNB_TOKEN`

1. Create a **private repository** on [CNB (`cnb.cool`)](https://cnb.cool) as your personal cloud desktop runner, e.g., `<your-org>/my-clouddive`.
2. Copy [`template/.cnb.yml`](template/.cnb.yml) to `.cnb.yml` in the root of your private repo, and update `imports:` to point to your private secrets file.
3. In your private secrets repository (e.g., `<your-org>/secrets`), create `clouddive.yml` based on [`template/secrets.example.yml`](template/secrets.example.yml) and set `allow_slugs` to `["<your-org>/my-clouddive"]` (optionally uncomment any real-time voice model API keys you want available in the viewer).
4. Create your `CNB_TOKEN` directly at [`https://cnb.cool/profile/token`](https://cnb.cool/profile/token) with these exact minimum scopes (verified against `api.cnb.cool/swagger.json`; the CNB token page does not support URL query pre-selection):
   - Required minimum scopes: **`repo-basic-info:r`**, **`repo-code:rw`**, **`repo-release:rw`**, **`repo-cnb-trigger:rw`**, **`repo-cnb-detail:r`**, **`repo-cnb-history:r`**, **`account-engage:rw`**
   - Auto-create private repo (required for `--create-repo` / `--auto-create`): **`group-resource:rw`**
   - Optional: **`account-profile:r`** (only needed for legacy `GET /user` fallback; `GET /user/token/introspect` requires zero scopes)
   - Resource scope: select **All resources (`all`)** or **Selected organization (`group`)** — do NOT choose `none` (public only) or a single repository.
   - Note: CNB organization = the first path segment of `https://cnb.cool/<here>/clouddive` (not your username/nickname).

#### Step 2: Install Local CLI, Initialize CNB Backend & Verify with `doctor`

```bash
# If not already installed, clone from CNB or GitHub and symlink the CLI
git clone https://cnb.cool/yuwen-gueen/clouddive.git
# git clone https://github.com/yuwenGueen/clouddive.git

mkdir -p ~/.local/bin
ln -sf "$(pwd)/clouddive/cli/clouddive" ~/.local/bin/clouddive
clouddive --version

# Initialize ~/.config/clouddive/{config.env, secrets.env (0600)}
# Option 1 (recommended): auto-create a private repo + push .cnb.yml + generate keys (requires group-resource:rw)
clouddive init --backend cnb --owner <your-org> --create-repo --auto-create --generate-keys
# Option 2: bind an existing private repo
# clouddive init --backend cnb --repo <your-org>/my-clouddive --generate-keys
# Or run the interactive 3-step wizard (press Enter on the repo prompt to auto-create one):
# clouddive init

# Run read-only health check (verifies config, CNB /user/token/introspect scopes & resource range with /user fallback, 0600 permissions, local tools)
clouddive doctor
```

Paste the printed `CLOUDDIVE_API_TOKEN` and `CLOUDDIVE_ARCHIVE_KEY` into `clouddive.yml` from Step 1 and you are ready to go.

---

### Step 3 (Identical Across Both Backends): Boot, Stream, Automate & Persist

```bash
# 1. Wake your cloud Linux desktop on demand (~35–60s ready, auto-restores encrypted state & packages)
clouddive up
# Optional spec/resolution override (only pass when needed; default 1280x800; running instances return restartRequired instead of force-restarting):
# clouddive up --cpus 8 --resolution auto   # presets: 1280x800, 1440x900, 1600x1000, 1920x1080, 1920x1200, 2560x1440, or even WxH (640..3840 x 480..2160)

# 2. Open the live HD stream directly (if voice keys are configured, 🎙️ Voice is built right into the page)
clouddive viewer --window                  # Native-feel chromeless standalone window
clouddive viewer --orca-tab --split right  # Embedded split tab inside Orca

# 3. Open webpages or launch any native Linux GUI app
clouddive browser open "https://example.com"
clouddive desktop launch "xfce4-terminal --working-directory=/workspace"
clouddive desktop launch "pcmanfm /workspace"

# 4. Need human login, QR scan, or CAPTCHA? One-shot handoff + millisecond resume
clouddive handoff --url "https://example.com/login" --message "Please sign in, then click Done below" --open window --json

# 5. Install tools declaratively so they survive container teardown & rebuilds
clouddive install apt:htop pip:rich

# 6. Encrypt-save and destroy immediately (or walk away — auto-saves & destroys after 30m idle)
clouddive down
```

---

### Option C: Local Docker / Self-Hosted Server (10-Second Try)

Want to try CloudDive locally or on your own Linux/macOS Docker host with zero GitHub/CNB setup? Use the bundled [`docker-compose.yml`](docker-compose.yml) (defaults to `ghcr.io/yuwengueen/clouddive:latest`, loopback-bound `127.0.0.1:18866`, `shm_size: 1gb`, persistent `/workspace` volume, built-in `healthcheck`, and `CLOUDDIVE_EPHEMERAL=1`):

```bash
# 1. Start with Docker Compose (generate a >=16-char token or put CLOUDDIVE_API_TOKEN=... in .env)
export CLOUDDIVE_API_TOKEN="$(openssl rand -hex 24)"
docker compose up -d
# China mirror (CNB Docker Registry):
# CLOUDDIVE_IMAGE=docker.cnb.cool/yuwen-gueen/clouddive:latest docker compose up -d

# Or launch with a single `docker run` command:
docker run -d --name clouddive --init --shm-size=1g \
  -p 127.0.0.1:18866:18866 \
  -v clouddive-workspace:/workspace \
  -e CLOUDDIVE_EPHEMERAL=1 \
  -e CLOUDDIVE_IDLE_TIMEOUT_MS=0 \
  -e CLOUDDIVE_API_TOKEN="$CLOUDDIVE_API_TOKEN" \
  ghcr.io/yuwengueen/clouddive:latest \
  /bin/bash -lc '/usr/local/bin/clouddive-boot && tail -f /tmp/clouddive/server.log'

# 2. Mint a 30-minute signed Viewer URL (open viewerUrl in your browser)
curl -fsS -X POST http://127.0.0.1:18866/viewer-ticket \
  -H "Authorization: Bearer ${CLOUDDIVE_API_TOKEN}"
```

---

## Real-Time Voice + Vision Copilot (4+1 Pure WebSocket Providers)

CloudDive ships a shared multi-provider real-time voice + vision engine with two deployment modes (pick either or use both):

### Supported 5 Pure WebSocket Providers

| Provider ID | Platform & Network | Default Model | Environment Variable | Default Voice | Sample Rate (In / Out) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`qwen`** | Alibaba Cloud DashScope Qwen-Omni-Realtime (**Direct in China**) | `qwen3.8-omni-flash-realtime` | `DASHSCOPE_API_KEY` | `Tina` | 16kHz / 24kHz |
| **`glm`** | Zhipu AI GLM-Realtime (**Direct in China**) | `glm-realtime-air` | `ZHIPU_API_KEY` | `tongtong` | 16kHz / 24kHz |
| **`gemini`** | Google Gemini 4 Live (v1beta `BidiGenerateContent`) | `gemini-4-live` | `GEMINI_API_KEY` | `Aoede` | 16kHz / 24kHz |
| **`openai`** | OpenAI Realtime API (GA & Beta event compatible) | `gpt-realtime` | `OPENAI_API_KEY` | `alloy` | 24kHz / 24kHz |
| **`custom`** | Any OpenAI-Realtime-compatible custom endpoint | `CLOUDDIVE_LIVE_MODEL` | `CLOUDDIVE_LIVE_WS_URL` + optional `CLOUDDIVE_LIVE_API_KEY` | `alloy` | 24kHz / 24kHz |

> **Note on Volcano Engine Doubao SeedRealtime**: Official realtime documentation indicates its WebSocket protocol uses custom binary framing with multi-header app auth focused on voice-only dialogue, while live multimodal video still depends on a heavy RTC SDK. To keep CloudDive dependency-light and the container image lean, CloudDive natively supports the 5 lightweight pure-WebSocket multimodal protocols above.

### Quick Setup Wizard: `clouddive live setup`

Run the interactive 3-step voice setup wizard (or scripted flags) to configure **local** (`clouddive live`), **cloud built-in** (Viewer 🎙️), or **both** in one go — with zero plaintext key echo in stdout/JSON:

```bash
# Interactive 3-step TTY wizard:
#   1) Pick from the 4+1 providers (China direct: Qwen 3.8 / GLM; Global: Gemini 4 Live / OpenAI; or Custom) with official API key URLs
#   2) Confirm default voice & model + hidden getpass key input (press Enter to skip for guidance only)
#   3) Save losslessly to local config.env & 0600 secrets.env and/or print CNB placeholder YAML / GitHub `gh secret set` commands
clouddive live setup

# Non-interactive local + cloud guidance (reads key safely from stdin — never appears in shell argv)
printf '%s' "$DASHSCOPE_API_KEY" | clouddive live setup --provider qwen --voice Tina --target both --api-key-stdin --json

# GitHub Codespaces: sync voice secrets via `gh secret set --app codespaces --repo <repo>` stdin pipe
printf '%s' "$GEMINI_API_KEY" | clouddive live setup --backend github --provider gemini --target both --api-key-stdin --sync-github

# Verify optional voice status anytime (non-blocking: `info` if unconfigured, `pass` if ready, `warn` if key missing)
clouddive doctor --json
```

### Microphone and execution status

- On Mac the copilot prefers the built-in mic and skips iPhone Continuity inputs. On a new origin (`prompt` state), it triggers the normal browser permission prompt to unlock device names, then immediately pins a non-iPhone Mac mic (stopping any Continuity track at once). Only when site permission is `denied` does it ask you to copy the Chrome settings URL (`复制设置地址`). The page checks again on return and indicates listening only after audio arrives. Explicit choices are saved per origin. Mute releases the microphone.
- Both clients show tool receipts separately. Tool errors are returned to the model immediately so it can explain and self-correct in multi-step tasks; only human takeover (`409/125` handoff) halts remaining queued tool calls in the same turn. Only read operations retry once during a navigation race. Check the page for the final outcome of a multi-step task.
- After Qwen reports 300 seconds without a response, the session sleeps. Speech detection remains local while unmuted. Speak, type or click Continue (继续) to start a new session. Stop voice to release the mic. Reconnection never replays past actions. Image decoding errors trigger an audio-only fallback.

### Mode 1: Built-In Cloud Voice (Recommended — One Link for Desktop & iPhone Safari 🎙️)

1. Run `clouddive live setup --target cloud` (or `both`) to get the exact **CNB secrets file URL & placeholder YAML** (auto-aware of `CLOUDDIVE_SECRETS_REPO` & `CLOUDDIVE_SECRETS_FILE`) or to sync **GitHub Codespaces Secrets** via `--sync-github` / `gh secret set`. You can also edit your secrets file manually based on [`template/secrets.example.yml`](template/secrets.example.yml).
2. After booting your desktop, open the same `clouddive viewer` URL on desktop Chrome, an Orca embedded tab, or **iPhone Safari**:
   - The **🎙️ Voice** button and provider selector automatically appear in the top HUD and mobile quick bar.
   - Tapping **🎙️ Voice** unlocks the audio context synchronously inside the user gesture (`AudioWorklet` with seamless `ScriptProcessorNode` fallback for iOS Safari) so you can watch the desktop and steer the browser/desktop by voice immediately.
   - Hot-swap providers mid-session from the dropdown (e.g., `gemini` ↔ `openai` ↔ `qwen` ↔ `glm`) with automatic reconnect and sample-rate adaptation.
   - Barge-in voice interruption (VAD `interrupted`) flushes playback instantly; active voice sessions keep the idle timer alive so the container won't shut down mid-conversation.
   - All model API keys live strictly in the `:18866` gateway process memory for outbound WSS connections and are **forcibly stripped** before spawning `/exec`, Chrome, or any desktop process — completely invisible inside the cloud desktop.

#### Voice diagnostics

In-memory redacted voice diagnostics are **enabled by default** on every new realtime voice session (set `CLOUDDIVE_LIVE_DEBUG=0` / `false` / `no` / `off` to default to off). When a session connects, **调试日志** in either voice panel syncs automatically to checked; you can uncheck it anytime to stop recording the current session, or click **导出本次** / **清空本次** before disconnecting. Events include available transcripts, text commands, model replies (`blocked` indicates gateway suppression), tool summaries, timing, and failure categories. Diagnostics are strictly volatile in process memory — never written to stdout, `/workspace`, or encrypted state archives — and omit raw media, typed tool values, and page bodies, with best-effort redaction (`redactText` / `safeArgs`). Review exports before sharing.

On the cloud gateway, inspect or control diagnostics via `clouddive live debug` (requires Bearer auth; `clouddive logs --voice ...` remains supported as a compatible alias):

```bash
# Print a concise redacted timeline of the latest 100 events (default action: show)
clouddive [--project <app>] [--profile <bot>] live debug
clouddive live debug show --limit 200 --session <ID> --json

# Check status, arm/enable, stop active session recording, or clear in-memory buffer
clouddive live debug status [--json]
clouddive live debug on
clouddive live debug off
clouddive live debug clear
```

Each session records for up to 30 minutes from activation; events stay in process memory for 60 minutes, capped at 600 across sessions, and are cleared on restart.

### Mode 2: Local `clouddive live` (Keys Stay Strictly on `127.0.0.1`)

Prefer never storing LLM API keys in cloud secrets? Configure once with `clouddive live setup --target local` and launch directly — `clouddive live` automatically loads `CLOUDDIVE_LIVE_*` and provider keys from your active `config.env` / `secrets.env` (explicit shell environment variables and CLI flags still take precedence):

```bash
# 1. Configure once (saved losslessly to config.env & 0600 secrets.env)
clouddive live setup --target local

# 2. Launch directly (auto-loads saved provider, voice & local API key)
clouddive live --window

# Or override temporarily via shell env or CLI flags:
clouddive live --provider openai --voice alloy --window
clouddive live --provider qwen --window
clouddive live --provider custom --ws-url "wss://your-host/v1/realtime" --model "your-model" --window
```

Launches a split-pane console at `http://127.0.0.1:18867` (if `18867` is already occupied and `--port` was not explicitly specified, CloudDive automatically picks the next free local port in `18868..18920` and prints it to stderr): embedded `?embed=1` cloud desktop on the left, live provider switcher, mic capture, text commands, and real-time tool call logs on the right.

---

## Container Runtime Parameters, Quiet Overlays, Tool Drawer & Ephemeral Mode

### Container Environment Parameters

| Variable | Default | Description & Security Notes |
| :--- | :--- | :--- |
| `CLOUDDIVE_EPHEMERAL` | `0` | Set `1`/`true`/`yes`/`on` for native disposable/embedded mode: still enforces `CLOUDDIVE_API_TOKEN`, skips `CLOUDDIVE_ARCHIVE_KEY` & `CNB_TOKEN`/`GITHUB_TOKEN` checks and remote restore, and makes `POST /save`, idle shutdown save, and `endstage-save.sh` safely skip upload (`{"ok":true,"skipped":true,"reason":"ephemeral"}`). |
| `CLOUDDIVE_AUTO_OVERLAY` | `1` | Set `0`/`false`/`off`/`none` to disable automatic action callouts, cursor ripples, and target boxes from `/browser` and `/desktop` while preserving explicit `POST /overlay` and `handoff` warning callouts. Runtime-switchable via `POST /viewer/preferences`. |
| `CLOUDDIVE_AUTO_RETURN_MS` | `60000` | Milliseconds of human mouse/keyboard inactivity before manual control automatically returns to AI (`0`/`off`/`false` disables; positive values clamped to `5000..3600000`). Never triggers while external `clouddive handoff` is waiting (`waitingCount > 0`). Runtime-switchable via Viewer Settings or `POST /viewer/preferences`. |
| `CLOUDDIVE_HIDE_DOCK` | `0` | Default desktop ships with a centered, adaptive-width dark translucent rounded floating Dock (`tint2rc`, `rounded = 14`, `panel_shrink = 1`; existing user-customized `tint2rc` files are never overwritten). Set `1`/`true`/`yes`/`on` to enable `autohide = 1` (or `0` to restore `autohide = 0`) losslessly on startup. |
| `CLOUDDIVE_TZ` / `TZ` | *(UTC)* | Validated IANA timezone (e.g. `Asia/Shanghai`, `America/New_York`, `UTC`) forwarded to desktop session, `/exec`, and Chrome; invalid/unsafe strings are ignored. |
| `CLOUDDIVE_LANG` | `C.UTF-8` | Supports `zh_CN.UTF-8`, `en_US.UTF-8`, `zh-CN`, `en-US`, etc.; maps cleanly to desktop `LANG` (unsetting conflicting `LC_ALL`) and Chrome `--lang=`. |
| `CLOUDDIVE_PROXY` | *(none)* | Validated `http://`, `https://`, `socks5://`, or `socks5h://` proxy forwarded to Chrome (`--proxy-server=` + loopback bypass `127.0.0.1;localhost;::1`) and desktop proxy env vars; when using `socks5://` or `socks5h://`, Chrome also automatically enables `--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1, EXCLUDE localhost` for DNS leak isolation (without affecting HTTP/HTTPS or direct setups). Credentials are **always redacted** (`scheme://***@host:port`) in logs, `/status`, and `/viewer/state`. |
| `CLOUDDIVE_CDP_IDLE_DETACH_MS` | `45000` | Automatically calls `browser.detach` (releasing Playwright's CDP session without closing Chrome) on human takeover/`handoff` and after this many idle ms with zero in-flight browser actions (`0`/`off` disables idle detach; reconnects transparently in milliseconds on the next browser call). |
| `CLOUDDIVE_DISPLAY_BACKEND` | `auto` | Display server backend: `auto` (prefers `Xtigervnc` with live `xrandr` resolution switching and built-in loopback RFB `:5900`, automatically falling back to `Xvfb + x11vnc`), `xtigervnc`, or `xvfb`. Live switching is served on `POST /viewer/resolution` (Viewer auth) and `POST /resolution` (Bearer auth); under `xvfb`, both gracefully return `501` with `restartRequired: true`. |
| `CLOUDDIVE_DROP_PRIVILEGES` | `0` | Optional non-root hardening: set `1` when starting as `root` to drop X11, D-Bus, PulseAudio, Openbox/tint2/fcitx5, Chrome, websockify, automation daemon, `/exec`, `/viewer/exec`, `xclip`, `xdotool`, `xrandr`, and `ffmpeg` subprocesses to `CLOUDDIVE_DESKTOP_USER` via `setpriv`. Defaults to `0` for zero regression on CNB, Codespaces, and Docker-in-Docker embeds. |
| `CLOUDDIVE_DESKTOP_USER` | `clouddive` | Target non-root Linux username (baked uid `1000`, `/home/clouddive`, `/bin/bash`) used when `CLOUDDIVE_DROP_PRIVILEGES=1`. Validated against strict POSIX username regex. |
| `CLOUDDIVE_ALLOW_SUDO` | `0` | When `0` and `CLOUDDIVE_DROP_PRIVILEGES=1`, attaches `setpriv --no-new-privs` to block setuid escalation and strips sudoers access for the desktop user. |
| `CLOUDDIVE_AUDIO` | `1` | Starts headless PulseAudio with virtual output sink `clouddive_sink` (`PULSE_SERVER` / `PULSE_SINK`) for on-demand remote desktop audio over `WSS /viewer/audio`, with automatic cooldown-throttled self-healing (`desktop-session.sh ensure-audio`) if PulseAudio or `clouddive_sink` restarts unexpectedly. Zero `ffmpeg` capture runs while no client listens; set `0`/`false`/`off` to disable. |
| `CLOUDDIVE_LIVE_DEBUG` | `1` | Enables volatile, redacted in-memory realtime voice diagnostics by default for every new voice session (600-event ring buffer, 30m per session / 60m retention, never written to stdout, `/workspace`, or archives). Set `0`/`false`/`no`/`off` to default to off. |
| `SEARXNG_URL` / `TAVILY_API_KEY` | *(none)* | Optional upstream web search backends for `POST /web-search` (`clouddive search`, MCP `clouddive_web_search`, and realtime voice `web_search`). Priority: `SEARXNG_URL` → `TAVILY_API_KEY` → zero-config China-direct Bing CN (`cn.bing.com`) → Bing Global (`www.bing.com`). `TAVILY_API_KEY` is strictly stripped from desktop/`/exec` child processes via `env-policy.mjs`. |
| `CLOUDDIVE_CHAT_*` / `OPENAI_BASE_URL` | *(auto)* | Independent configuration for the built-in Viewer AI Chat Drawer (`CLOUDDIVE_CHAT_PROVIDER`, `CLOUDDIVE_CHAT_API_KEY`, `CLOUDDIVE_CHAT_BASE_URL`, `CLOUDDIVE_CHAT_MODEL`, `CLOUDDIVE_CHAT_VISION_MODEL`, `CLOUDDIVE_CHAT_SECRETS_REPO`, `CLOUDDIVE_CHAT_SECRETS_FILE`). Precedence: memory override > `CLOUDDIVE_CHAT_*` > generic provider keys (`DASHSCOPE_API_KEY`, `DEEPSEEK_API_KEY`, `ARK_API_KEY`, `ZHIPU_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`). Also honors standard `OPENAI_BASE_URL` / `OPENAI_API_BASE` (`http://`/`https://` validated, userinfo redacted) as OpenAI's default `baseUrl` (including keyless auto-discovery for `127.0.0.1`/`localhost` LiteLLM, One-API, or Ollama gateways). Strictly stripped from desktop Chrome, terminal, `/exec`, and `/viewer/exec` via `env-policy.mjs`, never written to `/workspace` or `state-store` Releases. |
| `CLOUDDIVE_KEEP_ALIVE` / `CLOUDDIVE_IDLE_SHUTDOWN` | `30m` / `1` | `CLOUDDIVE_KEEP_ALIVE` accepts duration strings (`30m`, `1h`, `2h`, `6h`, `12h`, `45s`, or ms) to align CNB `keepAliveTimeout` with container idle auto-shutdown when `CLOUDDIVE_IDLE_TIMEOUT_MS` is unset or `auto`. Set `CLOUDDIVE_IDLE_SHUTDOWN=0` (`false`/`off`) to disable container idle auto-shutdown completely. |
| `CLOUDDIVE_START_URL` | *(none)* | Optional initial `http://` or `https://` URL opened automatically by headed Chrome on startup (validated against injection, max 2048 chars; redacted to `origin + pathname` in `/status`, `/viewer/state`, and logs so query parameters are never leaked). |
| `CLOUDDIVE_VIEWER_UPLOAD_MAX_BYTES` | `104857600` | Maximum single-file upload size (default 100 MiB) for `POST /viewer/files/upload`. |
| `CLOUDDIVE_VIEWER_SESSION_TTL_MS` | `43200000` | Browser `clouddive_viewer` `HttpOnly` session cookie TTL in milliseconds (default 12 hours; URL share tickets from `POST /viewer-ticket` remain short-lived at 30 minutes). Silently sliding-refreshed via `POST /viewer/session/refresh` (excluded from `idleMs`) and active Viewer requests without ever renewing expired cookies (`401`). |

### CNB Web Trigger Buttons, Temporary Launch Parameters & `GET /` Token Unlock Page

CloudDive ships native **CNB Web Trigger (`「执行 ▾」`)** custom buttons and a 4-group collapsible launch parameter form, paired with a zero-external-dependency dark token unlock page on `GET /` (with `POST /viewer/login`, `timingSafeEqual`, per-IP rate limiting, and `Path=/` `HttpOnly` session cookies — Bearer-only APIs never accept viewer cookies):

- **Public repo (`.cnb/web_trigger.yml` + `.cnb.yml`)**:
  - **「启动 CloudDive 云桌面（临时体验直开）」** (`onlyPreview: true`, port `8686`, enforced `CLOUDDIVE_EPHEMERAL=1` + `CLOUDDIVE_DEMO_AUTO_CLAIM=1` exclusively in the public demo pipeline — never in private templates): leave `CLOUDDIVE_API_TOKEN` empty to auto-generate a 32-char random strong token in memory (never logged or written to disk) so the first browser opening `/` 0-click auto-claims a one-time `Path=/` `HttpOnly` session via `POST /viewer/demo-claim` and immediately locks (HTTP `GET`/`HEAD` health probes never consume the claim); or enter a custom >=16-char token to disable auto-claim and unlock manually via `POST /viewer/login`. Optionally tune CPUs, resolution, keep-alive, overlay/auto-return, language/timezone/audio/dock/proxy/start-URL, or privilege-drop in the 4-group form.
  - **「手动构建并发布 CloudDive 镜像」**: manually rebuild, self-check, and publish the latest CloudDive image.
- **Private runtime repo (`template/.cnb/web_trigger.yml` + `template/.cnb.yml`)**:
  - Newly provisioned CNB private repos (`clouddive init --backend cnb --create-repo` / `profile init --create-repo`) automatically receive `.cnb.yml` (with `imports: &clouddive_imports`), `.cnb/web_trigger.yml`, and `.cnb/api_trigger.yml` in a single commit.
  - Both buttons (**浏览器直开 `8686`** and **完整模式 · 含 CLI/Agent + WebIDE `18866`**) securely reuse your private CNB Secret (zero token input field in the form) and expose all 4 temporary parameter groups (including `CLOUDDIVE_CHAT_PROVIDER="auto"` and `CLOUDDIVE_LIVE_PROVIDER="auto"`).
  - Existing private CNB repos can be upgraded losslessly in one command (strictly verified `visibility === "private"` before reading/writing):
    ```bash
    # Preview changes without pushing
    clouddive [--project <app>] [--profile <bot>] profile sync-triggers --dry-run
    # Losslessly add `&clouddive_imports`, trigger pipelines, and `.cnb/{web,api}_trigger.yml`
    clouddive [--project <app>] [--profile <bot>] profile sync-triggers
    ```

### 1-Line Ephemeral / Embedded Launch (External CNB or Docker Repos)

Reuse the official CloudDive image directly in any external CNB pipeline or Docker container with zero archive setup or mock `state.py` wrappers (using the baked `/usr/local/bin/clouddive-boot` entrypoint):

```bash
# Inside a CNB stage or Docker container (generates/passes a >=16-char gateway token):
CLOUDDIVE_EPHEMERAL=1 CLOUDDIVE_API_TOKEN="replace-with-random-token-16plus" \
  CLOUDDIVE_HIDE_DOCK=1 CLOUDDIVE_TZ="Asia/Shanghai" CLOUDDIVE_LANG="zh_CN.UTF-8" \
  CLOUDDIVE_IDLE_TIMEOUT_MS=0 clouddive-boot
```

### 3-Layer Quiet Overlay Controls & Collapsible Viewer Tool Drawer

- **Layer 1 (Container / Server)**: Start with `CLOUDDIVE_AUTO_OVERLAY=0`, or toggle live at runtime via `POST /viewer/preferences` (`{"autoOverlay": false}`) — explicit `POST /overlay` and `handoff` warning callouts always remain active.
- **Layer 2 (Single Call)**: Pass `--quiet` to `clouddive browser ... --quiet` / `clouddive desktop ... --quiet`, `"quiet": true` in MCP `clouddive_browser` / `clouddive_desktop`, or `{"quiet": true}` / `{"no_overlay": true}` to `POST /browser` and `POST /desktop`.
- **Layer 3 (Viewer Local)**: Append `?overlay=0` to the viewer URL (preserved through ticket redirects and saved in `localStorage`) or toggle inside the **Settings / Status** tab of the Viewer tool drawer — hides ordinary automatic callouts and cursor overlays while always preserving `handoff` warning banners.
- **Collapsible Web Tool Drawer**: Collapsed by default so the stream stays uncluttered. Click **工具** in the HUD (or click the resolution badge) to open a frosted-glass side drawer (modularized into zero-build `viewer-drawer.mjs`, `viewer-overlay.mjs`, and `viewer-audio.mjs` strictly listed in `CLIENT_VIEWER_MODULES`; isolates pointer/wheel/keyboard events from X11, closes cleanly on `Esc`) with **Files** (`GET /viewer/files`, `POST /viewer/files/upload`, `GET /viewer/files/download`, `POST /viewer/files/mkdir`, `POST /viewer/files/rename`, `DELETE /viewer/files`, `GET /viewer/files/preview`), **Clipboard** (`GET/POST /viewer/clipboard` & Bearer `/clipboard` with `env-policy.mjs` scrubbing, `xsel` fallback, optional `Ctrl+V` paste, and takeover `Ctrl/Cmd+C` sync hint), **Terminal** (`POST /viewer/exec` with `env-policy.mjs` secret stripping and bounded timeout/output), and **Settings / Status** (live restart-free `Xtigervnc` + `xrandr` resolution presets + Fit-to-Window via `POST /viewer/resolution`, default-muted remote desktop audio toggle via `WSS /viewer/audio` with Voice Copilot echo protection, overlay toggles, image version/short SHA/builtAt, display backend, non-root privilege-drop security mode, and redacted runtime/health overview). Running `clouddive status` also checks remote `/health` version metadata and prints a non-blocking upgrade hint when the container image trails the local CLI.

---

## Command Cheat Sheet

| Use Case | Command Example | Notes |
| :--- | :--- | :--- |
| Initialize (Wizard / Auto-Create) | `clouddive init` (3-step wizard)<br>`clouddive init --backend github --create-repo --auto-create --generate-keys`<br>`clouddive init --backend cnb --create-repo --auto-create --generate-keys` | Interactive 3-step onboarding or one-shot setup; supports `--create-repo` (auto-creates private repo with collision avoidance), `--bot`/`--name`, `--owner`, `--image`, `--cpus`, `--resolution`, `--auto-create`, `--secrets-file` |
| Read-Only Health Check | `clouddive doctor` / `clouddive doctor --json` (supports `--project` / `--profile` / `--mode`) | Checks config, CNB/GitHub `/user` token validity & `X-OAuth-Scopes` (`codespace`/`repo`), `CLOUDDIVE_API_TOKEN`, `secrets.env` `0600` mode, local deps, and non-blocking optional `voice` status (never prints secrets) |
| Multi-App & Multi-Bot Profiles | `clouddive [--project <app>] profile mode shared\|isolated [--auto-create] [--secrets-file clouddive-bots.yml]`<br>`clouddive [--project <app>] profile init <bot> --create-repo`<br>`clouddive [--project <app>] [--profile <bot>] profile sync-triggers [--dry-run]`<br>`clouddive project list` / `profile status --all` | Two-level `--project <app>` + `--profile <bot>` isolation (e.g. `<app>/<bot>` -> `clouddive-<app>-<bot>`) with per-project `shared`/`isolated` switches, automatic inheritance of root tokens & `shared-secrets.env`, and `profile sync-triggers` to losslessly add CNB Web Trigger buttons to existing private CNB repos |
| Boot / Status / Teardown | `clouddive up [--cpus <N>] [--resolution default\|auto\|WxH]` (GitHub also supports `--machine` / `--location`)<br>`clouddive status` / `clouddive down` | Reuses running instances; explicit `--cpus`/`--resolution` losslessly patches bootstrap files only when changed (CNB `.cnb.yml` / GitHub `devcontainer.json` `containerEnv.CLOUDDIVE_RESOLUTION`) and never force-restarts running instances (8c = 2× and 16c = 4× 4c core-hours). On `Xtigervnc` (default `auto`), resolutions can also be switched live without restart from Viewer Settings or `POST /viewer/resolution` / `POST /resolution` (`Xvfb` fallback remains boot-time only). `down` encrypt-saves then destroys (GitHub runs `DELETE` directly to protect the 15 GB cap) |
| Manual Encrypted Snapshot | `clouddive save` | Uploads a fresh snapshot to your private `state-store` Release without shutting down |
| Live Stream (+ Built-in 🎙️ Voice & Tool Drawer) | `clouddive viewer --window` / `--orca-tab --split right` | Supports `--mode auto\|h264\|jpeg\|novnc`, `?overlay=0` quiet viewer toggle, collapsible HUD **工具** drawer (Files / Terminal / Settings), and `--embed` chromeless canvas mode |
| Built-in AI Chat Setup, Status & Logs | `printf '%s' "$API_KEY" \| clouddive chat setup --provider qwen --scope independent --api-key-stdin [--apply-live] [--json]`<br>`clouddive chat status [--json]`<br>`clouddive chat logs [--limit 20] [--json]` (alias: `chat history`) | Configures the Viewer **AI 对话** ReAct assistant (`qwen`/`deepseek`/`ark`/`zhipu`/`openai`/`gemini`/`openrouter`/`custom`), writes independent or shared private CNB Secrets (enforcing a strict `visibility === "private"` gate and auto-patching `.cnb.yml` `imports:`) or GitHub Codespaces Secrets / local `0600` `secrets.env`, hot-pushes memory config via Bearer `POST /chat/config`, and inspects bounded redacted in-memory chat timelines, tool steps, and `autoTakeover`/`handoff`/`aborted` flags via Bearer `GET /chat/history` |
| Voice Copilot Setup Wizard | `clouddive live setup` (3-step TTY wizard)<br>`clouddive live setup --provider qwen\|glm\|gemini\|openai\|custom --target local\|cloud\|both [--api-key-stdin] [--sync-github] [--json]` | Losslessly saves `config.env` + `0600` `secrets.env`, outputs placeholder CNB YAML & exact secrets URL, or syncs GitHub Codespaces Secrets via `gh` stdin (zero key echo) |
| Local Voice Copilot | `clouddive live --window`<br>`clouddive live --provider auto\|qwen\|glm\|gemini\|openai\|custom --window` | Auto-loads saved voice config/keys from `config.env`/`secrets.env` (shell env wins), keeps API keys strictly on `127.0.0.1`, auto-falls back ports `18867..18920` |
| Voice Debug Timeline | `clouddive live debug [show\|status\|on\|off\|clear] [--limit N] [--session ID] [--json]` | Inspects or controls volatile redacted in-memory realtime voice diagnostics (enabled by default; disable default with `CLOUDDIVE_LIVE_DEBUG=0`; prints concise timeline or raw JSON) |
| One-Shot Login Handoff | `clouddive handoff --url <url> --message "<hint>" --open orca-tab --json` | Single call to boot, open URL, show callout, reuse viewer, hand over control, wait, and clear overlays on return |
| Fast Web Search | `clouddive search "<query>" [--limit 6] [--quiet] [--json]` | Zero-browser structured web search via `POST /web-search` (SearXNG → Tavily → China-direct Bing CN → Bing Global; unwraps Bing `ck/a` URLs and filters ads); also exposed as MCP `clouddive_web_search` and realtime voice `web_search` |
| Browser Automation | `clouddive browser open\|snapshot\|click\|type\|wait\|dialog\|fetch\|screenshot ... [--no-context] [--quiet]`<br>`clouddive browser snapshot --scope viewport` · `click --role button --name "Sign in"`<br>`clouddive browser wait --state hidden --selector ".loading" --url-wait "/dashboard"`<br>`clouddive browser dialog --accept [--prompt-text "..."]` / `--dismiss`<br>`clouddive browser fetch "/api/me" [--method POST --header "X-A: 1" --body '{"k":1}']`<br>`clouddive browser batch --steps '[{"action":"click","role":"button","name":"Delete"},{"action":"dialog","accept":true},{"action":"wait","state":"hidden","selector":".spin"}]' [--continue-on-error] [--quiet]` | Drives headed Chrome via Playwright/CDP with **multi-step `batch` execution** (up to 40 consecutive local steps, now including `dialog`, `fetch`, and state-based `wait`, per-step smooth cursor overlays, and instant `409/125` human-takeover preemption), **state-based `wait`** (`state="visible"|"hidden"` + `url` match across iframes), **deadlock-free JS `alert`/`confirm`/`prompt` capture & `dialog` control**, **authenticated in-page `fetch`** (same-session `window.fetch()`, 24k text truncation, binary metadata only, rejects `file://`/`javascript:`/`data:`), **viewport-scoped `snapshot --scope viewport`** + **ARIA `role`/`name` locator with cross-`iframe` fallback**, **on-demand `browser.detach`**, crashed-tab self-healing, and stale Chrome lock cleanup. Page actions automatically return compact `excerpt` + viewport-prioritized interactive `elements` (`--no-context` / `include_context: false` to omit) |
| Full-Desktop GUI Control | `clouddive desktop screenshot --grid --out /tmp/clouddive-<project>-<bot>-grid.jpg`<br>`clouddive desktop click --x 640 --y 400 --intent "Click Confirm" [--quiet]`<br>`clouddive desktop windows` / `launch "<cmd>"` | Operates any X11 window with live AI cursor ripples (supports `--quiet` / MCP `quiet`); immediate `409` abort when a human takes over; omitting `--out` saves to a unique temp path |
| Dynamic Screen Overlays | `clouddive overlay box\|arrow\|callout\|cursor\|list\|clear` | Renders highlight boxes, arrows, step callouts, and AI cursor on the live stream |
| Control Handoff & Wait | `clouddive control user\|agent`<br>`clouddive control wait --until agent --timeout 300` | Manually transfer/reclaim control or long-poll until the human returns control |
| Remote Exec & File Transfer | `clouddive exec "<bash cmd>"`<br>`clouddive upload <local> <remote>` / `download <remote> <local>` | `/exec` strips all secrets; `/workspace/.clouddive/local/bin` is automatically on `PATH` |
| Persistent Packages | `clouddive install apt:jq pip:httpx npm:tsx`<br>`clouddive packages list\|remove\|sync` | Persisted in `/workspace/.clouddive/packages.txt` and idempotently restored in the background on boot |
| Archives & Logs | `clouddive archives` / `clouddive logs` | Lists private encrypted snapshots (GitHub / CNB Releases) and workspace status logs |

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

Copy [`skills/clouddive/SKILL.md`](skills/clouddive/SKILL.md) into the shared local skills directory (auto-discovered by most modern coding agents):

```bash
mkdir -p ~/.agents/skills/clouddive
cp /path/to/clouddive/skills/clouddive/SKILL.md ~/.agents/skills/clouddive/SKILL.md
```

This teaches your Agent the optimal CloudDive workflow (such as using single-shot `clouddive handoff` for logins instead of slow multi-turn screenshot loops).

### 2. Configure the Standard stdio MCP Server (18 Tools)

Add the following configuration to any client that supports **stdio MCP** (**Orca, Claude Code, Codex, Cursor, WorkBuddy, T3 Code, OpenClaw**, etc.):

> **Note for Cindy users**: Cindy's MCP settings currently support **HTTP/SSE only (stdio is not supported)**. In Cindy, simply install the global Skill (`~/.agents/skills/clouddive/SKILL.md`) and invoke the `clouddive` CLI directly — do not attempt to register a stdio MCP server in Cindy.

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
  - **Per-Bot Independent Secrets Mode (default when `CLOUDDIVE_SECRETS_FILE` is unset)**: Creates the private repo via `POST /<owner>/-/repos`, idempotently pushes `.cnb.yml` (pointing to `https://cnb.cool/<secrets-repo>/-/blob/main/clouddive-[<project>-]<slug>.yml`) via a one-shot `0700` `GIT_ASKPASS` script deleted immediately in `finally` (never placing `CNB_TOKEN` in CLI args, URLs, or logs), writes `0600` local profile files with fresh dedicated keys, and returns `secretsFileUrl` + the exact 3-line YAML snippet (`needsSecretsPaste: true`). Paste once, then run `clouddive [--project <app>] up --profile <bot>`.
- **Per-command overrides & backward compatibility**: Explicit `CLOUDDIVE_CONFIG_DIR` keeps highest priority (100% backward compatible); otherwise mode precedence is `--mode` > `CLOUDDIVE_BOT_MODE` > `<project_home>/config.env` > `~/.config/clouddive/config.env` > **`isolated` (default)** (unprofiled `default` usage continues routing normally, and existing `CLOUDDIVE_BOT_MODE=shared` configs stay shared). `CLOUDDIVE_AUTO_CREATE_REPO` defaults to `false` (no silent repo creation on `up` without opt-in) and can be enabled via `clouddive init --auto-create` or `clouddive profile mode isolated --auto-create`. `clouddive profile status --json`, `clouddive status --json`, `clouddive up --json`, and MCP `clouddive_status` include `"project"`, `"profile"`, `"identity"` (e.g. `"cindy/ops"` or `"default"`), and `"botMode"`.

### 4. Deep Orca Integration (Embedded Split Tab, Bot Templates & Sidebar Plugin)

If you use **Orca**, you can also enable embedded browser split tabs (`--orca-tab`), copy-ready new Bot templates, and the open-source right-sidebar control panel plugin (`plugins/orca-clouddive/`). See the dedicated guide: [`docs/orca.md`](docs/orca.md) *(Chinese)*.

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

Released under the **MIT License**. See [`LICENSE`](LICENSE) for details.
