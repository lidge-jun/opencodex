import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  NativeMainBusyError,
  resetCodexQuotaAutoRefreshForTests,
  runCodexQuotaAutoRefresh,
} from "../../src/codex/quota-auto-refresh";
import { clearAccountQuota, type StoredAccountQuota } from "../../src/codex/quota";
import * as accounts from "../../src/codex/account-store";
import { readCodexAccountRecord, saveCodexAccountCredential, saveCodexAccountCredentialIfGeneration } from "../../src/codex/account-store";
import { loadConfig, setPersistedConfigMutationBeforeCommitForTests } from "../../src/config";
import type { OcxConfig } from "../../src/types";

/**
 * Retry evidence belongs to the credential it was observed under (#6020 review). A replaced or
 * reauthenticated credential must not wait out its predecessor's backoff, and a local admission
 * refusal that sent nothing upstream must not grow the upstream backoff.
 */
const NOW = 1_800_000_000_000;
const RESET_SECONDS = NOW / 1000;
let testHome = "";
let previousHome: string | undefined;

function writePoolCredential(accessToken: string): void {
  saveCodexAccountCredential("pool-a", {
    accessToken, refreshToken: "generation-refresh-fixture",
    expiresAt: NOW + 86_400_000, chatgptAccountId: "generation-workspace-fixture",
  });
}

function config(): OcxConfig {
  return {
    defaultProvider: "openai",
    providers: { openai: {
      adapter: "openai-responses", baseUrl: "https://chatgpt.com/backend-api/codex",
      authMode: "forward", codexAccountMode: "pool",
    } },
    codexAccounts: [{ id: "pool-a", email: "p***a@example.test", plan: "team", isMain: false }],
    codexQuotaAutoRefresh: { "pool-a": { fiveHour: true, weekly: true } },
  };
}

function quota(): StoredAccountQuota {
  return { shortWindowSeconds: 5 * 60 * 60, shortResetAt: RESET_SECONDS, weeklyResetAt: RESET_SECONDS, updatedAt: NOW };
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  testHome = mkdtempSync(join(tmpdir(), "ocx-quota-generation-"));
  process.env.OPENCODEX_HOME = testHome;
  clearAccountQuota();
  resetCodexQuotaAutoRefreshForTests();
  writePoolCredential("generation-one");
  writeFileSync(join(testHome, "config.json"), JSON.stringify(config()));
});

afterEach(() => {
  clearAccountQuota();
  resetCodexQuotaAutoRefreshForTests();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (testHome && existsSync(testHome)) rmSync(testHome, { recursive: true, force: true });
});

describe("quota auto-refresh retry evidence follows the credential", () => {
  test.each(["after warmup", "before retry", "during retry", "ordinary refresh"])(
    "completion and failed marker retry follow quota history (%s)", async phase => {
      const cfg = config();
      const before = readCodexAccountRecord("pool-a")!;
      let attempts = 0;
      let writes = 0;
      await runCodexQuotaAutoRefresh(cfg, NOW, {
        getQuota: quota, warmAccount: async () => {
          attempts++;
          if (phase === "after warmup") writePoolCredential("replacement");
        },
        persistCompleted: () => { writes++; return false; },
      });
      expect(writes).toBe(phase === "after warmup" ? 0 : 1);
      if (phase === "before retry") writePoolCredential("replacement");
      if (phase === "during retry") setPersistedConfigMutationBeforeCommitForTests(() => writePoolCredential("replacement"));
      if (phase === "ordinary refresh") {
        expect(saveCodexAccountCredentialIfGeneration("pool-a", before.generation, {
          ...before.credential!, accessToken: "refreshed-token",
        })).toBe(true);
      }
      try {
        await runCodexQuotaAutoRefresh(cfg, NOW + 60_000, {
          getQuota: quota, warmAccount: async () => { attempts++; return false as const; },
        });
      } finally {
        setPersistedConfigMutationBeforeCommitForTests(null);
      }
      expect(readCodexAccountRecord("pool-a")!.generation).toBeGreaterThan(before.generation);
      const same = phase === "ordinary refresh";
      expect(attempts).toBe(same ? 1 : 2);
      const saved = loadConfig().codexQuotaAutoRefresh?.["pool-a"];
      expect(saved?.lastFiveHourResetAt).toBe(same ? NOW : undefined);
      expect(saved?.lastWeeklyResetAt).toBe(same ? NOW : undefined);
    },
  );

  test("post-send read failure preserves the receipt until the same account returns", async () => {
    const cfg = config();
    const original = accounts.readCodexAccountRecord;
    let unavailable = false;
    let sends = 0;
    const probe = spyOn(accounts, "readCodexAccountRecord").mockImplementation(id =>
      unavailable ? null : original(id));
    try {
      await runCodexQuotaAutoRefresh(cfg, NOW, {
        getQuota: quota, warmAccount: async () => { unavailable = true; sends++; },
      });
      expect(loadConfig().codexQuotaAutoRefresh?.["pool-a"]?.lastFiveHourResetAt).toBeUndefined();
    } finally { probe.mockRestore(); }
    await runCodexQuotaAutoRefresh(cfg, NOW + 60_000, {
      getQuota: quota, warmAccount: async () => { sends++; },
    });
    expect(sends).toBe(1);
    expect(loadConfig().codexQuotaAutoRefresh?.["pool-a"]?.lastFiveHourResetAt).toBe(NOW);
  });

  test("an expired hold removed by an older writer does not suppress ordinary completion", async () => {
    const cfg = config();
    cfg.codexQuotaAutoRefresh!["pool-a"]!.nextWeeklyResetAt = NOW;
    cfg.codexQuotaActivationHolds = { "pool-a": { weekly: NOW } };
    const path = join(testHome, "config.json");
    writeFileSync(path, JSON.stringify(cfg));
    let sends = 0;
    await runCodexQuotaAutoRefresh(cfg, NOW, { getQuota: quota, warmAccount: async () => {
      sends++;
      const older = loadConfig();
      delete older.codexQuotaActivationHolds;
      writeFileSync(path, JSON.stringify(older));
    } });
    resetCodexQuotaAutoRefreshForTests();
    const saved = loadConfig();
    expect(saved.codexQuotaAutoRefresh?.["pool-a"]?.lastWeeklyResetAt).toBe(NOW);
    await runCodexQuotaAutoRefresh(saved, NOW + 60_000, {
      getQuota: quota, warmAccount: async () => { sends++; },
    });
    expect(sends).toBe(1);
  });

  test.each([false, true])("a transient account read after a failed completion save (replaced: %p)", async replaced => {
    const cfg = config();
    let sends = 0;
    const deps = { getQuota: quota, warmAccount: async () => { sends++; } };
    await runCodexQuotaAutoRefresh(cfg, NOW, { ...deps, persistCompleted: () => false });
    expect(sends).toBe(1);
    expect(loadConfig().codexQuotaAutoRefresh?.["pool-a"]?.lastWeeklyResetAt).toBeUndefined();
    if (replaced) writePoolCredential("replacement");
    const read = spyOn(accounts, "readCodexAccountRecord").mockReturnValueOnce(null);
    try {
      await runCodexQuotaAutoRefresh(cfg, NOW + 60_000, deps);
      expect(read.mock.calls[0]?.[0]).toBe("pool-a");
      expect(read.mock.calls.length).toBeGreaterThan(1);
    } finally {
      read.mockRestore();
    }
    expect(sends).toBe(replaced ? 2 : 1);
    const saved = loadConfig().codexQuotaAutoRefresh?.["pool-a"];
    expect(saved?.lastFiveHourResetAt).toBe(NOW);
    expect(saved?.lastWeeklyResetAt).toBe(NOW);
  });

  test("a replaced credential does not wait out its predecessor's backoff", async () => {
    const cfg = config();
    let attempts = 0;
    const deps = {
      getQuota: () => quota(),
      warmAccount: async () => { attempts++; if (attempts === 1) throw new Error("fixture failure"); },
    };
    await runCodexQuotaAutoRefresh(cfg, NOW, deps);
    expect(attempts).toBe(1);
    // Same credential: the five-minute backoff holds.
    await runCodexQuotaAutoRefresh(cfg, NOW + 60_000, deps);
    expect(attempts).toBe(1);
    const before = readCodexAccountRecord("pool-a")?.generation;
    writePoolCredential("generation-two");
    expect(readCodexAccountRecord("pool-a")?.generation).not.toBe(before);
    // Replacement: the old backoff is spent and the new credential is tried at once.
    await runCodexQuotaAutoRefresh(cfg, NOW + 120_000, deps);
    expect(attempts).toBe(2);
    expect(cfg.codexQuotaAutoRefresh?.["pool-a"]?.lastFiveHourResetAt).toBe(NOW);
  });

  test("a failure that raced a replacement is not recorded against the new credential", async () => {
    const cfg = config();
    let attempts = 0;
    const deps = {
      getQuota: () => quota(),
      warmAccount: async () => {
        attempts++;
        if (attempts === 1) {
          writePoolCredential("rotated-during-warmup");
          throw new Error("fixture failure from the old credential");
        }
      },
    };
    await runCodexQuotaAutoRefresh(cfg, NOW, deps);
    expect(cfg.codexQuotaAutoRefresh?.["pool-a"]?.lastFiveHourResetAt).toBeUndefined();
    await runCodexQuotaAutoRefresh(cfg, NOW + 60_000, deps);
    expect(attempts).toBe(2);
    expect(cfg.codexQuotaAutoRefresh?.["pool-a"]?.lastFiveHourResetAt).toBe(NOW);
  });

  test("a local busy refusal retries every minute without growing the upstream backoff", async () => {
    const cfg = config();
    let attempts = 0;
    let outcome: "busy" | "fail" | "ok" = "busy";
    const deps = {
      getQuota: () => quota(),
      warmAccount: async () => {
        attempts++;
        if (outcome === "busy") throw new NativeMainBusyError();
        if (outcome === "fail") throw new Error("fixture upstream failure");
      },
    };
    await runCodexQuotaAutoRefresh(cfg, NOW, deps);
    await runCodexQuotaAutoRefresh(cfg, NOW + 60_000 - 1, deps);
    expect(attempts).toBe(1);
    await runCodexQuotaAutoRefresh(cfg, NOW + 60_000, deps);
    await runCodexQuotaAutoRefresh(cfg, NOW + 120_000, deps);
    expect(attempts).toBe(3);
    // The first real upstream failure starts from the base five minutes, not a doubled delay.
    outcome = "fail";
    await runCodexQuotaAutoRefresh(cfg, NOW + 180_000, deps);
    expect(attempts).toBe(4);
    outcome = "ok";
    await runCodexQuotaAutoRefresh(cfg, NOW + 180_000 + 5 * 60_000 - 1, deps);
    expect(attempts).toBe(4);
    await runCodexQuotaAutoRefresh(cfg, NOW + 180_000 + 5 * 60_000, deps);
    expect(attempts).toBe(5);
    expect(cfg.codexQuotaAutoRefresh?.["pool-a"]?.lastFiveHourResetAt).toBe(NOW);
  });
});
