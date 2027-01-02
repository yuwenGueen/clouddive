# CloudDive — Open-Source Cloud Skydive & Persistent Linux Desktop (CNB & GitHub Codespaces)
# Built cleanly from official Node 22 Debian Bookworm base image.
FROM docker.io/library/node:22-bookworm-slim

LABEL org.opencontainers.image.title="CloudDive" \
      org.opencontainers.image.description="Open-Source Cloud Skydive & Persistent Linux Desktop on CNB and GitHub Codespaces" \
      org.opencontainers.image.licenses="MIT"

ENV DEBIAN_FRONTEND=noninteractive \
    DISPLAY=:99 \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    GTK_IM_MODULE=fcitx \
    QT_IM_MODULE=fcitx \
    XMODIFIERS=@im=fcitx \
    SDL_IM_MODULE=fcitx \
    XDG_CONFIG_HOME=/workspace/.clouddive/config \
    PATH="/workspace/.clouddive/local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    CLOUDDIVE_RUNTIME_DIR=/opt/clouddive/runtime \
    CLOUDDIVE_DEFAULTS_DIR=/opt/clouddive/desktop-defaults \
    CLOUDDIVE_STATE_DIR=/tmp/clouddive \
    CLOUDDIVE_RUN_DIR=/tmp/clouddive-run \
    CLOUDDIVE_WORKSPACE=/workspace

# Core system tools, Python 3, compression, SSH, D-Bus, locales, and networking utilities
RUN apt-get update && apt-get install -y --no-install-recommends \
      bash ca-certificates curl wget gnupg git git-lfs rsync sudo locales \
      python3 python3-pip python3-venv \
      zstd xz-utils unzip p7zip-full sqlite3 jq procps libatomic1 \
      dbus dbus-x11 openssh-client openssh-server \
      iputils-ping dnsutils netcat-openbsd \
    && sed -i 's/^# *\(\(en_US\|zh_CN\|zh_TW\|ja_JP\|ko_KR\|fr_FR\|de_DE\|es_ES\)\.UTF-8\)/\1/' /etc/locale.gen \
    && locale-gen \
    && rm -rf /var/lib/apt/lists/*

# Fonts (Latin, CJK Chinese/Japanese/Korean, Emoji)
RUN apt-get update && apt-get install -y --no-install-recommends \
      fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji fonts-liberation \
    && rm -rf /var/lib/apt/lists/*

# Lightweight full Linux desktop shell, Chinese IME (fcitx5), X11 automation, Xtigervnc/Xvfb, PulseAudio, VNC/noVNC & H.264 stream tools
RUN apt-get update && apt-get install -y --no-install-recommends \
      tigervnc-standalone-server xvfb openbox tint2 xfce4-terminal pcmanfm mousepad \
      adwaita-icon-theme hicolor-icon-theme x11-xserver-utils \
      fcitx5 fcitx5-pinyin fcitx5-chinese-addons \
      fcitx5-frontend-gtk2 fcitx5-frontend-gtk3 fcitx5-frontend-qt5 fcitx5-modules \
      xdotool wmctrl x11-utils xclip pulseaudio \
      x11vnc novnc websockify imagemagick ffmpeg python3-pil \
    && rm -rf /var/lib/apt/lists/*

# Python Playwright + official Google Chrome Stable with system dependencies
RUN python3 -m pip install --break-system-packages --no-cache-dir playwright \
    && python3 -m playwright install --with-deps chrome \
    && rm -rf /var/lib/apt/lists/*

# Prepare non-root desktop user `clouddive` (uid 1000, /home/clouddive, /bin/bash) for optional CLOUDDIVE_DROP_PRIVILEGES=1
RUN if ! id -u clouddive >/dev/null 2>&1; then \
      if existing_user="$(getent passwd 1000 | cut -d: -f1)" && [ -n "$existing_user" ]; then \
        userdel -r "$existing_user" 2>/dev/null || userdel "$existing_user" 2>/dev/null || true; \
      fi; \
      if existing_group="$(getent group 1000 | cut -d: -f1)" && [ -n "$existing_group" ]; then \
        groupmod -n clouddive "$existing_group"; \
      else \
        groupadd -g 1000 clouddive; \
      fi; \
      useradd -m -u 1000 -g 1000 -s /bin/bash clouddive; \
    fi \
    && mkdir -p /home/clouddive/.config \
    && chown -R clouddive:clouddive /home/clouddive

# Prepare SSH daemon directory and global shell profile for user-space PATH & IME env
RUN mkdir -p /var/run/sshd /usr/local/share/applications \
    && if [ ! -e /usr/local/bin/python ]; then ln -sf /usr/bin/python3 /usr/local/bin/python; fi \
    && printf '%s\n' \
      'export PATH="/workspace/.clouddive/local/bin:$PATH"' \
      'export XDG_CONFIG_HOME="/workspace/.clouddive/config"' \
      'export GTK_IM_MODULE="fcitx"' \
      'export QT_IM_MODULE="fcitx"' \
      'export XMODIFIERS="@im=fcitx"' \
      'export SDL_IM_MODULE="fcitx"' \
      > /etc/profile.d/clouddive.sh \
    && chmod 644 /etc/profile.d/clouddive.sh

# Launcher wrapper for Chrome (inherits desktop LANG, validated proxy env, SOCKS5 DNS isolation & stale lock cleanup) & clean desktop entries referenced by tint2 taskbar
RUN printf '%s\n' \
      '#!/usr/bin/env bash' \
      'set -euo pipefail' \
      'CHROME_PROFILE_DIR="${CLOUDDIVE_CHROME_DIR:-/workspace/.clouddive/chrome}"' \
      'if ! pgrep -f "[-]-user-data-dir=${CHROME_PROFILE_DIR}" >/dev/null 2>&1; then' \
      '  rm -f "${CHROME_PROFILE_DIR}/SingletonLock" "${CHROME_PROFILE_DIR}/SingletonSocket" "${CHROME_PROFILE_DIR}/SingletonCookie" 2>/dev/null || true' \
      'fi' \
      'EXTRA_ARGS=(' \
      '  --disable-session-crashed-bubble --noerrdialogs --disable-component-update' \
      '  --disable-background-networking --disable-sync' \
      ')' \
      'HAS_DISABLED_FEATURES=0' \
      'HAS_LANG=0' \
      'HAS_PROXY=0' \
      'HAS_BYPASS=0' \
      'HAS_HOST_RESOLVER=0' \
      'HAS_RENDERER_LIMIT=0' \
      'for arg in "$@"; do' \
      '  case "$arg" in' \
      '    --disable-features=*) HAS_DISABLED_FEATURES=1 ;;' \
      '    --lang=*) HAS_LANG=1 ;;' \
      '    --proxy-server=*) HAS_PROXY=1 ;;' \
      '    --proxy-bypass-list=*) HAS_BYPASS=1 ;;' \
      '    --host-resolver-rules=*) HAS_HOST_RESOLVER=1 ;;' \
      '    --renderer-process-limit=*) HAS_RENDERER_LIMIT=1 ;;' \
      '  esac' \
      'done' \
      'IS_LOW_MEM=0' \
      'case "$(printf "%s" "${DESK_LOW_MEM:-${CLOUDDIVE_LOW_MEM:-0}}" | tr "[:upper:]" "[:lower:]")" in' \
      '  1|true|yes|on) IS_LOW_MEM=1 ;;' \
      'esac' \
      'if [ "$IS_LOW_MEM" -eq 0 ] && [ "$(printf "%s" "${DESK_PROFILE:-${CLOUDDIVE_PROFILE:-}}" | tr "[:upper:]" "[:lower:]")" = "lite" ]; then' \
      '  IS_LOW_MEM=1' \
      'fi' \
      '_rlimit_raw="${DESK_CHROME_RENDERER_LIMIT:-${CLOUDDIVE_CHROME_RENDERER_LIMIT:-}}"' \
      'if [ "$HAS_RENDERER_LIMIT" -eq 0 ]; then' \
      '  if [[ "$_rlimit_raw" =~ ^[0-9]+$ ]] && [ "$_rlimit_raw" -ge 1 ] && [ "$_rlimit_raw" -le 16 ]; then' \
      '    EXTRA_ARGS+=("--renderer-process-limit=${_rlimit_raw}")' \
      '  elif [ "$_rlimit_raw" != "0" ] && [ "$IS_LOW_MEM" -eq 1 ]; then' \
      '    if [ "$(printf "%s" "${DESK_MACHINE_TIER:-${CLOUDDIVE_MACHINE_TIER:-}}" | tr "[:upper:]" "[:lower:]")" = "micro" ]; then' \
      '      EXTRA_ARGS+=("--renderer-process-limit=3")' \
      '    else' \
      '      EXTRA_ARGS+=("--renderer-process-limit=4")' \
      '    fi' \
      '  fi' \
      'fi' \
      'if [ "$IS_LOW_MEM" -eq 0 ]; then' \
      '  EXTRA_ARGS+=(--disable-renderer-backgrounding --disable-background-timer-throttling --disable-backgrounding-occluded-windows)' \
      'fi' \
      'if [ "$HAS_DISABLED_FEATURES" -eq 0 ]; then' \
      '  case "${DESK_CHROME_TRANSLATE:-0}" in' \
      '    1|true) ;;' \
      '    *) EXTRA_ARGS+=("--disable-features=Translate") ;;' \
      '  esac' \
      'fi' \
      'if [ "$HAS_LANG" -eq 0 ] && [ -n "${LANG:-}" ]; then' \
      '  case "$LANG" in' \
      '    C|POSIX|C.UTF-8|C.utf8) ;;' \
      '    *)' \
      '      _lang_base="${LANG%%.*}"' \
      '      _chrome_lang="${_lang_base//_/-}"' \
      '      if [[ "$_chrome_lang" =~ ^[A-Za-z]{2,3}(-[A-Za-z]{2,4})?$ ]]; then' \
      '        EXTRA_ARGS+=("--lang=${_chrome_lang}")' \
      '      fi' \
      '      ;;' \
      '  esac' \
      'fi' \
      '_detected_proxy=""' \
      'if [ "$HAS_PROXY" -eq 0 ]; then' \
      '  _proxy="${ALL_PROXY:-${HTTPS_PROXY:-${HTTP_PROXY:-${all_proxy:-${https_proxy:-${http_proxy:-}}}}}}"' \
      '  case "$_proxy" in' \
      '    http://*|https://*|socks5://*|socks5h://*)' \
      '      case "$_proxy" in' \
      '        *[[:space:]]*|*\"*|*\`*|*\;*|*\\*|*\$*) ;;' \
      '        *)' \
      '          _detected_proxy="$_proxy"' \
      '          EXTRA_ARGS+=("--proxy-server=${_proxy}")' \
      '          if [ "$HAS_BYPASS" -eq 0 ]; then' \
      '            EXTRA_ARGS+=("--proxy-bypass-list=127.0.0.1;localhost;::1")' \
      '          fi' \
      '          ;;' \
      '      esac' \
      '      ;;' \
      '  esac' \
      'fi' \
      'if [ "$HAS_HOST_RESOLVER" -eq 0 ]; then' \
      '  _rules="${DESK_CHROME_HOST_RESOLVER_RULES:-}"' \
      '  if [ -n "$_rules" ]; then' \
      '    case "$_rules" in' \
      '      *\"*|*\`*|*\;*|*\\*|*\$*|*$'\''\n'\''*|*$'\''\r'\''*) ;;' \
      '      *) EXTRA_ARGS+=("--host-resolver-rules=${_rules}") ;;' \
      '    esac' \
      '  elif [[ "$_detected_proxy" == socks5://* || "$_detected_proxy" == socks5h://* ]]; then' \
      '    EXTRA_ARGS+=("--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1, EXCLUDE localhost")' \
      '  fi' \
      'fi' \
      'exec google-chrome-stable --no-sandbox --test-type --disable-blink-features=AutomationControlled --no-first-run --no-default-browser-check --disable-dev-shm-usage --password-store=basic --remote-debugging-port=9222 "--user-data-dir=${CHROME_PROFILE_DIR}" ${EXTRA_ARGS[@]+"${EXTRA_ARGS[@]}"} "$@"' \
      > /usr/local/bin/clouddive-chrome \
    && chmod +x /usr/local/bin/clouddive-chrome \
    && printf '[Desktop Entry]\nType=Application\nName=Google Chrome\nExec=/usr/local/bin/clouddive-chrome %%U\nIcon=google-chrome\nTerminal=false\nCategories=Network;WebBrowser;\nMimeType=application/pdf;image/avif;image/bmp;image/gif;image/jpeg;image/png;image/svg+xml;image/webp;image/x-icon;text/html;text/xml;application/xhtml+xml;video/mp4;video/webm;audio/mpeg;audio/ogg;audio/wav;x-scheme-handler/http;x-scheme-handler/https;\n' > /usr/local/share/applications/clouddive-chrome.desktop \
    && for f in /usr/share/applications/com.google.Chrome.desktop /usr/share/applications/google-chrome.desktop; do \
         if [ -f "$f" ]; then sed -i 's|Exec=/usr/bin/google-chrome-stable|Exec=/usr/local/bin/clouddive-chrome|g' "$f"; fi; \
       done \
    && printf '[Desktop Entry]\nType=Application\nName=Terminal\nExec=xfce4-terminal --working-directory=/workspace\nIcon=utilities-terminal\nTerminal=false\nCategories=System;TerminalEmulator;\n' > /usr/local/share/applications/clouddive-terminal.desktop \
    && printf '[Desktop Entry]\nType=Application\nName=File Manager\nExec=pcmanfm /workspace\nIcon=system-file-manager\nTerminal=false\nCategories=System;FileManager;\n' > /usr/local/share/applications/clouddive-files.desktop \
    && printf '[Desktop Entry]\nType=Application\nName=Text Editor\nExec=mousepad %%F\nIcon=accessories-text-editor\nTerminal=false\nCategories=Utility;TextEditor;\n' > /usr/local/share/applications/clouddive-editor.desktop \
    && (command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database /usr/local/share/applications /usr/share/applications || true)

# Bake CloudDive clean-room runtime and desktop defaults into /opt/clouddive
ARG CLOUDDIVE_VERSION=
ARG CLOUDDIVE_IMAGE_SHA=dev
ARG CLOUDDIVE_BUILT_AT=

WORKDIR /workspace
COPY docker/desktop-defaults/ /opt/clouddive/desktop-defaults/
COPY runtime/ /opt/clouddive/runtime/
COPY docs/brand/clouddive-mark.svg /opt/clouddive/docs/brand/clouddive-mark.svg
RUN mkdir -p /opt/clouddive/runtime/viewer /tmp/clouddive /tmp/clouddive-run /var/lib/clouddive \
             /workspace/downloads /workspace/.clouddive/chrome \
             /workspace/.clouddive/local/bin /workspace/.clouddive/config \
    && chmod 700 /tmp/clouddive-run /var/lib/clouddive \
    && install -d -m 755 /etc/opt/chrome/policies/managed \
    && CLOUDDIVE_SEARCH_ENGINE=google CLOUDDIVE_CHROME_TRANSLATE=0 \
       node /opt/clouddive/runtime/desktop-env.mjs --write-chrome-policy /etc/opt/chrome/policies/managed/clouddive.json \
    && chmod 644 /etc/opt/chrome/policies/managed/clouddive.json \
    && CLOUDDIVE_VERSION="${CLOUDDIVE_VERSION}" \
       CLOUDDIVE_IMAGE_SHA="${CLOUDDIVE_IMAGE_SHA}" \
       CLOUDDIVE_BUILT_AT="${CLOUDDIVE_BUILT_AT}" \
       node /opt/clouddive/runtime/build-info.mjs --write /opt/clouddive/runtime/build-info.json \
    && chmod 644 /opt/clouddive/runtime/build-info.json \
    && cp -f /opt/clouddive/runtime/viewer.html /opt/clouddive/runtime/viewer/index.html \
    && cp -f /opt/clouddive/runtime/viewer-i18n.mjs /opt/clouddive/runtime/viewer/viewer-i18n.mjs \
    && cp -f /opt/clouddive/runtime/viewer-math.mjs /opt/clouddive/runtime/viewer/viewer-math.mjs \
    && cp -f /opt/clouddive/runtime/viewer-overlay.mjs /opt/clouddive/runtime/viewer/viewer-overlay.mjs \
    && cp -f /opt/clouddive/runtime/viewer-drawer.mjs /opt/clouddive/runtime/viewer/viewer-drawer.mjs \
    && cp -f /opt/clouddive/runtime/viewer-chat.mjs /opt/clouddive/runtime/viewer/viewer-chat.mjs \
    && cp -f /opt/clouddive/runtime/viewer-audio.mjs /opt/clouddive/runtime/viewer/viewer-audio.mjs \
    && cp -f /opt/clouddive/runtime/live-audio.mjs /opt/clouddive/runtime/viewer/live-audio.mjs \
    && ln -sfn /usr/share/novnc/core /opt/clouddive/runtime/viewer/core \
    && ln -sfn /usr/share/novnc/vendor /opt/clouddive/runtime/viewer/vendor \
    && chmod +x /opt/clouddive/runtime/boot.sh \
                /opt/clouddive/runtime/docker-entrypoint.sh \
                /opt/clouddive/runtime/docker-viewer.sh \
                /opt/clouddive/runtime/docker-rotate-token.sh \
                /opt/clouddive/runtime/desktop-session.sh \
                /opt/clouddive/runtime/endstage-save.sh \
                /opt/clouddive/runtime/server.mjs \
                /opt/clouddive/runtime/build-info.mjs \
                /opt/clouddive/runtime/control-hub.mjs \
                /opt/clouddive/runtime/x11-input.mjs \
                /opt/clouddive/runtime/shell-runner.mjs \
                /opt/clouddive/runtime/env-policy.mjs \
                /opt/clouddive/runtime/desktop-env.mjs \
                /opt/clouddive/runtime/notify-webhook.mjs \
                /opt/clouddive/runtime/runtime-mode.mjs \
                /opt/clouddive/runtime/resolution.mjs \
                /opt/clouddive/runtime/automation-client.mjs \
                /opt/clouddive/runtime/stream.mjs \
                /opt/clouddive/runtime/audio-stream.mjs \
                /opt/clouddive/runtime/live-providers.mjs \
                /opt/clouddive/runtime/live-engine.mjs \
                /opt/clouddive/runtime/crypto-stream.mjs \
                /opt/clouddive/runtime/state.py \
                /opt/clouddive/runtime/packages.py \
                /opt/clouddive/runtime/automation/daemon.py \
    && ln -sfn /opt/clouddive/runtime/boot.sh /usr/local/bin/clouddive-boot \
    && ln -sfn /opt/clouddive/runtime/docker-entrypoint.sh /usr/local/bin/clouddive-entrypoint \
    && ln -sfn /opt/clouddive/runtime/docker-viewer.sh /usr/local/bin/clouddive-viewer \
    && ln -sfn /opt/clouddive/runtime/docker-rotate-token.sh /usr/local/bin/clouddive-rotate-token

# Build-time verification of all desktop, IME, and clean-room runtime modules
RUN node -v | grep -q '^v22\.' \
    && for loc in en_US zh_CN zh_TW ja_JP ko_KR fr_FR de_DE es_ES; do \
         locale -a | grep -qiE "^${loc}\.utf-?8$" || { echo "Missing system locale: ${loc}.UTF-8" >&2; exit 1; }; \
       done \
    && python3 -c "import playwright, websockify, PIL; print('python deps ok')" \
    && google-chrome-stable --version \
    && test -f /etc/opt/chrome/policies/managed/clouddive.json \
    && jq -e '.DefaultSearchProviderKeyword == "google.com" and .TranslateEnabled == false and .DownloadDirectory == "/workspace/downloads"' /etc/opt/chrome/policies/managed/clouddive.json >/dev/null \
    && ffmpeg -version | head -n 1 \
    && ffmpeg -hide_banner -encoders | grep libx264 >/dev/null \
    && ffmpeg -hide_banner -formats | grep x11grab >/dev/null \
    && ffmpeg -hide_banner -formats | grep pulse >/dev/null \
    && test -f /opt/clouddive/runtime/viewer/index.html \
    && test -f /opt/clouddive/runtime/viewer/viewer-i18n.mjs \
    && test -f /opt/clouddive/runtime/viewer/viewer-math.mjs \
    && test -f /opt/clouddive/runtime/viewer/viewer-overlay.mjs \
    && test -f /opt/clouddive/runtime/viewer/viewer-drawer.mjs \
    && test -f /opt/clouddive/runtime/viewer/viewer-chat.mjs \
    && test -f /opt/clouddive/runtime/viewer/viewer-audio.mjs \
    && test -f /opt/clouddive/runtime/viewer/live-audio.mjs \
    && test ! -e /opt/clouddive/runtime/computer.py \
    && test ! -e /opt/clouddive/runtime/remote.py \
    && test ! -e /opt/clouddive/runtime/runtime.py \
    && test -f /opt/clouddive/runtime/build-info.json \
    && id -u clouddive | grep -qx 1000 \
    && command -v setpriv runuser \
    && runuser -u clouddive -- test -r /opt/clouddive/runtime/build-info.json \
    && node --check /opt/clouddive/runtime/server.mjs \
    && node --check /opt/clouddive/runtime/build-info.mjs \
    && node --check /opt/clouddive/runtime/control-hub.mjs \
    && node --check /opt/clouddive/runtime/x11-input.mjs \
    && node --check /opt/clouddive/runtime/shell-runner.mjs \
    && node --check /opt/clouddive/runtime/env-policy.mjs \
    && node --check /opt/clouddive/runtime/desktop-env.mjs \
    && node --check /opt/clouddive/runtime/notify-webhook.mjs \
    && node --check /opt/clouddive/runtime/runtime-mode.mjs \
    && node --check /opt/clouddive/runtime/viewer-tools.mjs \
    && node --check /opt/clouddive/runtime/viewer-browser.mjs \
    && node --check /opt/clouddive/runtime/viewer-i18n.mjs \
    && node --check /opt/clouddive/runtime/viewer-math.mjs \
    && node --check /opt/clouddive/runtime/viewer-overlay.mjs \
    && node --check /opt/clouddive/runtime/viewer-drawer.mjs \
    && node --check /opt/clouddive/runtime/viewer-chat.mjs \
    && node --check /opt/clouddive/runtime/viewer-audio.mjs \
    && node --check /opt/clouddive/runtime/resolution.mjs \
    && test -x /usr/local/bin/clouddive-boot \
    && test -x /usr/local/bin/clouddive-entrypoint \
    && test -x /usr/local/bin/clouddive-viewer \
    && test -x /usr/local/bin/clouddive-rotate-token \
    && test -d /var/lib/clouddive \
    && test "$(stat -c %a /var/lib/clouddive)" = "700" \
    && runuser -u clouddive -- test ! -r /var/lib/clouddive \
    && bash -n /usr/local/bin/clouddive-chrome \
    && node --check /opt/clouddive/runtime/stream.mjs \
    && node --check /opt/clouddive/runtime/audio-stream.mjs \
    && node --check /opt/clouddive/runtime/automation-client.mjs \
    && node --check /opt/clouddive/runtime/live-providers.mjs \
    && node --check /opt/clouddive/runtime/live-debug.mjs \
    && node --check /opt/clouddive/runtime/live-tasks.mjs \
    && node --check /opt/clouddive/runtime/live-audio.mjs \
    && node --check /opt/clouddive/runtime/live-engine.mjs \
    && node --check /opt/clouddive/runtime/chat-secrets.mjs \
    && node --check /opt/clouddive/runtime/chat-agent.mjs \
    && node --check /opt/clouddive/runtime/web-search.mjs \
    && python3 -B -m py_compile \
         /opt/clouddive/runtime/state.py \
         /opt/clouddive/runtime/packages.py \
         /opt/clouddive/runtime/automation/__init__.py \
         /opt/clouddive/runtime/automation/browser_engine.py \
         /opt/clouddive/runtime/automation/desktop_engine.py \
         /opt/clouddive/runtime/automation/daemon.py \
    && bash -n /opt/clouddive/runtime/boot.sh \
    && bash -n /opt/clouddive/runtime/docker-entrypoint.sh \
    && bash -n /opt/clouddive/runtime/docker-viewer.sh \
    && bash -n /opt/clouddive/runtime/docker-rotate-token.sh \
    && bash -n /opt/clouddive/runtime/desktop-session.sh \
    && bash -n /opt/clouddive/runtime/endstage-save.sh \
    && test -f /opt/clouddive/runtime/viewer/core/rfb.js \
    && test -d /opt/clouddive/runtime/viewer/vendor \
    && test -f /opt/clouddive/desktop-defaults/tint2/tint2rc \
    && test -f /opt/clouddive/desktop-defaults/openbox/rc.xml \
    && test -f /opt/clouddive/desktop-defaults/openbox/menu.xml \
    && command -v Xtigervnc Xvfb xrandr openbox tint2 xfce4-terminal pcmanfm mousepad fcitx5 xdotool wmctrl xclip pulseaudio pactl zstd import sshd ffmpeg \
    && ffmpeg -hide_banner -h demuxer=pulse | grep -q fragment_size \
    && bash -euo pipefail -c ' \
      mkdir -p /tmp/.X11-unix && chmod 1777 /tmp/.X11-unix; \
      rm -f /tmp/.X97-lock /tmp/.X11-unix/X97 /tmp/xtigervnc-smoke.log; \
      Xtigervnc :97 -rfbport 5997 -localhost yes -SecurityTypes None -AlwaysShared -geometry 1920x1080 -depth 24 </dev/null >/tmp/xtigervnc-smoke.log 2>&1 & \
      vpid=$!; \
      cleanup_xvnc() { \
        kill "$vpid" 2>/dev/null || true; \
        for _ in $(seq 1 15); do kill -0 "$vpid" 2>/dev/null || break; sleep 0.1; done; \
        kill -9 "$vpid" 2>/dev/null || true; \
        wait "$vpid" 2>/dev/null || true; \
        rm -f /tmp/.X97-lock /tmp/.X11-unix/X97 /tmp/xtigervnc-smoke.log; \
      }; \
      trap cleanup_xvnc EXIT; \
      ok=0; \
      for _ in $(seq 1 25); do \
        if ! kill -0 "$vpid" 2>/dev/null; then break; fi; \
        if [ -S /tmp/.X11-unix/X97 ] && xdpyinfo -display :97 >/dev/null 2>&1 && xrandr -display :97 --query >/dev/null 2>&1; then \
          ok=1; break; \
        fi; \
        sleep 0.2; \
      done; \
      if [ "$ok" != "1" ]; then \
        echo "Xtigervnc :97 smoke check failed:" >&2; \
        cat /tmp/xtigervnc-smoke.log >&2 || true; \
        exit 1; \
      fi; \
    '

EXPOSE 18866

HEALTHCHECK --interval=10s --timeout=5s --start-period=25s --retries=18 \
  CMD curl --noproxy '*' -fsS "http://127.0.0.1:${CLOUDDIVE_PORT:-18866}/health" | grep -q '"ready":true'

CMD ["/usr/local/bin/clouddive-entrypoint"]
