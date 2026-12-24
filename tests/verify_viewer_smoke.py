#!/usr/bin/env python3
"""Build-time real-Chrome + Playwright anti-black-screen smoke gate for CloudDive.

Runs inside the built CloudDive Docker image via read-only mount during CI
`verify-image` (BEFORE pushing image tags) so zero test code is baked into
`/opt/clouddive/runtime`.

Verifies end-to-end:
  1. Temporary `Xtigervnc :97` (1920x1080x24) starts cleanly and paints a
     deterministic non-black solid color (`#3b82f6`, luma ~123).
  2. Real `/opt/clouddive/runtime/server.mjs` boots against `:97` and serves
     `/health`, `POST /viewer-ticket`, 302 `Set-Cookie` -> `/viewer/index.html`,
     all `/viewer/*.mjs` assets, `/viewer/events` SSE, and `/viewer/stream` WS.
  3. Real `google-chrome-stable` driven by Playwright visits `viewerUrl` in
     default mode AND `?mode=jpeg` compatibility mode:
       - 0 `pageerror` (catches TDZ ReferenceError, syntax/module bugs)
       - 0 serious `console.error`
       - 0 same-origin `/viewer/*` HTTP >= 400 responses
       - `window.__cdViewerBooted === true` and `window.__cdViewerFirstFrame === true`
       - `#videoCanvas` sampled pixels are genuinely non-black
         (`meanLuma > 20` and `nonBlackPct > 50%`)
       - `#cdBootGuard` visible error fallback is NOT triggered
  4. Live `POST /runtime/mode` hot-switch to `hybrid` (`embeddedChat: "hidden"`,
     `compactBar: true`) and back to `cloud` propagates over SSE with 0 errors
     and live `document.body.classList` synchronization.
"""

from __future__ import annotations

import json
import os
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

DISPLAY_NUM = ":97"
RFB_PORT = 5997
SERVER_HOST = "127.0.0.1"
SERVER_PORT = 18897
BASE_URL = f"http://{SERVER_HOST}:{SERVER_PORT}"
RUNTIME_SERVER = os.environ.get("CLOUDDIVE_SMOKE_SERVER", "/opt/clouddive/runtime/server.mjs")
FIRST_FRAME_TIMEOUT_MS = 12_000
SSE_SYNC_TIMEOUT_MS = 5_000

NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))

ENV_KEYS_TO_STRIP = (
    "CNB_VSCODE_PROXY_URI",
    "CODESPACES",
    "CODESPACE_NAME",
    "CNB_BUILD_ID",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
)

CANVAS_SAMPLE_JS = """
() => {
  const c = document.getElementById("videoCanvas");
  if (!c) return { ok: false, reason: "missing #videoCanvas" };
  const w = c.width || 0;
  const h = c.height || 0;
  if (w <= 0 || h <= 0) return { ok: false, reason: `empty canvas ${w}x${h}` };
  const ctx = c.getContext("2d");
  if (!ctx) return { ok: false, reason: "missing 2d context" };
  const data = ctx.getImageData(0, 0, w, h).data;
  const cols = 64;
  const rows = 36;
  let sumLuma = 0;
  let nonBlack = 0;
  let total = 0;
  for (let gy = 0; gy < rows; gy += 1) {
    const y = Math.min(h - 1, Math.floor(((gy + 0.5) * h) / rows));
    for (let gx = 0; gx < cols; gx += 1) {
      const x = Math.min(w - 1, Math.floor(((gx + 0.5) * w) / cols));
      const idx = (y * w + x) * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const a = data[idx + 3];
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      sumLuma += luma;
      if (a > 0 && luma > 10) nonBlack += 1;
      total += 1;
    }
  }
  const guard = document.getElementById("cdBootGuard");
  const guardVisible = Boolean(
    guard && !guard.hidden && window.getComputedStyle(guard).display !== "none"
  );
  return {
    ok: true,
    width: w,
    height: h,
    meanLuma: Number((sumLuma / total).toFixed(2)),
    nonBlackPct: Number(((nonBlack / total) * 100).toFixed(2)),
    booted: Boolean(window.__cdViewerBooted),
    firstFrame: Boolean(window.__cdViewerFirstFrame),
    guardVisible,
    modeText: (document.getElementById("modeBtn")?.textContent || "").trim(),
    bodyClasses: Array.from(document.body?.classList || []),
  };
}
"""


def http_json(
    method: str,
    url: str,
    *,
    headers: dict[str, str] | None = None,
    payload: dict[str, Any] | None = None,
    timeout: float = 5.0,
) -> tuple[int, dict[str, Any]]:
    req_headers = dict(headers or {})
    data: bytes | None = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        req_headers.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
    try:
        with NO_PROXY_OPENER.open(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return resp.status, json.loads(raw) if raw else {}
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        try:
            body = json.loads(raw) if raw else {}
        except Exception:
            body = {"raw": raw[:300]}
        return err.code, body


def terminate_process(proc: subprocess.Popen[Any] | None) -> None:
    if proc is None or proc.poll() is not None:
        return
    try:
        proc.terminate()
    except OSError:
        return
    deadline = time.monotonic() + 2.0
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            return
        time.sleep(0.05)
    try:
        proc.kill()
    except OSError:
        pass
    try:
        proc.wait(timeout=2.0)
    except Exception:
        pass


def tail_file(path: Path, max_bytes: int = 3000, redact_token: str = "") -> str:
    if not path.is_file():
        return ""
    try:
        raw = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""
    if redact_token:
        raw = raw.replace(redact_token, "[REDACTED]")
    return raw[-max_bytes:].strip()


def start_xtigervnc(log_path: Path) -> subprocess.Popen[Any]:
    x11_dir = Path("/tmp/.X11-unix")
    x11_dir.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(x11_dir, 0o1777)
    except OSError:
        pass
    for stale in (Path("/tmp/.X97-lock"), x11_dir / "X97"):
        try:
            stale.unlink(missing_ok=True)
        except OSError:
            pass

    log_fp = log_path.open("wb")
    try:
        proc = subprocess.Popen(
            [
                "Xtigervnc",
                DISPLAY_NUM,
                "-rfbport",
                str(RFB_PORT),
                "-localhost",
                "yes",
                "-SecurityTypes",
                "None",
                "-AlwaysShared",
                "-geometry",
                "1920x1080",
                "-depth",
                "24",
            ],
            stdin=subprocess.DEVNULL,
            stdout=log_fp,
            stderr=subprocess.STDOUT,
        )
    finally:
        log_fp.close()

    deadline = time.monotonic() + 10.0
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(
                f"Xtigervnc {DISPLAY_NUM} exited early (code={proc.returncode}):\n"
                f"{tail_file(log_path)}"
            )
        if (x11_dir / "X97").exists():
            dpy_ok = subprocess.run(
                ["xdpyinfo", "-display", DISPLAY_NUM],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=3,
            ).returncode == 0
            xrandr_ok = subprocess.run(
                ["xrandr", "-display", DISPLAY_NUM, "--query"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=3,
            ).returncode == 0
            if dpy_ok and xrandr_ok:
                return proc
        time.sleep(0.15)

    terminate_process(proc)
    raise RuntimeError(f"Timed out waiting for Xtigervnc {DISPLAY_NUM}:\n{tail_file(log_path)}")


def paint_non_black_root(tmp_dir: Path) -> str:
    xsetroot = shutil.which("xsetroot")
    if xsetroot:
        subprocess.run(
            [xsetroot, "-display", DISPLAY_NUM, "-solid", "#3b82f6"],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            timeout=5,
        )
        return "xsetroot(#3b82f6)"

    display_bin = shutil.which("display")
    if display_bin:
        from PIL import Image

        bg_path = tmp_dir / "smoke-bg.png"
        Image.new("RGB", (1920, 1080), (59, 130, 246)).save(bg_path)
        subprocess.run(
            [display_bin, "-display", DISPLAY_NUM, "-window", "root", str(bg_path)],
            check=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            timeout=5,
        )
        return "imagemagick-display(#3b82f6)"

    raise RuntimeError("Neither xsetroot nor ImageMagick display is available to paint non-black root")


def start_runtime_server(tmp_dir: Path, api_token: str, log_path: Path) -> subprocess.Popen[Any]:
    state_dir = tmp_dir / "state"
    run_dir = tmp_dir / "run"
    ws_dir = tmp_dir / "workspace"
    for d in (state_dir, run_dir, ws_dir):
        d.mkdir(parents=True, exist_ok=True)
    (state_dir / "ready").write_text("", encoding="utf-8")
    (state_dir / "saved-clean").write_text('{"savedAt":"smoke"}', encoding="utf-8")

    fake_session = tmp_dir / "fake-session.sh"
    fake_session.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    os.chmod(fake_session, 0o755)

    env = dict(os.environ)
    for k in ENV_KEYS_TO_STRIP:
        env.pop(k, None)
    env.update(
        {
            "DISPLAY": DISPLAY_NUM,
            "CLOUDDIVE_HOST": SERVER_HOST,
            "CLOUDDIVE_PORT": str(SERVER_PORT),
            "CLOUDDIVE_API_TOKEN": api_token,
            "CLOUDDIVE_EPHEMERAL": "1",
            "CLOUDDIVE_AUTO_STOP": "0",
            "CLOUDDIVE_IDLE_TIMEOUT_MS": "0",
            "CLOUDDIVE_AUDIO": "0",
            "CLOUDDIVE_RESOLUTION": "1920x1080",
            "CLOUDDIVE_STATE_DIR": str(state_dir),
            "CLOUDDIVE_RUN_DIR": str(run_dir),
            "CLOUDDIVE_CWD": str(ws_dir),
            "CLOUDDIVE_WORKSPACE": str(ws_dir),
            "CLOUDDIVE_SESSION_SCRIPT": str(fake_session),
        }
    )

    log_fp = log_path.open("wb")
    try:
        proc = subprocess.Popen(
            ["node", RUNTIME_SERVER],
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=log_fp,
            stderr=subprocess.STDOUT,
        )
    finally:
        log_fp.close()

    deadline = time.monotonic() + 10.0
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(
                f"server.mjs exited early (code={proc.returncode}):\n"
                f"{tail_file(log_path, redact_token=api_token)}"
            )
        try:
            status, _body = http_json("GET", f"{BASE_URL}/health", timeout=2.0)
            if status == 200:
                return proc
        except Exception:
            pass
        time.sleep(0.1)

    terminate_process(proc)
    raise RuntimeError(
        f"Timed out waiting for {BASE_URL}/health:\n{tail_file(log_path, redact_token=api_token)}"
    )


def verify_viewer_pass(
    page: Any,
    url: str,
    label: str,
    *,
    expect_cookie_redirect: bool = False,
) -> tuple[dict[str, Any], list[str], list[str], list[str]]:
    page_errors: list[str] = []
    console_errors: list[str] = []
    bad_viewer_responses: list[str] = []

    def on_page_error(exc: Any) -> None:
        page_errors.append(str(exc))

    def on_console(msg: Any) -> None:
        if msg.type == "error":
            console_errors.append(msg.text)

    def on_response(resp: Any) -> None:
        try:
            parsed = urllib.parse.urlparse(resp.url)
        except Exception:
            return
        if parsed.netloc == f"{SERVER_HOST}:{SERVER_PORT}" and parsed.path.startswith("/viewer/"):
            if resp.status >= 400:
                bad_viewer_responses.append(f"{resp.status} {parsed.path}")

    page.on("pageerror", on_page_error)
    page.on("console", on_console)
    page.on("response", on_response)

    resp = page.goto(url, wait_until="domcontentloaded", timeout=10_000)
    if resp is None or resp.status >= 400:
        raise AssertionError(
            f"[{label}] Navigation failed: status={getattr(resp, 'status', None)}, url={page.url}"
        )

    if expect_cookie_redirect:
        parsed_final = urllib.parse.urlparse(page.url)
        if parsed_final.path != "/viewer/index.html":
            raise AssertionError(f"[{label}] Expected redirect to /viewer/index.html, got {page.url}")
        if "ticket=" in parsed_final.query:
            raise AssertionError(f"[{label}] Ticket query param was not stripped after 302 cookie exchange")
        cookies = page.context.cookies(BASE_URL)
        if not any(c.get("name") == "clouddive_viewer" for c in cookies):
            raise AssertionError(f"[{label}] Missing clouddive_viewer cookie after ticket 302 exchange")

    try:
        page.wait_for_function(
            "() => window.__cdViewerBooted === true && window.__cdViewerFirstFrame === true",
            timeout=FIRST_FRAME_TIMEOUT_MS,
        )
    except Exception as err:
        diag = page.evaluate(CANVAS_SAMPLE_JS)
        raise AssertionError(
            f"[{label}] Timed out waiting for __cdViewerBooted && __cdViewerFirstFrame: {err}; "
            f"diag={diag}; page_errors={page_errors}; console_errors={console_errors}; "
            f"bad_viewer_responses={bad_viewer_responses}"
        ) from err

    # Brief settle so canvas 2D drawImage pixels are flushed and any delayed boot errors surface
    page.wait_for_timeout(150)
    sample = page.evaluate(CANVAS_SAMPLE_JS)

    if page_errors:
        raise AssertionError(f"[{label}] Uncaught pageerror(s): {page_errors}")
    if console_errors:
        raise AssertionError(f"[{label}] Browser console.error(s): {console_errors}")
    if bad_viewer_responses:
        raise AssertionError(f"[{label}] Same-origin /viewer/* HTTP >= 400: {bad_viewer_responses}")
    if not sample.get("ok"):
        raise AssertionError(f"[{label}] Canvas sampling failed: {sample}")
    if not sample.get("booted") or not sample.get("firstFrame"):
        raise AssertionError(f"[{label}] Viewer boot/frame flags not ready: {sample}")
    if sample.get("guardVisible"):
        raise AssertionError(f"[{label}] Boot guard fallback card unexpectedly visible: {sample}")
    if sample["meanLuma"] <= 20.0 or sample["nonBlackPct"] <= 50.0:
        raise AssertionError(
            f"[{label}] Canvas appears black/blank! "
            f"meanLuma={sample['meanLuma']} (expected >20), "
            f"nonBlackPct={sample['nonBlackPct']}% (expected >50%); sample={sample}"
        )

    return sample, page_errors, console_errors, bad_viewer_responses


def main() -> int:
    started_at = time.monotonic()
    tmp_dir = Path(tempfile.mkdtemp(prefix="cd-viewer-smoke-"))
    api_token = secrets.token_hex(24)
    xvnc_log = tmp_dir / "xtigervnc.log"
    server_log = tmp_dir / "server.log"

    xvnc_proc: subprocess.Popen[Any] | None = None
    server_proc: subprocess.Popen[Any] | None = None
    pw = None
    browser = None
    context = None

    try:
        from playwright.sync_api import sync_playwright

        xvnc_proc = start_xtigervnc(xvnc_log)
        paint_method = paint_non_black_root(tmp_dir)
        server_proc = start_runtime_server(tmp_dir, api_token, server_log)

        auth_headers = {"Authorization": f"Bearer {api_token}"}
        tk_status, tk_body = http_json(
            "POST",
            f"{BASE_URL}/viewer-ticket",
            headers=auth_headers,
            payload={},
        )
        if tk_status != 200 or not tk_body.get("ok") or not tk_body.get("viewerUrl"):
            raise RuntimeError(f"POST /viewer-ticket failed: status={tk_status}, body={tk_body}")
        viewer_url = str(tk_body["viewerUrl"])

        chrome_bin = shutil.which("google-chrome-stable") or "/usr/bin/google-chrome-stable"
        launch_kwargs: dict[str, Any] = {
            "headless": True,
            "args": [
                "--no-sandbox",
                "--disable-setuid-sandbox",
                "--disable-dev-shm-usage",
                "--disable-gpu-sandbox",
            ],
        }
        if os.path.isfile(chrome_bin) and os.access(chrome_bin, os.X_OK):
            launch_kwargs["executable_path"] = chrome_bin
        else:
            launch_kwargs["channel"] = "chrome"

        pw = sync_playwright().start()
        browser = pw.chromium.launch(**launch_kwargs)
        context = browser.new_context(viewport={"width": 1280, "height": 800})

        # Pass 1: Default auto mode via real 302 Set-Cookie -> /viewer/index.html flow
        page1 = context.new_page()
        default_sample, p1_errs, p1_console_errs, p1_bad_resps = verify_viewer_pass(
            page1,
            viewer_url,
            "default",
            expect_cookie_redirect=True,
        )

        # Hot-switch to hybrid mode via POST /runtime/mode and verify real-time SSE body class sync
        hyb_status, hyb_body = http_json(
            "POST",
            f"{BASE_URL}/runtime/mode",
            headers=auth_headers,
            payload={
                "hostMode": "hybrid",
                "embeddedChat": "hidden",
                "compactBar": True,
            },
        )
        if hyb_status != 200 or not hyb_body.get("ok"):
            raise AssertionError(f"POST /runtime/mode (hybrid) failed: status={hyb_status}, body={hyb_body}")

        page1.wait_for_function(
            """() => (
              document.body.classList.contains("cd-host-hybrid") &&
              document.body.classList.contains("cd-embedded-chat-hidden") &&
              document.body.classList.contains("cd-compact-bar")
            )""",
            timeout=SSE_SYNC_TIMEOUT_MS,
        )

        # Restore pure cloud mode and verify classes clear cleanly
        cld_status, cld_body = http_json(
            "POST",
            f"{BASE_URL}/runtime/mode",
            headers=auth_headers,
            payload={"hostMode": "cloud"},
        )
        if cld_status != 200 or not cld_body.get("ok"):
            raise AssertionError(f"POST /runtime/mode (cloud) failed: status={cld_status}, body={cld_body}")

        page1.wait_for_function(
            """() => (
              !document.body.classList.contains("cd-host-hybrid") &&
              !document.body.classList.contains("cd-embedded-chat-hidden") &&
              !document.body.classList.contains("cd-compact-bar")
            )""",
            timeout=SSE_SYNC_TIMEOUT_MS,
        )
        page1.wait_for_timeout(100)
        if p1_errs:
            raise AssertionError(f"[hybrid-switch] Uncaught pageerror(s): {p1_errs}")
        if p1_console_errs:
            raise AssertionError(f"[hybrid-switch] Browser console.error(s): {p1_console_errs}")
        if p1_bad_resps:
            raise AssertionError(f"[hybrid-switch] Same-origin /viewer/* HTTP >= 400: {p1_bad_resps}")
        guard_after_switch = page1.evaluate(
            """() => {
              const g = document.getElementById("cdBootGuard");
              return Boolean(g && !g.hidden && window.getComputedStyle(g).display !== "none");
            }"""
        )
        if guard_after_switch:
            raise AssertionError("[hybrid-switch] Boot guard unexpectedly visible after /runtime/mode switch")
        page1.close()

        # Pass 2: Explicit ?mode=jpeg compatibility mode (reuses authenticated clouddive_viewer cookie)
        page2 = context.new_page()
        jpeg_sample, _p2_errs, _p2_console_errs, _p2_bad_resps = verify_viewer_pass(
            page2,
            f"{BASE_URL}/viewer/index.html?mode=jpeg",
            "jpeg",
            expect_cookie_redirect=False,
        )
        page2.close()

        elapsed = time.monotonic() - started_at
        print(
            f"PASS verify_viewer_smoke.py ({elapsed:.2f}s | paint={paint_method} | "
            f"default: mode={default_sample['modeText']} luma={default_sample['meanLuma']} "
            f"nonBlack={default_sample['nonBlackPct']}% | "
            f"jpeg: mode={jpeg_sample['modeText']} luma={jpeg_sample['meanLuma']} "
            f"nonBlack={jpeg_sample['nonBlackPct']}% | hybrid+cloud SSE sync ok | 0 pageerror)"
        )
        return 0
    except Exception as exc:
        elapsed = time.monotonic() - started_at
        print(f"FAIL verify_viewer_smoke.py ({elapsed:.2f}s): {exc}", file=sys.stderr)
        s_tail = tail_file(server_log, redact_token=api_token)
        if s_tail:
            print("--- server.mjs log tail ---\n" + s_tail, file=sys.stderr)
        x_tail = tail_file(xvnc_log)
        if x_tail:
            print("--- Xtigervnc log tail ---\n" + x_tail, file=sys.stderr)
        return 1
    finally:
        if context is not None:
            try:
                context.close()
            except Exception:
                pass
        if browser is not None:
            try:
                browser.close()
            except Exception:
                pass
        if pw is not None:
            try:
                pw.stop()
            except Exception:
                pass
        terminate_process(server_proc)
        terminate_process(xvnc_proc)
        for stale in (Path("/tmp/.X97-lock"), Path("/tmp/.X11-unix/X97")):
            try:
                stale.unlink(missing_ok=True)
            except OSError:
                pass
        shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda *_args: sys.exit(143))
    raise SystemExit(main())
