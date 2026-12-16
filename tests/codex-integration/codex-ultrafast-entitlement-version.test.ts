import { beforeEach, expect, test } from "bun:test";
import { pinnedNativeModelRows } from "../../src/codex/catalog/pinned-models";
import { bindStoredCodexPoolRoutingForTests, registerCodexPoolRowForTests } from "../helpers/codex-pool-routing";
import { GATED_MODEL_CLIENT_VERSION_FLOOR, ULTRA_FAST_CLIENT_VERSION_FLOOR, compareClientVersionsForTests,
  memoizeRuntimeVersionForTests, resolveCodexEntitlementClientVersion, seedCodexModelEntitlementsForTests,
  resetCodexModelEntitlementCacheForTests, resolveCodexModelEntitlements, ultraFastEntitlementClientVersion } from "../../src/codex/model-entitlements";

beforeEach(() => { resetCodexModelEntitlementCacheForTests(); bindStoredCodexPoolRoutingForTests(); });

test("Ultra Fast uses a trusted floor even when caller versions exhaust the miss budget", async () => {
  const accountId = registerCodexPoolRowForTests("fixture-ultra-version");
  const credentials = [{ accountId, accessToken: "fixture-token", chatgptAccountId: "fixture-account", credentialIdentity: "fixture-identity" }];
  const seen: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    const version = new URL(String(input)).searchParams.get("client_version")!; seen.push(version);
    return Response.json({ models: [{ slug: "gpt-6.2-sol", supported_in_api: true,
      service_tiers: compareClientVersionsForTests(version, "0.166.0") >= 0 ? [{ id: "ultrafast" }] : [] }] });
  }) as typeof fetch;
  const base = { credentials, fetcher, now: 1000, loadPersistedRuntime: () => null };
  for (let i = 0; i < 4; i++) await resolveCodexModelEntitlements({ codexAccounts: [] }, { ...base, clientVersion: `0.${400 + i}.0` });
  const refused = await resolveCodexModelEntitlements({ codexAccounts: [] }, { ...base, clientVersion: "0.499.0" });
  expect(refused.confirmedAccountIds.has(accountId)).toBe(false);
  const snapshot = await resolveCodexModelEntitlements({ codexAccounts: [] }, { ...base, ultraFast: true, clientVersion: "0.999.0" });
  expect(snapshot.ultraFastModelsByAccount.get(accountId)?.has("gpt-6.2-sol")).toBe(true);
  expect(seen.at(-1)).toBe(ultraFastEntitlementClientVersion(GATED_MODEL_CLIENT_VERSION_FLOOR));
  expect(compareClientVersionsForTests(ULTRA_FAST_CLIENT_VERSION_FLOOR, "0.166.0")).toBeGreaterThanOrEqual(0);
  expect(compareClientVersionsForTests(ULTRA_FAST_CLIENT_VERSION_FLOOR, GATED_MODEL_CLIENT_VERSION_FLOOR)).toBeGreaterThanOrEqual(0);
});

test("caller versions cannot evict either locally trusted cache key", async () => {
  memoizeRuntimeVersionForTests(() => null, Date.now());
  const runtime = resolveCodexEntitlementClientVersion(), ultra = ultraFastEntitlementClientVersion(runtime);
  expect(runtime).not.toBe(ultra);
  const accountId = registerCodexPoolRowForTests("fixture-cache");
  const credentials = [{ accountId, accessToken: "fixture-token", chatgptAccountId: "fixture-account", credentialIdentity: "fixture-identity" }];
  for (const version of [runtime, ultra, "0.400.0", "0.401.0", "0.402.0", "0.403.0"])
    seedCodexModelEntitlementsForTests(accountId, ["gpt-6.2-sol"], Date.now(), version, "fixture-identity");
  let fetches = 0;
  const fetcher = (async () => { fetches++; return Response.json({ models: [] }); }) as typeof fetch;
  for (const version of [runtime, ultra]) {
    const snapshot = await resolveCodexModelEntitlements({ codexAccounts: [] }, { credentials, fetcher, clientVersion: version });
    expect(snapshot.confirmedAccountIds.has(accountId)).toBe(true);
  }
  expect(fetches).toBe(0);
});

test("Ultra Fast floor covers every pinned model version", () => {
  for (const row of pinnedNativeModelRows()) {
    if (typeof row.minimal_client_version !== "string") continue;
    expect(compareClientVersionsForTests(ULTRA_FAST_CLIENT_VERSION_FLOOR, row.minimal_client_version)).toBeGreaterThanOrEqual(0);
  }
  expect(ultraFastEntitlementClientVersion("9.0.0")).toBe("9.0.0");
});
