import { isConfigWriteRefusal } from "../../config/write-refusal";
import { assertPersistedConfigNotNewer, readConfigForAdmittedMutation, throwNewerVersionRefusal } from "../../config/persisted-mutation";
import { mirrorDesiredEnabledOntoSnapshot, persistDesktopModeField, persistDesktopProfileField } from "./claude-desktop-config-writers";
import { getConfigDir as configRoot, withConfigDirHardeningSettled as settleConfigRoot } from "../../config/paths";
import { WindowsSecretAclSettleTimeoutError } from "../../lib/windows-secret-acl";
import { ensureManagementClaudeIntercept, interceptStartRefusal, interceptStatus } from "./claude-intercept-routes";
import { clientWriteRefusal, desktopApplyStoppedMessage } from "../../features/kill-switches";
import { persistCommittedDesktopGateway } from "../../claude/desktop-gateway-state";
import { catalogModelSlug, filterCatalogVisibleModels, invalidateCodexModelsCache, nativeContextLimits, nativeModelRows, uniqueCatalogModelsForPublicList } from "../../codex/catalog";
import {
  adoptPersistedClaudeCode,
  DEFAULT_SUBAGENT_MODELS,
  codexAutoStartEnabled,
  deleteConfigTopLevelKey,
  hasOwnProvider,
  isValidProviderName,
  loadConfig,
  multiAgentGuidanceEnabled,
  mutatePersistedConfig,
  providerBaseUrlConfigError,
  providerHeadersConfigError,
  saveConfigPreservingClaudeCode,
  subagentDefaultSyncEffective,
  validateConfigCandidate,
} from "../../config";

import { isAllowedRequestOrigin, jsonResponse, providerManagementConfigError, publicProviderBaseUrl, safeConfigDTO } from "../auth-cors";
import { isPlainRecord, parseDebugLogQuery, tokPerSecondResult, unavailableCostReason, costResult, requestLogDto, stripRegistryOnlyStaticHeaders, fetchInitializedModels as fetchAllModels, fetchGrokCandidateModels, buildClaudeDesktopState } from "./shared";
import { readManagementJsonBody, readOptionalManagementJsonBody, rethrowManagementBodyTooLarge, readManagementJsonObject, isJsonObject } from "./body";
import { managementInferencePort, type ManagementContext } from "./context";
import type { DesktopPickerOps } from "../../claude/desktop-picker";

import { GROK_APPLY_JOIN_MS, grokApplyEncoder, grokApplyFlight, grokApplyHighWaterBytes, grokApplyTestHooks, runGrokApplyFlight, injectionModelOptions, applyDesktopBestEffort, GrokApplyBusyError, injectionModelView } from "./agent-settings-routes-support";



async function applyDesktopFirstParty(ctx: ManagementContext, progress: DesktopApplyProgress) {
  const { config, deps, syncClaudeAgentDefsBestEffort } = ctx;
  const { applyDesktopFirstParty, withFirstPartySecretsSettled, captureDesktopFirstPartyRollback, rollbackDesktopFirstPartySettled } = await import("../../claude/desktop-first-party");
  const { pickerPreferenceOn, pickerStatusFor, runPickerTransition } = await import("./claude-desktop-picker-routes");
        const refusal = interceptStartRefusal(ctx);
        if (refusal) return refusal;
        const started = await ensureManagementClaudeIntercept(ctx);
        if (!started.ok) return jsonResponse({ ...started, code: started.reason }, 409);
        const { claudeInterceptProxyPort } = await import("../../claude/intercept/runtime");
        const configured = claudeInterceptProxyPort(config, config.port ?? 10100);
        if (started.state.proxyPort !== configured) return jsonResponse({ ok: false, code: "port_mismatch", bound: started.state.proxyPort, configured }, 409);
        const { setHomeIntegrationEnabled } = await import("../../routing/home-route-capture");
        const desired = await withFirstPartySecretsSettled(configRoot(), () => {
          const result = setHomeIntegrationEnabled("claude-desktop", true);
          if (result.ok) mirrorDesiredEnabledOntoSnapshot(config, "claude-desktop", true);
          return result;
        });
        if (!desired.ok) assertPersistedConfigNotNewer();
        if (!desired.ok) return "path" in desired ? jsonResponse({ ...desired, code: desired.reason }, 500)
          : jsonResponse({ error: desired.message }, desired.retryable ? 409 : 500);
        progress.committedIntent = true;
        const { inspectDesktop3pConfigLibrary, removeDesktop3pStandardPivot } = await import("../../claude/desktop-3p");
        const { getConfigDir } = await import("../../config/paths");
        const firstPartyRefusalResponse = async (failed: Extract<Awaited<ReturnType<typeof applyDesktopFirstParty>>, { ok: false }>) => {
          const { firstPartyRefusalMessage } = await import("./native-integration-routes");
          return jsonResponse({
            error: firstPartyRefusalMessage(failed.reason, failed.path),
            code: "claude_desktop_first_party_refused", reason: failed.reason, path: failed.path,
            ...(failed.diagnostic ? { diagnostic: failed.diagnostic } : {}),
          }, failed.reason === "foreign_env" || failed.reason === "intercept_disabled" || failed.reason === "client_writers_disabled" || failed.reason === "busy" ? 409 : 500);
        };
        const gatewayRemovalFailure = async (
          removed: ReturnType<typeof removeDesktop3pStandardPivot>,
          applied: Extract<Awaited<ReturnType<typeof applyDesktopFirstParty>>, { ok: true }>,
          rollback: ReturnType<typeof captureDesktopFirstPartyRollback>,
        ) => {
          const restored = removed.changed || !applied.changed || await rollbackDesktopFirstPartySettled(getConfigDir(), rollback).catch(() => false);
          if (!removed.changed && restored && applied.changed) progress.appliedMode = undefined;
          const modeSaved = !removed.changed || (await persistDesktopModeField(config, "first-party")).ok;
          const warning = [restored ? "" : "first-party settings rollback did not complete",
            modeSaved ? "" : "first-party is active but its mode marker was not saved"].filter(Boolean).join("; ");
          return jsonResponse({
            error: removed.kind === "cleanup_incomplete"
              ? "Claude Desktop now points at standard mode, but gateway credential cleanup is incomplete; the first-party connection remains active."
              : !restored ? "The gateway profile could not be removed and first-party settings rollback did not complete; the mode switch is incomplete."
              : "The gateway profile could not be removed safely, so first-party mode was not applied.",
            code: "claude_desktop_gateway_removal_failed",
            desiredEnabled: true, saved: removed.changed && modeSaved, applied: removed.changed || !restored || !applied.changed,
            ...(warning ? { warning } : {}), reason: removed.reason ?? removed.kind,
            ...(removed.residualPaths ? { residualPaths: removed.residualPaths } : {}),
          }, removed.kind === "cleanup_incomplete" ? 500 : 409);
        };
        return await runPickerTransition(config, async ops => {
          let rollback!: ReturnType<typeof captureDesktopFirstPartyRollback>;
          const applied = await withFirstPartySecretsSettled(getConfigDir(), () => { rollback = captureDesktopFirstPartyRollback(config); return applyDesktopFirstParty(config); });
          if (!applied.ok) return firstPartyRefusalResponse(applied);
          progress.appliedMode = "first-party"; progress.appliedPath = applied.path;
          let gatewayRemoved = false;
          try {
            const appliedFingerprint = config.claudeCode?.desktopProfile?.appliedFingerprint ?? null;
            const library = inspectDesktop3pConfigLibrary({ appliedFingerprint });
            if (library.kind === "gateway_ours" || library.kind === "gateway_drifted") {
              let removed: ReturnType<typeof removeDesktop3pStandardPivot>;
              try { removed = await settleConfigRoot(configRoot(), () => (deps.removeDesktop3pStandardPivot ?? removeDesktop3pStandardPivot)({ appliedFingerprint: readConfigForAdmittedMutation().claudeCode?.desktopProfile?.appliedFingerprint ?? null, replaceWhileEnabled: true })); }
              catch (error) {
                removed = { ok: false, changed: false, kind: "write_failed", libraryPath: library.libraryPath,
                  reason: error instanceof WindowsSecretAclSettleTimeoutError ? "acl_settlement_timeout" : "desktop_mutation_failed" };
              }
              if (!removed.ok) return gatewayRemovalFailure(removed, applied, rollback);
              gatewayRemoved = removed.changed;
            }
            const modeSaved = await persistDesktopModeField(config, "first-party");
            progress.modeCommitted = modeSaved.ok;
            const { firstPartyAccountRisk } = await import("../../claude/desktop-risk");
            const picker = modeSaved.ok && pickerPreferenceOn(loadConfig())
              ? await ops.enableLocked({ persist: false, context: "server" }) : await pickerStatusFor(loadConfig());
            if (modeSaved.ok) await syncClaudeAgentDefsBestEffort();
            return jsonResponse({
              ok: true, mode: "first-party", saved: modeSaved.ok, applied: true,
              changed: applied.changed || gatewayRemoved, gatewayRemoved, path: applied.path,
              proxyPort: applied.proxyPort, caCertPath: applied.env.NODE_EXTRA_CA_CERTS,
              riskWarning: firstPartyAccountRisk(), picker,
              ...(modeSaved.ok ? {} : { warning: `First-party env was applied, but the mode marker was not saved (${modeSaved.reason}).` }),
            });
          } catch {
            const retained = gatewayRemoved || progress.modeCommitted;
            const restored = retained || !applied.changed || await rollbackDesktopFirstPartySettled(getConfigDir(), rollback).catch(() => false);
            return jsonResponse({ error: "First-party mode follow-up did not complete", code: "claude_desktop_gateway_removal_failed",
              desiredEnabled: true, saved: progress.modeCommitted, applied: retained || !restored || !applied.changed,
              warning: retained ? "First-party settings remain applied."
                : restored ? "First-party settings were rolled back; Desktop enable intent remains saved." : "first-party settings rollback did not complete" }, 500);
          }
        });
}


async function applyDesktopGateway(ctx: ManagementContext, progress: DesktopApplyProgress, mode: "static" | "hybrid" | "discovery", profileOverride: Parameters<typeof buildClaudeDesktopState>[1]) {
  const { config, deps } = ctx;
  const { removeDesktopFirstPartySettled } = await import("../../claude/desktop-first-party");
      const { claudeDesktopIntegrationEnabled } = await import("../../codex/desired-state");
      const { setHomeIntegrationEnabled } = await import("../../routing/home-route-capture");
      const desired = await settleConfigRoot(configRoot(), () => {
          const result = setHomeIntegrationEnabled("claude-desktop", true);
          if (result.ok) mirrorDesiredEnabledOntoSnapshot(config, "claude-desktop", true);
          return result;
        });
      if (!desired.ok) assertPersistedConfigNotNewer();
      if (!desired.ok) return jsonResponse({ error: desired.message }, desired.retryable ? 409 : 500);
      progress.committedIntent = true;
      const expectedProfile = structuredClone(loadConfig().claudeCode?.desktopProfile);
      const state = await buildClaudeDesktopState(config, profileOverride);
      const profileSaved = await persistDesktopProfileField(config, state.profile, expectedProfile);
      if (!profileSaved.ok) {
        return jsonResponse({
          error: `Claude Desktop profile could not be saved (${profileSaved.reason}); nothing was applied.`,
          saved: false,
          applied: false,
          desiredEnabled: true,
        }, profileSaved.reason === "conflict" ? 409 : 500);
      }
      progress.savedProfile = true;
      const { writeDesktop3pConfig } = await import("../../claude/desktop-3p");
      const { desktopVisibleNativeSlugs } = await import("../../codex/catalog");
      const routed = state.models
        .filter(model => model.available && !model.route.startsWith("native/"))
        .map(model => {
          const slash = model.route.indexOf("/");
          return { provider: model.route.slice(0, slash), id: model.route.slice(slash + 1), contextWindow: model.contextWindow };
        });
      const stopped = (ops: DesktopPickerOps, picker?: Awaited<ReturnType<DesktopPickerOps["disableLocked"]>>) => ({ response: jsonResponse({
        error: desktopApplyStoppedMessage(picker), code: "client_writers_disabled", retryable: false,
        desiredEnabled: claudeDesktopIntegrationEnabled(loadConfig()), saved: true, applied: false, ...(picker ? { picker } : {}) }, 409) });
      const writeGatewayConfig = async (ops: DesktopPickerOps) => {
        if (clientWriteRefusal() !== null) return stopped(ops);
        const pickerOff = await ops.disableLocked({ persist: false });
        progress.pickerDisabled = true;
        let latest = loadConfig();
        await Promise.resolve();
        await Promise.resolve();
        const result = await settleConfigRoot(configRoot(), () => {
          latest = readConfigForAdmittedMutation();
          if (!claudeDesktopIntegrationEnabled(latest) || JSON.stringify(latest.claudeCode?.desktopProfile) !== JSON.stringify(state.profile)) return null;
          return (deps.writeDesktop3pConfig ?? writeDesktop3pConfig)(
            managementInferencePort({ config: latest, deps }),
            [...desktopVisibleNativeSlugs(latest)], routed, latest.apiKeys?.[0]?.key,
            mode, state.profile, nativeContextLimits(latest),
          );
        });
        if (result === null) return { response: jsonResponse({ error: "Desktop configuration changed during apply", code: "config_changed", saved: true, applied: false }, 409) };
        if (result.reason === "client_writers_disabled") return stopped(ops, pickerOff);
        if (!result.written) return { response: jsonResponse({ error: result.reason ?? "Claude Desktop apply failed", saved: true, path: result.path }, 500) };
        return { pickerOff, result };
      };
      const finishGatewayConfig = async (written: { pickerOff: Awaited<ReturnType<DesktopPickerOps["disableLocked"]>>; result: Awaited<ReturnType<typeof writeDesktop3pConfig>> }) => {
        const { pickerOff, result } = written;
        progress.appliedMode = "gateway";
        progress.appliedPath = result.path;
        const committed = await settleConfigRoot(configRoot(), () => persistCommittedDesktopGateway(config, state.profile, result.fingerprint)).catch(() => {
          return { ok: false, reason: "unavailable" } as const;
        });
        progress.modeCommitted = committed.ok;
        const modeWarning = committed.ok ? undefined : `Gateway applied, but its mode/profile state was not saved (${committed.reason}).`;
        const firstPartyRemoved = await removeDesktopFirstPartySettled(loadConfig);
        if (!firstPartyRemoved.ok) return { response: jsonResponse({
          error: `Claude Code first-party settings cleanup did not complete (${firstPartyRemoved.path}); the gateway was applied.`,
          code: "claude_desktop_first_party_refused", reason: firstPartyRemoved.reason,
          applied: true, saved: committed.ok, mode: "gateway", path: result.path,
          ...(modeWarning ? { warning: modeWarning } : {}),
        }, firstPartyRemoved.reason === "busy" ? 409 : 500) };
        return { result, committed, modeWarning, pickerOff, firstPartyRemoved };
      };
      const { runPickerTransition } = await import("./claude-desktop-picker-routes");
      const outcome = await runPickerTransition(config, async ops => {
        let latest = loadConfig();
        if (!claudeDesktopIntegrationEnabled(latest)) return { response: jsonResponse({
          error: "Claude Desktop apply was cancelled because the desired state changed to off.",
          code: "claude_desktop_apply_skipped", reason: "desired_state_changed",
          desiredEnabled: false, saved: true, applied: false,
        }, 409) };
        const written = await writeGatewayConfig(ops);
        if ("response" in written) return written;
        return finishGatewayConfig(written);
      });
      if (outcome.response) return outcome.response;
      const { result, committed, modeWarning, pickerOff, firstPartyRemoved } = outcome as Exclude<typeof outcome, { response: Response }>;
      const { claudeDesktopPolicyWarning, getCachedClaudeDesktopPolicy } = await import("../../claude/desktop-policy");
      const policyState = deps.probeClaudeDesktopPolicy
        ? await deps.probeClaudeDesktopPolicy({ platform: deps.platform ?? process.platform })
        : await getCachedClaudeDesktopPolicy({ platform: deps.platform ?? process.platform });
      const policyWarning = claudeDesktopPolicyWarning(policyState);
      const pickerWarning = pickerOff.residual?.length
        ? `Picker mode cleanup is incomplete (${pickerOff.residual.join(", ")}); run ocx claude desktop picker off.`
        : undefined;
      const warning = [modeWarning, policyWarning, pickerWarning,
        firstPartyRemoved.retainedFor === "cli"
          ? "Shared first-party settings remain for Claude Code CLI." : undefined].filter(Boolean).join(" ");
      return jsonResponse({
        ok: true,
        mode: "gateway",
        saved: committed.ok,
        applied: true,
        path: result.path,
        fingerprint: result.fingerprint,
        policyState,
        ...(warning ? { warning } : {}),
      });
}

type DesktopApplyProgress = {
  committedIntent: boolean;
  savedProfile: boolean;
  pickerDisabled: boolean;
  appliedMode: "first-party" | "gateway" | undefined;
  appliedPath: string;
  modeCommitted: boolean;
};

export async function handleDesktopApplyRoute(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config } = ctx;
  if (url.pathname !== "/api/claude-desktop/apply" || req.method !== "POST") return null;
  const progress: DesktopApplyProgress = {
    committedIntent: false, savedProfile: false, pickerDisabled: false,
    appliedMode: undefined, appliedPath: "", modeCommitted: false,
  };
  try {
    let mode: "static" | "hybrid" | "discovery" = "static";
    let parsed: unknown;
    try {
      parsed = await readOptionalManagementJsonBody(req);
    } catch (error) {
      rethrowManagementBodyTooLarge(error);
      return jsonResponse({ error: "invalid JSON body" }, 400);
    }
    if (parsed !== null && !isJsonObject(parsed)) return jsonResponse({ error: "body must be an object" }, 400);
    const { resolveClaudeDesktopApplyMode, observeClaudeDesktopMode } = await import("../../claude/desktop-first-party");
    const requested = parsed?.mode;
    let desktopMode: "first-party" | "gateway" = resolveClaudeDesktopApplyMode(config, observeClaudeDesktopMode(config));
    if (requested !== undefined) {
      if (requested === "static" || requested === "hybrid" || requested === "discovery") {
        mode = requested;
        desktopMode = "gateway";
      } else if (requested === "gateway" || requested === "first-party") desktopMode = requested;
      else return jsonResponse({ error: "mode must be first-party, gateway, static, hybrid, or discovery" }, 400);
    }
    let profileOverride: Parameters<typeof buildClaudeDesktopState>[1];
    if (parsed?.profile !== undefined) {
      const { parseDesktopProfile } = await import("../../claude/desktop-profile");
      try {
        profileOverride = parseDesktopProfile(parsed.profile);
      } catch (error) {
        return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400);
      }
    }
    const off = clientWriteRefusal();
    if (off) return jsonResponse({ error: off, code: "client_writers_disabled", retryable: false }, 409);
    if (desktopMode === "first-party") return await applyDesktopFirstParty(ctx, progress);
    return await applyDesktopGateway(ctx, progress, mode, profileOverride);
  } catch (error) {
    rethrowManagementBodyTooLarge(error);
    if (!progress.committedIntent && isConfigWriteRefusal(error)) throw error;
    if (progress.committedIntent || error instanceof WindowsSecretAclSettleTimeoutError) return jsonResponse({
      error: error instanceof WindowsSecretAclSettleTimeoutError ? "Config-directory ACL settlement timed out" : "Desktop apply did not complete", code: "write_failed",
      ...(error instanceof WindowsSecretAclSettleTimeoutError ? { diagnostic: { stage: "ca", cause: "ETIMEDOUT" } } : {}),
      ...(progress.committedIntent ? { desiredEnabled: true, saved: progress.appliedMode ? progress.modeCommitted : progress.savedProfile, applied: progress.appliedMode !== undefined,
        ...(progress.appliedMode ? { mode: progress.appliedMode, path: progress.appliedPath } : {}),
        warning: `Desktop enable intent${progress.savedProfile ? " and profile were" : " was"} saved; Desktop ${progress.appliedMode ? "was applied but follow-up did not complete" : "was not applied"}.${progress.pickerDisabled ? " Picker disable was already attempted." : ""}` } : {}),
    }, 500);
    return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400);
  }
}
