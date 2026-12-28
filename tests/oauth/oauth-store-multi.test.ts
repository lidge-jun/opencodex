import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { INTERNAL_DEADLINE_MS, STORE_BUDGET_MS } from "../helpers/test-budget";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fs from "node:fs";
import * as atomicWrite from "../../src/config/atomic-write";
import * as oauthStore from "../../src/oauth/store";
import * as configOwnership from "../../src/lib/config-ownership";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import {
  resetHardenedStateForTests,
  setAsyncIcaclsRunnerForTests,
  setIcaclsRunnerForTests,
  setPlatformForTests,
} from "../../src/lib/windows-secret-acl";
import { setSyntheticWindowsPrincipalForTests } from "../../src/lib/windows-user-principal";
import {
  getAccountCredential,
  getAccountSet,
  getCredential,
  credentialGeneration,
  listAccounts,
  markAccountNeedsReauth,
  markAccountNeedsReauthIfGeneration,
  mergeAccountCredential,
  mutateStore,
  OAuthMutationBusyError,
  oauthMutationTailSnapshot,
  reconcileOAuthReauthState,
  removeAccount,
  removeCredential,
  resetOAuthReauthReconcileStateForTests,
  replaceProviderAccountSet,
  saveAccountCredential,
  saveCredential,
  setAccountPaused,
  setAccountAlias,
  setActiveAccount,
  upsertCredentialByIdentity,
} from "../../src/oauth/store";
import type { OAuthCredentials } from "../../src/oauth/types";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { recordOwnedConfigPath, removeOwnedConfigState } from "../../src/lib/config-ownership";

let TEST_DIR: string;
let previousOpencodexHome: string | undefined;
const ICACLS_OK = { success: true, exitCode: 0, timedOut: false, stdout: "" };

async function cleanupOAuthStoreFixture(): Promise<void> {
  await flushConfigDirHardeningForTests();
  setIcaclsRunnerForTests(null);
  setAsyncIcaclsRunnerForTests(null);
  resetHardenedStateForTests();
  resetOAuthReauthReconcileStateForTests();
  if (previousOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousOpencodexHome;
  if (existsSync(TEST_DIR)) removeTreeWithRetry(TEST_DIR);
}

const cred = (over: Partial<OAuthCredentials> = {}): OAuthCredentials => ({
  access: "access-1",
  refresh: "refresh-1",
  expires: Date.now() + 3600_000,
  ...over,
});

const SELECTION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function selectionAccounts() {
  await saveCredential("xai", cred({ accountId: "selection-a" }));
  const idA = getAccountSet("xai")!.activeAccountId;
  await saveCredential("xai", cred({ accountId: "selection-b", access: "access-b" }));
  const idB = getAccountSet("xai")!.activeAccountId;
  await setActiveAccount("xai", idA);
  return { idA, idB };
}

describe("multi-account auth store", () => {
  beforeEach(() => {
    previousOpencodexHome = process.env.OPENCODEX_HOME;
    TEST_DIR = mkdtempSync(join(tmpdir(), "ocx-oauth-store-multi-"));
    process.env.OPENCODEX_HOME = TEST_DIR;
    resetHardenedStateForTests();
    setIcaclsRunnerForTests(() => ICACLS_OK);
    setAsyncIcaclsRunnerForTests(async () => ICACLS_OK);
  });

  afterEach(cleanupOAuthStoreFixture);

  test("each login write rotates loginId even when account id is reused", async () => {
    const first = await oauthStore.saveCredentialWithReceipt("kiro", cred());
    const account = getAccountSet("kiro")!.accounts[0]!;
    expect(account.loginId).toMatch(SELECTION_UUID);
    const second = await oauthStore.saveCredentialWithReceipt("kiro", cred({ access: "second", refresh: "second" }));
    expect(second!.accountId).toBe(first!.accountId);
    expect(getAccountSet("kiro")!.accounts[0]!.loginId).not.toBe(account.loginId);
  });

  test("a store that cannot be read is not replaced by a mutation", async () => {
    await saveCredential("kiro", cred());
    const path = join(TEST_DIR, "auth.json");
    const before = readFileSync(path, "utf8");
    const realRead = fs.readFileSync;
    const read = spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
      if (args[0] === path) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      return realRead(...args);
    }) as typeof fs.readFileSync);
    try {
      await expect(saveCredential("xai", cred())).rejects.toThrow("EBUSY");
      await expect(mutateStore(() => {})).rejects.toThrow("EBUSY");
    } finally {
      read.mockRestore();
    }
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  test("normalizeAuthStore keeps a valid loginId and drops an invalid one", async () => {
    await saveCredential("kiro", cred());
    const path = join(TEST_DIR, "auth.json");
    const file = JSON.parse(readFileSync(path, "utf8"));
    const valid = getAccountSet("kiro")!.accounts[0]!.loginId;
    expect(valid).toMatch(SELECTION_UUID);
    expect(getAccountSet("kiro")!.accounts[0]!.loginId).toBe(valid);
    file.kiro.accounts[0].loginId = "invalid";
    writeFileSync(path, JSON.stringify(file));
    expect(getAccountSet("kiro")!.accounts[0]!.loginId).toBeUndefined();
  });

  test("refresh writers preserve loginId", async () => {
    await saveCredential("kiro", cred());
    const first = getAccountSet("kiro")!.accounts[0]!;
    await saveAccountCredential("kiro", first.id, cred({ access: "refreshed" }));
    expect(getAccountSet("kiro")!.accounts[0]!.loginId).toBe(first.loginId);
    await mergeAccountCredential("kiro", first.id, cred({ access: "merged" }));
    expect(getAccountSet("kiro")!.accounts[0]!.loginId).toBe(first.loginId);
  });

  test("replaceProviderAccountSet preserves loginId", async () => {
    await saveCredential("kiro", cred());
    const set = getAccountSet("kiro")!;
    const loginId = set.accounts[0]!.loginId;
    await replaceProviderAccountSet("kiro", set);
    expect(getAccountSet("kiro")!.accounts[0]!.loginId).toBe(loginId);
  });

  test("fixture cleanup waits for a held config-directory ACL flight before restoring home or deleting files", async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let markStarted!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let cleaning: Promise<unknown> | undefined;
    let cleanupSettled = false;
    setPlatformForTests("win32");
    // Keep SID discovery hermetic on Windows as well as on forced POSIX lanes.
    setSyntheticWindowsPrincipalForTests("*S-1-5-21-1-2-3-1001");
    setAsyncIcaclsRunnerForTests(async () => {
      markStarted();
      await held;
      return ICACLS_OK;
    });
    try {
      // A real store read starts the production-tracked directory hardening flight.
      expect(getAccountSet("xai")).toBeNull();
      await Promise.race([
        started,
        new Promise<never>((_, reject) => {
          deadlineTimer = setTimeout(() => reject(new Error("ACL runner did not start")), INTERNAL_DEADLINE_MS);
        }),
      ]);
      clearTimeout(deadlineTimer);
      cleaning = cleanupOAuthStoreFixture().then(
        () => { cleanupSettled = true; return null; },
        (error: unknown) => { cleanupSettled = true; return error; },
      );
      // An event-loop checkpoint lets an incorrectly unawaited cleanup finish; no sleep oracle.
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(cleanupSettled).toBe(false);
      expect(process.env.OPENCODEX_HOME).toBe(TEST_DIR);
      expect(existsSync(TEST_DIR)).toBe(true);

      release();
      expect(await cleaning).toBeNull();
      expect(cleanupSettled).toBe(true);
      expect(process.env.OPENCODEX_HOME).toBe(previousOpencodexHome);
      expect(existsSync(TEST_DIR)).toBe(false);
    } finally {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      // Even a broken cleanup must not release the held flight into the real runner.
      setAsyncIcaclsRunnerForTests(async () => ICACLS_OK);
      release();
      try {
        await cleaning;
        await flushConfigDirHardeningForTests();
      } finally {
        setPlatformForTests(null);
      }
    }
  }, STORE_BUDGET_MS);

  test("legacy single-credential auth.json normalizes and round-trips without losing login", async () => {
    const authPath = join(TEST_DIR, "auth.json");
    mkdirSync(TEST_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(authPath, JSON.stringify({
      xai: { access: "legacy-access", refresh: "legacy-refresh", expires: Date.now() + 1000, email: "old@example.com" },
    }));
    expect(getCredential("xai")?.access).toBe("legacy-access");
    // Any mutation persists the new shape + writes the downgrade backup.
    await saveCredential("xai", cred({ email: "old@example.com", access: "new-access" }));
    expect(getCredential("xai")?.access).toBe("new-access");
    const raw = JSON.parse(readFileSync(authPath, "utf-8"));
    expect(Array.isArray(raw.xai.accounts)).toBe(true);
    expect(existsSync(`${authPath}.pre-multiauth`)).toBe(true);
  });

  test("uninstall removes a legacy recovery backup from an owned home", async () => {
    const dir = join(TEST_DIR, "owned");
    const path = join(dir, "auth.json");
    process.env.OPENCODEX_HOME = dir;
    try {
      expect(recordOwnedConfigPath(dir, path)).toBe(true);
      const original = JSON.stringify({ xai: cred({ email: "old@example.test" }) });
      writeFileSync(path, original);
      await saveCredential("xai", cred({ email: "old@example.test", access: "new-access" }));
      expect(readFileSync(`${path}.pre-multiauth`, "utf8")).toBe(original);
      await flushConfigDirHardeningForTests();
      expect(removeOwnedConfigState(dir).status).toBe("removed");
      expect(existsSync(`${path}.pre-multiauth`)).toBe(false);
    } finally {
      process.env.OPENCODEX_HOME = TEST_DIR;
    }
  });

  // The backup is registered before it is created. An unowned home still gets the recovery copy; a
  // full owned manifest gets none, because an unlisted credential copy would survive uninstall; a
  // thrown refusal defers the migration so a retry backs up again.
  test.each(["unowned", "full", "throw"] as const)("recovery handles registration %s and warns without exposing credentials", async (failure) => {
    const path = join(TEST_DIR, "auth.json");
    const backup = `${path}.pre-multiauth`;
    const original = JSON.stringify({ xai: cred({ email: "old@example.test" }) });
    writeFileSync(path, original);
    const register = configOwnership.registerOwnedConfigPath;
    const registration = spyOn(configOwnership, "registerOwnedConfigPath").mockImplementation((dir, candidate) => {
      if (candidate !== backup) return register(dir, candidate);
      if (failure === "throw") throw new Error("private ownership failure fixture");
      return failure;
    });
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const saved = saveCredential("xai", cred({ email: "old@example.test", access: "new-access" }));
      if (failure === "unowned") {
        await saved;
        expect(readFileSync(backup, "utf8")).toBe(original);
        expect(getCredential("xai")?.access).toBe("new-access");
        expect(warning.mock.calls).toEqual([["[oauth] Recovery backup created, but uninstall ownership registration failed."]]);
      } else if (failure === "full") {
        await saved;
        expect(existsSync(backup)).toBe(false);
        expect(getCredential("xai")?.access).toBe("new-access");
        expect(warning.mock.calls).toEqual([["[oauth] Recovery backup skipped: the uninstall ownership manifest is full."]]);
      } else {
        // The migration is deferred: no unlisted copy, and the legacy store is left for a retry.
        await expect(saved).rejects.toThrow("OAuth store migration deferred");
        expect(existsSync(backup)).toBe(false);
        expect(readFileSync(path, "utf8")).toBe(original);
        expect(warning.mock.calls).toEqual([]);
      }
      expect(registration).toHaveBeenCalledWith(TEST_DIR, backup);
    } finally {
      warning.mockRestore();
      registration.mockRestore();
    }
  });

  test("a full manifest in an owned home leaves no credential backup behind uninstall", async () => {
    const dir = join(TEST_DIR, "full");
    const path = join(dir, "auth.json");
    process.env.OPENCODEX_HOME = dir;
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(recordOwnedConfigPath(dir, path)).toBe(true);
      writeFileSync(path, JSON.stringify({ xai: cred({ email: "old@example.test" }) }));
      // Fill the manifest with short names until even the backup's name no longer fits.
      for (let i = 0; i < 2_000; i += 1) if (!recordOwnedConfigPath(dir, join(dir, "f" + i))) break;
      await saveCredential("xai", cred({ email: "old@example.test", access: "new-access" }));
      expect(existsSync(`${path}.pre-multiauth`)).toBe(false);
      expect(getCredential("xai")?.access).toBe("new-access");
      await flushConfigDirHardeningForTests();
      expect(removeOwnedConfigState(dir).status).toBe("removed");
    } finally {
      warning.mockRestore();
      process.env.OPENCODEX_HOME = TEST_DIR;
    }
  });

  test("migration leaves a pre-existing unregistered backup unchanged and unclaimed", async () => {
    const dir = join(TEST_DIR, "existing-backup");
    const path = join(dir, "auth.json");
    process.env.OPENCODEX_HOME = dir;
    try {
      expect(recordOwnedConfigPath(dir, path)).toBe(true);
      writeFileSync(path, JSON.stringify({ xai: cred({ email: "old@example.test" }) }));
      writeFileSync(`${path}.pre-multiauth`, "prior-recovery-fixture");
      await saveCredential("xai", cred({ email: "old@example.test" }));
      await flushConfigDirHardeningForTests();
      expect(removeOwnedConfigState(dir).status).toBe("partial");
      expect(readFileSync(`${path}.pre-multiauth`, "utf8")).toBe("prior-recovery-fixture");
    } finally {
      process.env.OPENCODEX_HOME = TEST_DIR;
    }
  });

  test("logout migrates a legacy store without retaining its credential backup", async () => {
    const authPath = join(TEST_DIR, "auth.json");
    mkdirSync(TEST_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(authPath, JSON.stringify({
      xai: { access: "legacy-access", refresh: "legacy-refresh", expires: Date.now() + 1000 },
    }));

    expect(await removeCredential("xai")).toBe("removed");

    expect(JSON.parse(readFileSync(authPath, "utf-8"))).toEqual({});
    expect(existsSync(`${authPath}.pre-multiauth`)).toBe(false);
  });

  test("account deletion removes an existing legacy credential backup", async () => {
    const authPath = join(TEST_DIR, "auth.json");
    mkdirSync(TEST_DIR, { recursive: true, mode: 0o700 });
    const legacy = {
      xai: { access: "legacy-access", refresh: "legacy-refresh", expires: Date.now() + 1000 },
    };
    writeFileSync(authPath, JSON.stringify(legacy));
    writeFileSync(`${authPath}.pre-multiauth`, JSON.stringify(legacy));
    const accountId = getAccountSet("xai")!.activeAccountId;

    expect(await removeAccount("xai", accountId)).toBe(true);

    expect(JSON.parse(readFileSync(authPath, "utf-8"))).toEqual({});
    expect(existsSync(`${authPath}.pre-multiauth`)).toBe(false);
  });

  test("logout on a migrated store still removes a stale credential backup", async () => {
    const authPath = join(TEST_DIR, "auth.json");
    mkdirSync(TEST_DIR, { recursive: true, mode: 0o700 });
    await saveCredential("xai", cred({ email: "a@example.test" }));
    // A backup left over from an earlier migration holds copies of removed credentials.
    writeFileSync(`${authPath}.pre-multiauth`, JSON.stringify({ xai: { access: "stale", refresh: "stale", expires: 1 } }));

    expect(await removeCredential("xai")).toBe("removed");

    expect(existsSync(`${authPath}.pre-multiauth`)).toBe(false);
  });

  test("a logout that removed nothing keeps the downgrade backup", async () => {
    const authPath = join(TEST_DIR, "auth.json");
    mkdirSync(TEST_DIR, { recursive: true, mode: 0o700 });
    await saveCredential("xai", cred({ email: "a@example.test" }));
    // The backup is a whole-store copy, so a no-op removal for one provider must
    // not destroy downgrade recovery for every other provider in it.
    writeFileSync(`${authPath}.pre-multiauth`, JSON.stringify({ xai: { access: "stale", refresh: "stale", expires: 1 } }));

    expect(await removeCredential("anthropic")).toBe("not-found");

    expect(existsSync(`${authPath}.pre-multiauth`)).toBe(true);
  });

  test("an account deletion that matched nothing keeps the downgrade backup", async () => {
    const authPath = join(TEST_DIR, "auth.json");
    mkdirSync(TEST_DIR, { recursive: true, mode: 0o700 });
    await saveCredential("xai", cred({ email: "a@example.test" }));
    writeFileSync(`${authPath}.pre-multiauth`, JSON.stringify({ xai: { access: "stale", refresh: "stale", expires: 1 } }));

    expect(await removeAccount("xai", "no-such-account")).toBe(false);

    expect(existsSync(`${authPath}.pre-multiauth`)).toBe(true);
  });

  test("provider deletion drops the downgrade backup; a no-op clear or a replacement keeps it", async () => {
    const authPath = join(TEST_DIR, "auth.json");
    const backup = `${authPath}.pre-multiauth`;
    mkdirSync(TEST_DIR, { recursive: true, mode: 0o700 });
    await saveCredential("xai", cred({ email: "a@example.test" }));
    writeFileSync(backup, JSON.stringify({ xai: { access: "stale", refresh: "stale", expires: 1 } }));

    await replaceProviderAccountSet("anthropic", null);
    expect(existsSync(backup)).toBe(true);
    await replaceProviderAccountSet("xai", getAccountSet("xai")!);
    expect(existsSync(backup)).toBe(true);

    // The management provider-delete route clears credentials this way.
    await replaceProviderAccountSet("xai", null);
    expect(getAccountSet("xai")).toBeNull();
    expect(existsSync(backup)).toBe(false);
  });

  test("a backup that cannot be removed warns without failing the completed logout", async () => {
    const authPath = join(TEST_DIR, "auth.json");
    mkdirSync(TEST_DIR, { recursive: true, mode: 0o700 });
    await saveCredential("xai", cred({ email: "a@example.test" }));
    // A directory in the backup's place makes unlink fail with a non-ENOENT code on every OS.
    mkdirSync(`${authPath}.pre-multiauth`);
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await removeCredential("xai")).toBe("removed");
      expect(getAccountSet("xai")).toBeNull();
      expect(warning.mock.calls.some(call => String(call[0]).includes("could not remove deleted credentials from the legacy credential backup"))).toBe(true);
    } finally {
      warning.mockRestore();
    }
  });

  test("logout keeps other providers' downgrade recovery in a legacy backup", async () => {
    const authPath = join(TEST_DIR, "auth.json");
    const backup = `${authPath}.pre-multiauth`;
    mkdirSync(TEST_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(authPath, JSON.stringify({
      xai: { access: "xai-access", refresh: "xai-refresh", expires: Date.now() + 1000 },
      anthropic: { access: "anthropic-access", refresh: "anthropic-refresh", expires: Date.now() + 1000 },
    }));

    expect(await removeCredential("xai")).toBe("removed");

    // An older loader cannot read the migrated auth.json, so the backup must still hold the
    // provider the user kept, and must no longer hold the one the user removed.
    const kept = JSON.parse(readFileSync(backup, "utf-8")) as Record<string, { refresh?: string }>;
    expect(Object.keys(kept)).toEqual(["anthropic"]);
    expect(kept.anthropic?.refresh).toBe("anthropic-refresh");
    expect(readFileSync(backup, "utf-8")).not.toContain("xai-refresh");
  });

  test.skipIf(process.platform === "win32")("a symlinked backup is removed without touching its target", async () => {
    const authPath = join(TEST_DIR, "auth.json");
    const backup = `${authPath}.pre-multiauth`;
    const target = join(TEST_DIR, "elsewhere.json");
    mkdirSync(TEST_DIR, { recursive: true, mode: 0o700 });
    await saveCredential("xai", cred({ email: "a@example.test" }));
    const outside = JSON.stringify({ xai: { access: "x", refresh: "x", expires: 1 }, other: { access: "o", refresh: "o", expires: 1 } });
    writeFileSync(target, outside);
    symlinkSync(target, backup);

    expect(await removeCredential("xai")).toBe("removed");

    expect(() => lstatSync(backup)).toThrow();
    expect(readFileSync(target, "utf-8")).toBe(outside);
  });

  test.skipIf(process.platform === "win32")("a dangling backup link is never written through", async () => {
    const authPath = join(TEST_DIR, "auth.json");
    const backup = `${authPath}.pre-multiauth`;
    const missing = join(TEST_DIR, "not-yet-created.json");
    mkdirSync(TEST_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(authPath, JSON.stringify({
      xai: { access: "legacy-access", refresh: "legacy-refresh", expires: Date.now() + 1000 },
    }));
    symlinkSync(missing, backup);

    expect(await removeCredential("xai")).toBe("removed");

    expect(existsSync(missing)).toBe(false);
    expect(() => lstatSync(backup)).toThrow();
  });

  test("scrubbing a backup this install never registered leaves it unclaimed", async () => {
    const dir = join(TEST_DIR, "unclaimed-backup");
    const path = join(dir, "auth.json");
    const backup = `${path}.pre-multiauth`;
    process.env.OPENCODEX_HOME = dir;
    try {
      expect(recordOwnedConfigPath(dir, path)).toBe(true);
      await saveCredential("xai", cred({ email: "a@example.test" }));
      writeFileSync(backup, JSON.stringify({
        xai: { access: "stale", refresh: "stale", expires: 1 },
        anthropic: { access: "kept", refresh: "kept", expires: 1 },
      }));

      expect(await removeCredential("xai")).toBe("removed");
      expect(Object.keys(JSON.parse(readFileSync(backup, "utf8")))).toEqual(["anthropic"]);

      await flushConfigDirHardeningForTests();
      removeOwnedConfigState(dir);
      expect(readFileSync(backup, "utf8")).toContain("kept");
    } finally {
      process.env.OPENCODEX_HOME = TEST_DIR;
    }
  });

  test("legacy credential WITHOUT identity gets a deterministic account id across loads", async () => {
    // Legacy stores are re-normalized on EVERY load without being persisted, so the
    // derived id must be stable: a time-salted id would make getAccountSet and
    // getAccountCredential disagree (spurious logout) and refresh persists no-op.
    const authPath = join(TEST_DIR, "auth.json");
    mkdirSync(TEST_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(authPath, JSON.stringify({
      cursor: { access: "legacy-access", refresh: "legacy-refresh", expires: Date.now() + 3600_000 },
    }));
    const set = getAccountSet("cursor");
    expect(set).not.toBeNull();
    // Separate load (fresh normalization) must resolve the SAME account id.
    expect(getAccountCredential("cursor", set!.activeAccountId)?.access).toBe("legacy-access");
    expect(getAccountSet("cursor")!.activeAccountId).toBe(set!.activeAccountId);
    // A rotated refresh persisted against that id must land (not silently no-op).
    await saveAccountCredential("cursor", set!.activeAccountId, {
      access: "rotated-access", refresh: "rotated-refresh", expires: Date.now() + 3600_000,
    });
    expect(getCredential("cursor")?.access).toBe("rotated-access");
    expect(getCredential("cursor")?.refresh).toBe("rotated-refresh");
  });

  test("new identity appends a second account and activates it", async () => {
    await saveCredential("anthropic", cred({ email: "a@example.com", accountId: "acct-a" }));
    await saveCredential("anthropic", cred({ email: "b@example.com", accountId: "acct-b", access: "access-b", refresh: "refresh-b" }));
    expect(listAccounts("anthropic").length).toBe(2);
    expect(getCredential("anthropic")?.email).toBe("b@example.com");
  });

  test("Kiro account metadata stays attached to each distinct identity", async () => {
    await saveCredential("kiro", cred({
      accountId: "profile-a",
      access: "kiro-a",
      kiro: { profileArn: "profile-a", apiRegion: "us-east-1", clientSecret: "secret-a" },
    }));
    await saveCredential("kiro", cred({
      accountId: "profile-b",
      access: "kiro-b",
      kiro: { profileArn: "profile-b", apiRegion: "eu-west-1", clientSecret: "secret-b" },
    }));

    const set = getAccountSet("kiro")!;
    expect(set.accounts).toHaveLength(2);
    expect(set.accounts.find(account => account.credential.accountId === "profile-a")?.credential.kiro).toMatchObject({
      profileArn: "profile-a",
      apiRegion: "us-east-1",
      clientSecret: "secret-a",
    });
    expect(set.accounts.find(account => account.credential.accountId === "profile-b")?.credential.kiro).toMatchObject({
      profileArn: "profile-b",
      apiRegion: "eu-west-1",
      clientSecret: "secret-b",
    });
    expect(getCredential("kiro")).toMatchObject({ accountId: "profile-b", access: "kiro-b" });
  });

  test("same identity replaces credential without duplicating", async () => {
    await saveCredential("anthropic", cred({ email: "a@example.com", accountId: "acct-a" }));
    await saveCredential("anthropic", cred({ email: "a@example.com", accountId: "acct-a", access: "rotated", refresh: "rotated-refresh" }));
    expect(listAccounts("anthropic").length).toBe(1);
    expect(getCredential("anthropic")?.access).toBe("rotated");
  });

  test("identity-less credential replaces active slot (no duplicate on refresh rotation)", async () => {
    await saveCredential("cursor", cred());
    await saveCredential("cursor", cred({ access: "rotated", refresh: "totally-different-refresh" }));
    expect(listAccounts("cursor").length).toBe(1);
    expect(getCredential("cursor")?.access).toBe("rotated");
  });

  test("explicit add-account preserves an identity-less slot and activates the new one", async () => {
    await saveCredential("cursor", cred({ access: "legacy-access", refresh: "legacy-refresh" }));
    const legacySlotId = getAccountSet("cursor")!.activeAccountId;

    await saveCredential("cursor", cred({
      access: "new-access",
      refresh: "new-refresh",
    }), { preserveIdentityless: true });

    const set = getAccountSet("cursor")!;
    expect(set.accounts).toHaveLength(2);
    expect(set.activeAccountId).not.toBe(legacySlotId);
    expect(getAccountCredential("cursor", legacySlotId)).toMatchObject({
      access: "legacy-access",
      refresh: "legacy-refresh",
    });
    expect(getCredential("cursor")).toMatchObject({
      access: "new-access",
      refresh: "new-refresh",
    });
  });

  test("explicit add-account does not reuse the legacy slot when opaque credentials share a refresh token", async () => {
    await saveCredential("cursor", cred({ access: "legacy-access", refresh: "shared-refresh" }));
    const legacySlotId = getAccountSet("cursor")!.activeAccountId;

    await saveCredential("cursor", cred({
      access: "new-access",
      refresh: "shared-refresh",
    }), { preserveIdentityless: true });

    const set = getAccountSet("cursor")!;
    expect(set.accounts).toHaveLength(2);
    expect(new Set(set.accounts.map(account => account.id)).size).toBe(2);
    expect(set.activeAccountId).not.toBe(legacySlotId);
    expect(getAccountCredential("cursor", legacySlotId)?.access).toBe("legacy-access");
    expect(getCredential("cursor")?.access).toBe("new-access");
  });

  test("explicit add-account keeps slot ids distinct across refresh and verified-identity seed collisions", async () => {
    await saveCredential("cursor", cred({ access: "legacy-access", refresh: "shared-seed" }));
    const legacySlotId = getAccountSet("cursor")!.activeAccountId;

    await saveCredential("cursor", cred({
      access: "identified-access",
      refresh: "identified-refresh",
      accountId: "shared-seed",
    }), { preserveIdentityless: true });

    const set = getAccountSet("cursor")!;
    expect(set.accounts).toHaveLength(2);
    expect(new Set(set.accounts.map(account => account.id)).size).toBe(2);
    expect(set.activeAccountId).not.toBe(legacySlotId);
    expect(getAccountCredential("cursor", legacySlotId)?.access).toBe("legacy-access");
    expect(getCredential("cursor")).toMatchObject({
      access: "identified-access",
      accountId: "shared-seed",
    });
  });

  test("cursor with distinct accountIds appends a second account", async () => {
    await saveCredential("cursor", cred({ accountId: "google-oauth2|user_a", access: "access-a" }));
    await saveCredential("cursor", cred({ accountId: "google-oauth2|user_b", access: "access-b" }));
    expect(listAccounts("cursor").length).toBe(2);
    expect(getCredential("cursor")?.access).toBe("access-b");
  });

  test("cursor with a third distinct accountId appends without dropping prior accounts", async () => {
    await saveCredential("cursor", cred({ accountId: "google-oauth2|user_a", access: "access-a" }));
    await saveCredential("cursor", cred({ accountId: "auth0|user_b", access: "access-b" }));
    await saveCredential("cursor", cred({ accountId: "google-oauth2|user_c", access: "access-c" }));
    expect(listAccounts("cursor").map(a => a.credential.accountId)).toEqual([
      "google-oauth2|user_a",
      "auth0|user_b",
      "google-oauth2|user_c",
    ]);
    expect(getCredential("cursor")?.access).toBe("access-c");
  });

  test("chatgpt stays single-slot even with distinct identities", async () => {
    await saveCredential("chatgpt", cred({ email: "a@example.com", accountId: "one" }));
    await saveCredential("chatgpt", cred({ email: "b@example.com", accountId: "two", access: "b-access" }));
    expect(listAccounts("chatgpt").length).toBe(1);
    expect(getCredential("chatgpt")?.email).toBe("b@example.com");
  });

  test("setActiveAccount switches what getCredential returns", async () => {
    await saveCredential("anthropic", cred({ email: "a@example.com", accountId: "acct-a", access: "access-a" }));
    await saveCredential("anthropic", cred({ email: "b@example.com", accountId: "acct-b", access: "access-b", refresh: "refresh-b" }));
    const set = getAccountSet("anthropic")!;
    const idA = set.accounts.find(a => a.credential.email === "a@example.com")!.id;
    expect(await setActiveAccount("anthropic", idA)).toBe(true);
    expect(getCredential("anthropic")?.access).toBe("access-a");
    expect(await setActiveAccount("anthropic", "nope")).toBe(false);
  });

  test("account aliases persist independently from identity and routing", async () => {
    await saveCredential("anthropic", cred({ email: "alias@example.test", accountId: "alias-id" }));
    const id = getAccountSet("anthropic")!.activeAccountId;
    expect(await setAccountAlias("anthropic", id, "Work Claude")).toBe(true);
    expect(listAccounts("anthropic")[0]?.alias).toBe("Work Claude");
    expect(getAccountSet("anthropic")!.activeAccountId).toBe(id);
    expect(await setAccountAlias("anthropic", id, undefined)).toBe(true);
    expect(listAccounts("anthropic")[0]?.alias).toBeUndefined();
  });

  test("Anthropic auth store advances the persisted credential revision for login, rotation, and import", async () => {
    const original = cred({ accountId: "synthetic-anthropic-revision" });
    await saveCredential("anthropic", original);
    const id = getAccountSet("anthropic")!.activeAccountId;
    const readRevision = () => listAccounts("anthropic").find(account => account.id === id)!.credentialRevision!;
    const first = readRevision();
    expect(first.sequence).toBe(1);
    await setAccountAlias("anthropic", id, "Renamed seat");
    expect(readRevision()).toEqual(first);
    await mergeAccountCredential("anthropic", id, original);
    expect(readRevision()).toEqual(first);
    await mergeAccountCredential("anthropic", id, { ...original, refresh: "synthetic-rotated-refresh" });
    const rotated = readRevision();
    expect(rotated.sequence).toBe(first.sequence + 1);
    expect(rotated.id).not.toBe(first.id);
    expect(await upsertCredentialByIdentity("anthropic", original)).toBe("updated");
    const imported = readRevision();
    expect(imported.sequence).toBe(rotated.sequence + 1);
    expect(imported.id).not.toBe(first.id);
    await saveAccountCredential("anthropic", id, original, { rotateLoginId: true });
    expect(readRevision().sequence).toBe(imported.sequence + 1);
  });

  test("saveAccountCredential persists refresh for a non-active account without switching active", async () => {
    await saveCredential("xai", cred({ email: "a@example.com", accountId: "acct-a" }));
    await saveCredential("xai", cred({ email: "b@example.com", accountId: "acct-b", access: "access-b" }));
    const set = getAccountSet("xai")!;
    const idA = set.accounts.find(a => a.credential.email === "a@example.com")!.id;
    await saveAccountCredential("xai", idA, cred({ email: "a@example.com", accountId: "acct-a", access: "refreshed-a" }));
    expect(getAccountCredential("xai", idA)?.access).toBe("refreshed-a");
    expect(getCredential("xai")?.access).toBe("access-b"); // active unchanged
  });

  test("removeAccount of active promotes next; last removal deletes provider", async () => {
    await saveCredential("xai", cred({ email: "a@example.com", accountId: "acct-a", access: "access-a" }));
    await saveCredential("xai", cred({ email: "b@example.com", accountId: "acct-b", access: "access-b" }));
    const set = getAccountSet("xai")!;
    expect(await removeAccount("xai", set.activeAccountId)).toBe(true);
    expect(getCredential("xai")?.access).toBe("access-a");
    const remaining = getAccountSet("xai")!;
    expect(await removeAccount("xai", remaining.activeAccountId)).toBe(true);
    expect(getCredential("xai")).toBeNull();
    expect(getAccountSet("xai")).toBeNull();
  });

  test("removing the active account skips paused survivors when promoting", async () => {
    await saveCredential("xai", cred({ accountId: "acct-a", access: "access-a" }));
    await saveCredential("xai", cred({ accountId: "acct-b", access: "access-b" }));
    await saveCredential("xai", cred({ accountId: "acct-c", access: "access-c" }));
    const before = getAccountSet("xai")!;
    const activeId = before.activeAccountId;
    const survivors = before.accounts.filter(account => account.id !== activeId);
    expect(survivors).toHaveLength(2);
    await setAccountPaused("xai", survivors[0]!.id, true);

    expect(await removeAccount("xai", activeId)).toBe(true);

    const after = getAccountSet("xai")!;
    expect(after.activeAccountId).toBe(survivors[1]!.id);
    expect(after.accounts.find(account => account.id === after.activeAccountId)?.paused).not.toBe(true);
  });

  test("removing the active account retains a first survivor if every survivor is unusable", async () => {
    await saveCredential("xai", cred({ accountId: "acct-a", access: "access-a" }));
    await saveCredential("xai", cred({ accountId: "acct-b", access: "access-b" }));
    const before = getAccountSet("xai")!;
    const activeId = before.activeAccountId;
    const survivorId = before.accounts.find(account => account.id !== activeId)!.id;
    await setAccountPaused("xai", survivorId, true);

    expect(await removeAccount("xai", activeId)).toBe(true);

    expect(getAccountSet("xai")?.activeAccountId).toBe(survivorId);
  });

  test("removeCredential removes only the active account", async () => {
    await saveCredential("anthropic", cred({ email: "a@example.com", accountId: "acct-a", access: "access-a" }));
    await saveCredential("anthropic", cred({ email: "b@example.com", accountId: "acct-b", access: "access-b", refresh: "refresh-b" }));
    await removeCredential("anthropic"); // active is b
    expect(listAccounts("anthropic").length).toBe(1);
    expect(getCredential("anthropic")?.access).toBe("access-a");
  });

  test("removeCredential promotes the first usable survivor", async () => {
    await saveCredential("xai", cred({ accountId: "logout-a", access: "access-a" }));
    await saveCredential("xai", cred({ accountId: "logout-b", access: "access-b" }));
    await saveCredential("xai", cred({ accountId: "logout-c", access: "access-c" }));
    await saveCredential("xai", cred({ accountId: "logout-active", access: "access-active" }));
    const before = getAccountSet("xai")!;
    const survivors = before.accounts.filter(account => account.id !== before.activeAccountId);
    await setAccountPaused("xai", survivors[0]!.id, true);
    await markAccountNeedsReauth("xai", survivors[1]!.id, true);

    expect(await removeCredential("xai")).toBe("removed");

    const after = getAccountSet("xai")!;
    expect(after.activeAccountId).toBe(survivors[2]!.id);
    const survivor = after.accounts.find(account => account.id === after.activeAccountId);
    expect(survivor?.paused).not.toBe(true);
    expect(survivor?.needsReauth).not.toBe(true);
  });

  test("reauthenticating the only other account takes over from a paused active account", async () => {
    await saveCredential("xai", cred({ accountId: "held-a", access: "access-a" }));
    await saveCredential("xai", cred({ accountId: "stale-b", access: "access-b" }));
    const set = getAccountSet("xai")!;
    const activeId = set.activeAccountId;
    const otherId = set.accounts.find(account => account.id !== activeId)!.id;
    await markAccountNeedsReauth("xai", otherId, true);
    // No usable fallback: the paused account stays selected.
    await setAccountPaused("xai", activeId, true);
    expect(getAccountSet("xai")!.activeAccountId).toBe(activeId);

    await saveAccountCredential("xai", otherId, cred({ accountId: "stale-b", access: "access-b2" }));
    const after = getAccountSet("xai")!;
    expect(after.activeAccountId).toBe(otherId);
    expect(after.accounts.find(account => account.id === activeId)?.paused).toBe(true);
  });

  test("needsReauth flag persists and clears on fresh save", async () => {
    await saveCredential("xai", cred({ email: "a@example.com", accountId: "acct-a" }));
    const id = getAccountSet("xai")!.activeAccountId;
    await markAccountNeedsReauth("xai", id, true);
    expect(listAccounts("xai")[0]?.needsReauth).toBe(true);
    await saveCredential("xai", cred({ email: "a@example.com", accountId: "acct-a", access: "fresh" }));
    expect(listAccounts("xai")[0]?.needsReauth).toBeUndefined();
  });

  test("invalid account entries are dropped on load", async () => {
    const authPath = join(TEST_DIR, "auth.json");
    mkdirSync(TEST_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(authPath, JSON.stringify({
      xai: { activeAccountId: "gone", accounts: [
        { id: "ok", credential: { access: "a", refresh: "r", expires: 1 } },
        { id: "bad", credential: { access: 42 } },
        { notAnAccount: true },
      ] },
    }));
    const set = getAccountSet("xai")!;
    expect(set.accounts.length).toBe(1);
    expect(set.activeAccountId).toBe("ok"); // dangling active healed
  });

  test("resuming an account repairs a dangling active pointer to a usable account", async () => {
    const { idA, idB } = await selectionAccounts();
    await setAccountPaused("xai", idA, true);
    await setAccountPaused("xai", idB, true);
    await mutateStore(store => { store.xai!.activeAccountId = "missing-account"; });

    await setAccountPaused("xai", idB, false);

    expect(getAccountSet("xai")?.activeAccountId).toBe(idB);
    expect(getAccountSet("xai")?.accounts.find(account => account.id === idB)?.paused).toBeUndefined();
  });

  test("re-authenticating a paused account does not select it", async () => {
    const { idA, idB } = await selectionAccounts();
    await markAccountNeedsReauth("xai", idB, true);
    await setAccountPaused("xai", idB, true);

    await saveCredential("xai", cred({ accountId: "selection-b", access: "fresh-b" }));

    const set = getAccountSet("xai")!;
    const account = set.accounts.find(candidate => candidate.id === idB)!;
    expect(set.activeAccountId).toBe(idA);
    expect(account.credential.access).toBe("fresh-b");
    expect(account.needsReauth).toBeUndefined();
    expect(account.paused).toBe(true);
  });

  test("selection revision rejects an automatic promotion after manual A-B-A", async () => {
    const { idA, idB } = await selectionAccounts();
    const before = getAccountSet("xai")!.selectionRevision;
    expect(before).toMatch(SELECTION_UUID);
    const expectedSelection = oauthStore.captureOAuthAccountSelection("xai")!;
    await setActiveAccount("xai", idB);
    await setActiveAccount("xai", idA);
    expect(getAccountSet("xai")!.selectionRevision).not.toBe(before);
    expect(await oauthStore.commitOAuthAccountSelection("xai", idB, { expectedSelection })).toBeNull();
    expect(oauthStore.captureOAuthAccountSelection("xai")?.accountId).toBe(idA);
  });

  test("selection revision preserves credential-only refresh and unrelated account metadata", async () => {
    const { idA, idB } = await selectionAccounts();
    // Seed a persisted revision independently to catch normalization dropping it.
    const authPath = join(TEST_DIR, "auth.json");
    const raw = JSON.parse(readFileSync(authPath, "utf8"));
    const revision = "f4abbddc-5c7c-4e87-bd8a-b5775a182860";
    raw.xai.selectionRevision = revision;
    writeFileSync(authPath, JSON.stringify(raw));
    await saveAccountCredential("xai", idA, cred({ accountId: "selection-a", access: "refreshed-a" }));
    expect(getAccountSet("xai")!.selectionRevision).toBe(revision);
    await mergeAccountCredential("xai", idB, cred({ accountId: "selection-b", access: "refreshed-b" }));
    await setAccountAlias("xai", idA, "Selection test");
    await markAccountNeedsReauth("xai", idB, true);
    await upsertCredentialByIdentity("xai", cred({ accountId: "selection-a", access: "import-refreshed" }));
    expect(getAccountSet("xai")!.selectionRevision).toBe(revision);
    expect(JSON.parse(readFileSync(authPath, "utf8")).xai.selectionRevision).toBe(revision);
    expect(oauthStore.captureOAuthAccountSelection("xai")).toEqual({ accountId: idA, revision });
  });

  test("selection revision advances for removal, recreation, and rollback replacement", async () => {
    const { idA, idB } = await selectionAccounts();
    const original = getAccountSet("xai")!;
    expect(original.selectionRevision).toMatch(SELECTION_UUID);
    const expectedSelection = oauthStore.captureOAuthAccountSelection("xai")!;
    await removeAccount("xai", idA);
    expect(getAccountSet("xai")!.activeAccountId).toBe(idB);
    const promoted = getAccountSet("xai")!.selectionRevision;
    expect(promoted).not.toBe(original.selectionRevision);
    await removeCredential("xai");
    expect(oauthStore.captureOAuthAccountSelection("xai")).toBeNull();
    await saveCredential("xai", cred({ accountId: "selection-a" }));
    const recreated = getAccountSet("xai")!;
    expect(recreated.activeAccountId).toBe(idA);
    expect(recreated.selectionRevision).not.toBe(original.selectionRevision);
    await replaceProviderAccountSet("xai", original);
    const restored = getAccountSet("xai")!;
    expect(restored.selectionRevision).toMatch(SELECTION_UUID);
    expect([original.selectionRevision, promoted, recreated.selectionRevision]).not.toContain(restored.selectionRevision);
    expect(original.selectionRevision).toBe(expectedSelection.revision);
    expect(await oauthStore.commitOAuthAccountSelection("xai", idB, { expectedSelection })).toBeNull();
  });

  test("selection revision advances on same-id manual reselect but not automatic validation", async () => {
    const { idA } = await selectionAccounts();
    const before = getAccountSet("xai")!.selectionRevision;
    await setActiveAccount("xai", idA);
    const after = getAccountSet("xai")!.selectionRevision;
    expect(after).not.toBe(before);
    expect(after).toMatch(SELECTION_UUID);
    const expectedSelection = oauthStore.captureOAuthAccountSelection("xai")!;
    expect(await oauthStore.commitOAuthAccountSelection("xai", idA, {
      expectedSelection,
      expectedCredentialGeneration: credentialGeneration(getAccountCredential("xai", idA)!),
      requireUsableAccount: true,
    })).toEqual(expectedSelection);
    expect(oauthStore.captureOAuthAccountSelection("xai")).toEqual(expectedSelection);
  });

  test("selection commit supports revisionless legacy snapshots and guards the original id", async () => {
    const authPath = join(TEST_DIR, "auth.json");
    writeFileSync(authPath, JSON.stringify({ xai: {
      activeAccountId: "legacy-a",
      accounts: [{ id: "legacy-a", credential: cred() }, { id: "legacy-b", credential: cred({ access: "b" }) }],
    } }));
    const expectedSelection = oauthStore.captureOAuthAccountSelection("xai")!;
    expect(expectedSelection).toEqual({ accountId: "legacy-a" });
    expect(await oauthStore.commitOAuthAccountSelection("xai", "legacy-b", {
      expectedSelection: { accountId: "wrong-id" },
    })).toBeNull();
    expect(await oauthStore.commitOAuthAccountSelection("xai", "legacy-a", { expectedSelection })).toEqual(expectedSelection);
    const committed = await oauthStore.commitOAuthAccountSelection("xai", "legacy-b", { expectedSelection });
    expect(committed?.accountId).toBe("legacy-b");
    expect(committed?.revision).toMatch(SELECTION_UUID);
    expect(oauthStore.captureOAuthAccountSelection("xai")).toEqual(committed);
  });

  test.each(["manual", "refresh", "reauth", "remove"] as const)("selection commit rechecks queued %s changes under the writer", async change => {
    const { idA, idB } = await selectionAccounts();
    const expectedSelection = oauthStore.captureOAuthAccountSelection("xai")!;
    const expectedCredentialGeneration = credentialGeneration(getAccountCredential("xai", idB)!);
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const blocker = mutateStore(async () => { entered(); await gate; });
    await started;
    const mutation = change === "manual" ? setActiveAccount("xai", idA)
      : change === "refresh" ? saveAccountCredential("xai", idB, cred({ accountId: "selection-b", access: "fresh-b" }))
      : change === "reauth" ? markAccountNeedsReauth("xai", idB, true)
      : removeAccount("xai", idB);
    const pending = oauthStore.commitOAuthAccountSelection("xai", idB, {
      expectedSelection, expectedCredentialGeneration, requireUsableAccount: true,
    });
    try {
      release();
      await blocker;
      await mutation;
      expect(await pending).toBeNull();
      expect(getAccountSet("xai")!.activeAccountId).toBe(idA);
    } finally {
      release();
      await Promise.allSettled([blocker, mutation, pending]);
    }
  });

  test("selection commit checks same-account usability and refreshed credential generation", async () => {
    const { idA, idB } = await selectionAccounts();
    const expectedSelection = oauthStore.captureOAuthAccountSelection("xai")!;
    const oldGeneration = credentialGeneration(getAccountCredential("xai", idA)!);
    await saveAccountCredential("xai", idA, cred({ accountId: "selection-a", access: "rotated-a" }));
    expect(await oauthStore.commitOAuthAccountSelection("xai", idA, {
      expectedSelection, expectedCredentialGeneration: oldGeneration, requireUsableAccount: true,
    })).toBeNull();
    await markAccountNeedsReauth("xai", idA, true);
    expect(await oauthStore.commitOAuthAccountSelection("xai", idA, {
      expectedSelection, requireUsableAccount: true,
    })).toBeNull();
    const committed = await oauthStore.commitOAuthAccountSelection("xai", idB, {
      expectedSelection,
      expectedCredentialGeneration: credentialGeneration(getAccountCredential("xai", idB)!),
      requireUsableAccount: true,
    });
    expect(committed?.accountId).toBe(idB);
    expect(committed?.revision).not.toBe(expectedSelection.revision);
    expect(oauthStore.captureOAuthAccountSelection("xai")).toEqual(committed);
  });

  test("unchanged selection admission neither joins a busy writer nor persists", async () => {
    const { idA } = await selectionAccounts();
    const expectedSelection = oauthStore.captureOAuthAccountSelection("xai")!;
    const expectedCredentialGeneration = credentialGeneration(getAccountCredential("xai", idA)!);
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const blocker = mutateStore(async () => { entered(); await gate; });
    await started;
    const write = spyOn(atomicWrite, "atomicWriteFile");
    const pending = oauthStore.commitOAuthAccountSelection("xai", idA, {
      expectedSelection, expectedCredentialGeneration, requireUsableAccount: true,
    });
    try {
      expect(oauthMutationTailSnapshot().active).toBe(1);
      expect(await pending).toEqual(expectedSelection);
      expect(write).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
      release();
      await Promise.allSettled([blocker, pending]);
    }
  });

  test("selection events follow persistence and omit failed commits, refreshes, and credentials", async () => {
    const { idA, idB } = await selectionAccounts();
    const { subscribeAccountSelections, currentAccountSelectionRevision } = await import("../../src/lib/account-selection-events");
    const events: unknown[] = [];
    const observedSelections: unknown[] = [];
    const start = currentAccountSelectionRevision();
    const unsubscribe = subscribeAccountSelections(event => {
      events.push(event);
      observedSelections.push(oauthStore.captureOAuthAccountSelection("xai"));
    });
    try {
      const expectedSelection = oauthStore.captureOAuthAccountSelection("xai")!;
      await setActiveAccount("xai", idA);
      const manual = oauthStore.captureOAuthAccountSelection("xai")!;
      expect(events).toEqual([{ provider: "xai", kind: "oauth", revision: start + 1 }]);
      expect(observedSelections).toEqual([manual]);
      expect(await oauthStore.commitOAuthAccountSelection("xai", idB, { expectedSelection })).toBeNull();
      expect(await oauthStore.commitOAuthAccountSelection("xai", "missing")).toBeNull();
      expect(await setActiveAccount("xai", "missing")).toBe(false);
      await oauthStore.commitOAuthAccountSelection("xai", idA, { expectedSelection: manual });
      await saveAccountCredential("xai", idA, cred({ accountId: "selection-a", access: "event-refresh" }));
      expect(events).toHaveLength(1);

      // Only the I/O boundary is faulted; the actual commit, locks, and store stay real.
      const write = spyOn(atomicWrite, "atomicWriteFile").mockImplementation(() => { throw new Error("selection persist failed"); });
      try {
        await expect(oauthStore.commitOAuthAccountSelection("xai", idB, { expectedSelection: manual })).rejects.toThrow("selection persist failed");
      } finally {
        write.mockRestore();
      }
      expect(oauthStore.captureOAuthAccountSelection("xai")).toEqual(manual);
      expect(events).toHaveLength(1);
      expect(currentAccountSelectionRevision()).toBe(start + 1);
      await expect(saveCredential("xai", cred({ accountId: "blocked-login" }), {
        assertBeforePersist: () => { throw new Error("selection pre-persist rejected"); },
      })).rejects.toThrow("selection pre-persist rejected");
      expect(events).toHaveLength(1);

      await oauthStore.commitOAuthAccountSelection("xai", idB, { expectedSelection: manual });
      expect(events).toEqual([
        { provider: "xai", kind: "oauth", revision: start + 1 },
        { provider: "xai", kind: "oauth", revision: start + 2 },
      ]);
      unsubscribe();
      unsubscribe();
      await setActiveAccount("xai", idA);
      expect(events).toHaveLength(2);
    } finally {
      unsubscribe();
    }
  });

  test("selection events cover create, inactive removal, replacement, clear, and recreate", async () => {
    const { subscribeAccountSelections, currentAccountSelectionRevision, publishAccountSelection } = await import("../../src/lib/account-selection-events");
    const events: unknown[] = [];
    const start = currentAccountSelectionRevision();
    const unsubscribe = subscribeAccountSelections(event => { events.push(event); });
    try {
      await upsertCredentialByIdentity("xai", cred({ accountId: "selection-a" }));
      const original = getAccountSet("xai")!;
      await upsertCredentialByIdentity("xai", cred({ accountId: "selection-b" }));
      expect(events).toHaveLength(1); // Importing an inactive account preserves the selection.
      const inactive = listAccounts("xai").find(account => account.id !== original.activeAccountId)!;
      await removeAccount("xai", inactive.id);
      expect(getAccountSet("xai")!.selectionRevision).not.toBe(original.selectionRevision);
      await replaceProviderAccountSet("xai", original);
      await replaceProviderAccountSet("xai", null);
      await replaceProviderAccountSet("xai", null);
      await saveCredential("xai", cred({ accountId: "selection-a" }));
      publishAccountSelection("key-provider", "api-key");
      expect(events).toEqual([
        ...Array.from({ length: 5 }, (_, index) => ({ provider: "xai", kind: "oauth", revision: start + index + 1 })),
        { provider: "key-provider", kind: "api-key", revision: start + 6 },
      ]);
    } finally {
      unsubscribe();
    }
  });

  test("selection subscriber failure cannot fail a persisted selection or block other subscribers", async () => {
    const { idA } = await selectionAccounts();
    const { subscribeAccountSelections } = await import("../../src/lib/account-selection-events");
    const stopBroken = subscribeAccountSelections(() => { throw new Error("disconnected consumer"); });
    const seen: unknown[] = [];
    const stopHealthy = subscribeAccountSelections(event => { seen.push(event); });
    try {
      expect(await setActiveAccount("xai", idA)).toBe(true);
      expect(seen).toHaveLength(1);
    } finally {
      stopBroken();
      stopHealthy();
    }
  });

  test("queued generation-checked reauth mutation rechecks liveness after reconciliation", async () => {
    await saveCredential("xai", cred({ email: "race@example.com", accountId: "race-account" }));
    const accountId = getAccountSet("xai")!.activeAccountId;
    const generation = credentialGeneration(getAccountCredential("xai", accountId)!);
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const enteredGate = new Promise<void>(resolve => { entered = resolve; });
    const blocker = mutateStore(async () => {
      entered();
      await gate;
    });
    await enteredGate;

    const pending = markAccountNeedsReauthIfGeneration("xai", accountId, generation, 0);
    reconcileOAuthReauthState({
      generation: 1,
      providerNames: new Set(),
      comboIds: new Set(),
      comboTargets: new Set(),
      codexAccountIds: new Set(),
      oauthAccountKeys: new Set(),
      configRoots: new Set(),
    });
    release();
    await blocker;

    expect(await pending).toBe(false);
    expect(getAccountSet("xai")!.accounts[0]?.needsReauth).toBeUndefined();
  });

  // Filling the 128-slot admission queue then draining it exceeds the default
  // 5s case budget on a loaded Windows isolate runner; an early timeout also
  // leaves the gate closed and hangs the file realm until the job ceiling.
  test("OAuth mutation 129 rejects before enqueue while every accepted mutation executes once", async () => {
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const started = new Promise<void>(resolve => { firstStarted = resolve; });
    let executions = 0;
    const accepted = [mutateStore(async () => {
      executions++;
      firstStarted();
      await firstGate;
    }, ["provider", "account"] )];
    try {
      await started;
      for (let i = 1; i < 128; i++) {
        accepted.push(mutateStore(() => { executions++; }, ["provider", `account-${i}`]));
      }
      expect(oauthMutationTailSnapshot().active).toBe(128);
      await expect(mutateStore(() => { executions++; }, ["rejected"])).rejects.toBeInstanceOf(OAuthMutationBusyError);
      expect(oauthMutationTailSnapshot().active).toBe(128);
      releaseFirst();
      await Promise.all(accepted);
      expect(executions).toBe(128);
      expect(oauthMutationTailSnapshot().active).toBe(0);
    } finally {
      releaseFirst();
      await Promise.allSettled(accepted);
    }
  }, { timeout: STORE_BUDGET_MS }); // 128 serialized load-modify-persist store mutations; windows-latest measured ~7.3s against Bun's 5s default.

  test("OAuth 30 second wait timeout releases an unstarted lease and never enters the chain", async () => {
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const started = new Promise<void>(resolve => { firstStarted = resolve; });
    const blocker = mutateStore(async () => {
      firstStarted();
      await firstGate;
    }, ["provider", "running-account"]);
    let timedOut: Promise<unknown> | undefined;
    try {
      await started;
      let entered = false;
      timedOut = mutateStore(() => { entered = true; }, ["provider", "waiting-account"], { waitMs: 10 });
      // Belt-and-suspenders with the ref'd wait timer in store.ts: if reject still
      // never fires under isolate load, fail the case instead of hanging the job.
      // Use a clearable setTimeout (not Bun.sleep) so a settled race cannot keep
      // the isolate alive for the remainder of INTERNAL_DEADLINE_MS.
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          timedOut.then(
            () => {
              throw new Error("expected OAuthMutationBusyError from waitMs timeout");
            },
            (error: unknown) => {
              expect(error).toBeInstanceOf(OAuthMutationBusyError);
            },
          ),
          new Promise<never>((_, reject) => {
            deadlineTimer = setTimeout(() => {
              reject(new Error(`OAuth mutation waitMs reject did not fire within ${INTERNAL_DEADLINE_MS}ms`));
            }, INTERNAL_DEADLINE_MS);
          }),
        ]);
      } finally {
        if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      }
      expect(entered).toBe(false);
      expect(oauthMutationTailSnapshot().active).toBe(1);
      releaseFirst();
      await blocker;
      expect(oauthMutationTailSnapshot().active).toBe(0);
    } finally {
      releaseFirst();
      await Promise.allSettled([blocker, ...(timedOut ? [timedOut] : [])]);
    }
  }, { timeout: STORE_BUDGET_MS });
});
