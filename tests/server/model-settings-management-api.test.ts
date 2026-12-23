import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearModelCache, getFreshCached, setCached } from "../../src/codex/model-cache";
import { resetCodexModelEntitlementCacheForTests } from "../../src/codex/model-entitlements";
import { handleModelRoutes } from "../../src/server/management/model-routes";
import { listManagementModelRows } from "../../src/server/management/model-rows";
import type { CatalogModel } from "../../src/codex/catalog";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { ConfigWritePublishedError } from "../../src/config/persist-unlocked";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { readCodexCatalogPath } from "../../src/codex/catalog/parsing";
import { effectiveModelReasoningEfforts } from "../../src/server/management/model-rows";
import { routedSlug } from "../../src/providers/slug-codec";
import { handleAgentSettingsRoutes } from "../../src/server/management/agent-settings-routes";
import type { ManagementContext } from "../../src/server/management/context";
import { readFileSync } from "node:fs";
import { MANAGEMENT_JSON_BODY_MAX_BYTES, managementBodyTooLargeResponse } from "../../src/server/management/body";
import { getConfigPath, loadConfig, saveConfig } from "../../src/config";
import { runModelRenameStartupMigration } from "../../src/providers/model-rename-startup";
import { startServer } from "../../src/server";
import { catalogConvergenceFactory } from "../helpers/catalog-convergence";
import { remoteConfig } from "../helpers/management-auth-fixture";

/**
 * `PUT /api/model-settings` writes per-model overrides onto a routed row.
 *
 * The tests below pin the two properties the dashboard depends on and that are easy to lose:
 * only the axes the caller sent are written (an omitted field must not be pinned as an override),
 * and `null` clears rather than defaulting. Everything else here is the ingress validation that
 * keeps a rejected value out of a config the catalog then has to special-case.
 */
const PROVIDER = "model-settings-test";
const MODEL = "vendor/model";

let home: string;
let previousHome: string | undefined;
let previousCodexHome: string | undefined;
let previousClaudeHome: string | undefined;

function fixture(): OcxConfig {
  return {
    port: 10100,
    defaultProvider: PROVIDER,
    modelCacheTtlMs: 60_000,
    providers: {
      [PROVIDER]: {
        adapter: "openai-chat",
        baseUrl: "https://settings.example.invalid/v1",
        liveModels: false,
        models: [MODEL, "vendor/other"],
      },
      openai: { adapter: "openai-responses", baseUrl: "https://api.openai.invalid/v1", models: ["gpt-5.6-luna"] },
      // The combo namespace is reserved, so a provider literally named "combo" is not something a
      // user configures. It is here to exercise the guard: the route refuses it by name.
      combo: { adapter: "openai-chat", baseUrl: "https://combo.invalid/v1", models: [] },
    },
  };
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  previousCodexHome = process.env.CODEX_HOME;
  previousClaudeHome = process.env.CLAUDE_CONFIG_DIR;
  home = mkdtempSync(join(tmpdir(), "ocx-model-settings-"));
  process.env.OPENCODEX_HOME = home;
  process.env.CODEX_HOME = join(home, "codex");
  process.env.CLAUDE_CONFIG_DIR = join(home, "claude");
});

afterEach(() => {
  clearModelCache();
  resetCodexModelEntitlementCacheForTests();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodexHome;
  if (previousClaudeHome === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = previousClaudeHome;
  removeTreeWithRetry(home);
});

function harness(config = fixture(), converge?: () => Promise<never>, save?: (saved: OcxConfig) => void) {
  const persisted: OcxConfig[] = [];
  let convergeCalls = 0;
  async function call(body?: unknown, rawBody?: string) {
    const url = new URL("http://127.0.0.1:10100/api/model-settings");
    const response = await handleModelRoutes({
      version: "test",
      req: new Request(url, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: rawBody ?? JSON.stringify(body),
      }),
      url,
      config,
      deps: {
        saveConfigPreservingClaudeCode: saved => { if (save) save(saved); persisted.push(structuredClone(saved)); },
      },
      convergeCodexCatalog: async () => {
        convergeCalls += 1;
        if (converge) return converge();
        return { status: "committed", changed: true, degraded: false, notices: [] } as never;
      },
      syncClaudeAgentDefsBestEffort: async () => {},
    });
    if (!response) throw new Error("model-settings route was not dispatched");
    return response;
  }
  return { call, config, persisted, get convergeCalls() { return convergeCalls; } };
}

test("custom-tool false, clear and invalid writes preserve sibling capability axes", async () => {
  const config = fixture();
  config.providers[PROVIDER]!.modelCapabilities = {
    [MODEL]: { supportsReasoning: true, inputModalities: ["text"] },
    "vendor/other": { responsesCustomTools: true },
  };
  const h = harness(config);
  const body = { provider: PROVIDER, modelId: MODEL, responsesCustomTools: false };
  expect(await (await h.call(body)).json()).toMatchObject({ saved: true, responsesCustomTools: false, hasOverrides: true });
  expect(await (await h.call(body)).json()).toMatchObject({ saved: false, changed: false, responsesCustomTools: false });
  expect((await h.call({ ...body, responsesCustomTools: "false" })).status).toBe(400);
  expect(h.persisted).toHaveLength(1);
  expect(await (await h.call({ ...body, responsesCustomTools: null })).json()).toMatchObject({ saved: true, responsesCustomTools: null, hasOverrides: true });
  expect(config.providers[PROVIDER]!.modelCapabilities).toEqual({
    [MODEL]: { supportsReasoning: true, inputModalities: ["text"] },
    "vendor/other": { responsesCustomTools: true },
  });
});

test("custom-tool settings authenticate at the listener before saving or converging", async () => {
  const oldData = process.env.OPENCODEX_API_AUTH_TOKEN;
  const oldAdmin = process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
  process.env.OPENCODEX_API_AUTH_TOKEN = "model-data-fixture";
  process.env.OPENCODEX_ADMIN_AUTH_TOKEN = "model-admin-fixture";
  let server: ReturnType<typeof startServer> | undefined;
  let saves = 0, convergences = 0;
  let saved: OcxConfig | undefined;
  try {
    saveConfig(remoteConfig());
    server = startServer(0, { managementApi: {
      saveConfigPreservingClaudeCode: config => { saves++; saved = structuredClone(config); },
      createManagementConvergeCodex: catalogConvergenceFactory(() => { convergences++; }),
    } });
    const url = new URL("/api/model-settings", server.url);
    const call = (token?: string, origin = url.origin) => fetch(url, {
      method: "PUT",
      headers: { origin, "content-type": "application/json", ...(token ? { "x-opencodex-api-key": token } : {}) },
      body: JSON.stringify({ provider: "test", modelId: "gpt-test", responsesCustomTools: false }),
    });
    for (const token of [undefined, "wrong-model-fixture", "model-data-fixture"]) {
      const denied = await call(token);
      expect(denied.status).toBe(401);
      await denied.arrayBuffer();
    }
    const foreign = await call("model-admin-fixture", "https://foreign.example");
    expect(foreign.status).toBe(403);
    await foreign.arrayBuffer();
    expect(saves).toBe(0);
    expect(convergences).toBe(0);
    const accepted = await call("model-admin-fixture");
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ saved: true, responsesCustomTools: false });
    expect(saves).toBe(1);
    expect(convergences).toBe(1);
    expect(saved?.providers.test?.modelCapabilities).toEqual({ "gpt-test": { responsesCustomTools: false } });
  } finally {
    try { await server?.stop(true); } finally {
      if (oldData === undefined) delete process.env.OPENCODEX_API_AUTH_TOKEN;
      else process.env.OPENCODEX_API_AUTH_TOKEN = oldData;
      if (oldAdmin === undefined) delete process.env.OPENCODEX_ADMIN_AUTH_TOKEN;
      else process.env.OPENCODEX_ADMIN_AUTH_TOKEN = oldAdmin;
    }
  }
});

test("Claude defaults route previews, validates and applies with a stale-preview refusal", async () => {
  const config = fixture();
  config.claudeCode = { tierModels: { opus: "combo/opus", sonnet: "combo/sonnet", haiku: "combo/haiku" } };
  const url = new URL("http://127.0.0.1/api/claude-code/model-defaults");
  const call = (method: string, body?: unknown) => handleAgentSettingsRoutes({
    config, url, req: new Request(url, { method, ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) }),
    deps: {},
  } as ManagementContext);
  const previewResponse = await call("GET");
  expect(previewResponse!.status).toBe(200);
  const preview = await previewResponse!.json() as { fingerprint: string; changes: unknown[] };
  expect(preview.changes).toHaveLength(3);
  expect((await call("POST", { fingerprint: "invalid" }))!.status).toBe(400);
  expect((await call("POST", { fingerprint: "0".repeat(64) }))!.status).toBe(409);
  expect((await call("POST", { fingerprint: preview.fingerprint }))!.status).toBe(200);
  expect(JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR!, "settings.json"), "utf8")).env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("combo/opus");
  expect((await call("POST", { fingerprint: preview.fingerprint }))!.status).toBe(409);
});

test("Claude defaults route preserves the shared request body limit", async () => {
  const config = fixture();
  const url = new URL("http://127.0.0.1/api/claude-code/model-defaults");
  const req = new Request(url, { method: "POST", body: " ".repeat(MANAGEMENT_JSON_BODY_MAX_BYTES + 1) });
  let rejected = false;
  try {
    await handleAgentSettingsRoutes({ config, url, req, deps: {} } as ManagementContext);
  } catch (error) {
    rejected = true;
    expect(managementBodyTooLargeResponse(error, req, config)?.status).toBe(413);
  }
  expect(rejected).toBe(true);
});

describe("per-model settings API", () => {
  test("restoring modalities also clears the exact legacy declaration", async () => {
    const config = fixture();
    config.providers[PROVIDER]!.modelInputModalities = { [MODEL]: ["text"], "vendor/other": ["text", "image"] };
    const h = harness(config);
    const response = await h.call({ provider: PROVIDER, modelId: MODEL, inputModalities: null });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ changed: true, saved: true, hasOverrides: false, inputModalities: null });
    expect(h.persisted).toHaveLength(1);
    // Only the exact entry goes; another model's legacy declaration is not this request's to clear.
    expect(h.persisted[0]!.providers[PROVIDER]!.modelInputModalities).toEqual({ "vendor/other": ["text", "image"] });
    const noop = await h.call({ provider: PROVIDER, modelId: MODEL, inputModalities: null });
    expect(await noop.json()).toMatchObject({ changed: false, hasOverrides: false });
  });

  test("the catalog ladder fallback is looked up by the routed slug", () => {
    const config = fixture();
    const catalogPath = readCodexCatalogPath();
    mkdirSync(dirname(catalogPath), { recursive: true });
    writeFileSync(catalogPath, JSON.stringify({ models: [
      { slug: routedSlug(PROVIDER, MODEL), supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] },
    ] }));
    expect(effectiveModelReasoningEfforts(config, PROVIDER, MODEL)).toEqual(["low", "high"]);
  });

  test("each axis round-trips, persists once, and converges the catalog once", async () => {
    const h = harness();
    const response = await h.call({
      provider: PROVIDER,
      modelId: MODEL,
      contextWindow: 262_144,
      inputModalities: ["text", "image"],
      responsesCustomTools: false,
      reasoningEfforts: ["low", "medium", "high"],
      defaultReasoningEffort: "medium",
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      provider: PROVIDER,
      modelId: MODEL,
      contextWindow: 262_144,
      inputModalities: ["text", "image"],
      responsesCustomTools: false,
      reasoningEfforts: ["low", "medium", "high"],
      defaultReasoningEffort: "medium",
      changed: true,
      saved: true,
      hasOverrides: true,
    });
    const provider = h.config.providers[PROVIDER]!;
    expect(provider.modelContextWindows).toEqual({ [MODEL]: 262_144 });
    expect(provider.modelCapabilities).toEqual({ [MODEL]: { inputModalities: ["text", "image"], responsesCustomTools: false } });
    expect(provider.modelReasoningEfforts).toEqual({ [MODEL]: ["low", "medium", "high"] });
    expect(provider.modelDefaultReasoningEfforts).toEqual({ [MODEL]: "medium" });
    expect(h.persisted).toHaveLength(1);
    expect(h.convergeCalls).toBe(1);
  });

  /*
   * The gather bakes resolved hints into the rows it caches, and a cache hit re-applies the config
   * through `clampObservedModelLimits`, where a configured window may only lower the observed one.
   * Without this clear, raising or clearing an override keeps reading back the previous answer for
   * the whole TTL — so the clear is part of the write, not an optimisation.
   */
  test("a real write drops the provider's discovery cache before converging", async () => {
    setCached(PROVIDER, [{ provider: PROVIDER, id: MODEL, contextWindow: 65_536 }]);
    let cacheWasClearAtConvergence = false;
    const h = harness(fixture(), async () => {
      cacheWasClearAtConvergence = getFreshCached(PROVIDER, 60_000) === null;
      return { status: "committed", changed: true, degraded: false, notices: [] } as never;
    });

    const response = await h.call({ provider: PROVIDER, modelId: MODEL, contextWindow: 200_000 });

    expect(response.status).toBe(200);
    expect(cacheWasClearAtConvergence).toBe(true);
  });

  test("a no-op request leaves the cache alone and never converges", async () => {
    setCached(PROVIDER, [{ provider: PROVIDER, id: MODEL }]);
    const h = harness();

    const response = await h.call({ provider: PROVIDER, modelId: MODEL });

    expect(await response.json()).toMatchObject({ changed: false, hasOverrides: false, saved: false });
    expect(getFreshCached(PROVIDER, 60_000)).not.toBeNull();
    expect(h.convergeCalls).toBe(0);
  });

  test("an identical write is a no-op while its override remains stored", async () => {
    const h = harness();
    await h.call({ provider: PROVIDER, modelId: MODEL, contextWindow: 200000 });
    const response = await h.call({ provider: PROVIDER, modelId: MODEL, contextWindow: 200000 });
    expect(await response.json()).toMatchObject({ changed: false, saved: false, hasOverrides: true });
    expect(h.persisted).toHaveLength(1);
  });

  test("an unpublished save failure rolls back the live graph and identical retry persists", async () => {
    let attempts = 0;
    const durable: OcxConfig[] = [];
    const h = harness(fixture(), undefined, saved => {
      if (++attempts === 1) throw new Error("private path must not escape");
      durable.push(structuredClone(saved));
    });
    setCached(PROVIDER, [{ provider: PROVIDER, id: MODEL }]);
    const body = { provider: PROVIDER, modelId: MODEL, contextWindow: 200000 };
    const failed = await h.call(body);
    expect(failed.status).toBe(500);
    expect(JSON.stringify(await failed.json())).not.toContain("private path");
    expect(h.config.providers[PROVIDER]!.modelContextWindows).toBeUndefined();
    expect(getFreshCached(PROVIDER, 60000)).not.toBeNull();
    expect(h.convergeCalls).toBe(0);
    const retried = await h.call(body);
    expect(await retried.json()).toMatchObject({ saved: true, changed: true });
    expect(durable[0]!.providers[PROVIDER]!.modelContextWindows).toEqual(h.config.providers[PROVIDER]!.modelContextWindows);
  });

  test("a published post-write error returns a saved receipt without claiming convergence", async () => {
    const h = harness(fixture(), undefined, () => { throw new ConfigWritePublishedError(new Error("postwrite")); });
    setCached(PROVIDER, [{ provider: PROVIDER, id: MODEL }]);
    const response = await h.call({ provider: PROVIDER, modelId: MODEL, contextWindow: 200000 });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ saved: true, changed: true, hasOverrides: true, catalogRefresh: { status: "skipped" } });
    expect(h.config.providers[PROVIDER]!.modelContextWindows).toEqual({ [MODEL]: 200000 });
    expect(getFreshCached(PROVIDER, 60000)).toBeNull();
    expect(h.convergeCalls).toBe(0);
  });

  test("an omitted axis is left alone rather than pinned", async () => {
    const h = harness();
    h.config.providers[PROVIDER]!.modelContextWindows = { [MODEL]: 131_072 };
    await h.call({ provider: PROVIDER, modelId: MODEL, inputModalities: ["text"] });
    const provider = h.config.providers[PROVIDER]!;
    expect(provider.modelContextWindows).toEqual({ [MODEL]: 131_072 });
    expect(provider.modelReasoningEfforts).toBeUndefined();
    expect(provider.modelDefaultReasoningEfforts).toBeUndefined();
  });

  test("null clears, an emptied map is removed, and a repeated clear reports changed:false", async () => {
    const h = harness();
    await h.call({ provider: PROVIDER, modelId: MODEL, contextWindow: 200_000, inputModalities: ["text"] });
    const cleared = await h.call({
      provider: PROVIDER,
      modelId: MODEL,
      contextWindow: null,
      inputModalities: null,
      reasoningEfforts: null,
      defaultReasoningEffort: null,
    });
    expect(await cleared.json()).toMatchObject({ changed: true, hasOverrides: false, contextWindow: null, inputModalities: null });
    const provider = h.config.providers[PROVIDER]!;
    expect(provider.modelContextWindows).toBeUndefined();
    expect(provider.modelCapabilities).toBeUndefined();
    expect(provider.modelReasoningEfforts).toBeUndefined();
    expect(provider.modelDefaultReasoningEfforts).toBeUndefined();
    // The second identical request must not claim it restored anything: the dashboard says
    // "already the computed values" on this answer instead of reporting a restore.
    const again = await h.call({ provider: PROVIDER, modelId: MODEL, contextWindow: null, inputModalities: null });
    expect(await again.json()).toMatchObject({ changed: false, hasOverrides: false });
    // The set and the clear each changed something; the repeated clear changed nothing.
    expect(h.persisted).toHaveLength(2);
    expect(h.convergeCalls).toBe(2);
  });

  test("an empty modality array clears the declaration instead of storing a text-only model", async () => {
    const h = harness();
    await h.call({ provider: PROVIDER, modelId: MODEL, inputModalities: ["text", "image"] });
    const response = await h.call({ provider: PROVIDER, modelId: MODEL, inputModalities: [] });
    expect(await response.json()).toMatchObject({ inputModalities: null });
    expect(h.config.providers[PROVIDER]!.modelCapabilities).toBeUndefined();
  });

  test("an explicit empty ladder is stored as the no-reasoning override", async () => {
    const h = harness();
    const mixed = await h.call({ provider: PROVIDER, modelId: MODEL, reasoningEfforts: ["minimal", "none"] });
    expect((await mixed.json() as { reasoningEfforts: string[] }).reasoningEfforts).toEqual(["none", "minimal"]);
    await h.call({ provider: PROVIDER, modelId: MODEL, reasoningEfforts: [] });
    expect(h.config.providers[PROVIDER]!.modelReasoningEfforts).toEqual({ [MODEL]: [] });
  });

  test("an explicit ladder write records ownership even when unchanged, and restore removes it", async () => {
    const h = harness();
    h.config.providers[PROVIDER]!.modelReasoningEfforts = { [MODEL]: ["low", "medium", "high"] };
    const saved = await h.call({ provider: PROVIDER, modelId: MODEL, reasoningEfforts: ["low", "medium", "high"] });
    expect(saved.status).toBe(200);
    expect(h.config.providers[PROVIDER]).toHaveProperty("userReasoningEffortModels", [MODEL]);
    const cleared = await h.call({ provider: PROVIDER, modelId: MODEL, reasoningEfforts: null });
    expect(cleared.status).toBe(200);
    expect(h.config.providers[PROVIDER]).not.toHaveProperty("userReasoningEffortModels");
  });

  test("a ladder write at the limit of recorded choices is refused and changes nothing", async () => {
    const h = harness();
    const marks = Array.from({ length: 2000 }, (_, index) => `chosen-${index}`);
    h.config.providers[PROVIDER]!.userReasoningEffortModels = marks;
    const before = JSON.stringify(h.config);
    const refused = await h.call({ provider: PROVIDER, modelId: MODEL, reasoningEfforts: ["low", "high"] });
    expect(refused.status).toBe(400);
    expect((await refused.json() as { error: string }).error).toContain("2000");
    expect(JSON.stringify(h.config)).toBe(before);
    // Repeated ids count once.
    h.config.providers[PROVIDER]!.userReasoningEffortModels = Array.from({ length: 2000 }, () => "chosen-0");
    expect((await h.call({ provider: PROVIDER, modelId: MODEL, reasoningEfforts: ["low", "high"] })).status).toBe(200);
    expect(h.config.providers[PROVIDER]!.userReasoningEffortModels).toEqual(["chosen-0", MODEL]);
    h.config.providers[PROVIDER]!.userReasoningEffortModels = [...marks.slice(1), MODEL];
    expect((await h.call({ provider: PROVIDER, modelId: MODEL, reasoningEfforts: ["low", "high"] })).status).toBe(200);
  });

  test("a dashboard choice equal to an old shipped list survives two starts", async () => {
    const model = "deepseek-v4-pro";
    const old = ["high", "xhigh", "max"];
    const config = { port: 10100, defaultProvider: "deepseek", providers: { deepseek: {
      adapter: "openai-chat", baseUrl: "https://api.deepseek.com", apiKey: "fixture", models: [model],
      modelReasoningEfforts: { [model]: old },
      modelReasoningEffortMap: { [model]: { low: "high", medium: "high", high: "high", xhigh: "max", max: "max" } },
    } } } as OcxConfig;
    const h = harness(config, undefined, saveConfig);
    expect((await h.call({ provider: "deepseek", modelId: model, reasoningEfforts: old })).status).toBe(200);
    expect(loadConfig().providers.deepseek!.userReasoningEffortModels).toEqual([model]);
    runModelRenameStartupMigration(loadConfig());
    expect(loadConfig().providers.deepseek!.modelReasoningEfforts![model]).toEqual(old);
    const first = readFileSync(getConfigPath(), "utf8");
    runModelRenameStartupMigration(loadConfig());
    expect(readFileSync(getConfigPath(), "utf8")).toBe(first);
    expect(loadConfig().providers.deepseek!.modelReasoningEfforts![model]).toEqual(old);
  });

  test("ingress validation rejects what the catalog could not represent", async () => {
    const h = harness();
    const cases: [unknown, string][] = [
      [{ provider: PROVIDER, modelId: MODEL, inputModalities: ["video"] }, "unsupported input modality"],
      [{ provider: PROVIDER, modelId: MODEL, contextWindow: -1 }, "contextWindow must be a positive safe integer"],
      [{ provider: PROVIDER, modelId: MODEL, contextWindow: 0.5 }, "contextWindow"],
      [{ provider: PROVIDER, modelId: MODEL, contextWindow: 2 ** 60 }, "contextWindow"],
      [{ provider: PROVIDER, modelId: MODEL, surprise: true }, "surprise"],
      ...["__proto__", "constructor", "prototype", " leading", "control\u0000char", "x".repeat(1025)]
        .map(id => [{ provider: PROVIDER, modelId: id, contextWindow: 200000 }, "modelId"] as [unknown, string]),
      [{ provider: PROVIDER, modelId: MODEL, reasoningEfforts: ["low"], defaultReasoningEffort: "max" }, "not in the declared reasoningEfforts ladder"],
      [{ provider: PROVIDER, modelId: MODEL, reasoningEfforts: ["Turbo Mode"] }, "unsupported reasoning effort"],
      [{ provider: PROVIDER }, "provider and modelId are required"],
      [{ provider: "nope", modelId: MODEL }, "unknown model settings provider"],
      [{ provider: "openai", modelId: "gpt-5.6-luna" }, "only available for routed providers"],
      [{ provider: "combo", modelId: MODEL }, "only available for routed providers"],
    ];
    for (const [body, expected] of cases) {
      const response = await h.call(body);
      expect(response.status).toBe(400);
      expect(String((await response.json() as { error?: string }).error)).toContain(expected);
    }
    expect(h.persisted).toHaveLength(0);
    expect(h.convergeCalls).toBe(0);
    expect(h.config.providers[PROVIDER]!.modelContextWindows).toBeUndefined();
  });

  test("a malformed body is a 400, not a crash", async () => {
    const h = harness();
    expect((await h.call(undefined, "{")).status).toBe(400);
    expect((await h.call(["nope"])).status).toBe(400);
    expect(h.persisted).toHaveLength(0);
  });

  test("the row projection reports the declaration and the reasoning verdict, not the catalog value", async () => {
    const h = harness();
    const roster: CatalogModel[] = [{
      id: MODEL,
      provider: PROVIDER,
      // What the provider published. The declaration below is what the operator stored, and the
      // two must stay distinguishable or an editor cannot round-trip its own writes.
      inputModalities: ["text", "image"],
      contextWindow: 200000,
    }];
    // Match on provider + upstream id: the Codex-facing slug escapes the model's own slash
    // (slug-codec), so the namespaced form is not provider + "/" + modelId.
    const rowOf = async () => (await listManagementModelRows(h.config, { models: roster, entitlementWaitMs: 0 }))
      .find(row => row.provider === PROVIDER && row.id === MODEL)!;
    const before = await rowOf();
    expect(before.inputModalitiesDeclared).toBeUndefined();
    expect(before.contextWindowDeclared).toBeUndefined();
    expect(before.contextWindow).toBe(200000);
    expect(before.reasoningOverridden).toBe(false);

    await h.call({ provider: PROVIDER, modelId: MODEL, contextWindow: 131072, inputModalities: ["text"], reasoningEfforts: ["low"] });
    const after = await rowOf();
    expect(after.inputModalitiesDeclared).toEqual(["text"]);
    expect(after.contextWindowDeclared).toBe(131072);
    expect(after.contextWindow).toBe(200000);
    expect(after.inputModalities).toEqual(["text", "image"]);
    expect(after.reasoningEfforts).toEqual(["low"]);
    expect(after.reasoningOverridden).toBe(true);
  });

  /*
   * "No rungs" is a declaration, not an absence. Reading an empty stored ladder as "inherit"
   * hands the editor a ladder the row does not have, and the next save persists it as the
   * operator's own edit — the exact drift this surface exists to prevent.
   */
  test("an explicit empty ladder survives the projection instead of inheriting one", async () => {
    const h = harness();
    h.config.providers[PROVIDER]!.modelReasoningEfforts = { [MODEL]: [] };
    const row = (await listManagementModelRows(h.config, {
      models: [{ id: MODEL, provider: PROVIDER }],
      entitlementWaitMs: 0,
    })).find(candidate => candidate.provider === PROVIDER && candidate.id === MODEL)!;

    expect(row.reasoningEfforts).toEqual([]);
    expect(row.reasoningOverridden).toBe(true);
  });

  test("registry-enriched input modalities are labeled reported, not manual, until saved", async () => {
    const h = harness();
    // google-antigravity matches a registry seed that populates modelCapabilities/modelInputModalities during enrichment.
    const config: OcxConfig = {
      port: h.config.port,
      providers: {
        "google-antigravity": {
          adapter: "google",
          baseUrl: "https://daily-cloudcode-pa.googleapis.com",
          authMode: "oauth",
          googleMode: "cloud-code-assist",
          models: ["gemini-3.8-flash"],
        },
      },
    };
    const roster: CatalogModel[] = [{
      id: "gemini-3.8-flash",
      provider: "google-antigravity",
      inputModalities: ["text", "image"],
      contextWindow: 1_048_576,
    }];
    const before = (await listManagementModelRows(config, { models: roster, entitlementWaitMs: 0 }))
      .find(row => row.provider === "google-antigravity" && row.id === "gemini-3.8-flash")!;
    expect(before.inputModalitiesDeclared).toContain("image");
    expect(before.capabilitySources?.inputModalities).toBe("reported");

    config.providers["google-antigravity"]!.modelCapabilities = {
      "gemini-3.8-flash": { inputModalities: ["text"] },
    };
    const after = (await listManagementModelRows(config, { models: roster, entitlementWaitMs: 0 }))
      .find(row => row.provider === "google-antigravity" && row.id === "gemini-3.8-flash")!;
    expect(after.inputModalitiesDeclared).toEqual(["text"]);
    expect(after.capabilitySources?.inputModalities).toBe("manual");
  });

  /*
   * A ladder write can strand a stored default the model can no longer select. The caller said
   * nothing about the default, so only one that cannot survive the new ladder is cleared.
   */
  test("a shrunk ladder clears a stored default it can no longer select", async () => {
    const h = harness();
    h.config.providers[PROVIDER]!.modelReasoningEfforts = { [MODEL]: ["low", "medium", "high"] };
    h.config.providers[PROVIDER]!.modelDefaultReasoningEfforts = { [MODEL]: "high" };

    const response = await h.call({ provider: PROVIDER, modelId: MODEL, reasoningEfforts: ["low"] });

    expect(response.status).toBe(200);
    expect(h.config.providers[PROVIDER]!.modelReasoningEfforts).toEqual({ [MODEL]: ["low"] });
    expect(h.config.providers[PROVIDER]!.modelDefaultReasoningEfforts).toBeUndefined();
  });

  test("a default that survives the new ladder is left alone", async () => {
    const h = harness();
    h.config.providers[PROVIDER]!.modelReasoningEfforts = { [MODEL]: ["low", "medium"] };
    h.config.providers[PROVIDER]!.modelDefaultReasoningEfforts = { [MODEL]: "medium" };

    await h.call({ provider: PROVIDER, modelId: MODEL, reasoningEfforts: ["low", "medium", "high"] });

    expect(h.config.providers[PROVIDER]!.modelDefaultReasoningEfforts).toEqual({ [MODEL]: "medium" });
  });

  test("clearing the ladder clears a default nothing inherits any more", async () => {
    const h = harness();
    h.config.providers[PROVIDER]!.modelReasoningEfforts = { [MODEL]: ["low", "high"] };
    h.config.providers[PROVIDER]!.modelDefaultReasoningEfforts = { [MODEL]: "high" };

    await h.call({ provider: PROVIDER, modelId: MODEL, reasoningEfforts: null });

    expect(h.config.providers[PROVIDER]!.modelReasoningEfforts).toBeUndefined();
    expect(h.config.providers[PROVIDER]!.modelDefaultReasoningEfforts).toBeUndefined();
  });

  /*
   * A default-only request has no ladder in the body, so it must be judged against the ladder the
   * model actually resolves — a per-model entry is only one of four sources, and rejecting the
   * provider-level one would refuse a level the model really offers.
   */
  test("a default-only write is judged against the ladder the model inherits", async () => {
    const h = harness();
    h.config.providers[PROVIDER]!.reasoningEfforts = ["low", "medium", "high"];

    const response = await h.call({ provider: PROVIDER, modelId: MODEL, defaultReasoningEffort: "high" });

    expect(response.status).toBe(200);
    expect(h.config.providers[PROVIDER]!.modelDefaultReasoningEfforts).toEqual({ [MODEL]: "high" });
    expect(h.config.providers[PROVIDER]!.modelReasoningEfforts).toBeUndefined();
  });

  test("a default outside the inherited ladder is still refused", async () => {
    const h = harness();
    h.config.providers[PROVIDER]!.reasoningEfforts = ["low", "medium"];

    const response = await h.call({ provider: PROVIDER, modelId: MODEL, defaultReasoningEffort: "max" });

    expect(response.status).toBe(400);
    expect(h.config.providers[PROVIDER]!.modelDefaultReasoningEfforts).toBeUndefined();
  });

  test("clearing the per-model ladder judges the default against the inherited one", async () => {
    const h = harness();
    h.config.providers[PROVIDER]!.reasoningEfforts = ["low", "high"];
    h.config.providers[PROVIDER]!.modelReasoningEfforts = { [MODEL]: ["low", "medium", "high"] };

    const response = await h.call({
      provider: PROVIDER, modelId: MODEL, reasoningEfforts: null, defaultReasoningEffort: "high",
    });

    expect(response.status).toBe(200);
    expect(h.config.providers[PROVIDER]!.modelReasoningEfforts).toBeUndefined();
    expect(h.config.providers[PROVIDER]!.modelDefaultReasoningEfforts).toEqual({ [MODEL]: "high" });
  });

  test("duplicate modalities are deduplicated before the unchanged check", async () => {
    const h = harness();
    h.config.providers[PROVIDER]!.modelCapabilities = { [MODEL]: { inputModalities: ["text", "image"] } };

    const response = await h.call({ provider: PROVIDER, modelId: MODEL, inputModalities: ["text", "text"] });

    expect(await response.json()).toMatchObject({ changed: true, inputModalities: ["text"] });
    expect(h.config.providers[PROVIDER]!.modelCapabilities).toEqual({ [MODEL]: { inputModalities: ["text"] } });
  });
});
