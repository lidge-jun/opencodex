/**
 * Process-wide background work belongs to the set of live servers, not to the
 * most recently started listener. These tests exercise real listeners because
 * bind rollback and out-of-order stop are the ownership boundaries that failed.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, saveConfig } from "../../src/config";
import { observeCodexLowQuota } from "../../src/codex/low-quota-observer";
import { MAIN_CODEX_ACCOUNT_ID } from "../../src/codex/account-id";
import { startServer, type StartServerDeps } from "../../src/server";
import { registerStateSweepAfterTick } from "../../src/lib/state-store-sweeper";
import { getActiveMemoryWatchdog } from "../../src/server/memory-watchdog";
import { acquireServerBackgroundLifecycle } from "../../src/server/background-lifecycle";
import {
  getStorageCleanupPolicyJobState,
  requestStorageCleanupPolicyRun,
  resetStorageCleanupPolicyJobForTestsAsync,
  setStorageCleanupPolicyJobTestHooks,
} from "../../src/storage/policy-job";
import {
  normalizeStorageCleanupPolicy,
  writeStorageCleanupPolicyToConfig,
} from "../../src/storage/policy";
import { stopStorageCleanupScheduler } from "../../src/storage/policy-scheduler";
import {
  drainStorageWorkers,
  liveStorageWorkerCount,
} from "../../src/storage/worker-lifecycle";
import type { OcxConfig } from "../../src/types";
import { SERVER_BUDGET_MS } from "../helpers/test-budget";
import { managementFetch } from "../helpers/management-auth";
import {
  installIsolatedCodexHome,
  type IsolatedCodexHome,
} from "../helpers/isolated-codex-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { INTERNAL_DEADLINE_MS } from "../helpers/test-budget";

type StartedServer = ReturnType<typeof startServer>;
type IntervalTimer = ReturnType<typeof setInterval>;
type TimeoutTimer = ReturnType<typeof setTimeout>;
type LoopKind = "memory-watchdog" | "state-store-sweeper" | "storage-policy-scheduler";

const previousApiToken = process.env.OPENCODEX_API_AUTH_TOKEN;
const previousHome = process.env.OPENCODEX_HOME;
let testDir = "";
let isolatedCodexHome: IsolatedCodexHome | null = null;
const servers = new Set<StartedServer>();

function baseConfig(storageCleanupPolicy?: OcxConfig["storageCleanupPolicy"]): OcxConfig {
  return {
    port: 0,
    hostname: "127.0.0.1",
    defaultProvider: "chatgpt",
    providers: {
      chatgpt: {
        adapter: "openai-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        authMode: "forward",
      },
    },
    ...(storageCleanupPolicy ? { storageCleanupPolicy } : {}),
  } as OcxConfig;
}

function trackedStart(port = 0, deps: StartServerDeps = {}): StartedServer {
  const server = startServer(port, deps);
  servers.add(server);
  return server;
}

async function stopTracked(server: StartedServer): Promise<void> {
  await server.stop(true);
  servers.delete(server);
}

function loopKindFromStack(stack: string): LoopKind | null {
  if (stack.includes("memory-watchdog.ts")) return "memory-watchdog";
  if (stack.includes("state-store-sweeper.ts")) return "state-store-sweeper";
  if (stack.includes("policy-scheduler.ts")) return "storage-policy-scheduler";
  return null;
}

function installBackgroundTimerProbe(): {
  active(kind: LoopKind): number;
  tick(kind: LoopKind): void;
  startupTimersStarted(): number;
  startupTimersCleared(): number;
  restore(): void;
} {
  const nativeSetInterval = globalThis.setInterval;
  const nativeClearInterval = globalThis.clearInterval;
  const nativeSetTimeout = globalThis.setTimeout;
  const nativeClearTimeout = globalThis.clearTimeout;
  const intervalKinds = new Map<IntervalTimer, LoopKind>();
  const intervalCallbacks = new Map<IntervalTimer, () => void>();
  const clearedIntervals = new Set<IntervalTimer>();
  const startupTimers = new Set<TimeoutTimer>();
  const clearedTimeouts = new Set<TimeoutTimer>();

  Object.defineProperty(globalThis, "setInterval", {
    configurable: true,
    value: ((...args: Parameters<typeof setInterval>) => {
      const timer = nativeSetInterval(...args);
      const kind = loopKindFromStack(new Error().stack ?? "");
      if (kind) {
        intervalKinds.set(timer, kind);
        intervalCallbacks.set(timer, args[0] as () => void);
      }
      return timer;
    }) as typeof setInterval,
    writable: true,
  });
  Object.defineProperty(globalThis, "clearInterval", {
    configurable: true,
    value: ((timer: IntervalTimer) => {
      clearedIntervals.add(timer);
      nativeClearInterval(timer);
    }) as typeof clearInterval,
    writable: true,
  });
  Object.defineProperty(globalThis, "setTimeout", {
    configurable: true,
    value: ((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
      const policyStartup = (new Error().stack ?? "").includes("policy-scheduler.ts");
      // Hold the zero-delay startup callback so an out-of-order stop can prove
      // whether it cancelled shared work. The final stop still clears it.
      const timer = nativeSetTimeout(callback, policyStartup ? 60_000 : delay, ...args);
      if (policyStartup) startupTimers.add(timer);
      return timer;
    }) as typeof setTimeout,
    writable: true,
  });
  Object.defineProperty(globalThis, "clearTimeout", {
    configurable: true,
    value: ((timer: TimeoutTimer) => {
      clearedTimeouts.add(timer);
      nativeClearTimeout(timer);
    }) as typeof clearTimeout,
    writable: true,
  });

  return {
    active(kind) {
      return [...intervalKinds].filter(([timer, timerKind]) => (
        timerKind === kind && !clearedIntervals.has(timer)
      )).length;
    },
    tick(kind) {
      for (const [timer, timerKind] of intervalKinds) {
        if (timerKind === kind && !clearedIntervals.has(timer)) intervalCallbacks.get(timer)!();
      }
    },
    startupTimersStarted() {
      return startupTimers.size;
    },
    startupTimersCleared() {
      return [...startupTimers].filter(timer => clearedTimeouts.has(timer)).length;
    },
    restore() {
      for (const timer of intervalKinds.keys()) nativeClearInterval(timer);
      for (const timer of startupTimers) nativeClearTimeout(timer);
      Object.defineProperty(globalThis, "setInterval", {
        configurable: true,
        value: nativeSetInterval,
        writable: true,
      });
      Object.defineProperty(globalThis, "clearInterval", {
        configurable: true,
        value: nativeClearInterval,
        writable: true,
      });
      Object.defineProperty(globalThis, "setTimeout", {
        configurable: true,
        value: nativeSetTimeout,
        writable: true,
      });
      Object.defineProperty(globalThis, "clearTimeout", {
        configurable: true,
        value: nativeClearTimeout,
        writable: true,
      });
    },
  };
}

function expectSharedLoopsActive(probe: ReturnType<typeof installBackgroundTimerProbe>): void {
  expect(getActiveMemoryWatchdog()).not.toBeNull();
  expect(probe.active("memory-watchdog")).toBe(1);
  expect(probe.active("state-store-sweeper")).toBe(1);
  expect(probe.active("storage-policy-scheduler")).toBe(1);
}

async function expectLivePolicySink(server: StartedServer): Promise<void> {
  const policy = normalizeStorageCleanupPolicy({
    enabled: true,
    trigger: { archivedBytesOver: 123 },
    target: { removeOldestPercent: 10 },
    schedule: "manual",
    mode: "quarantine",
  });
  writeStorageCleanupPolicyToConfig(policy);
  const response = await managementFetch(new URL("/api/storage/cleanup-policy", server.url));
  expect(response.status).toBe(200);
  expect((await response.json() as { trigger: { archivedBytesOver: number } }).trigger.archivedBytesOver)
    .toBe(123);
}

async function expectLivePolicyJobSink(server: StartedServer): Promise<void> {
  isolatedCodexHome = installIsolatedCodexHome("ocx-server-background-sink-");
  const policy = normalizeStorageCleanupPolicy({
    enabled: true,
    trigger: { archivedBytesOver: 456 },
    target: { removeOldestPercent: 10 },
    schedule: "manual",
    mode: "quarantine",
  });
  // saveConfig deliberately bypasses the direct policy sink. The in-process
  // job completion must be what refreshes the surviving server's live config.
  saveConfig(baseConfig(policy));
  setStorageCleanupPolicyJobTestHooks({ runInProcess: true });
  expect(requestStorageCleanupPolicyRun({
    reason: "manual",
    codexHome: isolatedCodexHome.path,
  }).accepted).toBe(true);
  const deadline = Date.now() + 5_000;
  while (getStorageCleanupPolicyJobState().status !== "idle" && Date.now() < deadline) {
    await Bun.sleep(5);
  }
  expect(getStorageCleanupPolicyJobState().status).toBe("idle");
  const response = await managementFetch(new URL("/api/storage/cleanup-policy", server.url));
  expect(response.status).toBe(200);
  expect((await response.json() as { trigger: { archivedBytesOver: number } }).trigger.archivedBytesOver)
    .toBe(456);
}

function seedArchived(codexHome: string): void {
  mkdirSync(join(codexHome, "archived_sessions"), { recursive: true });
  const archived = join(codexHome, "archived_sessions", "rollout-old.jsonl");
  writeFileSync(archived, "old-session");
  utimesSync(archived, new Date("2026-01-01"), new Date("2026-01-01"));
  const db = new Database(join(codexHome, "state_5.sqlite"));
  db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, archived INTEGER)");
  db.exec("INSERT INTO threads VALUES ('old', 'archived_sessions/rollout-old.jsonl', 1)");
  db.close();
}

// Worker spawn behind a live server on a loaded windows-latest shard; platform floor.
async function waitForLiveStorageWorker(timeoutMs = INTERNAL_DEADLINE_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (liveStorageWorkerCount() > 0) return;
    await Bun.sleep(5);
  }
  throw new Error("startup policy never spawned a storage Worker");
}

beforeEach(async () => {
  stopStorageCleanupScheduler();
  await resetStorageCleanupPolicyJobForTestsAsync();
  await drainStorageWorkers();
  testDir = mkdtempSync(join(tmpdir(), "ocx-server-background-lifecycle-"));
  process.env.OPENCODEX_HOME = testDir;
  process.env.OPENCODEX_API_AUTH_TOKEN = "server-background-test-token";
});

afterEach(async () => {
  for (const server of [...servers]) {
    try { await server.stop(true); } catch { /* assertion failure cleanup */ }
    servers.delete(server);
  }
  stopStorageCleanupScheduler();
  await resetStorageCleanupPolicyJobForTestsAsync();
  await drainStorageWorkers();
  setStorageCleanupPolicyJobTestHooks(null);
  isolatedCodexHome?.restore();
  isolatedCodexHome = null;
  if (previousApiToken === undefined) delete process.env.OPENCODEX_API_AUTH_TOKEN;
  else process.env.OPENCODEX_API_AUTH_TOKEN = previousApiToken;
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (testDir && existsSync(testDir)) removeTreeWithRetry(testDir);
  testDir = "";
});

describe("server background lifecycle", () => {
  test.skipIf(process.platform === "win32")("finished Codex update records are removed once, after the start and in the background", async () => {
    const folder = join(testDir, "codex-cli-update-recovery"), gone = Bun.spawnSync([process.execPath, "-e", ""]).pid;
    chmodSync(testDir, 0o700); mkdirSync(folder, { mode: 0o700 });
    for (let index = 0; index < 9; index++) {
      const token = "00000000-0000-4000-8000-00000000000" + index;
      writeFileSync(join(folder, token + ".json"), JSON.stringify({ version: 1, token, parentPid: gone, phase: "terminal", pgid: null }), { mode: 0o600 });
    }
    const later = globalThis.setTimeout, due: (() => void)[] = [];
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, delay?: number, ...args: unknown[]) => {
      if (!String(run).includes("cli-update-recovery-cleanup")) return later(run, delay, ...args);
      expect(delay).toBe(5_000); due.push(run); return later(() => {}, 0);
    }) as typeof setTimeout);
    try {
      saveConfig(baseConfig());
      servers.add(startServer(0)); servers.add(startServer(0));
    } finally { timers.mockRestore(); }
    expect(due).toHaveLength(1);
    expect(readdirSync(folder)).toHaveLength(9);
    due[0]!();
    for (const until = Date.now() + INTERNAL_DEADLINE_MS; readdirSync(folder).length > 5 && Date.now() < until;) await Bun.sleep(10);
    expect(readdirSync(folder)).toHaveLength(5);
  }, SERVER_BUDGET_MS);

  test("a server without low-quota work releases its process owner synchronously", async () => {
    const lease = acquireServerBackgroundLifecycle(() => {}, baseConfig());
    const completion = lease.release();
    try {
      expect(getActiveMemoryWatchdog()).toBeNull();
    } finally {
      await completion;
    }
  });

  test("authenticated low-quota history is bounded and an unauthenticated reader is refused", async () => {
    const config = baseConfig();
    config.codexAccounts = [{ id: "low-quota-pool", email: "pool@example.com", isMain: false }];
    config.codexPool = { lowQuotaProtection: {
      enabled: true, threshold: 80,
      windows: { short: false, weekly: true }, actions: { pause: false, notify: true },
    } };
    saveConfig(config);
    const server = trackedStart();
    observeCodexLowQuota("low-quota-pool", { weeklyPercent: 85, weeklyResetAt: Date.now() + 60_000 });
    await Promise.resolve();
    const url = new URL("/api/codex-auth/low-quota-events?limit=1", server.url);
    const refused = await fetch(url);
    expect(refused.status).toBe(401);
    const allowed = await managementFetch(url);
    expect(allowed.status).toBe(200);
    const body = await allowed.json() as { events: Array<{ accountId: string; window: string; percentUsed: number; status: string }> };
    expect(body.events).toHaveLength(1);
    expect(body.events[0]).toMatchObject({ accountId: "low-quota-pool", window: "weekly", percentUsed: 85, status: "logged" });
    expect((await managementFetch(new URL("/api/codex-auth/low-quota-events?limit=oops", server.url))).status).toBe(400);
    await stopTracked(server);
  });

  test("two live owners observe independently and either stop order preserves the survivor", async () => {
    const config = baseConfig();
    config.codexAccounts = [{ id: "low-quota-pool", email: "pool@example.com", isMain: false }];
    config.codexPool = { lowQuotaProtection: {
      enabled: true, threshold: 80,
      windows: { short: false, weekly: true }, actions: { pause: false, notify: true },
    } };
    saveConfig(config);
    const older = trackedStart();
    const newer = trackedStart();
    const reset = Date.now() + 60_000;
    observeCodexLowQuota("low-quota-pool", { weeklyPercent: 85, weeklyResetAt: reset });
    await Promise.resolve();
    const eventsOf = async (server: StartedServer) => {
      const response = await managementFetch(new URL("/api/codex-auth/low-quota-events", server.url));
      return (await response.json() as { events: Array<{ status: string }> }).events;
    };
    expect((await eventsOf(older)).filter(event => event.status === "logged")).toHaveLength(1);
    expect((await eventsOf(newer)).filter(event => event.status === "logged")).toHaveLength(1);
    await stopTracked(older);
    observeCodexLowQuota("low-quota-pool", { weeklyPercent: 85, weeklyResetAt: reset + 60_000 });
    await Promise.resolve();
    expect((await eventsOf(newer)).filter(event => event.status === "logged")).toHaveLength(2);
    await stopTracked(newer);
  });

  test("each server GET excludes another live owner's account events", async () => {
    const firstConfig = baseConfig();
    firstConfig.codexAccounts = [{ id: "low-quota-a", email: "a@example.com", isMain: false }];
    firstConfig.codexPool = { lowQuotaProtection: {
      enabled: true, threshold: 80,
      windows: { short: false, weekly: true }, actions: { pause: false, notify: true },
    } };
    saveConfig(firstConfig);
    const first = trackedStart();
    const secondConfig = baseConfig();
    secondConfig.codexAccounts = [{ id: "low-quota-b", email: "b@example.com", isMain: false }];
    secondConfig.codexPool = firstConfig.codexPool;
    saveConfig(secondConfig);
    const second = trackedStart();
    observeCodexLowQuota("low-quota-a", { weeklyPercent: 85 });
    observeCodexLowQuota("low-quota-b", { weeklyPercent: 85 });
    const accountIds = async (server: StartedServer) => {
      const response = await managementFetch(new URL("/api/codex-auth/low-quota-events", server.url));
      expect(response.status).toBe(200);
      const body = await response.json() as { events: Array<{ accountId: string }> };
      return body.events.map(event => event.accountId);
    };
    await expect(accountIds(first)).resolves.toEqual(["low-quota-a"]);
    await expect(accountIds(second)).resolves.toEqual(["low-quota-b"]);
    await stopTracked(second);
    await stopTracked(first);
  });

  test("a newer disabled server cannot suppress the older low-quota owner", async () => {
    const enabled = baseConfig();
    enabled.codexAccounts = [{ id: "low-quota-pool", email: "pool@example.com", isMain: false }];
    enabled.codexPool = { lowQuotaProtection: {
      enabled: true, threshold: 80,
      windows: { short: false, weekly: true }, actions: { pause: false, notify: true },
    } };
    saveConfig(enabled);
    const older = trackedStart();
    saveConfig(baseConfig());
    const newer = trackedStart();
    observeCodexLowQuota("low-quota-pool", { weeklyPercent: 85 });
    await Promise.resolve();
    const olderUrl = new URL("/api/codex-auth/low-quota-events", older.url);
    const newerUrl = new URL("/api/codex-auth/low-quota-events", newer.url);
    expect((await (await managementFetch(olderUrl)).json() as { events: unknown[] }).events).toHaveLength(1);
    expect((await (await managementFetch(newerUrl)).json() as { events: unknown[] }).events).toHaveLength(0);
    await stopTracked(newer);
    observeCodexLowQuota("low-quota-pool", { weeklyPercent: 90, weeklyResetAt: Date.now() + 60_000 });
    await Promise.resolve();
    expect((await (await managementFetch(olderUrl)).json() as { events: unknown[] }).events).toHaveLength(2);
    await stopTracked(older);
  });
  test("low-quota pause survives reload and server stop unregisters protection", async () => {
    const config = baseConfig();
    config.codexAccounts = [{ id: "low-quota-pool", email: "pool@example.com", isMain: false }];
    config.codexPool = { lowQuotaProtection: {
      enabled: true, threshold: 80,
      windows: { short: true, weekly: true }, actions: { pause: true, notify: false },
    } };
    saveConfig(config);
    const server = trackedStart();
    observeCodexLowQuota("low-quota-pool", { shortPercent: 85 });
    expect(loadConfig().pausedCodexAccountIds).toBeUndefined();
    await stopTracked(server);
    expect(loadConfig().pausedCodexAccountIds).toContain("low-quota-pool");
    // An account not previously paused would act if stop leaked the registration.
    observeCodexLowQuota(MAIN_CODEX_ACCOUNT_ID, { weeklyPercent: 95 });
    expect(loadConfig().pausedCodexAccountIds).toEqual(["low-quota-pool"]);
  });

  test("stopping the newer server preserves the older server's process-wide work", async () => {
    saveConfig(baseConfig());
    const probe = installBackgroundTimerProbe();
    const callbacks: string[] = [];
    const worker = (name: string) => () => registerStateSweepAfterTick({
      name: "codex-quota-auto-refresh",
      afterTick: () => { callbacks.push(name); },
    });
    try {
      const older = trackedStart(0, { registerCodexQuotaAutoRefreshWorker: worker("older") });
      const newer = trackedStart(0, { registerCodexQuotaAutoRefreshWorker: worker("newer") });
      expect(probe.startupTimersStarted()).toBe(1);

      probe.tick("state-store-sweeper");
      expect(callbacks).toEqual(["newer"]);

      await stopTracked(newer);

      probe.tick("state-store-sweeper");
      expect(callbacks).toEqual(["newer", "older"]);

      expect((await fetch(new URL("/healthz", older.url))).status).toBe(200);
      expectSharedLoopsActive(probe);
      expect(probe.startupTimersCleared()).toBe(0);
      await expectLivePolicySink(older);
      await expectLivePolicyJobSink(older);

      await stopTracked(older);
      expect(getActiveMemoryWatchdog()).toBeNull();
      expect(probe.active("memory-watchdog")).toBe(0);
      expect(probe.active("state-store-sweeper")).toBe(0);
      expect(probe.active("storage-policy-scheduler")).toBe(0);
      expect(probe.startupTimersCleared()).toBe(1);
    } finally {
      probe.restore();
    }
    // Two real servers, a policy job driven to idle, and both shutdowns: that whole
    // sequence is the assertion that one server's stop leaves the other's
    // process-wide work alone, and it measured 5.4s against Bun's 5s default.
  }, SERVER_BUDGET_MS);

  test("a newer bind failure preserves the older server's process-wide work", async () => {
    saveConfig(baseConfig());
    const probe = installBackgroundTimerProbe();
    const callbacks: string[] = [];
    const worker = (name: string) => () => registerStateSweepAfterTick({
      name: "codex-quota-auto-refresh",
      afterTick: () => { callbacks.push(name); },
    });
    try {
      const older = trackedStart(0, { registerCodexQuotaAutoRefreshWorker: worker("older") });
      expect(() => startServer(older.port, {
        registerCodexQuotaAutoRefreshWorker: worker("failed"),
      })).toThrow();

      probe.tick("state-store-sweeper");
      expect(callbacks).toEqual(["older"]);

      expect((await fetch(new URL("/healthz", older.url))).status).toBe(200);
      expectSharedLoopsActive(probe);
      expect(probe.startupTimersCleared()).toBe(0);
      await expectLivePolicySink(older);
      await expectLivePolicyJobSink(older);

      await stopTracked(older);
      expect(getActiveMemoryWatchdog()).toBeNull();
      expect(probe.active("memory-watchdog")).toBe(0);
      expect(probe.active("state-store-sweeper")).toBe(0);
      expect(probe.active("storage-policy-scheduler")).toBe(0);
      expect(probe.startupTimersCleared()).toBe(1);
    } finally {
      probe.restore();
    }
  });

  test("last-server stop aborts and drains a startup policy Worker", async () => {
    isolatedCodexHome = installIsolatedCodexHome("ocx-server-background-worker-");
    seedArchived(isolatedCodexHome.path);
    setStorageCleanupPolicyJobTestHooks({ blockMs: 5_000 });
    saveConfig(baseConfig(normalizeStorageCleanupPolicy({
      enabled: true,
      trigger: { archivedBytesOver: 0 },
      target: { removeOldestPercent: 50 },
      schedule: "startup",
      mode: "quarantine",
    })));

    const server = trackedStart();
    await waitForLiveStorageWorker();
    expect(liveStorageWorkerCount()).toBe(1);

    await stopTracked(server);

    expect(liveStorageWorkerCount()).toBe(0);
    expect(getStorageCleanupPolicyJobState()).toMatchObject({
      status: "idle",
      lastError: "aborted",
    });
  }, { timeout: 30_000 });
});
