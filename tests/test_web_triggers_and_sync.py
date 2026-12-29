#!/usr/bin/env python3
"""Tests for CNB Web Trigger YAML schemas, anchor-safe patching, multi-file bootstrap, and `profile sync-triggers`."""

import http.server
import importlib.machinery
import importlib.util
import json
import os
import shutil
import socketserver
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

import yaml

REPO_ROOT = Path(__file__).resolve().parent.parent
CLI_PATH = REPO_ROOT / "cli" / "clouddive"


def _load_cli_module():
    loader = importlib.machinery.SourceFileLoader("clouddive_cli_triggers_test", str(CLI_PATH))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def _collect_input_keys(inputs_groups):
    keys = {}
    for grp in inputs_groups:
        assert isinstance(grp, dict), f"Expected group object, got {type(grp)}"
        assert "name" in grp and "collapsed" in grp and isinstance(grp.get("inputs"), dict)
        for k, spec in grp["inputs"].items():
            keys[k] = spec
    return keys


class TestCnbWebTriggersAndSync(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cli = _load_cli_module()

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="clouddive-triggers-test-")

    def tearDown(self):
        self.tmp.cleanup()

    def _isolated_env(self, home_dir, extra=None):
        env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": str(home_dir),
            "CLOUDDIVE_HOME": str(home_dir / ".config" / "clouddive"),
            "CLOUDDIVE_DISABLE_GIT_CREDENTIAL": "1",
        }
        if extra:
            env.update(extra)
        return env

    def test_mcp_tool_count_contract_unchanged(self):
        self.assertEqual(len(self.cli.MCP_TOOLS), 18)

    def test_root_and_template_yaml_schemas_and_anchors(self):
        # 1. Root .cnb.yml
        root_cnb = yaml.safe_load((REPO_ROOT / ".cnb.yml").read_text("utf-8"))
        self.assertIn("main", root_cnb)
        main_cfg = root_cnb["main"]
        self.assertIn("push", main_cfg)
        self.assertEqual(main_cfg["web_trigger_build_image"], main_cfg["push"])
        self.assertEqual(main_cfg["api_trigger_clouddive_demo"], main_cfg["web_trigger_clouddive_demo"])

        demo = main_cfg["web_trigger_clouddive_demo"][0]
        self.assertEqual(demo["runner"]["cpus"], "$CLOUDDIVE_RUNNER_CPUS")
        self.assertEqual(demo["docker"]["image"], "$CLOUDDIVE_IMAGE")
        vs_opt = demo["services"][0]["options"]
        self.assertIs(vs_opt["onlyPreview"], True)
        self.assertIn("/usr/local/bin/clouddive-boot", vs_opt["launch"])
        self.assertEqual(vs_opt["keepAliveTimeout"], "${CLOUDDIVE_KEEP_ALIVE}")
        self.assertEqual(demo["env"]["CLOUDDIVE_EPHEMERAL"], "1")
        self.assertEqual(demo["env"]["CLOUDDIVE_DEMO_AUTO_CLAIM"], "1")
        self.assertEqual(demo["env"]["CLOUDDIVE_PORT"], "8686")
        self.assertEqual(demo["env"]["CLOUDDIVE_IDLE_TIMEOUT_MS"], "auto")
        # verify-image must assert CNB/IDE credential stripping
        verify_script = main_cfg["push"][0]["stages"][1]["script"]
        self.assertIn("ACC_PRODUCT_CONFIG_V2", verify_script)
        self.assertIn("CODEBUDDY_TOKEN", verify_script)
        self.assertIn("/viewer/demo-claim", verify_script)
        self.assertIn("/viewer/chat/models", verify_script)
        # Token validation stage must allow blank token (auto-gen + 0-click claim) and enforce >=16 when custom
        stage_script = demo["stages"][0]["script"]
        self.assertIn("CLOUDDIVE_API_TOKEN", stage_script)
        self.assertIn("-lt 16", stage_script)
        self.assertNotIn("echo \"$CLOUDDIVE_API_TOKEN\"", stage_script)
        # Run validate-demo-token script directly under POSIX /bin/sh against empty, short, and valid custom tokens
        self.assertNotIn("pipefail", stage_script)
        empty_val = subprocess.run(["/bin/sh", "-c", stage_script], env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "CLOUDDIVE_API_TOKEN": ""}, capture_output=True, text=True)
        self.assertEqual(empty_val.returncode, 0, empty_val.stderr)
        short_val = subprocess.run(["/bin/sh", "-c", stage_script], env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "CLOUDDIVE_API_TOKEN": "too-short-123"}, capture_output=True, text=True)
        self.assertEqual(short_val.returncode, 1)
        self.assertNotIn("too-short-123", short_val.stdout + short_val.stderr)
        custom_tok = "custom-valid-demo-token-0123456789"
        custom_val = subprocess.run(["/bin/sh", "-c", stage_script], env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "CLOUDDIVE_API_TOKEN": custom_tok}, capture_output=True, text=True)
        self.assertEqual(custom_val.returncode, 0, custom_val.stderr)
        self.assertNotIn(custom_tok, custom_val.stdout + custom_val.stderr)

        # 2. Root .cnb/web_trigger.yml
        root_wt = yaml.safe_load((REPO_ROOT / ".cnb" / "web_trigger.yml").read_text("utf-8"))
        self.assertEqual(root_wt["branch"][0]["reg"], "^main$")
        btns = root_wt["branch"][0]["buttons"]
        self.assertEqual(len(btns), 2)
        for btn in btns:
            self.assertEqual(btn["permissions"]["roles"], ["owner", "master", "developer"])

        demo_btn, build_btn = btns[0], btns[1]
        self.assertEqual(demo_btn["event"], "web_trigger_clouddive_demo")
        self.assertIs(demo_btn["openWorkspace"], True)
        self.assertEqual(demo_btn["groupName"], "CloudDive 云桌面")
        self.assertEqual(len(demo_btn["inputs"]), 4)
        self.assertIs(demo_btn["inputs"][0]["collapsed"], False)
        for grp in demo_btn["inputs"][1:]:
            self.assertIs(grp["collapsed"], True)
        demo_keys = _collect_input_keys(demo_btn["inputs"])
        self.assertIs(demo_keys["CLOUDDIVE_API_TOKEN"]["required"], False)
        self.assertEqual(demo_keys["CLOUDDIVE_API_TOKEN"]["default"], "")
        self.assertIn("留空", demo_keys["CLOUDDIVE_API_TOKEN"]["name"])
        self.assertIn("32 位", demo_keys["CLOUDDIVE_API_TOKEN"]["description"])
        self.assertEqual(demo_keys["CLOUDDIVE_RUNNER_CPUS"]["default"], "4")
        self.assertEqual(demo_keys["CLOUDDIVE_RESOLUTION"]["default"], "1920x1080")
        demo_res_vals = [opt["value"] for opt in demo_keys["CLOUDDIVE_RESOLUTION"]["options"]]
        self.assertIn("1920x1080", demo_res_vals)
        self.assertIn("1280x800", demo_res_vals)
        self.assertEqual(demo_keys["CLOUDDIVE_KEEP_ALIVE"]["default"], "1h")
        for expected_k in (
            "CLOUDDIVE_AUTO_OVERLAY",
            "CLOUDDIVE_AUTO_RETURN_MS",
            "CLOUDDIVE_IDLE_SHUTDOWN",
            "CLOUDDIVE_LIVE_DEBUG",
            "CLOUDDIVE_LANG",
            "CLOUDDIVE_TZ",
            "CLOUDDIVE_AUDIO",
            "CLOUDDIVE_HIDE_DOCK",
            "CLOUDDIVE_PROXY",
            "CLOUDDIVE_START_URL",
            "CLOUDDIVE_DROP_PRIVILEGES",
            "CLOUDDIVE_DISPLAY_BACKEND",
            "CLOUDDIVE_IMAGE",
        ):
            self.assertIn(expected_k, demo_keys)

        self.assertEqual(build_btn["event"], "web_trigger_build_image")
        self.assertEqual(build_btn["groupName"], "CloudDive 镜像")
        self.assertNotIn("openWorkspace", build_btn)

        # 3. Root .cnb/api_trigger.yml
        root_at = yaml.safe_load((REPO_ROOT / ".cnb" / "api_trigger.yml").read_text("utf-8"))
        self.assertEqual(root_at["triggers"][0]["event"], "api_trigger_clouddive_demo")

        # 4. Template template/.cnb.yml (MUST NEVER enable CLOUDDIVE_DEMO_AUTO_CLAIM)
        tpl_cnb_raw = (REPO_ROOT / "template" / ".cnb.yml").read_text("utf-8")
        self.assertNotIn("CLOUDDIVE_DEMO_AUTO_CLAIM", tpl_cnb_raw)
        self.assertNotIn("CLOUDDIVE_DEMO_CLAIM_ARMED", tpl_cnb_raw)
        self.assertIn("imports: &clouddive_imports", tpl_cnb_raw)
        tpl_cnb = yaml.safe_load(tpl_cnb_raw)
        base_imports = tpl_cnb["$"]["vscode"][0]["imports"]
        self.assertIsInstance(base_imports, list)
        self.assertEqual(len(base_imports), 1)
        prev = tpl_cnb["main"]["web_trigger_clouddive_preview"][0]
        full = tpl_cnb["main"]["web_trigger_clouddive_full"][0]
        self.assertEqual(tpl_cnb["main"]["api_trigger_clouddive_preview"], tpl_cnb["main"]["web_trigger_clouddive_preview"])
        self.assertEqual(tpl_cnb["main"]["api_trigger_clouddive_full"], tpl_cnb["main"]["web_trigger_clouddive_full"])
        self.assertEqual(prev["imports"], base_imports)
        self.assertEqual(full["imports"], base_imports)
        self.assertIs(prev["services"][0]["options"]["onlyPreview"], True)
        self.assertEqual(prev["env"]["CLOUDDIVE_PORT"], "8686")
        self.assertEqual(prev["endStages"][0]["name"], "fallback-save-state")
        self.assertEqual(full["env"]["CLOUDDIVE_PORT"], "18866")
        self.assertTrue(any(s.get("type") == "vscode:go" for s in full["stages"]))
        self.assertEqual(full["endStages"][0]["name"], "fallback-save-state")

        # 5. Template template/.cnb/web_trigger.yml
        tpl_wt_raw = (REPO_ROOT / "template" / ".cnb" / "web_trigger.yml").read_text("utf-8")
        self.assertNotIn("CLOUDDIVE_DEMO_AUTO_CLAIM", tpl_wt_raw)
        tpl_wt = yaml.safe_load(tpl_wt_raw)
        self.assertEqual(tpl_wt["branch"][0]["reg"], "^main$")
        t_btns = tpl_wt["branch"][0]["buttons"]
        self.assertEqual([b["event"] for b in t_btns], ["web_trigger_clouddive_preview", "web_trigger_clouddive_full"])
        for btn in t_btns:
            self.assertEqual(btn["permissions"]["roles"], ["owner", "master", "developer"])
            self.assertIs(btn["openWorkspace"], True)
            self.assertEqual(btn["groupName"], "CloudDive 云桌面")
            self.assertEqual(len(btn["inputs"]), 4)
            self.assertIs(btn["inputs"][0]["collapsed"], False)
            keys = _collect_input_keys(btn["inputs"])
            self.assertNotIn("CLOUDDIVE_API_TOKEN", keys, "Private template must NEVER expose CLOUDDIVE_API_TOKEN input")
            self.assertEqual(keys["CLOUDDIVE_EPHEMERAL"]["default"], "0")
            self.assertEqual(keys["CLOUDDIVE_KEEP_ALIVE"]["default"], "30m")
            self.assertEqual(keys["CLOUDDIVE_CHAT_PROVIDER"]["default"], "auto")
            self.assertEqual(
                [item["value"] for item in keys["CLOUDDIVE_CHAT_PROVIDER"]["options"]],
                ["auto", "qwen", "deepseek", "ark", "zhipu", "openai", "gemini", "openrouter", "cnb"],
            )
            self.assertEqual(keys["CLOUDDIVE_LIVE_PROVIDER"]["default"], "auto")
            self.assertEqual(len(keys["CLOUDDIVE_LIVE_PROVIDER"]["options"]), 6)  # auto + 5 providers
            self.assertIn("CLOUDDIVE_CHAT_MODEL", keys)
            self.assertIn("CLOUDDIVE_START_URL", keys)

        # 6. Template template/.cnb/api_trigger.yml
        tpl_at_raw = (REPO_ROOT / "template" / ".cnb" / "api_trigger.yml").read_text("utf-8")
        self.assertNotIn("CLOUDDIVE_DEMO_AUTO_CLAIM", tpl_at_raw)
        tpl_at = yaml.safe_load(tpl_at_raw)
        self.assertEqual(
            [t["event"] for t in tpl_at["triggers"]],
            ["api_trigger_clouddive_preview", "api_trigger_clouddive_full"],
        )
        for trig in tpl_at["triggers"]:
            self.assertNotIn("CLOUDDIVE_API_TOKEN", trig["env"])

    def test_cnb_build_image_enables_buildkit_inline_cache(self):
        root_cnb = yaml.safe_load((REPO_ROOT / ".cnb.yml").read_text("utf-8"))
        for trigger_name in ("push", "web_trigger_build_image"):
            stages = root_cnb["main"][trigger_name][0]["stages"]
            build_stage = next((s for s in stages if s.get("name") == "build-image"), None)
            self.assertIsNotNone(build_stage, f"{trigger_name} missing build-image stage")
            script = build_stage["script"]
            self.assertIn("export DOCKER_BUILDKIT=1", script)
            self.assertIn('docker pull "$IMAGE_LATEST" || true', script)
            self.assertIn("--build-arg BUILDKIT_INLINE_CACHE=1", script)
            self.assertIn('--cache-from "$IMAGE_LATEST"', script)
            self.assertIn("--platform linux/amd64", script)
            self.assertIn("CLOUDDIVE_IMAGE_SHA=", script)
            self.assertIn("CLOUDDIVE_BUILT_AT=", script)
            self.assertIn('-t "$IMAGE_LATEST"', script)
            self.assertIn('-t "$IMAGE_SHA"', script)
            self.assertLess(
                script.index('docker pull "$IMAGE_LATEST" || true'),
                script.index("docker build"),
                "docker pull cache warm-up must run before docker build",
            )

    def test_cnb_validate_demo_token_and_clouddive_image_scripts_posix_sh(self):
        root_cnb = yaml.safe_load((REPO_ROOT / ".cnb.yml").read_text("utf-8"))
        tpl_cnb = yaml.safe_load((REPO_ROOT / "template" / ".cnb.yml").read_text("utf-8"))

        demo_stage = root_cnb["main"]["web_trigger_clouddive_demo"][0]["stages"][0]
        self.assertEqual(demo_stage["name"], "validate-demo-token")
        script = demo_stage["script"]
        self.assertNotIn("pipefail", script)
        self.assertNotIn("[:space:]", script)

        shells = ["/bin/sh"]
        dash_path = shutil.which("dash")
        if dash_path and dash_path not in shells:
            shells.append(dash_path)

        base_env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin")}
        for sh in shells:
            # 1. Syntax check (`sh -n`)
            syn = subprocess.run([sh, "-n"], input=script, capture_output=True, text=True)
            self.assertEqual(syn.returncode, 0, f"{sh} -n failed: {syn.stderr}")

            # 2. Empty / unset / whitespace-only token -> exit 0
            for label, extra in (
                ("unset", {}),
                ("empty", {"CLOUDDIVE_API_TOKEN": ""}),
                ("whitespace-only", {"CLOUDDIVE_API_TOKEN": "  \t\r\n  "}),
            ):
                env = dict(base_env, **extra)
                res = subprocess.run([sh, "-c", script], env=env, capture_output=True, text=True)
                self.assertEqual(res.returncode, 0, f"{sh} ({label}) failed: {res.stderr}")
                self.assertIn("auto-generate", res.stdout)

            # 3. Short token (<16 chars after trim) -> exit 1, clear stderr, no plaintext leak
            for short_tok in ("too-short-123", "   123456789012345   ", "\tspace-short\r\n"):
                res = subprocess.run(
                    [sh, "-c", script],
                    env=dict(base_env, CLOUDDIVE_API_TOKEN=short_tok),
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(res.returncode, 1, f"{sh} short token {short_tok!r} expected rc=1, got {res.returncode}")
                self.assertIn("at least 16 characters", res.stderr)
                self.assertNotIn(short_tok.strip(), res.stdout + res.stderr)

            # 4. Valid >=16 token (including whitespace padding & dash-tricky chars) -> exit 0, no plaintext leak
            for valid_tok in (
                "custom-valid-demo-token-0123456789",
                "  space123456789012  ",
                " \t-n_token_with_16ch\r\n ",
            ):
                res = subprocess.run(
                    [sh, "-c", script],
                    env=dict(base_env, CLOUDDIVE_API_TOKEN=valid_tok),
                    capture_output=True,
                    text=True,
                )
                self.assertEqual(res.returncode, 0, f"{sh} valid token failed: {res.stderr}")
                self.assertIn("verified", res.stdout)
                self.assertNotIn(valid_tok.strip(), res.stdout + res.stderr)

        # Audit all stages/endStages running inside clouddive image across .cnb.yml & template/.cnb.yml
        clouddive_pipelines = [
            (".cnb.yml:web_trigger_clouddive_demo", root_cnb["main"]["web_trigger_clouddive_demo"][0]),
            ("template/.cnb.yml:$.vscode", tpl_cnb["$"]["vscode"][0]),
            ("template/.cnb.yml:web_trigger_clouddive_preview", tpl_cnb["main"]["web_trigger_clouddive_preview"][0]),
            ("template/.cnb.yml:web_trigger_clouddive_full", tpl_cnb["main"]["web_trigger_clouddive_full"][0]),
        ]
        for label, pipeline in clouddive_pipelines:
            for key in ("stages", "endStages"):
                for st in pipeline.get(key, []):
                    st_script = st.get("script")
                    if not st_script:
                        continue
                    self.assertNotIn("pipefail", st_script, f"{label} {key}/{st.get('name')} contains bashism pipefail")
                    for sh in shells:
                        syn = subprocess.run([sh, "-n"], input=st_script, capture_output=True, text=True)
                        self.assertEqual(syn.returncode, 0, f"{sh} -n failed for {label} {key}/{st.get('name')}: {syn.stderr}")

    def test_fallback_templates_hygiene_and_renderers(self):
        for attr in (
            "_FALLBACK_CNB_YML_TEMPLATE",
            "_FALLBACK_CNB_WEB_TRIGGER_YML_TEMPLATE",
            "_FALLBACK_CNB_API_TRIGGER_YML_TEMPLATE",
        ):
            val = getattr(self.cli, attr)
            self.assertNotIn("yuwen-gueen", val, f"{attr} must not hardcode official org")
            self.assertNotIn("CLOUDDIVE_DEMO_AUTO_CLAIM", val, f"{attr} must NEVER enable demo auto-claim")
            self.assertNotIn("CLOUDDIVE_DEMO_CLAIM_ARMED", val, f"{attr} must NEVER arm demo claim")

        custom_img = "docker.cnb.cool/custom-org/clouddive:v2"
        no_tpl_root = Path(self.tmp.name) / "no-template-root"
        no_tpl_root.mkdir(parents=True, exist_ok=True)
        for root_override in (REPO_ROOT, no_tpl_root):
            with mock.patch.object(self.cli, "REPO_ROOT", root_override):
                cnb_txt = self.cli.render_cnb_bootstrap_yaml(
                    image=custom_img,
                    secrets_file_url="https://cnb.cool/custom-org/secrets/-/blob/main/clouddive.yml",
                    port="19999",
                    state_tag="my-state",
                    cpus=8,
                    resolution="1920x1200",
                )
                wt_txt = self.cli.render_cnb_web_trigger_yml(image=custom_img)
                at_txt = self.cli.render_cnb_api_trigger_yml(image=custom_img)

            cnb_doc = yaml.safe_load(cnb_txt)
            self.assertEqual(cnb_doc["$"]["vscode"][0]["runner"]["cpus"], 8)
            self.assertEqual(cnb_doc["$"]["vscode"][0]["docker"]["image"], custom_img)
            self.assertEqual(cnb_doc["$"]["vscode"][0]["env"]["CLOUDDIVE_PORT"], "19999")
            self.assertEqual(cnb_doc["$"]["vscode"][0]["env"]["CLOUDDIVE_STATE_TAG"], "my-state")
            self.assertEqual(cnb_doc["$"]["vscode"][0]["env"]["CLOUDDIVE_RESOLUTION"], "1920x1200")
            self.assertEqual(cnb_doc["main"]["web_trigger_clouddive_preview"][0]["env"]["CLOUDDIVE_PORT"], "8686")
            self.assertEqual(cnb_doc["main"]["web_trigger_clouddive_preview"][0]["env"]["CLOUDDIVE_STATE_TAG"], "my-state")
            self.assertEqual(cnb_doc["main"]["web_trigger_clouddive_full"][0]["env"]["CLOUDDIVE_PORT"], "19999")
            self.assertEqual(cnb_doc["main"]["web_trigger_clouddive_full"][0]["env"]["CLOUDDIVE_STATE_TAG"], "my-state")

            wt_doc = yaml.safe_load(wt_txt)
            for btn in wt_doc["branch"][0]["buttons"]:
                keys = _collect_input_keys(btn["inputs"])
                self.assertEqual(keys["CLOUDDIVE_IMAGE"]["default"], custom_img)

            at_doc = yaml.safe_load(at_txt)
            for trig in at_doc["triggers"]:
                self.assertEqual(trig["env"]["CLOUDDIVE_IMAGE"], custom_img)

    def test_patch_cnb_yml_imports_preserves_anchor(self):
        imp1 = "https://cnb.cool/acme/secrets/-/blob/main/clouddive.yml"
        imp2 = "https://cnb.cool/acme/secrets/-/blob/main/clouddive-chat-bot.yml"
        base = self.cli.render_cnb_bootstrap_yaml(secrets_file_url=imp1)
        updated, changed = self.cli.patch_cnb_yml_imports(base, imp2)
        self.assertTrue(changed)
        self.assertIn("imports: &clouddive_imports\n", updated)
        doc = yaml.safe_load(updated)
        self.assertEqual(doc["$"]["vscode"][0]["imports"], [imp1, imp2])
        self.assertEqual(doc["main"]["web_trigger_clouddive_preview"][0]["imports"], [imp1, imp2])
        self.assertEqual(doc["main"]["web_trigger_clouddive_full"][0]["imports"], [imp1, imp2])

        # Idempotent
        again, changed2 = self.cli.patch_cnb_yml_imports(updated, imp2)
        self.assertFalse(changed2)
        self.assertEqual(again, updated)

        # Single-string and flow-list with anchor
        for variant in (
            f"$:\n  vscode:\n    - imports: &clouddive_imports {imp1}\nmain:\n  web_trigger_x:\n    - imports: *clouddive_imports\n",
            f"$:\n  vscode:\n    - imports: &clouddive_imports [{imp1}]\nmain:\n  web_trigger_x:\n    - imports: *clouddive_imports\n",
        ):
            res, ch = self.cli.patch_cnb_yml_imports(variant, imp2)
            self.assertTrue(ch)
            self.assertIn("imports: &clouddive_imports\n", res)
            parsed = yaml.safe_load(res)
            self.assertEqual(parsed["main"]["web_trigger_x"][0]["imports"], [imp1, imp2])

    def test_patch_cnb_yml_web_triggers_lossless_and_idempotent(self):
        legacy_yml = (
            "# User custom header comment\n"
            "$:\n"
            "  vscode:\n"
            "    - runner:\n"
            "        cpus: 8  # keep my 8c\n"
            "      docker:\n"
            "        image: docker.cnb.cool/my-org/custom-clouddive:v3\n"
            "      imports:\n"
            "        - https://cnb.cool/my-org/secrets/-/blob/main/clouddive-bots.yml\n"
            "      env:\n"
            '        CLOUDDIVE_PORT: "18866"\n'
            '        CLOUDDIVE_STATE_TAG: "custom-store"\n'
            '        MY_CUSTOM_FLAG: "keep-me"\n'
            "      stages:\n"
            "        - name: boot-clouddive\n"
            "          script: bash /opt/clouddive/runtime/boot.sh\n"
            "\n"
            "main:\n"
            "  push:\n"
            "    - name: my-custom-ci\n"
            "      stages:\n"
            "        - name: test\n"
            "          script: echo ok\n"
        )
        patched, changed = self.cli.patch_cnb_yml_web_triggers(legacy_yml)
        self.assertTrue(changed)
        self.assertIn("# User custom header comment", patched)
        self.assertIn("# keep my 8c", patched)
        self.assertIn("imports: &clouddive_imports", patched)

        doc = yaml.safe_load(patched)
        self.assertEqual(doc["$"]["vscode"][0]["runner"]["cpus"], 8)
        self.assertEqual(doc["$"]["vscode"][0]["docker"]["image"], "docker.cnb.cool/my-org/custom-clouddive:v3")
        self.assertEqual(doc["$"]["vscode"][0]["env"]["MY_CUSTOM_FLAG"], "keep-me")
        # User's existing main.push preserved intact
        self.assertEqual(doc["main"]["push"][0]["name"], "my-custom-ci")
        # Managed triggers inherit imports & state_tag
        prev = doc["main"]["web_trigger_clouddive_preview"][0]
        full = doc["main"]["web_trigger_clouddive_full"][0]
        self.assertEqual(prev["imports"], ["https://cnb.cool/my-org/secrets/-/blob/main/clouddive-bots.yml"])
        self.assertEqual(prev["env"]["CLOUDDIVE_PORT"], "8686")
        self.assertEqual(prev["env"]["CLOUDDIVE_STATE_TAG"], "custom-store")
        self.assertEqual(full["env"]["CLOUDDIVE_PORT"], "18866")
        self.assertEqual(full["env"]["CLOUDDIVE_STATE_TAG"], "custom-store")

        # Second call is a complete no-op
        patched2, changed2 = self.cli.patch_cnb_yml_web_triggers(patched)
        self.assertFalse(changed2)
        self.assertEqual(patched2, patched)

        # Works cleanly when `imports:` is absent (no undefined alias emitted)
        no_imp = "$:\n  vscode:\n    - runner:\n        cpus: 4\n      docker:\n        image: img:1\n"
        no_imp_out, ch_no = self.cli.patch_cnb_yml_web_triggers(no_imp)
        self.assertTrue(ch_no)
        self.assertNotIn("*clouddive_imports", no_imp_out)
        parsed_no_imp = yaml.safe_load(no_imp_out)
        self.assertNotIn("imports", parsed_no_imp["main"]["web_trigger_clouddive_preview"][0])

    def test_bootstrap_single_commit_and_profile_sync_triggers_e2e(self):
        bare_root = Path(self.tmp.name) / "bare"
        bare_root.mkdir(parents=True, exist_ok=True)
        repos_meta = {}

        def make_bare(slug):
            p = bare_root / f"{slug}.git"
            p.parent.mkdir(parents=True, exist_ok=True)
            subprocess.run(["git", "init", "--bare", str(p)], check=True, capture_output=True)
            return p

        # Prepare a legacy private repo (has old .cnb.yml, missing .cnb/web_trigger.yml & .cnb/api_trigger.yml)
        legacy_slug = "demo-org/clouddive-legacy"
        legacy_bare = make_bare(legacy_slug)
        seed = Path(self.tmp.name) / "seed-legacy"
        subprocess.run(["git", "clone", f"file://{legacy_bare}", str(seed)], check=True, capture_output=True)
        subprocess.run(["git", "checkout", "-B", "main"], cwd=seed, check=True, capture_output=True)
        (seed / ".cnb.yml").write_text(
            "$:\n"
            "  vscode:\n"
            "    - runner:\n"
            "        cpus: 16\n"
            "      docker:\n"
            "        image: docker.cnb.cool/demo-org/my-custom-desk:latest\n"
            "      imports:\n"
            "        - https://cnb.cool/demo-org/secrets/-/blob/main/clouddive.yml\n"
            "      env:\n"
            '        CLOUDDIVE_PORT: "18866"\n'
            '        CLOUDDIVE_STATE_TAG: "state-store"\n'
            '        EXTRA_KEEP: "yes"\n',
            encoding="utf-8",
        )
        subprocess.run(["git", "add", ".cnb.yml"], cwd=seed, check=True, capture_output=True)
        subprocess.run(
            ["git", "-c", "commit.gpgsign=false", "-c", "user.name=T", "-c", "user.email=t@local", "commit", "-m", "init"],
            cwd=seed, check=True, capture_output=True,
        )
        subprocess.run(["git", "push", "-u", "origin", "main"], cwd=seed, check=True, capture_output=True)
        repos_meta[legacy_slug] = {"visibility_level": "Private", "git_url": f"file://{legacy_bare}"}

        # Public repo (MUST be refused by strict private repo gate)
        public_slug = "demo-org/clouddive-public"
        repos_meta[public_slug] = {"visibility_level": "Public"}

        class MockCnbHandler(http.server.BaseHTTPRequestHandler):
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
                path = self.path.split("?", 1)[0]
                if "/-/git/contents/" in path:
                    self._send(200, {"type": "empty", "name": "", "path": "", "sha": ""})
                    return
                slug = path.lstrip("/")
                if slug in repos_meta:
                    self._send(200, repos_meta[slug])
                    return
                self._send(404, {"message": "not found"})

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8") or "{}") if length else {}
                if self.path.endswith("/-/repos"):
                    owner = self.path.lstrip("/")[:-len("/-/repos")]
                    slug = f"{owner}/{body['name']}"
                    bp = make_bare(slug)
                    meta = {"visibility_level": "Private", "git_url": f"file://{bp}"}
                    repos_meta[slug] = meta
                    self._send(201, meta)
                    return
                self._send(404, {"message": "not found"})

        srv = socketserver.TCPServer(("127.0.0.1", 0), MockCnbHandler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()

        try:
            api_base = f"http://127.0.0.1:{port}"
            env = self._isolated_env(
                Path(self.tmp.name) / "home",
                {"CLOUDDIVE_CNB_GIT_BASE_URL": f"file://{bare_root}"},
            )

            # A. New private CNB repo creation writes all 3 files in ONE single commit
            prov = self.cli.provision_cnb_private_repo(
                api_endpoint=api_base,
                cnb_token="tok-test-cnb",
                repo_slug="demo-org/clouddive-fresh",
                branch="main",
                image="docker.cnb.cool/demo-org/clouddive:latest",
                secrets_repo="demo-org/secrets",
                secrets_filename="clouddive-fresh.yml",
                env=env,
            )
            self.assertTrue(prov["repoCreated"])
            self.assertTrue(prov["bootstrapFileWritten"])
            self.assertTrue(prov["gitignoreWritten"])
            self.assertEqual(prov["gitignoreStatus"], "created")
            self.assertEqual(
                prov["bootstrapFiles"],
                [".cnb.yml", ".cnb/web_trigger.yml", ".cnb/api_trigger.yml", ".gitignore"],
            )
            fresh_bare = bare_root / "demo-org" / "clouddive-fresh.git"
            commit_cnt = int(subprocess.check_output(["git", "--git-dir", str(fresh_bare), "rev-list", "--count", "main"], text=True).strip())
            self.assertEqual(commit_cnt, 1, "Bootstrap must create all 4 files in a single commit")
            for rel in (".cnb.yml", ".cnb/web_trigger.yml", ".cnb/api_trigger.yml"):
                blob = subprocess.check_output(["git", "--git-dir", str(fresh_bare), "show", f"main:{rel}"], text=True)
                parsed = yaml.safe_load(blob)
                self.assertIsInstance(parsed, dict, rel)
            gi_blob = subprocess.check_output(["git", "--git-dir", str(fresh_bare), "show", "main:.gitignore"], text=True)
            self.assertIn("/.clouddive/", gi_blob.splitlines())
            self.assertNotIn(".clouddive/", [l.strip() for l in gi_blob.splitlines()])

            # B. `profile sync-triggers --dry-run --json` via subprocess on legacy private repo
            cfg_dir = Path(env["CLOUDDIVE_HOME"])
            cfg_dir.mkdir(parents=True, exist_ok=True)
            (cfg_dir / "config.env").write_text(
                f"CLOUDDIVE_BACKEND=cnb\nCLOUDDIVE_REPO={legacy_slug}\nCLOUDDIVE_API_ENDPOINT={api_base}\nCLOUDDIVE_BRANCH=main\n",
                encoding="utf-8",
            )
            (cfg_dir / "secrets.env").write_text(
                "CNB_TOKEN=tok-test-cnb\nCLOUDDIVE_API_TOKEN=0123456789abcdef0123456789abcdef\n",
                encoding="utf-8",
            )
            os.chmod(cfg_dir / "secrets.env", 0o600)

            def _legacy_commits():
                return int(subprocess.check_output(["git", "--git-dir", str(legacy_bare), "rev-list", "--count", "main"], text=True).strip())

            self.assertEqual(_legacy_commits(), 1)
            dry_proc = subprocess.run(
                [sys.executable, str(CLI_PATH), "profile", "sync-triggers", "--dry-run", "--json"],
                env=env, capture_output=True, text=True, check=True,
            )
            dry_out = json.loads(dry_proc.stdout)
            self.assertTrue(dry_out["ok"])
            self.assertTrue(dry_out["dryRun"])
            self.assertFalse(dry_out["pushed"])
            self.assertTrue(dry_out["changed"])
            self.assertEqual(dry_out["image"], "docker.cnb.cool/demo-org/my-custom-desk:latest")
            self.assertEqual(dry_out["files"][".cnb.yml"]["action"], "update")
            self.assertEqual(dry_out["files"][".cnb/web_trigger.yml"]["action"], "create")
            self.assertEqual(dry_out["files"][".cnb/api_trigger.yml"]["action"], "create")
            self.assertEqual(_legacy_commits(), 1, "--dry-run must NOT commit or push")

            # C. Real `profile sync-triggers --json` applies cleanly in 1 commit, preserving custom settings
            apply_proc = subprocess.run(
                [sys.executable, str(CLI_PATH), "profile", "sync-triggers", "--json"],
                env=env, capture_output=True, text=True, check=True,
            )
            apply_out = json.loads(apply_proc.stdout)
            self.assertTrue(apply_out["ok"])
            self.assertFalse(apply_out["dryRun"])
            self.assertTrue(apply_out["pushed"])
            self.assertTrue(apply_out["changed"])
            self.assertEqual(_legacy_commits(), 2)

            synced_cnb = yaml.safe_load(subprocess.check_output(["git", "--git-dir", str(legacy_bare), "show", "main:.cnb.yml"], text=True))
            self.assertEqual(synced_cnb["$"]["vscode"][0]["runner"]["cpus"], 16)
            self.assertEqual(synced_cnb["$"]["vscode"][0]["env"]["EXTRA_KEEP"], "yes")
            self.assertEqual(synced_cnb["main"]["web_trigger_clouddive_preview"][0]["imports"], synced_cnb["$"]["vscode"][0]["imports"])
            synced_wt = yaml.safe_load(subprocess.check_output(["git", "--git-dir", str(legacy_bare), "show", "main:.cnb/web_trigger.yml"], text=True))
            wt_keys = _collect_input_keys(synced_wt["branch"][0]["buttons"][0]["inputs"])
            self.assertEqual(wt_keys["CLOUDDIVE_IMAGE"]["default"], "docker.cnb.cool/demo-org/my-custom-desk:latest")

            # D. Idempotent re-run pushes nothing
            noop_proc = subprocess.run(
                [sys.executable, str(CLI_PATH), "profile", "sync-triggers", "--json"],
                env=env, capture_output=True, text=True, check=True,
            )
            noop_out = json.loads(noop_proc.stdout)
            self.assertTrue(noop_out["ok"])
            self.assertFalse(noop_out["changed"])
            self.assertFalse(noop_out["pushed"])
            self.assertEqual(_legacy_commits(), 2)

            # E. Strict CNB private repo gate refuses Public repo even in --dry-run
            pub_proc = subprocess.run(
                [sys.executable, str(CLI_PATH), "profile", "sync-triggers", "--repo", public_slug, "--dry-run"],
                env=env, capture_output=True, text=True,
            )
            self.assertNotEqual(pub_proc.returncode, 0)
            self.assertIn("SECURITY REFUSAL", pub_proc.stderr)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_cnb_bootstrap_path_safety_dangling_symlink_and_existing_repo_no_gitignore_injection(self):
        bare_root = Path(self.tmp.name) / "bare-safety"
        bare_root.mkdir(parents=True, exist_ok=True)
        env = self._isolated_env(
            Path(self.tmp.name) / "home-safety",
            {"CLOUDDIVE_CNB_GIT_BASE_URL": f"file://{bare_root}"},
        )

        # 1. Generic bootstrap_cnb_repo_files does NOT globally inject .gitignore and NEVER overwrites
        #    existing regular files, directories, or dangling symlinks (internal or external targets).
        sym_bare = bare_root / "demo-org" / "sym-repo.git"
        sym_bare.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(["git", "init", "--bare", "-b", "main", str(sym_bare)], check=True, capture_output=True)
        seed = Path(self.tmp.name) / "seed-sym"
        subprocess.run(["git", "clone", str(sym_bare), str(seed)], check=True, capture_output=True)
        subprocess.run(["git", "config", "user.name", "Test"], cwd=seed, check=True)
        subprocess.run(["git", "config", "user.email", "test@example.local"], cwd=seed, check=True)
        os.symlink("/nonexistent/outside-target", seed / ".gitignore")
        os.symlink("./missing-local-target", seed / ".cnb.yml")
        (seed / "README.md").write_text("keep\n", encoding="utf-8")
        subprocess.run(["git", "add", ".gitignore", ".cnb.yml", "README.md"], cwd=seed, check=True)
        subprocess.run(["git", "commit", "-m", "seed dangling symlinks"], cwd=seed, check=True, capture_output=True)
        subprocess.run(["git", "push", "origin", "HEAD:main"], cwd=seed, check=True, capture_output=True)

        written = self.cli.bootstrap_cnb_repo_files(
            remote_url=f"file://{sym_bare}",
            cnb_token="tok-test-cnb",
            branch="main",
            files={
                ".gitignore": "should-not-overwrite\n",
                ".cnb.yml": "should-not-overwrite\n",
                "new-only.txt": "created-cleanly\n",
            },
            env=env,
        )
        self.assertEqual(written, ["new-only.txt"])
        self.assertEqual(
            subprocess.check_output(["git", "--git-dir", str(sym_bare), "show", "main:.gitignore"], text=True),
            "/nonexistent/outside-target",
        )
        self.assertEqual(
            subprocess.check_output(["git", "--git-dir", str(sym_bare), "show", "main:.cnb.yml"], text=True),
            "./missing-local-target",
        )
        # Unsafe traversal / .git target rejected
        with self.assertRaises(self.cli.CloudDiveError):
            self.cli.bootstrap_cnb_repo_files(
                remote_url=f"file://{sym_bare}",
                cnb_token="tok-test-cnb",
                branch="main",
                files={"../escape.txt": "bad"},
                env=env,
            )

        # 2. Existing private CNB repo without .cnb.yml receives .cnb.yml/triggers ONLY, NOT .gitignore!
        existing_bare = bare_root / "demo-org" / "existing-priv.git"
        subprocess.run(["git", "init", "--bare", "-b", "main", str(existing_bare)], check=True, capture_output=True)
        seed2 = Path(self.tmp.name) / "seed-existing"
        subprocess.run(["git", "clone", str(existing_bare), str(seed2)], check=True, capture_output=True)
        subprocess.run(["git", "config", "user.name", "Test"], cwd=seed2, check=True)
        subprocess.run(["git", "config", "user.email", "test@example.local"], cwd=seed2, check=True)
        (seed2 / "README.md").write_text("existing repo\n", encoding="utf-8")
        subprocess.run(["git", "add", "README.md"], cwd=seed2, check=True)
        subprocess.run(["git", "commit", "-m", "init"], cwd=seed2, check=True, capture_output=True)
        subprocess.run(["git", "push", "origin", "HEAD:main"], cwd=seed2, check=True, capture_output=True)

        class MockExistingCnb(http.server.BaseHTTPRequestHandler):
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
                path = self.path.split("?", 1)[0]
                if "/-/git/contents/" in path:
                    self._send(404, {"message": "not found"})
                    return
                if path == "/demo-org/existing-priv":
                    self._send(200, {"visibility_level": "Private", "git_url": f"file://{existing_bare}"})
                    return
                self._send(404, {"message": "not found"})

        srv = socketserver.TCPServer(("127.0.0.1", 0), MockExistingCnb)
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            prov_ex = self.cli.provision_cnb_private_repo(
                api_endpoint=f"http://127.0.0.1:{port}",
                cnb_token="tok-test-cnb",
                repo_slug="demo-org/existing-priv",
                branch="main",
                image="docker.cnb.cool/demo-org/clouddive:latest",
                secrets_repo="demo-org/secrets",
                secrets_filename="existing.yml",
                env=env,
            )
            self.assertFalse(prov_ex["repoCreated"])
            self.assertFalse(prov_ex["gitignoreWritten"])
            self.assertEqual(prov_ex["gitignoreStatus"], "skipped_existing_repo")
            self.assertEqual(
                prov_ex["bootstrapFiles"],
                [".cnb.yml", ".cnb/web_trigger.yml", ".cnb/api_trigger.yml"],
            )
            ls_tree = subprocess.check_output(
                ["git", "--git-dir", str(existing_bare), "ls-tree", "--name-only", "main"],
                text=True,
            ).splitlines()
            self.assertNotIn(".gitignore", ls_tree)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_cnb_p1_11_private_verification_and_decoupled_gitignore(self):
        bare_root = Path(self.tmp.name) / "bare-p111"
        bare_root.mkdir(parents=True, exist_ok=True)
        env = self._isolated_env(
            Path(self.tmp.name) / "home-p111",
            {"CLOUDDIVE_CNB_GIT_BASE_URL": f"file://{bare_root}"},
        )

        def make_bare(slug, with_cnb_yml=False):
            bp = bare_root / f"{slug}.git"
            bp.parent.mkdir(parents=True, exist_ok=True)
            subprocess.run(["git", "init", "--bare", "-b", "main", str(bp)], check=True, capture_output=True)
            if with_cnb_yml:
                seed = Path(self.tmp.name) / f"seed-{slug.replace('/', '-')}"
                subprocess.run(["git", "clone", str(bp), str(seed)], check=True, capture_output=True)
                subprocess.run(["git", "config", "user.name", "Test"], cwd=seed, check=True)
                subprocess.run(["git", "config", "user.email", "t@e.local"], cwd=seed, check=True)
                (seed / ".cnb.yml").write_text("# pre-existing\n", encoding="utf-8")
                subprocess.run(["git", "add", ".cnb.yml"], cwd=seed, check=True)
                subprocess.run(["git", "commit", "-m", "seed cnb.yml"], cwd=seed, check=True, capture_output=True)
                subprocess.run(["git", "push", "origin", "HEAD:main"], cwd=seed, check=True, capture_output=True)
            return bp

        post_responses = {}
        get_responses = {}
        get_after_post_counts = {}
        post_seen = set()
        contents_present = set()

        class MockP111Cnb(http.server.BaseHTTPRequestHandler):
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
                path = self.path.split("?", 1)[0]
                if "/-/git/contents/" in path:
                    slug, rel = path.lstrip("/").split("/-/git/contents/", 1)
                    if f"{slug}:{rel}" in contents_present:
                        self._send(200, {"type": "file", "name": rel, "path": rel, "sha": "abc"})
                    else:
                        self._send(404, {"message": "not found"})
                    return
                slug = path.lstrip("/")
                if slug in post_seen:
                    get_after_post_counts[slug] = get_after_post_counts.get(slug, 0) + 1
                    if slug in get_responses:
                        code, payload = get_responses[slug]
                        self._send(code, payload)
                        return
                self._send(404, {"message": "not found"})
            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8") or "{}") if length else {}
                if self.path.endswith("/-/repos"):
                    owner = self.path.lstrip("/")[:-len("/-/repos")]
                    slug = f"{owner}/{body['name']}"
                    post_seen.add(slug)
                    resp = post_responses.get(slug, (201, {}))
                    self._send(resp[0], resp[1])
                    return
                self._send(404, {"message": "not found"})

        srv = socketserver.TCPServer(("127.0.0.1", 0), MockP111Cnb)
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        api_base = f"http://127.0.0.1:{port}"
        try:
            # 1. POST 201 {} (empty object, no follow-up verification) -> MUST NOT write .gitignore!
            bp_empty = make_bare("demo-org/empty-meta")
            post_responses["demo-org/empty-meta"] = (201, {})
            contents_present.add("demo-org/empty-meta:.cnb.yml")
            prov_empty = self.cli.provision_cnb_private_repo(
                api_endpoint=api_base,
                cnb_token="tok-test-cnb",
                repo_slug="demo-org/empty-meta",
                branch="main",
                image="docker.cnb.cool/demo-org/clouddive:latest",
                secrets_repo="demo-org/secrets",
                secrets_filename="empty.yml",
                env=env,
            )
            self.assertTrue(prov_empty["repoCreated"])
            self.assertFalse(prov_empty["gitignoreWritten"])
            self.assertEqual(prov_empty["gitignoreStatus"], "skipped_unverified_private")
            self.assertEqual(
                subprocess.run(["git", "--git-dir", str(bp_empty), "rev-parse", "--verify", "main"], capture_output=True).returncode,
                128,
            )

            # 2. POST 201 {"visibility": "public"} -> MUST raise SECURITY REFUSAL!
            post_responses["demo-org/pub-vis"] = (201, {"visibility": "public", "path": "demo-org/pub-vis"})
            with self.assertRaises(self.cli.CloudDiveError) as ctx_pub:
                self.cli.provision_cnb_private_repo(
                    api_endpoint=api_base,
                    cnb_token="tok-test-cnb",
                    repo_slug="demo-org/pub-vis",
                    branch="main",
                    image="docker.cnb.cool/demo-org/clouddive:latest",
                    secrets_repo="demo-org/secrets",
                    secrets_filename="pub.yml",
                    env=env,
                )
            self.assertIn("SECURITY REFUSAL", str(ctx_pub.exception))

            # 3. Identity mismatch (wrong repo path returned, NO pre-seeded .cnb.yml!) ->
            #    MUST immediately raise SECURITY REFUSAL, 0 follow-up GET, 0 .cnb.yml, 0 .gitignore, 0 commits!
            bp_mm = make_bare("demo-org/mismatch-meta")
            post_responses["demo-org/mismatch-meta"] = (201, {"visibility_level": "Private", "path": "other-org/wrong-repo"})
            get_responses["demo-org/mismatch-meta"] = (200, {"visibility_level": "Private", "path": "demo-org/mismatch-meta"})
            with self.assertRaises(self.cli.CloudDiveError) as ctx_mm:
                self.cli.provision_cnb_private_repo(
                    api_endpoint=api_base,
                    cnb_token="tok-test-cnb",
                    repo_slug="demo-org/mismatch-meta",
                    branch="main",
                    image="docker.cnb.cool/demo-org/clouddive:latest",
                    secrets_repo="demo-org/secrets",
                    secrets_filename="mm.yml",
                    env=env,
                )
            self.assertIn("SECURITY REFUSAL", str(ctx_mm.exception))
            self.assertEqual(get_after_post_counts.get("demo-org/mismatch-meta", 0), 0, "Explicit conflict must NEVER whitewash via GET")
            self.assertEqual(
                subprocess.run(["git", "--git-dir", str(bp_mm), "rev-parse", "--verify", "main"], capture_output=True).returncode,
                128,
                "Identity conflict must write ZERO commits (.cnb.yml / triggers / .gitignore all blocked)",
            )

            # 4. Decoupled from .cnb.yml: verified new private CNB repo where .cnb.yml ALREADY exists
            #    STILL creates .gitignore cleanly without overwriting .cnb.yml!
            bp_dec = make_bare("demo-org/decoupled-gi", with_cnb_yml=True)
            post_responses["demo-org/decoupled-gi"] = (
                201,
                {"visibility_level": "Private", "path": "demo-org/decoupled-gi", "git_url": f"file://{bp_dec}"},
            )
            contents_present.add("demo-org/decoupled-gi:.cnb.yml")
            prov_dec = self.cli.provision_cnb_private_repo(
                api_endpoint=api_base,
                cnb_token="tok-test-cnb",
                repo_slug="demo-org/decoupled-gi",
                branch="main",
                image="docker.cnb.cool/demo-org/clouddive:latest",
                secrets_repo="demo-org/secrets",
                secrets_filename="dec.yml",
                env=env,
            )
            self.assertTrue(prov_dec["repoCreated"])
            self.assertFalse(prov_dec["bootstrapFileWritten"])
            self.assertTrue(prov_dec["gitignoreWritten"])
            self.assertEqual(prov_dec["gitignoreStatus"], "created")
            self.assertEqual(prov_dec["bootstrapFiles"], [".gitignore"])
            gi_blob = subprocess.check_output(["git", "--git-dir", str(bp_dec), "show", "main:.gitignore"], text=True)
            self.assertIn("/.clouddive/", gi_blob.splitlines())
            self.assertEqual(
                subprocess.check_output(["git", "--git-dir", str(bp_dec), "show", "main:.cnb.yml"], text=True),
                "# pre-existing\n",
            )

            # 5. P0-11: POST returns wrong git_url (file://other-org/wrong.git) + GET would return valid private path!
            #    NO pre-seeded .cnb.yml, NO CLOUDDIVE_CNB_GIT_BASE_URL ->
            #    MUST immediately raise SECURITY REFUSAL, 0 follow-up GET, 0 commits to BOTH wrong_bare AND target_bad_url_bare!
            env_no_base = self._isolated_env(Path(self.tmp.name) / "home-p011-nobase")
            wrong_bare = make_bare("other-org/wrong-dest")
            target_bad_url_bare = make_bare("demo-org/bad-post-url")
            post_responses["demo-org/bad-post-url"] = (
                201,
                {"visibility_level": "Private", "git_url": f"file://{wrong_bare}"},
            )
            get_responses["demo-org/bad-post-url"] = (
                200,
                {"visibility_level": "Private", "path": "demo-org/bad-post-url"},
            )
            with self.assertRaises(self.cli.CloudDiveError) as ctx_bad_url:
                self.cli.provision_cnb_private_repo(
                    api_endpoint=api_base,
                    cnb_token="tok-test-cnb",
                    repo_slug="demo-org/bad-post-url",
                    branch="main",
                    image="docker.cnb.cool/demo-org/clouddive:latest",
                    secrets_repo="demo-org/secrets",
                    secrets_filename="bad.yml",
                    env=env_no_base,
                )
            self.assertIn("SECURITY REFUSAL", str(ctx_bad_url.exception))
            self.assertEqual(get_after_post_counts.get("demo-org/bad-post-url", 0), 0, "Wrong git_url conflict must NOT call GET to whitewash")
            self.assertEqual(
                subprocess.run(["git", "--git-dir", str(wrong_bare), "rev-parse", "--verify", "main"], capture_output=True).returncode,
                128,
                "Wrong destination bare repo must receive ZERO commits",
            )
            self.assertEqual(
                subprocess.run(["git", "--git-dir", str(target_bad_url_bare), "rev-parse", "--verify", "main"], capture_output=True).returncode,
                128,
                "Conflicting target repo must ALSO receive ZERO commits (.cnb.yml / triggers / .gitignore all blocked)",
            )

            # 6. P0-11: POST returns incomplete {} (no conflict), follow-up GET confirms private + target git_url
            #    under explicit test CLOUDDIVE_CNB_GIT_BASE_URL -> writes .gitignore ONCE strictly to verified good_bare!
            good_bare = make_bare("demo-org/get-verified-desk", with_cnb_yml=True)
            post_responses["demo-org/get-verified-desk"] = (201, {})
            get_responses["demo-org/get-verified-desk"] = (
                200,
                {"visibility_level": "Private", "path": "demo-org/get-verified-desk", "git_url": f"file://{good_bare}"},
            )
            contents_present.add("demo-org/get-verified-desk:.cnb.yml")
            prov_gv = self.cli.provision_cnb_private_repo(
                api_endpoint=api_base,
                cnb_token="tok-test-cnb",
                repo_slug="demo-org/get-verified-desk",
                branch="main",
                image="docker.cnb.cool/demo-org/clouddive:latest",
                secrets_repo="demo-org/secrets",
                secrets_filename="gv.yml",
                env=env,
            )
            self.assertEqual(get_after_post_counts.get("demo-org/get-verified-desk", 0), 1)
            self.assertTrue(prov_gv["gitignoreWritten"])
            self.assertEqual(prov_gv["gitignoreStatus"], "created")
            self.assertEqual(
                int(subprocess.check_output(["git", "--git-dir", str(good_bare), "rev-list", "--count", "main"], text=True).strip()),
                2,
            )
            self.assertIn(
                "/.clouddive/",
                subprocess.check_output(["git", "--git-dir", str(good_bare), "show", "main:.gitignore"], text=True).splitlines(),
            )
            # Strict protocol/host/path validation: reject foreign ssh://, unconfigured file://, HTTPS->HTTP downgrade,
            # and foreign host while accepting matching https://cnb.cool/alice/desk.git!
            for bad_url in (
                "ssh://other.example/alice/desk.git",
                "git@other.example:alice/desk.git",
                "file:///other/alice/desk.git",
                "http://cnb.cool/alice/desk.git",
                "https://evil.example/alice/desk.git",
                "https://cnb.cool/extra/alice/desk.git",
            ):
                self.assertFalse(
                    self.cli._repo_url_matches_trusted_source(
                        bad_url, "alice/desk", api_endpoint="https://api.cnb.cool", env={},
                    ),
                    f"Must reject untrusted URL: {bad_url}",
                )
                _, is_conf, is_ver, _ = self.cli._verify_cnb_private_repo_meta(
                    {"visibility_level": "Private", "git_url": bad_url},
                    "alice/desk",
                    api_endpoint="https://api.cnb.cool",
                    env={},
                )
                self.assertTrue(is_conf, f"Must flag explicit conflict for {bad_url}")
                self.assertFalse(is_ver)
                self.assertEqual(
                    self.cli._cnb_git_remote_url(
                        "https://api.cnb.cool",
                        "alice/desk",
                        repo_info={"git_url": bad_url},
                        env={},
                    ),
                    "https://cnb.cool/alice/desk.git",
                )
            self.assertTrue(
                self.cli._repo_url_matches_trusted_source(
                    "https://cnb.cool/alice/desk.git", "alice/desk", api_endpoint="https://api.cnb.cool", env={},
                )
            )
            # Even when CLOUDDIVE_CNB_GIT_BASE_URL=file:///tmp/safe, file:///other/alice/desk.git is STILL rejected!
            self.assertFalse(
                self.cli._repo_url_matches_trusted_source(
                    "file:///other/alice/desk.git",
                    "alice/desk",
                    api_endpoint="https://api.cnb.cool",
                    env={"CLOUDDIVE_CNB_GIT_BASE_URL": "file:///tmp/safe"},
                )
            )

            # 7. P0-11: Leaf-name-only POST {"visibility_level":"Private","name":"leaf-only"} without owner/path/url
            #    MUST NOT verify without full owner/slug confirmation!
            make_bare("demo-org/leaf-only")
            post_responses["demo-org/leaf-only"] = (201, {"visibility_level": "Private", "name": "leaf-only"})
            contents_present.add("demo-org/leaf-only:.cnb.yml")
            prov_leaf = self.cli.provision_cnb_private_repo(
                api_endpoint=api_base,
                cnb_token="tok-test-cnb",
                repo_slug="demo-org/leaf-only",
                branch="main",
                image="docker.cnb.cool/demo-org/clouddive:latest",
                secrets_repo="demo-org/secrets",
                secrets_filename="leaf.yml",
                env=env,
            )
            self.assertFalse(prov_leaf["gitignoreWritten"])
            self.assertEqual(prov_leaf["gitignoreStatus"], "skipped_unverified_private")

            # 8. P0-11: Even WITH CLOUDDIVE_CNB_GIT_BASE_URL set, POST {} + GET private path with foreign git_url
            #    AND missing .cnb.yml MUST unconditionally raise SECURITY REFUSAL and write ZERO commits!
            bp_get_conf = make_bare("demo-org/get-url-conflict")
            post_responses["demo-org/get-url-conflict"] = (201, {})
            get_responses["demo-org/get-url-conflict"] = (
                200,
                {
                    "visibility_level": "Private",
                    "path": "demo-org/get-url-conflict",
                    "git_url": "https://other.example/demo-org/get-url-conflict.git",
                },
            )
            with self.assertRaises(self.cli.CloudDiveError) as ctx_gc:
                self.cli.provision_cnb_private_repo(
                    api_endpoint=api_base,
                    cnb_token="tok-test-cnb",
                    repo_slug="demo-org/get-url-conflict",
                    branch="main",
                    image="docker.cnb.cool/demo-org/clouddive:latest",
                    secrets_repo="demo-org/secrets",
                    secrets_filename="gc.yml",
                    env=env,
                )
            self.assertIn("SECURITY REFUSAL", str(ctx_gc.exception))
            self.assertEqual(
                subprocess.run(["git", "--git-dir", str(bp_get_conf), "rev-parse", "--verify", "main"], capture_output=True).returncode,
                128,
                "GET metadata URL conflict with CLOUDDIVE_CNB_GIT_BASE_URL set must write ZERO commits (.cnb.yml/.gitignore all blocked)",
            )

            # 9. P0-11: Foreign ssh_url ONLY -> conflict refused with ZERO writes; write allowlist NEVER allows git://!
            bp_ssh_conf = make_bare("demo-org/bad-ssh-url")
            post_responses["demo-org/bad-ssh-url"] = (
                201,
                {
                    "visibility_level": "Private",
                    "path": "demo-org/bad-ssh-url",
                    "ssh_url": "git@other.example:demo-org/bad-ssh-url.git",
                },
            )
            with self.assertRaises(self.cli.CloudDiveError) as ctx_ssh:
                self.cli.provision_cnb_private_repo(
                    api_endpoint=api_base,
                    cnb_token="tok-test-cnb",
                    repo_slug="demo-org/bad-ssh-url",
                    branch="main",
                    image="docker.cnb.cool/demo-org/clouddive:latest",
                    secrets_repo="demo-org/secrets",
                    secrets_filename="ssh.yml",
                    env=env,
                )
            self.assertIn("SECURITY REFUSAL", str(ctx_ssh.exception))
            self.assertEqual(
                subprocess.run(["git", "--git-dir", str(bp_ssh_conf), "rev-parse", "--verify", "main"], capture_output=True).returncode,
                128,
            )
            # Metadata identity allows platform git:// while Git write remote strictly forbids git:// and uses HTTPS!
            self.assertTrue(
                self.cli._repo_url_matches_trusted_source(
                    "git://cnb.cool/alice/desk.git", "alice/desk", api_endpoint="https://api.cnb.cool", env={}, purpose="metadata",
                )
            )
            self.assertFalse(
                self.cli._repo_url_matches_trusted_source(
                    "git://cnb.cool/alice/desk.git", "alice/desk", api_endpoint="https://api.cnb.cool", env={}, purpose="write",
                )
            )
            self.assertEqual(
                self.cli._cnb_git_remote_url(
                    "https://api.cnb.cool",
                    "alice/desk",
                    repo_info={"git_url": "git://cnb.cool/alice/desk.git", "clone_url": "https://cnb.cool/alice/desk.git"},
                    env={},
                ),
                "https://cnb.cool/alice/desk.git",
            )

            # 10. P1-11: Non-empty `CLOUDDIVE_CNB_GIT_BASE_URL` overrides (`git://cnb.cool`, `http://cnb.cool`
            #     against HTTPS API, foreign `ssh://other.example`, foreign `https://other.example`, bad `file://`)
            #     MUST NEVER bypass `_repo_url_matches_trusted_source(..., purpose="write")` -> SECURITY REFUSAL & 0 Git writes!
            for bad_base in (
                "git://cnb.cool",
                "http://cnb.cool",
                "ssh://other.example",
                "https://other.example",
                "file://evil.example/tmp/bare",
            ):
                with self.assertRaises(self.cli.CloudDiveError, msg=f"Expected SECURITY REFUSAL for {bad_base}") as ctx_ov:
                    self.cli._cnb_git_remote_url(
                        "https://api.cnb.cool",
                        "alice/desk",
                        env={"CLOUDDIVE_CNB_GIT_BASE_URL": bad_base},
                    )
                self.assertIn("SECURITY REFUSAL", str(ctx_ov.exception))

            # End-to-end provision_cnb_private_repo with HTTPS API + untrusted CLOUDDIVE_CNB_GIT_BASE_URL
            # (`git://cnb.cool` and `http://cnb.cool`): raises SECURITY REFUSAL AND asserts Git write calls === 0!
            orig_cnb_api = self.cli.cnb_api
            orig_bootstrap = self.cli.bootstrap_cnb_repo_files
            git_write_calls = [0]

            def _fake_https_cnb_api(cfg, method, path, body=None, **kw):
                if method == "GET" and path.endswith("/-/git/contents/.cnb.yml?ref=main"):
                    return 404, {"message": "not found"}
                if method == "GET" and path == "/alice/desk":
                    return 404, {"message": "not found"}
                if method == "POST" and path == "/alice/-/repos":
                    return 201, {
                        "visibility_level": "Private",
                        "path": "alice/desk",
                        "git_url": "https://cnb.cool/alice/desk.git",
                    }
                return 404, {}

            def _spy_bootstrap(*args, **kwargs):
                git_write_calls[0] += 1
                return orig_bootstrap(*args, **kwargs)

            self.cli.cnb_api = _fake_https_cnb_api
            self.cli.bootstrap_cnb_repo_files = _spy_bootstrap
            try:
                for bad_override in (
                    "git://cnb.cool",
                    "http://cnb.cool",
                    "https://alice:AlphaValue42@cnb.cool",
                ):
                    git_write_calls[0] = 0
                    with self.assertRaises(self.cli.CloudDiveError) as ctx_prov_ov:
                        self.cli.provision_cnb_private_repo(
                            api_endpoint="https://api.cnb.cool",
                            cnb_token="tok-test-cnb",
                            repo_slug="alice/desk",
                            branch="main",
                            image="docker.cnb.cool/alice/clouddive:latest",
                            secrets_repo="alice/secrets",
                            secrets_filename="desk.yml",
                            env={"CLOUDDIVE_CNB_GIT_BASE_URL": bad_override},
                        )
                    err_text = str(ctx_prov_ov.exception)
                    self.assertIn("SECURITY REFUSAL", err_text)
                    self.assertNotIn("AlphaValue42", err_text, "Refusal exception MUST NEVER echo password/userinfo")
                    self.assertEqual(
                        git_write_calls[0],
                        0,
                        f"CLOUDDIVE_CNB_GIT_BASE_URL={bad_override} must perform ZERO Git write calls",
                    )

                # Also verify `main()` stderr formatting NEVER leaks `AlphaValue42`!
                import io as _io
                stderr_buf = _io.StringIO()
                orig_stderr = sys.stderr
                orig_argv = sys.argv
                orig_load_config = self.cli.load_config

                def _raise_bad_git_base_cmd(_cfg, _args):
                    self.cli._cnb_git_remote_url(
                        "https://api.cnb.cool",
                        "alice/desk",
                        env={"CLOUDDIVE_CNB_GIT_BASE_URL": "https://alice:AlphaValue42@cnb.cool"},
                    )

                try:
                    sys.stderr = stderr_buf
                    sys.argv = ["clouddive", "status"]
                    self.cli.load_config = lambda **_kw: {}
                    orig_build_parser = self.cli.build_parser

                    def _fake_parser():
                        p = orig_build_parser()
                        orig_parse = p.parse_args

                        def _patched_parse(*pa, **pkw):
                            ns = orig_parse(*pa, **pkw)
                            ns.func = _raise_bad_git_base_cmd
                            return ns

                        p.parse_args = _patched_parse
                        return p

                    self.cli.build_parser = _fake_parser
                    with self.assertRaises(SystemExit):
                        self.cli.main()
                finally:
                    self.cli.build_parser = orig_build_parser
                    self.cli.load_config = orig_load_config
                    sys.argv = orig_argv
                    sys.stderr = orig_stderr
                stderr_out = stderr_buf.getvalue()
                self.assertIn("SECURITY REFUSAL", stderr_out)
                self.assertNotIn("AlphaValue42", stderr_out, "CLI stderr MUST NEVER echo credential from CLOUDDIVE_CNB_GIT_BASE_URL")
            finally:
                self.cli.cnb_api = orig_cnb_api
                self.cli.bootstrap_cnb_repo_files = orig_bootstrap
        finally:
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    unittest.main()
