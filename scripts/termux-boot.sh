#!/usr/bin/env bash
# Entrypoint installed into ~/.termux/boot/ by scripts/termux-install.js.
# Termux:Boot starts this after Android boot; start.sh detaches the supervisor.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# Termux:Boot may run with a minimal environment. Export the Termux prefix so
# node, flock and termux-wake-lock are discoverable.
PREFIX="${PREFIX:-/data/data/com.termux/files/usr}"
export PREFIX
export PATH="$PREFIX/bin:${PATH:-/usr/bin:/bin}"

# shellcheck source=scripts/lib.sh
. "$ROOT/scripts/lib.sh"

umask 077
ensure_runtime_dirs

BOOT_LOG="$ROOT/data/boot.log"
rotate_log_file "$BOOT_LOG"
exec >>"$BOOT_LOG" 2>&1

echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] Termux:Boot hook invoked"

if ! load_platform_env; then
  echo "boot start failed: could not load the platform environment" >&2
  exit 1
fi
if ! resolve_node; then
  echo "boot start failed: Node.js is not available" >&2
  exit 1
fi

# Close the gap between the Termux:Boot runner exiting and the supervisor
# acquiring its own wake lock. The supervisor repeats this idempotent command.
BOOT_WAKE_LOCK=0
if acquire_termux_wake_lock; then
  BOOT_WAKE_LOCK=1
  echo "Termux wake lock acquired by the boot hook"
fi

# start.sh validates the configuration, rotates data/supervisor.log and starts
# the supervisor with nohup. Boot must not block the Termux:Boot runner.
if ! "$ROOT/scripts/start.sh"; then
  if [ "$BOOT_WAKE_LOCK" = "1" ]; then
    release_termux_wake_lock
  fi
  echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] boot start failed" >&2
  exit 1
fi
