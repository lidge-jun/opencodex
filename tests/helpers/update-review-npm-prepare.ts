// Best-effort regression lint data, not a security boundary or completeness proof.
// Review rows for the split npm update: preparing beside the running proxy (npm-prepare.mjs with
// npm-stage-checks.mjs) and activating what was prepared (npm-activate.mjs).
// A file key may appear in only one table.
import type { UpdateReviewTable } from "./update-review-table";

export const npmPrepareReview: UpdateReviewTable = {
  staticImports: {
    "src/update/npm-stage-checks.mjs": [
      'import { createHash } from "node:crypto";',
      'import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";',
      'import { isAbsolute, join, posix, relative, sep } from "node:path";',
      'import { isRealBunBinary } from "../lib/bun-binary-validator.mjs";',
      'import { launcherProbeDirectory, probeOptions } from "./bun-probe-policy.mjs";',
      // Two bounded --version starts of the staged version, in a private home.
      'import { observedInstallIdentity } from "./lkg.mjs";',
      'import { probeSpawnSync } from "./mutation-guard.mjs";',
      'import { installedPackageVersion } from "./transactional-install.mjs";',
    ],
    "src/update/npm-prepare.mjs": [
      'import { randomBytes, randomUUID } from "node:crypto";',
      // Writes only the marker, manifests and empty folders of its own new stage.
      'import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";',
      'import { basename, dirname, join, relative } from "node:path";',
      'import { bunNeedsRebuild, lockedInstallIntegrityMatches, manifestDepsMatch, normalizePackageBin, observeInstall, sameInstall, sha512Integrity, singleTarball, stageHasOnlyTargetPackage, stagedBunEntrySafe, stagedRuntimeRefusal, } from "./npm-stage-checks.mjs";',
      'import { stateCompatibilityRefusal } from "./state-compatibility.mjs";',
      'import { removeOwnedStage, renameWithRetry, sweepUpdateLeftovers, UPDATE_OWNER_MARKER, verifyInstallTree } from "./transactional-install.mjs";',
    ],
    "src/update/npm-activate.mjs": [
      'import { lstatSync, mkdirSync } from "node:fs";',
      'import { basename, dirname, join } from "node:path";',
      'import { guardedRenameSync } from "./mutation-guard.mjs";',
      'import { liveDrift, localDrift, normalizeRequest, note, prepareNpmUpdate, releaseStage, resolveTarget, retainStage, stageDrift, takePrepared, unchanged } from "./npm-prepare.mjs";',
      'import { renameWithRetry, writeRecoveryMarker } from "./transactional-install.mjs";',
    ],
  },
  deferredImports: [],
  primitive: [
    ["src/update/npm-stage-checks.mjs:lockedInstallIntegrityMatches:entry.link", "read-only: package-lock.json boolean field check, not fs.link"],
    ["src/update/npm-stage-checks.mjs:stagedBunEntrySafe:entry.link", "read-only: package-lock.json boolean field check, not fs.link"],
    ["src/update/npm-stage-checks.mjs:stagedRuntimeRefusal:probe = probeSpawnSync", "bounded --version starts of the staged Bun and launcher, with private OpenCodex and Codex homes"],
    ["src/update/npm-prepare.mjs:<module>:import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from \"node:fs\";", "only the private stage below is created, marked and seeded with its pinned lockfile or fallback folders"],
    ["src/update/npm-prepare.mjs:createStage:mkdir = deps.mkdir ?? mkdirSync", "private stage mkdir alias; only the exact calls below"],
    ["src/update/npm-prepare.mjs:createStage:mkdir(root)", "exclusive new randomly named private stage; existing directory fails"],
    ["src/update/npm-prepare.mjs:createStage:mkdir(join(root, \"probe-home\"))", "private probe home inside the exclusively owned stage"],
    ["src/update/npm-prepare.mjs:createStage:mkdir(join(root, \"tarball\"))", "fallback npm pack destination inside the exclusively owned stage"],
    ["src/update/npm-prepare.mjs:createStage:mkdir(join(root, \"lib\"))", "POSIX global prefix directory on the fallback pack+install path (#5760)"],
    ["src/update/npm-prepare.mjs:createStage:writeFileSync(join(root, UPDATE_OWNER_MARKER), JSON.stringify({ schema: 1, kind: \"staging\", pkgName, pid: process.pid, createdAt: Date.now(), attempt }), { flag: \"wx\" })", "exclusive private staging marker"],
    ["src/update/npm-prepare.mjs:createStage:writeFileSync(join(root, \"package.json\"), manifestJson, { flag: \"wx\" })", "exclusive synthetic stage manifest pinning only the target package version and npm 12 bun allowScripts"],
    ["src/update/npm-prepare.mjs:createStage:writeFileSync(join(root, \"package-lock.json\"), lockfileJson, { flag: \"wx\" })", "exclusive synthetic stage lockfile pinning the registry sha512 and tarball"],
    ["src/update/npm-prepare.mjs:discardStage:renameWithRetry(deps.rename, stage.root, hidden)", "hide the recognised private stage under an unknown name before it is removed"],
    ["src/update/npm-prepare.mjs:discardStage:removeOwnedStage(hidden, { rm: deps.rm })", "remove the private stage recognised again under its unknown name"],
    ["src/update/npm-activate.mjs:<module>:import { lstatSync, mkdirSync } from \"node:fs\";", "only the package's parent folder inside the transaction's own stage"],
    ["src/update/npm-activate.mjs:transactionAdapter:mkdirSync(dirname(target), { recursive: true })", "package parent inside the staging prefix the transaction just created"],
    ["src/update/npm-activate.mjs:transactionAdapter:renameWithRetry(options.deps?.rename, to, from, () => lstatSync(from, { throwIfNoEntry: false }) === undefined)", "put another installer's package back into its vacant place"],
  ],
  process: [],
  contracts: [
    ["src/update/npm-prepare.mjs", "createStage", "mkdir(root)", 1, "exclusive new randomly named private stage"],
    ["src/update/npm-prepare.mjs", "createStage", "writeFileSync(join(root, UPDATE_OWNER_MARKER),", 1, "exclusive marker inside the stage just created"],
    ["src/update/npm-prepare.mjs", "createStage", "mkdir(join(root, \"probe-home\"))", 1, "private probe home inside the stage just created"],
    ["src/update/npm-prepare.mjs", "createStage", "mkdir(join(root, \"tarball\"))", 1, "fallback npm pack destination inside the stage just created"],
    ["src/update/npm-prepare.mjs", "createStage", "mkdir(join(root, \"lib\"))", 1, "POSIX global prefix directory inside the fallback stage"],
    ["src/update/npm-prepare.mjs", "createStage", "writeFileSync(join(root, \"package.json\"), manifestJson, { flag: \"wx\" })", 1, "exclusive synthetic manifest inside the stage just created"],
    ["src/update/npm-prepare.mjs", "createStage", "writeFileSync(join(root, \"package-lock.json\"), lockfileJson, { flag: \"wx\" })", 1, "exclusive synthetic lockfile inside the stage just created"],
    ["src/update/npm-prepare.mjs", "discardStage", "renameWithRetry(deps.rename, stage.root, hidden)", 1, "hide a stage recognised by identity and marker"],
    ["src/update/npm-prepare.mjs", "discardStage", "renameWithRetry(undefined, hidden, stage.root)", 1, "put back an entry that turned out not to be the stage"],
    ["src/update/npm-activate.mjs", "transactionAdapter", "mkdirSync(dirname(target), { recursive: true })", 1, "package parent inside the transaction's own staging prefix"],
    ["src/update/npm-activate.mjs", "transactionAdapter", "renameWithRetry(undefined, record.stagedPackage, target)", 1, "move the verified package from this update's stage into the transaction's stage"],
    ["src/update/npm-activate.mjs", "transactionAdapter", "guardedRenameSync(() => true, from, to)", 1, "the transaction authorizes each move before it calls this injected rename"],
    ["src/update/npm-activate.mjs", "transactionAdapter", "renameWithRetry(options.deps?.rename, to, from,", 1, "puts back another installer's package that the first move caught, only into a vacant place"],
  ],
};
