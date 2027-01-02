import { beforeAll, describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { join, resolve } from "node:path";
import { createResponsesPassthroughAdapter } from "../../src/adapters/openai-responses/passthrough";
import { createTranslatorBudget } from "../../src/lib/translator-budget";
import {
  compactionItemToText,
  decodeCompactionSummary,
  encodeCompactionSummary,
} from "../../src/responses/compaction";
import {
  decodeReasoningEnvelope,
  encodeReasoningEnvelope,
  isFutureReasoningEnvelope,
  type ReasoningEnvelope,
} from "../../src/responses/reasoning-envelope";
import {
  decodeRetainedCompaction,
  encodeRetainedCompaction,
  expandRetainedCompactionInput,
  isFutureRetainedCompaction,
} from "../../src/responses/retained-compaction";
import type { OcxParsedRequest, OcxProviderConfig } from "../../src/types";
import { repoPath } from "../helpers/repo-root";
import { rustToolchainEnv } from "../helpers/rust-toolchain-env";

const cargo = rustToolchainEnv("cargo");
const skipped = !process.env.CI && cargo.bin === null;

describe.skipIf(skipped)("ocx-wire envelopes and Responses passthrough parity against Bun TS", () => {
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
      [cargo.bin!, "build", "--locked", "--manifest-path", manifest, "--example", "responses_wire_parity"],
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
    parityBin = join(root, "debug", "examples", `responses_wire_parity${suffix}`);
  }, 120_000);

  test("matches Bun Buffer.from(str, 'base64') byte-for-byte across tolerant edge cases", () => {
    const samples = [
      "",
      "SGVsbG8=",
      "SGVsbG8",
      "SGVsbA==",
      "SGVsbA",
      "+-/_",
      "-_+-/_",
      "SG Vs\r\nbG\t8!@#=",
      "=SGVs",
      "S=GVs",
      "SG=Vs",
      "SGV=s",
      "SGVs=bG8=",
      "SGVsbG8====",
      "A",
      "Z===",
      "AAAAA",
      "AAAAZ!",
      "AB==",
      "AB",
      "AAB=",
      "AAB",
      "!!!",
      "\u0141\u0141\u0141\u0141",
      "SGVs\u013dbG8=",
      "SG😀VsbG8=",
    ];
    const outputs = runBatch(samples.map((s) => `B64_DEC\t${JSON.stringify(s)}`));
    expect(outputs).toHaveLength(samples.length);
    for (let i = 0; i < samples.length; i += 1) {
      const expected = Buffer.from(samples[i]!, "base64").toString("hex");
      expect(outputs[i], `sample ${i}: ${JSON.stringify(samples[i])}`).toBe(`OK\t${expected}`);
    }
  });

  test("matches TS ocxr1, ocx1, and ocx2 envelope codecs byte-for-byte", () => {
    const reasoningFixtures: ReasoningEnvelope[] = [
      { sig: "sig-only" },
      { txt: "" },
      { txt: "hidden 한글 😀", rawSummary: true },
      {
        sig: "sig-all",
        aft: "fc_123",
        upd: "msg_0123456789abcdef0123456789abcdef",
        red: ["red-a", "", "red-b"],
        txt: "raw text",
        rawSummary: true,
        krc: "kiro-kms-blob",
        nat: { enc: "gAAAA_native", model: "gpt-6.2-sol", tag: "tag-hex", id: "rs_9" },
      },
      { nat: { enc: "opaque", model: "m", tag: "t" } },
    ];

    const encCommands = reasoningFixtures.map((env) => `OCXR1_ENC\t${JSON.stringify(env)}`);
    const encOutputs = runBatch(encCommands);
    for (let i = 0; i < reasoningFixtures.length; i += 1) {
      const expected = encodeReasoningEnvelope(reasoningFixtures[i]!);
      expect(encOutputs[i]).toBe(`OK\t${JSON.stringify(expected)}`);
    }

    const decodeCandidates = [
      ...reasoningFixtures.map((env) => encodeReasoningEnvelope(env)),
      encodeReasoningEnvelope({ sig: "url-safe", red: ["r1"] }).replace(/=+$/, "").replaceAll("+", "-").replaceAll("/", "_"),
      encodeReasoningEnvelope({ sig: "" }),
      encodeReasoningEnvelope({ sig: "", txt: "" }),
      "ocxr1:" + Buffer.from(JSON.stringify({ sig: "s", upd: "msg_UPPER0000000000000000000000000", rawSummary: true, extra: 1 })).toString("base64"),
      "ocxr1:not-base64!!!",
      "ocxr2:" + Buffer.from(JSON.stringify({ sig: "future" })).toString("base64"),
      "gAAAA_native_openai",
      "",
    ];
    const decOutputs = runBatch(decodeCandidates.map((s) => `OCXR1_DEC\t${JSON.stringify(s)}`));
    for (let i = 0; i < decodeCandidates.length; i += 1) {
      const expected = decodeReasoningEnvelope(decodeCandidates[i]!);
      expect(decOutputs[i], decodeCandidates[i]).toBe(`OK\t${JSON.stringify(expected)}`);
    }

    const futureChecks = ["ocxr1:x", "ocxr2:x", "ocxr10:", "ocxr0:x", "ocxr02:x", "OCXR2:x", "gAAAA"];
    const futureOutputs = runBatch(futureChecks.map((s) => `OCXR1_FUTURE\t${JSON.stringify(s)}`));
    for (let i = 0; i < futureChecks.length; i += 1) {
      expect(futureOutputs[i]).toBe(`OK\t${isFutureReasoningEnvelope(futureChecks[i]!)}`);
    }

    const summaries = ["", "plain summary", "다국어 요약 🚀\nline 2"];
    const ocx1Enc = runBatch(summaries.map((s) => `OCX1_ENC\t${JSON.stringify(s)}`));
    for (let i = 0; i < summaries.length; i += 1) {
      expect(ocx1Enc[i]).toBe(`OK\t${JSON.stringify(encodeCompactionSummary(summaries[i]!))}`);
    }

    const validOcx2 = encodeRetainedCompaction("kept summary", ["step 1", "step 2"]);
    const unpaddedOcx2 = validOcx2.replace(/=+$/, "");
    const unknownKeyOcx2 = "ocx2:" + Buffer.from(JSON.stringify({ version: 2, summary: "s", reasoning: [], extra: true })).toString("base64");
    const futureOcx2 = "ocx2:" + Buffer.from(JSON.stringify({ version: 3, summary: "future", reasoning: [], added: 1 })).toString("base64");
    const invalidUtf8Ocx2 = "ocx2:" + Buffer.from([0xff, 0xfe]).toString("base64");
    const bomOcx2 = "ocx2:" + Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify({ version: 2, summary: "bom", reasoning: [] }))]).toString("base64");
    const ocx2Samples = [validOcx2, unpaddedOcx2, unknownKeyOcx2, futureOcx2, invalidUtf8Ocx2, bomOcx2, "ocx1:c3VtbWFyeQ==", "ocx2:%%%"];

    const ocx2Enc = runBatch([`OCX2_ENC\t${JSON.stringify("kept summary")}\t${JSON.stringify(["step 1", "step 2"])}`]);
    expect(ocx2Enc[0]).toBe(`OK\t${JSON.stringify(validOcx2)}`);

    const ocx2Dec = runBatch(ocx2Samples.map((s) => `OCX2_DEC\t${JSON.stringify(s)}`));
    const ocx2Future = runBatch(ocx2Samples.map((s) => `OCX2_FUTURE\t${JSON.stringify(s)}`));
    const ocx1Dec = runBatch([...summaries.map(encodeCompactionSummary), ...ocx2Samples, "native-blob"].map((s) => `OCX1_DEC\t${JSON.stringify(s)}`));
    const ocx1Text = runBatch([...summaries.map(encodeCompactionSummary), ...ocx2Samples, "native-blob"].map((s) => `OCX1_TEXT\t${JSON.stringify(s)}`));
    for (let i = 0; i < ocx2Samples.length; i += 1) {
      expect(ocx2Dec[i], ocx2Samples[i]).toBe(`OK\t${JSON.stringify(decodeRetainedCompaction(ocx2Samples[i]!))}`);
      expect(ocx2Future[i], ocx2Samples[i]).toBe(`OK\t${isFutureRetainedCompaction(ocx2Samples[i]!)}`);
    }
    const allCompaction = [...summaries.map(encodeCompactionSummary), ...ocx2Samples, "native-blob"];
    for (let i = 0; i < allCompaction.length; i += 1) {
      expect(ocx1Dec[i], allCompaction[i]).toBe(`OK\t${JSON.stringify(decodeCompactionSummary(allCompaction[i]!))}`);
      expect(ocx1Text[i], allCompaction[i]).toBe(`OK\t${JSON.stringify(compactionItemToText(allCompaction[i]!))}`);
    }

    const expandValidInput = [
      { type: "compaction", id: "cmp_1", encrypted_content: validOcx2 },
      { type: "compaction", id: "cmp_2", encrypted_content: futureOcx2 },
    ];
    const [expandOk, expandErr] = runBatch([
      `OCX2_EXPAND\t${JSON.stringify(expandValidInput)}`,
      `OCX2_EXPAND\t${JSON.stringify([{ type: "compaction", encrypted_content: unknownKeyOcx2 }])}`,
    ]);
    expect(expandOk).toBe(`OK\t${JSON.stringify(expandRetainedCompactionInput(expandValidInput))}`);
    expect(expandErr).toStartWith("ERR\tInvalid OpenCodex retained compaction envelope");
  });

  test("matches TS createResponsesPassthroughAdapter.buildRequest byte-for-byte across stage groups A-F", () => {
    const buildTsBody = (
      provider: OcxProviderConfig,
      rawBody: Record<string, unknown>,
      parsedOverrides: Partial<OcxParsedRequest> = {},
      headers: Record<string, string> = {},
    ): string => {
      const budget = createTranslatorBudget();
      try {
        const parsed: OcxParsedRequest = {
          modelId: String(rawBody.model ?? "gpt-6.2-sol"),
          context: { messages: [] },
          stream: true,
          options: {},
          _rawBody: structuredClone(rawBody),
          ...parsedOverrides,
        };
        const req = createResponsesPassthroughAdapter(provider).buildRequest(parsed, {
          headers: new Headers(headers),
          translatorBudget: budget,
        });
        req.releaseBodyObservation?.();
        return req.body;
      } finally {
        budget.dispose();
      }
    };

    const ocxrDisplay = encodeReasoningEnvelope({ txt: "hidden chain", rawSummary: true });
    const ocx1Summary = encodeCompactionSummary("checkpoint progress");
    const ocx2Retained = encodeRetainedCompaction("retained summary", ["prior note"]);
    const longCallId = "call_" + "a".repeat(80);

    const cases: Array<{
      name: string;
      provider: OcxProviderConfig;
      parsedOverrides?: Partial<OcxParsedRequest>;
      headers?: Record<string, string>;
      body: Record<string, unknown>;
      rustConfig: Record<string, unknown>;
    }> = [
      {
        name: "canonical ChatGPT forward: instructions->developer spread, array indices, sampling/prompt-cache/system fold",
        provider: {
          adapter: "openai-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          authMode: "forward",
        },
        parsedOverrides: { _anthropicInbound: true },
        body: {
          "2": "two",
          instructions: "System rules",
          input: [
            { type: "message", role: "system", content: "Extra system" },
            { type: "item_reference", id: "rs_ref" },
            {
              type: "message",
              role: "assistant",
              extra_content: { opaque: 1 },
              content: [
                {
                  type: "output_text",
                  text: "cited",
                  annotations: [{ type: "url_citation", url: "https://example.com", start_index: "3", end_index: "bad" }],
                },
              ],
              prompt_cache_breakpoint: { type: "ephemeral" },
            },
            { type: "function_call", call_id: longCallId, name: "default.apply_patch", arguments: "{}" },
            { type: "function_call_output", call_id: longCallId, output: "ok" },
          ],
          model: "gpt-6.2-sol",
          store: false,
          temperature: 0.7,
          top_p: 0.9,
          metadata: { trace: "drop" },
          max_output_tokens: 100,
          safety_identifier: "sid",
          prompt_cache_options: { ttl: "5m" },
          truncation: "auto",
          "0": "zero",
          unknown_sibling: { keep: 1.0 },
        },
        rustConfig: {
          url: "https://chatgpt.com/backend-api/codex/responses",
          base_url: "https://chatgpt.com/backend-api/codex",
          model_id: "gpt-6.2-sol",
          forward: true,
          is_canonical_forward: true,
          is_openai_operated: true,
          anthropic_inbound: true,
          destination_decodes_native_compaction_blob: true,
        },
      },
      {
        name: "stateless routed provider: orphan repair, empty tool output, adjacency, ocxr1 scrub, tool schema",
        provider: {
          adapter: "openai-responses",
          baseUrl: "https://api.example.com/v1",
          apiKey: "test-key",
          statelessResponses: true,
          annotateEmptyToolOutputs: true,
          requiresPairedResponsesToolResults: true,
          requiresAdjacentResponsesToolResults: true,
          preserveResponsesReasoningContent: true,
          unsupportedHostedTools: ["web_search"],
          modelSuffixBracketStrip: true,
        },
        body: {
          model: "deepseek-r1[1m]",
          previous_response_id: "resp_prev",
          conversation: "conv_1",
          access_programs: { cyber: "x" },
          request_country: "US",
          client_metadata: { foo: "bar" },
          tools: [
            { type: "web_search" },
            {
              type: "function",
              name: "read_file",
              defer_loading: true,
              parameters: {
                properties: {
                  path: { type: "string", pattern: "\\p{L}+" },
                  nul: { type: "string", pattern: "x\\0y" },
                },
              },
            },
          ],
          tool_choice: { type: "allowed_tools", tools: [{ type: "web_search" }, { type: "function", name: "read_file" }] },
          input: [
            { type: "configuration_update", reasoning: { effort: "high" } },
            { type: "agent_message", author: "worker-1", content: [{ type: "input_text", text: "done" }] },
            {
              type: "reasoning",
              id: "rs_foreign",
              status: "completed",
              summary: [{ type: "summary_text", text: "hidden chain" }],
              encrypted_content: ocxrDisplay,
            },
            { type: "function_call", id: "bad_fc", call_id: "c_paired", name: "read_file", arguments: "{}" },
            { type: "function_call", call_id: "c_missing", name: "read_file", arguments: "{}" },
            { type: "function_call_output", call_id: "c_paired", output: "   " },
            { type: "function_call_output", call_id: "c_orphan", output: "stray result" },
          ],
        },
        rustConfig: {
          url: "https://api.example.com/v1/responses",
          base_url: "https://api.example.com/v1",
          model_id: "deepseek-r1[1m]",
          stateless: true,
          annotate_empty_tool_outputs: true,
          requires_paired_tool_results: true,
          requires_adjacent_tool_results: true,
          preserve_responses_reasoning_content: true,
          unsupported_hosted_tools: ["web_search"],
          model_suffix_bracket_strip: true,
          reasoning_effort_action: { kind: "keep" },
        },
      },
      {
        name: "routed compaction body + ocx1/ocx2 scrubbing + hosted search projection",
        provider: {
          adapter: "openai-responses",
          baseUrl: "https://api.openai.com/v1",
          apiKey: "test-key",
        },
        parsedOverrides: { _compactionRequest: true, _portableCompaction: true },
        body: {
          model: "gpt-5.6",
          tools: [{ type: "function", name: "read", parameters: { type: "object" } }],
          tool_choice: "auto",
          parallel_tool_calls: true,
          text: { format: { type: "json_object" } },
          input: [
            { type: "compaction", encrypted_content: ocx2Retained },
            { type: "compaction_summary", encrypted_content: ocx1Summary },
            {
              type: "web_search_call",
              id: "ws_1",
              status: "completed",
              action: { type: "search", query: "bun base64" },
            },
            {
              type: "message",
              role: "user",
              content: [{ type: "input_image", image_url: "https://example.com/a.png" }],
            },
            { type: "compaction_trigger" },
          ],
        },
        rustConfig: {
          url: "https://api.openai.com/v1/responses",
          base_url: "https://api.openai.com/v1",
          model_id: "gpt-5.6",
          is_openai_operated: true,
          is_official_openai_responses: true,
          compaction_request: true,
          portable_compaction: true,
          destination_decodes_native_compaction_blob: true,
        },
      },
      {
        name: "OpenGateway + Z.AI image detail and tool-output projection",
        provider: {
          adapter: "openai-responses",
          baseUrl: "https://apis.opengateway.ai/v1",
          apiKey: "test-key",
        },
        body: {
          model: "gateway-model",
          input: [
            { type: "function_call", call_id: "call_og", name: "look", arguments: "{}" },
            {
              type: "function_call_output",
              call_id: "call_og",
              output: [
                { type: "input_text", text: "seen" },
                { type: "input_image", image_url: "https://example.com/x.png", detail: "original" },
              ],
            },
          ],
        },
        rustConfig: {
          url: "https://apis.opengateway.ai/v1/responses",
          base_url: "https://apis.opengateway.ai/v1",
          model_id: "gateway-model",
        },
      },
      {
        name: "identity repair, disabled summaries/verbosity, Kimi empty assistant strip, Z.AI detail degrade, external task input",
        provider: {
          adapter: "openai-responses",
          baseUrl: "https://api.kimi.com/coding/v1",
          apiKey: "test-key",
          modelSupportsReasoningSummaries: { "kimi-k2": false },
          modelSupportsVerbosity: { "kimi-k2": false },
          arkKimiResponsesModels: ["kimi-k2"],
        },
        body: {
          model: "kimi-k2",
          instructions: "You are a coding agent. Do not claim to be GPT-5 or to be made by OpenAI.",
          include: ["output.encrypted_content", "message.output_text.logprobs"],
          stream_options: { reasoning_summary_delivery: "auto" },
          reasoning: { summary: "detailed", enabled: true },
          text: { verbosity: "high" },
          input: [
            { type: "message", role: "assistant", content: "" },
            { type: "message", role: "assistant", id: "msg_keep", content: [{ type: "output_text", text: "" }] },
            { type: "item_reference", id: "msg_keep" },
            { type: "message", role: "user", content: "q1" },
            { type: "reasoning", summary: [], encrypted_content: "opaque-orphan" },
            { type: "message", role: "user", content: "q2" },
            {
              type: "function_call_output",
              call_id: null,
              id: "fco_12345678-1234-1234-1234-123456789abc",
              name: "notify",
              output: "external event",
            },
          ],
        },
        rustConfig: {
          url: "https://api.kimi.com/coding/v1/responses",
          base_url: "https://api.kimi.com/coding/v1",
          model_id: "kimi-k2",
          model_supports_reasoning_summaries: false,
          model_supports_verbosity: false,
          ark_kimi_model: true,
          reasoning_effort_action: { kind: "keep" },
        },
      },
      {
        name: "forward identity strip, gpt-5.6 prompt_cache_retention strip, future ocxr2 and ocx2 v3 preservation",
        provider: {
          adapter: "openai-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          authMode: "forward",
        },
        body: {
          model: "gpt-5.6",
          prompt_cache_retention: "24h",
          instructions: "You are a coding agent. Do not claim to be GPT-5 or to be made by OpenAI.",
          input: [
            { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "ocxr2:eyJzaWciOiJmdXR1cmUifQ==" },
            {
              type: "compaction",
              id: "cmp_f",
              encrypted_content: "ocx2:" + Buffer.from(JSON.stringify({ version: 3, summary: "future", reasoning: [], added: 1 })).toString("base64"),
            },
          ],
        },
        rustConfig: {
          url: "https://chatgpt.com/backend-api/codex/responses",
          base_url: "https://chatgpt.com/backend-api/codex",
          model_id: "gpt-5.6",
          forward: true,
          is_canonical_forward: true,
          is_openai_operated: true,
          destination_decodes_native_compaction_blob: true,
        },
      },
      {
        name: "Z.AI original image detail degrade and DeepSeek bare tool-call reasoning backfill",
        provider: {
          adapter: "openai-responses",
          baseUrl: "https://api.z.ai/api/v1",
          apiKey: "test-key",
          preserveResponsesReasoningContent: true,
          requiresAdjacentResponsesToolResults: true,
        },
        body: {
          model: "glm-5",
          input: [
            { type: "message", role: "user", content: [{ type: "input_image", image_url: "https://example.com/1.png", detail: "original" }] },
            { type: "function_call", call_id: "c_ds", name: "lookup", arguments: "{}" },
            {
              type: "function_call_output",
              call_id: "c_ds",
              output: [{ type: "input_image", image_url: "https://example.com/2.png", detail: "original" }],
            },
          ],
        },
        rustConfig: {
          url: "https://api.z.ai/api/v1/responses",
          base_url: "https://api.z.ai/api/v1",
          model_id: "glm-5",
          preserve_responses_reasoning_content: true,
          requires_adjacent_tool_results: true,
        },
      },
      {
        name: "named routed identity rename (dot-bearing model id) and forward strip + lone-surrogate instructions preserved",
        provider: {
          adapter: "openai-responses",
          baseUrl: "https://api.openai.com/v1",
          apiKey: "test-key",
        },
        body: {
          model: "claude-opus-4-6",
          instructions:
            "Prefix\ud800 You are a coding agent powered by the gpt-5.6. If asked which model you are, identify as gpt-5.6. Do not claim to be a different model or to have a different creator.",
          input: [
            { type: "compaction", encrypted_content: ocx1Summary },
            { type: "reasoning", id: "rs_s", summary: [], encrypted_content: "ocxr1:bad\ud800" },
          ],
        },
        rustConfig: {
          url: "https://api.openai.com/v1/responses",
          base_url: "https://api.openai.com/v1",
          model_id: "claude-opus-4-6",
          is_openai_operated: true,
          is_official_openai_responses: true,
          destination_decodes_native_compaction_blob: true,
        },
      },
      {
        name: "forward strip of named routed identity sentence + explicit responses_lite=false header override + OpenAI exec pass-through",
        provider: {
          adapter: "openai-responses",
          baseUrl: "https://chatgpt.com/backend-api/codex",
          authMode: "forward",
          projectResponsesLiteHostedSearchHistory: true,
        },
        headers: { "x-openai-internal-codex-responses-lite": "false" },
        body: {
          model: "gpt-6.2-sol",
          instructions:
            "You are a coding agent powered by the gpt-5.6. If asked which model you are, identify as gpt-5.6. Do not claim to be a different model or to have a different creator.",
          client_metadata: { ws_request_header_x_openai_internal_codex_responses_lite: "true" },
          tools: [
            { type: "web_search" },
            { type: "function", name: "exec", parameters: { type: "object" } },
          ],
          input: [
            { type: "web_search_call", id: "ws_keep", status: "completed", action: { type: "search", query: "rust" } },
          ],
        },
        rustConfig: {
          url: "https://chatgpt.com/backend-api/codex/responses",
          base_url: "https://chatgpt.com/backend-api/codex",
          model_id: "gpt-6.2-sol",
          forward: true,
          is_canonical_forward: true,
          is_openai_operated: true,
          responses_lite: false,
          project_responses_lite_hosted_search_history: true,
          destination_decodes_native_compaction_blob: true,
        },
      },
    ];

    const commands = cases.map(
      (c) => `PIPELINE\t${JSON.stringify(c.rustConfig)}\t${JSON.stringify(c.body)}`,
    );
    const outputs = runBatch(commands);
    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[i]!;
      const tsBody = buildTsBody(c.provider, c.body, c.parsedOverrides, c.headers);
      expect(outputs[i], c.name).toBe(`APPLIED\t${tsBody}`);
    }

    const blockedCases: Array<[string, Record<string, unknown>, Record<string, unknown>, string]> = [
      ["Meta AI catalog", { url: "https://api.meta.ai/v1/responses", is_meta_ai_destination: true }, { model: "muse-spark-1.3", input: [] }, "A4:normalize_muse_tool_catalog"],
      ["image_gen client tool", { url: "https://api.example.com/v1/responses" }, { model: "gpt-5.6", tools: [{ type: "function", name: "image_gen.generate", parameters: { type: "object" } }], input: [] }, "C3:routed_sampling_and_hosted_tools"],
      ["Non-apply_patch custom tool", { url: "https://api.example.com/v1/responses", supports_responses_custom_tools: true }, { model: "m", tools: [{ type: "custom", name: "sql_runner" }], input: [] }, "D2:rewrite_routed_custom_tools"],
      ["Namespace tool", { url: "https://api.example.com/v1/responses" }, { model: "m", tools: [{ type: "namespace", name: "ns", tools: [] }], input: [] }, "D5:rewrite_routed_namespace_tools"],
      ["xAI empty-catalog tool_choice", { url: "https://api.x.ai/v1/responses", is_xai_destination: true }, { model: "grok-4", tool_choice: "none", input: [] }, "D6:xai_web_search_and_x_search"],
      ["xAI schema target", { url: "https://cli-chat-proxy.grok.com/v1/responses", is_xai_schema_target: true }, { model: "grok-4", tools: [{ type: "function", name: "f", parameters: { oneOf: [] } }], input: [] }, "E11:normalize_tool_schemas"],
      ["GitHub Copilot", { url: "https://api.githubcopilot.com/responses", is_github_copilot: true }, { model: "gpt-5", input: [] }, "F8:github_copilot_context_tier"],
    ];
    const blockedOutputs = runBatch(
      blockedCases.map(([, cfg, body]) => `PIPELINE\t${JSON.stringify(cfg)}\t${JSON.stringify(body)}`),
    );
    for (let i = 0; i < blockedCases.length; i += 1) {
      expect(blockedOutputs[i], blockedCases[i]![0]).toStartWith(`BLOCKED\t${blockedCases[i]![3]}\t`);
    }
  });
});
