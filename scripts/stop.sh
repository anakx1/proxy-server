#!/usr/bin/env bash
# Stop the supervisor and any children started by start.sh.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [ -f run/supervisor.pid ]; then
  PID="$(cat run/supervisor.pid)"
  if kill -0 "$PID" 2>/dev/null; then
    kill -TERM "$PID"
    for _ in $(seq 1 20); do
      kill -0 "$PID" 2>/dev/null || break
      sleep 0.5
    done
    if kill -0 "$PID" 2>/dev/null; then
      echo "supervisor did not stop; sending SIGKILL"
      kill -KILL "$PID" 2>/dev/null || true
    fi
  fi
fi

# Best-effort cleanup of orphaned children and stale runtime files.
pkill -TERM -f "src/index.js proxyd" 2>/dev/null || true
pkill -TERM -f "src/index.js controld" 2>/dev/null || true
rm -f run/supervisor.pid run/proxyd.pid run/controld.pid run/control.sock

echo "stopped"
