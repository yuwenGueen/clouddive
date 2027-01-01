#!/usr/bin/env bash
# CloudDive single-node standalone Docker deployment helper.
# Usage: ./docker/deploy.sh [up|down|restart|status|viewer|update|logs|connect] [options]

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/.." && pwd -P)"
COMPOSE_FILE="${CLOUDDIVE_COMPOSE_FILE:-${REPO_ROOT}/docker-compose.yml}"

CMD="up"
CMD_SET=0
MIRROR=""
PROFILE_OPT=""
REGION_OPT=""
LANG_OPT=""
TZ_OPT=""
SEARCH_OPT=""
PORT_OPT=""
TAG_OPT=""
PUBLIC_URL_OPT=""
ENV_FILE="${REPO_ROOT}/.env"
INIT_ONLY=0
EXTRA_ARGS=()

usage() {
  cat <<'EOF'
Usage: ./docker/deploy.sh [command] [options]

Commands (default: up):
  up        Initialize .env (if missing), pull/start container, wait for /health, print Viewer URL
  down      Stop container and keep /workspace volume intact
  restart   Restart container and wait for /health
  status    Query /health and print version, profile, sleep state, and services
  viewer    Mint a 30-minute signed Viewer URL
  update    Pull latest image and recreate container
  logs      Follow container logs
  connect   Print `clouddive init --backend docker` connect instructions (token redacted)

Options:
  --mirror github|cnb      Image registry mirror (default: github)
  --profile standard|lite  Resource preset (default: auto-detect by CPU/RAM)
  --region global|cn       Region preset: global (Google/EN/UTC, default) or cn (Baidu/ZH/Shanghai)
  --lang <lang>            Desktop & Chrome language (e.g. en, zh, zh-TW, ja, ko, fr, de, es, auto)
  --tz <timezone>          IANA timezone (e.g. UTC, Asia/Shanghai, Asia/Tokyo, auto)
  --search <engine>        Default search engine: auto, google, baidu, bing, duckduckgo
  --port <port>            Local loopback port on 127.0.0.1 (default: 18866)
  --tag <tag>              Image tag (default: latest, e.g. v1.0.0)
  --url <https_url>        Public HTTPS URL behind reverse proxy (saved to .env)
  --env-file <path>        Path to .env file (default: ./.env)
  --init-only              With `up`: write/update .env only without starting Docker
  -h, --help               Show this help
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    up|down|restart|status|viewer|update|logs|connect)
      if [ "$CMD_SET" -eq 0 ]; then
        CMD="$1"
        CMD_SET=1
      else
        EXTRA_ARGS+=("$1")
      fi
      shift
      ;;
    --mirror)
      [ "$#" -ge 2 ] || { echo "Error: --mirror requires github or cnb" >&2; exit 2; }
      MIRROR="$2"
      shift 2
      ;;
    --profile)
      [ "$#" -ge 2 ] || { echo "Error: --profile requires standard or lite" >&2; exit 2; }
      PROFILE_OPT="$2"
      shift 2
      ;;
    --region)
      [ "$#" -ge 2 ] || { echo "Error: --region requires global or cn" >&2; exit 2; }
      REGION_OPT="$2"
      shift 2
      ;;
    --lang)
      [ "$#" -ge 2 ] || { echo "Error: --lang requires a language value (e.g. en, zh, ja, auto)" >&2; exit 2; }
      LANG_OPT="$2"
      shift 2
      ;;
    --tz)
      [ "$#" -ge 2 ] || { echo "Error: --tz requires an IANA timezone or auto" >&2; exit 2; }
      TZ_OPT="$2"
      shift 2
      ;;
    --search)
      [ "$#" -ge 2 ] || { echo "Error: --search requires auto, google, baidu, bing, or duckduckgo" >&2; exit 2; }
      SEARCH_OPT="$2"
      shift 2
      ;;
    --port)
      [ "$#" -ge 2 ] || { echo "Error: --port requires a port number" >&2; exit 2; }
      PORT_OPT="$2"
      shift 2
      ;;
    --tag)
      [ "$#" -ge 2 ] || { echo "Error: --tag requires a tag value" >&2; exit 2; }
      TAG_OPT="$2"
      shift 2
      ;;
    --url)
      [ "$#" -ge 2 ] || { echo "Error: --url requires a URL" >&2; exit 2; }
      PUBLIC_URL_OPT="$2"
      shift 2
      ;;
    --env-file)
      [ "$#" -ge 2 ] || { echo "Error: --env-file requires a path" >&2; exit 2; }
      ENV_FILE="$2"
      shift 2
      ;;
    --init-only)
      INIT_ONLY=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      EXTRA_ARGS+=("$1")
      shift
      ;;
  esac
done

validate_options() {
  if [ -n "$MIRROR" ]; then
    case "$MIRROR" in
      github|cnb) ;;
      *) echo "Error: invalid --mirror '${MIRROR}' (use github or cnb)." >&2; exit 2 ;;
    esac
  fi
  if [ -n "$PROFILE_OPT" ]; then
    case "$PROFILE_OPT" in
      standard|lite) ;;
      *) echo "Error: invalid --profile '${PROFILE_OPT}' (use standard or lite)." >&2; exit 2 ;;
    esac
  fi
  if [ -n "$REGION_OPT" ]; then
    case "$REGION_OPT" in
      global|cn) ;;
      *) echo "Error: invalid --region '${REGION_OPT}' (use global or cn)." >&2; exit 2 ;;
    esac
  fi
  if [ -n "$LANG_OPT" ]; then
    if ! [[ "$LANG_OPT" =~ ^[A-Za-z0-9._-]+$ ]] || [ "${#LANG_OPT}" -gt 32 ]; then
      echo "Error: invalid --lang '${LANG_OPT}' (e.g. auto, en, zh, zh-TW, ja, ko, fr, de, es, ja_JP.UTF-8)." >&2
      exit 2
    fi
  fi
  if [ -n "$TZ_OPT" ]; then
    if [[ "$TZ_OPT" == *..* ]] || ! [[ "$TZ_OPT" =~ ^[A-Za-z0-9_/+.-]+$ ]] || [ "${#TZ_OPT}" -gt 64 ]; then
      echo "Error: invalid --tz '${TZ_OPT}' (expected IANA timezone like Asia/Tokyo, UTC, or auto)." >&2
      exit 2
    fi
  fi
  if [ -n "$SEARCH_OPT" ]; then
    local s_low
    s_low="$(printf '%s' "$SEARCH_OPT" | tr '[:upper:]' '[:lower:]')"
    case "$s_low" in
      auto|google|baidu|bing|duckduckgo) SEARCH_OPT="$s_low" ;;
      *) echo "Error: invalid --search '${SEARCH_OPT}' (use auto, google, baidu, bing, or duckduckgo)." >&2; exit 2 ;;
    esac
  fi
  if [ -n "$PORT_OPT" ]; then
    if ! [[ "$PORT_OPT" =~ ^[0-9]+$ ]] || [ "$PORT_OPT" -lt 1 ] || [ "$PORT_OPT" -gt 65535 ]; then
      echo "Error: invalid --port '${PORT_OPT}' (expected 1..65535)." >&2
      exit 2
    fi
  fi
  if [ -n "$TAG_OPT" ]; then
    if ! [[ "$TAG_OPT" =~ ^[A-Za-z0-9._-]+$ ]]; then
      echo "Error: invalid --tag '${TAG_OPT}'." >&2
      exit 2
    fi
  fi
  if [ -n "$PUBLIC_URL_OPT" ]; then
    case "$PUBLIC_URL_OPT" in
      https://*|http://127.0.0.1*|http://localhost*|http://\[::1\]*) ;;
      http://*)
        echo "Error: --url '${PUBLIC_URL_OPT}' uses plaintext http:// on a non-loopback host. Use https:// (see docker/Caddyfile.example)." >&2
        exit 2
        ;;
      *)
        echo "Error: invalid --url '${PUBLIC_URL_OPT}' (expected https://... or http://127.0.0.1:<port>)." >&2
        exit 2
        ;;
    esac
    PUBLIC_URL_OPT="${PUBLIC_URL_OPT%/}"
  fi
}

detect_host_cpus() {
  if [ -n "${CLOUDDIVE_DEPLOY_DETECT_CPUS:-}" ] && [[ "${CLOUDDIVE_DEPLOY_DETECT_CPUS}" =~ ^[0-9]+$ ]]; then
    printf '%s\n' "$CLOUDDIVE_DEPLOY_DETECT_CPUS"
    return
  fi
  local n=""
  if command -v nproc >/dev/null 2>&1; then
    n="$(nproc 2>/dev/null || true)"
  elif command -v sysctl >/dev/null 2>&1; then
    n="$(sysctl -n hw.ncpu 2>/dev/null || true)"
  fi
  if [[ "$n" =~ ^[0-9]+$ ]] && [ "$n" -ge 1 ]; then
    printf '%s\n' "$n"
  else
    printf '2\n'
  fi
}

detect_host_mem_mb() {
  if [ -n "${CLOUDDIVE_DEPLOY_DETECT_MEM_MB:-}" ] && [[ "${CLOUDDIVE_DEPLOY_DETECT_MEM_MB}" =~ ^[0-9]+$ ]]; then
    printf '%s\n' "$CLOUDDIVE_DEPLOY_DETECT_MEM_MB"
    return
  fi
  if [ -r /proc/meminfo ]; then
    local kb
    kb="$(awk '/^MemTotal:/ {print $2; exit}' /proc/meminfo 2>/dev/null || true)"
    if [[ "$kb" =~ ^[0-9]+$ ]] && [ "$kb" -gt 0 ]; then
      printf '%s\n' "$((kb / 1024))"
      return
    fi
  fi
  if command -v sysctl >/dev/null 2>&1; then
    local bytes
    bytes="$(sysctl -n hw.memsize 2>/dev/null || true)"
    if [[ "$bytes" =~ ^[0-9]+$ ]] && [ "$bytes" -gt 0 ]; then
      printf '%s\n' "$((bytes / 1024 / 1024))"
      return
    fi
  fi
  printf '4096\n'
}

generate_token() {
  local tok=""
  if command -v openssl >/dev/null 2>&1; then
    tok="$(openssl rand -hex 24 2>/dev/null || true)"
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

read_env_val() {
  local file="$1"
  local key="$2"
  [ -f "$file" ] || return 0
  local line
  line="$(grep -E "^[[:space:]]*${key}=" "$file" | tail -n 1 || true)"
  [ -n "$line" ] || return 0
  local val="${line#*=}"
  val="${val%$'\r'}"
  if [[ "$val" == \"*\" ]] && [[ "$val" == *\" ]]; then
    val="${val:1:${#val}-2}"
  elif [[ "$val" == \'*\' ]] && [[ "$val" == *\' ]]; then
    val="${val:1:${#val}-2}"
  fi
  printf '%s' "$val"
}

set_env_val() {
  local file="$1"
  local key="$2"
  local val="$3"
  local tmp="${file}.tmp.$$"
  umask 077
  if [ -f "$file" ]; then
    awk -v k="$key" -v v="$val" '
      BEGIN { replaced = 0 }
      $0 ~ "^[[:space:]]*" k "=" {
        if (!replaced) { print k "=" v; replaced = 1 }
        next
      }
      { print }
      END { if (!replaced) print k "=" v }
    ' "$file" > "$tmp"
  else
    printf '%s=%s\n' "$key" "$val" > "$tmp"
  fi
  chmod 600 "$tmp"
  mv -f "$tmp" "$file"
}

image_for_mirror() {
  local m="$1"
  local t="$2"
  if [ "$m" = "cnb" ]; then
    printf 'docker.cnb.cool/yuwen-gueen/clouddive:%s' "$t"
  else
    printf 'ghcr.io/yuwengueen/clouddive:%s' "$t"
  fi
}

mask_token() {
  local tok="$1"
  if [ "${#tok}" -le 8 ]; then
    printf '****'
  else
    printf '%s****%s' "${tok:0:4}" "${tok: -4}"
  fi
}

ensure_env_file() {
  local env_dir
  env_dir="$(dirname "$ENV_FILE")"
  mkdir -p "$env_dir"

  local created=0
  if [ ! -f "$ENV_FILE" ]; then
    created=1
    local host_cpus host_mem_mb auto_profile mem_limit shm_size cpu_limit image_ref token_val port_val tag_val mirror_val region_val tz_val lang_val search_val
    host_cpus="$(detect_host_cpus)"
    host_mem_mb="$(detect_host_mem_mb)"
    if [ -n "$PROFILE_OPT" ]; then
      auto_profile="$PROFILE_OPT"
    elif [ "$host_cpus" -le 4 ] || [ "$host_mem_mb" -lt 6144 ]; then
      auto_profile="lite"
    else
      auto_profile="standard"
    fi

    if [ "$auto_profile" = "lite" ]; then
      mem_limit="2g"
      shm_size="512m"
      cpu_limit="2.0"
      if [ "$host_cpus" -lt 2 ]; then cpu_limit="1.0"; fi
    else
      mem_limit="4g"
      shm_size="1gb"
      cpu_limit="2.0"
    fi

    mirror_val="${MIRROR:-github}"
    tag_val="${TAG_OPT:-latest}"
    port_val="${PORT_OPT:-18866}"
    region_val="${REGION_OPT:-global}"
    tz_val="${TZ_OPT:-auto}"
    lang_val="${LANG_OPT:-auto}"
    search_val="${SEARCH_OPT:-auto}"
    image_ref="$(image_for_mirror "$mirror_val" "$tag_val")"
    token_val="$(generate_token)"

    umask 077
    {
      echo "# CloudDive standalone Docker config (chmod 600 — keep private)"
      echo "CLOUDDIVE_API_TOKEN=${token_val}"
      echo "CLOUDDIVE_IMAGE=${image_ref}"
      echo "CLOUDDIVE_PROFILE=${auto_profile}"
      echo "CLOUDDIVE_REGION=${region_val}"
      echo "CLOUDDIVE_SEARCH_ENGINE=${search_val}"
      echo "CLOUDDIVE_DESKTOP_SLEEP_MS=30m"
      echo "CLOUDDIVE_MEM_LIMIT=${mem_limit}"
      echo "CLOUDDIVE_CPUS=${cpu_limit}"
      echo "CLOUDDIVE_SHM_SIZE=${shm_size}"
      echo "CLOUDDIVE_PORT=${port_val}"
      echo "CLOUDDIVE_TZ=${tz_val}"
      echo "CLOUDDIVE_LANG=${lang_val}"
      echo "CLOUDDIVE_VIEWER_LANG=auto"
      if [ -n "$PUBLIC_URL_OPT" ]; then
        echo "CLOUDDIVE_PUBLIC_URL=${PUBLIC_URL_OPT}"
      fi
    } > "${ENV_FILE}.tmp.$$"
    chmod 600 "${ENV_FILE}.tmp.$$"
    mv -f "${ENV_FILE}.tmp.$$" "$ENV_FILE"
    echo "Initialized ${ENV_FILE} (chmod 600 | host=${host_cpus}C/${host_mem_mb}MiB | profile=${auto_profile} | region=${region_val} | mem=${mem_limit} | shm=${shm_size} | token=$(mask_token "$token_val"))."
  else
    chmod 600 "$ENV_FILE" 2>/dev/null || true
    local existing_token
    existing_token="$(read_env_val "$ENV_FILE" CLOUDDIVE_API_TOKEN)"
    if [ "${#existing_token}" -lt 16 ]; then
      existing_token="$(generate_token)"
      set_env_val "$ENV_FILE" CLOUDDIVE_API_TOKEN "$existing_token"
      echo "Generated new CLOUDDIVE_API_TOKEN in ${ENV_FILE} ($(mask_token "$existing_token"))."
    fi
    if [ -n "$MIRROR" ] || [ -n "$TAG_OPT" ]; then
      local cur_img cur_mirror cur_tag
      cur_img="$(read_env_val "$ENV_FILE" CLOUDDIVE_IMAGE)"
      if [ -n "$MIRROR" ]; then
        cur_mirror="$MIRROR"
      elif [[ "$cur_img" == docker.cnb.cool/* ]]; then
        cur_mirror="cnb"
      else
        cur_mirror="github"
      fi
      if [ -n "$TAG_OPT" ]; then
        cur_tag="$TAG_OPT"
      elif [[ "$cur_img" == *:* ]]; then
        cur_tag="${cur_img##*:}"
      else
        cur_tag="latest"
      fi
      set_env_val "$ENV_FILE" CLOUDDIVE_IMAGE "$(image_for_mirror "$cur_mirror" "$cur_tag")"
    fi
    if [ -n "$PROFILE_OPT" ]; then
      set_env_val "$ENV_FILE" CLOUDDIVE_PROFILE "$PROFILE_OPT"
      if [ "$PROFILE_OPT" = "lite" ]; then
        set_env_val "$ENV_FILE" CLOUDDIVE_MEM_LIMIT "2g"
        set_env_val "$ENV_FILE" CLOUDDIVE_SHM_SIZE "512m"
      else
        set_env_val "$ENV_FILE" CLOUDDIVE_MEM_LIMIT "4g"
        set_env_val "$ENV_FILE" CLOUDDIVE_SHM_SIZE "1gb"
      fi
    fi
    if [ -n "$REGION_OPT" ]; then
      set_env_val "$ENV_FILE" CLOUDDIVE_REGION "$REGION_OPT"
    fi
    if [ -n "$LANG_OPT" ]; then
      set_env_val "$ENV_FILE" CLOUDDIVE_LANG "$LANG_OPT"
    fi
    if [ -n "$TZ_OPT" ]; then
      set_env_val "$ENV_FILE" CLOUDDIVE_TZ "$TZ_OPT"
    fi
    if [ -n "$SEARCH_OPT" ]; then
      set_env_val "$ENV_FILE" CLOUDDIVE_SEARCH_ENGINE "$SEARCH_OPT"
    fi
    if [ -n "$PORT_OPT" ]; then
      set_env_val "$ENV_FILE" CLOUDDIVE_PORT "$PORT_OPT"
    fi
    if [ -n "$PUBLIC_URL_OPT" ]; then
      set_env_val "$ENV_FILE" CLOUDDIVE_PUBLIC_URL "$PUBLIC_URL_OPT"
    fi
  fi
  return 0
}

run_compose() {
  if [ -n "${CLOUDDIVE_DOCKER_COMPOSE_BIN:-}" ]; then
    "${CLOUDDIVE_DOCKER_COMPOSE_BIN}" --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@"
    return
  fi
  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@"
  elif command -v docker-compose >/dev/null 2>&1; then
    docker-compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@"
  else
    echo "Error: Docker Compose not found. Install Docker Engine + Compose v2 first." >&2
    exit 1
  fi
}

get_port() {
  local p="${PORT_OPT:-}"
  if [ -z "$p" ]; then
    p="$(read_env_val "$ENV_FILE" CLOUDDIVE_PORT)"
  fi
  printf '%s' "${p:-18866}"
}

get_base_url() {
  local pub="${PUBLIC_URL_OPT:-}"
  if [ -z "$pub" ]; then
    pub="$(read_env_val "$ENV_FILE" CLOUDDIVE_PUBLIC_URL)"
  fi
  pub="${pub%/}"
  if [ -n "$pub" ]; then
    printf '%s' "$pub"
  else
    printf 'http://127.0.0.1:%s' "$(get_port)"
  fi
}

wait_healthy() {
  local port="$1"
  local max_wait="${CLOUDDIVE_DEPLOY_WAIT_SECONDS:-90}"
  local elapsed=0
  while [ "$elapsed" -lt "$max_wait" ]; do
    local out=""
    if out="$(curl --noproxy '*' -fsS "http://127.0.0.1:${port}/health" 2>/dev/null || true)"; then
      if [[ "$out" == *'"ready":true'* ]]; then
        printf '%s' "$out"
        return 0
      fi
    fi
    sleep 1
    elapsed=$((elapsed + 1))
  done
  echo "Error: timed out waiting for http://127.0.0.1:${port}/health (check './docker/deploy.sh logs')." >&2
  return 1
}

mint_viewer_url() {
  local port="$1"
  local base_url="$2"
  local token
  token="$(read_env_val "$ENV_FILE" CLOUDDIVE_API_TOKEN)"
  if [ -z "$token" ]; then
    echo "Error: CLOUDDIVE_API_TOKEN not found in ${ENV_FILE}." >&2
    return 1
  fi
  local resp
  resp="$(printf 'header = "Authorization: Bearer %s"\n' "$token" | \
    curl --noproxy '*' -fsS -X POST -K - "http://127.0.0.1:${port}/viewer-ticket")"
  local vpath=""
  if command -v python3 >/dev/null 2>&1; then
    vpath="$(python3 -c 'import json,sys; d=json.loads(sys.stdin.read()); print(d.get("viewerPath",""), end="")' <<< "$resp")"
  elif command -v node >/dev/null 2>&1; then
    vpath="$(node -e 'const d=JSON.parse(require("fs").readFileSync(0,"utf8")); process.stdout.write(d.viewerPath||"")' <<< "$resp")"
  elif command -v jq >/dev/null 2>&1; then
    vpath="$(jq -r '.viewerPath // ""' <<< "$resp")"
  fi
  if [ -z "$vpath" ]; then
    echo "Error: failed to parse viewerPath from /viewer-ticket response." >&2
    return 1
  fi
  if [[ "$base_url" =~ ^(https?://[^/]+)(/.*)$ ]]; then
    local _origin="${BASH_REMATCH[1]}"
    local _bpath="${BASH_REMATCH[2]}"
    if [ "$vpath" = "$_bpath" ] || [[ "$vpath" == "${_bpath}/"* ]]; then
      printf '%s%s' "$_origin" "$vpath"
      return 0
    fi
  fi
  printf '%s%s' "$base_url" "$vpath"
}

print_connect_guide() {
  local base_url="$1"
  local token masked
  token="$(read_env_val "$ENV_FILE" CLOUDDIVE_API_TOKEN)"
  masked="$(mask_token "${token:-}")"
  echo ""
  echo "Connect local CLI / AI agent (token stored in ${ENV_FILE}: ${masked}):"
  echo "  clouddive init --backend docker --docker-url \"${base_url}\" --api-token \"\$(grep '^CLOUDDIVE_API_TOKEN=' '${ENV_FILE}' | cut -d= -f2-)\""
  if [[ "$base_url" == http://127.0.0.1* ]]; then
    echo "Remote access: point a domain to this host with docker/Caddyfile.example (HTTPS), then pass --url https://<your-domain>."
  fi
}

print_health_summary() {
  local raw="$1"
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$raw" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
state = "sleeping" if d.get("desktopSleeping") else "awake"
print(
    f"CloudDive OK | version={d.get('version','?')} | profile={d.get('profile','standard')} "
    f"| lowMem={d.get('lowMem', False)} | desktop={state} | res={d.get('resolution','?')} "
    f"| chrome={d.get('chrome')} | viewer={d.get('viewer')} | runtime={d.get('runtime')}"
)
PY
  elif command -v node >/dev/null 2>&1; then
    node -e '
      const d = JSON.parse(process.argv[1]);
      const state = d.desktopSleeping ? "sleeping" : "awake";
      console.log(`CloudDive OK | version=${d.version||"?"} | profile=${d.profile||"standard"} | lowMem=${Boolean(d.lowMem)} | desktop=${state} | res=${d.resolution||"?"} | chrome=${d.chrome} | viewer=${d.viewer} | runtime=${d.runtime}`);
    ' "$raw"
  else
    echo "$raw"
  fi
}

validate_options

case "$CMD" in
  up)
    ensure_env_file
    if [ "$INIT_ONLY" -eq 1 ]; then
      exit 0
    fi
    run_compose up -d
    PORT_VAL="$(get_port)"
    BASE_URL="$(get_base_url)"
    HEALTH_RAW="$(wait_healthy "$PORT_VAL")"
    print_health_summary "$HEALTH_RAW"
    VIEWER_URL="$(mint_viewer_url "$PORT_VAL" "$BASE_URL")"
    echo "Viewer (30 min): ${VIEWER_URL}"
    print_connect_guide "$BASE_URL"
    ;;
  down)
    run_compose down
    echo "Stopped CloudDive container (persistent volume clouddive-workspace kept)."
    ;;
  restart)
    run_compose restart
    PORT_VAL="$(get_port)"
    HEALTH_RAW="$(wait_healthy "$PORT_VAL")"
    print_health_summary "$HEALTH_RAW"
    ;;
  status)
    PORT_VAL="$(get_port)"
    HEALTH_RAW="$(curl --noproxy '*' -fsS "http://127.0.0.1:${PORT_VAL}/health")"
    print_health_summary "$HEALTH_RAW"
    ;;
  viewer)
    PORT_VAL="$(get_port)"
    BASE_URL="$(get_base_url)"
    VIEWER_URL="$(mint_viewer_url "$PORT_VAL" "$BASE_URL")"
    echo "$VIEWER_URL"
    ;;
  update)
    ensure_env_file
    run_compose pull
    run_compose up -d
    PORT_VAL="$(get_port)"
    HEALTH_RAW="$(wait_healthy "$PORT_VAL")"
    print_health_summary "$HEALTH_RAW"
    ;;
  logs)
    if [ "${#EXTRA_ARGS[@]}" -gt 0 ]; then
      run_compose logs "${EXTRA_ARGS[@]}"
    else
      run_compose logs -f --tail=100
    fi
    ;;
  connect)
    if [ ! -f "$ENV_FILE" ]; then
      echo "Error: ${ENV_FILE} not found. Run './docker/deploy.sh up' first." >&2
      exit 1
    fi
    BASE_URL="$(get_base_url)"
    print_connect_guide "$BASE_URL"
    ;;
esac
