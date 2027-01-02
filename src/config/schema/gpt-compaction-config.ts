// Keep provider alias resolution out of the import-pure AGY reference checks.
import { isAgyAcpProvider } from "./agy-acp-references";
import { effectiveModelAliases, effectiveProviderAlias } from "../../providers/default-aliases";
import { resolveProviderSelectorName } from "../../providers/provider-selector";
import type { OcxProviderConfig } from "../../types";
import { resolveComboId } from "../../combos/identifiers";
import { codexAccountNamespaceAccountId } from "../../codex/account-namespace-match";
import { decodeRoutedModelId } from "../../providers/slug-codec";

const GPT_FAMILY_PATTERN = /^(?:gpt-|o1(?:$|[-.])|o3(?:$|[-.])|o4(?:$|[-.])|chatgpt-)/i;
const SYNTHETIC_ROW_SUFFIX = /--(?:fast|minimal|low|medium|high|xhigh|max|none)$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isGptModel(modelId: string): boolean {
  const trimmed = modelId.trim();
  if (!trimmed) return false;
  const base = trimmed.includes("/") ? trimmed.slice(trimmed.lastIndexOf("/") + 1) : trimmed;
  return GPT_FAMILY_PATTERN.test(base.replace(SYNTHETIC_ROW_SUFFIX, ""));
}

function isAgyProvider(providers: Record<string, unknown>, providerName: string): boolean {
  const trimmed = providerName.trim();
  if (!trimmed) return false;
  if (Object.hasOwn(providers, trimmed)) return isAgyAcpProvider(trimmed, providers[trimmed]);
  const lower = trimmed.toLowerCase();
  for (const [name, row] of Object.entries(providers)) {
    if (!isRecord(row)) continue;
    const alias = typeof row.alias === "string"
      ? row.alias.trim().toLowerCase()
      : effectiveProviderAlias(name)?.toLowerCase();
    if (alias === lower && isAgyAcpProvider(name, row)) return true;
  }
  return false;
}

function resolvedComboTargetModel(rawConfig: Record<string, unknown>, providers: Record<string, unknown>, target: Record<string, unknown>): string | undefined {
  const targetProvider = target.provider;
  if (typeof targetProvider !== "string") return undefined;
  let resolvedProviderName: string | undefined;
  try {
    resolvedProviderName = resolveProviderSelectorName(providers as Record<string, OcxProviderConfig>, targetProvider.trim());
  } catch {
    return undefined;
  }
  const provider = resolvedProviderName && providers[resolvedProviderName];
  if (!isRecord(provider) || typeof target.model !== "string") return undefined;
  if ((provider.alias != null && typeof provider.alias !== "string")
    || (provider.aliasTemplate != null && typeof provider.aliasTemplate !== "string")) return undefined;
  const model = target.model.trim();
  const models = Array.isArray(provider.models) ? provider.models.filter((id): id is string => typeof id === "string") : [];
  const customModels = Array.isArray(rawConfig.customModels)
    ? rawConfig.customModels.flatMap(row => isRecord(row) && row.provider === resolvedProviderName && typeof row.modelId === "string" ? [row.modelId] : [])
    : [];
  const known = [...new Set([
    ...models,
    ...(typeof provider.defaultModel === "string" ? [provider.defaultModel] : []),
    ...customModels,
    ...Object.keys(isRecord(provider.modelAliases) ? provider.modelAliases : {}),
  ])];
  const decoded = decodeRoutedModelId(model, known);
  if (known.includes(decoded)) return decoded;
  const aliases = effectiveModelAliases(
    { defaultModelAliases: rawConfig.defaultModelAliases === true },
    provider as never,
    known,
    resolvedProviderName,
  );
  const native = [...aliases].find(([, alias]) => alias.alias.trim().toLowerCase() === model.toLowerCase())?.[0];
  return native ?? model;
}

function isAgyComboTarget(rawConfig: Record<string, unknown>, providers: Record<string, unknown>, target: Record<string, unknown>): boolean {
  if (typeof target.provider !== "string") return false;
  if (codexAccountNamespaceAccountId(rawConfig.codexAccountNamespaces, target.provider) !== undefined) return false;
  if (isAgyProvider(providers, target.provider)) return true;
  if (typeof target.model !== "string") return false;
  let providerName: string | undefined;
  try { providerName = resolveProviderSelectorName(providers as Record<string, OcxProviderConfig>, target.provider.trim()); }
  catch { return false; }
  const provider = providerName ? providers[providerName] : undefined;
  const nativeModel = resolvedComboTargetModel(rawConfig, providers, target);
  return isRecord(provider) && nativeModel !== undefined && isRecord(provider.modelAdapters)
    && provider.modelAdapters[nativeModel] === "agy-acp";
}

function hasExactBareProviderModel(rawConfig: Record<string, unknown>, selector: string): boolean {
  if (!selector || selector.includes("/")) return false;
  const providers = isRecord(rawConfig.providers) ? rawConfig.providers : {};
  if (Object.values(providers).some(row => isRecord(row) && row.disabled !== true
    && (row.defaultModel === selector || (Array.isArray(row.models) && row.models.includes(selector))))) return true;
  return Array.isArray(rawConfig.customModels) && rawConfig.customModels.some(row =>
    isRecord(row) && row.modelId === selector && typeof row.provider === "string"
      && Object.hasOwn(providers, row.provider)
      && isRecord(providers[row.provider]) && (providers[row.provider] as Record<string, unknown>).disabled !== true);
}

/** Automatic compaction excludes AGY targets. Bare combo IDs also require GPT-only targets. */
export function gptCompactionRoutingConfigError(rawConfig: unknown): string | null {
  if (!isRecord(rawConfig)) return null;
  const compaction = rawConfig.compactionRouting;
  if (!isRecord(compaction) || typeof compaction.model !== "string") return null;
  const selector = compaction.model.trim();
  if (!selector) return null;

  const combos = isRecord(rawConfig.combos) ? rawConfig.combos : undefined;
  if (!combos) return null;
  const providers = isRecord(rawConfig.providers) ? rawConfig.providers : {};

  const standardId = resolveComboId({ combos: combos as Record<string, never> }, selector);
  const isBareId = !standardId && !hasExactBareProviderModel(rawConfig, selector) && Object.hasOwn(combos, selector);
  const comboId = standardId ?? (isBareId ? selector : null);
  if (!comboId || !Object.hasOwn(combos, comboId)) return null;

  const combo = combos[comboId];
  if (!isRecord(combo) || !Array.isArray(combo.targets)) return null;

  const triggersAuto = Array.isArray(compaction.triggers) && compaction.triggers.includes("auto");
  const hasAgy = combo.targets.some(target => isRecord(target) && isAgyComboTarget(rawConfig, providers, target));
  if (triggersAuto && hasAgy) {
    return "compactionRouting.model: automatic compaction combo cannot include Antigravity (agy-acp) targets";
  }

  if (isBareId) {
    const hasNonGpt = combo.targets.some(target =>
      !isRecord(target)
      || typeof target.provider !== "string"
      || typeof target.model !== "string"
      || isAgyComboTarget(rawConfig, providers, target)
      || !isGptModel(resolvedComboTargetModel(rawConfig, providers, target) ?? target.model));
    if (combo.targets.length === 0 || hasNonGpt) {
      return "compactionRouting.model: bare combo ID target must contain only GPT-family targets";
    }
  }
  return null;
}
