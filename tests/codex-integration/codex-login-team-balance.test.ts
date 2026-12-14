import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleCodexAuthLoginStart } from "../../src/codex/auth-api/login-flow";
import { CODEX_LOGIN_TERMINAL_TTL_MS, codexAuthLoginState } from "../../src/codex/auth-api/login-state";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearAccountQuota, getAccountQuota, settleQuotaPersistenceForTests } from "../../src/codex/quota";
import { saveConfig } from "../../src/config";
import { clearLoginState, OAUTH_PROVIDERS, waitForLoginSettled } from "../../src/oauth";
import { saveCredential } from "../../src/oauth/store";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const id = "login-team-balance";
const identity = "fixture-login-team";
let home: string | undefined;
let priorOcxHome: string | undefined;
let priorCodexHome: string | undefined;

function planJwt(planType = "team"): string {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const body = Buffer.from(JSON.stringify({
    "https://api.openai.com/auth": { chatgpt_account_id: identity, chatgpt_plan_type: planType },
  })).toString("base64url");
  return header + "." + body + ".sig";
}

async function runPoolReauthLogin(options: {
  tokenPlan?: string;
  whamBody: Record<string, unknown>;
  balanceResponse?: () => Response;
}) {
  priorOcxHome = process.env.OPENCODEX_HOME;
  priorCodexHome = process.env.CODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-login-team-balance-"));
  process.env.OPENCODEX_HOME = home;
  process.env.CODEX_HOME = join(home, "codex");
  const access = planJwt(options.tokenPlan ?? "team");
  const expires = Date.now() + 60_000;
  const config: OcxConfig = {
    port: 10100, defaultProvider: "openai",
    providers: { openai: { adapter: "openai-responses", baseUrl: "https://api.openai.com/v1" } },
    codexAccounts: [{ id, email: "team@example.test", plan: "team", isMain: false }],
  };
  saveConfig(config);
  saveCodexAccountCredential(id, {
    accessToken: "old-access", refreshToken: "old-refresh", expiresAt: expires, chatgptAccountId: identity,
  });
  const oauthCredential = { access, refresh: "fixture-refresh", expires, accountId: identity, email: "team@example.test" };
  await saveCredential("chatgpt", oauthCredential);
  const paths: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    if (path.endsWith("/remaining_balance")) {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + access);
      expect(new Headers(init?.headers).get("chatgpt-account-id")).toBe(identity);
      expect(init?.redirect).toBe("error");
      return options.balanceResponse ? options.balanceResponse() : Response.json({ balance: "18.25" });
    }
    if (path.endsWith("/wham/usage")) {
      return Response.json(options.whamBody);
    }
    throw new Error("unexpected login fetch " + path);
  }) as typeof fetch;
  const originalLogin = OAUTH_PROVIDERS.chatgpt.login;
  OAUTH_PROVIDERS.chatgpt.login = async controller => {
    controller.onAuth({ url: "https://example.test/oauth" });
    return oauthCredential;
  };
  let poll: (() => void) | undefined;
  const settled = Promise.withResolvers<void>();
  const originalSetTimeout = globalThis.setTimeout;
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (delay === 2_000) poll = () => callback(...args);
    else if (delay === CODEX_LOGIN_TERMINAL_TTL_MS) settled.resolve();
    else if (delay !== 30_000) return originalSetTimeout(callback, delay, ...args);
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout);
  try {
    const resp = await handleCodexAuthLoginStart(new Request("http://127.0.0.1/api/codex-auth/login", {
      method: "POST", body: JSON.stringify({ id, reauth: true, openBrowser: false }),
    }), config);
    expect(resp.status).toBe(200);
    const flowId = (await resp.json() as { flowId: string }).flowId;
    expect(await waitForLoginSettled("chatgpt", 1_000, flowId)).toBe(true);
    poll?.();
    await settled.promise;
    return {
      status: codexAuthLoginState.get(flowId)?.status,
      paths,
      quota: getAccountQuota(id),
    };
  } finally {
    globalThis.fetch = originalFetch;
    timer.mockRestore();
    OAUTH_PROVIDERS.chatgpt.login = originalLogin;
    clearLoginState("chatgpt");
  }
}

afterEach(async () => {
  clearLoginState("chatgpt");
  clearAccountQuota();
  await settleQuotaPersistenceForTests();
  if (priorOcxHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = priorOcxHome;
  if (priorCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = priorCodexHome;
  if (home) await removeTreeWithRetry(home);
  home = undefined;
});

test.each([
  ["reported plan", true],
  ["plan only on the login token", false],
] as const)("pool login fills a missing Team balance (%s)", async (_label, reportedPlan) => {
  const result = await runPoolReauthLogin({
    whamBody: {
      email: "team@example.test", account_id: identity,
      ...(reportedPlan ? { plan_type: "team" } : {}),
      credits: { has_credits: true, unlimited: false, overage_limit_reached: false, balance: null },
      spend_control: { reached: false },
      rate_limit: { primary_window: { used_percent: 100, limit_window_seconds: 18_000, reset_at: Math.floor(Date.now() / 1000) + 3600 } },
    },
  });
  expect(result.status).toBe("done");
  expect(result.paths.filter(path => path.endsWith("/wham/usage"))).toHaveLength(1);
  expect(result.paths.filter(path => path.endsWith("/remaining_balance"))).toHaveLength(1);
  expect(result.quota?.credits?.balance).toBe(18.25);
});

test("pool login keeps WHAM observation and succeeds when workspace balance lookup fails", async () => {
  const result = await runPoolReauthLogin({
    whamBody: {
      email: "team@example.test", account_id: identity, plan_type: "team",
      credits: { has_credits: true, unlimited: false, overage_limit_reached: false, balance: null },
      spend_control: { reached: false },
      rate_limit: { primary_window: { used_percent: 100, limit_window_seconds: 18_000, reset_at: Math.floor(Date.now() / 1000) + 3600 } },
    },
    balanceResponse: () => new Response("upstream error", { status: 503 }),
  });
  expect(result.status).toBe("done");
  expect(result.paths.filter(path => path.endsWith("/remaining_balance"))).toHaveLength(1);
  expect(result.quota?.credits?.hasCredits).toBe(true);
  expect(result.quota?.credits?.balance).toBeUndefined();
  expect(result.quota?.shortPercent).toBe(100);
});

test("explicit non-Team WHAM plan wins over a Team token claim and skips balance lookup", async () => {
  const result = await runPoolReauthLogin({
    tokenPlan: "team",
    whamBody: {
      email: "team@example.test", account_id: identity, plan_type: "plus",
      credits: { has_credits: true, unlimited: false, overage_limit_reached: false, balance: null },
      spend_control: { reached: false },
      rate_limit: { primary_window: { used_percent: 100, limit_window_seconds: 18_000, reset_at: Math.floor(Date.now() / 1000) + 3600 } },
    },
  });
  expect(result.status).toBe("done");
  expect(result.paths.filter(path => path.endsWith("/remaining_balance"))).toHaveLength(0);
  expect(result.quota?.credits?.balance).toBeUndefined();
});

test("omitted WHAM plan with a free token preserves the WHAM weekly window without balance lookup", async () => {
  const result = await runPoolReauthLogin({
    tokenPlan: "free",
    whamBody: {
      email: "team@example.test", account_id: identity,
      credits: { has_credits: true, unlimited: false, overage_limit_reached: false, balance: null },
      spend_control: { reached: false },
      rate_limit: {
        primary_window: { used_percent: 100, limit_window_seconds: 18_000, reset_at: Math.floor(Date.now() / 1000) + 3600 },
        secondary_window: { used_percent: 42, limit_window_seconds: 604_800, reset_at: Math.floor(Date.now() / 1000) + 86_400 },
      },
    },
  });
  expect(result.status).toBe("done");
  expect(result.paths.filter(path => path.endsWith("/remaining_balance"))).toHaveLength(0);
  expect(result.quota?.weeklyPercent).toBe(42);
});
