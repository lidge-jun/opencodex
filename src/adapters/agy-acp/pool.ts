/**
 * Account choice for Antigravity ACP turns: the CLI's default login plus every signed-in named
 * profile, chosen by the shared selector (src/providers/account-pool/selector.ts).
 *
 * This module holds the process-local state the selector needs: the account in use, the round-robin
 * position and quota cooldowns, each per model group because Gemini and third-party models have
 * separate quotas. Quota readings come from the cache only. A missing or old one is read in the
 * background, so choosing an account never delays a turn.
 */
import { getConfigDir } from "../../config/paths";
import {
  DEFAULT_ACCOUNT_POOL_STRATEGY, DEFAULT_QUOTA_COOLDOWN_MS, poolAccountFromQuota, quotaCooldownUntil, selectPoolAccount, SIGN_IN_VERDICT_TTL_MS,
  type AccountPoolStrategy, type PoolAccount, type PoolDecision,
} from "../../providers/account-pool/selector";
import type { UnifiedAccountQuota } from "../../providers/quota-unified/types";
import { featureDisabled } from "../../features/kill-switches";
import type { OcxProviderConfig } from "../../types";
import { agyAccountAuthority, profileNames, profileRoot, selectedName, selectionRevision } from "./profiles";
import { agyQuotaFamily, peekAgyAccountQuota, readAgyAccountQuota, type AgyQuotaFamily, type AgyUsageDeps } from "./usage";

export type AgyPoolProvider = Pick<OcxProviderConfig, "proxy" | "noProxy" | "quotaPolling" | "accountPoolStrategy">;
export interface AgyPoolContext { provider: AgyPoolProvider; configDir?: string; profiles?: string; usage?: AgyUsageDeps }

interface PoolState {
  /** The saved selection this state started from. A new selection starts over. */
  selection: string;
  current: Map<AgyQuotaFamily, string>;
  previous: Map<AgyQuotaFamily, string>;
}
const states = new Map<string, PoolState>();
/** Keyed by login identity and model group, so a label registered again starts without a cooldown. */
const cooldowns = new Map<string, { since: number; until: number }>();
/** When a turn last found an account signed out, by login identity. */
const signedOut = new Map<string, number>();
const FAMILIES = ["gemini", "3p"] as const satisfies readonly AgyQuotaFamily[];
const cooldownKey = (authority: string | undefined, family: AgyQuotaFamily): string => JSON.stringify([authority ?? null, family]);

/** The provider as this turn may use it: with the acp-pool kill switch on, only the selected account. Read once per turn. */
export const poolProvider = <T extends AgyPoolProvider>(provider: T): T =>
  featureDisabled("acp-pool") ? { ...provider, accountPoolStrategy: "pinned" } : provider;

export const agyPoolStrategy = (provider: AgyPoolProvider): AccountPoolStrategy => provider.accountPoolStrategy ?? DEFAULT_ACCOUNT_POOL_STRATEGY;

const resolve = (context: AgyPoolContext) => ({ config: context.configDir ?? getConfigDir(), root: context.profiles ?? profileRoot() });

/** Default first, then named accounts by label. A selected account that is signed out stays listed. */
function poolNames(config: string, root: string): { names: string[]; selected: string } {
  const selected = selectedName(config);
  const names = ["default", ...(process.platform === "win32" ? [] : profileNames(root))];
  return { names: names.includes(selected) ? names : [...names, selected], selected };
}

function stateFor(config: string, root: string): PoolState {
  const selection = selectionRevision(config);
  const known = states.get(config);
  if (known?.selection === selection) return known;
  if (known) {
    // A person chose this account now, which outweighs what earlier turns learned about it.
    const authority = agyAccountAuthority(selectedName(config), config, root);
    if (authority !== undefined) signedOut.delete(authority);
    for (const family of FAMILIES) cooldowns.delete(cooldownKey(authority, family));
  }
  const fresh: PoolState = { selection, current: new Map(), previous: new Map() };
  states.set(config, fresh);
  return fresh;
}

/**
 * End of a running cooldown. A newer reading that shows quota left cuts a long wait short, but not below
 * the default one, because the CLI can refuse a model while the account's windows still have quota.
 */
function cooldownOf(authority: string | undefined, family: AgyQuotaFamily, quota: UnifiedAccountQuota | undefined, now: number): number | undefined {
  const key = cooldownKey(authority, family);
  const entry = cooldowns.get(key);
  if (!entry) return undefined;
  // Judged as of when it was read: that proof does not fade as the reading ages.
  const readAt = quota?.status === "ok" ? quota.updatedAt ?? 0 : 0;
  const refilled = readAt > entry.since
    && (poolAccountFromQuota("", { ...quota!, stale: false }, family, readAt).remainingFraction ?? 0) > 0;
  const until = refilled ? Math.min(entry.until, entry.since + DEFAULT_QUOTA_COOLDOWN_MS) : entry.until;
  if (until <= now) { cooldowns.delete(key); return undefined; }
  return until;
}

/** Whether a turn found this login signed out and nothing newer says otherwise. Expires, so a new sign-in is noticed. */
function foundSignedOut(authority: string, quota: UnifiedAccountQuota | undefined, now: number): boolean {
  const since = signedOut.get(authority);
  if (since === undefined) return false;
  if (now - since < SIGN_IN_VERDICT_TTL_MS && !(quota?.status === "ok" && (quota.updatedAt ?? 0) > since)) return true;
  signedOut.delete(authority);
  return false;
}

const quotaRequest = (context: AgyPoolContext, account: string) => {
  const { config, root } = resolve(context);
  return { providerName: "antigravity-acp", account, provider: context.provider, configDir: config, deps: { profiles: root, ...context.usage } };
};

/** Read an account's quota without holding the caller. Failures only leave the cached reading in place. */
function readInBackground(context: AgyPoolContext, account: string, refresh: boolean): void {
  if (context.provider.quotaPolling === false) return;
  void readAgyAccountQuota(quotaRequest(context, account), refresh).catch(() => { /* the next turn asks again */ });
}

export interface AgyAccountRequest {
  model: string;
  tried?: readonly string[];
  conversation?: () => string | undefined;
  /** The first tool result prompt may bypass a concurrent cooldown on its original login. */
  held?: { account: string; login: string; selection: string };
  now?: number;
}

/** Throws when the saved selection or the account directory is unusable. */
export function chooseAgyAccount(context: AgyPoolContext, request: AgyAccountRequest): PoolDecision {
  const { config, root } = resolve(context);
  const { names, selected } = poolNames(config, root);
  const strategy = agyPoolStrategy(context.provider);
  const now = request.now ?? Date.now();
  const family = agyQuotaFamily(request.model);
  const state = stateFor(config, root);
  // Readings matter only when there is another account to move to.
  const choosing = names.length > 1 && strategy !== "pinned";
  const accounts = names.map((id): PoolAccount => {
    if (!choosing) return { id };
    const authority = agyAccountAuthority(id, config, root);
    if (authority === undefined) return { id, blocked: "needs_login" as const };
    const quota = peekAgyAccountQuota(quotaRequest(context, id), now);
    if (!quota || quota.stale || quota.status !== "ok") readInBackground(context, id, false);
    if (foundSignedOut(authority, quota, now)) return { id, blocked: "needs_login" as const };
    return poolAccountFromQuota(id, quota, family, now, cooldownOf(authority, family, quota, now));
  });
  const held = request.held;
  if (choosing && !request.tried?.length && held && held.selection === state.selection) {
    // Keep the normal login and quota-window verdicts. The quota mapper has already
    // discarded expired windows. Serving this result must not move the pool cursor.
    const account = accounts.find(candidate => candidate.id === held.account);
    if (account && !account.blocked && (account.remainingFraction ?? 1) > 0
      && held.login === agyPoolLogin(context, held.account)) {
      return { ok: true, id: held.account };
    }
  }
  const decision = selectPoolAccount({
    strategy, accounts, now, tried: request.tried,
    current: strategy === "sticky-cache" ? state.current.get(family) ?? selected : selected,
    previous: state.previous.get(family),
    conversation: choosing && strategy !== "sticky-cache" ? request.conversation?.() : undefined,
  });
  if (decision.ok && choosing) {
    if (strategy === "sticky-cache") state.current.set(family, decision.id);
    if (strategy === "round-robin") state.previous.set(family, decision.id);
  }
  return decision;
}

/** Stable across CLI token refreshes, invalidated by a new sign-in. */
export function agyPoolAuthority(context: AgyPoolContext, account: string): string | undefined {
  const { config, root } = resolve(context);
  return agyAccountAuthority(account, config, root);
}

/** A stricter proof for session reuse and automatic retry. */
export function agyPoolLogin(context: AgyPoolContext, account: string): string | undefined {
  const { config, root } = resolve(context);
  return agyAccountAuthority(account, config, root, "prompt");
}

/** Record a quota refusal, so the next choices skip this account for this model group until it resets. */
export function noteAgyQuotaRefusal(context: AgyPoolContext, account: string, model: string, resetAt?: number, now = Date.now(), expected?: string): void {
  const { config, root } = resolve(context);
  const authority = agyAccountAuthority(account, config, root);
  if (authority === undefined || (expected !== undefined && authority !== expected)) return;
  const family = agyQuotaFamily(model);
  const known = poolAccountFromQuota(account, peekAgyAccountQuota(quotaRequest(context, account), now), family, now).resetAt;
  cooldowns.set(cooldownKey(authority, family), { since: now, until: quotaCooldownUntil(now, resetAt ?? known) });
  if (poolNames(config, root).names.length > 1) readInBackground(context, account, true);
}

/** Record that a turn found the account signed out. Sticky goes back to the selected account instead of staying here. */
export function noteAgySignedOut(context: AgyPoolContext, account: string, model: string, now = Date.now(), expected?: string): void {
  const { config, root } = resolve(context);
  const authority = agyAccountAuthority(account, config, root);
  if (authority === undefined || (expected !== undefined && authority !== expected)) return;
  signedOut.set(authority, now);
  const { current } = stateFor(config, root);
  const family = agyQuotaFamily(model);
  if (current.get(family) === account) current.delete(family);
}

/** A served turn proves the account is signed in and has quota again. */
export function noteAgyAccountServed(context: AgyPoolContext, account: string, model: string, expected?: string): void {
  const authority = agyPoolAuthority(context, account);
  if (authority === undefined || (expected !== undefined && authority !== expected)) return;
  signedOut.delete(authority);
  cooldowns.delete(cooldownKey(authority, agyQuotaFamily(model)));
}

export interface AgyPoolStatus {
  strategy: AccountPoolStrategy;
  /** Accounts the next turn starts on, one per model group. Absent when each turn chooses. */
  current?: string[];
  /** End of the longest running cooldown per account, in epoch milliseconds. */
  cooldowns: Record<string, number>;
}

export function agyPoolStatus(context: AgyPoolContext, now = Date.now()): AgyPoolStatus {
  const { config, root } = resolve(context);
  const { names, selected } = poolNames(config, root);
  const strategy = agyPoolStrategy(context.provider);
  const state = stateFor(config, root);
  const running: Record<string, number> = {};
  for (const name of names) {
    const authority = agyAccountAuthority(name, config, root);
    const quota = peekAgyAccountQuota(quotaRequest(context, name), now);
    const until = Math.max(0, ...FAMILIES.map(family => cooldownOf(authority, family, quota, now) ?? 0));
    if (until > 0) running[name] = until;
  }
  const current = strategy === "pinned" ? [selected]
    : strategy === "sticky-cache" ? [...new Set(FAMILIES.map(family => state.current.get(family) ?? selected))] : undefined;
  return { strategy, ...(current ? { current } : {}), cooldowns: running };
}

export function clearAgyPoolStateForTests(): void {
  states.clear();
  cooldowns.clear();
  signedOut.clear();
}
