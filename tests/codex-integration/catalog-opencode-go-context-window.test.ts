import { describe, expect, test } from "bun:test";
import { augmentRoutedModelsWithMetadata, buildCatalogEntries } from "../../src/codex/catalog";
import { buildClaudeContextWindows, withOneMillionMarker } from "../../src/claude/context-windows";
import { applyCatalogModelMetadata } from "../../src/codex/catalog/effort";
import { applyCatalogMetadata, ensureStrictCatalogFields } from "../../src/codex/catalog/parsing";
import type { CatalogModel, RawEntry } from "../../src/codex/catalog/parsing";
import { getModelMetadata } from "../../src/generated/model-metadata";
import { getProviderRegistryEntry } from "../../src/providers/registry";
import type { OcxProviderConfig } from "../../src/types";


/** models.dev `limit.context` for the ids OpenCode Go serves without publishing a window. */
const EXPECTED_WINDOWS = [
  ["qwen3.8-flash", 1_000_000],
  ["qwen3.8-max", 1_000_000],
  ["hy4-preview", 1_024_000],
  ["omen-alpha", 500_000],
  ["union-alpha", 262_144],
  ["longcat-2.0", 1_000_000],
  ["gpt-5.6-luna", 1_050_000],
  ["muse-spark-1.3-contributor", 1_048_576],
  // Second pass over the same payload: the remaining ids models.dev publishes for this
  // provider, so the bundle is now complete as far as the authoritative source goes.
  ["glm-5.3-flash", 1_000_000],
  ["muse-spark-1.2-contributor", 1_048_576],
  ["ox-alpha-free", 1_000_000],
] as const;

const STRICT_FALLBACK_WINDOW = 128_000;

function serialize(model: CatalogModel): RawEntry {
  const entry: RawEntry = { slug: model.provider + "/" + model.id } as RawEntry;
  applyCatalogMetadata(entry, model.provider, model.id, model.contextCap);
  applyCatalogModelMetadata(entry, model);
  return ensureStrictCatalogFields(entry, { isRouted: true });
}

function discovered(id: string): CatalogModel {
  return { provider: "opencode-go", id, owned_by: "opencode-go" };
}

describe("OpenCode Go routed context windows (#4944)", () => {
  test("the generated registry answers for every served id", () => {
    for (const [id, contextWindow] of EXPECTED_WINDOWS) {
      expect(getModelMetadata("opencode-go", id)?.contextWindow, id).toBe(contextWindow);
    }
  });

  test("a row with no published window serializes with the registry window", () => {
    for (const [id, contextWindow] of EXPECTED_WINDOWS) {
      const entry = serialize(discovered(id));

      expect(entry.context_window, id).toBe(contextWindow);
      expect(entry.max_context_window, id).toBe(contextWindow);
      expect(entry.context_window, id).not.toBe(STRICT_FALLBACK_WINDOW);
    }
  });

  test("the derived catalog entry carries the window end to end", () => {
    for (const [id, contextWindow] of EXPECTED_WINDOWS) {
      const slug = "opencode-go/" + id;
      const entry = buildCatalogEntries(null, [], [discovered(id)])
        .find(row => row.slug === slug);

      expect(entry, slug).toBeDefined();
      expect(entry?.context_window, slug).toBe(contextWindow);
      expect(entry?.auto_compact_token_limit, slug).toBe(Math.floor(contextWindow * 0.9));
    }
  });

  test("the generated table never undercuts the registry's declared DeepSeek windows", () => {
    // models.dev publishes 1000000 for opencode-go/deepseek-v4.1-flash and
    // opencode-go/deepseek-v4-flash-vision-exp, but this repository deliberately declares
    // 1_048_576 for both in data/providers/registry.v1.json, citing DeepSeek's official
    // Codex setup script and calling the 1,000,000 figure a rounded approximation. The registry
    // hint wins wherever it applies, so copying the lower number into the snapshot would fix
    // nothing and would silently lower the window on any row that does not receive provider
    // hints. They are therefore left out of the snapshot refresh.
    //
    // This is the invariant, not the omission: a later refresh may add these ids, but only
    // carrying a window at least as large as the one the registry already promises.
    const declared = getProviderRegistryEntry("opencode-go")?.modelContextWindows;

    for (const id of ["deepseek-v4.1-flash", "deepseek-v4-flash-vision-exp"] as const) {
      const registryWindow = declared?.[id];
      expect(registryWindow, id).toBe(1_048_576);

      const generated = getModelMetadata("opencode-go", id)?.contextWindow;
      if (generated !== undefined) expect(generated, id).toBeGreaterThanOrEqual(registryWindow!);
    }
  });
});

const CAP_PROVIDERS = {
  "opencode-go": {
    adapter: "openai-chat",
    baseUrl: "https://opencode-go.test/v1",
    apiKey: "sk-test",
  } as OcxProviderConfig,
};

const backfilled = (
  live: CatalogModel[],
  caps?: { providerContextCaps: Record<string, number> },
): CatalogModel | undefined =>
  augmentRoutedModelsWithMetadata(live, ["opencode-go"], CAP_PROVIDERS, caps)
    .find(model => model.provider === "opencode-go" && model.id === "qwen3.8-flash");

describe("routed metadata backfills a live row's context window (#4971)", () => {
  test("a live row with no window receives the published one", () => {
    const model = backfilled([discovered("qwen3.8-flash")]);

    expect(model?.contextWindow).toBe(1_000_000);
  });

  test("the backfilled window reaches the Claude marker that could not see it", () => {
    // The end of the chain, and the part a serialized-entry fix cannot cover: an absent
    // window is filtered out of this map entirely, so the selector stayed unmarked.
    const model = backfilled([discovered("qwen3.8-flash")]);
    const windows = buildClaudeContextWindows([], [model!]);

    expect(windows["opencode-go/qwen3.8-flash"]).toBe(1_000_000);
    expect(withOneMillionMarker("opencode-go/qwen3.8-flash", windows))
      .toBe("opencode-go/qwen3.8-flash[1m]");

    const bare = buildClaudeContextWindows([], [discovered("qwen3.8-flash")]);
    expect(bare["opencode-go/qwen3.8-flash"]).toBeUndefined();
    expect(withOneMillionMarker("opencode-go/qwen3.8-flash", bare))
      .toBe("opencode-go/qwen3.8-flash");
  });

  test("a live window the upstream did report still wins", () => {
    const model = backfilled([{ ...discovered("qwen3.8-flash"), contextWindow: 262_144 }]);

    expect(model?.contextWindow).toBe(262_144);
  });

  test("providerContextCaps still caps a backfilled window", () => {
    const model = backfilled(
      [discovered("qwen3.8-flash")],
      { providerContextCaps: { "opencode-go": 350_000 } },
    );

    expect(model).toMatchObject({ contextWindow: 350_000, contextCap: 350_000, contextCapped: true });
  });

  test("the row is replaced in place rather than duplicated", () => {
    const models = augmentRoutedModelsWithMetadata(
      [discovered("qwen3.8-flash")],
      ["opencode-go"],
      CAP_PROVIDERS,
    );

    expect(models.filter(m => `${m.provider}/${m.id}` === "opencode-go/qwen3.8-flash"))
      .toHaveLength(1);
    expect(models.some(m => m.id === "qwen3.6-plus")).toBe(true);
  });
});
