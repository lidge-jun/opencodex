import { previewRouteModel, type RouteResult } from "../router";
import type { OcxConfig } from "../types";
import { advisorModelMatchesWorker, resolveEffectiveAdvisorModel, type AdvisorWorkerRoute } from "../lib/advisor-model";

/** Undefined means unresolved; false includes a resolved different, combo or policy destination. */
function advisorDestinationMatchesWorker(
  route: Pick<RouteResult, "providerName" | "modelId">,
  config: OcxConfig,
  model: string,
): boolean | undefined {
  try {
    const destination = previewRouteModel(config, model);
    if (destination.combo || destination.routeKind === "combo" || destination.routeKind === "policy") return false;
    return destination.providerName === route.providerName && destination.modelId === route.modelId;
  } catch {
    return undefined;
  }
}

/** Only exempt a route when the Advisor selector resolves to the same concrete destination. */
export function isAdvisorDestination(route: Pick<RouteResult, "providerName" | "modelId">, config: OcxConfig, model: string): boolean {
  return advisorDestinationMatchesWorker(route, config, model) ?? false;
}

/** Shared by native eligibility and the runtime so both select the same independent expert. */
export function resolveAdvisorModelForRoute(
  worker: AdvisorWorkerRoute,
  config: OcxConfig,
  settings: Pick<NonNullable<OcxConfig["advisor"]>, "model" | "fallbackModel"> = config.advisor ?? {},
): string | null {
  return resolveEffectiveAdvisorModel(settings, worker, ref => {
    if (worker.providerName !== undefined) {
      const resolved = advisorDestinationMatchesWorker({ providerName: worker.providerName, modelId: worker.modelId }, config, ref);
      if (resolved !== undefined) return resolved;
    }
    return advisorModelMatchesWorker(ref, worker);
  });
}
