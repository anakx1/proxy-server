#!/usr/bin/env bash
# Stop the supervisor and any children started by start.sh.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# shellcheck source=scripts/lib.sh
. "$ROOT/scripts/lib.sh"

ensure_runtime_dirs
if ! load_platform_env; then
  echo "warning: could not load the platform environment; continuing with inherited values" >&2
fi

if command -v flock >/dev/null 2>&1; then
  exec 9>"$ROOT/run/lifecycle.lock"
  if ! flock -w 5 9; then
    echo "another start/stop operation is still in progress" >&2
    exit 1
  fi
fi

PLATFORM_FOUND=0
if [ -f "$ROOT/run/supervisor.pid" ] || [ -f "$ROOT/run/proxyd.pid" ] ||
  [ -f "$ROOT/run/controld.pid" ] || [ -f "$ROOT/run/control.sock" ]; then
  PLATFORM_FOUND=1
fi

if [ -f "$ROOT/run/supervisor.pid" ]; then
  PID="$(cat "$ROOT/run/supervisor.pid" 2>/dev/null || true)"
  if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
    kill -TERM "$PID"
    for _ in {1..20}; do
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
if [ "$PLATFORM_FOUND" = "1" ] && command -v pkill >/dev/null 2>&1; then
  pkill -TERM -f "src/index.js proxyd" 2>/dev/null || true
  pkill -TERM -f "src/index.js controld" 2>/dev/null || true
fi
rm -f "$ROOT/run/supervisor.pid" "$ROOT/run/proxyd.pid" "$ROOT/run/controld.pid" "$ROOT/run/control.sock"

# The supervisor releases the lock during a normal shutdown. This covers a
# supervisor that had to be SIGKILLed or was already gone. Do not touch the
# wake lock when there was no platform state to stop.
if [ "$PLATFORM_FOUND" = "1" ]; then
  release_termux_wake_lock
fi

echo "stopped"
