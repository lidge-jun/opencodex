import { describe, expect, test } from "bun:test";
import { resolveModelPickerPreset } from "../../src/codex/catalog/picker-order-policy";
import { persistMostUsedPickerSnapshot, refreshMostUsedPickerSnapshot, resetPickerSnapshotCacheForTests } from "../../src/codex/catalog/picker-order-policy-runtime";
import { loadConfig, saveConfig } from "../../src/config";
import { appendUsageEntry } from "../../src/usage/log";
import { resetUsageAggregateCacheForTests } from "../../src/server/management/usage-aggregate-cache";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { applyRoutedModelPickerPreset, buildCatalogEntries } from "../../src/codex/catalog/build-entries";
import { SPAWN_PRIORITY_FIELD } from "../../src/codex/catalog/subagent-roster";
import {
  buildCatalogEntriesFromObservedState,
  effectiveSubagentRoster,
  MAX_SPAWN_AGENT_MODEL_OVERRIDES,
  orderForModelPicker,
} from "../../src/codex/catalog/sync";
import type { CatalogModel } from "../../src/types";

// #1649: config.modelPickerOrder assigns a deterministic priority band to non-featured routed
// rows so a catalog with more than 5 routed models keeps a stable picker order across rebuilds,
// independent of the 5-slot subagentModels spawn_agent cap.

function template(): Record<string, unknown> {
  return {
    slug: "gpt-5.5",
    display_name: "gpt-5.5",
    description: "Native GPT model",
    priority: 1,
    visibility: "list",
    tool_mode: "code",
  };
}

const goModels = [
  { id: "glm-5.2", provider: "jd-chat", owned_by: "jd" },
  { id: "kimi-k3", provider: "jd-chat", owned_by: "jd" },
  { id: "deepseek-v4-pro", provider: "tyler", owned_by: "tyler" },
  { id: "sonnet-5", provider: "jd-claude", owned_by: "jd" },
] as unknown as CatalogModel[];

function build(overrides: { featured?: string[]; modelPickerOrder?: unknown }) {
  const entries = buildCatalogEntriesFromObservedState({
    template: template() as never,
    gptSlugs: [],
    goModels,
    featured: overrides.featured,
    modelPickerOrder: overrides.modelPickerOrder as string[] | undefined,
    wsEnabled: false,
    multiAgentMode: "default",
    exactComboSlugs: new Set(),
    accountSelectors: [],
    suppressedBareNativeSlugs: new Set(),
    disabledNativeAccountSlugs: new Set(),
    multiAgentV2Enabled: false,
  });
  return Object.fromEntries(entries.map(e => {
    const r = e as Record<string, unknown>;
    return [r.slug as string, r.priority as number];
  })) as Record<string, number>;
}

describe("modelPickerOrder (#1649)", () => {
  test.each([
    ["non-array string", "tyler/deepseek-v4-pro"],
    ["null", null],
    ["number", 42],
  ])("malformed %s input is ignored without crashing catalog sync", (_label, modelPickerOrder) => {
    const p = build({ modelPickerOrder });
    expect(p["tyler/deepseek-v4-pro"]).toBe(5);
    expect(p["jd-chat/kimi-k3"]).toBe(5);
  });

  test("non-string array members are ignored while valid slugs survive", () => {
    const p = build({
      modelPickerOrder: ["tyler/deepseek-v4-pro", null, 42, { slug: "jd-chat/kimi-k3" }],
    });
    expect(p["tyler/deepseek-v4-pro"]).toBeGreaterThanOrEqual(1000);
    expect(p["jd-chat/kimi-k3"]).toBe(5);
  });

  test("unset leaves every non-featured routed row at the flat default priority", () => {
    const p = build({});
    expect(p["jd-chat/glm-5.2"]).toBe(5);
    expect(p["jd-chat/kimi-k3"]).toBe(5);
    expect(p["tyler/deepseek-v4-pro"]).toBe(5);
    expect(p["jd-claude/sonnet-5"]).toBe(5);
  });

  test("listed rows sort among themselves in declared order, in the high picker tier", () => {
    const p = build({
      modelPickerOrder: [
        "tyler/deepseek-v4-pro",
        "jd-chat/kimi-k3",
        "jd-chat/glm-5.2",
      ],
    });
    // Declared order is honored among the listed rows.
    expect(p["tyler/deepseek-v4-pro"]).toBeLessThan(p["jd-chat/kimi-k3"]);
    expect(p["jd-chat/kimi-k3"]).toBeLessThan(p["jd-chat/glm-5.2"]);
    // Listed rows occupy the high picker tier (>= 1000); an unlisted, non-featured row keeps its
    // default priority (5) and therefore is NOT reordered by modelPickerOrder.
    expect(p["tyler/deepseek-v4-pro"]).toBeGreaterThanOrEqual(1000);
    expect(p["jd-claude/sonnet-5"]).toBe(5);
  });

  test("featured rows keep their top priority ahead of the picker-order band", () => {
    const p = build({
      featured: ["jd-claude/sonnet-5"],
      modelPickerOrder: ["tyler/deepseek-v4-pro", "jd-chat/kimi-k3"],
    });
    // Featured wins outright (priority 0).
    expect(p["jd-claude/sonnet-5"]).toBe(0);
    // Picker-order rows come after the featured band.
    expect(p["tyler/deepseek-v4-pro"]).toBeGreaterThan(p["jd-claude/sonnet-5"]);
    expect(p["tyler/deepseek-v4-pro"]).toBeLessThan(p["jd-chat/kimi-k3"]);
  });

  // Regression for the review on #1666: modelPickerOrder must not change spawn_agent candidate
  // eligibility. spawn_agent takes the first MAX_SPAWN_AGENT_MODEL_OVERRIDES picker rows by
  // ascending priority. The picker-order band lives in the high (>= 1_000) tier, so featured
  // rows (0..N-1) and any default-tier routed rows (priority 5) fill the candidate window first;
  // a row that is ONLY placed by modelPickerOrder does not displace a default-tier candidate.
  test("picker-order-only rows do not displace default-tier spawn_agent candidates", () => {
    const manyRouted = [
      // Not in modelPickerOrder -> stay at default priority 5 -> fill the candidate window.
      { id: "unlisted-a", provider: "jd-chat", owned_by: "jd" },
      { id: "unlisted-b", provider: "jd-chat", owned_by: "jd" },
      { id: "unlisted-c", provider: "jd-chat", owned_by: "jd" },
      { id: "unlisted-d", provider: "jd-chat", owned_by: "jd" },
      { id: "unlisted-e", provider: "jd-chat", owned_by: "jd" },
      // Placed only by modelPickerOrder -> high tier -> must stay out of the candidate window.
      { id: "deepseek-v4-pro", provider: "tyler", owned_by: "tyler" },
      { id: "kimi-k3", provider: "jd-chat", owned_by: "jd" },
    ] as unknown as CatalogModel[];
    const order = ["tyler/deepseek-v4-pro", "jd-chat/kimi-k3"];
    const entries = buildCatalogEntriesFromObservedState({
      template: template() as never,
      gptSlugs: [],
      goModels: manyRouted,
      featured: [],
      modelPickerOrder: order,
      wsEnabled: false,
      multiAgentMode: "default",
      exactComboSlugs: new Set(),
      accountSelectors: [],
      suppressedBareNativeSlugs: new Set(),
      disabledNativeAccountSlugs: new Set(),
      multiAgentV2Enabled: false,
    });
    const candidateSlugs = effectiveSubagentRoster([], "default", entries).candidates.map(c => c.model);
    expect(candidateSlugs.length).toBe(MAX_SPAWN_AGENT_MODEL_OVERRIDES);
    // The picker-order-only rows are pushed to the high tier and never enter the window.
    expect(candidateSlugs).not.toContain("tyler/deepseek-v4-pro");
    expect(candidateSlugs).not.toContain("jd-chat/kimi-k3");
  });

  // This is the pure builder, before the complete-order pass performed by the wrapper/merge.
  // Its legacy routed pass leaves native ranks alone; full ordering is tested separately.
  test("the builder leaves a bare native row unchanged before the complete-order pass", () => {
    const entries = buildCatalogEntriesFromObservedState({
      template: template() as never,
      gptSlugs: ["gpt-5.5", "gpt-5.6-sol"],
      goModels: [{ id: "glm-5.2", provider: "jd-chat", owned_by: "jd" }] as unknown as CatalogModel[],
      featured: [],
      modelPickerOrder: ["gpt-5.6-sol", "jd-chat/glm-5.2"],
      wsEnabled: false,
      multiAgentMode: "default",
      exactComboSlugs: new Set(),
      accountSelectors: [],
      suppressedBareNativeSlugs: new Set(),
      disabledNativeAccountSlugs: new Set(),
      multiAgentV2Enabled: false,
    });
    const p = Object.fromEntries((entries as Record<string, unknown>[]).map(e => [e.slug as string, e.priority as number]));
    // Sol keeps its pinned native priority (4 since openai/codex #47085), untouched by modelPickerOrder.
    expect(p["gpt-5.6-sol"]).toBe(4);
    // The routed row IS placed in the high picker tier.
    expect(p["jd-chat/glm-5.2"]).toBeGreaterThanOrEqual(1000);
  });

  // Decisive regression for #1666: even when EVERY routed row is listed in modelPickerOrder in
  // reverse order (exhausting the default tier entirely), the spawn_agent candidate SET is
  // unchanged. This is the case a single display-priority band cannot satisfy; the candidate
  // window is derived from the natural priority (opencodex_spawn_priority), not display order.
  test("candidate set is unchanged when all routed rows are listed in reverse order", () => {
    const sixRouted = [
      { id: "m1", provider: "jd-chat", owned_by: "jd" },
      { id: "m2", provider: "jd-chat", owned_by: "jd" },
      { id: "m3", provider: "jd-chat", owned_by: "jd" },
      { id: "m4", provider: "jd-chat", owned_by: "jd" },
      { id: "m5", provider: "jd-chat", owned_by: "jd" },
      { id: "m6", provider: "jd-chat", owned_by: "jd" },
    ] as unknown as CatalogModel[];
    const buildWith = (modelPickerOrder?: string[]) => buildCatalogEntriesFromObservedState({
      template: template() as never,
      gptSlugs: [],
      goModels: sixRouted,
      featured: [],
      modelPickerOrder,
      wsEnabled: false,
      multiAgentMode: "default",
      exactComboSlugs: new Set(),
      accountSelectors: [],
      suppressedBareNativeSlugs: new Set(),
      disabledNativeAccountSlugs: new Set(),
      multiAgentV2Enabled: false,
    });
    const baseline = effectiveSubagentRoster([], "default", buildWith(undefined)).candidates.map(c => c.model);
    const reversed = ["jd-chat/m6", "jd-chat/m5", "jd-chat/m4", "jd-chat/m3", "jd-chat/m2", "jd-chat/m1"];
    const withOrder = effectiveSubagentRoster([], "default", buildWith(reversed)).candidates.map(c => c.model);
    // The candidate SET (membership) is identical regardless of display reordering.
    expect([...withOrder].sort()).toEqual([...baseline].sort());
    expect(withOrder.length).toBe(MAX_SPAWN_AGENT_MODEL_OVERRIDES);
  });
});


describe("routed picker projection preserves existing priority bands", () => {
  const rows = ["a", "b", "c", "d"].map(id => ({ provider: "p", id }));
  test("featured and unlisted rows precede the listed band without mutating input", () => {
    const before = structuredClone(rows);
    expect(orderForModelPicker(rows, ["p/d", "p/b", "p/a"], ["p/a"]).map(row => row.id))
      .toEqual(["a", "c", "d", "b"]);
    expect(rows).toEqual(before);
    expect(orderForModelPicker(rows, []).map(row => row.id)).toEqual(["a", "b", "c", "d"]);
  });
  test("complete order may move featured display rows but uses exact before equivalent ids", () => {
    const slashRows = [{ provider: "p", id: "team/model" }, { provider: "p", id: "other" }];
    expect(orderForModelPicker(slashRows,
      ["gpt-5.5", "p/team-model", "p/other", "p/team/model"], ["p/other"]).map(row => row.id))
      .toEqual(["team/model", "other"]);
  });
  test("native alias keeps its natural band for routed-only orders", () => {
    const alias = { provider: "combo", id: "native", alias: "native/model", nativeAlias: true };
    expect(orderForModelPicker([...rows, alias], ["native/model", "p/d", "p/c", "p/b", "p/a"])[0]).toBe(alias);
  });
  test("a routed preset leaves an unlisted bare native alias in its natural band", () => {
    const alias = { provider: "combo", id: "native", alias: "gpt-5.5", nativeAlias: true };
    expect(orderForModelPicker([...rows, alias], ["p/a"], [], "provider")[0]).toBe(alias);
  });
});

function routed(slug: string, priority: number, natural?: number) {
  return {
    slug, priority, visibility: "list",
    description: "Routed via opencodex → " + slug.split("/")[0] + " (fixture).",
    ...(natural === undefined ? {} : { [SPAWN_PRIORITY_FIELD]: natural }),
  };
}

describe("saved picker policies", () => {
  test("provider and alphabetical policies use the current model set", () => {
    const current = ["local/aaa", "combo/planners", "azu/zeta", "combo/dynamic", "combo/excuters"];
    const stale = ["azu/zeta", "combo/excuters", "combo/luna", "combo/planners", "local/aaa"];
    expect(resolveModelPickerPreset("provider", stale, current)).toEqual([
      "azu/zeta", "combo/dynamic", "combo/excuters", "combo/planners", "local/aaa",
    ]);
    expect(resolveModelPickerPreset("alphabetical", stale, current)).toEqual([
      "local/aaa", "combo/dynamic", "combo/excuters", "combo/planners", "azu/zeta",
    ]);
    expect(resolveModelPickerPreset(undefined, stale, current)).toBeNull();
    expect(resolveModelPickerPreset("provider", ["gpt-5.5", ...stale], current)).toBeNull();
  });

  test("provider policy groups current combos despite stale order and featured priorities", () => {
    const rows = [
      routed("combo/excuters", 0), routed("combo/free-models", 1),
      routed("combo/dynamic", 5), routed("azu/image", 1007, 5),
      routed("combo/planners", 1011, 5), routed("local/model", 1012, 5),
      { slug: "gpt-5.5", priority: 9, visibility: "list" },
    ];
    const saved = ["azu/image", "combo/excuters", "combo/free-models", "combo/luna", "combo/planners", "local/model"];
    expect(applyRoutedModelPickerPreset(rows, saved, "provider")).toBe(true);
    const sorted = rows.toSorted((a, b) => a.priority - b.priority).map(row => row.slug);
    expect(sorted).toEqual([
      "gpt-5.5", "azu/image", "combo/dynamic", "combo/excuters", "combo/free-models", "combo/planners", "local/model",
    ]);
    expect(rows.slice(0, 3).map(row => row[SPAWN_PRIORITY_FIELD])).toEqual([0, 1, 5]);
    const once = structuredClone(rows);
    applyRoutedModelPickerPreset(rows, saved, "provider");
    expect(rows).toEqual(once);
    expect(rows.find(row => row.slug === "gpt-5.5")?.priority).toBe(9);
  });

  test("manual orders and native-inclusive orders keep their existing behavior", () => {
    const rows = [routed("combo/excuters", 0), routed("combo/planners", 1002, 5)];
    const before = structuredClone(rows);
    expect(applyRoutedModelPickerPreset(rows, ["combo/planners"], undefined)).toBe(false);
    expect(applyRoutedModelPickerPreset(rows, ["gpt-5.5", "combo/planners"], "provider")).toBe(false);
    expect(rows).toEqual(before);
  });

  test("live Codex and Claude projections apply the same provider policy", () => {
    const models = [
      { provider: "combo", id: "planners" }, { provider: "local", id: "model" },
      { provider: "combo", id: "excuters" }, { provider: "azu", id: "model" },
      { provider: "combo", id: "dynamic" }, { provider: "combo", id: "free-models" },
    ];
    const saved = ["azu/model", "combo/excuters", "combo/free-models", "combo/luna", "combo/planners", "local/model"];
    const featured = ["combo/excuters", "combo/free-models"];
    const expected = ["azu/model", "combo/dynamic", "combo/excuters", "combo/free-models", "combo/planners", "local/model"];
    expect(orderForModelPicker(models, saved, featured, "provider").map(model => `${model.provider}/${model.id}`))
      .toEqual(expected);
    const entries = buildCatalogEntries(null, [], models, featured, false, "default", new Set(), [],
      new Set(), new Set(), undefined, undefined, undefined, false, saved, undefined, undefined, undefined, "provider");
    expect(entries.filter(entry => entry.visibility === "list" && expected.includes(String(entry.slug)))
      .toSorted((a, b) => Number(a.priority) - Number(b.priority)).map(entry => entry.slug)).toEqual(expected);
  });

  test("usage ranking matches the dashboard and refreshes only after the model set changes", async () => {
    resetPickerSnapshotCacheForTests();
    const config = { modelPickerOrderMode: "most-used" as const, modelPickerOrder: ["alpha/old", "beta/existing"] };
    const models = [{ provider: "alpha", id: "new" }, { provider: "beta", id: "existing" }];
    const usage = [{ provider: "alpha", model: "new", requests: 7 }, { provider: "beta", model: "existing", requests: 3 }];
    let reads = 0;
    const load = async () => { reads++; return usage; };
    const first = await refreshMostUsedPickerSnapshot(config, models, load);
    expect(first?.order).toEqual(["alpha/new", "beta/existing"]);
    usage[1]!.requests = 10;
    expect((await refreshMostUsedPickerSnapshot(config, models, load))?.order).toEqual(first?.order);
    expect(reads).toBe(1);
    const changed = [...models, { provider: "gamma", id: "new" }];
    expect((await refreshMostUsedPickerSnapshot(config, changed, load))?.order)
      .toEqual(["beta/existing", "alpha/new", "gamma/new"]);
    expect(reads).toBe(2);
    resetPickerSnapshotCacheForTests();
  });

  test("an unavailable usage scan retries and a concurrent inventory change is not adopted", async () => {
    resetPickerSnapshotCacheForTests();
    const config = { modelPickerOrderMode: "most-used" as const, modelPickerOrder: ["p/old"],
      providers: { p: { adapter: "openai-chat" as const, models: ["old"] } } };
    const models = [{ provider: "p", id: "new" }];
    expect(await refreshMostUsedPickerSnapshot(config, models, async () => null)).toBeNull();
    let release!: (rows: { provider: string; model: string; requests: number }[]) => void;
    const pending = refreshMostUsedPickerSnapshot(config, models, () => new Promise(resolve => { release = resolve; }));
    config.providers.p.models.push("other");
    release([{ provider: "p", model: "new", requests: 1 }]);
    expect(await pending).toBeNull();
    resetPickerSnapshotCacheForTests();
  });

  test("a refreshed usage snapshot persists only if picker settings and inventory still match", async () => {
    const previousHome = process.env.OPENCODEX_HOME;
    const home = mkdtempSync(join(tmpdir(), "ocx-picker-policy-"));
    process.env.OPENCODEX_HOME = home;
    try {
      saveConfig({ port: 10100, defaultProvider: "p", providers: {
        p: { adapter: "openai-chat", baseUrl: "https://fixture.invalid/v1", authMode: "key", apiKey: "fixture-key", liveModels: false, models: ["old", "new"] },
      }, modelPickerOrderMode: "most-used", modelPickerOrder: ["p/old"] });
      const config = loadConfig();
      const refreshed = await refreshMostUsedPickerSnapshot(config, [{ provider: "p", id: "new" }, { provider: "p", id: "old" }],
        async () => [{ provider: "p", model: "new", requests: 1 }]);
      expect(refreshed).not.toBeNull();
      persistMostUsedPickerSnapshot(config, refreshed!);
      expect(loadConfig().modelPickerOrder).toEqual(["p/new", "p/old"]);
      expect(config.modelPickerOrder).toEqual(["p/new", "p/old"]);
      const stale = await refreshMostUsedPickerSnapshot(config, [{ provider: "p", id: "old" }], async () => []);
      expect(stale).not.toBeNull();
      const changed = loadConfig();
      changed.providers.p!.models!.push("another");
      saveConfig(changed);
      persistMostUsedPickerSnapshot(config, stale!);
      expect(loadConfig().modelPickerOrder).toEqual(["p/new", "p/old"]);
      changed.modelPickerOrderMode = "provider";
      saveConfig(changed);
      persistMostUsedPickerSnapshot(config, stale!);
      expect(loadConfig().modelPickerOrderMode).toBe("provider");
      expect(loadConfig().modelPickerOrder).toEqual(["p/new", "p/old"]);
    } finally {
      resetPickerSnapshotCacheForTests();
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      removeTreeWithRetry(home);
    }
  });

  test("usage snapshots survive restart and refresh again when models change", async () => {
    const previousHome = process.env.OPENCODEX_HOME;
    const home = mkdtempSync(join(tmpdir(), "ocx-picker-usage-"));
    process.env.OPENCODEX_HOME = home;
    const add = (id: string, model: string) => appendUsageEntry({
      requestId: id, timestamp: Date.now(), provider: "p", model, status: 200, durationMs: 1, usageStatus: "reported",
    });
    try {
      saveConfig({ port: 10100, defaultProvider: "p", providers: {
        p: { adapter: "openai-chat", baseUrl: "https://fixture.invalid/v1", authMode: "key", apiKey: "fixture-key", liveModels: false, models: ["old", "new", "another"] },
      }, modelPickerOrderMode: "most-used", modelPickerOrder: ["p/old"] });
      const config = loadConfig();
      add("new-1", "new"); add("new-2", "new"); add("old-1", "old");
      const models = [{ provider: "p", id: "new" }, { provider: "p", id: "old" }];
      const first = await refreshMostUsedPickerSnapshot(config, models);
      expect(first?.order).toEqual(["p/new", "p/old"]);
      persistMostUsedPickerSnapshot(config, first!);
      resetPickerSnapshotCacheForTests();
      resetUsageAggregateCacheForTests();
      add("old-2", "old"); add("old-3", "old"); add("old-4", "old");
      const afterRestart = loadConfig();
      expect(await refreshMostUsedPickerSnapshot(afterRestart, models)).toBeNull();
      const second = await refreshMostUsedPickerSnapshot(afterRestart, [...models, { provider: "p", id: "another" }]);
      expect(second?.order).toEqual(["p/old", "p/new", "p/another"]);
      persistMostUsedPickerSnapshot(afterRestart, second!);
      const empty = await refreshMostUsedPickerSnapshot(afterRestart, []);
      expect(empty?.order).toEqual([]);
      persistMostUsedPickerSnapshot(afterRestart, empty!);
      expect(loadConfig().modelPickerOrderMode).toBe("most-used");
      expect(loadConfig().modelPickerOrder).toEqual([]);
    } finally {
      resetPickerSnapshotCacheForTests();
      resetUsageAggregateCacheForTests();
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      removeTreeWithRetry(home);
    }
  });
});
