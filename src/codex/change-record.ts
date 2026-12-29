/**
 * What an injection is about to do to config.toml and its journal, written down before it does it.
 *
 * The journal says what the user had and what we wrote. It can only say the second once config.toml is replaced, so a
 * process that dies in between used to leave a journal that every later restore had to refuse. The record holds the
 * finished journal text and enough about config.toml to tell whether our write reached it.
 *
 * Settling runs at the start of every write section, under the config lock, so nobody is inside a change it finds. It
 * writes the journal and nothing else. When the files do not prove what happened, everything stays, record included.
 *
 * Contract: structure/clients/integration-recovery.md.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile, resolveWriteTarget } from "../config/atomic-write";
import { writerLockInUse } from "../integrations/writer-lock";
import { removeAtomicLeftovers } from "../lib/atomic-leftovers";
import { explainedRecovery, type NativeRecovery } from "../integrations/native-recovery";
import { ownRecordedOwner, recordedOwnerGone, type RecordedOwner } from "../integrations/writer-lock-machine";
import { configWriteLockPath, publishConfigWriteTarget, type LockHandle } from "./config-write-lock";
import { JOURNAL_PATH, journalIsBlank, journalText, removeJournal } from "./journal-file";
import { assertCodexHomeOwner } from "./codex-home-owner";
import { CODEX_CONFIG_PATH, CODEX_HOME, CODEX_PROFILE_PATH } from "./paths";
import { dropCodexRestore, interruptedCodexRestore, RESTORE_RECORD_PATH, recordedCodexRestore, restoreTookOut } from "./restore-record";

const CHANGE_PATH = join(CODEX_HOME, "opencodex-change.json");

interface CodexChange {
  version: 1;
  kind: "connect";
  holder: RecordedOwner;
  at: string;
  /** The restore whose record was there when this began. It took out what was connected before. */
  restoreBefore?: string | null;
  config: {
    before: string;
    /** Null until the text is decided. Nothing of config.toml is replaced before that. */
    next: string | null;
    /** The finished private file before its rename. A rename keeps it, a later write by anyone does not. */
    identity: string | null;
    landed: boolean;
  };
  /** Digests. A failed injection can put config.toml back and leave the generated profile. */
  profile: { before: string | null; next: string | null };
  journal: { before: string | null; snapshot: string | null; final: string | null };
  /** This process could not put every file back. The record then counts although the process is alive. */
  incomplete?: boolean;
  /** The journal is decided and has routing to take out. The record counts for as long as that journal is there, whoever owns it. */
  settled?: boolean;
}

/** `ambiguous`: the files do not say. `unreadable`: the record cannot be judged. Both leave everything as it is. */
export type CodexChangeState = "none" | "settled" | "ambiguous" | "unreadable";

/**
 * A person set interrupted evidence aside. It outlives the journal it names, so the journal cannot be replayed even when
 * the command dies half way. Written only after the backup is complete.
 */
interface SetAside {
  version: 1;
  kind: "set-aside";
  holder: CodexChange["holder"];
  at: string;
  journal: string | null;
  backup: string;
}

/** The change this process has open, by the lock that covers it. */
const open = new WeakMap<LockHandle, CodexChange>();
/** The settled record it took the place of. It comes back when the change is taken back. */
const replaced = new WeakMap<LockHandle, CodexChange>();

const digest = (text: string): string => createHash("sha256").update(text).digest("hex");

function textOf(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function identityOf(path: string): string | null {
  const stats = statSync(path, { bigint: true, throwIfNoEntry: false });
  return stats ? `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}` : null;
}

function readChange(): CodexChange | SetAside | null {
  const text = textOf(CHANGE_PATH);
  if (text === null) return null;
  const value = JSON.parse(text) as Partial<CodexChange> | Partial<SetAside> | null;
  if (value?.version === 1 && value.kind === "set-aside" && (value.journal === null || typeof value.journal === "string")) return value as SetAside;
  const textOrNull = (...fields: unknown[]): boolean => fields.every(field => field === null || typeof field === "string");
  if (value?.version !== 1 || value.kind !== "connect" || typeof value.holder?.pid !== "number" || typeof value.at !== "string"
    || (value.restoreBefore !== undefined && !textOrNull(value.restoreBefore))
    || typeof value.config?.before !== "string" || !textOrNull(value.config.next, value.config.identity) || typeof value.config.landed !== "boolean"
    || !value.profile || !textOrNull(value.profile.before, value.profile.next)
    || !value.journal || !textOrNull(value.journal.before, value.journal.snapshot, value.journal.final)) {
    throw new Error(`${CHANGE_PATH} cannot be judged by this version of OpenCodex`);
  }
  return value as CodexChange;
}

const save = (change: CodexChange | SetAside): void => atomicWriteFile(CHANGE_PATH, JSON.stringify(change), undefined, { syncBeforeRename: true });

function profileDigest(): string | null {
  const text = textOf(CODEX_PROFILE_PATH);
  return text === null ? null : digest(text);
}

/**
 * Whether the journal a settled record decided on is still there. A handover rewrites only who owns it. A restore that keeps
 * the journal takes its Codex home out, and with it the claim that anything of it is still in the files. One that could not
 * get the lock to drop the record leaves a note instead. A blank journal was not removed by anybody, and the record has its text, unless a restore took it out.
 */
function routingLeft(change: CodexChange): boolean {
  const { journal } = change;
  const decided = (text: string | null): string | null => {
    if (text === null) return null;
    try {
      const { pid: _pid, owner: _owner, ...rest } = JSON.parse(text) as Record<string, unknown>;
      return JSON.stringify(rest);
    } catch { return text; }
  };
  return (decided(journalText()) === decided(journal.final) || (journal.final !== null && journalIsBlank() && !restoreTookOut(journal.final, change.restoreBefore))) && !existsSync(donePath(JSON.stringify(change)));
}

const DONE_PREFIX = "opencodex-change-done-";
const donePath = (record: string): string => join(CODEX_HOME, `${DONE_PREFIX}${digest(record)}.json`);

function removeChange(): void {
  rmSync(CHANGE_PATH, { force: true });
  for (const name of readdirSync(CODEX_HOME)) if (name.startsWith(DONE_PREFIX)) rmSync(join(CODEX_HOME, name), { force: true });
}

/** A restore took this settled connection out and could not get the lock to drop its record. */
export function noteCodexChangeDone(finished: string): void {
  if (textOf(CHANGE_PATH) === finished) atomicWriteFile(donePath(finished), JSON.stringify({ version: 1 }));
}

/** Before the first file of the injection is replaced. */
export function beginCodexChange(held: LockHandle, configText: string): void {
  // The coordinator was busy at its commit and this is the next attempt. The one before put every file back.
  if (open.has(held)) endCodexChange(held, false);
  const earlier = readChange();
  if (earlier && !(earlier.kind === "connect" && earlier.settled)) throw new Error(UNSETTLED_CODEX_CHANGE);
  const change: CodexChange = {
    version: 1, kind: "connect", holder: ownRecordedOwner(), at: new Date().toISOString(), restoreBefore: recordedCodexRestore(),
    config: { before: digest(configText), next: null, identity: null, landed: false },
    profile: { before: profileDigest(), next: null },
    journal: { before: journalText(), snapshot: null, final: null },
  };
  save(change);
  open.set(held, change);
  if (earlier) replaced.set(held, earlier as CodexChange);
}

/** After the native snapshot is journaled and before config.toml is replaced. */
export function announceCodexConfig(held: LockHandle, configText: string, profileText: string, finalJournal: string | null): void {
  const change = open.get(held);
  if (!change) return;
  change.config.next = digest(configText);
  change.profile.next = digest(profileText);
  change.journal.snapshot = journalText();
  change.journal.final = finalJournal;
  save(change);
}

/** Hooks for the one publication that `announceCodexConfig` named. */
export function codexConfigProgress(held: LockHandle, configText: string): { written(tempPath: string): void; landed(): void } | null {
  const change = open.get(held);
  if (!change) return null;
  if (change.config.next !== digest(configText)) {
    // Our own write is being taken back, so it no longer says that the file is ours.
    return !change.config.landed ? null : {
      written: () => {}, landed: () => { change.config.landed = false; change.config.identity = null; save(change); },
    };
  }
  return {
    written: tempPath => { change.config.identity = identityOf(tempPath); save(change); },
    landed: () => { change.config.landed = true; save(change); },
  };
}

/** The finished journal. A profile that was not replaced yet is still the one of the connection before, and still ours. */
function finishedJournal({ profile, journal }: CodexChange): string | null {
  if (journal.final === null || journal.before === null || profile.next === null
    || profile.next === profile.before || profileDigest() !== profile.before) return journal.final;
  const { injectedProfileHash } = JSON.parse(journal.before) as { injectedProfileHash?: string | null };
  return injectedProfileHash === profile.before
    ? JSON.stringify({ ...JSON.parse(journal.final) as object, injectedProfileHash }) : journal.final;
}

const profileIsOurs = ({ profile }: CodexChange): boolean => profile.next !== null && profile.next !== profile.before && profileDigest() === profile.next;

/** The journal text that matches the files, or undefined when they do not say. */
function wantedJournal(change: CodexChange): string | null | undefined {
  const { config, journal } = change;
  if (config.next === null) return journal.before;
  const text = textOf(CODEX_CONFIG_PATH);
  // Without the file nothing of it is ours, whatever was written. A failed first connection removes the one it made.
  if (text === null) return profileIsOurs(change) ? journal.final : journal.before;
  const current = digest(text);
  if (config.landed || (config.identity !== null && config.identity === identityOf(CODEX_CONFIG_PATH) && current === config.next)) {
    return finishedJournal(change);
  }
  // Without an identity the new file was not even written, whatever the person did to the old one since.
  if (current !== config.before && config.identity !== null) return undefined;
  // config.toml was put back and the generated profile was not. The finished journal is the only proof that it is ours.
  return profileIsOurs(change) ? journal.final : journal.before;
}

/** Make the journal file say what was decided. A blank one goes when there is nothing to put back. */
function writeJournalText(held: LockHandle, wanted: string | null): void {
  if (wanted === journalText() && !(wanted === null && journalIsBlank())) return;
  publishConfigWriteTarget(CODEX_CONFIG_PATH, held, JOURNAL_PATH, (path, hooks) => {
    if (wanted === null) removeJournal(hooks);
    else atomicWriteFile(path, wanted, undefined, { ...hooks, syncBeforeRename: true });
  });
  if (journalText() !== wanted) throw new Error("the Codex journal could not be settled");
}

/** Whether the journal on disk is one this change left. Anything else is a later writer's and none of our business. */
function journalIsOurs(change: CodexChange, current: string | null): boolean {
  const { holder, config, journal } = change;
  if (journalIsBlank()) return true;
  if (current === null) {
    // Once there was a journal, only a restore removes it, or our own rollback. After the rollback something of ours can be left.
    if (journal.before !== null) return false;
    const text = journal.snapshot === null ? null : textOf(CODEX_CONFIG_PATH);
    return journal.snapshot === null || (text !== null && digest(text) === config.next) || profileIsOurs(change);
  }
  if (current === journal.before || current === journal.snapshot || current === journal.final) return true;
  if (config.next !== null) return false;
  try { return (JSON.parse(current) as { pid?: unknown }).pid === holder.pid; } catch { return false; }
}

/** A failed injection did not put every file back. Its record stays for whoever writes next. */
export function keepCodexChange(held: LockHandle | undefined): void {
  const change = held && open.get(held);
  if (!change) return;
  change.incomplete = true;
  // Without a record there is another Codex home now, and this one says nothing about it.
  try { if (codexChangeRecorded()) save(change); } catch { /* the record on disk still describes the files */ }
}

/**
 * This process is through. It wrote or put back every file itself, so there is nothing to work out. One that connected
 * nothing leaves an earlier interrupted connection as it found it.
 */
export function endCodexChange(held: LockHandle, committed: boolean): void {
  const change = open.get(held), earlier = replaced.get(held);
  open.delete(held);
  replaced.delete(held);
  if (!change || change.incomplete) return;
  // A record that cannot be removed now is settled by the next writer.
  try {
    if (earlier && !committed && routingLeft(earlier)) save(earlier);
    else removeChange();
  } catch { /* see above */ }
}

export const UNSETTLED_CODEX_CHANGE = "An interrupted Codex change is not settled. Nothing was written. See ocx status.";

/**
 * Finish or undo the journal of a change whose process is gone. It can replace the journal, so the caller has checked
 * that it may write here at all. The record stays, marked as settled, while its journal still has routing to take out.
 */
export function settleCodexChange(held: LockHandle): CodexChangeState {
  if (open.has(held)) return "none"; // our own, in progress
  let change: CodexChange | SetAside | null;
  try { change = readChange(); } catch (error) {
    console.warn(`[codex] ${error instanceof Error ? error.message : String(error)}`);
    return "unreadable";
  }
  if (!change) return "none";
  const current = journalText();
  if (change.kind === "set-aside") { finishSetAside(held, change, current); return "settled"; }
  if (change.settled) {
    if (routingLeft(change)) {
      if (journalIsBlank()) writeJournalText(held, change.journal.final);
      return "settled";
    }
    if (journalIsBlank()) writeJournalText(held, null);
    removeChange();
    return "none";
  }
  let kept: CodexChange | null = null;
  if (journalIsOurs(change, current)) {
    const wanted = wantedJournal(change);
    if (wanted === undefined) return "ambiguous";
    writeJournalText(held, wanted);
    // An earlier journal without a claim was only found here. The connection died before it changed anything, so nothing is left of it.
    if (wanted !== null && (wanted !== change.journal.before || hasClaim(wanted))) kept = { ...change, settled: true, journal: { before: wanted, snapshot: wanted, final: wanted } };
  }
  for (const path of [CODEX_CONFIG_PATH, CODEX_PROFILE_PATH, JOURNAL_PATH]) removeAtomicLeftovers(resolveWriteTarget(path), change.holder.pid);
  if (kept) save(kept);
  else removeChange();
  return "settled";
}

/** Whether a journal claims that something of it is still in the files. A restore that keeps one takes its Codex home out. */
function hasClaim(journal: string): boolean {
  try { return (JSON.parse(journal) as { opencodexHome?: unknown }).opencodexHome !== undefined; } catch { return true; }
}

/** Names the settled record that is there now, for a restore that has to know later which one it finished. */
export function settledCodexChange(): string | null {
  const text = textOf(CHANGE_PATH);
  try { return text !== null && (JSON.parse(text) as Partial<CodexChange> | null)?.settled ? text : null; }
  catch { return null; } // no-excuse-ok: catch -- a damaged record is not a settled one. Whoever gets the lock refuses it.
}

/** Remove a settled record whose journal is gone, or the one a restore finished although a journal stays. Never a later one. */
export function dropSettledCodexChange(held: LockHandle, finished: string | null = null): void {
  if (open.has(held) || !codexChangeRecorded()) return;
  const change = readChange();
  if (change?.kind === "connect" && change.settled && (!routingLeft(change) || textOf(CHANGE_PATH) === finished)) removeChange();
}

/** Whether something has to be settled or set aside before a connection writes. */
export function codexChangeUnsettled(): boolean {
  try {
    if (interruptedCodexRestore()?.unreadable) return true;
    const change = readChange();
    return change !== null && !(change.kind === "connect" && change.settled);
  } catch { return true; }
}

/**
 * For our own edits of config.toml that are not a connection. They change its text and identity, which prove what an
 * interrupted connection wrote. `held` can cover another client's file, or this one through a linked home. Returns why the edit has to wait: the evidence cannot be
 * judged now, and may be later. When it is ambiguous there is no proof left to lose, so the edit goes on.
 */
export function settleCodexChangeBeforeEdit(held: LockHandle): string | null {
  if (!codexChangeRecorded()) return null;
  try {
    if (held.path !== configWriteLockPath(CODEX_CONFIG_PATH)) return null;
    assertCodexHomeOwner(CODEX_HOME);
    return settleCodexChange(held) === "unreadable" ? interruptedCodexChange()?.reason ?? UNSETTLED_CODEX_CHANGE : null;
  } catch (error) {
    return `${UNSETTLED_CODEX_CHANGE} (${error instanceof Error ? error.message : String(error)})`;
  }
}

/** A journal other than the one named belongs to a later injection and stays. */
function finishSetAside(held: LockHandle, change: SetAside, current: string | null): void {
  dropCodexRestore();
  if (journalIsBlank()) writeJournalText(held, null);
  else if (current !== null && digest(current) === change.journal) {
    publishConfigWriteTarget(CODEX_CONFIG_PATH, held, JOURNAL_PATH, (_path, hooks) => removeJournal(hooks));
    if (journalText() !== null) throw new Error("the journal could not be removed");
  }
  removeChange();
}

/**
 * Take interrupted evidence out of use without writing config.toml or the profile. `backUp` gets everything that is about
 * to go and returns where it put it. Null when there is nothing interrupted.
 */
export function setCodexEvidenceAside(
  held: LockHandle, unverified: boolean, backUp: (evidence: { journal: string | null; change: string | null; restore: string | null }) => string,
): { backup: string } | null {
  const evidence = { journal: journalText(), change: textOf(CHANGE_PATH), restore: textOf(RESTORE_RECORD_PATH) };
  if (evidence.change === null && evidence.restore === null && !unverified) return null;
  const backup = backUp(evidence);
  save({
    version: 1, kind: "set-aside", holder: ownRecordedOwner(), at: new Date().toISOString(),
    journal: evidence.journal === null ? null : digest(evidence.journal), backup,
  });
  try { settleCodexChange(held); } catch {
    throw new Error(`The evidence is backed up at ${backup}, but could not be removed yet. The next OpenCodex write to Codex finishes that.`);
  }
  return { backup };
}

/** Whether a change is waiting for a writer. Cheap: most of the time there is no record. */
export function codexChangeRecorded(): boolean {
  return statSync(CHANGE_PATH, { throwIfNoEntry: false }) !== undefined;
}

/** Nobody is working on it: its process is gone or gave up. A change is made inside the config lock from start to end. */
function abandoned(change: CodexChange | SetAside, text: string | null): boolean {
  if ((change.kind === "connect" && change.incomplete) || recordedOwnerGone(change.holder)) return true;
  return !writerLockInUse(configWriteLockPath(CODEX_CONFIG_PATH)) && textOf(CHANGE_PATH) === text;
}

/**
 * An interrupted change, or null. Read-only. `stuck`: no writer can settle it, so nothing is written until a person decides.
 * "locked": the caller holds the config lock, so nobody is working on it.
 */
export function interruptedCodexChange(locked = false): { reason: string; recovery: NativeRecovery; stuck: boolean } | null {
  try {
    const text = textOf(CHANGE_PATH), change = readChange();
    if (change !== null && (locked || abandoned(change, text))) {
      if (change.kind === "set-aside") return { stuck: false, ...explainedRecovery({ code: "codex-set-aside" }) };
      if (change.settled && !routingLeft(change)) return null;
      const stuck = !change.settled && wantedJournal(change) === undefined;
      return { stuck, ...explainedRecovery({ code: stuck ? "codex-connect-unclear" : "codex-connect", at: change.at }) };
    }
  } catch { // no-excuse-ok: catch -- a record nobody can judge is unsettled.
    return { stuck: true, ...explainedRecovery({ code: "codex-change-unreadable", path: CHANGE_PATH }) };
  }
  return null;
}

/** Evidence nobody can judge, so not even a person's own connection or restore writes before it is set aside. Or null. */
export function stuckCodexEvidence(locked = false): string | null {
  const change = interruptedCodexChange(locked), restore = interruptedCodexRestore();
  return change?.stuck ? change.reason : restore?.unreadable ? restore.reason : null;
}

export interface CodexRecoverySkip { success: true; status: "skipped"; skippedReason: "recovery-pending"; message: string }
export const codexRecoverySkip = (message: string): CodexRecoverySkip => ({ success: true, status: "skipped", skippedReason: "recovery-pending", message });

/** Why nothing may write Codex files by itself, or null. A person's own action goes ahead. */
export function automaticCodexWriteSkip(): CodexRecoverySkip | null {
  const change = interruptedCodexChange(), restore = interruptedCodexRestore();
  const message = change?.stuck ? change.reason : restore?.unclear ? restore.reason : null;
  return message === null ? null : codexRecoverySkip(message);
}

/** Why Codex is recovering, or null. Read-only. */
export function codexRecovery(): { reason: string; recovery: NativeRecovery } | null {
  const change = interruptedCodexChange(), restore = interruptedCodexRestore();
  // What needs a person comes first: a change can be finished, and the restore under it still be unclear.
  return restore?.unclear && !change?.stuck ? restore : change ?? restore;
}
export function codexRecoveryReason(): string | null {
  return codexRecovery()?.reason ?? null;
}
