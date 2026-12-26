/**
 * DELETE /api/providers. The provider route handler decides when to call this.
 */
import { hasOwnProvider, isValidProviderName } from "../../config";
import { reconcileLiveStateStores } from "../../lib/state-store-registrations";
import { jsonResponse } from "../auth-cors";
import { comboDependsOnProviderRoute } from "./decision-model-validation";
import { releaseRemovedProviderCredentials } from "./provider-credential-release";
import { removeProviderWithGcpCredentials } from "./provider-gcp-credential-routes";
import { shadowInterceptProviderDependency } from "./shadow-call-validation";
import type { ManagementContext } from "./context";

export async function handleProviderDeleteRoute(ctx: ManagementContext): Promise<Response> {
  const { url, config, convergeCodexCatalog } = ctx;
    const name = url.searchParams.get("name")?.trim();
    if (!name || !isValidProviderName(name) || !hasOwnProvider(config.providers, name)) return jsonResponse({ error: "unknown provider" }, 404);
    // Config validation requires a default provider. Reassigning before deletion keeps
    // the persisted config valid and makes removal of the current default a one-step UI
    // operation. Prefer the first remaining *enabled* provider so DELETE cannot leave a
    // disabled default that setDefault / disable already refuse. Object-key order is the
    // documented configuration order and is stable through JSON persistence.
    const fallbackDefault = name === config.defaultProvider
      ? Object.entries(config.providers)
        .find(([provider, providerConfig]) => provider !== name && providerConfig.disabled !== true)
        ?.[0]
      : undefined;
    if (name === config.defaultProvider && !fallbackDefault) {
      return jsonResponse({
        error: "cannot delete the default provider when no enabled replacement remains",
        code: "last_provider",
      }, 409);
    }
    const dependentCombos = Object.entries(config.combos ?? {})
      .filter(([, combo]) => comboDependsOnProviderRoute(config, combo, name))
      .map(([id]) => id)
      .sort((a, b) => a.localeCompare(b));
    if (dependentCombos.length > 0) {
      return jsonResponse({
        error: `cannot delete provider "${name}" while combos depend on it`,
        code: "provider_has_dependent_combos",
        combos: dependentCombos,
      }, 409);
    }
    const { saveConfigPreservingClaudeCode: save } = await import("../../config");
    // Deleting still succeeds; the response names the shadow-call target left without a provider.
    const shadowDependency = shadowInterceptProviderDependency(config, name);
    const droppedCustomModels = removeProviderWithGcpCredentials(config, name, fallbackDefault, save);
    await releaseRemovedProviderCredentials(config, name);
    reconcileLiveStateStores();
    const { clearModelCache: clearCache } = await import("../../codex/model-cache");
    clearCache(name);
    const catalogRefresh = await convergeCodexCatalog();
    return jsonResponse({
      success: true,
      ...(fallbackDefault ? { defaultProvider: fallbackDefault } : {}),
      ...(droppedCustomModels > 0 ? { droppedCustomModels } : {}),
      ...(shadowDependency ? { dependentShadowIntercept: shadowDependency } : {}),
      catalogRefresh,
    });
}
