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
        # Pure semantic modal dialog (no site-specific class names, no full-viewport fixed smuggling)
        await self.page.set_content("""
          <input readonly id="date"><button id="target-btn" style="position:relative;width:120px;height:40px">Search</button>
          <div id="dlg_panel_1" role="dialog" aria-modal="true" style="position:absolute;left:0;top:0;width:240px;height:120px;z-index:10">City Picker Dialog</div>
        """)
        started = time.monotonic()
        result = await self.engine.dispatch({"action": "fill", "selector": "#date", "value": "2026"})
        self.assertIn("readonly", result["result"]["error"])
        self.assertLess(time.monotonic() - started, 1.5)
        for options, limit, max_to in (({}, 5.0, 4000), ({"timeout_ms": 350}, 0.9, 350)):
            started = time.monotonic()
            result = await self.engine.dispatch({"action": "click", "target": "#target-btn", **options})
            self.assertLess(time.monotonic() - started, limit)
            self.assertEqual(result["exitCode"], 1)
            self.assertEqual(result["result"].get("errorCategory"), "pointer_intercepted_modal")
            self.assertGreaterEqual(result["result"].get("timeoutMs", 0), 100)
            self.assertLessEqual(result["result"].get("timeoutMs", 999999), max_to)
            self.assertEqual(result["result"].get("clickStrategy"), "standard")
            self.assertIn('role="dialog"', result["result"]["error"])
            self.assertIn("Escape", result["result"]["error"])
            self.assertNotIn("dlg_panel_1", result["result"]["error"])
            self.assertNotIn("City Picker Dialog", result["result"]["error"])

        # Pure semantic non-modal overflow container (NO UI-library class names)
        await self.page.set_content("""
          <div style="position:relative;width:300px;height:60px">
            <button id="ov-target" style="position:absolute;left:10px;top:10px;width:120px;height:40px">Export</button>
            <nav id="overflow_nav_id" style="position:absolute;left:0;top:0;width:200px;height:60px;overflow:hidden">Overflow Label</nav>
          </div>
        """)
        ov_res = await self.engine.dispatch({"action": "click", "target": "#ov-target", "timeout_ms": 300})
        self.assertEqual(ov_res["exitCode"], 1)
        self.assertEqual(ov_res["result"].get("errorCategory"), "pointer_intercepted_non_modal")
        self.assertGreaterEqual(ov_res["result"].get("timeoutMs", 0), 100)
        self.assertLessEqual(ov_res["result"].get("timeoutMs", 999999), 300)
        self.assertIn("未发现弹窗", ov_res["result"]["error"])
        self.assertNotIn("Press Escape", ov_res["result"]["error"])
        self.assertNotIn("overflow_nav_id", ov_res["result"]["error"])
        self.assertNotIn("Overflow Label", ov_res["result"]["error"])

        # Shadow DOM cross-host modal + aria-modal="true" ancestor blocking pointer-events:none child
        await self.page.set_content("""
          <button id="sd-target" style="position:fixed;left:20px;top:20px;width:120px;height:40px">Go</button>
          <div id="sd-host" role="dialog" aria-modal="true" style="position:fixed;left:0;top:0;width:260px;height:140px;z-index:20"></div>
          <script>
            const host = document.getElementById("sd-host");
            const sr = host.attachShadow({ mode: "open" });
            sr.innerHTML = '<div style="width:100%;height:100%">Shadow Modal Panel</div>';
          </script>
        """)
        sd_res = await self.engine.dispatch({"action": "click", "target": "#sd-target", "timeout_ms": 300})
        self.assertEqual(sd_res["exitCode"], 1)
        self.assertEqual(sd_res["result"].get("errorCategory"), "pointer_intercepted_modal")

        await self.page.set_content("""
          <div aria-modal="true" style="position:fixed;left:0;top:0;width:260px;height:140px">
            <button id="pe-child" style="pointer-events:none;width:120px;height:40px">Child</button>
          </div>
        """)
        pe_res = await self.engine.dispatch({"action": "click", "target": "#pe-child", "timeout_ms": 300})
        self.assertEqual(pe_res["exitCode"], 1)
        self.assertEqual(pe_res["result"].get("errorCategory"), "pointer_intercepted_modal")

        # P1-5: Nested aria-modal="true" > overflow:hidden container > pointer-events:none child MUST NOT return non_modal!
        await self.page.set_content("""
          <div aria-modal="true" role="dialog" style="position:fixed;left:0;top:0;width:280px;height:160px">
            <div style="position:relative;overflow:hidden;width:220px;height:100px">
              <button id="pe-nested-ov" style="pointer-events:none;width:120px;height:40px">Nested Child</button>
            </div>
          </div>
        """)
        pe_ov_res = await self.engine.dispatch({"action": "click", "target": "#pe-nested-ov", "timeout_ms": 300})
        self.assertEqual(pe_ov_res["exitCode"], 1)
        self.assertNotEqual(pe_ov_res["result"].get("errorCategory"), "pointer_intercepted_non_modal")
        self.assertEqual(pe_ov_res["result"].get("errorCategory"), "pointer_intercepted_modal")

        # Permanent role=menu, inline combobox, and large fixed workspace MUST NOT misclassify as modal;
        # class="crashed" on blocker MUST NOT close page!
        await self.page.set_content("""
          <button id="ws-target" style="position:fixed;left:20px;top:20px;width:100px;height:40px">Go</button>
          <div class="crashed" role="menu" style="position:fixed;inset:0;z-index:20">Workspace Menu</div>
        """)
        ws_res = await self.engine.dispatch({"action": "click", "target": "#ws-target", "timeout_ms": 300})
        self.assertEqual(ws_res["exitCode"], 1)
        self.assertNotEqual(ws_res["result"].get("errorCategory"), "pointer_intercepted_modal")
        self.assertFalse(self.page.is_closed())

        # Nested interactive child / sibling control covering target -> non-modal
        await self.page.set_content("""
          <div style="position:relative;width:240px;height:60px">
            <button id="base-ctl" style="position:absolute;left:0;top:0;width:160px;height:40px">Base</button>
            <button id="nested-ctl" style="position:absolute;left:0;top:0;width:160px;height:40px;z-index:2">Nested Control</button>
          </div>
        """)
        nested_res = await self.engine.dispatch({"action": "click", "target": "#base-ctl", "timeout_ms": 300})
        self.assertEqual(nested_res["exitCode"], 1)
        self.assertEqual(nested_res["result"].get("errorCategory"), "pointer_intercepted_non_modal")
        self.assertNotIn("Nested Control", nested_res["result"]["error"])

        # Floating unlabeled div (neither modal nor non-modal container/interactive) -> unknown neutral hint
        await self.page.set_content("""
          <button id="unk-target" style="position:fixed;left:20px;top:20px;width:100px;height:40px">Go</button>
          <div id="opaque_box_42" style="position:fixed;left:10px;top:10px;width:140px;height:80px;z-index:50">Opaque</div>
        """)
        unk_res = await self.engine.dispatch({"action": "click", "target": "#unk-target", "timeout_ms": 300})
        self.assertEqual(unk_res["exitCode"], 1)
        self.assertEqual(unk_res["result"].get("errorCategory"), "pointer_intercepted_unknown")
        self.assertNotIn("Press Escape", unk_res["result"]["error"])
        self.assertNotIn("opaque_box_42", unk_res["result"]["error"])

        # Iframe target covered by parent-document modal backdrop -> pointer_intercepted_modal
        await self.page.set_content("""
          <iframe id="child" srcdoc="<button id='in-frame' style='width:120px;height:40px'>Inside</button>"
                  style="width:240px;height:120px;border:0"></iframe>
          <div role="dialog" aria-modal="true" id="parent_modal_box"
               style="position:fixed;inset:0;z-index:999">Parent Modal</div>
        """)
        frame_res = await self.engine.dispatch({"action": "click", "target": "#in-frame", "timeout_ms": 300})
        self.assertEqual(frame_res["exitCode"], 1)
        self.assertEqual(frame_res["result"].get("errorCategory"), "pointer_intercepted_modal")
        self.assertIn("Escape", frame_res["result"]["error"])
        self.assertNotIn("parent_modal_box", frame_res["result"]["error"])

        # Benign custom <label class="ph"> placeholder overlay covering <input>: type & fill succeed fast!
        await self.page.set_content("""
          <div class="search-box" style="position:relative;width:240px;height:36px">
            <input id="srch" type="text" style="width:240px;height:36px;box-sizing:border-box">
            <label class="ph" style="position:absolute;left:0;top:0;width:240px;height:36px;cursor:text"
                   onclick="document.getElementById('srch').focus();this.style.display='none'">Search music</label>
          </div>
        """)
        t_start = time.monotonic()
        t_res = await self.engine.dispatch({"action": "type", "target": "#srch", "value": "hello"})
        self.assertEqual(t_res["exitCode"], 0, t_res)
        self.assertLess(time.monotonic() - t_start, 1.5)
        self.assertIn(t_res["result"].get("focusStrategy"), ("label_fallback", "direct_focus"))
        self.assertEqual(await self.page.eval_on_selector("#srch", "el => el.value"), "hello")

        # Same-container <span> placeholder (stays visible until input event): fill still succeeds fast!
        await self.page.set_content("""
          <div class="field" style="position:relative;width:240px;height:36px">
            <input id="srch2" type="text" style="width:240px;height:36px;box-sizing:border-box"
                   oninput="if(this.value) document.getElementById('ph2').style.display='none'">
            <span id="ph2" style="position:absolute;left:0;top:0;width:240px;height:36px">Enter keyword</span>
          </div>
        """)
        f_start = time.monotonic()
        f_res = await self.engine.dispatch({"action": "fill", "target": "#srch2", "value": "world"})
        self.assertEqual(f_res["exitCode"], 0, f_res)
        self.assertLess(time.monotonic() - f_start, 1.5)
        self.assertEqual(f_res["result"].get("focusStrategy"), "direct_focus")
        self.assertEqual(await self.page.eval_on_selector("#srch2", "el => el.value"), "world")

        # Real <div role="dialog"> blocking <input>: type & fill MUST NOT bypass; snapshot shows [ACTIVE MODAL]!
        await self.page.set_content("""
          <input id="blocked-input" type="text" style="position:relative;width:220px;height:36px">
          <div role="dialog" aria-modal="true" style="position:fixed;inset:0;z-index:50;background:#fff">
            <h2>请扫码登录</h2>
            <button aria-label="关闭">×</button>
          </div>
        """)
        snap_res = await self.run_action("snapshot")
        self.assertIn("[ACTIVE MODAL]", snap_res["snapshot"])
        for act in ("type", "fill"):
            m_res = await self.engine.dispatch({"action": act, "target": "#blocked-input", "value": "blocked", "timeout_ms": 300})
            self.assertEqual(m_res["exitCode"], 1)
            self.assertEqual(m_res["result"].get("errorCategory"), "pointer_intercepted_modal")
            self.assertEqual(m_res["result"].get("modalKind"), "auth")
            self.assertEqual(await self.page.eval_on_selector("#blocked-input", "el => el.value"), "")

        # Hover-reveal row action button: li > .row-menu { opacity: 0 } revealed on li:hover!
        # Click auto-hovers the owning <li> in ms and clicks cleanly with clickStrategy="hover_reveal".
        await self.page.set_content("""
          <style>
            ul { list-style: none; padding: 0; margin: 0; }
            li.item-row { position: relative; width: 320px; height: 48px; }
            li.item-row .row-bg { position: absolute; inset: 0; z-index: 2; background: #eee; }
            li.item-row .row-menu { position: absolute; right: 8px; top: 8px; opacity: 0; z-index: 1; }
            li.item-row:hover .row-menu { opacity: 1; z-index: 5; }
          </style>
          <ul>
            <li class="item-row">
              <div class="row-bg">List Entry</div>
              <div class="row-menu">
                <button id="hover-act" style="width:60px;height:32px" onclick="window.__hoverHits=(window.__hoverHits||0)+1">Play</button>
              </div>
            </li>
          </ul>
        """)
        hr_start = time.monotonic()
        hr_res = await self.engine.dispatch({"action": "click", "target": "#hover-act"})
        self.assertEqual(hr_res["exitCode"], 0, hr_res)
        self.assertLess(time.monotonic() - hr_start, 1.2)
        self.assertEqual(hr_res["result"].get("clickStrategy"), "hover_reveal")
        self.assertEqual(await self.page.evaluate("window.__hoverHits || 0"), 1)

        # Same hover-reveal row blocked by a real <div role="dialog"> modal: MUST NEVER hover bypass!
        await self.page.set_content("""
          <style>
            ul { list-style: none; padding: 0; margin: 0; }
            li.item-row { position: relative; width: 320px; height: 48px; }
            li.item-row .row-bg { position: absolute; inset: 0; z-index: 2; }
            li.item-row .row-menu { position: absolute; right: 8px; top: 8px; opacity: 0; z-index: 1; }
            li.item-row:hover .row-menu { opacity: 1; z-index: 5; }
          </style>
          <ul>
            <li class="item-row">
              <div class="row-bg">List Entry</div>
              <div class="row-menu">
                <button id="hover-modal-act" style="width:60px;height:32px" onclick="window.__modalHoverHits=(window.__modalHoverHits||0)+1">Play</button>
              </div>
            </li>
          </ul>
          <div role="dialog" aria-modal="true" style="position:fixed;inset:0;z-index:50;background:#fff">Sign in required</div>
        """)
        hm_res = await self.engine.dispatch({"action": "click", "target": "#hover-modal-act", "timeout_ms": 300})
        self.assertEqual(hm_res["exitCode"], 1)
        self.assertEqual(hm_res["result"].get("errorCategory"), "pointer_intercepted_modal")
        self.assertEqual(hm_res["result"].get("clickStrategy"), "standard")
        self.assertEqual(await self.page.evaluate("window.__modalHoverHits || 0"), 0)

        # Non-hover-reveal permanent blocker inside <li>: returns pointer_intercepted_non_modal, never misclicks!
        await self.page.set_content("""
          <ul>
            <li style="position:relative;width:320px;height:48px">
              <button id="perm-blocked" style="position:absolute;right:8px;top:8px;width:60px;height:32px"
                      onclick="window.__permHits=(window.__permHits||0)+1">Play</button>
              <div style="position:absolute;inset:0;z-index:5;overflow:hidden">Permanent Cover</div>
            </li>
          </ul>
        """)
        pb_res = await self.engine.dispatch({"action": "click", "target": "#perm-blocked", "timeout_ms": 350})
        self.assertEqual(pb_res["exitCode"], 1)
        self.assertEqual(pb_res["result"].get("errorCategory"), "pointer_intercepted_non_modal")
        self.assertEqual(await self.page.evaluate("window.__permHits || 0"), 0)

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
