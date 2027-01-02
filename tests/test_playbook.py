#!/usr/bin/env python3
"""Unit and mock-gateway E2E tests for open clouddive.playbook.yaml v1 & CLI runner."""

import http.server
import importlib.machinery
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
CLI_PATH = ROOT / "cli" / "clouddive"
EXAMPLES_DIR = ROOT / "examples" / "playbooks"


def load_cli_module():
    loader = importlib.machinery.SourceFileLoader("clouddive_playbook_cli_mod", str(CLI_PATH))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


class TestPlaybookYamlAndValidation(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cli = load_cli_module()

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="clouddive-playbook-test-")
        self.addCleanup(self.tmp.cleanup)
        self.tmpdir = Path(self.tmp.name)

    def write_pb(self, name, text):
        p = self.tmpdir / name
        p.write_text(text, encoding="utf-8")
        return p

    def run_cli(self, *args):
        env = {
            "HOME": str(self.tmpdir),
            "PATH": os.environ.get("PATH", ""),
            "CLOUDDIVE_CONFIG_DIR": str(self.tmpdir / "cfg"),
            "CLOUDDIVE_DISABLE_GIT_CREDENTIAL": "1",
            "CLOUDDIVE_DISABLE_GH_CLI": "1",
        }
        return subprocess.run(
            [sys.executable, str(CLI_PATH), *args],
            cwd=str(ROOT),
            env=env,
            capture_output=True,
            text=True,
            timeout=20,
        )

    def test_stdlib_yaml_parser_matches_pyyaml_on_all_examples_and_complex_constructs(self):
        example_files = sorted(EXAMPLES_DIR.glob("*.playbook.yaml"))
        self.assertEqual(
            [p.name for p in example_files],
            [
                "session-health-check.playbook.yaml",
                "social-draft-with-handoff.playbook.yaml",
                "web-change-check.playbook.yaml",
            ],
        )
        for p in example_files:
            raw = p.read_text(encoding="utf-8")
            # Force pure stdlib path by hiding PyYAML from sys.modules
            with mock.patch.dict(sys.modules, {"yaml": None}):
                stdlib_doc, engine = self.cli._load_playbook_yaml_with_engine(raw)
                self.assertEqual(engine, "stdlib")
            pyyaml_doc = self.cli.load_playbook_yaml(raw, force_stdlib=False)
            self.assertEqual(stdlib_doc, pyyaml_doc, f"Mismatch between stdlib and PyYAML for {p.name}")

        # Complex YAML subset constructs: comments, quoted '#', inline collections, block scalars, scalars, unindented list
        complex_yaml = """---
# leading comment
version: 1
id: complex-test # inline comment
name: "Quoted # not a comment: value"
single: 'it''s fine # kept'
flags:
  enabled: true
  disabled: false
  nothing: null
  tilde: ~
  integer: -42
  decimal: 3.14
inline_list: [1, "a, b", true, {k: "v:1", n: 2}]
inline_map: {alpha: "one", beta: [10, 20]}
unindented_list:
- first
- second
literal_strip: |-
  line 1
  line 2
folded_strip: >-
  hello
  world
"""
        with mock.patch.dict(sys.modules, {"yaml": None}):
            parsed, engine = self.cli._load_playbook_yaml_with_engine(complex_yaml)
        self.assertEqual(engine, "stdlib")
        self.assertEqual(parsed["version"], 1)
        self.assertEqual(parsed["id"], "complex-test")
        self.assertEqual(parsed["name"], "Quoted # not a comment: value")
        self.assertEqual(parsed["single"], "it's fine # kept")
        self.assertEqual(parsed["flags"], {"enabled": True, "disabled": False, "nothing": None, "tilde": None, "integer": -42, "decimal": 3.14})
        self.assertEqual(parsed["inline_list"], [1, "a, b", True, {"k": "v:1", "n": 2}])
        self.assertEqual(parsed["inline_map"], {"alpha": "one", "beta": [10, 20]})
        self.assertEqual(parsed["unindented_list"], ["first", "second"])
        self.assertEqual(parsed["literal_strip"], "line 1\nline 2")
        self.assertEqual(parsed["folded_strip"], "hello world")

        # JSON compatibility in pure stdlib mode
        json_doc = json.dumps({"version": "1", "id": "json-ok", "name": "JSON", "steps": [{"action": "wait", "ms": 10}]})
        self.assertEqual(self.cli.load_playbook_yaml(json_doc, force_stdlib=True)["id"], "json-ok")

        # Tabs in indentation rejected cleanly
        with self.assertRaises(self.cli.CloudDiveError):
            self.cli.load_playbook_yaml("version: '1'\n\tid: bad\n", force_stdlib=True)

    def test_validate_examples_and_error_cases(self):
        # All 3 shipped examples validate cleanly with required vars
        cases = [
            ("web-change-check.playbook.yaml", ["--var", "url=https://example.com"]),
            ("session-health-check.playbook.yaml", ["--var", "url=https://app.example.com/dashboard"]),
            (
                "social-draft-with-handoff.playbook.yaml",
                ["--var", "compose_url=https://social.example.com/compose", "--var", "text=Hello world"],
            ),
        ]
        for fname, var_args in cases:
            proc = self.run_cli("playbook", "validate", str(EXAMPLES_DIR / fname), *var_args, "--json")
            self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
            out = json.loads(proc.stdout)
            self.assertTrue(out["ok"], out)
            self.assertEqual(out["errors"], [])

        # Missing required variable fails with clear error
        proc_missing = self.run_cli("playbook", "validate", str(EXAMPLES_DIR / "web-change-check.playbook.yaml"), "--json")
        self.assertNotEqual(proc_missing.returncode, 0)
        missing_out = json.loads(proc_missing.stdout)
        self.assertFalse(missing_out["ok"])
        self.assertTrue(any("Missing required variable 'url'" in e for e in missing_out["errors"]))

        # Undeclared {{var}}, malformed placeholder, invalid action, forward when reference
        bad_pb = self.write_pb(
            "bad.playbook.yaml",
            """version: "1"
id: bad-case
name: Bad Case
vars:
  declared_only:
    description: Optional without default
steps:
  - id: s1
    action: open_url
    url: "https://example.com/{{not_declared}}"
  - id: s2
    action: exec
    command: "echo {{declared_only}} {{unclosed"
  - id: s3
    action: magic_invalid_action
    when: steps.future_step.ok
""",
        )
        res = self.cli.op_playbook_validate(bad_pb, force_stdlib=True)
        self.assertFalse(res["ok"])
        joined = "\n".join(res["errors"])
        self.assertIn("undeclared template variable '{{not_declared}}'", joined)
        self.assertIn("unresolved template variable '{{declared_only}}'", joined)
        self.assertIn("unsupported action 'magic_invalid_action'", joined)
        self.assertIn("unknown or later step id 'future_step'", joined)

    def test_enterprise_governance_fields_degrade_gracefully_with_warnings(self):
        ent_pb = self.write_pb(
            "enterprise-portable.playbook.yaml",
            """version: "1"
id: team-portable-check
name: Portable Team Playbook
schedule: "0 9 * * *"
cron: "0 9 * * 1-5"
fleet_tags:
  - prod-eu
vault_domains:
  - app.example.com
rate_limit:
  max_per_hour: 10
vars:
  url: "https://app.example.com"
steps:
  - id: open
    action: open_url
    url: "{{url}}"
    rate_limit:
      min_interval_sec: 5
  - id: approve
    action: approval_gate
    message: Confirm continuing with export
  - id: child
    action: run_playbook
    target: export-followup
""",
        )
        proc = self.run_cli("playbook", "validate", str(ent_pb), "--json")
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        out = json.loads(proc.stdout)
        self.assertTrue(out["ok"])
        self.assertEqual(out["errors"], [])
        found_fields = {item["field"] for item in out["enterpriseFields"]}
        self.assertEqual(
            found_fields,
            {"schedule", "cron", "fleet_tags", "vault_domains", "rate_limit", "approval_gate", "run_playbook"},
        )
        self.assertGreaterEqual(len(out["warnings"]), 7)
        steps_by_id = {s["id"]: s for s in out["steps"]}
        self.assertEqual(steps_by_id["approve"]["degraded"], "handoff")
        self.assertEqual(steps_by_id["child"]["degraded"], "skipped")

    def test_cleanup_paths_strict_security_validation(self):
        unsafe_paths = [
            "/",
            "/etc/passwd",
            "/workspace",
            "/workspace/",
            "/workspace2/tmp/file.txt",
            "/var/lib/clouddive/state",
            "/workspace/tmp/../etc/passwd",
            "../outside.txt",
            ".",
            "./",
            "/workspace/tmp/*.png",
            "/workspace/tmp/file?.png",
            "/workspace/tmp/a;rm -rf /",
            "/workspace/tmp/$(whoami)",
            "/workspace/tmp/a|b",
        ]
        for bad in unsafe_paths:
            with self.assertRaises(self.cli.CloudDiveError, msg=f"Should reject unsafe path: {bad}"):
                self.cli.normalize_playbook_workspace_path(bad)

        self.assertEqual(self.cli.normalize_playbook_workspace_path("tmp/check.png"), "/workspace/tmp/check.png")
        self.assertEqual(self.cli.normalize_playbook_workspace_path("./tmp/sub/a.json"), "/workspace/tmp/sub/a.json")
        self.assertEqual(self.cli.normalize_playbook_workspace_path("/workspace/tmp/a.png"), "/workspace/tmp/a.png")

        # Unsafe path inside unmount.cleanup_paths fails playbook validate
        bad_cleanup_pb = self.write_pb(
            "unsafe-cleanup.playbook.yaml",
            """version: "1"
id: unsafe-cleanup
name: Unsafe Cleanup
steps:
  - action: wait
    ms: 10
unmount:
  cleanup_paths:
    - /workspace/tmp/../secrets.env
    - /etc/hosts
    - /workspace
    - /workspace/tmp/*.png
""",
        )
        res = self.cli.op_playbook_validate(bad_cleanup_pb, force_stdlib=True)
        self.assertFalse(res["ok"])
        self.assertEqual(len(res["errors"]), 4)

    def test_dry_run_outputs_resolved_plan_without_network_calls(self):
        proc = self.run_cli(
            "playbook",
            "run",
            str(EXAMPLES_DIR / "web-change-check.playbook.yaml"),
            "--var",
            "url=https://example.org/pricing",
            "--var",
            "max_chars=1200",
            "--dry-run",
            "--json",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
        out = json.loads(proc.stdout)
        self.assertTrue(out["ok"])
        self.assertTrue(out["dryRun"])
        self.assertFalse(out["executed"])
        self.assertEqual(out["steps"][0]["params"]["url"], "https://example.org/pricing")
        self.assertEqual(out["steps"][1]["params"]["max_chars"], 1200)
        self.assertEqual(
            out["cleanupPreview"],
            ["/workspace/tmp/web-change-check.json", "/workspace/tmp/web-change-check.png"],
        )

        # In-process assertion: dry-run never touches resolve_active or urllib
        with mock.patch.object(self.cli, "resolve_active") as m_active, mock.patch.object(
            self.cli.urllib.request, "urlopen"
        ) as m_url:
            plan = self.cli.op_playbook_run(
                {},
                EXAMPLES_DIR / "social-draft-with-handoff.playbook.yaml",
                cli_vars={"compose_url": "https://example.org/new", "text": "Draft copy"},
                dry_run=True,
                force_stdlib=True,
            )
            self.assertTrue(plan["dryRun"])
            self.assertEqual(plan["steps"][1]["params"]["value"], "Draft copy")
            m_active.assert_not_called()
            m_url.assert_not_called()


class TestPlaybookMockGatewayExecution(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cli = load_cli_module()

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="clouddive-playbook-gw-")
        self.addCleanup(self.tmp.cleanup)
        self.tmpdir = Path(self.tmp.name)
        self.calls = []
        self.read_url = "https://app.example.com/dashboard"
        self.read_title = "Dashboard"
        self.read_text = "Monthly metrics loaded."
        self.fail_on_exec_match = None
        self.fail_on_browser_action = None
        self.token = "test-playbook-token-1234567890"
        case = self

        class MockGatewayHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def _reply(self, status, obj):
                raw = json.dumps(obj).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def _read_json(self):
                length = int(self.headers.get("Content-Length", "0") or 0)
                if not length:
                    return {}
                return json.loads(self.rfile.read(length).decode("utf-8"))

            def do_GET(self):
                if self.headers.get("Authorization") != f"Bearer {case.token}":
                    return self._reply(401, {"error": "unauthorized"})
                case.calls.append(("GET", self.path, None))
                if self.path.startswith("/health"):
                    return self._reply(200, {"ok": True, "control": "agent", "revision": 1})
                if self.path.startswith("/control/wait"):
                    return self._reply(
                        200,
                        {
                            "ok": True,
                            "matched": True,
                            "timedOut": False,
                            "waitedMs": 12,
                            "control": "agent",
                            "revision": 3,
                            "page": {"url": "https://app.example.com/dashboard", "title": "Signed In"},
                        },
                    )
                if self.path.startswith("/file"):
                    self.send_response(200)
                    self.send_header("Content-Type", "image/jpeg")
                    self.end_headers()
                    self.wfile.write(b"\xff\xd8\xffmockjpg")
                    return
                self._reply(404, {"error": "not found"})

            def do_DELETE(self):
                if self.headers.get("Authorization") != f"Bearer {case.token}":
                    return self._reply(401, {"error": "unauthorized"})
                case.calls.append(("DELETE", self.path, None))
                return self._reply(200, {"ok": True})

            def do_POST(self):
                if self.headers.get("Authorization") != f"Bearer {case.token}":
                    return self._reply(401, {"error": "unauthorized"})
                body = self._read_json()
                case.calls.append(("POST", self.path, body))
                if self.path == "/browser":
                    action = (body.get("args") or {}).get("action")
                    if case.fail_on_browser_action and action == case.fail_on_browser_action:
                        return self._reply(500, {"error": "simulated browser failure"})
                    if action == "open":
                        return self._reply(200, {"ok": True, "result": {"url": body["args"]["url"], "title": "Opened"}})
                    if action == "read":
                        return self._reply(
                            200,
                            {
                                "ok": True,
                                "result": {
                                    "url": case.read_url,
                                    "title": case.read_title,
                                    "text": case.read_text,
                                },
                            },
                        )
                    if action == "screenshot":
                        return self._reply(200, {"ok": True, "result": {"screenshot": "/tmp/mock-shot.jpg"}})
                    return self._reply(200, {"ok": True, "result": {"action": action}})
                if self.path == "/desktop":
                    return self._reply(200, {"ok": True, "result": {"ok": True}})
                if self.path == "/exec":
                    cmd = body.get("command", "")
                    if case.fail_on_exec_match and case.fail_on_exec_match in cmd:
                        return self._reply(200, {"exitCode": 2, "stdout": "", "stderr": "boom"})
                    return self._reply(200, {"exitCode": 0, "stdout": "ok\n", "stderr": ""})
                if self.path == "/overlay":
                    return self._reply(200, {"ok": True})
                if self.path == "/control":
                    return self._reply(200, {"ok": True, "control": body.get("control"), "revision": 2})
                if self.path == "/viewer-ticket":
                    return self._reply(200, {"ok": True, "viewerPath": "/viewer?t=mock"})
                return self._reply(404, {"error": "not found"})

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockGatewayHandler)
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.base_url = f"http://127.0.0.1:{self.server.server_port}"
        self.cfg = self.cli.load_config(
            env={
                "CLOUDDIVE_CONFIG_DIR": str(self.tmpdir / "cfg"),
                "CLOUDDIVE_BACKEND": "docker",
                "CLOUDDIVE_DOCKER_URL": self.base_url,
                "CLOUDDIVE_API_TOKEN": self.token,
                "CLOUDDIVE_DISABLE_GIT_CREDENTIAL": "1",
                "CLOUDDIVE_DISABLE_GH_CLI": "1",
            }
        )

    def test_e2e_web_change_check_step_delay_and_cleanup(self):
        self.read_url = "https://example.com/status"
        self.read_title = "Status Page"
        self.read_text = "All systems operational."
        sleeps = []
        with mock.patch.object(self.cli.time, "sleep", side_effect=lambda s: sleeps.append(s)):
            res = self.cli.op_playbook_run(
                self.cfg,
                EXAMPLES_DIR / "web-change-check.playbook.yaml",
                cli_vars={"url": "https://example.com/status"},
                force_stdlib=True,
            )
        self.assertTrue(res["ok"])
        self.assertEqual([s["id"] for s in res["steps"]], ["open_page", "capture_summary"])
        self.assertEqual(res["steps"][1]["savedTo"], "/workspace/tmp/web-change-check.json")
        self.assertEqual(res["steps"][1]["screenshotSavedTo"], "/workspace/tmp/web-change-check.png")
        self.assertEqual(sleeps, [0.8])
        self.assertTrue(res["cleanup"]["executed"])
        self.assertTrue(res["cleanup"]["ok"])

        exec_cmds = [body["command"] for method, path, body in self.calls if method == "POST" and path == "/exec"]
        self.assertTrue(any("rm -rf -- /workspace/tmp/web-change-check.json /workspace/tmp/web-change-check.png" in c for c in exec_cmds))

    def test_e2e_session_health_check_conditional_handoff(self):
        # Case 1: Redirected to /login -> triggers handoff
        self.read_url = "https://app.example.com/login?next=/dashboard"
        self.read_title = "Sign In"
        with mock.patch.object(self.cli.time, "sleep"), mock.patch.object(
            self.cli, "launch_app_window", return_value={"mode": "mock"}
        ) as m_win:
            res_redirect = self.cli.op_playbook_run(
                self.cfg,
                EXAMPLES_DIR / "session-health-check.playbook.yaml",
                cli_vars={"url": "https://app.example.com/dashboard"},
                force_stdlib=True,
            )
        self.assertTrue(res_redirect["steps"][1]["redirected_to_login"])
        self.assertEqual(res_redirect["steps"][2]["status"], "ok")
        self.assertTrue(res_redirect["steps"][2]["matched"])
        m_win.assert_called_once()

        # Case 2: Already signed in -> handoff step skipped by `when`
        self.calls.clear()
        self.read_url = "https://app.example.com/dashboard"
        self.read_title = "My Dashboard"
        with mock.patch.object(self.cli.time, "sleep"):
            res_ok = self.cli.op_playbook_run(
                self.cfg,
                EXAMPLES_DIR / "session-health-check.playbook.yaml",
                cli_vars={"url": "https://app.example.com/dashboard"},
                force_stdlib=True,
            )
        self.assertFalse(res_ok["steps"][1]["redirected_to_login"])
        self.assertEqual(res_ok["steps"][2]["status"], "skipped_condition")
        self.assertFalse(any(path == "/control" for _m, path, _b in self.calls))

    def test_try_finally_cleanup_runs_even_when_step_fails_or_interrupted(self):
        # Failure during step 2 (browser screenshot returns 500) must still run unmount cleanup
        self.fail_on_browser_action = "screenshot"
        with mock.patch.object(self.cli.time, "sleep"):
            with self.assertRaises(self.cli.CloudDiveError):
                self.cli.op_playbook_run(
                    self.cfg,
                    EXAMPLES_DIR / "web-change-check.playbook.yaml",
                    cli_vars={"url": "https://example.com"},
                    force_stdlib=True,
                )
        exec_cmds = [body["command"] for method, path, body in self.calls if method == "POST" and path == "/exec"]
        self.assertTrue(
            any("rm -rf -- /workspace/tmp/web-change-check.json /workspace/tmp/web-change-check.png" in c for c in exec_cmds),
            f"Expected unmount cleanup rm command in exec calls: {exec_cmds}",
        )

        # KeyboardInterrupt during sleep must also trigger finally cleanup
        self.calls.clear()
        self.fail_on_browser_action = None
        with mock.patch.object(self.cli.time, "sleep", side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                self.cli.op_playbook_run(
                    self.cfg,
                    EXAMPLES_DIR / "web-change-check.playbook.yaml",
                    cli_vars={"url": "https://example.com"},
                    force_stdlib=True,
                )
        exec_cmds2 = [body["command"] for method, path, body in self.calls if method == "POST" and path == "/exec"]
        self.assertTrue(
            any("rm -rf -- /workspace/tmp/web-change-check.json /workspace/tmp/web-change-check.png" in c for c in exec_cmds2),
            f"Expected cleanup after KeyboardInterrupt: {exec_cmds2}",
        )

    def test_e2e_batch_desktop_wait_and_enterprise_skip(self):
        pb = self.tmpdir / "mixed.playbook.yaml"
        pb.write_text(
            """version: "1"
id: mixed-actions
name: Mixed Actions
steps:
  - id: batch
    action: browser_batch
    steps:
      - action: open
        url: "https://example.com"
      - action: read
  - id: desk
    action: desktop
    operation: screenshot
  - id: pause
    action: wait
    ms: 50
  - id: run_cmd
    action: exec
    command: "echo hi"
  - id: sub_pb
    action: run_playbook
    target: other-pb
""",
            encoding="utf-8",
        )
        sleeps = []
        with mock.patch.object(self.cli.time, "sleep", side_effect=lambda s: sleeps.append(s)):
            res = self.cli.op_playbook_run(self.cfg, pb, force_stdlib=True)
        self.assertTrue(res["ok"])
        statuses = {s["id"]: s["status"] for s in res["steps"]}
        self.assertEqual(
            statuses,
            {"batch": "ok", "desk": "ok", "pause": "ok", "run_cmd": "ok", "sub_pb": "skipped_enterprise"},
        )
        self.assertEqual(sleeps, [0.05])
        self.assertTrue(any(path == "/desktop" for _m, path, _b in self.calls))


if __name__ == "__main__":
    unittest.main()
