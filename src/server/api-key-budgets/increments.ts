import { OPENAI_CODEX_PROVIDER_ID } from "../../providers/openai-tiers";
import { resolveOpenAiVirtualModel, type OpenAiVirtualModelResolution } from "../../providers/openai-virtual-models";
import type { PersistedUsageEntry } from "../../usage/log";
import { computeEntryCost } from "../../usage/summary";
import { usageDisplayTotalTokens } from "../../usage/totals";
import { budgetModelKey, budgetProviderKey, utcDayKey } from "./policy";
import type { KeyUsageIncrement } from "./store";

export function pricedUsageIncrements(entry: PersistedUsageEntry, keyId: string, ambiguousNamespaces: ReadonlySet<string> = new Set()): KeyUsageIncrement[] {
  const timestamp = entry.timestamp;
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || Number.isNaN(new Date(timestamp).getTime())) return [];
  const day = utcDayKey(timestamp);
  const cost = computeEntryCost(entry);
  const succeeded = entry.status < 400 ? 1 : 0;
  const attempts = entry.attempts ?? [];
  const virtualModel = rowVirtualModel(entry);
  const parts = attempts.length > 0
    ? attempts.map((attempt, index) => ({
      provider: attempt.provider,
      // A combo child records the selector it chose on its attempt; a direct row names it on the row.
      model: attempt.selectedModel
        ?? (virtualModel && attempt.provider === entry.provider && attempt.model === virtualModel.wireModelId
          ? virtualModel.selectedModelId
          : attempt.model),
      tokens: usageDisplayTotalTokens(attempt.usage, attempt.totalTokens) ?? 0,
      costUsd: cost.attemptEstimates?.[index]?.cost.total,
      hasUsage: attempt.usage !== undefined,
      requests: index === attempts.length - 1 ? succeeded : 0,
    }))
    : [{
      provider: entry.provider,
      model: rowModelId(entry),
      tokens: usageDisplayTotalTokens(entry.usage, entry.totalTokens) ?? 0,
      costUsd: cost.estimate?.cost.total,
      hasUsage: entry.usage !== undefined,
      requests: succeeded,
    }];
  return parts.map(part => {
    const identity = accountedIdentity(entry, part.provider, part.model, ambiguousNamespaces);
    return {
      keyId,
      day,
      provider: budgetProviderKey(identity.provider),
      model: budgetModelKey(identity.model),
      ...(identity.ambiguous ? { ambiguous: true as const } : {}),
      requests: part.requests,
      tokens: Number.isFinite(part.tokens) ? Math.max(0, Math.round(part.tokens)) : 0,
      costMicroUsd: part.costUsd !== undefined && Number.isFinite(part.costUsd) ? Math.max(0, Math.round(part.costUsd * 1e6)) : 0,
      unpricedRequests: part.costUsd === undefined && part.hasUsage ? 1 : 0,
    };
  });
}

// A Codex account namespace is logged as `openai-<namespace>`, and a configured key's row records
// the provider it was routed to beside it (`routedProvider`), so that label counts under the routed
// provider, its model without the namespace's `<namespace>/` selector.
function accountedIdentity(
  entry: PersistedUsageEntry,
  provider: string,
  model: string,
  ambiguousNamespaces: ReadonlySet<string>,
): { provider: string; model: string; ambiguous?: true } {
  if (entry.routedProvider === undefined) {
    const namespace = accountNamespaceOf(provider, OPENAI_CODEX_PROVIDER_ID);
    return namespace !== undefined && ambiguousNamespaces.has(namespace) ? { provider, model, ambiguous: true } : { provider, model };
  }
  const namespace = provider === entry.provider ? accountNamespaceOf(provider, entry.routedProvider) : undefined;
  return namespace === undefined ? { provider, model } : { provider: entry.routedProvider, model: withoutNamespace(model, namespace) };
}

/** The namespace a `<routed provider>-<namespace>` label names, or undefined for any other label. */
export function accountNamespaceOf(label: string, routedProvider: string): string | undefined {
  return label.length > routedProvider.length + 1 && label.startsWith(routedProvider + "-")
    ? label.slice(routedProvider.length + 1)
    : undefined;
}

/** A model a namespace route logged as `<namespace>/<model>`, without that selector. */
export function withoutNamespace(model: string, namespace: string): string {
  return model.toLowerCase().startsWith(namespace.toLowerCase() + "/") ? model.slice(namespace.length + 1) : model;
}

/**
 * The row's model without a `<row provider>/` prefix. A row without attempts (standalone search)
 * can record the selector the client sent, `devin/swe-2`; admission judged the routed `swe-2`, so
 * that is what a bare model budget has to see. A model id that only contains a slash is left as is.
 */
function rowModelId(entry: PersistedUsageEntry): string {
  const prefix = entry.provider + "/";
  return entry.model.startsWith(prefix) ? entry.model.slice(prefix.length) : entry.model;
}

/** A combo row names the combo instead of a virtual model. */
function rowVirtualModel(entry: PersistedUsageEntry): OpenAiVirtualModelResolution | undefined {
  try {
    return resolveOpenAiVirtualModel(entry.provider, rowModelId(entry));
  } catch {
    // An invalid registry definition is refused at routing; the row keeps its recorded models.
    return undefined;
  }
}
