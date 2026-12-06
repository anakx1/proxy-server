#!/usr/bin/env bash
# Shared helpers for the platform lifecycle scripts. Source this file; it has no
# side effects until one of its functions is called.

# Resolve a configurable environment file relative to the repository root.
platform_env_file() {
  local file="${PLATFORM_ENV_FILE:-$ROOT/data/platform.env}"
  case "$file" in
    /*) printf '%s\n' "$file" ;;
    *) printf '%s\n' "$ROOT/$file" ;;
  esac
}

# Source data/platform.env (or PLATFORM_ENV_FILE) with exported variables.
# The file uses shell syntax and is expected to be private (mode 0600).
load_platform_env() {
  local file
  file="$(platform_env_file)"
  if [ ! -e "$file" ]; then
    return 0
  fi
  if [ ! -f "$file" ]; then
    echo "platform environment file is not a regular file: $file" >&2
    return 1
  fi
  set -a
  # shellcheck disable=SC1090
  . "$file" || {
    set +a
    return 1
  }
  set +a
}

ensure_runtime_dirs() {
  mkdir -p "$ROOT/data" "$ROOT/run"
  chmod 700 "$ROOT/data" "$ROOT/run"
}

# Rotate one log file at startup. Rotation is copy-free and keeps exactly one
# previous file. The supervisor keeps its stdout descriptor, so this runs before
# the supervisor is started.
rotate_log_file() {
  local file="$1"
  local max="${2:-${PLATFORM_LOG_MAX_BYTES:-5242880}}"
  case "$max" in
    ''|*[!0-9]*) max=5242880 ;;
  esac
  if [ ! -f "$file" ]; then
    return 0
  fi
  local size
  size="$(wc -c < "$file" 2>/dev/null || printf '0')"
  if [ "$size" -lt "$max" ]; then
    return 0
  fi
  mv -f "$file" "$file.1"
}

resolve_node() {
  NODE_BIN="${NODE_BIN:-node}"
  if ! command -v "$NODE_BIN" >/dev/null 2>&1; then
    echo "node was not found; install Node.js >= 24 or set NODE_BIN" >&2
    return 1
  fi
  export NODE_BIN
}

# If a supervisor was SIGKILLed, its pid files remain and its children can keep
# the proxy/control ports. Stop only the PIDs recorded by that supervisor before
# starting a fresh one.
cleanup_orphaned_children() {
  local orphan_pids=""
  local role pid_file pid
  for role in proxyd controld; do
    pid_file="$ROOT/run/$role.pid"
    if [ -f "$pid_file" ]; then
      pid="$(cat "$pid_file" 2>/dev/null || true)"
      if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
        echo "stopping orphaned $role (pid $pid)"
        orphan_pids="$orphan_pids $pid"
      fi
      rm -f "$pid_file"
    fi
  done

  if [ -z "$orphan_pids" ]; then
    return 0
  fi

  # shellcheck disable=SC2086
  kill -TERM $orphan_pids 2>/dev/null || true
  local attempt alive candidate
  for attempt in {1..10}; do
    alive=0
    for candidate in $orphan_pids; do
      if kill -0 "$candidate" 2>/dev/null; then
        alive=1
        break
      fi
    done
    [ "$alive" -eq 0 ] && return 0
    sleep 0.2
  done

  # shellcheck disable=SC2086
  kill -KILL $orphan_pids 2>/dev/null || true
  return 0
}

# Boot acquires a lock before handing off to the supervisor, then the
# supervisor repeats the idempotent command. This closes the small gap between
# Termux:Boot exiting and Node starting.
acquire_termux_wake_lock() {
  case "${TERMUX_WAKE_LOCK:-true}" in
    0|[Ff][Aa][Ll][Ss][Ee]|[Nn][Oo]|[Oo][Ff][Ff]) return 1 ;;
  esac
  if command -v termux-wake-lock >/dev/null 2>&1; then
    termux-wake-lock >/dev/null 2>&1 || return 1
    return 0
  fi
  return 1
}

# Best-effort cleanup for a supervisor that was SIGKILLed before it could release
# the wake lock. A normal supervisor shutdown releases it itself.
release_termux_wake_lock() {
  case "${TERMUX_WAKE_LOCK:-true}" in
    0|[Ff][Aa][Ll][Ss][Ee]|[Nn][Oo]|[Oo][Ff][Ff]) return 0 ;;
  esac
  if command -v termux-wake-unlock >/dev/null 2>&1; then
    termux-wake-unlock >/dev/null 2>&1 || true
  fi
}
