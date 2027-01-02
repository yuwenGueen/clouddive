---
name: clouddive
description: >-
  Control an on-demand CloudDive cloud Linux desktop and headed Chrome browser
  on Standalone Docker or GitHub Codespaces through the bundled `clouddive`
  MCP server. Use when the user wants a cloud browser, isolated Linux sandbox,
  persistent login sessions, live desktop overlays, or one-step
  human-in-the-loop handoff for interactive sign-in, QR scan, or manual
  verification.
---

# CloudDive

CloudDive gives Codex an on-demand Linux desktop (`1920x1080` default;
auto-adapts on lower-memory Docker hosts) with headed Chrome, shell execution,
file transfer, live Skydive annotations, and human-in-the-loop handoff on
**Standalone Docker (`--backend docker`)** or **GitHub Codespaces (`--backend
github`)**.

## 1. Fast Start & Preflight

1. **Call `clouddive_up` directly in one step** for browser, desktop, or sandbox
   tasks—do not burn an extra turn calling `clouddive_status` first.
   `clouddive_up` reuses a running workspace safely (via fast `/health` cache),
   wakes a sleeping Docker desktop (`POST /desktop/wake`), or boots a Codespace
   automatically if stopped.
   - Reserve `clouddive_status` for explicit read-only status checks or
     troubleshooting.
2. If the bundled `clouddive` MCP server is unavailable or reports missing
   setup, run one read-only check without fabricating state:
   ```sh
   command -v clouddive && clouddive doctor --json
   ```
3. If `clouddive` is missing, guide the user to run the official installer and
   local setup (never ask the user to paste tokens into chat):
   ```sh
   curl -fsSL https://raw.githubusercontent.com/yuwenGueen/clouddive/main/install.sh | sh -s -- --mirror github
   ```
4. If uninitialized (`ok: false`), ask which backend the user prefers before
   running `clouddive init`:
   - **Standalone Docker (Recommended, self-hosted server or local Linux/macOS)**:
     start one container with
     `docker run -d --name clouddive --init --shm-size=1g -p 127.0.0.1:18866:18866 -v clouddive-workspace:/workspace ghcr.io/yuwengueen/clouddive:latest`,
     then connect via
     `clouddive init --backend docker --docker-url http://127.0.0.1:18866 --api-token <token>`
     (configured via `CLOUDDIVE_DOCKER_URL` and `CLOUDDIVE_API_TOKEN`; use
     `https://` behind a reverse proxy for remote hosts).
   - **GitHub Codespaces (free 60h/mo on 2-core)**: run
     `gh auth login -s codespace,repo` (or create a PAT with `repo,codespace`),
     then run `clouddive init --backend github --create-repo --auto-create --generate-keys`.

## 2. Boot, Wake, Specs & Live Viewer

- Call `clouddive_up` directly to wake or reuse the desktop and restore
  persistent state (or wake a sleeping Standalone Docker desktop via `wake`).
  - Never bump `cpus`, `machine`, or `resolution` unless the user explicitly
    asks. Never force-restart a running instance.
  - `clouddive_up` already returns a fresh `viewerUrl`; call `clouddive_viewer`
    only when you need a new link later, and share it directly in your reply.

## 3. Non-Blocking Human-in-the-Loop Handoff

In Codex, the user cannot read your reply while an MCP tool call is still
running. **NEVER** block silently with `wait=true` (`wait: true`) or
`clouddive_wait_control` before notifying the user.

Whenever a site requires interactive sign-in, QR scan, SMS code, or manual
verification:

1. **Trigger handoff non-blockingly in one call** (never split into screenshot
   loops — hand off cleanly for interactive sign-in or manual verification):
   ```json
   {
     "tool": "clouddive_handoff",
     "arguments": {
       "message": "Please complete interactive sign-in or manual verification, then tell me to continue.",
       "open": "window",
       "wait": false
     }
   }
   ```
   - Equivalent shorthand: `clouddive_handoff(message=..., open="window", wait=false)`.
   - **Always omit `url` when the target page or sign-in/QR popup is already
     open**—passing `url` reloads the page and can wipe out an active QR code
     modal. Pass `url` only if the browser has not opened that site yet.
   - `open: "window"` opens or focuses Live Viewer locally; `wait: false`
     returns `viewerUrl` immediately without blocking the turn.
2. **Reply right away** with clear instructions, the clickable `viewerUrl`, and
   a prompt to reply once done:
   > Please complete the interactive sign-in / manual verification on the cloud
   > desktop (open Live Viewer here if it isn't already in front of you:
   > `<viewerUrl>`). Reply "done" / "已登录" / "继续" once finished and I'll
   > continue.
3. **Resume cleanly on the user's next turn** (e.g., "done", "已登录", "继续"):
   - Call `clouddive_control(owner="agent")` to reclaim control.
   - Call `clouddive_overlay(type="clear")` to clear the handoff banner
     (strictly `type="clear"`, never `action="clear"`).
   - Inspect the updated page (`clouddive_browser(action="snapshot", scope="viewport")`)
     and finish the original task.

## 4. Fast Search, Minimal-Turn Browser Batching & Desktop Control

- **Web lookup first**: Call `clouddive_web_search` before opening Chrome for
  docs, commands, or quick facts.
- **Minimal browser turns (`clouddive_browser`)**:
  - **Avoid redundant `snapshot` turns**: `clouddive_browser(action="open")`
    (as well as `new_tab`, `click`, `fill`, `type`, and `press`) already returns
    a compact page `excerpt` and interactive element `refs` (`elements`) by
    default (`include_context: true`). Act directly on those returned refs, and
    call `snapshot(scope="viewport")` (or `scope="subtree"` with `root`) only
    when you don't already have fresh refs.
  - **Merge deterministic steps with `batch`**: Combine multi-step flows (e.g.,
    click sign-in -> wait for QR modal, or fill -> submit -> wait) into a single
    `clouddive_browser(action="batch")` call (up to 40 steps, no nested
    `batch`).
  - For autocomplete/city/search inputs, use `type` with `clear: true` and
    `submit: true` so keyup events fire cleanly.
  - Use `action: "dialog"` for JS `alert`/`confirm`/`prompt`, and
    `action: "fetch"` for same-origin requests reusing active cookies.
  - Close unwanted tabs only via `clouddive_browser(action="close_tab")`.
    **Never** kill the Chrome process via `clouddive_exec` or shell commands.
  - If a modal blocks a click (`errorCategory: "pointer_intercepted_modal"`),
    do not loop retries—hand off with `clouddive_handoff` (omitting `url` for
    active auth/QR modals) or dismiss the modal cleanly.
  - Yield immediately on human takeover (`HTTP 409` / exit `125`): pause and
    reply so the user can finish, then reclaim with
    `clouddive_control(owner="agent")` once they confirm (do not silently block
    on `clouddive_wait_control` before replying).
- **Full desktop, drag-select, files & packages**:
  - Use `clouddive_desktop` (`screenshot`, `click`, `double_click`,
    `right_click`, `move`, `drag`, `scroll`, `type`, `key`, `hotkey`, `windows`,
    `focus`, `launch`) for non-browser Linux apps or pointer drag-to-select.
  - Live Viewer desktop sessions separate mouse drag-to-select text from touch
    scrolling via X11 `mouse_down` / `move` / `mouse_up` events (with automatic
    button release on disconnect and HTTP copy fallback).
  - Use `clouddive_overlay` (`callout`, `box`, `arrow`, `cursor`, `clear`) to
    highlight steps on screen when helpful.
  - Use `clouddive_exec`, `clouddive_upload`, `clouddive_download`,
    `clouddive_install` (`apt:`/`pip:`/`npm:`), and `clouddive_packages` for
    sandboxed dev/test tasks.

## 5. Lifecycle, Token Rotation, Isolation & Security Redlines

- **Idle sleep/wake & shutdown**:
  - On **Standalone Docker**, `CLOUDDIVE_DESKTOP_SLEEP_MS` (default `30m`) puts
    the X11/Chrome desktop to `sleep` to free RAM while the gateway stays ready,
    and `clouddive_up` triggers on-demand `wake`; `clouddive_down` puts the
    desktop to `sleep` without removing the container or `/workspace` volume.
  - On **GitHub Codespaces**, keep the desktop alive after interactive tasks
    unless the user asks to shut it down—it auto-saves and stops after 30
    minutes of idle time. Call `clouddive_down` only when asked or after a
    purely headless batch job finishes.
- **Zero-downtime token hot rotation (Docker)**: When rotating gateway
  credentials, guide the user to run `clouddive rotate-token` locally (updates
  `0600` `secrets.env` without restarting Chrome) or
  `docker exec clouddive clouddive-rotate-token` on the Docker host.
- Call `clouddive_save` before risky changes, and `clouddive_archives` to
  inspect encrypted snapshots (on Docker, `/workspace` persists directly on the
  mounted volume).
- For isolated workspaces per project or agent, set `CLOUDDIVE_PROJECT` and
  `CLOUDDIVE_PROFILE` in the environment (default mode is `isolated`).
- **Security redlines**:
  - Never print, echo, log, or commit any `GITHUB_TOKEN`, `GH_TOKEN`,
    `CLOUDDIVE_API_TOKEN`, `CLOUDDIVE_ARCHIVE_KEY`, or model API key.
  - Never call `clouddive_save(force=true)` when `restoreFailed` is `true`
    without explicit user confirmation.
  - Never point CloudDive snapshots or runtime repos at a public repository.
