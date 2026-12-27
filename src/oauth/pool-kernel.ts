import { isAnthropicInstanceId, type AnthropicInstanceId } from "../providers/anthropic-instance-id";
import type { OcxAccountPoolRotationStrategy, OcxConfig } from "../types";
import type { GenerationContext } from "../lib/state-store-sweeper";
import { generationAlreadyReconciled } from "../lib/generation-fence";

export const POOL_KEY_CODEX = "codex";
export const POOL_KEY_ANTHROPIC = "anthropic";

/**
 * Whether generic OAuth pool strategies (`round-robin`, `fill-first`, `reset-first`,
 * `least-loaded`, `sticky-cache`) are active. Defaults to active unless explicitly set to `false`.
 */
export function isPoolKernelActive(config: Pick<OcxConfig, "pool"> | undefined): boolean {
  return config?.pool?.kernel !== false;
}

/**
 * Pool key for a generic OAuth provider. Namespaced so a provider can never collide
 * with the two dedicated kinds, and so `reconcilePoolRotationState` can recognise
 * the entry as sweepable rather than skipping it as unknown.
 */
export function genericPoolKey(providerName: string, family?: string): string {
  return family ? `generic:${providerName}:${family}` : `generic:${providerName}`;
}

interface SelectionState {
  activeKey?: string;
  successes: number;
  currentWeights: Map<string, number>;
  hasWeightedScores: boolean;
}

const selectionState = new Map<string, SelectionState>();
let lastReconciledGeneration = 0;

const DEFAULT_STICKY_LIMIT = 1;
const MIN_STICKY_LIMIT = 1;
const MAX_STICKY_LIMIT = 100;
const DEFAULT_STRATEGY: OcxAccountPoolRotationStrategy = "quota";
const VALID_STRATEGIES = new Set<OcxAccountPoolRotationStrategy>(["quota", "round-robin", "fill-first", "reset-near-weighted"]);

/** Selection order for an account with no stored preference: one flat tier. */
export const DEFAULT_ACCOUNT_PRIORITY = 0;
export const MIN_ACCOUNT_PRIORITY = -100;
export const MAX_ACCOUNT_PRIORITY = 100;

/** Strict parse for management APIs — returns null instead of defaulting. */
export function parseAccountPoolStrategy(raw: unknown): OcxAccountPoolRotationStrategy | null {
  if (typeof raw === "string" && VALID_STRATEGIES.has(raw as OcxAccountPoolRotationStrategy)) {
    return raw as OcxAccountPoolRotationStrategy;
  }
  return null;
}

/** Codex alone supports ordering by the next shared quota reset. */
export function parseCodexAccountPoolStrategy(raw: unknown): OcxAccountPoolRotationStrategy | "reset-first" | "preserve-long-quota" | null {
  return raw === "reset-first" || raw === "preserve-long-quota" ? raw : parseAccountPoolStrategy(raw);
}

export function normalizeCodexAccountPoolStrategy(raw: unknown): OcxAccountPoolRotationStrategy | "reset-first" | "preserve-long-quota" {
  return parseCodexAccountPoolStrategy(raw) ?? DEFAULT_STRATEGY;
}

/** Strict parse for management APIs — returns null instead of defaulting. */
export function parseAccountPoolStickyLimit(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= MIN_STICKY_LIMIT && raw <= MAX_STICKY_LIMIT) {
    return raw;
  }
  return null;
}

export function normalizeAccountPoolStrategy(raw: unknown): OcxAccountPoolRotationStrategy {
  return parseAccountPoolStrategy(raw) ?? DEFAULT_STRATEGY;
}

export function normalizeAccountPoolStickyLimit(raw: unknown): number {
  return parseAccountPoolStickyLimit(raw) ?? DEFAULT_STICKY_LIMIT;
}

/** Strict parse for management APIs — returns null instead of defaulting. */
export function parseAccountPriority(raw: unknown): number | null {
  if (
    typeof raw === "number"
    && Number.isInteger(raw)
    && raw >= MIN_ACCOUNT_PRIORITY
    && raw <= MAX_ACCOUNT_PRIORITY
  ) {
    return raw;
  }
  return null;
}

export function normalizeAccountPriority(raw: unknown): number {
  return parseAccountPriority(raw) ?? DEFAULT_ACCOUNT_PRIORITY;
}

/**
 * Narrow an already-eligible account list to the highest selection-order tier that
 * still has usable quota. Priority is an *ordering* boundary layered on top of
 * eligibility: it never admits an account the caller already filtered out, and it
 * never keeps the pool on a tier whose every member is drained.
 *
 * Contract (each clause is load-bearing for "no behavior change when unconfigured"):
 * - one distinct priority across `ids` (the unconfigured case) returns `ids` unchanged,
 *   so today's pick sequence is preserved byte for byte;
 * - input order is preserved inside the returned tier, which keeps the `__main__`
 *   head-of-list bias and the first-index tie-break used by SWRR/lowest-usage;
 * - every tier drained returns `ids` unchanged, reproducing today's
 *   stay-put-until-429 behavior rather than inventing a pick;
 * - a `pinnedId` that is present *and* has headroom lowers the ceiling to its own
 *   tier, which is what makes a manual "use this now" survive round-robin and
 *   fill-first without any mutable selection state. A drained or absent pin is
 *   ignored, so the pin expires on its own once the account crosses the threshold.
 */
export function selectPriorityTier(
  ids: readonly string[],
  priorityOf: (id: string) => number,
  hasHeadroom: (id: string) => boolean,
  pinnedId?: string,
): readonly string[] {
  // Readonly out as well as in: the no-change cases return the caller's own array, so a
  // mutating caller would corrupt its input in exactly the cases that must not change.
  const list = ids;
  if (list.length <= 1) return list;

  const priorities = list.map(priorityOf);
  const firstPriority = priorities[0]!;
  if (priorities.every(priority => priority === firstPriority)) return list;

  let ceiling = Number.POSITIVE_INFINITY;
  if (pinnedId !== undefined) {
    const pinnedIndex = list.indexOf(pinnedId);
    if (pinnedIndex >= 0 && hasHeadroom(pinnedId)) ceiling = priorities[pinnedIndex]!;
  }

  const tiers = [...new Set(priorities)].sort((a, b) => b - a);
  for (const tier of tiers) {
    if (tier > ceiling) continue;
    const members = list.filter((_, index) => priorities[index] === tier);
    if (members.some(hasHeadroom)) return members;
  }
  return list;
}

function getOrCreateState(poolKey: string): SelectionState {
  let state = selectionState.get(poolKey);
  if (!state) {
    state = { successes: 0, currentWeights: new Map(), hasWeightedScores: false };
    selectionState.set(poolKey, state);
  }
  return state;
}

function cloneSelectionState(state: SelectionState): SelectionState {
  return {
    activeKey: state.activeKey,
    successes: state.successes,
    currentWeights: new Map(state.currentWeights),
    hasWeightedScores: state.hasWeightedScores,
  };
}

function smoothWeightedIndex(ids: readonly string[], state: SelectionState, weights?: readonly number[]): number {
  let best = -1;
  let bestScore = Number.NEGATIVE_INFINITY;
  let total = 0;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i]!;
    const weight = weights?.[i] ?? 1;
    const score = (state.currentWeights.get(id) ?? 0) + weight;
    state.currentWeights.set(id, score);
    total += weight;
    if (score > bestScore) {
      best = i;
      bestScore = score;
    }
  }
  if (best >= 0) {
    const key = ids[best]!;
    state.currentWeights.set(key, (state.currentWeights.get(key) ?? 0) - total);
  }
  return best;
}

/**
 * Shared pick core. Mutates `state` the same way live resolve does; callers pass
 * either the live map entry or a scratch/clone for dry-run peek.
 */
function pickRoundRobinFromState(
  eligibleIds: readonly string[],
  stickyLimit: number,
  state: SelectionState,
  commitSticky: boolean,
  weightOf?: (id: string) => number,
): string | null {
  if (eligibleIds.length === 0) return null;

  const limit = normalizeAccountPoolStickyLimit(stickyLimit);
  const weights = weightOf && eligibleIds.map(id => weightOf(id));
  const weighted = weights?.some(weight => weight !== weights[0]) ?? false;
  // A completed weighted pick leaves scores that would skew a fresh equal cycle.
  if (state.hasWeightedScores && !weighted) {
    state.currentWeights.clear();
    state.hasWeightedScores = false;
  }

  if (state.activeKey && eligibleIds.includes(state.activeKey)) {
    return state.activeKey;
  }

  if (state.activeKey) {
    delete state.activeKey;
    state.successes = 0;
  }

  const index = smoothWeightedIndex(eligibleIds, state, weighted ? weights : undefined);
  state.hasWeightedScores = weighted;
  if (index < 0) return null;

  const picked = eligibleIds[index]!;
  if (commitSticky && limit > 1) {
    state.activeKey = picked;
    state.successes = 0;
  }
  return picked;
}

export function pickRoundRobinAccount(
  poolKey: string,
  eligibleIds: readonly string[],
  stickyLimit: number,
  weightOf?: (id: string) => number,
): string | null {
  return pickRoundRobinFromState(eligibleIds, stickyLimit, getOrCreateState(poolKey), true, weightOf);
}

/**
 * Dry-run of {@link pickRoundRobinAccount}: returns the same account resolve would
 * pick without advancing ring weights, activeKey, or successes.
 */
export function peekRoundRobinAccount(
  poolKey: string,
  eligibleIds: readonly string[],
  stickyLimit: number,
  weightOf?: (id: string) => number,
): string | null {
  const live = selectionState.get(poolKey);
  const scratch = live
    ? cloneSelectionState(live)
    : { successes: 0, currentWeights: new Map<string, number>(), hasWeightedScores: false };
  return pickRoundRobinFromState(eligibleIds, stickyLimit, scratch, false, weightOf);
}

export function notePoolRotationSuccess(
  poolKey: string,
  accountId: string,
  stickyLimit: number,
): void {
  const limit = normalizeAccountPoolStickyLimit(stickyLimit);
  const state = selectionState.get(poolKey);
  if (!state) return;
  if (state.activeKey !== accountId) {
    state.activeKey = accountId;
    state.successes = 0;
  }
  state.successes += 1;
  if (state.successes >= limit) {
    delete state.activeKey;
    state.successes = 0;
  }
}

export function notePoolRotationFailure(poolKey: string, accountId: string): void {
  const state = selectionState.get(poolKey);
  if (state?.activeKey === accountId) {
    delete state.activeKey;
    state.successes = 0;
  }
}

/**
 * Force the next sticky/RR pick onto `accountId` (manual dashboard selection).
 * Clears sticky success counters and ring weights so the seeded account is held
 * for the next new-session pick before ordinary rotation resumes.
 */
export function seedPoolRotationAccount(poolKey: string, accountId: string): void {
  const state = getOrCreateState(poolKey);
  state.activeKey = accountId;
  state.successes = 0;
  state.currentWeights.clear();
  state.hasWeightedScores = false;
}

export function clearPoolRotationState(poolKey?: string): void {
  if (poolKey === undefined) {
    selectionState.clear();
    return;
  }
  selectionState.delete(poolKey);
}

export function reconcilePoolRotationState(context: GenerationContext): number {
  if (generationAlreadyReconciled(context.generation, lastReconciledGeneration)) return 0;
  const anthropicIds = new Map<AnthropicInstanceId, Set<string>>();
  // Live account ids per generic OAuth provider, built from the same
  // `provider\0id` roster the Anthropic pass already walks. Without this the
  // `generic:*` entries fall through as unknown and are never swept, so a removed
  // account would keep its rotation weight forever.
  const genericIds = new Map<string, Set<string>>();
  for (const key of context.oauthAccountKeys) {
    const separator = key.indexOf("\0");
    if (separator <= 0) continue;
    const provider = key.slice(0, separator);
    const accountId = key.slice(separator + 1);
    if (isAnthropicInstanceId(provider)) {
      let ids = anthropicIds.get(provider);
      if (!ids) { ids = new Set(); anthropicIds.set(provider, ids); }
      ids.add(accountId);
      continue;
    }
    let bucket = genericIds.get(provider);
    if (!bucket) {
      bucket = new Set<string>();
      genericIds.set(provider, bucket);
    }
    bucket.add(accountId);
  }
  let removed = 0;
  for (const [poolKey, state] of selectionState) {
    const valid = isAnthropicInstanceId(poolKey)
      ? anthropicIds.get(poolKey) ?? new Set<string>()
      : poolKey === POOL_KEY_CODEX || poolKey.startsWith(`${POOL_KEY_CODEX}:`)
        ? context.codexAccountIds
        : poolKey.startsWith("generic:")
          ? genericIds.get(poolKey.slice("generic:".length).split(":")[0]!) ?? new Set<string>()
          : null;
    if (!valid) continue;
    if (valid.size === 0) {
      selectionState.delete(poolKey);
      removed += 1;
      continue;
    }
    if (state.activeKey && !valid.has(state.activeKey)) {
      delete state.activeKey;
      state.successes = 0;
      removed += 1;
    }
    for (const accountId of state.currentWeights.keys()) {
      if (valid.has(accountId)) continue;
      state.currentWeights.delete(accountId);
      removed += 1;
    }
  }
  lastReconciledGeneration = context.generation;
  return removed;
}

/** Separate cursor and weights for each Anthropic OAuth instance. */
export function anthropicPoolKey(instance: AnthropicInstanceId): string { return instance; }
