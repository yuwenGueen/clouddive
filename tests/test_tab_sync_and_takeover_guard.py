import asyncio
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "runtime"))

from automation.browser_engine import BrowserEngine  # noqa: E402


class _FakePage:
    def __init__(self, url: str, title: str, *, visible: bool = False, focused: bool = False):
        self.url = url
        self._title = title
        self.visible = visible
        self.focused = focused
        self.closed = False
        self.events: list[str] = []

    def is_closed(self) -> bool:
        return self.closed

    async def title(self) -> str:
        return self._title

    async def bring_to_front(self) -> None:
        self.events.append("bring_to_front")

    async def goto(self, url: str, **kwargs) -> None:
        self.events.append(f"goto:{url}")
        self.url = url

    async def evaluate(self, script: str, *args):
        if "visibilityState" in script:
            return {"visible": self.visible, "focused": self.focused}
        return self._title


class _FakeContext:
    def __init__(self, pages):
        self.pages = pages


class _FakeBrowser:
    def __init__(self, ctx):
        self.contexts = [ctx]
        self._connected = True
        self.closed = False

    def is_connected(self) -> bool:
        return self._connected and not self.closed

    async def close(self) -> None:
        self.closed = True
        self._connected = False


class _FakePlaywright:
    def __init__(self):
        self.stopped = False

    async def stop(self) -> None:
        self.stopped = True


class TestTabForegroundSyncAndFocus(unittest.IsolatedAsyncioTestCase):
    async def test_after_human_control_return_active_page_syncs_to_real_visible_tab(self):
        # Tab 3 is stale 12306; Tab 4 is Bilibili which user visually switched to during takeover.
        p12306 = _FakePage("https://kyfw.12306.cn/otn/resources/login.html", "12306", visible=False, focused=False)
        pbili = _FakePage("https://account.bilibili.com/account/home", "Bilibili", visible=True, focused=True)
        pother = _FakePage("https://www.douyin.com/", "Douyin", visible=False, focused=False)
        ctx = _FakeContext([p12306, pbili, pother])

        engine = BrowserEngine(cdp_url="http://127.0.0.1:9222")
        engine._browser = _FakeBrowser(ctx)
        engine._context = ctx
        engine._active_page = p12306

        # Simulate takeover -> user switches visually to pbili -> return to agent
        engine.notify_control_state("user", 4)
        engine.notify_control_state("agent", 4)
        self.assertTrue(engine._needs_foreground_sync)

        picked = await engine._get_active_page(observe_current=False)
        self.assertIs(picked, pbili)
        self.assertIs(engine._active_page, pbili)
        self.assertFalse(engine._needs_foreground_sync)

    async def test_after_detach_reconnect_picks_visible_tab_not_blindly_last_tab(self):
        p12306 = _FakePage("https://kyfw.12306.cn/login", "12306", visible=False, focused=False)
        pbili = _FakePage("https://account.bilibili.com/account/home", "Bilibili", visible=True, focused=False)
        pdouyin = _FakePage("https://www.douyin.com/", "Douyin", visible=False, focused=False)
        ctx = _FakeContext([p12306, pbili, pdouyin])

        engine = BrowserEngine(cdp_url="http://127.0.0.1:9222")
        pw = _FakePlaywright()
        engine._playwright = pw
        engine._browser = _FakeBrowser(ctx)
        engine._context = ctx
        engine._active_page = p12306

        # detach() keeps Playwright driver warm while releasing Chrome CDP connection
        det = await engine.detach()
        self.assertTrue(det["detached"])
        self.assertIsNone(engine._browser)
        self.assertIs(engine._playwright, pw)
        self.assertFalse(pw.stopped)
        self.assertTrue(engine._needs_foreground_sync)

        # Simulate reconnected browser with 3 tabs where middle tab (pbili) is visibly open
        engine._browser = _FakeBrowser(ctx)
        engine._context = ctx
        picked = await engine._get_active_page(observe_current=False)
        self.assertIs(picked, pbili)

    async def test_open_brings_tab_to_front_before_and_after_goto_and_focus_tab_works(self):
        p = _FakePage("https://kyfw.12306.cn/login", "12306", visible=True, focused=True)
        ctx = _FakeContext([p])

        engine = BrowserEngine(cdp_url="http://127.0.0.1:9222")
        engine._browser = _FakeBrowser(ctx)
        engine._context = ctx
        engine._active_page = p

        res = await engine._run_action("open", {"url": "https://account.bilibili.com/account/home"}, None, None)
        self.assertTrue(res["ok"])
        self.assertEqual(p.events[0], "bring_to_front")
        self.assertIn("goto:https://account.bilibili.com/account/home", p.events)
        self.assertEqual(p.events[-1], "bring_to_front")

        p.events.clear()
        fres = await engine._run_action("focus_tab", {}, None, None)
        self.assertTrue(fres["ok"])
        self.assertEqual(fres["action"], "focus_tab")
        self.assertEqual(p.events, ["bring_to_front"])


if __name__ == "__main__":
    unittest.main()
