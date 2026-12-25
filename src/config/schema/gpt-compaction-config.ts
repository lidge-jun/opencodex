/**
 * Pure write-time validator for GPT-only compaction routing rules.
 * Kept separate from `src/config/schema/agy-acp-references.ts` so its import-purity
 * contract and upstream diff stay untouched.
 */
import { isAgyAcpProvider } from "./agy-acp-references";
import { effectiveProviderAlias } from "../../providers/default-aliases";
import { resolveComboId } from "../../combos/identifiers";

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
  const direct = Object.hasOwn(providers, trimmed) ? providers[trimmed] : undefined;
  if (isAgyAcpProvider(trimmed, direct)) return true;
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

/**
 * Validate `compactionRouting.model` when it names a Combo ID (`combo/<id>`, alias, or bare ID).
 * - Automatic compaction combos (`triggers` includes `"auto"`) cannot contain `agy-acp` targets.
 * - Bare Combo IDs (without `combo/` prefix and not matching a public combo alias) must contain
 *   only GPT-family targets.
 */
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
  const isBareId = !standardId && !selector.includes("/") && Object.hasOwn(combos, selector);
  const comboId = standardId ?? (isBareId ? selector : null);
  if (!comboId || !Object.hasOwn(combos, comboId)) return null;

  const combo = combos[comboId];
  if (!isRecord(combo) || !Array.isArray(combo.targets)) return null;

  const triggersAuto = Array.isArray(compaction.triggers) && compaction.triggers.includes("auto");
  const hasAgy = combo.targets.some(target =>
    isRecord(target) && typeof target.provider === "string" && isAgyProvider(providers, target.provider));
  if (triggersAuto && hasAgy) {
    return "compactionRouting.model: automatic compaction combo cannot include Antigravity (agy-acp) targets";
  }

  if (isBareId) {
    const hasNonGpt = combo.targets.some(target =>
      !isRecord(target)
      || typeof target.provider !== "string"
      || typeof target.model !== "string"
      || isAgyProvider(providers, target.provider)
      || !isGptModel(target.model));
    if (combo.targets.length === 0 || hasNonGpt) {
      return "compactionRouting.model: bare combo ID target must contain only GPT-family targets";
    }
  }
  return null;
}
