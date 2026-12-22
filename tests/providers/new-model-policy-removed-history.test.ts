import { describe, expect, test } from "bun:test";
import { applyNewModelPolicy, reconcileSuccessfulModelDiscoveries } from "../../src/providers/new-model-policy";
import type { OcxConfig } from "../../src/types";

const now = "2026-12-22T00:00:00Z";
const list = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}${i.toString().padStart(4, "0")}`);
const makeConfig = (ids: string[], removed: string[], policy: "off" | "admit" = "off"): OcxConfig => ({
  port: 10100, defaultProvider: "vendor", providers: { vendor: policy === "admit" ? { selectedModels: ["keep"] } : {} },
  modelDiscovery: { newModelPolicy: policy, knownModels: { vendor: { ids, removed, updatedAt: now } } },
});
const reconcile = (config: OcxConfig, ids: string[], mode: "converge" | "discovery" = "converge") =>
  reconcileSuccessfulModelDiscoveries({ config, models: ids.map(id => ({ provider: "vendor", id })), authoritativeProviders: ["vendor"], now, mode });

describe("removed model history", () => {
  test("rediscovery leaves history without becoming an arrival", () => {
    const result = applyNewModelPolicy({ provider: "vendor", discoveredIds: ["a", "b"], baseline: { ids: ["a"], removed: ["b"], updatedAt: now }, policy: "admit", customSelection: true, now });
    expect(result.nextBaseline.removed).toEqual([]);
    expect(result.newIds).toEqual([]); expect(result.idsToAdmit).toEqual([]); expect(result.arrivals).toEqual([]);
  });
  test.each(["converge", "discovery"] as const)("heals existing overlap in %s mode", mode => {
    const config = makeConfig(["a", "b"], ["b", "c"]);
    expect(reconcile(config, ["a", "b"], mode)).toBe(true);
    expect(config.modelDiscovery!.knownModels!.vendor!.removed).toEqual(["c"]);
    expect(reconcile(config, ["a", "b"], mode)).toBe(false);
  });
  test("history does not freeze a large live roster or its policy", () => {
    const ids = list("live", 1200); const config = makeConfig(ids, list("old", 1200));
    expect(reconcile(config, [...ids, "new"])).toBe(true);
    expect(config.modelDiscovery!.knownModels!.vendor!.ids).toContain("new");
    expect(config.disabledModels).toEqual(["vendor/new"]);
    expect(config.modelDiscovery!.recentArrivals!.vendor!.map(row => row.id)).toEqual(["new"]);
    expect(reconcile(config, [...ids, "new"])).toBe(false);
  });
  test("evicts oldest history first, appending newly retired ids", () => {
    const old = list("z", 2000); const config = makeConfig(["a", "b"], old);
    config.modelDiscovery!.knownModels!.vendor!.missing = { b: 2 };
    reconcile(config, ["a"]);
    expect(config.modelDiscovery!.knownModels!.vendor!.removed).toEqual([...old.slice(1), "b"]);
    expect(reconcile(config, ["a"])).toBe(false);
  });
  test.each(["off", "admit"] as const)("return of evicted user-disabled id is absorbed under %s", policy => {
    const old = ["team/old", ...list("old", 2000)]; const config = makeConfig(["a"], old, policy);
    config.disabledModels = ["vendor/team-old"];
    reconcile(config, ["a"]);
    expect(config.modelDiscovery!.knownModels!.vendor!.removed).not.toContain("team/old");
    reconcile(config, ["a", "team/old"]);
    expect(config.modelDiscovery!.knownModels!.vendor!.ids).toContain("team/old");
    expect(config.disabledModels).toEqual(["vendor/team-old"]);
    expect(config.modelDiscovery!.recentArrivals?.vendor ?? []).toEqual([]);
    if (policy === "admit") expect(config.providers.vendor!.selectedModels).toEqual(["keep"]);
  });
  test("a live roster over 2000 skips reconciliation", () => {
    const config = makeConfig(["a"], []); const before = structuredClone(config);
    expect(reconcile(config, list("live", 2001))).toBe(false);
    expect(config).toEqual(before);
  });
  test("Antigravity family normalization deduplicates history in order and removes overlap", () => {
    const config = makeConfig(["family-low"], ["z", "family-high", "y", "family-medium"]);
    const row = { provider: "vendor", id: "family", antigravityEffortWireModelIds: { low: "family-low", medium: "family-medium", high: "family-high" } };
    const run = () => reconcileSuccessfulModelDiscoveries({ config, models: [row], authoritativeProviders: ["vendor"], now });
    expect(run()).toBe(true);
    expect(config.modelDiscovery!.knownModels!.vendor!.ids).toEqual(["family"]);
    expect(config.modelDiscovery!.knownModels!.vendor!.removed).toEqual(["z", "y"]);
    expect(run()).toBe(false);
  });
});
