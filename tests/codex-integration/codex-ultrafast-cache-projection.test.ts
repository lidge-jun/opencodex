import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { readCodexAccountRecord, saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearAccountQuota, setAccountQuotaFromParsed } from "../../src/codex/quota";
import { closeRequestHistoryIndex } from "../../src/routing/history/indexer";
import { handleResponses } from "../../src/server/responses";
import { addFinalRequestLog, type RequestLogContext, type RequestLogEntry } from "../../src/server/request-log";
import { normalizeUsageEntryForTest } from "../../src/usage/log";
import { modelTitle } from "../../gui/src/pages/logs-model-title";
import { cachedCodexDaybreakModelOptions, cachedCodexUltraFastModelsByAccount, memoizeRuntimeVersionForTests,
  resetCodexModelEntitlementCacheForTests, resolveCodexEntitlementClientVersion, resolveCodexModelEntitlements,
  seedCodexModelEntitlementsForTests, ultraFastEntitlementClientVersion } from "../../src/codex/model-entitlements";
import { setDraining } from "../../src/server/lifecycle";
import type { OcxConfig } from "../../src/types";
import { bindStoredCodexPoolRoutingForTests } from "../helpers/codex-pool-routing";
import { createTempHome, type TempHome } from "../helpers/temp-home";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";

let home: TempHome;
const model = "gpt-6.2-sol";
const fetcher = (async () => Response.json({ models: [
  { slug: model, supported_in_api: true, service_tiers: [{ id: "ultrafast" }], available_access_programs: { cyber: ["daybreak_blue"] } },
  { slug: "gpt-daybreak-blue-latest", supported_in_api: true },
] })) as typeof fetch;
const config = (ids: string[]): OcxConfig => ({ defaultProvider: "openai", providers: {
  openai: { adapter: "openai-responses", authMode: "forward", codexAccountMode: "pool" },
}, codexAccounts: ids.map(id => ({ id, email: `${id}@example.test`, isMain: false })) } as OcxConfig);
function credential(id: string) {
  saveCodexAccountCredential(id, { accessToken: `access-${id}`, refreshToken: `refresh-${id}`,
    chatgptAccountId: `account-${id}`, expiresAt: Date.now() + 3_600_000 });
  return { accountId: id, accessToken: `access-${id}`, chatgptAccountId: `account-${id}`,
    credentialIdentity: `pool:${readCodexAccountRecord(id)!.generation}:account-${id}` };
}
beforeEach(() => {
  home = createTempHome("ocx-ultrafast-cache-");
  bindStoredCodexPoolRoutingForTests();
  resetCodexModelEntitlementCacheForTests();
  memoizeRuntimeVersionForTests(() => null, Date.now());
});
afterEach(async () => {
  setDraining(false);
  resetCodexModelEntitlementCacheForTests();
  await home.removeAfterBackgroundWork();
});

test("projection includes only current, unexpired entries at the trusted Ultra Fast version", async () => {
  const ids = ["current", "stale", "expired", "other-version"];
  const credentials = ids.map(credential);
  const cfg = config(ids);
  for (const entry of credentials.slice(0, 3)) {
    await resolveCodexModelEntitlements(cfg, { credentials: [entry], fetcher, ultraFast: true,
      now: entry.accountId === "expired" ? Date.now() - 600_000 : Date.now() });
  }
  await resolveCodexModelEntitlements(cfg, { credentials: [credentials[3]!], fetcher, clientVersion: "0.400.0" });
  saveCodexAccountCredential("stale", { accessToken: "replacement", refreshToken: "replacement-refresh",
    chatgptAccountId: "replacement-account", expiresAt: Date.now() + 3_600_000 });
  expect([...cachedCodexUltraFastModelsByAccount(cfg)]).toEqual([["current", [model]]]);
});

test("native main projection requires the current bearer and an available profile claim", async () => {
  mkdirSync(home.codexHome, { recursive: true });
  const install = (access: string) => writeFileSync(`${home.codexHome}/auth.json`, JSON.stringify({
    tokens: { access_token: access, account_id: "main-account" },
  }));
  install("main-token-a");
  const cfg = config([]);
  const main = { accountId: "__main__", accessToken: "main-token-a", chatgptAccountId: "main-account", credentialIdentity: "main:main-account" };
  await resolveCodexModelEntitlements(cfg, { credentials: [main], fetcher, ultraFast: true });
  expect(cachedCodexUltraFastModelsByAccount(cfg).get("__main__")).toEqual([model]);
  setDraining(true);
  expect(cachedCodexUltraFastModelsByAccount(cfg).has("__main__")).toBe(false);
  setDraining(false);
  install("main-token-b");
  expect(cachedCodexUltraFastModelsByAccount(cfg).has("__main__")).toBe(false);
});

test("caller version churn preserves the runtime Daybreak projection", async () => {
  const entry = credential("daybreak");
  const cfg = config([entry.accountId]);
  const runtime = resolveCodexEntitlementClientVersion();
  const ultra = ultraFastEntitlementClientVersion(runtime);
  expect(runtime).not.toBe(ultra);
  await resolveCodexModelEntitlements(cfg, { credentials: [entry], fetcher, clientVersion: runtime });
  await resolveCodexModelEntitlements(cfg, { credentials: [entry], fetcher, ultraFast: true });
  for (let i = 0; i < 4; i++) seedCodexModelEntitlementsForTests(entry.accountId, [model], Date.now(), `0.${400 + i}.0`, entry.credentialIdentity);
  expect(cachedCodexDaybreakModelOptions(cfg)).toEqual([model]);
  expect(cachedCodexUltraFastModelsByAccount(cfg).get(entry.accountId)).toEqual([model]);
});

test.each([false, true])("a default echo leaves forwarded Ultrafast unconfirmed and the next dispatch intact (stream=%s)", async stream => {
  credential("pool-a");
  const cfg = config(["pool-a"]);
  cfg.ultraFastTier = true;
  cfg.activeCodexAccountId = "pool-a";
  cfg.ultraFastAccountIds = ["pool-a"];
  setAccountQuotaFromParsed("pool-a", { weeklyPercent: 10 });
  const releaseSpend = acquireOwnedSpendHome();
  const originalFetch = globalThis.fetch;
  const sends: Array<{ tier: unknown; authorization: string | null }> = [];
  globalThis.fetch = (async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    if (url.pathname.includes("models")) return fetcher(input, init);
    if (url.pathname.includes("usage")) return Response.json({ rate_limit: { primary_window: { used_percent: 10 } } });
    const body = JSON.parse(typeof init?.body === "string" ? init.body : await req.text());
    sends.push({ tier: body.service_tier, authorization: new Headers(init?.headers ?? req.headers).get("authorization") });
    const response = { id: "resp_fixture", object: "response", status: "completed", model,
      service_tier: "default", output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
    return new Response(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`,
      { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
  try {
    const dispatch = async () => {
      const log: RequestLogContext = { model: "", provider: "" };
      const response = await handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ model, service_tier: "ultrafast", stream, input: "hello" }),
      }), cfg, log, {});
      expect(response.status).toBe(200);
      await response.text();
      return log;
    };
    const first = await dispatch();
    expect(cachedCodexUltraFastModelsByAccount(cfg).get("pool-a")).toEqual([model]);
    await dispatch();
    expect(cachedCodexUltraFastModelsByAccount(cfg).get("pool-a")).toEqual([model]);
    expect(sends).toEqual([
      { tier: "ultrafast", authorization: "Bearer access-pool-a" },
      { tier: "ultrafast", authorization: "Bearer access-pool-a" },
    ]);
    let entry: RequestLogEntry | undefined;
    addFinalRequestLog("ultrafast-echo", Date.now(), first, 200, undefined, value => { entry = value; });
    const row = normalizeUsageEntryForTest(JSON.parse(JSON.stringify(entry)));
    expect(row.tierOutcome).toEqual(first.activeAttempt?.tierOutcome);
    expect(row.attempts?.[0]?.tierOutcome).toEqual(row.tierOutcome);
    expect(row.tierOutcome).toMatchObject({
      wireKind: "service-tier", wireValue: "ultrafast", responseServiceTier: "default",
      responseTierAuthoritative: false, fastOutcome: "unknown", confirmation: "unknown",
    });
    expect(row.tierOutcome?.canonical).toBeUndefined();
    expect(row.tierOutcome?.fastDowngradeReason).toBeUndefined();
    const title = modelTitle(row, ((key: string) => key.split(".").pop()!) as never);
    expect(title).toContain("responseTier=default (unknown)");
    expect(title).not.toContain("wire-unavailable");
  } finally {
    globalThis.fetch = originalFetch;
    releaseSpend();
    closeRequestHistoryIndex();
    clearAccountQuota();
  }
});
