import importlib.machinery
import importlib.util
import json
import os
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CLI_PATH = ROOT / "cli" / "clouddive"


def load_cli():
    loader = importlib.machinery.SourceFileLoader("clouddive_cli_w3", str(CLI_PATH))
    spec = importlib.util.spec_from_loader("clouddive_cli_w3", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


class Wave3CliLocaleAndOverridesTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cli = load_cli()

    def _start_mock_gateway(self, api_token="wave3-cli-token-0123456789abcdef"):
        state = {
            "lang": "en_US.UTF-8",
            "chromeLang": "en-US",
            "tz": "UTC",
            "viewerLang": "auto",
            "defaultLiveLang": "en-US",
            "searchEngine": "google",
            "chromeTranslate": False,
            "fpsMode": "auto",
            "locale_posts": [],
            "fps_posts": [],
        }

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                pass

            def _send(self, code, payload):
                raw = json.dumps(payload).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def _authed(self):
                return self.headers.get("Authorization") == f"Bearer {api_token}"

            def do_GET(self):
                if self.path == "/health":
                    return self._send(200, {
                        "ok": True,
                        "ready": True,
                        "chrome": True,
                        "viewer": True,
                        "runtime": True,
                        "desktopSleeping": False,
                        "version": "1.0.0",
                        "profile": "standard",
                        "machineTier": "standard",
                        "effectiveLang": state["lang"],
                        "effectiveChromeLang": state["chromeLang"],
                        "effectiveTimezone": state["tz"],
                        "viewerLang": state["viewerLang"],
                        "defaultLiveLang": state["defaultLiveLang"],
                    })
                if not self._authed():
                    return self._send(401, {"ok": False, "error": "unauthorized"})
                if self.path == "/status":
                    return self._send(200, {
                        "ok": True,
                        "ready": True,
                        "chrome": True,
                        "viewer": True,
                        "runtime": True,
                        "desktopSleeping": False,
                        "version": "1.0.0",
                        "profile": "standard",
                        "machineTier": "standard",
                        "effectiveRegion": "global",
                        "effectiveLang": state["lang"],
                        "effectiveChromeLang": state["chromeLang"],
                        "effectiveTimezone": state["tz"],
                        "viewerLang": state["viewerLang"],
                        "defaultLiveLang": state["defaultLiveLang"],
                        "searchEngine": state["searchEngine"],
                        "effectiveConfig": {
                            "lang": {"value": state["lang"], "source": "runtime"},
                            "tz": {"value": state["tz"], "source": "runtime"},
                            "proxy": {"value": "http://user:LeakShouldBeRedacted@proxy.local:8080", "source": "env"},
                            "apiToken": {"value": "must-strip", "source": "env"},
                        },
                    })
                if self.path == "/desktop/locale":
                    return self._send(200, {
                        "ok": True,
                        "lang": state["lang"],
                        "effectiveLang": state["lang"],
                        "effectiveChromeLang": state["chromeLang"],
                        "tz": state["tz"],
                        "effectiveTimezone": state["tz"],
                        "viewerLang": state["viewerLang"],
                        "defaultLiveLang": state["defaultLiveLang"],
                        "searchEngine": state["searchEngine"],
                        "chromeTranslate": state["chromeTranslate"],
                        "desktopRestarted": False,
                    })
                return self._send(404, {"ok": False, "error": "not found"})

            def do_POST(self):
                if not self._authed():
                    return self._send(401, {"ok": False, "error": "unauthorized"})
                n = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(n).decode("utf-8")) if n > 0 else {}
                if self.path == "/viewer-ticket":
                    return self._send(200, {"ok": True, "ticket": "v1.test", "viewerPath": "/viewer/index.html?ticket=v1.test"})
                if self.path == "/desktop/locale":
                    state["locale_posts"].append(body)
                    if body.get("lang"):
                        val = body["lang"]
                        state["lang"] = "ja_JP.UTF-8" if val.lower().startswith("ja") else val
                        state["chromeLang"] = "ja-JP" if val.lower().startswith("ja") else "en-US"
                        state["defaultLiveLang"] = "ja-JP" if val.lower().startswith("ja") else "en-US"
                    if body.get("tz"):
                        state["tz"] = body["tz"]
                    if body.get("viewerLang"):
                        state["viewerLang"] = body["viewerLang"]
                    if body.get("searchEngine"):
                        state["searchEngine"] = body["searchEngine"]
                    if "chromeTranslate" in body:
                        state["chromeTranslate"] = bool(body["chromeTranslate"])
                    return self._send(200, {
                        "ok": True,
                        "lang": state["lang"],
                        "effectiveLang": state["lang"],
                        "effectiveChromeLang": state["chromeLang"],
                        "tz": state["tz"],
                        "effectiveTimezone": state["tz"],
                        "viewerLang": state["viewerLang"],
                        "defaultLiveLang": state["defaultLiveLang"],
                        "searchEngine": state["searchEngine"],
                        "chromeTranslate": state["chromeTranslate"],
                        "desktopRestarted": bool(body.get("applyToDesktop", True)),
                    })
                if self.path == "/fps":
                    state["fps_posts"].append(body)
                    state["fpsMode"] = body.get("fpsMode", "auto")
                    return self._send(200, {"ok": True, "fpsMode": state["fpsMode"]})
                return self._send(404, {"ok": False, "error": "not found"})

        srv = HTTPServer(("127.0.0.1", 0), Handler)
        th = threading.Thread(target=srv.serve_forever, daemon=True)
        th.start()
        self.addCleanup(srv.shutdown)
        self.addCleanup(srv.server_close)
        return srv, f"http://127.0.0.1:{srv.server_address[1]}", state, api_token

    def _make_docker_cfg(self, base_url, api_token, extra_env=None):
        tmp = tempfile.mkdtemp(prefix="cd-cli-w3-")
        self.addCleanup(lambda: os.system(f"rm -rf '{tmp}'"))
        env = {
            "CLOUDDIVE_CONFIG_DIR": tmp,
            "CLOUDDIVE_BACKEND": "docker",
            "CLOUDDIVE_DOCKER_URL": base_url,
            "CLOUDDIVE_API_TOKEN": api_token,
            **(extra_env or {}),
        }
        return self.cli.load_config(env=env)

    def test_mcp_tools_have_zero_scraping_wording(self):
        for tool in self.cli.MCP_TOOLS:
            desc = str(tool.get("description") or "")
            self.assertNotIn("scraping", desc.lower(), f"MCP tool {tool.get('name')} contains 'scraping'")

    def test_cli_up_overrides_locale_fps_and_redacts_proxy(self):
        _, base_url, state, token = self._start_mock_gateway()
        cfg = self._make_docker_cfg(base_url, token)

        res = self.cli.op_up(
            cfg,
            lang="ja",
            tz="Asia/Tokyo",
            viewer_lang="en",
            desktop_profile="lite",
            fps="30",
            quality="hd",
            agent_policy="visual-browser",
            desktop_sleep="15m",
            proxy="http://alice:SecretProxyPass@proxy.example.com:8080",
            start_url="https://example.com/home?secret=123",
        )
        self.assertTrue(res["ok"])
        self.assertTrue(res.get("localeSynced"))
        self.assertTrue(res.get("fpsSynced"))
        self.assertEqual(len(state["locale_posts"]), 1)
        self.assertEqual(state["locale_posts"][0]["lang"], "ja_JP.UTF-8")
        self.assertEqual(state["locale_posts"][0]["tz"], "Asia/Tokyo")
        self.assertEqual(state["locale_posts"][0]["viewerLang"], "en")
        self.assertEqual(state["fps_posts"][0]["fpsMode"], "30")

        ov = res.get("appliedOverrides") or {}
        self.assertEqual(ov["proxy"], "http://***@proxy.example.com:8080")
        self.assertEqual(ov["startUrl"], "https://example.com/home")
        self.assertNotIn("SecretProxyPass", json.dumps(res))
        self.assertNotIn("secret=123", json.dumps(res))

    def test_cli_locale_get_and_set_and_validation(self):
        _, base_url, state, token = self._start_mock_gateway()
        cfg = self._make_docker_cfg(base_url, token)

        cur = self.cli.op_locale(cfg, action="get")
        self.assertEqual(cur["effectiveLang"], "en_US.UTF-8")

        upd = self.cli.op_locale(
            cfg,
            action="set",
            lang="ja",
            tz="Asia/Tokyo",
            search_engine="duckduckgo",
            chrome_translate=True,
            apply_to_desktop=False,
        )
        self.assertTrue(upd["ok"])
        self.assertEqual(upd["effectiveLang"], "ja_JP.UTF-8")
        self.assertEqual(upd["effectiveTimezone"], "Asia/Tokyo")
        self.assertEqual(upd["desktopRestarted"], False)
        self.assertEqual(state["locale_posts"][-1]["applyToDesktop"], False)

        with self.assertRaises(self.cli.CloudDiveError):
            self.cli.op_locale(cfg, action="set", tz="../etc/passwd")
        with self.assertRaises(self.cli.CloudDiveError):
            self.cli.op_locale(cfg, action="set")

    def test_cli_doctor_effective_config_redaction_and_locale_consistency(self):
        _, base_url, _, token = self._start_mock_gateway()

        # Case 1: local auto -> synced=True, effectiveConfig scrubbed of proxy passwords & secrets
        cfg_ok = self._make_docker_cfg(base_url, token)
        doc_ok = self.cli.op_doctor(cfg_ok)
        self.assertTrue(doc_ok["ok"])
        self.assertTrue(doc_ok["localeConsistency"]["synced"])
        self.assertEqual(doc_ok["effectiveConfig"]["proxy"]["value"], "http://***@proxy.local:8080")
        self.assertNotIn("apiToken", doc_ok["effectiveConfig"])
        self.assertNotIn("LeakShouldBeRedacted", json.dumps(doc_ok))

        # Case 2: local explicit CLOUDDIVE_LANG/TZ differs from remote -> localeConsistency drift warning
        cfg_drift = self._make_docker_cfg(
            base_url,
            token,
            extra_env={"CLOUDDIVE_LANG": "ja_JP.UTF-8", "CLOUDDIVE_TZ": "Asia/Tokyo"},
        )
        doc_drift = self.cli.op_doctor(cfg_drift)
        self.assertFalse(doc_drift["localeConsistency"]["synced"])
        self.assertEqual(doc_drift["status"], "warn")
        chk = next((c for c in doc_drift["checks"] if c["id"] == "locale_consistency"), None)
        self.assertIsNotNone(chk)
        self.assertIn("clouddive locale set", chk["fix"])


if __name__ == "__main__":
    unittest.main()
