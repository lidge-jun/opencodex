import { desktopAppliedLabelsStale, inspectDesktop3pConfigLibrary } from "../../claude/desktop-3p";
import { resolveClaudeDesktopApplyMode, inspectDesktopFirstParty, observeClaudeDesktopMode } from "../../claude/desktop-first-party";
import { getDesktopHealth } from "../../claude/desktop-health";
import { claudeDesktopPolicyHealth, getCachedClaudeDesktopPolicy } from "../../claude/desktop-policy";
import { claudeDesktopIntegrationEnabled } from "../../codex/desired-state";
import { getClaudeInterceptState } from "../../claude/intercept/runtime";
import { DESKTOP_PICKER_ID_SUGGESTIONS, readInterceptBindings } from "../../claude/intercept/model-bindings";
import { jsonResponse } from "../auth-cors";
import type { ManagementContext } from "./context";
import { interceptStatus } from "./claude-intercept-routes";

async function inspectDesktopStatus(ctx: ManagementContext) {
  const { config, deps } = ctx;
  const persisted = (await import("../../config")).loadConfig();
  const savedFingerprint = persisted.claudeCode?.desktopProfile?.appliedFingerprint ?? null;
  const observed = inspectDesktop3pConfigLibrary({ appliedFingerprint: savedFingerprint });
  const desiredEnabled = claudeDesktopIntegrationEnabled(persisted);
  const gatewayApplied = observed.kind === "gateway_ours" || observed.kind === "gateway_drifted";
  const mode = gatewayApplied ? "gateway" : resolveClaudeDesktopApplyMode(persisted, observeClaudeDesktopMode(persisted));
  const intercept = (deps.getClaudeInterceptState ?? getClaudeInterceptState)();
  const firstPartySeen = inspectDesktopFirstParty(persisted, {}, intercept?.proxyPort);
  const proxyPort = intercept?.proxyPort ?? firstPartySeen.proxyPort;
  const firstParty = {
    settingsState: firstPartySeen.settings.kind,
    applied: firstPartySeen.applied,
    stale: firstPartySeen.stale,
    interceptEnabled: firstPartySeen.interceptEnabled,
    interceptRunning: intercept !== null,
    ...interceptStatus(ctx),
    proxyPort: proxyPort ?? 0,
    ...(proxyPort === null ? { interceptReason: "disabled" } : {}),
    caCertPath: firstPartySeen.caCertPath,
    modelBindings: readInterceptBindings(config.claudeCode),
    pickerSuggestions: [...DESKTOP_PICKER_ID_SUGGESTIONS],
    picker: await (await import("./claude-desktop-picker-routes")).pickerStatusFor(persisted),
  };
  const appliedModels = gatewayApplied
    ? (await import("../../claude/desktop-model-visibility")).readAppliedDesktopModels(observed.selectedProfilePath)
    : null;
  const applied = mode === "first-party" ? firstPartySeen.applied : gatewayApplied;
  const stale = desiredEnabled && (mode === "first-party"
    ? firstPartySeen.stale
    : observed.kind === "gateway_drifted" || desktopAppliedLabelsStale(persisted, appliedModels));
  const policyState = deps.probeClaudeDesktopPolicy
    ? await deps.probeClaudeDesktopPolicy({ platform: deps.platform ?? process.platform })
    : await getCachedClaudeDesktopPolicy({ platform: deps.platform ?? process.platform });
  const policy = claudeDesktopPolicyHealth(mode === "first-party" ? "absent" : policyState);
  const health = { ...getDesktopHealth(), ok: policy.ok, status: policy.status, policy };
  return {
    persisted,
    observed,
    desiredEnabled,
    gatewayApplied,
    mode,
    firstPartySeen,
    firstParty,
    appliedModels,
    applied,
    stale,
    policy,
    health,
  };
}

async function desktopStatusResponse(snapshot: Awaited<ReturnType<typeof inspectDesktopStatus>>) {
  const {
    persisted, observed, desiredEnabled, gatewayApplied, mode, firstPartySeen,
    firstParty, appliedModels, applied, stale, policy, health,
  } = snapshot;
  const policyConflict = desiredEnabled && !policy.ok;
  const firstPartyResidue = mode === "gateway" && (firstPartySeen.applied || firstPartySeen.stale);
  const baseDrift = desiredEnabled
    ? !applied || stale || firstPartyResidue
    : applied || gatewayApplied || firstPartySeen.applied || firstPartySeen.stale || observed.kind === "unsafe";
  const driftReason = policyConflict
    ? policy.state === "present" ? "managed_policy_present" : "managed_policy_unknown"
    : desiredEnabled
      ? !applied ? "desired_on_not_current" : stale ? "profile_drift" : firstPartyResidue ? "first_party_residue" : null
      : gatewayApplied ? "desired_off_gateway_selected" : firstPartySeen.applied || firstPartySeen.stale ? "desired_off_first_party_env" : null;
  return jsonResponse({
    desiredEnabled,
    mode,
    riskWarning: mode === "first-party" || firstPartySeen.applied || firstPartySeen.stale
      ? (await import("../../claude/desktop-risk")).firstPartyAccountRisk()
      : null,
    firstParty,
    installed: observed.kind !== "not_installed",
    observedKind: observed.kind,
    applied,
    appliedAt: persisted.claudeCode?.desktopProfile?.appliedAt ?? null,
    savedFingerprint: persisted.claudeCode?.desktopProfile?.appliedFingerprint ?? null,
    onDiskFingerprint: observed.fingerprint ?? null,
    configPath: observed.selectedProfilePath,
    appliedModels,
    stale,
    activeProfile: observed.ownedProfileActive,
    drift: baseDrift || policyConflict,
    driftReason,
    health,
  });
}

export async function handleDesktopStatusRoute(ctx: ManagementContext): Promise<Response> {
  try {
    return await desktopStatusResponse(await inspectDesktopStatus(ctx));
  } catch (error) {
    return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400);
  }
}
