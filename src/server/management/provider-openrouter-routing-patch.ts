/**
 * PATCH /api/providers field mask for OpenRouter provider routing.
 *
 * `openRouterRouting` replaces the provider-wide preference (`null` clears it). `modelOpenRouterRouting`
 * merges per model, the same way `modelThinkingDisplay` does: an entry replaces that model's
 * preference, a `null` entry removes it, and `null` for the whole map clears every model rule.
 * Only the shape is checked here. The merged row then goes through the provider validator, which
 * owns the destination rules (canonical OpenRouter URL, `openai-chat` adapter), so a client that
 * needs to move a legacy row onto Chat sends `adapter` in the same PATCH.
 */
import type { OcxProviderConfig, OpenRouterProviderRouting } from "../../types";
import { openRouterRoutingPreferenceError } from "../../providers/openrouter-routing";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Keep only the three wire fields; the validator has already rejected anything else. */
function normalizedPreference(value: Record<string, unknown>): OpenRouterProviderRouting {
  return {
    ...(Array.isArray(value.order) ? { order: [...value.order as string[]] } : {}),
    ...(Array.isArray(value.only) ? { only: [...value.only as string[]] } : {}),
    ...(typeof value.allowFallbacks === "boolean" ? { allowFallbacks: value.allowFallbacks } : {}),
  };
}

/** Apply the two routing fields onto `next`; returns an error or null. */
export function applyOpenRouterRoutingPatchFields(
  next: OcxProviderConfig,
  rawBody: Record<string, unknown>,
): { error: string } | null {
  if (Object.hasOwn(rawBody, "openRouterRouting")) {
    const value = rawBody.openRouterRouting;
    if (value === null) {
      delete next.openRouterRouting;
    } else {
      const error = openRouterRoutingPreferenceError(value, "openRouterRouting");
      if (error) return { error };
      next.openRouterRouting = normalizedPreference(value as Record<string, unknown>);
    }
  }
  if (Object.hasOwn(rawBody, "modelOpenRouterRouting")) {
    const value = rawBody.modelOpenRouterRouting;
    if (value === null) {
      delete next.modelOpenRouterRouting;
    } else {
      if (!isPlainRecord(value)) return { error: "modelOpenRouterRouting must be a plain object or null" };
      const merged = Object.assign(
        Object.create(null) as Record<string, OpenRouterProviderRouting>,
        next.modelOpenRouterRouting ?? {},
      );
      for (const [model, preference] of Object.entries(value)) {
        if (!model.trim() || model !== model.trim()) {
          return { error: "modelOpenRouterRouting keys must be nonblank trimmed model ids" };
        }
        if (preference === null) {
          delete merged[model];
          continue;
        }
        const error = openRouterRoutingPreferenceError(preference, `modelOpenRouterRouting.${JSON.stringify(model)}`);
        if (error) return { error };
        merged[model] = normalizedPreference(preference as Record<string, unknown>);
      }
      // A plain object again: the saved config must not carry a null-prototype record.
      if (Object.keys(merged).length > 0) next.modelOpenRouterRouting = { ...merged };
      else delete next.modelOpenRouterRouting;
    }
  }
  return null;
}
