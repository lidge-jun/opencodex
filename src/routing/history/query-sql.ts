/** Page selection over the request-history index. Every plan here reads one index in page order. */
import type { Database } from "bun:sqlite";
import { encodePersistedRequestedModel } from "../../usage/log";
import { logConversationLookupKeys } from "../../usage/log-conversation-id";
import type { ClassifierStageFilter } from "../../usage/classifier-stage";
import type { HistoryCursor } from "./cursor";
import { NAME_REF_SQL } from "./names";

export interface RequestHistoryFilters {
  classifierStage?: ClassifierStageFilter;
  provider?: string;
  model?: string;
  requestedModel?: string;
  status?: number;
  conversationId?: string;
  surface?: string;
  inboundProtocol?: string;
  apiKeyId?: string;
  profileId?: string;
  fallback?: boolean;
  from?: number;
  to?: number;
}

/** Where a row's ledger line is, and what that line must still be. */
export interface HistoryRowLocation {
  byte_offset: number;
  byte_length: number;
  line_hash: number;
  request_id: string;
  timestamp: number;
}

export const ROW_LOCATION_COLUMNS = "byte_offset, byte_length, line_hash, request_id, timestamp";
/** Newest first; rows sharing a timestamp come in reverse ledger order. */
export const HISTORY_PAGE_ORDER = "ORDER BY timestamp DESC, byte_offset DESC";

export function historyWhere(filters: RequestHistoryFilters): { clauses: string[]; values: Array<string | number> } {
  const clauses: string[] = [];
  const values: Array<string | number> = [];
  const add = (clause: string, value: string | number | undefined): void => {
    if (value === undefined) return;
    clauses.push(clause);
    values.push(value);
  };
  add(`provider_ref = ${NAME_REF_SQL}`, filters.provider);
  add(`model_ref = ${NAME_REF_SQL}`, filters.model);
  // Rows store the bounded encoded form, so the lookup value must be encoded the
  // same way — short selectors encode to themselves and still match verbatim.
  add(`requested_model_ref = ${NAME_REF_SQL}`,
    filters.requestedModel === undefined ? undefined : encodePersistedRequestedModel(filters.requestedModel));
  if (filters.classifierStage === "all") {
    clauses.push("classifier_stage IN (?, ?)");
    values.push("stage1", "stage2");
  } else {
    add("classifier_stage = ?", filters.classifierStage);
  }
  add("status = ?", filters.status);
  add(`surface_ref = ${NAME_REF_SQL}`, filters.surface);
  add(`inbound_protocol_ref = ${NAME_REF_SQL}`, filters.inboundProtocol);
  add(`api_key_ref = ${NAME_REF_SQL}`, filters.apiKeyId);
  add(`profile_ref = ${NAME_REF_SQL}`, filters.profileId);
  if (filters.fallback !== undefined) clauses.push(filters.fallback ? "attempt_count > 1" : "attempt_count <= 1");
  add("timestamp >= ?", filters.from);
  add("timestamp <= ?", filters.to);
  return { clauses, values };
}

export function selectHistoryPage(
  handle: Database,
  filters: RequestHistoryFilters,
  cursor: HistoryCursor | null,
  limit: number,
): HistoryRowLocation[] {
  const { clauses, values } = historyWhere(filters);
  if (cursor) {
    // The cursor names a request, so it survives a rebuild that moved every offset. If that request
    // is gone, rows of the same millisecond are shown again instead of being skipped.
    clauses.push(`(timestamp < ? OR (timestamp = ? AND byte_offset < COALESCE((SELECT byte_offset FROM history_rows WHERE request_id = ?), ${Number.MAX_SAFE_INTEGER})))`);
    values.push(cursor.t, cursor.t, cursor.i);
  }
  const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
  let select = `SELECT ${ROW_LOCATION_COLUMNS} FROM history_rows${where}`;
  let parameters = values;
  if (filters.conversationId !== undefined) {
    const keys = [...new Set(logConversationLookupKeys(filters.conversationId))];
    if (keys.length === 0) return [];
    // Each equality branch can walk the conversation/time index in page order. SQLite merges
    // the disjoint streams under one cursor and limit instead of sorting a large IN selection.
    const branch = `${select}${where ? " AND" : " WHERE"} conversation_ref = ${NAME_REF_SQL}`;
    select = keys.map(() => branch).join(" UNION ALL ");
    parameters = keys.flatMap(key => [...values, key]);
  }
  return handle.query<HistoryRowLocation, Array<string | number>>(`${select} ${HISTORY_PAGE_ORDER} LIMIT ?`)
    .all(...parameters, limit);
}
