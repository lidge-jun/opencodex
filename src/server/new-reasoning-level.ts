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
  // ChatGPT's own models are passed through as the client sent them.
  if (provider.authMode === "forward") return "unknown";
  const custom = config.customModels?.find(model => model.provider === providerName && model.modelId === modelId);
  // An empty list is a list too: it says that the model has no levels.
  const lists = [
    custom?.reasoningEfforts,
    modelRecordValue(own?.modelReasoningEfforts, modelId) ?? own?.reasoningEfforts,
    modelRecordValue(provider.modelReasoningEfforts, modelId) ?? provider.reasoningEfforts,
  ].filter(list => list !== undefined);
  // The most specific one decides about "no levels", also against the provider's own list.
  if (lists[0]?.length === 0) return "not-listed";
  const wireMap = reasoningEffortMapFor(provider, modelId);
  if (lists.some(list => list.includes(level)) || (wireMap && Object.hasOwn(wireMap, level))) return "listed";
  const cached = getRoutingCached(providerName, () => routedCatalogAuthority(providerName, own ?? provider));
  const row = cached?.find(model => model.id === modelId);
  const reported = row && reportedReasoningEfforts(row);
  if (reported) return reported.includes(level) ? "listed" : "not-listed";
  return lists.length > 0 && (row !== undefined || own?.liveModels === false || provider.liveModels === false)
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
  if (typeof level !== "string" || !isNewReasoningLevel(level)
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

/** What to tell a user who saved levels that nothing confirms. Saving is never refused for this. */
export function newReasoningLevelNotices(config: OcxConfig, providerName: string, modelId: string, saved: readonly string[] | null | undefined): string[] {
  const unnamed = (saved ?? []).filter(isNewReasoningLevel);
  if (unnamed.length === 0) return [];
  const provider = Object.hasOwn(config.providers, providerName) ? config.providers[providerName] : undefined;
  const row = provider && getRoutingCached(providerName, () => routedCatalogAuthority(providerName, provider))?.find(model => model.id === modelId);
  const reported = row && reportedReasoningEfforts(row);
  return unnamed.filter(level => !reported?.includes(level)).map(level => reported?.length
    ? `'${level}' is not a level OpenCodex or this provider lists. It is saved and will be sent as written.`
    : `'${level}' is not a level OpenCodex knows, and the provider's own list is not available to check it. It is saved and will be sent as written.`);
}
