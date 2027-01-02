#!/usr/bin/env python3
"""Unit tests for CloudDive CLI configuration parsing, init, and stdio MCP server."""

import base64
import datetime
import http.server
import importlib.machinery
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock
import urllib.parse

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

    def test_voice_logs(self):
        args = self.cli.argparse.Namespace(voice="show", session="a&b", limit=5)
        with mock.patch.object(self.cli, "require_config"), mock.patch.object(self.cli, "resolve_active", return_value={}), \
             mock.patch.object(self.cli, "gateway_api", return_value=(200, {"ok": True})) as api, mock.patch("sys.stdout", io.StringIO()):
            self.cli.cmd_logs({}, args)
            api.assert_called_once_with({}, {}, "GET", "/live/debug?action=show&session=a%26b&limit=5")
            args.voice = "clear"
            with self.assertRaises(self.cli.CloudDiveError):
                self.cli.cmd_logs({}, args)
            args.session = ""
            self.cli.cmd_logs({}, args)
            api.assert_called_with({}, {}, "POST", "/live/debug", {"action": "clear"})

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
            "CLOUDDIVE_CNB_AUTO_SYNC": "0",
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

        # 3. tools/list (18 tools including clouddive_web_search, clouddive_handoff, clouddive_wait_control, clouddive_desktop, clouddive_overlay, clouddive_install, clouddive_packages)
        tools = responses[2]["result"]["tools"]
        names = {t["name"] for t in tools}
        expected = {
            "clouddive_up", "clouddive_status", "clouddive_exec", "clouddive_web_search", "clouddive_browser",
            "clouddive_desktop", "clouddive_overlay",
            "clouddive_install", "clouddive_packages",
            "clouddive_upload", "clouddive_download", "clouddive_viewer", "clouddive_control",
            "clouddive_handoff", "clouddive_wait_control", "clouddive_save", "clouddive_down", "clouddive_archives",
        }
        self.assertEqual(names, expected)
        self.assertEqual(len(tools), 18)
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
        # Legacy manual onboarding fixtures. Default automatic sync has its own local Git/API tests.
        env["CLOUDDIVE_CNB_AUTO_SYNC"] = "0"
        env["CLOUDDIVE_HOME"] = str(home_dir)
        env["CLOUDDIVE_DISABLE_GIT_CREDENTIAL"] = "1"
        env["CLOUDDIVE_DISABLE_GH_CLI"] = "1"
        env.update(extra)
        return env

    def test_profile_mode_switch_lossless_and_default_isolated(self):
        self.assertEqual(self.cli.DEFAULT_BOT_MODE, "isolated")
        self.assertFalse(self.cli.DEFAULT_AUTO_CREATE_REPO)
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

        # Default mode is isolated (and autoCreateRepo is False) when unset
        p_st = subprocess.run(
            [sys.executable, str(CLI_PATH), "profile", "status", "--json"],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        st_out = json.loads(p_st.stdout)
        self.assertEqual(st_out["botMode"], "isolated")
        self.assertEqual(st_out["persistedBotMode"], "isolated")
        self.assertEqual(st_out["modeSource"], "default")
        self.assertFalse(st_out["autoCreateRepo"])
        self.assertEqual(st_out["profile"], "default")
        self.assertEqual(st_out["repo"], "demo-org/shared-desk")
        self.assertNotIn("dummy_cnb_token_for_test", p_st.stdout)
        self.assertNotIn("api_super_secret_token_9876543210", p_st.stdout)

        # Switch to shared explicitly and verify lossless atomic update of root config.env
        p_sh = subprocess.run(
            [sys.executable, str(CLI_PATH), "profile", "mode", "shared", "--json"],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        sh_out = json.loads(p_sh.stdout)
        self.assertTrue(sh_out["ok"])
        self.assertEqual(sh_out["previousMode"], "isolated")
        self.assertEqual(sh_out["botMode"], "shared")
        raw_after_sh = cfg_file.read_text("utf-8")
        self.assertIn("# User custom comment", raw_after_sh)
        self.assertIn("CLOUDDIVE_REPO=demo-org/shared-desk", raw_after_sh)
        self.assertIn("CUSTOM_NOTE=keep_me", raw_after_sh)
        self.assertIn("CLOUDDIVE_BOT_MODE=shared", raw_after_sh)

        # Switch back to isolated and verify no duplicate CLOUDDIVE_BOT_MODE lines and lossless comments
        p_iso = subprocess.run(
            [sys.executable, str(CLI_PATH), "profile", "mode", "isolated", "--json"],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        iso_out = json.loads(p_iso.stdout)
        self.assertEqual(iso_out["previousMode"], "shared")
        self.assertEqual(iso_out["botMode"], "isolated")
        raw_after_iso = cfg_file.read_text("utf-8")
        self.assertEqual(raw_after_iso.count("CLOUDDIVE_BOT_MODE="), 1)
        self.assertIn("CLOUDDIVE_BOT_MODE=isolated", raw_after_iso)
        self.assertIn("# User custom comment", raw_after_iso)
        self.assertIn("CUSTOM_NOTE=keep_me", raw_after_iso)

        # Re-running `clouddive init` preserves explicit CLOUDDIVE_BOT_MODE=shared and isolated
        subprocess.run(
            [sys.executable, str(CLI_PATH), "profile", "mode", "shared", "--json"],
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
        self.assertEqual(self.cli.parse_env_file(cfg_file).get("CLOUDDIVE_BOT_MODE"), "shared")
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

        # 0. Default mode is isolated when CLOUDDIVE_BOT_MODE is unset
        cfg_def_coder = self.cli.load_config(env=base_env, profile_override="coder")
        self.assertEqual(cfg_def_coder["_profile_meta"]["bot_mode"], "isolated")
        self.assertEqual(cfg_def_coder["_profile_meta"]["profile"], "coder")
        self.assertEqual(cfg_def_coder["CLOUDDIVE_REPO"], "demo-org/clouddive-coder")
        # Env CLOUDDIVE_BOT_MODE=shared explicitly opts back into shared mode
        cfg_env_sh = self.cli.load_config(env={**base_env, "CLOUDDIVE_BOT_MODE": "shared"}, profile_override="coder")
        self.assertEqual(cfg_env_sh["_profile_meta"]["bot_mode"], "shared")
        self.assertEqual(cfg_env_sh["CLOUDDIVE_REPO"], "demo-org/shared-main")

        # 1. Explicit shared mode (persisted in config.env): --profile coder and CLOUDDIVE_PROFILE=coder route to shared default
        self.cli.op_profile_mode(cfg_def_coder, "shared")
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

            # 0. Default mode is isolated when CLOUDDIVE_BOT_MODE is unset -> isolated coder repo
            p0 = subprocess.run(
                [sys.executable, str(CLI_PATH), "mcp", "--profile", "coder"],
                input=reqs,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
                check=True,
            )
            r0 = json.loads(p0.stdout.splitlines()[1])
            self.assertFalse(r0["result"]["isError"])
            d0 = json.loads(r0["result"]["content"][0]["text"])
            self.assertEqual(d0["repo"], "demo-org/coder-mcp")
            self.assertEqual(d0["botMode"], "isolated")
            self.assertEqual(d0["profile"], "coder")

            # 1. `clouddive mcp --profile coder` under explicit shared mode -> shared repo
            self.cli.op_profile_mode(self.cli.load_config(env=env), "shared")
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

    def test_cnb_profile_init_create_repo_derivation_security_idempotency_and_askpass(self):
        home_dir = Path(self.tmp.name) / "clouddive-home-cnb-prov"
        bare_root = Path(self.tmp.name) / "cnb-bare-repos"
        sub_tmp = Path(self.tmp.name) / "sub-tmp"
        bare_root.mkdir(parents=True, exist_ok=True)
        sub_tmp.mkdir(parents=True, exist_ok=True)

        def ensure_bare_repo(slug):
            p = bare_root / f"{slug}.git"
            p.parent.mkdir(parents=True, exist_ok=True)
            if not p.exists():
                subprocess.run(["git", "init", "--bare", str(p)], check=True, capture_output=True)
            return p

        cnb_state = {
            "repos": {
                "demo-org/clouddive-pubbot": {"path": "demo-org/clouddive-pubbot", "visibility_level": "Public"},
                "demo-org/clouddive-lowerpub": {"path": "demo-org/clouddive-lowerpub", "visibility_level": "public"},
                "demo-org/clouddive-secretrepo": {"path": "demo-org/clouddive-secretrepo", "visibility_level": "Secret"},
                "demo-org/clouddive-existing": {"path": "demo-org/clouddive-existing", "visibility_level": "Private"},
            },
            "create_calls": [],
            "files": {
                "demo-org/clouddive-existing:.cnb.yml": "# DO NOT OVERWRITE\n",
            },
        }
        # Pre-populate existing private repo's bare git with sentinel .cnb.yml
        existing_bare = ensure_bare_repo("demo-org/clouddive-existing")
        seed_work = Path(self.tmp.name) / "seed-existing"
        seed_work.mkdir(parents=True, exist_ok=True)
        subprocess.run(["git", "init"], cwd=seed_work, check=True, capture_output=True)
        subprocess.run(["git", "checkout", "-B", "main"], cwd=seed_work, check=True, capture_output=True)
        (seed_work / ".cnb.yml").write_text("# DO NOT OVERWRITE\n", encoding="utf-8")
        subprocess.run(["git", "add", ".cnb.yml"], cwd=seed_work, check=True, capture_output=True)
        subprocess.run(
            ["git", "-c", "commit.gpgsign=false", "-c", "user.name=Seed", "-c", "user.email=seed@local", "commit", "-m", "seed"],
            cwd=seed_work,
            check=True,
            capture_output=True,
        )
        subprocess.run(["git", "remote", "add", "origin", f"file://{existing_bare}"], cwd=seed_work, check=True, capture_output=True)
        subprocess.run(["git", "push", "-u", "origin", "main"], cwd=seed_work, check=True, capture_output=True)

        class MockCnbProvisionHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def _send(self, code, obj):
                raw = json.dumps(obj).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def _check_auth(self):
                if self.headers.get("Authorization") != "Bearer cnb_secret_tok_mock_999":
                    self._send(401, {"message": "unauthorized"})
                    return False
                return True

            def do_GET(self):
                if not self._check_auth():
                    return
                path_only = self.path.split("?", 1)[0]
                if "/-/git/contents/" in path_only:
                    repo_part, file_path = path_only.lstrip("/").split("/-/git/contents/", 1)
                    key = f"{repo_part}:{file_path}"
                    if key in cnb_state["files"]:
                        self._send(200, {"name": file_path, "type": "file"})
                        return
                    self._send(404, {"message": "not found"})
                    return
                slug = path_only.lstrip("/")
                if slug in cnb_state["repos"]:
                    self._send(200, cnb_state["repos"][slug])
                    return
                self._send(404, {"message": "repo not found"})

            def do_POST(self):
                if not self._check_auth():
                    return
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8") or "{}") if length else {}
                if self.path.endswith("/-/repos"):
                    owner = self.path.lstrip("/")[:-len("/-/repos")]
                    rname = body.get("name", "")
                    slug = f"{owner}/{rname}"
                    cnb_state["create_calls"].append({"owner": owner, "body": body})
                    bare_p = ensure_bare_repo(slug)
                    rec = {
                        "path": slug,
                        "name": rname,
                        "visibility_level": "Private",
                        "clone_url": f"file://{bare_p}",
                    }
                    cnb_state["repos"][slug] = rec
                    self._send(201, rec)
                    return
                self._send(404, {"message": f"unhandled {self.path}"})

        srv, mock_api = self._start_mock_gateway(MockCnbProvisionHandler)
        try:
            home_dir.mkdir(parents=True, exist_ok=True)
            default_api_tok = "d" * 64
            (home_dir / "config.env").write_text(
                f"CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=demo-org/shared-main\nCLOUDDIVE_API_ENDPOINT={mock_api}\n",
                encoding="utf-8",
            )
            (home_dir / "secrets.env").write_text(
                f"CNB_TOKEN=cnb_secret_tok_mock_999\nCLOUDDIVE_API_TOKEN={default_api_tok}\n",
                encoding="utf-8",
            )
            os.chmod(home_dir / "secrets.env", 0o600)

            env = {
                **self._isolated_home_env(home_dir),
                "CLOUDDIVE_CNB_GIT_BASE_URL": f"file://{bare_root}",
                "TMPDIR": str(sub_tmp),
            }

            # 1. Auto-derive <owner>/clouddive-<slug>, create private repo, push .cnb.yml, write 0600 local profile
            p1 = subprocess.run(
                [
                    sys.executable, str(CLI_PATH), "profile", "init", "My_Bot",
                    "--create-repo",
                    "--image", "docker.cnb.cool/custom/clouddive:v2",
                    "--json",
                ],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            o1 = json.loads(p1.stdout)
            self.assertTrue(o1["ok"])
            self.assertEqual(o1["backend"], "cnb")
            self.assertEqual(o1["profile"], "My_Bot")
            self.assertEqual(o1["repo"], "demo-org/clouddive-my-bot")
            self.assertTrue(o1["repoCreated"])
            self.assertTrue(o1["bootstrapFileWritten"])
            self.assertTrue(o1["needsSecretsPaste"])
            self.assertFalse(o1["secretsSynced"])
            self.assertEqual(o1["secretsFileUrl"], "https://cnb.cool/demo-org/secrets/-/blob/main/clouddive-my-bot.yml")
            self.assertIn('allow_slugs: ["demo-org/clouddive-my-bot"]', o1["secretsSnippet"])
            self.assertIn("CLOUDDIVE_API_TOKEN:", o1["secretsSnippet"])
            self.assertIn("CLOUDDIVE_ARCHIVE_KEY:", o1["secretsSnippet"])
            self.assertNotIn("cnb_secret_tok_mock_999", p1.stdout + p1.stderr)
            self.assertEqual(cnb_state["create_calls"][0]["owner"], "demo-org")
            self.assertEqual(cnb_state["create_calls"][0]["body"]["name"], "clouddive-my-bot")
            self.assertEqual(cnb_state["create_calls"][0]["body"]["visibility"], "private")

            # Verify pushed .cnb.yml inside bare repo
            pushed_yml = subprocess.run(
                ["git", "--git-dir", str(bare_root / "demo-org/clouddive-my-bot.git"), "show", "main:.cnb.yml"],
                capture_output=True,
                text=True,
                check=True,
            ).stdout
            self.assertIn("image: docker.cnb.cool/custom/clouddive:v2", pushed_yml)
            self.assertIn("- https://cnb.cool/demo-org/secrets/-/blob/main/clouddive-my-bot.yml", pushed_yml)
            # Verify askpass temp dir cleaned up completely
            self.assertEqual(list(sub_tmp.iterdir()), [])
            # Verify local profile secrets.env (0600) has independent API token
            bot_sec_file = home_dir / "profiles" / "My_Bot" / "secrets.env"
            self.assertEqual(stat.S_IMODE(bot_sec_file.stat().st_mode), 0o600)
            bot_sec = self.cli.parse_env_file(bot_sec_file)
            self.assertEqual(bot_sec["CNB_TOKEN"], "cnb_secret_tok_mock_999")
            self.assertNotEqual(bot_sec["CLOUDDIVE_API_TOKEN"], default_api_tok)

            # 2. Verify --secrets-repo precedence: flag > env > root config > default
            self.cli.update_env_file_key(home_dir / "config.env", "CLOUDDIVE_SECRETS_REPO", "demo-org/root-vault")
            p_env = subprocess.run(
                [sys.executable, str(CLI_PATH), "profile", "init", "envbot", "--create-repo", "--json"],
                env={**env, "CLOUDDIVE_SECRETS_REPO": "demo-org/env-vault"},
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(
                json.loads(p_env.stdout)["secretsFileUrl"],
                "https://cnb.cool/demo-org/env-vault/-/blob/main/clouddive-envbot.yml",
            )
            p_flag = subprocess.run(
                [
                    sys.executable, str(CLI_PATH), "profile", "init", "flagbot",
                    "--create-repo", "--secrets-repo", "demo-org/flag-vault", "--json",
                ],
                env={**env, "CLOUDDIVE_SECRETS_REPO": "demo-org/env-vault"},
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(
                json.loads(p_flag.stdout)["secretsFileUrl"],
                "https://cnb.cool/demo-org/flag-vault/-/blob/main/clouddive-flagbot.yml",
            )

            # 3. Missing root CLOUDDIVE_REPO without --repo fails clearly
            empty_home = Path(self.tmp.name) / "clouddive-home-empty"
            empty_home.mkdir(parents=True, exist_ok=True)
            p_norepo = subprocess.run(
                [sys.executable, str(CLI_PATH), "profile", "init", "orphan", "--create-repo"],
                env=self._isolated_home_env(empty_home),
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(p_norepo.returncode, 0)
            self.assertIn("--repo", p_norepo.stderr)

            # 4. HARD SECURITY RED LINE: explicit --repo refuses Public / public / Secret repos without writing local or remote files
            for bad_bot in ("pubbot", "lowerpub", "secretrepo"):
                p_bad = subprocess.run(
                    [
                        sys.executable, str(CLI_PATH), "profile", "init", bad_bot,
                        "--repo", f"demo-org/clouddive-{bad_bot}", "--create-repo",
                    ],
                    env=env,
                    capture_output=True,
                    text=True,
                )
                self.assertNotEqual(p_bad.returncode, 0, f"{bad_bot} must be rejected")
                self.assertIn("SECURITY REFUSAL", p_bad.stderr)
                self.assertIn("--create-repo", p_bad.stderr)
                self.assertFalse((home_dir / "profiles" / bad_bot).exists())
                self.assertFalse((bare_root / f"demo-org/clouddive-{bad_bot}.git").exists())

            # 4b. Auto-derived name colliding with existing Public repo skips to -2 without touching the public repo
            p_avoid = subprocess.run(
                [sys.executable, str(CLI_PATH), "profile", "init", "pubbot", "--create-repo", "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            o_avoid = json.loads(p_avoid.stdout)
            self.assertTrue(o_avoid["ok"])
            self.assertEqual(o_avoid["requestedRepo"], "demo-org/clouddive-pubbot")
            self.assertEqual(o_avoid["repo"], "demo-org/clouddive-pubbot-2")
            self.assertTrue(o_avoid["renamedDueToCollision"])
            self.assertTrue(o_avoid["repoCreated"])
            self.assertEqual(
                o_avoid["secretsFileUrl"],
                "https://cnb.cool/demo-org/root-vault/-/blob/main/clouddive-pubbot-2.yml",
            )
            self.assertFalse((bare_root / "demo-org/clouddive-pubbot.git").exists())

            # 5. Idempotency: explicit --repo or already-bound Private repo + existing .cnb.yml must NOT be recreated or overwritten
            before_creates = len(cnb_state["create_calls"])
            p_idem = subprocess.run(
                [
                    sys.executable, str(CLI_PATH), "profile", "init", "existing",
                    "--repo", "demo-org/clouddive-existing", "--create-repo", "--json",
                ],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            o_idem = json.loads(p_idem.stdout)
            self.assertTrue(o_idem["ok"])
            self.assertFalse(o_idem["repoCreated"])
            self.assertFalse(o_idem["bootstrapFileWritten"])
            self.assertFalse(o_idem["renamedDueToCollision"])
            self.assertEqual(len(cnb_state["create_calls"]), before_creates)
            # Re-running without --repo on the now-bound profile also stays idempotent (no -2 created)
            p_idem2 = subprocess.run(
                [sys.executable, str(CLI_PATH), "profile", "init", "existing", "--create-repo", "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            o_idem2 = json.loads(p_idem2.stdout)
            self.assertEqual(o_idem2["repo"], "demo-org/clouddive-existing")
            self.assertFalse(o_idem2["repoCreated"])
            self.assertFalse(o_idem2["renamedDueToCollision"])
            self.assertEqual(len(cnb_state["create_calls"]), before_creates)
            still_yml = subprocess.run(
                ["git", "--git-dir", str(existing_bare), "show", "main:.cnb.yml"],
                capture_output=True,
                text=True,
                check=True,
            ).stdout
            self.assertEqual(still_yml, "# DO NOT OVERWRITE\n")

            # 6. Verify _cnb_push_bootstrap_file uses 0700 GIT_ASKPASS, never puts CNB_TOKEN in argv/file, and cleans up on error
            askpass_observed = []
            real_run = subprocess.run

            def spy_run(cmd, *a, **kw):
                g_env = kw.get("env") or {}
                ap = g_env.get("GIT_ASKPASS")
                if ap:
                    ap_path = Path(ap)
                    askpass_observed.append({
                        "cmd": list(cmd),
                        "exists": ap_path.is_file(),
                        "mode": stat.S_IMODE(ap_path.stat().st_mode) if ap_path.is_file() else 0,
                        "content": ap_path.read_text("utf-8") if ap_path.is_file() else "",
                        "prompt": g_env.get("GIT_TERMINAL_PROMPT"),
                        "path": ap_path,
                    })
                return real_run(cmd, *a, **kw)

            spy_bare = ensure_bare_repo("demo-org/clouddive-spy")
            with mock.patch.object(self.cli.subprocess, "run", side_effect=spy_run):
                written = self.cli._cnb_push_bootstrap_file(
                    remote_url=f"file://{spy_bare}",
                    cnb_token="super_secret_token_never_in_argv",
                    branch="main",
                    content="spy: ok\n",
                    env=env,
                )
            self.assertTrue(written)
            self.assertTrue(askpass_observed)
            for rec in askpass_observed:
                self.assertTrue(rec["exists"])
                self.assertEqual(rec["mode"], 0o700)
                self.assertEqual(rec["prompt"], "0")
                self.assertNotIn("super_secret_token_never_in_argv", " ".join(rec["cmd"]))
                self.assertNotIn("super_secret_token_never_in_argv", rec["content"])
                # Must be deleted after completion
                self.assertFalse(rec["path"].exists())
        finally:
            srv.shutdown()
            srv.server_close()

    def test_profile_mode_auto_create_persistence_and_cnb_up_provisioning(self):
        home_dir = Path(self.tmp.name) / "clouddive-home-cnb-auto"
        bare_root = Path(self.tmp.name) / "cnb-auto-bare"
        bare_root.mkdir(parents=True, exist_ok=True)
        cnb_state = {"repos": {}, "create_calls": []}

        class MockCnbAutoHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def _send(self, code, obj):
                raw = json.dumps(obj).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                path_only = self.path.split("?", 1)[0]
                if "/-/git/contents/" in path_only:
                    # Simulate real CNB API quirk: empty repos return HTTP 200 with {"type": "empty", ...}!
                    self._send(200, {"type": "empty", "size": 0, "path": "", "name": "", "sha": ""})
                    return
                slug = path_only.lstrip("/")
                if slug in cnb_state["repos"]:
                    self._send(200, cnb_state["repos"][slug])
                    return
                self._send(404, {"message": "not found"})

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8") or "{}") if length else {}
                if self.path.endswith("/-/repos"):
                    owner = self.path.lstrip("/")[:-len("/-/repos")]
                    rname = body.get("name", "")
                    slug = f"{owner}/{rname}"
                    cnb_state["create_calls"].append(slug)
                    bare_p = bare_root / f"{slug}.git"
                    bare_p.parent.mkdir(parents=True, exist_ok=True)
                    subprocess.run(["git", "init", "--bare", str(bare_p)], check=True, capture_output=True)
                    rec = {"path": slug, "name": rname, "visibility_level": "Private", "clone_url": f"file://{bare_p}"}
                    cnb_state["repos"][slug] = rec
                    self._send(201, rec)
                    return
                self._send(404, {"message": f"unhandled {self.path}"})

        srv, mock_api = self._start_mock_gateway(MockCnbAutoHandler)
        try:
            home_dir.mkdir(parents=True, exist_ok=True)
            (home_dir / "config.env").write_text(
                f"CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=demo-org/shared-auto\nCLOUDDIVE_API_ENDPOINT={mock_api}\n",
                encoding="utf-8",
            )
            (home_dir / "secrets.env").write_text(
                "CNB_TOKEN=tok_auto_cnb\nCLOUDDIVE_API_TOKEN=tok_root_api_12345\n",
                encoding="utf-8",
            )
            env = {
                **self._isolated_home_env(home_dir),
                "CLOUDDIVE_CNB_GIT_BASE_URL": f"file://{bare_root}",
            }

            # 1. Default status has autoCreateRepo=False, secretsRepo=""
            st0 = json.loads(
                subprocess.run(
                    [sys.executable, str(CLI_PATH), "profile", "status", "--json"],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout
            )
            self.assertFalse(st0["autoCreateRepo"])
            self.assertEqual(st0["secretsRepo"], "")

            # 2. Enable isolated + --auto-create + --secrets-repo
            m1 = json.loads(
                subprocess.run(
                    [
                        sys.executable, str(CLI_PATH), "profile", "mode", "isolated",
                        "--auto-create", "--secrets-repo", "demo-org/my-vault", "--json",
                    ],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout
            )
            self.assertTrue(m1["ok"])
            self.assertEqual(m1["botMode"], "isolated")
            self.assertTrue(m1["autoCreateRepo"])
            self.assertEqual(m1["secretsRepo"], "demo-org/my-vault")
            root_parsed = self.cli.parse_env_file(home_dir / "config.env")
            self.assertEqual(root_parsed["CLOUDDIVE_AUTO_CREATE_REPO"], "true")
            self.assertEqual(root_parsed["CLOUDDIVE_SECRETS_REPO"], "demo-org/my-vault")

            st1 = json.loads(
                subprocess.run(
                    [sys.executable, str(CLI_PATH), "profile", "status", "--json"],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout
            )
            self.assertTrue(st1["autoCreateRepo"])
            self.assertEqual(st1["secretsRepo"], "demo-org/my-vault")

            # 3. CLI `up --profile newbot --json` auto-provisions CNB repo + .cnb.yml and stops with needsSecretsPaste
            p_up = subprocess.run(
                [sys.executable, str(CLI_PATH), "up", "--profile", "newbot", "--json"],
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(p_up.returncode, 0)
            up_out = json.loads(p_up.stdout)
            self.assertFalse(up_out["ok"])
            self.assertTrue(up_out["autoProvisioned"])
            self.assertTrue(up_out["needsSecretsPaste"])
            self.assertTrue(up_out["repoCreated"])
            self.assertTrue(up_out["bootstrapFileWritten"])
            self.assertEqual(up_out["repo"], "demo-org/clouddive-newbot")
            self.assertEqual(up_out["secretsFileUrl"], "https://cnb.cool/demo-org/my-vault/-/blob/main/clouddive-newbot.yml")
            self.assertIn("CLOUDDIVE_API_TOKEN:", up_out["secretsSnippet"])
            self.assertTrue((home_dir / "profiles" / "newbot" / "config.env").is_file())

            # 4. MCP `clouddive_up` on uninitialized profile `mcpbot` also auto-provisions & returns structured needsSecretsPaste
            mcp_reqs = "\n".join(
                json.dumps(r)
                for r in (
                    {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2024-11-05"}},
                    {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "clouddive_up", "arguments": {}}},
                )
            ) + "\n"
            p_mcp = subprocess.run(
                [sys.executable, str(CLI_PATH), "mcp", "--profile", "mcpbot"],
                input=mcp_reqs,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
                check=True,
            )
            mcp_r2 = json.loads(p_mcp.stdout.splitlines()[1])
            self.assertTrue(mcp_r2["result"]["isError"])
            mcp_data = json.loads(mcp_r2["result"]["content"][0]["text"])
            self.assertTrue(mcp_data["autoProvisioned"])
            self.assertTrue(mcp_data["needsSecretsPaste"])
            self.assertTrue(mcp_data["repoCreated"])
            self.assertEqual(mcp_data["repo"], "demo-org/clouddive-mcpbot")

            # 5. Disable auto-create via --no-auto-create -> `up` refuses without creating repo
            m2 = json.loads(
                subprocess.run(
                    [sys.executable, str(CLI_PATH), "profile", "mode", "isolated", "--no-auto-create", "--json"],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout
            )
            self.assertFalse(m2["autoCreateRepo"])
            self.assertEqual(self.cli.parse_env_file(home_dir / "config.env")["CLOUDDIVE_AUTO_CREATE_REPO"], "false")

            # Re-running `clouddive init` preserves CLOUDDIVE_BOT_MODE, CLOUDDIVE_AUTO_CREATE_REPO & CLOUDDIVE_SECRETS_REPO
            subprocess.run(
                [sys.executable, str(CLI_PATH), "profile", "mode", "isolated", "--auto-create", "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            subprocess.run(
                [sys.executable, str(CLI_PATH), "init", "--repo", "demo-org/shared-auto", "--non-interactive", "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            preserved = self.cli.parse_env_file(home_dir / "config.env")
            self.assertEqual(preserved.get("CLOUDDIVE_BOT_MODE"), "isolated")
            self.assertEqual(preserved.get("CLOUDDIVE_AUTO_CREATE_REPO"), "true")
            self.assertEqual(preserved.get("CLOUDDIVE_SECRETS_REPO"), "demo-org/my-vault")
            subprocess.run(
                [sys.executable, str(CLI_PATH), "profile", "mode", "isolated", "--no-auto-create", "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )

            before_cnt = len(cnb_state["create_calls"])
            p_blocked = subprocess.run(
                [sys.executable, str(CLI_PATH), "up", "--profile", "blockedbot"],
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(p_blocked.returncode, 0)
            self.assertEqual(len(cnb_state["create_calls"]), before_cnt)
            self.assertIn("--create-repo", p_blocked.stderr)
            self.assertIn("--auto-create", p_blocked.stderr)
            self.assertFalse((home_dir / "profiles" / "blockedbot").exists())
        finally:
            srv.shutdown()
            srv.server_close()

    def test_cnb_shared_secrets_file_mode_persistence_and_status(self):
        home_dir = Path(self.tmp.name) / "clouddive-home-sf-mode"
        home_dir.mkdir(parents=True, exist_ok=True)
        (home_dir / "config.env").write_text(
            "CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=demo-org/shared-main\n",
            encoding="utf-8",
        )
        (home_dir / "secrets.env").write_text(
            "CNB_TOKEN=tok_cnb_must_never_leak\nCLOUDDIVE_API_TOKEN=tok_root_must_never_leak\n",
            encoding="utf-8",
        )
        (home_dir / "shared-secrets.env").write_text(
            "CLOUDDIVE_API_TOKEN=tok_shared_must_never_leak\nCLOUDDIVE_ARCHIVE_KEY=arc_shared_must_never_leak\n",
            encoding="utf-8",
        )
        os.chmod(home_dir / "secrets.env", 0o600)
        os.chmod(home_dir / "shared-secrets.env", 0o600)
        env = self._isolated_home_env(home_dir)

        # 1. Default status has secretsFile=""
        st0 = json.loads(
            subprocess.run(
                [sys.executable, str(CLI_PATH), "profile", "status", "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            ).stdout
        )
        self.assertEqual(st0["secretsFile"], "")

        # 2. Set isolated + --auto-create + --secrets-repo + --secrets-file
        m1 = json.loads(
            subprocess.run(
                [
                    sys.executable, str(CLI_PATH), "profile", "mode", "isolated",
                    "--auto-create",
                    "--secrets-repo", "demo-org/my-vault",
                    "--secrets-file", "clouddive-bots.yml",
                    "--json",
                ],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            ).stdout
        )
        self.assertTrue(m1["ok"])
        self.assertEqual(m1["botMode"], "isolated")
        self.assertTrue(m1["autoCreateRepo"])
        self.assertEqual(m1["secretsRepo"], "demo-org/my-vault")
        self.assertEqual(m1["secretsFile"], "clouddive-bots.yml")

        parsed_root = self.cli.parse_env_file(home_dir / "config.env")
        self.assertEqual(parsed_root["CLOUDDIVE_REPO"], "demo-org/shared-main")
        self.assertEqual(parsed_root["CLOUDDIVE_BOT_MODE"], "isolated")
        self.assertEqual(parsed_root["CLOUDDIVE_AUTO_CREATE_REPO"], "true")
        self.assertEqual(parsed_root["CLOUDDIVE_SECRETS_REPO"], "demo-org/my-vault")
        self.assertEqual(parsed_root["CLOUDDIVE_SECRETS_FILE"], "clouddive-bots.yml")

        # 3. `profile status` (JSON & text) reports secretsFile and leaks ZERO secrets
        for cmd in (["profile", "status", "--json"], ["profile", "status"], ["profile", "list", "--json"]):
            proc = subprocess.run(
                [sys.executable, str(CLI_PATH), *cmd],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            combined = proc.stdout + proc.stderr
            for secret_val in (
                "tok_cnb_must_never_leak",
                "tok_root_must_never_leak",
                "tok_shared_must_never_leak",
                "arc_shared_must_never_leak",
            ):
                self.assertNotIn(secret_val, combined)
            if "--json" in cmd:
                data = json.loads(proc.stdout)
                self.assertEqual(data["secretsFile"], "clouddive-bots.yml")
            else:
                self.assertIn("Secrets File:    clouddive-bots.yml", proc.stdout)

        # 4. Switching mode without --secrets-file or re-running `init` preserves CLOUDDIVE_SECRETS_FILE
        m_shared = json.loads(
            subprocess.run(
                [sys.executable, str(CLI_PATH), "profile", "mode", "shared", "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            ).stdout
        )
        self.assertEqual(m_shared["secretsFile"], "clouddive-bots.yml")
        self.assertTrue(m_shared["autoCreateRepo"])
        self.assertEqual(m_shared["secretsRepo"], "demo-org/my-vault")

        subprocess.run(
            [sys.executable, str(CLI_PATH), "init", "--repo", "demo-org/shared-main", "--non-interactive", "--json"],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertEqual(self.cli.parse_env_file(home_dir / "config.env").get("CLOUDDIVE_SECRETS_FILE"), "clouddive-bots.yml")

        # 5. Accept full https:// URL, then clear via --no-secrets-file without losing other fields
        full_url = "https://cnb.cool/demo-org/other-vault/-/blob/main/fleet-bots.yml"
        m_url = json.loads(
            subprocess.run(
                [sys.executable, str(CLI_PATH), "profile", "mode", "isolated", "--secrets-file", full_url, "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            ).stdout
        )
        self.assertEqual(m_url["secretsFile"], full_url)

        m_clear = json.loads(
            subprocess.run(
                [sys.executable, str(CLI_PATH), "profile", "mode", "isolated", "--no-secrets-file", "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            ).stdout
        )
        self.assertEqual(m_clear["secretsFile"], "")
        self.assertTrue(m_clear["autoCreateRepo"])
        self.assertEqual(m_clear["secretsRepo"], "demo-org/my-vault")
        cleared_root = self.cli.parse_env_file(home_dir / "config.env")
        self.assertNotIn("CLOUDDIVE_SECRETS_FILE", cleared_root)
        self.assertEqual(cleared_root["CLOUDDIVE_AUTO_CREATE_REPO"], "true")
        self.assertEqual(cleared_root["CLOUDDIVE_SECRETS_REPO"], "demo-org/my-vault")
        self.assertEqual(cleared_root["CLOUDDIVE_REPO"], "demo-org/shared-main")

        # 6. Env CLOUDDIVE_SECRETS_FILE=clouddive-bots.yml must NOT break local secrets.env loading,
        # while legacy local .env path override continues to work.
        cfg_env_sf = self.cli.load_config(env={**env, "CLOUDDIVE_SECRETS_FILE": "clouddive-bots.yml"})
        self.assertEqual(cfg_env_sf["CNB_TOKEN"], "tok_cnb_must_never_leak")
        self.assertEqual(cfg_env_sf["_profile_meta"]["cnb_secrets_file"], "clouddive-bots.yml")

        alt_sec = Path(self.tmp.name) / "alt-secrets.env"
        alt_sec.write_text("CNB_TOKEN=tok_from_alt_env\nCLOUDDIVE_API_TOKEN=api_from_alt_env\n", encoding="utf-8")
        cfg_legacy = self.cli.load_config(env={**env, "CLOUDDIVE_SECRETS_FILE": str(alt_sec)})
        self.assertEqual(cfg_legacy["CNB_TOKEN"], "tok_from_alt_env")
        self.assertEqual(cfg_legacy["_profile_meta"]["cnb_secrets_file"], "")

    def test_cnb_shared_secrets_file_init_zero_click_up_and_public_refusal(self):
        home_dir = Path(self.tmp.name) / "clouddive-home-cnb-shared-sf"
        bare_root = Path(self.tmp.name) / "cnb-sf-bare"
        bare_root.mkdir(parents=True, exist_ok=True)

        cnb_state = {
            "repos": {
                "demo-org/clouddive-pubshared": {
                    "path": "demo-org/clouddive-pubshared",
                    "visibility_level": "Public",
                },
            },
            "create_calls": [],
            "start_calls": [],
            "running": {},
            "gateway_auth_headers": [],
        }

        class MockCnbAndGatewayHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def _send(self, code, obj):
                raw = json.dumps(obj).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                path_only = self.path.split("?", 1)[0]
                if path_only == "/health":
                    self._send(200, {"ok": True, "ready": True, "chrome": True, "viewer": True})
                    return
                if path_only == "/status":
                    cnb_state["gateway_auth_headers"].append(self.headers.get("Authorization", ""))
                    self._send(200, {"ok": True, "ready": True, "chrome": True, "viewer": True, "restoreInfo": {"fresh": True}})
                    return
                if path_only == "/workspace/list":
                    qs = urllib.parse.parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "")
                    slug = (qs.get("slug") or [""])[0]
                    ws = cnb_state["running"].get(slug)
                    self._send(200, {"list": [ws] if ws else []})
                    return
                if "/-/workspace/detail/" in path_only:
                    self._send(200, {"webide": "https://webide.mock.cnb.cool/ws"})
                    return
                if "/-/git/contents/" in path_only:
                    # Simulate real CNB API quirk: empty repos return HTTP 200 with {"type": "empty", ...}!
                    self._send(200, {"type": "empty", "size": 0, "path": "", "name": "", "sha": ""})
                    return
                slug = path_only.lstrip("/")
                if slug in cnb_state["repos"]:
                    self._send(200, cnb_state["repos"][slug])
                    return
                self._send(404, {"message": "not found"})

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8") or "{}") if length else {}
                path_only = self.path.split("?", 1)[0]
                if path_only == "/viewer-ticket":
                    cnb_state["gateway_auth_headers"].append(self.headers.get("Authorization", ""))
                    self._send(200, {"ok": True, "viewerPath": "/viewer?ticket=mock-ticket"})
                    return
                if path_only.endswith("/-/repos"):
                    owner = path_only.lstrip("/")[:-len("/-/repos")]
                    rname = body.get("name", "")
                    slug = f"{owner}/{rname}"
                    cnb_state["create_calls"].append(slug)
                    bare_p = bare_root / f"{slug}.git"
                    bare_p.parent.mkdir(parents=True, exist_ok=True)
                    subprocess.run(["git", "init", "--bare", str(bare_p)], check=True, capture_output=True)
                    rec = {"path": slug, "name": rname, "visibility_level": "Private", "clone_url": f"file://{bare_p}"}
                    cnb_state["repos"][slug] = rec
                    self._send(201, rec)
                    return
                if path_only.endswith("/-/workspace/start"):
                    slug = path_only.lstrip("/")[:-len("/-/workspace/start")]
                    sn = f"cnb-sn-{len(cnb_state['start_calls']) + 1}"
                    cnb_state["start_calls"].append({"slug": slug, "branch": body.get("branch"), "sn": sn})
                    cnb_state["running"][slug] = {
                        "slug": slug,
                        "status": "running",
                        "sn": sn,
                        "pipeline_id": "pipe-1",
                        "business_id": f"biz-{len(cnb_state['start_calls'])}",
                        "branch": body.get("branch", "main"),
                        "create_time": "2026-12-16T00:00:00Z",
                    }
                    self._send(200, {"sn": sn, "buildLogUrl": f"https://cnb.cool/{slug}/-/build/logs/{sn}"})
                    return
                self._send(404, {"message": f"unhandled {self.path}"})

        srv, mock_base = self._start_mock_gateway(MockCnbAndGatewayHandler)
        try:
            home_dir.mkdir(parents=True, exist_ok=True)
            root_api_tok = "r" * 64
            (home_dir / "config.env").write_text(
                f"CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=demo-org/shared-main\nCLOUDDIVE_API_ENDPOINT={mock_base}\n",
                encoding="utf-8",
            )
            (home_dir / "secrets.env").write_text(
                f"CNB_TOKEN=tok_cnb_shared_mock\nCLOUDDIVE_API_TOKEN={root_api_tok}\n",
                encoding="utf-8",
            )
            os.chmod(home_dir / "secrets.env", 0o600)
            env = {
                **self._isolated_home_env(home_dir),
                "CLOUDDIVE_CNB_GIT_BASE_URL": f"file://{bare_root}",
            }

            # 1. HARD SECURITY RED LINE: Explicit Public repo MUST be rejected BEFORE writing shared-secrets.env or profile!
            p_pub = subprocess.run(
                [
                    sys.executable, str(CLI_PATH), "profile", "init", "pubshared",
                    "--repo", "demo-org/clouddive-pubshared",
                    "--create-repo", "--secrets-file", "clouddive-bots.yml",
                ],
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(p_pub.returncode, 0)
            self.assertIn("SECURITY REFUSAL", p_pub.stderr)
            self.assertFalse((home_dir / "shared-secrets.env").exists())
            self.assertFalse((home_dir / "profiles" / "pubshared").exists())

            # 2. First-time shared-file init (no shared-secrets.env & root secrets.env lacks CLOUDDIVE_ARCHIVE_KEY):
            # generates fresh pair, saves to shared-secrets.env (0600), returns needsSecretsPaste=True + allow_slugs wildcard
            p_first = subprocess.run(
                [
                    sys.executable, str(CLI_PATH), "profile", "init", "firstbot",
                    "--create-repo", "--secrets-file", "clouddive-bots.yml", "--json",
                ],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            o_first = json.loads(p_first.stdout)
            self.assertTrue(o_first["ok"])
            self.assertEqual(o_first["secretsMode"], "shared-file")
            self.assertTrue(o_first["needsSecretsPaste"])
            self.assertFalse(o_first["secretsSynced"])
            self.assertEqual(o_first["secretsSource"], "generated")
            self.assertEqual(o_first["secretsFileUrl"], "https://cnb.cool/demo-org/secrets/-/blob/main/clouddive-bots.yml")
            self.assertIn('allow_slugs: ["demo-org/clouddive-*"]', o_first["secretsSnippet"])

            shared_sec_path = home_dir / "shared-secrets.env"
            self.assertTrue(shared_sec_path.is_file())
            self.assertEqual(stat.S_IMODE(shared_sec_path.stat().st_mode), 0o600)
            shared_sec = self.cli.parse_env_file(shared_sec_path)
            fleet_api_tok = shared_sec["CLOUDDIVE_API_TOKEN"]
            fleet_arc_key = shared_sec["CLOUDDIVE_ARCHIVE_KEY"]
            self.assertGreaterEqual(len(fleet_api_tok), 64)
            self.assertGreaterEqual(len(fleet_arc_key), 64)
            self.assertNotEqual(fleet_api_tok, root_api_tok)

            first_yml = subprocess.run(
                ["git", "--git-dir", str(bare_root / "demo-org/clouddive-firstbot.git"), "show", "main:.cnb.yml"],
                capture_output=True,
                text=True,
                check=True,
            ).stdout
            self.assertIn("- https://cnb.cool/demo-org/secrets/-/blob/main/clouddive-bots.yml", first_yml)

            # 3. Second bot reuses shared-secrets.env -> needsSecretsPaste=False, secretsSynced=True, ZERO secret leak in output
            p_second = subprocess.run(
                [
                    sys.executable, str(CLI_PATH), "profile", "init", "secondbot",
                    "--create-repo", "--secrets-file", "clouddive-bots.yml", "--json",
                ],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            o_second = json.loads(p_second.stdout)
            self.assertTrue(o_second["ok"])
            self.assertEqual(o_second["secretsMode"], "shared-file")
            self.assertFalse(o_second["needsSecretsPaste"])
            self.assertTrue(o_second["secretsSynced"])
            self.assertEqual(o_second["secretsSource"], "shared-secrets.env")
            self.assertEqual(o_second["secretsSnippet"], "")
            self.assertNotIn(fleet_api_tok, p_second.stdout + p_second.stderr)
            self.assertNotIn(fleet_arc_key, p_second.stdout + p_second.stderr)
            sec2_path = home_dir / "profiles" / "secondbot" / "secrets.env"
            self.assertEqual(stat.S_IMODE(sec2_path.stat().st_mode), 0o600)
            sec2 = self.cli.parse_env_file(sec2_path)
            self.assertEqual(sec2["CLOUDDIVE_API_TOKEN"], fleet_api_tok)
            self.assertEqual(sec2["CLOUDDIVE_ARCHIVE_KEY"], fleet_arc_key)
            self.assertEqual(sec2["CNB_TOKEN"], "tok_cnb_shared_mock")

            # 4. Precedence: --secrets-file flag (full URL) > CLOUDDIVE_SECRETS_FILE env > root config.env
            subprocess.run(
                [
                    sys.executable, str(CLI_PATH), "profile", "mode", "isolated",
                    "--auto-create", "--secrets-repo", "demo-org/secrets",
                    "--secrets-file", "clouddive-bots.yml", "--json",
                ],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            p_env_sf = subprocess.run(
                [sys.executable, str(CLI_PATH), "profile", "init", "envsfbot", "--create-repo", "--json"],
                env={**env, "CLOUDDIVE_SECRETS_FILE": "env-fleet.yml"},
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(
                json.loads(p_env_sf.stdout)["secretsFileUrl"],
                "https://cnb.cool/demo-org/secrets/-/blob/main/env-fleet.yml",
            )
            custom_url = "https://cnb.cool/custom-org/vault/-/blob/main/direct.yml"
            p_flag_url = subprocess.run(
                [
                    sys.executable, str(CLI_PATH), "profile", "init", "urlbot",
                    "--create-repo", "--secrets-file", custom_url, "--json",
                ],
                env={**env, "CLOUDDIVE_SECRETS_FILE": "env-fleet.yml"},
                capture_output=True,
                text=True,
                check=True,
            )
            o_flag_url = json.loads(p_flag_url.stdout)
            self.assertEqual(o_flag_url["secretsFileUrl"], custom_url)
            self.assertTrue(o_flag_url["secretsSynced"])
            self.assertFalse(o_flag_url["needsSecretsPaste"])
            url_yml = subprocess.run(
                ["git", "--git-dir", str(bare_root / "demo-org/clouddive-urlbot.git"), "show", "main:.cnb.yml"],
                capture_output=True,
                text=True,
                check=True,
            ).stdout
            self.assertIn(f"- {custom_url}", url_yml)

            # 5. op_up (CLI + MCP) zero-click auto-provision private repo & immediately boot CNB workspace!
            with mock.patch.object(self.cli, "workspace_base_url", return_value=mock_base):
                cfg_cli = self.cli.load_config(env=env, profile_override="zeroclick")
                up_res = self.cli.op_up(cfg_cli, wait=15, log_stderr=False)
                self.assertTrue(up_res["ok"])
                self.assertEqual(up_res["backend"], "cnb")
                self.assertEqual(up_res["repo"], "demo-org/clouddive-zeroclick")
                self.assertEqual(up_res["botMode"], "isolated")
                self.assertEqual(up_res["profile"], "zeroclick")
                self.assertTrue(up_res["startedNew"])
                self.assertTrue(up_res["autoProvisioned"])
                self.assertTrue(up_res["provisionResult"]["repoCreated"])
                self.assertTrue(up_res["provisionResult"]["bootstrapFileWritten"])
                self.assertTrue(up_res["provisionResult"]["secretsSynced"])
                self.assertFalse(up_res["provisionResult"]["needsSecretsPaste"])
                self.assertEqual(up_res["provisionResult"]["secretsMode"], "shared-file")
                self.assertTrue(up_res["health"]["ready"])
                self.assertEqual(up_res["viewerUrl"], f"{mock_base}/viewer?ticket=mock-ticket")
                self.assertIn(f"Bearer {fleet_api_tok}", cnb_state["gateway_auth_headers"])

                # MCP clouddive_up also seamlessly auto-provisions & boots with zero clicks
                mcp_cfg = self.cli.load_config(env=env, profile_override="mcpzero")
                mcp_resp = self.cli.handle_mcp_request(
                    mcp_cfg,
                    {"jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": {"name": "clouddive_up", "arguments": {"wait": 15}}},
                )
                self.assertFalse(mcp_resp["result"]["isError"])
                mcp_data = json.loads(mcp_resp["result"]["content"][0]["text"])
                self.assertTrue(mcp_data["ok"])
                self.assertTrue(mcp_data["autoProvisioned"])
                self.assertEqual(mcp_data["repo"], "demo-org/clouddive-mcpzero")
                self.assertEqual(mcp_data["profile"], "mcpzero")
                self.assertEqual(mcp_data["provisionResult"]["secretsMode"], "shared-file")
                self.assertTrue(mcp_data["health"]["ready"])

                # op_up with explicit --repo on an existing Public repo still triggers SECURITY REFUSAL without starting workspace
                starts_before = len(cnb_state["start_calls"])
                cfg_pub = self.cli.load_config(
                    env=env, profile_override="pubshared", repo_override="demo-org/clouddive-pubshared"
                )
                with self.assertRaises(self.cli.CloudDiveError) as ctx_err:
                    self.cli.op_up(cfg_pub, wait=15, log_stderr=False)
                self.assertIn("SECURITY REFUSAL", str(ctx_err.exception))
                self.assertEqual(len(cnb_state["start_calls"]), starts_before)

            # 6. Fallback to root secrets.env when shared-secrets.env is absent and root has paired keys,
            # plus explicit --api-token / --archive-key override.
            shared_sec_path.unlink()
            root_paired_api = "a" * 64
            root_paired_arc = "b" * 64
            (home_dir / "secrets.env").write_text(
                f"CNB_TOKEN=tok_cnb_shared_mock\nCLOUDDIVE_API_TOKEN={root_paired_api}\nCLOUDDIVE_ARCHIVE_KEY={root_paired_arc}\n",
                encoding="utf-8",
            )
            os.chmod(home_dir / "secrets.env", 0o600)
            p_root_fb = subprocess.run(
                [sys.executable, str(CLI_PATH), "profile", "init", "rootfb", "--create-repo", "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            o_root_fb = json.loads(p_root_fb.stdout)
            self.assertEqual(o_root_fb["secretsMode"], "shared-file")
            self.assertTrue(o_root_fb["secretsSynced"])
            self.assertFalse(o_root_fb["needsSecretsPaste"])
            self.assertEqual(o_root_fb["secretsSource"], "root-secrets.env")
            self.assertNotIn(root_paired_api, p_root_fb.stdout + p_root_fb.stderr)
            self.assertNotIn(root_paired_arc, p_root_fb.stdout + p_root_fb.stderr)
            fb_sec = self.cli.parse_env_file(home_dir / "profiles" / "rootfb" / "secrets.env")
            self.assertEqual(fb_sec["CLOUDDIVE_API_TOKEN"], root_paired_api)
            self.assertEqual(fb_sec["CLOUDDIVE_ARCHIVE_KEY"], root_paired_arc)

            exp_api = "c" * 64
            exp_arc = "d" * 64
            p_exp = subprocess.run(
                [
                    sys.executable, str(CLI_PATH), "profile", "init", "expbot",
                    "--create-repo", "--api-token", exp_api, "--archive-key", exp_arc, "--json",
                ],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            o_exp = json.loads(p_exp.stdout)
            self.assertTrue(o_exp["secretsSynced"])
            self.assertFalse(o_exp["needsSecretsPaste"])
            self.assertEqual(o_exp["secretsSource"], "args")
            exp_sec = self.cli.parse_env_file(home_dir / "profiles" / "expbot" / "secrets.env")
            self.assertEqual(exp_sec["CLOUDDIVE_API_TOKEN"], exp_api)
            self.assertEqual(exp_sec["CLOUDDIVE_ARCHIVE_KEY"], exp_arc)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_project_namespace_isolation_independent_modes_inheritance_and_zero_click_up(self):
        home_dir = Path(self.tmp.name) / "clouddive-home-projects"
        bare_root = Path(self.tmp.name) / "cnb-proj-bare"
        bare_root.mkdir(parents=True, exist_ok=True)

        cnb_state = {
            "repos": {},
            "create_calls": [],
            "start_calls": [],
            "running": {},
            "gateway_auth_headers": [],
        }

        class MockMultiProjectCnbHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def _send(self, code, obj):
                raw = json.dumps(obj).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                path_only = self.path.split("?", 1)[0]
                if path_only == "/health":
                    self._send(200, {"ok": True, "ready": True, "chrome": True, "viewer": True})
                    return
                if path_only == "/status":
                    cnb_state["gateway_auth_headers"].append(self.headers.get("Authorization", ""))
                    self._send(200, {"ok": True, "ready": True, "chrome": True, "viewer": True, "restoreInfo": {"fresh": True}})
                    return
                if path_only == "/workspace/list":
                    qs = urllib.parse.parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "")
                    slug = (qs.get("slug") or [""])[0]
                    ws = cnb_state["running"].get(slug)
                    self._send(200, {"list": [ws] if ws else []})
                    return
                if "/-/workspace/detail/" in path_only:
                    self._send(200, {"webide": "https://webide.mock.cnb.cool/ws"})
                    return
                if "/-/git/contents/" in path_only:
                    self._send(200, {"type": "empty", "size": 0, "path": "", "name": "", "sha": ""})
                    return
                slug = path_only.lstrip("/")
                if slug in cnb_state["repos"]:
                    self._send(200, cnb_state["repos"][slug])
                    return
                self._send(404, {"message": "not found"})

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8") or "{}") if length else {}
                path_only = self.path.split("?", 1)[0]
                if path_only == "/viewer-ticket":
                    cnb_state["gateway_auth_headers"].append(self.headers.get("Authorization", ""))
                    self._send(200, {"ok": True, "viewerPath": "/viewer?ticket=proj-ticket"})
                    return
                if path_only.endswith("/-/repos"):
                    owner = path_only.lstrip("/")[:-len("/-/repos")]
                    rname = body.get("name", "")
                    slug = f"{owner}/{rname}"
                    cnb_state["create_calls"].append(slug)
                    bare_p = bare_root / f"{slug}.git"
                    bare_p.parent.mkdir(parents=True, exist_ok=True)
                    subprocess.run(["git", "init", "--bare", str(bare_p)], check=True, capture_output=True)
                    rec = {"path": slug, "name": rname, "visibility_level": "Private", "clone_url": f"file://{bare_p}"}
                    cnb_state["repos"][slug] = rec
                    self._send(201, rec)
                    return
                if path_only.endswith("/-/workspace/start"):
                    slug = path_only.lstrip("/")[:-len("/-/workspace/start")]
                    sn = f"proj-sn-{len(cnb_state['start_calls']) + 1}"
                    cnb_state["start_calls"].append({"slug": slug, "branch": body.get("branch"), "sn": sn})
                    cnb_state["running"][slug] = {
                        "slug": slug,
                        "status": "running",
                        "sn": sn,
                        "pipeline_id": "pipe-p",
                        "business_id": f"biz-p-{len(cnb_state['start_calls'])}",
                        "branch": body.get("branch", "main"),
                        "create_time": "2026-12-16T00:00:00Z",
                    }
                    self._send(200, {"sn": sn, "buildLogUrl": f"https://cnb.cool/{slug}/-/build/logs/{sn}"})
                    return
                self._send(404, {"message": f"unhandled {self.path}"})

        srv, mock_base = self._start_mock_gateway(MockMultiProjectCnbHandler)
        try:
            home_dir.mkdir(parents=True, exist_ok=True)
            root_api_tok = "r" * 64
            fleet_api_tok = "f" * 64
            fleet_arc_key = "k" * 64
            (home_dir / "config.env").write_text(
                f"CLOUDDIVE_BACKEND=cnb\n"
                f"CLOUDDIVE_REPO=demo-org/shared-root\n"
                f"CLOUDDIVE_API_ENDPOINT={mock_base}\n"
                f"CLOUDDIVE_BOT_MODE=shared\n"
                f"CLOUDDIVE_AUTO_CREATE_REPO=true\n"
                f"CLOUDDIVE_SECRETS_REPO=demo-org/secrets\n"
                f"CLOUDDIVE_SECRETS_FILE=clouddive-bots.yml\n",
                encoding="utf-8",
            )
            (home_dir / "secrets.env").write_text(
                f"CNB_TOKEN=tok_root_cnb_proj_mock\nCLOUDDIVE_API_TOKEN={root_api_tok}\n",
                encoding="utf-8",
            )
            (home_dir / "shared-secrets.env").write_text(
                f"CLOUDDIVE_API_TOKEN={fleet_api_tok}\nCLOUDDIVE_ARCHIVE_KEY={fleet_arc_key}\n",
                encoding="utf-8",
            )
            os.chmod(home_dir / "secrets.env", 0o600)
            os.chmod(home_dir / "shared-secrets.env", 0o600)

            env = {
                **self._isolated_home_env(home_dir),
                "CLOUDDIVE_CNB_GIT_BASE_URL": f"file://{bare_root}",
            }

            # 1. Validate project slug security & unique repo slug derivation
            for bad_proj in ("../escape", "a/b", "foo..bar", ".hidden", "-dash", "bad\\slash"):
                with self.assertRaises(self.cli.CloudDiveError):
                    self.cli.validate_project_name(bad_proj)
                bad_proc = subprocess.run(
                    [sys.executable, str(CLI_PATH), "--project", bad_proj, "profile", "status"],
                    env=env,
                    capture_output=True,
                    text=True,
                )
                self.assertNotEqual(bad_proc.returncode, 0)

            self.assertEqual(self.cli.derive_repo_slug("demo-org", profile="ops"), "demo-org/clouddive-ops")
            self.assertEqual(
                self.cli.derive_repo_slug("demo-org", project="default", profile="ops"),
                "demo-org/clouddive-ops",
            )
            self.assertEqual(
                self.cli.derive_repo_slug("demo-org", project="orca", profile="ops"),
                "demo-org/clouddive-orca-ops",
            )
            self.assertEqual(
                self.cli.derive_repo_slug("demo-org", project="cindy", profile="ops"),
                "demo-org/clouddive-cindy-ops",
            )
            self.assertEqual(
                self.cli.derive_repo_slug("demo-org", project="codex", profile="default"),
                "demo-org/clouddive-codex",
            )
            self.assertEqual(
                self.cli.derive_repo_slug("demo-org", project="codex", profile=""),
                "demo-org/clouddive-codex",
            )

            # 2. Set independent project modes: orca=shared, cindy=isolated (root stays shared!)
            m_orca = json.loads(
                subprocess.run(
                    [sys.executable, str(CLI_PATH), "--project", "orca", "profile", "mode", "shared", "--json"],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout
            )
            self.assertEqual(m_orca["project"], "orca")
            self.assertEqual(m_orca["botMode"], "shared")
            self.assertEqual(Path(m_orca["configFile"]), home_dir / "projects" / "orca" / "config.env")

            m_cindy = json.loads(
                subprocess.run(
                    [sys.executable, str(CLI_PATH), "--project", "cindy", "profile", "mode", "isolated", "--json"],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout
            )
            self.assertEqual(m_cindy["project"], "cindy")
            self.assertEqual(m_cindy["botMode"], "isolated")
            self.assertTrue(m_cindy["autoCreateRepo"])
            self.assertEqual(m_cindy["secretsFile"], "clouddive-bots.yml")
            self.assertEqual(Path(m_cindy["configFile"]), home_dir / "projects" / "cindy" / "config.env")

            # Modifying cindy MUST NOT affect orca or root
            self.assertEqual(self.cli.parse_env_file(home_dir / "config.env")["CLOUDDIVE_BOT_MODE"], "shared")
            self.assertEqual(
                self.cli.parse_env_file(home_dir / "projects" / "orca" / "config.env")["CLOUDDIVE_BOT_MODE"],
                "shared",
            )
            self.assertEqual(
                self.cli.parse_env_file(home_dir / "projects" / "cindy" / "config.env")["CLOUDDIVE_BOT_MODE"],
                "isolated",
            )

            # 3. orca/ops (shared) inherits root desktop while cindy/ops (isolated) stays isolated under projects/cindy/profiles/ops
            cfg_orca_ops_shared = self.cli.load_config(env=env, project_override="orca", profile_override="ops")
            self.assertEqual(cfg_orca_ops_shared["_profile_meta"]["project"], "orca")
            self.assertEqual(cfg_orca_ops_shared["_profile_meta"]["bot_mode"], "shared")
            self.assertEqual(cfg_orca_ops_shared["_profile_meta"]["profile"], "default")
            self.assertEqual(cfg_orca_ops_shared["_profile_meta"]["identity"], "orca/default")
            self.assertTrue(cfg_orca_ops_shared["_profile_meta"]["inherited_from_root"])
            self.assertEqual(cfg_orca_ops_shared["CLOUDDIVE_REPO"], "demo-org/shared-root")
            self.assertEqual(cfg_orca_ops_shared["CLOUDDIVE_API_TOKEN"], root_api_tok)

            cfg_cindy_ops_env = self.cli.load_config(env={**env, "CLOUDDIVE_PROJECT": "cindy", "CLOUDDIVE_PROFILE": "ops"})
            self.assertEqual(cfg_cindy_ops_env["_profile_meta"]["project"], "cindy")
            self.assertEqual(cfg_cindy_ops_env["_profile_meta"]["bot_mode"], "isolated")
            self.assertEqual(cfg_cindy_ops_env["_profile_meta"]["profile"], "ops")
            self.assertEqual(cfg_cindy_ops_env["_profile_meta"]["identity"], "cindy/ops")
            self.assertEqual(
                cfg_cindy_ops_env["_paths"]["config_dir"],
                home_dir / "projects" / "cindy" / "profiles" / "ops",
            )
            self.assertEqual(cfg_cindy_ops_env["CLOUDDIVE_REPO"], "")
            self.assertFalse(cfg_cindy_ops_env["_profile_meta"]["initialized"])

            # 4. Zero-click auto-provision & boot for cindy/ops -> inherits root CNB_TOKEN & shared-secrets.env, creates demo-org/clouddive-cindy-ops
            with mock.patch.object(self.cli, "workspace_base_url", return_value=mock_base):
                up_cindy = self.cli.op_up(cfg_cindy_ops_env, wait=15, log_stderr=False)
                self.assertTrue(up_cindy["ok"])
                self.assertEqual(up_cindy["project"], "cindy")
                self.assertEqual(up_cindy["profile"], "ops")
                self.assertEqual(up_cindy["identity"], "cindy/ops")
                self.assertEqual(up_cindy["botMode"], "isolated")
                self.assertEqual(up_cindy["repo"], "demo-org/clouddive-cindy-ops")
                self.assertTrue(up_cindy["autoProvisioned"])
                self.assertTrue(up_cindy["provisionResult"]["repoCreated"])
                self.assertTrue(up_cindy["provisionResult"]["bootstrapFileWritten"])
                self.assertTrue(up_cindy["provisionResult"]["secretsSynced"])
                self.assertFalse(up_cindy["provisionResult"]["needsSecretsPaste"])
                self.assertIn(f"Bearer {fleet_api_tok}", cnb_state["gateway_auth_headers"])

                cindy_sec_path = home_dir / "projects" / "cindy" / "profiles" / "ops" / "secrets.env"
                self.assertTrue(cindy_sec_path.is_file())
                self.assertEqual(stat.S_IMODE(cindy_sec_path.stat().st_mode), 0o600)
                cindy_sec = self.cli.parse_env_file(cindy_sec_path)
                self.assertEqual(cindy_sec["CNB_TOKEN"], "tok_root_cnb_proj_mock")
                self.assertEqual(cindy_sec["CLOUDDIVE_API_TOKEN"], fleet_api_tok)
                self.assertEqual(cindy_sec["CLOUDDIVE_ARCHIVE_KEY"], fleet_arc_key)
                self.assertFalse((home_dir / "profiles" / "ops").exists())
                self.assertFalse((home_dir / "projects" / "orca" / "profiles" / "ops").exists())

                # 5. Switch orca to isolated and boot orca/ops -> creates distinct demo-org/clouddive-orca-ops under projects/orca/profiles/ops
                subprocess.run(
                    [sys.executable, str(CLI_PATH), "--project", "orca", "profile", "mode", "isolated", "--json"],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=True,
                )
                cfg_orca_ops_iso = self.cli.load_config(env=env, project_override="orca", profile_override="ops")
                up_orca = self.cli.op_up(cfg_orca_ops_iso, wait=15, log_stderr=False)
                self.assertTrue(up_orca["ok"])
                self.assertEqual(up_orca["project"], "orca")
                self.assertEqual(up_orca["profile"], "ops")
                self.assertEqual(up_orca["identity"], "orca/ops")
                self.assertEqual(up_orca["repo"], "demo-org/clouddive-orca-ops")
                self.assertTrue((home_dir / "projects" / "orca" / "profiles" / "ops" / "config.env").is_file())

                # Switch orca back to shared while cindy stays isolated
                subprocess.run(
                    [sys.executable, str(CLI_PATH), "--project", "orca", "profile", "mode", "shared", "--json"],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=True,
                )
                st_orca = self.cli.op_status(self.cli.load_config(env=env, project_override="orca", profile_override="ops"))
                st_cindy = self.cli.op_status(self.cli.load_config(env=env, project_override="cindy", profile_override="ops"))
                self.assertEqual(st_orca["project"], "orca")
                self.assertEqual(st_orca["botMode"], "shared")
                self.assertEqual(st_orca["profile"], "default")
                self.assertEqual(st_orca["identity"], "orca/default")
                self.assertEqual(st_orca["repo"], "demo-org/shared-root")

                self.assertEqual(st_cindy["project"], "cindy")
                self.assertEqual(st_cindy["botMode"], "isolated")
                self.assertEqual(st_cindy["profile"], "ops")
                self.assertEqual(st_cindy["identity"], "cindy/ops")
                self.assertEqual(st_cindy["repo"], "demo-org/clouddive-cindy-ops")

            # 6. Project-local --no-secrets-file overrides root inheritance only for that project
            m_clear_cindy = json.loads(
                subprocess.run(
                    [sys.executable, str(CLI_PATH), "--project", "cindy", "profile", "mode", "isolated", "--no-secrets-file", "--json"],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout
            )
            self.assertEqual(m_clear_cindy["secretsFile"], "")
            self.assertEqual(
                self.cli.resolve_config_context(env=env, project_override="cindy")["cnb_secrets_file"],
                "",
            )
            self.assertEqual(
                self.cli.resolve_config_context(env=env, project_override="orca")["cnb_secrets_file"],
                "clouddive-bots.yml",
            )
            self.assertEqual(
                self.cli.resolve_config_context(env=env)["cnb_secrets_file"],
                "clouddive-bots.yml",
            )

            # 7. Project-level own config/shared-secrets override root inheritance, while still inheriting root CNB_TOKEN
            codex_dir = home_dir / "projects" / "codex"
            codex_dir.mkdir(parents=True, exist_ok=True)
            (codex_dir / "config.env").write_text(
                "CLOUDDIVE_BOT_MODE=shared\nCLOUDDIVE_REPO=demo-org/clouddive-codex\n",
                encoding="utf-8",
            )
            codex_own_api = "x" * 64
            (codex_dir / "secrets.env").write_text(f"CLOUDDIVE_API_TOKEN={codex_own_api}\n", encoding="utf-8")
            os.chmod(codex_dir / "secrets.env", 0o600)
            cfg_codex_own = self.cli.load_config(env=env, project_override="codex", profile_override="ops")
            self.assertFalse(cfg_codex_own["_profile_meta"]["inherited_from_root"])
            self.assertEqual(cfg_codex_own["CLOUDDIVE_REPO"], "demo-org/clouddive-codex")
            self.assertEqual(cfg_codex_own["CLOUDDIVE_API_TOKEN"], codex_own_api)
            self.assertEqual(cfg_codex_own["CNB_TOKEN"], "tok_root_cnb_proj_mock")

            # Project-level --no-auto-create overrides root CLOUDDIVE_AUTO_CREATE_REPO=true only for that project
            subprocess.run(
                [sys.executable, str(CLI_PATH), "--project", "cindy", "profile", "mode", "isolated", "--no-auto-create", "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            cfg_cindy_ghost = self.cli.load_config(env=env, project_override="cindy", profile_override="ghost")
            self.assertFalse(cfg_cindy_ghost["_profile_meta"]["auto_create_repo"])
            self.assertTrue(self.cli.resolve_config_context(env=env, project_override="orca")["auto_create_repo"])
            with self.assertRaises(self.cli.CloudDiveError) as ctx_ghost:
                self.cli.op_up(cfg_cindy_ghost, wait=5, log_stderr=False)
            self.assertIn("clouddive --project cindy profile init ghost --create-repo", str(ctx_ghost.exception))

            # 8. Deleting ops in orca leaves cindy/ops completely untouched
            del_orca = json.loads(
                subprocess.run(
                    [sys.executable, str(CLI_PATH), "--project", "orca", "profile", "delete", "ops", "--json"],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout
            )
            self.assertTrue(del_orca["deleted"])
            self.assertEqual(del_orca["identity"], "orca/ops")
            self.assertFalse((home_dir / "projects" / "orca" / "profiles" / "ops").exists())
            self.assertTrue((home_dir / "projects" / "cindy" / "profiles" / "ops" / "config.env").is_file())
        finally:
            srv.shutdown()
            srv.server_close()

    def test_project_list_profile_status_all_and_mcp_project_hot_reload(self):
        home_dir = Path(self.tmp.name) / "clouddive-home-proj-list"

        class MockCnbListHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                raw = json.dumps({"list": []}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        srv, mock_api = self._start_mock_gateway(MockCnbListHandler)
        try:
            home_dir.mkdir(parents=True, exist_ok=True)
            secret_vals = (
                "tok_root_cnb_never_leak",
                "api_root_never_leak_0001",
                "api_cindy_ops_never_leak_0002",
                "api_orca_ops_never_leak_0003",
            )
            (home_dir / "config.env").write_text(
                f"CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=demo-org/shared-root\nCLOUDDIVE_API_ENDPOINT={mock_api}\nCLOUDDIVE_BOT_MODE=shared\n",
                encoding="utf-8",
            )
            (home_dir / "secrets.env").write_text(
                f"CNB_TOKEN={secret_vals[0]}\nCLOUDDIVE_API_TOKEN={secret_vals[1]}\n",
                encoding="utf-8",
            )
            cindy_ops_dir = home_dir / "projects" / "cindy" / "profiles" / "ops"
            cindy_ops_dir.mkdir(parents=True, exist_ok=True)
            (home_dir / "projects" / "cindy" / "config.env").write_text("CLOUDDIVE_BOT_MODE=isolated\n", encoding="utf-8")
            (cindy_ops_dir / "config.env").write_text(
                f"CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=demo-org/clouddive-cindy-ops\nCLOUDDIVE_API_ENDPOINT={mock_api}\n",
                encoding="utf-8",
            )
            (cindy_ops_dir / "secrets.env").write_text(
                f"CNB_TOKEN={secret_vals[0]}\nCLOUDDIVE_API_TOKEN={secret_vals[2]}\n",
                encoding="utf-8",
            )
            orca_ops_dir = home_dir / "projects" / "orca" / "profiles" / "ops"
            orca_ops_dir.mkdir(parents=True, exist_ok=True)
            (home_dir / "projects" / "orca" / "config.env").write_text("CLOUDDIVE_BOT_MODE=shared\n", encoding="utf-8")
            (orca_ops_dir / "config.env").write_text(
                f"CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=demo-org/clouddive-orca-ops\nCLOUDDIVE_API_ENDPOINT={mock_api}\n",
                encoding="utf-8",
            )
            (orca_ops_dir / "secrets.env").write_text(
                f"CNB_TOKEN={secret_vals[0]}\nCLOUDDIVE_API_TOKEN={secret_vals[3]}\n",
                encoding="utf-8",
            )
            env = self._isolated_home_env(home_dir)

            # 1. `clouddive project list --json` and `clouddive profile status --all --json` + text output (0 secret leaks)
            for cmd in (
                ["project", "list", "--json"],
                ["project", "list"],
                ["profile", "status", "--all", "--json"],
                ["profile", "status", "--all"],
            ):
                proc = subprocess.run(
                    [sys.executable, str(CLI_PATH), *cmd],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=True,
                )
                combined = proc.stdout + proc.stderr
                for sec in secret_vals:
                    self.assertNotIn(sec, combined)
                if "--json" in cmd:
                    data = json.loads(proc.stdout)
                    self.assertTrue(data["ok"])
                    by_name = {p["name"]: p for p in data["projects"]}
                    self.assertEqual(set(by_name.keys()), {"default", "cindy", "orca"})
                    self.assertEqual(by_name["default"]["botMode"], "shared")
                    self.assertEqual(by_name["orca"]["botMode"], "shared")
                    self.assertEqual(by_name["cindy"]["botMode"], "isolated")
                    self.assertEqual([p["identity"] for p in by_name["cindy"]["profiles"]], ["cindy/default", "cindy/ops"])
                    self.assertEqual([p["identity"] for p in by_name["orca"]["profiles"]], ["orca/default", "orca/ops"])
                else:
                    self.assertIn("[cindy]", proc.stdout)
                    self.assertIn("[orca]", proc.stdout)
                    self.assertIn("cindy/ops", proc.stdout)

            # 2. `clouddive mcp --project cindy --profile ops` via CLI stdio + hot-reload mode switch
            reqs = "\n".join(
                json.dumps(r)
                for r in (
                    {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2024-11-05"}},
                    {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "clouddive_status", "arguments": {}}},
                )
            ) + "\n"
            p_mcp = subprocess.run(
                [sys.executable, str(CLI_PATH), "mcp", "--project", "cindy", "--profile", "ops"],
                input=reqs,
                env=env,
                capture_output=True,
                text=True,
                timeout=15,
                check=True,
            )
            r2 = json.loads(p_mcp.stdout.splitlines()[1])
            self.assertFalse(r2["result"]["isError"])
            d2 = json.loads(r2["result"]["content"][0]["text"])
            self.assertEqual(d2["project"], "cindy")
            self.assertEqual(d2["profile"], "ops")
            self.assertEqual(d2["identity"], "cindy/ops")
            self.assertEqual(d2["botMode"], "isolated")
            self.assertEqual(d2["repo"], "demo-org/clouddive-cindy-ops")

            # Live hot-reload inside a running MCP session when project mode toggles shared <-> isolated
            mcp_cfg = self.cli.load_config(env=env, project_override="cindy", profile_override="ops")
            call_req = {"jsonrpc": "2.0", "id": 11, "method": "tools/call", "params": {"name": "clouddive_status", "arguments": {}}}

            r_iso = self.cli.handle_mcp_request(mcp_cfg, call_req)
            d_iso = json.loads(r_iso["result"]["content"][0]["text"])
            self.assertEqual(d_iso["identity"], "cindy/ops")
            self.assertEqual(d_iso["repo"], "demo-org/clouddive-cindy-ops")

            self.cli.op_profile_mode(mcp_cfg, "shared")
            r_sh = self.cli.handle_mcp_request(mcp_cfg, call_req)
            d_sh = json.loads(r_sh["result"]["content"][0]["text"])
            self.assertEqual(d_sh["project"], "cindy")
            self.assertEqual(d_sh["botMode"], "shared")
            self.assertEqual(d_sh["profile"], "default")
            self.assertEqual(d_sh["identity"], "cindy/default")
            self.assertEqual(d_sh["repo"], "demo-org/shared-root")

            self.cli.op_profile_mode(mcp_cfg, "isolated")
            r_back = self.cli.handle_mcp_request(mcp_cfg, call_req)
            d_back = json.loads(r_back["result"]["content"][0]["text"])
            self.assertEqual(d_back["identity"], "cindy/ops")
            self.assertEqual(d_back["repo"], "demo-org/clouddive-cindy-ops")
        finally:
            srv.shutdown()
            srv.server_close()

    def test_live_find_free_local_port_and_unique_default_screenshots(self):
        # 1. find_free_local_port auto-skips occupied ports when explicit=False, raises on conflict when explicit=True
        occupiers = []
        try:
            # Find a contiguous 3-port window by binding ephemeral base sockets
            base_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            base_sock.bind(("127.0.0.1", 0))
            base_sock.listen(1)
            base_port = base_sock.getsockname()[1]
            occupiers.append(base_sock)

            # Explicit occupied port MUST raise CloudDiveError
            with self.assertRaises(self.cli.CloudDiveError) as ctx_busy:
                self.cli.find_free_local_port(base_port, explicit=True)
            self.assertIn(str(base_port), str(ctx_busy.exception))

            # Non-explicit occupied port auto-selects the next free port
            picked = self.cli.find_free_local_port(base_port, explicit=False, max_port=min(65535, base_port + 20))
            self.assertGreater(picked, base_port)
            self.assertLessEqual(picked, base_port + 20)

            # Range exhausted raises CloudDiveError
            with self.assertRaises(self.cli.CloudDiveError):
                self.cli.find_free_local_port(base_port, explicit=False, max_port=base_port)

            # Specifically verify default live port 18867 fallback behavior
            s_18867 = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            try:
                s_18867.bind(("127.0.0.1", 18867))
                s_18867.listen(1)
                occupiers.append(s_18867)
            except OSError:
                s_18867.close()
            fallback_18867 = self.cli.find_free_local_port(18867, explicit=False)
            self.assertGreaterEqual(fallback_18867, 18868)
            self.assertLessEqual(fallback_18867, 18920)
            with self.assertRaises(self.cli.CloudDiveError):
                self.cli.find_free_local_port(18867, explicit=True)

            # Verify cmd_live auto-fallback when --port is omitted and explicit conflict error when --port is given
            live_cfg = self.cli.load_config(env={
                "CLOUDDIVE_CONFIG_DIR": str(self.cfg_dir),
                "CLOUDDIVE_DISABLE_GIT_CREDENTIAL": "1",
                "CLOUDDIVE_REPO": "demo-org/demo-desk",
                "CNB_TOKEN": "tok-cnb",
                "CLOUDDIVE_API_TOKEN": "tok-api-live",
            })
            parser = self.cli.build_parser()
            args_default = parser.parse_args(["live", "--no-browser"])
            self.assertIsNone(args_default.port)

            spawned_envs = []

            class DummyProc:
                def wait(self, timeout=None):
                    return 0

            def fake_popen(cmd, env=None, **kw):
                spawned_envs.append(dict(env or {}))
                return DummyProc()

            stderr_buf = io.StringIO()
            with (
                mock.patch.object(self.cli, "resolve_active", return_value={"base_url": "http://127.0.0.1:1"}),
                mock.patch.object(self.cli, "op_viewer", return_value={"viewerUrl": "http://127.0.0.1:1/viewer?embed=1"}),
                mock.patch.object(self.cli.shutil, "which", return_value="/usr/bin/node"),
                mock.patch.object(self.cli.subprocess, "Popen", side_effect=fake_popen),
                mock.patch.object(self.cli.time, "sleep", return_value=None),
                mock.patch.dict(os.environ, {}, clear=False),
                mock.patch.object(self.cli.sys, "stderr", stderr_buf),
            ):
                os.environ.pop("CLOUDDIVE_LIVE_PORT", None)
                self.cli.cmd_live(live_cfg, args_default)
            self.assertEqual(len(spawned_envs), 1)
            chosen_port = int(spawned_envs[0]["CLOUDDIVE_LIVE_PORT"])
            self.assertGreaterEqual(chosen_port, 18868)
            self.assertIn(str(chosen_port), stderr_buf.getvalue())

            args_explicit_busy = parser.parse_args(["live", "--port", "18867", "--no-browser"])
            with (
                mock.patch.object(self.cli, "resolve_active", return_value={"base_url": "http://127.0.0.1:1"}),
                mock.patch.object(self.cli, "op_viewer", return_value={"viewerUrl": "http://127.0.0.1:1/viewer?embed=1"}),
                mock.patch.object(self.cli.shutil, "which", return_value="/usr/bin/node"),
                mock.patch.object(self.cli.subprocess, "Popen", side_effect=fake_popen) as m_popen,
            ):
                with self.assertRaises(self.cli.CloudDiveError) as ctx_live_err:
                    self.cli.cmd_live(live_cfg, args_explicit_busy)
                self.assertIn("18867", str(ctx_live_err.exception))
                m_popen.assert_not_called()
        finally:
            for s in occupiers:
                try:
                    s.close()
                except OSError:
                    pass

        # 2. Unique default screenshot paths prevent cross-bot overwrites when --out is omitted
        shot_tmp = Path(self.tmp.name) / "shot-tmp"
        shot_tmp.mkdir(parents=True, exist_ok=True)
        shot_counter = {"n": 0}

        class MockShotGateway(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                _ = self.rfile.read(length)
                shot_counter["n"] += 1
                kind = "browser" if self.path == "/browser" else "desktop"
                remote_path = f"/run/clouddive/shot-{kind}-{shot_counter['n']}.jpg"
                raw = json.dumps({"exitCode": 0, "result": {"ok": True, "action": "screenshot", "screenshot": remote_path}}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                if self.path.startswith("/file?"):
                    qs = urllib.parse.parse_qs(self.path.split("?", 1)[1])
                    rpath = (qs.get("path") or [""])[0]
                    payload = f"JPEG:{rpath}".encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/octet-stream")
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                    return
                self.send_response(404)
                self.end_headers()

        srv, base = self._start_mock_gateway(MockShotGateway)
        try:
            home_shot = Path(self.tmp.name) / "clouddive-home-shot"
            home_shot.mkdir(parents=True, exist_ok=True)
            (home_shot / "config.env").write_text(
                "CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=demo-org/shared-shot\nCLOUDDIVE_BOT_MODE=shared\n",
                encoding="utf-8",
            )
            (home_shot / "secrets.env").write_text("CNB_TOKEN=tok\nCLOUDDIVE_API_TOKEN=api-shot\n", encoding="utf-8")
            shot_env = {**self._isolated_home_env(home_shot), "TMPDIR": str(shot_tmp)}

            cfg_cindy = self.cli.load_config(env=shot_env, project_override="cindy", profile_override="ops")
            cfg_orca = self.cli.load_config(env=shot_env, project_override="orca", profile_override="ops")

            with mock.patch.object(self.cli, "resolve_active", return_value={"base_url": base, "sn": "sn-shot"}):
                b1 = self.cli.op_browser(cfg_cindy, {"action": "screenshot"})
                b2 = self.cli.op_browser(cfg_cindy, {"action": "screenshot"})
                b3 = self.cli.op_browser(cfg_orca, {"action": "screenshot"})
                d1 = self.cli.op_desktop(cfg_cindy, {"action": "screenshot", "grid": True})
                explicit_out = shot_tmp / "custom-explicit.jpg"
                d2 = self.cli.op_desktop(cfg_orca, {"action": "screenshot"}, out_path=str(explicit_out))

            p_b1 = Path(b1["result"]["localScreenshot"])
            p_b2 = Path(b2["result"]["localScreenshot"])
            p_b3 = Path(b3["result"]["localScreenshot"])
            p_d1 = Path(d1["result"]["localScreenshot"])
            p_d2 = Path(d2["result"]["localScreenshot"])

            self.assertEqual(len({p_b1, p_b2, p_b3, p_d1, p_d2}), 5)
            self.assertIn("clouddive-cindy-ops-browser-", p_b1.name)
            self.assertIn("clouddive-orca-ops-browser-", p_b3.name)
            self.assertIn("clouddive-cindy-ops-desktop-", p_d1.name)
            self.assertEqual(p_d2, explicit_out)
            for p in (p_b1, p_b2, p_b3, p_d1):
                self.assertTrue(p.is_file())
                self.assertEqual(stat.S_IMODE(p.stat().st_mode), 0o600)
            self.assertEqual(p_b1.read_bytes(), b"JPEG:/run/clouddive/shot-browser-1.jpg")
            self.assertEqual(p_b2.read_bytes(), b"JPEG:/run/clouddive/shot-browser-2.jpg")
            self.assertEqual(p_b3.read_bytes(), b"JPEG:/run/clouddive/shot-browser-3.jpg")
            self.assertEqual(p_d1.read_bytes(), b"JPEG:/run/clouddive/shot-desktop-4.jpg")
            self.assertEqual(p_d2.read_bytes(), b"JPEG:/run/clouddive/shot-desktop-5.jpg")
        finally:
            srv.shutdown()
            srv.server_close()

    def test_unconfigured_up_status_and_missing_cnb_token_guidance(self):
        home_dir = Path(self.tmp.name) / "clouddive-home-unconfigured"
        env = self._isolated_home_env(home_dir)

        # 1. Unconfigured `up` and `status` must show dual-backend options & direct token creation links
        for subcmd in ("up", "status"):
            proc = subprocess.run(
                [sys.executable, str(CLI_PATH), subcmd],
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(proc.returncode, 0)
            err = proc.stderr
            self.assertIn("CLOUDDIVE_REPO", err)
            self.assertIn("clouddive init --backend cnb --repo <org>/<private-repo> --generate-keys", err)
            self.assertIn("https://cnb.cool/profile/token", err)
            self.assertIn("gh auth login -s codespace,repo", err)
            self.assertIn("gh auth refresh -s codespace", err)
            self.assertIn("clouddive init --backend github --repo <user>/<private-repo> --generate-keys", err)
            self.assertIn("https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive", err)

        # 2. Configured CNB repo but missing CNB_TOKEN -> must include CNB token URL + minimum scopes + group-resource:rw
        home_dir.mkdir(parents=True, exist_ok=True)
        (home_dir / "config.env").write_text(
            "CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=demo-org/my-desk\n",
            encoding="utf-8",
        )
        (home_dir / "secrets.env").write_text(
            "CLOUDDIVE_API_TOKEN=api_only_tok_0000\n",
            encoding="utf-8",
        )
        os.chmod(home_dir / "secrets.env", 0o600)

        p_missing_cnb = subprocess.run(
            [sys.executable, str(CLI_PATH), "status"],
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(p_missing_cnb.returncode, 0)
        err_cnb = p_missing_cnb.stderr
        self.assertIn("CNB_TOKEN", err_cnb)
        self.assertIn("https://cnb.cool/profile/token", err_cnb)
        for scope in (
            "repo-basic-info:r",
            "repo-code:rw",
            "repo-release:rw",
            "repo-cnb-trigger:rw",
            "repo-cnb-detail:r",
            "repo-cnb-history:r",
            "account-engage:rw",
            "group-resource:rw",
        ):
            self.assertIn(scope, err_cnb)
        self.assertNotIn("repo-contents:rw", err_cnb)

    def test_interactive_init_wizard_cnb_and_github_with_mock_verify(self):
        cnb_calls = []

        class MockCnbUserHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                auth = self.headers.get("Authorization", "")
                cnb_calls.append((self.path, auth))
                if self.path == "/user":
                    if auth == "Bearer cnb_valid_tok_secret_999":
                        raw = json.dumps({"username": "demo-user", "nickname": "Demo User"}).encode("utf-8")
                        self.send_response(200)
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", str(len(raw)))
                        self.end_headers()
                        self.wfile.write(raw)
                        return
                    raw = json.dumps({"errmsg": "invalid personal access token"}).encode("utf-8")
                    self.send_response(401)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return
                self.send_response(404)
                self.end_headers()

        srv, mock_cnb_base = self._start_mock_gateway(MockCnbUserHandler)
        try:
            # 1. Interactive init selecting `1` (CNB), pasting invalid token then retrying with valid token
            home_cnb = Path(self.tmp.name) / "clouddive-home-init-cnb"
            env_cnb = self._isolated_home_env(home_cnb, CLOUDDIVE_API_ENDPOINT=mock_cnb_base)
            stdin_cnb = "1\ndemo-org/my-cnb-desk\ncnb_bad_tok_secret_111\ncnb_valid_tok_secret_999\n\n\n"
            proc_cnb = subprocess.run(
                [sys.executable, str(CLI_PATH), "init"],
                input=stdin_cnb,
                env=env_cnb,
                capture_output=True,
                text=True,
                check=True,
            )
            combined_cnb = proc_cnb.stdout + proc_cnb.stderr
            self.assertIn("Select backend [1=cnb (China free, default) / 2=github (Codespaces free 60h/mo) / 3=docker (Self-hosted)] [cnb]:", combined_cnb)
            self.assertIn("https://cnb.cool/profile/token", combined_cnb)
            self.assertIn("repo-code:rw", combined_cnb)
            self.assertIn("group-resource:rw", combined_cnb)
            self.assertIn("WARNING", combined_cnb)
            self.assertIn("demo-user", combined_cnb)
            self.assertIn("clouddive profile mode isolated --auto-create", combined_cnb)
            self.assertIn("clouddive doctor", combined_cnb)
            # Zero secret leakage for both rejected and accepted CNB tokens
            self.assertNotIn("cnb_bad_tok_secret_111", combined_cnb)
            self.assertNotIn("cnb_valid_tok_secret_999", combined_cnb)

            loaded_cnb = self.cli.load_config(env=env_cnb)
            self.assertEqual(loaded_cnb["CLOUDDIVE_BACKEND"], "cnb")
            self.assertEqual(loaded_cnb["CLOUDDIVE_REPO"], "demo-org/my-cnb-desk")
            self.assertEqual(loaded_cnb["CNB_TOKEN"], "cnb_valid_tok_secret_999")
            self.assertGreaterEqual(len(loaded_cnb["CLOUDDIVE_API_TOKEN"]), 64)
            self.assertEqual(stat.S_IMODE((home_cnb / "secrets.env").stat().st_mode), 0o600)

            # 2. Interactive init selecting `cnb` with --skip-verify makes zero HTTP calls
            calls_before = len(cnb_calls)
            home_skip = Path(self.tmp.name) / "clouddive-home-init-skip"
            env_skip = self._isolated_home_env(home_skip, CLOUDDIVE_API_ENDPOINT=mock_cnb_base)
            proc_skip = subprocess.run(
                [sys.executable, str(CLI_PATH), "init", "--skip-verify"],
                input="cnb\ndemo-org/my-skip-desk\ncnb_skip_tok_secret_222\n\n\n",
                env=env_skip,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(len(cnb_calls), calls_before)
            self.assertNotIn("cnb_skip_tok_secret_222", proc_skip.stdout + proc_skip.stderr)
            loaded_skip = self.cli.load_config(env=env_skip)
            self.assertEqual(loaded_skip["CLOUDDIVE_BACKEND"], "cnb")
            self.assertEqual(loaded_skip["CLOUDDIVE_REPO"], "demo-org/my-skip-desk")
            self.assertEqual(loaded_skip["CNB_TOKEN"], "cnb_skip_tok_secret_222")
        finally:
            srv.shutdown()
            srv.server_close()

    def test_doctor_unconfigured_cnb_valid_invalid_permissions_and_zero_leak(self):
        cnb_mode = {"valid_token": "cnb_doctor_valid_secret_777"}

        class MockCnbDoctorHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                if self.path == "/user":
                    if self.headers.get("Authorization") == f"Bearer {cnb_mode['valid_token']}":
                        raw = json.dumps({"username": "doctor-alice"}).encode("utf-8")
                        self.send_response(200)
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", str(len(raw)))
                        self.end_headers()
                        self.wfile.write(raw)
                        return
                    raw = json.dumps({"errmsg": "token expired or invalid"}).encode("utf-8")
                    self.send_response(401)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return
                self.send_response(404)
                self.end_headers()

        srv, mock_cnb_base = self._start_mock_gateway(MockCnbDoctorHandler)
        try:
            # 1. Unconfigured doctor --json
            home_empty = Path(self.tmp.name) / "clouddive-home-doc-empty"
            env_empty = self._isolated_home_env(home_empty)
            p_empty = subprocess.run(
                [sys.executable, str(CLI_PATH), "doctor", "--json"],
                env=env_empty,
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(p_empty.returncode, 0)
            d_empty = json.loads(p_empty.stdout)
            self.assertFalse(d_empty["ok"])
            self.assertFalse(d_empty["initialized"])
            cfg_chk = next(c for c in d_empty["checks"] if c["id"] == "config")
            self.assertEqual(cfg_chk["status"], "fail")
            self.assertIn("https://cnb.cool/profile/token", cfg_chk["fix"])
            self.assertIn("https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive", cfg_chk["fix"])
            self.assertIn("python3", d_empty["dependencies"])
            self.assertTrue(d_empty["dependencies"]["python3"]["present"])

            # 2. Valid CNB token + 0600 secrets.env -> ok=True, zero secret leak
            home_ok = Path(self.tmp.name) / "clouddive-home-doc-cnb-ok"
            home_ok.mkdir(parents=True, exist_ok=True)
            api_secret = "api_doctor_secret_value_88888888"
            arc_secret = "arc_doctor_secret_value_99999999"
            (home_ok / "config.env").write_text(
                f"CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=demo-org/doc-desk\nCLOUDDIVE_API_ENDPOINT={mock_cnb_base}\n",
                encoding="utf-8",
            )
            (home_ok / "secrets.env").write_text(
                f"CNB_TOKEN={cnb_mode['valid_token']}\nCLOUDDIVE_API_TOKEN={api_secret}\nCLOUDDIVE_ARCHIVE_KEY={arc_secret}\n",
                encoding="utf-8",
            )
            os.chmod(home_ok / "secrets.env", 0o600)
            env_ok = self._isolated_home_env(home_ok)

            p_ok = subprocess.run(
                [sys.executable, str(CLI_PATH), "doctor", "--json"],
                env=env_ok,
                capture_output=True,
                text=True,
                check=True,
            )
            d_ok = json.loads(p_ok.stdout)
            self.assertTrue(d_ok["ok"])
            self.assertTrue(d_ok["initialized"])
            self.assertEqual(d_ok["backend"], "cnb")
            tok_chk = next(c for c in d_ok["checks"] if c["id"] == "platform_token")
            self.assertEqual(tok_chk["status"], "pass")
            self.assertTrue(tok_chk["verified"])
            self.assertEqual(tok_chk["user"], "doctor-alice")
            perm_chk = next(c for c in d_ok["checks"] if c["id"] == "secrets_permissions")
            self.assertEqual(perm_chk["status"], "pass")
            self.assertTrue(perm_chk["is0600"])
            for secret in (cnb_mode["valid_token"], api_secret, arc_secret):
                self.assertNotIn(secret, p_ok.stdout)
                self.assertNotIn(secret, p_ok.stderr)

            # 3. Loose permissions (0644) -> secrets_permissions warns with `chmod 600`
            os.chmod(home_ok / "secrets.env", 0o644)
            p_perm = subprocess.run(
                [sys.executable, str(CLI_PATH), "doctor", "--json"],
                env=env_ok,
                capture_output=True,
                text=True,
                check=True,
            )
            d_perm = json.loads(p_perm.stdout)
            perm_warn = next(c for c in d_perm["checks"] if c["id"] == "secrets_permissions")
            self.assertEqual(perm_warn["status"], "warn")
            self.assertFalse(perm_warn["is0600"])
            self.assertIn("chmod 600", perm_warn["fix"])
            os.chmod(home_ok / "secrets.env", 0o600)

            # 4. Invalid CNB token -> ok=False, suggests CNB token creation URL + scopes, zero leak
            bad_cnb_tok = "cnb_doctor_bad_secret_55555"
            (home_ok / "secrets.env").write_text(
                f"CNB_TOKEN={bad_cnb_tok}\nCLOUDDIVE_API_TOKEN={api_secret}\n",
                encoding="utf-8",
            )
            os.chmod(home_ok / "secrets.env", 0o600)
            for extra_args in (["--json"], []):
                p_bad = subprocess.run(
                    [sys.executable, str(CLI_PATH), "doctor", *extra_args],
                    env=env_ok,
                    capture_output=True,
                    text=True,
                )
                self.assertNotEqual(p_bad.returncode, 0)
                combined_bad = p_bad.stdout + p_bad.stderr
                self.assertNotIn(bad_cnb_tok, combined_bad)
                self.assertNotIn(api_secret, combined_bad)
                self.assertIn("https://cnb.cool/profile/token", combined_bad)
                if "--json" in extra_args:
                    d_bad = json.loads(p_bad.stdout)
                    self.assertFalse(d_bad["ok"])
                    bad_chk = next(c for c in d_bad["checks"] if c["id"] == "platform_token")
                    self.assertEqual(bad_chk["status"], "fail")
                    self.assertEqual(bad_chk["httpStatus"], 401)

            # 5. --project / --profile / --mode isolated uninitialized check on doctor
            p_iso = subprocess.run(
                [sys.executable, str(CLI_PATH), "doctor", "--project", "app-alpha", "--profile", "bot-one", "--mode", "isolated", "--json"],
                env=env_ok,
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(p_iso.returncode, 0)
            d_iso = json.loads(p_iso.stdout)
            self.assertFalse(d_iso["ok"])
            self.assertEqual(d_iso["project"], "app-alpha")
            self.assertEqual(d_iso["profile"], "bot-one")
            self.assertEqual(d_iso["identity"], "app-alpha/bot-one")
            self.assertEqual(d_iso["botMode"], "isolated")
            iso_cfg_chk = next(c for c in d_iso["checks"] if c["id"] == "config")
            self.assertEqual(iso_cfg_chk["status"], "fail")
            self.assertIn("--project app-alpha profile init bot-one --create-repo", iso_cfg_chk["fix"])
        finally:
            srv.shutdown()
            srv.server_close()

    def test_live_setup_non_interactive_lossless_cnb_placeholders_and_stdin(self):
        home_dir = Path(self.tmp.name) / "clouddive-home-live-setup"
        home_dir.mkdir(parents=True, exist_ok=True)
        orig_cnb_tok = "cnb_orig_keep_secret_1111"
        orig_api_tok = "api_orig_keep_secret_2222"
        orig_arc_key = "arc_orig_keep_secret_3333"
        (home_dir / "config.env").write_text(
            "# User custom comment\n"
            "CLOUDDIVE_BACKEND=cnb\n"
            "CLOUDDIVE_REPO=demo-org/desk-voice\n"
            "CLOUDDIVE_BOT_MODE=isolated\n"
            "CLOUDDIVE_SECRETS_REPO=demo-org/secrets\n"
            "CLOUDDIVE_SECRETS_FILE=clouddive-bots.yml\n"
            "CUSTOM_KEEP=yes\n",
            encoding="utf-8",
        )
        (home_dir / "secrets.env").write_text(
            f"CNB_TOKEN={orig_cnb_tok}\n"
            f"CLOUDDIVE_API_TOKEN={orig_api_tok}\n"
            f"CLOUDDIVE_ARCHIVE_KEY={orig_arc_key}\n",
            encoding="utf-8",
        )
        os.chmod(home_dir / "secrets.env", 0o644)  # verify live setup tightens to 0600

        env = self._isolated_home_env(home_dir)
        qwen_secret = "sk-qwen-live-super-secret-98765"

        # 1. --api-key-stdin with qwen + shared wildcard CNB secrets file
        p1 = subprocess.run(
            [
                sys.executable, str(CLI_PATH), "live", "setup",
                "--provider", "qwen",
                "--voice", "Serena",
                "--model", "qwen3.8-omni-flash-realtime-custom",
                "--target", "both",
                "--api-key-stdin",
                "--json",
            ],
            input=qwen_secret + "\n",
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        combined1 = p1.stdout + p1.stderr
        for sec in (qwen_secret, orig_cnb_tok, orig_api_tok, orig_arc_key):
            self.assertNotIn(sec, combined1)

        out1 = json.loads(p1.stdout)
        self.assertTrue(out1["ok"])
        self.assertEqual(out1["provider"], "qwen")
        self.assertEqual(out1["voice"], "Serena")
        self.assertEqual(out1["model"], "qwen3.8-omni-flash-realtime-custom")
        self.assertEqual(out1["secretEnv"], "DASHSCOPE_API_KEY")
        self.assertTrue(out1["localConfigUpdated"])
        self.assertTrue(out1["localKeySaved"])
        self.assertTrue(out1["localKeyConfigured"])
        self.assertEqual(out1["cloudGuidance"]["backend"], "cnb")
        self.assertEqual(out1["cloudGuidance"]["secretsMode"], "shared-file")
        self.assertEqual(
            out1["cloudGuidance"]["secretsFileUrl"],
            "https://cnb.cool/demo-org/secrets/-/blob/main/clouddive-bots.yml",
        )
        yaml1 = out1["cloudGuidance"]["yamlSnippet"]
        self.assertIn('DASHSCOPE_API_KEY: "<YOUR_DASHSCOPE_API_KEY>"', yaml1)
        self.assertIn('CLOUDDIVE_LIVE_PROVIDER: "qwen"', yaml1)
        self.assertIn('CLOUDDIVE_LIVE_VOICE: "Serena"', yaml1)
        self.assertIn('CLOUDDIVE_LIVE_QWEN_MODEL: "qwen3.8-omni-flash-realtime-custom"', yaml1)
        self.assertNotIn(qwen_secret, yaml1)

        # Verify lossless config.env + 0600 secrets.env preserving all original values
        cfg_raw = (home_dir / "config.env").read_text("utf-8")
        self.assertIn("# User custom comment", cfg_raw)
        self.assertIn("CUSTOM_KEEP=yes", cfg_raw)
        self.assertIn("CLOUDDIVE_REPO=demo-org/desk-voice", cfg_raw)
        self.assertIn("CLOUDDIVE_LIVE_PROVIDER=qwen", cfg_raw)
        self.assertIn("CLOUDDIVE_LIVE_VOICE=Serena", cfg_raw)
        self.assertIn("CLOUDDIVE_LIVE_QWEN_MODEL=qwen3.8-omni-flash-realtime-custom", cfg_raw)

        sec_path = home_dir / "secrets.env"
        self.assertEqual(stat.S_IMODE(sec_path.stat().st_mode), 0o600)
        sec_vals = self.cli.parse_env_file(sec_path)
        self.assertEqual(sec_vals["CNB_TOKEN"], orig_cnb_tok)
        self.assertEqual(sec_vals["CLOUDDIVE_API_TOKEN"], orig_api_tok)
        self.assertEqual(sec_vals["CLOUDDIVE_ARCHIVE_KEY"], orig_arc_key)
        self.assertEqual(sec_vals["DASHSCOPE_API_KEY"], qwen_secret)

        # 2. Custom provider + switch back to default glm clears stale CLOUDDIVE_LIVE_MODEL
        custom_secret = "sk-custom-rt-secret-4444"
        p_custom = subprocess.run(
            [
                sys.executable, str(CLI_PATH), "live", "setup",
                "--provider", "custom",
                "--ws-url", "wss://rt.example.test/v1/realtime",
                "--model", "my-rt-v1",
                "--voice", "alloy",
                "--api-key", custom_secret,
                "--target", "both",
                "--non-interactive",
                "--json",
            ],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertNotIn(custom_secret, p_custom.stdout + p_custom.stderr)
        out_custom = json.loads(p_custom.stdout)
        self.assertIn('CLOUDDIVE_LIVE_API_KEY: "<YOUR_CLOUDDIVE_LIVE_API_KEY>"', out_custom["cloudGuidance"]["yamlSnippet"])
        self.assertIn('CLOUDDIVE_LIVE_WS_URL: "wss://rt.example.test/v1/realtime"', out_custom["cloudGuidance"]["yamlSnippet"])
        self.assertEqual(self.cli.parse_env_file(home_dir / "config.env").get("CLOUDDIVE_LIVE_MODEL"), "my-rt-v1")

        glm_secret = "sk-glm-secret-5555"
        p_glm = subprocess.run(
            [
                sys.executable, str(CLI_PATH), "live", "setup",
                "--provider", "glm",
                "--api-key", glm_secret,
                "--target", "local",
                "--non-interactive",
                "--json",
            ],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertNotIn(glm_secret, p_glm.stdout + p_glm.stderr)
        out_glm = json.loads(p_glm.stdout)
        self.assertEqual(out_glm["provider"], "glm")
        self.assertEqual(out_glm["model"], "glm-realtime-air")
        self.assertEqual(out_glm["voice"], "tongtong")
        self.assertIsNone(out_glm["cloudGuidance"])
        cfg_after_glm = self.cli.parse_env_file(home_dir / "config.env")
        self.assertEqual(cfg_after_glm.get("CLOUDDIVE_LIVE_PROVIDER"), "glm")
        self.assertNotIn("CLOUDDIVE_LIVE_MODEL", cfg_after_glm)
        sec_after_glm = self.cli.parse_env_file(sec_path)
        self.assertEqual(sec_after_glm.get("DASHSCOPE_API_KEY"), qwen_secret)
        self.assertEqual(sec_after_glm.get("ZHIPU_API_KEY"), glm_secret)
        self.assertEqual(sec_after_glm.get("CLOUDDIVE_LIVE_API_KEY"), custom_secret)

        # 3. Single-repo CNB mode (no CLOUDDIVE_SECRETS_FILE) & per-bot isolated mode URL derivation
        home_single = Path(self.tmp.name) / "clouddive-home-cnb-single"
        home_single.mkdir(parents=True, exist_ok=True)
        (home_single / "config.env").write_text(
            "CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=demo-org/my-single-desk\n",
            encoding="utf-8",
        )
        env_single = self._isolated_home_env(home_single)
        p_single = subprocess.run(
            [
                sys.executable, str(CLI_PATH), "live", "setup",
                "--provider", "openai",
                "--target", "cloud",
                "--non-interactive",
                "--json",
            ],
            env=env_single,
            capture_output=True,
            text=True,
            check=True,
        )
        out_single = json.loads(p_single.stdout)
        self.assertFalse(out_single["localConfigUpdated"])
        self.assertFalse(out_single["localKeySaved"])
        self.assertEqual(out_single["model"], "gpt-realtime")
        self.assertEqual(out_single["voice"], "alloy")
        self.assertEqual(out_single["cloudGuidance"]["secretsMode"], "single-repo")
        self.assertEqual(
            out_single["cloudGuidance"]["secretsFileUrl"],
            "https://cnb.cool/demo-org/secrets/-/blob/main/clouddive.yml",
        )
        self.assertIn('OPENAI_API_KEY: "<YOUR_OPENAI_API_KEY>"', out_single["cloudGuidance"]["yamlSnippet"])

        # Per-bot isolated CNB URL derivation with --project/--profile/--mode
        p_perbot = subprocess.run(
            [
                sys.executable, str(CLI_PATH),
                "--project", "app-alpha", "--profile", "bot-one", "--mode", "isolated",
                "live", "setup",
                "--provider", "gemini",
                "--target", "cloud",
                "--non-interactive",
                "--json",
            ],
            env=env_single,
            capture_output=True,
            text=True,
            check=True,
        )
        out_perbot = json.loads(p_perbot.stdout)
        self.assertEqual(out_perbot["project"], "app-alpha")
        self.assertEqual(out_perbot["profile"], "bot-one")
        self.assertEqual(out_perbot["model"], "gemini-4-live")
        self.assertEqual(out_perbot["voice"], "Aoede")
        self.assertEqual(out_perbot["cloudGuidance"]["secretsMode"], "per-bot")
        self.assertEqual(
            out_perbot["cloudGuidance"]["secretsFileUrl"],
            "https://cnb.cool/demo-org/secrets/-/blob/main/clouddive-app-alpha-bot-one.yml",
        )

        # Reject passing both --api-key and --api-key-stdin
        p_both_keys = subprocess.run(
            [
                sys.executable, str(CLI_PATH), "live", "setup",
                "--provider", "qwen", "--api-key", "sk-a", "--api-key-stdin", "--non-interactive",
            ],
            input="sk-b\n",
            env=env_single,
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(p_both_keys.returncode, 0)

    def test_live_setup_interactive_wizard_and_skip_key_guidance(self):
        home_dir = Path(self.tmp.name) / "clouddive-home-live-tty"
        home_dir.mkdir(parents=True, exist_ok=True)
        (home_dir / "config.env").write_text(
            "CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=demo-org/desk-tty\n",
            encoding="utf-8",
        )
        (home_dir / "secrets.env").write_text(
            "CNB_TOKEN=tok-cnb-keep\nCLOUDDIVE_API_TOKEN=tok-api-keep\n",
            encoding="utf-8",
        )
        os.chmod(home_dir / "secrets.env", 0o600)
        env = self._isolated_home_env(home_dir)

        # 1. Interactive 3-step wizard selecting 1 (qwen), default voice, default model, entering secret, target 1 (both)
        entered_secret = "sk-interactive-qwen-secret-7777"
        p_int = subprocess.run(
            [sys.executable, str(CLI_PATH), "live", "setup"],
            input=f"1\n\n\n{entered_secret}\n1\n",
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        combined = p_int.stdout + p_int.stderr
        self.assertIn("[Step 1/3]", combined)
        self.assertIn("[Step 2/3]", combined)
        self.assertIn("[Step 3/3]", combined)
        self.assertIn("https://bailian.console.aliyun.com/", combined)
        self.assertIn("https://aistudio.google.com/apikey", combined)
        self.assertIn("https://open.bigmodel.cn/usercenter/apikeys", combined)
        self.assertIn("https://platform.openai.com/api-keys", combined)
        self.assertIn("<YOUR_DASHSCOPE_API_KEY>", combined)
        self.assertNotIn(entered_secret, combined)
        self.assertEqual(self.cli.parse_env_file(home_dir / "secrets.env").get("DASHSCOPE_API_KEY"), entered_secret)
        self.assertEqual(self.cli.parse_env_file(home_dir / "config.env").get("CLOUDDIVE_LIVE_PROVIDER"), "qwen")
        self.assertEqual(self.cli.parse_env_file(home_dir / "config.env").get("CLOUDDIVE_LIVE_VOICE"), "Tina")

        # 2. Interactive 3-step wizard skipping API key (Enter) -> guidance only, no empty key written
        home_skip = Path(self.tmp.name) / "clouddive-home-live-skip"
        home_skip.mkdir(parents=True, exist_ok=True)
        (home_skip / "config.env").write_text(
            "CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=demo-org/desk-skip\n",
            encoding="utf-8",
        )
        env_skip = self._isolated_home_env(home_skip)
        p_skip = subprocess.run(
            [sys.executable, str(CLI_PATH), "live", "setup", "--json"],
            input="3\nKore\n\n\n1\n",
            env=env_skip,
            capture_output=True,
            text=True,
            check=True,
        )
        out_skip = json.loads(p_skip.stdout)
        self.assertTrue(out_skip["ok"])
        self.assertEqual(out_skip["provider"], "gemini")
        self.assertEqual(out_skip["voice"], "Kore")
        self.assertEqual(out_skip["model"], "gemini-4-live")
        self.assertFalse(out_skip["localKeySaved"])
        self.assertFalse(out_skip["localKeyConfigured"])
        self.assertFalse((home_skip / "secrets.env").exists())
        self.assertIn('GEMINI_API_KEY: "<YOUR_GEMINI_API_KEY>"', out_skip["cloudGuidance"]["yamlSnippet"])

    def test_live_setup_github_sync_via_gh_stdin_and_cloud_only_mode(self):
        home_dir = Path(self.tmp.name) / "clouddive-home-live-gh"
        home_dir.mkdir(parents=True, exist_ok=True)
        (home_dir / "config.env").write_text(
            "CLOUDDIVE_BACKEND=github\nCLOUDDIVE_REPO=demo-user/desk-gh\n",
            encoding="utf-8",
        )
        (home_dir / "secrets.env").write_text(
            "GITHUB_TOKEN=ghp_dummy_keep_0001\nCLOUDDIVE_API_TOKEN=api_dummy_keep_0002\n",
            encoding="utf-8",
        )
        os.chmod(home_dir / "secrets.env", 0o600)

        fake_bin = Path(self.tmp.name) / "fake-gh-bin"
        fake_bin.mkdir(parents=True, exist_ok=True)
        gh_log = Path(self.tmp.name) / "gh-calls.jsonl"
        fake_gh = fake_bin / "gh"
        fake_gh.write_text(
            f"#!{sys.executable}\n"
            "import json, os, sys\n"
            "stdin_val = sys.stdin.read()\n"
            f"with open({str(gh_log)!r}, 'a', encoding='utf-8') as f:\n"
            "    f.write(json.dumps({'argv': sys.argv[1:], 'stdin': stdin_val}) + '\\n')\n"
            "sys.exit(0)\n",
            encoding="utf-8",
        )
        os.chmod(fake_gh, 0o755)

        env = self._isolated_home_env(
            home_dir,
            CLOUDDIVE_DISABLE_GH_CLI="0",
            PATH=f"{fake_bin}:{os.environ.get('PATH', '')}",
        )
        gem_secret = "AIza-fake-gemini-secret-gh-sync-12345"

        # 1. --target cloud --sync-github pushes via stdin pipe, does NOT write local files, zero leak
        p_cloud = subprocess.run(
            [
                sys.executable, str(CLI_PATH), "live", "setup",
                "--provider", "gemini",
                "--voice", "Kore",
                "--target", "cloud",
                "--api-key-stdin",
                "--sync-github",
                "--json",
            ],
            input=gem_secret + "\n",
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        combined = p_cloud.stdout + p_cloud.stderr
        self.assertNotIn(gem_secret, combined)
        self.assertNotIn("ghp_dummy_keep_0001", combined)
        out = json.loads(p_cloud.stdout)
        self.assertTrue(out["ok"])
        self.assertFalse(out["localConfigUpdated"])
        self.assertFalse(out["localKeySaved"])
        self.assertFalse(out["localKeyConfigured"])
        cg = out["cloudGuidance"]
        self.assertEqual(cg["backend"], "github")
        self.assertEqual(cg["secretsSettingsUrl"], "https://github.com/demo-user/desk-gh/settings/secrets/codespaces")
        self.assertTrue(cg["synced"])
        self.assertEqual(cg["syncedSecrets"], ["GEMINI_API_KEY", "CLOUDDIVE_LIVE_PROVIDER", "CLOUDDIVE_LIVE_VOICE"])

        recorded = [json.loads(ln) for ln in gh_log.read_text("utf-8").splitlines() if ln.strip()]
        self.assertEqual(len(recorded), 3)
        by_secret = {r["argv"][2]: r for r in recorded}
        self.assertEqual(
            by_secret["GEMINI_API_KEY"]["argv"],
            ["secret", "set", "GEMINI_API_KEY", "--app", "codespaces", "--repo", "demo-user/desk-gh"],
        )
        self.assertEqual(by_secret["GEMINI_API_KEY"]["stdin"], gem_secret)
        # Ensure secret NEVER appeared in argv
        for r in recorded:
            self.assertNotIn(gem_secret, " ".join(r["argv"]))
        self.assertEqual(by_secret["CLOUDDIVE_LIVE_PROVIDER"]["stdin"], "gemini")
        self.assertEqual(by_secret["CLOUDDIVE_LIVE_VOICE"]["stdin"], "Kore")
        # Local files untouched by --target cloud
        self.assertNotIn("GEMINI_API_KEY", self.cli.parse_env_file(home_dir / "secrets.env"))

        # 2. Without --sync-github, returns exact ghCommands and settings URL without calling gh
        gh_log.unlink()
        p_guide = subprocess.run(
            [
                sys.executable, str(CLI_PATH), "live", "setup",
                "--provider", "openai",
                "--target", "cloud",
                "--non-interactive",
                "--json",
            ],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        out_g = json.loads(p_guide.stdout)
        self.assertFalse(out_g["cloudGuidance"]["synced"])
        self.assertFalse(gh_log.exists())
        self.assertIn(
            "gh secret set OPENAI_API_KEY --app codespaces --repo demo-user/desk-gh",
            out_g["cloudGuidance"]["ghCommands"],
        )

    def test_cmd_live_auto_loads_config_and_respects_shell_and_cli_precedence(self):
        home_dir = Path(self.tmp.name) / "clouddive-home-live-run"
        home_dir.mkdir(parents=True, exist_ok=True)
        (home_dir / "config.env").write_text(
            "CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=demo-org/desk-run\n",
            encoding="utf-8",
        )
        (home_dir / "secrets.env").write_text(
            "CNB_TOKEN=tok-cnb-run\nCLOUDDIVE_API_TOKEN=tok-api-run\n",
            encoding="utf-8",
        )
        os.chmod(home_dir / "secrets.env", 0o600)

        base_env = self._isolated_home_env(home_dir)
        cfg_setup = self.cli.load_config(env=base_env)
        self.cli.op_live_setup(
            cfg_setup,
            provider="qwen",
            voice="Serena",
            model="qwen3.8-omni-flash-realtime-test",
            target="local",
            api_key="sk-file-qwen-key-111",
            interactive=False,
        )

        # Also save a gemini key in secrets.env to test CLI provider switching
        self.cli.update_env_file_key(home_dir / "secrets.env", "GEMINI_API_KEY", "sk-file-gemini-key-222", mode=0o600)

        parser = self.cli.build_parser()
        spawned_envs = []

        class DummyProc:
            def wait(self, timeout=None):
                return 0

        def fake_popen(cmd, env=None, **kw):
            spawned_envs.append(dict(env or {}))
            return DummyProc()

        # 1. `clouddive live --no-browser` automatically loads config.env & secrets.env
        cfg_clean = self.cli.load_config(env=base_env)
        args_plain = parser.parse_args(["live", "--no-browser"])
        with (
            mock.patch.object(self.cli, "resolve_active", return_value={"base_url": "http://127.0.0.1:1"}),
            mock.patch.object(self.cli, "op_viewer", return_value={"viewerUrl": "http://127.0.0.1:1/viewer?embed=1"}),
            mock.patch.object(self.cli.shutil, "which", return_value="/usr/bin/node"),
            mock.patch.object(self.cli.subprocess, "Popen", side_effect=fake_popen),
            mock.patch.object(self.cli.time, "sleep", return_value=None),
            mock.patch.object(self.cli.sys, "stderr", io.StringIO()),
        ):
            self.cli.cmd_live(cfg_clean, args_plain)
        self.assertEqual(len(spawned_envs), 1)
        env1 = spawned_envs[0]
        self.assertEqual(env1["CLOUDDIVE_LIVE_PROVIDER"], "qwen")
        self.assertEqual(env1["CLOUDDIVE_LIVE_VOICE"], "Serena")
        self.assertEqual(env1["CLOUDDIVE_LIVE_QWEN_MODEL"], "qwen3.8-omni-flash-realtime-test")
        self.assertEqual(env1["DASHSCOPE_API_KEY"], "sk-file-qwen-key-111")

        # 2. Shell env takes precedence over config.env & secrets.env
        shell_override_env = {
            **base_env,
            "DASHSCOPE_API_KEY": "sk-shell-override-999",
            "CLOUDDIVE_LIVE_VOICE": "Ryan",
        }
        cfg_shell = self.cli.load_config(env=shell_override_env)
        with (
            mock.patch.object(self.cli, "resolve_active", return_value={"base_url": "http://127.0.0.1:1"}),
            mock.patch.object(self.cli, "op_viewer", return_value={"viewerUrl": "http://127.0.0.1:1/viewer?embed=1"}),
            mock.patch.object(self.cli.shutil, "which", return_value="/usr/bin/node"),
            mock.patch.object(self.cli.subprocess, "Popen", side_effect=fake_popen),
            mock.patch.object(self.cli.time, "sleep", return_value=None),
            mock.patch.object(self.cli.sys, "stderr", io.StringIO()),
        ):
            self.cli.cmd_live(cfg_shell, args_plain)
        env2 = spawned_envs[1]
        self.assertEqual(env2["DASHSCOPE_API_KEY"], "sk-shell-override-999")
        self.assertEqual(env2["CLOUDDIVE_LIVE_VOICE"], "Ryan")
        self.assertEqual(env2["CLOUDDIVE_LIVE_PROVIDER"], "qwen")

        # 3. Explicit CLI --provider gemini wins and does NOT leak Qwen's Serena voice into Gemini
        args_cli_gem = parser.parse_args(["live", "--provider", "gemini", "--no-browser"])
        with (
            mock.patch.object(self.cli, "resolve_active", return_value={"base_url": "http://127.0.0.1:1"}),
            mock.patch.object(self.cli, "op_viewer", return_value={"viewerUrl": "http://127.0.0.1:1/viewer?embed=1"}),
            mock.patch.object(self.cli.shutil, "which", return_value="/usr/bin/node"),
            mock.patch.object(self.cli.subprocess, "Popen", side_effect=fake_popen),
            mock.patch.object(self.cli.time, "sleep", return_value=None),
            mock.patch.object(self.cli.sys, "stderr", io.StringIO()),
        ):
            self.cli.cmd_live(cfg_clean, args_cli_gem)
        env3 = spawned_envs[2]
        self.assertEqual(env3["CLOUDDIVE_LIVE_PROVIDER"], "gemini")
        self.assertEqual(env3["GEMINI_API_KEY"], "sk-file-gemini-key-222")
        self.assertNotIn("CLOUDDIVE_LIVE_VOICE", env3)

        # 4. Re-running `clouddive init` preserves live config & voice keys
        self.cli.op_init(cfg_clean, repo="demo-org/desk-run", interactive=False)
        self.assertEqual(self.cli.parse_env_file(home_dir / "config.env").get("CLOUDDIVE_LIVE_PROVIDER"), "qwen")
        self.assertEqual(self.cli.parse_env_file(home_dir / "secrets.env").get("DASHSCOPE_API_KEY"), "sk-file-qwen-key-111")

    def test_doctor_non_blocking_voice_check_states_and_zero_leak(self):
        home_dir = Path(self.tmp.name) / "clouddive-home-doc-voice"
        home_dir.mkdir(parents=True, exist_ok=True)
        (home_dir / "config.env").write_text(
            "CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=demo-org/desk-doc-voice\n",
            encoding="utf-8",
        )
        (home_dir / "secrets.env").write_text(
            "CNB_TOKEN=tok-cnb-doc\nCLOUDDIVE_API_TOKEN=tok-api-doc\n",
            encoding="utf-8",
        )
        os.chmod(home_dir / "secrets.env", 0o600)
        env = self._isolated_home_env(home_dir)

        # 1. Pure cloud desktop (no voice configured) -> voice=info, doctor ok=True, exit 0
        p_info = subprocess.run(
            [sys.executable, str(CLI_PATH), "doctor", "--skip-network", "--json"],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        d_info = json.loads(p_info.stdout)
        self.assertTrue(d_info["ok"])
        v_chk_info = next(c for c in d_info["checks"] if c["id"] == "voice")
        self.assertEqual(v_chk_info["status"], "info")
        self.assertEqual(v_chk_info["provider"], "")
        self.assertEqual(v_chk_info["voice"], "")
        self.assertFalse(v_chk_info["localKeyConfigured"])
        self.assertIn("clouddive live setup", v_chk_info["hint"])
        self.assertEqual(d_info["voice"]["status"], "info")
        self.assertFalse(d_info["voice"]["localKeyConfigured"])

        # Text output also exits 0 and shows [i INFO]
        p_info_txt = subprocess.run(
            [sys.executable, str(CLI_PATH), "doctor", "--skip-network"],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertIn("[i INFO]", p_info_txt.stdout)
        self.assertIn("clouddive live setup", p_info_txt.stdout)

        # 2. Provider configured in config.env WITHOUT local key -> voice=warn, doctor STILL ok=True (exit 0)
        self.cli.update_env_file_key(home_dir / "config.env", "CLOUDDIVE_LIVE_PROVIDER", "qwen")
        self.cli.update_env_file_key(home_dir / "config.env", "CLOUDDIVE_LIVE_VOICE", "Tina")
        p_warn = subprocess.run(
            [sys.executable, str(CLI_PATH), "doctor", "--skip-network", "--json"],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        d_warn = json.loads(p_warn.stdout)
        self.assertTrue(d_warn["ok"])
        v_chk_warn = next(c for c in d_warn["checks"] if c["id"] == "voice")
        self.assertEqual(v_chk_warn["status"], "warn")
        self.assertEqual(v_chk_warn["provider"], "qwen")
        self.assertEqual(v_chk_warn["voice"], "Tina")
        self.assertFalse(v_chk_warn["localKeyConfigured"])
        self.assertEqual(v_chk_warn["missingEnv"], "DASHSCOPE_API_KEY")
        self.assertIn("clouddive live setup --provider qwen", v_chk_warn["fix"])

        # 3. Local key configured -> voice=pass, localKeyConfigured=True, ZERO key or fragment leak
        voice_secret = "sk-qwen-doctor-never-leak-abcdef123456"
        self.cli.update_env_file_key(home_dir / "secrets.env", "DASHSCOPE_API_KEY", voice_secret, mode=0o600)
        for extra in (["--json"], []):
            p_pass = subprocess.run(
                [sys.executable, str(CLI_PATH), "doctor", "--skip-network", *extra],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            combined = p_pass.stdout + p_pass.stderr
            self.assertNotIn(voice_secret, combined)
            self.assertNotIn("abcdef123456", combined)
            self.assertNotIn("sk-qwen-doctor", combined)
            if "--json" in extra:
                d_pass = json.loads(p_pass.stdout)
                self.assertTrue(d_pass["ok"])
                v_chk_pass = next(c for c in d_pass["checks"] if c["id"] == "voice")
                self.assertEqual(v_chk_pass["status"], "pass")
                self.assertEqual(v_chk_pass["provider"], "qwen")
                self.assertEqual(v_chk_pass["voice"], "Tina")
                self.assertTrue(v_chk_pass["localKeyConfigured"])
                self.assertEqual(d_pass["voice"]["localKeyConfigured"], True)

        # 4. Auto-detected key from shell env (without CLOUDDIVE_LIVE_PROVIDER) -> pass + zero leak
        self.cli.remove_env_file_key(home_dir / "config.env", "CLOUDDIVE_LIVE_PROVIDER")
        self.cli.remove_env_file_key(home_dir / "config.env", "CLOUDDIVE_LIVE_VOICE")
        self.cli.remove_env_file_key(home_dir / "secrets.env", "DASHSCOPE_API_KEY")
        glm_env_secret = "zhipu-auto-detect-secret-998877"
        p_auto = subprocess.run(
            [sys.executable, str(CLI_PATH), "doctor", "--skip-network", "--json"],
            env={**env, "ZHIPU_API_KEY": glm_env_secret},
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertNotIn(glm_env_secret, p_auto.stdout + p_auto.stderr)
        d_auto = json.loads(p_auto.stdout)
        self.assertTrue(d_auto["ok"])
        self.assertEqual(d_auto["voice"]["status"], "pass")
        self.assertEqual(d_auto["voice"]["provider"], "glm")
        self.assertEqual(d_auto["voice"]["voice"], "tongtong")
        self.assertTrue(d_auto["voice"]["localKeyConfigured"])

    def test_cli_browser_switch_tab_flags_and_observe_current(self):
        captured = []
        orig_op_browser = self.cli.op_browser
        self.cli.op_browser = lambda cfg, payload, out_path=None: (captured.append(dict(payload)), {"exitCode": 0, "result": {"ok": True}})[1]
        parser = self.cli.build_parser()
        try:
            for argv, expected in [
                (["browser", "switch_tab", "--index", "5"], {"action": "switch_tab", "index": 5}),
                (["browser", "switch_tab", "--text", "飞书"], {"action": "switch_tab", "text": "飞书"}),
                (["browser", "switch_tab", "2"], {"action": "switch_tab", "index": 2}),
                (["browser", "snapshot", "--observe-current"], {"action": "snapshot", "observe_current": True}),
                (
                    ["browser", "click", "--ref", "5", "--intent", "打开登录入口"],
                    {"action": "click", "ref": 5, "intent": "打开登录入口"},
                ),
                (
                    ["browser", "open", "https://example.com/login", "--intent", "前往登录页"],
                    {"action": "open", "url": "https://example.com/login", "intent": "前往登录页"},
                ),
                (
                    ["browser", "fill", "hello", "--ref", "8", "--submit", "--intent", "填写搜索词"],
                    {"action": "fill", "value": "hello", "ref": 8, "submit": True, "intent": "填写搜索词"},
                ),
                (["browser", "snapshot", "--json"], {"action": "snapshot"}),
                (["browser", "--json", "tabs"], {"action": "tabs"}),
                (["browser", "json", "--payload", '{"action":"url"}', "--json"], {"action": "url"}),
            ]:
                args = parser.parse_args(argv)
                with io.StringIO() as buf, unittest.mock.patch("sys.stdout", buf):
                    self.cli.cmd_browser({}, args)
                self.assertEqual(captured[-1], expected)
        finally:
            self.cli.op_browser = orig_op_browser

        dt_captured = []
        orig_op_desktop = self.cli.op_desktop
        self.cli.op_desktop = lambda cfg, payload, out_path=None: (dt_captured.append(dict(payload)), {"exitCode": 0, "result": {"ok": True}})[1]
        try:
            for argv, expected in [
                (["desktop", "windows", "--json"], {"action": "windows"}),
                (["desktop", "--json", "screenshot"], {"action": "screenshot"}),
            ]:
                args = parser.parse_args(argv)
                with io.StringIO() as buf, unittest.mock.patch("sys.stdout", buf):
                    self.cli.cmd_desktop({}, args)
                    parsed = json.loads(buf.getvalue())
                self.assertEqual(dt_captured[-1], expected)
                self.assertEqual(parsed["exitCode"], 0)
        finally:
            self.cli.op_desktop = orig_op_desktop

    def test_mcp_browser_schema_and_dispatch_include_intent(self):
        tools_by_name = {t["name"]: t for t in self.cli.MCP_TOOLS}
        br_schema = tools_by_name["clouddive_browser"]["inputSchema"]
        self.assertIn("intent", br_schema["properties"])
        self.assertEqual(br_schema["properties"]["intent"]["type"], "string")

        captured = []
        with mock.patch.object(
            self.cli,
            "op_browser",
            side_effect=lambda cfg, payload, out_path=None: (captured.append((dict(payload), out_path)), {"exitCode": 0, "result": {"ok": True}})[1],
        ):
            self.cli.dispatch_mcp_tool(
                {},
                "clouddive_browser",
                {"action": "click", "ref": 12, "intent": "点击提交按钮"},
            )
        self.assertEqual(captured[-1], ({"action": "click", "ref": 12, "intent": "点击提交按钮"}, None))

    def test_bot_slug_sanitization_and_derive_repo_slug_rules(self):
        self.assertEqual(self.cli.normalize_profile_repo_slug("  My__Bot 01! "), "my-bot-01")
        self.assertEqual(self.cli.normalize_profile_repo_slug("Foo---Bar...Baz"), "foo-bar-baz")
        self.assertEqual(self.cli.normalize_profile_repo_slug("测试机器人"), "bot")
        self.assertEqual(self.cli.normalize_profile_repo_slug("---"), "bot")
        self.assertEqual(self.cli.normalize_profile_repo_slug("   "), "bot")
        with self.assertRaises(self.cli.CloudDiveError):
            self.cli.normalize_profile_repo_slug("!!!", fallback=None)

        long_slug = self.cli.normalize_profile_repo_slug("a" * 100)
        self.assertLessEqual(len(long_slug), self.cli.MAX_BOT_REPO_SLUG_LEN)
        self.assertFalse(long_slug.endswith("-"))

        self.assertEqual(self.cli.derive_repo_slug("demo-org", allow_default=True), "demo-org/clouddive-default")
        self.assertEqual(
            self.cli.derive_repo_slug("demo-org", bot="My Bot!", allow_default=True),
            "demo-org/clouddive-my-bot",
        )
        self.assertEqual(
            self.cli.derive_repo_slug("demo-org", project="app", bot="Coder_1", allow_default=True),
            "demo-org/clouddive-app-coder-1",
        )
        self.assertEqual(
            self.cli.derive_repo_slug("demo-org", bot="小助手", allow_default=True),
            "demo-org/clouddive-bot",
        )
        long_derived = self.cli.derive_repo_slug("demo-org", project="p" * 40, bot="b" * 40, allow_default=True)
        leaf = long_derived.split("/", 1)[1]
        self.assertTrue(leaf.startswith("clouddive-"))
        self.assertLessEqual(len(leaf), self.cli.MAX_DERIVED_REPO_NAME_LEN)
        self.assertFalse(leaf.endswith("-"))
        with self.assertRaises(self.cli.CloudDiveError):
            self.cli.derive_repo_slug("demo-org")

    def test_cnb_init_create_repo_collision_avoidance_409_hex_local_and_403(self):
        bare_root = Path(self.tmp.name) / "cnb-coll-bare"
        bare_root.mkdir(parents=True, exist_ok=True)
        cnb_state = {
            "repos": {
                "demo-org/clouddive-default": {"path": "demo-org/clouddive-default", "visibility_level": "Private"},
                "demo-org/clouddive-default-2": {"path": "demo-org/clouddive-default-2", "visibility_level": "Public"},
                "demo-org/clouddive-busy": {"path": "demo-org/clouddive-busy", "visibility_level": "Private"},
            },
            "post_status_by_slug": {
                "demo-org/clouddive-default-3": 409,
                "demo-org/clouddive-default-4": 422,
            },
            "forbid_create": False,
            "forbid_get": False,
            "files": set(),
            "create_calls": [],
        }
        for idx in range(2, 10):
            cnb_state["repos"][f"demo-org/clouddive-busy-{idx}"] = {
                "path": f"demo-org/clouddive-busy-{idx}",
                "visibility_level": "Private",
            }

        class MockCnbCollisionHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def _send(self, code, obj):
                raw = json.dumps(obj).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                if self.headers.get("Authorization") != "Bearer tok_cnb_coll_secret":
                    self._send(401, {"errmsg": "unauthorized"})
                    return
                path_only = self.path.split("?", 1)[0]
                if path_only == "/user":
                    self._send(200, {"username": "personal-user-not-org", "nickname": "Demo User"})
                    return
                if path_only == "/user/groups":
                    self._send(200, [{"path": "demo-org", "name": "Demo Org"}])
                    return
                if "/-/git/contents/" in path_only:
                    repo_part, fpath = path_only.lstrip("/").split("/-/git/contents/", 1)
                    if f"{repo_part}:{fpath}" in cnb_state["files"]:
                        self._send(200, {"name": fpath, "type": "file"})
                    else:
                        self._send(404, {"message": "not found"})
                    return
                if cnb_state["forbid_get"]:
                    self._send(403, {"errmsg": "forbidden"})
                    return
                slug = path_only.lstrip("/")
                if slug in cnb_state["repos"]:
                    self._send(200, cnb_state["repos"][slug])
                    return
                self._send(404, {"message": "not found"})

            def do_POST(self):
                if self.headers.get("Authorization") != "Bearer tok_cnb_coll_secret":
                    self._send(401, {"errmsg": "unauthorized"})
                    return
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8") or "{}") if length else {}
                if self.path.endswith("/-/repos"):
                    owner = self.path.lstrip("/")[:-len("/-/repos")]
                    rname = body.get("name", "")
                    slug = f"{owner}/{rname}"
                    cnb_state["create_calls"].append(slug)
                    if cnb_state["forbid_create"]:
                        self._send(403, {"errmsg": "missing group-resource:rw"})
                        return
                    forced = cnb_state["post_status_by_slug"].get(slug)
                    if forced:
                        self._send(forced, {"errmsg": f"simulated {forced} conflict"})
                        return
                    bare_p = bare_root / f"{slug}.git"
                    bare_p.parent.mkdir(parents=True, exist_ok=True)
                    subprocess.run(["git", "init", "--bare", str(bare_p)], check=True, capture_output=True)
                    rec = {"path": slug, "name": rname, "visibility_level": "Private", "clone_url": f"file://{bare_p}"}
                    cnb_state["repos"][slug] = rec
                    cnb_state["files"].add(f"{slug}:.cnb.yml")
                    self._send(201, rec)
                    return
                self._send(404, {"message": f"unhandled {self.path}"})

        srv, mock_api = self._start_mock_gateway(MockCnbCollisionHandler)
        try:
            home_dir = Path(self.tmp.name) / "clouddive-home-coll"
            env = self._isolated_home_env(
                home_dir,
                CLOUDDIVE_API_ENDPOINT=mock_api,
                CLOUDDIVE_CNB_GIT_BASE_URL=f"file://{bare_root}",
            )

            # 1. init --create-repo --auto-create skips Private default, Public -2, 409 -3, 422 -4 -> -5
            p1 = subprocess.run(
                [
                    sys.executable, str(CLI_PATH), "init",
                    "--backend", "cnb",
                    "--cnb-token", "tok_cnb_coll_secret",
                    "--create-repo", "--auto-create", "--generate-keys", "--json",
                ],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            o1 = json.loads(p1.stdout)
            self.assertEqual(o1["repo"], "demo-org/clouddive-default-5")
            self.assertEqual(o1["requestedRepo"], "demo-org/clouddive-default")
            self.assertTrue(o1["renamedDueToCollision"])
            self.assertTrue(o1["repoCreated"])
            self.assertEqual(o1["botMode"], "isolated")
            self.assertTrue(o1["autoCreateRepo"])
            self.assertEqual(o1["secretsFileUrl"], "https://cnb.cool/demo-org/secrets/-/blob/main/clouddive-default-5.yml")
            self.assertEqual(self.cli.parse_env_file(home_dir / "config.env").get("CLOUDDIVE_AUTO_CREATE_REPO"), "true")
            first_api_tok = self.cli.parse_env_file(home_dir / "secrets.env")["CLOUDDIVE_API_TOKEN"]
            self.assertNotIn("tok_cnb_coll_secret", p1.stdout + p1.stderr)

            # 2. Re-running init --create-repo on the same already-bound default is idempotent and keeps API token
            before_cnt = len(cnb_state["create_calls"])
            p2 = subprocess.run(
                [sys.executable, str(CLI_PATH), "init", "--backend", "cnb", "--create-repo", "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            o2 = json.loads(p2.stdout)
            self.assertEqual(o2["repo"], "demo-org/clouddive-default-5")
            self.assertFalse(o2["repoCreated"])
            self.assertFalse(o2["renamedDueToCollision"])
            self.assertNotIn("requestedRepo", o2)
            self.assertEqual(len(cnb_state["create_calls"]), before_cnt)
            self.assertEqual(self.cli.parse_env_file(home_dir / "secrets.env")["CLOUDDIVE_API_TOKEN"], first_api_tok)

            # 3. Local-only collision across profiles and across projects (orca/ops vs default/orca-ops)
            for rel, rslug in (
                ("profiles/My_Bot", "demo-org/clouddive-my-bot"),
                ("projects/orca/profiles/ops", "demo-org/clouddive-orca-ops"),
            ):
                d = home_dir / rel
                d.mkdir(parents=True, exist_ok=True)
                (d / "config.env").write_text(f"CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO={rslug}\n", encoding="utf-8")

            p_loc = subprocess.run(
                [sys.executable, str(CLI_PATH), "profile", "init", "My.Bot", "--create-repo"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertIn("demo-org/clouddive-my-bot-2", p_loc.stdout)
            self.assertIn("already in use", p_loc.stdout)
            self.assertEqual(
                self.cli.parse_env_file(home_dir / "profiles" / "My.Bot" / "config.env")["CLOUDDIVE_REPO"],
                "demo-org/clouddive-my-bot-2",
            )

            # `init --profile orca-ops --create-repo` delegates to profile init and avoids cross-project collision
            p_cross = subprocess.run(
                [sys.executable, str(CLI_PATH), "init", "--profile", "orca-ops", "--create-repo", "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            o_cross = json.loads(p_cross.stdout)
            self.assertEqual(o_cross["requestedRepo"], "demo-org/clouddive-orca-ops")
            self.assertEqual(o_cross["repo"], "demo-org/clouddive-orca-ops-2")
            self.assertTrue(o_cross["renamedDueToCollision"])

            # 4. When base and -2..-9 are all taken, falls back to 4-char lowercase hex suffix
            p_hex = subprocess.run(
                [sys.executable, str(CLI_PATH), "profile", "init", "busy", "--create-repo", "--json"],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            o_hex = json.loads(p_hex.stdout)
            self.assertTrue(o_hex["renamedDueToCollision"])
            self.assertEqual(o_hex["requestedRepo"], "demo-org/clouddive-busy")
            self.assertRegex(o_hex["repo"], r"^demo-org/clouddive-busy-[0-9a-f]{4}$")

            # 5. Project init with non-ASCII --bot fallback & shared wildcard --secrets-file + --no-auto-create
            p_proj = subprocess.run(
                [
                    sys.executable, str(CLI_PATH), "init",
                    "--backend", "cnb",
                    "--project", "app",
                    "--bot", "小助手",
                    "--owner", "demo-org",
                    "--create-repo",
                    "--no-auto-create",
                    "--secrets-file", "clouddive-bots.yml",
                    "--generate-keys",
                    "--json",
                ],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            o_proj = json.loads(p_proj.stdout)
            self.assertEqual(o_proj["repo"], "demo-org/clouddive-app-bot")
            self.assertFalse(o_proj["autoCreateRepo"])
            self.assertEqual(o_proj["secretsMode"], "shared-file")
            self.assertIn('allow_slugs: ["demo-org/clouddive-*"]', o_proj["secretsSnippet"])
            self.assertTrue((home_dir / "projects" / "app" / "shared-secrets.env").is_file())
            self.assertEqual(
                self.cli.parse_env_file(home_dir / "projects" / "app" / "config.env").get("CLOUDDIVE_SECRETS_FILE"),
                "clouddive-bots.yml",
            )

            # 6. Explicit --repo public repo in `init --create-repo` triggers SECURITY REFUSAL without writing config
            home_pub = Path(self.tmp.name) / "clouddive-home-coll-pub"
            p_pub = subprocess.run(
                [
                    sys.executable, str(CLI_PATH), "init",
                    "--backend", "cnb",
                    "--repo", "demo-org/clouddive-default-2",
                    "--cnb-token", "tok_cnb_coll_secret",
                    "--create-repo",
                ],
                env=self._isolated_home_env(home_pub, CLOUDDIVE_API_ENDPOINT=mock_api),
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(p_pub.returncode, 0)
            self.assertIn("SECURITY REFUSAL", p_pub.stderr)
            self.assertIn("--create-repo", p_pub.stderr)
            self.assertFalse((home_pub / "config.env").exists())

            # 7. CNB 403 missing group-resource:rw on POST and GET yields actionable error & link without fallback
            for forbid_key in ("forbid_create", "forbid_get"):
                cnb_state[forbid_key] = True
                home_403 = Path(self.tmp.name) / f"clouddive-home-403-{forbid_key}"
                p_403 = subprocess.run(
                    [
                        sys.executable, str(CLI_PATH), "init",
                        "--backend", "cnb",
                        "--owner", "demo-org",
                        "--bot", "noperm",
                        "--cnb-token", "tok_cnb_coll_secret",
                        "--create-repo",
                    ],
                    env=self._isolated_home_env(home_403, CLOUDDIVE_API_ENDPOINT=mock_api),
                    capture_output=True,
                    text=True,
                )
                cnb_state[forbid_key] = False
                self.assertNotEqual(p_403.returncode, 0)
                self.assertIn("403", p_403.stderr)
                self.assertIn("group-resource:rw", p_403.stderr)
                self.assertIn("https://cnb.cool/profile/token", p_403.stderr)
                self.assertFalse((home_403 / "config.env").exists())
                self.assertNotIn("tok_cnb_coll_secret", p_403.stderr)

            # 8. Interactive wizard: pressing Enter on repo prompt auto-creates private repo and enables auto-create when answered 'y'
            home_wiz = Path(self.tmp.name) / "clouddive-home-wiz-auto"
            env_wiz = self._isolated_home_env(
                home_wiz,
                CLOUDDIVE_API_ENDPOINT=mock_api,
                CLOUDDIVE_CNB_GIT_BASE_URL=f"file://{bare_root}",
            )
            p_wiz = subprocess.run(
                [sys.executable, str(CLI_PATH), "init"],
                input="1\n\nAlphaBot\ntok_cnb_coll_secret\n\ny\n\n\n",
                env=env_wiz,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertNotIn("tok_cnb_coll_secret", p_wiz.stdout + p_wiz.stderr)
            wiz_cfg = self.cli.parse_env_file(home_wiz / "config.env")
            self.assertEqual(wiz_cfg["CLOUDDIVE_REPO"], "demo-org/clouddive-alphabot")
            self.assertEqual(wiz_cfg["CLOUDDIVE_AUTO_CREATE_REPO"], "true")
        finally:
            srv.shutdown()
            srv.server_close()

    def test_fork_origin_image_derivation_precedence_and_non_blocking_hints(self):
        # 1. URL parsing across HTTPS, SSH, ssh://, credentials, multi-level CNB subgroup, and unsupported URLs
        cases = [
            ("https://github.com/Alice/CloudDive.git", ("github", "github.com", "alice/clouddive")),
            ("git@github.com:Alice/CloudDive.git", ("github", "github.com", "alice/clouddive")),
            ("ssh://git@github.com:22/Alice/CloudDive", ("github", "github.com", "alice/clouddive")),
            ("https://tok:secret_123@github.com/Alice/CloudDive.git", ("github", "github.com", "alice/clouddive")),
            ("https://cnb.cool/Org/SubGroup/CloudDive.git", ("cnb", "cnb.cool", "org/subgroup/clouddive")),
            ("git@cnb.cool:Org/Sub/CloudDive.git", ("cnb", "cnb.cool", "org/sub/clouddive")),
            ("ssh://git@cnb.cool:22/Org/Sub/CloudDive/", ("cnb", "cnb.cool", "org/sub/clouddive")),
            ("https://gitlab.com/alice/clouddive.git", None),
            ("https://github.com/only-owner", None),
            ("https://github.com/a/b/c", None),
            ("", None),
        ]
        for url, expected in cases:
            self.assertEqual(self.cli.parse_git_origin_repo(url), expected, url)

        # 2. Upstream vs fork vs non-git vs mismatch vs precedence (--image > CLOUDDIVE_IMAGE env > config > origin > default)
        non_git = Path(self.tmp.name) / "non-git-dir"
        non_git.mkdir(parents=True, exist_ok=True)
        clean_env = {"PATH": os.environ.get("PATH", "")}
        d_cnb = self.cli.resolve_default_image("cnb", env=clean_env, repo_root=non_git)
        self.assertEqual(d_cnb["image"], self.cli.DEFAULT_CNB_IMAGE)
        self.assertEqual(d_cnb["source"], "default")
        self.assertFalse(d_cnb["isForkDerived"])

        def make_repo(name, origin_url):
            r = Path(self.tmp.name) / name
            r.mkdir(parents=True, exist_ok=True)
            subprocess.run(["git", "init", str(r)], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(r), "remote", "add", "origin", origin_url], check=True, capture_output=True)
            return r

        up_gh = make_repo("up-gh", "https://github.com/yuwenGueen/clouddive.git")
        r_up_gh = self.cli.resolve_default_image("github", env=clean_env, repo_root=up_gh)
        self.assertEqual(r_up_gh["image"], self.cli.DEFAULT_GITHUB_IMAGE)
        self.assertFalse(r_up_gh["isForkDerived"])
        self.assertNotIn("hint", r_up_gh)

        fork_cnb = make_repo("fork-cnb", "https://tok:secret_url_999@cnb.cool/ForkOrg/Sub/CloudDive.git")
        r_fk = self.cli.resolve_default_image("cnb", env=clean_env, repo_root=fork_cnb)
        self.assertEqual(r_fk["image"], "docker.cnb.cool/forkorg/sub/clouddive:latest")
        self.assertEqual(r_fk["source"], "origin")
        self.assertTrue(r_fk["isForkDerived"])
        self.assertIn("--image", r_fk["hint"])
        self.assertIn("CLOUDDIVE_IMAGE", r_fk["hint"])
        self.assertNotIn("secret_url_999", json.dumps(r_fk))

        # Mismatched backend falls back to official default
        r_mis = self.cli.resolve_default_image("github", env=clean_env, repo_root=fork_cnb)
        self.assertEqual(r_mis["image"], self.cli.DEFAULT_GITHUB_IMAGE)
        self.assertEqual(r_mis["source"], "default")
        self.assertFalse(r_mis["isForkDerived"])

        # Precedence check
        r_cfg = self.cli.resolve_default_image("cnb", cfg={"CLOUDDIVE_IMAGE": "cfg/img:1"}, env=clean_env, repo_root=fork_cnb)
        self.assertEqual((r_cfg["image"], r_cfg["source"], r_cfg["isForkDerived"]), ("cfg/img:1", "config", False))
        r_env = self.cli.resolve_default_image(
            "cnb", cfg={"CLOUDDIVE_IMAGE": "cfg/img:1"}, env={**clean_env, "CLOUDDIVE_IMAGE": "env/img:2"}, repo_root=fork_cnb
        )
        self.assertEqual((r_env["image"], r_env["source"], r_env["isForkDerived"]), ("env/img:2", "env", False))
        r_flg = self.cli.resolve_default_image(
            "cnb", image="flag/img:3", cfg={"CLOUDDIVE_IMAGE": "cfg/img:1"}, env={**clean_env, "CLOUDDIVE_IMAGE": "env/img:2"}, repo_root=fork_cnb
        )
        self.assertEqual((r_flg["image"], r_flg["source"], r_flg["isForkDerived"]), ("flag/img:3", "flag", False))

        # Fallback template has no duplicate hardcoded official CNB image and uses dynamically resolved image
        self.assertNotIn("yuwen-gueen", self.cli._FALLBACK_CNB_YML_TEMPLATE)
        with mock.patch.object(self.cli, "REPO_ROOT", fork_cnb):
            rendered = self.cli.render_cnb_bootstrap_yaml(
                secrets_file_url="https://cnb.cool/forkorg/secrets/-/blob/main/clouddive.yml",
                env=clean_env,
            )
        self.assertIn("image: docker.cnb.cool/forkorg/sub/clouddive:latest", rendered)

        # 3. End-to-end subprocess check from a copied fork checkout (no template/.cnb.yml)
        fork_cli = fork_cnb / "cli" / "clouddive"
        fork_cli.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(CLI_PATH, fork_cli)
        subprocess.run(
            ["git", "-C", str(fork_cnb), "remote", "set-url", "origin", "https://cnb.cool/ForkOrg/Sub/CloudDive.git"],
            check=True,
            capture_output=True,
        )
        home_fk = Path(self.tmp.name) / "clouddive-home-fork-e2e"
        env_fk = self._isolated_home_env(home_fk)

        o_init = json.loads(
            subprocess.run(
                [
                    sys.executable, str(fork_cli), "init",
                    "--backend", "cnb", "--repo", "forkorg/sub/priv",
                    "--cnb-token", "tok_fk", "--generate-keys", "--non-interactive", "--json",
                ],
                env=env_fk,
                capture_output=True,
                text=True,
                check=True,
            ).stdout
        )
        self.assertEqual(o_init["image"], "docker.cnb.cool/forkorg/sub/clouddive:latest")
        self.assertTrue(o_init["isForkImage"])
        self.assertIn("CLOUDDIVE_IMAGE", o_init["imageHint"])

        o_pinit = json.loads(
            subprocess.run(
                [
                    sys.executable, str(fork_cli), "profile", "init", "helper",
                    "--repo", "forkorg/sub/priv2", "--non-interactive", "--json",
                ],
                env=env_fk,
                capture_output=True,
                text=True,
                check=True,
            ).stdout
        )
        self.assertTrue(o_pinit["isForkImage"])
        self.assertIn("CLOUDDIVE_IMAGE", o_pinit["imageHint"])

        o_pinit_ovr = json.loads(
            subprocess.run(
                [
                    sys.executable, str(fork_cli), "profile", "init", "helper2",
                    "--repo", "forkorg/sub/priv3",
                    "--image", self.cli.DEFAULT_CNB_IMAGE,
                    "--non-interactive", "--json",
                ],
                env=env_fk,
                capture_output=True,
                text=True,
                check=True,
            ).stdout
        )
        self.assertNotIn("imageHint", o_pinit_ovr)

        o_doc = json.loads(
            subprocess.run(
                [sys.executable, str(fork_cli), "doctor", "--skip-network", "--json"],
                env=env_fk,
                capture_output=True,
                text=True,
                check=True,
            ).stdout
        )
        self.assertTrue(o_doc["ok"])
        self.assertEqual(o_doc["status"], "ok")
        self.assertEqual(o_doc["image"]["image"], "docker.cnb.cool/forkorg/sub/clouddive:latest")
        self.assertTrue(o_doc["image"]["isForkDerived"])
        img_chk = next(c for c in o_doc["checks"] if c["id"] == "image")
        self.assertEqual(img_chk["status"], "info")
        self.assertIn("CLOUDDIVE_IMAGE", img_chk["hint"])

        o_doc_ovr = json.loads(
            subprocess.run(
                [sys.executable, str(fork_cli), "doctor", "--skip-network", "--json"],
                env={**env_fk, "CLOUDDIVE_IMAGE": self.cli.DEFAULT_CNB_IMAGE},
                capture_output=True,
                text=True,
                check=True,
            ).stdout
        )
        self.assertEqual(o_doc_ovr["image"]["source"], "env")
        self.assertFalse(o_doc_ovr["image"]["isForkDerived"])
        self.assertFalse(any(c["id"] == "image" for c in o_doc_ovr["checks"]))

    def test_cnb_up_waits_for_health_runtime_and_does_not_fabricate_on_timeout(self):
        state = {"health_seq": [], "health_calls": 0, "status_runtime": True}

        class MockRuntimeHealthHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def _send(self, code, obj):
                raw = json.dumps(obj).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                path_only = self.path.split("?", 1)[0]
                if path_only == "/workspace/list":
                    self._send(200, {"list": [{
                        "sn": "cnb-rt-1",
                        "slug": "demo-org/rt-desk",
                        "status": "running",
                        "business_id": "biz-rt",
                        "branch": "main",
                        "pipeline_id": "p1",
                    }]})
                    return
                if "/-/workspace/detail/" in path_only:
                    self._send(200, {"webide": "https://webide.mock/rt"})
                    return
                if path_only == "/health":
                    idx = state["health_calls"]
                    state["health_calls"] += 1
                    seq = state["health_seq"]
                    body = seq[idx] if idx < len(seq) else seq[-1]
                    self._send(200, body)
                    return
                if path_only == "/status":
                    state["status_seen"] = True
                    self._send(200, {"ok": True, "ready": True, "chrome": True, "viewer": True, "runtime": state["status_runtime"]})
                    return
                self._send(404, {"error": path_only})

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                if length:
                    self.rfile.read(length)
                if self.path == "/viewer-ticket":
                    self._send(200, {"ok": True, "viewerPath": "/viewer/index.html?ticket=v1.9.sig"})
                    return
                self._send(404, {})

        srv, mock_base = self._start_mock_gateway(MockRuntimeHealthHandler)
        try:
            home_dir = Path(self.tmp.name) / "clouddive-home-rt-race"
            home_dir.mkdir(parents=True, exist_ok=True)
            (home_dir / "config.env").write_text(
                f"CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=demo-org/rt-desk\nCLOUDDIVE_API_ENDPOINT={mock_base}\nCLOUDDIVE_BASE_URL={mock_base}\n",
                encoding="utf-8",
            )
            (home_dir / "secrets.env").write_text(
                "CNB_TOKEN=tok_rt_secret_123456\nCLOUDDIVE_API_TOKEN=api_rt_secret_1234567890\n",
                encoding="utf-8",
            )
            os.chmod(home_dir / "secrets.env", 0o600)
            env = self._isolated_home_env(home_dir)

            # 1. Transient runtime=False flips to True on second poll -> returned health.runtime is True
            state["health_seq"] = [
                {"ok": True, "ready": True, "chrome": True, "viewer": True, "runtime": False},
                {"ok": True, "ready": True, "chrome": True, "viewer": True, "runtime": True},
            ]
            state["health_calls"] = 0
            cfg = self.cli.load_config(env=env)
            with unittest.mock.patch.object(self.cli, "workspace_base_url", return_value=mock_base):
                res_ok = self.cli.op_up(cfg, wait=5)
            self.assertTrue(res_ok["health"]["runtime"])
            self.assertTrue(res_ok["status"]["runtime"])
            self.assertGreaterEqual(state["health_calls"], 2)

            # 2. Persistent runtime=False past grace timeout -> returned truthfully as False (never fabricated)
            state["health_seq"] = [
                {"ok": True, "ready": True, "chrome": True, "viewer": True, "runtime": False},
            ]
            state["health_calls"] = 0
            state["status_runtime"] = True
            with unittest.mock.patch.object(self.cli, "workspace_base_url", return_value=mock_base):
                res_false = self.cli.op_up(cfg, wait=5)
            self.assertIs(res_false["health"]["runtime"], False)
            self.assertIs(res_false["status"]["runtime"], True)
            self.assertGreaterEqual(state["health_calls"], 2)

            # 3. Runtime becomes ready only after grace window expires (during /status) -> post-status /health refresh catches it
            state["health_calls"] = 0
            state["status_seen"] = False
            orig_get = MockRuntimeHealthHandler.do_GET

            def _flip_after_status(handler):
                if handler.path.split("?", 1)[0] == "/health" and state["status_seen"]:
                    state["health_calls"] += 1
                    handler._send(200, {"ok": True, "ready": True, "chrome": True, "viewer": True, "runtime": True})
                    return
                return orig_get(handler)

            with unittest.mock.patch.object(MockRuntimeHealthHandler, "do_GET", _flip_after_status), \
                 unittest.mock.patch.object(self.cli, "workspace_base_url", return_value=mock_base):
                res_refresh = self.cli.op_up(cfg, wait=5)
            self.assertIs(res_refresh["health"]["runtime"], True)
            self.assertIs(res_refresh["status"]["runtime"], True)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_cnb_introspect_verification_and_doctor_diagnostics(self):
        all_required = list(self.cli.CNB_REQUIRED_SCOPES)
        full_scopes = all_required + [self.cli.CNB_AUTO_CREATE_SCOPE]
        now_utc = datetime.datetime.now(datetime.timezone.utc)
        soon_iso = (now_utc + datetime.timedelta(days=5)).strftime("%Y-%m-%dT%H:%M:%SZ")
        far_iso = (now_utc + datetime.timedelta(days=120)).strftime("%Y-%m-%dT%H:%M:%SZ")

        mode = {"status": 200, "body": {}, "user_calls": 0}
        secret_tok = "cnb_intro_secret_987654321"

        class MockIntrospectHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def _send(self, code, obj):
                raw = json.dumps(obj).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                if self.headers.get("Authorization") != f"Bearer {secret_tok}":
                    self._send(401, {"errmsg": "invalid token"})
                    return
                path_only = self.path.split("?", 1)[0]
                if path_only == "/user/token/introspect":
                    self._send(mode["status"], mode["body"])
                    return
                if path_only == "/user":
                    mode["user_calls"] += 1
                    self._send(200, {"username": "fallback-alice"})
                    return
                self._send(404, {})

        srv, mock_api = self._start_mock_gateway(MockIntrospectHandler)
        try:
            # 1. Valid token without account-profile:r (and with repo-cnb-detail:rw satisfying :r) succeeds via introspect without calling /user
            rw_superset = [("repo-cnb-detail:rw" if s == "repo-cnb-detail:r" else s) for s in full_scopes]
            mode.update(status=200, user_calls=0, body={
                "token_type": "personal",
                "username": "alice-u",
                "scopes": rw_superset,
                "resource": {"range": "all"},
                "expired_at": far_iso,
            })
            v_ok = self.cli.verify_cnb_token(secret_tok, api_endpoint=mock_api)
            self.assertTrue(v_ok["ok"])
            self.assertEqual(v_ok["verificationMethod"], "introspect")
            self.assertEqual(v_ok["missingScopes"], [])
            self.assertTrue(v_ok["hasAutoCreateScope"])
            self.assertTrue(v_ok["resourceOk"])
            self.assertFalse(v_ok["expiresSoon"])
            self.assertEqual(mode["user_calls"], 0)

            # 2. Missing required scopes + account-engage:r does NOT satisfy account-engage:rw
            mode["body"] = {
                "username": "alice-u",
                "scopes": ["repo-basic-info:r", "repo-code:rw", "account-engage:r"],
                "resource": {"range": "select", "type": "group", "path": "my-org"},
            }
            v_miss = self.cli.verify_cnb_token(secret_tok, api_endpoint=mock_api)
            self.assertFalse(v_miss["ok"])
            self.assertTrue(v_miss["authenticated"])
            self.assertIn("repo-release:rw", v_miss["missingScopes"])
            self.assertIn("account-engage:rw", v_miss["missingScopes"])
            self.assertIn("repo-release:rw", v_miss["missingScopeDetails"])
            self.assertTrue(v_miss["resourceOk"])

            # 3. Resource scope none and select(repo) are flagged as invalid
            for bad_res, expected_issue in [
                ({"range": "none"}, "none"),
                ({"range": "select", "type": "repo", "path": "my-org/single"}, "select_repo"),
            ]:
                mode["body"] = {"username": "alice-u", "scopes": full_scopes, "resource": bad_res}
                v_res = self.cli.verify_cnb_token(secret_tok, api_endpoint=mock_api)
                self.assertFalse(v_res["ok"])
                self.assertIs(v_res["resourceOk"], False)
                self.assertEqual(v_res["resourceIssue"], expected_issue)
                self.assertIn("Group", v_res["resourceMessage"])

            # 4. Expiring soon + missing optional group-resource:rw -> ok=True, doctor warns non-blockingly
            home_dir = Path(self.tmp.name) / "clouddive-home-intro-doc"
            home_dir.mkdir(parents=True, exist_ok=True)
            (home_dir / "config.env").write_text(
                f"CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=my-org/desk\nCLOUDDIVE_AUTO_CREATE_REPO=true\nCLOUDDIVE_API_ENDPOINT={mock_api}\n",
                encoding="utf-8",
            )
            (home_dir / "secrets.env").write_text(
                f"CNB_TOKEN={secret_tok}\nCLOUDDIVE_API_TOKEN=api_intro_tok_1234567890\n",
                encoding="utf-8",
            )
            os.chmod(home_dir / "secrets.env", 0o600)
            env = self._isolated_home_env(home_dir)

            mode["body"] = {
                "username": "alice-u",
                "scopes": all_required,
                "resource": {"range": "select", "type": "group", "path": "my-org"},
                "expired_at": soon_iso,
            }
            p_warn = subprocess.run([sys.executable, str(CLI_PATH), "doctor", "--json"], env=env, capture_output=True, text=True, check=True)
            self.assertNotIn(secret_tok, p_warn.stdout + p_warn.stderr)
            d_warn = json.loads(p_warn.stdout)
            self.assertTrue(d_warn["ok"])
            self.assertEqual(d_warn["status"], "warn")
            tchk = next(c for c in d_warn["checks"] if c["id"] == "platform_token")
            self.assertEqual(tchk["status"], "warn")
            self.assertTrue(tchk["expiresSoon"])
            self.assertEqual(tchk["missingAutoCreateScopes"], ["group-resource:rw"])

            # 5. Group mismatch between token resource.path and CLOUDDIVE_REPO warns non-blockingly
            mode["body"] = {
                "username": "alice-u",
                "scopes": full_scopes,
                "resource": {"range": "select", "type": "group", "path": "other-org"},
                "expired_at": far_iso,
            }
            d_mis = json.loads(
                subprocess.run([sys.executable, str(CLI_PATH), "doctor", "--json"], env=env, capture_output=True, text=True, check=True).stdout
            )
            self.assertTrue(d_mis["ok"])
            tchk_mis = next(c for c in d_mis["checks"] if c["id"] == "platform_token")
            self.assertEqual(tchk_mis["status"], "warn")
            self.assertTrue(tchk_mis.get("resourceMismatch"))

            # 6. 401 on introspect fails without fallback to /user; 404 falls back gracefully to /user
            mode["user_calls"] = 0
            v_401 = self.cli.verify_cnb_token("wrong_tok", api_endpoint=mock_api)
            self.assertFalse(v_401["ok"])
            self.assertEqual(v_401["httpStatus"], 401)
            self.assertEqual(mode["user_calls"], 0)

            mode.update(status=404, body={"errmsg": "not found"}, user_calls=0)
            v_fb = self.cli.verify_cnb_token(secret_tok, api_endpoint=mock_api)
            self.assertTrue(v_fb["ok"])
            self.assertEqual(v_fb["verificationMethod"], "user_fallback")
            self.assertEqual(v_fb["user"], "fallback-alice")
            self.assertEqual(mode["user_calls"], 1)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_cnb_resolve_repo_owner_priority_urls_and_multi_group_handling(self):
        api_state = {"introspect": {}, "groups": []}
        bare_root = Path(self.tmp.name) / "cnb-owner-bare"
        bare_root.mkdir(parents=True, exist_ok=True)
        non_git = Path(self.tmp.name) / "cnb-owner-nongit"
        non_git.mkdir(parents=True, exist_ok=True)

        def make_git(name, url):
            r = Path(self.tmp.name) / name
            r.mkdir(parents=True, exist_ok=True)
            subprocess.run(["git", "init", str(r)], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(r), "remote", "add", "origin", url], check=True, capture_output=True)
            return r

        fork_git = make_git("cnb-owner-fork", "https://cnb.cool/fork-org/clouddive.git")
        upstream_git = make_git("cnb-owner-upstream", "https://cnb.cool/yuwen-gueen/clouddive.git")

        class MockOwnerHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def _send(self, code, obj):
                raw = json.dumps(obj).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                path_only = self.path.split("?", 1)[0]
                if path_only == "/user/token/introspect":
                    self._send(200, api_state["introspect"])
                    return
                if path_only == "/user/groups":
                    self._send(200, api_state["groups"])
                    return
                if path_only == "/user":
                    self._send(200, {"username": "personal-username", "login": "gh-login-user"})
                    return
                self._send(404, {})

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8") or "{}") if length else {}
                if self.path.endswith("/-/repos"):
                    owner = self.path.lstrip("/")[:-len("/-/repos")]
                    rname = body.get("name", "")
                    slug = f"{owner}/{rname}"
                    bp = bare_root / f"{slug}.git"
                    bp.parent.mkdir(parents=True, exist_ok=True)
                    subprocess.run(["git", "init", "--bare", str(bp)], check=True, capture_output=True)
                    self._send(201, {"path": slug, "name": rname, "visibility_level": "Private", "clone_url": f"file://{bp}"})
                    return
                self._send(404, {})

        srv, mock_api = self._start_mock_gateway(MockOwnerHandler)
        try:
            full_scopes = list(self.cli.CNB_REQUIRED_SCOPES) + [self.cli.CNB_AUTO_CREATE_SCOPE]
            api_state["introspect"] = {
                "username": "personal-username",
                "scopes": full_scopes,
                "resource": {"range": "select", "type": "group", "path": "scoped-org"},
            }
            api_state["groups"] = [{"path": "solo-org"}]

            # 1. Explicit --owner extracts first segment from cnb.cool URLs and preserves subgroups
            self.assertEqual(
                self.cli._resolve_repo_owner("cnb", explicit_owner="https://cnb.cool/url-org/clouddive", project_cfg={"CLOUDDIVE_REPO": "cfg-org/r"}, repo_root=fork_git),
                "url-org",
            )
            self.assertEqual(
                self.cli._resolve_repo_owner("cnb", explicit_owner="https://cnb.cool/url-org/-/settings"),
                "url-org",
            )
            self.assertEqual(
                self.cli._resolve_repo_owner("cnb", explicit_owner="url-org/sub-team"),
                "url-org/sub-team",
            )
            with self.assertRaises(self.cli.CloudDiveError):
                self.cli._resolve_repo_owner("cnb", explicit_owner="https://example.com/not-cnb")

            # 2. Existing CLOUDDIVE_REPO / CLOUDDIVE_SECRETS_REPO beats fork origin
            self.assertEqual(
                self.cli._resolve_repo_owner("cnb", project_cfg={"CLOUDDIVE_REPO": "cfg-org/desk"}, repo_root=fork_git),
                "cfg-org",
            )
            self.assertEqual(
                self.cli._resolve_repo_owner("cnb", secrets_repo="sec-org/secrets", repo_root=fork_git),
                "sec-org",
            )

            # 3. Non-upstream CNB fork origin beats introspect resource.path; upstream yuwen-gueen is excluded
            self.assertEqual(
                self.cli._resolve_repo_owner("cnb", api_endpoint=mock_api, cnb_token="tok", repo_root=fork_git),
                "fork-org",
            )
            # 4. Upstream excluded -> introspect resource.path (select + group) beats /user/groups
            self.assertEqual(
                self.cli._resolve_repo_owner("cnb", api_endpoint=mock_api, cnb_token="tok", repo_root=upstream_git),
                "scoped-org",
            )

            # 5a. resource.range=all -> single /user/groups org auto-selected (never personal-username!)
            api_state["introspect"]["resource"] = {"range": "all"}
            self.assertEqual(
                self.cli._resolve_repo_owner("cnb", api_endpoint=mock_api, cnb_token="tok", repo_root=non_git),
                "solo-org",
            )

            # 5b. Multiple /user/groups -> returns "" non-interactively and lists candidates; interactive picks by number
            api_state["groups"] = [{"path": "org-alpha"}, {"path": "org-beta"}]
            self.assertEqual(
                self.cli._resolve_repo_owner("cnb", api_endpoint=mock_api, cnb_token="tok", repo_root=non_git),
                "",
            )
            home_multi = Path(self.tmp.name) / "clouddive-home-multi-org"
            env_multi = self._isolated_home_env(
                home_multi,
                CLOUDDIVE_API_ENDPOINT=mock_api,
                CLOUDDIVE_CNB_GIT_BASE_URL=f"file://{bare_root}",
            )
            p_multi_fail = subprocess.run(
                [sys.executable, str(CLI_PATH), "init", "--backend", "cnb", "--cnb-token", "tok_m", "--create-repo", "--generate-keys"],
                env=env_multi,
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(p_multi_fail.returncode, 0)
            self.assertIn("org-alpha", p_multi_fail.stderr)
            self.assertIn("org-beta", p_multi_fail.stderr)

            p_multi_pick = subprocess.run(
                [sys.executable, str(CLI_PATH), "init"],
                input="1\n\npickbot\ntok_m\n2\nn\n\n\n",
                env=env_multi,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertIn("org-alpha", p_multi_pick.stdout)
            self.assertIn("org-beta", p_multi_pick.stdout)
            self.assertEqual(self.cli.parse_env_file(home_multi / "config.env")["CLOUDDIVE_REPO"], "org-beta/clouddive-pickbot")

            # 5c. Zero /user/groups -> never returns username; guides creating an organization
            api_state["groups"] = []
            self.assertEqual(
                self.cli._resolve_repo_owner("cnb", api_endpoint=mock_api, cnb_token="tok", repo_root=non_git),
                "",
            )
            home_zero = Path(self.tmp.name) / "clouddive-home-zero-org"
            env_zero = self._isolated_home_env(home_zero, CLOUDDIVE_API_ENDPOINT=mock_api)
            p_zero = subprocess.run(
                [sys.executable, str(CLI_PATH), "init", "--backend", "cnb", "--cnb-token", "tok_z", "--create-repo", "--generate-keys"],
                env=env_zero,
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(p_zero.returncode, 0)
            self.assertNotIn("personal-username", p_zero.stderr)
            self.assertIn("https://cnb.cool", p_zero.stderr)

            # 6. Pasting a full CNB repo URL into interactive init normalizes to org/repo
            home_url = Path(self.tmp.name) / "clouddive-home-url-paste"
            env_url = self._isolated_home_env(home_url, CLOUDDIVE_API_ENDPOINT=mock_api)
            subprocess.run(
                [sys.executable, str(CLI_PATH), "init"],
                input="1\nhttps://cnb.cool/pasted-org/my-desk/-/tree/main\ntok_u\n\n\n",
                env=env_url,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertEqual(self.cli.parse_env_file(home_url / "config.env")["CLOUDDIVE_REPO"], "pasted-org/my-desk")

            # 7. GitHub backend keeps original username behavior unchanged
            self.assertEqual(
                self.cli._resolve_repo_owner("github", api_endpoint=mock_api, github_token="gh_tok", repo_root=non_git),
                "gh-login-user",
            )
        finally:
            srv.shutdown()
            srv.server_close()

    def test_cpus_and_resolution_validation_precedence_and_cnb_lossless_patch(self):
        # 1. Validation & gentle non-common tier hint
        self.assertEqual(self.cli.validate_cpus(8), 8)
        self.assertEqual(self.cli.validate_cpus("32"), 32)
        self.assertEqual(self.cli.validate_cpus("64"), 64)
        self.assertEqual(self.cli.validate_cpus("12"), 12)
        self.assertEqual(self.cli.cpu_tier_hint(16), "")
        self.assertIn("outside common tiers", self.cli.cpu_tier_hint(12))
        for bad_c in (0, -4, "0", "-2", "4.5", "abc", True, False, ""):
            with self.assertRaises(self.cli.CloudDiveError, msg=f"cpus={bad_c!r}"):
                self.cli.validate_cpus(bad_c)

        self.assertEqual(self.cli.validate_resolution("default"), "1920x1080")
        self.assertEqual(self.cli.validate_resolution("1280x800"), "1280x800")
        self.assertEqual(
            self.cli.PRESET_RESOLUTIONS,
            ("1280x800", "1440x900", "1600x900", "1920x1080", "1920x1200", "2560x1440"),
        )
        self.assertEqual(self.cli.validate_resolution("AUTO"), "auto")
        self.assertEqual(self.cli.validate_resolution("1920X1080"), "1920x1080")
        self.assertEqual(self.cli.validate_resolution("640x480"), "640x480")
        self.assertEqual(self.cli.validate_resolution("3840x2160"), "3840x2160")
        for bad_r in ("1281x800", "1280x801", "320x240", "4096x2160", "invalid", ""):
            with self.assertRaises(self.cli.CloudDiveError, msg=f"res={bad_r!r}"):
                self.cli.validate_resolution(bad_r)

        # 2. Unified precedence: flag > env > profile > project > root > default
        home = Path(self.tmp.name) / "clouddive-home-spec-prec"
        (home / "projects" / "appx" / "profiles" / "bot1").mkdir(parents=True, exist_ok=True)
        (home / "profiles" / "defbot").mkdir(parents=True, exist_ok=True)
        (home / "config.env").write_text(
            "CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=org/root\nCLOUDDIVE_CPUS=4\nCLOUDDIVE_RESOLUTION=1440x900\n",
            encoding="utf-8",
        )
        (home / "profiles" / "defbot" / "config.env").write_text(
            "CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=org/defbot\n",
            encoding="utf-8",
        )
        (home / "projects" / "appx" / "config.env").write_text(
            "CLOUDDIVE_CPUS=8\nCLOUDDIVE_RESOLUTION=1600x1000\n",
            encoding="utf-8",
        )
        (home / "projects" / "appx" / "profiles" / "bot1" / "config.env").write_text(
            "CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=org/bot1\n",
            encoding="utf-8",
        )
        base_env = self._isolated_home_env(home)
        # Default-project isolated subprofile inherits root spec
        cfg_defbot = self.cli.load_config(env=base_env, profile_override="defbot")
        sp_defbot = self.cli.resolve_effective_spec(cfg_defbot)
        self.assertEqual((sp_defbot["cpus"], sp_defbot["cpusSource"]), (4, "root"))
        self.assertEqual((sp_defbot["resolution"], sp_defbot["resolutionSource"]), ("1440x900", "root"))
        # Project beats root
        cfg_bot1 = self.cli.load_config(env=base_env, project_override="appx", profile_override="bot1")
        sp_proj = self.cli.resolve_effective_spec(cfg_bot1)
        self.assertEqual((sp_proj["cpus"], sp_proj["cpusSource"]), (8, "project"))
        self.assertEqual((sp_proj["resolution"], sp_proj["resolutionSource"]), ("1600x1000", "project"))
        # Profile beats project
        (home / "projects" / "appx" / "profiles" / "bot1" / "config.env").write_text(
            "CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=org/bot1\nCLOUDDIVE_CPUS=16\nCLOUDDIVE_RESOLUTION=1920x1080\n",
            encoding="utf-8",
        )
        cfg_bot1 = self.cli.load_config(env=base_env, project_override="appx", profile_override="bot1")
        sp_prof = self.cli.resolve_effective_spec(cfg_bot1)
        self.assertEqual((sp_prof["cpus"], sp_prof["cpusSource"]), (16, "profile"))
        self.assertEqual((sp_prof["resolution"], sp_prof["resolutionSource"]), ("1920x1080", "profile"))
        # Env beats profile
        cfg_env = self.cli.load_config(
            env={**base_env, "CLOUDDIVE_CPUS": "32", "CLOUDDIVE_RESOLUTION": "auto"},
            project_override="appx",
            profile_override="bot1",
        )
        sp_env = self.cli.resolve_effective_spec(cfg_env)
        self.assertEqual((sp_env["cpus"], sp_env["cpusSource"]), (32, "env"))
        self.assertEqual((sp_env["resolution"], sp_env["resolutionSource"]), ("auto", "env"))
        # Flag beats env
        sp_flag = self.cli.resolve_effective_spec(cfg_env, cpus=64, resolution="2560x1440")
        self.assertEqual((sp_flag["cpus"], sp_flag["cpusSource"]), (64, "flag"))
        self.assertEqual((sp_flag["resolution"], sp_flag["resolutionSource"]), ("2560x1440", "flag"))

        # 3. Lossless patch_cnb_yaml_spec preserves comments, other pipelines, custom keys, CRLF
        sample = (
            "# Top user comment\r\n"
            "main:\r\n"
            "  push:\r\n"
            "    - runner:\r\n"
            "        cpus: 2  # keep push cpus\r\n"
            "$:\r\n"
            "  vscode:\r\n"
            "    - runner:\r\n"
            "        # cpus: 99 commented\r\n"
            "        cpus: 4  # inline keep\r\n"
            "        tags: cnb:arch:amd64\r\n"
            "      custom_block:\r\n"
            "        keep: true\r\n"
            "      env:\r\n"
            "        CLOUDDIVE_PORT: \"18866\"\r\n"
            "        # CLOUDDIVE_RESOLUTION: \"1920x1200\"\r\n"
        )
        # No-op when unchanged (cpus=4, resolution=default while unset)
        same, ch0 = self.cli.patch_cnb_yaml_spec(sample, cpus=4, resolution="default")
        self.assertEqual(ch0, [])
        self.assertEqual(same, sample)

        patched, ch1 = self.cli.patch_cnb_yaml_spec(sample, cpus=8, resolution="1920x1200")
        self.assertEqual(ch1, ["cpus", "resolution"])
        self.assertIn("# Top user comment\r\n", patched)
        self.assertIn("cpus: 2  # keep push cpus\r\n", patched)
        self.assertIn("# cpus: 99 commented\r\n", patched)
        self.assertIn("cpus: 8  # inline keep\r\n", patched)
        self.assertIn("tags: cnb:arch:amd64\r\n", patched)
        self.assertIn("keep: true\r\n", patched)
        self.assertIn('CLOUDDIVE_RESOLUTION: "1920x1200"\r\n', patched)
        self.assertIn('# CLOUDDIVE_RESOLUTION: "1920x1200"\r\n', patched)

        # Updating existing CLOUDDIVE_RESOLUTION back to default writes "1920x1080"
        patched2, ch2 = self.cli.patch_cnb_yaml_spec(patched, resolution="default")
        self.assertEqual(ch2, ["resolution"])
        self.assertIn('        CLOUDDIVE_RESOLUTION: "1920x1080"\r\n', patched2)
        # Explicit legacy 1280x800 remains selectable
        patched3, ch3 = self.cli.patch_cnb_yaml_spec(patched2, resolution="1280x800")
        self.assertEqual(ch3, ["resolution"])
        self.assertIn('        CLOUDDIVE_RESOLUTION: "1280x800"\r\n', patched3)

        # Missing anchors & flow-style & tabs raise CloudDiveError instead of overwriting
        for bad_yml in (
            "main:\n  push: []\n",
            "$:\n  tag_push: []\n",
            "$:\n  vscode:\n    - docker:\n        image: x\n",
            "$:\n  vscode:\n    - runner: { cpus: 4 }\n",
            "$:\n\tvscode:\n\t\t- runner:\n\t\t\tcpus: 4\n",
        ):
            with self.assertRaises(self.cli.CloudDiveError):
                self.cli.patch_cnb_yaml_spec(bad_yml, cpus=8)
        with self.assertRaises(self.cli.CloudDiveError):
            self.cli.patch_cnb_yaml_spec("$:\n  vscode:\n    - runner:\n        cpus: 4\n", resolution="1920x1200")

        # render_cnb_bootstrap_yaml omits CLOUDDIVE_RESOLUTION for default and includes it for non-default
        r_def = self.cli.render_cnb_bootstrap_yaml(secrets_file_url="https://cnb.cool/o/secrets/-/blob/main/a.yml")
        self.assertIn("cpus: 4", r_def)
        self.assertNotIn('\n        CLOUDDIVE_RESOLUTION:', r_def)
        r_hi = self.cli.render_cnb_bootstrap_yaml(
            secrets_file_url="https://cnb.cool/o/secrets/-/blob/main/a.yml", cpus=8, resolution="1920x1200"
        )
        self.assertIn("cpus: 8", r_hi)
        self.assertIn('CLOUDDIVE_RESOLUTION: "1920x1200"', r_hi)

        # 4. CnbBackend.up syncs .cnb.yml only on explicit change, never pushes when unchanged, never force-restarts running instance
        bare_root = Path(self.tmp.name) / "bare-cnb-spec"
        bare_repo = bare_root / "demo-org" / "spec-desk.git"
        bare_repo.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(["git", "init", "--bare", str(bare_repo)], check=True, capture_output=True)
        seed_dir = Path(self.tmp.name) / "seed-cnb-spec"
        subprocess.run(["git", "clone", f"file://{bare_repo}", str(seed_dir)], check=True, capture_output=True)
        subprocess.run(["git", "checkout", "-B", "main"], cwd=seed_dir, check=True, capture_output=True)
        init_yml = (
            "# user header\n"
            "$:\n"
            "  vscode:\n"
            "    - runner:\n"
            "        cpus: 4  # keep\n"
            "      custom: yes\n"
            "      env:\n"
            "        CLOUDDIVE_PORT: \"18866\"\n"
        )
        (seed_dir / ".cnb.yml").write_text(init_yml, encoding="utf-8")
        subprocess.run(["git", "add", ".cnb.yml"], cwd=seed_dir, check=True, capture_output=True)
        subprocess.run(
            ["git", "-c", "commit.gpgsign=false", "-c", "user.name=T", "-c", "user.email=t@local", "commit", "-m", "init"],
            cwd=seed_dir, check=True, capture_output=True,
        )
        subprocess.run(["git", "push", "-u", "origin", "main"], cwd=seed_dir, check=True, capture_output=True)

        def _commit_count():
            return int(subprocess.check_output(["git", "--git-dir", str(bare_repo), "rev-list", "--count", "main"], text=True).strip())

        def _remote_yml():
            return subprocess.check_output(["git", "--git-dir", str(bare_repo), "show", "main:.cnb.yml"], text=True)

        cnb_state = {"running": [], "stop_calls": 0, "delete_calls": 0, "start_calls": 0, "status_cpus": 4, "status_res": "1920x1080"}

        class MockCnbSpecHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass
            def _send(self, code, obj):
                raw = json.dumps(obj).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
            def do_GET(self):
                p = self.path.split("?", 1)[0]
                if p == "/workspace/list":
                    self._send(200, {"list": list(cnb_state["running"])})
                elif p == "/demo-org/spec-desk":
                    self._send(200, {"path": "demo-org/spec-desk", "visibility_level": "Private", "clone_url": f"file://{bare_repo}"})
                elif p.startswith("/demo-org/spec-desk/-/git/contents/.cnb.yml"):
                    self._send(200, {"name": ".cnb.yml", "content": base64.b64encode(_remote_yml().encode("utf-8")).decode("ascii"), "encoding": "base64"})
                elif p.startswith("/demo-org/spec-desk/-/workspace/detail/"):
                    self._send(200, {"webide": ""})
                elif p == "/health":
                    self._send(200, {"ok": True, "ready": True, "chrome": True, "viewer": True, "runtime": True})
                elif p == "/status":
                    self._send(200, {"ok": True, "ready": True, "cpus": cnb_state["status_cpus"], "resolution": cnb_state["status_res"]})
                else:
                    self._send(404, {"error": p})
            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                if length:
                    self.rfile.read(length)
                if self.path == "/demo-org/spec-desk/-/workspace/start":
                    cnb_state["start_calls"] += 1
                    cnb_state["running"] = [{"sn": "sn-spec-1", "slug": "demo-org/spec-desk", "business_id": "biz-1", "status": "running"}]
                    self._send(200, {"sn": "sn-spec-1"})
                elif self.path == "/workspace/stop":
                    cnb_state["stop_calls"] += 1
                    self._send(200, {})
                elif self.path == "/workspace/delete":
                    cnb_state["delete_calls"] += 1
                    self._send(200, {})
                elif self.path == "/viewer-ticket":
                    self._send(200, {"ok": True, "viewerPath": "/viewer/index.html?ticket=t1"})
                else:
                    self._send(404, {})

        srv, mock_base = self._start_mock_gateway(MockCnbSpecHandler)
        try:
            h2 = Path(self.tmp.name) / "clouddive-home-cnb-spec"
            h2.mkdir(parents=True, exist_ok=True)
            (h2 / "config.env").write_text(
                f"CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=demo-org/spec-desk\nCLOUDDIVE_API_ENDPOINT={mock_base}\nCLOUDDIVE_CPUS=16\n",
                encoding="utf-8",
            )
            secret_tok = "cnb_tok_never_leak_987654"
            (h2 / "secrets.env").write_text(
                f"CNB_TOKEN={secret_tok}\nCLOUDDIVE_API_TOKEN=api_spec_secret_1234567890\n",
                encoding="utf-8",
            )
            os.chmod(h2 / "secrets.env", 0o600)
            env2 = self._isolated_home_env(h2, CLOUDDIVE_CNB_GIT_BASE_URL=f"file://{bare_root}")
            cfg2 = self.cli.load_config(env=env2)

            # Doctor & profile status report cpus/resolution without leaking secrets
            doc = self.cli.op_doctor(cfg2, skip_network=True)
            self.assertEqual(doc["cpus"], 16)
            self.assertEqual(doc["resolution"], "1920x1080")
            self.assertNotIn(secret_tok, json.dumps(doc))
            pst = self.cli.op_profile_status(cfg2)
            self.assertEqual(pst["cpus"], 16)
            self.assertEqual(pst["resolution"], "1920x1080")

            # Omitting --cpus / --resolution on `up` MUST NOT touch remote .cnb.yml even though config.env has CLOUDDIVE_CPUS=16
            with mock.patch.object(self.cli, "workspace_base_url", return_value=mock_base):
                u0 = self.cli.op_up(cfg2, wait=5)
                self.assertEqual(_commit_count(), 1)
                self.assertTrue(u0["startedNew"])
                self.assertNotIn("configUpdated", u0)

                # Explicit --cpus 4 (same as .cnb.yml) -> no commit pushed, no restartRequired
                u_same = self.cli.op_up(cfg2, wait=5, cpus=4)
                self.assertEqual(_commit_count(), 1)
                self.assertFalse(u_same["configUpdated"])
                self.assertFalse(u_same["restartRequired"])

                # Explicit --cpus 8 --resolution 1920x1200 while running -> patches .cnb.yml, NO stop/delete, restartRequired=True
                u_chg = self.cli.op_up(cfg2, wait=5, cpus=8, resolution="1920x1200")
                self.assertEqual(_commit_count(), 2)
                self.assertFalse(u_chg["startedNew"])
                self.assertTrue(u_chg["configUpdated"])
                self.assertEqual(u_chg["configChanges"], ["cpus", "resolution"])
                self.assertTrue(u_chg["restartRequired"])
                self.assertIn("down", u_chg["restartHint"])
                self.assertIn("up", u_chg["restartHint"])
                self.assertEqual(cnb_state["stop_calls"], 0)
                self.assertEqual(cnb_state["delete_calls"], 0)
                ry = _remote_yml()
                self.assertIn("# user header", ry)
                self.assertIn("cpus: 8  # keep", ry)
                self.assertIn("custom: yes", ry)
                self.assertIn('CLOUDDIVE_RESOLUTION: "1920x1200"', ry)
                self.assertNotIn(secret_tok, ry)
                log_txt = subprocess.check_output(["git", "--git-dir", str(bare_repo), "log", "-n", "1"], text=True)
                self.assertNotIn(secret_tok, log_txt)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_mcp_clouddive_up_optional_cpus_and_resolution_schema_and_dispatch(self):
        self.assertEqual(len(self.cli.MCP_TOOLS), 18)
        tools_by_name = {t["name"]: t for t in self.cli.MCP_TOOLS}
        up_tool = tools_by_name["clouddive_up"]
        schema = up_tool["inputSchema"]
        self.assertFalse(schema.get("required"))
        self.assertIs(schema.get("additionalProperties"), False)
        props = schema["properties"]
        for legacy_key in ("branch", "wait", "machine", "location"):
            self.assertIn(legacy_key, props)
        self.assertEqual(props["cpus"]["type"], "integer")
        self.assertEqual(props["cpus"]["minimum"], 1)
        self.assertEqual(props["resolution"]["type"], "string")
        self.assertIn("default 1920x1080", tools_by_name["clouddive_desktop"]["description"])
        self.assertIn("width-1", tools_by_name["clouddive_desktop"]["inputSchema"]["properties"]["x"]["description"])
        self.assertIn("height-1", tools_by_name["clouddive_overlay"]["inputSchema"]["properties"]["y"]["description"])

        home = Path(self.tmp.name) / "clouddive-home-mcp-spec"
        home.mkdir(parents=True, exist_ok=True)
        env = self._isolated_home_env(home)
        cfg = self.cli.load_config(env=env)

        calls = []
        def _fake_up(c, **kwargs):
            calls.append(kwargs)
            return {"ok": True}

        with mock.patch.object(self.cli, "op_up", side_effect=_fake_up):
            self.cli.dispatch_mcp_tool(cfg, "clouddive_up", {})
            self.cli.dispatch_mcp_tool(cfg, "clouddive_up", {"cpus": 8, "resolution": "1920x1200", "machine": "premiumLinux"})
        self.assertIsNone(calls[0]["cpus"])
        self.assertIsNone(calls[0]["resolution"])
        self.assertEqual(calls[1]["cpus"], 8)
        self.assertEqual(calls[1]["resolution"], "1920x1200")
        self.assertEqual(calls[1]["machine"], "premiumLinux")

        # Invalid cpus / resolution return structured MCP isError without calling backend
        for bad_args in ({"cpus": 0}, {"cpus": True}, {"cpus": 1.5}, {"resolution": "1281x800"}, {"resolution": "bogus"}):
            resp = self.cli.handle_mcp_request(
                cfg,
                {"jsonrpc": "2.0", "id": 42, "method": "tools/call", "params": {"name": "clouddive_up", "arguments": bad_args}},
            )
            self.assertTrue(resp["result"]["isError"], msg=f"bad_args={bad_args}")
            payload = json.loads(resp["result"]["content"][0]["text"])
            self.assertFalse(payload["ok"])
            self.assertTrue(payload["error"])

    def test_cli_and_mcp_browser_desktop_quiet_flag(self):
        self.assertEqual(len(self.cli.MCP_TOOLS), 18)
        tools_by_name = {t["name"]: t for t in self.cli.MCP_TOOLS}
        for tool_name in ("clouddive_browser", "clouddive_desktop"):
            schema = tools_by_name[tool_name]["inputSchema"]
            self.assertEqual(schema["required"], ["action"])
            self.assertIn("quiet", schema["properties"])
            self.assertEqual(schema["properties"]["quiet"]["type"], "boolean")

        parser = self.cli.build_parser()
        br_args = parser.parse_args(["browser", "click", "--ref", "5", "--quiet"])
        self.assertTrue(br_args.quiet)
        dt_args = parser.parse_args(["desktop", "click", "--x", "10", "--y", "20", "--quiet"])
        self.assertTrue(dt_args.quiet)
        br_json_args = parser.parse_args(["browser", "json", "--payload", '{"action":"open","url":"https://example.com"}', "--quiet"])
        self.assertTrue(br_json_args.quiet)

        br_calls = []
        dt_calls = []
        with mock.patch.object(
            self.cli,
            "op_browser",
            side_effect=lambda cfg, payload, out_path=None: (br_calls.append(dict(payload)), {"exitCode": 0, "result": {"ok": True}})[1],
        ), mock.patch.object(
            self.cli,
            "op_desktop",
            side_effect=lambda cfg, payload, out_path=None: (dt_calls.append(dict(payload)), {"exitCode": 0, "result": {"ok": True}})[1],
        ):
            with mock.patch("sys.stdout", io.StringIO()):
                self.cli.cmd_browser({}, br_args)
                self.cli.cmd_browser({}, br_json_args)
                self.cli.cmd_desktop({}, dt_args)
            self.cli.dispatch_mcp_tool({}, "clouddive_browser", {"action": "click", "ref": 7, "quiet": True})
            self.cli.dispatch_mcp_tool({}, "clouddive_desktop", {"action": "click", "x": 30, "y": 40, "quiet": True})

        self.assertEqual(br_calls[0], {"action": "click", "ref": 5, "quiet": True})
        self.assertEqual(br_calls[1], {"action": "open", "url": "https://example.com", "quiet": True})
        self.assertEqual(br_calls[2], {"action": "click", "ref": 7, "quiet": True})
        self.assertEqual(dt_calls[0], {"action": "click", "x": 10, "y": 20, "quiet": True})
        self.assertEqual(dt_calls[1], {"action": "click", "x": 30, "y": 40, "quiet": True})

    def test_status_version_drift_detection_and_cli_output(self):
        # 1. Pure version drift evaluator checks
        d_missing = self.cli.evaluate_version_drift(None, None, local_version="1.0.0", backend="cnb")
        self.assertTrue(d_missing["versionDrift"])
        self.assertEqual(d_missing["status"], "missing")
        self.assertIn("clouddive down && clouddive up", d_missing["upgradeHint"])

        d_old = self.cli.evaluate_version_drift("0.9.5", "abcdef1234567890", local_version="1.0.0", backend="github")
        self.assertTrue(d_old["versionDrift"])
        self.assertEqual(d_old["status"], "outdated")
        self.assertIn("0.9.5", d_old["upgradeHint"])
        self.assertIn("abcdef12", d_old["upgradeHint"])
        self.assertIn("--backend github", d_old["upgradeHint"])

        d_same = self.cli.evaluate_version_drift("1.0.0", "abcdef1234567890", local_version="1.0.0", backend="cnb")
        self.assertFalse(d_same["versionDrift"])
        self.assertEqual(d_same["status"], "ok")
        self.assertIsNone(d_same["upgradeHint"])

        d_ahead = self.cli.evaluate_version_drift("1.2.0", "abcdef12", local_version="1.0.0", backend="cnb")
        self.assertFalse(d_ahead["versionDrift"])
        self.assertEqual(d_ahead["status"], "ahead")
        self.assertIsNone(d_ahead["upgradeHint"])

        # 2. End-to-end op_status & cmd_status (text + --json) against mock /health
        health_payload = {"ok": True, "ready": True, "chrome": True, "viewer": True}

        class VersionMockHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, fmt, *args):
                pass

            def _send(self, code, data):
                raw = json.dumps(data).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                p = self.path.split("?", 1)[0]
                if p == "/health":
                    self._send(200, health_payload)
                    return
                if p == "/status":
                    self._send(200, {"ok": True, "ready": True, "chrome": True, "viewer": True, "idleMs": 100, "idleTimeoutMs": 0})
                    return
                self._send(404, {"error": "not found"})

        srv, base_url = self._start_mock_gateway(VersionMockHandler)
        try:
            home = Path(self.tmp.name) / "clouddive-home-ver-drift"
            home.mkdir(parents=True, exist_ok=True)
            env = self._isolated_home_env(home)
            cfg = self.cli.load_config(env=env)
            cfg["CLOUDDIVE_REPO"] = "demo/private-desk"
            cfg["CLOUDDIVE_API_TOKEN"] = "token-ver-drift-0123456789"
            cfg["CNB_TOKEN"] = "cnb-ver-drift-token"
            ws_item = {"sn": "sn-ver-1", "branch": "main"}

            with mock.patch.object(self.cli.CnbBackend, "list_running", return_value=[ws_item]), mock.patch.object(
                self.cli, "workspace_base_url", return_value=base_url
            ):
                # (a) Missing version field -> non-blocking upgradeHint in both JSON & plain text
                st_missing = self.cli.op_status(cfg)
                self.assertEqual(st_missing["cliVersion"], self.cli.VERSION)
                self.assertTrue(st_missing["versionDrift"])
                self.assertTrue(st_missing["workspaces"][0]["versionDrift"])
                self.assertEqual(st_missing["workspaces"][0]["versionDriftReason"], "missing")
                self.assertIn("older than local CLI", st_missing["upgradeHint"])

                parser = self.cli.build_parser()
                buf_txt = io.StringIO()
                with mock.patch("sys.stdout", buf_txt):
                    self.cli.cmd_status(cfg, parser.parse_args(["status"]))
                txt_out = buf_txt.getvalue()
                self.assertIn("version=legacy", txt_out)
                self.assertIn("Upgrade hint:", txt_out)

                # (b) Older remote version -> drift detected
                health_payload.update({"version": "0.8.0", "imageSha": "deadbeef12345678", "builtAt": "2026-12-01T00:00:00Z"})
                st_old = self.cli.op_status(cfg)
                self.assertTrue(st_old["versionDrift"])
                self.assertEqual(st_old["workspaces"][0]["remoteVersion"], "0.8.0")
                self.assertEqual(st_old["workspaces"][0]["remoteImageSha"], "deadbeef12345678")
                self.assertEqual(st_old["workspaces"][0]["versionDriftReason"], "outdated")

                buf_json = io.StringIO()
                with mock.patch("sys.stdout", buf_json):
                    self.cli.cmd_status(cfg, parser.parse_args(["status", "--json"]))
                parsed_json = json.loads(buf_json.getvalue())
                self.assertTrue(parsed_json["versionDrift"])
                self.assertIn("0.8.0", parsed_json["upgradeHint"])

                # (c) Matching version -> zero drift, no upgrade hint
                health_payload.update({"version": self.cli.VERSION, "imageSha": "1122334455667788"})
                st_ok = self.cli.op_status(cfg)
                self.assertFalse(st_ok["versionDrift"])
                self.assertNotIn("upgradeHint", st_ok)
                self.assertFalse(st_ok["workspaces"][0]["versionDrift"])

                buf_ok = io.StringIO()
                with mock.patch("sys.stdout", buf_ok):
                    self.cli.cmd_status(cfg, parser.parse_args(["status"]))
                ok_out = buf_ok.getvalue()
                self.assertIn(f"version={self.cli.VERSION}@11223344", ok_out)
                self.assertNotIn("Upgrade hint:", ok_out)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_live_debug_subcommand_parsing_http_and_timeline(self):
        parser = self.cli.build_parser()

        # 1. Argument parsing (defaults, explicit actions, --project/--profile before & after, flags)
        a_default = parser.parse_args(["live", "debug"])
        self.assertEqual(a_default.cmd, "live")
        self.assertEqual(a_default.live_cmd, "debug")
        self.assertEqual(a_default.debug_action, "show")
        self.assertEqual(a_default.limit, 100)
        self.assertEqual(a_default.session, "")
        self.assertFalse(a_default.json)
        self.assertIs(a_default.func, self.cli.cmd_live_debug)

        a_prefix = parser.parse_args([
            "--project", "cindy", "--profile", "coder",
            "live", "debug", "show", "--limit", "25", "--session", "sess-1", "--json",
        ])
        self.assertEqual(a_prefix.project, "cindy")
        self.assertEqual(a_prefix.profile, "coder")
        self.assertEqual(a_prefix.debug_action, "show")
        self.assertEqual(a_prefix.limit, 25)
        self.assertEqual(a_prefix.session, "sess-1")
        self.assertTrue(a_prefix.json)

        a_suffix = parser.parse_args([
            "live", "debug", "--project", "orca", "--profile", "ops", "status",
        ])
        self.assertEqual(a_suffix.project, "orca")
        self.assertEqual(a_suffix.profile, "ops")
        self.assertEqual(a_suffix.debug_action, "status")

        a_flags_default_show = parser.parse_args(["live", "debug", "--limit", "15", "--json"])
        self.assertEqual(a_flags_default_show.debug_action, "show")
        self.assertEqual(a_flags_default_show.limit, 15)
        self.assertTrue(a_flags_default_show.json)

        for act in ("on", "off", "clear"):
            a_act = parser.parse_args(["live", "debug", act])
            self.assertEqual(a_act.debug_action, act)
            self.assertIs(a_act.func, self.cli.cmd_live_debug)

        # Ensure existing `live` and `live setup` subcommands remain intact
        self.assertIs(parser.parse_args(["live", "--window"]).func, self.cli.cmd_live)
        self.assertIs(parser.parse_args(["live", "setup", "--provider", "qwen"]).func, self.cli.cmd_live_setup)

        # 2. HTTP dispatch & output formatting across all 5 actions
        sample_rows = [
            {"seq": 1, "ts": 1734400001000, "session": "sess-aaa11111", "turn": 0, "provider": "qwen", "event": "connect"},
            {"seq": 2, "ts": 1734400001500, "session": "sess-aaa11111", "turn": 1, "provider": "qwen", "event": "turn", "source": "speech"},
            {"seq": 3, "ts": 1734400002000, "session": "sess-aaa11111", "turn": 1, "provider": "qwen", "event": "user", "text": "帮我打开设置", "blocked": False},
            {
                "seq": 4, "ts": 1734400002250, "session": "sess-aaa11111", "turn": 1, "provider": "qwen",
                "event": "tool_call", "call": 1, "name": "browser", "action": "click",
                "args": {"text": "设置", "host": "example.org"},
            },
            {
                "seq": 5, "ts": 1734400012300, "session": "sess-aaa11111", "turn": 1, "provider": "qwen",
                "event": "tool_result", "call": 1, "name": "browser", "action": "click",
                "ms": 10050, "ok": False, "category": "locator_timeout", "timeoutMs": 10000, "method": "Locator.click",
            },
            {
                "seq": 6, "ts": 1734400012500, "session": "sess-aaa11111", "turn": 1, "provider": "qwen",
                "event": "tool_call", "call": 2, "name": "exec", "action": "command",
                "args": {"cmdSummary": "npm install -g larkcli"},
            },
            {
                "seq": 7, "ts": 1734400012800, "session": "sess-aaa11111", "turn": 1, "provider": "qwen",
                "event": "tool_result", "call": 2, "name": "exec", "action": "command",
                "ms": 300, "ok": False, "exitCode": 1, "category": "tool_error", "errorSummary": "npm error 404 Not Found",
            },
            {
                "seq": 8, "ts": 1734400012900, "session": "sess-aaa11111", "turn": 1, "provider": "qwen",
                "event": "action_nudge", "attempt": 1, "text": "我这就去搜一下",
            },
            {"seq": 9, "ts": 1734400013000, "session": "sess-aaa11111", "turn": 1, "provider": "qwen", "event": "model", "text": "我换个方式试试", "blocked": False},
        ]
        show_payload = {
            "ok": True,
            "defaultEnabled": True,
            "armed": False,
            "armedUntil": 0,
            "enabled": 1,
            "sessions": 1,
            "entries": len(sample_rows),
            "rows": sample_rows,
        }

        with mock.patch.object(self.cli, "require_config"), \
             mock.patch.object(self.cli, "resolve_active", return_value={"base_url": "https://desk.example"}):
            # (a) Default `show` text timeline
            buf = io.StringIO()
            with mock.patch.object(self.cli, "gateway_api", return_value=(200, show_payload)) as api, \
                 mock.patch("sys.stdout", buf):
                self.cli.cmd_live_debug({}, parser.parse_args(["live", "debug"]))
            api.assert_called_once_with({}, {"base_url": "https://desk.example"}, "GET", "/live/debug?action=show&limit=100")
            txt = buf.getvalue()
            self.assertIn("default=on", txt)
            self.assertIn("active=1/1", txt)
            self.assertIn("entries=9 (showing 9)", txt)
            self.assertIn("T1", txt)
            self.assertIn("qwen", txt)
            self.assertIn("帮我打开设置", txt)
            self.assertIn("#1 browser.click", txt)
            self.assertIn("ERR 10050ms category=locator_timeout timeout=10000ms method=Locator.click", txt)
            self.assertIn('#2 exec.command cmdSummary="npm install -g larkcli"', txt)
            self.assertIn('exit=1 category=tool_error err="npm error 404 Not Found"', txt)
            self.assertIn("action_nudge", txt)
            self.assertIn("attempt=1", txt)
            self.assertIn("我换个方式试试", txt)

            # (b) `show --session a&b --limit 25 --json` -> verbatim JSON
            buf_json = io.StringIO()
            with mock.patch.object(self.cli, "gateway_api", return_value=(200, show_payload)) as api, \
                 mock.patch("sys.stdout", buf_json):
                self.cli.cmd_live_debug({}, parser.parse_args(["live", "debug", "show", "--session", "a&b", "--limit", "25", "--json"]))
            api.assert_called_once_with(
                {}, {"base_url": "https://desk.example"}, "GET", "/live/debug?action=show&session=a%26b&limit=25"
            )
            self.assertEqual(json.loads(buf_json.getvalue()), show_payload)

            # (c) `status` -> GET /live/debug?action=status
            status_payload = {
                "ok": True, "defaultEnabled": False, "armed": True, "armedUntil": 1734401800000,
                "enabled": 0, "sessions": 0, "entries": 0,
            }
            buf_st = io.StringIO()
            with mock.patch.object(self.cli, "gateway_api", return_value=(200, status_payload)) as api, \
                 mock.patch("sys.stdout", buf_st):
                self.cli.cmd_live_debug({}, parser.parse_args(["live", "debug", "status"]))
            api.assert_called_once_with({}, {"base_url": "https://desk.example"}, "GET", "/live/debug?action=status")
            self.assertIn("Voice debug [status]:", buf_st.getvalue())
            self.assertIn("default=off", buf_st.getvalue())
            self.assertIn("armed=yes", buf_st.getvalue())

            # (d) `on` / `off` / `clear` -> POST /live/debug
            for act in ("on", "off", "clear"):
                post_payload = {
                    "ok": True, "defaultEnabled": True, "armed": act == "on", "armedUntil": 0,
                    "enabled": 0, "sessions": 0, "entries": 0,
                }
                buf_p = io.StringIO()
                with mock.patch.object(self.cli, "gateway_api", return_value=(200, post_payload)) as api, \
                     mock.patch("sys.stdout", buf_p):
                    self.cli.cmd_live_debug({}, parser.parse_args(["live", "debug", act]))
                api.assert_called_once_with({}, {"base_url": "https://desk.example"}, "POST", "/live/debug", {"action": act})
                self.assertIn(f"Voice debug [{act}]:", buf_p.getvalue())
                if act == "off":
                    self.assertIn("CLOUDDIVE_LIVE_DEBUG=0", buf_p.getvalue())
                if act == "clear":
                    self.assertIn("Cleared in-memory voice debug entries.", buf_p.getvalue())

            # (e) Validation & error propagation (409, invalid --session with non-show, invalid --limit)
            with self.assertRaises(self.cli.CloudDiveError):
                self.cli.cmd_live_debug({}, parser.parse_args(["live", "debug", "clear", "--session", "s1"]))
            with self.assertRaises(self.cli.CloudDiveError):
                self.cli.cmd_live_debug({}, parser.parse_args(["live", "debug", "show", "--limit", "0"]))
            with mock.patch.object(
                self.cli, "gateway_api", return_value=(409, {"ok": False, "error": "Multiple sessions. Enable logging in the intended viewer."})
            ):
                with self.assertRaises(self.cli.CloudDiveError) as ctx:
                    self.cli.cmd_live_debug({}, parser.parse_args(["live", "debug", "on"]))
                self.assertIn("Multiple sessions", str(ctx.exception))

    def test_cli_search_mcp_web_search_and_browser_no_context(self):
        self.assertEqual(len(self.cli.MCP_TOOLS), 18)
        tools_by_name = {t["name"]: t for t in self.cli.MCP_TOOLS}

        # 1. MCP clouddive_web_search schema & clouddive_browser include_context opt-out schema
        ws_schema = tools_by_name["clouddive_web_search"]["inputSchema"]
        self.assertEqual(ws_schema["required"], ["query"])
        self.assertEqual(ws_schema["properties"]["query"]["type"], "string")
        self.assertEqual(ws_schema["properties"]["limit"]["type"], "integer")
        self.assertIs(ws_schema.get("additionalProperties"), False)

        br_schema = tools_by_name["clouddive_browser"]["inputSchema"]
        self.assertIn("include_context", br_schema["properties"])
        self.assertEqual(br_schema["properties"]["include_context"]["type"], "boolean")

        # 2. CLI `clouddive search` parsing, POST /web-search dispatch, text & JSON output
        parser = self.cli.build_parser()
        s_args = parser.parse_args(["--project", "cindy", "--profile", "coder", "search", "lark-cli", "install", "--limit", "4"])
        self.assertEqual(s_args.project, "cindy")
        self.assertEqual(s_args.profile, "coder")
        self.assertEqual(s_args.query, ["lark-cli", "install"])
        self.assertEqual(s_args.limit, 4)
        self.assertIs(s_args.func, self.cli.cmd_search)

        sample_resp = {
            "ok": True,
            "provider": "bing-cn",
            "query": "lark-cli install",
            "count": 2,
            "results": [
                {"title": "lark-cli Repo", "url": "https://github.com/larksuite/lark-cli", "snippet": "Install guide"},
                {"title": "@larksuite/cli", "url": "https://www.npmjs.com/package/@larksuite/cli", "snippet": "npm package"},
            ],
        }
        with mock.patch.object(self.cli, "require_config"), \
             mock.patch.object(self.cli, "resolve_active", return_value={"base_url": "https://desk.example"}):
            buf_txt = io.StringIO()
            with mock.patch.object(self.cli, "gateway_api", return_value=(200, sample_resp)) as api, \
                 mock.patch("sys.stdout", buf_txt):
                self.cli.cmd_search({}, s_args)
            api.assert_called_once_with(
                {}, {"base_url": "https://desk.example"}, "POST", "/web-search", {"query": "lark-cli install", "limit": 4}, timeout=30
            )
            txt = buf_txt.getvalue()
            self.assertIn("provider=bing-cn", txt)
            self.assertIn("1. lark-cli Repo", txt)
            self.assertIn("https://github.com/larksuite/lark-cli", txt)
            self.assertIn("Install guide", txt)

            buf_json = io.StringIO()
            s_json_args = parser.parse_args(["search", "lark-cli", "--quiet", "--json"])
            with mock.patch.object(self.cli, "gateway_api", return_value=(200, sample_resp)) as api, \
                 mock.patch("sys.stdout", buf_json):
                self.cli.cmd_search({}, s_json_args)
            api.assert_called_once_with(
                {}, {"base_url": "https://desk.example"}, "POST", "/web-search", {"query": "lark-cli", "limit": 6, "quiet": True}, timeout=30
            )
            self.assertEqual(json.loads(buf_json.getvalue()), sample_resp)

            # 3. MCP clouddive_web_search dispatch
            with mock.patch.object(self.cli, "gateway_api", return_value=(200, sample_resp)) as api:
                mcp_out = self.cli.dispatch_mcp_tool({}, "clouddive_web_search", {"query": "lark-cli", "limit": 3})
            api.assert_called_once_with(
                {}, {"base_url": "https://desk.example"}, "POST", "/web-search", {"query": "lark-cli", "limit": 3}, timeout=30
            )
            self.assertEqual(mcp_out, sample_resp)

        # 4. CLI `browser --no-context` and MCP `clouddive_browser(include_context=False)`
        br_nc_args = parser.parse_args(["browser", "open", "https://example.com", "--no-context"])
        self.assertTrue(br_nc_args.no_context)
        br_calls = []
        with mock.patch.object(
            self.cli,
            "op_browser",
            side_effect=lambda cfg, payload, out_path=None: (br_calls.append(dict(payload)), {"exitCode": 0, "result": {"ok": True}})[1],
        ):
            with mock.patch("sys.stdout", io.StringIO()):
                self.cli.cmd_browser({}, br_nc_args)
            self.cli.dispatch_mcp_tool({}, "clouddive_browser", {"action": "open", "url": "https://example.com", "include_context": False})
            self.cli.dispatch_mcp_tool({}, "clouddive_browser", {"action": "open", "url": "https://example.com"})
        self.assertEqual(br_calls[0], {"action": "open", "url": "https://example.com", "include_context": False})
        self.assertEqual(br_calls[1], {"action": "open", "url": "https://example.com", "include_context": False})
        self.assertEqual(br_calls[2], {"action": "open", "url": "https://example.com"})

    def test_chat_setup_scopes_private_gate_apply_live_and_status(self):
        # Confirm 18 MCP tools contract remains intact
        self.assertEqual(len(self.cli.MCP_TOOLS), 18)

        git_base = Path(self.tmp.name) / "cnb-git"
        secrets_bare = git_base / "acme" / "secrets.git"
        runtime_bare = git_base / "acme" / "desk-bot.git"

        def _seed_bare(bare_path, files_map):
            bare_path.mkdir(parents=True, exist_ok=True)
            subprocess.run(["git", "init", "--bare", str(bare_path)], check=True, capture_output=True)
            seed_dir = Path(tempfile.mkdtemp(dir=self.tmp.name, prefix="seed-"))
            try:
                subprocess.run(["git", "init"], cwd=seed_dir, check=True, capture_output=True)
                subprocess.run(["git", "checkout", "-B", "main"], cwd=seed_dir, check=True, capture_output=True)
                for rel, text in files_map.items():
                    p = seed_dir / rel
                    p.parent.mkdir(parents=True, exist_ok=True)
                    p.write_text(text, encoding="utf-8")
                subprocess.run(["git", "add", "."], cwd=seed_dir, check=True, capture_output=True)
                subprocess.run(
                    ["git", "-c", "commit.gpgsign=false", "-c", "user.name=Test", "-c", "user.email=t@e.local", "commit", "-m", "seed"],
                    cwd=seed_dir,
                    check=True,
                    capture_output=True,
                )
                subprocess.run(["git", "remote", "add", "origin", str(bare_path)], cwd=seed_dir, check=True, capture_output=True)
                subprocess.run(["git", "push", "-u", "origin", "main"], cwd=seed_dir, check=True, capture_output=True)
            finally:
                shutil.rmtree(seed_dir, ignore_errors=True)

        def _git_show(bare_path, rel):
            proc = subprocess.run(
                ["git", "--git-dir", str(bare_path), "show", f"main:{rel}"],
                check=True,
                capture_output=True,
                text=True,
            )
            return proc.stdout

        _seed_bare(
            secrets_bare,
            {
                "clouddive-bots.yml": (
                    'allow_slugs: ["acme/*"]\n'
                    'CLOUDDIVE_API_TOKEN: "keep-api-token-0123456789"\n'
                    'DASHSCOPE_API_KEY: "keep-dashscope-voice-key"\n'
                ),
            },
        )
        _seed_bare(
            runtime_bare,
            {
                ".cnb.yml": (
                    "$:\n"
                    "  vscode:\n"
                    "    - runner:\n"
                    "        cpus: 4\n"
                    "      imports: https://cnb.cool/acme/secrets/-/blob/main/clouddive-bots.yml\n"
                    "      stages:\n"
                    "        - name: boot\n"
                    "          script: bash /opt/clouddive/runtime/boot.sh\n"
                ),
            },
        )

        # Configure local profile directory
        self.cfg_dir.mkdir(parents=True, exist_ok=True)
        (self.cfg_dir / "config.env").write_text(
            'CLOUDDIVE_BACKEND="cnb"\n'
            'CLOUDDIVE_REPO="acme/desk-bot"\n'
            'CLOUDDIVE_SECRETS_REPO="acme/secrets"\n'
            'CLOUDDIVE_SECRETS_FILE="clouddive-bots.yml"\n',
            encoding="utf-8",
        )
        (self.cfg_dir / "secrets.env").write_text(
            'CNB_TOKEN="cnb-secret-token-xyz"\n'
            'CLOUDDIVE_API_TOKEN="gw-api-token-0123456789abcdef"\n',
            encoding="utf-8",
        )
        os.chmod(self.cfg_dir / "secrets.env", 0o600)

        base_env = {
            "PATH": os.environ.get("PATH", ""),
            "HOME": self.tmp.name,
            "CLOUDDIVE_HOME": str(Path(self.tmp.name) / "cdhome"),
            "CLOUDDIVE_CONFIG_DIR": str(self.cfg_dir),
            "CLOUDDIVE_DISABLE_GIT_CREDENTIAL": "1",
            "CLOUDDIVE_CNB_GIT_BASE_URL": f"file://{git_base}",
        }
        cfg = self.cli.load_config(env=base_env, profile_override="coder")
        parser = self.cli.build_parser()

        # 1. --scope local writes config.env + chmod 0600 secrets.env, never leaks plaintext key
        local_key = "sk-local-only-secret-4455"
        args_local = parser.parse_args([
            "chat", "setup",
            "--provider", "deepseek",
            "--model", "deepseek-chat",
            "--scope", "local",
            "--api-key-stdin",
            "--no-apply-live",
            "--json",
        ])
        out_buf = io.StringIO()
        with mock.patch("sys.stdin", io.StringIO(local_key)), mock.patch("sys.stdout", out_buf):
            self.cli.cmd_chat_setup(cfg, args_local)
        raw_local = out_buf.getvalue()
        self.assertNotIn(local_key, raw_local)
        parsed_local = json.loads(raw_local)
        self.assertTrue(parsed_local["ok"])
        self.assertEqual(parsed_local["provider"], "deepseek")
        self.assertEqual(parsed_local["apiKeyMask"], "****4455")
        self.assertEqual(parsed_local["scope"], "local")
        self.assertFalse(parsed_local["remote"]["persisted"])
        self.assertEqual(stat.S_IMODE((self.cfg_dir / "secrets.env").stat().st_mode), 0o600)
        self.assertIn(local_key, (self.cfg_dir / "secrets.env").read_text("utf-8"))

        # 2. CNB public repo MUST be hard-rejected before writing any secrets
        def _mock_cnb_api(_cfg, method, path, *_a, **_kw):
            if path.endswith("/acme/public-secrets"):
                return (200, {"slug": "acme/public-secrets", "visibility_level": "Public"})
            if path.endswith("/acme/secrets"):
                return (200, {"slug": "acme/secrets", "visibility_level": "Private"})
            if path.endswith("/acme/desk-bot"):
                return (200, {"slug": "acme/desk-bot", "visibility_level": "Private"})
            return (404, {"errmsg": "not found"})

        with mock.patch.object(self.cli, "cnb_api", side_effect=_mock_cnb_api):
            with self.assertRaises(self.cli.CloudDiveError) as pub_ctx:
                self.cli.op_chat_setup(
                    cfg,
                    provider="qwen",
                    model="qwen-plus",
                    api_key="sk-never-write-public-9999",
                    scope="independent",
                    secrets_repo="acme/public-secrets",
                    secrets_file="chat.yml",
                    apply_live=False,
                )
            self.assertIn("SECURITY REFUSAL", str(pub_ctx.exception))

            # 3. --scope independent + --apply-live: writes private secret file, upgrades single-string .cnb.yml imports, hot-pushes Bearer POST /chat/config
            ind_key = "sk-ind-chat-secret-7788"
            gw_calls = []

            def _mock_gw(_cfg, active, method, path, body=None, timeout=180):
                gw_calls.append((method, path, body))
                if method == "POST" and path == "/chat/config":
                    return (200, {"ok": True, "config": {"configured": True, "provider": body["provider"], "model": body["model"], "apiKeyMask": "****7788"}})
                if method == "GET" and path == "/chat/config":
                    return (200, {"ok": True, "configured": True, "provider": "qwen", "model": "qwen-plus", "apiKeyMask": "****7788", "source": "memory"})
                return (404, {})

            with mock.patch.object(self.cli, "resolve_active", return_value={"base_url": "https://desk.example"}), \
                 mock.patch.object(self.cli, "gateway_api", side_effect=_mock_gw):
                res_ind = self.cli.op_chat_setup(
                    cfg,
                    provider="qwen",
                    model="qwen-plus",
                    vision_model="qwen-vl-max",
                    api_key=ind_key,
                    scope="independent",
                    apply_live=True,
                )
            self.assertTrue(res_ind["ok"])
            self.assertEqual(res_ind["apiKeyMask"], "****7788")
            self.assertNotIn(ind_key, json.dumps(res_ind))
            self.assertTrue(res_ind["remote"]["persisted"])
            self.assertEqual(res_ind["remote"]["secretsFile"], "clouddive-chat-coder.yml")
            self.assertTrue(res_ind["remote"]["cnbYmlUpdated"])
            self.assertTrue(res_ind["liveApplied"])
            self.assertEqual(gw_calls[0][0], "POST")
            self.assertEqual(gw_calls[0][1], "/chat/config")
            self.assertEqual(gw_calls[0][2]["persistMode"], "memory")
            self.assertEqual(gw_calls[0][2]["apiKey"], ind_key)

            sec_content = _git_show(secrets_bare, "clouddive-chat-coder.yml")
            self.assertIn('allow_slugs: ["acme/desk-bot"]', sec_content)
            self.assertIn(f'CLOUDDIVE_CHAT_API_KEY: "{ind_key}"', sec_content)
            self.assertIn('CLOUDDIVE_CHAT_VISION_MODEL: "qwen-vl-max"', sec_content)

            cnb_yml_content = _git_show(runtime_bare, ".cnb.yml")
            self.assertIn("- https://cnb.cool/acme/secrets/-/blob/main/clouddive-bots.yml", cnb_yml_content)
            self.assertIn("- https://cnb.cool/acme/secrets/-/blob/main/clouddive-chat-coder.yml", cnb_yml_content)

            # 4. --scope shared: losslessly merges CLOUDDIVE_CHAT_* into clouddive-bots.yml keeping other keys intact
            sh_key = "sk-shared-chat-secret-3344"
            res_sh = self.cli.op_chat_setup(
                cfg,
                provider="zhipu",
                model="glm-4-plus",
                api_key=sh_key,
                scope="shared",
                apply_live=False,
            )
            self.assertTrue(res_sh["remote"]["persisted"])
            self.assertEqual(res_sh["remote"]["secretsFile"], "clouddive-bots.yml")
            shared_yml = _git_show(secrets_bare, "clouddive-bots.yml")
            self.assertIn('CLOUDDIVE_API_TOKEN: "keep-api-token-0123456789"', shared_yml)
            self.assertIn('DASHSCOPE_API_KEY: "keep-dashscope-voice-key"', shared_yml)
            self.assertIn('CLOUDDIVE_CHAT_PROVIDER: "zhipu"', shared_yml)
            self.assertIn(f'CLOUDDIVE_CHAT_API_KEY: "{sh_key}"', shared_yml)

            # 5. `clouddive chat status --json` shows masked local & remote status without leaking keys
            cfg_after = self.cli.load_config(env=base_env, profile_override="coder")
            st_buf = io.StringIO()
            st_args = parser.parse_args(["chat", "status", "--json"])
            with mock.patch.object(self.cli, "resolve_active", return_value={"base_url": "https://desk.example"}), \
                 mock.patch.object(self.cli, "gateway_api", side_effect=_mock_gw), \
                 mock.patch("sys.stdout", st_buf):
                self.cli.cmd_chat_status(cfg_after, st_args)
            st_raw = st_buf.getvalue()
            self.assertNotIn(sh_key, st_raw)
            self.assertNotIn(ind_key, st_raw)
            st_json = json.loads(st_raw)
            self.assertTrue(st_json["local"]["configured"])
            self.assertEqual(st_json["local"]["provider"], "zhipu")
            self.assertEqual(st_json["local"]["apiKeyMask"], "****3344")
            self.assertTrue(st_json["remote"]["running"])
            self.assertEqual(st_json["remote"]["apiKeyMask"], "****7788")

            # CNB uses a short-lived pipeline credential, never a stored Chat key.
            args = parser.parse_args(["chat", "setup", "--provider", "cnb", "--no-apply-live"])
            result = self.cli.op_chat_setup(
                cfg, provider=args.provider, scope="shared", secrets_file="pipeline.yml", apply_live=False,
            )
            self.assertFalse(result["localKeySaved"])
            self.assertEqual(result["apiKeyMask"], "")
            pipeline_yaml = _git_show(secrets_bare, "pipeline.yml")
            self.assertIn('CLOUDDIVE_CHAT_PROVIDER: "cnb"', pipeline_yaml)
            self.assertIn('CLOUDDIVE_CHAT_MODEL: "hy4-flash"', pipeline_yaml)
            self.assertNotIn("CLOUDDIVE_CHAT_API_KEY", pipeline_yaml)
            self.assertNotIn("cnb-secret-token-xyz", pipeline_yaml)
            with mock.patch.object(self.cli, "_try_resolve_running_active", return_value=None):
                status = self.cli.op_chat_status(cfg)["local"]
            self.assertEqual(status["keySource"], "cnb_pipeline")
            self.assertEqual(status["apiKeyMask"], "")
            self.assertFalse(status["configured"])

        # 6. GitHub backend syncs CLOUDDIVE_CHAT_* via `gh secret set --app codespaces`
        gh_cfg = {
            **cfg,
            "CLOUDDIVE_BACKEND": "github",
            "CLOUDDIVE_REPO": "alice/desk-gh",
            "GITHUB_TOKEN": "ghp_test_token_12345",
        }
        gh_key = "sk-gh-chat-secret-5566"
        with mock.patch.object(
            self.cli,
            "_sync_github_live_secrets",
            return_value=(True, ["CLOUDDIVE_CHAT_PROVIDER", "CLOUDDIVE_CHAT_BASE_URL", "CLOUDDIVE_CHAT_MODEL", "CLOUDDIVE_CHAT_API_KEY"], ""),
        ) as gh_sync:
            with self.assertRaisesRegex(self.cli.CloudDiveError, "CNB pipelines"):
                self.cli.op_chat_setup(gh_cfg, provider="cnb", apply_live=False)
            with self.assertRaisesRegex(self.cli.CloudDiveError, "CNB token"):
                self.cli.op_chat_setup(gh_cfg, provider="openai", api_key=cfg["CNB_TOKEN"], apply_live=False)
            gh_sync.assert_not_called()
            res_gh = self.cli.op_chat_setup(
                gh_cfg,
                provider="openai",
                model="gpt-4o-mini",
                api_key=gh_key,
                scope="independent",
                apply_live=False,
            )
        self.assertTrue(res_gh["remote"]["persisted"])
        self.assertEqual(res_gh["remote"]["backend"], "github")
        self.assertNotIn(gh_key, json.dumps(res_gh))
        gh_sync.assert_called_once()

    def test_chat_logs_and_history_subcommands(self):
        parser = self.cli.build_parser()
        # Keep MCP 18-tool contract strictly unchanged
        self.assertEqual(len(self.cli.MCP_TOOLS), 18)

        self.cfg_dir.mkdir(parents=True, exist_ok=True)
        (self.cfg_dir / "config.env").write_text(
            'CLOUDDIVE_BACKEND="cnb"\nCLOUDDIVE_REPO="acme/desk-bot"\n',
            encoding="utf-8",
        )
        (self.cfg_dir / "secrets.env").write_text(
            'CNB_TOKEN="cnb-secret-token-xyz"\nCLOUDDIVE_API_TOKEN="gw-api-token-0123456789abcdef"\n',
            encoding="utf-8",
        )
        os.chmod(self.cfg_dir / "secrets.env", 0o600)
        cfg = self.cli.load_config(
            env={
                "PATH": os.environ.get("PATH", ""),
                "HOME": self.tmp.name,
                "CLOUDDIVE_CONFIG_DIR": str(self.cfg_dir),
            },
            profile_override="coder",
        )
        sample_history = {
            "ok": True,
            "busy": False,
            "messages": [
                {
                    "id": "u_1",
                    "role": "user",
                    "content": "检查系统并打开 GitHub",
                    "attachedScreen": True,
                    "ts": 1766300000000,
                },
                {
                    "id": "a_1",
                    "role": "assistant",
                    "content": "先检查环境，再打开页面。",
                    "model": "qwen-plus",
                    "provider": "qwen",
                    "autoTakeover": True,
                    "handoff": True,
                    "aborted": False,
                    "error": "",
                    "ts": 1766300005000,
                    "steps": [
                        {
                            "id": "tc_1",
                            "name": "exec",
                            "action": "command",
                            "argsSummary": "uname -a",
                            "ok": True,
                            "ms": 42,
                            "exitCode": 0,
                            "summary": "exit 0 · Linux",
                        },
                        {
                            "id": "tc_2",
                            "name": "browser",
                            "action": "open",
                            "argsSummary": "https://github.com",
                            "ok": False,
                            "handoff": True,
                            "ms": 15,
                            "error": "Human took control",
                            "summary": "人工接管中（409/125），等待 Return to Agent",
                        },
                    ],
                },
                {
                    "id": "u_2",
                    "role": "user",
                    "content": "继续",
                    "attachedScreen": False,
                    "ts": 1766300010000,
                },
                {
                    "id": "a_2",
                    "role": "assistant",
                    "content": "",
                    "model": "qwen-plus",
                    "provider": "qwen",
                    "autoTakeover": False,
                    "handoff": False,
                    "aborted": True,
                    "abortReason": "disconnect",
                    "error": "",
                    "ts": 1766300015000,
                    "steps": [],
                },
            ],
        }

        gw_calls = []

        def _mock_gw(_cfg, _active, method, path, body=None, timeout=None):
            gw_calls.append((method, path))
            return 200, sample_history

        # 1. `chat logs` human timeline output
        args_logs = parser.parse_args(["chat", "logs", "--limit", "20"])
        self.assertEqual(args_logs.chat_cmd, "logs")
        buf = io.StringIO()
        with mock.patch.object(self.cli, "resolve_active", return_value={"base_url": "https://desk.example"}), \
             mock.patch.object(self.cli, "gateway_api", side_effect=_mock_gw), \
             mock.patch("sys.stdout", buf):
            self.cli.cmd_chat_logs(cfg, args_logs)
        out_txt = buf.getvalue()
        self.assertEqual(gw_calls[-1], ("GET", "/chat/history"))
        self.assertIn("messages=4/4", out_txt)
        self.assertIn("qwen/qwen-plus", out_txt)
        self.assertIn("[autoTakeover]", out_txt)
        self.assertIn("[handoff]", out_txt)
        self.assertIn("[aborted:disconnect]", out_txt)
        self.assertIn("[screen]", out_txt)
        self.assertIn("exec.command", out_txt)
        self.assertIn("42ms", out_txt)
        self.assertIn("exit=0", out_txt)
        self.assertIn("[HANDOFF] browser.open", out_txt)

        # 2. `chat history --limit 2 --json` alias + limit slicing
        args_hist = parser.parse_args(["chat", "history", "--limit", "2", "--json"])
        self.assertEqual(args_hist.chat_cmd, "history")
        buf_json = io.StringIO()
        with mock.patch.object(self.cli, "resolve_active", return_value={"base_url": "https://desk.example"}), \
             mock.patch.object(self.cli, "gateway_api", side_effect=_mock_gw), \
             mock.patch("sys.stdout", buf_json):
            self.cli.cmd_chat_logs(cfg, args_hist)
        parsed = json.loads(buf_json.getvalue())
        self.assertTrue(parsed["ok"])
        self.assertEqual(parsed["total"], 4)
        self.assertEqual(parsed["shown"], 2)
        self.assertEqual([m["id"] for m in parsed["messages"]], ["u_2", "a_2"])

        # 3. Invalid --limit raises CloudDiveError cleanly
        with self.assertRaises(self.cli.CloudDiveError):
            self.cli.op_chat_logs(cfg, limit=0)

    def test_browser_batch_cli_and_mcp_schema_contract(self):
        # 1. Verify MCP still exposes exactly 18 tools with 0 new required fields on clouddive_browser
        self.assertEqual(len(self.cli.MCP_TOOLS), 18)
        br_tool = next(t for t in self.cli.MCP_TOOLS if t["name"] == "clouddive_browser")
        self.assertEqual(br_tool["inputSchema"]["required"], ["action"])
        self.assertIn("batch", br_tool["inputSchema"]["properties"]["action"]["enum"])
        self.assertIn("steps", br_tool["inputSchema"]["properties"])
        self.assertIn("continue_on_error", br_tool["inputSchema"]["properties"])

        # 2. CLI `browser batch --steps ... --continue-on-error --quiet` builds exact gateway payload
        parser = self.cli.build_parser()
        steps_json = json.dumps([
            {"action": "click", "ref": 1},
            {"action": "wait", "seconds": 0.5},
            {"action": "read"},
        ])
        args = parser.parse_args([
            "browser", "batch", "--steps", steps_json, "--continue-on-error", "--quiet",
        ])
        self.assertEqual(args.action, "batch")
        self.assertTrue(args.continue_on_error)
        self.assertTrue(args.quiet)

        captured = []

        def _fake_op_browser(_cfg, payload, out_path=None):
            captured.append(payload)
            return {"exitCode": 0, "result": {"ok": True, "action": "batch", "completedSteps": 3, "totalSteps": 3, "results": []}}

        buf = io.StringIO()
        with mock.patch.object(self.cli, "op_browser", side_effect=_fake_op_browser), \
             mock.patch("sys.stdout", buf):
            self.cli.cmd_browser({}, args)
        self.assertEqual(len(captured), 1)
        self.assertEqual(captured[0]["action"], "batch")
        self.assertEqual(len(captured[0]["steps"]), 3)
        self.assertTrue(captured[0]["continue_on_error"])
        self.assertTrue(captured[0]["quiet"])

        # 3. MCP dispatch_mcp_tool forwards clouddive_browser(action='batch', steps=..., continue_on_error=True)
        captured.clear()
        with mock.patch.object(self.cli, "op_browser", side_effect=_fake_op_browser):
            res = self.cli.dispatch_mcp_tool(
                {},
                "clouddive_browser",
                {
                    "action": "batch",
                    "steps": [{"action": "click", "ref": 2}, {"action": "wait", "seconds": 1}],
                    "continue_on_error": True,
                },
            )
        self.assertEqual(res["exitCode"], 0)
        self.assertEqual(captured[0]["action"], "batch")
        self.assertEqual(len(captured[0]["steps"]), 2)
        self.assertTrue(captured[0]["continue_on_error"])

        # 4. Invalid / empty --steps raises CloudDiveError cleanly
        bad_args = parser.parse_args(["browser", "batch", "--steps", "[]"])
        with self.assertRaises(self.cli.CloudDiveError):
            self.cli.cmd_browser({}, bad_args)

    def test_browser_target_and_popup_cli_and_mcp(self):
        schema = next(t["inputSchema"] for t in self.cli.MCP_TOOLS if t["name"] == "clouddive_browser")
        props = schema["properties"]
        self.assertEqual(schema["required"], ["action"])
        self.assertIn("upload", props["action"]["enum"])
        self.assertEqual(set(props["scope"]["enum"]), {"full_page", "viewport", "full", "subtree"})
        self.assertEqual(props["files"]["items"], {"type": "string"})
        self.assertEqual(props["follow_popup"]["type"], "boolean")
        parser = self.cli.build_parser()
        cases = [
            (["click", "--target", "text=详情", "--follow-popup", "--label", "打开商品详情", "--intent", "详情"],
             dict(target="text=详情", follow_popup=True, label="打开商品详情", intent="详情")),
            (["type", "上海", "--target", "@21", "--clear", "--submit"],
             dict(value="上海", target="@21", clear=True, submit=True)),
            (["press", "Enter", "--target", "ref=21", "--follow-popup"],
             dict(key="Enter", target="ref=21", follow_popup=True)),
            (["snapshot", "--scope", "subtree", "--root", "@12"], dict(scope="subtree", root="@12")),
            (["snapshot", "--scope", "full"], dict(scope="full")),
            (["wait", "--condition", "window.ready", "--timeout-seconds", "5"],
             dict(condition="window.ready", timeout_seconds=5)),
            (["batch", "--steps", '[{"action":"click","target":"@1"}]', "--follow-popup"],
             dict(steps=[dict(action="click", target="@1")], follow_popup=True)),
            (["upload", "--target", "@3", "--files", "/workspace/a b", "/tmp/c"],
             dict(target="@3", files=["/workspace/a b", "/tmp/c"])),
            (["upload", "/workspace/a,/tmp/b", "--ref", "3"], dict(paths=["/workspace/a", "/tmp/b"], ref=3)),
        ]
        for argv, fields in cases:
            with self.subTest(argv=argv), mock.patch.object(self.cli, "op_browser", return_value={}) as op, mock.patch("sys.stdout", io.StringIO()):
                expected = dict(action=argv[0], **fields)
                self.assertTrue(expected.keys() <= props.keys())
                self.cli.cmd_browser({}, parser.parse_args(["browser", *argv]))
                op.assert_called_once_with({}, expected, out_path=None)
                op.reset_mock()
                self.cli.dispatch_mcp_tool({}, "clouddive_browser", expected)
                op.assert_called_once_with({}, expected, out_path=None)

    def test_wave2_browser_primitives_cli_and_mcp_contract(self):
        # 1. MCP contract: strictly 18 tools, clouddive_browser required stays ["action"]
        self.assertEqual(len(self.cli.MCP_TOOLS), 18)
        br_tool = next(t for t in self.cli.MCP_TOOLS if t["name"] == "clouddive_browser")
        self.assertEqual(br_tool["inputSchema"]["required"], ["action"])
        action_enum = br_tool["inputSchema"]["properties"]["action"]["enum"]
        self.assertIn("dialog", action_enum)
        self.assertIn("fetch", action_enum)
        props = br_tool["inputSchema"]["properties"]
        for key in ("scope", "role", "name", "exact", "state", "accept", "prompt_text", "method", "headers", "body", "timeout_seconds", "timeout_ms"):
            self.assertIn(key, props, f"Missing optional MCP schema property '{key}'")

        parser = self.cli.build_parser()
        captured = []

        def _fake_op_browser(_cfg, payload, out_path=None):
            captured.append(payload)
            return {"exitCode": 0, "result": {"ok": True, "action": payload["action"]}}

        # 2. CLI `browser fetch` with method, repeated --header, body, timeout-ms
        a_fetch = parser.parse_args([
            "browser", "fetch", "/api/items",
            "--method", "POST",
            "--header", "X-Custom: abc",
            "--header", "Accept: application/json",
            "--body", '{"q":"demo"}',
            "--timeout-ms", "8000",
        ])
        with mock.patch.object(self.cli, "op_browser", side_effect=_fake_op_browser), mock.patch("sys.stdout", io.StringIO()):
            self.cli.cmd_browser({}, a_fetch)
        self.assertEqual(captured[-1]["action"], "fetch")
        self.assertEqual(captured[-1]["url"], "/api/items")
        self.assertEqual(captured[-1]["method"], "POST")
        self.assertEqual(captured[-1]["headers"], {"X-Custom": "abc", "Accept": "application/json"})
        self.assertEqual(captured[-1]["body"], '{"q":"demo"}')
        self.assertEqual(captured[-1]["timeout_ms"], 8000)

        # 3. CLI `browser dialog --dismiss` and `--accept --prompt-text`
        a_dis = parser.parse_args(["browser", "dialog", "--dismiss"])
        with mock.patch.object(self.cli, "op_browser", side_effect=_fake_op_browser), mock.patch("sys.stdout", io.StringIO()):
            self.cli.cmd_browser({}, a_dis)
        self.assertEqual(captured[-1]["action"], "dialog")
        self.assertIs(captured[-1]["accept"], False)

        a_acc = parser.parse_args(["browser", "dialog", "--accept", "--prompt-text", "hello"])
        with mock.patch.object(self.cli, "op_browser", side_effect=_fake_op_browser), mock.patch("sys.stdout", io.StringIO()):
            self.cli.cmd_browser({}, a_acc)
        self.assertIs(captured[-1]["accept"], True)
        self.assertEqual(captured[-1]["prompt_text"], "hello")

        # 4. CLI `browser snapshot --scope viewport` + `click --role button --name 登录 --exact` + `wait --state hidden --url-wait`
        a_snap = parser.parse_args(["browser", "snapshot", "--scope", "viewport"])
        with mock.patch.object(self.cli, "op_browser", side_effect=_fake_op_browser), mock.patch("sys.stdout", io.StringIO()):
            self.cli.cmd_browser({}, a_snap)
        self.assertEqual(captured[-1]["scope"], "viewport")

        a_role = parser.parse_args(["browser", "click", "--role", "button", "--name", "登录", "--exact"])
        with mock.patch.object(self.cli, "op_browser", side_effect=_fake_op_browser), mock.patch("sys.stdout", io.StringIO()):
            self.cli.cmd_browser({}, a_role)
        self.assertEqual(captured[-1]["role"], "button")
        self.assertEqual(captured[-1]["name"], "登录")
        self.assertIs(captured[-1]["exact"], True)

        a_wait = parser.parse_args([
            "browser", "wait", "--state", "hidden", "--selector", ".spin", "--url-wait", "/dashboard", "--timeout-seconds", "12",
        ])
        with mock.patch.object(self.cli, "op_browser", side_effect=_fake_op_browser), mock.patch("sys.stdout", io.StringIO()):
            self.cli.cmd_browser({}, a_wait)
        self.assertEqual(captured[-1]["state"], "hidden")
        self.assertEqual(captured[-1]["selector"], ".spin")
        self.assertEqual(captured[-1]["url"], "/dashboard")
        self.assertEqual(captured[-1]["timeout_seconds"], 12.0)

        # 5. MCP dispatch_mcp_tool forwards Wave 2 browser args cleanly
        captured.clear()
        with mock.patch.object(self.cli, "op_browser", side_effect=_fake_op_browser):
            self.cli.dispatch_mcp_tool(
                {},
                "clouddive_browser",
                {"action": "fetch", "url": "/api/me", "method": "GET", "timeout_ms": 5000},
            )
        self.assertEqual(captured[-1]["action"], "fetch")
        self.assertEqual(captured[-1]["url"], "/api/me")

    def test_cli_flag_precedence_browser_locators_and_mcp_schema_audit(self):
        """Regression audit: subcommand --backend / root --repo precedence, browser locators & flags,
        plain-text audio status, and MCP schema alignment."""
        parser = self.cli.build_parser()

        # 1. Subcommand --backend github works on up/down/status (no longer overwritten by root default)
        for subcmd in ("up", "down", "status"):
            parsed = parser.parse_args([subcmd, "--backend", "github"])
            self.assertEqual(getattr(parsed, "backend", None), "github", f"`clouddive {subcmd} --backend github` must preserve backend=github")

        # 2. Root --repo before `init` is not clobbered by p_init default
        p_init_args = parser.parse_args(["--repo", "org/my-box", "init"])
        self.assertEqual(getattr(p_init_args, "repo", None), "org/my-box")

        # 3. Browser locator + new flags (`press --ref`, `open --screenshot --full-page`, `evaluate`, `click --button`, `fill --no-clear`, `focus_tab`)
        captured = []

        def _fake_op_browser(_cfg, payload, out_path=None):
            captured.append(payload)
            return {"exitCode": 0, "result": {"ok": True, "action": payload["action"]}}

        cases = [
            (["browser", "press", "Enter", "--ref", "5"], {"action": "press", "key": "Enter", "ref": 5}),
            (["browser", "open", "https://example.com", "--screenshot", "--full-page"], {"action": "open", "url": "https://example.com", "screenshot": True, "full_page": True}),
            (["browser", "evaluate", "1+1"], {"action": "evaluate", "script": "1+1"}),
            (["browser", "click", "--ref", "2", "--button", "right"], {"action": "click", "ref": 2, "button": "right"}),
            (["browser", "fill", "hi", "--ref", "3", "--no-clear"], {"action": "fill", "ref": 3, "value": "hi", "clear": False}),
            (["browser", "focus_tab", "--index", "1"], {"action": "focus_tab", "index": 1}),
        ]
        for argv, expected_subset in cases:
            ns = parser.parse_args(argv)
            with mock.patch.object(self.cli, "op_browser", side_effect=_fake_op_browser), mock.patch("sys.stdout", io.StringIO()):
                self.cli.cmd_browser({}, ns)
            for k, v in expected_subset.items():
                self.assertEqual(captured[-1].get(k), v, f"argv={argv} expected {k}={v!r}, got {captured[-1]!r}")

        # 4. MCP schemas match backend capabilities cleanly
        tools = {t["name"]: t for t in self.cli.MCP_TOOLS}
        desk_props = tools["clouddive_desktop"]["inputSchema"]["properties"]
        self.assertNotIn("include_context", desk_props, "clouddive_desktop must not expose unused include_context")
        br_schema = tools["clouddive_browser"]["inputSchema"]["properties"]
        self.assertIn("focus_tab", br_schema["action"]["enum"])
        for prop in ("button", "observe_current", "max_chars", "max_elements", "wait_until"):
            self.assertIn(prop, br_schema, f"clouddive_browser schema missing '{prop}'")
        self.assertIn("quiet", tools["clouddive_web_search"]["inputSchema"]["properties"])
        viewer_props = tools["clouddive_viewer"]["inputSchema"]["properties"]
        self.assertIn("embed", viewer_props)
        self.assertIn("mode", viewer_props)

        # 5. Plain-text `cmd_status` renders audio=playing / audio=ready / audio=off
        for gs_audio, expect_token in [
            ({"audioEnabled": True, "audioAvailable": True, "audioPlaying": True}, "audio=playing"),
            ({"audioEnabled": True, "audioAvailable": True, "audioPlaying": False}, "audio=ready"),
            ({"audioEnabled": False, "audioAvailable": False, "audioPlaying": False}, "audio=off"),
        ]:
            buf = io.StringIO()
            fake_status = {
                "backend": "cnb",
                "repo": "org/box",
                "runningCount": 1,
                "workspaces": [
                    {
                        "sn": "sn-1",
                        "baseUrl": "https://gw.cnb.run",
                        "gatewayStatus": {
                            "ready": True,
                            "chrome": True,
                            "viewer": True,
                            "resolution": "1920x1080",
                            **gs_audio,
                        },
                    }
                ],
            }
            with mock.patch.object(self.cli, "op_status", return_value=fake_status), mock.patch("sys.stdout", buf):
                self.cli.cmd_status({}, parser.parse_args(["status"]))
            self.assertIn(expect_token, buf.getvalue())

    def test_error_scrubber_redacts_tokens_tickets_and_userinfo_in_cli_and_mcp(self):
        secret_tok = "tok_super_secret_api_value_12345"
        ticket_val = "v1.1893456000000.abcdef1234567890abcdef"
        raw = (
            f"POST https://alice:pass123@gw.example.com/viewer-ticket failed: "
            f"Authorization: Bearer {secret_tok} "
            f"redirect=https://gw.example.com/viewer/index.html?ticket={ticket_val} "
            f"raw={secret_tok}"
        )
        scrubbed = self.cli._scrub_sensitive_text(raw, {"CLOUDDIVE_API_TOKEN": secret_tok})
        self.assertNotIn("alice:pass123", scrubbed)
        self.assertNotIn(secret_tok, scrubbed)
        self.assertNotIn(ticket_val, scrubbed)
        self.assertIn("[redacted]", scrubbed)

        # MCP tools/call scrubs secrets from both CloudDiveError and unexpected Exception
        fake_cfg = {"CLOUDDIVE_API_TOKEN": secret_tok, "_env": {}}
        with mock.patch.object(self.cli, "load_config", return_value=fake_cfg), mock.patch.object(
            self.cli,
            "dispatch_mcp_tool",
            side_effect=self.cli.CloudDiveError(f"gateway failed: Bearer {secret_tok} ?ticket={ticket_val}"),
        ):
            resp = self.cli.handle_mcp_request(
                fake_cfg,
                {"jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": {"name": "clouddive_status", "arguments": {}}},
            )
        self.assertTrue(resp["result"]["isError"])
        err_text = resp["result"]["content"][0]["text"]
        self.assertNotIn(secret_tok, err_text)
        self.assertNotIn(ticket_val, err_text)
        self.assertIn("[redacted]", err_text)

        # Unexpected Exception is also scrubbed in MCP
        with mock.patch.object(self.cli, "load_config", return_value=fake_cfg), mock.patch.object(
            self.cli,
            "dispatch_mcp_tool",
            side_effect=RuntimeError(f"boom with {secret_tok} and https://u:p@host/x"),
        ):
            resp2 = self.cli.handle_mcp_request(
                fake_cfg,
                {"jsonrpc": "2.0", "id": 8, "method": "tools/call", "params": {"name": "clouddive_status", "arguments": {}}},
            )
        self.assertTrue(resp2["result"]["isError"])
        err_text2 = resp2["result"]["content"][0]["text"]
        self.assertNotIn(secret_tok, err_text2)
        self.assertNotIn("u:p@", err_text2)

    def test_doctor_docker_backend_diagnostics_and_redaction(self):
        secret_tok = "docker_doctor_secret_token_9876543210"
        leaked_ticket = "v1.1893456000000.deadbeefcafebabe"

        class MockDockerDoctorHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def _send(self, code, payload):
                raw = json.dumps(payload).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self):
                if self.path == "/desk/health":
                    self._send(
                        200,
                        {
                            "ok": True,
                            "ready": True,
                            "version": "1.0.0",
                            "profile": "standard",
                            "machineTier": "standard",
                            "region": "global",
                            "effectiveRegion": "global",
                            "agentPolicy": "strict-gui",
                            "basePath": "/desk",
                            "tokenEpoch": 2,
                            "desktopSleeping": False,
                            "desktopSleepMs": 1800000,
                            "viewerTicket": leaked_ticket,
                        },
                    )
                    return
                if self.path == "/desk/status":
                    if self.headers.get("Authorization") != f"Bearer {secret_tok}":
                        self._send(401, {"error": f"unauthorized {secret_tok}"})
                        return
                    self._send(
                        200,
                        {
                            "ok": True,
                            "version": "1.0.0",
                            "profile": "standard",
                            "machineTier": "standard",
                            "region": "global",
                            "effectiveRegion": "global",
                            "agentPolicy": "strict-gui",
                            "basePath": "/desk",
                            "tokenEpoch": 2,
                            "tokenRotatedAt": "2027-01-02T00:00:00Z",
                            "desktopSleeping": False,
                            "desktopSleepMs": 1800000,
                            "apiToken": secret_tok,
                            "ticket": leaked_ticket,
                        },
                    )
                    return
                self._send(404, {"error": "not found"})

        srv, mock_base = self._start_mock_gateway(MockDockerDoctorHandler)
        try:
            home_dk = Path(self.tmp.name) / "clouddive-home-doc-docker"
            home_dk.mkdir(parents=True, exist_ok=True)
            docker_url = f"{mock_base}/desk"
            (home_dk / "config.env").write_text(
                f"CLOUDDIVE_BACKEND=docker\nCLOUDDIVE_DOCKER_URL={docker_url}\n",
                encoding="utf-8",
            )
            (home_dk / "secrets.env").write_text(f"CLOUDDIVE_API_TOKEN={secret_tok}\n", encoding="utf-8")
            os.chmod(home_dk / "secrets.env", 0o600)
            env_dk = self._isolated_home_env(home_dk)

            p_ok = subprocess.run(
                [sys.executable, str(CLI_PATH), "doctor", "--json"],
                env=env_dk,
                capture_output=True,
                text=True,
                check=True,
            )
            self.assertNotIn(secret_tok, p_ok.stdout + p_ok.stderr)
            self.assertNotIn(leaked_ticket, p_ok.stdout + p_ok.stderr)
            d_ok = json.loads(p_ok.stdout)
            self.assertTrue(d_ok["ok"])
            self.assertEqual(d_ok["backend"], "docker")
            self.assertEqual(d_ok["docker"]["basePath"], "/desk")
            self.assertTrue(d_ok["docker"]["hasBasePath"])
            self.assertTrue(d_ok["docker"]["tokenConfigured"])
            self.assertTrue(d_ok["docker"]["authOk"])
            self.assertEqual(d_ok["docker"]["tier"], "standard")
            self.assertEqual(d_ok["docker"]["agentPolicy"], "strict-gui")
            self.assertEqual(d_ok["docker"]["tokenEpoch"], 2)
            self.assertTrue(d_ok["docker"]["tokenRotated"])
            self.assertEqual(d_ok["docker"]["desktopSleepMs"], 1800000)

            # Wrong token -> 401 with zero leak of either wrong or real token
            wrong_tok = "wrong_docker_secret_token_00001111"
            (home_dk / "secrets.env").write_text(f"CLOUDDIVE_API_TOKEN={wrong_tok}\n", encoding="utf-8")
            os.chmod(home_dk / "secrets.env", 0o600)
            p_bad = subprocess.run(
                [sys.executable, str(CLI_PATH), "doctor", "--json"],
                env=env_dk,
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(p_bad.returncode, 0)
            combined_bad = p_bad.stdout + p_bad.stderr
            self.assertNotIn(wrong_tok, combined_bad)
            self.assertNotIn(secret_tok, combined_bad)
            self.assertNotIn(leaked_ticket, combined_bad)
            d_bad = json.loads(p_bad.stdout)
            self.assertFalse(d_bad["ok"])
            self.assertTrue(d_bad["docker"]["reachable"])
            self.assertFalse(d_bad["docker"]["authOk"])
            gw_bad = next(c for c in d_bad["checks"] if c["id"] == "docker_gateway")
            self.assertIn("clouddive rotate-token", gw_bad["fix"])
        finally:
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    unittest.main()
