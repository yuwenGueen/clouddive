#!/usr/bin/env bash
# Zero-downtime hot rotation of CLOUDDIVE_API_TOKEN inside a running CloudDive container.
# Usage: clouddive-rotate-token [--set <new_token>] [--show] [--url <base_url>]

set -euo pipefail

PORT="${CLOUDDIVE_PORT:-18866}"
STATE_DIR="${CLOUDDIVE_STATE_DIR:-/tmp/clouddive}"
TOKEN_DIR="${CLOUDDIVE_TOKEN_DIR:-/var/lib/clouddive}"
WORKSPACE_DIR="${CLOUDDIVE_WORKSPACE:-/workspace}"
BASE_URL="${CLOUDDIVE_PUBLIC_URL:-}"
SET_TOKEN=""
SHOW_TOKEN=0

usage() {
  cat <<'EOF'
Usage: clouddive-rotate-token [--set <new_token>] [--show] [--url <base_url>]

Atomically rotates CLOUDDIVE_API_TOKEN with zero downtime:
  1. Writes new 0600 token to /var/lib/clouddive/{api-token,active-token,token-meta.json}
  2. Sends SIGHUP to server.mjs to swap token, bump tokenEpoch, and disconnect old Viewer sessions
  3. Verifies /viewer-ticket with the new token and prints a fresh 30-min Viewer URL

Options:
  --set <new_token>  Use an explicit new token (min 16 chars, no whitespace/control chars)
  --show             Print the new plaintext token once to stdout (omitted by default)
  --url <base_url>   Override Viewer base URL (default: http://127.0.0.1:${CLOUDDIVE_PORT:-18866})
  -h, --help         Show this help
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --set)
      [ "$#" -ge 2 ] || { echo "Error: --set requires a token value." >&2; exit 2; }
      SET_TOKEN="$2"
      shift 2
      ;;
    --set=*)
      SET_TOKEN="${1#--set=}"
      shift
      ;;
    --show)
      SHOW_TOKEN=1
      shift
      ;;
    --url)
      [ "$#" -ge 2 ] || { echo "Error: --url requires a value." >&2; exit 2; }
      BASE_URL="$2"
      shift 2
      ;;
    --url=*)
      BASE_URL="${1#--url=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: unknown argument '$1'." >&2
      exit 2
      ;;
  esac
done

trim_ws() {
  local s="$1"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  printf '%s' "$s"
}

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
    echo "Error: failed to generate random CLOUDDIVE_API_TOKEN." >&2
    exit 1
  fi
  printf '%s' "$tok"
}

validate_token() {
  local tok="$1"
  if [ "${#tok}" -lt 16 ]; then
    echo "Error: new token must be at least 16 characters." >&2
    exit 2
  fi
  if [ "${#tok}" -gt 256 ]; then
    echo "Error: new token must be at most 256 characters." >&2
    exit 2
  fi
  if [[ "$tok" =~ [[:space:][:cntrl:]] ]]; then
    echo "Error: new token must not contain whitespace or control characters." >&2
    exit 2
  fi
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

WS_CLEAN="${WORKSPACE_DIR%/}"
case "$TOKEN_DIR" in
  "$WS_CLEAN"|"$WS_CLEAN"/*)
    echo "Error: CLOUDDIVE_TOKEN_DIR (${TOKEN_DIR}) must not be inside ${WS_CLEAN}." >&2
    exit 1
    ;;
esac

if [ -n "$SET_TOKEN" ]; then
  NEW_TOKEN="$(trim_ws "$SET_TOKEN")"
  validate_token "$NEW_TOKEN"
else
  NEW_TOKEN="$(generate_strong_token)"
fi

SRV_PID_FILE="${STATE_DIR}/server.pid"
if [ ! -f "$SRV_PID_FILE" ]; then
  echo "Error: gateway PID file not found at ${SRV_PID_FILE}; is CloudDive running?" >&2
  exit 1
fi
SRV_PID="$(tr -d '[:space:]' < "$SRV_PID_FILE")"
if ! [[ "$SRV_PID" =~ ^[0-9]+$ ]] || ! kill -0 "$SRV_PID" 2>/dev/null; then
  echo "Error: gateway server (pid=${SRV_PID:-?}) is not running." >&2
  exit 1
fi

umask 077
mkdir -p "$TOKEN_DIR"
chmod 700 "$TOKEN_DIR"
if [ "$(id -u)" -eq 0 ]; then
  chown 0:0 "$TOKEN_DIR" 2>/dev/null || true
fi

META_FILE="${TOKEN_DIR}/token-meta.json"
ROTATED_FROM_HASH=""
if [ -r "$META_FILE" ]; then
  if command -v node >/dev/null 2>&1; then
    ROTATED_FROM_HASH="$(node -e '
      const fs = require("node:fs");
      try {
        const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        process.stdout.write(String(d.rotatedFromEnvHash || d.currentEnvHash || ""));
      } catch {}
    ' "$META_FILE" 2>/dev/null || true)"
  elif command -v python3 >/dev/null 2>&1; then
    ROTATED_FROM_HASH="$(python3 -c '
import json, sys
try:
    d = json.load(open(sys.argv[1], "r", encoding="utf-8"))
    print(d.get("rotatedFromEnvHash") or d.get("currentEnvHash") or "", end="")
except Exception:
    pass
' "$META_FILE" 2>/dev/null || true)"
  fi
fi
if [ -z "$ROTATED_FROM_HASH" ]; then
  _env_tok="$(trim_ws "${CLOUDDIVE_API_TOKEN:-}")"
  if [ -n "$_env_tok" ]; then
    ROTATED_FROM_HASH="$(sha256_str "$_env_tok")"
  fi
  unset _env_tok
fi

ROTATED_AT="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
META_JSON="$(printf '{"rotatedAt":"%s","rotatedFromEnvHash":"%s","source":"rotate-script"}' "$ROTATED_AT" "$ROTATED_FROM_HASH")"

write_secret_file "${TOKEN_DIR}/api-token" "$NEW_TOKEN"
write_secret_file "${TOKEN_DIR}/active-token" "$NEW_TOKEN"
write_secret_file "$META_FILE" "$META_JSON"

kill -HUP "$SRV_PID"

TOKEN_ESC="${NEW_TOKEN//\\/\\\\}"
TOKEN_ESC="${TOKEN_ESC//\"/\\\"}"
RESP=""
for _ in $(seq 1 25); do
  if RESP="$(printf 'header = "Authorization: Bearer %s"\n' "$TOKEN_ESC" | \
    curl --noproxy '*' -fsS -X POST -K - "http://127.0.0.1:${PORT}/viewer-ticket" 2>/dev/null)"; then
    break
  fi
  RESP=""
  sleep 0.2
done
unset TOKEN_ESC

if [ -z "$RESP" ]; then
  echo "Error: token was written and SIGHUP sent (pid=${SRV_PID}), but gateway did not accept the new token on /viewer-ticket." >&2
  exit 1
fi

VIEWER_PATH=""
if command -v node >/dev/null 2>&1; then
  VIEWER_PATH="$(node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); process.stdout.write(d.viewerPath||"")' <<< "$RESP")"
elif command -v python3 >/dev/null 2>&1; then
  VIEWER_PATH="$(python3 -c 'import json,sys; d=json.loads(sys.stdin.read()); print(d.get("viewerPath",""), end="")' <<< "$RESP")"
elif command -v jq >/dev/null 2>&1; then
  VIEWER_PATH="$(jq -r '.viewerPath // ""' <<< "$RESP")"
fi

if [ -z "$VIEWER_PATH" ]; then
  echo "Error: failed to parse viewerPath from /viewer-ticket response." >&2
  exit 1
fi

if [ -z "$BASE_URL" ]; then
  BASE_URL="http://127.0.0.1:${PORT}"
fi
BASE_URL="${BASE_URL%/}"

VIEWER_URL="${BASE_URL}${VIEWER_PATH}"
if [[ "$BASE_URL" =~ ^(https?://[^/]+)(/.*)$ ]]; then
  _origin="${BASH_REMATCH[1]}"
  _base_path="${BASH_REMATCH[2]}"
  if [ "$VIEWER_PATH" = "$_base_path" ] || [[ "$VIEWER_PATH" == "${_base_path}/"* ]]; then
    VIEWER_URL="${_origin}${VIEWER_PATH}"
  fi
fi

TOKEN_PREFIX="${NEW_TOKEN:0:4}****"
echo "Rotated CLOUDDIVE_API_TOKEN (prefix=${TOKEN_PREFIX}, rotatedAt=${ROTATED_AT}; all previous tokens/tickets/cookies invalidated)."
if [ "$SHOW_TOKEN" -eq 1 ]; then
  echo "New CLOUDDIVE_API_TOKEN: ${NEW_TOKEN}"
fi
echo "Viewer URL (valid 30 min):"
echo "  ${VIEWER_URL}"
unset NEW_TOKEN
