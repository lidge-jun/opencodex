import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCodexAccountRecord, saveCodexAccountCredential } from "../../src/codex/account-store";
import { resetMainCodexAccountIdentityTrackingForTests } from "../../src/codex/account-lifecycle";
import { captureMainQuotaWriter, clearMainAccountInfoCache, observeMainQuotaCredential, observeMainQuotaIdentity } from "../../src/codex/main-account-cache";
import { cachedDeniedCodexAccountIdsForModel, clearCodexModelDenialEvidence, recordCodexModelDenialEvidence, resetCodexModelEntitlementCacheForTests } from "../../src/codex/model-entitlements";
import * as refusalRead from "../../src/codex/auth-api/main-hard-lock-refusal-read";
import { applyMainHardLockFallbackOverride } from "../../src/server/responses/main-hard-lock-routing";
import { clearAccountQuota, setAccountQuotaFromParsed } from "../../src/codex/quota";
import { clearCodexUpstreamHealth, clearThreadAccountMap } from "../../src/codex/routing";
import { handleResponses } from "../../src/server/responses";
import type { OcxConfig } from "../../src/types";
import { fakeChatGptJwt } from "../helpers/fake-chatgpt-jwt";
import { drainAndRemoveFixtureRoots } from "../helpers/fixture-teardown";
import { removeTreeAfterBackgroundWork } from "../helpers/remove-tree";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";

const MODEL = "gpt-5.5";
const MAIN = "interplay-main";
const POOLS = ["interplay-a", "interplay-b"] as const;
const mainToken = fakeChatGptJwt({ exp: Math.floor(Date.now() / 1000) + 86400,
  "https://api.openai.com/auth": { chatgpt_account_id: MAIN } });
const originalFetch = globalThis.fetch;
let home: string;
let previousHome: string | undefined;
let previousCodexHome: string | undefined;
let releaseSpendHome: (() => void) | undefined;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  previousCodexHome = process.env.CODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-refusal-lock-"));
  process.env.OPENCODEX_HOME = home;
  process.env.CODEX_HOME = home;
  releaseSpendHome = acquireOwnedSpendHome();
  clearAccountQuota();
  clearMainAccountInfoCache();
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  resetMainCodexAccountIdentityTrackingForTests();
  resetCodexModelEntitlementCacheForTests();
  observeMainQuotaIdentity(MAIN);
  observeMainQuotaCredential(mainToken, MAIN);
  for (const id of POOLS) saveCodexAccountCredential(id, {
    accessToken: `access-${id}`, refreshToken: `refresh-${id}`,
    expiresAt: Date.now() + 3600_000, chatgptAccountId: `account-${id}`,
  });
});

afterEach(async () => {
  releaseSpendHome?.();
  globalThis.fetch = originalFetch;
  clearAccountQuota();
  clearMainAccountInfoCache();
  clearCodexUpstreamHealth();
  clearThreadAccountMap();
  resetMainCodexAccountIdentityTrackingForTests();
  resetCodexModelEntitlementCacheForTests();
  await drainAndRemoveFixtureRoots({ roots: [{ path: home, remove: removeTreeAfterBackgroundWork }],
    restoreEnvironment: () => {
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = previousHome;
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousCodexHome;
    } });
});

function setup(blocked: boolean, refused: readonly string[]): void {
  const writer = captureMainQuotaWriter(MAIN);
  if (!writer) throw new Error("missing fixture main identity");
  setAccountQuotaFromParsed("__main__", { shortPercent: blocked ? 99 : 20,
    shortResetAt: Math.floor(Date.now() / 1000) + 3600, shortWindowSeconds: 18000, weeklyPercent: 18 }, undefined, writer);
  for (const id of refused) recordCodexModelDenialEvidence(id, MODEL, readCodexAccountRecord(id)!.generation);
  expect(cachedDeniedCodexAccountIdsForModel(MODEL)).toEqual(new Set(refused));
}

async function dispatch(fallback = false, overrides: Partial<OcxConfig> = {}): Promise<{ response: Response; sends: Array<{ auth: string | null; model: string; host: string }> }> {
  const sends: Array<{ auth: string | null; model: string; host: string }> = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    if (!url.pathname.endsWith("/responses")) return new Response(null, { status: 404 });
    const model = JSON.parse(String(init?.body)).model as string;
    sends.push({ auth: new Headers(init?.headers).get("authorization"), model, host: url.host });
    return Response.json({ id: "resp_interplay", status: "completed", model,
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } });
  }) as typeof fetch;
  const config = {
    defaultProvider: "openai", autoSwitchThreshold: 0,
    ...(fallback ? { codexMainAccountHardLockFallback: { model: "rescue/rescue-model" } } : {}),
    providers: {
      openai: { adapter: "openai-responses", authMode: "forward", codexAccountMode: "pool", baseUrl: "https://chatgpt.com/backend-api/codex", upstreamWebsocket: false },
      rescue: { adapter: "openai-responses", authMode: "key", apiKey: "fixture-rescue-key", baseUrl: "https://rescue.example.test/v1" },
    },
    codexAccounts: POOLS.map(id => ({ id, email: `${id}@example.test`, isMain: false, plan: "pro" })),
    ...overrides,
  } as OcxConfig;
  const response = await handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${mainToken}`, "chatgpt-account-id": MAIN },
    body: JSON.stringify({ model: MODEL, stream: false, input: "hello" }),
  }), config, { model: "", provider: "" }, {});
  return { response, sends };
}

test("blocked main and all refused pool accounts return a local refusal without a send", async () => {
  setup(true, POOLS);
  const { response, sends } = await dispatch();
  expect(sends).toEqual([]);
  expect(response.status).toBe(400);
  const body = await response.json() as { error: { type: string } };
  expect(body.error.type).toBe("permission_error");
});

test("blocked main uses the pool account without an observed refusal", async () => {
  setup(true, [POOLS[0]]);
  const { response, sends } = await dispatch();
  expect(response.status).toBe(200);
  await response.text();
  expect(sends).toEqual([{ auth: `Bearer access-${POOLS[1]}`, model: MODEL, host: "chatgpt.com" }]);
});

test("unblocked main serves when every pool account is refused", async () => {
  setup(false, POOLS);
  const { response, sends } = await dispatch();
  expect(response.status).toBe(200);
  await response.text();
  expect(sends).toEqual([{ auth: `Bearer ${mainToken}`, model: MODEL, host: "chatgpt.com" }]);
});


test("blocked main reroutes to its configured fallback when all pool accounts are refused", async () => {
  setup(true, POOLS);
  const { response, sends } = await dispatch(true);
  expect(response.status).toBe(200);
  await response.text();
  expect(sends).toEqual([{ auth: "Bearer fixture-rescue-key", model: "rescue-model", host: "rescue.example.test" }]);
});

test("an eligible explicitly pinned account serves despite its observed refusal", async () => {
  setup(true, POOLS);
  const { response, sends } = await dispatch(true, { activeCodexAccountId: POOLS[0], activeCodexAccountPinned: POOLS[0] });
  expect(response.status).toBe(200);
  await response.text();
  expect(sends).toEqual([{ auth: `Bearer access-${POOLS[0]}`, model: MODEL, host: "chatgpt.com" }]);
});

test("a paused pinned account does not prevent fallback when all others refused", async () => {
  setup(true, POOLS);
  const { response, sends } = await dispatch(true, { activeCodexAccountId: POOLS[0], activeCodexAccountPinned: POOLS[0], pausedCodexAccountIds: [POOLS[0]] });
  expect(response.status).toBe(200);
  await response.text();
  expect(sends).toEqual([{ auth: "Bearer fixture-rescue-key", model: "rescue-model", host: "rescue.example.test" }]);
});

test("a refusal cleared during the refresh is rechecked before fallback", async () => {
  setup(true, POOLS);
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const refresh = spyOn(refusalRead, "refreshMainHardLockBeforeRefusal").mockImplementation(async () => {
    entered();
    await gate;
    return false;
  });
  try {
    const config = { providers: { rescue: { adapter: "openai-responses", authMode: "key", apiKey: "fixture-rescue-key", baseUrl: "https://rescue.example.test/v1" } },
      codexAccounts: POOLS.map(id => ({ id, email: `${id}@example.test`, isMain: false, plan: "pro" })),
      codexMainAccountHardLockFallback: { model: "rescue/rescue-model" } } as OcxConfig;
    const body = { model: MODEL };
    const pending = applyMainHardLockFallbackOverride(body, config);
    await started;
    clearCodexModelDenialEvidence(POOLS[0], MODEL, readCodexAccountRecord(POOLS[0])!.generation);
    expect(cachedDeniedCodexAccountIdsForModel(MODEL)).toEqual(new Set([POOLS[1]]));
    release();
    expect(await pending).toBeNull();
    expect(body.model).toBe(MODEL);
  } finally {
    release();
    refresh.mockRestore();
  }
});
