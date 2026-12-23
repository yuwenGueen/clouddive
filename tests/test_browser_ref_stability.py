"""Exercise the actual collector and Playwright dispatch on isolated, local HTML."""

from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "runtime"))
from automation.browser_engine import BrowserEngine

try:
    from playwright.async_api import async_playwright
except ImportError:
    async_playwright = None


@unittest.skipUnless(async_playwright, "requires Playwright and Chrome or Chromium")
class BrowserRefStability(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        pw = await async_playwright().start()
        self.addAsyncCleanup(pw.stop)
        try:
            browser = await pw.chromium.launch(channel="chrome")
        except Exception as err:
            if "not found" not in str(err):
                raise
            if not Path(pw.chromium.executable_path).exists():
                self.skipTest("Chrome or Chromium not installed")
            browser = await pw.chromium.launch(executable_path=pw.chromium.executable_path)
        self.addAsyncCleanup(browser.close)
        self.engine = BrowserEngine()
        self.engine._browser = browser
        self.engine._context = await browser.new_context()
        self.page = self.engine._active_page = await self.engine._context.new_page()

    async def run_action(self, action, **kwargs):
        response = await self.engine.dispatch({"action": action, **kwargs})
        self.assertEqual(response["exitCode"], 0, response)
        return response["result"]

    async def assert_stale(self, ref):
        response = await self.engine.dispatch({"action": "press", "ref": ref, "key": "Enter"})
        self.assertEqual(response["exitCode"], 1)
        self.assertFalse(response["result"]["ok"])
        self.assertIn(f"ref #{ref} not found on current page", response["result"]["error"])

    async def test_dropdown_keeps_original_refs_and_prioritizes_controls(self):
        await self.page.set_content("""
            <a style="position:absolute;top:2000px">Footer</a>
            <nav></nav>
            <input id="origin" placeholder="出发地">
            <input id="dest" placeholder="到达地">
            <input placeholder="出发日期">
            <a href="#" onclick="window.queried=true">查 询</a>
            <iframe srcdoc="<input placeholder='嵌套表单'>"></iframe>
            <script>
              document.querySelector("nav").innerHTML = Array.from({length:35},
                (_, i) => '<a href="#">导航' + i + '</a> ').join("");
              document.querySelector("#origin").oninput = () => {
                const menu = document.createElement("div");
                menu.innerHTML = Array.from({length:10},
                  (_, i) => '<span role="option">盐城' + i + '</span> ').join("");
                document.body.prepend(menu);
              };
            </script>
        """)

        def refs(result):
            return {e["name"]: e["ref"] for e in result["elements"]}

        initial = refs(await self.run_action("snapshot", scope="viewport"))
        self.assertEqual(initial, refs(await self.run_action("snapshot", scope="viewport")))
        full = refs(await self.run_action("snapshot", scope="full"))
        self.assertGreater(full["Footer"], max(initial.values()))
        self.assertEqual(initial, {name: full[name] for name in initial})
        compact = await self.engine._collect_compact_context(self.page)
        controls = {"出发地", "到达地", "出发日期", "查 询", "嵌套表单"}
        self.assertEqual({e["name"] for e in compact["elements"][:5]}, controls)
        filled = await self.run_action("fill", ref=initial["出发地"], value="盐城")
        self.assertIn("<input> 出发地", filled["target"])
        self.assertEqual(len(filled["elements"]), 45)
        after = refs(filled)
        self.assertEqual({name: after[name] for name in controls}, {name: initial[name] for name in controls})
        options = [after[f"盐城{i}"] for i in range(10)]
        self.assertEqual(options, list(range(max(full.values()) + 1, max(full.values()) + 11)))
        self.assertEqual({e["ref"] for e in filled["elements"][:11]}, {*options, initial["出发地"]})
        self.assertEqual(after["查 询"], refs(await self.run_action("snapshot"))["查 询"])

        typed = await self.run_action("type", ref=initial["到达地"], value="上海")
        self.assertIn("<input> 到达地", typed["target"])
        self.assertEqual(await self.page.input_value("#dest"), "上海")
        await self.run_action("fill", ref=initial["嵌套表单"], value="iframe")
        self.assertEqual(await self.page.frames[1].input_value("input"), "iframe")
        clicked = await self.run_action("click", ref=initial["查 询"])
        self.assertIn("<a> 查 询", clicked["target"])
        self.assertTrue(await self.page.evaluate("window.queried"))

        await self.page.evaluate("document.querySelector('#dest').remove()")
        await self.run_action("snapshot")
        self.assertNotIn(initial["到达地"], self.engine._frame_ref_maps[self.page].by_id)
        await self.assert_stale(initial["到达地"])

    async def test_press_focus_and_document_tab_and_frame_invalidation(self):
        await self.page.set_content("""
            <input id="a" placeholder="A"><input id="b" aria-label="B">
            <button>Confirm</button>
            <iframe srcdoc="<input placeholder='Inner'>"></iframe>
            <script>
              window.pressed = [];
              document.onkeydown = e => pressed.push([e.target.id || e.target.innerText, e.key]);
            </script>
        """)
        elems = (await self.run_action("snapshot"))["elements"]
        first, second, _, inner = [e["ref"] for e in elems]
        await self.page.focus("#a")
        await self.assert_stale(999)
        await self.run_action("press", ref=second, key="Enter")
        await self.run_action("press", key="Escape")
        await self.run_action("press", selector="#a", key="Enter")
        await self.run_action("press", role="textbox", name="B", key="Enter")
        await self.run_action("press", text="Confirm", key="Enter")
        self.assertEqual(await self.page.evaluate("pressed"), [
            ["b", "Enter"], ["b", "Escape"], ["a", "Enter"], ["b", "Enter"], ["Confirm", "Enter"],
        ])

        frame = self.page.frames[1]
        await frame.goto("data:text/html,<input placeholder='Replacement'>")
        replacement = (await self.run_action("snapshot"))["elements"][-1]["ref"]
        self.assertGreater(replacement, inner)
        await self.assert_stale(inner)
        await self.run_action("press", ref=replacement, key="x")
        self.assertEqual(await frame.input_value("input"), "x")
        await self.page.evaluate("document.querySelector('iframe').remove()")
        await self.run_action("snapshot")
        await self.assert_stale(replacement)

        other = await self.engine._context.new_page()
        await other.set_content("<input>")
        await self.run_action("switch_tab", index=1)
        await self.assert_stale(first)
        await self.run_action("switch_tab", index=0)
        await other.close()
        self.assertNotIn(other, self.engine._frame_ref_maps)
        await self.run_action("press", key="Enter", ref=first)
        await self.page.goto("data:text/html,<input autofocus>")
        await self.assert_stale(first)
        fresh = (await self.run_action("snapshot"))["elements"][0]["ref"]
        self.assertGreater(fresh, replacement)
        await self.assert_stale(first)
        await self.run_action("press", ref=fresh, key="x")
        self.assertEqual(await self.page.input_value("input"), "x")
        await self.page.evaluate("delete window.__cdRefMap")
        await self.assert_stale(fresh)
        regenerated = (await self.run_action("snapshot"))["elements"][0]["ref"]
        self.assertGreater(regenerated, fresh)
        await self.assert_stale(fresh)
