[Quick start](../README.md) · [简体中文](advanced-setup.zh-CN.md)

## Why CloudDive?

When asking an AI Agent to browse the web, log into dashboards, run scripts, or operate GUI software, you quickly hit four recurring pain points:

- **Fighting over your own machine**: Local browser automation steals window focus, hijacks your cursor, and interrupts whatever you are doing.
- **Tethered to your laptop**: Close your lid or step away with just your phone, and you can neither dispatch tasks nor scan a login QR code for your AI.
- **Always-on cloud VMs waste money**: Paying 24/7 for an idle cloud desktop that sits unused most of the day burns budget unnecessarily.
- **Ephemeral sandboxes forget everything**: Ordinary disposable containers wipe website sessions, installed CLI/GUI tools, and workspace files as soon as they shut down.

**CloudDive solves this cleanly**: one open-source base image works identically on both **[GitHub Codespaces](https://github.com/features/codespaces) (global free tier)** and **[CNB (`cnb.cool`)](https://cnb.cool) (China free tier)**. Switch backends anytime with `--backend github` or `--backend cnb` (default), reusing every `search`, `browser`, `desktop`, `overlay`, `handoff`, `viewer`, and `live` command plus all 18 MCP tools with zero differences. Keep **0 running instances and $0 always-on cost** when idle; boot a full Linux desktop (default `1920×1080`, configurable via `--resolution`) on demand in **~35–60 seconds**, automatically decrypting and restoring Chrome logins, installed tools, and workspace files from your own private Release; tear it down immediately when finished — or walk away and let the container **auto-encrypt, upload, and destroy itself after 30 minutes of inactivity**.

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
- **Built-in AI Natural-Language Chat Drawer + Multi-Step ReAct Engine (`viewer-chat.mjs` + `chat-agent.mjs` + `chat-secrets.mjs`)**: Click **对话** in the top HUD (or open the side panel's 1st tab **AI 对话**, panel default stays collapsed) to command the cloud desktop in natural language with interleaved streaming replies, **compact single-line collapsible tool step cards**, and a **live bottom running timer pill** (pulsing dot + real-time step status such as `4/40 · 点击「美食」` + live `M:SS` stopwatch + one-tap stop, auto-hiding when done; strict zero-`innerHTML` XSS safety, `segments` with backward-compatible `content` & `steps`, 15s SSE keepalive heartbeats, disconnect auto-sync vs manual-stop distinction, `web_search` / `browser` / `exec` / `desktop` / `overlay` / `control`, capped at 40 tool iterations by default and configurable 1–100 via `CLOUDDIVE_CHAT_MAX_ITERATIONS`, instant `AbortController` stop, two-tier auto-takeover on fresh prompts when idle while immediately halting on mid-turn human takeover `409/125` and never stealing active `clouddive handoff` waiters), optional 640p desktop screenshot attachment (`attachScreen`), and strictly in-memory bounded history (never persisted to `/workspace` or `state-store` Releases). Auto-discovers 9 OpenAI-compatible providers (`qwen`, `deepseek`, `ark`, `zhipu`, `openai`, `gemini`, `openrouter`, `cnb`, `custom`) with standard `OPENAI_BASE_URL` / `OPENAI_API_BASE` support (including userinfo redaction and keyless loopback discovery for local LiteLLM / One-API / Ollama gateways), 3-tier precedence (`memory override > CLOUDDIVE_CHAT_* > generic LLM env keys`), a **searchable quick model picker** (`GET /viewer/chat/models` with 30s cache, `?refresh=1`, live `/v1/models` badge or preset fallback, plus bottom manual model ID input that switches in memory while preserving existing `baseUrl`/`apiKey`/`visionModel`), masked UI/API responses (`****1234`, zero plaintext echo), and 3-tier secret persistence (`memory` / `independent` private CNB secret file with auto `.cnb.yml` `imports:` patching / `shared` lossless YAML merge) guarded by a strict CNB private-repo `403` check. Also configurable and inspectable from your local terminal via **`clouddive chat setup`** (supports `--scope independent|shared|local` and `--apply-live` zero-restart Bearer hot-push), **`clouddive chat status`**, and **`clouddive chat logs` / `chat history`** (`GET /chat/history`).
- **Side-by-Side Docked Viewer Panel (`left | right | overlay`), Live Resolution Switching & On-Demand Remote Audio**: Click **工具** or **对话** in the top HUD (collapsed by default) to open the frosted-glass panel. On desktop viewports `>= 1024px`, the panel defaults to **Side-by-Side Docked Split Mode (`dock-right`, one-click switch between Left Dock / Right Dock / Overlay, persisted in `localStorage`, drag-resizable divider, automatic fallback to overlay `< 1024px`)** so the cloud desktop scales cleanly in the remaining space with zero occlusion, canvas-centered HUD, and `ResizeObserver`-synced 100% accurate pointer/overlay coordinate mapping. Includes **AI 对话**, **Files** (sandboxed `/workspace` listing with `realpath` traversal/symlink protection, drag-and-drop/picker upload up to 100 MiB, safe attachment download, new folder, rename, confirmed delete, and safe read-only text/raster-image preview with strict SVG/HTML XSS protection), **Clipboard** (Cloud ↔ Local bidirectional UTF-8 clipboard sync via `GET/POST /viewer/clipboard` & Bearer `/clipboard`, optional write-and-paste `Ctrl+V`, plus non-intrusive takeover `Ctrl/Cmd+C` sync hint), **Terminal** (bounded `/viewer/exec` running in the `env-policy.mjs` scrubbed environment), and **Settings / Status** (live restart-free resolution presets `1280×800` / `1440×900` / `1600×900` / `1920×1080` / `1920×1200` / `2560×1440` + **Fit to Window** powered by `Xtigervnc` + `xrandr` with automatic `Xvfb + x11vnc` fallback; on-demand remote desktop audio toggle via PulseAudio `clouddive_sink` → `WSS /viewer/audio` → Web Audio API `viewer-audio.mjs`, muted by default with 0% idle CPU overhead, persistent top-bar `#browserAudioBtn` even on narrow sidebars `<= 460px`, synced drawer toggle, `localStorage("clouddive_viewer_audio_pref")` preference memory with first-gesture Web Audio unlock, server-probed `audioPlaying` active-audio prompt bar `#audioPromptBar`, and automatic mute during Voice Copilot to prevent echo; local & server-side auto-overlay toggles; idle auto-return control toggle defaulting to 60s via `POST /viewer/preferences`; plus build version/short SHA/builtAt, display backend, security mode, audio readiness, persistent/ephemeral mode, Dock auto-hide, TZ, LANG, redacted proxy, idle timeout, and service health). All `/viewer/*` HTTP & WebSocket endpoints are strictly protected by `viewerAuthorized` and never expose `CLOUDDIVE_API_TOKEN`.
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
  - Local CLI depends only on the Python 3 standard library, runs as a single file, and ships with a standard JSON-RPC 2.0 `stdio` MCP Server (18 `clouddive_*` tools, including `clouddive_web_search`) plus a universal [`skills/clouddive/SKILL.md`](../skills/clouddive/SKILL.md).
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
        DESK["X11 :99 Full Linux Desktop, default 1920x1080 (UDS JSON-RPC 2.0 Daemon + Openbox + tint2 + fcitx5 + Chrome)"]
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
2. Copy [`.devcontainer/devcontainer.json`](../.devcontainer/devcontainer.json) from this repository into `.devcontainer/devcontainer.json` in your private repository (defaults to `ghcr.io/yuwengueen/clouddive:latest`; if you fork this repo, `Build & Publish CloudDive Image (GHCR)` publishes `ghcr.io/<owner>/<repo>:latest` — even when renamed — and the CLI auto-derives it when run from your fork checkout).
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

> By default, `clouddive init` can create the runtime repo and private vault after you enter your token. For the manual workflow below, run `export CLOUDDIVE_CNB_AUTO_SYNC=0` first and `unset CLOUDDIVE_CNB_AUTO_SYNC` when done.

#### Step 1: Create Your Private CNB Runtime Repo, Secrets Vault & `CNB_TOKEN`

1. Create a **private repository** on [CNB (`cnb.cool`)](https://cnb.cool) as your personal cloud desktop runner, e.g., `<your-org>/my-clouddive`.
2. Copy [`template/.cnb.yml`](../template/.cnb.yml) to `.cnb.yml` in the root of your private repo, and update `imports:` to point to your private secrets file.
3. In your private secrets repository (e.g., `<your-org>/secrets`), create `clouddive.yml` based on [`template/secrets.example.yml`](../template/secrets.example.yml) and set `allow_slugs` to `["<your-org>/my-clouddive"]` (optionally uncomment any real-time voice model API keys you want available in the viewer).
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
# Optional spec/resolution override (only pass when needed; default 1920x1080; running instances return restartRequired instead of force-restarting):
# clouddive up --cpus 8 --resolution auto   # presets: 1280x800, 1440x900, 1600x900, 1920x1080, 1920x1200, 2560x1440, or even WxH (640..3840 x 480..2160)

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

### Option C: Standalone Docker Server (One-Line Start, VPS / Local Linux / macOS, `--backend docker`)

Run a single-node, single-user CloudDive desktop on your own Docker host with local `/workspace` volume persistence and zero CNB/GitHub setup:

- **One-line zero-config start**: The image ships with a native `CMD ["/usr/local/bin/clouddive-entrypoint"]` and `HEALTHCHECK`. If `CLOUDDIVE_API_TOKEN` is omitted, it auto-generates and persists a 48-char random token under root-only `/var/lib/clouddive` (`0700`/`0600`, strictly outside `/workspace` so Chrome / uid 1000 can never read it) and prints a 30-min Viewer link in `docker logs`.
- **4-tier automatic hardware adaptation (`micro` / `lite` / `standard` / `performance`)**: When launched without explicit overrides, `clouddive-entrypoint` reads container cgroup / host effective CPU & RAM and automatically picks optimal defaults (explicit `docker run -e` flags **always** take precedence):

  | Tier | Effective Resources | Profile | Resolution | H.264 / MJPEG FPS | Default H.264 Bitrate (HD) | Chrome `--renderer-process-limit` | Idle Sleep |
  | --- | --- | --- | --- | --- | --- | --- | --- |
  | `micro` | `<= 2C` or `< 4096 MiB` (e.g. 2C4G) | `lite` | `1280x800` | `20` / `10` | `1800k / 2400k` | `3` | `30m` |
  | `lite` | `<= 4C` or `< 8192 MiB` (e.g. 4C8G) | `lite` | `1280x800` | `20` / `10` | `2400k / 3200k` | `4` | `30m` |
  | `standard` | `<= 8C` and `>= 8192 MiB` (e.g. 8C16G) | `standard` | `1920x1080` | `30` / `12` | Standard dynamic curve | Unlimited (`0`) | `30m` |
  | `performance` | `>= 16C` and `>= 16384 MiB` | `standard` | `1920x1080` | `60` / `12` | Standard high-FPS curve | Unlimited (`0`) | `30m` |

- **Declarative read-only config mount**: Mount a `KEY=VALUE` file to `/etc/clouddive/config.env:ro` (or pass `-e CLOUDDIVE_CONFIG_FILE=/path/to/config.env`). Parsed safely line-by-line (never `source`d) with a strict allowlist (`CLOUDDIVE_*` plus `TZ`/`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`). Strict precedence: **explicit `-e` env > mounted config file > 4-tier hardware auto-adaptation**.
- **Agent execution boundary policy (`CLOUDDIVE_AGENT_POLICY` / `CLOUDDIVE_HUMAN_PACING`)**:
  - `standard` (default): full API with visible-desktop execution policy guidance;
  - `visual-browser` (recommended deterministic foreground policy): blocks background fetches (`POST /web-search` and `browser(action="fetch")` return `403 AGENT_POLICY_BLOCKED`) and auto-enables `CLOUDDIVE_HUMAN_PACING` (gentle 80–260ms randomized human pauses + smooth visible cursor);
  - `strict-gui` (strictest pure GUI): allows read-only browser observation (`snapshot`/`read`/`url`/`title`/`tabs`/`screenshot`) and real X11 `/desktop` mouse/keyboard only, blocking CDP DOM writes (`click`/`fill`/`type`/`evaluate`/`batch`).
- **Zero-downtime API token hot rotation**: Rotate `CLOUDDIVE_API_TOKEN` anytime without restarting the container or losing Chrome tabs — all previous tokens, `?ticket=` URLs, `clouddive_viewer` cookies, and active viewer WebSocket/SSE streams are invalidated immediately, and restarting the container preserves the rotated token even if `-e CLOUDDIVE_API_TOKEN=<old>` is still configured (anti-rollback via SHA-256 `rotatedFromEnvHash`; supply a brand-new `-e` value to override).
  - Inside container: `docker exec clouddive clouddive-rotate-token [--set <new>] [--show] [--url https://desk.example.com]`
  - Host deploy script: `./docker/deploy.sh rotate-token [--set <new>] [--show]` (also updates `0600` `.env`)
  - Local CLI: `clouddive rotate-token [--set <new>] [--show] [--json]` (also updates local `0600` `secrets.env`)
- **Idle desktop sleep & instant wake**: `CLOUDDIVE_DESKTOP_SLEEP_MS=30m` (default; set `0` to disable) stops X11/Chrome after 30 min with no active Viewer or requests while keeping the Node gateway alive (`/health` stays `200 ready: true`). Any Viewer visit, `/viewer-ticket`, `/browser`, `/desktop`, or `clouddive up` automatically wakes the desktop via a single-flight lock.
- **Docker Full Startup Parameters Quick Reference**:

  | Env var | Default (Docker) | Valid values & notes |
  | --- | --- | --- |
  | `CLOUDDIVE_API_TOKEN` | Auto-generated (`0600` in `/var/lib/clouddive`) | Min 16 chars, no whitespace; hot-rotatable via `clouddive-rotate-token` / `POST /auth/rotate-token` |
  | `CLOUDDIVE_CONFIG_FILE` | `/etc/clouddive/config.env` (if present) | Path to read-only `KEY=VALUE` config file (safe allowlist parser; `-e` always wins) |
  | `CLOUDDIVE_PROFILE` | Auto by 4-tier matrix | `standard` \| `lite` \| `auto` |
  | `CLOUDDIVE_RESOLUTION` | Auto (`1280x800` in `micro`/`lite`, `1920x1080` in `standard`/`performance`) | `default` \| `auto` \| even `WxH` (`640..3840` × `480..2160`) |
  | `CLOUDDIVE_FPS` | `auto` | `auto` \| `20` \| `30` \| `60` (takes effect immediately at boot) |
  | `CLOUDDIVE_QUALITY` | `hd` | `sd` \| `hd` \| `ultra` (default stream quality at boot) |
  | `CLOUDDIVE_MAX_BITRATE_KBPS` | `0` (auto by tier/profile) | `0` or integer `400..50000` (e.g. `2000` for 3–6 Mbps VPS) |
  | `CLOUDDIVE_CHROME_RENDERER_LIMIT` | Auto (`micro`=3, `lite`=4, `standard`/`performance`=0) | `0` (unlimited) or integer `1..16` |
  | `CLOUDDIVE_AGENT_POLICY` | `standard` | `standard` \| `visual-browser` \| `strict-gui` |
  | `CLOUDDIVE_HUMAN_PACING` | `auto` (`1` on `visual-browser`/`strict-gui`, `0` on `standard`) | `auto` \| `0` \| `1` |
  | `CLOUDDIVE_PORT` | `18866` | Gateway listening port (`1..65535`). For multiple instances on one host, use `--name <name> --port <port>` with `-p 127.0.0.1:<port>:18866` and **avoid `--network host`** to prevent port conflicts |
  | `CLOUDDIVE_REGION` | `auto` (`global`) | `auto` \| `global` (Google/EN/UTC) \| `cn` (Baidu/ZH/Asia/Shanghai) |
  | `CLOUDDIVE_TZ` (or `TZ`) | `UTC` | IANA timezone (e.g. `Asia/Shanghai`, `Asia/Tokyo`, `America/New_York`, `auto`) |
  | `CLOUDDIVE_LANG` | `en_US.UTF-8` | `en`, `zh`, `zh-TW`, `ja`, `ko`, `fr`, `de`, `es` (8 baked UTF-8 locales; rare locales pass `--lang` to Chrome and keep glibc on `C.UTF-8`) |
  | `CLOUDDIVE_SEARCH_ENGINE` | `auto` (follows region) | `auto` \| `google` \| `baidu` \| `bing` \| `duckduckgo` |
  | `CLOUDDIVE_VIEWER_LANG` | `auto` (browser language) | `auto` \| `zh` \| `en` (initial Viewer UI language; never overrides manual toggle) |
  | `CLOUDDIVE_DESKTOP_SLEEP_MS` | `30m` | Duration (`30m`, `1800000`, `0` to disable) |
  | `CLOUDDIVE_IDLE_TIMEOUT_MS` | `0` | Idle self-shutdown timer (`0` disabled on Docker) |
  | `CLOUDDIVE_TRUST_PROXY` | `0` | `0` \| `1..5` \| `true` \| `loopback` \| `private` (enable behind Caddy/Nginx) |
  | `CLOUDDIVE_BASE_PATH` | *(empty)* | Subpath prefix such as `/clouddive` (narrows cookie to `Path=/clouddive`) |
  | `CLOUDDIVE_EMBED_ALLOWED_ORIGINS` | *(empty)* | Comma-separated `https://` origins allowed for iframe embedding |
  | `CLOUDDIVE_START_URL` | *(empty)* | Optional `http://` or `https://` initial Chrome URL (query redacted in status) |
  | `CLOUDDIVE_PROXY` | *(empty)* | `http://`, `https://`, `socks5://`, `socks5h://` (credentials redacted; SOCKS5 isolates DNS) |
  | `CLOUDDIVE_HIDE_DOCK` | `0` | `0` \| `1` (auto-hide floating `tint2` dock) |
  | `CLOUDDIVE_AUTO_OVERLAY` | `1` | `1` \| `0` (enable/suppress automatic Skydive cursor/callout overlays) |
  | `CLOUDDIVE_AUDIO` | `1` | `1` (on-demand zero-viewer zero-CPU PulseAudio) \| `0` |
  | `CLOUDDIVE_DISPLAY_BACKEND` | `auto` | `auto` (prefers `xtigervnc` live resize) \| `xtigervnc` \| `xvfb` |
  | `CLOUDDIVE_DROP_PRIVILEGES` | `0` | `0` \| `1` (drops desktop/Chrome/`/exec` to uid `1000` `clouddive` via `setpriv --no-new-privs`) |
- **Public security & reverse proxy (subdomain or subpath)**: Always bind `127.0.0.1:18866` only and terminate HTTPS with Caddy ([`docker/Caddyfile.example`](../docker/Caddyfile.example)) or Nginx ([`docker/nginx.conf.example`](../docker/nginx.conf.example)). HTTPS also unlocks WebCodecs H.264 (much smoother than plain-HTTP MJPEG on 3–6 Mbps servers). Set `-e CLOUDDIVE_TRUST_PROXY=1` behind a local proxy so login rate-limiting reads the real client IP safely; if sharing an existing domain on a subpath (e.g. `/clouddive/`), also pass `-e CLOUDDIVE_BASE_PATH=/clouddive` (narrows session cookies to `Path=/clouddive`; a dedicated subdomain is still recommended for full Same-Origin isolation).
- **Network troubleshooting**: If a host Clash/Mihomo TUN interface blocks outbound traffic from Docker `bridge` containers, check `docker0` forwarding/iptables rules or test temporarily with `--network host` (note: do not use `--network host` when running multiple CloudDive instances on the same host — use distinct `--name` and `--port` with bridge port mapping instead).

```bash
# 1. Fastest 1-line start (auto-adapts across 4 tiers; no git clone, no .env needed)
#    Global (GHCR) — China mirror: docker.cnb.cool/yuwen-gueen/clouddive:latest
docker run -d --name clouddive --init --shm-size=1g \
  -p 127.0.0.1:18866:18866 \
  -v clouddive-workspace:/workspace \
  -v clouddive-state:/var/lib/clouddive \
  ghcr.io/yuwengueen/clouddive:latest

# Optional: mount a read-only config file + enable foreground visual-browser policy
docker run -d --name clouddive-safe --init --shm-size=1g \
  -p 127.0.0.1:18867:18866 \
  -v clouddive-safe-ws:/workspace \
  -v clouddive-safe-state:/var/lib/clouddive \
  -v "$(pwd)/my-config.env:/etc/clouddive/config.env:ro" \
  -e CLOUDDIVE_AGENT_POLICY=visual-browser \
  ghcr.io/yuwengueen/clouddive:latest

# Get a 30-min Viewer link or hot-rotate API token with zero downtime
docker logs clouddive
docker exec clouddive clouddive-viewer
docker exec clouddive clouddive-rotate-token --url https://desk.example.com

# 2. Or use Docker Compose / guided deploy script (supports multi-instance & flexible flags)
docker compose up -d                            # Zero-config compose start
./docker/deploy.sh up --name desk2 --port 18867 --resolution 1280x800 --fps 20 --quality sd --policy visual-browser
./docker/deploy.sh status                       # Version, tier, profile, policy, sleep state
./docker/deploy.sh viewer                       # Mint 30-min Viewer link
./docker/deploy.sh rotate-token                 # Zero-downtime hot rotation + syncs 0600 .env
./docker/deploy.sh update                       # Pull latest image & recreate
./docker/deploy.sh down                         # Stop container (keeps /workspace volume)

# 3. Connect local CLI & MCP (`clouddive mcp` works identically with `--backend docker`)
clouddive init --backend docker --docker-url https://desk.example.com --api-token "<token>"
clouddive doctor
clouddive up && clouddive viewer --window       # Wakes sleeping desktop if needed
clouddive rotate-token                          # Remote hot-rotate + auto-updates local 0600 secrets.env
clouddive down                                  # Sleeps desktop to free RAM (container stays ready)
```

---
