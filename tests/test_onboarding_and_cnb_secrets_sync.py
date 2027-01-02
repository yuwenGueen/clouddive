"""Offline onboarding tests. All repositories, credentials and client homes are disposable."""
import http.server
import json
import os
import re
from pathlib import Path
import secrets
import stat
import subprocess
import sys
import tempfile
import threading
import unittest

ROOT = Path(__file__).resolve().parents[1]
CLI = ROOT / "cli/clouddive"


class Onboarding(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        self.cfg = self.home / "settings"
        self.env = dict(HOME=str(self.home), PATH=os.environ["PATH"],
                        CLOUDDIVE_HOME=str(self.cfg), CLOUDDIVE_DISABLE_GIT_CREDENTIAL="1",
                        CLOUDDIVE_DISABLE_GH_CLI="1", GIT_CONFIG_GLOBAL=os.devnull,
                        GIT_CONFIG_NOSYSTEM="1")

    def command(self, *args, cwd=ROOT, stdin=None):
        proc = subprocess.run(args, cwd=cwd, env=self.env, text=True, capture_output=True,
                              timeout=15, input=stdin)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertNotIn(self.env.get("CNB_TOKEN", "NOT_A_REAL_TOKEN"), proc.stdout + proc.stderr)
        return proc.stdout

    def cli(self, *args, **kwargs):
        return json.loads(self.command(sys.executable, CLI, *args, "--json", **kwargs))

    def test_install(self):
        script = ROOT / "install.sh"
        for mirror, host in (("cnb", "cnb.cool"), ("github", "github.com")):
            out = self.command("sh", script, "--mirror", mirror, "--dir", "my folder", "--dry-run", cwd=self.home)
            for value in (host, "my folder", "SKILL.md", "clouddive setup", "PATH"):
                self.assertIn(value, out)
            self.assertEqual(list(self.home.iterdir()), [])
        for _ in range(2):
            self.assertIn("Reuse", self.command("sh", script))
            self.assertEqual((self.home / ".local/bin/clouddive").resolve(), CLI)
            self.assertEqual((self.home / ".agents/skills/clouddive/SKILL.md").read_bytes(),
                             (ROOT / "skills/clouddive/SKILL.md").read_bytes())
        self.assertFalse(list(self.home.rglob("*.bak.*")))

    def test_setup(self):
        paths = [self.home / rel for rel in (".claude.json", ".cursor/mcp.json", ".codex/config.toml")]
        for path in paths:
            path.parent.mkdir(exist_ok=True)
            path.write_text('# keep\n[mcp_servers.other]\ncommand="hello"\n' if path.suffix == ".toml"
                            else '{"keep":true,"mcpServers":{"other":{"command":"hello"}}}')
        (self.home / ".cindy").mkdir()
        mock_bin = self.home / "bin"
        mock_bin.mkdir()
        self.env["PATH"] = str(mock_bin)
        before = {p: p.read_bytes() for p in paths}
        dry = self.cli("setup", "--dry-run")
        self.assertTrue(dry["dryRun"])
        self.assertEqual(dry["nextStep"], "clouddive init")
        self.assertEqual({x["client"] for x in dry["clients"]}, {"claude-code", "codex", "cursor", "cindy"})
        self.assertEqual(before, {p: p.read_bytes() for p in paths})
        self.assertFalse(list(self.home.rglob("*.bak.*")))
        applied = self.cli("setup")
        self.assertTrue(applied["ok"])
        self.assertFalse(list((self.home / ".cindy").iterdir()))
        for path in paths:
            backup, = path.parent.glob(path.name + ".bak.*")
            self.assertEqual(backup.read_bytes(), before[path])
            self.assertEqual(stat.S_IMODE(backup.stat().st_mode), 0o600)
            self.assertIn("hello", path.read_text())
            self.assertIn("keep", path.read_text())
            self.assertIn('["mcp"]' if path.suffix == ".toml" else '"mcp"', path.read_text())
        again = self.cli("setup")
        self.assertTrue(all(x["status"] in ("configured", "cli") for x in again["clients"]))
        self.assertEqual(len(list(self.home.rglob("*.bak.*"))), 3)
        paths[1].write_text("{invalid")
        self.assertFalse(self.cli("setup", "--client", "cursor")["ok"])
        self.assertEqual(paths[1].read_text(), "{invalid")
        orca = mock_bin / "orca"
        orca.write_text('#!/bin/sh\necho "$*" >> "$HOME/calls"\necho "[]"\n')
        orca.chmod(0o700)
        self.cli("setup", "--client", "orca", "--dry-run")
        self.assertFalse((self.home / "calls").exists())
        self.assertTrue(self.cli("setup", "--client", "orca")["ok"])
        self.assertIn("plugin install", (self.home / "calls").read_text())

    def test_bilingual_quick_start_and_references(self):
        # English README: international hero + 3 Ways to Run (Docker & Quick Apps, Codespaces, optional CNB)
        en_readme = ROOT / "README.md"
        en_body = en_readme.read_text()
        self.assertLess(en_readme.stat().st_size, 12000)
        for word in [
            "https://clouddive.app",
            "https://clouddive.app/discord",
            "https://codespaces.new/yuwenGueen/clouddive",
            "Option 1",
            "Option 2",
            "Option 3",
            "GitHub Codespaces",
            "CNB",
            "ghcr.io/yuwengueen/clouddive:latest",
            "docs/quick-deploy.md",
            "docs/CONFIGURATION.md",
            "clouddive init",
            "main/install.sh",
            "clouddive viewer --window",
            "clouddive locale set",
            "clouddive rotate-token",
            "CLOUDDIVE_DESKTOP_SLEEP_MS=0",
            "CLOUDDIVE_NOTIFY_WEBHOOK",
            "README.zh-CN.md",
        ]:
            self.assertIn(word, en_body)
        for jargon in ["DashScope", "Zhipu", "root-only gateway token", "mouse_down"]:
            self.assertNotIn(jargon, en_body)
        en_references = [ROOT / "docs" / (name + ".md")
                         for name in ("quick-deploy", "CONFIGURATION", "agent-recipes", "advanced-setup", "runtime", "reference")]
        for doc in en_references:
            self.assertIn(str(doc.relative_to(ROOT)), en_body)
        for doc in [en_readme, *en_references]:
            for link in re.findall(r"\]\((?!https?://)([^)]+)\)", doc.read_text()):
                self.assertTrue((doc.parent / link).exists(), f"{doc.name}: {link}")

        # Quick Deploy guide: pure-image Compose + 5 self-hosted panels + reverse proxy + webhook + 24/7 toggle
        quick_deploy = (ROOT / "docs/quick-deploy.md").read_text()
        for word in [
            "ghcr.io/yuwengueen/clouddive:latest",
            "clouddive-workspace:/workspace",
            "clouddive-state:/var/lib/clouddive",
            "Portainer",
            "Coolify",
            "Dokploy",
            "CasaOS",
            "1Panel",
            "./docker/deploy.sh up",
            "clouddive-viewer --url",
            "CLOUDDIVE_TRUST_PROXY",
            "CLOUDDIVE_DESKTOP_SLEEP_MS",
            "CLOUDDIVE_NOTIFY_WEBHOOK",
        ]:
            self.assertIn(word, quick_deploy)

        # Strict 0-CNB purity on overseas manifests, plugins, and Configuration Reference
        zero_cnb_files = [
            ROOT / "server.json",
            ROOT / "smithery.yaml",
            ROOT / "glama.json",
            ROOT / "docs/CONFIGURATION.md",
            ROOT / ".agents/plugins/marketplace.json",
            *(p for base in ("plugins/antigravity-clouddive", "plugins/codex-clouddive")
              for p in (ROOT / base).rglob("*") if p.is_file() and p.suffix in (".md", ".json", ".yaml", ".yml", ".toml", ".txt", ".mjs", ".js")),
        ]
        cnb_re = re.compile(r"\bcnb\b", re.I)
        for path in zero_cnb_files:
            self.assertNotRegex(path.read_text(encoding="utf-8"), cnb_re, f"Unexpected CNB mention in {path.relative_to(ROOT)}")

        # Chinese README: preserves full CNB + GitHub + Standalone Docker & Quick Apps onboarding
        zh_readme = ROOT / "README.zh-CN.md"
        zh_body = zh_readme.read_text()
        self.assertLess(zh_readme.stat().st_size, 8000)
        self.assertEqual(re.findall(r"^## Level (\d)", zh_body, re.M), ["0", "1", "2"])
        for word in [
            "https://clouddive.app",
            "https://clouddive.app/discord",
            "docs/quick-deploy.md",
            "docs/CONFIGURATION.md",
            "CLOUDDIVE_NOTIFY_WEBHOOK",
            "clouddive locale set",
            "clouddive init",
            "group-resource:rw",
            "启动 CloudDive 云桌面（临时体验直开）",
            "main/install.sh",
            "clouddive viewer --window",
        ]:
            self.assertIn(word, zh_body)
        zh_references = [ROOT / "docs" / (name + ".zh-CN.md")
                         for name in ("agent-recipes", "advanced-setup", "runtime", "reference")]
        for doc in zh_references:
            self.assertIn(str(doc.relative_to(ROOT)), zh_body)
        for doc in [zh_readme, *zh_references]:
            for link in re.findall(r"\]\((?!https?://)([^)]+)\)", doc.read_text()):
                self.assertTrue((doc.parent / link).exists(), f"{doc.name}: {link}")

    def test_missing_create_scope_accepts_existing_repo(self):
        self.mock_cnb()
        self.command("git", "init", "--bare", self.vault)
        out = self.command(sys.executable, CLI, "init", "--interactive",
                           stdin="1\n\n\n" + self.token + "\nhttps://cnb.cool/org/existing\n\n\n")
        self.assertIn("资源范围选", out)
        self.assertIn("缺少 group-resource:rw", out)
        self.assertIn("0 次网页粘贴", out)
        self.assertFalse(any(path.endswith("/-/repos") for path, _ in self.calls))

    def test_auto_create_up_falls_back_before_launch(self):
        self.mock_cnb()
        self.cli("init", "--repo", "org/existing", "--auto-create", "--non-interactive")
        self.anon = 200
        proc = subprocess.run([sys.executable, CLI, "up", "--profile", "new", "--json"],
                              env=self.env, capture_output=True, text=True, timeout=15)
        self.assertNotEqual(proc.returncode, 0)
        result = json.loads(proc.stdout)
        self.assertTrue(result["autoProvisioned"])
        self.assertTrue(result["needsSecretsPaste"])
        self.assertIn("SECURITY REFUSAL", result["secretsSyncNote"])
        self.assertNotIn(self.token, proc.stdout + proc.stderr)
        self.assertFalse(any("workspace/start" in path for path, _ in self.calls))

    def test_per_bot_scope(self):
        self.mock_cnb()
        self.cli("init", "--repo", "org/existing", "--non-interactive")
        self.cli("profile", "mode", "isolated", "--no-secrets-file")
        out = self.cli("profile", "init", "assistant", "--create-repo")
        self.assertEqual(out["secretsMode"], "per-bot")
        self.assertTrue(out["secretsSynced"])
        yaml = self.command("git", "--git-dir", self.vault, "show", "main:clouddive-assistant.yml")
        self.assertIn('allow_slugs: ["org/clouddive-assistant"]', yaml)
        self.assertNotIn("*", yaml)

    def mock_cnb(self):
        self.token = secrets.token_urlsafe()
        self.git = self.home / "git"
        self.vault = self.git / "org/secrets.git"
        self.anon = 403
        self.vis = "Private"
        self.create_status = 201
        self.secrets_get_override = None
        self.repo_meta_overrides = {}
        self.branches_overrides = {}
        self.calls = []
        case = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def reply(self, code, obj):
                self.send_response(code)
                self.end_headers()
                self.wfile.write(json.dumps(obj).encode())

            def do_GET(self):
                auth = self.headers.get("Authorization")
                case.calls.append((self.path, bool(auth)))
                if not auth:
                    return self.reply(case.anon, {})
                if auth != "Bearer " + case.token:
                    return self.reply(401, {})
                if self.path == "/user/token/introspect":
                    return self.reply(200, {"username": "test", "scopes": [
                        "repo-basic-info:r", "repo-code:rw", "repo-release:rw", "repo-cnb-trigger:rw",
                        "repo-cnb-detail:r", "repo-cnb-history:r", "account-engage:rw"]})
                if self.path.endswith("/-/git/branches"):
                    slug = self.path[1:-len("/-/git/branches")]
                    if slug in case.branches_overrides:
                        return self.reply(200, case.branches_overrides[slug])
                    return self.reply(404, {})
                if self.path == "/org/secrets" and case.secrets_get_override is not None:
                    code, body = case.secrets_get_override
                    return self.reply(code, body)
                if self.path == "/org/existing":
                    return self.reply(200, {"visibility_level": "Private"})
                slug = self.path.lstrip("/")
                if slug in case.repo_meta_overrides:
                    return self.reply(200, case.repo_meta_overrides[slug])
                if (case.git / (slug + ".git")).is_dir():
                    return self.reply(200, {"visibility_level": case.vis, "clone_url": "https://invalid.test/wrong"})
                self.reply(404, {})

            def do_POST(self):
                data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                case.calls.append((self.path, data))
                if self.path != "/org/-/repos" or case.create_status != 201:
                    return self.reply(case.create_status, {})
                case.command("git", "init", "--bare", case.git / "org" / (data["name"] + ".git"))
                self.reply(201, {"visibility_level": "Private", "path": f"org/{data['name']}"})

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.env.update(CLOUDDIVE_API_ENDPOINT=f"http://127.0.0.1:{server.server_port}",
                        CLOUDDIVE_CNB_GIT_BASE_URL=self.git.as_uri(), CNB_TOKEN=self.token)

    def test_default_auto_create_idempotence_and_profile(self):
        self.mock_cnb()
        args = ["init", "--backend", "cnb", "--repo", "org/desk", "--create-repo", "--auto-create"]
        result = self.cli(*args)
        self.assertTrue(result["secretsSynced"], result.get("secretsSyncNote"))
        self.assertFalse(result["needsSecretsPaste"])
        self.assertFalse(result["secretsSnippet"])
        self.assertIn(("/org/secrets", False), self.calls)
        self.assertIn(("/org/-/repos", {"name": "secrets", "visibility": "private"}), self.calls)
        shared = self.cfg / "shared-secrets.env"
        self.assertEqual(stat.S_IMODE(shared.stat().st_mode), 0o600)
        yaml = self.command("git", "--git-dir", self.vault, "show", "main:clouddive-bots.yml")
        self.assertIn('"org/clouddive-*", "org/desk"', yaml)
        for line in shared.read_text().splitlines():
            if "=" in line:
                value = line.split("=", 1)[1]
                self.assertIn(value, yaml)
                self.assertNotIn(value, json.dumps(result))
        self.assertIn("0 次网页粘贴", self.command(sys.executable, CLI, *args))
        self.assertTrue(self.cli("profile", "init", "bot", "--create-repo")["secretsSynced"])
        self.assertEqual(self.command("git", "--git-dir", self.vault, "rev-list", "--count", "main").strip(), "1")
        self.assertIn("/org/secrets/-/blob/main/clouddive-bots.yml",
                      self.command("git", "--git-dir", self.git / "org/clouddive-bot.git", "show", "main:.cnb.yml"))
        self.assertEqual(self.cli("setup", "--client", "cindy")["nextStep"], "clouddive doctor")

    def test_new_machine_preserves_remote_archive_key(self):
        self.mock_cnb()
        args = ["init", "--repo", "org/existing", "--non-interactive"]
        self.assertTrue(self.cli(*args)["secretsSynced"])
        show = ["git", "--git-dir", self.vault, "show", "main:clouddive-bots.yml"]
        original = self.command(*show)
        self.env["CLOUDDIVE_HOME"] = str(self.home / "new-machine")
        second = self.cli(*args)
        self.assertFalse(second["secretsSynced"])
        self.assertIn("archive key differs", second["secretsSyncNote"])
        self.assertEqual(original, self.command(*show))
        self.assertTrue(self.cli(*args, "--force")["secretsSynced"])
        self.assertNotEqual(original, self.command(*show))

    def test_merge_and_privacy_gate(self):
        self.mock_cnb()
        self.command("git", "init", "--bare", self.vault)
        work = self.home / "seed"
        self.command("git", "init", "-b", "main", work)
        (work / "nested").mkdir()
        path = work / "nested/demo.yml"
        keep = "# preserved\nOPENAI_API_KEY: placeholder\nGEMINI_API_KEY: another\n"
        path.write_text('allow_slugs: ["org/old"] # comment\n' + keep)
        self.command("git", "add", ".", cwd=work)
        self.command("git", "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "seed", cwd=work)
        self.command("git", "push", self.vault, "main", cwd=work)
        args = ["init", "--repo", "org/existing", "--non-interactive",
                "--secrets-file", "https://cnb.cool/org/secrets/-/blob/main/nested/demo.yml"]
        for self.vis, self.anon in [("Private", 200), ("Public", 403), ("Private", 500)]:
            result = self.cli(*args)
            self.assertFalse(result["secretsSynced"])
            self.assertTrue(result["needsSecretsPaste"])
            self.assertIn("SECURITY REFUSAL", result["secretsSyncNote"])
            self.assertEqual(path.read_text(), self.command("git", "--git-dir", self.vault, "show", "main:nested/demo.yml"))
        self.anon = 404
        result = self.cli(*args)
        self.assertTrue(result["secretsSynced"])
        merged = self.command("git", "--git-dir", self.vault, "show", "main:nested/demo.yml")
        for expected in (keep, "org/existing", "org/old", "org/clouddive-*", "# comment", "CLOUDDIVE_ARCHIVE_KEY"):
            self.assertIn(expected, merged)

    def test_permission_fallback_and_skip_verify(self):
        self.mock_cnb()
        self.create_status = 403
        args = ["init", "--repo", "org/existing", "--generate-keys", "--non-interactive"]
        result = self.cli(*args, "--secrets-repo", "org/vault")
        self.assertIn("group-resource:rw", result["secretsSyncNote"])
        self.assertTrue(result["needsSecretsPaste"])
        self.assertIn("CLOUDDIVE_ARCHIVE_KEY", result["secretsSnippet"])
        self.assertIn("org/vault", result["secretsFileUrl"])
        self.calls.clear()
        self.cli(*args, "--skip-verify")
        self.assertEqual(self.calls, [])

    def test_cnb_secret_repo_errcode7_gives_actionable_hint(self):
        self.mock_cnb()
        self.secrets_get_override = (403, {"errcode": 7, "errmsg": "Secret repos do not support token access."})
        result = self.cli("init", "--repo", "org/existing", "--generate-keys", "--non-interactive")
        self.assertFalse(result["secretsSynced"])
        self.assertTrue(result["needsSecretsPaste"])
        self.assertTrue(result["secretsRepoTokenBlocked"])
        self.assertIn("errcode=7", result["secretsSyncNote"])
        self.assertIn("Do NOT re-run", result["secretsSyncNote"])
        self.assertIn("do NOT re-run `--create-repo`", result["nextStep"])

    def test_retry_reuses_aborted_empty_private_repo_instead_of_suffix_2(self):
        self.mock_cnb()
        # Simulate an aborted prior create: empty bare repo with matching CloudDive profile description and 0 branches
        self.command("git", "init", "--bare", self.git / "org/clouddive-retrybot.git")
        self.repo_meta_overrides["org/clouddive-retrybot"] = {
            "visibility_level": "Private",
            "description": "CloudDive isolated private desktop for profile 'retrybot'",
        }
        self.branches_overrides["org/clouddive-retrybot"] = []

        res = self.cli("init", "--backend", "cnb", "--create-repo", "--owner", "org", "--bot", "retrybot", "--non-interactive")
        self.assertEqual(res["repo"], "org/clouddive-retrybot")
        self.assertTrue(res.get("reusedEmptyRepo"))
        self.assertFalse(res.get("renamedDueToCollision"))
        self.assertFalse((self.git / "org/clouddive-retrybot-2.git").exists())

        # Now verify a non-empty repo (has main branch) still avoids collision and creates -2 for a fresh profile
        self.branches_overrides["org/clouddive-retrybot"] = [{"name": "main"}]
        self.env["CLOUDDIVE_HOME"] = str(self.home / "fresh-home")
        res2 = self.cli("init", "--backend", "cnb", "--create-repo", "--owner", "org", "--bot", "retrybot", "--non-interactive")
        self.assertEqual(res2["repo"], "org/clouddive-retrybot-2")
        self.assertTrue(res2.get("renamedDueToCollision"))
        self.assertFalse(res2.get("reusedEmptyRepo"))


if __name__ == "__main__":
    unittest.main()
