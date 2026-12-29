/**
 * A native restore that has begun and is not finished.
 *
 * A restore replaces config.toml, the profile, the journal and the catalog. When its process dies, a later one cannot
 * always tell what is still ours and what somebody changed since. So nothing resumes it by itself: the client stays
 * recovering, with the reason, until a person restores, disconnects, connects again or sets the evidence aside.
 *
 * The record says which journal the restore started from, because the journal is gone once config and profile are done.
 *
 * Contract: structure/clients/integration-recovery.md.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile, resolveWriteTarget } from "../config/atomic-write";
import { removeAtomicLeftovers } from "../lib/atomic-leftovers";
import { ownRecordedOwner, recordedOwnerGone, type RecordedOwner } from "../integrations/writer-lock-machine";
import { explainedRecovery, type NativeRecovery } from "../integrations/native-recovery";
import { withConfigWriteLock, type LockHandle } from "./config-write-lock";
import { JOURNAL_PATH, journalText } from "./journal-file";
import { CODEX_CONFIG_PATH, CODEX_HOME, CODEX_PROFILE_PATH } from "./paths";

export const RESTORE_RECORD_PATH = join(CODEX_HOME, "opencodex-restore.json");

/** How a restore ended while the config lock was not to be had. A note needs no lock, because each restore has its own. */
const NOTE_PREFIXES = { failed: "opencodex-restore-failed-", done: "opencodex-restore-done-" } as const;
const notePath = (end: keyof typeof NOTE_PREFIXES, opId: string): string => join(CODEX_HOME, `${NOTE_PREFIXES[end]}${opId}.json`);

interface CodexRestoreRecord {
  version: 1;
  opId: string;
  holder: RecordedOwner;
  at: string;
  /** The journal it started from, without the fields that only name an owner. Null: there was none. */
  began: string | null;
  profileBefore: string | null;
  /** Flushed before config.toml is first replaced. From then on only a person can say what the file should hold. */
  configTouched: boolean;
  /** config.toml, profile and journal are done. Only the catalog and later steps can be left, and nothing is unclear. */
  configDone: boolean;
  /** The process is alive and gave up with steps left. */
  failed?: boolean;
  catalogPath: string | null;
  providerTable: string | null;
}

/** What a restore finds of an earlier one that did not finish. */
export interface UnfinishedCodexRestore {
  /** The generated profile is already gone, or the file is not the one the earlier restore found. */
  keepProfile: boolean;
  providerTable: string | null;
}

/** One restore of this process. Several can overlap, because an async one waits without the config lock. */
export interface CodexRestoreOperation {
  record?: CodexRestoreRecord;
  earlier?: string | null;
}

/** The restore that is inside the write section of a lock. */
const writing = new WeakMap<LockHandle, CodexRestoreOperation>();

const digest = (text: string): string => createHash("sha256").update(text).digest("hex");

function textOf(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Ownership moves without the evidence changing: a release, a client adoption and an update handover rewrite only that. */
function journalEvidence(text = journalText()): string | null {
  if (text === null) return null;
  try {
    const { pid: _pid, owner: _owner, opencodexHome: _home, ...evidence } = JSON.parse(text) as Record<string, unknown>;
    return digest(JSON.stringify(evidence));
  } catch { // no-excuse-ok: catch -- unreadable bytes are evidence of their own.
    return digest(text);
  }
}

function readRecord(): CodexRestoreRecord | null {
  const text = textOf(RESTORE_RECORD_PATH);
  if (text === null) return null;
  let value: Partial<CodexRestoreRecord> | null = null;
  try { value = JSON.parse(text) as Partial<CodexRestoreRecord> | null; } catch { /* damaged, below */ }
  const textOrNull = (field: unknown): boolean => field === null || typeof field === "string";
  if (value?.version !== 1 || typeof value.opId !== "string" || typeof value.holder?.pid !== "number" || typeof value.at !== "string"
    || !textOrNull(value.began) || !textOrNull(value.profileBefore) || typeof value.configTouched !== "boolean" || typeof value.configDone !== "boolean") {
    throw new Error(`${RESTORE_RECORD_PATH} cannot be judged by this version of OpenCodex. Run ocx restore --set-aside-interrupted.`);
  }
  return existsSync(notePath("done", value.opId)) ? null : value as CodexRestoreRecord;
}

/** Its process is alive and is through with it, and could not say so in the record. */
const gaveUp = new Set<string>();

function noteEnd(end: keyof typeof NOTE_PREFIXES, opId: string): void {
  if (end === "failed") gaveUp.add(opId);
  // Also when a later restore has the record now: it puts this one's back when it fails. The notes go with the record.
  if (existsSync(RESTORE_RECORD_PATH)) atomicWriteFile(notePath(end, opId), JSON.stringify({ version: 1, opId }));
}

function abandoned(record: CodexRestoreRecord): boolean {
  return record.failed === true || gaveUp.has(record.opId) || recordedOwnerGone(record.holder) || existsSync(notePath("failed", record.opId));
}

/** Another journal than the one it started from: something connected since, and that journal is complete. */
function superseded(record: CodexRestoreRecord): boolean {
  const now = journalEvidence();
  return now !== null && now !== record.began;
}

const save = (record: CodexRestoreRecord): void => atomicWriteFile(RESTORE_RECORD_PATH, JSON.stringify(record), undefined, { syncBeforeRename: true });

/** The caller holds the config lock and has replaced nothing yet. */
export function beginCodexRestore(held: LockHandle, operation: CodexRestoreOperation, found: { catalogPath: string | null; providerTable: string | null }): UnfinishedCodexRestore | null {
  const earlier = readRecord();
  const open = earlier && !superseded(earlier) ? earlier : null;
  const profile = textOf(CODEX_PROFILE_PATH);
  const profileNow = profile === null ? null : digest(profile);
  const record: CodexRestoreRecord = {
    version: 1, opId: randomUUID(), holder: ownRecordedOwner(), at: new Date().toISOString(),
    began: open ? open.began : journalEvidence(),
    profileBefore: open ? open.profileBefore : profileNow,
    configTouched: open?.configTouched ?? false,
    configDone: false,
    catalogPath: found.catalogPath ?? open?.catalogPath ?? null,
    providerTable: found.providerTable ?? open?.providerTable ?? null,
  };
  if (earlier) for (const path of [CODEX_CONFIG_PATH, CODEX_PROFILE_PATH, JOURNAL_PATH]) removeAtomicLeftovers(resolveWriteTarget(path), earlier.holder.pid);
  save(record);
  operation.record = record;
  operation.earlier = open ? JSON.stringify(open) : null;
  writing.set(held, operation);
  if (!open) return null;
  // The journal goes only after the profile is done, so without it the profile is the person's again.
  const retired = open.began !== null && journalEvidence() === null;
  return { keepProfile: retired || (open.began === null && profileNow !== open.profileBefore), providerTable: open.providerTable };
}

/** The interrupted restore that a write from its journal carries on, when no restore of this process is in the lock. */
function carriedOn(held: LockHandle): CodexRestoreRecord | null {
  if (writing.has(held)) return null;
  const record = readRecord();
  return record && !superseded(record) && abandoned(record) ? record : null;
}

/**
 * Before config.toml is replaced. The returned function takes it back when the replacement was refused. "fromJournal": a start
 * or a connection carries an interrupted restore on, and can die there as well.
 */
export function noteCodexRestorePublication(held: LockHandle, fromJournal: boolean): (() => void) | undefined {
  const record = writing.get(held)?.record ?? (fromJournal ? carriedOn(held) : null);
  if (!record || record.configTouched) return;
  record.configTouched = true;
  save(record);
  return () => {
    record.configTouched = false;
    save(record);
  };
}

/** The files of an interrupted restore are done, and somebody else than a restore did them. Its catalog and history are left. */
export function noteCarriedOnRestoreDone(held: LockHandle): void {
  const record = carriedOn(held);
  if (record && !record.configDone) save({ ...record, configTouched: true, configDone: true });
}

/** Its files were put back where they were before the carrying on, so the restore is as unwritten as it was. */
export function noteCarriedOnRestoreUndone(held: LockHandle): void {
  const record = carriedOn(held);
  if (record?.configTouched && !record.configDone) save({ ...record, configTouched: false });
}

/** Names the restore whose record is there, whatever became of it. */
export function recordedCodexRestore(): string | null {
  try { return readRecord()?.opId ?? null; } catch { return null; } // no-excuse-ok: catch -- a record nobody can judge names nothing.
}

/**
 * A restore that is not over took this journal out of config.toml and the profile. Not the one that was there before the
 * connection, "earlier": the connection can have taken up the journal which that one kept, and then both name the same.
 */
export function restoreTookOut(journal: string, earlier: string | null | undefined): boolean {
  try {
    const record = readRecord();
    return record?.configDone === true && record.opId !== earlier && record.began === journalEvidence(journal);
  } catch { return false; } // no-excuse-ok: catch -- a record nobody can judge proves nothing.
}

/** The write section is over and its files are committed. The caller still holds the lock. */
export function noteCodexConfigRestored(operation: CodexRestoreOperation): void {
  if (!operation.record || readRecord()?.opId !== operation.record.opId) return;
  operation.record.configDone = true;
  save(operation.record);
}

/** The record of the restore before this one comes back, unless that one ended meanwhile and left its note. */
function putBack(earlier: string | null | undefined): void {
  if (earlier && !existsSync(notePath("done", (JSON.parse(earlier) as CodexRestoreRecord).opId))) atomicWriteFile(RESTORE_RECORD_PATH, earlier, undefined, { syncBeforeRename: true });
  else dropCodexRestore();
}

/**
 * Every file this restore replaced was put back, so an earlier unfinished one is unfinished again. The caller still holds the
 * config lock, and can try again under it: a record left here would look like a restore that died half way.
 */
export function undoCodexRestore(operation: CodexRestoreOperation): void {
  const { record, earlier } = operation;
  if (!record) return;
  record.configTouched = false; // for endCodexRestore, when the record cannot be written now
  if (readRecord()?.opId === record.opId) putBack(earlier);
  delete operation.record;
}

/** This process is through with the restore. When something it wrote is still there, its record stays. */
export function endCodexRestore(operation: CodexRestoreOperation, success: boolean): void {
  const { record, earlier } = operation;
  if (!record) return;
  const left = !success && (record.configDone || record.configTouched);
  delete operation.record;
  const note = () => noteEnd(left || (!success && earlier) ? "failed" : "done", record.opId);
  closeUnderConfigLock(() => {
    // A connection or another restore has taken the record over.
    if (readRecord()?.opId !== record.opId) return note();
    if (left) save({ ...record, failed: true });
    else putBack(success ? null : earlier);
  }, note);
}

/** Close a record that is over. `note` says so beside it when the lock is not to be had right now: a server does not wait for it. */
export function closeUnderConfigLock(close: (held: LockHandle) => void, note: () => void): void {
  try {
    if (withConfigWriteLock(CODEX_CONFIG_PATH, close).ok) return;
  } catch { /* the note says the same */ }
  try { note(); } catch (error) {
    // Without the note it is reported once this process is gone. That costs a question and no file.
    console.warn(`[codex] a recovery record could not be closed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Names the interrupted restore that is there now, for an operation that has to know later which one it settled. */
export function interruptedCodexRestoreId(): string | null {
  const found = interruptedCodexRestore();
  return found && !found.unreadable ? readRecord()?.opId ?? null : null;
}

/** For an operation that settles the matter without a restore of its own, because another provider owns config.toml. */
export function closeInterruptedCodexRestore(settled: string | null): void {
  const there = (): boolean => { try { return readRecord()?.opId === settled; } catch { return false; } };
  if (settled === null || !there()) return;
  closeUnderConfigLock(() => { if (there()) dropCodexRestore(); }, () => noteEnd("done", settled));
}

/** Something connected since. Its journal is about to go, and without it the old record would look open again. */
export function dropSupersededCodexRestore(): void {
  try {
    const record = readRecord();
    if (record && superseded(record)) dropCodexRestore();
  } catch { /* unreadable: it stays and is reported */ }
}

/** Codex is connected again, or a person set the evidence aside. The caller holds the config lock. */
export function dropCodexRestore(): void {
  // The record first: without its note a finished one would be reported again.
  rmSync(RESTORE_RECORD_PATH, { force: true });
  for (const name of readdirSync(CODEX_HOME)) if (Object.values(NOTE_PREFIXES).some(prefix => name.startsWith(prefix))) rmSync(join(CODEX_HOME, name), { force: true });
}

/**
 * An unfinished restore, or null. Read-only. `unclear`: config.toml may have been written, so only a person decides what
 * happens to it. Nothing that runs by itself may write Codex files then. `unreadable`: nobody can judge it, for example because
 * a newer version wrote it. Then nothing writes them at all until it is set aside.
 */
export function interruptedCodexRestore(): { reason: string; recovery: NativeRecovery; unclear: boolean; unreadable: boolean; configDone: boolean; catalogPath: string | null } | null {
  let record: CodexRestoreRecord | null;
  try {
    record = readRecord();
    if (record === null || superseded(record) || !abandoned(record)) return null;
  } catch { // no-excuse-ok: catch -- a record nobody can judge is unfinished work.
    return { ...explainedRecovery({ code: "codex-restore-unreadable", path: RESTORE_RECORD_PATH }), unclear: true, unreadable: true, configDone: false, catalogPath: null };
  }
  const { at, configDone, configTouched, catalogPath } = record;
  const code = configDone ? "codex-restore-leftovers" : configTouched ? "codex-restore-unclear" : "codex-restore-unwritten";
  return { ...explainedRecovery({ code, at }), unclear: configTouched && !configDone, unreadable: false, configDone, catalogPath };
}
