# Architecture

## Process model

```
Termux (no root)
└─ supervisor.js
   ├─ controld ── Express (127.0.0.1:8081) ── SQLite (data/proxy.db)
   └─ proxyd   ── HTTP/CONNECT (127.0.0.1:8080)
        ▲
        └── unix socket run/control.sock (0600, token auth)
```

`controld` is the **only** process that opens the database. `proxyd` keeps a
config snapshot in memory, serves traffic, and publishes live state over IPC.

This split exists because `node:sqlite` is synchronous: a database query inside
the proxy process would block every tunnel. It also means the dashboard can be
restarted or upgraded without dropping proxy connections.

Failure behavior:

| Failure | Effect |
|---|---|
| `controld` dies | Proxy keeps serving; dashboard unavailable; snapshots dropped |
| `proxyd` dies | Dashboard shows disconnected; supervisor restarts it |
| Supervisor dies | Both children receive nothing; `stop.sh` cleans up; restart with `start.sh` |
| Database locked | `busy_timeout=5s`; writes are short and batched |

## IPC protocol

Newline-delimited JSON over `run/control.sock`.

- The socket is created with mode `0600`.
- A shared token (`run/control.token`, mode `0600`, 32 random bytes) must be sent
  as the first message: `{"type":"auth","token":"…"}`. Wrong tokens are dropped.
- `proxyd` → `controld`:
  - `hello` (pid, start time) once after authentication;
  - `snapshot` every second: registry counts, connection entries, health;
  - `result` responses to commands.
- `controld` → `proxyd`:
  - `welcome`;
  - `command` with `{id, cmd, ...}`. Phase 1 supports `ping`; `reload` is
    acknowledged as not implemented yet.
- Snapshots are not queued while disconnected: stale metrics are worse than a
  gap, and memory stays bounded.

## Configuration

Precedence: built-in defaults → `config/default.json` → environment variables.
Relative paths resolve against the project root. Validation is strict (unknown
keys fail) and returns a deep-frozen object.

Safety guards run at startup:

1. Non-loopback proxy bind requires `security.allowLan=true`.
2. LAN bind requires `PROXY_AUTH` unless `security.allowOpenProxy=true`.
3. Control plane must stay on loopback until admin auth exists (Phase 2).
4. SOCKS5 must stay on loopback until its auth exists (Phase 4).

## Database

- Engine: built-in `node:sqlite` (`DatabaseSync`), chosen because
  `better-sqlite3` publishes no Android prebuild and `sql.js` is memory-only.
- Pragmas: WAL, `synchronous=NORMAL`, `foreign_keys=ON`, `busy_timeout=5000`,
  `temp_store=MEMORY`, 8 MB cache.
- Migrations: filename-ordered `.sql` files tracked in `schema_migrations` with
  SHA-256 checksums. Editing an applied migration is an error; add a new file.
- Backups use SQLite's online backup API (`node:sqlite.backup`), safe under WAL.

Phase 1 tables: `schema_migrations`, `app_meta`, `config`, `audit_log`.
Feature tables arrive with their phases.

## Module responsibilities

| Path | Responsibility |
|---|---|
| `src/index.js` | Process dispatcher and lifecycle/signal handling |
| `src/proxy/http-legacy.js` | HTTP forwarding, CONNECT tunnels, auth, timeouts |
| `src/proxy/parse.js` | Strict `host:port` parsing (crash-vector regression) |
| `src/proxy/registry.js` | Live connection registry and byte deltas |
| `src/control/ipc.js` | Unix-socket server/client, token auth, snapshots, commands |
| `src/control/server.js` | Express API, helmet, static dashboard |
| `src/db/connection.js` | Open/pragmas/migrations/transactions |
| `src/db/backup.js` | Online backup + checksum |
| `src/config/loader.js` | File + env merging, path resolution |
| `src/shared/config-schema.js` | Defaults, validation, startup guards |
| `src/logging/logger.js` | pino JSON logger with credential redaction |

## Phase 1 exit criteria

- Both processes boot under the supervisor: ✅
- Migrations are idempotent and checksum-verified: ✅
- Legacy `node server.js` behavior preserved: ✅ (HTTP 200, CONNECT 200)
- Test suite green: ✅ 28/28
- Dashboard and API reachable on loopback: ✅
- Clean shutdown with no orphaned processes: ✅
