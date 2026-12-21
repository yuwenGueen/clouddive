#!/usr/bin/env python3
"""Encrypted Allowlist Chrome Profile, user toolchain, desktop config & /workspace persistence on CNB & GitHub Releases.

Clean-room allowlist manifest design:
- Instead of maintaining a fragile cache blacklist, explicitly enumerates high-value
  Chromium persistence artifacts (Local State, Cookies, Network/Cookies, Login Data,
  Web Data, Preferences, Secure Preferences, Bookmarks, Local/Session Storage,
  size-capped IndexedDB, Sessions, Extensions & extension settings).
- Uses UDS JSON-RPC `browser.detach` before clean CDP `Browser.close` so SQLite/LevelDB
  stores flush cleanly with zero legacy worker killing.
- Supports dual encrypted Release storage backends: CNB Releases (`cnb`) and GitHub
  Releases (`github`, auto-detected via `CLOUDDIVE_BACKEND` or `CODESPACES=true` /
  `GITHUB_REPOSITORY`), sharing the exact same `CLDVGCM1` streaming AES-256-GCM format.
"""

from __future__ import annotations

import argparse
import base64
import datetime
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import socket
import struct
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

RUNTIME_DIR = Path(__file__).resolve().parent
WORKSPACE = Path(os.environ.get("CLOUDDIVE_WORKSPACE", "/workspace"))
PROFILE_PARENT = WORKSPACE / ".clouddive"
CHROME_PROFILE = PROFILE_PARENT / "chrome"
LOCAL_TOOLCHAIN = PROFILE_PARENT / "local"
DESKTOP_CONFIG = PROFILE_PARENT / "config"
PACKAGES_FILE = PROFILE_PARENT / "packages.txt"
DOWNLOADS = WORKSPACE / "downloads"

STATE_DIR = Path(os.environ.get("CLOUDDIVE_STATE_DIR", "/tmp/clouddive"))
RUN_DIR = Path(os.environ.get("CLOUDDIVE_RUN_DIR", "/tmp/clouddive-run"))
AUTOMATION_SOCK = Path(os.environ.get("CLOUDDIVE_AUTOMATION_SOCK", str(RUN_DIR / "automation.sock")))
READY_FILE = STATE_DIR / "ready"
RESTORE_FAILED_FILE = STATE_DIR / "restore-failed"
SAVED_CLEAN_FILE = STATE_DIR / "saved-clean"
LAST_RESTORE_FILE = STATE_DIR / "last-restore.json"
INIT_LOCK = STATE_DIR / "init.lock"
SAVE_LOCK = STATE_DIR / "save.lock"

API_BASE = os.environ.get("CNB_API_ENDPOINT", "https://api.cnb.cool").rstrip("/")
GITHUB_API_BASE = (os.environ.get("CLOUDDIVE_GITHUB_API_ENDPOINT") or os.environ.get("GITHUB_API_URL") or "https://api.github.com").rstrip("/")
GITHUB_UPLOAD_BASE = (os.environ.get("CLOUDDIVE_GITHUB_UPLOAD_ENDPOINT") or os.environ.get("GITHUB_UPLOAD_URL") or "https://uploads.github.com").rstrip("/")
RELEASE_TAG = os.environ.get("CLOUDDIVE_STATE_TAG", "state-store")
ARCHIVE_PREFIX = "state-"
ARCHIVE_SUFFIX = ".tar.zst.enc"
KEEP_SNAPSHOTS = max(1, int(os.environ.get("CLOUDDIVE_KEEP_SNAPSHOTS", "3")))

MAX_IDB_ORIGIN_BYTES = 5 * 1024 * 1024
MAX_WORKSPACE_BYTES = 2 * 1024 * 1024 * 1024

BASE_SYSTEM_ENTRIES = {
    ".git",
    ".cnb.yml",
    ".devcontainer",
    ".github",
    ".gitignore",
    ".clouddive",
}

# Explicit Chromium Allowlist Manifest grouped by category.
# Anything outside this manifest (Cache, GPUCache, Code Cache, Dawn/Shader caches,
# Crash Reports, Safe Browsing, Singleton* locks, etc.) is automatically skipped.
CHROME_ALLOWLIST_MANIFEST = {
    "profileRoot": {
        "files": ("Local State", "First Run"),
    },
    "authAndNetwork": {
        "defaultFiles": (
            "Cookies",
            "Cookies-journal",
            "Cookies-wal",
            "Cookies-shm",
            "Network/Cookies",
            "Network/Cookies-journal",
            "Network/Cookies-wal",
            "Network/Cookies-shm",
            "Network/Trust Tokens",
            "Network/Trust Tokens-journal",
            "Network/TransportSecurity",
            "Network/Network Persistent State",
        ),
    },
    "credentialsAndAutofill": {
        "defaultFiles": (
            "Login Data",
            "Login Data-journal",
            "Login Data For Account",
            "Login Data For Account-journal",
            "Web Data",
            "Web Data-journal",
            "Affiliation Database",
            "Affiliation Database-journal",
        ),
    },
    "preferencesAndBookmarks": {
        "defaultFiles": (
            "Preferences",
            "Secure Preferences",
            "Bookmarks",
            "Bookmarks.bak",
        ),
    },
    "webStorage": {
        "defaultDirs": (
            "Local Storage",
            "Session Storage",
            "Sessions",
        ),
        "cappedSubdirs": (
            ("IndexedDB", MAX_IDB_ORIGIN_BYTES),
        ),
    },
    "extensions": {
        "defaultDirs": (
            "Extensions",
            "Local Extension Settings",
            "Sync Extension Settings",
            "Extension State",
            "Extension Rules",
            "Managed Extension Settings",
        ),
    },
}

# Only skip heavy regenerable build artifacts inside user /workspace projects.
WORKSPACE_BUILD_IGNORES = (
    "*/node_modules",
    "*/.venv",
    "*/__pycache__",
    "*.tmp",
)


def ensure_state_dir():
    STATE_DIR.mkdir(parents=True, exist_ok=True)


def is_ephemeral() -> bool:
    return (os.environ.get("CLOUDDIVE_EPHEMERAL") or "").strip().lower() in ("1", "true", "yes", "on")


def detect_backend() -> str:
    explicit = (os.environ.get("CLOUDDIVE_BACKEND") or "").strip().lower()
    if explicit in ("github", "gh", "codespaces", "codespace"):
        return "github"
    if explicit == "cnb":
        return "cnb"
    if (os.environ.get("CODESPACES") or "").strip().lower() == "true":
        return "github"
    if os.environ.get("GITHUB_REPOSITORY") and not os.environ.get("CNB_REPO_SLUG"):
        return "github"
    if os.environ.get("CODESPACE_NAME") and not os.environ.get("CNB_BUILD_ID"):
        return "github"
    return "cnb"


def get_repo_slug(backend: str | None = None):
    be = backend or detect_backend()
    if be == "github":
        slug = os.environ.get("CLOUDDIVE_REPO") or os.environ.get("GITHUB_REPOSITORY") or ""
        if not slug:
            raise RuntimeError("CLOUDDIVE_REPO or GITHUB_REPOSITORY is not set.")
        return slug.strip("/")
    slug = os.environ.get("CLOUDDIVE_REPO") or os.environ.get("CNB_REPO_SLUG") or ""
    if not slug:
        raise RuntimeError("CNB_REPO_SLUG or CLOUDDIVE_REPO is not set.")
    return slug.strip("/")


def get_cnb_token():
    tok = (os.environ.get("CLOUDDIVE_CNB_TOKEN") or os.environ.get("CNB_TOKEN") or "").strip()
    if not tok:
        raise RuntimeError("CNB_TOKEN is not set.")
    return tok


def get_github_token():
    tok = (
        os.environ.get("CLOUDDIVE_GH_TOKEN")
        or os.environ.get("GITHUB_TOKEN")
        or os.environ.get("GH_TOKEN")
        or ""
    ).strip()
    if not tok:
        raise RuntimeError("GITHUB_TOKEN (or CLOUDDIVE_GH_TOKEN / GH_TOKEN) is not set.")
    return tok


def _github_api_base() -> str:
    return (
        os.environ.get("CLOUDDIVE_GITHUB_API_ENDPOINT")
        or os.environ.get("GITHUB_API_URL")
        or GITHUB_API_BASE
    ).rstrip("/")


def _github_upload_base() -> str:
    return (
        os.environ.get("CLOUDDIVE_GITHUB_UPLOAD_ENDPOINT")
        or os.environ.get("GITHUB_UPLOAD_URL")
        or GITHUB_UPLOAD_BASE
    ).rstrip("/")


def path_size_bytes(path: Path) -> int:
    if not path.exists():
        return 0
    if path.is_file() or path.is_symlink():
        try:
            return path.lstat().st_size
        except OSError:
            return 0
    total = 0
    for root, _dirs, files in os.walk(path, followlinks=False):
        for fname in files:
            try:
                total += (Path(root) / fname).lstat().st_size
            except OSError:
                pass
    return total


def system_entries():
    entries = set(BASE_SYSTEM_ENTRIES)
    extra = os.environ.get("CLOUDDIVE_SYSTEM_ENTRIES", "")
    for item in extra.split(","):
        cleaned = item.strip().strip("/")
        if cleaned:
            entries.add(cleaned)
    if (WORKSPACE / ".git").exists():
        try:
            proc = subprocess.run(
                ["git", "-C", str(WORKSPACE), "ls-files", "-z"],
                capture_output=True,
                timeout=10,
            )
            if proc.returncode == 0 and proc.stdout:
                for raw in proc.stdout.split(b"\x00"):
                    if raw:
                        top = raw.decode("utf-8", "replace").split("/", 1)[0]
                        if top:
                            entries.add(top)
        except Exception:
            pass
    return entries


def collect_chrome_allowlist(chrome_root: Path | None = None):
    """Collect only explicitly allowlisted Chromium persistence artifacts."""
    root = chrome_root or CHROME_PROFILE
    default_dir = root / "Default"
    selected: list[str] = []
    manifest_report: dict[str, dict] = {}
    skipped_oversized_idb: list[dict] = []
    total_bytes = 0

    for category, spec in CHROME_ALLOWLIST_MANIFEST.items():
        cat_items: list[str] = []
        cat_bytes = 0

        for rel_file in spec.get("files", ()):
            candidate = root / rel_file
            if candidate.is_file():
                rel = f".clouddive/chrome/{rel_file}"
                selected.append(rel)
                cat_items.append(rel)
                cat_bytes += path_size_bytes(candidate)

        for rel_file in spec.get("defaultFiles", ()):
            candidate = default_dir / rel_file
            if candidate.is_file():
                rel = f".clouddive/chrome/Default/{rel_file}"
                selected.append(rel)
                cat_items.append(rel)
                cat_bytes += path_size_bytes(candidate)

        for rel_dir in spec.get("defaultDirs", ()):
            candidate = default_dir / rel_dir
            if candidate.is_dir():
                rel = f".clouddive/chrome/Default/{rel_dir}"
                selected.append(rel)
                cat_items.append(rel)
                cat_bytes += path_size_bytes(candidate)

        for rel_dir, cap_bytes in spec.get("cappedSubdirs", ()):
            parent = default_dir / rel_dir
            if not parent.is_dir():
                continue
            for child in sorted(parent.iterdir(), key=lambda p: p.name):
                sz = path_size_bytes(child)
                if sz <= cap_bytes:
                    rel = f".clouddive/chrome/Default/{rel_dir}/{child.name}"
                    selected.append(rel)
                    cat_items.append(rel)
                    cat_bytes += sz
                else:
                    skipped_oversized_idb.append({"name": child.name, "bytes": sz, "capBytes": cap_bytes})

        manifest_report[category] = {"count": len(cat_items), "bytes": cat_bytes, "items": cat_items}
        total_bytes += cat_bytes

    return selected, {
        "strategy": "allowlist-manifest-v1",
        "chromeBytes": total_bytes,
        "categories": manifest_report,
        "skippedOversizedIdb": skipped_oversized_idb,
    }


def collect_archive_members():
    """Return (members, meta_summary, total_bytes) using pure Chromium allowlist + workspace entries."""
    chrome_members, chrome_manifest = collect_chrome_allowlist(CHROME_PROFILE)
    members = list(chrome_members)
    chrome_included = len(chrome_members) > 0

    local_included = False
    if LOCAL_TOOLCHAIN.is_dir():
        members.append(".clouddive/local")
        local_included = True

    config_included = False
    if DESKTOP_CONFIG.is_dir():
        members.append(".clouddive/config")
        config_included = True

    packages_included = False
    if PACKAGES_FILE.is_file():
        members.append(".clouddive/packages.txt")
        packages_included = True

    ignored = system_entries()
    user_entries = []
    total_bytes = chrome_manifest["chromeBytes"]
    if LOCAL_TOOLCHAIN.is_dir():
        total_bytes += path_size_bytes(LOCAL_TOOLCHAIN)
    if DESKTOP_CONFIG.is_dir():
        total_bytes += path_size_bytes(DESKTOP_CONFIG)

    for entry in sorted(WORKSPACE.iterdir(), key=lambda p: p.name):
        if entry.name in ignored:
            continue
        total_bytes += path_size_bytes(entry)
        user_entries.append(entry.name)
        members.append(entry.name)

    return members, {
        "chromeIncluded": chrome_included,
        "chromeAllowlist": chrome_manifest,
        "localIncluded": local_included,
        "configIncluded": config_included,
        "packagesIncluded": packages_included,
        "workspaceEntries": user_entries,
    }, total_bytes


def api_json(method, path, body=None, timeout=30):
    url = path if path.startswith("http://") or path.startswith("https://") else f"{API_BASE}{path}"
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {
        "Authorization": f"Bearer {get_cnb_token()}",
        "Accept": "application/json",
    }
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
            return resp.status, (json.loads(raw) if raw.strip() else {})
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            parsed = json.loads(raw) if raw.strip() else {}
        except Exception:
            parsed = {"raw": raw[:400]}
        finally:
            e.close()
        return e.code, parsed


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def download_release_asset(repo, tag, asset, dest_path, timeout=180):
    """Download a CNB release asset safely, never forwarding Bearer token across redirects."""
    candidates = []
    if asset.get("url"):
        candidates.append(asset["url"])
    encoded_name = urllib.parse.quote(asset["name"], safe="")
    candidates.append(f"{API_BASE}/{repo}/-/releases/download/{urllib.parse.quote(tag, safe='')}/{encoded_name}")

    opener = urllib.request.build_opener(_NoRedirect())
    last_err = None
    for url in candidates:
        try:
            req = urllib.request.Request(
                url,
                headers={"Authorization": f"Bearer {get_cnb_token()}", "Accept": "*/*"},
            )
            try:
                resp = opener.open(req, timeout=timeout)
                status = resp.status
            except urllib.error.HTTPError as e:
                if e.code in (301, 302, 303, 307, 308):
                    location = e.headers.get("Location")
                    e.close()
                    if not location:
                        raise RuntimeError(f"Redirect {e.code} without Location header")
                    req2 = urllib.request.Request(location, headers={"Accept": "*/*"})
                    with urllib.request.urlopen(req2, timeout=timeout) as r2, open(dest_path, "wb") as out:
                        shutil.copyfileobj(r2, out, length=1024 * 1024)
                    return
                e.close()
                raise
            with resp, open(dest_path, "wb") as out:
                if status != 200:
                    raise RuntimeError(f"Unexpected status {status}")
                shutil.copyfileobj(resp, out, length=1024 * 1024)
            return
        except Exception as e:
            last_err = e
    raise RuntimeError(f"Failed to download asset {asset.get('name')}: {last_err}")


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def ensure_release(repo):
    status, data = api_json("GET", f"/{repo}/-/releases/tags/{urllib.parse.quote(RELEASE_TAG, safe='')}")
    if status == 200 and data.get("id"):
        return data
    if status != 404:
        raise RuntimeError(f"Failed to query release {RELEASE_TAG}: HTTP {status} {data}")
    payload = {
        "tag_name": RELEASE_TAG,
        "target_commitish": os.environ.get("CNB_BRANCH", "main"),
        "name": "CloudDive Encrypted State Store",
        "body": "Auto-managed encrypted Chrome allowlist profile, user toolchain, desktop config & workspace snapshots.",
        "draft": False,
        "prerelease": True,
        "make_latest": "false",
    }
    status, created = api_json("POST", f"/{repo}/-/releases", payload)
    if status not in (200, 201) or not created.get("id"):
        raise RuntimeError(f"Failed to create release {RELEASE_TAG}: HTTP {status} {created}")
    return created


def upload_release_asset(repo, release_id, local_path, asset_name):
    size = os.path.getsize(local_path)
    status, info = api_json(
        "POST",
        f"/{repo}/-/releases/{release_id}/asset-upload-url",
        {"asset_name": asset_name, "size": size, "overwrite": True},
    )
    if status not in (200, 201) or not info.get("upload_url") or not info.get("verify_url"):
        raise RuntimeError(f"Failed to get upload URL: HTTP {status} {info}")

    upload_url = info["upload_url"]
    verify_url = info["verify_url"]

    proc = subprocess.run(
        ["curl", "-fsS", "--max-time", "300", "-X", "PUT", "-T", str(local_path), upload_url],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"Asset PUT failed (rc={proc.returncode}): {proc.stderr[:300]}")

    sep = "&" if "?" in verify_url else "?"
    confirm_url = verify_url if "ttl=" in verify_url else f"{verify_url}{sep}ttl=0"
    v_status, v_data = api_json("POST", confirm_url, None, timeout=60)
    if v_status not in (200, 201, 204):
        raise RuntimeError(f"Asset confirm failed: HTTP {v_status} {v_data}")


def prune_old_assets(repo, release_id):
    status, rel = api_json("GET", f"/{repo}/-/releases/{release_id}")
    if status != 200:
        return
    assets = [
        a for a in (rel.get("assets") or [])
        if isinstance(a, dict)
        and str(a.get("name", "")).startswith(ARCHIVE_PREFIX)
        and str(a.get("name", "")).endswith(ARCHIVE_SUFFIX)
    ]
    assets.sort(key=lambda a: a.get("name", ""), reverse=True)
    for old in assets[KEEP_SNAPSHOTS:]:
        aid = old.get("id")
        if aid:
            api_json("DELETE", f"/{repo}/-/releases/{release_id}/assets/{aid}")


# ---------------------------------------------------------------------------
# GitHub Releases Encrypted Storage Backend
# ---------------------------------------------------------------------------


def github_api_json(method, path, body=None, timeout=30):
    base = _github_api_base()
    url = path if path.startswith("http://") or path.startswith("https://") else f"{base}{path}"
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {
        "Authorization": f"Bearer {get_github_token()}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "clouddive-state/1.0",
    }
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
            return resp.status, (json.loads(raw) if raw.strip() else {})
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            parsed = json.loads(raw) if raw.strip() else {}
        except Exception:
            parsed = {"raw": raw[:400]}
        finally:
            e.close()
        return e.code, parsed


def ensure_github_release(repo):
    tag_q = urllib.parse.quote(RELEASE_TAG, safe="")
    status, data = github_api_json("GET", f"/repos/{repo}/releases/tags/{tag_q}")
    if status == 200 and data.get("id"):
        return data
    if status != 404:
        raise RuntimeError(f"Failed to query GitHub release {RELEASE_TAG}: HTTP {status} {data}")
    payload = {
        "tag_name": RELEASE_TAG,
        "target_commitish": os.environ.get("GITHUB_REF_NAME") or os.environ.get("CLOUDDIVE_DEFAULT_BRANCH") or "main",
        "name": "CloudDive Encrypted State Store",
        "body": "Auto-managed encrypted Chrome allowlist profile, user toolchain, desktop config & workspace snapshots.",
        "draft": False,
        "prerelease": True,
        "make_latest": "false",
    }
    status, created = github_api_json("POST", f"/repos/{repo}/releases", payload)
    if status not in (200, 201) or not created.get("id"):
        raise RuntimeError(f"Failed to create GitHub release {RELEASE_TAG}: HTTP {status} {created}")
    return created


def download_github_release_asset(repo, asset, dest_path, timeout=180):
    """Download a GitHub release asset safely, never forwarding Bearer token across redirects."""
    base = _github_api_base()
    candidates = []
    if asset.get("url"):
        candidates.append(asset["url"])
    if asset.get("id") is not None:
        candidates.append(f"{base}/repos/{repo}/releases/assets/{asset['id']}")

    opener = urllib.request.build_opener(_NoRedirect())
    last_err = None
    for url in candidates:
        try:
            req = urllib.request.Request(
                url,
                headers={
                    "Authorization": f"Bearer {get_github_token()}",
                    "Accept": "application/octet-stream",
                    "X-GitHub-Api-Version": "2022-11-28",
                    "User-Agent": "clouddive-state/1.0",
                },
            )
            try:
                resp = opener.open(req, timeout=timeout)
                status = resp.status
            except urllib.error.HTTPError as e:
                if e.code in (301, 302, 303, 307, 308):
                    location = e.headers.get("Location")
                    e.close()
                    if not location:
                        raise RuntimeError(f"Redirect {e.code} without Location header")
                    req2 = urllib.request.Request(location, headers={"Accept": "*/*", "User-Agent": "clouddive-state/1.0"})
                    with urllib.request.urlopen(req2, timeout=timeout) as r2, open(dest_path, "wb") as out:
                        shutil.copyfileobj(r2, out, length=1024 * 1024)
                    return
                e.close()
                raise
            with resp, open(dest_path, "wb") as out:
                if status != 200:
                    raise RuntimeError(f"Unexpected status {status}")
                shutil.copyfileobj(resp, out, length=1024 * 1024)
            return
        except Exception as e:
            last_err = e
    raise RuntimeError(f"Failed to download GitHub asset {asset.get('name')}: {last_err}")


def upload_github_release_asset(repo, release, local_path, asset_name, timeout=300):
    """Stream-upload encrypted asset to GitHub Releases in pure Python (token stays in process memory)."""
    release_id = release["id"]
    # Remove an existing asset with identical name if present to allow idempotent overwrite.
    for existing in (release.get("assets") or []):
        if isinstance(existing, dict) and existing.get("name") == asset_name and existing.get("id") is not None:
            github_api_json("DELETE", f"/repos/{repo}/releases/assets/{existing['id']}")

    raw_upload_url = str(release.get("upload_url") or "").strip()
    if raw_upload_url:
        upload_endpoint = re.sub(r"\{[^}]*\}", "", raw_upload_url)
    else:
        upload_endpoint = f"{_github_upload_base()}/repos/{repo}/releases/{release_id}/assets"

    sep = "&" if "?" in upload_endpoint else "?"
    full_url = f"{upload_endpoint}{sep}name={urllib.parse.quote(asset_name, safe='')}"
    parsed = urllib.parse.urlparse(full_url)
    conn_cls = http.client.HTTPSConnection if parsed.scheme == "https" else http.client.HTTPConnection
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    path_q = parsed.path + (f"?{parsed.query}" if parsed.query else "")
    size = os.path.getsize(local_path)

    conn = conn_cls(parsed.hostname, port, timeout=timeout)
    try:
        conn.putrequest("POST", path_q)
        conn.putheader("Host", parsed.netloc)
        conn.putheader("Authorization", f"Bearer {get_github_token()}")
        conn.putheader("Accept", "application/vnd.github+json")
        conn.putheader("X-GitHub-Api-Version", "2022-11-28")
        conn.putheader("User-Agent", "clouddive-state/1.0")
        conn.putheader("Content-Type", "application/octet-stream")
        conn.putheader("Content-Length", str(size))
        conn.endheaders()

        with open(local_path, "rb") as f:
            while True:
                chunk = f.read(256 * 1024)
                if not chunk:
                    break
                conn.send(chunk)

        resp = conn.getresponse()
        body = resp.read().decode("utf-8", "replace")
        if resp.status not in (200, 201):
            raise RuntimeError(f"GitHub asset upload failed: HTTP {resp.status} {body[:400]}")
        return json.loads(body) if body.strip() else {"ok": True}
    finally:
        conn.close()


def prune_github_old_assets(repo, release_id):
    status, rel = github_api_json("GET", f"/repos/{repo}/releases/{release_id}")
    if status != 200:
        return
    assets = [
        a for a in (rel.get("assets") or [])
        if isinstance(a, dict)
        and str(a.get("name", "")).startswith(ARCHIVE_PREFIX)
        and str(a.get("name", "")).endswith(ARCHIVE_SUFFIX)
    ]
    assets.sort(key=lambda a: a.get("name", ""), reverse=True)
    for old in assets[KEEP_SNAPSHOTS:]:
        aid = old.get("id")
        if aid is not None:
            github_api_json("DELETE", f"/repos/{repo}/releases/assets/{aid}")


def clean_chrome_locks():
    for name in ("SingletonLock", "SingletonCookie", "SingletonSocket"):
        (CHROME_PROFILE / name).unlink(missing_ok=True)


def ensure_restore_on_startup_pref():
    prefs = CHROME_PROFILE / "Default" / "Preferences"
    prefs.parent.mkdir(parents=True, exist_ok=True)
    try:
        data = json.loads(prefs.read_text("utf-8")) if prefs.exists() else {}
    except Exception:
        data = {}
    if not isinstance(data, dict):
        data = {}
    data.setdefault("session", {})["restore_on_startup"] = 1
    prefs.write_text(json.dumps(data), "utf-8")


def detach_automation_browser(timeout=4.0):
    """Ask the UDS automation daemon to release its CDP connection before Chrome exits."""
    if not AUTOMATION_SOCK.exists():
        return
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(timeout)
    try:
        s.connect(str(AUTOMATION_SOCK))
        req = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "browser.detach", "params": {}}) + "\n"
        s.sendall(req.encode("utf-8"))
        s.recv(4096)
    except OSError:
        pass
    finally:
        s.close()


def _send_cdp_browser_close(ws_url: str, timeout: float = 8.0) -> None:
    parsed = urllib.parse.urlparse(ws_url)
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or 9222
    path = parsed.path or "/"
    if parsed.query:
        path += "?" + parsed.query

    nonce = base64.b64encode(os.urandom(16)).decode("ascii")
    handshake = (
        f"GET {path} HTTP/1.1\r\n"
        f"Host: {host}:{port}\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        f"Sec-WebSocket-Key: {nonce}\r\n"
        "Sec-WebSocket-Version: 13\r\n\r\n"
    ).encode("ascii")

    with socket.create_connection((host, port), timeout=timeout) as sock:
        sock.settimeout(timeout)
        sock.sendall(handshake)
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = sock.recv(4096)
            if not chunk:
                raise RuntimeError("CDP socket closed during handshake")
            buf += chunk
        if b"101 " not in buf.split(b"\r\n", 1)[0]:
            raise RuntimeError("CDP handshake rejected")

        body = json.dumps({"id": 1, "method": "Browser.close"}).encode("utf-8")
        mask = os.urandom(4)
        n = len(body)
        hdr = bytearray([0x81])
        if n < 126:
            hdr.append(0x80 | n)
        elif n < 65536:
            hdr.append(0x80 | 126)
            hdr.extend(struct.pack("!H", n))
        else:
            hdr.append(0x80 | 127)
            hdr.extend(struct.pack("!Q", n))
        hdr.extend(mask)
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(body))
        sock.sendall(bytes(hdr) + masked)
        try:
            while sock.recv(4096):
                pass
        except (socket.timeout, OSError):
            pass


def chrome_running() -> bool:
    return subprocess.run(
        ["pgrep", "-f", f"[-]-user-data-dir={CHROME_PROFILE}"],
        capture_output=True,
    ).returncode == 0


def close_chrome_gracefully():
    """Detach automation CDP client and ask Chrome to exit cleanly so SQLite/LevelDB flush."""
    detach_automation_browser()
    if not chrome_running():
        return

    cdp_port = os.environ.get("CLOUDDIVE_CDP_PORT", "9222")
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{cdp_port}/json/version", timeout=4) as r:
            ws_url = json.loads(r.read().decode("utf-8")).get("webSocketDebuggerUrl")
        if ws_url:
            _send_cdp_browser_close(ws_url, timeout=8)
    except Exception:
        pass

    for _ in range(75):
        if not chrome_running():
            return
        time.sleep(0.2)

    subprocess.run(["pkill", "-TERM", "-f", f"[-]-user-data-dir={CHROME_PROFILE}"], capture_output=True)
    for _ in range(50):
        if not chrome_running():
            return
        time.sleep(0.2)

    raise RuntimeError("Chrome did not exit gracefully; refusing to archive inconsistent profile.")


def do_restore():
    ensure_state_dir()
    with INIT_LOCK.open("a+") as gate:
        fcntl.flock(gate, fcntl.LOCK_EX)
        if READY_FILE.exists():
            meta = json.loads(LAST_RESTORE_FILE.read_text("utf-8")) if LAST_RESTORE_FILE.exists() else {}
            return {
                "ok": not RESTORE_FAILED_FILE.exists(),
                "alreadyReady": True,
                "restoreFailed": RESTORE_FAILED_FILE.exists(),
                **meta,
            }

        DOWNLOADS.mkdir(parents=True, exist_ok=True)
        CHROME_PROFILE.mkdir(parents=True, exist_ok=True)
        (LOCAL_TOOLCHAIN / "bin").mkdir(parents=True, exist_ok=True)
        DESKTOP_CONFIG.mkdir(parents=True, exist_ok=True)

        backend = detect_backend()
        if is_ephemeral():
            result = {
                "ok": True,
                "backend": backend,
                "ephemeral": True,
                "skipped": True,
                "reason": "ephemeral",
                "restored": False,
                "fresh": True,
                "restoreFailed": False,
            }
            LAST_RESTORE_FILE.write_text(json.dumps(result, ensure_ascii=False), "utf-8")
            SAVED_CLEAN_FILE.write_text(
                json.dumps({"savedAt": "boot-ephemeral", "reason": "ephemeral", "ephemeral": True}, ensure_ascii=False),
                "utf-8",
            )
            READY_FILE.touch()
            return result

        repo = get_repo_slug(backend)
        enc_path = STATE_DIR / "restore.enc"
        tar_path = STATE_DIR / "restore.tar.zst"
        enc_path.unlink(missing_ok=True)
        tar_path.unlink(missing_ok=True)

        result = {"ok": True, "backend": backend, "restored": False, "fresh": False, "restoreFailed": False}
        try:
            tag_q = urllib.parse.quote(RELEASE_TAG, safe="")
            if backend == "github":
                status, rel = github_api_json("GET", f"/repos/{repo}/releases/tags/{tag_q}")
            else:
                status, rel = api_json("GET", f"/{repo}/-/releases/tags/{tag_q}")
            if status == 404:
                result["fresh"] = True
            elif status != 200:
                raise RuntimeError(f"Failed to query state release ({backend}): HTTP {status}")
            else:
                assets = [
                    a for a in (rel.get("assets") or [])
                    if isinstance(a, dict)
                    and str(a.get("name", "")).startswith(ARCHIVE_PREFIX)
                    and str(a.get("name", "")).endswith(ARCHIVE_SUFFIX)
                ]
                assets.sort(key=lambda a: a.get("name", ""), reverse=True)
                if not assets:
                    result["fresh"] = True
                else:
                    latest = assets[0]
                    if backend == "github":
                        download_github_release_asset(repo, latest, enc_path)
                    else:
                        download_release_asset(repo, RELEASE_TAG, latest, enc_path)
                    dec = subprocess.run(
                        ["node", str(RUNTIME_DIR / "crypto-stream.mjs"), "decrypt", str(enc_path), str(tar_path)],
                        capture_output=True,
                        text=True,
                        timeout=180,
                    )
                    if dec.returncode != 0:
                        raise RuntimeError(f"Decrypt failed: {dec.stderr.strip()[:250]}")
                    zstd_dec = subprocess.Popen(
                        ["zstd", "-dc", str(tar_path)],
                        stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE,
                    )
                    ext = subprocess.Popen(
                        ["tar", "-xf", "-", "-C", str(WORKSPACE)],
                        stdin=zstd_dec.stdout,
                        stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE,
                    )
                    assert zstd_dec.stdout is not None
                    zstd_dec.stdout.close()
                    _, ext_err = ext.communicate(timeout=300)
                    _, zstd_err = zstd_dec.communicate(timeout=60)
                    if zstd_dec.returncode != 0 or ext.returncode != 0:
                        err_txt = (zstd_err + ext_err).decode("utf-8", "replace").strip()
                        raise RuntimeError(f"Tar extract failed: {err_txt[:250]}")
                    result["restored"] = True
                    result["archive"] = latest["name"]
                    result["encryptedBytes"] = os.path.getsize(enc_path)
        except Exception as err:
            RESTORE_FAILED_FILE.write_text(str(err)[:500], "utf-8")
            result["ok"] = False
            result["restoreFailed"] = True
            result["error"] = str(err)[:500]
        finally:
            enc_path.unlink(missing_ok=True)
            tar_path.unlink(missing_ok=True)
            clean_chrome_locks()
            ensure_restore_on_startup_pref()
            LAST_RESTORE_FILE.write_text(json.dumps(result, ensure_ascii=False), "utf-8")
            READY_FILE.touch()

        return result


def do_save(reason="manual", force=False, restart_chrome=False):
    ensure_state_dir()
    with SAVE_LOCK.open("a+") as gate:
        fcntl.flock(gate, fcntl.LOCK_EX)

        if is_ephemeral():
            return {"ok": True, "skipped": True, "reason": "ephemeral", "ephemeral": True}

        if not READY_FILE.exists() and not force:
            return {"ok": True, "skipped": True, "reason": "not-ready"}
        if RESTORE_FAILED_FILE.exists() and not force:
            return {
                "ok": False,
                "restoreFailed": True,
                "error": "restore-failed marker is present; refusing to overwrite existing remote archive.",
            }
        if reason in ("sigterm", "endstage", "idle-timeout") and SAVED_CLEAN_FILE.exists() and not force:
            return {"ok": True, "skipped": True, "reason": "already-saved-clean"}

        close_chrome_gracefully()
        clean_chrome_locks()

        members, summary, total_user_bytes = collect_archive_members()
        if total_user_bytes > MAX_WORKSPACE_BYTES:
            raise RuntimeError(
                f"Workspace user data ({total_user_bytes} bytes) exceeds limit ({MAX_WORKSPACE_BYTES} bytes)."
            )

        backend = detect_backend()
        PROFILE_PARENT.mkdir(parents=True, exist_ok=True)
        meta_path = PROFILE_PARENT / "state-meta.json"
        meta = {
            "savedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "backend": backend,
            "reason": reason,
            **summary,
            "sn": os.environ.get("CODESPACE_NAME") or os.environ.get("CNB_BUILD_ID") or "",
        }
        meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=2), "utf-8")
        members.append(".clouddive/state-meta.json")

        ts = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        asset_name = f"{ARCHIVE_PREFIX}{ts}{ARCHIVE_SUFFIX}"
        tar_path = STATE_DIR / "save.tar.zst"
        enc_path = STATE_DIR / asset_name
        tar_path.unlink(missing_ok=True)
        enc_path.unlink(missing_ok=True)

        try:
            tar_cmd = ["tar"]
            for pat in WORKSPACE_BUILD_IGNORES:
                tar_cmd.append(f"--exclude={pat}")
            tar_cmd.extend(["-cf", "-", "-C", str(WORKSPACE), *members])

            tar_proc = subprocess.Popen(tar_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            zstd_proc = subprocess.Popen(
                ["zstd", "-T0", "-3", "-f", "-q", "-o", str(tar_path)],
                stdin=tar_proc.stdout,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            assert tar_proc.stdout is not None
            tar_proc.stdout.close()
            _, zstd_err = zstd_proc.communicate(timeout=300)
            _, tar_err = tar_proc.communicate(timeout=60)
            if tar_proc.returncode > 1 or zstd_proc.returncode != 0 or not tar_path.is_file() or tar_path.stat().st_size == 0:
                err_txt = (tar_err + zstd_err).decode("utf-8", "replace").strip()
                raise RuntimeError(f"tar/zstd archive failed (tar={tar_proc.returncode}, zstd={zstd_proc.returncode}): {err_txt[:300]}")

            enc = subprocess.run(
                ["node", str(RUNTIME_DIR / "crypto-stream.mjs"), "encrypt", str(tar_path), str(enc_path)],
                capture_output=True,
                text=True,
                timeout=180,
            )
            if enc.returncode != 0 or not enc_path.is_file():
                raise RuntimeError(f"Encryption failed: {enc.stderr[:300]}")

            enc_bytes = enc_path.stat().st_size
            enc_sha = sha256_file(enc_path)
            repo = get_repo_slug(backend)
            if backend == "github":
                rel = ensure_github_release(repo)
                upload_github_release_asset(repo, rel, enc_path, asset_name)
                prune_github_old_assets(repo, rel["id"])
            else:
                rel = ensure_release(repo)
                upload_release_asset(repo, rel["id"], enc_path, asset_name)
                prune_old_assets(repo, rel["id"])

            saved_info = {
                "ok": True,
                "backend": backend,
                "archive": asset_name,
                "bytes": enc_bytes,
                "sha256": enc_sha,
                "savedAt": meta["savedAt"],
                "reason": reason,
                **summary,
            }
            SAVED_CLEAN_FILE.write_text(json.dumps(saved_info, ensure_ascii=False), "utf-8")
        finally:
            tar_path.unlink(missing_ok=True)
            enc_path.unlink(missing_ok=True)

        if restart_chrome:
            session_script = RUNTIME_DIR / "desktop-session.sh"
            if session_script.is_file():
                subprocess.run(["bash", str(session_script), "ensure-chrome"], check=False, timeout=60)
                saved_info["chromeRestarted"] = True

        return saved_info


def main():
    parser = argparse.ArgumentParser(description="CloudDive encrypted allowlist state manager")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("restore")
    p_save = sub.add_parser("save")
    p_save.add_argument("--reason", default="manual")
    p_save.add_argument("--force", action="store_true")
    p_save.add_argument("--restart-chrome", action="store_true")
    args = parser.parse_args()

    try:
        if args.cmd == "restore":
            res = do_restore()
        else:
            res = do_save(reason=args.reason, force=args.force, restart_chrome=args.restart_chrome)
        print(json.dumps(res, ensure_ascii=False))
        sys.exit(0 if res.get("ok") else 1)
    except Exception as err:
        print(json.dumps({"ok": False, "error": str(err)[:500]}, ensure_ascii=False))
        sys.exit(1)


if __name__ == "__main__":
    main()
