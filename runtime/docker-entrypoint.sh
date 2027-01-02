#!/usr/bin/env bash
# CloudDive standalone Docker default entrypoint (wired via Dockerfile CMD, not ENTRYPOINT,
# so CNB / GitHub Codespaces / custom shell commands remain 100% unaffected).

set -euo pipefail

trim_ws() {
  local s="$1"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  printf '%s' "$s"
}

is_allowed_config_key() {
  local key="$1"
  case "$key" in
    TZ|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY)
      return 0
      ;;
    # Disallow control paths, scripts, and secret/credential keys (including
    # CLOUDDIVE_NOTIFY_SECRET and CLOUDDIVE_NOTIFY_WEBHOOK, which may embed
    # signing secrets or path/query tokens — pass those via -e / Secrets).
    # Non-secret webhook knobs CLOUDDIVE_NOTIFY_EVENTS & CLOUDDIVE_NOTIFY_TIMEOUT_MS
    # are allowed via the CLOUDDIVE_* rule below.
    CLOUDDIVE_CONFIG_FILE|CLOUDDIVE_CONFIG_FILE_KEYS|CLOUDDIVE_RUNTIME_OVERRIDE_KEYS|CLOUDDIVE_LOCALE_FILE|CLOUDDIVE_TOKEN_DIR|CLOUDDIVE_RUNTIME_DIR|CLOUDDIVE_DEFAULTS_DIR|CLOUDDIVE_*_BIN|CLOUDDIVE_*_SCRIPT|CLOUDDIVE_API_TOKEN|CLOUDDIVE_ARCHIVE_KEY|CLOUDDIVE_CNB_TOKEN|CLOUDDIVE_GH_TOKEN|CLOUDDIVE_LIVE_API_KEY|CLOUDDIVE_CHAT_API_KEY|CLOUDDIVE_ENV_TOKEN_HASH|CLOUDDIVE_NOTIFY_SECRET|CLOUDDIVE_NOTIFY_WEBHOOK)
      return 1
      ;;
    CLOUDDIVE_*)
      [[ "$key" =~ ^CLOUDDIVE_[A-Z0-9_]+$ ]] && return 0
      return 1
      ;;
    *)
      return 1
      ;;
  esac
}

is_allowed_runtime_locale_key() {
  local key="$1"
  case "$key" in
    CLOUDDIVE_LANG|CLOUDDIVE_TZ|CLOUDDIVE_VIEWER_LANG|CLOUDDIVE_SEARCH_ENGINE|CLOUDDIVE_CHROME_TRANSLATE)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

append_csv_key() {
  local cur="$1"
  local key="$2"
  case ",${cur}," in
    *",${key},"*) printf '%s' "$cur" ;;
    *) printf '%s' "${cur:+${cur},}${key}" ;;
  esac
}

# Capture explicit non-auto -e values for runtime-locale keys BEFORE loading config.env
# so explicit container `-e` keeps a clear contract against persisted runtime-locale.env.
EXPLICIT_ENV_LOCALE_KEYS=""
for _lk in CLOUDDIVE_LANG CLOUDDIVE_TZ CLOUDDIVE_VIEWER_LANG CLOUDDIVE_SEARCH_ENGINE CLOUDDIVE_CHROME_TRANSLATE; do
  _lv="$(trim_ws "${!_lk:-}")"
  _lv_low="$(printf '%s' "$_lv" | tr '[:upper:]' '[:lower:]')"
  if [ -n "$_lv" ] && [ "$_lv_low" != "auto" ]; then
    EXPLICIT_ENV_LOCALE_KEYS="$(append_csv_key "$EXPLICIT_ENV_LOCALE_KEYS" "$_lk")"
  fi
done
unset _lk _lv _lv_low

load_declarative_config_file() {
  local cfg_explicit="${CLOUDDIVE_CONFIG_FILE:-}"
  local cfg_path=""
  if [ -n "$cfg_explicit" ]; then
    cfg_path="$cfg_explicit"
    if [ ! -f "$cfg_path" ] || [ ! -r "$cfg_path" ]; then
      echo "[clouddive] ERROR: CLOUDDIVE_CONFIG_FILE '${cfg_path}' does not exist or is not readable." >&2
      exit 1
    fi
  elif [ -f /etc/clouddive/config.env ] && [ -r /etc/clouddive/config.env ]; then
    cfg_path="/etc/clouddive/config.env"
  else
    return 0
  fi

  local applied=0
  local cfg_keys="${CLOUDDIVE_CONFIG_FILE_KEYS:-}"
  local line=""
  # Safe pure-bash KEY=VALUE parser: NEVER runs `source` or `eval`.
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    local trimmed
    trimmed="$(trim_ws "$line")"
    [ -z "$trimmed" ] && continue
    case "$trimmed" in
      \#*) continue ;;
    esac
    if [[ "$trimmed" =~ ^(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
      local key="${BASH_REMATCH[2]}"
      local val="${BASH_REMATCH[3]}"
      if ! is_allowed_config_key "$key"; then
        echo "[clouddive] warning: ignoring disallowed key '${key}' in ${cfg_path}" >&2
        continue
      fi
      val="$(trim_ws "$val")"
      if [ "${#val}" -ge 2 ]; then
        if [[ "$val" == \"*\" ]]; then
          val="${val:1:${#val}-2}"
        elif [[ "$val" == \'*\' ]]; then
          val="${val:1:${#val}-2}"
        fi
      fi
      # Precedence: explicit `docker run -e` ALWAYS wins over mounted config file.
      if [ -z "${!key:-}" ]; then
        export "${key}=${val}"
        cfg_keys="$(append_csv_key "$cfg_keys" "$key")"
        applied=$((applied + 1))
      fi
    else
      echo "[clouddive] warning: skipping malformed line in ${cfg_path}" >&2
    fi
  done < "$cfg_path"

  if [ -n "$cfg_keys" ]; then
    export CLOUDDIVE_CONFIG_FILE_KEYS="$cfg_keys"
  fi
  echo "[clouddive] loaded config file ${cfg_path} (applied=${applied})"
}

load_runtime_locale_file() {
  local tok_dir="${CLOUDDIVE_TOKEN_DIR:-/var/lib/clouddive}"
  local loc_path="${CLOUDDIVE_LOCALE_FILE:-${tok_dir}/runtime-locale.env}"
  [ -f "$loc_path" ] && [ -r "$loc_path" ] || return 0

  local applied=0
  local rt_keys="${CLOUDDIVE_RUNTIME_OVERRIDE_KEYS:-}"
  local line=""
  # Safe pure-bash KEY=VALUE parser: NEVER runs `source` or `eval`; strict 5-key allowlist.
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    local trimmed
    trimmed="$(trim_ws "$line")"
    [ -z "$trimmed" ] && continue
    case "$trimmed" in
      \#*) continue ;;
    esac
    if [[ "$trimmed" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
      local key="${BASH_REMATCH[1]}"
      local val="${BASH_REMATCH[2]}"
      if ! is_allowed_runtime_locale_key "$key"; then
        continue
      fi
      val="$(trim_ws "$val")"
      if [ "${#val}" -ge 2 ]; then
        if [[ "$val" == \"*\" ]] || [[ "$val" == \'*\' ]]; then
          val="${val:1:${#val}-2}"
        fi
      fi
      [ -z "$val" ] && continue
      # Explicit non-auto container `-e` overrides stale persisted runtime-locale.env on boot;
      # unset, `auto`, or config_file values yield to persisted runtime-locale.env.
      case ",${EXPLICIT_ENV_LOCALE_KEYS}," in
        *",${key},"*) continue ;;
      esac
      export "${key}=${val}"
      rt_keys="$(append_csv_key "$rt_keys" "$key")"
      applied=$((applied + 1))
    fi
  done < "$loc_path"

  if [ -n "$rt_keys" ]; then
    export CLOUDDIVE_RUNTIME_OVERRIDE_KEYS="$rt_keys"
  fi
  if [ "$applied" -gt 0 ]; then
    echo "[clouddive] loaded persisted runtime locale ${loc_path} (applied=${applied})"
  fi
}

# 0. Load optional read-only mounted config file and persisted runtime locale before applying defaults.
load_declarative_config_file
load_runtime_locale_file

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

sha256_str() {
  local input="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    printf '%s' "$input" | sha256sum | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    printf '%s' "$input" | shasum -a 256 | awk '{print $1}'
  elif command -v node >/dev/null 2>&1; then
    node -e 'process.stdout.write(require("node:crypto").createHash("sha256").update(process.argv[1]).digest("hex"))' "$input"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import hashlib,sys; print(hashlib.sha256(sys.argv[1].encode()).hexdigest(), end="")' "$input"
  else
    printf ''
  fi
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

read_token_meta_field() {
  local file="$1"
  local field="$2"
  [ -r "$file" ] || return 0
  if command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("node:fs");
      try {
        const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        const v = d && typeof d === "object" ? d[process.argv[2]] : "";
        process.stdout.write(v ? String(v) : "");
      } catch {}
    ' "$file" "$field" 2>/dev/null || true
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, sys
try:
    d = json.load(open(sys.argv[1], "r", encoding="utf-8"))
    v = d.get(sys.argv[2], "") if isinstance(d, dict) else ""
    print(v if v else "", end="")
except Exception:
    pass
' "$file" "$field" 2>/dev/null || true
  fi
}

# 1. 4-tier hardware auto-adaptation (micro / lite / standard / performance).
#    Explicit user environment variables or mounted config values ALWAYS take precedence.
EFF_CPUS="$(detect_effective_cpus)"
EFF_MEM_MB="$(detect_effective_mem_mb)"
export CLOUDDIVE_EFFECTIVE_CPUS="$EFF_CPUS"
export CLOUDDIVE_EFFECTIVE_MEM_MB="$EFF_MEM_MB"

AUTO_TIER="standard"
AUTO_PROFILE="standard"
AUTO_RES="1920x1080"
AUTO_FPS="30"
AUTO_RENDERER_LIMIT="0"

if [ "$EFF_CPUS" -le 2 ] || [ "$EFF_MEM_MB" -lt 4096 ]; then
  AUTO_TIER="micro"
  AUTO_PROFILE="lite"
  AUTO_RES="1280x800"
  AUTO_FPS="20"
  AUTO_RENDERER_LIMIT="3"
elif [ "$EFF_CPUS" -le 4 ] || [ "$EFF_MEM_MB" -lt 8192 ]; then
  AUTO_TIER="lite"
  AUTO_PROFILE="lite"
  AUTO_RES="1280x800"
  AUTO_FPS="20"
  AUTO_RENDERER_LIMIT="4"
elif [ "$EFF_CPUS" -ge 16 ] && [ "$EFF_MEM_MB" -ge 16384 ]; then
  AUTO_TIER="performance"
  AUTO_PROFILE="standard"
  AUTO_RES="1920x1080"
  AUTO_FPS="60"
  AUTO_RENDERER_LIMIT="0"
else
  AUTO_TIER="standard"
  AUTO_PROFILE="standard"
  AUTO_RES="1920x1080"
  AUTO_FPS="30"
  AUTO_RENDERER_LIMIT="0"
fi

if [ -z "$(trim_ws "${CLOUDDIVE_MACHINE_TIER:-}")" ]; then
  export CLOUDDIVE_MACHINE_TIER="$AUTO_TIER"
fi

_raw_prof="$(printf '%s' "$(trim_ws "${CLOUDDIVE_PROFILE:-}")" | tr '[:upper:]' '[:lower:]')"
_raw_low="$(printf '%s' "$(trim_ws "${CLOUDDIVE_LOW_MEM:-}")" | tr '[:upper:]' '[:lower:]')"
if { [ -z "$_raw_prof" ] || [ "$_raw_prof" = "auto" ]; } && [ -z "$_raw_low" ]; then
  export CLOUDDIVE_PROFILE="$AUTO_PROFILE"
fi

_eff_prof="$(printf '%s' "$(trim_ws "${CLOUDDIVE_PROFILE:-standard}")" | tr '[:upper:]' '[:lower:]')"
_eff_low=0
if [ "$_eff_prof" = "lite" ]; then
  _eff_low=1
else
  case "$_raw_low" in
    1|true|yes|on) _eff_low=1 ;;
  esac
fi

if [ -z "$(trim_ws "${CLOUDDIVE_CHROME_RENDERER_LIMIT:-}")" ]; then
  if [ "$_eff_low" -eq 1 ]; then
    if [ "${CLOUDDIVE_MACHINE_TIER}" = "micro" ]; then
      export CLOUDDIVE_CHROME_RENDERER_LIMIT="3"
    else
      export CLOUDDIVE_CHROME_RENDERER_LIMIT="4"
    fi
  else
    export CLOUDDIVE_CHROME_RENDERER_LIMIT="0"
  fi
fi

_log_res="$(trim_ws "${CLOUDDIVE_RESOLUTION:-}")"
if [ -z "$_log_res" ]; then
  if [ "$_eff_low" -eq 1 ]; then _log_res="1280x800"; else _log_res="$AUTO_RES"; fi
fi
_log_fps="$(trim_ws "${CLOUDDIVE_FPS:-}")"
if [ -z "$_log_fps" ] || [ "$(printf '%s' "$_log_fps" | tr '[:upper:]' '[:lower:]')" = "auto" ]; then
  if [ "$_eff_low" -eq 1 ]; then _log_fps="20(auto)"; else _log_fps="${AUTO_FPS}(auto)"; fi
fi
_log_rlimit="${CLOUDDIVE_CHROME_RENDERER_LIMIT:-0}"
[ "$_log_rlimit" = "0" ] && _log_rlimit="unlimited"

echo "[clouddive] auto-adapted tier=${CLOUDDIVE_MACHINE_TIER} (effective=${EFF_CPUS}C/${EFF_MEM_MB}MiB -> profile=${_eff_prof}, res=${_log_res}, fps=${_log_fps}, rendererLimit=${_log_rlimit})"

# 2. Zero-config root-only token persistence strictly outside /workspace (with restart anti-rollback).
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
TOKEN_META_FILE="${TOKEN_DIR}/token-meta.json"

RAW_ENV_TOKEN="$(trim_ws "${CLOUDDIVE_API_TOKEN:-}")"
ACTIVE_TOKEN=""
ENV_TOKEN_HASH=""
TOKEN_SOURCE="env"

if [ -n "$RAW_ENV_TOKEN" ]; then
  if [ "${#RAW_ENV_TOKEN}" -lt 16 ]; then
    echo "[clouddive] ERROR: CLOUDDIVE_API_TOKEN must be at least 16 characters." >&2
    exit 1
  fi
  ENV_TOKEN_HASH="$(sha256_str "$RAW_ENV_TOKEN")"
  ROTATED_FROM_HASH="$(trim_ws "$(read_token_meta_field "$TOKEN_META_FILE" "rotatedFromEnvHash")")"
  PERSISTED_CANDIDATE=""
  if [ -f "$PERSIST_TOKEN_FILE" ]; then
    chmod 600 "$PERSIST_TOKEN_FILE" 2>/dev/null || true
    PERSISTED_CANDIDATE="$(trim_ws "$(cat "$PERSIST_TOKEN_FILE" 2>/dev/null || true)")"
  fi
  if [ -n "$ROTATED_FROM_HASH" ] && [ "$ENV_TOKEN_HASH" = "$ROTATED_FROM_HASH" ] && [ "${#PERSISTED_CANDIDATE}" -ge 16 ]; then
    ACTIVE_TOKEN="$PERSISTED_CANDIDATE"
    TOKEN_SOURCE="rotated-persisted"
    echo "[clouddive] preserving previously rotated API token (CLOUDDIVE_API_TOKEN env still matches rotated-out value; pass a new CLOUDDIVE_API_TOKEN to override)."
  else
    ACTIVE_TOKEN="$RAW_ENV_TOKEN"
    TOKEN_SOURCE="env"
    write_secret_file "$TOKEN_META_FILE" "$(printf '{"currentEnvHash":"%s","rotatedFromEnvHash":"","source":"env"}' "$ENV_TOKEN_HASH")"
  fi
  unset PERSISTED_CANDIDATE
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
export CLOUDDIVE_ENV_TOKEN_HASH="$ENV_TOKEN_HASH"
unset ACTIVE_TOKEN RAW_ENV_TOKEN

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

SRV_PID_FILE="${STATE_DIR}/server.pid"
SRV_LOG_FILE="${STATE_DIR}/server.log"
SRV_PID=""
TAIL_PID=""
cleanup() {
  if [ -n "${TAIL_PID:-}" ]; then
    kill "$TAIL_PID" 2>/dev/null || true
  fi
  if [[ "${SRV_PID:-}" =~ ^[0-9]+$ ]] && kill -0 "$SRV_PID" 2>/dev/null; then
    kill -TERM "$SRV_PID" 2>/dev/null || true
    for _ in $(seq 1 50); do
      kill -0 "$SRV_PID" 2>/dev/null || break
      sleep 0.2
    done
  fi
  exit 0
}

if [ "${CLOUDDIVE_ENTRYPOINT_EXIT_AFTER_BOOT:-0}" != "1" ]; then
  if [ ! -f "$SRV_PID_FILE" ]; then
    echo "[clouddive] ERROR: missing ${SRV_PID_FILE} after boot." >&2
    exit 1
  fi
  SRV_PID="$(tr -d '[:space:]' < "$SRV_PID_FILE")"
  touch "$SRV_LOG_FILE"
  trap cleanup TERM INT
fi

echo "================================================================"
echo "CloudDive ready (tier=${CLOUDDIVE_MACHINE_TIER}, profile=${CLOUDDIVE_PROFILE:-standard}, sleep=${CLOUDDIVE_DESKTOP_SLEEP_MS}, token=${TOKEN_SOURCE})"
if [ -n "$VIEWER_URL" ]; then
  echo "Viewer URL (valid 30 min):"
  echo "  ${VIEWER_URL}"
fi
echo ""
echo "Mint a fresh Viewer link anytime:"
echo "  docker exec clouddive clouddive-viewer"
echo "Rotate API token with zero downtime:"
echo "  docker exec clouddive clouddive-rotate-token"
echo "================================================================"

if [ "${CLOUDDIVE_ENTRYPOINT_EXIT_AFTER_BOOT:-0}" = "1" ]; then
  exit 0
fi

# 5. Keep container alive in foreground with clean SIGTERM/SIGINT teardown of server.mjs.
tail -n +1 -f "$SRV_LOG_FILE" &
TAIL_PID=$!

while [[ "$SRV_PID" =~ ^[0-9]+$ ]] && kill -0 "$SRV_PID" 2>/dev/null; do
  sleep 1 &
  wait $! || true
done

kill "$TAIL_PID" 2>/dev/null || true
echo "[clouddive] ERROR: gateway server (pid=${SRV_PID}) exited unexpectedly." >&2
exit 1
