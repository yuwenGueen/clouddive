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
    BrowserEngine,
    ELEMENT_OVERLAY_PROBE_JS,
    SNAPSHOT_COLLECTOR_JS,
    WINDOW_METRICS_JS,
    _format_snapshot_lines,
    _is_page_crashed_error,
    _map_viewport_point_to_desktop,
    _map_viewport_rect_to_desktop,
    _normalize_url,
    _score_tab_match,
)
from automation.daemon import AutomationDaemon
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


if __name__ == "__main__":
    unittest.main()
