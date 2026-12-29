import { describe, expect, test } from "bun:test";
import { readResponsesCoreModule } from "../helpers/responses-core-source";
import {
  createResponsesSendBudget,
  transientSendCapFor,
} from "../../src/server/responses/request-send-budget";
import { createRequestExecutionBudget } from "../../src/lib/request-execution-budget";
import { TRANSIENT_RETRY_MAX_ATTEMPTS } from "../../src/lib/upstream-retry";
import type { RequestLogContext } from "../../src/server/request-log";
import type { ResponsesRequestContext } from "../../src/server/responses/core-options";

function dense(source: string): string {
  return source.replace(/\s+/gu, "");
}

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe("the Responses passthrough lane reads the provider transient policy", () => {
  const source = readResponsesCoreModule("passthrough-dispatch.ts");
  const packed = dense(source);

  test("the ladder is resolved from the provider row, not a constant", () => {
    expect(packed).toContain(dense(
      "const transientSendPolicy = () => transientRetryPolicyFor(route.provider);",
    ));
    expect(packed).toContain(dense(
      "const transientSendAttempts = (): number => transientSendCapFor(\n"
      + "  transientSendPolicy()?.attempts,\n"
      + "  sendBudgetState.targetSendsUsed,\n"
      + ");",
    ));
  });

  test("every transient-retry send takes its attempts from that resolver", () => {
    const sites = occurrences(packed, "fetchWithTransientRetry(")
      + occurrences(packed, "refetchAfterProtocolSafeReset(");
    expect(sites).toBeGreaterThanOrEqual(4);

    const budgeted = occurrences(packed, "attempts:remainingTransientSendBudget(transientSendAttempts())");
    const allowanceBacked = occurrences(packed, "attempts:allowance.attempts");
    const prepaidInitial = occurrences(packed, "attempts:sendBudgetState.initialSendAllowance(transientSendAttempts())");
    expect(prepaidInitial).toBe(1);
    // Combo receipt mode settles directly and scopes recovery without reporting the initial
    // send. Credential-guarded Daybreak and negotiated Copilot sends defer the charge until dispatch.
    expect(packed).toContain(dense(
      "const initialAccounting = codexWsReceiptMode(sendBudgetState.adapterSendBudget, Boolean(options.comboInitialSend))\n"
      + "  ? { report: transientSendReporter(undefined, true), onPhysicalDispatch: sendBudgetState.noteInitialDispatch }\n"
      + "  : sendAccounting();",
    ));
    expect(packed).toContain("onPhysicalDispatch:recordPhysicalSend(initialAccounting.onPhysicalDispatch)");
    expect(packed).toContain("onSendsConsumed:initialAccounting.report");
    expect(packed).toContain("captureCodexWsRecovery:capturePhysicalSendRecovery");
    expect(packed).toContain("=>physicalSendAccounting(transientSendReporter(permit),");
    expect(budgeted + allowanceBacked + prepaidInitial).toBe(sites);

    expect(occurrences(packed, "recoverySendAllowance(transientSendAttempts(),")).toBe(allowanceBacked);
  });

  test("no dispatch or exhaustion check is left on the fixed constant", () => {
    expect(packed).not.toContain("remainingTransientSendBudget(TRANSIENT_RETRY_MAX_ATTEMPTS)");
    expect(packed).not.toContain("recoverySendAllowance(TRANSIENT_RETRY_MAX_ATTEMPTS,");
    // The exhaustion predicate has to ask at the SAME cap the sends use. Asking at the constant
    // while dispatching at a configured value is how a request with headroom gets told it is
    // spent, and how one configured below the constant passes the check and is then refused.
    const checks = occurrences(packed, "sendBudgetExhausted(");
    expect(checks).toBeGreaterThanOrEqual(2);
    expect(occurrences(packed, "sendBudgetExhausted(transientSendAttempts())")).toBe(checks);
    expect(packed).not.toContain("sendBudgetExhausted()");
  });
});

function sendBudgetFor(budget: ReturnType<typeof createRequestExecutionBudget>) {
  const state = createResponsesSendBudget({
    options: { sendBudget: budget } as unknown as ResponsesRequestContext["options"],
    req: new Request("http://127.0.0.1/v1/responses"),
    logCtx: {} as unknown as RequestLogContext,
  });
  if (state instanceof Response) throw new Error("unexpected workflow refusal");
  return state;
}

describe("a configured ladder is bounded by the request budget", () => {
  test("an absent policy resolves to the constant, unchanged at every send count", () => {
    for (const used of [0, 1, 2, 3, 9]) {
      expect(transientSendCapFor(undefined, used)).toBe(TRANSIENT_RETRY_MAX_ATTEMPTS);
    }
  });

  test("a configured total is measured against what the request already sent", () => {
    expect(transientSendCapFor(1, 0)).toBe(1);
    expect(transientSendCapFor(1, 1)).toBe(0);
    expect(transientSendCapFor(5, 2)).toBe(3);
    expect(transientSendCapFor(5, 9)).toBe(0);
  });

  test("a lower configured value ends the ladder the constant would have continued", () => {
    const budget = createRequestExecutionBudget();
    const state = sendBudgetFor(budget);

    expect(state.sendBudgetExhausted(transientSendCapFor(1, state.sendsUsed))).toBe(false);
    budget.used = 1;
    expect(state.sendBudgetExhausted(transientSendCapFor(1, state.sendsUsed))).toBe(true);
    expect(state.sendBudgetExhausted(transientSendCapFor(undefined, state.sendsUsed))).toBe(false);
  });

  test("a higher configured value does not lift the request-wide allowance", () => {
    const budget = createRequestExecutionBudget();
    const state = sendBudgetFor(budget);

    // The guarded profile allows three base sends per logical request.
    expect(state.remainingTransientSendBudget(transientSendCapFor(10, state.sendsUsed))).toBe(3);
    budget.used = 2;
    expect(state.remainingTransientSendBudget(transientSendCapFor(10, state.sendsUsed))).toBe(1);
    expect(state.remainingTransientSendBudget(transientSendCapFor(2, state.sendsUsed))).toBe(0);
  });

  test("a configured one-send total cannot draw the final recovery reserve", () => {
    const budget = createRequestExecutionBudget();
    const state = sendBudgetFor(budget);

    state.noteTransientSends(1);
    const cap = transientSendCapFor(1, state.sendsUsed);
    expect(cap).toBe(0);

    // Compose the real rebuild allowance rather than checking only the exhaustion predicate.
    const allowance = state.recoverySendAllowance(
      cap,
      "repair",
      "provider|model|reasoning-effort-downgrade",
      { allowFinalRecoveryReserve: false },
    );
    expect(allowance).toEqual({ attempts: 0 });
    expect(budget.used).toBe(1);
    expect(budget.reserveSpent).toBe(false);
  });

  test("an unconfigured provider retains the shared final recovery reserve", () => {
    const budget = createRequestExecutionBudget();
    const state = sendBudgetFor(budget);

    state.noteTransientSends(TRANSIENT_RETRY_MAX_ATTEMPTS);
    const cap = transientSendCapFor(undefined, state.sendsUsed);
    const allowance = state.recoverySendAllowance(
      cap,
      "repair",
      "provider|model|reasoning-effort-downgrade",
    );

    expect(allowance.attempts).toBe(1);
    expect(allowance.permit).toBeDefined();
    expect(budget.used).toBe(4);
    expect(budget.reserveSpent).toBe(true);
    allowance.permit?.release();
    expect(budget.used).toBe(3);
    expect(budget.reserveSpent).toBe(false);
  });
});

// The OpenCode Go replaySafe exception is gone for good: the behavioral contract is pinned
// by an execution test in responses-send-budget-counts.test.ts ("an OpenCode Go destination
// refuses an ambiguous pre-answer reset instead of replaying"), which fails if any name for
// the option ever returns.
