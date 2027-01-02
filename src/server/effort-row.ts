import { reportedReasoningEfforts } from "../codex/catalog/model-hints";
import { getRoutingCached } from "../codex/model-cache";
import { resolveComboTargetProvider } from "../combos/target-provider";
import { comboModelId, comboPublicModelId, resolveComboId } from "../combos/types";
import { detectCursorInstalls } from "../integrations/cursor-detect";
import {
  loadCursorEffortTable,
  type CursorEffortTable,
} from "../integrations/cursor-effort-table";
import {
  canonicalizeListedReasoningLevels,
  configuredReasoningEfforts,
  isDeclaredReasoningEffort,
  isListableReasoningLevel,
  isNewReasoningLevel,
  isReasoningEffortOmitted,
  modelRecordValue,
  reasoningEffortMapFor,
} from "../reasoning-effort";
import { coldRosterIds, knownModelIdsForProvider, previewRouteModel, routedCatalogAuthority } from "../router";
import { policyModelId, policyPublicModelId } from "../routing/profile";
import { modelInList, type OcxConfig, type OcxProviderConfig } from "../types";
import { routedSlug } from "../providers/slug-codec";
import { predictCursorEffort } from "./models-capabilities";

const EFFORT_ROW_SEPARATOR = "--";

export interface ParsedEffortRowId {
  baseId: string;
  effort: string;
}

export type EffortRowKnownIds = ReadonlySet<string> | ((id: string) => boolean);

interface EffortRowOptions {
  knownIds?: EffortRowKnownIds;
  table?: CursorEffortTable | null;
  supportsReasoning?: boolean;
  listedEfforts?: (baseId: string) => readonly string[] | undefined;
}

function providerTargetListsNewEffort(
  providerName: string,
  provider: OcxProviderConfig,
  modelId: string,
  config: OcxConfig,
  effort: string,
): boolean {
  const own = Object.hasOwn(config.providers, providerName) ? config.providers[providerName] : undefined;
  const effectiveProvider = own ?? provider;
  if (modelInList(effectiveProvider.noReasoningModels, modelId)) return false;
  const custom = config.customModels?.find(model => model.provider === providerName && model.modelId === modelId);
  const lists = [
    custom?.reasoningEfforts,
    modelRecordValue(own?.modelReasoningEfforts, modelId) ?? own?.reasoningEfforts,
    modelRecordValue(provider.modelReasoningEfforts, modelId) ?? provider.reasoningEfforts,
  ].filter((list): list is string[] => list !== undefined);
  if (lists[0]?.length === 0) return false;
  const wireMap = reasoningEffortMapFor(effectiveProvider, modelId);
  if (lists.some(list => list.includes(effort)) || (wireMap && Object.hasOwn(wireMap, effort) && !isReasoningEffortOmitted(wireMap[effort]))) return true;
  if (configuredReasoningEfforts(effectiveProvider, modelId, { refreshMetadata: false })?.includes(effort)) return true;
  const cached = getRoutingCached(providerName, () => routedCatalogAuthority(providerName, effectiveProvider));
  const row = cached?.find(model => model.id === modelId);
  if (!row) return false;
  return reportedReasoningEfforts(row)?.includes(effort) === true || row.reasoningEfforts?.includes(effort) === true;
}

function isEffortRowSuffixSafe(effort: string): boolean {
  return effort !== "none" && effort !== "fast" && !effort.includes(EFFORT_ROW_SEPARATOR);
}

function isNewEffortListedForBaseId(baseId: string, effort: string, config: OcxConfig): boolean {
  const comboId = resolveComboId(config, baseId);
  const combo = comboId ? config.combos?.[comboId] : undefined;
  if (combo) {
    return (combo.targets ?? []).some(target => {
      const resolved = resolveComboTargetProvider(config, target);
      return resolved.provider
        ? providerTargetListsNewEffort(resolved.providerName, resolved.provider, target.model, config, effort)
        : false;
    });
  }
  try {
    const route = previewRouteModel(config, baseId);
    return providerTargetListsNewEffort(route.providerName, route.provider, route.modelId, config, effort);
  } catch {
    return false;
  }
}

export function isKnownId(knownIds: EffortRowKnownIds | undefined, id: string): boolean {
  return typeof knownIds === "function"
    ? knownIds(id)
    : knownIds?.has(id) === true || knownIds?.has(id.toLowerCase()) === true;
}

function effortRowId(baseId: string, effort: string): string {
  return `${baseId}${EFFORT_ROW_SEPARATOR}${effort}`;
}

/**
 * Exact configured/public ids that must beat the synthetic terminal-suffix grammar.
 * This is request-local because live-model cache contents can change while the server runs.
 */
export function knownEffortRowIds(config: OcxConfig): Set<string> {
  const ids = new Set<string>();
  const addAlias = (id: string): void => {
    ids.add(id);
    // Model aliases are resolved case-insensitively. Preserve that contract here so an
    // alias cannot be mistaken for a synthetic effort row before ordinary routing runs.
    ids.add(id.toLowerCase());
  };
  for (const [providerName, provider] of Object.entries(config.providers)) {
    const known = [...knownModelIdsForProvider(providerName, provider, config), ...coldRosterIds(providerName, provider)];
    const namespaces = [providerName, provider.alias].filter((value): value is string => (
      typeof value === "string" && value.length > 0
    ));
    for (const id of known) {
      ids.add(id);
      ids.add(routedSlug(providerName, id));
      for (const namespace of namespaces) ids.add(`${namespace}/${id}`);
    }
    for (const alias of Object.values(provider.modelAliases ?? {})) {
      addAlias(alias);
      for (const namespace of namespaces) addAlias(`${namespace}/${alias}`);
    }
  }
  for (const [id, combo] of Object.entries(config.combos ?? {})) {
    ids.add(comboModelId(id));
    ids.add(comboPublicModelId(id, combo));
  }
  for (const [id, profile] of Object.entries(config.routingProfiles ?? {})) {
    ids.add(policyModelId(id));
    ids.add(policyPublicModelId(id, profile));
  }
  return ids;
}

export function loadDetectedCursorEffortTable(): CursorEffortTable | null {
  const privateInference = detectCursorInstalls().find(install => install.build === "private-inference");
  return loadCursorEffortTable(privateInference);
}

export function parseEffortRowId(
  id: string,
  config: Pick<OcxConfig, "cursorEffortRows"> & Partial<OcxConfig>,
  options: EffortRowOptions = {},
): ParsedEffortRowId | null {
  if (config.cursorEffortRows !== true || isKnownId(options.knownIds, id)) return null;

  const separator = id.lastIndexOf(EFFORT_ROW_SEPARATOR);
  if (separator <= 0) return null;
  const baseId = id.slice(0, separator);
  const effort = id.slice(separator + EFFORT_ROW_SEPARATOR.length);
  // "none", "fast" (reserved for the Fast selector), and names carrying "--" are never published or parsed as effort rows.
  if (!isEffortRowSuffixSafe(effort)) return null;
  if (!isDeclaredReasoningEffort(effort)) {
    if (!isNewReasoningLevel(effort)) return null;
    const listed = options.listedEfforts
      ? options.listedEfforts(baseId)?.includes(effort) === true
      : config.providers !== undefined && isNewEffortListedForBaseId(baseId, effort, config as OcxConfig);
    if (!listed) return null;
  }
  if (predictCursorEffort(baseId, options.table ?? null, options.supportsReasoning).ladder !== null) {
    return null;
  }
  return { baseId, effort };
}

export function parseRequestEffortRowId(id: string, config: OcxConfig): ParsedEffortRowId | null {
  if (config.cursorEffortRows !== true) return null;
  // Ordinary ids carry no separator; bail before the known-id scan and install detection so
  // the flag costs nothing on the request path for models that are not effort rows.
  if (id.lastIndexOf(EFFORT_ROW_SEPARATOR) <= 0) return null;
  return parseEffortRowId(id, config, {
    knownIds: knownEffortRowIds(config),
    table: loadDetectedCursorEffortTable(),
  });
}

export function expandCursorEffortRow<T extends { id: string }>(
  row: T,
  efforts: readonly string[] | undefined,
  config: Pick<OcxConfig, "cursorEffortRows">,
  options: EffortRowOptions = {},
): T[] {
  if (config.cursorEffortRows !== true) return [row];

  const supported = canonicalizeListedReasoningLevels(
    (efforts ?? []).filter(effort => isEffortRowSuffixSafe(effort) && isListableReasoningLevel(effort)),
  );
  const supportsReasoning = options.supportsReasoning ?? supported.length > 0;
  if (predictCursorEffort(row.id, options.table ?? null, supportsReasoning).ladder !== null) {
    return [row];
  }
  return [
    row,
    ...supported
      .map(effort => effortRowId(row.id, effort))
      .filter(id => !isKnownId(options.knownIds, id))
      .map(id => ({ ...row, id })),
  ];
}
