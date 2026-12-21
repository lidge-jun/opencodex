import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as sidecar from "../../src/providers/openai-sidecar";
import { handleResponses } from "../../src/server/responses";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { isAccountNeedsReauth } from "../../src/codex/account-runtime-state";
import { handleSearch } from "../../src/server/search";
import { captureMainQuotaWriter, clearMainAccountInfoCache, observeMainQuotaIdentity } from "../../src/codex/main-account-cache";
import { clearAccountQuota, setAccountQuotaFromParsed } from "../../src/codex/quota";
import { runWithRequestPeer } from "../../src/lib/request-peer-scope";
import { clearFallbackEventsForTests } from "../../src/routing/fallback-policy";
import { closeRequestHistoryIndex } from "../../src/routing/history/indexer";
import { resetHardLockSessionProvenanceForTests } from "../../src/server/responses/hard-lock-session-provenance";
import type { OcxConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { createTempHome, type TempHome } from "../helpers/temp-home";

const originalFetch = globalThis.fetch;
let home: TempHome;
let releaseSpendHome: (() => void) | undefined;
let hosts: string[];
let exaStatus: number;

beforeEach(() => {
  hosts = [];
  exaStatus = 200;
  globalThis.fetch = (async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    hosts.push(url.hostname);
    if (url.hostname === "api.exa.ai") {
      if (exaStatus !== 200) return new Response("exa unavailable", { status: exaStatus });
      return Response.json({ results: [{ title: "Routed search", url: "https://example.test/result", text: "result" }] });
    }
    const body = JSON.parse(typeof init?.body === "string" ? init.body : await request.text()) as Record<string, unknown>;
    return Response.json({ id: "resp_search_fixture", status: "completed", model: String(body.model ?? ""),
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } });
  }) as typeof fetch;
  home = createTempHome("ocx-main-lock-side-search-");
  releaseSpendHome = acquireOwnedSpendHome();
  clearAccountQuota();
  clearMainAccountInfoCache();
  clearFallbackEventsForTests();
  resetHardLockSessionProvenanceForTests();
  observeMainQuotaIdentity("side-search-locked-main");
  const writer = captureMainQuotaWriter("side-search-locked-main");
  if (!writer) throw new Error("Fixture main identity was not observed");
  setAccountQuotaFromParsed("__main__", { weeklyPercent: 100 }, undefined, writer);
});

afterEach(() => {
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  closeRequestHistoryIndex();
  clearAccountQuota();
  clearMainAccountInfoCache();
  clearFallbackEventsForTests();
  resetHardLockSessionProvenanceForTests();
  globalThis.fetch = originalFetch;
  home.remove();
});

function config(overrides: Partial<OcxConfig> = {}): OcxConfig {
  return {
    providers: {
      openai: { adapter: "openai-responses", authMode: "forward", codexAccountMode: "pool", baseUrl: "https://chatgpt.com/backend-api/codex" },
      gateway: { adapter: "openai-responses", authMode: "key", apiKey: "fixture-gateway-key", baseUrl: "https://gateway.example.test/v1" },
    },
    codexAccounts: [],
    webSearchSidecar: { backend: "exa", exaApiKey: "exa-fixture-key" },
    ...overrides,
  } as OcxConfig;
}

const ADMISSION = { kind: "configured", keyId: "principal-a", source: "dedicated", contextPrincipalId: "principal-a" } as never;
const OTHER_ADMISSION = { kind: "configured", keyId: "principal-b", source: "dedicated", contextPrincipalId: "principal-b" } as never;
const LOOPBACK = { kind: "loopback", source: "loopback" } as never;
const turnMetadata = (thread: string) => JSON.stringify({ request_kind: "turn", thread_source: "user", thread_id: thread });

async function userTurn(cfg: OcxConfig, model: string, thread = "thread-a", admission: never = ADMISSION): Promise<number> {
  const response = await handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", session_id: "search-session", "thread-id": thread, "x-codex-turn-metadata": turnMetadata(thread) },
    body: JSON.stringify({ model, stream: false, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }] }),
  }), cfg, { model: "", provider: "" }, { admission } as never);
  await response.text();
  return response.status;
}

type SearchOptions = { model?: string; admission?: never; headers?: Record<string, string> };

async function search(cfg: OcxConfig, thread = "thread-a", model = "gpt-5.3", options: SearchOptions = {}) {
  const headers = options.headers ?? { "x-codex-turn-metadata": turnMetadata(thread) };
  const response = await handleSearch(new Request("http://localhost/v1/alpha/search", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ id: "search-1", model: options.model ?? model, commands: { search_query: [{ q: "routed search" }] } }),
  }), cfg, { model: "", provider: "" }, undefined, options.admission ?? ADMISSION);
  return { status: response.status, text: await response.text() };
}

/** A refusal that never spent the paid search backend. */
function expectRefusedWithoutBackend(result: { status: number }): void {
  expect(result.status).toBe(429);
  expect(hosts).not.toContain("api.exa.ai");
}

describe("hard lock: Codex web search in a routed session", () => {
  test("a hard-locked search of a proven routed thread uses the operator-named web-search backend", async () => {
    const cfg = config();
    expect(await userTurn(cfg, "gateway/routed-a")).toBe(200);
    hosts = [];
    const result = await search(cfg);
    expect(result.status).toBe(200);
    expect(result.text).toContain("Routed search");
    expect(hosts).toEqual(["api.exa.ai"]);
  });

  test("without a routed record, after an explicit native turn, or with no named backend the refusal stays", async () => {
    expect((await search(config(), "thread-unknown")).status).toBe(429);
    const cfg = config();
    await userTurn(cfg, "gpt-5.3", "thread-native");
    expect((await search(cfg, "thread-native")).status).toBe(429);
    await userTurn(cfg, "gateway/routed-a", "thread-b");
    expect((await search(config({ webSearchSidecar: { backend: "openai" } } as Partial<OcxConfig>), "thread-b")).status).toBe(429);
    expect(hosts).not.toContain("api.exa.ai");
  });

  test("a search never records a selection, so the routed proof survives it", async () => {
    const cfg = config();
    await userTurn(cfg, "gateway/routed-a");
    await search(cfg);
    hosts = [];
    expect((await search(cfg)).status).toBe(200);
    expect(hosts).toEqual(["api.exa.ai"]);
  });

  test("another caller's routed record never serves a search", async () => {
    const cfg = config();
    await userTurn(cfg, "gateway/routed-a");
    hosts = [];
    expectRefusedWithoutBackend(await search(cfg, "thread-a", "gpt-5.3", { admission: OTHER_ADMISSION }));
  });

  test("a search pinned to the locked main account keeps the refusal", async () => {
    const cfg = config({ codexAccountNamespaces: { desktop: "@main" } } as Partial<OcxConfig>);
    await userTurn(cfg, "gateway/routed-a");
    hosts = [];
    expectRefusedWithoutBackend(await search(cfg, "thread-a", "desktop/gpt-5.3"));
  });

  test("missing, malformed or conflicting thread metadata proves no routed thread", async () => {
    const cfg = config();
    await userTurn(cfg, "gateway/routed-a");
    hosts = [];
    expectRefusedWithoutBackend(await search(cfg, "thread-a", "gpt-5.3", { headers: {} }));
    expectRefusedWithoutBackend(await search(cfg, "thread-a", "gpt-5.3", { headers: { "x-codex-turn-metadata": "{not json" } }));
    expectRefusedWithoutBackend(await search(cfg, "thread-a", "gpt-5.3", {
      headers: { "thread-id": "thread-other", "x-codex-turn-metadata": turnMetadata("thread-a") },
    }));
  });

  test("an unidentified loopback caller is proven only when the turn and search are both local", async () => {
    const cfg = config();
    await runWithRequestPeer({ local: true }, () => userTurn(cfg, "gateway/routed-a", "thread-a", LOOPBACK));
    hosts = [];
    expectRefusedWithoutBackend(await runWithRequestPeer({ local: false }, () => search(cfg, "thread-a", "gpt-5.3", { admission: LOOPBACK })));
    expectRefusedWithoutBackend(await search(cfg));
    const local = await runWithRequestPeer({ local: true }, () => search(cfg, "thread-a", "gpt-5.3", { admission: LOOPBACK }));
    expect(local.status).toBe(200);
    expect(hosts).toEqual(["api.exa.ai"]);
  });

  test("a backend-scoped key retains the routed hard-lock alternative without OpenAI access", async () => {
    const cfg = config({ apiKeys: [{ id: "principal-a", name: "scoped", key: "ocx_data_" + "s".repeat(40),
      createdAt: "2026-01-01T00:00:00.000Z", allowedProviders: ["gateway", "exa"] }] } as Partial<OcxConfig>);
    expect(await userTurn(cfg, "gateway/routed-a")).toBe(200);
    hosts = [];
    const result = await search(cfg);
    expect(result.status).toBe(200);
    expect(hosts).toEqual(["api.exa.ai"]);
  });

  test.each([false, true])("a released lock cannot authorize fallback while Search handles an earlier refusal (OpenAI allowed: %s)", async openAiAllowed => {
    const cfg = config({ apiKeys: [{ id: "principal-a", name: "scoped", key: "ocx_data_" + "s".repeat(40),
      createdAt: "2026-01-01T00:00:00.000Z", allowedProviders: openAiAllowed ? ["gateway", "exa", "openai"] : ["gateway", "exa"] }] } as Partial<OcxConfig>);
    expect(await userTurn(cfg, "gateway/routed-a")).toBe(200);
    const resolve = sidecar.resolveFirstUsableOpenAiSidecar;
    const hook = spyOn(sidecar, "resolveFirstUsableOpenAiSidecar").mockImplementation(async (...args) => {
      try { return await resolve(...args); } catch (error) {
        const writer = captureMainQuotaWriter("side-search-locked-main")!;
        setAccountQuotaFromParsed("__main__", { weeklyPercent: 10 }, undefined, writer);
        throw error;
      }
    });
    try {
      hosts = [];
      expect((await search(cfg)).status).toBe(openAiAllowed ? 429 : 403);
      expect(hosts).toEqual([]);
    } finally { hook.mockRestore(); }
  });

  test("fallback-only verification leaves an expired stored login for authorized callers", async () => {
    const cfg = config({ apiKeys: [{ id: "principal-a", name: "scoped", key: "ocx_data_" + "s".repeat(40),
      createdAt: "2026-01-01T00:00:00.000Z", allowedProviders: ["gateway", "exa"] }],
      codexPool: { poolOnly: true }, activeCodexAccountId: "stored",
      codexAccounts: [{ id: "stored", email: "stored@example.test", isMain: false, chatgptAccountId: "acct-stored" }],
    } as Partial<OcxConfig>);
    saveCodexAccountCredential("stored", { accessToken: "expired", refreshToken: "revoked-fixture",
      chatgptAccountId: "acct-stored", expiresAt: Date.now() - 1 });
    expect(await userTurn(cfg, "gateway/routed-a")).toBe(200);
    hosts = [];
    expect((await search(cfg)).status).toBe(403);
    expect(hosts).toEqual([]);
    expect(isAccountNeedsReauth("stored")).toBe(false);
  });

  test("pool-only exclusion cannot trigger the paid hard-lock fallback", async () => {
    const cfg = config({ apiKeys: [{ id: "principal-a", name: "scoped", key: "ocx_data_" + "s".repeat(40),
      createdAt: "2026-01-01T00:00:00.000Z", allowedProviders: ["gateway", "exa"] }],
      codexPool: { poolOnly: true }, codexAccounts: [] } as Partial<OcxConfig>);
    expect(await userTurn(cfg, "gateway/routed-a")).toBe(200);
    hosts = [];
    expect((await search(cfg)).status).toBe(403);
    expect(hosts).toEqual([]);
  });

  test("a key scoped away from the named backend gets its scope denial, never the backend", async () => {
    const cfg = config({ apiKeys: [{ id: "principal-a", name: "scoped", key: "ocx_data_" + "s".repeat(40),
      createdAt: "2026-01-01T00:00:00.000Z", allowedProviders: ["gateway"] }] } as Partial<OcxConfig>);
    expect(await userTurn(cfg, "gateway/routed-a")).toBe(200);
    hosts = [];
    const result = await search(cfg);
    expect(result.status).toBe(403);
    expect(hosts).not.toContain("api.exa.ai");
  });

  test("a disabled backend or one missing its credential keeps the refusal", async () => {
    for (const sidecar of [{ backend: "exa", exaApiKey: "exa-fixture-key", enabled: false }, { backend: "exa" }]) {
      const cfg = config({ webSearchSidecar: sidecar } as Partial<OcxConfig>);
      await userTurn(cfg, "gateway/routed-a");
      hosts = [];
      expectRefusedWithoutBackend(await search(cfg));
      resetHardLockSessionProvenanceForTests();
    }
  });

  test("a failing named backend reports its own failure", async () => {
    const cfg = config();
    await userTurn(cfg, "gateway/routed-a");
    hosts = [];
    exaStatus = 500;
    const result = await search(cfg);
    expect(result.status).toBe(502);
    expect(result.text).toContain("exa web search failed");
    expect(hosts).toEqual(["api.exa.ai"]);
  });
});
