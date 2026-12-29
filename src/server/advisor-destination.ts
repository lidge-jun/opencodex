import { resolveAlias } from "../claude/alias";
import { desktop3pAlias, legacyDesktop3pAlias, resolveDesktop3pAlias } from "../claude/desktop-3p";
import { parseComboModelId, preservesPhysicalComboProvider, resolveComboId } from "../combos/identifiers";
import { previewRouteModel, type RouteResult } from "../router";
import { parsePolicyModelId, resolvePolicyProfileId } from "../routing/profile";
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
  /** Claude Code marks a long context window in the name, which no lookup knows. */
  const unmarked = (ref: string): string => ref.trim().replace(/\[1m\]$/i, "").trim();
  const bareId = (ref: string): string => ref.slice(ref.indexOf("/") + 1);
  const combos = !preservesPhysicalComboProvider(config);
  /** Undefined for a combo or policy, which has no single model, also while none of its targets can be used. */
  const destinationOf = (selector: string): { provider: string; id: string } | undefined => {
    if (resolvePolicyProfileId(config, selector) !== null || (combos && resolveComboId(config, selector) !== null)) return undefined;
    try {
      const { providerName, modelId } = previewRouteModel(config, selector);
      return { provider: providerName, id: unmarked(modelId) };
    } catch {
      return { provider: selector.slice(0, Math.max(0, selector.indexOf("/"))), id: bareId(selector) };
    }
  };
  /**
   * The model ids a reported name can mean. A client may name an alias of this proxy, or a model it reaches without the
   * proxy, where that alias means nothing. So a name counts as itself even if a combo or policy here has it as an alias.
   * `combo/` and `policy/` are no model names.
   */
  const meanings = (name: string): (string | undefined)[] => {
    // Claude Code and Claude Desktop know routed models only by names this proxy has generated.
    const selector = resolveAlias(name) ?? resolveDesktop3pAlias(name) ?? name;
    if (selector === "" || parsePolicyModelId(selector) !== null || (combos && parseComboModelId(selector) !== null)) return [];
    // The user may have given a Claude model another destination. As in Messages requests, the exact name comes before the dateless one.
    const mapped = [name, name.replace(/-\d{8}$/, "")].map(id => config.claudeCode?.modelMap?.[id]).find(target => typeof target === "string" && target !== "");
    return [bareId(name), bareId(selector), destinationOf(selector)?.id, mapped && destinationOf(unmarked(mapped))?.id];
  };
  /** The fast or persistent variant of a model is still that model. */
  const withoutVariant = (id: string): string => id.replace(/--(?:fast|persistent)$/i, "");
  const names = [unmarked(reported)].flatMap(name => [name, withoutVariant(name)]);
  const worker = new Set(names.flatMap(meanings).map(id => id && withoutVariant(id).toLowerCase()));
  const isWorker = (ref: string): boolean => {
    const destination = destinationOf(unmarked(ref));
    if (!destination?.id) return false;
    const { provider, id } = destination;
    // Desktop's names are hashes, and the list that decodes them can be missing. The name of this one model is known without it.
    return worker.has(withoutVariant(id).toLowerCase())
      || [provider, "native"].some(owner => [id, withoutVariant(id)].some(model => names.includes(desktop3pAlias(owner, model)) || names.includes(legacyDesktop3pAlias(owner, model))));
  };
  const model = resolveEffectiveAdvisorModel(settings, { modelId: reported }, isWorker);
  return { model: model ?? settings.model, sameModel: model === null };
}
