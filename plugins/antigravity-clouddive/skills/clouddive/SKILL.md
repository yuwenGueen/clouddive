---
name: clouddive
description: >-
  Control an on-demand CloudDive cloud Linux desktop and headed Chrome browser
  on CNB or GitHub Codespaces through the bundled `clouddive_clouddive` MCP
  tools. Use when the user wants a cloud browser, isolated Linux sandbox,
  encrypted persistent login sessions, live desktop overlays, or one-step human
  handoff for login, QR scan, or CAPTCHA.
---

# CloudDive

CloudDive provides a persistent, encrypted cloud Linux desktop (`1920x1080`
default) with headed Chrome, shell execution, file transfer, live Skydive
annotations, and instant human takeover across **CNB (`--backend cnb`)** and
**GitHub Codespaces (`--backend github`)**.

## 1. Fast Start & Preflight

1. **For browser, desktop, or sandbox tasks, call `clouddive_up` directly in
   one step**—do not burn an extra turn calling `clouddive_status` first.
   `clouddive_up` reuses a running workspace safely (via fast `/health` cache)
   or boots one automatically if stopped.
   - Use `clouddive_status` only when the user explicitly asks for read-only
     status or when diagnosing an error.
2. If the `clouddive_clouddive` MCP server is unavailable or reports missing
   setup, run a single read-only check:
   ```sh
   command -v clouddive && clouddive doctor --json
   ```
3. If `clouddive` is missing, guide the user to run the official one-line
   installer and local setup (never ask the user to paste tokens into chat):
   ```sh
   # GitHub (global)
   curl -fsSL https://raw.githubusercontent.com/yuwenGueen/clouddive/main/install.sh | sh -s -- --mirror github
   # CNB (China direct)
   curl -fsSL https://cnb.cool/yuwen-gueen/clouddive/-/git/raw/main/install.sh | sh
   ```
4. If uninitialized (`ok: false`), ask the user which backend they prefer before
   running `clouddive init`:
   - **CNB** (free, China-direct, ~35s cold start): create a token at
     `https://cnb.cool/profile/token` with `repo-basic-info:r`, `repo-code:rw`,
     `repo-release:rw`, `repo-cnb-trigger:rw`, `repo-cnb-detail:r`,
     `repo-cnb-history:r`, `account-engage:rw` (plus `group-resource:rw` to
     auto-create private repos), then run `clouddive init`.
   - **GitHub Codespaces** (free 60h/mo on 2-core): run
     `gh auth login -s codespace,repo` (or create a PAT with `repo,codespace`),
     then run `clouddive init --backend github --create-repo --auto-create --generate-keys`.

## 2. Boot & Open Viewer

- Call `clouddive_up` directly to wake or reuse the desktop and restore
  encrypted state.
  - Omit `cpus`, `machine`, and `resolution` unless the user explicitly asks to
    change specs. Never force-restart a running instance.
  - If `restoreFailed: true`, warn the user and **never** call
    `clouddive_save(force=true)` without explicit confirmation.
- `clouddive_up` already returns a fresh `viewerUrl`; call `clouddive_viewer`
  only if you need a new link later, and share it directly in your reply.

## 3. Non-Blocking Human Handoff (Login / QR / CAPTCHA)

In Antigravity (a pure MCP host), the user cannot see your chat reply while an
MCP tool call is still running. **Never** call `clouddive_handoff` with
`wait: true` or block on `clouddive_wait_control` before notifying the user.

Whenever a site requires sign-in, QR scan, SMS verification, or CAPTCHA:

1. **Trigger handoff non-blockingly in one call** (do not loop screenshots):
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
   - **Always omit `url` when the target page or login/QR popup is already
     open**—passing `url` forces a page reload and can wipe out an active QR
     code modal. Pass `url` only when you have not opened that site yet.
   - `open: "window"` pops or brings up the Live Viewer locally; `wait: false`
     returns `viewerUrl` in ~1 second without blocking the turn.
2. **Reply immediately to the user** so both users already watching the cloud
   desktop window and users who haven't opened it yet can act right away. Keep
   it concise, for example:
   > Please scan the QR code / sign in on the cloud desktop (if the window
   > isn't open in front of you, open Live Viewer here: `<viewerUrl>`). Reply
   > "done" / "继续" once signed in and I'll continue right away.
3. **Resume seamlessly on the user's next turn** (e.g., "done", "已登录", "继续"):
   - Call `clouddive_control(owner="agent")` to reclaim control.
   - Call `clouddive_overlay(type="clear")` to remove the handoff banner.
   - Inspect the updated page (e.g., `clouddive_browser(action="snapshot", scope="viewport")`)
     and finish the original task.

## 4. Fast Search, Minimal-Turn Browser Batching & Desktop Control

- **Web lookup first**: Call `clouddive_web_search` before opening Chrome for
  docs, commands, or quick facts.
- **Browser automation (`clouddive_browser`)**:
  - **Avoid redundant `snapshot` turns**: `open`, `new_tab`, `click`, `fill`,
    `type`, and `press` already return a compact page `excerpt` and interactive
    element `refs` (`elements`) by default (`include_context: true`). Act
    directly on those returned refs, and call `snapshot(scope="viewport")` (or
    `scope="subtree"` with `root`) only when you don't already have fresh refs.
  - **Merge actions with `batch`**: Combine deterministic multi-step flows
    (e.g., click login button -> wait for QR modal, or fill -> submit -> wait)
    into a single `action: "batch"` call (up to 40 steps, no nested `batch`).
  - For autocomplete/city/search inputs, use `type` with `clear: true` and
    `submit: true` so keyup events fire cleanly.
  - Use `action: "dialog"` for JS `alert`/`confirm`/`prompt`, and
    `action: "fetch"` for same-origin requests reusing active cookies.
  - Close unwanted tabs only via `clouddive_browser(action="close_tab")`.
    **Never** kill the Chrome process via `clouddive_exec`.
  - If a modal blocks a click (`errorCategory: "pointer_intercepted_modal"`),
    do not loop retries—hand off with `clouddive_handoff` (omitting `url` for
    active auth/QR modals) or dismiss the modal cleanly.
  - Respect human takeover (`HTTP 409` / exit `125`) immediately: pause and
    reply so the user can finish, then reclaim via
    `clouddive_control(owner="agent")` once they tell you to continue (do not
    silently block on `clouddive_wait_control` before replying).
- **Full desktop, files & packages**:
  - Use `clouddive_desktop` (`screenshot`, `click`, `type`, `hotkey`, `windows`,
    `focus`, `launch`) for non-browser Linux apps.
  - Use `clouddive_overlay` (`callout`, `box`, `arrow`, `cursor`, `clear`) to
    highlight steps for the user when helpful.
  - Use `clouddive_exec`, `clouddive_upload`, `clouddive_download`,
    `clouddive_install` (`apt:`/`pip:`/`npm:`), and `clouddive_packages` for
    sandboxed dev/test tasks.

## 5. Multi-Profile Isolation & Shutdown

- Keep the desktop running after interactive tasks—it auto-saves and shuts down
  after 30 minutes of idle time. Only call `clouddive_down` when the user asks
  or a purely headless batch job finishes (important on GitHub Codespaces to
  preserve free storage quota).
- Call `clouddive_save` before risky changes, and `clouddive_archives` to
  inspect encrypted snapshots.
- For isolated workspaces per project or agent, set `CLOUDDIVE_PROJECT` and
  `CLOUDDIVE_PROFILE` in the environment (default mode is `isolated`).
