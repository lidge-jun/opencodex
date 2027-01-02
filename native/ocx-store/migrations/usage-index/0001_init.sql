-- Unified derived index schema 1 for usage filter & routing history queries.
-- Pre-bulk DDL ends before the post-bulk secondary index section marker.

CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_providers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS usage_models (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS usage_strings (
  id INTEGER PRIMARY KEY,
  value TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS usage_rows (
  byte_offset INTEGER PRIMARY KEY,
  is_filter_row INTEGER NOT NULL DEFAULT 0,
  is_history_primary INTEGER NOT NULL DEFAULT 0,
  byte_length INTEGER NOT NULL,
  line_hash INTEGER NOT NULL,
  request_id TEXT,
  timestamp INTEGER,
  norm_api_key_id INTEGER,
  client_id INTEGER,
  norm_surface_id INTEGER,
  admission_kind_id INTEGER,
  unattributable INTEGER NOT NULL DEFAULT 0,
  provider_id INTEGER,
  model_id INTEGER,
  requested_model_id INTEGER,
  status INTEGER,
  duration_ms INTEGER,
  first_output_ms INTEGER,
  classifier_stage TEXT,
  raw_surface_id INTEGER,
  inbound_protocol_id INTEGER,
  raw_api_key_id INTEGER,
  conversation_id INTEGER,
  profile_id INTEGER,
  profile_revision_id INTEGER,
  usage_status_id INTEGER,
  terminal_status_id INTEGER,
  close_reason_id INTEGER,
  attempt_count INTEGER NOT NULL DEFAULT 1,
  sent_upstream INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS usage_attributions (
  byte_offset INTEGER NOT NULL,
  provider_id INTEGER NOT NULL,
  model_id INTEGER NOT NULL,
  PRIMARY KEY (byte_offset, provider_id, model_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS usage_attempts (
  byte_offset INTEGER NOT NULL,
  ordinal INTEGER NOT NULL,
  provider_id INTEGER NOT NULL,
  model_id INTEGER NOT NULL,
  timestamp INTEGER NOT NULL,
  status INTEGER,
  duration_ms INTEGER,
  sent INTEGER NOT NULL,
  final_send INTEGER NOT NULL,
  PRIMARY KEY (byte_offset, ordinal)
) WITHOUT ROWID;

CREATE UNIQUE INDEX IF NOT EXISTS usage_row_request
  ON usage_rows(request_id)
  WHERE request_id IS NOT NULL;

-- POST_BULK_INDEXES

CREATE INDEX IF NOT EXISTS idx_usage_rows_filter_window
  ON usage_rows(byte_offset, timestamp)
  WHERE is_filter_row = 1;

CREATE INDEX IF NOT EXISTS idx_usage_rows_filter_key
  ON usage_rows(norm_api_key_id, byte_offset)
  WHERE is_filter_row = 1;

CREATE INDEX IF NOT EXISTS idx_usage_rows_filter_client
  ON usage_rows(client_id, byte_offset, norm_surface_id)
  WHERE is_filter_row = 1;

CREATE INDEX IF NOT EXISTS idx_usage_rows_filter_admission
  ON usage_rows(admission_kind_id, byte_offset, norm_api_key_id)
  WHERE is_filter_row = 1;

CREATE INDEX IF NOT EXISTS idx_usage_rows_filter_unattributable
  ON usage_rows(byte_offset)
  WHERE is_filter_row = 1 AND unattributable = 1;

CREATE INDEX IF NOT EXISTS idx_usage_attr_provider_model
  ON usage_attributions(provider_id, model_id, byte_offset);

CREATE INDEX IF NOT EXISTS idx_usage_attr_provider_offset
  ON usage_attributions(provider_id, byte_offset, model_id);

CREATE INDEX IF NOT EXISTS idx_usage_attr_model_offset
  ON usage_attributions(model_id, byte_offset, provider_id);

CREATE INDEX IF NOT EXISTS idx_usage_history_ts
  ON usage_rows(timestamp)
  WHERE is_history_primary = 1;

CREATE INDEX IF NOT EXISTS idx_usage_history_provider
  ON usage_rows(provider_id, timestamp)
  WHERE is_history_primary = 1;

CREATE INDEX IF NOT EXISTS idx_usage_history_target
  ON usage_rows(provider_id, model_id, timestamp)
  WHERE is_history_primary = 1;

CREATE INDEX IF NOT EXISTS idx_usage_history_model
  ON usage_rows(model_id, timestamp)
  WHERE is_history_primary = 1;

CREATE INDEX IF NOT EXISTS idx_usage_history_requested_model
  ON usage_rows(requested_model_id, timestamp)
  WHERE is_history_primary = 1 AND requested_model_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_usage_history_status
  ON usage_rows(status, timestamp)
  WHERE is_history_primary = 1;

CREATE INDEX IF NOT EXISTS idx_usage_history_classifier_stage
  ON usage_rows(classifier_stage, timestamp)
  WHERE is_history_primary = 1 AND classifier_stage IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_usage_history_conversation
  ON usage_rows(conversation_id, timestamp)
  WHERE is_history_primary = 1 AND conversation_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_usage_history_api_key
  ON usage_rows(raw_api_key_id, timestamp)
  WHERE is_history_primary = 1 AND raw_api_key_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_usage_history_profile
  ON usage_rows(profile_id, timestamp)
  WHERE is_history_primary = 1 AND profile_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_usage_attempts_target
  ON usage_attempts(provider_id, model_id, timestamp);
