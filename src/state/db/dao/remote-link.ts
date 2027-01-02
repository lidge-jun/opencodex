import type { Database } from "bun:sqlite";
import type { LinkOperation } from "../../../link/operations-journal";
import type { LinkRecord } from "../../../link/store";
import {
  LinkTombstoneLimitError,
  MAX_TOMBSTONES,
  type ForgetTombstoneOutcome,
  type LinkTombstone,
} from "../../../link/tombstones";
import { OcxDbReadOnlyError, withWriteTransaction, type OcxDbEngine, type OcxDbHandle, type OcxStorePhase } from "../connection";
import {
  assertStrictSafeInt,
  assertStrictTimestampMs,
  deleteStateDoc,
  ensureStoreState,
  getStateDoc,
  readStoreState,
  upsertStateDoc,
} from "./state-doc-codec";
import {
  LINK_META_DOC_KEY,
  LINK_OPERATION_STORE_ID,
  LINK_RECORD_STORE_ID,
  LINK_TOMBSTONE_STORE_ID,
  LinkDaoError,
  LinkDaoRevisionConflictError,
  decodeLinkMeta,
  decodeLinkOperationRow,
  decodeLinkOrderMeta,
  decodeLinkRow,
  decodeLinkTombstoneRow,
  listLinkOperationRowsOnDb,
  listLinkRowsOnDb,
  listLinkTombstoneRowsOnDb,
  reconcileLiveOrder,
  validateLinkOperation,
  validateLinkRecord,
  validateLinkTombstone,
  validateListenerPort,
  type LinkDaoSyncOptions,
  type LinkLegacyExport,
  type LinkMetaEnvelope,
  type LinkOperationRow,
  type LinkReconcileReport,
  type LinkRecordRow,
  type LinkShadowCompareReport,
  type LinkShadowDiff,
  type LinkTombstoneRow,
  type OrderMetaEnvelope,
  type StoredLinkOperationEnvelope,
  type StoredLinkRecordEnvelope,
  type StoredLinkTombstoneEnvelope,
} from "./remote-link-schema";
import {
  buildLinkLegacyExport,
  reconcileRemoteLinksFromLegacy,
  shadowCompareRemoteLinks,
  writeLinkLegacyFiles,
} from "./remote-link-sync";

export {
  LINK_OPERATION_STORE_ID,
  LINK_RECORD_STORE_ID,
  LINK_TOMBSTONE_STORE_ID,
  LinkDaoError,
  LinkDaoRevisionConflictError,
  type LinkDaoSyncOptions,
  type LinkLegacyExport,
  type LinkOperationRow,
  type LinkReconcileReport,
  type LinkRecordRow,
  type LinkShadowCompareReport,
  type LinkShadowDiff,
  type LinkTombstoneRow,
};

export interface LinkWriteOptions {
  readonly updatedAtMs?: number;
  readonly engine?: OcxDbEngine;
}

export interface LinkRecordPutOptions extends LinkWriteOptions {
  readonly expectedRevision?: number;
}

export interface OcxRemoteLinkDao {
  getPhases(): {
    readonly linkRecordPhase: OcxStorePhase;
    readonly linkOperationPhase: OcxStorePhase;
    readonly linkTombstonePhase: OcxStorePhase;
  };
  getListenerPort(): number | null;
  setListenerPort(port: number | null, options?: LinkWriteOptions): number | null;
  getLink(linkId: string): LinkRecordRow | null;
  listLinks(): LinkRecordRow[];
  putLink(record: LinkRecord, options?: LinkRecordPutOptions): LinkRecordRow;
  deleteLink(linkId: string, options?: LinkWriteOptions): boolean;
  getOperation(operationId: string): LinkOperationRow | null;
  listOperations(): LinkOperationRow[];
  putOperation(operation: LinkOperation, options?: LinkWriteOptions): LinkOperationRow;
  deleteOperation(operationId: string, options?: LinkWriteOptions): boolean;
  getTombstone(linkId: string): LinkTombstoneRow | null;
  listTombstones(): LinkTombstoneRow[];
  recordTombstone(tombstone: LinkTombstone, options?: LinkWriteOptions): { readonly outcome: "recorded" | "kept"; readonly row: LinkTombstoneRow };
  putTombstone(tombstone: LinkTombstone, options?: LinkWriteOptions): LinkTombstoneRow;
  removeTombstone(linkId: string, options?: LinkWriteOptions): boolean;
  removeOwnTombstone(written: LinkTombstone, options?: LinkWriteOptions): boolean;
  forgetTombstone(linkId: string, options?: LinkWriteOptions): ForgetTombstoneOutcome;
  exportLegacy(): LinkLegacyExport;
  writeLegacyFiles(homeDir: string): LinkLegacyExport;
  shadowCompare(homeDir: string, options?: LinkDaoSyncOptions): LinkShadowCompareReport;
  reconcileFromLegacy(homeDir: string, options?: LinkDaoSyncOptions): LinkReconcileReport;
}

function updateOrderMeta(db: Database, storeId: string, order: readonly string[], updatedAtMs: number, engine: OcxDbEngine): void {
  upsertStateDoc(db, {
    storeId,
    docKey: LINK_META_DOC_KEY,
    payloadJson: JSON.stringify({ version: 1, order: reconcileLiveOrder(db, storeId, order) } satisfies OrderMetaEnvelope),
    updatedAtMs,
    updatedByEngine: engine,
  });
}

function updateLinkMeta(db: Database, listenerPort: number | null, order: readonly string[], updatedAtMs: number, engine: OcxDbEngine): void {
  upsertStateDoc(db, {
    storeId: LINK_RECORD_STORE_ID,
    docKey: LINK_META_DOC_KEY,
    payloadJson: JSON.stringify({ version: 1, listenerPort, order: reconcileLiveOrder(db, LINK_RECORD_STORE_ID, order) } satisfies LinkMetaEnvelope),
    updatedAtMs,
    updatedByEngine: engine,
  });
}

function writeTombstoneRow(db: Database, body: LinkTombstone, revokedAtMs: number, updatedAtMs: number, engine: OcxDbEngine): LinkTombstoneRow {
  const meta = decodeLinkOrderMeta(db, LINK_TOMBSTONE_STORE_ID);
  const existing = getStateDoc(db, LINK_TOMBSTONE_STORE_ID, body.linkId);
  if (!existing && listLinkTombstoneRowsOnDb(db).length >= MAX_TOMBSTONES) throw new LinkTombstoneLimitError();
  const envelope: StoredLinkTombstoneEnvelope = { link_id: body.linkId, alias: body.alias, revoked_at_ms: revokedAtMs, body };
  const { generation, contentSha256 } = upsertStateDoc(db, {
    storeId: LINK_TOMBSTONE_STORE_ID,
    docKey: body.linkId,
    payloadJson: JSON.stringify(envelope),
    updatedAtMs,
    updatedByEngine: engine,
  });
  const nextOrder = meta.order.includes(body.linkId) ? meta.order : [...meta.order, body.linkId];
  updateOrderMeta(db, LINK_TOMBSTONE_STORE_ID, nextOrder, updatedAtMs, engine);
  return { linkId: body.linkId, alias: body.alias, revokedAtMs, body, generation, contentSha256, updatedAtMs, updatedByEngine: engine };
}

function setListenerPortOnHandle(handle: OcxDbHandle, port: number | null, options: LinkWriteOptions): number | null {
  const validated = validateListenerPort(port);
  const updatedAtMs = assertStrictTimestampMs(options.updatedAtMs ?? Date.now(), "updated_at_ms");
  const engine: OcxDbEngine = options.engine ?? "ts";
  return withWriteTransaction(handle, db => {
    ensureStoreState(db, LINK_RECORD_STORE_ID, updatedAtMs, engine);
    updateLinkMeta(db, validated, decodeLinkMeta(db).order, updatedAtMs, engine);
    return validated;
  });
}

function putLinkOnHandle(handle: OcxDbHandle, record: LinkRecord, options: LinkRecordPutOptions): LinkRecordRow {
  const body = validateLinkRecord(record);
  const expectedRevision = options.expectedRevision !== undefined
    ? assertStrictSafeInt(options.expectedRevision, "expectedRevision", 0)
    : undefined;
  const updatedAtMs = assertStrictTimestampMs(options.updatedAtMs ?? Date.now(), "updated_at_ms");
  const engine: OcxDbEngine = options.engine ?? "ts";
  return withWriteTransaction(handle, db => {
    ensureStoreState(db, LINK_RECORD_STORE_ID, updatedAtMs, engine);
    const existing = getStateDoc(db, LINK_RECORD_STORE_ID, body.id);
    const prevRev = existing ? decodeLinkRow(existing).revision : 0;
    if (expectedRevision !== undefined && prevRev !== expectedRevision) {
      throw new LinkDaoRevisionConflictError(body.id, expectedRevision, prevRev);
    }
    if (body.lease) {
      for (const other of listLinkRowsOnDb(db)) {
        if (other.linkId !== body.id && other.body.lease?.instanceId === body.lease.instanceId) {
          throw new LinkDaoError(`duplicate lease instanceId ${body.lease.instanceId}`);
        }
      }
    }
    const revision = assertStrictSafeInt(prevRev + 1, "revision", 1);
    const envelope: StoredLinkRecordEnvelope = { link_id: body.id, alias: body.alias, api_key_id: body.apiKeyId, revision, body };
    const { contentSha256 } = upsertStateDoc(db, {
      storeId: LINK_RECORD_STORE_ID,
      docKey: body.id,
      generation: revision,
      payloadJson: JSON.stringify(envelope),
      updatedAtMs,
      updatedByEngine: engine,
    });
    const meta = decodeLinkMeta(db);
    updateLinkMeta(db, meta.listenerPort, meta.order.includes(body.id) ? meta.order : [...meta.order, body.id], updatedAtMs, engine);
    return { linkId: body.id, alias: body.alias, apiKeyId: body.apiKeyId, revision, body, contentSha256, updatedAtMs, updatedByEngine: engine };
  });
}

function deleteLinkOnHandle(handle: OcxDbHandle, linkId: string, options: LinkWriteOptions): boolean {
  if (handle.readOnly) throw new OcxDbReadOnlyError();
  if (linkId === LINK_META_DOC_KEY) return false;
  const updatedAtMs = assertStrictTimestampMs(options.updatedAtMs ?? Date.now(), "updated_at_ms");
  const engine: OcxDbEngine = options.engine ?? "ts";
  return withWriteTransaction(handle, db => {
    ensureStoreState(db, LINK_RECORD_STORE_ID, updatedAtMs, engine);
    const deleted = deleteStateDoc(db, LINK_RECORD_STORE_ID, linkId);
    if (deleted) {
      const meta = decodeLinkMeta(db);
      updateLinkMeta(db, meta.listenerPort, meta.order.filter(id => id !== linkId), updatedAtMs, engine);
    }
    return deleted;
  });
}

function putOperationOnHandle(handle: OcxDbHandle, operation: LinkOperation, options: LinkWriteOptions): LinkOperationRow {
  const body = validateLinkOperation(operation);
  const updatedAtMs = assertStrictTimestampMs(options.updatedAtMs ?? Date.now(), "updated_at_ms");
  const engine: OcxDbEngine = options.engine ?? "ts";
  return withWriteTransaction(handle, db => {
    ensureStoreState(db, LINK_OPERATION_STORE_ID, updatedAtMs, engine);
    const envelope: StoredLinkOperationEnvelope = { operation_id: body.operationId, body };
    const { generation, contentSha256 } = upsertStateDoc(db, {
      storeId: LINK_OPERATION_STORE_ID,
      docKey: body.operationId,
      payloadJson: JSON.stringify(envelope),
      updatedAtMs,
      updatedByEngine: engine,
    });
    const meta = decodeLinkOrderMeta(db, LINK_OPERATION_STORE_ID);
    updateOrderMeta(db, LINK_OPERATION_STORE_ID, meta.order.includes(body.operationId) ? meta.order : [...meta.order, body.operationId], updatedAtMs, engine);
    return { operationId: body.operationId, body, generation, contentSha256, updatedAtMs, updatedByEngine: engine };
  });
}

function deleteOperationOnHandle(handle: OcxDbHandle, operationId: string, options: LinkWriteOptions): boolean {
  if (handle.readOnly) throw new OcxDbReadOnlyError();
  if (operationId === LINK_META_DOC_KEY) return false;
  const updatedAtMs = assertStrictTimestampMs(options.updatedAtMs ?? Date.now(), "updated_at_ms");
  const engine: OcxDbEngine = options.engine ?? "ts";
  return withWriteTransaction(handle, db => {
    ensureStoreState(db, LINK_OPERATION_STORE_ID, updatedAtMs, engine);
    const deleted = deleteStateDoc(db, LINK_OPERATION_STORE_ID, operationId);
    if (deleted) {
      const meta = decodeLinkOrderMeta(db, LINK_OPERATION_STORE_ID);
      updateOrderMeta(db, LINK_OPERATION_STORE_ID, meta.order.filter(id => id !== operationId), updatedAtMs, engine);
    }
    return deleted;
  });
}

function recordTombstoneOnHandle(handle: OcxDbHandle, tombstone: LinkTombstone, options: LinkWriteOptions) {
  const { body, revokedAtMs } = validateLinkTombstone(tombstone);
  const updatedAtMs = assertStrictTimestampMs(options.updatedAtMs ?? Date.now(), "updated_at_ms");
  const engine: OcxDbEngine = options.engine ?? "ts";
  return withWriteTransaction(handle, db => {
    ensureStoreState(db, LINK_TOMBSTONE_STORE_ID, updatedAtMs, engine);
    const existing = getStateDoc(db, LINK_TOMBSTONE_STORE_ID, body.linkId);
    if (existing) return { outcome: "kept" as const, row: decodeLinkTombstoneRow(existing) };
    return { outcome: "recorded" as const, row: writeTombstoneRow(db, body, revokedAtMs, updatedAtMs, engine) };
  });
}

function putTombstoneOnHandle(handle: OcxDbHandle, tombstone: LinkTombstone, options: LinkWriteOptions): LinkTombstoneRow {
  const { body, revokedAtMs } = validateLinkTombstone(tombstone);
  const updatedAtMs = assertStrictTimestampMs(options.updatedAtMs ?? Date.now(), "updated_at_ms");
  const engine: OcxDbEngine = options.engine ?? "ts";
  return withWriteTransaction(handle, db => {
    ensureStoreState(db, LINK_TOMBSTONE_STORE_ID, updatedAtMs, engine);
    return writeTombstoneRow(db, body, revokedAtMs, updatedAtMs, engine);
  });
}

function removeTombstoneOnHandle(handle: OcxDbHandle, linkId: string, options: LinkWriteOptions): boolean {
  if (handle.readOnly) throw new OcxDbReadOnlyError();
  if (linkId === LINK_META_DOC_KEY) return false;
  const updatedAtMs = assertStrictTimestampMs(options.updatedAtMs ?? Date.now(), "updated_at_ms");
  const engine: OcxDbEngine = options.engine ?? "ts";
  return withWriteTransaction(handle, db => {
    ensureStoreState(db, LINK_TOMBSTONE_STORE_ID, updatedAtMs, engine);
    const deleted = deleteStateDoc(db, LINK_TOMBSTONE_STORE_ID, linkId);
    if (deleted) {
      const meta = decodeLinkOrderMeta(db, LINK_TOMBSTONE_STORE_ID);
      updateOrderMeta(db, LINK_TOMBSTONE_STORE_ID, meta.order.filter(id => id !== linkId), updatedAtMs, engine);
    }
    return deleted;
  });
}

function removeOwnTombstoneOnHandle(handle: OcxDbHandle, written: LinkTombstone, options: LinkWriteOptions): boolean {
  if (handle.readOnly) throw new OcxDbReadOnlyError();
  if (written.attempt === undefined || written.linkId === LINK_META_DOC_KEY) return false;
  const updatedAtMs = assertStrictTimestampMs(options.updatedAtMs ?? Date.now(), "updated_at_ms");
  const engine: OcxDbEngine = options.engine ?? "ts";
  return withWriteTransaction(handle, db => {
    ensureStoreState(db, LINK_TOMBSTONE_STORE_ID, updatedAtMs, engine);
    if (!getStateDoc(db, LINK_RECORD_STORE_ID, written.linkId)) return false;
    const existing = getStateDoc(db, LINK_TOMBSTONE_STORE_ID, written.linkId);
    if (!existing || decodeLinkTombstoneRow(existing).body.attempt !== written.attempt) return false;
    deleteStateDoc(db, LINK_TOMBSTONE_STORE_ID, written.linkId);
    const meta = decodeLinkOrderMeta(db, LINK_TOMBSTONE_STORE_ID);
    updateOrderMeta(db, LINK_TOMBSTONE_STORE_ID, meta.order.filter(id => id !== written.linkId), updatedAtMs, engine);
    return true;
  });
}

function forgetTombstoneOnHandle(handle: OcxDbHandle, linkId: string, options: LinkWriteOptions): ForgetTombstoneOutcome {
  if (handle.readOnly) throw new OcxDbReadOnlyError();
  if (linkId === LINK_META_DOC_KEY) return "not_found";
  const updatedAtMs = assertStrictTimestampMs(options.updatedAtMs ?? Date.now(), "updated_at_ms");
  const engine: OcxDbEngine = options.engine ?? "ts";
  return withWriteTransaction(handle, db => {
    ensureStoreState(db, LINK_TOMBSTONE_STORE_ID, updatedAtMs, engine);
    if (getStateDoc(db, LINK_RECORD_STORE_ID, linkId)) return "link_present" as const;
    const deleted = deleteStateDoc(db, LINK_TOMBSTONE_STORE_ID, linkId);
    if (!deleted) return "not_found" as const;
    const meta = decodeLinkOrderMeta(db, LINK_TOMBSTONE_STORE_ID);
    updateOrderMeta(db, LINK_TOMBSTONE_STORE_ID, meta.order.filter(id => id !== linkId), updatedAtMs, engine);
    return "forgotten" as const;
  });
}

export function createOcxRemoteLinkDao(handle: OcxDbHandle): OcxRemoteLinkDao {
  return {
    getPhases: () => ({
      linkRecordPhase: readStoreState(handle.db, LINK_RECORD_STORE_ID)?.phase ?? "legacy",
      linkOperationPhase: readStoreState(handle.db, LINK_OPERATION_STORE_ID)?.phase ?? "legacy",
      linkTombstonePhase: readStoreState(handle.db, LINK_TOMBSTONE_STORE_ID)?.phase ?? "legacy",
    }),
    getListenerPort: () => decodeLinkMeta(handle.db).listenerPort,
    setListenerPort: (port, options = {}) => setListenerPortOnHandle(handle, port, options),
    getLink: linkId => {
      if (linkId === LINK_META_DOC_KEY) return null;
      const row = getStateDoc(handle.db, LINK_RECORD_STORE_ID, linkId);
      return row ? decodeLinkRow(row) : null;
    },
    listLinks: () => listLinkRowsOnDb(handle.db),
    putLink: (record, options = {}) => putLinkOnHandle(handle, record, options),
    deleteLink: (linkId, options = {}) => deleteLinkOnHandle(handle, linkId, options),
    getOperation: operationId => {
      if (operationId === LINK_META_DOC_KEY) return null;
      const row = getStateDoc(handle.db, LINK_OPERATION_STORE_ID, operationId);
      return row ? decodeLinkOperationRow(row) : null;
    },
    listOperations: () => listLinkOperationRowsOnDb(handle.db),
    putOperation: (operation, options = {}) => putOperationOnHandle(handle, operation, options),
    deleteOperation: (operationId, options = {}) => deleteOperationOnHandle(handle, operationId, options),
    getTombstone: linkId => {
      if (linkId === LINK_META_DOC_KEY) return null;
      const row = getStateDoc(handle.db, LINK_TOMBSTONE_STORE_ID, linkId);
      return row ? decodeLinkTombstoneRow(row) : null;
    },
    listTombstones: () => listLinkTombstoneRowsOnDb(handle.db),
    recordTombstone: (tombstone, options = {}) => recordTombstoneOnHandle(handle, tombstone, options),
    putTombstone: (tombstone, options = {}) => putTombstoneOnHandle(handle, tombstone, options),
    removeTombstone: (linkId, options = {}) => removeTombstoneOnHandle(handle, linkId, options),
    removeOwnTombstone: (written, options = {}) => removeOwnTombstoneOnHandle(handle, written, options),
    forgetTombstone: (linkId, options = {}) => forgetTombstoneOnHandle(handle, linkId, options),
    exportLegacy: () => buildLinkLegacyExport(handle.db),
    writeLegacyFiles: homeDir => writeLinkLegacyFiles(handle.db, homeDir),
    shadowCompare: (homeDir, options = {}) => shadowCompareRemoteLinks(handle, homeDir, options),
    reconcileFromLegacy: (homeDir, options = {}) => reconcileRemoteLinksFromLegacy(handle, homeDir, options),
  };
}
