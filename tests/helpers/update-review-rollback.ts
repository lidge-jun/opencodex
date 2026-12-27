// Best-effort regression lint data, not a security boundary or completeness proof.
// Review rows for what follows an npm swap: the updater's rollback of a version that did not start
// (update-rollback.mjs) and the serving proxy's removal of proven backups (backup-confirmation.ts).
// A file key may appear in only one table.
import type { UpdateReviewTable } from "./update-review-table";

export const rollbackReview: UpdateReviewTable = {
  staticImports: {
    "src/update/update-rollback.mjs": [
      // Guarded signal and private-artifact cleanup adapters.
      'import { guardedKill, ownedArtifactRm, probeProcessAlive } from "./mutation-guard.mjs";',
      // The live rename goes through the same guarded, retried rename as the swap.
      'import { installedPackageVersion, readSwapState, renameWithRetry, writeRecoveryMarker } from "./transactional-install.mjs";',
      'import { dirname, join } from "node:path";',
      'import { setTimeout as delay } from "node:timers/promises";',
    ],
    "src/update/backup-confirmation.ts": [
      'import { dirname, join, resolve } from "node:path";',
      'import { fileURLToPath } from "node:url";',
      'import { readRuntimePort } from "../config/process-state";',
      'import { proxyIdentityAt } from "../server/proxy-liveness";',
      'import { currentVersion, detectInstall } from "./index";',
      // Asynchronous removal of backups snapshotted at start, only after this proxy proved healthy.
      'import { ownedArtifactRmAsync } from "./mutation-guard.mjs";',
      'import { closeSwap, installedPackageVersion, listUpdateBackups, readSwapState, recoveryMarkerPath } from "./transactional-install.mjs";',
    ],
  },
  deferredImports: [],
  primitive: [],
  process: [],
  contracts: [
    ["src/update/update-rollback.mjs", "settleFailedStart", "guardedKill(() => true, \"own-child\", -child.pid, signal)", 1, "terminate only the process group of the start this updater spawned detached and still holds"],
    ["src/update/update-rollback.mjs", "rollbackUnhealthyUpdate", "renameWithRetry(rename, packageDir, rejected, () => mayReplacePackage() === true && restorable(), sleep)", 1, "caller reauthorizes package, owner and liveness immediately before the live tree moves"],
    ["src/update/update-rollback.mjs", "rollbackUnhealthyUpdate", "renameWithRetry(rename, backup, packageDir, undefined, sleep)", 1, "complete the authorized rollback"],
    ["src/update/update-rollback.mjs", "rollbackUnhealthyUpdate", "renameWithRetry(rename, packageDir, backup, undefined, sleep)", 1, "take back a previous version whose removal had started, so that the new tree returns"],
    ["src/update/update-rollback.mjs", "rollbackUnhealthyUpdate", "renameWithRetry(rename, rejected, packageDir, undefined, sleep)", 1, "undo the authorized rollback when its second rename failed"],
    ["src/update/update-rollback.mjs", "rollbackUnhealthyUpdate", "ownedArtifactRm(container,", 1, "remove the rejected tree after the previous version is in place"],
  ],
};
