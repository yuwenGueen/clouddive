#!/usr/bin/env python3
"""End-to-end unit & mock-server tests for CloudDive GitHub Codespaces + GitHub Releases backend.

Covers:
  1. `clouddive init --backend github` config/secrets generation (0600) & config precedence
  2. `GitHubBackend`: `up` (create basicLinux32gb + poll Starting->Available + gateway health + reuse),
     `status`, shared `exec`, `archives`, `down` (save willShutdown=True -> DELETE destroy),
     `down --keep-record` (POST .../stop), and save-failure destroy protection
  3. `runtime/state.py` GitHub Releases encrypted round-trip (CLDVGCM1 + zstd + Chromium Allowlist),
     302 redirect zero-Authorization-forwarding security check, and old snapshot pruning
  4. `.devcontainer/devcontainer.json` and `.github/workflows/build-image.yml`
     structural verification
"""

from __future__ import annotations

import base64
import http.server
import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.parse

ROOT = Path(__file__).resolve().parent.parent
CLI_PATH = ROOT / "cli" / "clouddive"
STATE_SCRIPT = ROOT / "runtime" / "state.py"


def load_cli_module():
    loader = importlib.machinery.SourceFileLoader("clouddive_cli_gh_mod", str(CLI_PATH))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


class _FastLocalServer(http.server.ThreadingHTTPServer):
    def server_bind(self):
        http.server.socketserver.TCPServer.server_bind(self)
        host, port = self.server_address[:2]
        self.server_name = host
        self.server_port = port


def start_mock_server(handler_cls):
    srv = _FastLocalServer(("127.0.0.1", 0), handler_cls)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, f"http://127.0.0.1:{srv.server_port}"


class TestGitHubCodespacesAndReleasesBackend(unittest.TestCase):
    def setUp(self):
        self.cli = load_cli_module()
        self.tmp = tempfile.TemporaryDirectory(prefix="clouddive-gh-test-")
        self.cfg_dir = Path(self.tmp.name) / "config"

    def tearDown(self):
        self.tmp.cleanup()

    def test_init_github_backend_writes_0600_config_and_hints(self):
        env = {
            **os.environ,
            "CLOUDDIVE_CONFIG_DIR": str(self.cfg_dir),
            "CLOUDDIVE_DISABLE_GIT_CREDENTIAL": "1",
            "CLOUDDIVE_DISABLE_GH_CLI": "1",
        }
        proc = subprocess.run(
            [
                sys.executable,
                str(CLI_PATH),
                "init",
                "--backend",
                "github",
                "--repo",
                "alice-dev/private-clouddive",
                "--github-token",
                "ghp_dummy_token_0123456789",
                "--location",
                "SoutheastAsia",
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
        self.assertEqual(out["backend"], "github")
        self.assertEqual(out["repo"], "alice-dev/private-clouddive")
        self.assertEqual(out["machine"], "basicLinux32gb")
        self.assertEqual(out["location"], "SoutheastAsia")
        self.assertTrue(out["hasGithubToken"])
        self.assertTrue(out["generatedApiToken"])
        self.assertTrue(out["generatedArchiveKey"])
        self.assertIn("CLOUDDIVE_API_TOKEN=", out["githubSecretsSnippet"])
        self.assertIn("CLOUDDIVE_ARCHIVE_KEY=", out["githubSecretsSnippet"])
        self.assertEqual(out["ghRefreshHint"], "gh auth refresh -s codespace")

        sec_path = self.cfg_dir / "secrets.env"
        self.assertEqual(stat.S_IMODE(sec_path.stat().st_mode), 0o600)

        loaded = self.cli.load_config(
            env={
                "CLOUDDIVE_CONFIG_DIR": str(self.cfg_dir),
                "CLOUDDIVE_DISABLE_GIT_CREDENTIAL": "1",
                "CLOUDDIVE_DISABLE_GH_CLI": "1",
            }
        )
        self.assertEqual(loaded["CLOUDDIVE_BACKEND"], "github")
        self.assertEqual(loaded["CLOUDDIVE_REPO"], "alice-dev/private-clouddive")
        self.assertEqual(loaded["GITHUB_TOKEN"], "ghp_dummy_token_0123456789")
        self.assertEqual(loaded["CLOUDDIVE_GITHUB_MACHINE"], "basicLinux32gb")
        self.assertEqual(loaded["CLOUDDIVE_GITHUB_LOCATION"], "SoutheastAsia")
        self.assertGreaterEqual(len(loaded["CLOUDDIVE_API_TOKEN"]), 64)

        # CLI --backend flag overrides config backend cleanly
        parser = self.cli.build_parser()
        args = parser.parse_args(["--backend", "github", "up", "--machine", "standardLinux32gb", "--location", "WestUs2"])
        self.assertEqual(args.backend, "github")
        self.assertEqual(args.machine, "standardLinux32gb")
        self.assertEqual(args.location, "WestUs2")

    def test_github_backend_full_lifecycle_against_mock_api(self):
        gw_state = {"save_calls": [], "fail_save": False, "exec_calls": []}

        class MockGatewayHandler(http.server.BaseHTTPRequestHandler):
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
                if self.path == "/health":
                    self._send(200, {"ok": True, "ready": True, "chrome": True, "viewer": True, "runtime": True})
                    return
                if self.path == "/status":
                    self._send(
                        200,
                        {
                            "ok": True,
                            "backend": "github",
                            "ready": True,
                            "chrome": True,
                            "viewer": True,
                            "idleMs": 1200,
                            "idleTimeoutMs": 1800000,
                            "restoreInfo": {"ok": True, "restored": True, "archive": "state-20261215T000000Z.tar.zst.enc"},
                        },
                    )
                    return
                self._send(404, {"error": "not found"})

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8") or "{}") if length else {}
                if self.path == "/viewer-ticket":
                    self._send(200, {"ok": True, "ticket": "t-gh-1", "viewerPath": "/viewer/index.html?ticket=t-gh-1"})
                    return
                if self.path == "/exec":
                    gw_state["exec_calls"].append(body)
                    self._send(200, {"exitCode": 0, "stdout": "hello-from-codespace\n", "stderr": ""})
                    return
                if self.path == "/save":
                    gw_state["save_calls"].append(body)
                    if gw_state["fail_save"]:
                        self._send(409, {"ok": False, "error": "simulated save failure"})
                        return
                    self._send(200, {"ok": True, "backend": "github", "archive": "state-20261215T120000Z.tar.zst.enc", "bytes": 42000})
                    return
                self._send(404, {"error": "not found"})

        gw_srv, gw_base = start_mock_server(MockGatewayHandler)

        gh_state = {
            "codespaces": [],
            "create_payloads": [],
            "delete_calls": [],
            "stop_calls": [],
            "poll_count": 0,
            "assets": [
                {"id": 101, "name": "state-20261214T100000Z.tar.zst.enc", "size": 31000, "updated_at": "2026-12-14T10:00:00Z"},
                {"id": 102, "name": "state-20261215T100000Z.tar.zst.enc", "size": 45000, "updated_at": "2026-12-15T10:00:00Z"},
            ],
        }

        class MockGitHubApiHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def _send(self, code, obj):
                raw = json.dumps(obj).encode("utf-8") if obj is not None else b""
                self.send_response(code)
                if raw:
                    self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                if raw:
                    self.wfile.write(raw)

            def _check_auth(self):
                if self.headers.get("Authorization") != "Bearer ghp_mock_secret":
                    self._send(401, {"message": "Bad credentials"})
                    return False
                return True

            def do_GET(self):
                if not self._check_auth():
                    return
                if self.path == "/repos/alice-dev/my-desk/codespaces":
                    self._send(200, {"total_count": len(gh_state["codespaces"]), "codespaces": gh_state["codespaces"]})
                    return
                if self.path.startswith("/user/codespaces/"):
                    name = self.path.split("/user/codespaces/", 1)[1]
                    cs = next((c for c in gh_state["codespaces"] if c["name"] == name), None)
                    if not cs:
                        self._send(404, {"message": "Not Found"})
                        return
                    gh_state["poll_count"] += 1
                    if cs["state"] == "Starting" and gh_state["poll_count"] >= 2:
                        cs["state"] = "Available"
                    self._send(200, cs)
                    return
                if self.path == "/repos/alice-dev/my-desk/releases/tags/state-store":
                    self._send(200, {"id": 9001, "tag_name": "state-store", "assets": gh_state["assets"]})
                    return
                self._send(404, {"message": f"Unhandled GET {self.path}"})

            def do_POST(self):
                if not self._check_auth():
                    return
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8") or "{}") if length else {}
                if self.path == "/repos/alice-dev/my-desk/codespaces":
                    gh_state["create_payloads"].append(body)
                    cs = {
                        "name": "alice-dev-my-desk-abc123",
                        "state": "Starting",
                        "location": body.get("location", "SoutheastAsia"),
                        "machine": {"name": body.get("machine", "basicLinux32gb")},
                        "git_status": {"ref": body.get("ref", "main")},
                        "web_url": "https://alice-dev-my-desk-abc123.github.dev",
                        "created_at": "2026-12-15T12:00:00Z",
                    }
                    gh_state["codespaces"].append(cs)
                    self._send(201, cs)
                    return
                if self.path.startswith("/user/codespaces/") and self.path.endswith("/stop"):
                    name = self.path.split("/user/codespaces/", 1)[1][:-5]
                    gh_state["stop_calls"].append(name)
                    for c in gh_state["codespaces"]:
                        if c["name"] == name:
                            c["state"] = "Shutdown"
                    self._send(200, {"name": name, "state": "Shutdown"})
                    return
                if self.path.startswith("/user/codespaces/") and self.path.endswith("/start"):
                    name = self.path.split("/user/codespaces/", 1)[1][:-6]
                    for c in gh_state["codespaces"]:
                        if c["name"] == name:
                            c["state"] = "Available"
                            self._send(200, c)
                            return
                    self._send(404, {"message": "Not Found"})
                    return
                self._send(404, {"message": f"Unhandled POST {self.path}"})

            def do_DELETE(self):
                if not self._check_auth():
                    return
                if self.path.startswith("/user/codespaces/"):
                    name = self.path.split("/user/codespaces/", 1)[1]
                    gh_state["delete_calls"].append(name)
                    gh_state["codespaces"] = [c for c in gh_state["codespaces"] if c["name"] != name]
                    self._send(202, None)
                    return
                self._send(404, {"message": f"Unhandled DELETE {self.path}"})

        gh_srv, gh_base = start_mock_server(MockGitHubApiHandler)
        try:
            cfg = self.cli.load_config(
                env={
                    "CLOUDDIVE_CONFIG_DIR": str(self.cfg_dir),
                    "CLOUDDIVE_DISABLE_GIT_CREDENTIAL": "1",
                    "CLOUDDIVE_DISABLE_GH_CLI": "1",
                    "CLOUDDIVE_BACKEND": "github",
                    "CLOUDDIVE_REPO": "alice-dev/my-desk",
                    "GITHUB_TOKEN": "ghp_mock_secret",
                    "CLOUDDIVE_API_TOKEN": "tok-api-0123456789abcdef",
                    "CLOUDDIVE_GITHUB_API_ENDPOINT": gh_base,
                    "CLOUDDIVE_GITHUB_PORT_URL_TEMPLATE": gw_base,
                }
            )

            # 1. `up` creates basicLinux32gb Codespace, polls Starting -> Available, checks gateway /health
            up1 = self.cli.op_up(cfg, branch="main", wait=15, location="SoutheastAsia")
            self.assertTrue(up1["ok"])
            self.assertEqual(up1["backend"], "github")
            self.assertTrue(up1["startedNew"])
            self.assertEqual(up1["codespaceName"], "alice-dev-my-desk-abc123")
            self.assertEqual(up1["machine"], "basicLinux32gb")
            self.assertEqual(up1["location"], "SoutheastAsia")
            self.assertEqual(up1["baseUrl"], gw_base)
            self.assertIn("/viewer/index.html?ticket=t-gh-1", up1["viewerUrl"])
            self.assertEqual(gh_state["create_payloads"][0]["machine"], "basicLinux32gb")
            self.assertEqual(gh_state["create_payloads"][0]["location"], "SoutheastAsia")

            # 2. Second `up` reuses existing Available Codespace
            up2 = self.cli.op_up(cfg, wait=15)
            self.assertFalse(up2["startedNew"])
            self.assertEqual(len(gh_state["create_payloads"]), 1)

            # 3. `status` aggregates Codespaces + gateway /status
            st = self.cli.op_status(cfg)
            self.assertEqual(st["backend"], "github")
            self.assertEqual(st["runningCount"], 1)
            self.assertEqual(st["workspaces"][0]["codespaceName"], "alice-dev-my-desk-abc123")
            self.assertEqual(st["workspaces"][0]["gatewayStatus"]["backend"], "github")

            # 4. Shared commands (`exec`) work transparently across GitHub backend
            ex = self.cli.op_exec(cfg, command="echo hi")
            self.assertEqual(ex["exitCode"], 0)
            self.assertEqual(ex["stdout"], "hello-from-codespace\n")

            # 5. `archives` lists GitHub Release snapshots sorted newest-first
            ar = self.cli.op_archives(cfg)
            self.assertEqual(ar["backend"], "github")
            self.assertEqual([a["name"] for a in ar["archives"]], [
                "state-20261215T100000Z.tar.zst.enc",
                "state-20261214T100000Z.tar.zst.enc",
            ])

            # 6. `down` aborts DELETE when /save fails (data-loss protection)
            gw_state["fail_save"] = True
            with self.assertRaises(self.cli.CloudDiveError):
                self.cli.op_down(cfg)
            self.assertEqual(gh_state["delete_calls"], [])
            gw_state["fail_save"] = False

            # 7. `down --keep-record` calls POST .../stop (does not DELETE)
            down_keep = self.cli.op_down(cfg, keep_record=True)
            self.assertTrue(down_keep["ok"])
            self.assertEqual(down_keep["stopped"], ["alice-dev-my-desk-abc123"])
            self.assertEqual(down_keep["deleted"], [])
            self.assertEqual(gh_state["stop_calls"], ["alice-dev-my-desk-abc123"])
            self.assertEqual(gh_state["delete_calls"], [])
            self.assertIs(gw_state["save_calls"][-1]["willShutdown"], True)

            # 8. `up` resumes the Shutdown Codespace, then normal `down` saves & directly DELETEs it
            up3 = self.cli.op_up(cfg, wait=15)
            self.assertTrue(up3["ok"])
            down_del = self.cli.op_down(cfg)
            self.assertTrue(down_del["ok"])
            self.assertEqual(down_del["backend"], "github")
            self.assertEqual(down_del["deleted"], ["alice-dev-my-desk-abc123"])
            self.assertEqual(down_del["remainingRunning"], 0)
            self.assertEqual(gh_state["delete_calls"], ["alice-dev-my-desk-abc123"])
        finally:
            gw_srv.shutdown()
            gw_srv.server_close()
            gh_srv.shutdown()
            gh_srv.server_close()

    def test_state_py_github_releases_encrypted_roundtrip_and_pruning(self):
        # Storage server simulates objects.githubusercontent.com; MUST NOT receive Authorization header!
        blob_store: dict[str, bytes] = {}
        storage_auth_seen: list[str] = []

        class BlobStorageHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                if self.headers.get("Authorization"):
                    storage_auth_seen.append(self.headers["Authorization"])
                key = self.path.lstrip("/")
                data = blob_store.get(key)
                if data is None:
                    self.send_response(404)
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        blob_srv, blob_base = start_mock_server(BlobStorageHandler)

        rel_state = {
            "release": None,
            "next_asset_id": 200,
            "deleted_ids": [],
        }

        class MockGitHubReleasesHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def _send(self, code, obj):
                raw = json.dumps(obj).encode("utf-8") if obj is not None else b""
                self.send_response(code)
                if raw:
                    self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                if raw:
                    self.wfile.write(raw)

            def _check_auth(self):
                if self.headers.get("Authorization") != "Bearer ghp_state_token":
                    self._send(401, {"message": "Bad credentials"})
                    return False
                return True

            def do_GET(self):
                if not self._check_auth():
                    return
                if self.path == "/repos/alice-dev/my-desk/releases/tags/state-store":
                    if not rel_state["release"]:
                        self._send(404, {"message": "Not Found"})
                    else:
                        self._send(200, rel_state["release"])
                    return
                if self.path == "/repos/alice-dev/my-desk/releases/777":
                    self._send(200, rel_state["release"])
                    return
                if self.path.startswith("/repos/alice-dev/my-desk/releases/assets/"):
                    aid = int(self.path.rsplit("/", 1)[1])
                    asset = next((a for a in rel_state["release"]["assets"] if a["id"] == aid), None)
                    if not asset:
                        self._send(404, {"message": "Not Found"})
                        return
                    # Redirect to external blob host to verify Bearer token is stripped across redirects
                    self.send_response(302)
                    self.send_header("Location", f"{blob_base}/{asset['name']}")
                    self.end_headers()
                    return
                self._send(404, {"message": f"Unhandled GET {self.path}"})

            def do_POST(self):
                if not self._check_auth():
                    return
                parsed = urllib.parse.urlparse(self.path)
                length = int(self.headers.get("Content-Length", "0"))
                raw_body = self.rfile.read(length) if length else b""
                if parsed.path == "/repos/alice-dev/my-desk/releases":
                    body = json.loads(raw_body.decode("utf-8") or "{}")
                    host_base = f"http://127.0.0.1:{self.server.server_port}"
                    rel_state["release"] = {
                        "id": 777,
                        "tag_name": body["tag_name"],
                        "upload_url": f"{host_base}/uploads/repos/alice-dev/my-desk/releases/777/assets{{?name,label}}",
                        "assets": [
                            # Pre-seed 2 older archives so saving 1 new snapshot triggers KEEP_SNAPSHOTS=2 pruning!
                            {"id": 101, "name": "state-20260101T000001Z.tar.zst.enc", "size": 10},
                            {"id": 102, "name": "state-20260102T000001Z.tar.zst.enc", "size": 10},
                        ],
                    }
                    self._send(201, rel_state["release"])
                    return
                if parsed.path == "/uploads/repos/alice-dev/my-desk/releases/777/assets":
                    qs = urllib.parse.parse_qs(parsed.query)
                    asset_name = qs["name"][0]
                    blob_store[asset_name] = raw_body
                    aid = rel_state["next_asset_id"]
                    rel_state["next_asset_id"] += 1
                    host_base = f"http://127.0.0.1:{self.server.server_port}"
                    asset_obj = {
                        "id": aid,
                        "name": asset_name,
                        "size": len(raw_body),
                        "url": f"{host_base}/repos/alice-dev/my-desk/releases/assets/{aid}",
                    }
                    rel_state["release"]["assets"].append(asset_obj)
                    self._send(201, asset_obj)
                    return
                self._send(404, {"message": f"Unhandled POST {self.path}"})

            def do_DELETE(self):
                if not self._check_auth():
                    return
                if self.path.startswith("/repos/alice-dev/my-desk/releases/assets/"):
                    aid = int(self.path.rsplit("/", 1)[1])
                    rel_state["deleted_ids"].append(aid)
                    rel_state["release"]["assets"] = [a for a in rel_state["release"]["assets"] if a["id"] != aid]
                    self._send(204, None)
                    return
                self._send(404, {"message": f"Unhandled DELETE {self.path}"})

        gh_srv, gh_base = start_mock_server(MockGitHubReleasesHandler)
        try:
            ws1 = Path(self.tmp.name) / "ws-save"
            st1 = Path(self.tmp.name) / "st-save"
            run1 = Path(self.tmp.name) / "run-save"
            (ws1 / ".clouddive" / "chrome" / "Default" / "Network").mkdir(parents=True)
            (ws1 / ".clouddive" / "chrome" / "Default" / "Local Storage" / "leveldb").mkdir(parents=True)
            (ws1 / ".clouddive" / "chrome" / "Default" / "Cache" / "Cache_Data").mkdir(parents=True)
            (ws1 / ".clouddive" / "chrome" / "Local State").write_text('{"os_crypt":{}}', encoding="utf-8")
            (ws1 / ".clouddive" / "chrome" / "Default" / "Network" / "Cookies").write_bytes(b"SQLITE-GH-COOKIES")
            (ws1 / ".clouddive" / "chrome" / "Default" / "Preferences").write_text('{"session":{"restore_on_startup":1}}', encoding="utf-8")
            (ws1 / ".clouddive" / "chrome" / "Default" / "Local Storage" / "leveldb" / "000001.ldb").write_bytes(b"LS-DATA")
            (ws1 / ".clouddive" / "chrome" / "Default" / "Cache" / "Cache_Data" / "junk.bin").write_bytes(b"X" * 65536)
            (ws1 / "notes.txt").write_text("github-codespaces-persisted-2026", encoding="utf-8")

            common_env = {
                **os.environ,
                "CODESPACES": "true",
                "CODESPACE_NAME": "alice-dev-my-desk-xyz",
                "GITHUB_REPOSITORY": "alice-dev/my-desk",
                "GITHUB_TOKEN": "ghp_state_token",
                "CLOUDDIVE_ARCHIVE_KEY": "gh-test-archive-key-0123456789abcdef",
                "CLOUDDIVE_GITHUB_API_ENDPOINT": gh_base,
                "CLOUDDIVE_GITHUB_UPLOAD_ENDPOINT": f"{gh_base}/uploads",
                "CLOUDDIVE_KEEP_SNAPSHOTS": "2",
            }
            save_proc = subprocess.run(
                [sys.executable, str(STATE_SCRIPT), "save", "--force", "--reason", "test-gh"],
                env={**common_env, "CLOUDDIVE_WORKSPACE": str(ws1), "CLOUDDIVE_STATE_DIR": str(st1), "CLOUDDIVE_RUN_DIR": str(run1)},
                capture_output=True,
                text=True,
                check=True,
            )
            save_out = json.loads(save_proc.stdout.strip().splitlines()[-1])
            self.assertTrue(save_out["ok"], save_out)
            self.assertEqual(save_out["backend"], "github")
            self.assertEqual(save_out["chromeAllowlist"]["strategy"], "allowlist-manifest-v1")
            # Oldest pre-seeded snapshot (id=101) must have been pruned so only 2 snapshots remain
            self.assertEqual(rel_state["deleted_ids"], [101])
            self.assertEqual(len(rel_state["release"]["assets"]), 2)
            # Uploaded bytes must start with CLDVGCM1 magic header
            uploaded_bytes = blob_store[save_out["archive"]]
            self.assertTrue(uploaded_bytes.startswith(b"CLDVGCM1"))

            # Restore into a brand-new clean workspace
            ws2 = Path(self.tmp.name) / "ws-restore"
            st2 = Path(self.tmp.name) / "st-restore"
            run2 = Path(self.tmp.name) / "run-restore"
            ws2.mkdir(parents=True)
            rest_proc = subprocess.run(
                [sys.executable, str(STATE_SCRIPT), "restore"],
                env={**common_env, "CLOUDDIVE_WORKSPACE": str(ws2), "CLOUDDIVE_STATE_DIR": str(st2), "CLOUDDIVE_RUN_DIR": str(run2)},
                capture_output=True,
                text=True,
                check=True,
            )
            rest_out = json.loads(rest_proc.stdout.strip().splitlines()[-1])
            self.assertTrue(rest_out["ok"], rest_out)
            self.assertEqual(rest_out["backend"], "github")
            self.assertTrue(rest_out["restored"])
            self.assertEqual(rest_out["archive"], save_out["archive"])
            # 302 redirect blob host MUST NEVER receive GitHub Authorization header!
            self.assertEqual(storage_auth_seen, [], f"Bearer token leaked across redirect: {storage_auth_seen}")
            # Verify allowlisted data restored & Cache skipped
            self.assertEqual((ws2 / "notes.txt").read_text("utf-8"), "github-codespaces-persisted-2026")
            self.assertEqual((ws2 / ".clouddive" / "chrome" / "Default" / "Network" / "Cookies").read_bytes(), b"SQLITE-GH-COOKIES")
            self.assertFalse((ws2 / ".clouddive" / "chrome" / "Default" / "Cache" / "Cache_Data" / "junk.bin").exists())
            meta = json.loads((ws2 / ".clouddive" / "state-meta.json").read_text("utf-8"))
            self.assertEqual(meta["backend"], "github")
            self.assertEqual(meta["sn"], "alice-dev-my-desk-xyz")
        finally:
            blob_srv.shutdown()
            blob_srv.server_close()
            gh_srv.shutdown()
            gh_srv.server_close()

    def test_devcontainer_templates_and_ghcr_workflow_valid(self):
        p = ROOT / ".devcontainer" / "devcontainer.json"
        self.assertTrue(p.is_file(), "Missing .devcontainer/devcontainer.json")
        self.assertFalse((ROOT / "template" / "github").exists(), "Duplicate github devcontainer template should not exist")
        data = json.loads(p.read_text("utf-8"))
        self.assertEqual(data["image"], "ghcr.io/yuwengueen/clouddive:latest")
        self.assertEqual(data["hostRequirements"]["cpus"], 2)
        self.assertIn(18866, data["forwardPorts"])
        self.assertEqual(data["portsAttributes"]["18866"]["visibility"], "public")
        self.assertEqual(data["containerEnv"]["CLOUDDIVE_BACKEND"], "github")
        self.assertEqual(data["postStartCommand"], "bash /opt/clouddive/runtime/boot.sh")

        wf = ROOT / ".github" / "workflows" / "build-image.yml"
        self.assertTrue(wf.is_file())
        wf_text = wf.read_text("utf-8")
        self.assertIn("ghcr.io", wf_text)
        self.assertIn("GITHUB_REPOSITORY_OWNER", wf_text)
        self.assertIn("GITHUB_REPOSITORY", wf_text)
        self.assertIn("REPO_NAME_LOWER", wf_text)
        self.assertIn("workflow_dispatch", wf_text)
        self.assertIn("packages: write", wf_text)
        # Must not hardcode any personal owner inside GHCR workflow
        self.assertNotIn("yuwengueen", wf_text.lower())

    def _make_fake_gh_cli(self, bin_dir: Path, log_file: Path, *, fail_secret: bool = False):
        bin_dir.mkdir(parents=True, exist_ok=True)
        gh_path = bin_dir / "gh"
        script = (
            f"#!{sys.executable}\n"
            "import json, os, sys\n"
            f"log_path = {str(log_file)!r}\n"
            "argv = sys.argv[1:]\n"
            "stdin_data = ''\n"
            "if len(argv) >= 2 and argv[0] == 'secret' and argv[1] == 'set':\n"
            "    stdin_data = sys.stdin.read()\n"
            "with open(log_path, 'a', encoding='utf-8') as f:\n"
            "    f.write(json.dumps({'argv': argv, 'stdin': stdin_data, 'has_token': bool(os.environ.get('GH_TOKEN'))}) + '\\n')\n"
            "if len(argv) >= 2 and argv[0] == 'auth' and argv[1] == 'token':\n"
            "    print('ghp_from_fake_gh_cli')\n"
            "    sys.exit(0)\n"
            "if len(argv) >= 2 and argv[0] == 'codespace' and argv[1] == 'ports':\n"
            "    sys.exit(0)\n"
            f"if {bool(fail_secret)!r} and len(argv) >= 2 and argv[0] == 'secret':\n"
            "    sys.stderr.write('simulated missing codespace secrets scope\\n')\n"
            "    sys.exit(1)\n"
            "sys.exit(0)\n"
        )
        gh_path.write_text(script, encoding="utf-8")
        os.chmod(gh_path, 0o755)
        return gh_path

    def test_github_profile_init_create_repo_personal_org_security_idempotency_and_gh_secrets(self):
        home_dir = Path(self.tmp.name) / "clouddive-home-gh-prov"
        fake_bin = Path(self.tmp.name) / "fake-gh-bin"
        gh_log = Path(self.tmp.name) / "gh-calls.jsonl"
        self._make_fake_gh_cli(fake_bin, gh_log)

        gh_state = {
            "repos": {
                "alicedev/clouddive-pub": {"full_name": "alicedev/clouddive-pub", "private": False, "visibility": "public", "default_branch": "main"},
                "alicedev/clouddive-nullpriv": {"full_name": "alicedev/clouddive-nullpriv", "visibility": "internal", "default_branch": "main"},
            },
            "files": {},
            "create_calls": [],
            "put_calls": [],
        }

        class MockGitHubProvisionHandler(http.server.BaseHTTPRequestHandler):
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
                if self.headers.get("Authorization") != "Bearer ghp_root_mock_secret":
                    self._send(401, {"message": "Bad credentials"})
                    return False
                return True

            def do_GET(self):
                if not self._check_auth():
                    return
                path_only = self.path.split("?", 1)[0]
                if path_only == "/user":
                    self._send(200, {"login": "AliceDev"})
                    return
                if path_only.startswith("/repos/") and "/contents/" in path_only:
                    rest = path_only[len("/repos/"):]
                    repo_part, file_path = rest.split("/contents/", 1)
                    key = f"{repo_part.lower()}:{file_path}"
                    if key in gh_state["files"]:
                        self._send(200, {"name": Path(file_path).name, "path": file_path, "type": "file"})
                        return
                    self._send(404, {"message": "Not Found"})
                    return
                if path_only.startswith("/repos/"):
                    slug = path_only[len("/repos/"):].lower()
                    if slug in gh_state["repos"]:
                        self._send(200, gh_state["repos"][slug])
                        return
                    self._send(404, {"message": "Not Found"})
                    return
                self._send(404, {"message": f"Unhandled GET {self.path}"})

            def do_POST(self):
                if not self._check_auth():
                    return
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8") or "{}") if length else {}
                if self.path == "/user/repos":
                    rname = body["name"]
                    slug = f"alicedev/{rname}".lower()
                    gh_state["create_calls"].append({"endpoint": "/user/repos", "body": body})
                    rec = {"full_name": f"AliceDev/{rname}", "private": bool(body.get("private")), "default_branch": "main"}
                    gh_state["repos"][slug] = rec
                    self._send(201, rec)
                    return
                if self.path.startswith("/orgs/") and self.path.endswith("/repos"):
                    org = self.path[len("/orgs/"):-len("/repos")]
                    rname = body["name"]
                    slug = f"{org}/{rname}".lower()
                    gh_state["create_calls"].append({"endpoint": self.path, "body": body})
                    rec = {"full_name": f"{org}/{rname}", "private": bool(body.get("private")), "default_branch": "main"}
                    gh_state["repos"][slug] = rec
                    self._send(201, rec)
                    return
                self._send(404, {"message": f"Unhandled POST {self.path}"})

            def do_PUT(self):
                if not self._check_auth():
                    return
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8") or "{}") if length else {}
                if self.path.startswith("/repos/") and "/contents/" in self.path:
                    rest = self.path[len("/repos/"):]
                    repo_part, file_path = rest.split("/contents/", 1)
                    key = f"{repo_part.lower()}:{file_path}"
                    decoded = base64.b64decode(body["content"]).decode("utf-8")
                    gh_state["files"][key] = decoded
                    gh_state["put_calls"].append({"repo": repo_part, "path": file_path, "branch": body.get("branch"), "content": decoded})
                    self._send(201, {"content": {"path": file_path}})
                    return
                self._send(404, {"message": f"Unhandled PUT {self.path}"})

        gh_srv, gh_base = start_mock_server(MockGitHubProvisionHandler)
        try:
            home_dir.mkdir(parents=True, exist_ok=True)
            root_api_tok = "r" * 64
            (home_dir / "config.env").write_text(
                f"CLOUDDIVE_BACKEND=github\nCLOUDDIVE_REPO=alicedev/main-desk\nCLOUDDIVE_GITHUB_API_ENDPOINT={gh_base}\n",
                encoding="utf-8",
            )
            (home_dir / "secrets.env").write_text(
                f"GITHUB_TOKEN=ghp_root_mock_secret\nCLOUDDIVE_API_TOKEN={root_api_tok}\n",
                encoding="utf-8",
            )
            os.chmod(home_dir / "secrets.env", 0o600)

            base_env = {
                **os.environ,
                "CLOUDDIVE_HOME": str(home_dir),
                "CLOUDDIVE_DISABLE_GIT_CREDENTIAL": "1",
                "PATH": f"{fake_bin}:{os.environ.get('PATH', '')}",
            }
            for k in ("CLOUDDIVE_CONFIG_DIR", "CLOUDDIVE_CONFIG_FILE", "CLOUDDIVE_SECRETS_FILE", "CLOUDDIVE_BOT_MODE", "CLOUDDIVE_PROFILE", "CLOUDDIVE_DISABLE_GH_CLI", "GITHUB_TOKEN", "GH_TOKEN"):
                base_env.pop(k, None)

            # 1. Personal account: auto-derive alicedev/clouddive-coder-1, POST /user/repos, PUT devcontainer, gh secret set via stdin
            p1 = subprocess.run(
                [
                    sys.executable, str(CLI_PATH), "profile", "init", "Coder_1",
                    "--create-repo",
                    "--image", "ghcr.io/alicedev/clouddive:custom",
                    "--json",
                ],
                env=base_env,
                capture_output=True,
                text=True,
                check=True,
            )
            o1 = json.loads(p1.stdout)
            self.assertTrue(o1["ok"])
            self.assertEqual(o1["backend"], "github")
            self.assertEqual(o1["repo"], "alicedev/clouddive-coder-1")
            self.assertTrue(o1["repoCreated"])
            self.assertTrue(o1["bootstrapFileWritten"])
            self.assertTrue(o1["secretsSynced"])
            self.assertFalse(o1["needsSecretsPaste"])
            self.assertEqual(gh_state["create_calls"][0]["endpoint"], "/user/repos")
            self.assertIs(gh_state["create_calls"][0]["body"]["private"], True)
            self.assertIs(gh_state["create_calls"][0]["body"]["auto_init"], True)
            dc_obj = json.loads(gh_state["files"]["alicedev/clouddive-coder-1:.devcontainer/devcontainer.json"])
            self.assertEqual(dc_obj["image"], "ghcr.io/alicedev/clouddive:custom")
            self.assertEqual(dc_obj["containerEnv"]["CLOUDDIVE_BACKEND"], "github")

            # Verify gh secret set received secrets strictly via stdin, NEVER via argv
            gh_calls = [json.loads(line) for line in gh_log.read_text("utf-8").splitlines() if line.strip()]
            secret_calls = [c for c in gh_calls if c["argv"][:2] == ["secret", "set"]]
            self.assertEqual(len(secret_calls), 2)
            self.assertEqual(secret_calls[0]["argv"], ["secret", "set", "CLOUDDIVE_API_TOKEN", "--app", "codespaces", "-R", "alicedev/clouddive-coder-1"])
            self.assertEqual(secret_calls[1]["argv"], ["secret", "set", "CLOUDDIVE_ARCHIVE_KEY", "--app", "codespaces", "-R", "alicedev/clouddive-coder-1"])
            coder_sec = self.cli.parse_env_file(home_dir / "profiles" / "Coder_1" / "secrets.env")
            self.assertEqual(secret_calls[0]["stdin"], coder_sec["CLOUDDIVE_API_TOKEN"])
            self.assertNotEqual(coder_sec["CLOUDDIVE_API_TOKEN"], root_api_tok)
            self.assertGreaterEqual(len(secret_calls[1]["stdin"]), 64)
            self.assertNotIn(secret_calls[0]["stdin"], " ".join(secret_calls[0]["argv"]))
            self.assertNotIn(secret_calls[1]["stdin"], " ".join(secret_calls[1]["argv"]))

            # 2. Organization account uses POST /orgs/<org>/repos; CLOUDDIVE_DISABLE_GH_CLI=1 gracefully sets secretsSynced=False
            p2 = subprocess.run(
                [
                    sys.executable, str(CLI_PATH), "profile", "init", "orgbot",
                    "--backend", "github",
                    "--repo", "my-cool-org/clouddive-orgbot",
                    "--create-repo",
                    "--json",
                ],
                env={**base_env, "CLOUDDIVE_DISABLE_GH_CLI": "1"},
                capture_output=True,
                text=True,
                check=True,
            )
            o2 = json.loads(p2.stdout)
            self.assertTrue(o2["ok"])
            self.assertTrue(o2["repoCreated"])
            self.assertTrue(o2["bootstrapFileWritten"])
            self.assertFalse(o2["secretsSynced"])
            self.assertTrue(o2["needsSecretsPaste"])
            self.assertIn("CLOUDDIVE_API_TOKEN=", o2["secretsSnippet"])
            self.assertEqual(gh_state["create_calls"][1]["endpoint"], "/orgs/my-cool-org/repos")
            self.assertIs(gh_state["create_calls"][1]["body"]["private"], True)

            # 3. HARD SECURITY RED LINE: explicit --repo refuses public / non-private repo without writing devcontainer, secrets, or local profile
            before_puts = len(gh_state["put_calls"])
            for bad_bot in ("pub", "nullpriv"):
                p_bad = subprocess.run(
                    [
                        sys.executable, str(CLI_PATH), "profile", "init", bad_bot,
                        "--repo", f"alicedev/clouddive-{bad_bot}", "--create-repo",
                    ],
                    env=base_env,
                    capture_output=True,
                    text=True,
                )
                self.assertNotEqual(p_bad.returncode, 0, f"{bad_bot} must be rejected")
                self.assertIn("SECURITY REFUSAL", p_bad.stderr)
                self.assertIn("--create-repo", p_bad.stderr)
                self.assertFalse((home_dir / "profiles" / bad_bot).exists())
            self.assertEqual(len(gh_state["put_calls"]), before_puts)

            # 3b. Auto-derived name colliding with existing public repo skips to -2 without writing to the public repo
            p_pub_avoid = subprocess.run(
                [sys.executable, str(CLI_PATH), "profile", "init", "pub", "--create-repo", "--json"],
                env=base_env,
                capture_output=True,
                text=True,
                check=True,
            )
            o_pub_avoid = json.loads(p_pub_avoid.stdout)
            self.assertEqual(o_pub_avoid["requestedRepo"], "alicedev/clouddive-pub")
            self.assertEqual(o_pub_avoid["repo"], "alicedev/clouddive-pub-2")
            self.assertTrue(o_pub_avoid["renamedDueToCollision"])
            self.assertNotIn("alicedev/clouddive-pub:.devcontainer/devcontainer.json", gh_state["files"])

            # 4. Idempotency: existing private repo + existing .devcontainer/devcontainer.json not overwritten
            before_creates = len(gh_state["create_calls"])
            before_puts = len(gh_state["put_calls"])
            p_idem = subprocess.run(
                [sys.executable, str(CLI_PATH), "profile", "init", "Coder_1", "--create-repo", "--json"],
                env=base_env,
                capture_output=True,
                text=True,
                check=True,
            )
            o_idem = json.loads(p_idem.stdout)
            self.assertTrue(o_idem["ok"])
            self.assertFalse(o_idem["repoCreated"])
            self.assertFalse(o_idem["bootstrapFileWritten"])
            self.assertEqual(len(gh_state["create_calls"]), before_creates)
            self.assertEqual(len(gh_state["put_calls"]), before_puts)

            # 5. If gh CLI fails due to insufficient scope, gracefully return secretsSynced=False without crashing
            fail_bin = Path(self.tmp.name) / "fake-gh-fail-bin"
            fail_log = Path(self.tmp.name) / "gh-fail.jsonl"
            self._make_fake_gh_cli(fail_bin, fail_log, fail_secret=True)
            p_fail_gh = subprocess.run(
                [sys.executable, str(CLI_PATH), "profile", "init", "noscope", "--create-repo", "--json"],
                env={**base_env, "PATH": f"{fail_bin}:{os.environ.get('PATH', '')}"},
                capture_output=True,
                text=True,
                check=True,
            )
            o_fail_gh = json.loads(p_fail_gh.stdout)
            self.assertTrue(o_fail_gh["ok"])
            self.assertTrue(o_fail_gh["repoCreated"])
            self.assertTrue(o_fail_gh["bootstrapFileWritten"])
            self.assertFalse(o_fail_gh["secretsSynced"])
            self.assertTrue(o_fail_gh["needsSecretsPaste"])
            self.assertIn("simulated missing codespace secrets scope", o_fail_gh.get("secretsSyncNote", ""))
        finally:
            gh_srv.shutdown()
            gh_srv.server_close()

    def test_github_auto_create_up_end_to_end_and_fallback(self):
        home_dir = Path(self.tmp.name) / "clouddive-home-gh-auto"
        fake_bin = Path(self.tmp.name) / "fake-gh-bin-auto"
        gh_log = Path(self.tmp.name) / "gh-auto-calls.jsonl"
        self._make_fake_gh_cli(fake_bin, gh_log)

        class MockGatewayHandler(http.server.BaseHTTPRequestHandler):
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
                if self.path == "/health":
                    self._send(200, {"ok": True, "ready": True, "chrome": True, "viewer": True})
                    return
                if self.path == "/status":
                    self._send(200, {"ok": True, "backend": "github", "ready": True})
                    return
                self._send(404, {"error": "not found"})

            def do_POST(self):
                if self.path == "/viewer-ticket":
                    self._send(200, {"ok": True, "ticket": "t-auto", "viewerPath": "/viewer/index.html?ticket=t-auto"})
                    return
                self._send(404, {"error": "not found"})

        gw_srv, gw_base = start_mock_server(MockGatewayHandler)
        gh_state = {"repos": {}, "files": {}, "codespaces": {}}

        class MockGitHubAutoUpHandler(http.server.BaseHTTPRequestHandler):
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
                if path_only == "/user":
                    self._send(200, {"login": "alicedev"})
                    return
                if path_only.startswith("/repos/") and path_only.endswith("/codespaces"):
                    slug = path_only[len("/repos/"):-len("/codespaces")].lower()
                    cs_list = gh_state["codespaces"].get(slug, [])
                    self._send(200, {"total_count": len(cs_list), "codespaces": cs_list})
                    return
                if path_only.startswith("/user/codespaces/"):
                    cname = path_only[len("/user/codespaces/"):]
                    for lst in gh_state["codespaces"].values():
                        for c in lst:
                            if c["name"] == cname:
                                c["state"] = "Available"
                                self._send(200, c)
                                return
                    self._send(404, {"message": "not found"})
                    return
                if path_only.startswith("/repos/") and "/contents/" in path_only:
                    rest = path_only[len("/repos/"):]
                    repo_part, file_path = rest.split("/contents/", 1)
                    key = f"{repo_part.lower()}:{file_path}"
                    if key in gh_state["files"]:
                        self._send(200, {"path": file_path})
                        return
                    self._send(404, {"message": "not found"})
                    return
                if path_only.startswith("/repos/"):
                    slug = path_only[len("/repos/"):].lower()
                    if slug in gh_state["repos"]:
                        self._send(200, gh_state["repos"][slug])
                        return
                    self._send(404, {"message": "not found"})
                    return
                self._send(404, {"message": f"Unhandled GET {self.path}"})

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8") or "{}") if length else {}
                if self.path == "/user/repos":
                    rname = body["name"]
                    slug = f"alicedev/{rname}".lower()
                    rec = {"full_name": slug, "private": True, "default_branch": "main"}
                    gh_state["repos"][slug] = rec
                    self._send(201, rec)
                    return
                if self.path.startswith("/repos/") and self.path.endswith("/codespaces"):
                    slug = self.path[len("/repos/"):-len("/codespaces")].lower()
                    cname = f"{slug.replace('/', '-')}-cs1"
                    cs = {
                        "name": cname,
                        "state": "Starting",
                        "location": body.get("location", "SoutheastAsia"),
                        "machine": {"name": body.get("machine", "basicLinux32gb")},
                        "git_status": {"ref": body.get("ref", "main")},
                        "web_url": f"https://{cname}.github.dev",
                    }
                    gh_state["codespaces"].setdefault(slug, []).append(cs)
                    self._send(201, cs)
                    return
                self._send(404, {"message": f"Unhandled POST {self.path}"})

            def do_PUT(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8") or "{}") if length else {}
                if self.path.startswith("/repos/") and "/contents/" in self.path:
                    rest = self.path[len("/repos/"):]
                    repo_part, file_path = rest.split("/contents/", 1)
                    gh_state["files"][f"{repo_part.lower()}:{file_path}"] = base64.b64decode(body["content"]).decode("utf-8")
                    self._send(201, {"content": {"path": file_path}})
                    return
                self._send(404, {"message": f"Unhandled PUT {self.path}"})

        gh_srv, gh_base = start_mock_server(MockGitHubAutoUpHandler)
        try:
            home_dir.mkdir(parents=True, exist_ok=True)
            (home_dir / "config.env").write_text(
                f"CLOUDDIVE_BACKEND=github\n"
                f"CLOUDDIVE_REPO=alicedev/main-desk\n"
                f"CLOUDDIVE_GITHUB_API_ENDPOINT={gh_base}\n"
                f"CLOUDDIVE_BOT_MODE=isolated\n"
                f"CLOUDDIVE_AUTO_CREATE_REPO=true\n",
                encoding="utf-8",
            )
            (home_dir / "secrets.env").write_text(
                "GITHUB_TOKEN=ghp_auto_secret\nCLOUDDIVE_API_TOKEN=root_tok_auto_0000\n",
                encoding="utf-8",
            )
            base_env = {
                **os.environ,
                "CLOUDDIVE_HOME": str(home_dir),
                "CLOUDDIVE_DISABLE_GIT_CREDENTIAL": "1",
                "CLOUDDIVE_GITHUB_PORT_URL_TEMPLATE": gw_base,
                "PATH": f"{fake_bin}:{os.environ.get('PATH', '')}",
            }
            for k in ("CLOUDDIVE_CONFIG_DIR", "CLOUDDIVE_CONFIG_FILE", "CLOUDDIVE_SECRETS_FILE", "CLOUDDIVE_BOT_MODE", "CLOUDDIVE_PROFILE", "CLOUDDIVE_DISABLE_GH_CLI", "GITHUB_TOKEN", "GH_TOKEN"):
                base_env.pop(k, None)

            # 1. CLI `up --profile autobot` creates private repo, syncs secrets via gh, and seamlessly boots Codespace!
            p_up = subprocess.run(
                [sys.executable, str(CLI_PATH), "up", "--profile", "autobot", "--wait", "15", "--json"],
                env=base_env,
                capture_output=True,
                text=True,
                check=True,
            )
            o_up = json.loads(p_up.stdout)
            self.assertTrue(o_up["ok"])
            self.assertTrue(o_up["autoProvisioned"])
            self.assertTrue(o_up["provisionResult"]["repoCreated"])
            self.assertTrue(o_up["provisionResult"]["bootstrapFileWritten"])
            self.assertTrue(o_up["provisionResult"]["secretsSynced"])
            self.assertEqual(o_up["backend"], "github")
            self.assertEqual(o_up["botMode"], "isolated")
            self.assertEqual(o_up["profile"], "autobot")
            self.assertEqual(o_up["repo"], "alicedev/clouddive-autobot")
            self.assertIn("/viewer/index.html?ticket=t-auto", o_up["viewerUrl"])

            # 2. MCP `clouddive_up` for uninitialized `mcpghbot` also completes end-to-end automatically!
            mcp_reqs = "\n".join(
                json.dumps(r)
                for r in (
                    {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2024-11-05"}},
                    {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "clouddive_up", "arguments": {"wait": 15}}},
                )
            ) + "\n"
            p_mcp = subprocess.run(
                [sys.executable, str(CLI_PATH), "mcp", "--profile", "mcpghbot"],
                input=mcp_reqs,
                env=base_env,
                capture_output=True,
                text=True,
                timeout=20,
                check=True,
            )
            mcp_r2 = json.loads(p_mcp.stdout.splitlines()[1])
            self.assertFalse(mcp_r2["result"]["isError"])
            mcp_data = json.loads(mcp_r2["result"]["content"][0]["text"])
            self.assertTrue(mcp_data["ok"])
            self.assertTrue(mcp_data["autoProvisioned"])
            self.assertEqual(mcp_data["repo"], "alicedev/clouddive-mcpghbot")

            # 3. When gh CLI is disabled (secretsSynced=False), `up` provisions repo/devcontainer then stops with clear manual guidance
            p_manual = subprocess.run(
                [sys.executable, str(CLI_PATH), "up", "--profile", "manualbot", "--wait", "15", "--json"],
                env={**base_env, "CLOUDDIVE_DISABLE_GH_CLI": "1"},
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(p_manual.returncode, 0)
            o_manual = json.loads(p_manual.stdout)
            self.assertFalse(o_manual["ok"])
            self.assertTrue(o_manual["autoProvisioned"])
            self.assertTrue(o_manual["needsSecretsPaste"])
            self.assertFalse(o_manual["secretsSynced"])
            self.assertEqual(o_manual["repo"], "alicedev/clouddive-manualbot")
            self.assertIn("alicedev/clouddive-manualbot/settings/secrets/codespaces", o_manual["secretsSettingsUrl"])
            # Must NOT have created a Codespace before secrets are configured
            self.assertNotIn("alicedev/clouddive-manualbot", gh_state["codespaces"])
        finally:
            gw_srv.shutdown()
            gw_srv.server_close()
            gh_srv.shutdown()
            gh_srv.server_close()

    def test_missing_github_token_interactive_init_and_doctor_scopes(self):
        gh_state = {
            "scopes_by_token": {
                "gho_full_scope_secret_111": "repo, codespace, read:org",
                "gho_no_codespace_secret_222": "repo, read:org",
                "ghp_pasted_full_secret_333": "codespace, repo",
            }
        }

        class MockGitHubUserScopeHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                if self.path == "/user":
                    auth = self.headers.get("Authorization", "")
                    tok = auth[7:].strip() if auth.startswith("Bearer ") else ""
                    if tok in gh_state["scopes_by_token"]:
                        raw = json.dumps({"login": "alicedev"}).encode("utf-8")
                        self.send_response(200)
                        self.send_header("Content-Type", "application/json")
                        self.send_header("X-OAuth-Scopes", gh_state["scopes_by_token"][tok])
                        self.send_header("Content-Length", str(len(raw)))
                        self.end_headers()
                        self.wfile.write(raw)
                        return
                    raw = json.dumps({"message": "Bad credentials"}).encode("utf-8")
                    self.send_response(401)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return
                if self.path.endswith("/codespaces"):
                    raw = json.dumps({"message": "Resource not accessible by personal access token"}).encode("utf-8")
                    self.send_response(403)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return
                self.send_response(404)
                self.end_headers()

        def clean_env(home_dir, **extra):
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

        gh_srv, gh_base = start_mock_server(MockGitHubUserScopeHandler)
        try:
            # 1. Missing GITHUB_TOKEN on status/up -> includes gh login/refresh + pre-scoped PAT URL
            home_missing = Path(self.tmp.name) / "gh-home-missing"
            home_missing.mkdir(parents=True, exist_ok=True)
            (home_missing / "config.env").write_text(
                f"CLOUDDIVE_BACKEND=github\nCLOUDDIVE_REPO=alicedev/my-gh-desk\nCLOUDDIVE_GITHUB_API_ENDPOINT={gh_base}\n",
                encoding="utf-8",
            )
            (home_missing / "secrets.env").write_text("CLOUDDIVE_API_TOKEN=api_gh_only_000\n", encoding="utf-8")
            os.chmod(home_missing / "secrets.env", 0o600)

            p_miss = subprocess.run(
                [sys.executable, str(CLI_PATH), "status"],
                env=clean_env(home_missing),
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(p_miss.returncode, 0)
            self.assertIn("gh auth login -s codespace,repo", p_miss.stderr)
            self.assertIn("gh auth refresh -s codespace", p_miss.stderr)
            self.assertIn("https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive", p_miss.stderr)

            # 1b. GitHub 403 missing codespace scope on API call also includes both gh & pre-scoped PAT URL
            p_403 = subprocess.run(
                [sys.executable, str(CLI_PATH), "status"],
                env=clean_env(home_missing, GITHUB_TOKEN="gho_no_codespace_secret_222"),
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(p_403.returncode, 0)
            self.assertIn("gh auth refresh -s codespace", p_403.stderr)
            self.assertIn("gh auth login -s codespace,repo", p_403.stderr)
            self.assertIn("https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive", p_403.stderr)

            # 2. Interactive init choosing `2` (GitHub) without gh CLI -> prints both auth paths, verifies pasted PAT, zero leak
            home_init2 = Path(self.tmp.name) / "gh-home-init-2"
            env_init2 = clean_env(home_init2, CLOUDDIVE_GITHUB_API_ENDPOINT=gh_base)
            p_init2 = subprocess.run(
                [sys.executable, str(CLI_PATH), "init"],
                input="2\nalicedev/my-gh-desk\nghp_pasted_full_secret_333\n\n\n",
                env=env_init2,
                capture_output=True,
                text=True,
                check=True,
            )
            combined2 = p_init2.stdout + p_init2.stderr
            self.assertIn("Select backend [1=cnb (China free, default) / 2=github (Codespaces free 60h/mo) / 3=docker (Self-hosted)] [cnb]:", combined2)
            self.assertIn("gh auth login -s codespace,repo", combined2)
            self.assertIn("https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive", combined2)
            self.assertIn("alicedev", combined2)
            self.assertIn("clouddive profile mode isolated --auto-create", combined2)
            self.assertNotIn("ghp_pasted_full_secret_333", combined2)

            loaded2 = self.cli.load_config(env=env_init2)
            self.assertEqual(loaded2["CLOUDDIVE_BACKEND"], "github")
            self.assertEqual(loaded2["CLOUDDIVE_REPO"], "alicedev/my-gh-desk")
            self.assertEqual(loaded2["GITHUB_TOKEN"], "ghp_pasted_full_secret_333")
            self.assertGreaterEqual(len(loaded2["CLOUDDIVE_API_TOKEN"]), 64)
            self.assertEqual(stat.S_IMODE((home_init2 / "secrets.env").stat().st_mode), 0o600)

            # 3. Interactive init choosing `github` with fake `gh` CLI missing `codespace` scope -> auto-reuses & warns `gh auth refresh -s codespace`
            fake_bin = Path(self.tmp.name) / "fake-gh-bin"
            fake_bin.mkdir(parents=True, exist_ok=True)
            fake_gh = fake_bin / "gh"
            fake_gh.write_text(
                "#!/bin/sh\n"
                "if [ \"$1\" = \"auth\" ] && [ \"$2\" = \"token\" ]; then\n"
                "  echo \"gho_no_codespace_secret_222\"\n"
                "  exit 0\n"
                "fi\n"
                "exit 1\n",
                encoding="utf-8",
            )
            os.chmod(fake_gh, 0o755)

            home_init_gh = Path(self.tmp.name) / "gh-home-init-cli"
            env_init_gh = clean_env(
                home_init_gh,
                CLOUDDIVE_GITHUB_API_ENDPOINT=gh_base,
                PATH=f"{fake_bin}:{os.environ.get('PATH', '')}",
            )
            env_init_gh.pop("CLOUDDIVE_DISABLE_GH_CLI", None)
            p_init_gh = subprocess.run(
                [sys.executable, str(CLI_PATH), "init"],
                input="github\nalicedev/gh-cli-desk\n\n\n\n",
                env=env_init_gh,
                capture_output=True,
                text=True,
                check=True,
            )
            combined_gh = p_init_gh.stdout + p_init_gh.stderr
            self.assertIn("Auto-detected GitHub token", combined_gh)
            self.assertIn("missing required scope(s): codespace", combined_gh)
            self.assertIn("gh auth refresh -s codespace", combined_gh)
            self.assertNotIn("gho_no_codespace_secret_222", combined_gh)

            # 4. `clouddive doctor --json` for GitHub token WITH `codespace` + `repo` scopes -> ok=True, zero leak
            home_doc = Path(self.tmp.name) / "gh-home-doctor"
            home_doc.mkdir(parents=True, exist_ok=True)
            api_secret = "api_gh_doctor_secret_444444"
            (home_doc / "config.env").write_text(
                f"CLOUDDIVE_BACKEND=github\nCLOUDDIVE_REPO=alicedev/doc-gh-desk\nCLOUDDIVE_GITHUB_API_ENDPOINT={gh_base}\n",
                encoding="utf-8",
            )
            (home_doc / "secrets.env").write_text(
                f"GITHUB_TOKEN=gho_full_scope_secret_111\nCLOUDDIVE_API_TOKEN={api_secret}\n",
                encoding="utf-8",
            )
            os.chmod(home_doc / "secrets.env", 0o600)
            env_doc = clean_env(home_doc)

            p_doc_ok = subprocess.run(
                [sys.executable, str(CLI_PATH), "doctor", "--json"],
                env=env_doc,
                capture_output=True,
                text=True,
                check=True,
            )
            d_ok = json.loads(p_doc_ok.stdout)
            self.assertTrue(d_ok["ok"])
            self.assertEqual(d_ok["backend"], "github")
            tok_ok = next(c for c in d_ok["checks"] if c["id"] == "platform_token")
            self.assertEqual(tok_ok["status"], "pass")
            self.assertTrue(tok_ok["verified"])
            self.assertTrue(tok_ok["hasCodespaceScope"])
            self.assertTrue(tok_ok["hasRepoScope"])
            self.assertEqual(tok_ok["missingScopes"], [])
            self.assertEqual(tok_ok["user"], "alicedev")
            self.assertNotIn("gho_full_scope_secret_111", p_doc_ok.stdout + p_doc_ok.stderr)
            self.assertNotIn(api_secret, p_doc_ok.stdout + p_doc_ok.stderr)

            # 5. `clouddive doctor --json` for GitHub token MISSING `codespace` scope -> ok=False, exact fix, zero leak
            (home_doc / "secrets.env").write_text(
                f"GITHUB_TOKEN=gho_no_codespace_secret_222\nCLOUDDIVE_API_TOKEN={api_secret}\n",
                encoding="utf-8",
            )
            os.chmod(home_doc / "secrets.env", 0o600)

            p_doc_noscope = subprocess.run(
                [sys.executable, str(CLI_PATH), "doctor", "--json"],
                env=env_doc,
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(p_doc_noscope.returncode, 0)
            d_ns = json.loads(p_doc_noscope.stdout)
            self.assertFalse(d_ns["ok"])
            tok_ns = next(c for c in d_ns["checks"] if c["id"] == "platform_token")
            self.assertEqual(tok_ns["status"], "fail")
            self.assertTrue(tok_ns["authenticated"])
            self.assertFalse(tok_ns["hasCodespaceScope"])
            self.assertTrue(tok_ns["hasRepoScope"])
            self.assertEqual(tok_ns["missingScopes"], ["codespace"])
            self.assertIn("gh auth refresh -s codespace", tok_ns["fix"])
            self.assertIn("https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive", tok_ns["fix"])
            self.assertNotIn("gho_no_codespace_secret_222", p_doc_noscope.stdout + p_doc_noscope.stderr)
            self.assertNotIn(api_secret, p_doc_noscope.stdout + p_doc_noscope.stderr)
        finally:
            gh_srv.shutdown()
            gh_srv.server_close()

    def test_github_init_create_repo_collision_race_and_fork_origin_devcontainer(self):
        fork_repo = Path(self.tmp.name) / "gh-fork-checkout"
        fork_cli = fork_repo / "cli" / "clouddive"
        fork_cli.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(CLI_PATH, fork_cli)
        subprocess.run(["git", "init", str(fork_repo)], check=True, capture_output=True)
        subprocess.run(
            ["git", "-C", str(fork_repo), "remote", "add", "origin", "git@github.com:AliceDev/CloudDive.git"],
            check=True,
            capture_output=True,
        )

        gh_state = {
            "repos": {
                "alicedev/clouddive-ops-bot": {
                    "full_name": "AliceDev/clouddive-ops-bot",
                    "private": False,
                    "visibility": "public",
                    "default_branch": "main",
                },
            },
            "files": {},
            "create_calls": [],
        }

        class MockGhInitHandler(http.server.BaseHTTPRequestHandler):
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
                if self.headers.get("Authorization") != "Bearer ghp_init_fork_secret":
                    self._send(401, {"message": "Bad credentials"})
                    return
                path_only = self.path.split("?", 1)[0]
                if path_only == "/user":
                    self._send(200, {"login": "AliceDev"})
                    return
                if path_only.startswith("/repos/") and "/contents/" in path_only:
                    repo_part, fpath = path_only[len("/repos/"):].split("/contents/", 1)
                    if f"{repo_part.lower()}:{fpath}" in gh_state["files"]:
                        self._send(200, {"name": Path(fpath).name, "type": "file"})
                    else:
                        self._send(404, {"message": "Not Found"})
                    return
                if path_only.startswith("/repos/"):
                    slug = path_only[len("/repos/"):].lower()
                    if slug in gh_state["repos"]:
                        self._send(200, gh_state["repos"][slug])
                    else:
                        self._send(404, {"message": "Not Found"})
                    return
                self._send(404, {"message": f"Unhandled {self.path}"})

            def do_POST(self):
                if self.headers.get("Authorization") != "Bearer ghp_init_fork_secret":
                    self._send(401, {"message": "Bad credentials"})
                    return
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8") or "{}") if length else {}
                if self.path == "/user/repos":
                    rname = body["name"]
                    slug = f"alicedev/{rname}".lower()
                    gh_state["create_calls"].append(rname)
                    if slug == "alicedev/clouddive-ops-bot-2":
                        self._send(422, {"message": "Repository creation failed", "errors": [{"message": "name already exists"}]})
                        return
                    rec = {"full_name": f"AliceDev/{rname}", "private": True, "default_branch": "main"}
                    gh_state["repos"][slug] = rec
                    self._send(201, rec)
                    return
                self._send(404, {"message": f"Unhandled {self.path}"})

            def do_PUT(self):
                if self.headers.get("Authorization") != "Bearer ghp_init_fork_secret":
                    self._send(401, {"message": "Bad credentials"})
                    return
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8") or "{}") if length else {}
                if self.path.startswith("/repos/") and "/contents/" in self.path:
                    repo_part, fpath = self.path[len("/repos/"):].split("/contents/", 1)
                    gh_state["files"][f"{repo_part.lower()}:{fpath}"] = base64.b64decode(body["content"]).decode("utf-8")
                    self._send(201, {"content": {"path": fpath}})
                    return
                self._send(404, {"message": f"Unhandled {self.path}"})

        gh_srv, gh_base = start_mock_server(MockGhInitHandler)
        try:
            home_dir = Path(self.tmp.name) / "gh-home-init-fork"
            env = {
                k: v
                for k, v in os.environ.items()
                if not k.startswith("CLOUDDIVE_") and k not in ("CNB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN")
            }
            env["CLOUDDIVE_HOME"] = str(home_dir)
            env["CLOUDDIVE_GITHUB_API_ENDPOINT"] = gh_base
            env["CLOUDDIVE_DISABLE_GIT_CREDENTIAL"] = "1"
            env["CLOUDDIVE_DISABLE_GH_CLI"] = "1"

            # 1. init --create-repo derives owner from GET /user, skips public repo & 422 race -> -3, writes fork GHCR image
            p1 = subprocess.run(
                [
                    sys.executable, str(fork_cli), "init",
                    "--backend", "github",
                    "--name", "Ops Bot",
                    "--create-repo", "--auto-create",
                    "--github-token", "ghp_init_fork_secret",
                    "--generate-keys", "--json",
                ],
                env=env,
                capture_output=True,
                text=True,
                check=True,
            )
            o1 = json.loads(p1.stdout)
            self.assertEqual(o1["repo"], "AliceDev/clouddive-ops-bot-3")
            self.assertEqual(o1["requestedRepo"], "AliceDev/clouddive-ops-bot")
            self.assertTrue(o1["renamedDueToCollision"])
            self.assertTrue(o1["repoCreated"])
            self.assertTrue(o1["bootstrapFileWritten"])
            self.assertEqual(o1["botMode"], "isolated")
            self.assertTrue(o1["autoCreateRepo"])
            self.assertEqual(o1["image"], "ghcr.io/alicedev/clouddive:latest")
            self.assertTrue(o1["isForkImage"])
            self.assertIn("--image", o1["imageHint"])
            self.assertIn("Actions", o1["imageHint"])
            self.assertIn("Build & Publish CloudDive Image (GHCR)", o1["imageHint"])
            self.assertIn("nextStep", o1)
            dc = json.loads(gh_state["files"]["alicedev/clouddive-ops-bot-3:.devcontainer/devcontainer.json"])
            self.assertEqual(dc["image"], "ghcr.io/alicedev/clouddive:latest")
            self.assertNotIn("alicedev/clouddive-ops-bot:.devcontainer/devcontainer.json", gh_state["files"])
            self.assertNotIn("ghp_init_fork_secret", p1.stdout + p1.stderr)

            # 2. Re-running init --create-repo on the bound default workspace is idempotent
            calls_before = len(gh_state["create_calls"])
            o2 = json.loads(
                subprocess.run(
                    [sys.executable, str(fork_cli), "init", "--backend", "github", "--create-repo", "--json"],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout
            )
            self.assertEqual(o2["repo"], "AliceDev/clouddive-ops-bot-3")
            self.assertFalse(o2["repoCreated"])
            self.assertFalse(o2["renamedDueToCollision"])
            self.assertEqual(len(gh_state["create_calls"]), calls_before)

            # 3. doctor reports non-blocking fork image info check
            o_doc = json.loads(
                subprocess.run(
                    [sys.executable, str(fork_cli), "doctor", "--skip-network", "--json"],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout
            )
            self.assertTrue(o_doc["ok"])
            self.assertEqual(o_doc["image"]["image"], "ghcr.io/alicedev/clouddive:latest")
            self.assertTrue(o_doc["image"]["isForkDerived"])
            self.assertEqual(next(c for c in o_doc["checks"] if c["id"] == "image")["status"], "info")

            # 4. Explicit --repo on public repo triggers SECURITY REFUSAL
            home_pub = Path(self.tmp.name) / "gh-home-init-pub"
            env_pub = {**env, "CLOUDDIVE_HOME": str(home_pub)}
            p_pub = subprocess.run(
                [
                    sys.executable, str(fork_cli), "init",
                    "--backend", "github",
                    "--repo", "AliceDev/clouddive-ops-bot",
                    "--github-token", "ghp_init_fork_secret",
                    "--create-repo",
                ],
                env=env_pub,
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(p_pub.returncode, 0)
            self.assertIn("SECURITY REFUSAL", p_pub.stderr)
            self.assertIn("--create-repo", p_pub.stderr)
            self.assertFalse((home_pub / "config.env").exists())

            # 5. Missing GITHUB_TOKEN with init --backend github --create-repo gives actionable gh & PAT commands
            home_notok = Path(self.tmp.name) / "gh-home-init-notok"
            p_notok = subprocess.run(
                [sys.executable, str(fork_cli), "init", "--backend", "github", "--create-repo"],
                env={**env, "CLOUDDIVE_HOME": str(home_notok)},
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(p_notok.returncode, 0)
            self.assertIn("gh auth login -s codespace,repo", p_notok.stderr)
            self.assertIn("https://github.com/settings/tokens/new?scopes=repo,codespace&description=CloudDive", p_notok.stderr)
        finally:
            gh_srv.shutdown()
            gh_srv.server_close()

    def test_github_cpus_machine_matching_precedence_devcontainer_merge_and_restart_hint(self):
        # 1. merge_devcontainer_resolution preserves custom fields, skips no-ops, rejects invalid JSON
        raw_dc = json.dumps({
            "name": "Custom",
            "image": "ghcr.io/example/desk:latest",
            "customizations": {"vscode": {"extensions": ["ms-python.python"]}},
            "containerEnv": {"FOO": "bar"},
        }, indent=2) + "\n"
        same, ch0 = self.cli.merge_devcontainer_resolution(raw_dc, "default")
        self.assertFalse(ch0)
        self.assertEqual(same, raw_dc)
        upd, ch1 = self.cli.merge_devcontainer_resolution(raw_dc, "1920x1200")
        self.assertTrue(ch1)
        parsed = json.loads(upd)
        self.assertEqual(parsed["customizations"], {"vscode": {"extensions": ["ms-python.python"]}})
        self.assertEqual(parsed["containerEnv"], {"FOO": "bar", "CLOUDDIVE_RESOLUTION": "1920x1200"})
        same2, ch2 = self.cli.merge_devcontainer_resolution(upd, "1920x1200")
        self.assertFalse(ch2)
        self.assertEqual(same2, upd)
        with self.assertRaises(self.cli.CloudDiveError):
            self.cli.merge_devcontainer_resolution("{ // jsonc comment\n}", "1920x1200")
        dc_def = json.loads(self.cli.render_github_devcontainer_json(resolution="default"))
        self.assertEqual(dc_def["hostRequirements"]["cpus"], 2)
        self.assertNotIn("CLOUDDIVE_RESOLUTION", dc_def["containerEnv"])
        dc_hi = json.loads(self.cli.render_github_devcontainer_json(resolution="1920x1200"))
        self.assertEqual(dc_hi["hostRequirements"]["cpus"], 2)
        self.assertEqual(dc_hi["containerEnv"]["CLOUDDIVE_RESOLUTION"], "1920x1200")

        # 2. Static fallback mapping
        self.assertEqual(self.cli.resolve_github_machine_static(2)["machine"], "basicLinux32gb")
        self.assertEqual(self.cli.resolve_github_machine_static(4)["machine"], "standardLinux32gb")
        self.assertEqual(self.cli.resolve_github_machine_static(6)["machine"], "premiumLinux")
        self.assertEqual(self.cli.resolve_github_machine_static(16)["machine"], "largePremiumLinux")
        hi_static = self.cli.resolve_github_machine_static(32)
        self.assertEqual(hi_static["machine"], "largePremiumLinux")
        self.assertFalse(hi_static["exact"])

        # 3. Dynamic /codespaces/machines API + fallback + --machine priority + devcontainer update + no force restart
        class MockGw(http.server.BaseHTTPRequestHandler):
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
                if self.path == "/health":
                    self._send(200, {"ok": True, "ready": True, "chrome": True, "viewer": True, "runtime": True})
                elif self.path == "/status":
                    self._send(200, {"ok": True, "ready": True, "resolution": "1280x800"})
                else:
                    self._send(404, {})
            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                if length:
                    self.rfile.read(length)
                if self.path == "/viewer-ticket":
                    self._send(200, {"ok": True, "viewerPath": "/viewer/index.html?ticket=tg1"})
                else:
                    self._send(404, {})

        gw_srv, gw_base = start_mock_server(MockGw)
        state = {
            "machines_status": 200,
            "machines": [
                {"name": "basicLinux32gb", "cpus": 2, "memory_in_bytes": 8},
                {"name": "customEightCore", "cpus": 8, "memory_in_bytes": 32},
                {"name": "standardLinux32gb", "cpus": 4, "memory_in_bytes": 16},
            ],
            "codespaces": [],
            "create_payloads": [],
            "put_calls": [],
            "delete_calls": 0,
            "stop_calls": 0,
            "devcontainer_sha": "sha-dc-1",
            "devcontainer_text": raw_dc,
        }

        class MockGh(http.server.BaseHTTPRequestHandler):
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
                if p == "/repos/alice/desk/codespaces/machines":
                    if state["machines_status"] != 200:
                        self._send(state["machines_status"], {"message": "forbidden"})
                    else:
                        self._send(200, {"machines": state["machines"]})
                elif p == "/repos/alice/desk/codespaces":
                    self._send(200, {"codespaces": list(state["codespaces"])})
                elif p == "/repos/alice/desk/contents/.devcontainer/devcontainer.json":
                    self._send(200, {
                        "sha": state["devcontainer_sha"],
                        "content": base64.b64encode(state["devcontainer_text"].encode("utf-8")).decode("ascii"),
                    })
                else:
                    self._send(404, {"path": p})
            def do_PUT(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
                state["put_calls"].append(body)
                state["devcontainer_text"] = base64.b64decode(body["content"]).decode("utf-8")
                state["devcontainer_sha"] = f"sha-dc-{len(state['put_calls']) + 1}"
                self._send(200, {"content": {"sha": state["devcontainer_sha"]}})
            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
                if self.path == "/repos/alice/desk/codespaces":
                    state["create_payloads"].append(body)
                    cs = {
                        "name": f"cs-{len(state['create_payloads'])}",
                        "state": "Available",
                        "location": body.get("location", "SoutheastAsia"),
                        "machine": {"name": body.get("machine", "basicLinux32gb")},
                        "git_status": {"ref": "main"},
                        "web_url": "https://cs.github.dev",
                    }
                    state["codespaces"].append(cs)
                    self._send(201, cs)
                elif self.path.endswith("/stop"):
                    state["stop_calls"] += 1
                    self._send(200, {})
                else:
                    self._send(404, {})
            def do_DELETE(self):
                state["delete_calls"] += 1
                self._send(204, {})

        gh_srv, gh_base = start_mock_server(MockGh)
        try:
            env = {
                "CLOUDDIVE_CONFIG_DIR": str(self.cfg_dir),
                "CLOUDDIVE_DISABLE_GH_CLI": "1",
                "CLOUDDIVE_DISABLE_GIT_CREDENTIAL": "1",
                "CLOUDDIVE_GITHUB_API_ENDPOINT": gh_base,
                "CLOUDDIVE_GITHUB_PORT_URL_TEMPLATE": gw_base,
            }
            # Simulate legacy config.env with auto-written basicLinux32gb
            self.cfg_dir.mkdir(parents=True, exist_ok=True)
            (self.cfg_dir / "config.env").write_text(
                "CLOUDDIVE_BACKEND=github\nCLOUDDIVE_REPO=alice/desk\nCLOUDDIVE_GITHUB_MACHINE=basicLinux32gb\n",
                encoding="utf-8",
            )
            (self.cfg_dir / "secrets.env").write_text(
                "GITHUB_TOKEN=ghp_spec_mock\nCLOUDDIVE_API_TOKEN=api_gh_spec_1234567890\n",
                encoding="utf-8",
            )
            os.chmod(self.cfg_dir / "secrets.env", 0o600)
            cfg = self.cli.load_config(env=env)

            # Dynamic API picks closest >= 6 -> customEightCore (8c)
            pick6 = self.cli.resolve_github_machine_for_cpus(cfg, 6)
            self.assertEqual((pick6["machine"], pick6["source"], pick6["exact"]), ("customEightCore", "api", False))
            # API returns machines all < 64 -> raises CloudDiveError listing available
            with self.assertRaises(self.cli.CloudDiveError):
                self.cli.resolve_github_machine_for_cpus(cfg, 64)
            # API 403 -> static fallback
            state["machines_status"] = 403
            pick8_fb = self.cli.resolve_github_machine_for_cpus(cfg, 8)
            self.assertEqual((pick8_fb["machine"], pick8_fb["source"]), ("premiumLinux", "static"))
            state["machines_status"] = 200

            # CLI --cpus 8 beats legacy basicLinux32gb in config.env; creates customEightCore
            u1 = self.cli.op_up(cfg, wait=10, cpus=8)
            self.assertEqual(state["create_payloads"][0]["machine"], "customEightCore")
            self.assertEqual(u1["machine"], "customEightCore")
            self.assertFalse(u1["restartRequired"])
            self.assertEqual(len(state["put_calls"]), 0)

            # CLI --machine beats --cpus at same tier; running instance differs -> restartRequired=True, NO delete/stop
            u2 = self.cli.op_up(cfg, wait=10, cpus=8, machine="basicLinux32gb", resolution="1920x1200")
            self.assertFalse(u2["startedNew"])
            self.assertEqual(u2["machine"], "customEightCore")
            self.assertTrue(u2["configUpdated"])
            self.assertTrue(u2["restartRequired"])
            self.assertIn("basicLinux32gb", u2["restartHint"])
            self.assertEqual(len(state["put_calls"]), 1)
            self.assertEqual(state["put_calls"][0]["sha"], "sha-dc-1")
            self.assertEqual(state["delete_calls"], 0)
            self.assertEqual(state["stop_calls"], 0)

            # Same resolution again -> no extra PUT
            u3 = self.cli.op_up(cfg, wait=10, resolution="1920x1200")
            self.assertEqual(len(state["put_calls"]), 1)
            self.assertFalse(u3["configUpdated"])
            self.assertTrue(u3["restartRequired"])  # gateway status still reports 1280x800

            # Fresh init --backend github --cpus 4 omits legacy CLOUDDIVE_GITHUB_MACHINE=basicLinux32gb
            home_new = Path(self.tmp.name) / "gh-init-cpus4"
            p_init = subprocess.run(
                [
                    sys.executable, str(CLI_PATH), "init", "--backend", "github",
                    "--repo", "alice/desk2", "--github-token", "ghp_x",
                    "--cpus", "4", "--resolution", "auto", "--generate-keys", "--non-interactive", "--json",
                ],
                env={**env, "CLOUDDIVE_CONFIG_DIR": str(home_new)},
                capture_output=True, text=True, check=True,
            )
            o_init = json.loads(p_init.stdout)
            self.assertEqual(o_init["cpus"], 4)
            self.assertEqual(o_init["resolution"], "auto")
            self.assertNotIn("machine", o_init)
            cfg_txt = (home_new / "config.env").read_text("utf-8")
            self.assertIn("CLOUDDIVE_CPUS=4", cfg_txt)
            self.assertIn("CLOUDDIVE_RESOLUTION=auto", cfg_txt)
            self.assertNotIn("CLOUDDIVE_GITHUB_MACHINE=", cfg_txt)
        finally:
            gw_srv.shutdown()
            gw_srv.server_close()
            gh_srv.shutdown()
            gh_srv.server_close()

    def test_github_new_repo_gitignore_order_conflict_unknown_error_existing_skip_and_interrupted_resume(self):
        state = {
            "repos": {
                "alice/existing-priv": {"full_name": "alice/existing-priv", "private": True, "default_branch": "main"},
            },
            "files": {},
            "put_order": [],
            "put_payloads": [],
            "gi_get_override": None,
            "gi_put_override": None,
            "fail_dc_once": False,
        }

        class MockGhGiHandler(http.server.BaseHTTPRequestHandler):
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
                if p == "/user":
                    self._send(200, {"login": "alice"})
                    return
                if p.startswith("/repos/") and "/contents/" in p:
                    repo_part, fpath = p[len("/repos/"):].split("/contents/", 1)
                    key = f"{repo_part.lower()}:{fpath}"
                    if fpath == ".gitignore" and state["gi_get_override"] is not None:
                        code, payload = state["gi_get_override"](key)
                        if code is not None:
                            self._send(code, payload)
                            return
                    if key in state["files"]:
                        self._send(200, {"path": fpath, "sha": "sha-exist"})
                    else:
                        self._send(404, {"message": "Not Found"})
                    return
                if p.startswith("/repos/"):
                    slug = p[len("/repos/"):].lower()
                    if slug in state["repos"]:
                        self._send(200, state["repos"][slug])
                    else:
                        self._send(404, {"message": "Not Found"})
                    return
                self._send(404, {"message": p})
            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8") or "{}") if length else {}
                if self.path == "/user/repos":
                    slug = f"alice/{body['name']}".lower()
                    rec = {"full_name": f"alice/{body['name']}", "private": True, "default_branch": "main"}
                    state["repos"][slug] = rec
                    self._send(201, rec)
                    return
                self._send(404, {"message": self.path})
            def do_PUT(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8") or "{}") if length else {}
                if self.path.startswith("/repos/") and "/contents/" in self.path:
                    repo_part, fpath = self.path[len("/repos/"):].split("/contents/", 1)
                    key = f"{repo_part.lower()}:{fpath}"
                    state["put_order"].append(f"{repo_part.lower()}:{fpath}")
                    state["put_payloads"].append((key, body))
                    if fpath == ".gitignore" and state["gi_put_override"] is not None:
                        code, payload = state["gi_put_override"](key, body)
                        if code is not None:
                            self._send(code, payload)
                            return
                    if fpath == ".devcontainer/devcontainer.json" and state["fail_dc_once"]:
                        state["fail_dc_once"] = False
                        self._send(500, {"message": "transient devcontainer failure"})
                        return
                    state["files"][key] = base64.b64decode(body["content"]).decode("utf-8")
                    self._send(201, {"content": {"path": fpath}})
                    return
                self._send(404, {"message": self.path})

        srv, base = start_mock_server(MockGhGiHandler)
        try:
            # 1. Newly created repo: create-only (no sha) .gitignore BEFORE .devcontainer/devcontainer.json
            p_new = self.cli.provision_github_private_repo(
                api_endpoint=base,
                github_token="ghp_gi_test",
                repo_slug="alice/fresh-desk",
                branch="main",
                image="ghcr.io/alice/clouddive:latest",
            )
            self.assertTrue(p_new["repoCreated"])
            self.assertTrue(p_new["gitignoreWritten"])
            self.assertEqual(p_new["gitignoreStatus"], "created")
            self.assertTrue(p_new["bootstrapFileWritten"])
            self.assertEqual(
                state["put_order"],
                ["alice/fresh-desk:.gitignore", "alice/fresh-desk:.devcontainer/devcontainer.json"],
            )
            gi_body = state["put_payloads"][0][1]
            self.assertNotIn("sha", gi_body, ".gitignore PUT must be create-only without sha")
            self.assertIn("/.clouddive/", state["files"]["alice/fresh-desk:.gitignore"].splitlines())
            self.assertNotIn(".clouddive/", [l.strip() for l in state["files"]["alice/fresh-desk:.gitignore"].splitlines()])

            # 2. Existing private repo (not newly created): safely skip .gitignore & report, NEVER PUT .gitignore
            state["put_order"].clear()
            p_ex = self.cli.provision_github_private_repo(
                api_endpoint=base,
                github_token="ghp_gi_test",
                repo_slug="alice/existing-priv",
                branch="main",
                image="ghcr.io/alice/clouddive:latest",
            )
            self.assertFalse(p_ex["repoCreated"])
            self.assertFalse(p_ex["gitignoreWritten"])
            self.assertEqual(p_ex["gitignoreStatus"], "skipped_existing_repo")
            self.assertTrue(p_ex["bootstrapFileWritten"])
            self.assertEqual(state["put_order"], ["alice/existing-priv:.devcontainer/devcontainer.json"])
            self.assertNotIn("alice/existing-priv:.gitignore", state["files"])

            # 3. Conflict (422) on .gitignore PUT -> re-check GET 200 reports exists without overwriting
            state["put_order"].clear()
            def _conflict_then_exists(key, _body):
                state["files"][key] = "# user custom\n"
                return 422, {"message": "sha wasn't supplied"}
            state["gi_put_override"] = _conflict_then_exists
            p_conf = self.cli.provision_github_private_repo(
                api_endpoint=base,
                github_token="ghp_gi_test",
                repo_slug="alice/conflict-desk",
                branch="main",
                image="ghcr.io/alice/clouddive:latest",
            )
            state["gi_put_override"] = None
            self.assertTrue(p_conf["repoCreated"])
            self.assertFalse(p_conf["gitignoreWritten"])
            self.assertEqual(p_conf["gitignoreStatus"], "exists")
            self.assertEqual(state["files"]["alice/conflict-desk:.gitignore"], "# user custom\n")
            self.assertTrue(p_conf["bootstrapFileWritten"])

            # 4. Unknown GET error (500) on .gitignore -> MUST NOT PUT .gitignore!
            state["put_order"].clear()
            state["gi_get_override"] = lambda _k: (500, {"message": "server error"})
            p_unk = self.cli.provision_github_private_repo(
                api_endpoint=base,
                github_token="ghp_gi_test",
                repo_slug="alice/err-desk",
                branch="main",
                image="ghcr.io/alice/clouddive:latest",
            )
            state["gi_get_override"] = None
            self.assertTrue(p_unk["repoCreated"])
            self.assertFalse(p_unk["gitignoreWritten"])
            self.assertEqual(p_unk["gitignoreStatus"], "skipped_error")
            self.assertEqual(state["put_order"], ["alice/err-desk:.devcontainer/devcontainer.json"])

            # 5. Interrupted bootstrap & resumed run: Run 1 writes .gitignore FIRST then fails on devcontainer.json;
            #    Run 2 sees existing repo -> preserves .gitignore from Run 1, skips .gitignore PUT, finishes devcontainer.json!
            state["put_order"].clear()
            state["fail_dc_once"] = True
            with self.assertRaises(self.cli.CloudDiveError):
                self.cli.provision_github_private_repo(
                    api_endpoint=base,
                    github_token="ghp_gi_test",
                    repo_slug="alice/resume-desk",
                    branch="main",
                    image="ghcr.io/alice/clouddive:latest",
                )
            self.assertIn("alice/resume-desk:.gitignore", state["files"])
            self.assertNotIn("alice/resume-desk:.devcontainer/devcontainer.json", state["files"])

            state["put_order"].clear()
            p_resumed = self.cli.provision_github_private_repo(
                api_endpoint=base,
                github_token="ghp_gi_test",
                repo_slug="alice/resume-desk",
                branch="main",
                image="ghcr.io/alice/clouddive:latest",
            )
            self.assertFalse(p_resumed["repoCreated"])
            self.assertFalse(p_resumed["gitignoreWritten"])
            self.assertEqual(p_resumed["gitignoreStatus"], "skipped_existing_repo")
            self.assertTrue(p_resumed["bootstrapFileWritten"])
            self.assertEqual(state["put_order"], ["alice/resume-desk:.devcontainer/devcontainer.json"])
            self.assertIn("/.clouddive/", state["files"]["alice/resume-desk:.gitignore"].splitlines())

            # 6. P0-11: Conflict aborts ALL template writes (0 PUTs for BOTH .gitignore AND .devcontainer/devcontainer.json!
            #    NO pre-seeded devcontainer.json on conflict repos!), strict protocol/host/path validation,
            #    and incomplete/leaf-only responses skip .gitignore!
            p111_create_map = {
                "empty-obj": (201, {}),
                "wrong-ident": (201, {"full_name": "alice/other-repo", "private": True, "default_branch": "main"}),
                "desk": (201, {"owner": {"login": "bob"}, "name": "desk", "private": True, "default_branch": "main"}),
                "bad-ssh": (201, {"git_url": "ssh://other.example/alice/bad-ssh.git", "private": True, "default_branch": "main"}),
                "bad-ssh-url-only": (201, {"full_name": "alice/bad-ssh-url-only", "ssh_url": "git@other.example:alice/bad-ssh-url-only.git", "private": True, "default_branch": "main"}),
                "bad-file": (201, {"clone_url": "file:///other/alice/bad-file.git", "private": True, "default_branch": "main"}),
                "leaf-only": (201, {"name": "leaf-only", "private": True, "default_branch": "main"}),
                "owner-name-ok": (201, {"owner": {"login": "alice"}, "name": "owner-name-ok", "private": True, "default_branch": "main"}),
                "vis-public": (201, {"full_name": "alice/vis-public", "private": True, "visibility": "public", "default_branch": "main"}),
            }
            p111_post_seen = set()
            p111_get_after_post = {}
            p111_puts = []

            class MockP111GhHandler(http.server.BaseHTTPRequestHandler):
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
                    if p == "/user":
                        self._send(200, {"login": "alice"})
                        return
                    # Deliberately DO NOT pre-seed devcontainer.json for conflict repos (desk/wrong-ident/bad-ssh/bad-file)
                    # so we prove conflict aborts ALL writes (.gitignore AND devcontainer.json -> 0 PUTs total)!
                    if p.endswith("/contents/.devcontainer/devcontainer.json") and any(
                        f"/repos/alice/{n}/" in p for n in ("empty-obj", "leaf-only", "owner-name-ok")
                    ):
                        self._send(200, {"path": ".devcontainer/devcontainer.json", "sha": "s1"})
                        return
                    if p.startswith("/repos/alice/") and "/contents/" not in p:
                        rname = p[len("/repos/alice/"):]
                        if rname in p111_post_seen:
                            p111_get_after_post[rname] = p111_get_after_post.get(rname, 0) + 1
                            # Even if GET WOULD return valid private alice/desk, explicit POST conflict must NOT call GET!
                            if rname in ("desk", "wrong-ident", "bad-ssh", "bad-file"):
                                self._send(200, {"full_name": f"alice/{rname}", "private": True, "default_branch": "main"})
                                return
                    self._send(404, {"message": "Not Found"})
                def do_POST(self):
                    length = int(self.headers.get("Content-Length", "0"))
                    body = json.loads(self.rfile.read(length).decode("utf-8") or "{}") if length else {}
                    if self.path == "/user/repos":
                        p111_post_seen.add(body["name"])
                        code, obj = p111_create_map[body["name"]]
                        self._send(code, obj)
                        return
                    self._send(404, {"message": self.path})
                def do_PUT(self):
                    p111_puts.append(self.path)
                    self._send(201, {"content": {"path": self.path}})

            srv2, base2 = start_mock_server(MockP111GhHandler)
            try:
                # Incomplete / leaf-only without conflict -> skip .gitignore (0 PUTs for .gitignore)
                for slug_name in ("empty-obj", "leaf-only"):
                    p111_puts.clear()
                    res_unv = self.cli.provision_github_private_repo(
                        api_endpoint=base2,
                        github_token="ghp_gi_test",
                        repo_slug=f"alice/{slug_name}",
                        branch="main",
                        image="ghcr.io/alice/clouddive:latest",
                    )
                    self.assertTrue(res_unv["repoCreated"])
                    self.assertFalse(res_unv["gitignoreWritten"])
                    self.assertEqual(res_unv["gitignoreStatus"], "skipped_unverified_private")
                    self.assertEqual(p111_puts, [], f"{slug_name} must NOT PUT .gitignore")

                # Explicit identity / untrusted URL conflicts (NO pre-seeded devcontainer.json!) ->
                # MUST raise SECURITY REFUSAL immediately with 0 follow-up GETs and 0 PUTs (neither .gitignore nor devcontainer.json)!
                for conflict_slug in ("wrong-ident", "desk", "bad-ssh", "bad-ssh-url-only", "bad-file", "vis-public"):
                    p111_puts.clear()
                    with self.assertRaises(self.cli.CloudDiveError) as ctx_conf:
                        self.cli.provision_github_private_repo(
                            api_endpoint=base2,
                            github_token="ghp_gi_test",
                            repo_slug=f"alice/{conflict_slug}",
                            branch="main",
                            image="ghcr.io/alice/clouddive:latest",
                        )
                    self.assertIn("SECURITY REFUSAL", str(ctx_conf.exception))
                    self.assertEqual(p111_puts, [], f"{conflict_slug} must block ALL template PUTs (0 PUTs total)")
                    self.assertEqual(
                        p111_get_after_post.get(conflict_slug, 0),
                        0,
                        f"{conflict_slug} must NOT whitewash via follow-up GET",
                    )

                # Protocol downgrade, foreign ssh_url, foreign git://, and foreign file:// check against HTTPS GitHub API endpoint
                for bad_field, bad_gh_url in (
                    ("html_url", "http://github.com/alice/desk"),
                    ("git_url", "ssh://other.example/alice/desk.git"),
                    ("ssh_url", "git@other.example:alice/desk.git"),
                    ("git_url", "git://evil.example/alice/desk.git"),
                    ("clone_url", "file:///other/alice/desk.git"),
                ):
                    _, is_c, is_v, _ = self.cli._verify_github_private_repo_meta(
                        {"private": True, "full_name": "alice/desk", bad_field: bad_gh_url},
                        "alice/desk",
                        api_endpoint="https://api.github.com",
                        env={},
                    )
                    self.assertTrue(is_c, f"GitHub meta must reject {bad_field}={bad_gh_url}")
                    self.assertFalse(is_v)

                # Legitimate full GitHub response containing read-only `git_url: "git://github.com/alice/desk.git"`
                # MUST pass metadata verification, while write protocol allowlist strictly forbids `git://`!
                is_np, is_c_ok, is_v_ok, reason_ok = self.cli._verify_github_private_repo_meta(
                    {
                        "full_name": "alice/desk",
                        "owner": {"login": "alice"},
                        "name": "desk",
                        "private": True,
                        "html_url": "https://github.com/alice/desk",
                        "clone_url": "https://github.com/alice/desk.git",
                        "git_url": "git://github.com/alice/desk.git",
                        "ssh_url": "git@github.com:alice/desk.git",
                    },
                    "alice/desk",
                    api_endpoint="https://api.github.com",
                    env={},
                )
                self.assertFalse(is_np)
                self.assertFalse(is_c_ok)
                self.assertTrue(is_v_ok, f"Legitimate GitHub payload with git:// must verify: {reason_ok}")
                self.assertFalse(
                    self.cli._repo_url_matches_trusted_source(
                        "git://github.com/alice/desk.git",
                        "alice/desk",
                        api_endpoint="https://api.github.com",
                        env={},
                        purpose="write",
                    ),
                    "Write remote allowlist must NEVER accept plaintext git://",
                )
                self.assertTrue(
                    self.cli._repo_url_matches_trusted_source(
                        "https://github.com/alice/desk.git",
                        "alice/desk",
                        api_endpoint="https://api.github.com",
                        env={},
                        purpose="write",
                    )
                )

                # Matching owner.login=alice + name=owner-name-ok + private=True DOES write .gitignore ONCE to exact path!
                p111_puts.clear()
                res_ok = self.cli.provision_github_private_repo(
                    api_endpoint=base2,
                    github_token="ghp_gi_test",
                    repo_slug="alice/owner-name-ok",
                    branch="main",
                    image="ghcr.io/alice/clouddive:latest",
                )
                self.assertTrue(res_ok["gitignoreWritten"])
                self.assertEqual(res_ok["gitignoreStatus"], "created")
                self.assertEqual(p111_puts, ["/repos/alice/owner-name-ok/contents/.gitignore"])
            finally:
                srv2.shutdown()
                srv2.server_close()
        finally:
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    unittest.main()
