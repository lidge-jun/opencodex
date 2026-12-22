/** Writes a request-history index the way OpenCodex 2.100.30 did (format 3), for upgrade tests. */
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { currentUsageLogRevision } from "../../src/usage/log";

export const FORMAT_3_DDL = `
CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS requests (
  request_id TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
  requested_model TEXT, status INTEGER NOT NULL, surface TEXT, inbound_protocol TEXT, api_key_id TEXT,
  conversation_id TEXT, route_kind TEXT, profile_id TEXT, profile_revision TEXT, fallback INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL, first_output_ms INTEGER, usage_status TEXT, usage_json TEXT, total_tokens INTEGER,
  error_code TEXT, terminal_status TEXT, close_reason TEXT, attempt_count INTEGER NOT NULL DEFAULT 1,
  decision_json TEXT, row_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_requests_ts ON requests(timestamp DESC, request_id DESC);
CREATE INDEX IF NOT EXISTS idx_requests_provider ON requests(provider);
CREATE INDEX IF NOT EXISTS idx_requests_status ON requests(status);
`;

/** Index every current ledger row into `path` and record the ledger as its source. */
export function writeFormat3Index(path: string): void {
  const revision = currentUsageLogRevision()!;
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(FORMAT_3_DDL);
  const insert = db.prepare("INSERT INTO requests (request_id, timestamp, provider, model, status, duration_ms, row_json) VALUES (?, ?, ?, ?, ?, ?, ?)");
  let rows = 0;
  for (const line of readFileSync(revision.path, "utf8").split("\n").filter(Boolean)) {
    const row = JSON.parse(line) as { requestId: string; timestamp: number; provider: string; model: string; status: number; durationMs: number };
    insert.run(row.requestId, row.timestamp, row.provider, row.model, row.status, row.durationMs, line);
    rows += 1;
  }
  insert.finalize();
  const meta = db.prepare("INSERT INTO schema_meta (key, value) VALUES (?, ?)");
  for (const [key, value] of Object.entries({
    schema_version: 3, source_path: revision.path, source_dev: revision.dev, source_ino: revision.ino,
    source_birthtime_ms: revision.birthtimeMs, source_size: revision.size, source_mtime_ms: revision.mtimeMs,
    indexed_offset: revision.size, indexed_rows: rows, built_at_ms: Date.now(), last_error: "",
  })) meta.run(key, String(value));
  meta.finalize();
  db.close();
}
