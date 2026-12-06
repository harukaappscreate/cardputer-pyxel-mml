#!/usr/bin/env zsh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PORT="${PORT:-8773}"
URL="http://127.0.0.1:${PORT}"

echo "Cardputer-Adv Pyxel MML / S3M Studio を起動します: ${URL}"
(sleep 0.7 && open "${URL}" >/dev/null 2>&1 || true) &
exec node "${SCRIPT_DIR}/server.mjs" --port "${PORT}"
