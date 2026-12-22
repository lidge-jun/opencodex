import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyAutoSpeed } from "../../src/codex/catalog/auto-speed";
import { buildCatalogEntries } from "../../src/codex/catalog/build-entries";
import { deriveComboCatalogModel } from "../../src/codex/catalog/aggregation";
import { applyProviderConfigHints } from "../../src/codex/catalog/model-hints";
import type { CatalogModel, RawEntry } from "../../src/codex/catalog/parsing";
import { normalizeComboConfig } from "../../src/combos";
import type { OcxProviderConfig } from "../../src/types";
import { repoRoot } from "../helpers/repo-root";

const slug = "gateway/task-model";

test("global Auto is idempotent, reversible and scoped to rows with an accelerated tier", () => {
  const rows: RawEntry[] = [
    { slug: "direct", service_tiers: [{ id: "priority" }], additional_speed_tiers: ["fast"] },
    { slug: "combo/allowed", service_tiers: [{ id: "ultrafast" }], default_service_tier: null },
    { slug: "jev-auto", service_tiers: [{ id: "auto" }, { id: "priority" }], default_service_tier: "priority" },
    { slug: "slow", service_tiers: [{ id: "flex" }] },
    { slug: "no-speed" },
  ];
  const before = structuredClone(rows);
  for (let i = 0; i < 2; i++) applyAutoSpeed(rows, { autoSpeed: { enabled: true, defaultSpeed: "auto" } });
  expect(rows.map(row => row.default_service_tier)).toEqual(["auto", "auto", "auto", undefined, undefined]);
  expect(rows.map(row => (row.service_tiers as { id: string }[] | undefined)?.map(tier => tier.id)))
    .toEqual([["auto", "priority"], ["auto", "ultrafast"], ["auto", "priority"], ["flex"], undefined]);
  applyAutoSpeed(rows, {});
  expect(rows).toEqual(before);
});

test("removing the Auto overlay cannot restore a withdrawn default", () => {
  const rows: RawEntry[] = ["ultrafast", "priority", "flex", "ultrafast"].map((tier, index) => ({
    slug: `model-${index}`, service_tiers: [{ id: "priority" }, { id: "ultrafast" }, { id: "flex" }], default_service_tier: tier,
  }));
  applyAutoSpeed(rows, { autoSpeed: { enabled: true, defaultSpeed: "auto" } });
  for (const row of rows) row.service_tiers = [{ id: "auto" }, { id: "priority" }];
  delete rows[2]!.service_tiers;
  rows[3]!.default_service_tier = "priority"; // an independent catalog edit wins
  applyAutoSpeed(rows, {});
  expect(rows.map(row => row.default_service_tier)).toEqual([undefined, "priority", undefined, "priority"]);
  for (const row of rows) expect(row).not.toHaveProperty("opencodex_auto_speed");
});

/** Derive the declaration from provider policy, as live discovery does. */
function model(overrides: Partial<OcxProviderConfig> = {}): CatalogModel {
  return applyProviderConfigHints("gateway", {
    adapter: "openai-responses", baseUrl: "https://provider.invalid/v1", liveModels: false,
    models: ["task-model"], modelSupportsServiceTier: { "task-model": true },
    fastWire: { kind: "service-tier", canonicalToWire: { priority: "priority", ultrafast: "ultrafast" }, foreignCallerTiers: "verbatim" },
    ...overrides,
  }, { provider: "gateway", id: "task-model" });
}

/** Use the public builder called by GET /v1/models?client_version, without a disk merge. */
function build(models: CatalogModel[], template: RawEntry | null = null, comboSlugs = new Set<string>()): RawEntry[] {
  return buildCatalogEntries(template, [], models, undefined, false, "default", comboSlugs);
}

describe("live Codex catalog Ultra Fast", () => {
  test("the direct builder publishes the choice without changing its default or inputs", () => {
    const models = [model()];
    const before = structuredClone(models);
    const first = build(models);
    const row = first.find(entry => entry.slug === slug)!;
    expect(row.service_tiers.map((tier: { id: string }) => tier.id)).toEqual(["priority", "ultrafast"]);
    expect(row.additional_speed_tiers).toEqual(["fast", "ultrafast"]);
    expect(row.default_service_tier).toBeNull();
    expect(row.service_tier).toBeUndefined();
    expect(row.opencodex_managed_ultrafast).toBe(slug);
    expect(build(models)).toEqual(first);
    expect(models).toEqual(before);
  });

  test.each([
    ["ordinary Fast", { fastWire: undefined }],
    ["model opt-out", { modelSupportsServiceTier: { "task-model": false } }],
    ["wrong wire tier", { fastWire: { kind: "service-tier", canonicalToWire: { ultrafast: "priority" }, foreignCallerTiers: "verbatim" } }],
  ] as [string, Partial<OcxProviderConfig>][])("%s cannot borrow Ultra Fast from a template", (_label, override) => {
    const template = { slug: "gpt-5.5", service_tiers: [{ id: "ultrafast", name: "Stale" }], additional_speed_tiers: ["ultrafast"] };
    const row = build([model(override)], template).find(entry => entry.slug === slug)!;
    expect(row.service_tiers?.some((tier: { id: string }) => tier.id === "ultrafast") ?? false).toBe(false);
    expect(row.additional_speed_tiers ?? []).not.toContain("ultrafast");
    expect(row.opencodex_managed_ultrafast).toBeUndefined();
  });

  test.each([false, true])("conflicting duplicate declarations fail closed in either order: %s", reverse => {
    const supported = model();
    const unsupported = { ...supported, supportsUltraFastTier: false };
    const rows = build(reverse ? [unsupported, supported] : [supported, unsupported]);
    expect(rows.filter(row => row.slug === slug).length).toBeGreaterThan(0);
    for (const row of rows.filter(row => row.slug === slug)) {
      expect(row.additional_speed_tiers ?? []).not.toContain("ultrafast");
      expect(row.opencodex_managed_ultrafast).toBeUndefined();
    }
  });

  test("eligible routed and Combo aliases receive the choice without changing native/account rows", () => {
    const supported = { ...model(), contextWindow: 128_000 };
    const combo = deriveComboCatalogModel("task-combo", normalizeComboConfig({
      alias: "friendly-combo", targets: [{ provider: supported.provider, model: supported.id }],
    }), [supported]);
    expect(combo).not.toBeNull();
    const entries = buildCatalogEntries(null, ["gpt-6.1-sol"], [
      { ...supported, alias: "gateway/friendly" }, combo!,
    ], undefined, false, "default", new Set(["friendly-combo"]), ["main"]);
    expect(entries.find(row => row.slug === "gateway/friendly")!.additional_speed_tiers).toEqual(["fast", "ultrafast"]);
    expect(entries.find(row => row.slug === "friendly-combo")).toMatchObject({
      additional_speed_tiers: ["fast", "ultrafast"], opencodex_managed_ultrafast: "friendly-combo", default_service_tier: null,
    });
    for (const nativeSlug of ["gpt-6.1-sol", "main/gpt-6.1-sol"]) {
      const row = entries.find(entry => entry.slug === nativeSlug)!;
      expect(row).toBeDefined();
      expect(row.opencodex_managed_ultrafast).toBeUndefined();
    }
    const providerRow = build([{ ...supported, provider: "combo" }]).find(row => row.slug === "combo/task-model")!;
    expect(providerRow.additional_speed_tiers).toEqual(["fast"]);
    expect(providerRow.opencodex_managed_ultrafast).toBeUndefined();
  });

  test.each(["decide", "client"] as const)("a JEV Combo in %s mode advertises only caller-controlled tiers", jevEffortMode => {
    const target = { ...model(), contextWindow: 128_000 };
    const combo = normalizeComboConfig({
      strategy: "jev", jevEffortMode, targets: [{ provider: target.provider, model: target.id }],
    });
    const entry = deriveComboCatalogModel("jev", combo, [target]);
    expect(entry).not.toBeNull();
    const row = build([entry!], null, new Set(["combo/jev"])).find(candidate => candidate.slug === "combo/jev")!;
    expect(row.additional_speed_tiers ?? []).toEqual(jevEffortMode === "client" ? ["fast", "ultrafast"] : []);
  });

  test("a Combo with an unsupported target cannot inherit speed choices from a stale template", () => {
    const target = { ...model({ supportsServiceTier: false }), contextWindow: 128_000 };
    const combo = normalizeComboConfig({ targets: [{ provider: target.provider, model: target.id }] });
    const entry = deriveComboCatalogModel("unsupported", combo, [target]);
    expect(entry).not.toBeNull();
    const template = {
      slug: "combo/unsupported", service_tiers: [{ id: "priority", name: "Fast" }, { id: "ultrafast", name: "Ultrafast" }],
      additional_speed_tiers: ["fast", "ultrafast"], default_service_tier: "ultrafast", service_tier: "ultrafast",
      opencodex_managed_ultrafast: "combo/unsupported", opencodex_generated_service_tiers: ["service_tiers"],
    };
    const row = build([entry!], template, new Set(["combo/unsupported"])).find(candidate => candidate.slug === "combo/unsupported")!;
    for (const field of ["service_tiers", "additional_speed_tiers", "default_service_tier", "service_tier",
      "opencodex_managed_ultrafast", "opencodex_generated_service_tiers"]) {
      expect(row[field]).toBeUndefined();
    }
  });
});

test("the real HTTP catalog publishes the supported and permitted Combo tiers", () => {
  const root = mkdtempSync(join(tmpdir(), "ocx-ultrafast-http-"));
  const codexHome = join(root, "codex");
  const ocxHome = join(root, "ocx");
  mkdirSync(codexHome); mkdirSync(ocxHome);
  writeFileSync(join(codexHome, "config.toml"), 'model_catalog_json = "opencodex-catalog.json"\n');
  writeFileSync(join(codexHome, "opencodex-catalog.json"), JSON.stringify({ models: [
    { slug: "gpt-5.5", visibility: "list", base_instructions: "You are Codex." },
  ] }));
  writeFileSync(join(ocxHome, "config.json"), JSON.stringify({
    port: 0, hostname: "127.0.0.1", defaultProvider: "gateway", ultraFastTier: true,
    blockedModelRedirects: { "redirect-model": "ordinary-model" },
    providers: { gateway: {
      adapter: "openai-responses", baseUrl: "https://provider.invalid/v1", apiKey: "fixture-key", liveModels: false,
      models: ["task-model", "backup-model", "redirect-model", "ordinary-model"],
      modelAliases: { "backup-model": "backup-alias" },
      modelSupportsServiceTier: { "task-model": true, "backup-model": true, "redirect-model": true },
      fastWire: { kind: "service-tier", canonicalToWire: { priority: "priority", ultrafast: "ultrafast" }, foreignCallerTiers: "verbatim" },
    } },
    combos: {
      capable: { targets: [{ provider: "gateway", model: "task-model" }, { provider: "gateway", model: "backup-alias" }] },
      mixed: {
        alias: "work/mixed", capabilityPolicy: "union",
        targets: [{ provider: "gateway", model: "task-model" }, { provider: "gateway", model: "redirect-model" }],
      },
      subscription: {
        alias: "work/subscription",
        targets: [
          { provider: "gateway", model: "task-model", speedTiers: ["fast", "ultrafast"] },
          { provider: "gateway", model: "ordinary-model" },
        ],
      },
      "ultra-only": {
        targets: [
          { provider: "gateway", model: "backup-alias", speedTiers: ["ultrafast"] },
          { provider: "gateway", model: "task-model", speedTiers: [] },
        ],
      },
      "no-permitted-tier": {
        targets: [
          { provider: "gateway", model: "task-model" },
          { provider: "gateway", model: "redirect-model", speedTiers: ["fast", "ultrafast"] },
        ],
      },
    },
  }));
  const script = `
    const { startServer } = require("./src/server");
    const server = startServer(0);
    const passes = [];
    try {
      for (let read = 0; read < 2; read++) {
        const response = await fetch(new URL("/v1/models?client_version=0.160.0", server.url), { signal: AbortSignal.timeout(10000) });
        if (response.status !== 200) throw new Error("HTTP status " + response.status);
        const body = await response.json();
        passes.push(body.models.filter(row => row.slug.startsWith("gateway/") || row.owned_by === "combo"));
      }
      const response = await fetch(new URL("/v1/models", server.url), { signal: AbortSignal.timeout(10000) });
      if (response.status !== 200) throw new Error("HTTP status " + response.status);
      const { data } = await response.json();
      const fastRows = data.filter(row => row.id.endsWith("--fast")).map(row => row.id);
      console.log("ULTRAFAST_HTTP_RESULT=" + JSON.stringify({ passes, fastRows }));
    } finally { await server.stop(true); }
  `;
  try {
    const result = spawnSync(process.execPath, ["--eval", script], {
      cwd: repoRoot(), env: { ...process.env, CODEX_HOME: codexHome, OPENCODEX_HOME: ocxHome },
      encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 40_000,
    });
    expect({ status: result.status, stderr: result.stderr }).toMatchObject({ status: 0 });
    const receipt = result.stdout.split("\n").find(line => line.startsWith("ULTRAFAST_HTTP_RESULT="));
    expect(receipt).toBeDefined();
    const { passes, fastRows } = JSON.parse(receipt!.slice("ULTRAFAST_HTTP_RESULT=".length)) as { passes: RawEntry[][]; fastRows: string[] };
    expect(fastRows).toContain("work/subscription--fast");
    expect(fastRows).not.toContain("combo/ultra-only--fast");
    expect(passes).toHaveLength(2);
    expect(passes[1]).toEqual(passes[0]);
    for (const rows of passes) {
      for (const id of [slug, "combo/capable", "work/subscription"]) {
        const row = rows.find(entry => entry.slug === id)!;
        expect(row).toBeDefined();
        expect(row.service_tiers.map((tier: { id: string }) => tier.id)).toEqual(["priority", "ultrafast"]);
        expect(row.additional_speed_tiers).toEqual(["fast", "ultrafast"]);
        expect(row.default_service_tier).toBeNull();
      }
      const ultraOnly = rows.find(entry => entry.slug === "combo/ultra-only")!;
      expect(ultraOnly.service_tiers.map((tier: { id: string }) => tier.id)).toEqual(["ultrafast"]);
      expect(ultraOnly.additional_speed_tiers).toEqual(["ultrafast"]);
      expect(ultraOnly.default_service_tier).toBeNull();
      for (const id of ["gateway/ordinary-model", "work/mixed", "combo/no-permitted-tier"]) {
        const row = rows.find(entry => entry.slug === id)!;
        expect(row).toBeDefined();
        expect(row.additional_speed_tiers ?? []).toEqual([]);
      }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 45_000);

describe("declared Flex choice on routed models", () => {
  const flexWire: OcxProviderConfig["fastWire"] = {
    kind: "service-tier",
    canonicalToWire: { priority: "priority", flex: "flex" },
    foreignCallerTiers: "verbatim",
  };

  test("advertises Flex in both live and derived catalogs only for an eligible final route", () => {
    const declared = model({ fastWire: flexWire });
    const before = structuredClone(declared);
    const row = build([declared]).find(entry => entry.slug === slug)!;
    expect(row.service_tiers.map((tier: { id: string }) => tier.id)).toEqual(["priority", "flex"]);
    expect(row.additional_speed_tiers).toEqual(["fast", "flex"]);
    expect(row.default_service_tier).toBeNull();
    expect(build([declared]).find(entry => entry.slug === slug)).toEqual(row);
    expect(declared).toEqual(before);
  });

  test("ordinary Fast, unavailable wire, and explicit model opt-out never advertise Flex", () => {
    const candidates = [
      model({ fastWire: undefined }),
      model({ fastWire: { kind: "service-tier", canonicalToWire: { priority: "priority", flex: "priority" }, foreignCallerTiers: "verbatim" } }),
      model({ fastWire: flexWire, modelSupportsServiceTier: { "task-model": false } }),
      model({ fastWire: { ...flexWire!, foreignCallerTiers: "drop" } }),
    ];
    for (const candidate of candidates) {
      const row = build([candidate]).find(entry => entry.slug === slug)!;
      expect(row.service_tiers?.some((tier: { id: string }) => tier.id === "flex") ?? false).toBe(false);
      expect(row.additional_speed_tiers ?? []).not.toContain("flex");
    }
  });

  test("a provider's declared Flex does not leak into unrelated native or combo rows", () => {
    const declared = model({ fastWire: flexWire });
    const combo = { ...declared, provider: "combo", id: "task-combo", alias: "friendly-combo", nativeAlias: true };
    const rows = buildCatalogEntries(null, ["gpt-6.1-sol"], [declared, combo], undefined, false, "default",
      new Set(["friendly-combo"]), ["main"]);
    expect(rows.find(row => row.slug === slug)!.additional_speed_tiers).toContain("flex");
    for (const id of ["friendly-combo", "gpt-6.1-sol", "main/gpt-6.1-sol"]) {
      const row = rows.find(row => row.slug === id)!;
      expect(row).toBeDefined();
      expect(row.service_tiers?.some((tier: { id: string }) => tier.id === "flex") ?? false).toBe(false);
      expect(row.additional_speed_tiers ?? []).not.toContain("flex");
    }
  });
});
