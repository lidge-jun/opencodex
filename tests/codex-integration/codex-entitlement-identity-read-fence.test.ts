import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cachedAvailableAccountGatedNativeModels,
  cachedDeniedCodexAccountIdsForModel,
  resetCodexModelEntitlementCacheForTests,
  seedCodexModelEntitlementsForTests,
} from "../../src/codex/model-entitlements";
import { MAIN_CODEX_ACCOUNT_ID } from "../../src/codex/account-id";
import { readCodexAccountRecord, saveCodexAccountCredential } from "../../src/codex/account-store";
import { setAsyncIcaclsRunnerForTests, setIcaclsRunnerForTests } from "../../src/lib/windows-secret-acl";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { removeTreeWithRetry } from "../helpers/remove-tree";

/**
 * How many times one denial pass reads account storage.
 *
 * `cachedDeniedCodexAccountIdsForModel` is synchronous and runs on the request path for the
 * flagship models, and it validates every cached (account, client version) entry against the
 * account's current credential. Resolving that identity per entry meant a full reload, reparse and
 * renormalize of `codex-accounts.json` per entry: at the documented cache budget -- 64 accounts,
 * four versions each -- one warm request could perform 256 synchronous full-store reads.
 *
 * These cases pin the read COUNT, which no behavioral assertion can see, alongside the validation
 * the count must not have bought: a stale identity is still rejected, and an excluded account still
 * opens nothing.
 */

const ASTRA = "gpt-6-astra";
const DAYBREAK = "gpt-daybreak-blue-latest";
const VERSION_A = "0.146.0";
const VERSION_B = "0.147.0";
const NOW = 1_800_000_000_000;

let TEST_DIR = "";
const previousHome = process.env.OPENCODEX_HOME;

const ICACLS_OK = { success: true, exitCode: 0, timedOut: false, stdout: "" };

/** Count reads of the pool account store, whoever performs them. */
function countAccountStoreReads(): { reads: () => number; restore: () => void } {
  // Spying the `node:fs` namespace DOES observe production code that binds `readFileSync` as an
  // ESM named import, which is how `src/codex/account-store.ts` binds it. Established in-process
  // precedent: codex-account-delete-atomicity.test.ts asserts `toHaveBeenLastCalledWith` against a
  // read performed by production code, and codex-account-store.test.ts intercepts this module's own
  // `statSync`/`fstatSync` the same way. The case that does NOT work is a spawned child holding its
  // own `require("node:fs")` (codex-inject-integration.test.ts:146); nothing here spawns one, and
  // the calibration case below fails loudly if that ever stops being true.
  // `readFileSync` is heavily overloaded, so the pass-through is typed structurally and cast once
  // rather than trying to satisfy every overload: this counts calls, it does not model the API.
  const original = fs.readFileSync as (...args: unknown[]) => unknown;
  let reads = 0;
  const spy = spyOn(fs, "readFileSync");
  spy.mockImplementation(((...args: unknown[]) => {
    const target = args[0];
    if (typeof target === "string" && target.endsWith("codex-accounts.json")) reads += 1;
    return original(...args);
  }) as unknown as typeof fs.readFileSync);
  return { reads: () => reads, restore: () => { spy.mockRestore(); } };
}

/** Store a pool credential and return the identity string the reader will derive from it. */
function storedIdentity(accountId: string): string {
  saveCodexAccountCredential(accountId, {
    accessToken: `access-${accountId}`,
    refreshToken: `grant-${accountId}`,
    expiresAt: NOW + 3600_000,
    chatgptAccountId: `chatgpt-${accountId}`,
  });
  const record = readCodexAccountRecord(accountId)!;
  return `pool:${record.generation}:${record.credential!.chatgptAccountId}`;
}

describe("the denial pass resolves credential identity once, not once per cache entry", () => {
  beforeEach(() => {
    setIcaclsRunnerForTests(() => ICACLS_OK);
    setAsyncIcaclsRunnerForTests(async () => ICACLS_OK);
    TEST_DIR = mkdtempSync(join(tmpdir(), "ocx-entitlement-read-fence-"));
    process.env.OPENCODEX_HOME = TEST_DIR;
    resetCodexModelEntitlementCacheForTests();
  });

  afterEach(async () => {
    await flushConfigDirHardeningForTests();
    setIcaclsRunnerForTests(null);
    setAsyncIcaclsRunnerForTests(null);
    if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousHome;
    if (TEST_DIR) removeTreeWithRetry(TEST_DIR);
    TEST_DIR = "";
    resetCodexModelEntitlementCacheForTests();
  });

  test("six cache entries across three accounts cost one store read", () => {
    // Each account carries two client versions, which is two cache entries and, before this,
    // two full-store reads.
    for (const accountId of ["pool-a", "pool-b", "pool-c"]) {
      const identity = storedIdentity(accountId);
      seedCodexModelEntitlementsForTests(accountId, ["gpt-5.5"], NOW, VERSION_A, identity);
      seedCodexModelEntitlementsForTests(accountId, ["gpt-5.5"], NOW, VERSION_B, identity);
    }

    const counter = countAccountStoreReads();
    try {
      const denied = cachedDeniedCodexAccountIdsForModel(ASTRA, NOW);
      // The answer is unchanged: every account's confirmed roster omits Astra.
      expect([...(denied ?? [])].sort()).toEqual(["pool-a", "pool-b", "pool-c"]);
      expect(counter.reads()).toBe(1);
    } finally {
      counter.restore();
    }
  });

  test("the snapshot does not weaken the identity check it answers from", () => {
    // `stale` holds a roster recorded under a credential the account no longer has, so its denial
    // is evidence about a different identity and must not count. `current` matches and must.
    const staleIdentity = storedIdentity("stale");
    seedCodexModelEntitlementsForTests("stale", ["gpt-5.5"], NOW, VERSION_A, `${staleIdentity}-superseded`);
    const currentIdentity = storedIdentity("current");
    seedCodexModelEntitlementsForTests("current", ["gpt-5.5"], NOW, VERSION_A, currentIdentity);

    const counter = countAccountStoreReads();
    try {
      expect([...(cachedDeniedCodexAccountIdsForModel(ASTRA, NOW) ?? [])]).toEqual(["current"]);
      expect(counter.reads()).toBe(1);
    } finally {
      counter.restore();
    }
  });

  test("an account with no stored record stays unknown rather than being rejected outright", () => {
    // An UNREADABLE credential is not proof of anything. The store is read once and answers
    // `undefined` for this id, which leaves the entry in place exactly as before.
    seedCodexModelEntitlementsForTests("unstored", ["gpt-5.5"], NOW, VERSION_A, "test:unstored");
    storedIdentity("present-so-the-file-exists");

    const counter = countAccountStoreReads();
    try {
      expect([...(cachedDeniedCodexAccountIdsForModel(ASTRA, NOW) ?? [])]).toEqual(["unstored"]);
      expect(counter.reads()).toBe(1);
    } finally {
      counter.restore();
    }
  });

  test("a pass whose every entry is excluded opens no store at all", () => {
    // The resolver loads lazily for the same reason the fence is checked first: an excluded
    // account must not cause a read it was excluded to prevent.
    const identity = storedIdentity("fenced");
    seedCodexModelEntitlementsForTests("fenced", ["gpt-5.5"], NOW, VERSION_A, identity);
    seedCodexModelEntitlementsForTests("fenced", ["gpt-5.5"], NOW, VERSION_B, identity);

    const counter = countAccountStoreReads();
    try {
      expect(cachedDeniedCodexAccountIdsForModel(ASTRA, NOW, {
        excludeAccountIds: new Set(["fenced"]),
      })).toBeUndefined();
      expect(counter.reads()).toBe(0);
    } finally {
      counter.restore();
    }
  });

  test("the read counter observes production reads at all", () => {
    // Calibration for the zero-expecting case above, which is indistinguishable from a counter
    // that can see nothing. One `readCodexAccountRecord` is exactly one store read by
    // construction, so this pins the oracle rather than the behavior under test.
    storedIdentity("calibration");

    const counter = countAccountStoreReads();
    try {
      expect(readCodexAccountRecord("calibration")).not.toBeNull();
      expect(counter.reads()).toBe(1);
    } finally {
      counter.restore();
    }
  });
});

describe("the gated catalog projection follows the current credential", () => {
  const previousOpencodexHome = process.env.OPENCODEX_HOME;
  const previousCodexHome = process.env.CODEX_HOME;
  let projectionHome = "";

  beforeEach(() => {
    setIcaclsRunnerForTests(() => ICACLS_OK);
    setAsyncIcaclsRunnerForTests(async () => ICACLS_OK);
    projectionHome = mkdtempSync(join(tmpdir(), "ocx-gated-roster-identity-"));
    process.env.OPENCODEX_HOME = projectionHome;
    process.env.CODEX_HOME = projectionHome;
    resetCodexModelEntitlementCacheForTests();
  });

  afterEach(async () => {
    await flushConfigDirHardeningForTests();
    setIcaclsRunnerForTests(null);
    setAsyncIcaclsRunnerForTests(null);
    if (previousOpencodexHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previousOpencodexHome;
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    if (projectionHome) removeTreeWithRetry(projectionHome);
    projectionHome = "";
    resetCodexModelEntitlementCacheForTests();
  });

  test("a replaced pool credential stops advertising the previous grant", () => {
    const previous = storedIdentity("pool-replaced");
    seedCodexModelEntitlementsForTests("pool-replaced", [DAYBREAK], NOW, VERSION_A, previous);
    expect(cachedAvailableAccountGatedNativeModels(NOW).has(DAYBREAK)).toBe(true);

    saveCodexAccountCredential("pool-replaced", {
      accessToken: "access-pool-replaced-next",
      refreshToken: "grant-pool-replaced-next",
      expiresAt: NOW + 3600_000,
      chatgptAccountId: "chatgpt-pool-replaced-next",
    });

    expect(cachedAvailableAccountGatedNativeModels(NOW).has(DAYBREAK)).toBe(false);
  });

  test("a replaced native-main login stops advertising the previous grant", () => {
    fs.writeFileSync(join(projectionHome, "auth.json"), JSON.stringify({
      tokens: { access_token: "access-main-a", account_id: "acct-a" },
    }));
    seedCodexModelEntitlementsForTests(MAIN_CODEX_ACCOUNT_ID, [DAYBREAK], NOW, VERSION_A, "main:acct-a");
    expect(cachedAvailableAccountGatedNativeModels(NOW).has(DAYBREAK)).toBe(true);

    fs.writeFileSync(join(projectionHome, "auth.json"), JSON.stringify({
      tokens: { access_token: "access-main-b", account_id: "acct-b" },
    }));
    expect(cachedAvailableAccountGatedNativeModels(NOW).has(DAYBREAK)).toBe(false);
  });

  test("a matching credential keeps its grant and a replaced sibling does not", () => {
    const current = storedIdentity("pool-current");
    seedCodexModelEntitlementsForTests("pool-current", [DAYBREAK], NOW, VERSION_A, current);
    const stale = storedIdentity("pool-stale");
    seedCodexModelEntitlementsForTests("pool-stale", ["gpt-6-astra-minor"], NOW, VERSION_A, `${stale}-superseded`);

    const available = cachedAvailableAccountGatedNativeModels(NOW);
    expect(available.has(DAYBREAK)).toBe(true);
    expect(available.has("gpt-6-astra-minor")).toBe(false);
  });

  test("an account with no stored record keeps its seeded grant", () => {
    seedCodexModelEntitlementsForTests("unstored-grant", [DAYBREAK], NOW, VERSION_A, "test:unstored-grant");
    storedIdentity("present-so-the-file-exists");
    expect(cachedAvailableAccountGatedNativeModels(NOW).has(DAYBREAK)).toBe(true);
  });

  test("an allowlist that excludes every cached account opens no store", () => {
    const identity = storedIdentity("excluded-grant");
    seedCodexModelEntitlementsForTests("excluded-grant", [DAYBREAK], NOW, VERSION_A, identity);
    const counter = countAccountStoreReads();
    try {
      expect(cachedAvailableAccountGatedNativeModels(NOW, new Set()).has(DAYBREAK)).toBe(false);
      expect(counter.reads()).toBe(0);
    } finally {
      counter.restore();
    }
  });

  test("scanning multiple gated rosters across accounts still reads the pool store once", () => {
    for (const accountId of ["scan-a", "scan-b", "scan-c"]) {
      const identity = storedIdentity(accountId);
      seedCodexModelEntitlementsForTests(accountId, [DAYBREAK], NOW, VERSION_A, `${identity}-superseded`);
      seedCodexModelEntitlementsForTests(accountId, ["gpt-6-astra-minor"], NOW, VERSION_B, `${identity}-superseded`);
    }
    const keeper = storedIdentity("scan-keeper");
    seedCodexModelEntitlementsForTests("scan-keeper", [DAYBREAK], NOW, VERSION_A, keeper);

    const counter = countAccountStoreReads();
    try {
      const available = cachedAvailableAccountGatedNativeModels(NOW);
      expect(available.has(DAYBREAK)).toBe(true);
      expect(available.has("gpt-6-astra-minor")).toBe(false);
      expect(counter.reads()).toBe(1);
    } finally {
      counter.restore();
    }
  });

  test("rosters without gated grants open no pool store", () => {
    for (const accountId of ["plain-a", "plain-b"]) {
      const identity = storedIdentity(accountId);
      seedCodexModelEntitlementsForTests(accountId, ["gpt-5.5"], NOW, VERSION_A, identity);
    }

    const counter = countAccountStoreReads();
    try {
      expect(cachedAvailableAccountGatedNativeModels(NOW).size).toBe(0);
      expect(counter.reads()).toBe(0);
    } finally {
      counter.restore();
    }
  });
});
