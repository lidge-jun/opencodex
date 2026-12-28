/**
 * Schema contract for the derived request-history index (RI-02).
 *
 * `usage.jsonl` remains the canonical append-only evidence ledger;
 * `routing-history.sqlite` is a disposable, rebuildable query projection
 * (ADR-1/ADR-8 in devlog/_fin/260804_router_intelligence/000_master_plan.md).
 */

// Version 2 rebuilds the derived projection so old raw requested-model selectors
// are replaced by the bounded encoding already used by canonical JSONL reads.
// Version 3 ordered the conversation, API-key and profile indexes by page order (#9103).
// Version 4 stops copying the ledger: a row keeps the byte span of its line instead of the line,
// and repeated strings are stored once in `history_names`. The tables have new names, so an older
// binary that runs its own DDL on this file before checking the version creates empty tables
// instead of indexing these rows on its serving thread.
// Version 5 projects classifier stages for filtering before cursor pagination.
export const HISTORY_SCHEMA_VERSION = 5;
export const HISTORY_DB_FILENAME = "routing-history.sqlite";

export const HISTORY_META_KEYS = {
  schemaVersion: "schema_version",
  sourcePath: "source_path",
  sourceDev: "source_dev",
  sourceIno: "source_ino",
  sourceBirthtimeMs: "source_birthtime_ms",
  sourceSize: "source_size",
  sourceMtimeMs: "source_mtime_ms",
  indexedOffset: "indexed_offset",
  indexedRows: "indexed_rows",
  builtAtMs: "built_at_ms",
  lastError: "last_error",
  /** UTC day number of the newest read, written at most once a day. */
  lastReadDay: "last_read_day",
} as const;

/**
 * `*_ref` columns point into `history_names`. `byte_offset` and `byte_length` span the row's ledger
 * line without its LF, and `line_hash` is the hash of those bytes. `sent_upstream` is 0 for a request that never reached any target, and
 * `history_attempts` holds the attempts of rows that made more than one, so health scoring needs
 * no ledger read.
 */
export const HISTORY_TABLE_DDL = `
CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS history_names (
  id    INTEGER PRIMARY KEY,
  value TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS history_rows (
  byte_offset          INTEGER PRIMARY KEY,
  byte_length          INTEGER NOT NULL,
  line_hash            INTEGER NOT NULL,
  request_id           TEXT NOT NULL,
  timestamp            INTEGER NOT NULL,
  provider_ref         INTEGER NOT NULL,
  model_ref            INTEGER NOT NULL,
  requested_model_ref  INTEGER,
  status               INTEGER NOT NULL,
  classifier_stage     TEXT,
  surface_ref          INTEGER,
  inbound_protocol_ref INTEGER,
  api_key_ref          INTEGER,
  conversation_ref     INTEGER,
  profile_ref          INTEGER,
  profile_revision_ref INTEGER,
  duration_ms          INTEGER NOT NULL,
  first_output_ms      INTEGER,
  usage_status_ref     INTEGER,
  terminal_status_ref  INTEGER,
  close_reason_ref     INTEGER,
  attempt_count        INTEGER NOT NULL DEFAULT 1,
  sent_upstream        INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS history_attempts (
  byte_offset  INTEGER NOT NULL,
  ordinal      INTEGER NOT NULL,
  provider_ref INTEGER NOT NULL,
  model_ref    INTEGER NOT NULL,
  timestamp    INTEGER NOT NULL,
  status       INTEGER,
  duration_ms  INTEGER,
  sent         INTEGER NOT NULL,
  final_send   INTEGER NOT NULL,
  PRIMARY KEY (byte_offset, ordinal)
) WITHOUT ROWID;

CREATE UNIQUE INDEX IF NOT EXISTS idx_history_request_id ON history_rows(request_id);
`;

/** Every index ends in timestamp and, implicitly, byte_offset: the page order. */
export const HISTORY_INDEX_DDL = `
CREATE INDEX IF NOT EXISTS idx_history_ts ON history_rows(timestamp);
CREATE INDEX IF NOT EXISTS idx_history_provider ON history_rows(provider_ref, timestamp);
CREATE INDEX IF NOT EXISTS idx_history_target ON history_rows(provider_ref, model_ref, timestamp);
CREATE INDEX IF NOT EXISTS idx_history_model ON history_rows(model_ref, timestamp);
CREATE INDEX IF NOT EXISTS idx_history_requested_model ON history_rows(requested_model_ref, timestamp);
CREATE INDEX IF NOT EXISTS idx_history_status ON history_rows(status, timestamp);
CREATE INDEX IF NOT EXISTS idx_history_classifier_stage ON history_rows(classifier_stage, timestamp) WHERE classifier_stage IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_history_conversation ON history_rows(conversation_ref, timestamp) WHERE conversation_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_history_api_key ON history_rows(api_key_ref, timestamp) WHERE api_key_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_history_profile ON history_rows(profile_ref, timestamp) WHERE profile_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_history_attempt_target ON history_attempts(provider_ref, model_ref, timestamp);
`;

export const HISTORY_DDL = HISTORY_TABLE_DDL + HISTORY_INDEX_DDL;

export function historyIndexPath(configDir: string): string {
  return `${configDir.replace(/[\\/]+$/, "")}/${HISTORY_DB_FILENAME}`;
}
