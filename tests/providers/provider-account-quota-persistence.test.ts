import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cancelPendingAccountQuotaPersist,
  readPersistedAccountQuotas,
  readPersistedKiroVerdicts,
  schedulePersistAccountQuotas,
  settleAccountQuotaPersistForTests,
} from "../../src/providers/account-quota-disk";
import { setWindowsHardeningForTests } from "../../src/config/atomic-write";
import { pendingBackgroundWork } from "../../src/lib/background-work";
import { resetHardenedStateForTests, setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests, setPlatformForTests } from "../../src/lib/windows-secret-acl";
import { setSyntheticWindowsPrincipalForTests } from "../../src/lib/windows-user-principal";
import { clearAccountQuotaCache, forgetCachedProviderAccountQuota } from "../../src/providers/quota/account-cache";
import type { ProviderQuota } from "../../src/providers/quota-types";
import { kiroEvidenceIdentity } from "../../src/providers/kiro-account-state-disk";
import type { ProviderAccount } from "../../src/oauth/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const previousHome = process.env.OPENCODEX_HOME;
let home: string;
const FILE = "provider-account-quota-cache.json";
const KEY = "cursor\u0000acct-a";
const aclSuccess = { success: true, exitCode: 0, timedOut: false, stdout: "" };

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const pause = () => wait(400);
const settle = async () => { await pause(); await settleAccountQuotaPersistForTests(); };
/** Waits for the condition itself, so a slow runner only makes the case slower. */
async function until(reached: () => boolean) {
  for (let i = 0; i < 400 && !reached(); i++) await wait(5);
  expect(reached()).toBe(true);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-quota-persist-"));
  process.env.OPENCODEX_HOME = home;
  // A Windows save runs its permission commands as children; real ones outlast these timers.
  setSyntheticWindowsPrincipalForTests("*S-1-5-21-1-2-3-1001");
  setIcaclsRunnerForTests(() => aclSuccess);
  setAsyncIcaclsRunnerForTests(async () => aclSuccess);
});

afterEach(async () => {
  cancelPendingAccountQuotaPersist();
  await settleAccountQuotaPersistForTests();
  setIcaclsRunnerForTests(null);
  setAsyncIcaclsRunnerForTests(null);
  setSyntheticWindowsPrincipalForTests(null);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

const quota = (percent: number, updatedAt = Date.now()): ProviderQuota => ({
  monthlyPercent: percent,
  updatedAt,
});

describe("provider account quota persistence", () => {
  test("Kiro rows require a stable identity without exposing credential fields", async () => {
    const account: ProviderAccount = { id: "acct-a", loginId: "11111111-1111-4111-8111-111111111111",
      credential: { access: "secret-access", refresh: "secret-refresh", expires: 0,
        email: "private@example.com", kiro: { profileArn: "arn:aws:codewhisperer:us-east-1:123456789012:profile/PRIVATE",
          clientId: "secret-client" } } };
    const key = "kiro\u0000acct-a";
    const identity = kiroEvidenceIdentity(account);
    schedulePersistAccountQuotas(() => [[key, { ...quota(45), identity }]]);
    await settle();
    const raw = readFileSync(join(home, FILE), "utf8");
    expect(raw).toContain(identity);
    expect(raw).toContain("monthlyPercent");
    for (const secret of ["secret-access", "secret-refresh", "private@example.com", "profile/PRIVATE", "secret-client"])
      expect(raw).not.toContain(secret);
    schedulePersistAccountQuotas(() => [[key, quota(45)]]);
    await settle();
    expect(readPersistedAccountQuotas().has(key)).toBe(false);
  });
  test("rows survive a restart", async () => {
    schedulePersistAccountQuotas(() => [[KEY, quota(15)]]);
    await settle();
    expect(readPersistedAccountQuotas().get(KEY)?.monthlyPercent).toBe(15);
  });

  test("a stale snapshot is discarded rather than ordering the pool on old data", async () => {
    schedulePersistAccountQuotas(() => [[KEY, quota(15, Date.now() - 7 * 60 * 60_000)]]);
    await settle();
    expect(readPersistedAccountQuotas().size).toBe(0);
  });

  test("a corrupt file is ignored instead of breaking startup", () => {
    writeFileSync(join(home, FILE), "{ not json");
    expect(readPersistedAccountQuotas().size).toBe(0);
  });

  test("a file from a future schema version is ignored", () => {
    writeFileSync(join(home, FILE), JSON.stringify({ version: 2, rows: { [KEY]: quota(5) } }));
    expect(readPersistedAccountQuotas().size).toBe(0);
  });

  test("a missing file is not an error", () => {
    expect(existsSync(join(home, FILE))).toBe(false);
    expect(readPersistedAccountQuotas().size).toBe(0);
  });

  test("the snapshot carries percentages only, never credentials or identities", async () => {
    schedulePersistAccountQuotas(() => [[KEY, quota(15)]]);
    await settle();
    const raw = readFileSync(join(home, FILE), "utf8");
    expect(raw).toContain("monthlyPercent");
    for (const forbidden of ["access", "refresh", "Bearer", "@", "profileArn", "clientSecret"]) {
      expect(raw).not.toContain(forbidden);
    }
  });

  test("writes are debounced so a burst costs one file write", async () => {
    for (let i = 0; i < 5; i++) schedulePersistAccountQuotas(() => [[KEY, quota(i)]]);
    await settle();
    expect(readPersistedAccountQuotas().get(KEY)?.monthlyPercent).toBe(4);
  });

  test("a cancelled write leaves no file behind", async () => {
    schedulePersistAccountQuotas(() => [[KEY, quota(15)]]);
    cancelPendingAccountQuotaPersist();
    await settle();
    expect(existsSync(join(home, FILE))).toBe(false);
  });
});

describe("provider quota snapshot deadlines", () => {
  let elapsed: number;
  let restoreClock: () => void;
  const advance = (ms: number) => {
    elapsed += ms;
    jest.advanceTimersByTime(ms);
  };

  beforeEach(() => {
    jest.useFakeTimers();
    elapsed = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => elapsed);
    restoreClock = () => clock.mockRestore();
  });

  afterEach(() => {
    cancelPendingAccountQuotaPersist();
    restoreClock();
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  test("a short burst keeps the 250 ms idle debounce", async () => {
    schedulePersistAccountQuotas(() => [[KEY, quota(10)]]);
    advance(100);
    schedulePersistAccountQuotas(() => [[KEY, quota(20)]]);
    advance(249);
    expect(existsSync(join(home, FILE))).toBe(false);
    advance(1);
    await settleAccountQuotaPersistForTests();
    expect(readPersistedAccountQuotas().get(KEY)?.monthlyPercent).toBe(20);
  });

  test("sustained updates persist the latest row and verdict callbacks every second", async () => {
    const key = "kiro\u0000acct-a";
    const identity = "a".repeat(64);
    for (let batch = 0; batch < 2; batch++) {
      for (let update = 1; update <= 10; update++) {
        const percent = batch * 10 + update;
        schedulePersistAccountQuotas(() => [[key, { ...quota(percent), identity }]],
          () => [[key, { exhausted: percent >= 20, identity, observedAt: Date.now() }]]);
        advance(100);
      }
      await settleAccountQuotaPersistForTests();
      expect(readPersistedAccountQuotas().get(key)?.monthlyPercent).toBe((batch + 1) * 10);
      expect(readPersistedKiroVerdicts().get(key)?.exhausted).toBe(batch === 1);
    }
  });

  test("cancellation resets the deadline before the next home schedules a write", async () => {
    const oldHome = home;
    for (let update = 0; update < 9; update++) {
      schedulePersistAccountQuotas(() => [[KEY, quota(update)]]);
      advance(100);
    }
    cancelPendingAccountQuotaPersist();
    home = mkdtempSync(join(tmpdir(), "ocx-quota-persist-next-"));
    process.env.OPENCODEX_HOME = home;
    try {
      schedulePersistAccountQuotas(() => [["cursor\u0000new-account", quota(15)]]);
      advance(249);
      expect(existsSync(join(home, FILE))).toBe(false);
      expect(existsSync(join(oldHome, FILE))).toBe(false);
      advance(1);
      await settleAccountQuotaPersistForTests();
      expect([...readPersistedAccountQuotas().keys()]).toEqual(["cursor\u0000new-account"]);
    } finally {
      removeTreeWithRetry(oldHome);
    }
  });

  test("a failed write remains best-effort and the next update gets a fresh debounce", async () => {
    mkdirSync(join(home, FILE));
    schedulePersistAccountQuotas(() => [[KEY, quota(10)]]);
    expect(() => advance(250)).not.toThrow();
    // Windows retries the refused replacement on timers, which are fake here.
    let settled = false;
    void settleAccountQuotaPersistForTests().then(() => { settled = true; });
    for (let i = 0; i < 500 && !settled; i++) {
      for (let k = 0; k < 100; k++) await Promise.resolve();
      if (!settled) advance(25);
    }
    expect(settled).toBe(true);
    rmdirSync(join(home, FILE));
    advance(1_000);
    schedulePersistAccountQuotas(() => [[KEY, quota(20)]]);
    advance(249);
    expect(existsSync(join(home, FILE))).toBe(false);
    advance(1);
    await settleAccountQuotaPersistForTests();
    expect(readPersistedAccountQuotas().get(KEY)?.monthlyPercent).toBe(20);
  });
});

// #7815: a cache write under the config root waits out an overlapping optional config-root ACL
// flight, whose inheritance would otherwise race the new file's explicit grant.
test("a snapshot write waits for an in-flight config-root ACL flight, then lands", async () => {
  const acl = await import("../../src/lib/windows-secret-acl");
  const { setSyntheticWindowsPrincipalForTests } = await import("../../src/lib/windows-user-principal");
  const success = { success: true, exitCode: 0, timedOut: false, stdout: "" };
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  acl.resetHardenedStateForTests();
  acl.setPlatformForTests("win32");
  setSyntheticWindowsPrincipalForTests("*S-1-5-21-1-2-3-1001");
  acl.setIcaclsRunnerForTests(() => success);
  acl.setAsyncIcaclsRunnerForTests(async () => { entered(); await held; return success; });
  try {
    const flight = acl.hardenSecretDirAsync(home, { required: false });
    await started;
    try {
      schedulePersistAccountQuotas(() => [[KEY, quota(15)]]);
      await pause();
      expect(existsSync(join(home, FILE))).toBe(false);
    } finally { release(); await flight; }
    await settle();
    expect(readPersistedAccountQuotas().get(KEY)?.monthlyPercent).toBe(15);
  } finally {
    acl.setAsyncIcaclsRunnerForTests(null);
    acl.setIcaclsRunnerForTests(null);
    acl.setPlatformForTests(null);
    setSyntheticWindowsPrincipalForTests(null);
    acl.resetHardenedStateForTests();
  }
});

test("a snapshot still waiting for ACL admission is dropped by cancellation", async () => {
  const acl = await import("../../src/lib/windows-secret-acl");
  const { setSyntheticWindowsPrincipalForTests } = await import("../../src/lib/windows-user-principal");
  const success = { success: true, exitCode: 0, timedOut: false, stdout: "" };
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  acl.resetHardenedStateForTests();
  acl.setPlatformForTests("win32");
  setSyntheticWindowsPrincipalForTests("*S-1-5-21-1-2-3-1001");
  acl.setIcaclsRunnerForTests(() => success);
  acl.setAsyncIcaclsRunnerForTests(async () => { entered(); await held; return success; });
  try {
    const flight = acl.hardenSecretDirAsync(home, { required: false });
    await started;
    try {
      schedulePersistAccountQuotas(() => [[KEY, quota(15)]]);
      await pause();
      // The timer fired and the write is waiting; a clear must still win.
      cancelPendingAccountQuotaPersist();
    } finally { release(); await flight; }
    await settle();
    expect(existsSync(join(home, FILE))).toBe(false);
  } finally {
    acl.setAsyncIcaclsRunnerForTests(null);
    acl.setIcaclsRunnerForTests(null);
    acl.setPlatformForTests(null);
    setSyntheticWindowsPrincipalForTests(null);
    acl.resetHardenedStateForTests();
  }
});

test("a Windows save runs its permission commands off the event loop, one save at a time", async () => {
  const acl = await import("../../src/lib/windows-secret-acl");
  const onThread: string[] = [];
  const saves = new Set<string>();
  let gate = Promise.withResolvers<void>();
  const harden = acl.hardenSecretPathAsync;
  // Held before the permission step registers, so only the writer's own order keeps the next save out.
  const spy = spyOn(acl, "hardenSecretPathAsync").mockImplementation(async (target, options) => {
    if (target.includes(`${FILE}.ocx.`)) { saves.add(target); await gate.promise; }
    return harden(target, options);
  });
  const saved = () => readPersistedAccountQuotas().get(KEY)?.monthlyPercent;
  resetHardenedStateForTests();
  setPlatformForTests("win32");
  setSyntheticWindowsPrincipalForTests("*S-1-5-21-1-2-3-1001");
  setWindowsHardeningForTests(true);
  setIcaclsRunnerForTests(args => { onThread.push(args[0]!); return aclSuccess; });
  const fire = async (percent: number, running: number) => {
    const before = settleAccountQuotaPersistForTests();
    schedulePersistAccountQuotas(() => [[KEY, quota(percent)]]);
    await until(() => settleAccountQuotaPersistForTests() !== before);
    await until(() => saves.size === running);
  };
  const dropped = async (drop: () => void) => {
    gate = Promise.withResolvers<void>();
    await fire(55, saves.size + 1);
    drop();
    gate.resolve();
    await settleAccountQuotaPersistForTests();
    // Rows dropped after the save started are not published by it.
    expect(saved()).not.toBe(55);
    await settle();
  };
  try {
    for (const percent of [15, 20, 25]) await fire(percent, 1);
    expect({ onThread, saves: saves.size, file: existsSync(join(home, FILE)) }).toEqual({ onThread: [], saves: 1, file: false });
    expect(pendingBackgroundWork()).toContain("provider-quota-cache-save");
    gate.resolve();
    await settleAccountQuotaPersistForTests();
    // Two saves were waiting; the newest covers both.
    expect({ saves: saves.size, saved: saved() }).toEqual({ saves: 2, saved: 25 });

    gate = Promise.withResolvers<void>();
    await fire(35, 3);
    await fire(45, 3);
    cancelPendingAccountQuotaPersist();
    gate.resolve();
    await settleAccountQuotaPersistForTests();
    // The running save is refused at its rename and the waiting one never starts.
    expect({ saves: saves.size, saved: saved(), temps: readdirSync(home).filter(name => name.endsWith(".tmp")) })
      .toEqual({ saves: 3, saved: 25, temps: [] });

    await dropped(() => clearAccountQuotaCache("cursor"));
    await dropped(() => forgetCachedProviderAccountQuota("cursor", "acct-a"));
  } finally {
    gate.resolve();
    spy.mockRestore();
    clearAccountQuotaCache();
    setPlatformForTests(null);
    setWindowsHardeningForTests(null);
    resetHardenedStateForTests();
  }
});
