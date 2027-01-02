#!/usr/bin/env bash
# Mint a 30-minute signed Viewer URL from inside a running CloudDive container.
# Usage: clouddive-viewer [--url https://desk.example.com]

set -euo pipefail

PORT="${CLOUDDIVE_PORT:-18866}"
TOKEN_DIR="${CLOUDDIVE_TOKEN_DIR:-/var/lib/clouddive}"
ACTIVE_TOKEN_FILE="${TOKEN_DIR}/active-token"
PERSIST_TOKEN_FILE="${TOKEN_DIR}/api-token"
BASE_URL="${CLOUDDIVE_PUBLIC_URL:-}"

usage() {
  cat <<'EOF'
Usage: clouddive-viewer [--url <base_url>]

Mints a 30-minute signed CloudDive Viewer URL using the container's active token.
  --url <base_url>  Override base URL (default: http://127.0.0.1:${CLOUDDIVE_PORT:-18866})
  -h, --help        Show this help
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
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

if [ -z "$BASE_URL" ]; then
  BASE_URL="http://127.0.0.1:${PORT}"
fi
BASE_URL="${BASE_URL%/}"

# Prefer active-token (atomically updated on boot and hot rotation) over container env
# so `docker exec clouddive clouddive-viewer` still works after token rotation even when
# the container was originally started with `-e CLOUDDIVE_API_TOKEN=<old>`.
TOKEN=""
if [ -r "$ACTIVE_TOKEN_FILE" ]; then
  TOKEN="$(trim_ws "$(cat "$ACTIVE_TOKEN_FILE" 2>/dev/null || true)")"
fi
if [ -z "$TOKEN" ]; then
  TOKEN="$(trim_ws "${CLOUDDIVE_API_TOKEN:-}")"
fi
if [ -z "$TOKEN" ] && [ -r "$PERSIST_TOKEN_FILE" ]; then
  TOKEN="$(trim_ws "$(cat "$PERSIST_TOKEN_FILE" 2>/dev/null || true)")"
fi

if [ -z "$TOKEN" ]; then
  echo "Error: unable to read active CLOUDDIVE_API_TOKEN (expected root access to ${ACTIVE_TOKEN_FILE} or CLOUDDIVE_API_TOKEN env)." >&2
  exit 1
fi

TOKEN_ESC="${TOKEN//\\/\\\\}"
TOKEN_ESC="${TOKEN_ESC//\"/\\\"}"
RESP="$(printf 'header = "Authorization: Bearer %s"\n' "$TOKEN_ESC" | \
  curl --noproxy '*' -fsS -X POST -K - "http://127.0.0.1:${PORT}/viewer-ticket")"
unset TOKEN TOKEN_ESC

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

# Avoid doubling basePath when caller passes --url https://host/clouddive and viewerPath already begins with /clouddive/...
if [[ "$BASE_URL" =~ ^(https?://[^/]+)(/.*)$ ]]; then
  _origin="${BASH_REMATCH[1]}"
  _base_path="${BASH_REMATCH[2]}"
  if [ "$VIEWER_PATH" = "$_base_path" ] || [[ "$VIEWER_PATH" == "${_base_path}/"* ]]; then
    printf '%s%s\n' "$_origin" "$VIEWER_PATH"
    exit 0
  fi
fi

printf '%s%s\n' "$BASE_URL" "$VIEWER_PATH"
