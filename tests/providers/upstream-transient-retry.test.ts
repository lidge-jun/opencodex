import { afterEach, describe, expect, test } from "bun:test";
import {
  fetchWithTransientRetry,
  hasClientReplayVeto,
  isNonReplayableResponse,
  isNonReplayableUpstreamCode,
  isTransientUpstreamStatus,
  markResponseNonReplayable,
  markAuthoritativePreOutputRefusal,
} from "../../src/lib/upstream-retry";
import { transientRetryPolicyFor } from "../../src/providers/key-failover";
import { handleChatCompletions } from "../../src/server/chat-completions";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";

function bodyResponse(status: number, headers?: Record<string, string>): Response {
  // Ordinary failures must finish so the bounded refusal probe can authorize a retry.
  const res = new Response(status === 204 ? null : "upstream fixture", { status, headers });
  let cancelled = false;
  const observeCancellation = () => {
    const body = res.body;
    if (!body) return;
    const cancel = body.cancel.bind(body);
    body.cancel = reason => { cancelled = true; return cancel(reason); };
  };
  observeCancellation();
  const clone = res.clone.bind(res);
  return Object.assign(res, {
    clone() {
      const copy = clone();
      // Real clone() can replace the original body with a tee branch. Observe that
      // branch, not the probe reader's cancellation or a stream that is already closed.
      observeCancellation();
      return copy;
    },
    __wasCancelled: () => cancelled,
  });
}

describe("isTransientUpstreamStatus", () => {
  test("classifies gateway/Cloudflare transients, excludes 4xx and 507", () => {
    for (const s of [500, 502, 503, 504, 520, 521, 522]) expect(isTransientUpstreamStatus(s)).toBe(true);
    for (const s of [200, 400, 401, 429, 499, 507, 529]) expect(isTransientUpstreamStatus(s)).toBe(false);
  });
});

describe("transientRetryPolicyFor", () => {
  const base = { adapter: "openai-chat", authMode: "key" } as unknown as OcxProviderConfig;

  test("is off unless the provider opts in", () => {
    expect(transientRetryPolicyFor(base)).toBeNull();
    expect(transientRetryPolicyFor({ ...base, transientRetryOn5xx: { enabled: false } })).toBeNull();
  });

  test("a bare object opts in with defaults", () => {
    expect(transientRetryPolicyFor({ ...base, transientRetryOn5xx: {} })).toEqual({ enabled: true, attempts: 3, holdMaxMs: 10_000 });
    expect(transientRetryPolicyFor({ ...base, transientRetryOn5xx: { attempts: 5 } })).toEqual({ enabled: true, attempts: 5, holdMaxMs: 10_000 });
    expect(transientRetryPolicyFor({ ...base, transientRetryOn5xx: { attempts: 5, holdMaxMs: 90_000 } }))
      .toEqual({ enabled: true, attempts: 5, holdMaxMs: 90_000 });
  });

  test("key-auth adapters and canonical ChatGPT forward qualify", () => {
    // The Responses passthrough lane reads this policy now, so a key-auth provider on that
    // adapter can tune its own ladder. Before #4893 it was rejected here AND ignored there,
    // so the option was inert in both directions while the same provider on `openai-chat`
    // honoured it.
    expect(transientRetryPolicyFor({
      ...base,
      adapter: "openai-responses",
      transientRetryOn5xx: { attempts: 1 },
    } as unknown as OcxProviderConfig)).toEqual({ enabled: true, attempts: 1, holdMaxMs: 10_000 });
    // The adapter gate is the accepted scope, not an incidental detail: without it any
    // generic key-auth provider would inherit the policy.
    for (const adapter of ["anthropic", "google"]) {
      expect(transientRetryPolicyFor({ ...base, adapter, transientRetryOn5xx: {} } as unknown as OcxProviderConfig)).toBeNull();
    }
    expect(transientRetryPolicyFor({
      ...base, adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex",
      transientRetryOn5xx: { attempts: 6 },
    })).toEqual({ enabled: true, attempts: 6, holdMaxMs: 10_000 });
    expect(transientRetryPolicyFor({
      ...base, adapter: "openai-responses", authMode: "forward", baseUrl: "https://chatgpt.com/backend-api/codex",
      transientRetryOn5xx: { enabled: true },
    })).toBeNull();
    // A custom forward destination does not gain an opt-in retry ladder.
    for (const adapter of ["openai-chat", "openai-responses"]) {
      for (const authMode of ["oauth", "forward", "local"]) {
        expect(transientRetryPolicyFor({
          ...base, adapter, authMode, baseUrl: "https://custom.example/v1", transientRetryOn5xx: {},
        } as unknown as OcxProviderConfig)).toBeNull();
      }
    }
    // An omitted authMode is the documented key-auth default for custom providers.
    expect(transientRetryPolicyFor({ adapter: "openai-chat", transientRetryOn5xx: {} } as unknown as OcxProviderConfig))
      .toEqual({ enabled: true, attempts: 3, holdMaxMs: 10_000 });
  });

  test("extended overload waits require an enabled, explicitly budgeted canonical subscription", () => {
    const canonical = { ...base, adapter: "openai-responses", authMode: "forward",
      baseUrl: "https://chatgpt.com/backend-api/codex" } as const;
    const policy = { attempts: 3, overloadBackoff: "extended" } as const;
    expect(transientRetryPolicyFor({ ...canonical, transientRetryOn5xx: policy })).toEqual({ ...policy, enabled: true, holdMaxMs: 10_000 });
    expect(transientRetryPolicyFor({ ...canonical, transientRetryOn5xx: { overloadBackoff: "extended" } })).toBeNull();
    expect(transientRetryPolicyFor({ ...canonical, transientRetryOn5xx: { ...policy, enabled: false } })).toBeNull();
    expect(transientRetryPolicyFor({ ...base, transientRetryOn5xx: policy })).toEqual({ enabled: true, attempts: 3, holdMaxMs: 10_000 });
  });
});

describe("fetchWithTransientRetry", () => {
  test("a non-replayable gateway status is returned after one send, body intact", async () => {
    // The Codex WebSocket relay settles a 504 when the origin never acknowledged a frame it
    // already sent. 504 is transient by status, but the origin may be executing that turn:
    // the marker, not the status, decides that this layer must not send the body again.
    let sends = 0;
    const res = await fetchWithTransientRetry(async () => {
      sends += 1;
      const response = bodyResponse(504);
      markResponseNonReplayable(response);
      return response;
    }, { attempts: 3, slowAttemptMs: 60_000 });
    expect(sends).toBe(1);
    expect(res.status).toBe(504);
    expect(isNonReplayableResponse(res)).toBe(true);
    expect((res as Response & { __wasCancelled: () => boolean }).__wasCancelled()).toBe(false);
  });

  test("an unmarked 504 keeps the transient retry", async () => {
    let sends = 0;
    const res = await fetchWithTransientRetry(async () => {
      sends += 1;
      return bodyResponse(504);
    }, { attempts: 2, slowAttemptMs: 60_000 });
    expect(sends).toBe(2);
    expect(res.status).toBe(504);
  });

  test("an inconclusive never-closing body forbids resend and requires the client veto", async () => {
    let sends = 0;
    const reported: number[] = [];
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const response = new Response(new ReadableStream<Uint8Array>({
      start(value) { controller = value; },
    }), { status: 503 });
    try {
      const result = await fetchWithTransientRetry(async () => {
        sends += 1;
        return response;
      }, { attempts: 3, slowAttemptMs: 60_000, onSendsConsumed: count => reported.push(count) });
      expect(sends).toBe(1);
      expect(reported).toEqual([1]);
      expect(result).toBe(response);
      expect(result.status).toBe(503);
      expect(isNonReplayableResponse(result)).toBe(true);
      expect(hasClientReplayVeto(result)).toBe(true);
      expect(result.bodyUsed).toBe(false);
      expect(result.body?.locked).toBe(false);
    } finally {
      controller.close();
      await response.body?.cancel();
    }
  });

  test("the structured codes name the post-send verdicts and the proxy's own refusal", () => {
    expect(isNonReplayableUpstreamCode("upstream_no_response")).toBe(true);
    expect(isNonReplayableUpstreamCode("upstream_closed_before_response")).toBe(true);
    expect(isNonReplayableUpstreamCode("upstream_reset_replay_refused")).toBe(true);
    expect(isNonReplayableUpstreamCode("upstream_response_refused")).toBe(true);
    expect(isNonReplayableUpstreamCode("upstream_error")).toBe(false);
    expect(isNonReplayableUpstreamCode(undefined)).toBe(false);
  });

  test("attempts is one total-send budget, not a per-layer multiplier", async () => {
    // The two layers used to multiply: attempts:3 meant 3 transient rounds each independently
    // retrying 3 connection resets, so a single call could emit up to 9 upstream sends. All
    // 503s here, so a per-layer count would keep going well past the budget.
    let sends = 0;
    const res = await fetchWithTransientRetry(async () => {
      sends += 1;
      return bodyResponse(503);
    }, { attempts: 3, slowAttemptMs: 60_000 });

    // Exactly the budget: 3 real upstream requests, never 9.
    expect(sends).toBe(3);
    expect(res.status).toBe(503);
    // Exhaustion returns the last response with its body intact.
    expect((res as Response & { __wasCancelled: () => boolean }).__wasCancelled()).toBe(false);
    expect(await res.text()).toBe("upstream fixture");
  });

  test("onSendsConsumed reports the real count so callers can share one budget", async () => {
    // A Responses request can send several times across legs: the initial send, then a
    // 429/account-recovery refetch. Each leg calls this helper separately, so the only way
    // the total stays bounded is if the helper reports what it spent and the next leg
    // receives the remainder. Without this the legs each get a fresh budget.
    const reported: number[] = [];
    let sends = 0;

    // Leg 1: the initial send burns two of three (503 then 200).
    await fetchWithTransientRetry(async () => {
      sends += 1;
      return bodyResponse(sends === 1 ? 503 : 200);
    }, { attempts: 3, slowAttemptMs: 60_000, onSendsConsumed: n => reported.push(n) });
    expect(reported).toEqual([2]);

    // Leg 2 (the recovery refetch) gets only the remaining budget: 3 - 2 = 1 send.
    const remaining = Math.max(1, 3 - reported[0]!);
    expect(remaining).toBe(1);
    let legTwoSends = 0;
    const res = await fetchWithTransientRetry(async () => {
      legTwoSends += 1;
      return bodyResponse(503);
    }, { attempts: remaining, slowAttemptMs: 60_000, onSendsConsumed: n => reported.push(n) });

    // One send, not a fresh three: the request-scoped total stays at the configured 3.
    expect(legTwoSends).toBe(1);
    expect(reported).toEqual([2, 1]);
    expect(reported.reduce((a, b) => a + b, 0)).toBe(3);
    expect(res.status).toBe(503);
  });

  test("onSendsConsumed still reports when the helper throws", async () => {
    // The evidence-error path is a throw, not a return. If it skipped reporting, a caller
    // sharing the budget would under-count and hand the next leg too much.
    const reported: number[] = [];
    let sends = 0;
    await expect(fetchWithTransientRetry(async () => {
      sends += 1;
      if (sends === 1) return bodyResponse(503);
      const err = new Error("socket hang up") as Error & { code?: string };
      err.code = "ECONNRESET";
      throw err;
    }, { replaySafe: true, attempts: 3, slowAttemptMs: 60_000, onSendsConsumed: n => reported.push(n) })).rejects.toThrow();
    expect(reported.length).toBe(1);
    expect(reported[0]!).toBeGreaterThan(0);
  });

  test("a connection reset and a transient status share the same budget", async () => {
    // Mixed recovery: the reset layer and the transient layer draw from one pool. With a
    // per-layer count the reset retries would have been free, so this would emit more than 3.
    let sends = 0;
    const res = await fetchWithTransientRetry(async () => {
      sends += 1;
      if (sends === 1) {
        const err = new Error("socket hang up") as Error & { code?: string };
        err.code = "ECONNRESET";
        throw err;
      }
      return bodyResponse(sends === 3 ? 200 : 503);
    }, { replaySafe: true, attempts: 3, slowAttemptMs: 60_000 });

    expect(sends).toBe(3);
    expect(res.status).toBe(200);
  });

  test("a clean sequence still spends only what it needs", async () => {
    let sends = 0;
    const responses = [bodyResponse(503), bodyResponse(503), bodyResponse(200)];
    const res = await fetchWithTransientRetry(async () => {
      return responses[sends++]!;
    }, { attempts: 3, slowAttemptMs: 60_000 });
    expect(sends).toBe(3);
    expect(res.status).toBe(200);
  });

  test("retries a 502 then returns the 200; failed body is cancelled", async () => {
    const first = bodyResponse(502) as Response & { __wasCancelled: () => boolean };
    const responses = [first, bodyResponse(200)];
    let calls = 0;
    const res = await fetchWithTransientRetry(async () => responses[calls++]!, { slowAttemptMs: 60_000 });
    expect(calls).toBe(2);
    expect(res.status).toBe(200);
    expect(first.__wasCancelled()).toBe(true);
    expect(first.bodyUsed).toBe(true);
  });

  test("a slow attempt is returned, unless it is an authoritative pre-output refusal", async () => {
    const slow = async () => { await new Promise(resolve => setTimeout(resolve, 150)); return bodyResponse(503); };
    let calls = 0;
    const slowSend = async () => { calls++; return slow(); };
    const returned = await fetchWithTransientRetry(slowSend, { attempts: 5, slowAttemptMs: 50 });
    expect(returned.status).toBe(503);
    expect(calls).toBe(1);

    calls = 0;
    const retried = await fetchWithTransientRetry(async () => {
      calls++;
      const response = await slow();
      if (calls === 1) markAuthoritativePreOutputRefusal(response);
      return response;
    }, { attempts: 5, slowAttemptMs: 50 });
    expect(retried.status).toBe(503);
    expect(calls).toBe(2);
  });

  test("an authoritative pre-output marker still respects a terminal replay refusal in the body", async () => {
    const payload = { error: { code: "upstream_response_refused" } };
    const response = Response.json(payload, { status: 503 });
    markAuthoritativePreOutputRefusal(response);
    let calls = 0;
    const result = await fetchWithTransientRetry(async () => {
      calls++;
      await Bun.sleep(20);
      return response;
    }, { attempts: 2, slowAttemptMs: 5 });
    expect(calls).toBe(1);
    expect(result).toBe(response);
    expect(await result.json()).toEqual(payload);
  });

  test("exhausts attempts on persistent 502 and returns the final 502 with body intact", async () => {
    let calls = 0;
    const res = await fetchWithTransientRetry(async () => { calls++; return bodyResponse(502); }, { slowAttemptMs: 60_000 });
    expect(calls).toBe(3);
    expect(res.status).toBe(502);
    expect(res.body).not.toBeNull();
    expect(await res.text()).toBe("upstream fixture");
  });

  test("does not retry non-transient statuses", async () => {
    let calls = 0;
    const res = await fetchWithTransientRetry(async () => { calls++; return bodyResponse(400); }, { slowAttemptMs: 60_000 });
    expect(calls).toBe(1);
    expect(res.status).toBe(400);
  });

  test("honors Retry-After header for the backoff delay", async () => {
    let calls = 0;
    const started = Date.now();
    const res = await fetchWithTransientRetry(async () => {
      calls++;
      return calls === 1 ? bodyResponse(503, { "retry-after": "1" }) : bodyResponse(200);
    }, { slowAttemptMs: 60_000 });
    expect(res.status).toBe(200);
    // Retry-After: 1s should dominate the 400ms base backoff.
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  }, 10_000);

  test("returns the 5xx as-is when the caller aborted", async () => {
    const ac = new AbortController();
    let calls = 0;
    const res = await fetchWithTransientRetry(async () => {
      calls++;
      ac.abort();
      return bodyResponse(502);
    }, { abortSignal: ac.signal, slowAttemptMs: 60_000 });
    expect(calls).toBe(1);
    expect(res.status).toBe(502);
  });

  test("does not retry a slow failed attempt (slow-502 incident shape)", async () => {
    let calls = 0;
    const res = await fetchWithTransientRetry(async () => {
      calls++;
      await new Promise(r => setTimeout(r, 30));
      return bodyResponse(502);
    }, { slowAttemptMs: 10 });
    expect(calls).toBe(1);
    expect(res.status).toBe(502);
  });
});

/**
 * The native Chat surface answers from its own classifier rather than the bridge formatter, so
 * the refusal reaches the client only if that classifier preserves it. It did not: 429 maps to
 * `rate_limit_error`, which already carries a code, and the only branch that copied an upstream
 * code required the classified one to be empty. The client was therefore told the provider
 * throttled the turn and handed a two-second Retry-After for a rate limit that never happened.
 */
describe("native Chat completions and the replay refusal", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = originalFetch; });

  test("keeps the refusal code and attaches no Retry-After", async () => {
    let sends = 0;
    globalThis.fetch = (async () => {
      sends += 1;
      throw Object.assign(new Error("The socket connection was closed unexpectedly."), { code: "ECONNRESET" });
    }) as typeof fetch;
    const config = {
      port: 0,
      defaultProvider: "replay-refusal-fixture",
      providers: {
        "replay-refusal-fixture": {
          adapter: "openai-chat",
          baseUrl: "https://replay-refusal.example.test/v1",
          proxy: "direct",
          authMode: "key",
          apiKey: "sk-replay-refusal",
        },
      },
    } as unknown as OcxConfig;

    // Taken after the inherited test home is in effect so native Chat can record its send.
    const releaseSpendHome = acquireOwnedSpendHome();
    try {
      const response = await handleChatCompletions(
        new Request("http://localhost/v1/chat/completions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            model: "replay-refusal-fixture/model",
            messages: [{ role: "user", content: "ping" }],
          }),
        }),
        config,
        { model: "", provider: "" },
      );

      expect(sends).toBe(1);
      expect(response.status).toBe(429);
      expect(response.headers.get("Retry-After")).toBeNull();
      expect(await response.json()).toMatchObject({
        error: { code: "upstream_reset_replay_refused" },
      });
    } finally {
      // Released after the response body is consumed so no stream retains the ledger owner.
      releaseSpendHome();
    }
  });
});
