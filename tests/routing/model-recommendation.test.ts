import { describe, expect, test } from "bun:test";
import { isOlderInFamily, modelFamily } from "../../src/codex/model-family";
import {
  cheapestSufficientCandidate,
  classifyRoleModelCandidates,
  recommendModels,
  type RoleModelCandidate,
} from "../../src/codex/role-auto-assign";
import type { RoleSizingOutcome, SizingDomain, SizingEffort, SizingTier } from "../../src/codex/role-sizing";

const LADDER = ["low", "medium", "high", "xhigh"];
const candidate = (model: string, unitPrice: number | null): RoleModelCandidate =>
  ({ model, unitPrice, efforts: LADDER, defaultEffort: "medium" });
const pick = (pool: readonly RoleModelCandidate[], tier: SizingTier, current: string | null = null) =>
  cheapestSufficientCandidate(classifyRoleModelCandidates(pool), tier, current)?.model ?? null;
const tiers = (pool: readonly RoleModelCandidate[]) =>
  Object.fromEntries(classifyRoleModelCandidates(pool).map(row => [row.model, [row.tier, row.tierSource]]));
const sized = (tier: SizingTier, effort: SizingEffort, domain: SizingDomain = "general"): RoleSizingOutcome =>
  ({ sizing: { tier, effort, domain, rationale: "r", moveUpIf: "u", moveDownIf: "d" } });

describe("modelFamily", () => {
  test("reads the class word and version from every id shape the catalog ships", () => {
    const seen = (id: string) => {
      const family = modelFamily(id);
      return family && [family.series, family.tier, family.version.join(".")];
    };
    expect(seen("gpt-6.2-sol")).toEqual(["gpt-sol", "standard", "6.2"]);
    expect(seen("stub/gpt-6-1-terra")).toEqual(["gpt-terra", "standard", "6.1"]);
    expect(seen("openrouter/anthropic-claude-opus-5.5")).toEqual(["claude-opus", "frontier", "5.5"]);
    expect(seen("cursor/claude-4.5-sonnet")).toEqual(["claude-sonnet", "standard", "4.5"]);
    expect(seen("agy/claude-opus-5-5-high")).toEqual(["claude-opus", "frontier", "5.5"]);
    expect(seen("anthropic/claude-opus-4-20250514")).toEqual(["claude-opus", "frontier", "4"]);
    expect(seen("google/gemini-3.5-flash-lite")).toEqual(["gemini-flash-lite", "fast", "3.5"]);
    expect(seen("google/gemini-3.1-pro-preview")).toEqual(["gemini-pro", "frontier", "3.1"]);
  });

  test("a version nobody has released yet keeps its family's tier", () => {
    expect(modelFamily("gpt-41.7-luna")?.tier).toBe("fast");
    expect(modelFamily("claude-fable-23")?.tier).toBe("frontier");
  });

  test("a variant, an unknown class or a versionless id is not guessed at", () => {
    for (const id of [
      "gpt-5.6-sol-pro", "gpt-6-astra-minor", "gemini-3.1-flash-image", "gemini-4-argon", "gpt-5.5",
      "gpt-oss-120b", "claude-opus-latest", "stub/my-claude-opus-5-5", "grok-4.7", "",
    ]) expect([id, modelFamily(id)]).toEqual([id, null]);
  });

  test("versions compare by number and only inside one series", () => {
    const older = (a: string, b: string) => {
      const [left, right] = [modelFamily(a), modelFamily(b)];
      if (!left || !right) throw new Error("fixture id has no family");
      return isOlderInFamily(left, right);
    };
    expect(older("gpt-6-sol", "gpt-6.1-sol")).toBe(true);
    expect(older("gpt-6.9-sol", "gpt-6.10-sol")).toBe(true);
    expect(older("gpt-6.1-sol", "stub/gpt-6-1-sol")).toBe(false);
    expect(older("gpt-6-sol", "gpt-6.1-terra")).toBe(false);
  });
});

describe("family capability in tiering", () => {
  const NATIVE = [
    candidate("gpt-5.6-sol", 24), candidate("gpt-5.6-terra", 14), candidate("gpt-5.6-luna", 1.4),
    candidate("gpt-6-astra", 60), candidate("gpt-6-sol", 12), candidate("gpt-6-luna", 0.6),
    candidate("gpt-6.1-sol", 12), candidate("gpt-6.1-terra", 6), candidate("gpt-6.2-sol", 12),
    candidate("gpt-6.2-astra", 48), candidate("gpt-6.3-astra", 48),
  ];

  test("each task size gets its own family, and list order changes nothing", () => {
    for (const pool of [NATIVE, [...NATIVE].reverse()]) {
      expect(tiers(pool)).toMatchObject({
        "gpt-6-luna": ["fast", "family"], "gpt-6.1-terra": ["standard", "family"],
        "gpt-6.2-sol": ["standard", "family"], "gpt-6.3-astra": ["frontier", "family"],
      });
      expect([pick(pool, "fast"), pick(pool, "standard"), pick(pool, "frontier")])
        .toEqual(["gpt-6-luna", "gpt-6.1-terra", "gpt-6.3-astra"]);
    }
  });

  test("a newer version replaces the current one at the same price but not at a higher price", () => {
    const same = [candidate("gpt-6-sol", 12), candidate("gpt-6.2-sol", 12), candidate("gpt-6.3-astra", 48)];
    expect(pick(same, "standard", "gpt-6-sol")).toBe("gpt-6.2-sol");
    const dearer = [candidate("gpt-6-sol", 12), candidate("gpt-6.2-sol", 15), candidate("gpt-6.3-astra", 48)];
    expect(pick(dearer, "standard", "gpt-6-sol")).toBe("gpt-6-sol");
  });

  test("an older major version sits one tier lower only while a newer one is on offer", () => {
    const both = [candidate("gemini-2.5-pro", 11.25), candidate("gemini-3.1-pro", 14)];
    expect(tiers(both)).toEqual({ "gemini-2.5-pro": ["standard", "family"], "gemini-3.1-pro": ["frontier", "family"] });
    expect(pick(both, "frontier")).toBe("gemini-3.1-pro");
    expect(tiers(both.slice(0, 1))).toEqual({ "gemini-2.5-pro": ["frontier", "family"] });
  });

  test("a cheaper newer version wins even when the older one sits in the lower tier", () => {
    expect(pick([candidate("claude-opus-4-8", 30), candidate("claude-opus-5-6", 24)], "standard")).toBe("claude-opus-5-6");
  });

  test("a small pool cannot promote a known lower class to frontier", () => {
    const pool = [candidate("gpt-6.1-terra", 6), candidate("gpt-6.2-sol", 12), candidate("gpt-6-luna", 0.6)];
    expect([pick(pool, "fast"), pick(pool, "standard"), pick(pool, "frontier")])
      .toEqual(["gpt-6-luna", "gpt-6.1-terra", null]);
    expect(pick([candidate("claude-haiku-5-5", null)], "frontier")).toBeNull();
    expect(pick([candidate("claude-haiku-4-5", 6), candidate("claude-haiku-5-5", 0.6)], "fast")).toBe("claude-haiku-5-5");
  });

  test("a known family outranks a price guess in the same tier, and an unknown name still ranks by price", () => {
    const pool = [
      candidate("local/tiny", 0.1), candidate("local/small", 0.2), candidate("local/mid", 5),
      candidate("local/dear", 20), candidate("claude-opus-5-6", 24),
    ];
    expect(tiers(pool)).toMatchObject({ "local/dear": ["frontier", "price"], "claude-opus-5-6": ["frontier", "family"] });
    expect(pick(pool, "frontier")).toBe("claude-opus-5-6");
    expect(pick(pool, "fast")).toBe("local/tiny");
  });

  test("a recognized model without a price is eligible after the priced ones", () => {
    expect(pick([candidate("a/claude-sonnet-5-6", null), candidate("claude-opus-5-6", 24)], "standard")).toBe("a/claude-sonnet-5-6");
    expect(pick([candidate("a/claude-sonnet-5-6", null), candidate("b/claude-sonnet-5-6", 12)], "standard")).toBe("b/claude-sonnet-5-6");
  });

  test("a mapped successor still determines the generation of its older sibling", () => {
    const pool = [candidate("claude-opus-4-8", null), candidate("claude-opus-5-6", null)];
    const mapped = classifyRoleModelCandidates(pool, { standard: ["claude-opus-5-6"] });
    expect(mapped.map(entry => entry.tier)).toEqual(["standard", "standard"]);
    expect(mapped[1]?.tierSource).toBe("mapping");
  });

  test("an unknown price cannot displace the current model as a cheaper upgrade", () => {
    const pool = [candidate("claude-opus-5-5", null), candidate("claude-opus-5-6", null)];
    expect(pick(pool, "frontier", "claude-opus-5-5")).toBe("claude-opus-5-5");
  });

  test("a user mapping and measured scores both outrank the family", () => {
    const pool = [candidate("claude-haiku-5-5", 0.6), candidate("claude-opus-5-6", 24)];
    const mapped = classifyRoleModelCandidates(pool, { frontier: ["claude-haiku-5-5"] });
    expect(mapped[0]).toMatchObject({ tier: "frontier", tierSource: "mapping" });
    const measured = classifyRoleModelCandidates([...pool, candidate("claude-sonnet-5-6", 12)], {},
      new Map([["claude-haiku-5-5", 70], ["claude-opus-5-6", 60]]));
    expect(measured.map(row => [row.tier, row.tierSource])).toEqual([["frontier", "measured"], ["standard", "measured"], [null, null]]);
  });
});

describe("recommendModels", () => {
  const task = (role: string) => ({ role, model: null, effort: null });
  const candidates = [candidate("claude-haiku-5-5", 0.6), candidate("claude-sonnet-5-6", 12), candidate("claude-opus-5-6", 24)];

  test("maps task size to a family and effort to that model's own ladder", () => {
    const { proposals } = recommendModels({
      tasks: [task("scan"), task("build"), task("design"), task("vague")],
      sizing: new Map([
        ["scan", sized("fast", "thorough")], ["build", sized("standard", "measured")],
        ["design", sized("frontier", "exhaustive")], ["vague", { unsized: "no JSON" }],
      ]),
      candidates,
    });
    expect(proposals.map(row => "proposedModel" in row
      ? [row.role, row.proposedModel, row.proposedEffort, row.tierSource]
      : [row.role, row.reason])).toEqual([
      ["scan", "claude-haiku-5-5", "high", "family"],
      ["build", "claude-sonnet-5-6", "medium", "family"],
      ["design", "claude-opus-5-6", "xhigh", "family"],
      ["vague", "no JSON"],
    ]);
  });

  test("uses a domain's scores for that domain alone and leaves its inputs untouched", () => {
    const input = {
      tasks: [task("code"), task("prose")],
      sizing: new Map([["code", sized("frontier", "glance", "coding")], ["prose", sized("frontier", "glance", "writing")]]),
      candidates,
      measuredByDomain: new Map([["coding" as const, new Map([["claude-sonnet-5-6", 80], ["claude-opus-5-6", 70]])]]),
    };
    const before = structuredClone(input);
    const result = recommendModels(input);
    expect(result.proposals.map(row => "proposedModel" in row && [row.proposedModel, row.tierSource])).toEqual([
      ["claude-sonnet-5-6", "measured"], ["claude-opus-5-6", "family"],
    ]);
    expect(input).toEqual(before);
  });
});
