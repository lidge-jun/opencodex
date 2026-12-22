import { describe, expect, test } from "bun:test";
import { CONCURRENT_LIMIT_COOLDOWN_MS, isConcurrentRequestLimit } from "../../src/routing/concurrent-limit";
import { fallbackTriggerForStatus } from "../../src/routing/fallback-policy";
import {
  isGoogleQuotaExhaustedText,
  isGoogleTransientRateLimitText,
  safeGoogleHttpErrorMessage,
} from "../../src/adapters/google-errors";
import {
  clearKeyCooldowns,
  getKeyCooldownUntil,
  rotateKeyOn429,
  rotateProviderTransportOnConcurrentLimit,
} from "../../src/providers/key-failover";
import { isKeyQuotaSpent } from "../../src/providers/api-key-cooldowns";
import type { OcxConfig } from "../../src/types";

describe("concurrent request limit 403/429 classification (magpie bc3482a + bb24aa9)", () => {
  const KIMI_CONCURRENT_403 = JSON.stringify({
    error: {
      type: "access_terminated_error",
      message: "You've reached your concurrent request limit. Please wait for your ongoing requests to finish and try again.",
    },
  });

  const KIMI_BILLING_CYCLE_403 = JSON.stringify({
    error: {
      type: "access_terminated_error",
      message: "You've reached your usage limit for this billing cycle.",
    },
  });

  const DAILY_WINDOW_CONCURRENT_429 =
    "You've reached your concurrent request limit and daily quota resets at 2026-12-14T00:00:00Z.";

  test("isConcurrentRequestLimit classifies 403/429 in-flight concurrency caps and rejects billing/window/non-403-429", () => {
    expect(isConcurrentRequestLimit(403, KIMI_CONCURRENT_403)).toBe(true);
    expect(isConcurrentRequestLimit(429, "Too many concurrent requests. Please wait.")).toBe(true);
    expect(isConcurrentRequestLimit(429, "并发请求超限，请稍后再试")).toBe(true);
    expect(isConcurrentRequestLimit(403, "Concurrency limit exceeded. Docs: https://example.com/billing-quota")).toBe(true);
    // Compact JSON URL stripping must not eat across string/object boundaries
    expect(isConcurrentRequestLimit(403, '{"docs":"https://example.com/limits","code":"concurrent_request_limit"}')).toBe(true);
    expect(isConcurrentRequestLimit(429, '{"docs":"https://example.com/limits","message":"Too many concurrent requests"}')).toBe(true);
    expect(isConcurrentRequestLimit(403, '{"message":"concurrent request limit","docs":"https://example.com/help","detail":"insufficient_balance"}')).toBe(false);

    // Guard cases (bb24aa9): billing cycle, credit/balance, reset timestamps, daily/weekly/monthly windows stay non-transient
    expect(isConcurrentRequestLimit(403, KIMI_BILLING_CYCLE_403)).toBe(false);
    expect(isConcurrentRequestLimit(429, DAILY_WINDOW_CONCURRENT_429)).toBe(false);
    expect(isConcurrentRequestLimit(429, "Concurrent request limit reached; daily quota exceeded")).toBe(false);
    expect(isConcurrentRequestLimit(403, "Concurrent request limit reached; insufficient balance")).toBe(false);
    expect(isConcurrentRequestLimit(429, "Concurrent request limit reached; 额度已用完")).toBe(false);
    expect(isConcurrentRequestLimit(400, KIMI_CONCURRENT_403)).toBe(false);
    expect(isConcurrentRequestLimit(500, KIMI_CONCURRENT_403)).toBe(false);
  });

  test("fallbackTriggerForStatus treats Kimi 403 concurrent request limit as rate_limited, not auth_refused", () => {
    expect(fallbackTriggerForStatus(403, KIMI_CONCURRENT_403)).toBe("rate_limited");
  });

  test("fallbackTriggerForStatus keeps ordinary 403 and billing-cycle 403 as auth_refused", () => {
    expect(fallbackTriggerForStatus(403)).toBe("auth_refused");
    expect(fallbackTriggerForStatus(403, KIMI_BILLING_CYCLE_403)).toBe("auth_refused");
    expect(fallbackTriggerForStatus(403, '{"error":{"message":"Invalid API key"}}')).toBe("auth_refused");
  });

  test("google-errors treats 403 concurrent request limit as rate limit exceeded, not access denied", () => {
    const msg = safeGoogleHttpErrorMessage("Vertex AI", 403, KIMI_CONCURRENT_403);
    expect(msg).toStartWith("Vertex AI rate limit exceeded:");
  });

  test("google-errors recognizes broader concurrency-cap phrasing as transient rate limit", () => {
    expect(isGoogleTransientRateLimitText("Too many concurrent requests in flight")).toBe(true);
    expect(isGoogleTransientRateLimitText("Concurrency limit exceeded, please retry shortly")).toBe(true);
    expect(isGoogleTransientRateLimitText("并发请求超限，请稍后重试")).toBe(true);
  });

  test("google-errors does NOT downgrade a concurrent cap beside a daily/billing quota window to transient", () => {
    expect(isGoogleTransientRateLimitText(DAILY_WINDOW_CONCURRENT_429)).toBe(false);
    expect(isGoogleQuotaExhaustedText("Concurrent request limit exceeded; daily limit reached")).toBe(true);
  });

  test("key-failover uses short transient cooldown and never marks quotaExhausted for concurrent limit 403/429", () => {
    const providerName = "kimi-concurrent-test";
    clearKeyCooldowns(providerName);
    const now = 1_700_000_000_000;
    const config = {
      providers: {
        [providerName]: {
          adapter: "openai-chat",
          baseUrl: "https://api.kimi.com/coding/v1",
          apiKey: "key-a",
          apiKeyPool: [
            { id: "k1", key: "key-a" },
            { id: "k2", key: "key-b" },
          ],
          apiKeySelectionRevision: 1,
          requestPacing: { enabled: true, keySelection: "round-robin" },
        },
      },
    } as unknown as OcxConfig;

    const routed = {
      ...config.providers[providerName]!,
      _apiKeyAttempt: { entryId: "k1", reference: "key-a", revision: 1, distributed: true },
    };

    // Billing-cycle 403 must NOT trigger concurrent-limit rotation
    expect(rotateProviderTransportOnConcurrentLimit(config, providerName, routed, 403, KIMI_BILLING_CYCLE_403, { now })).toBeNull();

    // Concurrent-limit 403 rotates to k2 with 5s transient cooldown and quotaExhausted=false
    const next = rotateProviderTransportOnConcurrentLimit(config, providerName, routed, 403, KIMI_CONCURRENT_403, { now });
    expect(next?.apiKey).toBe("key-b");
    expect(getKeyCooldownUntil(providerName, "k1", now)).toBe(now + CONCURRENT_LIMIT_COOLDOWN_MS);
    expect(isKeyQuotaSpent(providerName, "k1", now)).toBe(false);

    // Concurrent-limit flag on rotateKeyOn429 also suppresses quotaExhausted even if caller passed true
    clearKeyCooldowns(providerName);
    const next429 = rotateKeyOn429(config, providerName, null, now, "key-a", routed._apiKeyAttempt, now + 999_999, true, true);
    expect(next429?.apiKey).toBe("key-b");
    expect(getKeyCooldownUntil(providerName, "k1", now)).toBe(now + CONCURRENT_LIMIT_COOLDOWN_MS);
    expect(isKeyQuotaSpent(providerName, "k1", now)).toBe(false);

    clearKeyCooldowns(providerName);
  });
});
