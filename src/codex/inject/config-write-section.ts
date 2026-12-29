import type { AtomicWriteHooks } from "../../config/atomic-write";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { withConfigMutationLockSync } from "../../config";
import { atomicWriteFile } from "../../config/atomic-write";
import { ConfigWriteContentChanged, ConfigWriteLockRefusal, assertConfigWriteDestination, configDigest, publishConfigWriteTarget, recordPublishedCodexProfile, recordPublishedConfigDigest, removeConfigWriteEntry, watchConfigWriteTargets, withConfigWriteLockHeld, type LockHandle } from "../config-write-lock";
import { CODEX_CONFIG_PATH, CODEX_PROFILE_PATH } from "../paths";
import { getCodexHome } from "../paths";
import { assertCodexHomeOwner, codexHomeIsAbsent } from "../codex-home-owner";
import { JOURNAL_PATH, journalIsMissing, removeJournal } from "../journal-file";
import { readBoundedCodexConfig } from "./bounded-config-reader";
import { closeUnderConfigLock, interruptedCodexRestore, noteCodexRestorePublication } from "../restore-record";
import { codexChangeRecorded, codexConfigProgress, dropSettledCodexChange, interruptedCodexChange, noteCodexChangeDone, settleCodexChange, settledCodexChange, stuckCodexEvidence, UNSETTLED_CODEX_CHANGE, type CodexChangeState } from "../change-record";
import { externalCodexModelProvider } from "./config-toml";
import { isGeneratedCodexProfileFile } from "./profile-ownership";

export function beginCodexWriteSection(held: LockHandle): void {
  assertConfigWriteDestination(CODEX_CONFIG_PATH, held);
  watchConfigWriteTargets(held, [CODEX_CONFIG_PATH, CODEX_PROFILE_PATH, JOURNAL_PATH]);
}
/**
 * Settle an interrupted injection before anything is decided from the journal. `guarded` runs the write inside the
 * caller's ownership check and its lock. The config lock comes first, as in every other write.
 */
export function settleInterruptedCodexChange(guarded: <T>(write: () => T) => T = write => write()): CodexChangeState | "busy" {
  if (!codexChangeRecorded()) return "none";
  const locked = withConfigWriteLockHeld(CODEX_CONFIG_PATH, undefined, held => {
    assertCodexHomeOwner(getCodexHome());
    beginCodexWriteSection(held);
    return guarded(() => settleCodexChange(held));
  });
  if (!locked.ok && locked.error !== "locked") throw new ConfigWriteLockRefusal(locked);
  return locked.ok ? locked.value : "busy";
}
/** After a connection or a restore that went through. `finished` is the record the restore found: its journal can stay behind. */
export function closeSettledCodexChange(finished: string | null = null): void {
  if (codexChangeRecorded()) closeUnderConfigLock(held => dropSettledCodexChange(held, finished), () => { if (finished !== null) noteCodexChangeDone(finished); });
}
export function publishCodexArtifact<T>(path: string, held: LockHandle | undefined, run: (destination: string, hooks: AtomicWriteHooks) => T): T {
  if (!held) throw new Error("Codex artifact publication requires a held configuration lock");
  return publishConfigWriteTarget(CODEX_CONFIG_PATH, held, path, run);
}
/**
 * Remove the profile while it still is the one the caller read, "expected", and OpenCodex generated it. Otherwise it
 * stays, and the answer says why.
 *
 * The file is read again directly before the unlink, so an edit that landed since the caller looked keeps it. An edit
 * between that look and the unlink, the next system call, is still lost: no file system removes a file by its content.
 */
export function removeCodexProfileEntry(held: LockHandle, expected: string | null): "removed" | "not_generated" | "changed" {
  let kept: "not_generated" | "changed" = "changed";
  const removed = removeConfigWriteEntry(CODEX_CONFIG_PATH, held, CODEX_PROFILE_PATH, () => {
    beforeCodexConfigPublishForTests?.("profile");
    let current: string | null;
    try { current = readBoundedCodexConfig(CODEX_PROFILE_PATH); }
    catch { return false; }
    if (!isGeneratedCodexProfileFile(CODEX_PROFILE_PATH, current)) { kept = "not_generated"; return false; }
    if (current !== expected) return false;
    recordPublishedCodexProfile(held, null);
    return true;
  });
  return removed ? "removed" : kept;
}
/**
 * The only way the journal goes while another provider owns config.toml. Nothing needs it there, unless something was
 * interrupted: then it can hold the only copy of what was replaced. That has to be taken out first, so this returns why the
 * journal stays, or null. The caller holds the config lock.
 */
export function removeJournalUnderOtherProvider(held: LockHandle): string | null {
  settleCodexChange(held);
  const stuck = stuckCodexEvidence(true);
  if (stuck) return stuck;
  if (journalIsMissing()) {
    // Empty or only zeros: there is nothing in it to keep.
    if (existsSync(JOURNAL_PATH)) publishCodexArtifact(JOURNAL_PATH, held, (_path, hooks) => removeJournal(hooks));
    return null;
  }
  if (settledCodexChange() !== null) return interruptedCodexChange(true)?.reason ?? UNSETTLED_CODEX_CHANGE;
  const restore = interruptedCodexRestore();
  if (restore && !restore.configDone) return restore.reason;
  publishCodexArtifact(JOURNAL_PATH, held, (_path, hooks) => removeJournal(hooks));
  return null;
}
/** Courtesy cleanup re-reads provider ownership inside the same config section. Returns why the journal stays, or null. */
export function cleanExternalProviderJournal(beforeClientWrite?: () => void, heldLock?: LockHandle): string | null {
  if (codexHomeIsAbsent(getCodexHome())) return null;
  const locked = withConfigWriteLockHeld(CODEX_CONFIG_PATH, heldLock, held => {
    beginCodexWriteSection(held);
    const cleanup = () => {
      beforeClientWrite?.();
      return existsSync(CODEX_CONFIG_PATH) && externalCodexModelProvider(readFileSync(CODEX_CONFIG_PATH, "utf8"))
        ? removeJournalUnderOtherProvider(held) : null;
    };
    return beforeClientWrite ? withConfigMutationLockSync(cleanup) : cleanup();
  });
  if (!locked.ok) throw new ConfigWriteLockRefusal(locked);
  return locked.value;
}
/** Where OpenCodex publishes config.toml, or removes the profile; the test seam below names the site. */
export type CodexConfigPublishSite = "inject" | "journal" | "remove" | "retain" | "compensate" | "profile";
let beforeCodexConfigPublishForTests: ((site: CodexConfigPublishSite) => void) | undefined;
/** Test seam: runs after a writer decided its bytes and immediately before it publishes config.toml or removes the profile. */
export function setBeforeCodexConfigPublishForTests(hook: typeof beforeCodexConfigPublishForTests): void {
  beforeCodexConfigPublishForTests = hook;
}
function readConfigOrNull(path: string): string | null {
  try { return readFileSync(path, "utf-8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}
/** Whether a file holds exactly this text. Bytes that are no text read like U+FFFD, so the bytes are compared. */
function holdsText(path: string, text: string | null): boolean {
  try {
    const bytes = readFileSync(path);
    return text !== null && bytes.equals(Buffer.from(text, "utf-8"));
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return text === null; throw error; }
}
/**
 * For publishCodexArtifact: write "next", or remove the file for null, only while it still holds "expected". What a
 * write in place can still lose is described below. "published" runs once the file is replaced or gone.
 */
export function replaceIfUnchanged(
  expected: string | null, next: string | null, { site, published }: { site?: CodexConfigPublishSite; published?: () => void } = {},
): (destination: string, hooks: AtomicWriteHooks) => void {
  return (destination, hooks) => {
    const afterRename = (target: string) => { published?.(); hooks.afterRename?.(target); };
    const validateBeforeRename = (target: string) => {
      if (site) beforeCodexConfigPublishForTests?.(site);
      hooks.validateBeforeRename?.(target);
      if (!holdsText(target, expected)) throw new ConfigWriteContentChanged();
    };
    if (next !== null) { atomicWriteFile(destination, next, undefined, { ...hooks, validateBeforeRename, afterRename }); return; }
    validateBeforeRename(destination);
    if (expected !== null) unlinkSync(destination);
    afterRename(destination);
  };
}
/**
 * "published" runs as soon as the file is replaced, because the checks after that can still throw.
 *
 * Publish config.toml only while it still holds `expected`, the bytes the caller decided from.
 *
 * The lock excludes other OpenCodex writers and its inode witness refuses an atomic rename, which
 * is how Codex writes. Neither sees a writer that rewrites the file in place, and restore used to
 * rename over such a write and report success. Comparing the bytes in `validateBeforeRename`
 * refuses any write that landed before that comparison; a refusal writes nothing and is retryable.
 *
 * What it cannot do: an in-place write landing after the comparison and before the rename (the
 * rename is the next system call) keeps the inode and is replaced. Closing that needs a
 * replace-if-unchanged primitive the filesystem does not offer, so the window is narrowed, not closed.
 */
export function publishCodexConfigIfUnchanged(held: LockHandle, site: CodexConfigPublishSite, expected: string | null, next: string, published?: () => void): void {
  const progress = codexConfigProgress(held, next);
  let withdraw: (() => void) | undefined;
  try {
  publishCodexArtifact(CODEX_CONFIG_PATH, held, (path, hooks) => atomicWriteFile(path, next, undefined, {
    ...hooks,
    afterTempWrite: tempPath => { progress?.written(tempPath); if (site !== "compensate") withdraw = noteCodexRestorePublication(held, site === "journal"); },
    validateBeforeRename: target => {
      beforeCodexConfigPublishForTests?.(site);
      if (readConfigOrNull(target) !== expected) throw new ConfigWriteContentChanged();
      hooks.validateBeforeRename?.(target);
    },
    afterRename: target => {
      published?.();
      recordPublishedConfigDigest(held, configDigest(next));
      hooks.afterRename?.(target);
      progress?.landed();
    },
  }));
  } catch (error) {
    // The comparison runs before the rename, so nothing was replaced.
    if (error instanceof ConfigWriteContentChanged) withdraw?.();
    throw error;
  }
}
