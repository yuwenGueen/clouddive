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


if __name__ == "__main__":
    unittest.main()
