#!/usr/bin/env python3
"""Unit & integration tests for CloudDive UDS JSON-RPC 2.0 automation daemon,
browser/desktop engines, and Chromium Allowlist persistence.
"""

import asyncio
import io
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import unittest

REPO_ROOT = Path(__file__).resolve().parent.parent
RUNTIME_DIR = REPO_ROOT / "runtime"
sys.path.insert(0, str(RUNTIME_DIR))

from automation import HandoffInterrupted
from automation.browser_engine import (
    BENIGN_INPUT_OVERLAY_PROBE_JS,
    BROWSER_FETCH_JS,
    BrowserEngine,
    EDITABLE_FOCUS_STATE_JS,
    ELEMENT_OVERLAY_PROBE_JS,
    POINTER_INTERCEPT_DIAG_JS,
    POINTER_POINT_DIAG_JS,
    SNAPSHOT_COLLECTOR_JS,
    WINDOW_METRICS_JS,
    _JS_URL_SCRUBBER_HELPERS,
    _compute_internal_page_key,
    _format_pointer_intercepted_message,
    _format_snapshot_lines,
    _is_page_crashed_error,
    _map_viewport_point_to_desktop,
    _map_viewport_rect_to_desktop,
    _normalize_url,
    _sanitize_value_urls,
    _score_tab_match,
    sanitize_urls_in_text,
)
from automation.daemon import AutomationDaemon, ReadOnlyControlClient
from automation.desktop_engine import (
    DesktopEngine,
    draw_coordinate_grid,
    normalize_chord,
    parse_wmctrl_lines,
    scrubbed_desktop_env,
)


async def uds_rpc(sock_path: Path, method: str, params: dict | None = None, req_id: int = 1) -> dict:
    reader, writer = await asyncio.open_unix_connection(str(sock_path))
    try:
        payload = {"jsonrpc": "2.0", "id": req_id, "method": method, "params": params or {}}
        writer.write((json.dumps(payload) + "\n").encode("utf-8"))
        await writer.drain()
        raw = await asyncio.wait_for(reader.readline(), timeout=5.0)
        return json.loads(raw.decode("utf-8"))
    finally:
        writer.close()
        await writer.wait_closed()


class _FakeBrowserEngine:
    connected = True

    def __init__(self):
        self.calls = []
        self.detached = False

    async def detach(self):
        self.detached = True
        return {"ok": True, "detached": True}

    async def dispatch(self, args, control_check=None, revision=None):
        if control_check is not None:
            try:
                await control_check(revision)
            except HandoffInterrupted as hi:
                return {"exitCode": 125, "handoff": True, "result": {"ok": False, "handoff": True, "error": str(hi)}}
        self.calls.append((args, revision))
        return {"exitCode": 0, "result": {"ok": True, "action": args.get("action"), "url": "https://example.test"}}


class _FakeDesktopEngine:
    display = ":99"

    async def dispatch(self, args, control_check=None, revision=None):
        if control_check is not None:
            try:
                await control_check(revision)
            except HandoffInterrupted as hi:
                return {"exitCode": 125, "handoff": True, "result": {"ok": False, "handoff": True, "error": str(hi)}}
        return {"exitCode": 0, "result": {"ok": True, "action": args.get("action"), "width": 1280, "height": 800}}

    async def capture_light_frame(self, width=640, height=400, quality=58):
        return {"ok": True, "width": width, "height": height, "bytes": 12, "base64": "RkFLRUpQRUc="}


class TestAutomationUdsAndEngines(unittest.TestCase):
    def test_browser_helpers_and_in_memory_ref_map_script(self):
        self.assertEqual(_normalize_url("example.com"), "https://example.com")
        self.assertEqual(_normalize_url("http://localhost:8080"), "http://localhost:8080")
        self.assertEqual(_normalize_url("about:blank"), "about:blank")
        with self.assertRaises(ValueError):
            _normalize_url("   ")

        # Verify collector JS uses window.__cdRefMap and does NOT mutate DOM with data-*-ref attributes
        self.assertIn("window.__cdRefMap", SNAPSHOT_COLLECTOR_JS)
        self.assertNotIn("setAttribute", SNAPSHOT_COLLECTOR_JS)

        # Syntax check SNAPSHOT_COLLECTOR_JS with Node.js
        proc = subprocess.run(
            ["node", "-e", f"const fn = {SNAPSHOT_COLLECTOR_JS}; if (typeof fn !== 'function') process.exit(1);"],
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, f"Collector JS invalid: {proc.stderr}")

        formatted = _format_snapshot_lines(
            {
                "elements": [
                    {"ref": 1, "tag": "input", "type": "text", "name": "Email", "rect": {"x": 100, "y": 50, "w": 200, "h": 30}},
                    {"ref": 2, "tag": "button", "name": "Login", "rect": {"x": 100, "y": 100, "w": 80, "h": 32}},
                ],
                "excerpt": "Welcome back",
            },
            "https://example.test/login",
            "Sign In",
        )
        self.assertIn("[1] <input", formatted)
        self.assertIn("[2] <button>Login</button>", formatted)
        self.assertIn("Welcome back", formatted)

    def test_desktop_helpers_wmctrl_chords_and_env_scrubbing(self):
        self.assertEqual(normalize_chord("ctrl+l"), "ctrl+l")
        self.assertEqual(normalize_chord("Enter"), "Return")
        self.assertEqual(normalize_chord("cmd+shift+t"), "super+shift+t")
        with self.assertRaises(ValueError):
            normalize_chord("ctrl+bad;cmd")

        sample_wm = (
            "0x00a00003  0 1234  0    0    1280 760  clouddive Google Chrome\n"
            "0x00c00007  0 2345  40   50   800  500  clouddive Terminal - /workspace\n"
        )
        wins = parse_wmctrl_lines(sample_wm, active_wid=0x00C00007)
        self.assertEqual(len(wins), 2)
        self.assertFalse(wins[0]["active"])
        self.assertTrue(wins[1]["active"])
        self.assertEqual(wins[1]["title"], "Terminal - /workspace")

        orig = os.environ.get("DASHSCOPE_API_KEY")
        os.environ["DASHSCOPE_API_KEY"] = "sk-must-be-scrubbed"
        try:
            env = scrubbed_desktop_env(":99", Path("/workspace"))
            self.assertNotIn("DASHSCOPE_API_KEY", env)
            self.assertEqual(env["DISPLAY"], ":99")
            self.assertEqual(env["GTK_IM_MODULE"], "fcitx")
        finally:
            if orig is None:
                os.environ.pop("DASHSCOPE_API_KEY", None)
            else:
                os.environ["DASHSCOPE_API_KEY"] = orig

        # Optional Pillow grid rendering check (when PIL is installed in test env)
        try:
            from PIL import Image
            raw = io.BytesIO()
            Image.new("RGB", (320, 240), (20, 30, 40)).save(raw, format="JPEG")
            gridded = draw_coordinate_grid(raw.getvalue(), step=100)
            self.assertTrue(gridded.startswith(b"\xff\xd8"))
            self.assertGreater(len(gridded), 200)
        except ImportError:
            pass

    def test_uds_jsonrpc_daemon_and_live_control_handoff_preemption(self):
        async def scenario():
            with tempfile.TemporaryDirectory(prefix="cd-uds-") as tmp:
                run_dir = Path(tmp)
                auto_sock = run_dir / "automation.sock"
                ctrl_sock = run_dir / "control-ro.sock"

                # Lightweight mock read-only control socket mimicking runtime/control-hub.mjs
                control_state = {"userControl": False, "revision": 0}

                async def handle_ctrl(reader, writer):
                    while not reader.at_eof():
                        line = await reader.readline()
                        if not line:
                            break
                        text = line.decode("utf-8").strip()
                        expected = None
                        if text.startswith("CHECK "):
                            tok = text[6:].strip()
                            if tok not in ("", "null"):
                                expected = int(tok)
                        allowed = (not control_state["userControl"]) and (
                            expected is None or expected == control_state["revision"]
                        )
                        resp = {
                            "allowed": allowed,
                            "userControl": control_state["userControl"],
                            "revision": control_state["revision"],
                            "error": None if allowed else "Human took control",
                        }
                        writer.write((json.dumps(resp) + "\n").encode("utf-8"))
                        await writer.drain()
                    writer.close()
                    await writer.wait_closed()

                ctrl_srv = await asyncio.start_unix_server(handle_ctrl, path=str(ctrl_sock))
                fake_browser = _FakeBrowserEngine()
                fake_desktop = _FakeDesktopEngine()
                daemon = AutomationDaemon(
                    auto_sock,
                    control_sock_path=ctrl_sock,
                    browser_engine=fake_browser,
                    desktop_engine=fake_desktop,
                )
                await daemon.start()
                try:
                    # 1. Ping
                    ping = await uds_rpc(auto_sock, "system.ping")
                    self.assertTrue(ping["result"]["ok"])
                    self.assertTrue(ping["result"]["chromeConnected"])

                    # 2. Browser & Desktop execute succeed under agent control
                    br = await uds_rpc(auto_sock, "browser.execute", {"revision": 0, "args": {"action": "open", "url": "https://example.test"}})
                    self.assertEqual(br["result"]["exitCode"], 0)
                    self.assertTrue(br["result"]["result"]["ok"])

                    dt = await uds_rpc(auto_sock, "desktop.execute", {"revision": 0, "args": {"action": "windows"}})
                    self.assertEqual(dt["result"]["exitCode"], 0)

                    lf = await uds_rpc(auto_sock, "desktop.light_frame", {"width": 640, "height": 400})
                    self.assertEqual(lf["result"]["width"], 640)
                    self.assertEqual(lf["result"]["base64"], "RkFLRUpQRUc=")

                    # 3. Human takeover -> UDS daemon MUST preempt with exitCode=125 & handoff=True!
                    control_state["userControl"] = True
                    control_state["revision"] = 1
                    blocked_dt = await uds_rpc(auto_sock, "desktop.execute", {"revision": 1, "args": {"action": "screenshot"}})
                    self.assertEqual(blocked_dt["result"]["exitCode"], 125)
                    self.assertTrue(blocked_dt["result"]["handoff"])

                    blocked_br = await uds_rpc(auto_sock, "browser.execute", {"revision": 1, "args": {"action": "snapshot"}})
                    self.assertEqual(blocked_br["result"]["exitCode"], 125)
                    self.assertTrue(blocked_br["result"]["handoff"])

                    # 3b. Viewer human-initiated new_tab/open succeeds under userControl, while non-navigation actions stay blocked
                    user_open = await uds_rpc(
                        auto_sock,
                        "browser.execute",
                        {"revision": None, "userInitiated": True, "args": {"action": "new_tab", "url": "https://example.test"}},
                    )
                    self.assertEqual(user_open["result"]["exitCode"], 0)
                    self.assertTrue(user_open["result"]["result"]["ok"])

                    blocked_user_snap = await uds_rpc(
                        auto_sock,
                        "browser.execute",
                        {"revision": 1, "userInitiated": True, "args": {"action": "snapshot"}},
                    )
                    self.assertEqual(blocked_user_snap["result"]["exitCode"], 125)
                    self.assertTrue(blocked_user_snap["result"]["handoff"])

                    # 4. Return to agent at rev=1 -> stale rev=0 still rejected, rev=1 allowed
                    control_state["userControl"] = False
                    stale = await uds_rpc(auto_sock, "desktop.execute", {"revision": 0, "args": {"action": "windows"}})
                    self.assertEqual(stale["result"]["exitCode"], 125)
                    fresh = await uds_rpc(auto_sock, "desktop.execute", {"revision": 1, "args": {"action": "windows"}})
                    self.assertEqual(fresh["result"]["exitCode"], 0)

                    # 5. browser.detach + unknown method error code
                    det = await uds_rpc(auto_sock, "browser.detach")
                    self.assertTrue(det["result"]["detached"])
                    self.assertTrue(fake_browser.detached)

                    unk = await uds_rpc(auto_sock, "no.such.method")
                    self.assertEqual(unk["error"]["code"], -32601)
                finally:
                    await daemon.stop()
                    ctrl_srv.close()
                    await ctrl_srv.wait_closed()

        asyncio.run(scenario())

    def test_system_set_resolution_updates_engines_and_resizes_chrome_window(self):
        async def scenario():
            cdp_calls = []
            detached_flag = {"detached": False}

            class _FakeCdpSession:
                async def send(self, method, params=None):
                    cdp_calls.append((method, params))
                    if method == "Browser.getWindowForTarget":
                        return {"windowId": 42, "bounds": {"windowState": "maximized", "width": 1280, "height": 800}}
                    return {}

                async def detach(self):
                    detached_flag["detached"] = True

            class _FakePage:
                url = "https://example.test/session"
                closed = False

                def is_closed(self):
                    return self.closed

            page = _FakePage()

            class _FakeContext:
                pages = [page]

                async def new_cdp_session(self, target_page):
                    self.last_target = target_page
                    return _FakeCdpSession()

            class _FakeBrowser:
                def is_connected(self):
                    return True

            with tempfile.TemporaryDirectory(prefix="cd-res-uds-") as tmp:
                run_dir = Path(tmp)
                auto_sock = run_dir / "automation.sock"
                browser = BrowserEngine(run_dir=run_dir, width=1280, height=800)
                browser._browser = _FakeBrowser()
                browser._context = _FakeContext()
                browser._active_page = page
                desktop = DesktopEngine(display=":99", width=1280, height=800, run_dir=run_dir)
                daemon = AutomationDaemon(auto_sock, browser_engine=browser, desktop_engine=desktop)
                await daemon.start()
                try:
                    resp = await uds_rpc(auto_sock, "system.set_resolution", {"width": 1920, "height": 1200})
                    self.assertTrue(resp["result"]["ok"], resp)
                    self.assertEqual(resp["result"]["width"], 1920)
                    self.assertEqual(resp["result"]["height"], 1200)
                    self.assertEqual((desktop.width, desktop.height), (1920, 1200))
                    self.assertEqual((browser.width, browser.height), (1920, 1200))
                    self.assertFalse(page.is_closed())
                    self.assertTrue(detached_flag["detached"])
                    self.assertEqual(cdp_calls[0][0], "Browser.getWindowForTarget")
                    self.assertEqual(
                        cdp_calls[1],
                        ("Browser.setWindowBounds", {"windowId": 42, "bounds": {"windowState": "normal"}}),
                    )
                    self.assertEqual(
                        cdp_calls[2],
                        ("Browser.setWindowBounds", {"windowId": 42, "bounds": {"left": 0, "top": 0, "width": 1920, "height": 1200}}),
                    )

                    # Invalid odd resolution rejected cleanly
                    bad = await uds_rpc(auto_sock, "system.set_resolution", {"width": 1921, "height": 1080})
                    self.assertIn("error", bad)
                    self.assertEqual((desktop.width, desktop.height), (1920, 1200))
                finally:
                    await daemon.stop()

        asyncio.run(scenario())

    def test_desktop_chinese_clipboard_no_pipe_deadlock(self):
        async def scenario():
            with tempfile.TemporaryDirectory(prefix="cd-xclip-") as tmp:
                ws = Path(tmp) / "ws"
                bin_dir = ws / ".clouddive" / "local" / "bin"
                bin_dir.mkdir(parents=True)
                clip_out = Path(tmp) / "clipboard.txt"
                xdo_log = Path(tmp) / "xdotool.log"
                win_class_file = Path(tmp) / "winclass.txt"
                win_class_file.write_text("Google-chrome", encoding="utf-8")

                # Simulate X11 xclip daemon: reads stdin, forks a sleeping child that keeps stdout/stderr open, exits 0.
                fake_xclip = bin_dir / "xclip"
                fake_xclip.write_text(
                    "#!/bin/sh\n"
                    f"cat > '{clip_out}'\n"
                    "(sleep 3) &\n"
                    "exit 0\n",
                    encoding="utf-8",
                )
                fake_xclip.chmod(0o755)

                fake_xdotool = bin_dir / "xdotool"
                fake_xdotool.write_text(
                    "#!/bin/sh\n"
                    f"printf '%s\\n' \"$*\" >> '{xdo_log}'\n"
                    "case \"$*\" in\n"
                    f"  *getwindowclassname*) cat '{win_class_file}' ;;\n"
                    "esac\n",
                    encoding="utf-8",
                )
                fake_xdotool.chmod(0o755)

                engine = DesktopEngine(display=":99", workspace=ws)
                import time as _time
                # Make sure xsel is not preferred over our fake xclip in this isolated PATH test
                orig_path = os.environ.get("PATH")
                os.environ["PATH"] = f"{bin_dir}:/usr/bin:/bin"
                try:
                    t0 = _time.monotonic()
                    res = await engine.dispatch({"action": "type", "content": "你好，CloudDive 中文测试！"})
                    elapsed = _time.monotonic() - t0
                    self.assertEqual(res["exitCode"], 0, res)
                    self.assertTrue(res["result"]["ok"])
                    self.assertLess(elapsed, 1.0, f"xclip clipboard write stalled ({elapsed:.2f}s)")
                    self.assertEqual(clip_out.read_text(encoding="utf-8"), "你好，CloudDive 中文测试！")
                    self.assertIn("key --clearmodifiers ctrl+v", xdo_log.read_text(encoding="utf-8"))

                    # Terminal window must receive ctrl+shift+v
                    xdo_log.write_text("", encoding="utf-8")
                    win_class_file.write_text("Xfce4-terminal", encoding="utf-8")
                    res2 = await engine.dispatch({"action": "type", "text": "终端中文输入"})
                    self.assertEqual(res2["exitCode"], 0, res2)
                    self.assertEqual(clip_out.read_text(encoding="utf-8"), "终端中文输入")
                    self.assertIn("key --clearmodifiers ctrl+shift+v", xdo_log.read_text(encoding="utf-8"))
                finally:
                    if orig_path is None:
                        os.environ.pop("PATH", None)
                    else:
                        os.environ["PATH"] = orig_path

        asyncio.run(scenario())

    def test_browser_resolve_fast_timeout_and_type_fill_param_tolerance(self):
        async def scenario():
            recorded_timeouts = []
            typed_events = []

            class _FakeElement:
                def __init__(self, label):
                    self.label = label
                    self.disposed = False

                async def evaluate(self, _expr):
                    return True

                async def scroll_into_view_if_needed(self, timeout=5000):
                    return None

                async def fill(self, value, timeout=10000):
                    typed_events.append(("fill", self.label, value))

                async def focus(self):
                    typed_events.append(("focus", self.label))

                async def click(self, **kwargs):
                    typed_events.append(("click", self.label))

                async def dispose(self):
                    self.disposed = True

            class _FakeHandle:
                def __init__(self, elem):
                    self._elem = elem

                def as_element(self):
                    return self._elem

                async def dispose(self):
                    return None

            class _FakeLocator:
                def __init__(self, kind, target, should_timeout=False):
                    self.kind = kind
                    self.target = target
                    self.should_timeout = should_timeout

                @property
                def first(self):
                    return self

                async def wait_for(self, state="attached", timeout=0):
                    recorded_timeouts.append((self.kind, self.target, state, timeout))
                    if self.should_timeout:
                        raise RuntimeError(f"Locator.wait_for: Timeout {timeout}ms exceeded.")

                async def element_handle(self):
                    return _FakeElement(f"{self.kind}:{self.target}")

            class _FakeKeyboard:
                async def press(self, key):
                    typed_events.append(("press", key))

                async def type(self, value, delay=15):
                    typed_events.append(("type_focused", value))

            class _FakePage:
                url = "https://example.test/app"
                keyboard = _FakeKeyboard()

                def is_closed(self):
                    return False

                async def title(self):
                    return "Example App"

                async def evaluate(self, script, arg=None):
                    if script == SNAPSHOT_COLLECTOR_JS:
                        return {"elements": [{"ref": i} for i in range(1, 4)]}

                async def evaluate_handle(self, _expr, ref):
                    return _FakeHandle(_FakeElement(f"ref:{ref[0]}"))

                def locator(self, sel):
                    return _FakeLocator("selector", sel, should_timeout=("missing" in sel))

                def get_by_text(self, txt, exact=False):
                    return _FakeLocator("text", txt, should_timeout=("不存在" in txt))

            page = _FakePage()
            engine = BrowserEngine()

            class _FakeContext:
                pages = [page]

            class _FakeBrowser:
                def is_connected(self):
                    return True

            engine._browser = _FakeBrowser()
            engine._context = _FakeContext()
            engine._active_page = page

            # 1. Default selector timeout is 3500ms and includes snapshot guidance
            res_sel = await engine.dispatch({"action": "click", "selector": "#missing-btn"})
            self.assertEqual(res_sel["exitCode"], 1)
            self.assertEqual(recorded_timeouts[-1], ("selector", "#missing-btn", "attached", 3500))
            self.assertIn("Timeout 3500ms exceeded", res_sel["result"]["error"])
            self.assertIn("browser(action='snapshot')", res_sel["result"]["error"])

            # 2. Explicit timeout_ms overrides default for text locator
            res_txt = await engine.dispatch({"action": "click", "text": "不存在的按钮", "timeout_ms": 1200})
            self.assertEqual(res_txt["exitCode"], 1)
            self.assertEqual(recorded_timeouts[-1], ("text", "不存在的按钮", "visible", 1200))
            self.assertIn("Timeout 1200ms exceeded", res_txt["result"]["error"])
            self.assertIn("browser(action='snapshot')", res_txt["result"]["error"])

            # 3. type & fill accept value, content, and text (both targeted and focused)
            await engine._collect_page_snapshot(page)
            for args, expected in [
                ({"action": "type", "ref": 2, "text": "中文关键词"}, ("fill", "ref:2", "中文关键词")),
                ({"action": "type", "selector": "#kw", "content": "内容字段"}, ("fill", "selector:#kw", "内容字段")),
                ({"action": "fill", "ref": 3, "text": "填充文本"}, ("fill", "ref:3", "填充文本")),
                ({"action": "type", "text": "焦点文本"}, ("type_focused", "焦点文本")),
                ({"action": "fill", "content": "焦点内容"}, ("type_focused", "焦点内容")),
            ]:
                out = await engine.dispatch(args)
                self.assertEqual(out["exitCode"], 0, out)
                self.assertEqual(typed_events[-1], expected)

            typed_events.clear()
            stale = await engine.dispatch({"action": "press", "ref": 62, "key": "Enter"})
            self.assertFalse(stale["result"]["ok"])
            self.assertIn("ref #62 not found on current page", stale["result"]["error"])
            self.assertEqual(typed_events, [])
            targeted = await engine.dispatch({"action": "press", "ref": 2, "key": "Enter"})
            self.assertTrue(targeted["result"]["ok"])
            self.assertEqual(typed_events, [("focus", "ref:2"), ("press", "Enter")])

            # 4. Missing all of value/content/text still raises clear error
            err_out = await engine.dispatch({"action": "type", "ref": 2})
            self.assertEqual(err_out["exitCode"], 1)
            self.assertIn("type requires a 'value' string.", err_out["result"]["error"])

        asyncio.run(scenario())

    def test_observe_current_multi_window_preserves_active_tab_and_respects_focus(self):
        async def scenario():
            class _MultiTabPage:
                def __init__(self, url: str, title: str, *, visible: bool = False, focused: bool = False):
                    self.url = url
                    self._title = title
                    self.visible = visible
                    self.focused = focused
                    self.front_calls = 0

                def is_closed(self):
                    return False

                async def title(self):
                    return self._title

                async def bring_to_front(self):
                    self.front_calls += 1

                async def evaluate(self, script, *args):
                    if "visibilityState" in str(script):
                        return {"visible": self.visible, "focused": self.visible and self.focused}
                    return {
                        "epoch": 1,
                        "viewport": {"width": 1280, "height": 800},
                        "scroll": {"x": 0, "y": 0},
                        "elements": [],
                        "excerpt": self._title,
                    }

            tab_hidden = _MultiTabPage("https://partner.example.com/", "Partner Portal", visible=False, focused=False)
            tab_feishu = _MultiTabPage(
                "https://demo.feishu.cn/next/messenger/",
                "Messenger - Feishu",
                visible=True,
                focused=False,
            )
            tab_douyin = _MultiTabPage(
                "https://www.douyin.com/",
                "抖音-记录美好生活",
                visible=True,
                focused=False,
            )

            engine = BrowserEngine()

            class _FakeContext:
                pages = [tab_hidden, tab_feishu, tab_douyin]

            class _FakeBrowser:
                def is_connected(self):
                    return True

            engine._browser = _FakeBrowser()
            engine._context = _FakeContext()
            engine._active_page = tab_feishu

            x11_title = {"value": ""}

            async def _fake_x11_title():
                return x11_title["value"]

            engine._get_x11_active_window_title = _fake_x11_title  # type: ignore[method-assign]

            # 1. Multi-window dual-visible with no document.hasFocus():
            #    MUST keep self._active_page (tab_feishu), NOT be hijacked by higher-index tab_douyin!
            picked = await engine._get_active_page(observe_current=True)
            self.assertIs(picked, tab_feishu)
            snap = await engine.dispatch({"action": "snapshot", "observe_current": True})
            self.assertEqual(snap["exitCode"], 0)
            self.assertEqual(snap["result"]["url"], "https://demo.feishu.cn/next/messenger/")
            self.assertEqual(snap["result"]["activeIndex"], 1)

            # 2. If self._active_page itself holds focus, prioritize self._active_page even if another tab also claims focus.
            tab_feishu.focused = True
            tab_douyin.focused = True
            picked_self_focus = await engine._get_active_page(observe_current=True)
            self.assertIs(picked_self_focus, tab_feishu)

            # 3. If self._active_page is NOT focused and another tab explicitly has hasFocus() === true, switch to it.
            tab_feishu.focused = False
            tab_douyin.focused = True
            picked_other_focus = await engine._get_active_page(observe_current=True)
            self.assertIs(picked_other_focus, tab_douyin)

            # 4. When self._active_page is hidden and multiple windows have visible tabs (no focus),
            #    prefer the tab matching the active X11 window title; fallback to visible page if unmatched.
            tab_douyin.focused = False
            engine._active_page = tab_hidden
            x11_title["value"] = "Messenger - Feishu - Google Chrome"
            picked_x11 = await engine._get_active_page(observe_current=True)
            self.assertIs(picked_x11, tab_feishu)

            engine._active_page = tab_hidden
            x11_title["value"] = "Terminal - /workspace"
            picked_fallback = await engine._get_active_page(observe_current=True)
            self.assertIs(picked_fallback, tab_douyin)

        asyncio.run(scenario())

    def test_switch_tab_weighted_semantic_and_alias_matching(self):
        async def scenario():
            class _TabPage:
                def __init__(self, url: str, title: str):
                    self.url = url
                    self._title = title
                    self.front_calls = 0

                def is_closed(self):
                    return False

                async def title(self):
                    return self._title

                async def bring_to_front(self):
                    self.front_calls += 1

            tabs = [
                _TabPage("https://partner.example.com/", "示例伙伴 — 飞书服务商"),
                _TabPage("https://www.feishu.cn/", "飞书官网 - 先进企业协作与管理平台"),
                _TabPage("https://www.douyin.com/", "抖音-记录美好生活"),
                _TabPage("https://www.bilibili.com/video/BV1demo/", "示例视频_哔哩哔哩_bilibili"),
                _TabPage("https://filehelper.weixin.qq.com/", "微信文件传输助手"),
                _TabPage("https://demo.feishu.cn/next/messenger/", "Messenger - Feishu"),
                _TabPage("https://www.xiaohongshu.com/explore", "发现 - 小红书"),
                _TabPage("https://www.taobao.com/", "淘宝网"),
                _TabPage("https://www.baidu.com/s?wd=demo", "demo_百度搜索"),
                _TabPage("https://skylark.example.com/", "Clark Engineering Blog"),
            ]

            # Verify strict score ordering: in-app chat > official homepage > third-party title mention > unrelated
            score_chat = _score_tab_match("飞书", tabs[5].url, tabs[5]._title)
            score_home = _score_tab_match("飞书", tabs[1].url, tabs[1]._title)
            score_third_party = _score_tab_match("飞书", tabs[0].url, tabs[0]._title)
            score_false_lark = _score_tab_match("飞书", tabs[9].url, tabs[9]._title)
            self.assertGreater(score_chat, score_home)
            self.assertGreater(score_home, score_third_party)
            self.assertGreater(score_third_party, 0)
            self.assertEqual(score_false_lark, 0)

            engine = BrowserEngine()

            class _FakeContext:
                pages = tabs

            class _FakeBrowser:
                def is_connected(self):
                    return True

            engine._browser = _FakeBrowser()
            engine._context = _FakeContext()
            engine._active_page = tabs[2]

            for query, expected_idx in [
                ("飞书", 5),
                ("feishu", 5),
                ("抖音", 2),
                ("douyin", 2),
                ("B站", 3),
                ("哔哩哔哩", 3),
                ("微信", 4),
                ("wechat", 4),
                ("小红书", 6),
                ("淘宝", 7),
                ("百度", 8),
                ("partner.example.com", 0),
            ]:
                out = await engine.dispatch({"action": "switch_tab", "text": query})
                self.assertEqual(out["exitCode"], 0, (query, out))
                self.assertEqual(out["result"]["index"], expected_idx, (query, out["result"]))
                self.assertIs(engine._active_page, tabs[expected_idx])

            # Non-matching query still returns a clean error
            miss = await engine.dispatch({"action": "switch_tab", "text": "不存在的标签页"})
            self.assertEqual(miss["exitCode"], 1)
            self.assertIn("No open tab matched", miss["result"]["error"])

        asyncio.run(scenario())

    def test_browser_overlay_coordinate_mapping_and_graceful_fallback(self):
        # 1. Syntax-check injected probe scripts with Node.js
        for name, script in [("ELEMENT_OVERLAY_PROBE_JS", ELEMENT_OVERLAY_PROBE_JS), ("WINDOW_METRICS_JS", WINDOW_METRICS_JS)]:
            proc = subprocess.run(
                ["node", "-e", f"const fn = {script}; if (typeof fn !== 'function') process.exit(1);"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(proc.returncode, 0, f"{name} invalid: {proc.stderr}")

        # 2. Maximized Chrome on 1280x800 with 87px top bar (tab + omnibox) and 36px bottom taskbar
        win_max = {
            "screenX": 0,
            "screenY": 0,
            "outerWidth": 1280,
            "outerHeight": 764,
            "innerWidth": 1280,
            "innerHeight": 677,
            "devicePixelRatio": 1,
        }
        mapped = _map_viewport_rect_to_desktop({"x": 100, "y": 200, "width": 80, "height": 40}, win_max)
        self.assertEqual(mapped, {"x": 140, "y": 307, "box": {"x": 100, "y": 287, "width": 80, "height": 40}})
        self.assertEqual(_map_viewport_point_to_desktop(100, 200, win_max), {"x": 100, "y": 287})

        # 3. Floating window with non-zero screenX/screenY and 4px total horizontal border
        win_float = {
            "screenX": 120,
            "screenY": 60,
            "outerWidth": 804,
            "outerHeight": 600,
            "innerWidth": 800,
            "innerHeight": 510,
            "devicePixelRatio": 1,
        }
        # origin_x = 120 + 2 = 122, origin_y = 60 + 90 = 150
        mapped_f = _map_viewport_rect_to_desktop({"x": 50, "y": 40, "width": 100, "height": 30}, win_float)
        self.assertEqual(mapped_f, {"x": 222, "y": 205, "box": {"x": 172, "y": 190, "width": 100, "height": 30}})

        # 4. Page zoom 125% (dpr=1.25): innerWidth/Height shrink in CSS px while outer stays DIPs
        win_zoom = {
            "screenX": 0,
            "screenY": 0,
            "outerWidth": 1280,
            "outerHeight": 764,
            "innerWidth": 1024,
            "innerHeight": 541.6,
            "devicePixelRatio": 1.25,
        }
        mapped_z = _map_viewport_rect_to_desktop({"x": 80, "y": 100, "width": 80, "height": 32}, win_zoom)
        self.assertEqual(mapped_z, {"x": 150, "y": 232, "box": {"x": 100, "y": 212, "width": 100, "height": 40}})

        # 5. Partially off-screen right/bottom gets clipped to 1280x800; oversized container omits box but keeps center
        win_edge = {
            "screenX": 1000,
            "screenY": 500,
            "outerWidth": 500,
            "outerHeight": 450,
            "innerWidth": 500,
            "innerHeight": 360,
            "devicePixelRatio": 1,
        }
        clipped = _map_viewport_rect_to_desktop(
            {"x": 240, "y": 190, "width": 100, "height": 60},
            win_edge,
            desktop_width=1280,
            desktop_height=800,
        )
        # origin=(1000, 590) -> raw desktop rect [1240..1340] x [780..840] -> clipped [1240..1280] x [780..800]
        self.assertEqual(clipped, {"x": 1260, "y": 790, "box": {"x": 1240, "y": 780, "width": 40, "height": 20}})

        huge = _map_viewport_rect_to_desktop(
            {"x": 0, "y": 0, "width": 1200, "height": 650},
            win_max,
            desktop_width=1280,
            desktop_height=800,
        )
        self.assertEqual(huge, {"x": 600, "y": 412})

        # 5b. Default 1920x1080 clipping & proportional oversized threshold (1500x810)
        win_edge_1080 = {
            "screenX": 1600,
            "screenY": 800,
            "outerWidth": 500,
            "outerHeight": 450,
            "innerWidth": 500,
            "innerHeight": 360,
            "devicePixelRatio": 1,
        }
        clipped_1080 = _map_viewport_rect_to_desktop({"x": 280, "y": 170, "width": 100, "height": 60}, win_edge_1080)
        # origin=(1600, 890) -> raw desktop rect [1880..1980] x [1060..1120] -> clipped [1880..1920] x [1060..1080]
        self.assertEqual(clipped_1080, {"x": 1900, "y": 1070, "box": {"x": 1880, "y": 1060, "width": 40, "height": 20}})
        self.assertEqual((BrowserEngine().width, BrowserEngine().height), (1920, 1080))
        self.assertEqual((DesktopEngine().width, DesktopEngine().height), (1920, 1080))

        # 6. Invalid / off-screen / ambiguous DevTools / bool / NaN metrics gracefully return None
        self.assertIsNone(_map_viewport_rect_to_desktop({"x": -200, "y": 10, "width": 50, "height": 20}, win_max))
        self.assertIsNone(_map_viewport_rect_to_desktop({"x": 10, "y": 10, "width": 0, "height": 20}, win_max))
        self.assertIsNone(_map_viewport_rect_to_desktop({"x": True, "y": 10, "width": 20, "height": 20}, win_max))
        self.assertIsNone(_map_viewport_rect_to_desktop({"x": float("nan"), "y": 10, "width": 20, "height": 20}, win_max))
        self.assertIsNone(_map_viewport_rect_to_desktop({"x": 10, "y": 10, "width": 20, "height": 20}, {**win_max, "innerHeight": 300}))
        self.assertIsNone(_map_viewport_rect_to_desktop({"x": 10, "y": 10, "width": 20, "height": 20}, {**win_max, "innerWidth": 900}))
        self.assertIsNone(_map_viewport_rect_to_desktop({"x": 10, "y": 10, "width": 20, "height": 20}, {**win_max, "outerHeight": 500}))
        self.assertIsNone(_map_viewport_rect_to_desktop({"x": 10, "y": 10, "width": 20, "height": 20}, {**win_max, "devicePixelRatio": 10}))
        self.assertIsNone(_map_viewport_point_to_desktop(-1, 50, win_max))

        # 7. BrowserEngine.dispatch attaches _overlay on success (keeping result clean) and never fails when probe errors/times out
        async def scenario():
            probe_mode = {"mode": "ok"}

            class _OverlayElem:
                async def evaluate(self, expr, *extra):
                    if "isConnected" in str(expr):
                        return True
                    if "scrollBy" in str(expr):
                        return None
                    if probe_mode["mode"] == "error":
                        raise RuntimeError("cross-origin frame")
                    if probe_mode["mode"] == "timeout":
                        await asyncio.sleep(1.2)
                    if probe_mode["mode"] == "bad":
                        return "unexpected"
                    return {"rect": {"x": 200, "y": 100, "width": 60, "height": 30}, "window": win_max}

                async def scroll_into_view_if_needed(self, timeout=5000):
                    return None

                async def click(self, **kwargs):
                    return None

                async def hover(self, **kwargs):
                    return None

                async def fill(self, value, timeout=10000):
                    return None

                async def select_option(self, vals, timeout=10000):
                    return list(vals)

                async def dispose(self):
                    return None

            class _Handle:
                def as_element(self):
                    return _OverlayElem()

                async def dispose(self):
                    return None

            class _Mouse:
                async def click(self, x, y, button="left"):
                    return None

                async def move(self, x, y):
                    return None

            class _Page:
                url = "https://example.test/form"
                mouse = _Mouse()

                def is_closed(self):
                    return False

                async def title(self):
                    return "Form"

                async def evaluate_handle(self, _expr, _ref):
                    return _Handle()

                async def evaluate(self, _expr, arg=None):
                    if _expr == SNAPSHOT_COLLECTOR_JS:
                        return {"elements": [{"ref": i} for i in range(1, 6)]}
                    if probe_mode["mode"] == "error":
                        raise RuntimeError("eval failed")
                    return win_max

            page = _Page()
            engine = BrowserEngine()

            class _Ctx:
                pages = [page]

            class _Br:
                def is_connected(self):
                    return True

            engine._browser = _Br()
            engine._context = _Ctx()
            engine._active_page = page

            await engine._collect_page_snapshot(page)
            expected_ov = {"x": 230, "y": 202, "box": {"x": 200, "y": 187, "width": 60, "height": 30}}
            for args in [
                {"action": "click", "ref": 1},
                {"action": "fill", "ref": 2, "value": "secret"},
                {"action": "hover", "ref": 3},
                {"action": "select", "ref": 4, "value": "a"},
                {"action": "scroll", "ref": 5, "direction": "down"},
            ]:
                out = await engine.dispatch(args)
                self.assertEqual(out["exitCode"], 0, out)
                self.assertNotIn("_overlay", out["result"])
                self.assertEqual(out.get("_overlay"), expected_ov, (args, out))

            # Coordinate click uses WINDOW_METRICS_JS to include the 87px top chrome offset
            coord_out = await engine.dispatch({"action": "click", "x": 300, "y": 150})
            self.assertEqual(coord_out["exitCode"], 0)
            self.assertEqual(coord_out.get("_overlay"), {"x": 300, "y": 237})

            # Probe error / bad return / timeout degrade to omitting _overlay without failing the click
            for bad_mode in ("error", "bad", "timeout"):
                probe_mode["mode"] = bad_mode
                out = await engine.dispatch({"action": "click", "ref": 1})
                self.assertEqual(out["exitCode"], 0, (bad_mode, out))
                self.assertTrue(out["result"]["ok"])
                self.assertNotIn("_overlay", out)

        asyncio.run(scenario())

    def test_dynamic_resolution_mapping_light_frame_and_daemon_rpc(self):
        from automation.browser_engine import (
            BrowserEngine,
            _map_viewport_point_to_desktop,
            _map_viewport_rect_to_desktop,
        )
        from automation.desktop_engine import DesktopEngine

        win_1920 = {
            "screenX": 0,
            "screenY": 0,
            "outerWidth": 1920,
            "outerHeight": 1164,
            "innerWidth": 1920,
            "innerHeight": 1077,
            "devicePixelRatio": 1,
        }
        mapped = _map_viewport_rect_to_desktop(
            {"x": 1600, "y": 900, "width": 120, "height": 50},
            win_1920,
            desktop_width=1920,
            desktop_height=1200,
        )
        self.assertEqual(mapped, {"x": 1660, "y": 1012, "box": {"x": 1600, "y": 987, "width": 120, "height": 50}})
        # At 1920x1200, a 1400x800 box is within proportional threshold (1500x900)
        wide = _map_viewport_rect_to_desktop(
            {"x": 10, "y": 10, "width": 1400, "height": 800},
            win_1920,
            desktop_width=1920,
            desktop_height=1200,
        )
        self.assertIn("box", wide)
        pt = _map_viewport_point_to_desktop(1900, 1070, win_1920, desktop_width=1920, desktop_height=1200)
        self.assertEqual(pt, {"x": 1900, "y": 1157})

        # DesktopEngine proportional light frame & dynamic clamp
        de = DesktopEngine(display=":99", width=1920, height=1080)
        self.assertEqual(de._light_frame_size(640), (640, 360))
        self.assertEqual(de._clamp_xy(2500, 1500), (1919, 1079))

        # AutomationDaemon system.ping & system.set_resolution update both engines
        async def run_rpc():
            be = BrowserEngine(display=":99", width=1920, height=1200)
            de2 = DesktopEngine(display=":99", width=1920, height=1200)
            daemon = AutomationDaemon(Path(tempfile.gettempdir()) / "unused-cd-res.sock", browser_engine=be, desktop_engine=de2)
            ping = await daemon.dispatch_rpc({"jsonrpc": "2.0", "id": 1, "method": "system.ping", "params": {}})
            self.assertEqual(ping["result"]["width"], 1920)
            self.assertEqual(ping["result"]["height"], 1200)

            upd = await daemon.dispatch_rpc(
                {"jsonrpc": "2.0", "id": 2, "method": "system.set_resolution", "params": {"width": 2560, "height": 1440}}
            )
            self.assertEqual(upd["result"], {"ok": True, "width": 2560, "height": 1440})
            self.assertEqual((be.width, be.height), (2560, 1440))
            self.assertEqual((de2.width, de2.height), (2560, 1440))
            self.assertEqual(de2._light_frame_size(640), (640, 360))

            bad = await daemon.dispatch_rpc(
                {"jsonrpc": "2.0", "id": 3, "method": "system.set_resolution", "params": {"width": 1281, "height": 800}}
            )
            self.assertIn("error", bad)

        asyncio.run(run_rpc())

    def test_resize_window_to_desktop_multi_window_cdp_and_wmctrl_fallback(self):
        from automation.browser_engine import BrowserEngine

        async def scenario():
            # 1. Connected multi-window CDP fast path: resizes both active (unmaximizing first) and secondary window
            cdp_calls = []
            detached = {"count": 0}

            class _FakePage:
                def is_closed(self):
                    return False

                url = "https://example.test"

            class _FakeCdp:
                async def send(self, method, params=None):
                    cdp_calls.append((method, params))
                    if method == "Browser.getWindowForTarget":
                        if not params:
                            return {"windowId": 10, "bounds": {"windowState": "maximized"}}
                        tid = params.get("targetId")
                        if tid == "t1":
                            return {"windowId": 10, "bounds": {"windowState": "normal"}}
                        return {"windowId": 20, "bounds": {"windowState": "normal"}}
                    if method == "Target.getTargets":
                        return {
                            "targetInfos": [
                                {"targetId": "t1", "type": "page"},
                                {"targetId": "t2", "type": "page"},
                                {"targetId": "sw1", "type": "service_worker"},
                            ]
                        }
                    if method == "Browser.setWindowBounds":
                        return {}
                    return {}

                async def detach(self):
                    detached["count"] += 1

            p1, p2 = _FakePage(), _FakePage()

            class _FakeCtx:
                pages = [p1, p2]

                async def new_cdp_session(self, _pg):
                    return _FakeCdp()

            class _FakeBr:
                def is_connected(self):
                    return True

            be = BrowserEngine(display=":99")
            be._browser = _FakeBr()
            be._context = _FakeCtx()
            be._active_page = p1

            res_cdp = await be.resize_window_to_desktop(1920, 1080)
            self.assertEqual(res_cdp["method"], "cdp")
            self.assertTrue(res_cdp["resized"])
            self.assertEqual(res_cdp["windows"], 2)
            self.assertEqual(detached["count"], 1)
            set_bounds = [p for m, p in cdp_calls if m == "Browser.setWindowBounds"]
            self.assertIn({"windowId": 10, "bounds": {"windowState": "normal"}}, set_bounds)
            self.assertIn({"windowId": 10, "bounds": {"left": 0, "top": 0, "width": 1920, "height": 1080}}, set_bounds)
            self.assertIn({"windowId": 20, "bounds": {"left": 0, "top": 0, "width": 1920, "height": 1080}}, set_bounds)

            # 2. Hung CDP step times out quickly (< 1.2s) and falls back to parallel wmctrl batch resize of visible Chrome windows
            class _HungCdp:
                async def send(self, _method, _params=None):
                    await asyncio.sleep(5.0)
                    return {}

                async def detach(self):
                    return None

            class _HungCtx:
                pages = [p1]

                async def new_cdp_session(self, _pg):
                    return _HungCdp()

            x11_cmds = []

            async def fake_run_x11_cmd(cmd, *, env, timeout=0.5):
                x11_cmds.append(list(cmd))
                if cmd[:2] == ["wmctrl", "-l"]:
                    return (
                        0,
                        "\n".join(
                            [
                                "0x00800003  0 google-chrome.Google-chrome  host  Tab 1 - Google Chrome",
                                "0x00800009  0 google-chrome.Google-chrome  host  Tab 2 - Google Chrome",
                                "0x00400001 -1 tint2.Tint2                  host  tint2",
                                "0x00600002  0 xfce4-terminal.Xfce4-terminal host Terminal",
                            ]
                        ),
                    )
                return 0, ""

            be2 = BrowserEngine(display=":99")
            be2._browser = _FakeBr()
            be2._context = _HungCtx()
            be2._active_page = p1
            be2._run_x11_cmd = fake_run_x11_cmd  # type: ignore[method-assign]

            t0 = time.monotonic()
            res_fb = await be2.resize_window_to_desktop(2560, 1440)
            elapsed = time.monotonic() - t0
            self.assertLess(elapsed, 1.3, f"Hung CDP fallback took too long: {elapsed:.2f}s")
            self.assertEqual(res_fb, {"ok": True, "resized": True, "method": "wmctrl", "windows": 2, "width": 2560, "height": 1440})
            self.assertIn(["wmctrl", "-i", "-r", "0x00800003", "-b", "remove,maximized_vert,maximized_horz"], x11_cmds)
            self.assertIn(["wmctrl", "-i", "-r", "0x00800003", "-e", "0,0,0,2560,1440"], x11_cmds)
            self.assertIn(["wmctrl", "-i", "-r", "0x00800009", "-e", "0,0,0,2560,1440"], x11_cmds)
            # Non-Chrome and sticky (-1) windows must not be touched
            self.assertFalse(any("0x00400001" in c or "0x00600002" in c for c in x11_cmds))

            # 3. When wmctrl is unavailable, xdotool fallback batch-resizes all visible Chrome windows
            xd_cmds = []

            async def fake_x11_xdotool_only(cmd, *, env, timeout=0.5):
                xd_cmds.append(list(cmd))
                if cmd[0] == "wmctrl":
                    return 127, ""
                if cmd[:2] == ["xdotool", "search"]:
                    return 0, "1001\n1002\n"
                return 0, ""

            be3 = BrowserEngine(display=":99")
            be3._run_x11_cmd = fake_x11_xdotool_only  # type: ignore[method-assign]
            res_xd = await be3.resize_window_to_desktop(1440, 900)
            self.assertEqual(res_xd, {"ok": True, "resized": True, "method": "xdotool", "windows": 2, "width": 1440, "height": 900})
            self.assertIn(["xdotool", "windowmove", "1001", "0", "0", "windowsize", "1001", "1440", "900"], xd_cmds)
            self.assertIn(["xdotool", "windowmove", "1002", "0", "0", "windowsize", "1002", "1440", "900"], xd_cmds)

        asyncio.run(scenario())

    def test_browser_include_context_default_on_opt_out_and_timeout_degradation(self):
        async def scenario():
            from automation.browser_engine import BrowserEngine

            eval_calls = []
            stall_context = False

            raw_elements = [
                {
                    "ref": i + 1,
                    "tag": "a" if i % 2 == 0 else "button",
                    "type": "submit" if i % 2 else None,
                    "name": f"Item {i + 1}",
                    "value": "",
                    "href": f"https://example.com/{i + 1}" if i % 2 == 0 else None,
                    "rect": {"x": 10, "y": 20 * i, "w": 100, "h": 30},
                    "inViewport": i >= 10,  # items 11..50 are in viewport; items 1..10 are offscreen
                }
                for i in range(50)
            ]

            class _CtxPage:
                url = "https://example.com/start"

                def is_closed(self):
                    return False

                async def title(self):
                    return "Example Docs"

                async def bring_to_front(self):
                    pass

                async def goto(self, url, **_kwargs):
                    self.url = url

                async def go_back(self, **_kwargs):
                    self.url = "https://example.com/prev"

                async def reload(self, **_kwargs):
                    pass

                async def evaluate(self, script, *args):
                    eval_calls.append(str(script)[:40])
                    if stall_context:
                        await asyncio.sleep(3.0)
                    return {
                        "epoch": 2,
                        "viewport": {"width": 1280, "height": 800},
                        "scroll": {"x": 0, "y": 0},
                        "elements": raw_elements,
                        "excerpt": "Visible body text " + ("X" * 1500),
                    }

                class keyboard:
                    @staticmethod
                    async def press(_key):
                        pass

            page = _CtxPage()
            engine = BrowserEngine()

            class _FakeContext:
                pages = [page]

                async def new_page(self):
                    return page

            class _FakeBrowser:
                def is_connected(self):
                    return True

            engine._browser = _FakeBrowser()
            engine._context = _FakeContext()
            engine._active_page = page

            # 1. Default include_context=True on page actions (open, press, reload, back)
            res_open = await engine.dispatch({"action": "open", "url": "https://example.com/docs"})
            self.assertEqual(res_open["exitCode"], 0, res_open)
            r = res_open["result"]
            self.assertTrue(r["ok"])
            self.assertIn("excerpt", r)
            self.assertEqual(len(r["excerpt"]), 1200)
            self.assertIn("elements", r)
            self.assertEqual(len(r["elements"]), 45)
            # In-viewport buttons precede links, then offscreen elements fill remaining slots.
            self.assertEqual(r["elements"][0]["ref"], 12)
            self.assertEqual(r["elements"][40]["ref"], 1)
            self.assertNotIn("rect", r["elements"][0])
            self.assertNotIn("inViewport", r["elements"][0])
            self.assertEqual(r["elements"][20]["href"], "https://example.com/11")

            # press also auto-includes compact context
            res_press = await engine.dispatch({"action": "press", "key": "Enter"})
            self.assertEqual(res_press["exitCode"], 0)
            self.assertIn("excerpt", res_press["result"])
            self.assertEqual(len(res_press["result"]["elements"]), 45)

            # 2. Explicit include_context=False opts out cleanly without calling evaluate
            before_evals = len(eval_calls)
            res_opt_out = await engine.dispatch({"action": "open", "url": "https://example.com/quiet", "include_context": False})
            self.assertEqual(res_opt_out["exitCode"], 0)
            self.assertEqual(len(eval_calls), before_evals)
            self.assertNotIn("excerpt", res_opt_out["result"])
            self.assertNotIn("elements", res_opt_out["result"])

            # 3. Context timeout degrades silently without failing the main action
            stall_context = True
            t0 = time.monotonic()
            res_timeout = await engine.dispatch({"action": "reload"})
            elapsed = time.monotonic() - t0
            self.assertEqual(res_timeout["exitCode"], 0)
            self.assertTrue(res_timeout["result"]["ok"])
            self.assertNotIn("excerpt", res_timeout["result"])
            self.assertLess(elapsed, 2.5)

        asyncio.run(scenario())

    def test_crashed_tab_self_healing_and_listener_dedup(self):
        # 1. _is_page_crashed_error helper accuracy
        self.assertTrue(_is_page_crashed_error(RuntimeError("Page.goto: Page crashed")))
        self.assertTrue(_is_page_crashed_error(RuntimeError("Target crashed while navigating")))
        self.assertTrue(_is_page_crashed_error("Renderer process crashed unexpectedly"))
        self.assertFalse(_is_page_crashed_error(RuntimeError("Timeout 30000ms exceeded")))
        self.assertFalse(_is_page_crashed_error(""))

        async def scenario():
            class _FakeTab:
                def __init__(self, name, *, fail_goto_err=None, fail_eval_err=None):
                    self.name = name
                    self.url = "about:blank"
                    self.closed = False
                    self.close_called = 0
                    self.goto_calls = []
                    self.fail_goto_err = fail_goto_err
                    self.fail_eval_err = fail_eval_err
                    self.listeners = {}

                def is_closed(self):
                    return self.closed

                def on(self, event, cb):
                    self.listeners.setdefault(event, []).append(cb)

                def emit_crash(self):
                    for cb in list(self.listeners.get("crash") or []):
                        cb()

                async def close(self):
                    self.close_called += 1
                    self.closed = True

                async def bring_to_front(self):
                    pass

                async def title(self):
                    return f"Title-{self.name}"

                async def goto(self, url, **_kwargs):
                    self.goto_calls.append(url)
                    if self.fail_goto_err is not None:
                        raise self.fail_goto_err
                    self.url = url

                async def evaluate(self, _script, *_args):
                    if self.fail_eval_err is not None:
                        raise self.fail_eval_err
                    return {"epoch": 1, "elements": [], "excerpt": f"Body of {self.name}"}

            class _FakeContext:
                def __init__(self, initial_pages, fresh_queue):
                    self.pages = list(initial_pages)
                    self._fresh_queue = list(fresh_queue)

                async def new_page(self):
                    pg = self._fresh_queue.pop(0)
                    self.pages.append(pg)
                    return pg

            class _FakeBrowser:
                def is_connected(self):
                    return True

            # Case A: crash event fires while pg.is_closed() remains False -> listener deduped,
            # _active_page cleared, _valid_pages skips dead page, next open creates fresh page cleanly.
            tab_dead = _FakeTab("dead-event")
            tab_clean = _FakeTab("clean-after-event")
            ctx_a = _FakeContext([tab_dead], [tab_clean])
            eng_a = BrowserEngine()
            eng_a._browser = _FakeBrowser()
            eng_a._context = ctx_a
            eng_a._active_page = tab_dead

            # Calling _valid_pages multiple times MUST attach crash listener only once
            self.assertEqual(eng_a._valid_pages(), [tab_dead])
            self.assertEqual(eng_a._valid_pages(), [tab_dead])
            self.assertEqual(len(tab_dead.listeners.get("crash") or []), 1)

            # Fire crash event (is_closed() stays False!)
            stderr_buf = io.StringIO()
            old_stderr = sys.stderr
            sys.stderr = stderr_buf
            try:
                tab_dead.emit_crash()
            finally:
                sys.stderr = old_stderr
            self.assertFalse(tab_dead.is_closed())
            self.assertIn(tab_dead, eng_a._crashed_pages)
            self.assertIsNone(eng_a._active_page)
            self.assertEqual(eng_a._valid_pages(), [])
            self.assertIn("[clouddive-browser]", stderr_buf.getvalue())

            res_a = await eng_a.dispatch({"action": "open", "url": "https://example.com/ok"})
            self.assertEqual(res_a["exitCode"], 0, res_a)
            self.assertIs(eng_a._active_page, tab_clean)
            self.assertEqual(tab_clean.url, "https://example.com/ok")

            # Case B: open hits `Page.goto: Page crashed` -> marks old page crashed, closes it,
            # creates fresh page, and automatically retries goto ONCE to succeed!
            tab_boom = _FakeTab("boom", fail_goto_err=RuntimeError("Page.goto: Page crashed at https://secret.example/x?token=abc"))
            tab_recovered = _FakeTab("recovered")
            ctx_b = _FakeContext([tab_boom], [tab_recovered])
            eng_b = BrowserEngine()
            eng_b._browser = _FakeBrowser()
            eng_b._context = ctx_b
            eng_b._active_page = tab_boom

            stderr_b = io.StringIO()
            sys.stderr = stderr_b
            try:
                res_b = await eng_b.dispatch({"action": "open", "url": "https://example.com/retry"})
            finally:
                sys.stderr = old_stderr
            self.assertEqual(res_b["exitCode"], 0, res_b)
            self.assertTrue(res_b["result"]["ok"])
            self.assertTrue(res_b["result"].get("recoveredFromCrash"))
            self.assertIn(tab_boom, eng_b._crashed_pages)
            self.assertEqual(tab_boom.close_called, 1)
            self.assertIs(eng_b._active_page, tab_recovered)
            self.assertEqual(tab_recovered.url, "https://example.com/retry")
            # Sanitized stderr log must NOT leak URL/token query
            self.assertIn("[clouddive-browser]", stderr_b.getvalue())
            self.assertNotIn("token=abc", stderr_b.getvalue())

            # Case C: new_tab hits Target closed on goto -> retries once on fresh page and succeeds
            tab_base = _FakeTab("base")
            tab_nt_bad = _FakeTab("nt-bad", fail_goto_err=RuntimeError("Target closed"))
            tab_nt_ok = _FakeTab("nt-ok")
            ctx_c = _FakeContext([tab_base], [tab_nt_bad, tab_nt_ok])
            eng_c = BrowserEngine()
            eng_c._browser = _FakeBrowser()
            eng_c._context = ctx_c
            eng_c._active_page = tab_base

            res_c = await eng_c.dispatch({"action": "new_tab", "url": "https://example.com/new"})
            self.assertEqual(res_c["exitCode"], 0, res_c)
            self.assertTrue(res_c["result"].get("recoveredFromCrash"))
            self.assertIs(eng_c._active_page, tab_nt_ok)
            self.assertEqual(tab_nt_bad.close_called, 1)

            # Case D: non-open action (read/snapshot) hits Page crashed -> dispatch catches it,
            # marks page crashed, closes it, clears _active_page so subsequent open works cleanly!
            tab_eval_boom = _FakeTab("eval-boom", fail_eval_err=RuntimeError("Page crashed during evaluate sk-secret12345"))
            tab_next_ok = _FakeTab("next-ok")
            ctx_d = _FakeContext([tab_eval_boom], [tab_next_ok])
            eng_d = BrowserEngine()
            eng_d._browser = _FakeBrowser()
            eng_d._context = ctx_d
            eng_d._active_page = tab_eval_boom

            stderr_d = io.StringIO()
            sys.stderr = stderr_d
            try:
                res_d1 = await eng_d.dispatch({"action": "read"})
            finally:
                sys.stderr = old_stderr
            self.assertEqual(res_d1["exitCode"], 1)
            self.assertIn(tab_eval_boom, eng_d._crashed_pages)
            self.assertEqual(tab_eval_boom.close_called, 1)
            self.assertIsNone(eng_d._active_page)
            self.assertIn("[clouddive-browser]", stderr_d.getvalue())
            self.assertNotIn("sk-secret12345", stderr_d.getvalue())

            res_d2 = await eng_d.dispatch({"action": "open", "url": "https://example.com/fresh"})
            self.assertEqual(res_d2["exitCode"], 0, res_d2)
            self.assertIs(eng_d._active_page, tab_next_ok)

        asyncio.run(scenario())

    def test_cross_iframe_snapshot_ref_resolution_fallback_overlay_and_detach_cleanup(self):
        from automation.browser_engine import (
            ELEMENT_LOCAL_RECT_JS,
            FRAME_LOCAL_RECT_JS,
            _format_frame_url_summary,
        )

        # 1. Syntax-check new JS helpers and verify zero DOM attribute mutation
        for name, script in [("FRAME_LOCAL_RECT_JS", FRAME_LOCAL_RECT_JS), ("ELEMENT_LOCAL_RECT_JS", ELEMENT_LOCAL_RECT_JS)]:
            proc = subprocess.run(
                ["node", "-e", f"const fn = {script}; if (typeof fn !== 'function') process.exit(1);"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(proc.returncode, 0, f"{name} invalid: {proc.stderr}")
            self.assertNotIn("setAttribute", script)

        self.assertEqual(
            _format_frame_url_summary("https://auth.example.com/oauth/embed?client_id=123&token=secret#frag"),
            "https://auth.example.com/oauth/embed",
        )

        async def scenario():
            win_max = {
                "screenX": 0,
                "screenY": 0,
                "outerWidth": 1280,
                "outerHeight": 764,
                "innerWidth": 1280,
                "innerHeight": 677,
                "devicePixelRatio": 1,
            }
            events = []

            class _FakeElem:
                def __init__(self, label, *, local_rect, cross_origin=False):
                    self.label = label
                    self.local_rect = local_rect
                    self.cross_origin = cross_origin
                    self.disposed = False

                async def evaluate(self, expr, *extra):
                    s = str(expr)
                    if "isConnected" in s:
                        return True
                    if "frameElement" in s:
                        # Cross-origin iframe hits catch { return null; } in ELEMENT_OVERLAY_PROBE_JS
                        if self.cross_origin:
                            return None
                        return {"rect": self.local_rect, "window": win_max}
                    if "getBoundingClientRect" in s:
                        return self.local_rect
                    return None

                async def scroll_into_view_if_needed(self, timeout=5000):
                    return None

                async def click(self, **kwargs):
                    events.append(("click", self.label))

                async def fill(self, val, timeout=10000):
                    events.append(("fill", self.label, val))

                async def dispose(self):
                    self.disposed = True

            class _FakeHandle:
                def __init__(self, elem):
                    self._elem = elem

                def as_element(self):
                    return self._elem

                async def dispose(self):
                    return None

            class _FakeLocator:
                def __init__(self, elem=None, label=""):
                    self._elem = elem
                    self._label = label

                @property
                def first(self):
                    return self

                async def wait_for(self, state="attached", timeout=0):
                    if self._elem is None:
                        raise RuntimeError(f"Locator.wait_for: Timeout {timeout}ms exceeded for {self._label}")

                async def element_handle(self):
                    return self._elem

            class _FakeFrameElem:
                def __init__(self, box, *, hidden=False, use_bounding_box_only=False):
                    self._box = box
                    self._hidden = hidden
                    self._bb_only = use_bounding_box_only
                    if not use_bounding_box_only:
                        self.evaluate = self._eval  # type: ignore[method-assign]

                async def _eval(self, _expr):
                    if self._hidden:
                        return None
                    return self._box

                async def bounding_box(self):
                    if self._hidden:
                        return None
                    return self._box

                async def dispose(self):
                    return None

            class _FakeFrame:
                def __init__(
                    self,
                    url,
                    *,
                    parent_frame=None,
                    frame_box=None,
                    hidden=False,
                    detached=False,
                    stall=False,
                    elements_spec=None,
                    excerpt="",
                    selectors=None,
                    texts=None,
                    use_bb_only=False,
                ):
                    self.url = url
                    self.parent_frame = parent_frame
                    self._frame_box = frame_box
                    self._hidden = hidden
                    self._detached = detached
                    self._stall = stall
                    self._elements_spec = elements_spec or []
                    self._excerpt = excerpt
                    self._selectors = selectors or {}
                    self._texts = texts or {}
                    self._use_bb_only = use_bb_only
                    self._ref_elems = {}

                def is_detached(self):
                    return self._detached

                async def frame_element(self):
                    return _FakeFrameElem(self._frame_box, hidden=self._hidden, use_bounding_box_only=self._use_bb_only)

                async def evaluate(self, script, *args):
                    if self._stall:
                        await asyncio.sleep(1.5)
                    if "screenX" in str(script):
                        return win_max
                    self._ref_elems = {}
                    out_elems = []
                    for idx, spec in enumerate(self._elements_spec, start=1):
                        self._ref_elems[idx] = _FakeElem(
                            spec["label"],
                            local_rect={"x": spec["x"], "y": spec["y"], "width": spec["w"], "height": spec["h"]},
                            cross_origin=spec.get("cross_origin", True),
                        )
                        out_elems.append({
                            "ref": idx,
                            "tag": spec["tag"],
                            "type": spec.get("type"),
                            "name": spec["name"],
                            "rect": {"x": spec["x"], "y": spec["y"], "w": spec["w"], "h": spec["h"]},
                            "inViewport": True,
                        })
                    return {
                        "epoch": 1,
                        "viewport": {"width": 1280, "height": 677},
                        "scroll": {"x": 0, "y": 0},
                        "elements": out_elems,
                        "excerpt": self._excerpt,
                    }

                async def evaluate_handle(self, _expr, local_ref):
                    return _FakeHandle(self._ref_elems.get(local_ref[0]))

                def locator(self, sel):
                    return _FakeLocator(self._selectors.get(sel), label=sel)

                def get_by_text(self, txt, exact=False):
                    return _FakeLocator(self._texts.get(txt), label=txt)

            class _MultiFramePage(_FakeFrame):
                def __init__(self):
                    super().__init__(
                        "https://app.example.com/login",
                        elements_spec=[
                            {"label": "main:home", "tag": "a", "name": "Home", "x": 20, "y": 10, "w": 60, "h": 24, "cross_origin": False},
                        ],
                        excerpt="Main portal header",
                    )
                    self.main_frame = self
                    self.frames = [self]

                def is_closed(self):
                    return False

                async def title(self):
                    return "Portal Sign In"

                async def goto(self, url, **_kwargs):
                    self.url = url

                async def bring_to_front(self):
                    pass

            page = _MultiFramePage()
            pw_elem = _FakeElem("iframe1:password", local_rect={"x": 40, "y": 50, "width": 200, "height": 32}, cross_origin=True)
            oauth_btn = _FakeElem("iframe2:oauth-ok", local_rect={"x": 30, "y": 20, "width": 100, "height": 36}, cross_origin=True)

            # Single-level visible cross-origin login iframe at (100, 120)
            f_login = _FakeFrame(
                "https://sso.example.com/embed/login?secret=should-strip",
                parent_frame=page,
                frame_box={"x": 100, "y": 120, "width": 400, "height": 300},
                elements_spec=[
                    {"label": "iframe1:password", "tag": "input", "type": "password", "name": "Password", "x": 40, "y": 50, "w": 200, "h": 32},
                ],
                excerpt="SSO iframe login box",
                selectors={"#sso-password": pw_elem},
            )
            # Nested 2-level iframe inside f_login at local (50, 60) -> top-level (150, 180)
            f_nested = _FakeFrame(
                "https://oauth.example.com/confirm?token=abc",
                parent_frame=f_login,
                frame_box={"x": 50, "y": 60, "width": 250, "height": 150},
                elements_spec=[
                    {"label": "iframe2:oauth-ok", "tag": "button", "name": "Authorize", "x": 30, "y": 20, "w": 100, "h": 36},
                ],
                excerpt="Confirm OAuth",
                texts={"Authorize": oauth_btn},
                use_bb_only=True,
            )
            # Hidden / 0-size / detached / slow frames must be skipped cleanly
            f_hidden = _FakeFrame("https://ads.example.com/hidden", parent_frame=page, frame_box={"x": 0, "y": 0, "width": 100, "height": 100}, hidden=True)
            f_zero = _FakeFrame("https://ads.example.com/pixel", parent_frame=page, frame_box={"x": 0, "y": 0, "width": 1, "height": 1})
            f_detached = _FakeFrame("https://ads.example.com/gone", parent_frame=page, frame_box={"x": 0, "y": 0, "width": 100, "height": 100}, detached=True)
            f_slow = _FakeFrame(
                "https://ads.example.com/slow",
                parent_frame=page,
                frame_box={"x": 10, "y": 10, "width": 200, "height": 100},
                stall=True,
                elements_spec=[{"label": "slow", "tag": "button", "name": "Slow", "x": 5, "y": 5, "w": 40, "h": 20}],
            )

            page.frames = [page, f_hidden, f_zero, f_detached, f_login, f_nested, f_slow]

            engine = BrowserEngine()

            class _Ctx:
                pages = [page]

            class _Br:
                def is_connected(self):
                    return True

                async def close(self):
                    return None

            engine._browser = _Br()
            engine._context = _Ctx()
            engine._active_page = page

            # 1. Snapshot scans main frame + f_login + nested f_nested with accurate offset translation & skips hidden/zero/detached/slow
            snap = await engine.dispatch({"action": "snapshot"})
            self.assertEqual(snap["exitCode"], 0, snap)
            elems = snap["result"]["elements"]
            self.assertEqual(len(elems), 3, elems)
            # ref 1 = main frame
            self.assertEqual(elems[0]["ref"], 1)
            self.assertNotIn("frameIndex", elems[0])
            # ref 2 = f_login: (100+40, 120+50) = (140, 170), sanitized frameUrl without ?secret=...
            self.assertEqual(elems[1]["ref"], 2)
            self.assertEqual(elems[1]["frameIndex"], 1)
            self.assertEqual(elems[1]["frameUrl"], "https://sso.example.com/embed/login")
            self.assertNotIn("secret", elems[1]["frameUrl"])
            self.assertEqual(elems[1]["rect"], {"x": 140, "y": 170, "w": 200, "h": 32})
            # ref 3 = nested f_nested: outer (100,120) + inner (50,60) + elem (30,20) = (180, 200)
            self.assertEqual(elems[2]["ref"], 3)
            self.assertEqual(elems[2]["frameIndex"], 2)
            self.assertEqual(elems[2]["rect"], {"x": 180, "y": 200, "w": 100, "h": 36})
            self.assertIn("frame=1", snap["result"]["snapshot"])
            self.assertIn("frame=2", snap["result"]["snapshot"])

            # 2. Cross-iframe fill --ref 2 routes to f_login AND computes exact desktop overlay coords!
            #    viewport rect = (140, 170, 200, 32), win_max top chrome = 87 -> desktop box (140, 257, 200, 32), center (240, 273)
            fill_out = await engine.dispatch({"action": "fill", "ref": 2, "value": "my-secret-pw", "include_context": False})
            self.assertEqual(fill_out["exitCode"], 0, fill_out)
            self.assertEqual(events[-1], ("fill", "iframe1:password", "my-secret-pw"))
            self.assertEqual(
                fill_out.get("_overlay"),
                {"x": 240, "y": 273, "box": {"x": 140, "y": 257, "width": 200, "height": 32}},
            )

            # 3. Cross-iframe click --ref 3 routes to nested f_nested AND computes nested overlay coords!
            #    viewport rect = (180, 200, 100, 36), top chrome = 87 -> desktop box (180, 287, 100, 36), center (230, 305)
            click_nested = await engine.dispatch({"action": "click", "ref": 3, "include_context": False})
            self.assertEqual(click_nested["exitCode"], 0, click_nested)
            self.assertEqual(events[-1], ("click", "iframe2:oauth-ok"))
            self.assertEqual(
                click_nested.get("_overlay"),
                {"x": 230, "y": 305, "box": {"x": 180, "y": 287, "width": 100, "height": 36}},
            )

            # 4. Cross-iframe selector fallback & text fallback when main frame doesn't match
            sel_out = await engine.dispatch({"action": "fill", "selector": "#sso-password", "value": "via-sel", "include_context": False})
            self.assertEqual(sel_out["exitCode"], 0, sel_out)
            self.assertEqual(events[-1], ("fill", "iframe1:password", "via-sel"))

            txt_out = await engine.dispatch({"action": "click", "text": "Authorize", "include_context": False})
            self.assertEqual(txt_out["exitCode"], 0, txt_out)
            self.assertEqual(events[-1], ("click", "iframe2:oauth-ok"))

            # 5. open with default include_context=True includes visible iframe elements with frameIndex
            page.frames = [page, f_login, f_nested]
            open_out = await engine.dispatch({"action": "open", "url": "https://app.example.com/login"})
            self.assertEqual(open_out["exitCode"], 0, open_out)
            ctx_elems = open_out["result"]["elements"]
            self.assertEqual(len(ctx_elems), 3)
            self.assertEqual(ctx_elems[0]["frameIndex"], 1)
            self.assertEqual(ctx_elems[1]["frameIndex"], 2)
            self.assertIn("SSO iframe login box", open_out["result"]["excerpt"])

            # 6. Detached iframe ref raises clear error
            f_login._detached = True
            det_err = await engine.dispatch({"action": "click", "ref": 2, "include_context": False})
            self.assertEqual(det_err["exitCode"], 1)
            self.assertIn("detached iframe", det_err["result"]["error"])

            # 7. detach() clears _frame_ref_maps, _crashed_pages, _crash_listener_pages cleanly
            engine._crashed_pages.add("dummy")
            engine._crash_listener_pages.add("dummy")
            self.assertGreater(len(engine._frame_ref_maps), 0)
            det_res = await engine.detach()
            self.assertTrue(det_res["detached"])
            self.assertEqual(len(engine._frame_ref_maps), 0)
            self.assertEqual(len(engine._crashed_pages), 0)
            self.assertEqual(len(engine._crash_listener_pages), 0)

        asyncio.run(scenario())

    def test_wave2_state_wait_dialog_fetch_viewport_snapshot_and_role_locator(self):
        from automation.browser_engine import (
            BROWSER_FETCH_JS,
            REF_VISIBILITY_CHECK_JS,
            _validate_fetch_url,
        )

        # 1. JS syntax & zero-setAttribute checks for all Wave 2 browser scripts
        for name, script in [
            ("SNAPSHOT_COLLECTOR_JS", SNAPSHOT_COLLECTOR_JS),
            ("REF_VISIBILITY_CHECK_JS", REF_VISIBILITY_CHECK_JS),
            ("BROWSER_FETCH_JS", BROWSER_FETCH_JS),
        ]:
            proc = subprocess.run(
                ["node", "-e", f"const fn = {script}; if (typeof fn !== 'function') process.exit(1);"],
                capture_output=True,
                text=True,
            )
            self.assertEqual(proc.returncode, 0, f"{name} invalid: {proc.stderr}")
            self.assertNotIn("setAttribute", script)

        # URL validator allows relative /... and http(s)://, rejects dangerous schemes & protocol-relative URLs
        self.assertEqual(_validate_fetch_url("/api/me"), "/api/me")
        self.assertEqual(_validate_fetch_url("https://api.example.test/v1/items"), "https://api.example.test/v1/items")
        for bad_url in ("", "   ", "file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi", "//evil.test/x", "ftp://host/f"):
            with self.assertRaises(ValueError, msg=f"Should reject fetch URL: {bad_url!r}"):
                _validate_fetch_url(bad_url)

        async def scenario():
            events = []

            class _FakeDialog:
                def __init__(self, d_type, message, default_value=""):
                    self.type = d_type
                    self.message = message
                    self.default_value = default_value
                    self.resolved_event = asyncio.Event()
                    self.outcome = None

                async def accept(self, prompt_text=None):
                    self.outcome = ("accept", prompt_text)
                    self.resolved_event.set()

                async def dismiss(self):
                    self.outcome = ("dismiss", None)
                    self.resolved_event.set()

            class _FakeElem:
                def __init__(self, label, *, trigger_dialog=None):
                    self.label = label
                    self.trigger_dialog = trigger_dialog
                    self.disposed = False

                async def evaluate(self, expr, *extra):
                    if "isConnected" in str(expr):
                        return True
                    return None

                async def scroll_into_view_if_needed(self, timeout=5000):
                    return None

                async def click(self, **kwargs):
                    events.append(("click_start", self.label))
                    if callable(self.trigger_dialog):
                        dlg = self.trigger_dialog()
                        # Simulate real Chromium CDP behavior: click() stays blocked until dialog is accepted/dismissed!
                        await dlg.resolved_event.wait()
                    events.append(("click_done", self.label))

                async def fill(self, value, timeout=10000):
                    events.append(("fill", self.label, value))

                async def dispose(self):
                    self.disposed = True

            class _FakeHandle:
                def __init__(self, elem):
                    self._elem = elem

                def as_element(self):
                    return self._elem

                async def dispose(self):
                    return None

            class _StateLocator:
                def __init__(self, *, elem=None, states=None, label=""):
                    self._elem = elem
                    self._states = states or {}
                    self._label = label

                @property
                def first(self):
                    return self

                async def wait_for(self, state="attached", timeout=0):
                    events.append(("wait_for", self._label, state, timeout))
                    if state == "hidden":
                        if self._states.get("stays_visible"):
                            raise RuntimeError(f"Locator.wait_for: Timeout {timeout}ms exceeded for {self._label}")
                        return None
                    if self._elem is None:
                        raise RuntimeError(f"Locator.wait_for: Timeout {timeout}ms exceeded for {self._label}")
                    return None

                async def element_handle(self):
                    return self._elem

            class _FakeFrameElem:
                def __init__(self, box):
                    self._box = box

                async def evaluate(self, _expr):
                    return self._box

                async def dispose(self):
                    return None

            class _FakeFrame:
                def __init__(self, url, *, parent_frame=None, frame_box=None, roles=None, selectors=None, elements=None):
                    self.url = url
                    self.parent_frame = parent_frame
                    self._frame_box = frame_box
                    self._roles = roles or {}
                    self._selectors = selectors or {}
                    self._elements = elements or []
                    self._ref_elems = {}

                def is_detached(self):
                    return False

                async def frame_element(self):
                    return _FakeFrameElem(self._frame_box)

                async def evaluate(self, script, arg=None):
                    s = str(script)
                    if "__cdRefMap" in s and "getComputedStyle" in s and "maxItems" not in s:
                        return False
                    vp_only = isinstance(arg, dict) and bool(arg.get("viewportOnly"))
                    out_elems = []
                    self._ref_elems = {}
                    for idx, spec in enumerate(self._elements, start=1):
                        if vp_only and not spec.get("inViewport", True):
                            continue
                        self._ref_elems[idx] = _FakeElem(spec["label"])
                        out_elems.append({
                            "ref": idx,
                            "tag": spec["tag"],
                            "name": spec["name"],
                            "rect": {"x": spec["x"], "y": spec["y"], "w": spec["w"], "h": spec["h"]},
                            "inViewport": bool(spec.get("inViewport", True)),
                        })
                    return {
                        "epoch": 1,
                        "viewport": {"width": 1280, "height": 800},
                        "scroll": {"x": 0, "y": 0},
                        "elements": out_elems,
                        "excerpt": f"Frame {self.url}",
                    }

                async def evaluate_handle(self, _expr, ref_id):
                    return _FakeHandle(self._ref_elems.get(ref_id[0]))

                def locator(self, sel):
                    spec = self._selectors.get(sel)
                    if isinstance(spec, _StateLocator):
                        return spec
                    return _StateLocator(elem=spec, label=f"frame:{sel}")

                def get_by_role(self, role, name=None, exact=False):
                    key = (role, name, bool(exact))
                    elem = self._roles.get(key) or self._roles.get((role, name, False))
                    return _StateLocator(elem=elem, label=f"frame:role={role}:{name}")

                def get_by_text(self, txt, exact=False):
                    return _StateLocator(elem=None, label=f"frame:text={txt}")

            class _Wave2Page(_FakeFrame):
                def __init__(self):
                    super().__init__(
                        "https://app.example.test/step1",
                        elements=[
                            {"label": "main:visible-btn", "tag": "button", "name": "Visible Btn", "x": 40, "y": 50, "w": 100, "h": 30, "inViewport": True},
                            {"label": "main:offscreen-btn", "tag": "button", "name": "Footer Btn", "x": 40, "y": 2400, "w": 100, "h": 30, "inViewport": False},
                        ],
                    )
                    self.main_frame = self
                    self.frames = [self]
                    self.listeners = {}
                    self.ref_visible_countdown = {1: 2}
                    self.fetch_responses = {}

                def is_closed(self):
                    return False

                def on(self, event, cb):
                    self.listeners.setdefault(event, []).append(cb)

                def emit_dialog(self, dlg):
                    for cb in list(self.listeners.get("dialog") or []):
                        cb(dlg)

                async def title(self):
                    return "Wave2 App"

                async def goto(self, url, **_kwargs):
                    self.url = url

                async def bring_to_front(self):
                    return None

                async def evaluate(self, script, arg=None):
                    s = str(script)
                    # REF_VISIBILITY_CHECK_JS
                    if "offsetWidth" in s and "getComputedStyle" in s and "maxItems" not in s:
                        rid = int(arg)
                        rem = self.ref_visible_countdown.get(rid, 0)
                        if rem > 0:
                            self.ref_visible_countdown[rid] = rem - 1
                            return True
                        return False
                    # BROWSER_FETCH_JS
                    if "AbortController" in s and isinstance(arg, dict) and "timeoutMs" in arg:
                        target = arg["url"]
                        if target in self.fetch_responses:
                            return self.fetch_responses[target]
                        return {
                            "ok": True,
                            "status": 200,
                            "statusText": "OK",
                            "url": target,
                            "contentType": "application/json",
                            "body": '{"ok":true}',
                            "truncated": False,
                            "bytes": 11,
                        }
                    return await super().evaluate(script, arg)

            page = _Wave2Page()
            main_submit = _FakeElem("main:role-submit")
            iframe_login = _FakeElem("iframe:role-login")
            page._roles[("button", "Submit", False)] = main_submit

            child_in_vp = _FakeFrame(
                "https://auth.example.test/embed",
                parent_frame=page,
                frame_box={"x": 80, "y": 100, "width": 400, "height": 300},
                roles={("button", "SSO Login", True): iframe_login},
                selectors={".spinner": _StateLocator(states={"stays_visible": False}, label="iframe:.spinner")},
                elements=[{"label": "iframe:vp-item", "tag": "a", "name": "InVP", "x": 10, "y": 10, "w": 60, "h": 24, "inViewport": True}],
            )
            child_offscreen = _FakeFrame(
                "https://ads.example.test/footer",
                parent_frame=page,
                frame_box={"x": 0, "y": 1600, "width": 400, "height": 200},
                elements=[{"label": "iframe:offscreen-item", "tag": "a", "name": "OffVP", "x": 10, "y": 10, "w": 60, "h": 24, "inViewport": True}],
            )
            page.frames = [page, child_in_vp, child_offscreen]

            last_dialog = {"dlg": None}

            def _spawn_confirm():
                dlg = _FakeDialog("confirm", "Are you sure you want to delete?", "")
                last_dialog["dlg"] = dlg
                page.emit_dialog(dlg)
                return dlg

            def _spawn_prompt():
                dlg = _FakeDialog("prompt", "Enter tag name:", "default-tag")
                last_dialog["dlg"] = dlg
                page.emit_dialog(dlg)
                return dlg

            danger_btn = _FakeElem("main:delete-btn", trigger_dialog=_spawn_confirm)
            prompt_btn = _FakeElem("main:prompt-btn", trigger_dialog=_spawn_prompt)
            page._selectors["#delete-btn"] = danger_btn
            page._selectors["#prompt-btn"] = prompt_btn
            page._selectors[".spinner"] = _StateLocator(states={"stays_visible": False}, label="main:.spinner")

            engine = BrowserEngine()

            class _Ctx:
                pages = [page]

            class _Br:
                def is_connected(self):
                    return True

            engine._browser = _Br()
            engine._context = _Ctx()
            engine._active_page = page

            # (A) Deadlock-free JS dialog capture + action="dialog" accept/dismiss/prompt_text + nav auto-dismiss
            t0 = time.monotonic()
            click_dlg = await engine.dispatch({"action": "click", "selector": "#delete-btn", "include_context": False})
            elapsed = time.monotonic() - t0
            self.assertLess(elapsed, 0.8, f"click triggering confirm() must NOT deadlock ({elapsed:.2f}s)")
            self.assertEqual(click_dlg["exitCode"], 0, click_dlg)
            self.assertEqual(
                click_dlg["result"]["dialog"],
                {"pending": True, "type": "confirm", "message": "Are you sure you want to delete?", "defaultValue": ""},
            )
            # Subsequent non-dialog action returns clear pending dialog error immediately (no lock hang!)
            blocked = await engine.dispatch({"action": "read"})
            self.assertEqual(blocked["exitCode"], 1)
            self.assertTrue(blocked["result"]["dialog"]["pending"])
            self.assertIn("dialog", blocked["result"]["error"].lower())

            # action="dialog" accepts and unblocks the parked click task cleanly
            dlg_ok = await engine.dispatch({"action": "dialog", "accept": True, "include_context": False})
            self.assertEqual(dlg_ok["exitCode"], 0, dlg_ok)
            self.assertTrue(dlg_ok["result"]["handled"])
            self.assertTrue(dlg_ok["result"]["accepted"])
            self.assertEqual(last_dialog["dlg"].outcome, ("accept", None))
            self.assertIn(("click_done", "main:delete-btn"), events)

            # Prompt dialog with prompt_text
            click_pr = await engine.dispatch({"action": "click", "selector": "#prompt-btn", "include_context": False})
            self.assertEqual(click_pr["result"]["dialog"]["type"], "prompt")
            self.assertEqual(click_pr["result"]["dialog"]["defaultValue"], "default-tag")
            pr_ok = await engine.dispatch({"action": "dialog", "accept": True, "prompt_text": "v2.0", "include_context": False})
            self.assertEqual(pr_ok["exitCode"], 0)
            self.assertEqual(pr_ok["result"]["promptText"], "v2.0")
            self.assertEqual(last_dialog["dlg"].outcome, ("accept", "v2.0"))

            # Stale pending dialog auto-dismisses on navigation (open)
            await engine.dispatch({"action": "click", "selector": "#delete-btn", "include_context": False})
            nav_ok = await engine.dispatch({"action": "open", "url": "https://app.example.test/step2", "include_context": False})
            self.assertEqual(nav_ok["exitCode"], 0, nav_ok)
            self.assertEqual(nav_ok["result"]["autoDismissedDialog"]["type"], "confirm")
            self.assertEqual(last_dialog["dlg"].outcome, ("dismiss", None))

            # (B) State-based wait: selector state="hidden" (main + visible iframe), ref state="hidden", url match
            w_hid = await engine.dispatch({"action": "wait", "state": "hidden", "selector": ".spinner", "timeout_seconds": 3})
            self.assertEqual(w_hid["exitCode"], 0, w_hid)
            self.assertEqual(w_hid["result"]["state"], "hidden")
            self.assertTrue(any(e[0] == "wait_for" and e[1] == "iframe:.spinner" and e[2] == "hidden" for e in events))

            w_ref = await engine.dispatch({"action": "wait", "state": "hidden", "ref": 1, "timeout_seconds": 2})
            self.assertEqual(w_ref["exitCode"], 0, w_ref)

            async def _navigate_later():
                await asyncio.sleep(0.08)
                page.url = "https://app.example.test/dashboard?ok=1"

            nav_task = asyncio.create_task(_navigate_later())
            w_url = await engine.dispatch({"action": "wait", "url": "/dashboard", "timeout_seconds": 2})
            await nav_task
            self.assertEqual(w_url["exitCode"], 0, w_url)
            self.assertEqual(w_url["result"]["matchedUrl"], "/dashboard")

            w_bad = await engine.dispatch({"action": "wait", "state": "bogus", "selector": ".spinner"})
            self.assertEqual(w_bad["exitCode"], 1)

            # (C) Authenticated in-page fetch: JSON, 24k truncation, binary metadata, HTTP 404, unsafe scheme rejection
            page.fetch_responses["/api/big"] = {
                "ok": True,
                "status": 200,
                "statusText": "OK",
                "url": "https://app.example.test/api/big",
                "contentType": "text/plain",
                "body": "X" * 24000,
                "truncated": True,
                "bytes": 30000,
            }
            page.fetch_responses["/api/avatar.png"] = {
                "ok": True,
                "status": 200,
                "statusText": "OK",
                "url": "https://app.example.test/api/avatar.png",
                "contentType": "image/png",
                "body": "",
                "truncated": False,
                "bytes": 4096,
                "binary": True,
            }
            page.fetch_responses["/api/missing"] = {
                "ok": False,
                "status": 404,
                "statusText": "Not Found",
                "url": "https://app.example.test/api/missing",
                "contentType": "application/json",
                "body": '{"error":"not_found"}',
                "truncated": False,
                "bytes": 21,
            }
            f_big = await engine.dispatch({"action": "fetch", "url": "/api/big"})
            self.assertEqual(f_big["exitCode"], 0)
            self.assertTrue(f_big["result"]["ok"])
            self.assertTrue(f_big["result"]["truncated"])
            self.assertEqual(len(f_big["result"]["body"]), 24000)

            f_bin = await engine.dispatch({"action": "fetch", "url": "/api/avatar.png"})
            self.assertTrue(f_bin["result"]["binary"])
            self.assertEqual(f_bin["result"]["body"], "")
            self.assertEqual(f_bin["result"]["bytes"], 4096)

            f_404 = await engine.dispatch({"action": "fetch", "url": "/api/missing"})
            self.assertFalse(f_404["result"]["ok"])
            self.assertEqual(f_404["result"]["status"], 404)
            self.assertEqual(f_404["result"]["body"], '{"error":"not_found"}')

            f_bad = await engine.dispatch({"action": "fetch", "url": "file:///etc/passwd"})
            self.assertEqual(f_bad["exitCode"], 1)

            # (D) snapshot(scope="viewport") filters off-screen main elements & off-screen child iframes
            snap_full = await engine.dispatch({"action": "snapshot"})
            self.assertEqual(snap_full["exitCode"], 0)
            self.assertEqual(snap_full["result"]["scope"], "full_page")
            full_names = [e["name"] for e in snap_full["result"]["elements"]]
            self.assertEqual(full_names, ["Visible Btn", "Footer Btn", "InVP", "OffVP"])

            snap_vp = await engine.dispatch({"action": "snapshot", "scope": "viewport"})
            self.assertEqual(snap_vp["exitCode"], 0)
            self.assertEqual(snap_vp["result"]["scope"], "viewport")
            vp_names = [e["name"] for e in snap_vp["result"]["elements"]]
            self.assertEqual(vp_names, ["Visible Btn", "InVP"])
            # Switching to viewport must preserve the iframe ref despite skipping Footer Btn.
            iframe_ref = snap_full["result"]["elements"][2]["ref"]
            self.assertEqual(snap_vp["result"]["elements"][1]["ref"], iframe_ref)
            c_vp = await engine.dispatch({"action": "click", "ref": iframe_ref, "include_context": False})
            self.assertEqual(c_vp["exitCode"], 0, c_vp)
            self.assertIn(("click_done", "iframe:vp-item"), events)

            # (E) ARIA role + name locator hits main frame AND falls back to visible child iframe
            r_main = await engine.dispatch({"action": "click", "role": "button", "name": "Submit", "include_context": False})
            self.assertEqual(r_main["exitCode"], 0, r_main)
            self.assertIn(("click_done", "main:role-submit"), events)

            r_iframe = await engine.dispatch(
                {"action": "click", "role": "button", "name": "SSO Login", "exact": True, "include_context": False}
            )
            self.assertEqual(r_iframe["exitCode"], 0, r_iframe)
            self.assertIn(("click_done", "iframe:role-login"), events)

            # (F) detach() cleans up dialog listener & pending dialog state
            await engine.dispatch({"action": "click", "selector": "#delete-btn", "include_context": False})
            self.assertGreater(len(engine._pending_dialogs), 0)
            await engine.detach()
            self.assertEqual(len(engine._pending_dialogs), 0)
            self.assertEqual(len(engine._dialog_listener_pages), 0)
            self.assertEqual(len(engine._dialog_paused_tasks), 0)

        asyncio.run(scenario())

    def test_pointer_interception_classifier_js_and_inner_diag_before_dispose(self):
        # 1. Execute POINTER_INTERCEPT_DIAG_JS & POINTER_POINT_DIAG_JS on simulated DOM trees in Node.js
        node_script = (
            "const diag = " + POINTER_INTERCEPT_DIAG_JS + ";\n"
            "const pointDiag = " + POINTER_POINT_DIAG_JS + ";\n"
            r"""
function makeEl(tag, { attrs = {}, className = "", style = {}, rect = { left: 0, top: 0, right: 100, bottom: 40, width: 100, height: 40 }, parent = null, doc = null } = {}) {
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    className,
    parentElement: parent,
    isConnected: true,
    ownerDocument: doc,
    _style: { position: "static", zIndex: "auto", overflow: "visible", overflowX: "visible", overflowY: "visible", ...style },
    _attrs: { ...attrs },
    _rect: rect,
    _children: [],
    _rootNode: doc,
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null; },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k); },
    getBoundingClientRect() { return this._rect; },
    getRootNode() { return this._rootNode || this.ownerDocument; },
    querySelector() { return null; },
    contains(other) {
      let cur = other;
      while (cur) { if (cur === this) return true; cur = cur.parentElement; }
      return false;
    },
  };
  if (parent && Array.isArray(parent._children)) parent._children.push(el);
  return el;
}
function makeEnv(hitRef, activeModals = []) {
  const doc = {
    documentElement: { nodeType: 1, tagName: "HTML" },
    body: { nodeType: 1, tagName: "BODY" },
    elementFromPoint: () => hitRef.current,
    querySelectorAll: () => activeModals,
  };
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: (n) => n._style || { position: "static", zIndex: "auto", overflow: "visible" },
  };
  doc.defaultView = win;
  return { doc, win };
}

// Case A: Pure semantic modal dialog (NO full-screen fixed style, NO class-name heuristics)
{
  const hit = { current: null };
  const { doc } = makeEnv(hit);
  const target = makeEl("button", { doc, parent: doc.body });
  const modal = makeEl("div", {
    doc, parent: doc.body,
    attrs: { role: "dialog", "aria-modal": "true", id: "secret_modal_999" },
    style: { position: "absolute", zIndex: "2" },
    rect: { left: 200, top: 100, right: 500, bottom: 300, width: 300, height: 200 },
  });
  hit.current = modal;
  const r = diag(target);
  if (r.category !== "pointer_intercepted_modal" || r.blockerTag !== "div" || r.blockerRole !== "dialog") {
    throw new Error("Case A failed: " + JSON.stringify(r));
  }
}
// Case B: Pure semantic non-modal container (overflow: hidden inside non-modal <main>, ZERO library class names)
{
  const hit = { current: null };
  const { doc } = makeEnv(hit);
  const mainArea = makeEl("main", { doc, parent: doc.body, style: { position: "relative" } });
  const ov = makeEl("div", { doc, parent: mainArea, style: { position: "relative", overflow: "hidden", zIndex: "2" } });
  const target = makeEl("button", { doc, parent: ov });
  hit.current = ov;
  const r = diag(target);
  if (r.category !== "pointer_intercepted_non_modal" || r.blockerTag !== "div") {
    throw new Error("Case B failed: " + JSON.stringify(r));
  }
}
// Case B2 (P1-5): Explicit modal ancestor (aria-modal="true") > intermediate overflow:hidden > pointer-events:none target
// Explicit modal evidence MUST win over intermediate non-modal container (NEVER return pointer_intercepted_non_modal!).
{
  const hit = { current: null };
  const { doc } = makeEnv(hit);
  const modalOuter = makeEl("div", { doc, parent: doc.body, attrs: { "aria-modal": "true", role: "dialog" }, style: { position: "fixed", zIndex: "100" } });
  const innerOverflow = makeEl("div", { doc, parent: modalOuter, style: { position: "relative", overflow: "hidden", zIndex: "2" } });
  const target = makeEl("button", { doc, parent: innerOverflow, style: { pointerEvents: "none" } });
  hit.current = innerOverflow;
  const r = diag(target);
  if (r.category === "pointer_intercepted_non_modal" || r.category !== "pointer_intercepted_modal") {
    throw new Error("Case B2 nested explicit modal failed: " + JSON.stringify(r));
  }
}
// Case C: Nested interactive child control inside wrapper
{
  const hit = { current: null };
  const { doc } = makeEnv(hit);
  const target = makeEl("div", { doc, parent: doc.body, attrs: { role: "button" } });
  const childBtn = makeEl("button", { doc, parent: target });
  hit.current = childBtn;
  const r = diag(target);
  if (r.category !== "pointer_intercepted_non_modal" || r.blockerTag !== "button") {
    throw new Error("Case C failed: " + JSON.stringify(r));
  }
}
// Case D: Unlabeled floating absolute box -> unknown
{
  const hit = { current: null };
  const { doc } = makeEnv(hit);
  const target = makeEl("button", { doc, parent: doc.body });
  const floating = makeEl("div", {
    doc, parent: doc.body,
    style: { position: "absolute", zIndex: "25" },
    rect: { left: 0, top: 0, right: 180, bottom: 80, width: 180, height: 80 },
  });
  hit.current = floating;
  const r = diag(target);
  if (r.category !== "pointer_intercepted_unknown") {
    throw new Error("Case D failed: " + JSON.stringify(r));
  }
}
// Case E: Iframe target locally unblocked (hitSelf: true) -> top-level pointDiag detects <dialog open>
{
  const hit = { current: null };
  const { doc } = makeEnv(hit);
  const target = makeEl("button", { doc, parent: doc.body });
  hit.current = target;
  const r = diag(target);
  if (!r.hitSelf || r.category !== "pointer_intercepted_unknown") {
    throw new Error("Case E local failed: " + JSON.stringify(r));
  }
  const topHit = { current: null };
  const topEnv = makeEnv(topHit);
  const topDialog = makeEl("dialog", {
    doc: topEnv.doc, parent: topEnv.doc.body,
    attrs: { open: "" },
    style: { position: "fixed", zIndex: "100" },
    rect: { left: 100, top: 100, right: 500, bottom: 400, width: 400, height: 300 },
  });
  topHit.current = topDialog;
  globalThis.document = topEnv.doc;
  globalThis.window = topEnv.win;
  const pr = pointDiag({ x: 50, y: 20 });
  if (pr.category !== "pointer_intercepted_modal" || pr.blockerTag !== "dialog") {
    throw new Error("Case E top failed: " + JSON.stringify(pr));
  }
}
// Case F (P1-5): Shadow DOM cross-host modal (blocker inside shadow root whose host has aria-modal="true")
{
  const hit = { current: null };
  const { doc } = makeEnv(hit);
  const target = makeEl("button", { doc, parent: doc.body });
  const modalHost = makeEl("my-dialog-host", {
    doc, parent: doc.body,
    attrs: { role: "dialog", "aria-modal": "true" },
    style: { position: "fixed", zIndex: "20" },
  });
  const shadowRoot = { host: modalHost, elementFromPoint: () => innerPanel };
  modalHost.shadowRoot = shadowRoot;
  const innerPanel = makeEl("div", {
    doc, parent: null,
    style: { position: "relative" },
  });
  innerPanel._rootNode = shadowRoot;
  hit.current = modalHost;
  const r = diag(target);
  if (r.category !== "pointer_intercepted_modal") {
    throw new Error("Case F Shadow DOM cross-host modal failed: " + JSON.stringify(r));
  }
}
// Case G (P1-5): aria-modal="true" ancestor directly blocking pointer-events:none child MUST classify as modal (NOT non_modal!)
{
  const hit = { current: null };
  const { doc } = makeEnv(hit);
  const modalAnc = makeEl("div", {
    doc, parent: doc.body,
    attrs: { "aria-modal": "true" },
    style: { position: "fixed", zIndex: "50" },
  });
  const target = makeEl("button", { doc, parent: modalAnc });
  hit.current = modalAnc;
  const r = diag(target);
  if (r.category !== "pointer_intercepted_modal") {
    throw new Error("Case G aria-modal ancestor failed: " + JSON.stringify(r));
  }
}
// Case H (P1-5): Permanent role=menu, inline combobox/listbox/tooltip, and large fixed workspace MUST NOT misclassify as modal
{
  for (const [label, opts] of [
    ["permanent role=menu", { attrs: { role: "menu" }, style: { position: "fixed", zIndex: "30" } }],
    ["inline combobox", { attrs: { role: "combobox" }, style: { position: "relative" } }],
    ["inline listbox", { attrs: { role: "listbox" }, style: { position: "absolute", zIndex: "10" } }],
    ["inline tooltip", { attrs: { role: "tooltip" }, style: { position: "absolute", zIndex: "50" } }],
    ["large fixed workspace", { style: { position: "fixed", zIndex: "20" }, rect: { left: 0, top: 0, right: 1280, bottom: 800, width: 1280, height: 800 } }],
    ["old class popcitylist without modal role", { className: "popcitylist", style: { position: "fixed", zIndex: "20" }, rect: { left: 0, top: 0, right: 1280, bottom: 800, width: 1280, height: 800 } }],
  ]) {
    const hit = { current: null };
    const { doc } = makeEnv(hit, []); // NO active modal in doc
    const target = makeEl("button", { doc, parent: doc.body });
    const blocker = makeEl("div", { doc, parent: doc.body, ...opts });
    hit.current = blocker;
    const r = diag(target);
    if (r.category === "pointer_intercepted_modal") {
      throw new Error("Case H false modal for " + label + ": " + JSON.stringify(r));
    }
  }
}
console.log("DIAG_OK");
"""
        )
        proc = subprocess.run(["node", "-e", node_script], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        self.assertIn("DIAG_OK", proc.stdout)

        # 2. Verify inner diagnosis runs BEFORE finally disposes elem, zero auto-retry clicks,
        #    iframe parent-frame fallback, and safe structured output (no raw DOM text / sensitive id).
        async def scenario():
            for diag_payload, expect_cat, expect_in, expect_not_in, is_iframe in [
                (
                    {"category": "pointer_intercepted_modal", "blockerTag": "div", "blockerRole": "dialog", "hitSelf": False, "localPoint": {"x": 50, "y": 20}},
                    "pointer_intercepted_modal",
                    "Escape",
                    "secret_id_123",
                    False,
                ),
                (
                    {"category": "pointer_intercepted_non_modal", "blockerTag": "div", "blockerRole": "", "hitSelf": False, "localPoint": {"x": 50, "y": 20}},
                    "pointer_intercepted_non_modal",
                    "未发现弹窗",
                    "Press Escape",
                    False,
                ),
                (
                    {"category": "pointer_intercepted_unknown", "blockerTag": "", "blockerRole": "", "hitSelf": False, "localPoint": {"x": 50, "y": 20}},
                    "pointer_intercepted_unknown",
                    "暂无法确认遮挡来源",
                    "Press Escape",
                    False,
                ),
                (
                    {"category": "pointer_intercepted_unknown", "blockerTag": "", "blockerRole": "", "hitSelf": True, "localPoint": {"x": 30, "y": 15}},
                    "pointer_intercepted_modal",
                    "Escape",
                    "secret_id_123",
                    True,
                ),
            ]:
                call_order = []
                click_count = [0]

                class _FakeElem:
                    async def scroll_into_view_if_needed(self, timeout=4000):
                        return None

                    async def evaluate(self, script, *_a):
                        if "POINTER_INTERCEPT" in script or "classifyBlocker" in script:
                            call_order.append("diag_evaluate")
                            return diag_payload
                        return ""

                    async def click(self, button="left", timeout=4000):
                        click_count[0] += 1
                        call_order.append("click")
                        raise TimeoutError(
                            'ElementHandle.click: Timeout 1680ms exceeded.\n'
                            '<div id="secret_id_123">Private DOM Text</div> intercepts pointer events'
                        )

                    async def dispose(self):
                        call_order.append("dispose")

                class _FakeFrame:
                    def is_detached(self):
                        return False

                    async def frame_element(self):
                        class _FE:
                            async def evaluate(self, *_a):
                                return {"x": 100, "y": 200, "width": 400, "height": 300}
                            async def dispose(self):
                                return None
                        return _FE()

                class _FakePage:
                    url = "https://dev.example.test:8443/app#/board?token=secret-q"
                    main_frame = object()

                    def is_closed(self):
                        return False

                    async def evaluate(self, script, arg=None):
                        if "classifyBlocker" in script and isinstance(arg, dict):
                            call_order.append("top_point_diag")
                            return {"category": "pointer_intercepted_modal", "blockerTag": "div", "blockerRole": "dialog"}
                        return None

                class _FakeCtx:
                    def __init__(self, p):
                        self.pages = [p]

                class _FakeBrowser:
                    def is_connected(self):
                        return True

                page = _FakePage()
                child_frame = _FakeFrame() if is_iframe else page.main_frame
                engine = BrowserEngine()
                engine._browser = _FakeBrowser()
                engine._context = _FakeCtx(page)
                engine._active_page = page

                async def _fake_resolve(_page, _args, deadline=None):
                    return _FakeElem(), "ref:7", child_frame

                engine._resolve_element_handle = _fake_resolve
                res = await engine.dispatch({"action": "click", "ref": 7, "timeout_ms": 1800})
                self.assertEqual(res["exitCode"], 1)
                self.assertEqual(click_count[0], 1, "Zero auto-retry click must be enforced")
                self.assertEqual(call_order[0], "click")
                self.assertEqual(call_order[1], "diag_evaluate", "Diagnosis must run BEFORE finally disposes elem")
                self.assertEqual(call_order[-1], "dispose", "finally must still dispose elem")
                if is_iframe:
                    self.assertIn("top_point_diag", call_order)
                    self.assertLess(call_order.index("top_point_diag"), call_order.index("dispose"))
                r = res["result"]
                self.assertEqual(r.get("errorCategory"), expect_cat)
                self.assertIsNotNone(r.get("timeoutMs"))
                self.assertGreaterEqual(r.get("timeoutMs"), 100)
                self.assertLessEqual(r.get("timeoutMs"), 1800)
                self.assertEqual(r.get("clickStrategy"), "standard")
                self.assertTrue(str(r.get("pageKey", "")).startswith("pk_"))
                self.assertNotIn("secret-q", r.get("pageKey", ""))
                self.assertIn(expect_in, r["error"])
                self.assertNotIn(expect_not_in, r["error"])
                self.assertNotIn("Private DOM Text", r["error"])

        asyncio.run(scenario())

        # 3. Internal pageKey distinguishes dev/test, port, SPA route, tab; strips query params
        k_dev = _compute_internal_page_key("t1", "https://dev.example.test:8443/app#/inbox?token=aaa")
        k_dev_q2 = _compute_internal_page_key("t1", "https://dev.example.test:8443/app#/inbox?token=bbb")
        k_test = _compute_internal_page_key("t1", "https://test.example.test:8443/app#/inbox?token=aaa")
        k_port = _compute_internal_page_key("t1", "https://dev.example.test:9443/app#/inbox?token=aaa")
        k_spa = _compute_internal_page_key("t1", "https://dev.example.test:8443/app#/settings?token=aaa")
        k_tab2 = _compute_internal_page_key("t2", "https://dev.example.test:8443/app#/inbox?token=aaa")
        self.assertEqual(k_dev, k_dev_q2)
        self.assertEqual(len({k_dev, k_test, k_port, k_spa, k_tab2}), 5)
        for key in (k_dev, k_test, k_port, k_spa, k_tab2):
            self.assertTrue(key.startswith("pk_"))
            self.assertNotIn("example.test", key)
            self.assertNotIn("token", key)

    def test_dispatch_lock_wait_takeover_and_fail_closed_control_verification(self):
        async def scenario():
            # A. Real BrowserEngine.dispatch lock-wait takeover MUST map to 125/409 (never escape uncaught!)
            engine = BrowserEngine()
            entered = asyncio.Event()
            release = asyncio.Event()

            async def _hold_lock():
                async with engine._lock:
                    entered.set()
                    await release.wait()

            holder = asyncio.create_task(_hold_lock())
            await entered.wait()

            async def _takeover_check(_rev):
                raise HandoffInterrupted("Human took over while waiting for lock.")

            waiter = asyncio.create_task(engine.dispatch({"action": "url"}, control_check=_takeover_check, revision=0))
            await asyncio.sleep(0.03)
            release.set()
            await holder
            resp = await waiter
            self.assertEqual(resp["exitCode"], 125)
            self.assertTrue(resp["handoff"])
            self.assertTrue(resp["result"]["handoff"])

            # B. AutomationDaemon.dispatch_rpc MUST explicitly map HandoffInterrupted to 125/409 (never -32000!)
            class _RaisingEngine:
                connected = True
                display = ":99"

                async def detach(self):
                    return {"ok": True}

                async def dispatch(self, args, control_check=None, revision=None):
                    raise HandoffInterrupted("Direct HandoffInterrupted escape")

            with tempfile.TemporaryDirectory(prefix="cd-ctrl-fc-") as tmp:
                run_dir = Path(tmp)
                auto_sock = run_dir / "automation.sock"
                missing_ctrl_sock = run_dir / "missing-control.sock"
                daemon_raise = AutomationDaemon(
                    auto_sock,
                    control_sock_path=missing_ctrl_sock,
                    browser_engine=_RaisingEngine(),
                    desktop_engine=_RaisingEngine(),
                )
                rpc_out = await daemon_raise.dispatch_rpc(
                    {"jsonrpc": "2.0", "id": 7, "method": "browser.execute", "params": {"revision": 0, "args": {"action": "url"}}}
                )
                self.assertNotIn("error", rpc_out, "HandoffInterrupted must never map to JSON-RPC -32000")
                self.assertEqual(rpc_out["result"]["exitCode"], 125)
                self.assertTrue(rpc_out["result"]["handoff"])

                # C. ReadOnlyControlClient fail-closed checks: missing/invalid revision, missing/EOF/refused socket, stale rev
                client_missing = ReadOnlyControlClient(missing_ctrl_sock)
                for bad_rev in (None, "", "null", -1, True, "abc"):
                    with self.assertRaises(HandoffInterrupted):
                        await client_missing.verify(bad_rev)
                # Valid rev=0 but missing socket -> MUST fail-closed with HandoffInterrupted!
                with self.assertRaises(HandoffInterrupted):
                    await client_missing.verify(0)

                # Socket that accepts and immediately closes (empty response) -> MUST fail-closed!
                eof_sock = run_dir / "eof-control.sock"

                async def _eof_handler(_r, w):
                    w.close()
                    await w.wait_closed()

                eof_srv = await asyncio.start_unix_server(_eof_handler, path=str(eof_sock))
                try:
                    with self.assertRaises(HandoffInterrupted):
                        await ReadOnlyControlClient(eof_sock).verify(0)
                finally:
                    eof_srv.close()
                    await eof_srv.wait_closed()

                # Socket returning valid JSON with revision mismatch -> MUST fail-closed!
                stale_sock = run_dir / "stale-control.sock"

                async def _stale_handler(r, w):
                    await r.readline()
                    w.write((json.dumps({"allowed": True, "userControl": False, "revision": 2}) + "\n").encode("utf-8"))
                    await w.drain()
                    w.close()
                    await w.wait_closed()

                stale_srv = await asyncio.start_unix_server(_stale_handler, path=str(stale_sock))
                try:
                    with self.assertRaises(HandoffInterrupted):
                        await ReadOnlyControlClient(stale_sock).verify(0)
                    # Exact match rev=2 succeeds
                    await ReadOnlyControlClient(stale_sock).verify(2)
                finally:
                    stale_srv.close()
                    await stale_srv.wait_closed()

                # Daemon end-to-end with real BrowserEngine when revision is missing/None -> returns 125, never -32000
                good_sock = run_dir / "good-control.sock"

                async def _good_handler(r, w):
                    line = (await r.readline()).decode("utf-8").strip()
                    rev_tok = line[6:].strip() if line.startswith("CHECK ") else ""
                    ok = rev_tok == "0"
                    w.write((json.dumps({"allowed": ok, "userControl": False, "revision": 0}) + "\n").encode("utf-8"))
                    await w.drain()
                    w.close()
                    await w.wait_closed()

                good_srv = await asyncio.start_unix_server(_good_handler, path=str(good_sock))
                daemon_real = AutomationDaemon(
                    run_dir / "auto2.sock",
                    control_sock_path=good_sock,
                    browser_engine=BrowserEngine(run_dir=run_dir),
                    desktop_engine=DesktopEngine(run_dir=run_dir),
                )
                try:
                    no_rev_rpc = await daemon_real.dispatch_rpc(
                        {"jsonrpc": "2.0", "id": 9, "method": "browser.execute", "params": {"args": {"action": "url"}}}
                    )
                    self.assertNotIn("error", no_rev_rpc)
                    self.assertEqual(no_rev_rpc["result"]["exitCode"], 125)
                    self.assertTrue(no_rev_rpc["result"]["handoff"])
                finally:
                    good_srv.close()
                    await good_srv.wait_closed()

        asyncio.run(scenario())

    def test_p0_p1_p2_review_fixes_dual_tab_deadline_crash_timeout_and_daemon(self):
        async def scenario():
            from runtime.automation.browser_engine import _is_page_crashed_error
            from runtime.automation.daemon import _parse_required_revision

            # 1. P0-1: Real dual-tab BrowserEngine read-only foreground probe NEVER mutates _active_page,
            #    NEVER creates/wakes pages, NEVER dismisses Tab 1's pending dialog, and checks single-tab focus.
            class _DualTabPage:
                def __init__(self, url: str, title: str, *, visible: bool = False, focused: bool = False):
                    self.url = url
                    self._title = title
                    self.visible = visible
                    self.focused = focused
                    self.front_calls = 0
                    self.eval_calls = 0
                    self.close_calls = 0
                    self.goto_calls = []

                def is_closed(self):
                    return False

                async def title(self):
                    return self._title

                async def bring_to_front(self):
                    self.front_calls += 1

                async def close(self):
                    self.close_calls += 1

                async def goto(self, url, **_kw):
                    self.goto_calls.append(url)
                    self.url = url

                async def evaluate(self, script, *args):
                    self.eval_calls += 1
                    if "visibilityState" in str(script):
                        return {"visible": self.visible, "focused": self.visible and self.focused}
                    return None

            class _FakeDialog:
                def __init__(self):
                    self.dismissed = False
                    self.accepted = False

                async def dismiss(self):
                    self.dismissed = True

                async def accept(self, *_a):
                    self.accepted = True

            tab0 = _DualTabPage("https://app.example.test/work", "Work App", visible=False, focused=False)
            tab1 = _DualTabPage("https://docs.example.test/draft-unsaved", "Unsaved Draft", visible=True, focused=True)
            new_page_calls = [0]

            class _FakeCtx:
                def __init__(self, pages):
                    self.pages = pages

                async def new_page(self):
                    new_page_calls[0] += 1
                    return _DualTabPage("about:blank", "")

            class _FakeBrowser:
                def __init__(self, ok=True):
                    self._ok = ok

                def is_connected(self):
                    return self._ok

            eng = BrowserEngine()
            eng._browser = _FakeBrowser(True)
            eng._context = _FakeCtx([tab0, tab1])
            eng._active_page = tab0
            x11_win = {"title": "Unsaved Draft - Google Chrome"}

            async def _fake_x11():
                return x11_win["title"]

            eng._get_x11_active_window_title = _fake_x11  # type: ignore[method-assign]

            # (a) Tab 1 focused while _active_page is Tab 0 -> probe reports Tab 1 tabId, NEVER mutates _active_page!
            p_res = await eng.dispatch({"action": "url", "observe_current": True, "foreground_probe": True})
            self.assertEqual(p_res["exitCode"], 0)
            pr = p_res["result"]
            self.assertIs(eng._active_page, tab0, "Read-only foreground probe must NEVER mutate _active_page")
            self.assertEqual(new_page_calls[0], 0)
            self.assertEqual(tab0.front_calls, 0)
            self.assertEqual(tab1.front_calls, 0)
            self.assertEqual(tab1.url, "https://docs.example.test/draft-unsaved")
            self.assertTrue(pr["foregroundKnown"])
            self.assertTrue(pr["browserFocused"])
            self.assertNotEqual(pr["tabId"], pr["activeTabId"])
            self.assertEqual(pr["url"], "https://docs.example.test/draft-unsaved")

            # (b) Tab 1 has a pending JS dialog -> probe MUST NOT evaluate Tab 1 or dismiss dialog, returns pendingDialogTabIds!
            dlg = _FakeDialog()
            eng._pending_dialogs[tab1] = {"dialog": dlg, "type": "confirm", "message": "Leave unsaved draft?", "defaultValue": ""}
            tab1_evals_before = tab1.eval_calls
            p_dlg = await eng.dispatch({"action": "url", "observe_current": True, "foreground_probe": True})
            self.assertEqual(p_dlg["exitCode"], 0)
            self.assertFalse(p_dlg["result"]["foregroundKnown"])
            self.assertFalse(p_dlg["result"]["browserFocused"])
            self.assertEqual(p_dlg["result"]["foregroundReason"], "pending_dialog")
            self.assertEqual(p_dlg["result"]["pendingDialogTabIds"], [eng._get_page_tab_id(tab1)])
            self.assertFalse(dlg.dismissed)
            self.assertEqual(tab1.eval_calls, tab1_evals_before, "Must NOT evaluate a dialog-blocked tab")
            self.assertIs(eng._active_page, tab0)
            eng._pending_dialogs.clear()

            # (c) Single tab unfocused -> MUST NOT assume 1 tab == focused!
            single_tab = _DualTabPage("https://app.example.test/solo", "Solo", visible=True, focused=False)
            eng._context = _FakeCtx([single_tab])
            eng._active_page = single_tab
            x11_win["title"] = ""
            p_solo = await eng.dispatch({"action": "url", "observe_current": True, "foreground_probe": True})
            self.assertFalse(p_solo["result"]["foregroundKnown"])
            self.assertFalse(p_solo["result"]["browserFocused"])
            self.assertEqual(p_solo["result"]["foregroundReason"], "no_focused_tab")

            # (d) Terminal window in front -> non_browser_window
            single_tab.focused = True
            x11_win["title"] = "Terminal - /workspace"
            p_term = await eng.dispatch({"action": "url", "observe_current": True, "foreground_probe": True})
            self.assertFalse(p_term["result"]["foregroundKnown"])
            self.assertFalse(p_term["result"]["browserFocused"])
            self.assertEqual(p_term["result"]["foregroundReason"], "non_browser_window")

            # (e) Disconnected browser -> NEVER connects or creates pages on foreground_probe!
            connect_calls = [0]
            eng_disc = BrowserEngine()

            async def _forbid_connect():
                connect_calls[0] += 1
                raise AssertionError("foreground_probe must not wake/connect browser")

            eng_disc._ensure_connected = _forbid_connect  # type: ignore[method-assign]
            p_disc = await eng_disc.dispatch({"action": "url", "observe_current": True, "foreground_probe": True})
            self.assertEqual(connect_calls[0], 0)
            self.assertFalse(p_disc["result"]["foregroundKnown"])
            self.assertEqual(p_disc["result"]["foregroundReason"], "browser_disconnected")

            # (f) P0-1: Two focused tabs both titled "Work" (same title, tied score) -> MUST return foregroundKnown: False!
            amb_tab0 = _DualTabPage("https://app.example.test/work-a", "Work", visible=True, focused=True)
            amb_tab1 = _DualTabPage("https://app.example.test/work-b", "Work", visible=True, focused=True)
            eng_amb = BrowserEngine()
            eng_amb._browser = _FakeBrowser(True)
            eng_amb._context = _FakeCtx([amb_tab0, amb_tab1])
            eng_amb._active_page = amb_tab0

            async def _amb_x11():
                return "Work - Google Chrome"

            eng_amb._get_x11_active_window_title = _amb_x11  # type: ignore[method-assign]
            p_amb = await eng_amb.dispatch({"action": "url", "observe_current": True, "foreground_probe": True})
            self.assertEqual(p_amb["exitCode"], 0)
            self.assertFalse(p_amb["result"]["foregroundKnown"])
            self.assertFalse(p_amb["result"]["browserFocused"])
            self.assertEqual(p_amb["result"]["foregroundReason"], "ambiguous_focus")

            # (g) P0-1: Atomic protected `open` (`expectedTabId` + `requireSafeNavigation`) rejects post-probe
            #     tab switch OR confirm dialog with ZERO navigation (`goto_calls == []`) and ZERO dialog dismiss!
            prot_tab0 = _DualTabPage("https://app.example.test/work", "Work", visible=False, focused=False)
            prot_tab1 = _DualTabPage("https://docs.example.test/unsaved", "Unsaved", visible=True, focused=True)
            eng_prot = BrowserEngine()
            eng_prot._browser = _FakeBrowser(True)
            eng_prot._context = _FakeCtx([prot_tab0, prot_tab1])
            eng_prot._active_page = prot_tab0
            prot_tab0_id = eng_prot._get_page_tab_id(prot_tab0)
            prot_x11 = {"title": "Unsaved - Google Chrome"}

            async def _prot_x11():
                return prot_x11["title"]

            eng_prot._get_x11_active_window_title = _prot_x11  # type: ignore[method-assign]
            # Tab switched to prot_tab1 after probe -> ZERO goto, ZERO dismiss!
            res_sw = await eng_prot.dispatch({
                "action": "open",
                "url": "https://app.example.test/work",
                "expectedTabId": prot_tab0_id,
                "requireSafeNavigation": True,
            })
            self.assertEqual(res_sw["exitCode"], 1)
            self.assertEqual(res_sw["result"]["errorCategory"], "cross_tab_guard")
            self.assertEqual(prot_tab0.goto_calls, [])
            self.assertEqual(prot_tab1.goto_calls, [])

            # Confirm dialog appears on prot_tab0 -> ZERO goto, ZERO dialog dismiss!
            prot_tab0.visible, prot_tab0.focused = True, True
            prot_tab1.visible, prot_tab1.focused = False, False
            prot_x11["title"] = "Work - Google Chrome"
            prot_dlg = _FakeDialog()
            eng_prot._pending_dialogs[prot_tab0] = {
                "dialog": prot_dlg, "type": "confirm", "message": "Unsaved changes?", "defaultValue": "",
            }
            res_dlg = await eng_prot.dispatch({
                "action": "open",
                "url": "https://app.example.test/work",
                "expectedTabId": prot_tab0_id,
                "requireSafeNavigation": True,
            })
            self.assertEqual(res_dlg["exitCode"], 1)
            self.assertEqual(res_dlg["result"]["errorCategory"], "cross_tab_guard")
            self.assertEqual(prot_tab0.goto_calls, [])
            self.assertEqual(prot_tab0.front_calls, 0)
            self.assertFalse(prot_dlg.dismissed, "Protected open must NEVER dismiss pending confirm dialog")
            eng_prot._pending_dialogs.clear()

            # (g2) P0-1: User switches focus to tab1 DURING title() read in protected open ->
            #      post-title live re-verification on bound target_page rejects with 0 goto / 0 bring_to_front / 0 dismiss!
            class _SwitchDuringTitlePage(_DualTabPage):
                def __init__(self, url, title, peer_ref, **kw):
                    super().__init__(url, title, **kw)
                    self._peer_ref = peer_ref

                async def title(self):
                    # Simulate user switching focus to tab1 right while title() is awaited!
                    self.focused = False
                    self._peer_ref[0].focused = True
                    return self._title

            peer_holder: list[Any] = [None]
            race_tab0 = _SwitchDuringTitlePage("https://app.example.test/work", "Work", peer_holder, visible=True, focused=True)
            race_tab1 = _DualTabPage("https://docs.example.test/unsaved", "Other", visible=True, focused=True)
            peer_holder[0] = race_tab1
            eng_race = BrowserEngine()
            eng_race._browser = _FakeBrowser(True)
            eng_race._context = _FakeCtx([race_tab0, race_tab1])
            eng_race._active_page = race_tab0
            race_tab0_id = eng_race._get_page_tab_id(race_tab0)

            async def _race_x11():
                return "Work - Google Chrome"

            eng_race._get_x11_active_window_title = _race_x11  # type: ignore[method-assign]
            res_race = await eng_race.dispatch({
                "action": "open",
                "url": "https://app.example.test/work",
                "expectedTabId": race_tab0_id,
                "requireSafeNavigation": True,
            })
            self.assertEqual(res_race["exitCode"], 1)
            self.assertIn(res_race["result"]["errorCategory"], ("cross_tab_guard", "foreground_uncertain"))
            self.assertEqual(race_tab0.goto_calls, [])
            self.assertEqual(race_tab1.goto_calls, [])
            self.assertEqual(race_tab0.front_calls, 0)
            self.assertEqual(race_tab1.front_calls, 0)

            # (g3) P0-1: Protected open hitting Target closed MUST NOT create a new tab / retry!
            class _ClosedGotoPage(_DualTabPage):
                async def goto(self, url, **_kw):
                    self.goto_calls.append(url)
                    raise RuntimeError("Target closed")

            tc_tab = _ClosedGotoPage("https://app.example.test/work", "Work", visible=True, focused=True)
            tc_new_pages = [0]

            class _TcCtx(_FakeCtx):
                async def new_page(self):
                    tc_new_pages[0] += 1
                    return _DualTabPage("about:blank", "")

            eng_tc = BrowserEngine()
            eng_tc._browser = _FakeBrowser(True)
            eng_tc._context = _TcCtx([tc_tab])
            eng_tc._active_page = tc_tab
            tc_tab_id = eng_tc._get_page_tab_id(tc_tab)
            eng_tc._get_x11_active_window_title = _race_x11  # type: ignore[method-assign]
            res_tc = await eng_tc.dispatch({
                "action": "open",
                "url": "https://app.example.test/work",
                "expectedTabId": tc_tab_id,
                "requireSafeNavigation": True,
            })
            self.assertEqual(res_tc["exitCode"], 1)
            self.assertEqual(len(tc_tab.goto_calls), 1, "Protected open must attempt goto on original tab exactly once (0 replay)")
            self.assertIn("Target closed", str(res_tc["result"].get("error") or ""), "Must preserve literal Target closed error")
            self.assertEqual(tc_new_pages[0], 0, "Protected open hitting Target closed must NEVER create a new tab")
            self.assertEqual(tc_tab.front_calls, 0)

            # (g4) P0-1: `tabs` with foreground_probe when browser has 0 pages (or disconnected) -> ZERO new_page / ZERO connect!
            empty_new_pages = [0]

            class _EmptyCtx(_FakeCtx):
                async def new_page(self):
                    empty_new_pages[0] += 1
                    return _DualTabPage("about:blank", "")

            eng_empty_tabs = BrowserEngine()
            eng_empty_tabs._browser = _FakeBrowser(True)
            eng_empty_tabs._context = _EmptyCtx([])
            res_empty_tabs = await eng_empty_tabs.dispatch({"action": "tabs", "foreground_probe": True})
            self.assertEqual(res_empty_tabs["exitCode"], 0)
            self.assertEqual(empty_new_pages[0], 0, "tabs with foreground_probe must NEVER create pages when 0 pages exist")
            self.assertEqual(res_empty_tabs["result"]["tabs"], [])
            self.assertFalse(res_empty_tabs["result"]["foregroundKnown"])

            # (g5) P0-1: Non-target pages probed FIRST, target_page LAST -> focus switch to t2 while waiting on slow t3
            #      MUST be caught by final t1 probe (0 goto, 0 dismiss)!
            class _SlowPeerPage(_DualTabPage):
                def __init__(self, url, title, on_probe, **kw):
                    super().__init__(url, title, **kw)
                    self._on_probe = on_probe

                async def evaluate(self, script, *args):
                    if "visibilityState" in str(script):
                        await asyncio.sleep(0.02)
                        self._on_probe()
                    return await super().evaluate(script, *args)

            sw_t1 = _DualTabPage("https://app.example.test/work", "Work", visible=True, focused=True)
            sw_t2 = _DualTabPage("https://docs.example.test/other", "Other", visible=False, focused=False)

            def _switch_during_t3():
                sw_t1.focused = False
                sw_t2.focused = True
                sw_t2.visible = True

            sw_t3 = _SlowPeerPage("https://bg.example.test/slow", "Slow", _switch_during_t3, visible=False, focused=False)
            eng_slow_peer = BrowserEngine()
            eng_slow_peer._browser = _FakeBrowser(True)
            eng_slow_peer._context = _FakeCtx([sw_t1, sw_t2, sw_t3])
            eng_slow_peer._active_page = sw_t1
            sw_t1_id = eng_slow_peer._get_page_tab_id(sw_t1)
            eng_slow_peer._get_x11_active_window_title = _race_x11  # type: ignore[method-assign]
            res_slow_peer = await eng_slow_peer.dispatch({
                "action": "open",
                "url": "https://app.example.test/work",
                "expectedTabId": sw_t1_id,
                "requireSafeNavigation": True,
            })
            self.assertEqual(res_slow_peer["exitCode"], 1)
            self.assertIn(res_slow_peer["result"]["errorCategory"], ("cross_tab_guard", "foreground_uncertain"))
            self.assertEqual(sw_t1.goto_calls, [])
            self.assertEqual(sw_t2.goto_calls, [])

            # (g7) P0-1: Focus switch `t1 -> t2` AND newly spawned focused `t3` DURING the 2nd `control_check` wait
            #      (while `control_check` still returns authorized!) MUST BOTH be rejected by post-control_check live scan
            #      against original `initial_page_ids` baseline -> 0 goto, 0 dismiss, 0 bring_to_front!
            cc_t1 = _DualTabPage("https://app.example.test/work", "Work", visible=True, focused=True)
            cc_t2 = _DualTabPage("https://docs.example.test/other", "Other", visible=False, focused=False)
            eng_cc_sw = BrowserEngine()
            eng_cc_sw._browser = _FakeBrowser(True)
            eng_cc_sw._context = _FakeCtx([cc_t1, cc_t2])
            eng_cc_sw._active_page = cc_t1
            cc_t1_id = eng_cc_sw._get_page_tab_id(cc_t1)
            eng_cc_sw._get_x11_active_window_title = _race_x11  # type: ignore[method-assign]
            cc_calls_sw = [0]

            async def _cc_switch_on_second(_rev):
                cc_calls_sw[0] += 1
                if cc_calls_sw[0] == 2:
                    await asyncio.sleep(0.01)
                    # Focus switches t1 -> t2 during 2nd control_check, while control_check still returns authorized!
                    cc_t1.focused = False
                    cc_t2.focused = True
                    cc_t2.visible = True

            res_cc_sw = await eng_cc_sw.dispatch(
                {
                    "action": "open",
                    "url": "https://app.example.test/work",
                    "expectedTabId": cc_t1_id,
                    "requireSafeNavigation": True,
                },
                control_check=_cc_switch_on_second,
                revision=7,
            )
            self.assertEqual(cc_calls_sw[0], 2)
            self.assertEqual(res_cc_sw["exitCode"], 1)
            self.assertIn(res_cc_sw["result"]["errorCategory"], ("cross_tab_guard", "foreground_uncertain"))
            self.assertEqual(cc_t1.goto_calls, [])
            self.assertEqual(cc_t2.goto_calls, [])
            self.assertEqual(cc_t1.front_calls, 0)
            self.assertEqual(cc_t2.front_calls, 0)

            # Second negative case: a newly spawned focused `t3` (with NO dialog!) appears DURING 2nd `control_check` wait
            # (while `control_check` returns authorized!) — must NOT be absorbed into verified baseline -> 0 goto, 0 bring_to_front!
            cc2_t1 = _DualTabPage("https://app.example.test/work", "Work", visible=True, focused=True)
            cc2_t2 = _DualTabPage("https://docs.example.test/other", "Other", visible=False, focused=False)
            cc2_t3 = _DualTabPage("https://bank.example.test/pay", "Pay", visible=True, focused=True)
            cc2_ctx = _FakeCtx([cc2_t1, cc2_t2])
            eng_cc_t3 = BrowserEngine()
            eng_cc_t3._browser = _FakeBrowser(True)
            eng_cc_t3._context = cc2_ctx
            eng_cc_t3._active_page = cc2_t1
            cc2_t1_id = eng_cc_t3._get_page_tab_id(cc2_t1)
            eng_cc_t3._get_x11_active_window_title = _race_x11  # type: ignore[method-assign]
            cc_calls_t3 = [0]

            async def _cc_spawn_t3_on_second(_rev):
                cc_calls_t3[0] += 1
                if cc_calls_t3[0] == 2:
                    await asyncio.sleep(0.01)
                    # Pure new focused t3 (NO dialog!) appears during 2nd control_check, while control_check still returns authorized!
                    cc2_ctx.pages.append(cc2_t3)

            res_cc_t3 = await eng_cc_t3.dispatch(
                {
                    "action": "open",
                    "url": "https://app.example.test/work",
                    "expectedTabId": cc2_t1_id,
                    "requireSafeNavigation": True,
                },
                control_check=_cc_spawn_t3_on_second,
                revision=8,
            )
            self.assertEqual(cc_calls_t3[0], 2)
            self.assertEqual(res_cc_t3["exitCode"], 1)
            self.assertEqual(res_cc_t3["result"]["errorCategory"], "cross_tab_guard")
            self.assertEqual(cc2_t1.goto_calls, [])
            self.assertEqual(cc2_t2.goto_calls, [])
            self.assertEqual(cc2_t3.goto_calls, [])
            self.assertEqual(cc2_t1.front_calls, 0)
            self.assertEqual(cc2_t3.front_calls, 0)

            # Third negative case: confirm dialog pops on peer tab DURING 2nd `control_check` wait -> 0 goto, 0 dismiss, 0 bring_to_front!
            cc3_t1 = _DualTabPage("https://app.example.test/work", "Work", visible=True, focused=True)
            cc3_t2 = _DualTabPage("https://docs.example.test/other", "Other", visible=False, focused=False)
            cc3_dlg = _FakeDialog()
            eng_cc_dlg = BrowserEngine()
            eng_cc_dlg._browser = _FakeBrowser(True)
            eng_cc_dlg._context = _FakeCtx([cc3_t1, cc3_t2])
            eng_cc_dlg._active_page = cc3_t1
            cc3_t1_id = eng_cc_dlg._get_page_tab_id(cc3_t1)
            eng_cc_dlg._get_x11_active_window_title = _race_x11  # type: ignore[method-assign]
            cc_calls_dlg = [0]

            async def _cc_pop_dialog_on_second(_rev):
                cc_calls_dlg[0] += 1
                if cc_calls_dlg[0] == 2:
                    await asyncio.sleep(0.01)
                    eng_cc_dlg._pending_dialogs[cc3_t2] = {"dialog": cc3_dlg, "type": "confirm", "message": "Keep?"}

            res_cc_dlg = await eng_cc_dlg.dispatch(
                {
                    "action": "open",
                    "url": "https://app.example.test/work",
                    "expectedTabId": cc3_t1_id,
                    "requireSafeNavigation": True,
                },
                control_check=_cc_pop_dialog_on_second,
                revision=9,
            )
            self.assertEqual(cc_calls_dlg[0], 2)
            self.assertEqual(res_cc_dlg["exitCode"], 1)
            self.assertEqual(res_cc_dlg["result"]["errorCategory"], "cross_tab_guard")
            self.assertEqual(cc3_t1.goto_calls, [])
            self.assertEqual(cc3_t2.goto_calls, [])
            self.assertEqual(cc3_dlg.dismissed, 0)
            self.assertEqual(cc3_t1.front_calls, 0)
            self.assertEqual(cc3_t2.front_calls, 0)

            # (g8) P0-1 Python 3.11 fallback (no asyncio.Task eager_start):
            # Force asyncio.Task(..., eager_start=True) to raise TypeError just like Python 3.11,
            # and schedule an external event-loop callback right before `create_task` switches focus `t1 -> t2`
            # (WITHOUT changing `_active_page` or page set). Final scan inside `_protected_goto_coro` catches it!
            py311_t1 = _DualTabPage("https://app.example.test/work", "Work", visible=True, focused=True)
            py311_t2 = _DualTabPage("https://docs.example.test/other", "Other", visible=False, focused=False)
            eng_py311 = BrowserEngine()
            eng_py311._browser = _FakeBrowser(True)
            eng_py311._context = _FakeCtx([py311_t1, py311_t2])
            eng_py311._active_page = py311_t1
            py311_t1_id = eng_py311._get_page_tab_id(py311_t1)
            eng_py311._get_x11_active_window_title = _race_x11  # type: ignore[method-assign]
            orig_task_cls = asyncio.Task
            py311_fallback_hit = [0]

            def _py311_task_stub(*t_args, **t_kwargs):
                if "eager_start" in t_kwargs:
                    py311_fallback_hit[0] += 1

                    def _ext_switch():
                        py311_t1.focused = False
                        py311_t2.focused = True
                        py311_t2.visible = True

                    asyncio.get_running_loop().call_soon(_ext_switch)
                    raise TypeError("Task.__init__() got an unexpected keyword argument 'eager_start'")
                return orig_task_cls(*t_args, **t_kwargs)

            asyncio.Task = _py311_task_stub  # type: ignore[misc]
            try:
                res_py311 = await eng_py311.dispatch({
                    "action": "open",
                    "url": "https://app.example.test/work",
                    "expectedTabId": py311_t1_id,
                    "requireSafeNavigation": True,
                })
            finally:
                asyncio.Task = orig_task_cls  # type: ignore[misc]
            self.assertEqual(py311_fallback_hit[0], 1, "Must exercise Python 3.11 no-eager_start fallback path")
            self.assertEqual(res_py311["exitCode"], 1)
            self.assertIn(res_py311["result"]["errorCategory"], ("cross_tab_guard", "foreground_uncertain"))
            self.assertEqual(py311_t1.goto_calls, [])
            self.assertEqual(py311_t2.goto_calls, [])
            self.assertEqual(py311_t1.front_calls, 0)
            self.assertEqual(py311_t2.front_calls, 0)

            # (g9) P0-1: Slow peer probe takeover (focus UNCHANGED on t1, server delays detach!) ->
            #      BOTH (a) control_check re-verification after slow peer probe AND (b) immediate push revocation
            #      (`notify_control_state("user", rev)`) mid-await MUST return exitCode=125 / handoff=True with 0 goto!
            tk_t1 = _DualTabPage("https://app.example.test/work", "Work", visible=True, focused=True)
            tk_taken_over = [False]

            def _trigger_takeover_no_detach():
                tk_taken_over[0] = True

            tk_t2 = _SlowPeerPage(
                "https://bg.example.test/slow",
                "Slow",
                _trigger_takeover_no_detach,
                visible=False,
                focused=False,
            )
            eng_tk = BrowserEngine()
            eng_tk._browser = _FakeBrowser(True)
            eng_tk._context = _FakeCtx([tk_t1, tk_t2])
            eng_tk._active_page = tk_t1
            tk_t1_id = eng_tk._get_page_tab_id(tk_t1)
            eng_tk._get_x11_active_window_title = _race_x11  # type: ignore[method-assign]
            tk_cc_calls = [0]

            async def _tk_control_check(_rev):
                tk_cc_calls[0] += 1
                if tk_taken_over[0]:
                    raise HandoffInterrupted("Desktop is currently under human control.")

            res_tk = await eng_tk.dispatch(
                {
                    "action": "open",
                    "url": "https://app.example.test/work",
                    "expectedTabId": tk_t1_id,
                    "requireSafeNavigation": True,
                },
                control_check=_tk_control_check,
                revision=10,
            )
            self.assertEqual(tk_cc_calls[0], 2, "Must re-verify control_check after slow peer probe")
            self.assertEqual(res_tk["exitCode"], 125)
            self.assertTrue(res_tk.get("handoff"))
            self.assertEqual(tk_t1.goto_calls, [])
            self.assertEqual(tk_t2.goto_calls, [])
            self.assertEqual(tk_t1.front_calls, 0)

            class _HangingPeerPage(_DualTabPage):
                async def evaluate(self, script, *args):
                    if "visibilityState" in str(script):
                        await asyncio.sleep(5.0)
                    return await super().evaluate(script, *args)

            push_t1 = _DualTabPage("https://app.example.test/work", "Work", visible=True, focused=True)
            push_t2 = _HangingPeerPage("https://bg.example.test/hang", "Hang", visible=False, focused=False)
            eng_push = BrowserEngine()
            eng_push._browser = _FakeBrowser(True)
            eng_push._context = _FakeCtx([push_t1, push_t2])
            eng_push._active_page = push_t1
            push_t1_id = eng_push._get_page_tab_id(push_t1)
            eng_push._get_x11_active_window_title = _race_x11  # type: ignore[method-assign]

            async def _allow_cc(_rev):
                return None

            async def _push_revoke_soon():
                await asyncio.sleep(0.03)
                eng_push.notify_control_state("user", 12)

            t0_push = time.monotonic()
            revoke_driver = asyncio.create_task(_push_revoke_soon())
            res_push = await eng_push.dispatch(
                {
                    "action": "open",
                    "url": "https://app.example.test/work",
                    "expectedTabId": push_t1_id,
                    "requireSafeNavigation": True,
                },
                control_check=_allow_cc,
                revision=11,
            )
            await revoke_driver
            self.assertLess(time.monotonic() - t0_push, 1.0, "Push revocation must abort hanging probe immediately")
            self.assertEqual(res_push["exitCode"], 125)
            self.assertTrue(res_push.get("handoff"))
            self.assertEqual(push_t1.goto_calls, [])
            self.assertEqual(push_t1.front_calls, 0)

            # (g10) P0-1 REAL `AutomationDaemon.dispatch_rpc` concurrent test:
            #       `browser.execute` holds `browser._lock` during a slow peer probe while `control.sync`
            #       bypasses `browser._lock` and immediately revokes the in-flight revision -> exitCode=125, handoff=True, 0 goto!
            #       (Deleting `control.sync` in daemon.py MUST cause this test to fail!)
            rpc_t1 = _DualTabPage("https://app.example.test/work", "Work", visible=True, focused=True)
            rpc_peer_entered = asyncio.Event()

            class _RpcSlowPeer(_DualTabPage):
                async def evaluate(self, script, *args):
                    if "visibilityState" in str(script):
                        rpc_peer_entered.set()
                        await asyncio.sleep(5.0)
                    return await super().evaluate(script, *args)

            rpc_t2 = _RpcSlowPeer("https://bg.example.test/rpc-hang", "Hang", visible=False, focused=False)
            rpc_eng = BrowserEngine()
            rpc_eng._browser = _FakeBrowser(True)
            rpc_eng._context = _FakeCtx([rpc_t1, rpc_t2])
            rpc_eng._active_page = rpc_t1
            rpc_t1_id = rpc_eng._get_page_tab_id(rpc_t1)
            rpc_eng._get_x11_active_window_title = _race_x11  # type: ignore[method-assign]

            class _AllowControlClient:
                async def verify(self, _rev=None):
                    return None

            with tempfile.TemporaryDirectory() as rpc_td:
                daemon_inst = AutomationDaemon(
                    socket_path=Path(rpc_td) / "a.sock",
                    control_sock_path=Path(rpc_td) / "c.sock",
                )
                daemon_inst.browser = rpc_eng
                daemon_inst.control_client = _AllowControlClient()  # type: ignore[assignment]
                exec_rpc_task = asyncio.create_task(
                    daemon_inst.dispatch_rpc({
                        "jsonrpc": "2.0",
                        "id": 101,
                        "method": "browser.execute",
                        "params": {
                            "revision": 20,
                            "args": {
                                "action": "open",
                                "url": "https://app.example.test/work",
                                "expectedTabId": rpc_t1_id,
                                "requireSafeNavigation": True,
                            },
                        },
                    })
                )
                await asyncio.wait_for(rpc_peer_entered.wait(), timeout=1.0)
                self.assertTrue(rpc_eng._lock.locked(), "browser._lock must be held during slow peer probe")
                sync_rpc_resp = await asyncio.wait_for(
                    daemon_inst.dispatch_rpc({
                        "jsonrpc": "2.0",
                        "id": 102,
                        "method": "control.sync",
                        "params": {"control": "user", "revision": 21},
                    }),
                    timeout=1.0,
                )
                self.assertEqual(sync_rpc_resp["result"], {"ok": True})
                exec_rpc_resp = await asyncio.wait_for(exec_rpc_task, timeout=1.0)
                self.assertEqual(exec_rpc_resp["result"]["exitCode"], 125)
                self.assertTrue(exec_rpc_resp["result"].get("handoff"))
                self.assertEqual(rpc_t1.goto_calls, [])
                self.assertEqual(rpc_t1.front_calls, 0)

            # (g11) P0-1 Pre-goto real `dialog` event on target page during slow peer probe ->
            #       MUST cancel & drain verification cleanly, return cross_tab_guard (NEVER open.ok=True!),
            #       NEVER leave a paused task, AND dismissing the dialog right after STILL performs ZERO goto!
            dlg_events_t1: dict[str, Any] = {}

            class _DialogEmitterPage(_DualTabPage):
                def on(self, event_name, fn):
                    dlg_events_t1[event_name] = fn

            pre_dlg_obj = _FakeDialog()
            pre_dlg_t1 = _DialogEmitterPage("https://app.example.test/work", "Work", visible=True, focused=True)
            pre_dlg_peer_started = asyncio.Event()

            class _PreDlgSlowPeer(_DualTabPage):
                async def evaluate(self, script, *args):
                    if "visibilityState" in str(script):
                        pre_dlg_peer_started.set()
                        await asyncio.sleep(2.0)
                    return await super().evaluate(script, *args)

            pre_dlg_t2 = _PreDlgSlowPeer("https://bg.example.test/peer", "Peer", visible=False, focused=False)
            eng_predlg = BrowserEngine()
            eng_predlg._browser = _FakeBrowser(True)
            eng_predlg._context = _FakeCtx([pre_dlg_t1, pre_dlg_t2])
            eng_predlg._active_page = pre_dlg_t1
            pre_dlg_t1_id = eng_predlg._get_page_tab_id(pre_dlg_t1)
            eng_predlg._get_x11_active_window_title = _race_x11  # type: ignore[method-assign]

            async def _fire_real_dialog_during_scan():
                await asyncio.wait_for(pre_dlg_peer_started.wait(), timeout=1.0)
                # Fire real `dialog` listener on target page while pre-goto verification is awaiting slow peer!
                dlg_events_t1["dialog"](pre_dlg_obj)

            dlg_driver = asyncio.create_task(_fire_real_dialog_during_scan())
            res_predlg = await eng_predlg.dispatch({
                "action": "open",
                "url": "https://app.example.test/work",
                "expectedTabId": pre_dlg_t1_id,
                "requireSafeNavigation": True,
            })
            await dlg_driver
            self.assertEqual(res_predlg["exitCode"], 1, f"Pre-goto dialog must NOT return open.ok=true: {res_predlg}")
            self.assertEqual(res_predlg["result"]["errorCategory"], "cross_tab_guard")
            self.assertEqual(eng_predlg._dialog_paused_tasks.get(pre_dlg_t1, []), [], "Pre-goto dialog must NEVER track paused nav task")
            self.assertEqual(pre_dlg_t1.goto_calls, [])
            self.assertEqual(pre_dlg_obj.dismissed, 0)
            # Now handle/dismiss the pending dialog -> MUST still keep 0 goto!
            res_dismiss = await eng_predlg.dispatch({"action": "dialog", "accept": False})
            self.assertEqual(res_dismiss["exitCode"], 0)
            self.assertEqual(pre_dlg_obj.dismissed, 1)
            self.assertEqual(pre_dlg_t1.goto_calls, [], "Dismissing dialog after aborted pre-goto must still perform 0 goto!")

            # (g12) P0-1 Revocation priority over dialog in the SAME tick:
            #       when BOTH dialog AND takeover revocation fire together, MUST return exitCode=125 (handoff=True), NEVER swallowed!
            race_dlg_handlers: dict[str, Any] = {}

            class _SameTickDlgPage(_DualTabPage):
                def on(self, event_name, fn):
                    race_dlg_handlers[event_name] = fn

            st_t1 = _SameTickDlgPage("https://app.example.test/work", "Work", visible=True, focused=True)
            st_peer_started = asyncio.Event()

            class _StSlowPeer(_DualTabPage):
                async def evaluate(self, script, *args):
                    if "visibilityState" in str(script):
                        st_peer_started.set()
                        await asyncio.sleep(2.0)
                    return await super().evaluate(script, *args)

            st_t2 = _StSlowPeer("https://bg.example.test/peer", "Peer", visible=False, focused=False)
            eng_st = BrowserEngine()
            eng_st._browser = _FakeBrowser(True)
            eng_st._context = _FakeCtx([st_t1, st_t2])
            eng_st._active_page = st_t1
            st_t1_id = eng_st._get_page_tab_id(st_t1)
            eng_st._get_x11_active_window_title = _race_x11  # type: ignore[method-assign]

            async def _fire_dialog_and_revoke_same_tick():
                await asyncio.wait_for(st_peer_started.wait(), timeout=1.0)
                race_dlg_handlers["dialog"](_FakeDialog())
                eng_st.notify_control_state("user", 31)

            st_driver = asyncio.create_task(_fire_dialog_and_revoke_same_tick())
            res_st = await eng_st.dispatch(
                {
                    "action": "open",
                    "url": "https://app.example.test/work",
                    "expectedTabId": st_t1_id,
                    "requireSafeNavigation": True,
                },
                control_check=_allow_cc,
                revision=30,
            )
            await st_driver
            self.assertEqual(res_st["exitCode"], 125, f"Revocation MUST take precedence over same-tick dialog: {res_st}")
            self.assertTrue(res_st.get("handoff"))
            self.assertEqual(st_t1.goto_calls, [])

            # (g6) P0-1: Multi-focus read-title branch where another tab pops a confirm dialog DURING final focus await ->
            #      post-await synchronous pending_dialog check rejects with cross_tab_guard (0 goto, 0 dismiss)!
            post_dlg = _FakeDialog()
            mf_t1 = _DualTabPage("https://app.example.test/work", "Work", visible=True, focused=True)
            mf_t2_probe_calls = [0]

            class _DialogOnSecondProbePage(_DualTabPage):
                async def evaluate(self, script, *args):
                    if "visibilityState" in str(script):
                        mf_t2_probe_calls[0] += 1
                        if mf_t2_probe_calls[0] >= 2:
                            self.focused = False
                            eng_mf._pending_dialogs[self] = {
                                "dialog": post_dlg, "type": "confirm", "message": "Save?", "defaultValue": "",
                            }
                    return await super().evaluate(script, *args)

            mf_t2 = _DialogOnSecondProbePage("https://docs.example.test/draft", "Draft", visible=True, focused=True)
            eng_mf = BrowserEngine()
            eng_mf._browser = _FakeBrowser(True)
            eng_mf._context = _FakeCtx([mf_t1, mf_t2])
            eng_mf._active_page = mf_t1
            mf_t1_id = eng_mf._get_page_tab_id(mf_t1)
            eng_mf._get_x11_active_window_title = _race_x11  # type: ignore[method-assign]
            res_mf = await eng_mf.dispatch({
                "action": "open",
                "url": "https://app.example.test/work",
                "expectedTabId": mf_t1_id,
                "requireSafeNavigation": True,
            })
            self.assertEqual(res_mf["exitCode"], 1)
            self.assertEqual(res_mf["result"]["errorCategory"], "cross_tab_guard")
            self.assertEqual(mf_t1.goto_calls, [])
            self.assertFalse(post_dlg.dismissed)

            # (g7) P0-1: Strict boolean probe flags in Python (matching Node === true):
            #      non-bool "true"/"false" MUST NOT enter _probe_foreground_readonly!
            connect_str_calls = [0]
            eng_bool_chk = BrowserEngine()

            async def _mark_connect_called():
                connect_str_calls[0] += 1
                raise RuntimeError("not connected")

            eng_bool_chk._ensure_connected = _mark_connect_called  # type: ignore[method-assign]
            for non_bool_args in (
                {"action": "url", "foreground_probe": "true"},
                {"action": "url", "observe_current": "true"},
                {"action": "url", "observe_current": "false"},
            ):
                connect_str_calls[0] = 0
                r_nb = await eng_bool_chk.dispatch(non_bool_args)
                self.assertEqual(r_nb["exitCode"], 1)
                self.assertEqual(connect_str_calls[0], 1, f"Non-bool {non_bool_args} must NOT be treated as pure read-only probe")

            # (h) P0-9: Real BrowserEngine snapshot line 1, elements[].href, excerpt, read text, AND mixed #code=PRIVATE?x=1!
            class _SnapPage(_DualTabPage):
                def __init__(self):
                    super().__init__(
                        "https://u:p@example.test/callback?code=PRIVATE&ok=1#code=FRAGPRIV?x=1",
                        "Callback",
                        visible=True,
                        focused=True,
                    )
                    self.main_frame = self
                    self.frames = [self]

                def is_detached(self):
                    return False

                async def evaluate(self, script, *args):
                    if "documentId" in str(script) or "querySelectorAll" in str(script):
                        return {
                            "epoch": 1,
                            "documentId": "doc_snap_1",
                            "viewport": {"width": 1280, "height": 800},
                            "elements": [
                                {
                                    "ref": 1,
                                    "tag": "a",
                                    "role": "link",
                                    "name": "Continue https://u:p@example.test/n#code=NAMEPRIV?x=1",
                                    "href": "https://a:b@example.test/" + ("p" * 130) + "/next?secret=LSEC&ok=2#code=HREFPRIV?y=1",
                                }
                            ],
                            "excerpt": "Visit https://u:p@example.test/cb#code=EXCERPTPRIV?x=1&ok=3 now",
                        }
                    if "innerText" in str(script):
                        return "Body URL: https://u:p@example.test/body#code=BODYPRIV?x=1&ok=4"
                    return await super().evaluate(script, *args)

            snap_page = _SnapPage()
            eng_snap = BrowserEngine()
            eng_snap._browser = _FakeBrowser(True)
            eng_snap._context = _FakeCtx([snap_page])
            eng_snap._active_page = snap_page
            snap_res = await eng_snap.dispatch({"action": "snapshot"})
            self.assertEqual(snap_res["exitCode"], 0)
            snap_text = snap_res["result"]["snapshot"]
            first_line = snap_text.splitlines()[0]
            self.assertIn("https://example.test/callback?code=REDACTED&ok=1#code=REDACTED?x=1", first_line)
            snap_json = json.dumps(snap_res["result"], ensure_ascii=False)
            for leaked in ("u:p", "a:b", "PRIVATE", "FRAGPRIV", "NAMEPRIV", "LSEC", "HREFPRIV", "EXCERPTPRIV"):
                self.assertNotIn(leaked, snap_json, f"snapshot output leaked {leaked}")
            self.assertIn("ok=3", snap_res["result"]["excerpt"])

            read_res = await eng_snap.dispatch({"action": "read"})
            self.assertEqual(read_res["exitCode"], 0)
            self.assertIn("https://example.test/body#code=REDACTED?x=1&ok=4", read_res["result"]["text"])
            self.assertNotIn("BODYPRIV", read_res["result"]["text"])
            self.assertNotIn("u:p", read_res["result"]["text"])

            # (h2) P0-9: Sanitize-before-truncate boundary (`read(max_chars=500)` with 479 'x' + ' ' + https://AlphaValue42@example.test/)
            #      (where raw[:500] WOULD contain literal "AlphaValue42" if truncation ran before sanitization!),
            #      ultra-long unclosed boundary URL (>6644 chars) -> "[url_truncated]",
            #      AND malformed port (`https://example.test:bad/x`) NEVER throws ValueError!
            class _BoundaryReadPage(_DualTabPage):
                def __init__(self, text_body: str):
                    super().__init__("https://example.test/page", "Boundary", visible=True, focused=True)
                    self._text_body = text_body

                async def evaluate(self, script, *args):
                    if "innerText" in str(script):
                        limit = int(args[0]) if args else 24_000
                        return self._text_body[:limit]
                    return await super().evaluate(script, *args)

            eng_br = BrowserEngine()
            eng_br._browser = _FakeBrowser(True)
            boundary_page = _BoundaryReadPage(("x" * 479) + " https://AlphaValue42@example.test/path?code=BOUNDPRIV")
            eng_br._context = _FakeCtx([boundary_page])
            eng_br._active_page = boundary_page
            br_res = await eng_br.dispatch({"action": "read", "max_chars": 500})
            self.assertEqual(br_res["exitCode"], 0)
            self.assertEqual(
                br_res["result"]["text"],
                ("x" * 479) + " https://example.test",
                "Expected exact sanitized 500-char prefix after stripping AlphaValue42@ BEFORE slicing",
            )
            self.assertNotIn("AlphaValue", br_res["result"]["text"], "Boundary URL must NOT leak AlphaValue prefix")
            self.assertNotIn("BOUNDPRIV", br_res["result"]["text"])

            # Ultra-long unclosed boundary URL exceeding raw_limit + lookahead -> replaced with [url_truncated], 0 AlphaValue leak!
            unclosed_page = _BoundaryReadPage(
                ("x" * 479) + " https://" + ("AlphaValue42" * 600) + "@example.test/path?code=UNCLOSEDPRIV"
            )
            eng_br._context = _FakeCtx([unclosed_page])
            eng_br._active_page = unclosed_page
            unc_res = await eng_br.dispatch({"action": "read", "max_chars": 500})
            self.assertEqual(unc_res["exitCode"], 0)
            self.assertLessEqual(len(unc_res["result"]["text"]), 500)
            self.assertEqual(unc_res["result"]["text"], ("x" * 479) + " [url_truncated]")
            self.assertNotIn("AlphaValue", unc_res["result"]["text"])

            # SNAPSHOT_COLLECTOR_JS must scrub href BEFORE slicing to 2048!
            self.assertIn("scrubOneUrl(String(node.href).trim()).slice(0, 2048)", SNAPSHOT_COLLECTOR_JS)

            # evaluate.value deep depth-7 nested object + non-scheme URL field + single-quote userinfo
            # + malformed port + depth-35 truncation + cycle + 10,001-string unified node budget -> 0 leaks!
            class _DeepEvalPage(_DualTabPage):
                async def evaluate(self, script, *args):
                    if "DEEP_EVAL" in str(script) or any("DEEP_EVAL" in str(a) for a in args):
                        return {
                            "url": "See https://u:p@example.test/top?code=TOPURLPRIV",
                            "quoteUser": "Contact https://o'neil:p@example.test/cb?code=QUOTPRIV and 'https://o'neil:p@example.test/q?code=WRAPPEDPRIV'",
                            "a": {"b": {"c": {"d": {"e": {"f": {
                                "url": "See https://u:p@example.test/deep7?code=DEEP7PRIV&ok=1",
                                "badPort": "https://u:p@example.test:bad/x?code=BADPORTDEEP",
                            }}}}}}
                        }
                    return await super().evaluate(script, *args)

            deep_eval_page = _DeepEvalPage("https://example.test/", "Deep", visible=True, focused=True)
            eng_br._context = _FakeCtx([deep_eval_page])
            eng_br._active_page = deep_eval_page
            de_res = await eng_br.dispatch({"action": "evaluate", "script": "DEEP_EVAL"})
            self.assertEqual(de_res["exitCode"], 0)
            self.assertEqual(de_res["result"]["value"]["url"], "See https://example.test/top?code=REDACTED")
            self.assertEqual(
                de_res["result"]["value"]["quoteUser"],
                "Contact https://example.test/cb?code=REDACTED and 'https://example.test/q?code=REDACTED'",
            )
            deep_leaf = de_res["result"]["value"]["a"]["b"]["c"]["d"]["e"]["f"]
            self.assertEqual(deep_leaf["url"], "See https://example.test/deep7?code=REDACTED&ok=1")
            self.assertEqual(deep_leaf["badPort"], "https://example.test:bad/x?code=REDACTED")
            de_json = json.dumps(de_res["result"], ensure_ascii=False)
            for leaked in ("u:p", "o'neil", "TOPURLPRIV", "QUOTPRIV", "WRAPPEDPRIV", "DEEP7PRIV", "BADPORTDEEP"):
                self.assertNotIn(leaked, de_json)
            # Over-deep (>32), cyclic, 10,001-string array, AND nested 9,999 sub-arrays (slot pre-deduction invariant:
            # total materialized nodes across the ENTIRE output tree <= 10,000, NEVER 19,998!):
            def _count_tree_nodes(obj) -> int:
                if isinstance(obj, list):
                    return 1 + sum(_count_tree_nodes(it) for it in obj)
                if isinstance(obj, dict):
                    return 1 + sum(_count_tree_nodes(v) for v in obj.values())
                return 1

            wide_10001 = [f"item-{i}" for i in range(10_001)]
            clean_wide = _sanitize_value_urls(wide_10001)
            self.assertLess(len(clean_wide), 10_001, "10,001-string array MUST be truncated within unified 10,000 node budget")
            self.assertLessEqual(_count_tree_nodes(clean_wide), 10_000)
            self.assertEqual(clean_wide[-1], "[truncated]")

            # 9,999 sub-arrays: first contains 9,998 scalars, remaining 9,998 are non-empty OR empty!
            nested_nonempty = [["a"] * 9_998] + [["b"] for _ in range(9_998)]
            clean_nested_ne = _sanitize_value_urls(nested_nonempty)
            self.assertLessEqual(
                _count_tree_nodes(clean_nested_ne),
                10_000,
                f"Nested 9,999 non-empty sub-arrays exceeded 10,000 nodes: {_count_tree_nodes(clean_nested_ne)}",
            )
            self.assertIn("[truncated]", clean_nested_ne)

            nested_mixed_empty = [["a"] * 9_998] + [[] for _ in range(9_998)]
            clean_nested_me = _sanitize_value_urls(nested_mixed_empty)
            self.assertLessEqual(_count_tree_nodes(clean_nested_me), 10_000)
            self.assertEqual(clean_nested_me[0], "[truncated]")
            self.assertEqual(clean_nested_me[1], [])

            nested_two = [["a"] * 9_998, ["b"]]
            clean_nested_two = _sanitize_value_urls(nested_two)
            self.assertLessEqual(_count_tree_nodes(clean_nested_two), 10_000)
            self.assertEqual(clean_nested_two[1], "[truncated]")

            # P0-9: Unified URL sanitizer — Counterexample A (comma-adjacent URL inside url/href/matchedUrl key),
            #       Counterexample B (sensitive query/hash value IS a URL + non-sensitive param with nested URL),
            #       plus single-quoted adjacent spaceless URLs — verified in Python AND JS `_JS_URL_SCRUBBER_HELPERS`!
            adj_raw = "'https://a.test/','https://o'neil:p@example.test/cb?code=PRIVATE'"
            self.assertEqual(
                sanitize_urls_in_text(adj_raw),
                "'https://a.test/','https://example.test/cb?code=REDACTED'",
            )
            ce_a_raw = "https://a.test/,https://o'neil:p@example.test/cb?code=PRIVATE"
            ce_a_eval = _sanitize_value_urls({"url": ce_a_raw, "href": ce_a_raw, "matchedUrl": ce_a_raw})
            for k in ("url", "href", "matchedUrl"):
                self.assertEqual(ce_a_eval[k], "https://a.test/,https://example.test/cb?code=REDACTED")
                self.assertNotIn("o'neil", ce_a_eval[k])
                self.assertNotIn("PRIVATE", ce_a_eval[k])

            # Counterexample B + Round 9 micro-corners (mixed/full encoded nested URLs, paren in sensitive param,
            # and URL recursion depth 4 vs depth 5 fail-closed contrast)!
            depth4_url = (
                "https://a.test/0?next=https://a.test/1?next=https://a.test/2?next="
                "https://a.test/3?next=https://u:p@leaf.test/x?code=LEAF4PRIV"
            )
            depth4_expected = (
                "https://a.test/0?next=https://a.test/1?next=https://a.test/2?next="
                "https://a.test/3?next=https://leaf.test/x?code=REDACTED"
            )
            depth5_url = (
                "https://a.test/0?next=https://a.test/1?next=https://a.test/2?next="
                "https://a.test/3?next=https://a.test/4?next=https://u:p@leaf.test/x?code=LEAF5PRIV"
            )
            depth5_expected = (
                "https://a.test/0?next=https://a.test/1?next=https://a.test/2?next="
                "https://a.test/3?next=https://a.test/4?next=[url_redacted]"
            )
            ce_b_cases = [
                ("https://a.test/cb?token=https://files.test/PRIVATE", "https://a.test/cb?token=REDACTED"),
                ("https://a.test/cb#token=https://files.test/PRIVATE", "https://a.test/cb#token=REDACTED"),
                ("https://a.test/cb?token=https://files.test/PRIVATE&ok=1", "https://a.test/cb?token=REDACTED&ok=1"),
                ("https://a.test/cb?token=(https://files.test/PRIVATE)&ok=1", "https://a.test/cb?token=REDACTED&ok=1"),
                ('https://a.test/cb?token="https://files.test/PRIVATE"&ok=1', "https://a.test/cb?token=REDACTED&ok=1"),
                ('{"a":"https://a.test/cb?token=\\"https://files.test/PRIVATE\\"&ok=1","b":"https://b.test/"}', '{"a":"https://a.test/cb?token=REDACTED&ok=1","b":"https://b.test/"}'),
                ('{"a":"https:\\/\\/a.test\\/?token=PRIVATE"}', '{"a":"https://a.test/?token=REDACTED"}'),
                ('{"a":"see https://a.test/?token=\\"PRIVATE\\""', '{"a":"see https://a.test/?token=REDACTED"'),
                ('{"a":"see https://a.test/?token=\\"PRIVATE', '{"a":"see https://a.test/?token=REDACTED'),
                ('{"a":"see https://a.test/?token=\\\\","b":"https://b.test/"', '{"a":"see https://a.test/?token=REDACTED","b":"https://b.test/"'),
                ('{"n":1e400,"a":"https://a.test/?code=PRIVATE"}', '{"n":null,"a":"https://a.test/?code=REDACTED"}'),
                ('{"n":1e400,"a":"https://a.test/"}', '{"n":null,"a":"https://a.test/"}'),
                ('{"a":"https://a.test/cb?token=SECRET","b":"https://b.test/"}', '{"a":"https://a.test/cb?token=REDACTED","b":"https://b.test/"}'),
                ('{"a":"https://a.test/cb?token=","b":"https://b.test/"}', '{"a":"https://a.test/cb?token=REDACTED","b":"https://b.test/"}'),
                ('{"truncated":"https://a.test/cb?token=\\"https://files.test/PRIVATE\\"&ok=1","b":"https://b.test/"', '{"truncated":"https://a.test/cb?token=REDACTED&ok=1","b":"https://b.test/"'),
                ("https://a.test/x%3Ftoken%3Dhttps%3A%2F%2Fb.test%2FPRIVATE", "https://a.test/x%3Ftoken%3DREDACTED"),
                ("https://a.test/x%3Fhttps%3A%2F%2Fu%3Ap%40b.test%2F", "https://a.test/x%3Fhttps%3A%2F%2Fb.test%2F"),
                ("https://a.test/?https://u:p@b.test/x?code=PRIVATE", "https://a.test/?https://b.test/x?code=REDACTED"),
                ("https://a.test/?https://u:p@b.test/=1", "https://a.test/?https://b.test/=1"),
                ("https://a.test/?https://u:p@b.test/=sk-demo", "https://a.test/?https://b.test/=REDACTED"),
                ("https://a.test/?https%3A%2F%2Fu%3Ap%40b.test%2Fx%3Fcode%3DPRIVATE=sk-demo", "https://a.test/?https%3A%2F%2Fb.test%2Fx%3Fcode%3DREDACTED=REDACTED"),
                (r"https:\/\/a.test\/x\u0020?code\u003dPRIVATE", "[url_redacted]"),
                ("https://a.test/x%3Fnext%3Dhttps%3A%2F%2Fu%3Ap%40b.test%2F%3Fcode%3DPRIVATE", "https://a.test/x%3Fnext%3Dhttps%3A%2F%2Fb.test%2F%3Fcode%3DREDACTED"),
                ("https://a.test/cb?next=https://u:p@files.test/x?code=PRIVATE", "https://a.test/cb?next=https://files.test/x?code=REDACTED"),
                ("https://a.test/cb?next=https://u:p@files.test/x?code=PRIVATE&ok=1", "https://a.test/cb?next=https://files.test/x?code=REDACTED&ok=1"),
                ("https://a.test/cb?next=https://files.test/x%3Fcode%3DPRIVATE", "https://a.test/cb?next=https%3A%2F%2Ffiles.test%2Fx%3Fcode%3DREDACTED"),
                ("https://a.test/cb?next=https%3A%2F%2Ffiles.test%2Fx%253Fcode%253DPRIVATE", "https://a.test/cb?next=https%3A%2F%2Ffiles.test%2Fx%253Fcode%253DREDACTED"),
                ("https://a.test/cb?next=https%3A%2F%2Ffiles.test%2Fmy%2520file%3Fcode%3DPRIVATE", "https://a.test/cb?next=https%3A%2F%2Ffiles.test%2Fmy%2520file%3Fcode%3DREDACTED"),
                ("https://a.test/cb?next=https%3A%2F%2Ffiles.test%2Fmy%2520file%253Fcode%253DPRIVATE", "https://a.test/cb?next=https%3A%2F%2Ffiles.test%2Fmy%2520file%253Fcode%253DREDACTED"),
                ("https://a.test/https%3A%2F%2Ffiles.test%2Fmy%2520file%3Fcode%3DPRIVATE", "https://a.test/https%3A%2F%2Ffiles.test%2Fmy%2520file%3Fcode%3DREDACTED"),
                ("https://a.test/cb?next=https%3A%2F%2Ffiles.test%2Fx%25253Fcode%25253DPRIVATE", "https://a.test/cb?next=https%3A%2F%2Ffiles.test%2Fx%5Burl_redacted%5D"),
                ("https://a.test/cb?next=https%3A%2F%2Ffiles.test%2Fx%253Fcode%25253DPRIVATE", "https://a.test/cb?next=https%3A%2F%2Ffiles.test%2Fx%5Burl_redacted%5D"),
                ("https://a.test/cb?next=https%3A%2F%2Ffiles.test%2Fmy%20file%3Fcode%3DPRIVATE", "https://a.test/cb?next=[url_redacted]"),
                ("https://a.test/https%3A%2F%2Ffiles.test%2Fmy%20file%3Fcode%3DPRIVATE", "https://a.test/[url_redacted]"),
                ("https://a.test/cb?next=https%253A%252F%252Ffiles.test%252Fmy%252520file%253Fcode%253DPRIVATE", "https://a.test/cb?next=https%253A%252F%252Ffiles.test%252Fmy%252520file%253Fcode%253DREDACTED"),
                ("https://a.test/https%3A%2F%2Fu%3Ap%40files.test%2Fx%3Fcode%3DPRIVATE", "https://a.test/https%3A%2F%2Ffiles.test%2Fx%3Fcode%3DREDACTED"),
                ("https://a.test/proxy/https%3A%2F%2Fu%3Ap%40files.test%2Fx%3Fcode%3DPRIVATE/tail", "https://a.test/proxy/https%3A%2F%2Ffiles.test%2Fx%3Fcode%3DREDACTED/tail"),
                ("https://a.test/cb?next=https%25253A%25252F%25252Fu%25253Ap%252540files.test%25252Fx%25253Fcode%25253DPRIVATE", "https://a.test/cb?next=[url_redacted]"),
                ("https://a.test/cb?next=ftp://u:p@files.test/x?code=PRIVATE", "https://a.test/cb?next=ftp://files.test/x?code=REDACTED"),
                ("(https://a.test/cb?token=PRIVATE),(https://u:p@b.test/?code=PRIVATE)", "(https://a.test/cb?token=REDACTED),(https://b.test/?code=REDACTED)"),
                ("https://a.test/https://u:p@files.test/x?code=PRIVATE", "https://a.test/https://files.test/x?code=REDACTED"),
                (depth4_url, depth4_expected),
                (depth5_url, depth5_expected),
            ]
            for raw_in, expected_out in ce_b_cases:
                got_py = sanitize_urls_in_text(raw_in)
                self.assertEqual(got_py, expected_out, f"Python sanitize_urls_in_text mismatch for {raw_in!r}")
                self.assertEqual(sanitize_urls_in_text(got_py), got_py, f"Python sanitize_urls_in_text not idempotent for {raw_in!r}")
                self.assertNotIn("PRIVATE", got_py)
                self.assertNotIn("LEAF4PRIV", got_py)
                self.assertNotIn("LEAF5PRIV", got_py)
                self.assertNotIn("u:p", got_py)
                self.assertNotIn("sk-demo", got_py)
                got_obj = _sanitize_value_urls({"url": raw_in})
                self.assertEqual(got_obj["url"], expected_out, f"Python url-key mismatch for {raw_in!r}")

            # Verify `_JS_URL_SCRUBBER_HELPERS` produces 100% identical results for Counterexamples A & B
            # plus over-limit JSON (270 KiB UTF-8 bytes & 10,000 scalar+container total nodes, including all mixed slash orders & \u0020)!
            pad_90k = "界" * 90000
            over_utf8_in = '{"u": "https:\\/\\/a.test\\/?code\\u003dPRIVATE", "pad": "' + pad_90k + '"}'
            over_utf8_exp = '{"u": "https://a.test/?code=REDACTED", "pad": "' + pad_90k + '"}'
            over_utf8_m1_in = '{"u": "https:/\\u002fa.test/?code\\u003dPRIVATE", "pad": "' + pad_90k + '"}'
            over_utf8_m2_in = '{"u": "https:\\u002f/a.test/?code\\u003dPRIVATE", "pad": "' + pad_90k + '"}'
            over_utf8_m3_in = '{"u": "https:/\\/a.test/?code\\u003dPRIVATE", "pad": "' + pad_90k + '"}'
            over_utf8_u20_in = '{"u": "https:\\/\\/a.test\\/x\\u0020?code\\u003dPRIVATE", "pad": "' + pad_90k + '"}'
            over_utf8_u20_exp = '{"u": "[url_redacted]", "pad": "' + pad_90k + '"}'
            over_nodes_in = '["https:\\/\\/b.test\\/?code\\u003dPRIVATE", ' + ", ".join(["0"] * 10000) + "]"
            over_nodes_exp = '["https://b.test/?code=REDACTED", ' + ", ".join(["0"] * 10000) + "]"
            for label_ol, raw_ol, exp_ol in [
                ("over_256k_utf8", over_utf8_in, over_utf8_exp),
                ("over_256k_utf8_mixed_slash_1", over_utf8_m1_in, over_utf8_exp),
                ("over_256k_utf8_mixed_slash_2", over_utf8_m2_in, over_utf8_exp),
                ("over_256k_utf8_mixed_slash_3", over_utf8_m3_in, over_utf8_exp),
                ("over_256k_utf8_u0020", over_utf8_u20_in, over_utf8_u20_exp),
                ("over_10k_nodes", over_nodes_in, over_nodes_exp),
            ]:
                got_ol = sanitize_urls_in_text(raw_ol)
                self.assertEqual(got_ol, exp_ol, f"Python {label_ol} mismatch")
                self.assertEqual(sanitize_urls_in_text(got_ol), got_ol, f"Python {label_ol} not idempotent")
                self.assertNotIn("PRIVATE", got_ol)
            js_cases = [
                (adj_raw, "'https://a.test/','https://example.test/cb?code=REDACTED'"),
                (ce_a_raw, "https://a.test/,https://example.test/cb?code=REDACTED"),
                *ce_b_cases,
                (over_utf8_in, over_utf8_exp),
                (over_utf8_m1_in, over_utf8_exp),
                (over_utf8_m2_in, over_utf8_exp),
                (over_utf8_m3_in, over_utf8_exp),
                (over_utf8_u20_in, over_utf8_u20_exp),
                (over_nodes_in, over_nodes_exp),
            ]
            js_parity_script = (
                "const fs = require('node:fs');\n"
                "const run = (cases) => {\n"
                + _JS_URL_SCRUBBER_HELPERS
                + "\n  return cases.map(([inp]) => { const s1 = scrubUrls(inp); return [s1, scrubUrls(s1), scrubOneUrl(inp)]; });\n};\n"
                + "const cases = JSON.parse(fs.readFileSync(0, 'utf8'));\n"
                + "process.stdout.write(JSON.stringify(run(cases)));\n"
            )
            js_p = subprocess.run(
                ["node", "-e", js_parity_script],
                input=json.dumps(js_cases),
                capture_output=True,
                text=True,
                check=True,
            )
            for (raw_in, expected_out), (got_text, got_text2, got_one) in zip(js_cases, json.loads(js_p.stdout)):
                self.assertEqual(got_text, expected_out, f"JS scrubUrls mismatch for {raw_in[:80]!r}")
                self.assertEqual(got_text2, got_text, f"JS scrubUrls not idempotent for {raw_in[:80]!r}")
                self.assertEqual(got_one, expected_out, f"JS scrubOneUrl mismatch for {raw_in[:80]!r}")
            # Explicit JSON.parse structural checks for escaped-quote, escaped-slash, and 1e400 JSON texts!
            esc_json_in = '{"a":"https://a.test/cb?token=\\"https://files.test/PRIVATE\\"&ok=1","b":"https://b.test/"}'
            esc_json_py = json.loads(sanitize_urls_in_text(esc_json_in))
            self.assertEqual(esc_json_py, {"a": "https://a.test/cb?token=REDACTED&ok=1", "b": "https://b.test/"})
            slash_json_py = json.loads(sanitize_urls_in_text('{"a":"https:\\/\\/a.test\\/?token=PRIVATE"}'))
            self.assertEqual(slash_json_py, {"a": "https://a.test/?token=REDACTED"})
            inf_json_py = json.loads(sanitize_urls_in_text('{"n":1e400,"a":"https://a.test/?code=PRIVATE"}'))
            self.assertEqual(inf_json_py, {"n": None, "a": "https://a.test/?code=REDACTED"})
            inf_benign_py = json.loads(sanitize_urls_in_text('{"n":1e400,"a":"https://a.test/"}'))
            self.assertEqual(inf_benign_py, {"n": None, "a": "https://a.test/"})

            # P0-9: `fetch` 24,000-char boundary (`23,979 * 'x' + ' https://AlphaValue42@example.test/'`)
            # tested BOTH by running actual `BROWSER_FETCH_JS` in Node AND through `BrowserEngine.dispatch(fetch)`
            # with exact non-empty prefix + `[url_truncated]` suffix equality assertions!
            fetch_boundary_body = ("x" * 23_979) + " https://AlphaValue42@example.test/path?code=FETCHPRIV"
            expected_fetch_clean = ("x" * 23_979) + " [url_truncated]"
            node_fetch_script = (
                "const fn = " + BROWSER_FETCH_JS + ";\n"
                "globalThis.window = { fetch: async () => ({ ok: true, status: 200, statusText: 'OK', "
                "url: 'https://u:p@example.test/api?token=URLTOK', "
                "headers: { get: () => 'text/plain' }, "
                "text: async () => " + json.dumps(fetch_boundary_body) + " }) };\n"
                "fn({ url: 'https://example.test/api', method: 'GET', maxChars: 24000 }).then((r) => {"
                "process.stdout.write(JSON.stringify(r)); });\n"
            )
            nf = subprocess.run(["node", "-e", node_fetch_script], capture_output=True, text=True, check=True)
            nf_res = json.loads(nf.stdout)
            self.assertTrue(nf_res["ok"])
            self.assertTrue(nf_res["truncated"])
            self.assertEqual(
                nf_res["body"],
                expected_fetch_clean,
                f"BROWSER_FETCH_JS must preserve exact 23,979-char 'x' prefix + '[url_truncated]' (got len={len(nf_res['body'])}, tail={nf_res['body'][-40:]!r})",
            )
            self.assertNotIn("AlphaValue", nf_res["body"])
            self.assertNotIn("FETCHPRIV", nf_res["body"])
            self.assertEqual(nf_res["url"], "https://example.test/api?token=REDACTED")

            # Also verify Python-side defensive guard in `action == 'fetch'` even if a raw stub truncates at 24,000!
            class _RawTruncFetchPage(_DualTabPage):
                async def evaluate(self, script, *args):
                    if "window.fetch" in str(script):
                        return {
                            "ok": True,
                            "status": 200,
                            "statusText": "OK",
                            "url": "https://u:p@example.test/api?code=PYFETCHURL",
                            "contentType": "text/plain",
                            "binary": False,
                            "bytes": len(fetch_boundary_body),
                            "body": fetch_boundary_body[:24_000],
                            "truncated": True,
                        }
                    return await super().evaluate(script, *args)

            raw_fetch_page = _RawTruncFetchPage("https://example.test/", "Fetch", visible=True, focused=True)
            eng_br._context = _FakeCtx([raw_fetch_page])
            eng_br._active_page = raw_fetch_page
            py_fetch_res = await eng_br.dispatch({"action": "fetch", "url": "https://example.test/api"})
            self.assertEqual(py_fetch_res["exitCode"], 0)
            self.assertEqual(py_fetch_res["result"]["body"], expected_fetch_clean)
            self.assertNotIn("AlphaValue", py_fetch_res["result"]["body"])
            self.assertEqual(py_fetch_res["result"]["url"], "https://example.test/api?code=REDACTED")
            deep35 = {"url": "https://u:p@example.test/?code=OVERDEEP35"}
            for _ in range(35):
                deep35 = {"next": deep35}
            clean35 = _sanitize_value_urls(deep35)
            self.assertNotIn("OVERDEEP35", json.dumps(clean35))
            self.assertIn("[truncated]", json.dumps(clean35))
            cyc = {"url": "https://u:p@example.test/?code=CYCPRIV"}
            cyc["self"] = cyc
            clean_cyc = _sanitize_value_urls(cyc)
            self.assertEqual(clean_cyc["url"], "https://example.test/?code=REDACTED")
            self.assertEqual(clean_cyc["self"], "[circular]")

            bad_port_page = _BoundaryReadPage(
                "Malformed port https://example.test:bad/x and https://u:p@example.test:bad/y?code=BADPORTPRIV"
            )
            eng_br._context = _FakeCtx([bad_port_page])
            eng_br._active_page = bad_port_page
            bp_res = await eng_br.dispatch({"action": "read"})
            self.assertEqual(bp_res["exitCode"], 0, f"Malformed port must NOT crash read: {bp_res}")
            self.assertIn("https://example.test:bad/x", bp_res["result"]["text"])
            self.assertNotIn("u:p", bp_res["result"]["text"])
            self.assertNotIn("BADPORTPRIV", bp_res["result"]["text"])

            # (h3) P0-9: click.target (button aria-label URL), dialog.message/defaultValue, and non-sensitive error URLs sanitized!
            class _AriaUrlElem:
                async def evaluate(self, script, *_a):
                    return "<button> Open https://u:p@example.test/btn?code=BTNPRIV#token=BTNHASH"

            target_clean = await BrowserEngine._describe_target(_AriaUrlElem(), "ref:1")
            self.assertNotIn("u:p", target_clean)
            self.assertNotIn("BTNPRIV", target_clean)
            self.assertNotIn("BTNHASH", target_clean)
            eng_br._pending_dialogs[bad_port_page] = {
                "dialog": _FakeDialog(),
                "type": "prompt",
                "message": "Confirm https://u:p@example.test/d?code=DLGPRIV",
                "defaultValue": "https://a:b@example.test/def?ticket=DEFPRIV",
            }
            dlg_payload = eng_br._pending_dialog_payload(bad_port_page)
            self.assertNotIn("u:p", dlg_payload["message"])
            self.assertNotIn("DLGPRIV", dlg_payload["message"])
            self.assertNotIn("a:b", dlg_payload["defaultValue"])
            self.assertNotIn("DEFPRIV", dlg_payload["defaultValue"])
            eng_br._pending_dialogs.clear()

            # Non-sensitive error containing a URL with userinfo -> sanitized in result.error!
            class _ErrUrlPage(_DualTabPage):
                async def evaluate(self, script, *args):
                    raise RuntimeError("Failed reaching https://AlphaValue42@example.test/fail?ok=1")

            err_url_page = _ErrUrlPage("https://example.test/", "Err", visible=True, focused=True)
            eng_br._context = _FakeCtx([err_url_page])
            eng_br._active_page = err_url_page
            eu_res = await eng_br.dispatch({"action": "read"})
            self.assertEqual(eu_res["exitCode"], 1)
            self.assertNotIn("AlphaValue42", eu_res["result"]["error"])
            self.assertIn("https://example.test/fail?ok=1", eu_res["result"]["error"])

            # 2. P0-3: Explicit coordinate click re-verifies revision AFTER async probes and BEFORE page.mouse.click!
            mouse_clicks = [0]

            class _FakeMouse:
                async def click(self, x, y, button="left"):
                    mouse_clicks[0] += 1

                async def dblclick(self, x, y, button="left"):
                    mouse_clicks[0] += 1

            coord_page = _DualTabPage("https://app.example.test/canvas", "Canvas", visible=True, focused=True)
            coord_page.mouse = _FakeMouse()
            eng_coord = BrowserEngine()
            eng_coord._browser = _FakeBrowser(True)
            eng_coord._context = _FakeCtx([coord_page])
            eng_coord._active_page = coord_page
            check_calls = [0]

            async def _takeover_before_mouse(rev):
                check_calls[0] += 1
                if check_calls[0] >= 2:
                    raise HandoffInterrupted("Human took over before mouse click")

            coord_res = await eng_coord.dispatch(
                {"action": "click", "x": 120, "y": 240},
                control_check=_takeover_before_mouse,
                revision=3,
            )
            self.assertEqual(coord_res["exitCode"], 125)
            self.assertTrue(coord_res["handoff"])
            self.assertEqual(mouse_clicks[0], 0, "Explicit coord click must dispatch 0 clicks on takeover")

            # 3. P1-4: Unified 350ms single monotonic deadline across scroll + click + diagnosis (never passes timeout=0!)
            passed_timeouts = []
            diag_evals = [0]

            class _SlowBudgetElem:
                async def scroll_into_view_if_needed(self, timeout=4000):
                    passed_timeouts.append(("scroll", timeout))
                    await asyncio.sleep(0.08)

                async def evaluate(self, script, *_a):
                    if "classifyBlocker" in str(script):
                        diag_evals[0] += 1
                        await asyncio.sleep(0.6)  # Would overrun if not bounded by shared deadline!
                        return {"category": "pointer_intercepted_modal", "blockerTag": "div", "blockerRole": "dialog"}
                    return ""

                async def click(self, button="left", timeout=4000):
                    passed_timeouts.append(("click", timeout))
                    await asyncio.sleep(min(0.28, timeout / 1000.0))
                    raise TimeoutError("ElementHandle.click: Timeout exceeded. <div> intercepts pointer events")

                async def dispose(self):
                    return None

            eng_dl = BrowserEngine()
            eng_dl._browser = _FakeBrowser(True)
            eng_dl._context = _FakeCtx([coord_page])
            eng_dl._active_page = coord_page

            async def _resolve_dl(_page, _args, deadline=None):
                return _SlowBudgetElem(), "ref:1", coord_page

            eng_dl._resolve_element_handle = _resolve_dl  # type: ignore[method-assign]
            t0 = time.monotonic()
            dl_res = await eng_dl.dispatch({"action": "click", "ref": 1, "timeout_ms": 350})
            elapsed = time.monotonic() - t0
            self.assertEqual(dl_res["exitCode"], 1)
            self.assertLess(elapsed, 0.65, f"350ms unified click deadline must not expand to 1.5s, got {elapsed:.3f}s")
            for stage, to_val in passed_timeouts:
                self.assertGreater(to_val, 0, f"Stage {stage} must never pass timeout=0 to Playwright")
                self.assertLessEqual(to_val, 350)
            self.assertEqual(dl_res["result"]["errorCategory"], "pointer_intercepted_unknown")

            # 3b. P1-4: 350ms coordinate click shares one deadline across probes + pre-dispatch control_check ->
            #     0 mouse clicks & strictly bounded (<0.55s)!
            mouse_clicks[0] = 0
            coord_chk_calls = [0]

            async def _slow_control_check(_rev):
                coord_chk_calls[0] += 1
                if coord_chk_calls[0] >= 2:
                    await asyncio.sleep(0.45)

            t_coord0 = time.monotonic()
            coord_to_res = await eng_coord.dispatch(
                {"action": "click", "x": 120, "y": 240, "timeout_ms": 350},
                control_check=_slow_control_check,
                revision=3,
            )
            coord_elapsed = time.monotonic() - t_coord0
            self.assertEqual(coord_to_res["exitCode"], 1)
            self.assertLess(coord_elapsed, 0.55, f"350ms coord click overran: {coord_elapsed:.3f}s")
            self.assertEqual(mouse_clicks[0], 0, "Timed-out coordinate click must dispatch 0 mouse clicks")

            # 3c. P1-4: _resolve_element_handle sub-stage timeout reports actual remaining stage budget (~150ms, NOT 350ms!)
            class _SlowLocator:
                async def element_handle(self, timeout=4000):
                    raise TimeoutError(f"Locator.element_handle: Timeout {timeout}ms exceeded")

            eng_sub = BrowserEngine()
            eng_sub._browser = _FakeBrowser(True)
            eng_sub._context = _FakeCtx([coord_page])
            eng_sub._active_page = coord_page

            async def _slow_wait_loc(page, *, make_locator, desc, state="visible", timeout_ms=4000):
                await asyncio.sleep(0.20)  # Consumes ~200ms of 350ms -> ~150ms left for element_handle!
                return _SlowLocator(), coord_page

            eng_sub._wait_for_locator_state = _slow_wait_loc  # type: ignore[method-assign]
            sub_res = await eng_sub.dispatch({"action": "click", "selector": "#btn", "timeout_ms": 350})
            self.assertEqual(sub_res["exitCode"], 1)
            sub_to = sub_res["result"].get("timeoutMs")
            self.assertIsNotNone(sub_to)
            self.assertLess(sub_to, 260, f"Sub-stage timeout must report remaining budget (~150ms), not 350ms; got {sub_to}")
            self.assertGreaterEqual(sub_to, 50)

            # 3d. P0-8: Pure keyword-less secret ("AlphaValue42", NO secret/token/key/password words!) past char 600
            #     before pointer-template rewrite is forwarded via _rawErrorForSecretGate; >65536B sets _rawErrorTruncated
            #     and suppresses timeoutMs; Python crash log NEVER prints raw exception text ("Page crashed AlphaValue42")!
            class _RawSecretElem:
                def __init__(self, mode="normal"):
                    self.mode = mode

                async def scroll_into_view_if_needed(self, timeout=4000):
                    return None

                async def evaluate(self, script, *_a):
                    if "classifyBlocker" in str(script):
                        return {"category": "pointer_intercepted_non_modal", "blockerTag": "div", "blockerRole": ""}
                    return ""

                async def click(self, button="left", timeout=4000):
                    if self.mode == "huge":
                        raise TimeoutError("ElementHandle.click: Timeout 300ms exceeded. " + ("q" * 70_000) + " AlphaValue42")
                    raise TimeoutError(
                        "ElementHandle.click: Timeout 300ms exceeded. "
                        + ("a" * 650)
                        + " <div>AlphaValue42</div> intercepts pointer events"
                    )

                async def dispose(self):
                    return None

            eng_rs = BrowserEngine()
            eng_rs._browser = _FakeBrowser(True)
            eng_rs._context = _FakeCtx([coord_page])
            eng_rs._active_page = coord_page

            async def _resolve_rs(_page, _args, deadline=None):
                return _RawSecretElem("normal"), "ref:8", coord_page

            eng_rs._resolve_element_handle = _resolve_rs  # type: ignore[method-assign]
            rs_res = await eng_rs.dispatch({"action": "click", "ref": 8, "timeout_ms": 350})
            self.assertEqual(rs_res["exitCode"], 1)
            self.assertNotIn("AlphaValue42", rs_res["result"]["error"])
            self.assertIn("AlphaValue42", rs_res.get("_rawErrorForSecretGate", ""))

            # >65536B raw error -> _rawErrorTruncated: True & conservative errorSensitive + timeoutMs suppressed!
            async def _resolve_huge(_page, _args, deadline=None):
                return _RawSecretElem("huge"), "ref:9", coord_page

            eng_rs._resolve_element_handle = _resolve_huge  # type: ignore[method-assign]
            huge_res = await eng_rs.dispatch({"action": "click", "ref": 9, "timeout_ms": 350})
            self.assertEqual(huge_res["exitCode"], 1)
            self.assertTrue(huge_res.get("_rawErrorTruncated"))
            self.assertTrue(huge_res["result"].get("errorSensitive"))
            self.assertNotIn("timeoutMs", huge_res["result"])

            # >65536 UTF-8 bytes raw error (22,000 × "界" = 66,000 bytes, ONLY 22,000 chars!) ->
            # MUST set _rawErrorTruncated: True, errorSensitive: True, and suppress timeoutMs!
            class _Utf8HugeElem(_RawSecretElem):
                async def click(self, button="left", timeout=4000):
                    raise TimeoutError("ElementHandle.click: Timeout 300ms exceeded. " + ("界" * 22_000) + " AlphaValue42")

            async def _resolve_utf8_huge(_page, _args, deadline=None):
                return _Utf8HugeElem("huge"), "ref:10", coord_page

            eng_rs._resolve_element_handle = _resolve_utf8_huge  # type: ignore[method-assign]
            utf8_res = await eng_rs.dispatch({"action": "click", "ref": 10, "timeout_ms": 350})
            self.assertEqual(utf8_res["exitCode"], 1)
            self.assertTrue(utf8_res.get("_rawErrorTruncated"), "22,000 CJK chars (66,000 UTF-8 bytes) must trigger _rawErrorTruncated")
            self.assertTrue(utf8_res["result"].get("errorSensitive"))
            self.assertNotIn("timeoutMs", utf8_res["result"])
            self.assertLessEqual(len(utf8_res.get("_rawErrorForSecretGate", "").encode("utf-8")), 65_536)

            # Python crash log prints ONLY fixed category code (NEVER raw exception text "Page crashed AlphaValue42")!
            crash_stderr = io.StringIO()
            old_se = sys.stderr
            sys.stderr = crash_stderr
            try:
                eng_rs._log_crash_event("dispatch:click", RuntimeError("Page crashed AlphaValue42"))
            finally:
                sys.stderr = old_se
            self.assertIn("page_crashed", crash_stderr.getvalue())
            self.assertNotIn("AlphaValue42", crash_stderr.getvalue())

            # 4. P1-5: Pointer interception error containing class="crashed" MUST NOT trigger crash detection or close page!
            self.assertFalse(_is_page_crashed_error('ElementHandle.click: <div class="crashed"> intercepts pointer events'))
            crash_page = _DualTabPage("https://app.example.test/page", "Page", visible=True, focused=True)

            class _CrashClassElem:
                async def scroll_into_view_if_needed(self, timeout=4000):
                    return None

                async def evaluate(self, script, *_a):
                    if "classifyBlocker" in str(script):
                        return {"category": "pointer_intercepted_non_modal", "blockerTag": "div", "blockerRole": ""}
                    return ""

                async def click(self, button="left", timeout=4000):
                    raise TimeoutError('ElementHandle.click: Timeout 300ms exceeded. <div class="crashed"> intercepts pointer events')

                async def dispose(self):
                    return None

            eng_cr = BrowserEngine()
            eng_cr._browser = _FakeBrowser(True)
            eng_cr._context = _FakeCtx([crash_page])
            eng_cr._active_page = crash_page

            async def _resolve_cr(_page, _args, deadline=None):
                return _CrashClassElem(), "ref:2", crash_page

            eng_cr._resolve_element_handle = _resolve_cr  # type: ignore[method-assign]
            cr_res = await eng_cr.dispatch({"action": "click", "ref": 2, "timeout_ms": 350})
            self.assertEqual(cr_res["exitCode"], 1)
            self.assertEqual(cr_res["result"]["errorCategory"], "pointer_intercepted_non_modal")
            self.assertEqual(crash_page.close_calls, 0, "Pointer interception with class='crashed' must NEVER close page")
            self.assertIs(eng_cr._active_page, crash_page)

            # 5. P1-8: wait(condition) throwing non-timeout script error with "timeout" word -> NO timeoutMs;
            #    multi-stage wait timeout -> actual remaining budget; sensitive text past 600 chars -> errorSensitive & NO timeoutMs!
            class _WaitPage(_DualTabPage):
                def __init__(self):
                    super().__init__("https://app.example.test/step1", "Wait", visible=True, focused=True)
                    self.mode = "script_err"

                async def wait_for_function(self, cond, timeout=8000):
                    if self.mode == "script_err":
                        raise RuntimeError("Page.wait_for_function: script threw custom timeout message")
                    if self.mode == "sensitive_tail":
                        raise TimeoutError("Page.wait_for_function: Timeout exceeded " + ("x" * 700) + " password=hidden-tail-secret")
                    raise TimeoutError(f"Page.wait_for_function: Timeout {timeout}ms exceeded")

            wpage = _WaitPage()
            eng_w = BrowserEngine()
            eng_w._browser = _FakeBrowser(True)
            eng_w._context = _FakeCtx([wpage])
            eng_w._active_page = wpage

            # (a) Non-timeout exception containing "timeout" word MUST NOT emit timeoutMs
            w1 = await eng_w.dispatch({"action": "wait", "condition": "() => false", "timeout_ms": 1000})
            self.assertEqual(w1["exitCode"], 1)
            self.assertNotIn("timeoutMs", w1["result"])

            # (b) Sensitive text past 600 chars MUST set errorSensitive=True and suppress timeoutMs BEFORE truncation!
            wpage.mode = "sensitive_tail"
            w2 = await eng_w.dispatch({"action": "wait", "condition": "() => false", "timeout_ms": 1000})
            self.assertEqual(w2["exitCode"], 1)
            self.assertTrue(w2["result"].get("errorSensitive"))
            self.assertNotIn("timeoutMs", w2["result"])

            # (c) Multi-stage wait (url takes ~180ms, then condition times out) reports remaining stage budget (< 920ms), NOT full 1000ms!
            wpage.mode = "stage_timeout"

            async def _slow_url_match(_p, _u, _s, _c, _r):
                await asyncio.sleep(0.18)

            eng_w._wait_for_url = _slow_url_match  # type: ignore[method-assign]
            w3 = await eng_w.dispatch({"action": "wait", "url": "/done", "condition": "() => false", "timeout_ms": 1000})
            self.assertEqual(w3["exitCode"], 1)
            self.assertIn("timeoutMs", w3["result"])
            self.assertLess(w3["result"]["timeoutMs"], 920)
            self.assertGreaterEqual(w3["result"]["timeoutMs"], 100)

            # 6. P2-12: daemon.py ASCII-only revision parser rejects "²" & huge ints; oversized UDS line maps to 125!
            self.assertIsNone(_parse_required_revision("²"))
            self.assertIsNone(_parse_required_revision("٢"))
            self.assertIsNone(_parse_required_revision(10**18))
            self.assertEqual(_parse_required_revision("0"), 0)
            self.assertEqual(_parse_required_revision("42"), 42)

            with tempfile.TemporaryDirectory(prefix="cd-p212-") as tmp:
                run_dir = Path(tmp)
                huge_sock = run_dir / "huge-control.sock"

                async def _huge_handler(r, w):
                    await r.readline()
                    # Send > 64KB with NO newline -> triggers LimitOverrunError/ValueError!
                    w.write(b"{" + (b"a" * 80_000))
                    await w.drain()
                    w.close()
                    await w.wait_closed()

                huge_srv = await asyncio.start_unix_server(_huge_handler, path=str(huge_sock))
                try:
                    with self.assertRaises(HandoffInterrupted):
                        await ReadOnlyControlClient(huge_sock).verify("²")
                    with self.assertRaises(HandoffInterrupted):
                        await ReadOnlyControlClient(huge_sock).verify(0)

                    daemon_huge = AutomationDaemon(
                        run_dir / "auto-huge.sock",
                        control_sock_path=huge_sock,
                        browser_engine=BrowserEngine(run_dir=run_dir),
                        desktop_engine=DesktopEngine(run_dir=run_dir),
                    )
                    rpc_huge = await daemon_huge.dispatch_rpc(
                        {"jsonrpc": "2.0", "id": 11, "method": "browser.execute", "params": {"revision": 0, "args": {"action": "url"}}}
                    )
                    self.assertNotIn("error", rpc_huge)
                    self.assertEqual(rpc_huge["result"]["exitCode"], 125)
                    self.assertTrue(rpc_huge["result"]["handoff"])
                finally:
                    huge_srv.close()
                    await huge_srv.wait_closed()

        asyncio.run(scenario())

    def test_benign_input_overlay_fallback_and_modal_blocking_for_fill_type_and_snapshot(self):
        # 1. Verify BENIGN_INPUT_OVERLAY_PROBE_JS, POINTER_INTERCEPT_DIAG_JS modal semantics,
        #    and SNAPSHOT_COLLECTOR_JS active modal detection in Node against synthetic DOM trees.
        node_script = (
            f"const benignProbe = {BENIGN_INPUT_OVERLAY_PROBE_JS};\n"
            f"const diag = {POINTER_INTERCEPT_DIAG_JS};\n"
            f"const snap = {SNAPSHOT_COLLECTOR_JS};\n"
            + r"""
const makeEl = (tag, opts = {}) => {
  const attrs = { ...(opts.attrs || {}) };
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    id: opts.id || attrs.id || "",
    isConnected: true,
    ownerDocument: opts.doc || null,
    parentElement: opts.parent || null,
    children: [],
    childNodes: [],
    disabled: Boolean(opts.disabled),
    readOnly: Boolean(opts.readOnly),
    isContentEditable: Boolean(opts.contentEditable),
    control: opts.control || null,
    labels: opts.labels || [],
    textContent: opts.text || "",
    innerText: opts.text || "",
    _style: opts.style || { position: "static", zIndex: "auto", overflow: "visible", display: "block", visibility: "visible", opacity: "1" },
    _rect: opts.rect || { left: 10, top: 10, right: 210, bottom: 42, width: 200, height: 32 },
    getAttribute: (k) => (k in attrs ? attrs[k] : null),
    hasAttribute: (k) => k in attrs,
    getBoundingClientRect: () => el._rect,
    getRootNode: () => opts.rootNode || el.ownerDocument,
    contains: (other) => {
      for (let c = other; c; c = c.parentElement) if (c === el) return true;
      return false;
    },
    querySelector: (sel) => el.querySelectorAll(sel)[0] || null,
    querySelectorAll: (sel) => {
      const out = [];
      const walk = (node) => {
        for (const ch of node.children || []) {
          if (matchesSimple(ch, sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(el);
      return out;
    },
  };
  if (opts.parent && Array.isArray(opts.parent.children)) {
    opts.parent.children.push(el);
    opts.parent.childNodes.push(el);
  }
  return el;
};

const matchesSimple = (node, selectorList) => {
  for (const raw of selectorList.split(",")) {
    const s = raw.trim();
    if (!s) continue;
    if (s === 'dialog[open]' && node.tagName === "DIALOG" && node.hasAttribute("open")) return true;
    if (s === '[aria-modal="true"]' && node.getAttribute("aria-modal") === "true") return true;
    if (s === '[role="dialog"]' && node.getAttribute("role") === "dialog") return true;
    if (s === '[role="alertdialog"]' && node.getAttribute("role") === "alertdialog") return true;
    if (s === 'input[type="password"]' && node.tagName === "INPUT" && node.getAttribute("type") === "password") return true;
    if (/^(a|button|input|select|textarea|iframe|h1|h2|h3)$/i.test(s) && node.tagName === s.toUpperCase()) return true;
    if (s === '[role="button"]' && node.getAttribute("role") === "button") return true;
    if (s === '[role="link"]' && node.getAttribute("role") === "link") return true;
    if (s === '[role="heading"]' && node.getAttribute("role") === "heading") return true;
    if (s === '[aria-label]' && node.hasAttribute("aria-label")) return true;
    if (s === '[title]' && node.hasAttribute("title")) return true;
  }
  return false;
};

const makeEnv = (hitRef) => {
  const body = makeEl("body", { rect: { left: 0, top: 0, right: 1280, bottom: 800, width: 1280, height: 800 } });
  const doc = {
    nodeType: 9,
    documentElement: { nodeType: 1, tagName: "HTML", children: [body] },
    body,
    elementFromPoint: () => hitRef.current,
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    getElementById: (id) => {
      const stack = [...body.children];
      while (stack.length) {
        const n = stack.pop();
        if (n.id === id) return n;
        for (const c of n.children || []) stack.push(c);
      }
      return null;
    },
  };
  body.ownerDocument = doc;
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    getComputedStyle: (n) => n._style || { display: "block", visibility: "visible", opacity: "1", position: "static" },
  };
  doc.defaultView = win;
  return { doc, win, body };
};

// Benign Case 1: <label class="ph"> in same direct container (NO for attribute) covering <input>
{
  const hit = { current: null };
  const { doc, body } = makeEnv(hit);
  const box = makeEl("div", { doc, parent: body, style: { position: "relative" }, rect: { left: 10, top: 10, right: 230, bottom: 44, width: 220, height: 34 } });
  const input = makeEl("input", { doc, parent: box, attrs: { type: "text" }, rect: { left: 10, top: 10, right: 230, bottom: 44, width: 220, height: 34 } });
  const ph = makeEl("label", { doc, parent: box, text: "Search songs / artists", style: { position: "absolute", overflow: "hidden" }, rect: { left: 12, top: 10, right: 226, bottom: 44, width: 214, height: 34 } });
  hit.current = ph;
  const r = benignProbe(input);
  if (!r.benignOverlay || r.overlayTag !== "label") throw new Error("Benign Case 1 failed: " + JSON.stringify(r));
}

// Benign Case 2: Associated <label for="q"> covering <input id="q">
{
  const hit = { current: null };
  const { doc, body } = makeEnv(hit);
  const form = makeEl("form", { doc, parent: body, rect: { left: 0, top: 0, right: 900, bottom: 500, width: 900, height: 500 } });
  const input = makeEl("input", { doc, parent: form, id: "q", attrs: { id: "q", type: "search" } });
  const lbl = makeEl("label", { doc, parent: form, attrs: { for: "q" }, text: "Search" });
  hit.current = lbl;
  const r = benignProbe(input);
  if (!r.benignOverlay || !r.associatedLabel) throw new Error("Benign Case 2 failed: " + JSON.stringify(r));
}

// Benign Case 3: Wrapping <label><span>Placeholder</span><input></label>
{
  const hit = { current: null };
  const { doc, body } = makeEnv(hit);
  const lbl = makeEl("label", { doc, parent: body, rect: { left: 10, top: 10, right: 220, bottom: 44, width: 210, height: 34 } });
  const span = makeEl("span", { doc, parent: lbl, text: "Enter keyword" });
  const input = makeEl("input", { doc, parent: lbl, attrs: { type: "text" } });
  hit.current = span;
  const r = benignProbe(input);
  if (!r.benignOverlay || !r.associatedLabel) throw new Error("Benign Case 3 failed: " + JSON.stringify(r));
}

// Benign Case 4: Same direct container <span> placeholder covering <input>
{
  const hit = { current: null };
  const { doc, body } = makeEnv(hit);
  const wrap = makeEl("div", { doc, parent: body, rect: { left: 10, top: 10, right: 230, bottom: 44, width: 220, height: 34 } });
  const input = makeEl("input", { doc, parent: wrap, attrs: { type: "text" } });
  const ph = makeEl("span", { doc, parent: wrap, text: "Type here..." });
  hit.current = ph;
  const r = benignProbe(input);
  if (!r.benignOverlay || r.overlayTag !== "span") throw new Error("Benign Case 4 failed: " + JSON.stringify(r));
}

// Reject Case 1: Active visible <div role="dialog"> exists on page even if <label> hits <input>
{
  const hit = { current: null };
  const { doc, body } = makeEnv(hit);
  const wrap = makeEl("div", { doc, parent: body, rect: { left: 10, top: 10, right: 230, bottom: 44, width: 220, height: 34 } });
  const input = makeEl("input", { doc, parent: wrap, attrs: { type: "text" } });
  const ph = makeEl("label", { doc, parent: wrap, text: "Search" });
  makeEl("div", { doc, parent: body, attrs: { role: "dialog", "aria-modal": "true" }, text: "请扫码登录", rect: { left: 200, top: 100, right: 500, bottom: 400, width: 300, height: 300 } });
  hit.current = ph;
  const r = benignProbe(input);
  if (r.benignOverlay || !r.hasActiveModal) throw new Error("Reject Case 1 (active modal) failed: " + JSON.stringify(r));
}

// Reject Case 2: Interactive <button> / <a> / fixed overlay / readonly input / non-editable <button>
{
  for (const [name, setup] of [
    ["button_blocker", (doc, body, hit) => {
      const wrap = makeEl("div", { doc, parent: body, rect: { left: 10, top: 10, right: 230, bottom: 44, width: 220, height: 34 } });
      const input = makeEl("input", { doc, parent: wrap, attrs: { type: "text" } });
      hit.current = makeEl("button", { doc, parent: wrap, text: "Action" });
      return input;
    }],
    ["fixed_div_blocker", (doc, body, hit) => {
      const wrap = makeEl("div", { doc, parent: body, rect: { left: 10, top: 10, right: 230, bottom: 44, width: 220, height: 34 } });
      const input = makeEl("input", { doc, parent: wrap, attrs: { type: "text" } });
      hit.current = makeEl("div", { doc, parent: wrap, style: { position: "fixed" }, text: "Banner" });
      return input;
    }],
    ["readonly_input", (doc, body, hit) => {
      const wrap = makeEl("div", { doc, parent: body, rect: { left: 10, top: 10, right: 230, bottom: 44, width: 220, height: 34 } });
      const input = makeEl("input", { doc, parent: wrap, readOnly: true, attrs: { type: "text", readonly: "" } });
      hit.current = makeEl("label", { doc, parent: wrap, text: "Date" });
      return input;
    }],
    ["non_editable_button_target", (doc, body, hit) => {
      const wrap = makeEl("div", { doc, parent: body, rect: { left: 10, top: 10, right: 230, bottom: 44, width: 220, height: 34 } });
      const btn = makeEl("button", { doc, parent: wrap, text: "Go" });
      hit.current = makeEl("span", { doc, parent: wrap, text: "Overlay" });
      return btn;
    }],
  ]) {
    const hit = { current: null };
    const { doc, body } = makeEnv(hit);
    const target = setup(doc, body, hit);
    const r = benignProbe(target);
    if (r.benignOverlay) throw new Error("Reject Case " + name + " falsely allowed benignOverlay: " + JSON.stringify(r));
  }
}

// Modal semantics in POINTER_INTERCEPT_DIAG_JS: auth, payment, consent, closeable generic
{
  const cases = [
    ["auth", "请扫码登录账号", true, true],
    ["payment", "开通 VIP 会员尊享完整版", true, false],
    ["consent", "隐私政策与用户协议", false, false],
    ["generic", "City Picker Dialog", true, false],
  ];
  for (const [expectKind, text, withClose, withPw] of cases) {
    const hit = { current: null };
    const { doc, body } = makeEnv(hit);
    const input = makeEl("input", { doc, parent: body, attrs: { type: "text" } });
    const modal = makeEl("div", { doc, parent: body, attrs: { role: "dialog", "aria-modal": "true" }, text });
    if (withPw) makeEl("input", { doc, parent: modal, attrs: { type: "password" } });
    if (withClose) makeEl("button", { doc, parent: modal, attrs: { "aria-label": "关闭" }, text: "×" });
    hit.current = modal;
    const r = diag(input);
    if (r.category !== "pointer_intercepted_modal" || r.modalKind !== expectKind || r.modalCloseable !== withClose) {
      throw new Error("Modal semantics failed for " + expectKind + ": " + JSON.stringify(r));
    }
  }
}

// SNAPSHOT_COLLECTOR_JS active visible modal detection (and hidden modal ignored)
{
  const hit = { current: null };
  const { doc, win, body } = makeEnv(hit);
  globalThis.window = win;
  globalThis.document = doc;
  globalThis.innerHeight = win.innerHeight;
  globalThis.innerWidth = win.innerWidth;
  globalThis.crypto = { getRandomValues: (arr) => arr.fill(7) };
  makeEl("button", { doc, parent: body, text: "Background Play" });
  const visibleDlg = makeEl("div", {
    doc, parent: body,
    attrs: { role: "dialog", "aria-modal": "true" },
    text: "请扫码登录继续播放",
    rect: { left: 300, top: 150, right: 700, bottom: 500, width: 400, height: 350 },
  });
  makeEl("h2", { doc, parent: visibleDlg, text: "扫码登录" });
  makeEl("button", { doc, parent: visibleDlg, attrs: { "aria-label": "关闭" }, text: "×" });
  makeEl("div", {
    doc, parent: body,
    attrs: { role: "dialog", "aria-modal": "true" },
    style: { display: "none" },
    text: "Hidden Modal",
  });
  const s = snap(50);
  if (!Array.isArray(s.activeModals) || s.activeModals.length !== 1) {
    throw new Error("Expected exactly 1 visible activeModal, got: " + JSON.stringify(s.activeModals));
  }
  if (s.activeModals[0].kind !== "auth" || s.activeModals[0].label !== "扫码登录" || s.activeModals[0].closeable !== true) {
    throw new Error("Unexpected activeModal payload: " + JSON.stringify(s.activeModals[0]));
  }
}
console.log("BENIGN_AND_MODAL_JS_OK");
"""
        )
        proc = subprocess.run(["node", "-e", node_script], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        self.assertIn("BENIGN_AND_MODAL_JS_OK", proc.stdout)

        # 2. Verify _format_pointer_intercepted_message never contains sensitive keywords or raw text
        for kind in ("auth", "payment", "consent", "generic"):
            msg = _format_pointer_intercepted_message("pointer_intercepted_modal", "div", "dialog", modal_kind=kind, modal_closeable=True)
            self.assertIn('role="dialog"', msg)
            self.assertIn("Escape", msg)
            self.assertNotRegex(msg, r"(?i)密码|口令|验证码|cookie|password|token|secret")

        # 3. Verify _format_snapshot_lines emits [ACTIVE MODAL] notice when modal present, strips sensitive label,
        #    and omits notice when no modal is open.
        snap_with_modal = _format_snapshot_lines(
            {
                "elements": [],
                "excerpt": "请扫码登录",
                "activeModals": [{"tag": "div", "role": "dialog", "kind": "auth", "label": "扫码登录", "closeable": True}],
            },
            "https://music.example.test/search",
            "Search",
        )
        self.assertIn("[ACTIVE MODAL]", snap_with_modal)
        self.assertIn("control(action='user')", snap_with_modal)
        self.assertIn("扫码登录", snap_with_modal)

        snap_sensitive_modal = _format_snapshot_lines(
            {
                "elements": [],
                "excerpt": "",
                "activeModals": [{"tag": "div", "role": "dialog", "kind": "auth", "label": "请输入密码与验证码"}],
            },
            "https://music.example.test/login",
            "Login",
        )
        self.assertIn("[ACTIVE MODAL]", snap_sensitive_modal)
        self.assertNotIn("密码", snap_sensitive_modal)
        self.assertNotIn("验证码", snap_sensitive_modal)

        snap_no_modal = _format_snapshot_lines(
            {"elements": [], "excerpt": "Normal page"},
            "https://music.example.test/",
            "Home",
        )
        self.assertNotIn("[ACTIVE MODAL]", snap_no_modal)

        # 4. Async BrowserEngine dispatch tests:
        #    (a) Benign <label> overlay covering <input>: type, fill (both dismissed & stillCovered), and click
        #        succeed in milliseconds without waiting for elem.click(timeout=4000)!
        #    (b) Real <div role="dialog"> blocking <input>: type & fill NEVER bypass, return pointer_intercepted_modal
        #        with modalKind, bounded deadline, and preserve sensitive error masking!
        async def scenario():
            class _FakeMouse:
                def __init__(self, on_click):
                    self.clicks = []
                    self._on_click = on_click

                async def click(self, x, y, button="left"):
                    self.clicks.append((x, y, button))
                    self._on_click()

            class _FakeKeyboard:
                def __init__(self):
                    self.events = []

                async def press(self, key):
                    self.events.append(("press", key))

                async def type(self, text, delay=20):
                    self.events.append(("type", text))

                async def insert_text(self, text):
                    self.events.append(("insert_text", text))

            class _FakePage:
                url = "https://music.example.test/discover"
                main_frame = object()

                def __init__(self, on_mouse_click=lambda: None):
                    self.mouse = _FakeMouse(on_mouse_click)
                    self.keyboard = _FakeKeyboard()

                def is_closed(self):
                    return False

                async def title(self):
                    return "Discover"

                async def evaluate(self, *_a):
                    return None

            class _FakeCtx:
                def __init__(self, p):
                    self.pages = [p]

            class _FakeBrowser:
                def is_connected(self):
                    return True

            # (a1) type with benign <label> where clicking label focuses input -> label_fallback in ms
            focused_state = {"focused": False, "stillCovered": True}
            elem_click_called = [0]

            class _BenignLabelElem:
                def __init__(self, *, click_focuses: bool, still_covered_after: bool = False):
                    self.click_focuses = click_focuses
                    self.still_covered_after = still_covered_after
                    self.fill_calls = []
                    self.focus_calls = 0

                async def scroll_into_view_if_needed(self, timeout=4000):
                    return None

                async def get_attribute(self, name):
                    return None

                async def evaluate(self, script, *_a):
                    if script == BENIGN_INPUT_OVERLAY_PROBE_JS:
                        return {
                            "isEditable": True,
                            "hitSelf": False,
                            "benignOverlay": True,
                            "overlayTag": "label",
                            "associatedLabel": False,
                            "localPoint": {"x": 120, "y": 24},
                        }
                    if script == EDITABLE_FOCUS_STATE_JS:
                        return dict(focused_state)
                    return ""

                async def click(self, timeout=4000, **_kw):
                    elem_click_called[0] += 1
                    raise AssertionError("elem.click must NOT be called when benign label fallback focuses input")

                async def focus(self):
                    self.focus_calls += 1
                    focused_state["focused"] = True
                    focused_state["stillCovered"] = self.still_covered_after

                async def fill(self, value, timeout=4000, force=False):
                    self.fill_calls.append((value, force))
                    if not force and focused_state["stillCovered"]:
                        raise TimeoutError("ElementHandle.fill: <label class='ph'> intercepts pointer events")

                async def dispose(self):
                    return None

            # Test label_fallback on `type`
            page1 = _FakePage(on_mouse_click=lambda: focused_state.update(focused=True, stillCovered=False))
            eng1 = BrowserEngine()
            eng1._browser = _FakeBrowser()
            eng1._context = _FakeCtx(page1)
            eng1._active_page = page1
            benign_el1 = _BenignLabelElem(click_focuses=True)

            async def _res1(_p, _a, deadline=None):
                return benign_el1, "ref:5", page1.main_frame

            eng1._resolve_element_handle = _res1  # type: ignore[method-assign]
            t0 = time.monotonic()
            res_type = await eng1.dispatch({"action": "type", "ref": 5, "value": "hello", "include_context": False})
            elapsed_type = time.monotonic() - t0
            self.assertEqual(res_type["exitCode"], 0, res_type)
            self.assertLess(elapsed_type, 0.5, f"Benign label type should succeed in ms, took {elapsed_type:.3f}s")
            self.assertEqual(res_type["result"].get("focusStrategy"), "label_fallback")
            self.assertEqual(elem_click_called[0], 0)
            self.assertEqual(len(page1.mouse.clicks), 1)
            self.assertTrue(any(ev[0] == "type" for ev in page1.keyboard.events))

            # Test direct_focus + stillCovered=True on `fill` (clicking overlay does not focus; elem.focus() focuses!)
            focused_state.update(focused=False, stillCovered=True)
            page2 = _FakePage(on_mouse_click=lambda: None)
            eng2 = BrowserEngine()
            eng2._browser = _FakeBrowser()
            eng2._context = _FakeCtx(page2)
            eng2._active_page = page2
            benign_el2 = _BenignLabelElem(click_focuses=False, still_covered_after=True)

            async def _res2(_p, _a, deadline=None):
                return benign_el2, "ref:6", page2.main_frame

            eng2._resolve_element_handle = _res2  # type: ignore[method-assign]
            t0 = time.monotonic()
            res_fill = await eng2.dispatch({"action": "fill", "ref": 6, "value": "query text", "include_context": False})
            elapsed_fill = time.monotonic() - t0
            self.assertEqual(res_fill["exitCode"], 0, res_fill)
            self.assertLess(elapsed_fill, 0.5)
            self.assertEqual(res_fill["result"].get("focusStrategy"), "direct_focus")
            self.assertEqual(benign_el2.focus_calls, 1)
            self.assertEqual(benign_el2.fill_calls, [("query text", True)])

            # (b) Real <div role="dialog"> blocking <input>: type & fill MUST NOT bypass, MUST return pointer_intercepted_modal
            for act_name, sensitive_err in [
                ("type", False),
                ("fill", False),
                ("fill", True),
            ]:
                modal_page = _FakePage()
                modal_eng = BrowserEngine()
                modal_eng._browser = _FakeBrowser()
                modal_eng._context = _FakeCtx(modal_page)
                modal_eng._active_page = modal_page
                focus_bypass_calls = [0]

                class _ModalBlockedInput:
                    async def scroll_into_view_if_needed(self, timeout=4000):
                        return None

                    async def get_attribute(self, name):
                        return None

                    async def evaluate(self, script, *_a):
                        if script == BENIGN_INPUT_OVERLAY_PROBE_JS:
                            return {"isEditable": True, "hitSelf": False, "benignOverlay": False, "hasActiveModal": True}
                        if "classifyBlocker" in script:
                            return {
                                "category": "pointer_intercepted_modal",
                                "blockerTag": "div",
                                "blockerRole": "dialog",
                                "modalKind": "auth",
                                "modalCloseable": True,
                                "hitSelf": False,
                                "localPoint": {"x": 80, "y": 20},
                            }
                        return ""

                    async def focus(self):
                        focus_bypass_calls[0] += 1

                    async def click(self, timeout=4000):
                        tail = " password=topsecret" if sensitive_err else ""
                        raise TimeoutError(
                            f'ElementHandle.click: Timeout {timeout}ms exceeded. '
                            f'<div id="login_modal_99" role="dialog">Private Modal Text{tail}</div> intercepts pointer events'
                        )

                    async def fill(self, value, timeout=4000, force=False):
                        if force:
                            raise AssertionError("MUST NEVER force-fill past a real modal dialog!")
                        tail = " password=topsecret" if sensitive_err else ""
                        raise TimeoutError(
                            f'ElementHandle.fill: Timeout {timeout}ms exceeded. '
                            f'<div id="login_modal_99" role="dialog">Private Modal Text{tail}</div> intercepts pointer events'
                        )

                    async def dispose(self):
                        return None

                async def _res_m(_p, _a, deadline=None):
                    return _ModalBlockedInput(), "ref:9", modal_page.main_frame

                modal_eng._resolve_element_handle = _res_m  # type: ignore[method-assign]
                res_m = await modal_eng.dispatch(
                    {"action": act_name, "ref": 9, "value": "should-not-enter", "timeout_ms": 500, "include_context": False}
                )
                self.assertEqual(res_m["exitCode"], 1)
                self.assertEqual(focus_bypass_calls[0], 0, f"{act_name} must NEVER bypass real modal via focus()")
                self.assertEqual(len(modal_page.mouse.clicks), 0, f"{act_name} must NEVER click through real modal")
                self.assertEqual(len(modal_page.keyboard.events), 0, f"{act_name} must NEVER type past real modal")
                r = res_m["result"]
                self.assertEqual(r.get("errorCategory"), "pointer_intercepted_modal")
                self.assertNotIn("login_modal_99", r["error"])
                self.assertNotIn("Private Modal Text", r["error"])
                self.assertNotIn("topsecret", r["error"])
                if sensitive_err:
                    self.assertTrue(r.get("errorSensitive"))
                    self.assertNotIn("timeoutMs", r)
                    self.assertNotIn("modalKind", r)
                    self.assertNotIn("modalCloseable", r)
                else:
                    self.assertEqual(r.get("modalKind"), "auth")
                    self.assertEqual(r.get("modalCloseable"), True)
                    self.assertIn("control(action='user')", r["error"])
                    self.assertIsNotNone(r.get("timeoutMs"))
                    self.assertLessEqual(r["timeoutMs"], 500)

        asyncio.run(scenario())

    def test_hover_reveal_click_probe_verify_and_modal_guard(self):
        from runtime.automation.browser_engine import (
            HOVER_REVEAL_PROBE_JS,
            HOVER_REVEAL_VERIFY_JS,
            BrowserEngine,
            HandoffInterrupted,
        )

        # 1. Execute HOVER_REVEAL_PROBE_JS & HOVER_REVEAL_VERIFY_JS directly in Node against simulated DOM
        node_script = (
            f"const probe = {HOVER_REVEAL_PROBE_JS};\n"
            f"const verify = {HOVER_REVEAL_VERIFY_JS};\n"
            r"""
function makeEnv(hitFn) {
  const all = [];
  const doc = {
    body: null,
    documentElement: null,
    defaultView: null,
    elementFromPoint: (x, y) => hitFn(x, y),
    querySelectorAll: (sel) => {
      const parts = sel.split(",").map((s) => s.trim());
      return all.filter((n) => parts.some((p) => {
        if (p === "dialog[open]") return n.tagName === "DIALOG" && n.hasAttribute("open");
        if (p === '[aria-modal="true"]') return n.getAttribute("aria-modal") === "true";
        if (p === '[role="dialog"]') return n.getAttribute("role") === "dialog";
        if (p === '[role="alertdialog"]') return n.getAttribute("role") === "alertdialog";
        return false;
      }));
    },
  };
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: (n) => ({
      display: "block",
      visibility: "visible",
      opacity: "1",
      position: "static",
      pointerEvents: "auto",
      ...(n._style || {}),
    }),
  };
  doc.defaultView = win;
  const html = makeEl("html", { doc, all });
  const body = makeEl("body", { doc, all, parent: html });
  doc.documentElement = html;
  doc.body = body;
  return { doc, win, body, all };
}
function makeEl(tag, { doc, all = [], parent = null, attrs = {}, style = {}, rect = null, className = "" } = {}) {
  const node = {
    nodeType: 1,
    isConnected: true,
    tagName: tag.toUpperCase(),
    className,
    parentElement: parent,
    ownerDocument: doc,
    children: [],
    disabled: Boolean(attrs.disabled),
    _attrs: { ...attrs },
    _style: { ...style },
    _rect: rect || { left: 20, top: 20, right: 340, bottom: 68, width: 320, height: 48 },
    get firstElementChild() { return this.children[0] || null; },
    get nextElementSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx >= 0 ? (this.parentElement.children[idx + 1] || null) : null;
    },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k) ? String(this._attrs[k]) : null; },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this._attrs, k); },
    getBoundingClientRect() { return this._rect; },
    getRootNode() { return doc; },
    contains(other) {
      for (let c = other; c; c = c.parentElement) { if (c === this) return true; }
      return false;
    },
  };
  if (parent) parent.children.push(node);
  all.push(node);
  return node;
}

// Case A: li > .row-menu { opacity: 0 } occluded by non-modal div.row-bg -> shouldHover=true,
// and after hover sets opacity: 1 + hit -> button, verify returns ready=true!
{
  let hovered = false;
  let btn, rowBg;
  const env = makeEnv((x, y) => (hovered && x >= 260 ? btn : rowBg));
  const ul = makeEl("ul", { doc: env.doc, all: env.all, parent: env.body });
  const li = makeEl("li", { doc: env.doc, all: env.all, parent: ul, rect: { left: 20, top: 20, right: 340, bottom: 68, width: 320, height: 48 } });
  rowBg = makeEl("div", { doc: env.doc, all: env.all, parent: li, className: "row-bg", rect: { left: 20, top: 20, right: 340, bottom: 68, width: 320, height: 48 } });
  const menu = makeEl("div", { doc: env.doc, all: env.all, parent: li, className: "row-menu", style: { opacity: "0" }, rect: { left: 260, top: 28, right: 332, bottom: 60, width: 72, height: 32 } });
  btn = makeEl("button", { doc: env.doc, all: env.all, parent: menu, rect: { left: 260, top: 28, right: 332, bottom: 60, width: 72, height: 32 } });

  const pr = probe(btn);
  if (!pr.shouldHover || pr.containerTag !== "li" || !pr.hasHiddenStyle || !pr.hoverPoint) {
    throw new Error("Case A expected shouldHover on li, got: " + JSON.stringify(pr));
  }
  // Before hover -> verify must return ready=false
  const vBefore = verify(btn);
  if (vBefore.ready !== false) throw new Error("Case A verify before hover must be false");

  // Simulate li:hover revealing .row-menu
  hovered = true;
  menu._style.opacity = "1";
  const vAfter = verify(btn);
  if (vAfter.ready !== true || vAfter.hasActiveModal !== false || !(vAfter.effectiveOpacity > 0.5)) {
    throw new Error("Case A verify after hover failed: " + JSON.stringify(vAfter));
  }
}

// Case B: Real <div role="dialog" aria-modal="true"> open -> MUST NEVER hover bypass!
{
  let rowBg, dlg;
  const env = makeEnv(() => dlg);
  const ul = makeEl("ul", { doc: env.doc, all: env.all, parent: env.body });
  const li = makeEl("li", { doc: env.doc, all: env.all, parent: ul });
  rowBg = makeEl("div", { doc: env.doc, all: env.all, parent: li });
  const menu = makeEl("div", { doc: env.doc, all: env.all, parent: li, style: { opacity: "0" } });
  const btn = makeEl("button", { doc: env.doc, all: env.all, parent: menu, rect: { left: 260, top: 28, right: 332, bottom: 60, width: 72, height: 32 } });
  dlg = makeEl("div", { doc: env.doc, all: env.all, parent: env.body, attrs: { role: "dialog", "aria-modal": "true" }, style: { position: "fixed" }, rect: { left: 0, top: 0, right: 1280, bottom: 800, width: 1280, height: 800 } });

  const pr = probe(btn);
  if (pr.shouldHover !== false || pr.hasActiveModal !== true) {
    throw new Error("Case B modal must block hover probe, got: " + JSON.stringify(pr));
  }
  menu._style.opacity = "1";
  const vr = verify(btn);
  if (vr.ready !== false || vr.hasActiveModal !== true) {
    throw new Error("Case B modal must block hover verify, got: " + JSON.stringify(vr));
  }
}

// Case C: Non-row plain <div> with opacity:1 button covered by sibling <nav> -> shouldHover=false!
{
  let nav;
  const env = makeEnv(() => nav);
  const box = makeEl("div", { doc: env.doc, all: env.all, parent: env.body, rect: { left: 0, top: 0, right: 300, bottom: 60, width: 300, height: 60 } });
  const btn = makeEl("button", { doc: env.doc, all: env.all, parent: box, rect: { left: 10, top: 10, right: 130, bottom: 50, width: 120, height: 40 } });
  nav = makeEl("nav", { doc: env.doc, all: env.all, parent: box, style: { overflow: "hidden" }, rect: { left: 0, top: 0, right: 200, bottom: 60, width: 200, height: 60 } });
  const pr = probe(btn);
  if (pr.shouldHover !== false) {
    throw new Error("Case C plain non-row overflow blocker must NOT trigger hover, got: " + JSON.stringify(pr));
  }
}

// Case D: Table row <tr> with opacity:0 pointer-events:none actions -> shouldHover=true on tr!
{
  let tr;
  const env = makeEnv(() => tr);
  const table = makeEl("table", { doc: env.doc, all: env.all, parent: env.body });
  tr = makeEl("tr", { doc: env.doc, all: env.all, parent: table, rect: { left: 0, top: 40, right: 500, bottom: 84, width: 500, height: 44 } });
  const td = makeEl("td", { doc: env.doc, all: env.all, parent: tr, rect: { left: 400, top: 40, right: 500, bottom: 84, width: 100, height: 44 } });
  const ops = makeEl("div", { doc: env.doc, all: env.all, parent: td, style: { opacity: "0", pointerEvents: "none" }, rect: { left: 420, top: 48, right: 490, bottom: 76, width: 70, height: 28 } });
  const btn = makeEl("button", { doc: env.doc, all: env.all, parent: ops, rect: { left: 420, top: 48, right: 490, bottom: 76, width: 70, height: 28 } });
  const pr = probe(btn);
  if (!pr.shouldHover || pr.containerTag !== "tr") {
    throw new Error("Case D table row hover failed: " + JSON.stringify(pr));
  }
}
console.log("HOVER_REVEAL_JS_OK");
"""
        )
        proc = subprocess.run(["node", "-e", node_script], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        self.assertIn("HOVER_REVEAL_JS_OK", proc.stdout)

        # 2. Async BrowserEngine.dispatch end-to-end tests:
        #    (a) Hover reveals button -> standard click (NEVER force=True) succeeds in ms with clickStrategy="hover_reveal"
        #    (b) Hover fails to uncover target -> falls back to pointer_intercepted_non_modal, zero force/misclick
        #    (c) Real <div role="dialog"> modal -> ZERO mouse.move, returns pointer_intercepted_modal
        #    (d) control_check raises HandoffInterrupted before hover -> exitCode=125, zero mouse.move/click
        async def scenario():
            class _FakeMouse:
                def __init__(self, on_move=lambda x, y: None):
                    self.moves = []
                    self._on_move = on_move

                async def move(self, x, y):
                    self.moves.append((x, y))
                    self._on_move(x, y)

            class _FakePage:
                url = "https://app.example.test/list"
                main_frame = object()

                def __init__(self, on_move=lambda x, y: None):
                    self.mouse = _FakeMouse(on_move)

                def is_closed(self):
                    return False

                async def title(self):
                    return "List"

                async def evaluate(self, *_a):
                    return None

            class _FakeCtx:
                def __init__(self, p):
                    self.pages = [p]

            class _FakeBrowser:
                def is_connected(self):
                    return True

            # (a) Hover reveals row button -> clickStrategy="hover_reveal", zero force=True, fast (<0.5s)
            row_state = {"hovered": False}

            class _HoverRevealElem:
                def __init__(self, *, reveal_on_hover: bool = True, has_modal: bool = False):
                    self.reveal_on_hover = reveal_on_hover
                    self.has_modal = has_modal
                    self.click_calls = []

                async def scroll_into_view_if_needed(self, timeout=4000):
                    return None

                async def evaluate(self, script, *_a):
                    if script == HOVER_REVEAL_PROBE_JS:
                        if self.has_modal:
                            return {"shouldHover": False, "hasActiveModal": True}
                        return {
                            "shouldHover": True,
                            "hoverPoint": {"x": 160, "y": 44},
                            "targetPoint": {"x": 296, "y": 44},
                            "hasHiddenStyle": True,
                            "containerTag": "li",
                        }
                    if script == HOVER_REVEAL_VERIFY_JS:
                        if self.has_modal:
                            return {"ready": False, "hasActiveModal": True, "effectiveOpacity": 0}
                        if self.reveal_on_hover and row_state["hovered"]:
                            return {"ready": True, "hasActiveModal": False, "effectiveOpacity": 1.0, "localPoint": {"x": 296, "y": 44}}
                        return {"ready": False, "hasActiveModal": False, "effectiveOpacity": 0}
                    if "classifyBlocker" in str(script):
                        if self.has_modal:
                            return {
                                "category": "pointer_intercepted_modal",
                                "blockerTag": "div",
                                "blockerRole": "dialog",
                                "modalKind": "auth",
                                "modalCloseable": True,
                                "hitSelf": False,
                                "localPoint": {"x": 296, "y": 44},
                            }
                        return {
                            "category": "pointer_intercepted_non_modal",
                            "blockerTag": "div",
                            "blockerRole": "",
                            "hitSelf": False,
                            "localPoint": {"x": 296, "y": 44},
                        }
                    return ""

                async def click(self, **kwargs):
                    self.click_calls.append(dict(kwargs))
                    if kwargs.get("force"):
                        raise AssertionError("Hover-reveal MUST NEVER use force=True!")
                    if self.reveal_on_hover and row_state["hovered"] and not self.has_modal:
                        return None
                    raise TimeoutError(
                        'ElementHandle.click: Timeout 300ms exceeded. '
                        '<div class="row-bg">Cover</div> intercepts pointer events'
                    )

                async def dispose(self):
                    return None

            page_ok = _FakePage(on_move=lambda _x, _y: row_state.update(hovered=True))
            eng_ok = BrowserEngine()
            eng_ok._browser = _FakeBrowser()
            eng_ok._context = _FakeCtx(page_ok)
            eng_ok._active_page = page_ok
            el_ok = _HoverRevealElem(reveal_on_hover=True, has_modal=False)

            async def _res_ok(_p, _a, deadline=None):
                return el_ok, "ref:12", page_ok.main_frame

            eng_ok._resolve_element_handle = _res_ok  # type: ignore[method-assign]
            t0 = time.monotonic()
            res_ok = await eng_ok.dispatch({"action": "click", "ref": 12, "include_context": False})
            elapsed_ok = time.monotonic() - t0
            self.assertEqual(res_ok["exitCode"], 0, res_ok)
            self.assertLess(elapsed_ok, 0.5, f"Hover-reveal click should finish quickly, took {elapsed_ok:.3f}s")
            self.assertEqual(res_ok["result"].get("clickStrategy"), "hover_reveal")
            self.assertEqual(page_ok.mouse.moves, [(160.0, 44.0)])
            self.assertEqual(len(el_ok.click_calls), 1)
            self.assertNotIn("force", el_ok.click_calls[0])

            # (b) Hover does NOT reveal target -> falls back to structured pointer_intercepted_non_modal
            row_state["hovered"] = False
            page_fail = _FakePage(on_move=lambda _x, _y: row_state.update(hovered=True))
            eng_fail = BrowserEngine()
            eng_fail._browser = _FakeBrowser()
            eng_fail._context = _FakeCtx(page_fail)
            eng_fail._active_page = page_fail
            el_fail = _HoverRevealElem(reveal_on_hover=False, has_modal=False)

            async def _res_fail(_p, _a, deadline=None):
                return el_fail, "ref:13", page_fail.main_frame

            eng_fail._resolve_element_handle = _res_fail  # type: ignore[method-assign]
            res_fail = await eng_fail.dispatch({"action": "click", "ref": 13, "timeout_ms": 400, "include_context": False})
            self.assertEqual(res_fail["exitCode"], 1)
            self.assertEqual(res_fail["result"].get("errorCategory"), "pointer_intercepted_non_modal")
            self.assertEqual(res_fail["result"].get("clickStrategy"), "standard")
            self.assertEqual(len(page_fail.mouse.moves), 1)
            self.assertEqual(len(el_fail.click_calls), 1)

            # (c) Real modal dialog present -> ZERO mouse.move, returns pointer_intercepted_modal
            page_modal = _FakePage()
            eng_modal = BrowserEngine()
            eng_modal._browser = _FakeBrowser()
            eng_modal._context = _FakeCtx(page_modal)
            eng_modal._active_page = page_modal
            el_modal = _HoverRevealElem(reveal_on_hover=True, has_modal=True)

            async def _res_modal(_p, _a, deadline=None):
                return el_modal, "ref:14", page_modal.main_frame

            eng_modal._resolve_element_handle = _res_modal  # type: ignore[method-assign]
            res_modal = await eng_modal.dispatch({"action": "click", "ref": 14, "timeout_ms": 400, "include_context": False})
            self.assertEqual(res_modal["exitCode"], 1)
            self.assertEqual(res_modal["result"].get("errorCategory"), "pointer_intercepted_modal")
            self.assertEqual(res_modal["result"].get("clickStrategy"), "standard")
            self.assertEqual(len(page_modal.mouse.moves), 0, "Real modal MUST prevent any hover mouse.move")

            # (d) control_check raises HandoffInterrupted -> exitCode 125, zero mouse.move / click
            page_ho = _FakePage()
            eng_ho = BrowserEngine()
            eng_ho._browser = _FakeBrowser()
            eng_ho._context = _FakeCtx(page_ho)
            eng_ho._active_page = page_ho
            el_ho = _HoverRevealElem(reveal_on_hover=True, has_modal=False)

            async def _res_ho(_p, _a, deadline=None):
                return el_ho, "ref:15", page_ho.main_frame

            eng_ho._resolve_element_handle = _res_ho  # type: ignore[method-assign]

            async def _interrupt(_rev):
                raise HandoffInterrupted("user took control")

            res_ho = await eng_ho.dispatch({"action": "click", "ref": 15, "include_context": False}, control_check=_interrupt)
            self.assertEqual(res_ho["exitCode"], 125)
            self.assertTrue(res_ho.get("handoff"))
            self.assertEqual(len(page_ho.mouse.moves), 0)
            self.assertEqual(len(el_ho.click_calls), 0)

        asyncio.run(scenario())

    def test_hover_reveal_unoccluded_opacity_zero_shadow_modal_and_url_env_sanitization(self):
        """Regression audit: unoccluded opacity:0 target triggers hover-reveal, Shadow DOM modal blocks it,
        fixed overlay outside row blocks it, CDP target URL strips user:pass@, and desktop_engine scrubs extra secrets."""
        import subprocess
        from runtime.automation.browser_engine import (
            HOVER_REVEAL_PROBE_JS,
            HOVER_REVEAL_VERIFY_JS,
            _sanitize_cdp_target_url,
        )
        from runtime.automation.desktop_engine import scrubbed_desktop_env

        js_harness = r"""
const PROBE = __PROBE__;
const VERIFY = __VERIFY__;

function mkEl(opts = {}) {
  const el = {
    nodeType: opts.nodeType ?? 1,
    isConnected: true,
    tagName: (opts.tag || 'DIV').toUpperCase(),
    className: opts.className || '',
    id: opts.id || '',
    attributes: opts.attrs || {},
    styleMap: opts.style || {},
    rect: opts.rect || { left: 10, top: 10, width: 100, height: 30, right: 110, bottom: 40 },
    parentElement: null,
    parentNode: null,
    children: [],
    shadowRoot: opts.shadowRoot || null,
    host: opts.host || null,
    ownerDocument: null,
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k); },
    getBoundingClientRect() { return this.rect; },
    contains(other) {
      let cur = other;
      while (cur) { if (cur === this) return true; cur = cur.parentElement || cur.parentNode; }
      return false;
    },
    getRootNode() {
      let cur = this;
      while (cur.parentElement || cur.parentNode) cur = cur.parentElement || cur.parentNode;
      return cur;
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const ch of (n.children || [])) {
          if (matchesSimple(ch, sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    },
    matches(sel) { return matchesSimple(this, sel); },
  };
  return el;
}
function matchesSimple(el, sel) {
  return sel.split(',').some((part) => {
    const s = part.trim();
    if (s === '[role="dialog"]' || s === '[role="alertdialog"]') return el.getAttribute('role') === s.slice(7, -2);
    if (s === '[aria-modal="true"]') return el.getAttribute('aria-modal') === 'true';
    if (s === 'dialog[open]') return el.tagName === 'DIALOG' && el.getAttribute('open') !== null;
    if (s === '[role="row"]' || s === '[role="listitem"]' || s === '[role="option"]' || s === '[role="treeitem"]') return el.getAttribute('role') === s.slice(7, -2);
    if (s === 'li' || s === 'tr' || s === 'article') return el.tagName === s.toUpperCase();
    return false;
  });
}
function append(parent, child) {
  child.parentElement = parent.host ? null : parent;
  child.parentNode = parent;
  child.ownerDocument = globalThis.document;
  parent.children.push(child);
  return child;
}

globalThis.window = {
  innerWidth: 1280,
  innerHeight: 800,
  getComputedStyle(el) {
    return Object.assign({ display: 'block', visibility: 'visible', opacity: '1', pointerEvents: 'auto', position: 'static', zIndex: '0' }, el.styleMap || {});
  },
};
globalThis.document = {
  defaultView: globalThis.window,
  documentElement: mkEl({ tag: 'HTML' }),
  body: mkEl({ tag: 'BODY', rect: { left: 0, top: 0, width: 1280, height: 800, right: 1280, bottom: 800 } }),
  querySelectorAll(sel) { return this.body.querySelectorAll(sel); },
  elementFromPoint(x, y) { return typeof globalThis.__hitFn === 'function' ? globalThis.__hitFn(x, y) : (globalThis.__hitTarget || null); },
};
append(document.documentElement, document.body);

// Case 1: Unoccluded opacity:0 button inside <li> (blocker === el)
const ul = append(document.body, mkEl({ tag: 'UL', rect: { left: 0, top: 0, width: 400, height: 200, right: 400, bottom: 200 } }));
const li = append(ul, mkEl({ tag: 'LI', rect: { left: 0, top: 0, width: 400, height: 48, right: 400, bottom: 48 } }));
const btn = append(li, mkEl({ tag: 'BUTTON', style: { opacity: '0' }, rect: { left: 320, top: 10, width: 40, height: 28, right: 360, bottom: 38 } }));
globalThis.__hitFn = (x) => (x >= 320 ? btn : li);
const c1 = PROBE(btn);

// Case 2: Fixed non-modal overlay OUTSIDE <li> blocking an opacity:0 button -> MUST reject (shouldHover: false)
const fixedBar = append(document.body, mkEl({ tag: 'DIV', style: { position: 'fixed', zIndex: '50' }, rect: { left: 0, top: 0, width: 1280, height: 60, right: 1280, bottom: 60 } }));
globalThis.__hitFn = () => fixedBar;
const c2 = PROBE(btn);

// Case 3: Modal inside ShadowRoot ancestor -> MUST detect hasActiveModal: true in both probe and verify!
const shadowHost = append(document.body, mkEl({ tag: 'DIV', rect: { left: 0, top: 0, width: 500, height: 300, right: 500, bottom: 300 } }));
const shadowRoot = mkEl({ tag: '#SHADOW', nodeType: 11, host: shadowHost, rect: { left: 0, top: 0, width: 500, height: 300, right: 500, bottom: 300 } });
shadowHost.shadowRoot = shadowRoot;
const sLi = append(shadowRoot, mkEl({ tag: 'LI', rect: { left: 10, top: 10, width: 380, height: 48, right: 390, bottom: 58 } }));
const sBtn = append(sLi, mkEl({ tag: 'BUTTON', style: { opacity: '0' }, rect: { left: 320, top: 18, width: 40, height: 28, right: 360, bottom: 46 } }));
const sModal = append(shadowRoot, mkEl({ tag: 'DIV', attrs: { role: 'dialog', 'aria-modal': 'true' }, style: { position: 'fixed', zIndex: '999' }, rect: { left: 50, top: 20, width: 400, height: 220, right: 450, bottom: 240 } }));
shadowRoot.elementFromPoint = () => globalThis.__shadowHit;
globalThis.__hitFn = () => shadowHost;
globalThis.__shadowHit = sModal;
const c3Probe = PROBE(sBtn);
sBtn.styleMap.opacity = '1';
globalThis.__shadowHit = sBtn;
const c3Verify = VERIFY(sBtn);

console.log(JSON.stringify({ c1, c2, c3Probe, c3Verify }));
""".replace("__PROBE__", HOVER_REVEAL_PROBE_JS).replace("__VERIFY__", HOVER_REVEAL_VERIFY_JS)

        proc = subprocess.run(["node", "-e", js_harness], capture_output=True, text=True, check=True, timeout=15)
        out = json.loads(proc.stdout)
        self.assertTrue(out["c1"]["shouldHover"], f"Unoccluded opacity:0 target inside <li> must trigger hover-reveal: {out['c1']}")
        self.assertTrue(out["c1"]["hasHiddenStyle"])
        self.assertEqual(out["c1"]["containerTag"], "li")
        self.assertFalse(out["c2"]["shouldHover"], f"Fixed overlay outside hoverContainer must NOT trigger hover-reveal: {out['c2']}")
        self.assertTrue(out["c3Probe"]["hasActiveModal"], f"Shadow DOM modal must be detected by probe: {out['c3Probe']}")
        self.assertFalse(out["c3Probe"]["shouldHover"])
        self.assertTrue(out["c3Verify"]["hasActiveModal"], f"Shadow DOM modal must be detected by verify: {out['c3Verify']}")
        self.assertFalse(out["c3Verify"]["ready"])

        # CDP target URL sanitizer MUST strip user:pass@ credentials and query strings
        san = _sanitize_cdp_target_url("https://alice:super-secret-pass@example.com:8443/app/inbox?token=xyz#frag")
        self.assertEqual(san, "https://example.com:8443/app/inbox")
        self.assertNotIn("super-secret-pass", san)
        self.assertNotIn("alice", san)
        self.assertNotIn("xyz", san)

        # desktop_engine scrubbed env strips synced secrets
        from unittest import mock as _mock
        with _mock.patch.dict(os.environ, {
            "TAVILY_API_KEY": "tvly-secret",
            "VSCODE_GIT_ASKPASS_EXTRA_ARGS": "--secret",
            "CODEBUDDY_TOKEN": "cb-secret",
            "ACC_PRODUCT_CONFIG_KEY": "acc-secret",
            "SAFE_VAR": "keep-me",
        }, clear=False):
            env = scrubbed_desktop_env(":99", Path("/workspace"))
            for k in ("TAVILY_API_KEY", "VSCODE_GIT_ASKPASS_EXTRA_ARGS", "CODEBUDDY_TOKEN", "ACC_PRODUCT_CONFIG_KEY"):
                self.assertNotIn(k, env, f"desktop_engine scrubbed_desktop_env must strip {k}")
            self.assertEqual(env.get("SAFE_VAR"), "keep-me")


if __name__ == "__main__":
    unittest.main()
