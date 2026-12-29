/** The kill table of the credential protocol: what 2.100.38 does while this version refreshes, or after its refresh was killed. */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { credentialGrant } from "../../src/oauth/credential-protocol/grant";
import { credentialProviderPolicy } from "../../src/oauth/credential-protocol/provider-class";
import { retireCredentialGrant } from "../../src/oauth/credential-protocol/retired";
import { blockUsedTokens } from "../../src/oauth/credential-stores";
import { getAuthRefreshIntentLockPath, markAccountNeedsReauth, saveCredential } from "../../src/oauth/store";
import { drainForDowngrade } from "../../src/update/credential-drain.mjs";
import { authRow, codexHome, expired, hasPrevious, home, idp, killAfter, kimi, operate, pool, previousRoot, setUpKillTests, start, storedAuth, until } from "../helpers/credential-kill-harness";
import { removeTreeAfterBackgroundWork } from "../helpers/remove-tree";

setUpKillTests(removeTreeAfterBackgroundWork);

// Here and not in the helper, where the case roster cannot count the rows.
const LOGINS = [["an auth.json login", kimi], ["a Codex pool login", pool]] as const;

describe.skipIf(!hasPrevious)("an older version that waits for the lock", () => {
  test.each(LOGINS)("does not send the token of %s when the outcome is unknown", async (_name, login) => {
    await login.seed();
    const answer = Promise.withResolvers<void>();
    idp.failWith = 503;
    idp.beforeAnswer = () => answer.promise;
    const current = start(login.refresh);
    await idp.arrived();
    const older = start(login.refresh, { root: previousRoot! });
    await older.waits();
    answer.resolve();
    expect((await current.result()).error).toBeDefined();
    idp.failWith = undefined;
    expect((await older.result()).error).toBeDefined();
    // Later calls find the same lock.
    expect((await operate(login.refresh, previousRoot!)).error).toBeDefined();
    expect([idp.used, idp.revoked]).toEqual([["rt-a"], false]);
  }, 200_000);

  test("a killed refresh is blocked by the next start, and a new login in the older version ends that", async () => {
    await kimi.seed();
    await killAfter(6, kimi);
    idp.beforeAnswer = () => {};
    expect((await operate(["recover"])).error).toBeUndefined();
    expect((await operate(kimi.refresh, previousRoot!)).error).toBeDefined();
    expect((await operate(["login", "kimi", "rt-login", expired.access], previousRoot!)).error).toBeUndefined();
    expect((await operate(kimi.refresh, previousRoot!)).error).toBeUndefined();
    expect([idp.used, idp.revoked]).toEqual([["rt-a", "rt-login"], false]);
  });

  const GONE = spawnSync(process.execPath, ["--version"]).pid;
  /** A lock that a killed process left behind long ago. */
  const abandonedLock = () => {
    const path = getAuthRefreshIntentLockPath("kimi", authRow("kimi")!.id), old = new Date(Date.now() - 600_000);
    writeFileSync(path, JSON.stringify({ version: 1, ownerId: "gone", pid: GONE, createdAt: old.getTime() }) + "\n");
    utimesSync(path, old, old);
    return path;
  };
  test("a process that removes the abandoned lock late, while the token is on its way, stops before it sends", async () => {
    await kimi.seed();
    const path = abandonedLock();
    const answer = Promise.withResolvers<void>();
    idp.beforeAnswer = () => answer.promise;
    const current = start(kimi.refresh);
    await idp.arrived();
    // The older process saw the abandoned lock, was suspended, and goes on now: it removes the file and takes the lock.
    unlinkSync(path);
    const older = await operate(["locked-refresh", "kimi"], previousRoot!);
    expect(older.error).toContain("OAuthAccountPausedError");
    expect(idp.used).toEqual(["rt-a"]);
    answer.resolve();
    expect((await current.result()).error).toBeUndefined();
    expect([kimi.stored(), storedAuth("kimi").paused, idp.used, idp.revoked]).toEqual(["rt-1", undefined, ["rt-a"], false]);
    expect((await operate(kimi.refresh, previousRoot!)).error).toBeUndefined();
  });

  test("an abandoned lock also makes a later, new lock safe from a process that saw it", async () => {
    await kimi.seed();
    const path = abandonedLock();
    expect((await operate(kimi.refresh)).error).toBeUndefined();
    expect([existsSync(path), storedAuth("kimi").paused]).toEqual([false, undefined]);
    await saveCredential("kimi", { ...expired, refresh: "rt-second", accountId: "user-1" });
    const answer = Promise.withResolvers<void>();
    idp.beforeAnswer = () => answer.promise;
    const current = start(kimi.refresh);
    await until(() => idp.used.length === 2, "the second token is on its way");
    unlinkSync(path);
    expect((await operate(["locked-refresh", "kimi"], previousRoot!)).error).toContain("OAuthAccountPausedError");
    answer.resolve();
    expect((await current.result()).error).toBeUndefined();
    expect([idp.used, idp.revoked, storedAuth("kimi").paused]).toEqual([["rt-a", "rt-second"], false, undefined]);
  });

  test("waits when a pool login gets a ChatGPT token that is on its way, and uses the new one", async () => {
    await saveCredential("chatgpt", { ...expired, accountId: "org-1" });
    const answer = Promise.withResolvers<void>();
    idp.beforeAnswer = () => answer.promise;
    const current = start(["auth-active", "chatgpt"]);
    await idp.arrived();
    await pool.seed();
    const older = start(pool.refresh, { root: previousRoot! });
    await older.waits();
    expect(idp.used).toEqual(["rt-a"]);
    answer.resolve();
    expect((await current.result()).error).toBeUndefined();
    expect((await older.result()).error).toBeUndefined();
    expect([idp.used, idp.revoked, pool.stored()]).toEqual([["rt-a"], false, "rt-1"]);
  });

  test("does not send a token that a login brought while it was on its way", async () => {
    await kimi.seed();
    const answer = Promise.withResolvers<void>();
    idp.beforeAnswer = () => answer.promise;
    const current = start(kimi.refresh);
    await idp.arrived();
    // Another account id, so its refresh lock is free. Only the login itself can stop an older process here.
    await saveCredential("kimi", { ...expired, accountId: "user-2" });
    expect((await operate(kimi.refresh, previousRoot!)).error).toContain("OAuthAccountPausedError");
    expect(idp.used).toEqual(["rt-a"]);
    answer.resolve();
    expect((await current.result()).error).toBeUndefined();
    expect([idp.used, idp.revoked]).toEqual([["rt-a"], false]);
  });

  test("a killed refresh that had taken an abandoned lock over keeps its new token through the drain", async () => {
    await kimi.seed();
    abandonedLock();
    await killAfter(7, kimi);
    expect(storedAuth("kimi").paused).toBe(true);
    expect(drainForDowngrade({ home, codexHome, bun: () => process.execPath, say: () => {} })).toBeNull();
    expect(storedAuth("kimi")).toMatchObject({ credential: { refresh: "rt-1" } });
    expect([storedAuth("kimi").paused, storedAuth("kimi").needsReauth, storedAuth("kimi").pauseRevision]).toEqual([undefined, undefined, undefined]);
    expect((await operate(kimi.refresh, previousRoot!)).error).toBeUndefined();
    expect(idp.revoked).toBe(false);
  });

  test("another write by the older version invents no request for a login and loses none", async () => {
    await kimi.seed();
    await saveCredential("xai", { ...expired, refresh: "rt-x", accountId: "user-1" });
    await markAccountNeedsReauth("xai", authRow("xai")!.id, true);
    for (const [provider, token] of [["kimi", "rt-a"], ["xai", "rt-x"]] as const) retireCredentialGrant(credentialGrant(credentialProviderPolicy(provider).issuer, token), null);
    await blockUsedTokens();
    expect((await operate(["login", "cursor", "rt-other", expired.access], previousRoot!)).error).toBeUndefined();
    for (const provider of ["kimi", "xai"]) expect(storedAuth(provider)).toMatchObject({ paused: true, needsReauth: true });
    expect([authRow("kimi")?.paused, authRow("kimi")?.needsReauth]).toEqual([undefined, undefined]);
    expect([authRow("xai")?.paused, authRow("xai")?.needsReauth]).toEqual([undefined, true]);
  });
});
