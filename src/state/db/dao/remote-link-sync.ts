import { chmodSync, mkdirSync } from "node:fs";
import type { Database } from "bun:sqlite";
import { atomicWriteFile, isMissingPathError } from "../../../config/atomic-write";
import { readBoundedRegularFileSync } from "../../../lib/bounded-file-read";
import { assertNotRealHomeUnderTest } from "../../../lib/test-home-guard";
import { hardenSecretDir } from "../../../lib/windows-secret-acl";
import {
  operationsJournalPath,
  parseOperationsJournal,
  type OperationsJournal,
} from "../../../link/operations-journal";
import { linkDir, linkStorePath } from "../../../link/paths";
import { emptyLinkStore, parseLinkStore, type LinkStore } from "../../../link/store";
import { parseTombstones, tombstonesPath, type LinkTombstoneStore } from "../../../link/tombstones";
import { withWriteTransaction, type OcxDbEngine, type OcxDbHandle } from "../connection";
import {
  assertStrictSafeInt,
  assertStrictTimestampMs,
  deleteStateDoc,
  ensureStoreState,
  recordStoreConflict,
  sha256Utf8,
  updateStoreStateDigests,
  upsertStateDoc,
} from "./state-doc-codec";
import {
  LINK_META_DOC_KEY,
  LINK_OPERATION_STORE_ID,
  LINK_RECORD_STORE_ID,
  LINK_TOMBSTONE_STORE_ID,
  decodeLinkMeta,
  listLinkOperationRowsOnDb,
  listLinkRowsOnDb,
  listLinkTombstoneRowsOnDb,
  validateLinkOperation,
  validateLinkRecord,
  validateLinkTombstone,
  type LinkDaoSyncOptions,
  type LinkLegacyExport,
  type LinkMetaEnvelope,
  type LinkReconcileReport,
  type LinkShadowCompareReport,
  type LinkShadowDiff,
  type OrderMetaEnvelope,
  type StoredLinkOperationEnvelope,
  type StoredLinkRecordEnvelope,
  type StoredLinkTombstoneEnvelope,
} from "./remote-link-schema";

const MAX_LEGACY_LINK_BYTES = 32 * 1024 * 1024;

function serializeLinkStore(store: LinkStore): string {
  return `${JSON.stringify(parseLinkStore(JSON.stringify(store)), null, 2)}\n`;
}

function serializeOperationsJournal(journal: OperationsJournal): string {
  return `${JSON.stringify(parseOperationsJournal(JSON.stringify(journal)), null, 2)}\n`;
}

function serializeTombstoneStore(store: LinkTombstoneStore): string {
  return `${JSON.stringify(parseTombstones(JSON.stringify(store)), null, 2)}\n`;
}

export function buildLinkLegacyExport(db: Database): LinkLegacyExport {
  const meta = decodeLinkMeta(db);
  const linkStore: LinkStore = { version: 1, listenerPort: meta.listenerPort, links: listLinkRowsOnDb(db).map(row => row.body) };
  const operationsJournal: OperationsJournal = { version: 1, operations: listLinkOperationRowsOnDb(db).map(row => row.body) };
  const tombstoneStore: LinkTombstoneStore = { version: 1, tombstones: listLinkTombstoneRowsOnDb(db).map(row => row.body) };
  const linksJson = serializeLinkStore(linkStore);
  const operationsJson = serializeOperationsJournal(operationsJournal);
  const tombstonesJson = serializeTombstoneStore(tombstoneStore);
  return {
    linkStore,
    linksJson,
    linksSha256: sha256Utf8(linksJson),
    operationsJournal,
    operationsJson,
    operationsSha256: sha256Utf8(operationsJson),
    tombstoneStore,
    tombstonesJson,
    tombstonesSha256: sha256Utf8(tombstonesJson),
  };
}

export function writeLinkLegacyFiles(db: Database, homeDir: string): LinkLegacyExport {
  assertNotRealHomeUnderTest(homeDir);
  const exported = buildLinkLegacyExport(db);
  const dir = linkDir(homeDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") hardenSecretDir(dir, { required: true });
  else chmodSync(dir, 0o700);
  const linksFile = linkStorePath(homeDir);
  const opsFile = operationsJournalPath(homeDir);
  const tombsFile = tombstonesPath(homeDir);
  atomicWriteFile(linksFile, exported.linksJson, undefined, { syncBeforeRename: true });
  atomicWriteFile(opsFile, exported.operationsJson, undefined, { syncBeforeRename: true });
  atomicWriteFile(tombsFile, exported.tombstonesJson, undefined, { syncBeforeRename: true });
  if (process.platform !== "win32") {
    chmodSync(linksFile, 0o600);
    chmodSync(opsFile, 0o600);
    chmodSync(tombsFile, 0o600);
  }
  return exported;
}

function readLegacyFilesStrict(homeDir: string) {
  let linkStore = emptyLinkStore();
  try {
    linkStore = parseLinkStore(readBoundedRegularFileSync(linkStorePath(homeDir), MAX_LEGACY_LINK_BYTES).toString("utf8"));
    for (const link of linkStore.links) validateLinkRecord(link);
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
  }

  let operationsJournal: OperationsJournal = { version: 1, operations: [] };
  try {
    operationsJournal = parseOperationsJournal(readBoundedRegularFileSync(operationsJournalPath(homeDir), MAX_LEGACY_LINK_BYTES).toString("utf8"));
    for (const op of operationsJournal.operations) validateLinkOperation(op);
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
  }

  let tombstoneStore: LinkTombstoneStore = { version: 1, tombstones: [] };
  try {
    tombstoneStore = parseTombstones(readBoundedRegularFileSync(tombstonesPath(homeDir), MAX_LEGACY_LINK_BYTES).toString("utf8"));
    for (const item of tombstoneStore.tombstones) validateLinkTombstone(item);
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
  }

  return {
    linkStore,
    linksJson: serializeLinkStore(linkStore),
    operationsJournal,
    operationsJson: serializeOperationsJournal(operationsJournal),
    tombstoneStore,
    tombstonesJson: serializeTombstoneStore(tombstoneStore),
  };
}

function compareEntityList<T>(
  storeId: LinkShadowDiff["storeId"],
  legacyItems: readonly T[],
  sqliteItems: readonly T[],
  keyOf: (item: T) => string,
  diffs: LinkShadowDiff[],
): void {
  const legMap = new Map(legacyItems.map(item => [keyOf(item), JSON.stringify(item)]));
  const dbMap = new Map(sqliteItems.map(item => [keyOf(item), JSON.stringify(item)]));
  for (const [key, legJson] of legMap) {
    const dbJson = dbMap.get(key);
    const legSha = sha256Utf8(legJson);
    if (dbJson === undefined) {
      diffs.push({ storeId, entityKey: key, kind: "missing_in_sqlite", legacySha256: legSha, sqliteSha256: null });
    } else if (dbJson !== legJson) {
      diffs.push({ storeId, entityKey: key, kind: "payload_mismatch", legacySha256: legSha, sqliteSha256: sha256Utf8(dbJson) });
    }
  }
  for (const [key, dbJson] of dbMap) {
    if (!legMap.has(key)) {
      diffs.push({ storeId, entityKey: key, kind: "extra_in_sqlite", legacySha256: null, sqliteSha256: sha256Utf8(dbJson) });
    }
  }
  const legOrder = legacyItems.map(keyOf);
  const dbOrder = sqliteItems.map(keyOf);
  if (legOrder.length === dbOrder.length && legOrder.some((id, idx) => dbOrder[idx] !== id)) {
    diffs.push({
      storeId,
      entityKey: LINK_META_DOC_KEY,
      kind: "order_mismatch",
      legacySha256: sha256Utf8(JSON.stringify(legOrder)),
      sqliteSha256: sha256Utf8(JSON.stringify(dbOrder)),
    });
  }
}

export function shadowCompareRemoteLinks(
  handle: OcxDbHandle,
  homeDir: string,
  options: LinkDaoSyncOptions = {},
): LinkShadowCompareReport {
  const legacy = readLegacyFilesStrict(homeDir);
  const exported = buildLinkLegacyExport(handle.db);
  const diffs: LinkShadowDiff[] = [];

  if (legacy.linkStore.listenerPort !== exported.linkStore.listenerPort) {
    diffs.push({
      storeId: LINK_RECORD_STORE_ID,
      entityKey: LINK_META_DOC_KEY,
      kind: "meta_mismatch",
      legacySha256: sha256Utf8(JSON.stringify(legacy.linkStore.listenerPort)),
      sqliteSha256: sha256Utf8(JSON.stringify(exported.linkStore.listenerPort)),
    });
  }
  compareEntityList(LINK_RECORD_STORE_ID, legacy.linkStore.links, exported.linkStore.links, item => item.id, diffs);
  compareEntityList(LINK_OPERATION_STORE_ID, legacy.operationsJournal.operations, exported.operationsJournal.operations, item => item.operationId, diffs);
  compareEntityList(LINK_TOMBSTONE_STORE_ID, legacy.tombstoneStore.tombstones, exported.tombstoneStore.tombstones, item => item.linkId, diffs);

  const legacyLinksSha256 = sha256Utf8(legacy.linksJson);
  const legacyOperationsSha256 = sha256Utf8(legacy.operationsJson);
  const legacyTombstonesSha256 = sha256Utf8(legacy.tombstonesJson);

  if (options.recordConflicts && !handle.readOnly) {
    const nowMs = assertStrictTimestampMs(options.nowUnixMs ?? Date.now(), "nowUnixMs");
    const engine: OcxDbEngine = options.engine ?? "ts";
    withWriteTransaction(handle, db => {
      updateStoreStateDigests(db, LINK_RECORD_STORE_ID, legacyLinksSha256, exported.linksSha256, nowMs, engine);
      updateStoreStateDigests(db, LINK_OPERATION_STORE_ID, legacyOperationsSha256, exported.operationsSha256, nowMs, engine);
      updateStoreStateDigests(db, LINK_TOMBSTONE_STORE_ID, legacyTombstonesSha256, exported.tombstonesSha256, nowMs, engine);
      for (const diff of diffs) {
        recordStoreConflict(db, {
          storeId: diff.storeId,
          entityKey: diff.entityKey,
          conflictKind: diff.kind,
          localSha256: diff.sqliteSha256,
          remoteSha256: diff.legacySha256,
          detail: { kind: diff.kind },
          detectedAtMs: nowMs,
        });
      }
    });
  }

  return {
    inSync: diffs.length === 0,
    legacyLinksSha256,
    sqliteLinksSha256: exported.linksSha256,
    legacyOperationsSha256,
    sqliteOperationsSha256: exported.operationsSha256,
    legacyTombstonesSha256,
    sqliteTombstonesSha256: exported.tombstonesSha256,
    diffs,
  };
}

export function reconcileRemoteLinksFromLegacy(
  handle: OcxDbHandle,
  homeDir: string,
  options: LinkDaoSyncOptions = {},
): LinkReconcileReport {
  const nowMs = assertStrictTimestampMs(options.nowUnixMs ?? Date.now(), "nowUnixMs");
  const engine: OcxDbEngine = options.engine ?? "ts";
  const legacy = readLegacyFilesStrict(homeDir);
  return withWriteTransaction(handle, db => {
    ensureStoreState(db, LINK_RECORD_STORE_ID, nowMs, engine);
    ensureStoreState(db, LINK_OPERATION_STORE_ID, nowMs, engine);
    ensureStoreState(db, LINK_TOMBSTONE_STORE_ID, nowMs, engine);

    let linksWritten = 0;
    let linksDeleted = 0;
    const existingLinks = new Map(listLinkRowsOnDb(db).map(row => [row.linkId, row]));
    const nextLinkIds = new Set<string>();
    for (const link of legacy.linkStore.links) {
      nextLinkIds.add(link.id);
      const prev = existingLinks.get(link.id);
      const unchanged = prev !== undefined && JSON.stringify(prev.body) === JSON.stringify(link);
      const revision = prev ? (unchanged ? prev.revision : assertStrictSafeInt(prev.revision + 1, "revision", 1)) : 1;
      upsertStateDoc(db, {
        storeId: LINK_RECORD_STORE_ID,
        docKey: link.id,
        generation: revision,
        payloadJson: JSON.stringify({ link_id: link.id, alias: link.alias, api_key_id: link.apiKeyId, revision, body: link } satisfies StoredLinkRecordEnvelope),
        updatedAtMs: nowMs,
        updatedByEngine: engine,
      });
      linksWritten += 1;
    }
    for (const linkId of existingLinks.keys()) {
      if (!nextLinkIds.has(linkId) && deleteStateDoc(db, LINK_RECORD_STORE_ID, linkId)) linksDeleted += 1;
    }
    upsertStateDoc(db, {
      storeId: LINK_RECORD_STORE_ID,
      docKey: LINK_META_DOC_KEY,
      payloadJson: JSON.stringify({ version: 1, listenerPort: legacy.linkStore.listenerPort, order: legacy.linkStore.links.map(l => l.id) } satisfies LinkMetaEnvelope),
      updatedAtMs: nowMs,
      updatedByEngine: engine,
    });

    let operationsWritten = 0;
    let operationsDeleted = 0;
    const existingOps = new Map(listLinkOperationRowsOnDb(db).map(row => [row.operationId, row]));
    const nextOpIds = new Set<string>();
    for (const op of legacy.operationsJournal.operations) {
      nextOpIds.add(op.operationId);
      upsertStateDoc(db, {
        storeId: LINK_OPERATION_STORE_ID,
        docKey: op.operationId,
        payloadJson: JSON.stringify({ operation_id: op.operationId, body: op } satisfies StoredLinkOperationEnvelope),
        updatedAtMs: nowMs,
        updatedByEngine: engine,
      });
      operationsWritten += 1;
    }
    for (const opId of existingOps.keys()) {
      if (!nextOpIds.has(opId) && deleteStateDoc(db, LINK_OPERATION_STORE_ID, opId)) operationsDeleted += 1;
    }
    upsertStateDoc(db, {
      storeId: LINK_OPERATION_STORE_ID,
      docKey: LINK_META_DOC_KEY,
      payloadJson: JSON.stringify({ version: 1, order: legacy.operationsJournal.operations.map(op => op.operationId) } satisfies OrderMetaEnvelope),
      updatedAtMs: nowMs,
      updatedByEngine: engine,
    });

    let tombstonesWritten = 0;
    let tombstonesDeleted = 0;
    const existingTombs = new Map(listLinkTombstoneRowsOnDb(db).map(row => [row.linkId, row]));
    const nextTombIds = new Set<string>();
    for (const tomb of legacy.tombstoneStore.tombstones) {
      nextTombIds.add(tomb.linkId);
      const { body, revokedAtMs } = validateLinkTombstone(tomb);
      upsertStateDoc(db, {
        storeId: LINK_TOMBSTONE_STORE_ID,
        docKey: body.linkId,
        payloadJson: JSON.stringify({ link_id: body.linkId, alias: body.alias, revoked_at_ms: revokedAtMs, body } satisfies StoredLinkTombstoneEnvelope),
        updatedAtMs: nowMs,
        updatedByEngine: engine,
      });
      tombstonesWritten += 1;
    }
    for (const linkId of existingTombs.keys()) {
      if (!nextTombIds.has(linkId) && deleteStateDoc(db, LINK_TOMBSTONE_STORE_ID, linkId)) tombstonesDeleted += 1;
    }
    upsertStateDoc(db, {
      storeId: LINK_TOMBSTONE_STORE_ID,
      docKey: LINK_META_DOC_KEY,
      payloadJson: JSON.stringify({ version: 1, order: legacy.tombstoneStore.tombstones.map(t => t.linkId) } satisfies OrderMetaEnvelope),
      updatedAtMs: nowMs,
      updatedByEngine: engine,
    });

    const linksSha256 = sha256Utf8(legacy.linksJson);
    const operationsSha256 = sha256Utf8(legacy.operationsJson);
    const tombstonesSha256 = sha256Utf8(legacy.tombstonesJson);
    updateStoreStateDigests(db, LINK_RECORD_STORE_ID, linksSha256, linksSha256, nowMs, engine);
    updateStoreStateDigests(db, LINK_OPERATION_STORE_ID, operationsSha256, operationsSha256, nowMs, engine);
    updateStoreStateDigests(db, LINK_TOMBSTONE_STORE_ID, tombstonesSha256, tombstonesSha256, nowMs, engine);
    return { linksWritten, linksDeleted, operationsWritten, operationsDeleted, tombstonesWritten, tombstonesDeleted, linksSha256, operationsSha256, tombstonesSha256 };
  });
}
