-- Initial schema for the transcription bot.
-- Timestamps are ISO-8601 UTC strings; usage days are local (Asia/Riyadh by default).

CREATE TABLE users (
  id             INTEGER PRIMARY KEY,
  username       TEXT,
  first_name     TEXT,
  language       TEXT NOT NULL DEFAULT 'ar' CHECK (language IN ('ar', 'en')),
  is_admin       INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0, 1)),
  is_banned      INTEGER NOT NULL DEFAULT 0 CHECK (is_banned IN (0, 1)),
  free_used      INTEGER NOT NULL DEFAULT 0 CHECK (free_used >= 0),
  is_vip         INTEGER NOT NULL DEFAULT 0 CHECK (is_vip IN (0, 1)),
  daily_minutes  INTEGER CHECK (daily_minutes IS NULL OR daily_minutes >= 0),
  output_format  TEXT NOT NULL DEFAULT 'text' CHECK (output_format IN ('text', 'txt', 'json', 'sql', 'srt', 'vtt')),
  muted_until    INTEGER,
  created_at     TEXT NOT NULL,
  last_seen_at   TEXT NOT NULL
);

CREATE INDEX idx_users_username ON users (username);
CREATE INDEX idx_users_last_seen ON users (last_seen_at);
CREATE INDEX idx_users_banned ON users (is_banned);

CREATE TABLE admins (
  user_id    INTEGER PRIMARY KEY,
  added_by   INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE channels (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id         TEXT NOT NULL UNIQUE,
  username        TEXT,
  title           TEXT,
  invite_link     TEXT,
  enabled         INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  require_all     INTEGER NOT NULL DEFAULT 0 CHECK (require_all IN (0, 1)),
  last_error      TEXT,
  last_checked_at TEXT,
  created_at      TEXT NOT NULL
);

CREATE INDEX idx_channels_enabled ON channels (enabled);

CREATE TABLE jobs (
  id               TEXT PRIMARY KEY,
  user_id          INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  chat_id          INTEGER NOT NULL,
  message_id       INTEGER,
  status           TEXT NOT NULL DEFAULT 'queued'
                   CHECK (status IN ('queued', 'processing', 'done', 'failed', 'cancelled')),
  stage            TEXT,
  file_unique_id   TEXT,
  file_id          TEXT,
  file_name        TEXT,
  mime_type        TEXT,
  size_bytes       INTEGER,
  duration_sec     REAL,
  output_format    TEXT NOT NULL DEFAULT 'text',
  progress         INTEGER NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  priority         INTEGER NOT NULL DEFAULT 0,
  attempts         INTEGER NOT NULL DEFAULT 0,
  error_code       TEXT,
  error_detail     TEXT,
  cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0, 1)),
  cache_hit        INTEGER NOT NULL DEFAULT 0 CHECK (cache_hit IN (0, 1)),
  model            TEXT,
  speed            REAL,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  started_at       TEXT,
  finished_at      TEXT
);

CREATE INDEX idx_jobs_user_status ON jobs (user_id, status);
CREATE INDEX idx_jobs_status_updated ON jobs (status, updated_at);
CREATE INDEX idx_jobs_file_unique ON jobs (file_unique_id);
CREATE INDEX idx_jobs_created ON jobs (created_at);

CREATE TABLE usage_daily (
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  day     TEXT NOT NULL,
  seconds REAL NOT NULL DEFAULT 0 CHECK (seconds >= 0),
  jobs    INTEGER NOT NULL DEFAULT 0 CHECK (jobs >= 0),
  PRIMARY KEY (user_id, day)
);

CREATE INDEX idx_usage_day ON usage_daily (day);

CREATE TABLE results (
  file_unique_id TEXT NOT NULL,
  user_id        INTEGER NOT NULL,
  job_id         TEXT NOT NULL,
  payload_json   TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  expires_at     TEXT NOT NULL,
  PRIMARY KEY (file_unique_id, user_id)
);

CREATE INDEX idx_results_expires ON results (expires_at);
CREATE INDEX idx_results_job ON results (job_id);

CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE audit_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id   INTEGER,
  action     TEXT NOT NULL,
  target     TEXT,
  details    TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_audit_created ON audit_log (created_at);
CREATE INDEX idx_audit_actor ON audit_log (actor_id);

CREATE TABLE subscription_cache (
  user_id    INTEGER NOT NULL,
  channel_id INTEGER NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
  ok         INTEGER NOT NULL CHECK (ok IN (0, 1)),
  error      TEXT,
  checked_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, channel_id)
);

CREATE INDEX idx_subscription_cache_checked ON subscription_cache (checked_at);

CREATE TABLE broadcasts (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id          INTEGER NOT NULL,
  source_chat_id    INTEGER NOT NULL,
  source_message_id INTEGER NOT NULL,
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'running', 'done', 'failed', 'cancelled')),
  total             INTEGER NOT NULL DEFAULT 0,
  sent              INTEGER NOT NULL DEFAULT 0,
  failed            INTEGER NOT NULL DEFAULT 0,
  cursor_user_id    INTEGER NOT NULL DEFAULT 0,
  error             TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  finished_at       TEXT
);

CREATE INDEX idx_broadcasts_status ON broadcasts (status, id);

CREATE TABLE broadcast_failures (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  broadcast_id  INTEGER NOT NULL REFERENCES broadcasts (id) ON DELETE CASCADE,
  user_id       INTEGER NOT NULL,
  error         TEXT,
  created_at    TEXT NOT NULL
);

CREATE INDEX idx_broadcast_failures_broadcast ON broadcast_failures (broadcast_id);

CREATE TABLE rate_violations (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL,
  kind       TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_rate_violations_user_time ON rate_violations (user_id, created_at);
