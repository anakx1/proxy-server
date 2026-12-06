# Architecture

## Process model

```
Termux (no root)
└─ supervisor.js
   ├─ controld ── Express HTTP/HTTPS (default 127.0.0.1:8081) ── SQLite (data/proxy.db)
   └─ proxyd   ── HTTP/CONNECT (127.0.0.1:8080) + SOCKS5 (optional :1080)
        ▲
        └── unix socket run/control.sock (0600, token auth)
```

`controld` is the **only** process that opens the database. `proxyd` keeps a
config snapshot, the current auth snapshot, destination policy state, live
limiter/bans and traffic counters in memory, serves traffic, and publishes live
state over IPC.

This split exists because `node:sqlite` is synchronous: a database query inside
the proxy process would block every tunnel. It also means the dashboard can be
restarted or upgraded without dropping proxy connections.

On Termux, the supervisor is started by `scripts/start.sh` (manual) or by the
Termux:Boot hook installed as `~/.termux/boot/proxy-server`
(`npm run termux:install`). The supervisor acquires the Android wake lock while
it runs and releases it during a normal shutdown.

Failure behavior:

| Failure | Effect |
|---|---|
| `controld` dies | Proxy keeps serving with the last auth snapshot; dashboard unavailable; snapshots dropped |
| `proxyd` dies | Dashboard shows disconnected; supervisor restarts it |
| Supervisor dies | Children are orphaned but may keep serving; `stop.sh` cleans them up and releases a stale wake lock; `start.sh` also stops PIDs recorded by the dead supervisor |
| Android kills Termux | No process remains awake; the next reboot runs the Termux:Boot hook |
| Database locked | `busy_timeout=5s`; writes are short and batched |

## Termux deployment

The deployment path is intentionally shell-and-Node only: no root, Docker,
runit or native build step is required.

```
Termux:Boot
└─ ~/.termux/boot/proxy-server        generated wrapper, mode 0700
   └─ scripts/termux-boot.sh          boot environment + data/boot.log
      └─ scripts/start.sh             validation, lock, log rotation, nohup
         └─ scripts/supervisor.js     wake lock + child restart policy
            ├─ controld
            └─ proxyd
```

- `npm run termux:install` renders the boot wrapper with the repository's
  absolute path and creates `data/platform.env` from
  `config/platform.env.example` if missing. The wrapper is marked as managed so
  a later installer run updates it, while an unmanaged file requires `--force`.
- The boot hook exports the Termux prefix to `PATH`, loads the environment file,
  and starts the platform without blocking the Termux:Boot runner. Boot failures
  are recorded in `data/boot.log`.
- `scripts/start.sh`, `scripts/stop.sh` and `scripts/status.sh` all load the same
  environment file (default `data/platform.env`, override with
  `PLATFORM_ENV_FILE`). `npm run status` uses this wrapper so it probes the
  configured port and TLS scheme.
- `flock` serializes concurrent start/stop invocations when available. The
  supervisor deliberately does not inherit the lock descriptor.
- Startup stops any children recorded by a dead supervisor, validates the
  effective configuration and TLS material, then detaches. Logs rotate to one
  previous file when they exceed `PLATFORM_LOG_MAX_BYTES` (default 5 MiB).
- `src/platform/termux.js` detects Termux and manages `termux-wake-lock` /
  `termux-wake-unlock`. `TERMUX_WAKE_LOCK=false` disables it. The boot hook
  acquires the lock before handing off, the supervisor repeats the idempotent
  command, and the supervisor releases it on normal shutdown. `stop.sh` unlocks
  after a forced stop.
- A supervisor killed by Android cannot restart itself. Termux:Boot starts it
  again after a reboot; otherwise run `scripts/start.sh`.

## IPC protocol

Newline-delimited JSON over `run/control.sock`.

- The socket is created with mode `0600`.
- A shared token (`run/control.token`, mode `0600`, 32 random bytes) must be sent
  as the first message: `{"type":"auth","token":"…"}`. Wrong tokens are dropped.
- `proxyd` → `controld`:
  - `hello` (pid, start time) once after authentication;
  - `snapshot` every second: live connection entries, aggregate and cumulative
    per-protocol/per-user byte and connection totals, bandwidth rates/history,
    limiter active/banned/rejection counters, enabled engine addresses, health;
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
plaintext. HTTP verifies `Proxy-Authorization: Basic base64(username:token)`;
SOCKS5 verifies the RFC 1929 username/password subnegotiation using the same
token. Both use a hash comparison and `timingSafeEqual`; unknown usernames still
perform a dummy comparison. No database access and no scrypt in the proxy hot
path.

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

**Lockouts.** Failed logins are throttled in memory per source IP and per
username. Crossing a threshold produces one durable `login_locked` audit event
with the remaining lockout time; subsequent attempts receive `429` until the
lockout expires. The counters are intentionally process-local, so the audit trail
is the durable security record rather than the ban state.

## Transport security and remote access

The control plane defaults to plain HTTP on loopback. It can serve HTTPS with a
supplied PEM certificate/key pair or with a certificate generated by
`npm run tls:init`. The generator uses only `node:crypto` to build and sign a
self-signed X.509 certificate with DNS/IP SANs, avoiding a native dependency or
an OpenSSL runtime requirement.

Remote dashboard binding is deliberately impossible by accident. Startup fails
unless all of the following are true:

1. `control.bindHost` is non-loopback;
2. `security.allowRemoteControl` is true (`ALLOW_REMOTE_CONTROL=true`);
3. `control.tls.enabled` is true (`CONTROL_TLS_ENABLED=true`);
4. `control.tls.certFile` and `control.tls.keyFile` are present and loadable.

At runtime, the HTTPS server enforces TLS 1.2 as the minimum, sends HSTS, enables
CSP `upgrade-insecure-requests`, and lets Express mark the session cookie
`Secure` because `req.secure` is true. Dashboard HTML is `no-store`; JSON APIs
are already `no-store`. Helmet remains responsible for the rest of the CSP and
browser hardening headers.

`security.remoteControlAllowedCidrs` (`CONTROL_ALLOWED_CIDRS`) is checked before
body parsing, authentication or static files. Loopback is always accepted;
non-loopback clients must match an allowlisted CIDR. An empty list means "any
client that can reach the TLS listener", so a CIDR list is recommended for LAN
deployments. When `control.trustProxy` is enabled, Express trusts forwarded
`X-Forwarded-For`/proto headers only from a loopback peer, so a local trusted
reverse proxy can supply the real client address without letting a direct remote
client spoof it.

`npm run status` detects TLS from the config and probes `https://…/healthz`. It
disables certificate verification only for this unauthenticated local health
probe, so self-signed deployments still work without exposing credentials.

## Destination policy and limits

`proxyd` enforces policy after authentication and before opening an upstream
connection. The order matters:

1. `ProxyLimits.begin()` checks temporary bans, per-IP and per-user request
   rates, then global/per-user/per-IP active capacity. A successful request
   holds a lease until the HTTP response or CONNECT tunnel closes.
2. `DestinationPolicy.checkHost()` rejects blocked hosts, hosts outside an
   optional allowlist, disallowed ports and blocked ports. Blocklists win over
   allowlists.
3. `DestinationPolicy.resolve()` resolves the hostname **once** with
   `dns.lookup({all:true})`. Every A/AAAA result is validated. If any address is
   disallowed, the whole hostname is rejected; this defeats mixed-record DNS
   rebinding.
4. Each address is checked against explicit CIDR lists and special ranges:
   loopback, RFC1918/ULA/CGNAT, link-local, multicast, unspecified,
   documentation/reserved, and cloud metadata. Metadata endpoints stay denied
   even when private or link-local access is enabled. Private/loopback/
   link-local access requires explicit config opt-ins.
5. The validated address list is passed to `createPinnedLookup()` for plain HTTP
   or `connectToAddresses()` for CONNECT. The hostname is never re-resolved
   between validation and connect.

HTTP policy failures return `403`; DNS failures return `502`; limiter failures
return `429` (rate), `503` (capacity) or `403` (ban). SOCKS5 maps the same
outcomes to reply codes: `0x02` (not allowed) for policy, rate and ban, `0x04`
(host unreachable) for DNS, and `0x01` (general failure) for capacity. Policy and
rate-limit violations
increment per-IP/per-user counters; reaching `violationThreshold` inside
`violationWindowMs` creates an in-memory ban for `banDurationMs`. Proxy bans
remain intentionally non-durable because `proxyd` has no database access and a
restart clears abuse state; durable traffic history and admin audit events are
owned by `controld`.

The limiter and policy are constructed in `src/index.js` for `proxyd` and
injected into both engines, so SOCKS5 and HTTP share active counts, rates and
bans. `server.js` gets defaults from the same config schema but starts only the
legacy HTTP engine. The proxy snapshot sent over IPC includes active count,
configured maxima, ban count, rejection counters and enabled engine addresses,
which the dashboard displays.

## Live monitoring

Every HTTP request, CONNECT tunnel and SOCKS5 tunnel adds an entry to
`ConnectionRegistry` with the client socket's starting `bytesRead` and
`bytesWritten`. The registry is deliberately in-memory and bounded:

- active entries show protocol, user, client IP, destination, age and live byte
  deltas;
- when an entry closes (or is evicted at the 2,000-entry cap) its final deltas
  are folded into process-lifetime completed totals and cumulative
  per-protocol/per-user maps;
- each snapshot sums active and completed bytes, computes up/down bytes/second
  from the previous sample, and keeps the last 60 rate samples;
- aggregate per-protocol and per-user active byte totals are included; the
  detailed live list is capped at 100 entries per snapshot.

`/api/status` exposes the bandwidth/totals summary. The admin-only
`/api/monitor` endpoint exposes the live entries, per-protocol/per-user maps,
rates and history, and the dashboard renders the bandwidth card and live traffic
table from it. Both endpoints read the latest cached IPC snapshot, so monitoring
never delays a proxy connection. Live rates and totals reset when `proxyd`
restarts; durable history is sampled into SQLite by `controld`.

## Durable history and analytics

`controld` samples the latest IPC snapshot every `history.sampleIntervalMs`
(default 60 s) and stores one row in `traffic_samples`. The row contains the
cumulative counters for diagnostics plus the non-negative deltas used by
analytics:

- global upload/download bytes and connection count;
- active and peak connection counts;
- compact per-protocol and per-user delta maps.

`proxyd` exposes `registry.startedAt`. If that value changes, `controld` treats
the sample as the first of a new proxy run and uses the current cumulative values
as the delta instead of subtracting the previous run's totals. This makes proxy
restarts safe and avoids artificial negative traffic. Cumulative per-user and
per-protocol maps are persisted with each sample, so a restarted `controld`
resumes from the last saved counters even when proxyd has stayed up.

`GET /api/analytics?range=1h|24h|7d|30d` sums the stored deltas, fills empty time
buckets so charts stay continuous, and returns bounded per-user/per-protocol
breakdowns. The dashboard renders durable totals, a bucket chart and user/protocol
tables. `history.retentionDays` and `retention.auditDays` are enforced at startup
and every 15 minutes; expired admin sessions are purged by the same maintenance
task.

## Backups and recovery

`controld` owns the database handle and uses SQLite's online backup API through
`src/db/backup.js`. This is WAL-safe and does not stop proxyd traffic. Backup
metadata (filename, size, SHA-256, timestamp, reason) is stored in the `backups`
table while the file lives under `backups.directory` (directory `0700`, files
`0600`).

- Manual backups: dashboard or `POST /api/backups`.
- Scheduled backups: every `backups.intervalMs`; startup catch-up runs after the
  process settles if the latest backup is older than the interval.
- Retention: `backups.retentionDays` prunes metadata and files at startup and
  during maintenance.
- Download: `GET /api/backups/:id/download` streams the file as an attachment.
- Delete: `DELETE /api/backups/:id` requires CSRF and removes both file and row.

Restore is manual: stop the platform, remove `proxy.db`, `proxy.db-wal` and
`proxy.db-shm`, replace the database with the selected backup, and restart.
Restoring while `controld` is running is not supported.

## Dashboard UI

`src/dashboard/public/` is a dependency-free single-page application served as
static assets by `controld`. It is available only after an admin session is
established and is bound to loopback by default. HTTP or HTTPS, loopback or
explicitly allowed remote transport, is reported by `/api/status` and rendered
on the Overview view.

- Hash routes select Overview, Traffic, Analytics, Users, Activity and Backups
  without full page reloads; no proxy connection is touched when switching views.
- `/api/status` and `/api/monitor` are polled every three seconds while the page
  is visible. The Traffic view renders the last 60 live bandwidth samples as an
  SVG path, and its tables come from the cached IPC snapshot.
- Analytics fetches a selected durable range (`1h`, `24h`, `7d`, `30d`) and draws
  the stored bucket series. Backups can be created, downloaded and deleted from
  the dashboard; the list shows schedule, retention and latest backup metadata.
- Users are managed through the existing admin API (`GET/POST/PATCH/DELETE
  /api/users` and token rotation); notes are edited in a modal and new tokens are
  shown once. Activity is read through `/api/audit?limit=100` and filtered
  client-side.
- The UI uses only same-origin CSS and JavaScript and builds DOM nodes with
  `textContent`, so it works with the Helmet CSP and does not introduce an
  external asset or HTML-injection path.
- Polling users/audit/analytics/backups is deliberately non-aggressive: those
  lists refresh on load, view navigation, manual refresh and after mutations,
  while status/monitor stay live.

## Configuration

Precedence: built-in defaults → `config/default.json` → environment variables.
Relative paths resolve against the project root. Validation is strict (unknown
keys fail) and returns a deep-frozen object.

On Termux, the lifecycle scripts source `data/platform.env` (or
`PLATFORM_ENV_FILE`) before starting Node, so variables in that file become the
environment-variable layer. Direct invocations such as
`npm run start:platform` and `node src/index.js supervisor` do not read it.
Deployment-only variables:

| Variable | Default | Purpose |
|---|---|---|
| `TERMUX_WAKE_LOCK` | `true` | Acquire `termux-wake-lock` while the supervisor runs |
| `PLATFORM_ENV_FILE` | `data/platform.env` | Environment file sourced by start/stop/status/boot |
| `PLATFORM_LOG_MAX_BYTES` | `5242880` | Rotate `supervisor.log`/`boot.log` at startup above this size |
| `NODE_BIN` | `node` | Node.js binary used by the shell scripts |

Safety guards run at startup:

1. Non-loopback proxy bind requires `security.allowLan=true`.
2. The legacy `node server.js` entrypoint requires `PROXY_AUTH` (or an explicit
   `security.allowOpenProxy=true`) before binding the LAN. The platform
   `proxyd` is exempt from the legacy gate because it always requires per-user
   tokens; `loadConfig({platform:true})` is used by platform roles.
3. A non-loopback control plane requires `security.allowRemoteControl=true` plus
   dashboard TLS with a certificate and key. Remote dashboard access is never
   plain HTTP.
4. SOCKS5 may bind the LAN only with `security.allowLan=true` and the platform
   `proxyd`; it always requires per-user username/password tokens and has no
   no-auth or legacy shared-auth mode.
5. Destination private/loopback/link-local access is denied by default; cloud
   metadata and special/reserved ranges are always denied.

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

Phase 7 adds `traffic_samples` (timestamped cumulative counters, delta columns
and compact delta/cumulative per-protocol/per-user JSON maps) and `backups`
(filename, size, SHA-256, creation time and reason). Both have indexes for
retention and listing.

## Module responsibilities

| Path | Responsibility |
|---|---|
| `src/index.js` | Process dispatcher and lifecycle/signal handling |
| `src/proxy/http-legacy.js` | HTTP forwarding, CONNECT tunnels, auth interface, policy/limiter integration, timeouts |
| `src/proxy/socks5.js` | SOCKS5 TCP CONNECT (RFC 1928), username/password auth (RFC 1929), shared policy/limits, DNS-pinned connects |
| `src/proxy/policy.js` | Destination host/port/CIDR/special-range policy and DNS validation |
| `src/proxy/limits.js` | Per-IP/user rates, connection capacity, violations and temporary bans |
| `src/proxy/net-utils.js` | Pinned DNS lookup and validated-address CONNECT |
| `src/proxy/parse.js` | Strict `host:port` parsing (crash-vector regression) |
| `src/proxy/registry.js` | Live connection registry, byte totals, rates and bounded history |
| `src/shared/ip.js` | IP normalization, CIDR parsing/matching and address classification |
| `src/auth/proxy-auth.js` | In-memory proxy token verifier fed by IPC |
| `src/auth/passwords.js` | scrypt hash/verify/rehash policy |
| `src/auth/sessions.js` | Admin session create/find/touch/revoke |
| `src/auth/csrf.js` | Per-install CSRF secret and per-session tokens |
| `src/auth/setup.js` | One-time first-run setup token |
| `src/auth/throttle.js` | In-memory login throttling |
| `src/control/ipc.js` | Unix-socket server/client, token auth, snapshots, auth-state, commands |
| `src/control/server.js` | Express HTTP/HTTPS API, helmet, cookie-gated pages, static dashboard |
| `src/control/middleware.js` | Session, CSRF, Origin checks, remote CIDR guard, async wrapper |
| `src/control/tls.js` | PEM loading/validation and dependency-free self-signed certificate generator |
| `src/control/history.js` | Durable traffic sampling, delta calculation, restart detection |
| `src/control/backups.js` | Online backup creation, scheduling, retention, file operations |
| `src/control/maintenance.js` | Traffic/audit retention sweep |
| `src/control/routes/` | Setup/login/session, users, analytics and backups endpoints |
| `src/dashboard/public/` | Hash-routed dashboard, live/durable charts, user/activity/backup views, login/setup pages |
| `src/db/connection.js` | Open/pragmas/migrations/transactions |
| `src/db/repositories/` | Users, admins, sessions, audit, meta, traffic, backups |
| `src/db/backup.js` | Online backup + checksum |
| `src/config/loader.js` | File + env merging, path resolution |
| `src/shared/config-schema.js` | Defaults, validation, startup guards |
| `src/logging/logger.js` | pino JSON logger with credential redaction |
| `src/platform/termux.js` | Termux detection and wake-lock acquire/release manager |
| `scripts/supervisor.js` | Child restart policy, runtime PID files and wake-lock ownership |
| `scripts/start.sh` | Background lifecycle lock, config validation, log rotation and start |
| `scripts/stop.sh` | Graceful shutdown, orphan cleanup and wake-lock fallback |
| `scripts/status.sh` | Status CLI using the same environment file as the service |
| `scripts/termux-boot.sh` | Termux:Boot entrypoint and `data/boot.log` |
| `scripts/termux-install.js` | Managed Termux:Boot wrapper and deployment env installer |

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

## Phase 3 exit criteria

- Destination host/port/CIDR policy enforced for HTTP and CONNECT: ✅
- Private, loopback, link-local, metadata, multicast, unspecified and reserved
  ranges denied by default with explicit opt-ins: ✅
- DNS resolution validated once and connections pinned to validated addresses
  (DNS-rebinding resistant): ✅
- Global/per-user/per-IP connection limits and request rates: ✅
- Repeated policy/rate violations create temporary in-memory bans: ✅
- Rejections use `403`/`429`/`503`, DNS failures use `502`: ✅
- Limits/bans visible in IPC snapshots, `/api/status` and dashboard: ✅
- Test suite green: ✅ 78/78

## Phase 4 exit criteria

- SOCKS5 TCP CONNECT works with per-user username/password auth (RFC 1929): ✅
- No-auth method is rejected; BIND/UDP ASSOCIATE return command-not-supported: ✅
- IPv4, IPv6 and domain address types are parsed; validated addresses are pinned: ✅
- Destination policy, blocked ports, limits and bans are shared with HTTP: ✅
- Revoking/rotating a proxy token affects the next SOCKS5 handshake: ✅
- `proxyd` starts/stops HTTP and SOCKS5 according to their `enabled` flags: ✅
- Dashboard exposes SOCKS5 state and per-protocol live connection counts: ✅
- Test suite green: ✅ 91/91

## Phase 5 exit criteria

- Registry tracks live HTTP/CONNECT/SOCKS5 entries with per-connection bytes: ✅
- Completed and evicted connections fold their bytes into aggregate totals: ✅
- Per-protocol/per-user active byte totals and peak/lifetime counts: ✅
- Aggregate up/down rates and bounded history computed without DB access: ✅
- Admin-only `/api/monitor`; `/api/status` includes bandwidth summary: ✅
- Dashboard shows live bandwidth and active traffic without affecting tunnels: ✅
- Test suite green: ✅ 93/93

## Phase 6 exit criteria

- Dashboard has routed Overview, Traffic, Users and Activity views: ✅
- Live bandwidth chart renders proxyd's bounded history: ✅
- Active connections, per-protocol and per-user byte tables are filterable: ✅
- Users can be created, filtered, annotated, enabled/disabled, rotated and deleted: ✅
- Audit activity is visible and filterable without leaving the dashboard: ✅
- Polling and UI interactions never block or restart proxy tunnels: ✅
- No external assets; responsive layout for phone and desktop: ✅
- Test suite green: ✅ 96/96

## Phase 7 exit criteria

- `controld` samples cumulative proxyd counters into durable `traffic_samples`: ✅
- Proxy restarts produce safe fresh deltas rather than negative spikes: ✅
- Analytics API aggregates 1 h/24 h/7 d/30 d buckets and per-user/protocol totals: ✅
- Traffic and audit retention are enforced at startup and periodically: ✅
- Manual and scheduled online backups work under WAL without stopping proxyd: ✅
- Backup metadata, checksums, download, deletion and retention pruning work: ✅
- Dashboard exposes durable Analytics and Backups views: ✅
- Test suite green: ✅ 103/103

## Phase 8 exit criteria

- Dashboard serves HTTPS from supplied PEM files or a generated self-signed cert: ✅
- TLS 1.2 minimum, HSTS/CSP upgrade, `Secure` session cookies and no-store pages: ✅
- Remote control binding requires an explicit opt-in plus TLS with cert/key: ✅
- Optional source-CIDR allowlist and opt-in one-hop reverse-proxy trust: ✅
- Self-signed certificate generator uses only `node:crypto` and sets key mode 0600: ✅
- Login lockouts create durable audit events; transport state is exposed in status: ✅
- Loopback HTTP remains the default; existing admin/proxy auth behavior is preserved: ✅
- Test suite green: ✅ 115/115

## Phase 9 exit criteria

- A managed Termux:Boot hook starts the platform after Android boot: ✅
- The installer creates a private environment file and refuses to replace an unmanaged hook: ✅
- The supervisor acquires `termux-wake-lock` and releases it on clean shutdown: ✅
- A forced stop releases a stale wake lock; `TERMUX_WAKE_LOCK=false` opts out: ✅
- Start/stop/status share `data/platform.env`; status probes the configured TLS/port: ✅
- Concurrent lifecycle operations are serialized when `flock` is available: ✅
- Boot/start failures are visible in logs; startup log rotation is bounded: ✅
- No root, Docker, runit or native build dependency is required: ✅
- Test suite green: ✅ 122/122
