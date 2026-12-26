/**
 * Anthropic rate-limit header parsing and account scoring.
 *
 * `anthropic-routing.ts` still owns session affinity and failover. This file
 * reads upstream rate-limit headers and orders candidate accounts.
 */
import { retainedUtf8Bytes } from "../lib/admission";
import { fallbackCodexAccountLogLabel } from "../codex/account-label";
import { captureOAuthAccountSelection } from "./store";
import type { OcxAccountPoolQuotaWindow, OcxConfig } from "../types";
import type { AnthropicAccountPoolConfig } from "../types/anthropic-account-pool";
import type { AnthropicModelFamily } from "./anthropic-model-family";
import type { AnthropicRouteDecision } from "./anthropic-model-routes";
import type { AnthropicQuotaWindow, AnthropicRateLimitHeaders } from "./anthropic-routing";

/** What a usage limit is about: a shared window, or the weekly window of one model family. */
export type AnthropicLimitWindow = AnthropicQuotaWindow | AnthropicModelFamily;
/** Anthropic's representative-claim name for each window. */
export const ANTHROPIC_WINDOW_CLAIM: Readonly<Record<AnthropicLimitWindow, string>> = {
  "five-hour": "five_hour", weekly: "seven_day",
  Fable: "seven_day_overage_included", Opus: "seven_day_opus", Sonnet: "seven_day_sonnet",
};
const CLAIM_WINDOW: ReadonlyMap<string, AnthropicLimitWindow> = new Map(
  (Object.keys(ANTHROPIC_WINDOW_CLAIM) as AnthropicLimitWindow[]).map(window => [ANTHROPIC_WINDOW_CLAIM[window], window]));

const MAX_AFFINITY_COMPONENT_BYTES = 512;
const DEFAULT_QUOTA_WINDOW: OcxAccountPoolQuotaWindow = "five-hour";
const VALID_QUOTA_WINDOWS = new Set<OcxAccountPoolQuotaWindow>(["five-hour", "weekly", "max-utilization"]);

export function normalizeAffinityComponent(value: string | null | undefined): string {
  const normalized = value?.trim() ?? "";
  return normalized && retainedUtf8Bytes(normalized) <= MAX_AFFINITY_COMPONENT_BYTES ? normalized : "";
}

function delayUntil(timestamp: number, now: number): number | undefined {
  const delay = timestamp - now;
  return Number.isFinite(new Date(timestamp).getTime()) && Number.isFinite(delay) && delay > 0
    ? delay : undefined;
}

export function parseRetryAfterMs(value: string | null | undefined, now: number): number | undefined {
  const text = value?.trim();
  if (!text) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const seconds = Number(text);
    if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
    return delayUntil(now + Math.max(Math.ceil(seconds * 1000), 1), now);
  }
  return delayUntil(Date.parse(text), now);
}

/** Windows whose unified status a refusal reported as rejected, independent of any reset header. */
export function rejectedQuotaWindowsIn(headers: AnthropicRateLimitHeaders | null | undefined): AnthropicQuotaWindow[] {
  if (!headers) return [];
  return ([["5h", "five-hour"], ["7d", "weekly"]] as const)
    .filter(([window]) => headers.get(`anthropic-ratelimit-unified-${window}-status`)?.trim() === "rejected")
    .map(([, quotaWindow]) => quotaWindow);
}

export function parseRateLimitReset(
  headers: AnthropicRateLimitHeaders | null | undefined,
  now: number,
): { delayMs: number; rejectedQuotaWindows: AnthropicQuotaWindow[] } | undefined {
  if (!headers) return undefined;
  let latest: number | undefined;
  const rejectedQuotaWindows: AnthropicQuotaWindow[] = [];
  for (const [window, quotaWindow] of [["5h", "five-hour"], ["7d", "weekly"]] as const) {
    if (headers.get(`anthropic-ratelimit-unified-${window}-status`)?.trim() !== "rejected") continue;
    rejectedQuotaWindows.push(quotaWindow);
    const resetSeconds = Number(headers.get(`anthropic-ratelimit-unified-${window}-reset`)?.trim());
    if (!Number.isFinite(resetSeconds) || resetSeconds <= 0) continue;
    const resetAt = resetSeconds * 1000;
    if (delayUntil(resetAt, now) === undefined) continue;
    if (latest === undefined || resetAt > latest) latest = resetAt;
  }
  if (latest === undefined && !rejectedQuotaWindows.length
    && headers.get("anthropic-ratelimit-unified-status")?.trim() === "rejected") {
    const resetAt = Number(headers.get("anthropic-ratelimit-unified-reset")?.trim()) * 1000;
    if (delayUntil(resetAt, now) !== undefined) latest = resetAt;
  }
  if (latest === undefined) return undefined;
  return { delayMs: latest - now, rejectedQuotaWindows };
}

/**
 * When every window a refusal reported as rejected reopens, per upstream's reset headers; undefined
 * unless each rejected window carries a usable reset. Unlike `parseRateLimitReset`, which picks the
 * best available admission deadline, this is reported to the client as the usage-limit reset, so a
 * weekly window with no reset cannot hide behind a five-hour one that has one. `window` is the one
 * that reopens last; a refusal that marked no window rejected takes it from the representative claim.
 */
export function rejectedWindowsReset(
  headers: AnthropicRateLimitHeaders | null | undefined, now: number,
): { resetAt: number; window?: AnthropicLimitWindow } | undefined {
  if (!headers) return undefined;
  const usableReset = (header: string): number | undefined => {
    const resetAt = Number(headers.get(header)?.trim()) * 1000;
    return Number.isFinite(resetAt) && delayUntil(resetAt, now) !== undefined ? resetAt : undefined;
  };
  const rejected = rejectedQuotaWindowsIn(headers);
  if (!rejected.length) {
    if (headers.get("anthropic-ratelimit-unified-status")?.trim() !== "rejected") return undefined;
    const resetAt = usableReset("anthropic-ratelimit-unified-reset");
    if (resetAt === undefined) return undefined;
    const window = CLAIM_WINDOW.get(headers.get("anthropic-ratelimit-unified-representative-claim")?.trim() ?? "");
    return { resetAt, ...(window ? { window } : {}) };
  }
  let latest: { resetAt: number; window: AnthropicQuotaWindow } | undefined;
  for (const window of rejected) {
    const resetAt = usableReset(`anthropic-ratelimit-unified-${window === "five-hour" ? "5h" : "7d"}-reset`);
    if (resetAt === undefined) return undefined;
    if (latest === undefined || resetAt >= latest.resetAt) latest = { resetAt, window };
  }
  return latest;
}

export interface ScoredAccount {
  accountId: string;
  hasKnownUsage: boolean;
  score: number;
  fiveHourTieBreak: number;
  /** True only under the opt-in weekly window; see compareScoredAccounts. */
  knownFirst: boolean;
}

export function compareScoredAccounts(a: ScoredAccount, b: ScoredAccount): number {
  // known-before-unknown belongs to the OPT-IN windows (weekly, max-utilization), not the
  // legacy five-hour default. Applying it unconditionally changed ordering for operators who
  // never opted in: an account measured at 100% would sort ahead of an unmeasured one purely
  // because it had a reading. The accepted scope preserves the five-hour default exactly.
  if (a.knownFirst && b.knownFirst && a.hasKnownUsage !== b.hasKnownUsage) {
    return a.hasKnownUsage ? -1 : 1;
  }
  return a.score - b.score || a.fiveHourTieBreak - b.fiveHourTieBreak;
}

export function usesDeclaredRouteOrder(eligible: readonly string[], decision: AnthropicRouteDecision | null): boolean {
  return decision !== null && (!decision.fallback || eligible.some(id => decision.accounts.includes(id)));
}

export type OAuthAccountSelection = NonNullable<ReturnType<typeof captureOAuthAccountSelection>>;

export function parseAccountPoolQuotaWindow(raw: unknown): OcxAccountPoolQuotaWindow | null {
  if (typeof raw === "string" && VALID_QUOTA_WINDOWS.has(raw as OcxAccountPoolQuotaWindow)) {
    return raw as OcxAccountPoolQuotaWindow;
  }
  return null;
}

export function normalizeAccountPoolQuotaWindow(raw: unknown): OcxAccountPoolQuotaWindow {
  return parseAccountPoolQuotaWindow(raw) ?? DEFAULT_QUOTA_WINDOW;
}

export function anthropicQuotaWindow(config: AnthropicAccountPoolConfig): OcxAccountPoolQuotaWindow {
  return normalizeAccountPoolQuotaWindow(config.quotaWindow);
}

export function formatAnthropicAccountOrdinal(accountId: string): string {
  return fallbackCodexAccountLogLabel(accountId);
}

export function formatAnthropicProviderForLog(
  providerName: string,
  accountId: string | null | undefined,
  _config?: OcxConfig,
): string {
  if (!accountId) return providerName;
  return `${providerName}-${formatAnthropicAccountOrdinal(accountId)}`;
}
