import type { OcxComboTarget, OcxConfig } from "../../types";
import { isAgyAcpProvider } from "../../config/schema/agy-acp-references";
import { effectiveProviderAlias } from "../../providers/default-aliases";
import { resolveComboId } from "../../combos/identifiers";
import { resolvedComboDestination, routeComboTargetModel, routeConcreteModel, type RouteResult } from "../../router";
import { isGptFamilyModelId } from "./gpt-model-family";
import { resolvePolicyProfileId } from "../../routing/profile";

/**
 * Qualify a model identifier with its provider prefix, preserving `providerName/`
 * even when `model` itself contains a slash (e.g. `openrouter/openai/gpt-6-luna`).
 */
export function qualifyProviderModel(providerName: string, model: string): string {
  const provider = providerName.trim();
  const targetModel = model.trim();
  if (!provider) return targetModel;
  return `${provider}/${targetModel}`;
}

export function isAgyComboTarget(config: OcxConfig, target: Pick<OcxComboTarget, "provider" | "model">): boolean {
  try {
    const route = routeComboTargetModel(config, target);
    return isAgyProviderTarget(config, route.providerName)
      || route.staticPolicy.model.adapter === "agy-acp"
      || route.provider.modelAdapters?.[route.modelId] === "agy-acp";
  } catch {
    return isAgyProviderTarget(config, resolvedComboDestination(config, target).provider);
  }
}

export function isAgyDirectRoute(config: OcxConfig, route: RouteResult): boolean {
  return isAgyProviderTarget(config, route.providerName)
    || route.staticPolicy.model.adapter === "agy-acp"
    || route.provider.adapter === "agy-acp"
    || route.provider.modelAdapters?.[route.modelId] === "agy-acp";
}

/** True when `providerName` (or an alias pointing to it) resolves to an Antigravity ACP provider. */
export function isAgyProviderTarget(config: Pick<OcxConfig, "providers">, providerName: string): boolean {
  const trimmed = providerName.trim();
  if (!trimmed) return false;
  const providers = config.providers ?? {};
  const direct = Object.hasOwn(providers, trimmed) ? providers[trimmed] : undefined;
  if (direct) return isAgyAcpProvider(trimmed, direct);
  if (isAgyAcpProvider(trimmed, undefined)) return true;

  const lower = trimmed.toLowerCase();
  for (const [name, provider] of Object.entries(providers)) {
    if (!provider || typeof provider !== "object") continue;
    const alias = typeof provider.alias === "string"
      ? provider.alias.trim().toLowerCase()
      : effectiveProviderAlias(name)?.toLowerCase();
    if (alias === lower && isAgyAcpProvider(name, provider)) return true;
  }
  return false;
}

/**
 * Resolve a compaction selector to a configured Combo ID.
 * Accepts `combo/<id>`, exact `combo.alias`, and bare Combo IDs (`Object.hasOwn(config.combos, selector)`).
 */
export function resolveCompactionComboId(
  config: OcxConfig,
  selector: string,
): string | null {
  const trimmed = selector.trim();
  if (!trimmed) return null;
  if (resolvePolicyProfileId(config, trimmed) !== null) return null;
  // Public Combo aliases take precedence over concrete model names. Bare Combo IDs
  // retain their separate meaning and only apply after exact model routing.
  const viaStandard = resolveComboId(config, trimmed);
  if (viaStandard && config.combos && Object.hasOwn(config.combos, viaStandard)) {
    if (trimmed.startsWith("combo/") || config.combos[viaStandard]?.alias?.trim() === trimmed) return viaStandard;
  }
  if (resolveExactBareModelRoute(config, trimmed)) return null;
  if (!trimmed.includes("/") && config.combos && Object.hasOwn(config.combos, trimmed)) {
    return trimmed;
  }
  return null;
}

export function resolveExactBareModelRoute(config: OcxConfig, selector: string): RouteResult | undefined {
  if (!selector || selector.includes("/")) return undefined;
  const comboId = resolveComboId(config, selector);
  if (comboId && config.combos?.[comboId]?.alias?.trim() === selector) return undefined;
  const custom = config.customModels?.find(row => row.modelId === selector
    && Object.hasOwn(config.providers, row.provider) && !config.providers[row.provider]?.disabled);
  try {
    const route = routeConcreteModel(config, selector);
    if (route.routeReason === "configured-default-model" || route.routeReason === "configured-model-list"
      || (custom && route.routeReason === "native-family")) return route;
  } catch {
    // Keep the conservative candidate check for selectors without an exact route.
  }
  if (custom) {
    try { return routeConcreteModel(config, qualifyProviderModel(custom.provider, selector)); }
    catch (error) {
      if (isAgyProviderTarget(config, custom.provider)) return undefined;
      throw error;
    }
  }
  return undefined;
}

interface CompactionComboAnalysis {
  exists: boolean;
  gptTargets: OcxComboTarget[];
  agyTargets: OcxComboTarget[];
  nonGptTargets: OcxComboTarget[];
  hasAgy: boolean;
  isGptOnly: boolean;
}

/** Partition a combo's targets into GPT (non-agy), agy-acp, and other non-GPT targets. */
export function analyzeCompactionCombo(
  config: OcxConfig,
  comboId: string,
): CompactionComboAnalysis {
  const combo = config.combos && Object.hasOwn(config.combos, comboId)
    ? config.combos[comboId]
    : undefined;
  if (!combo || !Array.isArray(combo.targets)) {
    return { exists: false, gptTargets: [], agyTargets: [], nonGptTargets: [], hasAgy: false, isGptOnly: false };
  }
  const gptTargets: OcxComboTarget[] = [];
  const agyTargets: OcxComboTarget[] = [];
  const nonGptTargets: OcxComboTarget[] = [];
  for (const target of combo.targets) {
    if (!target || typeof target.provider !== "string" || typeof target.model !== "string") continue;
    const destination = resolvedComboDestination(config, target);
    if (isAgyComboTarget(config, target)) {
      agyTargets.push(target);
    } else if (isGptFamilyModelId(destination.model)) {
      gptTargets.push(target);
    } else {
      nonGptTargets.push(target);
    }
  }
  return {
    exists: true,
    gptTargets,
    agyTargets,
    nonGptTargets,
    hasAgy: agyTargets.length > 0,
    isGptOnly: gptTargets.length > 0 && agyTargets.length === 0 && nonGptTargets.length === 0,
  };
}
