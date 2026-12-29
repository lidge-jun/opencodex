import { describe, expect, test } from "bun:test";
import {
  GROK_LEGACY_BILLING_CREDITS_URL,
  GROK_LEGACY_BILLING_URL,
  GROK_LEGACY_OAUTH_ACCOUNT_TYPE,
  GROK_LEGACY_OAUTH_DISCOVERY_URL,
  GROK_LEGACY_OAUTH_PROVIDER_ID,
  GrokLegacyOAuthError,
  GrokLegacyOAuthRedirectError,
  acquireGrokLegacyOAuthToken,
  discoverGrokLegacyOAuthEndpoints,
  extractGrokLegacyUserId,
  parseGrokLegacyCreditsBody,
  pollGrokLegacyDeviceToken,
  probeGrokLegacyCreditsQuota,
  refreshGrokLegacyOAuthToken,
  startGrokLegacyDeviceAuth,
  validateGrokLegacyAuthUrl,
} from "../../src/providers/grok-legacy-oauth";

function makeSyntheticJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

const DISCOVERY_PAYLOAD = {
  authorization_endpoint: "https://auth.x.ai/oauth2/authorize",
  token_endpoint: "https://auth.x.ai/oauth2/token",
  device_authorization_endpoint: "https://auth.x.ai/oauth2/device/authorize",
};

describe("grok-legacy-oauth metadata and URL pinning", () => {
  test("exposes distinct legacy OAuth identity and pins auth.x.ai / accounts.x.ai HTTPS hosts", () => {
    expect(GROK_LEGACY_OAUTH_PROVIDER_ID).toBe("grok-legacy-oauth");
    expect(GROK_LEGACY_OAUTH_ACCOUNT_TYPE).toBe("xai-legacy-oauth");
    expect(GROK_LEGACY_OAUTH_DISCOVERY_URL).toBe("https://auth.x.ai/.well-known/openid-configuration");
    expect(GROK_LEGACY_BILLING_CREDITS_URL).toBe("https://cli-chat-proxy.grok.com/v1/billing?format=credits");

    expect(validateGrokLegacyAuthUrl("https://auth.x.ai/oauth2/token")).toBe("https://auth.x.ai/oauth2/token");
    expect(validateGrokLegacyAuthUrl("https://accounts.x.ai/device")).toBe("https://accounts.x.ai/device");

    expect(() => validateGrokLegacyAuthUrl("http://auth.x.ai/oauth2/token")).toThrow(GrokLegacyOAuthError);
    expect(() => validateGrokLegacyAuthUrl("https://auth.x.ai:8443/oauth2/token")).toThrow(GrokLegacyOAuthError);
    expect(() => validateGrokLegacyAuthUrl(`https://user:pass@${"auth.x.ai"}/oauth2/token`)).toThrow(GrokLegacyOAuthError);
    expect(() => validateGrokLegacyAuthUrl("https://auth.x.ai.evil.test/oauth2/token")).toThrow(GrokLegacyOAuthError);
  });
});

describe("grok-legacy-oauth RFC 8628 Device Flow acquisition and refresh", () => {
  test("acquires credentials through discovery -> device_code -> authorization_pending -> token", async () => {
    let clock = 1_700_000_000_000;
    const sleeps: number[] = [];
    const seenRedirects: Array<RequestRedirect | undefined> = [];
    const accessToken = makeSyntheticJwt({ sub: "usr-legacy-1", email: "Legacy@Example.Test" });
    let pollCount = 0;

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenRedirects.push(init?.redirect);
      if (url === GROK_LEGACY_OAUTH_DISCOVERY_URL) {
        return jsonResponse(DISCOVERY_PAYLOAD);
      }
      if (url === DISCOVERY_PAYLOAD.device_authorization_endpoint) {
        return jsonResponse({
          device_code: "dev-code-1",
          user_code: "ABCD-EFGH",
          verification_uri_complete: "https://accounts.x.ai/device?user_code=ABCD-EFGH",
          expires_in: 900,
          interval: 2,
        });
      }
      if (url === DISCOVERY_PAYLOAD.token_endpoint) {
        pollCount++;
        if (pollCount === 1) {
          return jsonResponse({ error: "authorization_pending" }, 400);
        }
        return jsonResponse({
          access_token: accessToken,
          refresh_token: "ref-tok-1",
          expires_in: 3600,
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof globalThis.fetch;

    let authNotice: { url: string; deviceCode?: string } | undefined;
    const creds = await acquireGrokLegacyOAuthToken(
      {
        onAuth: info => { authNotice = info; },
      },
      {
        fetch: fakeFetch,
        now: () => clock,
        sleep: async ms => {
          sleeps.push(ms);
          clock += ms;
        },
      },
    );

    expect(authNotice?.url).toBe("https://accounts.x.ai/device?user_code=ABCD-EFGH");
    expect(authNotice?.deviceCode).toBe("ABCD-EFGH");
    expect(creds.access).toBe(accessToken);
    expect(creds.refresh).toBe("ref-tok-1");
    expect(creds.accountId).toBe("usr-legacy-1");
    expect(creds.email).toBe("legacy@example.test");
    expect(creds.expires).toBe(clock + 3600 * 1000 - 120_000);
    expect(sleeps).toEqual([2000, 2000]);
    expect(seenRedirects.every(r => r === "error")).toBe(true);
    expect(extractGrokLegacyUserId(accessToken)).toEqual({ accountId: "usr-legacy-1", email: "legacy@example.test" });
  });

  test("clamps extreme interval and expires_in bounds and honors slow_down + Retry-After", async () => {
    let clock = 1_700_000_000_000;
    const sleeps: number[] = [];

    const fakeFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === GROK_LEGACY_OAUTH_DISCOVERY_URL) return jsonResponse(DISCOVERY_PAYLOAD);
      if (url === DISCOVERY_PAYLOAD.device_authorization_endpoint) {
        return jsonResponse({
          device_code: "dev-clamp",
          user_code: "CLMP-1234",
          verification_uri: "https://accounts.x.ai/device",
          expires_in: 9_999_999,
          interval: 0,
        });
      }
      return jsonResponse({ error: "slow_down" }, 400, { "Retry-After": "9" });
    }) as typeof globalThis.fetch;

    const grant = await startGrokLegacyDeviceAuth({ fetch: fakeFetch, now: () => clock });
    expect(grant.ttlMs).toBe(30 * 60 * 1000);
    // interval: 0 is non-positive so it safely falls back to the 5s default; fractional positive intervals clamp to 1s.
    expect(grant.intervalMs).toBe(5000);

    const fractionalGrant = await startGrokLegacyDeviceAuth({
      fetch: (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === GROK_LEGACY_OAUTH_DISCOVERY_URL) return jsonResponse(DISCOVERY_PAYLOAD);
        return jsonResponse({
          device_code: "dev-frac",
          user_code: "FRAC-1234",
          verification_uri: "https://accounts.x.ai/device",
          expires_in: 60,
          interval: 0.1,
        });
      }) as typeof globalThis.fetch,
      now: () => clock,
    });
    expect(fractionalGrant.intervalMs).toBe(1000);

    // Run short grant to verify HTTP 400 slow_down expiry -> expired_token vs 5xx -> provider_unreachable.
    const shortGrant = { ...grant, ttlMs: 12_000, intervalMs: 2_000, issuedAtMs: clock };
    await expect(
      pollGrokLegacyDeviceToken(shortGrant, {
        fetch: fakeFetch,
        now: () => clock,
        sleep: async ms => {
          sleeps.push(ms);
          clock += ms;
        },
      }),
    ).rejects.toMatchObject({ reason: "expired_token", oauthError: "expired_token" });
    // First sleep = 2000ms, then Retry-After 9s (9000ms), then remaining 1000ms until deadline.
    expect(sleeps).toEqual([2000, 9000, 1000]);

    // 503 outage at expiry preserves provider_unreachable instead of reporting expired_token.
    const outageFetch = (async () => jsonResponse({ error: "slow_down" }, 503)) as typeof globalThis.fetch;
    const outageGrant = { ...grant, ttlMs: 3_000, intervalMs: 1_500, issuedAtMs: clock };
    await expect(
      pollGrokLegacyDeviceToken(outageGrant, {
        fetch: outageFetch,
        now: () => clock,
        sleep: async ms => { clock += ms; },
      }),
    ).rejects.toMatchObject({ reason: "provider_unreachable", status: 503 });
  });

  test("refuses HTTP redirects deterministically on Bun and Node/undici without leaking cause", async () => {
    const bunRedirectError = Object.assign(new TypeError("Redirect to https://evil.test/steal?code=secret"), {
      code: "UnexpectedRedirect",
    });
    let calls = 0;
    const bunFetch = (async () => {
      calls++;
      throw bunRedirectError;
    }) as typeof globalThis.fetch;

    try {
      await discoverGrokLegacyOAuthEndpoints({ fetch: bunFetch });
      throw new Error("expected redirect refusal");
    } catch (err) {
      expect(err).toBeInstanceOf(GrokLegacyOAuthRedirectError);
      expect((err as Error).message).not.toContain("evil.test");
      expect((err as Error).cause).toBeUndefined();
      expect(calls).toBe(1);
    }

    const undiciRedirectError = new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
    let pollCalls = 0;
    const undiciFetch = (async () => {
      pollCalls++;
      throw undiciRedirectError;
    }) as typeof globalThis.fetch;

    await expect(
      pollGrokLegacyDeviceToken(
        {
          deviceCode: "secret-device-code",
          userCode: "XXXX",
          verificationUri: "https://accounts.x.ai/device",
          ttlMs: 10_000,
          intervalMs: 1_000,
          tokenEndpoint: DISCOVERY_PAYLOAD.token_endpoint,
          issuedAtMs: 1_000,
        },
        { fetch: undiciFetch, now: () => 1_000, sleep: async () => {} },
      ),
    ).rejects.toBeInstanceOf(GrokLegacyOAuthRedirectError);
    expect(pollCalls).toBe(1);
  });

  test("refreshes token with fallback refresh token, retries a 429, and classifies invalid_grant as needs_login", async () => {
    const accessToken = makeSyntheticJwt({ sub: "usr-ref-1" });
    let tokenCalls = 0;
    const retryFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === GROK_LEGACY_OAUTH_DISCOVERY_URL) return jsonResponse(DISCOVERY_PAYLOAD);
      tokenCalls++;
      if (tokenCalls === 1) return jsonResponse({}, 429, { "Retry-After": "1" });
      return jsonResponse({ access_token: accessToken, expires_in: 3600 });
    }) as typeof globalThis.fetch;

    const refreshed = await refreshGrokLegacyOAuthToken("keep-this-refresh", {
      fetch: retryFetch,
      sleep: async () => {},
      now: () => 5_000,
    });
    expect(tokenCalls).toBe(2);
    expect(refreshed.access).toBe(accessToken);
    expect(refreshed.refresh).toBe("keep-this-refresh");
    expect(refreshed.accountId).toBe("usr-ref-1");

    const revokedFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === GROK_LEGACY_OAUTH_DISCOVERY_URL) return jsonResponse(DISCOVERY_PAYLOAD);
      return jsonResponse({ error: "invalid_grant", error_description: "Token revoked" }, 400);
    }) as typeof globalThis.fetch;

    await expect(
      refreshGrokLegacyOAuthToken("stale-ref", { fetch: revokedFetch, sleep: async () => {} }),
    ).rejects.toMatchObject({ reason: "needs_login", oauthError: "invalid_grant" });
  });

  test("a time limit that ends the wait after a 429 reports the refusal, because nothing else was sent", async () => {
    const limit = new AbortController();
    let tokenCalls = 0;
    const throttled = (async (input: string | URL | Request) => {
      if (String(input) === GROK_LEGACY_OAUTH_DISCOVERY_URL) return jsonResponse(DISCOVERY_PAYLOAD);
      tokenCalls++;
      return jsonResponse({}, 429, { "Retry-After": "50" });
    }) as typeof globalThis.fetch;
    const sleep = () => { queueMicrotask(() => limit.abort(new DOMException("timed out", "TimeoutError"))); return new Promise<void>(() => {}); };
    await expect(refreshGrokLegacyOAuthToken("throttled", { fetch: throttled, signal: limit.signal, sleep })).rejects.toMatchObject({ status: 429 });
    expect(tokenCalls).toBe(1);
  });

  test("regression: scrubs error_description secrets, rejects oversized/non-JSON OAuth bodies safely, and preserves user aborts", async () => {
    // 1. Upstream error_description echoing a secret must never reach the error message.
    const echoSecretFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === GROK_LEGACY_OAUTH_DISCOVERY_URL) return jsonResponse(DISCOVERY_PAYLOAD);
      return jsonResponse({ error: "invalid_grant", error_description: "bad secret_device_code_xyz" }, 400);
    }) as typeof globalThis.fetch;

    try {
      await refreshGrokLegacyOAuthToken("tok-1", { fetch: echoSecretFetch, sleep: async () => {} });
      throw new Error("expected failure");
    } catch (err) {
      expect(err).toBeInstanceOf(GrokLegacyOAuthError);
      expect((err as Error).message).not.toContain("secret_device_code_xyz");
    }

    // 2. Non-JSON 200 token response throws GrokLegacyOAuthError without leaking token fragments.
    const badJsonFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === GROK_LEGACY_OAUTH_DISCOVERY_URL) return jsonResponse(DISCOVERY_PAYLOAD);
      return new Response("not-json-secret-fragment-999", { status: 200 });
    }) as typeof globalThis.fetch;

    try {
      await refreshGrokLegacyOAuthToken("tok-2", { fetch: badJsonFetch, sleep: async () => {} });
      throw new Error("expected failure");
    } catch (err) {
      expect(err).toBeInstanceOf(GrokLegacyOAuthError);
      expect((err as GrokLegacyOAuthError).reason).toBe("invalid_response");
      expect((err as Error).message).not.toContain("secret-fragment-999");
      expect((err as Error).cause).toBeUndefined();
    }

    // 3. Oversized (> 256 KiB) discovery body is rejected cleanly.
    const bigBody = JSON.stringify({ ...DISCOVERY_PAYLOAD, pad: "x".repeat(300 * 1024) });
    const hugeFetch = (async () => new Response(bigBody, { status: 200 })) as typeof globalThis.fetch;
    await expect(discoverGrokLegacyOAuthEndpoints({ fetch: hugeFetch })).rejects.toMatchObject({
      reason: "invalid_response",
    });

    // 4. User abort rethrows abort error rather than misclassifying as provider_unreachable.
    const ac = new AbortController();
    ac.abort(new Error("user_cancelled"));
    const abortFetch = (async () => {
      throw ac.signal.reason;
    }) as typeof globalThis.fetch;
    await expect(discoverGrokLegacyOAuthEndpoints({ fetch: abortFetch, signal: ac.signal })).rejects.toThrow("user_cancelled");
  });
});

describe("grok-legacy-oauth 0-turn billing/credits quota probe", () => {
  test("queries cli-chat-proxy.grok.com/v1/billing?format=credits with required headers and parses weekly credits", async () => {
    const token = makeSyntheticJwt({ sub: "usr-quota-42" });
    let capturedUrl = "";
    let capturedHeaders: Headers | undefined;
    let capturedRedirect: RequestRedirect | undefined;

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      capturedHeaders = new Headers(init?.headers);
      capturedRedirect = init?.redirect;
      return jsonResponse({
        config: {
          creditUsagePercent: 62.5,
          currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "2027-01-05T00:00:00Z" },
        },
      });
    }) as typeof globalThis.fetch;

    const res = await probeGrokLegacyCreditsQuota({ accessToken: token }, { fetch: fakeFetch, now: () => 10_000 });
    expect(capturedUrl).toBe(GROK_LEGACY_BILLING_CREDITS_URL);
    expect(capturedRedirect).toBe("error");
    expect(capturedHeaders?.get("x-xai-token-auth")).toBe("xai-grok-cli");
    expect(capturedHeaders?.get("x-authenticateresponse")).toBe("authenticate-response");
    expect(capturedHeaders?.get("x-userid")).toBe("usr-quota-42");
    expect(res.status).toBe("ok");
    expect(res.source).toBe("billing_credits");
    expect(res.quota?.weeklyPercent).toBe(62.5);
    expect(res.quota?.weeklyResetAt).toBe(Date.parse("2027-01-05T00:00:00Z"));

    // Proto3 default: omitted creditUsagePercent parses as 0%.
    expect(parseGrokLegacyCreditsBody({
      config: { currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "2027-01-05T00:00:00Z" } },
    })).toEqual({ percent: 0, resetAt: Date.parse("2027-01-05T00:00:00Z") });
  });

  test("treats HTTP 403 [WKE=privacy-mode:legacy] as terminal not_eligible without monthly fallback", async () => {
    const token = makeSyntheticJwt({ sub: "usr-legacy-priv" });
    const urls: string[] = [];

    const fakeFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      urls.push(url);
      return jsonResponse({ error: "Access denied [WKE=privacy-mode:legacy]" }, 403);
    }) as typeof globalThis.fetch;

    const res = await probeGrokLegacyCreditsQuota({ accessToken: token }, { fetch: fakeFetch });
    expect(res.status).toBe("not_eligible");
    expect(res.terminal).toBe(true);
    expect(res.failureCode).toBe("access_denied");
    expect(urls).toEqual([GROK_LEGACY_BILLING_CREDITS_URL]);
  });

  test("classifies 401 as needs_login, redirect refusal as redirect_blocked, and falls back to monthly when weekly absent", async () => {
    const token = makeSyntheticJwt({ sub: "usr-monthly" });

    const unauth = await probeGrokLegacyCreditsQuota(
      { accessToken: token },
      { fetch: (async () => jsonResponse({ error: "unauthorized" }, 401)) as typeof globalThis.fetch },
    );
    expect(unauth.status).toBe("needs_login");

    const redirectErr = Object.assign(new TypeError("redirect"), { code: "UnexpectedRedirect" });
    const redir = await probeGrokLegacyCreditsQuota(
      { accessToken: token },
      { fetch: (async () => { throw redirectErr; }) as typeof globalThis.fetch },
    );
    expect(redir.status).toBe("error");
    expect(redir.failureCode).toBe("redirect_blocked");

    const urls: string[] = [];
    const monthly = await probeGrokLegacyCreditsQuota(
      { accessToken: token },
      {
        fetch: (async (input: string | URL | Request) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          urls.push(url);
          if (url === GROK_LEGACY_BILLING_CREDITS_URL) {
            return jsonResponse({ config: {} });
          }
          if (url === GROK_LEGACY_BILLING_URL) {
            return jsonResponse({ config: { monthlyLimit: 1000, used: 250, billingPeriodEnd: "2027-02-01T00:00:00Z" } });
          }
          throw new Error(`unexpected ${url}`);
        }) as typeof globalThis.fetch,
      },
    );
    expect(urls).toEqual([GROK_LEGACY_BILLING_CREDITS_URL, GROK_LEGACY_BILLING_URL]);
    expect(monthly.status).toBe("ok");
    expect(monthly.source).toBe("billing_monthly");
    expect(monthly.quota?.monthlyPercent).toBe(25);
    for (const [used, expected] of [[2900, 29], [5800, 58]] as const) {
      const scaled = await probeGrokLegacyCreditsQuota({ accessToken: token }, {
        fetch: (async (input: string | URL | Request) => jsonResponse(
          String(input) === GROK_LEGACY_BILLING_CREDITS_URL ? { config: {} } : { config: { monthlyLimit: 10_000, used, billingPeriodEnd: "2027-02-01T00:00:00Z" } },
        )) as typeof globalThis.fetch,
      });
      expect(scaled.quota?.monthlyPercent).toBe(expected);
    }

    // Timeout while streaming the quota response body returns status:"error" (timeout) instead of rejecting.
    const timeoutStream = new ReadableStream({
      start(controller) {
        const timeoutErr = new Error("The operation timed out");
        timeoutErr.name = "TimeoutError";
        controller.error(timeoutErr);
      },
    });
    const bodyTimeout = await probeGrokLegacyCreditsQuota(
      { accessToken: token },
      { fetch: (async () => new Response(timeoutStream, { status: 200 })) as typeof globalThis.fetch },
    );
    expect(bodyTimeout.status).toBe("error");
    expect(bodyTimeout.failureCode).toBe("timeout");
  });
});
