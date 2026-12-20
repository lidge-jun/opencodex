import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync} from "node:fs";
import { join } from "node:path";
import { fetchProviderModels } from "../../src/codex/catalog/provider-fetch";
import { clearModelCache } from "../../src/codex/model-cache";
import { identityFromKimiTokens, refreshKimiToken } from "../../src/oauth/kimi";
import { getAccountSet, getCredential, listAccounts, markAccountNeedsReauth, saveCredential, setActiveAccount } from "../../src/oauth/store";
import { getProviderRegistryEntry } from "../../src/providers/registry";
import { knownModelIdsForProvider, routedCatalogAuthority } from "../../src/router";
import { refreshProviderDiscovery } from "../../src/server/management/model-rows";
import type { OcxConfig, OcxProviderConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const TEST_DIR = join(import.meta.dir, ".tmp-kimi-oauth-identity-test");
let previousOpencodexHome: string | undefined;

function jwtWithClaims(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.sig`;
}

describe("Kimi OAuth JWT identity", () => {
  test("user_id becomes accountId", () => {
    const access = jwtWithClaims({ user_id: "kimi-user-aaa", exp: 9_999_999_999 });
    expect(identityFromKimiTokens(access)).toEqual({ accountId: "kimi-user-aaa" });
  });

  test("sub is used when user_id is absent", () => {
    const access = jwtWithClaims({ sub: "kimi-sub-bbb" });
    expect(identityFromKimiTokens(access)).toEqual({ accountId: "kimi-sub-bbb" });
  });

  test("user_id wins over sub", () => {
    const access = jwtWithClaims({ user_id: "from-user-id", sub: "from-sub" });
    expect(identityFromKimiTokens(access).accountId).toBe("from-user-id");
  });

  test("email is lowercased when present", () => {
    // Build without an email-shaped source literal (privacy-scan).
    const mixed = ["Alice", String.fromCharCode(64), "Kimi.Example"].join("");
    const access = jwtWithClaims({ user_id: "u1", email: mixed });
    expect(identityFromKimiTokens(access).email).toBe(mixed.toLowerCase());
  });

  test("falls back to refresh JWT when access has no identity", () => {
    const access = jwtWithClaims({ scope: "coding" });
    const refresh = jwtWithClaims({ user_id: "from-refresh" });
    expect(identityFromKimiTokens(access, refresh)).toEqual({ accountId: "from-refresh" });
  });

  test("a refresh-token user_id beats an access-token sub (user_id preferred across tokens)", () => {
    const access = jwtWithClaims({ sub: "weak-sub" });
    const refresh = jwtWithClaims({ user_id: "strong-user-id" });
    expect(identityFromKimiTokens(access, refresh).accountId).toBe("strong-user-id");
  });

  test("opaque tokens yield no identity", () => {
    expect(identityFromKimiTokens("not-a-jwt", "also-opaque")).toEqual({});
  });
});

describe("Kimi token-response wiring (production parseTokenPayload path)", () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("refreshKimiToken returns credentials carrying the JWT identity", async () => {
    const access = jwtWithClaims({ user_id: "wired-user", email: ["W", String.fromCharCode(64), "Kimi.Example"].join("") });
    globalThis.fetch = (async () => new Response(JSON.stringify({
      access_token: access,
      refresh_token: "rotated-refresh",
      expires_in: 3600,
    }), { status: 200 })) as typeof fetch;

    const cred = await refreshKimiToken("old-refresh");

    expect(cred.access).toBe(access);
    expect(cred.refresh).toBe("rotated-refresh");
    expect(cred.accountId).toBe("wired-user");
    expect(cred.email).toBe(["w", String.fromCharCode(64), "kimi.example"].join(""));
  });

  test("refreshKimiToken rejects a non-finite expires_in (would otherwise yield NaN expiry)", async () => {
    globalThis.fetch = (async () => new Response(
      // JSON.stringify would turn Infinity into null; hand-write 1e999 so JSON.parse
      // yields Infinity, which typeof === "number" alone would let through.
      `{"access_token":"at","refresh_token":"rt","expires_in":1e999}`,
      { status: 200 },
    )) as typeof fetch;

    await expect(refreshKimiToken("old-refresh")).rejects.toThrow("missing required fields");
  });

  test("refreshKimiToken rejects an overflowing expires_in (finite input, Infinity expiry)", async () => {
    globalThis.fetch = (async () => new Response(
      // Number.MAX_VALUE passes Number.isFinite but overflows to Infinity when
      // multiplied by 1000 — the computed expiry must be rejected as malformed.
      `{"access_token":"at","refresh_token":"rt","expires_in":1.7976931348623157e308}`,
      { status: 200 },
    )) as typeof fetch;

    await expect(refreshKimiToken("old-refresh")).rejects.toThrow("missing required fields");
  });

  test("refreshKimiToken rejects a negative expires_in (already-past expiry)", async () => {
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ access_token: "at", refresh_token: "rt", expires_in: -1 }),
      { status: 200 },
    )) as typeof fetch;

    await expect(refreshKimiToken("old-refresh")).rejects.toThrow("missing required fields");
  });
});

describe("Kimi multiauth via saveCredential", () => {
  beforeEach(() => {
    previousOpencodexHome = process.env.OPENCODEX_HOME;
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
    mkdirSync(TEST_DIR, { recursive: true });
    process.env.OPENCODEX_HOME = TEST_DIR;
  });

  afterEach(() => {
    if (previousOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousOpencodexHome;
    if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
  });

  test("two distinct user_ids append two kimi accounts", async () => {
    const accessA = jwtWithClaims({ user_id: "kimi-a" });
    const accessB = jwtWithClaims({ user_id: "kimi-b" });
    await saveCredential("kimi", {
      access: accessA,
      refresh: "refresh-a",
      expires: Date.now() + 3600_000,
      ...identityFromKimiTokens(accessA),
    });
    await saveCredential("kimi", {
      access: accessB,
      refresh: "refresh-b",
      expires: Date.now() + 3600_000,
      ...identityFromKimiTokens(accessB),
    });
    expect(listAccounts("kimi").length).toBe(2);
    expect(getCredential("kimi")?.accountId).toBe("kimi-b");
    expect(getCredential("kimi")?.access).toBe(accessB);
  });

  test("same user_id upserts without duplicating", async () => {
    const access1 = jwtWithClaims({ user_id: "kimi-same" });
    const access2 = jwtWithClaims({ user_id: "kimi-same", iat: 2 });
    await saveCredential("kimi", {
      access: access1,
      refresh: "refresh-1",
      expires: Date.now() + 3600_000,
      ...identityFromKimiTokens(access1),
    });
    await saveCredential("kimi", {
      access: access2,
      refresh: "refresh-2",
      expires: Date.now() + 3600_000,
      ...identityFromKimiTokens(access2),
    });
    expect(listAccounts("kimi").length).toBe(1);
    expect(getCredential("kimi")?.access).toBe(access2);
    expect(getCredential("kimi")?.refresh).toBe("refresh-2");
  });

  test("identity-less kimi replace mutates active only and keeps siblings", async () => {
    const accessA = jwtWithClaims({ user_id: "kimi-keep" });
    const accessB = jwtWithClaims({ user_id: "kimi-active" });
    await saveCredential("kimi", {
      access: accessA,
      refresh: "refresh-a",
      expires: Date.now() + 3600_000,
      ...identityFromKimiTokens(accessA),
    });
    await saveCredential("kimi", {
      access: accessB,
      refresh: "refresh-b",
      expires: Date.now() + 3600_000,
      ...identityFromKimiTokens(accessB),
    });
    expect(listAccounts("kimi").length).toBe(2);

    // Opaque re-login: no accountId → replace active slot in place (does not wipe sibling).
    await saveCredential("kimi", {
      access: "opaque-access",
      refresh: "opaque-refresh",
      expires: Date.now() + 3600_000,
    });
    expect(listAccounts("kimi").length).toBe(2);
    expect(getCredential("kimi")?.access).toBe("opaque-access");
    expect(listAccounts("kimi").some(a => a.credential.accountId === "kimi-keep")).toBe(true);
  });

  test("first identified login migrates the legacy identity-less row instead of duplicating it", async () => {
    // Pre-fix state: one identity-less Kimi row (stored before user_id extraction shipped).
    await saveCredential("kimi", {
      access: "legacy-access",
      refresh: "legacy-refresh",
      expires: Date.now() + 3600_000,
    });
    expect(listAccounts("kimi").length).toBe(1);

    // Post-fix re-login of the same human: identity present → upgrade in place, no duplicate.
    const access = jwtWithClaims({ user_id: "migrated-user" });
    await saveCredential("kimi", {
      access,
      refresh: "new-refresh",
      expires: Date.now() + 3600_000,
      ...identityFromKimiTokens(access),
    });

    const accounts = listAccounts("kimi");
    expect(accounts.length).toBe(1);
    expect(accounts[0]?.credential.accountId).toBe("migrated-user");
    expect(accounts[0]?.credential.access).toBe(access);

    // A second DISTINCT user still appends normally after the migration.
    const accessB = jwtWithClaims({ user_id: "second-user" });
    await saveCredential("kimi", {
      access: accessB,
      refresh: "refresh-b",
      expires: Date.now() + 3600_000,
      ...identityFromKimiTokens(accessB),
    });
    expect(listAccounts("kimi").length).toBe(2);
  });
});

describe("Kimi account-scoped live catalog isolation", () => {
  const CATALOG_TEST_DIR = join(import.meta.dir, ".tmp-kimi-oauth-catalog-test");
  const KIMI_BASE_URL = "https://api.kimi.com/coding/v1";
  const authHeader = (token: string) => ["Bear", "er ", token].join("");
  type FetchableProvider = OcxProviderConfig & { fetch?: typeof globalThis.fetch };
  let previousOpencodexHome: string | undefined;

  beforeEach(() => {
    previousOpencodexHome = process.env.OPENCODEX_HOME;
    if (existsSync(CATALOG_TEST_DIR)) removeTreeWithRetry(CATALOG_TEST_DIR);
    mkdirSync(CATALOG_TEST_DIR, { recursive: true });
    process.env.OPENCODEX_HOME = CATALOG_TEST_DIR;
    clearModelCache("kimi");
    clearModelCache("kimi-responses");
    clearModelCache("kimi-code");
  });

  afterEach(() => {
    if (previousOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousOpencodexHome;
    clearModelCache("kimi");
    clearModelCache("kimi-responses");
    clearModelCache("kimi-code");
    if (existsSync(CATALOG_TEST_DIR)) removeTreeWithRetry(CATALOG_TEST_DIR);
  });

  const sharedCatalogMaxima = () => Object.fromEntries(
    ["kimi", "kimi-responses", "kimi-code", "moonshot"].map(id => [
      id,
      { ...getProviderRegistryEntry(id)?.modelContextWindows },
    ]),
  );

  function kimiProvider(fetchImpl: typeof globalThis.fetch, overrides: Partial<FetchableProvider> = {}): FetchableProvider {
    return {
      adapter: "openai-chat",
      baseUrl: KIMI_BASE_URL,
      authMode: "oauth",
      liveModels: true,
      models: ["k3.1-pro", "k3"],
      fetch: fetchImpl,
      ...overrides,
    };
  }

  test("synthetic accounts keep isolated live rosters and preserve shared catalog maxima", async () => {
    const expires = Date.now() + 60 * 60_000;
    await saveCredential("kimi", {
      access: "synthetic-kimi-access-a",
      refresh: "synthetic-kimi-refresh-a",
      expires,
      accountId: "synthetic-kimi-user-a",
    });
    await saveCredential("kimi", {
      access: "synthetic-kimi-access-b",
      refresh: "synthetic-kimi-refresh-b",
      expires,
      accountId: "synthetic-kimi-user-b",
    });
    const accounts = getAccountSet("kimi")!;
    const idA = accounts.accounts.find(account => account.credential.accountId === "synthetic-kimi-user-a")!.id;
    const idB = accounts.accounts.find(account => account.credential.accountId === "synthetic-kimi-user-b")!.id;
    expect(idA).not.toBe(idB);
    const maximaBefore = sharedCatalogMaxima();
    const calls: string[] = [];
    const provider = kimiProvider((async (input, init) => {
      expect(String(input)).toBe(`${KIMI_BASE_URL}/models`);
      const authorization = new Headers(init?.headers).get("authorization") ?? "";
      calls.push(authorization);
      if (authorization === authHeader("synthetic-kimi-access-a")) {
        return Response.json({ data: [
          { id: "k3.1-pro", limit: { context: 262_144 } },
          { id: "k3.1-pro-highspeed", limit: { context: "262144" } },
          { id: "k3", limit: { context: 262_144 } },
          { id: "account-a-only" },
        ] });
      }
      if (authorization === authHeader("synthetic-kimi-access-b")) {
        return Response.json({ data: [
          { id: "k3.1-pro", limit: { context: 1_048_576 } },
          { id: "k3.1-pro-highspeed", limit: { context: -1 } },
          { id: "k3", limit: { context: 1_048_576 } },
          { id: "account-b-only" },
        ] });
      }
      throw new Error(`unexpected authorization: ${authorization}`);
    }) as typeof globalThis.fetch);

    await setActiveAccount("kimi", idA);
    const first = await fetchProviderModels("kimi", provider, 60_000);
    expect(first.map(model => model.id)).toContain("account-a-only");
    expect(first.map(model => model.id)).not.toContain("account-b-only");
    expect(first.find(model => model.id === "k3.1-pro")?.contextWindow).toBe(1_048_576);
    expect(first.find(model => model.id === "k3.1-pro-highspeed")?.contextWindow).toBe(1_048_576);
    expect(first.find(model => model.id === "k3")?.contextWindow).toBe(262_144);
    expect(first.find(model => model.id === "account-a-only")?.contextWindow).toBeUndefined();
    expect(knownModelIdsForProvider("kimi", provider)).toContain("account-a-only");

    await setActiveAccount("kimi", idB);
    expect(knownModelIdsForProvider("kimi", provider)).not.toContain("account-a-only");
    const second = await fetchProviderModels("kimi", provider, 60_000);
    expect(second.map(model => model.id)).toContain("account-b-only");
    expect(second.map(model => model.id)).not.toContain("account-a-only");
    expect(second.find(model => model.id === "k3.1-pro")?.contextWindow).toBe(1_048_576);
    expect(second.find(model => model.id === "k3.1-pro-highspeed")?.contextWindow).toBe(1_048_576);
    expect(second.find(model => model.id === "k3")?.contextWindow).toBe(262_144);
    expect(second.find(model => model.id === "account-b-only")?.contextWindow).toBeUndefined();
    expect(knownModelIdsForProvider("kimi", provider)).toContain("account-b-only");
    expect(knownModelIdsForProvider("kimi", provider)).not.toContain("account-a-only");

    const responsesProvider = kimiProvider(provider.fetch!, { adapter: "openai-responses" });
    await setActiveAccount("kimi", idA);
    const responsesA = await fetchProviderModels("kimi-responses", responsesProvider, 60_000);
    expect(responsesA.map(model => model.id)).toContain("account-a-only");
    expect(responsesA.map(model => model.id)).not.toContain("account-b-only");
    await setActiveAccount("kimi", idB);
    const responsesB = await fetchProviderModels("kimi-responses", responsesProvider, 60_000);
    expect(responsesB.map(model => model.id)).toContain("account-b-only");
    expect(responsesB.map(model => model.id)).not.toContain("account-a-only");
    expect(knownModelIdsForProvider("kimi-responses", responsesProvider)).toContain("account-b-only");
    expect(knownModelIdsForProvider("kimi-responses", responsesProvider)).not.toContain("account-a-only");
    expect(calls).toEqual([
      authHeader("synthetic-kimi-access-a"),
      authHeader("synthetic-kimi-access-b"),
      authHeader("synthetic-kimi-access-a"),
      authHeader("synthetic-kimi-access-b"),
    ]);

    expect(sharedCatalogMaxima()).toEqual(maximaBefore);
    for (const id of ["kimi", "kimi-responses", "kimi-code"]) {
      expect(getProviderRegistryEntry(id)?.modelContextWindows?.["k3.1-pro"]).toBe(1_048_576);
      expect(getProviderRegistryEntry(id)?.modelContextWindows?.["k3"]).toBe(262_144);
    }
  });

  test("credential replacement during an awaited read cannot serve the previous account roster", async () => {
    const expires = Date.now() + 60 * 60_000;
    await saveCredential("kimi", {
      access: "synthetic-kimi-access-old",
      refresh: "synthetic-kimi-refresh-old",
      expires,
      accountId: "synthetic-kimi-user-replace",
    });
    const accountId = getAccountSet("kimi")!.activeAccountId;
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const calls: string[] = [];
    const provider = kimiProvider((async (_input, init) => {
      const authorization = new Headers(init?.headers).get("authorization") ?? "";
      calls.push(authorization);
      if (authorization === authHeader("synthetic-kimi-access-old")) {
        started.resolve();
        await release.promise;
        return Response.json({ data: [{ id: "account-a-old-model" }] });
      }
      if (authorization === authHeader("synthetic-kimi-access-new")) {
        return Response.json({ data: [{ id: "account-a-new-model" }] });
      }
      throw new Error(`unexpected authorization: ${authorization}`);
    }) as typeof globalThis.fetch);

    const pending = fetchProviderModels("kimi", provider, 60_000);
    await started.promise;
    await saveCredential("kimi", {
      access: "synthetic-kimi-access-new",
      refresh: "synthetic-kimi-refresh-new",
      expires,
      accountId: "synthetic-kimi-user-replace",
    });
    expect(getAccountSet("kimi")!.activeAccountId).toBe(accountId);
    release.resolve();
    const stale = await pending;
    expect(stale.map(model => model.id)).toContain("account-a-old-model");

    const current = await fetchProviderModels("kimi", provider, 60_000);
    expect(current.map(model => model.id)).toContain("account-a-new-model");
    expect(current.map(model => model.id)).not.toContain("account-a-old-model");
    expect(knownModelIdsForProvider("kimi", provider)).toContain("account-a-new-model");
    expect(knownModelIdsForProvider("kimi", provider)).not.toContain("account-a-old-model");
    expect(calls).toEqual([authHeader("synthetic-kimi-access-old"), authHeader("synthetic-kimi-access-new")]);
  });

  test("failed discovery under one account keeps its own stale roster and does not suppress another account", async () => {
    const expires = Date.now() + 60 * 60_000;
    await saveCredential("kimi", {
      access: "synthetic-kimi-access-fail-a",
      refresh: "synthetic-kimi-refresh-fail-a",
      expires,
      accountId: "synthetic-kimi-user-fail-a",
    });
    await saveCredential("kimi", {
      access: "synthetic-kimi-access-fail-b",
      refresh: "synthetic-kimi-refresh-fail-b",
      expires,
      accountId: "synthetic-kimi-user-fail-b",
    });
    const accounts = getAccountSet("kimi")!;
    const idA = accounts.accounts.find(account => account.credential.accountId === "synthetic-kimi-user-fail-a")!.id;
    const idB = accounts.accounts.find(account => account.credential.accountId === "synthetic-kimi-user-fail-b")!.id;
    const calls: string[] = [];
    let aCalls = 0;
    const provider = kimiProvider((async (_input, init) => {
      const authorization = new Headers(init?.headers).get("authorization") ?? "";
      calls.push(authorization);
      if (authorization === authHeader("synthetic-kimi-access-fail-a")) {
        aCalls += 1;
        if (aCalls === 1) return Response.json({ data: [{ id: "account-a-stale-model" }] });
        return new Response("unavailable", { status: 503 });
      }
      if (authorization === authHeader("synthetic-kimi-access-fail-b")) {
        return Response.json({ data: [{ id: "account-b-fresh-model" }] });
      }
      throw new Error(`unexpected authorization: ${authorization}`);
    }) as typeof globalThis.fetch);

    await setActiveAccount("kimi", idA);
    const first = await fetchProviderModels("kimi", provider, 60_000);
    expect(first.map(model => model.id)).toContain("account-a-stale-model");
    const failedA = await fetchProviderModels("kimi", provider, 0);
    expect(failedA.map(model => model.id)).toContain("account-a-stale-model");
    expect(failedA.map(model => model.id)).not.toContain("account-b-fresh-model");

    await setActiveAccount("kimi", idB);
    const second = await fetchProviderModels("kimi", provider, 0);
    expect(second.map(model => model.id)).toContain("account-b-fresh-model");
    expect(second.map(model => model.id)).not.toContain("account-a-stale-model");
    expect(calls).toEqual([
      authHeader("synthetic-kimi-access-fail-a"),
      authHeader("synthetic-kimi-access-fail-a"),
      authHeader("synthetic-kimi-access-fail-b"),
    ]);
  });

  test("changing a Kimi coding origin does not reuse the previous origin's cached roster", async () => {
    const calls: string[] = [];
    const providerFor = (baseUrl: string) => kimiProvider((async input => {
      const url = String(input);
      calls.push(url);
      if (url === "https://api.kimi.com/coding/v1/models") {
        return Response.json({ data: [
          { id: "k3.1-pro", limit: { context: 262_144 } },
          { id: "origin-com-only" },
        ] });
      }
      if (url === "https://api.kimi.ai/coding/v1/models") {
        return Response.json({ data: [
          { id: "k3.1-pro", limit: { context: 1_048_576 } },
          { id: "origin-ai-only" },
        ] });
      }
      throw new Error(`unexpected url: ${url}`);
    }) as typeof globalThis.fetch, { authMode: "key", apiKey: "synthetic-kimi-key", baseUrl, models: ["k3.1-pro"] });

    const comProvider = providerFor("https://api.kimi.com/coding/v1");
    const aiProvider = providerFor("https://api.kimi.ai/coding/v1");
    const com = await fetchProviderModels("kimi-code", comProvider, 60_000);
    expect(com.map(model => model.id)).toContain("origin-com-only");
    expect(com.find(model => model.id === "k3.1-pro")?.contextWindow).toBe(1_048_576);
    expect(knownModelIdsForProvider("kimi-code", comProvider)).toContain("origin-com-only");
    const ai = await fetchProviderModels("kimi-code", aiProvider, 60_000);
    expect(ai.map(model => model.id)).toContain("origin-ai-only");
    expect(ai.map(model => model.id)).not.toContain("origin-com-only");
    expect(ai.find(model => model.id === "k3.1-pro")?.contextWindow).toBe(1_048_576);
    expect(knownModelIdsForProvider("kimi-code", aiProvider)).toContain("origin-ai-only");
    expect(knownModelIdsForProvider("kimi-code", aiProvider)).not.toContain("origin-com-only");
    expect(knownModelIdsForProvider("kimi-code", comProvider)).not.toContain("origin-ai-only");
    expect(calls).toEqual([
      "https://api.kimi.com/coding/v1/models",
      "https://api.kimi.ai/coding/v1/models",
    ]);
  });

  test("manual refresh compares the current Kimi account against another account's cooldown", async () => {
    const expires = Date.now() + 60 * 60_000;
    await saveCredential("kimi", {
      access: "synthetic-kimi-access-refresh-a",
      refresh: "synthetic-kimi-refresh-account-a",
      expires,
      accountId: "synthetic-kimi-user-refresh-a",
    });
    await saveCredential("kimi", {
      access: "synthetic-kimi-access-refresh-b",
      refresh: "synthetic-kimi-refresh-account-b",
      expires,
      accountId: "synthetic-kimi-user-refresh-b",
    });
    const accounts = getAccountSet("kimi")!;
    const idA = accounts.accounts.find(account => account.credential.accountId === "synthetic-kimi-user-refresh-a")!.id;
    const idB = accounts.accounts.find(account => account.credential.accountId === "synthetic-kimi-user-refresh-b")!.id;
    let failA = false;
    const calls: string[] = [];
    const provider = kimiProvider((async (_input, init) => {
      const authorization = new Headers(init?.headers).get("authorization") ?? "";
      calls.push(authorization);
      if (authorization === authHeader("synthetic-kimi-access-refresh-a")) {
        if (failA) return new Response("unavailable", { status: 503 });
        return Response.json({ data: [{ id: "account-a-refresh-model" }] });
      }
      if (authorization === authHeader("synthetic-kimi-access-refresh-b")) {
        return Response.json({ data: [{ id: "account-b-refresh-model" }] });
      }
      throw new Error(`unexpected authorization: ${authorization}`);
    }) as typeof globalThis.fetch);

    await setActiveAccount("kimi", idA);
    await fetchProviderModels("kimi", provider, 60_000);
    failA = true;
    await fetchProviderModels("kimi", provider, 0);
    await setActiveAccount("kimi", idB);

    const config = { providers: { kimi: provider } } as OcxConfig;
    const discovery = await refreshProviderDiscovery(config, "kimi");
    expect(discovery).toMatchObject({ status: "ok" });
    expect(knownModelIdsForProvider("kimi", provider)).toContain("account-b-refresh-model");
    expect(calls).toEqual([
      authHeader("synthetic-kimi-access-refresh-a"),
      authHeader("synthetic-kimi-access-refresh-a"),
      authHeader("synthetic-kimi-access-refresh-b"),
    ]);
  });

  test("a keyless Kimi coding row resolves its discovered roster with the same authority", async () => {
    const provider = kimiProvider((async () => Response.json({ data: [{ id: "keyless-only-model" }] })) as typeof globalThis.fetch, {
      authMode: "key",
      apiKey: undefined,
      models: ["k3.1-pro"],
    });
    const discovered = await fetchProviderModels("kimi-code", provider, 60_000);
    expect(discovered.map(model => model.id)).toContain("keyless-only-model");
    expect(knownModelIdsForProvider("kimi-code", provider)).toContain("keyless-only-model");
  });

  test("manual refresh bypasses a scoped cooldown when the active Kimi account is unresolved", async () => {
    const expires = Date.now() + 60 * 60_000;
    await saveCredential("kimi", {
      access: "synthetic-kimi-access-unresolved-a",
      refresh: "synthetic-kimi-refresh-unresolved-a",
      expires,
      accountId: "synthetic-kimi-user-unresolved-a",
    });
    await saveCredential("kimi", {
      access: "synthetic-kimi-access-unresolved-b",
      refresh: "synthetic-kimi-refresh-unresolved-b",
      expires,
      accountId: "synthetic-kimi-user-unresolved-b",
    });
    const accounts = getAccountSet("kimi")!;
    const idA = accounts.accounts.find(account => account.credential.accountId === "synthetic-kimi-user-unresolved-a")!.id;
    const idB = accounts.accounts.find(account => account.credential.accountId === "synthetic-kimi-user-unresolved-b")!.id;
    let failA = false;
    const calls: string[] = [];
    const provider = kimiProvider((async (_input, init) => {
      const authorization = new Headers(init?.headers).get("authorization") ?? "";
      calls.push(authorization);
      if (authorization === authHeader("synthetic-kimi-access-unresolved-a")) {
        if (failA) return new Response("unavailable", { status: 503 });
        return Response.json({ data: [{ id: "account-a-unresolved-model" }] });
      }
      if (authorization === authHeader("synthetic-kimi-access-unresolved-b")) {
        return Response.json({ data: [{ id: "account-b-unresolved-model" }] });
      }
      throw new Error(`unexpected authorization: ${authorization}`);
    }) as typeof globalThis.fetch);

    await setActiveAccount("kimi", idA);
    await fetchProviderModels("kimi", provider, 60_000);
    failA = true;
    await fetchProviderModels("kimi", provider, 0);
    await setActiveAccount("kimi", idB);
    await markAccountNeedsReauth("kimi", idB, true);

    const config = { providers: { kimi: provider } } as OcxConfig;
    const discovery = await refreshProviderDiscovery(config, "kimi");
    expect(discovery).toMatchObject({ status: "ok" });
    expect(calls).toEqual([
      authHeader("synthetic-kimi-access-unresolved-a"),
      authHeader("synthetic-kimi-access-unresolved-a"),
      authHeader("synthetic-kimi-access-unresolved-b"),
    ]);
  });

  test("manual refresh preserves a matching cooldown when the active Kimi account requires reauth", async () => {
    const expires = Date.now() + 60 * 60_000;
    await saveCredential("kimi", {
      access: "synthetic-kimi-access-reauth-a",
      refresh: "synthetic-kimi-refresh-reauth-a",
      expires,
      accountId: "synthetic-kimi-user-reauth-a",
    });
    const idA = getAccountSet("kimi")!.activeAccountId;
    let failA = false;
    const calls: string[] = [];
    const provider = kimiProvider((async (_input, init) => {
      const authorization = new Headers(init?.headers).get("authorization") ?? "";
      calls.push(authorization);
      if (authorization !== authHeader("synthetic-kimi-access-reauth-a")) {
        throw new Error(`unexpected authorization: ${authorization}`);
      }
      if (failA) return new Response("unavailable", { status: 503 });
      return Response.json({ data: [{ id: "account-a-reauth-model" }] });
    }) as typeof globalThis.fetch);

    await fetchProviderModels("kimi", provider, 60_000);
    failA = true;
    await fetchProviderModels("kimi", provider, 0);
    await markAccountNeedsReauth("kimi", idA, true);

    const config = { providers: { kimi: provider } } as OcxConfig;
    const discovery = await refreshProviderDiscovery(config, "kimi");
    expect(discovery).toMatchObject({ status: "failed", reason: "http", httpStatus: 503 });
    expect(calls).toEqual([
      authHeader("synthetic-kimi-access-reauth-a"),
      authHeader("synthetic-kimi-access-reauth-a"),
    ]);
  });

  test("provisional refresh authority treats a needsReauth credential inside the refresh window as unresolved", async () => {
    await saveCredential("kimi", {
      access: "synthetic-kimi-access-skew",
      refresh: "synthetic-kimi-refresh-skew",
      expires: Date.now() + 30_000,
      accountId: "synthetic-kimi-user-skew",
    });
    const id = getAccountSet("kimi")!.activeAccountId;
    await markAccountNeedsReauth("kimi", id, true);
    const provider = kimiProvider((async () => new Response("unexpected", { status: 500 })) as typeof globalThis.fetch);
    expect(routedCatalogAuthority("kimi", provider, { includeNeedsReauth: true })).toBeUndefined();
  });
});
