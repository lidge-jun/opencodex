import { reportedReasoningEfforts } from "../codex/catalog/model-hints";
import { shouldApplyNativeEffortClamp } from "../codex/catalog/effort";
import { getRoutingCached } from "../codex/model-cache";
import { isNewReasoningLevel, modelRecordValue, reasoningEffortMapFor } from "../reasoning-effort";
import { routedCatalogAuthority } from "../router";
import type { OcxConfig, OcxProviderConfig } from "../types";

interface Target { providerName: string; provider: OcxProviderConfig; modelId: string }

/** What is known about a reasoning level that this version of OpenCodex has no name for (#10031). */
export type NewLevelVerdict = "listed" | "not-listed" | "unknown";

/**
 * Codex passes a level it learned from one model on to the next model, so a level must be checked
 * against the model that receives it.
 *
 * What the user configured for the model wins, also against the provider's own list. "not-listed"
 * needs a list that can be trusted to be current: the provider's live one, in the provider's own
 * words, or the configured one of a provider that has no live list. Before discovery has run, the
 * built-in list may simply be older than the model, so nothing is concluded from it.
 */
export function newReasoningLevelVerdict(target: Target, config: OcxConfig, level: string): NewLevelVerdict {
  const { providerName, provider, modelId } = target;
  const own = Object.hasOwn(config.providers, providerName) ? config.providers[providerName] : undefined;
  const custom = config.customModels?.find(model => model.provider === providerName && model.modelId === modelId);
  const configured = [
    ...(custom?.reasoningEfforts ?? []),
    ...(modelRecordValue(own?.modelReasoningEfforts, modelId) ?? own?.reasoningEfforts ?? []),
    ...(modelRecordValue(provider.modelReasoningEfforts, modelId) ?? provider.reasoningEfforts ?? []),
  ];
  const wireMap = reasoningEffortMapFor(provider, modelId);
  if (configured.includes(level) || (wireMap && Object.hasOwn(wireMap, level))) return "listed";
  const cached = getRoutingCached(providerName, () => routedCatalogAuthority(providerName, own ?? provider));
  const row = cached?.find(model => model.id === modelId);
  const reported = row ? reportedReasoningEfforts(row) ?? [] : [];
  if (reported.includes(level)) return "listed";
  if (reported.length > 0) return "not-listed";
  return configured.length > 0 && (row !== undefined || own?.liveModels === false || provider.liveModels === false)
    ? "not-listed" : "unknown";
}

/**
 * Settle a new level before the request is built. A listed one is made known to the adapters for this
 * request. One the model does not list is left out, so the provider's own default applies. Without
 * evidence, and for ChatGPT passthrough, nothing changes. Returns the level that was left out.
 */
export function settleNewReasoningLevel(
  route: Target,
  config: OcxConfig,
  selectedModelId: string,
  options: { reasoning?: string },
  reasoning: unknown,
): string | undefined {
  if (!reasoning || typeof reasoning !== "object" || Array.isArray(reasoning)) return undefined;
  const raw = reasoning as { effort?: unknown };
  const level = raw.effort;
  if (typeof level !== "string" || !isNewReasoningLevel(level) || route.provider.authMode === "forward"
    || shouldApplyNativeEffortClamp(route.providerName, route.provider, selectedModelId)) return undefined;
  const verdict = newReasoningLevelVerdict(route, config, level);
  if (verdict === "listed") {
    options.reasoning = level;
    const known = modelRecordValue(route.provider.modelReasoningEfforts, route.modelId) ?? route.provider.reasoningEfforts ?? [];
    if (!known.includes(level)) {
      route.provider = {
        ...route.provider,
        modelReasoningEfforts: { ...route.provider.modelReasoningEfforts, [route.modelId]: [...known, level] },
      };
    }
    return undefined;
  }
  if (verdict === "unknown") return undefined;
  delete raw.effort;
  return level;
}
