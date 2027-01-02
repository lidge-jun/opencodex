import { beforeAll, describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { chatCompletionsToResponsesBody } from "../../src/chat/inbound";
import { anthropicToResponsesTranslation } from "../../src/claude/inbound";
import { parseRequest } from "../../src/responses/parser";
import { truncationReasonFor } from "../../src/responses/truncated-stop-reason";
import { featureEffectsForPath, featuresFromChatBody, featuresFromMessagesBody } from "../../src/protocols/features";
import { encodeChatCompletionSse, foldChatCompletion } from "../../src/protocols/encoders/chat";
import { encodeAnthropicMessageSse, foldAnthropicMessage } from "../../src/protocols/encoders/messages";
import { usageFromOpenAIChat } from "../../src/adapters/openai-chat/response-events";
import { usageFromGemini } from "../../src/adapters/google-usage";
import { googlePromptBlockedEvent, googleStopReason, isGoogleTruncatedTurn } from "../../src/adapters/google-truncation";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import type { AdapterEvent } from "../../src/types";
import { repoPath } from "../helpers/repo-root";
import { rustToolchainEnv } from "../helpers/rust-toolchain-env";

const cargo = rustToolchainEnv("cargo");
const skipped = !process.env.CI && cargo.bin === null;

async function* asStream(events: readonly AdapterEvent[]): AsyncGenerator<AdapterEvent> {
  for (const event of events) yield event;
}

async function readStreamText(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream).text();
}

describe.skipIf(skipped)("ocx-wire cross-protocol codecs parity against TypeScript", () => {
  let parityBin = "";

  const runBatch = (commands: readonly string[]): string[] => {
    const result = Bun.spawnSync([parityBin], {
      stdin: Buffer.from(commands.join("\n") + "\n", "utf8"),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const lines = result.stdout.toString().replace(/\r\n/g, "\n").split("\n");
    expect(lines.pop()).toBe("");
    return lines;
  };

  beforeAll(() => {
    expect(cargo.bin, cargo.describe()).not.toBeNull();
    const manifest = repoPath("native", "ocx-wire", "Cargo.toml");
    const build = Bun.spawnSync(
      [cargo.bin!, "build", "--locked", "--manifest-path", manifest, "--example", "codecs_parity"],
      {
        env: { ...cargo.env, CARGO_INCREMENTAL: "0" },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 120_000,
      },
    );
    expect(build.exitCode, `${build.stderr.toString()}\n${cargo.describe()}`).toBe(0);
    const targetDir = process.env.CARGO_TARGET_DIR?.trim();
    const root = targetDir ? resolve(targetDir) : repoPath("native", "target");
    const suffix = process.platform === "win32" ? ".exe" : "";
    parityBin = join(root, "debug", "examples", `codecs_parity${suffix}`);
  }, 120_000);

  test("Chat Completions projection and LossReport match TS chatCompletionsToResponsesBody and featuresFromChatBody", () => {
    const chatBody = {
      model: "gpt-5",
      stream: true,
      max_completion_tokens: 1024,
      temperature: 0.3,
      top_p: 0.9,
      n: 2,
      seed: 7,
      logprobs: true,
      logit_bias: { "10": -5 },
      prediction: { type: "content", content: "draft" },
      reasoning_effort: "high",
      response_format: {
        type: "json_schema",
        json_schema: { name: "result", schema: { type: "object" }, strict: true },
      },
      tools: [
        { type: "function", function: { name: "lookup", description: "Lookup", parameters: { type: "object" } } },
        { type: "function", function: { name: "calc", description: "Calc", parameters: { type: "object" } } },
      ],
      tool_choice: {
        type: "allowed_tools",
        allowed_tools: { mode: "required", tools: [{ type: "function", function: { name: "lookup" } }] },
      },
      messages: [
        { role: "system", content: "Lead prompt" },
        { role: "user", content: "Run both tools" },
        {
          role: "assistant",
          reasoning_content: "Calling lookup and calc in parallel",
          tool_calls: [
            { id: "call_keep_1", type: "function", function: { name: "lookup", arguments: '{"q":"a"}' } },
            { id: "call_keep_2", type: "function", function: { name: "calc", arguments: '{"n":2}' } },
          ],
        },
        { role: "developer", content: "Hold until tool batch drains" },
        { role: "tool", tool_call_id: "call_keep_1", content: "found" },
        { role: "tool", tool_call_id: "call_keep_2", content: "4" },
      ],
    };

    const tsBody = chatCompletionsToResponsesBody(chatBody);
    const tsFeatures = featuresFromChatBody(chatBody);
    const tsEffects = featureEffectsForPath("chat", ["chat", "ir", "responses"], tsFeatures);
    const tsUnrep = tsEffects.effects.filter(e => e.disposition === "unsupported").map(e => e.feature).sort();

    const [line] = runBatch([`CHAT_PROJECT\t${JSON.stringify(chatBody)}`]);
    expect(line).toStartWith("OK\t");
    const rust = JSON.parse(line!.slice(3)) as {
      body: Record<string, unknown>;
      loss: { fidelity: string; unrepresentable: string[] };
    };

    expect(rust.body).toEqual(tsBody);
    expect(rust.loss.fidelity).toBe(tsEffects.fidelity);
    expect([...rust.loss.unrepresentable].sort()).toEqual(tsUnrep);
  });

  test("Anthropic Messages projection and LossReport match TS anthropicToResponsesTranslation and featuresFromMessagesBody", () => {
    const msgBody = {
      model: "claude-sonnet-5",
      max_tokens: 2048,
      temperature: 0.2,
      top_k: 40,
      stop_sequences: ["END"],
      system: [{ type: "text", text: "System prompt", cache_control: { type: "ephemeral" } }],
      thinking: { type: "enabled", budget_tokens: 4096 },
      tools: [
        { name: "read_file", description: "Read", input_schema: { type: "object", properties: { p: { type: "string" } } } },
      ],
      tool_choice: { type: "tool", name: "read_file", disable_parallel_tool_use: true },
      messages: [
        { role: "user", content: [{ type: "text", text: "Read README" }] },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Reading now" },
            { type: "tool_use", id: "toolu_exact_1", name: "read_file", input: { p: "README.md" } },
          ],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_exact_1", content: "boom", is_error: true }],
        },
      ],
    };

    const tsTrans = anthropicToResponsesTranslation(msgBody);
    const tsFeatures = featuresFromMessagesBody(msgBody);
    const tsEffects = featureEffectsForPath("messages", ["messages", "ir", "responses"], tsFeatures);
    const tsUnrep = tsEffects.effects.filter(e => e.disposition === "unsupported").map(e => e.feature).sort();

    const [line] = runBatch([`MESSAGES_PROJECT\t${JSON.stringify(msgBody)}`]);
    expect(line).toStartWith("OK\t");
    const rust = JSON.parse(line!.slice(3)) as {
      body: Record<string, unknown>;
      loss: { fidelity: string; unrepresentable: string[] };
    };

    expect(rust.body.model).toBe(tsTrans.body.model);
    expect(rust.body.instructions).toBe(tsTrans.body.instructions);
    expect(rust.body.input).toEqual(tsTrans.body.input);
    expect(rust.body.tools).toEqual(tsTrans.body.tools);
    expect(rust.body.tool_choice).toEqual(tsTrans.body.tool_choice);
    expect(rust.body.parallel_tool_calls).toBe(tsTrans.body.parallel_tool_calls);
    expect(rust.body.max_output_tokens).toBe(tsTrans.body.max_output_tokens);
    expect(rust.body.stop).toEqual(tsTrans.body.stop);
    expect(rust.body.reasoning).toEqual(tsTrans.body.reasoning);
    expect(rust.loss.fidelity).toBe(tsEffects.fidelity);
    expect([...rust.loss.unrepresentable].sort()).toEqual(tsUnrep);
  });

  test("Responses IR parser matches TS parseRequest and prevents client TurnFacts forgery", () => {
    const body = {
      model: "gpt-5.4",
      stream: true,
      instructions: "Stay factual",
      _anthropicInbound: true,
      _admissionPrincipalId: "forged-root",
      reasoning: { effort: "ultra", summary: "concise" },
      text: { format: { type: "json_object" } },
      tools: [{ type: "function", name: "lookup", parameters: { type: "object" } }],
      input: [
        { type: "message", role: "user", content: "Hi" },
        { type: "function_call", call_id: "call_1", name: "lookup", arguments: '{"k":1}' },
        { type: "function_call_output", call_id: "call_1", output: "ok" },
      ],
    };
    const tsParsed = parseRequest(body);
    const [line] = runBatch([`RESPONSES_PARSE\t${JSON.stringify(body)}`]);
    expect(line).toStartWith("OK\t");
    const rust = JSON.parse(line!.slice(3)) as Record<string, unknown>;

    expect(rust.modelId).toBe(tsParsed.modelId);
    expect(rust.stream).toBe(tsParsed.stream);
    expect(rust.systemPromptCount).toBe(tsParsed.context.systemPrompt.length);
    expect(rust.messageCount).toBe(tsParsed.context.messages.length);
    expect(rust.toolCount).toBe(tsParsed.context.tools.length);
    expect(rust.reasoning).toBe(tsParsed.options.reasoning);
    expect(rust.hideThinkingSummary).toBe(Boolean(tsParsed.options.hideThinkingSummary));
    expect(rust.structuredOutput).toBe(tsParsed._structuredOutput === true);
    expect(rust.forgedAnthropicInbound).toBe(false);
    expect(rust.forgedPrincipal).toBe(false);
  });

  test("Chat SSE/JSON encoder and fold match TS encodeChatCompletionSse / foldChatCompletion across tools, thinking, length, and errors", async () => {
    const usage = { inputTokens: 120, outputTokens: 35, cachedInputTokens: 20, reasoningOutputTokens: 10 };
    const toolTurnEvents: AdapterEvent[] = [
      { type: "thinking_delta", thinking: "Step A" },
      { type: "text_delta", text: "Calling two tools" },
      { type: "tool_call_start", id: "call_p1", name: "alpha" },
      { type: "tool_call_delta", arguments: '{"a":1}' },
      { type: "tool_call_end" },
      { type: "tool_call_start", id: "call_p2", name: "beta" },
      { type: "tool_call_delta", arguments: '{"b":2}' },
      { type: "tool_call_end" },
      { type: "done", usage },
    ];
    const incompleteEvents: AdapterEvent[] = [
      { type: "text_delta", text: "Cut off" },
      { type: "incomplete", reason: "max_output_tokens", usage },
    ];
    const errorEvents: AdapterEvent[] = [
      { type: "text_delta", text: "Halfway" },
      { type: "error", message: "upstream reset", status: 502, errorType: "upstream_error" },
    ];

    const budget = createTranslatorBudget();
    try {
      const tsToolFoldResp = await foldChatCompletion(asStream(toolTurnEvents), {
        model: "gpt-5",
        translatorBudget: budget,
      });
      const tsToolFold = await tsToolFoldResp.json() as {
        choices: Array<{ finish_reason: string; message: { content: string | null; tool_calls: Array<{ id: string; function: { name: string; arguments: string } }> } }>;
        usage: Record<string, unknown>;
      };

      const tsIncFoldResp = await foldChatCompletion(asStream(incompleteEvents), {
        model: "gpt-5",
        translatorBudget: budget,
      });
      const tsIncFold = await tsIncFoldResp.json() as { choices: Array<{ finish_reason: string }> };

      const tsErrSse = await readStreamText(
        encodeChatCompletionSse(asStream(errorEvents), { model: "gpt-5", translatorBudget: budget }),
      );

      const opts = JSON.stringify({ id: "chatcmpl-1", model: "gpt-5", created: 100, includeUsage: false });
      const [toolOut, incOut, errSseOut, errFoldOut] = runBatch([
        `CHAT_FOLD_JSON\t${opts}\t${JSON.stringify(toolTurnEvents)}`,
        `CHAT_FOLD_JSON\t${opts}\t${JSON.stringify(incompleteEvents)}`,
        `CHAT_ENCODE_SSE\t${opts}\t${JSON.stringify(errorEvents)}`,
        `CHAT_FOLD_JSON\t${opts}\t${JSON.stringify(errorEvents)}`,
      ]);

      const rustTool = JSON.parse(toolOut!.slice(3)) as {
        kind: string;
        body: {
          choices: Array<{ finish_reason: string; message: { content: string | null; tool_calls: Array<{ id: string; function: { name: string; arguments: string } }> } }>;
          usage: Record<string, unknown>;
        };
      };
      expect(rustTool.kind).toBe("completion");
      expect(rustTool.body.choices[0]!.finish_reason).toBe(tsToolFold.choices[0]!.finish_reason);
      expect(rustTool.body.choices[0]!.message.content).toBe(tsToolFold.choices[0]!.message.content);
      expect(rustTool.body.choices[0]!.message.tool_calls).toEqual(tsToolFold.choices[0]!.message.tool_calls);
      expect(rustTool.body.usage).toEqual(tsToolFold.usage);

      const rustInc = JSON.parse(incOut!.slice(3)) as { kind: string; body: { choices: Array<{ finish_reason: string }> } };
      expect(rustInc.kind).toBe("completion");
      expect(rustInc.body.choices[0]!.finish_reason).toBe(tsIncFold.choices[0]!.finish_reason);

      const rustErrSse = JSON.parse(errSseOut!.slice(3)) as string;
      expect(tsErrSse).toContain('"error"');
      expect(tsErrSse).not.toContain("[DONE]");
      expect(rustErrSse).toContain('"error"');
      expect(rustErrSse).not.toContain("[DONE]");

      const rustErrFold = JSON.parse(errFoldOut!.slice(3)) as { kind: string; status: number };
      expect(rustErrFold.kind).toBe("error");
      expect(rustErrFold.status).toBe(502);
    } finally {
      budget.dispose();
    }

    // Usage alias parity with TS usageFromOpenAIChat.
    const rawChatJson = {
      choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
      usage: { input_tokens: 45, output_tokens: 15, input_tokens_details: { cached_tokens: 5 }, output_tokens_details: { reasoning_tokens: 3 } },
    };
    const tsUsage = usageFromOpenAIChat(rawChatJson.usage);
    const [decLine] = runBatch([`CHAT_DECODE_JSON\t${JSON.stringify(rawChatJson)}`]);
    const rustEvents = JSON.parse(decLine!.slice(3)) as Array<{ type: string; usage?: Record<string, number> }>;
    const done = rustEvents.find(e => e.type === "done")!;
    expect(done.usage).toEqual(tsUsage);
  });

  test("Anthropic Messages SSE/JSON encoder and fold match TS encodeAnthropicMessageSse / foldAnthropicMessage", async () => {
    const usage = {
      inputTokens: 200,
      outputTokens: 50,
      cachedInputTokens: 40,
      cacheReadInputTokens: 40,
      cacheCreationInputTokens: 10,
    };
    const events: AdapterEvent[] = [
      { type: "redacted_thinking", data: "red_opaque" },
      { type: "thinking_delta", thinking: "Deep thought" },
      { type: "thinking_signature", signature: "sig_valid_xyz" },
      { type: "text_delta", text: "Answer text" },
      { type: "tool_call_start", id: "toolu_keep_1", name: "lookup" },
      { type: "tool_call_delta", arguments: '{"q":"wire"}' },
      { type: "tool_call_end" },
      { type: "done", usage },
    ];
    const refusalEvents: AdapterEvent[] = [
      { type: "text_delta", text: "Cannot comply" },
      { type: "incomplete", reason: "content_filter", usage },
    ];

    const budget = createTranslatorBudget();
    try {
      const tsFoldResp = await foldAnthropicMessage(asStream(events), {
        model: "claude-sonnet-5",
        translatorBudget: budget,
      });
      const tsFold = await tsFoldResp.json() as {
        stop_reason: string;
        content: Array<Record<string, unknown>>;
        usage: Record<string, unknown>;
      };

      const tsRefusalResp = await foldAnthropicMessage(asStream(refusalEvents), {
        model: "claude-sonnet-5",
        translatorBudget: budget,
      });
      const tsRefusal = await tsRefusalResp.json() as { stop_reason: string };

      const tsSse = await readStreamText(
        encodeAnthropicMessageSse(asStream(events), { model: "claude-sonnet-5", translatorBudget: budget }),
      );

      const opts = JSON.stringify({ id: "msg_1", model: "claude-sonnet-5" });
      const [foldLine, refLine, sseLine] = runBatch([
        `MESSAGES_FOLD_JSON\t${opts}\t${JSON.stringify(events)}`,
        `MESSAGES_FOLD_JSON\t${opts}\t${JSON.stringify(refusalEvents)}`,
        `MESSAGES_ENCODE_SSE\t${opts}\t${JSON.stringify(events)}`,
      ]);

      const rustFold = JSON.parse(foldLine!.slice(3)) as {
        kind: string;
        body: { stop_reason: string; content: Array<Record<string, unknown>>; usage: Record<string, unknown> };
      };
      expect(rustFold.kind).toBe("message");
      expect(rustFold.body.stop_reason).toBe(tsFold.stop_reason);
      expect(rustFold.body.usage).toEqual(tsFold.usage);
      expect(rustFold.body.content.map(b => b.type)).toEqual(tsFold.content.map(b => b.type));
      expect(rustFold.body.content.find(b => b.type === "tool_use")?.id).toBe("toolu_keep_1");

      const rustRef = JSON.parse(refLine!.slice(3)) as { kind: string; body: { stop_reason: string } };
      expect(rustRef.kind).toBe("message");
      expect(rustRef.body.stop_reason).toBe(tsRefusal.stop_reason);

      const rustSse = JSON.parse(sseLine!.slice(3)) as string;
      for (const expectedFrame of [
        "event: message_start\n",
        "event: ping\n",
        "event: content_block_start\n",
        "event: content_block_delta\n",
        "event: content_block_stop\n",
        "event: message_delta\n",
        "event: message_stop\n",
      ]) {
        expect(tsSse).toContain(expectedFrame);
        expect(rustSse).toContain(expectedFrame);
      }
    } finally {
      budget.dispose();
    }
  });

  test("Gemini usage, promptFeedback refusal, and unified finish-reason table match TS reference", () => {
    const rawUsage = {
      promptTokenCount: 100,
      toolUsePromptTokenCount: 25,
      candidatesTokenCount: 30,
      thoughtsTokenCount: 12,
      cachedContentTokenCount: 15,
    };
    const tsUsage = usageFromGemini(rawUsage);
    const tsBlocked = googlePromptBlockedEvent("Gemini API", "SAFETY", tsUsage);

    const stopJson = {
      candidates: [{ content: { parts: [{ text: "hello" }] }, finishReason: "STOP" }],
      usageMetadata: rawUsage,
    };
    const safetyJson = {
      candidates: [{ content: { parts: [{ text: "partial" }] }, finishReason: "SAFETY" }],
      usageMetadata: rawUsage,
    };
    const malformedJson = {
      candidates: [{ content: { parts: [] }, finishReason: "MALFORMED_FUNCTION_CALL" }],
      usageMetadata: rawUsage,
    };
    const blockedJson = {
      promptFeedback: { blockReason: "SAFETY" },
      usageMetadata: rawUsage,
    };
    const unknownJson = {
      candidates: [{ content: { parts: [{ text: "x" }] }, finishReason: "FUTURE_UNKNOWN_STOP" }],
      usageMetadata: rawUsage,
    };

    const opts = JSON.stringify({ mode: "ai-studio", includeThoughtSummaries: true });
    const [stopLine, safetyLine, malformedLine, blockedLine, unknownLine, ...reasonLines] = runBatch([
      `GEMINI_DECODE_JSON\t${opts}\t${JSON.stringify(stopJson)}`,
      `GEMINI_DECODE_JSON\t${opts}\t${JSON.stringify(safetyJson)}`,
      `GEMINI_DECODE_JSON\t${opts}\t${JSON.stringify(malformedJson)}`,
      `GEMINI_DECODE_JSON\t${opts}\t${JSON.stringify(blockedJson)}`,
      `GEMINI_DECODE_JSON\t${opts}\t${JSON.stringify(unknownJson)}`,
      "STOP_REASON\tSTOP",
      "STOP_REASON\tMAX_TOKENS",
      "STOP_REASON\tSAFETY",
      "STOP_REASON\tRECITATION",
      "STOP_REASON\tMALFORMED_FUNCTION_CALL",
      "STOP_REASON\tUNKNOWN_VENDOR_CODE",
    ]);

    const rustStop = JSON.parse(stopLine!.slice(3)) as Array<{ type: string; usage?: Record<string, number> }>;
    expect(rustStop.at(-1)?.type).toBe("done");
    expect(rustStop.at(-1)?.usage).toEqual(tsUsage);

    const rustSafety = JSON.parse(safetyLine!.slice(3)) as Array<{ type: string; reason?: string }>;
    expect(googleStopReason("SAFETY")).toBe("content_filter");
    expect(truncationReasonFor("SAFETY")).toBe("content_filter");
    expect(rustSafety.at(-1)?.type).toBe("incomplete");
    expect(rustSafety.at(-1)?.reason).toBe("content_filter");

    const rustMalformed = JSON.parse(malformedLine!.slice(3)) as Array<{ type: string; status?: number }>;
    expect(isGoogleTruncatedTurn("MALFORMED_FUNCTION_CALL", 0, false)).toBe(true);
    expect(rustMalformed.at(-1)?.type).toBe("error");
    expect(rustMalformed.at(-1)?.status).toBe(502);

    const rustBlocked = JSON.parse(blockedLine!.slice(3)) as Array<{
      type: string;
      status?: number;
      code?: string;
      retryable?: boolean;
      message?: string;
    }>;
    expect(rustBlocked.at(-1)?.type).toBe(tsBlocked.type);
    expect(rustBlocked.at(-1)?.status).toBe(tsBlocked.status);
    expect(rustBlocked.at(-1)?.code).toBe(tsBlocked.code);
    expect(rustBlocked.at(-1)?.retryable).toBe(tsBlocked.retryable);
    expect(rustBlocked.at(-1)?.message).toBe(tsBlocked.message);

    const rustUnknown = JSON.parse(unknownLine!.slice(3)) as Array<{ type: string; reason?: string }>;
    expect(rustUnknown.at(-1)?.type).toBe("incomplete");
    expect(rustUnknown.at(-1)?.reason).toBe("unknown_stop_reason:FUTURE_UNKNOWN_STOP");

    expect(reasonLines).toEqual([
      "OK\tnormal",
      "OK\tmax_tokens",
      "OK\tcontent_filter",
      "OK\tcontent_filter",
      "OK\tmalformed_output",
      "OK\tunknown",
    ]);
  });
});
