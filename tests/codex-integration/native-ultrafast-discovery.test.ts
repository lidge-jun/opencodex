import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { saveConfig } from "../../src/config";
import { mergeCatalogEntriesFromObservedState, resetCatalogRuntimeStateForTests, upstreamNativeEntry } from "../../src/codex/catalog";
import { applyNativeUltraFastTier } from "../../src/codex/catalog/native-ultrafast";
import type { RawEntry } from "../../src/codex/catalog/parsing";
import * as entitlements from "../../src/codex/model-entitlements";
import { CODEX_FORWARD_BASE_URL } from "../../src/providers/openai-tiers";
import { startServer } from "../../src/server";
import { buildCodexModelList } from "../../src/server/codex-model-list";
import type { OcxConfig } from "../../src/types";
import { createTempHome, type TempHome } from "../helpers/temp-home";
import { SERVER_BUDGET_MS } from "../helpers/test-budget";

const sol = "gpt-6.2-sol";
const config = (enabled: boolean): OcxConfig => ({
  port: 0, hostname: "127.0.0.1", defaultProvider: "openai", catalogAutoRefresh: { enabled: false },
  ...(enabled ? { ultraFastTier: true } : {}),
  providers: { openai: { adapter: "openai-responses", authMode: "forward", baseUrl: CODEX_FORWARD_BASE_URL, liveModels: false } },
});
let home: TempHome;
let file: string;
beforeEach(() => {
  home = createTempHome("ocx-native-speeds-");
  mkdirSync(home.codexHome);
  file = join(home.codexHome, "catalog.json");
  writeFileSync(join(home.codexHome, "config.toml"), 'model_catalog_json = "catalog.json"\n');
  resetCatalogRuntimeStateForTests();
});
afterEach(async () => {
  resetCatalogRuntimeStateForTests();
  await home.removeAfterBackgroundWork();
});

function choices(rows: RawEntry[], slug: string) {
  const matches = rows.filter(row => row.slug === slug);
  expect(matches).toHaveLength(1);
  const row = matches[0]!;
  return {
    tiers: Array.isArray(row.service_tiers) ? row.service_tiers.map(t => t.id) : [],
    speeds: row.additional_speed_tiers, defaultTier: row.default_service_tier ?? null,
  };
}

for (const enabled of [false, true]) {
  test(`native Ultrafast: Codex HTTP discovery agrees with the catalog merge (enabled=${enabled})`, async () => {
    const next = config(enabled);
    saveConfig(next);
    // Discovery must project the current switch, not copy or rewrite persisted tier metadata.
    const models = mergeCatalogEntriesFromObservedState({
      catalogModels: [upstreamNativeEntry(sol)!], routedEntries: [], baselineCatalogModels: [],
      baseline: new Map(), featured: [], wsEnabled: false, template: null, disabledModels: new Set(),
      selectedModelsByProvider: new Map(), gatheredProviderNames: new Set(), degradedProviderNames: new Set(),
      legacyCustomModelSlugs: new Set(), multiAgentMode: "default", multiAgentV2Enabled: false,
      exactComboSlugs: new Set(), hasPhysicalComboProvider: false, includeNativeOpenAi: true,
      accountBoundEntries: [], ultraFastTier: enabled,
      policy: { nativeBackfillSlugs: [], unsupportedNativeEntries: "preserve", warningPolicy: "suppress" },
    });
    // A prior sync may have left a generated tier on the template used by older natives.
    const stale = upstreamNativeEntry("gpt-6-astra")!;
    applyNativeUltraFastTier(stale, true);
    const saved = JSON.stringify({ models: [stale, upstreamNativeEntry(sol), {
      slug: "gpt-5.5", visibility: "list", base_instructions: "Test native.",
    }] });
    writeFileSync(file, saved);
    const merged = choices(models, sol);
    expect(merged).toEqual({
      tiers: enabled ? ["priority", "ultrafast"] : ["priority"],
      speeds: enabled ? ["fast", "ultrafast"] : ["fast"], defaultTier: null,
    });
    const server = startServer(0);
    try {
      for (const version of ["0.177.3", "0.179.0"]) {
        const response = await fetch(new URL(`/v1/models?client_version=${version}`, server.url));
        expect(response.status).toBe(200);
        const { models: live } = await response.json() as { models: RawEntry[] };
        expect(choices(live, sol)).toEqual(merged);
        expect(choices(live, "gpt-6-astra")).toEqual(merged);
        expect(choices(live, "gpt-5.5")).toEqual({ tiers: ["priority"], speeds: ["fast"], defaultTier: null });
        expect(choices(live, "gpt-6-luna").tiers).not.toContain("ultrafast");
      }
      expect(readFileSync(file, "utf8")).toBe(saved);
    } finally { await server.stop(true); }
  }, SERVER_BUDGET_MS);
}

test("live native choices respect selector evidence without granting tiers to a Combo alias or routed lookalike", () => {
  const cached = spyOn(entitlements, "cachedCodexUltraFastModelsByAccount")
    .mockReturnValue(new Map([["first", [sol]], ["second", []]]));
  try {
    const namespaces = { personal: "first", work: "second", other: "unknown" };
    const accountSelectors = Object.keys(namespaces);
    const { models } = buildCodexModelList({
      config: { ...config(true), codexAccountNamespaces: namespaces, autoSpeed: { enabled: true } },
      nativeSlugs: [sol], availableAccountNativeSlugs: [sol], accountNativeSlugs: [sol], accountSelectors,
      accountNativeSlugsBySelector: new Map(accountSelectors.map(selector => [selector, [sol]])),
      goOrdered: [
        { provider: "combo", id: "basic", nativeAlias: true, alias: sol, supportsServiceTier: true },
        { provider: "fixture", id: sol, supportsServiceTier: true },
      ],
      exactComboSlugs: new Set([sol]), suppressedBareNativeSlugs: new Set(), disabledModels: new Set(),
    });
    for (const slug of [`personal/${sol}`, `other/${sol}`]) {
      expect(choices(models, slug)).toEqual({
        tiers: ["auto", "priority", "ultrafast"], speeds: ["fast", "ultrafast"], defaultTier: null,
      });
    }
    for (const slug of [sol, `work/${sol}`, `fixture/${sol}`]) {
      expect(choices(models, slug)).toEqual({ tiers: ["auto", "priority"], speeds: ["fast"], defaultTier: null });
    }
  } finally { cached.mockRestore(); }
});
