#!/usr/bin/env python3
"""Unit tests for CloudDive CLI configuration parsing, init, and stdio MCP server."""

import http.server
import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
CLI_PATH = ROOT / "cli" / "clouddive"


def load_cli_module():
    loader = importlib.machinery.SourceFileLoader("clouddive_cli_mod", str(CLI_PATH))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


class TestCloudDiveCliAndMcp(unittest.TestCase):
    def setUp(self):
        self.cli = load_cli_module()
        self.tmp = tempfile.TemporaryDirectory(prefix="clouddive-cli-test-")
        self.cfg_dir = Path(self.tmp.name) / "config"

    def tearDown(self):
        self.tmp.cleanup()

    def test_config_precedence_and_no_hardcoded_repo(self):
        # Fresh config must not contain any hardcoded personal repo name.
        base_env = {
            "CLOUDDIVE_CONFIG_DIR": str(self.cfg_dir),
            "CLOUDDIVE_DISABLE_GIT_CREDENTIAL": "1",
        }
        empty_cfg = self.cli.load_config(env=base_env)
        self.assertEqual(empty_cfg["CLOUDDIVE_REPO"], "")
        self.assertEqual(empty_cfg["CLOUDDIVE_PORT"], "18866")
        self.assertEqual(empty_cfg["CLOUDDIVE_STATE_TAG"], "state-store")
        with self.assertRaises(self.cli.CloudDiveError):
            self.cli.require_config(empty_cfg)

        # Write config.env + secrets.env and verify precedence: env > secrets.env > config.env
        self.cfg_dir.mkdir(parents=True, exist_ok=True)
        (self.cfg_dir / "config.env").write_text(
            "# comment\n"
            "CLOUDDIVE_REPO=\"acme/desk-one\"\n"
            "CLOUDDIVE_PORT=19900\n"
            "export CLOUDDIVE_STATE_TAG='custom-tag'\n",
            encoding="utf-8",
        )
        (self.cfg_dir / "secrets.env").write_text(
            "CNB_TOKEN=tok_from_file\n"
            "CLOUDDIVE_API_TOKEN=api_token_1234567890\n",
            encoding="utf-8",
        )
        cfg = self.cli.load_config(env=base_env)
        self.assertEqual(cfg["CLOUDDIVE_REPO"], "acme/desk-one")
        self.assertEqual(cfg["CLOUDDIVE_PORT"], "19900")
        self.assertEqual(cfg["CLOUDDIVE_STATE_TAG"], "custom-tag")
        self.assertEqual(cfg["CNB_TOKEN"], "tok_from_file")
        self.assertEqual(cfg["CLOUDDIVE_API_TOKEN"], "api_token_1234567890")

        # Env override wins over file
        override_env = {
            **base_env,
            "CLOUDDIVE_REPO": "acme/desk-env",
            "CLOUDDIVE_PORT": "20001",
            "CNB_TOKEN": "tok_from_env",
        }
        cfg2 = self.cli.load_config(env=override_env, repo_override="acme/desk-flag")
        self.assertEqual(cfg2["CLOUDDIVE_REPO"], "acme/desk-flag")
        self.assertEqual(cfg2["CLOUDDIVE_PORT"], "20001")
        self.assertEqual(cfg2["CNB_TOKEN"], "tok_from_env")

    def test_init_command_writes_0600_files_and_generates_keys(self):
        env = {
            **os.environ,
            "CLOUDDIVE_CONFIG_DIR": str(self.cfg_dir),
            "CLOUDDIVE_DISABLE_GIT_CREDENTIAL": "1",
        }
        proc = subprocess.run(
            [
                sys.executable, str(CLI_PATH), "init",
                "--repo", "demo-org/demo-desk",
                "--cnb-token", "dummy-cnb-token",
                "--generate-keys",
                "--non-interactive",
                "--json",
            ],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        out = json.loads(proc.stdout)
        self.assertTrue(out["ok"])
        self.assertEqual(out["repo"], "demo-org/demo-desk")
        self.assertTrue(out["generatedApiToken"])
        self.assertTrue(out["generatedArchiveKey"])
        self.assertIn("allow_slugs:", out["secretYamlSnippet"])
        self.assertIn("demo-org/demo-desk", out["secretYamlSnippet"])

        sec_path = self.cfg_dir / "secrets.env"
        self.assertTrue(sec_path.is_file())
        mode = stat.S_IMODE(sec_path.stat().st_mode)
        self.assertEqual(mode, 0o600)

        loaded = self.cli.load_config(env={"CLOUDDIVE_CONFIG_DIR": str(self.cfg_dir), "CLOUDDIVE_DISABLE_GIT_CREDENTIAL": "1"})
        self.assertEqual(loaded["CLOUDDIVE_REPO"], "demo-org/demo-desk")
        self.assertEqual(loaded["CNB_TOKEN"], "dummy-cnb-token")
        self.assertGreaterEqual(len(loaded["CLOUDDIVE_API_TOKEN"]), 64)

    def test_mcp_stdio_initialize_tools_list_and_error_handling(self):
        env = {
            **os.environ,
            "CLOUDDIVE_CONFIG_DIR": str(self.cfg_dir),
            "CLOUDDIVE_DISABLE_GIT_CREDENTIAL": "1",
        }
        requests = [
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": {},
                    "clientInfo": {"name": "unit-test", "version": "1.0"},
                },
            },
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            {"jsonrpc": "2.0", "id": 2, "method": "ping"},
            {"jsonrpc": "2.0", "id": 3, "method": "tools/list"},
            {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "clouddive_status", "arguments": {}}},
            {"jsonrpc": "2.0", "id": 5, "method": "unknown/method"},
        ]
        stdin_data = "\n".join(json.dumps(r) for r in requests) + "\n"
        proc = subprocess.run(
            [sys.executable, str(CLI_PATH), "mcp"],
            input=stdin_data,
            env=env,
            capture_output=True,
            text=True,
            timeout=15,
            check=True,
        )
        lines = [ln for ln in proc.stdout.splitlines() if ln.strip()]
        # Notification produces no response -> 5 responses total
        self.assertEqual(len(lines), 5, f"Unexpected MCP responses: {lines}")
        responses = [json.loads(ln) for ln in lines]

        # 1. initialize
        init_res = responses[0]
        self.assertEqual(init_res["id"], 1)
        self.assertEqual(init_res["result"]["protocolVersion"], "2024-11-05")
        self.assertEqual(init_res["result"]["serverInfo"]["name"], "clouddive")
        self.assertIn("tools", init_res["result"]["capabilities"])

        # 2. ping
        self.assertEqual(responses[1], {"jsonrpc": "2.0", "id": 2, "result": {}})

        # 3. tools/list (17 tools including clouddive_handoff, clouddive_wait_control, clouddive_desktop, clouddive_overlay, clouddive_install, clouddive_packages)
        tools = responses[2]["result"]["tools"]
        names = {t["name"] for t in tools}
        expected = {
            "clouddive_up", "clouddive_status", "clouddive_exec", "clouddive_browser",
            "clouddive_desktop", "clouddive_overlay",
            "clouddive_install", "clouddive_packages",
            "clouddive_upload", "clouddive_download", "clouddive_viewer", "clouddive_control",
            "clouddive_handoff", "clouddive_wait_control", "clouddive_save", "clouddive_down", "clouddive_archives",
        }
        self.assertEqual(names, expected)
        self.assertEqual(len(tools), 17)
        for t in tools:
            self.assertEqual(t["inputSchema"]["type"], "object")

        # 4. tools/call without config returns structured MCP tool error without crashing server
        call_res = responses[3]
        self.assertEqual(call_res["id"], 4)
        self.assertTrue(call_res["result"]["isError"])
        err_payload = json.loads(call_res["result"]["content"][0]["text"])
        self.assertFalse(err_payload["ok"])
        self.assertIn("CLOUDDIVE_REPO", err_payload["error"])

        # 5. unknown method returns -32601
        self.assertEqual(responses[4]["id"], 5)
        self.assertEqual(responses[4]["error"]["code"], -32601)

    def _start_mock_gateway(self, handler_cls):
        class _FastLocalServer(http.server.ThreadingHTTPServer):
            def server_bind(self):
                http.server.socketserver.TCPServer.server_bind(self)
                host, port = self.server_address[:2]
                self.server_name = host
                self.server_port = port

        server = _FastLocalServer(("127.0.0.1", 0), handler_cls)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        return server, f"http://127.0.0.1:{server.server_port}"

    def test_control_wait_long_poll_fallback_and_timeout(self):
        cfg = self.cli.load_config(env={
            "CLOUDDIVE_CONFIG_DIR": str(self.cfg_dir),
            "CLOUDDIVE_DISABLE_GIT_CREDENTIAL": "1",
            "CLOUDDIVE_REPO": "demo-org/demo-desk",
            "CNB_TOKEN": "tok-cnb",
            "CLOUDDIVE_API_TOKEN": "tok-api-0123456789abcdef",
        })

        # Case 1: Normal multi-slice long-poll (slice 1 matched=False -> slice 2 matched=True + page summary)
        state1 = {"calls": 0}

        class LongPollHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                if self.path.startswith("/control/wait"):
                    state1["calls"] += 1
                    matched = state1["calls"] >= 2
                    body = {
                        "ok": True,
                        "matched": matched,
                        "control": "agent" if matched else "user",
                        "userControl": not matched,
                        "revision": 1,
                        "elapsedMs": 15,
                    }
                    raw = json.dumps(body).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return
                self.send_response(404)
                self.end_headers()

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                _ = self.rfile.read(length)
                if self.path == "/browser":
                    body = {
                        "exitCode": 0,
                        "result": {
                            "ok": True,
                            "url": "https://example.com/dashboard",
                            "title": "Dashboard",
                            "tabs": ["0*: https://example.com/dashboard"],
                        },
                    }
                    raw = json.dumps(body).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return
                self.send_response(404)
                self.end_headers()

        srv1, base1 = self._start_mock_gateway(LongPollHandler)
        try:
            with mock.patch.object(self.cli, "resolve_active", return_value={"base_url": base1, "sn": "sn-1"}):
                out = self.cli.op_wait_control(cfg, until="agent", timeout=5, include_page=True, slice_ms=300)
            self.assertTrue(out["ok"])
            self.assertTrue(out["matched"])
            self.assertFalse(out["timedOut"])
            self.assertFalse(out["fallbackPolling"])
            self.assertEqual(out["control"], "agent")
            self.assertEqual(out["revision"], 1)
            self.assertEqual(out["page"]["url"], "https://example.com/dashboard")
            self.assertEqual(out["page"]["title"], "Dashboard")
            self.assertEqual(state1["calls"], 2)
        finally:
            srv1.shutdown()
            srv1.server_close()

        # Case 2: Legacy gateway returns 404 for /control/wait -> graceful fallback to GET /status polling
        state2 = {"status_calls": 0}

        class LegacyHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                if self.path.startswith("/control/wait"):
                    raw = json.dumps({"error": "not found"}).encode()
                    self.send_response(404)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return
                if self.path == "/status":
                    state2["status_calls"] += 1
                    ready_agent = state2["status_calls"] >= 2
                    body = {
                        "ok": True,
                        "control": {"userControl": not ready_agent, "revision": 2},
                    }
                    raw = json.dumps(body).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return
                self.send_response(404)
                self.end_headers()

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                _ = self.rfile.read(length)
                raw = json.dumps({"exitCode": 0, "result": {"ok": True, "url": "https://legacy.test", "title": "Legacy", "tabs": []}}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        srv2, base2 = self._start_mock_gateway(LegacyHandler)
        try:
            with mock.patch.object(self.cli, "resolve_active", return_value={"base_url": base2, "sn": "sn-2"}):
                out2 = self.cli.op_wait_control(cfg, until="agent", timeout=5, include_page=True, poll_interval=0.05)
            self.assertTrue(out2["ok"])
            self.assertTrue(out2["matched"])
            self.assertTrue(out2["fallbackPolling"])
            self.assertEqual(out2["revision"], 2)
            self.assertEqual(out2["page"]["url"], "https://legacy.test")
            self.assertGreaterEqual(state2["status_calls"], 2)
        finally:
            srv2.shutdown()
            srv2.server_close()

        # Case 3: Timeout returns matched=False, timedOut=True
        class NeverMatchHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                raw = json.dumps({"ok": True, "matched": False, "control": "user", "userControl": True, "revision": 1, "elapsedMs": 100}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        srv3, base3 = self._start_mock_gateway(NeverMatchHandler)
        try:
            with mock.patch.object(self.cli, "resolve_active", return_value={"base_url": base3, "sn": "sn-3"}):
                out3 = self.cli.op_wait_control(cfg, until="agent", timeout=0.25, include_page=False, slice_ms=100)
            self.assertFalse(out3["ok"])
            self.assertFalse(out3["matched"])
            self.assertTrue(out3["timedOut"])
            self.assertEqual(out3["control"], "user")
        finally:
            srv3.shutdown()
            srv3.server_close()

    def test_v2_cli_subcommands_help_and_desktop_409_handoff(self):
        # Verify v2 subcommand parsers register cleanly
        parser = self.cli.build_parser()
        args_d = parser.parse_args(["desktop", "screenshot", "--grid", "--out", "/tmp/x.jpg"])
        self.assertEqual(args_d.action, "screenshot")
        self.assertTrue(args_d.grid)
        args_o = parser.parse_args(["overlay", "box", "--x", "10", "--y", "20", "--width", "100", "--height", "50", "--label", "Hi"])
        self.assertEqual(args_o.overlay_cmd, "box")
        self.assertEqual(args_o.label, "Hi")
        args_v = parser.parse_args(["viewer", "--embed", "--mode", "h264", "--orca-tab", "--split", "right"])
        self.assertTrue(args_v.embed)
        self.assertEqual(args_v.mode, "h264")
        self.assertTrue(args_v.orca_tab)
        self.assertEqual(args_v.split, "right")
        args_l = parser.parse_args(["live", "--port", "19000", "--model", "gemini-4-live", "--window"])
        self.assertEqual(args_l.port, 19000)
        self.assertTrue(args_l.window)
        args_in = parser.parse_args(["install", "apt:tree", "pip:rich"])
        self.assertEqual(args_in.specs, ["apt:tree", "pip:rich"])
        args_pk = parser.parse_args(["packages", "remove", "apt:tree", "--uninstall"])
        self.assertEqual(args_pk.packages_cmd, "remove")
        self.assertTrue(args_pk.uninstall)
        args_ho = parser.parse_args(["handoff", "--url", "https://example.com/login", "--message", "Sign in", "--open", "orca-tab", "--timeout", "120", "--json"])
        self.assertEqual(args_ho.url, "https://example.com/login")
        self.assertEqual(args_ho.message, "Sign in")
        self.assertEqual(args_ho.open, "orca-tab")
        self.assertEqual(args_ho.timeout, 120.0)
        self.assertTrue(args_ho.json)

        # Verify op_desktop translates HTTP 409 into CloudDiveError with exit_code 125
        cfg = self.cli.load_config(env={
            "CLOUDDIVE_CONFIG_DIR": str(self.cfg_dir),
            "CLOUDDIVE_DISABLE_GIT_CREDENTIAL": "1",
            "CLOUDDIVE_REPO": "demo-org/demo-desk",
            "CNB_TOKEN": "tok-cnb",
            "CLOUDDIVE_API_TOKEN": "tok-api-0123456789abcdef",
        })

        class Handoff409Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                _ = self.rfile.read(length)
                raw = json.dumps({"ok": False, "handoff": True, "error": "Human holds control"}).encode()
                self.send_response(409)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        srv, base = self._start_mock_gateway(Handoff409Handler)
        try:
            with mock.patch.object(self.cli, "resolve_active", return_value={"base_url": base, "sn": "sn-409"}):
                with self.assertRaises(self.cli.CloudDiveError) as ctx:
                    self.cli.op_desktop(cfg, {"action": "click", "x": 50, "y": 50})
                self.assertEqual(ctx.exception.exit_code, 125)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_legacy_modules_removed_and_cleanroom_browser_409(self):
        runtime_dir = Path(__file__).resolve().parent.parent / "runtime"
        for legacy in ("computer.py", "remote.py", "runtime.py"):
            self.assertFalse((runtime_dir / legacy).exists(), f"Legacy file {legacy} must be deleted")
        for modern in (
            "control-hub.mjs",
            "x11-input.mjs",
            "shell-runner.mjs",
            "env-policy.mjs",
            "automation-client.mjs",
            "desktop-session.sh",
            "automation/daemon.py",
            "automation/browser_engine.py",
            "automation/desktop_engine.py",
        ):
            self.assertTrue((runtime_dir / modern).is_file(), f"Missing clean-room module: {modern}")

        # Verify op_browser also translates HTTP 409 into exit_code=125
        cfg = self.cli.load_config(env={
            "CLOUDDIVE_CONFIG_DIR": str(self.cfg_dir),
            "CLOUDDIVE_DISABLE_GIT_CREDENTIAL": "1",
            "CLOUDDIVE_REPO": "demo-org/demo-desk",
            "CNB_TOKEN": "tok-cnb",
            "CLOUDDIVE_API_TOKEN": "tok-api-0123456789abcdef",
        })

        class Browser409Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                _ = self.rfile.read(length)
                raw = json.dumps({"ok": False, "handoff": True, "error": "Human holds control"}).encode()
                self.send_response(409)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        srv, base = self._start_mock_gateway(Browser409Handler)
        try:
            with mock.patch.object(self.cli, "resolve_active", return_value={"base_url": base, "sn": "sn-b409"}):
                with self.assertRaises(self.cli.CloudDiveError) as ctx:
                    self.cli.op_browser(cfg, {"action": "open", "url": "https://example.com"})
                self.assertEqual(ctx.exception.exit_code, 125)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_save_and_down_send_will_shutdown_flag(self):
        cfg = self.cli.load_config(env={
            "CLOUDDIVE_CONFIG_DIR": str(self.cfg_dir),
            "CLOUDDIVE_DISABLE_GIT_CREDENTIAL": "1",
            "CLOUDDIVE_REPO": "demo-org/demo-desk",
            "CNB_TOKEN": "tok-cnb",
            "CLOUDDIVE_API_TOKEN": "tok-api-0123456789abcdef",
        })
        seen_bodies = []

        class SaveCaptureHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                seen_bodies.append(json.loads(self.rfile.read(length).decode() or "{}"))
                raw = json.dumps({"ok": True, "archive": "state-test.tar.zst.enc"}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        srv, base = self._start_mock_gateway(SaveCaptureHandler)
        try:
            with mock.patch.object(self.cli, "resolve_active", return_value={"base_url": base, "sn": "sn-1"}):
                self.cli.op_save(cfg, restart_chrome=True, reason="manual")
            self.assertEqual(len(seen_bodies), 1)
            self.assertIs(seen_bodies[0].get("willShutdown"), False)
            self.assertEqual(seen_bodies[0].get("reason"), "manual")

            list_calls = [[{"sn": "sn-1"}], [], []]
            with (
                mock.patch.object(self.cli, "list_running_workspaces", side_effect=lambda *a, **k: list_calls.pop(0) if list_calls else []),
                mock.patch.object(self.cli, "workspace_base_url", return_value=base),
                mock.patch.object(self.cli, "cnb_api", return_value=(200, {"ok": True})),
            ):
                res = self.cli.op_down(cfg)
            self.assertTrue(res["ok"])
            self.assertEqual(len(seen_bodies), 2)
            self.assertIs(seen_bodies[1].get("willShutdown"), True)
            self.assertEqual(seen_bodies[1].get("reason"), "down")
        finally:
            srv.shutdown()
            srv.server_close()

    def test_handoff_composite_flow_auto_clear_and_no_wait(self):
        cfg = self.cli.load_config(env={
            "CLOUDDIVE_CONFIG_DIR": str(self.cfg_dir),
            "CLOUDDIVE_DISABLE_GIT_CREDENTIAL": "1",
            "CLOUDDIVE_REPO": "demo-org/demo-desk",
            "CNB_TOKEN": "tok-cnb",
            "CLOUDDIVE_API_TOKEN": "tok-api-0123456789abcdef",
        })
        calls = []

        class HandoffGateway(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def _send(self, code, obj):
                raw = json.dumps(obj).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                calls.append(("GET", self.path, None))
                if self.path.startswith("/control/wait"):
                    self._send(200, {"ok": True, "matched": True, "control": "agent", "userControl": False, "revision": 2, "elapsedMs": 12})
                    return
                self._send(404, {"error": "not found"})

            def do_DELETE(self):
                calls.append(("DELETE", self.path, None))
                if self.path.startswith("/overlay"):
                    self._send(200, {"ok": True, "count": 0, "items": []})
                    return
                self._send(404, {"error": "not found"})

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode() or "{}") if length else {}
                calls.append(("POST", self.path, body))
                if self.path == "/browser":
                    action = (body.get("args") or {}).get("action")
                    if action == "open":
                        self._send(200, {"exitCode": 0, "result": {"ok": True, "url": body["args"]["url"], "title": "Login"}})
                    else:
                        self._send(200, {"exitCode": 0, "result": {"ok": True, "url": "https://example.com/dashboard", "title": "Dashboard", "tabs": [{"url": "https://example.com/dashboard", "title": "Dashboard"}]}})
                    return
                if self.path == "/overlay":
                    self._send(200, {"ok": True, "count": 1, "items": [body]})
                    return
                if self.path == "/control":
                    self._send(200, {"ok": True, "control": body["control"], "userControl": body["control"] == "user", "revision": 2})
                    return
                if self.path == "/viewer-ticket":
                    self._send(200, {"ok": True, "ticket": "t123", "viewerPath": "/viewer/index.html?ticket=t123"})
                    return
                self._send(404, {"error": "not found"})

        srv, base = self._start_mock_gateway(HandoffGateway)
        try:
            with (
                mock.patch.object(self.cli, "resolve_active", return_value={"base_url": base, "sn": "sn-ho"}),
                mock.patch.object(self.cli, "ensure_orca_viewer_tab", return_value={"ok": True, "mode": "orca-tab", "reused": True}) as m_tab,
            ):
                # 1. Full wait flow with auto-clear overlay and Orca tab reuse
                out = self.cli.op_handoff(
                    cfg,
                    url="https://example.com/login",
                    message="Sign in now",
                    open_mode="orca-tab",
                    timeout=30,
                    wait=True,
                )
                self.assertTrue(out["ok"])
                self.assertTrue(out["matched"])
                self.assertTrue(out["overlayCleared"])
                self.assertEqual(out["viewerOpened"]["reused"], True)
                self.assertEqual(out["page"]["url"], "https://example.com/dashboard")
                m_tab.assert_called_once()
                self.assertTrue(any(m == "POST" and p == "/overlay" and b.get("tone") == "warning" and b.get("id") == "handoff-callout" for m, p, b in calls))
                self.assertTrue(any(m == "DELETE" and p == "/overlay?id=handoff-callout" for m, p, _ in calls))

                # 2. --no-wait flow returns immediately without calling /control/wait or DELETE /overlay
                calls.clear()
                out_nw = self.cli.op_handoff(cfg, message="Manual handoff", open_mode="none", wait=False)
                self.assertTrue(out_nw["ok"])
                self.assertFalse(out_nw["waiting"])
                self.assertFalse(out_nw["overlayCleared"])
                self.assertFalse(any(p.startswith("/control/wait") for _, p, _ in calls))
                self.assertFalse(any(m == "DELETE" for m, _, _ in calls))
        finally:
            srv.shutdown()
            srv.server_close()

    def test_live_cli_parser_supports_multi_provider_flags(self):
        parser = self.cli.build_parser()
        args = parser.parse_args([
            "live",
            "--provider", "qwen",
            "--model", "qwen3.8-omni-flash-realtime",
            "--voice", "Tina",
            "--ws-url", "wss://example.test/realtime",
            "--api-key", "sk-dummy",
            "--no-browser",
        ])
        self.assertEqual(args.provider, "qwen")
        self.assertEqual(args.model, "qwen3.8-omni-flash-realtime")
        self.assertEqual(args.voice, "Tina")
        self.assertEqual(args.ws_url, "wss://example.test/realtime")
        self.assertEqual(args.api_key, "sk-dummy")
        self.assertTrue(args.no_browser)

    def _isolated_home_env(self, home_dir, **extra):
        env = {
            k: v
            for k, v in os.environ.items()
            if not k.startswith("CLOUDDIVE_") and k not in ("CNB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN")
        }
        env["CLOUDDIVE_HOME"] = str(home_dir)
        env["CLOUDDIVE_DISABLE_GIT_CREDENTIAL"] = "1"
        env["CLOUDDIVE_DISABLE_GH_CLI"] = "1"
        env.update(extra)
        return env

    def test_profile_mode_switch_lossless_and_default_shared(self):
        home_dir = Path(self.tmp.name) / "clouddive-home"
        home_dir.mkdir(parents=True, exist_ok=True)
        cfg_file = home_dir / "config.env"
        sec_file = home_dir / "secrets.env"
        cfg_file.write_text(
            "# User custom comment\n"
            "CLOUDDIVE_BACKEND=cnb\n"
            "CLOUDDIVE_REPO=demo-org/shared-desk\n"
            "CLOUDDIVE_PORT=18866\n"
            "CUSTOM_NOTE=keep_me\n",
            encoding="utf-8",
        )
        sec_file.write_text(
            "CNB_TOKEN=dummy_cnb_token_for_test\n"
            "CLOUDDIVE_API_TOKEN=api_super_secret_token_9876543210\n",
            encoding="utf-8",
        )
        os.chmod(sec_file, 0o600)

        env = self._isolated_home_env(home_dir)

        # Default mode is shared when CLOUDDIVE_BOT_MODE is unset
        p_st = subprocess.run(
            [sys.executable, str(CLI_PATH), "profile", "status", "--json"],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        st_out = json.loads(p_st.stdout)
        self.assertEqual(st_out["botMode"], "shared")
        self.assertEqual(st_out["persistedBotMode"], "shared")
        self.assertEqual(st_out["modeSource"], "default")
        self.assertEqual(st_out["profile"], "default")
        self.assertEqual(st_out["repo"], "demo-org/shared-desk")
        self.assertNotIn("dummy_cnb_token_for_test", p_st.stdout)
        self.assertNotIn("api_super_secret_token_9876543210", p_st.stdout)

        # Switch to isolated and verify lossless atomic update of root config.env
        p_iso = subprocess.run(
            [sys.executable, str(CLI_PATH), "profile", "mode", "isolated", "--json"],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        iso_out = json.loads(p_iso.stdout)
        self.assertTrue(iso_out["ok"])
        self.assertEqual(iso_out["previousMode"], "shared")
        self.assertEqual(iso_out["botMode"], "isolated")
        raw_after_iso = cfg_file.read_text("utf-8")
        self.assertIn("# User custom comment", raw_after_iso)
        self.assertIn("CLOUDDIVE_REPO=demo-org/shared-desk", raw_after_iso)
        self.assertIn("CUSTOM_NOTE=keep_me", raw_after_iso)
        self.assertIn("CLOUDDIVE_BOT_MODE=isolated", raw_after_iso)

        # Switch back to shared and verify no duplicate CLOUDDIVE_BOT_MODE lines
        p_sh = subprocess.run(
            [sys.executable, str(CLI_PATH), "profile", "mode", "shared", "--json"],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        sh_out = json.loads(p_sh.stdout)
        self.assertEqual(sh_out["previousMode"], "isolated")
        self.assertEqual(sh_out["botMode"], "shared")
        raw_after_sh = cfg_file.read_text("utf-8")
        self.assertEqual(raw_after_sh.count("CLOUDDIVE_BOT_MODE="), 1)
        self.assertIn("CLOUDDIVE_BOT_MODE=shared", raw_after_sh)
        self.assertIn("# User custom comment", raw_after_sh)
        self.assertIn("CUSTOM_NOTE=keep_me", raw_after_sh)

        # Re-running `clouddive init` preserves CLOUDDIVE_BOT_MODE=isolated
        subprocess.run(
            [sys.executable, str(CLI_PATH), "profile", "mode", "isolated", "--json"],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        subprocess.run(
            [sys.executable, str(CLI_PATH), "init", "--repo", "demo-org/shared-desk", "--non-interactive", "--json"],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertEqual(self.cli.parse_env_file(cfg_file).get("CLOUDDIVE_BOT_MODE"), "isolated")

    def test_profile_init_reuses_platform_tokens_generates_isolated_keys_0600_and_validates_names(self):
        home_dir = Path(self.tmp.name) / "clouddive-home-init"
        home_dir.mkdir(parents=True, exist_ok=True)
        (home_dir / "config.env").write_text(
            "CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=demo-org/clouddive-default\n",
            encoding="utf-8",
        )
        default_api_tok = "a" * 64
        (home_dir / "secrets.env").write_text(
            f"CNB_TOKEN=root_cnb_tok_reuse_me\n"
            f"GITHUB_TOKEN=root_gh_tok_reuse_me\n"
            f"CLOUDDIVE_API_TOKEN={default_api_tok}\n",
            encoding="utf-8",
        )
        os.chmod(home_dir / "secrets.env", 0o600)

        env = self._isolated_home_env(home_dir)

        # 1. CNB profile init automatically reuses root CNB_TOKEN but generates dedicated API token & archive key
        proc = subprocess.run(
            [
                sys.executable, str(CLI_PATH), "profile", "init", "coder-01",
                "--repo", "demo-org/clouddive-coder",
                "--generate-keys",
                "--non-interactive",
                "--json",
            ],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        out = json.loads(proc.stdout)
        self.assertTrue(out["ok"])
        self.assertEqual(out["profile"], "coder-01")
        self.assertEqual(out["backend"], "cnb")
        self.assertEqual(out["repo"], "demo-org/clouddive-coder")
        self.assertTrue(out["reusedCnbToken"])
        self.assertFalse(out["reusedGithubToken"])
        self.assertTrue(out["generatedApiToken"])
        self.assertTrue(out["generatedArchiveKey"])
        self.assertIn("demo-org/clouddive-coder", out["secretYamlSnippet"])
        self.assertNotIn("root_cnb_tok_reuse_me", proc.stdout)
        self.assertNotIn(default_api_tok, proc.stdout)

        p_dir = home_dir / "profiles" / "coder-01"
        p_cfg = p_dir / "config.env"
        p_sec = p_dir / "secrets.env"
        self.assertEqual(stat.S_IMODE(p_cfg.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(p_sec.stat().st_mode), 0o600)
        sec_vals = self.cli.parse_env_file(p_sec)
        self.assertEqual(sec_vals["CNB_TOKEN"], "root_cnb_tok_reuse_me")
        self.assertNotIn("GITHUB_TOKEN", sec_vals)
        self.assertGreaterEqual(len(sec_vals["CLOUDDIVE_API_TOKEN"]), 64)
        self.assertNotEqual(sec_vals["CLOUDDIVE_API_TOKEN"], default_api_tok)

        # 2. GitHub profile init reuses root GITHUB_TOKEN and generates independent keys
        proc_gh = subprocess.run(
            [
                sys.executable, str(CLI_PATH), "profile", "init", "gh.ops",
                "--backend", "github",
                "--repo", "alice/clouddive-ops",
                "--generate-keys",
                "--non-interactive",
                "--json",
            ],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        out_gh = json.loads(proc_gh.stdout)
        self.assertTrue(out_gh["ok"])
        self.assertEqual(out_gh["backend"], "github")
        self.assertTrue(out_gh["reusedGithubToken"])
        self.assertIn("CLOUDDIVE_API_TOKEN=", out_gh["githubSecretsSnippet"])
        gh_sec = self.cli.parse_env_file(home_dir / "profiles" / "gh.ops" / "secrets.env")
        self.assertEqual(gh_sec["GITHUB_TOKEN"], "root_gh_tok_reuse_me")
        self.assertNotIn("CNB_TOKEN", gh_sec)
        self.assertNotEqual(gh_sec["CLOUDDIVE_API_TOKEN"], default_api_tok)
        self.assertNotEqual(gh_sec["CLOUDDIVE_API_TOKEN"], sec_vals["CLOUDDIVE_API_TOKEN"])

        # 3. Reject reusing default's CLOUDDIVE_API_TOKEN explicitly
        proc_dup = subprocess.run(
            [
                sys.executable, str(CLI_PATH), "profile", "init", "badtok",
                "--repo", "demo-org/clouddive-badtok",
                "--api-token", default_api_tok,
                "--non-interactive",
            ],
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(proc_dup.returncode, 0)
        self.assertIn("must not reuse", proc_dup.stderr)

        # 4. Reject unsafe / reserved profile names (path traversal, slashes, leading dot, reserved 'default')
        for bad_name in ("../escape", "a/b", "foo..bar", ".hidden", "-dash", "default"):
            bad = subprocess.run(
                [sys.executable, str(CLI_PATH), "profile", "init", bad_name, "--repo", "demo/r", "--non-interactive"],
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(bad.returncode, 0, f"Profile name {bad_name!r} must be rejected")

    def test_shared_vs_isolated_routing_no_crosstalk_and_config_dir_precedence(self):
        home_dir = Path(self.tmp.name) / "clouddive-home-route"
        home_dir.mkdir(parents=True, exist_ok=True)
        (home_dir / "config.env").write_text(
            "CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=demo-org/shared-main\n",
            encoding="utf-8",
        )
        (home_dir / "secrets.env").write_text(
            "CNB_TOKEN=tok-root\nCLOUDDIVE_API_TOKEN=api-default-1111\n",
            encoding="utf-8",
        )
        coder_dir = home_dir / "profiles" / "coder"
        coder_dir.mkdir(parents=True, exist_ok=True)
        (coder_dir / "config.env").write_text(
            "CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=demo-org/clouddive-coder\n",
            encoding="utf-8",
        )
        (coder_dir / "secrets.env").write_text(
            "CNB_TOKEN=tok-root\nCLOUDDIVE_API_TOKEN=api-coder-2222\n",
            encoding="utf-8",
        )
        custom_dir = Path(self.tmp.name) / "clouddive-custom-legacy"
        custom_dir.mkdir(parents=True, exist_ok=True)
        (custom_dir / "config.env").write_text(
            "CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=demo-org/clouddive-custom\n",
            encoding="utf-8",
        )
        (custom_dir / "secrets.env").write_text(
            "CNB_TOKEN=tok-custom\nCLOUDDIVE_API_TOKEN=api-custom-3333\n",
            encoding="utf-8",
        )

        base_env = {
            "CLOUDDIVE_HOME": str(home_dir),
            "CLOUDDIVE_DISABLE_GIT_CREDENTIAL": "1",
            "CLOUDDIVE_DISABLE_GH_CLI": "1",
        }

        # 1. Shared mode (default): --profile coder and CLOUDDIVE_PROFILE=coder both route to shared default
        cfg_sh_flag = self.cli.load_config(env=base_env, profile_override="coder")
        self.assertEqual(cfg_sh_flag["CLOUDDIVE_REPO"], "demo-org/shared-main")
        self.assertEqual(cfg_sh_flag["CLOUDDIVE_API_TOKEN"], "api-default-1111")
        self.assertEqual(cfg_sh_flag["_profile_meta"]["bot_mode"], "shared")
        self.assertEqual(cfg_sh_flag["_profile_meta"]["profile"], "default")
        self.assertEqual(cfg_sh_flag["_profile_meta"]["requested_profile"], "coder")

        cfg_sh_env = self.cli.load_config(env={**base_env, "CLOUDDIVE_PROFILE": "coder"})
        self.assertEqual(cfg_sh_env["CLOUDDIVE_REPO"], "demo-org/shared-main")
        self.assertEqual(cfg_sh_env["_profile_meta"]["profile"], "default")

        # status & up include botMode & profile fields
        with mock.patch.object(self.cli, "list_running_workspaces", return_value=[]):
            st_sh = self.cli.op_status(cfg_sh_flag)
            self.assertEqual(st_sh["botMode"], "shared")
            self.assertEqual(st_sh["profile"], "default")
            self.assertEqual(st_sh["repo"], "demo-org/shared-main")

        # 2. Switch persisted mode to isolated
        self.cli.op_profile_mode(cfg_sh_flag, "isolated")

        # --profile coder routes to profiles/coder
        cfg_iso_coder = self.cli.load_config(env=base_env, profile_override="coder")
        self.assertEqual(cfg_iso_coder["CLOUDDIVE_REPO"], "demo-org/clouddive-coder")
        self.assertEqual(cfg_iso_coder["CLOUDDIVE_API_TOKEN"], "api-coder-2222")
        self.assertEqual(cfg_iso_coder["_profile_meta"]["bot_mode"], "isolated")
        self.assertEqual(cfg_iso_coder["_profile_meta"]["profile"], "coder")
        with mock.patch.object(self.cli, "list_running_workspaces", return_value=[]):
            st_iso = self.cli.op_status(cfg_iso_coder)
            self.assertEqual(st_iso["botMode"], "isolated")
            self.assertEqual(st_iso["profile"], "coder")
            self.assertEqual(st_iso["repo"], "demo-org/clouddive-coder")

        # op_up also attaches botMode & profile
        mock_backend = mock.MagicMock()
        mock_backend.up.return_value = {"ok": True, "backend": "cnb", "repo": "demo-org/clouddive-coder", "sn": "sn-1"}
        with mock.patch.object(self.cli, "get_backend", return_value=mock_backend):
            up_iso = self.cli.op_up(cfg_iso_coder)
            self.assertEqual(up_iso["botMode"], "isolated")
            self.assertEqual(up_iso["profile"], "coder")

        # No profile (user terminal) in isolated mode still uses default root directory
        cfg_iso_default = self.cli.load_config(env=base_env)
        self.assertEqual(cfg_iso_default["CLOUDDIVE_REPO"], "demo-org/shared-main")
        self.assertEqual(cfg_iso_default["_profile_meta"]["bot_mode"], "isolated")
        self.assertEqual(cfg_iso_default["_profile_meta"]["profile"], "default")

        # Explicit --profile default also uses default root directory
        cfg_iso_exp_def = self.cli.load_config(env=base_env, profile_override="default")
        self.assertEqual(cfg_iso_exp_def["CLOUDDIVE_REPO"], "demo-org/shared-main")
        self.assertEqual(cfg_iso_exp_def["_profile_meta"]["profile"], "default")

        # Uninitialized profile in isolated mode MUST fail clearly and NEVER fall back to default
        cfg_ghost = self.cli.load_config(env=base_env, profile_override="ghost")
        self.assertEqual(cfg_ghost["CLOUDDIVE_REPO"], "")
        self.assertFalse(cfg_ghost["_profile_meta"]["initialized"])
        with self.assertRaises(self.cli.CloudDiveError) as ctx:
            self.cli.require_config(cfg_ghost)
        err_msg = str(ctx.exception)
        self.assertIn("ghost", err_msg)
        self.assertIn("clouddive profile init ghost", err_msg)
        self.assertIn("clouddive profile mode shared", err_msg)

        # --mode flag overrides CLOUDDIVE_BOT_MODE env and persisted config.env
        cfg_flag_override = self.cli.load_config(
            env={**base_env, "CLOUDDIVE_BOT_MODE": "isolated", "CLOUDDIVE_PROFILE": "coder"},
            mode_override="shared",
        )
        self.assertEqual(cfg_flag_override["CLOUDDIVE_REPO"], "demo-org/shared-main")
        self.assertEqual(cfg_flag_override["_profile_meta"]["bot_mode"], "shared")
        self.assertEqual(cfg_flag_override["_profile_meta"]["profile"], "default")

        # Explicit CLOUDDIVE_CONFIG_DIR always wins (100% backward compatibility)
        cfg_legacy = self.cli.load_config(
            env={
                **base_env,
                "CLOUDDIVE_CONFIG_DIR": str(custom_dir),
                "CLOUDDIVE_BOT_MODE": "isolated",
                "CLOUDDIVE_PROFILE": "coder",
            }
        )
        self.assertEqual(cfg_legacy["CLOUDDIVE_REPO"], "demo-org/clouddive-custom")
        self.assertEqual(cfg_legacy["CLOUDDIVE_API_TOKEN"], "api-custom-3333")
        self.assertTrue(cfg_legacy["_profile_meta"]["explicit_config_dir"])

    def test_profile_list_status_delete_and_zero_secret_leak(self):
        home_dir = Path(self.tmp.name) / "clouddive-home-list"
        env = self._isolated_home_env(home_dir)

        subprocess.run(
            [
                sys.executable, str(CLI_PATH), "init",
                "--repo", "demo-org/clouddive-main",
                "--cnb-token", "secret_cnb_main_value",
                "--api-token", "secret_api_main_value_1234567890",
                "--non-interactive", "--json",
            ],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        subprocess.run(
            [
                sys.executable, str(CLI_PATH), "profile", "init", "alpha",
                "--repo", "demo-org/clouddive-alpha",
                "--generate-keys", "--non-interactive", "--json",
            ],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        alpha_api_tok = self.cli.parse_env_file(home_dir / "profiles" / "alpha" / "secrets.env")["CLOUDDIVE_API_TOKEN"]

        # List JSON & human text must show default + alpha and leak ZERO secrets
        for cmd in (
            ["profile", "list", "--json"],
            ["profile", "list"],
            ["profile", "status", "--json"],
            ["profile", "status"],
        ):
            proc = subprocess.run(
                [sys.executable, str(CLI_PATH), *cmd],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            combined = proc.stdout + proc.stderr
            self.assertNotIn("secret_cnb_main_value", combined)
            self.assertNotIn("secret_api_main_value_1234567890", combined)
            self.assertNotIn(alpha_api_tok, combined)
            if "--json" in cmd:
                payload = json.loads(proc.stdout)
                names = [p["name"] for p in payload["profiles"]]
                self.assertEqual(names, ["default", "alpha"])

        # Delete alpha (only local dir removed)
        del_proc = subprocess.run(
            [sys.executable, str(CLI_PATH), "profile", "delete", "alpha", "--json"],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        del_out = json.loads(del_proc.stdout)
        self.assertTrue(del_out["ok"])
        self.assertTrue(del_out["deleted"])
        self.assertFalse((home_dir / "profiles" / "alpha").exists())
        self.assertTrue((home_dir / "config.env").is_file())

        # Deleting reserved 'default' or missing profile fails
        for bad in ("default", "alpha"):
            fail = subprocess.run(
                [sys.executable, str(CLI_PATH), "profile", "delete", bad],
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(fail.returncode, 0)

    def test_mcp_profile_and_mode_flags_plus_hot_mode_switch(self):
        home_dir = Path(self.tmp.name) / "clouddive-home-mcp"

        class MockCnbApiHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                raw = json.dumps({"list": []}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        srv, mock_api = self._start_mock_gateway(MockCnbApiHandler)
        try:
            home_dir.mkdir(parents=True, exist_ok=True)
            (home_dir / "config.env").write_text(
                f"CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=demo-org/shared-mcp\nCLOUDDIVE_API_ENDPOINT={mock_api}\n",
                encoding="utf-8",
            )
            (home_dir / "secrets.env").write_text(
                "CNB_TOKEN=tok-cnb\nCLOUDDIVE_API_TOKEN=api-shared-tok\n",
                encoding="utf-8",
            )
            bot_dir = home_dir / "profiles" / "coder"
            bot_dir.mkdir(parents=True, exist_ok=True)
            (bot_dir / "config.env").write_text(
                f"CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=demo-org/coder-mcp\nCLOUDDIVE_API_ENDPOINT={mock_api}\n",
                encoding="utf-8",
            )
            (bot_dir / "secrets.env").write_text(
                "CNB_TOKEN=tok-cnb\nCLOUDDIVE_API_TOKEN=api-coder-tok\n",
                encoding="utf-8",
            )

            env = self._isolated_home_env(home_dir)
            reqs = "\n".join(
                json.dumps(r)
                for r in (
                    {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2024-11-05"}},
                    {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "clouddive_status", "arguments": {}}},
                )
            ) + "\n"

            # 1. `clouddive mcp --profile coder` under shared mode -> shared repo
            p1 = subprocess.run(
                [sys.executable, str(CLI_PATH), "mcp", "--profile", "coder"],
                input=reqs,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
                check=True,
            )
            r1 = json.loads(p1.stdout.splitlines()[1])
            self.assertFalse(r1["result"]["isError"])
            d1 = json.loads(r1["result"]["content"][0]["text"])
            self.assertEqual(d1["repo"], "demo-org/shared-mcp")
            self.assertEqual(d1["botMode"], "shared")
            self.assertEqual(d1["profile"], "default")

            # 2. `clouddive mcp --profile coder --mode isolated` -> isolated coder repo
            p2 = subprocess.run(
                [sys.executable, str(CLI_PATH), "mcp", "--profile", "coder", "--mode", "isolated"],
                input=reqs,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
                check=True,
            )
            r2 = json.loads(p2.stdout.splitlines()[1])
            self.assertFalse(r2["result"]["isError"])
            d2 = json.loads(r2["result"]["content"][0]["text"])
            self.assertEqual(d2["repo"], "demo-org/coder-mcp")
            self.assertEqual(d2["botMode"], "isolated")
            self.assertEqual(d2["profile"], "coder")

            # 3. `clouddive mcp --profile ghost --mode isolated` -> starts cleanly, tool call returns clear error (no cross-talk!)
            p3 = subprocess.run(
                [sys.executable, str(CLI_PATH), "mcp", "--profile", "ghost", "--mode", "isolated"],
                input=reqs,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
                check=True,
            )
            r3 = json.loads(p3.stdout.splitlines()[1])
            self.assertTrue(r3["result"]["isError"])
            d3 = json.loads(r3["result"]["content"][0]["text"])
            self.assertIn("clouddive profile init ghost", d3["error"])
            self.assertNotIn("demo-org/shared-mcp", d3["error"])

            # 4. Hot-toggle root mode while MCP session is alive (no MCP restart needed!)
            live_mcp_cfg = self.cli.load_config(env=env, profile_override="coder")
            call_req = {"jsonrpc": "2.0", "id": 10, "method": "tools/call", "params": {"name": "clouddive_status", "arguments": {}}}
            before_flip = self.cli.handle_mcp_request(live_mcp_cfg, call_req)
            before_data = json.loads(before_flip["result"]["content"][0]["text"])
            self.assertEqual(before_data["botMode"], "shared")
            self.assertEqual(before_data["repo"], "demo-org/shared-mcp")

            self.cli.op_profile_mode(live_mcp_cfg, "isolated")
            after_flip = self.cli.handle_mcp_request(live_mcp_cfg, call_req)
            after_data = json.loads(after_flip["result"]["content"][0]["text"])
            self.assertEqual(after_data["botMode"], "isolated")
            self.assertEqual(after_data["profile"], "coder")
            self.assertEqual(after_data["repo"], "demo-org/coder-mcp")
        finally:
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    unittest.main()
