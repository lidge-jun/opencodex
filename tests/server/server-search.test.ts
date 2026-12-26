/**
 * /v1/alpha/search relay: codex-rs's built-in web search client POSTs this path against the
 * injected base_url, so the proxy must relay it to the ChatGPT forward provider instead of the
 * /v1/* JSON-404 guard. When no forward provider exists, a named web-search sidecar can still
 * answer; that fallback must not run while a forward candidate is configured, and must not
 * spend a different paid backend than the one the operator named.
 */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodeMessage, encodeString } from "../../src/adapters/devin/cloud-direct/wire";
import { clearComboSelectionState } from "../../src/combos";
import { MAIN_CODEX_ACCOUNT_ID } from "../../src/codex/account-id";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearAccountNeedsReauth, clearAccountQuota } from "../../src/codex/auth-api";
import { setCodexAccountPaused } from "../../src/codex/account-pause";
import {
  CODEX_QUOTA_PROBE_INTERVAL_MS,
  canAcquireCodexQuotaProbeLease,
  clearCodexUpstreamHealth,
  clearThreadAccountMap,
  getCodexUpstreamHealth,
  recordCodexUpstreamOutcome,
} from "../../src/codex/routing";
import { forgetRuntimeActiveCodexAccount } from "../../src/codex/routing/active-account";
import { loadConfig, saveConfig } from "../../src/config";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { saveCredential } from "../../src/oauth/store";
import { routeModel } from "../../src/router";
import type { RequestLogContext } from "../../src/server/request-log";
import { startServer } from "../../src/server";
import { clearRequestLogsForTests, getRequestLogEntries, hydrateRequestLogsFromDisk } from "../../src/server/request-log";
import { handleSearch, SEARCH_RESPONSE_MAX_BYTES } from "../../src/server/search";
import type { OcxConfig } from "../../src/types";
import { fakeChatGptJwt } from "../helpers/fake-chatgpt-jwt";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { SERVER_BUDGET_MS } from "../helpers/test-budget";

setDefaultTimeout(SERVER_BUDGET_MS);

const previousApiToken = process.env.OPENCODEX_API_AUTH_TOKEN;
const previousOpencodexHome = process.env.OPENCODEX_HOME;
const originalFetch = globalThis.fetch;
const TEST_DIR = join(import.meta.dir, ".tmp-server-search-test");
let isolatedCodexHome: IsolatedCodexHome | null = null;
const DIRECT_CHATGPT_TOKEN = fakeChatGptJwt({ chatgpt_account_id: "acct-123" });

beforeEach(() => {
  if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
  mkdirSync(TEST_DIR, { recursive: true });
  process.env.OPENCODEX_HOME = TEST_DIR;
  delete process.env.OPENCODEX_API_AUTH_TOKEN;
  isolatedCodexHome = installIsolatedCodexHome("ocx-server-search-codex-");
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  clearAccountNeedsReauth("pool-a");
  clearAccountNeedsReauth("pool-b");
  clearAccountQuota();
  clearRequestLogsForTests();
  globalThis.fetch = originalFetch;
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  if (previousApiToken === undefined) delete process.env.OPENCODEX_API_AUTH_TOKEN;
  else process.env.OPENCODEX_API_AUTH_TOKEN = previousApiToken;
  if (previousOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousOpencodexHome;
  isolatedCodexHome?.restore();
  isolatedCodexHome = null;
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  clearAccountNeedsReauth("pool-a");
  clearAccountNeedsReauth("pool-b");
  clearAccountQuota();
  clearRequestLogsForTests();
  // Credential writes start a Windows icacls harden of the home; it holds the directory open
  // until it exits, so removing the home first answers EPERM on every later case.
  await flushConfigDirHardeningForTests();
  if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
});

interface CapturedRequest {
  path: string;
  headers: Headers;
  body: unknown;
}

function fakeSearchUpstream(captured: CapturedRequest[], status = 200, payload?: unknown) {
  const upstream = Bun.serve({
    port: 0,
    async fetch(req) {
      captured.push({
        path: new URL(req.url).pathname,
        headers: req.headers,
        body: await req.json(),
      });
      return Response.json(
        payload ?? { encrypted_output: "ciphertext", output: "search result" },
        { status },
      );
    },
  });
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(requestUrl);
    const prefix = "/backend-api/codex";
    if (url.hostname === "chatgpt.com" && url.pathname.startsWith(prefix)) {
      const target = new URL(`${url.pathname.slice(prefix.length)}${url.search}`, upstream.url);
      return originalFetch(target, init);
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  return upstream;
}

interface CapturedExaRequest {
  url: string;
  headers: Headers;
  body: unknown;
}

function fakeExaUpstream(
  captured: CapturedExaRequest[],
  status = 200,
  payload?: unknown,
): void {
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(requestUrl);
    if (url.hostname === "api.exa.ai") {
      captured.push({
        url: requestUrl,
        headers: new Headers(init?.headers),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      });
      return Promise.resolve(Response.json(
        payload ?? {
          results: [{
            title: "OpenAI news",
            url: "https://openai.com/news",
            text: "Latest OpenAI news.",
          }],
        },
        { status },
      ));
    }
    return originalFetch(input, init);
  }) as typeof fetch;
}

function routedConfig(overrides: Partial<OcxConfig> = {}): OcxConfig {
  return {
    port: 0,
    defaultProvider: "groq",
    openaiProviderTierVersion: 2,
    providers: {
      groq: { adapter: "openai-chat", baseUrl: "https://api.groq.example/v1", apiKey: "gsk-x" },
    },
    ...overrides,
  } as OcxConfig;
}

function alphaSearchRequest(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("http://127.0.0.1/v1/alpha/search", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function forwardConfig(_baseUrl = ""): OcxConfig {
  return {
    port: 0,
    defaultProvider: "openai",
    openaiProviderTierVersion: 2,
    providers: {
      openai: {
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
        codexAccountMode: "direct",
      },
    },
  } as OcxConfig;
}

function exactSearchConfig(): OcxConfig {
  return {
    ...forwardConfig(),
    providers: {
      openai: {
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
        // Exercise the exact-account override of global Direct mode.
        codexAccountMode: "direct",
      },
    },
    codexAccounts: [
      { id: "main", email: "main@example.test", isMain: true },
      { id: "pool-a", email: "private-a@example.test", isMain: false, chatgptAccountId: "acct-pool-a" },
      { id: "pool-b", email: "private-b@example.test", isMain: false, chatgptAccountId: "acct-pool-b" },
    ],
    activeCodexAccountId: "pool-b",
    codexAccountNamespaces: { side: "pool-a" },
  } as OcxConfig;
}

function saveExactSearchCredentials(): void {
  saveCodexAccountCredential("pool-a", {
    accessToken: "pool-a-token",
    refreshToken: "pool-a-refresh",
    expiresAt: Date.now() + 3_600_000,
    chatgptAccountId: "acct-pool-a",
  });
  saveCodexAccountCredential("pool-b", {
    accessToken: "pool-b-token",
    refreshToken: "pool-b-refresh",
    expiresAt: Date.now() + 3_600_000,
    chatgptAccountId: "acct-pool-b",
  });
}

test("POST /v1/alpha/search relays to the ChatGPT forward provider with forwarded auth", async () => {
  const captured: CapturedRequest[] = [];
  const upstream = fakeSearchUpstream(captured);
  saveConfig(forwardConfig(upstream.url.toString().replace(/\/$/, "")));

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/alpha/search", server.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}`,
        "chatgpt-account-id": "acct-123",
      },
      body: JSON.stringify({
        id: "search-session",
        model: "gpt-test",
        commands: { search_query: [{ q: "OpenAI news" }] },
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ encrypted_output: "ciphertext", output: "search result" });

    expect(captured).toHaveLength(1);
    expect(captured[0].path).toBe("/alpha/search");
    expect(captured[0].headers.get("authorization")).toBe(`Bearer ${DIRECT_CHATGPT_TOKEN}`);
    expect(captured[0].headers.get("chatgpt-account-id")).toBe("acct-123");
    expect(captured[0].body).toMatchObject({ id: "search-session", model: "gpt-test" });

    const expected = { requestKind: "alpha_search", model: "gpt-test", provider: "openai", status: 200, usageStatus: "unreported" };
    const live = getRequestLogEntries().at(-1);
    expect(live).toMatchObject(expected);
    expect(live?.usage).toBeUndefined();
    expect(live?.totalTokens).toBeUndefined();
    expect(JSON.stringify(live)).not.toContain("OpenAI news");
    clearRequestLogsForTests();
    expect(hydrateRequestLogsFromDisk()).toBe(1);
    expect(getRequestLogEntries()[0]).toMatchObject(expected);
    expect(getRequestLogEntries()[0]?.totalTokens).toBeUndefined();
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});

test("a Responses turn with a search tool cannot opt into the standalone search marker", async () => {
  const upstream = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: () => Response.json({
      id: "resp_fixture", object: "response", status: "completed", model: "gpt-test",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
      usage: { input_tokens: 7, output_tokens: 1, total_tokens: 8 },
    }),
  });
  saveConfig({
    port: 0, defaultProvider: "local",
    providers: {
      local: {
        adapter: "openai-responses", baseUrl: new URL("v1", upstream.url).href, allowPrivateNetwork: true,
        apiKey: "fixture", models: ["gpt-test"], liveModels: false,
      },
    },
  } as OcxConfig);
  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/responses", server.url), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "local/gpt-test", input: "hello", stream: false, tools: [{ type: "web_search" }], requestKind: "alpha_search",
      }),
    });
    await response.text();
    expect(response.status).toBe(200);
    const expected = { provider: "local", usageStatus: "reported", totalTokens: 8 };
    const live = getRequestLogEntries().at(-1);
    expect(live).toMatchObject(expected);
    expect(live).not.toHaveProperty("requestKind");
    clearRequestLogsForTests();
    expect(hydrateRequestLogsFromDisk()).toBe(1);
    expect(getRequestLogEntries()[0]).toMatchObject(expected);
    expect(getRequestLogEntries()[0]).not.toHaveProperty("requestKind");
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});

test("a routed pool account's token overrides the caller bearer on the search relay", async () => {
  const captured: CapturedRequest[] = [];
  const upstream = fakeSearchUpstream(captured);
  saveConfig({
    ...forwardConfig(upstream.url.toString().replace(/\/$/, "")),
    defaultProvider: "openai",
    providers: {
      openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "pool" },
    },
    codexAccounts: [
      { id: "main", email: "main@example.test", isMain: true },
      { id: "pool-a", email: "pool@example.test", isMain: false, chatgptAccountId: "acct-pool-a" },
    ],
    activeCodexAccountId: "pool-a",
  } as OcxConfig);
  saveCodexAccountCredential("pool-a", {
    accessToken: "pool-access-token",
    refreshToken: "pool-refresh-token",
    expiresAt: Date.now() + 3_600_000,
    chatgptAccountId: "acct-pool-a",
  });

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/alpha/search", server.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer caller-token" },
      body: JSON.stringify({ id: "search-session", model: "gpt-test" }),
    });
    expect(response.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0].headers.get("authorization")).toBe("Bearer pool-access-token");
    expect(captured[0].headers.get("chatgpt-account-id")).toBe("acct-pool-a");
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});

test("an account-qualified search model uses that exact account and sends the bare model upstream", async () => {
  const captured: CapturedRequest[] = [];
  const upstream = fakeSearchUpstream(captured);
  saveConfig(exactSearchConfig());
  saveExactSearchCredentials();

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/alpha/search", server.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "search-session", model: "side/gpt-test" }),
    });
    expect(response.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0].headers.get("authorization")).toBe("Bearer pool-a-token");
    expect(captured[0].headers.get("chatgpt-account-id")).toBe("acct-pool-a");
    expect(captured[0].body).toMatchObject({ id: "search-session", model: "gpt-test" });
    expect(loadConfig().activeCodexAccountId).toBe("pool-b");

    const entry = getRequestLogEntries().findLast(candidate => candidate.model === "side/gpt-test");
    expect(entry?.provider).toBe("openai-side");
    const serialized = JSON.stringify(entry);
    for (const privateValue of ["pool-a", "acct-pool-a", "pool-a-token", "private-a@example.test"]) {
      expect(serialized).not.toContain(privateValue);
    }
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});

test("search uses the selected account or provider network route and refuses an unavailable route locally", async () => {
  const config = exactSearchConfig();
  const providerProxy = "http://provider.invalid:8080/";
  const accountProxy = "http://account.invalid:8080/";
  config.providers.openai!.proxy = providerProxy;
  config.codexAccounts!.find(account => account.id === "pool-a")!.egress = { proxy: accountProxy };
  saveConfig(config);
  saveExactSearchCredentials();

  const calls: Array<{
    proxy: unknown; redirect?: RequestRedirect; account: string | null; timeout?: BunFetchRequestInit["timeout"];
  }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: BunFetchRequestInit) => {
    if (new URL(input instanceof Request ? input.url : input.toString()).pathname !== "/backend-api/codex/alpha/search") {
      return Response.json({});
    }
    calls.push({
      proxy: init?.proxy, redirect: init?.redirect, account: new Headers(init?.headers).get("chatgpt-account-id"),
      timeout: init?.timeout,
    });
    return Response.json({ output: "ok" });
  }) as typeof fetch;
  const envKeys = ["NO_PROXY", "no_proxy"] as const;
  const saved = envKeys.map(key => process.env[key]);
  const search = (model: string, headers?: Record<string, string>) =>
    handleSearch(alphaSearchRequest({ model }, headers), config, { model: "", provider: "" });
  try {
    for (const key of envKeys) delete process.env[key];
    const poolHealth = getCodexUpstreamHealth("pool-a");
    process.env.NO_PROXY = "chatgpt.com";
    const denied = await search("side/gpt-test");
    expect(denied.status).toBe(503);
    expect((await denied.json()).error.message).toBe("The configured search network route is unavailable");
    expect(calls).toHaveLength(0);
    expect(getCodexUpstreamHealth("pool-a")).toEqual(poolHealth);
    delete process.env.NO_PROXY;
    config.search = { timeoutMs: 450_000 };
    expect((await search("side/gpt-test")).status).toBe(200);
    delete config.search;
    config.providers.openai!.codexAccountMode = "pool";
    expect((await search("gpt-test")).status).toBe(200);
    config.providers.openai!.codexAccountMode = "direct";
    expect((await search("gpt-test", { authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}`, "chatgpt-account-id": "acct-123" })).status).toBe(200);
    expect(calls).toEqual([
      { proxy: accountProxy, redirect: "manual", account: "acct-pool-a", timeout: 450_000 },
      { proxy: providerProxy, redirect: "manual", account: "acct-pool-b", timeout: undefined },
      { proxy: undefined, redirect: "manual", account: "acct-123", timeout: undefined },
    ]);
  } finally {
    for (const [index, key] of envKeys.entries()) {
      if (saved[index] === undefined) delete process.env[key];
      else process.env[key] = saved[index];
    }
  }
});

test("an exact search 429 never switches to the active Pool account and reports only its public selector", async () => {
  const captured: CapturedRequest[] = [];
  const upstream = fakeSearchUpstream(captured, 429, { error: { type: "usage_limit_reached", message: "rate limited" } });
  const config = exactSearchConfig();
  saveConfig(config);
  saveExactSearchCredentials();

  try {
    // Run 35093667426 returned a local 401 before this fixture could return its 429.
    // Full server startup is unrelated to this routing contract and widens the interval
    // between writing and reading the credential store selected by process-wide
    // OPENCODEX_HOME. Call the handler while that fixture home is current.
    const logCtx = { model: "", provider: "" };
    const requestExactSearch = () => handleSearch(
      alphaSearchRequest({ id: "search-session", model: "side/gpt-test" }),
      config,
      logCtx,
    );

    const first = await requestExactSearch();
    expect(first.status).toBe(429);
    expect(captured.map(request => request.headers.get("chatgpt-account-id"))).toEqual(["acct-pool-a"]);
    expect(loadConfig().activeCodexAccountId).toBe("pool-b");

    const second = await requestExactSearch();
    expect(second.status).toBe(429);
    const message = ((await second.json()) as { error: { message: string } }).error.message;
    expect(message).toContain("selector (side)");
    expect(message).toContain("pinned to that selector");
    for (const privateValue of ["pool-a", "acct-pool-a", "private-a@example.test"]) {
      expect(message).not.toContain(privateValue);
    }
    expect(captured).toHaveLength(1);
    expect(loadConfig().activeCodexAccountId).toBe("pool-b");
    expect(getCodexUpstreamHealth("pool-b")).toBeNull();
    expect(logCtx.provider).toBe("openai-side");
    expect(JSON.stringify(logCtx)).not.toContain("pool-a");
  } finally {
    await upstream.stop(true);
  }
});

test.each([
  ["rate_limit_exceeded", "a pool", "gpt-test", ["pool-a"], {}, ["acct-main", "acct-main"]],
  ["rate_limit_exceeded", "a single account", "gpt-test", [], {}, ["acct-main", "acct-main"]],
  ["rate_limit_exceeded", "an exact selector", "side/gpt-test", ["pool-a"], {}, ["acct-pool-a", "acct-pool-a"]],
  ["rate_limit_exceeded", "an output field", "gpt-test", ["pool-a"], { output: [] }, ["acct-main", "acct-main"]],
  ["usage_limit_reached", "a pool", "gpt-test", ["pool-a"], {}, ["acct-main", "acct-pool-a"]],
  ["usage_limit_reached", "an output field", "gpt-test", ["pool-a"], { output: [] }, ["acct-main", "acct-pool-a"]],
  ["usage_limit_reached", "a 65535-byte body", "gpt-test", ["pool-a"], {}, ["acct-main", "acct-pool-a"], 65_535],
  ["usage_limit_reached", "a 65537-byte body", "gpt-test", ["pool-a"], {}, ["acct-main", "acct-pool-a"], 65_537],
  ["rate_limit_exceeded", "a 65537-byte body", "gpt-test", ["pool-a"], {}, ["acct-main", "acct-main"], 65_537],
  ["insufficient_quota", "a pool", "gpt-test", ["pool-a"], {}, ["acct-main", "acct-pool-a"]],
  ["organization_usage_limit_exceeded", "a pool", "gpt-test", ["pool-a"], {}, ["acct-main", "acct-pool-a"]],
])("a search 429 %s with %s cools the account only for a usage limit", async (type, _setup, model, pool, extra, accounts, bytes = 0) => {
  const captured: CapturedRequest[] = [];
  const body = { error: { type, message: "" }, ...extra };
  body.error.message = bytes ? "x".repeat(bytes - JSON.stringify(body).length) : "refused";
  const upstream = fakeSearchUpstream(captured, 429, body);
  const exact = exactSearchConfig();
  const config = {
    ...exact,
    codexMainAccountHardLock: false,
    providers: { openai: { ...exact.providers.openai, codexAccountMode: "pool" } },
    codexAccounts: exact.codexAccounts?.filter(account => account.isMain || pool.includes(account.id)),
    activeCodexAccountId: MAIN_CODEX_ACCOUNT_ID,
    activeCodexAccountPinned: MAIN_CODEX_ACCOUNT_ID,
    accountPoolStrategy: "reset-first",
  } as OcxConfig;
  saveConfig(config);
  saveExactSearchCredentials();
  writeFileSync(join(isolatedCodexHome!.path, "auth.json"), JSON.stringify({
    tokens: { access_token: fakeChatGptJwt({ chatgpt_account_id: "acct-main" }), account_id: "acct-main" },
  }));

  try {
    for (let request = 0; request < 2; request++) {
      const response = await handleSearch(
        alphaSearchRequest({ id: "search-session", model }),
        config,
        { model: "", provider: "" },
      );
      expect(response.status).toBe(429);
    }
    expect(captured.map(request => request.headers.get("chatgpt-account-id"))).toEqual(accounts);
  } finally {
    await upstream.stop(true);
    forgetRuntimeActiveCodexAccount();
  }
});

test("a search rate limit leaves a cooled pool account eligible for its next quota probe", async () => {
  const captured: CapturedRequest[] = [];
  const upstream = fakeSearchUpstream(captured, 429, { error: { type: "rate_limit_exceeded" } });
  const config = exactSearchConfig();
  config.codexMainAccountHardLock = false;
  config.codexAccounts = config.codexAccounts?.filter(account => account.id === "pool-a");
  config.activeCodexAccountId = "pool-a";
  config.providers.openai.codexAccountMode = "pool";
  saveConfig(config);
  saveExactSearchCredentials();

  try {
    recordCodexUpstreamOutcome(config, "pool-a", 429, {
      now: Date.now() - CODEX_QUOTA_PROBE_INTERVAL_MS - 1_000,
      resetAt: Date.now() + 3_600_000,
    });

    const response = await handleSearch(
      alphaSearchRequest({ id: "search-session", model: "gpt-test" }),
      config,
      { model: "", provider: "" },
    );

    expect(response.status).toBe(429);
    expect(captured.map(request => request.headers.get("chatgpt-account-id"))).toEqual(["acct-pool-a"]);
    expect(canAcquireCodexQuotaProbeLease("pool-a")).toBe(false);
    expect(canAcquireCodexQuotaProbeLease("pool-a", Date.now() + CODEX_QUOTA_PROBE_INTERVAL_MS)).toBe(true);
  } finally {
    await upstream.stop(true);
    forgetRuntimeActiveCodexAccount();
  }
});

test("an oversized search 429 returns 502 without cooling down the selected account", async () => {
  const captured: CapturedRequest[] = [];
  const upstream = fakeSearchUpstream(captured, 429, { message: "x".repeat(SEARCH_RESPONSE_MAX_BYTES) });
  const config = exactSearchConfig();
  saveConfig(config);
  saveExactSearchCredentials();

  try {
    for (let request = 0; request < 2; request++) {
      const response = await handleSearch(
        alphaSearchRequest({ id: "search-session", model: "side/gpt-test" }),
        config,
        { model: "", provider: "" },
      );

      expect(response.status).toBe(502);
    }

    expect(captured.map(request => request.headers.get("chatgpt-account-id"))).toEqual(["acct-pool-a", "acct-pool-a"]);
  } finally {
    await upstream.stop(true);
  }
});

test("an unavailable exact search account fails closed without dispatching the active Pool account", async () => {
  const captured: CapturedRequest[] = [];
  const upstream = fakeSearchUpstream(captured);
  const config = exactSearchConfig();
  setCodexAccountPaused(config, "pool-a", true);
  saveConfig(config);
  saveExactSearchCredentials();

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/alpha/search", server.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "search-session", model: "side/gpt-test" }),
    });
    expect(response.status).toBe(401);
    expect(((await response.json()) as { error: { message: string } }).error.message)
      .toBe("Selected Codex account is unavailable");
    expect(captured).toHaveLength(0);
    expect(loadConfig().activeCodexAccountId).toBe("pool-b");
    expect(getCodexUpstreamHealth("pool-b")).toBeNull();
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});

test("an exact search account needing reauthentication fails closed with an actionable error", async () => {
  const captured: CapturedRequest[] = [];
  const upstream = fakeSearchUpstream(captured);
  const config = exactSearchConfig();
  saveConfig(config);
  saveExactSearchCredentials();
  recordCodexUpstreamOutcome(config, "pool-a", 401, {
    fixedAccount: true,
    modelId: "gpt-test",
  });

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/alpha/search", server.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "search-session", model: "side/gpt-test" }),
    });
    expect(response.status).toBe(401);
    const message = ((await response.json()) as { error: { message: string } }).error.message;
    expect(message).toBe("Selected Codex account needs reauthentication");
    for (const privateValue of ["pool-a", "acct-pool-a", "private-a@example.test"]) {
      expect(message).not.toContain(privateValue);
    }
    expect(captured).toHaveLength(0);
    expect(loadConfig().activeCodexAccountId).toBe("pool-b");
    expect(getCodexUpstreamHealth("pool-b")).toBeNull();
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});

test("zstd-compressed search request bodies are decoded before the relay", async () => {
  const captured: CapturedRequest[] = [];
  const upstream = fakeSearchUpstream(captured);
  saveConfig(forwardConfig(upstream.url.toString().replace(/\/$/, "")));

  const server = startServer(0);
  try {
    const raw = JSON.stringify({ id: "compressed-search", model: "gpt-test" });
    const response = await fetch(new URL("/v1/alpha/search", server.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-encoding": "zstd",
        authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}`,
        "chatgpt-account-id": "acct-123",
      },
      body: Bun.zstdCompressSync(Buffer.from(raw)),
    });
    expect(response.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0].headers.get("content-encoding")).toBeNull();
    expect(captured[0].body).toMatchObject({ id: "compressed-search", model: "gpt-test" });
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});

test("an unauthenticated search request gets 401", async () => {
  saveConfig(forwardConfig("https://chatgpt.example/backend-api/codex"));

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/alpha/search", server.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "search-session", model: "gpt-test" }),
    });
    expect(response.status).toBe(401);
    const json = await response.json() as { error: { message: string } };
    expect(json.error.message).toContain("ChatGPT auth");
  } finally {
    await server.stop(true);
  }
});

test("returns an honest 400 when no ChatGPT forward provider is configured", async () => {
  saveConfig({
    port: 0,
    defaultProvider: "groq",
    openaiProviderTierVersion: 2,
    providers: {
      groq: { adapter: "openai-chat", baseUrl: "https://api.groq.example/v1", apiKey: "gsk-x" },
    },
  } as OcxConfig);

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/alpha/search", server.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "search-session", model: "gpt-test" }),
    });
    expect(response.status).toBe(400);
    const json = await response.json() as { error: { message: string } };
    expect(json.error.message).toContain("ChatGPT forward provider");
    expect(json.error.message).toContain("/v1/alpha/search");
    expect(json.error.message).toContain("webSearchSidecar");
    expect(getRequestLogEntries().at(-1)).toMatchObject({ requestKind: "alpha_search", model: "gpt-test", status: 400 });
  } finally {
    await server.stop(true);
  }
});

test("routes every Devin model family through the native search RPC without a search model", async () => {
  const apiKey = "devin-native-search-key";
  await saveCredential("devin", {
    access: apiKey,
    refresh: apiKey,
    expires: Number.MAX_SAFE_INTEGER,
    apiBaseUrl: "https://server.codeium.com",
  });
  const requests: Array<{ url: string; body: Buffer }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, body: Buffer.from(init?.body as Uint8Array) });
    const item = Buffer.concat([
      encodeString(3, "https://example.test"),
      encodeString(4, "Result"),
      encodeString(7, "Excerpt"),
    ]);
    return new Response(encodeMessage(1, item), {
      status: 200,
      headers: { "content-type": "application/proto" },
    });
  }) as typeof fetch;
  const config = {
    port: 0,
    defaultProvider: "devin",
    providers: {
      devin: { adapter: "devin", authMode: "oauth", baseUrl: "https://server.codeium.com" },
    },
    webSearchSidecar: { backend: "exa", exaApiKey: "must-not-run" },
  } as OcxConfig;

  for (const model of ["devin/claude-sonnet-5", "devin/grok-4-7", "devin/swe-2"]) {
    const response = await handleSearch(
      alphaSearchRequest({ model, commands: { search_query: [{ q: "current docs" }] } }),
      config,
      { model: "", provider: "" },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      encrypted_output: null,
      results: [{ title: "Result", url: "https://example.test" }],
    });
  }
  expect(requests).toHaveLength(3);
  expect(requests.every(request => request.url.endsWith("/exa.api_server_pb.ApiServerService/GetWebSearchResults"))).toBe(true);
  expect(requests.every(request => !request.body.includes(Buffer.from("claude-sonnet-5"))
    && !request.body.includes(Buffer.from("grok-4-7"))
    && !request.body.includes(Buffer.from("swe-2")))).toBe(true);
}, 5_000);

test("native search route preview does not claim a round-robin combo turn", async () => {
  await saveCredential("devin", {
    access: "devin-native-search-key",
    refresh: "devin-native-search-key",
    expires: Number.MAX_SAFE_INTEGER,
    apiBaseUrl: "https://server.codeium.com",
  });
  globalThis.fetch = (async () => new Response(encodeMessage(1, Buffer.concat([
    encodeString(3, "https://example.test"),
    encodeString(4, "Result"),
  ])), { status: 200 })) as typeof fetch;
  const config = {
    port: 0,
    defaultProvider: "devin",
    providers: {
      devin: { adapter: "devin", authMode: "oauth", baseUrl: "https://server.codeium.com" },
      other: { adapter: "openai-chat", baseUrl: "https://example.test/v1", apiKey: "test" },
    },
    combos: {
      search: {
        strategy: "round-robin",
        stickyLimit: 1,
        targets: [
          { provider: "devin", model: "swe-2" },
          { provider: "other", model: "other-model" },
        ],
      },
    },
  } as OcxConfig;
  clearComboSelectionState();
  try {
    const first = routeModel(config, "combo/search");
    expect(first.providerName).toBe("devin");
    const logCtx = { model: "", provider: "" } as RequestLogContext;
    const response = await handleSearch(
      alphaSearchRequest({ model: "combo/search", query: "current docs" }),
      config,
      logCtx,
    );
    expect(response.status).toBe(200);
    // The row charges the target the combo resolved, so its model and provider budgets see it.
    expect(logCtx).toMatchObject({ provider: "devin", model: "swe-2", requestedModel: "combo/search" });
    expect(routeModel(config, "combo/search").combo?.targetIndex).toBe(first.combo?.targetIndex);
  } finally {
    clearComboSelectionState();
  }
}, 5_000);

test("falls back to a configured exa sidecar when no ChatGPT forward provider exists", async () => {
  const captured: CapturedExaRequest[] = [];
  fakeExaUpstream(captured);
  const response = await handleSearch(
    alphaSearchRequest({
      id: "search-session",
      model: "gpt-test",
      commands: { search_query: [{ q: "OpenAI news" }] },
    }),
    routedConfig({ webSearchSidecar: { backend: "exa", exaApiKey: "exa-test-key" } }),
    { model: "", provider: "" },
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("application/json");
  const json = await response.json() as {
    encrypted_output: null;
    output: string;
    results: Array<{ title: string; url: string }>;
  };
  expect(json.encrypted_output).toBeNull();
  expect(json.output).toContain("OpenAI news");
  expect(json.results).toEqual([{ title: "OpenAI news", url: "https://openai.com/news" }]);
  expect(captured).toHaveLength(1);
  expect(captured[0].url).toBe("https://api.exa.ai/search");
  expect(captured[0].headers.get("x-api-key")).toBe("exa-test-key");
  expect(captured[0].body).toMatchObject({ query: "OpenAI news" });
}, 5_000);

test("a ChatGPT forward provider still wins over a configured web-search sidecar", async () => {
  const captured: CapturedRequest[] = [];
  const upstream = fakeSearchUpstream(captured);
  const inner = globalThis.fetch;
  let exaHits = 0;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (new URL(requestUrl).hostname === "api.exa.ai") {
      exaHits += 1;
      return Promise.resolve(Response.json({ results: [] }));
    }
    return inner(input, init);
  }) as typeof fetch;

  try {
    const response = await handleSearch(
      alphaSearchRequest({
        id: "search-session",
        model: "gpt-test",
        commands: { search_query: [{ q: "OpenAI news" }] },
      }, {
        authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}`,
        "chatgpt-account-id": "acct-123",
      }),
      {
        ...forwardConfig(),
        webSearchSidecar: { backend: "exa", exaApiKey: "exa-must-not-run" },
      } as OcxConfig,
      { model: "", provider: "" },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ encrypted_output: "ciphertext", output: "search result" });
    expect(captured).toHaveLength(1);
    expect(captured[0].path).toBe("/alpha/search");
    expect(exaHits).toBe(0);
  } finally {
    await upstream.stop(true);
  }
});

test("an openai webSearchSidecar backend cannot serve alpha/search without ChatGPT forward auth", async () => {
  const captured: CapturedExaRequest[] = [];
  fakeExaUpstream(captured);
  const response = await handleSearch(
    alphaSearchRequest({ commands: { search_query: [{ q: "OpenAI news" }] } }),
    routedConfig({ webSearchSidecar: { backend: "openai", exaApiKey: "exa-must-not-run" } }),
    { model: "", provider: "" },
  );
  expect(response.status).toBe(400);
  const json = await response.json() as { error: { message: string } };
  expect(json.error.message).toContain("ChatGPT forward provider");
  expect(json.error.message).toContain("webSearchSidecar");
  expect(captured).toHaveLength(0);
}, 5_000);

test("a webSearchSidecar backend with no credential does not fall through to another paid backend", async () => {
  const captured: CapturedExaRequest[] = [];
  fakeExaUpstream(captured);
  const response = await handleSearch(
    alphaSearchRequest({ commands: { search_query: [{ q: "OpenAI news" }] } }),
    routedConfig({ webSearchSidecar: { backend: "anthropic", exaApiKey: "exa-must-not-run" } }),
    { model: "", provider: "" },
  );
  expect(response.status).toBe(400);
  const json = await response.json() as { error: { message: string } };
  // The operator already chose anthropic, so the refusal names what anthropic is missing rather
  // than telling them to go configure the ChatGPT auth they were trying to avoid.
  expect(json.error.message).toContain("anthropic");
  expect(json.error.message).toContain("Anthropic OAuth");
  expect(json.error.message).not.toContain("ChatGPT forward provider");
  expect(json.error.message).toContain("not sent to any other backend");
  expect(captured).toHaveLength(0);
}, 5_000);

test("a disabled web-search sidecar cannot serve alpha/search either", async () => {
  const captured: CapturedExaRequest[] = [];
  fakeExaUpstream(captured);
  const response = await handleSearch(
    alphaSearchRequest({ commands: { search_query: [{ q: "OpenAI news" }] } }),
    routedConfig({ webSearchSidecar: { enabled: false, backend: "exa", exaApiKey: "exa-must-not-run" } }),
    { model: "", provider: "" },
  );
  expect(response.status).toBe(400);
  const json = await response.json() as { error: { message: string } };
  expect(json.error.message).toContain("ChatGPT forward provider");
  expect(captured).toHaveLength(0);
}, 5_000);

test("an alpha/search sidecar failure names the backend instead of asking for ChatGPT auth", async () => {
  const key = "exa-secret-key-123";
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (new URL(requestUrl).hostname === "api.exa.ai") {
      return new Response(`invalid key ${key} rejected`, { status: 502 });
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  const response = await handleSearch(
    alphaSearchRequest({ commands: { search_query: [{ q: "OpenAI news" }] } }),
    routedConfig({ webSearchSidecar: { backend: "exa", exaApiKey: key } }),
    { model: "", provider: "" },
  );
  expect(response.status).toBe(502);
  const json = await response.json() as { error: { message: string } };
  expect(json.error.message).toContain("exa");
  expect(json.error.message).toContain("502");
  expect(json.error.message).not.toContain("ChatGPT");
  expect(json.error.message).not.toContain(key);
}, 5_000);

test("an eligible sidecar still 400s when the search body has no query", async () => {
  const captured: CapturedExaRequest[] = [];
  fakeExaUpstream(captured);
  const response = await handleSearch(
    alphaSearchRequest({ id: "search-session", model: "gpt-test" }),
    routedConfig({ webSearchSidecar: { backend: "exa", exaApiKey: "exa-test-key" } }),
    { model: "", provider: "" },
  );
  expect(response.status).toBe(400);
  const json = await response.json() as { error: { message: string } };
  expect(json.error.message.toLowerCase()).toContain("query");
  expect(json.error.message).not.toContain("ChatGPT");
  expect(captured).toHaveLength(0);
}, 5_000);

test("relays search upstream error status and body verbatim", async () => {
  const captured: CapturedRequest[] = [];
  const upstream = fakeSearchUpstream(captured, 403, {
    error: { message: "Search is not available for this account.", type: "forbidden" },
  });
  saveConfig(forwardConfig(upstream.url.toString().replace(/\/$/, "")));

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/alpha/search", server.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}`,
        "chatgpt-account-id": "acct-123",
      },
      body: JSON.stringify({ id: "search-session", model: "gpt-test" }),
    });
    expect(response.status).toBe(403);
    const json = await response.json() as { error: { message: string } };
    expect(json.error.message).toBe("Search is not available for this account.");
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});

test("relays arbitrary search response bytes and content type verbatim", async () => {
  const payload = new Uint8Array([0x00, 0xff, 0x80, 0xc3, 0x28]);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (new URL(requestUrl).hostname === "chatgpt.com") {
      return new Response(payload, { status: 418, headers: { "content-type": "application/octet-stream" } });
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  saveConfig(forwardConfig());

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/alpha/search", server.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}`,
        "chatgpt-account-id": "acct-123",
      },
      body: JSON.stringify({ id: "search-session", model: "gpt-test" }),
    });
    expect(response.status).toBe(418);
    expect(response.headers.get("content-type")).toContain("application/octet-stream");
    expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual(Array.from(payload));
  } finally {
    await server.stop(true);
  }
});

test("cancels an oversized streaming search response without draining the stream", async () => {
  const cap = SEARCH_RESPONSE_MAX_BYTES;
  let upstreamCanceled = false;
  let tailPulled = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (new URL(requestUrl).hostname !== "chatgpt.com") return originalFetch(input, init);
    const chunks = [
      new Uint8Array(cap),
      new Uint8Array([0x01]),
      new Uint8Array([0x7f]),
      new Uint8Array([0x7e]),
    ];
    return new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks.shift();
        if (!chunk) return controller.close();
        if (chunk.byteLength === 1 && chunk[0] === 0x7e) tailPulled = true;
        controller.enqueue(chunk);
      },
      cancel() { upstreamCanceled = true; },
    }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  saveConfig(forwardConfig());

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/alpha/search", server.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}`,
        "chatgpt-account-id": "acct-123",
      },
      body: JSON.stringify({ id: "search-session", model: "gpt-test" }),
    });
    expect(response.status).toBe(502);
    expect(((await response.json()) as { error: { message: string } }).error.message)
      .toContain("search response too large");
    expect(upstreamCanceled).toBe(true);
    // WHATWG streams may prefetch one queued chunk, but cancellation must stop further draining.
    expect(tailPulled).toBe(false);
  } finally {
    await server.stop(true);
  }
});

test("a search body that stalls after headers retains the total 504 deadline", async () => {
  let upstreamCanceled = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (new URL(requestUrl).hostname === "chatgpt.com") {
      return new Response(new ReadableStream<Uint8Array>({
        cancel() { upstreamCanceled = true; },
      }), { headers: { "content-type": "application/json" } });
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  saveConfig({ ...forwardConfig(), search: { timeoutMs: 50 } } as OcxConfig);

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/alpha/search", server.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}`,
        "chatgpt-account-id": "acct-123",
      },
      body: JSON.stringify({ id: "search-session", model: "gpt-test" }),
    });
    expect(response.status).toBe(504);
    expect(((await response.json()) as { error: { message: string } }).error.message).toContain("timed out");
    expect(upstreamCanceled).toBe(true);
  } finally {
    await server.stop(true);
  }
});

test("a client abort during search body reading maps to 499 and cancels upstream", async () => {
  let markBodyStarted: (() => void) | undefined;
  const bodyStarted = new Promise<void>(resolve => { markBodyStarted = resolve; });
  let upstreamCanceled = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (new URL(requestUrl).hostname === "chatgpt.com") {
      return new Response(new ReadableStream<Uint8Array>({
        pull() { markBodyStarted?.(); },
        cancel() { upstreamCanceled = true; },
      }), { headers: { "content-type": "application/json" } });
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  const parent = new AbortController();
  const request = new Request("http://127.0.0.1/v1/alpha/search", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}`,
      "chatgpt-account-id": "acct-123",
    },
    body: JSON.stringify({ id: "search-session", model: "gpt-test" }),
    signal: parent.signal,
  });
  const reading = handleSearch(request, forwardConfig(), { model: "", provider: "" });
  await bodyStarted;
  parent.abort(new Error("client stopped"));

  const response = await reading;
  expect(response.status).toBe(499);
  expect(upstreamCanceled).toBe(true);
}, 5_000);

test("a client abort before the search reader attaches cancels the untouched upstream body", async () => {
  const parent = new AbortController();
  let upstreamCanceled = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (new URL(requestUrl).hostname === "chatgpt.com") {
      const response = new Response(new ReadableStream<Uint8Array>({
        cancel() { upstreamCanceled = true; },
      }), { headers: { "content-type": "application/json" } });
      parent.abort(new Error("client stopped before body read"));
      return response;
    }
    return originalFetch(input, init);
  }) as typeof fetch;

  const request = new Request("http://127.0.0.1/v1/alpha/search", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}`,
      "chatgpt-account-id": "acct-123",
    },
    body: JSON.stringify({ id: "search-session", model: "gpt-test" }),
    signal: parent.signal,
  });

  const response = await handleSearch(request, forwardConfig(), { model: "", provider: "" });
  expect(response.status).toBe(499);
  expect(upstreamCanceled).toBe(true);
}, 5_000);

test("a hung search upstream times out with 504 after config.search.timeoutMs", async () => {
  const upstream = Bun.serve({
    port: 0,
    fetch(req) {
      return new Promise<Response>((_, reject) => {
        req.signal.addEventListener("abort", () => reject(new Error("client aborted")), { once: true });
      });
    },
  });
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(requestUrl);
    if (url.hostname === "chatgpt.com" && url.pathname.startsWith("/backend-api/codex")) {
      return originalFetch(new URL(url.pathname.slice("/backend-api/codex".length), upstream.url), init);
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  saveConfig({
    ...forwardConfig(upstream.url.toString().replace(/\/$/, "")),
    search: { timeoutMs: 100 },
  } as OcxConfig);

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/alpha/search", server.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}`,
        "chatgpt-account-id": "acct-123",
      },
      body: JSON.stringify({ id: "search-session", model: "gpt-test" }),
    });
    expect(response.status).toBe(504);
    const json = await response.json() as { error: { message: string } };
    expect(json.error.message).toContain("timed out");
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});

test("a short connectTimeoutMs does NOT cut a slow search (total deadline is search.timeoutMs)", async () => {
  // Regression: alpha/search is non-streaming, so its headers arrive only when the search
  // completes. Reusing connectTimeoutMs as the relay deadline killed every search longer than
  // the header-arrival budget (often ~10s in real configs).
  const upstream = Bun.serve({
    port: 0,
    async fetch() {
      await new Promise(resolve => setTimeout(resolve, 300));
      return Response.json({ output: "slow but fine" });
    },
  });
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const requestUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(requestUrl);
    if (url.hostname === "chatgpt.com" && url.pathname.startsWith("/backend-api/codex")) {
      return originalFetch(new URL(url.pathname.slice("/backend-api/codex".length), upstream.url), init);
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  saveConfig({
    ...forwardConfig(upstream.url.toString().replace(/\/$/, "")),
    connectTimeoutMs: 50,
  } as OcxConfig);

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/alpha/search", server.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${DIRECT_CHATGPT_TOKEN}`,
        "chatgpt-account-id": "acct-123",
      },
      body: JSON.stringify({ id: "search-session", model: "gpt-test" }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ output: "slow but fine" });
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});

test("GET /v1/alpha/search still falls through to the JSON 404 guard", async () => {
  saveConfig(forwardConfig("https://chatgpt.example/backend-api/codex"));

  const server = startServer(0);
  try {
    const response = await fetch(new URL("/v1/alpha/search", server.url));
    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toContain("application/json");
  } finally {
    await server.stop(true);
  }
});

test("search routes require API auth and local Origin on non-loopback bindings", async () => {
  process.env.OPENCODEX_API_AUTH_TOKEN = "local-secret";
  saveConfig({
    ...forwardConfig("https://chatgpt.example/backend-api/codex"),
    hostname: "0.0.0.0",
  });

  const server = startServer(0);
  const searchUrl = `http://127.0.0.1:${server.port}/v1/alpha/search`;
  try {
    const missingAuth = await fetch(searchUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "search-session" }),
    });
    expect(missingAuth.status).toBe(401);

    const badOrigin = await fetch(searchUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-opencodex-api-key": "local-secret",
        origin: "https://attacker.test",
      },
      body: JSON.stringify({ id: "search-session" }),
    });
    expect(badOrigin.status).toBe(403);
  } finally {
    await server.stop(true);
  }
});

test("the proxy admission secret is never relayed to the search upstream", async () => {
  process.env.OPENCODEX_API_AUTH_TOKEN = "local-secret";
  const captured: CapturedRequest[] = [];
  const upstream = fakeSearchUpstream(captured);
  saveConfig({ ...forwardConfig(), hostname: "0.0.0.0" });

  const server = startServer(0);
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/v1/alpha/search`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer local-secret" },
      body: JSON.stringify({ id: "search-session", model: "gpt-test" }),
    });
    expect(response.status).toBe(401);
    const json = await response.json() as { error: { message: string } };
    expect(json.error.message).toContain("ChatGPT auth");
    expect(captured).toHaveLength(0);
  } finally {
    await server.stop(true);
    await upstream.stop(true);
  }
});
