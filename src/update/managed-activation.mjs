import { lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { acquireActivationLock, beginActivationJournal, createUpdateRecord, readActivationJournal, transitionActivationJournal } from "./activation-journal.mjs";
import { assertTrustedDirectory } from "./lkg.mjs";
import { verifyOrchestratedInstall } from "./orchestrated-tree.mjs";
import { settleRecordedSnapshot } from "./state-snapshot.mjs";
import { parentOwnsUpdateMutex } from "./sync-update-mutex.mjs";
import { verifyPnpmInstallTree } from "./transactional-install.mjs";

/** The final phase for what an attempt left when its updater ended early. A final record has none. */
const FINAL_PHASE = Object.freeze({ pre_snapshot: "cancelled", verified_committed: "committed", pre_spawn: "recovery_required",
  activating: "recovery_required", probation: "recovery_required", installed_pending_verification: "recovery_required" });

function directory(path) {
  if (!isAbsolute(path)) throw new Error("Managed update paths must be absolute");
  const root = realpathSync.native(path);
  if (!lstatSync(root).isDirectory()) throw new Error("Managed update root is not a directory");
  return root;
}

function firstLink(path) {
  let current = parse(path).root;
  for (const part of relative(current, path).split(sep)) {
    current = join(current, part);
    if (lstatSync(current).isSymbolicLink()) return current;
  }
}

/**
 * The real path of a directory that an update writes to. pnpm links its packages, and a person may link its folders,
 * so links are followed. Whoever can change the folder that holds a link decides where it leads. Therefore each of
 * these folders has to pass the same check as the directory itself. Windows has no owner or mode to check here.
 */
function trusted(path) {
  const real = directory(path);
  let current = resolve(path);
  for (let links = 0, found; process.platform !== "win32" && (found = firstLink(current)); links += 1) {
    if (links === 40) throw new Error("Managed update path has too many links");
    const folder = assertTrustedDirectory(dirname(found));
    current = resolve(folder, readlinkSync(found), relative(found, current));
  }
  return assertTrustedDirectory(real);
}

function inside(root, path) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

function assertSession(home) {
  if (!parentOwnsUpdateMutex(home, process.pid)) throw new Error("Managed update requires the update mutex");
  const path = join(home, "update-orchestrated.json");
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 4096) throw new Error("Invalid update marker");
  const marker = JSON.parse(readFileSync(path, "utf8"));
  if (marker.phase !== "mutating" || marker.pid !== process.pid || !Number.isSafeInteger(marker.fenceUntil)) {
    throw new Error("Managed update requires its mutation marker");
  }
}

function packageVersion(root) {
  const path = join(root, "package.json");
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 256 * 1024) throw new Error("Invalid managed package manifest");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  if (manifest.name !== "@bitkyc08/opencodex" || typeof manifest.version !== "string" || !manifest.version) {
    throw new Error("Unexpected managed package identity");
  }
  return manifest.version;
}

function directoryId(root) {
  const stat = lstatSync(root, { bigint: true });
  if (!stat.isDirectory()) throw new Error("Managed package directory changed");
  return `${stat.dev}:${stat.ino}`;
}

/** The folders that an installation is bound to, and which journal records are its own. */
function selectInstallation({ packageDir, manager, owner, currentVersion }) {
  const root = trusted(packageDir);
  if (packageVersion(root) !== currentVersion) throw new Error("Running package version changed");
  const pnpm = manager === "pnpm";
  // pnpm writes to all of these, so each one has to belong to this account before the proxy is stopped.
  const group = pnpm ? trusted(owner.globalRoot) : undefined;
  const bin = pnpm ? trusted(owner.globalBinDir) : undefined;
  const store = pnpm && owner.globalStore ? trusted(owner.store) : undefined;
  if (pnpm && (directory(owner.packagePath) !== root || owner.version !== currentVersion)) {
    throw new Error("Running package does not match the selected pnpm owner");
  }
  // The pinned group links to its active package. That binds a package outside the group to this owner.
  const linked = path => [group, join(group, "node_modules")].some(dir => {
    try { return directory(join(dir, "@bitkyc08", "opencodex")) === path; } catch { return false; }
  });
  // A legacy pnpm owner can have a custom virtual store outside its global directory: <store>/<package@version>/
  // node_modules/<name>. An update makes a sibling there. Without that layout only the exact package is in scope.
  const custom = pnpm && !store && !inside(group, root) && basename(resolve(root, "../..")) === "node_modules" && linked(root)
    ? resolve(root, "../../../..") : undefined;
  const scopeRoot = store ?? (group && inside(group, root) ? group : custom ?? root);
  const owned = path => inside(scopeRoot, path) && (!custom || linked(path));
  if (!inside(scopeRoot, root)) throw new Error("Package is outside the selected pnpm store");
  const integrity = () => pnpm
    ? verifyPnpmInstallTree(root, currentVersion, store, store ? group : undefined, owner.storePath).ok
    : verifyOrchestratedInstall(root, currentVersion, "bun");
  const owns = record => {
    // A killed pnpm can have switched the active group before we recorded its readback.
    // Only its pinned owner can establish the new path, and only within the same scope.
    const interruptedSwitch = pnpm && (record.phase === "pre_spawn" || record.phase === "recovery_required")
      && record.activeRoot === undefined && (currentVersion === record.to.version || currentVersion === record.from?.version
        // A tag names no version, so the package that is installed now has to prove itself.
        || record.requestedTag !== undefined && integrity());
    return record.manager === manager && record.pnpmGroup === group && record.pnpmBin === bin && record.pnpmStore === store
      && record.snapshot === undefined && record.snapshotPolicy === "not-required" && record.from?.root === record.to.root
      && (interruptedSwitch || (record.activeRoot ?? record.to.root) === root);
  };
  return { root, group, bin, store, scopeRoot, owned, integrity, owns };
}

/**
 * Bun and pnpm own their package trees. Only the journal is mutated here. The outer session
 * has already excluded earlier installers, including orphans of a dead journal lock owner.
 * pnpm can switch physical paths, so remember the verified active path separately from the
 * immutable package path at admission and bind both observations to the pinned group.
 */
export function openManagedActivation({ home, packageDir, manager, owner, currentVersion, targetVersion }) {
  if (manager !== "bun" && manager !== "pnpm") throw new Error("Unknown managed updater");
  home = directory(home);
  assertSession(home);
  const { root, group, bin, store, scopeRoot, owned, integrity, owns } = selectInstallation({ packageDir, manager, owner, currentVersion });
  const from = { root, version: currentVersion, identity: directoryId(root) };
  const tag = targetVersion === "latest" || targetVersion === "preview";
  if (typeof targetVersion !== "string" || !targetVersion) throw new Error("Missing managed update target");
  const pnpm = manager === "pnpm";
  const lock = acquireActivationLock({ home });
  const scope = { home, scopeRoot, lock };
  let record, foreign = false;
  const transition = (phase, details = {}) => {
    record = transitionActivationJournal({ ...scope, expectedAttempt: record.attempt,
      expectedRevision: record.revision, patch: { phase, ...details } });
  };
  try {
    const prior = readActivationJournal({ home, scopeRoot });
    if (prior.status === "out_of_scope") foreign = true;
    else if (prior.status === "known") {
      record = prior.value;
      foreign = !owns(record);
      // beginActivationJournal decides whether the record of another installation may be archived. No package write was
      // possible before pre_spawn. After that boundary it also checks the current installation before a retry.
      if (!foreign && FINAL_PHASE[record.phase]) transition(FINAL_PHASE[record.phase]);
    } else if (prior.status !== "absent") {
      throw new Error(`Cannot update. Activation journal is ${prior.status}.`);
    }
    if (foreign) settleRecordedSnapshot({ home, record: prior.value });
    record = beginActivationJournal({ ...scope, foreign, integrity, record: createUpdateRecord({
      manager, phase: "pre_snapshot", snapshotPolicy: "not-required",
      from, to: tag ? { root } : { root, version: targetVersion },
      ...(tag ? { requestedTag: targetVersion } : {}),
      ...(pnpm ? { pnpmGroup: group, pnpmBin: bin, pnpmStore: store } : {}),
    }) });
  } catch (error) {
    lock.release();
    throw error;
  }

  const commit = (activeRoot, version) => {
    assertSession(home);
    transition("activating", { activeRoot, to: { root, version, identity: directoryId(activeRoot) } });
    transition("probation");
    transition("installed_pending_verification");
    transition("verified_committed");
    transition("committed");
  };
  const matchesTarget = version => version === targetVersion || tag;
  return {
    beforeSpawn() {
      assertSession(home);
      if (record.phase !== "pre_snapshot" || directory(packageDir) !== root || directoryId(root) !== from.identity
        || packageVersion(root) !== currentVersion) {
        throw new Error("Managed package changed before installer launch");
      }
      transition("pre_spawn");
    },
    finishBun(status) {
      try {
        if (pnpm || record.phase !== "pre_spawn") throw new Error("Unexpected Bun activation");
        if (status === 0 && directory(packageDir) === root) {
          const version = packageVersion(root);
          if (matchesTarget(version) && verifyOrchestratedInstall(root, version, "bun")) {
            commit(root, version);
            return root;
          }
        }
        transition("recovery_required");
      } finally { lock.release(); }
    },
    finishPnpm(update) {
      try {
        if (!pnpm || record.phase !== "pre_spawn") throw new Error("Unexpected pnpm activation");
        // runPnpmGlobalUpdate returns done only after re-listing this owner and independently
        // verifying the installed version, dependency tree and generated global shims.
        if (!update.ok) {
          if (update.phase === "preflight") transition("cancelled");
          else if (update.rolledBack === true && update.activePath) {
            const restored = directory(update.activePath);
            if (!owned(restored) || packageVersion(restored) !== currentVersion) throw new Error("Unexpected pnpm rollback path");
            transition("cancelled", { activeRoot: restored });
          } else transition("recovery_required");
          return;
        }
        const activeRoot = directory(update.path);
        if (update.phase !== "done" || update.globalDir !== owner.globalDir || update.globalBinDir !== owner.globalBinDir
          || directory(owner.globalRoot) !== group || directory(owner.globalBinDir) !== bin || !owned(activeRoot)
          || !matchesTarget(update.version) || packageVersion(activeRoot) !== update.version) {
          throw new Error("pnpm activation did not verify the selected installation");
        }
        commit(activeRoot, update.version);
        return activeRoot;
      } finally { lock.release(); }
    },
    release() {
      try {
        if (record.phase === "pre_snapshot") transition("cancelled");
      } finally { lock.release(); }
    },
  };
}

/**
 * Close what an interrupted update of this installation left in the journal. An update that has nothing to install does
 * only this, because the open record would keep every other installation with the same home from updating. The caller
 * holds the update mutex, so no installer is running any more. A problem here never fails the command.
 */
export function settleManagedActivation({ home, packageDir, manager, owner, currentVersion, warn = console.warn }) {
  try {
    if (!lstatSync(join(home, "update", "journal.json"), { throwIfNoEntry: false })) return;
    home = directory(home);
    if (!parentOwnsUpdateMutex(home, process.pid)) throw new Error("it needs the update mutex");
    const left = readActivationJournal({ home });
    if (left.status === "absent") return;
    if (left.status !== "known") throw new Error("the record is " + left.status);
    if (left.value.manager !== manager || !FINAL_PHASE[left.value.phase]) return;
    const { scopeRoot, owns } = selectInstallation({ packageDir, manager, owner, currentVersion });
    const lock = acquireActivationLock({ home });
    try {
      const { status, value } = readActivationJournal({ home, scopeRoot });
      if (status !== "known" || !FINAL_PHASE[value.phase] || !owns(value)) return;
      transitionActivationJournal({ home, scopeRoot, lock, expectedAttempt: value.attempt, expectedRevision: value.revision, patch: { phase: FINAL_PHASE[value.phase] } });
    } finally { lock.release(); }
  } catch (error) {
    warn("⚠️  The record of an interrupted update could not be closed completely: " + error.message + ". It can keep another installation that uses " + home + " from updating.");
  }
}
