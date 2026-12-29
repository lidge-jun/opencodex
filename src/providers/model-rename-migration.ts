// Registry model renames do not reach a saved provider config on their own.

import { PROVIDER_REGISTRY, normalizedProviderEndpoint } from "./registry";
import { KIMI_API_K31_REASONING_EFFORT_MAP, MINIMAX_M31_FLASH, MINIMAX_M31_FLASH_PREVIEW_RETIRED } from "./registry/model-seeds";
import { MODEL_KEYED_RECORDS, MODEL_ID_LISTS, MODEL_ID_SCALARS, MODEL_NESTED_RECORDS } from "./model-rename-fields";
import { providerConfigSeed } from "./derive";
import { budgetCoversDestination, budgetModelKey } from "../server/api-key-budgets/policy";
import type { OcxConfig, OcxProviderConfig } from "../types";

export interface ModelRename {
  /** Registry provider id whose saved rows may carry the retired model id. */
  provider: string;
  from: string;
  to: string;
  /** Why the vendor retired it, for the startup warning and future readers. */
  reason: string;
  /** Drop the retired key from `modelReasoningEffortMap` instead of renaming it. */
  dropReasoningEffortMap?: boolean;
  /** Remove both the retired id and its replacement from `noReasoningModels`. */
  dropNoReasoningModels?: boolean;
  /** Refresh exact registry defaults already saved under the replacement id. */
  targetSeedRefresh?: {
    /** Refresh only values carried over from the retired id. */
    onlyTransferred?: boolean;
    contextWindow?: { from: number; to: number };
    reasoning?: {
      fromEfforts: readonly string[];
      toEfforts: readonly string[];
      defaultEffort: string;
      effortMap: Readonly<Record<string, string>>;
    };
  };
}

const KIMI_K28_ALIAS = "kimi-for-coding";
const KIMI_RETIRED_CODING_IDS = [
  "kimi-k2.7-code",
  "kimi-k2.7-code-highspeed",
  "kimi-k2.6",
  "kimi-k2.5",
] as const;
const KIMI_K28_TARGET_SEED_REFRESH: NonNullable<ModelRename["targetSeedRefresh"]> = {
  contextWindow: { from: 262_144, to: 1_048_576 },
  reasoning: {
    fromEfforts: [],
    toEfforts: ["low", "high", "max"],
    defaultEffort: "max",
    effortMap: { none: "none", low: "low", medium: "high", high: "high", xhigh: "max", max: "max" },
  },
};

function kimiCodingRenames(provider: "kimi" | "kimi-code", endpoint: string): ModelRename[] {
  return KIMI_RETIRED_CODING_IDS.map(from => ({
    provider,
    from,
    to: KIMI_K28_ALIAS,
    reason: `Moonshot retired the k2.x coding ids from the ${endpoint}; kimi-for-coding is the stable alias the endpoint still serves`,
    dropNoReasoningModels: true,
    targetSeedRefresh: KIMI_K28_TARGET_SEED_REFRESH,
  }));
}

/** Renames already applied to `PROVIDER_REGISTRY`. */
export const MODEL_RENAMES: readonly ModelRename[] = [
  {
    provider: "alibaba-token-plan",
    from: "qwen3.8-max-preview",
    to: "qwen3.8-max",
    reason: "Alibaba shipped Qwen3.8-Max as stable and documents the preview endpoint as liable to be taken offline once preview concludes",
  },
  {
    provider: "alibaba-token-plan-intl",
    from: "qwen3.8-max-preview",
    to: "qwen3.8-max",
    reason: "Alibaba shipped Qwen3.8-Max as stable and documents the preview endpoint as liable to be taken offline once preview concludes",
  },
  // Kimi coding renames. Moonshot retired the k2.x ids from the subscription/coding endpoint when K2.8
  // Preview shipped (live /coding/v1/models lists only kimi-for-coding[-highspeed], k3, k3-256k);
  // kimi-for-coding is the stable alias the endpoint still serves and currently routes to K2.8 Preview.
  ...kimiCodingRenames("kimi", "subscription endpoint after K2.8 Preview shipped"),
  ...kimiCodingRenames("kimi-code", "coding endpoint after K2.8 Preview shipped"),
  {
    provider: "moonshot",
    from: "kimi-k2.5",
    to: "kimi-k3.1-pro",
    // Verified 2026-10-28: https://platform.kimi.ai/docs/models.md
    reason: "Moonshot discontinued K2.5 on 2026-08-31 and recommends K3.1 Pro for API users",
    dropNoReasoningModels: true,
    targetSeedRefresh: {
      onlyTransferred: true,
      contextWindow: { from: 262_144, to: 1_048_576 },
      reasoning: {
        fromEfforts: [],
        toEfforts: ["low", "high", "max"],
        defaultEffort: "max",
        effortMap: KIMI_API_K31_REASONING_EFFORT_MAP,
      },
    },
  },
  {
    provider: "google",
    from: "gemini-4-argon",
    to: "gemini-4-carbon",
    reason: "Google deprecated Gemini 4 Argon for AI Studio on 2026-12-15 and routes existing-project requests to Gemini 4 Carbon",
  },
  // Antigravity Flash generations.
  ...(["gemini-3.6-flash", "gemini-3.6-flash-low", "gemini-3.6-flash-medium", "gemini-3.6-flash-high",
    "gemini-3.5-flash-extra-low", "gemini-3.5-flash-low", "gemini-3.5-flash-mid", "gemini-3.5-flash-high",
    "gemini-3-flash-agent"] as const).map(from => ({
    provider: "google-antigravity",
    from,
    to: "gemini-3.8-flash",
    reason: "Google retires the previous Antigravity Flash generation from Cloud Code Assist when its successor ships, so the saved id no longer resolves to a live model",
    // The retired Flash tiers were wire ids, so any saved per-model record keyed by one
    // may also hold one as a value. 3.8 resolves tiers from its own suffix ladder instead.
    dropReasoningEffortMap: true,
  })),
  // MiniMax shipped M3.1-Flash as generally available on 2026-10-19 and retired the preview
  // id, so a saved MiniMax-M3.1-Flash-Preview selection would answer model-not-found. The
  // stale-roster refresh only matches exact old seeds; this repairs the preview id itself.
  ...(["minimax", "minimax-cn"] as const).map(provider => ({
    provider,
    from: MINIMAX_M31_FLASH_PREVIEW_RETIRED,
    to: MINIMAX_M31_FLASH,
    reason: "MiniMax shipped M3.1-Flash as generally available and retired the preview id",
  })),
];

function renameInList(value: unknown, from: string, to: string): string[] | null {
  if (!Array.isArray(value) || !value.includes(from)) return null;
  const seen = new Set<string>();
  const next: string[] = [];
  // Rename in place to preserve ordering, and collapse a duplicate if the target
  // id was already present alongside the retired one.
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const mapped = entry === from ? to : entry;
    if (seen.has(mapped)) continue;
    seen.add(mapped);
    next.push(mapped);
  }
  return next;
}

function dropRenamedIdsFromList(
  value: unknown,
  from: string,
  to: string,
  dropStaleTarget: boolean,
  keepTarget = false,
): string[] | null {
  if (!Array.isArray(value)) return null;
  const hasRetired = value.includes(from);
  if (!hasRetired && !(dropStaleTarget && !keepTarget && value.includes(to))) return null;
  return value.filter(entry => typeof entry === "string" && entry !== from && (keepTarget || entry !== to));
}

function renameInRecord(value: unknown, from: string, to: string): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!(from in record)) return null;
  const next: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    const mapped = key === from ? to : key;
    if (mapped in next) continue;
    // An explicit entry already saved under the new id is the newer intent.
    next[mapped] = key === from && to in record ? record[to] : entry;
  }
  return next;
}

/** Probe provenance labels the declaration it was written with. */
function renameProbeRecord(
  value: unknown,
  from: string,
  to: string,
  targetDeclares: { inputModalities: boolean; reasoningEfforts: boolean },
): Record<string, unknown> | null {
  const next = renameInRecord(value, from, to);
  if (!next || to in (value as Record<string, unknown>)) return next;
  const moved = next[to];
  if (!moved || typeof moved !== "object" || Array.isArray(moved)) return next;
  const kept: Record<string, unknown> = { ...moved as Record<string, unknown> };
  if (targetDeclares.inputModalities) delete kept.inputModalities;
  if (targetDeclares.reasoningEfforts) delete kept.reasoningEfforts;
  if (kept.inputModalities === true || kept.reasoningEfforts === true) next[to] = kept;
  else delete next[to];
  return next;
}

/** Drop the retired key entirely, leaving any entry already saved under the new id. */
function dropFromRecord(value: unknown, from: string): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!(from in record)) return null;
  const next: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (key === from) continue;
    next[key] = entry;
  }
  return next;
}

function sameStringArray(value: unknown, expected: readonly string[]): boolean {
  return Array.isArray(value)
    && value.length === expected.length
    && value.every((entry, index) => entry === expected[index]);
}

function targetReasoningMatchesStaleSeed(row: Record<string, unknown>, rename: ModelRename): boolean {
  const reasoning = rename.targetSeedRefresh?.reasoning;
  const efforts = row.modelReasoningEfforts as Record<string, unknown> | undefined;
  return !!reasoning && !!efforts && sameStringArray(efforts[rename.to], reasoning.fromEfforts);
}

function clearReasoningProbeFlag(row: Record<string, unknown>, modelId: string): void {
  const probes = row.modelCapabilityProbes;
  if (!probes || typeof probes !== "object" || Array.isArray(probes)) return;
  const record = probes as Record<string, unknown>;
  const entry = record[modelId];
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
  const kept: Record<string, unknown> = { ...entry as Record<string, unknown> };
  delete kept.reasoningEfforts;
  if (kept.inputModalities === true) record[modelId] = kept;
  else delete record[modelId];
  if (Object.keys(record).length === 0) delete row.modelCapabilityProbes;
}

/** Refresh only exact defaults emitted by the previous registry; preserve user overrides. */
function refreshTargetSeed(
  row: Record<string, unknown>, rename: ModelRename, savedBefore: { window: boolean; efforts: boolean },
): boolean {
  const refresh = rename.targetSeedRefresh;
  if (!refresh) return false;
  let changed = false;

  const windows = row.modelContextWindows as Record<string, unknown> | undefined;
  if (windows && refresh.contextWindow && windows[rename.to] === refresh.contextWindow.from
    && !(refresh.onlyTransferred && savedBefore.window)) {
    windows[rename.to] = refresh.contextWindow.to;
    changed = true;
  }

  const reasoning = refresh.reasoning;
  if (refresh.onlyTransferred && savedBefore.efforts) return changed;
  const efforts = row.modelReasoningEfforts as Record<string, unknown> | undefined;
  if (!reasoning || !efforts || !sameStringArray(efforts[rename.to], reasoning.fromEfforts)) return changed;
  efforts[rename.to] = [...reasoning.toEfforts];
  clearReasoningProbeFlag(row, rename.to);

  const defaults = (row.modelDefaultReasoningEfforts ??= {}) as Record<string, unknown>;
  if (!(rename.to in defaults)) defaults[rename.to] = reasoning.defaultEffort;
  const maps = (row.modelReasoningEffortMap ??= {}) as Record<string, unknown>;
  if (!(rename.to in maps)) maps[rename.to] = { ...reasoning.effortMap };
  return true;
}

/** `provider/model` rows in the top-level `disabledModels` list. */
function renameDisabledModels(config: OcxConfig, rename: ModelRename): boolean {
  const list = config.disabledModels;
  if (!Array.isArray(list)) return false;
  const retired = `${rename.provider}/${rename.from}`;
  if (!list.includes(retired)) return false;
  config.disabledModels = list.filter(entry => entry !== retired);
  return true;
}

/** API-key budgets that cover the retired id on this provider, bare or as `provider/model`. */
function renameBudgetModels(config: OcxConfig, rename: ModelRename, bareTargets: ReadonlyMap<string, BareBudgetTarget>): boolean {
  let renamed = false;
  const retiredKey = budgetModelKey(rename.from);
  for (const keyEntry of config.apiKeys ?? []) {
    for (const budget of keyEntry.budgets ?? []) {
      if (budget.model === undefined || !budgetCoversDestination(budget, rename.provider, rename.from)) continue;
      const model = budget.model.trim();
      const followsEveryProvider = budget.provider === undefined && budgetModelKey(model) === retiredKey;
      if (followsEveryProvider && bareTargets.get(retiredKey)?.to !== rename.to) continue;
      // Both forms end in the retired id; keep the budget's own `provider/` prefix, if any.
      budget.model = model.slice(0, model.length - rename.from.length) + rename.to;
      renamed = true;
    }
  }
  return renamed;
}

/** Whether a provider's saved row, a custom model on it, or its live model discovery names this model id. */
function providerNamesModel(config: OcxConfig, name: string, prov: OcxProviderConfig, id: string): boolean {
  const key = budgetModelKey(id);
  const names = (value: unknown) => typeof value === "string" && budgetModelKey(value) === key;
  const lists = (container: unknown) => Array.isArray(container) ? container.some(names)
    : !!container && typeof container === "object" && Object.keys(container).some(names);
  const row = prov as unknown as Record<string, unknown>;
  return MODEL_ID_SCALARS.some(field => names(row[field]))
    || [...MODEL_ID_LISTS, ...MODEL_KEYED_RECORDS].some(field => lists(row[field]))
    || (config.customModels ?? []).some(model => model.provider === name && names(model.modelId))
    || (config.modelDiscovery?.knownModels?.[name]?.ids ?? []).some(names);
}

/** Where a bare budget without a provider on a retired id moves, and whether keeping it warns. */
interface BareBudgetTarget {
  /** The id the budget moves to, or null when it stays on the retired id. */
  to: string | null;
  /** Whether the providers serving the retired id disagree, one renaming it and another keeping it or renaming it elsewhere. */
  warn: boolean;
}

/** Where a bare budget without a provider moves, per retired id (as a budget model key). */
function bareBudgetTargets(config: OcxConfig, renames: readonly ModelRename[]): Map<string, BareBudgetTarget> {
  const renamers = new Map<string, { from: string; targets: Map<string, string> }>();
  for (const rename of renames) {
    const prov = config.providers?.[rename.provider];
    if (!prov || !registrySeedsTarget(rename) || !providerStillMatchesRegistry(rename.provider, prov)) continue;
    const retiredKey = budgetModelKey(rename.from);
    const retired = renamers.get(retiredKey) ?? { from: rename.from, targets: new Map<string, string>() };
    retired.targets.set(rename.provider, rename.to);
    renamers.set(retiredKey, retired);
  }
  const bareTargets = new Map<string, BareBudgetTarget>();
  for (const [retiredKey, { from, targets }] of renamers) {
    const servingTargets = Object.entries(config.providers ?? {})
      .filter(([name, prov]) => providerNamesModel(config, name, prov, from))
      .map(([name]) => targets.get(name) ?? from);
    const agreed = new Set(servingTargets.length > 0 ? servingTargets : targets.values());
    const to = agreed.size === 1 ? [...agreed][0]! : null;
    bareTargets.set(retiredKey, { to: to === from ? null : to, warn: new Set(servingTargets).size > 1 });
  }
  return bareTargets;
}

/** A warning for each bare budget kept on its retired id because the providers serving it disagree. */
function keptBareBudgetWarnings(config: OcxConfig, bareTargets: ReadonlyMap<string, BareBudgetTarget>): string[] {
  const warnings: string[] = [];
  for (const keyEntry of config.apiKeys ?? []) {
    for (const budget of keyEntry.budgets ?? []) {
      if (budget.provider !== undefined || budget.model === undefined) continue;
      if (!bareTargets.get(budgetModelKey(budget.model))?.warn) continue;
      warnings.push(
        `API key "${keyEntry.name}" budget "${budget.id}" still names the retired "${budget.model.trim()}": `
        + "the configured providers serving it do not all rename it to the same id. Point the budget at "
        + "the intended model, or pin it to a provider.",
      );
    }
  }
  return warnings;
}

/** Only migrate a row that still points at the registry's own endpoint. */
function providerStillMatchesRegistry(name: string, prov: OcxProviderConfig): boolean {
  const entry = PROVIDER_REGISTRY.find(row => row.id === name);
  if (!entry) return false;
  if (!prov.baseUrl || !entry.baseUrl) return true;
  const choices = entry.baseUrlChoices?.map(choice => choice.baseUrl) ?? [];
  const known = [entry.baseUrl, ...choices]
    .filter((url): url is string => typeof url === "string")
    .map(normalizedProviderEndpoint);
  return known.includes(normalizedProviderEndpoint(prov.baseUrl));
}

/** Guard against a stale rename: only apply when the registry actually seeds `to`. */
function registrySeedsTarget(rename: ModelRename): boolean {
  const entry = PROVIDER_REGISTRY.find(row => row.id === rename.provider);
  return !!entry?.models?.includes(rename.to);
}

/** The row the registry contributes to a saved config, or `undefined` when it dropped the id. */
function registrySeed(provider: string): Record<string, unknown> | undefined {
  const entry = PROVIDER_REGISTRY.find(row => row.id === provider);
  return entry ? (providerConfigSeed(entry) as unknown as Record<string, unknown>) : undefined;
}

/** Whether a saved list or model-keyed record names this id at all. */
function publishes(container: unknown, id: string): boolean {
  if (Array.isArray(container)) return container.includes(id);
  if (!container || typeof container !== "object") return false;
  return id in (container as Record<string, unknown>);
}

/** Whether this field’s retired entry is registry residue rather than something to repair. */
function isRegistryResidue(
  seed: Record<string, unknown> | undefined,
  field: string,
  saved: unknown,
  rename: ModelRename,
): boolean {
  if (!seed) return false;
  return publishes(seed[field], rename.from) && publishes(saved, rename.to);
}

export interface ModelRenameProjection {
  config: OcxConfig;
  changed: boolean;
  warnings: string[];
}

/** Pure projection: apply every applicable rename and report what changed. */
export function projectModelRenames(
  config: OcxConfig,
  renames: readonly ModelRename[] = MODEL_RENAMES,
): ModelRenameProjection {
  const bareTargets = bareBudgetTargets(config, renames);
  const warnings = keptBareBudgetWarnings(config, bareTargets);
  let changed = false;

  for (const rename of renames) {
    const prov = config.providers?.[rename.provider];
    if (!prov) continue;
    if (!registrySeedsTarget(rename)) {
      warnings.push(
        `registry no longer seeds "${rename.to}" for "${rename.provider}"; skipping the `
        + `"${rename.from}" rename rather than writing an id the registry does not know.`,
      );
      continue;
    }
    if (!providerStillMatchesRegistry(rename.provider, prov)) continue;

    // Provider config is a closed interface, so index through one unknown-cast
    // view rather than casting at each assignment.
    const row = prov as unknown as Record<string, unknown>;
    const seed = registrySeed(rename.provider);
    const savedBefore = {
      window: publishes(row.modelContextWindows, rename.to),
      efforts: publishes(row.modelReasoningEfforts, rename.to),
    };
    // Read before the record loop renames `modelCapabilities` and `modelReasoningEfforts`.
    const targetDeclares = {
      inputModalities: publishes(row.modelCapabilities, rename.to),
      reasoningEfforts: publishes(row.modelReasoningEfforts, rename.to),
    };
    let touched = false;
    for (const field of MODEL_ID_LISTS) {
      if (isRegistryResidue(seed, field, row[field], rename)) continue;
      const next = rename.dropNoReasoningModels && field === "noReasoningModels"
        ? dropRenamedIdsFromList(
          row[field],
          rename.from,
          rename.to,
          targetReasoningMatchesStaleSeed(row, rename),
          // A successor classification saved before the migration is the user's, not registry residue.
          rename.targetSeedRefresh?.onlyTransferred === true,
        )
        : renameInList(row[field], rename.from, rename.to);
      if (!next) continue;
      row[field] = next;
      touched = true;
    }
    for (const field of MODEL_KEYED_RECORDS) {
      if (isRegistryResidue(seed, field, row[field], rename)) continue;
      const next = rename.dropReasoningEffortMap && field === "modelReasoningEffortMap"
        ? dropFromRecord(row[field], rename.from)
        : field === "modelCapabilityProbes"
          ? renameProbeRecord(row[field], rename.from, rename.to, targetDeclares)
          : renameInRecord(row[field], rename.from, rename.to);
      if (!next) continue;
      if (field === "modelCapabilityProbes" && Object.keys(next).length === 0) delete row[field];
      else row[field] = next;
      touched = true;
    }
    for (const field of MODEL_NESTED_RECORDS) {
      const container = row[field];
      if (!container || typeof container !== "object" || Array.isArray(container)) continue;
      const nested = container as Record<string, unknown>;
      const next = renameInRecord(nested.models, rename.from, rename.to);
      if (!next) continue;
      row[field] = { ...nested, models: next };
      touched = true;
    }
    for (const field of MODEL_ID_SCALARS) {
      if (row[field] !== rename.from) continue;
      row[field] = rename.to;
      touched = true;
    }
    if (renameDisabledModels(config, rename)) touched = true;
    if (renameBudgetModels(config, rename, bareTargets)) touched = true;
    if (touched && refreshTargetSeed(row, rename, savedBefore)) touched = true;

    if (touched) {
      changed = true;
      warnings.push(
        `renamed "${rename.provider}/${rename.from}" to "${rename.to}" in the saved config: ${rename.reason}.`,
      );
    }
  }

  return { config, changed, warnings };
}
