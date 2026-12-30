/** Derived candidate index for filtered usage queries. */
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { getConfigDir } from "../config";
import { isPassiveRead } from "../lib/passive-read";
import { UnsafeSqlitePathError } from "../lib/private-sqlite-path";
import { holderPidMayBeAlive } from "../lib/process-holder.mjs";
import {
  BUSY_RETRY_DELAYS_MS, MAX_REFRESH_ATTEMPTS, META_KEYS, REBUILD_RETRY_DELAYS_MS,
  USAGE_FILTER_INDEX_SCHEMA_VERSION, UsageFilterIndexForeignError, UsageFilterIndexHomeChangedError,
  UsageFilterIndexSourceError, usageFilterIndexPath,
  type IndexMeta, type UsageFilterCandidateRead, type UsageFilterIndexQuery,
  type UsageFilterIndexSnapshot,
} from "./filter-index-contract";
import {
  candidateReader, readUsageFilterCandidatesPassiveImpl,
} from "./filter-index-candidates";
import {
  assertActiveGeneration, bumpIngestPasses, discardGeneration, earlier, filterIndexState,
  hardenSidecars, hasPublishedRows, hasUnknownTornDiagnostics, ingestPassesFor, isBusyError,
  isCorruptError, later, metaNumber, metaText, openIndexForRead, openIndexForWrite, readMeta,
  reconcileDriftedMeta, recreateSchema, requestUsageFilterIndexRebuild, snapshotFrom,
  verifyDriftedBoundaryMatches, withReadTransaction, withWriteTransaction, writeMetaStatements,
  type PublishedProjection,
} from "./filter-index-db";
import { trackHomeUsageFilterIndexWork } from "./filter-index-home-work";
import {
  foldApiKeyRollupSlices, foldSourceGroupSlices, ingest,
  type UsageApiKeyRollupGroup, type UsageSourceGroupRead,
} from "./filter-index-ingest";
import { UsageLedgerRebuildRequiredError } from "./ledger-scanner";
import {
  currentUsageLogRevision, persistedUsageLogIdentityMatches, usageLogIdentityKey,
  usageLogRevisionKey, type UsageLogRevision,
} from "./log";
import type { UsageTimeWindow } from "./time-range";

export {
  USAGE_FILTER_INDEX_DB_FILENAME, USAGE_FILTER_INDEX_INSERT_BATCH, USAGE_FILTER_INDEX_SCHEMA_VERSION,
  UsageFilterIndexForeignError, UsageFilterIndexHomeChangedError, UsageFilterIndexPageError,
  UsageFilterIndexSourceError, usageFilterIndexPath,
  type UsageFilterCandidateRead, type UsageFilterIndexQuery, type UsageFilterIndexSnapshot,
  type UsageFilterIndexTestHooks, type UsageFilterQueryStats,
} from "./filter-index-contract";
export {
  CANDIDATE_PAGE_SIZE, inspectUsageFilterIndexHealth, usageFilterCandidatePlan,
  type UsageFilterIndexHealth,
} from "./filter-index-candidates";
export { requestUsageFilterIndexRebuild, setUsageFilterIndexTestHooksForTests } from "./filter-index-db";
export {
  MAX_USAGE_SOURCE_GROUPS, USAGE_SOURCE_GROUP_SLICE_BYTES,
  type UsageApiKeyRollupGroup, type UsageSourceGroup, type UsageSourceGroupRead,
} from "./filter-index-ingest";

/** Whether the process that staged a generation may still run: false only on ESRCH. */
function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  return holderPidMayBeAlive(pid);
}

function beginStaging(db: Database, path: string, generation: string): void {
  withWriteTransaction(db, () => {
    const now = Date.now();
    db.query("INSERT OR REPLACE INTO usage_filter_index_generations (generation, created_at) VALUES (?, ?)").run(generation, now);
    filterIndexState.testHooks?.betweenStagingWrites?.({ dbPath: path, generation });
    db.query("INSERT OR REPLACE INTO usage_filter_index_writers (generation, pid, started_at, heartbeat_at) VALUES (?, ?, ?, ?)")
      .run(generation, process.pid, now, now);
  });
}

function heartbeatLease(db: Database, generation: string): void {
  db.query("UPDATE usage_filter_index_writers SET heartbeat_at = ? WHERE generation = ?").run(Date.now(), generation);
}

function endLease(db: Database, generation: string): void {
  db.query("DELETE FROM usage_filter_index_writers WHERE generation = ?").run(generation);
}

function reclaimAbandonedStaging(db: Database, path: string, published: string): void {
  const generations = db.query(
    "SELECT g.generation AS generation, w.pid AS pid FROM usage_filter_index_generations g LEFT JOIN usage_filter_index_writers w ON w.generation = g.generation",
  ).all() as Array<{ generation: string; pid: number | null }>;
  const maybe = new Set<string>();
  for (const entry of generations) {
    if (entry.generation !== published && (entry.pid === null || !processAlive(entry.pid))) maybe.add(entry.generation);
  }
  const orphanLease = db.query(
    "SELECT 1 AS present FROM usage_filter_index_writers WHERE generation NOT IN (SELECT generation FROM usage_filter_index_generations) LIMIT 1",
  ).get() !== null;
  if (maybe.size === 0 && !orphanLease) return;
  filterIndexState.testHooks?.betweenReclaimCheckAndLock?.({ dbPath: path, candidates: [...maybe] });
  withWriteTransaction(db, () => {
    const currentPublished = metaText(db, META_KEYS.generation);
    for (const generation of maybe) {
      if (generation === currentPublished) continue;
      const lease = db.query("SELECT pid FROM usage_filter_index_writers WHERE generation = ?").get(generation) as { pid: number } | null;
      if (lease && processAlive(lease.pid)) continue;
      discardGeneration(db, generation);
    }
    db.query("DELETE FROM usage_filter_index_writers WHERE generation NOT IN (SELECT generation FROM usage_filter_index_generations)").run();
  });
}

interface PublishFence { generation: string; indexedOffset: number; }

function publish(db: Database, fence: PublishFence, next: IndexMeta): boolean {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (metaText(db, META_KEYS.generation) !== fence.generation || metaNumber(db, META_KEYS.indexedOffset) !== fence.indexedOffset) {
      db.exec("ROLLBACK");
      return false;
    }
    writeMetaStatements(db, next);
    endLease(db, next.generation);
    const retired = db.query("SELECT generation FROM usage_filter_index_generations WHERE generation <> ?")
      .all(next.generation) as Array<{ generation: string }>;
    for (const { generation } of retired) {
      if (generation === "") continue;
      const liveLease = db.query("SELECT pid FROM usage_filter_index_writers WHERE generation = ?").get(generation) as { pid: number } | null;
      if (liveLease && processAlive(liveLease.pid)) continue;
      discardGeneration(db, generation);
    }
    db.exec("COMMIT");
    return true;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* the close releases the lock */ }
    throw error;
  }
}

function assertHomeUnchanged(dir: string): void {
  if (getConfigDir() !== dir) throw new UsageFilterIndexHomeChangedError();
}

async function rebuild(db: Database, dir: string, path: string, prior: IndexMeta, signal?: AbortSignal): Promise<UsageFilterIndexSnapshot | null> {
  const staging = randomUUID();
  beginStaging(db, path, staging);
  let published = false;
  try {
    await filterIndexState.testHooks?.afterStagingRegistered?.({ dbPath: path, generation: staging });
    const result = await ingest(db, staging, 0, null, () => heartbeatLease(db, staging), signal);
    const next: IndexMeta = {
      schemaVersion: USAGE_FILTER_INDEX_SCHEMA_VERSION, generation: staging, revision: result.scan.revision,
      indexedOffset: result.scan.processedThroughBytes, digest: result.scan.processedThroughDigest,
      indexedRows: result.rows, invalidRows: result.scan.invalidRows, oversizedRows: result.scan.oversizedRows,
      minTimestamp: result.minTimestamp, maxTimestamp: result.maxTimestamp, tornSuffix: result.scan.tornSuffix,
    };
    await filterIndexState.testHooks?.beforePublish?.({ dbPath: path, stagedGeneration: staging, publishedGeneration: prior.generation });
    assertHomeUnchanged(dir);
    signal?.throwIfAborted();
    if (!publish(db, { generation: prior.generation, indexedOffset: prior.indexedOffset }, next)) return null;
    published = true;
    await filterIndexState.testHooks?.afterPublish?.({ dbPath: path, generation: staging });
    hardenSidecars(path);
    return snapshotFrom(next, result.rows, bumpIngestPasses(path));
  } finally {
    if (!published) discardGeneration(db, staging);
  }
}

async function append(db: Database, dir: string, path: string, meta: IndexMeta, signal?: AbortSignal): Promise<UsageFilterIndexSnapshot | null> {
  const result = await ingest(db, meta.generation, meta.indexedOffset, {
    identityKey: usageLogIdentityKey(meta.revision), digest: meta.digest,
  }, undefined, signal);
  const next: IndexMeta = {
    ...meta,
    revision: result.scan.revision,
    indexedOffset: result.scan.processedThroughBytes,
    digest: result.scan.processedThroughDigest,
    indexedRows: meta.indexedRows + result.rows,
    invalidRows: meta.invalidRows - (meta.tornSuffix === "invalid" ? 1 : 0) + result.scan.invalidRows,
    oversizedRows: meta.oversizedRows - (meta.tornSuffix === "oversized" ? 1 : 0) + result.scan.oversizedRows,
    minTimestamp: earlier(meta.minTimestamp, result.minTimestamp),
    maxTimestamp: later(meta.maxTimestamp, result.maxTimestamp),
    tornSuffix: result.scan.tornSuffix,
  };
  await filterIndexState.testHooks?.beforePublish?.({ dbPath: path, stagedGeneration: meta.generation, publishedGeneration: meta.generation });
  assertHomeUnchanged(dir);
  signal?.throwIfAborted();
  if (!publish(db, { generation: meta.generation, indexedOffset: meta.indexedOffset }, next)) return null;
  await filterIndexState.testHooks?.afterPublish?.({ dbPath: path, generation: meta.generation });
  hardenSidecars(path);
  return snapshotFrom(next, result.rows, ingestPassesFor(path));
}

async function handleSameSizeRefresh(
  db: Database, dir: string, path: string, meta: IndexMeta, revision: UsageLogRevision,
  reconciledRevision: UsageLogRevision | null, devDrifted: boolean, reconciledMeta: IndexMeta,
  recordedSize: number, signal?: AbortSignal,
): Promise<UsageFilterIndexSnapshot | null> {
  if (!reconciledRevision || usageLogRevisionKey(reconciledRevision) !== usageLogRevisionKey(revision)) {
    return rebuildOrRetry(db, dir, path, meta, signal);
  }
  if (devDrifted) {
    if (!verifyDriftedBoundaryMatches(reconciledMeta, { requireExactRevision: true })) {
      const latest = currentUsageLogRevision();
      if (latest && usageLogIdentityKey(latest) === usageLogIdentityKey(reconciledMeta.revision) && latest.size > recordedSize) return null;
      return rebuildOrRetry(db, dir, path, meta, signal);
    }
    assertHomeUnchanged(dir);
    signal?.throwIfAborted();
    if (!publish(db, { generation: meta.generation, indexedOffset: meta.indexedOffset }, reconciledMeta)) return null;
    hardenSidecars(path);
  }
  return snapshotFrom(reconciledMeta, 0, ingestPassesFor(path));
}

async function refreshOnce(db: Database, dir: string, path: string, signal?: AbortSignal): Promise<UsageFilterIndexSnapshot | null> {
  assertHomeUnchanged(dir);
  const meta = readMeta(db);
  reclaimAbandonedStaging(db, path, meta.generation);
  const revision = currentUsageLogRevision();
  if (meta.schemaVersion !== USAGE_FILTER_INDEX_SCHEMA_VERSION || !meta.generation || !persistedUsageLogIdentityMatches(meta.revision, revision)) {
    return rebuildOrRetry(db, dir, path, meta, signal);
  }
  if (revision === null) return snapshotFrom(meta, 0, ingestPassesFor(path));
  const { reconciledRevision, devDrifted, effectiveMeta } = reconcileDriftedMeta(meta, revision);
  const recordedSize = meta.revision?.size ?? 0;
  if (revision.size < recordedSize || hasUnknownTornDiagnostics(meta)) return rebuildOrRetry(db, dir, path, meta, signal);
  if (revision.size === recordedSize) {
    return handleSameSizeRefresh(db, dir, path, meta, revision, reconciledRevision, devDrifted, effectiveMeta, recordedSize, signal);
  }
  try { return await append(db, dir, path, effectiveMeta, signal); } catch (error) {
    if (error instanceof UsageLedgerRebuildRequiredError) return rebuildOrRetry(db, dir, path, meta, signal);
    throw error;
  }
}

async function rebuildOrRetry(db: Database, dir: string, path: string, meta: IndexMeta, signal?: AbortSignal): Promise<UsageFilterIndexSnapshot | null> {
  try { return await rebuild(db, dir, path, meta, signal); } catch (error) {
    if (error instanceof UsageLedgerRebuildRequiredError) return null;
    throw error;
  }
}

async function refreshWithRetry(db: Database, dir: string, path: string, signal?: AbortSignal): Promise<UsageFilterIndexSnapshot> {
  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_REFRESH_ATTEMPTS; attempt += 1) {
    try {
      const snapshot = await refreshOnce(db, dir, path, signal);
      if (snapshot) return snapshot;
    } catch (error) {
      if (error instanceof UsageLedgerRebuildRequiredError) { lastError = error; continue; }
      if (isCorruptError(error) && attempt === 0) {
        try { recreateSchema(db); continue; } catch { throw error; }
      }
      throw error;
    }
  }
  throw lastError ?? new Error("usage filter index refresh did not settle");
}

async function refreshUsageFilterIndex(dir: string, path: string, signal?: AbortSignal): Promise<UsageFilterIndexSnapshot> {
  if (filterIndexState.ingestFlight?.path === path) return filterIndexState.ingestFlight.promise;
  const promise = (async () => {
    const db = openIndexForWrite(dir, path);
    try {
      if (filterIndexState.rebuildRequestedPaths.delete(path)) {
        const rebuilt = await rebuild(db, dir, path, readMeta(db), signal);
        return rebuilt ?? await refreshWithRetry(db, dir, path, signal);
      }
      return await refreshWithRetry(db, dir, path, signal);
    } finally {
      try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } catch { /* the close below still runs */ }
      db.close();
    }
  })();
  filterIndexState.ingestFlight = { path, promise };
  trackHomeUsageFilterIndexWork(path, promise);
  try { return await promise; } finally {
    if (filterIndexState.ingestFlight?.promise === promise) filterIndexState.ingestFlight = null;
  }
}

async function openActive(dir: string, path: string): Promise<PublishedProjection> {
  const refreshed = await refreshUsageFilterIndex(dir, path);
  filterIndexState.testHooks?.afterRefresh?.({ dbPath: path });
  const db = openIndexForRead(path);
  try {
    const snapshot = withReadTransaction(db, () => {
      const meta = assertActiveGeneration(db, refreshed.generation);
      if (meta.indexedRows > 0 && !hasPublishedRows(db, meta.generation)) {
        requestUsageFilterIndexRebuild();
        throw new UsageLedgerRebuildRequiredError("content_changed");
      }
      return { ...snapshotFrom(meta, 0, ingestPassesFor(path)), ingestedRows: refreshed.ingestedRows, ingestPasses: refreshed.ingestPasses };
    });
    return { db, snapshot };
  } catch (error) { db.close(); throw error; }
}

async function waitRetryDelay(path: string, attempt: number, delays: readonly number[], busy: boolean): Promise<boolean> {
  const delay = delays[attempt];
  if (delay === undefined) return false;
  if (busy) filterIndexState.testHooks?.beforeBusyRetry?.({ dbPath: path, attempt });
  if (filterIndexState.testHooks?.beforeRetryDelay?.({ dbPath: path, attempt, delayMs: delay }) !== true) {
    await new Promise<void>(resolve => setTimeout(resolve, delay));
  }
  return true;
}

async function withActiveProjection<T>(use: (projection: PublishedProjection) => T | Promise<T>): Promise<T | null> {
  const dir = getConfigDir();
  const path = usageFilterIndexPath(dir);
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await use(await openActive(dir, path));
    } catch (error) {
      if (error instanceof UsageFilterIndexSourceError) throw error;
      if (error instanceof UsageFilterIndexHomeChangedError) return null;
      if (error instanceof UsageLedgerRebuildRequiredError || error instanceof UsageFilterIndexForeignError || error instanceof UnsafeSqlitePathError) {
        if (await waitRetryDelay(path, attempt, REBUILD_RETRY_DELAYS_MS, false)) continue;
        return null;
      }
      if (isBusyError(error) && await waitRetryDelay(path, attempt, BUSY_RETRY_DELAYS_MS, true)) continue;
      return null;
    }
  }
}

/** Refresh the projection, then select the candidate offsets for one filter. */
export async function readUsageFilterCandidates(query: UsageFilterIndexQuery): Promise<UsageFilterCandidateRead | null> {
  return withActiveProjection(projection => candidateReader(projection, query));
}

/** Count rows per (client, surface, API key, admission) combination inside `window`. */
export async function readUsageSourceGroups(window: UsageTimeWindow): Promise<UsageSourceGroupRead | null> {
  return withActiveProjection(projection => foldSourceGroupSlices(projection, window));
}

/** Group attribution in bounded slices of the validated published projection. */
export async function readUsageApiKeyRollupGroups(configuredIds: string[], cutoff: number): Promise<{
  snapshot: UsageFilterIndexSnapshot;
  groups: UsageApiKeyRollupGroup[];
  attributionSince: number | null;
} | null> {
  const ids = [...new Set(configuredIds.filter(Boolean))];
  if (configuredIds.length > 900) return null;
  return withActiveProjection(projection => foldApiKeyRollupSlices(projection, ids, cutoff));
}

/** Read the projection without writing anything, for a passive management read. */
export async function readUsageFilterCandidatesPassive(query: UsageFilterIndexQuery): Promise<UsageFilterCandidateRead | null> {
  return readUsageFilterCandidatesPassiveImpl(query);
}

/** The Home's own refresh of its projection, for its maintenance loop. */
export async function refreshUsageFilterIndexForHome(
  options: { signal?: AbortSignal; rebuild?: boolean } = {},
): Promise<UsageFilterIndexSnapshot> {
  if (isPassiveRead()) throw new Error("a passive read cannot refresh the usage filter index");
  options.signal?.throwIfAborted();
  const dir = getConfigDir();
  const path = usageFilterIndexPath(dir);
  if (options.rebuild) filterIndexState.rebuildRequestedPaths.add(path);
  const joined = filterIndexState.ingestFlight?.path === path;
  const refresh = refreshUsageFilterIndex(dir, path, options.signal);
  const signal = options.signal;
  if (!joined || !signal) return refresh;
  return new Promise<UsageFilterIndexSnapshot>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    refresh.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/** Test-only process-state reset for isolated harnesses. */
export function resetUsageFilterIndexForTests(): void {
  filterIndexState.ingestFlight = null;
  filterIndexState.ingestPassesByPath.clear();
  filterIndexState.rebuildRequestedPaths.clear();
  filterIndexState.sidecarOwnershipChecked.clear();
  filterIndexState.testHooks = null;
}
