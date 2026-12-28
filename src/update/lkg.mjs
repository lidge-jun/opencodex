/**
 * Last-known-good and failed-install policy for the activation journal.
 *
 * This file owns names, identity predicates and the two-action rollback state machine. It does
 * not discover package-manager paths and it does not silently delete an unowned directory. The
 * caller supplies the guarded native move. Journal transitions require the actual owner lock.
 */
import { closeSync, constants as fsConstants, existsSync, fstatSync, fsyncSync, lstatSync, openSync, readSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { assertActivationLock, journalLockPath, readActivationJournal, transitionActivationJournal } from "./activation-journal.mjs";

export const LKG_PREFIX = ".ocx-lkg-";
export const FAILED_PREFIX = ".ocx-failed-";
export const ROLLBACK_PHASES = Object.freeze(["activating", "swapped", "probation", "rolling_back"]);

function error(message, code, details = {}) { return Object.assign(new Error(message), { code, ...details }); }
function durableCallback(callback, ...args) {
  if (typeof callback !== "function") throw error("missing durable rollback callback", "ELKGJOURNAL");
  const result = callback(...args);
  if (result && typeof result.then === "function") throw error("rollback callbacks must be synchronous", "ELKGJOURNAL");
  if (result === false) throw error("rollback callback refused", "ELKGJOURNAL");
  return result;
}

function durableDirectory(path, fs = {}) {
  if (process.platform === "win32") return;
  const open = fs.openSync ?? openSync;
  const sync = fs.fsyncSync ?? fsyncSync;
  const close = fs.closeSync ?? closeSync;
  const fd = open(path, "r");
  try { sync(fd); } finally { close(fd); }
}

export function durableMove(rename, from, to, fs = {}) {
  if (pathPresent(to)) throw error("rollback destination appeared before the move", "ELKGCOLLISION");
  durableCallback(rename, from, to);
  syncDirectories([dirname(from), dirname(to)], fs);
}

export function syncDirectories(paths, fs = {}) {
  for (const path of new Set(paths)) durableDirectory(path, fs);
}

const RESTORE_MARK = ".ocx-restore";

/**
 * Name the one folder that belongs back at the live path, before the first of two renames empties it. The Windows
 * service wrapper reads this when no launcher is left (src/service/windows-taskxml.ts). It cannot parse the journal,
 * and it must not run a kept version to ask it. findstr matches a whole line only with a Windows line end. A write
 * that is cut short matches nothing, and the live package is still in place then.
 */
export function markRestorable(scopeDir, name, fs = {}) {
  clearRestorable(assertTrustedDirectory(scopeDir));
  try {
    const fd = openSync(join(scopeDir, RESTORE_MARK), "wx", 0o600);
    try {
      (fs.writeFileSync ?? writeFileSync)(fd, name + "\r\n");
      (fs.fsyncSync ?? fsyncSync)(fd);
    } finally { closeSync(fd); }
    durableDirectory(scopeDir, fs);
  } catch (cause) {
    clearRestorable(scopeDir);
    throw cause;
  }
}

/** Only call this while a package is live. A mark that cannot be removed is ignored until the package folder is gone. */
export function clearRestorable(scopeDir) {
  try { unlinkSync(join(scopeDir, RESTORE_MARK)); } catch { /* usually there is none */ }
}

/** npm does not flush what it writes. After a power loss a renamed package could otherwise hold empty files. */
export function syncFiles(paths, fs = {}) {
  const sync = fs.fsyncSync ?? fsyncSync;
  for (const path of paths) {
    let fd;
    try {
      // Windows flushes only through a writable handle.
      fd = openSync(path, process.platform === "win32" ? "r+" : "r");
      sync(fd);
    } catch (cause) {
      // Windows refuses this while a scanner holds the file. Any other error means the file may not reach the disk.
      if (process.platform !== "win32" || !["EACCES", "EBUSY", "EPERM"].includes(cause?.code)) throw cause;
    } finally { if (fd !== undefined) closeSync(fd); }
  }
}

function safeSegment(value, label) {
  if (typeof value !== "string" || value.length === 0 || value.includes("/") || value.includes("\\") || value === "." || value === "..") {
    throw error(`invalid ${label}`, "ELKGNAME");
  }
  return value;
}

function safeAbsolute(path, label = "path") {
  if (typeof path !== "string" || !isAbsolute(path) || resolve(path) !== path) throw error(`${label} must be absolute and normalized`, "ELKGPATH");
  return path;
}

function inside(path, root) {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function pathPresent(path) {
  try { lstatSync(path); return true; } catch (cause) { if (cause?.code === "ENOENT") return false; throw cause; }
}

/** Check every existing path component. A missing final directory is acceptable to builders. */
export function assertTrustedDirectory(path, { allowMissing = false, uid = typeof process.getuid === "function" ? process.getuid() : undefined } = {}) {
  const target = safeAbsolute(path);
  const root = parse(target).root;
  const parts = target.slice(root.length).split(sep === "\\" ? /[\\/]+/ : /\/+/).filter(Boolean);
  let current = root;
  for (let index = 0; index < parts.length; index += 1) {
    current = join(current || sep, parts[index]);
    let entry;
    try { entry = lstatSync(current); }
    catch (cause) {
      if (allowMissing && index === parts.length - 1 && cause?.code === "ENOENT") return target;
      throw cause;
    }
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw error(`untrusted update directory: ${current}`, "ELKGLINK");
    const writable = process.platform !== "win32" && (entry.mode & 0o002) !== 0;
    const stickySharedAncestor = index < parts.length - 1 && entry.uid === 0 && (entry.mode & 0o1000) !== 0;
    if (writable && !stickySharedAncestor) throw error(`writable update directory: ${current}`, "ELKGOWNER");
    if (uid !== undefined && entry.uid !== undefined && entry.uid !== 0 && entry.uid !== uid && !stickySharedAncestor) {
      throw error(`foreign-owned update directory: ${current}`, "ELKGOWNER");
    }
  }
  return target;
}

export function lkgName(version, attempt = "") {
  safeSegment(version, "version");
  if (attempt !== "") safeSegment(attempt, "attempt");
  return `${LKG_PREFIX}${version}${attempt ? `-${attempt}` : ""}`;
}

export function failedName(attempt) {
  safeSegment(attempt, "attempt");
  return `${FAILED_PREFIX}${attempt}`;
}

/** Use the readable version name first, then add this attempt's suffix only on collision. */
export function chooseLkgName(scopeDir, version, attempt) {
  const root = assertTrustedDirectory(scopeDir);
  const plain = lkgName(version);
  try {
    const stat = lstatSync(join(root, plain));
    if (stat.isSymbolicLink()) throw error(`symbolic link occupies LKG name: ${plain}`, "ELKGLINK");
  } catch (cause) {
    if (cause?.code === "ENOENT") return plain;
    throw cause;
  }
  const suffixed = lkgName(version, safeSegment(attempt, "attempt"));
  try {
    const stat = lstatSync(join(root, suffixed));
    if (stat.isSymbolicLink()) throw error(`symbolic link occupies LKG name: ${suffixed}`, "ELKGLINK");
    throw error(`LKG collision for ${suffixed}`, "ELKGCOLLISION");
  } catch (cause) {
    if (cause?.code === "ENOENT") return suffixed;
    throw cause;
  }
}

export function failedPath(scopeDir, attempt) {
  return join(assertTrustedDirectory(scopeDir), failedName(attempt));
}

export function parseLkgName(name) {
  if (typeof name !== "string" || !name.startsWith(LKG_PREFIX)) return null;
  const value = name.slice(LKG_PREFIX.length);
  if (!value || value.includes("/") || value.includes("\\") || value === "." || value === "..") return null;
  const match = /^(.+?)(?:-([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}))?$/i.exec(value);
  return match ? { name, version: match[1], attempt: match[2] ?? "" } : null;
}

export function isRollbackEligible(journal, { legacyFirstUpdate = false, serviceDefinitionRegistered = false } = {}) {
  if (journal?.kind === "update" && journal?.schema === 1 && ROLLBACK_PHASES.includes(journal.phase)) return { eligible: true, reason: "journal-phase" };
  if (legacyFirstUpdate && serviceDefinitionRegistered && !journal) return { eligible: true, reason: "legacy-first-update" };
  return { eligible: false, reason: journal ? "journal-not-rollback-eligible" : "journal-absent" };
}

export function observedInstallIdentity(packageDir, { readVersion = defaultVersion, identity = defaultIdentity } = {}) {
  const root = safeAbsolute(packageDir, "package directory");
  assertTrustedDirectory(root);
  return { root, version: readVersion(root), identity: identity(root) };
}

function defaultVersion(root) {
  try {
    const path = join(root, "package.json");
    const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0));
    let value;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 256 * 1024) return undefined;
      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (count === 0) return undefined;
        offset += count;
      }
      value = JSON.parse(new TextDecoder().decode(bytes));
    } finally { closeSync(fd); }
    return typeof value?.version === "string" ? value.version : undefined;
  } catch { return undefined; }
}

function defaultIdentity(root) {
  try {
    // Exact integers: the Node launcher records this text and Bun compares it. Bun 1.2 cuts mtimeMs to whole
    // milliseconds, and a double rounds large file numbers.
    const stat = statSync(root, { bigint: true });
    // A copy written over the installed files leaves the time of the folder as it was, but not that of the manifest.
    const manifest = lstatSync(join(root, "package.json"), { bigint: true, throwIfNoEntry: false })?.mtimeNs ?? 0n;
    return `${stat.dev}:${stat.ino}:${stat.mtimeNs > manifest ? stat.mtimeNs : manifest}`;
  } catch { return undefined; }
}

export function externalInstallDecision(observed, expected) {
  if (!observed || !expected || typeof observed.version !== "string" || observed.version.length === 0
    || typeof expected.version !== "string" || expected.version.length === 0
    || typeof observed.identity !== "string" || observed.identity.length === 0
    || typeof expected.identity !== "string" || expected.identity.length === 0) return { cancelled: true, reason: "identity-unavailable" };
  const sameRoot = observed.root === expected.root;
  const sameVersion = observed.version === expected.version;
  // Device numbers may change on remount. Only discard that component from a complete tuple.
  const stable = id => /^\d+:\d+:\d+$/.test(id) ? id.slice(id.indexOf(":") + 1) : id;
  const sameIdentity = stable(observed.identity) === stable(expected.identity);
  return sameRoot && sameVersion && sameIdentity
    ? { cancelled: false, reason: "same-install" }
    : { cancelled: true, reason: "external-install-detected" };
}

/** The old tree is the only permissible source after a successful swap. */
export function swappedRollbackCheck({ packageDir, parkedDir, oldDir, journal, currentExpected, oldExpected, inspect = observedInstallIdentity, destinationExpectedAbsent = true } = {}) {
  const live = safeAbsolute(packageDir, "package directory");
  const parked = safeAbsolute(parkedDir, "parked directory");
  const old = safeAbsolute(oldDir, "old directory");
  assertTrustedDirectory(dirname(live));
  if (!destinationExpectedAbsent) {
    try { assertTrustedDirectory(live); } catch (cause) { return { status: "pending_reconciliation", phase: "missing-live", error: cause }; }
  }
  assertTrustedDirectory(dirname(parked));
  assertTrustedDirectory(old);
  if (existsSync(parked)) assertTrustedDirectory(parked);
  if (journal && (journal?.to?.root !== live || (journal?.from?.root !== undefined && journal.from.root !== old))) return { status: "cancelled", reason: "journal-root-mismatch" };
  if (destinationExpectedAbsent && pathPresent(live)) return { status: "cancelled", reason: "external-install-detected" };
  const current = inspect(parked);
  const prior = inspect(old);
  const parkedExpected = journal ? { root: parked, version: journal?.to?.version, identity: journal?.to?.identity } : { ...currentExpected, root: parked };
  const oldTreeExpected = journal ? { root: old, version: journal?.from?.version, identity: journal?.from?.identity } : { ...oldExpected, root: old };
  if (externalInstallDecision(current, parkedExpected).cancelled) return { status: "cancelled", reason: "parked-tree-changed" };
  if (externalInstallDecision(prior, oldTreeExpected).cancelled) return { status: "cancelled", reason: "old-tree-changed" };
  return { status: "ready", live, parked, old };
}

/**
 * Execute rollback's two moves. The second move is never attempted after a failed journal write or
 * after an external destination appears. A failed cancellation write leaves the post-park layout.
 */
export function rollbackTwoAction({ packageDir, parkedDir, oldDir, journal, lock, scopeRoot, journalHome, journalKind = "update", expectedRevision, legacyFirstUpdate = false, serviceDefinitionRegistered = false, currentExpected, oldExpected, inspect = observedInstallIdentity, rename, journalFs = {}, sleep = () => {} } = {}) {
  if (!lock || typeof lock.assertHeld !== "function") throw error("rollback requires the activation lock", "ELKGLOCK");
  lock.assertHeld();
  if (!isRollbackEligible(journal, { legacyFirstUpdate, serviceDefinitionRegistered }).eligible) {
    return { status: "refused", reason: "journal-not-rollback-eligible" };
  }
  if (!journal) return { status: "refused", reason: "rollback-journal-required" };
  const live = safeAbsolute(packageDir, "package directory");
  const parked = safeAbsolute(parkedDir, "parked directory");
  const old = safeAbsolute(oldDir, "old directory");
  if (!scopeRoot) return { status: "refused", reason: "rollback-scope-missing" };
  const scope = assertTrustedDirectory(scopeRoot);
  if (![live, parked, old].every(path => inside(path, scope))) return { status: "refused", reason: "rollback-out-of-scope" };
  assertTrustedDirectory(dirname(live));
  assertTrustedDirectory(dirname(parked));
  try {
    if (lstatSync(parked)) {
      if (journal?.phase === "rolling_back") return { status: "pending_reconciliation", phase: "parked", reason: "rollback-already-parked" };
      return { status: "cancelled", reason: "parked-destination-occupied" };
    }
  }
  catch (cause) { if (cause?.code !== "ENOENT") return { status: "cancelled", reason: "parked-destination-untrusted" }; }
  if (journal && (journal.to?.root !== live || journal.from?.root !== old)) return { status: "cancelled", reason: "journal-root-mismatch" };
  let currentRevision = expectedRevision;
  const journalHomePath = journalHome ? safeAbsolute(journalHome, "journal home") : undefined;
  if (journal) {
    if (!journalHomePath || !Number.isSafeInteger(expectedRevision)) {
      return { status: "refused", reason: "rollback-journal-binding-missing" };
    }
    try { assertActivationLock(lock, journalHomePath, journalKind); }
    catch (cause) { return { status: "refused", reason: "rollback-lock-invalid", error: cause }; }
    if (lock.path !== journalLockPath(journalHomePath)) return { status: "refused", reason: "rollback-journal-binding-missing" };
    const readFresh = () => {
      const observed = readActivationJournal({ home: journalHomePath, kind: journalKind, scopeRoot });
      return observed.status === "known" ? observed.value : undefined;
    };
    const fresh = readFresh();
    if (!fresh || fresh.schema !== 1 || fresh.kind !== "update" || fresh.attempt !== journal.attempt || fresh.revision !== expectedRevision
      || fresh.phase !== journal.phase || fresh.to?.root !== journal.to?.root || fresh.to?.version !== journal.to?.version
      || fresh.to?.identity !== journal.to?.identity || fresh.from?.root !== journal.from?.root
      || fresh.from?.version !== journal.from?.version || fresh.from?.identity !== journal.from?.identity) {
      return { status: "pending_reconciliation", phase: "pre-park", reason: "rollback-journal-changed" };
    }
    if (!inside(fresh.to?.root, scope) || !inside(fresh.from?.root, scope)) return { status: "refused", reason: "rollback-journal-out-of-scope" };
  }
  if (journal && parked !== join(dirname(live), failedName(journal.attempt))) return { status: "refused", reason: "parked-destination-out-of-scope" };
  assertTrustedDirectory(old);
  if (typeof rename !== "function") return { status: "pending_reconciliation", phase: "pre-park", reason: "missing-mutation-callback" };
  const durableTransition = (phase, patch = {}) => {
    if (!journal) throw error("rollback requires a durable activation journal", "ELKGJOURNAL");
    const current = readActivationJournal({ home: journalHomePath, kind: journalKind, scopeRoot });
    if (current.status !== "known" || current.value.attempt !== journal.attempt || current.value.revision !== currentRevision) {
      throw error("activation journal changed during rollback", "ELKGJOURNALCAS");
    }
    const next = transitionActivationJournal({ home: journalHomePath, kind: journalKind, expectedAttempt: journal.attempt, expectedRevision: currentRevision, patch: { ...patch, phase }, lock, scopeRoot, fs: journalFs });
    currentRevision = next.revision;
    return next;
  };
  const durableCancel = reason => durableTransition("cancelled", { reason, step: "cancelled" });
  const current = inspect(live);
  const prior = inspect(old);
  const expectedCurrent = journal
    ? { root: live, version: journal.to?.version, identity: journal.to?.identity }
    : currentExpected;
  const expectedOld = journal
    ? { root: old, version: journal.from?.version, identity: journal.from?.identity }
    : oldExpected;
  if (!expectedCurrent || !expectedOld || typeof expectedCurrent.version !== "string" || typeof expectedCurrent.identity !== "string"
    || typeof expectedOld.version !== "string" || typeof expectedOld.identity !== "string") {
    return { status: "refused", reason: "incomplete-install-identity" };
  }
  if (externalInstallDecision(current, expectedCurrent).cancelled) {
    try { durableCancel("external-install-detected"); }
    catch (cause) { return { status: "pending_reconciliation", phase: "pre-park", error: cause, reason: "external-install-detected" }; }
    return { status: "cancelled", reason: "external-install-detected" };
  }
  if (externalInstallDecision(prior, expectedOld).cancelled) {
    try { durableCancel("old-tree-changed"); }
    catch (cause) { return { status: "pending_reconciliation", phase: "pre-park", error: cause, reason: "old-tree-changed" }; }
    return { status: "cancelled", reason: "old-tree-changed" };
  }
  try { durableTransition("rolling_back", { step: "before-park" }); }
  catch (cause) { return { status: "pending_reconciliation", phase: "pre-park", error: cause }; }
  try {
    if (externalInstallDecision(inspect(live), expectedCurrent).cancelled) {
      durableCancel("external-install-detected");
      return { status: "cancelled", reason: "external-install-detected" };
    }
    durableMove(rename, packageDir, parkedDir, journalFs);
  }
  catch (cause) { return { status: "pending_reconciliation", phase: "park", error: cause }; }
  try { durableTransition("rolling_back", { step: "parked", parkedDir }); }
  catch (cause) { return { status: "pending_reconciliation", phase: "parked", error: cause }; }
  let after;
  try {
    after = swappedRollbackCheck({ packageDir, parkedDir, oldDir, journal, currentExpected, oldExpected, inspect });
  } catch (cause) {
    return { status: "pending_reconciliation", phase: "parked", error: cause };
  }
  if (after.status !== "ready") {
    if (!pathPresent(packageDir)) return { status: "pending_reconciliation", phase: "parked", reason: after.reason };
    try { durableCancel(after.reason); }
    catch (cause) { return { status: "pending_reconciliation", phase: "parked", error: cause, reason: after.reason }; }
    return { status: "cancelled", phase: "parked", reason: after.reason };
  }
  try { durableMove(rename, oldDir, packageDir, journalFs); }
  catch (cause) {
    return { status: "pending_reconciliation", phase: "parked", error: cause, reason: "restore-move-failed" };
  }
  let restored;
  try { restored = inspect(packageDir); } catch (cause) { return { status: "pending_reconciliation", phase: "restored", error: cause }; }
  if (externalInstallDecision(restored, { ...expectedOld, root: live }).cancelled) {
    return { status: "pending_reconciliation", phase: "restored", reason: "restored-tree-identity-mismatch" };
  }
  try { durableTransition("closed", { step: "restored" }); }
  catch (cause) { return { status: "pending_reconciliation", phase: "restored", error: cause }; }
  return { status: "restored", packageDir, oldDir, parkedDir };
}
