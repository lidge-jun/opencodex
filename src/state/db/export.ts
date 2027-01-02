import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { PRE_CONTRACT_HOME, PRE_CONTRACT_READS } from "../../update/pre-contract-stores.mjs";
import {
  UPDATE_CONTRACT_FILENAME,
  parseUpdateContract,
  type UpdateContract,
} from "../../update/state-compatibility.mjs";
import { STATE_STORE_FORMATS } from "../formats";
import { stateManifestPath, writeStateManifest } from "../manifest";
import { createVerifiedOcxDbBackup, type OcxDbBackupReceipt } from "./backup";
import {
  readVersionOnConnection,
  withWriteTransaction,
  type OcxDbEngine,
  type OcxDbHandle,
} from "./connection";
import { ocxDbBackupDirForHome, ocxDbPathForHome, openOcxDb, probeOcxDbVersion } from "./open";
import { listActiveMirrorOutboxOnDb, markOutboxDoneOnDb } from "./outbox";
import {
  assertNoSymlinksUnderRoot,
  ensurePrivateDir,
  readFileSnapshotIfPresent,
  sha256Bytes,
  validateStoreRelPath,
  writePrivateAtomicBytes,
} from "./store-fs";
import {
  assertStoreAllowedInOcxDb,
  isCredentialStoreId,
  listStoreStatesOnDb,
  lookupStateStoreFormat,
  setStorePhaseOnDb,
  upsertStoreFileOnDb,
  type OcxLogicalStorePhase,
  type OcxStoreStateRow,
} from "./stores";

let exportStageSeq = 0;

export interface ExportStoreMaterializer {
  readonly storeId: string;
  readonly relPath?: string;
  readonly renderLegacyBytes: (db: Database, storeState: OcxStoreStateRow) => Uint8Array | string | null;
  readonly verifyLegacyBytes?: (bytes: Uint8Array) => void;
}

export interface ExportLegacyForVersionOptions {
  readonly homeDir: string;
  readonly targetVersion: string;
  readonly dbPath?: string;
  readonly backupDir?: string;
  readonly targetPackageDir?: string;
  readonly updateContractPath?: string;
  readonly targetContract?: UpdateContract;
  readonly storeIds?: readonly string[];
  readonly materializers?: readonly ExportStoreMaterializer[];
  readonly dryRun?: boolean;
  readonly engine?: OcxDbEngine;
  readonly nowUnixMs?: number;
  readonly afterStageHook?: (stagingDir: string) => void;
}

export interface ExportedStoreReceipt {
  readonly storeId: string;
  readonly relPath: string;
  readonly previousPhase: OcxLogicalStorePhase;
  readonly phase: OcxLogicalStorePhase;
  readonly sha256: string;
  readonly byteLen: number;
  readonly formatVersion: number;
}

export interface ExportLegacyResult {
  readonly ok: boolean;
  readonly compatible: boolean;
  readonly dryRun: boolean;
  readonly targetVersion: string;
  readonly contractSource: "explicit" | "file" | "pre-contract";
  readonly stagingDir: string | null;
  readonly preExportBackup: OcxDbBackupReceipt | null;
  readonly stores: readonly ExportedStoreReceipt[];
  readonly refusalReason: string | null;
}

interface PreparedExportItem {
  readonly store: OcxStoreStateRow;
  readonly relPath: string;
  readonly absolutePath: string;
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly verifyLegacyBytes?: (bytes: Uint8Array) => void;
}

export function validateExportTargetVersion(version: string): string | null {
  const trimmed = version.trim();
  if (!trimmed || trimmed.length > 64 || !/^[0-9A-Za-z._+-]+$/.test(trimmed)) {
    return `invalid target version: ${JSON.stringify(version)}`;
  }
  return null;
}

function resolveTargetReads(options: ExportLegacyForVersionOptions): {
  readonly ok: true;
  readonly reads: Readonly<Record<string, readonly [number, number]>>;
  readonly source: "explicit" | "file" | "pre-contract";
} | {
  readonly ok: false;
  readonly source: "explicit" | "file" | "pre-contract";
  readonly reason: string;
} {
  if (options.targetContract) {
    const parsed = parseUpdateContract(JSON.stringify(options.targetContract), options.targetVersion);
    if (!parsed.ok) {
      return { ok: false, source: "explicit", reason: `${UPDATE_CONTRACT_FILENAME} invalid: ${parsed.reason}` };
    }
    return { ok: true, reads: parsed.contract.reads, source: "explicit" };
  }

  const contractPath = options.updateContractPath
    ?? (options.targetPackageDir ? join(options.targetPackageDir, UPDATE_CONTRACT_FILENAME) : undefined);

  if (contractPath !== undefined) {
    if (!existsSync(contractPath)) {
      if (options.updateContractPath) {
        return { ok: false, source: "file", reason: `${UPDATE_CONTRACT_FILENAME} not found at ${contractPath}` };
      }
      return { ok: true, reads: PRE_CONTRACT_READS, source: "pre-contract" };
    }
    const text = readFileSync(contractPath, "utf8");
    const parsed = parseUpdateContract(text, options.targetVersion);
    if (!parsed.ok) {
      return { ok: false, source: "file", reason: `${UPDATE_CONTRACT_FILENAME} invalid: ${parsed.reason}` };
    }
    return { ok: true, reads: parsed.contract.reads, source: "file" };
  }

  return { ok: true, reads: PRE_CONTRACT_READS, source: "pre-contract" };
}

function checkStoreCompatibility(
  store: OcxStoreStateRow,
  reads: Readonly<Record<string, readonly [number, number]>>,
  targetVersion: string,
): string | null {
  const formatMeta = lookupStateStoreFormat(store.storeId);
  const range = Object.hasOwn(reads, store.storeId) ? reads[store.storeId] : undefined;
  if (range !== undefined) {
    if (store.formatVersion < range[0] || store.formatVersion > range[1]) {
      return `store "${store.storeId}" is format ${store.formatVersion}, outside version ${targetVersion} read range [${range[0]}, ${range[1]}]`;
    }
    return null;
  }
  const kind = formatMeta?.kind ?? "authoritative";
  if (kind !== "derived" && (store.formatVersion > 1 || Object.hasOwn(PRE_CONTRACT_HOME, store.storeId))) {
    return `store "${store.storeId}" (format ${store.formatVersion}) is unknown to version ${targetVersion}`;
  }
  return null;
}

function defaultVerifyBytes(relPath: string, bytes: Uint8Array): void {
  if (relPath.endsWith(".json")) {
    JSON.parse(Buffer.from(bytes).toString("utf8"));
  }
}

function prepareStoreExportItems(
  db: Database,
  homeDir: string,
  stores: readonly OcxStoreStateRow[],
  materializers: readonly ExportStoreMaterializer[],
): { readonly ok: true; readonly items: PreparedExportItem[] } | { readonly ok: false; readonly reason: string } {
  const byStore = new Map(materializers.map(m => [m.storeId, m]));
  const items: PreparedExportItem[] = [];

  for (const store of stores) {
    if (isCredentialStoreId(store.storeId)) {
      return { ok: false, reason: `refusing export of credential store "${store.storeId}"` };
    }
    assertStoreAllowedInOcxDb(store.storeId);
    const custom = byStore.get(store.storeId);
    if (custom) {
      const rendered = custom.renderLegacyBytes(db, store);
      if (rendered === null) {
        return { ok: false, reason: `materializer for store "${store.storeId}" returned no legacy bytes` };
      }
      const fallbackRelPath = custom.relPath ?? lookupStateStoreFormat(store.storeId)?.filename;
      if (!fallbackRelPath || fallbackRelPath.includes("*")) {
        return { ok: false, reason: `store "${store.storeId}" has no concrete legacy relative path` };
      }
      const { normalizedRelPath, absolutePath } = validateStoreRelPath(homeDir, fallbackRelPath);
      const bytes = typeof rendered === "string" ? Buffer.from(rendered, "utf8") : Buffer.from(rendered);
      items.push({
        store,
        relPath: normalizedRelPath,
        absolutePath,
        bytes,
        sha256: sha256Bytes(bytes),
        verifyLegacyBytes: custom.verifyLegacyBytes,
      });
      continue;
    }

    const docs = db
      .query<{ doc_key: string; payload_json: string }, [string]>(
        "SELECT doc_key, payload_json FROM state_doc WHERE store_id = ?1 ORDER BY doc_key ASC",
      )
      .all(store.storeId);
    if (docs.length === 0) {
      return {
        ok: false,
        reason: `store "${store.storeId}" is in phase "${store.phase}" with no state_doc rows or materializer`,
      };
    }
    for (const doc of docs) {
      const { normalizedRelPath, absolutePath } = validateStoreRelPath(homeDir, doc.doc_key);
      const bytes = Buffer.from(doc.payload_json, "utf8");
      items.push({
        store,
        relPath: normalizedRelPath,
        absolutePath,
        bytes,
        sha256: sha256Bytes(bytes),
      });
    }
  }
  return { ok: true, items };
}

function verifyStagedFiles(
  stagingDir: string,
  items: readonly PreparedExportItem[],
): void {
  for (const item of items) {
    const stagedPath = join(stagingDir, item.relPath);
    assertNoSymlinksUnderRoot(stagingDir, stagedPath);
    const actual = readFileSync(stagedPath);
    if (actual.byteLength !== item.bytes.byteLength || sha256Bytes(actual) !== item.sha256) {
      throw new Error(`staged export verification failed for ${item.store.storeId}:${item.relPath}`);
    }
    defaultVerifyBytes(item.relPath, actual);
    item.verifyLegacyBytes?.(actual);
  }
}

function swapStagedExportItems(
  homeDir: string,
  stagingDir: string,
  items: readonly PreparedExportItem[],
): Array<{ readonly item: PreparedExportItem; readonly mtimeMs: number }> {
  const originals = items.map(item => ({
    item,
    previous: readFileSnapshotIfPresent(item.absolutePath, homeDir),
  }));
  const swapped: Array<{ readonly item: PreparedExportItem; readonly mtimeMs: number }> = [];
  try {
    for (const { item } of originals) {
      const stagedBytes = readFileSync(join(stagingDir, item.relPath));
      const written = writePrivateAtomicBytes(item.absolutePath, stagedBytes, { rootDir: homeDir });
      swapped.push({ item, mtimeMs: written.mtimeMs });
    }
    return swapped;
  } catch (error) {
    for (let i = swapped.length - 1; i >= 0; i -= 1) {
      const entry = originals[i]!;
      try {
        if (entry.previous) {
          writePrivateAtomicBytes(entry.item.absolutePath, entry.previous.bytes, { rootDir: homeDir });
        } else {
          rmSync(entry.item.absolutePath, { force: true });
        }
      } catch {
        // Best-effort rollback of already-swapped files.
      }
    }
    throw error;
  }
}

function commitExportHandoff(
  handle: OcxDbHandle,
  swapped: ReadonlyArray<{ readonly item: PreparedExportItem; readonly mtimeMs: number }>,
  options: { readonly homeDir: string; readonly targetVersion: string; readonly engine: OcxDbEngine; readonly nowUnixMs: number },
): ExportedStoreReceipt[] {
  const receipts: ExportedStoreReceipt[] = [];
  const transitionedStores = new Set<string>();
  const exportedFormats = new Map<string, number>();

  withWriteTransaction(handle, db => {
    for (const { item, mtimeMs } of swapped) {
      upsertStoreFileOnDb(db, {
        storeId: item.store.storeId,
        relPath: item.relPath,
        sha256: item.sha256,
        byteLen: item.bytes.byteLength,
        mtimeMs,
        observedAtMs: options.nowUnixMs,
      });
      if (!transitionedStores.has(item.store.storeId)) {
        transitionedStores.add(item.store.storeId);
        exportedFormats.set(item.store.storeId, item.store.formatVersion);
        setStorePhaseOnDb(db, item.store.storeId, "legacy", {
          force: true,
          engine: options.engine,
          nowUnixMs: options.nowUnixMs,
          legacySha256: item.sha256,
        });
        for (const pending of listActiveMirrorOutboxOnDb(db, item.store.storeId)) {
          markOutboxDoneOnDb(db, pending.id, options.nowUnixMs);
        }
      }
      receipts.push({
        storeId: item.store.storeId,
        relPath: item.relPath,
        previousPhase: item.store.phase,
        phase: "legacy",
        sha256: item.sha256,
        byteLen: item.bytes.byteLength,
        formatVersion: item.store.formatVersion,
      });
    }
    db.query(
      `INSERT INTO ocx_meta (key, value, updated_at_ms)
       VALUES ('last_export_for_version', ?1, ?2)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms`,
    ).run(options.targetVersion, options.nowUnixMs);
  });

  if (existsSync(stateManifestPath(options.homeDir))) {
    const adjustedStores = STATE_STORE_FORMATS.map(row => {
      const exported = exportedFormats.get(row.id);
      if (exported === undefined || exported >= row.format) return row;
      return Object.freeze({ ...row, format: exported, minReader: Math.min(row.minReader, exported) });
    });
    writeStateManifest({
      version: options.targetVersion,
      configDir: options.homeDir,
      stores: adjustedStores,
      allowExportDowngrade: true,
    });
  }
  return receipts;
}

function refusedExport(
  targetVersion: string,
  dryRun: boolean,
  compatible: boolean,
  contractSource: "explicit" | "file" | "pre-contract",
  refusalReason: string,
): ExportLegacyResult {
  return {
    ok: false,
    compatible,
    dryRun,
    targetVersion,
    contractSource,
    stagingDir: null,
    preExportBackup: null,
    stores: [],
    refusalReason,
  };
}

export function exportLegacyForVersion(options: ExportLegacyForVersionOptions): ExportLegacyResult {
  const dryRun = options.dryRun === true;
  const versionError = validateExportTargetVersion(options.targetVersion);
  if (versionError) return refusedExport(options.targetVersion, dryRun, false, "pre-contract", versionError);

  const contractCheck = resolveTargetReads(options);
  if (!contractCheck.ok) {
    return refusedExport(options.targetVersion, dryRun, false, contractCheck.source, contractCheck.reason);
  }

  const dbPath = options.dbPath ?? ocxDbPathForHome(options.homeDir);
  if (probeOcxDbVersion(dbPath).kind !== "existing") {
    return {
      ok: true,
      compatible: true,
      dryRun,
      targetVersion: options.targetVersion,
      contractSource: contractCheck.source,
      stagingDir: null,
      preExportBackup: null,
      stores: [],
      refusalReason: null,
    };
  }

  const handle: OcxDbHandle = openOcxDb({
    path: dbPath,
    backupDir: options.backupDir ?? ocxDbBackupDirForHome(options.homeDir),
    readOnly: dryRun,
    autoMigrate: false,
  });

  let stagingDir: string | null = null;
  try {
    const selectedSet = options.storeIds ? new Set(options.storeIds) : null;
    const allStores = listStoreStatesOnDb(handle.db).filter(store =>
      selectedSet ? selectedSet.has(store.storeId) : store.phase !== "legacy",
    );

    const compatErrors = allStores
      .map(store => checkStoreCompatibility(store, contractCheck.reads, options.targetVersion))
      .filter((msg): msg is string => msg !== null);
    if (compatErrors.length > 0) {
      return refusedExport(options.targetVersion, dryRun, false, contractCheck.source, compatErrors.join("; "));
    }

    const prepared = prepareStoreExportItems(
      handle.db,
      options.homeDir,
      allStores,
      options.materializers ?? [],
    );
    if (!prepared.ok) {
      return refusedExport(options.targetVersion, dryRun, true, contractCheck.source, prepared.reason);
    }

    for (const item of prepared.items) {
      defaultVerifyBytes(item.relPath, item.bytes);
      item.verifyLegacyBytes?.(item.bytes);
    }

    if (dryRun) {
      return {
        ok: true,
        compatible: true,
        dryRun: true,
        targetVersion: options.targetVersion,
        contractSource: contractCheck.source,
        stagingDir: null,
        preExportBackup: null,
        stores: prepared.items.map(item => ({
          storeId: item.store.storeId,
          relPath: item.relPath,
          previousPhase: item.store.phase,
          phase: "legacy",
          sha256: item.sha256,
          byteLen: item.bytes.byteLength,
          formatVersion: item.store.formatVersion,
        })),
        refusalReason: null,
      };
    }

    const nowUnixMs = options.nowUnixMs ?? Date.now();
    const engine: OcxDbEngine = options.engine ?? "ts";
    const dbVersion = readVersionOnConnection(handle.db).userVersion;
    const preExportBackup = createVerifiedOcxDbBackup(handle, {
      fromVersion: dbVersion,
      toVersion: dbVersion,
      reason: "pre-export",
      nowUnixMs,
    });

    exportStageSeq += 1;
    const safeVersion = options.targetVersion.replace(/[^0-9A-Za-z._-]/g, "_");
    stagingDir = join(
      options.homeDir,
      "backups",
      "export-stage",
      `for-${safeVersion}.${nowUnixMs}.${process.pid}.${exportStageSeq}`,
    );
    ensurePrivateDir(stagingDir, options.homeDir);

    for (const item of prepared.items) {
      const stagedPath = join(stagingDir, item.relPath);
      ensurePrivateDir(dirname(stagedPath), stagingDir);
      writePrivateAtomicBytes(stagedPath, item.bytes, { rootDir: stagingDir });
    }

    verifyStagedFiles(stagingDir, prepared.items);
    options.afterStageHook?.(stagingDir);

    const swapped = swapStagedExportItems(options.homeDir, stagingDir, prepared.items);
    const receipts = commitExportHandoff(handle, swapped, {
      homeDir: options.homeDir,
      targetVersion: options.targetVersion,
      engine,
      nowUnixMs,
    });

    rmSync(stagingDir, { recursive: true, force: true });
    return {
      ok: true,
      compatible: true,
      dryRun: false,
      targetVersion: options.targetVersion,
      contractSource: contractCheck.source,
      stagingDir: null,
      preExportBackup,
      stores: receipts,
      refusalReason: null,
    };
  } catch (error) {
    if (stagingDir) {
      try {
        rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of staging directory.
      }
    }
    throw error;
  } finally {
    handle.close();
  }
}
