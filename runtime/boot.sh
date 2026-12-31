#!/usr/bin/env bash
set -euo pipefail

RUNTIME_DIR="${CLOUDDIVE_RUNTIME_DIR:-/opt/clouddive/runtime}"
DEFAULTS_DIR="${CLOUDDIVE_DEFAULTS_DIR:-/opt/clouddive/desktop-defaults}"
STATE_DIR="${CLOUDDIVE_STATE_DIR:-/tmp/clouddive}"
RUN_DIR="${CLOUDDIVE_RUN_DIR:-/tmp/clouddive-run}"
WORKSPACE_DIR="${CLOUDDIVE_WORKSPACE:-/workspace}"
PORT="${CLOUDDIVE_PORT:-18866}"
export CLOUDDIVE_PORT="$PORT"

# Best-effort guard: ensure root-anchored `/.clouddive/` is locally excluded in
# `$WORKSPACE_DIR/.git/info/exclude` before modifying PATH or creating runtime state.
# Strictly uses trusted system PATH, `env -i`, `cd /`, `/usr/bin/git`, and isolated
# `/usr/bin/python3 -I -S -B` with step-by-step `dir_fd` (`O_DIRECTORY | O_NOFOLLOW`) pinning.
# Rejects gitfiles/linked worktrees, business dirs, symlinks, hardlinks, read-only (`0444`)
# files, concurrent modifications, and non-regular files; safely skips on any error without
# aborting boot.
ensure_workspace_git_exclude() {
  (
    set +e
    export PATH="/usr/sbin:/usr/bin:/sbin:/bin"
    [ -n "${WORKSPACE_DIR:-}" ] || exit 0
    [ -d "$WORKSPACE_DIR" ] || exit 0
    [ -x /usr/bin/env ] || exit 0
    [ -x /usr/bin/git ] || exit 0
    [ -x /usr/bin/python3 ] || exit 0

    _ws_real="$(cd -P -- "$WORKSPACE_DIR" 2>/dev/null && pwd -P)" || exit 0
    [ -n "$_ws_real" ] || exit 0
    [ -d "$_ws_real/.git" ] && [ ! -L "$_ws_real/.git" ] || exit 0

    # Never keep the repo root as cwd when invoking git/python helpers.
    cd / 2>/dev/null || exit 0

    _git_top="$(/usr/bin/env -i PATH="/usr/sbin:/usr/bin:/sbin:/bin" LC_ALL=C \
      /usr/bin/git -C "$_ws_real" rev-parse --show-toplevel 2>/dev/null)" || exit 0
    _top_real="$(cd -P -- "$_git_top" 2>/dev/null && pwd -P)" || exit 0
    [ "$_top_real" = "$_ws_real" ] || exit 0

    _exclude_raw="$(/usr/bin/env -i PATH="/usr/sbin:/usr/bin:/sbin:/bin" LC_ALL=C \
      /usr/bin/git -C "$_ws_real" rev-parse --path-format=absolute --git-path info/exclude 2>/dev/null)" || \
      _exclude_raw="$(/usr/bin/env -i PATH="/usr/sbin:/usr/bin:/sbin:/bin" LC_ALL=C \
      /usr/bin/git -C "$_ws_real" rev-parse --git-path info/exclude 2>/dev/null)" || exit 0
    [ -n "$_exclude_raw" ] || exit 0

    /usr/bin/env -i PATH="/usr/sbin:/usr/bin:/sbin:/bin" LC_ALL=C \
      /usr/bin/python3 -I -S -B - "$_ws_real" "$_exclude_raw" <<'PYEOF' 2>/dev/null || exit 0
import errno
import fcntl
import os
import stat
import sys
import time

RULE = b"/.clouddive/"
LOCK_NAME = ".clouddive-exclude.lock"
TARGET_NAME = "exclude"
DIR_FLAGS = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
LOCK_FLAGS = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
RDWR_APPEND_FLAGS = os.O_RDWR | os.O_APPEND | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
CREAT_EXCL_FLAGS = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)


def _read_all_fd(fd, max_bytes=4 * 1024 * 1024):
    os.lseek(fd, 0, os.SEEK_SET)
    chunks = []
    total = 0
    while True:
        chunk = os.read(fd, 65536)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            return None
        chunks.append(chunk)
    return b"".join(chunks)


def _write_all_fd(fd, data):
    view = memoryview(data)
    written = 0
    while written < len(view):
        written += os.write(fd, view[written:])


def _is_writable_file(info_fd, st):
    if (st.st_mode & 0o222) == 0:
        return False
    if os.geteuid() != 0:
        try:
            if not os.access(TARGET_NAME, os.W_OK, dir_fd=info_fd):
                return False
        except (NotImplementedError, OSError):
            return False
    return True


def main():
    ws_real = os.path.realpath(sys.argv[1])
    raw_exclude = sys.argv[2]
    if not os.path.isabs(raw_exclude):
        raw_exclude = os.path.join(ws_real, raw_exclude)
    cand = os.path.normpath(raw_exclude)

    git_dir = os.path.join(ws_real, ".git")
    if cand != git_dir and not cand.startswith(git_dir + os.sep):
        return 0
    rel = os.path.relpath(cand, git_dir)
    if not rel or rel in (".", "..") or rel.startswith(".." + os.sep) or os.path.isabs(rel):
        return 0
    parts = [p for p in rel.split(os.sep) if p]
    if not parts or parts[-1] != TARGET_NAME or any(p in (".", "..") for p in parts):
        return 0

    ws_fd = None
    cur_fd = None
    try:
        ws_fd = os.open(ws_real, DIR_FLAGS)
        ws_st = os.fstat(ws_fd)
        if not stat.S_ISDIR(ws_st.st_mode):
            return 0
        # Pin `.git` via dir_fd + O_DIRECTORY | O_NOFOLLOW (rejects gitfiles and symlinks atomically).
        cur_fd = os.open(".git", DIR_FLAGS, dir_fd=ws_fd)
        git_st = os.fstat(cur_fd)
        if not stat.S_ISDIR(git_st.st_mode):
            return 0
        os.close(ws_fd)
        ws_fd = None

        # Step-by-step dir_fd traversal to `info` (eliminates TOCTOU directory symlink swaps).
        for seg in parts[:-1]:
            try:
                next_fd = os.open(seg, DIR_FLAGS, dir_fd=cur_fd)
            except FileNotFoundError:
                try:
                    os.mkdir(seg, 0o755, dir_fd=cur_fd)
                except FileExistsError:
                    pass
                except OSError:
                    return 0
                try:
                    next_fd = os.open(seg, DIR_FLAGS, dir_fd=cur_fd)
                except OSError:
                    return 0
            except OSError:
                return 0
            nxt_st = os.fstat(next_fd)
            if not stat.S_ISDIR(nxt_st.st_mode):
                os.close(next_fd)
                return 0
            os.close(cur_fd)
            cur_fd = next_fd

        info_fd = cur_fd
    except OSError:
        if ws_fd is not None:
            try:
                os.close(ws_fd)
            except OSError:
                pass
        if cur_fd is not None:
            try:
                os.close(cur_fd)
            except OSError:
                pass
        return 0

    lock_fd = None
    try:
        # Kernel-managed flock on a pinned dir_fd regular file: automatically released on process exit/crash,
        # never deletes or steals a live holder's lock file.
        try:
            lock_fd = os.open(LOCK_NAME, LOCK_FLAGS, 0o600, dir_fd=info_fd)
        except OSError:
            return 0
        lst = os.fstat(lock_fd)
        if not stat.S_ISREG(lst.st_mode) or lst.st_nlink != 1:
            return 0

        locked = False
        for _ in range(25):
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                locked = True
                break
            except OSError as exc:
                if exc.errno in (errno.EAGAIN, errno.EWOULDBLOCK, errno.EACCES):
                    time.sleep(0.025)
                    continue
                return 0
        if not locked:
            return 0

        try:
            pre_st = os.stat(TARGET_NAME, dir_fd=info_fd, follow_symlinks=False)
        except FileNotFoundError:
            pre_st = None
        except OSError:
            return 0

        if pre_st is None:
            # Atomic create-only for missing exclude file (never clobbers concurrent external creation).
            try:
                cfd = os.open(TARGET_NAME, CREAT_EXCL_FLAGS, 0o644, dir_fd=info_fd)
            except FileExistsError:
                return 0
            except OSError:
                return 0
            try:
                _write_all_fd(cfd, RULE + b"\n")
                try:
                    os.fsync(cfd)
                except OSError:
                    pass
            finally:
                os.close(cfd)
            return 0

        if not stat.S_ISREG(pre_st.st_mode) or pre_st.st_nlink != 1:
            return 0
        if not _is_writable_file(info_fd, pre_st):
            return 0

        # Open verified existing exclude via O_RDWR | O_APPEND | O_NOFOLLOW on pinned info_fd
        # and append ONLY the missing rule — NEVER read-snapshot + os.replace over concurrent edits!
        try:
            fd = os.open(TARGET_NAME, RDWR_APPEND_FLAGS, dir_fd=info_fd)
        except OSError:
            return 0
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or not _is_writable_file(info_fd, st):
                return 0
            raw_bytes = _read_all_fd(fd)
            if raw_bytes is None:
                return 0
            # Exact line match (strip only \r/\n via bytes.splitlines(); preserve leading/trailing spaces).
            if any(line == RULE for line in raw_bytes.splitlines()):
                return 0

            # Re-check current EOF byte before kernel-atomic O_APPEND write so we respect any
            # concurrent external writer without ever overwriting its rules.
            cur_size = os.fstat(fd).st_size
            prefix = b""
            if cur_size > 0:
                if cur_size > len(raw_bytes):
                    extra = os.pread(fd, min(cur_size - len(raw_bytes), 4 * 1024 * 1024), len(raw_bytes))
                    if any(line == RULE for line in extra.splitlines()):
                        return 0
                last_byte = os.pread(fd, 1, cur_size - 1)
                if last_byte != b"\n":
                    prefix = b"\n"
            _write_all_fd(fd, prefix + RULE + b"\n")
            try:
                os.fsync(fd)
            except OSError:
                pass
        finally:
            os.close(fd)
        return 0
    except OSError:
        return 0
    finally:
        if lock_fd is not None:
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_UN)
            except OSError:
                pass
            try:
                os.close(lock_fd)
            except OSError:
                pass
        try:
            os.close(info_fd)
        except OSError:
            pass


raise SystemExit(main())
PYEOF
  ) || true
}
ensure_workspace_git_exclude

export PATH="${WORKSPACE_DIR}/.clouddive/local/bin:${PATH}"
export XDG_CONFIG_HOME="${WORKSPACE_DIR}/.clouddive/config"
export GTK_IM_MODULE="${GTK_IM_MODULE:-fcitx}"
export QT_IM_MODULE="${QT_IM_MODULE:-fcitx}"
export XMODIFIERS="${XMODIFIERS:-@im=fcitx}"
export SDL_IM_MODULE="${SDL_IM_MODULE:-fcitx}"

mkdir -p "$STATE_DIR" "$RUN_DIR" \
  "$WORKSPACE_DIR/downloads" \
  "$WORKSPACE_DIR/.clouddive/chrome" \
  "$WORKSPACE_DIR/.clouddive/local/bin" \
  "$WORKSPACE_DIR/.clouddive/config"
chmod 700 "$RUN_DIR" 2>/dev/null || true

# Ensure viewer static assets are present if running outside the baked image.
if [ ! -e "$RUNTIME_DIR/viewer/index.html" ] && [ -f "$RUNTIME_DIR/viewer.html" ]; then
  mkdir -p "$RUNTIME_DIR/viewer"
  cp -f "$RUNTIME_DIR/viewer.html" "$RUNTIME_DIR/viewer/index.html"
fi
for _vmod in viewer-math.mjs viewer-overlay.mjs viewer-drawer.mjs viewer-chat.mjs viewer-audio.mjs live-audio.mjs; do
  if [ -f "$RUNTIME_DIR/$_vmod" ]; then
    mkdir -p "$RUNTIME_DIR/viewer"
    cp -f "$RUNTIME_DIR/$_vmod" "$RUNTIME_DIR/viewer/$_vmod"
  fi
done
if [ ! -e "$RUNTIME_DIR/viewer/core" ] && [ -d /usr/share/novnc/core ]; then
  ln -sfn /usr/share/novnc/core "$RUNTIME_DIR/viewer/core"
fi
if [ ! -e "$RUNTIME_DIR/viewer/vendor" ] && [ -d /usr/share/novnc/vendor ]; then
  ln -sfn /usr/share/novnc/vendor "$RUNTIME_DIR/viewer/vendor"
fi

# Detect backend dynamically (supports CNB, GitHub Codespaces, and standalone Docker).
BACKEND="$(printf '%s' "${CLOUDDIVE_BACKEND:-}" | tr '[:upper:]' '[:lower:]')"
if [ -z "$BACKEND" ]; then
  if [ "${CODESPACES:-}" = "true" ] || { [ -n "${CODESPACE_NAME:-}" ] && [ -z "${CNB_BUILD_ID:-}" ]; }; then
    BACKEND="github"
  else
    BACKEND="cnb"
  fi
fi
export CLOUDDIVE_BACKEND="$BACKEND"

if [ "$BACKEND" = "github" ] && [ -z "${CLOUDDIVE_REPO:-}" ] && [ -n "${GITHUB_REPOSITORY:-}" ]; then
  export CLOUDDIVE_REPO="$GITHUB_REPOSITORY"
fi

# Detect ephemeral mode, profile/lowMem, and optional privilege-drop settings from desktop-env.mjs.
IS_EPHEMERAL=0
DESK_PROFILE="standard"
DESK_LOW_MEM=0
DESK_DROP_PRIVILEGES=0
DESK_USER="clouddive"
DESK_ALLOW_SUDO=0
if command -v node >/dev/null 2>&1 && [ -f "$RUNTIME_DIR/desktop-env.mjs" ]; then
  while IFS= read -r -d '' _k && IFS= read -r -d '' _v; do
    case "$_k" in
      DESK_EPHEMERAL) IS_EPHEMERAL="$_v" ;;
      DESK_PROFILE) DESK_PROFILE="$_v" ;;
      DESK_LOW_MEM) DESK_LOW_MEM="$_v" ;;
      DESK_DROP_PRIVILEGES) DESK_DROP_PRIVILEGES="$_v" ;;
      DESK_USER) DESK_USER="$_v" ;;
      DESK_ALLOW_SUDO) DESK_ALLOW_SUDO="$_v" ;;
    esac
  done < <(node "$RUNTIME_DIR/desktop-env.mjs" --session-env)
else
  case "$(printf '%s' "${CLOUDDIVE_EPHEMERAL:-}" | tr '[:upper:]' '[:lower:]')" in
    1|true|yes|on) IS_EPHEMERAL=1 ;;
  esac
  if [ "$(printf '%s' "${CLOUDDIVE_PROFILE:-}" | tr '[:upper:]' '[:lower:]')" = "lite" ]; then
    DESK_PROFILE="lite"
    DESK_LOW_MEM=1
  else
    case "$(printf '%s' "${CLOUDDIVE_LOW_MEM:-}" | tr '[:upper:]' '[:lower:]')" in
      1|true|yes|on) DESK_LOW_MEM=1 ;;
    esac
  fi
fi

DROP_PRIVS_ACTIVE=0
TARGET_UID=""
TARGET_GID=""
TARGET_HOME=""
if [ "$DESK_DROP_PRIVILEGES" = "1" ] && [ "$(id -u)" -eq 0 ]; then
  if ! id -u "$DESK_USER" >/dev/null 2>&1; then
    echo "[clouddive] ERROR: CLOUDDIVE_DROP_PRIVILEGES=1 target user '${DESK_USER}' does not exist" >&2
    exit 1
  fi
  TARGET_UID="$(id -u "$DESK_USER")"
  TARGET_GID="$(id -g "$DESK_USER")"
  if [ "$TARGET_UID" -eq 0 ]; then
    echo "[clouddive] ERROR: CLOUDDIVE_DROP_PRIVILEGES=1 cannot target uid 0 user '${DESK_USER}'" >&2
    exit 1
  fi
  TARGET_HOME="$(getent passwd "$DESK_USER" 2>/dev/null | cut -d: -f6 || true)"
  [ -n "$TARGET_HOME" ] || TARGET_HOME="/home/${DESK_USER}"
  DROP_PRIVS_ACTIVE=1
  if [ "$DESK_ALLOW_SUDO" != "1" ]; then
    rm -f "/etc/sudoers.d/${DESK_USER}" 2>/dev/null || true
    gpasswd -d "$DESK_USER" sudo >/dev/null 2>&1 || true
  fi
fi

# Always require CLOUDDIVE_API_TOKEN so the single-port gateway is never exposed unauthenticated.
# Strict exception ONLY for public ephemeral demo auto-claim:
# requires IS_EPHEMERAL=1 AND CLOUDDIVE_DEMO_AUTO_CLAIM=1 AND empty CLOUDDIVE_API_TOKEN.
_trimmed_api_token="${CLOUDDIVE_API_TOKEN:-}"
_trimmed_api_token="${_trimmed_api_token#"${_trimmed_api_token%%[![:space:]]*}"}"
_trimmed_api_token="${_trimmed_api_token%"${_trimmed_api_token##*[![:space:]]}"}"
DEMO_AUTO_CLAIM=0
case "$(printf '%s' "${CLOUDDIVE_DEMO_AUTO_CLAIM:-}" | tr '[:upper:]' '[:lower:]')" in
  1|true|yes|on) DEMO_AUTO_CLAIM=1 ;;
esac
if [ -z "$_trimmed_api_token" ]; then
  if [ "$IS_EPHEMERAL" = "1" ] && [ "$DEMO_AUTO_CLAIM" = "1" ]; then
    if command -v node >/dev/null 2>&1; then
      _gen_token="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(24).toString("base64url"))')"
    elif command -v python3 >/dev/null 2>&1; then
      _gen_token="$(python3 -c 'import secrets; print(secrets.token_urlsafe(24), end="")')"
    else
      echo "[clouddive] ERROR: neither node nor python3 available to auto-generate demo token" >&2
      exit 1
    fi
    if [ "${#_gen_token}" -lt 16 ]; then
      echo "[clouddive] ERROR: auto-generated demo token failed length validation" >&2
      exit 1
    fi
    export CLOUDDIVE_API_TOKEN="$_gen_token"
    unset _gen_token
    export CLOUDDIVE_DEMO_CLAIM_ARMED="1"
    echo "[clouddive] ephemeral demo auto-claim armed: generated random 32-char strong token in memory (redacted; first browser on / unlocks once and locks)."
  else
    unset CLOUDDIVE_DEMO_CLAIM_ARMED
    echo "[clouddive] ERROR: required env var CLOUDDIVE_API_TOKEN is missing" >&2
    exit 1
  fi
else
  export CLOUDDIVE_API_TOKEN="$_trimmed_api_token"
  unset CLOUDDIVE_DEMO_CLAIM_ARMED
fi
unset _trimmed_api_token

RESTORE_RC=0
if [ "$BACKEND" = "docker" ]; then
  echo "[clouddive] standalone Docker mode (CLOUDDIVE_BACKEND=docker): using mounted local /workspace volume; skipping remote cloud archive restore."
  _ephem_bool="false"
  [ "$IS_EPHEMERAL" = "1" ] && _ephem_bool="true"
  printf '{"ok":true,"backend":"docker","ephemeral":%s,"localVolume":true,"skipped":true,"reason":"docker-local-volume","restored":false,"fresh":false,"restoreFailed":false}\n' "$_ephem_bool" > "$STATE_DIR/last-restore.json"
  touch "$STATE_DIR/ready"
elif [ "$IS_EPHEMERAL" = "1" ]; then
  echo "[clouddive] ephemeral mode enabled (CLOUDDIVE_EPHEMERAL=1, backend=${BACKEND}): skipping remote state restore."
  printf '{"ok":true,"backend":"%s","ephemeral":true,"skipped":true,"reason":"ephemeral","restored":false,"fresh":true,"restoreFailed":false}\n' "$BACKEND" > "$STATE_DIR/last-restore.json"
  touch "$STATE_DIR/ready"
else
  # Validate required persistence secrets without ever printing their values.
  if [ -z "${CLOUDDIVE_ARCHIVE_KEY:-}" ]; then
    echo "[clouddive] ERROR: required env var CLOUDDIVE_ARCHIVE_KEY is missing" >&2
    exit 1
  fi

  if [ "$BACKEND" = "github" ]; then
    if [ -z "${CLOUDDIVE_GH_TOKEN:-}${GITHUB_TOKEN:-}${GH_TOKEN:-}" ]; then
      echo "[clouddive] ERROR: required GitHub token (GITHUB_TOKEN / GH_TOKEN / CLOUDDIVE_GH_TOKEN) is missing" >&2
      exit 1
    fi
  else
    if [ -z "${CLOUDDIVE_CNB_TOKEN:-}${CNB_TOKEN:-}" ]; then
      echo "[clouddive] ERROR: required env var CNB_TOKEN is missing" >&2
      exit 1
    fi
  fi

  echo "[clouddive] restoring encrypted state (backend=${BACKEND})..."
  set +e
  RESTORE_OUT=$(python3 "$RUNTIME_DIR/state.py" restore)
  RESTORE_RC=$?
  set -e
  echo "[clouddive] restore rc=$RESTORE_RC result=$RESTORE_OUT"
fi

# Seed clean desktop defaults only where the user does not already have persisted config files.
if [ -d "$DEFAULTS_DIR" ]; then
  (
    cd "$DEFAULTS_DIR"
    find . -type f | while IFS= read -r rel; do
      target="${WORKSPACE_DIR}/.clouddive/config/${rel#./}"
      if [ ! -e "$target" ]; then
        mkdir -p "$(dirname "$target")"
        cp -f "$DEFAULTS_DIR/${rel#./}" "$target"
      fi
    done
  )
fi

# Link standard ~/.config app directories to persisted /workspace/.clouddive/config
link_user_desktop_config() {
  local base_home="$1"
  mkdir -p "${base_home}/.config"
  for app in openbox tint2 pcmanfm xfce4 fcitx5 mousepad gtk-3.0; do
    mkdir -p "${WORKSPACE_DIR}/.clouddive/config/${app}"
    if [ ! -L "${base_home}/.config/${app}" ]; then
      rm -rf "${base_home}/.config/${app}"
      ln -sfn "${WORKSPACE_DIR}/.clouddive/config/${app}" "${base_home}/.config/${app}"
    fi
  done
}

link_user_desktop_config "$HOME"
if [ "$DROP_PRIVS_ACTIVE" = "1" ]; then
  mkdir -p "$TARGET_HOME"
  if [ "$TARGET_HOME" != "$HOME" ]; then
    link_user_desktop_config "$TARGET_HOME"
  fi
  chown -R "${TARGET_UID}:${TARGET_GID}" \
    "$RUN_DIR" "$STATE_DIR" \
    "${WORKSPACE_DIR}/.clouddive" "${WORKSPACE_DIR}/downloads" \
    "${TARGET_HOME}/.config" 2>/dev/null || true
  chown "${TARGET_UID}:${TARGET_GID}" "$TARGET_HOME" 2>/dev/null || true
fi

# Mark clean right after a successful restore/fresh/ephemeral/docker boot so an idle shutdown skips redundant upload.
if [ "$BACKEND" = "docker" ]; then
  printf '{"savedAt":"boot-docker","reason":"docker-local-volume","localVolume":true}\n' > "$STATE_DIR/saved-clean"
elif [ "$IS_EPHEMERAL" = "1" ]; then
  printf '{"savedAt":"boot-ephemeral","reason":"ephemeral","ephemeral":true}\n' > "$STATE_DIR/saved-clean"
elif [ "$RESTORE_RC" -eq 0 ] && [ ! -f "$STATE_DIR/restore-failed" ]; then
  printf '{"savedAt":"boot-clean","reason":"boot"}\n' > "$STATE_DIR/saved-clean"
fi

# Resolve desktop resolution once (single source of truth shared by gateway, Xvfb, Chrome, and automation daemon).
DESK_W=1920
DESK_H=1080
if [ "$DESK_LOW_MEM" = "1" ] || [ "$DESK_PROFILE" = "lite" ]; then
  DESK_W=1280
  DESK_H=800
fi
RAW_RESOLUTION="${CLOUDDIVE_RESOLUTION:-}"
if [ -z "$RAW_RESOLUTION" ] && [ -f "$RUN_DIR/resolution" ]; then
  RAW_RESOLUTION="$(tr -d '[:space:]' < "$RUN_DIR/resolution" 2>/dev/null || true)"
fi
if command -v node >/dev/null 2>&1 && [ -f "$RUNTIME_DIR/resolution.mjs" ]; then
  CPU_COUNT="$(nproc 2>/dev/null || echo 1)"
  if read -r _rw _rh < <(CLOUDDIVE_RESOLUTION="$RAW_RESOLUTION" CLOUDDIVE_PROFILE="$DESK_PROFILE" CLOUDDIVE_LOW_MEM="$DESK_LOW_MEM" node "$RUNTIME_DIR/resolution.mjs" --resolve --cpus "$CPU_COUNT"); then
    DESK_W="$_rw"
    DESK_H="$_rh"
  fi
fi
export CLOUDDIVE_RESOLUTION="${DESK_W}x${DESK_H}"
printf '%sx%s\n' "$DESK_W" "$DESK_H" > "$RUN_DIR/resolution"
if [ "$DROP_PRIVS_ACTIVE" = "1" ]; then
  chown "${TARGET_UID}:${TARGET_GID}" "$RUN_DIR/resolution" 2>/dev/null || true
  chown -R "${TARGET_UID}:${TARGET_GID}" "$STATE_DIR" 2>/dev/null || true
fi
echo "[clouddive] resolved desktop resolution: ${CLOUDDIVE_RESOLUTION} (requested=${RAW_RESOLUTION:-default}, profile=${DESK_PROFILE}, lowMem=${DESK_LOW_MEM})"

# Start single-port authenticated gateway + in-memory control hub + idle watchdog detached.
if ! curl --noproxy '*' -fsS "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
  nohup setsid node --dns-result-order=ipv4first "$RUNTIME_DIR/server.mjs" </dev/null >>"$STATE_DIR/server.log" 2>&1 &
  echo $! > "$STATE_DIR/server.pid"
fi

# Wait for gateway readiness (and its read-only control UDS socket).
for _ in $(seq 1 40); do
  if curl --noproxy '*' -fsS "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
    break
  fi
  sleep 0.5
done

if ! curl --noproxy '*' -fsS "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
  echo "[clouddive] ERROR: gateway failed to become healthy on port ${PORT}" >&2
  tail -n 40 "$STATE_DIR/server.log" >&2 || true
  exit 1
fi

# Pre-warm full Linux desktop (Xvfb + D-Bus + Openbox + tint2 + fcitx5 + Chrome + noVNC fallback + UDS daemon).
# desktop-session.sh scrubs all CNB/CloudDive/LLM secrets via env-policy.mjs before spawning any child.
echo "[clouddive] warming up full Linux desktop, Chinese IME, Chrome, and UDS automation daemon..."
bash "$RUNTIME_DIR/desktop-session.sh" start

# Asynchronously restore declarative packages from /workspace/.clouddive/packages.txt without blocking readiness.
if [ -f "$WORKSPACE_DIR/.clouddive/packages.txt" ] && [ -x "$RUNTIME_DIR/packages.py" ]; then
  echo "[clouddive] starting asynchronous background package sync from .clouddive/packages.txt..."
  nohup setsid node "$RUNTIME_DIR/env-policy.mjs" --exec -- \
    env CLOUDDIVE_WORKSPACE="$WORKSPACE_DIR" CLOUDDIVE_STATE_DIR="$STATE_DIR" \
    python3 "$RUNTIME_DIR/packages.py" sync </dev/null >>"$STATE_DIR/packages-sync.log" 2>&1 &
fi

HEALTH=$(curl --noproxy '*' -fsS "http://127.0.0.1:${PORT}/health")
echo "[clouddive] ready (backend=${BACKEND}): $HEALTH"
if [ "$BACKEND" = "github" ] && [ "${CODESPACES:-}" = "true" ] && [ -n "${CODESPACE_NAME:-}" ]; then
  # Best-effort expose Bearer-authenticated :18866 port publicly so local CLI & mobile browsers can reach it.
  if command -v gh >/dev/null 2>&1; then
    nohup setsid bash -c "gh codespace ports visibility \"${PORT}:public\" -c \"${CODESPACE_NAME}\" >/dev/null 2>&1 || true" </dev/null >>"$STATE_DIR/ports.log" 2>&1 &
  fi
  GH_DOMAIN="${GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN:-app.github.dev}"
  echo "[clouddive] codespace gateway: https://${CODESPACE_NAME}-${PORT}.${GH_DOMAIN}"
elif [ -n "${CNB_VSCODE_PROXY_URI:-}" ]; then
  _proxy_base="${CNB_VSCODE_PROXY_URI//\{\{port\}\}/${PORT}}"
  _proxy_base="${_proxy_base%%\?*}"
  _proxy_base="${_proxy_base%%#*}"
  _proxy_base="${_proxy_base%/}/"
  echo "[clouddive] proxy base: ${_proxy_base}"
fi
