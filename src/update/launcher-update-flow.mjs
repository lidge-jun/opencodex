/** Node and Bun share the npm activation protocol. The worker owns the lock until its result is durable. */
import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DEFAULT_LOCK_LEASE_MS, acquireActivationLock, activationHome, beginActivationJournal, createUpdateRecord, inspectActivationLock, readActivationJournal, transitionActivationJournal } from "./activation-journal.mjs";
import { launcherModules } from "./launcher-modules.mjs";
import { chooseLkgName, clearRestorable, durableMove, externalInstallDecision, failedPath, lkgName, markRestorable, observedInstallIdentity, rollbackTwoAction, syncDirectories, syncFiles } from "./lkg.mjs";
import { bootRestoreProbe, listUpdateBackups, readSwapState, renameWithRetry, verifyInstallTree, writeRecoveryMarker } from "./transactional-install.mjs";
import { isUpdateInFlight, inspectUpdateMarker, inspectUpdateSyncMutex, parentOwnsUpdateMutex, updateMutexAgeMs } from "./sync-update-mutex.mjs";
import { asksForHelp, checkNpmStateSnapshot, effectiveCodexHome, interruptedSnapshot, previousPackageMayReturn, settleRecordedSnapshot, UNMOVED } from "./npm-state-snapshot.mjs";
import { inspectStateRestore, restoreState } from "./state-restore.mjs";
import { snapshotPath } from "./state-snapshot.mjs";
import { guardedRenameSync, ownedArtifactRm, ownedArtifactRmAsync } from "./mutation-guard.mjs";

const terminal = new Set(["cancelled", "committed", "closed", "recovery_required"]);
const preMove = new Set(["pre_snapshot", "pre_spawn"]);
const present = path => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const matches = (path, expected) => present(path) &&
  !externalInstallDecision(observedInstallIdentity(path), { ...expected, root: path }).cancelled;
const complete = (path, expected) => matches(path, expected) && verifyInstallTree(path, expected.version).ok;

function scopedOldTree(scopeRoot, entry) {
  if (!entry?.version || !entry.identity || dirname(entry.root) !== scopeRoot) return false;
  const name = basename(entry.root);
  return name === lkgName(entry.version) || name.startsWith(lkgName(entry.version) + "-")
    && /^[a-f0-9-]{36}$/i.test(name.slice(lkgName(entry.version).length + 1));
}

/** A tree that an earlier attempt parked. The directory itself identifies it, also after an interrupted removal. */
function ownsTree(scopeRoot, entry) {
  if (!scopedOldTree(scopeRoot, entry)
    && !(dirname(entry.root) === scopeRoot && /^\.ocx-failed-[a-f0-9-]{36}$/i.test(basename(entry.root)))) return false;
  const stat = lstatSync(entry.root, { bigint: true, throwIfNoEntry: false });
  return stat?.isDirectory() === true && stat.ino > 0n && entry.identity.split(":")[1] === String(stat.ino);
}

/** Everything that the attempts up to this record left beside the live package. */
function parkedTrees(scopeRoot, record) {
  const rejected = record.to.identity ? [{ ...record.to, root: failedPath(scopeRoot, record.attempt) }] : [];
  return [...(record.previousTrees ?? []), record.from, ...rejected].filter(tree => ownsTree(scopeRoot, tree));
}

/** The `step` of a rollback that restored the state and then left a package in place. */
const PACKAGE_KEPT = "package-kept";
const REMOVING_PREFIX = ".ocx-removing-";
const REMOVING_NAME = /^\.ocx-removing-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/**
 * The snapshot of an adopted backup belongs to an updater without a journal. As in bootRestoreProbe, it is not
 * restored by itself, and the previous version returns only if it can read the state as it is now.
 */
const adoptedMayReturn = record => record.legacySnapshot === undefined
  || typeof record.legacySnapshot === "string" && previousPackageMayReturn(record.legacySnapshot);

/** @param beforePrevious Asked before a previous version returns that may have been replaced by one that ran. A returned reason keeps it out. */
function resume({ home, packageDir, lock, record, io, roots, serving = false, restore = restoreState, inspectRestore = inspectStateRestore, beforePrevious = () => null }) {
  const scopeRoot = dirname(packageDir);
  const scope = { home, lock, scopeRoot, fs: io };
  if (record.to.root !== packageDir || record.manager && record.manager !== "npm" || !scopedOldTree(scopeRoot, record.from)) {
    throw new Error("The update journal names folders that do not belong to this installation");
  }
  // Whoever continues with a live package needs no wrapper to put one back.
  const settleMark = () => { if (present(packageDir)) clearRestorable(scopeRoot); };
  settleMark();
  const change = (phase, patch = {}) => {
    record = transitionActivationJournal({ ...scope, expectedAttempt: record.attempt,
      expectedRevision: record.revision, patch: { ...patch, phase } });
  };
  const check = () => {
    lock.assertHeld();
    const fresh = readActivationJournal(scope);
    if (fresh.status !== "known" || fresh.value.attempt !== record.attempt || fresh.value.revision !== record.revision) {
      throw new Error("Activation journal changed");
    }
  };
  /** Repeating this is harmless, and a kill right after a final record makes it necessary. */
  const settle = () => { check(); settleRecordedSnapshot({ home, record }); };
  /** After a final record. What is left to tidy up may keep no version from starting, and the next start or update repeats it. */
  const tidy = work => { try { work(); } catch { /* see above */ } };
  const cancel = reason => {
    // "activating" is durable before the first rename, and that rename is what fills the kept folder.
    const unmoved = preMove.has(record.phase) || record.phase === "activating" && matches(packageDir, record.from) && !present(record.from.root);
    change("cancelled", { reason, step: unmoved ? UNMOVED : undefined });
    tidy(settle);
  };
  const requireLive = expected => {
    check();
    if (matches(packageDir, expected)) return;
    if (present(packageDir)) cancel("external-install-detected");
    throw new Error("The installed package changed during the update");
  };
  const { from, attempt } = record;
  const parked = failedPath(scopeRoot, attempt);
  const restoreSnapshot = () => {
    if (!adoptedMayReturn(record)) throw new Error("your settings may already be in a format that only the new version reads, so the previous version was not put back. Install the new version again");
    if (!record.snapshot) return;
    // A snapshot that cannot be read goes to the restore as well, because that records the failure for every other start.
    let state;
    try { state = inspectRestore(record.snapshot).state; } catch { /* the restore below reports it */ }
    if (state === "restored") return;
    const result = restore({ home, snapshot: `backups/update-${attempt}`, roots: roots ?? currentRoots() });
    if (!result?.ok) throw new Error(result?.error ?? "State restore failed");
  };
  function rollback(authorize) {
    requireLive(record.to);
    if (!complete(from.root, from)) return { ok: false, phase: "backup", error: "the previous version is incomplete or was changed" };
    if (authorize() !== true) return { ok: false, phase: "authorize", error: "a proxy may be running, or another owner has the installation" };
    // The newer version may have left login refreshes that the previous one cannot read.
    const kept = beforePrevious(from.root, from.version, record.to.version);
    if (kept) return { ok: false, phase: "credentials", error: kept };
    change("rolling_back", { step: "restore-state" });
    // The state is back and no move is under way. The updater may then start what is live, see allowStart().
    const keepPackage = () => { try { change("rolling_back", { step: PACKAGE_KEPT }); } catch { /* then only a later start may */ } };
    // The new version stays installed without the state. It knows the restore fence, and the previous one may not.
    try { restoreSnapshot(); }
    catch (error) { return { ok: false, phase: "state-restore", error: error.message }; }
    try { markRestorable(scopeRoot, basename(from.root), io); }
    catch (error) { keepPackage(); return { ok: false, phase: "swap", error: error.message }; }
    const result = rollbackTwoAction({ packageDir, oldDir: from.root, parkedDir: parked, journal: record, journalHome: home,
      lock, scopeRoot, expectedRevision: record.revision, journalFs: io,
      rename: (source, dest) => renameWithRetry(undefined, source, dest, () => {
        lock.assertHeld();
        return authorize() === true && !present(dest) && matches(source, source === packageDir ? record.to : from)
          && (source === packageDir || matches(parked, record.to));
      }) });
    settleMark();
    let fresh;
    try { fresh = readActivationJournal(scope); } catch { /* the same as a record that cannot be read */ }
    const current = fresh?.status === "known" && fresh.value.attempt === attempt;
    if (current) record = fresh.value;
    if (result.status !== "restored") {
      const error = result.reason ?? result.error?.message ?? result.status;
      // Without a live package there is no launcher that could try again, so either version is better than none.
      const rescue = !present(packageDir) ? putLive([[parked, record.to], [from.root, from]], error) : undefined;
      if (rescue && !rescue.placed) {
        return {
          ok: false, phase: "double-fault",
          error: error + (rescue.backup ? ". Kept package folder: " + rescue.backup : ""),
          ...(rescue.backup ? { backup: rescue.backup } : {}),
        };
      }
      if (current && record.phase === "rolling_back") keepPackage();
      return { ok: false, phase: "swap", error };
    }
    if (!current) throw new Error("Rollback journal changed");
    tidy(restored);
    return { ok: true, phase: "done" };
  }
  /**
   * For the updater, before it starts what a failed rollback left in place. The new version may write user state from
   * then on, so this ends the rollback: a later start must not put the previous version back onto that state.
   */
  function allowStart() {
    if (record.phase !== "rolling_back") return;
    const back = complete(packageDir, from);
    if (record.step !== PACKAGE_KEPT || interruptedSnapshot(home) || !back && !complete(packageDir, record.to)) {
      throw new Error("the installed version may not start before the rollback is finished");
    }
    change(back ? "closed" : "recovery_required", back ? { step: "restored" } : {});
    tidy(back ? restored : settle);
  }
  /** The outcome is already durable, so what cannot be removed now waits for the next attempt. */
  function discard(path) {
    if (!serving) {
      try { ownedArtifactRm(path, { recursive: true, force: true }); } catch { /* the next attempt tries again */ }
      return;
    }
    // A serving process must not wait for a dependency tree to be deleted, and it gives the lock back before that is
    // done. A later update may keep the same version again, so the tree first gets a name that is never used twice.
    const removing = join(scopeRoot, REMOVING_PREFIX + randomUUID());
    try { guardedRenameSync(() => { check(); return true; }, path, removing); } catch { return; /* the next commit tries again */ }
    void ownedArtifactRmAsync(removing, { recursive: true, force: true }).catch(() => {});
  }
  /** What a proxy that ended early left behind. The random name shows that this module gave the folder up. */
  function removeAbandoned() {
    for (const name of readdirSync(scopeRoot)) {
      const path = join(scopeRoot, name);
      if (!REMOVING_NAME.test(name) || lstatSync(path, { throwIfNoEntry: false })?.isDirectory() !== true) continue;
      if (serving) void ownedArtifactRmAsync(path, { recursive: true, force: true }).catch(() => {});
      else try { ownedArtifactRm(path, { recursive: true, force: true }); } catch { /* the next commit tries again */ }
    }
  }
  function removeEarlier(keep) {
    // Only trees named by the journal are ours. Never infer ownership from a filename.
    for (const tree of record.previousTrees ?? []) {
      if (keep(tree) || !ownsTree(scopeRoot, tree)) continue;
      check();
      discard(tree.root);
    }
  }
  /**
   * Fill a vacant live path with the first complete copy that can be moved, and return its identity. Only the owner lock
   * and the package itself count: refusing here would leave no launcher. A damaged copy stays out, because it could not
   * repair anything and would keep the Windows wrapper from putting the previous version back.
   */
  function putLive(candidates, error) {
    let rollbackError;
    const whole = ([source, expected, current = () => true]) => { try { return current() && complete(source, expected); } catch { return false; } };
    const copies = candidates.filter(whole);
    const backup = (copies[0] ?? candidates.find(([, expected]) => expected === from))?.[0];
    // The retries for a locked copy take seconds, so whether the next one is still current is asked at every attempt.
    for (const [source, expected, current = () => true] of copies) {
      try {
        renameWithRetry(undefined, source, packageDir, () => {
          lock.assertHeld();
          return !present(packageDir) && matches(source, expected) && current();
        });
        if (complete(packageDir, expected)) { settleMark(); return { placed: expected }; }
        throw new Error("the package folder is incomplete");
      } catch (cause) { rollbackError ??= cause; }
      if (present(packageDir)) return { placed: null, backup };
    }
    try { writeRecoveryMarker({ packageDir, backup, error, rollbackError }); } catch { /* the error and journal still name the folder */ }
    return { placed: null, backup };
  }
  function restored() {
    settle();
    // One rejected version is enough to inspect. Previous versions wait for a commit.
    if (ownsTree(scopeRoot, { ...record.to, root: parked })) removeEarlier(tree => scopedOldTree(scopeRoot, tree));
  }
  function cleanup() {
    settle();
    if (!complete(from.root, from) || !complete(packageDir, record.to)) return;
    removeAbandoned();
    removeEarlier(tree => tree.root === from.root);
    // Older updaters left their backups without a journal. A confirmed version needs none of them.
    for (const name of listUpdateBackups(packageDir)) {
      const container = join(scopeRoot, name);
      if (lstatSync(container, { throwIfNoEntry: false })?.isDirectory() !== true || readSwapState(container).kind === "unknown") continue;
      check();
      discard(container);
    }
  }
  function commit() {
    requireLive(record.to);
    if (record.phase !== "verified_committed") change("installed_pending_verification");
    if (!complete(packageDir, record.to)) throw new Error("Updated package failed verification");
    if (record.phase !== "verified_committed") change("verified_committed");
    requireLive(record.to);
    change("committed");
    tidy(cleanup);
    return record;
  }
  function probation() {
    requireLive(record.to);
    const start = { id: randomUUID(), at: Date.now(), slot: "new" };
    change("probation", { startAttempts: [...(record.startAttempts ?? []), start] });
  }
  function reconcile(authorize, updating) {
    if (terminal.has(record.phase)) {
      if (record.phase === "committed" && matches(packageDir, record.to)) cleanup();
      else settle();
      return;
    }
    if (matches(packageDir, from)) {
      if (record.phase === "rolling_back") {
        restoreSnapshot();
        change("closed", { step: "restored" });
        tidy(restored);
      } else cancel("previous-version-in-place");
      return;
    }
    if (!present(packageDir)) {
      if (!["activating", "swapped", "rolling_back"].includes(record.phase) || !complete(from.root, from)
          || authorize() !== true) throw new Error("Missing live package requires recovery");
      // Between the two renames nothing new has run yet. In every other phase the new version may have changed the state.
      // An adopted backup is the exception, because the version after it was in use before the adoption.
      if (record.phase !== "activating" || record.legacyFirstUpdate) {
        const kept = beforePrevious(from.root, from.version, record.to.version);
        if (kept) throw new Error(kept);
        restoreSnapshot();
      }
      change("rolling_back", { step: "resume-restore" });
      durableMove((source, dest) => renameWithRetry(undefined, source, dest, () => {
        check();
        return authorize() === true && !present(dest) && matches(source, from);
      }), from.root, packageDir, io);
      if (!complete(packageDir, from)) throw new Error("Restored package failed verification");
      settleMark();
      change("closed", { step: "restored" });
      tidy(restored);
      return;
    }
    if (preMove.has(record.phase) || !matches(packageDir, record.to)) {
      cancel("external-install-detected");
      return;
    }
    if (record.legacyFirstUpdate && record.phase === "activating" && !present(from.root)) {
      // The registration was verified before this record was written. Only the rename of the old backup is missing.
      const backup = record.legacyBackup;
      if (typeof backup !== "string" || dirname(dirname(backup)) !== scopeRoot || basename(backup) !== "opencodex"
        || !basename(dirname(backup)).startsWith(".ocx-backup-") || !matches(backup, from)) { cancel("legacy-backup-missing"); return; }
      durableMove((source, dest) => renameWithRetry(undefined, source, dest, () => {
        check();
        return !present(dest) && matches(source, from);
      }), backup, from.root, io);
    }
    if (record.phase === "verified_committed" && complete(packageDir, record.to)) { commit(); return; }
    if (record.phase === "activating") change("swapped", { step: undefined });
    if (record.phase === "rolling_back" || !verifyInstallTree(packageDir, record.to.version).ok) {
      const result = rollback(authorize);
      if (!result.ok) throw new Error("Rollback is still pending: " + result.error);
    } else if (updating) {
      // Nothing started this version, so it changed no user state that its snapshot could still bring back.
      if (record.phase === "swapped" && !record.startAttempts?.length) { cancel("superseded-before-start"); return; }
      // An abandoned, intact installation has no proof of successful startup. Preserve its evidence.
      change("recovery_required");
      settle();
    }
  }
  return {
    get record() { return record; },
    release: () => lock.release(), commit, probation, rollback, allowStart, reconcile, settle,
    beforeSpawn() {
      requireLive(from);
      change("pre_spawn");
      requireLive(from);
    },
    abort() {
      // A start cancels the attempt as well, so a full disk must not keep the untouched version from restarting.
      // The caller gets the error, because another attempt must not begin beside an open one.
      try {
        if (preMove.has(record.phase)) cancel("before-swap");
        else if (record.phase === "activating" && matches(packageDir, from)) cancel("swap-refused");
      } catch (error) { return error; /* the open record is settled by the next start */ }
      return undefined;
    },
    swap({ stagedPackage, snapshot, beforeActivate, mayReplacePackage, rename, sleep, stagedIsCurrent = () => true }) {
      const failure = (phase, error, extra = {}) => ({ ok: false, phase,
        ...(typeof error?.code === "string" ? { code: error.code } : {}), error: error?.message ?? String(error), ...extra });
      let staged;
      try {
        if (snapshot?.path !== record.snapshot) throw new Error("State snapshot does not match this attempt");
        staged = observedInstallIdentity(stagedPackage);
        requireLive(from);
        if (!staged.identity || !staged.version || (record.to.version && staged.version !== record.to.version)) throw new Error("Invalid staged package");
        change("activating", { to: { ...staged, root: packageDir }, stagedPackage });
        // Everything slow or durable happens before the first rename. No launcher exists between the two.
        syncFiles([join(stagedPackage, "package.json"), ...launcherModules(stagedPackage).files], io);
        beforeActivate(snapshot);
        markRestorable(scopeRoot, basename(from.root), io);
        renameWithRetry(rename, packageDir, from.root, () => {
          check();
          return mayReplacePackage() === true && matches(packageDir, from) && !present(from.root) && matches(stagedPackage, staged);
        }, sleep);
      } catch (error) {
        settleMark();
        return failure(error?.code === "EUPDATEAUTHORITY" ? "authorize" : "swap-backup", error);
      }
      try {
        renameWithRetry(rename, stagedPackage, packageDir, () => {
          lock.assertHeld();
          return !present(packageDir) && matches(stagedPackage, staged);
        }, sleep);
      } catch (error) {
        if (present(packageDir)) {
          try { cancel("external-install-detected"); } catch { /* the next start records it */ }
          return failure("external-install", error);
        }
        // A staged package that changed after its checks is no way out, even when the previous one is damaged.
        const { placed, backup } = putLive([[from.root, from], [stagedPackage, staged, () => stagedIsCurrent() === true]], error.message);
        if (placed === from) return failure("swap-live", error, { rolledBack: true });
        if (!placed) {
          return failure("double-fault", {
            code: error?.code,
            message: (error?.message ?? String(error)) + (backup ? ". Kept package folder: " + backup : ""),
          });
        }
        // Only the verified new version could be moved in, so the update goes on with it.
      }
      try {
        syncDirectories([dirname(stagedPackage), scopeRoot], io);
        change("swapped");
        settleMark();
      } catch (error) {
        // Both versions are complete. Another move now could not be recorded, so the next start continues from here.
        settleMark();
        return failure("journal", error);
      }
      try {
        requireLive(record.to);
        if (!verifyInstallTree(packageDir, staged.version).ok) {
          const result = rollback(mayReplacePackage);
          // The new version was live for a moment. Without its state, the previous one stays aside and nothing is started.
          const unrestored = result.phase === "state-restore" || result.phase === "authorize" && record.snapshot !== undefined;
          return { ok: false, phase: unrestored ? "state-restore" : ["swap", "double-fault"].includes(result.phase) ? result.phase : "post-verify",
            rolledBack: result.ok, backup: from.root, ...(unrestored ? { snapshotDir: record.snapshot } : {}),
            error: "Live package failed verification" + (result.error ? ": " + result.error : "")
              + (unrestored ? ". Nothing was started. The previous version is kept in " + from.root : "") };
        }
      } catch (error) {
        return failure(record.phase === "cancelled" ? "external-install" : "post-verify", error, { rolledBack: false });
      }
      return { ok: true, phase: "done", backup: from.root, snapshot: snapshot?.relativePath };
    },
  };
}

/** The outer update session already owns the update mutex and has checked the prior installer's witness. */
export function openLauncherActivation({ home, packageDir, currentVersion, targetVersion, snapshotRequired, authorize = () => false, io, beforePrevious }) {
  home = activationHome(home);
  const scopeRoot = dirname(packageDir);
  const lock = acquireActivationLock({ home, fs: io });
  const scope = { home, lock, scopeRoot, fs: io };
  try {
    const prior = readActivationJournal(scope);
    const foreign = isForeign(prior, packageDir);
    if (!foreign && !["absent", "known"].includes(prior.status)) throw new Error("Cannot replace " + prior.status + " update journal");
    let previousTrees = [];
    if (prior.status === "known" && !foreign) {
      const active = resume({ ...scope, io, packageDir, record: prior.value, beforePrevious });
      active.reconcile(authorize, true);
      // This record is about to be replaced, so its snapshot has to be settled now.
      active.settle();
      previousTrees = parkedTrees(scopeRoot, active.record);
    }
    if (foreign) settleRecordedSnapshot({ home, record: prior.value });
    if (interruptedSnapshot(home)) throw new Error("A previous state restore must finish before updating");
    if (snapshotRequired) checkNpmStateSnapshot({ home });
    const attempt = randomUUID();
    const original = observedInstallIdentity(packageDir);
    if (!original.identity || original.version !== currentVersion) throw new Error("Package changed before activation");
    const from = { ...original, root: join(scopeRoot, chooseLkgName(scopeRoot, currentVersion, attempt)) };
    const record = beginActivationJournal({ ...scope, foreign, integrity: () => verifyInstallTree(packageDir, currentVersion).ok,
      record: createUpdateRecord({ attempt, manager: "npm", phase: "pre_snapshot", from, to: { root: packageDir, version: targetVersion },
        ...(previousTrees.length ? { previousTrees } : {}), startAttempts: [],
        ...(snapshotRequired ? { snapshotPolicy: "required", snapshot: snapshotPath(home, `backups/update-${attempt}`) }
          : { snapshotPolicy: "not-required" }) }) });
    return resume({ ...scope, io, packageDir, record, beforePrevious });
  } catch (error) { lock.release(); throw error; }
}

function currentRoots(roots = {}) {
  return { "codex-home": roots["codex-home"] ?? effectiveCodexHome(), "user-home": roots["user-home"] ?? homedir() };
}

export function confirmServingActivation({ home, packageDir, version, attempt }) {
  home = activationHome(home);
  const lock = acquireActivationLock({ home });
  try {
    const current = readActivationJournal({ home, scopeRoot: dirname(packageDir) });
    const record = current.value;
    if (current.status !== "known" || record.attempt !== attempt || record.to.root !== packageDir || record.to.version !== version
      || !["swapped", "probation", "installed_pending_verification"].includes(record.phase)) return false;
    resume({ home, packageDir, lock, record, serving: true }).commit();
    return true;
  } finally { lock.release(); }
}

const fenced = reason => ({ action: "fenced", reason });
const startup = { action: "startup" };
const busy = value => value === true || value === "update";

/** What a refused second update can say about the one that runs. Before admission only the mutex exists. */
export function updateContention(home) {
  let remaining = null;
  try {
    const owner = inspectActivationLock({ home: activationHome(home) });
    if (owner.status === "alive") remaining = owner.remainingMs;
  } catch { /* An unavailable estimate cannot clear a busy update. */ }
  if (remaining === null) {
    const age = updateMutexAgeMs(home);
    if (age === null) return "";
    remaining = DEFAULT_LOCK_LEASE_MS - age;
  }
  return remaining > 0 ? " (up to " + Math.ceil(remaining / 1000) + "s remaining)" : " (it is taking longer than expected)";
}

/** Commands that read no user state. Stopping is separate: a restore needs the proxy stopped. */
const STATELESS_COMMANDS = new Set([undefined, "help", "--help", "-h", "--version", "-v", "version"]);

const isForeign = (read, packageDir) => read.status === "out_of_scope" || read.status === "known"
  && (read.value.to.root !== packageDir || Boolean(read.value.manager) && read.value.manager !== "npm");

const canRecover = home => !present(join(home, "ocx.pid")) && !present(join(home, "runtime-port.json")) && !isUpdateInFlight(home);

const unreadable = (error, warn) => {
  warn("opencodex: the record of an earlier update cannot be used: " + error.message);
  return fenced("state-restore-unreadable");
};

/** Finish an interrupted state restore. It belongs to the home, whichever installation or record started it. Needs the lock. */
function finishRestore({ home, packageDir, roots, restore, inspectRestore, findInterrupted, warn }) {
  let interrupted;
  try { interrupted = findInterrupted(home); }
  catch (error) { return unreadable(error, warn); }
  if (!interrupted) return undefined;
  if (!canRecover(home)) return fenced("state-restore-pending");
  const current = readActivationJournal({ home, scopeRoot: dirname(packageDir) });
  if (current.status === "unreadable") return fenced("journal-inspection-failed");
  const path = snapshotPath(home, interrupted);
  // An open attempt of this installation restores its own snapshot only.
  if (current.status === "known" && !isForeign(current, packageDir) && !terminal.has(current.value.phase)
    && current.value.snapshot !== path) return fenced("state-restore-pending");
  if (inspectRestore(path).state !== "interrupted") return fenced("restore-state-changed");
  return restore({ home, snapshot: interrupted, roots: currentRoots(roots) })?.ok ? undefined : fenced("state-restore-failed");
}

/** Half-restored files must be neither read nor changed, so every command that uses the home settles them first. */
function settleHome({ updaterIsRunning, stopping, ...options }) {
  let { home } = options, lock;
  try {
    home = activationHome(home);
    if (!present(join(home, "backups"))) return undefined;
    try { if (!options.findInterrupted(home)) return undefined; }
    catch (error) {
      // Damaged snapshot records must not keep a running proxy from being stopped.
      return stopping ? undefined : unreadable(error, options.warn);
    }
    const state = updaterIsRunning();
    // Stopping the proxy is what lets a restore finish, and an updater stops it through this command too.
    if (stopping && (busy(state) || !canRecover(home))) return undefined;
    if (busy(state) || state === "unknown") return fenced("state-restore-pending");
    lock = acquireActivationLock({ home });
    const late = updaterIsRunning();
    if (busy(late) || late === "unknown" || inspectUpdateMarker(home) !== "free") return fenced("state-restore-pending");
    return finishRestore({ ...options, home });
  } catch (error) {
    options.warn("opencodex: update recovery could not complete: " + error.message);
    return fenced("state-restore-pending");
  } finally { lock?.release(); }
}

/** For a read-only plan, which may not finish the restore itself. What cannot be read counts as pending. */
export function restorePending(home) {
  try { return present(join(home, "backups")) && Boolean(interruptedSnapshot(activationHome(home))); }
  catch { return true; }
}

/** With restoreOnly, for a command that another installation will run, only the home is settled. Run only ahead of the Node launcher. Direct managed entrypoints have their own selector. */
export function runLauncherUpdateStartup({ home, packageDir, roots, argv = process.argv, restoreOnly = false,
  updaterIsRunning = () => inspectUpdateSyncMutex(home), recoveryOwner = parentOwnsUpdateMutex,
  restore = restoreState, inspectRestore = inspectStateRestore, findInterrupted = interruptedSnapshot,
  bootProbe = bootRestoreProbe, beforePrevious, warn = console.warn } = {}) {
  const starting = !restoreOnly && (argv[2] === "start" || argv[2] === "service" && ["install", "repair", "start"].includes(argv[3]));
  const stopping = argv[2] === "stop" || argv[2] === "service" && argv[3] === "stop";
  // Printing text needs neither the state nor a settled update.
  if (STATELESS_COMMANDS.has(argv[2]) || asksForHelp(argv.slice(2))) return startup;
  if (!starting) {
    const refused = settleHome({ home, packageDir, roots, updaterIsRunning, stopping, restore, inspectRestore, findInterrupted, warn });
    if (refused) {
      // Neither starts anything. The status tells the user what is wrong, and a stop returns Codex to its own setup.
      if (stopping) return startup;
      if (!(argv[2] === "status" || argv[2] === "service" && argv[3] === "status")) return refused;
      warn("opencodex: a restore of your previous settings is not finished, so this status may mix settings from before and after the update.");
      return startup;
    }
    if (restoreOnly || !stopping) return startup;
  }
  const legacy = () => {
    const state = updaterIsRunning();
    if (busy(state) || state === "unknown") return fenced("update-in-flight");
    const result = bootProbe(packageDir, { beforeRestore: beforePrevious });
    if (result.action === "restored") warn(`opencodex: previous update left a broken install — restored the backup from ${result.from}.`
      + (result.replaced ? ` The broken one is kept in ${result.replaced}.` : ""));
    else if (result.action === "failed") warn(`opencodex: a backup from a failed update exists but could not be restored automatically: ${result.error}`);
    else if (result.unreadable) warn(`opencodex: the installed package is incomplete, and ${result.reason ?? "this version cannot read the record of its last update"}. The previous version is kept in ${result.unreadable}.`);
    return result;
  };
  const state = updaterIsRunning();
  if (state === "unknown") return stopping ? startup : fenced("update-lock-unknown");
  const marked = process.env.OCX_UPDATE_RECOVERY_CHILD === "1" && Number(process.env.OCX_UPDATE_RECOVERY_PARENT_PID) === process.ppid;
  const parent = busy(state) && recoveryOwner(home, process.ppid);
  if (marked && !parent) return fenced("recovery-owner-mismatch");
  if (stopping) return startup;
  // The prior release sends no marker. Authenticate direct children using the live lease.
  const managed = argv[2] === "start" && process.env.OCX_SERVICE === "1" &&
    (process.env.OCX_SERVICE_MANAGED === "1" || process.env.OCX_WINDOWS_WRAPPER_PROTOCOL === "1");
  if (busy(state) && !parent && !managed) return fenced("update-in-flight");
  /** For a start that cannot finish an interrupted restore itself. */
  const halfRestored = why => {
    try { if (!findInterrupted(home)) return undefined; } catch (error) { return unreadable(error, warn); }
    warn("opencodex: a restore of your previous settings is not finished, and this start cannot finish it: " + why);
    return fenced("state-restore-pending");
  };
  const scopeRoot = dirname(packageDir);
  let lock;
  try {
    home = activationHome(home);
    let initial;
    try { initial = inspectActivationLock({ home }); }
    catch (error) {
      if (!busy(state) && error.code === "ENOENT" && !present(home)) return legacy();
      if (["EJOURNALLINK", "EJOURNALOWNER"].includes(error.code) && !present(join(home, "update"))) {
        // Such a home cannot be locked.
        return halfRestored(error.message) ?? (busy(state) ? startup : legacy());
      }
      throw error;
    }
    if (busy(state)) {
      if (initial.status !== "free" && !(initial.status === "alive" && initial.record.kind === "update"
        && recoveryOwner(home, initial.record.pid))) return fenced("recovery-owner-mismatch");
      // A rollback concerns everyone who uses the home. Without a lock owner the updater is an older one, and only a
      // record of this installation can be its own.
      const current = readActivationJournal({ home });
      if (current.status === "unreadable") return fenced("journal-inspection-failed");
      if (current.status === "known" && current.value.phase === "rolling_back"
        && (initial.status === "alive" || current.value.to.root === packageDir)) return fenced("state-restore-pending");
      return halfRestored("an update is running") ?? startup;
    }
    if (!["free","gone","abandoned_claim"].includes(initial.status)) return fenced("update-in-flight");
    const first = readActivationJournal({ home, scopeRoot });
    // A record this version cannot read or use says nothing about the package, but a half-restored home must not start.
    const unusable = read => read.status === "unknown" || read.status === "malformed"
      || read.status === "known" && !isForeign(read, packageDir) && !scopedOldTree(scopeRoot, read.value.from);
    const unread = unusable(first);
    if (unread && !present(join(home, "backups"))) return legacy();
    const foreign = isForeign(first, packageDir);
    if (foreign && !present(join(home, "backups"))) return startup;
    if (first.status === "unreadable") return fenced("journal-inspection-failed");
    if (first.status === "absent" && !present(join(home,"backups")) && !listUpdateBackups(packageDir).length) return legacy();
    lock = acquireActivationLock({ home });
    const late = updaterIsRunning();
    if (busy(late) || late === "unknown" || inspectUpdateMarker(home) !== "free") return fenced("update-in-flight");
    const current = readActivationJournal({ home, scopeRoot });
    if (current.status !== first.status || unusable(current) !== unread || isForeign(current, packageDir) !== foreign) return fenced("journal-changed");
    const record = unread || foreign ? undefined : current.value;
    const refused = finishRestore({ home, packageDir, roots, restore, inspectRestore, findInterrupted, warn });
    if (refused) return refused;
    if (foreign) return startup;
    if (!record) return legacy();
    const active = resume({ home, lock, packageDir, record, roots: currentRoots(roots), restore, inspectRestore, beforePrevious });
    if (terminal.has(record.phase)) {
      // The installation is settled, so nothing about its snapshot may keep it from starting.
      try { active.settle(); } catch (error) { warn("opencodex: the snapshot of the last update could not be settled: " + error.message); }
      return startup;
    }
    active.reconcile(() => canRecover(home), false);
    if (["swapped", "probation"].includes(active.record.phase)) active.probation();
    return startup;
  } catch (error) {
    warn("opencodex: update recovery could not complete: " + error.message);
    return fenced("recovery-failed");
  } finally { lock?.release(); }
}
