import { describe, expect, test } from "bun:test";
import { AUTO_COMPACT_WINDOW_DEFAULT, boundedContextWindows, buildClaudeContextWindows, claudeTierDisplayName, claudeTierDisplayNameEnv, effectiveModelEnv, nativeClaudePassthroughFor, resolveAutoContext, shouldMarkOneMillion, withOneMillionMarker } from "../../src/claude/context-windows";
import { resolveAlias } from "../../src/claude/alias";
import { desktop3pAlias } from "../../src/claude/desktop-3p";
import { buildAnthropicModelInfos } from "../../src/claude/model-info";
import type { CatalogModel } from "../../src/codex/catalog";

describe("claude context-window map (devlog 260712 B2)", () => {
  const routed = [
    { provider: "cursor", id: "gpt-5.6-luna", contextWindow: 1_000_000 },
    { provider: "opencode-go", id: "glm-5.2", contextWindow: 1_000_000 },
    { provider: "mock", id: "small-model", contextWindow: 128_000 },
    { provider: "mock", id: "no-window" },
  ];

  test("registers all four selector forms for routed models", () => {
    const map = buildClaudeContextWindows([], routed);
    expect(map["cursor/gpt-5.6-luna"]).toBe(1_000_000);
    expect(map[desktop3pAlias("cursor", "gpt-5.6-luna")]).toBe(1_000_000);
    expect(map["ocx-claude-cursor--gpt-5.6-luna"]).toBe(1_000_000);
    // A selector saved under the legacy spelling keeps its window until it is re-picked.
    expect(map["claude-ocx-cursor--gpt-5.6-luna"]).toBe(1_000_000);
    expect(map["mock/small-model"]).toBe(128_000);
    expect(map["mock/no-window"]).toBeUndefined();
  });

  test("a saved escaped legacy selector keeps its window next to the current one", () => {
    const map = buildClaudeContextWindows([], [{ provider: "openrouter", id: "anthropic/x-model", contextWindow: 400_000 }]);
    expect(map["ocx-claude2-openrouter--anthropic~sx-model"]).toBe(400_000);
    expect(map["claude-ocx2-openrouter--anthropic~sx-model"]).toBe(400_000);
  });

  test("registers native slugs (bare + desktop alias + legacy alias)", () => {
    const map = buildClaudeContextWindows(["gpt-5.6-sol", "gpt-5.5", "gpt-5.3-codex-spark", "gpt-5.4"], []);
    // Surviving native overrides use their own 272k windows.
    // gpt-5.4 was the only 1M native override; that window is gone, so a retired
    // slug passed here does not register.
    expect(map["gpt-5.6-sol"]).toBe(272_000);
    expect(map[desktop3pAlias("native", "gpt-5.6-sol")]).toBe(272_000);
    expect(map["ocx-claude-native--gpt-5.6-sol"]).toBe(272_000);
    expect(map["claude-ocx-native--gpt-5.6-sol"]).toBe(272_000);
    expect(map["gpt-5.5"]).toBe(272_000);
    expect(map["gpt-5.3-codex-spark"]).toBeUndefined();
    expect(map["gpt-5.4"]).toBeUndefined();
  });

  test("first-wins on alias collisions (registry policy)", () => {
    // test/model-123 and test/model-155 share the 3-char code (known golden collision).
    const map = buildClaudeContextWindows([], [
      { provider: "test", id: "model-123", contextWindow: 111 },
      { provider: "test", id: "model-155", contextWindow: 222 },
    ]);
    expect(map[desktop3pAlias("test", "model-123")]).toBe(111);
    // provider/id keys stay distinct even when the alias collides.
    expect(map["test/model-155"]).toBe(222);
  });

  test("withOneMillionMarker marks only >=1M, never double-suffixes, ignores unknown", () => {
    const windows = { "cursor/gpt-5.6-luna": 1_000_000, "mock/small-model": 128_000 };
    expect(withOneMillionMarker("cursor/gpt-5.6-luna", windows)).toBe("cursor/gpt-5.6-luna[1m]");
    expect(withOneMillionMarker("cursor/gpt-5.6-luna[1m]", windows)).toBe("cursor/gpt-5.6-luna[1m]");
    expect(withOneMillionMarker("mock/small-model", windows)).toBe("mock/small-model");
    expect(withOneMillionMarker("unknown-model", windows)).toBe("unknown-model");
    expect(withOneMillionMarker(undefined, windows)).toBeUndefined();
  });

  test("effectiveModelEnv emits the exact six-slot map with the effective-haiku contract", () => {
    const windows = { "cursor/gpt-5.6-luna": 1_000_000, "mock/small-model": 128_000 };
    const env = effectiveModelEnv({
      model: "cursor/gpt-5.6-luna",
      smallFastModel: "mock/small-model",
      tierModels: { opus: "cursor/gpt-5.6-luna", sonnet: "mock/small-model" },
    }, windows);
    expect(env.ANTHROPIC_MODEL).toBe("cursor/gpt-5.6-luna[1m]");
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("cursor/gpt-5.6-luna[1m]");
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("mock/small-model");
    // effective-haiku: tierModels.haiku absent -> smallFastModel feeds BOTH haiku vars.
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("mock/small-model");
    expect(env.ANTHROPIC_SMALL_FAST_MODEL).toBe("mock/small-model");
    expect(env.ANTHROPIC_DEFAULT_FABLE_MODEL).toBeUndefined();
  });

  test("tierModels.haiku wins over smallFastModel for both haiku vars", () => {
    const env = effectiveModelEnv({ smallFastModel: "a", tierModels: { haiku: "b" } }, {});
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("b");
    expect(env.ANTHROPIC_SMALL_FAST_MODEL).toBe("b");
  });

  test("boundedContextWindows resolves null on a slow acquisition (deterministic delay fixture)", async () => {
    const slow = () => new Promise<Record<string, number>>(resolve => setTimeout(() => resolve({ x: 1 }), 200));
    expect(await boundedContextWindows(slow, 20)).toBeNull();
    expect(await boundedContextWindows(async () => ({ y: 2 }), 1_000)).toEqual({ y: 2 });
    expect(await boundedContextWindows(async () => { throw new Error("boom"); }, 1_000)).toBeNull();
  });
});

describe("auto-context (devlog 260712 020 + audit 021)", () => {
  test("resolveAutoContext: default on at AUTO_COMPACT_WINDOW_DEFAULT, valid custom, range fallback, off switches", () => {
    expect(resolveAutoContext(undefined)).toEqual({ enabled: true, compactWindow: AUTO_COMPACT_WINDOW_DEFAULT });
    expect(resolveAutoContext({ autoCompactWindow: 300_000 })).toEqual({ enabled: true, compactWindow: 300_000 });
    // Out-of-range config (hand-edit) falls back to the default (API rejects these).
    expect(resolveAutoContext({ autoCompactWindow: 50_000 }).compactWindow).toBe(AUTO_COMPACT_WINDOW_DEFAULT);
    expect(resolveAutoContext({ autoCompactWindow: 2_000_000 }).compactWindow).toBe(AUTO_COMPACT_WINDOW_DEFAULT);
    expect(resolveAutoContext({ autoContext: false }).enabled).toBe(false);
    // Legacy maxContextTokens pair takes rule-1 precedence -> auto inert.
    expect(resolveAutoContext({ maxContextTokens: 400_000 }).enabled).toBe(false);
  });

  test("user env override drives the predicate; invalid override disables auto (audit #2)", () => {
    expect(resolveAutoContext({}, "500000")).toEqual({ enabled: true, compactWindow: 500_000 });
    // Invalid or out-of-range env: the CLI would ignore it -> marking sub-1M is unsafe.
    expect(resolveAutoContext({}, "50").enabled).toBe(false);
    expect(resolveAutoContext({}, "9999999").enabled).toBe(false);
    expect(resolveAutoContext({}, "abc").enabled).toBe(false);
    // autoContext=false still wins over a user env value.
    expect(resolveAutoContext({ autoContext: false }, "500000").enabled).toBe(false);
  });

  test("shouldMarkOneMillion: >=1M always; auto widens only windows that host the compact window", () => {
    const auto = { enabled: true, compactWindow: 350_000 };
    expect(shouldMarkOneMillion(1_000_000, { enabled: false, compactWindow: 350_000 })).toBe(true);
    expect(shouldMarkOneMillion(372_000, auto)).toBe(true);
    expect(shouldMarkOneMillion(372_000, { enabled: true, compactWindow: 380_000 })).toBe(false); // real < threshold
    expect(shouldMarkOneMillion(200_000, auto)).toBe(false); // floor is exclusive
    expect(shouldMarkOneMillion(128_000, auto)).toBe(false);
    expect(shouldMarkOneMillion(undefined, auto)).toBe(false);
  });

  test("anthropic sub-1M routes stay out of the map; >=1M anthropic stays in (audit #3)", () => {
    const map = buildClaudeContextWindows([], [
      { provider: "anthropic", id: "claude-opus-4-8", contextWindow: 500_000 },
      { provider: "anthropic", id: "claude-big-5", contextWindow: 1_000_000 },
    ]);
    expect(map["anthropic/claude-opus-4-8"]).toBeUndefined();
    expect(map["anthropic/claude-big-5"]).toBe(1_000_000);
  });

  test("bare routed ids register only when unambiguous across providers (audit #5)", () => {
    const map = buildClaudeContextWindows(["gpt-5.6-sol"], [
      { provider: "cursor", id: "gpt-5.6-luna", contextWindow: 400_000 },
      { provider: "a", id: "shared-model", contextWindow: 300_000 },
      { provider: "b", id: "shared-model", contextWindow: 900_000 },
      // Routed model whose bare id collides with a native slug: native wins (first-wins).
      { provider: "c", id: "gpt-5.6-sol", contextWindow: 999_000 },
    ]);
    expect(map["gpt-5.6-luna"]).toBe(400_000);
    expect(map["shared-model"]).toBeUndefined();
    expect(map["gpt-5.6-sol"]).toBe(272_000); // native default, not 999k
  });

  test("a row that registers nothing does not make a bare id ambiguous", () => {
    // Only one of these two rows can claim the bare key, so there is nothing to
    // be ambiguous about — withholding it left a 1M model with no window, and a
    // slot set to the bare id lost its [1m] marker.
    const noWindow = buildClaudeContextWindows([], [
      { provider: "a", id: "shared-model", contextWindow: 1_000_000 },
      { provider: "b", id: "shared-model" } as CatalogModel,
    ]);
    expect(noWindow["shared-model"]).toBe(1_000_000);

    // Same for a row the anthropic sub-1M guard skips.
    const anthropicSkipped = buildClaudeContextWindows([], [
      { provider: "openrouter", id: "claude-x", contextWindow: 1_000_000 },
      { provider: "anthropic", id: "claude-x", contextWindow: 200_000 },
    ]);
    expect(anthropicSkipped["claude-x"]).toBe(1_000_000);
    expect(anthropicSkipped["anthropic/claude-x"]).toBeUndefined();

    // A zero or negative window is not a claim either.
    const zeroWindow = buildClaudeContextWindows([], [
      { provider: "a", id: "shared-model", contextWindow: 400_000 },
      { provider: "b", id: "shared-model", contextWindow: 0 },
    ]);
    expect(zeroWindow["shared-model"]).toBe(400_000);
  });

  test("two providers that both register keep the bare id withheld", () => {
    const map = buildClaudeContextWindows([], [
      { provider: "a", id: "shared-model", contextWindow: 300_000 },
      { provider: "b", id: "shared-model", contextWindow: 900_000 },
    ]);
    expect(map["shared-model"]).toBeUndefined();
    expect(map["a/shared-model"]).toBe(300_000);
    expect(map["b/shared-model"]).toBe(900_000);
  });

  test("auto-context marks a wide native slot, and turning it off unmarks anything under 1M", () => {
    const windows = buildClaudeContextWindows(["gpt-5.6-sol"], []);
    const env = effectiveModelEnv({ model: "gpt-5.6-sol" }, windows);
    // Default 272k sits under the 829,800 compact window, so the marker stays off.
    expect(env.ANTHROPIC_MODEL).toBe("gpt-5.6-sol");
    const readable = effectiveModelEnv({ model: "claude-ocx-native--gpt-5.6-sol" }, windows);
    // A legacy slot is emitted in the current spelling so Claude Code applies its window.
    expect(readable.ANTHROPIC_MODEL).toBe("ocx-claude-native--gpt-5.6-sol");
    const escaped = effectiveModelEnv({ tierModels: { opus: "claude-ocx2-openrouter--a~sb[1m]" } }, windows);
    expect(escaped.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("ocx-claude2-openrouter--a~sb[1m]");
    // Opting into the measured 922k ceiling clears the compact window and marks [1m].
    const opted = buildClaudeContextWindows(["gpt-5.6-sol"], [], 922_000);
    expect(effectiveModelEnv({ model: "gpt-5.6-sol" }, opted).ANTHROPIC_MODEL).toBe("gpt-5.6-sol[1m]");
    const solOff = effectiveModelEnv({ model: "gpt-5.6-sol", autoContext: false }, opted);
    expect(solOff.ANTHROPIC_MODEL).toBe("gpt-5.6-sol");
    const subWindows = buildClaudeContextWindows(["gpt-5.5"], []);
    const off = effectiveModelEnv({ model: "gpt-5.5", autoContext: false }, subWindows);
    expect(off.ANTHROPIC_MODEL).toBe("gpt-5.5");
  });

  test("[1m] handling is case-insensitive (audit #7)", () => {
    const windows = { "cursor/gpt-5.6-luna": 1_000_000 };
    expect(withOneMillionMarker("cursor/gpt-5.6-luna[1M]", windows)).toBe("cursor/gpt-5.6-luna[1M]");
    expect(shouldMarkOneMillion(windows["cursor/gpt-5.6-luna"], { enabled: false, compactWindow: 350_000 })).toBe(true);
  });
});

// Behind a gateway Claude Code accounts an id without `[1m]` at 200k. A native Claude id only got
// its 1M window from a configured `anthropic` provider row, so `--model sonnet` stayed at 200k on
// installs that reach Claude through the Claude Code login alone (#5755).
describe("native Claude tiers on the passthrough (#5755)", () => {
  const passthrough = {};

  test("an empty config marks the Opus, Sonnet and Fable tiers and leaves Haiku unset", () => {
    expect(effectiveModelEnv(undefined, buildClaudeContextWindows([], [], undefined, passthrough))).toEqual({
      ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-5[1m]",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-5[1m]",
      ANTHROPIC_DEFAULT_FABLE_MODEL: "claude-fable-5-1[1m]",
    });
  });

  test.each([
    ["2.1.280", "claude-fable-5-1[1m]"],
    ["2.1.290", "claude-fable-5-2[1m]"],
    ["2.1.323", "claude-fable-5-2[1m]"],
    [null, "claude-fable-5-1[1m]"],
  ])("Claude Code %s fills Fable with %s", (version, expected) => {
    const windows = buildClaudeContextWindows([], [], undefined, passthrough);
    expect(effectiveModelEnv(undefined, windows, undefined, version).ANTHROPIC_DEFAULT_FABLE_MODEL).toBe(expected);
  });

  test.each([
    ["2.1.353", "claude-opus-5-5[1m]", "claude-sonnet-5-5[1m]"],
    ["2.1.354", "claude-opus-5-6[1m]", "claude-sonnet-5-6[1m]"],
    ["2.2.0", "claude-opus-5-6[1m]", "claude-sonnet-5-6[1m]"],
    [null, "claude-opus-5-5[1m]", "claude-sonnet-5-5[1m]"],
  ])("Claude Code %s fills Opus with %s and Sonnet with %s", (version, opus, sonnet) => {
    const env = effectiveModelEnv(undefined, buildClaudeContextWindows([], [], undefined, passthrough), undefined, version);
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe(opus);
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe(sonnet);
  });

  test("a configured 5.5 tier stays on 5.5 with a CLI that resolves 5.6", () => {
    const config = { tierModels: { opus: "claude-opus-5-5", sonnet: "claude-sonnet-5-5" } };
    const env = effectiveModelEnv(config, buildClaudeContextWindows([], [], undefined, passthrough), undefined, "2.1.354");
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("claude-opus-5-5[1m]");
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("claude-sonnet-5-5[1m]");
  });

  test("the version gate only applies to an automatic Fable fill", () => {
    const windows = buildClaudeContextWindows([], [], undefined, passthrough);
    const config = { tierModels: { fable: "claude-fable-5-2" } };
    expect(effectiveModelEnv(config, windows, undefined, "2.1.280").ANTHROPIC_DEFAULT_FABLE_MODEL).toBe("claude-fable-5-2[1m]");
  });

  test("another provider's row for the same id only counts when the router decides", () => {
    const kiro = [{ provider: "kiro", id: "claude-sonnet-5-5", contextWindow: 200_000 }];
    const native = buildClaudeContextWindows([], kiro, undefined, passthrough);
    expect(native["claude-sonnet-5-5"]).toBe(1_000_000);
    expect(effectiveModelEnv(undefined, native).ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("claude-sonnet-5-5[1m]");
    const routed = buildClaudeContextWindows([], kiro);
    expect(routed["claude-sonnet-5-5"]).toBe(200_000);
    expect(effectiveModelEnv(undefined, routed)).toEqual({});
  });

  test("configured tiers win, and a native id in one is marked from the registry", () => {
    const windows = buildClaudeContextWindows([], [{ provider: "mock", id: "small-model", contextWindow: 128_000 }], undefined, passthrough);
    const env = effectiveModelEnv({
      tierModels: { opus: "mock/small-model", sonnet: "claude-sonnet-5", haiku: "claude-haiku-4-5" },
    }, windows);
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("mock/small-model");
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("claude-sonnet-5[1m]");
    expect(env.ANTHROPIC_DEFAULT_FABLE_MODEL).toBe("claude-fable-5-1[1m]");
    // Haiku 4.5 is a 200k model.
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("claude-haiku-4-5");
  });

  test("an anthropic row capped under 1M and a modelMap entry keep their ids unmarked", () => {
    const capped = buildClaudeContextWindows([], [{ provider: "anthropic", id: "claude-sonnet-5-5", contextWindow: 200_000 }], undefined, passthrough);
    expect(effectiveModelEnv(undefined, capped).ANTHROPIC_DEFAULT_SONNET_MODEL).toBeUndefined();
    const mapped = buildClaudeContextWindows([], [], undefined, { modelMap: { "claude-sonnet-5-5": "kiro/claude-sonnet-5-5" } });
    expect(effectiveModelEnv(undefined, mapped).ANTHROPIC_DEFAULT_SONNET_MODEL).toBeUndefined();
    expect(effectiveModelEnv(undefined, mapped).ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("claude-opus-5-5[1m]");
  });

  test("only a local subscription launch with passthrough on takes the native path", () => {
    expect(nativeClaudePassthroughFor(undefined, "subscription")).toEqual({ modelMap: undefined });
    expect(nativeClaudePassthroughFor({ nativePassthrough: false }, "subscription")).toBeUndefined();
    expect(nativeClaudePassthroughFor(undefined, "proxy")).toBeUndefined();
  });
});

describe("Claude Code tier-slot picker labels (#6926)", () => {
  test("an alias tier label spells exactly what the discovery row calls the same id", () => {
    const infos = buildAnthropicModelInfos(
      ["gpt-5.6-sol"],
      [
        { provider: "cursor", id: "gpt-5.6-luna", contextWindow: 1_000_000 },
        { provider: "anthropic", id: "claude-fable-5-1", contextWindow: 1_000_000 },
        { provider: "openrouter", id: "vendor/model~x", contextWindow: 128_000 },
      ],
      undefined,
      "readable",
      undefined,
      undefined,
      undefined,
      () => true,
    );
    // Fast siblings are covered separately below: a label cannot tell them from a real `--fast` id.
    const aliased = infos.filter(info => !info.id.endsWith("--fast") && resolveAlias(info.id.replace(/\[1m\]$/i, "")) !== null);
    // Base and 1M rows for native, routed, escaped and the Anthropic Fable picker alias.
    expect(aliased.map(info => info.id)).toEqual(expect.arrayContaining([
      "ocx-claude-native--gpt-5.6-sol",
      "ocx-claude-cursor--gpt-5.6-luna",
      "ocx-claude-cursor--gpt-5.6-luna[1m]",
      "ocx-claude-native--claude-fable-5-1[1m]",
      "ocx-claude2-openrouter--vendor~smodel~tx",
    ]));
    for (const info of aliased) expect(claudeTierDisplayName(info.id)).toBe(info.display_name);
    expect(claudeTierDisplayName("ocx-claude-native--claude-fable-5-1[1m]")).toBe("claude-fable-5-1 (anthropic) · 1M");
  });

  test("a trailing --fast stays in the label, so a real `--fast` model is never renamed", () => {
    // fixture/foo--fast is a real model in the Fast collision fixture; discovery calls it "foo--fast (fixture)".
    const [real] = buildAnthropicModelInfos([], [{ provider: "fixture", id: "foo--fast" }], undefined, "readable");
    expect(claudeTierDisplayName(real!.id)).toBe(real!.display_name);
    expect(claudeTierDisplayName("ocx-claude-fixture--foo--fast")).toBe("foo--fast (fixture)");
    // A synthetic Fast sibling keeps its exact id in the label as well.
    expect(claudeTierDisplayName("ocx-claude-native--gpt-5.6-sol--fast")).toBe("gpt-5.6-sol--fast (native)");
  });

  test("only aliases are labelled, legacy spellings included", () => {
    expect(claudeTierDisplayName("claude-ocx-native--gpt-6.1-sol")).toBe("gpt-6.1-sol (native)");
    expect(claudeTierDisplayName(" ocx-claude-native--gpt-6.1-sol[1M] ")).toBe("gpt-6.1-sol (native) · 1M");
    expect(claudeTierDisplayName("claude-ocx-native--gpt-6.1-terra")).toBe("gpt-6.1-terra (native)");
    expect(claudeTierDisplayName(" ocx-claude-native--gpt-6.1-terra[1M] ")).toBe("gpt-6.1-terra (native) · 1M");
    for (const notAlias of ["claude-opus-5-5[1m]", "cursor/gpt-5.6-luna", "gpt-5.6-sol", "opus", "", "ocx-claude-native--"]) {
      expect(claudeTierDisplayName(notAlias)).toBeUndefined();
    }
  });

  test("the label map covers the four tier slots and nothing else", () => {
    expect(claudeTierDisplayNameEnv({
      ANTHROPIC_MODEL: "ocx-claude-native--gpt-6.1-sol",
      ANTHROPIC_SMALL_FAST_MODEL: "ocx-claude-native--gpt-6-luna",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "ocx-claude-native--gpt-6.1-sol[1m]",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-5[1m]",
      ANTHROPIC_DEFAULT_FABLE_MODEL: undefined,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "ocx-claude-native--gpt-6-luna",
    })).toEqual({
      ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: "gpt-6.1-sol (native) · 1M",
      ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME: "gpt-6-luna (native)",
    });
  });
});
