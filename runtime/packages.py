#!/usr/bin/env python3
"""Declarative software package persistence for CloudDive (/workspace/.clouddive/packages.txt).

Supports lightweight `apt:<pkg>`, `pip:<pkg>`, and `npm:<pkg>` specs.
- `clouddive install <spec>` installs immediately and appends to packages.txt.
- On container boot, `boot.sh` invokes `packages.py sync` asynchronously in the background
  so `/health` stays fast while user-declared packages restore idempotently.
"""

import argparse
import datetime
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys

WORKSPACE = Path(os.environ.get("CLOUDDIVE_WORKSPACE", "/workspace"))
CLOUDDIVE_DIR = WORKSPACE / ".clouddive"
PACKAGES_FILE = CLOUDDIVE_DIR / "packages.txt"
STATE_DIR = Path(os.environ.get("CLOUDDIVE_STATE_DIR", "/tmp/clouddive"))
STATUS_FILE = STATE_DIR / "packages-status.json"
LOCK_FILE = STATE_DIR / "packages.lock"
APT_UPDATED_MARKER = STATE_DIR / "apt-updated"

# Strict spec regexes to prevent flag/shell injection.
RE_APT = re.compile(r"^[a-z0-9][a-z0-9+._-]{0,127}(?:=[A-Za-z0-9.+:~-]+)?$")
RE_PIP = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:\[[A-Za-z0-9_,.-]+\])?(?:(?:==|>=|<=|~=|!=|>|<)[A-Za-z0-9._*+!-]+)?$")
RE_NPM = re.compile(r"^(?:@[a-z0-9._-]+/)?[a-z0-9][a-z0-9._-]{0,127}(?:@[A-Za-z0-9._^~-]+)?$")

VALID_MANAGERS = ("apt", "pip", "npm")


def utc_now():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def clean_env():
    env = dict(os.environ)
    for k in list(env.keys()):
        if k == "CNB_TOKEN" or k.startswith("CNB_TOKEN") or k.startswith("CLOUDDIVE_"):
            env.pop(k, None)
    env["DEBIAN_FRONTEND"] = "noninteractive"
    return env


def parse_spec(raw):
    text = str(raw or "").strip()
    if not text or text.startswith("#"):
        return None
    if ":" in text:
        mgr, pkg = text.split(":", 1)
        mgr = mgr.strip().lower()
        pkg = pkg.strip()
    else:
        mgr, pkg = "apt", text
    if mgr not in VALID_MANAGERS:
        raise ValueError(f"Unsupported package manager '{mgr}' in '{raw}'. Use apt:<pkg>, pip:<pkg>, or npm:<pkg>.")
    if not pkg or pkg.startswith("-"):
        raise ValueError(f"Invalid package name in '{raw}'.")
    if mgr == "apt" and not RE_APT.match(pkg):
        raise ValueError(f"Invalid apt package spec '{pkg}'.")
    if mgr == "pip" and not RE_PIP.match(pkg):
        raise ValueError(f"Invalid pip package spec '{pkg}'.")
    if mgr == "npm" and not RE_NPM.match(pkg):
        raise ValueError(f"Invalid npm package spec '{pkg}'.")
    return mgr, pkg, f"{mgr}:{pkg}"


def base_pkg_name(mgr, pkg):
    if mgr == "apt":
        return pkg.split("=", 1)[0]
    if mgr == "pip":
        return re.split(r"[<>=!~\[]", pkg, maxsplit=1)[0]
    if mgr == "npm":
        if pkg.startswith("@"):
            parts = pkg.split("@")
            return "@" + parts[1] if len(parts) >= 2 else pkg
        return pkg.split("@", 1)[0]
    return pkg


def read_packages_file(path=PACKAGES_FILE):
    if not path.is_file():
        return []
    seen = set()
    entries = []
    for raw in path.read_text("utf-8", errors="replace").splitlines():
        stripped = raw.split("#", 1)[0].strip()
        if not stripped:
            continue
        parsed = parse_spec(stripped)
        if parsed and parsed[2] not in seen:
            seen.add(parsed[2])
            entries.append(parsed)
    return entries


def write_packages_file(canonical_specs, path=PACKAGES_FILE):
    path.parent.mkdir(parents=True, exist_ok=True)
    header = [
        "# CloudDive declarative packages (auto-restored asynchronously on boot)",
        "# Supported formats: apt:<pkg>, pip:<pkg>, npm:<pkg>",
    ]
    unique = []
    seen = set()
    for spec in canonical_specs:
        parsed = parse_spec(spec)
        if parsed and parsed[2] not in seen:
            seen.add(parsed[2])
            unique.append(parsed[2])
    body = "\n".join(header + unique) + "\n"
    tmp = path.with_suffix(".txt.tmp")
    tmp.write_text(body, "utf-8")
    tmp.replace(path)
    return unique


def write_status(data):
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    payload = {**data, "updatedAt": utc_now()}
    tmp = STATUS_FILE.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False), "utf-8")
    tmp.replace(STATUS_FILE)
    return payload


def read_status():
    if STATUS_FILE.is_file():
        try:
            return json.loads(STATUS_FILE.read_text("utf-8"))
        except Exception:
            pass
    return {"phase": "idle", "packages": [e[2] for e in read_packages_file()], "installed": [], "skipped": [], "failed": []}


def is_installed(mgr, pkg, env):
    name = base_pkg_name(mgr, pkg)
    if mgr == "apt":
        proc = subprocess.run(["dpkg", "-s", name], env=env, capture_output=True, text=True, timeout=15)
        return proc.returncode == 0 and "Status: install ok installed" in proc.stdout
    if mgr == "pip":
        proc = subprocess.run([sys.executable, "-m", "pip", "show", name], env=env, capture_output=True, text=True, timeout=20)
        return proc.returncode == 0
    if mgr == "npm":
        proc = subprocess.run(["npm", "list", "-g", "--depth=0", name], env=env, capture_output=True, text=True, timeout=20)
        return proc.returncode == 0
    return False


def ensure_apt_updated(env):
    if APT_UPDATED_MARKER.exists():
        return
    proc = subprocess.run(["apt-get", "update", "-qq"], env=env, capture_output=True, text=True, timeout=180)
    if proc.returncode != 0:
        raise RuntimeError(f"apt-get update failed: {(proc.stderr or proc.stdout)[-400:]}")
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    APT_UPDATED_MARKER.write_text(utc_now(), "utf-8")


def install_batch(mgr, pkgs, env):
    if not pkgs:
        return
    if mgr == "apt":
        ensure_apt_updated(env)
        cmd = ["apt-get", "install", "-y", "--no-install-recommends", *pkgs]
    elif mgr == "pip":
        cmd = [sys.executable, "-m", "pip", "install", "--break-system-packages", "--no-cache-dir", *pkgs]
    elif mgr == "npm":
        cmd = ["npm", "install", "-g", "--no-audit", "--no-fund", *pkgs]
    else:
        raise ValueError(f"Unsupported manager: {mgr}")
    proc = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=300)
    if proc.returncode != 0:
        raise RuntimeError(f"{mgr} install failed (rc={proc.returncode}): {(proc.stderr or proc.stdout)[-500:]}")


def uninstall_one(mgr, pkg, env):
    name = base_pkg_name(mgr, pkg)
    if mgr == "apt":
        cmd = ["apt-get", "remove", "-y", name]
    elif mgr == "pip":
        cmd = [sys.executable, "-m", "pip", "uninstall", "-y", "--break-system-packages", name]
    elif mgr == "npm":
        cmd = ["npm", "uninstall", "-g", name]
    else:
        return
    subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=180)


def do_list():
    entries = [e[2] for e in read_packages_file()]
    return {
        "ok": True,
        "packagesFile": str(PACKAGES_FILE),
        "packages": entries,
        "status": read_status(),
    }


def do_install(raw_specs, *, persist=True):
    if not raw_specs:
        raise ValueError("Pass at least one package spec (e.g. apt:htop, pip:rich, npm:cowsay).")
    parsed = [parse_spec(s) for s in raw_specs]
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    env = clean_env()
    with LOCK_FILE.open("a+") as gate:
        fcntl.flock(gate, fcntl.LOCK_EX)
        installed = []
        skipped = []
        failed = []
        grouped = {m: [] for m in VALID_MANAGERS}
        for mgr, pkg, canonical in parsed:
            if is_installed(mgr, pkg, env):
                skipped.append(canonical)
            else:
                grouped[mgr].append((pkg, canonical))
        for mgr in VALID_MANAGERS:
            if not grouped[mgr]:
                continue
            pkgs = [p for p, _ in grouped[mgr]]
            canonicals = [c for _, c in grouped[mgr]]
            try:
                install_batch(mgr, pkgs, env)
                installed.extend(canonicals)
            except Exception as err:
                failed.append({"specs": canonicals, "error": str(err)})

        ok = len(failed) == 0
        all_specs = [e[2] for e in read_packages_file()]
        if persist and (installed or skipped):
            succeeded = installed + skipped
            all_specs = write_packages_file(all_specs + succeeded)

        st = write_status({
            "phase": "done" if ok else "error",
            "packages": all_specs,
            "installed": installed,
            "skipped": skipped,
            "failed": failed,
        })
        return {
            "ok": ok,
            "installed": installed,
            "skipped": skipped,
            "failed": failed,
            "packages": all_specs,
            "packagesFile": str(PACKAGES_FILE),
            "status": st,
        }


def do_remove(raw_specs, *, uninstall=False):
    if not raw_specs:
        raise ValueError("Pass at least one package spec to remove.")
    targets = [parse_spec(s) for s in raw_specs]
    target_canonicals = {c for _, _, c in targets}
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    env = clean_env()
    with LOCK_FILE.open("a+") as gate:
        fcntl.flock(gate, fcntl.LOCK_EX)
        existing = [e[2] for e in read_packages_file()]
        remaining = [s for s in existing if s not in target_canonicals]
        removed = [s for s in existing if s in target_canonicals]
        if PACKAGES_FILE.exists() or removed:
            remaining = write_packages_file(remaining)
        if uninstall:
            for mgr, pkg, _ in targets:
                uninstall_one(mgr, pkg, env)
        st = write_status({
            "phase": "done",
            "packages": remaining,
            "installed": [],
            "skipped": [],
            "failed": [],
        })
        return {
            "ok": True,
            "removed": removed,
            "uninstalled": bool(uninstall),
            "packages": remaining,
            "packagesFile": str(PACKAGES_FILE),
            "status": st,
        }


def do_sync():
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    env = clean_env()
    with LOCK_FILE.open("a+") as gate:
        fcntl.flock(gate, fcntl.LOCK_EX)
        try:
            entries = read_packages_file()
        except Exception as err:
            st = write_status({"phase": "error", "packages": [], "installed": [], "skipped": [], "failed": [{"error": str(err)}]})
            return {"ok": False, "error": str(err), "status": st}

        canonicals = [e[2] for e in entries]
        if not entries:
            st = write_status({"phase": "done", "packages": [], "installed": [], "skipped": [], "failed": []})
            return {"ok": True, "packages": [], "installed": [], "skipped": [], "failed": [], "status": st}

        write_status({"phase": "syncing", "packages": canonicals, "installed": [], "skipped": [], "failed": []})
        installed = []
        skipped = []
        failed = []
        grouped = {m: [] for m in VALID_MANAGERS}
        for mgr, pkg, canonical in entries:
            if is_installed(mgr, pkg, env):
                skipped.append(canonical)
            else:
                grouped[mgr].append((pkg, canonical))
        for mgr in VALID_MANAGERS:
            if not grouped[mgr]:
                continue
            pkgs = [p for p, _ in grouped[mgr]]
            specs = [c for _, c in grouped[mgr]]
            try:
                install_batch(mgr, pkgs, env)
                installed.extend(specs)
            except Exception as err:
                # Retry individually so one broken package doesn't block healthy ones.
                for p_one, c_one in grouped[mgr]:
                    try:
                        install_batch(mgr, [p_one], env)
                        installed.append(c_one)
                    except Exception as e2:
                        failed.append({"spec": c_one, "error": str(e2)})

        ok = len(failed) == 0
        st = write_status({
            "phase": "done" if ok else "error",
            "packages": canonicals,
            "installed": installed,
            "skipped": skipped,
            "failed": failed,
        })
        return {
            "ok": ok,
            "packages": canonicals,
            "installed": installed,
            "skipped": skipped,
            "failed": failed,
            "status": st,
        }


def main():
    parser = argparse.ArgumentParser(description="CloudDive declarative package manager")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("list")
    sub.add_parser("sync")
    p_in = sub.add_parser("install")
    p_in.add_argument("specs", nargs="+")
    p_in.add_argument("--no-persist", action="store_true")
    p_rm = sub.add_parser("remove")
    p_rm.add_argument("specs", nargs="+")
    p_rm.add_argument("--uninstall", action="store_true")
    args = parser.parse_args()

    try:
        if args.cmd == "list":
            res = do_list()
        elif args.cmd == "sync":
            res = do_sync()
        elif args.cmd == "install":
            res = do_install(args.specs, persist=not args.no_persist)
        else:
            res = do_remove(args.specs, uninstall=args.uninstall)
        print(json.dumps(res, ensure_ascii=False))
        sys.exit(0 if res.get("ok") else 1)
    except Exception as err:
        print(json.dumps({"ok": False, "error": str(err)[:500]}, ensure_ascii=False))
        sys.exit(1)


if __name__ == "__main__":
    main()
