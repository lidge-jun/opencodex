import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { Database } from "bun:sqlite";
import { resolveCodexStateDbPath } from "./paths";
import { openCodexStateForPreflight } from "./history-state-open";
import { statTimeMs } from "../lib/file-identity";
import { sameCodexHistoryPath } from "./history-manifest";
import {
  classifyRecoverableHistoryError, historyBackupPathFor, legacyHistoryBackupPathFor, inspectBackupForNoop, readBackup, readBackupStrict, resolveExistingHistoryBackupPath,
  type CodexHistoryFailureReason, type HistoryRowSnapshot,
} from "./history-backup";
import {
  readLatestSessionMeta, setBeforeStrictHistoryRolloutAppendForTests, setAfterStrictHistoryRolloutAppendForTests,
} from "./history-session-meta";
import { applyHistoryProvider, setBeforeHistoryApplyTransactionForTests } from "./history-apply";
import {
  preflightRestoreRows, preflightRestoreTargets, relabelAllRoutedHistoryToOpenai,
  restoreCodexHistoryProvider, restoredUserEventFor, setBeforeHistoryBackupConsumeForTests,
} from "./history-restore";
import {
  assertLegacyHistoryWritable,
  readFirstRolloutLine,
  readRolloutTailCompleteLines,
  CodexHistoryIntegrityError,
  HISTORY_PAGINATED_OPENAI_NEEDS_ROOT_OVERRIDE,
  HISTORY_PAGINATED_OPENAI_PROVIDER_LOCKED,
  HISTORY_RELABEL_STANDS_DOWN,
  setHistoryAppendHooksForTests,
} from "./history-rollout-file";

export { MAX_ROLLOUT_ZST_DECOMPRESSED_BYTES, readThreadFieldsFromRollout, type RolloutThreadFields } from "./history-rollout-read";
export { classifyRecoverableHistoryError, resolveExistingHistoryBackupPath, type CodexHistoryFailureReason };
export {
  historyBackupPathFor,
  legacyHistoryBackupPathFor,
  setBeforeHistoryApplyTransactionForTests,
  restoredUserEventFor,
  setBeforeHistoryBackupConsumeForTests,
  readLatestSessionMeta,
  setBeforeStrictHistoryRolloutAppendForTests,
  setAfterStrictHistoryRolloutAppendForTests,
  HISTORY_PAGINATED_OPENAI_NEEDS_ROOT_OVERRIDE,
  HISTORY_PAGINATED_OPENAI_PROVIDER_LOCKED,
  HISTORY_RELABEL_STANDS_DOWN,
  setHistoryAppendHooksForTests,
};

/**
 * Open the live `state_5.sqlite` the way the Codex app expects a *secondary* writer to behave:
 * wait on the WAL/file lock instead of failing instantly, so we never race the app's own
 * connection pool into a half-applied checkpoint. The app opens this DB with `busy_timeout=5s`
 * (see codex-rs `state::runtime::base_sqlite_options`); we mirror that here.
 */
let historyDbBusyTimeoutMs = 5000;

/**
 * Test-only knob: Windows CI can spend the FULL busy timeout on a transient file lock, which
 * alone exceeds bun's 5s default per-test timeout. Tests shrink this so a busy DB fails fast
 * into withHistoryRetry instead of stalling; production keeps the codex-rs-matching 5s.
 */
export function setHistoryDbBusyTimeoutForTests(ms: number): void {
  historyDbBusyTimeoutMs = ms;
}

/**
 * Carry that timeout across a realm boundary. A Worker starts from the default above and cannot
 * observe a parent that shortened the window — the same reason its run message carries the homes
 * explicitly — so `history-job.ts` sends this value and `history-worker.ts` adopts it. In
 * production both sides already hold the codex-rs-matching 5s. A non-finite or negative value is
 * refused rather than allowed to disable the wait the app expects.
 */
export function currentHistoryDbBusyTimeoutMs(): number {
  return historyDbBusyTimeoutMs;
}

export function adoptHistoryDbBusyTimeout(ms: number): void {
  if (!Number.isFinite(ms) || ms < 0) return;
  historyDbBusyTimeoutMs = Math.floor(ms);
}

function openStateDb(stateDbPath: string): Database {
  const db = new Database(stateDbPath);
  try {
    db.exec(`PRAGMA busy_timeout = ${historyDbBusyTimeoutMs}`);
  } catch {
    /* best-effort: an older sqlite without busy_timeout still works, just less politely */
  }
  return db;
}

export type CodexHistoryProvider = "openai" | "opencodex";

/** Read-only preflight before the injector changes provider definitions.
 * Native paginated history cannot participate in the legacy relabel protocol.
 * Returning a refusal preserves the existing config as well as the rollout.
 */
export function preflightCodexHistoryInjection(
  providerTableMode: boolean,
  resumeHistory: boolean,
  stateDbPath?: string,
): string | null {
  let db: Database | undefined;
  try {
    const resolvedPath = stateDbPath ?? resolveCodexStateDbPath();
    // A partially restored row may already be native while its manifest still
    // owns work. Match the restore worker's target set before removing routing.
    const restoreEntries = providerTableMode ? []
      : Object.values(readBackup(resolveExistingHistoryBackupPath(resolvedPath), resolvedPath).manifest.entries);
    if (!existsSync(resolvedPath)) {
      return restoreEntries.length > 0 ? "history_state_database_missing" : null;
    }
    // Read-only, and narrowed so a cleanly-closed WAL store is inspected rather than refused
    // (#4943). The open order is the safety property; see history-state-open.ts.
    db = openCodexStateForPreflight(resolvedPath);
    const columns = db.query<{ name: string }, []>("PRAGMA table_info(threads)").all();
    const paginatedColumn = columns.some(column => column.name === "history_mode");
    if (paginatedColumn && restoreEntries.length > 0) return HISTORY_RELABEL_STANDS_DOWN;
    for (const entry of restoreEntries) assertLegacyHistoryWritable(entry.rolloutPath);
    const rows = db.query<{ rollout_path: string; history_mode: string | null; model_provider: string }, []>(`
      SELECT rollout_path, ${paginatedColumn ? "history_mode" : "NULL AS history_mode"}, model_provider
      FROM threads
      WHERE ${providerTableMode
        ? resumeHistory ? "model_provider IN ('openai', 'opencodex')" : "0"
        : "model_provider = 'opencodex'"}
    `).all();
    // No ORDER BY: a paginated opencodex row can precede a paginated openai one, so the
    // verdict waits for the full scan instead of standing down on the first paginated row.
    let foundPaginatedRow = false;
    let foundPaginatedOpenaiRow = false;
    for (const row of rows) {
      if (paginatedColumn || row.history_mode === "paginated") {
        foundPaginatedRow = true;
        // A provider-table transition removes the root openai_base_url, and a row already
        // paginated cannot be relabeled: standing it down would route the openai-tagged
        // thread to Codex's built-in OpenAI endpoint. A still-legacy row only stands down.
        if (providerTableMode && row.history_mode === "paginated" && row.model_provider === "openai") {
          foundPaginatedOpenaiRow = true;
        }
        continue;
      }
      assertLegacyHistoryWritable(row.rollout_path);
    }
    if (foundPaginatedOpenaiRow) return HISTORY_PAGINATED_OPENAI_NEEDS_ROOT_OVERRIDE;
    return foundPaginatedRow ? HISTORY_RELABEL_STANDS_DOWN : null;
  } catch (error) {
    return error instanceof CodexHistoryIntegrityError
      ? error.message
      : "history_injection_preflight_unavailable";
  } finally {
    db?.close();
  }
}

/**
 * Read-only: does this store hold an `openai`-tagged thread Codex has already paginated (#8191)?
 * For a transition whose preflight scans no rows (client compaction relabels nothing) but which
 * still makes `opencodex` the default provider. Null when the store cannot be read.
 */
export function hasPaginatedOpenaiThreads(stateDbPath?: string): boolean | null {
  let db: Database | undefined;
  try {
    const resolvedPath = stateDbPath ?? resolveCodexStateDbPath();
    if (!existsSync(resolvedPath)) return false;
    db = openCodexStateForPreflight(resolvedPath);
    const columns = db.query<{ name: string }, []>("PRAGMA table_info(threads)").all();
    if (!columns.some(column => column.name === "history_mode")) return false;
    return db.query<{ hit: number }, []>(
      "SELECT 1 AS hit FROM threads WHERE model_provider = 'openai' AND history_mode = 'paginated' LIMIT 1",
    ).get() !== null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

function integrityFailureResult(error: CodexHistoryIntegrityError): CodexHistorySyncResult {
  return {
    rows: error.progress.rows,
    files: error.progress.files,
    failed: true,
    failureReason: "integrity",
    // The specific code, so an operator sees WHICH integrity condition stopped the
    // transition rather than a generic "run doctor". `history_apply_ambiguous_reroute` in
    // particular needs manual resolution: the manifest is intact and the safe move is to
    // inspect it, not to retry.
    integrityCode: error.message,
  };
}

export interface CodexHistorySyncResult {
  /** Rows/files changed before a last-moment integrity race; may be nonzero with `failed`. */
  rows: number;
  files: number;
  ejectedRows?: number;
  failed?: true;
  /** Why the retry budget was exhausted when `failed` is set. */
  failureReason?: CodexHistoryFailureReason;
  integrityCode?: string;
}

export interface CodexHistoryVerifiedNoopProof {
  readonly kind: "verified-noop";
  readonly pendingRows: 0;
  readonly backupEntries: 0;
  readonly canonicalStateDbPath: string;
  readonly stateDbPresent: true;
  readonly canonicalBackupPath: string;
  readonly backupPresent: boolean;
}

export type CodexHistoryNoopSnapshot =
  | CodexHistoryVerifiedNoopProof
  | {
      readonly kind: "work-pending";
      readonly pendingRows: number;
      readonly backupEntries: number;
      readonly canonicalStateDbPath: string;
      readonly stateDbPresent: boolean;
      readonly canonicalBackupPath: string;
      readonly backupPresent: boolean;
    }
  | {
      readonly kind: "unknown";
      readonly pendingRows: null;
      readonly backupEntries: null;
      readonly canonicalStateDbPath: string;
      readonly stateDbPresent: boolean;
      readonly canonicalBackupPath: string;
      readonly backupPresent: boolean;
      readonly reason: "backup-path" | "database-absent" | "manifest-read" | "manifest-schema" | "manifest-foreign" | "database-query" | "snapshot-race";
    };

let afterNoopPendingCountForTests: (() => void) | undefined;

/** Test seam: runs after the pending count and before stability validation. */
export function setAfterNoopPendingCountForTests(hook: (() => void) | undefined): void {
  afterNoopPendingCountForTests = hook;
}

function historyFileIdentity(path: string): string | null {
  try {
    const stat = statSync(path, { bigint: true });
    return [stat.dev, stat.ino, Number(stat.size), statTimeMs(stat.mtimeNs), statTimeMs(stat.ctimeNs)].join(":");
  } catch {
    return null;
  }
}

function readHistoryDataVersion(db: Database): number | null {
  const row = db.query<{ data_version: number }, []>("PRAGMA data_version").get();
  const value = row?.data_version;
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

export function isRecoverableHistoryError(error: unknown): boolean {
  return classifyRecoverableHistoryError(error) !== null;
}

const HISTORY_RETRY_DELAY_MS = 500;
const HISTORY_RETRY_ATTEMPTS = 2;

/**
 * Run a history mutation with one retry across recoverable lock/busy errors (the app's own
 * connection holds `state_5.sqlite` in WAL with a 5 s busy_timeout; a transient writer
 * usually clears within that window). Returns null when both attempts hit a recoverable
 * error — callers surface that as `failed: true` instead of a silent no-op. Hard errors
 * (corruption, programming bugs) still throw.
 */
function withHistoryRetryResult<T>(fn: () => T, io: { sleepFn?: (ms: number) => void; attempts?: number; delayMs?: number } = {}):
  | { ok: true; value: T }
  | { ok: false; reason: CodexHistoryFailureReason } {
  const sleepFn = io.sleepFn ?? Bun.sleepSync;
  const attempts = Math.max(1, io.attempts ?? HISTORY_RETRY_ATTEMPTS);
  const delayMs = io.delayMs ?? HISTORY_RETRY_DELAY_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      return { ok: true, value: fn() };
    } catch (error) {
      const reason = classifyRecoverableHistoryError(error);
      if (!reason) throw error;
      if (attempt >= attempts - 1) return { ok: false, reason };
      try { sleepFn(delayMs); } catch { /* sleep is best-effort */ }
    }
  }
}

export function withHistoryRetry<T>(fn: () => T, io: { sleepFn?: (ms: number) => void; attempts?: number; delayMs?: number } = {}): T | null {
  const result = withHistoryRetryResult(fn, io);
  return result.ok ? result.value : null;
}

/**
 * True when a READONLY probe proves the native-direction restore would be a no-op:
 * the history database is readable and the backup manifest has no restore entries. Bare
 * opencodex-tagged rows are not actionable: without a manifest their original provider is
 * unknown, so only the explicit legacy recovery command may relabel them. Used to skip the
 * write-open entirely in the Design B steady state — on Windows the Codex app holds
 * `state_5.sqlite` (WAL, busy_timeout 5s), so an unnecessary write open can stall for
 * seconds and surface a false lock warning, while WAL always admits readers. A failed
 * probe (locked even for readers / schema drift) returns false so callers fall through
 * to the write attempt and keep today's behavior for genuinely unknown state.
 */
function openaiRestoreIsNoop(stateDbPath: string, backupPath: string): boolean {
  const pending = countPendingOpencodexHistory(stateDbPath, backupPath, {
    validateRestoreTargets: false,
  });
  return !pending.failed && pending.pendingRows === 0 && pending.backupEntries === 0;
}

export function syncCodexHistoryProvider(
  provider: CodexHistoryProvider,
  stateDbPath = resolveCodexStateDbPath(),
  backupPath = resolveExistingHistoryBackupPath(stateDbPath),
  opts: { skipWhenProvablyNoop?: boolean; withWriteGuard?: <T>(write: () => T) => T } = {},
): CodexHistorySyncResult {
  // Opt-in steady-state gate (Design B loopback callers only): default semantics of
  // this exported API are unchanged — legacy stop/restore paths never pass the flag.
  if (opts.skipWhenProvablyNoop && provider === "openai" && existsSync(stateDbPath)
    && openaiRestoreIsNoop(stateDbPath, backupPath)) {
    return { rows: 0, files: 0 };
  }
  try {
    const write = () => syncCodexHistoryProviderUnsafe(provider, stateDbPath, backupPath);
    const retried = withHistoryRetryResult(() => opts.withWriteGuard ? opts.withWriteGuard(write) : write());
    return retried.ok ? retried.value : { rows: 0, files: 0, failed: true, failureReason: retried.reason };
  } catch (error) {
    if (error instanceof CodexHistoryIntegrityError) {
      return integrityFailureResult(error);
    }
    throw error;
  }
}

function syncCodexHistoryProviderUnsafe(provider: CodexHistoryProvider, stateDbPath: string, backupPath: string): CodexHistorySyncResult {
  if (!existsSync(stateDbPath)) {
    const backup = readBackup(backupPath, stateDbPath);
    if (provider === "openai" && Object.keys(backup.manifest.entries).length > 0) {
      throw new CodexHistoryIntegrityError("history_state_database_missing");
    }
    return { rows: 0, files: 0 };
  }
  if (provider === "openai") return restoreCodexHistoryProvider(stateDbPath, backupPath, openStateDb, historyFileIdentity);

  const db = openStateDb(stateDbPath);
  try {
    return applyHistoryProvider(db, stateDbPath, backupPath);
  } finally {
    db.close();
  }
}

export function restoreLegacyOpenaiHistory(stateDbPath = resolveCodexStateDbPath()): CodexHistorySyncResult {
  if (!existsSync(stateDbPath)) return { rows: 0, files: 0 };
  try {
  const retried = withHistoryRetryResult(() => {
    const db = openStateDb(stateDbPath);
    try {
      return relabelAllRoutedHistoryToOpenai(db);
    } finally {
      db.close();
    }
  });
  return retried.ok ? retried.value : { rows: 0, files: 0, failed: true, failureReason: retried.reason };
  } catch (error) {
    if (error instanceof CodexHistoryIntegrityError) return integrityFailureResult(error);
    throw error;
  }
}

/**
 * One-time Design-B migration: restore only manifest-backed originals. Untracked
 * opencodex-tagged threads have unknown provider provenance and remain routed unless the
 * user explicitly invokes legacy OpenAI recovery. Thin wrapper over the restore path with a
 * configurable retry budget — the daemon migration guardian uses `{ attempts: 1 }`
 * per tick so a locked DB never stalls the event loop beyond one sqlite busy wait.
 */
export function migrateHistoryToOpenai(
  stateDbPath = resolveCodexStateDbPath(),
  backupPath = resolveExistingHistoryBackupPath(stateDbPath),
  opts: { attempts?: number; delayMs?: number; sleepFn?: (ms: number) => void } = {},
): CodexHistorySyncResult {
  // Steady-state gate: this migration is Design-B-specific (inject + guardian callers),
  // and after the one-time migration every start would otherwise write-open the DB for
  // nothing. A missing DB with a leftover backup manifest does NOT satisfy the gate
  // (backupEntries > 0), so the guardian's fresh-reinstall re-count protection holds.
  if (openaiRestoreIsNoop(stateDbPath, backupPath)) return { rows: 0, files: 0 };
  try {
    const retried = withHistoryRetryResult(() => syncCodexHistoryProviderUnsafe("openai", stateDbPath, backupPath), opts);
    return retried.ok ? retried.value : { rows: 0, files: 0, failed: true, failureReason: retried.reason };
  } catch (error) {
    if (error instanceof CodexHistoryIntegrityError) {
      return integrityFailureResult(error);
    }
    throw error;
  }
}

/**
 * Captures no-op evidence while the caller holds the history serialization
 * lock H. This function does not acquire H itself. Unknown or foreign backup
 * state is never collapsed into an empty manifest.
 */
export function snapshotCodexHistoryNoop(
  stateDbPath: string,
  backupPath: string,
): CodexHistoryNoopSnapshot {
  const canonicalStateDbPath = resolve(stateDbPath);
  const canonicalBackupPath = resolve(backupPath);
  const stateDbPresent = existsSync(stateDbPath);
  const backupPresent = existsSync(backupPath);
  const base = { canonicalStateDbPath, stateDbPresent, canonicalBackupPath, backupPresent };
  if (!sameCodexHistoryPath(backupPath, resolveExistingHistoryBackupPath(stateDbPath))) {
    return { kind: "unknown", pendingRows: null, backupEntries: null, ...base, reason: "backup-path" };
  }
  const backup = inspectBackupForNoop(backupPath, stateDbPath);
  if (backup.kind === "unknown") {
    return { kind: "unknown", pendingRows: null, backupEntries: null, ...base, reason: backup.reason };
  }
  if (!stateDbPresent) {
    return backup.entries > 0
      ? { kind: "work-pending", pendingRows: 0, backupEntries: backup.entries, ...base }
      : { kind: "unknown", pendingRows: null, backupEntries: null, ...base, reason: "database-absent" };
  }
  const stateDbIdentity = historyFileIdentity(stateDbPath);
  if (stateDbIdentity === null) {
    return { kind: "unknown", pendingRows: null, backupEntries: null, ...base, reason: "snapshot-race" };
  }
  let monitor: Database | undefined;
  try {
    monitor = new Database(stateDbPath, { readonly: true });
    monitor.exec("PRAGMA busy_timeout = 100");
    const dataVersionBefore = readHistoryDataVersion(monitor);
    if (dataVersionBefore === null) {
      return { kind: "unknown", pendingRows: null, backupEntries: null, ...base, reason: "database-query" };
    }
    const pending = countPendingOpencodexHistory(stateDbPath, backupPath, {
      validateRestoreTargets: false,
    });
    if (pending.failed) {
      return { kind: "unknown", pendingRows: null, backupEntries: null, ...base, reason: "database-query" };
    }
    afterNoopPendingCountForTests?.();
    const backupAfter = inspectBackupForNoop(backupPath, stateDbPath);
    if (backupAfter.kind === "unknown") {
      return { kind: "unknown", pendingRows: null, backupEntries: null, ...base, reason: backupAfter.reason };
    }
    const dataVersionAfter = readHistoryDataVersion(monitor);
    if (dataVersionAfter === null) {
      return { kind: "unknown", pendingRows: null, backupEntries: null, ...base, reason: "database-query" };
    }
    if (dataVersionAfter !== dataVersionBefore
      || pending.backupEntries !== backup.entries
      || backupAfter.entries !== backup.entries
      || backupAfter.present !== backup.present
      || backupAfter.fingerprint !== backup.fingerprint
      || historyFileIdentity(stateDbPath) !== stateDbIdentity
      || existsSync(stateDbPath) !== stateDbPresent
      || existsSync(backupPath) !== backupPresent) {
      return { kind: "unknown", pendingRows: null, backupEntries: null, ...base, reason: "snapshot-race" };
    }
    return pending.pendingRows === 0 && backup.entries === 0
      ? { kind: "verified-noop", pendingRows: 0, backupEntries: 0, ...base, stateDbPresent: true }
      : { kind: "work-pending", pendingRows: pending.pendingRows, backupEntries: backup.entries, ...base };
  } catch {
    return { kind: "unknown", pendingRows: null, backupEntries: null, ...base, reason: "database-query" };
  } finally {
    try {
      monitor?.close();
    } catch {
      // Read-only monitor cleanup cannot make an uncertain snapshot authoritative.
    }
  }
}

export interface PendingHistoryCount {
  /** Compatibility field; bare routed rows are never automatic restore work. */
  pendingRows: number;
  /** Entries still recorded in the backup manifest (restore targets). */
  backupEntries: number;
  failed?: true;
  /** Distinguishes retryable contention/access from a manifest or target that needs review. */
  failureReason?: CodexHistoryFailureReason;
}

// Read-only migration progress probe for the guardian and `ocx doctor`. Opens sqlite readonly with a
// SHORT busy timeout so a locked DB cannot stall a daemon tick.
export function countPendingOpencodexHistory(
  stateDbPath = resolveCodexStateDbPath(),
  backupPath = resolveExistingHistoryBackupPath(stateDbPath),
  opts: { validateRestoreTargets?: boolean } = {},
): PendingHistoryCount {
  const backup = readBackupStrict(backupPath, stateDbPath);
  if (backup.kind === "unknown") {
    return {
      pendingRows: 0,
      backupEntries: 0,
      failed: true,
      failureReason: backup.failureReason ?? "integrity",
    };
  }
  const entries = Object.values(backup.manifest.entries);
  const backupEntries = entries.length;

  if (!existsSync(stateDbPath)) {
    return backupEntries > 0
      ? { pendingRows: 0, backupEntries, failed: true, failureReason: "integrity" }
      : { pendingRows: 0, backupEntries };
  }
  try {
    const db = openCodexStateForPreflight(stateDbPath);
    try {
      db.exec("PRAGMA busy_timeout = 100");
      // Prove the expected history schema is readable without counting unowned routed rows.
      db.query("SELECT 1 FROM threads LIMIT 1").get();
      if (entries.length > 0) {
        const current = db.query<HistoryRowSnapshot, [string]>(`
          SELECT id, rollout_path, model_provider, source, has_user_event, first_user_message
          FROM threads WHERE id = ?
        `);
        if (opts.validateRestoreTargets === false) {
          preflightRestoreRows(id => current.get(id), entries);
        } else {
          preflightRestoreTargets(id => current.get(id), entries, historyFileIdentity);
        }
      }
      return { pendingRows: 0, backupEntries };
    } finally {
      db.close();
    }
  } catch (error) {
    const reason = classifyRecoverableHistoryError(error);
    if (reason) return { pendingRows: 0, backupEntries, failed: true, failureReason: reason };
    // Schema drift (e.g. a future codex renames the table) is a "cannot know" too, not a crash.
    return { pendingRows: 0, backupEntries, failed: true, failureReason: "integrity" };
  }
}
