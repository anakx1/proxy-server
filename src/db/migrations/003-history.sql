-- 003-history: durable traffic samples and backup metadata.
--
-- Samples are written by controld from proxyd's IPC snapshots. Cumulative
-- byte counters are kept for diagnostics, while the delta columns are what
-- analytics queries aggregate so proxy restarts cannot produce negative
-- deltas. Per-user/per-protocol deltas and cumulative maps are stored as
-- compact JSON. The cumulative maps let a restarted controld continue from the
-- last persisted sample instead of double-counting traffic.

CREATE TABLE IF NOT EXISTS traffic_samples (
  id                       INTEGER PRIMARY KEY AUTOINCREMENT,
  ts                       INTEGER NOT NULL,
  proxy_started_at         INTEGER,
  bytes_up                 INTEGER NOT NULL,
  bytes_down               INTEGER NOT NULL,
  delta_up                 INTEGER NOT NULL,
  delta_down               INTEGER NOT NULL,
  delta_connections        INTEGER NOT NULL,
  active_connections       INTEGER NOT NULL,
  peak_connections         INTEGER NOT NULL,
  total_seen               INTEGER NOT NULL,
  delta_by_protocol_json   TEXT,
  delta_by_user_json       TEXT,
  cumulative_by_protocol_json TEXT,
  cumulative_by_user_json  TEXT
);

CREATE INDEX IF NOT EXISTS idx_traffic_samples_ts ON traffic_samples (ts);

CREATE TABLE IF NOT EXISTS backups (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  filename    TEXT NOT NULL UNIQUE,
  size_bytes  INTEGER NOT NULL,
  sha256      TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  reason      TEXT NOT NULL DEFAULT 'manual'
);

CREATE INDEX IF NOT EXISTS idx_backups_created ON backups (created_at);
