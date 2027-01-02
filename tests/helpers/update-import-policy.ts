// Best-effort regression lint data for known dependency edges and bindings, not a
// security boundary or completeness proof. Runtime mutation guards enforce authority.
import { orchestratedChildReview } from "./update-review-orchestrated-child";
import { orchestratedEntryReview } from "./update-review-orchestrated-entry";
import { npmPrepareReview } from "./update-review-npm-prepare";
import { rollbackReview } from "./update-review-rollback";
import { selectorReview } from "./update-review-selector";
import { signedSupplyReview } from "./update-review-signed-supply";
import { mergeStaticImports } from "./update-review-table";

const baseStaticImports: Readonly<Record<string, readonly string[]>> = {
  "bin/ocx.mjs": [
    'import { bunProbeFlags, probeOptions, statusProbeOptions } from "../src/update/bun-probe-policy.mjs";',
    // Pre-mutation mutex admission and session/argument verification.
    'import { acquireSyncGuard, inspectUpdateSyncMutex, staleUpdateMarkerHint } from "../src/update/sync-update-mutex.mjs";',
    'import { isOrchestratedUpdateArgv, parseOrchestratedUpdateArgs, parseOrchestratedChildArgs } from "../src/update/orchestrated-arguments.mjs";',
    'import { createLegacyUpdateSession, createOrchestratedChildSession, decodeOrchestratedExpect } from "../src/update/orchestrated-session.mjs";',
    'import { matchesOrchestratedPnpmOwner } from "../src/update/orchestrated-pnpm.mjs";',
    'import { createUpdatePlanToken, planAfterOwnRestart } from "../src/update/orchestrated-token.mjs";',
    // Reads whether the proxy serving after a direct start is the process that start created.
    'import { readParentPid } from "../src/update/supervised-recovery.mjs";',
    // The orchestration driver starts an independently admitted update child.
    'import { applyNodeOrchestratedUpdate } from "../src/update/orchestrated-node-driver.mjs";',
    'import { orchestratedUpdateStderrLine } from "../src/update/orchestrated-stderr.mjs";',
    // Package supervisor spawn is guarded by package authorization.
    'import { runPosixInstallerSync } from "../src/update/posix-install-supervisor.mjs";',
    "import { guardedRun, guardedSpawnSync, guardedExit, probeProcessAlive, relayOwnSignal } from \"../src/update/mutation-guard.mjs\";",
    "import { probeSpawn, probeSpawnSync } from \"../src/update/mutation-guard.mjs\";",
    "import { createSupervisionLatch, inspectDesktopSupervision } from \"../src/service/desktop-supervision.mjs\";",
    "import { planDesktopCliHandoff, runDesktopCliHandoff } from \"../src/lib/desktop-cli-handoff.mjs\";",
    "import { forwardLauncherSignals } from \"../src/lib/launcher-signal-forwarding.mjs\";",
    "import { desktopCliRecordPath } from \"../src/lib/desktop-cli-record.mjs\";",
    "import { STOP_HISTORY_INCOMPLETE_EXIT_CODE } from \"../src/update/stop-contract.mjs\";",
    "import { probeProxyEndpoint, probeProxyLiveness } from \"../src/update/proxy-liveness-probe.mjs\";",
    "import { decidePostStopUpdate, readStopSettlement, canRecoverServiceAfterStop, stopFailedWithProxyDown, stoppedProxyGuidance } from \"../src/update/stop-decision.mjs\";",
    "import { createUpdateServiceHomePolicy, isUpdateHomeProbe, parseUpdateWorkerHome, UPDATE_HOME_LAUNCHER_PROTOCOL, UPDATE_PACKAGE_ONLY_EXIT_CODE, UPDATE_PACKAGE_ONLY_PROTOCOL_VERSION } from \"../src/update/service-home-policy.mjs\";",
    "import { probeUpdateServiceHome, supportsUpdateHomeProbe, updateHomeProbeEnvironment } from \"../src/update/service-home-probe.mjs\";",
    "import { planStoppedRuntimeRecovery, planUpdateRuntimeHandling, } from \"../src/update/runtime-ownership.mjs\";",
    "import { inspectInstallStateBytes, selectAuthoritativeServiceState, serviceStateFilesFor, } from \"../src/service/install-state-contract.mjs\";",
    "import { acquireOwnershipMutationLease, ownershipMutationLeaseChildEnvironment, unprivilegedOwnershipMutationEnvironment, } from \"../src/service/ownership-mutation-lease.mjs\";",
    "import { randomBytes } from \"node:crypto\";",
    "import { createRequire } from \"node:module\";",
    "import { existsSync, readFileSync, readdirSync } from \"node:fs\";",
    "import { homedir } from \"node:os\";",
    "import { dirname, join, resolve } from \"node:path\";",
    "import { fileURLToPath } from \"node:url\";",
    "import { isRealBunBinary } from \"../src/lib/bun-binary-validator.mjs\";",
    "import { scopeTranspilerCacheToRuntime } from \"../src/lib/bun-transpiler-cache-scope.mjs\";",
    "import { findDesktopCli, findPathBun } from \"../src/lib/bun-path-runtime.mjs\";",
    "import { npmInvocation } from \"../src/update/npm-invocation.mjs\";",
    // Read-only: a plain update that can lower the version asks the Home downgrade guard through a bounded Bun probe.
    'import { mayLowerVersion, probeHomeDowngrade } from "../src/update/plain-downgrade-guard.mjs";',
    // Finishes interrupted login refreshes before an older version takes over; runs only after the package authority check.
    'import { drainForDowngrade } from "../src/update/credential-drain.mjs";',
    "import { probeInstallDirectoryWritable } from \"../src/update/install-dir-access.mjs\";",
    "import { detectWindowsPathShadowing } from \"../src/update/windows-path-shadow.mjs\";",
    "import { appendOwnPackageManagerPath, ownPackageManagerDirs } from \"../src/update/own-tool-path.mjs\";",
    // Both installer entry points authorize the package spawn.
    'import { runNpmInstall, runWindowsInstallerSync } from "../src/update/npm-install.mjs";',
    "import { pnpmInvocationForPath, resolvePnpmCommands } from \"../src/update/pnpm-invocation.mjs\";",
    "import { detectInstallOwnershipFromPath } from \"../src/update/install-detection.mjs\";",
    "import { pnpmOwnerInvocation, resolvePnpmGlobalOwner, runPnpmGlobalUpdate, } from \"../src/update/pnpm-global-install.mjs\";",
    "import { PNPM_READ_CWD, withPnpmCommandCwd, pnpmReadEnvironment } from \"../src/update/pnpm-read-policy.mjs\";",
    "import { checkRegistryPackageIntegrity } from \"../src/update/registry-integrity.mjs\";",
    "import { hasPendingTeardownIn } from \"../src/config/pending-teardown-names.mjs\";",
    "import { npmCachePreflightFailureMessage, resolveNpmCachePath, runNpmCachePreflight, } from \"../src/update/npm-cache-preflight.mjs\";",
    "import { handoffWindowsTrayForUpdate, planWindowsTrayUpdate, windowsTrayStopConfirmed } from \"../src/update/tray-update-plan.mjs\";",
    "import { launcherUsableAfterNpmUpdate, transactionalNpmUpdateAsync } from \"../src/update/transactional-install.mjs\";",
    // Writes only into a stage of its own, and gets no hook that could stop or replace anything.
    'import { npmPrepareEnvironment, prepareNpmUpdate, releaseOpenStages } from "../src/update/npm-prepare.mjs";',
    // The launcher's hooks authorize the stop, the restart and every rename.
    'import { activatePreparedNpmUpdate, transactionAdapter } from "../src/update/npm-activate.mjs";',
    'import { openManagedActivation, settleManagedActivation } from "../src/update/managed-activation.mjs";',
    "import { openLauncherActivation, restorePending, runLauncherUpdateStartup, updateContention } from \"../src/update/launcher-update-flow.mjs\";",
    "import { selectorRepairHint } from \"../src/update/selector-install.mjs\";",
    // Rollback of an npm swap whose new version did not start; the caller authorizes the live rename.
    'import { settleFailedStart } from "../src/update/update-rollback.mjs";',
    'import { createNpmStateSnapshotIfAllowed, interruptedRestoreRefusal, markStateSnapshotSwapped, npmRollbackFailure, startAuthorizer } from "../src/update/npm-state-snapshot.mjs";',
    // Only waits before the launcher exits, and keeps the count of refused starts.
    "import { serviceRefusalStateFile, waitBeforeRefusedServiceExit } from \"../src/service/start-refusal-pacing.mjs\";",
    "import { dashboardFailureMarker, dashboardStopMarker, manualUpdateFailureGuidance, npmPhaseFailureReason, npmUpdateFailureGuidance, takeDashboardFailureToken, takeDashboardStopToken, updateAdmissionFailure } from \"../src/update/update-failure-guidance.mjs\";",
    "import { captureCodexCliTransportEnv, CODEX_CLI_TRANSPORT_ENV_KEYS, CODEX_CLI_VERSION_MANAGER_ROOT_ENV_SLOTS, codexCliInspectionLookupSeeds, carriesCodexCliUpdateInspectionContext, isCodexCliUpdateInspectionArgv, launchContextCarriesEnvNames, } from \"../src/update/codex-cli-update-launch-policy.mjs\";",
    "import { createLauncherServiceFlow, UPDATED_STATUS_PROBE_MS } from \"../src/update/launcher-service-flow.mjs\";"
  ],
  "src/update/async-check.ts": [
    "import { probeSpawn } from \"./mutation-guard.mjs\";",
    "import { unprivilegedOwnershipMutationEnvironment } from \"../service/ownership-mutation-lease.mjs\";",
    "import { PKG, registrySpawnTarget, type Channel, type Installer } from \"./index\";",
    "import { PNPM_READ_CWD, pnpmReadEnvironment } from \"./pnpm-read-policy.mjs\";"
  ],
  "src/update/launcher-service-flow.mjs": [
    "import { existsSync, readFileSync } from \"node:fs\";",
    "import { join } from \"node:path\";",
    "import { statusProbeOptions } from \"./bun-probe-policy.mjs\";",
    "import { guardedRun, guardedSpawn, guardedSpawnSync, probeSpawnSync } from \"./mutation-guard.mjs\";",
    "import { probeProxyEndpoint, probeProxyLiveness } from \"./proxy-liveness-probe.mjs\";",
    "import { inspectPackageRuntimeLiveness, planUpdateRuntimeHandling } from \"./runtime-ownership.mjs\";",
    "import { freshServingPid, hasRestartableServiceManager, readParentPid, readServiceManagerPid, restartServiceManagerJob, supervisionVerdict, unsettledManagerWarning, unsupervisedRuntimeWarning, } from \"./supervised-recovery.mjs\";",
  ],
  "src/update/managed-activation.mjs": [
    "import { settleRecordedSnapshot } from \"./state-snapshot.mjs\";",
    "import { lstatSync, readFileSync, readlinkSync, realpathSync } from \"node:fs\";",
    "import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from \"node:path\";",
    "import { acquireActivationLock, beginActivationJournal, createUpdateRecord, readActivationJournal, transitionActivationJournal } from \"./activation-journal.mjs\";",
    "import { assertTrustedDirectory } from \"./lkg.mjs\";",
    "import { verifyOrchestratedInstall } from \"./orchestrated-tree.mjs\";",
    "import { parentOwnsUpdateMutex } from \"./sync-update-mutex.mjs\";",
    "import { verifyPnpmInstallTree } from \"./transactional-install.mjs\";",
  ],
  "src/update/launcher-modules.mjs": [
    "import { readFileSync } from \"node:fs\";",
    "import { dirname, join, relative, resolve } from \"node:path\";",
  ],
  "src/update/launcher-update-flow.mjs": [
    "import { launcherModules } from \"./launcher-modules.mjs\";",
    "import { randomUUID } from \"node:crypto\";",
    "import { lstatSync, readdirSync } from \"node:fs\";",
    "import { homedir } from \"node:os\";",
    "import { basename, dirname, join } from \"node:path\";",
    "import { DEFAULT_LOCK_LEASE_MS, acquireActivationLock, activationHome, beginActivationJournal, createUpdateRecord, inspectActivationLock, readActivationJournal, transitionActivationJournal } from \"./activation-journal.mjs\";",
    "import { chooseLkgName, clearRestorable, durableMove, externalInstallDecision, failedPath, lkgName, markRestorable, observedInstallIdentity, rollbackTwoAction, syncDirectories, syncFiles } from \"./lkg.mjs\";",
    "import { bootRestoreProbe, listUpdateBackups, readSwapState, renameWithRetry, verifyInstallTree, writeRecoveryMarker } from \"./transactional-install.mjs\";",
    "import { isUpdateInFlight, inspectUpdateMarker, inspectUpdateSyncMutex, parentOwnsUpdateMutex, updateMutexAgeMs } from \"./sync-update-mutex.mjs\";",
    "import { asksForHelp, checkNpmStateSnapshot, effectiveCodexHome, interruptedSnapshot, previousPackageMayReturn, settleRecordedSnapshot, UNMOVED } from \"./npm-state-snapshot.mjs\";",
    "import { inspectStateRestore, restoreState } from \"./state-restore.mjs\";",
    "import { snapshotPath } from \"./state-snapshot.mjs\";",
    "import { guardedRenameSync, ownedArtifactRm, ownedArtifactRmAsync } from \"./mutation-guard.mjs\";",
  ],
  "src/update/badge.ts": [
    "import { currentVersion, defaultUpdateTag, detectInstall, type Channel } from \"./index\";",
    "import { CACHE_MAX_AGE_MS, isNewer, isSourceBuildVersion, readVersionCache } from \"./notify\";"
  ],
  "src/update/bind-probe.ts": [
    "import { probeSpawnSync } from \"./mutation-guard.mjs\";"
  ],
  "src/update/check-types.ts": [],
  "src/update/bun-probe-policy.mjs": [
    'import { lstatSync } from "node:fs";',
    'import { dirname, isAbsolute, join, resolve } from "node:path";',
    'import { fileURLToPath } from "node:url";',
  ],
  "src/update/codex-cli-update-launch-policy.mjs": [],
  "src/update/config-preflight.ts": [
    // Read-only config descriptor inspection and passive raw diagnostics; warnings are discarded, no backup is written.
    'import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";',
    'import { configDiagnosticsFromRaw } from "../config/diagnostics";'
  ],
  "src/update/guarded-port-reclaim.ts": [
    "import { reclaimListenPort, type ReclaimListenPortOptions } from \"../server/port-reclaim\";"
  ],
  "src/update/guarded-runtime-ops.ts": [
    "import { confirmForcedStop, isProcessAlive, startIdentityOf, waitForExit } from \"../lib/process-control\";",
    "import { atomicWriteFile } from \"../config/atomic-write\";",
    "import { removePid, removeRuntimePort } from \"../config/process-state\";",
    "import { dropWindowsTcpRowsForLocalPort } from \"../server/windows-tcp-drop\";",
    "import { stopWinswService } from \"../lib/winsw\";",
    // #7771: Part A of the checked Windows stop; its authorizer is the service mutation gate.
    "import { runWindowsServiceStopPartA } from \"../service/windows-service-stop\";",
    "import { guardedRun, guardedKill, guardedExecFileSync, materializeMutationData, UpdateMutationRefusedError, type UpdateMutationAuthorizer } from \"./mutation-guard.mjs\";"
  ],
  "src/update/guarded-tray-ops.ts": [
    "import { getWindowsTrayStatus, startWindowsTray, stopWindowsTray } from \"../tray/windows\";",
    "import { guardedRun, UpdateMutationRefusedError, type UpdateMutationAuthorizer } from \"./mutation-guard.mjs\";"
  ],
  "src/update/index.ts": [
    // Read-only: refuses while an earlier update has not finished putting the state back.
    "import { startAuthorizer } from \"./npm-state-snapshot.mjs\";",
    // Child identity/session setup precedes mutation; installer supervisors authorize their spawns.
    'import { createLegacyUpdateSession, createOrchestratedChildSession, decodeOrchestratedExpect } from "./orchestrated-session.mjs";',
    'import { protectOrchestratedWorkerSignals } from "./orchestrated-child.mjs";',
    'import { runPosixInstallerSync } from "./posix-install-supervisor.mjs";',
    'import { runWindowsInstallerSync } from "./npm-install.mjs";',
    // Formatting only: recovery guidance for a refusal by a witnessless update marker (#8524).
    'import { staleUpdateMarkerHint } from "./sync-update-mutex.mjs";',
    'import { openManagedActivation, settleManagedActivation } from "./managed-activation.mjs";',
    "import { updateContention } from \"./launcher-update-flow.mjs\";",
    "import { guardedRun, guardedSpawn, guardedSpawnSync } from \"./mutation-guard.mjs\";",
    "import { probeSpawn, probeSpawnSync } from \"./mutation-guard.mjs\";",
    "import { createSupervisionLatch, inspectDesktopSupervision } from \"../service/desktop-supervision.mjs\";",
    "import { manualUpdateFailureGuidance, updateAdmissionFailure } from \"./update-failure-guidance.mjs\";",
    "import { STOP_HISTORY_INCOMPLETE_EXIT_CODE } from \"./stop-contract.mjs\";",
    "import { proxyIdentityAt } from \"../server/proxy-liveness\";",
    "import { probeProxyEndpoint, probeProxyLiveness } from \"./proxy-liveness-probe.mjs\";",
    "import { decidePostStopUpdate, readStopSettlement, canRecoverServiceAfterStop, stopFailedWithProxyDown, stoppedProxyGuidance } from \"./stop-decision.mjs\";",
    "import { existsSync, readFileSync, readdirSync } from \"node:fs\";",
    "import { fileURLToPath } from \"node:url\";",
    "import { dirname, isAbsolute, join, resolve } from \"node:path\";",
    "import { getConfigDir, getConfigPath, loadConfig } from \"../config\";",
    'import { runConfigPreflight } from "./config-preflight";',
    "import { readPid, readRuntimePort, getRuntimePortPath } from \"../config/process-state\";",
    "import { pendingTeardownOutstanding } from \"../config/pending-teardown\";",
    "import { planUpdateRuntimeHandling, planStoppedRuntimeRecovery, inspectPackageRuntimeLiveness } from \"./runtime-ownership.mjs\";",
    "import { unprivilegedOwnershipMutationEnvironment } from \"../service/ownership-mutation-lease.mjs\";",
    "import { withUpdateOwnershipLease, readUpdateRuntimeTarget } from \"./ownership-transaction\";",
    "import { createUpdateServiceHomePolicy, parseUpdateWorkerHome, UPDATE_PACKAGE_ONLY_EXIT_CODE } from \"./service-home-policy.mjs\";",
    "import { npmInvocation } from \"./npm-invocation.mjs\";",
    // Read-only: compares two version strings.
    'import { mayLowerVersion } from "./plain-downgrade-guard.mjs";',
    // Finishes interrupted login refreshes before an older version takes over; runs only after the package authority check.
    'import { drainForDowngrade } from "./credential-drain.mjs";',
    // Read-only: resolves the path of the Codex home for that drain.
    'import { resolveCodexHomeDir } from "../codex/home";',
    "import { probeInstallDirectoryWritable } from \"./install-dir-access.mjs\";",
    "import { detectWindowsPathShadowing } from \"./windows-path-shadow.mjs\";",
    "import { pnpmInvocation, pnpmInvocationForPath, resolvePnpmCommands } from \"./pnpm-invocation.mjs\";",
    "import { detectInstallOwnershipFromPath } from \"./install-detection.mjs\";",
    "import { pnpmOwnerInvocation, pnpmOwnerEnvironment, readPnpmGlobalPackage, resolvePnpmGlobalOwner, runPnpmGlobalUpdate, } from \"./pnpm-global-install.mjs\";",
    "import { checkRegistryPackageIntegrity } from \"./registry-integrity.mjs\";",
    "import { npmCachePreflightFailureMessage, runNpmCachePreflight, } from \"./npm-cache-preflight.mjs\";",
    "import { handoffWindowsTrayForUpdate, planWindowsTrayUpdate } from \"./tray-update-plan.mjs\";",
    "import { withProcessRuntimeProvenance } from \"../lib/bun-runtime\";",
    "import { withoutSiblingMarker } from \"../codex/sibling-start\";",
    "import { packageVersion } from \"../lib/package-version\";",
    "import { isStandaloneModuleUrl } from \"../lib/standalone\";",
    "import { selfLaunchArgv } from \"../lib/self-launch-argv\";",
    "import { PNPM_READ_CWD, withPnpmCommandCwd, pnpmReadEnvironment } from \"./pnpm-read-policy.mjs\";",
    "import { freshServingPid, hasRestartableServiceManager, readParentPid, readServiceManagerPid, restartServiceManagerJob, supervisionVerdict, unsettledManagerWarning, unsupervisedRuntimeWarning, } from \"./supervised-recovery.mjs\";"
  ],
  "src/update/install-detection.mjs": [
    "import { existsSync, readFileSync, realpathSync, statSync } from \"node:fs\";",
    // Dependency-free pnpm store-layout spelling shared with the tree verifier (#8183).
    "import { isInMarkedPnpmCustomStore, isInPnpmGlobalStoreLinks } from \"./pnpm-store-layout.mjs\";"
  ],
  // Pre-mutation exclusive temp-file write probe for install-directory writability (avoids Windows FILE_ATTRIBUTE_READONLY false positives).
  "src/update/install-dir-access.mjs": [
    "import { randomBytes } from \"node:crypto\";",
    "import { closeSync, constants, openSync, unlinkSync } from \"node:fs\";",
    "import { join, win32 } from \"node:path\";"
  ],
  // Read-only Windows PATH shadowing detection for multiple ocx copies.
  "src/update/windows-path-shadow.mjs": [
    "import { existsSync, realpathSync } from \"node:fs\";",
    "import { win32 } from \"node:path\";"
  ],
  "src/update/job-command-summary.ts": [
    "import { isKnownNpmErrorCode, isKnownPosixSyscall } from \"./job-text\";",
    "import { DASHBOARD_FAILURE_ARG, DASHBOARD_STOP_ARG, dashboardFailureMessage, dashboardStopFailureMessage, GUI_UPDATE_FAILURE_NEXT_STEP, isDashboardDiagnosticReason, readDashboardFailure, readDashboardProxyDown, readDashboardProxyRestored, readDashboardStopReason, type DashboardFailure, } from \"./update-failure-guidance.mjs\";"
  ],
  "src/update/job-pinned-start.ts": [
    "import { guardedSpawn } from \"./mutation-guard.mjs\";",
    "import { closeSync, mkdirSync, openSync, writeSync } from \"node:fs\";",
    "import { join } from \"node:path\";",
    "import { getConfigDir } from \"../config\";",
    "import { withoutSiblingMarker } from \"../codex/sibling-start\";"
  ],
  "src/update/job-supervised-restart.ts": [
    "import { getConfigDir } from \"../config\";",
    // Read-only: refuses while an earlier update has not finished putting the state back.
    "import { interruptedRestoreRefusal } from \"./npm-state-snapshot.mjs\";",
    "import { readRuntimePort } from \"../config/process-state\";",
    "import { proxyIdentityAt } from \"../server/proxy-liveness\";",
    "import { createUpdateServiceHomePolicy, inspectUpdateServiceHome, updateServiceHomeRefusal, type UpdateServiceHomeInspector } from \"./service-home-authority\";",
    "import { guardedRun, UpdateMutationRefusedError } from \"./mutation-guard.mjs\";",
    "import { freshServingPid, hasRestartableServiceManager, readParentPid, readServiceManagerPid, restartServiceManagerJob, supervisionVerdict, unsettledManagerWarning, unsupervisedRuntimeWarning, } from \"./supervised-recovery.mjs\";"
  ],
  "src/update/job-update-home.ts": [
    "import { getConfigDir } from \"../config\";",
    // Read-only: refuses while an earlier update has not finished putting the state back.
    "import { interruptedRestoreRefusal } from \"./npm-state-snapshot.mjs\";",
    "import { probeSpawnSync } from \"./mutation-guard.mjs\";",
    "import { createUpdateServiceHomePolicy, inspectUpdateServiceHome, type UpdateServiceHomeInspector } from \"./service-home-authority\";",
    "import { UPDATE_PACKAGE_ONLY_EXIT_CODE, UPDATE_WORKER_HOME_FLAG, updateWorkerHomeArgv } from \"./service-home-policy.mjs\";",
    "import { currentServiceHomes } from \"../service/state\";",
    "import { probeUpdatePackageOnlyLauncher, updateHomeProbeEnvironment } from \"./service-home-probe.mjs\";"
  ],
  "src/update/job-update-tray.ts": [
    "import { handoffWindowsTrayForUpdate, planWindowsTrayUpdate } from \"./tray-update-plan.mjs\";"
  ],
  "src/update/job-windows-restart.ts": [
    "import { guardedStopWindowsChecked } from \"./guarded-runtime-ops\";"
  ],
  "src/update/job.ts": [
    // Read-only: refuses a start while an update has not finished putting the state back.
    "import { startAuthorizer } from \"./npm-state-snapshot.mjs\";",
    "import { debPackageOwning, debUpdateHint } from \"./deb-ownership\";",
    "import { guardedRun, guardedSpawnSync, materializeMutationData } from \"./mutation-guard.mjs\";",
    "import { probeSpawn, probeSpawnSync } from \"./mutation-guard.mjs\";",
    "import { existsSync, mkdirSync, readFileSync } from \"node:fs\";",
    "import { dirname, join, sep } from \"node:path\";",
    "import { fileURLToPath } from \"node:url\";",
    "import { atomicWriteFile, getConfigDir, loadConfig } from \"../config\";",
    "import { readPid, readRuntimePort, verifyPidIdentity } from \"../config/process-state\";",
    "import { isProcessAlive } from \"../lib/process-control\";",
    "import { selfLaunchArgv } from \"../lib/self-launch-argv\";",
    // Pure text function without imports: returns one value as a quoted PowerShell string.
    "import { quotePowerShell } from \"../lib/powershell-quote.mjs\";",
    "import { buildWindowsElevatedArgumentList, resolveTrustedWindowsPowerShellExe, } from \"../lib/windows-elevation\";",
    "import { listListenPids, scanListenPids, type ListenPidScan } from \"../server/port-reclaim\";",
    "import { guardedReclaimListenPort as reclaimListenPort } from \"./guarded-port-reclaim\";",
    "import { guardedKillProxy, guardedRemovePid, guardedRemoveRuntimePort, guardedDropWindowsTcp, guardedPublishJob, type KillProxy } from \"./guarded-runtime-ops\";",
    // Bounded local identity and proof reads. None of these helpers controls a process.
    "import { observeStartupEndpoint, proxyIdentityAt } from \"../server/proxy-liveness\";",
    "import { RuntimeCapabilityCache } from \"../protocols/runtime-capabilities\";",
    "import { discoverRuntimeCapabilities, RuntimeDiscoveryUnavailable } from \"../server/runtime-discovery\";",
    "import { isServiceInstalled, isServiceViable } from \"../service\";",
    "import { stopWindowsServiceForRestart, WINDOWS_SERVICE_STOP_ABORT } from \"./job-windows-restart\";",
    "import { createUpdateServiceHomePolicy, inspectUpdateServiceHome, type UpdateServiceHomeInspector } from \"./service-home-authority\";",
    "import { runUpdateRestartWithOwnershipLease, type ServiceOwnershipResolution } from \"./restart-ownership\";",
    "import { restartServiceManagerAfterUpdate, unsettledManagerRestartFailure, unsupervisedRestartFailure, type ManagerRestartFn } from \"./job-supervised-restart\";",
    "import { type Channel, type Installer, PKG, STANDALONE_UPDATE_HINT, checkUpdatePackageIntegrity, currentVersion, defaultUpdateTag, detectInstall, detectInstallOwnership, latestVersion, miseUpdateCommand, updateCommand, updateCommandStr, resolveCurrentPnpmGlobalOwner, resolvePnpmActiveLauncher, } from \"./index\";",
    "import { managedReleaseDirectory } from \"./managed-release\";",
    "import { isNewer } from \"./notify\";",
    "import { isRealBunBinary } from \"../lib/bun-binary-validator.mjs\";",
    "import { planWindowsTrayUpdate } from \"./tray-update-plan.mjs\";",
    "import { npmCachePreflightFailureMessage, runNpmCachePreflight, type NpmCachePreflightReason, } from \"./npm-cache-preflight.mjs\";",
    "import { guiUpdateWorkerCommand } from \"./worker-launch\";",
    "import { prepareWorkerUpdateHome, packageOnlyUpdateSucceeded } from \"./job-update-home\";",
    "import { defaultWorkerTrayHandoff } from \"./job-update-tray\";",
    "import { spawnWorkerPinnedStart } from \"./job-pinned-start\";",
    "import { spawnBindProbe, strictBindProbeScript } from \"./bind-probe\";",
    "import { withoutUpdateTeardownHandover, withUpdateTeardownHandover } from \"./teardown-handover\";",
    // #9626 moved persisted job text into a pure leaf; it opens no process, file or network capability.
    "import { RELEASE_NOTES_URL, sanitizePersistedUpdateJob, withheldSummary } from \"./job-text\";",
    "import { prepareDashboardMutationCommand, readDashboardMutationOutcome, resolveDashboardCommandFailureMessage, summarizeCommandOutput } from \"./job-command-summary\";",
    "import { runMutationChild } from \"./timed-mutation-child\";"
  ],
  "src/update/timed-mutation-child.ts": [
    "import { guardedRun, guardedSpawn, type UpdateMutationAuthorizer } from \"./mutation-guard.mjs\";"
  ],
  // #8911: a read-only accessor of the launch context the Node launcher bound at startup;
  // it opens no process, file or network capability and only selects update guidance.
  "src/update/managed-release.ts": [
    "import { trustedManagedReleaseOptIn } from \"../cli/launcher-context\";"
  ],
  "src/update/mise-launcher-target.ts": [
    "import { realpathSync } from \"node:fs\";",
    "import { dirname, isAbsolute, join } from \"node:path\";",
    "import { observePackageManifestAt, packageManifestPathIn, runningPackageRoot, } from \"../lib/package-tree-integrity\";",
    "import { readServiceInstallState, SERVICE_MANAGED_ENV } from \"../service/state\";",
    "import { detectInstallOwnershipFromPath, type InstallOwnership } from \"./install-detection.mjs\";"
  ],
  "src/update/mutation-guard.mjs": [
    "import { spawn, spawnSync, execFile, execFileSync } from \"node:child_process\";",
    "import { renameSync, rmSync, unlinkSync } from \"node:fs\";",
    // Asynchronous form of the private-artifact removal, for a process that is serving.
    "import { rm } from \"node:fs/promises\";"
  ],
  "src/update/notify.ts": [
    "import { probeSpawn } from \"./mutation-guard.mjs\";",
    "import { existsSync, readFileSync } from \"node:fs\";",
    "import { join } from \"node:path\";",
    "import { isatty } from \"node:tty\";",
    "import { createInterface } from \"node:readline/promises\";",
    "import { atomicWriteFile, getConfigDir } from \"../config\";",
    "import { hasStarPromptRun } from \"../cli/star-prompt\";",
    "import { selfLaunchArgv } from \"../lib/self-launch-argv\";",
    "import { type Channel, currentVersion, detectInstall, latestVersion, runUpdate, updateCommandStr, updateTag, } from \"./index\";"
  ],
  "src/update/npm-cache-preflight.mjs": [
    'import { BUN_PROBE_CWD, bunProbeFlags, selfProbeUsesBun } from "./bun-probe-policy.mjs";',
    "import { lstatSync, readdirSync, realpathSync, statSync } from \"node:fs\";",
    "import { probeSpawnSync } from \"./mutation-guard.mjs\";",
    "import { homedir } from \"node:os\";",
    "import { dirname, isAbsolute, resolve } from \"node:path\";",
    "import { fileURLToPath } from \"node:url\";",
    "import { npmInvocation } from \"./npm-invocation.mjs\";"
  ],
  "src/update/npm-install.mjs": [
    // Package supervisor dispatch is guarded; arguments are materialized before authorization.
    'import { guardedSpawn, guardedSpawnSync, materializeMutationData } from "./mutation-guard.mjs";',
    "import { dirname, join, win32 } from \"node:path\";",
    "import { fileURLToPath } from \"node:url\";",
    // Windows installer witness publication before the supervisor request (#8524).
    'import { publishWindowsInstallerPid } from "./windows-installer-marker.mjs";',
    // Refuses the Windows supervisor test seam outside a test process.
    'import { isTestHomeGuardArmed } from "./test-home-guard.mjs";'
  ],
  "src/update/npm-invocation.mjs": [
    "import { existsSync, realpathSync } from \"node:fs\";",
    "import { win32 } from \"node:path\";"
  ],
  "src/update/windows-installer-marker.mjs": [
    // Unique temp name for the marker publication.
    'import { randomUUID } from "node:crypto";',
    // Marker publication: replaces only a marker awaiting an installer.
    'import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";',
    // Read-only home derivation for the test-home guard.
    'import { dirname } from "node:path";',
    // Signal-zero liveness of an earlier recorded supervisor.
    'import { probeProcessAlive } from "./mutation-guard.mjs";',
    // Read-only: the installer supervisor's creation identity, and judging an earlier one by it.
    'import { observeRecordedHolder, startIdentityOf } from "../lib/process-holder.mjs";',
    // Refuses the real home under test.
    'import { assertNotRealHomeUnderTest } from "./test-home-guard.mjs";',
    // Bounded Windows transient-lock retry for marker read and rename.
    'import { retryWindowsTransientFs } from "./windows-fs-retry.mjs";',
  ],
  "src/update/windows-fs-retry.mjs": [],
  // Supervisor entry: its reviewed caller launches it through the package-guarded spawn; it runs only what its stdin caller supplies.
  "src/update/posix-install-supervisor-entry.mjs": [
    // Supervisor entry body; see the supervisor rows for what it enforces.
    'import { runPosixInstallerSupervisorMain } from "./posix-install-supervisor.mjs";',
  ],
  "src/update/posix-install-supervisor.mjs": [
    // Installer spawn in the supervisor child; its reviewed caller launches it through guardedSpawnSync at line 18.
    'import { spawn } from "node:child_process";',
    // Guarded package authorization precedes supervisor spawn.
    'import { guardedSpawnSync } from "./mutation-guard.mjs";',
    // Marker publication in the supervisor child: replaces only a mutating marker.
    'import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";',
    // Read-only resolution of the supervisor entry.
    'import { fileURLToPath } from "node:url";',
    // Read-only construction of the supervisor entry path.
    'import { dirname, join } from "node:path";',
    // Read-only: the installer's creation identity, recorded beside its PID in the marker.
    'import { startIdentityOf } from "../lib/process-holder.mjs";',
  ],
  // Admission mutex and home checks precede update mutation.
  "src/update/sync-update-mutex.mjs": [
    // Pre-mutation home creation and read-only marker inspection.
    'import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync } from "node:fs";',
    // Read-only construction of admission and marker paths.
    'import { dirname, join, posix, win32 } from "node:path";',
    // Pre-mutation admission lease and read-only lease inspection.
    'import { acquireOwnershipMutationLease, inspectOwnershipMutationLease, ownershipMutationLeasePath } from "../service/ownership-mutation-lease.mjs";',
    // Read-only construction of ownership lease paths.
    'import { serviceStateFilesFor } from "../service/install-state-contract.mjs";',
    // Pre-mutation test-home assertion and read-only test detection.
    'import { assertNotRealHomeUnderTest, isTestHomeGuardArmed } from "./test-home-guard.mjs";',
    // Pre-mutation: writes the uninstall ownership record, only into an absent or empty home, before the mutex.
    'import { claimEmptyHome } from "../lib/config-ownership-create.mjs";',
    // Read-only: judges a recorded worker or installer by its creation identity before any signal-zero answer.
    'import { observeRecordedHolder } from "../lib/process-holder.mjs";',
  ],
  // Read-only Debian package ownership: a fixed /usr/bin/dpkg-query, no shell; it names a command and installs nothing.
  "src/update/deb-ownership.ts": [
    'import { spawnSync } from "node:child_process";',
  ],
  // Read-only construction and comparison of protected home paths.
  "src/update/test-home-guard.mjs": ['import { basename, dirname, join, resolve } from "node:path";'],
  "src/update/ownership-transaction.ts": [
    "import { readFileSync } from \"node:fs\";",
    "import { acquireOwnershipMutationLease, ownershipMutationLeaseChildEnvironment, unprivilegedOwnershipMutationEnvironment, } from \"../service/ownership-mutation-lease.mjs\";"
  ],
  "src/update/pnpm-global-install.mjs": [
    "import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from \"node:fs\";",
    "import { basename, dirname, isAbsolute, join, parse, relative, resolve, win32 } from \"node:path\";",
    "import { pnpmInvocationForPath } from \"./pnpm-invocation.mjs\";",
    "import { pnpmPackageUsesGlobalStoreLinks, verifyPnpmInstallTree } from \"./transactional-install.mjs\";"
  ],
  "src/update/pnpm-invocation.mjs": [
    "import { existsSync } from \"node:fs\";",
    "import { win32 } from \"node:path\";"
  ],
  "src/update/pnpm-owner-worker.ts": [
    "import { resolveCurrentPnpmGlobalOwner } from \"./index\";"
  ],
  "src/update/pnpm-read-policy.mjs": [
    "import { ownedArtifactUnlink } from \"./mutation-guard.mjs\";",
    "import { mkdtempSync, lstatSync, writeFileSync, rmdirSync } from \"node:fs\";",
    "import { tmpdir } from \"node:os\";",
    "import { dirname, join } from \"node:path\";",
    "import { fileURLToPath } from \"node:url\";"
  ],
  "src/update/proxy-liveness-probe.mjs": [
    'import { BUN_PROBE_CWD, bunProbeFlags, selfProbeUsesBun } from "./bun-probe-policy.mjs";',
    "import { probeSpawnSync } from \"./mutation-guard.mjs\";"
  ],
  "src/update/refresh-scheduler.ts": [
    "import { checkForUpdate, type UpdateCheckResult } from \"./job\";",
    "import { currentVersion, defaultUpdateTag, detectInstall, detectInstallOwnership, miseUpdateCommand, type Channel, type Installer } from \"./index\";",
    "import { isSourceBuildVersion, readVersionCache, REFRESH_INTERVAL_MS, writeFreshVersionCache } from \"./notify\";",
    "import { latestVersionAsync } from \"./async-check\";",
    "import { managedReleaseDirectory } from \"./managed-release\";",
    "import { debPackageOwning } from \"./deb-ownership\";"
  ],
  "src/update/registry-integrity.mjs": [],
  "src/update/restart-ownership.ts": [
    "import { resolveServiceOwnership } from \"../service\";",
    "import { serviceStatePaths } from \"../service/state\";",
    "import { acquireOwnershipMutationLease, OWNERSHIP_MUTATION_LEASE_TOKEN_ENV, } from \"../service/ownership-mutation-lease.mjs\";",
    "import { planUpdateRuntimeHandling } from \"./runtime-ownership.mjs\";",
    "import { createSupervisionLatch, inspectDesktopSupervision } from \"../service/desktop-supervision.mjs\";"
  ],
  "src/update/runtime-ownership.mjs": [],
  "src/update/service-home-authority.ts": [
    "import { isDeepStrictEqual } from \"node:util\";",
    "import { createHash } from \"node:crypto\";",
    "import { resolveCodexSqliteHome, type CodexSqliteHomeDeps } from \"../codex/paths\";",
    "import { inspectNativeCodexOwnership, type OwnershipDeps } from \"../integrations/native/ownership-preflight\";",
    "import { compareServicePathToInstall, currentServiceHomes, inspectServiceStateEvidence, resolveServiceState, serviceStatePaths } from \"../service/state\";",
    "export { createUpdateServiceHomePolicy, updateServiceHomeRefusal } from \"./service-home-policy.mjs\";"
  ],
  "src/update/service-home-policy.mjs": [
    "import { createMutationAuthorizer } from \"./mutation-guard.mjs\";"
  ],
  // Pure version comparison and the parser of the probe's answer; the caller passes the spawn.
  "src/update/credential-drain.mjs": [
    'import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";',
    'import { tmpdir } from "node:os";',
    'import { join } from "node:path";',
    'import { fileURLToPath } from "node:url";',
    'import { guardedSpawnSync } from "./mutation-guard.mjs";',
    // Read-only: asks Windows for its system folder.
    'import { trustedWindowsSystemDirectory } from "../service/desktop-supervision.mjs";',
    // Read-only: the Codex home that the runtime uses too, also under WSL.
    'import { effectiveCodexHome } from "./npm-state-snapshot.mjs";',
  ],
  "src/update/plain-downgrade-guard.mjs": [
    'import { bunProbeFlags, probeOptions } from "./bun-probe-policy.mjs";',
    'import { compareReleaseVersions } from "../link/child-binary-cache-fill.mjs";'
  ],
  // Read-only: this Home's link store and Child observations, compared with the target version.
  "src/update/home-downgrade-probe-entry.ts": [
    'import { parseStrictSemver } from "../lib/strict-semver";',
    'import { readHomeDowngradeGuard } from "../link/child-replant";',
    'import { linkStorePath } from "../link/paths";',
    'import { readLinkStore } from "../link/store";',
    'import { HOME_DOWNGRADE_PROBE_ARG, mayLowerVersion } from "./plain-downgrade-guard.mjs";'
  ],
  "src/update/service-home-probe-entry.ts": [
    "import { inspectUpdateServiceHome } from \"./service-home-authority\";",
    "import { isUpdateHomeProbe } from \"./service-home-policy.mjs\";"
  ],
  "src/update/service-home-probe.mjs": [
    'import { bunProbeFlags, probeOptions } from "./bun-probe-policy.mjs";',
    "import { parseUpdateHomeProbe, UPDATE_PACKAGE_ONLY_PROTOCOL_VERSION } from \"./service-home-policy.mjs\";",
    "import { readFileSync, statSync } from \"node:fs\";",
    "import { dirname, isAbsolute, join } from \"node:path\";"
  ],
  "src/update/stop-contract.mjs": [],
  "src/update/stop-decision.mjs": [
    "import { STOP_HISTORY_DEFERRED_EXIT_CODE, STOP_HISTORY_INCOMPLETE_EXIT_CODE, STOP_TEARDOWN_HANDED_OVER_EXIT_CODE, } from \"./stop-contract.mjs\";"
  ],
  "src/update/supervised-recovery.mjs": [
    "import { guardedRun, guardedSpawnSync, UpdateMutationRefusedError } from \"./mutation-guard.mjs\";"
  ],
  "src/update/own-tool-path.mjs": [
    "import { lstatSync, readlinkSync } from \"node:fs\";",
    "import { delimiter, dirname, isAbsolute, join, resolve, sep } from \"node:path\";"
  ],
  "src/update/teardown-handover.ts": [
    "import { clearPendingTeardown, isPendingTeardownAbandoned, listPendingTeardowns, pendingTeardownPathFor, pendingTeardownsAreExactly, readPendingTeardown, } from \"../config/pending-teardown\";",
    "import { isLikelyOcxProcess } from \"../config/process-state\";",
    "import { isProcessAlive } from \"../lib/process-control\";"
  ],
  "src/update/transactional-install.mjs": [
    "import { launcherModules } from \"./launcher-modules.mjs\";",
    "import { guardedRenameSync, ownedArtifactRm } from \"./mutation-guard.mjs\";",
    "import { probeSpawnSync } from \"./mutation-guard.mjs\";",
    "import { randomBytes, randomUUID } from \"node:crypto\";",
    "import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync, writeFileSync } from \"node:fs\";",
    "import { basename, delimiter, dirname, isAbsolute, join, parse, relative, resolve, sep } from \"node:path\";",
    "import { isInMarkedPnpmCustomStore } from \"./pnpm-store-layout.mjs\";",
    // Reads the staged package's update contract and the home's state manifest; writes nothing.
    "import { stateCompatibilityRefusal } from \"./state-compatibility.mjs\";",
    // Read-only: whether the previous package can read the user state as it is.
    "import { previousPackageMayReturn } from \"./npm-state-snapshot.mjs\";"
  ],
  "src/update/state-config-validation.mjs": [
    'import { fail, KNOWN_ADAPTERS } from "./state-restore-contracts.mjs";',
  ],
  "src/update/state-file-operations.mjs": [
    'import { spawnSync } from "node:child_process";',
    'import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";',
    'import { basename, dirname, join, resolve, toNamespacedPath } from "node:path";',
    'import { icaclsNamesPath } from "../lib/icacls-output.mjs";',
    'import { trustedWindowsSystemDirectory } from "../service/desktop-supervision.mjs";',
  ],
  "src/update/state-restore-merge.mjs": [
    'import { PRE_CONTRACT_HOME } from "./pre-contract-stores.mjs";',
    'import { fail, HOME_ID, PROVIDER_FIELDS_SAFE_TO_ADD, ROUTING_TOP_LEVEL_FIELDS, KNOWN_ADAPTERS } from "./state-restore-contracts.mjs";',
    'import { validateConfigShape, validNoProxyValue, validProxyValue } from "./state-config-validation.mjs";',
    'import { assertProviderReferences, normalizeLegacyManifest, validateManifestRows } from "./state-restore-validation.mjs";',
  ],
  "src/update/state-restore-validation.mjs": [
    'import { ownerRecordIdentities, sameDirectoryIdentity, withoutVerbatimPrefix } from "./directory-identity.mjs";',
    'import { join } from "node:path";',
    'import { PRE_CONTRACT_HOME } from "./pre-contract-stores.mjs";',
    'import { RESTORABLE_STATE_STORES } from "./state-snapshot-registry.mjs";',
    'import { fail, STATE_KINDS, STATE_ROLLBACKS } from "./state-restore-contracts.mjs";',
    'import { sha256 } from "./state-file-operations.mjs";',
  ],
  "src/update/state-snapshot.mjs": [
    'import { applyWindowsPrivateAcl, sha256, syncDirectoryChain, writeStateFile } from "./state-file-operations.mjs";',
    "import { randomUUID } from \"node:crypto\";",
    "import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync } from \"node:fs\";",
    "import { basename, dirname, isAbsolute, join, resolve, sep } from \"node:path\";",
    "import { parseUpdateContract } from \"./state-compatibility.mjs\";",
    "import { PRE_CONTRACT_READS } from \"./pre-contract-stores.mjs\";",
    "import { RESTORABLE_STATE_STORES, SNAPSHOT_COMPLETE_FILENAME, SNAPSHOT_FENCE_FILENAME, SNAPSHOT_MANIFEST_FILENAME, SNAPSHOT_RECEIPT_FILENAME } from \"./state-snapshot-registry.mjs\";",
  ],
  "src/update/state-restore.mjs": [
    'import { sha256, syncDirectory, writeStateFile } from "./state-file-operations.mjs";',
    'import { fail, HOME_ID, MAX_FILE_BYTES, ROOT_NAMES, SAFE_ID } from "./state-restore-contracts.mjs";',
    'import { mergeProtectedConfig, mergeStateManifest } from "./state-restore-merge.mjs";',
    'import { currentFormat, currentStoreIsIncompatible, entryFor, normalizeLegacyManifest, validateChildGroup, validateCurrentHome, validateManifestRows } from "./state-restore-validation.mjs";',
    'import { validateConfigShape } from "./state-config-validation.mjs";',
    "import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, unlinkSync } from \"node:fs\";",
    "import { basename, dirname, isAbsolute, join, resolve, sep } from \"node:path\";",
    "import { homedir } from \"node:os\";",
    "import { PRE_CONTRACT_HOME } from \"./pre-contract-stores.mjs\";",
    "import { RESTORABLE_STATE_STORES, SNAPSHOT_FENCE_FILENAME, SNAPSHOT_RECEIPT_FILENAME } from \"./state-snapshot-registry.mjs\";",
    "import { readDirectoryIdentities } from \"./directory-identity.mjs\";",
    "import { readSnapshotManifest, snapshotPath } from \"./state-snapshot.mjs\";",
  ],
  "src/update/directory-identity.mjs": [
    "import { statSync } from \"node:fs\";",
    "import { tmpdir } from \"node:os\";",
    "import { win32 } from \"node:path\";",
    "import { trustedWindowsSystemDirectory } from \"../service/desktop-supervision.mjs\";",
    "import { probeSpawnSync } from \"./mutation-guard.mjs\";",
  ],
  "src/update/npm-state-snapshot.mjs": [
    'export { interruptedSnapshot } from "./state-restore.mjs";',
    'export { settleActivationSnapshot, settleRecordedSnapshot, UNMOVED } from "./state-snapshot.mjs";',
    "import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from \"node:fs\";",
    "import { homedir } from \"node:os\";",
    "import { basename, dirname, join, resolve } from \"node:path\";",
    "import { codexFastPathReason, isClaudeShimMaintenance } from \"../lib/forwarded-argv.mjs\";",
    "import { checkSnapshotSources, createStateSnapshot, markStateSnapshotSwapped } from \"./state-snapshot.mjs\";",
    "import { inspectStateRestore, previousVersionReadsState } from \"./state-restore.mjs\";",
    "import { SNAPSHOT_FENCE_FILENAME, SNAPSHOT_MANIFEST_FILENAME } from \"./state-snapshot-registry.mjs\";",
    // Text only: the offline steps after a failed state restore.
    "import { stateRestoreRecoverySteps } from \"./update-failure-guidance.mjs\";",
  ],
  "src/update/state-compatibility.mjs": [
    "import { readFileSync } from \"node:fs\";",
    "import { join } from \"node:path\";",
    // Frozen data without imports: the stores and formats of builds from before the update contract.
    "import { PRE_CONTRACT_HOME, PRE_CONTRACT_READS } from \"./pre-contract-stores.mjs\";"
  ],
  "src/update/pre-contract-stores.mjs": [],
  "src/update/orchestrated-stderr.mjs": [],
  "src/update/tray-update-plan.mjs": [],
  "src/update/update-failure-guidance.mjs": [
    // Pure text function without imports: returns one value as a quoted PowerShell string.
    "import { quotePowerShell } from \"../lib/powershell-quote.mjs\";",
    "import { pnpmGlobalCommandArgs } from \"./pnpm-global-install.mjs\";"
  ],
  "src/update/worker-launch.ts": [
    "import { probeSpawn, probeSpawnSync } from \"./mutation-guard.mjs\";",
    "import { accessSync, constants, realpathSync, statSync } from \"node:fs\";",
    "import { dirname, isAbsolute } from \"node:path\";"
  ]
};
export const updateStaticImports = mergeStaticImports(baseStaticImports, orchestratedEntryReview.staticImports, orchestratedChildReview.staticImports, signedSupplyReview.staticImports, rollbackReview.staticImports, selectorReview.staticImports, npmPrepareReview.staticImports);
const baseDeferredImports: readonly string[] = [
  // Read-only identity verification before the child enters mutation.
  'src/update/index.ts:runUpdate:session = createOrchestratedChildSession({ home: getConfigDir(), resultPath: child.resultPath, resultCapability: child.resultCapability, expect, notAfter: child.notAfter, verifyIdentity: async () => (await import("./orchestrated-entry")).verifyOrchestratedChildIdentity(expect, child.version) })',
  "src/update/index.ts:resolvedRuntimeOwnership:{ resolveServiceOwnership } = await import(\"../service\")",
  "src/update/index.ts:runUpdateWithSession:{ serviceStatePaths } = await import(\"../service\")",
  "src/update/index.ts:runUpdateWithSession:{ inspectUpdateServiceHome } = await import(\"./service-home-authority\")",
  "src/update/index.ts:runUpdateWithSession:{ isServiceInstalled } = await import(\"../service\")",
  "src/update/index.ts:runUpdateWithSession:{ getWindowsTrayStatus, guardedStartWindowsTray, guardedStopWindowsTray } = await import(\"./guarded-tray-ops\")",
  "src/update/index.ts:runUpdateWithSession:{ serviceReinstallArgs, isServiceViable } = await import(\"../service\")",
  // Certified failed-stop service restore (#9273): reinstalls the previous service once, then verifies it.
  "src/update/index.ts:runUpdateWithSession:{ serviceReinstallArgs, isServiceViable, installedServiceListenPort } = await import(\"../service\")",
  "src/update/index.ts:runUpdateWithSession:{ guardedStartWindowsTray } = await import(\"./guarded-tray-ops\")",
  "src/update/index.ts:runUpdateWithSession:{ guardedStartWindowsTray } = await import(\"./guarded-tray-ops\")",
  "src/update/index.ts:runUpdateWithSession:{ isCodexShimInstalled } = await import(\"../codex/shim\")",
  "src/update/index.ts:runUpdateWithSession:{ serviceReinstallArgs } = await import(\"../service\")",
  "src/update/index.ts:runUpdateWithSession:{ guardedReclaimListenPort: reclaimListenPort } = await import(\"./guarded-port-reclaim\")",
  "src/update/index.ts:runUpdateWithSession:{ isServiceViable } = await import(\"../service\")",
  // Read-only: compare the linked Children's recorded versions with an older target of a plain update.
  'src/update/index.ts:runUpdateWithSession:guard = (await import("./home-downgrade-probe-entry")).readPlainDowngradeGuard(current, latest)',
  // Read-only: names the Debian package update command for a standalone install that dpkg owns.
  "src/update/index.ts:runUpdateWithSession:deb = await import(\"./deb-ownership\")",
  "src/update/index.ts:runUpdateWithSession:{ guardedStartWindowsTray } = await import(\"./guarded-tray-ops\")",
  "src/update/job-update-tray.ts:defaultWorkerTrayHandoff:{ getWindowsTrayStatus, guardedStartWindowsTray, guardedStopWindowsTray } = await import(\"./guarded-tray-ops\")",
  "src/update/job.ts:restartAfterUpdate:{ serviceReinstallArgs } = await import(\"../service\")"
];
export const updateDeferredImports: readonly string[] = [...baseDeferredImports, ...rollbackReview.deferredImports, ...orchestratedEntryReview.deferredImports, ...orchestratedChildReview.deferredImports, ...signedSupplyReview.deferredImports];
// Existing trusted wrapper internals: each complete expression is reviewed.
// Import permission does not grant a wrapper arbitrary loader/global access.
export const updateBoundaryRootSites = new Map([
  ['src/update/mutation-guard.mjs:materializeMutationData:Reflect.ownKeys(value)', 'enumerate own string/symbol keys before authorization'],
  ['src/update/mutation-guard.mjs:guardedKill:process.kill.bind(process)', 'native signal adapter consumed by guardedRun after materialization and authorization'],
  ['src/update/mutation-guard.mjs:guardedExit:process.exit.bind(process)', 'native terminal adapter consumed by guardedRun after materialization and authorization'],
  ['src/update/mutation-guard.mjs:probeProcessAlive:process.kill(materializeMutationData(pid), 0)', 'signal-zero liveness observation only'],
  ['src/update/mutation-guard.mjs:relayOwnSignal:process.kill(process.pid, materializeMutationData(signal))', 'ordinary launcher signal relay to this process only'],
]);
