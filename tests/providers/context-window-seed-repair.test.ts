import { describe, expect, test } from "bun:test";
import { projectStaleContextWindows, STALE_CONTEXT_WINDOWS } from "../../src/providers/stale-context-window-migration";
import { projectStaleReasoningLists } from "../../src/providers/stale-reasoning-list-migration";
import { getProviderRegistryEntry } from "../../src/providers/registry";
import { providerConfigSeed } from "../../src/providers/derive";
import { resolveAdapter } from "../../src/server/adapter-resolve";
import { effectiveModelReasoningEfforts, listManagementModelRows } from "../../src/server/management/model-rows";
import { fetchAllModels } from "../../src/server/management/shared";
import { clearModelCache } from "../../src/codex/model-cache";
import { providerConfigFromKeyLoginProvider } from "../../src/oauth/login-cli";
import type { OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../src/types";

function devinConfig(windows: Record<string, number>, adapter = "devin"): OcxConfig {
  return {
    providers: {
      devin: { adapter, baseUrl: "https://server.codeium.com", modelContextWindows: { ...windows } },
    },
  } as unknown as OcxConfig;
}

describe("stale context window migration", () => {
  test("repairs a window the config inherited from the wrong registry seed", () => {
    // `enrichProviderFromRegistry` is fill-only, so a config saved while the
    // registry shipped 256k for Grok keeps reporting 256k forever. Correcting
    // the registry fixes new installs only; this is what reaches the old ones.
    const config = devinConfig({ "grok-4-5": 256_000, "claude-sonnet-5": 200_000 });
    const projection = projectStaleContextWindows(config);
    expect(projection.changed).toBe(true);
    expect(projection.config.providers!.devin!.modelContextWindows).toMatchObject({
      "grok-4-5": 500_000,
      "claude-sonnet-5": 1_000_000,
    });
    expect(projection.warnings.join(" ")).toContain("grok-4-5 256000 -> 500000");
  });

  test("leaves a value the user chose alone", () => {
    // The guard is an exact match on the wrong number. Anything else is a
    // deliberate override and outranks this migration.
    const config = devinConfig({ "grok-4-5": 300_000 });
    const projection = projectStaleContextWindows(config);
    expect(projection.changed).toBe(false);
    expect(projection.config.providers!.devin!.modelContextWindows!["grok-4-5"]).toBe(300_000);
  });

  test("repairs the swe-2 window seeded while the table read 262_000", () => {
    const config = devinConfig({ "swe-2": 262_000 });
    const projection = projectStaleContextWindows(config);
    expect(projection.changed).toBe(true);
    expect(projection.config.providers!.devin!.modelContextWindows!["swe-2"]).toBe(850_000);
  });

  test("leaves a deliberate swe-2 override alone", () => {
    const config = devinConfig({ "swe-2": 300_000 });
    const projection = projectStaleContextWindows(config);
    expect(projection.changed).toBe(false);
    expect(projection.config.providers!.devin!.modelContextWindows!["swe-2"]).toBe(300_000);
  });

  test("skips a row that no longer carries the registry adapter", () => {
    // A `devin` row retargeted at another transport is not the provider these
    // numbers describe, so rewriting its windows would be a guess.
    const projection = projectStaleContextWindows(devinConfig({ "grok-4-5": 256_000 }, "openai-chat"));
    expect(projection.changed).toBe(false);
  });

  test("is a no-op on a config with no such provider", () => {
    const projection = projectStaleContextWindows({ providers: {} } as unknown as OcxConfig);
    expect(projection.changed).toBe(false);
    expect(projection.warnings).toEqual([]);
  });

  test("every entry names a real correction", () => {
    // A from/to pair that is equal would make the migration claim a change it
    // never performs, and an entry for another provider would silently do nothing.
    for (const entry of STALE_CONTEXT_WINDOWS) {
      expect(entry.from).not.toBe(entry.to);
      expect(entry.provider).toBe("devin");
    }
  });
});

describe("stale reasoning metadata", () => {
  const old = [
    // v2.0.0, v2.10.0 and v2.52.0 providerConfigSeed outputs.
    ["zai", "glm-5.2", ["low", "medium", "high", "xhigh"], { none: "none", minimal: "none", low: "high", medium: "high", high: "high", xhigh: "max", max: "max" }],
    ["deepseek", "deepseek-v4-pro", ["high", "xhigh", "max"], { low: "high", medium: "high", high: "high", xhigh: "max", max: "max" }],
    ["commandcode", "Qwen/Qwen3.8-Flash", ["low", "medium", "high", "max"], undefined],
  ] as const;
  for (const [id, model, levels, map] of old.slice(1)) {
    test(`repairs the shipped ${id} combination`, () => {
      const entry = getProviderRegistryEntry(id)!;
      const seed = providerConfigSeed(entry);
      const provider = { adapter: entry.adapter, baseUrl: entry.baseUrl, apiKey: "fixture", modelReasoningEfforts: { [model]: [...levels] }, ...(map ? { modelReasoningEffortMap: { [model]: { ...map } } } : {}) };
      const projection = projectStaleReasoningLists({ providers: { copy: provider } } as unknown as OcxConfig);
      expect(projection.changed).toBe(true);
      expect(projection.config.providers.copy!.modelReasoningEfforts![model]).toEqual(seed.modelReasoningEfforts![model]!);
      expect(projection.config.providers.copy!.modelReasoningEffortMap?.[model]).toEqual(seed.modelReasoningEffortMap?.[model]);
      expect(projection.warnings).toHaveLength(1);
      expect(projectStaleReasoningLists(projection.config).changed).toBe(false);
    });
  }

  test("leaves a list with a repeated level untouched, because no release shipped it", () => {
    const [id, model, levels, map] = old[1];
    const entry = getProviderRegistryEntry(id)!;
    const config = { providers: { [id]: { adapter: entry.adapter, baseUrl: entry.baseUrl, apiKey: "fixture",
      modelReasoningEfforts: { [model]: [...levels, "max"] }, modelReasoningEffortMap: { [model]: { ...map } } } } } as unknown as OcxConfig;
    const original = JSON.stringify(config);
    expect(projectStaleReasoningLists(config).changed).toBe(false);
    expect(JSON.stringify(config)).toBe(original);
  });

  test("leaves the v2.0.0 zai alias destination untouched", () => {
    const [id, model, levels, map] = old[0];
    const provider = { adapter: "openai-chat", baseUrl: "https://api.z.ai/api/coding/paas/v4", apiKey: "fixture", modelReasoningEfforts: { [model]: [...levels] }, modelReasoningEffortMap: { [model]: { ...map } } };
    const config = { providers: { [id]: provider } } as unknown as OcxConfig;
    const original = JSON.stringify(config);
    expect(projectStaleReasoningLists(config).changed).toBe(false);
    expect(JSON.stringify(config)).toBe(original);
  });

  test("repairs an API-key login copy whose save path omitted the default", () => {
    const [, model, levels, map] = old[1];
    const entry = getProviderRegistryEntry("deepseek")!;
    const saved = providerConfigFromKeyLoginProvider({ label: "DeepSeek", dashboardUrl: "https://example.invalid", adapter: entry.adapter, baseUrl: entry.baseUrl,
      modelReasoningEfforts: { [model]: [...levels] }, modelReasoningEffortMap: { [model]: { ...map } },
      modelDefaultReasoningEfforts: { [model]: "high" },
    }, "fixture");
    expect(saved.modelDefaultReasoningEfforts).toBeUndefined();
    const config = { providers: { deepseek: saved } } as OcxConfig;
    expect(projectStaleReasoningLists(config).changed).toBe(true);
    expect(saved.modelReasoningEfforts![model]).toEqual(providerConfigSeed(entry).modelReasoningEfforts![model]);
    expect(saved.modelDefaultReasoningEfforts?.[model]).toEqual(providerConfigSeed(entry).modelDefaultReasoningEfforts?.[model]);
  });

  test("an absent map is accepted only when that shipped set records a key-login omission", () => {
    const entry = getProviderRegistryEntry("deepseek")!;
    const model = "deepseek-v4-pro";
    const provider = { adapter: entry.adapter, baseUrl: entry.baseUrl, apiKey: "fixture", modelReasoningEfforts: { [model]: ["high", "xhigh", "max"] } };
    const config = { providers: { deepseek: provider } } as OcxConfig;
    const historicalMap = { low: "high", medium: "high", high: "high", xhigh: "max", max: "max" };
    const set: [string, Record<string, string>, null, true?] = ["high,max,xhigh", historicalMap, null];
    expect(projectStaleReasoningLists(config, { deepseek: { [model]: [set] } }).changed).toBe(false);
    set[3] = true;
    expect(projectStaleReasoningLists(config, { deepseek: { [model]: [set] } }).changed).toBe(true);
    expect(provider.modelReasoningEfforts[model]).toEqual(providerConfigSeed(entry).modelReasoningEfforts![model]);
  });

  test("a repaired default belongs to the replacement list", () => {
    const model = "qwen3.8-max";
    const entry = getProviderRegistryEntry("alibaba-token-plan-intl")!;
    // v2.10.1 seed, as saved by the API-key login path without a default.
    const provider = { adapter: entry.adapter, baseUrl: entry.baseUrl, apiKey: "fixture", modelReasoningEfforts: { [model]: ["low", "high", "xhigh"] } };
    const config = { providers: { saved: provider } } as OcxConfig;
    expect(projectStaleReasoningLists(config).changed).toBe(true);
    const row = config.providers.saved!;
    expect(row.modelDefaultReasoningEfforts?.[model]).toBe("xhigh");
    expect(row.modelReasoningEfforts![model]).toContain(row.modelDefaultReasoningEfforts![model]!);
  });

  test.each([
    ["deepseek", "deepseek-v4-pro", "max", "high"],
    ["commandcode", "Qwen/Qwen3.8-Flash", "high", "xhigh"],
  ])("%s sends the corrected level using its actual adapter", async (id, model, before, after) => {
    const [,, levels, map] = old.find(item => item[0] === id)!;
    const entry = getProviderRegistryEntry(id)!;
    const provider = { adapter: entry.adapter, baseUrl: entry.baseUrl, apiKey: "fixture", models: [model], liveModels: true,
      modelReasoningEfforts: { [model]: [...levels] }, ...(map ? { modelReasoningEffortMap: { [model]: { ...map } } } : {}),
      fetch: async () => Response.json({ data: [{ id: model }] }),
    } as OcxProviderConfig;
    const config = { port: 0, defaultProvider: id, providers: { [id]: provider } } as OcxConfig;
    const wire = async () => {
      const request = await resolveAdapter(provider).buildRequest({ modelId: model, stream: false, context: { messages: [{ role: "user", content: "hi", timestamp: 0 }] }, options: { reasoning: "xhigh" } } as OcxParsedRequest, { headers: new Headers() });
      return JSON.parse(String(request.body)).reasoning_effort;
    };
    expect(await wire()).toBe(before);
    expect(projectStaleReasoningLists(config).changed).toBe(true);
    expect(await wire()).toBe(after);
    expect(effectiveModelReasoningEfforts(config, id, model)).toEqual(provider.modelReasoningEfforts![model]);
    clearModelCache(id);
    const models = await fetchAllModels(config);
    const listed = models.find(row => row.id === model && row.provider === id);
    const dashboard = (await listManagementModelRows(config, { models, entitlementWaitMs: 0 })).find(row => row.id === model && row.provider === id);
    expect(listed?.reasoningEfforts).toEqual(provider.modelReasoningEfforts![model]);
    expect(dashboard?.reasoningEfforts).toEqual(provider.modelReasoningEfforts![model]);
    clearModelCache(id);
  });

  test("leaves user changes, marks, probes and different transports alone", () => {
    const entry = getProviderRegistryEntry("deepseek")!;
    const [, model, levels, map] = old[1];
    const base = { adapter: entry.adapter, baseUrl: entry.baseUrl, apiKey: "fixture", modelReasoningEfforts: { [model]: [...levels] }, modelReasoningEffortMap: { [model]: { ...map } } };
    const variants = [
      { ...base, modelReasoningEfforts: { [model]: ["low"] } },
      { ...base, modelReasoningEfforts: { [model]: ["high,max", "xhigh"] } },
      { ...base, modelReasoningEffortMap: { [model]: { low: "user" } } },
      { ...base, modelReasoningEffortMap: { [model]: { low: "low", medium: "high", high: "high", xhigh: "high", max: "max" } } },
      { ...base, modelDefaultReasoningEfforts: { [model]: "low" } },
      { ...base, userReasoningEffortModels: [model] },
      { ...base, modelReasoningEffortsAuthoritative: true },
      { ...base, modelCapabilityProbes: { [model]: { reasoningEfforts: true, probedAt: "2026-01-01T00:00:00Z" } } },
      { ...base, modelReasoningEfforts: { [model]: [] } },
      { ...base, baseUrl: "https://elsewhere.example/v1" },
      { ...base, adapter: "openai-responses" },
      { ...base, authMode: "oauth" },
    ];
    for (const provider of variants) {
      const config = { providers: { deepseek: provider } } as unknown as OcxConfig;
      const original = JSON.stringify(config);
      expect(projectStaleReasoningLists(config).changed).toBe(false);
      expect(JSON.stringify(config)).toBe(original);
    }
  });
});

