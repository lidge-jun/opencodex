import { isConfigWriteRefusal } from "../../config/write-refusal";
import { clientRouteVisible, filterClientVisibleModels, readCliModelVisibility } from "../../config/client-model-visibility";

import { prepareClaudeCodePatch } from "./claude-code-settings-patch";

import { assertPersistedConfigNotNewer, readConfigForAdmittedMutation, throwNewerVersionRefusal } from "../../config/persisted-mutation";

import { getConfigDir as configRoot, withConfigDirHardeningSettled as settleConfigRoot } from "../../config/paths";
import { WindowsSecretAclSettleTimeoutError } from "../../lib/windows-secret-acl";
import { ensureManagementClaudeIntercept, interceptStartRefusal, interceptStatus } from "./claude-intercept-routes";




import { captureHomeRouteDefaultsBeforeHomeSwitch } from "../../routing/home-route-capture";






import { catalogModelSlug, filterCatalogVisibleModels, invalidateCodexModelsCache, nativeContextLimits, nativeModelRows, uniqueCatalogModelsForPublicList } from "../../codex/catalog";





import { captureConfigTopLevelRollback, parsedConfigRebaseDeletionKeys, projectConfigRebaseProvenance } from "../../config/rebase-provenance";
import { ConfigWritePublishedError } from "../../config/persist-unlocked";
import { anthropicSidecarPatchError } from "../../config/schema/anthropic-account-pool";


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






import { hasRoutedSlug, routedSlug, slugEquals } from "../../providers/slug-codec";
















import type { OcxConfig, OcxCustomModel, OcxProviderConfig } from "../../types";
import {
  visionCandidateRows,
  visionDescriberIsProvablyBlind,
  visionDescriberRejection,
} from "./vision-sidecar-options";
import {
  webSearchCandidateRows,
  webSearchModelIsRejected,
  webSearchModelRejection,
  sidecarAnthropicPoolOptions,
  sidecarSettingsAfterPatch,
  sidecarOptionsAuth,
  type WebSearchBackend,
} from "./web-search-sidecar-options";

import { inheritedAnthropicInstance } from "../../sidecar/auth";



import { isAllowedRequestOrigin, jsonResponse, providerManagementConfigError, publicProviderBaseUrl, safeConfigDTO } from "../auth-cors";
import { applySystemEnvToggle } from "../system-env";

import { readManagementJsonBody, readOptionalManagementJsonBody, rethrowManagementBodyTooLarge, readManagementJsonObject, isJsonObject } from "./body";
import { managementInferencePort, type ManagementContext } from "./context";

import { dispatchManagementRoute } from "./route-dispatcher";
import { handleClaudeCodeReadRoute } from "./agent-claude-code-read-route";
import { GROK_APPLY_JOIN_MS, grokApplyEncoder, grokApplyFlight, grokApplyHighWaterBytes, grokApplyTestHooks, runGrokApplyFlight, injectionModelOptions, applyDesktopBestEffort, GrokApplyBusyError, injectionModelView } from "./agent-settings-routes-support";

async function handleAgentsettingsroutesRoute0(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const autoApplyDesktopBestEffort = () => applyDesktopBestEffort(ctx);
if (url.pathname === "/api/claude-code/model-defaults" && (req.method === "GET" || req.method === "POST")) {
    const { previewClaudeModelDefaults, applyClaudeModelDefaults, ModelDefaultsRecoveryError } = await import("../../claude/model-default-settings");
    try {
      if (req.method === "GET") return jsonResponse(previewClaudeModelDefaults(config.claudeCode?.tierModels));
      let body: unknown;
      try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 ||
          !("fingerprint" in body) || typeof body.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(body.fingerprint)) {
        return jsonResponse({ error: "fingerprint is required" }, 400);
      }
      // Fresh admission after the body await: a nested Claude home shares the config-root ACL flight.
      const fingerprint = body.fingerprint;
      const { withConfigDirHardeningSettled } = await import("../../config/paths"), { claudeConfigDir } = await import("../../claude/auth-detect");
      return jsonResponse(await withConfigDirHardeningSettled(claudeConfigDir(), () => applyClaudeModelDefaults(config.claudeCode?.tierModels, fingerprint)));
    } catch (error) {
      rethrowManagementBodyTooLarge(error);
      if (error instanceof ModelDefaultsRecoveryError) return jsonResponse({ error: error.message, code: error.message, backupPath: error.backupPath }, 500);
      const code = error instanceof Error && error.message === "settings_changed" ? "settings_changed" : "settings_unavailable";
      return jsonResponse({ error: code, code }, code === "settings_changed" ? 409 : 500);
    }
  }
  return null;
}

async function handleAgentsettingsroutesRoute1(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const autoApplyDesktopBestEffort = () => applyDesktopBestEffort(ctx);
if (url.pathname.startsWith("/api/claude-code/first-party/")) return (await import("./claude-first-party-preview-routes")).handleClaudeFirstPartyPreviewRoute(ctx);
  return null;
}

async function handleAgentsettingsroutesRoute2(ctx: ManagementContext): Promise<Response | null> {
  return handleClaudeCodeReadRoute(ctx);
}



type ClaudeCodeUpdateBody = {
  enabled?: unknown; cliFirstParty?: unknown; authMode?: unknown; model?: unknown; smallFastModel?: unknown;
  modelMap?: unknown; classifierModel?: unknown; classifierFallbacks?: unknown; classifierStage1?: unknown;
  classifierEffort?: unknown; classifierStage1Effort?: unknown; systemEnv?: unknown; fastMode?: unknown;
  maxContextTokens?: unknown; alwaysEnableEffort?: unknown; tierModels?: unknown; tierModelEdits?: unknown;
  autoContext?: unknown; autoCompactWindow?: unknown; contextAccounting?: unknown; blockedSkills?: unknown;
  injectAgents?: unknown; nativePassthrough?: unknown; webSearchSidecar?: unknown; visionSidecar?: unknown;
  [key: string]: unknown;
};
type ClaudeFirstPartyBound = { proxyPort: number } | null;
type ClaudeFirstPartyPrepared = { bound: ClaudeFirstPartyBound; restoreSettings?: () => boolean };

type FirstPartyMutation =
  | { refusal: { error: string; code: "disabled" | "port_mismatch"; bound?: number; configured?: number } }
  | { claudeCode: OcxConfig["claudeCode"]; previous: { present: boolean; value: boolean };
      pinnedMode: "first-party" | "gateway" | undefined; retainedAmbiguous: boolean };

async function prepareClaudeFirstPartyChange(ctx: ManagementContext, body: ClaudeCodeUpdateBody): Promise<ClaudeFirstPartyPrepared | Response> {
  const { config, deps } = ctx;
  const { claudeInterceptEnabled, claudeInterceptProxyPort, getClaudeInterceptState } = await import("../../claude/intercept/runtime");
  const { captureDesktopFirstPartyRollback, inspectDesktopFirstParty } = await import("../../claude/desktop-first-party");
  let bound: ClaudeFirstPartyBound = (deps.getClaudeInterceptState ?? getClaudeInterceptState)();
  if (body.cliFirstParty) {
    const startRefusal = interceptStartRefusal(ctx);
    if (startRefusal) return startRefusal;
    const started = await ensureManagementClaudeIntercept(ctx);
    if (!started.ok) return jsonResponse({ ...started, code: started.reason }, 409);
    bound = started.state;
    const targetPort = claudeInterceptProxyPort(config, config.port ?? 10100);
    if (targetPort !== bound.proxyPort) return jsonResponse({
      error: `Claude intercept port mismatch (configured ${targetPort}, bound ${bound.proxyPort})`,
      code: "port_mismatch", bound: bound.proxyPort, configured: targetPort,
    }, 409);
    let inspection: ReturnType<typeof inspectDesktopFirstParty>["settings"];
    try { inspection = inspectDesktopFirstParty(config).settings; }
    catch { return jsonResponse({ error: "Claude settings are unreadable", code: "unreadable" }, 500); }
    if (inspection.kind === "foreign") return jsonResponse({ error: "Claude settings env is foreign", code: "foreign_env" }, 409);
    if (inspection.kind === "unreadable") return jsonResponse({ error: "Claude settings are unreadable", code: "unreadable" }, 500);
  }
  let restoreSettings: (() => boolean) | undefined;
  try {
    if (body.cliFirstParty) restoreSettings = captureDesktopFirstPartyRollback(config);
  } catch {
    return jsonResponse({ error: "Claude settings are unreadable", code: "unreadable" }, 500);
  }
  return { bound, restoreSettings };
}

async function persistClaudeFirstPartyChange(ctx: ManagementContext, body: ClaudeCodeUpdateBody, bound: ClaudeFirstPartyBound) {
  const { config, deps } = ctx;
  const { claudeInterceptEnabled, claudeInterceptProxyPort } = await import("../../claude/intercept/runtime");
  const { claudeFirstPartyTransition } = await import("../../claude/first-party-transition");
  const { commitClaudeCodeBlock } = await import("../../claude/claude-code-block");
  let outcome: ReturnType<typeof mutatePersistedConfig<FirstPartyMutation>>;
  try {
    outcome = await settleConfigRoot(configRoot(), () => {
      const next = mutatePersistedConfig<FirstPartyMutation>(persisted => {
        if (body.cliFirstParty) {
          const persistedPort = claudeInterceptProxyPort(persisted, persisted.port ?? 10100);
          if (persistedPort === null || !claudeInterceptEnabled(persisted)) return { changed: false, value: {
            refusal: { error: "Claude intercept is disabled", code: "disabled" as const } } };
          if (bound === null || persistedPort !== bound.proxyPort) return { changed: false, value: {
            refusal: { error: `Claude intercept port mismatch (configured ${persistedPort}, bound ${bound?.proxyPort ?? "none"})`,
              code: "port_mismatch" as const, bound: bound?.proxyPort, configured: persistedPort } } };
        }
        const { nextBlock, previous, pinnedMode, retainedAmbiguous } = claudeFirstPartyTransition(persisted, body.cliFirstParty === true);
        commitClaudeCodeBlock(persisted, nextBlock);
        return { changed: true, value: { claudeCode: structuredClone(persisted.claudeCode), previous, pinnedMode, retainedAmbiguous } };
      });
      if (next.status !== "unavailable" && !("refusal" in next.value)) {
        const committed = next.value;
        adoptPersistedClaudeCode(config, committed.claudeCode);
        const live = { ...(config.claudeCode ?? {}) };
        if (body.cliFirstParty) live.cliFirstParty = true; else delete live.cliFirstParty;
        if (committed.pinnedMode) live.desktopMode = committed.pinnedMode;
        config.claudeCode = live;
      }
      return next;
    });
  } catch (error) {
    if (isConfigWriteRefusal(error)) throw error;
    return jsonResponse({ error: "Could not save Claude settings", code: "write_failed",
      ...(error instanceof WindowsSecretAclSettleTimeoutError ? { diagnostic: { stage: "ca", cause: "ETIMEDOUT" } } : {}) }, 500);
  }
  throwNewerVersionRefusal(outcome);
  if (outcome.status === "unavailable") return jsonResponse({ error: "Could not save Claude settings", code: "write_failed" }, 500);
  const committed = outcome.value;
  if ("refusal" in committed) return jsonResponse(committed.refusal, 409);
  return committed;
}

async function rollbackClaudeFirstPartyChange(
  ctx: ManagementContext,
  committed: Extract<FirstPartyMutation, { claudeCode: OcxConfig["claudeCode"] }>,
  getConfigDir: () => string,
  restoreSettings: (() => boolean) | undefined,
  result: { reason?: string } | undefined,
) {
  const { config } = ctx;
  let settingsRestored = true;
  try {
    settingsRestored = result?.reason === "ca_unavailable" || result?.reason === "busy"
      || await (await import("../../claude/desktop-first-party")).rollbackDesktopFirstPartySettled(getConfigDir(), () => restoreSettings?.() ?? false);
  } catch {
    settingsRestored = false;
  }
  let rollback: ReturnType<typeof mutatePersistedConfig<OcxConfig["claudeCode"]>>;
  try {
    rollback = await settleConfigRoot(configRoot(), () => mutatePersistedConfig(persisted => {
      const block = { ...(persisted.claudeCode ?? {}) };
      if (block.cliFirstParty === true) {
        if (committed.previous.present) block.cliFirstParty = committed.previous.value;
        else delete block.cliFirstParty;
      }
      if (committed.pinnedMode && block.desktopMode === committed.pinnedMode) delete block.desktopMode;
      persisted.claudeCode = block;
      return { changed: true, value: structuredClone(block) };
    }));
  } catch {
    return { settingsRestored, response: jsonResponse({ error: "Claude settings rollback failed", code: "write_failed", cliFirstParty: true,
      warnings: ["settings_rollback_incomplete"] }, 500) };
  }
  if (rollback.status === "unavailable") return { settingsRestored, response: jsonResponse({ error: "Claude settings rollback failed", code: "write_failed", cliFirstParty: true,
    warnings: ["settings_rollback_incomplete"] }, 500) };
  adoptPersistedClaudeCode(config, rollback.value);
  return { settingsRestored };
}

async function reconcileClaudeFirstPartyChange(
  ctx: ManagementContext,
  body: ClaudeCodeUpdateBody,
  prepared: ClaudeFirstPartyPrepared,
  committed: Extract<FirstPartyMutation, { claudeCode: OcxConfig["claudeCode"] }>,
): Promise<Response> {
  const { config, deps } = ctx;
  const { captureDesktopFirstPartyRollback, observeClaudeDesktopMode, withFirstPartySecretsSettled } = await import("../../claude/desktop-first-party");
  const { firstPartyDesired, readFirstPartyProxyStatus, reconcileClaudeFirstPartySettings } = await import("../../claude/first-party-settings");
  const { getConfigDir } = await import("../../config/paths");
  let restoreSettings = prepared.restoreSettings;
  let result: ReturnType<typeof reconcileClaudeFirstPartySettings> | undefined;
  try {
    result = await withFirstPartySecretsSettled(getConfigDir(), () => {
      if (body.cliFirstParty) restoreSettings = captureDesktopFirstPartyRollback(config);
      return (deps.reconcileClaudeFirstPartySettings ?? reconcileClaudeFirstPartySettings)(config,
        firstPartyDesired(config, observeClaudeDesktopMode(config)));
    });
  } catch (error) {
    void error;
  }
  if (!result?.ok) {
    const rollback = body.cliFirstParty
      ? await rollbackClaudeFirstPartyChange(ctx, committed, getConfigDir, restoreSettings, result)
      : { settingsRestored: true };
    if ("response" in rollback && rollback.response) return rollback.response;
    const code = result?.reason ?? "write_failed";
    return jsonResponse({ error: "Claude first-party reconciliation failed", code,
      ...(result?.diagnostic ? { diagnostic: result.diagnostic } : {}),
      ...(!body.cliFirstParty && (code === "unreadable" || code === "busy")
        ? { cliFirstParty: false, warnings: ["settings_residual"] } : {}),
      ...(body.cliFirstParty && !rollback.settingsRestored
        ? { warnings: ["settings_rollback_incomplete"] } : {}) },
      code === "intercept_disabled" || code === "foreign_env" || code === "client_writers_disabled" || code === "busy" ? 409 : 500);
  }
  const finalDesired = firstPartyDesired(config, observeClaudeDesktopMode(config));
  const residual = !finalDesired.desktop && !finalDesired.cli
    && readFirstPartyProxyStatus(config, prepared.bound?.proxyPort ?? null) !== "none";
  return jsonResponse({ ok: true, enabled: config.claudeCode?.enabled !== false,
    nativePassthrough: config.claudeCode?.nativePassthrough !== false,
    cliFirstParty: body.cliFirstParty,
    warnings: [
      ...(committed.retainedAmbiguous ? ["shared_proxy_retained"] : []),
      ...(residual ? ["settings_residual"] : []),
    ] });
}

async function runClaudeCliFirstPartyChange(ctx: ManagementContext, body: ClaudeCodeUpdateBody): Promise<Response> {
  const { afterClaudeModeChange } = await import("../../claude/mode-change-queue");
  const response = await afterClaudeModeChange(async () => {
    const prepared = await prepareClaudeFirstPartyChange(ctx, body);
    if (prepared instanceof Response) return prepared;
    const committed = await persistClaudeFirstPartyChange(ctx, body, prepared.bound);
    if (committed instanceof Response) return committed;
    return reconcileClaudeFirstPartyChange(ctx, body, prepared, committed);
  });
  if (response.ok) await ctx.syncClaudeAgentDefsBestEffort();
  return response;
}



type VisionCandidates = Awaited<ReturnType<typeof visionCandidateRows>>;
type WebCandidates = Awaited<ReturnType<typeof webSearchCandidateRows>>;

function validateClaudeVisionSidecar(config: OcxConfig, body: ClaudeCodeUpdateBody, candidates: VisionCandidates | undefined): Response | null {
  const section = body.visionSidecar as Record<string, unknown> | null | undefined;
  if (section === undefined || section === null || typeof section.model !== "string" || section.model === "") return null;
  const requested = section.model;
  const hint = section.backend === "anthropic" || section.backend === "openai" || section.backend === "routed"
    ? section.backend : config.claudeCode?.visionSidecar?.backend;
  const effectiveBackend = hint ?? "openai";
  const namespaced = requested.includes("/");
  if (namespaced && effectiveBackend !== "routed") return jsonResponse({ error: `visionSidecar.model "${requested}" is provider-namespaced; it requires backend "routed"` }, 400);
  if (!namespaced && effectiveBackend === "routed") return jsonResponse({ error: `visionSidecar.backend "routed" requires a provider-namespaced model ("provider/model"); got "${requested}"` }, 400);
  if (visionDescriberIsProvablyBlind(config, requested, candidates!, hint)) return jsonResponse(visionDescriberRejection("visionSidecar.model", requested, config, candidates!), 400);
  return null;
}

function validateClaudeWebSearchSidecar(config: OcxConfig, body: ClaudeCodeUpdateBody, candidates: WebCandidates | undefined): Response | null {
  const section = body.webSearchSidecar as Record<string, unknown> | null | undefined;
  if (section === undefined || section === null || (section.model === undefined && section.backend === undefined && section.anthropicInstance === undefined)) return null;
  const stored = config.claudeCode?.webSearchSidecar;
  const submittedBackend = section.backend;
  const effectiveBackend = typeof submittedBackend === "string"
    ? submittedBackend as WebSearchBackend
    : submittedBackend === null
      ? config.webSearchSidecar?.backend ?? "openai"
      : stored?.backend ?? config.webSearchSidecar?.backend ?? "openai";
  if (effectiveBackend === "context-dev") {
    const inheritsBackend = submittedBackend === null || (submittedBackend === undefined && stored?.backend === undefined);
    if (!section.model || (inheritsBackend && section.model === stored?.model)) return null;
  }
  const effectiveModel = section.model === ""
    ? config.webSearchSidecar?.model
    : typeof section.model === "string" ? section.model : stored?.model ?? config.webSearchSidecar?.model;
  if (effectiveModel && webSearchModelIsRejected(effectiveBackend, effectiveModel, candidates!)) {
    return jsonResponse(webSearchModelRejection("webSearchSidecar.model", effectiveBackend, effectiveModel, candidates!), 400);
  }
  return null;
}

function validateClaudeCodeSidecars(
  config: OcxConfig,
  body: ClaudeCodeUpdateBody,
  visionEvidence: VisionCandidates | undefined,
  webEvidence: WebCandidates | undefined,
  evidenceState: string,
): Response | null {
  if ((visionEvidence || webEvidence) && JSON.stringify(config) !== evidenceState) return jsonResponse({ error: "Sidecar validation state changed during discovery", code: "config_changed" }, 409);
  const instanceError = anthropicSidecarPatchError(config, body, true);
  if (instanceError) return jsonResponse({ error: instanceError }, 400);
  const visionError = validateClaudeVisionSidecar(config, body, visionEvidence);
  if (visionError) return visionError;
  return validateClaudeWebSearchSidecar(config, body, webEvidence);
}

async function persistClaudeCodeStandardPatch(
  ctx: ManagementContext,
  body: ClaudeCodeUpdateBody,
  visionEvidence: VisionCandidates | undefined,
  webEvidence: WebCandidates | undefined,
  evidenceState: string,
) {
  const { config } = ctx;
  const { commitClaudeCodeBlock } = await import("../../claude/claude-code-block");
  return settleConfigRoot(configRoot(), () => {
    const validation = validateClaudeCodeSidecars(config, body, visionEvidence, webEvidence, evidenceState);
    if (validation) return validation;
    const prepared = prepareClaudeCodePatch(config, body);
    if (prepared instanceof Response) return prepared;
    const { next, nextFastMode, tierEdits } = prepared;
    const captureRefused = body.enabled !== undefined ? captureHomeRouteDefaultsBeforeHomeSwitch() : null;
    if (captureRefused) return jsonResponse({ error: captureRefused.message, code: "route_intent_unavailable" }, captureRefused.retryable ? 409 : 500);
    const rollback = captureConfigTopLevelRollback(config, body.fastMode === undefined ? ["claudeCode"] : ["claudeCode", "fastMode"]);
    try {
      if (body.fastMode !== undefined) config.fastMode = nextFastMode;
      commitClaudeCodeBlock(config, next);
      saveConfigPreservingClaudeCode(config, tierEdits);
    } catch (error) {
      if (!(error instanceof ConfigWritePublishedError)) rollback();
      throw error;
    }
    return null;
  });
}

async function handleAgentsettingsroutesRoute3(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const autoApplyDesktopBestEffort = () => applyDesktopBestEffort(ctx);
if (url.pathname === "/api/claude-code" && req.method === "PUT") {
    let parsedBody: unknown;
    try { parsedBody = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    const isPlainObject = (value: unknown): value is Record<string, unknown> => {
      if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
      const prototype = Object.getPrototypeOf(value);
      return prototype === Object.prototype || prototype === null;
    };
    if (!isPlainObject(parsedBody)) return jsonResponse({ error: "body must be an object" }, 400);
    const body = parsedBody as ClaudeCodeUpdateBody;
    if (body.cliFirstParty !== undefined && typeof body.cliFirstParty !== "boolean")
      return jsonResponse({ error: "cliFirstParty must be a boolean" }, 400);
    if (body.cliFirstParty !== undefined && Object.keys(body).length !== 1)
      return jsonResponse({ error: "cliFirstParty must be sent alone", code: "cli_first_party_not_alone" }, 400);
    if (body.cliFirstParty !== undefined) {
      return runClaudeCliFirstPartyChange(ctx, body);
    }
    const checked = prepareClaudeCodePatch(config, body);
    if (checked instanceof Response) return checked;
    const evidenceState = JSON.stringify(config);
    const visionPatch = body.visionSidecar;
    const webPatch = body.webSearchSidecar;
    const visionEvidence = isPlainObject(visionPatch) && typeof visionPatch.model === "string" && visionPatch.model !== ""
      ? await visionCandidateRows({ ...config, visionSidecar: { ...config.visionSidecar, ...sidecarSettingsAfterPatch(config.claudeCode?.visionSidecar, visionPatch) } }) : undefined;
    const webEvidence = isPlainObject(webPatch) && (webPatch.model !== undefined || webPatch.backend !== undefined || webPatch.anthropicInstance !== undefined)
      ? await webSearchCandidateRows({ ...config, webSearchSidecar: { ...config.webSearchSidecar, ...sidecarSettingsAfterPatch(config.claudeCode?.webSearchSidecar, webPatch) } }) : undefined;
    const refusal = await persistClaudeCodeStandardPatch(ctx, body, visionEvidence, webEvidence, evidenceState);
    if (refusal) return refusal;
    const warnings: string[] = [];
    const systemEnvInputs = ["systemEnv", "authMode", "model", "smallFastModel", "tierModels", "tierModelEdits",
      "maxContextTokens", "alwaysEnableEffort", "autoContext", "autoCompactWindow", "contextAccounting"] as const;
    if (systemEnvInputs.some(field => body[field] !== undefined)) {
      try {
        await applySystemEnvToggle(config, config.port);
      } catch (err) {
        warnings.push(`Failed to apply system environment setting: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // Keep the file-backed live registry symmetric: OFF prunes immediately, while
    // ON and config changes restore definitions without requiring a restart.
    await syncClaudeAgentDefsBestEffort();
    return jsonResponse({ ok: true, enabled: config.claudeCode?.enabled !== false,
      nativePassthrough: config.claudeCode?.nativePassthrough !== false, warnings });
  }
  return null;
}

const routes = [handleAgentsettingsroutesRoute0, handleAgentsettingsroutesRoute1, handleAgentsettingsroutesRoute2, handleAgentsettingsroutesRoute3] as const;

export async function handleRouteFamily(ctx: ManagementContext): Promise<Response | null> {
  return dispatchManagementRoute(ctx, [
    { method: ["GET", "POST"], path: "/api/claude-code/model-defaults", handle: (_ctx, _match) => routes[0](ctx) },
    { method: "*", path: /^\/api\/claude-code\/first-party\//, handle: (_ctx, _match) => routes[1](ctx) },
    { method: "GET", path: "/api/claude-code", handle: (_ctx, _match) => routes[2](ctx) },
    { method: "PUT", path: "/api/claude-code", handle: (_ctx, _match) => routes[3](ctx) },
  ]);
}
