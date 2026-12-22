import { createHash } from "node:crypto";
import type { OcxConfig } from "../types";
import { hasRoutedSlug, routedSlug, slugEquals } from "./slug-codec";
import {
  antigravityEffortFamilyIds, antigravityFamilyDisabled,
  type AntigravityEffortFamilyRow,
} from "./antigravity-effort-families";

export const MODEL_REMOVAL_GRACE_FETCHES = 3;
export const MAX_KNOWN_MODELS_PER_PROVIDER = 2_000;
/**
 * Removed history has its own bound, so accumulated history can never stop a live roster from being
 * tracked. `removed` is kept in removal order and the oldest ids are dropped first.
 */
export const MAX_REMOVED_MODELS_PER_PROVIDER = 2_000;
export const MAX_RECENT_ARRIVALS_PER_PROVIDER = 50;

export type KnownModelBaseline = NonNullable<NonNullable<OcxConfig["modelDiscovery"]>["knownModels"]>[string];
/**
 * `on` keeps arrivals visible, `off` disables them, and `admit` (#8236) appends them to a
 * provider's custom `selectedModels` so a curated picker gains new releases. `admit` touches
 * only custom selections: a preset owns which flagships arrive, and a provider without a
 * selection already shows every arrival.
 */
export type NewModelPolicy = "on" | "off" | "admit";

/**
 * Which side of the reconciliation is running.
 *
 * `converge` (the default) is the catalog convergence cycle: it advances the removal grace and
 * retires ids missing for {@link MODEL_REMOVAL_GRACE_FETCHES} cycles. `discovery` is the HTTP read
 * side (GET /v1/models), which is polled far more often than convergence runs; it absorbs genuine
 * arrivals and reappearances but never advances removal accounting, so a transiently absent id
 * cannot be retired by repeated polls.
 */
export type NewModelPolicyMode = "converge" | "discovery";

export interface NewModelPolicyResult {
  newIds: string[];
  nextBaseline: KnownModelBaseline;
  slugsToDisable: string[];
  /** New ids to append to a custom selection; only under `admit`. */
  idsToAdmit: string[];
  arrivals: Array<{ id: string; at: string }>;
  overflow: boolean;
}

/**
 * Whether a transition actually changes persisted state.
 *
 * `updatedAt` moves on every successful fetch, so comparing whole baselines would report a
 * change every time and rewrite config.json on every catalog convergence — a write amplification
 * that also churns the config generation other writers revalidate against. Only the fields that
 * carry meaning are compared.
 */
function baselineDiffers(prior: KnownModelBaseline | undefined, next: KnownModelBaseline): boolean {
  if (!prior) return true;
  // Settle an oversized older baseline now: left unmarked, it would absorb the next real arrival too.
  if (next.separateLimits === true && frozenByCombinedLimit(prior, next.ids)) return true;
  const sameList = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every((value, index) => value === b[index]);
  if (prior.endpoint !== next.endpoint) return true;
  if (!sameList(prior.ids, next.ids) || !sameList(prior.removed, next.removed)) return true;
  if (!sameList(prior.unlisted ?? [], next.unlisted ?? [])) return true;
  const priorMissing = prior.missing ?? {};
  const nextMissing = next.missing ?? {};
  const keys = new Set([...Object.keys(priorMissing), ...Object.keys(nextMissing)]);
  for (const key of keys) if (priorMissing[key] !== nextMissing[key]) return true;
  return false;
}

/**
 * Older builds stopped saving a provider once its active and removed ids passed one shared limit.
 * Models that arrived after that have been visible ever since and may be in use, so the first refresh
 * takes the current roster as known: nothing is hidden, announced or added to a selection. The size
 * alone cannot tell, because a baseline saved with separate limits may legitimately be this large.
 */
function frozenByCombinedLimit(prior: KnownModelBaseline, discovered: readonly string[]): boolean {
  if (prior.separateLimits === true) return false;
  return new Set([...prior.ids, ...discovered]).size + new Set(prior.removed).size > MAX_KNOWN_MODELS_PER_PROVIDER;
}

/** Drop the oldest ids first, and ids the user disabled only when nothing else is left to drop. */
function boundedHistory(removed: string[], provider: string, disabledModels: readonly string[] = []): string[] {
  let excess = removed.length - MAX_REMOVED_MODELS_PER_PROVIDER;
  if (excess <= 0) return removed;
  const disabled = new Set(disabledModels);
  const kept = removed.filter(id => hasRoutedSlug(disabled, provider, id) || excess-- <= 0);
  return kept.slice(-MAX_REMOVED_MODELS_PER_PROVIDER);
}

/** Pure successful-discovery transition. An absent baseline bootstraps without hiding anything. */
export function applyNewModelPolicy(options: {
  provider: string;
  discoveredIds: Iterable<string>;
  baseline?: KnownModelBaseline;
  policy: NewModelPolicy;
  hasSelectedModels?: boolean;
  /** A non-empty selection that is not preset-derived; the only kind `admit` widens. */
  customSelection?: boolean;
  /**
   * The user's current disables. An unknown id already listed here (its removed history was dropped,
   * or it was disabled by hand) is absorbed silently: it is neither announced nor admitted.
   */
  disabledModels?: readonly string[];
  now: string;
  /** See {@link NewModelPolicyMode}; defaults to `converge`. */
  mode?: NewModelPolicyMode;
}): NewModelPolicyResult {
  const discovered = [...new Set(options.discoveredIds)].sort();
  const prior = options.baseline;
  // An oversized roster is never saved, so every poll lands here again: answer before any per-id work.
  if (discovered.length > MAX_KNOWN_MODELS_PER_PROVIDER) {
    return {
      newIds: [],
      nextBaseline: prior ?? { ids: discovered, removed: [], updatedAt: options.now, separateLimits: true },
      slugsToDisable: [], idsToAdmit: [], arrivals: [], overflow: true,
    };
  }
  if (!prior) {
    return {
      newIds: [],
      nextBaseline: { ids: discovered, removed: [], updatedAt: options.now, separateLimits: true },
      slugsToDisable: [], idsToAdmit: [], arrivals: [], overflow: false,
    };
  }
  const active = new Set(prior.ids);
  const removed = new Set(prior.removed);
  const seen = new Set(discovered);
  const candidates = frozenByCombinedLimit(prior, discovered)
    ? [] : discovered.filter(id => !active.has(id) && !removed.has(id));
  const disabled = candidates.length && options.disabledModels?.length ? new Set(options.disabledModels) : undefined;
  const newIds = disabled ? candidates.filter(id => !hasRoutedSlug(disabled, options.provider, id)) : candidates;
  // Active membership wins over stale history, including overlaps loaded from disk.
  for (const id of active) removed.delete(id);
  const missing: Record<string, number> = {};
  // Read-side discovery must not advance the removal grace: a per-poll increment would retire a
  // transiently absent id after three polls. Absence keeps its recorded count (and a reappearance
  // clears it) instead of moving toward `removed`.
  const discovery = options.mode === "discovery";
  for (const id of active) {
    if (seen.has(id)) continue;
    if (discovery) {
      const priorCount = prior.missing?.[id];
      if (priorCount !== undefined) missing[id] = priorCount;
      continue;
    }
    const count = (prior.missing?.[id] ?? 0) + 1;
    if (count >= MODEL_REMOVAL_GRACE_FETCHES) {
      active.delete(id);
      removed.add(id);
    } else missing[id] = count;
  }
  for (const id of discovered) { active.add(id); removed.delete(id); }
  // Reads never retire an absent id, so changing rosters could grow the saved list without end.
  // Past the limit, absent ids move to history, longest-missing first. They return without an arrival.
  if (active.size > MAX_KNOWN_MODELS_PER_PROVIDER) {
    const absent = [...active].filter(id => !seen.has(id)).sort((a, b) => (missing[b] ?? 0) - (missing[a] ?? 0));
    for (const id of absent.slice(0, active.size - MAX_KNOWN_MODELS_PER_PROVIDER)) {
      active.delete(id); removed.add(id); delete missing[id];
    }
  }
  const retainedRemoved = boundedHistory([...removed], options.provider, options.disabledModels);
  const arrivals = newIds.map(id => ({ id, at: options.now }));
  return {
    newIds,
    nextBaseline: {
      ids: [...active].sort(), removed: retainedRemoved, updatedAt: options.now, separateLimits: true,
      ...(Object.keys(missing).length ? { missing } : {}),
    },
    // A non-empty preset/custom allowlist already excludes arrivals. This explicit no-op is
    // deliberate: preset mode owns which matching flagships arrive on.
    slugsToDisable: options.policy === "off" && !options.hasSelectedModels
      ? newIds.map(id => routedSlug(options.provider, id)) : [],
    idsToAdmit: options.policy === "admit" && options.customSelection === true ? newIds : [],
    arrivals,
    overflow: false,
  };
}

/** A digest, because the path of a configured base URL can itself be a credential. */
function endpointDigest(baseUrl: string | undefined): string | undefined {
  if (!baseUrl) return undefined;
  return createHash("sha256").update(baseUrl.trim().replace(/\/+$/, "")).digest("hex");
}

/**
 * After a base URL change, ids only the old endpoint listed become history at once. They are not
 * models the new endpoint stopped listing, so they get no removal grace. Both lists already count
 * as known, so this announces, hides and admits nothing.
 */
function baselineForEndpoint(
  baseline: KnownModelBaseline | undefined,
  endpoint: string | undefined,
  discoveredIds: readonly string[],
): KnownModelBaseline | undefined {
  if (!baseline?.endpoint || baseline.endpoint === endpoint) return baseline;
  const listed = new Set(discoveredIds);
  return {
    ...baseline,
    ids: baseline.ids.filter(id => listed.has(id)),
    removed: [...new Set([...baseline.removed, ...baseline.ids.filter(id => !listed.has(id))])],
  };
}

/**
 * Ids the provider's current base URL returned in its last successful discovery. This is what the
 * live roster held before a restart, so it leaves out ids still in `ids` only for removal grace.
 */
export function lastListedModelIds(
  config: Pick<OcxConfig, "modelDiscovery">,
  provider: string,
  baseUrl: string,
): string[] {
  const baseline = config.modelDiscovery?.knownModels?.[provider];
  if (!baseline?.endpoint || baseline.endpoint !== endpointDigest(baseUrl)) return [];
  const unlisted = new Set(baseline.unlisted);
  return baseline.ids.filter(id => !unlisted.has(id));
}

export function effectiveNewModelPolicy(config: OcxConfig, provider: string): NewModelPolicy {
  const local = config.providers[provider]?.newModelPolicy;
  if (local === "on" || local === "off" || local === "admit") return local;
  return config.modelDiscovery?.newModelPolicy ?? "on";
}

/** Normalize policy identities only; the original rows and saved wire selections stay intact. */
function normalizeEffortFamilies(config: OcxConfig, provider: string, rows: AntigravityEffortFamilyRow[]) {
  const aliases = new Map<string, string>();
  const inheritedDisables: string[] = [];
  const bases = new Set(rows.filter(row => antigravityEffortFamilyIds(row)).map(row => row.id));
  for (const row of rows) {
    const ids = antigravityEffortFamilyIds(row);
    if (!ids) continue;
    for (const id of ids) if (!bases.has(id)) aliases.set(id, row.id);
    if (antigravityFamilyDisabled(config, row, rows)
      && !config.disabledModels?.some(slug => slugEquals(slug, provider, row.id))) {
      inheritedDisables.push(routedSlug(provider, row.id));
    }
  }
  const normalize = (id: string) => aliases.get(id) ?? id;
  const normalizeIds = (ids: string[]) => [...new Set(ids.map(normalize))].sort();
  const prior = config.modelDiscovery?.knownModels?.[provider];
  let baseline = prior;
  if (prior && aliases.size) {
    const missing: Record<string, number> = {};
    for (const [id, count] of Object.entries(prior.missing ?? {})) {
      const key = normalize(id);
      // A family cannot disappear sooner than its least-missing known tier.
      missing[key] = Math.min(missing[key] ?? count, count);
    }
    baseline = { ...prior, ids: normalizeIds(prior.ids), removed: [...new Set(prior.removed.map(normalize))],
      ...(Object.keys(missing).length ? { missing } : {}) };
  }
  return { discoveredIds: normalizeIds(rows.map(row => row.id)), baseline, inheritedDisables };
}

/** Apply authoritative provider rows to a mutable convergence copy; degraded providers are omitted. */
export function reconcileSuccessfulModelDiscoveries(options: {
  config: OcxConfig;
  models: Iterable<AntigravityEffortFamilyRow>;
  authoritativeProviders: Iterable<string>;
  now: string;
  /** See {@link NewModelPolicyMode}; defaults to `converge`. */
  mode?: NewModelPolicyMode;
}): boolean {
  const byProvider = new Map<string, AntigravityEffortFamilyRow[]>();
  for (const model of options.models) {
    if (model.custom || model.catalogKind === "custom-model-v1") continue;
    const rows = byProvider.get(model.provider) ?? [];
    rows.push(model); byProvider.set(model.provider, rows);
  }
  let changed = false;
  for (const provider of options.authoritativeProviders) {
    const configured = options.config.providers[provider];
    if (!configured || configured.liveModels === false) continue;
    const { discoveredIds, baseline: saved, inheritedDisables } = normalizeEffortFamilies(
      options.config, provider, byProvider.get(provider) ?? [],
    );
    const endpoint = endpointDigest(configured.baseUrl);
    const baseline = baselineForEndpoint(saved, endpoint, discoveredIds);
    const discovery = options.config.modelDiscovery ??= {};
    const known = discovery.knownModels ??= {};
    const result = applyNewModelPolicy({
      provider, discoveredIds, baseline,
      disabledModels: options.config.disabledModels,
      policy: effectiveNewModelPolicy(options.config, provider),
      hasSelectedModels: (configured.selectedModels?.length ?? 0) > 0,
      customSelection: (configured.selectedModels?.length ?? 0) > 0 && configured.modelPreset?.mode !== "preset",
      now: options.now,
      mode: options.mode,
    });
    if (result.overflow) {
      // The new list is too long to save, so the saved one no longer says what was listed last.
      const outdated = known[provider];
      if (outdated?.endpoint) {
        known[provider] = { ...outdated, endpoint: undefined, unlisted: undefined };
        changed = true;
      }
      continue;
    }
    const priorBaseline = known[provider];
    // `missing` cannot say this: a read keeps an id it did not see without starting its count.
    const listed = new Set(discoveredIds);
    const unlisted = result.nextBaseline.ids.filter(id => !listed.has(id));
    const nextBaseline: KnownModelBaseline = {
      ...result.nextBaseline,
      ...(endpoint ? { endpoint, ...(unlisted.length ? { unlisted } : {}) } : {}),
    };
    const baselineChanged = baselineDiffers(priorBaseline, nextBaseline);
    known[provider] = nextBaseline;
    // Keep the previous timestamp when nothing else moved, so a steady-state roster does not
    // make the baseline look dirty on the next comparison either.
    if (!baselineChanged && priorBaseline) known[provider] = priorBaseline;
    const slugsToDisable = [...result.slugsToDisable, ...inheritedDisables];
    if (slugsToDisable.length) {
      const disabled = options.config.disabledModels ??= [];
      for (const slug of slugsToDisable) {
        if (disabled.includes(slug)) continue;
        disabled.push(slug);
        changed = true;
      }
    }
    if (result.idsToAdmit.length) {
      const selected = configured.selectedModels ??= [];
      for (const id of result.idsToAdmit) if (!selected.includes(id)) selected.push(id);
      changed = true;
    }
    if (result.arrivals.length) {
      const recent = discovery.recentArrivals ??= {};
      // Recorded so the status can tell a policy disable from the user's own (#8236); rows from
      // before these fields keep reading as auto-disabled.
      const policyDisabled = new Set(result.slugsToDisable);
      const admitted = new Set(result.idsToAdmit);
      const rows = result.arrivals.map(row => ({
        ...row,
        ...(admitted.has(row.id) ? { admitted: true } : {}),
        disabledByPolicy: policyDisabled.has(routedSlug(provider, row.id)),
      }));
      recent[provider] = [...(recent[provider] ?? []), ...rows]
        .slice(-MAX_RECENT_ARRIVALS_PER_PROVIDER);
      changed = true;
    }
    if (baselineChanged) changed = true;
  }
  return changed;
}
