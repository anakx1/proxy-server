#!/usr/bin/env bash
# Start the platform (supervisor + proxyd + controld) in the background.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# shellcheck source=scripts/lib.sh
. "$ROOT/scripts/lib.sh"

# Logs can contain the one-time setup token and user names.
umask 077
ensure_runtime_dirs
if ! load_platform_env; then
  echo "could not load the platform environment; not starting" >&2
  exit 1
fi
resolve_node

# Serialize start/stop when flock is available. The supervisor must not inherit
# the lock descriptor or it would hold the lock for its entire lifetime.
if command -v flock >/dev/null 2>&1; then
  exec 9>"$ROOT/run/lifecycle.lock"
  if ! flock -n 9; then
    echo "another start/stop operation is in progress" >&2
    exit 1
  fi
fi

if [ -f "$ROOT/run/supervisor.pid" ]; then
  PID="$(cat "$ROOT/run/supervisor.pid" 2>/dev/null || true)"
  if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
    echo "already running (supervisor pid $PID)"
    exit 0
  fi
  rm -f "$ROOT/run/supervisor.pid"
fi

cleanup_orphaned_children

# Validate the effective configuration before detaching, so a bad boot-time
# environment fails visibly in data/boot.log instead of crash-looping.
if ! CONFIG_INFO="$("$NODE_BIN" -e '
  const { loadConfig } = require("./src/config/loader");
  const { loadTlsOptions } = require("./src/control/tls");
  const config = loadConfig({ ensureDirs: false, platform: true });
  if (config.control.tls.enabled) loadTlsOptions(config.control.tls);
  process.stdout.write([
    config.control.tls.enabled ? "https" : "http",
    config.control.bindHost,
    config.control.port,
    config.proxy.http.enabled ? config.proxy.http.bindHost : "-",
    config.proxy.http.enabled ? config.proxy.http.port : "-",
    config.proxy.socks5.enabled ? config.proxy.socks5.bindHost : "-",
    config.proxy.socks5.enabled ? config.proxy.socks5.port : "-",
  ].join(" "));
')"; then
  echo "configuration validation failed; not starting" >&2
  exit 1
fi
read -r SCHEME CONTROL_HOST CONTROL_PORT PROXY_HOST PROXY_PORT SOCKS5_HOST SOCKS5_PORT <<<"$CONFIG_INFO"

display_host() {
  case "$1" in
    0.0.0.0) printf '127.0.0.1' ;;
    ::) printf '[::1]' ;;
    *:*) printf '[%s]' "$1" ;;
    *) printf '%s' "$1" ;;
  esac
}

LOG="$ROOT/data/supervisor.log"
rotate_log_file "$LOG"

nohup "$NODE_BIN" "$ROOT/scripts/supervisor.js" >>"$LOG" 2>&1 9>&- &
PID=$!
echo "$PID" >"$ROOT/run/supervisor.pid"

# Catch immediate failures such as a missing module or invalid certificate.
sleep 0.25
if ! kill -0 "$PID" 2>/dev/null; then
  echo "supervisor exited during startup; see $LOG" >&2
  if [ -f "$LOG" ]; then
    tail -n 20 "$LOG" >&2 || true
  fi
  exit 1
fi

echo "started supervisor pid $PID"
echo "control plane: ${SCHEME}://$(display_host "$CONTROL_HOST"):${CONTROL_PORT}/"
if [ "$PROXY_HOST" != "-" ]; then
  echo "http proxy:    http://$(display_host "$PROXY_HOST"):${PROXY_PORT}/"
fi
if [ "$SOCKS5_HOST" != "-" ]; then
  echo "socks5 proxy:  socks5://$(display_host "$SOCKS5_HOST"):${SOCKS5_PORT}/"
fi
