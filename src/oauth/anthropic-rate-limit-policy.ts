/** Response-header policy for managed Anthropic sends; no account or request payload data. */
import type { AnthropicInstanceId } from "../providers/anthropic-instance-id";
import type { GenerationContext } from "../lib/state-store-sweeper";
import { credentialGeneration, getAccountCredential } from "./store";
export type AnthropicRateLimitKind = "shared-quota" | "family-quota" | "transient-rate" | "request-scoped-unknown";
export type RateLimitHeaders = Pick<Headers, "get">;
export const ANTHROPIC_SHORT_RETRY_MS = 100;
export const ANTHROPIC_MAX_INLINE_THROTTLE_MS = 1_000;
/**
 * Anthropic-only pass-six-accounts ceiling, used ONLY when the 5h or 7d window itself
 * explicitly reports `rejected`. Bounded by the existing 18-send OAuth request ceiling
 * without changing `GENERIC_OAUTH_MAX_ACCOUNTS_PER_REQUEST` or increasing total sends.
 */
export const ANTHROPIC_PROVEN_SPENT_WINDOW_MAX_ACCOUNTS = 18;
/**
 * How long a transient pause keeps marking its account as only detoured from (#7813). A detour
 * awaits the alternate's credential and selection commit after the pause is set; a pause that
 * expires during those awaits must not turn the detour into a permanent rebinding.
 */
export const ANTHROPIC_DETOUR_GRACE_MS = 5 * 60_000;

export function anthropicRetryAfterMs(value: string | null | undefined, now: number): number | undefined {
  const text = value?.trim();
  if (!text || text.length > 128) return undefined;
  const at = /^\d+(?:\.\d+)?$/.test(text) ? now + Number(text) * 1000 : Date.parse(text);
  return Number.isFinite(new Date(at).getTime()) && at > now ? Math.ceil(at - now) : undefined;
}

export function hasExplicitAnthropicWindowRejection(headers: RateLimitHeaders): boolean {
  return headers.get("anthropic-ratelimit-unified-5h-status")?.trim() === "rejected"
    || headers.get("anthropic-ratelimit-unified-7d-status")?.trim() === "rejected";
}

export function anthropicProvenWindowFailoverLimit(rosterSize: number, baseLimit: number): number {
  const provenAccounts = Math.min(rosterSize, ANTHROPIC_PROVEN_SPENT_WINDOW_MAX_ACCOUNTS);
  return Math.max(baseLimit, provenAccounts - 1);
}

export function classifyAnthropic429(headers: RateLimitHeaders, now = Date.now()): AnthropicRateLimitKind {
  if (hasExplicitAnthropicWindowRejection(headers)) return "shared-quota";
  if (headers.get("anthropic-ratelimit-unified-7d_oi-status")?.trim() === "rejected") return "family-quota";
  if (headers.get("anthropic-ratelimit-unified-status")?.trim() === "rejected") return "shared-quota";
  // Retry-After is an account-local admission pause, not proof of spent subscription quota.
  if (anthropicRetryAfterMs(headers.get("retry-after"), now) !== undefined
    || headers.get("anthropic-ratelimit-unified-status")?.trim() === "allowed") return "transient-rate";
  return "request-scoped-unknown";
}

function createAnthropicRatePolicy(instance: AnthropicInstanceId) {
  let pauses: Map<string, { until: number; generation: string }> | undefined;
  // Accounts paused within the detour grace window, by credential generation. Bounded by the
  // stored account set (one row per account) and pruned with the pauses.
  let recent: Map<string, { at: number; generation: string }> | undefined;
  function pauseAnthropicRateAdmission(accountId: string, until: number): void {
    const credential = getAccountCredential(instance, accountId);
    if (!credential) return;
    const now = Date.now();
    const generation = credentialGeneration(credential);
    const rows = pauses ??= new Map();
    for (const [id, pause] of rows) if (pause.until <= now) rows.delete(id);
    const previous = rows.get(accountId);
    rows.set(accountId, { until: Math.max(previous?.generation === generation ? previous.until : 0, until), generation });
    const marks = recent ??= new Map();
    for (const [id, mark] of marks) if (now - mark.at > ANTHROPIC_DETOUR_GRACE_MS) marks.delete(id);
    marks.set(accountId, { at: now, generation });
  }
  function anthropicRatePauseUntil(accountId: string, now = Date.now()): number | undefined {
    const pause = pauses?.get(accountId);
    if (!pause) return undefined;
    const credential = getAccountCredential(instance, accountId);
    if (pause.until <= now || !credential || credentialGeneration(credential) !== pause.generation) {
      pauses!.delete(accountId); return undefined;
    }
    return pause.until;
  }
  /** True while the account's latest transient pause is younger than the detour grace window. */
  function anthropicRatePausedRecently(accountId: string, now = Date.now()): boolean {
    const mark = recent?.get(accountId);
    if (!mark) return false;
    const credential = getAccountCredential(instance, accountId);
    if (now - mark.at > ANTHROPIC_DETOUR_GRACE_MS || !credential || credentialGeneration(credential) !== mark.generation) {
      recent!.delete(accountId); return false;
    }
    return true;
  }
  function clearAnthropicRatePauses(): void { pauses = undefined; recent = undefined; }
  function reconcileAnthropicRatePauses(context: GenerationContext): number {
    let removed = 0;
    for (const id of pauses?.keys() ?? []) {
      if (context.oauthAccountKeys.has(`${instance}\0${id}`)) continue;
      pauses!.delete(id); removed++;
    }
    for (const id of recent?.keys() ?? []) if (!context.oauthAccountKeys.has(`${instance}\0${id}`)) recent!.delete(id);
    return removed;
  }
  function sweepExpiredAnthropicRatePauses(now = Date.now()): number {
    let removed = 0;
    for (const [id, pause] of pauses ?? []) if (pause.until <= now) { pauses!.delete(id); removed++; }
    for (const [id, mark] of recent ?? []) if (now - mark.at > ANTHROPIC_DETOUR_GRACE_MS) recent!.delete(id);
    return removed;
  }
  return Object.freeze({ instance, pauseAnthropicRateAdmission, anthropicRatePauseUntil, anthropicRatePausedRecently,
    clearAnthropicRatePauses, reconcileAnthropicRatePauses, sweepExpiredAnthropicRatePauses });
}
export type AnthropicRatePolicy = ReturnType<typeof createAnthropicRatePolicy>;
const instances = new Map<AnthropicInstanceId, AnthropicRatePolicy>();
export function anthropicRatePolicyFor(instance: AnthropicInstanceId): AnthropicRatePolicy {
  let facade = instances.get(instance);
  if (!facade) { facade = createAnthropicRatePolicy(instance); instances.set(instance, facade); }
  return facade;
}
export function reconcileAllAnthropicRatePauses(context: GenerationContext): number {
  let removed = 0;
  for (const facade of instances.values()) removed += facade.reconcileAnthropicRatePauses(context);
  return removed;
}
export function sweepExpiredAllAnthropicRatePauses(now = Date.now()): number {
  let removed = 0;
  for (const facade of instances.values()) removed += facade.sweepExpiredAnthropicRatePauses(now);
  return removed;
}
export function clearAllAnthropicRatePauses(): void {
  for (const facade of instances.values()) facade.clearAnthropicRatePauses();
}
export function pauseAnthropicRateAdmission(accountId: string, until: number): void {
  anthropicRatePolicyFor("anthropic").pauseAnthropicRateAdmission(accountId, until);
}
export function anthropicRatePauseUntil(accountId: string, now = Date.now()): number | undefined {
  return anthropicRatePolicyFor("anthropic").anthropicRatePauseUntil(accountId, now);
}
export function clearAnthropicRatePauses(): void { anthropicRatePolicyFor("anthropic").clearAnthropicRatePauses(); }
