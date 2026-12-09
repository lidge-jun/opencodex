import { expect, test } from "bun:test";
import {
  CodexAccountCooldownError,
  CodexMainAccountHardLockError,
  CodexRecoveryWithheldError,
} from "../../src/codex/auth-context";
import { isCodexAccountCooldownResponse } from "../../src/codex/account-cooldown-response";
import { isProxyQuotaExhaustion, proxyErrorPresentation } from "../../src/lib/client-error-body";
import { mapCodexAuthContextErrorToResponse } from "../../src/server/responses/codex-auth-error";

const now = 1_800_000_000_000;

for (const [delay, retryAfter] of [[30_100, "31"], [0, "1"], [-1_000, "1"]] as const) {
  test(`recovery admission reports temporary overload with a bounded delay (${delay} ms)`, async () => {
    const response = mapCodexAuthContextErrorToResponse(
      new CodexRecoveryWithheldError("synthetic-held", now + delay),
      { now },
    )!;
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe(retryAfter);
    expect(proxyErrorPresentation(response)).toBe("recovery");
    expect(isCodexAccountCooldownResponse(response)).toBe(false);
    expect(isProxyQuotaExhaustion(response)).toBe(false);
    expect((await response.json()).error).toMatchObject({
      type: "server_error",
      code: "server_is_overloaded",
    });
  });
}

test("actual account quota cooldown keeps its 429 and reset advice", async () => {
  const response = mapCodexAuthContextErrorToResponse(
    new CodexAccountCooldownError("synthetic-quota", now + 60_000),
    { now },
  )!;
  expect(response.status).toBe(429);
  expect(response.headers.get("retry-after")).toBe("60");
  expect(proxyErrorPresentation(response)).toBe("cooldown");
  expect(isCodexAccountCooldownResponse(response)).toBe(true);
});

test("main hard lock remains usage-limited instead of a temporary overload", async () => {
  const response = mapCodexAuthContextErrorToResponse(
    new CodexMainAccountHardLockError(now + 60_000),
    { now },
  )!;
  expect(response.status).toBe(429);
  expect(response.headers.get("retry-after")).toBe("60");
  expect((await response.json()).error.code).toBe("usage_limit_reached");
});
