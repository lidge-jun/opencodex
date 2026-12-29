import {
  accountBoundNativeOpenAiSlugsBySelector,
  shouldIncludeAccountBoundNativeOpenAi,
  shouldIncludeNativeOpenAi,
  UPSTREAM_NATIVE_ENTRIES,
} from "../codex/catalog/metadata";
import { comboModelId, comboPublicModelId } from "../combos/types";
import { policyModelId, policyPublicModelId } from "../routing/profile";
import type { InboundWire } from "../providers/registry";
import { fastPolicyForModel } from "../providers/service-tier";
import type { OcxConfig } from "../types";
import {
  isKnownId,
  knownEffortRowIds,
  loadDetectedCursorEffortTable,
  parseEffortRowId,
  parseRequestEffortRowId,
  type EffortRowKnownIds,
  type ParsedEffortRowId,
} from "./effort-row";

// Synthetic Fast selectors: `<base-id>--fast` published on external model listings for models whose
// resolved Fast policy is eligible, so a client that can only pick a model by id reaches the
// priority service tier.
const FAST_ROW_SUFFIX = "--fast";

export interface ParsedFastRowId {
  baseId: string;
}

export interface ParsedSyntheticRow {
  fastRow: ParsedFastRowId | null;
  effortRow: ParsedEffortRowId | null;
}

export function fastRowId(baseId: string): string {
  return `${baseId}${FAST_ROW_SUFFIX}`;
}

export function fastRowEligible(
  provider: Parameters<typeof fastPolicyForModel>[0],
  modelId: string,
  providerName?: string,
  inbound: InboundWire = "responses",
): boolean {
  return fastPolicyForModel(provider, modelId, providerName, inbound).eligibility === "eligible";
}

/** Shared discovery/export policy; native rows additionally need upstream tier evidence. */
export function catalogFastRowEligible(
  config: OcxConfig,
  model: { provider: string; id: string; native?: boolean; supportsServiceTier?: boolean },
): boolean {
  if (config.fastRows === false) return false;
  // Configured suffix-shaped IDs are real bases; live-only ones are deliberately
  // refused by ingress. Discovery must not advertise a selector ingress cannot strip.
  if (model.id.endsWith(FAST_ROW_SUFFIX)
    && !fastRowBases(config)(model.native ? model.id : `${model.provider}/${model.id}`)) return false;
  if (model.native) {
    const id = model.id.slice(model.id.lastIndexOf("/") + 1);
    const tiers = UPSTREAM_NATIVE_ENTRIES.get(id)?.additional_speed_tiers;
    const provider = config.providers.openai;
    return Array.isArray(tiers) && tiers.includes("fast") && provider !== undefined
      && fastRowEligible(provider, id, "openai");
  }
  if (model.supportsServiceTier !== undefined) return model.supportsServiceTier === true;
  const provider = config.providers[model.provider];
  return provider !== undefined && fastRowEligible(provider, model.id, model.provider);
}

/** Bases that may carry a fast row. */
export function fastRowBases(config: OcxConfig): (id: string) => boolean {
  const bases = new Set<string>();
  // Configured providers: any model the router would accept for this provider, plus the
  // namespaced and alias-namespaced spellings a listing can publish. Deliberately NOT
  // knownEffortRowIds, whose live-cache half makes membership time-dependent.
  for (const [providerName, providerConfig] of Object.entries(config.providers)) {
    if (providerConfig.disabled === true) continue;
    const namespaces = [providerName, providerConfig.alias].filter(
      (value): value is string => typeof value === "string" && value.length > 0,
    );
    const declared = [
      ...(providerConfig.models ?? []),
      ...(providerConfig.defaultModel ? [providerConfig.defaultModel] : []),
      ...Object.values(providerConfig.modelAliases ?? {}),
      ...(config.customModels ?? [])
        .filter(model => model.provider === providerName && model.modelId)
        .map(model => model.modelId),
    ];
    for (const id of declared) {
      bases.add(id);
      for (const namespace of namespaces) bases.add(`${namespace}/${id}`);
    }
  }
  // The STATIC upstream table, not `visibleNativeSlugs()`: that one filters by
  // disabled/shadowed state and reaches the catalog cache on disk, so it would both read a
  // file per parsed selector and SHRINK as runtime state changes. A base disappearing
  // mid-session would strand a client still holding the id it was published.
  if (shouldIncludeNativeOpenAi(config)) {
    for (const slug of UPSTREAM_NATIVE_ENTRIES.keys()) bases.add(slug);
  }
  if (shouldIncludeAccountBoundNativeOpenAi(config)) {
    for (const [selector, slugs] of accountBoundNativeOpenAiSlugsBySelector(config, [])) {
      for (const slug of slugs) bases.add(`${selector}/${slug}`);
    }
  }
  // Namespaces whose qualified ids route, whatever the cache currently holds.
  const namespaces = new Set<string>();
  // Virtual rows. A combo or routing profile is published under its canonical
  // `<namespace>/<id>` AND under an operator alias, which may be an arbitrary bare string
  // with no namespace to vouch for it, so the structural clause below cannot reach it. A
  // combo also cannot be covered by config.providers: declaring a provider named `combo`
  // is rejected outright (combos/types.ts:191).
  for (const [id, combo] of Object.entries(config.combos ?? {})) {
    bases.add(comboModelId(id));
    bases.add(comboPublicModelId(id, combo));
  }
  for (const [id, profile] of Object.entries(config.routingProfiles ?? {})) {
    bases.add(policyModelId(id));
    bases.add(policyPublicModelId(id, profile));
  }
  for (const [providerName, providerConfig] of Object.entries(config.providers)) {
    if (providerConfig.disabled === true) continue;
    namespaces.add(providerName.toLowerCase());
    if (typeof providerConfig.alias === "string" && providerConfig.alias.length > 0) {
      namespaces.add(providerConfig.alias.toLowerCase());
    }
  }
  return (id: string): boolean => {
    if (bases.has(id)) return true;
    const slash = id.indexOf("/");
    if (slash <= 0 || slash === id.length - 1) return false;
    // A live-discovered or retained model is published as `<provider>/<model>` and appears in no
    // config, so structural recognition is the only cache-free way to accept it.
    if (id.slice(slash + 1).endsWith(FAST_ROW_SUFFIX)) return false;
    return namespaces.has(id.slice(0, slash).toLowerCase());
  };
}

export function parseFastRowId(
  id: string,
  config: Pick<OcxConfig, "fastRows">,
  knownIds?: EffortRowKnownIds,
  routableBases?: EffortRowKnownIds,
): ParsedFastRowId | null {
  if (config.fastRows === false) return null;
  if (!id.endsWith(FAST_ROW_SUFFIX)) return null;
  // An exact configured/public id always beats the synthetic grammar, the same precedence
  // effort rows use. An operator who really named a model `x--fast` keeps it.
  if (isKnownId(knownIds, id)) return null;
  const baseId = id.slice(0, -FAST_ROW_SUFFIX.length);
  if (baseId.length === 0) return null;
  return isKnownId(routableBases, baseId) ? { baseId } : null;
}

// True when an effort-row base still carries a fast marker, i.e. the selector nested the two
// grammars.
export function effortBaseCarriesFastMarker(
  baseId: string,
  knownIds: EffortRowKnownIds | undefined,
): boolean {
  return baseId.endsWith(FAST_ROW_SUFFIX) && !isKnownId(knownIds, baseId);
}

/**
 * Resolve one ingress selector against both synthetic grammars, returning at most one.
 * Callers pass the id the client sent and never a value another parser mutated.
 */
export function parseSyntheticRowId(
  id: string,
  config: OcxConfig,
  fastSelector?: () => string,
): ParsedSyntheticRow {
  // Explicit opt-out preserves the effort-only parser and avoids Fast inventory work.
  if (config.fastRows === false) {
    return { fastRow: null, effortRow: parseRequestEffortRowId(id, config) };
  }
  const selector = fastSelector?.() ?? id;
  const wantsFast = selector.endsWith(FAST_ROW_SUFFIX);
  // Bail before building any inventory when neither grammar can match. A readable Claude
  // alias is `claude-ocx-<provider>--<model>`, so it ALWAYS contains `--`: testing only for
  // the separator would rebuild the whole model inventory on every Claude turn for a
  // selector that cannot be a fast row. With effort parsing off, the terminal suffix is the
  // only thing that can match.
  const wantsEffort = config.cursorEffortRows === true && id.lastIndexOf("--") > 0;
  if (!wantsFast && !wantsEffort) return { fastRow: null, effortRow: null };
  const knownIds = knownEffortRowIds(config);
  const fastRow = wantsFast
    ? parseFastRowId(selector, config, knownIds, fastRowBases(config))
    : null;
  if (fastRow) return { fastRow, effortRow: null };
  // Cursor install detection stays behind its own flag, exactly as parseRequestEffortRowId
  // gates it today.
  const effortRow = wantsEffort
    ? parseEffortRowId(id, config, { knownIds, table: loadDetectedCursorEffortTable() })
    : null;
  return effortRow && effortBaseCarriesFastMarker(effortRow.baseId, knownIds)
    ? { fastRow: null, effortRow: null }
    : { fastRow: null, effortRow };
}

/** Fast-only resolution for surfaces that never parsed an effort row. */
export function parseFastOnlyRowId(
  config: OcxConfig,
  selector: () => string,
): ParsedFastRowId | null {
  if (config.fastRows === false) return null;
  return parseSyntheticRowId("", config, selector).fastRow;
}

/**
 * Add a fast sibling beside an eligible row. The base row is always kept: a fast row is an
 * addition, never a replacement. That is the deliberate difference from `fastMode`, which
 * replaces the listed Cursor id — replacement suits a global switch, but a per-request
 * selector has to leave the default reachable.
 */
export function expandFastRow<T extends { id: string }>(
  row: T,
  eligible: boolean,
  config: Pick<OcxConfig, "fastRows">,
  knownIds?: EffortRowKnownIds,
): T[] {
  if (config.fastRows === false || !eligible) return [row];
  const id = fastRowId(row.id);
  return isKnownId(knownIds, id) ? [row] : [row, { ...row, id }];
}
