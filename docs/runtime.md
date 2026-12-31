[Quick start](../README.md) · [简体中文](runtime.zh-CN.md)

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

1. Run `clouddive live setup --target cloud` (or `both`) to get the exact **CNB secrets file URL & placeholder YAML** (auto-aware of `CLOUDDIVE_SECRETS_REPO` & `CLOUDDIVE_SECRETS_FILE`) or to sync **GitHub Codespaces Secrets** via `--sync-github` / `gh secret set`. You can also edit your secrets file manually based on [`template/secrets.example.yml`](../template/secrets.example.yml).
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
| `CLOUDDIVE_LANG` | *(automatic)* | CNB and `Asia/Shanghai` use `zh_CN.UTF-8` / `zh-CN`. Codespaces and other environments use `en_US.UTF-8` / `en-US`. Set a locale or language tag to override desktop `LANG` and Chrome `--lang`. The session unsets `LC_ALL`. |
| `CLOUDDIVE_SEARCH_ENGINE` | `auto` | Chrome address bar search and suggestions. Choose `auto`, `baidu`, `bing`, `google`, or `duckduckgo`. Outside Codespaces, `auto` selects Baidu on CNB or with `Asia/Shanghai`, `Asia/Chongqing`, `Asia/Harbin`, `Asia/Urumqi`, or `PRC`. Otherwise it selects Google. |
| `CLOUDDIVE_CHROME_TRANSLATE` | `0` | Set `1` to allow Chrome to offer page translations. |
| `CLOUDDIVE_PROXY` | *(none)* | Validated `http://`, `https://`, `socks5://`, or `socks5h://` proxy forwarded to Chrome (`--proxy-server=` + loopback bypass `127.0.0.1;localhost;::1`) and desktop proxy env vars; when using `socks5://` or `socks5h://`, Chrome also automatically enables `--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1, EXCLUDE localhost` for DNS leak isolation (without affecting HTTP/HTTPS or direct setups). Credentials are **always redacted** (`scheme://***@host:port`) in logs, `/status`, and `/viewer/state`. |
| `CLOUDDIVE_CDP_IDLE_DETACH_MS` | `45000` | Automatically calls `browser.detach` (releasing Playwright's CDP session without closing Chrome) on human takeover/`handoff` and after this many idle ms with zero in-flight browser actions (`0`/`off` disables idle detach; reconnects transparently in milliseconds on the next browser call). |
| `CLOUDDIVE_DISPLAY_BACKEND` | `auto` | Display server backend: `auto` (prefers `Xtigervnc` with live `xrandr` resolution switching and built-in loopback RFB `:5900`, automatically falling back to `Xvfb + x11vnc`), `xtigervnc`, or `xvfb`. Live switching is served on `POST /viewer/resolution` (Viewer auth) and `POST /resolution` (Bearer auth); under `xvfb`, both gracefully return `501` with `restartRequired: true`. |
| `CLOUDDIVE_DROP_PRIVILEGES` | `0` | Optional non-root hardening: set `1` when starting as `root` to drop X11, D-Bus, PulseAudio, Openbox/tint2/fcitx5, Chrome, websockify, automation daemon, `/exec`, `/viewer/exec`, `xclip`, `xdotool`, `xrandr`, and `ffmpeg` subprocesses to `CLOUDDIVE_DESKTOP_USER` via `setpriv`. Defaults to `0` for zero regression on CNB, Codespaces, and Docker-in-Docker embeds. |
| `CLOUDDIVE_DESKTOP_USER` | `clouddive` | Target non-root Linux username (baked uid `1000`, `/home/clouddive`, `/bin/bash`) used when `CLOUDDIVE_DROP_PRIVILEGES=1`. Validated against strict POSIX username regex. |
| `CLOUDDIVE_ALLOW_SUDO` | `0` | When `0` and `CLOUDDIVE_DROP_PRIVILEGES=1`, attaches `setpriv --no-new-privs` to block setuid escalation and strips sudoers access for the desktop user. |
| `CLOUDDIVE_AUDIO` | `1` | Starts headless PulseAudio with virtual output sink `clouddive_sink` (`PULSE_SERVER` / `PULSE_SINK`) for on-demand remote desktop audio over `WSS /viewer/audio` (fragment size tunable via `CLOUDDIVE_AUDIO_FRAGMENT_MS`, default `40` ms), with automatic cooldown-throttled self-healing (`desktop-session.sh ensure-audio`) if PulseAudio or `clouddive_sink` restarts unexpectedly. Also performs a throttled read-only probe of `clouddive_sink` / active `sink-input` playback state (`audioPlaying` / `audio.playing` on `/health`, `/status`, `/viewer/state`, and SSE `audio_state` events). Zero `ffmpeg` capture runs while no client listens; set `0`/`false`/`off` to disable. |
| `CLOUDDIVE_LIVE_DEBUG` | `1` | Enables volatile, redacted in-memory realtime voice diagnostics by default for every new voice session (600-event ring buffer, 30m per session / 60m retention, never written to stdout, `/workspace`, or archives). Set `0`/`false`/`no`/`off` to default to off. |
| `SEARXNG_URL` / `TAVILY_API_KEY` | *(none)* | Optional upstream web search backends for `POST /web-search` (`clouddive search`, MCP `clouddive_web_search`, and realtime voice `web_search`). Priority: `SEARXNG_URL` → `TAVILY_API_KEY` → zero-config China-direct Bing CN (`cn.bing.com`) → Bing Global (`www.bing.com`). `TAVILY_API_KEY` is strictly stripped from desktop/`/exec` child processes via `env-policy.mjs`. |
| `CLOUDDIVE_CHAT_*` / `OPENAI_BASE_URL` | *(auto)* | Independent configuration for the built-in Viewer AI Chat Drawer (`CLOUDDIVE_CHAT_PROVIDER`, `CLOUDDIVE_CHAT_API_KEY`, `CLOUDDIVE_CHAT_BASE_URL`, `CLOUDDIVE_CHAT_MODEL`, `CLOUDDIVE_CHAT_VISION_MODEL`, `CLOUDDIVE_CHAT_SECRETS_REPO`, `CLOUDDIVE_CHAT_SECRETS_FILE`). Precedence: memory override > `CLOUDDIVE_CHAT_*` > generic provider keys (`DASHSCOPE_API_KEY`, `DEEPSEEK_API_KEY`, `ARK_API_KEY`, `ZHIPU_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`). Also honors standard `OPENAI_BASE_URL` / `OPENAI_API_BASE` (`http://`/`https://` validated, userinfo redacted) as OpenAI's default `baseUrl` (including keyless auto-discovery for `127.0.0.1`/`localhost` LiteLLM, One-API, or Ollama gateways). Strictly stripped from desktop Chrome, terminal, `/exec`, and `/viewer/exec` via `env-policy.mjs`, never written to `/workspace` or `state-store` Releases. |
| `CLOUDDIVE_KEEP_ALIVE` / `CLOUDDIVE_IDLE_SHUTDOWN` | `30m` / `1` | `CLOUDDIVE_KEEP_ALIVE` accepts duration strings (`30m`, `1h`, `2h`, `6h`, `12h`, `45s`, or ms) to align CNB `keepAliveTimeout` with container idle auto-shutdown when `CLOUDDIVE_IDLE_TIMEOUT_MS` is unset or `auto`. Set `CLOUDDIVE_IDLE_SHUTDOWN=0` (`false`/`off`) to disable container idle auto-shutdown completely. |
| `CLOUDDIVE_START_URL` | *(none)* | Optional initial `http://` or `https://` URL opened automatically by headed Chrome on startup (validated against injection, max 2048 chars; redacted to `origin + pathname` in `/status`, `/viewer/state`, and logs so query parameters are never leaked). |
| `CLOUDDIVE_VIEWER_UPLOAD_MAX_BYTES` | `104857600` | Maximum single-file upload size (default 100 MiB) for `POST /viewer/files/upload`. |
| `CLOUDDIVE_VIEWER_SESSION_TTL_MS` | `43200000` | Browser `clouddive_viewer` `HttpOnly` session cookie TTL in milliseconds (default 12 hours; URL share tickets from `POST /viewer-ticket` remain short-lived at 30 minutes). Silently sliding-refreshed via `POST /viewer/session/refresh` (excluded from `idleMs`) and active Viewer requests without ever renewing expired cookies (`401`). |

In CNB pipelines, Viewer Chat falls back to `cnb` (`hy4-flash`, with tools and screenshots) after configured providers and local gateways.
It uses your organization's monthly free AI Credits and the pipeline's temporary credentials. Set `CLOUDDIVE_CHAT_PROVIDER=cnb` to select it or `CLOUDDIVE_CHAT_CNB_AUTO=0` to disable automatic fallback.

### Chrome managed policies

At startup CloudDive updates `/etc/opt/chrome/policies/managed/clouddive.json` before launching Chrome. If the file cannot be updated, startup continues with a warning and the existing policy (Baidu and translation off in the image). Check `chrome://policy` for the policies supported by your Chrome version.

The policy sends downloads directly to the workspace’s `downloads` folder (default `/workspace/downloads`), blocks notifications and geolocation, and disables password saving, autofill, browser sign-in, sync and spellcheck. The launcher also limits background networking and component updates.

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
- **Collapsible Web Tool Drawer**: Collapsed by default so the stream stays uncluttered. Click **工具** or **对话** in the HUD (or click the resolution badge) to open a frosted-glass side drawer (modularized into zero-build `viewer-chat.mjs`, `viewer-drawer.mjs`, `viewer-overlay.mjs`, `viewer-audio.mjs`, and `viewer-i18n.mjs` strictly listed in `CLIENT_VIEWER_MODULES`; isolates pointer/wheel/keyboard events from X11, closes cleanly on `Esc`) with 5 tabs: **AI Chat** (`viewer-chat.mjs`), **Files** (`GET /viewer/files`, `POST /viewer/files/upload`, `GET /viewer/files/download`, `POST /viewer/files/mkdir`, `POST /viewer/files/rename`, `DELETE /viewer/files`, `GET /viewer/files/preview`), **Clipboard** (`GET/POST /viewer/clipboard` & Bearer `/clipboard` with `env-policy.mjs` scrubbing, `xsel` fallback, optional `Ctrl+V` paste, and takeover `Ctrl/Cmd+C` sync hint), **Terminal** (`POST /viewer/exec` with `env-policy.mjs` secret stripping and bounded timeout/output), and **Settings / Status** (live restart-free `Xtigervnc` + `xrandr` resolution presets + Fit-to-Window via `POST /viewer/resolution`, interactive default-muted remote desktop audio toggle synced with the top-bar `#browserAudioBtn`—which stays visible even on narrow sidebars `<= 460px`—and HUD `#audioBtn`, `localStorage("clouddive_viewer_audio_pref")` preference memory with first-gesture Web Audio unlock, dismissible active-audio prompt bar `#audioPromptBar` driven by `audioPlaying` / SSE `audio_state`, Voice Copilot echo protection, overlay toggles, image version/short SHA/builtAt, display backend, non-root privilege-drop security mode, and redacted runtime/health overview). Running `clouddive status` also checks remote `/health` version metadata and prints a non-blocking upgrade hint when the container image trails the local CLI.

---
