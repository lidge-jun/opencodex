import { resolve } from "node:path";
import { getConfigDir } from "../config/config-dir";
import { createVerifiedOcxDbBackup, sanitizeBackupReason } from "../state/db/backup";
import {
  OCX_APPLICATION_ID,
  OCX_CURRENT_SCHEMA_VERSION,
  readVersionOnConnection,
} from "../state/db/connection";
import { exportLegacyForVersion, validateExportTargetVersion } from "../state/db/export";
import { ocxDbBackupDirForHome, ocxDbPathForHome, openOcxDb, probeOcxDbVersion } from "../state/db/open";
import { countPendingOutboxOnDb } from "../state/db/outbox";
import { restoreBackup } from "../state/db/restore";
import {
  OCX_LOGICAL_STORE_PHASES,
  OcxStorePhaseError,
  assertStoreAllowedInOcxDb,
  listOpenConflictsOnDb,
  listStoreStates,
  parseLogicalStorePhase,
  setStorePhase,
} from "../state/db/stores";
import { verifyOcxDbPath } from "../state/db/verify";
import { CliUsageError, takeFlag, takeOption } from "./runtime-api";

const DB_USAGE = [
  "Usage:",
  "  ocx db status [--json]",
  "  ocx db verify [--json]",
  "  ocx db backup [--reason <name>] [--json]",
  "  ocx db restore <backup> [--json]",
  "  ocx db phase <store> <legacy|shadow|db|db_only> [--force] [--json]",
  "  ocx db export --for <version> [--contract <path>] [--dry-run] [--json]",
].join("\n");

interface DbCommandOptions {
  readonly homeDir?: string;
}

function emitJson(payload: unknown): void {
  console.log(JSON.stringify(payload));
}

function emitError(wantsJson: boolean, message: string, code = 1): number {
  if (wantsJson) emitJson({ ok: false, error: message });
  else console.error(`Error: ${message}`);
  return code;
}

function handleStatus(args: string[], homeDir: string): number {
  const wantsJson = takeFlag(args, "--json");
  if (args.length > 0) return emitError(wantsJson, `unexpected arguments: ${args.join(" ")}\n${DB_USAGE}`, 2);

  const dbPath = ocxDbPathForHome(homeDir);
  const backupDir = ocxDbBackupDirForHome(homeDir);
  const probe = probeOcxDbVersion(dbPath);
  if (probe.kind === "missing-or-empty") {
    const payload = {
      ok: true,
      exists: false,
      dbPath,
      backupDir,
      applicationId: OCX_APPLICATION_ID,
      supportedSchemaVersion: OCX_CURRENT_SCHEMA_VERSION,
      stores: [],
      pendingOutboxCount: 0,
      openConflictCount: 0,
    };
    if (wantsJson) emitJson(payload);
    else console.log(`ocx.db not initialized at ${dbPath} (all stores on legacy phase).`);
    return 0;
  }

  const handle = openOcxDb({ path: dbPath, backupDir, readOnly: true, autoMigrate: false });
  try {
    const stores = listStoreStates(handle);
    const pendingOutboxCount = countPendingOutboxOnDb(handle.db);
    const openConflictCount = listOpenConflictsOnDb(handle.db).length;
    const payload = {
      ok: true,
      exists: true,
      dbPath,
      backupDir,
      applicationId: probe.state.applicationId,
      userVersion: probe.state.userVersion,
      schemaVersion: probe.state.metaSchemaVersion,
      minReaderVersion: probe.state.metaMinReaderVersion,
      supportedSchemaVersion: OCX_CURRENT_SCHEMA_VERSION,
      stores,
      pendingOutboxCount,
      openConflictCount,
    };
    if (wantsJson) {
      emitJson(payload);
    } else {
      console.log(`Database: ${dbPath}`);
      console.log(`Schema: v${probe.state.userVersion} (min_reader v${probe.state.metaMinReaderVersion ?? "?"})`);
      console.log(`Stores tracked: ${stores.length}, pending outbox: ${pendingOutboxCount}, open conflicts: ${openConflictCount}`);
      for (const store of stores) {
        console.log(`  - ${store.storeId}: ${store.phase} (db=${store.dbPhase}, format=${store.formatVersion}, gen=${store.generation})`);
      }
    }
    return 0;
  } finally {
    handle.close();
  }
}

function handleVerify(args: string[], homeDir: string): number {
  const wantsJson = takeFlag(args, "--json");
  if (args.length > 0) return emitError(wantsJson, `unexpected arguments: ${args.join(" ")}\n${DB_USAGE}`, 2);

  const dbPath = ocxDbPathForHome(homeDir);
  if (probeOcxDbVersion(dbPath).kind !== "existing") {
    return emitError(wantsJson, `ocx.db does not exist at ${dbPath}`, 1);
  }
  const report = verifyOcxDbPath(dbPath);
  if (wantsJson) {
    emitJson({ ...report, dbPath });
  } else if (report.ok) {
    console.log(`OK: ${dbPath} (schema v${report.userVersion}, ${report.tables.length} STRICT tables, quick_check ok)`);
  } else {
    console.error(`FAILED: ${dbPath}`);
    for (const issue of report.issues) console.error(`  - ${issue}`);
  }
  return report.ok ? 0 : 1;
}

function handleBackup(args: string[], homeDir: string): number {
  const wantsJson = takeFlag(args, "--json");
  const reasonOpt = takeOption(args, "--reason");
  if (args.length > 0) return emitError(wantsJson, `unexpected arguments: ${args.join(" ")}\n${DB_USAGE}`, 2);

  let validatedReason: string;
  try {
    validatedReason = sanitizeBackupReason(reasonOpt ?? "manual") ?? "manual";
  } catch (error) {
    return emitError(wantsJson, error instanceof Error ? error.message : String(error), 2);
  }

  const dbPath = ocxDbPathForHome(homeDir);
  if (probeOcxDbVersion(dbPath).kind !== "existing") {
    return emitError(wantsJson, `ocx.db does not exist at ${dbPath}`, 1);
  }
  const backupDir = ocxDbBackupDirForHome(homeDir);
  const handle = openOcxDb({ path: dbPath, backupDir, autoMigrate: false });
  try {
    const versionState = readVersionOnConnection(handle.db);
    const receipt = createVerifiedOcxDbBackup(handle, {
      backupDir,
      fromVersion: versionState.userVersion,
      toVersion: versionState.userVersion,
      reason: validatedReason,
    });
    if (wantsJson) emitJson({ ok: true, backup: receipt });
    else console.log(`Backup created: ${receipt.path} (${receipt.byteLen} bytes, sha256=${receipt.sha256})`);
    return 0;
  } finally {
    handle.close();
  }
}

function handleRestore(args: string[], homeDir: string): number {
  const wantsJson = takeFlag(args, "--json");
  const backupArg = args.shift();
  if (!backupArg || backupArg.startsWith("-")) {
    return emitError(wantsJson, `backup path is required\n${DB_USAGE}`, 2);
  }
  if (args.length > 0) return emitError(wantsJson, `unexpected arguments: ${args.join(" ")}\n${DB_USAGE}`, 2);

  const dbPath = ocxDbPathForHome(homeDir);
  const backupDir = ocxDbBackupDirForHome(homeDir);
  const backupPath = resolve(backupArg);
  const receipt = restoreBackup({ dbPath, backupPath, backupDir });
  if (wantsJson) {
    emitJson({ ok: true, ...receipt });
  } else {
    console.log(`Restored ${receipt.dbPath} from ${receipt.restoredFrom}`);
    if (receipt.preRestoreBackup) {
      console.log(`Pre-restore snapshot: ${receipt.preRestoreBackup.path}`);
    }
    console.log(`Marked dirty outbox entries: ${receipt.markedDirtyOutboxIds.length}`);
  }
  return 0;
}

function handlePhase(args: string[], homeDir: string): number {
  const wantsJson = takeFlag(args, "--json");
  const force = takeFlag(args, "--force");
  const storeId = args.shift();
  const phaseInput = args.shift();
  if (!storeId || !phaseInput || storeId.startsWith("-") || phaseInput.startsWith("-")) {
    return emitError(
      wantsJson,
      `store id and target phase (${OCX_LOGICAL_STORE_PHASES.join("|")}) are required\n${DB_USAGE}`,
      2,
    );
  }
  if (args.length > 0) return emitError(wantsJson, `unexpected arguments: ${args.join(" ")}\n${DB_USAGE}`, 2);

  let targetPhase: ReturnType<typeof parseLogicalStorePhase>;
  try {
    targetPhase = parseLogicalStorePhase(phaseInput);
  } catch (error) {
    if (error instanceof OcxStorePhaseError) {
      return emitError(wantsJson, `${error.message}\n${DB_USAGE}`, 2);
    }
    throw error;
  }

  // Validate store eligibility before opening or creating ocx.db on disk.
  assertStoreAllowedInOcxDb(storeId);

  const dbPath = ocxDbPathForHome(homeDir);
  const backupDir = ocxDbBackupDirForHome(homeDir);
  const handle = openOcxDb({ path: dbPath, backupDir });
  try {
    const result = setStorePhase(handle, storeId, targetPhase, { force });
    const payload = {
      ok: true,
      storeId: result.state.storeId,
      previousPhase: result.previousPhase,
      phase: result.state.phase,
      dbPhase: result.state.dbPhase,
      generation: result.state.generation,
      formatVersion: result.state.formatVersion,
    };
    if (wantsJson) {
      emitJson(payload);
    } else {
      console.log(
        `Store ${payload.storeId}: ${payload.previousPhase} -> ${payload.phase} (db=${payload.dbPhase}, gen=${payload.generation})`,
      );
    }
    return 0;
  } finally {
    handle.close();
  }
}

function handleExport(args: string[], homeDir: string): number {
  const wantsJson = takeFlag(args, "--json");
  const dryRun = takeFlag(args, "--dry-run");
  const targetVersion = takeOption(args, "--for");
  const contractPath = takeOption(args, "--contract");
  if (targetVersion === undefined) {
    return emitError(wantsJson, `--for <version> is required\n${DB_USAGE}`, 2);
  }
  if (args.length > 0) return emitError(wantsJson, `unexpected arguments: ${args.join(" ")}\n${DB_USAGE}`, 2);
  const versionErr = validateExportTargetVersion(targetVersion);
  if (versionErr) return emitError(wantsJson, `${versionErr}\n${DB_USAGE}`, 2);

  const result = exportLegacyForVersion({
    homeDir,
    targetVersion,
    updateContractPath: contractPath ? resolve(contractPath) : undefined,
    dryRun,
  });
  if (wantsJson) {
    emitJson(result);
  } else if (result.ok) {
    const prefix = result.dryRun ? "Dry-run export" : "Exported";
    console.log(`${prefix} for version ${result.targetVersion}: ${result.stores.length} store(s).`);
    for (const store of result.stores) {
      console.log(`  - ${store.storeId} -> ${store.relPath} (${store.previousPhase} -> ${store.phase})`);
    }
  } else {
    console.error(`Export refused for version ${result.targetVersion}: ${result.refusalReason}`);
  }
  return result.ok ? 0 : 1;
}

export async function runDbCommand(
  argv: readonly string[],
  options: DbCommandOptions = {},
): Promise<number> {
  const wantsJson = argv.includes("--json");
  const args = [...argv];
  const subcommand = args.shift();
  if (!subcommand || subcommand.startsWith("-")) {
    return emitError(wantsJson, DB_USAGE, 2);
  }

  const homeDir = options.homeDir ?? getConfigDir();
  try {
    switch (subcommand) {
      case "status":
        return handleStatus(args, homeDir);
      case "verify":
        return handleVerify(args, homeDir);
      case "backup":
        return handleBackup(args, homeDir);
      case "restore":
        return handleRestore(args, homeDir);
      case "phase":
        return handlePhase(args, homeDir);
      case "export":
        return handleExport(args, homeDir);
      default:
        return emitError(wantsJson, `unknown db subcommand: ${subcommand}\n${DB_USAGE}`, 2);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return emitError(wantsJson, message, error instanceof CliUsageError ? 2 : 1);
  }
}
