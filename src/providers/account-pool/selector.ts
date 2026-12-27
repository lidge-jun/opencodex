/**
 * Which account of one provider serves the next request.
 *
 * Pure: no I/O, no clock, no module state. The caller passes what it knows about each account and
 * keeps the result, so every provider with several accounts can share the same rules.
 */
import type { UnifiedAccountQuota } from "../quota-unified/types";

export const ACCOUNT_POOL_STRATEGIES = ["sticky-cache", "round-robin", "least-used", "pinned"] as const;
/**
 * - `sticky-cache` stays on the current account until it is out of quota, which keeps its prompt cache.
 * - `round-robin` gives each new conversation the next account.
 * - `least-used` gives each new conversation the account with the most quota left.
 * - `pinned` uses the selected account only.
 */
export type AccountPoolStrategy = typeof ACCOUNT_POOL_STRATEGIES[number];
export const DEFAULT_ACCOUNT_POOL_STRATEGY: AccountPoolStrategy = "sticky-cache";
export const isAccountPoolStrategy = (value: unknown): value is AccountPoolStrategy =>
  typeof value === "string" && (ACCOUNT_POOL_STRATEGIES as readonly string[]).includes(value);

/** Accounts tried for one request, the first included. */
export const MAX_POOL_ACCOUNTS_PER_REQUEST = 6;
/** Wait after a quota refusal that names no reset time. */
export const DEFAULT_QUOTA_COOLDOWN_MS = 5 * 60_000;
/** A weekly window is the longest wait a provider reports. */
const MAX_QUOTA_COOLDOWN_MS = 8 * 24 * 60 * 60_000;
/** A signed-out or ineligible answer is trusted this long, so a new sign-in is noticed without a refresh. */
export const SIGN_IN_VERDICT_TTL_MS = 5 * 60_000;

export interface PoolAccount {
  id: string;
  /** The account cannot serve anything until a person acts. */
  blocked?: "needs_login" | "not_eligible";
  /** Share left in the tightest window of the requested model's group, from 0 to 1. Absent when unknown. */
  remainingFraction?: number;
  /** When an exhausted window refills, in epoch milliseconds. */
  resetAt?: number;
  /** End of the wait after a quota refusal, in epoch milliseconds. */
  cooldownUntil?: number;
}

export interface PoolRequest {
  strategy: AccountPoolStrategy;
  /** In a stable order, which breaks ties. */
  accounts: readonly PoolAccount[];
  now: number;
  /** The account in use (sticky) or selected by the user (pinned). */
  current?: string;
  /** The account the previous round-robin choice returned. */
  previous?: string;
  /** The account that already holds this conversation. */
  conversation?: string;
  /** Accounts that already refused this request. */
  tried?: readonly string[];
}

export type PoolDecision =
  | { ok: true; id: string }
  | { ok: false; reason: "exhausted" | "needs_login" | "not_eligible" | "none"; retryAt?: number };

const cooling = (account: PoolAccount, now: number): boolean => account.cooldownUntil !== undefined && account.cooldownUntil > now;
/** An exhausted window whose reset time has passed has refilled. */
const empty = (account: PoolAccount, now: number): boolean =>
  account.remainingFraction !== undefined && account.remainingFraction <= 0 && !(account.resetAt !== undefined && account.resetAt <= now);
const available = (account: PoolAccount, now: number): boolean => !account.blocked && !cooling(account, now) && !empty(account, now);

function refusal(accounts: readonly PoolAccount[], now: number): PoolDecision {
  const waiting = accounts.filter(account => !account.blocked);
  if (waiting.length === 0) {
    const reason = accounts.some(account => account.blocked === "needs_login") ? "needs_login" : accounts.length ? "not_eligible" : "none";
    return { ok: false, reason };
  }
  // Each account is back only when both its cooldown and its empty window are over.
  const times = waiting.map(account => Math.max(
    cooling(account, now) ? account.cooldownUntil! : 0, empty(account, now) ? account.resetAt ?? Infinity : 0,
  )).filter(time => time > now && Number.isFinite(time));
  return { ok: false, reason: "exhausted", ...(times.length ? { retryAt: Math.min(...times) } : {}) };
}

/** The first match at or after `from` in list order, wrapping once. */
function nextFrom(accounts: readonly PoolAccount[], from: number, match: (account: PoolAccount) => boolean): PoolAccount | undefined {
  for (let step = 0; step < accounts.length; step++) {
    const account = accounts[(from + step) % accounts.length]!;
    if (match(account)) return account;
  }
  return undefined;
}

export function selectPoolAccount(request: PoolRequest): PoolDecision {
  const { accounts, now, strategy } = request;
  const tried = new Set(request.tried);
  // With nothing to switch to, readings do not decide: the provider answers for that account itself.
  const only = strategy === "pinned" ? accounts.find(account => account.id === request.current)
    : accounts.length === 1 ? accounts[0] : undefined;
  if (only || strategy === "pinned") {
    return only && !tried.has(only.id) ? { ok: true, id: only.id } : refusal(only ? [only] : [], now);
  }
  if (tried.size >= MAX_POOL_ACCOUNTS_PER_REQUEST) return refusal(accounts, now);
  const usable = (account: PoolAccount): boolean => !tried.has(account.id) && available(account, now);
  const at = (id: string | undefined): number => accounts.findIndex(account => account.id === id);

  // A conversation stays where its session is, except under sticky, where the current account decides.
  const conversation = strategy === "sticky-cache" ? undefined : accounts[at(request.conversation)];
  if (conversation && usable(conversation)) return { ok: true, id: conversation.id };

  let choice: PoolAccount | undefined;
  if (strategy === "round-robin") {
    choice = nextFrom(accounts, at(request.previous) + 1, usable);
  } else if (strategy === "least-used") {
    // An unread account ranks after every read one. List order breaks ties.
    for (const account of accounts) {
      if (usable(account) && (!choice || (account.remainingFraction ?? -1) > (choice.remainingFraction ?? -1))) choice = account;
    }
  } else {
    choice = nextFrom(accounts, Math.max(0, at(request.current)), usable);
  }
  return choice ? { ok: true, id: choice.id } : refusal(accounts, now);
}

/** End of the wait after a quota refusal. A reset time that is missing, past or implausible is not used. */
export function quotaCooldownUntil(now: number, resetAt?: number): number {
  return resetAt !== undefined && resetAt > now && resetAt - now <= MAX_QUOTA_COOLDOWN_MS ? resetAt : now + DEFAULT_QUOTA_COOLDOWN_MS;
}

/** What one quota reading says about an account for the model group `groupId`. */
export function poolAccountFromQuota(
  id: string, quota: UnifiedAccountQuota | undefined, groupId: string, now: number, cooldownUntil?: number,
): PoolAccount {
  const account: PoolAccount = { id, ...(cooldownUntil === undefined ? {} : { cooldownUntil }) };
  if (!quota) return account;
  if (quota.status === "needs_login" || quota.status === "not_eligible") {
    return quota.checkedAt !== null && now - quota.checkedAt < SIGN_IN_VERDICT_TTL_MS ? { ...account, blocked: quota.status } : account;
  }
  // A window past its reset has refilled since the reading, and an old reading without a reset time proves nothing.
  const buckets = (quota.groups.find(group => group.id === groupId)?.buckets ?? [])
    .filter(bucket => bucket.resetAt === undefined ? !quota.stale : bucket.resetAt > now);
  if (buckets.length === 0) return account;
  const spent = buckets.filter(bucket => bucket.remainingFraction <= 0);
  const resets = spent.flatMap(bucket => bucket.resetAt === undefined ? [] : [bucket.resetAt]);
  return {
    ...account, remainingFraction: Math.min(...buckets.map(bucket => bucket.remainingFraction)),
    ...(spent.length && resets.length === spent.length ? { resetAt: Math.max(...resets) } : {}),
  };
}
