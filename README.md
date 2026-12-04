# Personal Proxy Management Platform

A self-hosted proxy platform for Termux/Android (and any Node.js host), built in
phases. Phase 0 was inspection and planning; **Phase 1 (foundation) is complete**.

The proxy still works exactly as before, but it now runs inside a two-process
architecture with a control plane, SQLite persistence, IPC, structured logging
and a test suite.

## Status

| Phase | Scope | Status |
|---|---|---|
| 0 | Inspection, threat model, architecture plan | ✅ done |
| 1 | Foundation: config, DB/migrations, logging, process split, IPC, tests | ✅ **done** |
| 2 | Users, per-user auth, admin sessions | next |
| 3 | Destination policy: SSRF/private-IP/port rules, limits, bans | planned |
| 4 | SOCKS5 engine | planned |
| 5 | Live monitoring and bandwidth | planned |
| 6 | Dashboard UI | planned |
| 7 | History, analytics, retention, backups | planned |
| 8 | Security hardening, audit UI, dashboard TLS | planned |
| 9 | Termux deployment (boot, wake lock, supervisor) | planned |

Not implemented yet: SOCKS5, user accounts, dashboard login, analytics. Do not
assume otherwise.

## Architecture

```
supervisor
├─ controld   dashboard + API + SQLite (owns the database)
└─ proxyd     HTTP/HTTPS proxy engine (no database access)

controld ◄── unix socket (run/control.sock) ──► proxyd
              token auth · 1 s snapshots · commands
```

Why two processes:

- `node:sqlite` is synchronous. Keeping it out of the proxy process means a slow
  query can never stall a tunnel.
- Restarting the dashboard cannot drop proxy connections.
- If `controld` stops, `proxyd` keeps serving with its last config; metrics are
  dropped rather than buffered without bound.

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the IPC protocol, data
flow and module responsibilities.

## Requirements

- **Node.js >= 24** (`node:sqlite`, `node:test`, built-in fetch).
- No native compilation: `express`, `helmet` and `pino` are pure JavaScript.
- Termux/Android is supported; ports must be **>= 1024** without root.

## Install and test

```bash
cd ~/proxy-server
npm install
npm test          # 28 unit + integration tests
```

## Run

### Legacy single-process proxy

```bash
node server.js
# PORT=8080 HOST=127.0.0.1 PROXY_AUTH=user:pass node server.js
```

`server.js` is now a thin wrapper around `src/proxy/http-legacy.js`. `PORT`,
`HOST` and `PROXY_AUTH` behave as before.

### Full platform

```bash
npm run migrate            # create/upgrade data/proxy.db
npm run start:platform     # supervisor in the foreground (Ctrl+C stops both)
npm run status             # ask the control plane for JSON status
```

Or in the background:

```bash
scripts/start.sh
scripts/stop.sh
```

| Service | Default address |
|---|---|
| HTTP/HTTPS proxy | `127.0.0.1:8080` |
| Dashboard / API | `127.0.0.1:8081` |
| SOCKS5 | disabled (Phase 4) |

Use the proxy:

```bash
curl -x http://127.0.0.1:8080 https://example.com/
```

Dashboard: <http://127.0.0.1:8081/> — Phase 1 placeholder showing live status.

## Configuration

Precedence: built-in defaults → `config/default.json` → environment variables.
Unknown keys are rejected so typos fail loudly.

| Variable | Default | Purpose |
|---|---|---|
| `PORT` / `PROXY_HTTP_PORT` | `8080` | HTTP proxy port |
| `HOST` / `PROXY_HTTP_HOST` | `127.0.0.1` | HTTP proxy bind address |
| `PROXY_AUTH` | *(empty)* | Temporary shared Basic-auth credential |
| `PROXY_HTTP_IDLE_TIMEOUT_MS` | `30000` | Tunnel/upstream inactivity timeout |
| `PROXY_HTTP_CONNECT_TIMEOUT_MS` | `10000` | Upstream connect timeout |
| `CONTROL_PORT` | `8081` | Dashboard/API port |
| `CONTROL_HOST` | `127.0.0.1` | Dashboard bind address (loopback only for now) |
| `DB_PATH` | `data/proxy.db` | SQLite file |
| `LOG_LEVEL` | `info` | `fatal…trace` or `silent` |
| `LOG_FILE` | *(empty)* | Also append JSON logs to a file |
| `ALLOW_LAN` | `false` | Permit non-loopback proxy binding |
| `ALLOW_OPEN_PROXY` | `false` | Explicitly allow LAN binding without auth (dangerous) |

### Startup safety guards

The process **refuses to start** when:

- the proxy binds a non-loopback address without `ALLOW_LAN=true`;
- LAN binding has no `PROXY_AUTH` (unless `ALLOW_OPEN_PROXY=true`);
- the dashboard binds anything other than loopback (no admin auth yet);
- SOCKS5 is enabled on a non-loopback address (no SOCKS5 auth yet).

This is deliberate: an accidentally open proxy is worse than a failed start.

## HTTP API

| Endpoint | Description |
|---|---|
| `GET /healthz` | Liveness probe |
| `GET /api/status` | Version, DB health, proxy connection state, live counts |

The dashboard has **no authentication in Phase 1** and is therefore restricted
to loopback by configuration. Do not expose it to the LAN yet.

## Tests

`npm test` runs with the built-in `node:test` runner:

- config precedence, validation and security guards;
- log redaction (credentials, cookies, tokens);
- host:port parser including the historical `CONNECT host:99999` crash vector;
- migrations (idempotent, checksum drift detection, WAL);
- online backup and restore;
- HTTP forwarding, auth (`407`/`200`), CONNECT tunneling, invalid CONNECT ports;
- control plane health/status, IPC token auth and proxy snapshots.

## Termux notes

- Run `termux-wake-lock` before starting the platform in the background.
- Disable battery optimization for Termux; Android may still kill background
  processes.
- Ports below 1024 need root; the defaults avoid that.
- `node:sqlite` ships inside Node — no `node-gyp`, no `better-sqlite3` build.
- Termux:Boot integration and service scripts are Phase 9.

## Project layout

```
server.js                 legacy-compatible entrypoint
src/index.js              proxyd | controld | supervisor | migrate | status
src/proxy/                HTTP/CONNECT engine, registry, parser
src/control/              Express control plane + unix-socket IPC
src/db/                   node:sqlite connection, migrations, backup
src/config/               config loader
src/logging/              pino logger with redaction
src/dashboard/public/     Phase 1 placeholder UI
scripts/                  supervisor, start/stop
tests/                    unit + integration tests
```

## Roadmap

Phase 2 adds per-user credentials and admin sessions. Phase 3 adds destination
validation (SSRF/private-IP/port policy), limits and bans. SOCKS5 follows in
Phase 4, then monitoring, dashboard, analytics, hardening and Termux deployment.

## License

No license file yet; add one before distributing.
