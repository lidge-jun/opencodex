import { isConfigWriteRefusal } from "../../config/write-refusal";
import { assertPersistedConfigNotNewer, readConfigForAdmittedMutation } from "../../config/persisted-mutation";
import { ConfigWritePublishedError } from "../../config/persist-unlocked";
import { getConfigDir as configRoot, withConfigDirHardeningSettled as settleConfigRoot } from "../../config/paths";
import { WindowsSecretAclSettleTimeoutError } from "../../lib/windows-secret-acl";
import { mirrorDesiredEnabledOntoSnapshot } from "./claude-desktop-config-writers";
import { ensureManagementClaudeIntercept, interceptStartRefusal } from "./claude-intercept-routes";
import { persistCommittedDesktopGateway } from "../../claude/desktop-gateway-state";
import { commitClaudeCodeBlock } from "../../claude/claude-code-block";
import { HomeAsideIntentDerivationError, initializeHomeRouteIntentDefaults } from "../../routing/home-route-intent";
import { homeHasLinks } from "../../routing/home-route-capture";
import { recordHomeNativeDecision, RouteIntentStateUnreadableError } from "../../routing/route-intent-state";
import { withDurableRouteNativeSettings } from "../../routing/route-to-live-settings";
import { withLinkApply, LinkApplyBusyError } from "../../client/link-home";
import { ConfigMutationLockError, withConfigMutationLockSync } from "../../config/mutation-lock";
/**
 * Toggle routes for the integrations that are NOT file-merged clients.
 *
 * The six file clients live in `integration-routes.ts` and go through
 * `src/integrations/writer.ts`, which merges config fragments and journals every
 * write. These do not: Claude Code is a flag in our own config, and Grok owns a
 * fenced region of a file we do not otherwise write. Neither has a merged
 * fragment to own, so neither needs a snapshot, a journal row, or a restore
 * route — turning them back on is the undo.
 *
 * That conclusion cost eleven audit rounds; the reasoning is in
 * devlog/_fin/260803_integrations_toggle_all/, and 007 records why Codex and
 * Claude Desktop are NOT here: their state spans several artifacts and a live
 * database, so they need a durable operation record this module deliberately
 * does not have.
 *
 * Design of record: devlog/_fin/260803_integrations_toggle_all/030 (routes),
 * 011 (Claude Code), 012 (Grok).
 */
import { join } from "node:path";
import { existsSync } from "node:fs";
import { adoptPersistedClaudeCode, getConfigPath, loadConfig, mutatePersistedConfig, saveConfigPreservingClaudeCode } from "../../config";
import { readRuntimePort } from "../../config/process-state";
import { desktopVisibleNativeSlugs, filterCatalogVisibleModels, nativeContextLimits } from "../../codex/catalog";
import { getCodexHome } from "../../codex/paths";
import { getCodexRoutingKind } from "../../codex/inject/routing-classify";
import { providerContextCap } from "../../providers/context-cap";
import { OPENAI_CODEX_PROVIDER_ID } from "../../providers/openai-tiers";
import { desktopAppliedLabelsStale, inspectDesktop3pConfigLibrary, removeDesktop3pStandardPivot, writeDesktop3pConfig } from "../../claude/desktop-3p";
import { readAppliedDesktopModels } from "../../claude/desktop-model-visibility";
import {
  applyDesktopFirstParty, withFirstPartySecretsSettled,
  captureDesktopFirstPartyRollback, rollbackDesktopFirstPartySettled,
  inspectDesktopFirstParty,
  observeClaudeDesktopMode,
  recordClaudeDesktopMode,
  removeDesktopFirstParty, removeDesktopFirstPartySettled,
  resolveClaudeDesktopApplyMode,
  type ClaudeDesktopMode,
  type InterceptSecretDiagnostic,
} from "../../claude/desktop-first-party";
import { claudeConfigDir } from "../../claude/auth-detect";
import { codexRecovery, codexRecoveryReason } from "../../codex/change-record";
import { explainedRecovery, type NativeRecovery } from "../../integrations/native-recovery";
import { MAX_STATUS_SETTINGS_BYTES } from "../../claude/intercept/settings";
import { claudeSettingsChangeInterrupted, claudeSettingsChangeRecorded, claudeSettingsFree, settleInterruptedClaudeSettings } from "../../claude/intercept/settings-change";
import { FIRST_PARTY_ACCOUNT_RISK } from "../../claude/desktop-risk";
import type { DesktopPickerStatus } from "../../claude/desktop-picker";
import { pickerPreferenceOn, runPickerTransition } from "./claude-desktop-picker-routes";
import { projectGrokCatalog } from "../../grok/catalog";
import { injectGrokConfig, stripGrokConfig } from "../../grok/inject";
import { inspectGrokConfig } from "../../grok/inspect";
import { grokConfigPath } from "../../grok/status";
import { assertNativeTeardownOwned } from "../../integrations/native/ownership-preflight";
import type { CodexNativeRestoreResult } from "../../codex/inject";
import type { OcxConfig } from "../../types";
import { getConfigDir } from "../../config/paths";
import { jsonResponse } from "../auth-cors";
import { readManagementJsonBody, rethrowManagementBodyTooLarge, readManagementJsonObject } from "./body";
import { managementInferencePort, type ManagementContext } from "./context";
import { clientWriteRefusal, desktopApplyStoppedMessage } from "../../features/kill-switches";
import { unifiedIntegrationState, type IntegrationSafetyState, type UnifiedIntegrationState } from "../../integrations/unified-state";

export type NativeIntegrationClientId = "claude" | "grok" | "codex" | "claude-desktop";

type NativeDecisionContext = ManagementContext & { decisionProgress?: { desiredEnabled?: boolean } };

/** Every reason this module can decline, in one place (audit r3 #6). */
export type NativeRefusalReason =
  | "not_installed"
  | "orphaned_marker"
  | "home_mismatch"
  | "config_busy"
  | "write_failed"
  | "metadata_unreadable"
  | "cleanup_incomplete"
  | "desired_state_changed"
  | "foreign_env"
  | "intercept_disabled";

interface NativeSafetyStatus {
  clientId: NativeIntegrationClientId;
  state: IntegrationSafetyState;
  installed: boolean;
  configPath: string;
  desiredEnabled: boolean;
  /**
   * Set when a disable would be refused right now. ADVISORY: the file can
   * change before the PUT, which re-checks and whose answer is authoritative.
   * It exists so the GUI does not offer an action we already know is blocked.
   */
  disableBlocked: { reason: NativeRefusalReason; message: string } | null;
  /** Why the client is recovering. Set while an interrupted change to its files is not settled. */
  recoveryReason?: string;
  /** The same as a code with its details, for a caller with its own words. */
  recovery?: NativeRecovery;
}

export interface NativeStatus extends Omit<NativeSafetyStatus, "state"> {
  state: IntegrationSafetyState;
  unifiedState: UnifiedIntegrationState;
  safetyState: IntegrationSafetyState;
}

export interface NativeStatusListEnvelope {
  clients: NativeStatus[];
}

export interface NativeToggleEnvelope {
  ok: true;
  clientId: NativeIntegrationClientId;
  changed: boolean;
  state: IntegrationSafetyState;
  message: string;
  desiredEnabled: boolean;
  /** Present when the outcome needs more than success/failure to be honest. */
  reason?: string;
  interceptReason?: string | null;
  artifacts?: CodexNativeRestoreResult["artifacts"];
  /** Where the read-only Connections view explains this client's state (Codex only). */
  connections?: "/api/connections";
}

export interface NativeRefusalEnvelope {
  error: string;
  code: "native_integration_refused" | "native_integration_failed";
  clientId: NativeIntegrationClientId;
  reason: NativeRefusalReason;
  message: string;
  /** Present on every post-commit refusal; absent only for pre-commit refusals. */
  desiredEnabled?: boolean;
  residualPaths?: string[];
  diagnostic?: InterceptSecretDiagnostic | NativeConfigDiagnostic;
}

interface NativeConfigDiagnostic {
  stage: "config";
  cause: "SQLITE_NOTADB" | "SQLITE_CORRUPT" | "SQLITE_CANTOPEN" | "SQLITE_IOERR" | "EACCES" | "EPERM" | "ENOENT" | "EIO" | "unknown";
}

export type NativePostCommitRefusalEnvelope = Omit<NativeRefusalEnvelope, "desiredEnabled"> & {
  desiredEnabled: boolean;
};

function refusal(
  status: number,
  clientId: NativeIntegrationClientId,
  reason: NativeRefusalReason,
  message: string,
  extra: Pick<NativeRefusalEnvelope, "desiredEnabled" | "residualPaths" | "diagnostic"> = {},
): Response {
  return jsonResponse({
    error: status >= 500 ? "native integration change failed" : "native integration change refused",
    code: status >= 500 ? "native_integration_failed" : "native_integration_refused",
    clientId, reason, message, ...extra,
  } satisfies NativeRefusalEnvelope, status);
}

/**
 * The switch itself is saved. For another writer in the way the reason is "write_failed" and not "config_busy": the dashboard
 * replaces the message of that one with a text that says nothing was changed.
 */
function postCommitRefusal(
  status: number,
  clientId: NativeIntegrationClientId,
  reason: Exclude<NativeRefusalReason, "config_busy">,
  message: string,
  extra: Pick<NativePostCommitRefusalEnvelope, "desiredEnabled" | "residualPaths" | "diagnostic">,
): Response {
  return jsonResponse({
    error: status >= 500 ? "native integration change failed" : "native integration change refused",
    code: status >= 500 ? "native_integration_failed" : "native_integration_refused",
    clientId, reason, message, ...extra,
  } satisfies NativePostCommitRefusalEnvelope, status);
}

function desktopStatus(config: ManagementContext["config"]): NativeSafetyStatus {
  const seen = inspectDesktop3pConfigLibrary({
    appliedFingerprint: config.claudeCode?.desktopProfile?.appliedFingerprint ?? null,
  });
  const appliedModels = seen.kind === "gateway_ours" || seen.kind === "gateway_drifted"
    ? readAppliedDesktopModels(seen.selectedProfilePath)
    : null;
  const labelsStale = desktopAppliedLabelsStale(config, appliedModels);
  const gatewayState: NativeSafetyStatus["state"] = seen.kind === "gateway_ours" && labelsStale
    ? "stale"
    : seen.kind === "gateway_ours"
    ? "current"
    : seen.kind === "gateway_drifted" ? "stale"
    : seen.kind === "unsafe" || seen.kind === "broken" ? "unsafe" : "absent";
  const disableBlocked = seen.kind === "unsafe" || seen.kind === "broken" || seen.kind === "foreign"
    ? {
        reason: seen.kind === "unsafe" && seen.reason === "metadata_unreadable" ? "metadata_unreadable" as const : "write_failed" as const,
        message: "Claude Desktop configuration cannot be changed safely.",
      }
    : null;
  // First-party mode lives in Claude Code's settings.json, not in Desktop's library. A leftover
  // gateway profile still counts as current (it is what Desktop is actually running).
  const firstParty = resolveClaudeDesktopApplyMode(config, observeClaudeDesktopMode(config)) === "first-party" && gatewayState === "absent"
    ? inspectDesktopFirstParty(config)
    : null;
  const state: NativeSafetyStatus["state"] = firstParty
    ? firstParty.settings.kind === "unreadable" ? "unsafe"
      : config.clientIntegrations?.["claude-desktop"] === false && (firstParty.applied || firstParty.stale) ? "stale"
      : firstParty.stale ? "stale" : firstParty.applied ? "current" : "absent"
    : gatewayState === "unsafe" ? "unsafe"
      : config.clientIntegrations?.["claude-desktop"] === false && gatewayState !== "absent" ? "stale" : gatewayState;
  return {
    clientId: "claude-desktop",
    state,
    installed: seen.kind !== "not_installed" || firstParty?.applied === true || firstParty?.stale === true,
    configPath: seen.libraryPath,
    desiredEnabled: config.clientIntegrations?.["claude-desktop"] !== false,
    disableBlocked,
  };
}

/** Absent means ON: the six read sites all treat only an explicit `false` as off. */
export function claudeCodeEnabled(config: ManagementContext["config"]): boolean {
  return config.claudeCode?.enabled !== false;
}

/**
 * The switch itself lives in our own config. Only first-party mode also needs an env block in Claude Code's
 * settings.json, and turning Claude Code off keeps that block on purpose, so the file matters while both are on.
 */
function claudeSafetyState(config: ManagementContext["config"]): IntegrationSafetyState {
  if (!claudeCodeEnabled(config)) return "absent";
  if (config.claudeCode?.cliFirstParty !== true) return "current";
  const { settings, interceptEnabled } = inspectDesktopFirstParty(config, { settingsReadLimit: MAX_STATUS_SETTINGS_BYTES });
  switch (settings.kind) {
    case "applied": return "current";
    case "unreadable": return "unsafe";
    case "foreign": return "conflict";
    // Without the intercept nothing is written, so a missing block is what this configuration asks for.
    case "absent": case "stale": return interceptEnabled ? "stale" : "current";
    default: {
      const exhaustive: never = settings;
      throw new Error(`unhandled Claude settings kind: ${JSON.stringify(exhaustive)}`);
    }
  }
}

function recoveryFields(found: { reason: string; recovery: NativeRecovery } | null): Pick<NativeSafetyStatus, "recovery" | "recoveryReason"> {
  return found === null ? {} : { recoveryReason: found.reason, recovery: found.recovery };
}

function claudeStatus(config: ManagementContext["config"], configPath: string): NativeSafetyStatus {
  return {
    clientId: "claude",
    state: claudeSafetyState(config),
    ...recoveryFields(claudeSettingsChangeInterrupted(claudeConfigDir()) ? explainedRecovery({ code: "claude-settings" }) : null),
    // The surface exists wherever the proxy does; there is no separate install.
    installed: true,
    configPath,
    desiredEnabled: claudeCodeEnabled(config),
    // Nothing can refuse this disable: no external file, no shared teardown.
    disableBlocked: null,
  };
}

/**
 * The state the latest Codex toggle in this process reported, keyed by the intent it
 * applied. Intent alone cannot describe an apply or restore that did not complete: the
 * PUT reports `absent` for a skipped or failed enable and `unsafe` for an incomplete
 * restore, and the next GET must not turn those into `current` or `absent`. It applies
 * only while the persisted intent still matches; a restart re-runs startup convergence.
 */
let codexLastToggle: { desiredEnabled: boolean; state: NativeSafetyStatus["state"]; configPath: string } | null = null;

function rememberCodexToggle(desiredEnabled: boolean, state: NativeSafetyStatus["state"], configPath: string): NativeSafetyStatus["state"] {
  codexLastToggle = { desiredEnabled, state, configPath };
  return state;
}

function codexStatus(config: ManagementContext["config"], configPath: string): NativeSafetyStatus {
  const desiredEnabled = config.clientIntegrations?.codex !== false;
  const reported = codexLastToggle?.desiredEnabled === desiredEnabled && codexLastToggle.configPath === configPath
    ? codexLastToggle.state : null;
  const routingKind = getCodexRoutingKind(configPath);
  const routingInjected = routingKind === "opencodex-local";
  const observedState: NativeSafetyStatus["state"] = routingKind === "unknown" ? "unsafe" : desiredEnabled === routingInjected
    ? routingInjected ? "current" : "absent"
    : "stale";
  return {
    clientId: "codex",
    ...recoveryFields(codexRecovery()),
    state: reported === "unsafe" || reported === "absent" && (observedState === "absent" || config.runtimeRole === "hub")
      ? reported : observedState,
    installed: true,
    configPath,
    desiredEnabled,
    disableBlocked: null,
  };
}

/**
 * Grok's GET row (030 §field table). `disableBlocked` is ADVISORY — the file
 * can change before the PUT, which re-checks with the same inspector and whose
 * answer is authoritative.
 */
function grokStatus(config: ManagementContext["config"]): NativeSafetyStatus {
  const seen = inspectGrokConfig();
  let disableBlocked: NativeSafetyStatus["disableBlocked"] = null;
  if (seen.kind === "orphaned_marker") {
    disableBlocked = {
      reason: "orphaned_marker",
      message: "The managed block in the Grok config is ambiguous (a begin marker with no end marker), so opencodex cannot tell where it ends and will not touch it. Remove the opencodex markers by hand, then retry.",
    };
  } else if (seen.kind === "unreadable") {
    disableBlocked = { reason: "write_failed", message: UNREADABLE_GROK_MESSAGE };
  } else {
    const owned = assertNativeTeardownOwned();
    if (!owned.ok) disableBlocked = { reason: "home_mismatch", message: owned.message };
  }
  // A switch with a `never` guard, not a ternary: a future fifth GrokInspection
  // kind must fail to COMPILE here, not silently read as `absent` (C-gate nit).
  let state: NativeSafetyStatus["state"];
  switch (seen.kind) {
    case "present": state = "current"; break;
    case "orphaned_marker": case "unreadable": state = "unsafe"; break;
    case "absent": case "not_installed": state = "absent"; break;
    default: {
      const exhaustive: never = seen;
      throw new Error(`unhandled Grok inspection kind: ${JSON.stringify(exhaustive)}`);
    }
  }
  const desiredEnabled = config.clientIntegrations?.grok !== false;
  if (!desiredEnabled && state === "current") state = "stale";
  return {
    clientId: "grok",
    state,
    installed: seen.kind !== "not_installed",
    configPath: grokConfigPath(),
    desiredEnabled,
    disableBlocked,
  };
}

function publicNativeStatus(status: NativeSafetyStatus): NativeStatus {
  return {
    ...status,
    safetyState: status.state,
    state: status.state,
    unifiedState: unifiedIntegrationState({ safetyState: status.state, installed: status.installed, pending: status.recoveryReason !== undefined }),
  };
}

/**
 * Genuine lock contention, as opposed to a lock we could not open at all.
 *
 * `ConfigMutationLockError` carries a constant `code` and wraps EVERY
 * acquisition failure — an unopenable database, an ACL that would not set, as
 * well as a real conflict. Only the cause distinguishes them, and mapping the
 * whole class to a retryable 409 would tell the user to retry a lock file they
 * cannot open, which fails identically forever (audit r8 #2).
 */
function isConfigMutationContention(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const cause = (error as { cause?: { code?: unknown } }).cause;
  return cause?.code === "SQLITE_BUSY";
}

function configFailureDiagnostic(error: unknown): NativeConfigDiagnostic {
  const cause = error instanceof ConfigMutationLockError || error instanceof ConfigWritePublishedError ? error.cause : error;
  const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
  const allowed: readonly NativeConfigDiagnostic["cause"][] = ["SQLITE_NOTADB", "SQLITE_CORRUPT", "SQLITE_CANTOPEN", "SQLITE_IOERR", "EACCES", "EPERM", "ENOENT", "EIO"];
  return { stage: "config", cause: allowed.find(value => value === code) ?? "unknown" };
}

/** ACL admission and Home apply exclusion precede this synchronous C section. */
async function commitNativeDecision(
  ctx: NativeDecisionContext, clientId: NativeIntegrationClientId, enabled: boolean,
  persist: () => boolean | Response,
): Promise<Response | null> {
  // Claude's switch is OpenCodex's own. The others are saved in order to write a client file next.
  const off = enabled && clientId !== "claude" ? clientWriteRefusal() : null;
  if (off) return refusal(409, clientId, "write_failed", off);
  let published = false;
  try {
    return await settleConfigRoot(configRoot(), () => withConfigMutationLockSync(() => {
      // Capture the Children's defaults from the durable switches before this one changes, under
      // the rule every Home-only switch writer follows: only once the Home has a link. Another
      // process may have changed the switches since this server loaded its snapshot. A Home with
      // no link has no Child to protect, so the toggle changes only the switch.
      const linked = homeHasLinks();
      // Before anything is saved. It also keeps a newer file from being called malformed. The Claude
      // switch is compared in memory, so a request for the state it already has does not need the file.
      if (clientId !== "claude" || claudeCodeEnabled(ctx.config) !== enabled) assertPersistedConfigNotNewer();
      if (linked) initializeHomeRouteIntentDefaults(withDurableRouteNativeSettings(ctx.config), ctx.version);
      const result = persist();
      if (result instanceof Response) return result;
      published = result;
      if (published && ctx.decisionProgress) ctx.decisionProgress.desiredEnabled = enabled;
      // The switch just written is the Home's decision; route intent keeps no Home entry for it.
      if (linked) recordHomeNativeDecision(clientId);
      if (ctx.decisionProgress) ctx.decisionProgress.desiredEnabled = enabled;
      return null;
    }));
  } catch (error) {
    if (error instanceof WindowsSecretAclSettleTimeoutError && !published) {
      const firstParty = clientId === "claude-desktop" && resolveClaudeDesktopApplyMode(ctx.config, observeClaudeDesktopMode(ctx.config)) === "first-party";
      return refusal(500, clientId, "write_failed", "Config ACL settlement timed out. Nothing was written; retry after it settles.",
        firstParty ? { diagnostic: { stage: "ca", cause: "ETIMEDOUT" } } : {});
    }
    if (error instanceof HomeAsideIntentDerivationError) return refusal(409, clientId, "metadata_unreadable",
      "Existing Aside ownership could not be resolved. Repair the Aside accounts.json manifest and stable userId selection, or choose an explicit Home Aside intent with ocx route to aside on or ocx route to aside off, then retry. Existing policy was preserved.");
    if (error instanceof RouteIntentStateUnreadableError && !published) return refusal(500, clientId, "metadata_unreadable", error.message);
    if (published || error instanceof ConfigWritePublishedError) {
      if (clientId === "claude-desktop" && error instanceof ConfigWritePublishedError) mirrorDesiredEnabledOntoSnapshot(ctx.config, clientId, enabled);
      const busy = isConfigLockError(error) && isConfigMutationContention(error);
      return postCommitRefusal(busy ? 409 : 500, clientId, "write_failed",
        "The native switch was saved, but Home route intent or configuration bookkeeping did not complete. Repair configuration storage if needed, then retry the same switch to reconcile Home intent and apply it.",
        { desiredEnabled: enabled, diagnostic: configFailureDiagnostic(error) });
    }
    if (isConfigWriteRefusal(error)) return refusal(409, clientId, "write_failed", error.message);
    const busy = isConfigLockError(error) && isConfigMutationContention(error);
    return refusal(busy ? 409 : 500, clientId, busy ? "config_busy" : "write_failed",
      busy ? "Another process is saving the configuration right now. Nothing was written; retry in a moment."
        : "The native decision could not be saved. Inspect and repair configuration storage, then retry.",
      busy ? {} : { diagnostic: configFailureDiagnostic(error) });
  }
}

function isConfigLockError(error: unknown): boolean {
  return !!error && typeof error === "object"
    && (error as { code?: unknown }).code === "CONFIG_MUTATION_LOCK_UNAVAILABLE";
}

/*
 * Single-flight for the Grok toggle (030 §Concurrency): two overlapping strips
 * of the same file would race on bytes, so a second concurrent PUT is REFUSED
 * with 409 config_busy — nothing was written, and retrying is correct advice.
 * This deliberately does not share runGrokApplyFlight's JOIN semantics
 * (/api/grok/apply joins an identical in-flight operation); toggle-vs-apply
 * interleaving is covered not by exclusion but by the post-write inspection:
 * whatever the file holds afterwards, the reported state is the last read
 * (012 Rev 3 N3).
 */
let grokToggleFlight: Promise<Response> | null = null;

async function defaultFetchAllModels(config: OcxConfig) {
  const { fetchAllModels } = await import("./shared");
  return fetchAllModels(config);
}

const UNREADABLE_GROK_MESSAGE = "The Grok config exists but could not be read, so nothing was written. Check its permissions and retry.";
/** The same once the switch was decided. */
const UNCHANGED_GROK_MESSAGE = "The Grok config could not be read, so it was not changed. Check its permissions and retry.";
/** Without a config file the switch cannot be saved, and counts only for this request. */
const grokSwitch = (saved: boolean, message: string): string =>
  `${saved ? "The switch was saved." : "The switch was not saved, because OpenCodex has no config file yet."} ${message}`;
const ORPHANED_MARKER_MESSAGE =
  "The managed block in the Grok config is ambiguous (a begin marker with no end marker), "
  + "so opencodex cannot tell where it ends and will not touch it. "
  + "Remove the opencodex markers by hand, then retry.";

const NOT_INSTALLED_MESSAGE =
  "Grok home was not found, so there is nothing to change. Install Grok Build first.";

/**
 * One Codex change at a time, for the same reason Grok has this: the guard
 * stands BEFORE the first await, or two concurrent PUTs both pass it while their
 * bodies are still parsing.
 */
let codexToggleFlight: Promise<Response> | null = null;

/**
 * Turn native Codex routing on or off.
 *
 * THE PROXY STAYS UP. Turning Codex off is not `ocx stop`: other clients keep
 * routing through this process, `/healthz` keeps answering, and only Codex goes
 * back to its own path. That is the entire point of having a per-client switch
 * rather than a kill switch, and it is why this route restores rather than
 * stopping anything.
 *
 * Two writes, in this order:
 *   1. persist the desired state, so the decision survives the next `ocx start`;
 *   2. converge the artifacts to match it.
 *
 * Intent first is deliberate. If the process dies between them, the next start
 * reads the persisted intent and converges — whereas converging first and dying
 * would leave artifacts the next start silently undoes.
 */
async function handleCodexToggle(ctx: NativeDecisionContext): Promise<Response> {
  const { req } = ctx;
  if (codexToggleFlight) {
    return refusal(409, "codex", "config_busy",
      "Another Codex change is already in flight. Nothing was written — try again in a moment.");
  }
  codexToggleFlight = (async (): Promise<Response> => {
    let body: { enabled?: unknown };
    try {
      body = await readManagementJsonObject(req);
    } catch (error) {
      rethrowManagementBodyTooLarge(error);
      return jsonResponse({ error: "invalid JSON body" }, 400);
    }
    if (typeof body.enabled !== "boolean") {
      return jsonResponse({ error: "enabled must be a boolean" }, 400);
    }
    const enabled = body.enabled;

    const { setCodexIntegrationEnabled } = await import("../../codex/desired-state");
    let decisionResult!: ReturnType<typeof setCodexIntegrationEnabled>;
    /*
     * `missing` does not block the switch — see the Grok route for the reasoning.
     * A user with no config file yet still gets the artifact change; what they
     * lose is durability across a restart, and the envelope says so rather than
     * implying the switch failed.
     */
    const decisionRefusal = await commitNativeDecision(ctx, "codex", enabled, () => {
      decisionResult = setCodexIntegrationEnabled(enabled);
      if (!decisionResult.ok && decisionResult.reason !== "missing") {
        return refusal(
          decisionResult.retryable ? 409 : 500,
          "codex",
          decisionResult.retryable ? "config_busy" : "write_failed",
          decisionResult.message,
        );
      }
      return decisionResult.ok;
    });
    if (decisionRefusal) return decisionRefusal;
    const persisted = decisionResult;
    const durable = persisted.ok;

    if (enabled) {
      // The port this process actually BOUND, not what config.json last recorded.
      // A stale config port would inject a base_url pointing at nothing — the
      // same trap `runGrokApplyFlight` documents below.
      const runtime = (ctx.deps.readRuntimePort ?? readRuntimePort)(process.pid);
      const port = runtime?.port ?? ctx.config.port;
      const { syncModelsToCodex } = await import("../../codex/sync");
      const applied = await syncModelsToCodex(port, undefined, undefined, undefined, { explicitConnect: true });
      if (applied.status === "skipped") {
        return jsonResponse({
          ok: true, clientId: "codex", connections: "/api/connections", changed: durable && persisted.status === "committed",
          state: rememberCodexToggle(true, "absent", join(getCodexHome(), "config.toml")),
          desiredEnabled: enabled,
          message: "Codex integration is OFF; enable did not change Codex.",
          reason: "apply_incomplete",
        } satisfies NativeToggleEnvelope);
      }
      return jsonResponse({
        ok: true, clientId: "codex", connections: "/api/connections", changed: durable && persisted.status === "committed",
        state: rememberCodexToggle(true, applied.ok ? "current" : "absent", join(getCodexHome(), "config.toml")),
        desiredEnabled: enabled,
        message: applied.ok
          ? "Codex now routes through opencodex"
          : `Codex intent saved, but applying it did not complete: ${applied.message}`,
        ...(applied.ok
          ? (durable ? {} : { reason: "not_durable" })
          : { reason: "apply_incomplete" }),
      } satisfies NativeToggleEnvelope);
    }

    // OFF. Restore the native path; the proxy keeps serving every other client.
    if (durable && persisted.status === "unchanged" && codexRecoveryReason() === null) {
      const { classifyNativeRoutedResidue } = await import("../../codex/native-residue");
      if (classifyNativeRoutedResidue().kind === "clean") {
        rememberCodexToggle(false, "absent", join(getCodexHome(), "config.toml"));
        return jsonResponse({
          ok: true, clientId: "codex", connections: "/api/connections", changed: false, state: "absent", desiredEnabled: false,
          message: "Codex integration is already OFF and native; no Codex files changed.",
        } satisfies NativeToggleEnvelope);
      }
    }
    const { restoreNativeCodexAsync } = await import("../../codex/inject");
    const { OCX_NATIVE_REPLAY_RECOVERY_NOTE } = await import("../../responses/compaction");
    const restored = await restoreNativeCodexAsync({ revalidateDesiredState: true });
    return jsonResponse({
      ok: true, clientId: "codex", connections: "/api/connections", changed: durable && persisted.status === "committed",
      state: rememberCodexToggle(false, restored.success ? "absent" : "unsafe", join(getCodexHome(), "config.toml")),
      desiredEnabled: enabled,
      message: restored.success
        ? `Codex restored to its native path; the proxy is still serving other clients. ${OCX_NATIVE_REPLAY_RECOVERY_NOTE}`
        : `Codex intent saved, but restoring the native path did not complete: ${restored.message}`,
      ...(restored.success
        ? (durable ? {} : { reason: "not_durable" })
        : { reason: "restore_incomplete" }),
      artifacts: restored.artifacts,
    } satisfies NativeToggleEnvelope);
  })();
  try {
    return await codexToggleFlight;
  } finally {
    codexToggleFlight = null;
  }
}

async function handleGrokToggle(ctx: NativeDecisionContext): Promise<Response> {
  const { req, config, deps } = ctx;
  /*
   * The guard stands BEFORE the first await, or two concurrent PUTs could both
   * pass it while their bodies are still parsing — the race the guard exists
   * to close.
   */
  if (grokToggleFlight) {
    return refusal(409, "grok", "config_busy",
      "Another Grok change is already in flight. Nothing was written — try again in a moment.");
  }
  grokToggleFlight = (async (): Promise<Response> => {
    let body: { enabled?: unknown };
    try {
      body = await readManagementJsonObject(req);
    } catch (error) {
      rethrowManagementBodyTooLarge(error);
      return jsonResponse({ error: "invalid JSON body" }, 400);
    }
    if (typeof body.enabled !== "boolean") {
      return jsonResponse({ error: "enabled must be a boolean" }, 400);
    }
    const enabled = body.enabled;

    /*
     * The inspector runs BEFORE either delegate, in BOTH directions (012 §In
     * PUT it is the authoritative preflight): an ambiguous fence never reaches
     * the code path that would misreport it, and the refusal is identical
     * whichever direction the user was heading, because the reason is the same.
     */
    const seen = inspectGrokConfig();
    if (seen.kind === "not_installed") return refusal(404, "grok", "not_installed", NOT_INSTALLED_MESSAGE);
    if (seen.kind === "orphaned_marker") return refusal(409, "grok", "orphaned_marker", ORPHANED_MARKER_MESSAGE);
    if (seen.kind === "unreadable") return refusal(500, "grok", "write_failed", UNREADABLE_GROK_MESSAGE);

    /*
     * Persist the DECISION before touching the fence.
     *
     * This route shipped without it, which is the whole bug: stripping the fence
     * records nothing, so the next `ocx start` calls syncGrokConfig
     * unconditionally and writes it straight back. The switch worked and lasted
     * exactly one restart.
     *
     * Intent first, artifacts second, for the same reason as the Codex route: a
     * process that dies between them leaves a decision the next start can act
     * on, where the other order leaves artifacts the next start undoes.
     */
    const { setGrokIntegrationEnabled } = await import("../../codex/desired-state");
    let decisionResult!: ReturnType<typeof setGrokIntegrationEnabled>;
    /*
     * `missing` does NOT block the toggle here.
     *
     * A config file that does not exist yet is a normal state for someone who
     * has never saved settings, and refusing their switch because of it would
     * make the button dead for exactly the users least able to diagnose why.
     * The fence change is still worth performing and still reports honestly;
     * what they lose is durability across a restart, which is what the reason
     * on the envelope says. `conflict` and `invalid` are different: another
     * writer won, or the file is malformed and must not be overwritten.
     */
    const decisionRefusal = await commitNativeDecision(ctx, "grok", enabled, () => {
      decisionResult = setGrokIntegrationEnabled(enabled);
      if (!decisionResult.ok && decisionResult.reason !== "missing") {
        return refusal(
          decisionResult.retryable ? 409 : 500,
          "grok",
          decisionResult.retryable ? "config_busy" : "write_failed",
          decisionResult.message,
        );
      }
      return decisionResult.ok;
    });
    if (decisionRefusal) return decisionRefusal;
    const persisted = decisionResult;
    const durable = persisted.ok;
    const desiredEnabled = durable ? loadConfig().clientIntegrations?.grok !== false : enabled;

    if (!enabled) {
      /*
       * Disable only: a strip is a SHARED teardown — it must not run under a
       * service installed from another home (audit r1 #5). Enable is not
       * gated: writing our own fence tears nothing down.
       */
      const owned = assertNativeTeardownOwned();
      if (!owned.ok) return postCommitRefusal(409, "grok", "home_mismatch", owned.message, { desiredEnabled });

      const result = stripGrokConfig();
      if (result.skippedReason === "no-grok-home") {
        return postCommitRefusal(404, "grok", "not_installed", NOT_INSTALLED_MESSAGE, { desiredEnabled });
      }
      if (result.skippedReason === "orphaned-marker" || !result.ok) {
        // Orphaned can still arrive between the preflight and the strip; the
        // writer refuses it correctly and we map the refusal, never a retry lie.
        return result.skippedReason === "orphaned-marker"
          ? postCommitRefusal(409, "grok", "orphaned_marker", ORPHANED_MARKER_MESSAGE, { desiredEnabled })
          : postCommitRefusal(500, "grok", "write_failed", result.message, { desiredEnabled });
      }
      // The writer's own read IS the last read within this synchronous
      // operation (012 Rev 3 N4): strip removed the fence, so absent.
      return jsonResponse({
        ok: true, clientId: "grok", changed: result.changed,
        state: "absent",
        desiredEnabled,
        message: result.changed
          ? "Grok integration disabled — the opencodex block was removed. Re-enabling regenerates it from the current model list."
          : "Grok integration is already off",
      } satisfies NativeToggleEnvelope);
    }

    /*
     * Enable. The fence must name the host/port the RUNNING process bound, not
     * what config.json last recorded (Rev 3 N1; runGrokApplyFlight pattern):
     * a stale config.hostname picks the wrong loopback policy branch entirely.
     */
    const runtime = (deps.readRuntimePort ?? readRuntimePort)(process.pid);
    const port = deps.liveListenPort?.() ?? runtime?.port ?? managementInferencePort(ctx);
    const hostname = runtime?.hostname ?? config.hostname;

    /*
     * The catalog fetch is the ONLY await between check and write. Whatever
     * the file looked like before it means nothing after it — so the recheck
     * below runs after the fetch and immediately before the writer, which is
     * synchronous from entry (012 §One preflight is not enough).
     */
    const fetchModels = deps.fetchAllModels ?? defaultFetchAllModels;
    let projection: ReturnType<typeof projectGrokCatalog>;
    try {
      const allRouted = await fetchModels(config);
      projection = projectGrokCatalog(allRouted, config);
    } catch (error) {
      // A catalog failure must never write an empty fence (syncGrokConfig
      // guards this; the route inherits the rule).
      return postCommitRefusal(500, "grok", "write_failed",
        grokSwitch(durable, `The model catalog is unavailable, so the Grok config was not changed (${error instanceof Error ? error.message : String(error)}). Try again once provider discovery recovers.`), { desiredEnabled });
    }

    const recheck = inspectGrokConfig();
    if (recheck.kind === "not_installed") return postCommitRefusal(404, "grok", "not_installed", NOT_INSTALLED_MESSAGE, { desiredEnabled });
    if (recheck.kind === "orphaned_marker") return postCommitRefusal(409, "grok", "orphaned_marker", ORPHANED_MARKER_MESSAGE, { desiredEnabled });
    if (recheck.kind === "unreadable") return postCommitRefusal(500, "grok", "write_failed", grokSwitch(durable, UNCHANGED_GROK_MESSAGE), { desiredEnabled });

    const inject = deps.injectGrokConfig ?? injectGrokConfig;
    const result = inject(port, projection.models, {
      ...(hostname !== undefined ? { hostname } : {}),
      // The FULL list plus the exclusion set, never a pre-filtered list: the
      // writer allocates aliases over everything, so a model's alias never
      // depends on its neighbours' switches.
      excluded: new Set(config.grokExcludedModels ?? []),
      // Visibility filters decide what to emit, not whether an owned pre-fence table is still
      // current. Otherwise a hidden model is mistaken for retired state and survives outside.
      catalogModelIds: projection.catalogModelIds,
      disabledProviderNamespaces: projection.disabledProviderNamespaces,
      comboPublicModelIds: projection.comboPublicModelIds,
    });

    if (result.skippedReason === "non-loopback") {
      /*
       * The non-loopback branch reports its own strip only through `changed`,
       * so a strip that REFUSED and a strip that found nothing are
       * indistinguishable in the result. EXHAUSTIVE post-inspection decides —
       * the reported state is whatever the LAST read observed, never what the
       * operation intended (audit r9).
       */
      const after = inspectGrokConfig();
      switch (after.kind) {
        case "orphaned_marker":
          return postCommitRefusal(409, "grok", "orphaned_marker", ORPHANED_MARKER_MESSAGE, { desiredEnabled });
        case "present":
          // A well-formed fence arrived from elsewhere between the strip and
          // this read (`ocx ensure`, another proxy, a hand edit). It is not
          // ours to remove under a policy that just declined to write one,
          // and calling it `absent` would contradict the read.
          return jsonResponse({
            ok: true, clientId: "grok", changed: result.changed,
            state: "current", reason: "non_loopback_superseded",
            desiredEnabled,
            message: "opencodex is bound to a non-loopback address, so this request did not write a block — but a well-formed opencodex block is present in the Grok config, written by something else. The card shows what is on disk.",
          } satisfies NativeToggleEnvelope);
        case "not_installed":
          return postCommitRefusal(404, "grok", "not_installed", NOT_INSTALLED_MESSAGE, { desiredEnabled });
        case "unreadable":
          return postCommitRefusal(500, "grok", "write_failed", grokSwitch(durable, UNCHANGED_GROK_MESSAGE), { desiredEnabled });
        case "absent":
          return jsonResponse({
            ok: true, clientId: "grok", changed: result.changed,
            state: "absent", reason: "non_loopback_removed",
            desiredEnabled,
            message: "opencodex is bound to a non-loopback address, so Grok cannot be auto-registered. The previously generated block was removed because it pointed at a loopback address that no longer serves.",
          } satisfies NativeToggleEnvelope);
        default: {
          // A future fifth GrokInspection kind must fail to COMPILE, not fall
          // through to a success-looking answer (C-gate nit).
          const exhaustive: never = after;
          throw new Error(`unhandled Grok inspection kind: ${JSON.stringify(exhaustive)}`);
        }
      }
    }

    if (result.skippedReason === "no-grok-home") {
      return postCommitRefusal(404, "grok", "not_installed", NOT_INSTALLED_MESSAGE, { desiredEnabled });
    }
    if (result.skippedReason === "orphaned-marker") {
      return postCommitRefusal(409, "grok", "orphaned_marker", ORPHANED_MARKER_MESSAGE, { desiredEnabled });
    }
    if (!result.ok) {
      return postCommitRefusal(500, "grok", "write_failed", result.message, { desiredEnabled });
    }
    return jsonResponse({
      ok: true, clientId: "grok", changed: result.changed,
      state: "current",
      desiredEnabled,
      message: result.changed ? "Grok integration enabled — the opencodex block was regenerated from the current model list." : "Grok integration is already on",
    } satisfies NativeToggleEnvelope);
  })();
  try {
    return await grokToggleFlight;
  } finally {
    grokToggleFlight = null;
  }
}

export function firstPartyRefusalMessage(
  reason: "intercept_disabled" | "ca_unavailable" | "busy" | "unreadable" | "foreign_env" | "client_writers_disabled",
  path: string,
): string {
  switch (reason) {
    case "intercept_disabled":
      return "First-party mode needs the Claude intercept proxy, which is off in this configuration (claudeCode.intercept.enabled / client role). Use gateway mode instead.";
    case "client_writers_disabled":
      return desktopApplyStoppedMessage();
    case "ca_unavailable":
      return `The local intercept certificate could not be created (${path}).`;
    case "busy":
      return `Another OpenCodex process is writing the Claude Code settings (${path}), so they were not changed. Retry shortly.`;
    case "unreadable":
      return `Claude Code settings could not be parsed (${path}), so they were not changed.`;
    case "foreign_env":
      return `Claude Code settings already set HTTPS_PROXY or NODE_EXTRA_CA_CERTS to a value opencodex does not own (${path}); remove them first or use gateway mode.`;
  }
}

/** The same after the switch was saved. */
function savedButRefused(reason: Parameters<typeof firstPartyRefusalMessage>[0], path: string): string {
  return `The switch was saved, but it is not in effect yet. ${firstPartyRefusalMessage(reason, path)}`;
}

/** One line for a toggle message about picker mode after a first-party enable. */
function pickerStateNote(picker: DesktopPickerStatus): string {
  if (picker.reason === "active" || picker.reason === "restart_required") {
    return "Picker mode is on: fully quit and reopen Claude Desktop to see OpenCodex models in the Code tab.";
  }
  if (picker.reason === "trust_pending" || picker.reason === "trust_declined") {
    return `Picker mode is waiting for certificate trust: run ${picker.hint ?? "ocx claude desktop picker trust"}.`;
  }
  return `Picker mode is off (${picker.reason}).`;
}

/** Empty unless turning picker mode off left something behind. */
function pickerCleanupNote(picker: DesktopPickerStatus): string {
  return picker.residual?.length
    ? `Picker mode cleanup is incomplete (${picker.residual.join(", ")}); run ocx claude desktop picker off.`
    : "";
}

/** Record which Desktop mode is applied; `false` when the config file could not be updated. */
async function persistDesktopModeMarker(config: ManagementContext["config"], desktopMode: ClaudeDesktopMode): Promise<boolean> {
  try {
    return await settleConfigRoot(configRoot(), () => {
      const outcome = mutatePersistedConfig(persisted => {
      const result = recordClaudeDesktopMode(persisted, desktopMode);
      return { changed: result.changed, value: structuredClone(persisted.claudeCode) };
      });
      if (outcome.status === "unavailable") return false;
    adoptPersistedClaudeCode(config, outcome.value);
    // Pin the committed leaf: an unarmed baseline can otherwise retain a stale live mode.
    recordClaudeDesktopMode(config, desktopMode);
      return true;
    });
  } catch {
    return false;
  }
}

let claudeDesktopToggleFlight: Promise<Response> | null = null;

async function handleClaudeDesktopToggle(ctx: NativeDecisionContext): Promise<Response> {
  if (claudeDesktopToggleFlight) {
    return refusal(409, "claude-desktop", "config_busy",
      "Another Claude Desktop change is already in flight. Nothing was written — try again in a moment.");
  }
  let committedDesiredEnabled: boolean | undefined;
  claudeDesktopToggleFlight = (async (): Promise<Response> => {
    let body: { enabled?: unknown };
    try {
      body = await readManagementJsonObject(ctx.req);
    } catch (error) {
      rethrowManagementBodyTooLarge(error);
      return jsonResponse({ error: "invalid JSON body" }, 400);
    }
    if (typeof body.enabled !== "boolean") return jsonResponse({ error: "enabled must be a boolean" }, 400);

    const { setIntegrationEnabled } = await import("../../codex/desired-state");
    const enabled = body.enabled;
    const decisionRefusal = await commitNativeDecision(ctx, "claude-desktop", enabled, () => {
      const result = setIntegrationEnabled("claude-desktop", enabled);
      if (result.ok) {
        committedDesiredEnabled = enabled;
        mirrorDesiredEnabledOntoSnapshot(ctx.config, "claude-desktop", enabled);
      }
      return result.ok ? true : refusal(result.retryable ? 409 : 500, "claude-desktop", result.retryable ? "config_busy" : "write_failed", result.message);
    });
    if (decisionRefusal) return decisionRefusal;
    const desiredEnabled = loadConfig().clientIntegrations?.["claude-desktop"] !== false;
    committedDesiredEnabled = desiredEnabled;
    const current = loadConfig();
    const fingerprint = current.claudeCode?.desktopProfile?.appliedFingerprint ?? null;

    if (!body.enabled) {
      // Picker mode goes first: stop terminating claude.ai, drop its profile and trust.
      return await runPickerTransition(current, async ops => {
        const pickerOff = await ops.disableLocked({ persist: false });
        const firstPartyRemoved = await removeDesktopFirstPartySettled(loadConfig);
        if (!firstPartyRemoved.ok) {
          const busy = firstPartyRemoved.reason === "busy";
          return postCommitRefusal(409, "claude-desktop", "write_failed", [busy
            ? `The switch was saved, but another OpenCodex process is writing the Claude Code settings (${firstPartyRemoved.path}); the first-party proxy env was left in place. Retry shortly.`
            : `The switch was saved, but the Claude Code settings could not be read (${firstPartyRemoved.path}); the first-party proxy env was left in place.`,
            pickerCleanupNote(pickerOff)].filter(Boolean).join(" "), { desiredEnabled });
        }
        const removed = await settleConfigRoot(configRoot(), () => (ctx.deps.removeDesktop3pStandardPivot ?? removeDesktop3pStandardPivot)({ appliedFingerprint: readConfigForAdmittedMutation().claudeCode?.desktopProfile?.appliedFingerprint ?? null }));
        if (removed.kind === "cleanup_incomplete") {
          return postCommitRefusal(500, "claude-desktop", "cleanup_incomplete",
            "Claude Desktop now points at standard mode, but credential cleanup is incomplete.",
            { desiredEnabled, residualPaths: removed.residualPaths ?? [] });
        }
        if (!removed.ok) {
          return postCommitRefusal(409, "claude-desktop", removed.reason === "metadata_unreadable" ? "metadata_unreadable" : "write_failed",
            "Claude Desktop configuration could not be changed safely.", { desiredEnabled });
        }
        const changed = removed.changed || firstPartyRemoved.changed;
        return jsonResponse({
          ok: true, clientId: "claude-desktop", changed, state: "absent", desiredEnabled,
          message: [
            changed ? "Claude Desktop integration disabled." : "Claude Desktop integration is already off.",
            firstPartyRemoved.retainedFor === "cli" ? "Shared first-party settings remain for Claude Code CLI." : "",
            pickerCleanupNote(pickerOff),
          ].filter(Boolean).join(" "),
        } satisfies NativeToggleEnvelope);
      });
    }

    if (resolveClaudeDesktopApplyMode(current, observeClaudeDesktopMode(current)) === "first-party") {
      const startRefusal = interceptStartRefusal(ctx);
      if (startRefusal) return startRefusal;
      const started = await ensureManagementClaudeIntercept(ctx);
      if (!started.ok) return jsonResponse({ ...started, code: started.reason }, 409);
      const { claudeInterceptProxyPort } = await import("../../claude/intercept/runtime");
      const configured = claudeInterceptProxyPort(current, current.port ?? 10100);
      if (started.state.proxyPort !== configured) return jsonResponse({ ok: false, code: "port_mismatch", bound: started.state.proxyPort, configured }, 409);
      // The whole switch runs under the picker lock, in today's order: env first, then gateway cleanup.
      return await runPickerTransition(current, async ops => {
        let rollback!: ReturnType<typeof captureDesktopFirstPartyRollback>;
        const applied = await withFirstPartySecretsSettled(getConfigDir(), () => {
          const fresh = readConfigForAdmittedMutation(); rollback = captureDesktopFirstPartyRollback(fresh); return applyDesktopFirstParty(fresh);
        });
        if (!applied.ok) {
          const reason = applied.reason === "foreign_env" || applied.reason === "intercept_disabled" ? applied.reason : "write_failed";
          return postCommitRefusal(applied.reason === "unreadable" || applied.reason === "ca_unavailable" ? 500 : 409, "claude-desktop", reason,
            savedButRefused(applied.reason, applied.path), { desiredEnabled: loadConfig().clientIntegrations?.["claude-desktop"] !== false, ...(applied.diagnostic ? { diagnostic: applied.diagnostic } : {}) });
        }
        let gatewayRemoved = false, modeCommitted = false;
        try {
        const library = inspectDesktop3pConfigLibrary({ appliedFingerprint: fingerprint });
        if (library.kind === "gateway_ours" || library.kind === "gateway_drifted") {
          let removed: ReturnType<typeof removeDesktop3pStandardPivot>;
          try { removed = await settleConfigRoot(configRoot(), () => (ctx.deps.removeDesktop3pStandardPivot ?? removeDesktop3pStandardPivot)({ appliedFingerprint: readConfigForAdmittedMutation().claudeCode?.desktopProfile?.appliedFingerprint ?? null, replaceWhileEnabled: true })); }
          catch (error) {
            removed = { ok: false, changed: false, kind: "write_failed", libraryPath: library.libraryPath,
              reason: error instanceof WindowsSecretAclSettleTimeoutError ? "acl_settlement_timeout" : "desktop_mutation_failed" };
          }
          if (!removed.ok && !removed.changed && applied.changed && !await rollbackDesktopFirstPartySettled(getConfigDir(), rollback).catch(() => false)) {
            return postCommitRefusal(500, "claude-desktop", "write_failed",
              "Gateway cleanup and first-party settings rollback did not complete.", { desiredEnabled });
          }
          const partialModeWarning = !removed.ok && removed.changed && !await persistDesktopModeMarker(ctx.config, "first-party")
            ? " First-party is active but its mode marker was not saved." : "";
          if (removed.kind === "cleanup_incomplete") {
            return postCommitRefusal(500, "claude-desktop", "cleanup_incomplete",
              "Claude Desktop now points at standard mode, but gateway credential cleanup is incomplete; the first-party connection remains active." + partialModeWarning,
              { desiredEnabled, residualPaths: removed.residualPaths ?? [] });
          }
          if (!removed.ok) {
            return postCommitRefusal(409, "claude-desktop", removed.reason === "metadata_unreadable" ? "metadata_unreadable" : "write_failed",
              "The gateway profile could not be removed safely; the mode switch is incomplete." + partialModeWarning, { desiredEnabled });
          }
          gatewayRemoved = removed.changed;
        }
        const modeSaved = await persistDesktopModeMarker(ctx.config, "first-party");
        modeCommitted = modeSaved;
        const changed = applied.changed || gatewayRemoved;
        // Picker mode is on by default in first-party; only a committed mode turns it on.
        const picker = modeSaved && pickerPreferenceOn(loadConfig())
          ? await ops.enableLocked({ persist: false, context: "server" })
          : null;
        return jsonResponse({
          ok: true, clientId: "claude-desktop", changed, state: "current", desiredEnabled,
          ...(!modeSaved ? { reason: "first_party_mode_unsaved" } : {}),
          message: [
            changed
              ? "Claude Desktop integration enabled (first-party). Fully quit and reopen Claude Desktop."
              : "Claude Desktop integration is already on.",
            FIRST_PARTY_ACCOUNT_RISK.message,
            picker ? pickerStateNote(picker) : "",
            modeSaved ? "" : "The first-party mode marker could not be saved to config; status may report the mode as unsaved.",
          ].filter(Boolean).join(" "),
        } satisfies NativeToggleEnvelope);
        } catch {
          const retained = gatewayRemoved || modeCommitted;
          const restored = retained || !applied.changed || await rollbackDesktopFirstPartySettled(getConfigDir(), rollback).catch(() => false);
          return postCommitRefusal(500, "claude-desktop", "write_failed",
            retained ? "First-party settings were applied; follow-up did not complete."
              : restored ? "First-party settings were rolled back; Desktop enable intent remains saved." : "first-party settings rollback did not complete",
            { desiredEnabled });
        }
      });
    }

    const fetchModels = ctx.deps.fetchAllModels ?? defaultFetchAllModels;
    try {
      const fetched = await fetchModels(current);
      return await runPickerTransition(current, async ops => {
        let latest = loadConfig();
        const latestDesiredEnabled = latest.clientIntegrations?.["claude-desktop"] !== false;
        if (!latestDesiredEnabled) {
          return postCommitRefusal(409, "claude-desktop", "desired_state_changed",
            "Claude Desktop enable was cancelled because the desired state changed to off.", { desiredEnabled: latestDesiredEnabled });
        }
        const stopped = (picker?: DesktopPickerStatus) => postCommitRefusal(409, "claude-desktop", "write_failed", desktopApplyStoppedMessage(picker),
          { desiredEnabled: loadConfig().clientIntegrations?.["claude-desktop"] !== false });
        // Before the picker goes: with the gateway refused, first-party would be left without it.
        if (clientWriteRefusal() !== null) return stopped();
        // Picker mode belongs to first-party: stop terminating claude.ai before the gateway lands.
        const pickerOff = await ops.disableLocked({ persist: false });
        let writtenProfile: NonNullable<ManagementContext["config"]["claudeCode"]>["desktopProfile"];
        const result = await settleConfigRoot(configRoot(), () => {
          latest = readConfigForAdmittedMutation();
          if (latest.clientIntegrations?.["claude-desktop"] === false) return null;
          writtenProfile = latest.claudeCode?.desktopProfile;
          const routed = filterCatalogVisibleModels(fetched, latest).map(model => ({ provider: model.provider, id: model.id, contextWindow: model.contextWindow }));
          const runtime = (ctx.deps.readRuntimePort ?? readRuntimePort)(process.pid);
          return (ctx.deps.writeDesktop3pConfig ?? writeDesktop3pConfig)(runtime?.port ?? latest.port,
            [...desktopVisibleNativeSlugs(latest)], routed, latest.apiKeys?.[0]?.key, "static", writtenProfile, nativeContextLimits(latest));
        });
        if (result === null) return postCommitRefusal(409, "claude-desktop", "desired_state_changed", "Desktop enable was cancelled because desired state changed to off.", { desiredEnabled: false });
        if (result.reason === "client_writers_disabled") return stopped(pickerOff);
        if (!result.written) return postCommitRefusal(500, "claude-desktop", "write_failed", "Claude Desktop apply failed.", { desiredEnabled: latestDesiredEnabled });
        const committed = await settleConfigRoot(configRoot(), () => persistCommittedDesktopGateway(ctx.config, writtenProfile, result.fingerprint)).catch(() => {
          return { ok: false, reason: "unavailable" } as const;
        });
        const stateWarning = committed.ok ? "" : " The committed gateway mode/profile state was not saved.";
        const removed = await removeDesktopFirstPartySettled(loadConfig);
        if (!removed.ok) return postCommitRefusal(removed.reason === "busy" ? 409 : 500, "claude-desktop", "write_failed", (removed.reason === "busy"
          ? "Gateway applied, but another OpenCodex process is writing the Claude Code settings, so the first-party settings are still there. Retry shortly."
          : "Gateway applied, but first-party settings cleanup did not complete.") + stateWarning, { desiredEnabled: latestDesiredEnabled });
        return jsonResponse({
          ok: true, clientId: "claude-desktop", changed: true, state: "current", desiredEnabled: latestDesiredEnabled,
          ...(!committed.ok ? { reason: "gateway_state_unsaved" } : {}),
          message: [
            "Claude Desktop integration enabled.",
            stateWarning,
            removed.retainedFor === "cli" ? "Shared first-party settings remain for Claude Code CLI." : "",
            pickerCleanupNote(pickerOff),
          ].filter(Boolean).join(" "),
        } satisfies NativeToggleEnvelope);
      });
    } catch {
      return postCommitRefusal(500, "claude-desktop", "write_failed", "Claude Desktop apply failed.", { desiredEnabled });
    }
  })();
  try {
    return await claudeDesktopToggleFlight;
  } catch (error) {
    if (committedDesiredEnabled !== undefined) {
      return postCommitRefusal(500, "claude-desktop", "write_failed",
        error instanceof WindowsSecretAclSettleTimeoutError
          ? "Claude Desktop intent was saved, but configuration cleanup or apply did not complete because config-directory ACL settlement timed out."
          : "Claude Desktop intent was saved, but configuration cleanup or apply did not complete.",
        { desiredEnabled: committedDesiredEnabled,
          ...(error instanceof WindowsSecretAclSettleTimeoutError && resolveClaudeDesktopApplyMode(ctx.config, observeClaudeDesktopMode(ctx.config)) === "first-party"
            ? { diagnostic: { stage: "ca", cause: "ETIMEDOUT" } as const } : {}) });
    }
    if (!(error instanceof WindowsSecretAclSettleTimeoutError)) throw error;
    if (resolveClaudeDesktopApplyMode(ctx.config, observeClaudeDesktopMode(ctx.config)) === "first-party") {
      return jsonResponse({ error: "native integration change failed", code: "native_integration_failed", clientId: "claude-desktop",
        reason: "write_failed", message: "Config-directory ACL settlement timed out. Nothing was written.",
        diagnostic: { stage: "ca", cause: "ETIMEDOUT" } }, 500);
    }
    return refusal(500, "claude-desktop", "write_failed", "Config-directory ACL settlement timed out. Nothing was written.");
  } finally {
    claudeDesktopToggleFlight = null;
  }
}

function persistedIntentConfig(snapshot: ManagementContext["config"]): ManagementContext["config"] {
  // Only the per-client intent is refreshed; every other field keeps the snapshot the
  // rest of this request already reasons about.
  try {
    // No config file means no persisted intent: loadConfig would return defaults, which
    // must not override the in-memory intent this request carries.
    if (!existsSync(getConfigPath())) return snapshot;
    return { ...snapshot, clientIntegrations: loadConfig().clientIntegrations };
  } catch {
    return snapshot;
  }
}

async function handleNativeIntegrationRoutesUnlocked(ctx: NativeDecisionContext): Promise<Response | null> {
  const { req, url, config, deps } = ctx;

  if (url.pathname === "/api/native-integrations" && req.method === "GET") {
    const codexConfigPath = join(getCodexHome(), "config.toml");
    // The Codex, Grok and Claude Desktop toggles persist intent independently of the
    // server's startup config snapshot. Read that intent once so the next dashboard
    // refresh reflects a completed PUT; fall back to the snapshot if the file is unreadable.
    const persisted = persistedIntentConfig(config);
    return jsonResponse({
      clients: [claudeStatus(config, getConfigPath()), grokStatus(persisted), codexStatus(persisted, codexConfigPath), desktopStatus(persisted)]
        .map(publicNativeStatus),
    } satisfies NativeStatusListEnvelope);
  }

  if (url.pathname === "/api/native-integrations/claude" && req.method === "PUT") {
    let body: { enabled?: unknown };
    try {
      body = await readManagementJsonBody(req);
    } catch (error) {
      rethrowManagementBodyTooLarge(error);
      return jsonResponse({ error: "invalid JSON body" }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.enabled !== "boolean") {
      return jsonResponse({ error: "enabled must be a boolean" }, 400);
    }

    const enabled = body.enabled;
    // The switch itself does not touch settings.json, but it is what a person has to finish an interrupted write to it.
    const settleSettings = async (): Promise<"config_busy" | "metadata_unreadable" | null> => {
      if (claudeSettingsChangeRecorded(claudeConfigDir())) await claudeSettingsFree(claudeConfigDir());
      const settled = settleInterruptedClaudeSettings(claudeConfigDir());
      return settled.ok ? null : settled.reason === "busy" ? "config_busy" : "metadata_unreadable";
    };
    // Switching on goes on to write settings.json. Refused before the choice is saved, a retry still does all of it.
    const unsettled = enabled ? await settleSettings() : null;
    if (unsettled) return refusal(409, "claude", unsettled, "An interrupted write to the Claude Code settings.json could not be finished. Nothing was changed.");
    let changed = false;
    const decisionRefusal = await commitNativeDecision(ctx, "claude", enabled, () => {
      changed = claudeCodeEnabled(config) !== enabled;
      if (!changed) return true;

      /*
       * Same block writer as PUT /api/claude-code: it stamps the migration sentinel.
       * Toggling Claude ON is one of the two ways a block gets CREATED, so without the
       * sentinel the next startServer would silently convert a user's Auto auth mode into
       * a sticky manual subscription — a failure that surfaces nowhere near this route.
       */
      // Kept so a failed save leaves the shared in-memory config matching disk: otherwise a
      // retry on the same object would read the unsaved value, take the repeated-OFF branch
      // and prune agents while the persisted integration is still on.
      const previousBlock = config.claudeCode === undefined ? undefined : structuredClone(config.claudeCode);
      commitClaudeCodeBlock(config, { ...(config.claudeCode ?? {}), enabled });

      /*
       * `deps.` first: ManagementApiDeps carries this seam so route tests with an
       * in-memory fixture cannot overwrite the developer's real OPENCODEX_HOME.
       */
      const persist = deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode;
      try {
        persist(config);
      } catch (error) {
        // A published write already put the new value on disk; only an unpublished one rolls back.
        if (!(error instanceof ConfigWritePublishedError)) {
          if (previousBlock === undefined) delete config.claudeCode;
          else config.claudeCode = previousBlock;
        }
        throw error;
      }
      return true;
    });
    if (decisionRefusal) return decisionRefusal;
    /*
     * The generated ~/.claude/agents/ocx-*.md definitions route through this proxy; a
     * native Claude Code session that still loads them after OFF follows their
     * placeholder model (issue #7968). Prune them now instead of waiting for a later
     * launch or startup sync; the disabled reconcile removes only marker-owned regular
     * files and needs no model discovery. ON keeps its existing launch/startup sync.
     * Repeated OFF also prunes definitions left by older versions.
     */
    if (!enabled) {
      await ctx.syncClaudeAgentDefsBestEffort?.();
      const unfinished = await settleSettings();
      if (unfinished) return postCommitRefusal(409, "claude", "write_failed",
        "The choice was saved, but the interrupted write to the Claude Code settings.json could not be finished.", { desiredEnabled: false });
    }
    // First-party mode is wanted and settings.json does not have it, for example because its write was interrupted.
    const settingsMissing = enabled && clientWriteRefusal() === null && claudeSafetyState(config) === "stale";
    // The switch is saved either way. A caller has to see when Claude Code's settings do not follow it.
    const outcome = (done: string): Pick<NativeToggleEnvelope, "state" | "message" | "reason"> => {
      const state = claudeSafetyState(config);
      return !enabled || state === "current" ? { state, message: done }
        : { state, message: `${done}, but Claude Code's settings.json does not have the first-party proxy settings`, reason: "apply_incomplete" };
    };
    if (!changed && !settingsMissing) {
      return jsonResponse({
        ok: true, clientId: "claude", changed: false, desiredEnabled: enabled,
        ...outcome(enabled ? "Claude inbound is already on" : "Claude inbound is already off"),
      } satisfies NativeToggleEnvelope);
    }

    let interceptReason = enabled && interceptStartRefusal(ctx) ? "intercept_start_forbidden" : null;
    let reapplied = false;
    if (enabled && !interceptReason) {
      const started = await ensureManagementClaudeIntercept(ctx);
      if (!started.ok) interceptReason = started.reason;
      else if (settingsMissing) {
        const { claudeInterceptProxyPort } = await import("../../claude/intercept/runtime");
        if (started.state.proxyPort !== claudeInterceptProxyPort(config, config.port ?? 10100)) interceptReason = "port_mismatch";
        else {
          // First-party mode can have been switched off while this waited. Then there is nothing to write back.
          const { afterClaudeModeChange } = await import("../../claude/mode-change-queue");
          const written = await afterClaudeModeChange(() => withFirstPartySecretsSettled(getConfigDir(), () =>
            claudeCodeEnabled(config) && config.claudeCode?.cliFirstParty === true ? applyDesktopFirstParty(config) : null));
          reapplied = written?.ok === true && written.changed;
          if (written && !written.ok) {
            return postCommitRefusal(written.reason === "unreadable" || written.reason === "ca_unavailable" ? 500 : 409, "claude",
              "write_failed", savedButRefused(written.reason, written.path),
              { desiredEnabled: true, ...(written.diagnostic ? { diagnostic: written.diagnostic } : {}) });
          }
        }
      }
    }

    return jsonResponse({
      ok: true, clientId: "claude", changed: changed || reapplied,
      desiredEnabled: enabled,
      ...outcome(enabled ? "Claude inbound enabled" : "Claude inbound disabled"),
      interceptReason,
    } satisfies NativeToggleEnvelope);
  }

  if (url.pathname === "/api/native-integrations/grok" && req.method === "PUT") {
    return handleGrokToggle(ctx);
  }

  if (url.pathname === "/api/native-integrations/codex" && req.method === "PUT") {
    return handleCodexToggle(ctx);
  }

  if (url.pathname === "/api/native-integrations/claude-desktop" && req.method === "PUT") {
    return handleClaudeDesktopToggle(ctx);
  }

  return null;
}

export async function handleNativeIntegrationRoutes(ctx: ManagementContext): Promise<Response | null> {
  if (ctx.req.method !== "PUT" || !/^\/api\/native-integrations\/(claude|claude-desktop|codex|grok)$/.test(ctx.url.pathname)) {
    return handleNativeIntegrationRoutesUnlocked(ctx);
  }
  if (ctx.config.runtimeRole === "client") return jsonResponse({ error: "Route decisions are owned by the Home", code: "link_child_read_only" }, 403);
  const decisionProgress: { desiredEnabled?: boolean } = {};
  try { return await settleConfigRoot(configRoot(), () => withLinkApply(() => handleNativeIntegrationRoutesUnlocked({ ...ctx, decisionProgress }))); }
  catch (error) {
    const clientId = ctx.url.pathname.split("/").at(-1) as NativeIntegrationClientId;
    if (decisionProgress.desiredEnabled !== undefined) {
      const busy = error instanceof LinkApplyBusyError || (isConfigLockError(error) && isConfigMutationContention(error));
      const firstPartyTimeout = error instanceof WindowsSecretAclSettleTimeoutError && clientId === "claude-desktop"
        && resolveClaudeDesktopApplyMode(ctx.config, observeClaudeDesktopMode(ctx.config)) === "first-party";
      return postCommitRefusal(busy ? 409 : 500, clientId, "write_failed",
        "The native decision was saved, but applying it did not complete. Repair configuration storage if needed, then retry the same switch to reconcile and apply it.",
        { desiredEnabled: decisionProgress.desiredEnabled,
          diagnostic: firstPartyTimeout ? { stage: "ca", cause: "ETIMEDOUT" } : configFailureDiagnostic(error) });
    }
    if (error instanceof LinkApplyBusyError || (isConfigLockError(error) && isConfigMutationContention(error))) return refusal(409, clientId, "config_busy", "Another Home apply or config mutation is running. Nothing was written; retry in a moment.");
    if (isConfigLockError(error)) return refusal(500, clientId, "write_failed",
      "Configuration storage is unavailable. Inspect and repair it before retrying.", { diagnostic: configFailureDiagnostic(error) });
    if (error instanceof WindowsSecretAclSettleTimeoutError) {
      const clientId = ctx.url.pathname.split("/").at(-1) as NativeIntegrationClientId;
      const firstParty = clientId === "claude-desktop" && resolveClaudeDesktopApplyMode(ctx.config, observeClaudeDesktopMode(ctx.config)) === "first-party";
      return refusal(500, clientId, "write_failed", "Config ACL settlement timed out. Nothing was written; retry after it settles.",
        firstParty ? { diagnostic: { stage: "ca", cause: "ETIMEDOUT" } } : {});
    }
    throw error;
  }
}
