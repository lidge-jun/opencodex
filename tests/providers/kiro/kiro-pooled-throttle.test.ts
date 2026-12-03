/**
 * #9307: a pooled Kiro request keeps its account through a short burst throttle and hands off only
 * when the refusal is a real limit: a spent allowance, a long stated delay, or a repeat 429.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { AdapterRequest } from "../../../src/adapters/base";
import { fetchKiroWithRetry, resetKiroThrottleStateForTests } from "../../../src/adapters/kiro-retry";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  resetKiroThrottleStateForTests();
});

const request: AdapterRequest = { url: "https://runtime.us-east-1.kiro.dev/", method: "POST",
  headers: { authorization: "Bearer synthetic", accept: "application/vnd.amazon.eventstream" }, body: "{}" };

function throttled(body: Record<string, unknown>, retryAfter = "0"): Response {
  return new Response(JSON.stringify(body), { status: 429, headers: { "Retry-After": retryAfter } });
}
const burst = () => throttled({ __type: "ThrottlingException", message: "USER_REQUEST_RATE_EXCEEDED" });

async function run(responses: Response[]): Promise<{ status: number; calls: number }> {
  let calls = 0;
  globalThis.fetch = (async () => { calls++; return responses.shift() ?? new Response("ok", { status: 200 }); }) as unknown as typeof fetch;
  const response = await fetchKiroWithRetry(request, { kiroPreferAccountFailover: true, returnRawErrors: true });
  return { status: response.status, calls };
}

describe("#9307 pooled Kiro throttle", () => {
  test("a burst 429 that clears on retry is served by the same account", async () => {
    expect(await run([burst(), new Response("ok", { status: 200 })])).toEqual({ status: 200, calls: 2 });
  });

  test("a second burst 429 hands off to account failover", async () => {
    expect(await run([burst(), burst(), new Response("ok", { status: 200 })])).toEqual({ status: 429, calls: 2 });
  });

  test("a spent monthly or overage allowance hands off without a same-account retry", async () => {
    for (const reason of ["MONTHLY_REQUEST_COUNT", "OVERAGE_REQUEST_LIMIT_EXCEEDED"]) {
      resetKiroThrottleStateForTests();
      expect(await run([throttled({ reason, message: "rate limit exceeded" }), new Response("ok", { status: 200 })]))
        .toEqual({ status: 429, calls: 1 });
    }
  });

  test("a long stated delay hands off immediately rather than parking the request", async () => {
    expect(await run([throttled({ __type: "ThrottlingException", message: "USER_REQUEST_RATE_EXCEEDED" }, "30"),
      new Response("ok", { status: 200 })])).toEqual({ status: 429, calls: 1 });
  });

  test("one account's burst retry does not hold back a request on another account", async () => {
    const pending: Array<Promise<Response>> = [];
    let calls = 0;
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      calls++;
      const auth = new Headers(init?.headers).get("authorization");
      if (auth === "Bearer a" && calls === 1)
        return throttled({ __type: "ThrottlingException", message: "USER_REQUEST_RATE_EXCEEDED" }, "3");
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    const as = (token: string): AdapterRequest => ({ ...request, headers: { ...request.headers, authorization: `Bearer ${token}` } });
    const started = Date.now();
    pending.push(fetchKiroWithRetry(as("a"), { kiroPreferAccountFailover: true, returnRawErrors: true }));
    await Bun.sleep(50);
    const sibling = await fetchKiroWithRetry(as("b"), { kiroPreferAccountFailover: true, returnRawErrors: true });
    expect(sibling.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(1_500);
    expect((await pending[0]!).status).toBe(200);
  });
});
