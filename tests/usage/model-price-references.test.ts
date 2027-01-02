import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { buildRouteDecisionTrace } from "../../src/routing/trace";
import {
  estimateAttemptCost,
  estimateRequestCost,
  resolveMatchedPrice,
} from "../../src/usage/cost";
import { computeEntryCost } from "../../src/usage/entry-cost";
import { analyzeUsageLedgerFields } from "../../src/usage/ledger-field-report";
import {
  appendUsageEntry,
  readUsageEntries,
  usageAttemptCount,
  usageLogPath,
  usageTotalTokens,
  type PersistedUsageEntry,
} from "../../src/usage/log";
import { summarizeUsage } from "../helpers/usage-summary";
import { refreshUserCostOverlays, userCostOverlayVersion } from "../../src/usage/user-cost-overlays";
import { costResult } from "../../src/server/management/request-log-metrics";
import { modelRowPrice } from "../../src/server/management/model-row-price";
import {
  providerManagementConfigError,
  safeConfigDTO,
} from "../../src/server/auth-cors";
import { sanitizeModelCostsForLoad } from "../../src/config/load-degrade";

const USAGE = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadInputTokens: 0 };

let testDir = "";
let previousHome: string | undefined;

function configure(providers: Record<string, Partial<OcxProviderConfig>>): OcxConfig {
  const fullProviders = Object.fromEntries(
    Object.entries(providers).map(([name, partial]) => [
      name,
      {
        adapter: "openai-responses",
        baseUrl: "https://gateway.example.com/v1",
        ...partial,
      } as OcxProviderConfig,
    ]),
  );
  const config = {
    port: 0,
    hostname: "127.0.0.1",
    defaultProvider: Object.keys(fullProviders)[0] ?? "litellm-vps",
    providers: fullProviders,
  } as OcxConfig;
  refreshUserCostOverlays(config);
  return config;
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  testDir = mkdtempSync(join(tmpdir(), "ocx-model-price-ref-"));
  process.env.OPENCODEX_HOME = testDir;
  configure({});
});

afterEach(() => {
  configure({});
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (testDir) removeTreeWithRetry(testDir);
  testDir = "";
});

describe("providers.<name>.modelPriceReferences (#10231)", () => {
  test("3-case precedence matrix against an existing automatic match (gpt-6-luna)", () => {
    // Baseline: litellm-vps/gpt-6-luna has an automatic model-level match.
    configure({ "litellm-vps": {} });
    const automatic = resolveMatchedPrice("litellm-vps", "gpt-6-luna");
    expect(automatic).not.toBeNull();

    const composerRef = { provider: "cursor", modelId: "composer-2.5" };
    const composerCatalog = resolveMatchedPrice("cursor", "composer-2.5");
    expect(composerCatalog).not.toBeNull();
    expect(composerCatalog!.cost4).not.toEqual(automatic!.cost4);

    // Case 1: manual modelCosts wins over explicit modelPriceReferences.
    const manualRate = { input: 9.5, output: 19.5, cacheRead: 1.5, cacheWrite: 2.5 };
    configure({
      "litellm-vps": {
        modelCosts: { "gpt-6-luna": manualRate },
        modelPriceReferences: { "gpt-6-luna": composerRef },
      },
    });
    const case1Price = resolveMatchedPrice("litellm-vps", "gpt-6-luna");
    expect(case1Price).toMatchObject({
      provider: "litellm-vps",
      modelId: "gpt-6-luna",
      source: "user",
      cost4: manualRate,
    });
    const case1Est = estimateRequestCost({
      provider: "litellm-vps",
      model: "gpt-6-luna",
      usage: USAGE,
      usageStatus: "reported",
    });
    expect(case1Est?.cost.total).toBeCloseTo(29, 9);
    expect(case1Est?.price?.provider).toBe("litellm-vps");
    expect(case1Est?.price?.modelId).toBe("gpt-6-luna");

    // Case 2: valid explicit reference wins over coincidental automatic name match.
    configure({
      "litellm-vps": {
        modelPriceReferences: { "gpt-6-luna": composerRef },
      },
    });
    const case2Price = resolveMatchedPrice("litellm-vps", "gpt-6-luna");
    expect(case2Price).toMatchObject({
      provider: "litellm-vps",
      modelId: "gpt-6-luna",
      reference: composerRef,
      cost4: composerCatalog!.cost4,
      status: "verified-derived",
    });
    const case2Est = estimateRequestCost({
      provider: "litellm-vps",
      model: "gpt-6-luna",
      usage: USAGE,
      usageStatus: "reported",
    });
    expect(case2Est?.estimated).toBe(true);
    expect(case2Est?.cost.total).toBeCloseTo(
      composerCatalog!.cost4.input + composerCatalog!.cost4.output,
      9,
    );
    expect(case2Est?.price?.provider).toBe("litellm-vps");
    expect(case2Est?.price?.modelId).toBe("gpt-6-luna");

    // Case 3: invalid explicit reference stays unpriced (must NOT fall back to gpt-6-luna).
    configure({
      "litellm-vps": {
        modelPriceReferences: {
          "gpt-6-luna": { provider: "cursor", modelId: "does-not-exist" },
        },
      },
    });
    expect(resolveMatchedPrice("litellm-vps", "gpt-6-luna")).toBeNull();
    expect(estimateRequestCost({
      provider: "litellm-vps",
      model: "gpt-6-luna",
      usage: USAGE,
      usageStatus: "reported",
    })).toBeNull();
    expect(estimateAttemptCost({
      ordinal: 1,
      provider: "litellm-vps",
      model: "gpt-6-luna",
      usage: USAGE,
      usageStatus: "reported",
    })).toBeNull();
  });

  test("prices slash gateway model IDs via modelPriceReferences and updates modelRowPrice", () => {
    configure({ "litellm-vps": {} });
    expect(resolveMatchedPrice("litellm-vps", "cursor/composer-2.5")).toBeNull();
    expect(modelRowPrice("litellm-vps", "cursor/composer-2.5")).toBeUndefined();

    const versionBefore = userCostOverlayVersion();
    configure({
      "litellm-vps": {
        modelPriceReferences: {
          "cursor/composer-2.5": { provider: "cursor", modelId: "composer-2.5" },
        },
      },
    });
    expect(userCostOverlayVersion()).toBeGreaterThan(versionBefore);

    const matched = resolveMatchedPrice("litellm-vps", "cursor/composer-2.5");
    expect(matched).toMatchObject({
      provider: "litellm-vps",
      modelId: "cursor/composer-2.5",
      reference: { provider: "cursor", modelId: "composer-2.5" },
      status: "verified-derived",
    });
    expect(matched?.cost4).toEqual(resolveMatchedPrice("cursor", "composer-2.5")!.cost4);
    expect(modelRowPrice("litellm-vps", "cursor/composer-2.5")).toMatchObject({
      source: "official",
      ...matched!.cost4,
    });
  });

  test("historical ledger rows keep their original estimate with no retroactive repricing", () => {
    const now = Date.now();
    const baseEntry = (id: string, model: string): PersistedUsageEntry => ({
      requestId: id,
      timestamp: now,
      provider: "litellm-vps",
      model,
      status: 200,
      durationMs: 500,
      usageStatus: "reported",
      usage: USAGE,
    });

    // 1. Historical row written BEFORE modelPriceReferences was configured stays unpriced.
    configure({ "litellm-vps": {} });
    appendUsageEntry(baseEntry("req-historical-unpriced", "cursor/composer-2.5"));

    const composerCatalog = resolveMatchedPrice("cursor", "composer-2.5")!;
    const expectedComposerTotal = composerCatalog.cost4.input + composerCatalog.cost4.output;
    configure({
      "litellm-vps": {
        modelPriceReferences: {
          "cursor/composer-2.5": { provider: "cursor", modelId: "composer-2.5" },
          "gpt-6-luna": { provider: "cursor", modelId: "nonexistent-model" },
        },
      },
    });
    appendUsageEntry(baseEntry("req-new-referenced", "cursor/composer-2.5"));
    appendUsageEntry(baseEntry("req-new-invalid-ref", "gpt-6-luna"));

    // Remove/change modelPriceReferences later — historical rows MUST keep their ingestion-time pricing!
    configure({
      "litellm-vps": {
        modelPriceReferences: {
          "cursor/composer-2.5": { provider: "anthropic", modelId: "claude-opus-5-6" },
        },
      },
    });

    const rows = readUsageEntries();
    const byId = new Map(rows.map(r => [r.requestId, r]));

    // Historical pre-reference row remains unpriced (no retroactive repricing).
    const oldRow = byId.get("req-historical-unpriced")!;
    expect(computeEntryCost(oldRow).isPriced).toBe(false);
    expect(costResult(oldRow).kind).toBe("unavailable");

    // Row logged with valid reference keeps its original Composer estimate even after config changed.
    const refRow = byId.get("req-new-referenced")!;
    const refCost = computeEntryCost(refRow);
    expect(refCost.isPriced).toBe(true);
    expect(refCost.costTotal).toBeCloseTo(expectedComposerTotal, 9);
    const refLog = costResult(refRow);
    expect(refLog.kind).toBe("value");
    if (refLog.kind === "value") {
      expect(refLog.estimate.cost.total).toBeCloseTo(expectedComposerTotal, 9);
      expect(refLog.estimate.price?.reference).toEqual({ provider: "cursor", modelId: "composer-2.5" });
    }

    // Row logged with invalid reference stays unpriced even after config removed the invalid ref!
    configure({ "litellm-vps": {} });
    const invalidRow = byId.get("req-new-invalid-ref")!;
    expect(computeEntryCost(invalidRow).isPriced).toBe(false);
    expect(costResult(invalidRow).kind).toBe("unavailable");

    // Summary totals reflect exactly one priced row (the valid referenced one) and two unpriced rows.
    const report = summarizeUsage(rows, "all", now);
    expect(report.summary.pricedRequests).toBe(1);
    expect(report.summary.unpricedRequests).toBe(2);
    expect(report.summary.estimatedCostUsd).toBeCloseTo(expectedComposerTotal, 9);
  });

  test("validates, degrades on load, and sanitizes modelPriceReferences for display", () => {
    expect(providerManagementConfigError("litellm-vps", {
      adapter: "openai-responses",
      baseUrl: "https://gateway.example.com/v1",
      modelPriceReferences: {
        "cursor/composer-2.5": { provider: "cursor", modelId: "composer-2.5" },
      },
    })).toBeNull();

    expect(providerManagementConfigError("litellm-vps", {
      adapter: "openai-responses",
      baseUrl: "https://gateway.example.com/v1",
      modelPriceReferences: {
        "cursor/composer-2.5": { provider: "", modelId: "composer-2.5" },
      },
    })).not.toBeNull();

    expect(providerManagementConfigError("litellm-vps", {
      adapter: "openai-responses",
      baseUrl: "https://gateway.example.com/v1",
      modelPriceReferences: {
        "cursor/composer-2.5": { provider: "cursor", modelId: "composer-2.5", apiKey: "sk-secret" },
      },
    })).not.toBeNull();

    const rawConfig: Record<string, unknown> = {
      providers: {
        "litellm-vps": {
          adapter: "openai-responses",
          baseUrl: "https://gateway.example.com/v1",
          modelPriceReferences: {
            "cursor/composer-2.5": { provider: "cursor", modelId: "composer-2.5" },
            "bad-model": { provider: 123, modelId: "" },
          },
        },
      },
    };
    const warnings: string[] = [];
    sanitizeModelCostsForLoad(rawConfig, msg => warnings.push(msg));
    expect(warnings.length).toBeGreaterThan(0);
    expect((rawConfig.providers as Record<string, any>)["litellm-vps"].modelPriceReferences).toEqual({
      "cursor/composer-2.5": { provider: "cursor", modelId: "composer-2.5" },
    });

    const secretShapedKey = ["sk-ant-", "api03-", "x".repeat(24)].join("");
    const dto = safeConfigDTO(configure({
      "litellm-vps": {
        modelPriceReferences: {
          "cursor/composer-2.5": { provider: "cursor", modelId: "composer-2.5" },
          [secretShapedKey]: { provider: "cursor", modelId: "composer-2.5" },
        },
      },
    }));
    expect(dto.providers["litellm-vps"]?.modelPriceReferences).toEqual({
      "cursor/composer-2.5": { provider: "cursor", modelId: "composer-2.5" },
    });
  });

  test("omits redundant pricing and default trace fields on newly written rows with full read/cost/token/attempt parity", () => {
    const now = Date.now();
    configure({
      "litellm-vps": {
        modelPriceReferences: {
          "cursor/composer-2.5": { provider: "cursor", modelId: "composer-2.5" },
        },
      },
    });
    const composerCatalog = resolveMatchedPrice("cursor", "composer-2.5")!;
    const expectedTotal = composerCatalog.cost4.input + composerCatalog.cost4.output;

    const defaultTrace = buildRouteDecisionTrace({
      requestedModel: "cursor/composer-2.5",
      routeKind: "explicit-provider",
      selected: { provider: "litellm-vps", model: "cursor/composer-2.5", reason: "explicit-provider-namespace" },
      now,
    });
    const nonDefaultTrace = buildRouteDecisionTrace({
      requestedModel: "combo/work",
      routeKind: "combo",
      requirements: [{ id: "tools", expected: true, actual: true, outcome: "satisfied" }],
      candidates: [
        { provider: "openai", model: "gpt-5", eligible: false, exclusions: [{ code: "cooldown" }] },
        { provider: "litellm-vps", model: "cursor/composer-2.5", eligible: true, exclusions: [] },
      ],
      selected: { provider: "litellm-vps", model: "cursor/composer-2.5", reason: "combo-pick", candidateIndex: 1 },
      now,
    });

    appendUsageEntry({
      requestId: "req-attempts-compact",
      timestamp: now,
      provider: "litellm-vps",
      model: "cursor/composer-2.5",
      status: 200,
      durationMs: 420,
      usageStatus: "reported",
      usage: USAGE,
      totalTokens: 2_000_000,
      attempts: [
        { ordinal: 1, provider: "litellm-vps", model: "cursor/composer-2.5", adapter: "openai-responses", status: 429, durationMs: 80, sendCount: 1, recoveryKinds: [], usageStatus: "unreported" },
        { ordinal: 2, provider: "litellm-vps", model: "cursor/composer-2.5", adapter: "openai-responses", status: 200, durationMs: 340, sendCount: 1, recoveryKinds: [], usageStatus: "reported", usage: USAGE, totalTokens: 2_000_000 },
      ],
      routeDecision: defaultTrace,
    });

    appendUsageEntry({
      requestId: "req-non-default-preserved",
      timestamp: now + 1,
      provider: "litellm-vps",
      model: "cursor/composer-2.5",
      status: 200,
      durationMs: 300,
      usageStatus: "reported",
      usage: USAGE,
      totalTokens: 2_000_000,
      attempts: [
        { ordinal: 1, provider: "litellm-vps", model: "cursor/composer-2.5", adapter: "openai-responses", status: 200, durationMs: 300, sendCount: 2, recoveryKinds: ["rate-limit-429"], usageStatus: "reported", usage: USAGE, totalTokens: 2_000_000 },
      ],
      routeDecision: nonDefaultTrace,
    });

    appendUsageEntry({
      requestId: "req-no-attempts-unmeasured",
      timestamp: now + 2,
      provider: "litellm-vps",
      model: "cursor/composer-2.5",
      status: 503,
      durationMs: 50,
      usageStatus: "unreported",
    });

    const rawLines = readFileSync(usageLogPath(), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const rawCompact = rawLines[0]!;
    expect(rawCompact.priceReferenceSnapshot).toBeUndefined();
    expect(rawCompact.attempts[0].priceReferenceSnapshot).toBeUndefined();
    expect(rawCompact.attempts[0].recoveryKinds).toBeUndefined();
    expect(rawCompact.attempts[1].priceReferenceSnapshot).toBeDefined();
    expect(rawCompact.attempts[1].recoveryKinds).toBeUndefined();
    expect(rawCompact.routeDecision.requirements).toBeUndefined();
    expect(rawCompact.routeDecision.candidates[0].exclusions).toBeUndefined();
    expect(rawCompact.routeDecision.selected.candidateIndex).toBeUndefined();

    const rawNonDefault = rawLines[1]!;
    expect(rawNonDefault.attempts[0].recoveryKinds).toEqual(["rate-limit-429"]);
    expect(rawNonDefault.routeDecision.requirements).toHaveLength(1);
    expect(rawNonDefault.routeDecision.candidates[0].exclusions).toEqual([{ code: "cooldown" }]);
    expect(rawNonDefault.routeDecision.candidates[1].exclusions).toBeUndefined();
    expect(rawNonDefault.routeDecision.selected.candidateIndex).toBe(1);

    expect(rawLines[2]!.priceReferenceSnapshot).toBeUndefined();

    const report = analyzeUsageLedgerFields({ ledgerPath: usageLogPath() });
    expect(report.fields.find(f => f.field === "priceReferenceSnapshot")).toBeUndefined();

    // Clear live config so pricing must come from persisted snapshots.
    configure({});
    const rows = readUsageEntries();
    expect(rows).toHaveLength(3);
    const compactRow = rows[0]!;
    expect(compactRow.routeDecision).toEqual(defaultTrace);
    expect(compactRow.attempts![0]!.recoveryKinds).toEqual([]);
    expect(compactRow.attempts![1]!.recoveryKinds).toEqual([]);
    expect(usageAttemptCount(compactRow)).toBe(2);
    expect(usageTotalTokens(compactRow.usage)).toBe(2_000_000);
    expect(computeEntryCost(compactRow).costTotal).toBeCloseTo(expectedTotal, 9);

    const nonDefaultRow = rows[1]!;
    expect(nonDefaultRow.routeDecision).toEqual(nonDefaultTrace);
    expect(nonDefaultRow.attempts![0]!.recoveryKinds).toEqual(["rate-limit-429"]);
    expect(computeEntryCost(nonDefaultRow).costTotal).toBeCloseTo(expectedTotal, 9);
    const nonDefaultMetric = costResult(nonDefaultRow);
    expect(nonDefaultMetric.kind).toBe("value");
    if (nonDefaultMetric.kind === "value") expect(nonDefaultMetric.estimate.cost.total).toBeCloseTo(expectedTotal, 9);

    const summary = summarizeUsage(rows, "all", now + 2);
    expect(summary.summary.pricedRequests).toBe(2);
    expect(summary.summary.unmeteredRequests).toBe(1);
    expect(summary.summary.estimatedCostUsd).toBeCloseTo(expectedTotal * 2, 9);
  });
});
