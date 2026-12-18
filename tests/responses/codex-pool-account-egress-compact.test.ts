/**
 * Native compact carries a Codex pool account's credential, so it must leave by that account's
 * route (catch-up G-012), read at the physical send: a compact moved from one pool account to
 * another by a 429 takes the second account's route.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetCodexModelEntitlementCacheForTests } from "../../src/codex/model-entitlements";
import { clearAccountNeedsReauth } from "../../src/codex/auth-api";
import { clearAccountQuota, setAccountQuotaFromParsed } from "../../src/codex/quota";
import { clearCodexUpstreamHealth, clearThreadAccountMap } from "../../src/codex/routing";
import { clearPoolRotationState } from "../../src/codex/pool-rotation";
import { bindCodexAccountEgressConfig, resetCodexAccountEgressConfigForTests } from "../../src/codex/account-egress-runtime";
import { clearPoolRecoveryState } from "../../src/routing/probe-lease";
import { handleResponsesCompact } from "../../src/server/responses";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { drainAndRemoveFixtureRoots } from "../helpers/fixture-teardown";
import { BACKGROUND_WORK_TEARDOWN_TIMEOUT_MS, removeTreeAfterBackgroundWork } from "../helpers/remove-tree";
import type { OcxConfig } from "../../src/types";
import { fakeChatGptJwt } from "../helpers/fake-chatgpt-jwt";

const PROXY_WORK = "http://127.0.0.1:9/";
const PROXY_OTHER = "http://127.0.0.1:11/";
const realFetch = globalThis.fetch;
const homeKeys = ["OPENCODEX_HOME", "CODEX_HOME"] as const;
const PROXY_ENV = ["NO_PROXY", "no_proxy", "HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"] as const;
const savedEnv = new Map<string, string | undefined>();
let home: string;
let previous: Array<string | undefined>;
let release: () => void;
function clear() {
  clearAccountQuota(); clearCodexUpstreamHealth(); clearThreadAccountMap(); clearPoolRotationState(); clearPoolRecoveryState();
  for (const id of ["work", "other"]) clearAccountNeedsReauth(id);
  resetCodexAccountEgressConfigForTests();
}
beforeEach(() => {
  for (const key of PROXY_ENV) { savedEnv.set(key, process.env[key]); delete process.env[key]; }
  home = mkdtempSync(join(tmpdir(), "ocx-compact-account-egress-"));
  previous = homeKeys.map(name => process.env[name]);
  for (const name of homeKeys) process.env[name] = home;
  release = acquireOwnedSpendHome(); clear();
  for (const id of ["work", "other"]) setAccountQuotaFromParsed(id, { weeklyPercent: 10 });
  writeFileSync(join(home, "codex-accounts.json"), JSON.stringify(Object.fromEntries(["work", "other"].map(id => [id, {
    credential: { accessToken: `${id}-access`, refreshToken: `${id}-grant`, expiresAt: Date.now() + 3_600_000, chatgptAccountId: `acc-${id}` },
    generation: 1, refreshGrantFingerprint: createHash("sha256").update(`codex-refresh-grant:${id}-grant`).digest("hex"),
  }]))));
});
afterEach(async () => {
  release(); clear();
  // Pre-route quota priming can outlive the response. Keep its mock transport until it settles.
  await drainAndRemoveFixtureRoots({ roots: [{ path: home, remove: removeTreeAfterBackgroundWork }], restoreEnvironment: () => {
    globalThis.fetch = realFetch;
    for (const key of PROXY_ENV) { const value = savedEnv.get(key); if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    homeKeys.forEach((name, i) => { if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i]; });
  } });
}, BACKGROUND_WORK_TEARDOWN_TIMEOUT_MS);
const config = (): OcxConfig => ({ port: 0, defaultProvider: "openai", activeCodexAccountId: "work", autoSwitchThreshold: 0,
  accountPoolStrategy: "round-robin", codexAccounts: [
    { id: "work", label: "work", egress: { proxy: PROXY_WORK } },
    { id: "other", label: "other", egress: { proxy: PROXY_OTHER } },
  ],
  providers: { openai: { adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex", authMode: "forward", codexAccountMode: "pool", upstreamWebsocket: false } },
} as OcxConfig);

test("a compact moved from one pool account to another by a 429 leaves by each account's own route", async () => {
  const cfg = config();
  bindCodexAccountEgressConfig(cfg);
  const sends: Array<{ account: string | null; proxy: unknown; hint: string | null; routing: string | null }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.endsWith("/responses/compact")) return Response.json({ rate_limit: { primary_window: { used_percent: 10 } } });
    const headers = new Headers(init?.headers);
    sends.push({ account: headers.get("chatgpt-account-id"), proxy: (init as { proxy?: unknown } | undefined)?.proxy, hint: headers.get("x-codex-routing-hint"), routing: headers.get("x-openai-account-routing-override") });
    return headers.get("authorization") === "Bearer work-access"
      ? Response.json({ error: { message: "You have hit your usage limit." } }, { status: 429, headers: { "retry-after": "600" } })
      : Response.json({ id: "resp_done", object: "response.compaction", status: "completed", output: [] });
  }) as typeof fetch;
  const req = new Request("http://localhost/v1/responses/compact", { method: "POST", headers: { "content-type": "application/json", "x-openai-account-routing-override": "workspace" },
    body: JSON.stringify({ model: "gpt-5.5", service_tier: "default", input: [], stream: false }) });
  const response = await handleResponsesCompact(req, cfg, { model: "", provider: "" });
  await response.text();
  expect(response.status).toBe(200);
  expect(sends).toEqual([{ account: "acc-work", proxy: PROXY_WORK, hint: "model=gpt-5.5", routing: null }, { account: "acc-other", proxy: PROXY_OTHER, hint: "model=gpt-5.5", routing: null }]);
});

test.each([false, true])("Blue compact retries 429 only on an eligible alternate (granted=%s)", async granted => {
  const cfg = { ...config(), codexPool: { poolOnly: true } };
  bindCodexAccountEgressConfig(cfg);
  resetCodexModelEntitlementCacheForTests();
  const sends: unknown[] = [];
  const model = "gpt-6-sol";
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const account = new Headers(init?.headers).get("chatgpt-account-id");
    if (url.pathname.endsWith("/models")) return Response.json({ models: [model].map(slug => ({
      slug, supported_in_api: true, visibility: "list",
      available_access_programs: { cyber: [account === "acc-work" || granted ? "daybreak_blue" : "standard"] },
    })) });
    if (!url.pathname.endsWith("/responses/compact")) return Response.json({ rate_limit: { primary_window: { used_percent: 10 } } });
    const body = JSON.parse(String(init?.body));
    sends.push([account, body.model, body.access_programs?.cyber]);
    return account === "acc-work"
      ? Response.json({ error: { message: "You have hit your usage limit." } }, { status: 429, headers: { "retry-after": "600" } })
      : Response.json({ id: "resp_done", object: "response.compaction", status: "completed", output: [] });
  }) as typeof fetch;
  try {
    const req = new Request("http://localhost/v1/responses/compact", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, access_programs: { cyber: "daybreak_blue" }, input: [], stream: false }) });
    const response = await handleResponsesCompact(req, cfg, { model: "", provider: "" });
    await response.text();
    expect(sends).toEqual((granted ? ["acc-work", "acc-other"] : ["acc-work"]).map(id => [id, model, "daybreak_blue"]));
    expect(response.status).toBe(granted ? 200 : 429);
  } finally { resetCodexModelEntitlementCacheForTests(); }
});

test("compact with stored main in pool mode does not send the caller routing override", async () => {
  const token = fakeChatGptJwt({ exp: 4_000_000_000, "https://api.openai.com/auth": { chatgpt_account_id: "stored-main" } });
  writeFileSync(join(home, "auth.json"), JSON.stringify({ tokens: { access_token: token, account_id: "stored-main" } }));
  const cfg = config();
  cfg.activeCodexAccountId = "__main__"; cfg.activeCodexAccountPinned = "__main__"; cfg.codexMainAccountHardLock = false;
  cfg.codexAccounts = [{ id: "__main__", email: "", isMain: true }];
  bindCodexAccountEgressConfig(cfg);
  const sends: Headers[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.endsWith("/responses/compact")) return Response.json({ rate_limit: { primary_window: { used_percent: 10 } } });
    sends.push(new Headers(init?.headers));
    return Response.json({ id: "resp_done", object: "response.compaction", status: "completed", output: [] });
  }) as typeof fetch;
  const req = new Request("http://localhost/v1/responses/compact", { method: "POST",
    headers: { "content-type": "application/json", "x-openai-account-routing-override": "workspace" },
    body: JSON.stringify({ model: "gpt-5.5", input: [], stream: false }) });
  const response = await handleResponsesCompact(req, cfg, { model: "", provider: "" });
  await response.text();
  expect(response.status).toBe(200);
  expect(sends).toHaveLength(1);
  expect(sends[0]!.get("authorization")).toBe(`Bearer ${token}`);
  expect(sends[0]!.has("x-openai-account-routing-override")).toBe(false);
});
