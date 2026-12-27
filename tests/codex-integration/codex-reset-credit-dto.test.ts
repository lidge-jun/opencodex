import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { bindStoredCodexPoolRoutingForTests } from "../helpers/codex-pool-routing";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { handleCodexAuthAPI } from "../../src/codex/auth-api/routes";
import { workspaceToken } from "../helpers/native-workspace-token";
import { resetMainCodexAccountIdentityTrackingForTests } from "../../src/codex/account-lifecycle";
import { clearAccountQuota } from "../../src/codex/quota";
import { clearMainAccountInfoCache } from "../../src/codex/main-account-cache";
import { consumeResetCredits, createResetCreditWhamClient } from "../../src/codex/auth-api/reset-credit-service";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import type { OcxConfig } from "../../src/types";

const config: OcxConfig = { port: 10100, providers: {}, defaultProvider: "openai", codexAccounts: [
  { id: "dto-pool", email: "dto@example.test", isMain: false },
] };
const granted = "2026-11-01T00:00:00Z";
const expires = "2026-12-01T00:00:00Z";
const payload = {
  available_count: 3, total_earned_count: 4, ignored: "private",
  credits: [
    { id: "fixture-credit-1", granted_at: granted, expires_at: null, reset_type: "weekly", status: "available", title: "x".repeat(205), description: "Reset detail", ignored: "private" },
    { id: "fixture-credit-2", granted_at: granted, expires_at: expires },
    { id: "has space", granted_at: granted, status: 42 },
    { expires_at: expires },
  ],
};

describe("reset-credit safe DTO", () => {
  let home: string;
  let oldHome: string | undefined;
  let originalFetch: typeof fetch;
  beforeEach(() => {
    oldHome = process.env.OPENCODEX_HOME;
    home = mkdtempSync(join(tmpdir(), "ocx-reset-dto-"));
    process.env.OPENCODEX_HOME = home;
    bindStoredCodexPoolRoutingForTests();
    originalFetch = globalThis.fetch;
    saveCodexAccountCredential("dto-pool", { accessToken: "test-access", refreshToken: "test-refresh", expiresAt: Date.now() + 3600_000, chatgptAccountId: "test-account" });
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input) !== "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits") throw new Error("unexpected fetch");
      return Response.json(payload);
    }) as typeof fetch;
  });
  afterEach(async () => {
    globalThis.fetch = originalFetch;
    if (oldHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = oldHome;
    await flushConfigDirHardeningForTests();
    removeTreeWithRetry(home);
  });
  test("route retains non-expiring rows, bounded display fields and the selectable opaque id", async () => {
    const req = new Request("http://localhost/api/codex-auth/reset-credits?accountId=dto-pool");
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config);
    expect(resp?.status).toBe(200);
    expect(await resp?.json()).toEqual({ available_count: 3, total_earned_count: 4, sessionCanSpend: false, sessionPairing: { state: "open", origin: "http://127.0.0.1:10100" }, credits: [
      { id: "fixture-credit-1", granted_at: granted, expires_at: null, reset_type: "weekly", status: "available", title: "x".repeat(200), description: "Reset detail" },
      { id: "fixture-credit-2", granted_at: granted, expires_at: expires },
      { granted_at: granted, expires_at: null },
    ] });
  });
  test.each([
    ["admin-token", null, false], ["gui-session", "remembered-admin", false], ["gui-session", "loopback", true],
  ] as const)("the inventory tells principal %s with issuance %s whether it can spend: %s", async (principal, issuance, sessionCanSpend) => {
    const req = new Request("http://localhost/api/codex-auth/reset-credits?accountId=dto-pool");
    const resp = await handleCodexAuthAPI(req, new URL(req.url), config, undefined, principal, issuance);
    expect(await resp?.json()).toMatchObject({ available_count: 3, sessionCanSpend });
  });
  test("manual reset publishes the fresh remaining count for the rollover workspace", async () => {
    const priorCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = home;
    const headers: (string | null)[] = [];
    try {
      writeFileSync(join(home, "auth.json"), JSON.stringify({ tokens: { account_id: "current",
        id_token: workspaceToken("previous", "plus"), access_token: workspaceToken("current", "team") } }));
      globalThis.fetch = (async (input, init) => {
        headers.push(new Headers(init?.headers).get("chatgpt-account-id"));
        switch (new URL(String(input)).pathname) {
          case "/backend-api/wham/rate-limit-reset-credits/consume": return Response.json({ code: "already_redeemed" });
          case "/backend-api/wham/usage": return Response.json({ plan_type: "team",
            rate_limit_reset_credits: { available_count: 2 } });
          default: throw new Error("Unexpected reset-credit fixture request");
        }
      }) as typeof fetch;
      const result = await consumeResetCredits(config, "__main__", undefined);
      expect(await result.json()).toEqual({ code: "already_redeemed", remaining: 2 });
      expect(headers).toEqual(["current", "current"]);
    } finally {
      clearAccountQuota(); clearMainAccountInfoCache(); resetMainCodexAccountIdentityTrackingForTests();
      if (priorCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = priorCodexHome;
    }
  });
  test("auto-redeemer sees every row, non-expiring ones included, without display fields", async () => {
    const result = await createResetCreditWhamClient(config, "dto-pool").inspect();
    expect(result.credits).toEqual([
      { id: "fixture-credit-1", granted_at: granted, expires_at: null },
      { id: "fixture-credit-2", granted_at: granted, expires_at: expires },
      { granted_at: granted, expires_at: null },
      // No usable grant time: passed on as unorderable so the redeemer stands down.
      { granted_at: "", expires_at: expires },
    ]);
  });
  test("auto-redeemer consume forwards a validated credit_id and rejects an invalid one before fetch", async () => {
    const bodies: unknown[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) !== "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits/consume") throw new Error("unexpected fetch");
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ code: "reset" });
    }) as typeof fetch;
    const client = createResetCreditWhamClient(config, "dto-pool");
    expect(await client.consume("req-1", "fixture-credit-2")).toEqual({ code: "reset" });
    expect(await client.consume("req-2")).toEqual({ code: "reset" });
    await expect(client.consume("req-3", "has space")).rejects.toThrow("invalid reset-credit id");
    expect(bodies).toEqual([
      { redeem_request_id: "req-1", credit_id: "fixture-credit-2" },
      { redeem_request_id: "req-2" },
    ]);
  });
});
