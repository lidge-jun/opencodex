import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { clearAccountQuota, setAccountQuotaFromParsed, settleQuotaPersistenceForTests } from "../../src/codex/quota";
import * as quotaPersistence from "../../src/codex/quota-persistence";
import * as providerQuotaDisk from "../../src/providers/account-quota-disk";
import * as backgroundWork from "../../src/lib/background-work";
import { setWindowsHardeningForTests } from "../../src/config/atomic-write";
import { heldHomeId } from "../../src/runtime/home-lease";
import { saveConfig } from "../../src/config";
import { flushConfigDirHardening, flushConfigDirHardeningForTests, hardenConfigDir } from "../../src/config/paths";
import * as windowsAcl from "../../src/lib/windows-secret-acl";
import * as windowsPrincipal from "../../src/lib/windows-user-principal";
import * as nativeStartup from "../../src/codex/native-profile-startup";
import { startServer } from "../../src/server";
import type { OcxConfig } from "../../src/types";
import { installIsolatedCodexHome, type IsolatedCodexHome } from "../helpers/isolated-codex-home";
import { removeTreeWithRetry } from "../helpers/remove-tree";

/**
 * On Windows, `hardenConfigDir()` starts an `icacls.exe` child that holds the config directory
 * open until it exits. `server.stop(true)` used to resolve without waiting for it, so a caller
 * that removed the directory right after a "clean" shutdown got EPERM/EBUSY (mandatory file
 * locking). Every Windows CI shard since e5d588669 failed on exactly that: the fixture teardown
 * of the account-store, auth-api and every live-server suite. The contract now: stop() settles
 * the flight the process itself started.
 */

let testDir = "";
let previousHome: string | undefined;
let isolatedCodexHome: IsolatedCodexHome | null = null;
const originalPlatform = process.platform;

function config(): OcxConfig {
  return {
    port: 0,
    hostname: "127.0.0.1",
    defaultProvider: "kimi",
    providers: { kimi: { adapter: "openai-chat", baseUrl: "https://kimi.test/v1", liveModels: false, models: ["k3"] } },
  };
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  isolatedCodexHome = installIsolatedCodexHome("ocx-stop-harden-codex-");
  testDir = mkdtempSync(join(tmpdir(), "ocx-stop-harden-"));
  process.env.OPENCODEX_HOME = testDir;
  saveConfig(config());
});

afterEach(async () => {
  Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
  await flushConfigDirHardeningForTests();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  isolatedCodexHome?.restore();
  isolatedCodexHome = null;
  if (testDir) removeTreeWithRetry(testDir);
});

test("server.stop(true) waits for the config-dir ACL flight the startup loadConfig started", async () => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let started = 0;
  const spy = spyOn(windowsAcl, "hardenSecretDirAsync").mockImplementation(async () => {
    started += 1;
    await pending;
    return { ok: true };
  });
  let server: ReturnType<typeof startServer> | null = null;
  try {
    server = startServer(0);
    expect(started).toBe(1);
    let stopped = false;
    const stopping = server.stop(true).then(() => { stopped = true; });
    // Deterministic oracle: wait until the listener is actually closed (a connect attempt is
    // refused) instead of guessing a delay. After that, the only thing keeping stop() open is
    // the held ACL flight.
    const port = server.port;
    let refused = false;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      refused = await fetch(`http://127.0.0.1:${port}/healthz`).then(() => false, () => true);
      if (refused) break;
      await Bun.sleep(5);
    }
    expect(refused).toBe(true);
    await Bun.sleep(5);
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(stopped).toBe(true);
    server = null;
  } finally {
    release();
    if (server) await server.stop(true);
    spy.mockRestore();
  }
});

test("server.stop(true) waits for a timed-out ACL child to exit before home removal", async () => {
  const server = startServer(0);
  // The started server reads its config again in the background, and that read can start a second flight right
  // after the first. A flight that is still running on the real clock and runner would make the hardenConfigDir()
  // below a no-op, and the child this case holds would never start. So wait until no permission work is left in
  // the temporary homes, and do not yield between that check and hardenConfigDir().
  const homes = dirname(testDir);
  do {
    await windowsAcl.flushWindowsSecretAclReapsBeforeRemoval(homes);
    await flushConfigDirHardeningForTests();
  } while (windowsAcl.windowsSecretAclReapPendingAtOrBelow(homes));
  windowsAcl.resetHardenedStateForTests();
  windowsAcl.setPlatformForTests("win32");
  windowsPrincipal.setAsyncWindowsPrincipalRunnerForTests(async () => ({
    success: true, exitCode: 0, timedOut: false, stdout: "S-1-5-21-1-2-3-1001\nTEST\\user\n",
  }));
  let now = 0;
  windowsAcl.setNowForTests(() => now);
  // Background work can arm a deadline too, so the last one is not always the held child's.
  const belts: (() => void)[] = [];
  windowsAcl.setAsyncIcaclsBeltSchedulerForTests(callback => {
    belts.push(callback);
    return () => {};
  });
  let started!: () => void;
  const childStarted = new Promise<void>(resolve => { started = resolve; });
  let release!: () => void;
  const childExited = new Promise<void>(resolve => { release = resolve; });
  windowsAcl.setAsyncIcaclsRunnerForTests(async args => {
    if (args[0] === testDir) { started(); await childExited; }
    return { success: true, exitCode: 0, timedOut: false, stdout: "" };
  });
  try {
    hardenConfigDir();
    await childStarted;
    now = 60_001;
    expect(belts.length).toBeGreaterThan(0);
    for (const fireBelt of belts.splice(0)) fireBelt();
    await flushConfigDirHardening(testDir);
    expect(windowsAcl.windowsSecretAclReapPendingAtOrBelow(testDir)).toBe(true);

    let stopped = false;
    const stopping = server.stop(true).then(() => { stopped = true; });
    const port = server.port;
    let refused = false;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      refused = await fetch(`http://127.0.0.1:${port}/healthz`).then(() => false, () => true);
      if (refused) break;
      await Bun.sleep(5);
    }
    expect(refused).toBe(true);
    await Bun.sleep(5);
    expect(stopped).toBe(false);

    release();
    await stopping;
    expect(windowsAcl.windowsSecretAclReapPendingAtOrBelow(testDir)).toBe(false);
    removeTreeWithRetry(testDir);
  } finally {
    release();
    await server.stop(true).catch(() => undefined);
    await windowsAcl.flushWindowsSecretAclReapsBeforeRemoval(testDir);
    windowsAcl.setAsyncIcaclsRunnerForTests(null);
    windowsAcl.setAsyncIcaclsBeltSchedulerForTests(null);
    windowsAcl.setNowForTests(null);
    windowsAcl.setPlatformForTests(null);
    windowsPrincipal.setAsyncWindowsPrincipalRunnerForTests(null);
    windowsPrincipal.resetWindowsPrincipalForTests();
    windowsAcl.resetHardenedStateForTests();
  }
});

test("server.stop(true) resolves promptly when no flight is in progress", async () => {
  const server = startServer(0);
  const t0 = Date.now();
  await server.stop(true);
  expect(Date.now() - t0).toBeLessThan(2_000);

  const owner = startServer(0);
  const path = join(testDir, "codex-quota-cache.json");
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const other = mkdtempSync(join(testDir, "remapped-"));
  const otherPath = join(other, "codex-quota-cache.json");
  const resumeOther = Promise.withResolvers<void>();
  const harden = windowsAcl.hardenSecretPathAsync;
  const spy = spyOn(windowsAcl, "hardenSecretPathAsync").mockImplementation(async (target, options) => {
    if (target.startsWith(path + ".ocx.")) {
      entered.resolve();
      await resume.promise;
    }
    if (target.startsWith(otherPath + ".ocx.")) await resumeOther.promise;
    return harden(target, options);
  });
  const drainStarted = Promise.withResolvers<string>();
  const drain = quotaPersistence.drainQuotaPersistence;
  const drainSpy = spyOn(quotaPersistence, "drainQuotaPersistence").mockImplementation(dir => {
    const pending = drain(dir);
    drainStarted.resolve(dir);
    return pending;
  });
  const track = backgroundWork.trackBackgroundWork;
  let queued = Promise.withResolvers<void>();
  const trackSpy = spyOn(backgroundWork, "trackBackgroundWork").mockImplementation((label, work) => {
    const pending = track(label, work);
    if (label === "codex-quota-cache-save") queued.resolve();
    return pending;
  });
  setWindowsHardeningForTests(true);
  try {
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 37 });
    await entered.promise;
    const queue = async (weeklyPercent: number) => {
      queued = Promise.withResolvers<void>();
      const previous = settleQuotaPersistenceForTests();
      setAccountQuotaFromParsed("pool-a", { weeklyPercent });
      await queued.promise;
      expect(settleQuotaPersistenceForTests()).not.toBe(previous);
    };
    await queue(48);
    process.env.OPENCODEX_HOME = other;
    await queue(59);
    const stopping = owner.stop(true);
    expect(await Promise.race([stopping.then(() => "stopped"), drainStarted.promise])).toBe(testDir);
    expect(heldHomeId(testDir)).not.toBeNull();
    resume.resolve();
    await stopping;
    expect(JSON.parse(readFileSync(path, "utf8")).quotas["pool-a"].weeklyPercent).toBe(48);
    resumeOther.resolve();
    await settleQuotaPersistenceForTests();
    expect(JSON.parse(readFileSync(otherPath, "utf8")).quotas["pool-a"].weeklyPercent).toBe(59);
    for (const dir of [testDir, other]) expect(readdirSync(dir).filter(name => name.endsWith(".tmp"))).toEqual([]);
    expect(heldHomeId(testDir)).toBeNull();
  } finally {
    resume.resolve();
    resumeOther.resolve();
    await settleQuotaPersistenceForTests();
    await owner.stop(true);
    process.env.OPENCODEX_HOME = testDir;
    trackSpy.mockRestore();
    drainSpy.mockRestore();
    spy.mockRestore();
    setWindowsHardeningForTests(null);
    clearAccountQuota();
  }
});

test("server.stop(true) keeps the writer lease until a running provider quota save lands", async () => {
  const owner = startServer(0);
  const path = join(testDir, "provider-account-quota-cache.json");
  const codexPath = join(testDir, "codex-quota-cache.json");
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const codexEntered = Promise.withResolvers<void>();
  const resumeCodex = Promise.withResolvers<void>();
  const harden = windowsAcl.hardenSecretPathAsync;
  const spy = spyOn(windowsAcl, "hardenSecretPathAsync").mockImplementation(async (target, options) => {
    if (target.startsWith(path + ".ocx.")) {
      entered.resolve();
      await resume.promise;
    }
    if (target.startsWith(codexPath + ".ocx.")) {
      codexEntered.resolve();
      await resumeCodex.promise;
    }
    return harden(target, options);
  });
  const drainStarted = Promise.withResolvers<string>();
  const drain = providerQuotaDisk.drainAccountQuotaPersistence;
  const drainSpy = spyOn(providerQuotaDisk, "drainAccountQuotaPersistence").mockImplementation(() => {
    const pending = drain();
    drainStarted.resolve("draining");
    return pending;
  });
  const codexDrain = Promise.withResolvers<string>();
  let codexDrains = 0;
  const drainCodex = quotaPersistence.drainQuotaPersistence;
  const codexDrainSpy = spyOn(quotaPersistence, "drainQuotaPersistence").mockImplementation(dir => {
    if (++codexDrains === 2) codexDrain.resolve("draining again");
    return drainCodex(dir);
  });
  setWindowsHardeningForTests(true);
  try {
    providerQuotaDisk.schedulePersistAccountQuotas(() => [["cursor\u0000acct-a", { monthlyPercent: 37, updatedAt: Date.now() }]]);
    await entered.promise;
    const stopping = owner.stop(true);
    expect(await Promise.race([stopping.then(() => "stopped"), drainStarted.promise])).toBe("draining");
    expect(heldHomeId(testDir)).not.toBeNull();
    // A Codex save that starts during the provider wait is drained before the lease goes too.
    setAccountQuotaFromParsed("pool-a", { weeklyPercent: 48 });
    await codexEntered.promise;
    resume.resolve();
    expect(await Promise.race([stopping.then(() => "stopped"), codexDrain.promise])).toBe("draining again");
    expect(heldHomeId(testDir)).not.toBeNull();
    resumeCodex.resolve();
    await stopping;
    expect(JSON.parse(readFileSync(path, "utf8")).rows["cursor\u0000acct-a"].monthlyPercent).toBe(37);
    expect(JSON.parse(readFileSync(codexPath, "utf8")).quotas["pool-a"].weeklyPercent).toBe(48);
    expect(heldHomeId(testDir)).toBeNull();
  } finally {
    resume.resolve();
    resumeCodex.resolve();
    await providerQuotaDisk.settleAccountQuotaPersistForTests();
    await settleQuotaPersistenceForTests();
    await owner.stop(true);
    codexDrainSpy.mockRestore();
    drainSpy.mockRestore();
    spy.mockRestore();
    setWindowsHardeningForTests(null);
    providerQuotaDisk.cancelPendingAccountQuotaPersist();
    clearAccountQuota();
  }
});

test("a rejected native-lifecycle release still drains the ACL flight before stop() settles", async () => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let flightSettled = false;
  const aclSpy = spyOn(windowsAcl, "hardenSecretDirAsync").mockImplementation(async () => {
    await pending;
    flightSettled = true;
    return { ok: true };
  });
  const releaseSpy = spyOn(nativeStartup, "releaseNativeMainStartupLifecycle").mockImplementation(async () => {
    throw new Error("native release exploded");
  });
  let server: ReturnType<typeof startServer> | null = null;
  // Kept separate and never nulled: the body nulls `server` to show stop() has settled, but
  // the real native-lifecycle release still has to run against the object startServer returned.
  let startedServer: ReturnType<typeof startServer> | null = null;
  try {
    server = startServer(0);
    startedServer = server;
    let settled: "pending" | "rejected" | "resolved" = "pending";
    let rejection: unknown;
    const stopping = server.stop(true).then(() => { settled = "resolved"; }, (error: unknown) => { settled = "rejected"; rejection = error; });
    await new Promise(resolve => setTimeout(resolve, 60));
    // The release already threw, but stop() must not settle until the flight is drained.
    expect(settled).toBe("pending");
    expect(flightSettled).toBe(false);
    release();
    await stopping;
    expect(flightSettled).toBe(true);
    expect(settled).toBe("rejected");
    // The original failure is what the caller sees; the flush never replaces it.
    expect(rejection).toBeInstanceOf(Error);
    expect((rejection as Error).message).toBe("native release exploded");
    server = null;
  } finally {
    release();
    releaseSpy.mockRestore();
    aclSpy.mockRestore();
    if (server) await server.stop(true).catch(() => undefined);
    if (startedServer) await nativeStartup.releaseNativeMainStartupLifecycle(startedServer);
    // The spoofed win32 platform makes startServer take a process-wide ownership block, and the
    // throwing spy meant it was never dropped: this case must not leave that gate blocked for
    // every later test file sharing the process.
    expect(nativeStartup.isNativeMainTrafficBlocked()).toBe(false);
  }
});

test("flushConfigDirHardening scopes to one directory and is a no-op for a stranger", async () => {
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const spy = spyOn(windowsAcl, "hardenSecretDirAsync").mockImplementation(async () => { await pending; return { ok: true }; });
  try {
    hardenConfigDir();
    let settled = false;
    const own = flushConfigDirHardening(testDir).then(() => { settled = true; });
    await flushConfigDirHardening(join(testDir, "not-a-flight"));
    expect(settled).toBe(false);
    release();
    await own;
    expect(settled).toBe(true);
  } finally {
    release();
    spy.mockRestore();
  }
});
