import type { Database } from "bun:sqlite";
import { hasFirstUserMessage, readBackup, rememberOriginal, writeBackup, type HistoryRowSnapshot } from "./history-backup";
import { CODEX_HISTORY_RESUMABLE_SOURCES } from "./history-manifest";
import { assertLegacyHistoryStore, assertLegacyHistoryWritable, CodexHistoryIntegrityError, tolerateMissingRollout } from "./history-rollout-file";
import { updateSessionMeta } from "./history-session-meta";

let beforeHistoryApplyTransactionForTests: (() => void) | undefined;

/** Test seam: runs after manifest snapshot publication and before apply's database CAS. */
export function setBeforeHistoryApplyTransactionForTests(hook: (() => void) | undefined): void {
  beforeHistoryApplyTransactionForTests = hook;
}

export function applyHistoryProvider(db: Database, stateDbPath: string, backupPath: string): { rows: number; files: number } {
  const placeholders = CODEX_HISTORY_RESUMABLE_SOURCES.map(() => "?").join(",");
  const openaiRows = db
    .query<HistoryRowSnapshot, string[]>(`
      SELECT id, rollout_path, model_provider, source, has_user_event, first_user_message
      FROM threads
      WHERE model_provider = 'openai'
        AND source IN (${placeholders})
    `)
    .all(...CODEX_HISTORY_RESUMABLE_SOURCES);
  const execRows = db
    .query<HistoryRowSnapshot, []>(`
      SELECT id, rollout_path, model_provider, source, has_user_event, first_user_message
      FROM threads
      WHERE model_provider = 'opencodex'
        AND source = 'exec'
        AND trim(coalesce(first_user_message, '')) != ''
    `)
    .all();

  if (openaiRows.length + execRows.length > 0) assertLegacyHistoryStore(db);
  for (const row of [...openaiRows, ...execRows]) assertLegacyHistoryWritable(row.rollout_path);
  const manifest = readBackup(backupPath, stateDbPath).manifest;
  for (const row of [...openaiRows, ...execRows]) rememberOriginal(manifest, row);
  writeBackup(backupPath, manifest, stateDbPath);

  let files = 0;
  const update = db.transaction(() => {
    const routeOpenai = db.query(`
      UPDATE threads
      SET model_provider = 'opencodex',
          has_user_event = ?
      WHERE id = ?
        AND rollout_path = ?
        AND model_provider = ?
        AND source = ?
        AND has_user_event = ?
        AND first_user_message IS ?
    `);
    const routeExec = db.query(`
      UPDATE threads
      SET source = 'cli',
          has_user_event = 1
      WHERE id = ?
        AND rollout_path = ?
        AND model_provider = ?
        AND source = ?
        AND has_user_event = ?
        AND first_user_message IS ?
        AND trim(coalesce(first_user_message, '')) != ''
    `);
    // CAS only the rows that were recorded in this manifest. A thread inserted after the
    // snapshot must stay native rather than becoming an untracked bare routed row.
    for (const row of openaiRows) {
      const targetEvent = hasFirstUserMessage(row.first_user_message) ? 1 : row.has_user_event;
      const result = routeOpenai.run(
        targetEvent,
        row.id,
        row.rollout_path,
        row.model_provider,
        row.source,
        row.has_user_event,
        row.first_user_message,
      );
      if (result.changes !== 1) {
        throw new CodexHistoryIntegrityError("history_apply_database_changed_during_route");
      }
    }
    for (const row of execRows) {
      const result = routeExec.run(
        row.id,
        row.rollout_path,
        row.model_provider,
        row.source,
        row.has_user_event,
        row.first_user_message,
      );
      if (result.changes !== 1) {
        throw new CodexHistoryIntegrityError("history_apply_database_changed_during_route");
      }
    }

    // File metadata remains best-effort, but only after every database CAS matched. Thus a
    // stale snapshot or a newly inserted row cannot be routed before its provenance exists.
    for (const row of openaiRows) {
      try {
        if (updateSessionMeta(row.rollout_path, row.id, { provider: "opencodex" }).changed) files++;
      } catch (error) {
        tolerateMissingRollout(error, row.rollout_path);
      }
    }
    for (const row of execRows) {
      try {
        if (updateSessionMeta(row.rollout_path, row.id, { source: "cli" }).changed) files++;
      } catch (error) {
        tolerateMissingRollout(error, row.rollout_path);
      }
    }
  });
  try {
    beforeHistoryApplyTransactionForTests?.();
    update();
  } catch (error) {
    if (files > 0) {
      throw new CodexHistoryIntegrityError("history_apply_partial_route", { rows: 0, files });
    }
    throw error;
  }

  // The routing writes landed. Resolve every pending marker and rewrite the manifest, so a
  // later restore knows the relabel is OpenCodex's rather than having to infer it. A crash
  // before this point leaves `pending`, which the observed row resolves at restore time.
  for (const row of [...openaiRows, ...execRows]) {
    const entry = manifest.entries[row.id];
    if (entry?.relabel === "pending") entry.relabel = "committed";
  }
  writeBackup(backupPath, manifest, stateDbPath);

  return { rows: openaiRows.length + execRows.length, files };
}
