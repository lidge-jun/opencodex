import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { handleManagementAPI } from "../../src/server/management-api";
import { loadConfig, saveConfig } from "../../src/config";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { ManagementRequest, managementHeaders } from "../helpers/management-auth";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import type { ManagementModelRow } from "../../src/server/management/model-rows";
import type { KiloGeneratedConfig, OpencodeGeneratedConfig } from "../../src/clients/config-export";

const TEST_DIR = join(import.meta.dir, `.tmp-api-catalog-route-${process.pid}`);
const previousOpencodexHome = process.env.OPENCODEX_HOME;
let isolatedCodexHome: IsolatedCodexHome | null = null;
const CATALOG_FIXTURE_BYTES = '{"models":[{"slug":"mock/test-model","display_name":"Mock Test","description":"fixture","priority":1,"visibility":"list","base_instructions":"You are a helpful coding assistant.","input_modalities":["text"]}]}';

beforeEach(() => {
  if (previousOpencodexHome === undefined) mkdirSync(TEST_DIR, { recursive: true });
  process.env.OPENCODEX_HOME = TEST_DIR;
  isolatedCodexHome = null;
  saveConfig({
    port: 10100,
    hostname: "127.0.0.1",
    defaultProvider: "mock",
    providers: {
      mock: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", allowPrivateNetwork: true, models: ["test-model"] },
    },
  } as OcxConfig);
});

afterEach(() => {
  isolatedCodexHome?.restore();
  isolatedCodexHome = null;
  if (previousOpencodexHome === undefined) {
    delete process.env.OPENCODEX_HOME;
    removeTreeWithRetry(TEST_DIR);
  } else {
    process.env.OPENCODEX_HOME = previousOpencodexHome;
  }
});

describe("GET /api/catalog route (#709)", () => {
  test("returns the on-disk catalog and omits sync runtime probes for version hint", async () => {
    isolatedCodexHome = installIsolatedCodexHome("ocx-api-catalog-");
    writeFileSync(join(isolatedCodexHome.path, "opencodex-catalog.json"), CATALOG_FIXTURE_BYTES);

    const url = new URL("http://localhost/api/catalog");
    const response = await handleManagementAPI(
      new ManagementRequest(url, { headers: managementHeaders() }),
      url,
      loadConfig(),
    );
    expect(response?.status).toBe(200);
    expect(await response!.text()).toBe(CATALOG_FIXTURE_BYTES);
    expect(response!.headers.get("x-opencodex-codex-version")).toBeNull();
  });

  test("preserves the persisted Codex version header after serializer extraction", async () => {
    isolatedCodexHome = installIsolatedCodexHome("ocx-api-catalog-version-");
    writeFileSync(join(isolatedCodexHome.path, "opencodex-catalog.json"), CATALOG_FIXTURE_BYTES);
    writeFileSync(join(TEST_DIR, "codex-runtime.json"), JSON.stringify({
      version: 1,
      command: "/fixture/codex",
      source: "configured",
      selectedVersion: "0.150.0",
      updatedAt: "2026-08-28T00:00:00.000Z",
    }));

    const url = new URL("http://localhost/api/catalog");
    const response = await handleManagementAPI(
      new ManagementRequest(url, { headers: managementHeaders() }),
      url,
      loadConfig(),
    );
    expect(response?.status).toBe(200);
    expect(response!.headers.get("x-opencodex-codex-version")).toBe("0.150.0");
    expect(await response!.text()).toBe(CATALOG_FIXTURE_BYTES);
  });

  test("returns 404 when the catalog file is missing", async () => {
    isolatedCodexHome = installIsolatedCodexHome("ocx-api-catalog-missing-");
    const url = new URL("http://localhost/api/catalog");
    const response = await handleManagementAPI(
      new ManagementRequest(url, { headers: managementHeaders() }),
      url,
      loadConfig(),
    );
    expect(response?.status).toBe(404);
    expect(await response!.json()).toEqual({ error: "catalog not found" });
  });

  test("renders a malformed persisted catalog as absent rather than leaking the parse failure", async () => {
    // The management route deliberately collapses unreadable, absent, and malformed
    // into one 404. An earlier revision of this phase threw on malformed JSON and
    // asserted 500 here, which distinguishes "your catalog file is corrupt" from
    // "you have no catalog" to any caller that can reach the route. The shared
    // serializer returns `{ body: null }` for all three so no route can accidentally
    // reintroduce that distinction.
    isolatedCodexHome = installIsolatedCodexHome("ocx-api-catalog-malformed-");
    writeFileSync(join(isolatedCodexHome.path, "opencodex-catalog.json"), '{"models":');
    const url = new URL("http://localhost/api/catalog");
    const response = await handleManagementAPI(
      new ManagementRequest(url, { headers: managementHeaders() }),
      url,
      loadConfig(),
    );
    expect(response?.status).toBe(404);
    expect(await response!.json()).toEqual({ error: "catalog not found" });
  });
});

test("static Xiaomi MiMo capability truth, client exports and endpoint thinking controls", async () => {
  isolatedCodexHome = installIsolatedCodexHome("ocx-mimo-catalog-export-");
  process.env.OPENCODEX_HOME = join(isolatedCodexHome.path, "proxy");
  const ids = ["mimo-v2.6-pro", "mimo-v2.6-flash", "mimo-v2.6-pro-ultraspeed"];
  const realFetch = globalThis.fetch;
  const blockedRequests: string[] = [];
  const inferenceBodies: Record<string, unknown>[] = [];
  // Only the captured fetch below can reach our local test server. Every fetch made by
  // production code is stubbed, including discovery, background work and paid endpoints.
  const upstreamFetch = spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    blockedRequests.push(url);
    if (new URL(url).hostname === "api.xiaomimimo.com" && new URL(url).pathname.endsWith("/chat/completions")) {
      inferenceBodies.push(JSON.parse(String(init?.body ?? (input instanceof Request ? await input.text() : "{}"))));
      return Response.json({ id: "mock-chat", object: "chat.completion", created: 1, model: ids[0],
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    }
    return Response.json({ data: [] });
  });
  let server: ReturnType<typeof import("../../src/server").startServer> | undefined;
  try {
    saveConfig({
      port: 0, hostname: "127.0.0.1", defaultProvider: "xiaomi-mimo", fastRows: false,
      providers: { "xiaomi-mimo": {
        adapter: "openai-chat", baseUrl: "https://api.xiaomimimo.com/v1",
        apiKey: "test-only-mimo-key", authMode: "key", liveModels: false, models: ids, modelMaxInputTokens: { "mimo-v2.6-pro": 65536 },
      } },
    } as OcxConfig);
    const { startServer } = await import("../../src/server");
    server = startServer(0);
    const publicResponse = await realFetch(new URL("/v1/models", server.url));
    expect(publicResponse.status).toBe(200);
    const publicList = await publicResponse.json() as {
      data: Array<{ id: string; capabilities?: { supports_reasoning?: boolean; supports_thinking_toggle?: boolean;
        supports_reasoning_effort?: boolean; default_thinking_enabled?: boolean; reasoning_effort?: string[] } }>;
    };
    expect(publicList.data.find(row => row.id === "xiaomi-mimo/mimo-v2.6-pro")).toMatchObject({
      max_input_tokens: 65536, capabilities: { max_input_tokens: 65536, supports_tool_use: true },
    });
    for (const id of ids) {
      const capabilities = publicList.data.find(row => row.id === `xiaomi-mimo/${id}`)?.capabilities;
      expect(capabilities).toMatchObject({
        supports_reasoning: true, supports_thinking_toggle: true, supports_reasoning_effort: false,
        default_thinking_enabled: true,
      });
      expect(capabilities).not.toHaveProperty("reasoning_effort");
      expect(capabilities).not.toHaveProperty("reasoning_control");
    }

    const rowsResponse = await realFetch(new URL("/api/models", server.url), { headers: managementHeaders() });
    expect(rowsResponse.status).toBe(200);
    const rows = await rowsResponse.json() as ManagementModelRow[];
    for (const id of ids) {
      const row = rows.find(row => row.namespaced === `xiaomi-mimo/${id}`);
      expect(row).toMatchObject({
        supportsReasoning: true, supportsThinkingToggle: true, supportsReasoningEffort: false, defaultThinkingEnabled: true,
      });
      expect(row?.reasoningEfforts ?? []).toEqual([]);
      expect(row?.exportMetadata?.reasoningEfforts ?? []).toEqual([]);
      expect(row?.exportMetadata?.defaultReasoningEffort).toBeUndefined();
    }

    for (const client of ["opencode", "kilo"]) {
      const response = await realFetch(new URL(`/api/client-config?client=${client}`, server.url), { headers: managementHeaders() });
      expect(response.status).toBe(200);
      const { config } = await response.json() as { config: OpencodeGeneratedConfig | KiloGeneratedConfig };
      for (const id of ids) {
        const entry = config.provider.opencodex!.models[`xiaomi-mimo/${id}`]!;
        expect(entry.reasoning).toBe(true);
        expect(entry.options).toEqual({ reasoningEffort: "high" });
        expect(entry.variants!.none).toEqual({ reasoningEffort: "none" });
        expect(entry.variants!.high).toEqual({ reasoningEffort: "high" });
        for (const effort of ["minimal", "low", "medium", "xhigh", "max", "ultra"]) {
          expect(entry.variants![effort]).toEqual({ disabled: true });
        }
        if (client === "opencode") {
          const v2 = (config as OpencodeGeneratedConfig).providers.opencodex!.models[`xiaomi-mimo/${id}`]!;
          expect(v2.variants.map(variant => variant.id)).toEqual(["none", "high"]);
          expect(v2.settings).toEqual({ reasoningEffort: "high" });
        }
      }
    }
    expect(blockedRequests.filter(url => new URL(url).hostname === "api.xiaomimimo.com")).toEqual([]);
    for (const path of ["/v1/responses", "/v1/chat/completions"]) {
      for (const [control, enabled] of [
        [{ reasoning: { enabled: false, effort: "high" } }, false],
        [{ reasoning: { enabled: true, effort: "none" } }, true],
        [path === "/v1/responses" ? { reasoning: { effort: "none" } } : { reasoning_effort: "none" }, false],
        [path === "/v1/responses" ? { reasoning: { effort: "high" } } : { reasoning_effort: "high" }, true],
      ] as const) {
        const before = inferenceBodies.length;
        const response = await realFetch(new URL(path, server.url), { method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: `xiaomi-mimo/${ids[0]}`, stream: false,
            ...(path === "/v1/responses" ? { input: "hello" } : { messages: [{ role: "user", content: "hello" }] }),
            ...control }),
        });
        await response.text();
        expect(response.status).toBe(200);
        expect(inferenceBodies.length).toBe(before + 1);
        expect({ path, control, thinking: inferenceBodies.at(-1)?.thinking })
          .toEqual({ path, control, thinking: { type: enabled ? "enabled" : "disabled" } });
        expect(inferenceBodies.at(-1)).not.toHaveProperty("reasoning_effort");
      }
    }
    expect(blockedRequests.filter(url => new URL(url).hostname === "api.xiaomimimo.com")).toHaveLength(8);
  } finally {
    try { await server?.stop(true); } finally { upstreamFetch.mockRestore(); }
  }
}, 30_000);

describe("GET|HEAD /v1/catalog least-privilege data-plane route (#809)", () => {
  const DATA_KEY = "ocx_data_catalogreadonly";

  /**
   * Binds 0.0.0.0 deliberately. `isApiAuthRequired` returns false for a loopback bind, so a
   * 127.0.0.1 server admits every data-plane request as `kind: "loopback"` and an auth test
   * against it would pass while asserting nothing.
   */
  function dataPlaneConfig(): OcxConfig {
    return {
      port: 0,
      hostname: "0.0.0.0",
      defaultProvider: "mock",
      providers: {
        mock: { adapter: "openai-chat", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", allowPrivateNetwork: true, models: ["test-model"] },
      },
      apiKeys: [{ id: "catalog-reader", name: "catalog reader", key: DATA_KEY, createdAt: "2026-08-30T00:00:00.000Z" }],
    } as OcxConfig;
  }

  const catalogFixture = {
    models: [{
      slug: "mock/test-model",
      display_name: "Mock Test",
      description: "fixture",
      priority: 1,
      visibility: "list",
      base_instructions: "You are a helpful coding assistant.",
      input_modalities: ["text"],
    }],
  };

  test("serves the catalog to a data credential and byte-matches the management route", async () => {
    isolatedCodexHome = installIsolatedCodexHome("ocx-v1-catalog-");
    writeFileSync(join(isolatedCodexHome.path, "opencodex-catalog.json"), JSON.stringify(catalogFixture));
    saveConfig(dataPlaneConfig());

    const { startServer } = await import("../../src/server");
    const server = startServer(0);
    try {
      const res = await fetch(new URL("/v1/catalog", server.url), {
        headers: { "x-opencodex-api-key": DATA_KEY },
      });
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(JSON.parse(body)).toEqual(catalogFixture);
      // No validator on this plane: the body varies by key identity, so a shared strong
      // ETag would let a store revalidate one credential's representation for another.
      // `no-cache` did not prevent that — it permits storage and forces revalidation, and
      // the revalidation is the crossing. See the note in src/server/index.ts.
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("etag")).toBeNull();

      // The whole point of the shared serializer: the two planes must not drift.
      const mgmtUrl = new URL("http://localhost/api/catalog");
      const mgmt = await handleManagementAPI(
        new ManagementRequest(mgmtUrl, { headers: managementHeaders() }),
        mgmtUrl,
        loadConfig(),
      );
      expect(mgmt?.status).toBe(200);
      expect(await mgmt!.text()).toBe(body);

      // A conditional request cannot succeed here, because no validator was ever handed
      // out to build one from. Even a client that guesses the management route's ETag gets
      // the full body rather than a 304.
      const mgmtEtag = mgmt!.headers.get("etag");
      expect(mgmtEtag).toBeTruthy();
      const revalidated = await fetch(new URL("/v1/catalog", server.url), {
        headers: { "x-opencodex-api-key": DATA_KEY, "if-none-match": mgmtEtag! },
      });
      expect(revalidated.status).toBe(200);
      expect(await revalidated.text()).toBe(body);

      // HEAD is the same status and headers with no body.
      const head = await fetch(new URL("/v1/catalog", server.url), {
        method: "HEAD",
        headers: { "x-opencodex-api-key": DATA_KEY },
      });
      expect(head.status).toBe(200);
      expect(head.headers.get("etag")).toBeNull();
      expect(head.headers.get("cache-control")).toBe("no-store");
      expect(await head.text()).toBe("");
    } finally {
      await server.stop(true);
    }
  });

  test("rejects a missing credential and never widens /api/* for a data credential", async () => {
    isolatedCodexHome = installIsolatedCodexHome("ocx-v1-catalog-auth-");
    writeFileSync(join(isolatedCodexHome.path, "opencodex-catalog.json"), JSON.stringify(catalogFixture));
    saveConfig(dataPlaneConfig());

    const { startServer } = await import("../../src/server");
    const server = startServer(0);
    try {
      const anonymous = await fetch(new URL("/v1/catalog", server.url));
      expect(anonymous.status).toBe(401);

      const wrong = await fetch(new URL("/v1/catalog", server.url), {
        headers: { "x-opencodex-api-key": "ocx_data_not_a_real_key" },
      });
      expect(wrong.status).toBe(401);

      // The point of #809: the data credential reads the catalog but must gain NOTHING on the
      // management plane. If this ever passes, the fix became the vulnerability.
      for (const path of ["/api/catalog", "/api/config", "/api/providers"]) {
        const escalation = await fetch(new URL(path, server.url), {
          headers: { "x-opencodex-api-key": DATA_KEY },
        });
        expect(escalation.status).toBe(401);
      }

      // Mutations stay out of /v1 entirely.
      const post = await fetch(new URL("/v1/catalog", server.url), {
        method: "POST",
        headers: { "x-opencodex-api-key": DATA_KEY, "content-type": "application/json" },
        body: "{}",
      });
      expect(post.status).not.toBe(200);
    } finally {
      await server.stop(true);
    }
  });

  test("serves a supported large catalog on both planes", async () => {
    // The repo supports up to 2,000 discovered models. A 2,000-row catalog serializes to
    // roughly 92 MB, so an earlier 32 MiB ceiling in the shared serializer rejected a VALID
    // catalog — and, because both routes shared it, turned the pre-existing /api/catalog
    // response into a 507 for those operators. The ceiling now belongs to the remote route
    // alone and clears the supported bound.
    isolatedCodexHome = installIsolatedCodexHome("ocx-v1-catalog-large-");
    const template = catalogFixture.models[0]!;
    const big = {
      models: Array.from({ length: 2000 }, (_, i) => ({
        ...template,
        slug: `mock/test-model-${i}`,
        display_name: `Mock Test ${i}`,
        // Pad so the serialized document clears 32 MiB, matching a real large catalog's
        // per-row instruction text rather than a synthetic blob.
        base_instructions: template.base_instructions + " ".repeat(20000),
      })),
    };
    writeFileSync(join(isolatedCodexHome.path, "opencodex-catalog.json"), JSON.stringify(big));
    saveConfig(dataPlaneConfig());

    const { serializePersistedCatalog, MAX_REMOTE_CATALOG_BYTES } = await import("../../src/server/catalog-download");
    const serialized = await serializePersistedCatalog();
    expect(serialized.body).not.toBeNull();
    expect(serialized.bytes!).toBeGreaterThan(32 * 1024 * 1024);
    expect(serialized.bytes!).toBeLessThan(MAX_REMOTE_CATALOG_BYTES);

    // The management route must still answer 200 for it.
    const mgmtUrl = new URL("http://localhost/api/catalog");
    const mgmt = await handleManagementAPI(
      new ManagementRequest(mgmtUrl, { headers: managementHeaders() }),
      mgmtUrl,
      loadConfig(),
    );
    expect(mgmt?.status).toBe(200);
  });

  test("reports a distinguishable code when no catalog is materialized", async () => {
    isolatedCodexHome = installIsolatedCodexHome("ocx-v1-catalog-missing-");
    saveConfig(dataPlaneConfig());

    const { startServer } = await import("../../src/server");
    const server = startServer(0);
    try {
      const res = await fetch(new URL("/v1/catalog", server.url), {
        headers: { "x-opencodex-api-key": DATA_KEY },
      });
      expect(res.status).toBe(404);
      // catalog_not_found rather than the generic not_found: this is what distinguishes
      // "route exists, no catalog" from "route is gone", so a deleted route cannot pass
      // the AUTH_MATRIX check in tests/server/api-key-attribution.test.ts vacuously.
      const body = await res.json() as { error?: { code?: string } };
      expect(body.error?.code).toBe("catalog_not_found");
    } finally {
      await server.stop(true);
    }
  });
});


test("hub catalog downloads project discovered natives without writing the persisted catalog", async () => {
  const { recordDiscoveredNativeModels, resetDiscoveredNativeModelsForTests } = await import("../../src/codex/catalog/discovered-natives");
  const { serializePersistedCatalog } = await import("../../src/server/catalog-download");
  isolatedCodexHome = installIsolatedCodexHome("ocx-hub-discovered-download-");
  const file = join(isolatedCodexHome.path, "opencodex-catalog.json");
  const future = "gpt-9-download-test";
  const config = { ...loadConfig(), runtimeRole: "hub", defaultProvider: "openai", providers: {
    openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward" },
  } } as OcxConfig;
  try {
    resetDiscoveredNativeModelsForTests();
    recordDiscoveredNativeModels([{
      slug: future, display_name: "Future download model", supported_in_api: true, visibility: "list",
      context_window: 123000, max_context_window: 456000,
      supported_reasoning_levels: [{ effort: "high", description: "Deep" }],
      default_reasoning_level: "high", model_messages: { instructions_template: "Fixture instructions" },
      available_access_programs: { cyber: ["private-fixture"] }, availability_nux: { message: "private" },
    }], "99.0.0");
    const missing = await serializePersistedCatalog(config);
    expect(missing.body).toBeNull();
    expect(existsSync(file)).toBe(false);
    writeFileSync(file, CATALOG_FIXTURE_BYTES);
    const projected = await serializePersistedCatalog(config);
    const models = JSON.parse(projected.body!).models;
    expect(models[0]).toEqual(JSON.parse(CATALOG_FIXTURE_BYTES).models[0]);
    expect(models.find((row: { slug: string }) => row.slug === future)).toMatchObject({ display_name: "Future download model", context_window: 123000 });
    expect(projected.body).not.toContain("private-fixture");
    expect(projected.body).not.toContain("availability_nux");
    const pickerConfig = { ...config, codexAccountPickerEnabled: true,
      codexAccounts: [{ id: "pool-fixture", isMain: false }], codexAccountNamespaces: { work: "pool-fixture" } } as OcxConfig;
    const picker = JSON.parse((await serializePersistedCatalog(pickerConfig)).body!).models;
    expect(picker.find((model: { slug: string }) => model.slug === future).visibility).toBe("hide");
    expect(picker.find((model: { slug: string }) => model.slug === `work/${future}`)).toMatchObject({ visibility: "list", context_window: 123000 });
    const disabledPicker = JSON.parse((await serializePersistedCatalog({ ...pickerConfig, disabledModels: [`work/${future}`] })).body!).models;
    expect(disabledPicker.find((model: { slug: string }) => model.slug === `work/${future}`).visibility).toBe("hide");
    const omittedPicker = JSON.parse((await serializePersistedCatalog({ ...pickerConfig, disabledModels: [future], omitDisabledNativeModels: true })).body!).models;
    expect(omittedPicker.map((model: { slug: string }) => model.slug)).toEqual(["mock/test-model"]);
    const nativeV1 = await serializePersistedCatalog({ ...config, multiAgentMode: "v2", keepNativeChatGptOnV1: true });
    expect(JSON.parse(nativeV1.body!).models.find((model: { slug: string }) => model.slug === future).multi_agent_version).toBe("v1");
    expect(readFileSync(file, "utf8")).toBe(CATALOG_FIXTURE_BYTES);
    expect((await serializePersistedCatalog(config)).etag).toBe(projected.etag);
    const url = new URL("http://localhost/api/catalog");
    const response = await handleManagementAPI(new ManagementRequest(url, { headers: managementHeaders() }), url, config);
    expect(response?.status).toBe(200);
    expect(await response!.text()).toBe(projected.body);
    expect(response!.headers.get("etag")).toBe(projected.etag);
    saveConfig(config);
    const { catalogRevisionForRoutes } = await import("../../src/server/management/link-child-ops-routes");
    const revision = catalogRevisionForRoutes();
    expect(revision.current()?.etag).toBe(projected.etag);
    saveConfig({ ...config, port: 0, hostname: "127.0.0.1",
      apiKeys: [{ id: "hub-reader", name: "hub reader", key: "ocx_data_hubfixture", createdAt: "2026-08-30T00:00:00.000Z" }] });
    const { startServer } = await import("../../src/server");
    const server = startServer(0);
    try {
      const remote = await fetch(new URL("/v1/catalog", server.url), { headers: { "x-opencodex-api-key": "ocx_data_hubfixture" } });
      expect(remote.status).toBe(200);
      const management = await handleManagementAPI(new ManagementRequest(url, { headers: managementHeaders() }), url, loadConfig());
      expect(await remote.text()).toBe(await management!.text());
      expect(readFileSync(file, "utf8")).toBe(CATALOG_FIXTURE_BYTES);
    } finally { await server.stop(true); }
    const hidden = await serializePersistedCatalog({ ...config, disabledModels: [future] });
    expect(JSON.parse(hidden.body!).models.find((row: { slug: string }) => row.slug === future).visibility).toBe("hide");
    expect(hidden.etag).not.toBe(projected.etag);
    saveConfig({ ...config, disabledModels: [future] });
    expect(revision.current()?.etag).toBe(hidden.etag);
    const omitted = await serializePersistedCatalog({ ...config, disabledModels: [future], omitDisabledNativeModels: true });
    expect(JSON.parse(omitted.body!).models.map((row: { slug: string }) => row.slug)).toEqual(["mock/test-model"]);
    expect((await serializePersistedCatalog({ ...config, runtimeRole: "standalone" })).body).toBe(CATALOG_FIXTURE_BYTES);
    const converged = { models: [{ ...models.find((row: { slug: string }) => row.slug === future),
      display_name: "User name", supported_reasoning_levels: [{ effort: "low", description: "Clamped" }] }] };
    writeFileSync(file, JSON.stringify(converged));
    expect((await serializePersistedCatalog(config)).body).toBe(JSON.stringify(converged));
    const filledPicker = JSON.parse((await serializePersistedCatalog(pickerConfig)).body!).models;
    expect(filledPicker[0]).toEqual(converged.models[0]);
    expect(filledPicker.some((model: { slug: string }) => model.slug === `work/${future}`)).toBe(true);
    saveConfig(config);
    const beforeDiscovery = revision.current()?.etag;
    recordDiscoveredNativeModels([{ slug: "gpt-9-next-download", display_name: "Next model", supported_reasoning_levels: [], supported_in_api: true, visibility: "list" }], "99.0.0");
    expect(revision.current()?.etag).not.toBe(beforeDiscovery);
    expect(revision.current()?.etag).toBe((await serializePersistedCatalog(config)).etag);
    saveConfig({ ...config, runtimeRole: "standalone" });
    expect(revision.current()?.etag).toBe((await serializePersistedCatalog({ ...config, runtimeRole: "standalone" })).etag);
  } finally { resetDiscoveredNativeModelsForTests(); }
});
