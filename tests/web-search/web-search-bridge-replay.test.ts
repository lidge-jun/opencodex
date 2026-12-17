/**
 * #4587: the bridge shows the CALLER a hosted web_search_call cell for a search it ran
 * proxy-side. The caller replays that cell on the next turn, so the destination — which never
 * produced a web_search_call — saw an unknown item type carrying a query and no result, and
 * usually just searched again.
 *
 * These pin the repair and, just as importantly, its refusals: a miss must leave the replayed
 * item alone rather than re-running the search or inventing a result.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  createPassthroughWebSearchBridgeStream,
  type PassthroughWebSearchBridgePlan,
} from "../../src/web-search/passthrough-bridge";
import { restoreBridgedWebSearchCalls } from "../../src/adapters/openai-responses/tool-output-recovery";
import {
  bridgeSearchReplayScope,
  clearBridgeSearchReplayCacheForTests,
  rememberBridgeSearchReplay,
} from "../../src/responses/bridge-search-replay-cache";
import { createResponsesPassthroughAdapter as createResponsesPassthroughAdapterProduction } from "../../src/adapters/openai-responses";
import { withTestTranslatorBudget } from "../helpers/translator-budget";
import type { OcxProviderConfig, OcxReasoningReplayScopeRef } from "../../src/types";

const createResponsesPassthroughAdapter = (...args: Parameters<typeof createResponsesPassthroughAdapterProduction>) =>
  withTestTranslatorBudget(createResponsesPassthroughAdapterProduction(...args));

const GATEWAY_BASE_URL = "https://gateway.internal/v1";
const OTHER_BASE_URL = "https://other-gateway.internal/v1";

function replayScope(overrides: Partial<OcxReasoningReplayScopeRef["current"]> = {}): OcxReasoningReplayScopeRef {
  return {
    clientPrincipalId: "principal-a",
    clientThreadId: "thread-a",
    current: {
      providerName: "bridge-a",
      providerDestinationIdentity: overrides.providerDestinationIdentity ?? GATEWAY_BASE_URL,
      adapterName: "openai-responses",
      modelId: "glm-4.7",
      credentialIdentity: "key-a",
      ...overrides,
    },
  };
}

function frame(type: string, payload: Record<string, unknown>): string {
  return "event: " + type + "\ndata: " + JSON.stringify({ type, ...payload });
}

function sseBody(...blocks: string[]): string {
  return blocks.concat("data: [DONE]").join("\n\n") + "\n\n";
}

function streamFromText(text: string): ReadableStream<Uint8Array> {
  const chunk = new TextEncoder().encode(text);
  let sent = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) {
        controller.close();
        return;
      }
      sent = true;
      controller.enqueue(chunk);
    },
  });
}

function clientEvents(body: string): Record<string, unknown>[] {
  return body
    .split(/\r?\n/)
    .filter(line => line.startsWith("data:"))
    .map(line => line.slice(5).trim())
    .filter(payload => payload.length > 0 && payload !== "[DONE]")
    .map(payload => JSON.parse(payload) as Record<string, unknown>);
}

const plan: PassthroughWebSearchBridgePlan = {
  backend: "ollama",
  endpoint: "https://ollama.com/api/web_search",
  maxSearches: 3,
  timeoutMs: 60_000,
};

const searchCall = {
  type: "function_call",
  id: "fc_1",
  call_id: "call_1",
  name: "web_search",
  arguments: "{\"query\":\"opencodex release\"}",
};

const clientCall = {
  type: "function_call",
  id: "fc_2",
  call_id: "call_2",
  name: "exec",
  arguments: "{\"cmd\":\"ls\"}",
};

/** The reported shape: one bridged search and one client-executed call on the same leg. */
const mixedLeg = sseBody(
  frame("response.output_item.added", { output_index: 0, item: { ...searchCall, arguments: "" } }),
  frame("response.output_item.done", { output_index: 0, item: searchCall }),
  frame("response.output_item.added", { output_index: 1, item: { ...clientCall, arguments: "" } }),
  frame("response.output_item.done", { output_index: 1, item: clientCall }),
  frame("response.completed", {
    response: { id: "resp_1", status: "completed", output: [searchCall, clientCall] },
  }),
);

const initialBody = JSON.stringify({
  model: "glm-4.7",
  stream: true,
  input: [{ role: "user", content: [{ type: "input_text", text: "what is the latest release?" }] }],
  tools: [{ type: "web_search" }],
});

/**
 * Run one mixed leg through the real bridge stream and return the hosted cell id the client
 * would store. Reading the id off the emitted stream, rather than asserting a literal, is what
 * proves the memo is keyed on the same id the caller actually replays.
 */
async function runBridgedMixedLeg(baseUrl: string, result = "opencodex 2.50.0 shipped"): Promise<string> {
  const stream = createPassthroughWebSearchBridgeStream({
    plan,
    firstLeg: streamFromText(mixedLeg),
    requestBody: initialBody,
    send: async () => {
      throw new Error("a mixed leg must not send a continuation");
    },
    execute: async () => ({ text: result, sources: [{ url: "https://example.test/rel", title: "Releases" }] }),
    destinationScope: bridgeSearchReplayScope(replayScope({ providerDestinationIdentity: baseUrl })),
  });
  const body = await new Response(stream).text();
  const added = clientEvents(body).find(event =>
    event.type === "response.output_item.added"
    && (event.item as { type?: string } | undefined)?.type === "web_search_call");
  const cellId = (added?.item as { id?: string } | undefined)?.id;
  expect(typeof cellId).toBe("string");
  return cellId as string;
}

/** The next turn as the caller sends it: the hosted cell, then the client's own tool result. */
function nextTurnBody(cellId: string): Record<string, unknown> {
  return {
    model: "glm-4.7",
    // Codex declares hosted search on every turn; without it the cell is projected to a note (#7250).
    tools: [{ type: "web_search" }],
    input: [
      { role: "user", content: [{ type: "input_text", text: "what is the latest release?" }] },
      {
        type: "web_search_call",
        id: cellId,
        status: "completed",
        action: { type: "search", query: "opencodex release", queries: ["opencodex release"] },
      },
      { type: "function_call", id: "fc_2", call_id: "call_2", name: "exec", arguments: "{}" },
      { type: "function_call_output", call_id: "call_2", output: "ok" },
    ],
  };
}

afterEach(() => {
  clearBridgeSearchReplayCacheForTests();
});

describe("bridged web_search replay to the destination", () => {
  test("the next turn carries the destination's own call and the executed result", async () => {
    const cellId = await runBridgedMixedLeg(GATEWAY_BASE_URL);

    const restored = restoreBridgedWebSearchCalls(
      nextTurnBody(cellId),
      bridgeSearchReplayScope(replayScope()),
    ) as { input: Record<string, unknown>[] };

    // The item type the destination never produced is gone, replaced in place by the exchange
    // it actually had: its own call, immediately followed by the result the proxy executed.
    expect(restored.input.some(item => item.type === "web_search_call")).toBe(false);
    const call = restored.input[1];
    const output = restored.input[2];
    expect(call).toEqual({
      type: "function_call",
      id: "fc_1",
      call_id: "call_1",
      name: "web_search",
      arguments: "{\"query\":\"opencodex release\"}",
    });
    expect(output).toEqual({
      type: "function_call_output",
      call_id: "call_1",
      output: "opencodex 2.50.0 shipped",
    });
    // The client's own call and result are untouched and still adjacent.
    expect(restored.input[3]).toEqual({ type: "function_call", id: "fc_2", call_id: "call_2", name: "exec", arguments: "{}" });
    expect(restored.input[4]).toEqual({ type: "function_call_output", call_id: "call_2", output: "ok" });
  });

  test("an executor failure replays as the same tool result the destination would have seen", async () => {
    const stream = createPassthroughWebSearchBridgeStream({
      plan,
      firstLeg: streamFromText(mixedLeg),
      requestBody: initialBody,
      send: async () => {
        throw new Error("a mixed leg must not send a continuation");
      },
      execute: async () => ({ text: "", sources: [], error: "backend refused" }),
      destinationScope: bridgeSearchReplayScope(replayScope()),
    });
    const body = await new Response(stream).text();
    const added = clientEvents(body).find(event =>
      event.type === "response.output_item.added"
      && (event.item as { type?: string } | undefined)?.type === "web_search_call");
    const cellId = (added?.item as { id?: string }).id as string;

    const restored = restoreBridgedWebSearchCalls(
      nextTurnBody(cellId),
      bridgeSearchReplayScope(replayScope()),
    ) as { input: Record<string, unknown>[] };
    expect(restored.input[2]).toEqual({
      type: "function_call_output",
      call_id: "call_1",
      output: "Web search failed: backend refused",
    });
  });

  test("a cell this proxy never executed is left exactly as the caller sent it", () => {
    const body = nextTurnBody("ws_never-recorded");
    const restored = restoreBridgedWebSearchCalls(body, bridgeSearchReplayScope(replayScope()));
    // Same reference: a miss allocates nothing and invents nothing.
    expect(restored).toBe(body);
  });

  test("a search recorded for one destination is not replayed into another", async () => {
    const cellId = await runBridgedMixedLeg(GATEWAY_BASE_URL);
    const body = nextTurnBody(cellId);
    expect(restoreBridgedWebSearchCalls(body, bridgeSearchReplayScope(replayScope({ providerDestinationIdentity: OTHER_BASE_URL })))).toBe(body);
  });

  test("a cell cannot cross any conversation or serving-identity boundary", async () => {
    const cellId = await runBridgedMixedLeg(GATEWAY_BASE_URL);
    const body = nextTurnBody(cellId);
    const mismatchedScopes: OcxReasoningReplayScopeRef[] = [
      { ...replayScope(), clientPrincipalId: "principal-b" },
      { ...replayScope(), clientThreadId: "thread-b" },
      replayScope({ providerName: "bridge-b" }),
      replayScope({ adapterName: "other-adapter" }),
      replayScope({ modelId: "other-model" }),
      replayScope({ credentialIdentity: "key-b" }),
    ];
    for (const scope of mismatchedScopes) {
      expect(restoreBridgedWebSearchCalls(body, bridgeSearchReplayScope(scope))).toBe(body);
    }
    expect(bridgeSearchReplayScope(undefined)).toBeUndefined();
    expect(bridgeSearchReplayScope({ clientThreadId: "thread-a" })).toBeUndefined();
    expect(bridgeSearchReplayScope({ clientPrincipalId: "principal-a", clientThreadId: "thread-a" })).toBeUndefined();
    // A bound serving identity is not enough on its own: without a caller principal there is no
    // owner, so the recorded cell above must stay unreachable and no new cell can be recorded.
    const unowned: OcxReasoningReplayScopeRef = { clientThreadId: "thread-a", current: replayScope().current };
    expect(bridgeSearchReplayScope(unowned)).toBeUndefined();
    expect(restoreBridgedWebSearchCalls(body, bridgeSearchReplayScope(unowned))).toBe(body);
  });

  test("an expired entry behaves exactly like a miss", async () => {
    let clockMs = 1_000;
    clearBridgeSearchReplayCacheForTests(() => clockMs);
    const cellId = await runBridgedMixedLeg(GATEWAY_BASE_URL);
    const body = nextTurnBody(cellId);
    // Still inside the TTL.
    expect(restoreBridgedWebSearchCalls(body, bridgeSearchReplayScope(replayScope()))).not.toBe(body);
    clockMs += 61 * 60 * 1000;
    expect(restoreBridgedWebSearchCalls(body, bridgeSearchReplayScope(replayScope()))).toBe(body);
  });

  test("a call id the body already carries is never duplicated", () => {
    const scope = bridgeSearchReplayScope(replayScope());
    rememberBridgeSearchReplay(scope, "ws_dup", {
      callId: "call_2",
      name: "web_search",
      argumentsText: "{}",
      output: "result",
    });
    const body = nextTurnBody("ws_dup");
    expect(restoreBridgedWebSearchCalls(body, scope)).toBe(body);
  });

  test("an unbridged provider is never given a scope to restore from", () => {
    const scope = bridgeSearchReplayScope(replayScope());
    rememberBridgeSearchReplay(scope, "ws_unbridged", {
      callId: "call_1",
      name: "web_search",
      argumentsText: "{}",
      output: "result",
    });
    const body = nextTurnBody("ws_unbridged");
    expect(restoreBridgedWebSearchCalls(body, undefined)).toBe(body);
  });
});

describe("the Responses passthrough adapter", () => {
  function providerFixture(bridged: boolean): OcxProviderConfig {
    return {
      adapter: "openai-responses",
      baseUrl: GATEWAY_BASE_URL,
      authMode: "key",
      apiKey: "fixture-key",
      ...(bridged ? { webSearchBridge: { enabled: true, backend: "ollama" } } : {}),
    } as OcxProviderConfig;
  }

  function outboundInput(provider: OcxProviderConfig, cellId: string, compact = false, routedSearch = false): Record<string, unknown>[] {
    const request = createResponsesPassthroughAdapter(provider).buildRequest({
      modelId: "glm-4.7",
      context: { messages: [] },
      stream: true,
      options: {},
      _rawBody: nextTurnBody(cellId),
      _compactionRequest: compact,
      _reasoningReplayScope: replayScope(),
      _restoreRoutedSearchHistory: routedSearch,
    }, { headers: new Headers() });
    return (JSON.parse(request.body) as { input: Record<string, unknown>[] }).input;
  }

  test("restores the pair on the wire for a bridged provider", async () => {
    const cellId = await runBridgedMixedLeg(GATEWAY_BASE_URL);
    const input = outboundInput(providerFixture(true), cellId);
    expect(input.some(item => item.type === "web_search_call")).toBe(false);
    expect(input[1]).toMatchObject({ type: "function_call", call_id: "call_1", name: "web_search" });
    expect(input[2]).toMatchObject({ type: "function_call_output", call_id: "call_1", output: "opencodex 2.50.0 shipped" });
  });

  test("a routed sidecar restores the previous search result without a per-provider bridge", async () => {
    const cellId = await runBridgedMixedLeg(GATEWAY_BASE_URL);
    const input = outboundInput(providerFixture(false), cellId, false, true);
    expect(input.some(item => item.type === "web_search_call")).toBe(false);
    expect(input[1]).toMatchObject({ type: "function_call", call_id: "call_1", name: "web_search" });
    expect(input[2]).toMatchObject({ type: "function_call_output", call_id: "call_1", output: "opencodex 2.50.0 shipped" });
  });

  test("routed history restoration does not grant a forwarded provider access", async () => {
    const cellId = await runBridgedMixedLeg(GATEWAY_BASE_URL);
    const input = outboundInput({ ...providerFixture(false), authMode: "forward" }, cellId, false, true);
    expect(input.some(item => item.type === "web_search_call" && item.id === cellId)).toBe(true);
  });

  test("portable compaction keeps bridge-restored results instead of replacing them with metadata", async () => {
    const cellId = await runBridgedMixedLeg(GATEWAY_BASE_URL);
    const input = outboundInput(providerFixture(true), cellId, true);
    expect(input.some(item => item.type === "web_search_call")).toBe(false);
    expect(input[1]).toMatchObject({ type: "function_call", call_id: "call_1", name: "web_search" });
    expect(input[2]).toMatchObject({ type: "function_call_output", call_id: "call_1", output: "opencodex 2.50.0 shipped" });
    expect(JSON.stringify(input)).not.toContain("Historical hosted web search metadata");
  });

  test("leaves the hosted cell alone when the provider has not opted in", async () => {
    const cellId = await runBridgedMixedLeg(GATEWAY_BASE_URL);
    const input = outboundInput(providerFixture(false), cellId);
    expect(input.some(item => item.type === "web_search_call" && item.id === cellId)).toBe(true);
    expect(input.some(item => item.call_id === "call_1")).toBe(false);
  });
});
