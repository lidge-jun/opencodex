/**
 * One change to Claude Code's settings.json and the NO_PROXY receipt beside it.
 *
 * The two files cannot be replaced in one step, so a process that dies in between leaves them describing different
 * things. The change is therefore written down before the first of them is touched, and the next writer settles what it
 * finds before it reads either file. Settling writes only the receipt, which is ours. It never writes settings.json.
 *
 * Both happen under the lock of settings.json (src/integrations/writer-lock.ts), so a change found there has no writer
 * inside it any more.
 *
 * Contract: structure/clients/integration-recovery.md.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { atomicWriteFile, resolveWriteTarget, type AtomicWriteHooks } from "../../config/atomic-write";
import { releaseWriterLockSync, tryHoldWriterLockSync, writerLockInUse } from "../../integrations/writer-lock";
import { removeAtomicLeftovers } from "../../lib/atomic-leftovers";
import { ownRecordedOwner, recordedOwnerGone, type RecordedOwner } from "../../integrations/writer-lock-machine";
import { assertNotRealClaudeConfigUnderTest } from "../../lib/test-home-guard";
import { invalidateNoProxyReceipt, noProxyReceiptDescribes, noProxyReceiptPath, readNoProxyReceiptBytes, writeNoProxyReceiptBytes } from "./settings-no-proxy";

const CHANGE_FILE = "opencodex-settings-change.json";
/** Every holder is done in a few milliseconds. */
const LOCK_WAIT_MS = 500;
const LOCK_RETRY_MS = 20;
/** The directory does not let us write, now or later. */
const notPermitted = (error: unknown): boolean => ["EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "");

/** settings.json carries the proxy token, so the record holds digests of it and never its text. */
interface SettingsChange {
  version: 1;
  kind: "connect" | "disconnect";
  /** Whose receipt it is. Two config directories can link to one settings.json. */
  configDir?: string;
  holder: RecordedOwner;
  at: string;
  before: string | null;
  next: string;
  /** The finished file before it was renamed into place. A rename keeps it, a later write by anyone does not. */
  identity: string | null;
  landed: boolean;
  receipt: {
    before: string | null;
    /** Whether `before` describes the NO_PROXY of the settings this change started from. */
    beforeValid: boolean;
    /** What it holds once settings.json is written. Null: no receipt. "keep": this change leaves it alone. */
    next: { text: string } | null | "keep";
  };
}

export type SettingsLockResult<T> = { ok: true; value: T } | { ok: false; reason: "busy" | "unreadable" };

/** Beside the settings.json it changes, like the lock, so every config directory that links there finds it. */
function recordPath(target: string): string {
  const name = basename(target);
  return join(dirname(target), name === "settings.json" ? CHANGE_FILE : `${name}.${CHANGE_FILE}`);
}
function changePath(configDir: string): string {
  try { return recordPath(lockedFile(join(configDir, "settings.json"))); } catch { return join(configDir, CHANGE_FILE); }
}
const digest = (text: string): string => createHash("sha256").update(text).digest("hex");

function identityOf(path: string): string | null {
  const stats = statSync(path, { bigint: true, throwIfNoEntry: false });
  return stats ? `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}` : null;
}

function textOf(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

const textOrNull = (field: unknown): boolean => field === null || typeof field === "string";
function validReceipt(receipt: Partial<SettingsChange["receipt"]> | null | undefined): boolean {
  if (typeof receipt !== "object" || receipt === null) return false;
  const { before, beforeValid, next } = receipt;
  return textOrNull(before) && typeof beforeValid === "boolean" && (next === null || next === "keep" || typeof next?.text === "string");
}

/** Null when nothing is recorded. Throws for a record this version cannot judge. */
function readChange(path: string): SettingsChange | null {
  const text = textOf(path);
  if (text === null) return null;
  let value: Partial<SettingsChange> | null = null;
  try { value = JSON.parse(text) as Partial<SettingsChange> | null; } catch { /* damaged, below */ }
  if (typeof value?.version === "number" && value.version > 1) throw new Error(`${path} was written by a newer OpenCodex`);
  if (value?.version !== 1 || (value.kind !== "connect" && value.kind !== "disconnect") || typeof value.next !== "string"
    || typeof value.landed !== "boolean" || typeof value.holder?.pid !== "number" || !textOrNull(value.before) || !textOrNull(value.identity)
    || (value.configDir !== undefined && typeof value.configDir !== "string") || !validReceipt(value.receipt)) {
    // It is replaced in one step, so this was not a crash of ours. Without it no ownership is claimed.
    const saved = `${path}.corrupt`;
    renameSync(path, existsSync(saved) ? `${saved}-${randomUUID()}` : saved);
    return null;
  }
  return value as SettingsChange;
}

function writeChange(path: string, change: SettingsChange): void {
  // It has to be on the disk before settings.json is.
  atomicWriteFile(path, `${JSON.stringify(change)}\n`, undefined, { syncBeforeRename: true });
}

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
    ?? ((error as { cause?: NodeJS.ErrnoException } | undefined)?.cause)?.code;
}

function settle(configDir: string, target: string): void {
  const path = recordPath(target), change = readChange(path);
  if (!change) return;
  if (change.configDir !== undefined && change.configDir !== resolve(configDir)) {
    // Its receipt lies in the other directory, and says nothing any more once that one links elsewhere. A directory that is
    // gone was moved, and its receipt with it.
    let otherExists = false;
    try { statSync(change.configDir); otherExists = true; }
    catch (error) {
      const code = errnoCode(error);
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
    if (otherExists) {
      let linked: string | null = null;
      try { linked = lockedFile(join(change.configDir, "settings.json")); }
      catch (error) {
        const code = errnoCode(error);
        if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      }
      if (linked !== target) { removeAtomicLeftovers(target, change.holder.pid); rmSync(path, { force: true }); return; }
      configDir = change.configDir;
    }
  }
  const text = textOf(target);
  const current = text === null ? null : digest(text);
  const landed = change.landed || (change.identity !== null && change.identity === identityOf(target) && current === change.next);
  const receipt = readNoProxyReceiptBytes(configDir);
  if (change.kind === "connect") {
    // The receipt says what NO_PROXY was and what we wrote. Removal compares it with the file, so an edit made since is safe.
    const { next } = change.receipt;
    if (landed && next === null && !invalidateNoProxyReceipt(configDir)) throw new Error("the outdated NO_PROXY receipt cannot be removed");
    if (landed && next !== null && next !== "keep" && receipt !== next.text) {
      try { writeNoProxyReceiptBytes(configDir, next.text); }
      // No receipt can ever be written there. Without one a disconnect leaves our entries in NO_PROXY, and still works.
      catch (error) { if (!notPermitted(error)) throw error; }
    }
  } else if (landed) {
    // The entries it described are gone. A failed step may have put it back.
    if (receipt !== null && receipt === change.receipt.before && !invalidateNoProxyReceipt(configDir)) throw new Error("the outdated NO_PROXY receipt cannot be removed");
  } else if (receipt === null && change.receipt.before !== null && change.receipt.beforeValid
    // Whoever saved the file since has not touched NO_PROXY, so the receipt is still needed to put it back.
    && (current === change.before || (text !== null && noProxyReceiptDescribes(change.receipt.before, text)))) {
    writeNoProxyReceiptBytes(configDir, change.receipt.before);
  }
  removeAtomicLeftovers(target, change.holder.pid);
  rmSync(path, { force: true });
}

/** A change nobody is working on any more. The next writer settles it. Read-only, for a status answer. */
export function claudeSettingsChangeInterrupted(configDir: string): boolean {
  try {
    const text = textOf(changePath(configDir));
    if (text === null) return false;
    if (recordedOwnerGone((JSON.parse(text) as SettingsChange).holder)) return true;
    // Its process is alive, but gave up when nobody holds the lock.
    return !writerLockInUse(`${lockedFile(join(configDir, "settings.json"))}.lock`) && textOf(changePath(configDir)) === text;
  } catch { // no-excuse-ok: catch -- a record that cannot be read blocks the writers too, until it is repaired.
    return true;
  }
}

/** Whether a change waits to be settled. */
export function claudeSettingsChangeRecorded(configDir: string): boolean {
  return existsSync(changePath(configDir));
}

/** Whether somebody is changing the settings.json this directory uses right now. */
export function claudeSettingsLocked(configDir: string): boolean {
  let target: string;
  try { target = lockedFile(join(configDir, "settings.json")); } catch { return false; } // a link to nowhere
  return writerLockInUse(`${target}.lock`);
}

/**
 * Wait, without blocking the server, until nobody is changing the settings.json this directory uses. Whoever writes next
 * tries the lock once, so everything that can wait does it here. It gives up after a moment, and that writer then reports busy.
 */
export async function claudeSettingsFree(configDir: string): Promise<void> {
  const deadline = performance.now() + LOCK_WAIT_MS;
  try {
    while (claudeSettingsLocked(configDir) && performance.now() < deadline) await Bun.sleep(LOCK_RETRY_MS);
  } catch { /* A lock that cannot be looked at is reported by the writer. */ }
}

/** Null when the directory does not let us create a lock, which means that it does not let us write either. */
function holdLock(target: string): ReturnType<typeof tryHoldWriterLockSync> | null {
  try { return tryHoldWriterLockSync(target, "claude-settings"); } catch (error) {
    if (notPermitted(error)) return null;
    throw error;
  }
}

/** The file a write to settings.json replaces, through a linked file or directory. */
function lockedFile(settings: string): string {
  const target = resolveWriteTarget(settings);
  return target === settings ? join(realpathSync(dirname(settings)), basename(settings)) : target;
}

/** The file whose lock this process holds. Everything under the lock is synchronous, so there is only one. */
let lockedTarget: string | null = null;

/** settings.json was linked to another file meanwhile, whose lock somebody else can have. */
class SettingsRelinked extends Error {}

/** Claude Code or an editor saved settings.json meanwhile. They do not use our lock. */
export class SettingsEdited extends Error {}

/** How often a change starts over from what somebody else has just saved. */
const EDITED_ATTEMPTS = 3;

/** Run one operation on settings.json: alone, and with nothing interrupted left behind. Busy at once when somebody has the lock. */
export function withClaudeSettingsLock<T>(configDir: string, run: () => T): SettingsLockResult<T> {
  assertNotRealClaudeConfigUnderTest(configDir, join(configDir, "settings.json"), noProxyReceiptPath(configDir));
  mkdirSync(resolve(configDir), { recursive: true }); // Bun on Windows refuses a relative one that exists
  const settings = join(configDir, "settings.json");
  let target: string;
  // A link to nowhere is refused by the writer as well.
  try { target = lockedFile(settings); } catch { return { ok: false, reason: "unreadable" }; }
  const attempt = holdLock(target);
  if (attempt?.kind !== "held") return { ok: false, reason: attempt?.kind === "busy" ? "busy" : "unreadable" };
  try {
    // Linked elsewhere before the lock was taken: that file has a lock of its own.
    if (lockedFile(settings) !== target) return { ok: false, reason: "busy" };
    lockedTarget = target;
    for (let tries = 1; ; tries++) {
      // Before every try, because the one before can have left its own change unsettled.
      try { settle(configDir, target); } catch (error) {
        console.warn(`[claude-settings] an interrupted change could not be settled: ${error instanceof Error ? error.message : String(error)}`);
        return { ok: false, reason: "unreadable" };
      }
      try { return { ok: true, value: run() }; }
      catch (error) { if (!(error instanceof SettingsEdited) || tries === EDITED_ATTEMPTS) throw error; }
    }
  } catch (error) {
    if (error instanceof SettingsRelinked || error instanceof SettingsEdited) return { ok: false, reason: "busy" };
    throw error;
  } finally {
    lockedTarget = null;
    releaseWriterLockSync(attempt.lock);
  }
}

/** Finish what a dead process left, for a request that writes nothing else to settings.json. */
export function settleInterruptedClaudeSettings(configDir: string): SettingsLockResult<null> {
  return claudeSettingsChangeRecorded(configDir) ? withClaudeSettingsLock(configDir, () => null) : { ok: true, value: null };
}

/**
 * Carry out one change. `steps` touches the receipt first and then calls `publish` once with the way to write
 * settings.json. When it throws, the caller has already put back what it wants to keep.
 */
export function recordClaudeSettingsChange<T>(
  configDir: string,
  change: { kind: SettingsChange["kind"]; from: string | null; next: string; receipt: SettingsChange["receipt"] },
  steps: (publish: (write: (hooks: AtomicWriteHooks) => void) => void) => T,
): T {
  const settings = join(configDir, "settings.json"), target = lockedTarget ?? lockedFile(settings), path = recordPath(target);
  const before = textOf(target);
  // "next" was made from this text. Written over any other, it would take back what was saved since.
  if (before !== change.from) throw new SettingsEdited("settings.json changed meanwhile");
  const record: SettingsChange = {
    version: 1, kind: change.kind, configDir: resolve(configDir), holder: ownRecordedOwner(), at: new Date().toISOString(),
    before: before === null ? null : digest(before), next: digest(change.next), identity: null, landed: false, receipt: change.receipt,
  };
  writeChange(path, record);
  let result: T;
  try {
    result = steps(write => {
      write({
        syncBeforeRename: true,
        validateBeforeRename: destination => {
          if (lockedFile(settings) !== target || join(realpathSync(dirname(destination)), basename(destination)) !== target) throw new SettingsRelinked("settings.json was linked elsewhere");
          if (textOf(target) !== before) throw new SettingsEdited("settings.json changed meanwhile");
        },
        afterTempWrite: tempPath => { record.identity = identityOf(tempPath); writeChange(path, record); },
      });
      record.landed = true;
      writeChange(path, record);
    });
  } catch (error) {
    // settings.json may have been replaced before the step that failed. Then its receipt has to follow, exactly as after
    // a crash. The record stays when that fails too.
    try {
      settle(configDir, target);
    } catch (unsettled) {
      console.warn(`[claude-settings] a failed change could not be settled: ${unsettled instanceof Error ? unsettled.message : String(unsettled)}`);
    }
    throw error;
  }
  // The receipt is not what this change makes of it when it could not be written or removed. This tries once more, and the
  // record stays for the next writer when that fails too. A record that cannot be removed now is settled by the next writer as well.
  const { next } = change.receipt;
  try {
    if (record.landed && next !== "keep" && readNoProxyReceiptBytes(configDir) !== (next?.text ?? null)) settle(configDir, target);
    else rmSync(path, { force: true });
  } catch { /* see above */ }
  return result;
}
