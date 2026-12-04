#!/usr/bin/env bash
# Start the platform (supervisor + proxyd + controld) in the background.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# Logs can contain the one-time setup token and user names.
umask 077

mkdir -p data run
chmod 700 data run

if [ -f run/supervisor.pid ] && kill -0 "$(cat run/supervisor.pid)" 2>/dev/null; then
  echo "already running (supervisor pid $(cat run/supervisor.pid))"
  exit 0
fi

nohup node scripts/supervisor.js >> data/supervisor.log 2>&1 &
echo "$!" > run/supervisor.pid
echo "started supervisor pid $(cat run/supervisor.pid)"
echo "control plane: http://127.0.0.1:${CONTROL_PORT:-8081}/  |  proxy: 127.0.0.1:${PROXY_HTTP_PORT:-8080}"
