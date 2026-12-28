import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as authCollision from "../../src/codex/auth-collision";
import { CodexModelAvailabilityError, createCodexAuthDispatchGuard, resolveCodexAuthContext } from "../../src/codex/auth-context";
import { setMainAccountPlan } from "../../src/codex/main-account";
import { callerOwnedUltraFastEligibility } from "../../src/codex/request-owned-main-pin";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { captureMainQuotaWriter, clearMainAccountInfoCache, observeMainQuotaCredential, observeMainQuotaIdentity } from "../../src/codex/main-account-cache";
import { getMainAccountHardLockStatus } from "../../src/codex/main-account-hard-lock";
import { ULTRA_FAST_UNAVAILABLE_MESSAGE, resetCodexModelEntitlementCacheForTests } from "../../src/codex/model-entitlements";
import { clearAccountQuota, setAccountQuotaFromParsed } from "../../src/codex/quota";
import { clearFallbackEventsForTests } from "../../src/routing/fallback-policy";
import { closeRequestHistoryIndex } from "../../src/routing/history/indexer";
import { handleResponses } from "../../src/server/responses";
import { linkAdvisorPlanConfig } from "../../src/server/responses/advisor-plan-slot";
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
let rosterGrant: boolean;

function config(): OcxConfig {
  return { defaultProvider: "openai", providers: {
    openai: { adapter: "openai-responses", authMode: "forward", codexAccountMode: "pool", baseUrl: "https://chatgpt.com/backend-api/codex" },
    gateway: { adapter: "openai-responses", authMode: "key", apiKey: "fixture-key", baseUrl: "https://gateway.example.test/v1" },
  }, codexAccounts: [], ultraFastAccountIds: [] } as OcxConfig;
}
function mainQuota(weeklyPercent: number) {
  const writer = captureMainQuotaWriter("fixture-main");
  if (!writer) throw new Error("missing main quota identity");
  setAccountQuotaFromParsed("__main__", { weeklyPercent, weeklyResetAt: Math.floor(Date.now() / 1000) + 3600 }, undefined, writer);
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
  sends = []; rosterGrant = true;
  globalThis.fetch = (async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    if (url.pathname.includes("models")) return Response.json({ models: [{ slug: "gpt-5.3", supported_in_api: true, service_tiers: rosterGrant ? [{ id: "ultrafast" }] : [] }] });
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
  expect(sends[0]?.tier).toBe("ultrafast");
});

test("caller-owned Ultra Fast ignores unrelated main quota and never reads stored credentials", async () => {
  setMainAccountPlan(null);
  const read = spyOn(authCollision, "readCodexTokens").mockImplementation(() => { throw new Error("stored main read"); });
  try {
    const cfg = config(); cfg.ultraFastAccountIds = ["__main__"];
    const callerHeaders = new Headers({ authorization: "Bearer caller-owned" });
    const eligible = callerOwnedUltraFastEligibility(callerHeaders, cfg, "gpt-5.3", true);
    expect(await eligible()).toBe(true);
    const guard = createCodexAuthDispatchGuard({ kind: "main", accountId: null, ultraFast: true }, cfg, "gpt-5.3");
    expect(guard).toBeDefined();
    expect(() => guard!(callerHeaders)).not.toThrow();
    expect(read).not.toHaveBeenCalled();
  } finally { read.mockRestore(); }
});

test("caller-owned Ultra Fast respects quota bound to the same observed credential", async () => {
  const cfg = config(); cfg.ultraFastAccountIds = ["__main__"];
  observeMainQuotaCredential("caller-owned", "fixture-main");
  const headers = new Headers({ authorization: "Bearer caller-owned", "chatgpt-account-id": "fixture-main" });
  expect(await callerOwnedUltraFastEligibility(headers, cfg, "gpt-5.3", true)()).toBe(false);
  const guard = createCodexAuthDispatchGuard({ kind: "main", accountId: null, ultraFast: true }, cfg, "gpt-5.3");
  expect(() => guard!(headers)).toThrow(CodexModelAvailabilityError);
});

test("Ultra Fast dispatch observes updated quota without changing standard credit dispatch", async () => {
  const cfg = config();
  cfg.codexAccounts = [{ id: "pool-a", email: "pool-a@example.test", isMain: false }];
  cfg.activeCodexAccountId = "pool-a";
  cfg.ultraFastAccountIds = ["pool-a"];
  cfg.creditCodexAccountIds = ["pool-a"];
  saveCodexAccountCredential("pool-a", { accessToken: "pool-token", refreshToken: "pool-refresh", expiresAt: Date.now() + 60 * 60_000, chatgptAccountId: "pool-workspace" });
  const weeklyResetAt = Math.floor(Date.now() / 1000) + 3600;
  setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10, weeklyResetAt });
  const modelsByAccount = new Map([["pool-a", new Set(["gpt-5.3"])]]);
  const context = await resolveCodexAuthContext(new Headers(), cfg, "pool", {
    modelId: "gpt-5.3", serviceTier: "ultrafast", primeCodexPoolQuotas: async () => {},
    resolveCodexModelEntitlements: async () => ({
      modelsByAccount, ultraFastModelsByAccount: modelsByAccount, confirmedAccountIds: new Set(["pool-a"]),
      credentialIdentities: new Map<string, string>(), clientVersionByAccount: new Map<string, string>(),
    }),
  });
  expect(context).toMatchObject({ kind: "pool", accountId: "pool-a", ultraFast: true });
  const guard = createCodexAuthDispatchGuard(context, cfg, "gpt-5.3");
  expect(() => guard!(new Headers())).not.toThrow();

  setAccountQuotaFromParsed("pool-a", {
    weeklyPercent: 100,
    weeklyResetAt,
    credits: { hasCredits: true, balance: 5, allowed: true, observedAt: Date.now() },
  });
  expect(() => guard!(new Headers())).toThrow(CodexModelAvailabilityError);

  const standard = { ...context, ultraFast: undefined };
  cfg.ultraFastAccountIds = [];
  const standardGuard = createCodexAuthDispatchGuard(standard, cfg, "gpt-5.3");
  expect(() => standardGuard!(new Headers())).not.toThrow();
});

test("a request-scoped Responses config uses the managed Ultra Fast policy at dispatch", async () => {
  const cfg = config();
  cfg.codexAccounts = [{ id: "pool-a", email: "pool-a@example.test", isMain: false }];
  cfg.activeCodexAccountId = "pool-a";
  cfg.ultraFastAccountIds = ["pool-a"];
  saveCodexAccountCredential("pool-a", { accessToken: "pool-token", refreshToken: "pool-refresh", expiresAt: Date.now() + 60 * 60_000, chatgptAccountId: "pool-workspace" });
  setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
  const view = linkAdvisorPlanConfig(cfg, { ...cfg });

  const response = await handleResponses(
    request("", { model: "gpt-5.3", service_tier: "ultrafast", stream: false, input }),
    view,
    { model: "", provider: "" },
    {
      admission: principal,
      codexAuthPolicy: cfg,
      onCodexAuthContextResolved(context) {
        expect(context).toMatchObject({ kind: "pool", accountId: "pool-a", ultraFast: true });
        cfg.ultraFastAccountIds = [];
      },
    },
  );
  expect(view.ultraFastAccountIds).toEqual(["pool-a"]);
  expect(response.status).toBe(429);
  expect(await response.text()).toContain(ULTRA_FAST_UNAVAILABLE_MESSAGE);
  expect(sends).toEqual([]);
});

test.each([
  { tier: "ultrafast", allow: false, host: "gateway.example.test" },
  { tier: "ultrafast", allow: true, host: "chatgpt.com" },
  { tier: undefined, allow: false, host: "chatgpt.com" },
  { tier: "ultrafast", allow: true, host: "gateway.example.test", noGrant: true },
])("hard-lock fallback considers tier eligibility: $tier allow=$allow noGrant=$noGrant", async ({ tier, allow, host, noGrant }) => {
  rosterGrant = !noGrant;
  const cfg = config();
  cfg.codexMainAccountHardLockFallback = { model: "gateway/routed-a" };
  cfg.codexAccounts = [{ id: "pool-a", email: "pool-a@example.test", isMain: false }];
  cfg.activeCodexAccountId = "pool-a"; cfg.ultraFastAccountIds = allow ? ["pool-a"] : [];
  saveCodexAccountCredential("pool-a", { accessToken: "pool-token", refreshToken: "pool-refresh", expiresAt: Date.now() + 60 * 60_000, chatgptAccountId: "pool-workspace" });
  setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
  const response = await handleResponses(request("", { model: "gpt-5.3", service_tier: tier, stream: false, input }), cfg, { model: "", provider: "" }, { admission: principal } as never);
  const body = await response.text();
  expect({ status: response.status, body }).toMatchObject({ status: 200 });
  expect(sends[0]?.host).toBe(host);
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
  saveCodexAccountCredential("pool-a", { accessToken: "pool-token", refreshToken: "pool-refresh", expiresAt: Date.now() + 60 * 60_000, chatgptAccountId: "pool-workspace" });
  setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
  expect(getMainAccountHardLockStatus(cfg).state).toBe("blocked");
  const response = await handleResponses(request("", { model: "gpt-5.3", service_tier: "ultrafast", stream: false, input }, { "x-codex-turn-metadata": JSON.stringify({ request_kind: "turn", thread_source: "user" }) }), cfg, { model: "", provider: "" }, { admission: principal } as never);
  const text = await response.text();
  expect({ status: response.status, text }).toMatchObject({ status: 200 });
  expect(sends).toHaveLength(1);
  expect(sends[0]).toMatchObject({ host: "chatgpt.com", auth: "Bearer pool-token", model: "gpt-5.3", tier: "ultrafast" });
});

test.each([
  { model: "gpt-5.3", tier: "ultrafast" },
  { model: "gpt-6-astra-minor", tier: undefined },
])("failed $model retains the first response when no alternate is eligible", async ({ model, tier }) => {
  const cfg = config();
  cfg.codexAccounts = [{ id: "pool-a", email: "pool-a@example.test", isMain: false }];
  cfg.activeCodexAccountId = "pool-a"; cfg.ultraFastAccountIds = ["pool-a"];
  saveCodexAccountCredential("pool-a", { accessToken: "pool-token", refreshToken: "pool-refresh", expiresAt: Date.now() + 60 * 60_000, chatgptAccountId: "pool-workspace" });
  setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
  globalThis.fetch = (async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    if (new URL(req.url).pathname.includes("models")) return Response.json({ models: [{ slug: model, supported_in_api: true, service_tiers: [{ id: "ultrafast" }] }] });
    if (new URL(req.url).pathname.includes("usage")) return Response.json({ rate_limit: { primary_window: { used_percent: 10 } } });
    return Response.json({ error: { message: "fixture first failure", type: "server_error" } }, { status: 503 });
  }) as typeof fetch;
  const response = await handleResponses(request("", { model, service_tier: tier, stream: false, input }), cfg, { model: "", provider: "" }, { admission: principal } as never);
  expect(response.status).toBe(503);
  expect(await response.text()).toContain("fixture first failure");
});
