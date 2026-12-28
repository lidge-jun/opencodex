import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMainHardLockFallbackOverride } from "../../src/server/responses/main-hard-lock-routing";
import { handleResponses } from "../../src/server/responses";
import { resetMainHardLockRefusalReadForTests } from "../../src/codex/auth-api/main-hard-lock-refusal-read";
import { captureMainQuotaWriter, clearMainAccountInfoCache, observeMainQuotaCredential, observeMainQuotaIdentity } from "../../src/codex/main-account-cache";
import { clearAccountQuota, setAccountQuotaFromParsed, type StoredAccountQuota } from "../../src/codex/quota";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { ACCOUNT_GATED_NATIVE_OPENAI_MODELS } from "../../src/codex/catalog/native-models";
import * as modelEntitlements from "../../src/codex/model-entitlements";
import { deleteAllScopedHealth } from "../../src/codex/routing/health-store";
import { clearComboRecallForTests } from "../../src/server/responses/combo-session-recall";
import type { OcxConfig } from "../../src/types";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import { drainAndRemoveFixtureRoots } from "../helpers/fixture-teardown";

const whamUrl = "https://chatgpt.com/backend-api/wham/usage";
const mainAccountId = "fallback-fresh-account-a";
const originalFetch = globalThis.fetch;
let home: string;
let previousHome: string | undefined;
let releaseSpendHome: (() => void) | undefined;

function tokenFor(accountId: string): string {
  return `header.${Buffer.from(JSON.stringify({
    exp: Math.floor(Date.now() / 1000) + 3600,
    "https://api.openai.com/auth": { chatgpt_account_id: accountId },
  })).toString("base64url")}.signature`;
}
const mainToken = tokenFor(mainAccountId);

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-main-lock-fallback-fresh-"));
  process.env.OPENCODEX_HOME = home;
  releaseSpendHome = acquireOwnedSpendHome();
  clearAccountQuota();
  clearMainAccountInfoCache();
  resetMainHardLockRefusalReadForTests();
  deleteAllScopedHealth("pool-a");
  clearComboRecallForTests();
  observeMainQuotaIdentity(mainAccountId);
});

afterEach(async () => {
  releaseSpendHome?.();
  releaseSpendHome = undefined;
  globalThis.fetch = originalFetch;
  clearAccountQuota();
  clearMainAccountInfoCache();
  resetMainHardLockRefusalReadForTests();
  deleteAllScopedHealth("pool-a");
  clearComboRecallForTests();
  await drainAndRemoveFixtureRoots({
    roots: [{ path: home }],
    restoreEnvironment: () => {
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
    },
  });
});

function observe(quota: Omit<StoredAccountQuota, "updatedAt">): void {
  const writer = captureMainQuotaWriter(mainAccountId);
  if (!writer) throw new Error("fixture identity was not observed");
  setAccountQuotaFromParsed("__main__", quota, undefined, writer);
}

function directConfig(): OcxConfig {
  return {
    defaultProvider: "openai", autoSwitchThreshold: 0, codexAccounts: [],
    providers: {
      openai: { adapter: "openai-responses", authMode: "forward", codexAccountMode: "direct", baseUrl: "https://chatgpt.com/backend-api/codex" },
      rescue: { adapter: "openai-responses", authMode: "key", apiKey: "fixture-fallback-key", baseUrl: "https://fallback.example/v1" },
    },
    codexMainAccountHardLockFallback: { model: "rescue/rescue-model" },
  } as unknown as OcxConfig;
}

async function dispatchDirect(wham: () => Response) {
  const sends: string[] = [];
  const reads: (string | null)[] = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url === whamUrl) { reads.push(new Headers(init?.headers).get("authorization")); return wham(); }
    sends.push(url);
    const sent = JSON.parse(String(init?.body ?? "{}"));
    return Response.json({ id: "resp_fixture", status: "completed", model: sent.model,
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } });
  }) as typeof fetch;
  const response = await handleResponses(new Request("http://localhost/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${mainToken}`, "chatgpt-account-id": mainAccountId },
    body: JSON.stringify({ model: "gpt-5.3", stream: false, input: "hello" }),
  }), directConfig(), { model: "", provider: "" });
  expect(response.status).toBe(200);
  await response.text();
  return { sends, reads };
}

describe("hard-lock fallback takes a fresh read before rerouting", () => {
  beforeEach(() => {
    observeMainQuotaCredential(mainToken, mainAccountId);
    observe({ weeklyPercent: 100, weeklyResetAt: Date.now() + 48 * 60 * 60_000 });
  });

  test("a stale blocking reading released by the fresh read keeps the native route", async () => {
    const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 2 * 60_000);
    try {
      const { sends, reads } = await dispatchDirect(() => Response.json({ plan_type: "pro", rate_limit: {
        allowed: true, primary_window: { used_percent: 4, limit_window_seconds: 604_800,
          reset_at: Math.floor((Date.now() + 7 * 24 * 60 * 60_000) / 1000) }, secondary_window: null } }));
      expect(reads).toEqual([`Bearer ${mainToken}`]);
      expect(sends).toEqual(["https://chatgpt.com/backend-api/codex/responses"]);
    } finally {
      clock.mockRestore();
    }
  });

  test("a stale blocking reading the fresh read confirms still reroutes", async () => {
    const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 2 * 60_000);
    try {
      const { sends, reads } = await dispatchDirect(() => Response.json({ plan_type: "pro", rate_limit: {
        allowed: true, primary_window: { used_percent: 100, limit_window_seconds: 604_800,
          reset_at: Math.floor((Date.now() + 48 * 60 * 60_000) / 1000) }, secondary_window: null } }));
      expect(reads).toHaveLength(1);
      expect(sends).toEqual(["https://fallback.example/v1/responses"]);
    } finally {
      clock.mockRestore();
    }
  });

  test("a fresh blocking reading reroutes without a read", async () => {
    const { sends, reads } = await dispatchDirect(() => { throw new Error("no read expected"); });
    expect(reads).toEqual([]);
    expect(sends).toEqual(["https://fallback.example/v1/responses"]);
  });
});

describe("pool alternatives must be entitled to the model", () => {
  const gatedModel = [...ACCOUNT_GATED_NATIVE_OPENAI_MODELS][0]!;
  function poolConfig(): OcxConfig {
    saveCodexAccountCredential("pool-a", {
      accessToken: "access-pool-a", refreshToken: "refresh-pool-a",
      expiresAt: Date.now() + 60 * 60_000, chatgptAccountId: "acct-pool-a",
    });
    return {
      providers: { deepseek: { adapter: "openai-responses", authMode: "key", baseUrl: "https://deepseek.example.test/v1" } },
      codexAccounts: [{ id: "pool-a", email: "pool@example.test", isMain: false, plan: "pro" }],
      codexMainAccountHardLockFallback: { model: "deepseek/deepseek-chat" },
    } as unknown as OcxConfig;
  }

  test("an eligible pool account not entitled to a gated model does not suppress the fallback", async () => {
    observe({ weeklyPercent: 100, weeklyResetAt: Date.now() + 48 * 60 * 60_000 });
    const resolve = spyOn(modelEntitlements, "resolveCodexModelEntitlements").mockResolvedValue({} as never);
    const entitled = spyOn(modelEntitlements, "entitledCodexAccountIdsForModel").mockReturnValue(new Set<string>());
    try {
      expect(await applyMainHardLockFallbackOverride({ model: gatedModel }, poolConfig())).toEqual({ sourceModel: gatedModel, targetModel: "deepseek/deepseek-chat" });
    } finally {
      resolve.mockRestore();
      entitled.mockRestore();
    }
  });

  test("an entitled eligible pool account still keeps the request on Codex", async () => {
    observe({ weeklyPercent: 100, weeklyResetAt: Date.now() + 48 * 60 * 60_000 });
    const resolve = spyOn(modelEntitlements, "resolveCodexModelEntitlements").mockResolvedValue({} as never);
    const entitled = spyOn(modelEntitlements, "entitledCodexAccountIdsForModel").mockReturnValue(new Set(["pool-a"]));
    try {
      expect(await applyMainHardLockFallbackOverride({ model: gatedModel }, poolConfig())).toBeNull();
    } finally {
      resolve.mockRestore();
      entitled.mockRestore();
    }
  });
});

