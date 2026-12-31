#!/usr/bin/env python3
"""Regression tests for cli/clouddive in-process active hot cache, stale recovery, op_handoff reuse, and op_up fast-path."""

import http.server
import importlib.machinery
import importlib.util
import json
from pathlib import Path
import socketserver
import tempfile
import threading
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
CLI_PATH = ROOT / "cli" / "clouddive"


def load_cli_module():
    loader = importlib.machinery.SourceFileLoader("clouddive_cli_cache_mod", str(CLI_PATH))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


class _ReusableThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def _start_server(handler_cls):
    srv = _ReusableThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
    port = srv.server_address[1]
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, f"http://127.0.0.1:{port}"


class TestActiveCacheAndHandoff(unittest.TestCase):
    def setUp(self):
        self.cli = load_cli_module()
        self.cli.invalidate_active_cache()
        self.tmp = tempfile.TemporaryDirectory(prefix="clouddive-cache-test-")
        self.cfg_dir = Path(self.tmp.name) / "config"
        self.cfg_dir.mkdir(parents=True, exist_ok=True)

    def tearDown(self):
        self.cli.invalidate_active_cache()
        self.tmp.cleanup()

    def _make_cfg(self, *, backend="cnb", repo="demo-org/desk", project="default", profile="default"):
        state_file = self.cfg_dir / f"state-{backend}-{project}-{profile}.json"
        return {
            "CLOUDDIVE_BACKEND": backend,
            "CLOUDDIVE_REPO": repo,
            "CLOUDDIVE_PORT": "18866",
            "CLOUDDIVE_STATE_TAG": "state-store",
            "CLOUDDIVE_DEFAULT_BRANCH": "main",
            "CLOUDDIVE_API_ENDPOINT": "https://api.cnb.cool",
            "CLOUDDIVE_GITHUB_API_ENDPOINT": "https://api.github.com",
            "CNB_TOKEN": "tok_cnb_dummy_123456",
            "GITHUB_TOKEN": "tok_gh_dummy_123456",
            "CLOUDDIVE_API_TOKEN": "tok_api_0123456789abcdef",
            "_paths": {"state_file": state_file, "config_dir": self.cfg_dir},
            "_profile_meta": {
                "project": project,
                "profile": profile,
                "identity": profile if project == "default" else f"{project}/{profile}",
                "bot_mode": "isolated",
                "initialized": True,
                "auto_create_repo": False,
                "explicit_config_dir": True,
            },
        }

    def test_resolve_active_cache_hit_key_isolation_and_ttl_expiry(self):
        cfg_a = self._make_cfg(backend="cnb", repo="demo-org/desk-a", project="default", profile="default")
        cfg_b = self._make_cfg(backend="cnb", repo="demo-org/desk-a", project="antigravity", profile="bot-1")
        cfg_gh = self._make_cfg(backend="github", repo="demo-org/desk-a", project="default", profile="default")

        calls = {"cnb": 0, "github": 0}

        def fake_cnb_list(self_backend):
            calls["cnb"] += 1
            return [{
                "sn": f"sn-{calls['cnb']}",
                "pipeline_id": "p1",
                "business_id": f"biz{calls['cnb']}",
                "branch": "main",
                "create_time": "2026-12-31T00:00:00Z",
            }]

        def fake_gh_list(self_backend):
            calls["github"] += 1
            return [{
                "name": f"cs-{calls['github']}",
                "state": "Available",
                "machine": {"name": "basicLinux32gb"},
                "location": "SoutheastAsia",
                "git_status": {"ref": "main"},
                "web_url": "https://github.com/codespaces/cs-1",
                "created_at": "2026-12-31T00:00:00Z",
            }]

        now = [1000.0]
        with (
            mock.patch.object(self.cli.time, "monotonic", side_effect=lambda: now[0]),
            mock.patch.object(self.cli.CnbBackend, "list_running", fake_cnb_list),
            mock.patch.object(self.cli.GitHubBackend, "list_running", fake_gh_list),
        ):
            # 1. Cold resolve hits CNB once, second resolve hits in-process hot cache
            r1 = self.cli.resolve_active(cfg_a)
            self.assertEqual(calls["cnb"], 1)
            self.assertFalse(r1.get("_from_cache", False))

            now[0] += 30.0
            r2 = self.cli.resolve_active(cfg_a)
            self.assertEqual(calls["cnb"], 1)
            self.assertTrue(r2.get("_from_cache"))
            self.assertEqual(r2["sn"], r1["sn"])

            # 2. Different (project, profile) and different backend have separate cache keys
            _ = self.cli.resolve_active(cfg_b)
            self.assertEqual(calls["cnb"], 2)
            _ = self.cli.resolve_active(cfg_gh)
            self.assertEqual(calls["github"], 1)

            # 3. Past TTL (90s), cfg_a expires and refreshes from remote
            now[0] += self.cli.ACTIVE_CACHE_TTL_SECONDS + 1.0
            r3 = self.cli.resolve_active(cfg_a)
            self.assertEqual(calls["cnb"], 3)
            self.assertFalse(r3.get("_from_cache", False))
            self.assertEqual(r3["sn"], "sn-3")

    def test_clear_state_op_down_invalidate_and_op_status_refreshes_authoritatively(self):
        cfg = self._make_cfg(repo="demo-org/desk-status")
        running = [{"sn": "sn-live-1", "pipeline_id": "p1", "business_id": "bizlive1", "branch": "main"}]
        list_calls = [0]

        def fake_list(self_backend):
            list_calls[0] += 1
            return list(running)

        with (
            mock.patch.object(self.cli.CnbBackend, "list_running", fake_list),
            mock.patch.object(self.cli, "http_json", return_value=(200, {"ok": True, "ready": True})),
            mock.patch.object(self.cli, "cnb_api", return_value=(200, {"ok": True})),
        ):
            # Populate via resolve_active
            a1 = self.cli.resolve_active(cfg)
            self.assertEqual(a1["sn"], "sn-live-1")
            self.assertEqual(list_calls[0], 1)

            # clear_state invalidates cache immediately
            self.cli.clear_state(cfg)
            self.assertIsNone(self.cli._get_cached_active(cfg))

            # op_status ALWAYS queries remote and refreshes cache with new sn
            running[:] = [{"sn": "sn-live-2", "pipeline_id": "p2", "business_id": "bizlive2", "branch": "main"}]
            st = self.cli.op_status(cfg)
            self.assertEqual(st["runningCount"], 1)
            self.assertEqual(list_calls[0], 2)
            cached = self.cli.resolve_active(cfg)
            self.assertTrue(cached.get("_from_cache"))
            self.assertEqual(cached["sn"], "sn-live-2")
            self.assertEqual(list_calls[0], 2)  # zero extra remote calls

            # op_status with 0 running clears the cache
            running[:] = []
            st_empty = self.cli.op_status(cfg)
            self.assertEqual(st_empty["runningCount"], 0)
            self.assertIsNone(self.cli._get_cached_active(cfg))

            # Repopulate cache and verify op_down clears cache
            running[:] = [{"sn": "sn-live-3", "pipeline_id": "p3", "business_id": "bizlive3", "branch": "main"}]
            _ = self.cli.resolve_active(cfg)
            self.assertIsNotNone(self.cli._get_cached_active(cfg))

            def fake_down(self_backend, **kwargs):
                running[:] = []
                self.cli.clear_state(self_backend.cfg)
                return {"ok": True, "backend": "cnb", "stopped": ["sn-live-3"], "deleted": ["sn-live-3"], "remainingRunning": 0}

            with mock.patch.object(self.cli.CnbBackend, "down", fake_down):
                down_res = self.cli.op_down(cfg, no_save=True)
                self.assertTrue(down_res["ok"])
            self.assertIsNone(self.cli._get_cached_active(cfg))

    def test_stale_gateway_recovery_and_strict_no_retry_on_409_400_422_or_live_timeout(self):
        cfg = self._make_cfg(repo="demo-org/desk-stale")

        live_calls = []

        class LiveGateway(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                pass

            def _send(self, code, obj):
                raw = json.dumps(obj).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                live_calls.append(("GET", self.path))
                if self.path == "/health":
                    self._send(200, {"ok": True, "ready": True, "chrome": True, "viewer": True, "runtime": True})
                    return
                self._send(404, {"error": "not found"})

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
                live_calls.append(("POST", self.path, body))
                if self.path == "/browser":
                    action = (body.get("args") or {}).get("action")
                    if action == "trigger_409":
                        self._send(409, {"ok": False, "error": "HUMAN_CONTROL_ACTIVE"})
                        return
                    if action == "trigger_400":
                        self._send(400, {"ok": False, "error": "bad action"})
                        return
                    if action == "trigger_422":
                        self._send(422, {"ok": False, "error": "unprocessable"})
                        return
                    self._send(200, {"exitCode": 0, "result": {"ok": True, "url": "https://recovered.test"}})
                    return
                if self.path == "/exec":
                    self._send(200, {"ok": True, "exitCode": 0, "stdout": "recovered\n"})
                    return
                self._send(404, {"error": "not found"})

        class DeadEdge502Gateway(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                pass

            def do_POST(self):
                raw = b"<html>502 Bad Gateway</html>"
                self.send_response(502)
                self.send_header("Content-Type", "text/html")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                raw = b"<html>502 Bad Gateway</html>"
                self.send_response(502)
                self.send_header("Content-Type", "text/html")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        live_srv, live_base = _start_server(LiveGateway)
        dead_srv, dead_base = _start_server(DeadEdge502Gateway)
        try:
            # 1. Cached dead 502 endpoint -> invalidates cache, resolves new live instance, retries once, succeeds!
            self.cli._remember_active_cache(cfg, {
                "backend": "cnb",
                "repo": cfg["CLOUDDIVE_REPO"],
                "sn": "sn-old",
                "base_url": dead_base,
            })
            fresh_active = {
                "backend": "cnb",
                "repo": cfg["CLOUDDIVE_REPO"],
                "sn": "sn-new",
                "base_url": live_base,
            }
            with mock.patch.object(self.cli.CnbBackend, "resolve_active", return_value=fresh_active) as m_res:
                out = self.cli.op_browser(cfg, {"action": "open", "url": "https://recovered.test"})
                self.assertEqual(out["result"]["url"], "https://recovered.test")
                m_res.assert_called_once()

                # Next call reuses freshly cached live_base with ZERO resolve_active calls!
                live_calls.clear()
                out2 = self.cli.op_exec(cfg, command="echo recovered")
                self.assertEqual(out2["stdout"], "recovered\n")
                m_res.assert_called_once()

                # 2. Strict NO retry on 409 HUMAN_CONTROL_ACTIVE, 400, 422
                live_calls.clear()
                with self.assertRaises(self.cli.CloudDiveError) as ctx409:
                    self.cli.op_browser(cfg, {"action": "trigger_409"})
                self.assertEqual(ctx409.exception.exit_code, 125)
                self.assertEqual(len(live_calls), 1)
                m_res.assert_called_once()

                live_calls.clear()
                with self.assertRaises(self.cli.CloudDiveError):
                    self.cli.op_browser(cfg, {"action": "trigger_400"})
                self.assertEqual(len(live_calls), 1)
                m_res.assert_called_once()

                live_calls.clear()
                with self.assertRaises(self.cli.CloudDiveError):
                    self.cli.op_browser(cfg, {"action": "trigger_422"})
                self.assertEqual(len(live_calls), 1)
                m_res.assert_called_once()

            # 3. Non-idempotent timeout on a LIVE instance (GET /health -> 200) must NOT retry!
            self.cli._remember_active_cache(cfg, fresh_active)
            gw_attempts = [0]

            def timeout_once(c, active, method, path, body=None, timeout=180):
                gw_attempts[0] += 1
                raise self.cli.CloudDiveError(f"Network error calling {active['base_url']}{path}: timed out")

            with (
                mock.patch.object(self.cli, "gateway_api", side_effect=timeout_once),
                mock.patch.object(self.cli.CnbBackend, "resolve_active", return_value=fresh_active) as m_res_live,
            ):
                with self.assertRaises(self.cli.CloudDiveError) as ctx_to:
                    self.cli.op_exec(cfg, command="sleep 200")
                self.assertIn("timed out", str(ctx_to.exception))
                self.assertEqual(gw_attempts[0], 1)
                m_res_live.assert_not_called()

            # 4. Timeout on a DEAD cached instance (GET /health -> 502) DOES invalidate & recover to new instance!
            self.cli._remember_active_cache(cfg, {
                "backend": "cnb",
                "repo": cfg["CLOUDDIVE_REPO"],
                "sn": "sn-dead-timeout",
                "base_url": dead_base,
            })
            orig_gateway_api = self.cli.gateway_api
            timeout_then_real_calls = []

            def timeout_on_dead(c, active, method, path, body=None, timeout=180):
                timeout_then_real_calls.append(active["base_url"])
                if active["base_url"] == dead_base:
                    raise self.cli.CloudDiveError(f"Network error calling {dead_base}{path}: timed out")
                return orig_gateway_api(c, active, method, path, body=body, timeout=timeout)

            with (
                mock.patch.object(self.cli, "gateway_api", side_effect=timeout_on_dead),
                mock.patch.object(self.cli.CnbBackend, "resolve_active", return_value=fresh_active) as m_res_dead,
            ):
                rec = self.cli.op_exec(cfg, command="echo hi")
                self.assertEqual(rec["stdout"], "recovered\n")
                m_res_dead.assert_called_once()
                self.assertEqual(timeout_then_real_calls, [dead_base, live_base])

            # 5. Same-instance 502 on non-idempotent POST /exec does NOT double-execute
            self.cli._remember_active_cache(cfg, {
                "backend": "cnb",
                "repo": cfg["CLOUDDIVE_REPO"],
                "sn": "sn-same",
                "base_url": dead_base,
            })
            same_active = {
                "backend": "cnb",
                "repo": cfg["CLOUDDIVE_REPO"],
                "sn": "sn-same",
                "base_url": dead_base,
            }
            same_attempts = [0]

            def count_502(c, active, method, path, body=None, timeout=180):
                same_attempts[0] += 1
                return 502, {"raw": "bad gateway"}

            with (
                mock.patch.object(self.cli, "gateway_api", side_effect=count_502),
                mock.patch.object(self.cli.CnbBackend, "resolve_active", return_value=same_active) as m_res_same,
            ):
                with self.assertRaises(self.cli.CloudDiveError) as ctx_502:
                    self.cli.op_exec(cfg, command="non-idempotent")
                self.assertIn("502", str(ctx_502.exception))
                self.assertEqual(same_attempts[0], 1)
                m_res_same.assert_called_once()
        finally:
            live_srv.shutdown()
            live_srv.server_close()
            dead_srv.shutdown()
            dead_srv.server_close()

    def test_op_handoff_reuses_active_with_zero_redundant_list_running(self):
        cfg = self._make_cfg(repo="demo-org/desk-handoff")
        gw_calls = []

        class HandoffFastGateway(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                pass

            def _send(self, code, obj):
                raw = json.dumps(obj).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
                gw_calls.append((self.path, body))
                if self.path == "/browser":
                    self._send(200, {"exitCode": 0, "result": {"ok": True, "url": "https://y.qq.com"}})
                    return
                if self.path == "/overlay":
                    self._send(200, {"ok": True, "id": "handoff-callout"})
                    return
                if self.path == "/control":
                    self._send(200, {"ok": True, "control": body["control"], "revision": 3})
                    return
                if self.path == "/viewer-ticket":
                    self._send(200, {"ok": True, "ticket": "tk-fast", "viewerPath": "/viewer?ticket=tk-fast"})
                    return
                self._send(404, {"error": "not found"})

        srv, base = _start_server(HandoffFastGateway)
        try:
            list_calls = [0]

            def fake_list_running(self_backend):
                list_calls[0] += 1
                return [{"sn": "sn-ho-1", "pipeline_id": "p1", "business_id": "bizho1", "branch": "main"}]

            with (
                mock.patch.object(self.cli.CnbBackend, "list_running", fake_list_running),
                mock.patch.object(self.cli, "workspace_base_url", return_value=base),
            ):
                # Cold cache: entire op_handoff (overlay + control + viewer) calls list_running ONLY ONCE!
                res1 = self.cli.op_handoff(cfg, message="Scan QR", open_mode="none", wait=False)
                self.assertTrue(res1["ok"])
                self.assertIn("/viewer?ticket=tk-fast", res1["viewerUrl"])
                self.assertEqual(list_calls[0], 1)
                self.assertEqual([p for p, _ in gw_calls], ["/overlay", "/control", "/viewer-ticket"])

                # Warm cache: second op_handoff (with browser open + overlay + control + viewer) calls list_running ZERO times!
                gw_calls.clear()
                res2 = self.cli.op_handoff(cfg, url="https://y.qq.com", message="Scan QR", open_mode="none", wait=False)
                self.assertTrue(res2["ok"])
                self.assertEqual(list_calls[0], 1)
                self.assertEqual([p for p, _ in gw_calls], ["/browser", "/overlay", "/control", "/viewer-ticket"])

            # Stale cached dead workspace in op_handoff (remote returns 0 running) -> seamlessly auto-wakes via op_up
            dead_cfg = self._make_cfg(repo="demo-org/desk-handoff-wake")
            self.cli._remember_active_cache(dead_cfg, {
                "backend": "cnb",
                "repo": dead_cfg["CLOUDDIVE_REPO"],
                "sn": "sn-dead-ho",
                "base_url": "http://127.0.0.1:1",
            })
            wake_calls = [0]

            def fake_up(c, **kwargs):
                wake_calls[0] += 1
                self.cli._remember_active_cache(c, {
                    "backend": "cnb",
                    "repo": c["CLOUDDIVE_REPO"],
                    "sn": "sn-woken-ho",
                    "base_url": base,
                })
                return {"ok": True, "startedNew": True, "sn": "sn-woken-ho", "baseUrl": base}

            with (
                mock.patch.object(self.cli.CnbBackend, "list_running", return_value=[]),
                mock.patch.object(self.cli, "op_up", side_effect=fake_up),
            ):
                gw_calls.clear()
                res3 = self.cli.op_handoff(dead_cfg, message="Wake & Scan", open_mode="none", wait=False)
                self.assertTrue(res3["ok"])
                self.assertTrue(res3["startedNew"])
                self.assertEqual(wake_calls[0], 1)
                self.assertEqual([p for p, _ in gw_calls], ["/overlay", "/control", "/viewer-ticket"])
        finally:
            srv.shutdown()
            srv.server_close()

    def test_op_up_fast_path_reuses_hot_cache_via_health_and_falls_back_when_unhealthy_or_spec_changed(self):
        cfg = self._make_cfg(repo="demo-org/desk-up-fast")
        gw_state = {
            "health": {"ok": True, "ready": True, "chrome": True, "viewer": True, "runtime": True},
            "health_code": 200,
            "health_calls": 0,
        }

        class UpFastGateway(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                pass

            def _send(self, code, obj):
                raw = json.dumps(obj).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                if self.path == "/health":
                    gw_state["health_calls"] += 1
                    self._send(gw_state["health_code"], gw_state["health"])
                    return
                if self.path == "/status":
                    self._send(200, {"ok": True, "cpus": 4, "resolution": "1920x1080", "runtime": True})
                    return
                self._send(404, {"error": "not found"})

            def do_POST(self):
                if self.path == "/viewer-ticket":
                    self._send(200, {"ok": True, "ticket": "tk-up", "viewerPath": "/viewer?ticket=tk-up"})
                    return
                self._send(404, {"error": "not found"})

        srv, base = _start_server(UpFastGateway)
        try:
            # Seed cache as if previous op_up / resolve_active succeeded
            self.cli._remember_active_cache(cfg, {
                "backend": "cnb",
                "repo": cfg["CLOUDDIVE_REPO"],
                "sn": "sn-hot-up",
                "business_id": "bizhotup",
                "base_url": base,
                "branch": "main",
                "webide_url": "https://cnb.cool/webide/sn-hot-up",
            })

            with mock.patch.object(self.cli.CnbBackend, "up", side_effect=AssertionError("Should NOT call backend.up on healthy hot cache!")):
                fast = self.cli.op_up(cfg)
                self.assertTrue(fast["ok"])
                self.assertFalse(fast["startedNew"])
                self.assertTrue(fast["reusedFromCache"])
                self.assertEqual(fast["sn"], "sn-hot-up")
                self.assertEqual(fast["baseUrl"], base)
                self.assertIn("/viewer?ticket=tk-up", fast["viewerUrl"])
                self.assertEqual(gw_state["health_calls"], 1)

            # Explicit spec override (e.g. cpus=8) MUST bypass fast-path and invoke backend.up
            fallback_res = {"ok": True, "backend": "cnb", "startedNew": False, "sn": "sn-hot-up", "restartRequired": True}
            with mock.patch.object(self.cli.CnbBackend, "up", return_value=dict(fallback_res)) as m_up:
                spec_res = self.cli.op_up(cfg, cpus=8)
                self.assertTrue(spec_res["restartRequired"])
                m_up.assert_called_once()

            # Unhealthy cached /health (502) MUST invalidate cache and fall back to backend.up
            gw_state["health_code"] = 502
            with mock.patch.object(self.cli.CnbBackend, "up", return_value=dict(fallback_res)) as m_up_dead:
                self.cli.op_up(cfg)
                m_up_dead.assert_called_once()
            self.assertIsNone(self.cli._get_cached_active(cfg))
        finally:
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    unittest.main()
