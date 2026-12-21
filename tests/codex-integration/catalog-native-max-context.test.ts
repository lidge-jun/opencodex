import { describe, expect, test } from "bun:test";
import { CODEX_ACCOUNT_BOUND_CATALOG_KIND } from "../../src/codex/catalog/account-models";
import { applyNativeRosterCapabilities } from "../../src/codex/catalog/access-programs";
import { buildCatalogEntries, mergeCatalogEntriesForSync } from "../../src/codex/catalog/build-entries";
import { MAIN_CODEX_ACCOUNT_ID } from "../../src/codex/main-account";
import { nativeContextLimits, type NativeContextLimitsInput } from "../../src/codex/catalog/metadata";
import { applyNativeOpenAiContextOverride, ensureStrictCatalogFields, type RawEntry } from "../../src/codex/catalog/parsing";

function nativeRow(slug = "gpt-6-astra"): RawEntry {
  return { slug, context_window: 272_000, max_context_window: 872_000 };
}

describe("native soft compaction overrides across catalog writes", () => {
  const slug = "gpt-6.3-astra";
  const limits = (budget?: number) => ({
    cap: 550_000,
    modelAutoCompactTokenLimits: budget === undefined ? {} : { [slug]: budget },
  });
  const native = (budget = 495_000): RawEntry => ({
    slug, display_name: "GPT-6.3 Astra", context_window: 550_000,
    max_context_window: 550_000, auto_compact_token_limit: budget,
  });
  const sync = (input: RawEntry, budget?: number): RawEntry => {
    const rows = mergeCatalogEntriesForSync(
      [JSON.parse(JSON.stringify(input))], [], new Map(), [], false, new Set(), null,
      new Set(), undefined, "default", new Set(), false, true, [], new Set(), new Set(), limits(budget),
    );
    return rows.find(row => row.slug === slug)!;
  };

  test("a retained row follows an increase and a deletion without losing its lower original limit", () => {
    const lowered = sync(native(410_000), 260_000);
    expect(lowered.auto_compact_token_limit).toBe(260_000);
    expect(sync(lowered, 260_000)).toEqual(lowered);
    const raised = sync(lowered, 320_000);
    expect(raised.auto_compact_token_limit).toBe(320_000);
    const restored = sync(raised);
    expect(restored).toMatchObject(native(410_000));
    expect(restored).not.toHaveProperty("opencodex_native_compaction");
    expect(sync(restored)).toEqual(restored);
  });

  test("unmarked, manually edited and unrelated thresholds never borrow a higher limit", () => {
    expect(sync(native(210_000), 320_000).auto_compact_token_limit).toBe(210_000);
    const lowered = sync(native(), 260_000);
    expect(sync({ ...lowered, auto_compact_token_limit: 150_000 }).auto_compact_token_limit).toBe(150_000);
    const sibling = { ...lowered, slug: "gpt-6.2-sol" };
    applyNativeOpenAiContextOverride(sibling, limits());
    expect(sibling.auto_compact_token_limit).toBe(260_000);
    expect(sibling).not.toHaveProperty("opencodex_native_compaction");
    expect(ensureStrictCatalogFields({ ...lowered }, { isRouted: true }))
      .not.toHaveProperty("opencodex_native_compaction");
  });

  test("removing a limit respects a newly narrowed window", () => {
    const row = sync(native(), 260_000);
    applyNativeOpenAiContextOverride(row, { cap: 200_000 });
    expect(row).toMatchObject({ context_window: 200_000, auto_compact_token_limit: 180_000 });
    expect(row).not.toHaveProperty("opencodex_native_compaction");
  });

  test("fresh selector clones keep a reversible limit through the first roster refresh", () => {
    const account = "team-account";
    const snapshot = {
      modelsByAccount: new Map([[account, new Set([slug])]]),
      confirmedAccountIds: new Set([account]), credentialIdentities: new Map(), clientVersionByAccount: new Map(),
      capabilitiesByAccount: new Map([[account, new Map([[slug, { context_window: 550_000, max_context_window: 700_000 }]])]]),
    };
    const targets = new Map([["team", account]]);
    const generate = (budget?: number) => buildCatalogEntries(
      native(), [slug], [], undefined, false, "default", new Set(), ["team"], new Set(), new Set(), limits(budget),
    ).find(row => row.slug === "team/" + slug)!;
    const row = generate(260_000);
    applyNativeRosterCapabilities([row], snapshot, targets, limits(260_000), []);
    expect(row.auto_compact_token_limit).toBe(260_000);
    const next = generate();
    applyNativeRosterCapabilities([next], snapshot, targets, limits(), [JSON.parse(JSON.stringify(row))]);
    expect(next.auto_compact_token_limit).toBe(495_000);
    expect(next).not.toHaveProperty("opencodex_native_compaction");
  });

  test("a trusted selector restores its own lower original without a roster window", () => {
    const row: RawEntry = { ...native(410_000), slug: "team/" + slug, opencodex_catalog_kind: CODEX_ACCOUNT_BOUND_CATALOG_KIND };
    applyNativeOpenAiContextOverride(row, limits(260_000));
    expect(row.auto_compact_token_limit).toBe(260_000);
    const saved = JSON.parse(JSON.stringify(row));
    applyNativeOpenAiContextOverride(saved, limits());
    expect(saved.auto_compact_token_limit).toBe(410_000);
    expect(saved).not.toHaveProperty("opencodex_native_compaction");
  });

  test("selector alignment preserves the native original across repeated sync and roster projection", () => {
    const account = "team-account";
    const snapshot = {
      modelsByAccount: new Map([[account, new Set([slug])]]), confirmedAccountIds: new Set([account]),
      credentialIdentities: new Map(), clientVersionByAccount: new Map(),
    };
    const qualified = "team/" + slug;
    let rows = [native(410_000)];
    for (const budget of [260_000, 260_000, undefined]) {
      const selector = { ...native(), slug: qualified, opencodex_catalog_kind: CODEX_ACCOUNT_BOUND_CATALOG_KIND };
      const saved = JSON.parse(JSON.stringify(rows));
      rows = mergeCatalogEntriesForSync(
        saved, [], new Map(), [], false, new Set(), null, new Set(), undefined, "default",
        new Set(), false, true, [selector], new Set(), new Set(), limits(budget),
      ).filter(row => row.slug === slug || row.slug === qualified);
      applyNativeRosterCapabilities(rows, snapshot, new Map([["team", account]]), limits(budget), saved);
      const bound = rows.find(row => row.slug === qualified)!;
      expect(bound.auto_compact_token_limit).toBe(budget ?? 410_000);
      if (budget) expect(bound.opencodex_native_compaction).toMatchObject({ slug: qualified, original: 410_000 });
      else expect(bound).not.toHaveProperty("opencodex_native_compaction");
    }
  });

  test("the account roster restores its original budget even after an intermediate pinned window", () => {
    const account = MAIN_CODEX_ACCOUNT_ID;
    const snapshot = {
      modelsByAccount: new Map([[account, new Set([slug])]]),
      confirmedAccountIds: new Set([account]), credentialIdentities: new Map(), clientVersionByAccount: new Map(),
      capabilitiesByAccount: new Map([[account, new Map([[slug, { context_window: 350_000, max_context_window: 500_000 }]])]]),
    };
    // The 550k opt-in is bounded by the account's 500k maximum.
    const incoming = { ...native(290_000), context_window: 500_000 };
    const row = native();
    applyNativeRosterCapabilities([row], snapshot, new Map(), limits(210_000), [incoming]);
    expect(row.auto_compact_token_limit).toBe(210_000);
    const saved = JSON.parse(JSON.stringify(row));
    applyNativeOpenAiContextOverride(row, limits());
    expect(row.context_window).toBe(550_000);
    applyNativeRosterCapabilities([row], snapshot, new Map(), limits(), [saved]);
    expect(row).toMatchObject({ context_window: 500_000, auto_compact_token_limit: 290_000 });
    expect(row).not.toHaveProperty("opencodex_native_compaction");
  });
});

describe("#7075 native advertised maximum is independent of the default window", () => {
  test.each([
    ["gpt-6-astra", 272_000, 872_000],
    ["gpt-6-sol", 272_000, 872_000],
    ["gpt-6-luna", 272_000, 872_000],
    ["gpt-6.1-sol", 500_000, 872_000],
    ["gpt-6.1-terra", 500_000, 872_000],
    ["gpt-5.6-sol", 272_000, 872_000],
    ["gpt-5.6-terra", 272_000, 872_000],
    ["gpt-5.6-luna", 272_000, 872_000],
  ])("%s retains its maximum without changing default compaction", (slug, window, maximum) => {
    const row = nativeRow(slug);
    applyNativeOpenAiContextOverride(row, nativeContextLimits({}));
    expect(row).toMatchObject({
      context_window: window,
      max_context_window: maximum,
      auto_compact_token_limit: Math.floor(window * 0.9),
    });
    applyNativeOpenAiContextOverride(row, nativeContextLimits({}));
    expect(row.max_context_window).toBe(maximum);
  });

  test.each([
    [undefined, 272_000, 872_000],
    [{}, 272_000, 872_000],
    [{ cap: 0 }, 272_000, 872_000],
    [{ cap: NaN, providerWindow: -1 }, 272_000, 872_000],
    [{ cap: 1.5, modelWindows: { "gpt-6-astra": Infinity } }, 272_000, 872_000],
    [{ modelAutoCompactTokenLimits: { "gpt-6-astra": 100_000 } }, 272_000, 872_000],
    [200_000, 200_000, 200_000],
    [{ cap: 272_000 }, 272_000, 272_000],
    [{ cap: 500_000 }, 500_000, 500_000],
    [{ cap: 2_000_000 }, 872_000, 872_000],
    [{ providerWindow: 300_000 }, 300_000, 300_000],
    [{ modelWindows: { "gpt-6-astra": 272_000 } }, 272_000, 272_000],
    [{ providerWindow: 300_000, modelWindows: { "gpt-6-astra": 500_000 } }, 500_000, 500_000],
    [{ cap: 350_000, modelWindows: { "gpt-6-astra": 500_000 } }, 350_000, 350_000],
  ] satisfies [NativeContextLimitsInput, number, number][])("limits %j preserve cap precedence", (limits, window, maximum) => {
    const row = nativeRow();
    applyNativeOpenAiContextOverride(row, limits);
    expect(row.context_window).toBe(window);
    expect(row.max_context_window).toBe(maximum);
    expect(row.auto_compact_token_limit).toBe(
      typeof limits === "object" && limits?.modelAutoCompactTokenLimits ? 100_000 : Math.floor(window * 0.9),
    );
  });

  test("a per-model window leaves siblings at their defaults under a provider fallback", () => {
    const limits = nativeContextLimits({ providers: { openai: {
      contextWindow: 300_000,
      modelContextWindows: { "gpt-6.1-sol": 500_000 },
    } } });
    const sol = nativeRow("gpt-6.1-sol");
    const astra = nativeRow();
    applyNativeOpenAiContextOverride(sol, limits);
    applyNativeOpenAiContextOverride(astra, limits);
    expect(sol).toMatchObject({ context_window: 500_000, max_context_window: 500_000 });
    expect(astra).toMatchObject({ context_window: 300_000, max_context_window: 300_000 });
  });

  test("a sibling's per-model setting and a retained soft budget do not cap the maximum", () => {
    const row = { ...nativeRow(), auto_compact_token_limit: 100_000 };
    applyNativeOpenAiContextOverride(row, { modelWindows: { "gpt-6-sol": 300_000 } });
    expect(row).toMatchObject({
      context_window: 272_000, max_context_window: 872_000, auto_compact_token_limit: 100_000,
    });
  });

  test("account-qualified native rows use the same maximum and exact model limits", () => {
    const row = { ...nativeRow("work/gpt-6-astra"), opencodex_catalog_kind: CODEX_ACCOUNT_BOUND_CATALOG_KIND };
    applyNativeOpenAiContextOverride(row);
    expect(row.max_context_window).toBe(872_000);
    applyNativeOpenAiContextOverride(row, { modelWindows: { "gpt-6-astra": 300_000 } });
    expect(row).toMatchObject({ context_window: 300_000, max_context_window: 300_000 });
  });

  test("preserved native rows without static metadata only narrow for configured limits", () => {
    const row = nativeRow("future-native-model");
    applyNativeOpenAiContextOverride(row);
    expect(row).toMatchObject({ context_window: 272_000, max_context_window: 872_000 });
    applyNativeOpenAiContextOverride(row, { cap: 300_000 });
    expect(row).toMatchObject({ context_window: 272_000, max_context_window: 300_000 });
  });

  test.each([
    [CODEX_ACCOUNT_BOUND_CATALOG_KIND, "work/gpt-6-astra", false, 872_000],
    [undefined, "work/gpt-6-astra", false, 272_000],
    [CODEX_ACCOUNT_BOUND_CATALOG_KIND, "work/nested/gpt-6-astra", false, 272_000],
    [CODEX_ACCOUNT_BOUND_CATALOG_KIND, "work/gpt-6-astra", true, 272_000],
  ])("strict normalization preserves only trusted native selector maxima (%s, %s, routed=%s)", (kind, slug, isRouted, maximum) => {
    const row = { ...nativeRow(slug), opencodex_catalog_kind: kind };
    ensureStrictCatalogFields(row, { isRouted });
    expect(row).toMatchObject({ context_window: 272_000, max_context_window: maximum });
  });

  test("configured values above a short model's capacity never raise its maximum", () => {
    const row = nativeRow("gpt-5.5");
    applyNativeOpenAiContextOverride(row, { providerWindow: 500_000 });
    expect(row).toMatchObject({ context_window: 272_000, max_context_window: 272_000 });
  });
});
