import type { AnthropicInstanceId } from "../providers/anthropic-instance-id";
import type { getAnthropicResetNearQuota } from "../providers/quota/account-cache";
import type { ProviderQuota } from "../providers/quota-types";
import type { OcxConfig } from "../types";
import type { AnthropicAccountPoolConfig } from "../types/anthropic-account-pool";
import type { AnthropicRouteDecision } from "./anthropic-model-routes";
import type { AnthropicLimitWindow, OAuthAccountSelection } from "./anthropic-routing-score";
import type { AnthropicSessionAffinityStore } from "./anthropic-session-affinity-store";

export type { AnthropicAccountPoolConfig, AnthropicRouteDecision };

/** Read side of `Headers` so callers/tests can pass headers without server imports. */
export type AnthropicRateLimitHeaders = Pick<Headers, "get">;

export const DEFAULT_COOLDOWN_MS = 60_000;
export const ACCOUNT_REFUSAL_COOLDOWN_MS = 10 * 60_000;
export const UNKNOWN_USAGE_SCORE = 100;
export const DEFAULT_AUTO_SWITCH_THRESHOLD = 80;
/** Cap same-request 429 rotations so short Retry-After cannot infinite-loop. */
export const ANTHROPIC_POOL_MAX_FAILOVERS_PER_REQUEST = 3;
export const PLACEMENT_TTL_MS = 60_000;
export const MAX_PLACEMENTS = 1024;
export const QUORUM_CACHE_TTL_MS = 2_000;

/** Local admission refusal across async dispatch; never treat it as provider reachability evidence. */
export class AnthropicAccountCooldownError extends Error {
  /** Retryable wording kept unchanged for combo failover classification. */
  readonly retryableMessage: string;
  constructor(
    readonly retryAfterSeconds: number | null,
    readonly routePosition?: number,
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

export type AnthropicCooldownSource = "retry-after" | "reset-derived" | "default";
export type AnthropicQuotaWindow = "five-hour" | "weekly";

export interface AccountHealth {
  cooldownUntil: number;
  cooldownSource: AnthropicCooldownSource;
  rejectedQuotaWindows?: AnthropicQuotaWindow[];
  cooldownGeneration: number;
  recordedAt: number;
  refusalStatus: 429 | 403;
  refusedQuotaWindows: AnthropicQuotaWindow[];
  aggregateQuotaWindows?: AnthropicQuotaWindow[];
  quotaReset?: { resetAt: number; window?: AnthropicLimitWindow };
}

export interface AnthropicAccountHold {
  until: number;
  quota: boolean;
  reset?: { resetAt: number; window?: AnthropicLimitWindow };
}

export type AnthropicCooldownRecoveryClaim = Readonly<{
  instance: AnthropicInstanceId;
  accountId: string;
  cooldownGeneration: number;
  claimedAt: number;
}>;

export type AnthropicCooldownRecoverySettlement = "cleared" | "retained" | "superseded";

export type AnthropicAccountSelectionReason =
  | "pool-disabled" | "affinity" | "active" | "lowest-usage" | "only-eligible"
  | "round-robin" | "manual" | "fill-first" | "none" | "paused" | "all-cooled";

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
  rotationTurnTaken?: boolean;
  preserveSessionAffinity?: boolean;
}

/** Lazy map so dormant instances allocate no health/affinity storage on reads or events. */
export class RoutingMap<K, V> implements Iterable<[K, V]> {
  private rows?: Map<K, V>;
  get size(): number { return this.rows?.size ?? 0; }
  get(key: K): V | undefined { return this.rows?.get(key); }
  set(key: K, value: V): void { (this.rows ??= new Map()).set(key, value); }
  delete(key: K): boolean { return this.rows?.delete(key) ?? false; }
  clear(): void { this.rows = undefined; }
  *entries(): IterableIterator<[K, V]> { if (this.rows) yield* this.rows; }
  [Symbol.iterator](): IterableIterator<[K, V]> { return this.entries(); }
}

/** Injected quota & cooldown-generation callbacks isolating siblings from the cyclic quota modules. */
export interface AnthropicQuotaBridge {
  readonly anthropicFamilyRejected: (accountId: string, model: string | undefined, now?: number) => boolean;
  readonly anthropicFamilyRetryAt: (accountId: string, model: string | undefined, now?: number) => number | undefined;
  readonly anthropicFamilyHoldState: (accountId: string, model: string | undefined) => { revalidating: boolean; resetAt?: number } | undefined;
  readonly anthropicModelExhausted: (accountId: string, model: string | undefined) => boolean;
  readonly clearAnthropicFamilyQuota: () => void;
  readonly anthropicModelPercents: (quota: ProviderQuota | null, model?: string) => number[];
  readonly anthropicModelRankPercent: (quota: ProviderQuota | null, model?: string) => number | undefined;
  readonly anthropicModelWeeklyPercent: (quota: ProviderQuota | null, model?: string) => number | undefined;
  readonly getCachedProviderAccountQuota: (provider: string, accountId: string) => ProviderQuota | null;
  readonly getAnthropicResetNearQuota: typeof getAnthropicResetNearQuota;
  readonly anthropicCooldownGeneration: (accountId: string) => number;
  readonly clearAnthropicCooldownGenerations: () => void;
  readonly noteAnthropicCooldownMutation: (accountId: string) => number;
  readonly anthropicRatePauseUntil: (accountId: string, now?: number) => number | undefined;
  readonly anthropicRatePausedRecently: (accountId: string, now?: number) => boolean;
  readonly clearAnthropicRatePauses: () => void;
  readonly pauseAnthropicRateAdmission: (accountId: string, until: number) => void;
}

export interface AnthropicPlacementEntry {
  accountId: string;
  selection: OAuthAccountSelection;
  at: number;
}

export interface AnthropicInstanceContext {
  readonly instance: AnthropicInstanceId;
  readonly poolKey: string;
  readonly quota: AnthropicQuotaBridge;
  readonly upstreamHealth: RoutingMap<string, AccountHealth>;
  readonly sessionAffinity: AnthropicSessionAffinityStore;
  readonly placements: RoutingMap<string, AnthropicPlacementEntry>;
  quorumCache: { value: boolean; readAt: number } | null;
  manualPreference: OAuthAccountSelection | null | undefined;
  manualSelectionGeneration: number;
  manualResetPending: boolean;
}
