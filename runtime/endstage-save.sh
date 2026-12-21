#!/usr/bin/env bash
set -euo pipefail

RUNTIME_DIR="${CLOUDDIVE_RUNTIME_DIR:-/opt/clouddive/runtime}"
STATE_DIR="${CLOUDDIVE_STATE_DIR:-/tmp/clouddive}"

case "$(printf '%s' "${CLOUDDIVE_EPHEMERAL:-}" | tr '[:upper:]' '[:lower:]')" in
  1|true|yes|on)
    echo '[clouddive] endstage: ephemeral mode (CLOUDDIVE_EPHEMERAL=1), skipping archive upload: {"ok":true,"skipped":true,"reason":"ephemeral"}'
    exit 0
    ;;
esac

if [ ! -f "$RUNTIME_DIR/state.py" ]; then
  echo "[clouddive] endstage: runtime not initialized, skipping."
  exit 0
fi

if [ -f "$STATE_DIR/restore-failed" ]; then
  echo "[clouddive] endstage: restore-failed marker present, refusing to overwrite remote archive."
  exit 0
fi

if [ -f "$STATE_DIR/saved-clean" ]; then
  echo "[clouddive] endstage: state already cleanly saved, skipping fallback save."
  exit 0
fi

echo "[clouddive] endstage: dirty state detected, running fallback encrypted save..."
OUT=$(python3 "$RUNTIME_DIR/state.py" save --reason endstage) || {
  echo "[clouddive] endstage: fallback save failed: $OUT" >&2
  exit 0
}
echo "[clouddive] endstage: fallback save finished: $OUT"
