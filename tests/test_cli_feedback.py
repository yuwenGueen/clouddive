import http.server
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
CLI_PATH = REPO_ROOT / "cli" / "clouddive"


class _MockIssueHandler(http.server.BaseHTTPRequestHandler):
    requests_log = []
    reject_labels_once = False

    def log_message(self, format, *args):
        return

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length).decode("utf-8") if length else "{}"
        payload = json.loads(raw)
        self.__class__.requests_log.append({
            "path": self.path,
            "auth": self.headers.get("Authorization", ""),
            "payload": payload,
        })
        if self.__class__.reject_labels_once and payload.get("labels"):
            self.__class__.reject_labels_once = False
            self.send_response(403)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"errmsg": "labels forbidden"}).encode("utf-8"))
            return

        self.send_response(201)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        if self.path.startswith("/repos/"):
            resp = {
                "number": 55,
                "html_url": "https://github.com/yuwenGueen/clouddive/issues/55",
            }
        else:
            resp = {
                "number": "33",
                "title": payload.get("title", ""),
            }
        self.wfile.write(json.dumps(resp).encode("utf-8"))


class TestCliFeedback(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cfg_dir = Path(self.tmp.name) / "cfg"
        self.cfg_dir.mkdir(parents=True, exist_ok=True)
        _MockIssueHandler.requests_log = []
        _MockIssueHandler.reject_labels_once = False
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _MockIssueHandler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def _run_cli(self, args, extra_env=None):
        env = {
            "PATH": os.environ.get("PATH", ""),
            "HOME": self.tmp.name,
            "CLOUDDIVE_CONFIG_DIR": str(self.cfg_dir),
            "CLOUDDIVE_DISABLE_GIT_CREDENTIAL": "1",
            "CLOUDDIVE_DISABLE_GH_CLI": "1",
        }
        if extra_env:
            env.update(extra_env)
        return subprocess.run(
            [sys.executable, str(CLI_PATH), *args],
            env=env,
            capture_output=True,
            text=True,
            timeout=15,
        )

    def test_cnb_feedback_creates_issue_and_retries_without_labels_on_403(self):
        (self.cfg_dir / "config.env").write_text(
            f"CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO=yuwen-gueen/clouddive-private-bot\nCLOUDDIVE_API_ENDPOINT=http://127.0.0.1:{self.port}\n",
            encoding="utf-8",
        )
        (self.cfg_dir / "secrets.env").write_text(
            "CNB_TOKEN=cnb-cli-secret-abcdef\nCLOUDDIVE_API_TOKEN=api-tok-123456\n",
            encoding="utf-8",
        )
        _MockIssueHandler.reject_labels_once = True

        proc = self._run_cli([
            "feedback",
            "--type", "feature",
            "--json",
            "支持长文本输入框自动扩展（私有仓 yuwen-gueen/clouddive-private-bot，密钥 cnb-cli-secret-abcdef）",
        ])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        self.assertTrue(data["ok"])
        self.assertTrue(data["created"])
        self.assertEqual(data["platform"], "cnb")
        self.assertEqual(data["repo"], "yuwen-gueen/clouddive")
        self.assertEqual(data["url"], "https://cnb.cool/yuwen-gueen/clouddive/-/issues/33")
        self.assertFalse(data["labelsApplied"])
        self.assertEqual(len(_MockIssueHandler.requests_log), 2)
        sent_body = _MockIssueHandler.requests_log[1]["payload"]["body"]
        self.assertNotIn("cnb-cli-secret-abcdef", sent_body)
        self.assertNotIn("yuwen-gueen/clouddive-private-bot", sent_body)

    def test_github_feedback_creates_issue_on_github_repo(self):
        (self.cfg_dir / "config.env").write_text(
            f"CLOUDDIVE_BACKEND=github\nCLOUDDIVE_REPO=yuwenGueen/clouddive-gh-bot\nCLOUDDIVE_GITHUB_API_ENDPOINT=http://127.0.0.1:{self.port}\n",
            encoding="utf-8",
        )
        (self.cfg_dir / "secrets.env").write_text(
            "GITHUB_TOKEN=ghp_cli_secret_0123456789abcdef\n",
            encoding="utf-8",
        )

        proc = self._run_cli([
            "feedback",
            "--type", "bug",
            "--title", "修复输入框高度",
            "--body", "多行输入时需要自动扩展",
            "--json",
        ])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        self.assertTrue(data["ok"])
        self.assertTrue(data["created"])
        self.assertEqual(data["platform"], "github")
        self.assertEqual(data["repo"], "yuwenGueen/clouddive")
        self.assertEqual(data["url"], "https://github.com/yuwenGueen/clouddive/issues/55")
        self.assertEqual(_MockIssueHandler.requests_log[0]["path"], "/repos/yuwenGueen/clouddive/issues")

    def test_dry_run_and_missing_token_fallback(self):
        proc = self._run_cli(["feedback", "--backend", "github", "--dry-run", "--json", "测试需求"])
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        self.assertTrue(data["dryRun"])
        self.assertEqual(data["platform"], "github")
        self.assertEqual(data["repo"], "yuwenGueen/clouddive")
        self.assertTrue(data["fallbackUrl"].startswith("https://github.com/yuwenGueen/clouddive/issues/new?"))

        proc2 = self._run_cli(["feedback", "--backend", "cnb", "--json", "无 token 降级测试"])
        self.assertEqual(proc2.returncode, 0, proc2.stderr)
        data2 = json.loads(proc2.stdout)
        self.assertFalse(data2["created"])
        self.assertTrue(data2["fallback"])
        self.assertTrue(data2["fallbackUrl"].startswith("https://cnb.cool/yuwen-gueen/clouddive/-/issues/new?"))


if __name__ == "__main__":
    unittest.main()
