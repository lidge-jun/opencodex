import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleAccountAuthCommand } from "../../src/cli/account-auth";
import { clearAccountQuota, clearMainAccountInfoCache } from "../../src/codex/auth-api";
import { handleCodexAuthAPI } from "../../src/codex/auth-api/routes";
import { codexUpstreamAccountKey } from "../../src/codex/auth-api/account-identity";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { openManualResetCreditOperation, settleManualResetCreditOperation } from "../../src/codex/reset-credit-operation-ledger";
import { openManualResetCreditOperation as openLegacyOperation } from "../fixtures/reset-credit-ledger-origin-dev";
import { clearCodexUpstreamHealth } from "../../src/codex/routing";
import { resetLifecycleDrainStateForTests } from "../../src/server/lifecycle";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import type { OcxConfig } from "../../src/types";
import { bindStoredCodexPoolRoutingForTests } from "../helpers/codex-pool-routing";
import { removeTreeWithRetry } from "../helpers/remove-tree";

// Reset-credit selection: GET exposes the upstream opaque credit `id`, and the separate
// `/consume-selected` route forwards it as `credit_id`. All credits, accounts and
// upstream answers here are synthetic fixtures.

const ICACLS_OK = { success: true, exitCode: 0, timedOut: false, stdout: "" };
const CONSUME = "http://localhost/api/codex-auth/reset-credits/consume";
const CONSUME_SELECTED = "http://localhost/api/codex-auth/reset-credits/consume-selected";
const CONSUME_CONFIRMED = "http://localhost/api/codex-auth/reset-credits/consume-confirmed";
const OP_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_OP_ID = "22222222-2222-4222-9222-222222222222";
const THIRD_OP_ID = "33333333-3333-4333-a333-333333333333";
const CREDIT_A = "rlrc_fixture_credit_a";
const CREDIT_B = "rlrc_fixture_credit_b";

let testDir = "";
let previousFetch: typeof fetch;
let previousOpencodexHome: string | undefined;
let previousCodexHome: string | undefined;

function makeConfig(): OcxConfig {
  return { port: 10100, providers: {}, defaultProvider: "openai", codexAccounts: [] };
}

function seedPoolAccount(config: OcxConfig, id: string, chatgptAccountId = `acct-${id}`): void {
  config.codexAccounts = [...(config.codexAccounts ?? []), { id, email: `${id}@example.test`, isMain: false }];
  saveCodexAccountCredential(id, {
    accessToken: `access-${id}`,
    refreshToken: `refresh-${id}`,
    expiresAt: Date.now() + 60 * 60_000,
    chatgptAccountId,
  });
}

function signIn(workspace: string, user: string | undefined, generation: number) {
  const payload = Buffer.from(JSON.stringify({ generation, "https://api.openai.com/auth": {
    chatgpt_account_id: workspace, chatgpt_user_id: user,
  } })).toString("base64url");
  writeFileSync(join(testDir, "codex", "auth.json"), JSON.stringify({
    tokens: { access_token: `header.${payload}.fixture`, refresh_token: "fixture-refresh", account_id: workspace },
  }));
}

async function post(url: string, body: unknown, config: OcxConfig): Promise<Response> {
  const req = new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return (await handleCodexAuthAPI(req, new URL(req.url), config, undefined, "gui-session"))!;
}

/** Records every upstream consume body so dispatches and their target are countable. */
function stubUpstream(consume: (call: number) => Response): Record<string, unknown>[] {
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/backend-api/wham/rate-limit-reset-credits/consume")) {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return consume(bodies.length);
    }
    if (url.includes("/backend-api/wham/usage")) {
      return Response.json({
        rate_limit: { primary_window: { used_percent: 10, reset_at: 1782000000 } },
        rate_limit_reset_credits: { available_count: 2 },
      });
    }
    return previousFetch(input, init);
  }) as typeof fetch;
  return bodies;
}

const upstreamDown = () => new Response("fixture upstream down", { status: 500 });
const resetOk = () => Response.json({ code: "reset" });

beforeEach(() => {
  resetLifecycleDrainStateForTests();
  previousOpencodexHome = process.env.OPENCODEX_HOME;
  previousCodexHome = process.env.CODEX_HOME;
  previousFetch = globalThis.fetch;
  setIcaclsRunnerForTests(() => ICACLS_OK);
  setAsyncIcaclsRunnerForTests(async () => ICACLS_OK);
  testDir = mkdtempSync(join(tmpdir(), "ocx-reset-credit-selection-"));
  mkdirSync(join(testDir, "codex"), { recursive: true });
  process.env.OPENCODEX_HOME = testDir;
  process.env.CODEX_HOME = join(testDir, "codex");
  bindStoredCodexPoolRoutingForTests();
  clearAccountQuota();
  clearMainAccountInfoCache();
  clearCodexUpstreamHealth();
});

afterEach(async () => {
  resetLifecycleDrainStateForTests();
  globalThis.fetch = previousFetch;
  clearAccountQuota();
  clearMainAccountInfoCache();
  clearCodexUpstreamHealth();
  if (previousOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousOpencodexHome;
  if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousCodexHome;
  await flushConfigDirHardeningForTests();
  setIcaclsRunnerForTests(null);
  setAsyncIcaclsRunnerForTests(null);
  if (testDir) removeTreeWithRetry(testDir);
  testDir = "";
});

describe("GET /api/codex-auth/reset-credits credit id", () => {
  test("keeps a bounded opaque id as `id` and lists an id-less or malformed-id row without one", async () => {
    const config = makeConfig();
    seedPoolAccount(config, "credit-ids");
    globalThis.fetch = (async () => Response.json({
      credits: [
        { id: CREDIT_A, granted_at: "2026-01-01T00:00:00Z", expires_at: "2026-02-01T00:00:00Z", status: "available" },
        { granted_at: "2026-01-02T00:00:00Z", expires_at: null },
        { id: "has space", granted_at: "2026-01-03T00:00:00Z" },
        { id: "x".repeat(257), granted_at: "2026-01-04T00:00:00Z" },
        { id: "", granted_at: "2026-01-05T00:00:00Z" },
        { id: 42, granted_at: "2026-01-06T00:00:00Z" },
        { id: "x".repeat(256), granted_at: "2026-01-07T00:00:00Z", secret: "drop-me" },
      ],
      available_count: 2,
    })) as typeof fetch;

    const req = new Request("http://localhost/api/codex-auth/reset-credits?accountId=credit-ids");
    const resp = (await handleCodexAuthAPI(req, new URL(req.url), config))!;

    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual({
      sessionCanSpend: false, sessionPairing: { state: "open", origin: "http://127.0.0.1:10100" },
      credits: [
        { id: CREDIT_A, granted_at: "2026-01-01T00:00:00Z", expires_at: "2026-02-01T00:00:00Z", status: "available" },
        { granted_at: "2026-01-02T00:00:00Z", expires_at: null },
        { granted_at: "2026-01-03T00:00:00Z", expires_at: null },
        { granted_at: "2026-01-04T00:00:00Z", expires_at: null },
        { granted_at: "2026-01-05T00:00:00Z", expires_at: null },
        { granted_at: "2026-01-06T00:00:00Z", expires_at: null },
        { id: "x".repeat(256), granted_at: "2026-01-07T00:00:00Z", expires_at: null },
      ],
      available_count: 2,
    });
  });
});

describe("POST reset-credit consume routes", () => {
  test("CLI inspection works with an admin token, but every consume mode directs the operator to the dashboard", async () => {
    const config = makeConfig();
    writeFileSync(join(testDir, "admin-api-token"), "ocx_admin_" + "x".repeat(43));
    signIn("fixture-workspace", "fixture-member", 1);
    const upstream = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ credits: [{ id: CREDIT_A }], available_count: 1 }));
    const stdout = spyOn(console, "log").mockImplementation(() => {});
    const stderr = spyOn(console, "error").mockImplementation(() => {});
    const calls: string[] = [];
    const deps = { baseUrl: "http://localhost", fetchImpl: (async (input, init) => {
      const req = new Request(input, init);
      calls.push(req.url);
      return (await handleCodexAuthAPI(req, new URL(req.url), config, undefined, "admin-token"))!;
    }) as typeof fetch };
    try {
      expect(await handleAccountAuthCommand("reset-credits", ["main", "--confirm-account", "--json"], deps)).toBe(0);
      const inventory = JSON.parse(stdout.mock.calls[0]![0]);
      expect(inventory.available_count).toBe(1);
      expect(inventory.accountReceipt).toMatch(/^uai1_[0-9a-f]{64}$/);
      const selected = ["--credit-id", CREDIT_A, "--operation-id", OP_ID];
      const confirmed = ["--account-receipt", inventory.accountReceipt];
      for (const flags of [[], selected, confirmed, [...confirmed, ...selected]]) {
        stderr.mockClear();
        expect(await handleAccountAuthCommand("reset-credits", ["main", "--consume", "--yes", ...flags], deps)).toBe(2);
        expect(stderr).toHaveBeenCalledWith(expect.stringContaining("Redeem credits in the OCX dashboard"));
      }
      expect(calls).toEqual(["http://localhost/api/codex-auth/reset-credits?accountId=__main__&confirmAccount=1"]);
      for (const path of [CONSUME, CONSUME_SELECTED, CONSUME_CONFIRMED]) {
        const req = new Request(path, { method: "POST", body: JSON.stringify({ accountId: "__main__" }) });
        const denied = (await handleCodexAuthAPI(req, new URL(req.url), config, undefined, "admin-token"))!;
        expect(denied.status).toBe(403);
        expect((await denied.json()).error.code).toBe("session_required");
      }
      expect(upstream).toHaveBeenCalledTimes(1);
      expect(stdout).toHaveBeenCalledTimes(1);
    } finally { stdout.mockRestore(); stderr.mockRestore(); upstream.mockRestore(); }
  });

  test("confirmed count-only and selected spends follow the inspected native member across a token refresh", async () => {
    const config = makeConfig();
    const adminToken = "ocx_admin_" + "x".repeat(43);
    writeFileSync(join(testDir, "admin-api-token"), adminToken);
    const accountId = "__main__";
    const workspace = "fixture-workspace";
    const spent: Record<string, unknown>[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path === "/backend-api/wham/rate-limit-reset-credits") return Response.json({ credits: [] });
      if (path !== "/backend-api/wham/rate-limit-reset-credits/consume") throw new Error("unexpected fixture fetch");
      spent.push(JSON.parse(String(init?.body)));
      return Response.json({ code: "no_credit" });
    }) as typeof fetch;
    async function inspect() {
      const req = new Request("http://localhost/api/codex-auth/reset-credits?accountId=__main__&confirmAccount=1");
      const response = await handleCodexAuthAPI(req, new URL(req.url), config, undefined, "admin-token");
      expect(response?.status).toBe(200);
      return response!.json() as Promise<{ accountReceipt?: string }>;
    }
    signIn(workspace, undefined, 1);
    expect(await inspect()).not.toHaveProperty("accountReceipt");
    signIn(workspace, "fixture-member-A", 2);
    const { accountReceipt } = await inspect();
    expect(accountReceipt).toBe(codexUpstreamAccountKey(adminToken, workspace, "fixture-member-A"));
    expect(accountReceipt).toMatch(/^uai1_[0-9a-f]{64}$/);
    const generic = { accountId, accountReceipt };
    const selected = { ...generic, creditId: CREDIT_A, operationId: OP_ID };
    signIn(workspace, "fixture-member-B", 3);
    for (const body of [generic, selected]) {
      const refused = await post(CONSUME_CONFIRMED, body, config);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ code: "account_changed" });
    }
    for (const body of [{ accountId }, { ...selected, accountReceipt: "" }, { ...generic, creditId: null }]) {
      expect((await post(CONSUME_CONFIRMED, body, config)).status).toBe(400);
    }
    expect(spent).toEqual([]);
    signIn(workspace, "fixture-member-A", 4);
    for (const body of [generic, selected]) expect((await post(CONSUME_CONFIRMED, body, config)).status).toBe(200);
    expect(spent).toEqual([
      { redeem_request_id: expect.any(String) },
      { redeem_request_id: OP_ID, credit_id: CREDIT_A },
    ]);
  });

  test("generic /consume refuses a selector instead of spending a credit upstream chose", async () => {
    const config = makeConfig();
    seedPoolAccount(config, "generic-selector");
    const bodies = stubUpstream(resetOk);
    for (const selector of [{ creditId: CREDIT_A }, { creditId: null }, { credit_id: CREDIT_A }]) {
      const resp = await post(CONSUME, { accountId: "generic-selector", ...selector }, config);
      expect(resp.status).toBe(400);
      expect(await resp.json()).toEqual({
        error: "creditId is only accepted by /api/codex-auth/reset-credits/consume-selected",
      });
    }
    expect(bodies).toEqual([]);
  });

  test("generic /consume keeps the legacy body with no credit_id key", async () => {
    const config = makeConfig();
    seedPoolAccount(config, "generic-legacy");
    const bodies = stubUpstream(resetOk);
    const resp = await post(CONSUME, { accountId: "generic-legacy", operationId: OP_ID }, config);
    expect(resp.status).toBe(200);
    expect(bodies).toEqual([{ redeem_request_id: OP_ID }]);
  });

  test("/consume-selected refuses a missing or malformed creditId before upstream", async () => {
    const config = makeConfig();
    seedPoolAccount(config, "selected-bad");
    const bodies = stubUpstream(resetOk);
    const missing = await post(CONSUME_SELECTED, { accountId: "selected-bad" }, config);
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ error: "creditId required" });
    for (const creditId of ["", "has space", "x".repeat(257), "tab\tinside", "é", 42, null, {}]) {
      const resp = await post(CONSUME_SELECTED, { accountId: "selected-bad", creditId }, config);
      expect(resp.status).toBe(400);
      expect(await resp.json()).toEqual({ error: "Invalid creditId format" });
    }
    const badOperation = await post(CONSUME_SELECTED, { accountId: "selected-bad", creditId: CREDIT_A, operationId: "nope" }, config);
    expect(badOperation.status).toBe(400);
    expect(await badOperation.json()).toEqual({ error: "Invalid operationId format" });
    const noAccount = await post(CONSUME_SELECTED, { creditId: CREDIT_A }, config);
    expect(noAccount.status).toBe(400);
    expect(bodies).toEqual([]);
  });

  test("/consume-selected forwards the selector as snake_case credit_id", async () => {
    const config = makeConfig();
    seedPoolAccount(config, "selected-wire");
    const bodies = stubUpstream(resetOk);
    const withOperation = await post(CONSUME_SELECTED, { accountId: "selected-wire", creditId: CREDIT_A, operationId: OP_ID }, config);
    expect(withOperation.status).toBe(200);
    expect(await withOperation.json()).toEqual({ code: "reset", remaining: 2 });
    const withoutOperation = await post(CONSUME_SELECTED, { accountId: "selected-wire", creditId: CREDIT_B }, config);
    expect(withoutOperation.status).toBe(400);
    expect(await withoutOperation.json()).toEqual({ error: "operationId required" });
    expect(bodies[0]).toEqual({ redeem_request_id: OP_ID, credit_id: CREDIT_A });
    expect(bodies).toHaveLength(1);
  });

  test("an explicit no_credit answer is final: nothing is substituted and a replay stays no_credit", async () => {
    const config = makeConfig();
    seedPoolAccount(config, "selected-gone");
    const bodies = stubUpstream(() => Response.json({ code: "no_credit" }));
    const first = await post(CONSUME_SELECTED, { accountId: "selected-gone", creditId: CREDIT_A, operationId: OP_ID }, config);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ code: "no_credit" });
    const replay = await post(CONSUME_SELECTED, { accountId: "selected-gone", creditId: CREDIT_A, operationId: OP_ID }, config);
    expect(await replay.json()).toEqual({ code: "no_credit", replayed: true });
    expect(bodies).toEqual([{ redeem_request_id: OP_ID, credit_id: CREDIT_A }]);
  });
});

describe("operation identity is bound to its target", () => {
  const mismatch = { error: "operation_id_bound_to_another_target", code: "target_mismatch" };
  const conflict = { error: "reset_credit_operation_unresolved_for_another_target", code: "target_conflict" };

  test("an unkeyed generic consume waits for an unresolved selected operation", async () => {
    const config = makeConfig();
    seedPoolAccount(config, "unkeyed-conflict");
    const identity = { accountId: "unkeyed-conflict", chatgptAccountId: "acct-unkeyed-conflict", operationId: OP_ID, creditId: CREDIT_A };
    expect(openManualResetCreditOperation(identity).kind).toBe("execute");
    const bodies = stubUpstream(resetOk);
    const blocked = await post(CONSUME, { accountId: "unkeyed-conflict" }, config);
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toEqual(conflict);
    expect(bodies).toEqual([]);
    expect(settleManualResetCreditOperation(identity, "no_credit").kind).toBe("updated");
    const allowed = await post(CONSUME, { accountId: "unkeyed-conflict" }, config);
    expect(allowed.status).toBe(200);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toEqual({ redeem_request_id: expect.any(String) });
  });

  test("downgrade refuses an unresolved selection and works after it settles", async () => {
    const config = makeConfig();
    seedPoolAccount(config, "downgrade");
    const identity = { accountId: "downgrade", chatgptAccountId: "acct-downgrade", operationId: OP_ID, creditId: CREDIT_A };
    expect(openManualResetCreditOperation(identity)).toMatchObject({ kind: "execute", operationId: OP_ID });
    expect(openLegacyOperation(identity)).toEqual({ kind: "unavailable" });
    const bodies = stubUpstream(resetOk);
    expect((await post(CONSUME_SELECTED, { accountId: "downgrade", creditId: CREDIT_A, operationId: OP_ID }, config)).status).toBe(200);
    expect(bodies).toEqual([{ redeem_request_id: OP_ID, credit_id: CREDIT_A }]);
    expect(openLegacyOperation(identity)).toMatchObject({ kind: "terminal", operationId: OP_ID });
  });

  test("the downgrade barrier remains until every selected operation settles", () => {
    const first = { accountId: "one", chatgptAccountId: "physical-one", operationId: OP_ID, creditId: CREDIT_A };
    const second = { accountId: "two", chatgptAccountId: "physical-two", operationId: OTHER_OP_ID, creditId: CREDIT_B };
    expect(openManualResetCreditOperation(first).kind).toBe("execute");
    expect(openManualResetCreditOperation(second).kind).toBe("execute");
    expect(settleManualResetCreditOperation(first, "no_credit").kind).toBe("updated");
    expect(openLegacyOperation(second).kind).toBe("unavailable");
    expect(settleManualResetCreditOperation(second, "no_credit").kind).toBe("updated");
    expect(openLegacyOperation(second).kind).toBe("terminal");
  });

  test("a conflicting marker name fails closed before reserving a selected operation", () => {
    const generic = { accountId: "generic", chatgptAccountId: "physical-generic", operationId: OP_ID };
    expect(openManualResetCreditOperation(generic).kind).toBe("execute");
    const database = new Database(join(testDir, "config-mutation.sqlite"));
    try {
      database.exec("CREATE TABLE unrelated(value TEXT); CREATE INDEX reset_credit_selected_guard ON unrelated(value)");
    } finally {
      database.close();
    }
    const selected = { accountId: "selected", chatgptAccountId: "physical-selected", operationId: OTHER_OP_ID, creditId: CREDIT_A };
    expect(openManualResetCreditOperation(selected).kind).toBe("unavailable");
    const verify = new Database(join(testDir, "config-mutation.sqlite"), { readonly: true });
    try {
      expect(verify.query("SELECT * FROM reset_credit_manual_operation_targets").all()).toEqual([]);
    } finally {
      verify.close();
    }
  });

  test("a settled generic operationId never replays or spends for a selected credit", async () => {
    const config = makeConfig();
    seedPoolAccount(config, "bind-generic");
    const bodies = stubUpstream(resetOk);
    expect((await post(CONSUME, { accountId: "bind-generic", operationId: OP_ID }, config)).status).toBe(200);
    const selected = await post(CONSUME_SELECTED, { accountId: "bind-generic", creditId: CREDIT_A, operationId: OP_ID }, config);
    expect(selected.status).toBe(409);
    expect(await selected.json()).toEqual(mismatch);
    expect(bodies).toEqual([{ redeem_request_id: OP_ID }]);
  });

  test("a settled selected operationId never replays for another credit or for the generic route", async () => {
    const config = makeConfig();
    seedPoolAccount(config, "bind-selected");
    const bodies = stubUpstream(resetOk);
    expect((await post(CONSUME_SELECTED, { accountId: "bind-selected", creditId: CREDIT_A, operationId: OP_ID }, config)).status).toBe(200);
    const other = await post(CONSUME_SELECTED, { accountId: "bind-selected", creditId: CREDIT_B, operationId: OP_ID }, config);
    expect(other.status).toBe(409);
    expect(await other.json()).toEqual(mismatch);
    const generic = await post(CONSUME, { accountId: "bind-selected", operationId: OP_ID }, config);
    expect(generic.status).toBe(409);
    expect(await generic.json()).toEqual(mismatch);
    const same = await post(CONSUME_SELECTED, { accountId: "bind-selected", creditId: CREDIT_A, operationId: OP_ID }, config);
    expect(await same.json()).toEqual({ code: "reset", replayed: true });
    expect(bodies).toEqual([{ redeem_request_id: OP_ID, credit_id: CREDIT_A }]);
  });

  test("an ambiguous selected retry resends the same id and the same credit", async () => {
    const config = makeConfig();
    seedPoolAccount(config, "retry-selected");
    const bodies = stubUpstream(call => call === 1 ? upstreamDown() : resetOk());
    expect((await post(CONSUME_SELECTED, { accountId: "retry-selected", creditId: CREDIT_A, operationId: OP_ID }, config)).status).toBe(500);
    const changed = await post(CONSUME_SELECTED, { accountId: "retry-selected", creditId: CREDIT_B, operationId: OP_ID }, config);
    expect(changed.status).toBe(409);
    expect(await changed.json()).toEqual(mismatch);
    expect((await post(CONSUME_SELECTED, { accountId: "retry-selected", creditId: CREDIT_A, operationId: OP_ID }, config)).status).toBe(200);
    expect(bodies).toEqual([
      { redeem_request_id: OP_ID, credit_id: CREDIT_A },
      { redeem_request_id: OP_ID, credit_id: CREDIT_A },
    ]);
  });

  test("a new id joins an unresolved operation only for the same target", async () => {
    const config = makeConfig();
    seedPoolAccount(config, "alias-selected");
    const bodies = stubUpstream(call => call === 1 ? upstreamDown() : resetOk());
    expect((await post(CONSUME_SELECTED, { accountId: "alias-selected", creditId: CREDIT_A, operationId: OP_ID }, config)).status).toBe(500);

    const otherCredit = await post(CONSUME_SELECTED, { accountId: "alias-selected", creditId: CREDIT_B, operationId: OTHER_OP_ID }, config);
    expect(otherCredit.status).toBe(409);
    expect(await otherCredit.json()).toEqual(conflict);
    const generic = await post(CONSUME, { accountId: "alias-selected", operationId: OTHER_OP_ID }, config);
    expect(generic.status).toBe(409);
    expect(await generic.json()).toEqual(conflict);

    // The refused ids were not recorded, so the same-target alias can still join.
    const joined = await post(CONSUME_SELECTED, { accountId: "alias-selected", creditId: CREDIT_A, operationId: OTHER_OP_ID }, config);
    expect(joined.status).toBe(200);
    const aliasReplay = await post(CONSUME_SELECTED, { accountId: "alias-selected", creditId: CREDIT_A, operationId: OTHER_OP_ID }, config);
    expect(await aliasReplay.json()).toEqual({ code: "reset", replayed: true });
    const aliasOtherTarget = await post(CONSUME, { accountId: "alias-selected", operationId: OTHER_OP_ID }, config);
    expect(aliasOtherTarget.status).toBe(409);
    expect(await aliasOtherTarget.json()).toEqual(mismatch);
    expect(bodies).toEqual([
      { redeem_request_id: OP_ID, credit_id: CREDIT_A },
      { redeem_request_id: OP_ID, credit_id: CREDIT_A },
    ]);
  });

  test("an unresolved generic operation refuses a selected newcomer and still joins a generic one", async () => {
    const config = makeConfig();
    seedPoolAccount(config, "alias-generic");
    const bodies = stubUpstream(call => call === 1 ? upstreamDown() : resetOk());
    expect((await post(CONSUME, { accountId: "alias-generic", operationId: OP_ID }, config)).status).toBe(500);
    const selected = await post(CONSUME_SELECTED, { accountId: "alias-generic", creditId: CREDIT_A, operationId: OTHER_OP_ID }, config);
    expect(selected.status).toBe(409);
    expect(await selected.json()).toEqual(conflict);
    expect((await post(CONSUME, { accountId: "alias-generic", operationId: THIRD_OP_ID }, config)).status).toBe(200);
    expect(bodies).toEqual([{ redeem_request_id: OP_ID }, { redeem_request_id: OP_ID }]);
  });

  test("after a settled selected operation a distinct id is a new intent", async () => {
    const config = makeConfig();
    seedPoolAccount(config, "after-settled");
    const bodies = stubUpstream(resetOk);
    expect((await post(CONSUME_SELECTED, { accountId: "after-settled", creditId: CREDIT_A, operationId: OP_ID }, config)).status).toBe(200);
    expect((await post(CONSUME, { accountId: "after-settled", operationId: OTHER_OP_ID }, config)).status).toBe(200);
    expect(bodies).toEqual([
      { redeem_request_id: OP_ID, credit_id: CREDIT_A },
      { redeem_request_id: OTHER_OP_ID },
    ]);
  });

  test("the ledger keeps a digest of the selector, never the opaque credit id", () => {
    const identity = { accountId: "pool-digest", chatgptAccountId: "acct-digest", operationId: OP_ID, creditId: CREDIT_A };
    expect(openManualResetCreditOperation(identity)).toMatchObject({ kind: "execute", operationId: OP_ID });
    expect(openManualResetCreditOperation({ ...identity, creditId: CREDIT_B })).toEqual({ kind: "target-mismatch" });
    const { creditId: _omitted, ...generic } = identity;
    expect(openManualResetCreditOperation(generic)).toEqual({ kind: "target-mismatch" });
    expect(openManualResetCreditOperation({ ...identity, operationId: OTHER_OP_ID, creditId: CREDIT_B }))
      .toEqual({ kind: "target-conflict" });
    expect(openManualResetCreditOperation({ ...identity, operationId: OTHER_OP_ID }))
      .toMatchObject({ kind: "execute", operationId: OP_ID, resumed: true });
    const path = join(testDir, "config-mutation.sqlite");
    const database = new Database(path, { readonly: true });
    try {
      const rows = database.query<{ canonical_operation_id: string; target_key: string }, []>(
        "SELECT canonical_operation_id, target_key FROM reset_credit_manual_operation_targets",
      ).all();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.canonical_operation_id).toBe(OP_ID);
      expect(rows[0]!.target_key).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      database.close();
    }
    expect(readFileSync(path).includes(Buffer.from(CREDIT_A))).toBe(false);
  });

  test("a target row without its canonical manual id fails closed instead of reading as upstream-chooses", () => {
    const identity = { accountId: "pool-orphan", chatgptAccountId: "acct-orphan", operationId: OP_ID };
    expect(openManualResetCreditOperation(identity)).toMatchObject({ kind: "execute" });
    const database = new Database(join(testDir, "config-mutation.sqlite"));
    try {
      database.query("INSERT INTO reset_credit_manual_operation_targets VALUES (?, ?, ?)")
        .run(THIRD_OP_ID, "0".repeat(64), "1".repeat(64));
    } finally {
      database.close();
    }
    expect(openManualResetCreditOperation(identity)).toEqual({ kind: "unavailable" });
  });

  test("a malformed creditId is a caller contract violation in the ledger", () => {
    expect(() => openManualResetCreditOperation({
      accountId: "pool-digest", chatgptAccountId: "acct-digest", operationId: OP_ID, creditId: "has space",
    })).toThrow(TypeError);
  });
});
