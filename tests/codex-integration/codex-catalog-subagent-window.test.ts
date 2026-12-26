/**
 * The featured roster follows the sixteen-model spawn_agent window of Codex 0.171 and later.
 * A roster of up to five models keeps the priorities it always published; a longer one must still
 * sort ahead of every routed row nobody featured.
 */
import { describe, expect, test } from "bun:test";
import { AGENT_ROUTING_CAPABILITIES } from "../../src/cli/capabilities-agents-routing";
import { buildCatalogEntriesFromObservedState, mergeCatalogEntriesFromObservedState, orderForModelPicker } from "../../src/codex/catalog/build-entries";
import { effectiveSubagentRoster, MAX_SPAWN_AGENT_MODEL_OVERRIDES } from "../../src/codex/catalog/subagent-roster";
import type { RawEntry } from "../../src/codex/catalog/parsing";
import { MAX_SUBAGENT_MODELS } from "../../src/config/subagent-models";
import { multiAgentGuidanceText, V2_GUIDANCE_CHAR_BUDGET } from "../../src/server/responses/collaboration";
import type { OcxParsedRequest } from "../../src/types";
import { repoPath } from "../helpers/repo-root";

// Discovery order is alphabetical, so the featured rows are the ones that sort last on their own.
const models = Array.from({ length: 24 }, (_, i) => ({ provider: "fixture", id: `m-${String(i).padStart(2, "0")}` }));
const slugs = models.map(model => `fixture/${model.id}`);
const lastSlugs = (count: number) => slugs.slice(-count);

function build(featured: string[], accountSelectors: string[] = []): RawEntry[] {
  return buildCatalogEntriesFromObservedState({
    template: null, gptSlugs: [], goModels: models, featured, wsEnabled: false, multiAgentMode: "default",
    exactComboSlugs: new Set(), accountSelectors, suppressedBareNativeSlugs: new Set(),
    disabledNativeAccountSlugs: new Set(), multiAgentV2Enabled: false,
  });
}
const priorityOf = (rows: RawEntry[], slug: string) => rows.find(row => row.slug === slug)!.priority as number;
const candidates = (rows: RawEntry[], featured: string[]) =>
  effectiveSubagentRoster(featured, "v1", rows).candidates.map(candidate => candidate.model);

describe("featured roster window", () => {
  test("five featured models or fewer keep the published priorities", () => {
    for (const count of [1, 5]) {
      const featured = lastSlugs(count);
      const rows = build(featured);
      expect(featured.map(slug => priorityOf(rows, slug))).toEqual(featured.map((_, i) => i));
      expect(priorityOf(rows, slugs[0]!)).toBe(5);
    }
  });

  test.each([6, 9, 10, 16])("%d featured models all sort ahead of the unfeatured routed rows", count => {
    const featured = lastSlugs(count);
    const rows = build(featured);
    expect(priorityOf(rows, slugs[0]!)).toBeGreaterThan(priorityOf(rows, featured.at(-1)!));
    expect(candidates(rows, featured).slice(0, count)).toEqual(featured);
    expect(effectiveSubagentRoster(featured, "v1", rows).excluded).toEqual([]);
  });

  test("a roster longer than the window still leads the unfeatured rows", () => {
    const featured = lastSlugs(20);
    const rows = build(featured);
    expect(priorityOf(rows, slugs[0]!)).toBeGreaterThan(priorityOf(rows, featured.at(-1)!));
    expect(candidates(rows, featured)).toEqual(featured.slice(0, MAX_SPAWN_AGENT_MODEL_OVERRIDES));
  });

  test("a row retained through a provider outage uses the same band as a fresh one", () => {
    const featured = lastSlugs(8);
    const fresh = build(featured);
    const retained = mergeCatalogEntriesFromObservedState({
      catalogModels: build([]), baselineCatalogModels: [], routedEntries: [], baseline: new Map(), featured,
      wsEnabled: false, template: null, disabledModels: new Set(), selectedModelsByProvider: new Map(),
      gatheredProviderNames: new Set(["fixture"]), degradedProviderNames: new Set(["fixture"]),
      legacyCustomModelSlugs: new Set(), multiAgentMode: "default", multiAgentV2Enabled: false,
      exactComboSlugs: new Set(), hasPhysicalComboProvider: false, includeNativeOpenAi: false, accountBoundEntries: [],
      policy: { nativeBackfillSlugs: [], unsupportedNativeEntries: "preserve", warningPolicy: "suppress" },
    });
    for (const slug of slugs) expect(priorityOf(retained, slug)).toBe(priorityOf(fresh, slug));
  });

  test("account selectors keep unfeatured routed rows behind their group", () => {
    const featured = lastSlugs(8);
    const rows = build(featured, ["work", "home"]);
    expect(featured.map(slug => priorityOf(rows, slug))).toEqual(featured.map((_, i) => i * 2));
    expect(priorityOf(rows, slugs[0]!)).toBeGreaterThanOrEqual(1_000);
  });

  test("the routed picker projection keeps a long roster together", () => {
    const featured = lastSlugs(8);
    // One listed row turns the ordering on; it goes to the display band behind the natural ranks.
    const ordered = orderForModelPicker(models as never, [slugs[0]!], featured).map(model => `fixture/${model.id}`);
    expect(ordered.slice(0, 8)).toEqual(featured);
    expect(ordered.at(-1)).toBe(slugs[0]);
  });

  test("the CLI capability table states the cap the CLI enforces", () => {
    // The table is data without imports, so the number is written out there.
    const rows = AGENT_ROUTING_CAPABILITIES.filter(row => row.command.slice(0, 2).join(" ") === "agent subagents"
      && row.details?.some(detail => detail.startsWith("At most ")));
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row.details!.join(" ")).toContain(`At most ${MAX_SUBAGENT_MODELS} models;`);
  });

  test("both dashboards offer the slots the proxy keeps", async () => {
    for (const path of ["gui/src", "gui/classic/src"]) {
      const source = await Bun.file(repoPath(`${path}/components/subagents-workspace/SubagentsWorkspace.tsx`)).text();
      expect(source).toContain(`export const FEATURED_MAX = ${MAX_SUBAGENT_MODELS};`);
    }
  });
});

describe("v2 guidance for a long roster", () => {
  const roster = Array.from({ length: MAX_SUBAGENT_MODELS }, (_, i) => ({
    model: `provider-with-a-long-name/model-number-${i}`, efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
  }));
  const guidance = async (count: number) => {
    const rows = roster.slice(0, count);
    const text = await multiAgentGuidanceText({
      modelId: "gpt-5.5", stream: true, options: {},
      context: { messages: [{ role: "user", content: "hi", timestamp: 1 }], tools: [{ name: "spawn_agent" }] },
    } as unknown as OcxParsedRequest, { subagentModels: rows.map(row => row.model) }, {
      collectCatalogState: () => ({ state: "fresh" }),
      resolveEffectiveSubagentRoster: () => ({ candidates: rows, advertised: rows, excluded: [] }),
    });
    return text!.replace(/<\/?opencodex_subagent_guidance>/g, "");
  };

  test("drops the lowest-priority rows and says how many it left out", async () => {
    const body = await guidance(MAX_SUBAGENT_MODELS);
    expect(body.length).toBeLessThanOrEqual(V2_GUIDANCE_CHAR_BUDGET);
    const named = roster.filter(row => body.includes(`"${row.model}"`)).map(row => row.model);
    expect(named.length).toBeGreaterThan(0);
    expect(named).toEqual(roster.slice(0, named.length).map(row => row.model));
    expect(body).toContain(`, and ${MAX_SUBAGENT_MODELS - named.length} more that spawn_agent lists.`);
  });

  test("a roster that fits is listed whole", async () => {
    const body = await guidance(3);
    expect(body).toContain('"provider-with-a-long-name/model-number-2".');
    expect(body).not.toContain("more that spawn_agent lists");
  });
});
