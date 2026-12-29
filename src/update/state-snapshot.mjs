/**
 * Pure Node state snapshot writer for the supervised npm updater.
 *
 * This module deliberately has no Bun or TypeScript imports. It only writes a new
 * attempt directory and publishes its completion marker after every file and the
 * manifest are durable enough for the next updater to validate.
 */
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep, toNamespacedPath } from "node:path";
import { homedir } from "node:os";
import { icaclsNamesPath } from "../lib/icacls-output.mjs";
import { trustedWindowsSystemDirectory } from "../service/desktop-supervision.mjs";
import { parseUpdateContract } from "./state-compatibility.mjs";
import { PRE_CONTRACT_READS } from "./pre-contract-stores.mjs";
import { RESTORABLE_STATE_STORES, SNAPSHOT_COMPLETE_FILENAME, SNAPSHOT_FENCE_FILENAME, SNAPSHOT_MANIFEST_FILENAME, SNAPSHOT_RECEIPT_FILENAME } from "./state-snapshot-registry.mjs";

export const STATE_SNAPSHOT_SCHEMA = 1;
export const SNAPSHOT_RELATIVE_PREFIX = "backups";
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._+-]{7,127}$/;
const MAX_FILES = 256;
const MAX_FILE_BYTES = 256 * 1024 * 1024;
const ROOT_NAMES = new Set(["opencodex-home", "codex-home", "user-home"]);

function fail(message, code = "ESTATESNAPSHOT") {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function assertSafeRelative(value) {
  if (typeof value !== "string" || !value || value.includes("\\") || value.includes("\0")) fail("invalid snapshot path");
  if (value.startsWith("/") || /^[A-Za-z]:/.test(value)) fail("absolute snapshot path");
  const parts = value.split("/");
  if (parts.some(part => !part || part === "." || part === "..")) fail("path escapes snapshot root");
  return value;
}

function ensureRegular(path) {
  let stat;
  try { stat = lstatSync(path); } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) fail(`snapshot source is not a regular file: ${path}`);
  if (stat.size > MAX_FILE_BYTES) fail(`snapshot source is too large: ${path}`);
  return stat;
}

function safeJoin(root, rel) {
  assertSafeRelative(rel);
  const rootResolved = resolve(root);
  let current = rootResolved;
  try { if (lstatSync(current).isSymbolicLink()) fail("snapshot root is a symbolic link"); }
  catch (error) { if (error?.code !== "ENOENT") throw error; }
  for (const part of rel.split("/").slice(0, -1)) {
    current = join(current, part);
    try { if (lstatSync(current).isSymbolicLink()) fail("snapshot path contains a symbolic link"); }
    catch (error) { if (error?.code !== "ENOENT") throw error; }
  }
  const target = resolve(root, ...rel.split("/"));
  const prefix = rootResolved.endsWith(sep) ? rootResolved : rootResolved + sep;
  if (target !== rootResolved && !target.startsWith(prefix)) fail("snapshot path escapes root");
  return target;
}

function syncDirectory(path) {
  if (process.platform === "win32") return;
  let fd;
  try {
    fd = openSync(path, "r");
    fsyncSync(fd);
  } catch (error) {
    if (!["EINVAL", "ENOTSUP", "EBADF"].includes(error?.code)) throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function syncDirectoryChain(root, path) {
  let current = path;
  for (;;) {
    syncDirectory(current);
    if (current === root || dirname(current) === current) return;
    current = dirname(current);
  }
}

function writeExclusiveDurable(path, bytes, mode = 0o600, privateAcl = false, aclDeadline) {
  const temp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  const fd = openSync(temp, "wx", mode);
  try {
    if (privateAcl) applyWindowsPrivateAcl(temp, aclDeadline);
    writeFileSync(fd, bytes);
    if (process.platform !== "win32") chmodSync(temp, mode & 0o7777);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
  syncDirectory(dirname(path));
}

function writeReplaceDurable(path, bytes, mode = 0o600) {
  const temp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  const fd = openSync(temp, "wx", mode);
  try { writeFileSync(fd, bytes); if (process.platform !== "win32") chmodSync(temp, mode & 0o7777); fsyncSync(fd); }
  finally { closeSync(fd); }
  renameSync(temp, path);
  syncDirectory(dirname(path));
}

function canonicalJson(value) {
  return Buffer.from(JSON.stringify(value) + "\n", "utf8");
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function sourceMode(stat, rel) {
  if (process.platform === "win32") return 0o600;
  return rel === "config.json" ? 0o600 : stat.mode & 0o7777;
}

function resolveRoots({ home, roots = {} }) {
  if (typeof home !== "string" || !isAbsolute(home)) fail("snapshot home must be absolute");
  const canonical = value => {
    const expanded = value === "~" ? homedir() : value.startsWith("~/") || value.startsWith("~\\") ? join(homedir(), value.slice(2)) : value;
    const absolute = resolve(expanded);
    try { return realpathSync.native(absolute); } catch { return absolute; }
  };
  const result = {
    "opencodex-home": canonical(home),
    "codex-home": roots["codex-home"] ? canonical(roots["codex-home"]) : undefined,
    "user-home": roots["user-home"] ? canonical(roots["user-home"]) : undefined,
  };
  for (const [name, value] of Object.entries(result)) {
    if (value !== undefined && !ROOT_NAMES.has(name)) fail("unknown snapshot root");
  }
  return result;
}

function addCandidate(candidates, root, rel, storeId = null) {
  if (!root || !ROOT_NAMES.has(root)) return;
  assertSafeRelative(rel);
  candidates.set(`${root}:${rel}`, { root, rel, storeId });
}

function expandPattern(rootPath, pattern) {
  if (!pattern.includes("*")) return [pattern];
  const prefix = pattern.slice(0, pattern.indexOf("*"));
  const suffix = pattern.slice(pattern.lastIndexOf("*") + 1);
  const dir = prefix.includes("/") ? prefix.slice(0, prefix.lastIndexOf("/") + 1) : "";
  const base = dir ? safeJoin(rootPath, dir.slice(0, -1)) : rootPath;
  let names;
  try { names = readdirSync(base); } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  const patternStart = prefix.slice(prefix.lastIndexOf("/") + 1);
  return names
    .filter(name => name.startsWith(patternStart) && name.endsWith(suffix))
    .map(name => `${dir}${name}`);
}

function readReaderEvidence({ readerContract, readerContractPath, readerVersion }) {
  if (readerContract && typeof readerContract === "object") {
    return { kind: "contract", version: readerContract.version, reads: readerContract.reads };
  }
  if (readerContractPath) {
    const text = readFileSync(readerContractPath, "utf8");
    const expectedVersion = readerVersion ?? JSON.parse(readFileSync(join(dirname(readerContractPath), "package.json"), "utf8")).version;
    const parsed = parseUpdateContract(text, expectedVersion);
    if (!parsed.ok) fail(`N-1 update contract is invalid: ${parsed.reason}`);
    return { kind: "contract", version: parsed.contract.version, reads: parsed.contract.reads, buildSha: parsed.contract.buildSha };
  }
  return { kind: "pre-contract", reads: PRE_CONTRACT_READS };
}

function applyWindowsPrivateAcl(path, aclDeadline = Date.now() + 10_000) {
  if (process.platform !== "win32") return;
  const targetPath = toNamespacedPath(resolve(path));
  const trustedSystem32 = realpathSync(resolve(trustedWindowsSystemDirectory()));
  if (basename(trustedSystem32).toLowerCase() !== "system32") fail("Windows system directory is not trusted", "EACL");
  const executable = name => {
    const target = join(trustedSystem32, name);
    let stat;
    try { stat = lstatSync(target); } catch { fail(`Windows ACL tool is unavailable: ${name}`, "EACL"); }
    if (!stat?.isFile() || stat.isSymbolicLink()) fail(`Windows ACL tool is not a regular file: ${name}`, "EACL");
    return target;
  };
  const statusDetail = result => {
    const parts = [];
    if (Number.isInteger(result.status)) parts.push(`exit ${result.status}`);
    if (typeof result.signal === "string" && /^[A-Z0-9_]+$/.test(result.signal)) parts.push(`signal ${result.signal}`);
    const code = typeof result.error?.code === "string" && /^[A-Z0-9_]+$/.test(result.error.code) ? result.error.code : null;
    if (code) parts.push(`error ${code}`);
    else if (result.error) parts.push("spawn error");
    return parts.length ? ` (${parts.join(", ")})` : "";
  };
  const run = (name, args, label = name) => {
    const remaining = aclDeadline - Date.now();
    if (remaining <= 0) fail("Windows ACL operation exceeded its deadline", "EACL");
    const result = spawnSync(executable(name), args, { encoding: "utf8", timeout: remaining, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    if (result.error || result.status !== 0) fail(`Windows ACL command failed: ${label}${statusDetail(result)}`, "EACL");
    return String(result.stdout ?? "");
  };
  const findSid = sid => {
    const remaining = aclDeadline - Date.now();
    if (remaining <= 0) fail("Windows ACL operation exceeded its deadline", "EACL");
    const result = spawnSync(executable("icacls.exe"), [targetPath, "/findsid", `*${sid}`], { encoding: "utf8", timeout: remaining, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    if (result.error || result.status !== 0) fail(`Windows ACL SID verification failed${statusDetail(result)}`, "EACL");
    return icaclsNamesPath(String(result.stdout ?? ""), targetPath);
  };
  const removeSid = sid => {
    const remaining = aclDeadline - Date.now();
    if (remaining <= 0) fail("Windows ACL operation exceeded its deadline", "EACL");
    const result = spawnSync(executable("icacls.exe"), [targetPath, "/remove:g", `*${sid}`], { encoding: "utf8", timeout: remaining, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    if (result.error || !Number.isInteger(result.status)) fail(`Windows ACL removal failed${statusDetail(result)}`, "EACL");
    if (result.status !== 0 && findSid(sid)) fail(`Windows ACL broad grant remains${statusDetail(result)}`, "EACL");
  };
  const identity = run("whoami.exe", ["/user", "/fo", "csv", "/nh"]).match(/S-\d-\d+(?:-\d+)+/i)?.[0];
  if (!identity) fail("Windows user SID is unavailable", "EACL");
  run("icacls.exe", [targetPath, "/inheritance:r"], "icacls.exe /inheritance:r");
  const grant = statSync(targetPath).isDirectory() ? `*${identity}:(OI)(CI)(F)` : `*${identity}:(F)`;
  run("icacls.exe", [targetPath, "/grant:r", grant], "icacls.exe /grant:r");
  for (const sid of ["S-1-1-0", "S-1-5-32-545", "S-1-5-11"]) removeSid(sid);
  if (!findSid(identity)) fail("Windows ACL owner grant could not be verified", "EACL");
  if (["S-1-1-0", "S-1-5-32-545", "S-1-5-11"].some(findSid)) fail("Windows ACL broad grant remains", "EACL");
}

function snapshotRelativePath(root, rel) {
  return `files/${root}/${rel}`;
}

function registryEntryMatches(store, root, source) {
  if (store.root !== root) return false;
  const pattern = store.filename
    .split("*")
    .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[^/]+");
  return new RegExp(`^${pattern}$`).test(source);
}

function snapshotStoreForEntry(entry) {
  const stores = [
    { id: "config", root: "opencodex-home", filename: "config.json" },
    { id: "state-manifest", root: "opencodex-home", filename: "state-manifest.json" },
    ...RESTORABLE_STATE_STORES,
  ];
  return stores.find(store => store.id === entry.storeId && registryEntryMatches(store, entry.root, entry.source));
}

function readExisting(path) {
  const stat = ensureRegular(path);
  if (!stat) return null;
  const bytes = readFileSync(path);
  if (bytes.byteLength !== stat.size) fail(`snapshot source changed while reading: ${path}`, "EAGAIN");
  return { stat, bytes };
}

/** The number after the highest one in use. Only a caller that holds the update lease may take it. */
function nextSequence(backupsDir) {
  let highest = 0;
  for (const name of readdirSync(backupsDir)) {
    try { highest = Math.max(highest, sequenceOf(JSON.parse(readFileSync(join(backupsDir, name, SNAPSHOT_COMPLETE_FILENAME), "utf8")))); }
    catch { /* without a readable marker the attempt has no number, and cleanup does not order it */ }
  }
  return highest + 1;
}

const sequenceOf = marker => Number.isSafeInteger(marker?.sequence) ? marker.sequence : 0;

function readSnapshotRecord(dir, filename) {
  const file = readExisting(join(dir, filename));
  return file ? JSON.parse(file.bytes) : null;
}

/**
 * Remove one attempt. Whatever a kill leaves of it reads as an attempt that was never finished, which blocks no
 * start and which the next update removes. The receipt goes first, because it contradicts such a fence.
 */
function discardSnapshot(dir) {
  rmSync(join(dir, SNAPSHOT_RECEIPT_FILENAME), { force: true });
  writeReplaceDurable(join(dir, SNAPSHOT_FENCE_FILENAME), canonicalJson({ schema: 1, attemptId: basename(dir).slice("update-".length), state: "incomplete" }));
  for (const name of ["files", "live", SNAPSHOT_MANIFEST_FILENAME, SNAPSHOT_COMPLETE_FILENAME]) rmSync(join(dir, name), { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
}

/**
 * Remove attempts that nothing needs any more. Retired is final and the order of the attempts is fixed when
 * they are created, so every caller keeps the same one, the latest retired attempt, whenever it runs. An
 * attempt without a finished snapshot or a recorded swap may belong to a running updater. Only the caller
 * that is creating `currentAttempt` removes it, because that one holds the update lease from the snapshot to the
 * end of the swap, so the updater that left it is gone and its new version never ran. Every other attempt
 * may still be needed for a recovery and stays.
 * Journal attempts are protected even before their swap. Only a durable successor, a commit or another
 * rollback, supersedes the snapshot of a rejected version.
 */
function pruneSnapshots(backupsDir, currentAttempt, operation) {
  const creating = operation === "creating";
  const supersedeRollback = operation === "rolled_back" || operation === "committed";
  let entries;
  try { entries = readdirSync(backupsDir, { withFileTypes: true }); } catch { return; }
  const retired = [];
  const removable = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^update-/.test(entry.name) || creating && entry.name === `update-${currentAttempt}`) continue;
    const dir = join(backupsDir, entry.name), own = entry.name === `update-${currentAttempt}`;
    try {
      const fence = readSnapshotRecord(dir, SNAPSHOT_FENCE_FILENAME);
      if (!fence) {
        // An updater killed before its first write leaves an empty directory. rmdir refuses anything that is not empty.
        if (creating) rmdirSync(dir);
        continue;
      }
      if (fence.schema !== 1 || entry.name !== `update-${fence.attemptId}` || !SAFE_ID.test(fence.attemptId)) continue;
      const unfinished = fence.state === "creating" || fence.state === "incomplete";
      if (fence.activationOutcome !== undefined || (!unfinished && fence.state !== "complete")) continue;
      if (unfinished && ensureRegular(join(dir, SNAPSHOT_RECEIPT_FILENAME))) continue;
      if (unfinished) {
        // Never usable, whatever else it holds.
        if (creating) removable.push({ dir });
        continue;
      }
      const file = readExisting(join(dir, SNAPSHOT_COMPLETE_FILENAME));
      if (!file) continue;
      const marker = JSON.parse(file.bytes);
      if (marker?.schema !== STATE_SNAPSHOT_SCHEMA || marker.attemptId !== fence.attemptId) continue;
      if (marker.activationOutcome === "rolled_back") {
        if (supersedeRollback && !own) removable.push({ dir });
        continue;
      }
      if (marker.activationOutcome !== undefined && !["committed", "cancelled"].includes(marker.activationOutcome)) continue;
      if (marker.retired === true) (creating && marker.activationOutcome === "cancelled" ? removable : retired).push({ dir, sequence: sequenceOf(marker) });
      else if (creating && marker.swapped !== true) removable.push({ dir });
    } catch { /* unreadable or recovery-needed attempts are retained */ }
  }
  retired.sort((a, b) => b.sequence - a.sequence || b.dir.localeCompare(a.dir));
  for (const old of [...removable, ...retired.slice(1)]) {
    try { discardSnapshot(old.dir); } catch { /* the next update tries again */ }
  }
}

function snapshotCandidates(rootPaths) {
  const candidates = new Map();
  addCandidate(candidates, "opencodex-home", "config.json", "config");
  addCandidate(candidates, "opencodex-home", "state-manifest.json", "state-manifest");
  for (const store of RESTORABLE_STATE_STORES) {
    const rootPath = rootPaths[store.root];
    if (!rootPath) continue;
    for (const rel of expandPattern(rootPath, store.filename)) addCandidate(candidates, store.root, rel, store.id);
  }
  if (candidates.size > MAX_FILES) fail("too many state snapshot files");
  return candidates;
}

/** Refuse what a snapshot would refuse, such as a linked file, while the proxy still runs. The snapshot checks again. */
export function checkSnapshotSources({ home, roots }) {
  const rootPaths = resolveRoots({ home, roots });
  for (const { root, rel } of snapshotCandidates(rootPaths).values()) ensureRegular(safeJoin(rootPaths[root], rel));
}

/** Create a new, complete state snapshot. */
export function createStateSnapshot(options) {
  const {
    home,
    roots,
    attemptId = randomUUID(),
    readerContract,
    readerContractPath,
    readerVersion,
    prune = true, // false for a caller without the update lease; its attempts are cleaned up when one is settled
    now = () => new Date().toISOString(),
  } = options ?? {};
  if (typeof attemptId !== "string" || !SAFE_ID.test(attemptId)) fail("invalid update attempt id");
  const rootPaths = resolveRoots({ home, roots });
  const aclDeadline = process.platform === "win32" ? Date.now() + 30_000 : undefined;
  const backupsDir = join(rootPaths["opencodex-home"], SNAPSHOT_RELATIVE_PREFIX);
  try { if (lstatSync(backupsDir).isSymbolicLink()) fail("snapshot backups directory is a symbolic link"); }
  catch (error) { if (error?.code !== "ENOENT") throw error; }
  const attemptDir = join(rootPaths["opencodex-home"], SNAPSHOT_RELATIVE_PREFIX, `update-${attemptId}`);
  if (existsSync(attemptDir)) fail(`snapshot attempt already exists: ${attemptId}`, "EEXIST");
  mkdirSync(attemptDir, { recursive: true, mode: 0o700 });
  try {
    syncDirectoryChain(rootPaths["opencodex-home"], attemptDir);
    applyWindowsPrivateAcl(attemptDir, aclDeadline);
  } catch (error) {
    try { rmSync(attemptDir, { recursive: true, force: true }); } catch { /* still empty; the next update removes it */ }
    throw error;
  }

  const candidates = snapshotCandidates(rootPaths);

  const entries = [];
  try {
    // Before the first copy, so that an attempt killed halfway is recognized and removed later.
    writeExclusiveDurable(join(attemptDir, SNAPSHOT_FENCE_FILENAME), canonicalJson({ schema: 1, attemptId, state: "creating" }), 0o600);
    const sequence = nextSequence(backupsDir);
    if (prune) pruneSnapshots(backupsDir, attemptId, "creating");
    const reader = readReaderEvidence({ readerContract, readerContractPath, readerVersion });
    for (const candidate of candidates.values()) {
      const sourceRoot = rootPaths[candidate.root];
      const sourcePath = safeJoin(sourceRoot, candidate.rel);
      const source = readExisting(sourcePath);
      const relativeTarget = snapshotRelativePath(candidate.root, candidate.rel);
      if (!source) {
        entries.push({ root: candidate.root, source: candidate.rel, storeId: candidate.storeId, snapshot: null, present: false, size: 0, sha256: null, mode: 0o600 });
        continue;
      }
      const target = safeJoin(attemptDir, relativeTarget);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      syncDirectoryChain(attemptDir, dirname(target));
      const mode = sourceMode(source.stat, candidate.rel);
      writeExclusiveDurable(target, source.bytes, mode, candidate.rel === "config.json", aclDeadline);
      entries.push({
        root: candidate.root,
        source: candidate.rel,
        storeId: candidate.storeId,
        snapshot: relativeTarget,
        present: true,
        size: source.bytes.byteLength,
        sha256: sha256(source.bytes),
        mode,
      });
    }
    entries.sort((a, b) => `${a.root}:${a.source}`.localeCompare(`${b.root}:${b.source}`));
    const manifest = {
      schema: STATE_SNAPSHOT_SCHEMA,
      attemptId,
      createdAt: now(),
      home: rootPaths["opencodex-home"],
      roots: Object.fromEntries(Object.entries(rootPaths).filter(([, value]) => value !== undefined)),
      reader,
      entries,
    };
    const manifestBytes = canonicalJson(manifest);
    const manifestPath = join(attemptDir, SNAPSHOT_MANIFEST_FILENAME);
    writeExclusiveDurable(manifestPath, manifestBytes, 0o600);
    const complete = {
      schema: STATE_SNAPSHOT_SCHEMA,
      attemptId,
      manifestSha256: sha256(manifestBytes),
      ...(options.activationPending ? { activationOutcome: "pending" } : {}),
      entryCount: entries.length,
      sequence,
    };
    writeExclusiveDurable(join(attemptDir, SNAPSHOT_COMPLETE_FILENAME), canonicalJson(complete), 0o600);
    // Last: only this fence makes the attempt usable.
    writeReplaceDurable(join(attemptDir, SNAPSHOT_FENCE_FILENAME), canonicalJson({ schema: 1, attemptId, state: "complete", completedAt: now() }), 0o600);
    return {
      attemptId,
      relativePath: `${SNAPSHOT_RELATIVE_PREFIX}/update-${attemptId}`,
      path: attemptDir,
      manifestPath,
      entries,
      reader,
    };
  } catch (error) {
    // An incomplete attempt cannot be restored, so its copies of user state go. Its fence stays for diagnosis.
    try { rmSync(join(attemptDir, "files"), { recursive: true, force: true }); } catch { /* the next update removes the attempt as a whole */ }
    try { writeReplaceDurable(join(attemptDir, SNAPSHOT_FENCE_FILENAME), canonicalJson({ schema: 1, attemptId, state: "incomplete", error: String(error?.message ?? error) })); } catch { /* the "creating" fence stays and means the same */ }
    throw error;
  }
}

export function snapshotPath(home, relativePath) {
  if (typeof home !== "string" || !isAbsolute(home)) fail("snapshot home must be absolute");
  if (typeof relativePath !== "string" || !relativePath.startsWith("backups/update-")) fail("invalid snapshot relative path");
  return safeJoin(resolve(home), relativePath);
}

function recordInMarker(snapshot, change) {
  const path = join(snapshot.path, SNAPSHOT_COMPLETE_FILENAME);
  const marker = readSnapshotRecord(snapshot.path, SNAPSHOT_COMPLETE_FILENAME);
  if (!marker) fail("snapshot completion marker is missing");
  if (Object.entries(change).every(([key, value]) => marker[key] === value)) return true;
  if (change.activationOutcome && marker.activationOutcome !== undefined
    && marker.activationOutcome !== "pending" && marker.activationOutcome !== change.activationOutcome) fail("snapshot already settled");
  writeReplaceDurable(path, canonicalJson({ ...marker, ...change }), 0o600);
  return true;
}

/** Record that the new version goes live now. From here on the attempt may be needed for a recovery. */
export function markStateSnapshotSwapped(snapshot) {
  if (snapshot?.path) recordInMarker(snapshot, { swapped: true });
}

export function readSnapshotManifest(snapshotDir) {
  const manifestPath = join(snapshotDir, SNAPSHOT_MANIFEST_FILENAME);
  const completePath = join(snapshotDir, SNAPSHOT_COMPLETE_FILENAME);
  const fencePath = join(snapshotDir, SNAPSHOT_FENCE_FILENAME);
  for (const file of [manifestPath, completePath, fencePath]) {
    if (!ensureRegular(file)) fail("snapshot metadata is missing", "ENOENT");
  }
  const manifestBytes = readFileSync(manifestPath);
  const complete = JSON.parse(readFileSync(completePath, "utf8"));
  const fence = JSON.parse(readFileSync(fencePath, "utf8"));
  if (complete?.schema !== STATE_SNAPSHOT_SCHEMA || !SAFE_ID.test(complete.attemptId)
    || !Number.isSafeInteger(complete.entryCount) || complete.entryCount < 0
    || complete.manifestSha256 !== sha256(manifestBytes)) fail("snapshot completion marker does not match manifest");
  if (fence?.schema !== 1 || !["complete", "in-progress", "failed"].includes(fence.state) || fence.attemptId !== complete.attemptId) fail("snapshot fence is incomplete or belongs to another attempt");
  const manifest = JSON.parse(manifestBytes);
  if (manifest?.schema !== STATE_SNAPSHOT_SCHEMA || !SAFE_ID.test(manifest.attemptId)
    || typeof manifest.home !== "string" || !isAbsolute(manifest.home)
    || !manifest.roots || typeof manifest.roots !== "object" || Array.isArray(manifest.roots)
    || !Array.isArray(manifest.entries)) fail("invalid state snapshot manifest");
  if (resolve(manifest.home) !== resolve(manifest.roots["opencodex-home"] ?? "")) fail("snapshot home root is not bound to its manifest");
  for (const [root, value] of Object.entries(manifest.roots)) {
    if (!ROOT_NAMES.has(root) || typeof value !== "string" || !isAbsolute(value)) fail("invalid snapshot root metadata");
  }
  if (complete.attemptId !== manifest.attemptId || complete.entryCount !== manifest.entries.length) fail("snapshot completion marker has the wrong attempt or entry count");
  if (basename(resolve(snapshotDir)) !== `update-${manifest.attemptId}`) fail("snapshot directory does not match its attempt");
  const seen = new Set();
  for (const entry of manifest.entries) {
    if (!entry || typeof entry !== "object" || !ROOT_NAMES.has(entry.root) || typeof entry.source !== "string"
      || typeof entry.storeId !== "string" || !snapshotStoreForEntry(entry)
      || typeof entry.present !== "boolean"
      || (entry.present !== false && typeof entry.snapshot !== "string")
      || (entry.present !== false && (!Number.isSafeInteger(entry.size) || entry.size < 0))
      || (entry.present !== false && (typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(entry.sha256)))
      || !Number.isSafeInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o7777 || (entry.mode & ~0o7777) !== 0
      || (entry.present === false && (entry.snapshot !== null || entry.size !== 0 || entry.sha256 !== null))
      || seen.has(`${entry.root}:${entry.source}`)) fail("invalid state snapshot entry");
    assertSafeRelative(entry.source);
    if (entry.present !== false) assertSafeRelative(entry.snapshot);
    seen.add(`${entry.root}:${entry.source}`);
  }
  const requiredRoots = new Set(Object.keys(manifest.roots ?? {}));
  for (const store of RESTORABLE_STATE_STORES) {
    if (requiredRoots.has(store.root) && !manifest.entries.some(entry => entry.storeId === store.id)) fail(`snapshot is missing registered store ${store.id}`);
  }
  return manifest;
}

export const snapshotInternalFilenames = Object.freeze([
  SNAPSHOT_MANIFEST_FILENAME, SNAPSHOT_COMPLETE_FILENAME, SNAPSHOT_FENCE_FILENAME, SNAPSHOT_RECEIPT_FILENAME,
]);

/**
 * Called with the activation lock held after the terminal journal write has been verified. `packagesUnmoved` says that
 * the journal rules out a package rename. Unless the snapshot was marked for one, its copies of user state then go now.
 */
export function settleActivationSnapshot({ home, attempt, outcome, packagesUnmoved = false }) {
  if (typeof attempt !== "string" || !SAFE_ID.test(attempt)) fail("invalid update attempt id");
  if (!["committed", "rolled_back", "recovery_required", "cancelled"].includes(outcome)) fail("invalid snapshot outcome");
  const root = resolveRoots({ home })["opencodex-home"];
  const path = snapshotPath(root, `backups/update-${attempt}`);
  const fencePath = safeJoin(path, SNAPSHOT_FENCE_FILENAME);
  const fence = readSnapshotRecord(path, SNAPSHOT_FENCE_FILENAME);
  // The journal may have stopped before creation or while only the diagnostic fence existed.
  if (!fence && (outcome === "cancelled" || outcome === "recovery_required")) return;
  if (fence?.schema !== 1 || fence.attemptId !== attempt) fail("invalid activation snapshot fence");
  if (["creating", "incomplete"].includes(fence.state)) {
    if (outcome === "cancelled") {
      if (packagesUnmoved && !ensureRegular(join(path, SNAPSHOT_RECEIPT_FILENAME))) discardSnapshot(path);
      return;
    }
    if (outcome !== "recovery_required") fail("activation snapshot is unfinished");
    writeReplaceDurable(fencePath, canonicalJson({ ...fence, activationOutcome: outcome }));
    return;
  }
  const manifest = readSnapshotManifest(path);
  if (resolve(manifest.home) !== root) fail("snapshot belongs to another OpenCodex home");
  if (outcome !== "recovery_required" && fence.state !== "complete") fail("snapshot restore is interrupted");
  if (outcome === "cancelled" && packagesUnmoved && readSnapshotRecord(path, SNAPSHOT_COMPLETE_FILENAME).swapped !== true
    && !ensureRegular(join(path, SNAPSHOT_RECEIPT_FILENAME))) {
    discardSnapshot(path);
    return;
  }
  const retired = outcome === "committed" || outcome === "cancelled";
  recordInMarker({ path }, { activationOutcome: outcome, retired });
  if (outcome !== "recovery_required") pruneSnapshots(dirname(path), attempt, outcome);
}

/** The `step` of a cancelled record whose first package rename cannot have happened. */
export const UNMOVED = "before-first-rename";
const FINAL_OUTCOME = Object.freeze({ closed: "rolled_back", committed: "committed", cancelled: "cancelled", recovery_required: "recovery_required" });

/**
 * Carry out what a final journal record decided about its snapshot. Whoever replaces the record does this first, also
 * for another installation, because nothing could settle the snapshot afterwards. An npm update goes without a snapshot
 * only when it has no permission over the home. Then its record names none, and all others stay as they are.
 */
export function settleRecordedSnapshot({ home, record }) {
  const outcome = FINAL_OUTCOME[record.phase];
  if (!outcome || !record.snapshot || !existsSync(record.snapshot)) return;
  settleActivationSnapshot({ home, attempt: record.attempt, outcome, packagesUnmoved: record.phase === "cancelled" && record.step === UNMOVED });
}

/**
 * Retire a snapshot that belongs to no activation journal, as a container image takes them. Only earlier retired
 * attempts go with it. The copy of a rolled back update stays until a journal supersedes it.
 */
export function retireStateSnapshot(snapshot) {
  recordInMarker(snapshot, { retired: true });
  pruneSnapshots(dirname(snapshot.path));
}
