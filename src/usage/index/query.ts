import type { Database } from "bun:sqlite";
import type { HistoryCursor } from "../../routing/history/cursor";
import type { HistoryRowLocation, RequestHistoryFilters } from "../../routing/history/query-sql";
import type { UsageFilterIndexQuery } from "../filter-index-contract";
import { CANDIDATE_PAGE_SIZE } from "../filter-index-candidates";
import {
  MAX_USAGE_SOURCE_GROUPS,
  USAGE_SOURCE_GROUP_SLICE_BYTES,
  type UsageApiKeyRollupGroup,
  type UsageSourceGroup,
} from "../filter-index-ingest";
import { encodePersistedRequestedModel } from "../log";
import { logConversationLookupKeys } from "../log-conversation-id";
import { USAGE_CODEX_CLIENT_LABELS } from "../source-filter";
import type { UsageTimeWindow } from "../time-range";
import { readUsageIndexMeta, withUsageIndexReadTx, type UsageIndexMeta } from "./open";

const PROVIDER_REF_SQL = "(SELECT id FROM usage_providers WHERE name = ?)";
const MODEL_REF_SQL = "(SELECT id FROM usage_models WHERE name = ?)";
const STRING_REF_SQL = "(SELECT id FROM usage_strings WHERE value = ?)";
const HISTORY_ROW_COLUMNS = "byte_offset, byte_length, line_hash, request_id, timestamp";
const HISTORY_PAGE_ORDER = "ORDER BY timestamp DESC, byte_offset DESC";

interface CandidateBranch {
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

export interface UsageIndexCandidateReader {
  readonly meta: UsageIndexMeta;
  readonly candidateRows: number;
  nextPage(): number[];
}

export interface UsageIndexHealthSample {
  status: number;
  closeReason: string | null;
  terminalStatus: string | null;
  durationMs: number;
  timestamp: number;
}

export interface UsageIndexAnalyticsRow {
  location: HistoryRowLocation;
  provider: string;
  model: string;
  apiKeyId: string | null;
  profileId: string | null;
  profileRevision: string | null;
  status: number;
  durationMs: number;
  firstOutputMs: number | null;
  closeReason: string | null;
  terminalStatus: string | null;
  usageStatus: string;
  attemptCount: number;
}

function buildDevicePredicates(query: UsageFilterIndexQuery, clauses: string[], values: Array<string | number>): void {
  const device = query.sourceFilter?.device;
  if (device?.kind === "no-key") {
    clauses.push("r.norm_api_key_id IS NULL");
  } else if (device?.kind === "key") {
    clauses.push(`r.norm_api_key_id = ${STRING_REF_SQL}`);
    values.push(device.id);
  } else if (device?.kind === "unconfigured") {
    clauses.push(`r.admission_kind_id = ${STRING_REF_SQL} AND r.norm_api_key_id IS NOT NULL`);
    values.push("configured");
    const ids = query.configuredApiKeyIds ?? [];
    if (ids.length > 0) {
      // Subquery omits unknown ids so SQL `NOT IN` never sees NULL.
      clauses.push(`r.norm_api_key_id NOT IN (SELECT id FROM usage_strings WHERE value IN (${ids.map(() => "?").join(", ")}))`);
      values.push(...ids);
    }
  }
}

function buildClientAlternatives(
  client: NonNullable<UsageFilterIndexQuery["sourceFilter"]>["client"] | undefined,
): Array<{ clauses: string[]; values: Array<string | number> }> {
  if (client === "codex") {
    return [
      ...USAGE_CODEX_CLIENT_LABELS.map(label => ({ clauses: [`r.client_id = ${STRING_REF_SQL}`], values: [label] })),
      { clauses: ["r.client_id IS NULL AND r.norm_surface_id IS NULL"], values: [] },
    ];
  }
  if (client === "unknown") {
    return [
      { clauses: [`r.client_id = ${STRING_REF_SQL}`], values: ["unknown"] },
      { clauses: ["r.client_id IS NULL AND r.norm_surface_id IS NOT NULL"], values: [] },
    ];
  }
  if (client !== undefined && client !== "all") {
    return [{ clauses: [`r.client_id = ${STRING_REF_SQL}`], values: [client] }];
  }
  return [{ clauses: [], values: [] }];
}

function rowAccessIndex(query: UsageFilterIndexQuery): string | null {
  if (query.apiKeyId !== null) return "idx_usage_rows_filter_key";
  const device = query.sourceFilter?.device;
  if (device?.kind === "no-key" || device?.kind === "key") return "idx_usage_rows_filter_key";
  if (device?.kind === "unconfigured") return "idx_usage_rows_filter_admission";
  return query.window ? "idx_usage_rows_filter_window" : null;
}

function buildFilterCandidateBranches(query: UsageFilterIndexQuery, indexedOffset: number): CandidateBranch[] {
  const attrClauses: string[] = [];
  const attrValues: Array<string | number> = [];
  const rowClauses: string[] = ["r.is_filter_row = 1"];
  const rowValues: Array<string | number> = [];
  const usesAttributions = query.provider !== null || query.model !== null;

  if (query.provider !== null) { attrClauses.push(`a.provider_id = ${PROVIDER_REF_SQL}`); attrValues.push(query.provider); }
  if (query.model !== null) { attrClauses.push(`a.model_id = ${MODEL_REF_SQL}`); attrValues.push(query.model); }
  if (query.apiKeyId !== null) { rowClauses.push(`r.norm_api_key_id = ${STRING_REF_SQL}`); rowValues.push(query.apiKeyId); }
  buildDevicePredicates(query, rowClauses, rowValues);
  const clientAlternatives = buildClientAlternatives(query.sourceFilter?.client);
  if (query.window) { rowClauses.push("r.timestamp >= ? AND r.timestamp <= ?"); rowValues.push(query.window.since, query.window.until); }
  rowClauses.push("r.byte_offset < ?");
  rowValues.push(indexedOffset);

  const altSql = clientAlternatives
    .map(alt => (alt.clauses.length > 0 ? `(${alt.clauses.join(" AND ")})` : ""))
    .filter(Boolean)
    .join(" OR ");
  const rowSql = [rowClauses.join(" AND "), altSql === "" ? "" : `(${altSql})`].filter(Boolean).join(" AND ");

  if (!usesAttributions) {
    const baseIndex = rowAccessIndex(query);
    return clientAlternatives.map(alt => {
      const index = alt.clauses.length > 0 ? "idx_usage_rows_filter_client" : baseIndex;
      const clauses = [...rowClauses, ...alt.clauses];
      return {
        sql: `SELECT r.byte_offset AS byteOffset FROM usage_rows r${index ? ` INDEXED BY ${index}` : ""} WHERE ${clauses.join(" AND ")} AND r.byte_offset > ? ORDER BY byteOffset LIMIT ?`,
        values: [...rowValues, ...alt.values],
      };
    });
  }

  const attrIndex = query.provider !== null && query.model !== null
    ? "idx_usage_attr_provider_model"
    : query.provider !== null ? "idx_usage_attr_provider_offset" : "idx_usage_attr_model_offset";
  const clientValues = clientAlternatives.flatMap(alt => alt.values);
  return [
    {
      sql: `SELECT DISTINCT a.byte_offset AS byteOffset FROM usage_attributions a INDEXED BY ${attrIndex} WHERE ${attrClauses.join(" AND ")} AND a.byte_offset < ? AND EXISTS (SELECT 1 FROM usage_rows r WHERE r.byte_offset = a.byte_offset AND ${rowSql}) AND a.byte_offset > ? ORDER BY byteOffset LIMIT ?`,
      values: [...attrValues, indexedOffset, ...rowValues, ...clientValues],
    },
    {
      sql: `SELECT r.byte_offset AS byteOffset FROM usage_rows r INDEXED BY idx_usage_rows_filter_unattributable WHERE r.unattributable = 1 AND ${rowSql} AND r.byte_offset > ? ORDER BY byteOffset LIMIT ?`,
      values: [...rowValues, ...clientValues],
    },
  ];
}

function refillBranch(branch: BranchCursor): void {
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

function popLowestOffset(branches: readonly BranchCursor[]): number | null {
  let lowest: number | null = null;
  for (const branch of branches) {
    const value = branch.pending[branch.head];
    if (value !== undefined && (lowest === null || value < lowest)) lowest = value;
  }
  if (lowest === null) return null;
  for (const branch of branches) if (branch.pending[branch.head] === lowest) branch.head += 1;
  return lowest;
}

export function queryUsageFilterCandidates(db: Database, query: UsageFilterIndexQuery): UsageIndexCandidateReader {
  const meta = readUsageIndexMeta(db);
  const startCursor = (query.afterOffset ?? 0) - 1;
  const branches: BranchCursor[] = buildFilterCandidateBranches(query, meta.indexedOffset).map(branch => ({
    statement: db.query(branch.sql), values: branch.values, pending: [], head: 0, fetchCursor: startCursor, exhausted: false,
  }));
  let cursor = startCursor;
  let candidateRows = 0;
  return {
    meta,
    get candidateRows() { return candidateRows; },
    nextPage(): number[] {
      const page = withUsageIndexReadTx(db, () => {
        const offsets: number[] = [];
        while (offsets.length < CANDIDATE_PAGE_SIZE) {
          for (const branch of branches) refillBranch(branch);
          const lowest = popLowestOffset(branches);
          if (lowest === null) break;
          if (lowest > cursor) { cursor = lowest; offsets.push(lowest); }
        }
        return offsets;
      });
      candidateRows += page.length;
      return page;
    },
  };
}

export function collectUsageFilterCandidateOffsets(db: Database, query: UsageFilterIndexQuery): number[] {
  const reader = queryUsageFilterCandidates(db, query);
  const offsets: number[] = [];
  for (;;) {
    const page = reader.nextPage();
    if (page.length === 0) break;
    offsets.push(...page);
  }
  return offsets;
}

export function queryUsageSourceGroups(db: Database, window: UsageTimeWindow): UsageSourceGroup[] | null {
  const meta = readUsageIndexMeta(db);
  const stmt = db.query(`SELECT c.value AS client, s.value AS surface, k.value AS apiKeyId, a.value AS admissionKind, COUNT(*) AS requests
    FROM usage_rows r
    LEFT JOIN usage_strings c ON c.id = r.client_id
    LEFT JOIN usage_strings s ON s.id = r.norm_surface_id
    LEFT JOIN usage_strings k ON k.id = r.norm_api_key_id
    LEFT JOIN usage_strings a ON a.id = r.admission_kind_id
    WHERE r.is_filter_row = 1 AND r.byte_offset >= ? AND r.byte_offset < ? AND r.timestamp >= ? AND r.timestamp <= ?
    GROUP BY r.client_id, r.norm_surface_id, r.norm_api_key_id, r.admission_kind_id`);
  const groups = new Map<string, UsageSourceGroup>();
  for (let start = 0; start < meta.indexedOffset; start += USAGE_SOURCE_GROUP_SLICE_BYTES) {
    const end = Math.min(start + USAGE_SOURCE_GROUP_SLICE_BYTES, meta.indexedOffset);
    const rows = withUsageIndexReadTx(db, () => stmt.all(start, end, window.since, window.until) as UsageSourceGroup[]);
    for (const row of rows) {
      const key = JSON.stringify([row.client, row.surface, row.apiKeyId, row.admissionKind]);
      const existing = groups.get(key);
      if (existing) existing.requests += row.requests;
      else groups.set(key, { ...row });
    }
    if (groups.size > MAX_USAGE_SOURCE_GROUPS) return null;
  }
  return [...groups.values()];
}

export function queryUsageApiKeyRollups(
  db: Database,
  configuredIds: readonly string[],
  cutoff: number,
): { groups: UsageApiKeyRollupGroup[]; attributionSince: number | null } | null {
  const ids = [...new Set(configuredIds.filter(Boolean))];
  if (configuredIds.length > 900) return null;
  const meta = readUsageIndexMeta(db);
  const usable = "r.timestamp BETWEEN -8640000000000000 AND 8640000000000000";
  const groupStmt = ids.length > 0
    ? db.query(`SELECT k.value AS apiKeyId, COUNT(*) AS totalRequests,
        SUM(CASE WHEN ${usable} AND r.timestamp >= ? THEN 1 ELSE 0 END) AS requests7d,
        MAX(CASE WHEN ${usable} THEN r.timestamp END) AS lastUsedAt,
        SUM(CASE WHEN ${usable} AND (r.timestamp < -62167219200000 OR r.timestamp >= 253402300800000) THEN 1 ELSE 0 END) AS extendedYears
      FROM usage_rows r JOIN usage_strings k ON k.id = r.norm_api_key_id
      WHERE r.is_filter_row = 1 AND r.byte_offset >= ? AND r.byte_offset < ?
        AND r.admission_kind_id = ${STRING_REF_SQL} AND k.value IN (${ids.map(() => "?").join(",")})
      GROUP BY r.norm_api_key_id`)
    : null;
  const sinceStmt = db.query(`SELECT MIN(r.timestamp) AS since FROM usage_rows r JOIN usage_strings a ON a.id = r.admission_kind_id
    WHERE r.is_filter_row = 1 AND r.byte_offset >= ? AND r.byte_offset < ? AND a.value <> '' AND ${usable}`);
  const groups = new Map<string, UsageApiKeyRollupGroup>();
  let attributionSince: number | null = null;
  for (let start = 0; start < meta.indexedOffset; start += USAGE_SOURCE_GROUP_SLICE_BYTES) {
    const end = Math.min(start + USAGE_SOURCE_GROUP_SLICE_BYTES, meta.indexedOffset);
    const slice = withUsageIndexReadTx(db, () => ({
      rows: groupStmt ? groupStmt.all(cutoff, start, end, "configured", ...ids) as Array<UsageApiKeyRollupGroup & { extendedYears: number }> : [],
      since: (sinceStmt.get(start, end) as { since: number | null }).since,
    }));
    if (slice.since !== null && (attributionSince === null || slice.since < attributionSince)) attributionSince = slice.since;
    if (slice.rows.some(row => row.extendedYears > 0)) return null;
    for (const row of slice.rows) {
      const prev = groups.get(row.apiKeyId);
      if (!prev) {
        groups.set(row.apiKeyId, { apiKeyId: row.apiKeyId, totalRequests: row.totalRequests, requests7d: row.requests7d, lastUsedAt: row.lastUsedAt });
      } else {
        prev.totalRequests += row.totalRequests;
        prev.requests7d += row.requests7d;
        if (row.lastUsedAt !== null && (prev.lastUsedAt === null || row.lastUsedAt > prev.lastUsedAt)) prev.lastUsedAt = row.lastUsedAt;
      }
    }
  }
  return { groups: [...groups.values()], attributionSince };
}

function historyWhere(filters: RequestHistoryFilters, indexedOffset: number): { clauses: string[]; values: Array<string | number> } {
  const clauses: string[] = ["is_history_primary = 1", "byte_offset < ?"];
  const values: Array<string | number> = [indexedOffset];
  const add = (clause: string, value: string | number | undefined): void => {
    if (value === undefined) return;
    clauses.push(clause);
    values.push(value);
  };
  add(`provider_id = ${PROVIDER_REF_SQL}`, filters.provider);
  add(`model_id = ${MODEL_REF_SQL}`, filters.model);
  add(`requested_model_id = ${MODEL_REF_SQL}`, filters.requestedModel === undefined ? undefined : encodePersistedRequestedModel(filters.requestedModel));
  if (filters.classifierStage === "all") { clauses.push("classifier_stage IN (?, ?)"); values.push("stage1", "stage2"); }
  else add("classifier_stage = ?", filters.classifierStage);
  add("status = ?", filters.status);
  add(`raw_surface_id = ${STRING_REF_SQL}`, filters.surface);
  add(`inbound_protocol_id = ${STRING_REF_SQL}`, filters.inboundProtocol);
  add(`raw_api_key_id = ${STRING_REF_SQL}`, filters.apiKeyId);
  add(`profile_id = ${STRING_REF_SQL}`, filters.profileId);
  if (filters.fallback !== undefined) clauses.push(filters.fallback ? "attempt_count > 1" : "attempt_count <= 1");
  add("timestamp >= ?", filters.from);
  add("timestamp <= ?", filters.to);
  return { clauses, values };
}

export function queryUsageHistoryPage(
  db: Database,
  filters: RequestHistoryFilters,
  cursor: HistoryCursor | null,
  limit: number,
): HistoryRowLocation[] {
  const indexedOffset = readUsageIndexMeta(db).indexedOffset;
  const { clauses, values } = historyWhere(filters, indexedOffset);
  if (cursor) {
    clauses.push(`(timestamp < ? OR (timestamp = ? AND byte_offset < COALESCE((SELECT byte_offset FROM usage_rows WHERE request_id = ? AND byte_offset < ?), ${Number.MAX_SAFE_INTEGER})))`);
    values.push(cursor.t, cursor.t, cursor.i, indexedOffset);
  }
  let select = `SELECT ${HISTORY_ROW_COLUMNS} FROM usage_rows WHERE ${clauses.join(" AND ")}`;
  let parameters = values;
  if (filters.conversationId !== undefined) {
    const keys = [...new Set(logConversationLookupKeys(filters.conversationId))];
    if (keys.length === 0) return [];
    const branch = `${select} AND conversation_id = ${STRING_REF_SQL}`;
    select = keys.map(() => branch).join(" UNION ALL ");
    parameters = keys.flatMap(key => [...values, key]);
  }
  return db.query<HistoryRowLocation, Array<string | number>>(`${select} ${HISTORY_PAGE_ORDER} LIMIT ?`).all(...parameters, limit);
}

export function queryUsageHistoryRowById(db: Database, requestId: string): HistoryRowLocation | null {
  const indexedOffset = readUsageIndexMeta(db).indexedOffset;
  return db.query<HistoryRowLocation, [string, number]>(
    `SELECT ${HISTORY_ROW_COLUMNS} FROM usage_rows WHERE request_id = ? AND is_history_primary = 1 AND byte_offset < ?`,
  ).get(requestId, indexedOffset) ?? null;
}

export function queryUsageHealthSamples(
  db: Database,
  input: { provider: string; model: string; accountRef?: string; since: number; maxSamples: number },
): UsageIndexHealthSample[] {
  const indexedOffset = readUsageIndexMeta(db).indexedOffset;
  const where = ["is_history_primary = 1", "byte_offset < ?", `provider_id = ${PROVIDER_REF_SQL}`, `model_id = ${MODEL_REF_SQL}`, "timestamp >= ?"];
  const values: Array<string | number> = [indexedOffset, input.provider, input.model, input.since];
  if (input.accountRef) { where.push(`raw_api_key_id = ${STRING_REF_SQL}`); values.push(input.accountRef); }
  const terminalCols = `(SELECT value FROM usage_strings WHERE id = close_reason_id) AS closeReason, (SELECT value FROM usage_strings WHERE id = terminal_status_id) AS terminalStatus`;
  type RowShape = UsageIndexHealthSample & { byteOffset: number; attemptCount: number; sentUpstream: number };
  const rows = db.query<RowShape, Array<string | number>>(
    `SELECT byte_offset AS byteOffset, status, duration_ms AS durationMs, timestamp, attempt_count AS attemptCount, sent_upstream AS sentUpstream, ${terminalCols}
     FROM usage_rows WHERE ${where.join(" AND ")} ORDER BY timestamp DESC LIMIT ?`,
  ).all(...values, input.maxSamples);

  const attemptRows = db.query<Pick<RowShape, "byteOffset" | "timestamp" | "closeReason" | "terminalStatus">, Array<string | number>>(
    `SELECT r.byte_offset AS byteOffset, r.timestamp, ${terminalCols}
     FROM (SELECT DISTINCT timestamp, byte_offset FROM usage_attempts
       WHERE byte_offset < ? AND provider_id = ${PROVIDER_REF_SQL} AND model_id = ${MODEL_REF_SQL} AND timestamp >= ?
         AND NOT EXISTS (SELECT 1 FROM usage_rows own WHERE own.byte_offset = usage_attempts.byte_offset AND own.provider_id = usage_attempts.provider_id AND own.model_id = usage_attempts.model_id)
       ORDER BY timestamp DESC, byte_offset DESC LIMIT ?
     ) hit JOIN usage_rows r ON r.byte_offset = hit.byte_offset
     WHERE r.is_history_primary = 1 AND r.byte_offset < ? ORDER BY r.timestamp DESC, r.byte_offset DESC`,
  ).all(indexedOffset, input.provider, input.model, input.since, input.maxSamples, indexedOffset);

  const expand = (row: Pick<RowShape, "byteOffset" | "timestamp" | "closeReason" | "terminalStatus">) => {
    const attempts = db.query<{ status: number | null; durationMs: number | null; sent: number; finalSend: number }, [number, string, string]>(
      `SELECT status, duration_ms AS durationMs, sent, final_send AS finalSend FROM usage_attempts
       WHERE byte_offset = ? AND provider_id = ${PROVIDER_REF_SQL} AND model_id = ${MODEL_REF_SQL} ORDER BY ordinal`,
    ).all(row.byteOffset, input.provider, input.model);
    if (attempts.length === 0) return undefined;
    return attempts.flatMap(({ status, durationMs, sent, finalSend }) =>
      sent === 1 && status !== null && durationMs !== null
        ? [{ status, durationMs, closeReason: finalSend === 1 ? row.closeReason : null, terminalStatus: finalSend === 1 ? row.terminalStatus : null, timestamp: row.timestamp }]
        : [],
    );
  };

  const samples: UsageIndexHealthSample[] = [];
  for (const row of rows) {
    if (row.sentUpstream === 0) continue;
    const own = row.attemptCount > 1 ? expand(row) : undefined;
    samples.push(...(own ?? [{ status: row.status, durationMs: row.durationMs, closeReason: row.closeReason, terminalStatus: row.terminalStatus, timestamp: row.timestamp }]));
  }
  for (const row of attemptRows) samples.push(...(expand(row) ?? []));
  samples.sort((a, b) => b.timestamp - a.timestamp);
  return samples;
}

type RawAnalyticsRow = HistoryRowLocation & {
  provider: string | null; model: string | null; apiKeyId: string | null; profileId: string | null; profileRevision: string | null;
  status: number; durationMs: number; firstOutputMs: number | null; closeReason: string | null; terminalStatus: string | null;
  usageStatus: string | null; attemptCount: number;
};

export function queryUsageAnalyticsRows(
  db: Database,
  filters: Pick<RequestHistoryFilters, "provider" | "model" | "profileId" | "surface" | "from" | "to">,
  maxRows: number,
): { rows: UsageIndexAnalyticsRow[]; historyTruncated: boolean } {
  const { clauses, values } = historyWhere(filters, readUsageIndexMeta(db).indexedOffset);
  const selected = db.query<RawAnalyticsRow, Array<string | number>>(`SELECT ${HISTORY_ROW_COLUMNS},
    (SELECT name FROM usage_providers WHERE id = provider_id) AS provider,
    (SELECT name FROM usage_models WHERE id = model_id) AS model,
    (SELECT value FROM usage_strings WHERE id = raw_api_key_id) AS apiKeyId,
    (SELECT value FROM usage_strings WHERE id = profile_id) AS profileId,
    (SELECT value FROM usage_strings WHERE id = profile_revision_id) AS profileRevision,
    status, duration_ms AS durationMs, first_output_ms AS firstOutputMs,
    (SELECT value FROM usage_strings WHERE id = close_reason_id) AS closeReason,
    (SELECT value FROM usage_strings WHERE id = terminal_status_id) AS terminalStatus,
    (SELECT value FROM usage_strings WHERE id = usage_status_id) AS usageStatus,
    attempt_count AS attemptCount
    FROM usage_rows WHERE ${clauses.join(" AND ")} ${HISTORY_PAGE_ORDER} LIMIT ?`).all(...values, maxRows + 1);
  return {
    historyTruncated: selected.length > maxRows,
    rows: selected.slice(0, maxRows).map(row => ({
      location: { byte_offset: row.byte_offset, byte_length: row.byte_length, line_hash: row.line_hash, request_id: row.request_id, timestamp: row.timestamp },
      provider: row.provider ?? "", model: row.model ?? "", apiKeyId: row.apiKeyId, profileId: row.profileId,
      profileRevision: row.profileRevision, status: row.status, durationMs: row.durationMs, firstOutputMs: row.firstOutputMs,
      closeReason: row.closeReason, terminalStatus: row.terminalStatus, usageStatus: row.usageStatus ?? "", attemptCount: row.attemptCount,
    })),
  };
}
