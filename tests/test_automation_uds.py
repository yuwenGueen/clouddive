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
import unittest

REPO_ROOT = Path(__file__).resolve().parent.parent
RUNTIME_DIR = REPO_ROOT / "runtime"
sys.path.insert(0, str(RUNTIME_DIR))

from automation import HandoffInterrupted
from automation.browser_engine import BrowserEngine, SNAPSHOT_COLLECTOR_JS, _format_snapshot_lines, _normalize_url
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

                async def evaluate_handle(self, _expr, ref_id):
                    return _FakeHandle(_FakeElement(f"ref:{ref_id}"))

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

            # 4. Missing all of value/content/text still raises clear error
            err_out = await engine.dispatch({"action": "type", "ref": 2})
            self.assertEqual(err_out["exitCode"], 1)
            self.assertIn("type requires a 'value' string.", err_out["result"]["error"])

        asyncio.run(scenario())


if __name__ == "__main__":
    unittest.main()
