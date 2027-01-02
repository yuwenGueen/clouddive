#!/usr/bin/env python3
"""End-to-end tests for CloudDive `docker` backend in cli/clouddive and `clouddive mcp`."""

import http.server
import json
import os
import secrets
import shutil
import socketserver
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CLI_PATH = ROOT / "cli" / "clouddive"
TEST_TOKEN = "docker-backend-e2e-token-0123456789abcdef"


class _MockGatewayState:
    def __init__(self):
        self.sleeping = False
        self.wake_calls = 0
        self.sleep_calls = 0
        self.browser_calls = []
        self.desktop_calls = []
        self.exec_calls = []
        self.overlay_calls = []
        self.control_owner = "agent"
        self.control_revision = 0
        self.version = "1.0.0"
        self.profile = "lite"
        self.machine_tier = "lite"
        self.low_mem = True
        self.region = "auto"
        self.effective_region = "global"
        self.agent_policy = "standard"
        self.human_pacing = False
        self.base_path = ""
        self.desktop_sleep_ms = 1800000
        self.api_token = TEST_TOKEN
        self.token_epoch = 1
        self.token_rotated_at = ""
        self.rotate_calls = []


def _start_mock_gateway(state: _MockGatewayState):
    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def _send_json(self, code, payload):
            raw = json.dumps(payload).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _check_auth(self):
            if self.headers.get("Authorization") != f"Bearer {state.api_token}":
                self._send_json(401, {"error": "unauthorized"})
                return False
            return True

        def _read_body(self):
            length = int(self.headers.get("Content-Length") or "0")
            if length <= 0:
                return {}
            return json.loads(self.rfile.read(length).decode("utf-8"))

        def _strip_base(self, raw_path):
            bp = (state.base_path or "").rstrip("/")
            if bp and raw_path.startswith(bp + "/"):
                return raw_path[len(bp):]
            if bp and raw_path == bp:
                return "/"
            return raw_path

        def do_GET(self):
            path = self._strip_base(self.path.split("?", 1)[0])
            if path == "/health":
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "ready": True,
                        "version": state.version,
                        "imageSha": "deadbeef1234",
                        "builtAt": "2026-12-31T00:00:00Z",
                        "profile": state.profile,
                        "machineTier": state.machine_tier,
                        "lowMem": state.low_mem,
                        "region": state.region,
                        "effectiveRegion": state.effective_region,
                        "agentPolicy": state.agent_policy,
                        "humanPacing": state.human_pacing,
                        "basePath": state.base_path,
                        "tokenEpoch": state.token_epoch,
                        "desktopSleeping": state.sleeping,
                        "desktopSleepMs": state.desktop_sleep_ms,
                        "chrome": not state.sleeping,
                        "viewer": not state.sleeping,
                        "runtime": not state.sleeping,
                        "resolution": "1280x800",
                    },
                )
                return
            if not self._check_auth():
                return
            if path == "/status":
                status_payload = {
                    "ok": True,
                    "backend": "docker",
                    "version": state.version,
                    "imageSha": "deadbeef1234",
                    "ready": True,
                    "profile": state.profile,
                    "machineTier": state.machine_tier,
                    "lowMem": state.low_mem,
                    "region": state.region,
                    "effectiveRegion": state.effective_region,
                    "agentPolicy": state.agent_policy,
                    "humanPacing": state.human_pacing,
                    "basePath": state.base_path,
                    "tokenEpoch": state.token_epoch,
                    "desktopSleeping": state.sleeping,
                    "desktopSleepMs": state.desktop_sleep_ms,
                    "chrome": not state.sleeping,
                    "viewer": not state.sleeping,
                    "runtime": not state.sleeping,
                    "resolution": "1280x800",
                    "idleMs": 1200,
                    "idleTimeoutMs": 0,
                    "restoreFailed": False,
                }
                if state.token_rotated_at:
                    status_payload["tokenRotatedAt"] = state.token_rotated_at
                self._send_json(200, status_payload)
                return
            if path == "/control/wait":
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "matched": True,
                        "control": state.control_owner,
                        "revision": state.control_revision,
                    },
                )
                return
            self._send_json(404, {"error": "not found"})

        def do_POST(self):
            path = self.path.split("?", 1)[0]
            if not self._check_auth():
                return
            body = self._read_body()
            if path == "/auth/rotate-token":
                state.rotate_calls.append(body)
                new_tok = str(body.get("newToken") or "").strip() if isinstance(body, dict) else ""
                if not new_tok:
                    new_tok = secrets.token_hex(24)
                elif len(new_tok) < 16:
                    self._send_json(400, {"ok": False, "error": "API token must be at least 16 characters."})
                    return
                state.api_token = new_tok
                state.token_epoch += 1
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "rotatedAt": "2027-01-01T12:00:00Z",
                        "tokenEpoch": state.token_epoch,
                        "newToken": new_tok,
                        "tokenPrefix": f"{new_tok[:4]}****",
                        "viewerPath": f"/viewer/index.html?ticket=v1.ep{state.token_epoch}.sig",
                    },
                )
                return
            if path == "/desktop/wake":
                was_sleeping = state.sleeping
                state.sleeping = False
                state.wake_calls += 1
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "desktopSleeping": False,
                        "woke": was_sleeping,
                        "alreadyAwake": not was_sleeping,
                    },
                )
                return
            if path == "/desktop/sleep":
                already = state.sleeping
                state.sleeping = True
                state.sleep_calls += 1
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "desktopSleeping": True,
                        "alreadySleeping": already,
                    },
                )
                return
            if path == "/viewer-ticket":
                if state.sleeping:
                    state.sleeping = False
                    state.wake_calls += 1
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "ticket": "v1.9999999999999.sig",
                        "expiresAt": "2030-01-01T00:00:00Z",
                        "viewerPath": "/viewer/index.html?ticket=v1.9999999999999.sig",
                    },
                )
                return
            if path == "/browser":
                state.browser_calls.append(body)
                args = body.get("args", body)
                self._send_json(
                    200,
                    {
                        "exitCode": 0,
                        "result": {
                            "ok": True,
                            "action": args.get("action", "open"),
                            "url": args.get("url", "https://example.com"),
                            "title": "Example Domain",
                        },
                    },
                )
                return
            if path == "/desktop":
                state.desktop_calls.append(body)
                args = body.get("args", body)
                self._send_json(
                    200,
                    {
                        "exitCode": 0,
                        "result": {
                            "ok": True,
                            "action": args.get("action", "windows"),
                            "windows": [{"id": "0x1", "title": "Chrome"}],
                        },
                    },
                )
                return
            if path == "/exec":
                state.exec_calls.append(body)
                self._send_json(
                    200,
                    {
                        "exitCode": 0,
                        "stdout": f"ran:{body.get('command', '')}\n",
                        "stderr": "",
                    },
                )
                return
            if path == "/overlay":
                state.overlay_calls.append(body)
                self._send_json(200, {"ok": True, "count": 1, "items": [body]})
                return
            if path == "/control":
                state.control_owner = body.get("control", "agent")
                if state.control_owner == "user":
                    state.control_revision += 1
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "control": state.control_owner,
                        "userControl": state.control_owner == "user",
                        "revision": state.control_revision,
                    },
                )
                return
            self._send_json(404, {"error": "not found"})

        def do_DELETE(self):
            if not self._check_auth():
                return
            if self.path.startswith("/overlay"):
                self._send_json(200, {"ok": True, "count": 0, "items": []})
                return
            self._send_json(404, {"error": "not found"})

    class ThreadingServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
        daemon_threads = True

    srv = ThreadingServer(("127.0.0.1", 0), Handler)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, f"http://127.0.0.1:{srv.server_address[1]}"


class DockerBackendTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="clouddive-docker-backend-")
        self.cfg_dir = Path(self.tmp) / "cfg"
        self.state = _MockGatewayState()
        self.srv, self.gw_url = _start_mock_gateway(self.state)

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _env(self, extra=None):
        env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": self.tmp,
            "CLOUDDIVE_CONFIG_DIR": str(self.cfg_dir),
            "CLOUDDIVE_DISABLE_GIT_CREDENTIAL": "1",
            "CLOUDDIVE_DISABLE_GH_CLI": "1",
        }
        if extra:
            env.update(extra)
        return env

    def _run(self, *args, env_extra=None):
        return subprocess.run(
            [sys.executable, str(CLI_PATH), *args],
            env=self._env(env_extra),
            capture_output=True,
            text=True,
            timeout=20,
        )

    def test_init_security_guards_and_verification(self):
        # 1. Remote plaintext http:// is rejected by default
        bad_http = self._run(
            "init",
            "--backend", "docker",
            "--docker-url", "http://vps.example.com:18866",
            "--api-token", TEST_TOKEN,
            "--no-verify",
            "--json",
        )
        self.assertNotEqual(bad_http.returncode, 0)
        self.assertIn("https://", bad_http.stderr + bad_http.stdout)

        # 2. Explicit --allow-insecure-http allows remote http:// when opted in
        opt_cfg = Path(self.tmp) / "opt-insecure"
        ok_opt = self._run(
            "init",
            "--backend", "docker",
            "--docker-url", "http://vps.example.com:18866",
            "--allow-insecure-http",
            "--api-token", TEST_TOKEN,
            "--no-verify",
            "--json",
            env_extra={"CLOUDDIVE_CONFIG_DIR": str(opt_cfg)},
        )
        self.assertEqual(ok_opt.returncode, 0, ok_opt.stderr)
        opt_data = json.loads(ok_opt.stdout)
        self.assertEqual(opt_data["backend"], "docker")
        self.assertEqual(opt_data["allowInsecureHttp"], True)
        self.assertNotIn(TEST_TOKEN, ok_opt.stdout)

        # 3. Remote https:// accepted with --no-verify
        https_cfg = Path(self.tmp) / "https-cfg"
        ok_https = self._run(
            "init",
            "--backend", "docker",
            "--docker-url", "https://desk.example.com/",
            "--api-token", TEST_TOKEN,
            "--no-verify",
            "--json",
            env_extra={"CLOUDDIVE_CONFIG_DIR": str(https_cfg)},
        )
        self.assertEqual(ok_https.returncode, 0, ok_https.stderr)
        self.assertEqual(json.loads(ok_https.stdout)["dockerUrl"], "https://desk.example.com")

        # 4. Wrong token fails live verification during init
        bad_auth = self._run(
            "init",
            "--backend", "docker",
            "--docker-url", self.gw_url,
            "--api-token", "wrong-token-0123456789",
            "--json",
        )
        self.assertNotEqual(bad_auth.returncode, 0)
        self.assertIn("401", bad_auth.stderr + bad_auth.stdout)

        # 5. Valid loopback init verifies /health + Bearer /status and saves 0600 files
        ok_init = self._run(
            "init",
            "--backend", "docker",
            "--docker-url", self.gw_url,
            "--api-token", TEST_TOKEN,
            "--json",
        )
        self.assertEqual(ok_init.returncode, 0, ok_init.stderr)
        data = json.loads(ok_init.stdout)
        self.assertEqual(data["ok"], True)
        self.assertEqual(data["backend"], "docker")
        self.assertEqual(data["dockerUrl"], self.gw_url)
        self.assertEqual(data["gatewayVerification"]["ok"], True)
        self.assertEqual(data["gatewayVerification"]["profile"], "lite")
        self.assertNotIn(TEST_TOKEN, ok_init.stdout, "init JSON must never print plaintext token")

        sec_mode = stat.S_IMODE((self.cfg_dir / "secrets.env").stat().st_mode)
        self.assertEqual(sec_mode, 0o600)

    def test_full_docker_cli_lifecycle_and_sleep_wake(self):
        # Initialize docker backend
        init_r = self._run(
            "init",
            "--backend", "docker",
            "--docker-url", self.gw_url,
            "--api-token", TEST_TOKEN,
            "--json",
        )
        self.assertEqual(init_r.returncode, 0, init_r.stderr)

        # doctor passes with zero CNB/GitHub tokens
        doc_r = self._run("doctor", "--json")
        self.assertEqual(doc_r.returncode, 0, doc_r.stderr)
        doc = json.loads(doc_r.stdout)
        self.assertEqual(doc["ok"], True)
        self.assertEqual(doc["backend"], "docker")
        self.assertEqual(doc["initialized"], True)
        self.assertNotIn(TEST_TOKEN, doc_r.stdout)

        # Simulate sleeping desktop -> `clouddive up` wakes it via POST /desktop/wake
        self.state.sleeping = True
        up_r = self._run("up", "--json")
        self.assertEqual(up_r.returncode, 0, up_r.stderr)
        up = json.loads(up_r.stdout)
        self.assertEqual(up["ok"], True)
        self.assertEqual(up["backend"], "docker")
        self.assertEqual(up["wokeDesktop"], True)
        self.assertEqual(self.state.wake_calls, 1)
        self.assertEqual(self.state.sleeping, False)
        self.assertIn("/viewer/index.html?ticket=", up["viewerUrl"])

        # status
        st_r = self._run("status", "--json")
        self.assertEqual(st_r.returncode, 0, st_r.stderr)
        st = json.loads(st_r.stdout)
        self.assertEqual(st["backend"], "docker")
        self.assertEqual(st["runningCount"], 1)
        self.assertEqual(st["workspaces"][0]["profile"], "lite")
        self.assertEqual(st["workspaces"][0]["desktopSleeping"], False)

        # viewer
        vw_r = self._run("viewer", "--json")
        self.assertEqual(vw_r.returncode, 0, vw_r.stderr)
        self.assertIn("/viewer/index.html?ticket=", json.loads(vw_r.stdout)["viewerUrl"])

        # browser
        br_r = self._run("browser", "open", "https://example.com", "--json")
        self.assertEqual(br_r.returncode, 0, br_r.stderr)
        self.assertEqual(json.loads(br_r.stdout)["result"]["url"], "https://example.com")

        # desktop
        dt_r = self._run("desktop", "windows", "--json")
        self.assertEqual(dt_r.returncode, 0, dt_r.stderr)
        self.assertEqual(json.loads(dt_r.stdout)["result"]["action"], "windows")

        # exec (--json before command because exec command consumes remainder)
        ex_r = self._run("exec", "--json", "echo hello-docker")
        self.assertEqual(ex_r.returncode, 0, ex_r.stderr)
        self.assertEqual(json.loads(ex_r.stdout)["stdout"], "ran:echo hello-docker\n")

        # handoff (--no-wait --open none)
        ho_r = self._run("handoff", "--url", "https://example.com/login", "--message", "Please sign in", "--open", "none", "--no-wait", "--json")
        self.assertEqual(ho_r.returncode, 0, ho_r.stderr)
        ho = json.loads(ho_r.stdout)
        self.assertEqual(ho["ok"], True)
        self.assertIn("/viewer/index.html?ticket=", ho["viewerUrl"])

        # save & archives report local /workspace volume persistence (no CNB/GitHub errors)
        sv_r = self._run("save", "--json")
        self.assertEqual(sv_r.returncode, 0, sv_r.stderr)
        sv = json.loads(sv_r.stdout)
        self.assertEqual(sv["ok"], True)
        self.assertEqual(sv["backend"], "docker")
        self.assertEqual(sv["localVolume"], True)
        self.assertIn("/workspace", sv["message"])

        ar_r = self._run("archives", "--json")
        self.assertEqual(ar_r.returncode, 0, ar_r.stderr)
        ar = json.loads(ar_r.stdout)
        self.assertEqual(ar["ok"], True)
        self.assertEqual(ar["backend"], "docker")
        self.assertEqual(ar["localVolume"], True)
        self.assertIn("/workspace", ar["message"])

        # down puts desktop to sleep via POST /desktop/sleep instead of killing container
        dn_r = self._run("down", "--json")
        self.assertEqual(dn_r.returncode, 0, dn_r.stderr)
        dn = json.loads(dn_r.stdout)
        self.assertEqual(dn["ok"], True)
        self.assertEqual(dn["backend"], "docker")
        self.assertEqual(dn["action"], "desktop-sleep")
        self.assertEqual(dn["desktopSleeping"], True)
        self.assertIn("deploy.sh down", dn["containerStopHint"])
        self.assertEqual(self.state.sleep_calls, 1)
        self.assertEqual(self.state.sleeping, True)

    def test_isolated_profile_init_with_docker_backend(self):
        env_no_dir = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": self.tmp,
            "CLOUDDIVE_DISABLE_GIT_CREDENTIAL": "1",
            "CLOUDDIVE_DISABLE_GH_CLI": "1",
        }
        r = subprocess.run(
            [
                sys.executable,
                str(CLI_PATH),
                "init",
                "--backend", "docker",
                "--profile", "vps1",
                "--docker-url", self.gw_url,
                "--api-token", TEST_TOKEN,
                "--json",
            ],
            env=env_no_dir,
            capture_output=True,
            text=True,
            timeout=20,
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        out = json.loads(r.stdout)
        self.assertEqual(out["backend"], "docker")
        self.assertEqual(out["profile"], "vps1")
        self.assertEqual(out["dockerUrl"], self.gw_url)

        st = subprocess.run(
            [sys.executable, str(CLI_PATH), "status", "--profile", "vps1", "--json"],
            env=env_no_dir,
            capture_output=True,
            text=True,
            timeout=20,
        )
        self.assertEqual(st.returncode, 0, st.stderr)
        st_data = json.loads(st.stdout)
        self.assertEqual(st_data["backend"], "docker")
        self.assertEqual(st_data["runningCount"], 1)

    def test_mcp_stdio_jsonrpc_with_docker_backend(self):
        init_r = self._run(
            "init",
            "--backend", "docker",
            "--docker-url", self.gw_url,
            "--api-token", TEST_TOKEN,
            "--json",
        )
        self.assertEqual(init_r.returncode, 0, init_r.stderr)

        # Put desktop to sleep so clouddive_up via MCP verifies wake behavior too
        self.state.sleeping = True

        requests = [
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "test", "version": "1.0"}}},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
            {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "clouddive_up", "arguments": {}}},
            {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "clouddive_status", "arguments": {}}},
            {"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "clouddive_browser", "arguments": {"action": "open", "url": "https://example.org"}}},
            {"jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": {"name": "clouddive_exec", "arguments": {"command": "uname -a"}}},
            {"jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": {"name": "clouddive_save", "arguments": {}}},
            {"jsonrpc": "2.0", "id": 8, "method": "tools/call", "params": {"name": "clouddive_archives", "arguments": {}}},
            {"jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": {"name": "clouddive_down", "arguments": {}}},
        ]
        stdin_data = "\n".join(json.dumps(r) for r in requests) + "\n"
        proc = subprocess.run(
            [sys.executable, str(CLI_PATH), "mcp"],
            input=stdin_data,
            env=self._env(),
            capture_output=True,
            text=True,
            timeout=20,
            check=True,
        )
        responses = {json.loads(line)["id"]: json.loads(line) for line in proc.stdout.splitlines() if line.strip()}
        self.assertIn("result", responses[1])

        tools = responses[2]["result"]["tools"]
        self.assertEqual(len(tools), 18)
        tool_map = {t["name"]: t for t in tools}
        self.assertIn("Docker", tool_map["clouddive_up"]["description"])
        self.assertIn("AGENT_POLICY_BLOCKED", tool_map["clouddive_web_search"]["description"])
        self.assertIn("HUMAN_CONTROL_ACTIVE", tool_map["clouddive_browser"]["description"])
        self.assertIn("strict-gui", tool_map["clouddive_desktop"]["description"])
        self.assertIn("curl", tool_map["clouddive_exec"]["description"])

        def tool_json(req_id):
            resp = responses[req_id]
            self.assertNotIn("error", resp, resp)
            res = resp["result"]
            self.assertFalse(res.get("isError"), res)
            return json.loads(res["content"][0]["text"])

        up_out = tool_json(3)
        self.assertEqual(up_out["backend"], "docker")
        self.assertEqual(up_out["wokeDesktop"], True)

        st_out = tool_json(4)
        self.assertEqual(st_out["backend"], "docker")
        self.assertEqual(st_out["runningCount"], 1)

        br_out = tool_json(5)
        self.assertEqual(br_out["result"]["url"], "https://example.org")

        ex_out = tool_json(6)
        self.assertEqual(ex_out["stdout"], "ran:uname -a\n")

        sv_out = tool_json(7)
        self.assertEqual(sv_out["localVolume"], True)

        ar_out = tool_json(8)
        self.assertEqual(ar_out["localVolume"], True)

        dn_out = tool_json(9)
        self.assertEqual(dn_out["action"], "desktop-sleep")
        self.assertEqual(self.state.sleeping, True)

    def test_rotate_token_cli_updates_local_secrets_and_clears_cache(self):
        init_r = self._run(
            "init",
            "--backend", "docker",
            "--docker-url", self.gw_url,
            "--api-token", TEST_TOKEN,
            "--json",
        )
        self.assertEqual(init_r.returncode, 0, init_r.stderr)

        # Populate state.json cache first via up
        up_r = self._run("up", "--json")
        self.assertEqual(up_r.returncode, 0, up_r.stderr)
        self.assertTrue((self.cfg_dir / "state.json").is_file())

        # Reject short --set token locally before calling gateway
        bad_r = self._run("rotate-token", "--set", "too-short", "--json")
        self.assertNotEqual(bad_r.returncode, 0)
        self.assertEqual(len(self.state.rotate_calls), 0)

        # Auto-generated rotation: hides newToken by default, updates 0600 secrets.env, clears state.json
        rot1 = self._run("rotate-token", "--json")
        self.assertEqual(rot1.returncode, 0, rot1.stderr)
        d1 = json.loads(rot1.stdout)
        self.assertEqual(d1["ok"], True)
        self.assertEqual(d1["tokenEpoch"], 2)
        self.assertNotIn("newToken", d1)
        self.assertNotIn(self.state.api_token, rot1.stdout, "rotate-token must hide plaintext token without --show")
        self.assertIn("/viewer/index.html?ticket=v1.ep2.sig", d1["viewerUrl"])
        self.assertFalse((self.cfg_dir / "state.json").exists(), "rotate-token must clear cached active state")

        sec_path = self.cfg_dir / "secrets.env"
        self.assertEqual(stat.S_IMODE(sec_path.stat().st_mode), 0o600)
        self.assertIn(f"CLOUDDIVE_API_TOKEN={self.state.api_token}", sec_path.read_text("utf-8"))

        # Subsequent status works immediately using the newly rotated token
        st_after = self._run("status", "--json")
        self.assertEqual(st_after.returncode, 0, st_after.stderr)
        self.assertEqual(json.loads(st_after.stdout)["runningCount"], 1)

        # Explicit --set + --show returns newToken once and updates secrets.env again
        explicit_tok = "explicit-cli-rotated-token-9876543210"
        rot2 = self._run("rotate-token", "--set", explicit_tok, "--show", "--json")
        self.assertEqual(rot2.returncode, 0, rot2.stderr)
        d2 = json.loads(rot2.stdout)
        self.assertEqual(d2["ok"], True)
        self.assertEqual(d2["tokenEpoch"], 3)
        self.assertEqual(d2["newToken"], explicit_tok)
        self.assertEqual(self.state.api_token, explicit_tok)
        self.assertIn(f"CLOUDDIVE_API_TOKEN={explicit_tok}", sec_path.read_text("utf-8"))

        st_after2 = self._run("status", "--json")
        self.assertEqual(st_after2.returncode, 0, st_after2.stderr)
        self.assertEqual(json.loads(st_after2.stdout)["runningCount"], 1)

    def test_doctor_docker_diagnostics_subpath_runtime_meta_401_unreachable_and_zero_leak(self):
        # Configure subpath + rich runtime state (rotated token, micro tier, visual-browser policy, sleeping desktop)
        self.state.base_path = "/clouddive"
        self.state.profile = "lite"
        self.state.machine_tier = "micro"
        self.state.region = "auto"
        self.state.effective_region = "global"
        self.state.agent_policy = "visual-browser"
        self.state.human_pacing = True
        self.state.sleeping = True
        self.state.desktop_sleep_ms = 1800000
        self.state.token_epoch = 2
        self.state.token_rotated_at = "2027-01-02T01:23:45Z"
        subpath_url = f"{self.gw_url}/clouddive"

        init_r = self._run(
            "init",
            "--backend", "docker",
            "--docker-url", subpath_url,
            "--api-token", TEST_TOKEN,
            "--json",
        )
        self.assertEqual(init_r.returncode, 0, init_r.stderr)

        # 1. Healthy doctor --json + human output
        doc_json_r = self._run("doctor", "--json")
        self.assertEqual(doc_json_r.returncode, 0, doc_json_r.stderr)
        self.assertNotIn(TEST_TOKEN, doc_json_r.stdout + doc_json_r.stderr)
        doc = json.loads(doc_json_r.stdout)
        self.assertTrue(doc["ok"])
        self.assertEqual(doc["backend"], "docker")
        self.assertEqual(doc["dockerUrl"], subpath_url)
        dk = doc["docker"]
        self.assertEqual(dk["dockerUrl"], subpath_url)
        self.assertEqual(dk["basePath"], "/clouddive")
        self.assertTrue(dk["hasBasePath"])
        self.assertTrue(dk["tokenConfigured"])
        self.assertTrue(dk["reachable"])
        self.assertTrue(dk["authOk"])
        self.assertEqual(dk["profile"], "lite")
        self.assertEqual(dk["tier"], "micro")
        self.assertEqual(dk["machineTier"], "micro")
        self.assertEqual(dk["region"], "auto")
        self.assertEqual(dk["effectiveRegion"], "global")
        self.assertEqual(dk["agentPolicy"], "visual-browser")
        self.assertTrue(dk["humanPacing"])
        self.assertTrue(dk["desktopSleeping"])
        self.assertEqual(dk["desktopSleepMs"], 1800000)
        self.assertEqual(dk["tokenEpoch"], 2)
        self.assertTrue(dk["tokenRotated"])
        self.assertEqual(dk["tokenRotatedAt"], "2027-01-02T01:23:45Z")

        gw_chk = next(c for c in doc["checks"] if c["id"] == "docker_gateway")
        self.assertEqual(gw_chk["status"], "pass")
        self.assertEqual(gw_chk["basePath"], "/clouddive")
        self.assertEqual(gw_chk["agentPolicy"], "visual-browser")
        self.assertEqual(gw_chk["tokenEpoch"], 2)

        doc_human_r = self._run("doctor")
        self.assertEqual(doc_human_r.returncode, 0, doc_human_r.stderr)
        self.assertNotIn(TEST_TOKEN, doc_human_r.stdout + doc_human_r.stderr)
        self.assertIn("basePath=/clouddive", doc_human_r.stdout)
        self.assertIn("profile=lite/micro", doc_human_r.stdout)
        self.assertIn("region=global", doc_human_r.stdout)
        self.assertIn("policy=visual-browser", doc_human_r.stdout)
        self.assertIn("desktop=sleeping", doc_human_r.stdout)
        self.assertIn("epoch=2, rotated", doc_human_r.stdout)

        # 2. --skip-network avoids live calls while preserving subpath & tokenConfigured info
        skip_r = self._run("doctor", "--skip-network", "--json")
        self.assertEqual(skip_r.returncode, 0, skip_r.stderr)
        skip_doc = json.loads(skip_r.stdout)
        self.assertTrue(skip_doc["ok"])
        self.assertEqual(skip_doc["docker"]["basePath"], "/clouddive")
        self.assertTrue(skip_doc["docker"]["hasBasePath"])
        self.assertTrue(skip_doc["docker"]["tokenConfigured"])
        self.assertIsNone(skip_doc["docker"]["reachable"])
        self.assertNotIn(TEST_TOKEN, skip_r.stdout + skip_r.stderr)

        # 3. 401 token mismatch after server hot rotation: reports health meta + actionable repair hint, zero leak
        rotated_secret = "rotated-on-server-secret-999988887777"
        self.state.api_token = rotated_secret
        self.state.token_epoch = 3
        bad_auth_r = self._run("doctor", "--json")
        self.assertNotEqual(bad_auth_r.returncode, 0)
        combined_401 = bad_auth_r.stdout + bad_auth_r.stderr
        self.assertNotIn(TEST_TOKEN, combined_401)
        self.assertNotIn(rotated_secret, combined_401)
        doc_401 = json.loads(bad_auth_r.stdout)
        self.assertFalse(doc_401["ok"])
        self.assertTrue(doc_401["docker"]["reachable"])
        self.assertFalse(doc_401["docker"]["authOk"])
        self.assertTrue(doc_401["docker"]["tokenConfigured"])
        self.assertEqual(doc_401["docker"]["tokenEpoch"], 3)
        self.assertTrue(doc_401["docker"]["tokenRotated"])
        self.assertEqual(doc_401["docker"]["basePath"], "/clouddive")
        self.assertEqual(doc_401["docker"]["agentPolicy"], "visual-browser")
        gw_401 = next(c for c in doc_401["checks"] if c["id"] == "docker_gateway")
        self.assertEqual(gw_401["httpStatus"], 401)
        self.assertIn("clouddive-viewer", gw_401["fix"])
        self.assertIn("clouddive init --backend docker", gw_401["fix"])
        self.assertIn("clouddive rotate-token", gw_401["fix"])

        # 4. Unreachable Docker gateway fails fast with actionable fix and zero secret leak
        dead_cfg = Path(self.tmp) / "dead-docker-cfg"
        dead_cfg.mkdir(parents=True, exist_ok=True)
        (dead_cfg / "config.env").write_text(
            "CLOUDDIVE_BACKEND=docker\nCLOUDDIVE_DOCKER_URL=http://127.0.0.1:1/clouddive\n",
            encoding="utf-8",
        )
        (dead_cfg / "secrets.env").write_text(f"CLOUDDIVE_API_TOKEN={TEST_TOKEN}\n", encoding="utf-8")
        os.chmod(dead_cfg / "secrets.env", 0o600)
        dead_r = self._run("doctor", "--json", env_extra={"CLOUDDIVE_CONFIG_DIR": str(dead_cfg)})
        self.assertNotEqual(dead_r.returncode, 0)
        self.assertNotIn(TEST_TOKEN, dead_r.stdout + dead_r.stderr)
        dead_doc = json.loads(dead_r.stdout)
        self.assertFalse(dead_doc["ok"])
        self.assertFalse(dead_doc["docker"]["reachable"])
        self.assertFalse(dead_doc["docker"]["authOk"])
        self.assertEqual(dead_doc["docker"]["basePath"], "/clouddive")
        dead_gw = next(c for c in dead_doc["checks"] if c["id"] == "docker_gateway")
        self.assertIn("clouddive-viewer", dead_gw["fix"])
        self.assertIn("clouddive init --backend docker", dead_gw["fix"])


if __name__ == "__main__":
    unittest.main()
