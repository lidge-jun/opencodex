-- Additive ocx.db schema version 2: Hub items and client target ownership tracking.
-- All tables are STRICT and store zero plaintext credentials or secrets.

CREATE TABLE IF NOT EXISTS hub_item (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  spec_json TEXT NOT NULL,
  secret_refs_json TEXT NOT NULL DEFAULT '[]',
  content_sha256 TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  updated_by_engine TEXT NOT NULL,
  UNIQUE (kind, name)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_hub_item_kind
  ON hub_item (kind, name);

CREATE TABLE IF NOT EXISTS hub_target (
  item_id TEXT NOT NULL REFERENCES hub_item(id) ON DELETE RESTRICT,
  client_id TEXT NOT NULL,
  profile_id TEXT NOT NULL DEFAULT 'default',
  target_path TEXT NOT NULL,
  target_key TEXT NOT NULL,
  desired_enabled INTEGER NOT NULL DEFAULT 1 CHECK (desired_enabled IN (0, 1)),
  state TEXT NOT NULL DEFAULT 'absent' CHECK (
    state IN ('absent', 'applied', 'drifted', 'foreign', 'shadowed', 'recovering', 'unsupported')
  ),
  written_sha256 TEXT,
  observed_sha256 TEXT,
  fence_marker TEXT,
  shadowed_by_path TEXT,
  last_plan_fingerprint TEXT,
  last_error TEXT,
  applied_at_ms INTEGER,
  updated_at_ms INTEGER NOT NULL,
  updated_by_engine TEXT NOT NULL,
  PRIMARY KEY (item_id, client_id, profile_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_hub_target_client_state
  ON hub_target (client_id, state);

CREATE INDEX IF NOT EXISTS idx_hub_target_path
  ON hub_target (target_path, target_key);
