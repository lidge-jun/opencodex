import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import {
  META_TABLE, USAGE_FILTER_INDEX_SCHEMA_VERSION, UsageFilterIndexForeignError,
  UsageFilterIndexPageError, type IndexMeta, type UsageFilterCandidateRead,
  type UsageFilterIndexQuery, type UsageFilterIndexSnapshot,
} from "./filter-index-contract";
import {
  assertActiveGeneration, classifyDatabase, filterIndexState, hasPublishedRows,
  hasUnknownTornDiagnostics, indexPathForCurrentHome, isBusyError, isCorruptError, readMeta,
  reconcileDriftedMeta, requestUsageFilterIndexRebuild, schemaIsCurrent, snapshotFrom, tableNames,
  verifyDriftedBoundaryMatches, verifyProjectionLedgerMatches, withReadTransaction,
  type PublishedProjection,
} from "./filter-index-db";
import { openUsageLedger, usageLedgerStoredBytes, type UsageLedgerFile } from "./ledger-file";
import { usageLedgerBoundaryMatchesSync, UsageLedgerRebuildRequiredError } from "./ledger-scanner";
import {
  currentUsageLogRevision, persistedUsageLogIdentityMatches, usageLogIdentityKey,
  usageLogRevisionKey, type UsageLogRevision,
} from "./log";
import { USAGE_CODEX_CLIENT_LABELS } from "./source-filter";

export const CANDIDATE_PAGE_SIZE = 2_000;

interface CandidateBranch {
  label: string;
  sql: string;
  values: Array<string | number>;
}

interface BranchCursor {
  statement: ReturnType<Database["query"]>;
  values: Array<string | number>;
  pending: number[];
  head: number;
  fetchCursor: number;
  exhausted: boolean;
}

function buildDevicePredicates(query: UsageFilterIndexQuery, rowClauses: string[], rowValues: Array<string | number>): void {
  const device = query.sourceFilter?.device;
  if (device?.kind === "no-key") rowClauses.push("r.api_key_id IS NULL");
  else if (device?.kind === "key") { rowClauses.push("r.api_key_id = ?"); rowValues.push(device.id); }
  else if (device?.kind === "unconfigured") {
    rowClauses.push("r.admission_kind = 'configured' AND r.api_key_id IS NOT NULL AND r.api_key_id <> ''");
    const ids = query.configuredApiKeyIds ?? [];
    if (ids.length > 0) {
      rowClauses.push(`r.api_key_id NOT IN (${ids.map(() => "?").join(", ")})`);
      rowValues.push(...ids);
    }
  }
}

function buildClientAlternatives(client: NonNullable<UsageFilterIndexQuery["sourceFilter"]>["client"] | undefined): Array<{ clauses: string[]; values: Array<string | number> }> {
  if (client === "codex") {
    return [
      ...USAGE_CODEX_CLIENT_LABELS.map(label => ({ clauses: ["r.client = ?"], values: [label] })),
      { clauses: ["r.client IS NULL AND r.surface IS NULL"], values: [] },
    ];
  }
  if (client === "unknown") {
    return [
      { clauses: ["r.client = ?"], values: ["unknown"] },
      { clauses: ["r.client IS NULL AND r.surface IS NOT NULL"], values: [] },
    ];
  }
  if (client !== undefined && client !== "all") return [{ clauses: ["r.client = ?"], values: [client] }];
  return [{ clauses: [], values: [] }];
}

function rowAccessIndexWithoutClient(query: UsageFilterIndexQuery): string | null {
  if (query.apiKeyId !== null) return "idx_usage_rows_key";
  const device = query.sourceFilter?.device;
  if (device?.kind === "no-key" || device?.kind === "key") return "idx_usage_rows_key";
  if (device?.kind === "unconfigured") return "idx_usage_rows_admission";
  return query.window ? "idx_usage_rows_window" : null;
}

function candidateBranches(query: UsageFilterIndexQuery, snapshot: UsageFilterIndexSnapshot, paged: boolean): CandidateBranch[] {
  const attrClauses: string[] = [];
  const attrValues: Array<string | number> = [];
  const rowClauses: string[] = [];
  const rowValues: Array<string | number> = [];
  const usesAttributions = query.provider !== null || query.model !== null;
  if (query.provider !== null) { attrClauses.push("a.provider = ?"); attrValues.push(query.provider); }
  if (query.model !== null) { attrClauses.push("a.model = ?"); attrValues.push(query.model); }
  if (query.apiKeyId !== null) { rowClauses.push("r.api_key_id = ?"); rowValues.push(query.apiKeyId); }
  buildDevicePredicates(query, rowClauses, rowValues);
  const clientAlternatives = buildClientAlternatives(query.sourceFilter?.client);
  if (query.window) {
    rowClauses.push("r.timestamp >= ? AND r.timestamp <= ?");
    rowValues.push(query.window.since, query.window.until);
  }
  if (query.afterOffset !== undefined && !paged) {
    rowClauses.push("r.byte_offset >= ?");
    rowValues.push(query.afterOffset);
  }
  rowClauses.push("r.byte_offset < ?");
  rowValues.push(snapshot.indexedOffset);
  const alternativeSql = clientAlternatives
    .map(alt => (alt.clauses.length > 0 ? `(${alt.clauses.join(" AND ")})` : ""))
    .filter(clause => clause !== "")
    .join(" OR ");
  const rowSql = [rowClauses.join(" AND "), alternativeSql === "" ? "" : `(${alternativeSql})`]
    .filter(clause => clause !== "")
    .join(" AND ");
  if (!usesAttributions) {
    const baseIndex = rowAccessIndexWithoutClient(query);
    const cursor = paged ? " AND r.byte_offset > ?" : "";
    return clientAlternatives.map((alt, ordinal) => {
      const index = alt.clauses.length > 0 ? "idx_usage_rows_client" : baseIndex;
      const clauses = [...rowClauses, ...alt.clauses];
      return {
        label: `row[${ordinal}]${index ? ` ${index}` : " primary key"}`,
        sql: `SELECT r.byte_offset AS byteOffset FROM usage_rows r${index ? ` INDEXED BY ${index}` : ""} WHERE r.generation = ? AND ${clauses.join(" AND ")}${cursor}`,
        values: [snapshot.generation, ...rowValues, ...alt.values],
      };
    });
  }
  const attrIndex = query.provider !== null && query.model !== null
    ? "idx_usage_attr_provider"
    : query.provider !== null ? "idx_usage_attr_provider_offset" : "idx_usage_attr_model_offset";
  const clientValues = clientAlternatives.flatMap(alt => alt.values);
  return [
    {
      label: `attribution ${attrIndex}`,
      sql: `SELECT DISTINCT a.byte_offset AS byteOffset FROM usage_attributions a INDEXED BY ${attrIndex} WHERE a.generation = ? AND ${attrClauses.join(" AND ")} AND a.byte_offset < ? AND EXISTS (SELECT 1 FROM usage_rows r WHERE r.generation = a.generation AND r.byte_offset = a.byte_offset AND ${rowSql})${paged ? " AND a.byte_offset > ?" : ""}`,
      values: [snapshot.generation, ...attrValues, snapshot.indexedOffset, ...rowValues, ...clientValues],
    },
    {
      label: "unattributable",
      sql: `SELECT r.byte_offset AS byteOffset FROM usage_rows r INDEXED BY idx_usage_rows_unattributable WHERE r.generation = ? AND r.unattributable = 1 AND ${rowSql}${paged ? " AND r.byte_offset > ?" : ""}`,
      values: [snapshot.generation, ...rowValues, ...clientValues],
    },
  ];
}

function candidatePageStatements(query: UsageFilterIndexQuery, snapshot: UsageFilterIndexSnapshot): CandidateBranch[] {
  return candidateBranches(query, snapshot, true).map(branch => ({
    label: branch.label,
    sql: `${branch.sql} ORDER BY byteOffset LIMIT ?`,
    values: branch.values,
  }));
}

function refillCandidateBranch(branch: BranchCursor): void {
  if (branch.head < branch.pending.length || branch.exhausted) return;
  branch.pending.length = 0;
  branch.head = 0;
  const rows = branch.statement.all(...branch.values, branch.fetchCursor, CANDIDATE_PAGE_SIZE) as Array<{ byteOffset: number }>;
  let accepted = 0;
  for (const row of rows) {
    if (row.byteOffset <= branch.fetchCursor) continue;
    branch.fetchCursor = row.byteOffset;
    branch.pending.push(row.byteOffset);
    accepted += 1;
  }
  if (rows.length < CANDIDATE_PAGE_SIZE || accepted === 0) branch.exhausted = true;
}

function popLowestBranchOffset(branches: readonly BranchCursor[]): number | null {
  let lowest: number | null = null;
  for (const branch of branches) {
    const value = branch.pending[branch.head];
    if (value !== undefined && (lowest === null || value < lowest)) lowest = value;
  }
  if (lowest === null) return null;
  for (const branch of branches) if (branch.pending[branch.head] === lowest) branch.head += 1;
  return lowest;
}

function candidatePager(
  db: Database,
  snapshot: UsageFilterIndexSnapshot,
  query: UsageFilterIndexQuery,
): Pick<UsageFilterCandidateRead, "candidateRows" | "nextPage"> {
  const startCursor = (query.afterOffset ?? 0) - 1;
  const branches: BranchCursor[] = candidatePageStatements(query, snapshot).map(branch => ({
    statement: db.query(branch.sql), values: branch.values, pending: [], head: 0, fetchCursor: startCursor, exhausted: false,
  }));
  let cursor = startCursor;
  const pager = {
    candidateRows: 0,
    nextPage(): number[] {
      try {
        const offsets = withReadTransaction(db, () => {
          assertActiveGeneration(db, snapshot.generation);
          const page: number[] = [];
          while (page.length < CANDIDATE_PAGE_SIZE) {
            for (const branch of branches) refillCandidateBranch(branch);
            const lowest = popLowestBranchOffset(branches);
            if (lowest === null) break;
            if (lowest > cursor) { cursor = lowest; page.push(lowest); }
          }
          return page;
        });
        pager.candidateRows += offsets.length;
        return offsets;
      } catch (error) {
        if (error instanceof UsageLedgerRebuildRequiredError) throw error;
        if (isCorruptError(error)) requestUsageFilterIndexRebuild();
        throw new UsageFilterIndexPageError(error);
      }
    },
  };
  return pager;
}

/** Wraps an open projection in the keyset pager; the reader owns and closes the handle. */
export function candidateReader({ db, snapshot }: PublishedProjection, query: UsageFilterIndexQuery): UsageFilterCandidateRead {
  try {
    const pager = candidatePager(db, snapshot, query);
    return {
      snapshot,
      get candidateRows() { return pager.candidateRows; },
      nextPage: () => pager.nextPage(),
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

export async function readUsageFilterCandidatesPassiveImpl(query: UsageFilterIndexQuery): Promise<UsageFilterCandidateRead | null> {
  const path = indexPathForCurrentHome();
  if (!existsSync(path)) return null;
  let db: Database;
  try { db = new Database(path, { readonly: true }); } catch { return null; }
  try {
    const tables = new Set(tableNames(db));
    if (!tables.has(META_TABLE) || !tables.has("usage_rows") || !tables.has("usage_attributions") || !tables.has("usage_filter_index_writers")) {
      throw new UsageFilterIndexForeignError();
    }
    db.exec("BEGIN");
    const meta = readMeta(db);
    const revision = currentUsageLogRevision();
    if (meta.schemaVersion !== USAGE_FILTER_INDEX_SCHEMA_VERSION || !meta.generation
      || !revision || !persistedUsageLogIdentityMatches(meta.revision, revision)
      || revision.size < meta.indexedOffset || hasUnknownTornDiagnostics(meta)) {
      throw new UsageLedgerRebuildRequiredError("content_changed");
    }
    const { devDrifted, effectiveMeta } = reconcileDriftedMeta(meta, revision);
    if (devDrifted && !verifyDriftedBoundaryMatches(effectiveMeta)) throw new UsageLedgerRebuildRequiredError("content_changed");
    const snapshot = snapshotFrom(effectiveMeta, 0, 0);
    await verifyProjectionLedgerMatches(snapshot);
    if (meta.indexedRows > 0 && !hasPublishedRows(db, meta.generation)) throw new UsageLedgerRebuildRequiredError("content_changed");
    db.exec("COMMIT");
    return candidateReader({ db, snapshot }, query);
  } catch {
    try { db.exec("ROLLBACK"); } catch { /* transaction may not have started */ }
    db.close();
    return null;
  }
}

/** Test seam: the SQLite plan for one filter's candidate statements, one labeled block per branch. */
export function usageFilterCandidatePlan(query: UsageFilterIndexQuery, options: { paged?: boolean } = {}): string[] {
  const db = new Database(indexPathForCurrentHome(), { readonly: true });
  try {
    const snapshot = snapshotFrom(readMeta(db), 0, 0);
    const statements = options.paged ? candidatePageStatements(query, snapshot) : candidateBranches(query, snapshot, false);
    return statements.flatMap(statement => {
      const params = options.paged ? [...statement.values, 0, CANDIDATE_PAGE_SIZE] : statement.values;
      const rows = db.query(`EXPLAIN QUERY PLAN ${statement.sql}`).all(...params) as Array<{ detail: string }>;
      return [`-- ${statement.label}`, ...rows.map(row => row.detail)];
    });
  } finally { db.close(); }
}

/** What a passive read would find at the projection path, read without writing anything. */
export type UsageFilterIndexHealth =
  | { state: "missing"; ledgerBytes: number }
  | { state: "foreign" }
  | { state: "busy" }
  | { state: "stale"; reason: "schema" | "unpublished" | "ledger_replaced" | "diagnostics" | "rows_missing" | "unreadable" }
  | { state: "current"; lagBytes: number };

function verifyHealthDriftedBoundary(
  ledger: UsageLedgerFile,
  meta: IndexMeta,
  revision: UsageLogRevision,
  recordedSize: number,
): number | null {
  const liveIdentity = usageLogIdentityKey(revision);
  let checkedRevision = revision;
  const sameLiveLedger = (candidate: UsageLogRevision | null): candidate is UsageLogRevision =>
    candidate !== null && candidate.path === revision.path && usageLogIdentityKey(candidate) === liveIdentity
    && candidate.size >= meta.indexedOffset && candidate.size >= recordedSize;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (!usageLedgerBoundaryMatchesSync(ledger, meta.indexedOffset, meta.digest)) return null;
    if (attempt === 0) filterIndexState.testHooks?.afterDriftedBoundaryRead?.({ path: checkedRevision.path });
    const afterOpened = ledger.revision();
    const afterPath = currentUsageLogRevision();
    if (!sameLiveLedger(afterOpened) || !sameLiveLedger(afterPath)) return null;
    const checkedKey = usageLogRevisionKey(checkedRevision);
    const afterOpenedKey = usageLogRevisionKey(afterOpened);
    const afterPathKey = usageLogRevisionKey(afterPath);
    if (afterOpenedKey === checkedKey && afterPathKey === checkedKey) return afterOpened.size;
    if (afterOpenedKey !== afterPathKey) return null;
    checkedRevision = afterOpened;
  }
  return null;
}

export function inspectUsageFilterIndexHealth(): UsageFilterIndexHealth {
  const path = indexPathForCurrentHome();
  if (!existsSync(path)) return { state: "missing", ledgerBytes: usageLedgerStoredBytes() };
  let ledger: UsageLedgerFile | undefined;
  let db: Database;
  try { db = new Database(path, { readonly: true }); } catch (error) {
    return isBusyError(error) ? { state: "busy" } : { state: "stale", reason: "unreadable" };
  }
  try {
    db.exec("BEGIN");
    const classification = classifyDatabase(db);
    if (classification === "foreign") return { state: "foreign" };
    if (classification === "fresh") return { state: "stale", reason: "unpublished" };
    if (!schemaIsCurrent(db)) return { state: "stale", reason: "schema" };
    const meta = readMeta(db);
    if (!meta.generation) return { state: "stale", reason: "unpublished" };
    filterIndexState.testHooks?.afterHealthMetaRead?.({ dbPath: path, generation: meta.generation });
    try { ledger = openUsageLedger(); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const revision = ledger?.revision() ?? null;
    if (!ledger || !revision) return meta.revision ? { state: "stale", reason: "ledger_replaced" } : { state: "current", lagBytes: 0 };
    const { reconciledRevision, devDrifted } = reconcileDriftedMeta(meta, revision);
    const recordedSize = meta.revision?.size ?? 0;
    if (!persistedUsageLogIdentityMatches(meta.revision, revision) || revision.size < meta.indexedOffset
      || revision.size < recordedSize || (revision.size === recordedSize && usageLogRevisionKey(reconciledRevision) !== usageLogRevisionKey(revision))) {
      return { state: "stale", reason: "ledger_replaced" };
    }
    const verifiedSize = devDrifted ? verifyHealthDriftedBoundary(ledger, meta, revision, recordedSize) : revision.size;
    if (verifiedSize === null) return { state: "stale", reason: "ledger_replaced" };
    if (hasUnknownTornDiagnostics(meta)) return { state: "stale", reason: "diagnostics" };
    if (meta.indexedRows > 0 && !hasPublishedRows(db, meta.generation)) return { state: "stale", reason: "rows_missing" };
    return { state: "current", lagBytes: ledger.storedBytes(meta.indexedOffset, verifiedSize) };
  } catch (error) {
    return isBusyError(error) ? { state: "busy" } : { state: "stale", reason: "unreadable" };
  } finally {
    ledger?.close();
    try { db.exec("ROLLBACK"); } catch { /* no transaction was open */ }
    db.close();
  }
}
