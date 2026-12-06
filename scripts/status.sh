#!/usr/bin/env bash
# Show platform liveness using the same environment file as start.sh.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# shellcheck source=scripts/lib.sh
. "$ROOT/scripts/lib.sh"

load_platform_env
resolve_node

exec "$NODE_BIN" "$ROOT/src/index.js" status
