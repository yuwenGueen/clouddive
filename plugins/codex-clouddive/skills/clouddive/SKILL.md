---
name: clouddive
description: >-
  Control an on-demand CloudDive cloud Linux desktop and headed Chrome browser
  on CNB or GitHub Codespaces through the bundled `clouddive` MCP server. Use
  when the user wants a cloud browser, isolated Linux sandbox, encrypted
  persistent login sessions, live desktop overlays, or one-step human handoff
  for login, QR scan, or CAPTCHA.
---

# CloudDive

CloudDive gives Codex an on-demand, encrypted cloud Linux desktop (`1920x1080`
default) with headed Chrome, shell execution, file transfer, live Skydive
annotations, and human handoff on **CNB (`--backend cnb`)** or **GitHub
Codespaces (`--backend github`)**.

## 1. Fast Start & Preflight

1. **Call `clouddive_up` directly in one step** for browser, desktop, or sandbox
   tasks—do not burn an extra turn calling `clouddive_status` first.
   `clouddive_up` reuses a running workspace safely (via fast `/health` cache)
   or boots one automatically if stopped.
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
   # GitHub (global)
   curl -fsSL https://raw.githubusercontent.com/yuwenGueen/clouddive/main/install.sh | sh -s -- --mirror github
   # CNB (China direct)
   curl -fsSL https://cnb.cool/yuwen-gueen/clouddive/-/git/raw/main/install.sh | sh
   ```
4. If uninitialized (`ok: false`), ask which backend the user prefers before
   running `clouddive init`:
   - **CNB** (free, China-direct, ~35s cold start): create a token at
     `https://cnb.cool/profile/token` with `repo-basic-info:r`, `repo-code:rw`,
     `repo-release:rw`, `repo-cnb-trigger:rw`, `repo-cnb-detail:r`,
     `repo-cnb-history:r`, `account-engage:rw` (plus `group-resource:rw` to
     auto-create private repos), then run `clouddive init`.
   - **GitHub Codespaces** (free 60h/mo on 2-core): run
     `gh auth login -s codespace,repo` (or create a PAT with `repo,codespace`),
     then run `clouddive init --backend github --create-repo --auto-create --generate-keys`.

## 2. Boot, Specs & Live Viewer

- Call `clouddive_up` directly to wake or reuse the desktop and restore
  encrypted state.
  - Never bump `cpus`, `machine`, or `resolution` unless the user explicitly
    asks. Never force-restart a running instance.
  - `clouddive_up` already returns a fresh `viewerUrl`; call `clouddive_viewer`
    only when you need a new link later, and share it directly in your reply.

## 3. Non-Blocking Human Handoff (Login / QR / SMS / CAPTCHA)

In Codex, the user cannot read your reply while an MCP tool call is still
running. **NEVER** block silently with `wait=true` (`wait: true`) or
`clouddive_wait_control` before notifying the user.

Whenever a site requires sign-in, QR scan, SMS verification, or CAPTCHA:

1. **Trigger handoff non-blockingly in one call** (never split into screenshot
   loops or attempt to bypass human verification):
   ```json
   {
     "tool": "clouddive_handoff",
     "arguments": {
       "message": "Please complete login / QR scan, then tell me to continue.",
       "open": "window",
       "wait": false
     }
   }
   ```
   - Equivalent shorthand: `clouddive_handoff(message=..., open="window", wait=false)`.
   - **Always omit `url` when the target page or login/QR popup is already
     open**—passing `url` reloads the page and can wipe out an active QR code
     modal. Pass `url` only if the browser has not opened that site yet.
   - `open: "window"` opens or focuses Live Viewer locally; `wait: false`
     returns `viewerUrl` immediately without blocking the turn.
2. **Reply right away** with clear instructions, the clickable `viewerUrl`, and
   a prompt to reply once done:
   > Please complete the QR scan / sign-in on the cloud desktop (open Live
   > Viewer here if it isn't already in front of you: `<viewerUrl>`). Reply
   > "done" / "已登录" / "继续" once finished and I'll continue.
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
    click login -> wait for QR modal, or fill -> submit -> wait) into a single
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
- **Full desktop, files & packages**:
  - Use `clouddive_desktop` (`screenshot`, `click`, `type`, `hotkey`, `windows`,
    `focus`, `launch`) for non-browser Linux apps.
  - Use `clouddive_overlay` (`callout`, `box`, `arrow`, `cursor`, `clear`) to
    highlight steps on screen when helpful.
  - Use `clouddive_exec`, `clouddive_upload`, `clouddive_download`,
    `clouddive_install` (`apt:`/`pip:`/`npm:`), and `clouddive_packages` for
    sandboxed dev/test tasks.

## 5. Lifecycle, Isolation & Security Redlines

- Keep the desktop alive after interactive tasks unless the user asks to shut
  it down—it auto-saves and stops after 30 minutes of idle time. Only call
  `clouddive_down` when asked or after a purely headless batch job finishes.
- Call `clouddive_save` before risky changes, and `clouddive_archives` to
  inspect encrypted snapshots.
- For isolated workspaces per project or agent, set `CLOUDDIVE_PROJECT` and
  `CLOUDDIVE_PROFILE` in the environment (default mode is `isolated`).
- **Security redlines**:
  - Never print, echo, log, or commit any `CNB_TOKEN`, `GITHUB_TOKEN`,
    `GH_TOKEN`, `CLOUDDIVE_API_TOKEN`, `CLOUDDIVE_ARCHIVE_KEY`, or model API
    key.
  - Never call `clouddive_save(force=true)` when `restoreFailed` is `true`
    without explicit user confirmation.
  - Never point CloudDive snapshots or runtime repos at a public repository.
