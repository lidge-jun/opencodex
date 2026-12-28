import { describe, expect, test } from "bun:test";
import { buildAnthropicModelInfos, configuredRoutedDisplayName, nativeEffectiveLadder } from "../../src/claude/model-info";
import { gatherRoutedModels, nativeEffortClamp } from "../../src/codex/catalog";
import { getProviderRegistryEntry } from "../../src/providers/registry";
import { cursorFastCapableBases, cursorFastIdFor } from "../../src/adapters/cursor/catalog";
import type { OcxConfig } from "../../src/types";

describe("anthropic-flavor ModelInfo discovery entries (devlog 130 B4b)", () => {
  test.each(["anthropic", "anthropic-apikey"])("%s registry image inputs reach Claude discovery aliases", async (provider) => {
    const models = await gatherRoutedModels({
      port: 10100,
      defaultProvider: provider,
      providers: {
        [provider]: {
          adapter: "anthropic",
          baseUrl: "https://api.anthropic.com",
          authMode: provider === "anthropic" ? "oauth" : "key",
          liveModels: false,
        },
      },
    });
    const routed = models.filter(model => model.provider === provider);
    expect(routed.length).toBeGreaterThan(0);
    for (const idStyle of ["readable", "desktop3p"] as const) {
      const infos = buildAnthropicModelInfos([], routed, undefined, idStyle);
      expect(infos.length).toBeGreaterThanOrEqual(routed.length);
      expect(infos.some(info => info.id.endsWith("[1m]"))).toBe(true);
      for (const info of infos) {
        expect(info.capabilities.image_input.supported).toBe(true);
      }
    }
  });

  test("routed model with adapter-reported ladder advertises exactly those rungs", () => {
    const [info] = buildAnthropicModelInfos([], [{
      provider: "cursor", id: "gpt-5.6-luna",
      reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
      contextWindow: 1_000_000,
      inputModalities: ["text", "image"],
    }]);
    expect(info!.id).toMatch(/^claude-opus-4-8-[a-z][0-9a-z]{2}$/);
    expect(info!.display_name).toBe("gpt-5.6-luna (cursor)");
    expect(info!.type).toBe("model");
    expect(info!.created_at).toBe("2026-01-01T00:00:00Z");
    expect(info!.max_input_tokens).toBe(1_000_000);
    expect(info!.max_tokens).toBeNull();
    expect(info!.capabilities.effort.supported).toBe(true);
    expect(info!.capabilities.effort.low.supported).toBe(true);
    expect(info!.capabilities.effort.max.supported).toBe(true);
    expect(info!.capabilities.effort.xhigh).toEqual({ supported: true });
    expect(info!.capabilities.thinking.supported).toBe(true);
    expect(info!.capabilities.thinking.types.adaptive.supported).toBe(true);
    expect(info!.capabilities.image_input.supported).toBe(true);
  });

  test("routed model WITHOUT a reported ladder never guesses (supported:false)", () => {
    const [info] = buildAnthropicModelInfos([], [{ provider: "p", id: "mystery-model" }]);
    expect(info!.capabilities.effort.supported).toBe(false);
    expect(info!.capabilities.effort.xhigh).toBeNull();
    expect(info!.capabilities.thinking.supported).toBe(false);
    expect(info!.max_input_tokens).toBeNull();
  });

  test("generic toggle-only models publish enabled thinking without claiming adaptive", () => {
    const [info] = buildAnthropicModelInfos([], [{
      provider: "p",
      id: "toggle-only",
      supportsReasoning: true,
      supportsThinkingToggle: true,
      supportsReasoningEffort: false,
    }]);
    expect(info!.capabilities.thinking).toEqual({
      supported: true,
      types: { adaptive: { supported: false }, enabled: { supported: true } },
    });
  });

  test.each([
    {
      name: "fixed reasoning",
      capabilities: { supportsReasoning: true, supportsThinkingToggle: false, supportsReasoningEffort: false },
      ladder: ["high"],
      effort: false,
      thinking: { supported: true, adaptive: false, enabled: false },
    },
    {
      name: "effort-only reasoning",
      capabilities: { supportsReasoning: true, supportsThinkingToggle: false, supportsReasoningEffort: true },
      ladder: ["high"],
      effort: true,
      thinking: { supported: true, adaptive: true, enabled: false },
    },
    {
      name: "combined controls",
      capabilities: { supportsReasoning: true, supportsThinkingToggle: true, supportsReasoningEffort: true },
      ladder: ["high"],
      effort: true,
      thinking: { supported: true, adaptive: true, enabled: true },
    },
    {
      name: "explicitly unsupported reasoning",
      capabilities: { supportsReasoning: false, supportsThinkingToggle: true, supportsReasoningEffort: true },
      ladder: ["high"],
      effort: false,
      thinking: { supported: false, adaptive: false, enabled: false },
    },
    {
      name: "effort declaration without a usable Claude rung",
      capabilities: { supportsReasoning: true, supportsThinkingToggle: false, supportsReasoningEffort: true },
      ladder: [],
      effort: false,
      thinking: { supported: true, adaptive: false, enabled: false },
    },
  ])("$name preserves independent reasoning axes", ({ capabilities, ladder, effort, thinking }) => {
    const [info] = buildAnthropicModelInfos([], [{ provider: "p", id: "model", reasoningEfforts: ladder, ...capabilities }]);
    expect(info!.capabilities.effort.supported).toBe(effort);
    expect(info!.capabilities.thinking).toEqual({
      supported: thinking.supported,
      types: { adaptive: { supported: thinking.adaptive }, enabled: { supported: thinking.enabled } },
    });
  });

  test("MiMo V2.6 publishes its documented enabled-only thinking switch", () => {
    const [info] = buildAnthropicModelInfos([], [{
      provider: "xiaomi",
      id: "mimo-v2.6-pro",
      ...getProviderRegistryEntry("xiaomi")!.modelCapabilities!["mimo-v2.6-pro"],
    }]);
    expect(info!.capabilities.effort.supported).toBe(false);
    expect(info!.capabilities.thinking).toEqual({
      supported: true,
      types: { adaptive: { supported: false }, enabled: { supported: true } },
    });
  });

  test("non-anthropic rungs (ultra) are filtered out of the capability set", () => {
    const [info] = buildAnthropicModelInfos([], [{ provider: "p", id: "m", reasoningEfforts: ["ultra"] }]);
    expect(info!.capabilities.effort.supported).toBe(false);
  });

  test("real anthropic routed models keep their canonical id", () => {
    const [info] = buildAnthropicModelInfos([], [{ provider: "anthropic", id: "claude-opus-4-8", reasoningEfforts: ["low", "high", "max"] }]);
    expect(info!.id).toBe("claude-opus-4-8");
    expect(info!.capabilities.effort.max.supported).toBe(true);
  });

  test("readable Fable rows keep base and 1M selections distinct in Claude Code", () => {
    const infos = buildAnthropicModelInfos([], [{
      provider: "anthropic",
      id: "claude-fable-5-1",
      contextWindow: 1_000_000,
      maxInputTokens: 1_000_000,
    }], undefined, "readable");

    expect(infos.map(info => info.id)).toEqual([
      "claude-fable-5-1",
      "ocx-claude-native--claude-fable-5-1[1m]",
    ]);
    expect(infos[1]!.display_name).toBe("claude-fable-5-1 (anthropic) · 1M");
    expect(infos[1]!.max_input_tokens).toBe(1_000_000);
  });

  test("native effective ladder only advertises clamp-identity rungs (audit R4#1)", () => {
    for (const slug of ["gpt-5.5", "gpt-5.6-luna", "gpt-5.6-sol"]) {
      for (const rung of nativeEffectiveLadder(slug)) {
        expect(rung).not.toBe("ultra");
        const clamped = nativeEffortClamp(slug, rung);
        // null = identity passthrough; a non-null clamp result must equal the rung itself.
        if (clamped !== null) expect(clamped).toBe(rung);
      }
    }
  });

  test("duplicate ids are deduplicated", () => {
    const infos = buildAnthropicModelInfos([], [
      { provider: "p", id: "m" },
      { provider: "p", id: "m" },
    ]);
    expect(infos).toHaveLength(1);
  });

  test("[1m] picker variants: only >=1M models get a second row (devlog 260712 B1)", () => {
    const infos = buildAnthropicModelInfos([], [
      { provider: "cursor", id: "gpt-5.6-luna", contextWindow: 1_000_000, reasoningEfforts: ["low", "high", "max"] },
      { provider: "mock", id: "small-model", contextWindow: 128_000 },
    ]);
    const ids = infos.map(i => i.id);
    const lunaBase = ids.find(id => !id.includes("[1m]") && id !== ids[0]) ?? ids[0];
    const variants = infos.filter(i => i.id.endsWith("[1m]"));
    expect(variants).toHaveLength(1);
    expect(variants[0]!.id).toBe(`${infos[0]!.id}[1m]`);
    expect(variants[0]!.display_name.endsWith("· 1M")).toBe(true);
    expect(variants[0]!.max_input_tokens).toBe(1_000_000);
    // capabilities are shared with the base row.
    expect(variants[0]!.capabilities.effort.max.supported).toBe(true);
    expect(String(lunaBase)).toBeDefined();
  });

  test("[1m] variants skip natives — none have a >=1M window after gpt-5.4 retirement", () => {
    // gpt-5.4 was the only authoritative 1M native; that override is gone. gpt-5.6-sol
    // stays below 1M even with the long-window opt-in; gpt-5.5 and Astra default to 272k.
    const infos = buildAnthropicModelInfos(["gpt-5.6-sol", "gpt-5.5", "gpt-6-astra"], []);
    expect(infos.filter(i => i.id.endsWith("[1m]"))).toHaveLength(0);
  });

  test("native OpenAI rows carry max_input_tokens so Claude Code skips the 200k fallback (#1218)", () => {
    const infos = buildAnthropicModelInfos(["gpt-5.6-sol", "gpt-5.5"], []);
    const sol = infos.find(i => i.display_name === "gpt-5.6-sol (native)");
    const gpt55 = infos.find(i => i.display_name === "gpt-5.5 (native)");
    // Default native 5.6 follows the Codex 272k window, so the input ceiling matches it.
    expect(sol!.max_input_tokens).toBe(272_000);
    expect(gpt55!.max_input_tokens).toBe(272_000);
  });

  test("a routed row with its own input ceiling reports it on both the base and [1m] rows", () => {
    // The same GPT-5.6 contract reaching Claude through a provider rather than the native
    // path: a 1.05M window with a 922k input ceiling. Reporting the window here would push
    // Claude Code past what the upstream accepts, and the [1m] variant's flat 1e6 would too.
    const infos = buildAnthropicModelInfos([], [
      { provider: "cursor", id: "gpt-5.6-sol", contextWindow: 1_050_000, maxInputTokens: 922_000 },
    ]);
    const base = infos.find(i => !i.id.endsWith("[1m]"));
    const variant = infos.find(i => i.id.endsWith("[1m]"));
    expect(base!.max_input_tokens).toBe(922_000);
    expect(variant!.max_input_tokens).toBe(922_000);
  });

  test("a routed row without an input ceiling still reports its window", () => {
    const infos = buildAnthropicModelInfos([], [
      { provider: "cursor", id: "plain", contextWindow: 400_000 },
    ]);
    expect(infos[0]!.max_input_tokens).toBe(400_000);
  });

  test("[1m] variant never double-suffixes or duplicates (audit R1#11)", () => {
    const infos = buildAnthropicModelInfos([], [
      // Anthropic passthrough keeps its id verbatim, so an id already carrying the
      // marker must not grow a second one.
      { provider: "anthropic", id: "claude-opus-4-6[1m]", contextWindow: 1_000_000 },
    ]);
    expect(infos.filter(i => i.id.includes("[1m][1m]")).length).toBe(0);
    expect(infos).toHaveLength(1);
  });

  test("no [1m] rows for sub-1M models, even with auto-context enabled (#854 contract)", () => {
    const auto = { enabled: true, compactWindow: 350_000 };
    const infos = buildAnthropicModelInfos(["gpt-5.5", "gpt-5.6-sol"], [
      { provider: "mock", id: "small-model", contextWindow: 128_000 },
      { provider: "mock", id: "mid-model", contextWindow: 300_000 }, // < compact window: unsafe, no row
    ], auto);
    const variants = infos.filter(i => i.id.endsWith("[1m]"));
    // The [1m] marker makes Claude Code account 1e6 tokens. No surviving native
    // is >=1M, and auto-context must not mint the marker for 272k natives or
    // sub-compact-window mocks (#854).
    expect(variants).toHaveLength(0);
  });

  test("auto-context never widens anthropic passthrough rows (audit 021 #3)", () => {
    const auto = { enabled: true, compactWindow: 350_000 };
    const infos = buildAnthropicModelInfos([], [
      { provider: "anthropic", id: "claude-opus-4-8", contextWindow: 500_000 },
      { provider: "anthropic", id: "claude-big-5", contextWindow: 1_000_000 },
    ], auto);
    const variants = infos.filter(i => i.id.endsWith("[1m]"));
    expect(variants).toHaveLength(1); // only the genuine 1M anthropic row
    expect(variants[0]!.display_name.includes("claude-big-5")).toBe(true);
  });

  test("readable id style serves ocx-claude ids with hash fallback + readable [1m] variants (devlog 050)", () => {
    const auto = { enabled: true, compactWindow: 350_000 };
    const infos = buildAnthropicModelInfos(["gpt-5.5"], [
      { provider: "cursor", id: "gpt-5.6-luna", contextWindow: 1_000_000 },
      { provider: "anthropic", id: "claude-opus-4-8", contextWindow: 200_000 },
      { provider: "weird--provider", id: "m1", contextWindow: 128_000 }, // unrepresentable -> hash fallback
    ], auto, "readable");
    const ids = infos.map(i => i.id);
    expect(ids).toContain("ocx-claude-native--gpt-5.5");
    // 272k native: NO [1m] variant under the authoritative-window contract.
    expect(ids).not.toContain("ocx-claude-native--gpt-5.5[1m]");
    expect(ids).toContain("ocx-claude-cursor--gpt-5.6-luna");
    expect(ids).toContain("ocx-claude-cursor--gpt-5.6-luna[1m]");
    expect(ids).toContain("claude-opus-4-8"); // anthropic canonical passthrough
    expect(ids.some(id => /^claude-opus-4-8-[a-z][0-9a-z]{2}$/.test(id))).toBe(true); // fallback row survives
    // Default style stays hashed (desktop contract untouched).
    const hashed = buildAnthropicModelInfos(["gpt-5.6-sol"], [], auto);
    expect(hashed.map(i => i.id).some(id => id.startsWith("ocx-claude-"))).toBe(false);
  });
});


describe("saved picker order changes groups after identity selection", () => {
  test.each(["readable", "desktop3p"] as const)("%s keeps native and featured groups, metadata and siblings", idStyle => {
    const models = [
      { provider: "p", id: "featured", contextWindow: 1_000_000, reasoningEfforts: ["high"] },
      { provider: "p", id: "a", contextWindow: 1_000_000, reasoningEfforts: ["high"] },
      { provider: "p", id: "b", contextWindow: 1_000_000, reasoningEfforts: ["high"] },
    ];
    const alias = (provider: string, id: string) => `${provider}-${id}`;
    const before = buildAnthropicModelInfos(["gpt-5.5"], models, undefined, idStyle, alias, undefined, false, () => true);
    const after = buildAnthropicModelInfos(["gpt-5.5"], models, undefined, idStyle, alias, undefined, false, () => true,
      { modelPickerOrder: ["p/b", "p/a", "p/featured"], featured: ["p/featured"] });
    expect(after.filter(row => !row.id.includes("[1m]") && !row.id.endsWith("--fast")).map(row => row.display_name))
      .toEqual(["gpt-5.5 (native)", "featured (p)", "b (p)", "a (p)"]);
    expect(after.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual(before.toSorted((a, b) => a.id.localeCompare(b.id)));
    const b = after.findIndex(row => row.display_name === "b (p)");
    expect(after.slice(b, b + 3).map(row => row.display_name)).toEqual(["b (p)", "b (p) · 1M", "b (p) · Fast"]);
  });
  test("a saved sort never changes the first-wins alias collision mapping", () => {
    const models = [{ provider: "p", id: "a" }, { provider: "p", id: "b" }];
    const result = buildAnthropicModelInfos([], models, undefined, "desktop3p", () => "collision", undefined, false, undefined,
      { modelPickerOrder: ["p/b", "p/a"] });
    expect(result.map(row => [row.id, row.display_name])).toEqual([["collision", "a (p)"]]);
  });
});

describe("Claude Code picker description (replaces the generic \"From gateway\" line)", () => {
  test("readable rows describe the route OpenCodex serves them through", () => {
    const infos = buildAnthropicModelInfos(["gpt-5.5"], [
      { provider: "xai", id: "grok-4.7", contextWindow: 500_000 },
    ], undefined, "readable");
    const native = infos.find(i => i.display_name === "gpt-5.5 (native)");
    const routed = infos.find(i => i.display_name === "grok-4.7 (xai)");
    expect(native?.description).toBe("Routed by OpenCodex to native gpt-5.5");
    expect(routed?.description).toBe("Routed by OpenCodex to xai/grok-4.7");
  });

  // A 1M row is the same route with a larger window; a Fast row selects a different tier or
  // variant, so its description says so the way its display name does.
  test("1M siblings keep the base description and Fast siblings name the Fast tier", () => {
    const infos = buildAnthropicModelInfos([], [
      { provider: "p", id: "big", contextWindow: 1_000_000 },
    ], undefined, "readable", undefined, undefined, false, () => true);
    expect(infos.map(i => [i.display_name, i.description])).toEqual([
      ["big (p)", "Routed by OpenCodex to p/big"],
      ["big (p) · 1M", "Routed by OpenCodex to p/big"],
      ["big (p) · Fast", "Routed by OpenCodex to p/big · Fast"],
    ]);
  });

  test("Desktop 3P rows stay unchanged (no description field)", () => {
    const infos = buildAnthropicModelInfos(["gpt-5.5"], [{ provider: "xai", id: "grok-4.7" }], undefined, "desktop3p");
    for (const info of infos) expect("description" in info).toBe(false);
  });
});

describe("routed rows honour providers.<p>.modelDisplayNames", () => {
  // A second subscription pool lists the same model ids as the client's own login; the
  // operator label is what tells the picker rows apart without spelling the raw id.
  const labels: Record<string, string> = { "claude-sonnet-5-5": "Sonnet 5.5" };
  const routedDisplayName = (model: { provider: string; id: string }) =>
    model.provider === "anthropic2" ? labels[model.id] : undefined;

  test("a labelled row and its 1M and Fast siblings use the label; ids are unchanged", () => {
    const routed = [
      { provider: "anthropic2", id: "claude-sonnet-5-5", contextWindow: 1_000_000 },
      { provider: "anthropic2", id: "claude-haiku-5-5", contextWindow: 200_000 },
    ];
    const plain = buildAnthropicModelInfos([], routed, undefined, "readable", undefined, undefined, false, () => true);
    const named = buildAnthropicModelInfos([], routed, undefined, "readable", undefined, undefined, false, () => true,
      undefined, routedDisplayName);
    expect(named.map(i => i.id)).toEqual(plain.map(i => i.id));
    expect(named.map(i => i.description)).toEqual(plain.map(i => i.description));
    expect(named.map(i => i.display_name)).toEqual([
      "Sonnet 5.5 (anthropic2)",
      "Sonnet 5.5 (anthropic2) · 1M",
      "Sonnet 5.5 (anthropic2) · Fast",
      "claude-haiku-5-5 (anthropic2)",
      "claude-haiku-5-5 (anthropic2) · Fast",
    ]);
  });

  test("native rows never consult the resolver", () => {
    const infos = buildAnthropicModelInfos(["gpt-5.5"], [], undefined, "readable", undefined, undefined, false,
      undefined, undefined, () => "Renamed");
    expect(infos[0]!.display_name).toBe("gpt-5.5 (native)");
  });

  test("a fastMode-rewritten Cursor row keeps its listed id rather than the base label", () => {
    const base = [...cursorFastCapableBases()][0]!;
    const fastId = cursorFastIdFor(base)!;
    const [info] = buildAnthropicModelInfos([], [{ provider: "cursor", id: base }], undefined, "readable",
      undefined, undefined, true, undefined, undefined, () => "Cursor Base");
    expect(info!.display_name).toBe(`${fastId} (cursor)`);
  });

  test("labels gathered from provider config reach the row; unlabelled rows keep the raw id", async () => {
    const config = {
      port: 10100,
      defaultProvider: "anthropic2",
      providers: {
        anthropic2: {
          adapter: "anthropic",
          baseUrl: "https://api.anthropic.com",
          authMode: "key",
          apiKey: "k",
          liveModels: false,
          models: ["claude-sonnet-5-5", "claude-haiku-5-5"],
          modelDisplayNames: { "claude-sonnet-5-5": "Sonnet 5.5" },
        },
      },
    } as unknown as OcxConfig;
    const routed = (await gatherRoutedModels(config)).filter(model => model.provider === "anthropic2");
    const infos = buildAnthropicModelInfos([], routed, undefined, "readable", undefined, undefined, false, undefined,
      undefined, configuredRoutedDisplayName(config));
    const byId = new Map(infos.map(info => [info.id, info.display_name]));
    expect(byId.get("ocx-claude-anthropic2--claude-sonnet-5-5")).toBe("Sonnet 5.5 (anthropic2)");
    expect(byId.get("ocx-claude-anthropic2--claude-haiku-5-5")).toBe("claude-haiku-5-5 (anthropic2)");
  });

  test("customModels.displayName precedes modelDisplayNames while blank, control-char, and >128-char entries fall through (#9327)", () => {
    const config = {
      providers: { anthropic2: { adapter: "anthropic", baseUrl: "https://api.anthropic.com",
        modelDisplayNames: { "claude-sonnet-5-5": "Provider Sonnet", "claude-haiku-5-5": "Provider Haiku", "claude-opus-4-8": "Provider Opus", "claude-fable-5-1": "Provider Fable" } } },
      customModels: [
        { id: "1", provider: "anthropic2", modelId: "claude-sonnet-5-5", displayName: "₁Custom Sonnet", addedAt: "2026-12-04T00:00:00Z" },
        { id: "2", provider: "anthropic2", modelId: "claude-haiku-5-5", displayName: "   ", addedAt: "2026-12-04T00:00:00Z" },
        { id: "3", provider: "anthropic2", modelId: "claude-opus-4-8", displayName: "Bad\u2028Opus", addedAt: "2026-12-04T00:00:00Z" },
        { id: "4", provider: "anthropic2", modelId: "claude-fable-5-1", displayName: "X".repeat(129), addedAt: "2026-12-04T00:00:00Z" },
      ],
    } as unknown as OcxConfig;
    const routed = ["claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-4-8", "claude-fable-5-1"].map(id => ({ provider: "anthropic2", id }));
    const infos = buildAnthropicModelInfos([], routed, undefined, "readable", undefined, undefined, false, undefined, undefined, configuredRoutedDisplayName(config));
    expect(infos.map(info => info.display_name)).toEqual(["₁Custom Sonnet (anthropic2)", "Provider Haiku (anthropic2)", "Provider Opus (anthropic2)", "Provider Fable (anthropic2)"]);
  });
});
