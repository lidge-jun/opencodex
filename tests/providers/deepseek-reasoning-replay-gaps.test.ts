import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createOpenAIChatAdapter } from "../../src/adapters/openai-chat";
import { buildResponseJSON } from "../../src/bridge";
import { parseRequest } from "../../src/responses/parser";
import { encodeReasoningEnvelope } from "../../src/responses/reasoning-envelope";
import {
  clearReasoningReplayCacheForTests,
  peekReasoningForCall as peekReasoningForCallRaw,
  rememberReasoningForCall as rememberReasoningForCallRaw,
} from "../../src/responses/reasoning-replay-cache";
import { routeModel } from "../../src/router";
import type {
  AdapterEvent,
  OcxConfig,
  OcxParsedRequest,
  OcxReasoningReplayScopeRef,
} from "../../src/types";
import { createReasoningReplayBudget } from "../../src/adapters/openai-chat/reasoning-replay";
import { jsonStringPartsUtf8Bytes } from "../../src/lib/json-byte-size";

const MODEL = "opencode-go/deepseek-v4-flash";
const REASONING = "I need to inspect files before answering.";
const PRINCIPAL = "principal-deepseek-replay-fixture";
function replayScope(
  clientThreadId = "test-thread",
  overrides: Partial<NonNullable<OcxReasoningReplayScopeRef["current"]>> = {},
  clientPrincipalId?: string,
): OcxReasoningReplayScopeRef {
  return {
    clientThreadId,
    ...(clientPrincipalId ? { clientPrincipalId } : {}),
    current: {
      providerName: "opencode-go",
      providerDestinationIdentity: "destination:opencode-zen-go",
      adapterName: "openai-chat",
      modelId: "deepseek-v4-flash",
      credentialIdentity: "key:test",
      ...overrides,
    },
  };
}
const REPLAY_SCOPE = replayScope("test-thread", {}, PRINCIPAL);
const rememberReasoningForCall = (callId: string, text: string, scope = REPLAY_SCOPE) =>
  rememberReasoningForCallRaw(callId, text, scope);
const peekReasoningForCall = (callId: string, scope = REPLAY_SCOPE): string | undefined =>
  peekReasoningForCallRaw(callId, scope);

function configFor(): OcxConfig {
  return {
    port: 10100,
    defaultProvider: "opencode-go",
    providers: {
      "opencode-go": {
        adapter: "openai-chat",
        baseUrl: "https://opencode.ai/zen/go/v1",
        apiKey: "key",
        models: ["deepseek-v4-flash"],
      },
    },
  };
}

function wireFor(
  input: unknown[],
  scope: OcxReasoningReplayScopeRef | null = replayScope(),
): { messages: Array<Record<string, unknown>> } {
  const parsed = parseRequest({ model: MODEL, input, stream: true });
  if (scope !== null) {
    parsed._clientThreadId = scope.clientThreadId;
    parsed._reasoningReplayScope = scope;
  }
  const route = routeModel(configFor(), parsed.modelId);
  parsed.modelId = route.modelId;
  const req = createOpenAIChatAdapter(route.provider).buildRequest(parsed as OcxParsedRequest);
  return JSON.parse(req.body as string) as { messages: Array<Record<string, unknown>> };
}

const userMessage = () => ({
  type: "message",
  role: "user",
  content: [{ type: "input_text", text: "inspect the repo" }],
});

const reasoningItem = () => ({
  type: "reasoning",
  id: "rs_1",
  summary: [],
  content: [{ type: "reasoning_text", text: REASONING }],
});

const functionCallItem = () => ({
  type: "function_call",
  id: "fc_1",
  call_id: "call_1",
  name: "read_file",
  arguments: '{"path":"README.md"}',
});

const functionCallOutputItem = () => ({
  type: "function_call_output",
  call_id: "call_1",
  output: "contents",
});

function toolCallAssistant(messages: Array<Record<string, unknown>>): Record<string, unknown> | undefined {
  return messages.find(m => m.role === "assistant" && Array.isArray(m.tool_calls));
}

beforeEach(() => clearReasoningReplayCacheForTests());
afterEach(() => clearReasoningReplayCacheForTests());

describe("issue #950 — tool-call reasoning replay invariant (openai-chat wire)", () => {
  test("CONTROL: canonical full-history tool round keeps reasoning_content", () => {
    const { messages } = wireFor([userMessage(), reasoningItem(), functionCallItem(), functionCallOutputItem()]);
    const assistant = toolCallAssistant(messages);
    expect(assistant).toBeDefined();
    expect(assistant!["reasoning_content"]).toBe(REASONING);
  });

  test("GAP F (issue #5421): signed thinking-only turn without tools gets a placeholder", () => {
    const { messages } = wireFor([
      {
        type: "reasoning",
        id: "rs_empty",
        summary: [],
        encrypted_content: encodeReasoningEnvelope({ sig: "opaque-signature" }),
      },
      {
        type: "agent_message",
        author: "parent",
        recipient: "child",
        content: [{ type: "input_text", text: "return OK" }],
      },
    ]);

    const assistantIndex = messages.findIndex(message => message.role === "assistant");
    const taskIndex = messages.findIndex(message => message.role === "user" && message.content === "return OK");
    expect(assistantIndex).toBeGreaterThanOrEqual(0);
    expect(assistantIndex).toBeLessThan(taskIndex);
    expect(messages[assistantIndex]!["reasoning_content"]).toBe(" ");
    expect(messages[assistantIndex]!.content).toBe("");
  });

  test("GAP A: reasoning item arriving AFTER its function_call is attached to its turn", () => {
    const { messages } = wireFor([userMessage(), functionCallItem(), reasoningItem(), functionCallOutputItem()]);
    const assistant = toolCallAssistant(messages);
    expect(assistant).toBeDefined();
    expect(assistant!["reasoning_content"]).toBe(REASONING);
  });

  test("GAP B: tool round surviving compaction without its reasoning sibling is re-attached from the replay cache", () => {
    // Mid-turn/remote compaction drops all Reasoning items while the open tool
    // round (function_call + output) can survive in the in-flight input. The
    // bridge recorded the reasoning under the call id on the original turn.
    rememberReasoningForCall("call_1", REASONING);
    const { messages } = wireFor([
      userMessage(),
      { type: "compaction", encrypted_content: "ocx1:c3VtbWFyeQ==" },
      functionCallItem(),
      functionCallOutputItem(),
    ], REPLAY_SCOPE);
    const assistant = toolCallAssistant(messages);
    expect(assistant).toBeDefined();
    expect(assistant!["reasoning_content"]).toBe(REASONING);
  });

  test("GAP C: orphan tool result (lost assistant turn) is repaired WITH the recorded reasoning", () => {
    // When previous_response_id expansion misses or history loses the assistant
    // turn, the adapter's orphan repair synthesizes an assistant tool_call; it
    // must carry the reasoning recorded for that call id — and keep carrying it
    // on a retry of the same continuation (peek is non-destructive).
    rememberReasoningForCall("call_1", REASONING);
    const first = toolCallAssistant(wireFor([userMessage(), functionCallOutputItem()], REPLAY_SCOPE).messages);
    const retry = toolCallAssistant(wireFor([userMessage(), functionCallOutputItem()], REPLAY_SCOPE).messages);
    expect(first).toBeDefined();
    expect(first!["reasoning_content"]).toBe(REASONING);
    expect(retry).toBeDefined();
    expect(retry!["reasoning_content"]).toBe(REASONING);
    const shared = "x".repeat(1024 * 1024);
    const outputs = Array.from({ length: 8 }, (_, i) => {
      rememberReasoningForCall("call_" + i, shared);
      return { ...functionCallOutputItem(), call_id: "call_" + i };
    });
    const wire = wireFor([userMessage(), { ...functionCallItem(), call_id: "call_0" }, ...outputs], REPLAY_SCOPE);
    const replay = wire.messages.filter(m => m.role === "assistant").map(m => m.reasoning_content);
    expect(replay).toEqual([shared, shared, shared, shared, " ", " ", " ", " "]);
  });

  test("cross-request replay isolates threads and rejects an unscoped producer/consumer pair", () => {
    const threadA = replayScope("thread-a", {}, PRINCIPAL);
    const threadB = replayScope("thread-b", {}, PRINCIPAL);
    rememberReasoningForCallRaw("call_1", "thread alpha reasoning", threadA);
    rememberReasoningForCallRaw("call_1", "thread beta reasoning", threadB);
    const unscopedProducer: AdapterEvent[] = [
      { type: "reasoning_raw_delta", text: "unrelated private reasoning" },
      { type: "tool_call_start", id: "call_1", name: "read_file" },
      { type: "tool_call_delta", arguments: "{}" },
      { type: "tool_call_end" },
      { type: "done" },
    ];
    buildResponseJSON(unscopedProducer, "routed/model", {});
    const input = [
      userMessage(),
      { type: "compaction", encrypted_content: "ocx1:c3VtbWFyeQ==" },
      functionCallItem(),
      functionCallOutputItem(),
    ];
    const alpha = toolCallAssistant(wireFor(input, threadA).messages);
    const beta = toolCallAssistant(wireFor(input, threadB).messages);
    const unscoped = toolCallAssistant(wireFor(input, null).messages);
    const keyless = toolCallAssistant(wireFor(input, replayScope("thread-a")).messages);
    expect(alpha?.reasoning_content).toBe("thread alpha reasoning");
    expect(beta?.reasoning_content).toBe("thread beta reasoning");
    expect(unscoped?.reasoning_content).toBe(" ");
    expect(keyless?.reasoning_content).toBe(" ");
  });

  test("GAP D (issue #1193): replay cache MISS on the main assistant path injects a placeholder", () => {
    const { messages } = wireFor([
      userMessage(),
      { type: "compaction", encrypted_content: "ocx1:c3VtbWFyeQ==" },
      functionCallItem(),
      functionCallOutputItem(),
    ]);
    const assistant = toolCallAssistant(messages);
    expect(assistant).toBeDefined();
    expect(assistant!["reasoning_content"]).toBe(" ");
  });

  test("GAP E (issue #1193): replay cache MISS on the orphan-repair path injects a placeholder", () => {
    const { messages } = wireFor([userMessage(), functionCallOutputItem()]);
    const assistant = toolCallAssistant(messages);
    expect(assistant).toBeDefined();
    expect(assistant!["reasoning_content"]).toBe(" ");
  });

  function customOrphan(requiresReasoningPlaceholderModels?: string[]) {
    const parsed = parseRequest({ model: "custom-chat/plain-model", input: [userMessage(), functionCallOutputItem()], stream: true });
    const route = routeModel({
      port: 10100,
      defaultProvider: "custom-chat",
      providers: { "custom-chat": {
        adapter: "openai-chat", baseUrl: "https://example.invalid/v1", apiKey: "key", models: ["plain-model"],
        requiresReasoningPlaceholderModels,
      } },
    }, parsed.modelId);
    parsed.modelId = route.modelId;
    const req = createOpenAIChatAdapter(route.provider).buildRequest(parsed as OcxParsedRequest);
    return toolCallAssistant(JSON.parse(req.body as string).messages);
  }

  test("negative control: models outside preserveReasoningContentModels never get a placeholder", () => {
    const assistant = customOrphan();
    expect(assistant).toBeDefined();
    expect(assistant!["reasoning_content"]).toBeUndefined();
  });

  test("P2 guard: preserve-listed providers with toggleable thinking opt out of the placeholder (MiniMax)", () => {
    const minimaxWire = (input: unknown[], clientPrincipalId?: string) => {
      const parsed = parseRequest({ model: "minimax/MiniMax-M3", input, stream: true });
      const minimaxReplayScope = replayScope("test-thread-minimax", {
        providerName: "minimax",
        providerDestinationIdentity: "destination:minimax",
        modelId: "MiniMax-M3",
      }, clientPrincipalId);
      parsed._clientThreadId = minimaxReplayScope.clientThreadId;
      parsed._reasoningReplayScope = minimaxReplayScope;
      const config: OcxConfig = {
        port: 10100,
        defaultProvider: "minimax",
        providers: {
          minimax: {
            adapter: "openai-chat",
            baseUrl: "https://api.minimax.io/v1",
            apiKey: "key",
          },
        },
      };
      const route = routeModel(config, parsed.modelId);
      parsed.modelId = route.modelId;
      const req = createOpenAIChatAdapter(route.provider).buildRequest(parsed as OcxParsedRequest);
      return {
        wire: JSON.parse(req.body as string) as { messages: Array<Record<string, unknown>> },
        replayScope: minimaxReplayScope,
      };
    };
    // Cache miss on the orphan-repair path: no fabricated placeholder.
    const missResult = minimaxWire([userMessage(), functionCallOutputItem()]);
    const miss = toolCallAssistant(missResult.wire.messages);
    expect(miss).toBeDefined();
    expect(miss!["reasoning_content"]).toBeUndefined();
    // Signed thinking without plaintext also stays omitted for an explicit
    // placeholder opt-out, even though the parser preserves the thinking turn.
    const thinkingOnly = minimaxWire([
      {
        type: "reasoning",
        id: "rs_minimax_empty",
        summary: [],
        encrypted_content: encodeReasoningEnvelope({ sig: "opaque-signature" }),
      },
      {
        type: "agent_message",
        author: "parent",
        recipient: "child",
        content: [{ type: "input_text", text: "return OK" }],
      },
    ]).wire.messages;
    expect(thinkingOnly.some(message => message.role === "assistant")).toBeFalse();
    // Cache hit on the same path: the recorded reasoning still replays.
    rememberReasoningForCall("call_1", REASONING, { ...missResult.replayScope, clientPrincipalId: PRINCIPAL });
    const hit = toolCallAssistant(minimaxWire([userMessage(), functionCallOutputItem()], PRINCIPAL).wire.messages);
    expect(hit).toBeDefined();
    expect(hit!["reasoning_content"]).toBeUndefined();
    expect(hit!["reasoning_details"]).toEqual([
      {
        type: "reasoning.text",
        id: "reasoning-text-1",
        format: "MiniMax-response-v1",
        index: 0,
        text: REASONING,
      },
    ]);
  });

  test("P2 guard: a requires-only custom model never gets a placeholder on the orphan path", () => {
    const assistant = customOrphan(["plain-model"]);
    expect(assistant).toBeDefined();
    expect(assistant!["reasoning_content"]).toBeUndefined();
  });

  test("documented non-bug: opaque encrypted-only reasoning degrades to the placeholder, not invented plaintext", () => {
    const { messages } = wireFor([
      userMessage(),
      { type: "reasoning", id: "rs_1", encrypted_content: "some-opaque-blob" },
      functionCallItem(),
      functionCallOutputItem(),
    ]);
    const assistant = toolCallAssistant(messages);
    expect(assistant).toBeDefined();
    expect(assistant!["reasoning_content"]).toBe(" ");
  });
});

describe("issue #950 — reasoning replay cache bounds", () => {
  test("recorded reasoning is readable under the same call id and does not leak across ids", () => {
    rememberReasoningForCall("call_a", "alpha reasoning");
    rememberReasoningForCall("call_b", "beta reasoning");
    expect(peekReasoningForCall("call_a")).toBe("alpha reasoning");
    expect(peekReasoningForCall("call_b")).toBe("beta reasoning");
    expect(peekReasoningForCall("call_c")).toBeUndefined();
    rememberReasoningForCall("call_a", "\ud800");
    rememberReasoningForCall("call_b", "\ufffd");
    expect(peekReasoningForCall("call_a")).toBe("\ud800");
    expect(peekReasoningForCall("call_b")).toBe("\ufffd");
  });

  test("conversation scopes isolate entries with the same call id", () => {
    const threadA = replayScope("thread-a", {}, PRINCIPAL);
    const threadB = replayScope("thread-b", {}, PRINCIPAL);
    rememberReasoningForCall("call_1", "thread alpha reasoning", threadA);
    rememberReasoningForCall("call_1", "thread beta reasoning", threadB);
    expect(peekReasoningForCall("call_1", threadA)).toBe("thread alpha reasoning");
    expect(peekReasoningForCall("call_1", threadB)).toBe("thread beta reasoning");
    expect(peekReasoningForCallRaw("call_1")).toBeUndefined();
  });

  test("unscoped entries are rejected instead of sharing a process-wide namespace", () => {
    rememberReasoningForCallRaw("call_collision", "private reasoning");
    expect(peekReasoningForCallRaw("call_collision")).toBeUndefined();
    expect(peekReasoningForCallRaw(
      "call_collision",
      "global" as unknown as OcxReasoningReplayScopeRef,
    )).toBeUndefined();
  });

  test("entries expire after the TTL", () => {
    let clock = 1_000;
    clearReasoningReplayCacheForTests(() => clock);
    rememberReasoningForCall("call_ttl", "stale reasoning");
    rememberReasoningForCall("idle", "idle");
    for (let i = 1; i < 12; i++) {
      clock += 30 * 60 * 1000;
      expect(peekReasoningForCall("call_ttl")).toBe("stale reasoning");
      if (i === 2) expect(peekReasoningForCall("idle")).toBeUndefined();
    }
    clock += 30 * 60 * 1000;
    expect(peekReasoningForCall("call_ttl")).toBeUndefined();
  });

  test("expired entries are swept on the next remember without a peek", () => {
    let clock = 1_000;
    clearReasoningReplayCacheForTests(() => clock);
    rememberReasoningForCall("call_stale", "old reasoning");
    clock += 60 * 60 * 1000 + 1;
    rememberReasoningForCall("call_fresh", "new reasoning");
    expect(peekReasoningForCall("call_stale")).toBeUndefined();
    expect(peekReasoningForCall("call_fresh")).toBe("new reasoning");
    clearReasoningReplayCacheForTests();
  });

  test("older entries are evicted when the entry cap is exceeded", () => {
    clearReasoningReplayCacheForTests(() => 1000);
    const shared = "p".repeat(4 * 1024 * 1024);
    for (let i = 0; i < 512; i++) rememberReasoningForCall(`call_${i}`, shared);
    expect(peekReasoningForCall("call_0")).toBe(shared);
    rememberReasoningForCall("call_512", shared);
    expect(peekReasoningForCall("call_1")).toBeUndefined();
    expect(peekReasoningForCall("call_0")).toBe(shared);
    expect(peekReasoningForCall("call_512")).toBe(shared);
  });

  test("shared aliases retain their byte charge until the last eviction at 4 MiB", () => {
    const chunk = "é".repeat(1024 * 1024);
    rememberReasoningForCall("first", chunk);
    rememberReasoningForCall("alias", chunk);
    rememberReasoningForCall("other", "x".repeat(2 * 1024 * 1024));
    expect(peekReasoningForCall("first")).toBe(chunk);
    rememberReasoningForCall("last", "y");
    expect(peekReasoningForCall("alias")).toBeUndefined();
    expect(peekReasoningForCall("other")).toBeUndefined();
    expect(peekReasoningForCall("first")).toBe(chunk);
    expect(peekReasoningForCall("last")).toBe("y");
  });

  test("escaped replay charges unique parts and skips repeated scans on rejected turns", () => {
    let scans = 0;
    const budget = createReasoningReplayBudget(7, (parts, limit) => {
      scans++;
      return jsonStringPartsUtf8Bytes(parts, limit);
    });
    expect(budget.take(["a", "\0"])).toBeUndefined();
    expect(budget.take(["\0", "a"])).toBeUndefined();
    expect(budget.take(["\0", "b"])).toBeUndefined();
    expect(scans).toBe(2);
    expect(budget.take(["a", "a", "\n"])).toEqual(["a", "\n"]);
    expect(budget.take(["xy"])).toEqual(["xy"]);
    expect(budget.take(["z"])).toBeUndefined();
  });

  test("empty and oversized entries are ignored", () => {
    rememberReasoningForCall("", "no id");
    rememberReasoningForCall("call_empty", "");
    expect(peekReasoningForCall("call_empty")).toBeUndefined();
    const key = "é".repeat(2048);
    rememberReasoningForCall(key, "large id");
    expect(peekReasoningForCall(key)).toBeUndefined();
    const largeScope = replayScope(key, {}, PRINCIPAL);
    rememberReasoningForCall("id", "large scope", largeScope);
    expect(peekReasoningForCall("id", largeScope)).toBeUndefined();
    const huge = "é".repeat(2 * 1024 * 1024 + 1);
    rememberReasoningForCall("call_huge", huge);
    expect(peekReasoningForCall("call_huge")).toBeUndefined();
  });
});
