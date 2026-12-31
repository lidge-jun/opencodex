import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { costResult } from "../../src/server/management/request-log-metrics";
import { aggregateAttemptUsage } from "../../src/server/request-log-attempt-usage";
import { estimateAttemptCost, estimateComboCost, estimateRequestCost, resolveMatchedPrice } from "../../src/usage/cost";
import { normalizePersistedUsageRow, type PersistedUsageAttempt } from "../../src/usage/log";
import { refreshPriceCatalogs } from "../../src/usage/price-catalog";
import { registerProviderPricing } from "../../src/usage/provider-pricing";
import { refreshUserCostOverlays, userCostOverlayVersion } from "../../src/usage/user-cost-overlays";
import type { OcxConfig } from "../../src/types";
import { installCatalogSandbox, MODELS_DEV_URL } from "../helpers/price-catalog-fixtures";

const sandbox = installCatalogSandbox();
const USAGE = { inputTokens: 1_000_000, outputTokens: 1_000_000, cachedInputTokens: 0, cacheCreationInputTokens: 0 };
const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function configure(providers: Record<string, Record<string, unknown>>): void {
  refreshUserCostOverlays({
    port: 0,
    defaultProvider: Object.keys(providers)[0] ?? "none",
    providers: Object.fromEntries(Object.entries(providers).map(([name, extra]) =>
      [name, { adapter: "openai-chat", baseUrl: "https://relay.example.invalid/v1", models: [], ...extra }])),
  } as unknown as OcxConfig);
}

async function loadCatalog(): Promise<void> {
  sandbox.feeds.serve(MODELS_DEV_URL, {
    deepseek: { models: { "zephyr-flash-2": { cost: { input: 0.1, output: 0.4 } } } },
    openai: { models: { "gpt-6.1-terra": { cost: { input: 99, output: 99 } } } },
  });
  await refreshPriceCatalogs();
}

describe("price resolution tiers", () => {
  test("a catalog price is a verified-derived estimate and names its source", async () => {
    configure({ acme: {} });
    await loadCatalog();
    const price = resolveMatchedPrice("acme", "zephyr-flash-2")!;
    expect(price).toMatchObject({ source: "models-dev", status: "verified-derived", cost4: { input: 0.1, output: 0.4 }, sourceRef: "https://models.dev/api.json" });
    expect(Date.parse(price.verifiedAt!)).not.toBeNaN();
    const estimate = estimateRequestCost({ provider: "acme", model: "zephyr-flash-2", usage: USAGE, usageStatus: "reported" })!;
    expect(estimate.estimated).toBe(true);
    expect(estimate.cost.total).toBeCloseTo(0.5, 9);
    expect(resolveMatchedPrice("acme", "unknown-model-9")).toBeNull();
  });

  test("OpenRouter prices a model models.dev does not list", async () => {
    configure({ acme: {} });
    await refreshPriceCatalogs();
    expect(resolveMatchedPrice("acme", "orb-only-7")).toMatchObject({ source: "openrouter", status: "verified-derived" });
  });

  test("a manual price beats the catalog, and manual zero rates still win", async () => {
    configure({ acme: { modelCosts: { "zephyr-flash-2": { input: 7, output: 9, cacheRead: 0, cacheWrite: 0 } } } });
    await loadCatalog();
    expect(resolveMatchedPrice("acme", "zephyr-flash-2")).toMatchObject({ source: "user", cost4: { input: 7, output: 9 } });
    configure({ acme: { modelCosts: { "zephyr-flash-2": ZERO } } });
    const free = resolveMatchedPrice("acme", "zephyr-flash-2")!;
    expect(free.source).toBe("user");
    expect(free.cost4).toEqual(ZERO);
  });

  test("an official price beats the catalog", async () => {
    configure({});
    await loadCatalog();
    const price = resolveMatchedPrice("openai-apikey", "gpt-6.1-terra")!;
    expect(["expected", "jawcode"]).toContain(price.source);
    expect(price.cost4.input).toBe(1);
  });

  test("allowModelLevelFallback: false skips the catalog", async () => {
    configure({ acme: {} });
    await loadCatalog();
    expect(resolveMatchedPrice("acme", "zephyr-flash-2", undefined, undefined, { allowModelLevelFallback: false })).toBeNull();
    expect(resolveMatchedPrice("acme", "zephyr-flash-2")?.source).toBe("models-dev");
  });

  test("a matching vendor prefix and the cn: channel prefix reach the catalog price, while cross-vendor prefixes stay unpriced", async () => {
    configure({ acme: {} });
    await loadCatalog();
    for (const id of ["cn:zephyr-flash-2", "deepseek/zephyr-flash-2", "Zephyr.Flash.2"]) {
      expect(resolveMatchedPrice("acme", id)?.cost4.input, id).toBe(0.1);
    }
    expect(resolveMatchedPrice("acme", "openai/zephyr-flash-2")).toBeNull();
    expect(resolveMatchedPrice("acme", "zd/zephyr-flash-2")).toBeNull();
    expect(resolveMatchedPrice("acme", "qwen3:8b")).toBeNull();
  });
});

describe("provider pricing", () => {
  const MODEL = "zephyr-flash-2";
  const REFERENCE = { provider: "anthropic", modelId: "claude-haiku-5-5" };
  const BILL = { input: 0.25, output: 0.5, cacheRead: 0, cacheWrite: 0 };
  let unregister: (() => void) | undefined;
  afterEach(() => unregister?.());

  test("uses the referenced compiled rate and prompt band ahead of the online catalog", async () => {
    configure({ acme: {}, anthropic: { modelCosts: { [REFERENCE.modelId]: ZERO } } });
    await loadCatalog();
    expect(resolveMatchedPrice("acme", MODEL)?.source).toBe("models-dev");
    unregister = registerProviderPricing("acme", { priceReference: id => id === MODEL ? REFERENCE : undefined });
    expect(resolveMatchedPrice("other-relay", MODEL)?.source).toBe("models-dev");
    expect(resolveMatchedPrice("acme", MODEL, undefined, undefined, { allowModelLevelFallback: false })).toBeNull();
    expect(resolveMatchedPrice("acme", MODEL)).toMatchObject({
      provider: "acme", modelId: MODEL, reference: REFERENCE, cost4: { input: 0.1, output: 0.5 },
    });

    const input = {
      provider: "acme", model: MODEL, usageStatus: "reported" as const,
      usage: { inputTokens: 150_000, outputTokens: 1_000, providerCost: BILL },
    };
    const request = estimateRequestCost(input);
    expect(request?.contextTier).toBe("long");
    expect(request?.cost.total).toBeCloseTo(0.0775, 9);
    expect(estimateAttemptCost({ ...input, ordinal: 1 })).toMatchObject({ contextTier: "long", cost: request!.cost });
    expect(estimateRequestCost({ ...input, usage: { ...input.usage, inputTokens: 100_000 } })?.contextTier).toBeUndefined();

    configure({ acme: { modelCosts: { [MODEL]: ZERO } } });
    expect(estimateRequestCost(input)?.cost.total).toBe(0);
    expect(resolveMatchedPrice("acme", MODEL)?.source).toBe("user");
    configure({ acme: {} });
    unregister();
    expect(resolveMatchedPrice("acme", MODEL)?.source).toBe("models-dev");
  });

  test("reads only the named compiled vendor and falls through when the reference is missing", async () => {
    configure({ acme: {}, "other-relay": { modelCosts: { [MODEL]: ZERO } } });
    await loadCatalog();
    unregister = registerProviderPricing("acme", { priceReference: () => ({ provider: "other-relay", modelId: MODEL }) });
    expect(resolveMatchedPrice("acme", MODEL)?.source).toBe("models-dev");
    const detachPrevious = unregister;
    unregister = registerProviderPricing("acme", {
      priceReference: () => ({ provider: "other-relay", modelId: REFERENCE.modelId }),
      skipOnlineCatalog: true,
    });
    detachPrevious();
    expect(resolveMatchedPrice("acme", MODEL)).toBeNull();
  });

  test("quarantines a throwing reference and refreshes memoized prices", async () => {
    configure({ acme: {}, "other-relay": {} });
    await loadCatalog();
    let calls = 0;
    unregister = registerProviderPricing("acme", {
      priceReference: id => {
        calls++;
        if (id === MODEL) return REFERENCE;
        throw new Error("private diagnostic");
      },
      skipOnlineCatalog: true,
      acceptReportedCost: true,
    });
    const detachOther = registerProviderPricing("other-relay", { priceReference: () => REFERENCE });
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(resolveMatchedPrice("acme", MODEL)?.reference).toEqual(REFERENCE);
      const version = userCostOverlayVersion();
      expect(resolveMatchedPrice("acme", "orb-only-7")?.source).toBe("openrouter");
      expect(userCostOverlayVersion()).not.toBe(version);
      expect(resolveMatchedPrice("acme", "orb-only-7")?.source).toBe("openrouter");
      const missing = "unknown-model-9";
      expect(resolveMatchedPrice("acme", missing)).toBeNull();
      expect(resolveMatchedPrice("acme", MODEL)?.source).toBe("models-dev");
      expect(resolveMatchedPrice("other-relay", MODEL)?.reference).toEqual(REFERENCE);
      expect(estimateRequestCost({ provider: "acme", model: missing, usageStatus: "reported",
        usage: { ...USAGE, providerCost: BILL } })).toBeNull();
      expect(calls).toBe(2);
      expect(log.mock.calls).toEqual([["[opencodex] provider pricing registration disabled: pricing_callback_exception"]]);
    } finally {
      log.mockRestore();
      detachOther();
    }
  });

  test("uses a measured reported charge only for an opted-in provider without a matched rate", async () => {
    configure({ acme: { priceMultiplier: 2 } });
    await loadCatalog();
    const input = { provider: "acme-p123abc", model: MODEL, usageStatus: "reported" as const, usage: { ...USAGE, providerCost: BILL } };
    expect(estimateRequestCost(input)?.price?.source).toBe("models-dev");
    unregister = registerProviderPricing("acme", { skipOnlineCatalog: true });
    expect(estimateRequestCost(input)).toBeNull();
    unregister = registerProviderPricing("acme", { skipOnlineCatalog: true, acceptReportedCost: true });
    const expected = { cost: { ...BILL, total: 0.75 }, estimated: true, reportedCost: true };
    expect(estimateRequestCost(input)).toMatchObject(expected);
    const attempt = { ...input, ordinal: 1 };
    expect(estimateAttemptCost(attempt)).toMatchObject(expected);
    expect(estimateComboCost([attempt, { ...attempt, ordinal: 2 }])?.cost.total).toBe(1.5);
    expect(estimateRequestCost({ ...input, provider: "other-relay", model: "unknown-model-9" })).toBeNull();
    expect(estimateRequestCost({ ...input, usageStatus: "unreported" })).toBeNull();
    expect(estimateRequestCost({ ...input, usage: USAGE })).toBeNull();
    expect(estimateRequestCost({ ...input, usage: { ...USAGE, providerCost: ZERO } })?.cost.total).toBe(0);
    for (const providerCost of [
      { ...BILL, input: -1 },
      { ...BILL, output: NaN },
      { ...BILL, output: Infinity },
      { ...BILL, input: Number.MAX_VALUE, output: Number.MAX_VALUE },
    ]) {
      expect(estimateRequestCost({ ...input, usage: { ...USAGE, providerCost } })).toBeNull();
    }
    expect(estimateAttemptCost(attempt, undefined, undefined, undefined, new Map([["acme", 1]]))).toMatchObject(expected);
    const creditAttempt = { ...attempt, usage: { ...attempt.usage, providerCredits: 1 } };
    expect(estimateAttemptCost(creditAttempt, undefined, undefined, undefined, new Map([["acme", 1]]))).toBeNull();
  });

  test("Logs only attach token-price explanations to token-priced attempts", () => {
    configure({ acme: {}, relay: { modelCosts: { [MODEL]: ZERO } } });
    unregister = registerProviderPricing("acme", { skipOnlineCatalog: true, acceptReportedCost: true });
    const charged: PersistedUsageAttempt = {
      ordinal: 1, provider: "acme", model: MODEL, adapter: "openai-chat", status: 200, durationMs: 1,
      sendCount: 1, recoveryKinds: [], usageStatus: "reported",
      usage: { inputTokens: 10, outputTokens: 2, providerCost: BILL },
    };
    const single = costResult(charged);
    expect(single).toMatchObject({ kind: "value", estimate: { reportedCost: true, cost: { total: 0.75 } }, estimateReasons: [] });
    if (single.kind !== "value") throw new Error("expected a reported charge");
    expect(single.estimate.price).toBeUndefined();

    const priced = { ...charged, ordinal: 2, provider: "relay", usage: USAGE };
    expect(costResult({ ...charged, attempts: [charged, { ...charged, ordinal: 2 }] })).toMatchObject({
      kind: "value", estimate: { reportedCost: true, cost: { total: 1.5 } }, estimateReasons: [],
    });
    for (const [attempt, reasons] of [
      [priced, ["provider_cost_overlay"]],
      [{ ...priced, usage: { inputTokens: 10, outputTokens: 2 } }, ["cache_detail_missing", "provider_cost_overlay"]],
    ] as const) {
      const combo = costResult({ ...charged, attempts: [charged, attempt] });
      expect(combo).toMatchObject({
        kind: "value", estimate: { reportedCost: true, attempts: [
          { reportedCost: true }, { price: { source: "user" } },
        ] }, estimateReasons: reasons,
      });
    }
  });

  test("a reported charge preserves the Priority floor from a token-priced leg", () => {
    configure({ acme: {}, xai: { authMode: "oauth" } });
    unregister = registerProviderPricing("acme", { skipOnlineCatalog: true, acceptReportedCost: true });
    const charged: PersistedUsageAttempt = {
      ordinal: 1, provider: "acme", model: MODEL, adapter: "openai-chat", status: 200, durationMs: 1,
      sendCount: 1, recoveryKinds: [], usageStatus: "reported", usage: { ...USAGE, providerCost: BILL },
    };
    const priority: PersistedUsageAttempt = {
      ...charged, ordinal: 2, provider: "xai", model: "grok-4.7",
      usage: { inputTokens: 300_000, outputTokens: 1_000, cacheReadInputTokens: 0 },
      tierOutcome: {
        canonical: "priority", wireKind: "service-tier", wireValue: "priority",
        fastOutcome: "applied", confirmation: "confirmed", responseServiceTier: "priority",
      },
    };
    const combo = costResult({ ...charged, attempts: [charged, priority] });
    expect(combo).toMatchObject({
      kind: "value", estimate: { reportedCost: true, priorityLowerBound: true, attempts: [
        { reportedCost: true }, { priorityLowerBound: true },
      ] }, estimateReasons: ["expected_price_overlay", "subscription_api_equivalent", "priority_lower_bound"],
    });
  });

  test("persists complete charges on requests and attempts and drops incomplete aggregates", () => {
    const attempt: PersistedUsageAttempt = {
      ordinal: 1, provider: "acme", model: MODEL, adapter: "openai-chat", status: 200, durationMs: 1,
      sendCount: 1, recoveryKinds: [], usageStatus: "reported", usage: { ...USAGE, providerCost: BILL },
    };
    const row = {
      requestId: "acme-1", timestamp: 1, provider: attempt.provider, model: MODEL, status: 200,
      durationMs: 1, usageStatus: "reported", usage: attempt.usage, attempts: [attempt],
    };
    const persisted = normalizePersistedUsageRow(row);
    expect(persisted?.usage?.providerCost).toEqual(BILL);
    expect(persisted?.attempts?.[0]?.usage?.providerCost).toEqual(BILL);
    expect(normalizePersistedUsageRow({ ...row, usage: { ...USAGE, providerCost: { input: 1 } } })?.usage).toEqual(USAGE);
    expect(aggregateAttemptUsage([attempt, { ...attempt, ordinal: 2 }]).usage?.providerCost)
      .toEqual({ input: 0.5, output: 1, cacheRead: 0, cacheWrite: 0 });
    expect(aggregateAttemptUsage([attempt, { ...attempt, ordinal: 2, usage: undefined }]).usage?.providerCost).toBeUndefined();
    expect(aggregateAttemptUsage([attempt, { ...attempt, ordinal: 2, sendCount: 0, usage: undefined }]).usage?.providerCost).toEqual(BILL);
  });
});

describe("relay price multiplier", () => {
  test("scales catalog and official prices but never a manual price", async () => {
    configure({ relay: { priceMultiplier: 2, modelCosts: { "manual-model-1": { input: 3, output: 4, cacheRead: 0, cacheWrite: 0 } } } });
    await loadCatalog();
    expect(resolveMatchedPrice("relay", "zephyr-flash-2")).toMatchObject({ source: "models-dev", multiplier: 2, cost4: { input: 0.2, output: 0.8 } });
    expect(resolveMatchedPrice("relay", "manual-model-1")).toMatchObject({ source: "user", cost4: { input: 3, output: 4 } });
    expect(resolveMatchedPrice("relay", "manual-model-1")!.multiplier).toBeUndefined();
    configure({ relay: { priceMultiplier: 0.5 }, plain: {} });
    expect(resolveMatchedPrice("relay", "gpt-6.1-terra")!.multiplier).toBe(0.5);
  });

  test("changing or removing the multiplier takes effect on the memoized price", async () => {
    configure({ relay: { priceMultiplier: 2 } });
    await loadCatalog();
    expect(resolveMatchedPrice("relay", "zephyr-flash-2")!.cost4.input).toBeCloseTo(0.2, 12);
    configure({ relay: { priceMultiplier: 10 } });
    expect(resolveMatchedPrice("relay", "zephyr-flash-2")!.cost4.input).toBeCloseTo(1, 12);
    configure({ relay: {} });
    const plain = resolveMatchedPrice("relay", "zephyr-flash-2")!;
    expect(plain.cost4.input).toBeCloseTo(0.1, 12);
    expect(plain.multiplier).toBeUndefined();
  });

  test("a pooled account label takes its provider's multiplier", async () => {
    configure({ relay: { priceMultiplier: 2 } });
    await loadCatalog();
    expect(resolveMatchedPrice("relay-p2e22d0", "zephyr-flash-2")).toMatchObject({ multiplier: 2, cost4: { input: 0.2, output: 0.8 } });
    expect(resolveMatchedPrice("relay-p2e22d0", "zephyr-flash-2")!.cost4).toEqual(resolveMatchedPrice("relay", "zephyr-flash-2")!.cost4);
  });

  test("an unset multiplier, or one on another provider, changes nothing", async () => {
    configure({ relay: { priceMultiplier: 4 }, plain: {} });
    await loadCatalog();
    expect(resolveMatchedPrice("plain", "zephyr-flash-2")!.cost4.input).toBe(0.1);
    expect(resolveMatchedPrice("plain", "zephyr-flash-2")!.multiplier).toBeUndefined();
  });

  test("the cost estimate uses the scaled rates", async () => {
    configure({ relay: { priceMultiplier: 3 } });
    await loadCatalog();
    const estimate = estimateRequestCost({ provider: "relay", model: "zephyr-flash-2", usage: USAGE, usageStatus: "reported" })!;
    expect(estimate.cost.total).toBeCloseTo(1.5, 9);
  });
});

describe("subscription API-equivalent label", () => {
  test("oauth and forward providers and Codex account identities carry apiEquivalent; key providers do not", async () => {
    configure({
      "sub-oauth": { authMode: "oauth" },
      "sub-forward": { authMode: "forward" },
      "pay-key": { authMode: "key" },
      "pay-default": {},
    });
    await loadCatalog();
    expect(resolveMatchedPrice("sub-oauth", "zephyr-flash-2")!.apiEquivalent).toBe(true);
    expect(resolveMatchedPrice("sub-forward", "zephyr-flash-2")!.apiEquivalent).toBe(true);
    expect(resolveMatchedPrice("openai-main", "gpt-6.1-terra")!.apiEquivalent).toBe(true);
    expect(resolveMatchedPrice("pay-key", "zephyr-flash-2")!.apiEquivalent).toBeUndefined();
    expect(resolveMatchedPrice("pay-default", "zephyr-flash-2")!.apiEquivalent).toBeUndefined();
  });

  test("a manual price on a subscription provider is not relabelled", async () => {
    configure({ "sub-oauth": { authMode: "oauth", modelCosts: { "zephyr-flash-2": { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } } } });
    await loadCatalog();
    expect(resolveMatchedPrice("sub-oauth", "zephyr-flash-2")!.apiEquivalent).toBeUndefined();
  });

  test("a configured key provider takes precedence over a Codex account label", async () => {
    await loadCatalog();
    expect(resolveMatchedPrice("openai-main", "zephyr-flash-2")!.apiEquivalent).toBe(true);
    configure({ "openai-main": { authMode: "key" } });
    expect(resolveMatchedPrice("openai-main", "zephyr-flash-2")!.apiEquivalent).toBeUndefined();
  });

  test("switching a provider's auth mode refreshes the label", async () => {
    configure({ flip: { authMode: "key" } });
    await loadCatalog();
    expect(resolveMatchedPrice("flip", "zephyr-flash-2")!.apiEquivalent).toBeUndefined();
    configure({ flip: { authMode: "oauth" } });
    expect(resolveMatchedPrice("flip", "zephyr-flash-2")!.apiEquivalent).toBe(true);
  });
});

describe("cost result reasons", () => {
  const entry = (provider: string, model: string) =>
    ({ provider, model, usage: USAGE, usageStatus: "reported" }) as unknown as Parameters<typeof costResult>[0];
  const reasonsOf = (provider: string, model: string): string[] => {
    const result = costResult(entry(provider, model));
    if (result.kind !== "value") throw new Error(`no estimate for ${provider}/${model}`);
    return result.estimateReasons;
  };

  test("a plain catalog price reports only online_price_catalog", async () => {
    configure({ acme: {} });
    await loadCatalog();
    const reasons = reasonsOf("acme", "zephyr-flash-2");
    expect(reasons).toContain("online_price_catalog");
    expect(reasons).not.toContain("relay_price_multiplier");
    expect(reasons).not.toContain("subscription_api_equivalent");
  });

  test("multiplier and subscription add their reasons", async () => {
    configure({ relay: { priceMultiplier: 2 }, "sub-oauth": { authMode: "oauth" } });
    await loadCatalog();
    expect(reasonsOf("relay", "zephyr-flash-2")).toEqual(expect.arrayContaining(["online_price_catalog", "relay_price_multiplier"]));
    expect(reasonsOf("sub-oauth", "zephyr-flash-2")).toEqual(expect.arrayContaining(["online_price_catalog", "subscription_api_equivalent"]));
  });

  test("a manual price carries provider_cost_overlay and none of the automatic reasons", async () => {
    configure({ relay: { priceMultiplier: 2, modelCosts: { "zephyr-flash-2": { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } } } });
    await loadCatalog();
    const reasons = reasonsOf("relay", "zephyr-flash-2");
    expect(reasons).toContain("provider_cost_overlay");
    for (const reason of ["online_price_catalog", "relay_price_multiplier", "subscription_api_equivalent"]) expect(reasons).not.toContain(reason);
  });

  test("Composer 2.5, its Fast mode and Workbuddy's Kimi K3.1 carry official prices", () => {
    configure({ cursor: {}, workbuddy: {}, openai: {} });
    expect(resolveMatchedPrice("cursor", "composer-2.5")).toMatchObject({ source: "expected", status: "verified",
      cost4: { input: 0.5, output: 2.5, cacheRead: 0.2, cacheWrite: 0.5 } });
    expect(resolveMatchedPrice("cursor", "composer-2.5-fast")).toMatchObject({ source: "expected", status: "verified",
      cost4: { input: 3, output: 15, cacheRead: 0.5, cacheWrite: 3 } });
    expect(resolveMatchedPrice("workbuddy", "cn:kimi-k3-1")).toMatchObject({ source: "expected", status: "verified-derived",
      cost4: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 } });
    expect(resolveMatchedPrice("workbuddy", "cn:kimi-k3-1")!.multiplier).toBeUndefined();
    configure({ workbuddy: { priceMultiplier: 0.5 } });
    expect(resolveMatchedPrice("workbuddy", "cn:kimi-k3-1")).toMatchObject({ multiplier: 0.5, cost4: { input: 1, output: 5 } });
  });
});
