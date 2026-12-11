import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMainAccountHardLockRecovery } from "../../src/codex/auth-api";
import { refreshMainHardLockBeforeRefusal, resetMainHardLockRefusalReadForTests } from "../../src/codex/auth-api/main-hard-lock-refusal-read";
import { MAIN_CODEX_ACCOUNT_ID as MAIN } from "../../src/codex/account-id";
import { reconcileMainCodexAccountRuntimeState, resetMainCodexAccountIdentityTrackingForTests } from "../../src/codex/account-lifecycle";
import { clearAccountNeedsReauth } from "../../src/codex/account-runtime-state";
import { captureMainQuotaWriter, clearMainAccountInfoCache } from "../../src/codex/main-account-cache";
import {
  getMainAccountHardLockStatus, registerMainHardLockRecheckHandler, resetMainHardLockRecheckSignalsForTests, signalMainHardLockRecheck,
} from "../../src/codex/main-account-hard-lock";
import { setMainAccountPlan } from "../../src/codex/main-account";
import { clearAccountQuota, setAccountQuotaFromParsed, type StoredAccountQuota } from "../../src/codex/quota";
import { clearCodexUpstreamHealth } from "../../src/codex/routing";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import { resetLifecycleDrainStateForTests } from "../../src/server/lifecycle";
import type { OcxConfig } from "../../src/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const accountId = "fixture-release-recovery-main";
const whamUrl = "https://chatgpt.com/backend-api/wham/usage";
const HOUR = 60 * 60_000;
let home: string;
let previousHome: string | undefined;
let previousCodexHome: string | undefined;
let previousFetch: typeof fetch;

function config(overrides: Partial<OcxConfig> = {}): OcxConfig {
  return { port: 10100, defaultProvider: "openai", providers: { openai: {
    adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex",
    authMode: "forward", codexAccountMode: "pool",
  } }, codexMainAccountHardLock: true, ...overrides };
}

function bearer(): string {
  const payload = Buffer.from(JSON.stringify({
    exp: Math.floor(Date.now() / 1000) + 86_400,
    "https://api.openai.com/auth": { chatgpt_account_id: accountId },
  })).toString("base64url");
  return `header.${payload}.signature`;
}

function observe(quota: Omit<StoredAccountQuota, "updatedAt">): void {
  const writer = captureMainQuotaWriter(accountId);
  if (!writer) throw new Error("Fixture identity must be observed");
  setAccountQuotaFromParsed(MAIN, quota, undefined, writer);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

/** WHAM answers with the next 5h window: low usage and a future reset. */
function nextWindow(): Response {
  return Response.json({ plan_type: "plus", rate_limit: {
    primary_window: { used_percent: 3, limit_window_seconds: 18_000, reset_at: Math.floor((Date.now() + 5 * HOUR) / 1000) },
  } });
}

function countWham(handler: () => Promise<Response> | Response) {
  const calls: string[] = [];
  globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0]) => {
    const url = String(input);
    calls.push(url);
    if (url !== whamUrl) throw new Error(`unexpected request ${url}`);
    return handler();
  }, { preconnect: previousFetch.preconnect });
  return calls;
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  previousCodexHome = process.env.CODEX_HOME;
  previousFetch = globalThis.fetch;
  home = mkdtempSync(join(tmpdir(), "ocx-main-release-recovery-"));
  process.env.OPENCODEX_HOME = home;
  process.env.CODEX_HOME = home;
  const aclOk = { success: true, exitCode: 0, timedOut: false, stdout: "" };
  setIcaclsRunnerForTests(() => aclOk);
  setAsyncIcaclsRunnerForTests(async () => aclOk);
  clearAccountQuota();
  clearAccountNeedsReauth(MAIN);
  clearCodexUpstreamHealth();
  clearMainAccountInfoCache();
  resetMainCodexAccountIdentityTrackingForTests();
  resetLifecycleDrainStateForTests();
  resetMainHardLockRefusalReadForTests();
  resetMainHardLockRecheckSignalsForTests();
  setMainAccountPlan(null);
  writeFileSync(join(home, "auth.json"), JSON.stringify({ tokens: {
    access_token: bearer(), refresh_token: "fixture-refresh", account_id: accountId,
  } }));
  reconcileMainCodexAccountRuntimeState();
});

afterEach(async () => {
  globalThis.fetch = previousFetch;
  clearAccountQuota();
  clearMainAccountInfoCache();
  resetMainCodexAccountIdentityTrackingForTests();
  resetLifecycleDrainStateForTests();
  resetMainHardLockRefusalReadForTests();
  resetMainHardLockRecheckSignalsForTests();
  try {
    await flushConfigDirHardeningForTests();
  } finally {
    setIcaclsRunnerForTests(null);
    setAsyncIcaclsRunnerForTests(null);
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    removeTreeWithRetry(home);
  }
});

describe("passed-reset release and recovery", () => {
  test("a passed reset admits at once and its recheck reads usage immediately, once per reset", async () => {
    observe({ shortPercent: 99, shortWindowSeconds: 18_000, shortResetAt: Date.now() - 1000 });
    const cfg = config();
    expect(getMainAccountHardLockStatus(cfg).state).toBe("unknown");
    const calls = countWham(() => nextWindow());
    await runMainAccountHardLockRecovery(cfg, { immediate: true });
    expect(calls).toHaveLength(1);
    expect(getMainAccountHardLockStatus(cfg).state).toBe("ready");
  });

  test("a failed recheck read keeps admitting and the next attempt waits for backoff", async () => {
    observe({ shortPercent: 99, shortWindowSeconds: 18_000, shortResetAt: Date.now() - 1000 });
    const cfg = config();
    const calls = countWham(() => new Response("unavailable", { status: 503 }));
    await runMainAccountHardLockRecovery(cfg, { immediate: true });
    expect(calls).toHaveLength(1);
    expect(getMainAccountHardLockStatus(cfg).state).toBe("unknown");
    await runMainAccountHardLockRecovery(cfg, { immediate: true });
    await runMainAccountHardLockRecovery(cfg);
    expect(calls).toHaveLength(1);
  });

  test("a paused main gets no recheck read", async () => {
    observe({ shortPercent: 99, shortWindowSeconds: 18_000, shortResetAt: Date.now() - 1000 });
    const calls = countWham(() => nextWindow());
    await runMainAccountHardLockRecovery(config({ pausedCodexAccountIds: [MAIN] }), { immediate: true });
    expect(calls).toHaveLength(0);
  });

  test("a recheck is signalled once per passed reset and base interval", () => {
    observe({ shortPercent: 99, shortWindowSeconds: 18_000, shortResetAt: Date.now() - 1000 });
    let signals = 0;
    const unregister = registerMainHardLockRecheckHandler(() => { signals += 1; });
    try {
      const status = getMainAccountHardLockStatus(config());
      const at = Date.now();
      signalMainHardLockRecheck(status, at);
      signalMainHardLockRecheck(status, at + 1000);
      expect(signals).toBe(1);
      signalMainHardLockRecheck(status, at + 60_000);
      expect(signals).toBe(2);
    } finally {
      unregister();
    }
  });

  test("a refusal on a fresh blocking reading still joins an in-flight recheck and is released by it", async () => {
    observe({ shortPercent: 99, shortWindowSeconds: 18_000, shortResetAt: Date.now() - 1000,
      weeklyPercent: 99, weeklyResetAt: Date.now() + 48 * HOUR });
    const cfg = config();
    const gate = deferred<void>();
    const calls = countWham(async () => {
      await gate.promise;
      return Response.json({ plan_type: "plus", rate_limit: {
        primary_window: { used_percent: 3, limit_window_seconds: 18_000, reset_at: Math.floor((Date.now() + 5 * HOUR) / 1000) },
        secondary_window: { used_percent: 10, limit_window_seconds: 604_800, reset_at: Math.floor((Date.now() + 48 * HOUR) / 1000) },
      } });
    });
    const recovery = runMainAccountHardLockRecovery(cfg, { immediate: true });
    // The weekly reading is seconds old: without the join this refusal would stand on it.
    const refusal = refreshMainHardLockBeforeRefusal(cfg);
    await new Promise(resolve => setTimeout(resolve, 10));
    gate.resolve();
    await recovery;
    expect(await refusal).toBe(true);
    expect(calls).toHaveLength(1);
  });

  test("a new main identity's recheck waits for the old identity's read and then reads for itself", async () => {
    observe({ shortPercent: 99, shortWindowSeconds: 18_000, shortResetAt: Date.now() - 1000 });
    const cfg = config();
    const gate = deferred<void>();
    const authorizations: (string | null)[] = [];
    globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input) !== whamUrl) throw new Error(`unexpected request ${String(input)}`);
      authorizations.push(new Headers(init?.headers).get("chatgpt-account-id"));
      if (authorizations.length === 1) await gate.promise;
      return nextWindow();
    }, { preconnect: previousFetch.preconnect });
    const first = runMainAccountHardLockRecovery(cfg, { immediate: true });
    await new Promise(resolve => setTimeout(resolve, 10));
    // The stored login switches to another account while the first read is pending.
    const other = "fixture-release-recovery-other";
    const otherBearer = `header.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 86_400,
      "https://api.openai.com/auth": { chatgpt_account_id: other } })).toString("base64url")}.signature`;
    writeFileSync(join(home, "auth.json"), JSON.stringify({ tokens: { access_token: otherBearer, refresh_token: "fixture-refresh-other", account_id: other } }));
    reconcileMainCodexAccountRuntimeState();
    const writer = captureMainQuotaWriter(other);
    if (!writer) throw new Error("replacement identity must be observed");
    setAccountQuotaFromParsed(MAIN, { shortPercent: 99, shortWindowSeconds: 18_000, shortResetAt: Date.now() - 2000 }, undefined, writer);
    const second = runMainAccountHardLockRecovery(cfg, { immediate: true });
    gate.resolve();
    await first;
    await second;
    expect(authorizations).toEqual([accountId, other]);
  });

  test("a refusal during an in-flight recovery read joins it instead of reading again", async () => {
    // Weekly still blocks on a stale reading; 5h passed and asks for a recheck.
    observe({ shortPercent: 99, shortWindowSeconds: 18_000, shortResetAt: Date.now() - 1000,
      weeklyPercent: 99, weeklyResetAt: Date.now() + 48 * HOUR });
    const cfg = config();
    const gate = deferred<void>();
    const calls = countWham(async () => {
      await gate.promise;
      return Response.json({ plan_type: "plus", rate_limit: {
        primary_window: { used_percent: 3, limit_window_seconds: 18_000, reset_at: Math.floor((Date.now() + 5 * HOUR) / 1000) },
        secondary_window: { used_percent: 10, limit_window_seconds: 604_800, reset_at: Math.floor((Date.now() + 48 * HOUR) / 1000) },
      } });
    });
    const recovery = runMainAccountHardLockRecovery(cfg, { immediate: true });
    const refusal = refreshMainHardLockBeforeRefusal(cfg, cfg, undefined, undefined, () => Date.now() + 120_000);
    await new Promise(resolve => setTimeout(resolve, 10));
    gate.resolve();
    await recovery;
    expect(await refusal).toBe(true);
    expect(calls).toHaveLength(1);
  });
});

