import type { Database } from "bun:sqlite";
import {
  parseOperationsJournal,
  type LinkOperation,
  type OperationsJournal,
} from "../../../link/operations-journal";
import { parseLinkStore, type LinkRecord, type LinkStore } from "../../../link/store";
import { parseTombstones, type LinkTombstone, type LinkTombstoneStore } from "../../../link/tombstones";
import type { OcxDbEngine } from "../connection";
import {
  OcxDaoSecretError,
  assertNoSecretPayload,
  clonePlainJsonObject,
  getStateDoc,
  listStateDocs,
  parseStrictIsoTimestampMs,
  type StateDocRow,
} from "./state-doc-codec";

export const LINK_RECORD_STORE_ID = "link_record";
export const LINK_OPERATION_STORE_ID = "link_operation";
export const LINK_TOMBSTONE_STORE_ID = "link_tombstone";
export const LINK_META_DOC_KEY = "__meta__";
const RAW_SECRET_PREFIX = /^(?:sk-|ocx_(?:sk|key|tok|secret|data|admin|session|device|proof|pair)_|gh[pousr]_|AIza|Bearer\s)/i;

export class LinkDaoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LinkDaoError";
  }
}

export class LinkDaoRevisionConflictError extends Error {
  readonly code = "OCX_LINK_REVISION_CONFLICT";
  constructor(readonly linkId: string, readonly expectedRevision: number, readonly actualRevision: number) {
    super(`link_record ${linkId} revision conflict: expected ${expectedRevision}, found ${actualRevision}`);
    this.name = "LinkDaoRevisionConflictError";
  }
}

export interface LinkRecordRow {
  readonly linkId: string;
  readonly alias: string;
  readonly apiKeyId: string;
  readonly revision: number;
  readonly body: LinkRecord;
  readonly contentSha256: string;
  readonly updatedAtMs: number;
  readonly updatedByEngine: OcxDbEngine;
}

export interface LinkOperationRow {
  readonly operationId: string;
  readonly body: LinkOperation;
  readonly generation: number;
  readonly contentSha256: string;
  readonly updatedAtMs: number;
  readonly updatedByEngine: OcxDbEngine;
}

export interface LinkTombstoneRow {
  readonly linkId: string;
  readonly alias: string;
  readonly revokedAtMs: number;
  readonly body: LinkTombstone;
  readonly generation: number;
  readonly contentSha256: string;
  readonly updatedAtMs: number;
  readonly updatedByEngine: OcxDbEngine;
}

export interface LinkShadowDiff {
  readonly storeId: typeof LINK_RECORD_STORE_ID | typeof LINK_OPERATION_STORE_ID | typeof LINK_TOMBSTONE_STORE_ID;
  readonly entityKey: string;
  readonly kind: "missing_in_sqlite" | "extra_in_sqlite" | "payload_mismatch" | "meta_mismatch" | "order_mismatch";
  readonly legacySha256: string | null;
  readonly sqliteSha256: string | null;
}

export interface LinkShadowCompareReport {
  readonly inSync: boolean;
  readonly legacyLinksSha256: string;
  readonly sqliteLinksSha256: string;
  readonly legacyOperationsSha256: string;
  readonly sqliteOperationsSha256: string;
  readonly legacyTombstonesSha256: string;
  readonly sqliteTombstonesSha256: string;
  readonly diffs: readonly LinkShadowDiff[];
}

export interface LinkReconcileReport {
  readonly linksWritten: number;
  readonly linksDeleted: number;
  readonly operationsWritten: number;
  readonly operationsDeleted: number;
  readonly tombstonesWritten: number;
  readonly tombstonesDeleted: number;
  readonly linksSha256: string;
  readonly operationsSha256: string;
  readonly tombstonesSha256: string;
}

export interface LinkLegacyExport {
  readonly linkStore: LinkStore;
  readonly linksJson: string;
  readonly linksSha256: string;
  readonly operationsJournal: OperationsJournal;
  readonly operationsJson: string;
  readonly operationsSha256: string;
  readonly tombstoneStore: LinkTombstoneStore;
  readonly tombstonesJson: string;
  readonly tombstonesSha256: string;
}

export interface LinkDaoSyncOptions {
  readonly nowUnixMs?: number;
  readonly engine?: OcxDbEngine;
  readonly recordConflicts?: boolean;
}

export interface LinkMetaEnvelope {
  readonly version: 1;
  readonly listenerPort: number | null;
  readonly order: readonly string[];
}

export interface OrderMetaEnvelope {
  readonly version: 1;
  readonly order: readonly string[];
}

export interface StoredLinkRecordEnvelope {
  readonly link_id: string;
  readonly alias: string;
  readonly api_key_id: string;
  readonly revision: number;
  readonly body: LinkRecord;
}

export interface StoredLinkOperationEnvelope {
  readonly operation_id: string;
  readonly body: LinkOperation;
}

export interface StoredLinkTombstoneEnvelope {
  readonly link_id: string;
  readonly alias: string;
  readonly revoked_at_ms: number;
  readonly body: LinkTombstone;
}

function assertApiKeyIdRefOnly(apiKeyId: string, fieldPath: string): void {
  assertNoSecretPayload(apiKeyId, fieldPath);
  if (RAW_SECRET_PREFIX.test(apiKeyId)) throw new OcxDaoSecretError(fieldPath);
}

export function validateLinkRecord(input: LinkRecord): LinkRecord {
  assertNoSecretPayload(input, "link_record.body");
  const normalized = parseLinkStore(JSON.stringify({ version: 1, listenerPort: null, links: [input] })).links[0]!;
  const cloned = clonePlainJsonObject(normalized, "link_record.body") as unknown as LinkRecord;
  assertNoSecretPayload(cloned, "link_record.body");
  assertApiKeyIdRefOnly(cloned.apiKeyId, "link_record.api_key_id");
  return cloned;
}

export function validateLinkOperation(input: LinkOperation): LinkOperation {
  assertNoSecretPayload(input, "link_operation.body");
  const normalized = parseOperationsJournal(JSON.stringify({ version: 1, operations: [input] })).operations[0]!;
  const cloned = clonePlainJsonObject(normalized, "link_operation.body") as unknown as LinkOperation;
  assertNoSecretPayload(cloned, "link_operation.body");
  if (cloned.reserved) assertApiKeyIdRefOnly(cloned.reserved.apiKeyId, "link_operation.reserved.apiKeyId");
  return cloned;
}

export function validateLinkTombstone(input: LinkTombstone): { readonly body: LinkTombstone; readonly revokedAtMs: number } {
  assertNoSecretPayload(input, "link_tombstone.body");
  const normalized = parseTombstones(JSON.stringify({ version: 1, tombstones: [input] })).tombstones[0]!;
  const cloned = clonePlainJsonObject(normalized, "link_tombstone.body") as unknown as LinkTombstone;
  assertNoSecretPayload(cloned, "link_tombstone.body");
  return { body: cloned, revokedAtMs: parseStrictIsoTimestampMs(cloned.revokedAt, "revoked_at_ms") };
}

export function validateListenerPort(port: number | null): number | null {
  if (port === null) return null;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new LinkDaoError("listenerPort must be null or an integer in 1..65535");
  }
  return port;
}

function validateOrderList(value: unknown, storeId: string): string[] {
  if (!Array.isArray(value) || !value.every(item => typeof item === "string" && item.length > 0 && item !== LINK_META_DOC_KEY)) {
    throw new LinkDaoError(`invalid ${storeId} __meta__.order`);
  }
  return [...value];
}

export function decodeLinkMeta(db: Database): LinkMetaEnvelope {
  const row = getStateDoc(db, LINK_RECORD_STORE_ID, LINK_META_DOC_KEY);
  if (!row) return { version: 1, listenerPort: null, order: [] };
  const parsed = JSON.parse(row.payloadJson) as Partial<LinkMetaEnvelope>;
  if (!parsed || typeof parsed !== "object" || parsed.version !== 1) {
    throw new LinkDaoError("invalid link_record __meta__");
  }
  const listenerPort = validateListenerPort(parsed.listenerPort ?? null);
  return { version: 1, listenerPort, order: validateOrderList(parsed.order, LINK_RECORD_STORE_ID) };
}

export function decodeLinkOrderMeta(db: Database, storeId: string): OrderMetaEnvelope {
  const row = getStateDoc(db, storeId, LINK_META_DOC_KEY);
  if (!row) return { version: 1, order: [] };
  const parsed = JSON.parse(row.payloadJson) as Partial<OrderMetaEnvelope>;
  if (!parsed || typeof parsed !== "object" || parsed.version !== 1) {
    throw new LinkDaoError(`invalid ${storeId} __meta__`);
  }
  return { version: 1, order: validateOrderList(parsed.order, storeId) };
}

export function reconcileLiveOrder(db: Database, storeId: string, candidateOrder: readonly string[]): string[] {
  const liveKeys = new Set<string>();
  for (const row of listStateDocs(db, storeId)) {
    if (row.docKey !== LINK_META_DOC_KEY) liveKeys.add(row.docKey);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const key of candidateOrder) {
    if (liveKeys.has(key) && !seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  for (const key of liveKeys) {
    if (!seen.has(key)) out.push(key);
  }
  return out;
}

export function decodeLinkRow(row: StateDocRow): LinkRecordRow {
  const parsed = JSON.parse(row.payloadJson) as StoredLinkRecordEnvelope;
  return {
    linkId: parsed.link_id,
    alias: parsed.alias,
    apiKeyId: parsed.api_key_id,
    revision: parsed.revision,
    body: parsed.body,
    contentSha256: row.contentSha256,
    updatedAtMs: row.updatedAtMs,
    updatedByEngine: row.updatedByEngine,
  };
}

export function decodeLinkOperationRow(row: StateDocRow): LinkOperationRow {
  const parsed = JSON.parse(row.payloadJson) as StoredLinkOperationEnvelope;
  return {
    operationId: parsed.operation_id,
    body: parsed.body,
    generation: row.generation,
    contentSha256: row.contentSha256,
    updatedAtMs: row.updatedAtMs,
    updatedByEngine: row.updatedByEngine,
  };
}

export function decodeLinkTombstoneRow(row: StateDocRow): LinkTombstoneRow {
  const parsed = JSON.parse(row.payloadJson) as StoredLinkTombstoneEnvelope;
  return {
    linkId: parsed.link_id,
    alias: parsed.alias,
    revokedAtMs: parsed.revoked_at_ms,
    body: parsed.body,
    generation: row.generation,
    contentSha256: row.contentSha256,
    updatedAtMs: row.updatedAtMs,
    updatedByEngine: row.updatedByEngine,
  };
}

function orderRows<T>(byKey: ReadonlyMap<string, T>, order: readonly string[]): T[] {
  const out: T[] = [];
  const seen = new Set<string>();
  for (const key of order) {
    const item = byKey.get(key);
    if (item && !seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  for (const [key, item] of byKey) {
    if (!seen.has(key)) out.push(item);
  }
  return out;
}

export function listLinkRowsOnDb(db: Database): LinkRecordRow[] {
  const meta = decodeLinkMeta(db);
  const byId = new Map<string, LinkRecordRow>();
  for (const row of listStateDocs(db, LINK_RECORD_STORE_ID)) {
    if (row.docKey === LINK_META_DOC_KEY) continue;
    const decoded = decodeLinkRow(row);
    byId.set(decoded.linkId, decoded);
  }
  return orderRows(byId, meta.order);
}

export function listLinkOperationRowsOnDb(db: Database): LinkOperationRow[] {
  const meta = decodeLinkOrderMeta(db, LINK_OPERATION_STORE_ID);
  const byId = new Map<string, LinkOperationRow>();
  for (const row of listStateDocs(db, LINK_OPERATION_STORE_ID)) {
    if (row.docKey === LINK_META_DOC_KEY) continue;
    const decoded = decodeLinkOperationRow(row);
    byId.set(decoded.operationId, decoded);
  }
  return orderRows(byId, meta.order);
}

export function listLinkTombstoneRowsOnDb(db: Database): LinkTombstoneRow[] {
  const meta = decodeLinkOrderMeta(db, LINK_TOMBSTONE_STORE_ID);
  const byId = new Map<string, LinkTombstoneRow>();
  for (const row of listStateDocs(db, LINK_TOMBSTONE_STORE_ID)) {
    if (row.docKey === LINK_META_DOC_KEY) continue;
    const decoded = decodeLinkTombstoneRow(row);
    byId.set(decoded.linkId, decoded);
  }
  return orderRows(byId, meta.order);
}
