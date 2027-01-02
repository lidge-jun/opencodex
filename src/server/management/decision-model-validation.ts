import { resolveComboId } from "../../combos/identifiers";
import { comboDependsOnProvider } from "../../combos/types";
import { previewRouteModel } from "../../router";
import { resolveComboTargetProvider } from "../../combos/target-provider";
import { selectorCandidateProviders } from "../../config/schema/agy-acp-references";
import type { OcxComboConfig, OcxConfig, OcxProviderConfig } from "../../types";
import { parseSyntheticRowId } from "../fast-row";

export function normalizeDecisionModelSelector(config: OcxConfig, model: string): string {
  const parsed = parseSyntheticRowId(model, config);
  return parsed.fastRow?.baseId ?? parsed.effortRow?.baseId ?? model;
}

/**
 * Whether deleting provider `name` would leave `combo` invalid. Beyond the lexical check in
 * `comboDependsOnProvider`, a decision model is resolved the way routing resolves it, so a
 * provider alias (`judge/model`) or an unqualified model served by the default provider still
 * counts as a dependency instead of silently falling through to whatever routes it next.
 */
export function comboDependsOnProviderRoute(config: OcxConfig, combo: OcxComboConfig, name: string): boolean {
  if (comboDependsOnProvider(combo, name, config.codexAccountNamespaces)) return true;
  if (typeof combo.decisionModel !== "string" || !combo.decisionModel.trim()) return false;
  const selector = normalizeDecisionModelSelector(config, combo.decisionModel.trim());
  const slash = selector.indexOf("/");
  const prefix = slash > 0 ? selector.slice(0, slash).toLowerCase() : "";
  if (prefix && (prefix === name.toLowerCase() || prefix === config.providers[name]?.alias?.toLowerCase())) return true;
  try {
    return previewRouteModel(config, selector).providerName === name;
  } catch {
    return false;
  }
}

/** Where a route ends after aliases, account namespaces and redirects, in a form that can be compared. */
export function routeDestination({ providerName, modelId, codexAccountId }: ReturnType<typeof previewRouteModel>): string {
  return JSON.stringify([providerName, modelId, codexAccountId ?? null]);
}

/** Where a decision model goes. For a bare name that can be the default provider. Undefined for a combo or no route. */
export function decisionModelDestination(config: OcxConfig, model: string): string | undefined {
  const selector = normalizeDecisionModelSelector(config, model.trim());
  if (resolveComboId(config, selector)) return undefined;
  try { return routeDestination(previewRouteModel(config, selector)); } catch { return undefined; }
}

/** Save-time validation uses preview routing, so it never advances combo selection state. */
export function decisionModelRouteError(config: OcxConfig, comboId: string | undefined, model: string): string | null {
  // Standalone decision-test probes have no saved combo identity yet.
  const subject = comboId ? `combo "${comboId}" decisionModel` : "decisionModel";
  const selector = normalizeDecisionModelSelector(config, model.trim());
  const referenced = resolveComboId(config, selector);
  if (referenced === comboId || (referenced && config.combos?.[referenced]?.strategy === "jev")) {
    return `${subject} must not reference ${referenced === comboId ? "itself" : "a JEV combo"} (combo "${referenced}")`;
  }
  try {
    const route = previewRouteModel(config, selector);
    // Match shadow-call validation: a qualified typo must not silently use the default row.
    if (route.routeKind === "default-provider" && selector.includes("/")) {
      return `${subject} must resolve to a configured provider`;
    }
    if (route.provider.adapter === "jev-decision") {
      return `${subject} must not route to a jev-decision provider`;
    }
    const effectiveAdapter = route.provider.modelAdapters?.[route.modelId] ?? route.staticPolicy.model.adapter;
    if (effectiveAdapter === "agy-acp" || effectiveAdapter === "vibe-acp") {
      return `${subject} must not route to an ${effectiveAdapter} provider`;
    }
    if (route.routeKind !== "explicit-account") {
      for (const providerName of selectorCandidateProviders(config, selector)) {
        const adapter = resolveComboTargetProvider(config, { provider: providerName }).provider?.adapter;
        if (adapter === "agy-acp" || adapter === "vibe-acp") {
          return `${subject} must not route to an ${adapter} provider`;
        }
      }
    }
    if (route.combo && (route.combo.comboId === comboId || config.combos?.[route.combo.comboId]?.strategy === "jev")) {
      return `${subject} must not route to JEV combo "${route.combo.comboId}"`;
    }
    return null;
  } catch {
    return `${subject} must resolve to a configured provider`;
  }
}

/** Adapter edits cannot turn a referenced inference row into a decision-only service. */
export function decisionModelProviderPatchError(config: OcxConfig, name: string, candidate: OcxProviderConfig): string | null {
  const prospective = { ...config, providers: { ...config.providers, [name]: candidate } };
  for (const [id, combo] of Object.entries(config.combos ?? {})) {
    if (typeof combo.decisionModel !== "string") continue;
    const selector = normalizeDecisionModelSelector(config, combo.decisionModel.trim());
    const slash = selector.indexOf("/");
    const prefix = slash > 0 ? selector.slice(0, slash).toLowerCase() : "";
    const explicit = !!prefix && (prefix === name.toLowerCase() || prefix === config.providers[name]?.alias?.toLowerCase());
    const exactPrefix = slash > 0 ? selector.slice(0, slash) : "";
    if (exactPrefix !== name && Object.hasOwn(config.providers, exactPrefix)) {
      try {
        if (previewRouteModel(config, selector).providerName !== name
          && previewRouteModel(prospective, selector).providerName !== name) continue;
      } catch { /* Preserve dependency checks when routing is unavailable. */ }
    }
    try {
      const route = previewRouteModel(config, selector);
      if (route.routeKind === "explicit-account" && route.providerName !== name) continue;
    } catch { /* Keep qualified dependencies that cannot currently be routed. */ }
    // Unrelated unusable routes remain runtime fail-open cases. A qualified dependency
    // still counts when the old row is disabled and preview cannot resolve it.
    if (!explicit) {
      const possible = [...selectorCandidateProviders(prospective, selector)].some(provider =>
        resolveComboTargetProvider(prospective, { provider }).providerName === name);
      try {
        const route = previewRouteModel(config, selector);
        if (route.providerName !== name && (route.routeKind === "explicit-account" || !possible)) continue;
      } catch {
        if (!possible) continue;
      }
    }
    if (candidate.adapter === "jev-decision") return `combo "${id}" decisionModel must not route to a jev-decision provider`;
    if (candidate.adapter === "agy-acp" || candidate.adapter === "vibe-acp") {
      return `combo "${id}" decisionModel must not route to an ${candidate.adapter} provider`;
    }
    if (candidate.disabled) continue;
    const error = decisionModelRouteError(prospective, id, combo.decisionModel);
    if (error) return error;
  }
  return null;
}
