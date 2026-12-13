import { carryReplayRefusal, isAutomaticReplayBlocked, isNonReplayableResponse } from "../../lib/upstream-retry";
import { wasAccountAutoPaused } from "../../lib/account-auto-pause-response";
import { carryProxyError } from "../../lib/client-error-body";
import { readBoundedResponseBody } from "../../lib/bounded-body";
import { hasKeyPoolFailover, readQuotaResetAt, rotateProviderTransportOn429, rotateProviderTransportOnConcurrentLimit } from "../../providers/key-failover";
import type { RouteResult } from "../../router";
import type { OcxConfig, OcxParsedRequest } from "../../types";
import { bindRouteReasoningReplayScope } from "./core-replay";

// Passthrough's credential moves share one import site so passthrough-dispatch.ts stays under its line cap.
export { recoverAutoPausedAccount } from "./account-auto-pause-recovery";

/** Shared Flex capacity is independent of which API key made the request. Read a bounded copy
 * so the normal error path still owns the original body and Retry-After. Other 429s, including
 * explicit account quota errors, go through the existing key selection policy. */
export async function isOpenAiFlexCapacityResponse(response: Response, signal: AbortSignal): Promise<boolean> {
  if (response.status !== 429 || isNonReplayableResponse(response)) return false;
  try {
    const result = await readBoundedResponseBody(response.clone(), { signal, maxBytes: 8192, totalTimeoutMs: 750, inactivityTimeoutMs: 750 });
    if (!result.displaySafe || result.truncated) return false;
    const label = (v: unknown) => typeof v === "string" && /^resource[ _]unavailable[.!]?$/i.test(v.trim());
    if (label(result.text)) return true;
    const error = JSON.parse(result.text)?.error;
    if (!error || typeof error !== "object") return false;
    // Account quota or rate-limit evidence in either field wins over a capacity label.
    const accountLimit = (v: unknown) => v === "insufficient_quota" || v === "rate_limit_exceeded";
    if (accountLimit(error.code) || accountLimit(error.type)) return false;
    if (error.code != null && error.code !== "") return label(error.code);
    return label(error.type) || label(error.message);
  } catch { return false; }
}

/**
 * Key-pool failover for a native passthrough 429 before any output. This wire returns before the
 * adapter loop's key-429 arm, so without it a pooled key's 429 reached the client while the same
 * refusal rotates on the adapter and chat-native wires. Distributed (round-robin) selection already
 * cools the key on the send and deliberately answers without a replay. A synthesized replay refusal
 * is not a provider rate limit and must not cool a key. A spent send budget is checked before any
 * key is cooled, so it keeps the real 429 body. Returns undefined when nothing rotated.
 */
export async function rotatePassthroughKeyOn429<T>(options: {
  config: OcxConfig;
  route: Pick<RouteResult, "provider" | "providerName">;
  parsed: OcxParsedRequest;
  response: Response;
  adapterName: string;
  signal?: AbortSignal;
  onResponseReplaced?: (response: Response) => void;
  budgetSpent: () => boolean;
  refetch: () => Promise<T>;
}): Promise<T | undefined> {
  const { config, route, parsed, adapterName, refetch } = options;
  let { response } = options;
  const status = response.status;
  if ((status !== 429 && (status !== 403 || wasAccountAutoPaused(response))) || isAutomaticReplayBlocked(response) || !hasKeyPoolFailover(route.provider)
    || route.provider._apiKeyAttempt?.distributed || options.budgetSpent()) return;
  if (status === 403 && !options.onResponseReplaced) return;
  let errorBody = "";
  let quotaResetAt: number | undefined;
  if (options.onResponseReplaced) {
    const peeked = await readQuotaResetAt(response, { signal: options.signal }).catch(() => undefined);
    if (!peeked) return;
    carryReplayRefusal(response, peeked.response);
    carryProxyError(response, peeked.response);
    response = peeked.response;
    options.onResponseReplaced(response);
    errorBody = peeked.text;
    quotaResetAt = peeked.at;
  }
  const rotated = status === 403
    ? rotateProviderTransportOnConcurrentLimit(config, route.providerName, route.provider, 403, errorBody, {
      retryAfter: response.headers.get("retry-after"),
      attemptedKey: route.provider.apiKey,
      promptCacheKey: parsed.options.promptCacheKey,
    })
    : rotateProviderTransportOn429(config, route.providerName, route.provider, {
      retryAfter: response.headers.get("retry-after"),
      attemptedKey: route.provider.apiKey,
      promptCacheKey: parsed.options.promptCacheKey,
      quotaResetAt,
      errorBody,
    });
  if (!rotated) return;
  try { void response.body?.cancel().catch(() => {}); } catch { /* already closed */ }
  route.provider = rotated;
  bindRouteReasoningReplayScope({ parsed, providerName: route.providerName, provider: rotated, adapterName });
  return refetch();
}
