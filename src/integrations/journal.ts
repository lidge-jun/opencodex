/**
 * The operation log, its snapshots, and the retention bookkeeping around them.
 *
 * Three ordering rules carry the safety here:
 *
 * 1. `appendOperation` commits the row and NOTHING else. Pruning runs after,
 *    best-effort, because a GC failure that looked like an append failure would
 *    make the writer compensate for an operation that already succeeded.
 * 2. Snapshots can hold the user's own credentials — we copy their file
 *    verbatim — so they go through `atomicWriteFile`, which applies 0600 plus
 *    Windows ACL hardening.
 * 3. A pending file describes a whole change before the client file is touched,
 *    and is removed after the row is on disk. A process that dies in between
 *    leaves it for `recovery.ts`.
 *
 * Design of record: devlog/_fin/260802_client_toggle_api/021 §4, and
 * structure/clients/integration-recovery.md for the pending file.
 */
import { randomUUID } from "node:crypto";
import {
  closeSync, existsSync, fsyncSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { atomicWriteFile, getConfigDir } from "../config";
import { atomicWriteFileNoFollow, isMissingPathError, syncParentDirectory } from "../config/atomic-write";
import { readBoundedRegularFileSync } from "../lib/bounded-file-read";
import { recordOwnedConfigPath } from "../lib/config-ownership";
import type { IntegrationTransaction } from "./config-io";
import { ensureDir, fingerprint, integrationsDir, isOwnershipRecord, readRecordsStrict, type OwnershipRecord } from "./ownership";
import { isIntegrationClientId, type IntegrationClientId } from "./registry";

/**
 * `overwrite` is deliberately distinct from `apply`. Both write our block, but
 * only one of them replaced something the user or another tool had put there,
 * and the rollback list is exactly where that distinction matters.
 *
 * This union is re-declared, not imported, in two other places -- the management
 * route envelope and the GUI adapter -- because neither imports across that
 * boundary. `tests/clients/integrations-journal.test.ts` asserts the three agree, since
 * nothing else can: a kind persisted here and missing there renders as a raw
 * key with no type error anywhere.
 */
export type OperationKind = "apply" | "disable" | "refresh" | "restore" | "overwrite";

/**
 * Tagged so "the file did not exist" and "the snapshot was collected" stay
 * distinguishable. `null` conflated them, and only one of the two is
 * recoverable — restoring an operation that created a file means deleting it.
 */
export type SnapshotRef =
  | { kind: "none" }
  | { kind: "stored"; relPath: string }
  | { kind: "expired" };

export interface JournalEntry {
  opId: string;
  clientId: IntegrationClientId;
  kind: OperationKind;
  at: string;
  configPath: string;
  snapshot: SnapshotRef;
  /** Fingerprint of the file AFTER this op; "" when the op left no file. */
  resultFingerprint: string;
  /** True when the op's result was file absence — restore then means "delete". */
  resultAbsent: boolean;
  /**
   * Ownership as it stood BEFORE this operation. Restore puts this back
   * alongside the bytes, so provenance always describes the file it came with
   * and is never re-derived from a provider-id prefix — which would silently
   * adopt a user's own `opencodex/...` entry.
   */
  priorRecord: OwnershipRecord | null;
  /**
   * A restore only: the operation it undoes. Its own "opId" names the undo, so an interrupted undo could not be offered
   * again without this. Absent in rows older versions wrote.
   */
  restores?: string;
}

export const SNAPSHOT_RETENTION = 10;

/**
 * A deletion, expressed as an APPEND.
 *
 * The alternative -- rewriting journal.jsonl without the row -- breaks all three
 * things this file's header promises. `appendOperation` commits and nothing
 * else, so a read-modify-write would race any concurrent append; a torn write
 * would truncate the whole log rather than one trailing line, which
 * `listOperations` is built to tolerate; and no lock covers this file, because
 * append-only never needed one (writer-lock.ts guards `<configPath>.lock`,
 * which is a client config, not this).
 *
 * "journal rows always survive" (pruneSnapshots below) is a promise about
 * RETENTION, not about the user. An operator deleting their own row is not
 * retention, and the physical line does in fact survive -- this record is laid
 * over it.
 */
export interface JournalTombstone {
  /** opId this row retires. */
  tombstone: string;
  at: string;
  /** Management principal that asked. Never a token, never a path. */
  by: string;
}

function isTombstone(value: unknown): value is JournalTombstone {
  return typeof value === "object" && value !== null
    && typeof (value as { tombstone?: unknown }).tombstone === "string"
    // A row stays a row, whatever fields a newer version adds to it.
    && !isHistoryRow(value);
}

/** Retire one operation. Append-only, exactly like `appendOperation`. */
export function appendTombstone(
  record: JournalTombstone,
  dir: string = integrationsDir(),
): void {
  appendJournalLine(record, dir);
}

/**
 * Append one line and flush it.
 *
 * A process killed during an append leaves the beginning of a row without a newline, and the next row must not be lost
 * together with it. Clients that hold different locks share this file, so a look at its last byte proves nothing by the
 * time of the write: every row brings the newline before it along. Every reader skips blank lines.
 */
function appendJournalLine(value: JournalEntry | JournalTombstone, dir: string): void {
  ensureDir(journalPath(dir));
  const descriptor = openSync(journalPath(dir), "a", 0o600);
  try {
    writeFileSync(descriptor, `\n${JSON.stringify(value)}\n`);
    // The row is written at this point. Reporting a file system that cannot flush as a failed append would make the
    // writer roll back a change its own history already lists.
    try { fsyncSync(descriptor); } catch { /* durability is what the file system offers */ }
  } finally {
    closeSync(descriptor);
  }
}

/** What a crash during an append leaves of a row or a tombstone. Any other damage stays uncertain. */
function isTornAppend(line: string): boolean {
  return ['{"opId":"', '{"tombstone":"'].some(start => line.startsWith(start) || start.startsWith(line));
}

/**
 * Does the file on disk still hold what this operation left behind?
 *
 * The one place that answers it, because two places answered differently. An
 * operation whose result was ABSENCE records `resultAbsent: true` and an empty
 * `resultFingerprint`; the route compared a missing file to `""` and called it
 * a match, while restore hashed `""` into a real digest and called the same
 * unchanged absence a drift. So the journal offered Undo and the restore
 * route then demanded a confirmation for edits nobody had made.
 *
 * `currentText` is `null` for a missing file — not `""`, which is a file that
 * exists and is empty. The distinction is the whole point.
 */
export function matchesOperationResult(entry: JournalEntry, currentText: string | null): boolean {
  if (entry.resultAbsent) return currentText === null;
  if (currentText === null) return false;
  return fingerprint(currentText) === entry.resultFingerprint;
}

export function newOpId(): string {
  return randomUUID();
}

function journalPath(dir: string): string {
  return join(dir, "journal.jsonl");
}

/**
 * A snapshot file name must be ONE path component we produced, never a value
 * that walks anywhere. `opId` comes from `randomUUID()` in normal operation,
 * but it also arrives from a persisted journal row, and `relPath` is read
 * straight off disk — a row carrying `../../escaped` would otherwise let
 * capture write outside the store and read-back read an arbitrary file.
 */
function assertSafeComponent(value: string, what: string): string {
  if (value.length === 0 || value === "." || value === ".."
    || value.includes("/") || value.includes("\\") || value.includes("\0")) {
    throw new Error(`unsafe ${what}: ${JSON.stringify(value)}`);
  }
  return value;
}

/** Resolve `relative` under `root`, refusing anything that escapes it. */
function containedPath(root: string, ...segments: string[]): string {
  const target = resolve(root, ...segments);
  const base = resolve(root);
  if (target !== base && !target.startsWith(base + sep)) {
    throw new Error(`path escapes the integration store: ${target}`);
  }
  return target;
}

function snapshotDir(clientId: IntegrationClientId, dir: string): string {
  return join(dir, "snapshots", clientId);
}

export function captureSnapshot(
  clientId: IntegrationClientId,
  opId: string,
  text: string | null,
  dir: string = integrationsDir(),
): SnapshotRef {
  if (text === null) return { kind: "none" };
  const target = containedPath(dir, "snapshots", assertSafeComponent(clientId, "clientId"), assertSafeComponent(opId, "opId"));
  ensureDir(target);
  // Flushed like everything after it: a change that survives a power loss has to keep its undo.
  atomicWriteFile(target, text, undefined, { syncBeforeRename: true });
  return { kind: "stored", relPath: join("snapshots", clientId, opId) };
}

/** Remove only an unused pre-write snapshot; uncertain or committed evidence survives. */
export function discardUncommittedSnapshot(
  clientId: IntegrationClientId,
  opId: string,
  dir: string = integrationsDir(),
): void {
  const target = containedPath(dir, "snapshots", assertSafeComponent(clientId, "clientId"), assertSafeComponent(opId, "opId"));
  if (findCommittedOperation(opId, dir)
    || Object.values(readRecordsStrict(dir)).some(record => record?.opId === opId)) {
    throw new Error("integration snapshot still belongs to a recorded operation");
  }
  rmSync(target, { force: true });
}

/** Commit the row. Pruning is post-commit and can never fail the append. */
export function appendOperation(entry: JournalEntry, dir: string = integrationsDir()): void {
  appendJournalLine(entry, dir);
  try {
    const pruned = pruneSnapshots(entry.clientId, dir);
    if (pruned.ok) clearPruneFailure(entry.clientId, dir);
    else markPruneFailure(entry.clientId, pruned.error, dir);
  } catch (error) {
    console.error(`[integrations] post-commit maintenance failed: ${String(error)}`);
  }
}

/** Newest first. A torn final line (crash mid-append) is skipped, not thrown. */
export function listOperations(
  clientId?: IntegrationClientId,
  limit = 50,
  dir: string = integrationsDir(),
): JournalEntry[] {
  let raw: string;
  try {
    raw = readFileSync(journalPath(dir), "utf8");
  } catch {
    return [];
  }
  const rows: JournalEntry[] = [];
  /*
   * Collected in the SAME pass, before any filtering. A tombstone carries no
   * clientId -- it names an opId -- so a pass that filtered by client first
   * would drop the tombstone and resurrect the row on the per-client route
   * while the global route hid it. The two routes read the same log and must
   * agree.
   */
  const retired = new Set<string>();
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isTombstone(parsed)) {
        retired.add(parsed.tombstone);
        continue;
      }
      if (isHistoryRow(parsed) && (!clientId || parsed.clientId === clientId)) rows.push(parsed);
    } catch {
      // Torn line from an interrupted append; the rest of the log is still good.
    }
  }
  /*
   * Filter AFTER the whole file is read, never during. A tombstone is always
   * appended after the row it retires, so an in-loop check would miss every one.
   */
  const live = retired.size === 0 ? rows : rows.filter(row => !retired.has(row.opId));
  return live.reverse().slice(0, limit);
}

export function findOperation(opId: string, dir: string = integrationsDir()): JournalEntry | null {
  return listOperations(undefined, Number.MAX_SAFE_INTEGER, dir).find(row => row.opId === opId) ?? null;
}

/**
 * Whether a parsed line is a row history shows: the fields every reader uses are there.
 *
 * Weaker than {@link isJournalEntry} on purpose. A row of a newer version, for example with a kind this one does not know,
 * still belongs to history. Hiding it would let retention delete its backup after a downgrade.
 *
 * Every reader tells a row from a tombstone and from damage by this test.
 */
function isHistoryRow(value: unknown): value is JournalEntry {
  if (value === null || typeof value !== "object") return false;
  const { opId, clientId, configPath, at, snapshot } = value as Record<string, unknown>;
  const isName = (field: unknown) => typeof field === "string" && field.length > 0;
  if (![opId, clientId, configPath, at].every(isName) || snapshot === null || typeof snapshot !== "object") return false;
  const { kind, relPath } = snapshot as Record<string, unknown>;
  return isName(kind) && (kind !== "stored" || isName(relPath));
}

export function isJournalEntry(value: unknown): value is JournalEntry {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  const snapshot = entry.snapshot;
  return typeof entry.opId === "string" && /^[a-zA-Z0-9-]+$/.test(entry.opId)
    && typeof entry.clientId === "string" && isIntegrationClientId(entry.clientId)
    && typeof entry.configPath === "string" && entry.configPath.length > 0
    && typeof entry.at === "string" && Number.isFinite(Date.parse(entry.at))
    && typeof entry.kind === "string" && ["apply", "refresh", "disable", "restore", "overwrite"].includes(entry.kind)
    && typeof entry.resultAbsent === "boolean"
    && (entry.resultAbsent ? entry.resultFingerprint === "" : typeof entry.resultFingerprint === "string" && /^[a-f0-9]{16}$/.test(entry.resultFingerprint))
    && (entry.priorRecord === null || isOwnershipRecord(entry.priorRecord))
    && snapshot !== null && typeof snapshot === "object" && !Array.isArray(snapshot)
    && ("kind" in snapshot && (snapshot.kind === "none" || snapshot.kind === "expired"
      || (snapshot.kind === "stored" && "relPath" in snapshot && typeof snapshot.relPath === "string" && snapshot.relPath.length > 0)));
}

/** Commit evidence includes retired rows. Read/parse failures must never become "not committed". */
export function findCommittedOperation(opId: string, dir: string = integrationsDir()): JournalEntry | null {
  let raw: string;
  try { raw = readFileSync(journalPath(dir), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("integration journal cannot be read for recovery");
  }
  let found: JournalEntry | null = null;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let row: unknown;
    try { row = JSON.parse(line); }
    catch {
      // A torn append never committed. One that names this operation again further on swallowed a later row, which may
      // be the one asked about.
      if (isTornAppend(line) && line.lastIndexOf(`{"opId":"${opId}"`) <= 0) continue;
      throw new Error("integration journal is incomplete for recovery");
    }
    if (isTombstone(row)) {
      if (!row.tombstone || typeof row.at !== "string" || !Number.isFinite(Date.parse(row.at))
        || typeof row.by !== "string" || !row.by) throw new Error("integration journal contains invalid recovery metadata");
      continue;
    }
    // The row of a client only a newer version has cannot be judged further, and says nothing about the others.
    if (!isHistoryRow(row) || (isIntegrationClientId(row.clientId) && !isJournalEntry(row))) {
      throw new Error("integration journal contains invalid recovery metadata");
    }
    if (row.opId === opId) found = row;
  }
  return found;
}

/**
 * Whether history holds the row of this operation, retired or not.
 *
 * The same test as {@link listOperations}, so recovery writes the row exactly when history does not show one. A damaged
 * line proves nothing and stops nothing.
 */
export function hasOperationRow(opId: string, dir: string = integrationsDir()): boolean {
  let raw: string;
  try {
    raw = readFileSync(journalPath(dir), "utf8");
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw new Error("integration journal cannot be read for recovery");
  }
  return raw.split("\n").some(line => {
    try {
      const row: unknown = JSON.parse(line);
      return isHistoryRow(row) && row.opId === opId;
    } catch {
      return false;
    }
  });
}

export const PENDING_OPERATION_VERSION = 1;
const PENDING_MARKER_SUFFIX = ".pending";
/** Two documents of the largest size a client file may have, as escaped JSON. */
export const MAX_PENDING_BYTES = 64 * 1024 * 1024;
const PENDING_NAME = /^pending-([a-z0-9-]+)-([a-f0-9]{16})\.json$/;

/**
 * One change, written down whole before the client file is replaced.
 *
 * A reader keeps fields it does not know: recovery hands `entry` and `record` on as it read them. A format this reader
 * would misunderstand needs a higher version.
 */
export interface PendingOperation extends IntegrationTransaction {
  version: typeof PENDING_OPERATION_VERSION;
  /** The writing process, which is part of the name of its temporary files. */
  pid: number;
  /** The files in the client's backup folder when the change began, its marker included. See {@link mayHaveLaterOperation}. */
  backups: string[];
}

export interface PendingOperationFile {
  path: string;
  clientId: IntegrationClientId;
  /** {@link pendingOperationKey} of the client file. The only way to name it when the content cannot be read. */
  key: string;
  content:
    | { kind: "operation"; operation: PendingOperation }
    | { kind: "newer" }
    | { kind: "damaged" }
    | { kind: "unreadable" };
}

export function pendingOperationKey(configPath: string): string {
  return fingerprint(resolve(configPath));
}

function pendingOperationPath(entry: Pick<JournalEntry, "clientId" | "configPath">, dir: string): string {
  return join(dir, `pending-${assertSafeComponent(entry.clientId, "clientId")}-${pendingOperationKey(entry.configPath)}.json`);
}

function parsePendingOperation(text: string, clientId: IntegrationClientId, key: string): PendingOperationFile["content"] {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return { kind: "damaged" }; }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return { kind: "damaged" };
  const pending = value as Record<string, unknown>;
  if (typeof pending.version === "number" && pending.version > PENDING_OPERATION_VERSION) return { kind: "newer" };
  const { entry, nextText } = pending;
  const isText = (item: unknown) => item === null || typeof item === "string";
  const isRecord = (item: unknown) => item === null || (isOwnershipRecord(item) && item.clientId === clientId);
  const valid = pending.version === PENDING_OPERATION_VERSION
    && Number.isSafeInteger(pending.pid) && (pending.pid as number) > 0
    && Array.isArray(pending.backups) && pending.backups.every(name => typeof name === "string")
    && isJournalEntry(entry) && entry.clientId === clientId && pendingOperationKey(entry.configPath) === key
    && isText(pending.before) && isText(nextText)
    && entry.resultAbsent === (nextText === null)
    && entry.resultFingerprint === (nextText === null ? "" : fingerprint(nextText as string))
    && isRecord(pending.record) && isRecord(pending.priorRecord)
    && (pending.record === null || (pending.record as OwnershipRecord).opId === entry.opId);
  return valid ? { kind: "operation", operation: value as PendingOperation } : { kind: "damaged" };
}

/** Write the change down before the client file is touched. An earlier one for the same file is never replaced. */
export function beginPendingOperation(transaction: IntegrationTransaction, dir: string = integrationsDir()): void {
  const { entry, before, nextText, record, priorRecord } = transaction;
  const path = pendingOperationPath(entry, dir);
  if (existsSync(path)) throw new Error("an interrupted change to this file has not been settled yet");
  ensureDir(path);
  const marker = pendingMarkerPath(entry, dir);
  ensureDir(marker);
  writeFileSync(marker, "", { mode: 0o600 });
  try {
    const pending: PendingOperation = {
      version: PENDING_OPERATION_VERSION, pid: process.pid,
      backups: backupNames(entry.clientId, dir),
      entry, before, nextText, record, priorRecord,
    };
    atomicWriteFileNoFollow(path, JSON.stringify(pending), undefined, { syncBeforeRename: true });
  } catch (error) {
    // Left behind, it is collected by the next cleanup of the folder.
    try { rmSync(marker, { force: true }); } catch { /* the write failure is the one to report */ }
    throw error;
  }
}

/** An empty file in the backup folder. No history row lists it, so every cleanup of the folder deletes it. */
function pendingMarkerPath(entry: Pick<JournalEntry, "clientId" | "opId">, dir: string): string {
  return join(snapshotDir(entry.clientId, dir), `${assertSafeComponent(entry.opId, "opId")}${PENDING_MARKER_SUFFIX}`);
}

function backupNames(clientId: IntegrationClientId, dir: string): string[] {
  try {
    return readdirSync(snapshotDir(clientId, dir));
  } catch (error) {
    if (isMissingPathError(error)) return [];
    throw error;
  }
}

/**
 * Whether an operation that ignores pending files may have changed this client since.
 *
 * Every operation stores the client file under its own ID before it touches anything, so a file this change did not know
 * shows it however far it came, and whatever became of the history file. A cleanup can delete that file again, but it
 * deletes the marker as well. Only an operation that found no client file has no backup. It leaves an ownership record of
 * its own, and taking that away again needs a backup.
 */
export function mayHaveLaterOperation({ entry, backups }: PendingOperation, dir: string = integrationsDir()): boolean {
  const names = backupNames(entry.clientId, dir);
  return !names.includes(basename(pendingMarkerPath(entry, dir))) || names.some(name => !backups.includes(name));
}

/** The change is complete, or was undone: nothing is left to recover. */
export function endPendingOperation(
  entry: Pick<JournalEntry, "clientId" | "configPath" | "opId">,
  dir: string = integrationsDir(),
): void {
  const path = pendingOperationPath(entry, dir);
  rmSync(path, { force: true });
  // The change is settled from here on. Reporting a leftover empty marker as a failure would lose that answer.
  try { rmSync(pendingMarkerPath(entry, dir), { force: true }); } catch { /* the next cleanup of the folder collects it */ }
  syncParentDirectory(path);
}

/** Every change this store has not seen finished, oldest first. */
export function listPendingOperations(dir: string = integrationsDir()): PendingOperationFile[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (isMissingPathError(error)) return [];
    throw error;
  }
  const files: PendingOperationFile[] = [];
  for (const name of names.sort()) {
    const [, clientId, key] = PENDING_NAME.exec(name) ?? [];
    if (clientId === undefined || key === undefined || !isIntegrationClientId(clientId)) continue;
    const path = join(dir, name);
    let content: PendingOperationFile["content"];
    try {
      content = parsePendingOperation(readBoundedRegularFileSync(path, MAX_PENDING_BYTES).toString("utf8"), clientId, key);
    } catch (error) {
      // Its own writer finished it since the directory was read.
      if (isMissingPathError(error)) continue;
      content = { kind: "unreadable" };
    }
    files.push({ path, clientId, key, content });
  }
  const startedAt = ({ content }: PendingOperationFile) => content.kind === "operation" ? Date.parse(content.operation.entry.at) : 0;
  return files.sort((left, right) => startedAt(left) - startedAt(right));
}

/**
 * Pending files of clients this version does not know, by the name of the client. A newer version left them, and only that one
 * can settle them. Nothing else may tell of what they changed, so they must never be deleted unseen.
 */
export function listUnknownPendingOperations(dir: string = integrationsDir()): { path: string; clientId: string }[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    if (isMissingPathError(error)) return [];
    throw error;
  }
  return names.sort().flatMap(name => {
    if (!name.startsWith("pending-") || !name.endsWith(".json")) return [];
    const clientId = PENDING_NAME.exec(name)?.[1];
    if (clientId !== undefined && isIntegrationClientId(clientId)) return [];
    return [{ path: join(dir, name), clientId: clientId ?? name }];
  });
}

/** Keep a damaged file as evidence, under a name no reader treats as a change to recover. */
export function setAsidePendingOperation(file: PendingOperationFile): void {
  const target = `${file.path}.corrupt`;
  // It can hold the user's credentials, so uninstall has to know it.
  recordOwnedConfigPath(getConfigDir(), target);
  renameSync(file.path, target);
}

/** Resolves the tag against what is actually on disk now. */
export function readSnapshot(
  entry: JournalEntry,
  dir: string = integrationsDir(),
): { kind: "none" } | { kind: "stored"; text: string; path: string } | { kind: "expired" } {
  if (entry.snapshot.kind === "none") return { kind: "none" };
  // "expired", or a kind only a newer version can read back.
  if (entry.snapshot.kind !== "stored") return { kind: "expired" };
  // Derive the path from validated identifiers rather than trusting the
  // persisted relPath, then verify containment either way.
  const abs = containedPath(dir, entry.snapshot.relPath);
  if (!existsSync(abs)) return { kind: "expired" };
  return { kind: "stored", text: readFileSync(abs, "utf8"), path: abs };
}

/**
 * Snapshot files retained right now — the witness for `retentionDegraded`.
 *
 * `null` means "cannot inspect", which is NOT the same as zero: reporting an
 * unreadable snapshot directory as a healthy empty one would hide the
 * unbounded, credential-bearing pile this field exists to disclose.
 */
export function countSnapshots(
  clientId: IntegrationClientId,
  dir: string = integrationsDir(),
): number | null {
  try {
    return readdirSync(snapshotDir(clientId, dir)).filter(name => !name.endsWith(PENDING_MARKER_SUFFIX)).length;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? 0 : null;
  }
}

/**
 * Keep the newest N snapshot files per client; journal rows always survive.
 * Structured rather than throwing or swallowing: a swallowed failure would let
 * credential-bearing snapshots pile up while every operation reported success.
 *
 * A user-deleted row no longer occupies a retention slot: `listOperations`
 * hides retired rows, so the keep window below slides down by one for each
 * deletion. The direction is safe -- an older backup is kept rather than
 * collected -- but "ten backups per client" counts LIVE rows, not operations.
 */
export function pruneSnapshots(
  clientId: IntegrationClientId,
  dir: string = integrationsDir(),
): { ok: true } | { ok: false; error: string } {
  /*
   * Filter to rows that HAVE a snapshot first, then take the newest N.
   *
   * Taking the newest N operations and filtering afterwards counted rows that
   * never stored anything: an apply-to-absent records `snapshot: none`, so a
   * client whose history alternates stored and none kept only half the backups
   * the contract promises. The docs say ten backups per client, and this is
   * the code that has to make that true.
   */
  const keep = new Set(
    listOperations(clientId, Number.MAX_SAFE_INTEGER, dir)
      .filter(row => row.snapshot.kind === "stored")
      .slice(0, SNAPSHOT_RETENTION)
      .map(row => row.opId),
  );
  let names: string[];
  try {
    names = readdirSync(snapshotDir(clientId, dir));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: true };
    return { ok: false, error: String(error) };
  }
  for (const name of names) {
    if (keep.has(name)) continue;
    try {
      rmSync(join(snapshotDir(clientId, dir), name), { force: true });
    } catch (error) {
      return { ok: false, error: String(error) };
    }
  }
  return { ok: true };
}

export interface MaintenanceState {
  pruneFailures: Partial<Record<IntegrationClientId, { at: string; error: string }>>;
}

function maintenancePath(dir: string): string {
  return join(dir, "maintenance.json");
}

/**
 * Validates rather than casts: `{}` parses fine and would leave `pruneFailures`
 * undefined, so the next mark/clear would throw AFTER the journal row was
 * committed — producing the phantom row the write ordering exists to prevent.
 */
export function readMaintenance(dir: string = integrationsDir()): MaintenanceState {
  try {
    const parsed: unknown = JSON.parse(readFileSync(maintenancePath(dir), "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const raw = (parsed as { pruneFailures?: unknown }).pruneFailures;
      const failures: MaintenanceState["pruneFailures"] = {};
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
          if (!isIntegrationClientId(key)) continue;
          if (!value || typeof value !== "object") continue;
          const { at, error } = value as { at?: unknown; error?: unknown };
          if (typeof at !== "string" || typeof error !== "string") continue;
          failures[key] = { at, error };
        }
      }
      return { pruneFailures: failures };
    }
  } catch {
    // Absent or corrupt: no pending retries known.
  }
  return { pruneFailures: {} };
}

function writeMaintenance(state: MaintenanceState, dir: string): void {
  try {
    ensureDir(maintenancePath(dir));
    atomicWriteFile(maintenancePath(dir), `${JSON.stringify(state, null, 2)}\n`);
  } catch (error) {
    // The marker is an optimization for scheduling retries. `retentionDegraded`
    // is derived from the snapshot count, so losing it costs a retry, not the
    // claim — a durable promise must not depend on a write that can fail.
    console.error(`[integrations] could not record maintenance state: ${String(error)}`);
  }
}

export function markPruneFailure(
  clientId: IntegrationClientId,
  error: string,
  dir: string = integrationsDir(),
): void {
  const state = readMaintenance(dir);
  state.pruneFailures[clientId] = { at: new Date().toISOString(), error };
  writeMaintenance(state, dir);
}

export function clearPruneFailure(
  clientId: IntegrationClientId,
  dir: string = integrationsDir(),
): void {
  const state = readMaintenance(dir);
  if (!(clientId in state.pruneFailures)) return;
  delete state.pruneFailures[clientId];
  writeMaintenance(state, dir);
}

/** Re-attempt every marked client. */
export function retryPendingPrunes(dir: string = integrationsDir()): void {
  for (const clientId of Object.keys(readMaintenance(dir).pruneFailures) as IntegrationClientId[]) {
    if (pruneSnapshots(clientId, dir).ok) clearPruneFailure(clientId, dir);
  }
}
