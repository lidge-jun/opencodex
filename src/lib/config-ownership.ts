import { existsSync,
  lstatSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { generationAlreadyReconciled } from "./generation-fence";
import { createHash, randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { GenerationContext } from "./state-store-sweeper";
import { renameAtomicFile } from "./windows-atomic-replace";
import {
  canonicalRootUnchanged,
  elevatedRemovalRefusal,
  ownedEntryPresent,
  removeOwnedEntry,
  rootIdentity,
  uninstallRunsElevated,
  type RootIdentity,
} from "./config-ownership-removal";
import { CONFIG_OWNER_FILE, CONFIG_UNINSTALL_MANIFEST, INITIAL_OWNED_PATHS, createOwnership } from "./config-ownership-create.mjs";
import { unownedConfigRefusal } from "./config-ownership-refusal";

export { CONFIG_OWNER_FILE, CONFIG_UNINSTALL_MANIFEST };

/**
 * Cross-process lock for every manifest read-modify-write (#8093). It is the OS-held SQLite write
 * lock that `src/config/mutation-lock.ts` uses: `BEGIN IMMEDIATE` on this file, released when the
 * handle closes, including at process exit or crash, so there is no stale owner to recover.
 */
export const CONFIG_OWNERSHIP_LOCK = ".opencodex-uninstall.lock";
const OWNERSHIP_LOCK_SIDECARS = ["-journal", "-wal", "-shm"] as const;
/** The section under the lock is a few file operations; a longer wait means a stuck holder. */
const OWNERSHIP_LOCK_WAIT_MS = 50;

/** A registration found the uninstall tombstone and wrote nothing. */
export class ConfigUninstallInProgressError extends Error {
  readonly code = "CONFIG_UNINSTALL_IN_PROGRESS";
  constructor() {
    // No path: this message can reach logs, and the config root can name the user.
    super("opencodex uninstall is in progress for this config directory; run `ocx uninstall` again to finish it before writing new state there.");
    this.name = "ConfigUninstallInProgressError";
  }
}

export class ConfigOwnershipLockError extends Error {
  readonly code = "CONFIG_OWNERSHIP_LOCK_UNAVAILABLE";
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ConfigOwnershipLockError";
  }
}

export type ConfigRemovalResult = {
  status: "absent" | "removed" | "partial" | "refused";
  reason?: string;
  residualPaths: string[];
};

type ConfigOwner = {
  version: 1;
  ownerId: string;
  root: string;
};

type ConfigUninstallManifest = ConfigOwner & {
  paths: string[];
  /** Tombstone: set under the lock before uninstall snapshots `paths`; registrations then refuse. */
  uninstallStartedAt?: number;
};

type FileOnlyManifest = {
  version: 1;
  ownerId: string;
  root: string;
  paths: string[];
  /** Top-level names intentionally left unclaimed by repair. */
  ignored?: string[];
};

/**
 * Sidecar for repaired regular-file paths. It is deliberately separate from the uninstall
 * manifest so older builds, which do not know it, never treat a reviewed regular file as
 * permission to recurse. New builds use it to keep file-only semantics even after a later
 * replacement by a directory.
 */
export const CONFIG_FILE_ONLY_MANIFEST = ".opencodex-uninstall-files.json";
const FILE_ONLY_TEMP_PATTERN = /^\.opencodex-uninstall-files\.json\.\d+\.[0-9a-f-]{36}\.tmp$/;
const OWNER_TEMP_PATTERN = /^\.opencodex-owner\.json\.\d+\.[0-9a-f-]{36}\.tmp$/;

const METADATA_MAX_BYTES = 64 * 1024;
const MANIFEST_MAX_PATHS = 1024;
/**
 * Room an uninstall rerun may use past the usual caps, under its tombstone, to record the opencodex
 * files its own cleanup recreates (the config mutation database, for one). Only initially owned
 * names qualify, each at most once, so a full manifest from an older version cannot strand them and
 * the manifest stays bounded.
 */
const RECOVERY_RESERVE_PATHS = INITIAL_OWNED_PATHS.length;
const RECOVERY_RESERVE_BYTES = INITIAL_OWNED_PATHS.reduce((total, name) => total + Buffer.byteLength(name) + 8, 0);
const ownershipCache = new Map<string, {
  owner: ConfigOwner;
  manifest: ConfigUninstallManifest;
} | null>();
let lastReconciledGeneration = 0;
/**
 * Manifest identity (dev:ino:size:mtime) this process last observed under the ownership lock.
 * A cached path returns without locking only while the manifest is still that file, so a
 * tombstone written by another process sends even an already-recorded path to the locked check.
 */
const lockedManifestIdentity = new Map<string, string>();
const warnedFullManifest = new Set<string>();
/**
 * The metadata state in which a creation wait already ran out for a home, keyed as
 * {@link ownershipCache}. An unowned home whose manifest and owner marker keep the same identity
 * has no publication left to wait for (a stopped creation, or a corrupt marker), so a registration
 * must not pay the bounded wait again; either file changing re-arms a single wait.
 */
const expiredCreationWait = new Map<string, string>();
/**
 * Open while this process runs `ocx uninstall` itself. Its own registrations then skip the
 * tombstone check: the same process runs removeOwnedConfigState afterwards, whose locked snapshot
 * includes whatever they add, so nothing it records is orphaned. Without this, a rerun after an
 * interrupted uninstall would refuse its own teardown steps (the config mutation lock records
 * its database) before it reached the remover that finishes the job. Other processes still refuse.
 */
let teardownDepth = 0;

type UninstallStep = "snapshot-removed" | "owner-deleted" | "lock-retired";
let uninstallStepHookForTests: ((step: UninstallStep) => void) | undefined;
/**
 * Test seam, called inside uninstall's single lock hold: after it removed its snapshot, and after it
 * deleted the owner marker. A hook that throws stops the run there, as a crash would.
 */
export function setUninstallStepHookForTests(hook: ((step: UninstallStep) => void) | undefined): void {
  uninstallStepHookForTests = hook;
}

/** Mark this process as the uninstaller until the returned release runs. */
export function beginConfigOwnershipTeardown(): () => void {
  teardownDepth += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    teardownDepth -= 1;
    // Nothing this scope observed may let a later call skip the tombstone check.
    lockedManifestIdentity.clear();
  };
}

function manifestIdentity(configDir: string): string | undefined {
  try {
    const entry = lstatSync(join(configDir, CONFIG_UNINSTALL_MANIFEST), { bigint: true });
    return entry.isFile() ? `${entry.dev}:${entry.ino}:${entry.size}:${entry.mtimeNs}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Which file each ownership metadata name refers to while a manifest exists, in the same
 * dev:ino:size:mtime terms {@link manifestIdentity} uses, or null when no manifest exists: without
 * one the publication wait ends in a single pass, so there is no spent wait to remember. The
 * manifest is replaced atomically and the owner marker written once, so either file changing
 * produces a new identity and re-arms a single wait.
 */
function creationWaitIdentity(configDir: string): string | null {
  const describe = (name: string): string | null => {
    try {
      const entry = lstatSync(join(configDir, name), { bigint: true });
      return `${entry.dev}:${entry.ino}:${entry.size}:${entry.mtimeNs}`;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === "ENOENT" ? null : `unreadable:${code ?? "unknown"}`;
    }
  };
  const manifest = describe(CONFIG_UNINSTALL_MANIFEST);
  return manifest === null ? null : `${manifest}|${describe(CONFIG_OWNER_FILE)}`;
}

export function listLiveConfigOwnershipRoots(currentConfigDir: string): ReadonlySet<string> {
  const currentRoot = ownershipCacheKey(currentConfigDir);
  const roots = new Set<string>([currentRoot]);
  for (const [root, ownership] of ownershipCache) {
    if (root === currentRoot) continue;
    if (ownership?.manifest.paths.some(rel => existsSync(join(root, ...rel.split("/"))))) {
      roots.add(root);
    }
  }
  return roots;
}

export function reconcileConfigOwnershipRoots(context: GenerationContext): number {
  if (generationAlreadyReconciled(context.generation, lastReconciledGeneration)) return 0;
  let removed = 0;
  for (const [root, ownership] of ownershipCache) {
    if (context.configRoots.has(root)) continue;
    const hasLiveOwnedPath = ownership?.manifest.paths.some(rel =>
      existsSync(join(root, ...rel.split("/"))));
    if (hasLiveOwnedPath) continue;
    ownershipCache.delete(root);
    expiredCreationWait.delete(root);
    removed += 1;
  }
  lastReconciledGeneration = context.generation;
  return removed;
}

function ownershipCacheKey(configDir: string): string {
  const key = resolve(configDir);
  return process.platform === "win32" ? key.toLowerCase() : key;
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function readBoundedJson(path: string, maxBytes = METADATA_MAX_BYTES): unknown {
  return readBoundedJsonSized(path, maxBytes).value;
}

function readBoundedJsonSized(path: string, maxBytes: number): { value: unknown; size: number } {
  const metadata = lstatSync(path);
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error("ownership metadata is not a regular file");
  }
  // Size first, so an oversized file is refused before it is read; the read is rechecked for a
  // file that grew in between.
  if (metadata.size > maxBytes) throw new Error("ownership metadata is too large");
  const bytes = readFileSync(path);
  if (bytes.length > maxBytes) throw new Error("ownership metadata is too large");
  return { value: JSON.parse(bytes.toString("utf8")) as unknown, size: bytes.length };
}

function isOwner(value: unknown): value is ConfigOwner {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const owner = value as Record<string, unknown>;
  return owner.version === 1
    && typeof owner.ownerId === "string"
    && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(owner.ownerId)
    && typeof owner.root === "string";
}

function isManifest(value: unknown): value is ConfigUninstallManifest {
  if (!isOwner(value)) return false;
  const { paths, uninstallStartedAt } = value as Record<string, unknown>;
  return Array.isArray(paths)
    && paths.length <= MANIFEST_MAX_PATHS + (uninstallStartedAt === undefined ? 0 : RECOVERY_RESERVE_PATHS)
    && paths.every(path => typeof path === "string")
    && (uninstallStartedAt === undefined || Number.isSafeInteger(uninstallStartedAt));
}

function isFileOnlyManifest(value: unknown): value is FileOnlyManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const manifest = value as Record<string, unknown>;
  return manifest.version === 1
    && typeof manifest.ownerId === "string"
    && typeof manifest.root === "string"
    && Array.isArray(manifest.paths)
    && manifest.paths.length <= MANIFEST_MAX_PATHS
    && manifest.paths.every(path => typeof path === "string")
    && (manifest.ignored === undefined || (
      Array.isArray(manifest.ignored)
      && manifest.ignored.length <= MANIFEST_MAX_PATHS
      && manifest.ignored.every(path => typeof path === "string")
    ));
}

function fileOnlyManifestPath(configDir: string): string {
  return join(configDir, CONFIG_FILE_ONLY_MANIFEST);
}

function readFileOnlyManifest(configDir: string, owner: ConfigOwner): FileOnlyManifest | null {
  try {
    const value = readBoundedJsonSized(fileOnlyManifestPath(configDir), METADATA_MAX_BYTES).value;
    if (!isFileOnlyManifest(value)) return null;
    if (value.ownerId !== owner.ownerId || !samePath(value.root, owner.root)) return null;
    if (value.paths.some(path => manifestRelativePath(configDir, join(configDir, ...path.split("/"))) !== path)) return null;
    return value;
  } catch {
    return null;
  }
}

function fileOnlyPaths(configDir: string, owner: ConfigOwner): string[] | null {
  if (!entryExists(fileOnlyManifestPath(configDir))) return [];
  return readFileOnlyManifest(configDir, owner)?.paths ?? null;
}

function fileOnlyManifestState(configDir: string, owner: ConfigOwner): { present: false } | { present: true; paths: string[] | null } {
  if (!entryExists(fileOnlyManifestPath(configDir))) return { present: false };
  return { present: true, paths: readFileOnlyManifest(configDir, owner)?.paths ?? null };
}

/**
 * A valid owner pair with no paths and no sidecar is an interrupted repair between publishing the
 * manifest and its file-only sidecar. It is safe to complete: the owner proves the same home, and
 * no path is granted until the sidecar is written.
 */
function incompleteRepair(configDir: string, current: { owner: ConfigOwner; manifest: ConfigUninstallManifest }): boolean {
  return current.manifest.paths.length === 0 && !entryExists(fileOnlyManifestPath(configDir));
}

function canonicalRoot(configDir: string): string {
  return realpathSync.native(resolve(configDir));
}

function ownershipStatusForRepair(configDir: string): UnownedConfigRepairResult | null {
  const current = loadOwnership(configDir);
  if (!current) return null;
  return current.manifest.uninstallStartedAt !== undefined
    ? { status: "refused", reason: "an uninstall is in progress" }
    : { status: "already-owned" };
}

function manifestRelativePath(configDir: string, candidatePath: string): string | null {
  const root = resolve(configDir);
  const candidate = resolve(candidatePath);
  const rel = relative(root, candidate);
  if (
    !rel
    || rel === ".."
    || rel.startsWith(`..${sep}`)
    || isAbsolute(rel)
  ) return null;
  const normalized = rel.split(sep).join("/");
  if (normalized.split("/").some(part => !part || part === "." || part === ".." || part.includes("\\"))) {
    return null;
  }
  if (normalized === CONFIG_OWNER_FILE || normalized === CONFIG_UNINSTALL_MANIFEST || normalized === CONFIG_FILE_ONLY_MANIFEST) return null;
  if (normalized === CONFIG_OWNERSHIP_LOCK || OWNERSHIP_LOCK_SIDECARS.some(suffix => normalized === `${CONFIG_OWNERSHIP_LOCK}${suffix}`)) {
    return null;
  }
  return normalized;
}

function loadOwnership(configDir: string): { owner: ConfigOwner; manifest: ConfigUninstallManifest } | null {
  const ownerPath = join(configDir, CONFIG_OWNER_FILE);
  const manifestPath = join(configDir, CONFIG_UNINSTALL_MANIFEST);
  if (!existsSync(ownerPath) || !existsSync(manifestPath)) return null;
  try {
    const owner = readBoundedJson(ownerPath);
    // A tombstoned manifest may use the reserve: a home written by an older version can hold a
    // manifest up to the limit, and uninstall must still resume after adding its tombstone.
    const read = readBoundedJsonSized(manifestPath, TOMBSTONED_MANIFEST_MAX_BYTES);
    const manifest = read.value;
    if (isManifest(manifest) && manifest.uninstallStartedAt === undefined && read.size > METADATA_MAX_BYTES) return null;
    const root = canonicalRoot(configDir);
    if (
      !isOwner(owner)
      || !isManifest(manifest)
      || owner.ownerId !== manifest.ownerId
      || !samePath(owner.root, root)
      || !samePath(manifest.root, root)
    ) return null;
    const sidecar = fileOnlyManifestState(configDir, owner);
    if (sidecar.present && sidecar.paths === null) return null;
    // An interrupted repair (owner + empty v1 manifest, no sidecar) is not active ownership.
    // Ordinary writers must not treat it as owned and append paths, which would strand the
    // reviewed file list. Repair/uninstall use dedicated paths.
    if (manifest.uninstallStartedAt === undefined && incompleteRepair(configDir, { owner, manifest })) return null;
    return { owner, manifest };
  } catch {
    return null;
  }
}

function loadIncompleteRepairPair(configDir: string): { owner: ConfigOwner; manifest: ConfigUninstallManifest } | null {
  const ownerPath = join(configDir, CONFIG_OWNER_FILE);
  const manifestPath = join(configDir, CONFIG_UNINSTALL_MANIFEST);
  if (!existsSync(ownerPath) || !existsSync(manifestPath)) return null;
  if (entryExists(fileOnlyManifestPath(configDir))) return null;
  try {
    const owner = readBoundedJson(ownerPath);
    const read = readBoundedJsonSized(manifestPath, TOMBSTONED_MANIFEST_MAX_BYTES);
    const manifest = read.value;
    const root = canonicalRoot(configDir);
    if (!isOwner(owner) || !isManifest(manifest)) return null;
    if (manifest.uninstallStartedAt !== undefined) return null;
    if (owner.ownerId !== manifest.ownerId || !samePath(owner.root, root) || !samePath(manifest.root, root)) return null;
    if (manifest.paths.length !== 0) return null;
    return { owner, manifest };
  } catch {
    return null;
  }
}

/** Temporary names `writeManifest` uses; one left behind means a write stopped before its rename. */
const MANIFEST_TEMP_PATTERN = new RegExp(`^${CONFIG_UNINSTALL_MANIFEST.replace(/\./g, "\\.")}\\.\\d+\\.[0-9a-f-]{36}\\.tmp$`);

/**
 * Under the lock no manifest write is in progress, so such a temporary file is abandoned. It is
 * removed only when its content shows `writeManifest` wrote it for this home: a manifest carrying
 * this home's random owner id and root. Any other file with a matching name, a truncated write
 * included, is kept, and uninstall reports it as a residual path.
 */
function removeAbandonedMetadataTemps(configDir: string, owner: ConfigOwner): void {
  for (const name of readdirSync(configDir)) {
    const path = join(configDir, name);
    if (MANIFEST_TEMP_PATTERN.test(name)) {
      let content: unknown;
      try { content = readBoundedJson(path, TOMBSTONED_MANIFEST_MAX_BYTES); } catch { continue; }
      if (!isManifest(content) || content.ownerId !== owner.ownerId || !samePath(content.root, owner.root)) continue;
      unlinkSync(path);
    } else if (FILE_ONLY_TEMP_PATTERN.test(name)) {
      let content: unknown;
      try { content = readBoundedJson(path, METADATA_MAX_BYTES); } catch { continue; }
      if (!isFileOnlyManifest(content) || content.ownerId !== owner.ownerId || !samePath(content.root, owner.root)) continue;
      unlinkSync(path);
    } else if (OWNER_TEMP_PATTERN.test(name)) {
      let content: unknown;
      try { content = readBoundedJson(path, METADATA_MAX_BYTES); } catch { continue; }
      if (!isOwner(content) || !samePath(content.root, owner.root)) continue;
      unlinkSync(path);
    }
  }
}

/** Room the `uninstallStartedAt` tombstone needs on top of a registration's manifest. */
const TOMBSTONE_RESERVE_BYTES = 64;
/** Largest manifest uninstall accepts once tombstoned: the tombstone and the recovery reserve on top. */
const TOMBSTONED_MANIFEST_MAX_BYTES = METADATA_MAX_BYTES + TOMBSTONE_RESERVE_BYTES + RECOVERY_RESERVE_BYTES;

function serializeManifest(manifest: ConfigUninstallManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

let ownerWriteHookForTests: (() => void) | undefined;
let manifestWriteHookForTests: (() => void) | undefined;

/** Test seam: throws while publishing repair's owner marker. */
export function setOwnerWriteHookForTests(hook: (() => void) | undefined): void {
  ownerWriteHookForTests = hook;
}

/**
 * Test seam: throws while publishing the manifest, after repair's owner marker is durable.
 * Ordinary registration uses the same hook for its rename-based manifest write.
 */
export function setManifestWriteHookForTests(hook: (() => void) | undefined): void {
  manifestWriteHookForTests = hook;
}

function writeManifest(configDir: string, manifest: ConfigUninstallManifest): void {
  const path = join(configDir, CONFIG_UNINSTALL_MANIFEST);
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, serializeManifest(manifest), { encoding: "utf8", mode: 0o600 });
  try {
    manifestWriteHookForTests?.();
    // Same Windows sharing-violation tolerance the config writer has: a
    // scanner holding the manifest must not turn uninstall bookkeeping into a
    // hard failure.
    renameAtomicFile(temp, path, undefined, "config-ownership");
  } catch (error) {
    try { unlinkSync(temp); } catch { /* best effort */ }
    throw error;
  }
}

function fileIdentity(path: string): string {
  const entry = lstatSync(path, { bigint: true });
  if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1n) {
    throw new ConfigOwnershipLockError("config ownership lock is not a single-link regular file");
  }
  return `${entry.dev}:${entry.ino}`;
}

/**
 * Run `run` while holding the ownership lock. Callers create ownership metadata first: the lock
 * file is never created in a root that has none, so a refused uninstall of a legacy home leaves it
 * untouched. Returns `undefined` without running `run` when the root disappeared, which only
 * happens once an uninstall has finished.
 */
function withOwnershipLock<T>(configDir: string, run: () => T): { value: T } | undefined {
  const path = join(configDir, CONFIG_OWNERSHIP_LOCK);
  const ownerPath = join(configDir, CONFIG_OWNER_FILE);
  const manifestPath = join(configDir, CONFIG_UNINSTALL_MANIFEST);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // Never lock (and so never create the lock file in) a root without ownership metadata. A
    // tombstoned manifest alone is an uninstall that stopped after deleting the owner marker.
    if (!existsSync(ownerPath) && !existsSync(manifestPath)) return undefined;
    try {
      writeFileSync(path, "", { flag: "wx", mode: 0o600 });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return undefined;
      if (code !== "EEXIST") throw error;
    }
    let before: string;
    try { before = fileIdentity(path); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    let database: Database | undefined;
    try {
      database = new Database(path, { create: false, readwrite: true });
      acquireImmediate(database);
    } catch (cause) {
      try { database?.close(); } catch { /* acquisition already failed */ }
      // A waiter whose lock file was unlinked by a finishing uninstall fails on the stale handle
      // (macOS reports SQLITE_IOERR_VNODE); it retries against whatever the path names now.
      if (lockFileChanged(path, before)) continue;
      const code = cause && typeof cause === "object" && "code" in cause ? String((cause as { code?: unknown }).code) : "";
      throw new ConfigOwnershipLockError(
        code === "SQLITE_BUSY" ? "config ownership metadata is busy in another opencodex process" : "could not lock config ownership metadata",
        { cause },
      );
    }
    try {
      // Uninstall unlinks the lock file last; a waiter that locked the unlinked file retries.
      if (lockFileChanged(path, before)) continue;
      return { value: run() };
    } finally {
      // A holder that finds the metadata gone (a finished uninstall) retires the lock it held, and
      // only that file: a new installation may already have created its own lock at the same path.
      // It unlinks the file while still holding it, so a process that takes the old file afterwards
      // sees the path change and retries instead of working beside a new installation's lock.
      // Windows refuses to delete a file any handle has open, this one included, so there the
      // unlink is retried after release and succeeds only when no other process has the file open.
      const finished = !existsSync(ownerPath) && !existsSync(manifestPath);
      const retired = !finished || unlinkLockFile(path, before);
      if (finished && retired) uninstallStepHookForTests?.("lock-retired");
      try { database.exec("ROLLBACK"); } catch { /* close below still releases the OS lock */ }
      try { database.close(); } catch { /* the OS lock is released with the handle */ }
      if (!retired) unlinkLockFile(path, before);
      if (finished) removeEmptyLockSidecars(configDir);
    }
  }
  throw new ConfigOwnershipLockError("config ownership lock kept changing while it was acquired");
}

function lockFileChanged(path: string, before: string): boolean {
  try { return fileIdentity(path) !== before; } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

/**
 * `BEGIN IMMEDIATE` with SQLite's own busy wait off, retried only briefly. A registration's section
 * under the lock is a few file operations, so a cooperating holder usually releases within
 * milliseconds. The retry is synchronous: while another process holds the lock (a paused holder, or
 * an uninstall removing files) it blocks the calling thread for at most
 * {@link OWNERSHIP_LOCK_WAIT_MS}, then throws, and the caller reports the registration or uninstall
 * as busy.
 */
function acquireImmediate(database: Database): void {
  database.exec("PRAGMA busy_timeout = 0");
  const deadline = Date.now() + OWNERSHIP_LOCK_WAIT_MS;
  for (;;) {
    try {
      database.exec("BEGIN IMMEDIATE");
      return;
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
      if (code !== "SQLITE_BUSY" || Date.now() >= deadline) throw error;
      Bun.sleepSync(2);
    }
  }
}

/**
 * Unlink the lock file `before` identifies; a file another installation put at the path is left
 * alone. True once the path no longer names that file.
 */
function unlinkLockFile(path: string, before: string): boolean {
  try {
    if (lockFileChanged(path, before)) return true;
    unlinkSync(path);
    return true;
  } catch {
    return false; // uninstall reports what remains
  }
}

/** A directory with no valid owner pair, checked before an explicit repair. */
export type UnownedConfigEntry = {
  name: string;
  kind: "file";
};

export type UnownedRepairExpectation = {
  /** Recognized regular-file names shown to the user. */
  files: readonly string[];
  /** Opaque snapshot returned by `inspectUnownedConfigState` for the full directory. */
  snapshot: string;
};

export type UnownedConfigInspection =
  | { status: "unowned"; entries: UnownedConfigEntry[]; ignored: string[]; snapshot: string }
  | { status: "already-owned" }
  | { status: "refused"; reason: string };

export type UnownedConfigRepairResult =
  | { status: "repaired"; claimed: string[]; left: string[] }
  | { status: "already-owned"; claimed?: undefined; left?: undefined }
  | { status: "refused"; reason: string; claimed?: undefined; left?: undefined };

function isRepairableUnownedFile(path: string): boolean {
  try {
    const entry = lstatSync(path);
    // Only regular files. A directory's children are arbitrary, so claiming the
    // directory would let uninstall delete files the user never saw or confirmed.
    return entry.isFile() && !entry.isSymbolicLink();
  } catch {
    return false;
  }
}

function unownedEntryKind(path: string): "file" | "directory" | "symlink" | "other" | "missing" {
  try {
    const entry = lstatSync(path);
    if (entry.isSymbolicLink()) return "symlink";
    if (entry.isFile()) return "file";
    if (entry.isDirectory()) return "directory";
    return "other";
  } catch {
    return "missing";
  }
}

/**
 * State files missing from `INITIAL_OWNED_PATHS` that a real older home can hold.
 * `quota-pool-identity.json` was created at startup without being registered until
 * later versions, so repair must recognize it while future creation records it too.
 */
const REPAIRABLE_EXTRA_FILES = ["quota-pool-identity.json"];

/**
 * Names OpenCodex has used for a lock that lives beside a managed file, plus the
 * fixed lock names. These are process coordination artifacts, not state the user
 * should have to adopt or remove by hand, and they are not proof of ownership.
 */
function isReservedOwnershipLockName(name: string): boolean {
  return name === CONFIG_OWNERSHIP_LOCK
    || OWNERSHIP_LOCK_SIDECARS.some(suffix => name === `${CONFIG_OWNERSHIP_LOCK}${suffix}`);
}

function hasReservedOwnershipLock(configDir: string): boolean {
  return readdirSync(configDir).some(isReservedOwnershipLockName);
}

function isOwnershipLockArtifact(name: string): boolean {
  return name === "sync-update.mutation.lock"
    || isReservedOwnershipLockName(name)
    || name === "auth.store.lock"
    || name === "codex-shim.autorestore.lock"
    || name.endsWith(".mutation.lock");
}

/**
 * Bind confirmation to the whole directory, not just the recognized names: an unknown file,
 * directory, symlink, lock artifact, or ownership marker appearing or changing type after the
 * user saw the list must invalidate the repair. Same-user content swaps of an unchanged type are
 * outside this snapshot, as they are outside the removal guarantee generally.
 */
function inspectedUnownedEntries(configDir: string, transientNames: ReadonlySet<string> = new Set()): {
  entries: UnownedConfigEntry[];
  ignored: string[];
  snapshot: string;
} {
  const entries: UnownedConfigEntry[] = [];
  const ignored: string[] = [];
  const snapshotEntries: Array<readonly [string, string]> = [];
  const initial = INITIAL_OWNED_PATHS as readonly string[];
  const root = canonicalRoot(configDir);
  const identity = rootIdentity(root);
  const rootIdentitySnapshot = [identity.dev.toString(), identity.ino.toString()];
  for (const name of readdirSync(configDir).sort()) {
    const kind = unownedEntryKind(join(configDir, name));
    if (name !== CONFIG_OWNER_FILE && name !== CONFIG_UNINSTALL_MANIFEST && !transientNames.has(name)) {
      const fingerprint = name === CONFIG_FILE_ONLY_MANIFEST && kind === "file"
        ? createHash("sha256").update(readFileSync(join(configDir, name))).digest("hex")
        : kind;
      snapshotEntries.push([name, fingerprint]);
    }
    if (name === CONFIG_OWNER_FILE || name === CONFIG_UNINSTALL_MANIFEST || name === CONFIG_FILE_ONLY_MANIFEST) continue;
    const known = initial.includes(name) || REPAIRABLE_EXTRA_FILES.includes(name);
    if (known && !isOwnershipLockArtifact(name) && kind === "file") {
      entries.push({ name, kind: "file" });
    } else ignored.push(name);
  }
  const snapshot = createHash("sha256")
    .update(JSON.stringify({ root, identity: rootIdentitySnapshot, entries: snapshotEntries }))
    .digest("hex");
  return { entries, ignored, snapshot };
}

/** Read-only inspection for `ocx config repair-unowned`. Never writes or claims anything. */
export function inspectUnownedConfigState(configDir: string): UnownedConfigInspection {
  let root: string;
  try {
    const entry = lstatSync(configDir);
    if (!entry.isDirectory() || entry.isSymbolicLink()) return { status: "refused", reason: "the config path is not a real directory" };
    root = canonicalRoot(configDir);
  } catch {
    return { status: "refused", reason: "the config directory does not exist" };
  }
  const existingOwnership = loadOwnership(configDir);
  if (existingOwnership) {
    if (existingOwnership.manifest.uninstallStartedAt !== undefined) {
      return { status: "refused", reason: "an uninstall is in progress" };
    }
    const sidecar = fileOnlyManifestState(configDir, existingOwnership.owner);
    if (sidecar.present && sidecar.paths === null) {
      return { status: "refused", reason: "ownership metadata is incomplete or invalid; it will not be replaced" };
    }
    if (!incompleteRepair(configDir, existingOwnership)) return { status: "already-owned" };
    // Fall through: interrupted repair (owner + empty manifest, no sidecar) is recoverable.
  }
  const pendingRepair = loadIncompleteRepairPair(configDir) ?? (existingOwnership && incompleteRepair(configDir, existingOwnership) ? existingOwnership : null);
  const ownerPath = join(configDir, CONFIG_OWNER_FILE);
  const manifestPath = join(configDir, CONFIG_UNINSTALL_MANIFEST);
  const sidecarPath = fileOnlyManifestPath(configDir);
  const ownerExists = entryExists(ownerPath);
  const manifestExists = entryExists(manifestPath);
  const sidecarExists = entryExists(sidecarPath);
  if (ownerExists || manifestExists || sidecarExists) {
    // Two interrupted-repair states are recoverable: owner-only (crash before manifest publish),
    // and owner+empty-manifest with no sidecar (crash before sidecar publish). Both are proven to
    // belong to this home and neither authorizes uninstall of reviewed files.
    if (ownerExists && !sidecarExists && (!manifestExists || pendingRepair !== null)) {
      try {
        const owner = readBoundedJson(ownerPath);
        if (isOwner(owner) && samePath(owner.root, root)) {
          if (hasReservedOwnershipLock(configDir)) {
            return {
              status: "refused",
              reason: "a pre-existing ownership lock is present; move it aside before repairing this home",
            };
          }
          const entries = inspectedUnownedEntries(configDir);
          if (entries.entries.length === 0) return { status: "refused", reason: "no OpenCodex files were recognized" };
          return { status: "unowned", entries: entries.entries, ignored: entries.ignored, snapshot: entries.snapshot };
        }
      } catch { /* fall through to the invalid-metadata refusal */ }
    }
    if (manifestExists) {
      try {
        const manifest = readBoundedJsonSized(manifestPath, TOMBSTONED_MANIFEST_MAX_BYTES).value;
        if (isManifest(manifest) && manifest.uninstallStartedAt !== undefined) {
          return { status: "refused", reason: "an uninstall is in progress" };
        }
      } catch { /* fall through to the invalid-metadata refusal */ }
    }
    return { status: "refused", reason: "ownership metadata is incomplete or invalid; it will not be replaced" };
  }
  if (hasReservedOwnershipLock(configDir)) {
    return {
      status: "refused",
      reason: "a pre-existing ownership lock is present; move it aside before repairing this home",
    };
  }
  const entries = inspectedUnownedEntries(configDir);
  if (entries.entries.length === 0) return { status: "refused", reason: "no OpenCodex files were recognized" };
  return { status: "unowned", entries: entries.entries, ignored: entries.ignored, snapshot: entries.snapshot };
}

/**
 * Explicitly repair a home that older OpenCodex versions left without ownership metadata.
 *
 * The caller must show `files` (the recognized OpenCodex names) to the user and pass that exact
 * list and the full-directory `snapshot` from `inspectUnownedConfigState` back as `expected`. The
 * directory must still match that snapshot at write time: an added, removed, or type-changed entry
 * invalidates it. Existing unknown names, symlinks, directories and lock artifacts are never
 * claimed and stay untouched; content-only changes are outside the snapshot guarantee. Claimed
 * names are left in place and reported as residual paths by the next `ocx uninstall`, because a
 * directory's contents were never shown to the user. Existing ownership metadata, a tombstoned
 * manifest, a pre-existing ownership lock, or a directory with no recognizable OpenCodex file
 * refuses untouched.
 *
 * This writes the owner marker first (exclusive hard link, so it cannot replace another owner)
 * and the manifest second, also with an exclusive hard link so a concurrent writer's manifest is
 * never replaced. A crash after the owner and before the manifest leaves only a marker that a
 * rerun can complete; it is never a complete ownership pair, so uninstall cannot use it. The
 * owner marker is never rolled back: deleting it would race a concurrent repair that completed
 * the manifest, and an owner-only marker is already safe and recoverable.
 * Re-running the same repair recomputes the recognized list from disk.
 */
export function repairUnownedConfigState(
  configDir: string,
  options: { expected?: UnownedRepairExpectation } = {},
): UnownedConfigRepairResult {
  let root: string;
  try {
    root = canonicalRoot(configDir);
  } catch {
    return { status: "refused", reason: "the config directory does not exist" };
  }
  const inspection = inspectUnownedConfigState(configDir);
  if (inspection.status === "already-owned") return { status: "already-owned" };
  if (inspection.status === "refused") return { status: "refused", reason: inspection.reason };
  if (options.expected === undefined) {
    return { status: "refused", reason: "an explicitly reviewed file list is required" };
  }
  const entries = inspection.entries;
  const files = entries.map(entry => entry.name);
  const expected = [...options.expected.files].sort();
  if (
    options.expected.snapshot !== inspection.snapshot
    || expected.length !== files.length
    || expected.some((name, index) => name !== files[index])
  ) {
    return { status: "refused", reason: "the config directory changed while confirming; nothing was written" };
  }
  // Re-read immediately before the first metadata write so a change between the caller's
  // inspection and this call also refuses, including unknown names the manifest never lists.
  const beforeWrite = inspectUnownedConfigState(configDir);
  if (beforeWrite.status !== "unowned" || beforeWrite.snapshot !== inspection.snapshot) {
    return { status: "refused", reason: "the config directory changed while confirming; nothing was written" };
  }
  for (const entry of entries) {
    if (!isRepairableUnownedFile(join(configDir, entry.name))) {
      return { status: "refused", reason: "the config directory changed while confirming; nothing was written" };
    }
  }
  const left = inspection.ignored;
  const ownerPath = join(configDir, CONFIG_OWNER_FILE);
  const manifestPath = join(configDir, CONFIG_UNINSTALL_MANIFEST);
  const ownerTemp = `${ownerPath}.${process.pid}.${randomUUID()}.tmp`;
  const manifestTemp = `${manifestPath}.${process.pid}.${randomUUID()}.tmp`;
  const fileOnlyPath = fileOnlyManifestPath(configDir);
  const fileOnlyTemp = `${fileOnlyPath}.${process.pid}.${randomUUID()}.tmp`;
  const incompletePair = loadIncompleteRepairPair(configDir);
  const completingRepair = incompletePair !== null;
  const assertSnapshot = (transientNames: ReadonlySet<string>, reason: string) => {
    try {
      if (inspectedUnownedEntries(configDir, transientNames).snapshot !== inspection.snapshot) {
        return { status: "refused" as const, reason };
      }
    } catch {
      return { status: "refused" as const, reason };
    }
    return null;
  };
  let owner: ConfigOwner;
  const ownerAlreadyExists = entryExists(ownerPath);
  if (ownerAlreadyExists && entryExists(manifestPath) && !completingRepair) {
    // A concurrent repair won between inspection and writing. Its pair is fine.
    return ownershipStatusForRepair(configDir)
      ?? { status: "refused", reason: "ownership metadata is incomplete or invalid; it will not be replaced" };
  }
  if (completingRepair) {
    // The owner and manifest were written by an interrupted repair. Reuse that owner; publication
    // below replaces the manifest only after the snapshot still matches.
    owner = incompletePair.owner;
  }
  if (ownerAlreadyExists) {
    try {
      const existing = readBoundedJson(ownerPath);
      if (!isOwner(existing) || !samePath(existing.root, root)) {
        return { status: "refused", reason: "ownership metadata is invalid; it will not be replaced" };
      }
      owner = existing;
    } catch {
      return { status: "refused", reason: "ownership metadata is invalid; it will not be replaced" };
    }
  } else {
    owner = { version: 1, ownerId: randomUUID(), root };
    try {
      writeFileSync(ownerTemp, `${JSON.stringify(owner, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
      // The hook runs first so a test can simulate a change in the publication window.
      ownerWriteHookForTests?.();
      // Revalidate immediately before publishing the owner. Owner and manifest names are
      // excluded from this snapshot, and only this attempt's temp name is ignored.
      const changed = assertSnapshot(new Set([basename(ownerTemp)]), "the config directory changed while confirming; nothing was written");
      if (changed) return changed;
      // Hard-link publish: atomic and fails if another repair or a normal creation won.
      linkSync(ownerTemp, ownerPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        return ownershipStatusForRepair(configDir) ?? { status: "refused", reason: "ownership metadata could not be written" };
      }
      return { status: "refused", reason: "ownership metadata could not be written" };
    } finally {
      try { unlinkSync(ownerTemp); } catch { /* best effort */ }
    }
  }
  // File-only repair entries live in the sidecar. The v1 manifest deliberately omits them:
  // an older build must never treat a reviewed regular file as permission to recurse.
  const manifest: ConfigUninstallManifest = { ...owner, paths: [] };
  const ignoredTop = [...new Set(left.map(name => name.split("/")[0] ?? name).filter(Boolean))].sort();
  const fileOnlyManifest: FileOnlyManifest = {
    version: 1,
    ownerId: owner.ownerId,
    root: owner.root,
    paths: [...files].sort(),
    ignored: ignoredTop,
  };
  try {
    // Revalidate after the owner marker exists. It is excluded by name, so a new unknown
    // entry still refuses. A failure here leaves the recoverable owner-only marker.
    // The hook runs first so a test can simulate a change in the publication window.
    manifestWriteHookForTests?.();
    const changed = assertSnapshot(
      new Set([basename(ownerTemp), basename(manifestTemp), basename(fileOnlyTemp)]),
      "the config directory changed while confirming; a recoverable owner marker was left and a new preview is required",
    );
    if (changed) return changed;
    // Publish the manifest without replacing any existing file: a concurrent repair
    // may have completed it, and normal registration may have created metadata at the
    // same time. A rename-based write would silently replace either one.
    try {
      if (existsSync(manifestPath)) {
        // Only the interrupted-repair empty manifest (same owner/root, no sidecar) may already
        // exist here. Any other existing manifest means a concurrent writer won or uninstall started.
        let existingManifest: unknown;
        try {
          existingManifest = readBoundedJsonSized(manifestPath, TOMBSTONED_MANIFEST_MAX_BYTES).value;
        } catch {
          return { status: "refused", reason: "ownership metadata is incomplete or invalid; it will not be replaced" };
        }
        const sidecarState = fileOnlyManifestState(configDir, owner);
        const resumable = isManifest(existingManifest)
          && existingManifest.uninstallStartedAt === undefined
          && existingManifest.ownerId === owner.ownerId
          && samePath(existingManifest.root, owner.root)
          && existingManifest.paths.length === 0
          && !sidecarState.present;
        if (!resumable) {
          const concurrent = ownershipStatusForRepair(configDir);
          return concurrent ?? { status: "refused", reason: "ownership metadata is incomplete or invalid; it will not be replaced" };
        }
        writeFileSync(fileOnlyTemp, `${JSON.stringify(fileOnlyManifest, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
        linkSync(fileOnlyTemp, fileOnlyPath);
      } else {
        writeFileSync(manifestTemp, serializeManifest(manifest), { encoding: "utf8", flag: "wx", mode: 0o600 });
        // The manifest no longer holds file-only paths, so a crash between these writes leaves a
        // safe owner-plus-empty-manifest pair that a rerun can complete.
        linkSync(manifestTemp, manifestPath);
        const sidecarState = fileOnlyManifestState(configDir, owner);
        if (!sidecarState.present) {
          writeFileSync(fileOnlyTemp, `${JSON.stringify(fileOnlyManifest, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
          linkSync(fileOnlyTemp, fileOnlyPath);
        } else if (sidecarState.paths === null) {
          return { status: "refused", reason: "ownership metadata is incomplete or invalid; it will not be replaced" };
        }
      }
    } finally {
      try { unlinkSync(manifestTemp); } catch { /* best effort */ }
      try { unlinkSync(fileOnlyTemp); } catch { /* best effort */ }
    }
  } catch (error) {
    // Keep an owner-only marker: it is evidence for the next inspection and cannot authorize
    // uninstall. Removing it could race a concurrent repair that just published its manifest.
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      const concurrent = ownershipStatusForRepair(configDir);
      if (concurrent) return concurrent;
    }
    return { status: "refused", reason: "ownership metadata could not be written" };
  }
  ownershipCache.delete(ownershipCacheKey(configDir));
  lockedManifestIdentity.delete(ownershipCacheKey(configDir));
  return { status: "repaired", claimed: files, left };
}

/**
 * Remove the lock's SQLite sidecars once released. SQLite deletes the journal its own transaction
 * created when that transaction ends, and the lock never writes data, so a sidecar this module left
 * is empty. A sidecar name holding data, or a link, is not provably ours: it stays and uninstall
 * reports it.
 */
function removeEmptyLockSidecars(configDir: string): void {
  for (const suffix of OWNERSHIP_LOCK_SIDECARS) {
    const path = join(configDir, `${CONFIG_OWNERSHIP_LOCK}${suffix}`);
    try {
      const entry = lstatSync(path);
      if (entry.isFile() && !entry.isSymbolicLink() && entry.nlink === 1 && entry.size === 0) unlinkSync(path);
    } catch { /* absent, or uninstall reports it */ }
  }
}

/** Initialize only an empty or already-owned root; do not claim a candidate path. */
export function initializeConfigOwnership(configDir: string): boolean {
  const cacheKey = ownershipCacheKey(configDir);
  if (!existsSync(configDir)) {
    ownershipCache.delete(cacheKey);
    expiredCreationWait.delete(cacheKey);
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
  }
  let ownership = ownershipCache.get(cacheKey);
  if (ownership === undefined || ownership === null) {
    // A previously unowned home can enter creation later; use the same bounded publication wait,
    // but spend it at most once per unchanged metadata pair. A manifest left without a valid
    // owner marker — a stopped creation, or a corrupt marker — is not a creation still in
    // progress, and registrations run on the request path: charging each of them the full wait
    // stalls every request to that home. Either file changing re-arms a single wait.
    const observed = creationWaitIdentity(configDir);
    if (observed !== null && expiredCreationWait.get(cacheKey) === observed) {
      // A spent wait suppresses only the wait itself, never the reload: the identity it keeps
      // may already name a completed pair. One plain load stays cheap for an unchanged invalid
      // pair and lets a valid one register instead of sticking unowned.
      ownership = loadOwnership(configDir);
      if (ownership !== null) expiredCreationWait.delete(cacheKey);
    } else {
      ownership = loadOrCreateOwnership(configDir);
      const current = creationWaitIdentity(configDir);
      // Record only the identity the wait actually ran out on: unchanged across it, so its last
      // failed read describes the same state. A pair that changed during the wait, including one
      // that completed just after that read, spends its own wait on the next registration.
      if (ownership === null && current !== null && current === observed) expiredCreationWait.set(cacheKey, current);
      else expiredCreationWait.delete(cacheKey);
    }
    ownershipCache.set(cacheKey, ownership);
  }
  return ownership !== null;
}

/**
 * The metadata of an uninstall that stopped after deleting the owner marker: a valid, tombstoned
 * manifest for this root and no owner marker. Uninstall deletes the owner marker first and the
 * manifest last, so this state carries the owner id, the root and the exact snapshot. Creation
 * writes an untombstoned manifest first, so it never looks like this.
 */
function tombstonedManifestWithoutOwner(configDir: string): { owner: ConfigOwner; manifest: ConfigUninstallManifest } | null {
  if (existsSync(join(configDir, CONFIG_OWNER_FILE))) return null;
  const path = join(configDir, CONFIG_UNINSTALL_MANIFEST);
  if (!existsSync(path)) return null;
  try {
    const manifest = readBoundedJsonSized(path, TOMBSTONED_MANIFEST_MAX_BYTES).value;
    if (!isManifest(manifest) || manifest.uninstallStartedAt === undefined || !samePath(manifest.root, canonicalRoot(configDir))) return null;
    return { owner: { version: 1, ownerId: manifest.ownerId, root: manifest.root }, manifest };
  } catch {
    return null;
  }
}

/** Ownership for uninstall: the usual pair, or the tombstoned manifest a stopped uninstall left. */
function loadOwnershipForUninstall(configDir: string): { owner: ConfigOwner; manifest: ConfigUninstallManifest } | null {
  return loadOwnership(configDir) ?? tombstonedManifestWithoutOwner(configDir);
}

/** How long an uncached or unowned registration waits for another process creating the same home. */
const CONCURRENT_CREATION_WAIT_MS = 100;

/**
 * Load the ownership metadata, or create it in an empty root. Two processes can start on the same
 * absent home: the loser of the exclusive manifest write, or one that sees the manifest before the
 * complete owner marker (creation writes them in that order), waits briefly and loads the winner's metadata
 * instead of caching the home as unowned for the rest of its life.
 */
function loadOrCreateOwnership(configDir: string): { owner: ConfigOwner; manifest: ConfigUninstallManifest } | null {
  const deadline = Date.now() + CONCURRENT_CREATION_WAIT_MS;
  for (;;) {
    const loaded = loadOwnership(configDir);
    if (loaded) return loaded;
    try {
      const created = createOwnership(configDir);
      if (created) return created;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    // Exclusive create publishes the owner file name before its JSON bytes are complete.
    // Only a valid matching pair proves ownership; file presence alone must not end this wait.
    const creating = existsSync(join(configDir, CONFIG_UNINSTALL_MANIFEST))
      && !tombstonedManifestWithoutOwner(configDir);
    if (!creating || Date.now() >= deadline) return loadOwnership(configDir);
    Bun.sleepSync(5);
  }
}

type RecordOutcome = {
  ownership: { owner: ConfigOwner; manifest: ConfigUninstallManifest };
  recorded: boolean;
  identity: string | undefined;
};

/** What a registration did: recorded the path, found no ownership to record it in, or found the manifest full. */
export type OwnedPathRegistration = "recorded" | "unowned" | "full";

export function recordOwnedConfigPath(configDir: string, candidatePath: string): boolean {
  return registerOwnedConfigPath(configDir, candidatePath) === "recorded";
}

/**
 * Read-only: whether the manifest lists `candidatePath` or one of its ancestors ("listed"), lists
 * neither ("unlisted"), or the home has no ownership metadata ("unowned"). Writes nothing; throws
 * {@link ConfigUninstallInProgressError} under an uninstall tombstone, as a registration would.
 */
export function configPathOwnership(configDir: string, candidatePath: string): "listed" | "unlisted" | "unowned" {
  const current = loadOwnership(configDir) ?? tombstonedManifestWithoutOwner(configDir);
  if (!current) return "unowned";
  if (current.manifest.uninstallStartedAt !== undefined && teardownDepth === 0) throw new ConfigUninstallInProgressError();
  const parts = manifestRelativePath(configDir, candidatePath)?.split("/") ?? [];
  if (parts.some((_, index) => current.manifest.paths.includes(parts.slice(0, index + 1).join("/")))) return "listed";
  const fileOnly = fileOnlyPaths(configDir, current.owner);
  return fileOnly?.some(path => parts.some((_, index) => path === parts.slice(0, index + 1).join("/"))) ? "listed" : "unlisted";
}

/** Read-only: every path the manifest lists inside the home, absolute. Empty without readable ownership metadata. */
export function listOwnedConfigPaths(configDir: string): string[] {
  try {
    const current = loadOwnership(configDir);
    if (!current) return [];
    const sidecar = fileOnlyPaths(configDir, current.owner) ?? [];
    return [...new Set([...current.manifest.paths, ...sidecar])]
      .map(rel => join(configDir, ...rel.split("/")))
      .filter(path => manifestRelativePath(configDir, path) !== null);
  }
  catch { return []; }
}

function entryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * {@link recordOwnedConfigPath} with the reason a path was not recorded, for callers that must tell
 * an unowned home (keep working as before) from an owned home whose manifest is full (whatever they
 * create there survives uninstall).
 */
export type ExpectedOwnershipIdentity = {
  rootIdentity: RootIdentity;
  ownerId: string;
};

/**
 * Read the current valid owner identity without creating anything. Null when the home is
 * unowned, invalid, or has an uninstall tombstone.
 */
export function readOwnedConfigIdentity(configDir: string): ExpectedOwnershipIdentity | null {
  try {
    const current = loadOwnership(configDir);
    if (!current || current.manifest.uninstallStartedAt !== undefined) return null;
    const root = canonicalRoot(configDir);
    return { rootIdentity: rootIdentity(root), ownerId: current.owner.ownerId };
  } catch {
    return null;
  }
}

function sameExpectedIdentity(configDir: string, expected: ExpectedOwnershipIdentity): boolean {
  try {
    if (!canonicalRootUnchanged(canonicalRoot(configDir), expected.rootIdentity)) return false;
    const manifest = readBoundedJsonSized(join(configDir, CONFIG_UNINSTALL_MANIFEST), TOMBSTONED_MANIFEST_MAX_BYTES).value;
    const owner = readBoundedJson(join(configDir, CONFIG_OWNER_FILE));
    if (!(isOwner(owner) && owner.ownerId === expected.ownerId && isManifest(manifest) && manifest.ownerId === expected.ownerId)) return false;
    // An interrupted repair is not active ownership and must not be adopted by ordinary writers.
    if (manifest.uninstallStartedAt === undefined && incompleteRepair(configDir, { owner, manifest })) return false;
    return true;
  } catch {
    return false;
  }
}

export function registerOwnedConfigPath(
  configDir: string,
  candidatePath: string,
  expected?: ExpectedOwnershipIdentity,
  options: { fileOnly?: boolean } = {},
): OwnedPathRegistration {
  const rel = manifestRelativePath(configDir, candidatePath);
  if (!rel) return "unowned";
  if (expected !== undefined && !sameExpectedIdentity(configDir, expected)) return "unowned";
  const cacheKey = ownershipCacheKey(configDir);
  // Without an expected identity, preserve the original behavior: initialize only an empty or
  // already-owned home. With an expected identity, never create anything on this path.
  if (expected === undefined && initializeConfigOwnership(configDir)) {
    const ownership = ownershipCache.get(cacheKey);
    if (!ownership) return "unowned";
    if (!options.fileOnly && ownership.manifest.paths.includes(rel)) {
      const seen = lockedManifestIdentity.get(cacheKey);
      if (seen !== undefined && seen === manifestIdentity(configDir)) return "recorded";
    }
  } else if (expected === undefined && !tombstonedManifestWithoutOwner(configDir)) {
    return "unowned";
  } else if (expected === undefined && teardownDepth === 0) {
    // Between uninstall's two final unlinks only the tombstoned manifest remains. That is an
    // uninstall finishing (or stopped there), not an unowned home.
    throw new ConfigUninstallInProgressError();
  }
  // Read-modify-write against the manifest on disk, never the cache: another process may have
  // recorded paths or started an uninstall since this one cached it (#8093).
  let locked: { value: RecordOutcome | null } | undefined;
  try {
    locked = withOwnershipLock(configDir, (): RecordOutcome | null => {
      let current = loadOwnership(configDir);
      if (!current) {
        // A process that cached the ownership before uninstall deleted the owner marker lands here.
        const stopped = tombstonedManifestWithoutOwner(configDir);
        if (!stopped) return null;
        if (teardownDepth === 0) throw new ConfigUninstallInProgressError();
        current = stopped;
      }
      const tombstoned = current.manifest.uninstallStartedAt !== undefined;
      if (tombstoned && teardownDepth === 0) throw new ConfigUninstallInProgressError();
      if (expected !== undefined && !sameExpectedIdentity(configDir, expected)) return null;
      if (!tombstoned && incompleteRepair(configDir, current) && teardownDepth === 0) return null;
      if (!options.fileOnly && current.manifest.paths.includes(rel)) {
        return { ownership: current, recorded: true, identity: manifestIdentity(configDir) };
      }
      // Under a tombstone only this process's own uninstall rerun registers: it records a path it is
      // about to create, so its remover takes that path too, and never adopts an existing entry the
      // snapshot does not list (with or without the owner marker).
      const targetPath = join(configDir, ...rel.split("/"));
      if (tombstoned && entryExists(targetPath)) return null;

      // File-only paths live in the sidecar, never in the manifest, so an older build cannot
      // mistake a reviewed regular file for permission to recurse. Remove a legacy manifest
      // entry first: a crash between the two writes leaves the file unclaimed, not recursively
      // owned. The sidecar is written second.
      const existingFileOnlyState = fileOnlyManifestState(configDir, current.owner);
      if (existingFileOnlyState.present && existingFileOnlyState.paths === null) {
        throw new ConfigOwnershipLockError("file-only ownership metadata is invalid or belongs to another home");
      }
      const listedAsFileOnly = existingFileOnlyState.present && (existingFileOnlyState.paths ?? []).includes(rel);
      // A repaired home records reviewed regular files in a sidecar and may intentionally leave
      // existing directories/symlinks unclaimed. Never turn that into recursive uninstall authority.
      if (existingFileOnlyState.present && !listedAsFileOnly && !current.manifest.paths.includes(rel)) {
        const sidecar = readFileOnlyManifest(configDir, current.owner);
        const top = rel.split("/")[0] ?? rel;
        const ignored = sidecar?.ignored;
        const explicitlyIgnored = Array.isArray(ignored) && ignored.includes(top);
        const legacyRepaired = sidecar != null && ignored === undefined && current.manifest.paths.length === 0;
        if (explicitlyIgnored || legacyRepaired) {
          let isDirOrSymlink = false;
          try {
            const st = lstatSync(targetPath);
            isDirOrSymlink = st.isDirectory() || st.isSymbolicLink();
          } catch {
            // Missing path.
          }
          // Never claim an existing ignored/legacy directory or symlink recursively.
          if (isDirOrSymlink) {
            return null;
          }
          // For explicitly-ignored names (left unclaimed by repair), refuse recursive registration.
          // The name was excluded from repair review and must not gain uninstall authority over a
          // directory tree. File-only registration is safe because uninstall never recurses for it.
          if (explicitlyIgnored && !options.fileOnly) {
            return null;
          }
          // Legacy repaired sidecar (no ignored field): only block existing dirs/symlinks above;
          // allow normal registrations for regular files/absent paths to avoid breaking homes.
        }
      }
      const nextPaths = options.fileOnly || listedAsFileOnly
        ? current.manifest.paths.filter(path => path !== rel)
        : current.manifest.paths.includes(rel)
          ? current.manifest.paths
          : [...current.manifest.paths, rel].sort();
      const manifest = { ...current.manifest, paths: nextPaths };
      const bytes = Buffer.byteLength(serializeManifest(manifest));
      const withinCaps = manifest.paths.length <= MANIFEST_MAX_PATHS && bytes + TOMBSTONE_RESERVE_BYTES <= METADATA_MAX_BYTES;
      const withinRecovery = tombstoned && (INITIAL_OWNED_PATHS as readonly string[]).includes(rel)
        && manifest.paths.length <= MANIFEST_MAX_PATHS + RECOVERY_RESERVE_PATHS && bytes <= TOMBSTONED_MANIFEST_MAX_BYTES;
      if (!withinCaps && !withinRecovery) {
        return { ownership: current, recorded: false, identity: manifestIdentity(configDir) };
      }
      const manifestChanged = manifest.paths.length !== current.manifest.paths.length
        || manifest.paths.some((path, index) => path !== current.manifest.paths[index]);
      if (manifestChanged) writeManifest(configDir, manifest);
      if (options.fileOnly) {
        const sidecarState = fileOnlyManifestState(configDir, current.owner);
        if (sidecarState.present && sidecarState.paths === null) {
          throw new ConfigOwnershipLockError("file-only ownership metadata is invalid or belongs to another home");
        }
        const existingSidecar = sidecarState.present ? readFileOnlyManifest(configDir, current.owner) : null;
        const existing = existingSidecar?.paths ?? [];
        if (!existing.includes(rel)) {
          const fileOnly: FileOnlyManifest = {
            version: 1,
            ownerId: current.owner.ownerId,
            root: current.owner.root,
            paths: [...existing, rel].sort(),
            ...(existingSidecar?.ignored !== undefined ? { ignored: existingSidecar.ignored } : {}),
          };
          const path = fileOnlyManifestPath(configDir);
          const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
          writeFileSync(temp, `${JSON.stringify(fileOnly, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
          try {
            renameAtomicFile(temp, path, undefined, "config-ownership");
          } catch (error) {
            try { unlinkSync(temp); } catch { /* best effort */ }
            throw error;
          }
        }
      }
      if (expected !== undefined && !sameExpectedIdentity(configDir, expected)) return null;
      return { ownership: { owner: current.owner, manifest }, recorded: true, identity: manifestIdentity(configDir) };
    });
  } catch (error) {
    if (!(error instanceof ConfigOwnershipLockError)) throw error;
    // A busy lock blocks nothing for a path the manifest already lists. The manifest is replaced
    // atomically, so an unlocked read is a consistent version: accept the path unless that version
    // carries an uninstall tombstone. Only a new path needs the lock, and it still fails here.
    const current = loadOwnership(configDir) ?? tombstonedManifestWithoutOwner(configDir);
    if (current?.manifest.uninstallStartedAt !== undefined && teardownDepth === 0) throw new ConfigUninstallInProgressError();
    if (expected !== undefined && !sameExpectedIdentity(configDir, expected)) {
      throw new ConfigOwnershipLockError("config ownership changed while the lock was busy", { cause: error });
    }
    if (options.fileOnly) {
      const fileOnly = current ? fileOnlyPaths(configDir, current.owner) : null;
      if (fileOnly?.includes(rel)) return "recorded";
      throw error;
    }
    if (current?.manifest.paths.includes(rel)) return "recorded";
    throw error;
  }
  if (!locked?.value) {
    ownershipCache.delete(cacheKey);
    lockedManifestIdentity.delete(cacheKey);
    return "unowned";
  }
  // A tombstoned manifest is never cached or remembered for the fast path: only the teardown scope
  // may register under it, and once that scope ends every call must see the tombstone again.
  if (locked.value.ownership.manifest.uninstallStartedAt !== undefined) {
    ownershipCache.delete(cacheKey);
    lockedManifestIdentity.delete(cacheKey);
  } else {
    ownershipCache.set(cacheKey, locked.value.ownership);
    if (locked.value.identity === undefined) lockedManifestIdentity.delete(cacheKey);
    else lockedManifestIdentity.set(cacheKey, locked.value.identity);
  }
  if (!locked.value.recorded && !warnedFullManifest.has(cacheKey)) {
    warnedFullManifest.add(cacheKey);
    // Uninstall still reports such a file as a residual path; it just cannot remove it.
    console.warn("[opencodex] The config ownership manifest is full; new files will not be removed by uninstall.");
  }
  return locked.value.recorded ? "recorded" : "full";
}

/**
 * What a finished uninstall can leave when a lock file could not be unlinked (Windows keeps a file
 * another process holds open): nothing but this module's lock files. Without ownership metadata
 * nothing proves where such a name came from, so only files that hold no data qualify: the lock is
 * a SQLite transaction that never writes, so its file and any sidecar stay empty. The main lock file
 * must be among them, and each one is a single-link regular file. Anything else is refused untouched.
 */
function onlyOwnershipLockFilesRemain(configDir: string): boolean {
  const names = readdirSync(configDir);
  const lockNames = new Set([CONFIG_OWNERSHIP_LOCK, ...OWNERSHIP_LOCK_SIDECARS.map(suffix => `${CONFIG_OWNERSHIP_LOCK}${suffix}`)]);
  return names.includes(CONFIG_OWNERSHIP_LOCK) && names.every(name => {
    if (!lockNames.has(name)) return false;
    const entry = lstatSync(join(configDir, name));
    return entry.isFile() && !entry.isSymbolicLink() && entry.nlink === 1 && entry.size === 0;
  });
}

/** Remove leftover lock files only if no other process holds the lock (an uninstall still finishing). */
function removeIdleLockFiles(configDir: string): "removed" | "busy" {
  const path = join(configDir, CONFIG_OWNERSHIP_LOCK);
  const before = fileIdentity(path);
  const database = new Database(path, { create: false, readwrite: true });
  try {
    acquireImmediate(database);
  } catch (error) {
    try { database.close(); } catch { /* acquisition already failed */ }
    if (error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === "SQLITE_BUSY") return "busy";
    throw error;
  }
  let same: boolean;
  try {
    same = !lockFileChanged(path, before);
  } finally {
    try { database.exec("ROLLBACK"); } catch { /* close releases it */ }
    database.close();
  }
  // Taking the lock proved no process holds it. The files are checked again only after release,
  // because while held SQLite keeps this transaction's own rollback journal beside the lock file and
  // deletes it when the transaction ends. Nothing else takes the lock in between: without ownership
  // metadata no registration locks this root, creation never claims a nonempty one, and a second run
  // of this cleanup removes the same files.
  if (!same || !onlyOwnershipLockFilesRemain(configDir)) return "busy";
  if (!unlinkLockFile(path, before)) throw new Error("the ownership lock file could not be removed");
  removeEmptyLockSidecars(configDir);
  return "removed";
}

/** Whether an unusable ownership pair is absent altogether or present but not valid for this root. */
function ownershipMetadataPresence(configDir: string): "missing" | "invalid" {
  return entryExists(join(configDir, CONFIG_OWNER_FILE))
    || entryExists(join(configDir, CONFIG_UNINSTALL_MANIFEST))
    || entryExists(fileOnlyManifestPath(configDir))
    ? "invalid"
    : "missing";
}

/** The elevated-run check; null when the run is not elevated. */
function privilegeCheck(configDir: string): { refusal: string | null } | null {
  if (!uninstallRunsElevated()) return null;
  return { refusal: elevatedRemovalRefusal(configDir) };
}

/**
 * Read-only check `ocx uninstall` runs before its first teardown step: the reason an elevated run
 * must not touch this home, or null. The remover repeats it before taking the lock.
 */
export function uninstallPrivilegeRefusal(configDir: string): string | null {
  return privilegeCheck(configDir)?.refusal ?? null;
}

export function removeOwnedConfigState(configDir: string): ConfigRemovalResult {
  ownershipCache.delete(ownershipCacheKey(configDir));
  lockedManifestIdentity.delete(ownershipCacheKey(configDir));
  if (!existsSync(configDir)) return { status: "absent", residualPaths: [] };
  const root = lstatSync(configDir);
  if (!root.isDirectory() || root.isSymbolicLink()) {
    return {
      status: "refused",
      reason: "config ownership root is not a real directory",
      residualPaths: [configDir],
    };
  }
  // Everything below works on the canonical root, resolved once here, so no later step goes back
  // through the spelling the caller passed. Residual paths are reported in that spelling.
  let canonical: string;
  let identity: RootIdentity;
  try {
    canonical = canonicalRoot(configDir);
    identity = rootIdentity(canonical);
  } catch {
    return { status: "refused", reason: "config ownership root is not a real directory", residualPaths: [configDir] };
  }
  const result = removeCanonicalOwnedConfigState(canonical, identity);
  return { ...result, residualPaths: result.residualPaths.map(path => callerSpelling(path, canonical, configDir)) };
}

function callerSpelling(path: string, canonical: string, configDir: string): string {
  if (path === canonical) return configDir;
  const rel = relative(canonical, path);
  return rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? join(configDir, rel) : path;
}

function removeCanonicalOwnedConfigState(configDir: string, identity: RootIdentity): ConfigRemovalResult {
  // `configDir` is the canonical root resolved once by the caller, and `identity` the directory it
  // named then. It is never resolved again: each step below that acts on it first confirms it is still
  // that directory, a real one resolving to itself. A change before anything is written is refused;
  // one found later ends the run partial, and the tombstone lets a rerun finish.
  const rootChanged: ConfigRemovalResult = {
    status: "refused",
    reason: "the config directory changed while uninstall ran; run 'ocx uninstall' again",
    residualPaths: [configDir],
  };
  const rootMoved: ConfigRemovalResult = {
    status: "partial",
    reason: "the config directory changed while uninstall ran; run 'ocx uninstall' again",
    residualPaths: [configDir],
  };
  ownershipCache.delete(ownershipCacheKey(configDir));
  lockedManifestIdentity.delete(ownershipCacheKey(configDir));
  // Before the lock exists or anything is written, so a refused elevated run changes nothing.
  const privilege = privilegeCheck(configDir);
  if (privilege?.refusal) return { status: "refused", reason: privilege.refusal, residualPaths: [configDir] };
  if (!canonicalRootUnchanged(configDir, identity)) return rootChanged;
  if (!loadOwnershipForUninstall(configDir)) {
    // A finished uninstall whose lock file could not be unlinked (Windows keeps a file another
    // process holds open) leaves only lock files. They are removed once no process holds the lock.
    if (onlyOwnershipLockFilesRemain(configDir)) {
      try {
        if (removeIdleLockFiles(configDir) === "busy") {
          return { status: "refused", reason: "another opencodex process holds the ownership lock; retry shortly", residualPaths: [configDir] };
        }
        rmdirSync(configDir);
        return { status: "removed", residualPaths: [] };
      } catch (error) {
        return {
          status: "partial",
          reason: `could not remove the ownership lock: ${error instanceof Error ? error.message : String(error)}`,
          residualPaths: readdirSync(configDir).map(name => join(configDir, name)),
        };
      }
    }
    return {
      status: "refused",
      reason: unownedConfigRefusal(configDir, ownershipMetadataPresence(configDir)),
      residualPaths: [configDir],
    };
  }

  // One lock hold covers the whole run: validate, tombstone, snapshot, remove the snapshot, delete
  // the owner marker and then the manifest. While it is held no other process can record a path (a
  // listed path read without the lock sees the tombstone and refuses, a new path needs the lock),
  // and a second uninstall is refused as busy, so nothing can be recorded or recreated behind this
  // run. A run interrupted at any point leaves the tombstoned manifest, which carries the owner id,
  // the root and the exact snapshot, so a rerun finishes from it.
  let outcome: ConfigRemovalResult;
  try {
    const locked = withOwnershipLock(configDir, (): ConfigRemovalResult => {
      const ownership = loadOwnershipForUninstall(configDir);
      if (!ownership) {
        return { status: "refused", reason: "config ownership metadata is missing or invalid", residualPaths: [configDir] };
      }
      for (const rel of ownership.manifest.paths) {
        if (manifestRelativePath(configDir, join(configDir, ...rel.split("/"))) !== rel) {
          return { status: "refused", reason: "config ownership manifest contains an unsafe path", residualPaths: [configDir] };
        }
      }
      const fileOnlyState = fileOnlyManifestState(configDir, ownership.owner);
      if (fileOnlyState.present && fileOnlyState.paths === null) {
        return {
          status: "refused",
          reason: "file-only ownership metadata is invalid or belongs to another home",
          residualPaths: [configDir],
        };
      }
      // Checked again under the lock and before the tombstone: the manifest, ownership, modes and the
      // tree may all have changed since the unlocked check.
      const lockedRefusal = privilege ? elevatedRemovalRefusal(configDir) : null;
      if (lockedRefusal) return { status: "refused", reason: lockedRefusal, residualPaths: [configDir] };
      if (!canonicalRootUnchanged(configDir, identity)) return rootChanged;
      if (ownership.manifest.uninstallStartedAt === undefined) {
        writeManifest(configDir, { ...ownership.manifest, uninstallStartedAt: Date.now() });
      }
      if (!canonicalRootUnchanged(configDir, identity)) return rootMoved;
      removeAbandonedMetadataTemps(configDir, ownership.owner);
      const rootPath = configDir;
      const elevatedUid = process.platform !== "win32" && uninstallRunsElevated() ? process.geteuid?.() : undefined;
      const fileOnly = fileOnlyState.present ? fileOnlyState.paths : [];
      if (fileOnly === null) {
        return {
          status: "refused",
          reason: "file-only ownership metadata is invalid or belongs to another home",
          residualPaths: [configDir],
        };
      }
      const fileOnlySet = new Set(fileOnly);
      const removalPaths = [...new Set([...ownership.manifest.paths, ...fileOnly])].sort();
      for (const rel of removalPaths) {
        const parts = rel.split("/");
        const path = join(configDir, ...parts);
        try {
          // lstat-based: a listed symlink whose target is gone is still ours to unlink, and a link on
          // the way to an entry is reported rather than read as absence.
          if (ownedEntryPresent(rootPath, parts)) {
            removeOwnedEntry(rootPath, parts, { elevatedUid, rootIdentity: identity, fileOnly: fileOnlySet.has(rel) });
          }
        } catch (error) {
          return {
            status: "partial",
            reason: `could not remove owned path ${rel}: ${error instanceof Error ? error.message : String(error)}`,
            residualPaths: [path],
          };
        }
      }
      uninstallStepHookForTests?.("snapshot-removed");
      if (!canonicalRootUnchanged(configDir, identity)) return rootMoved;
      try {
        // Owner marker first, sidecar second, manifest last: the tombstoned manifest stays as the
        // recovery record until sidecar cleanup is complete.
        try { unlinkSync(join(configDir, CONFIG_OWNER_FILE)); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        uninstallStepHookForTests?.("owner-deleted");
        try { unlinkSync(fileOnlyManifestPath(configDir)); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        unlinkSync(join(configDir, CONFIG_UNINSTALL_MANIFEST));
      } catch (error) {
        return {
          status: "partial",
          reason: `could not remove ownership metadata: ${error instanceof Error ? error.message : String(error)}`,
          residualPaths: readdirSync(configDir).map(name => join(configDir, name)),
        };
      }
      return { status: "removed", residualPaths: [] };
    });
    outcome = locked?.value
      ?? { status: "refused", reason: "config ownership metadata is missing or invalid", residualPaths: [configDir] };
  } catch (error) {
    outcome = {
      status: "refused",
      reason: `could not lock the ownership manifest: ${error instanceof Error ? error.message : String(error)}`,
      residualPaths: [configDir],
    };
  }
  if (outcome.status !== "removed") return outcome;
  if (!canonicalRootUnchanged(configDir, identity)) return rootMoved;
  // The lock holder retired its own lock file on release; one that remains (Windows) is reported.
  const residualPaths = readdirSync(configDir).map(name => join(configDir, name));
  if (residualPaths.length > 0) {
    return {
      status: "partial",
      reason: "unowned files remain in the config directory",
      residualPaths,
    };
  }
  try {
    rmdirSync(configDir);
  } catch (error) {
    return {
      status: "partial",
      reason: `could not remove the empty config directory: ${error instanceof Error ? error.message : String(error)}`,
      residualPaths: [configDir],
    };
  }
  return { status: "removed", residualPaths: [] };
}
