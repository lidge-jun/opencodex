import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureConfigGeneration,
  reconcileStateGeneration,
  registerStateStore,
  registerStateSweepAfterTick,
  stateSweepAfterTickRegistrationCountForTests,
  resetStateStoreSweeperForTests,
  setGenerationContextBuilder,
  startStateStoreSweeper,
  stopStateStoreSweeper,
  sweepExpired,
  sweepExpiredOnWrite,
  sweepLiveness,
  type GenerationContext,
} from "../../src/lib/state-store-sweeper";
import {
  ocxStartProcessCacheSizeForTests,
  setOcxStartProcessCacheForTests,
  setOcxStartProcessProbeForTests,
  sweepDeadOcxStartProcessCache,
} from "../../src/config";
import { STATE_STORE_REGISTRATIONS, setLiveStateStoreConfig, reconcileLiveStateStores } from "../../src/lib/state-store-registrations";
import { clearComboRecallForTests, recallComboForLane, rememberComboForLane } from "../../src/server/responses/combo-session-recall";
import { getAccountSet, saveCredential } from "../../src/oauth/store";
import {
  clearAccountQuotaCache,
  clearProviderQuotaCache,
  fetchProviderQuotaReports,
  getCachedProviderAccountQuota,
} from "../../src/providers/quota";
import type { OcxConfig } from "../../src/types";
import { __resetVertexTokenCache, getVertexAccessToken } from "../../src/lib/gcp-adc";
import {
  configureAppOwnedMemoryBudget,
  registerRetainedStore,
  resetAppOwnedMemoryForTests,
} from "../../src/lib/app-owned-memory";
import { registerAppOwnedMemorySweepFallback } from "../../src/lib/app-owned-memory-stores";
import {
  clearResponseStateMemoryForTests,
  rememberResponseState,
  responseStateMetrics,
  RESPONSE_TTL_MS,
} from "../../src/responses/state";
import {
  __resetAntigravityReplayCache,
  antigravityReplayMetrics,
  observeAntigravityReplay,
} from "../../src/adapters/google-antigravity-replay";
import { removeTreeWithRetry } from "../helpers/remove-tree";

function context(
  generation: number,
  overrides: Partial<Omit<GenerationContext, "generation">> = {},
): GenerationContext {
  return {
    generation,
    providerNames: new Set(),
    comboIds: new Set(),
    comboTargets: new Set(),
    codexAccountIds: new Set(),
    oauthAccountKeys: new Set(),
    configRoots: new Set(),
    ...overrides,
  };
}

// The responses-continuation store now reclaims abandoned atomic-write temps on the liveness
// tick, so any test that drives a real tick performs filesystem work under OPENCODEX_HOME.
// Without this isolation the suite would scan (and could unlink inside) a developer's real
// ~/.opencodex as a side effect of a unit test.
let sweeperHome: string;
let previousSweeperHome: string | undefined;

beforeEach(() => {
  previousSweeperHome = process.env.OPENCODEX_HOME;
  sweeperHome = mkdtempSync(join(tmpdir(), "ocx-sweeper-home-"));
  process.env.OPENCODEX_HOME = sweeperHome;
  resetStateStoreSweeperForTests();
  clearComboRecallForTests();
  resetAppOwnedMemoryForTests();
  clearResponseStateMemoryForTests();
  __resetAntigravityReplayCache();
});
afterEach(() => {
  resetStateStoreSweeperForTests();
  clearComboRecallForTests();
  resetAppOwnedMemoryForTests();
  clearResponseStateMemoryForTests();
  __resetAntigravityReplayCache();
  setOcxStartProcessCacheForTests([]);
  setOcxStartProcessProbeForTests(null);
  if (previousSweeperHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousSweeperHome;
  removeTreeWithRetry(sweeperHome);
});

describe("state-store sweeper", () => {
  test("restores the live displaced after-tick owner after replacement cleanup", () => {
    const calls: string[] = [];
    const unregisterOlder = registerStateSweepAfterTick({
      name: "owner",
      afterTick: () => { calls.push("older"); },
    });
    const unregisterNewer = registerStateSweepAfterTick({
      name: "owner",
      afterTick: () => { calls.push("newer"); },
    });

    unregisterNewer();
    const timerCallbacks: Array<() => void> = [];
    const setSpy = spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void) => {
      timerCallbacks.push(callback);
      return { unref() {} };
    }) as typeof setInterval);
    const clearSpy = spyOn(globalThis, "clearInterval").mockImplementation(() => {});
    startStateStoreSweeper({ intervalMs: 10 });
    timerCallbacks[0]!();
    expect(calls).toEqual(["older"]);
    unregisterOlder();
    stopStateStoreSweeper();
    setSpy.mockRestore();
    clearSpy.mockRestore();
  });

  test("production registrations cover the hand-maintained owner inventory", () => {
    expect(STATE_STORE_REGISTRATIONS.map(registration => registration.name)).toEqual([
      "subagent-model-health",
      "api-key-cooldowns",
      "provider-request-pacing",
      "combo-target-cooldowns",
      "anthropic-routing-health",
      "anthropic-family-quota",
      "anthropic-rate-pauses",
      "anthropic-cooldown-generations",
      // #3019: the WHAM 401 recovery budget. Registered here deliberately — the inventory
      // is hand-maintained so a new store cannot be added without someone deciding it has
      // an owner and a sweep policy.
      "codex-quota-401-recovery",
      "responses-continuation",
      "antigravity-replay",
      "config-warning-memos",
      "catalog-warning-memos",
      "provider-fetch-warning-memos",
      "combo-warning-memos",
      "router-warning-memos",
      "codex-quota",
      "provider-quota-history",
      "codex-routing-health",
      "model-cache-history",
      "pool-rotation",
      "combo-rotation",
      "combo-session-recall",
      "provider-cache-affinity",
      "guardian-backoff",
      "codex-reauth",
      "oauth-reauth",
      "gcp-adc",
      "config-ownership",
      "oauth-flow-state",
      "ocx-start-process-cache",
    ]);
  });

  test("registered combo recall cleanup rejects an old completion after delete and recreate while retaining another owner", () => {
    registerStateStore(STATE_STORE_REGISTRATIONS.find(row => row.name === "combo-session-recall")!);
    const config: OcxConfig = {
      port: 0, defaultProvider: "a",
      providers: { a: { adapter: "openai-chat", baseUrl: "https://a.example/v1" } },
      combos: {
        first: { targets: [{ provider: "a", model: "m1" }] },
        other: { targets: [{ provider: "a", model: "m2" }] },
      },
    };
    setLiveStateStoreConfig(config);
    const staleGeneration = captureConfigGeneration();
    rememberComboForLane("first-lane", "first", { provider: "a", model: "m1" }, "visible-first", staleGeneration);
    rememberComboForLane("other-lane", "other", { provider: "a", model: "m2" }, "visible-other", staleGeneration);
    delete config.combos!.first;
    expect(reconcileLiveStateStores()).toEqual({ storesVisited: 1, rowsRemoved: 1 });
    config.combos!.first = { targets: [{ provider: "a", model: "m1" }] };
    expect(reconcileLiveStateStores()).toEqual({ storesVisited: 1, rowsRemoved: 0 });
    rememberComboForLane("first-lane", "first", { provider: "a", model: "m1" }, "visible-first", staleGeneration);
    expect(recallComboForLane(config, "first-lane", "visible-first")).toBeUndefined();
    expect(recallComboForLane(config, "other-lane", "visible-other")).toBe("other");
    rememberComboForLane("first-lane", "first", { provider: "a", model: "m1" }, "visible-new", captureConfigGeneration());
    expect(recallComboForLane(config, "first-lane", "visible-new")).toBe("first");
    delete config.providers.a;
    expect(reconcileLiveStateStores()).toEqual({ storesVisited: 1, rowsRemoved: 2 });
  });

  test("combo recall watermark rejects writers after a partially failed generation", () => {
    registerStateStore(STATE_STORE_REGISTRATIONS.find(row => row.name === "combo-session-recall")!);
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    const unregisterFailure = registerStateStore({ name: "failed-owner", reconcileGeneration: () => { throw new Error("retry"); } });
    const owners = context(0, {
      comboIds: new Set(["first"]), comboTargets: new Set(["first::a/m1"]), providerNames: new Set(["a"]),
    });
    const config: OcxConfig = {
      port: 0, defaultProvider: "a", providers: { a: { adapter: "openai-chat", baseUrl: "https://a.example/v1" } },
      combos: { first: { targets: [{ provider: "a", model: "m1" }] } },
    };
    try {
      reconcileStateGeneration(owners);
      expect(captureConfigGeneration()).toBe(0);
      rememberComboForLane("lane", "first", { provider: "a", model: "m1" }, "m1", 0);
      expect(recallComboForLane(config, "lane", "m1")).toBeUndefined();
      unregisterFailure();
      reconcileStateGeneration(owners);
      rememberComboForLane("lane", "first", { provider: "a", model: "m1" }, "m1", captureConfigGeneration());
      expect(recallComboForLane(config, "lane", "m1")).toBe("first");
    } finally {
      unregisterFailure();
      warning.mockRestore();
    }
  });

  describe("bounded combo recall retention", () => {
    const config: OcxConfig = {
      port: 0, defaultProvider: "a",
      providers: { a: { adapter: "openai-chat", baseUrl: "https://a.example/v1" } },
      combos: { first: { targets: [{ provider: "a", model: "m1" }] } },
    };
    const remember = (lane: string, responseModel: string) =>
      rememberComboForLane(lane, "first", { provider: "a", model: "m1" }, responseModel, captureConfigGeneration());
    /** A distinct model id of exactly 1 KiB, the largest this store will retain. */
    const fullModel = (index: number) => `${index}-`.padEnd(1024, "m");

    test("an unretainable model id declines the write instead of clearing the lane", () => {
      remember("lane", "kept-model");
      // A model id is provider-reported and arrives on the response, so its length is not
      // bounded upstream of here. Refusing to retain it must not also destroy what is there:
      // this callback carries a config generation, not a request order, so it cannot know its
      // own result is newer than the entry it would be erasing.
      remember("lane", "x".repeat(1025));
      expect(recallComboForLane(config, "lane", "kept-model")).toBe("first");

      // Measured in UTF-8 bytes, not code units: 600 three-byte characters is 1,800 bytes.
      remember("lane", "가".repeat(600));
      expect(recallComboForLane(config, "lane", "kept-model")).toBe("first");

      // And an oversized id never establishes a lane of its own.
      remember("fresh", "x".repeat(4096));
      expect(recallComboForLane(config, "fresh", "x".repeat(4096))).toBeUndefined();
    });

    test("the aggregate byte budget evicts the least recently written lane", () => {
      // 64 KiB holds exactly 64 maximum-size entries, well inside the 256-lane cap, so this
      // isolates the byte budget from the lane count.
      for (let i = 0; i < 64; i += 1) remember(`lane-${i}`, fullModel(i));
      expect(recallComboForLane(config, "lane-0", fullModel(0))).toBe("first");

      remember("lane-64", fullModel(64));
      expect(recallComboForLane(config, "lane-0", fullModel(0))).toBeUndefined();
      expect(recallComboForLane(config, "lane-1", fullModel(1))).toBe("first");
      expect(recallComboForLane(config, "lane-64", fullModel(64))).toBe("first");
    });

    test("a rewritten lane is charged once, not once per write", () => {
      // Replacing a lane must release the old entry's bytes. If it did not, 64 rewrites of one
      // lane would exhaust the whole budget and start evicting unrelated lanes.
      remember("stable", "stable-model");
      for (let i = 0; i < 64; i += 1) remember("churn", fullModel(i));
      expect(recallComboForLane(config, "stable", "stable-model")).toBe("first");
      expect(recallComboForLane(config, "churn", fullModel(63))).toBe("first");
    });

    test("a periodic tick expires a lane that is never read again and releases its bytes", () => {
      registerStateStore(STATE_STORE_REGISTRATIONS.find(row => row.name === "combo-session-recall")!);
      for (let i = 0; i < 64; i += 1) remember(`stale-${i}`, fullModel(i));

      // Before this the TTL was only evaluated on read or on a generation change, so a lane
      // nobody reads again held its entry for the life of the process.
      expect(sweepExpired(Date.now() + 30 * 60 * 1_000)).toEqual({ storesVisited: 1, rowsRemoved: 64 });
      expect(recallComboForLane(config, "stale-0", fullModel(0))).toBeUndefined();

      // The budget is genuinely free again: a full refill keeps its own oldest lane, which
      // could not happen if the swept entries had left their bytes behind.
      for (let i = 0; i < 64; i += 1) remember(`fresh-${i}`, fullModel(i));
      expect(recallComboForLane(config, "fresh-0", fullModel(0))).toBe("first");
    });
  });

  test("a sweeper tick expires continuation and Antigravity rows without store traffic", () => {
    rememberResponseState({ input: "old" }, { id: "resp_sweeper_ttl", output: [], status: "completed" });
    observeAntigravityReplay("gemini-3-pro", "session-old", [{
      thoughtSignature: "signature-long-enough-for-sweep",
      functionCall: { name: "lookup", args: { q: "old" } },
    }]);
    expect(responseStateMetrics().count).toBe(1);
    expect(antigravityReplayMetrics().sessions).toBe(1);

    for (const name of ["responses-continuation", "antigravity-replay"]) {
      registerStateStore(STATE_STORE_REGISTRATIONS.find(registration => registration.name === name)!);
    }
    // Past both retentions: the Antigravity replay cache expires after an hour, the responses
    // continuation store after RESPONSE_TTL_MS. One tick has to clear both rows.
    const result = sweepExpired(Date.now() + RESPONSE_TTL_MS + 60 * 60 * 1_000);
    expect(result.rowsRemoved).toBe(2);
    expect(responseStateMetrics().count).toBe(0);
    expect(antigravityReplayMetrics().sessions).toBe(0);
  });

  test("global fake-clock sweep invokes every production clock registration", () => {
    const visits: string[] = [];
    for (const registration of STATE_STORE_REGISTRATIONS) {
      registerStateStore({
        ...registration,
        ...(registration.sweepExpired ? {
          sweepExpired: (now: number) => {
            visits.push(`${registration.name}:ttl:${now}`);
            return registration.sweepExpired!(now);
          },
        } : {}),
        ...(registration.sweepLiveness ? {
          sweepLiveness: () => {
            visits.push(`${registration.name}:liveness`);
            return registration.sweepLiveness!();
          },
        } : {}),
      });
    }

    sweepExpired(123);
    sweepLiveness();
    // Two separate passes over the table, not one interleaved pass: sweepExpired visits every
    // TTL owner, then sweepLiveness visits every liveness owner. The previous per-registration
    // flatMap only matched because the single liveness owner happened to sit last in the table.
    expect(visits).toEqual([
      ...STATE_STORE_REGISTRATIONS.flatMap(registration => (
        registration.sweepExpired ? [`${registration.name}:ttl:123`] : []
      )),
      ...STATE_STORE_REGISTRATIONS.flatMap(registration => (
        registration.sweepLiveness ? [`${registration.name}:liveness`] : []
      )),
    ]);
  });

  test("expiry boundary removes expired rows and preserves live rows", () => {
    const rows = new Map([["past", 99], ["boundary", 100], ["live", 101]]);
    registerStateStore({
      name: "ttl",
      sweepExpired: now => {
        let removed = 0;
        for (const [key, deadline] of rows) {
          if (deadline > now) continue;
          rows.delete(key);
          removed += 1;
        }
        return removed;
      },
    });

    expect(sweepExpired(100).rowsRemoved).toBe(2);
    expect([...rows]).toEqual([["live", 101]]);
  });

  test("one throwing owner does not block later sweep owners", () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    let later = 0;
    registerStateStore({ name: "throws", sweepExpired: () => { throw new Error("secret detail"); } });
    registerStateStore({ name: "later", sweepExpired: () => { later += 1; return 1; } });

    expect(sweepExpired(0)).toEqual({ storesVisited: 2, rowsRemoved: 1 });
    expect(later).toBe(1);
    expect(warning.mock.calls[0]?.[0]).toBe("[state-store-sweeper] throws failed");
    expect(String(warning.mock.calls[0]?.[0])).not.toContain("secret detail");
    warning.mockRestore();
  });

  test("write-trigger uses the same callbacks synchronously without creating a queue", () => {
    const order: string[] = [];
    registerStateStore({ name: "a", sweepExpired: () => { order.push("a"); return 1; } });
    registerStateStore({ name: "b", sweepExpired: () => { order.push("b"); return 1; } });

    const result = sweepExpiredOnWrite(5);
    order.push("returned");
    expect(result).toEqual({ storesVisited: 2, rowsRemoved: 2 });
    expect(order).toEqual(["a", "b", "returned"]);
  });

  test("timer start is singleton unrefed and stop is idempotent", () => {
    const timers: Array<{ callback: () => void; unrefCalls: number }> = [];
    const cleared: unknown[] = [];
    const setSpy = spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void) => {
      const timer = { callback, unrefCalls: 0, unref() { this.unrefCalls += 1; } };
      timers.push(timer);
      return timer;
    }) as typeof setInterval);
    const clearSpy = spyOn(globalThis, "clearInterval").mockImplementation((timer => {
      cleared.push(timer);
    }) as typeof clearInterval);
    let ttl = 0;
    let liveness = 0;
    registerStateStore({
      name: "both",
      sweepExpired: () => { ttl += 1; return 0; },
      sweepLiveness: () => { liveness += 1; return 0; },
    });

    startStateStoreSweeper({ intervalMs: 10, now: () => 42 });
    startStateStoreSweeper({ intervalMs: 20, now: () => 43 });
    expect(timers).toHaveLength(2);
    expect(timers[0]!.unrefCalls).toBe(1);
    expect(timers[1]!.unrefCalls).toBe(1);
    expect(cleared).toEqual([timers[0]]);
    timers[1]!.callback();
    expect({ ttl, liveness }).toEqual({ ttl: 1, liveness: 1 });

    stopStateStoreSweeper();
    stopStateStoreSweeper();
    expect(cleared).toEqual([timers[0], timers[1]]);
    setSpy.mockRestore();
    clearSpy.mockRestore();
  });

  test("periodic sweep enforces bytes that become evictable via TTL expiry without write traffic", () => {
    const timers: Array<() => void> = [];
    const setSpy = spyOn(globalThis, "setInterval").mockImplementation(((callback: () => void) => {
      timers.push(callback);
      return { unref() {} };
    }) as typeof setInterval);
    const clearSpy = spyOn(globalThis, "clearInterval").mockImplementation(() => {});
    let expired = false;
    let retained = 4;
    registerStateStore({
      name: "ttl-transition",
      sweepExpired: now => { expired = now >= 42; return 0; },
    });
    registerRetainedStore({
      id: "sweep-transition",
      category: "caches",
      snapshot: () => ({
        count: retained > 0 ? 1 : 0,
        bytes: retained,
        evictableBytes: expired ? retained : 0,
        pinnedBytes: expired ? 0 : retained,
        oldestAt: expired && retained > 0 ? 1 : null,
      }),
      evictOldest: () => {
        const released = retained;
        retained = 0;
        return released;
      },
    });
    configureAppOwnedMemoryBudget(0);
    registerAppOwnedMemorySweepFallback();

    startStateStoreSweeper({ intervalMs: 10, now: () => 42 });
    expect(retained).toBe(4);
    timers[0]!();

    expect(retained).toBe(0);
    stopStateStoreSweeper();
    setSpy.mockRestore();
    clearSpy.mockRestore();
  });

  test("reconciliation runs only for a newer complete generation", () => {
    const seen: number[] = [];
    registerStateStore({ name: "owner", reconcileGeneration: next => { seen.push(next.generation); return 1; } });

    expect(reconcileStateGeneration(context(1)).rowsRemoved).toBe(1);
    expect(captureConfigGeneration()).toBe(1);
    expect(reconcileStateGeneration(context(1)).rowsRemoved).toBe(1);
    expect(captureConfigGeneration()).toBe(2);
    expect(seen).toEqual([1, 2]);
  });

  test("stale or duplicate generation cannot delete current keys", () => {
    const rows = new Set(["live", "removed"]);
    let last = 0;
    const reconcileOwner = (next: GenerationContext): number => {
      if (next.generation <= last) return 0;
      let removed = 0;
      for (const row of rows) {
        if (next.providerNames.has(row)) continue;
        rows.delete(row);
        removed += 1;
      }
      last = next.generation;
      return removed;
    };

    reconcileOwner(context(1, { providerNames: new Set(["live"]) }));
    expect([...rows]).toEqual(["live"]);
    reconcileOwner(context(1, { providerNames: new Set() }));
    expect([...rows]).toEqual(["live"]);
  });

  test("partial reconciliation retries every owner with a fresh context and a higher candidate", () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    let fail = true;
    let builds = 0;
    let ownerGeneration = 0;
    let liveProviders = new Set<string>();
    registerStateStore({
      name: "ok",
      reconcileGeneration: next => {
        if (next.generation <= ownerGeneration) return 0;
        ownerGeneration = next.generation;
        liveProviders = new Set(next.providerNames);
        return 0;
      },
    });
    registerStateStore({
      name: "flaky",
      reconcileGeneration: () => {
        if (fail) throw new Error("first");
        return 0;
      },
    });
    setGenerationContextBuilder(() => context(0, {
      providerNames: new Set([`build-${++builds}`]),
    }));

    reconcileStateGeneration(context(0, { providerNames: new Set(["first"]) }));
    expect(captureConfigGeneration()).toBe(0);
    expect(ownerGeneration).toBe(1);
    expect([...liveProviders]).toEqual(["first"]);
    fail = false;
    sweepExpiredOnWrite(0);
    expect(builds).toBe(1);
    expect(captureConfigGeneration()).toBe(2);
    expect(ownerGeneration).toBe(2);
    expect([...liveProviders]).toEqual(["build-1"]);
    warning.mockRestore();
  });

  test("partial reconcile failure keeps live-key writes accepted for new owners", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    const previousCredentials = process.env.GOOGLE_APPLICATION_CREDENTIALS;
    const previousCloudSdk = process.env.CLOUDSDK_CONFIG;
    const home = mkdtempSync(join(tmpdir(), "ocx-sweeper-gcp-live-"));
    delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
    process.env.CLOUDSDK_CONFIG = home;
    __resetVertexTokenCache();
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const startedPromise = new Promise<void>(resolve => { started = resolve; });
    let fetches = 0;
    const fetchImpl = (async () => {
      fetches += 1;
      started();
      await gate;
      return new Response(JSON.stringify({ access_token: "metadata-live", expires_in: 3600 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const gcp = STATE_STORE_REGISTRATIONS.find(row => row.name === "gcp-adc")!;
      registerStateStore(gcp);
      registerStateStore({ name: "later-failure", reconcileGeneration: () => { throw new Error("partial"); } });
      const late = getVertexAccessToken({ fetch: fetchImpl });
      await startedPromise;
      reconcileStateGeneration(context(0));
      expect(captureConfigGeneration()).toBe(0);
      release();
      expect(await late).toBe("metadata-live");
      expect(await getVertexAccessToken({ fetch: fetchImpl })).toBe("metadata-live");
      expect(fetches).toBe(1);
    } finally {
      release();
      __resetVertexTokenCache();
      warning.mockRestore();
      if (previousCredentials === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
      else process.env.GOOGLE_APPLICATION_CREDENTIALS = previousCredentials;
      if (previousCloudSdk === undefined) delete process.env.CLOUDSDK_CONFIG;
      else process.env.CLOUDSDK_CONFIG = previousCloudSdk;
      removeTreeWithRetry(home);
    }
  });

  test("liveness callbacks are separate from write-trigger sweeps", () => {
    let probes = 0;
    registerStateStore({ name: "pid", sweepLiveness: () => { probes += 1; return 0; } });
    sweepExpiredOnWrite(0);
    expect(probes).toBe(0);
    expect(sweepLiveness()).toEqual({ storesVisited: 1, rowsRemoved: 0 });
    expect(probes).toBe(1);
  });

  test("provider-quota late completion cannot resurrect a deleted provider or account row", async () => {
    const previousHome = process.env.OPENCODEX_HOME;
    const home = mkdtempSync(join(tmpdir(), "ocx-sweeper-quota-"));
    const originalFetch = globalThis.fetch;
    process.env.OPENCODEX_HOME = home;
    clearAccountQuotaCache();
    clearProviderQuotaCache();
    try {
      await saveCredential("anthropic", {
        access: "late-quota-token",
        refresh: "late-quota-refresh",
        // Fresh beyond the refresh skew, so that the first request is the quota request.
        expires: Date.now() + 3_600_000,
        accountId: "late-quota-account",
      });
      const accountId = getAccountSet("anthropic")!.activeAccountId;
      let release!: () => void;
      let started!: () => void;
      const startedPromise = new Promise<void>(resolve => { started = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      const calls: string[] = [];
      let deleted = false;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const { pathname } = new URL(input instanceof Request ? input.url : String(input));
        calls.push(pathname);
        // Only a cached row could still show the quota of the deleted provider.
        if (deleted || pathname !== "/api/oauth/usage") return new Response("{}", { status: 503 });
        started();
        await gate;
        return new Response(JSON.stringify({
          five_hour: { utilization: 12 },
          seven_day: { utilization: 34 },
        }), { status: 200 });
      }) as typeof fetch;
      const config = {
        defaultProvider: "anthropic",
        providers: {
          anthropic: { adapter: "anthropic", authMode: "oauth", baseUrl: "https://api.anthropic.com/v1" },
        },
      } as OcxConfig;
      const staleConfig = { ...config, providers: { ...config.providers } } as OcxConfig;
      const quotaRegistration = STATE_STORE_REGISTRATIONS.find(row => row.name === "provider-quota-history")!;
      registerStateStore(quotaRegistration);

      const late = fetchProviderQuotaReports(config, true);
      await Promise.race([startedPromise, late.then(() => { throw new Error("no quota request was made"); })]);
      expect(calls).toEqual(["/api/oauth/usage"]);
      delete config.providers.anthropic;
      reconcileStateGeneration(context(0));
      release();
      await late;
      deleted = true;

      expect(getCachedProviderAccountQuota("anthropic", accountId)).toBeNull();
      expect((await fetchProviderQuotaReports(staleConfig, false)).reports).toEqual([]);
    } finally {
      globalThis.fetch = originalFetch;
      clearAccountQuotaCache();
      clearProviderQuotaCache();
      if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
      else process.env.OPENCODEX_HOME = previousHome;
      removeTreeWithRetry(home);
    }
  });

  test("PID liveness probes at most 64, rotates, and deletes only ESRCH", () => {
    setOcxStartProcessCacheForTests(Array.from({ length: 70 }, (_, index) => [index + 1, true] as const));
    const probed: number[] = [];
    setOcxStartProcessProbeForTests(pid => {
      probed.push(pid);
      if (pid === 1) {
        const error = new Error("gone") as NodeJS.ErrnoException;
        error.code = "ESRCH";
        throw error;
      }
      if (pid === 2) {
        const error = new Error("denied") as NodeJS.ErrnoException;
        error.code = "EPERM";
        throw error;
      }
      if (pid === 3) throw new Error("unknown");
    });

    expect(sweepDeadOcxStartProcessCache()).toBe(1);
    expect(probed).toHaveLength(64);
    expect(ocxStartProcessCacheSizeForTests()).toBe(69);
    probed.length = 0;
    sweepDeadOcxStartProcessCache();
    expect(probed.length).toBeLessThanOrEqual(64);
    expect(probed).toContain(70);
    expect(ocxStartProcessCacheSizeForTests()).toBe(69);
  });

  test("PID liveness discards invalid keys without probing them", () => {
    setOcxStartProcessCacheForTests([[0, true], [-1, true], [1.5, true], [42, true]]);
    const probed: number[] = [];
    setOcxStartProcessProbeForTests(pid => { probed.push(pid); });

    expect(sweepDeadOcxStartProcessCache()).toBe(3);
    expect(probed).toEqual([42]);
    expect(ocxStartProcessCacheSizeForTests()).toBe(1);
  });
});

describe("sweeper registration and timer ownership", () => {
  function withClock(run: (timers: Array<{ tick(): void }>, cleared: unknown[]) => void) {
    const timers: Array<{ tick(): void; unref(): void }> = [];
    const cleared: unknown[] = [];
    const setSpy = spyOn(globalThis, "setInterval").mockImplementation(((tick: () => void) => {
      const timer = { tick, unref() {} };
      timers.push(timer);
      return timer;
    }) as typeof setInterval);
    const clearSpy = spyOn(globalThis, "clearInterval").mockImplementation((timer => {
      cleared.push(timer);
    }) as typeof clearInterval);
    try { run(timers, cleared); }
    finally {
      stopStateStoreSweeper();
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  }

  test("an obsolete stop handle cannot stop the replacement sweep timer", () => {
    withClock((timers, cleared) => {
      const first = startStateStoreSweeper();
      const second = startStateStoreSweeper();
      expect(cleared).toEqual([timers[0]]);
      first.stop();
      first.stop();
      expect(cleared).toEqual([timers[0]]);
      second.stop();
      second.stop();
      expect(cleared).toEqual([timers[0], timers[1]]);
    });
  });

  test("out-of-order detach unlinks displaced hooks and preserves the live predecessor", () => {
    withClock(timers => {
      const seen: string[] = [];
      const older = registerStateSweepAfterTick({ name: "owner", afterTick: () => { seen.push("older"); } });
      const middle = registerStateSweepAfterTick({ name: "owner", afterTick: () => { seen.push("middle"); } });
      const newer = registerStateSweepAfterTick({ name: "owner", afterTick: () => { seen.push("newer"); } });
      startStateStoreSweeper();
      middle(); middle();
      expect(stateSweepAfterTickRegistrationCountForTests()).toBe(2);
      timers[0]!.tick();
      newer();
      expect(stateSweepAfterTickRegistrationCountForTests()).toBe(1);
      timers[0]!.tick();
      older(); newer(); middle();
      expect(stateSweepAfterTickRegistrationCountForTests()).toBe(0);
      timers[0]!.tick();
      expect(seen).toEqual(["newer", "older"]);
    });
  });

  test("replacement churn retains only the live owners, not historical tombstones", () => {
    const older = registerStateSweepAfterTick({ name: "churn", afterTick() {} });
    const detached: Array<() => void> = [];
    let previous: (() => void) | undefined;
    for (let index = 0; index < 256; index++) {
      const current = registerStateSweepAfterTick({ name: "churn", afterTick() {} });
      if (previous) { previous(); detached.push(previous); }
      previous = current;
      expect(stateSweepAfterTickRegistrationCountForTests()).toBe(2);
    }
    previous!();
    expect(stateSweepAfterTickRegistrationCountForTests()).toBe(1);
    for (const detach of detached) detach();
    expect(stateSweepAfterTickRegistrationCountForTests()).toBe(1);
    older();
    expect(stateSweepAfterTickRegistrationCountForTests()).toBe(0);
  });

  test("self-detach restores the previous owner without preventing sibling callbacks", () => {
    withClock(timers => {
      const seen: string[] = [];
      const older = registerStateSweepAfterTick({ name: "self", afterTick: () => { seen.push("older"); } });
      const newer = registerStateSweepAfterTick({ name: "self", afterTick() { newer(); seen.push("newer"); } });
      const sibling = registerStateSweepAfterTick({ name: "sibling", afterTick: () => { seen.push("sibling"); } });
      startStateStoreSweeper();
      timers[0]!.tick(); timers[0]!.tick();
      expect(seen).toEqual(["newer", "sibling", "older", "sibling"]);
      older(); sibling();
      expect(stateSweepAfterTickRegistrationCountForTests()).toBe(0);
    });
  });

  test("old detach handles after reset cannot resurrect hooks or detach a fresh owner", () => {
    withClock(timers => {
      const seen: string[] = [];
      const older = registerStateSweepAfterTick({ name: "reset", afterTick: () => { seen.push("older"); } });
      const newer = registerStateSweepAfterTick({ name: "reset", afterTick: () => { seen.push("newer"); } });
      resetStateStoreSweeperForTests();
      const fresh = registerStateSweepAfterTick({ name: "reset", afterTick: () => { seen.push("fresh"); } });
      older(); newer(); older();
      expect(stateSweepAfterTickRegistrationCountForTests()).toBe(1);
      startStateStoreSweeper(); timers[0]!.tick();
      expect(seen).toEqual(["fresh"]);
      fresh();
      expect(stateSweepAfterTickRegistrationCountForTests()).toBe(0);
    });
  });
});
