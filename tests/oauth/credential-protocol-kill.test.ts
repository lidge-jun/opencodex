/**
 * The kill table of the credential protocol (OCP1, 5.7), with real processes, SIGKILL and a token server
 * that revokes the account when it sees one refresh token twice. The files beside this one, credential-protocol-kill-*,
 * hold its rows that need the older version.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { bindAnthropicIdentity } from "../../src/oauth/anthropic-identity";
import { credentialGrant } from "../../src/oauth/credential-protocol/grant";
import { credentialProviderPolicy } from "../../src/oauth/credential-protocol/provider-class";
import { isCredentialGrantRetired, retireCredentialGrant } from "../../src/oauth/credential-protocol/retired";
import { readCredentialRecord } from "../../src/oauth/credential-protocol/wal";
import { createOAuthRefreshIntentLock, getAuthRefreshIntentLockPath, removeAccount, saveCredential } from "../../src/oauth/store";
import { accessFor, authRow, blockAuthStore, blockDatabase, end, expired, hasPrevious, idp, killAfter, kimi, operate, pool, PREVIOUS, previousRoot, recordFor, recordOf, retired, setUpKillTests, start, storedAuth, until } from "../helpers/credential-kill-harness";
import { removeTreeAfterBackgroundWork } from "../helpers/remove-tree";

setUpKillTests(removeTreeAfterBackgroundWork);

// Here and not in the helper, where the case roster cannot count the rows.
const LOGINS = [["an auth.json login", kimi], ["a Codex pool login", pool]] as const;
/** What ends a killed refresh: the next start, or the drain before an older version runs. */
const ENDINGS = [["a new start", false], ["the drain", true]] as const;

describe.each(LOGINS)("a killed refresh of %s", (_name, login) => {
  describe.each([["the next refresh", false], ["a new start", true]] as const)("recovered by %s", (_by, restart) => {
    const recover = async () => {
      if (restart) await operate(["recover"]);
      return await operate(login.refresh);
    };

    test.each([[5, 0], [6, 1]] as const)("after step %i asks for one new login and sends the token %i times in total", async (step, sends) => {
      await login.seed();
      await killAfter(step, login);
      expect((await recover()).error).toBeDefined();
      expect(login.asksForLogin()).toBe(true);
      expect((await recover()).error).toBeDefined();
      expect(idp.used).toHaveLength(sends);
      expect(idp.revoked).toBe(false);
      expect(login.stored()).toBe("rt-a");
    });

    test("after step 7 goes on with the new token", async () => {
      await login.seed();
      await killAfter(7, login);
      expect((await recover()).error).toBeUndefined();
      expect(login.stored()).toBe("rt-1");
      expect(login.asksForLogin()).toBe(false);
      expect(recordOf(login)).toBe("absent");
      expect(retired(login)).toBe(true);
      expect(idp.used).toEqual(["rt-a"]);
    });
  });
});

describe("one token in two stores", () => {
  const seed = async () => {
    await saveCredential("chatgpt", { ...expired, accountId: "org-1" });
    await pool.seed();
  };
  const stored = () => [authRow("chatgpt")?.credential.refresh, pool.stored()];

  test.each([["the next refresh", pool.refresh], ["a new start", ["recover"]]])("a kill between the two saves ends with the new token in both, by %s", async (_by, recovery) => {
    await seed();
    let release: (() => void) | undefined;
    idp.beforeAnswer = () => { release ??= pool.block(); };
    const run = start(pool.refresh);
    await until(() => stored()[0] === "rt-1", "the first store is saved");
    await run.kill();
    release!();
    expect(stored()).toEqual(["rt-1", "rt-a"]);
    expect((await operate(recovery)).error).toBeUndefined();
    expect(stored()).toEqual(["rt-1", "rt-1"]);
    expect(recordOf(pool)).toBe("absent");
    expect(idp.used).toEqual(["rt-a"]);
  });

  test.each([["the next refresh", pool.refresh], ["a new start", ["recover"]]])("a kill after both saves leaves only the record to delete, by %s", async (_by, recovery) => {
    await seed();
    retireCredentialGrant("0".repeat(64), null);
    let release: (() => void) | undefined;
    // The token is retired after the saves and before the record goes. This lock still lets the list be
    // read, so it stops the process exactly in between.
    idp.beforeAnswer = () => { release ??= blockDatabase("credential-retired.sqlite", "BEGIN IMMEDIATE"); };
    const run = start(pool.refresh);
    await until(() => stored().every(token => token === "rt-1"), "both stores are saved");
    expect(recordOf(pool)).toBe("rotated");
    await run.kill();
    release!();
    expect((await operate(recovery)).error).toBeUndefined();
    if (recovery[0] !== "recover") await operate(["recover"]);
    expect(recordOf(pool)).toBe("absent");
    expect(stored()).toEqual(["rt-1", "rt-1"]);
    expect(idp.used).toEqual(["rt-a"]);
  });
});

describe("the login changes during a refresh", () => {
  const logOut = async () => { await removeAccount("kimi", authRow("kimi")!.id); };
  const signIn = async () => { await saveCredential("kimi", { access: accessFor("rt-login"), refresh: "rt-login", expires: Date.now() + 3_600_000, accountId: "user-1" }); };

  test.each([["a logout", logOut, undefined], ["a new login", signIn, "rt-login"]] as const)("%s stays, and the record goes", async (_name, change, expected) => {
    await kimi.seed();
    idp.beforeAnswer = change;
    await operate(kimi.refresh);
    expect(kimi.stored()).toBe(expected);
    expect(recordOf(kimi)).toBe("absent");
    expect(retired(kimi)).toBe(true);
    expect(kimi.asksForLogin()).toBe(false);
    expect(idp.used).toEqual(["rt-a"]);
  });

  test.each([["a logout", logOut, undefined], ["a new login", signIn, "rt-login"]] as const)("%s stays when the refresh was killed", async (_name, change, expected) => {
    await kimi.seed();
    await killAfter(7, kimi);
    await change();
    await operate(["recover"]);
    expect(kimi.stored()).toBe(expected);
    expect(recordOf(kimi)).toBe("absent");
    expect(idp.used).toEqual(["rt-a"]);
  });
});

test("a second process waits for one that is suspended, and the token is sent once", async () => {
  await kimi.seed();
  const answer = Promise.withResolvers<void>();
  idp.beforeAnswer = () => answer.promise;
  const first = start(kimi.refresh);
  await idp.arrived();
  if (process.platform !== "win32") first.child.kill("SIGSTOP");
  const second = start(kimi.refresh);
  await second.waits();
  expect(idp.used).toEqual(["rt-a"]);
  answer.resolve();
  if (process.platform !== "win32") first.child.kill("SIGCONT");
  const [one, two] = await Promise.all([first.result(), second.result()]);
  expect(one.error).toBeUndefined();
  expect(two.value).toBe(one.value);
  expect(idp.used).toEqual(["rt-a"]);
});

describe("an older version while the save is blocked for 25 seconds", () => {
  /** Block the save, let `older` try, and return what both got. */
  async function contend(older: () => { result(): Promise<unknown>; waits?(): Promise<void> }): Promise<{ current: unknown; older: unknown }> {
    let release: (() => void) | undefined;
    idp.beforeAnswer = () => { release ??= blockAuthStore(); };
    const run = start(kimi.refresh);
    await until(() => recordOf(kimi) === "rotated", "the new token is recorded");
    const lockPath = getAuthRefreshIntentLockPath("kimi", authRow("kimi")!.id);
    const since = (JSON.parse(readFileSync(lockPath, "utf8")) as { createdAt: number }).createdAt;
    let answered = false;
    const attempt = older(), other = attempt.result().finally(() => { answered = true; });
    await attempt.waits?.();
    await Bun.sleep(25_000);
    expect(answered).toBe(false);
    expect((JSON.parse(readFileSync(lockPath, "utf8")) as { createdAt: number }).createdAt).toBeGreaterThan(since);
    release!();
    const [current, value] = await Promise.all([run.result(), other]);
    expect(idp.used).toEqual(["rt-a"]);
    expect(kimi.stored()).toBe("rt-1");
    return { current, older: value };
  }

  test("waits for its refresh lock", async () => {
    await kimi.seed();
    await contend(() => ({ result: async () => (await createOAuthRefreshIntentLock("kimi", authRow("kimi")!.id).acquire()).release() }));
  });

  test.skipIf(!hasPrevious)(PREVIOUS + " waits and uses the new token", async () => {
    await kimi.seed();
    const { current, older } = await contend(() => start(kimi.refresh, { root: previousRoot! }));
    expect((current as { error?: string }).error).toBeUndefined();
    expect(older).toEqual(current);
  });
});

test.each([["the next refresh", ["auth-active", "github-copilot"]], ["a new start", ["recover"]]])("a kill between the token and the second request keeps the new token, by %s", async (_by, recovery) => {
  await saveCredential("github-copilot", { access: "old", refresh: "ghr_a", expires: 1, accountId: "github.com:42", githubCopilotHost: "github.com" });
  const second = Promise.withResolvers<void>();
  idp.other = () => { second.resolve(); return new Promise(() => {}); };
  const run = start(["auth-active", "github-copilot"]);
  await second.promise;
  await run.kill();
  const read = readCredentialRecord(credentialGrant(credentialProviderPolicy("github-copilot").issuer, "ghr_a"));
  expect(read).toMatchObject({ kind: "record", record: { state: "rotated", next: { refresh: "ghr_1", access: "", partial: true } } });
  expect(authRow("github-copilot")?.credential.refresh).toBe("ghr_a");
  idp.other = path => Response.json(path.endsWith("/v2/token") ? { token: "copilot-fresh", refresh_in: 1500 } : { id: 42, login: "octo" });
  expect((await operate(recovery)).error).toBeUndefined();
  if (recovery[0] === "recover") {
    expect(authRow("github-copilot")?.credential).toMatchObject({ refresh: "ghr_1", access: "", expires: 0 });
    expect(idp.used).toEqual(["ghr_a"]);
  }
  expect((await operate(["auth-active", "github-copilot"])).value).toBe("copilot-fresh");
  expect([idp.used, idp.revoked]).toEqual([["ghr_a", "ghr_1"], false]);
  expect(authRow("github-copilot")?.needsReauth).toBeUndefined();
});

test.each(ENDINGS)("a kill after an answer without a new refresh token leaves the token blocked, by %s", async (_by, withDrain) => {
  await saveCredential("github-copilot", { access: "old", refresh: "ghr_a", expires: 1, accountId: "github.com:42", githubCopilotHost: "github.com" });
  const second = Promise.withResolvers<void>();
  idp.shape = ({ refresh_token: _none, ...answer }) => answer;
  idp.other = () => { second.resolve(); return new Promise(() => {}); };
  const run = start(["auth-active", "github-copilot"]);
  await second.promise;
  await run.kill();
  expect(recordFor("github-copilot", "ghr_a")).toMatchObject({ record: { state: "dispatched", next: null } });
  idp.other = () => Response.json({ error: "not_found" }, { status: 404 });
  await end(withDrain);
  if (withDrain && hasPrevious) expect((await operate(["auth-active", "github-copilot"], previousRoot!)).error).toBeDefined();
  expect((await operate(["auth-active", "github-copilot"])).error).toBeDefined();
  expect([idp.used, idp.revoked, authRow("github-copilot")?.credential.refresh]).toEqual([["ghr_a"], false, "ghr_a"]);
});

test.each(ENDINGS)("a kill after Cursor ended the session keeps the new token and asks for a login, by %s", async (_by, withDrain) => {
  await saveCredential("cursor", { ...expired, accountId: "user-1" });
  let release: (() => void) | undefined;
  idp.other = () => { release ??= blockAuthStore(); return Response.json({ accessToken: accessFor("rt-b"), refreshToken: "rt-b", shouldLogout: true }); };
  const run = start(["auth-active", "cursor"]);
  await until(() => { const read = recordFor("cursor", "rt-a"); return read.kind === "record" && read.record.state === "rotated"; }, "the new token is recorded");
  await run.kill();
  release!();
  expect(authRow("cursor")).toMatchObject({ credential: { refresh: "rt-a" } });
  await end(withDrain);
  expect(authRow("cursor")).toMatchObject({ needsReauth: true, credential: { refresh: "rt-b" } });
  expect(recordFor("cursor", "rt-a").kind).toBe("absent");
});

describe("a kill before Anthropic showed whose new token it is", () => {
  const profile = (uuid: string) => () => Response.json({ account: { uuid }, organization: { uuid: "org-1" } });
  const killed = async () => {
    await saveCredential("anthropic", { ...expired, accountId: "user-1", anthropicIdentity: bindAnthropicIdentity(expired.access, "user-1") });
    const asked = Promise.withResolvers<void>();
    idp.other = () => { asked.resolve(); return new Promise(() => {}); };
    const run = start(["auth-active", "anthropic"]);
    await asked.promise;
    await run.kill();
    expect(recordFor("anthropic", "rt-a")).toMatchObject({ record: { state: "rotated", next: { refresh: "rt-1", unverified: true } } });
  };
  const again = (root?: string) => operate(["auth-active", "anthropic"], root);

  test("the next refresh goes on with the new token once the account is proven, without a new login", async () => {
    await killed();
    // Killed once more in the same place, so two tokens wait for the proof.
    const asked = Promise.withResolvers<void>();
    idp.other = () => { asked.resolve(); return new Promise(() => {}); };
    await end(false);
    expect(authRow("anthropic")?.credential.refresh).toBe("rt-a");
    const second = start(["auth-active", "anthropic"]);
    await asked.promise;
    await second.kill();
    expect(authRow("anthropic")?.credential.refresh).toBe("rt-a");
    idp.other = profile("user-1");
    expect((await again()).error).toBeUndefined();
    expect(authRow("anthropic")).toMatchObject({ credential: { refresh: "rt-3", accountId: "user-1" } });
    expect(authRow("anthropic")?.needsReauth).toBeUndefined();
    expect(["rt-a", "rt-1", "rt-2"].map(token => recordFor("anthropic", token).kind)).toEqual(["absent", "absent", "absent"]);
    expect([idp.used, idp.revoked]).toEqual([["rt-a", "rt-1", "rt-2"], false]);
  });

  test.each([["user-1", true], ["user-2", false]] as const)("while the account cannot be checked nobody gets the token and it is not used up, then %s decides", async (uuid, own) => {
    await killed();
    idp.other = () => Response.json({}, { status: 503 });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt === 2) await end(false);
      expect((await again()).error).toContain("could not be checked");
      expect(authRow("anthropic")).toMatchObject({ credential: { refresh: "rt-a" } });
      expect(authRow("anthropic")?.needsReauth).toBeUndefined();
    }
    // One exchange for the token that waited. The new access token is kept, so only the check is repeated.
    expect([idp.used, idp.revoked]).toEqual([["rt-a", "rt-1"], false]);
    idp.other = profile(uuid);
    const { value, error } = await again();
    expect(idp.used).toEqual(["rt-a", "rt-1"]);
    if (own) {
      expect([error, value === authRow("anthropic")?.credential.access]).toEqual([undefined, true]);
      expect(authRow("anthropic")).toMatchObject({ credential: { refresh: "rt-2", accountId: "user-1", anthropicIdentity: { accountUuid: "user-1" } } });
      expect(["rt-a", "rt-1"].map(token => recordFor("anthropic", token).kind)).toEqual(["absent", "absent"]);
    } else {
      expect(error).toBeDefined();
      expect(authRow("anthropic")).toMatchObject({ needsReauth: true, credential: { refresh: "rt-a" } });
    }
  });

  test("the check is repeated also when the interrupted answer had named the account", async () => {
    idp.shape = answer => ({ ...answer, account: { uuid: "user-1" } });
    await killed();
    idp.shape = answer => answer;
    idp.other = () => Response.json({}, { status: 503 });
    await end(false);
    expect((await again()).error).toContain("could not be checked");
    expect(authRow("anthropic")).toMatchObject({ credential: { refresh: "rt-a", anthropicIdentity: { accountUuid: "user-1" } } });
    idp.other = profile("user-1");
    expect((await again()).error).toBeUndefined();
    expect([authRow("anthropic")?.credential.refresh, idp.used]).toEqual(["rt-2", ["rt-a", "rt-1"]]);
  });

  test("no account ever gets the token of another one", async () => {
    await killed();
    idp.other = profile("user-2");
    await end(false);
    for (let attempt = 0; attempt < 2; attempt += 1) expect((await again()).error).toBeDefined();
    expect(authRow("anthropic")).toMatchObject({ needsReauth: true, credential: { refresh: "rt-a" } });
    expect([idp.used, idp.revoked]).toEqual([["rt-a", "rt-1"], false]);
    expect(isCredentialGrantRetired(credentialGrant(credentialProviderPolicy("anthropic").issuer, "rt-1"))).toBe(true);
    await saveCredential("anthropic", { ...expired, refresh: "rt-login", accountId: "user-1" });
    await end(false);
    expect(["rt-a", "rt-1"].map(token => recordFor("anthropic", token).kind)).toEqual(["absent", "absent"]);
  });

  test.each([["one waiting token", 1], ["a chain of them", 2]] as const)("the drain blocks the account for the older version and keeps %s, so that this version can finish the check later", async (_name, tokens) => {
    await killed();
    if (tokens === 2) {
      idp.other = () => Response.json({}, { status: 503 });
      expect((await again()).error).toContain("could not be checked");
    }
    const records = () => ["rt-a", "rt-1"].slice(0, tokens).map(token => recordFor("anthropic", token));
    const before = records(), used = [...idp.used];
    expect(before.map(read => read.kind)).toEqual(Array(tokens).fill("record"));
    for (let round = 0; round < 2; round += 1) await end(true);
    expect(records()).toEqual(before);
    expect(storedAuth("anthropic")).toMatchObject({ needsReauth: true, paused: true, credential: { refresh: "rt-a" } });
    if (hasPrevious) expect((await again(previousRoot!)).error).toBeDefined();
    expect(idp.used).toEqual(used);
    expect(authRow("anthropic")?.needsReauth).toBeUndefined();
    idp.other = profile("user-1");
    expect((await again()).error).toBeUndefined();
    expect([authRow("anthropic")?.credential.refresh, storedAuth("anthropic").paused, storedAuth("anthropic").needsReauth]).toEqual(["rt-2", undefined, undefined]);
    expect([idp.used, idp.revoked]).toEqual([["rt-a", "rt-1"], false]);
  });
});
