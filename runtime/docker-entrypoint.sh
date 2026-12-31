#!/usr/bin/env bash
# CloudDive standalone Docker default entrypoint (wired via Dockerfile CMD, not ENTRYPOINT,
# so CNB / GitHub Codespaces / custom shell commands remain 100% unaffected).

set -euo pipefail

RUNTIME_DIR="${CLOUDDIVE_RUNTIME_DIR:-/opt/clouddive/runtime}"
STATE_DIR="${CLOUDDIVE_STATE_DIR:-/tmp/clouddive}"
TOKEN_DIR="${CLOUDDIVE_TOKEN_DIR:-/var/lib/clouddive}"
BOOT_BIN="${CLOUDDIVE_BOOT_BIN:-/usr/local/bin/clouddive-boot}"
VIEWER_BIN="${CLOUDDIVE_VIEWER_BIN:-/usr/local/bin/clouddive-viewer}"
PORT="${CLOUDDIVE_PORT:-18866}"

export CLOUDDIVE_BACKEND="${CLOUDDIVE_BACKEND:-docker}"
export CLOUDDIVE_EPHEMERAL="${CLOUDDIVE_EPHEMERAL:-1}"
export CLOUDDIVE_DESKTOP_SLEEP_MS="${CLOUDDIVE_DESKTOP_SLEEP_MS:-30m}"
export CLOUDDIVE_IDLE_TIMEOUT_MS="${CLOUDDIVE_IDLE_TIMEOUT_MS:-0}"
export CLOUDDIVE_PORT="$PORT"

trim_ws() {
  local s="$1"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  printf '%s' "$s"
}

detect_effective_cpus() {
  if [ -n "${CLOUDDIVE_ENTRYPOINT_DETECT_CPUS:-}" ] && [[ "${CLOUDDIVE_ENTRYPOINT_DETECT_CPUS}" =~ ^[0-9]+$ ]]; then
    printf '%s\n' "$CLOUDDIVE_ENTRYPOINT_DETECT_CPUS"
    return
  fi

  local host_cpus=""
  if command -v nproc >/dev/null 2>&1; then
    host_cpus="$(nproc 2>/dev/null || true)"
  elif command -v sysctl >/dev/null 2>&1; then
    host_cpus="$(sysctl -n hw.ncpu 2>/dev/null || true)"
  fi
  if ! [[ "$host_cpus" =~ ^[0-9]+$ ]] || [ "$host_cpus" -lt 1 ]; then
    host_cpus=2
  fi

  local cgroup_cpus=""
  local cg2="${CLOUDDIVE_CGROUP_V2_CPU_MAX:-/sys/fs/cgroup/cpu.max}"
  local cg1_q="${CLOUDDIVE_CGROUP_V1_CPU_QUOTA:-/sys/fs/cgroup/cpu/cpu.cfs_quota_us}"
  local cg1_p="${CLOUDDIVE_CGROUP_V1_CPU_PERIOD:-/sys/fs/cgroup/cpu/cpu.cfs_period_us}"

  if [ -r "$cg2" ]; then
    local q p
    read -r q p _ < "$cg2" || true
    if [[ "$q" =~ ^[0-9]+$ ]] && [[ "$p" =~ ^[0-9]+$ ]] && [ "$q" -gt 0 ] && [ "$p" -gt 0 ]; then
      cgroup_cpus="$(( (q + p - 1) / p ))"
    fi
  elif [ -r "$cg1_q" ] && [ -r "$cg1_p" ]; then
    local q p
    q="$(tr -d '[:space:]' < "$cg1_q" 2>/dev/null || true)"
    p="$(tr -d '[:space:]' < "$cg1_p" 2>/dev/null || true)"
    if [[ "$q" =~ ^[0-9]+$ ]] && [[ "$p" =~ ^[0-9]+$ ]] && [ "$q" -gt 0 ] && [ "$p" -gt 0 ]; then
      cgroup_cpus="$(( (q + p - 1) / p ))"
    fi
  fi

  if [[ "$cgroup_cpus" =~ ^[0-9]+$ ]] && [ "$cgroup_cpus" -ge 1 ] && [ "$cgroup_cpus" -lt "$host_cpus" ]; then
    printf '%s\n' "$cgroup_cpus"
  else
    printf '%s\n' "$host_cpus"
  fi
}

detect_effective_mem_mb() {
  if [ -n "${CLOUDDIVE_ENTRYPOINT_DETECT_MEM_MB:-}" ] && [[ "${CLOUDDIVE_ENTRYPOINT_DETECT_MEM_MB}" =~ ^[0-9]+$ ]]; then
    printf '%s\n' "$CLOUDDIVE_ENTRYPOINT_DETECT_MEM_MB"
    return
  fi

  local host_mb=""
  if [ -r /proc/meminfo ]; then
    local kb
    kb="$(awk '/^MemTotal:/ {print $2; exit}' /proc/meminfo 2>/dev/null || true)"
    if [[ "$kb" =~ ^[0-9]+$ ]] && [ "$kb" -gt 0 ]; then
      host_mb="$(( kb / 1024 ))"
    fi
  elif command -v sysctl >/dev/null 2>&1; then
    local bytes
    bytes="$(sysctl -n hw.memsize 2>/dev/null || true)"
    if [[ "$bytes" =~ ^[0-9]+$ ]] && [ "$bytes" -gt 0 ]; then
      host_mb="$(( bytes / 1048576 ))"
    fi
  fi
  if ! [[ "$host_mb" =~ ^[0-9]+$ ]] || [ "$host_mb" -lt 1 ]; then
    host_mb=4096
  fi

  local cgroup_mb=""
  local cg2="${CLOUDDIVE_CGROUP_V2_MEM_MAX:-/sys/fs/cgroup/memory.max}"
  local cg1="${CLOUDDIVE_CGROUP_V1_MEM_LIMIT:-/sys/fs/cgroup/memory/memory.limit_in_bytes}"

  if [ -r "$cg2" ]; then
    local raw
    raw="$(tr -d '[:space:]' < "$cg2" 2>/dev/null || true)"
    if [[ "$raw" =~ ^[0-9]+$ ]] && [ "$raw" -gt 0 ] && [ "$raw" -lt 1152921504606846976 ]; then
      cgroup_mb="$(( raw / 1048576 ))"
    fi
  elif [ -r "$cg1" ]; then
    local raw
    raw="$(tr -d '[:space:]' < "$cg1" 2>/dev/null || true)"
    if [[ "$raw" =~ ^[0-9]+$ ]] && [ "$raw" -gt 0 ] && [ "$raw" -lt 1152921504606846976 ]; then
      cgroup_mb="$(( raw / 1048576 ))"
    fi
  fi

  if [[ "$cgroup_mb" =~ ^[0-9]+$ ]] && [ "$cgroup_mb" -ge 1 ] && [ "$cgroup_mb" -lt "$host_mb" ]; then
    printf '%s\n' "$cgroup_mb"
  else
    printf '%s\n' "$host_mb"
  fi
}

generate_strong_token() {
  local tok=""
  if command -v openssl >/dev/null 2>&1; then
    tok="$(openssl rand -hex 24 2>/dev/null || true)"
  fi
  if [ "${#tok}" -lt 32 ] && command -v node >/dev/null 2>&1; then
    tok="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(24).toString("hex"))' 2>/dev/null || true)"
  fi
  if [ "${#tok}" -lt 32 ] && command -v python3 >/dev/null 2>&1; then
    tok="$(python3 -c 'import secrets; print(secrets.token_hex(24), end="")' 2>/dev/null || true)"
  fi
  if [ "${#tok}" -lt 32 ] && [ -r /dev/urandom ]; then
    tok="$(od -An -tx1 -N24 /dev/urandom | tr -d ' \n\r\t')"
  fi
  if [ "${#tok}" -lt 32 ]; then
    echo "[clouddive] ERROR: failed to generate random CLOUDDIVE_API_TOKEN." >&2
    exit 1
  fi
  printf '%s' "$tok"
}

write_secret_file() {
  local target="$1"
  local value="$2"
  local tmp="${target}.tmp.$$"
  umask 077
  printf '%s\n' "$value" > "$tmp"
  chmod 600 "$tmp"
  if [ "$(id -u)" -eq 0 ]; then
    chown 0:0 "$tmp" 2>/dev/null || true
  fi
  mv -f "$tmp" "$target"
}

# 1. Auto-select standard/lite profile when neither CLOUDDIVE_PROFILE nor CLOUDDIVE_LOW_MEM is set.
_raw_prof="$(trim_ws "${CLOUDDIVE_PROFILE:-}")"
_raw_low="$(trim_ws "${CLOUDDIVE_LOW_MEM:-}")"
if [ -z "$_raw_prof" ] && [ -z "$_raw_low" ]; then
  EFF_CPUS="$(detect_effective_cpus)"
  EFF_MEM_MB="$(detect_effective_mem_mb)"
  if [ "$EFF_CPUS" -le 4 ] || [ "$EFF_MEM_MB" -lt 6144 ]; then
    export CLOUDDIVE_PROFILE="lite"
  else
    export CLOUDDIVE_PROFILE="standard"
  fi
  echo "[clouddive] auto-selected profile=${CLOUDDIVE_PROFILE} (effective=${EFF_CPUS}C/${EFF_MEM_MB}MiB)"
fi

# 2. Zero-config root-only token persistence strictly outside /workspace.
WS_CLEAN="${CLOUDDIVE_WORKSPACE:-/workspace}"
WS_CLEAN="${WS_CLEAN%/}"
case "$TOKEN_DIR" in
  "$WS_CLEAN"|"$WS_CLEAN"/*)
    echo "[clouddive] ERROR: CLOUDDIVE_TOKEN_DIR (${TOKEN_DIR}) must not be inside ${WS_CLEAN}." >&2
    exit 1
    ;;
esac

umask 077
mkdir -p "$TOKEN_DIR"
chmod 700 "$TOKEN_DIR"
if [ "$(id -u)" -eq 0 ]; then
  chown 0:0 "$TOKEN_DIR" 2>/dev/null || true
fi

PERSIST_TOKEN_FILE="${TOKEN_DIR}/api-token"
ACTIVE_TOKEN_FILE="${TOKEN_DIR}/active-token"

ACTIVE_TOKEN="$(trim_ws "${CLOUDDIVE_API_TOKEN:-}")"
TOKEN_SOURCE="env"

if [ -n "$ACTIVE_TOKEN" ]; then
  if [ "${#ACTIVE_TOKEN}" -lt 16 ]; then
    echo "[clouddive] ERROR: CLOUDDIVE_API_TOKEN must be at least 16 characters." >&2
    exit 1
  fi
else
  if [ -f "$PERSIST_TOKEN_FILE" ]; then
    chmod 600 "$PERSIST_TOKEN_FILE" 2>/dev/null || true
    ACTIVE_TOKEN="$(trim_ws "$(cat "$PERSIST_TOKEN_FILE" 2>/dev/null || true)")"
    TOKEN_SOURCE="persisted"
  fi
  if [ "${#ACTIVE_TOKEN}" -lt 16 ]; then
    ACTIVE_TOKEN="$(generate_strong_token)"
    write_secret_file "$PERSIST_TOKEN_FILE" "$ACTIVE_TOKEN"
    TOKEN_SOURCE="generated"
  fi
fi

write_secret_file "$ACTIVE_TOKEN_FILE" "$ACTIVE_TOKEN"
export CLOUDDIVE_API_TOKEN="$ACTIVE_TOKEN"
unset ACTIVE_TOKEN

# 3. Boot gateway & desktop session.
if [ ! -x "$BOOT_BIN" ] && [ -x "${RUNTIME_DIR}/boot.sh" ]; then
  BOOT_BIN="${RUNTIME_DIR}/boot.sh"
fi
"$BOOT_BIN"

# 4. Print a ready-to-click 30-minute signed Viewer URL (never printing raw CLOUDDIVE_API_TOKEN).
if [ ! -x "$VIEWER_BIN" ] && [ -x "${RUNTIME_DIR}/docker-viewer.sh" ]; then
  VIEWER_BIN="${RUNTIME_DIR}/docker-viewer.sh"
fi

VIEWER_URL=""
if [ -x "$VIEWER_BIN" ]; then
  if [ -n "${CLOUDDIVE_PUBLIC_URL:-}" ]; then
    VIEWER_URL="$("$VIEWER_BIN" --url "$CLOUDDIVE_PUBLIC_URL" 2>/dev/null || true)"
  else
    VIEWER_URL="$("$VIEWER_BIN" 2>/dev/null || true)"
  fi
fi

echo "================================================================"
echo "CloudDive ready (profile=${CLOUDDIVE_PROFILE:-standard}, sleep=${CLOUDDIVE_DESKTOP_SLEEP_MS}, token=${TOKEN_SOURCE})"
if [ -n "$VIEWER_URL" ]; then
  echo "Viewer URL (valid 30 min):"
  echo "  ${VIEWER_URL}"
fi
echo ""
echo "Mint a fresh Viewer link anytime:"
echo "  docker exec clouddive clouddive-viewer"
echo "================================================================"

if [ "${CLOUDDIVE_ENTRYPOINT_EXIT_AFTER_BOOT:-0}" = "1" ]; then
  exit 0
fi

# 5. Keep container alive in foreground with clean SIGTERM/SIGINT teardown of server.mjs.
SRV_PID_FILE="${STATE_DIR}/server.pid"
SRV_LOG_FILE="${STATE_DIR}/server.log"
if [ ! -f "$SRV_PID_FILE" ]; then
  echo "[clouddive] ERROR: missing ${SRV_PID_FILE} after boot." >&2
  exit 1
fi
SRV_PID="$(tr -d '[:space:]' < "$SRV_PID_FILE")"
touch "$SRV_LOG_FILE"

TAIL_PID=""
cleanup() {
  if [ -n "${TAIL_PID:-}" ]; then
    kill "$TAIL_PID" 2>/dev/null || true
  fi
  if [[ "$SRV_PID" =~ ^[0-9]+$ ]] && kill -0 "$SRV_PID" 2>/dev/null; then
    kill -TERM "$SRV_PID" 2>/dev/null || true
    for _ in $(seq 1 50); do
      kill -0 "$SRV_PID" 2>/dev/null || break
      sleep 0.2
    done
  fi
  exit 0
}
trap cleanup TERM INT

tail -n +1 -f "$SRV_LOG_FILE" &
TAIL_PID=$!

while [[ "$SRV_PID" =~ ^[0-9]+$ ]] && kill -0 "$SRV_PID" 2>/dev/null; do
  sleep 1 &
  wait $! || true
done

kill "$TAIL_PID" 2>/dev/null || true
echo "[clouddive] ERROR: gateway server (pid=${SRV_PID}) exited unexpectedly." >&2
exit 1
