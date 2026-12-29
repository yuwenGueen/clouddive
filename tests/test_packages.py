#!/usr/bin/env python3
"""Unit tests for CloudDive declarative packages.txt manager and extended state persistence."""

import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parent.parent


def load_module(name, path):
    spec = importlib.util.spec_from_file_location(name, str(path))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class TestPackagesAndPersistence(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.ws = self.root / "workspace"
        self.state_dir = self.root / "state"
        self.ws.mkdir(parents=True)
        self.state_dir.mkdir(parents=True)
        os.environ["CLOUDDIVE_WORKSPACE"] = str(self.ws)
        os.environ["CLOUDDIVE_STATE_DIR"] = str(self.state_dir)
        self.pkg = load_module("clouddive_packages_test", REPO_ROOT / "runtime" / "packages.py")
        self.state = load_module("clouddive_state_test", REPO_ROOT / "runtime" / "state.py")

    def tearDown(self):
        os.environ.pop("CLOUDDIVE_WORKSPACE", None)
        os.environ.pop("CLOUDDIVE_STATE_DIR", None)
        self.tmp.cleanup()

    def test_parse_spec_valid_and_injection_rejection(self):
        self.assertEqual(self.pkg.parse_spec("apt:htop"), ("apt", "htop", "apt:htop"))
        self.assertEqual(self.pkg.parse_spec("tree"), ("apt", "tree", "apt:tree"))
        self.assertEqual(self.pkg.parse_spec("pip:rich>=13.0"), ("pip", "rich>=13.0", "pip:rich>=13.0"))
        self.assertEqual(self.pkg.parse_spec("npm:@scope/cli@1.2.3"), ("npm", "@scope/cli@1.2.3", "npm:@scope/cli@1.2.3"))
        self.assertIsNone(self.pkg.parse_spec("# comment line"))
        for bad in ("apt:--evil", "apt:foo;rm -rf /", "pip:a && b", "brew:wget", "npm:../bad", "apt:"):
            with self.assertRaises(ValueError, msg=f"Should reject unsafe spec: {bad}"):
                self.pkg.parse_spec(bad)

    def test_install_sync_and_remove_idempotency(self):
        installed_set = set()

        def fake_is_installed(mgr, pkg, env):
            return f"{mgr}:{self.pkg.base_pkg_name(mgr, pkg)}" in installed_set

        install_batches = []

        def fake_install_batch(mgr, pkgs, env):
            install_batches.append((mgr, list(pkgs)))
            for p in pkgs:
                installed_set.add(f"{mgr}:{self.pkg.base_pkg_name(mgr, p)}")

        with (
            mock.patch.object(self.pkg, "is_installed", side_effect=fake_is_installed),
            mock.patch.object(self.pkg, "install_batch", side_effect=fake_install_batch),
        ):
            r1 = self.pkg.do_install(["apt:tree", "pip:rich"])
            self.assertTrue(r1["ok"])
            self.assertEqual(r1["installed"], ["apt:tree", "pip:rich"])
            self.assertEqual(r1["packages"], ["apt:tree", "pip:rich"])
            self.assertTrue(self.pkg.PACKAGES_FILE.is_file())

            # Second sync should skip both already-installed packages
            r2 = self.pkg.do_sync()
            self.assertTrue(r2["ok"])
            self.assertEqual(r2["installed"], [])
            self.assertEqual(r2["skipped"], ["apt:tree", "pip:rich"])
            self.assertEqual(r2["status"]["phase"], "done")

            # Simulate fresh container (nothing installed yet) -> sync restores both!
            installed_set.clear()
            r3 = self.pkg.do_sync()
            self.assertTrue(r3["ok"])
            self.assertEqual(r3["installed"], ["apt:tree", "pip:rich"])
            self.assertEqual(r3["skipped"], [])

            # Remove apt:tree from packages.txt
            r4 = self.pkg.do_remove(["apt:tree"])
            self.assertTrue(r4["ok"])
            self.assertEqual(r4["removed"], ["apt:tree"])
            self.assertEqual(r4["packages"], ["pip:rich"])

    def test_state_allowlist_collects_valuble_chrome_and_skips_caches(self):
        chrome_default = self.ws / ".clouddive" / "chrome" / "Default"
        (chrome_default / "Network").mkdir(parents=True)
        (chrome_default / "Local Storage" / "leveldb").mkdir(parents=True)
        (chrome_default / "Session Storage").mkdir(parents=True)
        (chrome_default / "IndexedDB" / "small_origin.indexeddb.leveldb").mkdir(parents=True)
        (chrome_default / "IndexedDB" / "huge_origin.indexeddb.leveldb").mkdir(parents=True)
        (chrome_default / "Extensions" / "ext1").mkdir(parents=True)
        # Transient cache / lock junk that must NEVER be archived under allowlist manifest:
        (chrome_default / "Cache" / "Cache_Data").mkdir(parents=True)
        (chrome_default / "GPUCache").mkdir(parents=True)
        (chrome_default / "Code Cache").mkdir(parents=True)
        (chrome_default / "Cache" / "Cache_Data" / "blob").write_bytes(b"X" * 2048)
        (chrome_default / "GPUCache" / "shader").write_bytes(b"G" * 2048)
        (chrome_default / "Code Cache" / "js").write_bytes(b"C" * 2048)
        (self.ws / ".clouddive" / "chrome" / "SingletonLock").write_text("lock", "utf-8")

        # High-value allowlisted Chromium artifacts:
        (self.ws / ".clouddive" / "chrome" / "Local State").write_text("{}", "utf-8")
        (chrome_default / "Network" / "Cookies").write_bytes(b"SQLite format 3\x00")
        (chrome_default / "Login Data").write_bytes(b"login")
        (chrome_default / "Web Data").write_bytes(b"web")
        (chrome_default / "Preferences").write_text('{"session":{"restore_on_startup":1}}', "utf-8")
        (chrome_default / "Secure Preferences").write_text("{}", "utf-8")
        (chrome_default / "Bookmarks").write_text("{}", "utf-8")
        (chrome_default / "Local Storage" / "leveldb" / "000001.ldb").write_bytes(b"ls-data")
        (chrome_default / "Session Storage" / "000001.ldb").write_bytes(b"ss-data")
        (chrome_default / "IndexedDB" / "small_origin.indexeddb.leveldb" / "a.ldb").write_bytes(b"small")
        (chrome_default / "IndexedDB" / "huge_origin.indexeddb.leveldb" / "big.ldb").write_bytes(b"H" * (6 * 1024 * 1024))
        (chrome_default / "Extensions" / "ext1" / "manifest.json").write_text("{}", "utf-8")

        (self.ws / ".clouddive" / "local" / "bin").mkdir(parents=True)
        (self.ws / ".clouddive" / "local" / "bin" / "mytool").write_text("#!/bin/sh\necho hi\n", "utf-8")
        (self.ws / ".clouddive" / "config" / "tint2").mkdir(parents=True)
        (self.ws / ".clouddive" / "config" / "tint2" / "tint2rc").write_text("# cfg\n", "utf-8")
        (self.ws / ".clouddive" / "packages.txt").write_text("apt:tree\n", "utf-8")
        (self.ws / "hello.txt").write_text("hello clouddive\n", "utf-8")

        members, summary, _ = self.state.collect_archive_members()
        self.assertTrue(summary["chromeIncluded"])
        self.assertEqual(summary["chromeAllowlist"]["strategy"], "allowlist-manifest-v1")
        self.assertTrue(summary["localIncluded"])
        self.assertTrue(summary["configIncluded"])
        self.assertTrue(summary["packagesIncluded"])
        self.assertIn("hello.txt", summary["workspaceEntries"])

        for required in (
            ".clouddive/chrome/Local State",
            ".clouddive/chrome/Default/Network/Cookies",
            ".clouddive/chrome/Default/Login Data",
            ".clouddive/chrome/Default/Web Data",
            ".clouddive/chrome/Default/Preferences",
            ".clouddive/chrome/Default/Secure Preferences",
            ".clouddive/chrome/Default/Bookmarks",
            ".clouddive/chrome/Default/Local Storage",
            ".clouddive/chrome/Default/Session Storage",
            ".clouddive/chrome/Default/IndexedDB/small_origin.indexeddb.leveldb",
            ".clouddive/chrome/Default/Extensions",
            ".clouddive/local",
            ".clouddive/config",
            ".clouddive/packages.txt",
            "hello.txt",
        ):
            self.assertIn(required, members, f"Missing allowlisted member: {required}")

        for excluded in (
            ".clouddive/chrome/Default",
            ".clouddive/chrome/Default/Cache",
            ".clouddive/chrome/Default/GPUCache",
            ".clouddive/chrome/Default/Code Cache",
            ".clouddive/chrome/SingletonLock",
            ".clouddive/chrome/Default/IndexedDB/huge_origin.indexeddb.leveldb",
        ):
            self.assertNotIn(excluded, members, f"Non-allowlisted junk should not be in members: {excluded}")
        self.assertEqual(len(summary["chromeAllowlist"]["skippedOversizedIdb"]), 1)

    def test_state_archive_preserves_business_nested_clouddive_dir_and_root_exclude_compat(self):
        # Root /.clouddive/ local exclude must not swallow business sub/.clouddive/ files in workspace archive
        (self.ws / ".clouddive" / "local" / "bin").mkdir(parents=True)
        (self.ws / ".clouddive" / "local" / "bin" / "tool").write_text("#!/bin/sh\n", "utf-8")
        (self.ws / ".git" / "info").mkdir(parents=True)
        (self.ws / ".git" / "info" / "exclude").write_text("/.clouddive/\n", "utf-8")
        (self.ws / "sub" / ".clouddive").mkdir(parents=True)
        (self.ws / "sub" / ".clouddive" / "app.txt").write_text("business\n", "utf-8")

        members, summary, _ = self.state.collect_archive_members()
        self.assertIn(".clouddive/local", members)
        self.assertIn("sub", members)
        self.assertIn("sub", summary["workspaceEntries"])


if __name__ == "__main__":
    unittest.main()
