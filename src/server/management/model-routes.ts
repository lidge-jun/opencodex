import { saveConfigPreservingClaudeCode } from "../../config";
import { loadExportModels } from "./model-rows";
import { managementInferencePort, type ManagementContext } from "./context";
import { dispatchManagementRoute, type ManagementRoute } from "./route-dispatcher";
import type { OcxConfig } from "../../types";
import type { CatalogDisposition } from "../../codex/convergence-types";
import { handleRouteFamily as handleDiscoveryRoutes } from "./model-discovery-routes";
import { handleRouteFamily as handleAliasRoutes } from "./model-alias-routes";
import { handleRouteFamily as handleCatalogRoutes } from "./model-catalog-routes";
import { handleRouteFamily as handleClientConfigRoutes } from "./model-client-config-routes";
import { handleRouteFamily as handleModelSettingsRoutes } from "./model-settings-routes";
import { handleRouteFamily as handleCustomModelRoutes } from "./model-custom-routes";
import { handleRouteFamily as handleSelectionRoutes } from "./model-selection-routes";
import type { ModelRouteShared } from "./model-route-support";

type FamilyHandler = (shared: ModelRouteShared, match?: RegExpMatchArray) => Promise<Response | null>;

function familyRoute(method: string | readonly string[], path: string | RegExp, handle: FamilyHandler): ManagementRoute {
  return { method, path, handle: (ctx, match) => handle(createShared(ctx), match) };
}

const MODEL_ROUTE_TABLE: readonly ManagementRoute[] = [
  familyRoute("*", /^\/api\/model-discovery(?:\/(?:acknowledge|refresh))?$/, handleDiscoveryRoutes),
  familyRoute("*", /^(?:\/api\/aliases|\/api\/default-aliases|\/api\/providers\/[^/]+\/(?:alias|alias-template|model-aliases))$/, handleAliasRoutes),
  familyRoute("*", /^(?:\/api\/catalog|\/api\/models|\/api\/providers\/[^/]+\/(?:model-costs|price-multiplier|model-display-names)|\/api\/pricing\/refresh)$/, handleCatalogRoutes),
  familyRoute("*", /^(?:\/api\/client-config|\/api\/disabled-models|\/api\/model-visibility|\/api\/custom-models)$/, handleClientConfigRoutes),
  familyRoute("PUT", "/api/model-settings", handleModelSettingsRoutes),
  familyRoute("*", /^\/api\/custom-models(?:\/[^/]+)?$/, handleCustomModelRoutes),
  familyRoute("*", /^(?:\/api\/selected-models|\/api\/model-presets)$/, handleSelectionRoutes),
];

function createShared(ctx: ManagementContext): ModelRouteShared {
  const persistConfig = ctx.deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode;
  const convergeVisibleCatalogs = async (): Promise<{ catalogRefresh: CatalogDisposition; clientIntegrations: unknown }> => {
    const catalogRefresh = await ctx.convergeCodexCatalog();
    const refresh = ctx.deps.refreshOwnedCatalogIntegrations
      ?? (await import("../../integrations/catalog-refresh")).refreshOwnedCatalogIntegrations;
    const clientIntegrations = await refresh({
      config: ctx.config,
      port: managementInferencePort(ctx),
      models: () => loadExportModels(ctx.config),
    });
    return { catalogRefresh, clientIntegrations };
  };
  return { ctx, persistConfig, convergeVisibleCatalogs };
}

export async function handleModelRoutes(ctx: ManagementContext): Promise<Response | null> {
  return dispatchManagementRoute(ctx, MODEL_ROUTE_TABLE);
}
