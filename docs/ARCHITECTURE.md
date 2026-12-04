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
config snapshot and the current auth snapshot in memory, serves traffic, and
publishes live state over IPC.

This split exists because `node:sqlite` is synchronous: a database query inside
the proxy process would block every tunnel. It also means the dashboard can be
restarted or upgraded without dropping proxy connections.

Failure behavior:

| Failure | Effect |
|---|---|
| `controld` dies | Proxy keeps serving with the last auth snapshot; dashboard unavailable; snapshots dropped |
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
  - `auth-state` with `{revision, required, users:[{id, username, tokenHash}]}`.
    Sent immediately after `hello` and re-broadcast after every user change;
  - `command` with `{id, cmd, ...}`. Supports `ping`; `reload` is acknowledged
    as not implemented yet.
- `proxyd` → `controld`: `auth-state-ack` with the applied revision.
- Auth snapshots are revisioned. The proxy ignores older revisions, so
  out-of-order delivery cannot resurrect a revoked user.
- Snapshots are not queued while disconnected: stale metrics are worse than a
  gap, and memory stays bounded.

## Identity and access

Two independent credential systems:

**Proxy users.** `controld` generates a 32-byte `ppp_…` token, returns it once,
and stores only its SHA-256 hash. The auth snapshot contains hashes, never
plaintext. `proxyd` verifies `Proxy-Authorization: Basic base64(username:token)`
with a hash comparison and `timingSafeEqual`; unknown usernames still perform a
dummy comparison. No database access and no scrypt in the proxy hot path.

**Administrators.** Passwords are scrypt hashes (`N=32768, r=8, p=1`, parameters
embedded in the hash for future rehashing). Login creates a row in `sessions`
with a hashed random token; the browser gets an HttpOnly, `SameSite=Strict`
cookie (`ppp_sid`). CSRF tokens are derived with HMAC-SHA256 from the session
token and a per-install secret, so they can be recomputed without storing
plaintext. Mutations require `X-CSRF-Token`. Login attempts are throttled in
memory per IP and per username.

**First run.** With no admin account, `controld` creates a 30-minute setup token,
stores its hash, and prints the plaintext to the local console. `/setup` consumes
it to create the first administrator. There are no default credentials.

The dashboard remains loopback-only until the TLS/remote-access phase.

## Configuration

Precedence: built-in defaults → `config/default.json` → environment variables.
Relative paths resolve against the project root. Validation is strict (unknown
keys fail) and returns a deep-frozen object.

Safety guards run at startup:

1. Non-loopback proxy bind requires `security.allowLan=true`.
2. LAN bind requires `PROXY_AUTH` unless `security.allowOpenProxy=true`. This is
   a legacy gate; the platform proxy ignores `PROXY_AUTH` and always requires
   per-user tokens.
3. The control plane must stay on loopback; remote dashboard access and TLS are
   Phase 8.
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

Phase 2 adds `users` (proxy users + token hashes), `admin_users` (scrypt
passwords) and `sessions` (hashed session tokens, expiry, idle tracking). The
setup-token hash, CSRF secret and auth revision live in `app_meta`.

## Module responsibilities

| Path | Responsibility |
|---|---|
| `src/index.js` | Process dispatcher and lifecycle/signal handling |
| `src/proxy/http-legacy.js` | HTTP forwarding, CONNECT tunnels, auth interface, timeouts |
| `src/proxy/parse.js` | Strict `host:port` parsing (crash-vector regression) |
| `src/proxy/registry.js` | Live connection registry and byte deltas |
| `src/auth/proxy-auth.js` | In-memory proxy token verifier fed by IPC |
| `src/auth/passwords.js` | scrypt hash/verify/rehash policy |
| `src/auth/sessions.js` | Admin session create/find/touch/revoke |
| `src/auth/csrf.js` | Per-install CSRF secret and per-session tokens |
| `src/auth/setup.js` | One-time first-run setup token |
| `src/auth/throttle.js` | In-memory login throttling |
| `src/control/ipc.js` | Unix-socket server/client, token auth, snapshots, auth-state, commands |
| `src/control/server.js` | Express API, helmet, cookie-gated pages, static dashboard |
| `src/control/middleware.js` | Session, CSRF, Origin checks, async wrapper |
| `src/control/routes/` | Setup/login/session and user management endpoints |
| `src/db/connection.js` | Open/pragmas/migrations/transactions |
| `src/db/repositories/` | Users, admins, sessions, audit, meta |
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

## Phase 2 exit criteria

- First-run setup token creates the first admin; no default credentials: ✅
- Admin login/logout, session cookie, CSRF enforcement and throttling: ✅
- Proxy users have independent tokens; `407` without valid credentials: ✅
- Token rotation/disable/delete reaches `proxyd` via auth-state IPC: ✅
- Legacy `PROXY_AUTH` still works only through `server.js`: ✅
- Dashboard manages users and shows status/audit: ✅
- Test suite green: ✅ 47/47
