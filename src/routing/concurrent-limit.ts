/**
 * Classification of transient in-flight concurrency caps returned as HTTP 403 or 429.
 *
 * Some upstreams (notably Kimi Code: HTTP 403 `access_terminated_error`
 * "You've reached your concurrent request limit. Please wait for your ongoing requests to
 * finish and try again.") answer a burst over in-flight concurrency with 403 or 429 prose
 * containing "reached your ... limit". Without a dedicated guard that reads as hard quota
 * exhaustion or an authorization refusal instead of a transient rate limit that clears once
 * an in-flight request finishes.
 *
 * Guard rails exclude billing/credit refusals, explicit reset timestamps, and longer plan
 * windows (daily/weekly/monthly/billing-cycle), which must stay quota or billing verdicts.
 */

/** Short cooldown for an in-flight concurrency cap that omits Retry-After. */
export const CONCURRENT_LIMIT_COOLDOWN_MS = 5_000;

const MAX_SCAN_CHARS = 8_192;
const URL_PATTERN = /https?:\/\/[^\s"'<>)\]}]+/gi;

/** Refusals naming a cap on concurrent/in-flight requests, calls, or connections. */
const CONCURRENT_LIMIT_WORDS =
  /(?:concurrent[\s_-]?(?:requests?|calls?|connections?)[\s_-]?limit|concurrency[\s_-]?limit|too many concurrent|并发(?:请求|数)?(?:过多|过高|超限|达到上限|限制))/i;

/** Billing, credit, or spent-balance signals that override a concurrency-cap reading. */
const CREDIT_OR_BALANCE_WORDS =
  /\b(?:billing|credit(?:s|\s+balance)?|insufficient[\s_-]?(?:balance|credit|funds|quota)|out of credits|payment[\s_-]?required|top[\s_-]?up|recharge|balance[\s_-]?(?:exhausted|insufficient|too low))\b|余额不足|欠费|充值/i;

/** Explicit reset dates/times indicating a longer quota window rather than in-flight bursts. */
const RESET_WINDOW_WORDS =
  /\b(?:resets?\s+(?:at|in|on)\b|period starts on\b|\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2})?)/i;

/** Longer-window or plan-allowance phrases beside a refusal that keep it a quota verdict. */
const CONCURRENT_LONG_WINDOW_WORDS =
  /\b(?:usage[\s_-]?limit|limit.{0,24}resets|per[\s_-]?(?:hour|day|week|month)|hours?|hourly|daily|weekly|monthly|[rt]p[dh]|quota|allowance|billing[\s_-]?cycle)\b|额度|用量|套餐|限额已用完|小时|每天|每日|每周|每月/i;

/**
 * True when an HTTP 403 or 429 refusal body describes a transient in-flight concurrency cap
 * rather than billing exhaustion, a dated reset, or a longer plan/quota window.
 */
export function isConcurrentRequestLimit(status: number, body: string | null | undefined): boolean {
  if (status !== 403 && status !== 429) return false;
  if (typeof body !== "string" || body.length === 0) return false;
  const text = body.slice(0, MAX_SCAN_CHARS).replace(URL_PATTERN, " ");
  if (!CONCURRENT_LIMIT_WORDS.test(text)) return false;
  if (CREDIT_OR_BALANCE_WORDS.test(text)) return false;
  if (RESET_WINDOW_WORDS.test(text)) return false;
  if (CONCURRENT_LONG_WINDOW_WORDS.test(text)) return false;
  return true;
}
