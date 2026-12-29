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

/**
 * The same choice for a worker that only reported its model, such as an MCP client. The report can do no more than
 * pick between the two models the user has configured, so it needs no proof. Its provider is unknown or the client's
 * own, so the model ids alone are compared. Unlike a routed worker, somebody asked for this consultation: without a
 * different fallback the primary answers, and `sameModel` says that the advice is no independent opinion.
 */
export function resolveAdvisorModelForReportedWorker(
  reported: string,
  config: OcxConfig,
  settings: { model: string; fallbackModel?: string },
): { model: string; sameModel: boolean } {
  /** Claude Code marks a long context window in the name. */
  const normalized = (id: string): string => id.trim().replace(/\[1m\]$/i, "").toLowerCase();
  const bareId = (ref: string): string => normalized(ref.slice(ref.indexOf("/") + 1));
  /** Undefined for a combo or policy, which has no single model. */
  const resolvedId = (ref: string): string | undefined => {
    try {
      const destination = previewRouteModel(config, ref.trim());
      if (destination.combo || destination.routeKind === "combo" || destination.routeKind === "policy") return undefined;
      return normalized(destination.modelId);
    } catch {
      return bareId(ref);
    }
  };
  // A client may name an alias of this proxy, or a model it reaches without the proxy, where that alias means nothing.
  const worker = reported.trim() === "" ? [] : [bareId(reported), resolvedId(reported)];
  const isWorker = (ref: string): boolean => {
    const id = resolvedId(ref);
    return id !== undefined && id !== "" && worker.includes(id);
  };
  const model = resolveEffectiveAdvisorModel(settings, { modelId: reported }, isWorker);
  return { model: model ?? settings.model, sameModel: model === null };
}
