import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { saveConfig } from "../../src/config";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { clearModelCache } from "../../src/codex/model-cache";
import * as modelAliases from "../../src/providers/default-aliases";
import { parseFastRowId, fastRowBases } from "../../src/server/fast-row";
import { knownEffortRowIds } from "../../src/server/effort-row";
import { collectDefaultModelExposure } from "../../src/cli/doctor";
import { configSchema } from "../../src/config/schema/config-schema";
import { routeModel } from "../../src/router";
import { gatherRoutedModels } from "../../src/codex/catalog/routed-gather";
import { startServer } from "../../src/server";
import type { OcxConfig } from "../../src/types";
import { SERVER_BUDGET_MS } from "../helpers/test-budget";
import { createTempHome } from "../helpers/temp-home";
import { ownedServiceHomeInspection } from "../helpers/owned-service-home-inspection";

/**
 * `preferModelAliasIds` changes the `/v1/models` row `id` from `provider/nativeId` to the
 * effective model alias when one exists.  This lets every downstream harness (Codex CLI,
 * Command Code, Claude Code, Hermes) discover operator-chosen short names directly from the
 * API, eliminating per-harness synchronization scripts.
 *
 * Each case starts a real server with `startServer(0)`, hits `GET /v1/models`, and inspects
 * the JSON output — the same integration style used by Cursor local-models and Grok discovery.
 */
setDefaultTimeout(SERVER_BUDGET_MS);

let home: ReturnType<typeof createTempHome>;

function startAliasListingServer() {
  return startServer(0, { inspectNativeCodexOwnership: ownedServiceHomeInspection("Model alias listing fixture") });
}

function aliasConfig(prefer: boolean): OcxConfig {
  return {
    port: 0,
    hostname: "127.0.0.1",
    defaultProvider: "seek",
    ...(prefer ? { preferModelAliasIds: true } : {}),
    providers: {
      seek: {
        adapter: "openai-chat",
        baseUrl: "https://seek.example/v1",
        alias: "SEK",
        liveModels: false,
        models: ["glm-4.7-flash"],
        modelAliases: {
          "glm-4.7-flash": "SEK-glm-4.7-flash",
        },
      },
    },
  };
}

beforeEach(() => {
  home = createTempHome("ocx-prefer-alias-");
});

afterEach(async () => {
  // Startup leaves config-dir ACL hardening in flight on Windows; settle it before removal.
  await flushConfigDirHardeningForTests();
  home.remove();
});

test("one listing reuses each provider's alias view and the next request observes fresh discovery", async () => {
  const providerName = "alias-listing-fixture";
  let ids = Array.from({ length: 32 }, (_, index) => `vendor${index}/beam`);
  let discoveryCalls = 0;
  const upstream = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      if (new URL(request.url).pathname !== "/v1/models") return new Response("unexpected fixture path", { status: 404 });
      discoveryCalls += 1;
      return Response.json({ data: ids.map(id => ({ id, object: "model" })) });
    },
  });
  const config: OcxConfig = {
    port: 0, hostname: "127.0.0.1", defaultProvider: providerName, fastRows: false,
    providers: {
      [providerName]: {
        adapter: "openai-chat", baseUrl: new URL("/v1", upstream.url).href,
        apiKey: "fixture-key", liveModels: true, allowPrivateNetwork: true,
        alias: "FX", aliasTemplate: "{providerAlias}-{modelBasename}",
      },
      control: {
        adapter: "openai-chat", baseUrl: new URL("/v1", upstream.url).href, liveModels: false, allowPrivateNetwork: true,
        models: ["control/model"], modelAliases: { "control/model": "manual-control" },
      },
    },
  };
  saveConfig(config);
  const server = startAliasListingServer();
  const compute = modelAliases.effectiveModelAliases;
  const computations = new Map<string, number>();
  const aliasView = spyOn(modelAliases, "effectiveModelAliases").mockImplementation((...args) => {
    const name = args[3];
    if (name !== undefined) computations.set(name, (computations.get(name) ?? 0) + 1);
    return compute(...args);
  });
  try {
    const list = async () => {
      computations.clear();
      const response = await fetch(new URL("/v1/models", server.url));
      expect(response.status).toBe(200);
      const body = await response.json() as { data: { id: string; alias_of?: string; owned_by: string }[] };
      expect(computations.get(providerName)).toBeGreaterThan(0);
      expect(computations.get(providerName)).toBeLessThanOrEqual(2);
      expect(computations.get("control")).toBeLessThanOrEqual(2);
      expect(body.data.find(row => row.owned_by === "control"))
        .toMatchObject({ id: "control/control/model", alias_of: "control/manual-control" });
      return body.data.filter(row => row.owned_by === providerName);
    };
    const collided = await list();
    expect(collided.map(row => row.id).toSorted()).toEqual(ids.map(id => `${providerName}/${id}`).toSorted());
    expect(collided.every(row => row.alias_of === undefined)).toBe(true);
    expect(discoveryCalls).toBe(1);

    // Removing the collision must expose the alias on the next request, even for the same provider.
    ids = [ids[0]!];
    clearModelCache(providerName);
    expect(await list()).toEqual([expect.objectContaining({ id: `${providerName}/${ids[0]}`, alias_of: "FX/FX-beam" })]);
    expect(discoveryCalls).toBe(2);
  } finally {
    aliasView.mockRestore();
    await server.stop(true);
    upstream.stop(true);
    clearModelCache(providerName);
  }
});

describe("preferModelAliasIds on /v1/models", () => {
  test("default (off): row id is provider/nativeId, no native_id field", async () => {
    saveConfig(aliasConfig(false));
    const server = startAliasListingServer();
    try {
      const res = await fetch(new URL("/v1/models", server.url));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { id: string; alias_of?: string; native_id?: string }[] };
      const seekRow = body.data.find(m => m.id.includes("glm") || m.id.includes("SEK"));
      expect(seekRow).toBeDefined();
      expect(seekRow!.id).toContain("/");
      // native_id is only added when alias is promoted
      expect(seekRow!.native_id).toBeUndefined();
      // alias_of is present because we have modelAliases
      expect(seekRow!.alias_of).toBeDefined();
    } finally {
      await server.stop(true);
    }
  });

  test("on: row id becomes the effective alias, native_id preserves original", async () => {
    saveConfig(aliasConfig(true));
    const server = startAliasListingServer();
    try {
      const res = await fetch(new URL("/v1/models", server.url));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { id: string; alias_of?: string; native_id?: string }[] };
      const seekRow = body.data.find(m => m.id === "SEK-glm-4.7-flash");
      expect(seekRow).toBeDefined();
      expect(seekRow!.id).toBe("SEK-glm-4.7-flash");
      expect(seekRow!.native_id).toBeDefined();
      expect(seekRow!.native_id).toContain("glm-4.7-flash");
      expect(seekRow!.native_id).toContain("/");
      expect(seekRow!.alias_of).toBeDefined();
    } finally {
      await server.stop(true);
    }
  });

  test("on: models without modelAliases keep their provider/nativeId as id", async () => {
    const config = aliasConfig(true);
    config.providers.plain = {
      adapter: "openai-chat",
      baseUrl: "https://plain.example/v1",
      liveModels: false,
      models: ["test-model"],
    };
    saveConfig(config);
    const server = startAliasListingServer();
    try {
      const res = await fetch(new URL("/v1/models", server.url));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { id: string; alias_of?: string; native_id?: string }[] };
      const plainRow = body.data.find(m => m.id.includes("test-model"));
      expect(plainRow).toBeDefined();
      expect(plainRow!.id).toBe("plain/test-model");
      expect(plainRow!.native_id).toBeUndefined();
    } finally {
      await server.stop(true);
    }
  });
});


test("shared aliases remain qualified, unique and routable", async () => {
  const config = aliasConfig(true);
  config.providers.other = { ...config.providers.seek!, alias: "OTH" };
  saveConfig(config);
  const server = startAliasListingServer();
  try {
    const body = await (await fetch(new URL("/v1/models", server.url))).json() as { data: { id: string }[] };
    const ids = body.data.map(row => row.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).not.toContain("SEK-glm-4.7-flash");
    expect(ids).toContain("seek/glm-4.7-flash");
    expect(ids).toContain("other/glm-4.7-flash");
    for (const id of ids) expect(() => routeModel(config, id)).not.toThrow();
  } finally { await server.stop(true); }
});

test("a shadowed alias never advertises a different provider's route", async () => {
  const config = aliasConfig(true);
  config.providers.seek!.modelAliases = { "glm-4.7-flash": "plain-native" };
  config.providers.plain = { adapter: "openai-chat", baseUrl: "https://plain.example/v1", liveModels: false, models: ["plain-native"] };
  saveConfig(config);
  const server = startAliasListingServer();
  try {
    const body = await (await fetch(new URL("/v1/models", server.url))).json() as { data: { id: string; owned_by: string }[] };
    const row = body.data.find(row => row.owned_by === "seek")!;
    expect(routeModel(config, row.id)).toMatchObject({ providerName: "seek", modelId: "glm-4.7-flash" });
  } finally { await server.stop(true); }
});

test("preferred and native IDs share a route; Codex gather is unchanged", async () => {
  const config = aliasConfig(true);
  expect(routeModel(config, "SEK-glm-4.7-flash")).toMatchObject({ providerName: "seek", modelId: "glm-4.7-flash" });
  expect(routeModel(config, "seek/glm-4.7-flash")).toMatchObject({ providerName: "seek", modelId: "glm-4.7-flash" });
  const before = await gatherRoutedModels({ ...config, preferModelAliasIds: false });
  const after = await gatherRoutedModels(config);
  expect(after.map(m => [m.id, m.alias])).toEqual(before.map(m => [m.id, m.alias]));
  expect(after.filter(m => m.provider === "seek")).toHaveLength(1);
});


test("built-in aliases preserve routable Fast siblings", async () => {
  const config = aliasConfig(true);
  config.defaultModelAliases = true;
  config.providers.seek!.models = ["claude-haiku-4-5"];
  config.providers.seek!.modelAliases = {};
  config.providers.seek!.supportsServiceTier = true;
  saveConfig(config);
  const server = startAliasListingServer();
  try {
    const body = await (await fetch(new URL("/v1/models", server.url))).json() as { data: { id: string }[] };
    const fast = body.data.filter(row => row.id.endsWith("--fast"));
    expect(fast).toHaveLength(1);
    for (const row of fast) {
      const parsed = parseFastRowId(row.id, config, knownEffortRowIds(config), fastRowBases(config));
      expect(parsed).not.toBeNull();
      expect(routeModel(config, parsed!.baseId)).toMatchObject({ providerName: "seek", modelId: "claude-haiku-4-5" });
    }
  } finally { await server.stop(true); }
});


test("Codex and Anthropic discovery retain one unchanged identity per model", async () => {
  const snapshots: string[][][] = [];
  for (const prefer of [false, true]) {
    saveConfig(aliasConfig(prefer));
    const server = startAliasListingServer();
    try {
      const codex = await (await fetch(new URL("/v1/models?client_version=0.130.0", server.url))).json() as { models: { slug: string }[] };
      const anthropic = await (await fetch(new URL("/v1/models", server.url), { headers: { "anthropic-version": "2023-06-01", "user-agent": "claude-code/2.1.207" } })).json() as { data: { id: string }[] };
      const ids = [codex.models.map(row => row.slug), anthropic.data.map(row => row.id)];
      for (const list of ids) {
        expect(list.length).toBeGreaterThan(0);
        expect(new Set(list).size).toBe(list.length);
      }
      snapshots.push(ids.map(list => list.toSorted()));
    } finally { await server.stop(true); }
  }
  expect(snapshots[1]).toEqual(snapshots[0]);
});


test("Cursor Fast listing keeps the advertised Fast identity", async () => {
  const config = aliasConfig(true);
  config.fastMode = true;
  config.defaultProvider = "cursor";
  config.providers = { cursor: { adapter: "openai-chat", baseUrl: "https://cursor.example/v1", liveModels: false, models: ["claude-opus-5"], modelAliases: { "claude-opus-5": "opus-pick" } } };
  saveConfig(config);
  const server = startAliasListingServer();
  try {
    const body = await (await fetch(new URL("/v1/models", server.url))).json() as { data: { id: string; native_id?: string }[] };
    expect(body.data.map(row => row.id)).toContain("cursor/claude-opus-5-thinking-fast");
    expect(body.data.map(row => row.id)).not.toContain("opus-pick");
  } finally { await server.stop(true); }
});

test("the config schema validates the alias-ID opt-in independently", () => {
  const config = { ...aliasConfig(true), port: 18276 };
  expect(configSchema.parse(config).preferModelAliasIds).toBe(true);
  expect(configSchema.parse({ ...config, preferModelAliasIds: false }).preferModelAliasIds).toBe(false);
  expect(configSchema.parse({ ...config, preferModelAliasIds: "true" }).preferModelAliasIds).toBe(false);
});

test("doctor recognizes the native ID retained on an alias row", async () => {
  const result = await collectDefaultModelExposure({
    readConfiguredModelFn: () => "seek/glm-4.7-flash",
    readCatalogModelsFn: () => null,
    live: { pid: 4321, port: 18277, source: "config" },
    fetchFn: async () => new Response(JSON.stringify({ data: [{ id: "SEK-glm-4.7-flash", native_id: "seek/glm-4.7-flash" }] })),
  });
  expect(result.status).toBe("exposed");
  expect(result.source).toBe("proxy");
});

test("model listing keeps per-model capability metadata on promoted alias rows", async () => {
  const config = aliasConfig(true);
  config.providers.seek!.contextWindow = 65_536;
  config.providers.seek!.modelContextWindows = { "glm-4.7-flash": 32_768 };
  config.providers.seek!.modelInputModalities = { "glm-4.7-flash": ["text", "image"] };
  saveConfig(config);
  const server = startServer(0, { inspectNativeCodexOwnership: ownedServiceHomeInspection("Model alias metadata fixture") });
  try {
    const response = await fetch(new URL("/v1/models", server.url));
    expect(response.status).toBe(200);
    const body = await response.json() as { object: string; data: { id: string }[] };
    expect(body.object).toBe("list");
    expect(body.data.filter(row => row.id === "SEK-glm-4.7-flash")).toEqual([
      expect.objectContaining({
        object: "model", native_id: "seek/glm-4.7-flash", context_window: 32_768,
        capabilities: expect.objectContaining({
          context_length: 32_768, input_modalities: ["text", "image"], output_modalities: ["text"], supports_vision: true,
        }),
      }),
    ]);
  } finally {
    await server.stop(true);
  }
});

test("effort-row expansion and parsing accept listed new levels without splitting arbitrary double-dash IDs", async () => {
  const { expandCursorEffortRow, parseEffortRowId, parseRequestEffortRowId } = await import("../../src/server/effort-row");
  const { parseSyntheticRowId } = await import("../../src/server/fast-row");
  const { clearModelCache, setCached } = await import("../../src/codex/model-cache");
  const { routedCatalogAuthority } = await import("../../src/router");
  const cfg = {
    ...aliasConfig(false),
    cursorEffortRows: true,
    providers: {
      seek: {
        adapter: "openai-chat", baseUrl: "https://seek.example/v1", liveModels: false,
        alias: "other",
        models: ["nova", "plain", "silent"],
        reasoningEfforts: ["low", "future"],
        noReasoningModels: ["silent"],
        modelReasoningEfforts: { nova: ["high", "future", "fast", "extra--high", "low"], plain: ["low", "high"] },
      },
      livep: { adapter: "openai-chat", baseUrl: "https://livep.example/v1", liveModels: true },
    },
    combos: {
      aliased: { name: "aliased", targets: [{ provider: "other", model: "nova" }] },
    },
  } as OcxConfig;
  setCached("livep", [{ id: "spark", provider: "livep", reasoningEfforts: ["low", "quantum"] }], undefined, routedCatalogAuthority("livep", cfg.providers.livep!));
  try {
    expect(expandCursorEffortRow({ id: "seek/nova" }, ["high", "future", "fast", "extra--high", "low", "auto"], cfg, { table: null }).map(r => r.id))
      .toEqual(["seek/nova", "seek/nova--low", "seek/nova--high", "seek/nova--future"]);
    expect(parseRequestEffortRowId("seek/nova--future", cfg)).toEqual({ baseId: "seek/nova", effort: "future" });
    expect(parseSyntheticRowId("seek/nova--future", cfg).effortRow).toEqual({ baseId: "seek/nova", effort: "future" });
    expect(parseRequestEffortRowId("combo/aliased--future", cfg)).toEqual({ baseId: "combo/aliased", effort: "future" });
    expect(parseRequestEffortRowId("seek/nova--fast", cfg)).toBeNull();
    expect(parseSyntheticRowId("seek/nova--fast", cfg)).toEqual({ fastRow: { baseId: "seek/nova" }, effortRow: null });
    expect(parseRequestEffortRowId("seek/nova--extra--custom", cfg)).toBeNull();
    expect(parseRequestEffortRowId("seek/silent--future", cfg)).toBeNull();
    expect(parseRequestEffortRowId("livep/spark--quantum", cfg)).toEqual({ baseId: "livep/spark", effort: "quantum" });
    expect(parseRequestEffortRowId("seek/plain--future", cfg)).toBeNull();
    expect(parseRequestEffortRowId("seek/foo--bar", cfg)).toBeNull();
    expect(parseEffortRowId("seek/foo--bar", { cursorEffortRows: true }, { table: null })).toBeNull();
  } finally {
    clearModelCache("livep");
  }
});
