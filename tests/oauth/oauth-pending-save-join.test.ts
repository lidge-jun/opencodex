import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getValidAccessToken, getValidAccessTokenSnapshot, forceRefreshOAuthAccessSnapshot } from "../../src/oauth";
import { bindAnthropicIdentity } from "../../src/oauth/anthropic-identity";
import { setCredentialWaitsForTests } from "../../src/oauth/credential-protocol/timing";
import { acquireCredentialLease } from "../../src/oauth/credential-protocol/lease";
import { credentialGrant } from "../../src/oauth/credential-protocol/grant";
import { credentialProviderPolicy } from "../../src/oauth/credential-protocol/provider-class";
import { createCredentialRecord } from "../../src/oauth/credential-protocol/wal";
import { credentialGeneration, getAccountSet, getAuthStoreLockPath, getAuthStorePath, saveAccountCredential, saveCredential } from "../../src/oauth/store";
import { startFakeIdp, type FakeIdp } from "../helpers/fake-idp";
import { removeTreeAfterBackgroundWork, removeTreeWithRetry } from "../helpers/remove-tree";

const ENV = ["HOME", "USERPROFILE", "OPENCODEX_HOME", "KIMI_CODE_OAUTH_HOST", "KIMI_OAUTH_HOST", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"] as const;
const saved = new Map<string, string | undefined>();
let root = "";
let idp: FakeIdp | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocp1-join-"));
  for (const key of ENV) { saved.set(key, process.env[key]); delete process.env[key]; }
  process.env.HOME = process.env.USERPROFILE = root;
  process.env.OPENCODEX_HOME = join(root, "ocx");
  mkdirSync(process.env.OPENCODEX_HOME, { mode: 0o700 });
});
afterEach(async () => {
  setSystemTime();
  setCredentialWaitsForTests(null);
  await idp?.close();
  for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  await removeTreeAfterBackgroundWork(root);
});

/** One refresh whose save is late, because somebody else holds the file. */
async function refreshWithLateSave(saveWaitMs = 50, meanwhile: (first: Promise<unknown>, sent: string[]) => Promise<void> = async () => {}): Promise<string[]> {
  const sent: string[] = [];
  idp = await startFakeIdp(request => {
    const token = new URLSearchParams(request.body).get("refresh_token")!;
    sent.push(token);
    if (token === "rt-a") writeFileSync(getAuthStoreLockPath(), JSON.stringify({ version: 1, ownerId: "other", pid: 1, createdAt: Date.now(), fenced: 1 }) + "\n");
    return { status: 200, json: { access_token: "at-of-" + token, refresh_token: token + "-next", expires_in: 3600, scope: "kimi-code", token_type: "Bearer" } };
  });
  setCredentialWaitsForTests({ saveWaitMs });
  await saveCredential("kimi", { access: "old", refresh: "rt-a", expires: 1, accountId: "user-1" });
  const first = getValidAccessToken("kimi");
  await meanwhile(first, sent);
  expect(await first).toBe("at-of-rt-a");
  expect(await getValidAccessToken("kimi")).toBe("at-of-rt-a");
  return sent;
}
/** The same login gets the credential of its vendor CLI. */
function adopt(credential: object): void {
  const store = JSON.parse(readFileSync(getAuthStorePath(), "utf8"));
  Object.assign(store.kimi.accounts[0].credential, credential);
  writeFileSync(getAuthStorePath(), JSON.stringify(store));
}

test("a caller that joins a refresh with a late save gets its result only while the account still waits for it", async () => {
  const sent = await refreshWithLateSave();
  adopt({ access: "at-cli", refresh: "rt-c", expires: 2 });
  const joined = getValidAccessToken("kimi");
  await Bun.sleep(100);
  unlinkSync(getAuthStoreLockPath());
  expect(await joined).toBe("at-of-rt-c");
  expect(sent).toEqual(["rt-a", "rt-c"]);
}, 30_000);

test("the same when only the access token was replaced", async () => {
  const sent = await refreshWithLateSave();
  adopt({ access: "at-cli", expires: 2 });
  let done = false;
  const joined = getValidAccessToken("kimi").finally(() => { done = true; });
  await Bun.sleep(300);
  // It does not get the result from memory. It waits for the store and reads what is there then.
  expect(done).toBe(false);
  unlinkSync(getAuthStoreLockPath());
  expect(await joined).toBe("at-of-rt-a");
  expect([sent, JSON.parse(readFileSync(getAuthStorePath(), "utf8")).kimi.accounts[0].credential.refresh]).toEqual([["rt-a"], "rt-a-next"]);
}, 30_000);

test.each([["user-2"], [undefined]] as const)("a late result is not used once the proof of the Claude account changed to %s, by its owner or by a joined caller", async uuid => {
  for (const joined of [false, true]) {
    const sent: string[] = [];
    const change = () => {
      const store = JSON.parse(readFileSync(getAuthStorePath(), "utf8"));
      // The tokens, the expiry and the login stay the same.
      store.anthropic.accounts[0].credential.anthropicIdentity = bindAnthropicIdentity("old", uuid);
      writeFileSync(getAuthStorePath(), JSON.stringify(store));
    };
    idp = await startFakeIdp(request => {
      if (!request.url.endsWith("/oauth/token")) return { status: 503 };
      sent.push((JSON.parse(request.body) as { refresh_token: string }).refresh_token);
      writeFileSync(getAuthStoreLockPath(), JSON.stringify({ version: 1, ownerId: "other", pid: 1, createdAt: Date.now(), fenced: 1 }) + "\n");
      if (!joined) setTimeout(change, 100);
      return { status: 200, json: { access_token: "at-new", refresh_token: "rt-new", expires_in: 3600, account: { uuid: "user-1" } } };
    });
    setCredentialWaitsForTests({ saveWaitMs: 400 });
    await saveCredential("anthropic", { access: "old", refresh: "rt-a", expires: 1, accountId: "user-1", anthropicIdentity: bindAnthropicIdentity("old", "user-1") });
    const first = await getValidAccessToken("anthropic").catch((error: unknown) => error);
    let answer: unknown = first;
    if (joined) {
      expect(first).toBe("at-new");
      change();
      const second = getValidAccessToken("anthropic").catch((error: unknown) => error);
      await Bun.sleep(100);
      unlinkSync(getAuthStoreLockPath());
      answer = await second;
    } else unlinkSync(getAuthStoreLockPath());
    // Without a proof the same login still gets its own result once it is stored. Another account never does.
    if (joined && uuid === undefined) expect(answer).toBe("at-new"); else expect(answer).toBeInstanceOf(Error);
    expect(sent).toEqual(["rt-a"]);
    await Bun.sleep(1_200);
    await idp.close();
    removeTreeWithRetry(process.env.OPENCODEX_HOME!);
    mkdirSync(process.env.OPENCODEX_HOME!, { mode: 0o700 });
  }
}, 30_000);

const later = (ms: number) => {
  setSystemTime(new Date(Date.now() + ms));
  // The other process still has the file.
  writeFileSync(getAuthStoreLockPath(), JSON.stringify({ version: 1, ownerId: "other", pid: 1, createdAt: Date.now(), fenced: 1 }) + "\n");
  utimesSync(getAuthStoreLockPath(), new Date(), new Date());
};
/** The save goes on in this process, so the next test must not begin before its end. */
const saveEnds = async (refresh = "rt-a-next", access?: string) => {
  unlinkSync(getAuthStoreLockPath());
  while (JSON.parse(readFileSync(getAuthStorePath(), "utf8")).kimi.accounts[0].credential[access ? "access" : "refresh"] !== (access ?? refresh)) await Bun.sleep(10);
  await Bun.sleep(50);
};
const soon = async () => await Promise.race([getValidAccessToken("kimi").catch((error: unknown) => error), Bun.sleep(3_000).then(() => "blocked")]);

test("a caller that comes after minutes, right before the save counts as late, gets the result as well", async () => {
  let second: Promise<unknown> | undefined;
  const sent = await refreshWithLateSave(1_000, async (_first, sent) => {
    while (sent.length === 0) await Bun.sleep(5);
    await Bun.sleep(100);
    later(121_000);
    second = soon();
  });
  expect([await second, await soon(), sent]).toEqual(["at-of-rt-a", "at-of-rt-a", ["rt-a"]]);
  await saveEnds();
}, 30_000);

test.each(["rt-c", "rt-b"])("a refresh that first finished an interrupted one serves its late result too (new token %s)", async next => {
  await saveCredential("kimi", { access: "old", refresh: "rt-a", expires: 1, accountId: "user-1" });
  const { issuer } = credentialProviderPolicy("kimi"), { id, loginId, credential } = getAccountSet("kimi")!.accounts[0]!;
  createCredentialRecord({ v: 1, state: "rotated", attempt: "dead", engine: "ts", epoch: 0, issuer, baseGrant: credentialGrant(issuer, "rt-a"), startedAt: 1,
    targets: [{ store: "auth", provider: "kimi", account: id, loginId, baseGen: credentialGeneration(credential) }], next: { refresh: "rt-b", access: "", expires: 0, partial: true } });
  const sent: string[] = [];
  idp = await startFakeIdp(request => {
    sent.push(new URLSearchParams(request.body).get("refresh_token")!);
    writeFileSync(getAuthStoreLockPath(), JSON.stringify({ version: 1, ownerId: "other", pid: 1, createdAt: Date.now(), fenced: 1 }) + "\n");
    return { status: 200, json: { access_token: "at-new", refresh_token: next, expires_in: 3600, scope: "kimi-code", token_type: "Bearer" } };
  });
  setCredentialWaitsForTests({ saveWaitMs: 50 });
  expect([await soon(), await soon(), await soon(), sent]).toEqual(["at-new", "at-new", "at-new", ["rt-b"]]);
  await saveEnds(next, "at-new");
}, 30_000);

test("a refresh that found a newer login serves the late result of that login", async () => {
  await saveCredential("kimi", { access: "old", refresh: "rt-old", expires: 1, accountId: "user-1" });
  const { id } = getAccountSet("kimi")!.accounts[0]!;
  const sent: string[] = [];
  idp = await startFakeIdp(request => {
    sent.push(new URLSearchParams(request.body).get("refresh_token")!);
    writeFileSync(getAuthStoreLockPath(), JSON.stringify({ version: 1, ownerId: "other", pid: 1, createdAt: Date.now(), fenced: 1 }) + "\n");
    return { status: 200, json: { access_token: "at-new", refresh_token: "rt-a-next", expires_in: 3600, scope: "kimi-code", token_type: "Bearer" } };
  });
  setCredentialWaitsForTests({ saveWaitMs: 50 });
  // The first caller waits for this token when the user signs in again.
  const lease = await acquireCredentialLease(credentialGrant(credentialProviderPolicy("kimi").issuer, "rt-old"));
  const first = soon();
  await Bun.sleep(50);
  await saveAccountCredential("kimi", id, { access: "old-2", refresh: "rt-a", expires: 2, accountId: "user-1" }, { rotateLoginId: true });
  lease.release();
  expect([await first, await soon(), sent]).toEqual(["at-new", "at-new", ["rt-a"]]);
  await saveEnds();
}, 30_000);

test("a save that stays late for minutes keeps serving its result until that expires", async () => {
  const sent = await refreshWithLateSave();
  later(121_000);
  expect(await soon()).toBe("at-of-rt-a");
  later(2 * 3_600_000);
  expect(await soon()).toBeInstanceOf(Error);
  expect(sent).toEqual(["rt-a"]);
  await saveEnds();
}, 30_000);

test.each([["a new access token", "at-1"], ["the same access token", "old"]])("a provider that refuses a result which is not stored yet does not bring the older credential back (%s)", async (_name, access) => {
  const sent: string[] = [];
  idp = await startFakeIdp(() => {
    sent.push("sent");
    if (sent.length === 1) writeFileSync(getAuthStoreLockPath(), JSON.stringify({ version: 1, ownerId: "other", pid: 1, createdAt: Date.now(), fenced: 1 }) + "\n");
    return { status: 200, json: { accessToken: sent.length === 1 ? access : "at-" + sent.length, refreshToken: "rt-" + sent.length } };
  });
  setCredentialWaitsForTests({ saveWaitMs: 50 });
  await saveCredential("cursor", { access: "old", refresh: "rt-a", expires: 1, accountId: "user-1" });
  const late = await getValidAccessTokenSnapshot("cursor");
  expect(late.accessToken).toBe(access);
  // Another caller gets the same result from memory at once, without a second request.
  expect((await getValidAccessTokenSnapshot("cursor")).generation).toBe(late.generation);
  await expect(forceRefreshOAuthAccessSnapshot(late)).rejects.toMatchObject({ retryable: true });
  expect(sent).toHaveLength(1);
  unlinkSync(getAuthStoreLockPath());
  for (const until = Date.now() + 10_000; getAccountSet("cursor")!.accounts[0]!.credential.refresh !== "rt-1" && Date.now() < until;) await Bun.sleep(20);
  expect((await forceRefreshOAuthAccessSnapshot(late)).accessToken).toBe("at-2");
}, 30_000);
