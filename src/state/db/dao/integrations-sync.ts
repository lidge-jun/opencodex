import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { atomicWriteFileNoFollow, isMissingPathError } from "../../../config/atomic-write";
import { readBoundedRegularFileSync } from "../../../lib/bounded-file-read";
import { assertNotRealHomeUnderTest } from "../../../lib/test-home-guard";
import { withWriteTransaction, type OcxDbEngine, type OcxDbHandle } from "../connection";
import {
  assertNoSecretPayload,
  assertNoSymlinkSegments,
  assertNotSymlinkFile,
  assertStrictTimestampMs,
  canonicalJson,
  deleteStateDoc,
  ensureSafePrivateSubdir,
  ensureStoreState,
  listStateDocs,
  recordStoreConflict,
  sha256Utf8,
  updateStoreStateDigests,
  upsertStateDoc,
} from "./state-doc-codec";
import {
  ASIDE_PROFILES_ROOT_PREFIX,
  DEFAULT_INTEGRATION_ROOT,
  INTEGRATION_OPERATION_STORE_ID,
  INTEGRATION_RECORD_STORE_ID,
  IntegrationDaoError,
  compositeIntegrationKey,
  decodeIntegrationOperationRow,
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
  type IntegrationOwnershipBody,
  type IntegrationReconcileReport,
  type IntegrationShadowCompareReport,
  type IntegrationShadowDiff,
  type IntegrationTombstoneBody,
  type StoredOperationEnvelope,
  type StoredRecordEnvelope,
} from "./integrations-schema";

const MAX_LEGACY_INTEGRATION_BYTES = 32 * 1024 * 1024;

interface LegacyRootSnapshot {
  readonly root: string;
  readonly records: ReadonlyMap<string, IntegrationOwnershipBody>;
  readonly operations: readonly {
    readonly opId: string;
    readonly rank: number;
    readonly body: IntegrationJournalBody;
    readonly retiredJson: IntegrationTombstoneBody | null;
  }[];
  readonly orphanTombstones: readonly IntegrationTombstoneBody[];
  readonly tornLines: number;
}

function rootSegments(root: string): string[] {
  return normalizeIntegrationRoot(root).split("/");
}

function discoverRoots(homeDir: string, db: Database, explicit?: readonly string[]): string[] {
  if (explicit && explicit.length > 0) return [...new Set(explicit.map(normalizeIntegrationRoot))].sort();
  const roots = new Set<string>([DEFAULT_INTEGRATION_ROOT]);
  for (const row of listIntegrationRecordsOnDb(db)) roots.add(row.root);
  for (const row of listStateDocs(db, INTEGRATION_OPERATION_STORE_ID)) roots.add(decodeIntegrationOperationRow(row).root);
  assertNoSymlinkSegments(homeDir, ["integrations", "aside-profiles"]);
  const profilesDir = join(homeDir, "integrations", "aside-profiles");
  try {
    const stat = lstatSync(profilesDir);
    if (!stat.isSymbolicLink() && stat.isDirectory()) {
      for (const name of readdirSync(profilesDir)) {
        if (/^(?:0|[1-9]\d*)$/.test(name)) {
          assertNoSymlinkSegments(homeDir, ["integrations", "aside-profiles", name]);
          roots.add(`${ASIDE_PROFILES_ROOT_PREFIX}${name}`);
        }
      }
    }
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
  }
  return [...roots].sort();
}

function isLegacyHistoryRow(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return typeof row.opId === "string" && row.opId.length > 0
    && typeof row.clientId === "string" && row.clientId.length > 0
    && typeof row.configPath === "string" && row.configPath.length > 0
    && typeof row.at === "string" && row.at.length > 0
    && row.snapshot !== null && typeof row.snapshot === "object" && !Array.isArray(row.snapshot);
}

function isLegacyTombstoneRow(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && typeof (value as Record<string, unknown>).tombstone === "string"
    && !isLegacyHistoryRow(value);
}

function readLegacyRoot(homeDir: string, root: string): LegacyRootSnapshot {
  const segments = rootSegments(root);
  assertNoSymlinkSegments(homeDir, segments);
  const dir = join(homeDir, ...segments);
  const records = new Map<string, IntegrationOwnershipBody>();
  try {
    const raw = readBoundedRegularFileSync(join(dir, "records.json"), MAX_LEGACY_INTEGRATION_BYTES).toString("utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new IntegrationDaoError(`invalid records.json under ${root}`);
    }
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const validated = validateIntegrationRecordBody(value, key);
      records.set(validated.clientId, validated);
    }
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
  }

  let tornLines = 0;
  const orderedOpIds: string[] = [];
  const entriesByOpId = new Map<string, IntegrationJournalBody>();
  const tombstonesByOpId = new Map<string, IntegrationTombstoneBody>();
  try {
    const raw = readBoundedRegularFileSync(join(dir, "journal.jsonl"), MAX_LEGACY_INTEGRATION_BYTES).toString("utf8");
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { tornLines += 1; continue; }
      if (isLegacyTombstoneRow(parsed)) {
        const tombstone = validateIntegrationTombstoneBody(parsed);
        tombstonesByOpId.set(tombstone.tombstone, tombstone);
        continue;
      }
      if (isLegacyHistoryRow(parsed)) {
        const entry = validateIntegrationOperationBody(parsed);
        const existingIdx = orderedOpIds.indexOf(entry.opId);
        if (existingIdx !== -1) orderedOpIds.splice(existingIdx, 1);
        orderedOpIds.push(entry.opId);
        entriesByOpId.set(entry.opId, entry);
        continue;
      }
      assertNoSecretPayload(parsed, "journal.jsonl");
      throw new IntegrationDaoError(`unrecognized journal.jsonl entry under ${root}`);
    }
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
  }

  const operations = orderedOpIds.map((opId, idx) => ({
    opId,
    rank: idx + 1,
    body: entriesByOpId.get(opId)!,
    retiredJson: tombstonesByOpId.get(opId) ?? null,
  }));
  const orphanTombstones = [...tombstonesByOpId.values()].filter(t => !entriesByOpId.has(t.tombstone));
  return { root, records, operations, orphanTombstones, tornLines };
}

function digestRecords(entries: readonly { root: string; clientId: string; body: IntegrationOwnershipBody }[]): string {
  const sorted = [...entries].sort((a, b) => a.root.localeCompare(b.root) || a.clientId.localeCompare(b.clientId));
  return sha256Utf8(canonicalJson(sorted.map(item => [item.root, item.clientId, item.body])));
}

function digestOperations(
  entries: readonly { root: string; opId: string; rank: number; body: IntegrationJournalBody; retiredJson: IntegrationTombstoneBody | null }[],
): string {
  const sorted = [...entries].sort((a, b) => a.root.localeCompare(b.root) || a.rank - b.rank || a.opId.localeCompare(b.opId));
  return sha256Utf8(canonicalJson(sorted.map(item => [item.root, item.opId, item.rank, item.body, item.retiredJson])));
}

export function exportIntegrationLegacyRoot(db: Database, root: string): IntegrationLegacyRootExport {
  const normRoot = normalizeIntegrationRoot(root);
  const recordObj = Object.create(null) as Record<string, IntegrationOwnershipBody>;
  for (const row of listIntegrationRecordsOnDb(db, normRoot)) recordObj[row.clientId] = row.body;
  const ops = listIntegrationOperationsOnDb(db, normRoot);
  const lines: string[] = [];
  for (const op of ops) lines.push(JSON.stringify(op.body));
  for (const op of ops) {
    if (op.retiredJson) lines.push(JSON.stringify(op.retiredJson));
  }
  return {
    root: normRoot,
    recordsJson: `${JSON.stringify(recordObj, null, 2)}\n`,
    journalJsonl: lines.length === 0 ? "" : `${lines.join("\n")}\n`,
  };
}

export function writeIntegrationLegacyFiles(
  handle: OcxDbHandle,
  homeDir: string,
  options: Pick<IntegrationDaoOptions, "roots"> = {},
): IntegrationLegacyRootExport[] {
  assertNotRealHomeUnderTest(homeDir);
  const roots = options.roots && options.roots.length > 0
    ? [...new Set(options.roots.map(normalizeIntegrationRoot))].sort()
    : discoverRoots(homeDir, handle.db);
  return roots.map(root => {
    const exported = exportIntegrationLegacyRoot(handle.db, root);
    const dir = ensureSafePrivateSubdir(homeDir, rootSegments(root));
    const recPath = join(dir, "records.json");
    const jrnlPath = join(dir, "journal.jsonl");
    assertNotSymlinkFile(recPath);
    assertNotSymlinkFile(jrnlPath);
    atomicWriteFileNoFollow(recPath, exported.recordsJson, undefined, { syncBeforeRename: true });
    atomicWriteFileNoFollow(jrnlPath, exported.journalJsonl, undefined, { syncBeforeRename: true });
    return exported;
  });
}

function diffRootRecords(
  db: Database,
  legacy: LegacyRootSnapshot,
  diffs: IntegrationShadowDiff[],
  legacyAll: { root: string; clientId: string; body: IntegrationOwnershipBody }[],
  sqliteAll: { root: string; clientId: string; body: IntegrationOwnershipBody }[],
): void {
  const dbRecords = new Map(listIntegrationRecordsOnDb(db, legacy.root).map(row => [row.clientId, row]));
  for (const [clientId, body] of legacy.records) {
    legacyAll.push({ root: legacy.root, clientId, body });
    const existing = dbRecords.get(clientId);
    const legHash = sha256Utf8(canonicalJson(body));
    if (!existing) {
      diffs.push({ storeId: INTEGRATION_RECORD_STORE_ID, root: legacy.root, entityKey: compositeIntegrationKey(legacy.root, clientId), kind: "missing_in_sqlite", legacySha256: legHash, sqliteSha256: null });
    } else {
      const dbHash = sha256Utf8(canonicalJson(existing.body));
      if (legHash !== dbHash) {
        diffs.push({ storeId: INTEGRATION_RECORD_STORE_ID, root: legacy.root, entityKey: compositeIntegrationKey(legacy.root, clientId), kind: "payload_mismatch", legacySha256: legHash, sqliteSha256: dbHash });
      }
    }
  }
  for (const [clientId, row] of dbRecords) {
    sqliteAll.push({ root: legacy.root, clientId, body: row.body });
    if (!legacy.records.has(clientId)) {
      diffs.push({ storeId: INTEGRATION_RECORD_STORE_ID, root: legacy.root, entityKey: compositeIntegrationKey(legacy.root, clientId), kind: "extra_in_sqlite", legacySha256: null, sqliteSha256: sha256Utf8(canonicalJson(row.body)) });
    }
  }
}

function diffRootOperations(
  db: Database,
  legacy: LegacyRootSnapshot,
  diffs: IntegrationShadowDiff[],
  legacyAll: { root: string; opId: string; rank: number; body: IntegrationJournalBody; retiredJson: IntegrationTombstoneBody | null }[],
  sqliteAll: { root: string; opId: string; rank: number; body: IntegrationJournalBody; retiredJson: IntegrationTombstoneBody | null }[],
): void {
  const dbOpsList = listIntegrationOperationsOnDb(db, legacy.root).map((row, idx) => ({ ...row, rank: idx + 1 }));
  const dbOps = new Map(dbOpsList.map(row => [row.opId, row]));
  const legOps = new Map(legacy.operations.map(row => [row.opId, row]));
  for (const op of legacy.operations) {
    legacyAll.push({ root: legacy.root, ...op });
    const existing = dbOps.get(op.opId);
    const legHash = sha256Utf8(canonicalJson({ rank: op.rank, body: op.body, retiredJson: op.retiredJson }));
    if (!existing) {
      diffs.push({ storeId: INTEGRATION_OPERATION_STORE_ID, root: legacy.root, entityKey: compositeIntegrationKey(legacy.root, op.opId), kind: "missing_in_sqlite", legacySha256: legHash, sqliteSha256: null });
    } else {
      const dbHash = sha256Utf8(canonicalJson({ rank: existing.rank, body: existing.body, retiredJson: existing.retiredJson }));
      if (sha256Utf8(canonicalJson(op.body)) !== sha256Utf8(canonicalJson(existing.body))) {
        diffs.push({ storeId: INTEGRATION_OPERATION_STORE_ID, root: legacy.root, entityKey: compositeIntegrationKey(legacy.root, op.opId), kind: "payload_mismatch", legacySha256: legHash, sqliteSha256: dbHash });
      } else if (sha256Utf8(canonicalJson(op.retiredJson)) !== sha256Utf8(canonicalJson(existing.retiredJson))) {
        diffs.push({ storeId: INTEGRATION_OPERATION_STORE_ID, root: legacy.root, entityKey: compositeIntegrationKey(legacy.root, op.opId), kind: "retirement_mismatch", legacySha256: legHash, sqliteSha256: dbHash });
      } else if (op.rank !== existing.rank) {
        diffs.push({ storeId: INTEGRATION_OPERATION_STORE_ID, root: legacy.root, entityKey: compositeIntegrationKey(legacy.root, op.opId), kind: "order_mismatch", legacySha256: legHash, sqliteSha256: dbHash });
      }
    }
  }
  for (const op of dbOpsList) {
    sqliteAll.push({ root: legacy.root, opId: op.opId, rank: op.rank, body: op.body, retiredJson: op.retiredJson });
    if (!legOps.has(op.opId)) {
      const dbHash = sha256Utf8(canonicalJson({ rank: op.rank, body: op.body, retiredJson: op.retiredJson }));
      diffs.push({ storeId: INTEGRATION_OPERATION_STORE_ID, root: legacy.root, entityKey: compositeIntegrationKey(legacy.root, op.opId), kind: "extra_in_sqlite", legacySha256: null, sqliteSha256: dbHash });
    }
  }
  for (const orphan of legacy.orphanTombstones) {
    diffs.push({
      storeId: INTEGRATION_OPERATION_STORE_ID,
      root: legacy.root,
      entityKey: compositeIntegrationKey(legacy.root, orphan.tombstone),
      kind: "orphan_tombstone",
      legacySha256: sha256Utf8(canonicalJson(orphan)),
      sqliteSha256: null,
    });
  }
}

export function shadowCompareIntegrations(
  handle: OcxDbHandle,
  homeDir: string,
  options: IntegrationDaoOptions = {},
): IntegrationShadowCompareReport {
  const isFullScope = !(options.roots && options.roots.length > 0);
  const roots = discoverRoots(homeDir, handle.db, options.roots);
  const legacyRecordsAll: { root: string; clientId: string; body: IntegrationOwnershipBody }[] = [];
  const sqliteRecordsAll: { root: string; clientId: string; body: IntegrationOwnershipBody }[] = [];
  const legacyOpsAll: { root: string; opId: string; rank: number; body: IntegrationJournalBody; retiredJson: IntegrationTombstoneBody | null }[] = [];
  const sqliteOpsAll: { root: string; opId: string; rank: number; body: IntegrationJournalBody; retiredJson: IntegrationTombstoneBody | null }[] = [];
  const diffs: IntegrationShadowDiff[] = [];
  let tornLegacyLines = 0;
  let orphanLegacyTombstones = 0;

  for (const root of roots) {
    const legacy = readLegacyRoot(homeDir, root);
    tornLegacyLines += legacy.tornLines;
    orphanLegacyTombstones += legacy.orphanTombstones.length;
    diffRootRecords(handle.db, legacy, diffs, legacyRecordsAll, sqliteRecordsAll);
    diffRootOperations(handle.db, legacy, diffs, legacyOpsAll, sqliteOpsAll);
  }

  const legacyRecordsSha256 = digestRecords(legacyRecordsAll);
  const sqliteRecordsSha256 = digestRecords(sqliteRecordsAll);
  const legacyOperationsSha256 = digestOperations(legacyOpsAll);
  const sqliteOperationsSha256 = digestOperations(sqliteOpsAll);

  if (options.recordConflicts) {
    const nowMs = assertStrictTimestampMs(options.nowUnixMs ?? Date.now(), "nowUnixMs");
    const engine: OcxDbEngine = options.engine ?? "ts";
    withWriteTransaction(handle, db => {
      if (isFullScope) {
        updateStoreStateDigests(db, INTEGRATION_RECORD_STORE_ID, legacyRecordsSha256, sqliteRecordsSha256, nowMs, engine);
        updateStoreStateDigests(db, INTEGRATION_OPERATION_STORE_ID, legacyOperationsSha256, sqliteOperationsSha256, nowMs, engine);
      } else {
        ensureStoreState(db, INTEGRATION_RECORD_STORE_ID, nowMs, engine);
        ensureStoreState(db, INTEGRATION_OPERATION_STORE_ID, nowMs, engine);
      }
      for (const diff of diffs) {
        recordStoreConflict(db, {
          storeId: diff.storeId,
          entityKey: diff.entityKey,
          conflictKind: diff.kind,
          localSha256: diff.sqliteSha256,
          remoteSha256: diff.legacySha256,
          detail: { root: diff.root, kind: diff.kind },
          detectedAtMs: nowMs,
        });
      }
    });
  }

  return { inSync: diffs.length === 0, roots, legacyRecordsSha256, sqliteRecordsSha256, legacyOperationsSha256, sqliteOperationsSha256, diffs, tornLegacyLines, orphanLegacyTombstones };
}

export function reconcileIntegrationsFromLegacy(
  handle: OcxDbHandle,
  homeDir: string,
  options: IntegrationDaoOptions = {},
): IntegrationReconcileReport {
  const isFullScope = !(options.roots && options.roots.length > 0);
  const nowMs = assertStrictTimestampMs(options.nowUnixMs ?? Date.now(), "nowUnixMs");
  const engine: OcxDbEngine = options.engine ?? "ts";
  const roots = discoverRoots(homeDir, handle.db, options.roots);
  const snapshots = roots.map(root => readLegacyRoot(homeDir, root));
  return withWriteTransaction(handle, db => {
    ensureStoreState(db, INTEGRATION_RECORD_STORE_ID, nowMs, engine);
    ensureStoreState(db, INTEGRATION_OPERATION_STORE_ID, nowMs, engine);
    let recordsWritten = 0;
    let recordsDeleted = 0;
    let operationsWritten = 0;
    let operationsRetired = 0;
    let operationsDeleted = 0;
    let tornLegacyLines = 0;
    let orphanLegacyTombstones = 0;
    const finalRecords: { root: string; clientId: string; body: IntegrationOwnershipBody }[] = [];
    const finalOps: { root: string; opId: string; rank: number; body: IntegrationJournalBody; retiredJson: IntegrationTombstoneBody | null }[] = [];

    for (const snap of snapshots) {
      tornLegacyLines += snap.tornLines;
      orphanLegacyTombstones += snap.orphanTombstones.length;
      const existingRecords = new Map(listIntegrationRecordsOnDb(db, snap.root).map(r => [r.clientId, r]));
      for (const [clientId, body] of snap.records) {
        finalRecords.push({ root: snap.root, clientId, body });
        upsertStateDoc(db, {
          storeId: INTEGRATION_RECORD_STORE_ID,
          docKey: compositeIntegrationKey(snap.root, clientId),
          payloadJson: JSON.stringify({ root: snap.root, client_id: clientId, body } satisfies StoredRecordEnvelope),
          updatedAtMs: nowMs,
          updatedByEngine: engine,
        });
        recordsWritten += 1;
      }
      for (const clientId of existingRecords.keys()) {
        if (!snap.records.has(clientId) && deleteStateDoc(db, INTEGRATION_RECORD_STORE_ID, compositeIntegrationKey(snap.root, clientId))) {
          recordsDeleted += 1;
        }
      }

      const existingOps = new Map(listIntegrationOperationsOnDb(db, snap.root).map(o => [o.opId, o]));
      const seenOps = new Set<string>();
      for (const op of snap.operations) {
        seenOps.add(op.opId);
        finalOps.push({ root: snap.root, ...op });
        const phase: IntegrationOperationPhase = op.retiredJson ? "retired" : "committed";
        if (phase === "retired") operationsRetired += 1;
        upsertStateDoc(db, {
          storeId: INTEGRATION_OPERATION_STORE_ID,
          docKey: compositeIntegrationKey(snap.root, op.opId),
          payloadJson: JSON.stringify({ root: snap.root, op_id: op.opId, seq: op.rank, phase, body: op.body, retired_json: op.retiredJson } satisfies StoredOperationEnvelope),
          updatedAtMs: nowMs,
          updatedByEngine: engine,
        });
        operationsWritten += 1;
      }
      for (const opId of existingOps.keys()) {
        if (!seenOps.has(opId) && deleteStateDoc(db, INTEGRATION_OPERATION_STORE_ID, compositeIntegrationKey(snap.root, opId))) {
          operationsDeleted += 1;
        }
      }
    }

    const recordsSha256 = digestRecords(finalRecords);
    const operationsSha256 = digestOperations(finalOps);
    if (isFullScope) {
      updateStoreStateDigests(db, INTEGRATION_RECORD_STORE_ID, recordsSha256, recordsSha256, nowMs, engine);
      updateStoreStateDigests(db, INTEGRATION_OPERATION_STORE_ID, operationsSha256, operationsSha256, nowMs, engine);
    }
    return { roots, recordsWritten, recordsDeleted, operationsWritten, operationsRetired, operationsDeleted, tornLegacyLines, orphanLegacyTombstones, recordsSha256, operationsSha256 };
  });
}
