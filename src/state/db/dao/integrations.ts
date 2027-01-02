import type { Database } from "bun:sqlite";
import { withWriteTransaction, type OcxDbEngine, type OcxDbHandle, type OcxStorePhase } from "../connection";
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
  DEFAULT_INTEGRATION_ROOT,
  INTEGRATION_OPERATION_STORE_ID,
  INTEGRATION_RECORD_STORE_ID,
  IntegrationDaoError,
  assertSafeIntegrationId,
  compositeIntegrationKey,
  decodeIntegrationOperationRow,
  decodeIntegrationRecordRow,
  integrationRootBounds,
  listIntegrationOperationsOnDb,
  listIntegrationRecordsOnDb,
  normalizeIntegrationRoot,
  validateIntegrationOperationBody,
  validateIntegrationRecordBody,
  validateIntegrationTombstoneBody,
  type IntegrationDaoOptions,
  type IntegrationJournalBody,
  type IntegrationLegacyRootExport,
  type IntegrationOperationPhase,
  type IntegrationOperationRow,
  type IntegrationOwnershipBody,
  type IntegrationReconcileReport,
  type IntegrationRecordRow,
  type IntegrationShadowCompareReport,
  type IntegrationShadowDiff,
  type IntegrationTombstoneBody,
  type StoredOperationEnvelope,
  type StoredRecordEnvelope,
} from "./integrations-schema";
import {
  exportIntegrationLegacyRoot,
  reconcileIntegrationsFromLegacy,
  shadowCompareIntegrations,
  writeIntegrationLegacyFiles,
} from "./integrations-sync";

export {
  DEFAULT_INTEGRATION_ROOT,
  INTEGRATION_OPERATION_STORE_ID,
  INTEGRATION_RECORD_STORE_ID,
  IntegrationDaoError,
  normalizeIntegrationRoot,
  type IntegrationDaoOptions,
  type IntegrationJournalBody,
  type IntegrationLegacyRootExport,
  type IntegrationOperationPhase,
  type IntegrationOperationRow,
  type IntegrationOwnershipBody,
  type IntegrationReconcileReport,
  type IntegrationRecordRow,
  type IntegrationShadowCompareReport,
  type IntegrationShadowDiff,
  type IntegrationTombstoneBody,
};

export interface IntegrationWriteOptions {
  readonly updatedAtMs?: number;
  readonly engine?: OcxDbEngine;
}

export interface IntegrationAppendOptions extends IntegrationWriteOptions {
  readonly seq?: number;
  readonly retiredJson?: IntegrationTombstoneBody | null;
}

export interface IntegrationListOperationsOptions {
  readonly clientId?: string;
  readonly limit?: number;
  readonly includeRetired?: boolean;
}

export interface OcxIntegrationsDao {
  getPhases(): { readonly recordPhase: OcxStorePhase; readonly operationPhase: OcxStorePhase };
  getRecord(root: string, clientId: string): IntegrationRecordRow | null;
  listRecords(root?: string): IntegrationRecordRow[];
  putRecord(root: string, record: IntegrationOwnershipBody, options?: IntegrationWriteOptions): IntegrationRecordRow;
  deleteRecord(root: string, clientId: string, options?: IntegrationWriteOptions): boolean;
  getOperation(root: string, opId: string): IntegrationOperationRow | null;
  findOperation(root: string, opId: string): IntegrationJournalBody | null;
  findCommittedOperation(root: string, opId: string): IntegrationJournalBody | null;
  hasOperationRow(root: string, opId: string): boolean;
  listOperations(root: string, options?: IntegrationListOperationsOptions): IntegrationOperationRow[];
  appendOperation(root: string, entry: IntegrationJournalBody, options?: IntegrationAppendOptions): IntegrationOperationRow;
  retireOperation(root: string, tombstone: IntegrationTombstoneBody, options?: IntegrationWriteOptions): IntegrationOperationRow | null;
  shadowCompare(homeDir: string, options?: IntegrationDaoOptions): IntegrationShadowCompareReport;
  reconcileFromLegacy(homeDir: string, options?: IntegrationDaoOptions): IntegrationReconcileReport;
  exportLegacyRoot(root: string): IntegrationLegacyRootExport;
  writeLegacyFiles(homeDir: string, options?: Pick<IntegrationDaoOptions, "roots">): IntegrationLegacyRootExport[];
}

function maxSequenceForRoot(db: Database, root: string): number {
  const [lower, upper] = integrationRootBounds(root);
  const row = db.query<{ max_seq: number | null }, [string, string, string]>(
    `SELECT MAX(CAST(json_extract(payload_json, '$.seq') AS INTEGER)) AS max_seq
     FROM state_doc
     WHERE store_id = ?1 AND doc_key >= ?2 AND doc_key < ?3`,
  ).get(INTEGRATION_OPERATION_STORE_ID, lower, upper);
  return row?.max_seq ?? 0;
}

export function createOcxIntegrationsDao(handle: OcxDbHandle): OcxIntegrationsDao {
  return {
    getPhases() {
      return {
        recordPhase: readStoreState(handle.db, INTEGRATION_RECORD_STORE_ID)?.phase ?? "legacy",
        operationPhase: readStoreState(handle.db, INTEGRATION_OPERATION_STORE_ID)?.phase ?? "legacy",
      };
    },
    getRecord(root, clientId) {
      const row = getStateDoc(
        handle.db,
        INTEGRATION_RECORD_STORE_ID,
        compositeIntegrationKey(normalizeIntegrationRoot(root), assertSafeIntegrationId(clientId, "clientId")),
      );
      return row ? decodeIntegrationRecordRow(row) : null;
    },
    listRecords(root) {
      return listIntegrationRecordsOnDb(handle.db, root);
    },
    putRecord(root, record, options = {}) {
      const normRoot = normalizeIntegrationRoot(root);
      const body = validateIntegrationRecordBody(record);
      const updatedAtMs = assertStrictTimestampMs(options.updatedAtMs ?? Date.now(), "updated_at_ms");
      const engine: OcxDbEngine = options.engine ?? "ts";
      const payloadJson = JSON.stringify({ root: normRoot, client_id: body.clientId, body } satisfies StoredRecordEnvelope);
      return withWriteTransaction(handle, db => {
        ensureStoreState(db, INTEGRATION_RECORD_STORE_ID, updatedAtMs, engine);
        const { generation, contentSha256 } = upsertStateDoc(db, {
          storeId: INTEGRATION_RECORD_STORE_ID,
          docKey: compositeIntegrationKey(normRoot, body.clientId),
          payloadJson,
          updatedAtMs,
          updatedByEngine: engine,
        });
        return { root: normRoot, clientId: body.clientId, body, generation, contentSha256, updatedAtMs, updatedByEngine: engine };
      });
    },
    deleteRecord(root, clientId, options = {}) {
      const normRoot = normalizeIntegrationRoot(root);
      const safeClient = assertSafeIntegrationId(clientId, "clientId");
      const updatedAtMs = assertStrictTimestampMs(options.updatedAtMs ?? Date.now(), "updated_at_ms");
      const engine: OcxDbEngine = options.engine ?? "ts";
      return withWriteTransaction(handle, db => {
        ensureStoreState(db, INTEGRATION_RECORD_STORE_ID, updatedAtMs, engine);
        return deleteStateDoc(db, INTEGRATION_RECORD_STORE_ID, compositeIntegrationKey(normRoot, safeClient));
      });
    },
    getOperation(root, opId) {
      const row = getStateDoc(
        handle.db,
        INTEGRATION_OPERATION_STORE_ID,
        compositeIntegrationKey(normalizeIntegrationRoot(root), assertSafeIntegrationId(opId, "opId")),
      );
      return row ? decodeIntegrationOperationRow(row) : null;
    },
    findOperation(root, opId) {
      const row = getStateDoc(
        handle.db,
        INTEGRATION_OPERATION_STORE_ID,
        compositeIntegrationKey(normalizeIntegrationRoot(root), assertSafeIntegrationId(opId, "opId")),
      );
      if (!row) return null;
      const decoded = decodeIntegrationOperationRow(row);
      return decoded.phase === "retired" ? null : decoded.body;
    },
    findCommittedOperation(root, opId) {
      const row = getStateDoc(
        handle.db,
        INTEGRATION_OPERATION_STORE_ID,
        compositeIntegrationKey(normalizeIntegrationRoot(root), assertSafeIntegrationId(opId, "opId")),
      );
      return row ? decodeIntegrationOperationRow(row).body : null;
    },
    hasOperationRow(root, opId) {
      return getStateDoc(
        handle.db,
        INTEGRATION_OPERATION_STORE_ID,
        compositeIntegrationKey(normalizeIntegrationRoot(root), assertSafeIntegrationId(opId, "opId")),
      ) !== null;
    },
    listOperations(root, options = {}) {
      const limit = assertStrictSafeInt(options.limit ?? 50, "limit", 0);
      const includeRetired = options.includeRetired ?? false;
      return listIntegrationOperationsOnDb(handle.db, root)
        .filter(op => (includeRetired || op.phase !== "retired") && (!options.clientId || op.body.clientId === options.clientId))
        .reverse()
        .slice(0, limit);
    },
    appendOperation(root, entry, options = {}) {
      const normRoot = normalizeIntegrationRoot(root);
      const body = validateIntegrationOperationBody(entry);
      const retiredJson = options.retiredJson ? validateIntegrationTombstoneBody(options.retiredJson) : null;
      if (retiredJson && retiredJson.tombstone !== body.opId) {
        throw new IntegrationDaoError("retiredJson.tombstone must match entry.opId");
      }
      const updatedAtMs = assertStrictTimestampMs(options.updatedAtMs ?? Date.now(), "updated_at_ms");
      const engine: OcxDbEngine = options.engine ?? "ts";
      return withWriteTransaction(handle, db => {
        ensureStoreState(db, INTEGRATION_OPERATION_STORE_ID, updatedAtMs, engine);
        const docKey = compositeIntegrationKey(normRoot, body.opId);
        const existing = getStateDoc(db, INTEGRATION_OPERATION_STORE_ID, docKey);
        const existingRow = existing ? decodeIntegrationOperationRow(existing) : null;
        let seq: number;
        if (options.seq !== undefined) {
          seq = assertStrictSafeInt(options.seq, "seq", 1);
          if (existingRow) {
            if (seq !== existingRow.seq) {
              throw new IntegrationDaoError(`cannot change seq for existing operation ${body.opId}`);
            }
          } else {
            const currentMax = maxSequenceForRoot(db, normRoot);
            if (seq <= currentMax) {
              throw new IntegrationDaoError(`operation seq ${seq} must exceed current max ${currentMax} for root ${normRoot}`);
            }
          }
        } else {
          seq = existingRow?.seq ?? assertStrictSafeInt(maxSequenceForRoot(db, normRoot) + 1, "seq", 1);
        }
        const finalRetired = retiredJson ?? existingRow?.retiredJson ?? null;
        const phase: IntegrationOperationPhase = finalRetired ? "retired" : "committed";
        const envelope: StoredOperationEnvelope = { root: normRoot, op_id: body.opId, seq, phase, body, retired_json: finalRetired };
        const { generation, contentSha256 } = upsertStateDoc(db, {
          storeId: INTEGRATION_OPERATION_STORE_ID,
          docKey,
          payloadJson: JSON.stringify(envelope),
          updatedAtMs,
          updatedByEngine: engine,
        });
        return { root: normRoot, opId: body.opId, seq, phase, body, retiredJson: finalRetired, generation, contentSha256, updatedAtMs, updatedByEngine: engine };
      });
    },
    retireOperation(root, tombstone, options = {}) {
      const normRoot = normalizeIntegrationRoot(root);
      const retired = validateIntegrationTombstoneBody(tombstone);
      const updatedAtMs = assertStrictTimestampMs(options.updatedAtMs ?? Date.now(), "updated_at_ms");
      const engine: OcxDbEngine = options.engine ?? "ts";
      return withWriteTransaction(handle, db => {
        ensureStoreState(db, INTEGRATION_OPERATION_STORE_ID, updatedAtMs, engine);
        const docKey = compositeIntegrationKey(normRoot, retired.tombstone);
        const existing = getStateDoc(db, INTEGRATION_OPERATION_STORE_ID, docKey);
        if (!existing) return null;
        const current = decodeIntegrationOperationRow(existing);
        const envelope: StoredOperationEnvelope = { root: normRoot, op_id: current.opId, seq: current.seq, phase: "retired", body: current.body, retired_json: retired };
        const { generation, contentSha256 } = upsertStateDoc(db, {
          storeId: INTEGRATION_OPERATION_STORE_ID,
          docKey,
          payloadJson: JSON.stringify(envelope),
          updatedAtMs,
          updatedByEngine: engine,
        });
        return { ...current, phase: "retired", retiredJson: retired, generation, contentSha256, updatedAtMs, updatedByEngine: engine };
      });
    },
    shadowCompare: (homeDir, options = {}) => shadowCompareIntegrations(handle, homeDir, options),
    reconcileFromLegacy: (homeDir, options = {}) => reconcileIntegrationsFromLegacy(handle, homeDir, options),
    exportLegacyRoot: root => exportIntegrationLegacyRoot(handle.db, root),
    writeLegacyFiles: (homeDir, options = {}) => writeIntegrationLegacyFiles(handle, homeDir, options),
  };
}
