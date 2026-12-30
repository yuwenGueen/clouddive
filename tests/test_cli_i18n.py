#!/usr/bin/env python3
"""Unit tests for CloudDive CLI inner-layer locale/timezone & live voice language defaults."""

import importlib.machinery
import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path

import yaml

REPO_ROOT = Path(__file__).resolve().parent.parent
CLI_PATH = REPO_ROOT / "cli" / "clouddive"


def _load_cli():
    loader = importlib.machinery.SourceFileLoader("clouddive_cli_i18n_test", str(CLI_PATH))
    spec = importlib.util.spec_from_loader(loader.name, loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


class TestCliI18nAndDesktopLocale(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cli = _load_cli()

    def test_validate_desktop_lang_and_tz(self):
        self.assertEqual(self.cli.validate_desktop_lang("auto"), "auto")
        self.assertEqual(self.cli.validate_desktop_lang("AUTO"), "auto")
        self.assertEqual(self.cli.validate_desktop_lang("zh_CN.UTF-8"), "zh_CN.UTF-8")
        self.assertEqual(self.cli.validate_desktop_lang("zh-CN"), "zh_CN.UTF-8")
        self.assertEqual(self.cli.validate_desktop_lang("en-US"), "en_US.UTF-8")
        self.assertEqual(self.cli.validate_desktop_lang("en_US.UTF-8"), "en_US.UTF-8")
        self.assertEqual(self.cli.validate_desktop_lang("zh-Hant"), "zh_TW.UTF-8")
        self.assertEqual(self.cli.validate_desktop_lang("C.UTF-8"), "C.UTF-8")
        self.assertEqual(self.cli.validate_desktop_lang("", allow_empty=True), "")
        for bad in ("zh_CN;id", "--lang=evil", "en_US $(whoami)", "a" * 40):
            with self.assertRaises(self.cli.CloudDiveError, msg=f"Should reject {bad}"):
                self.cli.validate_desktop_lang(bad)

        self.assertEqual(self.cli.validate_desktop_tz("auto"), "auto")
        self.assertEqual(self.cli.validate_desktop_tz("AUTO"), "auto")
        self.assertEqual(self.cli.validate_desktop_tz("UTC"), "UTC")
        self.assertEqual(self.cli.validate_desktop_tz("Asia/Shanghai"), "Asia/Shanghai")
        self.assertEqual(self.cli.validate_desktop_tz("America/New_York"), "America/New_York")
        self.assertEqual(self.cli.validate_desktop_tz("", allow_empty=True), "")
        for bad in ("Invalid/Zone", "Asia/Shanghai;id", "../etc/passwd"):
            with self.assertRaises(self.cli.CloudDiveError, msg=f"Should reject {bad}"):
                self.cli.validate_desktop_tz(bad)

    def test_derive_default_live_lang(self):
        self.assertEqual(
            self.cli.derive_default_live_lang({"CLOUDDIVE_BACKEND": "cnb"}, {}, explicit_lang="en-US"),
            "en-US",
        )
        self.assertEqual(
            self.cli.derive_default_live_lang({"CLOUDDIVE_BACKEND": "github"}, {}, explicit_lang="auto"),
            "en-US",
        )
        self.assertEqual(
            self.cli.derive_default_live_lang({"CLOUDDIVE_BACKEND": "cnb"}, {}, explicit_lang="auto"),
            "cmn-CN",
        )
        self.assertEqual(
            self.cli.derive_default_live_lang(
                {"CLOUDDIVE_BACKEND": "cnb", "CLOUDDIVE_LANG": "en_US.UTF-8"},
                {"CLOUDDIVE_LIVE_LANG": "auto"},
            ),
            "en-US",
        )
        self.assertEqual(
            self.cli.derive_default_live_lang(
                {"CLOUDDIVE_BACKEND": "github", "CLOUDDIVE_LANG": "zh_CN.UTF-8"},
                {},
            ),
            "cmn-CN",
        )
        self.assertEqual(
            self.cli.derive_default_live_lang(
                {"CLOUDDIVE_BACKEND": "github"},
                {"CLOUDDIVE_LIVE_LANG": "ja-JP"},
            ),
            "ja-JP",
        )

    def test_init_persists_lang_tz_and_bootstrap_templates_support_auto(self):
        with tempfile.TemporaryDirectory(prefix="clouddive-cli-i18n-") as tmp:
            home_dir = Path(tmp) / "home"
            cfg_dir = home_dir / ".config" / "clouddive"
            cfg_dir.mkdir(parents=True, exist_ok=True)
            cfg = {
                "_paths": {
                    "home_dir": cfg_dir,
                    "project_home": cfg_dir,
                    "config_dir": cfg_dir,
                    "config_file": cfg_dir / "config.env",
                    "secrets_file": cfg_dir / "secrets.env",
                    "state_file": cfg_dir / "state.json",
                },
                "_env": {"PATH": os.environ.get("PATH", ""), "CLOUDDIVE_DISABLE_GH_CLI": "1"},
                "_profile_meta": {"project": "default", "profile": "default", "is_default_project": True},
            }
            out = self.cli.op_init(
                cfg,
                backend="github",
                repo="alice/my-desk",
                lang="auto",
                tz="auto",
                generate_keys=True,
                skip_verify=True,
            )
            self.assertEqual(out["lang"], "auto")
            self.assertEqual(out["tz"], "auto")
            written_cfg = (cfg_dir / "config.env").read_text("utf-8")
            self.assertIn("CLOUDDIVE_LANG=auto", written_cfg)
            self.assertIn("CLOUDDIVE_TZ=auto", written_cfg)

        # Render CNB bootstrap YAML & GitHub devcontainer.json with explicit & auto locale
        cnb_yml = self.cli.render_cnb_bootstrap_yaml(
            secrets_file_url="https://cnb.cool/acme/secrets/-/blob/main/clouddive.yml",
            lang="auto",
            tz="auto",
        )
        cnb_doc = yaml.safe_load(cnb_yml)
        self.assertEqual(cnb_doc["$"]["vscode"][0]["env"]["CLOUDDIVE_LANG"], "auto")
        self.assertEqual(cnb_doc["$"]["vscode"][0]["env"]["CLOUDDIVE_TZ"], "auto")

        dc_txt = self.cli.render_github_devcontainer_json(lang="en_US.UTF-8", tz="UTC")
        dc_doc = json.loads(dc_txt)
        self.assertEqual(dc_doc["containerEnv"]["CLOUDDIVE_LANG"], "en_US.UTF-8")
        self.assertEqual(dc_doc["containerEnv"]["CLOUDDIVE_TZ"], "UTC")

    def test_compose_triggers_dockerfile_and_ci_wire_i18n(self):
        compose = (REPO_ROOT / "docker-compose.yml").read_text("utf-8")
        self.assertIn("${CLOUDDIVE_LANG:-auto}", compose)
        self.assertIn("${CLOUDDIVE_TZ:-auto}", compose)

        for rel in (".cnb/web_trigger.yml", "template/.cnb/web_trigger.yml"):
            doc = yaml.safe_load((REPO_ROOT / rel).read_text("utf-8"))
            for btn in doc["branch"][0]["buttons"]:
                if not btn.get("inputs"):
                    continue
                keys = {}
                for grp in btn["inputs"]:
                    keys.update(grp["inputs"])
                if "CLOUDDIVE_LANG" in keys:
                    self.assertEqual(keys["CLOUDDIVE_LANG"]["default"], "auto")
                    lang_vals = [o["value"] for o in keys["CLOUDDIVE_LANG"]["options"]]
                    self.assertIn("auto", lang_vals)
                    self.assertIn("zh_CN.UTF-8", lang_vals)
                    self.assertIn("en_US.UTF-8", lang_vals)
                if "CLOUDDIVE_TZ" in keys:
                    self.assertEqual(keys["CLOUDDIVE_TZ"]["default"], "auto")
                    tz_vals = [o["value"] for o in keys["CLOUDDIVE_TZ"]["options"]]
                    self.assertIn("auto", tz_vals)
                    self.assertIn("Asia/Shanghai", tz_vals)
                    self.assertIn("UTC", tz_vals)

        dockerfile = (REPO_ROOT / "docker" / "Dockerfile").read_text("utf-8")
        self.assertIn("/opt/clouddive/runtime/viewer/viewer-i18n.mjs", dockerfile)
        self.assertIn("node --check /opt/clouddive/runtime/viewer-i18n.mjs", dockerfile)

        for ci_file in (".cnb.yml", ".github/workflows/build-image.yml"):
            txt = (REPO_ROOT / ci_file).read_text("utf-8")
            self.assertIn("test -f /opt/clouddive/runtime/viewer/viewer-i18n.mjs", txt)


if __name__ == "__main__":
    unittest.main()
