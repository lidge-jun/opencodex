import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  OCX_WASM_BRAIN_ENV,
  resetOcxCoreBrainForTests,
} from "../../src/lib/ocx-core-brain";
import {
  OCX_CORE_ABI_VERSION,
  createOcxCoreFallbackBridge,
} from "../../src/lib/ocx-wasm-bridge";
import type { UsageCostRequest, UsageCostResponse } from "../../src/lib/ocx-wasm-contract";
import {
  calculateCost,
  estimateRequestCost,
  normalizeCostTokens,
} from "../../src/usage/cost";
import { calculateCacheHitRate, computeEntryCost } from "../../src/usage/entry-cost";
import { MAX_COST_TOKENS, MAX_CREDIT_PRICE_USD, MAX_PROVIDER_CREDITS } from "../../src/usage/credit-billing";
import type { Cost4, ExpectedPriceOverlay } from "../../src/usage/expected-prices";
import type { PersistedUsageEntry } from "../../src/usage/log";
import { providerCostTotal, sumProviderCosts } from "../../src/usage/provider-cost";
import { repoPath } from "../helpers/repo-root";

const savedBrain = process.env[OCX_WASM_BRAIN_ENV];

function restoreBrain(): void {
  if (savedBrain === undefined) delete process.env[OCX_WASM_BRAIN_ENV];
  else process.env[OCX_WASM_BRAIN_ENV] = savedBrain;
  resetOcxCoreBrainForTests();
}

function runRustAbi(op: string, payload: unknown): Record<string, unknown> | null {
  const exeName = process.platform === "win32" ? "ocx-core-wasm-wasi.exe" : "ocx-core-wasm-wasi";
  const rustBin = repoPath("native", "target", "debug", exeName);
  if (!existsSync(rustBin)) return null;
  const proc = Bun.spawnSync([rustBin], {
    stdin: new TextEncoder().encode(JSON.stringify({ op, payload })),
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(proc.exitCode).toBe(0);
  return JSON.parse(new TextDecoder().decode(proc.stdout)) as Record<string, unknown>;
}

function expectWithinMicroUsd(actual: number, expected: number, label: string): void {
  expect(Math.abs(actual - expected), `${label}: actual=${actual} expected=${expected}`).toBeLessThanOrEqual(1e-6);
}

describe("usage cost WASM bridge and Rust parity", () => {
  afterEach(restoreBrain);

  test("TS fallback bridge and compiled Rust ABI match to <= 1e-6 USD across pricing matrix", () => {
    const bridge = createOcxCoreFallbackBridge();
    const cases: Array<{ name: string; req: UsageCostRequest; expectedTotal?: number; expectedReason?: string }> = [
      {
        name: "standard anthropic 5m + 1h cache write split",
        req: {
          usageStatus: "reported",
          usage: {
            inputTokens: 150_000,
            outputTokens: 12_000,
            cacheReadInputTokens: 90_000,
            cacheCreationInputTokens: 30_000,
            cacheCreation1hInputTokens: 10_000,
          },
          cost4: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
        },
        expectedTotal:
          (30_000 * 3 + 12_000 * 15 + 90_000 * 0.3 + 20_000 * 3.75 + 10_000 * 3.75 * (2 / 1.25)) / 1e6,
      },
      {
        name: "cachedInputTokens fallback when cacheReadInputTokens is omitted",
        req: {
          usageStatus: "reported",
          usage: {
            inputTokens: 1_000,
            outputTokens: 200,
            cachedInputTokens: 800,
            cacheCreationInputTokens: 300,
            cacheCreation1hInputTokens: 500,
          },
          cost4: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
        },
        expectedTotal: (200 * 5 + 200 * 25 + 500 * 0.5 + 300 * 6.25 * (2 / 1.25)) / 1e6,
      },
      {
        name: "token counts > 2^32 (5B input, 4.5B output, 3B cache read, 1B cache write)",
        req: {
          usageStatus: "reported",
          usage: {
            inputTokens: 5_000_000_000,
            outputTokens: 4_500_000_000,
            cacheReadInputTokens: 3_000_000_000,
            cacheCreationInputTokens: 1_000_000_000,
            cacheCreation1hInputTokens: 400_000_000,
          },
          cost4: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
        },
        expectedTotal: 76_050.0,
      },
      {
        name: "MAX_COST_TOKENS boundary accepted",
        req: {
          usageStatus: "reported",
          usage: { inputTokens: MAX_COST_TOKENS, outputTokens: 0 },
          cost4: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
        },
        expectedTotal: 2_000_000.0,
      },
      {
        name: "MAX_COST_TOKENS + 1 rejected fail-closed",
        req: {
          usageStatus: "reported",
          usage: { inputTokens: MAX_COST_TOKENS + 1, outputTokens: 0 },
          cost4: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
        },
        expectedReason: "tokens_out_of_bounds",
      },
      {
        name: "missing price from catalog",
        req: {
          usageStatus: "reported",
          usage: { inputTokens: 5_000, outputTokens: 500 },
          provider: "anthropic",
          modelId: "unknown-model",
          priceTable: [{ provider: "anthropic", modelId: "claude-opus-5-5", cost4: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } }],
        },
        expectedReason: "missing_price",
      },
      {
        name: "user overlay with explicit zero rates is authoritative",
        req: {
          usageStatus: "reported",
          usage: { inputTokens: 5_000, outputTokens: 500 },
          provider: "custom",
          modelId: "local-free",
          userOverlays: [{ provider: "custom", modelId: "local-free", cost4: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
        },
        expectedTotal: 0,
      },
      {
        name: "long-context automatic tier + stacked confirmed priority",
        req: {
          usageStatus: "reported",
          usage: { inputTokens: 280_000, outputTokens: 1_000, cacheReadInputTokens: 200_000 },
          cost4: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
          contextTier: {
            thresholdInputTokens: 272_000,
            inclusive: false,
            multiplier: { input: 2, output: 1.5, cacheRead: 2, cacheWrite: 2 },
            confirmedPriorityRelation: "stack",
          },
          confirmedFast: true,
          priorityMultiplier: 2,
        },
        expectedTotal: (80_000 * 8 + 1_000 * 30 + 200_000 * 0.8) / 1e6,
      },
      {
        name: "custom prompt-length threshold with gte boundary and lower-bound priority",
        req: {
          usageStatus: "reported",
          usage: { inputTokens: 200_000, outputTokens: 1_000 },
          cost4: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
          promptLengthPricing: {
            mode: "custom",
            thresholdTokens: 200_000,
            comparison: "gte",
            rates: { input: 6, output: 30, cacheRead: 1, cacheWrite: 0 },
          },
          contextTier: {
            thresholdInputTokens: 200_000,
            inclusive: true,
            multiplier: { input: 2, output: 2, cacheRead: 2, cacheWrite: 2 },
            confirmedPriorityRelation: "lower-bound",
          },
          confirmedFast: true,
          priorityMultiplier: 2,
        },
        expectedTotal: (200_000 * 6 + 1_000 * 30) / 1e6,
      },
      {
        name: "reasoning, audio, and image modalities",
        req: {
          usageStatus: "reported",
          usage: {
            inputTokens: 100_000,
            outputTokens: 50_000,
            reasoningOutputTokens: 200_000,
            audioInputTokens: 10_000,
            audioOutputTokens: 5_000,
            imageInputTokens: 20_000,
            imageOutputTokens: 10_000,
          },
          cost4: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0 },
          extraRates: { reasoning: 12, audioInput: 32, audioOutput: 64, imageInput: 5, imageOutput: 40 },
        },
        expectedTotal: 4.14,
      },
      {
        name: "credit billing survives invalid token breakdown",
        req: {
          usageStatus: "estimated",
          usage: { inputTokens: 100, outputTokens: 1, cacheReadInputTokens: 101, providerCredits: 1.95 },
          cost4: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
          creditPriceUsd: 0.04,
        },
        expectedTotal: 1.95 * 0.04,
      },
      {
        name: "credit over bound fails closed",
        req: {
          usageStatus: "estimated",
          usage: { inputTokens: 100, outputTokens: 10, providerCredits: MAX_PROVIDER_CREDITS + 1 },
          cost4: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
          creditPriceUsd: MAX_CREDIT_PRICE_USD,
        },
        expectedReason: "credit_unrepresentable",
      },
      {
        name: "unmeasured usage stays unpriced",
        req: {
          usageStatus: "unreported",
          usage: { inputTokens: 1_000, outputTokens: 100 },
          cost4: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
        },
        expectedReason: "unmeasured_usage",
      },
      {
        name: "negative token counts fail closed",
        req: {
          usageStatus: "reported",
          usage: { inputTokens: -1, outputTokens: 100 },
          cost4: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
        },
        expectedReason: "invalid_usage",
      },
      {
        name: "empty-string provider matches overlay consistently",
        req: {
          usageStatus: "reported",
          usage: { inputTokens: 1_000, outputTokens: 500 },
          provider: "",
          modelId: "m",
          userOverlays: [{ provider: "", modelId: "m", cost4: { input: 2, output: 4, cacheRead: 0, cacheWrite: 0 } }],
        },
        expectedTotal: 0.004,
      },
      {
        name: "direct negative tokens cannot bypass reported-cost fallback",
        req: {
          tokens: { input: -5, output: -10, cacheRead: 0, cacheWrite: 0 },
          acceptReportedCost: true,
          reportedProviderCost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0 },
        },
        expectedReason: "missing_price",
      },
    ];

    for (const tc of cases) {
      const tsRes = bridge.calculateUsageCost(tc.req);
      expect(tsRes.ok, tc.name).toBe(true);
      expect(tsRes.abiVersion).toBe(OCX_CORE_ABI_VERSION);
      const data = tsRes.data as UsageCostResponse;
      if (tc.expectedTotal !== undefined) {
        expect(data.priced, tc.name).toBe(true);
        expectWithinMicroUsd(data.cost!.total, tc.expectedTotal, tc.name);
      } else {
        expect(data.priced, tc.name).toBe(false);
        expect(data.unpricedReason, tc.name).toBe(tc.expectedReason);
      }

      const rustRes = runRustAbi("calculate_usage_cost", tc.req);
      if (rustRes) {
        expect(rustRes.ok, `rust ${tc.name}`).toBe(true);
        expect(rustRes.abiVersion).toBe(OCX_CORE_ABI_VERSION);
        const rustData = rustRes.data as UsageCostResponse;
        expect(rustData.priced, `rust priced ${tc.name}`).toBe(data.priced);
        expect(rustData.unpricedReason, `rust reason ${tc.name}`).toBe(data.unpricedReason);
        if (data.cost && rustData.cost) {
          expectWithinMicroUsd(rustData.cost.input, data.cost.input, `rust input ${tc.name}`);
          expectWithinMicroUsd(rustData.cost.output, data.cost.output, `rust output ${tc.name}`);
          expectWithinMicroUsd(rustData.cost.cacheRead, data.cost.cacheRead, `rust cacheRead ${tc.name}`);
          expectWithinMicroUsd(rustData.cost.cacheWrite, data.cost.cacheWrite, `rust cacheWrite ${tc.name}`);
          expectWithinMicroUsd(rustData.cost.total, data.cost.total, `rust total ${tc.name}`);
        }
        expect(rustData.tokens, `rust tokens ${tc.name}`).toEqual(data.tokens);
        expect(rustData.contextTier, `rust contextTier ${tc.name}`).toBe(data.contextTier);
        expect(rustData.customThresholdApplied, `rust customThreshold ${tc.name}`).toBe(data.customThresholdApplied);
        expect(rustData.priorityMultiplier, `rust priorityMultiplier ${tc.name}`).toBe(data.priorityMultiplier);
        expect(rustData.priorityLowerBound, `rust priorityLowerBound ${tc.name}`).toBe(data.priorityLowerBound);
        expect(rustData.billing, `rust billing ${tc.name}`).toEqual(data.billing);
      }
    }
  });

  test("live src/usage/{cost,entry-cost,provider-cost}.ts match identically with OCX_WASM_BRAIN off vs on", () => {
    const cost4: Cost4 = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
    const largeUsage = {
      inputTokens: 5_000_000_000,
      outputTokens: 4_500_000_000,
      cacheReadInputTokens: 3_000_000_000,
      cacheCreationInputTokens: 1_000_000_000,
      cacheCreation1hInputTokens: 400_000_000,
    };
    const customOverlays: ExpectedPriceOverlay[] = [{
      provider: "custom",
      modelId: "big-model",
      cost4,
      promptLengthPricing: {
        mode: "custom",
        thresholdTokens: 100_000,
        comparison: "gt",
        rates: { input: 6, output: 30, cacheRead: 0.6, cacheWrite: 7.5 },
      },
      source: "user",
      verifiedAt: "user-configured",
      status: "verified",
    }];
    const entry = {
      timestamp: 1_796_000_000_000,
      provider: "anthropic",
      model: "claude-opus-5-5",
      usage: { inputTokens: 120_000, outputTokens: 2_500, cacheReadInputTokens: 80_000, cacheCreationInputTokens: 10_000, cacheCreation1hInputTokens: 4_000 },
      usageStatus: "reported",
      status: 200,
      durationMs: 1_200,
    } as unknown as PersistedUsageEntry;
    const providerReadings = [
      { input: 0.125, output: 0.25, cacheRead: 0.01, cacheWrite: 0.015 },
      { input: 0.5, output: 1.0, cacheRead: 0.05, cacheWrite: 0.05 },
    ];

    const runSnapshot = () => ({
      largeNorm: normalizeCostTokens(largeUsage),
      largeCost: calculateCost(normalizeCostTokens(largeUsage)!, cost4),
      negNorm: normalizeCostTokens({ inputTokens: -5, outputTokens: 10 }),
      nanNorm: normalizeCostTokens({ inputTokens: Number.NaN, outputTokens: 10 }),
      negReasoningNorm: normalizeCostTokens({ inputTokens: 1_000, outputTokens: 100, reasoningOutputTokens: -1 }),
      customReq: estimateRequestCost(
        { provider: "custom", model: "big-model", usage: { inputTokens: 150_000, outputTokens: 1_000 }, usageStatus: "reported" },
        undefined,
        customOverlays,
      ),
      entryCost: computeEntryCost(entry),
      hitRate: calculateCacheHitRate(true, 120_000, 80_000),
      hitRateUnobserved: calculateCacheHitRate(false, 120_000, 80_000),
      providerSum: sumProviderCosts(providerReadings),
      providerSumIncomplete: sumProviderCosts([providerReadings[0], undefined]),
      providerSumNullElement: sumProviderCosts([null as unknown as undefined]),
    });

    delete process.env[OCX_WASM_BRAIN_ENV];
    resetOcxCoreBrainForTests();
    const tsDefault = runSnapshot();

    process.env[OCX_WASM_BRAIN_ENV] = "1";
    resetOcxCoreBrainForTests();
    const withBrain = runSnapshot();

    expect(withBrain.largeNorm).toEqual(tsDefault.largeNorm);
    expectWithinMicroUsd(withBrain.largeCost.total, tsDefault.largeCost.total, "largeCost total");
    expectWithinMicroUsd(withBrain.largeCost.total, 76_050.0, "largeCost exact");
    expect(withBrain.negNorm).toBeNull();
    expect(withBrain.nanNorm).toBeNull();
    expect(withBrain.negReasoningNorm).toEqual(tsDefault.negReasoningNorm);
    expect(withBrain.negReasoningNorm).toEqual({ input: 1_000, output: 100, cacheRead: 0, cacheWrite: 0 });
    expect(withBrain.customReq?.cost).toEqual(tsDefault.customReq?.cost);
    expect(withBrain.entryCost.isPriced).toBe(true);
    expectWithinMicroUsd(withBrain.entryCost.costTotal, tsDefault.entryCost.costTotal, "entryCost");
    expect(withBrain.hitRate).toBe(tsDefault.hitRate);
    expect(withBrain.hitRateUnobserved).toBeNull();
    expect(withBrain.providerSum).toEqual(tsDefault.providerSum);
    expectWithinMicroUsd(providerCostTotal(withBrain.providerSum!), 2.0, "providerSum total");
    expect(withBrain.providerSumIncomplete).toBeUndefined();
    expect(withBrain.providerSumNullElement).toBeUndefined();

    // Strict JSON shape parity: null defaulted fields and malformed PromptLengthPricing.Custom rejected by both.
    const bridge = createOcxCoreFallbackBridge();
    const invalidPayloads: unknown[] = [
      { usageStatus: null, usage: { inputTokens: 10, outputTokens: 1 } },
      { confirmedFast: null, usage: { inputTokens: 10, outputTokens: 1 } },
      { acceptReportedCost: null, usage: { inputTokens: 10, outputTokens: 1 } },
      {
        usage: { inputTokens: 200_000, outputTokens: 100 },
        cost4: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        promptLengthPricing: { mode: "custom", thresholdTokens: 100_000, comparison: "gt", rates: [2, 3, 0, 0] },
      },
      {
        usage: { inputTokens: 200_000, outputTokens: 100 },
        cost4: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        promptLengthPricing: { mode: "custom", thresholdTokens: 100_000, comparison: { gt: null }, rates: { input: 2, output: 3, cacheRead: 0, cacheWrite: 0 } },
      },
    ];
    for (const bad of invalidPayloads) {
      const tsBad = JSON.parse(bridge.dispatchRawJson(JSON.stringify({ op: "calculate_usage_cost", payload: bad }))) as { ok: boolean; error?: { code: string } };
      expect(tsBad.ok).toBe(false);
      expect(tsBad.error?.code).toBe("invalid_json");
      const rustBad = runRustAbi("calculate_usage_cost", bad) as { ok: boolean; error?: { code: string } } | null;
      if (rustBad) {
        expect(rustBad.ok).toBe(false);
        expect(rustBad.error?.code).toBe("invalid_json");
      }
    }

    const rustSum = runRustAbi("sum_provider_costs", { readings: providerReadings });
    if (rustSum) {
      expect(rustSum.ok).toBe(true);
      const rustData = rustSum.data as { cost?: Cost4; total?: number };
      expect(rustData.cost).toEqual(tsDefault.providerSum);
      expectWithinMicroUsd(rustData.total!, 2.0, "rust sum_provider_costs");
    }
  });
});
