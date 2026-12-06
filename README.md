# Personal Proxy Management Platform

A self-hosted proxy platform for Termux/Android (and any Node.js host), built in
phases. Phase 0 was inspection and planning; **Phases 1 (foundation), 2
(identity), 3 (destination policy), 4 (SOCKS5), 5 (live monitoring), 6
(dashboard UI), 7 (history, analytics, retention, backups), 8 (security
hardening, dashboard TLS, remote access) and 9 (Termux deployment) are
complete**.

The proxy runs inside a two-process architecture with a control plane, SQLite
persistence, IPC, structured logging, per-user proxy tokens, admin sessions,
HTTP/HTTPS and SOCKS5 engines, destination validation/SSRF protection,
connection limits, temporary bans, live and durable traffic analytics,
scheduled online backups, optional dashboard TLS with loopback-safe remote
access controls, a full operations dashboard and a Termux:Boot deployment with
automatic wake-lock handling.

## Status

| Phase | Scope | Status |
|---|---|---|
| 0 | Inspection, threat model, architecture plan | ✅ done |
| 1 | Foundation: config, DB/migrations, logging, process split, IPC, tests | ✅ done |
| 2 | Users, per-user auth, admin sessions, management UI | ✅ done |
| 3 | Destination policy: SSRF/private-IP/port rules, limits, bans | ✅ done |
| 4 | SOCKS5 engine with shared auth, policy and limits | ✅ **done** |
| 5 | Live monitoring and bandwidth | ✅ **done** |
| 6 | Dashboard UI | ✅ **done** |
| 7 | History, analytics, retention, backups | ✅ **done** |
| 8 | Security hardening, dashboard TLS, remote access | ✅ **done** |
| 9 | Termux deployment (boot, wake lock, supervisor) | ✅ **done** |

SOCKS5 supports TCP CONNECT only; BIND and UDP ASSOCIATE are not implemented.
Do not assume otherwise.

## Architecture

```
supervisor
├─ controld   dashboard + API + SQLite (owns the database)
└─ proxyd     HTTP/HTTPS + SOCKS5 engines (no database access)

controld ◄── unix socket (run/control.sock) ──► proxyd
              token auth · 1 s snapshots · auth-state push · commands
```

Why two processes:

- `node:sqlite` is synchronous. Keeping it out of the proxy process means a slow
  query can never stall a tunnel.
- Restarting the dashboard cannot drop proxy connections.
- If `controld` stops, `proxyd` keeps serving with its last config and auth
  snapshot; metrics are dropped rather than buffered without bound.

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the IPC protocol, data
flow and module responsibilities.

## Requirements

- **Node.js >= 24** (`node:sqlite`, `node:test`, built-in fetch).
- No native compilation: `express`, `helmet` and `pino` are pure JavaScript.
  The optional self-signed certificate generator uses only `node:crypto`.
- Termux/Android is supported; ports must be **>= 1024** without root.

## Install and test

```bash
cd ~/proxy-server
npm install
npm test          # 122 unit + integration tests
```

## Run

### Legacy single-process proxy

```bash
node server.js
# PORT=8080 HOST=127.0.0.1 PROXY_AUTH=user:pass node server.js
```

`server.js` is now a thin wrapper around `src/proxy/http-legacy.js`. `PORT`,
`HOST` and `PROXY_AUTH` behave as before. This entrypoint serves the legacy HTTP
proxy only; use the full platform for SOCKS5.

### Full platform

```bash
npm run migrate            # optional: create/upgrade data/proxy.db
npm run start:platform     # supervisor in the foreground (Ctrl+C stops both)
npm run status             # liveness + local database counts
```

Or in the background:

```bash
scripts/start.sh
scripts/stop.sh
scripts/status.sh
```

The background scripts and `npm run status` load `data/platform.env` when it
exists. Use that file for deployment settings such as `SOCKS5_ENABLED`, TLS, LAN
binding and `TERMUX_WAKE_LOCK`, so boot-time and manual starts behave
identically.

| Service | Default address |
|---|---|
| HTTP/HTTPS proxy | `127.0.0.1:8080` |
| Dashboard / API | `127.0.0.1:8081` (HTTP by default; optional HTTPS) |
| SOCKS5 | `127.0.0.1:1080` (disabled by default) |

### First run

There are no default credentials. On the first start with an empty database,
`controld` prints a one-time setup token to the console (or to
`data/supervisor.log` when started with `scripts/start.sh`):

```
First-run setup required.
Open:  http://127.0.0.1:8081/setup
Token: ppp_…
Expires: …
```

Open `/setup`, enter the token, and create the administrator account. The token
is stored hashed, expires after 30 minutes, and is invalidated when used or when
the control plane restarts.

Then sign in at <http://127.0.0.1:8081/> and create a **proxy user**. The access
token is shown exactly once; give it to the device that will use the proxy.

If dashboard TLS is enabled, the setup URL and browser URL use `https://`
instead.

### Termux boot, wake lock and environment

Install the boot hook with:

```bash
npm run termux:install
```

This writes `~/.termux/boot/proxy-server` (mode `0700`) and creates
`data/platform.env` from `config/platform.env.example` if it does not exist
(mode `0600`). Install the **Termux:Boot** app from F-Droid and open it once, so
Android runs the hook after boot. The hook invokes `scripts/termux-boot.sh`,
which sets up the Termux `PATH`, loads the environment file, appends to
`data/boot.log`, and calls `scripts/start.sh`.

Start and stop from a terminal with:

```bash
scripts/start.sh       # or npm run start:background
scripts/stop.sh        # or npm run stop:background
scripts/status.sh      # or npm run status
```

While the supervisor is running it holds `termux-wake-lock`; it releases the
lock on a clean shutdown and `scripts/stop.sh` performs a best-effort unlock
after a forced stop. Set `TERMUX_WAKE_LOCK=false` in `data/platform.env` to
disable wake-lock handling. Disable Android battery optimization for Termux;
Android may still kill background processes. The supervisor restarts crashed
`proxyd`/`controld` children, but a supervisor killed by Android needs a manual
or boot restart.

`data/platform.env` uses shell syntax and overrides inherited environment
variables. `PLATFORM_ENV_FILE` selects another file, and
`PLATFORM_LOG_MAX_BYTES` (default 5 MiB) controls rotation of
`data/supervisor.log` and `data/boot.log` at startup. `NODE_BIN` can point at a
specific Node.js binary.

Example:

```bash
# data/platform.env
TERMUX_WAKE_LOCK=true
SOCKS5_ENABLED=true
ALLOW_LAN=true
PROXY_HTTP_HOST=0.0.0.0
ALLOW_PRIVATE_DESTINATIONS=true
```

Remove the boot hook with `npm run termux:uninstall`; logs, configuration and
the database are left in place.

### Dashboard TLS and remote access

Loopback HTTP remains the default. Remote dashboard access is opt-in and has two
hard requirements: dashboard TLS and an explicit `ALLOW_REMOTE_CONTROL=true`.
The process refuses to start on a non-loopback `CONTROL_HOST` without both.

Generate a self-signed certificate with the built-in, dependency-free generator
(add the LAN hostname and address clients will use):

```bash
npm run tls:init -- --host phone.local --ip 192.168.1.42 --days 365
```

This writes `data/tls/server.crt` and `data/tls/server.key` (directory `0700`,
private key `0600`). Then start with TLS enabled:

```bash
CONTROL_TLS_ENABLED=true \
CONTROL_TLS_CERT=data/tls/server.crt \
CONTROL_TLS_KEY=data/tls/server.key \
npm run start:platform
```

To accept dashboard connections from the LAN, add the remote opt-in and,
recommended, a source-CIDR allowlist:

```bash
CONTROL_TLS_ENABLED=true \
CONTROL_TLS_CERT=data/tls/server.crt \
CONTROL_TLS_KEY=data/tls/server.key \
ALLOW_REMOTE_CONTROL=true \
CONTROL_HOST=0.0.0.0 \
CONTROL_ALLOWED_CIDRS=192.168.1.0/24 \
npm run start:platform
```

Open `https://<phone-address>:8081/` and trust the generated certificate on the
admin device. The certificate must have a SAN matching the hostname or IP you
use; regenerate it if the phone's LAN address changes. A CA-issued certificate
can be supplied instead through `CONTROL_TLS_CERT` / `CONTROL_TLS_KEY`.

TLS hardening enabled by this mode:

- TLS 1.2 is the minimum version; the private key must be readable by the
  service and is expected to be mode `0600` (a warning is logged otherwise);
- HSTS and CSP `upgrade-insecure-requests` are sent only on HTTPS;
- session cookies gain `Secure` automatically on HTTPS;
- dashboard HTML is served `Cache-Control: no-store`, with `noindex` headers;
- `CONTROL_ALLOWED_CIDRS` limits remote clients; loopback is always allowed.
  An empty list allows any client that reaches the TLS listener, so use a CIDR
  list whenever the phone is on a shared or untrusted network;
- set `CONTROL_TRUST_PROXY=true` only when a trusted reverse proxy connects over
  loopback and sends `X-Forwarded-*`; otherwise leave it off. Direct remote peers
  are never trusted for forwarded client addresses.

`npm run status` probes the local HTTPS health endpoint even when the certificate
is self-signed. It never sends a session cookie or admin credential.

### Use the proxy

Proxy users authenticate with their username and the generated token as the
password. HTTP/HTTPS uses Basic auth:

```bash
curl -x http://phone:ppp_your_token_here@127.0.0.1:8080 https://example.com/
```

SOCKS5 is disabled by default. Enable it on the platform, then use the same
username/token (RFC 1929 username/password auth):

```bash
SOCKS5_ENABLED=true npm run start:platform
curl --proxy socks5h://phone:ppp_your_token_here@127.0.0.1:1080 https://example.com/
```

The SOCKS5 engine only implements TCP CONNECT. It deliberately does not offer
the no-auth method, so clients that cannot send a username/password are rejected.
Only the SHA-256 hash of each token is stored; the plaintext cannot be recovered.
Rotating or disabling a token invalidates it on both protocols immediately.

By default the proxy only reaches public destinations. Private LAN ranges,
loopback, link-local and cloud metadata addresses are rejected. To reach a LAN
device, explicitly opt in with `ALLOW_PRIVATE_DESTINATIONS=true` (and
`ALLOW_LOOPBACK_DESTINATIONS=true` for services on the phone itself). Read
[Destination policy and limits](#destination-policy-and-limits) first.

## Configuration

Precedence: built-in defaults → `config/default.json` → environment variables.
Unknown keys are rejected so typos fail loudly.

| Variable | Default | Purpose |
|---|---|---|
| `PORT` / `PROXY_HTTP_PORT` | `8080` | HTTP proxy port |
| `HOST` / `PROXY_HTTP_HOST` | `127.0.0.1` | HTTP proxy bind address |
| `PROXY_HTTP_ENABLED` | `true` | Enable the HTTP/HTTPS engine |
| `PROXY_AUTH` | *(empty)* | Legacy only: shared Basic credential for `node server.js`; ignored by the platform proxy |
| `PROXY_HTTP_IDLE_TIMEOUT_MS` | `30000` | HTTP tunnel/upstream inactivity timeout |
| `PROXY_HTTP_CONNECT_TIMEOUT_MS` | `10000` | HTTP upstream connect timeout |
| `SOCKS5_ENABLED` | `false` | Enable the SOCKS5 TCP CONNECT engine |
| `SOCKS5_HOST` | `127.0.0.1` | SOCKS5 bind address |
| `SOCKS5_PORT` | `1080` | SOCKS5 port |
| `SOCKS5_IDLE_TIMEOUT_MS` | `30000` | Established SOCKS5 tunnel inactivity timeout |
| `SOCKS5_CONNECT_TIMEOUT_MS` | `10000` | SOCKS5 upstream connect timeout |
| `SOCKS5_HANDSHAKE_TIMEOUT_MS` | `10000` | SOCKS5 handshake/request inactivity timeout |
| `CONTROL_PORT` | `8081` | Dashboard/API port |
| `CONTROL_HOST` | `127.0.0.1` | Dashboard bind address; non-loopback also requires TLS and `ALLOW_REMOTE_CONTROL=true` |
| `CONTROL_TRUST_PROXY` | `false` | Trust a loopback reverse proxy for `X-Forwarded-For`/proto (enable only behind a trusted proxy) |
| `CONTROL_TLS_ENABLED` | `false` | Serve the dashboard/API over HTTPS |
| `CONTROL_TLS_CERT` | *(empty)* | PEM certificate or chain file; required when TLS is enabled |
| `CONTROL_TLS_KEY` | *(empty)* | PEM private key; required when TLS is enabled |
| `ALLOW_REMOTE_CONTROL` | `false` | Explicitly permit a non-loopback dashboard bind (TLS required) |
| `CONTROL_ALLOWED_CIDRS` | *(empty)* | Comma-separated client CIDRs allowed to reach a remote dashboard; empty means any reachable client |
| `DB_PATH` | `data/proxy.db` | SQLite file |
| `LOG_LEVEL` | `info` | `fatal…trace` or `silent` |
| `LOG_FILE` | *(empty)* | Also append JSON logs to a file |
| `HISTORY_ENABLED` | `true` | Persist traffic samples for durable analytics |
| `HISTORY_SAMPLE_INTERVAL_MS` | `60000` | Sampling interval (`1000`–`3600000`) |
| `HISTORY_RETENTION_DAYS` | `30` | Delete traffic samples older than this many days |
| `AUDIT_RETENTION_DAYS` | `90` | Delete audit events older than this many days |
| `BACKUPS_ENABLED` | `true` | Enable scheduled online backups |
| `BACKUP_DIR` | `data/backups` | Backup file directory |
| `BACKUP_INTERVAL_MS` | `86400000` | Scheduled backup interval (minimum one hour) |
| `BACKUP_RETENTION_DAYS` | `30` | Delete backup files and metadata older than this many days |
| `ALLOW_LAN` | `false` | Permit non-loopback proxy binding |
| `ALLOW_OPEN_PROXY` | `false` | Explicitly allow legacy LAN binding without the auth gate (dangerous; the platform proxy still requires tokens) |
| `ALLOW_PRIVATE_DESTINATIONS` | `false` | Allow RFC1918/ULA/CGNAT destinations |
| `ALLOW_LOOPBACK_DESTINATIONS` | `false` | Allow loopback destinations (127/8, ::1) |
| `ALLOW_LINK_LOCAL_DESTINATIONS` | `false` | Allow link-local destinations (169.254/16, fe80::/10) |
| `POLICY_ALLOWED_HOSTS` | *(empty)* | Comma-separated host allowlist (`example.com`, `*.example.com`, `.example.com`) |
| `POLICY_BLOCKED_HOSTS` | *(empty)* | Comma-separated host denylist; wins over the allowlist |
| `POLICY_ALLOWED_CIDRS` | *(empty)* | Comma-separated destination CIDR allowlist |
| `POLICY_BLOCKED_CIDRS` | *(empty)* | Comma-separated destination CIDR denylist; wins over the allowlist |
| `POLICY_ALLOWED_PORTS` | *(empty)* | If set, only these destination ports are allowed |
| `POLICY_BLOCKED_PORTS` | `22,23,25,135,139,445,3389` | Destination ports that are always rejected |
| `POLICY_DNS_TIMEOUT_MS` | `5000` | DNS resolution timeout before returning `502` |
| `MAX_CONNECTIONS` | `200` | Global concurrent request/tunnel limit |
| `MAX_CONNECTIONS_PER_USER` | `20` | Concurrent limit per proxy user |
| `MAX_CONNECTIONS_PER_IP` | `50` | Concurrent limit per client IP |
| `MAX_REQUESTS_PER_MINUTE_PER_USER` | `300` | Request/tunnel rate per user (`0` disables) |
| `MAX_REQUESTS_PER_MINUTE_PER_IP` | `600` | Request/tunnel rate per client IP (`0` disables) |
| `BAN_AFTER_VIOLATIONS` | `10` | Policy/rate violations before a temporary ban |
| `BAN_WINDOW_MS` | `60000` | Sliding window for counting violations |
| `BAN_DURATION_MS` | `900000` | Temporary ban duration (15 minutes) |

### Startup safety guards

The process **refuses to start** when:

- the proxy binds a non-loopback address without `ALLOW_LAN=true`;
- the **legacy** `node server.js` entrypoint binds the LAN without `PROXY_AUTH`
  (unless `ALLOW_OPEN_PROXY=true`); the platform `proxyd` may bind the LAN with
  `ALLOW_LAN=true` because it always requires per-user tokens;
- the dashboard binds anything other than loopback without both
  `ALLOW_REMOTE_CONTROL=true` and `CONTROL_TLS_ENABLED=true` plus a certificate
  and key; remote dashboard access is never plain HTTP;
- SOCKS5 binds a non-loopback address without `ALLOW_LAN=true`, or outside the
  platform `proxyd`. The SOCKS5 engine always requires per-user username/password
  tokens; there is no legacy shared-auth or no-auth SOCKS5 mode.

This is deliberate: an accidentally open proxy is worse than a failed start.

## Destination policy and limits

Every authenticated HTTP request and SOCKS5 CONNECT is checked before the proxy
connects:

1. **Limiter** — temporary ban, per-IP/user request rate, global/per-user/per-IP
   concurrency. Rejections use `429` (rate), `503` (capacity) or `403` (ban).
2. **Host/port policy** — blocked hosts, optional host allowlist, allowed/blocked
   ports. `blockedHosts` and `blockedPorts` win over allowlists.
3. **DNS resolution** — every resolved A/AAAA address is checked. A hostname is
   rejected if **any** address is disallowed, which prevents mixed-record DNS
   rebinding. DNS failures return `502`.
4. **Address policy** — private (RFC1918/ULA/CGNAT), loopback, link-local,
   multicast, unspecified, documentation/reserved and cloud metadata ranges are
   denied by default. Metadata endpoints (`169.254.169.254`, `100.100.100.200`,
   `fd00:ec2::254`, …) remain denied even when private/link-local access is
   enabled. Optional CIDR allow/block lists are applied too.
5. **Pinned connect** — HTTP requests use a custom `lookup` that returns only the
   validated address; HTTP CONNECT and SOCKS5 CONNECT try only validated
   addresses. The hostname is never re-resolved between validation and
   connection.

Repeated policy or rate-limit violations temporarily ban the client IP and proxy
user in memory (`BAN_AFTER_VIOLATIONS` within `BAN_WINDOW_MS`, for
`BAN_DURATION_MS`). Bans reset on `proxyd` restart; durable traffic history and
retention are handled by `controld` as described below. Limits and rejection
counters are visible in
`GET /api/status` and on the dashboard. SOCKS5 maps policy denials to reply code
`0x02` (connection not allowed), DNS failures to `0x04` (host unreachable), rate
limits/bans to `0x02`, and capacity failures to `0x01` (general failure).

For a home LAN, a minimal opt-in is:

```bash
ALLOW_PRIVATE_DESTINATIONS=true npm run start:platform
```

To allow only one LAN service, enable private destinations but narrow the
host/CIDR allowlists (CIDR lists restrict access; they do not grant a category
by themselves):

```bash
ALLOW_PRIVATE_DESTINATIONS=true POLICY_ALLOWED_HOSTS=nas.home \
  POLICY_ALLOWED_CIDRS=192.168.1.50/32 npm run start:platform
```

## Dashboard

The dashboard is a dependency-free single-page UI served by `controld`. It is
loopback-only by default and can be served over HTTPS for explicitly allowed
remote access. It has six hash-routed views:

- **Overview** — control-plane, HTTP and SOCKS5 health, database state, active
  connection/bandwidth totals, service endpoints, traffic mix and recent audit
  events;
- **Traffic** — live SVG bandwidth history from the proxyd IPC samples, active
  connections with client-side filtering, and per-protocol/per-user byte tables;
- **Analytics** — durable 1 h/24 h/7 d/30 d traffic totals, a time-bucketed SVG
  chart and per-user/per-protocol breakdowns aggregated from SQLite samples;
- **Users** — create, filter, edit notes, enable/disable, rotate tokens and
  delete per-device proxy users; tokens are shown once in a modal;
- **Activity** — the recent audit trail with client-side filtering;
- **Backups** — create, list, download and delete SQLite online backups, with
  schedule and retention metadata.

Status and monitoring endpoints are polled every three seconds while the page is
visible. Analytics and backup lists refresh on view navigation and manual
refresh; users and audit data refresh on load, manual refresh and after
mutations. All data is fetched from the existing admin APIs; the UI never talks
to the database or proxy directly, and monitoring never blocks a tunnel. The UI
uses no external JavaScript, fonts or CSS, which keeps the dashboard
offline-friendly and compatible with the Helmet CSP. The Overview view reports
the current transport (loopback or remote, HTTP or TLS) from `/api/status`.

## Durable analytics and retention

`proxyd` remains database-free. Every IPC snapshot carries cumulative byte and
connection counters per protocol and per user. `controld` samples those counters
on `HISTORY_SAMPLE_INTERVAL_MS` (60 s by default), writes the difference to
`traffic_samples`, and aggregates the stored deltas for the dashboard ranges.
Because only deltas are summed, a `proxyd` restart never produces a negative
traffic spike; the first sample of a new proxy run is treated as a fresh delta.
If `controld` restarts while proxyd keeps running, the sampler resumes from the
last persisted cumulative counters instead of double-counting earlier traffic.

- `HISTORY_ENABLED=false` disables sampling but leaves existing history readable.
- `HISTORY_RETENTION_DAYS` and `AUDIT_RETENTION_DAYS` are enforced at startup and
  every 15 minutes.
- Expired admin sessions are also purged by the same maintenance task.
- `/api/analytics?range=1h|24h|7d|30d` returns totals, a continuous bucket series,
  and bounded per-user/per-protocol breakdowns.

Sampling is deliberately in `controld`: slow disk I/O or SQLite writes can never
stall a proxy tunnel. If `controld` is down, `proxyd` keeps serving traffic and
metrics resume when the control plane returns.

## Backups

`controld` can make consistent online SQLite backups while WAL mode is active and
the proxy keeps running. Each backup writes a file plus metadata (size and SHA-256
checksum) to the `backups` table.

- Manual backups are available from the dashboard or `POST /api/backups`.
- Scheduled backups run every `BACKUP_INTERVAL_MS`; a startup catch-up creates
  one if no recent backup exists.
- `BACKUP_RETENTION_DAYS` removes both old metadata and files.
- Admins can download a backup with `GET /api/backups/:id/download` and delete it
  with `DELETE /api/backups/:id` (CSRF protected).
- The backup directory is created with mode `0700`; backup files are `0600`.

Restoring is a manual operation: stop the platform, remove the current
`proxy.db`, `proxy.db-wal` and `proxy.db-shm`, place the backup as
`data/proxy.db`, and restart. Automated restore remains intentionally out of
scope; recovery is a deliberate operator action.

## Authentication model

Two separate credential systems:

- **Proxy users** authenticate to `proxyd` with `username:token` over HTTP Basic
  or SOCKS5 username/password (RFC 1929). Tokens are generated (`ppp_…`), shown
  once, and stored only as SHA-256 hashes. `controld` pushes a revisioned snapshot
  of enabled users to `proxyd` over IPC, so both engines verify requests without
  database access or slow password hashing. Disabling a user or rotating a token
  takes effect on the next request.
- **Administrators** authenticate to the dashboard with a scrypt password. Login
  creates a server-side session (HttpOnly, `SameSite=Strict`, `Secure` on HTTPS,
  12 h absolute / 2 h idle) plus a per-session CSRF token required for mutations.
  Failed logins are throttled per IP and username; activating a lockout writes a
  durable `login_locked` audit event. Admin actions are written to `audit_log`.

The dashboard is loopback-only by default. Remote access requires HTTPS plus the
explicit `ALLOW_REMOTE_CONTROL=true` opt-in described above; use
`CONTROL_ALLOWED_CIDRS` to restrict which clients can reach it.

## HTTP API

| Endpoint | Access | Description |
|---|---|---|
| `GET /healthz` | public | Liveness probe |
| `GET /api/setup/status` | public | Whether first-run setup is required |
| `POST /api/setup` | setup token | Create the first administrator |
| `POST /api/auth/login` | public, throttled | Start an admin session |
| `GET /api/auth/session` | admin | Current admin + CSRF token |
| `POST /api/auth/logout` | admin + CSRF | Revoke the session |
| `GET /api/status` | admin | Version, DB/auth state, control transport/TLS state, proxy connection state, enabled engines, limits/rejections, bandwidth summary |
| `GET /api/monitor` | admin | Live connections, per-protocol/user active bytes, aggregate totals and bandwidth rates/history |
| `GET /api/users` | admin | List proxy users (never token hashes) |
| `POST /api/users` | admin + CSRF | Create a user; returns the token once |
| `PATCH /api/users/:id` | admin + CSRF | Enable/disable or change the note |
| `POST /api/users/:id/rotate-token` | admin + CSRF | Issue a new token |
| `DELETE /api/users/:id` | admin + CSRF | Delete a user |
| `GET /api/audit?limit=50` | admin | Recent audit events |
| `GET /api/analytics?range=24h` | admin | Durable totals, bucket series and per-user/protocol breakdowns (`1h`, `24h`, `7d`, `30d`) |
| `GET /api/backups` | admin | Backup schedule, count, latest metadata and recent backups |
| `POST /api/backups` | admin + CSRF | Create a manual online backup |
| `GET /api/backups/:id/download` | admin | Download a backup file as an attachment |
| `DELETE /api/backups/:id` | admin + CSRF | Delete a backup file and its metadata |

### Live monitoring

`proxyd` records the starting client-socket byte counters for every HTTP,
CONNECT and SOCKS5 connection. When a connection closes its final byte deltas
are folded into process-lifetime totals, while live entries expose per-connection
bytes, age, client, user and destination. Each IPC snapshot computes aggregate
down/up rates from the previous sample and keeps the last 60 rate samples for the
live chart. Cumulative per-protocol and per-user totals are also included for
durable sampling. `/api/monitor` returns the detailed view; `/api/status` carries
the bandwidth summary. The dashboard polls both every three seconds without
touching proxy connections.

Live rates and totals reset when `proxyd` restarts. Durable analytics come from
the sampled `traffic_samples` table in `controld`, so they survive proxy and
control-plane restarts until retention removes them.

## Tests

`npm test` runs with the built-in `node:test` runner:

- config precedence, validation and security guards, including TLS/remote opt-in;
- log redaction (credentials, cookies, tokens);
- host:port parser including the historical `CONNECT host:99999` crash vector;
- migrations (idempotent, checksum drift detection, WAL);
- online backup creation and readability;
- HTTP forwarding, auth (`407`/`200`), CONNECT tunneling, invalid CONNECT ports;
- per-user proxy tokens: accept/reject, case handling, revocation, CONNECT auth;
- scrypt password hashing, rehash detection and policy;
- setup-token lifecycle (single use, expiry, hash-only storage);
- login throttling and durable lockout audit events;
- self-signed certificate generation, key permissions, TLS loading;
- HTTPS dashboard, HSTS/CSP headers, `Secure` cookies and remote CIDR guards;
- Termux detection, wake-lock lifecycle, boot-hook installation and permissions,
  and `bash -n` syntax checks for lifecycle scripts;
- admin setup/login/logout, session cookies, CSRF enforcement, user CRUD and audit;
- IPC token auth, auth-state push and proxy snapshots;
- live connection registry totals, cumulative per-protocol/user aggregation,
  eviction accounting, bandwidth rates and bounded history;
- admin-only `/api/monitor` and bandwidth fields in `/api/status`;
- durable traffic deltas, proxyd-restart handling, range aggregation and
  traffic/audit retention pruning;
- backup creation, metadata listing, download, deletion, scheduling and
  retention pruning;
- admin-only analytics/backup APIs;
- dashboard shell/routing markup, script syntax, element-ID consistency,
  no-external-assets policy and responsive CSS;
- destination host/port/CIDR policy, private/loopback/link-local/metadata ranges,
  DNS-rebinding rejection and DNS failure handling;
- per-IP/user rate limits, connection capacity, temporary bans and snapshots;
- SOCKS5 handshake/auth/CONNECT tunneling, domain and IPv4 destinations,
  no-auth rejection, wrong-token/revocation rejection, unsupported commands,
  policy/port denial, rate-limit sharing and reply encoding.

## Termux notes

- `npm run termux:install` installs the Termux:Boot hook and creates the private
  `data/platform.env`; the supervisor holds the wake lock automatically.
- Disable battery optimization for Termux; Android may still kill background
  processes. Check `data/boot.log` and `data/supervisor.log` after a reboot.
- Ports below 1024 need root; the defaults avoid that.
- `node:sqlite` ships inside Node — no `node-gyp`, no `better-sqlite3` build.
- `npm run tls:init` needs only Node.js; no OpenSSL binary is required.
- No root, Docker or native build tools are required for deployment.

## Project layout

```
server.js                 legacy-compatible entrypoint
src/index.js              proxyd | controld | supervisor | migrate | status
src/proxy/                HTTP/CONNECT + SOCKS5 engines, registry, parser, policy, limits, DNS pinning
src/auth/                 proxy tokens, scrypt, sessions, CSRF, setup, throttle
src/control/              Express control plane, API routes, IPC, history sampler, backups, TLS helpers
src/db/                   node:sqlite connection, migrations, online backup, repositories
src/config/               config loader
src/logging/              pino logger with redaction
src/platform/             Termux detection and wake-lock manager
src/shared/               config schema, IP/CIDR helpers, constants, errors
src/dashboard/public/     hash-routed dashboard, login and setup UI
scripts/                  supervisor, start/stop/status, Termux boot installer, TLS certificate generator
tests/                    unit + integration tests
config/                   default config and the platform.env.example deployment template
```

## Roadmap

All planned phases are complete. Phase 9 adds a Termux:Boot installer, a boot
hook with a private `data/platform.env`, automatic wake-lock acquisition and
release in the supervisor, lifecycle serialization, startup log rotation and
`status`/start/stop scripts that share the same environment file.

## License

No license file yet; add one before distributing.
