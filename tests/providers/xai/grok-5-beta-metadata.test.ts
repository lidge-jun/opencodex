import { describe, expect, test } from "bun:test";
import { cursorFastIdFor, cursorUmbrellaRows, resolveCursorSelection } from "../../../src/adapters/cursor/catalog";
import { CURSOR_CAPABILITIES, CURSOR_CONTEXT_576K } from "../../../src/adapters/cursor/catalog-capabilities";
import { CURSOR_STATIC_MODELS, inferCursorContextWindow } from "../../../src/adapters/cursor/discovery";
import { cursorModelEffortLadder } from "../../../src/adapters/cursor/effort-map";
import { createOpenAIChatAdapter } from "../../../src/adapters/openai-chat";
import { getModelMetadata } from "../../../src/generated/model-metadata";
import { getProviderRegistryEntry } from "../../../src/providers/registry";
import { XAI_MODELS } from "../../../src/providers/registry/model-seeds";
import { routedProviderConfig } from "../../../src/router";
import type { OcxParsedRequest } from "../../../src/types";
import { estimateRequestCost } from "../../../src/usage/cost";
import { findContextTier, findVerifiedPriceOverride } from "../../../src/usage/expected-prices";

const EXPECTED_EFFORTS = ["low", "medium", "high", "max"];

describe("grok-5-beta metadata, visibility, constraints, and pricing", () => {
  test("xai and grok-legacy-oauth expose static visibility, 576k/128k limits, efforts, and parameter constraints", () => {
    expect(XAI_MODELS).toContain("grok-5-beta");

    for (const providerId of ["xai", "grok-legacy-oauth"] as const) {
      const entry = getProviderRegistryEntry(providerId)!;
      expect(entry.models).toContain("grok-5-beta");
      expect(entry.modelContextWindows?.["grok-5-beta"]).toBe(576_000);
      expect(entry.modelMaxOutputTokens?.["grok-5-beta"]).toBe(128_000);
      expect(entry.modelReasoningEfforts?.["grok-5-beta"]).toEqual(EXPECTED_EFFORTS);
      expect(entry.modelReasoningEfforts?.["grok-5-beta"]).not.toContain("none");
      expect(entry.modelReasoningEfforts?.["grok-5-beta"]).not.toContain("xhigh");
      expect(entry.modelDefaultReasoningEfforts?.["grok-5-beta"]).toBe("medium");
      expect(entry.noStopModels).toContain("grok-5-beta");
      expect(entry.noPenaltyModels).toContain("grok-5-beta");
      expect(entry.supportsVerbosity).toBe(false);
      expect(entry.modelSupportsVerbosity?.["grok-5-beta"]).toBe(false);
      expect(entry.requiresAdjacentResponsesToolResults).toBe(true);
      expect(entry.requiresPairedResponsesToolResults).toBe(true);
      expect(entry.preserveReasoningContentModels).toContain("grok-5-beta");
      expect(entry.modelSupportsServiceTier?.["grok-5-beta"]).toBeUndefined();
      expect(entry.models).not.toContain("grok-5-beta-build-fast");

      const modalities = entry.modelInputModalities?.["grok-5-beta"] ?? entry.inputModalities;
      expect(modalities).toEqual(["text", "image"]);

      const routed = routedProviderConfig(providerId, {
        adapter: "openai-chat",
        baseUrl: entry.baseUrl,
        apiKey: "sk-test",
        authMode: "key",
      });
      expect(routed.requiresAdjacentResponsesToolResults).toBe(true);
      expect(routed.requiresPairedResponsesToolResults).toBe(true);
      const req: OcxParsedRequest = {
        modelId: "grok-5-beta",
        context: { messages: [{ role: "user", content: "hi", timestamp: 0 }] },
        stream: false,
        options: { stopSequences: ["STOP"], presencePenalty: 0.2, frequencyPenalty: 0.3 },
      };
      const payload = JSON.parse(createOpenAIChatAdapter(routed).buildRequest(req).body as string) as Record<string, unknown>;
      expect(payload.stop).toBeUndefined();
      expect(payload.presence_penalty).toBeUndefined();
      expect(payload.frequency_penalty).toBeUndefined();
    }

    const generated = getModelMetadata("xai", "grok-5-beta");
    expect(generated).toMatchObject({
      provider: "xai",
      id: "grok-5-beta",
      contextWindow: 576_000,
      maxTokens: 128_000,
      input: ["text", "image"],
      reasoning: true,
      cost: { input: 1, output: 3, cacheRead: 0.1, cacheWrite: 0 },
    });
  });

  test("cursor and grok-acp expose grok-5-beta with verified context, maxModeVerified, and effort ladder", () => {
    const grokAcp = getProviderRegistryEntry("grok-acp")!;
    expect(grokAcp.models).toContain("grok-5-beta");
    expect(grokAcp.modelContextWindows?.["grok-5-beta"]).toBe(256_000);
    expect(grokAcp.inputModalities).toEqual(["text", "image"]);
    expect(grokAcp.modelReasoningEfforts?.["grok-5-beta"]).toEqual(EXPECTED_EFFORTS);
    expect(grokAcp.modelDefaultReasoningEfforts?.["grok-5-beta"]).toBe("medium");

    const cursor = getProviderRegistryEntry("cursor")!;
    expect(cursor.models).toContain("grok-5-beta");
    expect(cursor.modelContextWindows?.["grok-5-beta"]).toBe(CURSOR_CONTEXT_576K);
    expect(cursor.modelInputModalities?.["grok-5-beta"]).toEqual(["text", "image"]);
    expect(cursor.modelReasoningEfforts?.["grok-5-beta"]).toEqual(EXPECTED_EFFORTS);
    expect(cursor.modelDefaultReasoningEfforts?.["grok-5-beta"]).toBe("medium");
    expect(cursor.modelSupportsServiceTier?.["grok-5-beta"]).toBeUndefined();

    expect(CURSOR_CAPABILITIES["grok-5-beta"]?.window).toBe(576_000);
    expect(CURSOR_CAPABILITIES["grok-5-beta"]?.maxModeVerified).toBe(true);
    expect(CURSOR_STATIC_MODELS.some(m => m.id === "grok-5-beta")).toBe(true);
    expect(inferCursorContextWindow("grok-5-beta")).toBe(576_000);
    expect(cursorModelEffortLadder("grok-5-beta")).toEqual(EXPECTED_EFFORTS);
    expect(cursorFastIdFor("grok-5-beta")).toBeUndefined();

    const umbrella = cursorUmbrellaRows().find(row => row.id === "grok-5-beta");
    expect(umbrella).toMatchObject({
      id: "grok-5-beta",
      window: 576_000,
      efforts: EXPECTED_EFFORTS,
      maxModeVerified: true,
    });
    expect(resolveCursorSelection("grok-5-beta", "medium")).toMatchObject({
      wireId: "grok-5-beta-medium",
      maxMode: false,
      known: true,
    });
    expect(resolveCursorSelection("grok-5-beta", "max")).toMatchObject({
      wireId: "grok-5-beta-max",
      maxMode: false,
      known: true,
    });
    expect(resolveCursorSelection("grok-5-beta", "ultra")).toMatchObject({
      wireId: "grok-5-beta-max",
      maxMode: true,
      known: true,
    });
  });

  test("pricing applies 50% beta base rates below 256k and whole-request 2x at >=256k prompt tokens", () => {
    expect(findVerifiedPriceOverride("xai", "grok-5-beta")?.cost4).toEqual({
      input: 1,
      output: 3,
      cacheRead: 0.1,
      cacheWrite: 0,
    });
    const tier = findContextTier("xai", "grok-5-beta");
    expect(tier).toMatchObject({
      provider: "xai",
      modelId: "grok-5-beta",
      thresholdInputTokens: 256_000,
      inclusive: true,
      multiplier: { input: 2, output: 2, cacheRead: 2, cacheWrite: 2 },
    });

    for (const provider of ["xai", "grok-legacy-oauth", "grok-acp", "cursor"] as const) {
      const below = estimateRequestCost({
        provider,
        model: "grok-5-beta",
        usageStatus: "reported",
        usage: { inputTokens: 255_999, cacheReadInputTokens: 55_999, outputTokens: 10_000 },
      });
      expect(below).not.toBeNull();
      expect(below!.contextTier).toBeUndefined();
      expect(below!.cost.input).toBeCloseTo(200_000 * 1 / 1e6, 12);
      expect(below!.cost.cacheRead).toBeCloseTo(55_999 * 0.1 / 1e6, 12);
      expect(below!.cost.output).toBeCloseTo(10_000 * 3 / 1e6, 12);

      const atThreshold = estimateRequestCost({
        provider,
        model: "grok-5-beta",
        usageStatus: "reported",
        usage: { inputTokens: 256_000, cacheReadInputTokens: 56_000, outputTokens: 10_000 },
      });
      expect(atThreshold).not.toBeNull();
      expect(atThreshold!.contextTier).toBe("long");
      expect(atThreshold!.cost.input).toBeCloseTo(200_000 * 2 / 1e6, 12);
      expect(atThreshold!.cost.cacheRead).toBeCloseTo(56_000 * 0.2 / 1e6, 12);
      expect(atThreshold!.cost.output).toBeCloseTo(10_000 * 6 / 1e6, 12);
    }
  });
});
