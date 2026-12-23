"""Offline browser engine and file sandbox regression tests."""

import asyncio
from pathlib import Path
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "runtime"))
from automation import HandoffInterrupted
from automation.browser_engine import BrowserEngine, _upload_paths

try:
    from playwright.async_api import async_playwright
except ImportError:
    async_playwright = None


class UploadSandbox(unittest.TestCase):
    def test_reject_outside_runtime_credentials_and_nonfiles(self):
        with tempfile.TemporaryDirectory(dir="/tmp") as directory, \
                tempfile.TemporaryDirectory(dir="/tmp", prefix="clouddive-") as internal:
            base = Path(directory)
            allowed = base / "ticket.txt"
            allowed.write_text("ticket")
            for key, value in (("files", [str(allowed)]), ("paths", [str(allowed)]), ("path", str(allowed))):
                self.assertEqual(_upload_paths({key: value}), [str(allowed.resolve())])
            invalid = [base, base / "missing", Path("/tmp/../../etc/hosts")]
            for target in (".env", ".env.production", ".ssh/authorized_keys", "keys/foo",
                           "secrets/a", ".aws/credentials", "test.pem", "private.key"):
                path = base / target
                path.parent.mkdir(exist_ok=True)
                path.touch()
                invalid.append(path)
            runtime = Path(internal) / "anything"
            runtime.touch()
            invalid.append(runtime)
            for idx, target in enumerate((runtime, base / ".env", Path("/etc/hosts"))):
                link = base / f"link{idx}"
                link.symlink_to(target)
                invalid.append(link)
            for files in [[], "ticket.txt", [None], ["relative"], *[[str(allowed), str(p)] for p in invalid]]:
                with self.subTest(files=files), self.assertRaises(ValueError):
                    _upload_paths({"files": files})


@unittest.skipUnless(async_playwright, "requires Playwright and Chrome or Chromium")
class BrowserParity(unittest.IsolatedAsyncioTestCase):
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

    async def test_station_autocomplete_and_popup_receipts(self):
        await self.page.set_content("""
          <title>查询</title><input id="station" value="旧站"><input id="code" type="hidden">
          <div id="choice_div"></div><button id="search">查询</button>
          <script>
            const station = document.querySelector('#station');
            let timer;
            station.onkeyup = e => {
              if (!e.isTrusted) return;
              if (e.key === "Enter") {
                if (document.querySelector('[role=option]')) code.value = 'YCH';
                return;
              }
              clearTimeout(timer);
              timer = setTimeout(() => {
                if (station.value === "盐城") choice_div.innerHTML = '<button role="option">盐城站</button>';
              }, 100);
            };
            search.onclick = () => {
              if (code.value === 'YCH') {
                const tab = window.open();
                tab.document.write('<title>车次</title><button>预订</button>');
                tab.document.close();
              }
            };
          </script>
        """)
        snap = await self.run_action("snapshot")
        self.assertNotIn("tabsSummary", snap)
        ref = snap["elements"][0]["ref"]
        typed = await self.run_action("type", target=f"@{ref}", value="盐城", clear=True, submit=True)
        self.assertEqual(await self.page.input_value("#code"), "YCH")
        self.assertIn("盐城站", [item.get("name") for item in typed["elements"]])
        result = await self.run_action("click", target='loc=role:button[name="查询"]')
        self.assertEqual(result["activeIndex"], 0)
        self.assertEqual(result["title"], "查询")
        self.assertEqual(result["popups"], [{"index": 1, "url": "about:blank", "title": "车次", "newFrom": 0}])
        self.assertFalse(result["tabsSummary"][1]["active"])
        self.assertEqual((await self.run_action("tabs"))["tabsSummary"][1]["newFrom"], 0)
        followed = await self.run_action("click", selector='text="查询"', follow_popup=True)
        self.assertEqual(followed["title"], "车次")
        self.assertEqual(followed["activeIndex"], 2)
        self.assertTrue(followed["tabsSummary"][-1]["active"])
        self.assertEqual(followed["elements"][0]["name"], "预订")

    async def test_submit_and_press_popups(self):
        await self.page.set_content('<input onkeydown="if(event.key===\'Enter\')window.open()">')
        for action in ("type", "fill", "press"):
            result = await self.run_action(action, target="input", key="Enter", value="ABC", submit=True)
            self.assertEqual(result["popups"][0]["newFrom"], 0)
            self.assertEqual(result["activeIndex"], 0)

    async def test_target_syntax_subtree_and_frame_refs(self):
        await self.page.set_content("""
          <button onclick="window.hit=0">SAVE   CHANGES</button>
          <form id="choice_div"><p>Options</p>
            <button type="button" onclick="window.hit=1">Save changes</button>
            <button type="button" onclick="window.hit=2">Save changes</button>
          </form>
          <a href="#tickets">Find trains</a>
          <iframe id="tickets" srcdoc="<section>Trips<button id='seat'>Seat</button></section>"></iframe>
          <button style="position:absolute;top:2000px">Footer</button>
        """)
        frame = await self.run_action("snapshot", scope="subtree", root="#tickets")
        self.assertIn("Trips", frame["excerpt"])
        self.assertNotIn("Options", frame["snapshot"])
        full = await self.run_action("snapshot", scope="full")
        refs = {item["name"]: item["ref"] for item in full["elements"]}
        self.assertEqual(refs["Seat"], frame["elements"][0]["ref"])
        vp = await self.run_action("snapshot", scope="viewport")
        self.assertNotIn("Footer", vp["snapshot"])
        self.assertIn("Footer", full["snapshot"])
        for root in ("#choice_div", "loc=css:#choice_div"):
            sub = await self.run_action("snapshot", scope="subtree", root=root)
            self.assertEqual([item["name"] for item in sub["elements"]], ["Save changes"] * 2)
            self.assertNotIn("Trips", sub["excerpt"])
        for root in (refs["Seat"], f"@{refs['Seat']}"):
            sub = await self.run_action("snapshot", scope="subtree", root=root)
            self.assertEqual(sub["elements"][0]["ref"], refs["Seat"])
        for selector, expected in [
            ("text=save  changes", 0), ('text="Save changes"', 1),
            ('loc=role:button[name*="Save"] >> nth=-1', 2), ("css=form button >> nth=0", 1),
            ("loc=css:form button >> nth=1", 2), ("loc=role:button", 0),
        ]:
            await self.run_action("click", selector=selector)
            self.assertEqual(await self.page.evaluate("window.hit"), expected)
        await self.run_action("click", target="loc=href:tickets")
        self.assertTrue(self.page.url.endswith("#tickets"))
        await self.run_action("wait", target='text="Seat"', timeout_ms=1500)
        await self.run_action("click", target="loc=css:#seat")
        await self.run_action("click", target=f"ref={refs['Seat']}")

    async def test_wait_condition_budget_and_takeover(self):
        await self.page.set_content("<script>setTimeout(()=>window.ready=true,100)</script>")
        await self.run_action("wait", condition="window.ready === true")
        await self.run_action("wait", condition="() => window.ready")
        for kwargs in ({"condition": "false", "timeout": 180}, {"selector": "#absent", "timeout_ms": 200},
                       {"condition": "() => false"}):
            started = time.monotonic()
            response = await self.engine.dispatch({"action": "wait", **kwargs})
            self.assertEqual(response["exitCode"], 1)
            error = response["result"]["error"]
            self.assertIn("snapshot", error)
            self.assertIn("tabsSummary", error)
            expected = kwargs.get("timeout", kwargs.get("timeout_ms", 8000))
            self.assertIn(f"{expected}ms", error)
            self.assertLess(time.monotonic() - started, expected / 1000 + 1.5)

        started = time.monotonic()

        async def control_check(revision):
            if time.monotonic() - started > 0.15:
                raise HandoffInterrupted()

        interrupted = await self.engine.dispatch({"action": "wait", "condition": "false"}, control_check)
        self.assertEqual(interrupted["exitCode"], 125)
        self.assertLess(time.monotonic() - started, 1.0)

    async def test_fast_blocker_diagnostics_and_readonly(self):
        await self.page.set_content("""
          <input readonly id="date"><button>Search</button>
          <ul id="ul_list1" class="popcitylist" style="position:fixed;inset:0;margin:0">Select</ul>
        """)
        started = time.monotonic()
        result = await self.engine.dispatch({"action": "fill", "selector": "#date", "value": "2026"})
        self.assertIn("readonly", result["result"]["error"])
        self.assertLess(time.monotonic() - started, 1.5)
        for options, limit in (({}, 5.5), ({"timeout_ms": 350}, 1.5)):
            started = time.monotonic()
            result = await self.engine.dispatch({"action": "click", "target": "button", **options})
            self.assertLess(time.monotonic() - started, limit)
            self.assertIn("ul_list1", result["result"]["error"])
            self.assertIn("Escape", result["result"]["error"])

    async def test_upload_input_chooser_and_download(self):
        await self.page.set_content("""
          <input type=file hidden id=file>
          <button onclick="document.querySelector('#file').click()">Upload</button>
          <a download="../ticket.txt" href="data:text/plain,success">Download</a>
        """)
        with tempfile.TemporaryDirectory(dir="/tmp") as directory:
            base = Path(directory)
            self.engine.downloads_dir = base / "downloads"
            for selector, name in (("#file", "direct.txt"), ("button", "chooser.txt")):
                path = base / name
                path.write_text("file")
                receipt = await self.run_action("upload", target=selector, files=[str(path)])
                self.assertEqual(receipt["count"], 1)
                self.assertEqual(await self.page.eval_on_selector("#file", "el => el.files[0].name"), name)
            blocked = await self.engine.dispatch({"action": "upload", "path": "/tmp/../etc/hosts"})
            self.assertEqual(blocked["exitCode"], 1)
            download = (await self.run_action("click", target="a"))["download"]
            saved = Path(download["path"])
            self.assertEqual(saved.parent, self.engine.downloads_dir)
            self.assertTrue(download["suggestedFilename"].endswith("ticket.txt"))
            self.assertEqual(saved.read_text(), "success")
            self.assertTrue(download["url"].startswith("data:"))
