/**
 * Durable, installation-scoped update activation state.
 *
 * This module is intentionally plain ESM. It is loaded by the Node launcher as well as Bun,
 * so its runtime dependencies are Node builtins and the two builtin-only process identity helpers.
 * Directory changes belong to the caller. The journal is always made durable before the first
 * change, and a journal write failure after a change never authorizes another change.
 */
import { randomUUID } from "node:crypto";
import { closeSync, constants as fsConstants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, rmdirSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { observeRecordedHolder, ownerScope, selfHolderIdentity } from "../lib/process-holder.mjs";
import { retryWindowsTransientFs } from "./windows-fs-retry.mjs";

export const ACTIVATION_JOURNAL_SCHEMA = 1;
export const UPDATE_JOURNAL_KIND = "update";
export const ENGINE_JOURNAL_KIND = "engine";
export const UPDATE_PHASES = Object.freeze([
  "pre_snapshot", "pre_spawn", "activating", "swapped", "probation", "rolling_back", "recovery_required",
  "installed_pending_verification", "verified_committed", "committed", "cancelled", "closed",
]);
export const JOURNAL_MAX_BYTES = 256 * 1024;
export const LOCK_MAX_BYTES = 16 * 1024;
export const DEFAULT_LOCK_LEASE_MS = 15 * 60 * 1000;

const JOURNAL_FILES = Object.freeze({ update: ["update", "journal.json"], engine: ["update", "engine-switch.json"] });
const LOCK_FILE = "journal.lock";
const ATTEMPTS_DIR = "attempts";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PHASES = new Set(UPDATE_PHASES);
/** The first start and the latest ones. A proxy that starts and never confirms could fill the record otherwise. */
const START_ATTEMPTS_KEPT = 32;
const TERMINAL_PHASES = new Set(["committed", "closed", "cancelled", "recovery_required"]);
const LOCK_HANDLES = new WeakSet();
const PHASE_TRANSITIONS = Object.freeze({
  pre_snapshot: new Set(["pre_snapshot", "pre_spawn", "activating", "recovery_required", "cancelled"]),
  pre_spawn: new Set(["pre_spawn", "activating", "recovery_required", "cancelled"]),
  activating: new Set(["activating", "swapped", "probation", "rolling_back", "recovery_required", "cancelled", "closed"]),
  swapped: new Set(["swapped", "probation", "rolling_back", "recovery_required", "installed_pending_verification", "cancelled", "closed"]),
  probation: new Set(["probation", "installed_pending_verification", "rolling_back", "recovery_required", "cancelled", "closed"]),
  installed_pending_verification: new Set(["installed_pending_verification", "verified_committed", "recovery_required", "rolling_back", "cancelled"]),
  verified_committed: new Set(["verified_committed", "committed", "rolling_back", "cancelled", "closed"]),
  committed: new Set(["committed", "closed"]),
  rolling_back: new Set(["rolling_back", "recovery_required", "cancelled", "closed"]),
  recovery_required: new Set(["recovery_required"]),
  cancelled: new Set(["cancelled"]),
  closed: new Set(["closed"]),
});

function codeError(message, code, details = {}) {
  return Object.assign(new Error(message), { code, ...details });
}

function absolutePath(path, label) {
  if (typeof path !== "string" || !isAbsolute(path)) throw codeError(`${label} must be absolute`, "EJOURNALPATH");
  return resolve(path);
}

function inside(path, root) {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function assertSecureDirectory(path) {
  if (process.platform === "win32" || typeof process.getuid !== "function") return;
  const target = absolutePath(path, "path");
  const root = parse(target).root;
  const parts = target.slice(root.length).split(sep === "\\" ? /[\\/]+/ : /\/+/).filter(Boolean);
  const uid = process.getuid();
  let current = root;
  for (let index = -1; index < parts.length; index += 1) {
    current = index < 0 ? root : join(current || sep, parts[index]);
    const stat = lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw codeError(`unsafe update directory: ${current}`, "EJOURNALLINK");
    // Group write is the normal mode of a Homebrew prefix and of umask 002. That group can already replace
    // the installed launcher, so refusing it here would only stop updates.
    const writable = (stat.mode & 0o002) !== 0;
    const stickyShared = index < parts.length - 1 && stat.uid === 0 && (stat.mode & 0o1000) !== 0;
    if (writable && !stickyShared) throw codeError(`writable update directory: ${current}`, "EJOURNALOWNER");
    if (stat.uid !== 0 && stat.uid !== uid && !stickyShared) throw codeError(`foreign-owned update directory: ${current}`, "EJOURNALOWNER");
  }
  return target;
}

/**
 * The home as every part of an update names it. A person may link the whole home elsewhere, and state
 * snapshots already record its real path. Links below the home stay refused.
 */
export function activationHome(home) {
  const path = absolutePath(home, "home");
  try { return realpathSync.native(path); }
  catch (error) { if (error?.code === "ENOENT") return path; throw error; }
}

/** Reject a link or junction in every existing component of a path. */
export function assertNoLinkPath(path, { allowMissingLeaf = true } = {}) {
  const target = absolutePath(path, "path");
  const root = parse(target).root;
  const parts = target.slice(root.length).split(sep === "\\" ? /[\\/]+/ : /\/+/).filter(Boolean);
  let current = root;
  for (let index = 0; index < parts.length; index += 1) {
    current = join(current || sep, parts[index]);
    let stat;
    try { stat = lstatSync(current); } catch (error) {
      if (error?.code === "ENOENT" && allowMissingLeaf) break;
      throw error;
    }
    if (stat.isSymbolicLink()) throw codeError(`symbolic link in update path: ${current}`, "EJOURNALLINK");
  }
  return target;
}

export function journalPath(home, kind = UPDATE_JOURNAL_KIND) {
  const pair = JOURNAL_FILES[kind];
  if (!pair) throw codeError(`unknown activation journal kind: ${kind}`, "EJOURNALKIND");
  const root = assertNoLinkPath(home, { allowMissingLeaf: false });
  assertSecureDirectory(root);
  const path = join(root, pair[0], pair[1]);
  const safe = assertNoLinkPath(path, { allowMissingLeaf: true });
  const updateDir = dirname(safe);
  if (existsSync(updateDir)) assertSecureDirectory(updateDir);
  return safe;
}

export function journalLockPath(home) {
  return assertNoLinkPath(join(dirname(journalPath(home)), LOCK_FILE), { allowMissingLeaf: true });
}

export function attemptDirectory(home, attempt, kind = UPDATE_JOURNAL_KIND) {
  if (typeof attempt !== "string" || !UUID_RE.test(attempt)) throw codeError("invalid update attempt", "EJOURNALATTEMPT");
  return join(dirname(journalPath(home, kind)), ATTEMPTS_DIR, attempt);
}

function readBytes(path, maxBytes, fs) {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);
  const fd = retryWindowsTransientFs(() => openSync(path, flags), fs);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) throw codeError("activation record is not a bounded regular file", "EJOURNALFORMAT");
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) throw codeError("activation record read was truncated", "EJOURNALFORMAT");
      offset += count;
    }
    return new Uint8Array(bytes);
  } finally { closeSync(fd); }
}

function decodeJson(bytes) {
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return { type: "malformed" }; }
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? { type: "json", value } : { type: "malformed" };
  } catch { return { type: "malformed" }; }
}

function validRoot(value) {
  return typeof value === "string" && isAbsolute(value) && resolve(value) === value;
}

function validKnownRecord(value, expectedKind) {
  if (value?.schema !== ACTIVATION_JOURNAL_SCHEMA || value?.kind !== expectedKind) return false;
  if (typeof value.attempt !== "string" || !UUID_RE.test(value.attempt)) return false;
  if (!Number.isSafeInteger(value.revision) || value.revision < 0) return false;
  if (!PHASES.has(value.phase)) return false;
  const awaitingStage = ["pre_snapshot", "pre_spawn", "cancelled", "recovery_required"].includes(value.phase) && value.to?.identity === undefined;
  if (!value.to || typeof value.to !== "object" || !validRoot(value.to.root)
    || !awaitingStage && (typeof value.to.version !== "string" || value.to.version.length === 0
    || typeof value.to.identity !== "string" || value.to.identity.length === 0)) return false;
  if (value.from === undefined && expectedKind === UPDATE_JOURNAL_KIND) return false;
  if (value.from !== undefined && (value.from === null || typeof value.from !== "object")) return false;
  if (value.from !== undefined && (!validRoot(value.from.root) || typeof value.from.version !== "string" || value.from.version.length === 0
    || typeof value.from.identity !== "string" || value.from.identity.length === 0)) return false;
  if (value.snapshot !== undefined && (!validRoot(value.snapshot) || basename(value.snapshot) !== `update-${value.attempt}`
    || basename(dirname(value.snapshot)) !== "backups")) return false;
  if (value.snapshotPolicy !== undefined && !["required", "not-required"].includes(value.snapshotPolicy)) return false;
  if ((value.snapshotPolicy === "required") !== (value.snapshot !== undefined)) return false;
  if (value.startAttempts !== undefined && (!Array.isArray(value.startAttempts) || value.startAttempts.some(item =>
    !item || typeof item.id !== "string" || !item.id || !(Number.isFinite(item.at) || typeof item.at === "string")
    || (item.slot !== undefined && !["new", "old", "vacant", "unknown"].includes(item.slot))))) return false;
  if (value.previousTrees !== undefined && (!Array.isArray(value.previousTrees) || value.previousTrees.some(tree =>
    !tree || !validRoot(tree.root) || typeof tree.version !== "string" || !tree.version || typeof tree.identity !== "string" || !tree.identity))) return false;
  if (value.rollbackPrepared !== undefined && (!Number.isSafeInteger(value.rollbackPrepared) || value.rollbackPrepared < 0)) return false;
  return true;
}

function checkSnapshotBinding(record, home) {
  if (record.snapshot === undefined) return true;
  if (record.snapshot !== join(home, "backups", `update-${record.attempt}`)) return false;
  assertNoLinkPath(record.snapshot);
  return true;
}

// Only the staged tree can supply the target inode. Pin it exactly once before moving live.
function targetMatches(prior, target, phase) {
  if (sameInstallIdentity(prior.to, target)) return true;
  return prior.phase === "pre_spawn" && phase === "activating" && prior.to.identity === undefined
    && prior.to.root === target?.root && (!prior.to.version || prior.to.version === target.version)
    && typeof target.identity === "string" && target.identity.length > 0;
}

function classifyBytes(bytes, expectedKind) {
  const decoded = decodeJson(bytes);
  if (decoded.type !== "json") return { status: "malformed", raw: bytes };
  if (decoded.value.schema !== ACTIVATION_JOURNAL_SCHEMA || decoded.value.kind !== expectedKind) {
    return { status: "unknown", raw: bytes, value: decoded.value };
  }
  if (!validKnownRecord(decoded.value, expectedKind)) return { status: "malformed", raw: bytes, value: decoded.value };
  return { status: "known", raw: bytes, value: decoded.value };
}

function scoped(record, scopeRoot) {
  if (!scopeRoot) return true;
  const root = assertNoLinkPath(scopeRoot, { allowMissingLeaf: false });
  return inside(resolve(record.to.root), root) && (!record.from?.root || inside(resolve(record.from.root), root));
}

/** Read without rewriting. Unknown and malformed bytes are returned exactly as read. */
export function readActivationJournal({ home, kind = UPDATE_JOURNAL_KIND, scopeRoot, fs } = {}) {
  const path = journalPath(home, kind);
  try {
    const result = classifyBytes(readBytes(path, JOURNAL_MAX_BYTES, fs), kind);
    if (result.status === "known" && !checkSnapshotBinding(result.value, home)) return { ...result, status: "malformed", path };
    if (result.status === "known" && !scoped(result.value, scopeRoot)) {
      return { ...result, status: "out_of_scope", path, reason: "journal.to.root is outside the selected scope" };
    }
    return { ...result, path };
  } catch (error) {
    if (error?.code === "ENOENT") return { status: "absent", path };
    if (error?.code === "EJOURNALLINK") throw error;
    // Too large, or no regular file. That is a damaged record, while an I/O error leaves its content unknown.
    if (error?.code === "EJOURNALFORMAT" || error?.code === "EISDIR") return { status: "malformed", path, error };
    return { status: "unreadable", path, error };
  }
}

function durableDirectory(path, fs) {
  if (process.platform === "win32") return;
  const open = fs.openSync ?? openSync;
  const sync = fs.fsyncSync ?? fsyncSync;
  const close = fs.closeSync ?? closeSync;
  const fd = open(path, "r");
  try { sync(fd); } finally { close(fd); }
}

function durableWrite(path, bytes, { fs = {}, mode = 0o600, replace = true } = {}) {
  const open = fs.openSync ?? openSync;
  const write = fs.writeFileSync ?? writeFileSync;
  const sync = fs.fsyncSync ?? fsyncSync;
  const close = fs.closeSync ?? closeSync;
  const rename = fs.renameSync ?? renameSync;
  const remove = fs.unlinkSync ?? unlinkSync;
  const link = fs.linkSync ?? linkSync;
  const parent = dirname(path);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  let fd;
  try {
    fd = open(temporary, "wx", mode);
    write(fd, bytes);
    sync(fd);
    close(fd);
    fd = undefined;
    if (replace) retryWindowsTransientFs(() => rename(temporary, path), fs);
    else {
      retryWindowsTransientFs(() => link(temporary, path), fs);
      retryWindowsTransientFs(attempt => { try { remove(temporary); } catch (error) { if (attempt === 0 || error?.code !== "ENOENT") throw error; } }, fs);
    }
    durableDirectory(parent, fs);
  } catch (error) {
    // The first error is what the caller has to see. Neither step below changes the record that is in place.
    if (fd !== undefined) { try { close(fd); } catch { /* the descriptor goes with the process */ } }
    try { remove(temporary); } catch { /* nothing reads a temporary file with a random name */ }
    throw error;
  }
}

function recordBytes(record) {
  return Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
}

function sameInstallIdentity(left, right) {
  return left?.root === right?.root && left?.version === right?.version && left?.identity === right?.identity;
}

function archiveBytes(path, bytes, fs) {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > JOURNAL_MAX_BYTES) throw codeError("recovery archive is not a bounded regular file", "EJOURNALARCHIVE");
    const existing = readBytes(path, JOURNAL_MAX_BYTES, fs);
    if (Buffer.compare(Buffer.from(existing), Buffer.from(bytes)) === 0) return;
    throw codeError("recovery archive contains different bytes", "EJOURNALARCHIVE");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    durableWrite(path, bytes, { fs, replace: false });
    const written = readBytes(path, JOURNAL_MAX_BYTES, fs);
    if (Buffer.compare(Buffer.from(written), Buffer.from(bytes)) !== 0) throw codeError("recovery archive readback mismatch", "EJOURNALREADBACK");
  }
}

function lockSnapshot(fs, path) {
  try {
    const stat = lstatSync(path);
    const owner = stat.isDirectory() ? join(path, "claim.json") : path;
    if (!stat.isDirectory() && (!stat.isFile() || stat.size > LOCK_MAX_BYTES)) return null;
    if (stat.isDirectory() && !lstatSync(owner).isFile()) return null;
    const record = JSON.parse(new TextDecoder().decode(readBytes(owner, LOCK_MAX_BYTES, fs)));
    return { record, ownerPath: owner, dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs };
  } catch { return null; }
}

function lockRecord(fs, path) { return lockSnapshot(fs, path)?.record ?? null; }

function sameFile(path, snapshot) {
  try {
    const current = lstatSync(path);
    return current.dev === snapshot.dev && current.ino === snapshot.ino && current.size === snapshot.size && current.mtimeMs === snapshot.mtimeMs;
  } catch { return false; }
}

function holderState(record, options) {
  if (!record || !Number.isSafeInteger(record.pid) || record.pid <= 0) return "unknown";
  if (options.processAlive) return options.processAlive(record.pid) ? "alive" : "gone";
  const observed = observeRecordedHolder({ pid: record.pid, startTime: record.startId, ownerScope: record.ownerScope }, { ...options, ownScope: options.ownScope });
  return observed === "gone" ? "gone" : observed === "alive" ? "alive" : "unknown";
}

function lockBusy(path, record, now) {
  const remaining = Number.isFinite(record?.expiresAt) ? Math.max(0, record.expiresAt - now) : null;
  const suffix = remaining === null ? "" : `, ${Math.ceil(remaining / 1000)}s remaining`;
  return codeError(`update activation is owned by PID ${record?.pid ?? "unknown"}${suffix}`, "EJOURNALBUSY", {
    holder: record,
    remainingMs: remaining,
    recoveryPath: `${path}.takeover.${record?.token ?? "unknown"}`,
  });
}

function removeTakeoverClaim(path, parent, fs) {
  retryWindowsTransientFs(() => { try { (fs.unlinkSync ?? unlinkSync)(join(path, "claim.json")); } catch (error) { if (error?.code !== "ENOENT") throw error; } }, fs);
  retryWindowsTransientFs(() => { try { (fs.rmdirSync ?? rmdirSync)(path); } catch (error) { if (error?.code !== "ENOENT") throw error; } }, fs);
  durableDirectory(parent, fs);
}

function validClaimRecord(record) {
  return record && Number.isSafeInteger(record.pid) && record.pid > 0 && record.pid <= 0x7fffffff
    && (validStartId(record.startId) || (record.startId === null && (process.platform === "darwin" || process.platform === "win32")))
    && typeof record.token === "string" && UUID_RE.test(record.token)
    && validOwnerScope(record.ownerScope)
    && Number.isFinite(record.acquiredAt);
}

// Node cannot read creation identities on Darwin or Windows. A boolean PID
// probe cannot establish same-space ESRCH, so always use the scoped observer.
function activationHolderState(record, options) {
  return holderState(record, record.startId === null ? { ownScope: options.ownScope } : options);
}

function validOwnerScope(scope) {
  if (!scope || typeof scope !== "object" || Array.isArray(scope)) return false;
  if (scope.unprovable === true) return Object.keys(scope).every(key => key === "unprovable");
  if (typeof scope.host !== "string" || scope.host.length === 0) return false;
  return Object.keys(scope).every(key => ["host", "boot", "network", "container", "pidNamespace"].includes(key)
    && typeof scope[key] === "string" && scope[key].length > 0);
}

function validStartId(value) {
  if (typeof value !== "string" || value.length > 128) return false;
  if (process.platform === "linux") return /^linux:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:(?:0|[1-9]\d{0,19})$/.test(value);
  if (process.platform === "darwin") return /^darwin:[1-9]\d{0,19}:(?:0|[1-9]\d{0,5})$/.test(value);
  if (process.platform === "win32") return /^win32:[1-9]\d{0,18}$/.test(value);
  return false;
}

function validLockRecord(record, { home, kind } = {}) {
  return validClaimRecord(record) && record.schema === 1
    && (record.kind === UPDATE_JOURNAL_KIND || record.kind === ENGINE_JOURNAL_KIND)
    && (!kind || record.kind === kind) && typeof record.home === "string" && isAbsolute(record.home)
    && (!home || record.home === home) && Number.isFinite(record.expiresAt);
}

function deadLock(context) {
  const { path, home, now, fs } = context;
  const lock = lockSnapshot(fs, path);
  if (!lock) {
    try { lstatSync(path); } catch (error) { if (error?.code === "ENOENT") return null; throw error; }
    throw codeError("activation lock evidence is unreadable", "EJOURNALUNKNOWN");
  }
  if (lock.ownerPath !== path || !validLockRecord(lock.record, { home })) {
    throw codeError("activation lock evidence belongs to another or unknown home", "EJOURNALUNKNOWN");
  }
  if (activationHolderState(lock.record, context) !== "gone") throw lockBusy(path, lock.record, now());
  return lock;
}

function unchanged(path, before, after) {
  return before && after && sameFile(path, before) && sameFile(path, after)
    && JSON.stringify(before.record) === JSON.stringify(after.record);
}

function changedOwner() {
  return codeError("activation lock or claim changed during takeover", "EJOURNALCAS");
}

// A published claim at .takeover.A with token B is an edge A -> B. A
// claimant that dies leaves this edge in place until the lock is replaced.
// A complete temporary directory is a barrier too, but never extends the chain. An unfinished one is what a killed
// claimant left before it published. It gives nobody a right, because publishing checks everything again.
function deadClaims(context, ours) {
  const { path, fs, now } = context;
  const prefix = basename(path) + ".takeover.";
  const claims = new Map();
  let found = false;
  for (const name of readdirSync(dirname(path))) {
    if (!name.startsWith(prefix)) continue;
    const [target, temporary] = name.slice(prefix.length).split(".tmp.");
    const file = join(dirname(path), name);
    const snapshot = lockSnapshot(fs, file);
    if (!snapshot) {
      if (temporary !== undefined && file !== ours?.file) continue;
      if (existsSync(join(file, "claim.json"))) throw codeError("takeover claim evidence is malformed or unreadable", "EJOURNALUNKNOWN");
      throw codeError("takeover claim has no positive owner-death evidence", "EJOURNALUNKNOWN");
    }
    if (snapshot.ownerPath !== join(file, "claim.json") || !validClaimRecord(snapshot.record)
      || !UUID_RE.test(target) || readdirSync(file).length !== 1) {
      throw codeError("takeover claim evidence is incomplete", "EJOURNALUNKNOWN");
    }
    if (temporary !== undefined && (temporary !== snapshot.record.token || name !== prefix + target + ".tmp." + temporary)) {
      throw codeError("takeover claim token does not match its publication name", "EJOURNALUNKNOWN");
    }
    if (file === ours?.file) {
      if (!unchanged(file, ours.snapshot, snapshot)) throw changedOwner();
      found = true;
      continue;
    }
    if (activationHolderState(snapshot.record, context) !== "gone") throw lockBusy(path, snapshot.record, now());
    claims.set(file, snapshot);
  }
  if (ours && !found) throw changedOwner();
  return claims;
}

function claimChain(path, token, claims) {
  const chain = new Set();
  let file = path + ".takeover." + token;
  while (claims.has(file)) {
    if (chain.has(file)) throw codeError("cyclic takeover claim chain", "EJOURNALUNKNOWN");
    chain.add(file);
    file = path + ".takeover." + claims.get(file).record.token;
  }
  return { chain, file };
}

function verifyClaims(context, before, ours) {
  const after = deadClaims(context, ours);
  if (before.size !== after.size) throw changedOwner();
  for (const [file, snapshot] of before) {
    if (!unchanged(file, snapshot, after.get(file))) throw changedOwner();
  }
}

function retireClaim(file, snapshot, fs) {
  if (!unchanged(file, snapshot, lockSnapshot(fs, file))) throw changedOwner();
  // Move the complete directory out of the publication slot before unlinking
  // claim.json. POSIX rename can replace an empty directory.
  const temporary = basename(file).includes(".tmp.")
    ? file : file + ".tmp." + snapshot.record.token;
  if (temporary !== file) retryWindowsTransientFs(() => (fs.renameSync ?? renameSync)(file, temporary), fs);
  removeTakeoverClaim(temporary, dirname(file), fs);
}

function writeOwner(fd, record, fs) {
  try {
    (fs.writeFileSync ?? writeFileSync)(fd, recordBytes(record));
    (fs.fsyncSync ?? fsyncSync)(fd);
  } finally { (fs.closeSync ?? closeSync)(fd); }
}

function withClaim(context, file, operation) {
  const { path, fs, writer, now } = context;
  const { pid, startId, ownerScope, acquiredAt } = writer;
  const claim = { pid, startId, ownerScope, acquiredAt, token: randomUUID() };
  const temporary = file + ".tmp." + claim.token;
  mkdirSync(temporary, { mode: 0o700 });
  let published = false;
  let snapshot;
  try {
    const fd = (fs.openSync ?? openSync)(join(temporary, "claim.json"), "wx", 0o600);
    writeOwner(fd, claim, fs);
    durableDirectory(temporary, fs);
    durableDirectory(dirname(path), fs);
    snapshot = lockSnapshot(fs, temporary);
    if (!snapshot || JSON.stringify(snapshot.record) !== JSON.stringify(claim)) throw changedOwner();
    try {
      retryWindowsTransientFs(() => { if (existsSync(file)) throw lockBusy(path, lockRecord(fs, file), now()); (fs.renameSync ?? renameSync)(temporary, file); }, fs);
    } catch (error) {
      if (error?.code !== "EJOURNALBUSY" && existsSync(file)) throw lockBusy(path, lockRecord(fs, file), now());
      throw error;
    }
    published = true;
    durableDirectory(dirname(path), fs);
    return operation({ file, snapshot });
  } finally {
    if (published) retireClaim(file, snapshot, fs);
    else removeTakeoverClaim(temporary, dirname(path), fs);
  }
}

function lockWriter({ home, kind, processIdentity, ownScope, now, leaseMs }) {
  const identity = processIdentity ?? selfHolderIdentity({ ownScope: ownScope ?? ownerScope() });
  const acquiredAt = now();
  const record = {
    schema: 1, kind, home, pid: process.pid,
    startId: identity.startTime ?? identity.startId ?? null,
    ownerScope: ownScope ?? identity.ownerScope,
    token: randomUUID(), acquiredAt, expiresAt: acquiredAt + leaseMs,
  };
  if (process.platform === "linux" && !validStartId(record.startId)) {
    throw codeError("Linux activation lock requires a readable process start identity", "EJOURNALIDENTITY");
  }
  if (!validLockRecord(record, { home, kind }) || recordBytes(record).length > LOCK_MAX_BYTES) {
    throw codeError("invalid activation lock writer identity or lease", "EJOURNALIDENTITY");
  }
  return Object.freeze(record);
}

/** Acquire the update lock. Age never makes a live or unknown owner stale. */
export function acquireActivationLock({ home, kind = UPDATE_JOURNAL_KIND, now = Date.now, leaseMs = DEFAULT_LOCK_LEASE_MS, processIdentity, fs = {}, processAlive, ownScope } = {}) {
  const path = journalLockPath(home);
  const parent = dirname(path);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  durableDirectory(dirname(parent), fs);
  const writer = lockWriter({ home: absolutePath(home, "home"), kind, processIdentity, ownScope, now, leaseMs });
  const context = { path, home: writer.home, writer, fs, processAlive, ownScope: writer.ownerScope, now };
  const existing = deadLock(context);
  const claims = deadClaims(context);
  const temporary = path + "." + writer.token + ".tmp";
  let published = false;
  let pending = false;
  let snapshot;
  const publish = ours => {
    if (existing) {
      verifyClaims(context, claims, ours);
      if (!unchanged(path, existing, deadLock(context))) throw changedOwner();
      retryWindowsTransientFs(() => { if (unchanged(path, existing, deadLock(context))) (fs.unlinkSync ?? unlinkSync)(path); }, fs);
      durableDirectory(parent, fs);
    }
    try { retryWindowsTransientFs(() => (fs.linkSync ?? linkSync)(temporary, path), fs); }
    catch (error) {
      if (error?.code === "EEXIST") throw lockBusy(path, lockRecord(fs, path), now());
      throw error;
    }
    published = true;
    retryWindowsTransientFs(attempt => { try { (fs.unlinkSync ?? unlinkSync)(temporary); } catch (error) { if (attempt === 0 || error?.code !== "ENOENT") throw error; } }, fs);
    pending = false;
    durableDirectory(parent, fs);
    verifyClaims(context, claims, ours);
    const handle = createLockHandle(path, writer, fs, snapshot);
    handle.assertHeld();
    for (const [file, snapshot] of claims) retireClaim(file, snapshot, fs);
    return handle;
  };
  try {
    const fd = (fs.openSync ?? openSync)(temporary, "wx", 0o600);
    pending = true;
    writeOwner(fd, writer, fs);
    snapshot = lockSnapshot(fs, temporary);
    if (!snapshot || JSON.stringify(snapshot.record) !== JSON.stringify(writer)) {
      throw codeError("activation lock readback mismatch", "EJOURNALREADBACK");
    }
    if (!existing) return publish();
    const { file } = claimChain(path, existing.record.token, claims);
    return withClaim(context, file, publish);
  } catch (error) {
    if (published && unchanged(path, snapshot, lockSnapshot(fs, path))) {
      unlinkSync(path);
      durableDirectory(parent, fs);
    }
    throw error;
  } finally {
    if (pending && existsSync(temporary)) unlinkSync(temporary);
  }
}

function createLockHandle(path, record, fs, snapshot) {
  let released = false;
  const assertHeld = () => {
    if (released) throw codeError("activation lock is released", "EJOURNALLOCK");
    if (!unchanged(path, snapshot, lockSnapshot(fs, path))) throw codeError("activation lock is no longer held", "EJOURNALLOCK");
  };
  const handle = Object.freeze({
    path,
    home: record.home,
    kind: record.kind,
    token: record.token,
    record,
    assertHeld,
    release() {
      if (released) return;
      retryWindowsTransientFs(() => { if (unchanged(path, snapshot, lockSnapshot(fs, path))) { (fs.unlinkSync ?? unlinkSync)(path); durableDirectory(dirname(path), fs); } }, fs);
      released = true;
    },
  });
  LOCK_HANDLES.add(handle);
  return handle;
}

export function inspectActivationLock({ home, kind = UPDATE_JOURNAL_KIND, now = Date.now, processAlive, ownScope } = {}) {
  const path = journalLockPath(home);
  const record = lockRecord({}, path);
  if (record && !validLockRecord(record, { home: absolutePath(home, "home") })) return { status: "unknown", path, record: null, reason: "lock record is incomplete or belongs to another home" };
  if (!record) {
    const claims = (() => { try { return readdirSync(dirname(path)).filter(name => name.startsWith(`${basename(path)}.takeover.`)); } catch { return []; } })();
    return { status: existsSync(path) ? "unknown" : claims.length > 0 ? "abandoned_claim" : "free", path, record: null, claims };
  }
  const scope = ownScope ?? (() => { try { return ownerScope(); } catch { return undefined; } })();
  const state = activationHolderState(record, { processAlive, ownScope: scope });
  return { status: state, path, record, remainingMs: Number.isFinite(record.expiresAt) ? Math.max(0, record.expiresAt - now()) : null };
}

/** Explicit recovery may retire only an orphan. A referenced claim requires lock takeover. */
export function clearAbandonedActivationClaim({ home, token, processAlive, ownScope, force = false } = {}) {
  if (typeof token !== "string" || !UUID_RE.test(token)) throw codeError("invalid takeover claim token", "EJOURNALCLAIM");
  const path = journalLockPath(home);
  const writer = lockWriter({ home: absolutePath(home, "home"), kind: UPDATE_JOURNAL_KIND, ownScope, now: Date.now, leaseMs: DEFAULT_LOCK_LEASE_MS });
  const context = { path, home: writer.home, writer, fs: {}, processAlive, ownScope: writer.ownerScope, now: Date.now };
  const lock = deadLock(context);
  const claims = deadClaims(context);
  const file = path + ".takeover." + token;
  const claim = claims.get(file);
  if (!claim) throw codeError("takeover claim is absent", "EJOURNALUNKNOWN");
  if (lock && claimChain(path, lock.record.token, claims).chain.has(file)) {
    throw codeError("takeover claim is still referenced by the current lock", "EJOURNALCAS");
  }
  const successor = claimChain(path, token, claims).file;
  return withClaim(context, successor, ours => {
    verifyClaims(context, claims, ours);
    const current = deadLock(context);
    if (lock ? !unchanged(path, lock, current) : current) throw changedOwner();
    retireClaim(file, claim, context.fs);
    return true;
  });
}

function requireLock(lock, home, kind) {
  if (!lock || !LOCK_HANDLES.has(lock) || typeof lock.assertHeld !== "function") throw codeError("activation journal mutation requires its owner lock", "EJOURNALLOCK");
  if (lock.home !== absolutePath(home, "home") || lock.kind !== kind) throw codeError("activation lock is for another home or journal kind", "EJOURNALLOCK");
  lock.assertHeld();
}

export function assertActivationLock(lock, home, kind = UPDATE_JOURNAL_KIND) {
  requireLock(lock, home, kind);
  return lock;
}

function readKnownForMutation(home, kind, scopeRoot, fs) {
  const result = readActivationJournal({ home, kind, scopeRoot, fs });
  if (!["absent", "known"].includes(result.status)) throw codeError("activation journal is unknown or unusable", "EJOURNALUNKNOWN", { result });
  return result;
}

/** Publish a known record and verify its bytes before any directory move. */
function publishActivationJournalInternal({ home, kind = UPDATE_JOURNAL_KIND, record, lock, scopeRoot, replaces, fs = {} } = {}) {
  requireLock(lock, home, kind);
  if (!scopeRoot) throw codeError("journal mutation requires an installation scope", "EJOURNALSCOPE");
  if (!validKnownRecord(record, kind) || !checkSnapshotBinding(record, home)) throw codeError("invalid activation journal record", "EJOURNALFORMAT");
  if (!scoped(record, scopeRoot)) throw codeError("journal.to.root is outside the selected scope", "EJOURNALSCOPE");
  assertNoLinkPath(record.to.root, { allowMissingLeaf: true });
  if (record.from?.root !== undefined) {
    if (!validRoot(record.from.root)) throw codeError("journal.from.root must be absolute", "EJOURNALPATH");
    assertNoLinkPath(record.from.root, { allowMissingLeaf: true });
    if (!inside(resolve(record.from.root), resolve(scopeRoot))) throw codeError("journal.from.root is outside the selected scope", "EJOURNALSCOPE");
  }
  const path = journalPath(home, kind);
  const existing = readActivationJournal({ home, kind, scopeRoot, fs });
  if (existing.status === "absent" && (!["pre_snapshot", "activating"].includes(record.phase) || record.revision !== 0)) throw codeError("new activation journal must start at pre_snapshot or activating with revision zero", "EJOURNALPHASE");
  // beginActivationJournal archived exactly these bytes.
  const archived = replaces !== undefined && ["known", "out_of_scope"].includes(existing.status) && Buffer.compare(Buffer.from(existing.raw), Buffer.from(replaces)) === 0;
  if (existing.status !== "absent" && !archived && !(existing.status === "known" && existing.value.attempt === record.attempt && existing.value.revision + 1 === record.revision)) {
    throw codeError("activation journal already contains an active or unknown record", "EJOURNALUNKNOWN", { result: existing });
  }
  if (existing.status === "known" && existing.value.attempt === record.attempt && existing.value.revision + 1 === record.revision
    && !PHASE_TRANSITIONS[existing.value.phase]?.has(record.phase)) throw codeError("activation journal phase transition is not allowed", "EJOURNALPHASE");
  if (existing.status === "known" && existing.value.attempt === record.attempt && existing.value.revision + 1 === record.revision
    && (!targetMatches(existing.value, record.to, record.phase) || !sameInstallIdentity(existing.value.from, record.from))) {
    throw codeError("activation journal installation identity is immutable", "EJOURNALIDENTITY");
  }
  if (existing.status === "known" && existing.value.attempt === record.attempt
    && (existing.value.snapshot !== record.snapshot || existing.value.snapshotPolicy !== record.snapshotPolicy)) {
    throw codeError("activation journal snapshot binding is immutable", "EJOURNALSNAPSHOT");
  }
  const bytes = recordBytes(record);
  if (bytes.length > JOURNAL_MAX_BYTES) throw codeError("activation journal exceeds its size bound", "EJOURNALFORMAT");
  // The folder of a first record may be new, and only its parent can make that durable.
  if (existing.status === "absent") durableDirectory(dirname(dirname(path)), fs);
  durableWrite(path, bytes, { fs });
  const verify = readActivationJournal({ home, kind, scopeRoot, fs });
  if (verify.status !== "known" || Buffer.compare(Buffer.from(verify.raw), bytes) !== 0) throw codeError("activation journal readback mismatch", "EJOURNALREADBACK");
  return verify.value;
}

export function publishActivationJournal(options = {}) {
  const { replaces: _ignored, ...publicOptions } = options;
  return publishActivationJournalInternal(publicOptions);
}

/** CAS by attempt and revision. A mismatch is re-read and returned to the caller. */
export function transitionActivationJournal({ home, kind = UPDATE_JOURNAL_KIND, expectedAttempt, expectedRevision, patch = {}, lock, scopeRoot, fs = {} } = {}) {
  requireLock(lock, home, kind);
  const current = readKnownForMutation(home, kind, scopeRoot, fs);
  if (current.status === "absent") throw codeError("activation journal is absent", "EJOURNALABSENT");
  const record = current.value;
  if (record.attempt !== expectedAttempt || record.revision !== expectedRevision) {
    throw codeError("activation journal compare-and-swap mismatch", "EJOURNALCAS", { current: record, reread: current });
  }
  if ((patch.to && !targetMatches(record, patch.to, patch.phase)) || (patch.from && !sameInstallIdentity(patch.from, record.from))) {
    throw codeError("activation journal installation identity is immutable", "EJOURNALIDENTITY");
  }
  if (Object.hasOwn(patch, "snapshot") && patch.snapshot !== record.snapshot) throw codeError("activation journal snapshot binding is immutable", "EJOURNALSNAPSHOT");
  if (Object.hasOwn(patch, "snapshotPolicy") && patch.snapshotPolicy !== record.snapshotPolicy) throw codeError("activation journal snapshot policy is immutable", "EJOURNALSNAPSHOT");
  if (!PHASE_TRANSITIONS[record.phase]?.has(patch.phase ?? record.phase)) throw codeError("activation journal phase transition is not allowed", "EJOURNALPHASE");
  const next = { ...record, ...patch, revision: record.revision + 1, attempt: record.attempt, schema: record.schema, kind: record.kind };
  const starts = next.startAttempts;
  if (Array.isArray(starts) && starts.length > START_ATTEMPTS_KEPT) next.startAttempts = [starts[0], ...starts.slice(1 - START_ATTEMPTS_KEPT)];
  return publishActivationJournal({ home, kind, record: next, lock, scopeRoot, fs });
}

/** Begin a fresh attempt after an absent, closed, cancelled or archived recovery record. */
/**
 * One home can serve another installation after a move, a new npm prefix or a change of the package manager. The
 * record that the earlier one left may be archived once its attempt is final or its package folders are gone.
 */
function requireLapsed(record) {
  if (TERMINAL_PHASES.has(record.phase) || !existsSync(record.to.root) && !(record.from && existsSync(record.from.root))) return;
  // A start settles an npm update. Bun and pnpm replace their own packages, so only their next update settles one.
  const settle = ["bun", "pnpm"].includes(record.manager) ? "Run 'ocx update' from it again" : "Start it once";
  throw codeError("another installation in " + record.to.root + " has an unfinished update. " + settle + " or remove it, then update again", "EJOURNALBUSY");
}

/** Only a caller that found the current record to belong to another installation may pass foreign. */
export function beginActivationJournal({ home, kind = UPDATE_JOURNAL_KIND, record, lock, integrity, scopeRoot, foreign = false, fs = {} } = {}) {
  requireLock(lock, home, kind);
  const current = readActivationJournal({ home, kind, scopeRoot, fs });
  if (current.status === "absent") return publishActivationJournal({ home, kind, record, lock, scopeRoot, fs });
  if (current.status !== "known" && !(foreign && current.status === "out_of_scope")) throw codeError("cannot begin over an unknown activation journal", "EJOURNALUNKNOWN", { result: current });
  if (foreign) requireLapsed(current.value);
  else if (!TERMINAL_PHASES.has(current.value.phase)) throw codeError("activation attempt is already active", "EJOURNALBUSY");
  if (current.value.phase === "recovery_required" && integrity?.() !== true) throw codeError("in-place installation failed integrity check", "EJOURNALINTEGRITY");
  if (record.attempt === current.value.attempt || !["pre_snapshot", "activating"].includes(record.phase) || record.revision !== 0) throw codeError("new activation attempt must start at pre_snapshot or activating with a new ID at revision zero", "EJOURNALATTEMPT");
  const archived = attemptDirectory(home, current.value.attempt, kind);
  assertNoLinkPath(dirname(dirname(archived)), { allowMissingLeaf: false });
  mkdirSync(dirname(archived), { recursive: true, mode: 0o700 });
  durableDirectory(dirname(dirname(archived)), fs);
  assertNoLinkPath(archived, { allowMissingLeaf: true });
  mkdirSync(archived, { recursive: true, mode: 0o700 });
  durableDirectory(dirname(archived), fs);
  archiveBytes(join(archived, "journal.json"), current.raw, fs);
  durableDirectory(archived, fs);
  return publishActivationJournalInternal({ home, kind, record, lock, scopeRoot, replaces: current.raw, fs });
}

/** Archive an interrupted record only after an integrity proof, then let the caller start a fresh attempt. */
export function archiveRecoveryJournal({ home, kind = UPDATE_JOURNAL_KIND, integrity, lock, scopeRoot, fs = {} } = {}) {
  requireLock(lock, home, kind);
  if (!scopeRoot) throw codeError("journal archive requires an installation scope", "EJOURNALSCOPE");
  const current = readActivationJournal({ home, kind, scopeRoot, fs });
  if (current.status !== "known" || current.value.phase !== "recovery_required") {
    throw codeError("recovery journal is not eligible for archival", "EJOURNALRECOVERY");
  }
  if (integrity?.() !== true) throw codeError("in-place installation failed integrity check", "EJOURNALINTEGRITY");
  if (!scoped(current.value, scopeRoot) || (current.value.from && !inside(resolve(current.value.from.root), resolve(scopeRoot)))) throw codeError("journal archive is outside the selected scope", "EJOURNALSCOPE");
  const attempt = attemptDirectory(home, current.value.attempt, kind);
  assertNoLinkPath(dirname(dirname(attempt)), { allowMissingLeaf: false });
  mkdirSync(dirname(attempt), { recursive: true, mode: 0o700 });
  assertNoLinkPath(attempt, { allowMissingLeaf: true });
  mkdirSync(attempt, { recursive: true, mode: 0o700 });
  durableDirectory(dirname(dirname(attempt)), fs);
  const archived = join(attempt, "journal.json");
  durableDirectory(dirname(attempt), fs);
  archiveBytes(archived, current.raw, fs);
  durableDirectory(attempt, fs);
  const archivedBytes = readBytes(archived, JOURNAL_MAX_BYTES, fs);
  if (Buffer.compare(Buffer.from(archivedBytes), Buffer.from(current.raw)) !== 0) throw codeError("recovery archive readback mismatch", "EJOURNALREADBACK");
  return { archived, record: current.value };
}

export function createUpdateRecord({ attempt = randomUUID(), revision = 0, phase = "activating", from, to, ...rest } = {}) {
  const record = { schema: ACTIVATION_JOURNAL_SCHEMA, kind: UPDATE_JOURNAL_KIND, attempt, revision, phase, ...(from ? { from } : {}), to, ...rest };
  if (!validKnownRecord(record, UPDATE_JOURNAL_KIND)) throw codeError("invalid update activation record", "EJOURNALFORMAT");
  return record;
}
