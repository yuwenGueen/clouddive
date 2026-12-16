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
        self.assertIn("workflow_dispatch", wf_text)
        self.assertIn("packages: write", wf_text)
        # Must not hardcode any personal owner inside GHCR workflow
        self.assertNotIn("yuwengueen", wf_text.lower())


if __name__ == "__main__":
    unittest.main()
