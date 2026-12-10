import { expect, test } from "bun:test";
import {
  CodexAccountCooldownError,
  CodexMainAccountHardLockError,
  CodexRecoveryWithheldError,
  cooldownErrorResponse,
} from "../../src/codex/auth-context";
import { comboFailureCooldownScope, comboFailureDecision } from "../../src/combos/failover";
import { consumeComboFailure } from "../../src/server/responses/core-combo-failure";
import { isCodexAccountCooldownResponse } from "../../src/codex/account-cooldown-response";
import { isProxyQuotaExhaustion, markProxyError, proxyErrorPresentation } from "../../src/lib/client-error-body";
import { mapCodexAuthContextErrorToResponse } from "../../src/server/responses/codex-auth-error";

const now = 1_800_000_000_000;

// A delay past the client cap is advertised at the cap, as every other proxy Retry-After is.
for (const [delay, retryAfter] of [[30_100, "31"], [0, "1"], [-1_000, "1"], [10 * 86_400_000, "691200"]] as const) {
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

// The message names a masked account label, and the classifier reads message text. A label whose
// last characters match an unrelated cue (an id ending in "ntfs" reads as a local ACL failure)
// must not change the promised overload code.
for (const accountId of ["synthetic-ntfs"]) {
  test(`recovery admission keeps server_is_overloaded for account label ${accountId}`, async () => {
    const response = mapCodexAuthContextErrorToResponse(
      new CodexRecoveryWithheldError(accountId, now + 30_000),
      { now },
    )!;
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("30");
    expect(proxyErrorPresentation(response)).toBe("recovery");
    const body = (await response.json()).error;
    expect(body).toMatchObject({ type: "server_error", code: "server_is_overloaded" });
    expect(body.message).toContain("recovery budget for this window is spent");
  });
}

// A combo hops past the withheld target and parks it until the probe window reopens. That was
// already the behavior when this refusal was a 429, and the 503 must not change it: the hold is
// only raised when no healthy sibling account is left, so the target cannot serve until then.
test("recovery admission 503 drives the same combo decision as the former 429", async () => {
  const error = new CodexRecoveryWithheldError("synthetic-held", now + 84_692_000);
  const former = markProxyError(cooldownErrorResponse(error, now, undefined), "recovery");
  const current = mapCodexAuthContextErrorToResponse(error, { now })!;
  const verdicts = [];
  for (const response of [former, current]) {
    const consumed = await consumeComboFailure(response, undefined, now);
    const options = { code: consumed.upstreamCode };
    verdicts.push({
      decision: comboFailureDecision(consumed.response.status, consumed.classificationText, options),
      scope: comboFailureCooldownScope(consumed.response.status, consumed.classificationText, options),
      retryAfter: consumed.retryAfter,
      quota: isProxyQuotaExhaustion(consumed.response),
    });
    await consumed.response.text();
  }
  expect(verdicts[0]).toMatchObject({ retryAfter: "84692", quota: false });
  expect(verdicts[1]).toEqual(verdicts[0]!);
});

