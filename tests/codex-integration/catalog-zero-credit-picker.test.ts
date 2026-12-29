import { afterEach, describe, expect, test } from "bun:test";
import { clearCachedProviderQuotas, setCachedProviderQuotaForTests, replaceCachedProviderQuotas, providerQuotaRoutingBinding, type ProviderQuotaRoutingEvidence } from "../../src/providers/quota-routing-cache";
import { clearModelCache, setCached } from "../../src/codex/model-cache";
import { comboExclusion, comboTargetSkipTrigger, pickComboTarget, quotaInactiveReason } from "../../src/combos/resolve";
import { comboDestinationQuotaExhausted } from "../../src/router";
import { OPENCODE_GO_BASE_URL } from "../../src/types/opencode-go";
import { buildCatalogEntries, CATALOG_INACTIVE_REASON_FIELD, deriveEntry } from "../../src/codex/catalog/sync";
import type { RawEntry } from "../../src/codex/catalog/parsing";
import type { OcxConfig } from "../../src/types";
import type { ProviderQuotaReport, ProviderQuota } from "../../src/providers/quota";

const NOW = Date.now();

function exhausted(updatedAt = NOW): ProviderQuota {
  return { updatedAt, creditsUsd: { remaining: 0, percent: 100, unlimited: false } } as ProviderQuota;
}

function funded(updatedAt = NOW): ProviderQuota {
  return { updatedAt, creditsUsd: { remaining: 12.5, percent: 40, unlimited: false } } as ProviderQuota;
}

function goConfig(name = "opencode-go"): OcxConfig {
  return {
    port: 10100,
    providers: {
      [name]: { adapter: "openai-chat", baseUrl: OPENCODE_GO_BASE_URL, apiKey: "sk-go" },
    },
    defaultProvider: name,
  } as OcxConfig;
}

function config(extra: Partial<OcxConfig> = {}): OcxConfig {
  return {
    port: 10100,
    providers: {
      alpha: { adapter: "openai-chat", baseUrl: "https://alpha.example.test/v1", apiKey: "sk-a" },
      beta: { adapter: "openai-chat", baseUrl: "https://beta.example.test/v1", apiKey: "sk-b" },
    },
    ...extra,
  } as OcxConfig;
}

afterEach(() => { clearCachedProviderQuotas(); clearModelCache(); });

describe("quota-inactive catalog rows (#1711)", () => {
  test("a single provider out of credit marks the row no_credit", () => {
    setCachedProviderQuotaForTests("alpha", exhausted());
    expect(quotaInactiveReason(config(), [{ provider: "alpha" }], NOW)).toBe("no_credit");
  });

  test("a model-scoped window only marks the row inactive for its own family", () => {
    setCachedProviderQuotaForTests("alpha", {
      updatedAt: NOW,
      customWindows: [{ label: "Opus", percent: 100, scope: "model" }],
    } as ProviderQuota);
    expect(quotaInactiveReason(config(), [{ provider: "alpha", model: "claude-sonnet-5" }], NOW)).toBeUndefined();
    expect(quotaInactiveReason(config(), [{ provider: "alpha", model: "claude-opus-5" }], NOW)).toBe("no_credit");
  });

  test("display-only reports cannot mark a catalog row inactive", () => {
    replaceCachedProviderQuotas([{ provider: "alpha", label: "Alpha", source: "display", quota: exhausted(), updatedAt: NOW }]);
    expect(quotaInactiveReason(config(), [{ provider: "alpha" }], NOW)).toBeUndefined();
  });

  test.each(["apiKey", "baseUrl", "adapter"] as const)("bound evidence stops marking inactivity after %s changes", field => {
    const current = config();
    const provider = current.providers.alpha!;
    const report: ProviderQuotaReport = { provider: "alpha", label: "Alpha", source: "inference", quota: exhausted(), updatedAt: NOW };
    const binding = providerQuotaRoutingBinding("alpha", provider);
    expect(binding).not.toBeNull();
    const evidence = new WeakMap<ProviderQuotaReport, ProviderQuotaRoutingEvidence>();
    evidence.set(report, { quota: report.quota, binding: binding! });
    replaceCachedProviderQuotas([report], evidence);
    expect(quotaInactiveReason(current, [{ provider: "alpha" }], NOW)).toBe("no_credit");
    if (field === "apiKey") provider.apiKey = "changed-key";
    else if (field === "baseUrl") provider.baseUrl = "https://changed.example.test/v1";
    else provider.adapter = "openai-responses";
    expect(quotaInactiveReason(current, [{ provider: "alpha" }], NOW)).toBeUndefined();
  });

  test.each([NOW - 30 * 60_000, NOW + 1, -1, Number.NaN])("invalid or exactly expired evidence is unknown: %s", updatedAt => {
    setCachedProviderQuotaForTests("alpha", exhausted(updatedAt));
    expect(quotaInactiveReason(config(), [{ provider: "alpha" }], NOW)).toBeUndefined();
  });

  test("a refill clears the field", () => {
    setCachedProviderQuotaForTests("alpha", funded());
    expect(quotaInactiveReason(config(), [{ provider: "alpha" }], NOW)).toBeUndefined();
  });

  test("a combo needs EVERY usable target exhausted", () => {
    const targets = [{ provider: "alpha" }, { provider: "beta" }];
    setCachedProviderQuotaForTests("alpha", exhausted());
    setCachedProviderQuotaForTests("beta", funded());
    // One target can still serve, so the combo is serviceable — the same conclusion the request
    // path reaches when it hops past the exhausted target.
    expect(quotaInactiveReason(config(), targets, NOW)).toBeUndefined();
    setCachedProviderQuotaForTests("beta", exhausted());
    expect(quotaInactiveReason(config(), targets, NOW)).toBe("no_credit");
  });

  test("a stale cache entry is not exhaustion evidence", () => {
    setCachedProviderQuotaForTests("alpha", exhausted(NOW - 31 * 60_000));
    expect(quotaInactiveReason(config(), [{ provider: "alpha" }], NOW)).toBeUndefined();
  });

  test("percent below 100 is not exhaustion, even at zero remaining", () => {
    setCachedProviderQuotaForTests("alpha", {
      updatedAt: NOW,
      creditsUsd: { remaining: 0, percent: 40, unlimited: false },
    } as ProviderQuota);
    expect(quotaInactiveReason(config(), [{ provider: "alpha" }], NOW)).toBeUndefined();
  });

  test("a spent Go allowance does not block a free model, and still blocks a paid one", () => {
    const cfg = goConfig();
    setCachedProviderQuotaForTests("opencode-go", { updatedAt: NOW, weeklyPercent: 100, weeklyResetAt: NOW + 60_000 });
    const free = { provider: "opencode-go", model: "muse-ember-1.1-free" };
    const paid = { provider: "opencode-go", model: "kimi-k3" };
    const unknown = { provider: "opencode-go", model: "unknown-new-model" };
    for (const model of ["beam-contributor", "iceman-contributor-free", "muse-ember-1.1-free", "subq-savant-1.4-free"]) {
      const target = { provider: "opencode-go", model };
      expect(quotaInactiveReason(cfg, [target], NOW)).toBeUndefined();
      expect(comboDestinationQuotaExhausted(cfg, target, NOW)).toBe(false);
    }
    expect(quotaInactiveReason(cfg, [paid], NOW)).toBe("no_credit");
    expect(quotaInactiveReason(cfg, [unknown], NOW)).toBe("no_credit");
    expect(comboTargetSkipTrigger(cfg, free, NOW)).toBe("unavailable");
    expect(comboTargetSkipTrigger(cfg, paid, NOW)).toBe("quota_exhausted");
    expect(comboDestinationQuotaExhausted(cfg, paid, NOW)).toBe(true);
    expect(comboDestinationQuotaExhausted(cfg, unknown, NOW)).toBe(true);

    const renamed = goConfig("go-main");
    const renamedFree = { provider: "go-main", model: "subq-savant-1.4-free" };
    const nestedPrefix = { provider: "go-main", model: "OpenCode-Go/subq-savant-1.4-free" };
    setCachedProviderQuotaForTests("go-main", { updatedAt: NOW, fiveHourPercent: 100, fiveHourResetAt: NOW + 60_000 });
    expect(quotaInactiveReason(renamed, [renamedFree], NOW)).toBeUndefined();
    expect(comboDestinationQuotaExhausted(renamed, renamedFree, NOW)).toBe(false);
    expect(quotaInactiveReason(renamed, [nestedPrefix], NOW)).toBe("no_credit");
    expect(comboDestinationQuotaExhausted(renamed, nestedPrefix, NOW)).toBe(true);
    expect(quotaInactiveReason(cfg, [{ provider: "opencode-go", model: "opencode-go/muse-ember-1.1-free" }], NOW)).toBe("no_credit");
    expect(comboDestinationQuotaExhausted(cfg, { provider: "opencode-go", model: "opencode-go/muse-ember-1.1-free" }, NOW)).toBe(true);

    setCachedProviderQuotaForTests("alpha", { updatedAt: NOW, weeklyPercent: 100, weeklyResetAt: NOW + 60_000 });
    expect(quotaInactiveReason(config(), [{ provider: "alpha", model: "muse-ember-1.1-free" }], NOW)).toBe("no_credit");

    const spoofed = goConfig("go-spoofed");
    spoofed.providers["go-spoofed"]!.baseUrl = "https://spoofed.example.test/v1";
    const spoofedFree = { provider: "go-spoofed", model: "muse-ember-1.1-free" };
    setCachedProviderQuotaForTests("go-spoofed", { updatedAt: NOW, monthlyPercent: 100, monthlyResetAt: NOW + 60_000 });
    expect(quotaInactiveReason(spoofed, [spoofedFree], NOW)).toBe("no_credit");
    expect(comboDestinationQuotaExhausted(spoofed, spoofedFree, NOW)).toBe(true);

    setCachedProviderQuotaForTests("opencode-go", {
      updatedAt: NOW,
      weeklyPercent: 100,
      creditsUsd: { remaining: 0, percent: 100, unlimited: false },
    } as ProviderQuota);
    expect(quotaInactiveReason(cfg, [free], NOW)).toBe("no_credit");
    expect(comboDestinationQuotaExhausted(cfg, free, NOW)).toBe(true);

    setCachedProviderQuotaForTests("opencode-go", {
      updatedAt: NOW,
      weeklyPercent: 100,
      customWindows: [{ label: "Burst", percent: 100, resetAt: NOW + 60_000 }],
    } as ProviderQuota);
    expect(quotaInactiveReason(cfg, [free], NOW)).toBe("no_credit");
    expect(comboDestinationQuotaExhausted(cfg, free, NOW)).toBe(true);
  });

  test("combo selection keeps a free-model alias and its native id, and still stops a paid model", () => {
    const cfg = goConfig();
    cfg.providers["opencode-go"]!.modelAliases = { "muse-ember-1.1-free": "ember" };
    cfg.combos = {
      alias: { strategy: "priority", targets: [{ provider: "opencode-go", model: "ember" }] },
      native: { strategy: "priority", targets: [{ provider: "opencode-go", model: "muse-ember-1.1-free" }] },
      paid: { strategy: "priority", targets: [{ provider: "opencode-go", model: "kimi-k3" }] },
      quotaOnly: { strategy: "priority", quotaOnlyFallback: true, targets: [{ provider: "opencode-go", model: "ember" }] },
    } as OcxConfig["combos"];
    setCachedProviderQuotaForTests("opencode-go", { updatedAt: NOW, weeklyPercent: 100, weeklyResetAt: NOW + 60_000 });
    expect(pickComboTarget(cfg, "alias", { now: NOW })?.target.model).toBe("ember");
    expect(pickComboTarget(cfg, "native", { now: NOW })?.target.model).toBe("muse-ember-1.1-free");
    expect(pickComboTarget(cfg, "paid", { now: NOW })).toBeNull();
    expect(comboExclusion(cfg, "paid", undefined, NOW).diagnostics.cause).toBe("quota");
    expect(pickComboTarget(cfg, "quotaOnly", {
      now: NOW,
      quotaExhausted: (target, now) => comboDestinationQuotaExhausted(cfg, target, now),
    })?.target.model).toBe("ember");
  });

  test("a paid native id keeps its exclusion when a free model's alias spells that id", () => {
    const cfg = goConfig();
    cfg.providers["opencode-go"]!.modelAliases = { "muse-ember-1.1-free": "kimi-k3" };
    cfg.combos = {
      paid: { strategy: "priority", targets: [{ provider: "opencode-go", model: "kimi-k3" }] },
      free: { strategy: "priority", targets: [{ provider: "opencode-go", model: "muse-ember-1.1-free" }] },
    } as OcxConfig["combos"];
    setCachedProviderQuotaForTests("opencode-go", { updatedAt: NOW, weeklyPercent: 100, weeklyResetAt: NOW + 60_000 });
    expect(pickComboTarget(cfg, "paid", { now: NOW })).toBeNull();
    expect(comboDestinationQuotaExhausted(cfg, { provider: "opencode-go", model: "kimi-k3" }, NOW)).toBe(true);
    expect(pickComboTarget(cfg, "free", { now: NOW })?.target.model).toBe("muse-ember-1.1-free");
    expect(comboDestinationQuotaExhausted(cfg, { provider: "opencode-go", model: "muse-ember-1.1-free" }, NOW)).toBe(false);
  });

  test("a vendor segment in a native id does not inherit the free-model exemption", () => {
    const cfg = goConfig();
    cfg.combos = {
      vendor: { strategy: "priority", targets: [{ provider: "opencode-go", model: "vendor/muse-ember-1.1-free" }] },
      free: { strategy: "priority", targets: [{ provider: "opencode-go", model: "muse-ember-1.1-free" }] },
    } as OcxConfig["combos"];
    setCachedProviderQuotaForTests("opencode-go", { updatedAt: NOW, weeklyPercent: 100, weeklyResetAt: NOW + 60_000 });
    expect(pickComboTarget(cfg, "vendor", { now: NOW })).toBeNull();
    expect(comboDestinationQuotaExhausted(cfg, { provider: "opencode-go", model: "vendor/muse-ember-1.1-free" }, NOW)).toBe(true);
    expect(pickComboTarget(cfg, "free", { now: NOW })?.target.model).toBe("muse-ember-1.1-free");
  });

  test("a template alias of a configured free model stays eligible", () => {
    const cfg = goConfig();
    const provider = cfg.providers["opencode-go"]!;
    provider.alias = "go";
    provider.models = ["muse-ember-1.1-free"];
    provider.aliasTemplate = "{providerAlias}-{modelBasename}";
    cfg.combos = {
      templated: { strategy: "priority", targets: [{ provider: "opencode-go", model: "go-muse-ember-1.1-free" }] },
    } as OcxConfig["combos"];
    setCachedProviderQuotaForTests("opencode-go", { updatedAt: NOW, weeklyPercent: 100, weeklyResetAt: NOW + 60_000 });
    expect(pickComboTarget(cfg, "templated", { now: NOW })?.target.model).toBe("go-muse-ember-1.1-free");
    expect(comboDestinationQuotaExhausted(cfg, { provider: "opencode-go", model: "go-muse-ember-1.1-free" }, NOW)).toBe(false);
  });

  test("live-discovered models keep native precedence over colliding aliases and support template aliases", () => {
    const cfg = goConfig();
    const provider = cfg.providers["opencode-go"]!;
    provider.alias = "go";
    provider.aliasTemplate = "{providerAlias}-{modelBasename}";
    provider.modelAliases = { "muse-ember-1.1-free": "paid-live-model" };
    cfg.combos = {
      paidCollision: { strategy: "priority", targets: [{ provider: "opencode-go", model: "paid-live-model" }] },
      templatedLive: { strategy: "priority", targets: [{ provider: "opencode-go", model: "go-beam-contributor" }] },
    } as OcxConfig["combos"];
    setCached("opencode-go", [
      { id: "paid-live-model", provider: "opencode-go" },
      { id: "beam-contributor", provider: "opencode-go" },
      { id: "muse-ember-1.1-free", provider: "opencode-go" },
    ], NOW);
    setCachedProviderQuotaForTests("opencode-go", { updatedAt: NOW, weeklyPercent: 100, weeklyResetAt: NOW + 60_000 });
    expect(pickComboTarget(cfg, "paidCollision", { now: NOW })).toBeNull();
    expect(comboDestinationQuotaExhausted(cfg, { provider: "opencode-go", model: "paid-live-model" }, NOW)).toBe(true);
    expect(pickComboTarget(cfg, "templatedLive", { now: NOW })?.target.model).toBe("go-beam-contributor");
    expect(comboDestinationQuotaExhausted(cfg, { provider: "opencode-go", model: "go-beam-contributor" }, NOW)).toBe(false);
  });

  test("an unlimited plan is never out of credit", () => {
    setCachedProviderQuotaForTests("alpha", {
      updatedAt: NOW,
      creditsUsd: { remaining: 0, percent: 100, unlimited: true },
    } as ProviderQuota);
    expect(quotaInactiveReason(config(), [{ provider: "alpha" }], NOW)).toBeUndefined();
  });

  test("the canonical ChatGPT forward provider is exempt", () => {
    // Native account selection owns model-scoped quota; a provider-level summary cannot veto it.
    const forward = config({
      providers: {
        openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" },
      },
    } as Partial<OcxConfig>);
    setCachedProviderQuotaForTests("openai", exhausted());
    expect(quotaInactiveReason(forward, [{ provider: "openai" }], NOW)).toBeUndefined();
  });

  test("an operator-disabled or unknown target is not evidence, and never the sole reason", () => {
    const withDisabled = config({
      providers: {
        alpha: { adapter: "openai-chat", baseUrl: "https://alpha.example.test/v1", apiKey: "sk-a", disabled: true },
        beta: { adapter: "openai-chat", baseUrl: "https://beta.example.test/v1", apiKey: "sk-b" },
      },
    } as Partial<OcxConfig>);
    // The disabled target drops out of the vote; the one usable target decides.
    setCachedProviderQuotaForTests("beta", funded());
    expect(quotaInactiveReason(withDisabled, [{ provider: "alpha" }, { provider: "beta" }], NOW)).toBeUndefined();
    setCachedProviderQuotaForTests("beta", exhausted());
    expect(quotaInactiveReason(withDisabled, [{ provider: "alpha" }, { provider: "beta" }], NOW)).toBe("no_credit");
    expect(quotaInactiveReason(withDisabled, [{ provider: "alpha" }], NOW)).toBeUndefined();
    expect(quotaInactiveReason(config(), [{ provider: "absent" }], NOW)).toBeUndefined();
    expect(quotaInactiveReason(config(), [], NOW)).toBeUndefined();
  });

  test("the served entry stays visibility list and carries the reason as an extension field", () => {
    for (const template of [null, { slug: "gpt-5.6-sol", visibility: "list" } as RawEntry]) {
      const entry = deriveEntry(template, "alpha/model-x", "desc", 5, {
        id: "model-x",
        provider: "alpha",
        quotaInactiveReason: "no_credit",
      });
      expect(entry.visibility).toBe("list");
      expect(entry[CATALOG_INACTIVE_REASON_FIELD]).toBe("no_credit");
    }
  });

  test("a serviceable row carries no field at all", () => {
    for (const template of [null, { slug: "gpt-5.6-sol", visibility: "list" } as RawEntry]) {
      const entry = deriveEntry(template, "alpha/model-y", "desc", 5, { id: "model-y", provider: "alpha" });
      expect(entry.visibility).toBe("list");
      expect(Object.hasOwn(entry, CATALOG_INACTIVE_REASON_FIELD)).toBe(false);
    }
  });

  test("a seeded quota reaches the built catalog entry, still listed", () => {
    setCachedProviderQuotaForTests("alpha", exhausted());
    setCachedProviderQuotaForTests("beta", funded());
    const models = [
      { id: "model-x", provider: "alpha" },
      { id: "model-y", provider: "beta" },
    ].map(model => {
      const reason = quotaInactiveReason(config(), [{ provider: model.provider }], NOW);
      return reason ? { ...model, quotaInactiveReason: reason } : model;
    });

    const entries = buildCatalogEntries(null, [], models);
    const bySlug = new Map(entries.map(entry => [entry.slug as string, entry]));
    const exhaustedRow = bySlug.get("alpha/model-x")!;
    const fundedRow = bySlug.get("beta/model-y")!;

    expect(exhaustedRow).toBeDefined();
    expect(exhaustedRow.visibility).toBe("list");
    expect(exhaustedRow[CATALOG_INACTIVE_REASON_FIELD]).toBe("no_credit");
    // The funded provider's row is untouched, so the marker is per-row rather than catalog-wide.
    expect(fundedRow.visibility).toBe("list");
    expect(Object.hasOwn(fundedRow, CATALOG_INACTIVE_REASON_FIELD)).toBe(false);
  });
});
