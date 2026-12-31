/**
 * Pure Node state restore for a completed update snapshot.
 *
 * Restoration is deliberately conservative. It validates every snapshot entry before
 * publishing the first target file, preserves a differing live file inside the attempt,
 * and records a durable fence so a later invocation can resume idempotently.
 */
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { homedir } from "node:os";

import { readDirectoryIdentities } from "./directory-identity.mjs";
import { PRE_CONTRACT_HOME } from "./pre-contract-stores.mjs";
import { RESTORABLE_STATE_STORES, SNAPSHOT_FENCE_FILENAME, SNAPSHOT_RECEIPT_FILENAME } from "./state-snapshot-registry.mjs";
import { readSnapshotManifest, snapshotPath } from "./state-snapshot.mjs";
import { sha256, syncDirectory, writeStateFile } from "./state-file-operations.mjs";
import { fail, HOME_ID, MAX_FILE_BYTES, ROOT_NAMES, SAFE_ID } from "./state-restore-contracts.mjs";
import { mergeProtectedConfig, mergeStateManifest } from "./state-restore-merge.mjs";
import { currentFormat, currentStoreIsIncompatible, entryFor, normalizeLegacyManifest, validateChildGroup, validateCurrentHome, validateManifestRows } from "./state-restore-validation.mjs";
import { validateConfigShape } from "./state-config-validation.mjs";

function assertRel(value) {
  if (typeof value !== "string" || !value || value.includes("\\") || value.includes("\0") || value.startsWith("/")) fail("invalid restore path");
  const parts = value.split("/");
  if (parts.some(part => !part || part === "." || part === "..")) fail("restore path escapes root");
  return value;
}

function safeJoin(root, rel) {
  assertRel(rel);
  const base = resolve(root);
  let current = base;
  try { if (lstatSync(current).isSymbolicLink()) fail("restore root is a symbolic link"); }
  catch (error) { if (error?.code !== "ENOENT") throw error; }
  for (const part of rel.split("/").slice(0, -1)) {
    current = join(current, part);
    try { if (lstatSync(current).isSymbolicLink()) fail("restore path contains a symbolic link"); }
    catch (error) { if (error?.code !== "ENOENT") throw error; }
  }
  const target = resolve(base, ...rel.split("/"));
  const prefix = base.endsWith(sep) ? base : base + sep;
  if (target !== base && !target.startsWith(prefix)) fail("restore path escapes root");
  return target;
}

/** `root` exists already; every directory created below it is synced up to there. */
function writeAtomic(root, path, bytes, mode = 0o600, privateAcl = false, aclDeadline) {
  writeStateFile({ root, path, bytes, mode, privateAcl, aclDeadline, fail });
}
function writeJsonAtomic(path, value) {
  writeAtomic(dirname(path), path, Buffer.from(JSON.stringify(value) + "\n", "utf8"), 0o600);
}

function readRegular(path) {
  let stat;
  try { stat = lstatSync(path); } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) fail(`restore target is not a regular file: ${path}`);
  if (stat.size > MAX_FILE_BYTES) fail(`restore target is too large: ${path}`);
  const bytes = readFileSync(path);
  if (bytes.byteLength !== stat.size) fail(`restore target changed while reading: ${path}`, "EAGAIN");
  return { stat, bytes };
}

function sourceEntry(snapshotDir, entry) {
  if (!ROOT_NAMES.has(entry.root)) fail("unknown snapshot root");
  if (entry.present === false) {
    if (entry.snapshot !== null) fail(`absent snapshot entry has a path: ${entry.source}`);
    return null;
  }
  if (entry.snapshot !== `files/${entry.root}/${entry.source}`) fail(`snapshot entry path mismatch: ${entry.source}`);
  const source = safeJoin(snapshotDir, entry.snapshot);
  const current = readRegular(source);
  if (!current || current.bytes.byteLength !== entry.size || sha256(current.bytes) !== entry.sha256) fail(`snapshot entry hash mismatch: ${entry.source}`);
  return current.bytes;
}

export function readCurrentManifest(root) {
  const path = join(root, "state-manifest.json");
  const current = readRegular(path);
  if (!current) return null;
  let value;
  try { value = JSON.parse(current.bytes); } catch { fail("current state-manifest.json is corrupt"); }
  if (!value || typeof value !== "object" || Array.isArray(value) || !Number.isSafeInteger(value.schema)) fail("current state-manifest.json is invalid");
  if (value.schema !== 1) fail("current state-manifest.json has an unsupported schema");
  if (typeof value.homeId !== "string" || !HOME_ID.test(value.homeId)
    || !value.writtenBy || typeof value.writtenBy !== "object" || Array.isArray(value.writtenBy)
    || typeof value.writtenBy.version !== "string" || typeof value.writtenBy.engine !== "string") fail("current state-manifest.json has invalid identity metadata");
  if (!value.stores || typeof value.stores !== "object" || Array.isArray(value.stores)) fail("current state-manifest.json has no stores");
  value = normalizeLegacyManifest(value);
  validateManifestRows(value);
  for (const storeId of Object.keys(PRE_CONTRACT_HOME)) {
    if (!Object.hasOwn(value.stores, storeId)) fail(`current state-manifest.json is missing ${storeId}`);
  }
  return value;
}

function preserveLive(snapshotDir, root, rel, bytes, mode, aclDeadline) {
  const preservation = safeJoin(snapshotDir, `live/${root}/${rel}`);
  if (existsSync(preservation)) {
    const current = readRegular(preservation);
    if (current && sha256(current.bytes) === sha256(bytes)) return preservation;
    fail(`live preservation already exists with different bytes: ${rel}`, "EEXIST");
  }
  writeAtomic(snapshotDir, preservation, bytes, mode, rel === "config.json", aclDeadline);
  return preservation;
}

function targetRoot(rootPaths, root) {
  const target = rootPaths[root];
  if (!target) fail(`restore root is not configured: ${root}`);
  return target;
}

function canonicalRoot(value) {
  const expanded = value === "~" ? homedir() : value.startsWith("~/") || value.startsWith("~\\") ? join(homedir(), value.slice(2)) : value;
  const absolute = resolve(expanded);
  try { return realpathSync.native(absolute); } catch { return absolute; }
}

function targetNeedsRestore({ entry, target, manifest }) {
  if (!target) return true;
  if (entry.storeId === "config") {
    validateConfigShape(target?.bytes ?? Buffer.alloc(0));
    if (currentStoreIsIncompatible(manifest, "config")) return true;
    return false;
  }
  if (entry.storeId === "state-manifest") return true;
  return Boolean(entry.storeId);
}

function publishedBytesFor(entry, bytes, target, manifest, restoredStoreIds) {
  if (bytes === null) return null;
  if (entry.storeId === "config" && !target) fail("current config is missing and cannot preserve credentials");
  return entry.storeId === "config" && target
    ? mergeProtectedConfig(bytes, target?.bytes ?? Buffer.alloc(0))
    : entry.storeId === "state-manifest"
      ? mergeStateManifest(bytes, target?.bytes, [...restoredStoreIds])
      : bytes;
}

/**
 * How far the restore of a finished snapshot got: "not-started", "interrupted" or "restored". Read-only,
 * and it throws for an attempt that cannot be read. "interrupted" means that some stores may be back and
 * others not, so the home must not be started before restoreState ran again and returned ok. The npm
 * launcher and the CLI refuse such a start.
 */
export function inspectStateRestore(snapshotDir) {
  const { attemptId } = readSnapshotManifest(snapshotDir);
  const record = filename => {
    const file = readRegular(join(snapshotDir, filename));
    return file ? JSON.parse(file.bytes) : null;
  };
  if (record(SNAPSHOT_FENCE_FILENAME)?.state !== "complete") return { attemptId, state: "interrupted" };
  return { attemptId, state: record(SNAPSHOT_RECEIPT_FILENAME)?.state === "complete" ? "restored" : "not-started" };
}

/** Whether this fence belongs to this attempt and to a snapshot that was finished once. */
function finishedSnapshot(fencePath, attemptId) {
  try {
    const fence = JSON.parse(readRegular(fencePath)?.bytes ?? "null");
    return fence?.attemptId === attemptId && ["complete", "in-progress", "failed"].includes(fence.state);
  } catch { return false; }
}

/** The state of an attempt that is still being made, or was given up before its swap. */
function neverFinished(fencePath) {
  try { return ["creating", "incomplete"].includes(JSON.parse(readRegular(fencePath)?.bytes ?? "null")?.state); }
  catch { return false; }
}

/**
 * Check everything that a restore relies on, and decide per file what it does. Reads only.
 *
 * The registered link records are checked and put back as one group. By default that happens whatever their
 * format is. With `onlyIncompatible` they stay as they are unless the reader cannot read one of them.
 * `currentFormats` names formats a caller found in the files themselves. A later one counts instead of the
 * manifest's.
 */
function planRestore({ homePath, rootPaths, snapshotDir, manifest, onlyIncompatible = false, currentFormats = {}, deps }) {
  const currentManifest = readCurrentManifest(homePath);
  const compatibilityManifest = currentManifest ?? { stores: Object.fromEntries(Object.entries(PRE_CONTRACT_HOME).map(([id, row]) => [id, { format: row.format, kind: row.kind }])) };
  compatibilityManifest.__reader = manifest.reader;
  for (const [id, format] of Object.entries(currentFormats)) {
    const row = compatibilityManifest.stores[id];
    if (row && format > row.format) compatibilityManifest.stores[id] = { ...row, format };
  }

  let entries = manifest.entries.map(entry => ({ entry, bytes: sourceEntry(snapshotDir, entry) }));
  for (const storeId of ["config", "state-manifest"]) {
    if (!entryFor(entries, storeId)) fail(`snapshot is missing required ${storeId} entry`);
  }
  for (const [root, recorded] of Object.entries(manifest.roots ?? {})) {
    if (!ROOT_NAMES.has(root) || typeof recorded !== "string" || resolve(recorded) !== rootPaths[root]) fail(`snapshot root does not match restore root: ${root}`);
  }
  const snapshotStateEntry = entries.find(({ entry }) => entry.storeId === "state-manifest");
  let snapshotStateManifest;
  if (snapshotStateEntry.bytes !== null) {
    try { snapshotStateManifest = JSON.parse(snapshotStateEntry.bytes); } catch { fail("snapshot state-manifest.json is not valid JSON"); }
  }
  if (!currentManifest && snapshotStateEntry.bytes !== null) fail("current state-manifest.json is missing, so snapshot home identity cannot be verified");
  if (currentManifest && snapshotStateManifest && currentManifest.homeId !== snapshotStateManifest.homeId) fail("current and snapshot state manifests belong to different homes");
  if (onlyIncompatible && !RESTORABLE_STATE_STORES.some(({ id }) => currentStoreIsIncompatible(compatibilityManifest, id))) {
    entries = entries.filter(({ entry }) => entry.storeId === "config" || entry.storeId === "state-manifest");
  }
  validateChildGroup(homePath, rootPaths, entries, deps.readDirectoryIdentities ?? readDirectoryIdentities, { safeJoin, readRegular, canonicalRoot });
  if (!entries.some(({ entry }) => entry.storeId === "link-child-state" && entry.present !== false)) {
    entries = entries.filter(({ entry }) => entry.storeId !== "link-child-codex-owner");
  }
  validateCurrentHome(compatibilityManifest, entries);
  const configTarget = readRegular(join(homePath, "config.json"));
  if (!configTarget && currentFormat(compatibilityManifest, "config") !== undefined && !entryFor(entries, "config")) {
    fail("current config.json is missing and no snapshot is available");
  }
  const restoredStoreIds = new Set();
  for (const { entry } of entries) {
    if (!entry.storeId || entry.storeId === "state-manifest") continue;
    const root = targetRoot(rootPaths, entry.root);
    const target = readRegular(safeJoin(root, entry.source));
    if (targetNeedsRestore({ entry, target, manifest: compatibilityManifest })) restoredStoreIds.add(entry.storeId);
  }
  const plans = entries.map(({ entry, bytes }) => {
    const root = targetRoot(rootPaths, entry.root);
    const target = readRegular(safeJoin(root, entry.source));
    const contentNeeds = targetNeedsRestore({ entry, target, manifest: compatibilityManifest });
    const mode = Number.isSafeInteger(entry.mode) ? entry.mode : 0o600;
    const modeNeeds = process.platform !== "win32" && (entry.source === "config.json" && target && (target.stat.mode & 0o7777) !== 0o600
      || entry.source !== "config.json" && target && (target.stat.mode & 0o7777) !== mode);
    const needs = contentNeeds || modeNeeds;
    return { entry, bytes, target, needs, contentNeeds, publishedBytes: needs ? (contentNeeds ? publishedBytesFor(entry, bytes, target, compatibilityManifest, restoredStoreIds) : target.bytes) : null };
  });
  for (const { entry, bytes, target, needs } of plans) {
    if (!needs) continue;
    if (bytes === null && target && entry.storeId === "config") fail("restore conflict cannot preserve newer state evidence");
    if (bytes === null && target && entry.storeId === "state-manifest"
      && (!currentManifest || Object.keys(currentManifest.stores).some(storeId => currentStoreIsIncompatible(compatibilityManifest, storeId)))) {
      fail("current state manifest has no snapshot and may contain newer format evidence");
    }
    if (!target) continue;
    const preservation = safeJoin(snapshotDir, `live/${entry.root}/${entry.source}`);
    const existing = readRegular(preservation);
    const publishedBytes = plans.find(plan => plan.entry === entry)?.publishedBytes;
    const targetAlreadyPublished = publishedBytes !== null && publishedBytes !== undefined && sha256(target.bytes) === sha256(publishedBytes);
    if (existing && !targetAlreadyPublished && sha256(existing.bytes) !== sha256(target.bytes)) {
      fail(`live preservation already exists with different bytes: ${entry.source}`, "EEXIST");
    }
  }
  return { currentManifest, compatibilityManifest, entries, plans };
}

/** The files that an earlier attempt of this restore created. Throws for a receipt that a restore cannot go on from. */
function earlierCreations(snapshotDir) {
  const receipt = readRegular(join(snapshotDir, SNAPSHOT_RECEIPT_FILENAME));
  if (!receipt) return [];
  let names;
  try { names = JSON.parse(receipt.bytes)?.createdByRestore; } catch { /* invalid as well */ }
  if (!Array.isArray(names)) fail("the receipt of an earlier restore attempt is invalid");
  return names;
}

/**
 * Whether the version from before the update can read the state as it is now, so that a restore would change
 * no file. Read-only, and it throws when that cannot be told or when a restore would be refused. `roots` are the
 * places a caller would restore to, by default those that the snapshot records.
 */
export function previousVersionReadsState(snapshotDir, deps = {}, { roots, onlyIncompatible, currentFormats } = {}) {
  const manifest = readSnapshotManifest(snapshotDir);
  const rootPaths = Object.fromEntries(Object.entries(roots ?? manifest.roots).map(([root, path]) => [root, canonicalRoot(path)]));
  const { plans } = planRestore({ homePath: rootPaths["opencodex-home"], rootPaths, snapshotDir, manifest, onlyIncompatible, currentFormats, deps });
  const readsState = plans.every(({ entry, bytes, target, contentNeeds, publishedBytes }) => !contentNeeds
    // As restoreState decides: nothing to remove, a manifest that the previous version ignores, or the same bytes.
    || (bytes === null ? !target || entry.storeId === "state-manifest" : target !== null && sha256(target.bytes) === sha256(publishedBytes)));
  if (!readsState) earlierCreations(snapshotDir); // refuses what restoreState would only find after it has begun
  return readsState;
}

/**
 * Restore a completed snapshot. The fence says "in-progress" from before the first check until every
 * store is back, and "failed" after any failure, also one that changed nothing yet: the caller wanted the
 * previous state, so nothing may start or repair the package without it. Running it again after a failure or
 * an interruption at any point finishes the same restore.
 */
export function restoreState(options) {
  const { home, roots = {}, snapshot: relativeSnapshot, snapshotDir: explicitSnapshotDir, onlyIncompatible, currentFormats, deps = {} } = options ?? {};
  if (typeof home !== "string" || !isAbsolute(home)) fail("restore home must be absolute");
  const homePath = canonicalRoot(home);
  const rootPaths = {
    "opencodex-home": homePath,
    "codex-home": roots["codex-home"] ? canonicalRoot(roots["codex-home"]) : undefined,
    "user-home": roots["user-home"] ? canonicalRoot(roots["user-home"]) : undefined,
  };
  const snapshotDir = explicitSnapshotDir ? resolve(explicitSnapshotDir) : snapshotPath(homePath, relativeSnapshot);
  const fencePath = join(snapshotDir, SNAPSHOT_FENCE_FILENAME);
  const receiptPath = join(snapshotDir, SNAPSHOT_RECEIPT_FILENAME);
  const fence = { schema: 1, attemptId: basename(snapshotDir).replace(/^update-/, ""), state: "in-progress", startedAt: new Date().toISOString() };
  const recordFailure = error => {
    fence.state = "failed";
    fence.error = String(error?.message ?? error);
    try { writeJsonAtomic(fencePath, fence); } catch { /* the fence on disk says in-progress, which blocks a start as well, or the home cannot be written */ }
  };
  // Before anything of the snapshot is read. A snapshot that was never finished belongs to no swap.
  const own = dirname(snapshotDir) === join(homePath, "backups");
  if (own && finishedSnapshot(fencePath, fence.attemptId)) writeJsonAtomic(fencePath, fence);
  let manifest;
  try { manifest = readSnapshotManifest(snapshotDir); }
  catch (error) {
    if (own && !neverFinished(fencePath)) recordFailure(error);
    throw error;
  }
  if (resolve(manifest.home) !== homePath) {
    const error = Object.assign(new Error("snapshot belongs to another OpenCodex home"), { code: "EINVAL" });
    if (own) recordFailure(error);
    throw error;
  }
  if (!own) writeJsonAtomic(fencePath, fence);
  let planned;
  try { planned = planRestore({ homePath, rootPaths, snapshotDir, manifest, onlyIncompatible, currentFormats, deps }); }
  catch (error) { recordFailure(error); throw error; }
  const { currentManifest, compatibilityManifest, entries, plans } = planned;
  // Starts after validation, because the Windows identity query can take seconds of its own.
  const aclDeadline = process.platform === "win32" ? Date.now() + 30_000 : undefined;
  const receipt = { schema: 1, attemptId: manifest.attemptId, createdByRestore: [], entries: {} };
  let changed = 0, receiptKnown = false;
  try {
    // "live" keeps what a restore replaces, but a file that the new version did not have leaves nothing there. So its
    // name is on disk before the first change, and a repeated restore keeps the names that an interrupted one wrote.
    const names = earlierCreations(snapshotDir);
    receiptKnown = true;
    receipt.createdByRestore = [...new Set([...names, ...plans.filter(({ needs, bytes, target }) => needs && bytes !== null && !target).map(({ entry }) => entry.root + "/" + entry.source)])].sort();
    writeJsonAtomic(receiptPath, receipt);
    for (const plan of plans) {
      const { entry, bytes, target, needs, publishedBytes } = plan;
      const root = targetRoot(rootPaths, entry.root);
      const targetPath = safeJoin(root, entry.source);
      if (!needs) {
        receipt.entries[`${entry.root}:${entry.source}`] = { state: "skipped", reason: "current-readable" };
        continue;
      }
      const mode = Number.isSafeInteger(entry.mode) ? entry.mode : 0o600;
      if (bytes === null) {
        if (entry.storeId === "config" && target) fail("current config has no snapshot and cannot preserve credentials");
        if (entry.storeId === "state-manifest" && target) {
          if (!currentManifest || Object.keys(currentManifest.stores).some(storeId => currentStoreIsIncompatible(compatibilityManifest, storeId))) fail("current state manifest has no snapshot and may contain newer format evidence");
          receipt.entries[`${entry.root}:${entry.source}`] = { state: "skipped", reason: "current-compatible" };
          continue;
        }
        if (target) {
          const preservation = safeJoin(snapshotDir, `live/${entry.root}/${entry.source}`);
          const existing = readRegular(preservation);
          if (!existing || sha256(existing.bytes) !== sha256(target.bytes)) preserveLive(snapshotDir, entry.root, entry.source, target.bytes, target.stat.mode & 0o7777, aclDeadline);
          unlinkSync(targetPath);
          syncDirectory(dirname(targetPath));
          receipt.entries[`${entry.root}:${entry.source}`] = { state: "removed" };
          changed += 1;
          writeJsonAtomic(receiptPath, receipt);
        } else receipt.entries[`${entry.root}:${entry.source}`] = { state: "skipped", reason: "absent-before-update" };
        continue;
      }
      if (target && sha256(publishedBytes) === sha256(target.bytes)) {
        if (process.platform !== "win32" && (target.stat.mode & 0o7777) !== mode) {
          // The content stays, so a copy that an earlier restore kept of other content is no conflict.
          if (!readRegular(safeJoin(snapshotDir, `live/${entry.root}/${entry.source}`))) preserveLive(snapshotDir, entry.root, entry.source, target.bytes, target.stat.mode & 0o7777, aclDeadline);
          writeAtomic(root, targetPath, target.bytes, entry.source === "config.json" ? 0o600 : mode, entry.source === "config.json", aclDeadline);
          receipt.entries[`${entry.root}:${entry.source}`] = { state: "published", reason: "mode-repaired", sha256: sha256(publishedBytes) };
          changed += 1;
          writeJsonAtomic(receiptPath, receipt);
          continue;
        }
        receipt.entries[`${entry.root}:${entry.source}`] = { state: "skipped", reason: "hash-matches" };
        continue;
      }
      if (target && sha256(target.bytes) !== sha256(publishedBytes)) preserveLive(snapshotDir, entry.root, entry.source, target.bytes, target.stat.mode & 0o7777, aclDeadline);
      writeAtomic(root, targetPath, publishedBytes, entry.source === "config.json" ? 0o600 : mode, entry.source === "config.json", aclDeadline);
      receipt.entries[`${entry.root}:${entry.source}`] = { state: "published", sha256: sha256(publishedBytes) };
      changed += 1;
      writeJsonAtomic(receiptPath, receipt);
    }
    receipt.completedAt = new Date().toISOString();
    receipt.state = "complete";
    writeJsonAtomic(receiptPath, receipt);
    fence.state = "complete";
    fence.completedAt = receipt.completedAt;
    writeJsonAtomic(fencePath, fence);
    return { ok: true, attemptId: manifest.attemptId, changed, skipped: entries.length - changed, relativePath: `backups/update-${manifest.attemptId}` };
  } catch (error) {
    receipt.state = "failed";
    receipt.error = String(error?.message ?? error);
    try { if (receiptKnown) writeJsonAtomic(receiptPath, receipt); } catch { /* the fence below decides, the receipt only explains */ }
    recordFailure(error);
    return { ok: false, attemptId: manifest.attemptId, changed, error: receipt.error, relativePath: `backups/update-${manifest.attemptId}` };
  }
}

/** Without a journal binding there must be exactly one possible restore to resume. */
export function interruptedSnapshot(home) {
  if (typeof home !== "string" || !isAbsolute(home)) fail("restore home must be absolute");
  const root = canonicalRoot(home);
  const backups = join(root, "backups");
  let entries;
  try {
    if (lstatSync(backups).isSymbolicLink()) fail("snapshot backups directory is a symbolic link");
    entries = readdirSync(backups, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  let found = null;
  for (const entry of entries) {
    if (!entry.name.startsWith("update-")) continue;
    if (entry.isSymbolicLink()) fail("snapshot directory is a symbolic link");
    if (!entry.isDirectory()) continue;
    const relative = `backups/${entry.name}`;
    const dir = snapshotPath(root, relative);
    const file = readRegular(join(dir, SNAPSHOT_FENCE_FILENAME));
    if (!file) {
      // A crash before the first fence can leave an empty directory or just its temporary file.
      if (readdirSync(dir).every(name => name.startsWith(SNAPSHOT_FENCE_FILENAME + ".tmp-"))) continue;
      fail("snapshot fence is missing");
    }
    const fence = JSON.parse(file.bytes);
    if (fence?.schema !== 1 || !SAFE_ID.test(fence.attemptId) || entry.name !== `update-${fence.attemptId}`) fail("invalid snapshot fence");
    const receiptFile = readRegular(join(dir, SNAPSHOT_RECEIPT_FILENAME));
    if (receiptFile) {
      const receipt = JSON.parse(receiptFile.bytes);
      if (receipt?.schema !== 1 || receipt.attemptId !== fence.attemptId || ["creating", "incomplete"].includes(fence.state)
        || (fence.state === "complete" && receipt.state !== "complete")) fail("snapshot receipt conflicts with fence");
    }
    if (["creating", "incomplete", "complete"].includes(fence.state)) continue;
    if (!["failed", "in-progress"].includes(fence.state)) fail("unknown snapshot fence state");
    if (found) fail("multiple interrupted state restores");
    const manifest = readSnapshotManifest(dir);
    if (resolve(manifest.home) !== root) fail("snapshot belongs to another OpenCodex home");
    for (const item of manifest.entries) sourceEntry(dir, item);
    found = relative;
  }
  return found;
}
