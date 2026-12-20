import { describe, expect, test } from "bun:test";
import { bridgeToResponsesSSE, buildResponseJSON } from "../../src/bridge";
import { STRUCTURED_OUTPUT_NOT_CONFORMING_REASON } from "../../src/responses/incomplete-reason";
import {
  chatCompletionsIncompleteOutcome,
  ChatCompletionsStreamError,
  responsesJsonToChatCompletion,
  responsesSseToChatCompletionsSse,
} from "../../src/chat/outbound";
import {
  anthropicIncompleteOutcome,
  responsesJsonToAnthropicMessage,
  responsesSseToAnthropicSse,
} from "../../src/claude/outbound";
import {
  collectChatCompletionResponse,
  encodeChatCompletionSse,
  foldChatCompletion,
} from "../../src/protocols/encoders/chat";
import {
  collectAnthropicMessageResponse,
  encodeAnthropicMessageSse,
  foldAnthropicMessage,
} from "../../src/protocols/encoders/messages";
import type { FailureVerdictSink } from "../../src/chat/failure-verdict";
import type { MessagesFailureVerdictSink } from "../../src/claude/failure-verdict";
import { CLIENT_ERROR_CONTRACTS } from "../../src/lib/client-error-body";
import { classifyZeroOutputTokenLimit } from "../../src/adapters/run-turn-queue";
import {
  clearResponseStateForTests,
  expandPreviousResponseInput,
  rememberResponseState,
} from "../../src/responses/state";
import type { AdapterEvent, OcxUsage } from "../../src/types";
import { createTestTranslatorBudget } from "../helpers/translator-budget";

const REASON = STRUCTURED_OUTPUT_NOT_CONFORMING_REASON;
const MESSAGE = CLIENT_ERROR_CONTRACTS.structured_output_not_conforming;
const usage: OcxUsage = { inputTokens: 12, outputTokens: 4, totalTokens: 16 };

function eventsFor(reason = REASON): AdapterEvent[] {
  return [{ type: "incomplete", reason, message: "The provider's final output did not conform to the requested structured output format.", retryable: false, usage }];
}

async function* replay(events: AdapterEvent[]): AsyncGenerator<AdapterEvent> {
  for (const event of events) yield event;
}

function sseFrames(wire: string): Array<{ event?: string; data: unknown }> {
  return wire.split("\n\n").filter(block => block.trim().length > 0).map(block => {
    const lines = block.split("\n");
    const event = lines.find(line => line.startsWith("event:"))?.slice(6).trim();
    const raw = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).trim()).join("");
    return { ...(event ? { event } : {}), data: raw === "[DONE]" ? raw : JSON.parse(raw) };
  });
}

describe("structured_output_not_conforming on Responses", () => {
  test("streaming Responses promotes the refusal to response.failed with a Codex-terminal code", async () => {
    const budget = createTestTranslatorBudget();
    const stream = bridgeToResponsesSSE(replay(eventsFor()), "claude-cli/claude-sonnet-5", undefined, undefined, undefined, undefined, 2_000, {
      translatorBudget: budget,
      enforceDeclaredToolNames: false,
      terminalRefusalAsFailed: true,
    });
    const frames = sseFrames(await new Response(stream).text());
    expect(frames.some(frame => (frame.data as { type?: string }).type === "response.completed")).toBe(false);
    expect(frames.some(frame => (frame.data as { type?: string }).type === "response.incomplete")).toBe(false);
    const terminal = frames.find(frame => (frame.data as { type?: string }).type === "response.failed");
    expect(terminal).toBeDefined();
    const response = (terminal!.data as { response: Record<string, unknown> }).response;
    expect(response.status).toBe("failed");
    expect(response.output).toEqual([]);
    expect(response.error).toEqual(response.last_error);
    expect(response.error).toMatchObject({
      type: "invalid_request_error",
      code: "invalid_prompt",
      message: MESSAGE,
    });
    expect(response.retryable).toBe(false);
  });

  test("translated streams keep the reason and buffered Responses stays incomplete", async () => {
    const budget = createTestTranslatorBudget();
    const stream = bridgeToResponsesSSE(replay(eventsFor()), "claude-cli/claude-sonnet-5", undefined, undefined, undefined, undefined, 2_000, {
      translatorBudget: budget,
      enforceDeclaredToolNames: false,
    });
    const frames = sseFrames(await new Response(stream).text());
    const terminal = frames.find(frame => (frame.data as { type?: string }).type === "response.incomplete");
    expect(terminal).toBeDefined();
    const response = (terminal!.data as { response: Record<string, unknown> }).response;
    expect(response.status).toBe("incomplete");
    expect(response.output).toEqual([]);
    expect(response.incomplete_details).toEqual({
      reason: REASON,
      message: "The provider's final output did not conform to the requested structured output format.",
      retryable: false,
    });

    const json = buildResponseJSON(eventsFor(), "claude-cli/claude-sonnet-5", { translatorBudget: createTestTranslatorBudget() });
    expect(json).toMatchObject({
      status: "incomplete",
      output: [],
      incomplete_details: {
        reason: REASON,
        message: "The provider's final output did not conform to the requested structured output format.",
        retryable: false,
      },
    });
  });
});

describe("structured_output_not_conforming on Chat Completions", () => {
  test("the outcome is an explicit non-retryable failure, not an early finish", () => {
    expect(chatCompletionsIncompleteOutcome(REASON, "ignored")).toEqual({
      failMessage: MESSAGE,
      originalFailMessage: MESSAGE,
      code: REASON,
      type: "upstream_error",
      status: 502,
      contract: "structured_output_not_conforming",
    });
  });

  test("streamed translated and direct Chat both end with the error frame and no [DONE]", async () => {
    const budget = createTestTranslatorBudget();
    const responses = bridgeToResponsesSSE(replay(eventsFor()), "claude-cli/claude-sonnet-5", undefined, undefined, undefined, undefined, 2_000, {
      translatorBudget: budget,
      enforceDeclaredToolNames: false,
    });
    const translated = responsesSseToChatCompletionsSse(responses, "client-model", { translatorBudget: createTestTranslatorBudget() });
    const direct = encodeChatCompletionSse(replay(eventsFor()), {
      model: "client-model", translatorBudget: createTestTranslatorBudget(),
    });
    for (const stream of [translated, direct]) {
      const wire = await new Response(stream).text();
      expect(wire).not.toContain("[DONE]");
      const errorFrame = sseFrames(wire).find(frame => (frame.data as { error?: unknown }).error !== undefined);
      expect(errorFrame).toBeDefined();
      expect((errorFrame!.data as { error: { type: string; code: string | null; message: string } }).error).toEqual({
        message: MESSAGE,
        type: "upstream_error",
        param: null,
        code: REASON,
      });
    }
  });

  test("buffered/collected Chat throws or returns an explicit 502 error carrying the code", async () => {
    expect(() => responsesJsonToChatCompletion({
      id: "resp_struct_bad", status: "incomplete", incomplete_details: { reason: REASON }, usage: {},
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "invalid" }] }],
    }, "client-model")).toThrow(ChatCompletionsStreamError);
    try {
      responsesJsonToChatCompletion({
        id: "resp_struct_bad", status: "incomplete", incomplete_details: { reason: REASON }, usage: {}, output: [],
      }, "client-model");
      throw new Error("expected ChatCompletionsStreamError");
    } catch (error) {
      expect(error).toBeInstanceOf(ChatCompletionsStreamError);
      expect(error).toMatchObject({ status: 502, type: "upstream_error", code: REASON, message: MESSAGE });
    }

    const folded = await foldChatCompletion(replay(eventsFor()), {
      model: "client-model", translatorBudget: createTestTranslatorBudget(),
    });
    expect(folded.status).toBe(502);
    expect(folded.headers.get("x-should-retry")).toBe("false");
    expect(await folded.json()).toMatchObject({ error: { type: "upstream_error", code: REASON, message: MESSAGE } });

    const budget = createTestTranslatorBudget();
    const sink: FailureVerdictSink = {};
    const stream = responsesSseToChatCompletionsSse(
      bridgeToResponsesSSE(replay(eventsFor()), "claude-cli/claude-sonnet-5", undefined, undefined, undefined, undefined, 2_000, {
        translatorBudget: budget,
        enforceDeclaredToolNames: false,
      }),
      "client-model",
      { translatorBudget: createTestTranslatorBudget(), failureVerdictSink: sink },
    );
    const translated = await collectChatCompletionResponse(stream, "client-model", createTestTranslatorBudget(), sink);
    expect(translated.status).toBe(502);
    expect(translated.headers.get("x-should-retry")).toBe("false");
    expect(await translated.json()).toMatchObject({ error: { type: "upstream_error", code: REASON, message: MESSAGE } });
  });
});

describe("structured_output_not_conforming on Anthropic Messages", () => {
  test("the outcome is a non-retryable api_error, never a 529 overloaded_error", () => {
    expect(anthropicIncompleteOutcome(REASON, "ignored")).toEqual({
      failMessage: MESSAGE,
      status: 502,
      type: "api_error",
      code: REASON,
      upstreamDerived: false,
      contract: "structured_output_not_conforming",
    });
  });

  test("streamed translated and direct Messages both end with the api_error frame and no message_stop", async () => {
    const budget = createTestTranslatorBudget();
    const responses = bridgeToResponsesSSE(replay(eventsFor()), "claude-cli/claude-sonnet-5", undefined, undefined, undefined, undefined, 2_000, {
      translatorBudget: budget,
      enforceDeclaredToolNames: false,
    });
    const translated = responsesSseToAnthropicSse(responses, "client-model", {
      translatorBudget: createTestTranslatorBudget(), pingIntervalMs: 0,
    });
    const direct = encodeAnthropicMessageSse(replay(eventsFor()), {
      model: "client-model", translatorBudget: createTestTranslatorBudget(),
    });
    for (const stream of [translated, direct]) {
      const frames = sseFrames(await new Response(stream).text());
      expect(frames.some(frame => frame.event === "message_stop")).toBe(false);
      const error = frames.find(frame => frame.event === "error");
      expect(error).toBeDefined();
      expect((error!.data as { error: { type: string; code?: string; message: string } }).error).toMatchObject({
        type: "api_error", code: REASON, message: MESSAGE,
      });
      expect(JSON.stringify(error!.data)).not.toContain("overloaded_error");
    }
  });

  test("buffered/collected Messages returns an explicit 502 api_error carrying the code", async () => {
    const json = responsesJsonToAnthropicMessage({
      id: "resp_struct_bad", status: "incomplete", incomplete_details: { reason: REASON }, usage: {},
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "invalid" }] }],
    }, "client-model");
    expect(json).toMatchObject({ type: "error", error: { type: "api_error", code: REASON, message: MESSAGE } });

    const folded = await foldAnthropicMessage(replay(eventsFor()), {
      model: "client-model", translatorBudget: createTestTranslatorBudget(),
    });
    expect(folded.status).toBe(502);
    expect(folded.headers.get("x-should-retry")).toBe("false");
    expect(await folded.json()).toMatchObject({ type: "error", error: { type: "api_error", code: REASON, message: MESSAGE } });

    const budget = createTestTranslatorBudget();
    const sink: MessagesFailureVerdictSink = {};
    const translatedStream = responsesSseToAnthropicSse(
      bridgeToResponsesSSE(replay(eventsFor()), "claude-cli/claude-sonnet-5", undefined, undefined, undefined, undefined, 2_000, {
        translatorBudget: budget,
        enforceDeclaredToolNames: false,
      }),
      "client-model",
      { translatorBudget: createTestTranslatorBudget(), failureVerdictSink: sink, pingIntervalMs: 0 },
    );
    const translated = await collectAnthropicMessageResponse(translatedStream, "client-model", createTestTranslatorBudget(), sink);
    expect(translated.status).toBe(502);
    expect(translated.headers.get("x-should-retry")).toBe("false");
    expect(await translated.json()).toMatchObject({ type: "error", error: { type: "api_error", code: REASON, message: MESSAGE } });
  });
});

describe("structured_output_not_conforming continuation and retry boundaries", () => {
  test("the incomplete response is not retained as replay history", () => {
    clearResponseStateForTests();
    const id = "resp_structured_output_not_conforming_fixture";
    rememberResponseState(
      { model: "fixture", input: "question", store: true },
      { id, object: "response", status: "incomplete", output: [], incomplete_details: { reason: REASON, retryable: false } },
    );
    const next = { model: "fixture", previous_response_id: id, input: "next turn" };
    expect(expandPreviousResponseInput(next)).toBe(next);
  });

  test("the reason is not classified as a retryable zero-output token limit", () => {
    expect(classifyZeroOutputTokenLimit({
      type: "incomplete", reason: REASON, retryable: false, usage,
    })).toBeUndefined();
  });
});
