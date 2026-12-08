import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdtempSync, openSync, readSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { getConfigDir } from "../config/paths";
import { sameFileIdentity } from "../lib/file-identity";
import { samePathIdentity } from "./user-identity";

export const CODEX_HOME_JOURNAL_FILE = "opencodex-journal.json";
const MAX_JOURNAL_BYTES = 1024 * 1024;

/** K imports this module; keep it independent of the config barrel and journal writer. */
export function currentOpencodexHome(): string {
  const configured = getConfigDir();
  try { return realpathSync.native(configured); }
  catch { return resolve(configured); }
}

export type CodexHomeOwnership =
  | { readonly kind: "unbound" }
  | { readonly kind: "owned" }
  | { readonly kind: "stale"; readonly boundHome: string }
  | { readonly kind: "foreign"; readonly boundHome: string }
  | { readonly kind: "unknown" };

export type CodexHomeJournalInspection =
  | { kind: "missing" }
  | { kind: "read"; journal: Record<string, unknown> }
  | { kind: "unknown" };

function absent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

/** ENOENT through a dangling link or an unresolvable ancestor is not proven absence. */
function provenAbsent(path: string): boolean {
  try { lstatSync(path); return false; }
  catch (error) { if (!absent(error)) return false; }
  const parent = dirname(path);
  if (parent === path) return false;
  try { return statSync(realpathSync.native(parent)).isDirectory(); }
  catch (error) { return absent(error) && provenAbsent(parent); }
}

/** A missing directory entry is a no-op; dangling links and unreadable homes are not. */
export function codexHomeIsAbsent(home: string): boolean { return provenAbsent(home); }

function validJournal(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const journal = value as Record<string, unknown>;
  return journal.version === 1 && typeof journal.originalConfig === "string"
    && (journal.originalProfile === null || typeof journal.originalProfile === "string")
    && (journal.opencodexHome === undefined || (typeof journal.opencodexHome === "string"
      && isAbsolute(journal.opencodexHome) && !journal.opencodexHome.includes("\0")));
}

/** Bounded, regular-file-only observation. Failure never supplies cleanup authority. */
export function readCodexHomeJournal(journalPath: string): CodexHomeJournalInspection {
  let fd: number | undefined;
  try {
    const before = lstatSync(journalPath, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.size > BigInt(MAX_JOURNAL_BYTES)) return { kind: "unknown" };
    fd = openSync(journalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.size > BigInt(MAX_JOURNAL_BYTES) || !sameFileIdentity(before, opened)) return { kind: "unknown" };
    const bytes = Buffer.alloc(Number(opened.size) + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    const after = lstatSync(journalPath, { bigint: true });
    if (BigInt(length) !== opened.size || !after.isFile() || !sameFileIdentity(after, opened)
      || after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs) return { kind: "unknown" };
    const journal: unknown = JSON.parse(bytes.subarray(0, length).toString("utf8"));
    return validJournal(journal) ? { kind: "read", journal } : { kind: "unknown" };
  } catch (error) {
    return fd === undefined && absent(error) && provenAbsent(journalPath) ? { kind: "missing" } : { kind: "unknown" };
  } finally { if (fd !== undefined) closeSync(fd); }
}

/** Bytes of a regular, unaliased journal file, or null when the read cannot be trusted. */
function readJournalBytes(journalPath: string): { bytes: Buffer; identity: { dev: bigint; ino: bigint } } | null {
  let fd: number | undefined;
  try {
    const before = lstatSync(journalPath, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > BigInt(MAX_JOURNAL_BYTES)) return null;
    fd = openSync(journalPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.size !== before.size || !sameFileIdentity(before, opened)) return null;
    const bytes = Buffer.alloc(Number(opened.size) + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (BigInt(length) !== opened.size) return null;
    return { bytes: bytes.subarray(0, length), identity: { dev: opened.dev, ino: opened.ino } };
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/**
 * An unclean Windows shutdown can leave the journal at its full length but every byte NUL: the
 * size reached the disk and the data never did (#9425). Such a file names no owner and holds no
 * snapshot, yet it read as "ownership unknown" and refused every Codex write until someone moved
 * it by hand. Journals are only ever published by an atomic rename, so an empty file is the same
 * crash residue. Write gates move exactly such a file aside, keeping it, so ownership is
 * re-decided from what remains. Any other unreadable journal still fails closed.
 */
export type ZeroedJournalQuarantine =
  | { readonly kind: "none" }
  | { readonly kind: "moved"; readonly path: string }
  /** The move could not be proven to be exactly the zeroed file; callers must refuse. */
  | { readonly kind: "refused" };

/** Test seams around the rename; production passes none. */
export interface ZeroedJournalQuarantineHooks { beforeRename?: () => void; afterRename?: () => void }

const zeroFilled = (bytes: Buffer): boolean => bytes.every(byte => byte === 0);

export function quarantineZeroedCodexHomeJournal(home: string, hooks: ZeroedJournalQuarantineHooks = {}): ZeroedJournalQuarantine {
  const journalPath = join(home, CODEX_HOME_JOURNAL_FILE);
  const read = readJournalBytes(journalPath);
  if (!read || !zeroFilled(read.bytes)) return { kind: "none" };
  // A fresh private folder makes the rename unable to replace anything, on Windows too.
  let folder: string;
  try { folder = mkdtempSync(join(home, `${CODEX_HOME_JOURNAL_FILE}.zeroed-`)); }
  catch { return { kind: "refused" }; }
  const destination = join(folder, CODEX_HOME_JOURNAL_FILE);
  hooks.beforeRename?.();
  try { renameSync(journalPath, destination); }
  catch (error) {
    try { rmdirSync(folder); } catch { /* an empty folder is harmless */ }
    // Gone already: another gate moved it, and ownership is decided from what is there now.
    return absent(error) ? { kind: "none" } : { kind: "refused" };
  }
  hooks.afterRename?.();
  // Whatever the name held at the rename is what moved: it must be the same file, still empty
  // or all NUL at the same length. Anything else was another writer's journal.
  const moved = readJournalBytes(destination);
  if (moved && sameFileIdentity(moved.identity, read.identity) && moved.bytes.length === read.bytes.length && zeroFilled(moved.bytes)) {
    console.warn(`OpenCodex moved a zero-filled Codex journal, left by an unclean shutdown, to ${destination}; it held no recoverable snapshot.`);
    return { kind: "moved", path: destination };
  }
  // Put it back without replacing a journal published since; on any failure both names stay
  // as they are and the caller refuses.
  try {
    linkSync(destination, journalPath);
    unlinkSync(destination);
    rmdirSync(folder);
  } catch { /* refusal below; the folder name says where the file is */ }
  return { kind: "refused" };
}

function inspectBinding(boundHome: string, current: string): CodexHomeOwnership {
  let physical: string;
  try {
    physical = realpathSync.native(boundHome);
    if (!statSync(physical).isDirectory()) return { kind: "unknown" };
  } catch { return provenAbsent(boundHome) ? { kind: "stale", boundHome } : { kind: "unknown" }; }
  try {
    const own = realpathSync.native(current);
    if (!statSync(own).isDirectory()) return { kind: "unknown" };
    return samePathIdentity(physical, own) ? { kind: "owned" } : { kind: "foreign", boundHome };
  } catch { return { kind: "unknown" }; }
}

export function inspectCodexHomeOwner(canonicalHome: string, current = currentOpencodexHome()): CodexHomeOwnership {
  const read = readCodexHomeJournal(join(canonicalHome, CODEX_HOME_JOURNAL_FILE));
  if (read.kind === "unknown") return { kind: "unknown" };
  if (read.kind === "missing" || read.journal.opencodexHome === undefined) return { kind: "unbound" };
  return inspectBinding(read.journal.opencodexHome as string, current);
}

/** Preserve extant and uncertain bindings; only legacy or proven stale records are adopted. */
export function opencodexHomeForInjection(recorded: string | undefined, current = currentOpencodexHome()): string {
  if (recorded === undefined) return current;
  return inspectBinding(recorded, current).kind === "stale" ? current : recorded;
}

export type CodexHomeOwnerRefusalReason = "foreign-owner" | "owner-unknown";
export class CodexHomeOwnerRefusal extends Error {
  constructor(readonly reason: CodexHomeOwnerRefusalReason) {
    super(reason === "foreign-owner"
      ? "Codex home is bound to another OpenCodex home; configuration and journal were preserved. Restore from the owning home first."
      : "Codex home ownership could not be verified; configuration and journal were preserved.");
    this.name = "CodexHomeOwnerRefusal";
  }
}
export function assertCodexHomeOwner(home: string): void {
  if (quarantineZeroedCodexHomeJournal(home).kind === "refused") throw new CodexHomeOwnerRefusal("owner-unknown");
  const owner = inspectCodexHomeOwner(home);
  if (owner.kind === "foreign" || owner.kind === "unknown") {
    throw new CodexHomeOwnerRefusal(owner.kind === "foreign" ? "foreign-owner" : "owner-unknown");
  }
}

/** Compensation must not replace evidence another home published during this operation. */
export function codexHomeOwnerBlocksCompensation(home: string, error: unknown): boolean {
  if (!(error instanceof CodexHomeOwnerRefusal)) return false;
  const owner = inspectCodexHomeOwner(home);
  return owner.kind === "foreign" || owner.kind === "unknown";
}
