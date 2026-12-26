/** Commit 5: Codex burst account-move allowance (3 unanswered per destination; waiters await answer; never for model 400, deferred combo cooldown, or transient 5xx). */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  acquirePoolAccountMoveBurstSlot,
  clearPoolRecoveryState,
  CODEX_BURST_MOVE_MAX_UNANSWERED,
  configureSharedPoolBackpressure,
} from "../../src/routing/probe-lease";
import { handleResponses } from "../../src/server/responses";
import { clearCodexUpstreamHealth, clearThreadAccountMap } from "../../src/codex/routing";
import { clearPoolRotationState } from "../../src/codex/pool-rotation";
import { clearAccountQuota, updateAccountQuota } from "../../src/codex/quota";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { clearResponseStateForTests } from "../../src/responses/state";
import { resetCodexModelEntitlementCacheForTests } from "../../src/codex/model-entitlements";
import { bindStoredCodexPoolRoutingForTests } from "../helpers/codex-pool-routing";
import { acquireOwnedSpendHome } from "../helpers/owned-spend-home";
import type { OcxConfig } from "../../src/types";

function makeJwt(accountId: string, email: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    email,
    exp: Math.floor(Date.now() / 1000) + 3600,
    "https://api.openai.com/auth": { chatgpt_account_id: accountId, chatgpt_plan_type: "plus" },
  })).toString("base64url");
  return `${header}.${payload}.sig`;
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

describe("Commit 5 unit: acquirePoolAccountMoveBurstSlot", () => {
  beforeEach(() => {
    clearPoolRecoveryState();
    configureSharedPoolBackpressure({ windowMs: 10_000, maxRetryRatio: 0, minRecoveryAllowance: 0 });
  });

  afterEach(() => {
    clearPoolRecoveryState();
  });

  test("allows 3 unanswered moves per destination and queues the 4th until an answer arrives", async () => {
    expect(CODEX_BURST_MOVE_MAX_UNANSWERED).toBe(3);

    const a1 = await acquirePoolAccountMoveBurstSlot("dest-b");
    const a2 = await acquirePoolAccountMoveBurstSlot("dest-b");
    const a3 = await acquirePoolAccountMoveBurstSlot("dest-b");
    expect(a1.admitted && a2.admitted && a3.admitted).toBe(true);

    // Different destination has its own independent allowance of 3
    const c1 = await acquirePoolAccountMoveBurstSlot("dest-c");
    expect(c1.admitted).toBe(true);

    // 4th move to dest-b waits for an answer
    let fourthSettled = false;
    const fourthPromise = acquirePoolAccountMoveBurstSlot("dest-b").then(res => {
      fourthSettled = true;
      return res;
    });
    await Bun.sleep(15);
    expect(fourthSettled).toBe(false);

    // Answering one of the 3 as healthy wakes the 4th immediately
    if (a1.admitted) a1.lease.settle("healthy");
    const a4 = await fourthPromise;
    expect(fourthSettled).toBe(true);
    expect(a4.admitted).toBe(true);

    if (a2.admitted) a2.lease.settle("healthy");
    if (a3.admitted) a3.lease.settle("healthy");
    if (a4.admitted) a4.lease.settle("healthy");
    if (c1.admitted) c1.lease.settle("healthy");
  });

  test("failed answer rejects queued waiters and falls back to shared backpressure", async () => {
    const a1 = await acquirePoolAccountMoveBurstSlot("dest-b");
    const a2 = await acquirePoolAccountMoveBurstSlot("dest-b");
    const a3 = await acquirePoolAccountMoveBurstSlot("dest-b");
    expect(a1.admitted && a2.admitted && a3.admitted).toBe(true);

    const waiter = acquirePoolAccountMoveBurstSlot("dest-b");
    await Bun.sleep(10);

    // First move answers with failure -> waiter wakes immediately and is refused
    if (a1.admitted) a1.lease.settle("failed");
    const waiterResult = await waiter;
    expect(waiterResult.admitted).toBe(false);
    if (!waiterResult.admitted) expect(waiterResult.reason).toBe("destination-failed");

    if (a2.admitted) a2.lease.settle("neutral");
    if (a3.admitted) a3.lease.settle("neutral");

    // Subsequent attempt during failure window falls back to shared backpressure (currently 0)
    const afterFail = await acquirePoolAccountMoveBurstSlot("dest-b");
    expect(afterFail.admitted).toBe(false);
    if (!afterFail.admitted) expect(afterFail.reason).toBe("backpressure");
  });

  test("waiter respects AbortSignal and deadline", async () => {
    const leases = [
      await acquirePoolAccountMoveBurstSlot("dest-b"),
      await acquirePoolAccountMoveBurstSlot("dest-b"),
      await acquirePoolAccountMoveBurstSlot("dest-b"),
    ];
    const ac = new AbortController();
    const abortedWaiter = acquirePoolAccountMoveBurstSlot("dest-b", { signal: ac.signal });
    const deadlineWaiter = acquirePoolAccountMoveBurstSlot("dest-b", { deadlineAt: Date.now() + 25 });
    ac.abort();

    const r1 = await abortedWaiter;
    expect(r1).toEqual({ admitted: false, reason: "aborted" });
    const r2 = await deadlineWaiter;
    expect(r2).toEqual({ admitted: false, reason: "deadline" });

    for (const l of leases) if (l.admitted) l.lease.settle("neutral");
  });

  test("stale pre-reset lease settling after clearPoolRecoveryState cannot evict live post-reset burst state", async () => {
    const stale = await acquirePoolAccountMoveBurstSlot("dest-b");
    expect(stale.admitted).toBe(true);

    clearPoolRecoveryState();

    const live1 = await acquirePoolAccountMoveBurstSlot("dest-b");
    const live2 = await acquirePoolAccountMoveBurstSlot("dest-b");
    const live3 = await acquirePoolAccountMoveBurstSlot("dest-b");
    expect(live1.admitted && live2.admitted && live3.admitted).toBe(true);

    // Settling the pre-reset lease must not delete the live post-reset state for dest-b.
    if (stale.admitted) stale.lease.settle("healthy");

    let fourthSettled = false;
    const fourthPromise = acquirePoolAccountMoveBurstSlot("dest-b").then(res => {
      fourthSettled = true;
      return res;
    });
    await Bun.sleep(15);
    expect(fourthSettled).toBe(false);

    if (live1.admitted) live1.lease.settle("healthy");
    const a4 = await fourthPromise;
    expect(a4.admitted).toBe(true);

    if (live2.admitted) live2.lease.settle("healthy");
    if (live3.admitted) live3.lease.settle("healthy");
    if (a4.admitted) a4.lease.settle("healthy");
  });
});

describe("Commit 5 e2e: Codex Responses burst account moves", () => {
  let homeDir: string;
  let prevHome: string | undefined;
  let prevCodexHome: string | undefined;
  let releaseSpend: (() => void) | undefined;
  let config: OcxConfig;

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "ocx-wp4-c5-"));
    prevHome = process.env.OPENCODEX_HOME;
    prevCodexHome = process.env.CODEX_HOME;
    process.env.OPENCODEX_HOME = process.env.CODEX_HOME = homeDir;
    clearPoolRecoveryState();
    clearThreadAccountMap();
    clearCodexUpstreamHealth();
    clearAccountQuota();
    clearPoolRotationState();
    resetCodexModelEntitlementCacheForTests();

    saveCodexAccountCredential("acc-a", {
      accessToken: makeJwt("ws-a", "a@example.test"),
      refreshToken: "rt-a",
      expiresAt: Date.now() + 3_600_000,
      chatgptAccountId: "ws-a",
      email: "a@example.test",
      planType: "plus",
    });
    saveCodexAccountCredential("acc-b", {
      accessToken: makeJwt("ws-b", "b@example.test"),
      refreshToken: "rt-b",
      expiresAt: Date.now() + 3_600_000,
      chatgptAccountId: "ws-b",
      email: "b@example.test",
      planType: "plus",
    });
    updateAccountQuota("acc-a", 10);
    updateAccountQuota("acc-b", 10);
    bindStoredCodexPoolRoutingForTests();
    releaseSpend = acquireOwnedSpendHome();

    // Saturate the shared recovery ratio limiter so ONLY the separate burst allowance can admit moves.
    configureSharedPoolBackpressure({ windowMs: 10_000, maxRetryRatio: 0, minRecoveryAllowance: 0 });

    config = {
      port: 0,
      defaultProvider: "openai",
      activeCodexAccountId: "acc-a",
      autoSwitchThreshold: 80,
      upstreamFailoverThreshold: 3,
      codexPool: {
        strategy: "fill-first",
        poolOnly: true,
      },
      providers: {
        openai: {
          adapter: "openai-responses",
          authMode: "forward",
          codexAccountMode: "pool",
          upstreamWebsocket: false,
          baseUrl: "https://chatgpt.com/backend-api/codex",
          models: ["gpt-6.3-astra"],
        },
      },
      codexAccounts: [
        { id: "acc-a", email: "a@example.test", isMain: false },
        { id: "acc-b", email: "b@example.test", isMain: false },
      ],
    };
  });

  afterEach(() => {
    releaseSpend?.();
    releaseSpend = undefined;
    clearPoolRecoveryState();
    clearResponseStateForTests();
    clearThreadAccountMap();
    clearCodexUpstreamHealth();
    clearAccountQuota();
    clearPoolRotationState();
    resetCodexModelEntitlementCacheForTests();
    if (prevHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = prevHome;
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    rmSync(homeDir, { recursive: true, force: true });
  });

  function okSse(id: string): Response {
    const sse = [
      `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id, status: "in_progress" } })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id, status: "completed", output: [] } })}\n\n`,
    ].join("");
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
  }

  test("burst of 6 concurrent 429 moves gates at 3 unanswered on B and lets waiters succeed once B answers", async () => {
    const aGate = deferred();
    const bGates = Array.from({ length: 6 }, () => deferred());
    let aArrived = 0;
    let bInFlight = 0;
    let bMaxInFlight = 0;
    let bCount = 0;

    config.providers.openai!.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const ws = new Headers(init?.headers).get("chatgpt-account-id") ?? "";
      if (ws === "ws-a") {
        aArrived++;
        if (aArrived === 6) aGate.resolve();
        await aGate.promise;
        return Response.json(
          { error: { type: "usage_limit_reached", code: "usage_limit_reached", message: "Limit hit" } },
          { status: 429, headers: { "retry-after": "120" } },
        );
      }
      const idx = bCount++;
      bInFlight++;
      bMaxInFlight = Math.max(bMaxInFlight, bInFlight);
      await bGates[idx]!.promise;
      bInFlight--;
      return okSse(`resp_b_${idx}`);
    }) as typeof fetch;

    const requests = Array.from({ length: 6 }, (_, i) =>
      handleResponses(new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json", "session-id": `burst-${i}`, "thread-id": `thr-${i}` },
        body: JSON.stringify({ model: "gpt-6.3-astra", input: `req ${i}`, stream: true }),
      }), config, { model: "", provider: "" }),
    );

    // Wait until first 3 moves hit B
    for (let t = 0; t < 100 && bCount < 3; t++) await Bun.sleep(10);
    await Bun.sleep(25);
    // At most 3 unanswered moves in flight on B; requests 4..6 are waiting!
    expect(bCount).toBe(3);
    expect(bMaxInFlight).toBe(3);

    // Answer the first 3 on B -> waiters 4..6 wake up and proceed (still <= 3 concurrent)
    bGates[0]!.resolve();
    bGates[1]!.resolve();
    bGates[2]!.resolve();
    for (let t = 0; t < 100 && bCount < 6; t++) await Bun.sleep(10);
    expect(bCount).toBe(6);
    expect(bMaxInFlight).toBeLessThanOrEqual(3);

    bGates[3]!.resolve();
    bGates[4]!.resolve();
    bGates[5]!.resolve();

    const responses = await Promise.all(requests);
    for (const res of responses) {
      expect(res.status).toBe(200);
      await res.text();
    }
  });

  test("model 400 move does NOT use the burst allowance when shared backpressure is spent", async () => {
    const seenWorkspaces: string[] = [];
    config.providers.openai!.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const ws = new Headers(init?.headers).get("chatgpt-account-id") ?? "";
      seenWorkspaces.push(ws);
      return Response.json(
        { detail: "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account." },
        { status: 400 },
      );
    }) as typeof fetch;

    const res = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.3-astra", input: "hi", stream: false }),
    }), config, { model: "", provider: "" });
    await res.text();
    expect(res.status).toBe(400);
    expect(seenWorkspaces).toEqual(["ws-a"]);
  });

  test("deferred combo cooldown move does NOT use the burst allowance when shared backpressure is spent", async () => {
    const seenWorkspaces: string[] = [];
    const resetAtSec = Math.floor(Date.now() / 1000) + 600;
    config.providers.openai!.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const ws = new Headers(init?.headers).get("chatgpt-account-id") ?? "";
      seenWorkspaces.push(ws);
      return Response.json(
        { error: { type: "usage_limit_reached", code: "usage_limit_reached", message: "Limit hit" } },
        { status: 429, headers: { "x-codex-primary-reset-at": String(resetAtSec) } },
      );
    }) as typeof fetch;

    const res = await handleResponses(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.3-astra", input: "hi", stream: false }),
    }), config, { model: "", provider: "" }, {
      comboAttempt: true,
      deferCodexResetDerivedCooldown: true,
    });
    await res.text();
    expect(res.status).toBe(429);
    expect(seenWorkspaces).toEqual(["ws-a"]);
  });
});
