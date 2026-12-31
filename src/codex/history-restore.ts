import type { Database } from "bun:sqlite";
import {
  classifyRecoverableHistoryError, consumeBackupIfUnchanged, hasFirstUserMessage, readBackup, writeBackup,
  type CodexHistoryFailureReason, type HistoryRowSnapshot, type ThreadRow,
} from "./history-backup";
import { sameCodexHistoryPath, type CodexHistoryBackupEntry } from "./history-manifest";
import {
  assertLegacyHistoryStore, assertLegacyHistoryWritable, CodexHistoryIntegrityError,
  inspectFirstLineProvider, readFirstLineProviderValue, tolerateMissingRollout,
} from "./history-rollout-file";
import { normalizedSessionMetaTuple, readLatestSessionMetaForId, updateSessionMeta, type SessionMetaUpdateResult } from "./history-session-meta";
import type { ParsedSessionMeta } from "./history-rollout-read";

type HistoryFileIdentity = (path: string) => string | null;

let beforeHistoryBackupConsumeForTests: (() => void) | undefined;

/** Test seam: runs after exact DB/rollout readback and before manifest fingerprint CAS. */
export function setBeforeHistoryBackupConsumeForTests(hook: (() => void) | undefined): void {
  beforeHistoryBackupConsumeForTests = hook;
}

function rowMatchesRestoreTuple(
  row: HistoryRowSnapshot,
  modelProvider: string,
  source: string,
  hasUserEvent: number,
): boolean {
  return row.model_provider === modelProvider
    && row.source === source
    && row.has_user_event === hasUserEvent;
}

function rowMatchesExpectedPostImage(row: HistoryRowSnapshot, entry: CodexHistoryBackupEntry): boolean {
  if (entry.modelProvider === "openai") {
    const hadMessage = entry.hadFirstUserMessage ?? hasFirstUserMessage(row.first_user_message);
    const postHasUserEvent = hadMessage ? 1 : entry.hasUserEvent;
    return rowMatchesRestoreTuple(row, "opencodex", entry.source, postHasUserEvent);
  }
  return hasFirstUserMessage(row.first_user_message)
    && (
      rowMatchesRestoreTuple(row, "opencodex", "cli", 1)
      // Older restore code coerced an opencodex/exec original into this exact tuple before
      // consuming its manifest. Accept that one known post-image so an interrupted old restore
      // can use its preserved first-line padding to recover exact provenance.
      || rowMatchesRestoreTuple(row, "openai", "cli", 1)
  );
}

// What `has_user_event` should read after restore, or `null` when the row is not one this manifest
// owns.
export function restoredUserEventFor(row: HistoryRowSnapshot, entry: CodexHistoryBackupEntry): 0 | 1 | null {
  if (rowMatchesRestoreTuple(row, entry.modelProvider, entry.source, entry.hasUserEvent)) {
    return entry.hasUserEvent;                                   // A
  }
  if (rowMatchesExpectedPostImage(row, entry)) return entry.hasUserEvent;  // B

  const drifted = Number(row.has_user_event) === 1 && entry.hasUserEvent === 0;
  if (!drifted) return null;

  const routeExpectedEvent = entry.hadFirstUserMessage ?? hasFirstUserMessage(row.first_user_message) ? 1 : 0;

  // D: wearing the routed tuple, so the 1 arrived after OpenCodex wrote the row. The tuple
  // is the one routing actually produces — `routeOpenai` keeps the source, `routeExec`
  // moves exec to cli — so D and C cannot both match rather than merely being ordered.
  const routedSource = entry.modelProvider === "openai" ? entry.source : "cli";
  if (rowMatchesRestoreTuple(row, "opencodex", routedSource, 1)) return 1;

  // C: wearing the original tuple.
  if (rowMatchesRestoreTuple(row, entry.modelProvider, entry.source, 1)) {
    // An exec-origin entry cannot reach here by legacy recovery: routeExec moves source to
    // cli and recovery does not move it back, so the original tuple is unreachable that way.
    if (entry.modelProvider !== "openai") return 1;
    if (entry.relabel === "none") return 1;
    if (entry.relabel === "committed") {
      return routeExpectedEvent === 1 ? 0 : 1;
    }
    if (entry.relabel === undefined) return null;  // legacy manifest: the pre-existing refusal
    // pending: two histories reach this exact row and nothing durable tells them apart.
    return routeExpectedEvent === 1 ? null : 1;
  }
  return null;
}

interface RestoreRolloutSnapshot {
  readonly identity: string;
  readonly latestProvider: string;
  readonly latestSource: string;
}

function rolloutMatchesRestoreTuple(
  meta: ParsedSessionMeta,
  entry: CodexHistoryBackupEntry,
  provider: string,
  source: string,
): boolean {
  const tuple = normalizedSessionMetaTuple(meta);
  return meta.record.payload.id === entry.id
    && tuple.provider === provider
    && tuple.source === source;
}

function rolloutMatchesExpectedPostImage(meta: ParsedSessionMeta, entry: CodexHistoryBackupEntry): boolean {
  if (entry.modelProvider === "openai") {
    const tuple = normalizedSessionMetaTuple(meta);
    const rawSource = meta.record.payload.source;
    return meta.record.payload.id === entry.id
      && tuple.provider === "opencodex"
      // Older/native session_meta records can omit source even when SQLite identifies the
      // surface as vscode. Apply changes only the provider, so absence is a valid post-image;
      // restore appends the exact manifest source before consuming provenance.
      && ((typeof rawSource !== "string" || !rawSource) || tuple.source === entry.source);
  }
  return rolloutMatchesRestoreTuple(meta, entry, "opencodex", "cli")
    // Keep the same one-version recovery bridge as the database tuple check: older forced
    // restore code could already have produced openai/cli before consuming this manifest.
    || rolloutMatchesRestoreTuple(meta, entry, "openai", "cli");
}

function snapshotRolloutForRestore(entry: CodexHistoryBackupEntry, historyFileIdentity: HistoryFileIdentity): RestoreRolloutSnapshot {
  const identityBefore = historyFileIdentity(entry.rolloutPath);
  if (identityBefore === null) {
    throw new CodexHistoryIntegrityError("history_backup_rollout_unrestorable");
  }
  const latest = readLatestSessionMetaForId(entry.rolloutPath, entry.id);
  if (!latest
    || (!rolloutMatchesRestoreTuple(latest, entry, entry.modelProvider, entry.source)
      && !rolloutMatchesExpectedPostImage(latest, entry))) {
    throw new CodexHistoryIntegrityError("history_backup_rollout_postimage_mismatch");
  }
  const firstProvider = readFirstLineProviderValue(entry.rolloutPath, entry.id);
  if (firstProvider !== "openai" && firstProvider !== "opencodex") {
    throw new CodexHistoryIntegrityError("history_backup_rollout_postimage_mismatch");
  }
  if (inspectFirstLineProvider(entry.rolloutPath, entry.id, entry.modelProvider) === "unsafe") {
    throw new CodexHistoryIntegrityError("history_backup_rollout_unrestorable");
  }
  if (historyFileIdentity(entry.rolloutPath) !== identityBefore) {
    throw new CodexHistoryIntegrityError("history_backup_rollout_changed_during_restore");
  }
  const tuple = normalizedSessionMetaTuple(latest);
  return {
    identity: identityBefore,
    latestProvider: tuple.provider,
    latestSource: tuple.source,
  };
}

interface RestoreTargetPreflight {
  readonly snapshots: Map<string, HistoryRowSnapshot>;
  readonly rolloutSnapshots: Map<string, RestoreRolloutSnapshot>;
}

/**
 * Read-only authority shared by restore and status/doctor. Every manifest entry must still
 * identify either its exact target tuple or the one OpenCodex post-image, and its rollout
 * must be present, stable, same-id, and durably restorable before callers call it pending.
 */
export function preflightRestoreTargets(
  getCurrent: (id: string) => HistoryRowSnapshot | null,
  entries: CodexHistoryBackupEntry[],
  historyFileIdentity: HistoryFileIdentity,
): RestoreTargetPreflight {
  const snapshots = preflightRestoreRows(getCurrent, entries);
  const rolloutSnapshots = new Map<string, RestoreRolloutSnapshot>();
  for (const entry of entries) {
    // Validate every rollout before the first mutation. A later missing, foreign, or
    // unpatchable entry must not leave an earlier file partially restored.
    rolloutSnapshots.set(entry.id, snapshotRolloutForRestore(entry, historyFileIdentity));
  }
  return { snapshots, rolloutSnapshots };
}

/** Cheap manifest-to-database authority check used by recurring no-op probes. */
export function preflightRestoreRows(
  getCurrent: (id: string) => HistoryRowSnapshot | null,
  entries: CodexHistoryBackupEntry[],
): Map<string, HistoryRowSnapshot> {
  const snapshots = new Map<string, HistoryRowSnapshot>();
  for (const entry of entries) {
    const row = getCurrent(entry.id);
    if (!row || typeof row.rollout_path !== "string" || !sameCodexHistoryPath(row.rollout_path, entry.rolloutPath)) {
      throw new CodexHistoryIntegrityError("history_backup_target_mismatch");
    }
    if (restoredUserEventFor(row, entry) === null) {
      throw new CodexHistoryIntegrityError("history_backup_postimage_mismatch");
    }
    snapshots.set(entry.id, row);
  }
  return snapshots;
}

function assertRestoreReadback(
  getCurrent: (id: string) => HistoryRowSnapshot | null,
  entries: CodexHistoryBackupEntry[],
): void {
  for (const entry of entries) {
    const row = getCurrent(entry.id);
    if (!row
      || !sameCodexHistoryPath(row.rollout_path, entry.rolloutPath)
      || !rowMatchesRestoreTuple(row, entry.modelProvider, entry.source, Number(row.has_user_event) === 1 ? 1 : 0)
      || restoredUserEventFor(row, entry) === null) {
      throw new CodexHistoryIntegrityError("history_backup_database_readback_mismatch");
    }
    const latest = readLatestSessionMetaForId(entry.rolloutPath, entry.id);
    if (inspectFirstLineProvider(entry.rolloutPath, entry.id, entry.modelProvider) !== "current"
      || !latest
      || !rolloutMatchesRestoreTuple(latest, entry, entry.modelProvider, entry.source)) {
      throw new CodexHistoryIntegrityError("history_backup_rollout_readback_mismatch");
    }
  }
}

export function relabelAllRoutedHistoryToOpenai(db: Database): { rows: number; files: number } {
  const rows = db
    .query<ThreadRow, []>(`
      SELECT id, rollout_path, model_provider, source, has_user_event
      FROM threads
      WHERE model_provider = 'opencodex'
        AND trim(coalesce(first_user_message, '')) != ''
    `)
    .all();

  if (rows.length > 0) assertLegacyHistoryStore(db);
  for (const row of rows) assertLegacyHistoryWritable(row.rollout_path);
  let files = 0;
  for (const row of rows) {
    try {
      if (updateSessionMeta(row.rollout_path, row.id, {
        provider: "openai",
        source: row.source === "exec" ? "cli" : undefined,
      }).changed) files++;
    } catch (error) {
      tolerateMissingRollout(error, row.rollout_path);
    }
  }

  const restore = db.transaction(() => {
    const update = db.query(`
      UPDATE threads
      SET model_provider = 'openai',
          source = CASE WHEN source = 'exec' THEN 'cli' ELSE source END,
          has_user_event = 1
      WHERE id = ?
    `);
    for (const row of rows) update.run(row.id);
  });
  restore();
  return { rows: rows.length, files };
}

export function restoreCodexHistoryProvider(
  stateDbPath: string,
  backupPath: string,
  openStateDb: (path: string) => Database,
  historyFileIdentity: HistoryFileIdentity,
): { rows: number; files: number; failed?: true; failureReason?: CodexHistoryFailureReason } {
  const backup = readBackup(backupPath, stateDbPath);
  const manifest = backup.manifest;
  const entries = Object.values(manifest.entries);

  for (const entry of entries) assertLegacyHistoryWritable(entry.rolloutPath);

  const db = openStateDb(stateDbPath);
  try {
    if (entries.length === 0) return { rows: 0, files: 0 };
    assertLegacyHistoryStore(db);

    // Validate the whole manifest-to-database target set before touching a rollout. Only the
    // OpenCodex post-image (or an already-restored target from an interrupted retry) is owned by
    // this manifest. Any other tuple is a newer/foreign provider decision and must win.
    const current = db.query<HistoryRowSnapshot, [string]>(`
      SELECT id, rollout_path, model_provider, source, has_user_event, first_user_message
      FROM threads WHERE id = ?
    `);
    const { snapshots, rolloutSnapshots } = preflightRestoreTargets(id => current.get(id), entries, historyFileIdentity);

    let files = 0;
    const restore = db.transaction(() => {
      const update = db.query(`
        UPDATE threads
        SET model_provider = ?,
            source = ?,
            has_user_event = ?
        WHERE id = ?
          AND rollout_path = ?
          AND model_provider = ?
          AND source = ?
          AND has_user_event = ?
          AND first_user_message IS ?
      `);
      for (const entry of entries) {
        const before = snapshots.get(entry.id);
        if (!before) throw new CodexHistoryIntegrityError("history_backup_snapshot_missing");
        // Codex-side activity that arrived after OpenCodex wrote the row is the user's, and
        // restoring the manifest's snapshot over it would erase it.
        const restoredEvent = restoredUserEventFor(before, entry) ?? entry.hasUserEvent;
        const result = update.run(
          entry.modelProvider,
          entry.source,
          restoredEvent,
          entry.id,
          before.rollout_path,
          before.model_provider,
          before.source,
          before.has_user_event,
          before.first_user_message,
        );
        if (result.changes !== 1) {
          throw new CodexHistoryIntegrityError("history_backup_database_changed_during_restore");
        }
      }
      // Only after every database CAS matched may a rollout move. Keeping the SQLite
      // transaction open means a file-side refusal rolls the database back, while the manifest
      // remains the durable retry journal for an exceptional I/O failure.
      for (const entry of entries) {
        const before = rolloutSnapshots.get(entry.id);
        if (!before) throw new CodexHistoryIntegrityError("history_backup_rollout_snapshot_missing");
        let updated: SessionMetaUpdateResult;
        try {
          updated = updateSessionMeta(
            entry.rolloutPath,
            entry.id,
            { provider: entry.modelProvider, source: entry.source },
            { ...before, fileIdentity: historyFileIdentity },
          );
        } catch (error) {
          if (historyFileIdentity(entry.rolloutPath) !== before.identity) files++;
          throw error;
        }
        if (updated.changed) files++;
        if (updated.conflict) {
          throw new CodexHistoryIntegrityError("history_backup_rollout_changed_during_restore");
        }
        if (!updated.durableProvider) {
          throw new CodexHistoryIntegrityError("history_backup_rollout_unrestorable");
        }
      }
    });
    try {
      restore();
    } catch (error) {
      if (files > 0) {
        throw new CodexHistoryIntegrityError("history_backup_partial_restore", { rows: 0, files });
      }
      throw error;
    }

    try {
      const getCurrent = (id: string) => current.get(id);
      assertRestoreReadback(getCurrent, entries);
      beforeHistoryBackupConsumeForTests?.();
      assertRestoreReadback(getCurrent, entries);
      consumeBackupIfUnchanged(backupPath, stateDbPath, backup.fingerprint);
    } catch (error) {
      if (error instanceof CodexHistoryIntegrityError) {
        throw new CodexHistoryIntegrityError(error.message, { rows: entries.length, files });
      }
      // The restore landed and its readback passed; only finalization failed, so the
      // manifest survives on disk. Record that its relabel is undone, or a later routing
      // attempt cannot tell this entry from one still mid-route and has to keep a baseline
      // that is now stale. Best-effort: a failure here leaves exactly the prior state.
      try {
        for (const entry of entries) {
          const stored = manifest.entries[entry.id];
          if (stored) stored.relabel = "none";
        }
        manifest.version = 2;
        writeBackup(backupPath, manifest, stateDbPath);
      } catch { /* the surviving manifest keeps its previous marker */ }
      const failureReason = classifyRecoverableHistoryError(error);
      if (failureReason) {
        return {
          rows: entries.length,
          files,
          failed: true,
          failureReason,
        };
      }
      // Once exact targets were written, an unclassified finalization failure is an
      // applied-but-not-converged integrity state. Preserve that progress instead of
      // reporting a zero-change failure that invites an unsafe blind retry.
      throw new CodexHistoryIntegrityError("history_backup_finalization_failed", {
        rows: entries.length,
        files,
      });
    }
    return { rows: entries.length, files };
  } finally {
    db.close();
  }
}
