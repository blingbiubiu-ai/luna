#!/usr/bin/env bash
set -euo pipefail

LUNA_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
MODE="${1:-server-only}"

case "$MODE" in
  server-only) ;;
  both|web-only)
    echo "Web mode is not available until the dashboard migration task."
    echo "Usage: up.sh [server-only]"
    exit 1
    ;;
  *)
    echo "Invalid mode: $MODE"
    echo "Usage: up.sh [server-only]"
    exit 1
    ;;
esac

echo "Starting Luna Service through the canonical service CLI daemon..."
cd "$LUNA_ROOT"

GATEWAY_ADMIN_PORT="${LUNA_MODEL_GATEWAY_ADMIN_PORT:-8096}"
if ! lsof -nP -iTCP:"$GATEWAY_ADMIN_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  GATEWAY_LOG_DIR="${LUNA_MODEL_GATEWAY_HOME:-${LUNA_HOME:-$HOME/.luna}/model-gateway}"
  mkdir -p "$GATEWAY_LOG_DIR"
  echo "Starting Luna model gateway on admin port $GATEWAY_ADMIN_PORT..."
  if [[ -f "$LUNA_ROOT/dist/luna-model-gateway.js" ]]; then
    nohup bun "$LUNA_ROOT/dist/luna-model-gateway.js" start >> "$GATEWAY_LOG_DIR/gateway.log" 2>&1 </dev/null &
  else
    nohup bun "$LUNA_ROOT/apps/model-gateway/src/main.ts" start >> "$GATEWAY_LOG_DIR/gateway.log" 2>&1 </dev/null &
  fi
fi

bun "$LUNA_ROOT/src/cli/server-main.ts" start
