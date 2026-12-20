import {
  buildDesktop3pRegistry,
  desktop3pModelOptions,
  generateDesktop3pModels,
  resolvableDesktop3pAlias,
} from "../../claude/desktop-3p";
import type { DesktopDiscoveryInputs } from "../../claude/desktop-discovery-inputs";
import { COMBO_NAMESPACE } from "../../combos/identifiers";
import { OPENAI_CODEX_PROVIDER_ID } from "../../providers/openai-tiers";
import { resolvedComboDestination } from "../../router";
import type { OcxConfig } from "../../types";
import { routeAllowedByScope, type AdmissionModelScope } from "../admission-model-scope";
import { jsonResponse, type RequestPolicyView } from "../auth-cors";

/**
 * Narrow Anthropic/Desktop discovery inputs to the destinations a scoped key may reach.
 *
 * A scoped key must not see models its send path refuses, so discovery uses the same
 * `routeAllowedByScope` predicate as the data plane. Combos have no provider entry of their
 * own: a combo is listed when at least one resolved target is admitted, matching failover
 * dispatch which skips scope-denied targets. Unscoped admission (environment, loopback,
 * unrestricted key) returns the inputs unchanged.
 */
export function scopeAnthropicDiscoveryInputs(
  config: OcxConfig,
  inputs: DesktopDiscoveryInputs,
  listScope: AdmissionModelScope | undefined,
): DesktopDiscoveryInputs {
  if (!listScope) return inputs;
  const allows = (providerName: string, modelId: string): boolean =>
    routeAllowedByScope(listScope, { providerName, modelId });
  const comboAllows = (comboId: string): boolean => {
    const combo = config.combos?.[comboId];
    if (!combo || !Array.isArray(combo.targets) || combo.targets.length === 0) return false;
    return combo.targets.some(target => {
      const destination = resolvedComboDestination(config, target);
      return allows(destination.provider, destination.model);
    });
  };
  return {
    ...inputs,
    nativeSlugs: inputs.nativeSlugs.filter(slug => allows(OPENAI_CODEX_PROVIDER_ID, slug)),
    routedModels: inputs.routedModels.filter(model => (
      model.provider === COMBO_NAMESPACE
        ? comboAllows(model.id)
        : allows(model.provider, model.id)
    )),
  };
}

export function desktopSnapshotBusyResponse(req: Request, policy: RequestPolicyView): Response {
  const response = jsonResponse({ error: {
    type: "server_error", code: "desktop_snapshot_busy", message: "Desktop model snapshot is temporarily unavailable",
  } }, 503, req, policy);
  response.headers.set("Retry-After", "1");
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function renderAnthropicModelListing(options: {
  req: Request;
  url: URL;
  policy: RequestPolicyView;
  config: OcxConfig;
  desktopInputs: DesktopDiscoveryInputs;
  wantsDesktopConfig: boolean;
  canInstallAliases: () => boolean;
  fastEligible: (model: { provider: string; id: string; supportsServiceTier?: boolean }) => boolean;
}): Promise<Response> {
  const { req, url, policy, config, desktopInputs, wantsDesktopConfig, canInstallAliases, fastEligible } = options;
  if (wantsDesktopConfig) {
    if (!canInstallAliases()) return desktopSnapshotBusyResponse(req, policy);
    const enabled = config.claudeCode?.enabled !== false;
    const models = enabled ? generateDesktop3pModels(
      desktopInputs.nativeSlugs, desktopInputs.routedModels,
      config.claudeCode?.desktopProfile, desktopInputs.nativeContextCap,
      desktop3pModelOptions(config.claudeCode, config),
    ) : [];
    const response = jsonResponse({ version: 1, models }, 200, req, policy);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }
  if (config.claudeCode?.enabled === false) return jsonResponse({ data: [] }, 200, req, policy);
  const { buildAnthropicModelInfos, configuredRoutedDisplayName } = await import("../../claude/model-info");
  const { resolveAutoContext } = await import("../../claude/context-windows");
  if (canInstallAliases()) {
    buildDesktop3pRegistry(
      desktopInputs.nativeSlugs, desktopInputs.routedModels,
      config.claudeCode?.desktopProfile, desktopInputs.nativeContextCap,
    );
  }
  // Per-surface id family (devlog 050): explicit ?ids= wins; otherwise the
  // Claude Code CLI discovery UA (`claude-code/<version>`, binary n_()) gets
  // readable claude-ocx ids and every other client (Desktop 3P) keeps the
  // hashed family its config was written with. Unknown UA -> hashed (safe).
  const idsParam = url.searchParams.get("ids");
  const idStyle = idsParam === "cli"
    ? "readable" as const
    : idsParam === "desktop"
      ? "desktop3p" as const
      : (/^claude-code\//i.test(req.headers.get("user-agent") ?? "") ? "readable" as const : "desktop3p" as const);
  const data = buildAnthropicModelInfos(
    desktopInputs.nativeSlugs,
    desktopInputs.routedModels,
    resolveAutoContext(config.claudeCode),
    idStyle,
    resolvableDesktop3pAlias,
    desktopInputs.nativeContextCap,
    config.fastMode,
    // Explicit opt-out omits the Fast predicate.
    config.fastRows !== false ? fastEligible : undefined,
    { modelPickerOrder: config.modelPickerOrder, modelPickerOrderMode: config.modelPickerOrderMode, featured: config.subagentModels }, configuredRoutedDisplayName(config),
  );
  return jsonResponse({ data }, 200, req, policy);
}
