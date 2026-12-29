import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { acquireActivationLock, activationHome, createUpdateRecord, publishActivationJournal, readActivationJournal, transitionActivationJournal } from "./activation-journal.mjs";
import { detectInstallFromPath } from "./install-detection.mjs";
import { assertTrustedDirectory, chooseLkgName, durableMove, externalInstallDecision, observedInstallIdentity } from "./lkg.mjs";
import { installedPackageVersion, listUpdateBackups, readSwapState, renameWithRetry, verifyInstallTree } from "./transactional-install.mjs";

// Updaters up to v2.100.38 wrote no swap record. Later ones without this journal record the version that they
// installed, and only an open swap to the live version counts. The newest backup holds the predecessor. Never look
// past one that this version cannot read or use.
const BACKUP_NAME = /^\.ocx-backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(?:-\d{4})?$/;

function legacySource(packageDir) {
  const newest = listUpdateBackups(packageDir).at(-1);
  if (!newest || !BACKUP_NAME.test(newest)) return null;
  const container = assertTrustedDirectory(join(dirname(packageDir), newest));
  if (!readdirSync(container).every(name => name === "opencodex" || name === ".ocx-swap.json")) return null;
  const swap = readSwapState(container);
  if (swap.kind !== "legacy" && !(swap.kind === "open" && swap.installed === installedPackageVersion(packageDir))) return null;
  return { source: join(container, "opencodex"), snapshot: swap.snapshot };
}

function verifiedPackage(root) {
  if (!lstatSync(root, { throwIfNoEntry: false })) return null;
  const observed = observedInstallIdentity(root);
  if (!observed.identity || !observed.version) return null;
  const manifest = join(root, "package.json");
  const stat = lstatSync(manifest);
  if (!stat.isFile() || stat.size > 256 * 1024) return null;
  const pkg = JSON.parse(readFileSync(manifest, "utf8"));
  if (pkg.name !== "@bitkyc08/opencodex" || pkg.version !== observed.version) return null;
  if (!lstatSync(join(root, "bin"), { throwIfNoEntry: false })?.isDirectory()
    || !lstatSync(join(root, "bin", "ocx.mjs"), { throwIfNoEntry: false })?.isFile()
    || !verifyInstallTree(root, observed.version).ok) return null;
  return observed;
}

/**
 * Adopt the backup of an updater without a journal. With a service, only the service command calls this, after it
 * verified the new definition: the wrapper of the older one still looks for the previous name. Without a
 * service, the new version calls it once it has proved that it serves, and names the package that did.
 */
export function registerLegacyBackup({ home, packageDir, serviceRegistered = true, serving }) {
  // Ordinary installs and journaled updates need no legacy lock or home writes.
  if (!listUpdateBackups(packageDir).length) return { promoted: false, reason: "no-legacy-backup" };
  if (basename(packageDir) !== "opencodex" || detectInstallFromPath(packageDir) !== "npm") {
    return { promoted: false, reason: "not-npm" };
  }
  home = activationHome(home);
  const scopeRoot = dirname(packageDir);
  const lock = acquireActivationLock({ home });
  const scope = { home, scopeRoot, lock };
  try {
    if (readActivationJournal(scope).status !== "absent") return { promoted: false, reason: "journal-present" };
    const { source, snapshot } = legacySource(packageDir) ?? {};
    if (!source) return { promoted: false, reason: "no-legacy-backup" };
    const old = verifiedPackage(source);
    const to = verifiedPackage(packageDir);
    if (!old || !to || to.version === old.version) {
      return { promoted: false, reason: "unverified-package" };
    }
    if (serving && externalInstallDecision(to, serving).cancelled) return { promoted: false, reason: "package-changed" };
    const attempt = randomUUID();
    const target = join(scopeRoot, chooseLkgName(scopeRoot, old.version, attempt));
    // Publish only into an absent slot. beginActivationJournal would also
    // permit superseding a terminal record, which is never a first update.
    const record = publishActivationJournal({ ...scope, record: createUpdateRecord({
      attempt, manager: "npm", legacyFirstUpdate: true, serviceDefinitionRegistered: serviceRegistered,
      legacyBackup: source, ...(snapshot ? { legacySnapshot: snapshot } : {}), snapshotPolicy: "not-required", from: { ...old, root: target }, to,
    }) });
    const authorize = () => {
      if (legacySource(packageDir)?.source !== source
        || externalInstallDecision(verifiedPackage(source), old).cancelled
        || externalInstallDecision(verifiedPackage(packageDir), to).cancelled) return false;
      const journal = readActivationJournal(scope);
      lock.assertHeld();
      return journal.status === "known" && JSON.stringify(journal.value) === JSON.stringify(record)
        && !lstatSync(target, { throwIfNoEntry: false });
    };
    durableMove((from, dest) => renameWithRetry(undefined, from, dest, authorize), source, target);
    if (externalInstallDecision(observedInstallIdentity(target), record.from).cancelled
      || externalInstallDecision(observedInstallIdentity(packageDir), to).cancelled) {
      throw new Error("Installation changed during legacy backup promotion");
    }
    const probation = transitionActivationJournal({ ...scope, expectedAttempt: attempt,
      expectedRevision: record.revision, patch: { phase: "probation" } });
    return { promoted: true, record: probation };
  } finally { lock.release(); }
}
