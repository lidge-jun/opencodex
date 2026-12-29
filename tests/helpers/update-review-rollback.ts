// Best-effort regression lint data, not a security boundary or completeness proof.
// Review rows for what follows an npm swap: the updater's rollback of a version that did not start
// (update-rollback.mjs) and the serving proxy's activation proof and legacy registration.
// A file key may appear in only one table.
import type { UpdateReviewTable } from "./update-review-table";

export const rollbackReview: UpdateReviewTable = {
  staticImports: {
    "src/update/update-rollback.mjs": [
      // Guarded signal adapters.
      'import { guardedKill, probeProcessAlive } from "./mutation-guard.mjs";',
      'import { setTimeout as delay } from "node:timers/promises";',
    ],
    "src/update/backup-confirmation.ts": [
      // Read-only identity of the package that this proxy runs.
      'import { externalInstallDecision, observedInstallIdentity } from "./lkg.mjs";',
      'import { basename, dirname, join, resolve } from "node:path";',
      'import { fileURLToPath } from "node:url";',
      'import { getConfigDir } from "../config/config-dir";',
      'import { readRuntimePort } from "../config/process-state";',
      'import { proxyIdentityAt } from "../server/proxy-liveness";',
      'import { currentVersion, detectInstall } from "./index";',
      'import { isShutdownDraining } from "../server/lifecycle";',
      'import { acquireActivationLock, activationHome, readActivationJournal, transitionActivationJournal, type ActivationRecord } from "./activation-journal.mjs";',
      // The boot probation in place of an answer on the port. In this process it only reads and journals.
      'import { createJournalAdapter, runBootProbation } from "./boot-probation.mjs";',
      'import { completeFacts, isWatched, JUDGED_PHASES, OPEN_PHASES, probationRequest, watchActivation } from "./boot-probation-start.mjs";',
      'import { inspectUpdateSyncMutex } from "./sync-update-mutex.mjs";',
      'import { confirmServingActivation } from "./launcher-update-flow.mjs";',
      'import { registerLegacyBackup } from "./legacy-promotion.mjs";',
      'import { installedPackageVersion, listUpdateBackups, readSwapState } from "./transactional-install.mjs";',
    ],
    "src/update/legacy-promotion.mjs": [
      'import { randomUUID } from "node:crypto";',
      'import { lstatSync, readdirSync, readFileSync } from "node:fs";',
      'import { basename, dirname, join } from "node:path";',
      'import { acquireActivationLock, activationHome, createUpdateRecord, publishActivationJournal, readActivationJournal, transitionActivationJournal } from "./activation-journal.mjs";',
      'import { detectInstallFromPath } from "./install-detection.mjs";',
      'import { assertTrustedDirectory, chooseLkgName, durableMove, externalInstallDecision, observedInstallIdentity } from "./lkg.mjs";',
      'import { installedPackageVersion, listUpdateBackups, readSwapState, renameWithRetry, verifyInstallTree } from "./transactional-install.mjs";',
    ],
  },
  deferredImports: [
    'src/update/backup-confirmation.ts:serviceInstalled:{ isServiceInstalled } = await import("../service/orchestration")',
  ],
  primitive: [],
  process: [],
  contracts: [
    ["src/update/legacy-promotion.mjs", "registerLegacyBackup", "renameWithRetry(undefined, from, dest, authorize)", 1, "move only the verified predecessor after registration and a durable, locked journal readback"],
    ["src/update/update-rollback.mjs", "settleFailedStart", "guardedKill(() => true, \"own-child\", -child.pid, signal)", 1, "terminate only the process group of the start this updater spawned detached and still holds"],
  ],
};
