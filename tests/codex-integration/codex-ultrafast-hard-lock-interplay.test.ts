import { afterEach, beforeEach, expect, test } from "bun:test";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { captureMainQuotaWriter, clearMainAccountInfoCache, observeMainQuotaIdentity } from "../../src/codex/main-account-cache";
import { getMainAccountHardLockStatus } from "../../src/codex/main-account-hard-lock";
import { ULTRA_FAST_UNAVAILABLE_MESSAGE, resetCodexModelEntitlementCacheForTests } from "../../src/codex/model-entitlements";
import { clearAccountQuota, setAccountQuotaFromParsed } from "../../src/codex/quota";
import { clearFallbackEventsForTests } from "../../src/routing/fallback-policy";
import { closeRequestHistoryIndex } from "../../src/routing/history/indexer";
import { handleResponses } from "../../src/server/responses";
import { handleResponsesCompact } from "../../src/server/responses/compact";
import { resetHardLockSessionProvenanceForTests } from "../../src/server/responses/hard-lock-session-provenance";
import type { OcxConfig } from "../../src/types";
import { bindStoredCodexPoolRoutingForTests } from "../helpers/codex-pool-routing";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { createTempHome, type TempHome } from "../helpers/temp-home";

const originalFetch = globalThis.fetch;
const principal = { kind: "configured", keyId: "principal-a", source: "dedicated", contextPrincipalId: "principal-a" } as const;
const headers = { "content-type": "application/json", session_id: "side-session", "thread-id": "thread-a" };
const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }];
let home: TempHome;
let releaseSpendHome: () => void;
let sends: Array<{ host: string; model: unknown; auth: string | null; tier: unknown }>;

function config(): OcxConfig {
  return { defaultProvider: "openai", providers: {
    openai: { adapter: "openai-responses", authMode: "forward", codexAccountMode: "pool", baseUrl: "https://chatgpt.com/backend-api/codex" },
    gateway: { adapter: "openai-responses", authMode: "key", apiKey: "fixture-key", baseUrl: "https://gateway.example.test/v1" },
  }, codexAccounts: [], ultraFastAccountIds: [] } as OcxConfig;
}
function mainQuota(weeklyPercent: number) {
  const writer = captureMainQuotaWriter("fixture-main");
  if (!writer) throw new Error("missing main quota identity");
  setAccountQuotaFromParsed("__main__", { weeklyPercent }, undefined, writer);
}
function request(path: string, body: object, extraHeaders: Record<string, string> = {}) {
  return new Request(`http://localhost/v1/responses${path}`, { method: "POST", headers: { ...headers, ...extraHeaders }, body: JSON.stringify(body) });
}
beforeEach(() => {
  home = createTempHome("ocx-ultrafast-lock-");
  releaseSpendHome = acquireOwnedSpendHome();
  bindStoredCodexPoolRoutingForTests();
  clearAccountQuota(); clearMainAccountInfoCache(); clearFallbackEventsForTests(); resetHardLockSessionProvenanceForTests();
  resetCodexModelEntitlementCacheForTests();
  observeMainQuotaIdentity("fixture-main"); mainQuota(100);
  sends = [];
  globalThis.fetch = (async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    if (url.pathname.includes("models")) return Response.json({ models: [{ slug: "gpt-5.3", supported_in_api: true, service_tiers: [{ id: "ultrafast" }] }] });
    if (url.pathname.includes("usage")) return Response.json({ rate_limit: { primary_window: { used_percent: 10 } } });
    const body = JSON.parse(typeof init?.body === "string" ? init.body : await req.text());
    sends.push({ host: url.hostname, model: body.model, tier: body.service_tier, auth: new Headers(init?.headers ?? req.headers).get("authorization") });
    return Response.json({ id: "resp_fixture", status: "completed", model: body.model, output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } });
  }) as typeof fetch;
});
afterEach(async () => {
  releaseSpendHome(); closeRequestHistoryIndex(); clearAccountQuota(); clearMainAccountInfoCache(); clearFallbackEventsForTests();
  resetHardLockSessionProvenanceForTests(); resetCodexModelEntitlementCacheForTests(); globalThis.fetch = originalFetch;
  await home.removeAfterBackgroundWork();
});

test("locked main reroutes Ultra Fast native compact for a routed session", async () => {
  const cfg = config();
  expect(getMainAccountHardLockStatus(cfg).state).toBe("blocked");
  const turn = await handleResponses(request("", { model: "gateway/routed-a", stream: false, input }, { "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn", thread_source: "user" }) }), cfg, { model: "", provider: "" }, { admission: principal } as never);
  expect(turn.status).toBe(200); await turn.text(); sends = [];
  const compact = await handleResponsesCompact(request("/compact", { model: "gpt-5.3", service_tier: "ultrafast", input }), cfg, { model: "", provider: "" }, undefined, principal as never);
  const text = await compact.text();
  expect(compact.status).toBe(200);
  expect(text).not.toContain(ULTRA_FAST_UNAVAILABLE_MESSAGE);
  expect(sends.map(({ host, model }) => [host, model])).toEqual([["gateway.example.test", "routed-a"]]);
});

test("native Ultra Fast compact with no eligible accounts is refused before a send", async () => {
  const cfg = config(); mainQuota(10);
  expect(getMainAccountHardLockStatus(cfg).state).not.toBe("blocked");
  const compact = await handleResponsesCompact(request("/compact", { model: "gpt-5.3", service_tier: "ultrafast", input }), cfg, { model: "", provider: "" }, undefined, principal as never);
  expect(await compact.text()).toContain(ULTRA_FAST_UNAVAILABLE_MESSAGE);
  expect(compact.status).toBeGreaterThanOrEqual(400);
  expect(sends).toEqual([]);
});

test("locked main serves native Ultra Fast generation with an eligible pool account", async () => {
  const cfg = config();
  cfg.codexAccounts = [{ id: "pool-a", email: "pool-a@example.test", isMain: false }];
  cfg.activeCodexAccountId = "pool-a"; cfg.ultraFastAccountIds = ["pool-a"];
  saveCodexAccountCredential("pool-a", { accessToken: "pool-token", refreshToken: "pool-refresh", expiresAt: Date.now() + 300_000, chatgptAccountId: "pool-workspace" });
  setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
  expect(getMainAccountHardLockStatus(cfg).state).toBe("blocked");
  const response = await handleResponses(request("", { model: "gpt-5.3", service_tier: "ultrafast", stream: false, input }, { "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn", thread_source: "user" }) }), cfg, { model: "", provider: "" }, { admission: principal } as never);
  const text = await response.text();
  expect({ status: response.status, text }).toMatchObject({ status: 200 });
  expect(sends).toHaveLength(1);
  expect(sends[0]).toMatchObject({ host: "chatgpt.com", auth: "Bearer pool-token", model: "gpt-5.3", tier: "ultrafast" });
});
