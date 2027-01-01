import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  augmentRoutedModelsWithRegistryOpenAiApiRows,
  clearGatherRoutedModelsInflight,
  gatherRoutedModels,
} from "../../src/codex/catalog";
import { captureProviderGather, type CatalogGatherProviderModelOutcome } from "../../src/codex/catalog/gather-capture";
import { buildModelsRequest, OAUTH_PROVIDERS } from "../../src/oauth";
import { saveCredential } from "../../src/oauth/store";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { clearModelCache, expireModelCache, getProviderDiscoveryStatus, getStaleCached } from "../../src/codex/model-cache";
import { PROVIDER_REGISTRY, type ProviderModelDiscoverySpec } from "../../src/providers/registry";
import type { OcxConfig } from "../../src/types";
import { withStubbedProviderFetch } from "../helpers/catalog-provider-fetch";
import { withRegistryDiscovery } from "../helpers/provider-registry-discovery";
import { forgetLiveModelRows } from "../helpers/forget-live-model-rows";

const originalFetch = globalThis.fetch;

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function togetherConfig(apiKey = "together-authority-secret"): OcxConfig {
  return withStubbedProviderFetch({
    port: 10100,
    defaultProvider: "together",
    modelCacheTtlMs: 0,
    providers: {
      together: {
        adapter: "openai-chat",
        baseUrl: "https://api.together.xyz/v1",
        authMode: "key",
        apiKey,
        models: ["safe-fallback"],
      },
    },
  });
}

const strictDiscovery: ProviderModelDiscoverySpec = {
  maxModels: 2,
  filter: {
    allOf: [{ path: ["type"], equalsAny: ["chat"] }],
  },
};

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearModelCache();
  forgetLiveModelRows();
  clearGatherRoutedModelsInflight();
});

describe("canonical OpenAI API discovery authority", () => {
  const provider = "openai-apikey";
  const registryIds = PROVIDER_REGISTRY.find(entry => entry.id === provider)!.models!;

  function apiConfig(liveModels: boolean): OcxConfig {
    return withStubbedProviderFetch({
      port: 10100,
      defaultProvider: provider,
      providers: {
        [provider]: {
          adapter: "openai-responses", baseUrl: "https://api.openai.com/v1", apiKey: "fixture-key",
          allowPrivateNetwork: true, liveModels,
          models: ["gpt-configured-only"], retainModels: ["gpt-retained-only"],
        },
      },
    });
  }

  async function gather(config: OcxConfig, state: CatalogGatherProviderModelOutcome["state"]) {
    const outcomes: CatalogGatherProviderModelOutcome[] = [];
    const rows = await gatherRoutedModels(config, { providerModelOutcomes: outcomes });
    expect(outcomes).toEqual([{ provider, state }]);
    return rows.filter(row => row.provider === provider);
  }

  test("a failed OpenAI refresh and its cooldown keep the last live row and its metadata", async () => {
    const config = apiConfig(true);
    const live = { id: "gpt-future", owned_by: "fixture-owner", context_length: 98_304, max_output_tokens: 8_192 };
    let fetches = 0;
    globalThis.fetch = (async () => {
      fetches++;
      return fetches === 1 ? Response.json({ data: [live] }) : new Response(null, { status: 503 });
    }) as typeof fetch;

    const expectedRow = {
      provider, id: live.id, owned_by: live.owned_by,
      contextWindow: live.context_length, maxOutputTokens: live.max_output_tokens,
    };
    const expectedIds = [...registryIds, live.id, "gpt-retained-only"].sort();
    async function expectRoster(state: CatalogGatherProviderModelOutcome["state"], expectedFetches: number) {
      const rows = await gather(config, state);
      expect(fetches).toBe(expectedFetches);
      expect(rows.map(row => row.id).sort()).toEqual(expectedIds);
      expect(rows.find(row => row.id === live.id)).toMatchObject(expectedRow);
      expect(rows.some(row => row.id === "gpt-configured-only")).toBe(false);
    }

    await expectRoster("authoritative", 1);
    await expectRoster("authoritative", 1);
    expect(expireModelCache(provider)).toBe(true);
    await expectRoster("degraded", 2);
    await expectRoster("degraded", 2);
    expect(getProviderDiscoveryStatus(provider)).toEqual({ status: "failed", reason: "http", httpStatus: 503 });
    expect(getStaleCached(provider)).toContainEqual(expect.objectContaining(expectedRow));
  });

  test("cold OpenAI failure and static mode keep explicit ids and registry metadata", async () => {
    let fetches = 0;
    globalThis.fetch = (async () => {
      fetches++;
      return new Response(null, { status: 503 });
    }) as typeof fetch;

    const retained = "gpt-retained-only";
    const configuredOnly = "gpt-configured-only";
    const registryMetadata = { contextWindow: 1_050_000, maxInputTokens: 922_000 };
    const fallback = await gather(apiConfig(true), "degraded");
    expect(fallback.map(row => row.id).sort()).toEqual([...registryIds, configuredOnly, retained].sort());
    expect(fallback.find(row => row.id === "gpt-6-astra")).toMatchObject(registryMetadata);
    expect(fetches).toBe(1);
    expect(getProviderDiscoveryStatus(provider)).toEqual({ status: "failed", reason: "http", httpStatus: 503 });
    expect(getStaleCached(provider)).toBeNull();

    const staticRows = await gather(apiConfig(false), "authoritative");
    expect(staticRows.map(row => row.id).sort()).toEqual([...registryIds, configuredOnly, retained].sort());
    expect(staticRows.find(row => row.id === "gpt-6-astra")).toMatchObject(registryMetadata);
    expect(fetches).toBe(1);
    expect(getProviderDiscoveryStatus(provider)).toBeUndefined();
    expect(getStaleCached(provider)).toBeNull();
  });
});

describe("catalog gather discovery-policy authority", () => {
  test("different live registry policies cannot share a flight", async () => {
    const config = togetherConfig();
    const body = {
      data: [
        { id: "chat-one", type: "chat" },
        { id: "chat-two", type: "chat" },
        { id: "embedding-three", type: "embedding" },
      ],
    };
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    try {
      globalThis.fetch = (async () => Response.json(body)) as typeof fetch;
      const control = await withRegistryDiscovery(
        "together",
        strictDiscovery,
        () => gatherRoutedModels(config),
        { preserveCustomDestination: true },
      );
      expect(control.filter(model => model.provider === "together").map(model => model.id))
        .toEqual(["safe-fallback"]);
      expect(warning.mock.calls.flat().join(" ")).toContain("2-row model limit");

      clearModelCache("together");
      clearGatherRoutedModelsInflight();
      warning.mockClear();
      const firstResponse = deferred();
      let fetchCount = 0;
      globalThis.fetch = (async () => {
        fetchCount += 1;
        if (fetchCount === 1) await firstResponse.promise;
        return Response.json(body);
      }) as typeof fetch;
      try {
        let first!: Promise<Awaited<ReturnType<typeof gatherRoutedModels>>>;
        await withRegistryDiscovery(
          "together",
          { maxModels: 3 },
          () => { first = gatherRoutedModels(config); },
          { preserveCustomDestination: true },
        );
        expect(fetchCount).toBe(1);

        let second!: Promise<Awaited<ReturnType<typeof gatherRoutedModels>>>;
        await withRegistryDiscovery(
          "together",
          strictDiscovery,
          () => { second = gatherRoutedModels(config); },
          { preserveCustomDestination: true },
        );
        expect(fetchCount).toBe(2);

        firstResponse.resolve();
        const [permissive, strict] = await Promise.all([first, second]);
        expect(fetchCount).toBe(2);
        expect(permissive.filter(model => model.provider === "together").map(model => model.id))
          .toEqual(["chat-one", "chat-two", "embedding-three"]);
        expect(strict.filter(model => model.provider === "together").map(model => model.id))
          .toEqual(["safe-fallback"]);
        expect(warning.mock.calls.flat().join(" ")).toContain("2-row model limit");
      } finally {
        firstResponse.resolve();
      }
    } finally {
      warning.mockRestore();
    }
  });

  test("a flight uses its captured transport non-match after the registry override is restored", async () => {
    const config = withStubbedProviderFetch({
      port: 10100,
      defaultProvider: "openai-apikey",
      modelCacheTtlMs: 0,
      providers: {
        "openai-apikey": {
          adapter: "openai-responses",
          baseUrl: "https://custom-openai.example/v1",
          authMode: "key",
          apiKey: "custom-openai-secret",
        },
      },
    });
    const responseGate = deferred();
    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount += 1;
      await responseGate.promise;
      return Response.json({ data: [{ id: "custom-only" }] });
    }) as typeof fetch;

    let pending!: Promise<Awaited<ReturnType<typeof gatherRoutedModels>>>;
    await withRegistryDiscovery(
      "openai-apikey",
      {},
      () => { pending = gatherRoutedModels(config); },
      { preserveCustomDestination: true },
    );
    expect(fetchCount).toBe(1);

    const originalFind = PROVIDER_REGISTRY.find;
    PROVIDER_REGISTRY.find = function forbiddenPostLookupRegistryRead() {
      throw new Error("post-lookup provider registry read");
    } as typeof PROVIDER_REGISTRY.find;
    try {
      responseGate.resolve();
      const models = await pending;
      expect(models.filter(model => model.provider === "openai-apikey").map(model => model.id))
        .toEqual(["custom-only"]);
    } finally {
      PROVIDER_REGISTRY.find = originalFind;
      responseGate.resolve();
    }
  });

  test("credentials and private authority identities stay out of logs and serialized results", async () => {
    const credential = "catalog-authority-privacy-secret";
    const plainDigest = createHash("sha256").update(credential).digest("hex");
    const config = togetherConfig(credential);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const error = spyOn(console, "error").mockImplementation(() => {});
    const log = spyOn(console, "log").mockImplementation(() => {});
    globalThis.fetch = (async () => Response.json({ data: [{ id: "privacy-model" }] })) as typeof fetch;
    try {
      const models = await withRegistryDiscovery(
        "together",
        { filter: { allOf: [{ path: ["id"], equalsAny: ["privacy-model"] }] } },
        () => gatherRoutedModels(config),
        { preserveCustomDestination: true },
      );
      const observable = JSON.stringify({
        models,
        logs: [warn, error, log].map(spy => spy.mock.calls),
      });
      expect(observable).not.toContain(credential);
      expect(observable).not.toContain(plainDigest);
      expect(observable).not.toMatch(/[a-f0-9]{64}/i);
    } finally {
      warn.mockRestore();
      error.mockRestore();
      log.mockRestore();
    }
  });

  /**
   * Two admissions that differ ONLY in credential must not share a flight.
   *
   * The flight key's fingerprint carries endpoints and model lists but no
   * `authMode`, key or headers, and discovery policy does not carry them either.
   * So a key rotated through `/api/providers/keys` mid-flight left the second
   * admission joining the first, receiving rows the OLD key had fetched, and
   * reporting `committed` — the catalog ended up holding the old key's models
   * under the new key's admission.
   *
   * Removing `authIdentity` from the join comparison collapses the two fetches
   * back into one and turns this red.
   */
  test("a rotated credential cannot join the flight it did not authorize", async () => {
    clearModelCache("together");
    clearGatherRoutedModelsInflight();

    const firstResponse = deferred();
    const seenKeys: string[] = [];
    let fetchCount = 0;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      fetchCount += 1;
      const headers = new Headers((init?.headers ?? {}) as HeadersInit);
      seenKeys.push(headers.get("authorization") ?? headers.get("x-api-key") ?? "none");
      if (fetchCount === 1) await firstResponse.promise;
      return Response.json({ data: [{ id: `model-for-call-${fetchCount}` }] });
    }) as unknown as typeof fetch;

    try {
      const oldKey = gatherRoutedModels(togetherConfig("old-key"));
      // The flight claims its slot synchronously, but the request itself starts a
      // few microtasks later; yield until it is actually in flight.
      await Bun.sleep(20);
      expect(fetchCount).toBe(1);

      // The rotation: same provider, same endpoint, same discovery policy — only
      // the credential moved.
      const newKey = gatherRoutedModels(togetherConfig("new-key"));
      await Bun.sleep(20);
      expect(fetchCount).toBe(2);

      firstResponse.resolve();
      await Promise.all([oldKey, newKey]);

      // Each admission fetched under its own credential; neither borrowed the other's.
      expect(seenKeys.some(value => value.includes("old-key"))).toBe(true);
      expect(seenKeys.some(value => value.includes("new-key"))).toBe(true);
    } finally {
      clearGatherRoutedModelsInflight();
      clearModelCache("together");
    }
  });

  test("refreshing Copilot gathers for different accounts on the same host cannot share a flight", async () => {
    const previous = { HOME: process.env.HOME, OPENCODEX_HOME: process.env.OPENCODEX_HOME, CODEX_HOME: process.env.CODEX_HOME };
    const root = mkdtempSync(join(tmpdir(), "ocx-copilot-gather-same-host-"));
    process.env.HOME = join(root, "home");
    process.env.OPENCODEX_HOME = join(root, "opencodex");
    process.env.CODEX_HOME = join(root, "codex");
    const firstStarted = deferred();
    const firstResponse = deferred();
    const pending: Promise<Awaited<ReturnType<typeof gatherRoutedModels>>>[] = [];
    const calls: { url: string; authorization: string | null }[] = [];
    const config: OcxConfig = {
      modelCacheTtlMs: 0,
      providers: {
        "github-copilot": {
          ...structuredClone(OAUTH_PROVIDERS["github-copilot"]!.providerConfig),
          fetch: async (input, init) => {
            const authorization = new Headers(init?.headers).get("authorization");
            calls.push({ url: String(input), authorization });
            if (calls.length === 1) {
              firstStarted.resolve();
              await firstResponse.promise;
            }
            return Response.json({ data: [{ id: authorization === "Bearer fixture-account-a" ? "account-a-model" : "account-b-model" }] });
          },
        },
      },
    };
    try {
      clearModelCache();
      clearGatherRoutedModelsInflight();
      await saveCredential("github-copilot", {
        accountId: "account-a", access: "fixture-account-a", refresh: "fixture-refresh-a",
        expires: Date.now() + 3_600_000, apiBaseUrl: "https://api.githubcopilot.com",
      });
      pending.push(gatherRoutedModels(config));
      await firstStarted.promise;

      await saveCredential("github-copilot", {
        accountId: "account-b", access: "fixture-account-b", refresh: "fixture-refresh-b",
        expires: Date.now() + 3_600_000, apiBaseUrl: "https://api.githubcopilot.com",
      });
      pending.push(gatherRoutedModels(config));
      await Bun.sleep(20);
      firstResponse.resolve();
      const [first, second] = await Promise.all(pending);

      expect(calls.map(call => call.authorization)).toEqual(["Bearer fixture-account-a", "Bearer fixture-account-b"]);
      expect(first!.map(model => model.id)).toEqual(["account-a-model"]);
      expect(second!.map(model => model.id)).toEqual(["account-b-model"]);
    } finally {
      firstResponse.resolve();
      await Promise.allSettled(pending);
      clearGatherRoutedModelsInflight();
      clearModelCache();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      removeTreeWithRetry(root);
    }
  });

  test("refreshing Copilot gathers on different account hosts cannot share a flight", async () => {
    const previous = { HOME: process.env.HOME, OPENCODEX_HOME: process.env.OPENCODEX_HOME, CODEX_HOME: process.env.CODEX_HOME };
    const root = mkdtempSync(join(tmpdir(), "ocx-copilot-gather-authority-"));
    process.env.HOME = join(root, "home");
    process.env.OPENCODEX_HOME = join(root, "opencodex");
    process.env.CODEX_HOME = join(root, "codex");
    const firstStarted = deferred();
    const firstResponse = deferred();
    const pending: Promise<Awaited<ReturnType<typeof gatherRoutedModels>>>[] = [];
    const calls: { url: string; authorization: string | null }[] = [];
    const config: OcxConfig = {
      modelCacheTtlMs: 0,
      providers: {
        "github-copilot": {
          ...structuredClone(OAUTH_PROVIDERS["github-copilot"]!.providerConfig),
          fetch: async (input, init) => {
            const url = String(input);
            calls.push({ url, authorization: new Headers(init?.headers).get("authorization") });
            if (calls.length === 1) {
              firstStarted.resolve();
              await firstResponse.promise;
            }
            return Response.json({ data: [{ id: url === "https://api.githubcopilot.com/models" ? "account-a-model" : "account-b-model" }] });
          },
        },
      },
    };
    try {
      clearModelCache();
      clearGatherRoutedModelsInflight();
      await saveCredential("github-copilot", {
        accountId: "account-a", access: "fixture-account-a", refresh: "fixture-refresh-a",
        expires: Date.now() + 3_600_000, apiBaseUrl: "https://api.githubcopilot.com",
      });
      const provider = config.providers["github-copilot"]!;
      const captureA = captureProviderGather("github-copilot", provider, { kind: "refreshing" });
      const devUrlA = buildModelsRequest(provider, undefined, "github-copilot").url;
      pending.push(gatherRoutedModels(config));
      await firstStarted.promise;

      await saveCredential("github-copilot", {
        accountId: "account-b", access: "fixture-account-b", refresh: "fixture-refresh-b",
        expires: Date.now() + 3_600_000, apiBaseUrl: "https://api.business.githubcopilot.com",
      });
      const captureB = captureProviderGather("github-copilot", provider, { kind: "refreshing" });
      const devUrlB = buildModelsRequest(provider, undefined, "github-copilot").url;
      pending.push(gatherRoutedModels(config));
      await Bun.sleep(20);
      firstResponse.resolve();
      const [first, second] = await Promise.all(pending);

      expect(calls).toEqual([
        { url: "https://api.githubcopilot.com/models", authorization: "Bearer fixture-account-a" },
        { url: "https://api.business.githubcopilot.com/models", authorization: "Bearer fixture-account-b" },
      ]);
      expect(first!.map(model => model.id)).toEqual(["account-a-model"]);
      expect(second!.map(model => model.id)).toEqual(["account-b-model"]);
      expect(captureA.request.url).toBe(devUrlA);
      expect(captureA.policy.finalUrl).toBe(devUrlA);
      expect(captureB.request.url).toBe(devUrlB);
      expect(captureB.policy.finalUrl).toBe(devUrlB);
    } finally {
      firstResponse.resolve();
      await Promise.allSettled(pending);
      clearGatherRoutedModelsInflight();
      clearModelCache();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      removeTreeWithRetry(root);
    }
  });

  /**
   * The general form of the same defect, found after credentials were fixed.
   *
   * `providerCatalogFingerprint` is an allow-list, so every provider field it
   * does not name was treated as equivalence. Credentials leaked a flight until
   * `authIdentity` landed; `reasoningEfforts` leaked one after that, and it
   * changes catalog rows. Enumerating fields cannot converge — the next field
   * added to a provider row inherits the defect — so the join now compares the
   * whole admitted provider graph.
   *
   * This test uses `reasoningEfforts` because that is what the verifier
   * reproduced against real routes, but it is really a test of the general rule:
   * dropping `providerGraphIdentity` from the comparison turns it red.
   */
  test("a provider field outside the legacy fingerprint cannot join another admission's flight", async () => {
    clearModelCache("together");
    clearGatherRoutedModelsInflight();

    const firstResponse = deferred();
    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount += 1;
      if (fetchCount === 1) await firstResponse.promise;
      return Response.json({ data: [{ id: `model-${fetchCount}` }] });
    }) as typeof fetch;

    const withEfforts = (efforts: readonly string[]): OcxConfig => {
      const config = togetherConfig();
      (config.providers.together as Record<string, unknown>).reasoningEfforts = [...efforts];
      return config;
    };

    try {
      const first = gatherRoutedModels(withEfforts(["low"]));
      await Bun.sleep(20);
      expect(fetchCount).toBe(1);

      // Same provider, same endpoint, same credential, same discovery policy —
      // only a field the legacy fingerprint never listed has moved.
      const second = gatherRoutedModels(withEfforts(["low", "high"]));
      await Bun.sleep(20);
      expect(fetchCount).toBe(2);

      firstResponse.resolve();
      await Promise.all([first, second]);
    } finally {
      clearGatherRoutedModelsInflight();
      clearModelCache("together");
    }
  });

  test("different combo retention sets cannot join another admission's flight (OCX-111)", async () => {
    // retainConfiguredModelIds is part of providerGraphIdentity. Concurrent gathers that
    // share providers but differ in combo targets must not coalesce onto the wrong retain set.
    clearModelCache("or-flight");
    clearGatherRoutedModelsInflight();

    const firstResponse = deferred();
    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount += 1;
      if (fetchCount === 1) await firstResponse.promise;
      return Response.json({ data: [{ id: "or-flight/other-model" }] });
    }) as typeof fetch;

    const provider = {
      adapter: "openai-chat" as const,
      baseUrl: "https://or-flight.example.test/v1",
      authMode: "key" as const,
      apiKey: "sk-flight",
      liveModels: true as const,
      models: ["openai/gpt-5.6-luna"],
      modelContextWindows: { "openai/gpt-5.6-luna": 200_000 },
    };
    const withoutCombo = withStubbedProviderFetch({
      port: 10100,
      defaultProvider: "or-flight",
      modelCacheTtlMs: 0,
      providers: { "or-flight": provider },
    });
    const withCombo = withStubbedProviderFetch({
      port: 10100,
      defaultProvider: "or-flight",
      modelCacheTtlMs: 0,
      providers: { "or-flight": provider },
      combos: {
        failover: {
          strategy: "failover",
          stickyLimit: 1,
          defaultEffort: "medium",
          alias: null,
          nativeAlias: false,
          displayName: null,
          targets: [
            { provider: "or-flight", model: "openai/gpt-5.6-luna", weight: 1 },
            { provider: "or-flight", model: "or-flight/other-model", weight: 1 },
          ],
        },
      },
    });

    try {
      const first = gatherRoutedModels(withoutCombo);
      await Bun.sleep(20);
      expect(fetchCount).toBe(1);

      const second = gatherRoutedModels(withCombo);
      await Bun.sleep(20);
      expect(fetchCount).toBe(2);

      firstResponse.resolve();
      const [noComboRows, comboRows] = await Promise.all([first, second]);
      expect(noComboRows.some(r => r.provider === "or-flight" && r.id === "openai/gpt-5.6-luna")).toBe(false);
      expect(comboRows.some(r => r.provider === "or-flight" && r.id === "openai/gpt-5.6-luna")).toBe(true);
    } finally {
      clearGatherRoutedModelsInflight();
      clearModelCache("or-flight");
    }
  });
});


test("overlapping gathers with different explicit capability declarations stay isolated", async () => {
  clearModelCache("together");
  clearGatherRoutedModelsInflight();
  const arrived = [deferred(), deferred()];
  const release = deferred();
  let count = 0;
  globalThis.fetch = (async () => {
    const index = count++;
    arrived[index]?.resolve();
    await release.promise;
    return Response.json({ data: [{ id: `cap-model-${index}` }] });
  }) as typeof fetch;
  const a = togetherConfig();
  const b = togetherConfig();
  a.providers.together!.modelCapabilities = { model: { contextTier: "default" } };
  b.providers.together!.modelCapabilities = { model: { contextTier: "long_context" } };
  const first = gatherRoutedModels(a);
  let second: ReturnType<typeof gatherRoutedModels> | undefined;
  try {
    await arrived[0]!.promise;
    second = gatherRoutedModels(b);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([arrived[1]!.promise, new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error("second capability gather joined the first flight")), 10_000);
      })]);
    } finally {
      if (timeout !== undefined) clearTimeout(timeout);
    }
    expect(count).toBe(2);
    release.resolve();
    const [firstRows, secondRows] = await Promise.all([first, second]);
    expect(firstRows.some(row => row.id === "cap-model-0")).toBe(true);
    expect(secondRows.some(row => row.id === "cap-model-1")).toBe(true);
  } finally {
    release.resolve();
    await Promise.allSettled([first, ...(second ? [second] : [])]);
  }
}, 20_000);

function openAiApiCatalogConfig(overrides: Record<string, unknown> = {}): OcxConfig {
  return {
    port: 10100,
    defaultProvider: "openai-apikey",
    providers: {
      "openai-apikey": {
        adapter: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-test",
        ...overrides,
      },
    },
  };
}


describe("OpenAI API trusted catalog augmentation", () => {
  const exactIds = [
    "gpt-5.5", "gpt-5.6", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna",
    "gpt-5.6-sol-pro", "gpt-5.6-terra-pro", "gpt-5.6-luna-pro",
    "daybreak-red-latest", "daybreak-blue-latest",
    "gpt-6-astra", "gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-sol", "gpt-6-luna",
  ];

  test("rebuilds known rows from the registry and keeps live models it does not list", () => {
    const rows = augmentRoutedModelsWithRegistryOpenAiApiRows([
      { provider: "openai-apikey", id: "gpt-5.6-sol", contextWindow: 1, maxInputTokens: 1, inputModalities: ["text"], reasoningEfforts: ["low"], owned_by: "live" },
      { provider: "openai-apikey", id: "gpt-future", contextWindow: 32_768 },
      { provider: "openai", id: "gpt-5.6-sol", contextWindow: 372_000 },
    ], openAiApiCatalogConfig());

    expect(rows.filter(row => row.provider === "openai-apikey").map(row => row.id)).toEqual([...exactIds, "gpt-future"]);
    expect(rows.find(row => row.id === "gpt-future")?.contextWindow).toBe(32_768);
    expect(rows.find(row => row.provider === "openai-apikey" && row.id === "gpt-5.6-sol")).toMatchObject({
      contextWindow: 1_050_000,
      maxInputTokens: 922_000,
      maxOutputTokens: 128_000,
      inputModalities: ["text", "image"],
      reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    });
    expect(rows.find(row => row.provider === "openai" && row.id === "gpt-5.6-sol")?.contextWindow).toBe(372_000);
  });

});
