import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { handleResponses } from "../../src/server/responses";
import { handleSearch } from "../../src/server/search";
import { captureMainQuotaWriter, clearMainAccountInfoCache, observeMainQuotaIdentity } from "../../src/codex/main-account-cache";
import { clearAccountQuota, setAccountQuotaFromParsed } from "../../src/codex/quota";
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

beforeEach(() => {
  hosts = [];
  globalThis.fetch = (async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    hosts.push(url.hostname);
    if (url.hostname === "api.exa.ai") {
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
const turnMetadata = (thread: string) => JSON.stringify({ request_kind: "turn", thread_source: "user", thread_id: thread });

async function userTurn(cfg: OcxConfig, model: string, thread = "thread-a"): Promise<number> {
  const response = await handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", session_id: "search-session", "thread-id": thread, "x-codex-turn-metadata": turnMetadata(thread) },
    body: JSON.stringify({ model, stream: false, input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }] }),
  }), cfg, { model: "", provider: "" }, { admission: ADMISSION } as never);
  await response.text();
  return response.status;
}

async function search(cfg: OcxConfig, thread = "thread-a", model = "gpt-5.3") {
  const response = await handleSearch(new Request("http://localhost/v1/alpha/search", {
    method: "POST",
    headers: { "content-type": "application/json", "x-codex-turn-metadata": turnMetadata(thread) },
    body: JSON.stringify({ id: "search-1", model, commands: { search_query: [{ q: "routed search" }] } }),
  }), cfg, { model: "", provider: "" }, undefined, ADMISSION);
  return { status: response.status, text: await response.text() };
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
});
