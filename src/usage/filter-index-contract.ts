/**
 * Contract for the filtered-usage SQLite projection.
 *
 * `filter-index.ts` still ingests and reads the ledger. This file owns the
 * schema, the error types, and the snapshot a caller is allowed to see.
 */
import type { UsageLogRevision } from "./log";
import type { UsageSourceFilter } from "./source-filter";
import type { UsageTimeWindow } from "./time-range";
import type { UsageLedgerScanResult } from "./ledger-scanner";

/**
 * Bumped to 5 when the candidate indexes moved `byte_offset` ahead of every other ordered column.
 * The shape of `usage_rows` is unchanged, but a version 4 projection carries indexes that cannot
 * deliver the pager's order; the derived tables are recreated and rebuilt from the ledger rather
 * than migrated, so no stale index survives to re-introduce the per-page sort.
 *
 * Bumped to 6 when the client roster gained `t3code` and `goat`. Rows store the normalized client
 * label, and a binary that does not know a label stores `unknown`, so a projection written under a
 * different roster can hide rows from a client filter. Any version mismatch rebuilds, in both
 * directions, so a downgrade and a later upgrade each start from the ledger. Change the roster,
 * bump this.
 * Version 7 adds Orca to the roster.
 */
export const USAGE_FILTER_INDEX_SCHEMA_VERSION = 7;
export const USAGE_FILTER_INDEX_DB_FILENAME = "usage-filter-index.sqlite";

export function usageFilterIndexPath(configDir: string): string {
  return `${configDir.replace(/[\\/]+$/, "")}/${USAGE_FILTER_INDEX_DB_FILENAME}`;
}

/** Rows per SQLite transaction during ingest; also the peak pending-row allocation. */
export const USAGE_FILTER_INDEX_INSERT_BATCH = 500;
export const META_TABLE = "usage_filter_index_meta";
export const MAX_REFRESH_ATTEMPTS = 3;
// SQLite's busy handler blocks the thread, so the wait stays short and contention is retried
// asynchronously instead of parking the event loop behind another writer. A single ingest batch
// or publish holds the write lock for a few milliseconds.
export const SQLITE_BUSY_TIMEOUT_MS = 250;
/** Bound on the WAL kept between checkpoints; it is truncated to empty on the last close. */
export const RETAINED_WAL_LIMIT_BYTES = 4 * 1024 * 1024;
export const BATCH_BUSY_RETRIES = 3;
export const BATCH_BUSY_RETRY_MS = 5;
// Contention is retried briefly and then degrades to the streaming read, which answers the same
// request from the ledger. A longer wait only holds a dashboard request (and, through SQLite's
// synchronous busy timeout, the event loop) behind another writer.
export const BUSY_RETRY_DELAYS_MS = [10, 25, 50] as const;
// A rebuild-required error resolves as soon as the competing publish settles, so it retries on
// the original short schedule instead of parking behind the long busy backoff.
export const REBUILD_RETRY_DELAYS_MS = [10, 25, 50] as const;

/**
 * The candidate tables and their indexes.
 *
 * Every candidate branch pages in ascending `byte_offset` with `byte_offset > cursor`, so the
 * ordered column must follow each equality prefix with nothing ordered-by-varying in between. A
 * `(generation, timestamp, byte_offset)` index cannot satisfy that order without sorting the whole
 * candidate range on every page, which made a deep page cost seconds instead of the streaming
 * scan's fraction of one. The window filter is therefore a residual predicate over
 * `idx_usage_rows_window`, whose monotonic cursor makes the scan one amortized pass. The same rule
 * is why `idx_usage_attr_provider_offset` and `idx_usage_attr_model_offset` exist: a lone provider
 * or model equality, like a lone client equality, still has to deliver `byte_offset` in order.
 */
export const SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS ${META_TABLE} (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_rows (
  generation     TEXT NOT NULL,
  byte_offset    INTEGER NOT NULL,
  timestamp      INTEGER,
  api_key_id     TEXT,
  client         TEXT,
  surface        TEXT,
  admission_kind TEXT,
  unattributable INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (generation, byte_offset)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_usage_rows_window ON usage_rows(generation, byte_offset, timestamp);
CREATE INDEX IF NOT EXISTS idx_usage_rows_key ON usage_rows(generation, api_key_id, byte_offset);
CREATE INDEX IF NOT EXISTS idx_usage_rows_client ON usage_rows(generation, client, byte_offset, surface);
CREATE INDEX IF NOT EXISTS idx_usage_rows_admission ON usage_rows(generation, admission_kind, byte_offset, api_key_id);
CREATE INDEX IF NOT EXISTS idx_usage_rows_unattributable ON usage_rows(generation, unattributable, byte_offset);

CREATE TABLE IF NOT EXISTS usage_attributions (
  generation  TEXT NOT NULL,
  byte_offset INTEGER NOT NULL,
  provider    TEXT NOT NULL,
  model       TEXT NOT NULL,
  PRIMARY KEY (generation, byte_offset, provider, model)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_usage_attr_provider ON usage_attributions(generation, provider, model, byte_offset);
CREATE INDEX IF NOT EXISTS idx_usage_attr_provider_offset ON usage_attributions(generation, provider, byte_offset, model);
CREATE INDEX IF NOT EXISTS idx_usage_attr_model_offset ON usage_attributions(generation, model, byte_offset, provider);

CREATE TABLE IF NOT EXISTS usage_filter_index_writers (
  generation   TEXT PRIMARY KEY,
  pid          INTEGER NOT NULL,
  started_at   INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_filter_index_generations (
  generation TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);
`;

export const META_KEYS = {
  schemaVersion: "schema_version",
  generation: "generation",
  sourcePath: "source_path",
  sourceDev: "source_dev",
  sourceIno: "source_ino",
  sourceBirthtimeMs: "source_birthtime_ms",
  sourceSize: "source_size",
  sourceMtimeMs: "source_mtime_ms",
  sourceCtimeMs: "source_ctime_ms",
  indexedOffset: "indexed_offset",
  boundaryDigest: "boundary_digest",
  indexedRows: "indexed_rows",
  invalidRows: "invalid_rows",
  oversizedRows: "oversized_rows",
  minTimestamp: "min_timestamp",
  maxTimestamp: "max_timestamp",
  tornSuffix: "torn_suffix",
} as const;

/** The file at the index path is not this projection. It is left untouched. */
export class UsageFilterIndexForeignError extends Error {
  constructor() {
    super("usage filter index path holds a file this projection does not own");
    this.name = "UsageFilterIndexForeignError";
  }
}

/** Reading `usage.jsonl` itself failed; this is not an index problem and must not be hidden. */
export class UsageFilterIndexSourceError extends Error {
  constructor(readonly sourceError: unknown) {
    super("usage ledger could not be read for the filtered usage index");
    this.name = "UsageFilterIndexSourceError";
  }
}

/** The config directory changed while a refresh was running; the projection must not mix homes. */
export class UsageFilterIndexHomeChangedError extends Error {
  constructor() {
    super("usage filter index home changed during a refresh");
    this.name = "UsageFilterIndexHomeChangedError";
  }
}

/**
 * A candidate page could not be read from the index after the reader was handed out. The
 * projection cannot serve this query, so the caller streams the ledger instead of failing.
 */
export class UsageFilterIndexPageError extends Error {
  constructor(readonly pageError: unknown) {
    super("usage filter index candidate page could not be read");
    this.name = "UsageFilterIndexPageError";
  }
}

/**
 * A retained filtered projection read this generation. A full rebuild replaces every offset,
 * so a projection from an older generation must be discarded even when the file identity and
 * size are unchanged.
 */
export interface UsageFilterIndexSnapshot {
  revision: UsageLogRevision | null;
  identityKey: string;
  generation: string;
  indexedOffset: number;
  processedThroughDigest: string;
  indexedRows: number;
  /** Whole-ledger diagnostics, monotonic across appends and reset by a rebuild. */
  invalidRows: number;
  oversizedRows: number;
  /** Whether the last counted diagnostic row was an uncommitted suffix. */
  tornSuffix?: "none" | "invalid" | "oversized" | "unknown";
  minTimestamp: number | null;
  maxTimestamp: number | null;
  /** Full-file ingest passes this process has run for this home; the initial build counts. */
  ingestPasses: number;
  /** Rows this call ingested; a rebuild reports every row. */
  ingestedRows: number;
}

export interface UsageFilterIndexQuery {
  provider: string | null;
  model: string | null;
  apiKeyId: string | null;
  sourceFilter?: UsageSourceFilter;
  configuredApiKeyIds?: readonly string[];
  window?: UsageTimeWindow;
  /** Inclusive lower bound: the byte after the last row already folded in. */
  afterOffset?: number;
}

export interface UsageFilterCandidateRead {
  snapshot: UsageFilterIndexSnapshot;
  /** Number of candidates returned by pages consumed so far. */
  candidateRows: number;
  /** Returns the next bounded page of ascending row-start offsets. */
  nextPage(): number[];
  /**
   * Closes the database handle. Pages are not read from one long snapshot: each `nextPage()`
   * re-checks schema and generation inside its own short transaction.
   */
  close(): void;
}

/**
 * Counts a caller can assert on.
 *
 * `candidateRows` is the number of ledger rows this query selected and normalized -- not the
 * number of SQL index entries SQLite examined. For a selective filter it is far below
 * `totalRows`; for a nonselective one it is every row in scope, which is inherent.
 */
export interface UsageFilterQueryStats {
  totalRows: number;
  /** Rows selected for this call; an append selects only the rows after its retained cursor. */
  candidateRows: number;
  /** Whether those rows are the whole candidate set or only the appended suffix. */
  scope: "rebuild" | "append" | "unchanged";
  ingestedRows: number;
  ingestPasses: number;
}

export interface UsageFilterIndexTestHooks {
  /**
   * Runs after a rebuild has staged its rows and before the publish transaction. Throwing
   * simulates a crash at that boundary; the hook also lets a test publish from a second
   * connection to exercise the generation fence.
   */
  beforePublish?: (info: {
    dbPath: string;
    stagedGeneration: string;
    publishedGeneration: string;
  }) => void | Promise<void>;
  /** Runs after a publish committed, before the caller reads the projection. */
  afterPublish?: (info: { dbPath: string; generation: string }) => void | Promise<void>;
  /** Runs after a staging generation registered its lease, before its first row. */
  afterStagingRegistered?: (info: { dbPath: string; generation: string }) => void | Promise<void>;
  /** Runs inside the staging transaction, between the registry and lease writes. */
  betweenStagingWrites?: (info: { dbPath: string; generation: string }) => void;
  /** Runs after a reclamation pre-check, before its write transaction takes the lock. */
  betweenReclaimCheckAndLock?: (info: { dbPath: string; candidates: string[] }) => void;
  /** Runs after a refresh, before the candidate select reads the projection. */
  afterRefresh?: (info: { dbPath: string }) => void;
  /** Runs inside the health inspection, after it read the meta and before it checks the rows. */
  afterHealthMetaRead?: (info: { dbPath: string; generation: string }) => void;
  /** Runs after a drifted-device boundary digest check passed, before post-read live identity revalidation. */
  afterDriftedBoundaryRead?: (info: { path: string }) => void;
  /** Runs when a read met another writer's lock, before its back-off and retry. */
  beforeBusyRetry?: (info: { dbPath: string; attempt: number }) => void;
  /**
   * Runs instead of the real back-off before a retry, with the delay the caller would use.
   * Returning `true` means the hook supplied the wait; a test can then advance its own clock
   * instead of racing a real timer. Returning nothing keeps the production delay.
   */
  beforeRetryDelay?: (info: { dbPath: string; attempt: number; delayMs: number }) => boolean | void;
}

export interface IndexMeta {
  schemaVersion: number;
  generation: string;
  revision: UsageLogRevision | null;
  indexedOffset: number;
  digest: string;
  indexedRows: number;
  invalidRows: number;
  oversizedRows: number;
  minTimestamp: number | null;
  maxTimestamp: number | null;
  /**
   * Which diagnostic, if any, counts the unterminated suffix after `indexedOffset`. An append
   * re-reads that suffix, so it replaces this part of the counts instead of adding to it.
   * `unknown` is a projection written before this was recorded.
   */
  tornSuffix: UsageLedgerScanResult["tornSuffix"] | "unknown";
}
