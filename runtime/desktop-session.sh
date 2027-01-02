#!/usr/bin/env bash
# CloudDive clean-room desktop session launcher (idempotent).
# Starts Xtigervnc (or Xvfb fallback), D-Bus, Openbox, tint2, fcitx5, headed Chrome (CDP :9222),
# noVNC fallback bridge (:5900/:6080), and the UDS JSON-RPC 2.0 automation daemon.
# Always strips all CNB, CloudDive, and LLM API secrets via env-policy.mjs before spawning.

set -euo pipefail

MODE="${1:-start}"
RUNTIME_DIR="${CLOUDDIVE_RUNTIME_DIR:-/opt/clouddive/runtime}"
DEFAULTS_DIR="${CLOUDDIVE_DEFAULTS_DIR:-/opt/clouddive/desktop-defaults}"
STATE_DIR="${CLOUDDIVE_STATE_DIR:-/tmp/clouddive}"
RUN_DIR="${CLOUDDIVE_RUN_DIR:-/tmp/clouddive-run}"
WORKSPACE_DIR="${CLOUDDIVE_WORKSPACE:-/workspace}"
AUTOMATION_SOCK="${CLOUDDIVE_AUTOMATION_SOCK:-${RUN_DIR}/automation.sock}"
CONTROL_SOCK="${CLOUDDIVE_CONTROL_SOCK:-${RUN_DIR}/control-ro.sock}"
CDP_PORT="${CLOUDDIVE_CDP_PORT:-9222}"
VNC_PORT="${CLOUDDIVE_VNC_PORT:-5900}"
NOVNC_WS_PORT="${CLOUDDIVE_NOVNC_PORT:-6080}"
DISP="${DISPLAY:-:99}"
CHROME_DIR="${WORKSPACE_DIR}/.clouddive/chrome"
RAW_RESOLUTION="${CLOUDDIVE_RESOLUTION:-}"
if [ -z "$RAW_RESOLUTION" ] && [ -f "${RUN_DIR}/resolution" ]; then
  RAW_RESOLUTION="$(tr -d '[:space:]' < "${RUN_DIR}/resolution" 2>/dev/null || true)"
fi

# Resolve validated desktop environment params (profile/lowMem, dock hide, display backend, audio, privilege drop, TZ, LANG, proxy) BEFORE scrubbing CLOUDDIVE_*.
DESK_PROFILE="standard"
DESK_LOW_MEM=0
DESK_MACHINE_TIER="standard"
DESK_CHROME_RENDERER_LIMIT=0
DESK_HIDE_DOCK=0
DESK_DISPLAY_BACKEND="auto"
DESK_AUDIO_ENABLED=1
DESK_DROP_PRIVILEGES=0
DESK_USER="clouddive"
DESK_ALLOW_SUDO=0
DESK_TZ=""
DESK_EFFECTIVE_TZ=""
DESK_LANG="en_US.UTF-8"
DESK_SYSTEM_LANG="en_US.UTF-8"
DESK_SYSTEM_LOCALE_SUPPORTED=1
DESK_CHROME_LANG="en-US"
DESK_LANGUAGE="en_US:en"
DESK_SEARCH_ENGINE="google"
DESK_CHROME_TRANSLATE=0
DESK_PROXY=""
DESK_NO_PROXY=""
DESK_CHROME_HOST_RESOLVER_RULES=""
DESK_START_URL=""
DESK_CHROME_EXTRA_ARGS=()
if command -v node >/dev/null 2>&1 && [ -f "${RUNTIME_DIR}/desktop-env.mjs" ]; then
  while IFS= read -r -d '' _k && IFS= read -r -d '' _v; do
    case "$_k" in
      DESK_PROFILE) DESK_PROFILE="$_v" ;;
      DESK_LOW_MEM) DESK_LOW_MEM="$_v" ;;
      DESK_MACHINE_TIER) DESK_MACHINE_TIER="$_v" ;;
      DESK_CHROME_RENDERER_LIMIT) DESK_CHROME_RENDERER_LIMIT="$_v" ;;
      DESK_HIDE_DOCK) DESK_HIDE_DOCK="$_v" ;;
      DESK_DISPLAY_BACKEND) DESK_DISPLAY_BACKEND="$_v" ;;
      DESK_AUDIO_ENABLED) DESK_AUDIO_ENABLED="$_v" ;;
      DESK_DROP_PRIVILEGES) DESK_DROP_PRIVILEGES="$_v" ;;
      DESK_USER) DESK_USER="$_v" ;;
      DESK_ALLOW_SUDO) DESK_ALLOW_SUDO="$_v" ;;
      DESK_TZ) DESK_TZ="$_v" ;;
      DESK_EFFECTIVE_TZ) DESK_EFFECTIVE_TZ="$_v" ;;
      DESK_EFFECTIVE_LANG) DESK_LANG="$_v" ;;
      DESK_EFFECTIVE_SYSTEM_LANG) DESK_SYSTEM_LANG="$_v" ;;
      DESK_SYSTEM_LOCALE_SUPPORTED) DESK_SYSTEM_LOCALE_SUPPORTED="$_v" ;;
      DESK_EFFECTIVE_CHROME_LANG) DESK_CHROME_LANG="$_v" ;;
      DESK_EFFECTIVE_LANGUAGE) DESK_LANGUAGE="$_v" ;;
      DESK_SEARCH_ENGINE) DESK_SEARCH_ENGINE="$_v" ;;
      DESK_CHROME_TRANSLATE) DESK_CHROME_TRANSLATE="$_v" ;;
      DESK_PROXY) DESK_PROXY="$_v" ;;
      DESK_NO_PROXY) DESK_NO_PROXY="$_v" ;;
      DESK_CHROME_HOST_RESOLVER_RULES) DESK_CHROME_HOST_RESOLVER_RULES="$_v" ;;
      DESK_START_URL) DESK_START_URL="$_v" ;;
    esac
  done < <(node "${RUNTIME_DIR}/desktop-env.mjs" --session-env)
  while IFS= read -r -d '' _carg; do
    [ -n "$_carg" ] && DESK_CHROME_EXTRA_ARGS+=("$_carg")
  done < <(node "${RUNTIME_DIR}/desktop-env.mjs" --chrome-extra-args)
  if [ "$MODE" != "ensure-audio" ] && [ "$MODE" != "stop" ]; then
    CLOUDDIVE_SEARCH_ENGINE="$DESK_SEARCH_ENGINE" CLOUDDIVE_CHROME_TRANSLATE="$DESK_CHROME_TRANSLATE" \
      node "${RUNTIME_DIR}/desktop-env.mjs" --write-chrome-policy \
        "${CLOUDDIVE_CHROME_POLICY_FILE:-/etc/opt/chrome/policies/managed/clouddive.json}" \
        --workspace "$WORKSPACE_DIR" >/dev/null || \
      echo "[clouddive] warning: continuing with existing Chrome policies" >&2
  fi
fi
DESK_W=1920
DESK_H=1080
if [ "$DESK_LOW_MEM" = "1" ] || [ "$DESK_PROFILE" = "lite" ]; then
  DESK_W=1280
  DESK_H=800
fi
if [ "$MODE" != "stop" ] && command -v node >/dev/null 2>&1 && [ -f "${RUNTIME_DIR}/resolution.mjs" ]; then
  CPU_COUNT="$(nproc 2>/dev/null || echo 1)"
  if read -r _rw _rh < <(CLOUDDIVE_RESOLUTION="$RAW_RESOLUTION" CLOUDDIVE_PROFILE="$DESK_PROFILE" CLOUDDIVE_LOW_MEM="$DESK_LOW_MEM" node "${RUNTIME_DIR}/resolution.mjs" --resolve --cpus "$CPU_COUNT"); then
    DESK_W="$_rw"
    DESK_H="$_rh"
  fi
fi
ACTIVE_DISPLAY_BACKEND="xvfb"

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

run_as_desktop() {
  if [ "$DROP_PRIVS_ACTIVE" = "1" ]; then
    local -a sp_args=("--reuid=${TARGET_UID}" "--regid=${TARGET_GID}" "--init-groups")
    if [ "$DESK_ALLOW_SUDO" != "1" ]; then
      sp_args+=("--no-new-privs")
    fi
    env "HOME=${TARGET_HOME}" "USER=${DESK_USER}" "LOGNAME=${DESK_USER}" \
      setpriv "${sp_args[@]}" -- "$@"
  else
    "$@"
  fi
}

launch_bg_desktop() {
  local log_file="$1"
  shift
  if [ "$DROP_PRIVS_ACTIVE" = "1" ]; then
    local -a sp_args=("--reuid=${TARGET_UID}" "--regid=${TARGET_GID}" "--init-groups")
    if [ "$DESK_ALLOW_SUDO" != "1" ]; then
      sp_args+=("--no-new-privs")
    fi
    nohup setsid env "HOME=${TARGET_HOME}" "USER=${DESK_USER}" "LOGNAME=${DESK_USER}" \
      setpriv "${sp_args[@]}" -- "$@" \
      </dev/null >>"$log_file" 2>&1 &
  else
    nohup setsid "$@" </dev/null >>"$log_file" 2>&1 &
  fi
}

# Scrub every sensitive environment variable according to runtime/env-policy.mjs
if command -v node >/dev/null 2>&1 && [ -f "${RUNTIME_DIR}/env-policy.mjs" ]; then
  while IFS= read -r secret_key; do
    [ -n "$secret_key" ] && unset "$secret_key" || true
  done < <(node "${RUNTIME_DIR}/env-policy.mjs" --print-unset 2>/dev/null || true)
fi

export DISPLAY="$DISP"
export PATH="${WORKSPACE_DIR}/.clouddive/local/bin:${PATH}"
export XDG_CONFIG_HOME="${WORKSPACE_DIR}/.clouddive/config"
export GTK_IM_MODULE="fcitx"
export QT_IM_MODULE="fcitx"
export XMODIFIERS="@im=fcitx"
export SDL_IM_MODULE="fcitx"

if [ -n "$DESK_EFFECTIVE_TZ" ]; then
  export TZ="$DESK_EFFECTIVE_TZ"
elif [ -n "$DESK_TZ" ]; then
  export TZ="$DESK_TZ"
fi
if [ "$DESK_SYSTEM_LOCALE_SUPPORTED" = "1" ]; then
  unset LC_ALL
  export LANG="${DESK_SYSTEM_LANG:-$DESK_LANG}"
else
  export LANG="C.UTF-8"
  export LC_ALL="C.UTF-8"
fi
export DESK_CHROME_TRANSLATE
export DESK_PROFILE
export DESK_LOW_MEM
export DESK_MACHINE_TIER
export DESK_CHROME_RENDERER_LIMIT
if [ -n "$DESK_LANGUAGE" ]; then
  export LANGUAGE="$DESK_LANGUAGE"
else
  unset LANGUAGE
fi
if [ -n "$DESK_PROXY" ]; then
  export HTTP_PROXY="$DESK_PROXY"
  export HTTPS_PROXY="$DESK_PROXY"
  export ALL_PROXY="$DESK_PROXY"
  export http_proxy="$DESK_PROXY"
  export https_proxy="$DESK_PROXY"
  export all_proxy="$DESK_PROXY"
  _no_proxy="${DESK_NO_PROXY:-${NO_PROXY:-${no_proxy:-}}}"
  for _h in 127.0.0.1 localhost ::1; do
    case ",${_no_proxy}," in
      *",${_h},"*) ;;
      *) _no_proxy="${_no_proxy:+${_no_proxy},}${_h}" ;;
    esac
  done
  export NO_PROXY="$_no_proxy"
  export no_proxy="$_no_proxy"
elif [ -n "$DESK_NO_PROXY" ]; then
  _no_proxy="$DESK_NO_PROXY"
  for _h in 127.0.0.1 localhost ::1; do
    case ",${_no_proxy}," in
      *",${_h},"*) ;;
      *) _no_proxy="${_no_proxy:+${_no_proxy},}${_h}" ;;
    esac
  done
  export NO_PROXY="$_no_proxy"
  export no_proxy="$_no_proxy"
fi

mkdir -p "$STATE_DIR" "$RUN_DIR" "$CHROME_DIR" "${WORKSPACE_DIR}/downloads"
chmod 700 "$RUN_DIR" 2>/dev/null || true
if [ "$MODE" != "stop" ]; then
  printf '%sx%s\n' "$DESK_W" "$DESK_H" > "${RUN_DIR}/resolution"
fi

if [ "$DROP_PRIVS_ACTIVE" = "1" ]; then
  mkdir -p /tmp/.X11-unix
  chmod 1777 /tmp/.X11-unix 2>/dev/null || true
  mkdir -p "${TARGET_HOME}/.config"
  for app in openbox tint2 pcmanfm xfce4 fcitx5 mousepad gtk-3.0; do
    mkdir -p "${WORKSPACE_DIR}/.clouddive/config/${app}"
    if [ ! -L "${TARGET_HOME}/.config/${app}" ]; then
      rm -rf "${TARGET_HOME}/.config/${app}"
      ln -sfn "${WORKSPACE_DIR}/.clouddive/config/${app}" "${TARGET_HOME}/.config/${app}"
    fi
  done
  chown -R "${TARGET_UID}:${TARGET_GID}" \
    "$RUN_DIR" "$STATE_DIR" \
    "${WORKSPACE_DIR}/.clouddive" "${WORKSPACE_DIR}/downloads" \
    "${TARGET_HOME}/.config" 2>/dev/null || true
  chown "${TARGET_UID}:${TARGET_GID}" "$TARGET_HOME" 2>/dev/null || true
fi

# Apply CLOUDDIVE_HIDE_DOCK safely to tint2rc without disturbing other user settings.
if [ "$MODE" != "stop" ]; then
  TINT2_CFG="${WORKSPACE_DIR}/.clouddive/config/tint2/tint2rc"
  if [ ! -f "$TINT2_CFG" ] && [ -f "${DEFAULTS_DIR}/tint2/tint2rc" ]; then
    mkdir -p "$(dirname "$TINT2_CFG")"
    cp -f "${DEFAULTS_DIR}/tint2/tint2rc" "$TINT2_CFG"
  fi
  if [ -f "$TINT2_CFG" ] && command -v node >/dev/null 2>&1 && [ -f "${RUNTIME_DIR}/desktop-env.mjs" ]; then
    CLOUDDIVE_HIDE_DOCK="$DESK_HIDE_DOCK" node "${RUNTIME_DIR}/desktop-env.mjs" --apply-tint2 "$TINT2_CFG" >/dev/null || true
    if [ "$DROP_PRIVS_ACTIVE" = "1" ]; then
      chown "${TARGET_UID}:${TARGET_GID}" "$TINT2_CFG" 2>/dev/null || true
    fi
  fi
fi

tcp_ready() {
  local port="$1"
  python3 - "$port" <<'PY' >/dev/null 2>&1
import socket, sys
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.settimeout(0.4)
try:
    s.connect(("127.0.0.1", int(sys.argv[1])))
    sys.exit(0)
except OSError:
    sys.exit(1)
finally:
    s.close()
PY
}

daemon_ready() {
  python3 - "$AUTOMATION_SOCK" <<'PY' >/dev/null 2>&1
import json, socket, sys
sock_path = sys.argv[1]
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.settimeout(0.8)
try:
    s.connect(sock_path)
    s.sendall(b'{"jsonrpc":"2.0","id":1,"method":"system.ping","params":{}}\n')
    data = s.recv(4096)
    msg = json.loads(data.decode("utf-8").splitlines()[0])
    sys.exit(0 if msg.get("result", {}).get("ok") else 1)
except Exception:
    sys.exit(1)
finally:
    s.close()
PY
}

start_xvfb_server() {
  local disp_num="$1"
  local xsock="$2"
  pkill -f "Xvfb ${DISP}" >/dev/null 2>&1 || true
  pkill -f "Xtigervnc ${DISP}" >/dev/null 2>&1 || true
  rm -f "/tmp/.X${disp_num}-lock" "$xsock"
  launch_bg_desktop "${RUN_DIR}/xvfb.log" \
    Xvfb "$DISP" -screen 0 "${DESK_W}x${DESK_H}x24" -ac +extension RANDR +render -noreset
  for _ in $(seq 1 30); do
    if [ -S "$xsock" ] && run_as_desktop xdpyinfo -display "$DISP" >/dev/null 2>&1; then
      break
    fi
    sleep 0.2
  done
  ACTIVE_DISPLAY_BACKEND="xvfb"
  printf '%s\n' "$ACTIVE_DISPLAY_BACKEND" > "${RUN_DIR}/display-backend"
  if [ "$DROP_PRIVS_ACTIVE" = "1" ]; then
    chown "${TARGET_UID}:${TARGET_GID}" "${RUN_DIR}/display-backend" "${RUN_DIR}/xvfb.log" 2>/dev/null || true
  fi
}

ensure_x_server() {
  local disp_num="${DISP#:}"
  local xsock="/tmp/.X11-unix/X${disp_num}"
  if [ -S "$xsock" ] && run_as_desktop xdpyinfo -display "$DISP" >/dev/null 2>&1; then
    if [ -f "${RUN_DIR}/display-backend" ]; then
      local saved_be
      saved_be="$(tr -d '[:space:]' < "${RUN_DIR}/display-backend" 2>/dev/null || true)"
      if [ "$saved_be" = "xtigervnc" ] || [ "$saved_be" = "xvfb" ]; then
        ACTIVE_DISPLAY_BACKEND="$saved_be"
        return
      fi
    fi
    if pgrep -f "Xtigervnc ${DISP}" >/dev/null 2>&1; then
      ACTIVE_DISPLAY_BACKEND="xtigervnc"
    else
      ACTIVE_DISPLAY_BACKEND="xvfb"
    fi
    printf '%s\n' "$ACTIVE_DISPLAY_BACKEND" > "${RUN_DIR}/display-backend"
    if [ "$DROP_PRIVS_ACTIVE" = "1" ]; then
      chown "${TARGET_UID}:${TARGET_GID}" "${RUN_DIR}/display-backend" 2>/dev/null || true
    fi
    return
  fi

  local want_backend="xvfb"
  if [ "$DESK_DISPLAY_BACKEND" = "xvfb" ]; then
    want_backend="xvfb"
  elif command -v Xtigervnc >/dev/null 2>&1; then
    want_backend="xtigervnc"
  else
    if [ "$DESK_DISPLAY_BACKEND" = "xtigervnc" ]; then
      echo "[clouddive] warning: CLOUDDIVE_DISPLAY_BACKEND=xtigervnc requested but Xtigervnc not found; falling back to Xvfb." >&2
    fi
    want_backend="xvfb"
  fi

  if [ "$want_backend" = "xtigervnc" ]; then
    pkill -f "Xtigervnc ${DISP}" >/dev/null 2>&1 || true
    pkill -f "Xvfb ${DISP}" >/dev/null 2>&1 || true
    rm -f "/tmp/.X${disp_num}-lock" "$xsock"
    launch_bg_desktop "${RUN_DIR}/xtigervnc.log" \
      Xtigervnc "$DISP" \
      -rfbport "$VNC_PORT" \
      -localhost yes \
      -SecurityTypes None \
      -AlwaysShared \
      -geometry "${DESK_W}x${DESK_H}" \
      -depth 24
    local ok=0
    for _ in $(seq 1 30); do
      if [ -S "$xsock" ] && run_as_desktop xdpyinfo -display "$DISP" >/dev/null 2>&1; then
        ok=1
        break
      fi
      sleep 0.2
    done
    if [ "$ok" = "1" ]; then
      ACTIVE_DISPLAY_BACKEND="xtigervnc"
      printf '%s\n' "$ACTIVE_DISPLAY_BACKEND" > "${RUN_DIR}/display-backend"
      if [ "$DROP_PRIVS_ACTIVE" = "1" ]; then
        chown "${TARGET_UID}:${TARGET_GID}" "${RUN_DIR}/display-backend" "${RUN_DIR}/xtigervnc.log" 2>/dev/null || true
      fi
      return
    fi
    echo "[clouddive] warning: Xtigervnc failed to start on ${DISP}; falling back to Xvfb + x11vnc." >&2
  fi

  start_xvfb_server "$disp_num" "$xsock"
}

ensure_dbus() {
  local addr_file="${RUN_DIR}/dbus.addr"
  local pid_file="${RUN_DIR}/dbus.pid"
  if [ -f "$addr_file" ] && pgrep -x dbus-daemon >/dev/null 2>&1; then
    DBUS_SESSION_BUS_ADDRESS="$(cat "$addr_file")"
    export DBUS_SESSION_BUS_ADDRESS
    return
  fi
  if command -v dbus-daemon >/dev/null 2>&1; then
    local dbus_out addr dbus_pid
    dbus_out="$(run_as_desktop dbus-daemon --session --fork --print-address --print-pid 2>/dev/null || true)"
    addr="$(printf '%s\n' "$dbus_out" | sed -n '1p')"
    dbus_pid="$(printf '%s\n' "$dbus_out" | sed -n '2p')"
    if [ -n "$addr" ]; then
      printf '%s\n' "$addr" > "$addr_file"
      if [[ "$dbus_pid" =~ ^[0-9]+$ ]]; then
        printf '%s\n' "$dbus_pid" > "$pid_file"
      fi
      if [ "$DROP_PRIVS_ACTIVE" = "1" ]; then
        chown "${TARGET_UID}:${TARGET_GID}" "$addr_file" "$pid_file" 2>/dev/null || true
      fi
      export DBUS_SESSION_BUS_ADDRESS="$addr"
    fi
  fi
}

ensure_pulseaudio() {
  if [ "$DESK_AUDIO_ENABLED" != "1" ]; then
    return
  fi
  if ! command -v pulseaudio >/dev/null 2>&1; then
    return
  fi
  local pulse_dir="${RUN_DIR}/pulse"
  local pulse_sock="${pulse_dir}/native"
  local sink_name="clouddive_sink"
  mkdir -p "$pulse_dir"
  chmod 700 "$pulse_dir" 2>/dev/null || true
  if [ "$DROP_PRIVS_ACTIVE" = "1" ]; then
    chown -R "${TARGET_UID}:${TARGET_GID}" "$pulse_dir" 2>/dev/null || true
  fi
  export PULSE_SERVER="unix:${pulse_sock}"
  export PULSE_SINK="${sink_name}"
  export PULSE_RUNTIME_PATH="${pulse_dir}"
  export PULSE_STATE_PATH="${pulse_dir}"

  if [ -S "$pulse_sock" ] && command -v pactl >/dev/null 2>&1 && run_as_desktop pactl info >/dev/null 2>&1; then
    if run_as_desktop pactl list short sinks 2>/dev/null | grep -q "$sink_name"; then
      run_as_desktop pactl set-default-sink "$sink_name" >/dev/null 2>&1 || true
      return
    fi
    if run_as_desktop pactl load-module module-null-sink "sink_name=${sink_name}" "sink_properties=device.description=CloudDiveVirtualAudio" >/dev/null 2>&1; then
      run_as_desktop pactl set-default-sink "$sink_name" >/dev/null 2>&1 || true
      return
    fi
  fi

  run_as_desktop pulseaudio --kill >/dev/null 2>&1 || true
  rm -f "$pulse_sock" "${pulse_dir}/pid"
  run_as_desktop pulseaudio \
    --daemonize=yes \
    --disallow-exit \
    --exit-idle-time=-1 \
    --disable-shm=yes \
    -n \
    --load="module-native-protocol-unix socket=${pulse_sock} auth-anonymous=1" \
    --load="module-null-sink sink_name=${sink_name} sink_properties=device.description=CloudDiveVirtualAudio" \
    --load="module-always-sink" \
    </dev/null >>"${RUN_DIR}/pulseaudio.log" 2>&1 || true

  for _ in $(seq 1 20); do
    if [ -S "$pulse_sock" ]; then
      if ! command -v pactl >/dev/null 2>&1 || run_as_desktop pactl info >/dev/null 2>&1; then
        break
      fi
    fi
    sleep 0.15
  done
  if [ -S "$pulse_sock" ] && command -v pactl >/dev/null 2>&1; then
    if ! run_as_desktop pactl list short sinks 2>/dev/null | grep -q "$sink_name"; then
      run_as_desktop pactl load-module module-null-sink "sink_name=${sink_name}" "sink_properties=device.description=CloudDiveVirtualAudio" >/dev/null 2>&1 || true
    fi
    run_as_desktop pactl set-default-sink "$sink_name" >/dev/null 2>&1 || true
  fi
  if [ "$DROP_PRIVS_ACTIVE" = "1" ]; then
    chown -R "${TARGET_UID}:${TARGET_GID}" "$pulse_dir" "${RUN_DIR}/pulseaudio.log" 2>/dev/null || true
  fi
}

ensure_desktop_shell() {
  if ! pgrep -x openbox >/dev/null 2>&1; then
    launch_bg_desktop "${RUN_DIR}/openbox.log" openbox
    sleep 0.4
  fi
  if ! pgrep -x tint2 >/dev/null 2>&1; then
    launch_bg_desktop "${RUN_DIR}/tint2.log" tint2
  fi
  if ! pgrep -x fcitx5 >/dev/null 2>&1 && command -v fcitx5 >/dev/null 2>&1; then
    launch_bg_desktop "${RUN_DIR}/fcitx5.log" fcitx5 -d
    sleep 0.2
  fi
}

ensure_chrome() {
  if tcp_ready "$CDP_PORT"; then
    return
  fi
  if ! pgrep -f "[-]-user-data-dir=${CHROME_DIR}" >/dev/null 2>&1; then
    rm -f "${CHROME_DIR}/SingletonLock" "${CHROME_DIR}/SingletonCookie" "${CHROME_DIR}/SingletonSocket"
    local chrome_args=("--window-size=${DESK_W},${DESK_H}" "--window-position=0,0" "--log-level=3")
    if [[ "$DESK_CHROME_RENDERER_LIMIT" =~ ^[0-9]+$ ]] && [ "$DESK_CHROME_RENDERER_LIMIT" -ge 1 ]; then
      chrome_args+=("--renderer-process-limit=${DESK_CHROME_RENDERER_LIMIT}")
    fi
    if [ -n "$DESK_CHROME_LANG" ]; then
      chrome_args+=("--lang=${DESK_CHROME_LANG}")
    fi
    if [ -n "$DESK_PROXY" ]; then
      local bypass_list="${NO_PROXY:-127.0.0.1,localhost,::1}"
      bypass_list="${bypass_list//,/;}"
      chrome_args+=("--proxy-server=${DESK_PROXY}" "--proxy-bypass-list=${bypass_list}")
    fi
    if [ -n "$DESK_CHROME_HOST_RESOLVER_RULES" ]; then
      export DESK_CHROME_HOST_RESOLVER_RULES
      chrome_args+=("--host-resolver-rules=${DESK_CHROME_HOST_RESOLVER_RULES}")
    fi
    if [ "${#DESK_CHROME_EXTRA_ARGS[@]}" -gt 0 ]; then
      chrome_args+=("${DESK_CHROME_EXTRA_ARGS[@]}")
    fi
    if [ -n "$DESK_START_URL" ]; then
      case "$DESK_START_URL" in
        http://*|https://*)
          chrome_args+=("$DESK_START_URL")
          ;;
      esac
    fi
    launch_bg_desktop "${RUN_DIR}/chrome.log" /usr/local/bin/clouddive-chrome "${chrome_args[@]}"
  fi
  for _ in $(seq 1 75); do
    if curl --noproxy '*' -fsS "http://127.0.0.1:${CDP_PORT}/json/version" >/dev/null 2>&1; then
      return
    fi
    sleep 0.2
  done
  echo "[clouddive] warning: Chrome CDP did not become ready on :${CDP_PORT} within 15s" >&2
}

ensure_novnc_fallback() {
  if [ "$ACTIVE_DISPLAY_BACKEND" != "xtigervnc" ] && ! tcp_ready "$VNC_PORT" && command -v x11vnc >/dev/null 2>&1; then
    launch_bg_desktop "${RUN_DIR}/x11vnc.log" \
      x11vnc -display "$DISP" -rfbport "$VNC_PORT" -listen 127.0.0.1 \
      -localhost -nopw -forever -shared -noxdamage
    for _ in $(seq 1 25); do
      tcp_ready "$VNC_PORT" && break
      sleep 0.2
    done
  fi
  if ! tcp_ready "$NOVNC_WS_PORT"; then
    if command -v websockify >/dev/null 2>&1; then
      launch_bg_desktop "${RUN_DIR}/websockify.log" \
        websockify "127.0.0.1:${NOVNC_WS_PORT}" "127.0.0.1:${VNC_PORT}"
    else
      launch_bg_desktop "${RUN_DIR}/websockify.log" \
        python3 -m websockify "127.0.0.1:${NOVNC_WS_PORT}" "127.0.0.1:${VNC_PORT}"
    fi
    for _ in $(seq 1 25); do
      tcp_ready "$NOVNC_WS_PORT" && break
      sleep 0.2
    done
  fi
}

ensure_automation_daemon() {
  if daemon_ready; then
    return
  fi
  pkill -f "automation/daemon\.py" >/dev/null 2>&1 || true
  rm -f "$AUTOMATION_SOCK"
  launch_bg_desktop "${RUN_DIR}/automation-daemon.log" \
    python3 "${RUNTIME_DIR}/automation/daemon.py" \
    --socket "$AUTOMATION_SOCK" \
    --control-socket "$CONTROL_SOCK" \
    --cdp-url "http://127.0.0.1:${CDP_PORT}" \
    --display "$DISP" \
    --width "$DESK_W" \
    --height "$DESK_H"
  for _ in $(seq 1 50); do
    if daemon_ready; then
      return
    fi
    sleep 0.2
  done
  echo "[clouddive] ERROR: automation daemon failed to start on ${AUTOMATION_SOCK}" >&2
  tail -n 30 "${RUN_DIR}/automation-daemon.log" >&2 || true
  exit 1
}

_stop_pattern_graceful() {
  local pattern="$1"
  local wait_steps="${2:-15}"
  pkill -TERM -f "$pattern" >/dev/null 2>&1 || true
  for _ in $(seq 1 "$wait_steps"); do
    pgrep -f "$pattern" >/dev/null 2>&1 || return 0
    sleep 0.1
  done
  pkill -KILL -f "$pattern" >/dev/null 2>&1 || true
}

_stop_exact_graceful() {
  local proc_name="$1"
  local wait_steps="${2:-10}"
  pkill -TERM -x "$proc_name" >/dev/null 2>&1 || true
  for _ in $(seq 1 "$wait_steps"); do
    pgrep -x "$proc_name" >/dev/null 2>&1 || return 0
    sleep 0.1
  done
  pkill -KILL -x "$proc_name" >/dev/null 2>&1 || true
}

# Idempotently stop desktop session processes (X11/Chrome/Openbox/tint2/fcitx5/noVNC/PulseAudio/automation daemon)
# while NEVER touching server.mjs or /workspace data.
stop_desktop_session() {
  local disp_num="${DISP#:}"
  disp_num="${disp_num%%.*}"
  local xsock="/tmp/.X11-unix/X${disp_num}"
  local pulse_dir="${RUN_DIR}/pulse"

  # 1. Stop automation daemon first so Playwright cleanly disconnects from CDP.
  _stop_pattern_graceful "automation/daemon\\.py.*--socket ${AUTOMATION_SOCK}" 15
  rm -f "$AUTOMATION_SOCK"

  # 2. Stop noVNC websockify / x11vnc bridges.
  _stop_pattern_graceful "websockify.*127\\.0\\.0\\.1:${NOVNC_WS_PORT}" 10
  _stop_pattern_graceful "x11vnc.*-display ${DISP}" 10

  # 3. Stop Chrome gracefully so profile cookies & SQLite flush to /workspace/.clouddive/chrome.
  _stop_pattern_graceful "[-]-user-data-dir=${CHROME_DIR}" 30
  rm -f "${CHROME_DIR}/SingletonLock" "${CHROME_DIR}/SingletonCookie" "${CHROME_DIR}/SingletonSocket"

  # 4. Stop desktop shell & IME processes.
  _stop_exact_graceful "fcitx5" 8
  _stop_exact_graceful "tint2" 8
  _stop_exact_graceful "openbox" 8

  # 5. Stop PulseAudio session daemon.
  if [ -d "$pulse_dir" ]; then
    PULSE_SERVER="unix:${pulse_dir}/native" PULSE_RUNTIME_PATH="$pulse_dir" PULSE_STATE_PATH="$pulse_dir" \
      run_as_desktop pulseaudio --kill >/dev/null 2>&1 || true
    if [ -f "${pulse_dir}/pid" ]; then
      local pa_pid
      pa_pid="$(tr -d '[:space:]' < "${pulse_dir}/pid" 2>/dev/null || true)"
      if [[ "$pa_pid" =~ ^[0-9]+$ ]] && kill -0 "$pa_pid" 2>/dev/null; then
        kill -TERM "$pa_pid" 2>/dev/null || true
        sleep 0.2
        kill -KILL "$pa_pid" 2>/dev/null || true
      fi
    fi
    rm -f "${pulse_dir}/native" "${pulse_dir}/pid"
  fi

  # 6. Stop only the session dbus-daemon recorded by ensure_dbus.
  if [ -f "${RUN_DIR}/dbus.pid" ]; then
    local dbus_pid
    dbus_pid="$(tr -d '[:space:]' < "${RUN_DIR}/dbus.pid" 2>/dev/null || true)"
    if [[ "$dbus_pid" =~ ^[0-9]+$ ]] && kill -0 "$dbus_pid" 2>/dev/null; then
      kill -TERM "$dbus_pid" 2>/dev/null || true
      sleep 0.2
      kill -KILL "$dbus_pid" 2>/dev/null || true
    fi
  fi
  rm -f "${RUN_DIR}/dbus.pid" "${RUN_DIR}/dbus.addr"

  # 7. Stop X11 display server (Xtigervnc / Xvfb) and remove stale sockets & locks.
  _stop_pattern_graceful "Xtigervnc ${DISP}" 12
  _stop_pattern_graceful "Xvfb ${DISP}" 12
  if [ -n "$disp_num" ]; then
    rm -f "/tmp/.X${disp_num}-lock" "$xsock"
  fi
  rm -f "${RUN_DIR}/display-backend"
}

case "$MODE" in
  stop)
    stop_desktop_session
    ;;
  ensure-audio)
    ensure_pulseaudio
    ;;
  ensure-chrome)
    ensure_x_server
    ensure_dbus
    ensure_pulseaudio
    ensure_chrome
    ensure_automation_daemon
    ;;
  start|*)
    ensure_x_server
    ensure_dbus
    ensure_pulseaudio
    ensure_desktop_shell
    ensure_chrome
    ensure_novnc_fallback
    ensure_automation_daemon
    ;;
esac
