import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createOpenAIChatAdapter } from "../../src/adapters/openai-chat";
import { createReasoningReplayBudget } from "../../src/adapters/openai-chat/reasoning-replay";
import { jsonStringPartsUtf8Bytes } from "../../src/lib/json-byte-size";
import { buildResponseJSON } from "../../src/bridge";
import { parseRequest } from "../../src/responses/parser";
import { encodeReasoningEnvelope } from "../../src/responses/reasoning-envelope";
import {
  clearReasoningReplayCacheForTests,
  peekReasoningForCall as peekReasoningForCallRaw,
  REASONING_REPLAY_IDLE_TTL_MS,
  REASONING_REPLAY_MAX_ENTRIES,
  REASONING_REPLAY_MAX_TOTAL_BYTES,
  REASONING_REPLAY_MAX_TTL_MS,
  rememberReasoningForCall as rememberReasoningForCallRaw,
} from "../../src/responses/reasoning-replay-cache";
import { routeModel } from "../../src/router";
import type {
  AdapterEvent,
  OcxConfig,
  OcxParsedRequest,
  OcxReasoningReplayScopeRef,
} from "../../src/types";

/**
 * Regression coverage for opencodex issue #950: OpenCode Go DeepSeek V4 Flash
 * intermittently drops `reasoning_content` on tool-call continuations and the
 * upstream rejects the request with HTTP 400 ("The `reasoning_content` in the
 * thinking mode must be passed back to the API").
 *
 * The invariant: for every assistant message that contains `tool_calls`, the
 * openai-chat adapter must serialize a non-empty `reasoning_content` when the
 * provider originally returned one for that turn.
 *
 * Each test exercises one transformation path that used to break the
 * invariant; all four were red against the pre-fix code.
 */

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
const rememberReasoningForCall = (callId: string, text: string, scope = REPLAY_SCOPE): void =>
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

describe("issue #950 — tool-call reasoning replay invariant (openai-chat wire)", () => {
  beforeEach(() => {
    clearReasoningReplayCacheForTests();
  });
  afterEach(() => {
    clearReasoningReplayCacheForTests();
  });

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
    // The replay cache is bounded (64 entries / 256 KiB / 1 h TTL) and always
    // misses on long sessions. DeepSeek thinking mode rejects ANY tool_call
    // assistant message without reasoning_content (HTTP 400), so a cache miss
    // must degrade to a minimal placeholder instead of a bare continuation.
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
    // Same invariant for the synthesized orphan tool_call: with nothing
    // recorded under the call id, repair still must not emit a bare
    // continuation a thinking-mode provider will 400 on.
    const { messages } = wireFor([userMessage(), functionCallOutputItem()]);
    const assistant = toolCallAssistant(messages);
    expect(assistant).toBeDefined();
    expect(assistant!["reasoning_content"]).toBe(" ");
  });

  test("negative control: models outside preserveReasoningContentModels never get a placeholder", () => {
    // The placeholder fallback is scoped to thinking-mode providers; other
    // models keep the previous bare-continuation behavior. Use a custom
    // provider so no registry preset seeds a preserve list.
    const parsed = parseRequest({ model: "custom-chat/plain-model", input: [userMessage(), functionCallOutputItem()], stream: true });
    const config: OcxConfig = {
      port: 10100,
      defaultProvider: "custom-chat",
      providers: {
        "custom-chat": {
          adapter: "openai-chat",
          baseUrl: "https://example.invalid/v1",
          apiKey: "key",
          models: ["plain-model"],
        },
      },
    };
    const route = routeModel(config, parsed.modelId);
    parsed.modelId = route.modelId;
    const req = createOpenAIChatAdapter(route.provider).buildRequest(parsed as OcxParsedRequest);
    const { messages } = JSON.parse(req.body as string) as { messages: Array<Record<string, unknown>> };
    const assistant = toolCallAssistant(messages);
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
    const parsed = parseRequest({ model: "custom-chat/plain-model", input: [userMessage(), functionCallOutputItem()], stream: true });
    const config: OcxConfig = {
      port: 10100,
      defaultProvider: "custom-chat",
      providers: {
        "custom-chat": {
          adapter: "openai-chat",
          baseUrl: "https://example.invalid/v1",
          apiKey: "key",
          models: ["plain-model"],
          requiresReasoningPlaceholderModels: ["plain-model"],
        },
      },
    };
    const route = routeModel(config, parsed.modelId);
    parsed.modelId = route.modelId;
    const req = createOpenAIChatAdapter(route.provider).buildRequest(parsed as OcxParsedRequest);
    const { messages } = JSON.parse(req.body as string) as { messages: Array<Record<string, unknown>> };
    const assistant = toolCallAssistant(messages);
    expect(assistant).toBeDefined();
    expect(assistant!["reasoning_content"]).toBeUndefined();
  });

  test("documented non-bug: opaque encrypted-only reasoning degrades to the placeholder, not invented plaintext", () => {
    // Native (non-ocxr1) encrypted reasoning has no readable text; the parser
    // deliberately degrades instead of inventing replayable plaintext. On a
    // thinking-mode provider the fallback now attaches the minimal placeholder
    // (issue #1193) rather than replaying anything, so the continuation stays
    // valid without fabricating reasoning text.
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
  beforeEach(() => {
    clearReasoningReplayCacheForTests();
  });
  afterEach(() => {
    clearReasoningReplayCacheForTests();
  });

  test("recorded reasoning is readable under the same call id and does not leak across ids", () => {
    rememberReasoningForCall("call_a", "alpha reasoning");
    rememberReasoningForCall("call_b", "beta reasoning");
    expect(peekReasoningForCall("call_a")).toBe("alpha reasoning");
    expect(peekReasoningForCall("call_b")).toBe("beta reasoning");
    expect(peekReasoningForCall("call_c")).toBeUndefined();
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
    rememberReasoningForCall("call_idle", "idle reasoning");
    rememberReasoningForCall("call_active", "active reasoning");

    // Touch call_active halfway through the idle window; call_idle is untouched.
    clock += REASONING_REPLAY_IDLE_TTL_MS / 2;
    expect(peekReasoningForCall("call_active")).toBe("active reasoning");

    // Advance past the initial idle TTL: call_idle expires, call_active survives.
    clock += REASONING_REPLAY_IDLE_TTL_MS / 2 + 1;
    expect(peekReasoningForCall("call_idle")).toBeUndefined();
    expect(peekReasoningForCall("call_active")).toBe("active reasoning");

    // Repeated peeks cannot extend past REASONING_REPLAY_MAX_TTL_MS from creation.
    while (clock - 1_000 < REASONING_REPLAY_MAX_TTL_MS - 1_000) {
      clock += REASONING_REPLAY_IDLE_TTL_MS / 2;
      if (clock - 1_000 < REASONING_REPLAY_MAX_TTL_MS) {
        expect(peekReasoningForCall("call_active")).toBe("active reasoning");
      }
    }
    clock = 1_000 + REASONING_REPLAY_MAX_TTL_MS + 1;
    expect(peekReasoningForCall("call_active")).toBeUndefined();
    clearReasoningReplayCacheForTests();
  });

  test("expired entries are swept on the next remember without a peek", () => {
    let clock = 1_000;
    clearReasoningReplayCacheForTests(() => clock);
    rememberReasoningForCall("call_stale", "old reasoning");
    clock += REASONING_REPLAY_IDLE_TTL_MS + 1;
    rememberReasoningForCall("call_fresh", "new reasoning");
    expect(peekReasoningForCall("call_stale")).toBeUndefined();
    expect(peekReasoningForCall("call_fresh")).toBe("new reasoning");
    clearReasoningReplayCacheForTests();
  });

  test("older entries are evicted when the entry cap is exceeded", () => {
    let clock = 1_000;
    clearReasoningReplayCacheForTests(() => clock);
    const total = REASONING_REPLAY_MAX_ENTRIES + 6;
    for (let i = 0; i < total; i++) {
      clock += 1;
      rememberReasoningForCall(`call_${i}`, `reasoning ${i}`);
      // Touch call_0 mid-way so it stays hot while call_1..call_6 become LRU.
      if (i === 10) expect(peekReasoningForCall("call_0")).toBe("reasoning 0");
    }
    expect(peekReasoningForCall("call_0")).toBe("reasoning 0");
    expect(peekReasoningForCall("call_1")).toBeUndefined();
    expect(peekReasoningForCall("call_6")).toBeUndefined();
    expect(peekReasoningForCall("call_7")).toBe("reasoning 7");
    expect(peekReasoningForCall(`call_${total - 1}`)).toBe(`reasoning ${total - 1}`);
    clearReasoningReplayCacheForTests();
  });

  test("equal-timestamp entries still evict in access order", () => {
    const clock = 1_000;
    clearReasoningReplayCacheForTests(() => clock);
    rememberReasoningForCall("call_0", "reasoning 0");
    rememberReasoningForCall("call_1", "reasoning 1");
    expect(peekReasoningForCall("call_0")).toBe("reasoning 0");
    for (let i = 2; i <= REASONING_REPLAY_MAX_ENTRIES; i++) {
      rememberReasoningForCall(`call_${i}`, `reasoning ${i}`);
    }
    expect(peekReasoningForCall("call_0")).toBe("reasoning 0");
    expect(peekReasoningForCall("call_1")).toBeUndefined();
    expect(peekReasoningForCall(`call_${REASONING_REPLAY_MAX_ENTRIES}`)).toBe(`reasoning ${REASONING_REPLAY_MAX_ENTRIES}`);
    clearReasoningReplayCacheForTests();
  });

  test("oldest valid entries are evicted when their combined size exceeds 256 KiB", () => {
    let clock = 1_000;
    clearReasoningReplayCacheForTests(() => clock);
    const chunkSize = Math.floor(REASONING_REPLAY_MAX_TOTAL_BYTES / 3) + 1024;
    for (let i = 0; i < 3; i++) {
      clock += 1;
      rememberReasoningForCall(`call_bytes_${i}`, `${i}` + "x".repeat(chunkSize - 1));
    }
    // 3 distinct blobs > REASONING_REPLAY_MAX_TOTAL_BYTES: oldest blob is evicted.
    expect(peekReasoningForCall("call_bytes_0")).toBeUndefined();
    expect(peekReasoningForCall("call_bytes_1")).toBe("1" + "x".repeat(chunkSize - 1));
    expect(peekReasoningForCall("call_bytes_2")).toBe("2" + "x".repeat(chunkSize - 1));
    clearReasoningReplayCacheForTests();
  });

  test("parallel tool calls sharing one reasoning block charge bytes once within a scope", () => {
    const shared = "p".repeat(REASONING_REPLAY_MAX_TOTAL_BYTES);
    // 512 parallel aliases sharing a full 4 MiB reasoning block charge the shared
    // blob once without re-hashing or evicting earlier aliases.
    for (let i = 0; i < REASONING_REPLAY_MAX_ENTRIES; i++) {
      rememberReasoningForCall(`call_par_${i}`, shared);
    }
    expect(peekReasoningForCall("call_par_0")).toBe(shared);
    expect(peekReasoningForCall(`call_par_${REASONING_REPLAY_MAX_ENTRIES - 1}`)).toBe(shared);
  });

  test("unpaired UTF-16 surrogates do not collide with U+FFFD in blob deduplication", () => {
    const surrogate = "x\uD800";
    const replacement = "x\uFFFD";
    rememberReasoningForCall("call_surr_first_a", surrogate);
    rememberReasoningForCall("call_surr_first_b", replacement);
    expect(peekReasoningForCall("call_surr_first_a")).toBe(surrogate);
    expect(peekReasoningForCall("call_surr_first_b")).toBe(replacement);

    clearReasoningReplayCacheForTests();
    rememberReasoningForCall("call_repl_first_a", replacement);
    rememberReasoningForCall("call_repl_first_b", surrogate);
    expect(peekReasoningForCall("call_repl_first_a")).toBe(replacement);
    expect(peekReasoningForCall("call_repl_first_b")).toBe(surrogate);
  });

  test("orphan parallel tool results referencing one deduplicated blob bound expanded request size", () => {
    const shared = "r".repeat(1024 * 1024);
    const orphanCount = 32;
    const input: unknown[] = [userMessage()];
    for (let i = 0; i < orphanCount; i++) {
      const callId = `call_orphan_shared_${i}`;
      rememberReasoningForCall(callId, shared);
      input.push({ type: "function_call_output", call_id: callId, output: "ok" });
    }
    const parsed = parseRequest({ model: MODEL, input, stream: true });
    parsed._clientThreadId = REPLAY_SCOPE.clientThreadId;
    parsed._reasoningReplayScope = REPLAY_SCOPE;
    const route = routeModel(configFor(), parsed.modelId);
    parsed.modelId = route.modelId;
    const req = createOpenAIChatAdapter(route.provider).buildRequest(parsed as OcxParsedRequest);
    const bodyText = req.body as string;
    expect(Buffer.byteLength(bodyText, "utf8")).toBeLessThan(REASONING_REPLAY_MAX_TOTAL_BYTES + 256 * 1024);

    const parsedBody = JSON.parse(bodyText) as { messages: Array<Record<string, unknown>> };
    const assistantMessages = parsedBody.messages.filter(m => m.role === "assistant");
    expect(assistantMessages).toHaveLength(orphanCount);
    const fullReplays = assistantMessages.filter(m => m.reasoning_content === shared);
    const placeholders = assistantMessages.filter(m => m.reasoning_content === " ");
    expect(fullReplays).toHaveLength(4);
    expect(placeholders).toHaveLength(orphanCount - 4);
  });

  test("escaped-byte replay budget prevents control-char expansion past cap", () => {
    // 1 MiB of NUL chars expands 6x to 6 MiB in JSON escaping (> 4 MiB cap).
    const controlHeavy = "\u0000".repeat(1024 * 1024);
    rememberReasoningForCall("call_escaped_heavy", controlHeavy);
    const body = wireFor(
      [userMessage(), { type: "function_call_output", call_id: "call_escaped_heavy", output: "ok" }],
      REPLAY_SCOPE,
    );
    const assistant = body.messages.find(m => m.role === "assistant");
    expect(assistant?.reasoning_content).toBe(" ");
  });

  test("repeated over-budget multi-part reasoning combinations are memoized while later smaller replays still succeed", () => {
    // Deterministic text-level measurement-count + byte-accounting check:
    let measureCalls = 0;
    const countingMeasure = (parts: readonly string[], limitBytes: number): number => {
      measureCalls += 1;
      return jsonStringPartsUtf8Bytes(parts, limitBytes);
    };
    const replayBudget = createReasoningReplayBudget(12, countingMeasure);
    // "aaaa" (4) + "\n" (2) + "bbbb" (4) = 10 escaped bytes <= 12 -> accepted, 2 bytes remaining.
    expect(replayBudget.take(["aaaa", "bbbb"])).toEqual(["aaaa", "bbbb"]);
    expect(measureCalls).toBe(2);
    // "ccc" (3 > 2 remaining) fails once and is cached as over-budget; repeated pairs —
    // even with distinct companion blocks — short-circuit without rescanning.
    expect(replayBudget.take(["ccc", "ddd"])).toBeUndefined();
    expect(replayBudget.take(["ccc", "ddd"])).toBeUndefined();
    expect(replayBudget.take(["ee", "ccc"])).toBeUndefined();
    expect(measureCalls).toBe(3);
    // Smaller single-part "ee" (2 bytes) still fits and exhausts the remaining budget.
    expect(replayBudget.take(["ee"])).toEqual(["ee"]);
    expect(measureCalls).toBe(4);
    // With 0 bytes remaining, further calls short-circuit without measuring.
    expect(replayBudget.take(["f"])).toBeUndefined();
    expect(measureCalls).toBe(4);

    // Pair that overflows together while each constituent fits alone still preserves
    // per-text counts so a later solo call succeeds without rescanning.
    let pairCalls = 0;
    const pairBudget = createReasoningReplayBudget(6, (parts, limitBytes) => {
      pairCalls += 1;
      return jsonStringPartsUtf8Bytes(parts, limitBytes);
    });
    expect(pairBudget.take(["xxxx", "yyyy"])).toBeUndefined(); // 4 + 2 + 4 = 10 > 6
    expect(pairBudget.take(["xxxx", "yyyy"])).toBeUndefined();
    expect(pairCalls).toBe(2);
    expect(pairBudget.take(["xxxx"])).toEqual(["xxxx"]); // 4 <= 6, served from memo
    expect(pairCalls).toBe(2);

    // End-to-end wire check: each blob fits alone (~2.1 MiB escaped), together ~4.2 MiB (> 4 MiB cap).
    const blobA = "a\n".repeat(700 * 1024);
    const blobB = "b\n".repeat(700 * 1024);
    const small = "small surviving reasoning";
    rememberReasoningForCall("call_combo_a", blobA);
    rememberReasoningForCall("call_combo_b", blobB);
    rememberReasoningForCall("call_combo_small", small);

    const input: unknown[] = [userMessage()];
    for (let i = 0; i < 6; i++) {
      input.push(
        { type: "function_call", call_id: "call_combo_a", name: "inspect", arguments: "{}" },
        { type: "function_call", call_id: "call_combo_b", name: "inspect", arguments: "{}" },
        { type: "function_call_output", call_id: "call_combo_a", output: "ok" },
        { type: "function_call_output", call_id: "call_combo_b", output: "ok" },
      );
    }
    input.push(
      { type: "function_call", call_id: "call_combo_small", name: "inspect", arguments: "{}" },
      { type: "function_call_output", call_id: "call_combo_small", output: "ok" },
    );

    const body = wireFor(input, REPLAY_SCOPE);
    const assistants = body.messages.filter(m => m.role === "assistant");
    expect(assistants).toHaveLength(7);
    for (let i = 0; i < 6; i++) {
      expect(assistants[i]?.reasoning_content).toBe(" ");
    }
    expect(assistants[6]?.reasoning_content).toBe(small);
  });

  test("empty and oversized entries are ignored", () => {
    rememberReasoningForCall("", "no id");
    rememberReasoningForCall("call_empty", "");
    expect(peekReasoningForCall("call_empty")).toBeUndefined();
    const huge = "x".repeat(REASONING_REPLAY_MAX_TOTAL_BYTES + 1024);
    rememberReasoningForCall("call_huge", huge);
    expect(peekReasoningForCall("call_huge")).toBeUndefined();
  });
});
