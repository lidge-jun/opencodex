import { Database } from "bun:sqlite";
import { baseProviderLabel } from "../providers/label";
import {
  BATCH_BUSY_RETRIES, BATCH_BUSY_RETRY_MS, USAGE_FILTER_INDEX_INSERT_BATCH,
  UsageFilterIndexSourceError, type UsageFilterIndexSnapshot,
} from "./filter-index-contract";
import {
  assertActiveGeneration, isBusyError, isCorruptError, requestUsageFilterIndexRebuild,
  verifyProjectionLedgerMatches, withReadTransaction, type PublishedProjection,
} from "./filter-index-db";
import {
  scanUsageLedgerCooperatively, UsageLedgerRebuildRequiredError, type UsageLedgerScanResult,
} from "./ledger-scanner";
import type { PersistedUsageEntry } from "./log";
import { usageAttributions } from "./summary";
import type { UsageTimeWindow } from "./time-range";

export interface IngestResult {
  scan: UsageLedgerScanResult;
  rows: number;
  minTimestamp: number | null;
  maxTimestamp: number | null;
}

type PendingEntry = { offset: number; entry: PersistedUsageEntry };

function writeIngestBatch(
  insertRow: ReturnType<Database["prepare"]>,
  insertAttribution: ReturnType<Database["prepare"]>,
  generation: string,
  batch: readonly PendingEntry[],
): void {
  for (const { offset, entry } of batch) {
    const timestamp = Number.isFinite(entry.timestamp) ? entry.timestamp : null;
    let attributions: ReturnType<typeof usageAttributions> = [];
    try { attributions = usageAttributions(entry); } catch { attributions = []; }
    const attributable = attributions.filter(a => typeof a.provider === "string" && typeof a.model === "string");
    insertRow.run(
      generation, offset, timestamp, entry.apiKeyId ?? null, entry.client ?? null,
      entry.surface ?? null, entry.admissionKind ?? null, attributable.length === 0 || entry.attemptNormalizationDropped ? 1 : 0,
    );
    for (const attribution of attributable) {
      insertAttribution.run(generation, offset, baseProviderLabel(attribution.provider).toLowerCase(), attribution.model.toLowerCase());
    }
  }
}

function commitIngestBatch(db: Database, writeFn: () => void, onBatch?: () => void): void {
  for (let attempt = 0; ; attempt += 1) {
    db.exec("BEGIN IMMEDIATE");
    try {
      writeFn();
      db.exec("COMMIT");
      onBatch?.();
      return;
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* the transaction never started */ }
      if (!isBusyError(error) || attempt >= BATCH_BUSY_RETRIES) throw error;
      Bun.sleepSync(BATCH_BUSY_RETRY_MS);
    }
  }
}

export async function ingest(
  db: Database,
  generation: string,
  startAtBytes: number,
  expected: { identityKey: string; digest: string } | null,
  onBatch?: () => void,
  signal?: AbortSignal,
): Promise<IngestResult> {
  const insertRow = db.prepare(
    "INSERT OR REPLACE INTO usage_rows (generation, byte_offset, timestamp, api_key_id, client, surface, admission_kind, unattributable) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const insertAttribution = db.prepare(
    "INSERT OR REPLACE INTO usage_attributions (generation, byte_offset, provider, model) VALUES (?, ?, ?, ?)",
  );
  let pending: PendingEntry[] = [];
  let rows = 0;
  let minTimestamp: number | null = null;
  let maxTimestamp: number | null = null;
  let callbackError: unknown = null;
  const flush = (batch: PendingEntry[]) => commitIngestBatch(db, () => writeIngestBatch(insertRow, insertAttribution, generation, batch), onBatch);
  try {
    let scan: UsageLedgerScanResult;
    try {
      scan = await scanUsageLedgerCooperatively({
        startAtBytes,
        ...(signal ? { signal } : {}),
        ...(expected ? { expectedIdentityKey: expected.identityKey, expectedProcessedThroughDigest: expected.digest } : {}),
        onEntry(entry, offset) {
          try {
            pending.push({ offset, entry });
            rows += 1;
            if (Number.isFinite(entry.timestamp)) {
              if (minTimestamp === null || entry.timestamp < minTimestamp) minTimestamp = entry.timestamp;
              if (maxTimestamp === null || entry.timestamp > maxTimestamp) maxTimestamp = entry.timestamp;
            }
            if (pending.length >= USAGE_FILTER_INDEX_INSERT_BATCH) { flush(pending); pending = []; }
          } catch (error) { callbackError = error; throw error; }
        },
      });
    } catch (error) {
      if (error instanceof UsageLedgerRebuildRequiredError) throw error;
      if (callbackError !== null) throw callbackError;
      if (signal?.aborted) throw error;
      throw new UsageFilterIndexSourceError(error);
    }
    if (pending.length > 0) flush(pending);
    return { scan, rows, minTimestamp, maxTimestamp };
  } finally {
    insertRow.finalize();
    insertAttribution.finalize();
  }
}

export interface UsageSourceGroup {
  client: string | null;
  surface: string | null;
  apiKeyId: string | null;
  admissionKind: string | null;
  requests: number;
}

export interface UsageSourceGroupRead {
  snapshot: UsageFilterIndexSnapshot;
  groups: UsageSourceGroup[];
}

export interface UsageApiKeyRollupGroup {
  apiKeyId: string;
  totalRequests: number;
  requests7d: number;
  lastUsedAt: number | null;
}

/** Ledger bytes folded per SQL statement; each slice is its own short transaction. */
export const USAGE_SOURCE_GROUP_SLICE_BYTES = 32 * 1024 * 1024;
/** More distinct combinations than this means the projection is not the right tool; stream. */
export const MAX_USAGE_SOURCE_GROUPS = 65_536;

async function forEachProjectionSlice<T>(
  { db, snapshot }: PublishedProjection,
  querySlice: (start: number, end: number) => T,
  foldSlice: (rows: T) => boolean,
): Promise<boolean> {
  for (let start = 0; start < snapshot.indexedOffset; start += USAGE_SOURCE_GROUP_SLICE_BYTES) {
    if (start > 0) await new Promise<void>(resolve => setTimeout(resolve, 0));
    const end = Math.min(start + USAGE_SOURCE_GROUP_SLICE_BYTES, snapshot.indexedOffset);
    let result: T;
    try {
      result = withReadTransaction(db, () => {
        assertActiveGeneration(db, snapshot.generation);
        return querySlice(start, end);
      });
    } catch (error) {
      if (isCorruptError(error)) requestUsageFilterIndexRebuild();
      throw error;
    }
    if (!foldSlice(result)) return false;
  }
  await verifyProjectionLedgerMatches(snapshot);
  return true;
}

export async function foldSourceGroupSlices(
  projection: PublishedProjection,
  window: UsageTimeWindow,
): Promise<UsageSourceGroupRead | null> {
  const { db, snapshot } = projection;
  try {
    const statement = db.query(
      "SELECT client, surface, api_key_id AS apiKeyId, admission_kind AS admissionKind, COUNT(*) AS requests "
      + "FROM usage_rows WHERE generation = ? AND byte_offset >= ? AND byte_offset < ? "
      + "AND timestamp >= ? AND timestamp <= ? GROUP BY client, surface, api_key_id, admission_kind",
    );
    const groups = new Map<string, UsageSourceGroup>();
    const completed = await forEachProjectionSlice(
      projection,
      (start, end) => statement.all(snapshot.generation, start, end, window.since, window.until) as UsageSourceGroup[],
      rows => {
        for (const row of rows) {
          const key = JSON.stringify([row.client, row.surface, row.apiKeyId, row.admissionKind]);
          const existing = groups.get(key);
          if (existing) existing.requests += row.requests;
          else groups.set(key, { ...row });
        }
        return groups.size <= MAX_USAGE_SOURCE_GROUPS;
      },
    );
    return completed ? { snapshot, groups: [...groups.values()] } : null;
  } finally { db.close(); }
}

export async function foldApiKeyRollupSlices(
  projection: PublishedProjection,
  ids: readonly string[],
  cutoff: number,
): Promise<{ snapshot: UsageFilterIndexSnapshot; groups: UsageApiKeyRollupGroup[]; attributionSince: number | null } | null> {
  const { db, snapshot } = projection;
  try {
    const usable = "timestamp BETWEEN -8640000000000000 AND 8640000000000000";
    const groupStatement = ids.length ? db.query(
      `SELECT api_key_id AS apiKeyId, COUNT(*) AS totalRequests, SUM(CASE WHEN ${usable} AND timestamp >= ? THEN 1 ELSE 0 END) AS requests7d, MAX(CASE WHEN ${usable} THEN timestamp END) AS lastUsedAt, SUM(CASE WHEN ${usable} AND (timestamp < -62167219200000 OR timestamp >= 253402300800000) THEN 1 ELSE 0 END) AS extendedYears FROM usage_rows WHERE generation = ? AND byte_offset >= ? AND byte_offset < ? AND admission_kind = 'configured' AND api_key_id IN (${ids.map(() => "?").join(",")}) GROUP BY api_key_id`,
    ) : null;
    const sinceStatement = db.query(`SELECT MIN(timestamp) AS since FROM usage_rows WHERE generation = ? AND byte_offset >= ? AND byte_offset < ? AND admission_kind IS NOT NULL AND admission_kind != '' AND ${usable}`);
    const groups = new Map<string, UsageApiKeyRollupGroup>();
    let attributionSince: number | null = null;
    const completed = await forEachProjectionSlice(
      projection,
      (start, end) => ({
        rows: groupStatement
          ? groupStatement.all(cutoff, snapshot.generation, start, end, ...ids) as Array<UsageApiKeyRollupGroup & { extendedYears: number }>
          : [],
        since: (sinceStatement.get(snapshot.generation, start, end) as { since: number | null }).since,
      }),
      ({ rows, since }) => {
        if (since !== null && (attributionSince === null || since < attributionSince)) attributionSince = since;
        if (rows.some(row => row.extendedYears > 0)) return false;
        for (const row of rows) {
          const old = groups.get(row.apiKeyId);
          if (!old) groups.set(row.apiKeyId, { apiKeyId: row.apiKeyId, totalRequests: row.totalRequests, requests7d: row.requests7d, lastUsedAt: row.lastUsedAt });
          else {
            old.totalRequests += row.totalRequests;
            old.requests7d += row.requests7d;
            if (row.lastUsedAt !== null && (old.lastUsedAt === null || row.lastUsedAt > old.lastUsedAt)) old.lastUsedAt = row.lastUsedAt;
          }
        }
        return true;
      },
    );
    return completed ? { snapshot, groups: [...groups.values()], attributionSince } : null;
  } finally { db.close(); }
}
