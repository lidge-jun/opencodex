import { afterEach, describe, expect, test } from "bun:test";
import { adapterDispatchBudgetView } from "../../src/server/responses/request-send-budget";
import {
  createTurnReplayState, runInTurnReplayIngress, runInTurnReplayScope, runOutsideTurnReplay, turnReplayRefusal,
  adoptIngressTurnReplayState, currentTurnReplayState,
} from "../../src/lib/turn-replay-gate";
import { createReplayVetoScanner, observeTurnReplayReceipt } from "../../src/lib/turn-replay-receipt";
import { createRequestExecutionBudget, deriveRequestExecutionBudget, turnReplayStateOf, CODEX_TEXT_GUARDED_BUDGET_POLICY } from "../../src/lib/request-execution-budget";
import { isAutomaticReplayBlocked, isNonReplayableResponse, markResponseNonReplayable, requireClientReplayVeto } from "../../src/lib/upstream-retry";
import { providerFetch } from "../../src/server/responses/provider-fetch";
import { withSendAdmissionScope, TurnReplaySealedError } from "../../src/server/responses/send-admission";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

function scan(chunks: string[]): boolean {
  let vetoed = false;
  const scanner = createReplayVetoScanner(() => { vetoed = true; });
  const encoder = new TextEncoder();
  for (const chunk of chunks) scanner.push(encoder.encode(chunk));
  scanner.end();
  return vetoed;
}

describe("replay veto scanner", () => {
  test("finds a body veto on an SSE terminal split across chunks and CRLF lines", () => {
    const event = JSON.stringify({ type: "response.completed", response: { status: "completed", output: [], error: { retryable: false } } });
    const frame = "event: response.completed\r\ndata: " + event + "\r\n\r\n";
    expect(scan([frame.slice(0, 17), frame.slice(17, 40), frame.slice(40, frame.length - 1), frame.slice(-1)])).toBe(true);
  });
  test("finds a replay-refusal code in a JSON error body", () => {
    expect(scan([JSON.stringify({ error: { code: "upstream_response_refused", message: "x" } })])).toBe(true);
  });
  test("model text and echoed request data never count", () => {
    const delta = { type: "response.output_text.delta", delta: "set \"retryable\": false and upstream_reset_replay_refused" };
    const created = { type: "response.created", response: { status: "in_progress", metadata: { retryable: "false" }, instructions: "retryable: false" } };
    expect(scan(["data: " + JSON.stringify(created) + "\n\n", "data: " + JSON.stringify(delta) + "\n\n", "data: [DONE]\n\n"])).toBe(false);
    expect(scan([JSON.stringify({ output: [{ type: "message", content: [{ type: "output_text", text: "{\"retryable\": false}" }] }] })])).toBe(false);
  });
  test("a clean answer without a veto stays clean", () => {
    expect(scan(["data: " + JSON.stringify({ type: "response.failed", response: { error: { code: "rate_limit_exceeded" } } }) + "\n\n"])).toBe(false);
  });
});

describe("turn replay state", () => {
  test("derived budgets share the root request's state and a seal refuses every resend class", () => {
    const root = createRequestExecutionBudget({ ...CODEX_TEXT_GUARDED_BUDGET_POLICY });
    const child = deriveRequestExecutionBudget(root, { ...CODEX_TEXT_GUARDED_BUDGET_POLICY });
    expect(turnReplayStateOf(child)).toBe(turnReplayStateOf(root));
    runInTurnReplayScope(turnReplayStateOf(root), () => markResponseNonReplayable(new Response("x")));
    expect(turnReplayRefusal(turnReplayStateOf(root))).toBe("non-replayable");
    for (const sendClass of ["initial", "transient", "auth-recovery", "repair", "account-failover", "combo-failover"] as const) {
      expect(child.reserveDispatch({ sendClass, targetKey: "t" })).toEqual({ allowed: false, reason: "not-replay-safe" });
    }
    expect(child.claimAmbiguousResend?.(1)).toBe(false);
    expect(child.reserveDispatch({ sendClass: "auxiliary", targetKey: "aux" }).allowed).toBe(true);
  });

  test("a separate logical request keeps its own state", () => {
    const parent = createRequestExecutionBudget();
    runInTurnReplayScope(turnReplayStateOf(parent), () => {
      markResponseNonReplayable(new Response("x"));
      const nested = createRequestExecutionBudget(undefined, undefined, undefined, adoptIngressTurnReplayState());
      expect(turnReplayRefusal(turnReplayStateOf(nested))).toBeUndefined();
    });
  });

  test("an ingress scope is adopted by the first budget only", () => {
    runInTurnReplayIngress(() => {
      const first = adoptIngressTurnReplayState();
      expect(first).toBe(currentTurnReplayState()!);
      expect(adoptIngressTurnReplayState()).not.toBe(first);
    });
  });

  test("a helper request's refusal never seals the turn, and a sealed turn blocks a clean response", () => {
    const state = createTurnReplayState();
    runInTurnReplayScope(state, () => {
      runOutsideTurnReplay(() => requireClientReplayVeto(new Response("sidecar", { status: 429 })));
      expect(turnReplayRefusal()).toBeUndefined();
      expect(isAutomaticReplayBlocked(new Response("clean"))).toBe(false);
      markResponseNonReplayable(new Response("turn"));
      expect(isAutomaticReplayBlocked(new Response("clean"))).toBe(true);
    });
  });
});

describe("receipt", () => {
  test("a header veto seals at receipt and the tap keeps the Response identity and markers", async () => {
    const state = createTurnReplayState();
    const response = new Response("data: {}\n\n", { headers: { "x-should-retry": "false", "content-type": "text/event-stream" } });
    markResponseNonReplayable(response);
    expect(observeTurnReplayReceipt(response, state)).toBe(response);
    expect(state.seal).toBe("header-veto");
    expect(isNonReplayableResponse(response)).toBe(true);
    expect(await response.text()).toBe("data: {}\n\n");
  });

  test("the body tap seals before the consumer sees the vetoed event, through clone and text", async () => {
    const state = createTurnReplayState();
    const body = "data: " + JSON.stringify({ type: "response.completed", response: { status: "completed", output: [], retryable: false } }) + "\n\n";
    const response = observeTurnReplayReceipt(new Response(body, { headers: { "content-type": "text/event-stream" } }), state);
    const copy = response.clone();
    expect(state.seal).toBeUndefined();
    expect(await copy.text()).toBe(body);
    expect(state.seal).toBe("body-veto");
    expect(await response.text()).toBe(body);
  });
});

describe("physical backstop", () => {
  test("a sealed turn's send never leaves, even from a site that asks no gate", async () => {
    let sends = 0;
    globalThis.fetch = (async () => { sends += 1; return new Response("{}"); }) as unknown as typeof fetch;
    const send = providerFetch({ adapter: "openai-responses", baseUrl: "https://backstop.example.test/v1", proxy: "direct" } as never);
    const state = createTurnReplayState();
    await runInTurnReplayScope(state, async () => {
      await send("https://backstop.example.test/v1/responses", { method: "POST", body: "{}" });
      expect(sends).toBe(1);
      markResponseNonReplayable(new Response("vetoed"));
      await expect(send("https://backstop.example.test/v1/responses", { method: "POST", body: "{}" })).rejects.toBeInstanceOf(TurnReplaySealedError);
      const answered = await withSendAdmissionScope(() => send("https://backstop.example.test/v1/responses", { method: "POST", body: "{}" }));
      expect({ status: answered.status, retry: answered.headers.get("x-should-retry") }).toEqual({ status: 429, retry: "false" });
      // A safe read is not the turn.
      await send("https://backstop.example.test/v1/models", { method: "GET" });
    });
    expect(sends).toBe(2);
  });
});


describe("prepaid permits", () => {
  test("a prepaid initial or hop permit is refused once the turn is sealed, and handed out before", () => {
    for (const sealed of [false, true]) {
      const root = createRequestExecutionBudget({ ...CODEX_TEXT_GUARDED_BUDGET_POLICY });
      const decision = root.reserveDispatch({ sendClass: "combo-failover", targetKey: "hop" });
      if (!decision.allowed) throw new Error("fixture permit");
      const permit = decision.permit;
      const view = adapterDispatchBudgetView(root, { claimInitialPermit: () => permit, claimHopPermit: () => permit });
      if (sealed) runInTurnReplayScope(turnReplayStateOf(root), () => markResponseNonReplayable(new Response("vetoed")));
      const answer = view.reserveDispatch({ sendClass: "initial", targetKey: "hop" });
      expect(answer.allowed).toBe(!sealed);
      if (sealed) expect(answer).toEqual({ allowed: false, reason: "not-replay-safe" });
    }
  });
});

