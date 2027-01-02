import { beforeAll, describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import {
  chatToGeminiResponse,
  consumeGeminiChatChunk,
  createGeminiStreamState,
  geminiStreamTerminal,
  geminiToChat,
} from "../../src/protocols/codecs/gemini";
import {
  chainInput,
  chatCompletionAnswer,
  consumeInteractionsChatChunk,
  createInteractionsStreamState,
  encodeInteractionsEvents,
  interactionResource,
  interactionsStreamAnswer,
  interactionsStreamTerminal,
  interactionsToChat,
} from "../../src/protocols/codecs/gemini-interactions";
import {
  consumeOllamaChatChunk,
  createOllamaStreamState,
  ollamaBufferedResponse,
  ollamaStreamTerminal,
  ollamaToChat,
} from "../../src/protocols/codecs/ollama";
import { usageFromResponsesPayload } from "../../src/adapters/openai-responses/usage";
import { usageFromAnthropic } from "../../src/adapters/anthropic-wire";
import { usageFromGemini } from "../../src/adapters/google-usage";
import { usageFromOpenAIChat } from "../../src/adapters/openai-chat/response-events";
import { buildResponseJSON } from "../../src/bridge";
import {
  isSelfIdentifiedOpaqueBlobRejection,
  shouldAttemptOpaqueBlobRecovery,
} from "../../src/server/responses/core-opaque-recovery";
import { isAnthropicThinkingSignatureBindingRejectionMessage } from "../../src/server/responses/anthropic-thinking-recovery";
import { isDefiniteContextOverflow } from "../../src/lib/context-overflow-verdict";
import { isThroughputLimitText } from "../../src/claude/outbound";
import {
  buildCompactV1Output,
  compactionItemToText,
  decodeCompactionSummary,
  encodeCompactionSummary,
  extractCompactUserMessages,
} from "../../src/responses/compaction";
import {
  decodeRetainedCompaction,
  encodeRetainedCompaction,
  expandRetainedCompactionInput,
} from "../../src/responses/retained-compaction";
import { frameCompactionHistory } from "../../src/responses/compaction-history-framing";
import { CompactionLoopGuard } from "../../src/server/responses/compaction-loop-guard";
import {
  decideCompactionOverflowShrink,
  decideCompactionRecovery,
  type CompactionRecoveryEvidence,
} from "../../src/server/responses/compaction-recovery-policy";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import { repoPath } from "../helpers/repo-root";
import { rustToolchainEnv } from "../helpers/rust-toolchain-env";

const cargo = rustToolchainEnv("cargo");
const skipped = !process.env.CI && cargo.bin === null;
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

describe.skipIf(skipped)("ocx-wire remaining codecs, usage, recovery, and compaction parity", () => {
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
      [cargo.bin!, "build", "--locked", "--manifest-path", manifest, "--example", "remaining_codecs_parity"],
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
    parityBin = join(root, "debug", "examples", `remaining_codecs_parity${suffix}`);
  }, 120_000);

  test("Ollama chat/generate projection, buffered response, and stream parity against TS", () => {
    const chatReq = {
      model: "llama3.2",
      stream: false,
      messages: [
        { role: "system", content: "System rule" },
        { role: "user", content: "Check image", images: [TINY_PNG_B64] },
        {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "call_1", function: { name: "lookup", arguments: { q: "rust" } } }],
        },
        { role: "tool", tool_name: "lookup", content: "found" },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "lookup",
            description: "Lookup term",
            parameters: { type: "object", properties: { q: { type: "string" } } },
          },
        },
      ],
      options: { temperature: 0.4, top_p: 0.9, num_predict: 128, stop: ["END"] },
      format: "json",
    };
    const genReq = {
      model: "llama3.2",
      system: "Lead",
      prompt: "Summarize",
      images: [TINY_PNG_B64],
      options: { num_predict: 32 },
    };
    const chatResp = {
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call_r1", type: "function", function: { name: "lookup", arguments: '{"q":"ok"}' } }],
          },
        },
      ],
      usage: { prompt_tokens: 42, completion_tokens: 11 },
    };
    const streamChunks = [
      { choices: [{ delta: { content: "Hel" }, finish_reason: null }] },
      { choices: [{ delta: { content: "lo" }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2 } },
    ];
    const tsChat = ollamaToChat("chat", chatReq);
    const tsGen = ollamaToChat("generate", genReq);
    const tsBuf = ollamaBufferedResponse("chat", "llama3.2", chatResp, "2027-01-01T00:00:00Z");
    const st = createOllamaStreamState("chat", "llama3.2", "2027-01-01T00:00:00Z");
    const tsStream = [...streamChunks.flatMap(c => consumeOllamaChatChunk(st, c)), ollamaStreamTerminal(st)];

    const [cLine, gLine, bLine, sLine, badLine] = runBatch([
      `OLLAMA_TO_CHAT\tchat\t${JSON.stringify(chatReq)}`,
      `OLLAMA_TO_CHAT\tgenerate\t${JSON.stringify(genReq)}`,
      `OLLAMA_BUFFERED\tchat\tllama3.2\t2027-01-01T00:00:00Z\t${JSON.stringify(chatResp)}`,
      `OLLAMA_STREAM\tchat\tllama3.2\t2027-01-01T00:00:00Z\t${JSON.stringify(streamChunks)}`,
      `OLLAMA_TO_CHAT\tgenerate\t${JSON.stringify({ model: "m", prompt: "hi", keep_alive: "5m" })}`,
    ]);

    expect(JSON.parse(cLine!.slice(3))).toEqual(tsChat);
    expect(JSON.parse(gLine!.slice(3))).toEqual(tsGen);
    expect(JSON.parse(bLine!.slice(3))).toEqual(tsBuf);
    expect(JSON.parse(sLine!.slice(3))).toEqual(tsStream);
    expect(JSON.parse(badLine!.slice(3))).toMatchObject({ code: "invalid_ollama_request" });
  });

  test("Gemini client projection, buffered response, and streaming parity against TS", () => {
    const gemReq = {
      system_instruction: "Be exact",
      contents: [
        { role: "user", parts: [{ text: "Inspect" }, { inlineData: { mimeType: "image/png", data: TINY_PNG_B64 } }] },
        {
          role: "model",
          parts: [
            { text: "Plan", thought: true, thoughtSignature: "sig_gem_1" },
            { functionCall: { id: "fc_1", name: "scan", args: { path: "a.ts" } } },
          ],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                id: "fc_1",
                name: "scan",
                response: { ok: true },
                parts: [{ inlineData: { mimeType: "image/png", data: TINY_PNG_B64 } }],
              },
            },
          ],
        },
      ],
      tools: [
        {
          functionDeclarations: [
            {
              name: "scan",
              description: "Scan file",
              parameters: { type: "OBJECT", properties: { path: { type: "STRING", enum: ["A", "B"] } } },
            },
          ],
        },
      ],
      toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["scan"] } },
      generationConfig: {
        temperature: 0.2,
        maxOutputTokens: 256,
        seed: 9,
        stopSequences: ["STOP"],
        responseMimeType: "application/json",
        responseSchema: { type: "OBJECT", properties: { ok: { type: "BOOLEAN" } } },
        thinkingConfig: { thinkingBudget: 4096, includeThoughts: false },
      },
    };
    const chatResp = {
      choices: [
        {
          finish_reason: "stop",
          message: {
            role: "assistant",
            reasoning_content: "thought text",
            content: "answer text",
            tool_calls: [
              {
                id: "tc_1",
                type: "function",
                extra_content: { google: { thought_signature: "sig_out" } },
                function: { name: "scan", arguments: '{"path":"a.ts"}' },
              },
            ],
          },
        },
      ],
      usage: {
        prompt_tokens: 120,
        completion_tokens: 50,
        prompt_tokens_details: { cached_tokens: 30 },
        completion_tokens_details: { reasoning_tokens: 15 },
      },
    };
    const chunks = [
      { choices: [{ delta: { reasoning_content: "hmm" }, finish_reason: null }] },
      { choices: [{ delta: { content: "ok" }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: "stop" }], usage: chatResp.usage },
    ];

    const tsChat = geminiToChat("gemini-2.5-pro", gemReq, false);
    const tsBuf = chatToGeminiResponse("gemini-2.5-pro", chatResp);
    const budget = createTranslatorBudget();
    let tsStream: unknown[];
    try {
      const st = createGeminiStreamState("gemini-2.5-pro", budget);
      const recs = chunks.flatMap(c => consumeGeminiChatChunk(st, c));
      const term = geminiStreamTerminal(st);
      tsStream = term ? [...recs, term] : recs;
    } finally {
      budget.dispose();
    }

    const [pLine, bLine, sLine, badLine] = runBatch([
      `GEMINI_TO_CHAT\tgemini-2.5-pro\tfalse\t${JSON.stringify(gemReq)}`,
      `GEMINI_BUFFERED\tgemini-2.5-pro\t${JSON.stringify(chatResp)}`,
      `GEMINI_STREAM\tgemini-2.5-pro\t${JSON.stringify(chunks)}`,
      `GEMINI_TO_CHAT\tgemini-2.5-pro\tfalse\t${JSON.stringify({ contents: [{ role: "user", parts: [{ text: "x" }] }], generationConfig: { candidateCount: 2 } })}`,
    ]);

    expect(JSON.parse(pLine!.slice(3))).toEqual(tsChat);
    expect(JSON.parse(bLine!.slice(3))).toEqual(tsBuf);
    expect(JSON.parse(sLine!.slice(3))).toEqual(tsStream);
    expect(JSON.parse(badLine!.slice(3))).toMatchObject({ code: "invalid_gemini_request" });
  });

  test("Gemini Interactions projection, chaining, buffered resource, and SSE parity against TS", () => {
    const req = {
      model: "models/gemini-2.5-pro",
      stream: true,
      store: true,
      previous_interaction_id: "ocx-int-prev",
      system_instruction: { parts: [{ text: "Line 1" }, { text: "Line 2" }] },
      input: [
        { type: "function_result", call_id: "c_prev", result: { ok: false }, is_error: true },
        { role: "developer", content: "Stay brief" },
        { type: "user_input", content: [{ type: "text", text: "Continue" }] },
      ],
      tools: [{ type: "function", name: "fetch", parameters: { type: "OBJECT", properties: {} } }],
      generation_config: {
        temperature: 0.1,
        max_output_tokens: 512,
        thinking_level: "medium",
        thinking_summaries: "none",
        tool_choice: { allowed_tools: { mode: "any", tools: ["fetch"] } },
      },
      response_format: { type: "text", mime_type: "application/json", schema: { type: "OBJECT", properties: {} } },
    };
    const history = [
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c_prev", type: "function", function: { name: "fetch", arguments: "{}" } }],
      },
    ];
    const meta = { id: "ocx-int-1", model: "gemini-2.5-pro", created: "2027-01-01T00:00:00Z", previousInteractionId: "ocx-int-prev" };
    const chatResp = {
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            reasoning_content: "checking",
            content: "calling tool",
            tool_calls: [
              {
                id: "c_new",
                type: "function",
                extra_content: { google: { thought_signature: "sig_int" } },
                function: { name: "fetch", arguments: '{"u":"https://example.com"}' },
              },
            ],
          },
        },
      ],
      usage: {
        prompt_tokens: 80,
        completion_tokens: 25,
        prompt_tokens_details: { cached_tokens: 10 },
        completion_tokens_details: { reasoning_tokens: 5 },
      },
    };
    const streamChunks = [
      { choices: [{ delta: { reasoning_content: "think" }, finish_reason: null }] },
      { choices: [{ delta: { content: "hi" }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: "stop" }], usage: chatResp.usage },
    ];

    const tsPlan = interactionsToChat(req);
    const tsChained = chainInput(history, tsPlan);
    const tsRes = interactionResource(meta, chatCompletionAnswer(chatResp));
    const budget = createTranslatorBudget();
    let tsSse = "";
    try {
      const st = createInteractionsStreamState(meta, budget, 65_536);
      const events = streamChunks.flatMap(c => consumeInteractionsChatChunk(st, c));
      const ans = interactionsStreamAnswer(st)!;
      events.push(...interactionsStreamTerminal(st, ans));
      tsSse = encodeInteractionsEvents(events).map(b => new TextDecoder().decode(b)).join("");
    } finally {
      budget.dispose();
    }

    const [pLine, cLine, bLine, sLine] = runBatch([
      `INTERACTIONS_TO_CHAT\t${JSON.stringify(req)}`,
      `INTERACTIONS_CHAIN\t${JSON.stringify(history)}\t${JSON.stringify(req)}`,
      `INTERACTIONS_BUFFERED\t${JSON.stringify(meta)}\t${JSON.stringify(chatResp)}`,
      `INTERACTIONS_STREAM\t${JSON.stringify(meta)}\t${JSON.stringify(streamChunks)}`,
    ]);

    expect(JSON.parse(pLine!.slice(3))).toEqual(tsPlan);
    expect(JSON.parse(cLine!.slice(3))).toEqual(tsChained);
    expect(JSON.parse(bLine!.slice(3))).toEqual(tsRes);
    expect(JSON.parse(sLine!.slice(3))).toBe(tsSse);
  });

  test("Unified usage normalization, u64/stringified counts, and rawUsage round-trip parity against TS", () => {
    const respExtra = {
      input_tokens: 100,
      output_tokens: 25,
      total_tokens: 125,
      subscription: { window: { used_percent: 12 } },
      input_tokens_details: { cached_tokens: 20, cache_write_tokens: 30, cache_write_1h_tokens: 10, audio_tokens: 4 },
      output_tokens_details: { reasoning_tokens: 5, audio_tokens: 2 },
    };
    const anthRaw = {
      input_tokens: 40,
      cache_read_input_tokens: 30,
      cache_creation_input_tokens: 20,
      output_tokens: 15,
      cache_creation: { ephemeral_1h_input_tokens: 12 },
    };
    const gemRaw = {
      promptTokenCount: 90,
      toolUsePromptTokenCount: 10,
      candidatesTokenCount: 20,
      thoughtsTokenCount: 8,
      cachedContentTokenCount: 15,
    };
    const chatRaw = {
      prompt_tokens: 60,
      completion_tokens: 12,
      prompt_tokens_details: { cached_tokens: 10 },
      completion_tokens_details: { reasoning_tokens: 4 },
    };
    const bigRaw = {
      input_tokens: "5000000000",
      cache_read_input_tokens: "2000000000",
      cache_creation_input_tokens: "1000000000",
      output_tokens: "3000000000",
    };

    const tsResp = usageFromResponsesPayload({ usage: respExtra })!;
    const tsRebuilt = buildResponseJSON([{ type: "text_delta", text: "ok" }, { type: "done", usage: tsResp }], "gpt-5").usage;
    const tsAnth = usageFromAnthropic(anthRaw)!;
    const tsGem = usageFromGemini(gemRaw)!;
    const tsChat = usageFromOpenAIChat(chatRaw)!;

    const [rLine, rbLine, aLine, gLine, cLine, bigLine] = runBatch([
      `USAGE_NORMALIZE\tresponses\t${JSON.stringify(respExtra)}`,
      `USAGE_RESPONSES_JSON\t${JSON.stringify(respExtra)}`,
      `USAGE_NORMALIZE\tanthropic\t${JSON.stringify(anthRaw)}`,
      `USAGE_NORMALIZE\tgemini\t${JSON.stringify(gemRaw)}`,
      `USAGE_NORMALIZE\tchat\t${JSON.stringify(chatRaw)}`,
      `USAGE_NORMALIZE\tanthropic\t${JSON.stringify(bigRaw)}`,
    ]);

    const rustResp = JSON.parse(rLine!.slice(3)) as Record<string, unknown>;
    expect(rustResp.inputTokens).toBe(tsResp.inputTokens);
    expect(rustResp.outputTokens).toBe(tsResp.outputTokens);
    expect(rustResp.rawUsage).toEqual(tsResp.rawUsage);
    expect(JSON.parse(rbLine!.slice(3))).toEqual(tsRebuilt);

    const rustAnth = JSON.parse(aLine!.slice(3)) as Record<string, unknown>;
    expect(rustAnth.inputTokens).toBe(tsAnth.inputTokens);
    expect(rustAnth.outputTokens).toBe(tsAnth.outputTokens);
    expect(rustAnth.cacheReadInputTokens).toBe(tsAnth.cacheReadInputTokens);
    expect(rustAnth.cacheCreationInputTokens).toBe(tsAnth.cacheCreationInputTokens);
    expect(rustAnth.cacheCreation1hInputTokens).toBe(tsAnth.cacheCreation1hInputTokens);

    const rustGem = JSON.parse(gLine!.slice(3)) as Record<string, unknown>;
    expect(rustGem.inputTokens).toBe(tsGem.inputTokens);
    expect(rustGem.outputTokens).toBe(tsGem.outputTokens);
    expect(rustGem.cachedInputTokens).toBe(tsGem.cachedInputTokens);
    expect(rustGem.reasoningOutputTokens).toBe(tsGem.reasoningOutputTokens);

    const rustChat = JSON.parse(cLine!.slice(3)) as Record<string, unknown>;
    expect(rustChat.inputTokens).toBe(tsChat.inputTokens);
    expect(rustChat.outputTokens).toBe(tsChat.outputTokens);
    expect(rustChat.cachedInputTokens).toBe(tsChat.cachedInputTokens);
    expect(rustChat.reasoningOutputTokens).toBe(tsChat.reasoningOutputTokens);

    const rustBig = JSON.parse(bigLine!.slice(3)) as Record<string, number>;
    expect(rustBig.inputTokens).toBe(8_000_000_000);
    expect(rustBig.outputTokens).toBe(3_000_000_000);
  });

  test("Recovery classifier matches TS across opaque blob, Azure, LiteLLM, relay tags, Anthropic thinking, and overflow", () => {
    const outboundReasoning = JSON.stringify({ input: [{ type: "reasoning", encrypted_content: "enc_1" }] });
    const opaqueBodies = [
      JSON.stringify({ error: { type: "invalid_request_error", code: "invalid_encrypted_content", message: "bad blob" } }),
      JSON.stringify({ error: { type: "invalid_request_error", code: null, message: "The encrypted content gAAA could not be verified. Reason: Encrypted content could not be decrypted or parsed. [hub-]" } }),
      JSON.stringify({ error: { type: "invalid_request_error", code: null, message: "The encrypted content gAAA could not be verified. Reason: Encrypted content could not be decrypted or parsed. [a] [b]" } }),
      JSON.stringify({ error: { type: "invalid_request_error", message: "The reasoning encrypted_content was not issued to this caller." } }),
      JSON.stringify({ error: { type: "invalid_request_error", message: "The credential was not issued to this caller." } }),
      JSON.stringify({ error: { message: 'litellm.BadRequestError: OpenAIException - {"error":{"type":"invalid_request_error","code":"invalid_encrypted_content","message":"x"}} tail' } }),
      JSON.stringify({ error: { message: 'litellm.BadRequestError: OpenAIException - {"error":{"type":"invalid_request_error","message":"reasoning was not issued to this caller"}}' } }),
      JSON.stringify({ code: "invalid-argument", error: "Could not decrypt the provided encrypted_content" }),
      JSON.stringify({ error: { type: "invalid_request_error", code: "unknown_parameter", message: "Unknown parameter" } }),
    ];

    const overflowCases: Array<[number, string]> = [
      [400, JSON.stringify({ error: { message: "Your input exceeds the context window of this model." } })],
      [400, "The prompt does not exceed the context window."],
      [400, "Could not respond, maximum context length exceeded."],
      [400, "The input does not approach, let alone exceed the context window."],
      [400, "Server busy: the context window is full, retry later."],
      [503, "The model's context window is full."],
      [429, "maximum context length exceeded"],
      [400, "Too many tokens per minute"],
      [400, "prompt is too long: 210000 tokens > 200000 maximum"],
      [400, "The prompt does not however, ever, exceed the context window."],
      [400, "The context window is full while queuing requests."],
      [400, JSON.stringify({ error: { code: "invalid_value", param: "temperature", message: "maximum context length exceeded" } })],
    ];

    const thinkingCases = [
      "Invalid `signature` in `thinking` block: The block is bound to a different conversation",
      "Invalid signature in thinking block: The block is bound to a different conversation",
    ];

    const commands = [
      ...opaqueBodies.map(b => `RECOVERY_OPAQUE\t${JSON.stringify(b)}`),
      ...opaqueBodies.map(b => `RECOVERY_SHOULD_OPAQUE\t${JSON.stringify({ status: 400, adapterName: "azure-openai", outboundBody: outboundReasoning, errorBody: b, alreadyAttempted: false })}`),
      ...overflowCases.map(([s, m]) => `RECOVERY_OVERFLOW\t${s}\t${JSON.stringify(m)}`),
      ...thinkingCases.map(m => `RECOVERY_THINKING\t${JSON.stringify(m)}`),
      `RECOVERY_CLASSIFY\t${JSON.stringify({ status: 400, adapterName: "azure-openai", outboundBody: outboundReasoning, errorBody: opaqueBodies[0], alreadyAttempted: true })}`,
      `RECOVERY_CLASSIFY\t${JSON.stringify({ status: 400, adapterName: "azure-openai", outboundBody: outboundReasoning, errorBody: opaqueBodies[0], outputEmitted: true })}`,
      `RECOVERY_CLASSIFY\t${JSON.stringify({ status: 400, adapterName: "openai-responses", outboundBody: outboundReasoning, errorBody: opaqueBodies[8] })}`,
    ];

    const lines = runBatch(commands);
    let idx = 0;
    for (const b of opaqueBodies) {
      expect(JSON.parse(lines[idx++]!.slice(3))).toBe(isSelfIdentifiedOpaqueBlobRejection(b));
    }
    for (const b of opaqueBodies) {
      expect(JSON.parse(lines[idx++]!.slice(3))).toBe(
        shouldAttemptOpaqueBlobRecovery({ status: 400, adapterName: "azure-openai", outboundBody: outboundReasoning, errorBody: b, alreadyAttempted: false }),
      );
    }
    for (const [s, m] of overflowCases) {
      expect(JSON.parse(lines[idx++]!.slice(3))).toEqual({
        overflow: isDefiniteContextOverflow(s, m),
        throughput: isThroughputLimitText(m),
      });
    }
    for (const m of thinkingCases) {
      expect(JSON.parse(lines[idx++]!.slice(3))).toBe(isAnthropicThinkingSignatureBindingRejectionMessage(m));
    }
    expect(JSON.parse(lines[idx++]!.slice(3))).toBeNull();
    expect(JSON.parse(lines[idx++]!.slice(3))).toBeNull();
    expect(JSON.parse(lines[idx++]!.slice(3))).toBeNull();
  });

  test("Compaction v2 envelopes, framing, v1 output, loop guard, and recovery policy match TS", () => {
    const ocx1Text = "Summary of turn 1 & 2";
    const ocx2Input = { summary: "Kept summary", reasoning: ["Thought frame A", "Thought frame B"] };
    const tsOcx1 = encodeCompactionSummary(ocx1Text);
    const tsOcx2 = encodeRetainedCompaction(ocx2Input.summary, ocx2Input.reasoning);
    const futureOcx2 = "ocx2:" + Buffer.from(JSON.stringify({ version: 3, summary: "future" })).toString("base64");
    const expandInput = [
      { type: "compaction", encrypted_content: tsOcx2 },
      { type: "compaction", encrypted_content: futureOcx2 },
    ];
    const v1Input = [
      { type: "message", role: "user", content: "First ask" },
      { type: "message", role: "assistant", content: "First answer" },
      { type: "message", role: "user", content: [{ type: "input_text", text: "Second ask" }] },
    ];
    const frameDoc = {
      instructions: "Base instruction",
      input: [
        { type: "function_call_output", id: "fco_1", name: "task", namespace: "ns", output: "Build X" },
        { type: "message", role: "user", content: "Older task" },
        { type: "message", role: "user", content: "Latest pre-checkpoint task" },
        { type: "message", role: "user", content: compactionItemToText(tsOcx1) },
        { type: "message", role: "user", content: "New turn" },
      ],
    };
    const loopSteps = [
      { lane: "l1", task: "t1", compact: true, limit: 2, now: 1_000 },
      { lane: "l1", task: "t1", compact: true, limit: 2, now: 2_000 },
      { lane: "l1", task: "t1", compact: true, limit: 2, now: 3_000 },
      { lane: "l1", task: "t1", compact: true, manual: true, limit: 2, now: 4_000 },
      { lane: "l1", task: "t1", compact: true, limit: 2, now: 5_000 },
    ];
    const tsGuard = new CompactionLoopGuard();
    const tsLoop = loopSteps.map(s => tsGuard.check(s).blocked);

    const policyCfg = { enabled: true, model: "fallback/m" };
    const policyEv: CompactionRecoveryEvidence = {
      requestKind: "compaction-v2",
      recoveryAttempts: 0,
      cancelled: false,
      nonReplayable: false,
      partialOutput: false,
      toolEffects: false,
      remainingSends: 2,
      originalModel: "orig/m",
      fallbackModel: "fallback/m",
      provider: "openai",
      httpStatus: 400,
      responseStatus: "failed",
      errorCode: "context_length_exceeded",
      authenticationDenied: false,
      policyDenied: false,
      budgetDenied: false,
      refusal: false,
      upstreamFailure: true,
    };

    const [o1, o2, exp, v1, fr, v2Zero, v2One, v2Two, lg, rp, os] = runBatch([
      `COMPACT_OCX1\t${JSON.stringify(ocx1Text)}`,
      `COMPACT_OCX2\t${JSON.stringify(ocx2Input)}`,
      `COMPACT_EXPAND\t${JSON.stringify(expandInput)}`,
      `COMPACT_V1_OUTPUT\t${JSON.stringify({ input: v1Input, summary: "Done so far" })}`,
      `COMPACT_FRAME\t${JSON.stringify(frameDoc)}`,
      `COMPACT_VALIDATE_V2\t${JSON.stringify({ status: "completed", output: [] })}`,
      `COMPACT_VALIDATE_V2\t${JSON.stringify({ status: "completed", output: [{ type: "compaction", encrypted_content: tsOcx1 }] })}`,
      `COMPACT_VALIDATE_V2\t${JSON.stringify({ status: "completed", output: [{ type: "compaction", encrypted_content: tsOcx1 }, { type: "compaction", encrypted_content: tsOcx1 }] })}`,
      `COMPACT_LOOP_GUARD\t${JSON.stringify(loopSteps)}`,
      `COMPACT_RECOVERY_POLICY\t${JSON.stringify(policyCfg)}\t${JSON.stringify(policyEv)}`,
      `COMPACT_OVERFLOW_SHRINK\ttrue\t${JSON.stringify(policyEv)}`,
    ]);

    expect(JSON.parse(o1!.slice(3))).toEqual({
      encoded: tsOcx1,
      decoded: decodeCompactionSummary(tsOcx1),
      rendered: compactionItemToText(tsOcx1),
    });
    expect(JSON.parse(o2!.slice(3))).toEqual({
      encoded: tsOcx2,
      ...decodeRetainedCompaction(tsOcx2)!,
    });
    expect(JSON.parse(exp!.slice(3))).toEqual(expandRetainedCompactionInput(expandInput));
    expect(JSON.parse(v1!.slice(3))).toEqual(buildCompactV1Output(extractCompactUserMessages(v1Input), "Done so far"));
    expect(JSON.parse(fr!.slice(3))).toEqual(frameCompactionHistory(frameDoc));
    expect(JSON.parse(v2Zero!.slice(3))).toHaveProperty("error");
    expect(JSON.parse(v2One!.slice(3))).toEqual({ kind: "routed", encrypted_content: tsOcx1, decoded_summary: ocx1Text });
    expect(JSON.parse(v2Two!.slice(3))).toHaveProperty("error");
    expect(JSON.parse(lg!.slice(3))).toEqual(tsLoop);
    expect(JSON.parse(rp!.slice(3))).toEqual(decideCompactionRecovery(policyCfg, policyEv));
    expect(JSON.parse(os!.slice(3))).toEqual(decideCompactionOverflowShrink(true, policyEv));
  });
});
