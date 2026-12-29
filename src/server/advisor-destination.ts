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
 *
 * One model has many names, so both sides are taken for everything their name can mean. In doubt they match: that only
 * asks the other configured model or adds the warning, while a missed match is an unmarked self-consultation.
 */
export function resolveAdvisorModelForReportedWorker(
  reported: string,
  config: OcxConfig,
  settings: { model: string; fallbackModel?: string },
): { model: string; sameModel: boolean } {
  const combos = !preservesPhysicalComboProvider(config);
  /** A combo or policy has no single model, also while none of its targets can be used. */
  const isGroup = (name: string): boolean => resolvePolicyProfileId(config, name) !== null || (combos && resolveComboId(config, name) !== null);
  const bareId = (ref: string): string => ref.slice(ref.indexOf("/") + 1);
  const routedId = (selector: string): string => {
    if (isGroup(selector)) return "";
    try {
      return previewRouteModel(config, selector).modelId;
    } catch {
      return bareId(selector);
    }
  };
  /** Claude Code marks a long context window in the name, which no lookup knows. */
  const unmarked = (ref: string): string => ref.trim().replace(/\[1m\]$/i, "").trim();
  /** The name, and the model whose fast or persistent variant it is. */
  const spellings = (ref: string): string[] => [unmarked(ref), unmarked(ref).replace(/--(?:fast|persistent)$/i, "")];
  /**
   * The model ids a name can mean. A client may name an alias of this proxy, or a model it reaches without the proxy, where
   * that alias means nothing, so a name also counts as itself. `combo/` and `policy/` are no model names.
   */
  const meanings = (name: string): string[] => {
    // Claude Code and Claude Desktop know routed models only by names this proxy has generated.
    const selector = resolveAlias(name) ?? resolveDesktop3pAlias(name) ?? name;
    if (parsePolicyModelId(selector) !== null || (combos && parseComboModelId(selector) !== null)) return [];
    return [bareId(name), bareId(selector), routedId(selector)];
  };
  /** The user may have given a Claude model another destination. As in Messages requests, the exact name comes before the dateless one. */
  const mapped = (name: string): string[] => {
    const target = [name, name.replace(/-\d{8}$/, "")].map(id => config.claudeCode?.modelMap?.[id]).find(value => typeof value === "string" && value !== "");
    return target ? [routedId(unmarked(target))] : [];
  };
  /** What a name stands for can be such a variant again. */
  const everySpelling = (ids: string[]): string[] => ids.flatMap(spellings).filter(id => id !== "");

  const names = spellings(reported);
  const worker = new Set(everySpelling(names.flatMap(name => [...meanings(name), ...mapped(name)])).map(id => id.toLowerCase()));
  const isWorker = (ref: string): boolean => {
    if (isGroup(unmarked(ref))) return false;
    const ids = everySpelling(spellings(ref).flatMap(meanings));
    if (ids.some(id => worker.has(id.toLowerCase()))) return true;
    // Desktop's names are hashes, and the list that decodes them can be missing. The names of this one model are known without it.
    return ["native", ...Object.keys(config.providers)].some(provider =>
      ids.some(id => names.includes(desktop3pAlias(provider, id)) || names.includes(legacyDesktop3pAlias(provider, id))));
  };
  const model = resolveEffectiveAdvisorModel(settings, { modelId: reported }, isWorker);
  return { model: model ?? settings.model, sameModel: model === null };
}
