-- Single SQL source of truth for ocx.db schema version 1.
-- All tables are STRICT and store zero credentials or secrets.

PRAGMA application_id = 1329813572;

CREATE TABLE IF NOT EXISTS ocx_meta (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS schema_migration (
  version INTEGER PRIMARY KEY NOT NULL CHECK (version >= 1),
  name TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL,
  applied_at_ms INTEGER NOT NULL,
  applied_by_engine TEXT NOT NULL,
  app_version TEXT NOT NULL,
  backup_path TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS store_state (
  store_id TEXT PRIMARY KEY NOT NULL,
  phase TEXT NOT NULL DEFAULT 'legacy' CHECK (phase IN ('legacy', 'shadow', 'dual_write', 'sqlite_primary', 'sqlite_only')),
  format_version INTEGER NOT NULL CHECK (format_version >= 1),
  min_reader_version INTEGER NOT NULL CHECK (min_reader_version >= 1),
  generation INTEGER NOT NULL DEFAULT 0 CHECK (generation >= 0),
  legacy_sha256 TEXT,
  sqlite_sha256 TEXT,
  updated_at_ms INTEGER NOT NULL,
  updated_by_engine TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS store_file (
  store_id TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  byte_len INTEGER NOT NULL CHECK (byte_len >= 0),
  mtime_ms INTEGER NOT NULL,
  observed_at_ms INTEGER NOT NULL,
  PRIMARY KEY (store_id, rel_path)
) STRICT;

CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  topic TEXT NOT NULL,
  dedupe_key TEXT,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'done', 'dead')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  last_error TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS idx_outbox_status_available
  ON outbox (status, available_at_ms, id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_outbox_pending_dedupe
  ON outbox (topic, dedupe_key)
  WHERE dedupe_key IS NOT NULL AND status IN ('pending', 'processing');

CREATE TABLE IF NOT EXISTS store_conflict (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id TEXT NOT NULL,
  entity_key TEXT NOT NULL,
  conflict_kind TEXT NOT NULL,
  expected_generation INTEGER,
  observed_generation INTEGER,
  local_sha256 TEXT,
  remote_sha256 TEXT,
  detail_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  detected_at_ms INTEGER NOT NULL,
  resolved_at_ms INTEGER
) STRICT;

CREATE INDEX IF NOT EXISTS idx_store_conflict_open
  ON store_conflict (store_id, status, detected_at_ms);

CREATE TABLE IF NOT EXISTS cache_doc (
  namespace TEXT NOT NULL,
  doc_key TEXT NOT NULL,
  content_json TEXT NOT NULL,
  etag TEXT,
  expires_at_ms INTEGER,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (namespace, doc_key)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_cache_doc_expires
  ON cache_doc (expires_at_ms)
  WHERE expires_at_ms IS NOT NULL;

CREATE TABLE IF NOT EXISTS state_doc (
  store_id TEXT NOT NULL,
  doc_key TEXT NOT NULL,
  schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
  generation INTEGER NOT NULL DEFAULT 1 CHECK (generation >= 1),
  payload_json TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  updated_by_engine TEXT NOT NULL,
  PRIMARY KEY (store_id, doc_key)
) STRICT;
