import { CodexRecoveryNeeded, injectApprovedCodexProvider } from "./provider-routing";
import { automaticCodexWriteSkip, announceCodexConfig, beginCodexChange, codexChangeUnsettled, codexRecoverySkip, endCodexChange, keepCodexChange, stuckCodexEvidence, UNSETTLED_CODEX_CHANGE } from "./change-record";
import { closeInterruptedCodexRestore, dropCodexRestore, interruptedCodexRestoreId } from "./restore-record";
import { beginCodexWriteSection, cleanExternalProviderJournal, closeSettledCodexChange, publishCodexArtifact, publishCodexConfigIfUnchanged } from "./inject/config-write-section";
import { closeSync, existsSync, openSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import {
  atomicWriteFile,
  loadConfig,
  observeConfigGeneration,
  readConfigAdmissionSnapshot,
  withConfigMutationLockSync,
} from "../config";
import { assertCodexHomeOwner, codexHomeOwnerBlocksCompensation, CodexHomeOwnerRefusal, type CodexHomeOwnerRefusalReason } from "./codex-home-owner";
import { CodexWriteLockSkipped, withCodexWriteLock } from "./codex-write-lock";
import { ConfigWriteContentChanged, ConfigWriteDestinationChanged, ConfigWriteLockRefusal, configWriteLockFailureMessage, acquireConfigWriteLock, CONFIG_WRITE_LOCK_WAIT_MS, CONFIG_WRITE_LOCKED_MESSAGE, releaseConfigWriteLock, type LockHandle } from "./config-write-lock";
import {
  clientWriteSkip, localClientSkipMessage,
  localClientSkipReason,
  shouldSyncCodexOnStart,
  type LocalClientSkipReason,
} from "./desired-state";
import { siblingOfLivePort, siblingSkipMessage } from "./sibling-start";
import { resolveCodexHistoryTransition } from "./history-transition";
import {
  buildInjectWitness,
  captureCodexPreImages,
  codexInjectLockOutcome,
  codexWriteCoordinationEligibility,
  type CodexProfilePublish,
  CodexPartialWriteError,
  CodexWriteConflictError,
  DEFAULT_INJECT_LOCK_TIMEOUT_MS,
  recomputeInjectWitness,
  recordCodexNativeTransactionProvenance,
  restoreCodexPreImages,
} from "./inject-coordination";
import { readIntegrationRecord } from "./integration-record";
import { classifyNativeRoutedResidue } from "./native-residue";
import {
  resolveCodexCoordinatorDatabasePath,
  resolveEffectiveUserIdentity,
} from "./user-identity";
import {
  JOURNAL_PATH, hasUnverifiedJournalBaseline, journalBaselineIsNative,
  injectedJournalText, markJournalInjectedState,
  removeJournal,
  restoreJournalState,
  writeJournal,
  finishInterruptedCodexWork, takeOutRoutingWithoutRow,
} from "./journal";
import { HISTORY_RELABEL_STANDS_DOWN } from "./history-provider";
import { formatApplyHistoryFailure } from "./inject/history-failure";
import { HISTORY_VERSION_UNVERIFIED } from "./inject/paginated-openai-compat";
import {
  deriveCodexHistoryOperation,
  resolveCodexHistoryJobTarget,
  runCodexHistoryJob,
  type CodexHistoryJobOutcome,
} from "./history-job";
import {
  hasInjectedCodexRouting,
  hasInjectedOpenaiBaseUrl,
} from "./injected-marker";
import {
  CODEX_CONFIG_PATH,
  CODEX_PROFILE_PATH,
  getCodexHome,
  tomlString,
} from "./paths";
import type { OcxConfig } from "../types";
import {
  configuredManagedSubagentDefaults,
  remoteThreadListCompatibilityWarning,
  standaloneCodexRoutingTarget,
  validateCodexRoutingTarget,
  type CodexRoutingTarget,
} from "./inject/routing-target";
import {
  externalCodexModelProvider,
} from "./inject/config-toml";
import { prepareInjectedV1SurfaceReconcile } from "./inject/multi-agent-v2";
import {
  deriveCodexInjectionPlan,
  injectedOwnershipOf,
  prepareCodexInjectionPlan,
  type CodexInjectionPlan,
  type CodexInjectionPlanOk,
  readCodexProfileSource,
} from "./inject/plan";

export { effectiveLoopbackListenerPort, isLoopbackHostname, shouldInjectApiAuthHeader } from "./loopback-target";

// Ownership predicates live in `./injected-marker` so `journal.ts` can reach them
// without importing this module back. Re-exported for existing external callers.
export { hasInjectedCodexRouting, hasInjectedOpenaiBaseUrl };

/**
 * Design B (2026-07-06): loopback installs no longer re-tag the provider. Instead of
 * `model_provider = "opencodex"` + a `[model_providers.opencodex]` table, we set the official
 * built-in override `openai_base_url` (codex-rs config_toml.rs) so codex's own `openai`
 * provider points at the proxy. Threads keep `model_provider = "openai"`, so history never
 * needs remapping or restore. Non-loopback binds keep the legacy table injection because the
 * built-in provider cannot carry the `x-opencodex-api-key` env header.
 */

export interface InjectCodexOptions {
  /**
   * Absolute or CODEX_HOME-relative catalog path to advertise to Codex. Pass `null` only when the
   * opencodex catalog could not be materialized; Codex will then keep its native catalog instead of
   * failing on a missing model_catalog_json file.
   */
  catalogPath?: string | null;
  /**
   * How long to wait for the Codex write lock before reporting contention.
   *
   * Bounded by default so a stuck holder cannot wedge `ocx start`; an explicit
   * caller that is willing to wait can raise it.
   */
  lockTimeoutMs?: number;
  /**
   * Validate the same config transformations and write-coordination eligibility without
   * changing the journal, config, profile, catalog, cache, or history. Sync uses this before
   * provider discovery so a deterministic config refusal cannot degrade an existing catalog.
   */
  validateOnly?: boolean;
  /** Explicit remote routing target. Absence preserves byte-compatible standalone output. */
  routingTarget?: CodexRoutingTarget;
  journalOwner?: { kind: "process" } | { kind: "client"; apiKeyId: string };
  /** A person asked to connect Codex. Without it an interrupted restore keeps every Codex file as it is. */
  explicitConnect?: boolean;
  /** Synchronous read-only client ownership guard, evaluated at the artifact commit boundary. */
  beforeClientWrite?: () => void;
}

function runClientWriteGuard(guard: InjectCodexOptions["beforeClientWrite"]): void {
  const result: unknown = guard?.();
  if (result !== null && (typeof result === "object" || typeof result === "function")
    && typeof (result as { then?: unknown }).then === "function") {
    // Reject async guards without leaving their eventual rejection unhandled.
    void Promise.resolve(result).catch(() => {});
    throw new Error("Connected client write guard must be synchronous");
  }
}


export interface CodexInjectResult {
  ownershipRefusal?: CodexHomeOwnerRefusalReason;
  success: boolean;
  message: string;
  /** False when injection intentionally preserves configuration owned by another provider. */
  configApplied?: false;
  /** True when config.toml was changed, also by finishing something interrupted before the injection itself was refused. */
  configChanged?: boolean;
  /**
   * Structured read-only history preflight refusal; never parsed from display text.
   *
   * On the apply direction this reports that the conversation-history relabel unit stood
   * down while the config was still written, so a caller must not read it as a failure.
   * The restore and remove directions still refuse outright and say so in `message`.
   */
  historyPreflightFailureReason?: string;
  status?: "skipped";
  /** Busy write lock, emitted by `codexInjectLockOutcome` and undeclared here until #4809. */
  retryable?: boolean;
  /** `hub-gated` is the hub-role gate (#4236), distinct from the user's own OFF switch. */
  skippedReason?: LocalClientSkipReason | "desired_enabled";
  nativeSubagentDefaultsWarning?: string;
  /** Internal: see CodexCoordinatorLegacyAmbiguousError. */
  routedWithoutRow?: boolean;
}

class CodexHistoryPreflightRefusal extends Error {}

/**
 * A refusal at admission or inside the write boundary. On write failure the caller has
 * restored the captured preimages — a landed v1-surface reconcile included —
 * so the carried result is returned verbatim by the outer wrapper.
 */
class CodexInjectRefusal extends Error {
  constructor(readonly result: CodexInjectResult) {
    super(result.message);
    this.name = "CodexInjectRefusal";
  }
}

function requirePlan(plan: CodexInjectionPlan): CodexInjectionPlanOk {
  if (plan.kind === "ok") return plan;
  const { historyPreflightFailureReason, message } = plan;
  throw new CodexInjectRefusal({
    success: false, message,
    ...(historyPreflightFailureReason ? { historyPreflightFailureReason } : {}),
  });
}

let historyArtifactStageForTests: ((stage: string) => void) | undefined;
export function setHistoryArtifactStageForTests(hook: typeof historyArtifactStageForTests): void {
  historyArtifactStageForTests = hook;
}
let beforeHistoryArtifactCommitForTests: ((kind: string) => void) | undefined;
export function setBeforeHistoryArtifactCommitForTests(hook: typeof beforeHistoryArtifactCommitForTests): void {
  beforeHistoryArtifactCommitForTests = hook;
}
let publishCurrentTxIdForTests: (() => string) | undefined;
/** Test seam: supply a stale coordinator predecessor after the v1 toggle has run. */
export function setInjectPublishCurrentTxIdForTests(hook: typeof publishCurrentTxIdForTests): void {
  publishCurrentTxIdForTests = hook;
}

export async function injectCodexConfig(
  port: number,
  config?: OcxConfig,
  options: InjectCodexOptions = {},
): Promise<CodexInjectResult> {
  let finishing = 0;
  const result = await injectOrRefuse(port, config, options, written => { finishing += written ? 1 : -1; });
  return finishing > 0 ? { ...result, configChanged: true } : result;
}

/** "changed" hears of config.toml being written, and taken back, while something interrupted is finished first. */
async function injectOrRefuse(port: number, config: OcxConfig | undefined, options: InjectCodexOptions, changed: (written: boolean) => void): Promise<CodexInjectResult> {
  // First, before the external-provider branch below removes the SHARED journal: a sibling owns
  // none of this home's routing, not even the courtesy cleanup.
  const skip = clientWriteSkip();
  if (skip) return skip;
  try { assertCodexHomeOwner(getCodexHome());
    const { routedWithoutRow, ...result } = await injectCodexConfigImpl(port, config, options, changed);
    // Another command settled an interrupted first connection. Its routing goes out as at a start, and then a row can be made.
    const outcome = routedWithoutRow && takeOutRoutingWithoutRow(() => { runClientWriteGuard(options.beforeClientWrite); const held = options.explicitConnect ? null : automaticCodexWriteSkip(); if (held) throw new CodexInjectRefusal(held); }, changed)
      ? await injectCodexConfigImpl(port, config, options, changed) : result;
    if (outcome.success && outcome.status !== "skipped" && !options.validateOnly) closeSettledCodexChange();
    return outcome;
  } catch (error) {
    if (error instanceof ConfigWriteDestinationChanged) return { success: false, retryable: false, message: error.message };
    if (error instanceof ConfigWriteLockRefusal || error instanceof ConfigWriteContentChanged) return { success: false, retryable: error instanceof ConfigWriteContentChanged || error.retryable, message: error.message };
    if (error instanceof CodexHomeOwnerRefusal) return { success: false, ownershipRefusal: error.reason, message: error.message };
    if (error instanceof CodexHistoryPreflightRefusal) return { success: false, historyPreflightFailureReason: error.message, message: `Codex config injection refused: ${error.message}. Existing configuration and history were preserved.` };
    if (error instanceof CodexInjectRefusal) return error.result;
    if (error instanceof CodexRecoveryNeeded) return options.explicitConnect ? { success: false, retryable: true, message: error.message } : codexRecoverySkip(error.message);
    throw error;
  }
}

async function injectCodexConfigImpl(
  port: number,
  config: OcxConfig | undefined,
  options: InjectCodexOptions,
  changed: (written: boolean) => void,
): Promise<CodexInjectResult> {
  // Point Codex at the unauthenticated loopback listener when it is enabled (#1102).
  //
  // Resolved here rather than at the call sites because every caller already passes the proxy
  // port and the config together: startup sync, `ocx sync`, and the ensure path would each
  // need the same two-line change, and a caller that missed it would silently emit a base_url
  // requiring a credential the directly-spawned app-server does not have.
  //
  // The listener port is fixed in config, never OS-assigned, so this value survives restarts
  // and matches what an already-running app-server read at startup.
  let routingTarget: CodexRoutingTarget;
  try {
    routingTarget = options.routingTarget
      ? validateCodexRoutingTarget(options.routingTarget)
      : standaloneCodexRoutingTarget(port, config);
  } catch (error) {
    return { success: false, message: error instanceof Error ? error.message : "Invalid Codex routing target" };
  }
  const interrupted = () => options.explicitConnect ? null : automaticCodexWriteSkip();
  if (interrupted()) return interrupted()!;
  const guard = options.beforeClientWrite;
  const unfinished = (options.validateOnly ? null : await finishInterruptedCodexWork(guard && (() => runClientWriteGuard(guard)), !options.explicitConnect, changed)) ?? stuckCodexEvidence(), busy = unfinished === CONFIG_WRITE_LOCKED_MESSAGE;
  if (unfinished !== null) return options.explicitConnect || busy ? { success: false, retryable: busy, message: unfinished } : codexRecoverySkip(unfinished);
  const missingConfig = !existsSync(CODEX_CONFIG_PATH)
    ? missingCodexConfigAdmission()
    : null;
  if (missingConfig && !missingConfig.ok) return { success: false, message: missingConfig.message };

  // An absent config.toml in an existing home is planned as an empty file. The file itself
  // is created only inside the write boundary, after the pre-images are captured, so any
  // later refusal or failure rolls it back to absent (issue 5422).
  const rawContent = missingConfig ? "" : readFileSync(CODEX_CONFIG_PATH, "utf-8");
  const activeProvider = externalCodexModelProvider(rawContent);
  if (activeProvider) {
    const settled = interruptedCodexRestoreId(), approved = injectApprovedCodexProvider(activeProvider, routingTarget, options.beforeClientWrite ? () => runClientWriteGuard(options.beforeClientWrite) : undefined, options.validateOnly);
    if (approved) {
      if (!options.validateOnly) closeInterruptedCodexRestore(settled);
      return { success: true, configChanged: approved.configChanged, ...(options.validateOnly ? { configApplied: false as const } : {}), message: `Approved Codex provider ${tomlString(activeProvider)} routes through OpenCodex; provider identity and transport settings preserved.` };
    }
    // A launcher may have journaled before the provider manager took ownership. Never let shutdown
    // replay that stale snapshot over externally managed config.
    if (!options.validateOnly) {
      const needed = cleanExternalProviderJournal(options.beforeClientWrite ? () => runClientWriteGuard(options.beforeClientWrite) : undefined);
      if (needed) return options.explicitConnect ? { success: false, retryable: true, message: needed } : codexRecoverySkip(needed); }
    const nativeSubagentDefaultsWarning = configuredManagedSubagentDefaults(
      config,
    )
      ? `Native Codex sub-agent defaults were not injected: external model_provider ${tomlString(activeProvider)} owns config.toml.`
      : undefined;
    return {
      success: true,
      configApplied: false,
      ...(nativeSubagentDefaultsWarning
        ? { nativeSubagentDefaultsWarning }
        : {}),
      message:
        `⚠️ Codex routing NOT injected: config.toml selects the external model_provider ${tomlString(activeProvider)}.\n` +
        `  OpenCodex preserves external provider configuration so existing ${tomlString(activeProvider)} session history stays visible.\n  To authorize URL-only management, run ocx codex-provider allow ${tomlString(activeProvider)} and confirm.\n` +
        `  Configure that provider for Responses passthrough at ${routingTarget.baseUrl}` +
        `${routingTarget.requiresAdmissionToken ? ` with x-opencodex-api-key from ${routingTarget.tokenEnv}` : ""}.\n` +
        `  For direct injection, switch to the built-in openai provider, remove any user-owned root openai_base_url, and rerun 'ocx start'.`,
    };
  }

  /*
   * The plan against the admitted input. When the reconcile transitions the
   * file under the lock, the committed bytes are re-derived from the
   * post-transition input by reconcileAndDerivePlan. Admission compares the
   * original candidate for stale input; publication fingerprints the rederived
   * candidate so the transition describes the bytes actually committed.
   */
  const prepared = await prepareCodexInjectionPlan(rawContent, {
    config,
    routingTarget,
    catalogPathOption: options.catalogPath,
    journalReadOnly: !!options.beforeClientWrite,
  });
  const admittedPlan = requirePlan(prepared.plan);

  /*
   * The v1-surface reconcile mutates config.toml through the native
   * `codex features` transition, so it runs INSIDE the coordinated write
   * boundary below — under the same lock and preimage as the artifact commit.
   * Run here, a later ambiguous-baseline, journal, or lock refusal left
   * config.toml changed while the rest of the injection failed, and a
   * competing writer could land between the transition and the commit.
   * Its dependencies are resolved now because the commit callback is
   * synchronous and cannot await them there.
   */
  const v1Reconcile = await prepareInjectedV1SurfaceReconcile(config, options, prepared.runtime?.command);

  /*
   * The admission witness hashes the planned bytes before the native toggle.
   * Its evidence is re-read under the lock to reject stale input. Publication
   * uses a separate witness after the toggle, if the plan was rederived;
   * ownership rides along as recorded context because it is not re-observed
   * there — see `write-coordination.ts`.
   */
  const persisted = readConfigAdmissionSnapshot();
  const persistedIdentity =
    persisted.kind === "read" ? persisted.contentSha256 : "unreadable";
  const observedGeneration = observeConfigGeneration();
  const generation =
    observedGeneration.kind === "ready"
      ? { present: true, value: observedGeneration.generation.value }
      : { present: false, value: 0 };
  const witness = buildInjectWitness(
    admittedPlan.candidate,
    rawContent,
    persistedIdentity,
    generation,
    "unknown",
  );

  /*
   * THE COORDINATED SECTION.
   *
   * This is the write lock's first production caller. Everything above is
   * classification and pure transformation; everything from here to the end of
   * the callback replaces files, and two processes doing it at once is the
   * interruption hazard this substrate exists to close.
   *
   * The witness hashes the bytes about to be written rather than the inputs that
   * produced them, so two operations intending different output cannot share an
   * id no matter which input differed.
   */
  /*
   * Eligibility BEFORE acquisition, never "try and fall back".
   *
   * A home routed before this substrate existed cannot have its first
   * coordinator row created — the guard that refuses is correct — and that
   * describes every pre-substrate install. Attempting the lock there would enter
   * a refusal path on the entire installed base, so the decision happens first
   * and those homes keep the write sequence they have always used.
   */
  const eligibility = codexWriteCoordinationEligibility({
    coordinatorPath: () =>
      resolveCodexCoordinatorDatabasePath(
        resolveEffectiveUserIdentity(),
        getCodexHome(),
      ),
    residue: () => classifyNativeRoutedResidue(),
    integrationRecord: () => readIntegrationRecord(),
  });
  if (eligibility.kind === "refused") {
    return {
      success: false,
      message: `Codex configuration was not written: ${eligibility.reason}.`,
    };
  }

  const readCurrentProfile = readCodexProfileSource;
  const unverifiedJournalMessage = "Codex configuration was not written: the journal has no verified baseline for the current config/profile. Current files and the journal were preserved. Run ocx doctor to compare each file with its journal baseline.";
  // When the reconcile will rewrite config.toml under the lock, the baseline it
  // must be journaled against does not exist yet — this check runs inside the
  // boundary on the post-transition plan instead. Otherwise the admitted bytes
  // are final and the early refusal saves acquiring the lock just to say no.
  if (v1Reconcile?.enabledAtPrepare !== true
    && !journalBaselineIsNative(rawContent)
    && hasUnverifiedJournalBaseline(admittedPlan.baselineContent, readCurrentProfile())) {
    return {
      success: false,
      message: unverifiedJournalMessage,
    };
  }

  if (options.validateOnly) {
    return {
      success: true,
      ...(admittedPlan.historyRelabelRefusal ? { historyPreflightFailureReason: admittedPlan.historyRelabelRefusal } : {}),
      message: "Codex config injection preflight passed; no files were changed.",
    };
  }

  const deferHistoryVersion = (): never => {
    throw new CodexInjectRefusal({
      success: false, retryable: true, historyPreflightFailureReason: HISTORY_VERSION_UNVERIFIED,
      message: "Codex history or CLI evidence changed or expired. Retry to check conversation compatibility.",
    });
  };
  const verifyHistoryVersion = (): void => {
    if (prepared.runtime && !prepared.runtime.isCurrent()) deferHistoryVersion();
  };

  // Recheck migrations under the artifact transaction without probing a CLI under lock.
  const observeHistoryRefusalOrThrow = (plan: CodexInjectionPlanOk): string | null => {
    if (plan.historyRelabelRefusal) return plan.historyRelabelRefusal;
    const observed = plan.historyPreflight();
    if (observed === HISTORY_VERSION_UNVERIFIED) deferHistoryVersion();
    if (observed && observed !== HISTORY_RELABEL_STANDS_DOWN) throw new CodexHistoryPreflightRefusal(observed);
    return observed;
  };

  /*
   * The half of the injection that only exists inside the write boundary: the
   * v1-surface reconcile first, then the plan re-derived from whatever bytes
   * the transition left so the committed file cannot re-enable the flag the
   * reconcile just turned off. Every refusal here is thrown as
   * CodexInjectRefusal so the caller's catch restores the preimage — the flag
   * flip included — before the result is reported.
   */
  const reconcileAndDerivePlan = (): { plan: CodexInjectionPlanOk; nativeInput: string } => {
    assertCodexHomeOwner(getCodexHome());
    /*
     * Re-admission under the file lock: `rawContent` and `admittedPlan` were
     * read before this section acquired it, so the file may have moved while
     * the lock was being waited out — committing the stale plan would rename
     * over bytes a competing writer landed. Refuse retryably; the next pass
     * re-reads fresh bytes (the same witness check the coordinated path does).
     */
    if ((existsSync(CODEX_CONFIG_PATH) ? readFileSync(CODEX_CONFIG_PATH, "utf-8") : null)
      !== (missingConfig ? null : rawContent)) {
      throw new CodexInjectRefusal({
        success: false,
        retryable: true,
        message: "Codex config injection refused: config.toml changed while the write lock was being acquired. Retry to inject on the latest bytes.",
      });
    }
    // The profile carries unmanaged root keys from the bytes the plan read; a profile edit since then would be overwritten.
    if (readCurrentProfile() !== admittedPlan.profileSource) throw new CodexInjectRefusal({ success: false, retryable: true, message: "Codex config injection refused: opencodex.config.toml changed while the write lock was being acquired. Retry to inject on the latest bytes." });
    verifyHistoryVersion();
    if (missingConfig) publishCodexArtifact(CODEX_CONFIG_PATH, heldConfigWriteLock, (_path, hooks) => { hooks.validateBeforeRename?.(CODEX_CONFIG_PATH); createEmptyCodexConfigInBoundary(); hooks.afterRename?.(CODEX_CONFIG_PATH); });
    let nativeInput = rawContent;
    let plan = admittedPlan;
    if (v1Reconcile) {
      const reconciled = v1Reconcile.run(heldConfigWriteLock);
      if (!reconciled.ok) {
        throw new CodexInjectRefusal({ success: false, message: reconciled.message, retryable: reconciled.retryable });
      }
      nativeInput = reconciled.content;
      if (reconciled.content !== rawContent) {
        plan = requirePlan(deriveCodexInjectionPlan(reconciled.content, prepared.context));
      }
      // Seam for the mutual-exclusion regression: the feature transition has
      // landed and the artifact commit has not — the window a competing writer
      // must be unable to enter.
      historyArtifactStageForTests?.("after-v1-reconcile");
    }
    if (!journalBaselineIsNative(nativeInput)
      && hasUnverifiedJournalBaseline(plan.baselineContent, readCurrentProfile())) {
      throw new CodexInjectRefusal({ success: false, message: unverifiedJournalMessage });
    }
    return { plan, nativeInput };
  };

  const applyNativeArtifacts = (plan: CodexInjectionPlanOk, nativeInput: string): void => {
    beforeHistoryArtifactCommitForTests?.(eligibility.kind);
    plan.historyRelabelRefusal = observeHistoryRefusalOrThrow(plan);
    historyArtifactStageForTests?.("after-preflight");
    assertCodexHomeOwner(getCodexHome());
    beginCodexChange(heldConfigWriteLock!, nativeInput);
    publishCodexArtifact(JOURNAL_PATH, heldConfigWriteLock, (_path, hooks) => writeJournal({
      currentStateIsNative: journalBaselineIsNative(nativeInput),
      configContent: plan.baselineContent,
      owner: options.journalOwner,
    }, hooks));
    // A native snapshot may have been refreshed above. An older hashless routed snapshot
    // must not gain the new injection's hash and later overwrite preserved user edits.
    if (hasUnverifiedJournalBaseline(plan.baselineContent, readCurrentProfile())) throw new Error(unverifiedJournalMessage);
    verifyHistoryVersion();
    const ownership = injectedOwnershipOf(plan);
    announceCodexConfig(heldConfigWriteLock!, plan.content, plan.profileContent, injectedJournalText(plan.content, plan.profileContent, ownership));
    publishCodexConfigIfUnchanged(heldConfigWriteLock!, "inject", nativeInput, plan.content);
    historyArtifactStageForTests?.("after-config");
    assertCodexHomeOwner(getCodexHome());
    profilePublish.published = plan.profileContent;
    publishCodexArtifact(CODEX_PROFILE_PATH, heldConfigWriteLock, (path, hooks) => atomicWriteFile(path, plan.profileContent, undefined, hooks));
    publishCodexArtifact(JOURNAL_PATH, heldConfigWriteLock, (_path, hooks) => markJournalInjectedState(plan.content, plan.profileContent, ownership, hooks));
    historyArtifactStageForTests?.("after-artifacts");
    verifyHistoryVersion();
    // Detect migration throughout the artifact transaction, not just at entry.
    plan.historyRelabelRefusal = observeHistoryRefusalOrThrow(plan);
  };

  /*
   * Set only on the coordinated path: the generation/txId the transition just
   * committed. The terminal history update CASes against this, so a job that
   * was overtaken cannot overwrite the winner. Stays undefined for a
   * legacy-uncoordinated home, which publishes no transition to resolve.
   */
  let transitionReceipt: { nativeGeneration: number; currentTxId: string } | undefined;
  const profilePublish: CodexProfilePublish = {}; // rollback reverts only profile bytes this operation published

  /*
   * The file-level write lock every config.toml writer shares (see
   * config-write-lock.ts). The injector takes it FIRST — before the SQLite N
   * lock below — so the feature transition and the artifact commit can never
   * be interleaved with a scalar edit, a remove/restore transform, or a
   * prompt-layers commit. The reconcile consumes the same handle rather than
   * re-acquiring the file it is already holding.
   */
  let heldConfigWriteLock: LockHandle | undefined;

  /*
   * The plan the committed write actually used: the admitted plan, or the
   * re-derivation from the post-reconcile bytes when the feature transition
   * rewrote config.toml under the lock. Every reader below the boundary takes
   * this plan so the report describes the bytes that were committed.
   */
  let effectivePlan: CodexInjectionPlanOk = admittedPlan;

  if (v1Reconcile && !await v1Reconcile.admit()) {
    return { success: false, retryable: true, message: "Codex config injection refused: the CLI selection is busy. Retry after the CLI update finishes." };
  }
  try {
  const configLock = await acquireConfigWriteLock(CODEX_CONFIG_PATH, {
    timeoutMs: Math.min(options.lockTimeoutMs ?? CONFIG_WRITE_LOCK_WAIT_MS, CONFIG_WRITE_LOCK_WAIT_MS),
  });
  if (!configLock.ok) {
    return {
      success: false,
      retryable: configLock.error === "locked",
      message: configWriteLockFailureMessage(configLock),
    };
  }
  heldConfigWriteLock = configLock.handle; let committed = false;
  try {
  beginCodexWriteSection(configLock.handle);
  if (interrupted()) return interrupted()!; // died since the check above
  if (codexChangeUnsettled()) return { success: false, retryable: true, message: UNSETTLED_CODEX_CHANGE };
  if (eligibility.kind === "legacy-uncoordinated") {
    const applyLegacy = (): CodexInjectResult | undefined => {
      const legacyGateSnapshot = loadConfig();
      if (!shouldSyncCodexOnStart(legacyGateSnapshot)) {
        return {
          success: true,
          status: "skipped",
          skippedReason: localClientSkipReason(legacyGateSnapshot),
          message: localClientSkipMessage(
            legacyGateSnapshot,
            "Codex integration is OFF; no Codex config, catalog, cache, or history was changed.",
            "No Codex config, catalog, cache, or history was changed.",
          ),
        };
      }
      runClientWriteGuard(options.beforeClientWrite);
      assertCodexHomeOwner(getCodexHome());
      /*
       * One preimage covers the reconcile and the artifact commit together: a
       * refusal after the feature transition hands back the exact bytes the
       * home started with, flag included.
       */
      const preImages = captureCodexPreImages();
      try {
        const resolved = reconcileAndDerivePlan();
        applyNativeArtifacts(resolved.plan, resolved.nativeInput);
        effectivePlan = resolved.plan;
      } catch (error) {
        if (error instanceof ConfigWriteDestinationChanged || codexHomeOwnerBlocksCompensation(getCodexHome(), error)) { keepCodexChange(heldConfigWriteLock); throw error; }
        const restored = restoreCodexPreImages(preImages, heldConfigWriteLock, profilePublish);
        if (!restored.complete) throw new CodexPartialWriteError(restored.unrestored);
        throw error;
      }
      return undefined;
    };
    // Only connected guarded writes add C here. A concurrent disconnect claim
    // either follows this commit or is observed by the guard before any write.
    const skipped = options.beforeClientWrite
      ? withConfigMutationLockSync(applyLegacy)
      : applyLegacy();
    if (skipped) return skipped;
  } else {
    let coordinatedPreImages: ReturnType<typeof captureCodexPreImages> | undefined;
    const coordinated = await withCodexWriteLock(
      {
        timeoutMs: options.lockTimeoutMs ?? DEFAULT_INJECT_LOCK_TIMEOUT_MS,
        ...(eligibility.kind === "adopt" ? { adoption: { direction: "apply" as const } } : {}),
        onPostCallbackFailure: () => {
          if (!coordinatedPreImages) throw new Error("Codex injection preimages were not captured.");
          const restored = restoreCodexPreImages(coordinatedPreImages, heldConfigWriteLock, profilePublish);
          if (!restored.complete) throw new CodexPartialWriteError(restored.unrestored);
        },
        admitted: { authoritySnapshotId: witness.comparisonId },
        readAdmissionUnderLock: () => ({
          authoritySnapshotId: recomputeInjectWitness({
            candidate: witness.candidate,
            canonicalTargets: witness.evidence.canonicalTargets,
            persistedIdentity,
            generation,
            observedOwnership: witness.observedOwnership,
          }).comparisonId,
        }),
      },
      (ctx) => {
        const gateSnapshot = loadConfig();
        if (!shouldSyncCodexOnStart(gateSnapshot)) {
          // Carry WHY under the lock: "the hub does not write its own clients" and "the user
          // turned Codex off" produce the same no-write and must not produce the same sentence.
          throw new CodexWriteLockSkipped(localClientSkipReason(gateSnapshot));
        }
        // N and C are held here. Reject stale client work before publishing a
        // transition or capturing preimages; rejection must not compensate over
        // a disconnect's restored files.
        runClientWriteGuard(options.beforeClientWrite);
        assertCodexHomeOwner(getCodexHome());
        /*
         * Exact pre-images, captured under the lock and used for compensation.
         *
         * A rolled-back coordinator row is not a rolled-back filesystem: each
         * `atomicWriteFile` is atomic alone, never across the three together, so a
         * failure partway leaves earlier replacements in place. `restoreJournalState`
         * cannot be the undo — it restores whichever journal occupies the path,
         * which need not be the one this operation wrote.
         *
         * The capture precedes the v1-surface reconcile on purpose: one verified
         * preimage covers the feature transition and the artifact commit, so a
         * later refusal restores the flag the transition flipped along with the
         * files the commit replaced.
         */
        const preImages = captureCodexPreImages();
        coordinatedPreImages = preImages;
        let resolved: { plan: CodexInjectionPlanOk; nativeInput: string };
        try {
          resolved = reconcileAndDerivePlan();
          // The admission id compared pre-toggle bytes. Once the native toggle
          // has run, publish the rederived candidate and its actual input as the
          // committed-byte witness before writing the remaining artifacts.
          const committedWitness = buildInjectWitness(
            resolved.plan.candidate,
            resolved.nativeInput,
            persistedIdentity,
            generation,
            witness.observedOwnership,
          );
          const published = ctx.coordinator.beginTransition(
            {
              nativeGeneration: ctx.expectation.nativeBefore,
              currentTxId: publishCurrentTxIdForTests?.() ?? ctx.currentTxId,
            },
            {
              txId: ctx.expectation.txId,
              direction: "apply",
              authoritySnapshotId: committedWitness.comparisonId,
              nextRetryAt: new Date().toISOString(),
            },
          );
          if (published.kind !== "updated") {
            throw new CodexWriteConflictError(
              `The Codex transition could not be published: ${published.kind}.`,
            );
          }
          applyNativeArtifacts(resolved.plan, resolved.nativeInput);
        } catch (error) {
          if (error instanceof ConfigWriteDestinationChanged || codexHomeOwnerBlocksCompensation(getCodexHome(), error)) { keepCodexChange(heldConfigWriteLock); throw error; }
          // Compensate, then ALWAYS throw. Returning a partial result would let the
          // lock commit a row describing an apply that did not finish.
          const restored = restoreCodexPreImages(preImages, heldConfigWriteLock, profilePublish);
          if (!restored.complete) {
            throw new CodexPartialWriteError(restored.unrestored);
          }
          throw error;
        }
        return {
          kind: "applied" as const,
          preImages,
          plan: resolved.plan,
          /*
           * The receipt the terminal update matches on. The transition commits
           * when the callback returns, so this pair is what the post-job
           * `updateCodexHistoryTransition` CASes against — an overtaken job
           * cannot overwrite a winner.
           */
          receipt: {
            nativeGeneration: ctx.expectation.nativeAfter,
            currentTxId: ctx.expectation.txId,
          },
        };
      },
    );

    if (coordinated.status !== "acquired") {
      return codexInjectLockOutcome(coordinated);
    }
    effectivePlan = coordinated.value.plan;
    recordCodexNativeTransactionProvenance(
      coordinated.value.preImages,
      coordinated.value.receipt.currentTxId,
    );
    transitionReceipt = coordinated.value.receipt;
  }
  dropCodexRestore(); committed = true;
  } finally {
    endCodexChange(configLock.handle, committed);
    releaseConfigWriteLock(configLock.handle);
    heldConfigWriteLock = undefined;
  }
  } finally {
    v1Reconcile?.release();
  }
  // Both write paths have committed, including the coordinator's post-callback checks.
  // Compare against the admitted original, not post-v1-reconcile input: the native
  // feature transition is part of this transaction too. Refusals/rollbacks return
  // above and must never publish this receipt. No filesystem reread after unlock.
  const configChanged = Boolean(missingConfig) || effectivePlan.content !== rawContent;
  // Legacy mode still forward-tags history so re-tagged threads stay listable. Design B needs
  // the opposite: a one-time migration of previously re-tagged threads BACK to openai (restore
  // machinery; cheap no-op when there is nothing to migrate). The client-compaction opt-in keeps
  // the root override alongside its table precisely so it does NOT have to touch history: an
  // existing `openai`-tagged thread still reaches this proxy through the built-in entry. So it
  // skips this unit, and future-only means what it says — no provider metadata is rewritten and
  // no `ocx1:` payload is touched.
  // History runs in a Worker under H, not on this thread.
  //
  // The three surfaces it touches — the SQLite rows, the backup manifest, and the
  // rollout files — do not share a transaction, so a busy timeout only ever
  // serialized one of them and an opposite-direction process could overtake
  // through the other two. The operation is derived from admitted intent here and
  // handed down fixed; the Worker never takes a direction from its caller.
  // A stood-down relabel unit spawns no Worker: the preflight it would run first has
  // already refused, and the config half is committed either way.
  historyArtifactStageForTests?.("before-history-worker");
  const historyOutcome: CodexHistoryJobOutcome = effectivePlan.historyRelabelRefusal
    ? { kind: "skipped" }
    : await runCodexHistoryJob({
      ...resolveCodexHistoryJobTarget(),
      expectedDesiredEnabled: true,
      operation: deriveCodexHistoryOperation({
        direction: "apply",
        resumeHistory: config?.syncResumeHistory !== false && !effectivePlan.keepRootOverrideAlongsideTable,
        legacyMode: effectivePlan.providerTableMode,
      }),
    });
  // A blocked or failed unit is reported, not silently counted as zero work:
  // `failed` is what makes the caller's message say so.
  const history: { rows: number; files: number; failed?: true } =
    historyOutcome.kind === "converged"
      ? { rows: historyOutcome.rows, files: historyOutcome.files }
      : historyOutcome.kind === "skipped"
        ? { rows: 0, files: 0 }
        : { rows: 0, files: 0, failed: true };

  /*
   * Resolve the transition this job belongs to, on the coordinated path only.
   *
   * `updateCodexHistoryTransition` had no production caller since it was
   * written, so every completed or skipped job left the row permanently
   * `pending` — the transition was published and never resolved. This is the
   * first time the durable row reflects what actually happened. The CAS on the
   * receipt means an overtaken job's late write loses and is not overwritten.
   */
  if (transitionReceipt) {
    resolveCodexHistoryTransition(transitionReceipt, historyOutcome);
  }

  const catalogMessage = effectivePlan.catalogPath
    ? `  Codex model catalog: ${effectivePlan.catalogPath}\n`
    : `  Codex model catalog not injected because no opencodex catalog file exists yet.\n`;
  const remoteHistoryMessage = remoteThreadListCompatibilityWarning(routingTarget);
  const ejected = (history as { ejectedRows?: number }).ejectedRows ?? 0;
  const migratedRows = (history.rows ?? 0) + ejected;
  const historyMessage =
    effectivePlan.keepRootOverrideAlongsideTable
      ? (effectivePlan.keptUserBaseUrl
        ? `  Codex resume history: left unchanged; threads already tagged openai follow your configured root openai_base_url.\n`
        : `  Codex resume history: left unchanged; existing threads keep reaching the proxy through the retained openai_base_url override.\n`)
      : effectivePlan.historyRelabelRefusal
      ? `  ⚠️ Codex resume history: left to Codex's native writer (${effectivePlan.historyRelabelRefusal}); existing threads keep the provider they are tagged with. Routing and the model catalog were still installed, so new threads reach the proxy.\n`
      : config?.syncResumeHistory === false
      ? `  Codex resume history: left unchanged (syncResumeHistory=false).\n`
      : history.failed
        ? formatApplyHistoryFailure(historyOutcome, effectivePlan.providerTableMode)
        : effectivePlan.providerTableMode
          ? `  Codex resume history: ${history.rows} thread(s) made visible for opencodex; originals backed up for restore.\n`
          : migratedRows > 0
            ? `  Codex resume history: restored original provider metadata for ${migratedRows} manifest-backed thread(s) (one-time).\n`
            : `  Codex resume history: no backed-up metadata pending; untracked routed history left unchanged.\n`;
  // A user-owned root openai_base_url means we did NOT install root routing — say so honestly
  // instead of claiming the proxy route is active (catalog/fast_mode were still written).
  //
  // The client-compaction form writes a provider table as well, so "nothing was injected" would
  // misdescribe the file it just produced: new threads do use the injected table. Report that
  // mixed result on its own terms, and never tell the operator to delete a setting of theirs.
  // Ownership alone says nothing about destination: their line may already target this proxy.
  if (effectivePlan.keptUserBaseUrl && effectivePlan.keepRootOverrideAlongsideTable) {
    return {
      success: true,
      configChanged,
      ...(effectivePlan.nativeSubagentDefaultsWarning ? { nativeSubagentDefaultsWarning: effectivePlan.nativeSubagentDefaultsWarning } : {}),
      ...(effectivePlan.historyRelabelRefusal ? { historyPreflightFailureReason: effectivePlan.historyRelabelRefusal } : {}),
      message:
        `Injected opencodex as default provider into Codex config (client-side compaction mode; ChatGPT auth remains required).\n` +
        `  Your root openai_base_url was left exactly as you set it, so opencodex did not add its own.\n` +
        catalogMessage +
        historyMessage +
        remoteHistoryMessage +
        effectivePlan.managedDefaultsMessage +
        `  New threads use the injected opencodex provider and route through the proxy.\n` +
        `  Threads already tagged openai resolve through Codex's built-in provider, which your root openai_base_url points at.\n` +
        `  No root URL change is required to enable client-side compaction for new threads.\n` +
        `  Fallback: codex --profile opencodex (same behavior)`,
    };
  }
  if (effectivePlan.keptUserBaseUrl) {
    return {
      success: true,
      configChanged,
      ...(effectivePlan.nativeSubagentDefaultsWarning
        ? { nativeSubagentDefaultsWarning: effectivePlan.nativeSubagentDefaultsWarning }
        : {}),
      ...(effectivePlan.historyRelabelRefusal ? { historyPreflightFailureReason: effectivePlan.historyRelabelRefusal } : {}),
      message:
        `⚠️ Codex routing NOT injected: your config already sets a root openai_base_url, and opencodex never overwrites a user-owned override.\n` +
        catalogMessage +
        historyMessage +
        effectivePlan.managedDefaultsMessage +
        `  To route plain codex through the proxy, remove your openai_base_url line from ~/.codex/config.toml and rerun 'ocx start'.\n` +
        `  Reference config: ${CODEX_PROFILE_PATH}`,
    };
  }
  const headline = routingTarget.desktopAuthless === true
    ? `Injected opencodex as default provider into Codex config (authless Desktop mode: requires_openai_auth = false).\n`
    : routingTarget.clientCompaction === true
      ? `Injected opencodex as default provider into Codex config (client-side compaction mode; ChatGPT auth remains required).\n`
    : effectivePlan.providerTableMode
      ? `Injected opencodex as default provider into Codex config.\n`
      : `Pointed Codex's built-in openai provider at the opencodex proxy (openai_base_url + realtime sideband override).\n`;
  return {
    success: true,
    configChanged,
    ...(effectivePlan.nativeSubagentDefaultsWarning ? { nativeSubagentDefaultsWarning: effectivePlan.nativeSubagentDefaultsWarning } : {}),
    ...(effectivePlan.historyRelabelRefusal ? { historyPreflightFailureReason: effectivePlan.historyRelabelRefusal } : {}),
    message:
      headline +
      catalogMessage +
      historyMessage +
      remoteHistoryMessage +
      effectivePlan.managedDefaultsMessage +
      `  All models now route through opencodex proxy (like OpenRouter).\n` +
      `  OpenAI models (gpt-5.5, etc.) are passed through to OpenAI.\n` +
      `  Custom models route to their configured providers.\n` +
      (effectivePlan.providerTableMode
        ? `  Fallback: codex --profile opencodex (same behavior)`
        : `  Fallback reference: ${CODEX_PROFILE_PATH}`),
  };
}

export function getCodexConfigPath(): string {
  return CODEX_CONFIG_PATH;
}

export { formatApplyHistoryFailure };

export {
  providerBaseHost,
  standaloneCodexRoutingTarget,
} from "./inject/routing-target";
export type { CodexRoutingTarget } from "./inject/routing-target";

export {
  applyEol,
  buildOpenaiBaseUrlLine,
  buildProfileFile,
  buildProviderTableBlock,
  buildRealtimeWsBaseUrlLine,
  chooseCatalogPathForInjection,
  currentExternalCodexModelProvider,
  dominantEol,
  externalCodexModelProvider,
  setRootOpenaiBaseUrl,
  setRootRealtimeWsBaseUrl,
  stripInjectedOpenaiBaseUrl,
} from "./inject/config-toml";

export {
  classifyCodexRouting,
  getCodexRoutingKind,
  isCodexRoutingInjected,
} from "./inject/routing-classify";
export type { CodexRoutingKind } from "./inject/routing-classify";

export {
  removeCodexConfig,
  stripOpencodexConfig,
} from "./inject/remove";

export type {
  CodexNativeRestoreResult,
  CodexRestoreArtifactState,
  CodexRestoreCatalogResult,
  CodexRestoreConfigResult,
  CodexRestoreHistoryResult,
} from "./inject/restore";
export {
  failedHistoryRestoreFromOutcome,
  restoreNativeCodex,
  restoreNativeCodexAsync,
  setBeforeRestoreConfigForTests,
  skippedRestoreEnvelope,
} from "./inject/restore";

type MissingCodexConfig = { ok: true } | { ok: false; message: string };

/**
 * A fresh Codex install can have its home directory but no config.toml yet: Codex writes
 * that file lazily, and a user who never signed in to OpenAI (authless Desktop with a
 * third-party provider, issue 5422) may never get one. A missing optional file is not
 * evidence that Codex is absent, so injection plans against an empty config.toml and
 * creates it inside the write boundary. A missing home DIRECTORY is different: that is
 * either an uninitialized install or the wrong home, and guessing would write provider
 * state where Codex is not looking.
 */
function missingCodexConfigAdmission(): MissingCodexConfig {
  const home = dirname(CODEX_CONFIG_PATH);
  let homeIsDirectory = false;
  try {
    homeIsDirectory = statSync(home).isDirectory();
  } catch {
    homeIsDirectory = false;
  }
  if (homeIsDirectory) return { ok: true };
  return {
    ok: false,
    message: `Codex home ${home} does not exist yet, so there is no config.toml to route. Start Codex once so it creates its home, then rerun 'ocx sync'. If Codex uses a different home, set CODEX_HOME to it.`,
  };
}

/**
 * Create the planned empty config.toml under the write boundary. It runs after the
 * pre-images were captured (config absent), so compensation removes it again. The create is
 * exclusive: a file that appeared since admission belongs to another writer, and this plan,
 * derived from an absent file, must not replace it.
 */

function createEmptyCodexConfigInBoundary(): void {
  try {
    closeSync(openSync(CODEX_CONFIG_PATH, "wx", 0o600));
  } catch (error) {
    const appeared = (error as NodeJS.ErrnoException | null)?.code === "EEXIST";
    throw new CodexInjectRefusal({
      success: false,
      message: appeared
        ? `Codex config ${CODEX_CONFIG_PATH} appeared while injection was planned against its absence; nothing was changed. Rerun 'ocx sync'.`
        : `Codex config not found at ${CODEX_CONFIG_PATH}, and creating it failed: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
}
