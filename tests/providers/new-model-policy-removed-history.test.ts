import { describe, expect, test } from "bun:test";
import { antigravityFamilyDisabled } from "../../src/providers/antigravity-effort-families";
import { applyNewModelPolicy, reconcileSuccessfulModelDiscoveries } from "../../src/providers/new-model-policy";
import { validateConfigCandidate } from "../../src/config";
import type { OcxConfig } from "../../src/types";

const now = "2026-12-22T00:00:00Z";
const list = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}${i.toString().padStart(4, "0")}`);
const makeConfig = (ids: string[], removed: string[], policy: "on" | "off" | "admit" = "off", separateLimits = true): OcxConfig => ({
  port: 10100, defaultProvider: "vendor", providers: { vendor: policy === "admit" ? { selectedModels: ["keep"] } : {} },
  modelDiscovery: { newModelPolicy: policy, knownModels: { vendor: { ids, removed, updatedAt: now, ...(separateLimits ? { separateLimits: true as const } : {}) } } },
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
    const config = makeConfig(["a"], list("old", 2000), policy);
    config.disabledModels = ["vendor/team-old"];
    expect(config.modelDiscovery!.knownModels!.vendor!.removed).not.toContain("team/old");
    reconcile(config, ["a", "team/old"]);
    expect(config.modelDiscovery!.knownModels!.vendor!.ids).toContain("team/old");
    expect(config.disabledModels).toEqual(["vendor/team-old"]);
    expect(config.modelDiscovery!.recentArrivals?.vendor ?? []).toEqual([]);
    if (policy === "admit") expect(config.providers.vendor!.selectedModels).toEqual(["keep"]);
  });
  test("history keeps ids the user disabled while others can be dropped", () => {
    const tiers = ["family-low", "family-medium", "family-high"];
    const config = makeConfig(["a"], [...tiers, ...list("old", 2000)]);
    config.disabledModels = tiers.map(tier => `vendor/${tier}`);
    reconcile(config, ["a"]);
    const removed = config.modelDiscovery!.knownModels!.vendor!.removed;
    expect(removed).toEqual([...tiers, ...list("old", 2000).slice(3)]);
    // The family returns as one model, and the user's three disables still hide it.
    const row = { provider: "vendor", id: "family", antigravityEffortWireModelIds: { low: tiers[0]!, medium: tiers[1]!, high: tiers[2]! } };
    reconcileSuccessfulModelDiscoveries({ config, models: [row, { provider: "vendor", id: "a" }], authoritativeProviders: ["vendor"], now });
    expect(config.disabledModels).toContain("vendor/family");
    expect(config.modelDiscovery!.recentArrivals).toBeUndefined();
  });
  test("#10027: a partly disabled family is kept whole, so it stays visible when it returns", () => {
    const tiers = ["family-low", "family-medium", "family-high"];
    const row = { provider: "vendor", id: "family", antigravityEffortWireModelIds: { low: tiers[0]!, medium: tiers[1]!, high: tiers[2]! } };
    for (const others of [1997, 1998, 1999, 2000, 2100]) {
      const config = makeConfig(["a"], [...tiers, ...list("old", others)]);
      config.disabledModels = ["vendor/family-low"];
      reconcile(config, ["a"]);
      const removed = config.modelDiscovery!.knownModels!.vendor!.removed;
      expect(removed).toHaveLength(2000);
      expect(removed.slice(0, 3)).toEqual(tiers);
      expect(antigravityFamilyDisabled(config, row)).toBe(false);
    }
  });
  test("#10027: a family without disables leaves the history as a whole", () => {
    const tiers = ["family-low", "family-medium", "family-high", "family-xhigh"];
    const old = list("old", 1999);
    const config = makeConfig(["a"], [...tiers, ...old]);
    reconcile(config, ["a"]);
    expect(config.modelDiscovery!.knownModels!.vendor!.removed).toEqual(old);
  });
  test.each(["off", "admit"] as const)("only automatic %s choices age out with provider history", policy => {
    const config = makeConfig(["initial"], [], policy);
    config.disabledModels = ["vendor/manual", "other/fixed"];
    const current = () => policy === "off" ? config.disabledModels! : config.providers.vendor.selectedModels!;
    const choice = (id: string) => policy === "off" ? "vendor/" + id : id;
    for (let i = 0; i < 6; i++) {
      const ids = list("v" + i + "-", 2_000);
      expect(reconcile(config, ids, i % 2 ? "discovery" : "converge")).toBe(true);
      if (i === 1) config.disabledModels!.push("other/after");
      expect(current().length).toBeLessThanOrEqual(4_000 + (policy === "off" ? 3 : 1));
      expect(current()).toContain(choice(ids[0]!));
      expect(reconcile(config, ids, "discovery")).toBe(false);
    }
    expect(current()).not.toContain(choice("v0-0000"));
    expect(config.disabledModels!.slice(0, 3)).toEqual(["vendor/manual", "other/fixed", "other/after"]);
    if (policy === "admit") expect(current()[0]).toBe("keep");
    expect(reconcile(config, ["manual", "v0-0000"], "discovery")).toBe(true);
    expect(current()).toContain(choice("v0-0000"));
    expect(config.disabledModels!.filter(id => id === "vendor/manual")).toHaveLength(1);
  });

  test.each(["off", "admit"] as const)("retire an automatic %s choice on a refresh with no additions", policy => {
    const config = makeConfig(["seed"], [], policy);
    const manual = [...list("old-", 1_999), "outgoing"].map(id => "vendor/" + id);
    if (policy === "off") config.disabledModels = manual;
    reconcile(config, ["seed", "old"]);
    const baseline = config.modelDiscovery!.knownModels!.vendor!;
    baseline.removed = ["old", ...list("old-", 1_999)];
    baseline.ids = ["seed", "outgoing"];
    baseline.missing = { outgoing: 2 };
    expect(reconcile(config, ["seed"])).toBe(true);
    if (policy === "admit") expect(config.providers.vendor.selectedModels).toEqual(["keep"]);
    else expect(config.disabledModels).toEqual(manual);
    expect(reconcile(config, ["seed"])).toBe(false);
  });

  test("normalizing a complete effort family preserves its selected wire tier", () => {
    const config = makeConfig(["seed"], [], "admit");
    reconcile(config, ["seed", "family-high"]);
    const models = [
      { provider: "vendor", id: "family", antigravityEffortWireModelIds: {
        low: "family-low", medium: "family-medium", high: "family-high",
      } },
      { provider: "vendor", id: "another" },
    ];
    reconcileSuccessfulModelDiscoveries({ config, models, authoritativeProviders: ["vendor"], now });
    expect(config.providers.vendor.selectedModels).toEqual(["keep", "family-high", "another"]);
    for (const mode of ["discovery", "converge", "converge", "converge"] as const) {
      reconcile(config, ["another"], mode);
      expect(config.providers.vendor.selectedModels).toEqual(["keep", "family-high", "another"]);
    }
    expect(config.modelDiscovery!.knownModels!.vendor!.removed).toContain("family");
    const baseline = config.modelDiscovery!.knownModels!.vendor!;
    baseline.removed = list("other-", 2_000);
    reconcile(config, ["another"]);
    expect(config.providers.vendor.selectedModels).toEqual(["keep", "another"]);
  });

  test.each(["off", "admit"] as const)("a same-size manual edit cancels %s ownership", policy => {
    const config = makeConfig(["seed"], [], policy);
    reconcile(config, ["seed", "old"]);
    const entries = policy === "off" ? config.disabledModels! : config.providers.vendor.selectedModels!;
    const manual = policy === "off" ? "vendor/pinned" : "pinned";
    entries[entries.length - 1] = manual;
    reconcile(config, list("first", 2_000));
    reconcile(config, list("second", 2_000));
    reconcile(config, list("third", 2_000));
    const retained = policy === "off" ? config.disabledModels : config.providers.vendor.selectedModels;
    expect(retained).toContain(manual);
  });

  test("legacy choices, duplicate provider ids and slash aliases retain their original spelling", () => {
    const config = makeConfig(["seed"], []);
    config.disabledModels = ["vendor/team/old", "other/team-old"];
    reconcile(config, ["team/old", "team/new", "team/new", "team-new"]);
    expect(config.disabledModels).toEqual(["vendor/team/old", "other/team-old", "vendor/team-new"]);
    for (const prefix of ["a", "b", "c"]) reconcile(config, list(prefix, 2_000));
    expect(config.disabledModels!.slice(0, 2)).toEqual(["vendor/team/old", "other/team-old"]);
    expect(config.disabledModels).not.toContain("vendor/team-new");
  });

  test("history stays bounded even when every id in it is disabled", () => {
    const old = list("old", 2005); const config = makeConfig(["a"], old);
    config.disabledModels = old.map(id => `vendor/${id}`);
    reconcile(config, ["a"]);
    expect(config.modelDiscovery!.knownModels!.vendor!.removed).toEqual(old.slice(5));
  });
  test("reads with changing rosters cannot grow the saved list past the limit", () => {
    const first = list("first", 1500); const second = list("second", 1500);
    const config = makeConfig(first, [], "on");
    reconcile(config, second, "discovery");
    const baseline = config.modelDiscovery!.knownModels!.vendor!;
    expect(baseline.ids).toHaveLength(2000);
    expect(baseline.ids).toEqual(expect.arrayContaining(second));
    expect(baseline.removed).toHaveLength(1000);
    expect(reconcile(config, second, "discovery")).toBe(false);
    // A pushed-out id comes back as known.
    config.modelDiscovery!.recentArrivals = {};
    reconcile(config, first, "discovery");
    expect(config.modelDiscovery!.recentArrivals).toEqual({});
    expect(config.modelDiscovery!.knownModels!.vendor!.ids).toHaveLength(2000);
  });
  test("a live roster over 2000 skips reconciliation without reading the user's disables", () => {
    const config = makeConfig(["a"], []); const before = structuredClone(config);
    expect(reconcile(config, list("live", 2001))).toBe(false);
    expect(config).toEqual(before);
    // The baseline is never saved, so this answer repeats on every poll and must do no per-id work.
    const disabledModels = new Proxy(["vendor/live0001"], { get() { throw new Error("disables were read"); } });
    const poll = (baseline = before.modelDiscovery!.knownModels!.vendor) => applyNewModelPolicy({ provider: "vendor",
      discoveredIds: list("live", 2001), baseline, policy: "off", disabledModels, now });
    expect(poll()).toMatchObject({ overflow: true, newIds: [], slugsToDisable: [], idsToAdmit: [], arrivals: [] });
    expect(applyNewModelPolicy({ provider: "vendor", discoveredIds: list("live", 2001), policy: "off", disabledModels, now }).overflow).toBe(true);
  });
  test.each(["converge", "discovery"] as const)("a baseline frozen by an older build hides nothing once, then follows the policy (%s)", mode => {
    const known = list("live", 1200); const config = makeConfig(known, list("old", 801), "off", false);
    const current = [...known, "arrived-a", "arrived-b"];
    expect(reconcile(config, current, mode)).toBe(true);
    expect(config.disabledModels).toBeUndefined();
    expect(config.modelDiscovery!.recentArrivals).toBeUndefined();
    expect(config.modelDiscovery!.knownModels!.vendor).toMatchObject({ separateLimits: true });
    expect(config.modelDiscovery!.knownModels!.vendor!.ids).toEqual(expect.arrayContaining(["arrived-a", "arrived-b"]));
    expect(reconcile(config, current, mode)).toBe(false);
    expect(reconcile(config, [...current, "next"], mode)).toBe(true);
    expect(config.disabledModels).toEqual(["vendor/next"]);
    expect(config.modelDiscovery!.recentArrivals!.vendor!.map(row => row.id)).toEqual(["next"]);
  });
  test("a frozen baseline adds nothing to a hand-picked selection under admit", () => {
    const known = list("live", 1200); const config = makeConfig(known, list("old", 801), "admit", false);
    reconcile(config, [...known, "arrived"]);
    expect(config.providers.vendor!.selectedModels).toEqual(["keep"]);
    reconcile(config, [...known, "arrived", "next"]);
    expect(config.providers.vendor!.selectedModels).toEqual(["keep", "next"]);
  });
  test("an oversized older baseline is marked even when its roster is unchanged, so the next arrival is hidden", () => {
    const known = list("live", 1200); const config = makeConfig(known, list("old", 801), "off", false);
    expect(reconcile(config, known)).toBe(true);
    expect(config.modelDiscovery!.knownModels!.vendor!.separateLimits).toBe(true);
    expect(reconcile(config, known)).toBe(false);
    reconcile(config, [...known, "next"]);
    expect(config.disabledModels).toEqual(["vendor/next"]);
  });
  test("a family the user disabled tier by tier stays disabled when a frozen baseline is refreshed", () => {
    const tiers = ["family-low", "family-medium", "family-high"];
    const config = makeConfig(tiers, list("old", 2000), "off", false);
    config.disabledModels = tiers.map(tier => `vendor/${tier}`);
    const row = { provider: "vendor", id: "family", antigravityEffortWireModelIds: { low: tiers[0]!, medium: tiers[1]!, high: tiers[2]! } };
    // Hidden while frozen, before anything is saved.
    expect(antigravityFamilyDisabled(config, row, [row])).toBe(true);
    reconcileSuccessfulModelDiscoveries({ config, models: [row], authoritativeProviders: ["vendor"], now });
    expect(antigravityFamilyDisabled(config, row, [row])).toBe(true);
    expect(config.modelDiscovery!.recentArrivals).toBeUndefined();
  });
  test("an older baseline under the combined limit was never frozen and follows the policy at once", () => {
    const config = makeConfig(["a"], ["b"], "off", false);
    reconcile(config, ["a", "new"]);
    expect(config.disabledModels).toEqual(["vendor/new"]);
    expect(config.modelDiscovery!.knownModels!.vendor!.separateLimits).toBe(true);
  });
  test("the marker survives config validation", () => {
    const config = makeConfig(["a"], []);
    config.providers = { vendor: { adapter: "openai-chat", baseUrl: "https://vendor.example/v1" } };
    const validated = validateConfigCandidate(config);
    expect(validated.ok && validated.config.modelDiscovery!.knownModels!.vendor!.separateLimits).toBe(true);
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
