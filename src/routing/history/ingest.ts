/**
 * Ingest of canonical `usage.jsonl` rows into a request-history index file.
 *
 * Shared by the serving thread (tails, small rebuilds) and the rebuild worker
 * (large rebuilds, #6990), so both produce identical rows and meta. This
 * module imports no config or indexer state; the worker loads it on its own.
 */

import type { Database } from "bun:sqlite";
import {
  encodePersistedRequestedModel,
  usageAttemptCount,
  type PersistedUsageEntry,
  type UsageLogRevision,
} from "../../usage/log";
import { openUsageLedger, type UsageLedgerFile, type UsageLedgerStat } from "../../usage/ledger-file";
import { usageLedgerLineHash } from "../../usage/ledger-lines";
import { historyNameWriter } from "./names";
import { HISTORY_INDEX_DDL, HISTORY_META_KEYS, HISTORY_SCHEMA_VERSION, HISTORY_TABLE_DDL } from "./schema";

export const REQUEST_HISTORY_INSERT_BATCH = 500;
export const REQUEST_HISTORY_READ_CHUNK_BYTES = 64 * 1024;
// The SQLite index is a disposable projection. Complete JSONL records above
// this bound are omitted from the projection; the canonical usage.jsonl is
// never truncated or rewritten by the indexer.
export const REQUEST_HISTORY_MAX_RECORD_BYTES = 1024 * 1024;

// One small observation per live database handle, never retained ledger bytes. An
// unterminated tail cannot advance indexedOffset, but need not be reread until its
// exact file revision changes. Schema/identity gates and lifecycle integrity checks still apply.
const tailObservations = new WeakMap<Database, {
  path: string;
  revision: string;
  nextOffset: number;
  endOffset: number | undefined;
}>();

function tailRevision(stat: UsageLedgerStat): string {
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

/** The ledger at the recorded path is no longer the file the rebuild started from. */
export class RequestHistoryIndexStaleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RequestHistoryIndexStaleError";
  }
}

export function metaValue(dbHandle: Database, key: string): string | null {
  const row = dbHandle.query("SELECT value FROM schema_meta WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

export function setMeta(dbHandle: Database, key: string, value: string | number): void {
  dbHandle.query(
    "INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, String(value));
}

function metaNumber(dbHandle: Database, key: string): number {
  const value = metaValue(dbHandle, key);
  const parsed = value === null ? NaN : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** `deferIndexes` leaves the filter indexes to the caller, who creates them after a bulk load. */
export function resetAndCreateSchema(dbHandle: Database, options: { deferIndexes?: boolean } = {}): void {
  tailObservations.delete(dbHandle);
  for (const table of ["history_attempts", "history_rows", "history_names", "schema_meta"]) {
    dbHandle.exec(`DROP TABLE IF EXISTS ${table}`);
  }
  dbHandle.exec(HISTORY_TABLE_DDL);
  if (!options.deferIndexes) dbHandle.exec(HISTORY_INDEX_DDL);
  setMeta(dbHandle, HISTORY_META_KEYS.schemaVersion, HISTORY_SCHEMA_VERSION);
  setMeta(dbHandle, HISTORY_META_KEYS.indexedOffset, 0);
  setMeta(dbHandle, HISTORY_META_KEYS.indexedRows, 0);
  setMeta(dbHandle, HISTORY_META_KEYS.builtAtMs, Date.now());
  setMeta(dbHandle, HISTORY_META_KEYS.lastError, "rebuilt");
}

export function recordSourceMeta(dbHandle: Database, revision: UsageLogRevision | null): void {
  tailObservations.delete(dbHandle);
  setMeta(dbHandle, HISTORY_META_KEYS.sourcePath, revision?.path ?? "");
  setMeta(dbHandle, HISTORY_META_KEYS.sourceDev, revision?.dev ?? 0);
  setMeta(dbHandle, HISTORY_META_KEYS.sourceIno, revision?.ino ?? 0);
  setMeta(dbHandle, HISTORY_META_KEYS.sourceBirthtimeMs, revision?.birthtimeMs ?? 0);
  setMeta(dbHandle, HISTORY_META_KEYS.sourceSize, revision?.size ?? 0);
  setMeta(dbHandle, HISTORY_META_KEYS.sourceMtimeMs, revision?.mtimeMs ?? 0);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const numberOrNull = (value: unknown): number | null => typeof value === "number" ? value : null;

/**
 * Attempt facts health scoring needs, so it never opens the ledger at routing time.
 *
 * Only physical sends are evidence: an attempt answered locally or refused before it left the
 * proxy says nothing about the target, and the row's terminal facts belong to its last send.
 * Attempts are listed only when the row made more than one; otherwise the row is the sample.
 */
function attemptFacts(entry: PersistedUsageEntry): {
  sentUpstream: boolean;
  attempts: Array<{ ordinal: number; record: Record<string, unknown>; sent: boolean; finalSend: boolean }>;
} {
  if (!Array.isArray(entry.attempts)) {
    return { sentUpstream: entry.failureCause !== "local-refusal", attempts: [] };
  }
  const records = (entry.attempts as unknown[]).filter(isRecord);
  const wasSent = (record: Record<string, unknown>) => record.locallyAnswered !== true && record.sendCount !== 0;
  const last = records.filter(wasSent).at(-1);
  return {
    sentUpstream: last !== undefined,
    attempts: records.length > 1
      ? records.map((record, ordinal) => ({ ordinal, record, sent: wasSent(record), finalSend: record === last }))
      : [],
  };
}

const ROW_INSERT = `
INSERT OR IGNORE INTO history_rows (
  byte_offset, byte_length, line_hash, request_id, timestamp, provider_ref, model_ref, requested_model_ref,
  status, surface_ref, inbound_protocol_ref, api_key_ref, conversation_ref, profile_ref,
  profile_revision_ref, duration_ms, first_output_ms, usage_status_ref, terminal_status_ref,
  close_reason_ref, attempt_count, sent_upstream, classifier_stage
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const ATTEMPT_INSERT = `
INSERT OR IGNORE INTO history_attempts (
  byte_offset, ordinal, provider_ref, model_ref, timestamp, status, duration_ms, sent, final_send
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`;

interface PendingRow {
  entry: PersistedUsageEntry;
  offset: number;
  length: number;
  hash: number;
}

function parsedEntryFromLine(line: string): PersistedUsageEntry | null {
  if (!line.trim()) return null;
  try {
    const parsed = JSON.parse(line) as PersistedUsageEntry;
    if (parsed && typeof parsed === "object"
      && typeof parsed.requestId === "string"
      && typeof parsed.timestamp === "number"
      && typeof parsed.provider === "string"
      && typeof parsed.model === "string"
      && typeof parsed.status === "number"
      && typeof parsed.durationMs === "number") {
      return parsed;
    }
  } catch {
    /* skip partial / hand-edited lines, same as every other reader */
  }
  return null;
}

export interface IngestOptions {
  /** Ledger file the caller recorded; a different file at the path makes the ingest stale. */
  expected?: Pick<UsageLogRevision, "dev" | "ino">;
  /**
   * Stop at this byte offset instead of the size observed when the ingest
   * opens the ledger, so a worker rebuild indexes the snapshot its refresh
   * recorded and the next refresh picks up later appends as a tail.
   */
  endOffset?: number;
  /** Called after each read with the absolute offset reached and the offset the ingest stops at. */
  onProgress?: (position: number, end: number) => void;
}

export function ingestSourceTail(
  dbHandle: Database,
  path: string,
  fromOffset: number,
  options: IngestOptions = {},
): number {
  let inserted = 0;
  let pending: PendingRow[] = [];
  const insert = dbHandle.prepare(ROW_INSERT);
  const insertAttempt = dbHandle.prepare(ATTEMPT_INSERT);
  const ref = historyNameWriter(dbHandle);
  const insertRow = ({ entry, offset, length, hash }: PendingRow): void => {
    const facts = attemptFacts(entry);
    const profile = entry.routeDecision?.profile;
    // `changes` counts real inserts only; a replayed or duplicate request id adds nothing.
    const { changes } = insert.run(
      offset, length, hash, entry.requestId, entry.timestamp, ref(entry.provider), ref(entry.model),
      // Old canonical JSONL rows can predate bounded selector persistence. Encode
      // the disposable projection on rebuild so exact filters match across versions.
      typeof entry.requestedModel === "string" ? ref(encodePersistedRequestedModel(entry.requestedModel)) : null,
      entry.status, ref(entry.surface), ref(entry.inboundProtocol), ref(entry.apiKeyId), ref(entry.conversationId),
      ref(profile?.id), ref(profile?.revision), entry.durationMs, numberOrNull(entry.firstOutputMs),
      ref(entry.usageStatus), ref(entry.terminalStatus), ref(entry.closeReason),
      usageAttemptCount(entry) ?? 1, facts.sentUpstream ? 1 : 0,
      entry.classifierStage === "stage1" || entry.classifierStage === "stage2" ? entry.classifierStage : null,
    );
    if (changes === 0) return;
    inserted += 1;
    for (const { ordinal, record, sent, finalSend } of facts.attempts) {
      const provider = ref(record.provider);
      const model = ref(record.model);
      if (provider === null || model === null) continue;
      insertAttempt.run(offset, ordinal, provider, model, entry.timestamp,
        numberOrNull(record.status), numberOrNull(record.durationMs), sent ? 1 : 0, finalSend ? 1 : 0);
    }
  };
  let ledger: UsageLedgerFile | undefined;
  try {
    const commitBatch = () => {
      dbHandle.transaction((rows: PendingRow[]) => {
        const before = inserted;
        for (const row of rows) insertRow(row);
        // With the rows, because an append that is cut off repeats them and then inserts nothing.
        setMeta(dbHandle, HISTORY_META_KEYS.indexedRows, metaNumber(dbHandle, HISTORY_META_KEYS.indexedRows) + inserted - before);
      })(pending);
      pending = [];
    };
    const ingestLine = (line: Buffer, offset: number) => {
      const entry = parsedEntryFromLine(line.toString("utf-8"));
      if (!entry) return;
      pending.push({ entry, offset, length: line.length, hash: usageLedgerLineHash(line) });
      if (pending.length >= REQUEST_HISTORY_INSERT_BATCH) commitBatch();
    };

    ledger = openUsageLedger(path);
    const stat = ledger.stat();
    const expected = options.expected;
    if (expected) {
      if (stat.dev !== expected.dev || stat.ino !== expected.ino) {
        throw new RequestHistoryIndexStaleError("usage log changed before indexing");
      }
    }
    const revision = tailRevision(stat);
    const observed = tailObservations.get(dbHandle);
    if (observed?.path === path && observed.revision === revision
      && observed.nextOffset === fromOffset && observed.endOffset === options.endOffset) return 0;
    // A failed or interrupted attempt must never publish a reusable observation.
    tailObservations.delete(dbHandle);
    const size = options.endOffset === undefined
      ? stat.size
      : Math.min(stat.size, options.endOffset);
    const storedSize = ledger.storedBytes(0, size);
    const readBuffer = Buffer.allocUnsafe(REQUEST_HISTORY_READ_CHUNK_BYTES);
    let position = fromOffset;
    let nextOffset = fromOffset;
    let fragments: Buffer[] = [];
    let fragmentBytes = 0;
    let oversized = false;
    while (position < size) {
      const requested = Math.min(readBuffer.length, size - position);
      const bytesRead = ledger.read(readBuffer, 0, requested, position);
      if (bytesRead === 0) throw new RequestHistoryIndexStaleError("usage log changed while indexing");
      let lineStart = 0;
      for (let index = 0; index < bytesRead; index++) {
        if (readBuffer[index] !== 0x0a) continue;
        const segment = readBuffer.subarray(lineStart, index);
        if (!oversized && fragmentBytes + segment.length <= REQUEST_HISTORY_MAX_RECORD_BYTES) {
          const line = fragments.length === 0
            ? segment
            : Buffer.concat([...fragments, segment], fragmentBytes + segment.length);
          // `nextOffset` still points at this line's first byte.
          ingestLine(line, nextOffset);
        }
        fragments = [];
        fragmentBytes = 0;
        oversized = false;
        lineStart = index + 1;
        nextOffset = position + index + 1;
      }
      const remainder = readBuffer.subarray(lineStart, bytesRead);
      if (!oversized && fragmentBytes + remainder.length <= REQUEST_HISTORY_MAX_RECORD_BYTES) {
        // Copy because readBuffer is reused on the next iteration.
        fragments.push(Buffer.from(remainder));
        fragmentBytes += remainder.length;
      } else if (remainder.length > 0) {
        fragments = [];
        fragmentBytes = 0;
        oversized = true;
      }
      position += bytesRead;
      options.onProgress?.(ledger.storedBytes(0, position), storedSize);
    }
    if (pending.length > 0) commitBatch();
    setMeta(dbHandle, HISTORY_META_KEYS.indexedOffset, nextOffset);
    setMeta(dbHandle, HISTORY_META_KEYS.sourceSize, size);
    setMeta(dbHandle, HISTORY_META_KEYS.sourceMtimeMs, Number(stat.mtimeNs) / 1_000_000);
    setMeta(dbHandle, HISTORY_META_KEYS.builtAtMs, Date.now());
    if (nextOffset < size && tailRevision(ledger.stat()) === revision) {
      tailObservations.set(dbHandle, { path, revision, nextOffset, endOffset: options.endOffset });
    }
    return inserted;
  } finally {
    ledger?.close();
    // Windows file locks: an unterminated prepared statement keeps the DB
    // file busy after close (verified on Bun 1.3.14). Finalize always.
    insert.finalize();
    insertAttempt.finalize();
    ref.finalize();
  }
}
