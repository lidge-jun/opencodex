import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setSystemTime, test, spyOn } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexTokenLockPath, peekCodexAccountRecordStore, readCodexAccountRecord, saveCodexAccountCredential } from "../../src/codex/account-store";
import { loadConfig } from "../../src/config";
import { exchangeCredential, rowsOfLogin, type CredentialRow } from "../../src/oauth/credential-protocol";
import { CredentialNotSentError, OAuthTokenEndpointError } from "../../src/oauth/credential-protocol/exchange";
import { credentialGrant } from "../../src/oauth/credential-protocol/grant";
import { CredentialLeaseBusyError } from "../../src/oauth/credential-protocol/lease";
import { lastingLegacyLock } from "../../src/oauth/credential-protocol/legacy-locks";
import { credentialProviderPolicy } from "../../src/oauth/credential-protocol/provider-class";
import { credentialRecordTarget, recoverCredentialRecords } from "../../src/oauth/credential-protocol/recovery";
import { fileStamp, settledFileStamp } from "../../src/oauth/file-stamp";
import { setCredentialWaitsForTests } from "../../src/oauth/credential-protocol/timing";
import { credentialRetiredListPath, isCredentialGrantRetired, retireCredentialGrant } from "../../src/oauth/credential-protocol/retired";
import { createCredentialRecord, readCredentialRecord, type CredentialRecordNext } from "../../src/oauth/credential-protocol/wal";
import { credentialStores, CredentialStoreUnreadableError, settleAfterLogin, blockUsedTokens, startCredentialRecovery } from "../../src/oauth/credential-stores";
import { credentialGeneration, getAccountSet, getAuthRefreshIntentLockPath, getAuthStorePath, markAccountNeedsReauth, mutateStore, removeCredential, saveCredential, setAccountPaused, setUsedTokenPauses, saveAccountCredential } from "../../src/oauth/store";
import { usedTokenDigest } from "../../src/oauth/used-token-pause";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const ENV = ["HOME", "USERPROFILE", "OPENCODEX_HOME", "CODEX_HOME"] as const;
const saved = new Map<string, string | undefined>();
let tmp = "";
beforeEach(() => {
  tmp = join(tmpdir(), "ocp1-stores-" + Date.now() + "-" + Math.random().toString(16).slice(2));
  for (const key of ENV) saved.set(key, process.env[key]);
  process.env.HOME = process.env.USERPROFILE = tmp;
  process.env.OPENCODEX_HOME = join(tmp, "ocx");
  process.env.CODEX_HOME = join(tmp, "codex");
  mkdirSync(process.env.CODEX_HOME, { recursive: true });
  mkdirSync(process.env.OPENCODEX_HOME, { recursive: true });
});
afterEach(() => {
  for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  removeTreeWithRetry(tmp);
});

const CHATGPT = credentialProviderPolicy("chatgpt").issuer;
const KIMI = credentialProviderPolicy("kimi").issuer;
const next = (extra: Partial<CredentialRecordNext> = {}): CredentialRecordNext =>
  ({ refresh: "rt-b", access: "at-b", expires: 9_000, partial: false, ...extra });
const codexPath = () => join(process.env.OPENCODEX_HOME!, "codex-accounts.json");
const seedCodex = (id: string, refreshToken = "rt-a", chatgptAccountId = "org-1") =>
  saveCodexAccountCredential(id, { accessToken: "at-a", refreshToken, expiresAt: 1, chatgptAccountId });
const seedAuth = async (provider: string, extra = {}) => {
  await saveCredential(provider, { access: "at-a", refresh: "rt-a", expires: 1, accountId: "org-1", ...extra });
  return getAccountSet(provider)!.activeAccountId;
};
/** The account as an older version reads it. */
const onDisk = (provider: string) => JSON.parse(readFileSync(getAuthStorePath(), "utf8"))[provider].accounts[0];
const find = (rows: CredentialRow[], store: string, account?: string) => rows.find(row => row.store === store && (!account || row.account === account))!;

describe("reading stored logins", () => {
  test("rows of one authority come from both files with the generation each file uses", async () => {
    const id = await seedAuth("chatgpt");
    await seedAuth("kimi");
    seedCodex("pool-1");
    const rows = credentialStores().rows(CHATGPT);
    expect(rows.map(row => row.store + ":" + row.account).sort()).toEqual(["auth:" + id, "codex:pool-1"].sort());
    expect(find(rows, "auth")).toMatchObject({ provider: "chatgpt", grant: credentialGrant(CHATGPT, "rt-a"),
      loginId: getAccountSet("chatgpt")!.accounts[0]!.loginId, generation: credentialGeneration(getAccountSet("chatgpt")!.accounts[0]!.credential) });
    expect(find(rows, "codex").generation).toBe(readCodexAccountRecord("pool-1")!.generation);
    // One upstream account has one identity, whichever file holds it.
    expect(find(rows, "auth").identity).toBe(find(rows, "codex").identity!);
    expect(credentialStores().rows(KIMI).map(row => row.provider)).toEqual(["kimi"]);
  });
  for (const [name, path, issuer, store] of [
    ["auth.json", () => getAuthStorePath(), KIMI, "auth"], ["codex-accounts.json", codexPath, CHATGPT, "codex"],
  ] as const) {
    test("a damaged " + name + " is an error for its own records and never blocks another store", async () => {
      await seedAuth("kimi"); seedCodex("pool-1");
      writeFileSync(path(), "{ damaged");
      expect(() => credentialStores().rows(issuer, new Set([store]))).toThrow(CredentialStoreUnreadableError);
      expect(credentialStores().rows(issuer)).toEqual([]);
      expect(readFileSync(path(), "utf8")).toBe("{ damaged");
    });
    test("a missing " + name + " simply has no rows", () => { expect(credentialStores().rows(issuer)).toEqual([]); });
  }
  test("a damaged file never costs a record its new token", async () => {
    const id = await seedAuth("kimi");
    const row = credentialStores().rows(KIMI)[0]!;
    createCredentialRecord({ v: 1, state: "rotated", attempt: "dead", engine: "ts", epoch: 0, issuer: KIMI, baseGrant: row.grant, startedAt: 1,
      targets: [{ store: "auth", provider: "kimi", account: id, loginId: row.loginId, baseGen: row.generation }], next: next() });
    const good = readFileSync(getAuthStorePath(), "utf8");
    writeFileSync(getAuthStorePath(), "{ damaged");
    expect(await recoverCredentialRecords(credentialStores())).toMatchObject({ busy: 1, settled: 0 });
    expect(readCredentialRecord(row.grant).kind).toBe("record");
    writeFileSync(getAuthStorePath(), good);
    expect(await recoverCredentialRecords(credentialStores())).toMatchObject({ settled: 1 });
    expect(getAccountSet("kimi")!.accounts[0]!.credential.refresh).toBe("rt-b");
  });
});

test.each(["auth", "codex"] as const)("a linked file of the %s store whose target is gone for now never costs a record its new token", async store => {
  const issuer = store === "auth" ? KIMI : CHATGPT, path = store === "auth" ? getAuthStorePath() : codexPath();
  if (store === "auth") await seedAuth("kimi"); else seedCodex("pool-1");
  const vault = join(tmp, "vault"), row = find(credentialStores().rows(issuer), store);
  mkdirSync(vault);
  renameSync(path, join(vault, "store.json"));
  symlinkSync(join(vault, "store.json"), path);
  createCredentialRecord({ v: 1, state: "rotated", attempt: "dead", engine: "ts", epoch: 0, issuer, baseGrant: row.grant, startedAt: 1,
    targets: [credentialRecordTarget(row, row.grant)], next: next() });
  renameSync(vault, vault + ".away");
  expect(() => credentialStores().rows(issuer, new Set([store]))).toThrow(CredentialStoreUnreadableError);
  expect(await recoverCredentialRecords(credentialStores())).toMatchObject({ settled: 0, busy: 1 });
  renameSync(vault + ".away", vault);
  expect(await recoverCredentialRecords(credentialStores())).toMatchObject({ settled: 1 });
  expect(find(credentialStores().rows(issuer), store).refresh).toBe("rt-b");
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a folder of a linked auth.json that may not be read is no logout", async () => {
  await seedAuth("kimi");
  const vault = join(tmp, "vault");
  mkdirSync(vault);
  renameSync(getAuthStorePath(), join(vault, "auth.json"));
  symlinkSync(join(vault, "auth.json"), getAuthStorePath());
  chmodSync(vault, 0);
  try { expect(() => credentialStores().rows(KIMI, new Set(["auth"]))).toThrow(CredentialStoreUnreadableError); } finally { chmodSync(vault, 0o700); }
  expect(credentialStores().rows(KIMI)).toHaveLength(1);
});

test("a damaged second entry with the ID of a readable one still stops a refresh of its token", async () => {
  const id = await seedAuth("kimi"), file = JSON.parse(readFileSync(getAuthStorePath(), "utf8"));
  file.kimi.accounts.push({ id, credential: { access: 7, refresh: "rt-hidden", expires: 1 } });
  writeFileSync(getAuthStorePath(), JSON.stringify(file));
  const hides = (token: string) => credentialStores().hides!(KIMI, credentialGrant(KIMI, token), []);
  expect([hides("rt-hidden"), hides("rt-a")]).toEqual([true, false]);
  // Also when both have the same token, in either order.
  file.kimi.accounts[1].credential.refresh = "rt-a";
  for (const accounts of [file.kimi.accounts, file.kimi.accounts.toReversed()]) {
    writeFileSync(getAuthStorePath(), JSON.stringify({ kimi: { ...file.kimi, accounts } }));
    expect(hides("rt-a")).toBe(true);
    expect(() => credentialStores().assertReadable!(KIMI, credentialGrant(KIMI, "rt-a"))).toThrow(CredentialStoreUnreadableError);
  }
});

test("an auth.json that cannot be opened is a retryable error", () => {
  mkdirSync(getAuthStorePath());
  expect(() => credentialStores().rows(KIMI, new Set(["auth"]))).toThrow(CredentialStoreUnreadableError);
});

test("a recovery folder that cannot be read never stops the start of the server", async () => {
  await seedAuth("kimi");
  writeFileSync(join(process.env.OPENCODEX_HOME!, "credential-wal"), "");
  const warnings = spyOn(console, "warn").mockImplementation(() => {});
  try {
    startCredentialRecovery(loadConfig());
    for (const until = Date.now() + 10_000; warnings.mock.calls.length === 0 && Date.now() < until;) await Bun.sleep(10);
    expect(warnings.mock.calls.join()).toContain("interrupted login refreshes could not be read");
    // Only the refresh that needs the folder is refused, before anything is sent.
    let sent = 0;
    await expect(exchangeCredential({ policy: credentialProviderPolicy("kimi"), refreshToken: "rt-a", stores: credentialStores(), select: rows => rows,
      send: async () => { sent += 1; return next(); } })).rejects.toThrow();
    expect(sent).toBe(0);
  } finally { warnings.mockRestore(); }
});

describe("saving to auth.json", () => {
  const row = () => credentialStores().rows(KIMI)[0]!;
  test("the result replaces the tokens and keeps what the provider did not mention", async () => {
    await seedAuth("kimi", { email: "user@example.test" });
    await credentialStores().save("auth", [{ row: row(), next: next({ extra: { plan: "pro" } }) }]);
    expect(getAccountSet("kimi")!.accounts[0]!.credential).toMatchObject({ refresh: "rt-b", access: "at-b", expires: 9_000, email: "user@example.test", accountId: "org-1", plan: "pro" });
  });
  test("a changed generation or login is left alone", async () => {
    await seedAuth("kimi");
    const old = row();
    await saveCredential("kimi", { access: "at-login", refresh: "rt-login", expires: 5, accountId: "org-1" });
    await credentialStores().save("auth", [{ row: old, next: next() }]);
    expect(row()).toMatchObject({ refresh: "rt-login" });
    await credentialStores().save("auth", [{ row: { ...row(), loginId: "another" }, next: next() }]);
    expect(row()).toMatchObject({ refresh: "rt-login" });
  });
  test("only a mark that existed when the token was sent is cleared, and never by a partial result", async () => {
    const id = await seedAuth("kimi");
    await markAccountNeedsReauth("kimi", id, true);
    const marked = () => getAccountSet("kimi")!.accounts[0]!.needsReauth === true;
    await credentialStores().save("auth", [{ row: row(), next: next({ refresh: "rt-1" }) }]);
    expect(marked()).toBe(true);
    await credentialStores().save("auth", [{ row: row(), next: next({ refresh: "rt-2", access: "", expires: 0, partial: true }), clearMark: true }]);
    expect(marked()).toBe(true);
    await credentialStores().save("auth", [{ row: row(), next: next({ refresh: "rt-3" }), clearMark: true }]);
    expect(marked()).toBe(false);
  });
  test("marking works for the stored generation only", async () => {
    await seedAuth("kimi");
    expect(await credentialStores().mark({ ...row(), generation: "other" })).toBe(false);
    expect(await credentialStores().mark(row())).toBe(true);
    expect(row().needsReauth).toBe(true);
  });
});

test("a provider that answers with the stored credential ends the exchange at once", async () => {
  await saveCredential("kimi", { access: "at-same", refresh: "rt-same", expires: 7, accountId: "same" });
  const policy = credentialProviderPolicy("kimi");
  const result = await exchangeCredential({
    policy, refreshToken: "rt-same", stores: credentialStores(), select: rows => rows.filter(row => row.refresh === "rt-same"),
    send: async () => ({ access: "at-same", refresh: "rt-same", expires: 7, partial: false }), saveWaitMs: 2_000,
  });
  expect(result).toMatchObject({ kind: "exchanged", stored: true });
  expect(readCredentialRecord(credentialGrant(policy.issuer, "rt-same")).kind).toBe("absent");
});

describe("saving to codex-accounts.json", () => {
  const rows = () => credentialStores().rows(CHATGPT);
  test("several accounts change in one write, each with its own next generation", async () => {
    seedCodex("one"); seedCodex("two"); seedCodex("two");
    const before = rows();
    await credentialStores().save("codex", before.map(row => ({ row, next: next() })));
    for (const row of before) {
      expect(readCodexAccountRecord(row.account)).toMatchObject({ generation: row.generation as number + 1,
        credential: { refreshToken: "rt-b", accessToken: "at-b", expiresAt: 9_000, chatgptAccountId: "org-1" } });
    }
  });
  test("a changed or deleted account is left alone", async () => {
    seedCodex("one");
    const old = find(rows(), "codex", "one");
    seedCodex("one", "rt-login");
    await credentialStores().save("codex", [{ row: old, next: next() }]);
    expect(readCodexAccountRecord("one")!.credential!.refreshToken).toBe("rt-login");
    expect(Object.keys(peekCodexAccountRecordStore())).toEqual(["one"]);
  });
  test("a terminal mark is stored and reported", async () => {
    seedCodex("one");
    expect(await credentialStores().mark(find(rows(), "codex"))).toBe(true);
    expect(find(rows(), "codex").needsReauth).toBe(true);
    expect(readCodexAccountRecord("one")).toMatchObject({ lastCodexValidationStatus: "failed", lastCodexValidationTerminal: true });
  });
});

describe("locks for older versions", () => {
  test("every login with the token is locked, also one that is not proven to be the same account", async () => {
    const first = await seedAuth("xai", { accountId: undefined });
    const second = await seedAuth("grok-legacy-oauth", { accountId: "org-2" });
    const policy = credentialProviderPolicy("xai");
    let held: boolean[] = [];
    const paths = [getAuthRefreshIntentLockPath("xai", first), getAuthRefreshIntentLockPath("grok-legacy-oauth", second)];
    await exchangeCredential({ policy, refreshToken: "rt-a", stores: credentialStores(), select: rows => rows.filter(row => row.provider === "xai"),
      send: async () => { held = paths.map(path => existsSync(path)); return next(); } });
    expect(held).toEqual([true, true]);
    // The first login has the new token. The second one still has the used one.
    expect([onDisk("xai").paused, onDisk("grok-legacy-oauth").paused]).toEqual([undefined, true]);
    expect(paths.map(path => existsSync(path))).toEqual([false, false]);
  });
  const lost = (provider: string) => exchangeCredential({ policy: credentialProviderPolicy(provider), refreshToken: "rt-a", stores: credentialStores(),
    select: rows => rows.filter(row => row.provider === provider), send: async () => { throw new Error("connection lost"); } }).catch(() => undefined);
  const locks = () => readdirSync(process.env.OPENCODEX_HOME!).filter(name => /^(auth\.refresh\.|codex-refresh-).*\.lock$/.test(name));
  test("an unknown outcome pauses the account for older versions only, until it holds another token", async () => {
    await seedAuth("kimi");
    await lost("kimi");
    expect(onDisk("kimi")).toMatchObject({ paused: true, needsReauth: true, pauseDetails: { reason: "account_permission_denied" } });
    expect(locks()).toEqual([]);
    const seen = getAccountSet("kimi")!.accounts[0]!;
    expect([seen.paused, seen.pauseDetails, seen.pauseRevision, seen.needsReauth]).toEqual([undefined, undefined, undefined, undefined]);
    // Another write of the file keeps it, a new login does not.
    await seedAuth("xai");
    expect(onDisk("kimi").paused).toBe(true);
    await saveCredential("kimi", { access: "at-n", refresh: "rt-n", expires: Date.now() + 3_600_000, accountId: "org-1" });
    expect([onDisk("kimi").paused, onDisk("kimi").needsReauth, onDisk("kimi").pauseRevision]).toEqual([undefined, undefined, undefined]);
  });
  test("a blocked account that gets another token with an unknown outcome stays blocked", async () => {
    const digest = (token: string) => "ocx-used-token:" + usedTokenDigest(token);
    for (const token of ["rt-a", "rt-b", "rt-c"]) retireCredentialGrant(credentialGrant(KIMI, token), null);
    const login = (refresh: string) => ({ access: "at", refresh, expires: 1, accountId: "org-1" });
    await saveCredential("kimi", login("rt-a"));
    expect(onDisk("kimi").pauseRevision).toStartWith(digest("rt-a"));
    await saveCredential("kimi", login("rt-b"));
    expect(onDisk("kimi")).toMatchObject({ paused: true, needsReauth: true, credential: { refresh: "rt-b" } });
    expect(onDisk("kimi").pauseRevision).toStartWith(digest("rt-b"));
    await saveAccountCredential("kimi", getAccountSet("kimi")!.activeAccountId, login("rt-c"));
    expect(onDisk("kimi").pauseRevision).toStartWith(digest("rt-c"));
    await saveCredential("kimi", login("rt-free"));
    expect(onDisk("kimi").paused).toBeUndefined();
  });
  test("a pause of the user and a real request for a login stay what they are", async () => {
    const id = await seedAuth("kimi");
    await setAccountPaused("kimi", id, true);
    const { pauseRevision } = getAccountSet("kimi")!.accounts[0]!;
    await lost("kimi");
    expect(getAccountSet("kimi")!.accounts[0]).toMatchObject({ paused: true, pauseRevision });
    expect(onDisk("kimi")).toMatchObject({ paused: true, needsReauth: true });
    expect(onDisk("kimi").pauseDetails).toBeUndefined();
    await setAccountPaused("kimi", id, false);
    expect(onDisk("kimi").paused).toBe(true);
    expect(getAccountSet("kimi")!.accounts[0]!.paused).toBeUndefined();
    await markAccountNeedsReauth("kimi", id, true);
    expect(getAccountSet("kimi")!.accounts[0]!.needsReauth).toBe(true);
  });
  test("a request that was refused or never sent blocks nothing", async () => {
    await seedAuth("kimi"); seedCodex("pool-1");
    for (const error of [new CredentialNotSentError("offline"), new OAuthTokenEndpointError(429, undefined, "later")]) for (const provider of ["kimi", "chatgpt"]) {
      await exchangeCredential({ policy: credentialProviderPolicy(provider), refreshToken: "rt-a", stores: credentialStores(), select: rows => rows,
        send: async () => { throw error; } }).catch(() => undefined);
      expect([onDisk("kimi").paused, locks()]).toEqual([undefined, []]);
    }
  });
  test("the start blocks used tokens of older records and frees what no longer needs it", async () => {
    await seedAuth("kimi"); seedCodex("pool-1");
    retireCredentialGrant(credentialGrant(KIMI, "rt-a"), null);
    retireCredentialGrant(credentialGrant(CHATGPT, "rt-a"), null);
    await blockUsedTokens();
    expect(onDisk("kimi").paused).toBe(true);
    expect(locks()).toHaveLength(1);
    expect(lastingLegacyLock(join(process.env.OPENCODEX_HOME!, locks()[0]!))).toBe(credentialGrant(CHATGPT, "rt-a"));
    seedCodex("pool-1", "rt-n");
    await settleAfterLogin("chatgpt");
    expect(locks()).toEqual([]);
  });
  test("the pause waits for a busy file while the lock stays", async () => {
    const id = await seedAuth("kimi");
    const busy = join(tmp, "ocx", "auth.store.lock"), path = getAuthRefreshIntentLockPath("kimi", id);
    const pending = exchangeCredential({ policy: credentialProviderPolicy("kimi"), refreshToken: "rt-a", stores: credentialStores(), select: rows => rows,
      saveWaitMs: 50, send: async () => {
        writeFileSync(busy, JSON.stringify({ version: 1, ownerId: "other", pid: 1, createdAt: Date.now() }) + "\n");
        throw new Error("connection lost");
      } }).catch(() => "failed");
    expect(await pending).toBe("failed");
    expect([existsSync(path), onDisk("kimi").paused]).toEqual([true, undefined]);
    unlinkSync(busy);
    for (const until = Date.now() + 10_000; existsSync(path) && Date.now() < until;) await Bun.sleep(20);
    expect([existsSync(path), onDisk("kimi").paused]).toEqual([false, true]);
  });
  test("a token of the vendor CLI with an unknown outcome also ends the stored one behind it", async () => {
    await seedAuth("kiro");
    await exchangeCredential({ policy: credentialProviderPolicy("kiro"), refreshToken: "rt-cli", stores: credentialStores(), select: rows => rows,
      send: async () => { throw new Error("connection lost"); } }).catch(() => undefined);
    expect(isCredentialGrantRetired(credentialGrant(credentialProviderPolicy("kiro").issuer, "rt-a"))).toBe(true);
    expect(onDisk("kiro").paused).toBe(true);
  });
  test("the lock stays while the stored token behind it cannot be ended", async () => {
    const id = await seedAuth("kiro"), path = getAuthRefreshIntentLockPath("kiro", id);
    const issuer = credentialProviderPolicy("kiro").issuer;
    retireCredentialGrant("0".repeat(64), null);
    const list = new Database(credentialRetiredListPath());
    // Lets the list be read, but not written.
    list.exec("BEGIN IMMEDIATE");
    await exchangeCredential({ policy: credentialProviderPolicy("kiro"), refreshToken: "rt-cli", stores: credentialStores(), select: rows => rows,
      saveWaitMs: 50, send: async () => { throw new Error("connection lost"); } }).catch(() => undefined);
    expect([existsSync(path), isCredentialGrantRetired(credentialGrant(issuer, "rt-a"))]).toEqual([true, false]);
    list.exec("ROLLBACK"); list.close();
    for (const until = Date.now() + 20_000; existsSync(path) && Date.now() < until;) await Bun.sleep(20);
    expect([existsSync(path), isCredentialGrantRetired(credentialGrant(issuer, "rt-a")), onDisk("kiro").paused]).toEqual([false, true, true]);
  }, 60_000);
  test("a crash before the stored token was ended does not make it usable", async () => {
    const id = await seedAuth("kiro"), issuer = credentialProviderPolicy("kiro").issuer;
    const row = credentialStores().rows(issuer)[0]!;
    createCredentialRecord({ v: 1, state: "dispatched", attempt: "dead", engine: "ts", epoch: 0, issuer, baseGrant: credentialGrant(issuer, "rt-cli"), startedAt: 1,
      targets: [{ store: "auth", provider: "kiro", account: id, loginId: row.loginId, baseGen: row.generation, heldGrant: row.grant }], next: null });
    let sent = 0;
    const result = await exchangeCredential({ policy: credentialProviderPolicy("kiro"), refreshToken: "rt-a", stores: credentialStores(), select: rows => rows,
      send: async () => { sent += 1; return next(); } });
    expect([result.kind, sent, onDisk("kiro").paused]).toEqual(["held", 0, true]);
  });
  test("a changed account between the CLI exchange and its recovery is still found behind the CLI's token", async () => {
    const id = await seedAuth("kiro"), issuer = credentialProviderPolicy("kiro").issuer;
    const row = credentialStores().rows(issuer)[0]!;
    const cli = credentialGrant(issuer, "rt-cli");
    const seed = (state: "dispatched" | "rotated") => createCredentialRecord({ v: 1, state, attempt: state, engine: "ts", epoch: 0, issuer, baseGrant: cli, startedAt: 1,
      targets: [{ store: "auth", provider: "kiro", account: id, loginId: row.loginId, baseGen: row.generation, heldGrant: row.grant }], next: state === "rotated" ? next() : null });
    // Same login and refresh token, but another access token, so its generation is a new one.
    const store = JSON.parse(readFileSync(getAuthStorePath(), "utf8"));
    store.kiro.accounts[0].credential.access = "at-other";
    writeFileSync(getAuthStorePath(), JSON.stringify(store));
    expect(credentialStores().rows(issuer)[0]!.generation).not.toBe(row.generation);
    seed("rotated");
    expect(await recoverCredentialRecords(credentialStores())).toMatchObject({ settled: 1 });
    expect(getAccountSet("kiro")!.accounts[0]!.credential.refresh).toBe("rt-b");
    writeFileSync(getAuthStorePath(), JSON.stringify(store));
    seed("dispatched");
    await recoverCredentialRecords(credentialStores());
    await blockUsedTokens();
    expect([isCredentialGrantRetired(row.grant), onDisk("kiro").paused]).toEqual([true, true]);
  });
  test("the result of a CLI token also reaches the same account that holds that token itself", async () => {
    await seedAuth("xai");
    await seedAuth("grok-legacy-oauth", { refresh: "rt-cli" });
    const issuer = credentialProviderPolicy("xai").issuer, sent = credentialGrant(issuer, "rt-cli");
    await exchangeCredential({ policy: credentialProviderPolicy("xai"), refreshToken: "rt-cli", stores: credentialStores(),
      select: rows => rowsOfLogin(rows, rows.find(row => row.provider === "xai")!, sent), send: async () => next() });
    expect(["xai", "grok-legacy-oauth"].map(provider => getAccountSet(provider)!.accounts[0]!.credential.refresh)).toEqual(["rt-b", "rt-b"]);
  });
  test("the same account of another provider with this authority gets the token too when it signs in during the refresh", async () => {
    await seedAuth("xai");
    await exchangeCredential({ policy: credentialProviderPolicy("xai"), refreshToken: "rt-a", stores: credentialStores(),
      select: rows => rows.filter(row => row.provider === "xai"), send: async () => { await seedAuth("grok-legacy-oauth"); return next(); } });
    // Both have the same account id, because it is derived from the user.
    expect(getAccountSet("grok-legacy-oauth")!.activeAccountId).toBe(getAccountSet("xai")!.activeAccountId);
    expect(["xai", "grok-legacy-oauth"].map(provider => getAccountSet(provider)!.accounts[0]!.credential.refresh)).toEqual(["rt-b", "rt-b"]);
  });
  test("a file with a byte order mark is read like any other", async () => {
    await seedAuth("kimi");
    writeFileSync(getAuthStorePath(), "\uFEFF" + readFileSync(getAuthStorePath(), "utf8"));
    expect(credentialStores().rows(KIMI, new Set(["auth"] as const)).map(row => row.refresh)).toEqual(["rt-a"]);
  });
  test("a Codex file that cannot be read stops no block of another login and frees no used token", async () => {
    await seedAuth("kimi"); seedCodex("pool-1", "rt-c");
    for (const [issuer, token] of [[KIMI, "rt-a"], [CHATGPT, "rt-c"]] as const) retireCredentialGrant(credentialGrant(issuer, token), null);
    await blockUsedTokens();
    const lock = codexTokenLockPath("rt-c");
    expect([onDisk("kimi").paused, existsSync(lock)]).toEqual([true, true]);
    await seedAuth("xai", { refresh: "rt-x" });
    retireCredentialGrant(credentialGrant(credentialProviderPolicy("xai").issuer, "rt-x"), null);
    for (const path of [join(process.env.CODEX_HOME!, "auth.json"), codexPath()]) {
      writeFileSync(path, '{"tokens": {"acc');
      await blockUsedTokens();
      expect([onDisk("xai").paused, existsSync(lock)]).toEqual([true, true]);
    }
  });
  test("nothing is sent while a file that can hold the token cannot be read", async () => {
    await seedAuth("chatgpt"); seedCodex("pool-1");
    const good = readFileSync(codexPath(), "utf8");
    let sent = 0;
    const run = () => exchangeCredential({ policy: credentialProviderPolicy("chatgpt"), refreshToken: "rt-a", stores: credentialStores(),
      select: rows => rows, send: async () => { sent += 1; return next(); } });
    writeFileSync(codexPath(), "{ damaged");
    await expect(run()).rejects.toBeInstanceOf(CredentialStoreUnreadableError);
    expect([sent, readCredentialRecord(credentialGrant(CHATGPT, "rt-a")).kind]).toEqual([0, "absent"]);
    writeFileSync(codexPath(), good);
    await run();
    expect([sent, readCodexAccountRecord("pool-1")!.credential!.refreshToken]).toEqual([1, "rt-b"]);
  });
  test("one directory for OpenCodex and Codex holds Codex's login, and a damaged file there is still an error", () => {
    process.env.CODEX_HOME = process.env.OPENCODEX_HOME;
    writeFileSync(getAuthStorePath(), JSON.stringify({ tokens: { access_token: "at-a", refresh_token: "rt-a", account_id: "org-1" } }));
    const every = new Set(["auth", "codex", "native"] as const);
    expect(credentialStores().rows(CHATGPT, every).map(row => [row.store, row.refresh])).toEqual([["native", "rt-a"]]);
    writeFileSync(getAuthStorePath(), "{ damaged");
    expect(() => credentialStores().rows(CHATGPT, every)).toThrow(CredentialStoreUnreadableError);
  });
  test("the stamp of the native login changes also when its old content comes back", async () => {
    const path = join(process.env.CODEX_HOME!, "auth.json"), stamp = () => credentialStores().ownerStamp!();
    expect(stamp()).toBeUndefined();
    const write = (token: string) => writeFileSync(path, JSON.stringify({ tokens: { access_token: "", refresh_token: token, account_id: "org-1" } }));
    write("rt-a");
    const before = stamp();
    credentialStores().rows(CHATGPT);
    expect(stamp()).toBe(before);
    await Bun.sleep(20);
    write("rt-b"); write("rt-a");
    expect(stamp()).not.toBe(before);
  });
  test("the stamp also shows a login that came and went on a filesystem with coarse times", async () => {
    const path = join(process.env.CODEX_HOME!, "auth.json");
    const write = (token: string) => writeFileSync(path, JSON.stringify({ tokens: { access_token: "", refresh_token: token, account_id: "org-1" } }));
    // Every time on this filesystem is a multiple of half a second.
    const round = (ns: bigint) => ns - ns % 500_000_000n;
    const cameAndWent = () => { write("rt-b"); write("rt-a"); };
    // The control: a stamp taken at once can miss it.
    let missed = false;
    for (let attempt = 0; attempt < 20 && !missed; attempt += 1) {
      write("rt-a");
      const early = fileStamp(path, round);
      cameAndWent();
      missed = fileStamp(path, round) === early;
    }
    expect(missed).toBe(true);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      write("rt-a");
      const settled = await settledFileStamp(path, { round });
      expect(fileStamp(path, round)).toBe(settled);
      cameAndWent();
      expect(fileStamp(path, round)).not.toBe(settled);
    }
    expect(readdirSync(process.env.CODEX_HOME!)).toEqual(["auth.json"]);
    // A time in the far future is never reached by a later write.
    const future = new Date(Date.now() + 86_400_000);
    utimesSync(path, future, future);
    expect(await settledFileStamp(path, { round })).toBe(fileStamp(path, round));
    unlinkSync(path);
    expect(await settledFileStamp(path)).toBeUndefined();
  });
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("the stamp needs no clock when that of the filesystem cannot be read", async () => {
    const elsewhere = join(tmp, "elsewhere"), file = join(elsewhere, "auth.json"), path = join(process.env.CODEX_HOME!, "auth.json");
    const round = (ns: bigint) => ns - ns % 2_000_000_000n;
    mkdirSync(elsewhere);
    writeFileSync(file, "a"); symlinkSync(file, path);
    chmodSync(elsewhere, 0o500);
    // The link has its own time, in a directory whose clock can be read. Only that of the file matters here.
    await Bun.sleep(2_100);
    try {
      writeFileSync(file, "a");
      // The clock of this computer is far ahead of the filesystem's.
      setSystemTime(new Date(Date.now() + 3_600_000));
      const settled = await settledFileStamp(path, { round });
      writeFileSync(file, "b"); writeFileSync(file, "a");
      expect(fileStamp(path, round)).not.toBe(settled);
    } finally { setSystemTime(); chmodSync(elsewhere, 0o700); }
  });
  test("a login that gets the token after the locks were chosen is locked before the send", async () => {
    await seedAuth("xai");
    const stores = credentialStores(), issuer = credentialProviderPolicy("xai").issuer;
    let sent = 0;
    const lockLegacy: typeof stores.lockLegacy = async (...args) => {
      const locks = await stores.lockLegacy!(...args);
      return { ...locks, prepare: async () => {
        await locks.prepare();
        if (!getAccountSet("grok-legacy-oauth")) await seedAuth("grok-legacy-oauth", { accountId: "org-2" });
      } };
    };
    const run = () => exchangeCredential({ policy: credentialProviderPolicy("xai"), refreshToken: "rt-a", stores: { ...stores, lockLegacy },
      select: rows => rows.filter(row => row.provider === "xai"), send: async () => {
        sent += 1;
        expect(existsSync(getAuthRefreshIntentLockPath("grok-legacy-oauth", getAccountSet("grok-legacy-oauth")!.activeAccountId))).toBe(true);
        return next();
      } });
    expect([(await run()).kind, sent, readCredentialRecord(credentialGrant(issuer, "rt-a")).kind]).toEqual(["changed", 0, "absent"]);
    expect([(await run()).kind, sent]).toEqual(["exchanged", 1]);
  });
  test("a login that gets the token right before its record is found before the send", async () => {
    await seedAuth("xai");
    const stores = credentialStores(), issuer = credentialProviderPolicy("xai").issuer;
    let sent = 0;
    const rowsAfterWrites: typeof stores.rowsAfterWrites = async (...args) => {
      await seedAuth("grok-legacy-oauth", { accountId: "org-2" });
      return await stores.rowsAfterWrites!(...args);
    };
    const result = await exchangeCredential({ policy: credentialProviderPolicy("xai"), refreshToken: "rt-a", stores: { ...stores, rowsAfterWrites },
      select: rows => rows.filter(row => row.provider === "xai"), send: async () => { sent += 1; return next(); } });
    expect([result.kind, sent, readCredentialRecord(credentialGrant(issuer, "rt-a")).kind]).toEqual(["changed", 0, "absent"]);
    // Nothing was sent, so nothing stays blocked.
    expect([onDisk("xai").paused, onDisk("grok-legacy-oauth").paused]).toEqual([undefined, undefined]);
  });
  test("a login write that is under way ends before the token leaves", async () => {
    await seedAuth("xai");
    const busy = join(tmp, "ocx", "auth.store.lock");
    writeFileSync(busy, JSON.stringify({ version: 1, ownerId: "other", pid: 1, createdAt: Date.now() }) + "\n");
    let sent = 0;
    const pending = exchangeCredential({ policy: credentialProviderPolicy("xai"), refreshToken: "rt-a", stores: credentialStores(), select: rows => rows,
      send: async () => { sent += 1; return next(); } });
    await Bun.sleep(300);
    expect(sent).toBe(0);
    unlinkSync(busy);
    expect([(await pending).kind, sent]).toEqual(["exchanged", 1]);
  });
  test("a login that brings the token while it is on its way is blocked for older versions at once", async () => {
    await seedAuth("xai");
    let during: unknown;
    const run = (send: () => Promise<CredentialRecordNext>) => exchangeCredential({ policy: credentialProviderPolicy("xai"), refreshToken: "rt-a",
      stores: credentialStores(), select: rows => rows.filter(row => row.provider === "xai"), send });
    const login = async () => {
      await seedAuth("grok-legacy-oauth", { accountId: "org-2" });
      during = [onDisk("grok-legacy-oauth").paused, getAccountSet("grok-legacy-oauth")!.accounts[0]!.paused];
    };
    await run(async () => { await login(); throw new CredentialNotSentError("offline"); }).catch(() => undefined);
    // This version sees no pause, and the block ends when the token turns out to be unused.
    expect([during, onDisk("grok-legacy-oauth").paused]).toEqual([[true, undefined], undefined]);
    await removeCredential("grok-legacy-oauth");
    await run(async () => { await login(); return next(); });
    expect([during, onDisk("xai").paused, onDisk("grok-legacy-oauth").paused]).toEqual([[true, undefined], undefined, true]);
  });
  test("a damaged entry that still holds a refresh token never costs its new token", async () => {
    await seedAuth("kimi"); await seedAuth("xai"); seedCodex("pool-1");
    for (const [path, issuer, store, provider, damage] of [
      [getAuthStorePath(), KIMI, "auth", "kimi", (file: any) => { file.kimi.accounts[0].credential.expires = "soon"; }],
      [codexPath(), CHATGPT, "codex", "chatgpt", (file: any) => { delete file["pool-1"].credential.chatgptAccountId; }],
    ] as const) {
      const row = credentialStores().rows(issuer)[0]!;
      createCredentialRecord({ v: 1, state: "rotated", attempt: "dead", engine: "ts", epoch: 0, issuer, baseGrant: row.grant, startedAt: 1,
        targets: [{ store, provider, account: row.account, loginId: row.loginId, baseGen: row.generation }], next: next() });
      const good = readFileSync(path, "utf8"), file = JSON.parse(good);
      damage(file);
      writeFileSync(path, JSON.stringify(file));
      const target = { store, provider, account: row.account, baseGen: row.generation };
      expect(credentialStores().hides!(issuer, credentialGrant(issuer, "rt-other"), [target])).toBe(true);
      expect(() => credentialStores().assertReadable!(issuer, row.grant)).toThrow(CredentialStoreUnreadableError);
      expect(() => credentialStores().assertReadable!(issuer, credentialGrant(issuer, "rt-other"))).not.toThrow();
      expect(await recoverCredentialRecords(credentialStores())).toMatchObject({ held: 1, settled: 0 });
      expect(readCredentialRecord(row.grant)).toMatchObject({ kind: "record", record: { state: "rotated", next: { refresh: "rt-b" } } });
      // Other authorities in the same file go on.
      expect(credentialStores().rows(credentialProviderPolicy("xai").issuer, new Set(["auth", "codex"]))).toHaveLength(1);
      writeFileSync(path, good);
      expect(await recoverCredentialRecords(credentialStores())).toMatchObject({ settled: 1 });
      expect(credentialStores().rows(issuer)[0]!.refresh).toBe("rt-b");
    }
  });
  test("a damaged Claude entry never costs its unchecked new token", async () => {
    const issuer = credentialProviderPolicy("anthropic").issuer;
    await seedAuth("anthropic", { accountId: "user-1" }); await seedAuth("kimi");
    const row = credentialStores().rows(issuer)[0]!;
    createCredentialRecord({ v: 1, state: "rotated", attempt: "dead", engine: "ts", epoch: 0, issuer, baseGrant: row.grant, startedAt: 1,
      targets: [{ store: "auth", provider: "anthropic", account: row.account, loginId: row.loginId, baseGen: row.generation }],
      next: next({ access: "", expires: 0, partial: true, unverified: true }) });
    const file = JSON.parse(readFileSync(getAuthStorePath(), "utf8"));
    file.anthropic.accounts[0].credential.expires = "soon";
    writeFileSync(getAuthStorePath(), JSON.stringify(file));
    expect(await recoverCredentialRecords(credentialStores())).toMatchObject({ held: 1, settled: 0 });
    expect(readCredentialRecord(row.grant)).toMatchObject({ kind: "record", record: { state: "rotated", next: { refresh: "rt-b", unverified: true } } });
  });
  test("a damaged mark of a logout or a link does not make a login disappear", () => {
    for (const damage of [{ deletedAt: "yesterday" }, { deletedAt: null }, { credential: { sourceAuthPath: "/x" } }, { credential: { sourceSubject: "s" } }]) {
      rmSync(codexPath(), { force: true });
      seedCodex("pool-1");
      const file = JSON.parse(readFileSync(codexPath(), "utf8")), entry = file["pool-1"];
      file["pool-1"] = { ...entry, ...damage, credential: { ...entry.credential, ...damage.credential } };
      writeFileSync(codexPath(), JSON.stringify(file));
      expect(() => credentialStores().assertReadable!(CHATGPT, credentialGrant(CHATGPT, "rt-a"))).toThrow(CredentialStoreUnreadableError);
    }
    writeFileSync(getAuthStorePath(), JSON.stringify({ kimi: { activeAccountId: "a", accounts: { a: { id: "a", credential: { refresh: "rt-a" } } } }, xai: { access: "a", refresh: "r", expires: 1 } }));
    expect(credentialStores().hides!(KIMI, credentialGrant(KIMI, "rt-other"), [{ store: "auth", provider: "kimi", account: "a", baseGen: "g" }])).toBe(true);
  });
  test("an account that this version cannot read does not stop the refresh of the others, and gets the result later", async () => {
    seedCodex("pool-1"); seedCodex("pool-2");
    const file = JSON.parse(readFileSync(codexPath(), "utf8")), alias = file["pool-2"], grant = credentialGrant(CHATGPT, "rt-a");
    const write = (entry: unknown) => writeFileSync(codexPath(), JSON.stringify({ ...JSON.parse(readFileSync(codexPath(), "utf8")), "pool-2": entry }));
    const exchange = (refreshToken: string, refresh: string) => exchangeCredential({ policy: credentialProviderPolicy("chatgpt"), refreshToken, stores: credentialStores(), select: rows => rows.filter(row => row.refresh === refreshToken),
      send: async () => { if (refreshToken === "rt-a") write({ generation: 1, credential: { future: true } }); return { ...next(), refresh }; } });
    expect(await exchange("rt-a", "rt-b")).toMatchObject({ kind: "exchanged", stored: true });
    expect(JSON.parse(readFileSync(codexPath(), "utf8"))["pool-1"].credential.refreshToken).toBe("rt-b");
    expect(readCredentialRecord(grant)).toMatchObject({ kind: "record", record: { state: "rotated" } });
    // The readable account goes on, and the other one follows the used tokens to the current one.
    expect(await exchange("rt-b", "rt-c")).toMatchObject({ kind: "exchanged", stored: true });
    write(alias);
    await recoverCredentialRecords(credentialStores());
    expect(JSON.parse(readFileSync(codexPath(), "utf8"))["pool-2"].credential.refreshToken).toBe("rt-c");
    expect(readCredentialRecord(grant).kind).toBe("absent");
  });
  test("a pool login that gets the token during or after its use is blocked for older versions before it is stored", async () => {
    await seedAuth("chatgpt");
    const path = codexTokenLockPath("rt-a"), used = credentialGrant(CHATGPT, "rt-a");
    let during: unknown;
    await exchangeCredential({ policy: credentialProviderPolicy("chatgpt"), refreshToken: "rt-a", stores: credentialStores(), select: rows => rows.filter(row => row.store === "auth"),
      send: async () => { during = lastingLegacyLock(path); seedCodex("late", "rt-a", "org-2"); return next(); } });
    // Another account holds the used token now, so its lock stays.
    expect([during, lastingLegacyLock(path)]).toEqual([used, used]);
    seedCodex("late", "rt-login", "org-2");
    await settleAfterLogin("chatgpt");
    expect(existsSync(path)).toBe(false);
    seedCodex("later", "rt-a", "org-2");
    expect(lastingLegacyLock(path)).toBe(used);
  });
  test("a pool login with a used token is refused while the recovery of that token runs beside a lock left behind", async () => {
    const id = await seedAuth("chatgpt");
    const used = credentialGrant(CHATGPT, "rt-a"), path = codexTokenLockPath("rt-a"), row = find(credentialStores().rows(CHATGPT), "auth", id);
    createCredentialRecord({ v: 1, state: "rotated", attempt: "dead", engine: "ts", epoch: 0, issuer: CHATGPT, baseGrant: used, startedAt: 1,
      targets: [{ store: "auth", provider: "chatgpt", account: id, loginId: row.loginId, baseGen: row.generation }], next: next() });
    const old = Date.now() - 120_000;
    writeFileSync(path, JSON.stringify({ version: 1, ownerId: "dead", pid: 1, createdAt: old, acquiredAt: old, kept: 0, grant: used }) + "\n");
    utimesSync(path, new Date(old), new Date(old));
    const real = credentialStores();
    let during: unknown, tried = false;
    // The refresh of the new token finishes the record of the used one first.
    const stores = { ...real, save: async (...args: Parameters<typeof real.save>) => {
      if (!tried) try { tried = true; seedCodex("late", "rt-a", "org-2"); } catch (error) { during = error; }
      return await real.save(...args);
    } };
    await exchangeCredential({ policy: credentialProviderPolicy("chatgpt"), refreshToken: "rt-b", stores, select: rows => rows.filter(entry => entry.refresh === "rt-b"), send: async () => next({ refresh: "rt-c" }) });
    expect(during).toBeInstanceOf(CredentialLeaseBusyError);
    expect(readCodexAccountRecord("late")).toBeNull();
    seedCodex("late", "rt-a", "org-2");
    expect(lastingLegacyLock(path)).toBe(used);
  });
  test("the lock of a ChatGPT token goes when no pool account has it", async () => {
    await seedAuth("chatgpt");
    await exchangeCredential({ policy: credentialProviderPolicy("chatgpt"), refreshToken: "rt-a", stores: credentialStores(), select: rows => rows, send: async () => next() });
    expect(locks()).toEqual([]);
  });
  test("a suspended writer whose lock was taken over does not publish its old copy", async () => {
    await seedAuth("xai");
    const reached = Promise.withResolvers<void>(), goOn = Promise.withResolvers<void>();
    const writer = mutateStore(async store => {
      store["grok-legacy-oauth"] = { activeAccountId: "late", accounts: [{ id: "late", credential: { access: "", refresh: "rt-a", expires: 1 } }] };
      reached.resolve();
      await goOn.promise;
    }).then(() => "written", (error: unknown) => error);
    await reached.promise;
    let sent = 0;
    setSystemTime(new Date(Date.now() + 60_000));
    try {
      await exchangeCredential({ policy: credentialProviderPolicy("xai"), refreshToken: "rt-a", stores: credentialStores(), select: rows => rows, saveWaitMs: 50,
        send: async () => { sent += 1; goOn.resolve(); await writer; return next(); } });
    } finally { setSystemTime(); }
    expect(await writer).toMatchObject({ code: "oauth_mutation_busy" });
    expect([sent, Object.keys(JSON.parse(readFileSync(getAuthStorePath(), "utf8")))]).toEqual([1, ["xai"]]);
  });
  test("the lock of an older writer that still runs is not taken over", async () => {
    await seedAuth("xai");
    const older = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "ignore", "ignore"] });
    const lock = join(tmp, "ocx", "auth.store.lock"), old = new Date(Date.now() - 600_000);
    writeFileSync(lock, JSON.stringify({ version: 1, ownerId: "older", pid: older.pid, createdAt: old.getTime() }) + "\n");
    utimesSync(lock, old, old);
    const write = () => mutateStore(() => "written", [], { lock: { waitTimeoutMs: 200 } });
    try { await expect(write()).rejects.toThrow("Timed out"); expect(existsSync(lock)).toBe(true); }
    finally { older.kill("SIGKILL"); await older.exited; }
    expect(await write()).toBe("written");
  });
  test("a damaged entry of a deleted or linked Codex account, or without a token, holds nothing up", () => {
    seedCodex("pool-1");
    const file = JSON.parse(readFileSync(codexPath(), "utf8"));
    const damaged = { accessToken: "at", refreshToken: "rt-x" };
    Object.assign(file, { gone: { generation: "x", deletedAt: 5, credential: damaged }, linked: { generation: "x", credential: { ...damaged, sourceAuthPath: "/x", sourceSubject: "s" } }, empty: { generation: "x" } });
    writeFileSync(codexPath(), JSON.stringify(file));
    expect(credentialStores().rows(CHATGPT, new Set(["codex"])).map(row => row.account)).toEqual(["pool-1"]);
  });
  test("locks taken while the list of used tokens cannot be read are given back once it can", async () => {
    await seedAuth("kimi");
    const rows = credentialStores().rows(KIMI), list = credentialRetiredListPath();
    const lock = () => credentialStores().lockLegacy!(KIMI, rows, rows[0]!.grant, { waitMs: 0 });
    const locks = () => readdirSync(process.env.OPENCODEX_HOME!).filter(name => /^auth\.refresh\..*\.lock$/.test(name));
    setCredentialWaitsForTests({ saveWaitMs: 50 });
    try {
      writeFileSync(list, "not a database, ".repeat(64));
      await expect(lock()).rejects.toThrow("used refresh tokens");
      rmSync(list);
      for (const deadline = Date.now() + 5_000; locks().length > 0 && Date.now() < deadline;) await Bun.sleep(25);
      expect(locks()).toEqual([]);
      await (await lock()).release();
    } finally { setCredentialWaitsForTests(null); }
  });
  test("a pause that was stored right before a crash is lifted by the next start", async () => {
    const id = await seedAuth("kimi");
    await setUsedTokenPauses([{ provider: "kimi", accountId: id, generation: String(credentialStores().rows(KIMI)[0]!.generation), paused: true }]);
    expect(onDisk("kimi").paused).toBe(true);
    await blockUsedTokens();
    expect([onDisk("kimi").paused, onDisk("kimi").needsReauth]).toEqual([undefined, undefined]);
  });
  test("a missing lock of a used Codex token is made again, however long it cannot be written", async () => {
    seedCodex("pool-1");
    retireCredentialGrant(credentialGrant(CHATGPT, "rt-a"), null);
    await blockUsedTokens();
    const path = join(process.env.OPENCODEX_HOME!, locks()[0]!);
    unlinkSync(path);
    mkdirSync(path);
    setCredentialWaitsForTests({ saveWaitMs: 50 });
    try {
      await blockUsedTokens();
      expect(lastingLegacyLock(path)).toBeUndefined();
      rmdirSync(path);
      for (const until = Date.now() + 10_000; lastingLegacyLock(path) === undefined && Date.now() < until;) await Bun.sleep(20);
      expect(lastingLegacyLock(path)).toBe(credentialGrant(CHATGPT, "rt-a"));
    } finally { setCredentialWaitsForTests(null); }
  });
});
