import { describe, expect, test } from "bun:test";
import { createOpenAIChatAdapter } from "../../../src/adapters/openai-chat";
import { buildOpenAIChatPassthroughRequest } from "../../../src/adapters/openai-chat/passthrough";
import {
  detectRefusedSamplingFields,
  isOpenAIReasoningModel,
  samplingEffortClass,
} from "../../../src/adapters/openai-chat/reasoning-sampling";
import type { OcxParsedRequest, OcxProviderConfig } from "../../../src/types";

function makeParsed(modelId: string, opts: { temperature?: number; topP?: number; reasoning?: string } = {}): OcxParsedRequest {
  return {
    modelId,
    stream: true,
    context: {
      messages: [{ role: "user", content: "hello" }],
    },
    options: {
      ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
      ...(opts.topP !== undefined ? { topP: opts.topP } : {}),
      ...(opts.reasoning !== undefined ? { reasoning: opts.reasoning as OcxParsedRequest["options"]["reasoning"] } : {}),
    },
  };
}

describe("GPT-6 / OpenAI reasoning sampling parameter stripping (magpie 57fd9d5)", () => {
  const openaiProvider: OcxProviderConfig = {
    adapter: "openai-chat",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-test",
  };

  const copilotProvider: OcxProviderConfig = {
    adapter: "openai-chat",
    baseUrl: "https://api.githubcopilot.com",
    apiKey: "ghu-test",
  };

  const azureProvider: OcxProviderConfig = {
    adapter: "azure-openai",
    baseUrl: "https://my-res.openai.azure.com/openai",
    apiKey: "az-test",
  };

  const relayProvider: OcxProviderConfig = {
    adapter: "openai-chat",
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "or-test",
  };

  test("translated openai-chat strips temperature and top_p for GPT-6 reasoning models on OpenAI/Copilot/Azure", async () => {
    for (const [provider, modelId, reasoning] of [
      [openaiProvider, "gpt-6.1-sol", "medium"],
      [openaiProvider, "gpt-6.1-terra", "high"],
      [copilotProvider, "gpt-6-luna", undefined],
      [copilotProvider, "gpt-6.3-astra", "low"],
      [azureProvider, "gpt-6-sol", "medium"],
    ] as const) {
      const req = await createOpenAIChatAdapter(provider).buildRequest(
        makeParsed(modelId, { temperature: 0.1, topP: 0.9, reasoning }),
        provider,
      );
      const body = JSON.parse(req.body!) as Record<string, unknown>;
      expect(body.temperature).toBeUndefined();
      expect(body.top_p).toBeUndefined();
    }
  });

  test("native Chat passthrough strips temperature and top_p on OpenAI/Copilot GPT-6 reasoning turns", () => {
    const req = buildOpenAIChatPassthroughRequest(
      openaiProvider,
      {
        model: "gpt-6.1-terra",
        messages: [{ role: "user", content: "hi" }],
        reasoning_effort: "medium",
        temperature: 0.1,
        top_p: 0.85,
      },
      "gpt-6.1-terra",
      true,
    );
    const body = JSON.parse(req.body!) as Record<string, unknown>;
    expect(body.temperature).toBeUndefined();
    expect(body.top_p).toBeUndefined();
  });

  test("preserves temperature and top_p when reasoning effort is none, on non-reasoning models, chat variants, and relays", async () => {
    // Effort "none" on a reasoning model keeps temperature and top_p
    const noneReq = buildOpenAIChatPassthroughRequest(
      openaiProvider,
      {
        model: "gpt-6.1-terra",
        messages: [{ role: "user", content: "hi" }],
        reasoning_effort: "none",
        temperature: 0.2,
        top_p: 0.9,
      },
      "gpt-6.1-terra",
      false,
    );
    const noneBody = JSON.parse(noneReq.body!) as Record<string, unknown>;
    expect(noneBody.temperature).toBe(0.2);
    expect(noneBody.top_p).toBe(0.9);

    // Omitted effort on a none-capable model (including dated snapshot) keeps temperature/top_p
    // both with no configured ladder and with a restricted Codex-visible ladder (low/medium/high).
    const restrictedLadderOpenAI: OcxProviderConfig = {
      ...openaiProvider,
      reasoningEfforts: ["low", "medium", "high"],
    };
    for (const provider of [openaiProvider, restrictedLadderOpenAI]) {
      for (const modelId of ["gpt-6.1-terra", "gpt-6.1-terra-2026-10-27"]) {
        const defaultTerra = await createOpenAIChatAdapter(provider).buildRequest(
          makeParsed(modelId, { temperature: 0.3, topP: 0.8 }),
          provider,
        );
        const terraBody = JSON.parse(defaultTerra.body!) as Record<string, unknown>;
        expect(terraBody.temperature).toBe(0.3);
        expect(terraBody.top_p).toBe(0.8);

        const passthroughTerra = buildOpenAIChatPassthroughRequest(
          provider,
          { model: modelId, messages: [{ role: "user", content: "hi" }], temperature: 0.3, top_p: 0.8 },
          modelId,
          false,
        );
        const passthroughBody = JSON.parse(passthroughTerra.body!) as Record<string, unknown>;
        expect(passthroughBody.temperature).toBe(0.3);
        expect(passthroughBody.top_p).toBe(0.8);

        const highTerra = await createOpenAIChatAdapter(provider).buildRequest(
          makeParsed(modelId, { temperature: 0.3, topP: 0.8, reasoning: "high" }),
          provider,
        );
        const highBody = JSON.parse(highTerra.body!) as Record<string, unknown>;
        expect(highBody.temperature).toBeUndefined();
        expect(highBody.top_p).toBeUndefined();
      }
    }

    // Mapping requested "high" to "__omit__" omits reasoning_effort on the wire and preserves
    // sampling on a none-capable model (gpt-5.1), while unmapped "high" still strips sampling.
    const omitMappedOpenAI: OcxProviderConfig = {
      ...openaiProvider,
      reasoningEffortMap: { high: "__omit__" },
    };
    const omittedReq = await createOpenAIChatAdapter(omitMappedOpenAI).buildRequest(
      makeParsed("gpt-5.1", { temperature: 0.4, topP: 0.85, reasoning: "high" }),
      omitMappedOpenAI,
    );
    const omittedBody = JSON.parse(omittedReq.body!) as Record<string, unknown>;
    expect(omittedBody.reasoning_effort).toBeUndefined();
    expect(omittedBody.temperature).toBe(0.4);
    expect(omittedBody.top_p).toBe(0.85);

    const unmappedReq = await createOpenAIChatAdapter(openaiProvider).buildRequest(
      makeParsed("gpt-5.1", { temperature: 0.4, topP: 0.85, reasoning: "high" }),
      openaiProvider,
    );
    const unmappedBody = JSON.parse(unmappedReq.body!) as Record<string, unknown>;
    expect(unmappedBody.reasoning_effort).toBe("high");
    expect(unmappedBody.temperature).toBeUndefined();
    expect(unmappedBody.top_p).toBeUndefined();

    // Non-reasoning model (gpt-4.1), chat variant (gpt-5-chat-latest), and relay (OpenRouter) keep sampling
    for (const [provider, modelId] of [
      [openaiProvider, "gpt-4.1"],
      [openaiProvider, "gpt-5-chat-latest"],
      [relayProvider, "gpt-6.1-sol"],
    ] as const) {
      const req = await createOpenAIChatAdapter(provider).buildRequest(
        makeParsed(modelId, { temperature: 0.2, topP: 0.9, reasoning: "medium" }),
        provider,
      );
      const body = JSON.parse(req.body!) as Record<string, unknown>;
      expect(body.temperature).toBe(0.2);
      expect(body.top_p).toBe(0.9);
    }
  });

  test("detectRefusedSamplingFields reads Unsupported parameter and Only the default, expands sibling field, ignores out-of-range 400s", () => {
    expect(isOpenAIReasoningModel("gpt-6-luna")).toBe(true);
    expect(isOpenAIReasoningModel("gpt-6.3-astra")).toBe(true);
    expect(isOpenAIReasoningModel("o3-mini")).toBe(true);
    expect(isOpenAIReasoningModel("gpt-5-chat-latest")).toBe(false);
    expect(isOpenAIReasoningModel("gpt-4.1")).toBe(false);

    expect(samplingEffortClass("none")).toBe("none");
    expect(samplingEffortClass("")).toBe("default");
    expect(samplingEffortClass(undefined)).toBe("default");
    expect(samplingEffortClass("medium")).toBe("on");

    // Copilot names only temperature; expansion drops both temperature and top_p on reasoning model
    expect(
      detectRefusedSamplingFields(
        400,
        "Copilot: Unsupported parameter: 'temperature' is not supported with this model.",
        { model: "gpt-6-luna", temperature: 0.2, top_p: 0.9 },
        copilotProvider,
        "gpt-6-luna",
      ).sort(),
    ).toEqual(["temperature", "top_p"]);

    // OpenAI "Only the default" wording (#7867)
    expect(
      detectRefusedSamplingFields(
        400,
        "Unsupported value: 'temperature' does not support 0.1 with this model. Only the default (1) value is supported.",
        { model: "gpt-6.1-terra", temperature: 0.1 },
        openaiProvider,
        "gpt-6.1-terra",
      ),
    ).toEqual(["temperature"]);

    // Escaped quotes inside a relay JSON wrapper
    expect(
      detectRefusedSamplingFields(
        400,
        '{"error":{"message":"\\\'top_p\\\' does not support 0.5 with this model. Only the default (1) value is supported."}}',
        { model: "gpt-6.1-sol", top_p: 0.5 },
        relayProvider,
        "gpt-6.1-sol",
      ),
    ).toEqual(["top_p"]);

    // Out-of-range sampling value or similarly prefixed field names must NOT match
    expect(
      detectRefusedSamplingFields(
        400,
        "'1.5' is not supported for 'temperature'",
        { model: "gpt-4.1", temperature: 1.5 },
        openaiProvider,
        "gpt-4.1",
      ),
    ).toEqual([]);
    expect(
      detectRefusedSamplingFields(
        400,
        "Unsupported parameter: 'temperature_scale' is not supported",
        { model: "gpt-6.1-terra", temperature: 0.5, top_p: 0.9 },
        openaiProvider,
        "gpt-6.1-terra",
      ),
    ).toEqual([]);
  });
});
