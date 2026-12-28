import { anthropicModelFamily } from "./anthropic-model-family";
import { clearAllAnthropicFamilyQuota, anthropicModelQuotaFor, anthropicModelPercents, anthropicModelRankPercent, anthropicModelWeeklyPercent } from "./anthropic-model-quota";
import { resetNearWeightOf } from "../routing/machine-weighted-routing";
import { getAnthropicResetNearQuota } from "../providers/quota/account-cache";
/**
 * Opt-in Anthropic OAuth account pool (#294).
 *
 * Default OFF. When enabled:
 * - Sticky session affinity across requests that share a session key
 * - Shared-quota 429s and classified pre-output account 403s cool the sender and fail over
 * - Transient throttles preserve affinity; family refusals apply only to their model family
 * - New sessions use `strategy` (default quota): lowest known fiveHour usage (#493),
 *   round-robin, or fill-first — affinity still wins for bound sessions
 *
 * Intentionally narrower than the Codex pool: no mid-session quota rotation,
 * soft-avoid ladders, or probe leases. Anthropic OAuth is ToS-sensitive.
 *
 * Affinity survives restart in a private digest-only snapshot. Cooldown uses Retry-After when present, else
 * the reset time of whichever rate-limit window upstream reports as rejected, else a default
 * backoff. Classified entitlement/billing 403s use a ten-minute default cooldown.
 * Token refresh failures retain the existing store needsReauth policy.
 */
import { clearAllAnthropicRatePauses, anthropicRatePolicyFor, classifyAnthropic429, anthropicRetryAfterMs } from "./anthropic-rate-limit-policy";
import { REFRESH_SKEW_MS } from "./refresh-policy";
import { captureOAuthAccountSelection, sameAutomaticSelectionLine, commitOAuthAccountSelection, credentialGeneration, getAccountSet, getAccountCredential, getAccountCredentialWithStatus } from "./store";
import type { OAuthAccessSnapshot } from "./index";
import { getCachedProviderAccountQuota } from "../providers/quota";
import {
  normalizeAccountPoolStickyLimit,
  normalizeAccountPoolStrategy,
  notePoolRotationFailure,
  notePoolRotationSuccess,
  pickRoundRobinAccount,
  peekRoundRobinAccount,
  seedPoolRotationAccount,
} from "../codex/pool-rotation";
import type { OcxAccountPoolRotationStrategy, OcxConfig } from "../types";
import { sweepExpiredOnWrite } from "../lib/state-store-sweeper";
import {
  anthropicQuotaWindow,
  compareScoredAccounts,
  formatAnthropicAccountOrdinal,
  formatAnthropicProviderForLog,
  normalizeAccountPoolQuotaWindow,
  normalizeAffinityComponent,
  parseAccountPoolQuotaWindow,
  parseRateLimitReset,
  parseRetryAfterMs,
  rejectedQuotaWindowsIn,
  rejectedWindowsReset,
  usesDeclaredRouteOrder,
  type AnthropicLimitWindow,
  type OAuthAccountSelection,
  type ScoredAccount,
} from "./anthropic-routing-score";
export {
  anthropicQuotaWindow,
  formatAnthropicAccountOrdinal,
  formatAnthropicProviderForLog,
  normalizeAccountPoolQuotaWindow,
  parseAccountPoolQuotaWindow,
};
import { resolveAnthropicModelRouteForInstance, routeCandidates, type AnthropicRouteDecision } from "./anthropic-model-routes";
import type { ProviderQuota } from "../providers/quota-types";
import { clearAllAnthropicCooldownGenerations, anthropicCooldownRecoveryFor } from "../providers/quota/anthropic-cooldown-recovery";
import { anthropicInactiveSessionPercent } from "../providers/quota/anthropic-family-headers";
import { subscribeAccountSelections, subscribeOAuthAccountPauseChanges, subscribeOAuthAccountRoutingPolicyChanges } from "../lib/account-selection-events";
import { effectiveAnthropicAccountThresholdForInstance } from "./anthropic-account-threshold";

import type { AnthropicAccountPoolConfig } from "../types/anthropic-account-pool";
import { configuredAnthropicInstance, isAnthropicInstanceId, type AnthropicInstanceId } from "../providers/anthropic-instance";
import { resolveAnthropicAccountPoolConfig } from "./anthropic-pool-config";
import { anthropicPoolKey, normalizeAccountPriority, selectPriorityTier } from "./pool-kernel";
import type { GenerationContext } from "../lib/state-store-sweeper";
import { AnthropicSessionAffinityStore, anthropicAffinityDigest, AFFINITY_IDLE_TTL_MS } from "./anthropic-session-affinity-store";

/**
 * The read side of a `Headers` object, so a caller can pass the live upstream response's
 * headers without this module importing anything from the server layer -- and so a test can
 * hand it a plain `new Headers({...})`.
 */
export type AnthropicRateLimitHeaders = Pick<Headers, "get">;

/** Backoff only when upstream supplies no usable deadline. */
const DEFAULT_COOLDOWN_MS = 60_000;
const ACCOUNT_REFUSAL_COOLDOWN_MS = 10 * 60_000;
const UNKNOWN_USAGE_SCORE = 100;
const DEFAULT_AUTO_SWITCH_THRESHOLD = 80;
/** Cap same-request 429 rotations so short Retry-After cannot infinite-loop. */
export const ANTHROPIC_POOL_MAX_FAILOVERS_PER_REQUEST = 3;

export type { AnthropicAccountPoolConfig } from "../types/anthropic-account-pool";

/** Local admission refusal across async dispatch; never treat it as provider reachability evidence. */
export class AnthropicAccountCooldownError extends Error {
  /** The retryable wording, kept unchanged for combo children: combo failover classifies by prose too. */
  readonly retryableMessage: string;
  constructor(
    readonly retryAfterSeconds: number | null,
    readonly routePosition?: number,
    /**
     * Set only when no account the route can use is admissible and every held one is out on
     * spent quota (#6991). `resetsAt` is the earliest upstream window reset among them (epoch
     * ms), or null when any held account's reset is unknown. `window` is what that reset reopens,
     * absent when upstream did not name it. Null overall means at least one hold is a transient
     * throttle or an entitlement refusal, which a client retry may outlast.
     */
    readonly usageLimit: { readonly resetsAt: number | null; readonly window?: AnthropicLimitWindow } | null = null,
  ) {
    const scope = routePosition === undefined ? "All Anthropic OAuth accounts" : "Anthropic OAuth accounts for this model route";
    const retryable = `${scope} are temporarily rate-limited`;
    super(usageLimit === null ? retryable
      : usageLimit.resetsAt === null ? `${scope} have reached their usage limit`
        : `${scope} have reached their usage limit; the first one resets at ${new Date(usageLimit.resetsAt).toISOString()}`);
    this.retryableMessage = retryable;
    this.name = "AnthropicAccountCooldownError";
  }
}

/**
 * Where a cooldown's length came from. Same vocabulary as `CodexCooldownSource`, because it
 * answers the same question for the same reason: `retry-after` is upstream answering THIS
 * refusal, `reset-derived` is upstream stating when the spent window reopens, and `default`
 * is our own guess. The dashboard renders the first as a rate limit and the rest as quota,
 * which is exactly the distinction a reset-derived cooldown carries -- collapsing it into
 * `retry-after` would report a drained five-hour window as request-rate throttling.
 */
type AnthropicCooldownSource = "retry-after" | "reset-derived" | "default";
export type AnthropicQuotaWindow = "five-hour" | "weekly";

interface AccountHealth {
  cooldownUntil: number;
  cooldownSource: AnthropicCooldownSource;
  /** Windows whose rejected status established a reset-derived cooldown. */
  rejectedQuotaWindows?: AnthropicQuotaWindow[];
  /** Monotonic fence so an older quota probe cannot erase a newer refusal. */
  cooldownGeneration: number;
  /** When the refusal was recorded; a reset settled earlier must not lift it. */
  recordedAt: number;
  /** 429 (shared quota) or 403 (entitlement); only a quota refusal can be lifted by a reset grant. */
  refusalStatus: 429 | 403;
  /** Windows a 429 reported as rejected, whatever set the deadline; empty when it named none. */
  refusedQuotaWindows: AnthropicQuotaWindow[];
  /**
   * For a 429 that named no window: the windows the first fresh usage read after it found spent,
   * or empty when that read found every window open. Undefined until such a read (#9032).
   */
  aggregateQuotaWindows?: AnthropicQuotaWindow[];
  /**
   * When the rejected windows reopen according to upstream's reset headers, kept even when
   * Retry-After set the deadline. A usage-limit answer reports this, never an admission deadline.
   */
  quotaReset?: { resetAt: number; window?: AnthropicLimitWindow };
}

/** See `anthropicAccountHold`: the latest hold on one account and its known window reset. */
interface AnthropicAccountHold {
  until: number;
  quota: boolean;
  reset?: { resetAt: number; window?: AnthropicLimitWindow };
}


export { oauthSessionKeyFromParts as anthropicSessionKeyFromParts } from "./session-affinity-key";


export type AnthropicCooldownRecoveryClaim = Readonly<{
  instance: AnthropicInstanceId;
  accountId: string;
  cooldownGeneration: number;
  claimedAt: number;
}>;

export type AnthropicCooldownRecoverySettlement = "cleared" | "retained" | "superseded";

export type AnthropicAccountSelectionReason =
  | "pool-disabled"
  | "affinity"
  | "active"
  | "lowest-usage"
  | "only-eligible"
  | "round-robin"
  | "manual"
  | "fill-first"
  | "none"
  | "paused"
  | "all-cooled";

export interface AnthropicAccountSelection {
  accountId: string | null;
  reason: AnthropicAccountSelectionReason;
  routePosition?: number;
}

export interface AnthropicSelectionRoutingOptions {
  config: OcxConfig;
  sessionKey?: string | null;
  reason?: AnthropicAccountSelectionReason;
  expectedCredentialGeneration?: string;
  routeDecision?: AnthropicRouteDecision | null;
  model?: string;
  /** The rotation already moved on when this account was chosen (`takeAnthropicRotationTurn`). */
  rotationTurnTaken?: boolean;
  /** Preserve an existing eligible session affinity on a single-request detour (e.g. headerless 429). */
  preserveSessionAffinity?: boolean;
}

/** A placement is only needed until its commit; a request that never gets there must not hold one for long. */
const PLACEMENT_TTL_MS = 60_000;
const MAX_PLACEMENTS = 1024;

/** No health/affinity bucket is allocated by a read or an event for a dormant instance. */
class RoutingMap<K, V> implements Iterable<[K, V]> {
  private rows?: Map<K, V>;
  get size(): number { return this.rows?.size ?? 0; }
  get(key: K): V | undefined { return this.rows?.get(key); }
  set(key: K, value: V): void { (this.rows ??= new Map()).set(key, value); }
  delete(key: K): boolean { return this.rows?.delete(key) ?? false; }
  clear(): void { this.rows = undefined; }
  *entries(): IterableIterator<[K, V]> { if (this.rows) yield* this.rows; }
  [Symbol.iterator](): IterableIterator<[K, V]> { return this.entries(); }
}
type RoutingFacadeSymbol =
  | "captureAnthropicManualSelectionGeneration"
  | "anthropicAccountPoolConfig"
  | "isAnthropicAccountPoolEnabled"
  | "anthropicAutoSwitchThreshold"
  | "anthropicAccountAutoSwitchThreshold"
  | "captureAnthropicCooldownRecovery"
  | "settleAnthropicCooldownRecovery"
  | "getAnthropicAccountHealthSnapshot"
  | "clearAnthropicAccountCooldown"
  | "clearAnthropicAccountCooldownForReset"
  | "sweepExpiredAnthropicRoutingHealth"
  | "clearAnthropicAccountPoolState"
  | "anthropicSessionAffinitySizeForTests"
  | "getEligibleAnthropicAccounts"
  | "hasAnthropicFailoverQuorum"
  | "forgetAnthropicFailoverQuorum"
  | "getAnthropicPoolRetryAfterSeconds"
  | "anthropicPoolCooldownError"
  | "anthropicPoolUsageLimitAfterRefusal"
  | "pickAlternateAnthropicAccount"
  | "resolveAnthropicAccountForSession"
  | "resolveAnthropicDispatchAccountId"
  | "bindAnthropicSessionAffinity"
  | "clearAnthropicSessionAffinityForAccount"
  | "rotateAnthropicAccountOn429"
  | "rotateAnthropicAccountOnRefusal"
  | "recordAnthropicAccount429"
  | "recordAnthropicAccountRefusal"
  | "promoteAnthropicActiveAccount"
  | "takeAnthropicRotationTurn"
  | "commitAnthropicSelectionRouting"
  | "resetAnthropicRoutingForManualSelection"
  | "flushAnthropicManualSelectionReset"
  | "resetAnthropicSessionAffinityConfirmed"
  | "flushAnthropicAccountPause"
  | "getAnthropicPoolAccessToken"
  | "getAnthropicPoolAccessSnapshot"
  | "canRefreshAnthropicPoolAccount";
export type AnthropicRouting = Readonly<{ instance: AnthropicInstanceId } & Pick<typeof import("./anthropic-routing"), RoutingFacadeSymbol>>;
type RoutingHandlers = { onPause(): void; onPolicy: Parameters<typeof subscribeOAuthAccountRoutingPolicyChanges>[0]; onSelection: Parameters<typeof subscribeAccountSelections>[0]; reconcile(context: GenerationContext, config?: OcxConfig): number };
/** Share the selection rule with passive scoring, which already has a roster snapshot. */
export function isAnthropicPoolCredentialUsable(
  instance: AnthropicInstanceId,
  credential: Pick<import("./types").OAuthCredentials, "source" | "expires">,
  now: number,
  canRefresh: () => boolean,
): boolean {
  if (credential.source !== "local-cli") return true;
  return instance !== "anthropic2" && (canRefresh() || credential.expires > now + REFRESH_SKEW_MS);
}

const instances = new Map<AnthropicInstanceId, AnthropicRouting>();
const handlers = new Map<AnthropicInstanceId, RoutingHandlers>();
function createAnthropicRouting(instance: AnthropicInstanceId): AnthropicRouting {
  const PROVIDER = instance;
  const poolKey = anthropicPoolKey(instance);
  const { anthropicFamilyRejected, anthropicFamilyRetryAt, anthropicFamilyHoldState, anthropicModelExhausted, clearAnthropicFamilyQuota } = anthropicModelQuotaFor(instance);
  const { anthropicRatePauseUntil, anthropicRatePausedRecently, clearAnthropicRatePauses, pauseAnthropicRateAdmission } = anthropicRatePolicyFor(instance);
  const { anthropicCooldownGeneration, clearAnthropicCooldownGenerations, noteAnthropicCooldownMutation } = anthropicCooldownRecoveryFor(instance);
  // Request-owned config authorizes selection/commit. Namespace-only credential and roster
  // methods carry no ambient disk authority; physical consumers recheck their captured config/target.
  function admitted(config: OcxConfig): boolean { return configuredAnthropicInstance(config, instance) === instance; }
  const upstreamHealth = new RoutingMap<string, AccountHealth>();
  const sessionAffinity = new AnthropicSessionAffinityStore(instance);
  /** New conversations between their placement and its commit. Model routes with other accounts are placed separately. */
  const placements = new RoutingMap<string, { accountId: string; selection: OAuthAccountSelection; at: number }>();
  const affinityKey = (key: string | null | undefined) => anthropicAffinityDigest(instance, normalizeAffinityComponent(key));
  // Undefined means this runtime has not admitted a selection yet; null means consumed.
  // The startup baseline comes from the authoritative store, never a second persisted pin.
  let manualPreference: OAuthAccountSelection | null | undefined;
  let manualSelectionGeneration = 0;
  let manualResetPending = false;
  /** Automatic pointer moves preserve affinity; manual selection revokes older bindings. */
  function captureAnthropicManualSelectionGeneration(): number { return manualSelectionGeneration; }

  function anthropicAccountPoolConfig(config: OcxConfig): AnthropicAccountPoolConfig {
    return resolveAnthropicAccountPoolConfig(config, instance);
  }

  function isAnthropicAccountPoolEnabled(config: OcxConfig): boolean {
    return anthropicAccountPoolConfig(config).enabled === true;
  }

  function anthropicAutoSwitchThreshold(config: OcxConfig): number {
    const value = anthropicAccountPoolConfig(config).autoSwitchThreshold;
    if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100) return value;
    return DEFAULT_AUTO_SWITCH_THRESHOLD;
  }

  /** Read live policy at selection, not a credential snapshot captured before an await. */
  function anthropicAccountAutoSwitchThreshold(config: OcxConfig, accountId: string): number {
    return effectiveAnthropicAccountThresholdForInstance(instance, config, getAccountSet(PROVIDER)?.accounts.find(row => row.id === accountId));
  }


  /** Accept upstream deadlines within the runtime's date range, without a policy ceiling. */

  /** Only rejected windows constrain recovery; all must reopen, so take the latest reset. */


  /**
   * The windows a fresh usage read must show open before it may lift this cooldown, or null when
   * no usage read can lift it.
   *
   * Only a 429 is quota evidence: `recordAnthropicAccountRefusal` keeps a 429 only after
   * classifying it as shared quota, and a 403 is an entitlement refusal that usage cannot answer.
   * The deadline source does not matter (#6989). Anthropic sends Retry-After on a spent window as
   * well, set to that window's reset, so a `retry-after` cooldown that named rejected windows
   * carries exactly the evidence a `reset-derived` one does; the read decides, not the header.
   * A refusal that named no window is the aggregate unified status (#9032). It is claimed with no
   * window until the first fresh read after it: a window that read finds spent is the one that
   * explains the refusal and must reopen, while a read that finds both open leaves the refusal
   * unexplained, so no later read can lift it and it waits for its deadline.
   */
  function recoverableQuotaWindows(entry: AccountHealth): readonly AnthropicQuotaWindow[] | null {
    if (entry.refusalStatus !== 429) return null;
    if (entry.rejectedQuotaWindows?.length) return entry.rejectedQuotaWindows;
    if (entry.refusedQuotaWindows.length) return entry.refusedQuotaWindows;
    if (entry.aggregateQuotaWindows) return entry.aggregateQuotaWindows.length ? entry.aggregateQuotaWindows : null;
    return [];
  }

  /**
   * Capture the exact quota refusal a fresh usage probe is allowed to recover.
   *
   * The generation fence matters because the usage request is asynchronous: a newer 429 may
   * arrive while it is in flight, and an older answer must never erase that newer refusal.
   */
  function captureAnthropicCooldownRecovery(
    accountId: string,
    now = Date.now(),
  ): AnthropicCooldownRecoveryClaim | null {
    const entry = upstreamHealth.get(accountId);
    const windows = entry && entry.cooldownUntil > now ? recoverableQuotaWindows(entry) : null;
    if (!entry || windows === null) return null;
    return { instance, accountId, cooldownGeneration: entry.cooldownGeneration, claimedAt: now };
  }

  /**
   * Clear only the claimed quota cooldown when a fresh, complete usage result proves headroom in
   * every window that upstream previously reported as rejected. A result read before the claim
   * (`updatedAt < claimedAt`) is stale and settles nothing.
   */
  function settleAnthropicCooldownRecovery(
    claim: AnthropicCooldownRecoveryClaim,
    quota: ProviderQuota,
  ): AnthropicCooldownRecoverySettlement {
    if (claim.instance !== instance) return "superseded";
    const entry = upstreamHealth.get(claim.accountId);
    const windows = entry ? recoverableQuotaWindows(entry) : null;
    if (!entry || windows === null
      || entry.cooldownGeneration !== claim.cooldownGeneration
      || anthropicCooldownGeneration(claim.accountId) !== claim.cooldownGeneration
      || !Number.isFinite(quota.updatedAt) || quota.updatedAt < claim.claimedAt) return "superseded";
    const percentOf = (window: AnthropicQuotaWindow): number | undefined => {
      // An explicitly inactive session publishes no meter; recovery still judges it by its real percent.
      const percent = window === "five-hour" ? quota.fiveHourPercent ?? anthropicInactiveSessionPercent(quota) : quota.weeklyPercent;
      return typeof percent === "number" && Number.isFinite(percent) && percent >= 0 ? percent : undefined;
    };
    if (!windows.length) {
      // First read after an aggregate refusal: record which window explains it. An incomplete
      // read concludes nothing and leaves the claim open for the next one.
      const all: readonly AnthropicQuotaWindow[] = ["five-hour", "weekly"];
      if (all.every(window => percentOf(window) !== undefined)) {
        entry.aggregateQuotaWindows = all.filter(window => percentOf(window)! >= 100);
      }
      return "retained";
    }
    const recovered = windows.every(window => (percentOf(window) ?? 100) < 100);
    if (!recovered) return "retained";
    upstreamHealth.delete(claim.accountId);
    noteAnthropicCooldownMutation(claim.accountId);
    return "cleared";
  }

  function getAnthropicAccountHealthSnapshot(
    accountId: string,
    now = Date.now(),
  ): { cooldownUntil?: number; cooldownSource?: AccountHealth["cooldownSource"] } | null {
    const entry = upstreamHealth.get(accountId);
    if (!entry) return null;
    if (entry.cooldownUntil <= now) {
      upstreamHealth.delete(accountId);
      noteAnthropicCooldownMutation(accountId);
      return null;
    }
    return { cooldownUntil: entry.cooldownUntil, cooldownSource: entry.cooldownSource };
  }

  function clearAnthropicAccountCooldown(accountId: string): boolean {
    const cleared = upstreamHealth.delete(accountId);
    if (cleared) noteAnthropicCooldownMutation(accountId);
    return cleared;
  }

  /**
   * Lift a quota cooldown for a reset grant. `claimedAt` is when the claim was first journaled,
   * before it was sent: a refusal recorded at or after it may already describe the post-reset
   * account (a tie within one clock tick cannot be ordered, so it stays too). The windows the
   * grant confirmed cleared must cover every window the refusal named; a refusal that named none
   * needs both windows cleared, and an entitlement (403) refusal is never lifted by a reset.
   */
  function clearAnthropicAccountCooldownForReset(
    accountId: string,
    claimedAt: number,
    clearedWindows: ReadonlySet<AnthropicQuotaWindow>,
  ): "cleared" | "absent" | "newer" | "uncovered" {
    const entry = upstreamHealth.get(accountId);
    if (!entry) return "absent";
    if (entry.recordedAt >= claimedAt) return "newer";
    const named = entry.rejectedQuotaWindows?.length ? entry.rejectedQuotaWindows : entry.refusedQuotaWindows;
    const required: readonly AnthropicQuotaWindow[] = named.length ? named : ["five-hour", "weekly"];
    if (entry.refusalStatus !== 429 || !required.every(window => clearedWindows.has(window))) {
      // Kept, but reads that started before the grant are now stale. Move the entry to the same
      // new generation so a fresh usage read can still recover a 429 quota cooldown.
      entry.cooldownGeneration = noteAnthropicCooldownMutation(accountId);
      return "uncovered";
    }
    upstreamHealth.delete(accountId);
    noteAnthropicCooldownMutation(accountId);
    return "cleared";
  }

  function sweepExpiredAnthropicRoutingHealth(now = Date.now()): number {
    let removed = 0;
    for (const [accountId, health] of upstreamHealth) {
      if (health.cooldownUntil > now) continue;
      upstreamHealth.delete(accountId);
      noteAnthropicCooldownMutation(accountId);
      removed += 1;
    }
    return removed;
  }

  /** Test / logout helper. */
  function clearAnthropicAccountPoolState(): void {
    for (const [id] of upstreamHealth) noteAnthropicCooldownMutation(id);
    upstreamHealth.clear();
    clearAnthropicRatePauses();
    clearAnthropicFamilyQuota();
    clearAnthropicCooldownGenerations();
    sessionAffinity.resetMemory();
    placements.clear();
    manualPreference = undefined;
    manualSelectionGeneration++;
    manualResetPending = false;
    quorumCache = null;
  }

  function anthropicSessionAffinitySizeForTests(): number {
    return sessionAffinity.size;
  }

  function isCooled(accountId: string, now: number): boolean {
    return getAnthropicAccountHealthSnapshot(accountId, now) !== null;
  }

  function fiveHourKnown(accountId: string): boolean {
    const percent = getCachedProviderAccountQuota(PROVIDER, accountId)?.fiveHourPercent;
    return typeof percent === "number" && Number.isFinite(percent);
  }

  function weeklyKnown(accountId: string): boolean {
    const percent = getCachedProviderAccountQuota(PROVIDER, accountId)?.weeklyPercent;
    return typeof percent === "number" && Number.isFinite(percent);
  }

  function fiveHourScore(accountId: string): number {
    const percent = getCachedProviderAccountQuota(PROVIDER, accountId)?.fiveHourPercent;
    return typeof percent === "number" && Number.isFinite(percent)
      ? Math.max(0, Math.min(100, percent))
      : UNKNOWN_USAGE_SCORE;
  }

  function weeklyScore(accountId: string): number {
    const percent = getCachedProviderAccountQuota(PROVIDER, accountId)?.weeklyPercent;
    return typeof percent === "number" && Number.isFinite(percent)
      ? Math.max(0, Math.min(100, percent))
      : UNKNOWN_USAGE_SCORE;
  }

  function exhausted5h(accountId: string): boolean {
    return fiveHourKnown(accountId) && fiveHourScore(accountId) >= 100;
  }

  function hasKnownUsage(config: OcxConfig, accountId: string, model?: string): boolean {
    if (model) return hasKnownUsage(config, accountId) || anthropicModelWeeklyPercent(getCachedProviderAccountQuota(PROVIDER, accountId), model) !== undefined;
    const window = anthropicQuotaWindow(anthropicAccountPoolConfig(config));
    switch (window) {
      case "five-hour": return fiveHourKnown(accountId);
      case "weekly": return weeklyKnown(accountId);
      case "max-utilization": return fiveHourKnown(accountId) || weeklyKnown(accountId);
    }
  }

  /**
   * `rank` compares accounts, restating a family allowance on the weekly scale where the configured
   * window ranks on weekly usage. Five-hour ranking has no five-hour tie-break, so a fresh Fable
   * seat's 50 would mask every lower five-hour reading there; it and thresholds keep the family's own percent.
   */
  function usageScore(config: OcxConfig, accountId: string, model?: string, rank = false): number {
    if (model) {
      const quota = getCachedProviderAccountQuota(PROVIDER, accountId);
      const weeklyScale = rank && anthropicQuotaWindow(anthropicAccountPoolConfig(config)) !== "five-hour";
      const family = weeklyScale ? anthropicModelRankPercent(quota, model) : anthropicModelWeeklyPercent(quota, model);
      if (family === undefined) return usageScore(config, accountId);
      return hasKnownUsage(config, accountId) ? Math.max(family, usageScore(config, accountId)) : family;
    }
    const window = anthropicQuotaWindow(anthropicAccountPoolConfig(config));
    switch (window) {
      case "five-hour": return fiveHourScore(accountId);
      case "weekly": return weeklyScore(accountId);
      case "max-utilization": {
        const scores = [
          ...(fiveHourKnown(accountId) ? [fiveHourScore(accountId)] : []),
          ...(weeklyKnown(accountId) ? [weeklyScore(accountId)] : []),
        ];
        return scores.length > 0 ? Math.max(...scores) : UNKNOWN_USAGE_SCORE;
      }
    }
  }


  /** Background `local-cli` slots with expired access are not pool-eligible (identity adoption risk). */
  function isPoolCredentialUsable(accountId: string, now: number): boolean {
    const cred = getAccountCredential(PROVIDER, accountId);
    if (!cred) return false;
    return isAnthropicPoolCredentialUsable(instance, cred, now, () => canRefreshAnthropicPoolAccount(accountId));
  }

  function getEligibleAnthropicAccounts(now = Date.now(), model?: string): string[] {
    const set = getAccountSet(PROVIDER);
    if (!set) return [];
    return set.accounts
      .filter(account =>
        account.paused !== true && account.needsReauth !== true
        && !isCooled(account.id, now) && !anthropicRatePauseUntil(account.id, now) && !anthropicFamilyRejected(account.id, model, now)
        && isPoolCredentialUsable(account.id, now))
      .map(account => account.id);
  }

  /**
   * How long a quorum answer may be reused before the store is consulted again.
   *
   * This predicate now runs on the INITIAL resolution of every Anthropic request, not just after a
   * 429, so an uncached implementation puts a synchronous file read in front of ordinary traffic:
   * `getAccountSet` goes through `loadAuthStore`, which has no cache of its own and chmods the
   * config dir, chmods the secret, reads the whole file and normalizes it on every call.
   *
   * Two seconds matches the generic module's `PRESENCE_CACHE_TTL_MS` for the same reason: short
   * enough that a login in another window is visible before the operator can switch back and send a
   * prompt, long enough that a burst of requests shares one read. The cache holds a BOOLEAN derived
   * from a count — never a credential, never an account id.
   *
   * Staleness is bounded by consequence, not only by the TTL. Explicit invalidation covers the
   * roster mutations this module can see (rotation, pool-state reset, affinity clear on account
   * removal, manual selection), but not one it cannot: a 401 elsewhere flagging an account
   * `needsReauth` drops the real quorum to one while a cached `true` survives for up to 2s.
   *
   * That window is harmless in both directions, which is why it is left rather than plumbed
   * through the store. A stale `true` only lets the caller ASK for an alternate;
   * `pickAlternateAnthropicAccount` re-reads the roster through `getEligibleAnthropicAccounts`,
   * skips the reauth-flagged account and returns `null`, so the 429 surfaces exactly as it would
   * have. A stale `false` costs one un-rotated 429 and self-corrects on the next read. Neither
   * can dispatch on an unusable credential, which is the only outcome worth adding a store hook
   * to prevent.
   */
  const QUORUM_CACHE_TTL_MS = 2_000;

  let quorumCache: { value: boolean; readAt: number } | null = null;

  /**
   * Whether a 429 has somewhere to go: two or more accounts that could serve traffic if asked.
   *
   * Reactive failover is a safety net, not a routing policy. It runs only AFTER upstream refused,
   * it cannot spread load across a healthy session, and it cannot fire at all unless the operator
   * deliberately logged in twice. So it activates on presence, exactly like an `apiKeyPool` of two
   * keys does in `providers/key-failover.ts` -- and unlike the PROACTIVE pool (affinity,
   * quota-ranked new-session picks, `autoSwitchThreshold`, `strategy`), which changes which
   * account serves a healthy request and therefore stays behind `anthropicAccountPool.enabled`.
   *
   * Cooldowns are deliberately ignored here. They are transient and per-request, while this
   * answers the durable question "did the operator store a second account". Counting a cooled
   * account as absent would switch the feature off for the length of the cooldown -- precisely
   * when it is needed.
   *
   * `isPoolCredentialUsable` is still applied, so the fail-closed background `local-cli` rule
   * holds: an expired background slot is not a quorum and cannot be adopted.
   */
  function hasAnthropicFailoverQuorum(now = Date.now()): boolean {
    // Monotonic guard: a caller-supplied `now` that predates the cached read (tests pass explicit
    // clocks) must not be served from a future entry.
    if (quorumCache && now >= quorumCache.readAt && now - quorumCache.readAt < QUORUM_CACHE_TTL_MS) {
      return quorumCache.value;
    }
    const set = getAccountSet(PROVIDER);
    let value = false;
    if (set) {
      let usable = 0;
      for (const account of set.accounts) {
        if (account.paused === true || account.needsReauth === true) continue;
        if (!isPoolCredentialUsable(account.id, now)) continue;
        if (++usable >= 2) { value = true; break; }
      }
    }
    quorumCache = { value, readAt: now };
    return value;
  }

  /** Test seam and manual-recovery hook: force the next quorum question to re-read the store. */
  function forgetAnthropicFailoverQuorum(): void {
    quorumCache = null;
  }

  /** Earliest remaining cooldown among cooled Anthropic accounts, for client Retry-After. */
  function getAnthropicPoolRetryAfterSeconds(now = Date.now(), decision: AnthropicRouteDecision | null = null, model?: string): number | null {
    return anthropicPoolCooldownError(now, decision, model).retryAfterSeconds;
  }

  /**
   * What keeps one account out of admission, and whether that is spent quota (#6991).
   *
   * Every hold must lift before the account can serve, so the latest one decides. A 429 health
   * entry is quota by construction (only a shared-quota classification records one), whatever its
   * deadline source; a 403 entry is an entitlement refusal; an admission pause is a transient
   * throttle; a family exclusion is a spent family window unless a revalidation send is already
   * in flight. A tie goes to the transient hold, because then a retry at that instant may succeed.
   *
   * The reported reset is computed apart from that admission order: the account's usage reopens
   * when the last of its quota holds' upstream windows resets, and it is unknown when any of them
   * lacks a known reset. Admission deadlines are not resets: they may be Retry-After, the
   * sixty-second default or the thirty-minute family evidence lifetime.
   */
  function anthropicAccountHold(accountId: string, now: number, model?: string): AnthropicAccountHold | null {
    const latest: AnthropicAccountHold = { until: 0, quota: false };
    let quotaResetKnown = true;
    const consider = (until: number | undefined, quota: boolean, reset?: AnthropicAccountHold["reset"]) => {
      if (until === undefined || until <= now) return;
      if (quota) {
        if (reset === undefined || reset.resetAt <= now) quotaResetKnown = false;
        // On a tie the reset that names its window wins, here and across accounts below.
        else if (latest.reset === undefined || reset.resetAt > latest.reset.resetAt
          || (reset.resetAt === latest.reset.resetAt && !latest.reset.window)) latest.reset = reset;
      }
      if (until < latest.until || (until === latest.until && quota)) return;
      latest.until = until;
      latest.quota = quota;
    };
    const entry = getAnthropicAccountHealthSnapshot(accountId, now) ? upstreamHealth.get(accountId) : undefined;
    consider(entry?.cooldownUntil, entry?.refusalStatus === 429, entry?.quotaReset);
    consider(anthropicRatePauseUntil(accountId, now), false);
    const family = anthropicFamilyHoldState(accountId, model);
    consider(anthropicFamilyRetryAt(accountId, model, now), family?.revalidating === false,
      family?.resetAt === undefined ? undefined : { resetAt: family.resetAt, window: anthropicModelFamily(model) });
    if (latest.until === 0) return null;
    return { until: latest.until, quota: latest.quota,
      ...(latest.quota && quotaResetKnown && latest.reset ? { reset: latest.reset } : {}) };
  }

  /**
   * The local refusal for a pool (or model route) with no admissible account. Retry-After is the
   * earliest hold among accounts the route can use once they recover. The refusal is a usage limit
   * only when no account the route can use is admissible and every held one is out on spent quota;
   * then a client retry before that instant cannot succeed, and Codex should stop and show the
   * reset instead of retrying. The reset is the earliest known window reset, and is omitted when
   * any held account's reset is unknown, since that account could reopen first.
   */
  function anthropicPoolCooldownError(now = Date.now(), decision: AnthropicRouteDecision | null = null, model?: string): AnthropicAccountCooldownError {
    const set = getAccountSet(PROVIDER);
    if (!set) return new AnthropicAccountCooldownError(null, decision?.position);
    // Once an explicit fallback route has no eligible declared account, selection may use
    // the ordinary pool. Its earliest usable cooldown must determine the advertised wait.
    const fallbackExpanded = decision?.fallback === true
      && !getEligibleAnthropicAccounts(now, model).some(id => decision.accounts.includes(id));
    let earliest: number | null = null;
    let allQuota = true;
    let earliestReset: AnthropicAccountHold["reset"];
    let resetsKnown = true;
    for (const account of set.accounts) {
      if (account.paused === true || account.needsReauth === true || !isPoolCredentialUsable(account.id, now)) continue;
      if (decision && !fallbackExpanded && !decision.accounts.includes(account.id)) continue;
      const hold = anthropicAccountHold(account.id, now, model);
      if (!hold) continue;
      if (!hold.quota) allQuota = false;
      else if (hold.reset === undefined) resetsKnown = false;
      else if (earliestReset === undefined || hold.reset.resetAt < earliestReset.resetAt
        || (hold.reset.resetAt === earliestReset.resetAt && !earliestReset.window)) earliestReset = hold.reset;
      if (earliest === null || hold.until < earliest) earliest = hold.until;
    }
    if (earliest === null) return new AnthropicAccountCooldownError(null, decision?.position);
    const exhausted = allQuota && routeCandidates(getEligibleAnthropicAccounts(now, model), decision).length === 0;
    return new AnthropicAccountCooldownError(Math.max(1, Math.ceil((earliest - now) / 1000)), decision?.position,
      !exhausted ? null : !resetsKnown || earliestReset === undefined ? { resetsAt: null }
        : { resetsAt: earliestReset.resetAt, ...(earliestReset.window ? { window: earliestReset.window } : {}) });
  }

  /**
   * After an upstream refusal found no replacement: the usage-limit refusal when the pool is
   * exhausted as defined above, else null. A refusal that left an admissible sibling (a send
   * budget ran out, a request-scoped 429) or a sibling on a transient hold is not exhaustion.
   */
  function anthropicPoolUsageLimitAfterRefusal(now = Date.now(), decision: AnthropicRouteDecision | null = null, model?: string): AnthropicAccountCooldownError | null {
    const refusal = anthropicPoolCooldownError(now, decision, model);
    return refusal.usageLimit === null ? null : refusal;
  }

  /**
   * Operator selection order, layered on eligibility exactly as the Codex pool does it
   * (`selectPriorityTier`): narrow the candidates to the highest tier that still has an account
   * under its own threshold. An unordered pool returns the same list, so nothing changes until an
   * order is stored. A strict model route already declares its account order and keeps it.
   * Bound sessions and a manual choice never reach this; it only shapes a fresh pick or a recovery.
   * A disabled pool keeps every stored policy inert, in reactive recovery too, so it is not tiered.
   * `set` lets a caller that already read the store share that read instead of repeating it.
   */
  function preferredTier(config: OcxConfig, ids: string[], decision: AnthropicRouteDecision | null, model?: string,
    set: { accounts: readonly { id: string; priority?: number }[] } | null = null): string[] {
    if (ids.length <= 1 || !isAnthropicAccountPoolEnabled(config) || usesDeclaredRouteOrder(ids, decision)) return ids;
    const priorities = new Map<string, number>();
    for (const account of (set ?? getAccountSet(PROVIDER))?.accounts ?? []) {
      if (account.priority !== undefined) priorities.set(account.id, normalizeAccountPriority(account.priority));
    }
    if (priorities.size === 0) return ids;
    const tier = selectPriorityTier(ids, id => priorities.get(id) ?? 0,
      id => (!model || !anthropicModelExhausted(id, model)) && isActiveUnderFillFirstThreshold(config, id, model));
    return tier === ids ? ids : [...tier];
  }

  function pickLowestUsage(config: OcxConfig, excludeId: string | undefined, now: number, decision: AnthropicRouteDecision | null = null, model?: string, excludedAccountIds?: ReadonlySet<string>): string | null {
    const window = anthropicQuotaWindow(anthropicAccountPoolConfig(config));
    const unfiltered = preferredTier(config, routeCandidates(getEligibleAnthropicAccounts(now, model), decision).filter(id => id !== excludeId && !excludedAccountIds?.has(id)), decision, model);
    const available = window === "weekly" ? unfiltered.filter(id => !exhausted5h(id)
      || isAnthropicAccountPoolEnabled(config) && anthropicAccountAutoSwitchThreshold(config, id) === 0) : unfiltered;
    const modelAvailable = model ? available.filter(id => !anthropicModelExhausted(id, model)) : available;
    const availableOrFallback = modelAvailable.length > 0 ? modelAvailable : available.length > 0 ? available : unfiltered;
    // Thresholds are preferences, never eligibility. Keep the old lowest-usage fallback
    // when every candidate is drained, and keep pool-off reactive recovery policy inert.
    const hasKnownUnderThreshold = isAnthropicAccountPoolEnabled(config)
      && availableOrFallback.some(id => hasKnownUsage(config, id, model) && isActiveUnderFillFirstThreshold(config, id, model));
    const eligible = hasKnownUnderThreshold
      ? availableOrFallback.filter(id => isActiveUnderFillFirstThreshold(config, id, model)) : availableOrFallback;
    if (eligible.length === 0) return null;
    const scored: ScoredAccount[] = eligible.map(accountId => ({
      accountId,
      hasKnownUsage: hasKnownUsage(config, accountId, model),
      score: usageScore(config, accountId, model, true),
      fiveHourTieBreak: window === "five-hour" ? 0 : fiveHourScore(accountId),
      // Every window EXCEPT the legacy five-hour default is an explicit opt-in, so
      // known-before-unknown applies to all of them and to none of the default path.
      knownFirst: window !== "five-hour",
    }));
    let best = scored[0]!;
    for (let i = 1; i < scored.length; i++) {
      const candidate = scored[i]!;
      // Strict `< 0` keeps the earliest eligible account on an exact tie.
      if (compareScoredAccounts(candidate, best) < 0) best = candidate;
    }
    return best.accountId;
  }

  /** A fallback route uses ordinary ordering only after it widens beyond its declared accounts. */


  /** Next eligible Anthropic account in stable order after `afterId` (wrapping). */
  function pickNextFillFirstAnthropicAccount(
    config: OcxConfig,
    afterId: string,
    eligible: string[],
    decision: AnthropicRouteDecision | null,
    model?: string,
  ): string | null {
    const window = anthropicQuotaWindow(anthropicAccountPoolConfig(config));
    const available = window === "weekly" ? eligible.filter(id => !exhausted5h(id)
      || anthropicAccountAutoSwitchThreshold(config, id) === 0) : eligible;
    const modelAvailable = model ? available.filter(id => !anthropicModelExhausted(id, model)) : available;
    const candidates = modelAvailable.length > 0 ? modelAvailable : available.length > 0 ? available : eligible;
    if (candidates.length === 0) return null;
    const routeOrder = usesDeclaredRouteOrder(eligible, decision);
    const ordered = routeOrder ? candidates : [...candidates].sort((a, b) => a.localeCompare(b));
    const set = getAccountSet(PROVIDER);
    const stableAll = routeOrder ? [...decision!.accounts] : set
      ? [...set.accounts.map(a => a.id)].sort((a, b) => a.localeCompare(b))
      : ordered;
    const startIdx = stableAll.indexOf(afterId);
    if (startIdx < 0) {
      for (const id of ordered) {
        if (isActiveUnderFillFirstThreshold(config, id, model)) return id;
      }
      return ordered[0] ?? null;
    }
    // Skip successors that are also at/above threshold (known drained usage).
    let fallback: string | null = null;
    for (let step = 1; step <= stableAll.length; step++) {
      const candidate = stableAll[(startIdx + step) % stableAll.length]!;
      if (!candidates.includes(candidate)) continue;
      if (!fallback) fallback = candidate;
      if (isActiveUnderFillFirstThreshold(config, candidate, model)) return candidate;
    }
    return fallback ?? ordered[0] ?? null;
  }

  function pickAlternateAnthropicAccount(
    config: OcxConfig,
    excludeId: string,
    now: number,
    decision: AnthropicRouteDecision | null,
    model?: string,
    excludedAccountIds?: ReadonlySet<string>,
  ): string | null {
    if (!admitted(config)) return null;
    const strategy = isAnthropicAccountPoolEnabled(config) ? anthropicPoolStrategy(config) : "quota";
    const eligible = preferredTier(config, routeCandidates(getEligibleAnthropicAccounts(now, model), decision).filter(id => id !== excludeId && !excludedAccountIds?.has(id)), decision, model);
    if (strategy === "round-robin" || strategy === "reset-near-weighted") {
      const weightOf = strategy === "reset-near-weighted" ? anthropicResetNearWeightOf(eligible, now) : undefined;
      return peekRoundRobinAccount(poolKey, eligible, stickyLimitForPool(config), weightOf);
    }
    if (strategy === "fill-first") {
      return pickNextFillFirstAnthropicAccount(config, excludeId, eligible, decision, model);
    }
    return pickLowestUsage(config, excludeId, now, decision, model, excludedAccountIds);
  }

  function anthropicResetNearWeightOf(eligible: readonly string[], now: number) {
    return resetNearWeightOf(eligible, id => getAnthropicResetNearQuota(PROVIDER, id, now), now);
  }

  function stickyLimitForPool(config: OcxConfig): number {
    return normalizeAccountPoolStickyLimit(anthropicAccountPoolConfig(config).stickyLimit);
  }

  function anthropicPoolStrategy(config: OcxConfig): OcxAccountPoolRotationStrategy {
    return normalizeAccountPoolStrategy(anthropicAccountPoolConfig(config).strategy);
  }

  function isActiveUnderFillFirstThreshold(
    config: OcxConfig,
    accountId: string,
    model?: string,
    resolvedThreshold?: number,
  ): boolean {
    const threshold = resolvedThreshold ?? anthropicAccountAutoSwitchThreshold(config, accountId);
    if (threshold <= 0) return true;
    const window = anthropicQuotaWindow(anthropicAccountPoolConfig(config));
    if (window === "weekly" && exhausted5h(accountId)) return false;
    // Unknown usage must not force fill-first to abandon the active account.
    if (!hasKnownUsage(config, accountId, model)) return true;
    return usageScore(config, accountId, model) < threshold;
  }

  /**
   * Fill-first: keep eligible active under threshold; otherwise advance to the next
   * eligible id in stable sorted order after the current active (wrapping).
   */
  function pickFillFirstAnthropicAccount(config: OcxConfig, now: number, decision: AnthropicRouteDecision | null, model?: string): string | null {
    const eligible = preferredTier(config, routeCandidates(getEligibleAnthropicAccounts(now, model), decision), decision, model);
    if (eligible.length === 0) return null;

    const set = getAccountSet(PROVIDER);
    const active = set?.activeAccountId;
    if (active && eligible.includes(active) && (!model || !anthropicModelExhausted(active, model)) && isActiveUnderFillFirstThreshold(config, active, model)) {
      return active;
    }

    if (!active || !set) {
      const ordered = usesDeclaredRouteOrder(eligible, decision) ? eligible : [...eligible].sort((a, b) => a.localeCompare(b));
      for (const id of ordered) {
        if (isActiveUnderFillFirstThreshold(config, id, model)) return id;
      }
      return ordered[0] ?? null;
    }

    return pickNextFillFirstAnthropicAccount(config, active, eligible, decision, model);
  }

  /**
   * Narrow eligible round-robin placement candidates to accounts with quota headroom under
   * their effective auto-switch threshold (matching Codex `roundRobinPlacementCandidates` and
   * Anthropic's `preferredTier` / `fill-first` headroom predicate). Thresholds are preferences,
   * never eligibility: when no candidate has headroom, fall back to non-model-exhausted accounts
   * and then the full eligible list. `reset-near-weighted` keeps its own fixed cutoffs and does
   * not apply `autoSwitchThreshold` here.
   */
  function roundRobinPlacementCandidates(
    config: OcxConfig,
    eligible: string[],
    strategy: "round-robin" | "reset-near-weighted",
    model?: string,
  ): string[] {
    if (strategy !== "round-robin") {
      const modelAvailable = model ? eligible.filter(id => !anthropicModelExhausted(id, model)) : eligible;
      return modelAvailable.length > 0 ? modelAvailable : eligible;
    }
    if (eligible.length === 0) return eligible;
    // Load one fresh account snapshot per pass so peek and commit each see live policy
    // without caching across a credential await or reloading the auth store per candidate.
    const accountsById = new Map((getAccountSet(PROVIDER)?.accounts ?? []).map(row => [row.id, row]));
    const thresholdOf = (id: string) => effectiveAnthropicAccountThresholdForInstance(instance, config, accountsById.get(id));
    const window = anthropicQuotaWindow(anthropicAccountPoolConfig(config));
    const available = window === "weekly"
      ? eligible.filter(id => !exhausted5h(id) || thresholdOf(id) === 0)
      : eligible;
    const modelAvailable = model ? available.filter(id => !anthropicModelExhausted(id, model)) : available;
    const base = modelAvailable.length > 0 ? modelAvailable : available.length > 0 ? available : eligible;
    const withHeadroom = base.filter(id => isActiveUnderFillFirstThreshold(config, id, model, thresholdOf(id)));
    return withHeadroom.length > 0 ? withHeadroom : base;
  }

  /**
   * Unbound new-session pick for round-robin / fill-first. Returns null to fall through
   * to the legacy quota path (or when the strategy is quota).
   */
  function pickUnboundStrategyAccount(
    config: OcxConfig,
    now: number,
    decision: AnthropicRouteDecision | null,
    model?: string,
  ): { accountId: string; reason: "round-robin" | "fill-first" } | null {
    const strategy = anthropicPoolStrategy(config);
    if (strategy === "quota") return null;

    if (strategy === "round-robin" || strategy === "reset-near-weighted") {
      const eligible = preferredTier(config, routeCandidates(getEligibleAnthropicAccounts(now, model), decision), decision, model);
      const limit = stickyLimitForPool(config);
      const candidates = roundRobinPlacementCandidates(config, eligible, strategy, model);
      const weightOf = strategy === "reset-near-weighted" ? anthropicResetNearWeightOf(candidates, now) : undefined;
      const picked = peekRoundRobinAccount(poolKey, candidates, limit, weightOf);
      if (!picked) return null;
      return { accountId: picked, reason: "round-robin" };
    }

    if (strategy === "fill-first") {
      const picked = pickFillFirstAnthropicAccount(config, now, decision, model);
      if (!picked) return null;
      return { accountId: picked, reason: "fill-first" };
    }

    return null;
  }

  /**
   * Resolve which Anthropic OAuth account should serve this session.
   * When the pool is disabled, retain the active account unless the operator paused it.
   */
  function resolveAnthropicAccountForSession(
    sessionKey: string | null | undefined,
    config: OcxConfig,
    now = Date.now(),
    decision: AnthropicRouteDecision | null = null,
    model?: string,
  ): AnthropicAccountSelection {
    if (!admitted(config)) return { accountId: null, reason: "none", routePosition: decision?.position };
    const set = getAccountSet(PROVIDER);
    if (!set || set.accounts.length === 0) return { accountId: null, reason: "none", ...(decision ? { routePosition: decision.position } : {}) };
    const scoped = decision && !decision.fallback
      ? set.accounts.filter(account => decision.accounts.includes(account.id)) : set.accounts;
    if (scoped.length > 0 && scoped.every(account => account.paused === true)) {
      return { accountId: null, reason: "paused", routePosition: decision?.position };
    }

    if (manualPreference === undefined) {
      manualPreference = set.selectionRevision !== undefined && set.priorityRevision !== set.selectionRevision
        ? { accountId: set.activeAccountId, revision: set.selectionRevision }
        : null;
    }

    const eligible = routeCandidates(getEligibleAnthropicAccounts(now, model), decision);
    if (eligible.length === 0) {
      // Pause, removal and reauthentication are not cooldown evidence. Classify only
      // usable members of this strict route (or the ordinary pool after fallback widens).
      const recoverable = set.accounts.filter(account =>
        (!decision || decision.fallback || decision.accounts.includes(account.id))
        && account.paused !== true && account.needsReauth !== true && isPoolCredentialUsable(account.id, now));
      const cooled = recoverable.length > 0 && recoverable.every(account => isCooled(account.id, now) || anthropicRatePauseUntil(account.id, now) || anthropicFamilyRejected(account.id, model, now));
      if (cooled || decision) return { accountId: null, reason: cooled ? "all-cooled" : "none", routePosition: decision?.position };
    }

    if (!isAnthropicAccountPoolEnabled(config)) {
      const active = set.accounts.find(account => account.id === set.activeAccountId);
      // Disabled proactive rotation does not authorize a paused slot or an entirely cooled pool.
      if (active?.paused || isCooled(set.activeAccountId, now) || anthropicRatePauseUntil(set.activeAccountId, now) || anthropicFamilyRejected(set.activeAccountId, model, now)) {
        return { accountId: eligible[0] ?? null, reason: eligible.length > 0 ? "only-eligible" : "none" };
      }
      return { accountId: set.activeAccountId, reason: "pool-disabled" };
    }

    // A manual choice is a one-dispatch preference, not a lower-priority quota hint.
    // Consume it only after admission commits, so a failed token lookup cannot spend it.
    if (manualPreference && !sessionAffinity.get(affinityKey(sessionKey), set, now)) {
      if (manualPreference.accountId !== set.activeAccountId || manualPreference.revision !== set.selectionRevision) {
        manualPreference = null;
      } else {
        const chosen = manualPreference.accountId;
        const quota = getCachedProviderAccountQuota(PROVIDER, chosen);
        const exhausted = anthropicModelPercents(quota, model).some(percent => percent >= 100);
        if (!exhausted && eligible.includes(chosen)) {
          return { accountId: chosen, reason: "manual", routePosition: decision?.position };
        }
      }
    }

    const key = affinityKey(sessionKey);
    if (key) {
      const affined = sessionAffinity.get(key, set, now);
      if (affined && now - affined.lastUsedAt <= AFFINITY_IDLE_TTL_MS) {
        const stillThere = set.accounts.some(a => a.id === affined.accountId && a.paused !== true && a.needsReauth !== true);
        const stillUsable = stillThere && !isCooled(affined.accountId, now)
          && isPoolCredentialUsable(affined.accountId, now);
        if (stillUsable && eligible.includes(affined.accountId) && (!model || !anthropicModelExhausted(affined.accountId, model))) {
          sessionAffinity.set(key, { ...affined, lastUsedAt: now }, set);
          return { accountId: affined.accountId, reason: "affinity", routePosition: decision?.position };
        }
        // A model route may exclude a healthy binding only for this request. Keep it for
        // another model; remove bindings only when the account itself became unusable.
        if (!stillUsable) sessionAffinity.delete(key);
      }
    }

    const strategy = anthropicPoolStrategy(config);
    // An unbound pick holds the active account only while it sits in the preferred order tier.
    const preferred = preferredTier(config, eligible, decision, model, set);
    // No session identity (Desktop turns without a sticky key): hold the current
    // active for new-session rotation strategies while it can still serve the turn.
    if (!key && (strategy === "round-robin" || strategy === "fill-first" || strategy === "reset-near-weighted")) {
      const activeOk = set.accounts.some(a => a.id === set.activeAccountId && a.needsReauth !== true)
        && !isCooled(set.activeAccountId, now)
        && preferred.includes(set.activeAccountId) && (!model || !anthropicModelExhausted(set.activeAccountId, model));
      if (activeOk) {
        return { accountId: set.activeAccountId, reason: "active", routePosition: decision?.position };
      }
    }

    const strategyPick = pickUnboundStrategyAccount(config, now, decision, model);
    if (strategyPick) {
      return { accountId: strategyPick.accountId, reason: strategyPick.reason, routePosition: decision?.position };
    }

    const threshold = anthropicAccountAutoSwitchThreshold(config, set.activeAccountId);
    const activeUsable = set.accounts.some(a => a.id === set.activeAccountId && a.needsReauth !== true)
      && !isCooled(set.activeAccountId, now)
      && eligible.includes(set.activeAccountId) && (!model || !anthropicModelExhausted(set.activeAccountId, model));
    const activeOk = activeUsable && preferred.includes(set.activeAccountId);

    let accountId: string | null = null;
    let reason: AnthropicAccountSelectionReason = "none";

    if (threshold > 0) {
      const window = anthropicQuotaWindow(anthropicAccountPoolConfig(config));
      // Unknown usage must NOT force a switch away from the healthy active account.
      if (activeOk
        && !(window === "weekly" && exhausted5h(set.activeAccountId))
        && (!hasKnownUsage(config, set.activeAccountId, model) || usageScore(config, set.activeAccountId, model) < threshold)) {
        accountId = set.activeAccountId;
        reason = "active";
      } else {
        const picked = pickLowestUsage(config, undefined, now, decision, model);
        if (picked) {
          accountId = picked;
          reason = activeOk && picked === set.activeAccountId ? "active" : "lowest-usage";
        } else if (activeOk) {
          accountId = set.activeAccountId;
          reason = "active";
        }
      }
    } else if (activeOk) {
      accountId = set.activeAccountId;
      reason = "active";
    } else {
      const picked = pickLowestUsage(config, set.activeAccountId, now, decision, model);
      if (picked) {
        accountId = picked;
        // A usable active account passed over for an earlier order tier is a choice, not a last resort.
        reason = activeUsable ? "lowest-usage" : "only-eligible";
      } else if (activeUsable) {
        accountId = set.activeAccountId;
        reason = "active";
      }
    }

    if (!accountId) {
      const anyCooled = set.accounts.some(a => !a.paused && (!decision || decision.accounts.includes(a.id)) && isCooled(a.id, now));
      return { accountId: null, reason: anyCooled ? "all-cooled" : "none", routePosition: decision?.position };
    }

    return { accountId, reason, routePosition: decision?.position };
  }

  /** Shared local refusal policy for Responses and native Messages after asynchronous waits. */
  async function resolveAnthropicDispatchAccountId(
    config: OcxConfig,
    sessionKey: string | null = null,
    decision: AnthropicRouteDecision | null = null,
    model?: string,
  ): Promise<string> {
    const now = Date.now();
    const selection = resolveAnthropicAccountForSession(sessionKey, config, now, decision, model);
    if (selection.reason === "all-cooled") {
      throw anthropicPoolCooldownError(now, decision, model);
    }
    if (selection.reason === "paused" || !selection.accountId || !getEligibleAnthropicAccounts(now, model).includes(selection.accountId)) {
      const { OAuthAccountPausedError, OAuthLoginRequiredError } = await import("./index");
      const active = getAccountSet(PROVIDER)?.activeAccountId;
      // Pool-off fresh admission resolves the active credential first. Preserve that
      // paused-active refusal when no usable survivor could take over from it.
      if (selection.reason === "paused" || (!isAnthropicAccountPoolEnabled(config) && active
        && getAccountCredentialWithStatus(PROVIDER, active)?.paused)) throw new OAuthAccountPausedError();
      throw new OAuthLoginRequiredError(PROVIDER);
    }
    return selection.accountId;
  }

  function bindAnthropicSessionAffinity(
    sessionKey: string | null | undefined,
    accountId: string,
    now = Date.now(),
  ): void {
    const key = affinityKey(sessionKey);
    if (!key || !normalizeAffinityComponent(accountId)) return;
    sessionAffinity.set(key, { accountId, lastUsedAt: now });
  }

  function clearAnthropicSessionAffinityForAccount(accountId: string): void {
    sessionAffinity.invalidate(getAccountSet(PROVIDER), id => id !== accountId);
    // The roster just lost or changed a member. This is the account-removal path, so the next
    // activation question must re-read rather than answer from a count taken while the account
    // was still present -- otherwise a delete leaves a stale quorum for the length of the TTL.
    quorumCache = null;
  }

  /**
   * Record a 429 for `failedAccountId`, cool it, clear its affinity, and pick a failover
   * account. Does NOT promote the store active account — caller should promote only after a
   * successful retry (or token resolve).
   */
  function rotateAnthropicAccountOn429(
    config: OcxConfig,
    failedAccountId: string,
    retryAfterHeader: string | null | undefined,
    sessionKey?: string | null,
    now = Date.now(),
    rateLimitHeaders?: AnthropicRateLimitHeaders | null,
    decision: AnthropicRouteDecision | null = null,
    model?: string,
  ): string | null {
    return rotateAnthropicAccountOnRefusal(config, failedAccountId, 429, retryAfterHeader, sessionKey, now, rateLimitHeaders, decision, model);
  }

  /** The caller proves that a 403 is an account refusal before entering this pool policy. */
  function rotateAnthropicAccountOnRefusal(
    config: OcxConfig,
    failedAccountId: string,
    status: 429 | 403,
    retryAfterHeader: string | null | undefined,
    sessionKey?: string | null,
    now = Date.now(),
    rateLimitHeaders?: AnthropicRateLimitHeaders | null,
    decision: AnthropicRouteDecision | null = null,
    model?: string,
    excludedAccountIds?: ReadonlySet<string>,
  ): string | null {
    if (!recordAnthropicAccountRefusal(config, failedAccountId, status, retryAfterHeader, now, rateLimitHeaders)) return null;

    // The pool's strategy is a PROACTIVE policy. When the pool is disabled, reactive
    // presence-only recovery must not silently reactivate round-robin/fill-first merely
    // because those dormant values remain in config. The quota picker is the neutral
    // recovery policy already used by the default strategy.
    const next = isAnthropicAccountPoolEnabled(config)
      ? pickAlternateAnthropicAccount(config, failedAccountId, now, decision, model, excludedAccountIds)
      : pickLowestUsage(config, failedAccountId, now, null, model, excludedAccountIds);
    if (!next) {
      console.warn(`[${instance}-pool] ${decision ? `route:#${decision.position} ` : ""}no eligible replacement; returning ${status}`);
      return null;
    }

    console.warn(status === 403
      ? `[${instance}-pool] ${decision ? `route:#${decision.position} ` : ""}account unavailable (403); failing over`
      : `[${instance}-pool] ${decision ? `route:#${decision.position} ` : ""}429 on ${formatAnthropicAccountOrdinal(failedAccountId)}; failing over to ${formatAnthropicAccountOrdinal(next)}`);

    return next;
  }

  /** Record the account refusal even when this request has no remaining retry sends. */
  function recordAnthropicAccount429(
    config: OcxConfig,
    failedAccountId: string,
    retryAfterHeader: string | null | undefined,
    now = Date.now(),
    rateLimitHeaders?: AnthropicRateLimitHeaders | null,
  ): boolean {
    return recordAnthropicAccountRefusal(config, failedAccountId, 429, retryAfterHeader, now, rateLimitHeaders);
  }

  /** Account entitlement refusals use a finite backoff; renewing a plan does not require login. */
  function recordAnthropicAccountRefusal(
    config: OcxConfig,
    failedAccountId: string,
    status: 429 | 403,
    retryAfterHeader: string | null | undefined,
    now = Date.now(),
    rateLimitHeaders?: AnthropicRateLimitHeaders | null,
  ): boolean {
    if (!admitted(config)) return false;
    // Reactive 429 failover is NOT gated on the pool flag. That flag buys PROACTIVE routing --
    // session affinity, quota-ranked new-session selection, autoSwitchThreshold, strategy -- all
    // of which move a HEALTHY request and stay opt-in. Rotating away from an account upstream has
    // just rate-limited is a different thing: it only ever runs after a refusal, and stranding a
    // 429 while a second logged-in account sits idle is a defect, not a configuration choice.
    // Presence is the activation rule, the same one an apiKeyPool of two keys already uses.
    // A sent turn may finish after its account is paused; its one remaining successor is
    // still a valid reactive recovery even though the current unpaused quorum is now one.
    if (!isAnthropicAccountPoolEnabled(config) && !hasAnthropicFailoverQuorum(now)
      && !getAccountCredentialWithStatus(PROVIDER, failedAccountId)?.paused) return false;

    if (status === 429) {
      const headers = rateLimitHeaders ?? new Headers();
      const kind = classifyAnthropic429({ get: name => name === "retry-after" ? retryAfterHeader ?? null : headers.get(name) }, now);
      if (kind !== "shared-quota") {
        if (kind === "transient-rate") pauseAnthropicRateAdmission(failedAccountId, now + (anthropicRetryAfterMs(retryAfterHeader, now) ?? 100));
        return false;
      }
    }

    // Retry-After first: it is the header written FOR this decision. The rejected window's
    // reset is the fallback, because a 429 that omits Retry-After still carries it -- and
    // without that fallback such a refusal cools for the 60s default and the exhausted
    // account is back in the rotation a minute later.
    const parsedRetry = parseRetryAfterMs(retryAfterHeader, now);
    const resetDerived = status === 429 && parsedRetry === undefined ? parseRateLimitReset(rateLimitHeaders, now) : undefined;
    const quotaReset = status === 429 ? rejectedWindowsReset(rateLimitHeaders, now) : undefined;
    const cooldownMs = parsedRetry ?? resetDerived?.delayMs ?? (status === 403 ? ACCOUNT_REFUSAL_COOLDOWN_MS : DEFAULT_COOLDOWN_MS);
    const cooldownGeneration = noteAnthropicCooldownMutation(failedAccountId);
    upstreamHealth.set(failedAccountId, {
      cooldownUntil: now + cooldownMs,
      cooldownSource: parsedRetry !== undefined
        ? "retry-after"
        : resetDerived !== undefined ? "reset-derived" : "default",
      ...(resetDerived ? { rejectedQuotaWindows: resetDerived.rejectedQuotaWindows } : {}),
      cooldownGeneration,
      recordedAt: now,
      refusalStatus: status,
      refusedQuotaWindows: status === 429 ? rejectedQuotaWindowsIn(rateLimitHeaders) : [],
      ...(quotaReset !== undefined ? { quotaReset } : {}),
    });
    sweepExpiredOnWrite(now);
    clearAnthropicSessionAffinityForAccount(failedAccountId);
    notePoolRotationFailure(poolKey, failedAccountId);
    // The refused account changed the eligible roster even when no retry send remains.
    quorumCache = null;

    return true;
  }

  /** Commit the selected account before dispatch; rejected proposals have no routing side effects. */
  async function promoteAnthropicActiveAccount(
    accountId: string,
    expectedSelection: OAuthAccountSelection | null,
    options: AnthropicSelectionRoutingOptions,
  ): Promise<OAuthAccountSelection | null> {
    if (!admitted(options.config)) return null;
    if (!expectedSelection || !routeCandidates(getEligibleAnthropicAccounts(Date.now(), options.model), options.routeDecision ?? null).includes(accountId)) return null;
    const committed = await commitOAuthAccountSelection(PROVIDER, accountId, {
      expectedSelection,
      expectedCredentialGeneration: options.expectedCredentialGeneration,
      requireUsableAccount: true,
    });
    if (!committed) return null;
    return commitAnthropicSelectionRouting(accountId, expectedSelection, committed, options) ? committed : null;
  }

  /** Runs when an account is chosen, or at commit when no turn was taken. A rejected proposal does not undo it. */
  function advanceRotation(accountId: string, options: AnthropicSelectionRoutingOptions): void {
    const rotationStrategy = anthropicPoolStrategy(options.config);
    const weighted = rotationStrategy === "reset-near-weighted";
    if (options.reason === "affinity" || !(rotationStrategy === "round-robin" || (weighted && options.reason !== "active"))) return;
    const limit = stickyLimitForPool(options.config);
    const now = Date.now();
    const eligible = preferredTier(options.config, routeCandidates(getEligibleAnthropicAccounts(now, options.model), options.routeDecision ?? null), options.routeDecision ?? null, options.model);
    const candidates = options.reason === "round-robin" || weighted
      ? roundRobinPlacementCandidates(options.config, eligible, rotationStrategy, options.model)
      : eligible;
    const weightOf = weighted ? anthropicResetNearWeightOf(candidates, now) : undefined;
    const picked = pickRoundRobinAccount(poolKey, candidates, limit, weightOf);
    if (picked !== accountId) seedPoolRotationAccount(poolKey, accountId);
    notePoolRotationSuccess(poolKey, accountId, limit);
  }

  function placementKey(options: AnthropicSelectionRoutingOptions): string | null {
    const key = affinityKey(options.sessionKey);
    return key && JSON.stringify([key, options.routeDecision?.accounts ?? null]);
  }

  /**
   * Settle a pool selection in the same synchronous step that made it, and move the rotation on. The
   * commit waits for the credential and the store, and conversations that start in that time must not
   * all get this account. Simultaneous requests of one new conversation share its first placement.
   * That placement lives in memory only, ends with any operator change and never replaces a pending
   * manual choice: it is not an affinity yet.
   */
  function takeAnthropicRotationTurn(selection: AnthropicAccountSelection, options: AnthropicSelectionRoutingOptions): AnthropicAccountSelection {
    if (!selection.accountId || selection.reason === "affinity" || !isAnthropicAccountPoolEnabled(options.config)) return selection;
    const key = placementKey(options);
    const current = captureOAuthAccountSelection(PROVIDER);
    const now = Date.now();
    const placed = key ? placements.get(key) : undefined;
    if (placed && selection.reason !== "manual" && current && now - placed.at <= PLACEMENT_TTL_MS && sameAutomaticSelectionLine(PROVIDER, placed.selection, current)
      && routeCandidates(getEligibleAnthropicAccounts(now, options.model), options.routeDecision ?? null).includes(placed.accountId)
      && !(options.model && anthropicModelExhausted(placed.accountId, options.model))) {
      return { ...selection, accountId: placed.accountId, reason: "affinity" };
    }
    advanceRotation(selection.accountId, { ...options, reason: selection.reason });
    if (key && current) {
      for (const [id, entry] of placements) if (now - entry.at > PLACEMENT_TTL_MS || placements.size >= MAX_PLACEMENTS) placements.delete(id);
      placements.set(key, { accountId: selection.accountId, selection: current, at: now });
    }
    return selection;
  }

  /** Main's shared selection owner calls this only after its authoritative commit succeeds. */
  function commitAnthropicSelectionRouting(
    accountId: string,
    expectedSelection: OAuthAccountSelection,
    committed: OAuthAccountSelection,
    options: AnthropicSelectionRoutingOptions,
  ): boolean {
    if (!admitted(options.config)) return false;
    if (getAccountCredentialWithStatus(PROVIDER, accountId)?.paused || committed.accountId !== accountId || (options.routeDecision
      && !routeCandidates(getEligibleAnthropicAccounts(Date.now(), options.model), options.routeDecision).includes(accountId))) return false;
    const current = captureOAuthAccountSelection(PROVIDER);
    // The pool may have placed another conversation since the store answered.
    if (!current || !(current.accountId === committed.accountId && current.revision === committed.revision
      || isAnthropicAccountPoolEnabled(options.config) && sameAutomaticSelectionLine(PROVIDER, committed, current))) return false;
    if (isAnthropicAccountPoolEnabled(options.config)) {
      if (!options.rotationTurnTaken) advanceRotation(accountId, options);
      const key = affinityKey(options.sessionKey);
      // A request that chose before a refusal must not end the placement made after it.
      const placement = placementKey(options);
      if (placement && placements.get(placement)?.accountId === accountId) placements.delete(placement);
      const bound = key ? sessionAffinity.get(key) : undefined;
      const eligibleAtCommit = options.routeDecision && bound ? getEligibleAnthropicAccounts() : [];
      const preserveExcludedAffinity = options.routeDecision && bound && bound.accountId !== accountId
        && Date.now() - bound.lastUsedAt <= AFFINITY_IDLE_TTL_MS
        && eligibleAtCommit.includes(bound.accountId)
        && !routeCandidates(eligibleAtCommit, options.routeDecision).includes(bound.accountId);
      // A transient detour must not become a rebinding just because the pause expired while
      // the alternate's credential and this commit were awaited (#7813). Shared-quota and
      // entitlement refusals clear the binding explicitly before any alternate is committed,
      // and measured exhaustion of the bound account always outranks a recent throttle.
      const preservePausedAffinity = bound && bound.accountId !== accountId
        && !(options.model && anthropicModelExhausted(bound.accountId, options.model))
        && (anthropicRatePauseUntil(bound.accountId) !== undefined || anthropicRatePausedRecently(bound.accountId)
          || anthropicFamilyRejected(bound.accountId, options.model));
      const preserveDetourAffinity = options.preserveSessionAffinity === true
        && bound && bound.accountId !== accountId
        && !(options.model && anthropicModelExhausted(bound.accountId, options.model))
        && getEligibleAnthropicAccounts(Date.now(), options.model).includes(bound.accountId);
      if (key && bound && (preserveExcludedAffinity || preservePausedAffinity || preserveDetourAffinity)) sessionAffinity.set(key, { ...bound, lastUsedAt: Date.now() });
      else bindAnthropicSessionAffinity(options.sessionKey, accountId);
    }
    if (manualPreference === undefined || (manualPreference?.accountId === expectedSelection.accountId
      && manualPreference.revision === expectedSelection.revision)) manualPreference = null;
    return true;
  }

  function requestAnthropicSessionAffinityReset(): void {
    sessionAffinity.clear();
    placements.clear();
    manualSelectionGeneration++;
    manualResetPending = true;
  }

  /**
   * Manual selection resets session affinity and seeds the RR ring so the next
   * unbound new session honors the operator-chosen account (Codex parity).
   */
  function resetAnthropicRoutingForManualSelection(accountId: string): void {
    requestAnthropicSessionAffinityReset();
    manualPreference = captureOAuthAccountSelection(PROVIDER);
    seedPoolRotationAccount(poolKey, accountId);
    // A manual account selection is an operator statement about the roster; do not answer the
    // next activation question from a count read before it.
    quorumCache = null;
  }

  async function flushAnthropicManualSelectionReset(): Promise<boolean> {
    if (!manualResetPending) return true;
    const generation = manualSelectionGeneration;
    const persisted = await sessionAffinity.flushConfirmed();
    if (persisted && generation === manualSelectionGeneration) manualResetPending = false;
    return persisted && generation === manualSelectionGeneration;
  }

  /** Complete a reset without selecting, resuming or requiring an account. */
  async function resetAnthropicSessionAffinityConfirmed(): Promise<boolean> {
    requestAnthropicSessionAffinityReset();
    return flushAnthropicManualSelectionReset();
  }

  /** Publish pause invalidation without clearing bindings of unrelated eligible accounts. */
  async function flushAnthropicAccountPause(): Promise<boolean> {
    sessionAffinity.invalidate(); // Also hydrates when the pause event preceded this routing owner.
    if (manualResetPending) return flushAnthropicManualSelectionReset();
    return sessionAffinity.flushConfirmed();
  }

  /**
   * Resolve a bearer for pool traffic without adopting a newer global Claude CLI
   * credential into a background multiauth `local-cli` slot (same fail-closed rule
   * as quota probes).
   */
  async function getAnthropicPoolAccessToken(accountId: string): Promise<string> {
    const row = getAccountCredentialWithStatus(PROVIDER, accountId);
    if (row?.paused) {
      const { OAuthAccountPausedError } = await import("./index");
      throw new OAuthAccountPausedError();
    }
    const stored = row?.credential;
    if (!stored) {
      const { OAuthLoginRequiredError } = await import("./index");
      throw new OAuthLoginRequiredError(PROVIDER);
    }
    if (instance === "anthropic2" && stored.source === "local-cli") {
      const { OAuthLoginRequiredError } = await import("./index");
      throw new OAuthLoginRequiredError(instance);
    }
    if (stored.expires > Date.now() + REFRESH_SKEW_MS) return stored.access;
    if (!canRefreshAnthropicPoolAccount(accountId)) {
      throw new Error("background local-cli token expired; refuse CLI-adopting refresh for pool");
    }
    const { getValidAccessTokenForAccount } = await import("./index");
    return getValidAccessTokenForAccount(PROVIDER, accountId);
  }

  /** Resolve through the pool's local-CLI restrictions, then bind the exact returned generation. */
  async function getAnthropicPoolAccessSnapshot(accountId: string): Promise<OAuthAccessSnapshot> {
    const accessToken = await getAnthropicPoolAccessToken(accountId);
    const row = getAccountCredentialWithStatus(PROVIDER, accountId);
    if (row?.paused) {
      const { OAuthAccountPausedError } = await import("./index");
      throw new OAuthAccountPausedError();
    }
    if (!row || row.needsReauth || row.credential.access !== accessToken
      || row.credential.expires <= Date.now()) {
      throw new Error("Anthropic pool credential changed during account selection");
    }
    return { provider: PROVIDER, accountId, accessToken, generation: credentialGeneration(row.credential) };
  }

  /**
   * Whether the pool may refresh this account's token. Background `local-cli` slots must not
   * adopt the global Claude CLI credential (same fail-closed rule as quota probes).
   */
  function canRefreshAnthropicPoolAccount(accountId: string): boolean {
    const set = getAccountSet(PROVIDER);
    if (set?.accounts.find(account => account.id === accountId)?.paused) return false;
    const cred = getAccountCredential(PROVIDER, accountId);
    if (!cred) return false;
    if (instance === "anthropic2" && cred.source === "local-cli") return false;
    if (cred.source !== "local-cli") return true;
    return set?.activeAccountId === accountId;
  }

  // Pause changes eligibility, not health. Do not reset cooldowns or cancel sent turns.
  function onPause(): void {
    quorumCache = null;
    sessionAffinity.invalidate();
  }
  // A threshold write must fence in-flight automatic proposals, but it does not
  // revoke an operator's one-dispatch choice. Rebase only that still-owned choice;
  // an intervening account change clears it, so an ABA selection is not resurrected.
  function onPolicy(event: Parameters<Parameters<typeof subscribeOAuthAccountRoutingPolicyChanges>[0]>[0]): void {
    if (event.provider !== PROVIDER || !manualPreference) return;
    if (manualPreference.accountId !== event.before.accountId
      || manualPreference.revision !== event.before.revision) return;
    manualPreference = event.after.accountId === manualPreference.accountId ? { ...event.after } : null;
  }
  // Any non-policy selection generation supersedes the pending one-shot choice.
  // Threshold mutations rebase it first, before this generic notification runs.
  function onSelection(event: Parameters<Parameters<typeof subscribeAccountSelections>[0]>[0]): void {
    if (event.provider !== PROVIDER || event.kind !== "oauth") return;
    const snapshot = getAccountSet(PROVIDER);
    sessionAffinity.invalidate(snapshot);
    if (!manualPreference) return;
    if (snapshot?.activeAccountId !== manualPreference.accountId
      || snapshot.selectionRevision !== manualPreference.revision) manualPreference = null;
  }


  function reconcile(context: GenerationContext, config?: OcxConfig): number {
    let removed = 0;
    const valid = (id: string) => context.oauthAccountKeys.has(`${instance}\0${id}`)
      && (!config || admitted(config));
    for (const [id] of upstreamHealth) {
      if (valid(id)) continue;
      noteAnthropicCooldownMutation(id);
      upstreamHealth.delete(id);
      removed++;
    }
    removed += sessionAffinity.invalidate(getAccountSet(PROVIDER), valid);
    if (manualPreference && !valid(manualPreference.accountId)) { manualPreference = null; removed++; }
    if (removed > 0) manualSelectionGeneration++;
    quorumCache = null;
    return removed;
  }
  handlers.set(instance, { onPause, onPolicy, onSelection, reconcile });
  return Object.freeze({
    instance, captureAnthropicManualSelectionGeneration, anthropicAccountPoolConfig,
    isAnthropicAccountPoolEnabled, anthropicAutoSwitchThreshold, anthropicAccountAutoSwitchThreshold,
    captureAnthropicCooldownRecovery, settleAnthropicCooldownRecovery, getAnthropicAccountHealthSnapshot,
    clearAnthropicAccountCooldown, clearAnthropicAccountCooldownForReset, sweepExpiredAnthropicRoutingHealth, clearAnthropicAccountPoolState,
    anthropicSessionAffinitySizeForTests, getEligibleAnthropicAccounts, hasAnthropicFailoverQuorum,
    forgetAnthropicFailoverQuorum, getAnthropicPoolRetryAfterSeconds, anthropicPoolCooldownError,
    anthropicPoolUsageLimitAfterRefusal, pickAlternateAnthropicAccount,
    resolveAnthropicAccountForSession, resolveAnthropicDispatchAccountId, bindAnthropicSessionAffinity,
    clearAnthropicSessionAffinityForAccount, rotateAnthropicAccountOn429, rotateAnthropicAccountOnRefusal,
    recordAnthropicAccount429, recordAnthropicAccountRefusal, promoteAnthropicActiveAccount,
    takeAnthropicRotationTurn, commitAnthropicSelectionRouting, resetAnthropicRoutingForManualSelection, flushAnthropicManualSelectionReset, resetAnthropicSessionAffinityConfirmed, flushAnthropicAccountPause, getAnthropicPoolAccessToken,
    getAnthropicPoolAccessSnapshot, canRefreshAnthropicPoolAccount,
  });
}
export function anthropicRoutingFor(instance: AnthropicInstanceId): AnthropicRouting {
  let routing = instances.get(instance);
  if (!routing) { routing = createAnthropicRouting(instance); instances.set(instance, routing); }
  return routing;
}
export function sweepAllAnthropicRoutingHealth(now = Date.now()): number {
  let removed = 0;
  for (const routing of instances.values()) removed += routing.sweepExpiredAnthropicRoutingHealth(now);
  return removed;
}
export function reconcileAnthropicRoutingState(context: GenerationContext, config?: OcxConfig): number {
  let removed = 0;
  for (const handler of handlers.values()) removed += handler.reconcile(context, config);
  return removed;
}
export function clearAllAnthropicAccountPoolState(): void {
  for (const routing of instances.values()) routing.clearAnthropicAccountPoolState();
  clearAllAnthropicFamilyQuota();
  clearAllAnthropicRatePauses();
  clearAllAnthropicCooldownGenerations();
}
subscribeOAuthAccountPauseChanges(provider => { if (isAnthropicInstanceId(provider)) handlers.get(provider)?.onPause(); });
subscribeOAuthAccountRoutingPolicyChanges(event => { if (isAnthropicInstanceId(event.provider)) handlers.get(event.provider)?.onPolicy(event); });
subscribeAccountSelections(event => { if (isAnthropicInstanceId(event.provider)) handlers.get(event.provider)?.onSelection(event); });

export function captureAnthropicManualSelectionGeneration(): number {
  return anthropicRoutingFor("anthropic").captureAnthropicManualSelectionGeneration();
}

export function anthropicAccountPoolConfig(config: OcxConfig): AnthropicAccountPoolConfig {
  return anthropicRoutingFor("anthropic").anthropicAccountPoolConfig(config);
}

export function isAnthropicAccountPoolEnabled(config: OcxConfig): boolean {
  return anthropicRoutingFor("anthropic").isAnthropicAccountPoolEnabled(config);
}

export function anthropicAutoSwitchThreshold(config: OcxConfig): number {
  return anthropicRoutingFor("anthropic").anthropicAutoSwitchThreshold(config);
}

export function anthropicAccountAutoSwitchThreshold(config: OcxConfig, accountId: string): number {
  return anthropicRoutingFor("anthropic").anthropicAccountAutoSwitchThreshold(config, accountId);
}

export function captureAnthropicCooldownRecovery(
  accountId: string,
  now = Date.now(),
): AnthropicCooldownRecoveryClaim | null {
  return anthropicRoutingFor("anthropic").captureAnthropicCooldownRecovery(accountId, now);
}

export function settleAnthropicCooldownRecovery(
  claim: AnthropicCooldownRecoveryClaim,
  quota: ProviderQuota,
): AnthropicCooldownRecoverySettlement {
  return anthropicRoutingFor("anthropic").settleAnthropicCooldownRecovery(claim, quota);
}

export function getAnthropicAccountHealthSnapshot(
  accountId: string,
  now = Date.now(),
): { cooldownUntil?: number; cooldownSource?: AccountHealth["cooldownSource"] } | null {
  return anthropicRoutingFor("anthropic").getAnthropicAccountHealthSnapshot(accountId, now);
}

export function clearAnthropicAccountCooldown(accountId: string): boolean {
  return anthropicRoutingFor("anthropic").clearAnthropicAccountCooldown(accountId);
}

export function clearAnthropicAccountCooldownForReset(
  accountId: string,
  claimedAt: number,
  clearedWindows: ReadonlySet<AnthropicQuotaWindow>,
): "cleared" | "absent" | "newer" | "uncovered" {
  return anthropicRoutingFor("anthropic").clearAnthropicAccountCooldownForReset(accountId, claimedAt, clearedWindows);
}

export function sweepExpiredAnthropicRoutingHealth(now = Date.now()): number {
  return anthropicRoutingFor("anthropic").sweepExpiredAnthropicRoutingHealth(now);
}

export function clearAnthropicAccountPoolState(): void {
  return anthropicRoutingFor("anthropic").clearAnthropicAccountPoolState();
}

export function anthropicSessionAffinitySizeForTests(): number {
  return anthropicRoutingFor("anthropic").anthropicSessionAffinitySizeForTests();
}

export function getEligibleAnthropicAccounts(now = Date.now(), model?: string): string[] {
  return anthropicRoutingFor("anthropic").getEligibleAnthropicAccounts(now, model);
}

export function hasAnthropicFailoverQuorum(now = Date.now()): boolean {
  return anthropicRoutingFor("anthropic").hasAnthropicFailoverQuorum(now);
}

export function forgetAnthropicFailoverQuorum(): void {
  return anthropicRoutingFor("anthropic").forgetAnthropicFailoverQuorum();
}

export function getAnthropicPoolRetryAfterSeconds(now = Date.now(), decision: AnthropicRouteDecision | null = null, model?: string): number | null {
  return anthropicRoutingFor("anthropic").getAnthropicPoolRetryAfterSeconds(now, decision, model);
}

export function anthropicPoolCooldownError(now = Date.now(), decision: AnthropicRouteDecision | null = null, model?: string): AnthropicAccountCooldownError {
  return anthropicRoutingFor("anthropic").anthropicPoolCooldownError(now, decision, model);
}

export function anthropicPoolUsageLimitAfterRefusal(now = Date.now(), decision: AnthropicRouteDecision | null = null, model?: string): AnthropicAccountCooldownError | null {
  return anthropicRoutingFor("anthropic").anthropicPoolUsageLimitAfterRefusal(now, decision, model);
}

export function pickAlternateAnthropicAccount(
  config: OcxConfig,
  excludeId: string,
  now: number,
  decision: AnthropicRouteDecision | null,
  model?: string,
  excludedAccountIds?: ReadonlySet<string>,
): string | null {
  return anthropicRoutingFor("anthropic").pickAlternateAnthropicAccount(config, excludeId, now, decision, model, excludedAccountIds);
}

export function resolveAnthropicAccountForSession(
  sessionKey: string | null | undefined,
  config: OcxConfig,
  now = Date.now(),
  decision: AnthropicRouteDecision | null = null,
  model?: string,
): AnthropicAccountSelection {
  return anthropicRoutingFor("anthropic").resolveAnthropicAccountForSession(sessionKey, config, now, decision, model);
}

export function resolveAnthropicDispatchAccountId(
  config: OcxConfig,
  sessionKey: string | null = null,
  decision: AnthropicRouteDecision | null = null,
  model?: string,
): Promise<string> {
  return anthropicRoutingFor("anthropic").resolveAnthropicDispatchAccountId(config, sessionKey, decision, model);
}

export function bindAnthropicSessionAffinity(
  sessionKey: string | null | undefined,
  accountId: string,
  now = Date.now(),
): void {
  return anthropicRoutingFor("anthropic").bindAnthropicSessionAffinity(sessionKey, accountId, now);
}

export function clearAnthropicSessionAffinityForAccount(accountId: string): void {
  return anthropicRoutingFor("anthropic").clearAnthropicSessionAffinityForAccount(accountId);
}

export function rotateAnthropicAccountOn429(
  config: OcxConfig,
  failedAccountId: string,
  retryAfterHeader: string | null | undefined,
  sessionKey?: string | null,
  now = Date.now(),
  rateLimitHeaders?: AnthropicRateLimitHeaders | null,
  decision: AnthropicRouteDecision | null = null,
  model?: string,
): string | null {
  return anthropicRoutingFor("anthropic").rotateAnthropicAccountOn429(config, failedAccountId, retryAfterHeader, sessionKey, now, rateLimitHeaders, decision, model);
}

export function rotateAnthropicAccountOnRefusal(
  config: OcxConfig,
  failedAccountId: string,
  status: 429 | 403,
  retryAfterHeader: string | null | undefined,
  sessionKey?: string | null,
  now = Date.now(),
  rateLimitHeaders?: AnthropicRateLimitHeaders | null,
  decision: AnthropicRouteDecision | null = null,
  model?: string,
  excludedAccountIds?: ReadonlySet<string>,
): string | null {
  return anthropicRoutingFor("anthropic").rotateAnthropicAccountOnRefusal(config, failedAccountId, status, retryAfterHeader, sessionKey, now, rateLimitHeaders, decision, model, excludedAccountIds);
}

export function recordAnthropicAccount429(
  config: OcxConfig,
  failedAccountId: string,
  retryAfterHeader: string | null | undefined,
  now = Date.now(),
  rateLimitHeaders?: AnthropicRateLimitHeaders | null,
): boolean {
  return anthropicRoutingFor("anthropic").recordAnthropicAccount429(config, failedAccountId, retryAfterHeader, now, rateLimitHeaders);
}

export function recordAnthropicAccountRefusal(
  config: OcxConfig,
  failedAccountId: string,
  status: 429 | 403,
  retryAfterHeader: string | null | undefined,
  now = Date.now(),
  rateLimitHeaders?: AnthropicRateLimitHeaders | null,
): boolean {
  return anthropicRoutingFor("anthropic").recordAnthropicAccountRefusal(config, failedAccountId, status, retryAfterHeader, now, rateLimitHeaders);
}

export function promoteAnthropicActiveAccount(
  accountId: string,
  expectedSelection: OAuthAccountSelection | null,
  options: AnthropicSelectionRoutingOptions,
): Promise<OAuthAccountSelection | null> {
  return anthropicRoutingFor("anthropic").promoteAnthropicActiveAccount(accountId, expectedSelection, options);
}

export function takeAnthropicRotationTurn(selection: AnthropicAccountSelection, options: AnthropicSelectionRoutingOptions): AnthropicAccountSelection {
  return anthropicRoutingFor("anthropic").takeAnthropicRotationTurn(selection, options);
}

export function commitAnthropicSelectionRouting(
  accountId: string,
  expectedSelection: OAuthAccountSelection,
  committed: OAuthAccountSelection,
  options: AnthropicSelectionRoutingOptions,
): boolean {
  return anthropicRoutingFor("anthropic").commitAnthropicSelectionRouting(accountId, expectedSelection, committed, options);
}

export function resetAnthropicRoutingForManualSelection(accountId: string): void {
  return anthropicRoutingFor("anthropic").resetAnthropicRoutingForManualSelection(accountId);
}

export function flushAnthropicManualSelectionReset(): Promise<boolean> {
  return anthropicRoutingFor("anthropic").flushAnthropicManualSelectionReset();
}

export function resetAnthropicSessionAffinityConfirmed(): Promise<boolean> {
  return anthropicRoutingFor("anthropic").resetAnthropicSessionAffinityConfirmed();
}

export function flushAnthropicAccountPause(): Promise<boolean> {
  return anthropicRoutingFor("anthropic").flushAnthropicAccountPause();
}

export function getAnthropicPoolAccessToken(accountId: string): Promise<string> {
  return anthropicRoutingFor("anthropic").getAnthropicPoolAccessToken(accountId);
}

export function getAnthropicPoolAccessSnapshot(accountId: string): Promise<OAuthAccessSnapshot> {
  return anthropicRoutingFor("anthropic").getAnthropicPoolAccessSnapshot(accountId);
}

export function canRefreshAnthropicPoolAccount(accountId: string): boolean {
  return anthropicRoutingFor("anthropic").canRefreshAnthropicPoolAccount(accountId);
}

export async function getAnthropicSidecarAccessTokenForInstance(instance: AnthropicInstanceId, model: string, config: OcxConfig): Promise<string> {
  if (configuredAnthropicInstance(config, instance) !== instance) {
    const { OAuthLoginRequiredError } = await import("./index");
    throw new OAuthLoginRequiredError(instance);
  }
  const routing = anthropicRoutingFor(instance);
  const route = resolveAnthropicModelRouteForInstance(instance, config, model);
  if (route.error) throw new Error("Invalid Anthropic model route configuration");
  const selection = routing.resolveAnthropicAccountForSession(null, config, Date.now(), route.decision, model);
  if (!selection.accountId) throw new Error("No permitted Anthropic account is available for this model");
  return (await routing.getAnthropicPoolAccessSnapshot(selection.accountId)).accessToken;
}
export async function getAnthropicSidecarAccessToken(providerName: string, model: string, config?: OcxConfig): Promise<string> {
  if (providerName === "anthropic2") {
    if (!config) { const { OAuthLoginRequiredError } = await import("./index"); throw new OAuthLoginRequiredError(providerName); }
    return getAnthropicSidecarAccessTokenForInstance("anthropic2", model, config);
  }
  if (providerName !== "anthropic" || !config || !isAnthropicAccountPoolEnabled(config)) {
    const { getValidAccessToken } = await import("./index");
    return getValidAccessToken(providerName);
  }
  return getAnthropicSidecarAccessTokenForInstance("anthropic", model, config);
}
