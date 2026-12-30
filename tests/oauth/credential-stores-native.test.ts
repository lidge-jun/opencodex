import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getValidCodexToken, readCodexAccountRecord, saveCodexAccountCredential } from "../../src/codex/account-store";
import { exchangePoolToken } from "../../src/codex/pool-token-exchange";
import { exchangeCredential, type CredentialRecordNext } from "../../src/oauth/credential-protocol";
import { tryCredentialLease } from "../../src/oauth/credential-protocol/lease";
import { credentialGrant } from "../../src/oauth/credential-protocol/grant";
import { credentialProviderPolicy } from "../../src/oauth/credential-protocol/provider-class";
import { credentialRecordTarget, recoverCredentialRecords } from "../../src/oauth/credential-protocol/recovery";
import { credentialRetiredListPath } from "../../src/oauth/credential-protocol/retired";
import { setCredentialWaitsForTests } from "../../src/oauth/credential-protocol/timing";
import { createCredentialRecord, readCredentialRecord } from "../../src/oauth/credential-protocol/wal";
import { CredentialStoreUnreadableError, credentialStores, recoverStoredCredentials, withCredentialStores, withNativeStores } from "../../src/oauth/credential-stores";
import { getAccountSet, getAuthStorePath, saveCredential } from "../../src/oauth/store";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { waitUntil } from "../helpers/team-token-lifecycle";

const ENV = ["HOME", "USERPROFILE", "OPENCODEX_HOME", "CODEX_HOME"] as const;
const saved = new Map<string, string | undefined>();
let tmp = "";
beforeEach(() => {
  tmp = join(tmpdir(), "ocp1-native-" + Date.now() + "-" + Math.random().toString(16).slice(2));
  for (const key of ENV) saved.set(key, process.env[key]);
  process.env.HOME = process.env.USERPROFILE = tmp;
  process.env.OPENCODEX_HOME = join(tmp, "ocx");
  process.env.CODEX_HOME = join(tmp, "codex");
  mkdirSync(process.env.CODEX_HOME, { recursive: true, mode: 0o700 });
  mkdirSync(process.env.OPENCODEX_HOME, { recursive: true, mode: 0o700 });
});
afterEach(() => {
  for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  removeTreeWithRetry(tmp);
});

const policy = credentialProviderPolicy("chatgpt");
const OLD = credentialGrant(policy.issuer, "rt-a");
const path = () => join(process.env.CODEX_HOME!, "auth.json");
const login = (refresh = "rt-a", account = "org-1") => writeFileSync(path(),
  JSON.stringify({ OPENAI_API_KEY: null, tokens: { id_token: "id", access_token: "at-a", refresh_token: refresh, account_id: account }, last_refresh: "keep" }));
const file = () => JSON.parse(readFileSync(path(), "utf8")) as { tokens: Record<string, string>; last_refresh: string };
const fresh = (extra: Partial<CredentialRecordNext> = {}): CredentialRecordNext => ({ refresh: "rt-b", access: "at-b", expires: 9_000, partial: false, ...extra });
const pool = (id: string, account = "org-1") => saveCodexAccountCredential(id, { accessToken: "at-a", refreshToken: "rt-a", expiresAt: 1, chatgptAccountId: account });
const refresh = (send: () => Promise<CredentialRecordNext>) => withCredentialStores(policy.issuer, "rt-a", async stores => {
  const result = await exchangeCredential({ policy, refreshToken: "rt-a", stores, select: rows => rows.filter(row => row.grant === OLD), send });
  if (result.kind === "exchanged") await result.durable;
  return result.kind;
});

/** An access token that names a workspace. */
const bearer = (account: string) => ["{}", JSON.stringify({ exp: 4_000_000_000, "https://api.openai.com/auth": { chatgpt_account_id: account } }), "s"]
  .map(part => Buffer.from(part).toString("base64url")).join(".");

describe("a refresh that moved to another workspace", () => {
  test.each(["rt-b", "rt-a"])("no login keeps the new access token beside the old workspace (new refresh token %s)", async next => {
    login(); pool("one");
    await saveCredential("chatgpt", { access: "at-a", refresh: "rt-a", expires: 1, accountId: "org-1" });
    expect(await refresh(async () => fresh({ refresh: next, access: bearer("org-2") }))).toBe("exchanged");
    // These two send the workspace of their token. The pool account stands for one workspace and asks for a login.
    expect(file().tokens).toMatchObject({ refresh_token: next, access_token: bearer("org-2"), account_id: "org-2" });
    expect(getAccountSet("chatgpt")!.accounts[0]!.credential).toMatchObject({ refresh: next, access: bearer("org-2"), accountId: "org-2" });
    expect(readCodexAccountRecord("one")).toMatchObject({ generation: 2, credential: { refreshToken: next, accessToken: "", expiresAt: 0, chatgptAccountId: "org-1" },
      lastCodexValidationTerminal: true, lastCodexValidationCode: "workspace_mismatch" });
    expect(await getValidCodexToken("one").catch((error: unknown) => error)).toMatchObject({ code: "workspace_mismatch" });
    expect(readCredentialRecord(OLD).kind).toBe("absent");
  });
  test("an access token for the same workspace, or for none, reaches the pool account", async () => {
    for (const access of [bearer("org-1"), "at-b"]) {
      login(); pool("one");
      expect(await refresh(async () => fresh({ refresh: "rt-a", access }))).toBe("exchanged");
      expect(readCodexAccountRecord("one")).toMatchObject({ credential: { accessToken: access } });
      expect(readCodexAccountRecord("one")!.lastCodexValidationTerminal).toBeUndefined();
      expect(file().tokens.account_id).toBe("org-1");
    }
  });
});

describe("the native Codex login", () => {
  test("is a row of the ChatGPT authority with the identity of its pool twin", () => {
    login(); pool("one");
    const rows = credentialStores().rows(policy.issuer);
    expect(rows.map(row => row.store).sort()).toEqual(["codex", "native"]);
    expect(rows[0]!.identity).toBe(rows[1]!.identity!);
    expect(new Set(rows.map(row => row.grant))).toEqual(new Set([OLD]));
  });
  test("a file that Codex is just writing stops a ChatGPT refresh and no other", () => {
    writeFileSync(path(), '{"tokens": {"acc');
    expect(() => credentialStores().rows(policy.issuer, new Set(["native"]))).toThrow(CredentialStoreUnreadableError);
    expect(credentialStores().rows(credentialProviderPolicy("kimi").issuer)).toEqual([]);
  });
  test("is found also when OpenCodex reaches the directory of Codex through a link", () => {
    login();
    const linked = join(tmp, "linked");
    symlinkSync(process.env.CODEX_HOME!, linked, "junction");
    process.env.OPENCODEX_HOME = linked;
    expect(credentialStores().rows(policy.issuer, new Set(["auth", "native"])).map(row => row.store)).toEqual(["native"]);
  });
  test("an API key login or no file is no row", () => {
    expect(credentialStores().rows(policy.issuer)).toEqual([]);
    writeFileSync(path(), JSON.stringify({ OPENAI_API_KEY: "key" }));
    expect(credentialStores().rows(policy.issuer)).toEqual([]);
  });
  test("receives the result together with the pool and keeps its other fields", async () => {
    login(); pool("one");
    expect(await refresh(async () => fresh())).toBe("exchanged");
    expect(file()).toMatchObject({ last_refresh: "keep", tokens: { id_token: "id", access_token: "at-b", refresh_token: "rt-b", account_id: "org-1" } });
    expect(readCodexAccountRecord("one")!.credential!.refreshToken).toBe("rt-b");
    expect(readCredentialRecord(OLD).kind).toBe("absent");
  });
  test("cannot be written without its claim", async () => {
    login();
    const stores = credentialStores();
    await expect(stores.save("native", [{ row: stores.rows(policy.issuer)[0]!, next: fresh() }])).rejects.toThrow("claim");
    expect(file().tokens.refresh_token).toBe("rt-a");
  });
  test("that appears during the request with the used token gets the new one afterwards", async () => {
    pool("one");
    expect(await refresh(async () => { login(); return fresh(); })).toBe("exchanged");
    expect(file().tokens).toMatchObject({ refresh_token: "rt-b", access_token: "at-b" });
    expect(readCredentialRecord(OLD).kind).toBe("absent");
  });
  test("of another account with the same two tokens never gets the result", async () => {
    login();
    await refresh(async () => { login("rt-a", "org-2"); return fresh(); });
    expect(file().tokens).toMatchObject({ refresh_token: "rt-a", account_id: "org-2" });
    expect(readCredentialRecord(OLD)).toMatchObject({ kind: "record", record: { state: "rotated", next: { refresh: "rt-b" } } });
  });
  test("of another account never gets it and stays blocked", async () => {
    pool("one");
    await refresh(async () => { login("rt-a", "org-2"); return fresh(); });
    expect(file().tokens.refresh_token).toBe("rt-a");
    expect(readCredentialRecord(OLD)).toMatchObject({ kind: "record", record: { state: "unknown" } });
  });
  test("a login that Codex replaced during the request is left alone", async () => {
    login();
    await refresh(async () => { login("rt-codex"); return fresh(); });
    expect(file().tokens.refresh_token).toBe("rt-codex");
    expect(readCredentialRecord(OLD).kind).toBe("absent");
  });
  test("startup finishes an interrupted refresh, and a partial one keeps the token Codex uses", async () => {
    login();
    const row = credentialStores().rows(policy.issuer)[0]!;
    const { createCredentialRecord } = await import("../../src/oauth/credential-protocol/wal");
    createCredentialRecord({ v: 1, state: "rotated", attempt: "dead", engine: "ts", epoch: 0, issuer: policy.issuer, baseGrant: OLD, startedAt: 1,
      targets: [{ store: "native", provider: row.provider, account: row.account, baseGen: row.generation }], next: fresh({ access: "", expires: 0, partial: true }) });
    expect(await recoverStoredCredentials()).toMatchObject({ settled: 1, busy: 0 });
    expect(file().tokens).toMatchObject({ refresh_token: "rt-b", access_token: "at-a" });
  });
  test("a same-token workspace mismatch on a shared pool and native login settles cleanly in recovery and exchangePoolToken", async () => {
    login(); pool("one");
    const rows = credentialStores().rows(policy.issuer);
    const { createCredentialRecord } = await import("../../src/oauth/credential-protocol/wal");
    createCredentialRecord({ v: 1, state: "rotated", attempt: "dead", engine: "ts", epoch: 0, issuer: policy.issuer, baseGrant: OLD, startedAt: 1,
      targets: rows.map(row => credentialRecordTarget(row, OLD)), next: { refresh: "rt-a", access: "", expires: 0, partial: true, needsLogin: true } });
    expect(await recoverStoredCredentials()).toMatchObject({ settled: 1, held: 0, blocked: 0, busy: 0 });
    expect(readCredentialRecord(OLD).kind).toBe("absent");
    expect(readCodexAccountRecord("one")).toMatchObject({ generation: 2, credential: { refreshToken: "rt-a", accessToken: "", expiresAt: 0 },
      lastCodexValidationTerminal: true, lastCodexValidationCode: "workspace_mismatch" });
    expect(file().tokens).toMatchObject({ refresh_token: "rt-a", access_token: "at-a", account_id: "org-1" });

    // Live exchangePoolToken with same refresh token and another workspace's access token must also settle and release the native claim.
    writeFileSync(join(process.env.OPENCODEX_HOME!, "config.json"), JSON.stringify({
      port: 10100, defaultProvider: "openai", providers: {}, codexAccounts: [{ id: "one", email: "one@example.test", isMain: false }],
    }));
    login(); pool("one");
    const generation = readCodexAccountRecord("one")!.generation;
    let called = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      called += 1;
      return new Response(JSON.stringify({ access_token: bearer("org-2"), refresh_token: "rt-a", expires_in: 3600 }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;
    try {
      const result = await exchangePoolToken(
        { id: "one", generation, refreshToken: "rt-a", workspace: "org-1" },
        { signal: new AbortController().signal, label: () => "one", assertDue() {}, onRefused() {}, async onOtherWorkspace() {} },
      );
      expect(result).toEqual({ kind: "other-workspace" });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(called).toBe(1);
    expect(await withNativeStores(process.env.CODEX_HOME!, async () => "free", { waitMs: 500 })).toBe("free");
    expect(readCredentialRecord(OLD).kind).toBe("absent");
    expect(readCodexAccountRecord("one")).toMatchObject({ lastCodexValidationTerminal: true, lastCodexValidationCode: "workspace_mismatch" });
    expect(file().tokens).toMatchObject({ refresh_token: "rt-a", access_token: "at-a", account_id: "org-1" });
  });
});

describe("a file that is damaged for a while", () => {
  const seed = (provider: string) => saveCredential(provider, { access: "at-a", refresh: "rt-a", expires: 1, accountId: "user-1" });
  test("a damaged Claude entry never costs its unchecked new token", async () => {
    const issuer = credentialProviderPolicy("anthropic").issuer;
    await seed("anthropic"); await seed("kimi");
    const row = credentialStores().rows(issuer)[0]!;
    createCredentialRecord({ v: 1, state: "rotated", attempt: "dead", engine: "ts", epoch: 0, issuer, baseGrant: row.grant, startedAt: 1,
      targets: [{ store: "auth", provider: "anthropic", account: row.account, loginId: row.loginId, baseGen: row.generation }],
      next: fresh({ access: "", expires: 0, partial: true, unverified: true }) });
    const auth = JSON.parse(readFileSync(getAuthStorePath(), "utf8"));
    auth.anthropic.accounts[0].credential.expires = "soon";
    writeFileSync(getAuthStorePath(), JSON.stringify(auth));
    expect(await recoverCredentialRecords(credentialStores())).toMatchObject({ held: 1, settled: 0 });
    expect(readCredentialRecord(row.grant)).toMatchObject({ kind: "record", record: { state: "rotated", next: { refresh: "rt-b", unverified: true } } });
  });
  test("recovery holds the lease and native claim until legacy cleanup finishes after a setup failure", async () => {
    await seed("kimi");
    const issuer = credentialProviderPolicy("kimi").issuer, grant = credentialGrant(issuer, "rt-vendor");
    const row = credentialStores().rows(issuer)[0]!, list = credentialRetiredListPath();
    createCredentialRecord({ v: 1, state: "dispatched", attempt: "dead", engine: "ts", epoch: 0, issuer, baseGrant: grant,
      startedAt: 1, targets: [credentialRecordTarget(row, grant)] });
    const claim = () => withNativeStores(process.env.CODEX_HOME!, async () => "free", { waitMs: 0 });
    setCredentialWaitsForTests({ saveWaitMs: 50 });
    try {
      writeFileSync(list, "not a database, ".repeat(64));
      const result = await withNativeStores(process.env.CODEX_HOME!, stores => recoverCredentialRecords(stores), { waitMs: 0 });
      expect(result.busy).toBe(1);
      const competing = tryCredentialLease(grant);
      competing?.release();
      expect(competing).toBeUndefined();
      await expect(claim()).rejects.toMatchObject({ code: "NATIVE_MAIN_CLAIM_BUSY" });
    } finally {
      rmSync(list, { force: true });
      setCredentialWaitsForTests(null);
      await withNativeStores(process.env.CODEX_HOME!, async () => "free", { waitMs: 3_000 });
    }
    const free = tryCredentialLease(grant);
    free?.release();
    expect(free).toBeDefined();
    expect(credentialStores().rows(issuer)[0]!.pausedForOlder).toBe(true);
  });
  test("locks taken while the list of used tokens cannot be read do not stay, nor does the pause that replaces them", async () => {
    await seed("kimi");
    const issuer = credentialProviderPolicy("kimi").issuer, list = credentialRetiredListPath();
    const check = () => exchangeCredential({ policy: credentialProviderPolicy("kimi"), refreshToken: "rt-a",
      stores: credentialStores(), select: () => [], send: async () => { throw new Error("no selected login"); } });
    const locks = () => readdirSync(process.env.OPENCODEX_HOME!).filter(name => /^auth\.refresh\..*\.lock$/.test(name));
    setCredentialWaitsForTests({ saveWaitMs: 50 });
    try {
      writeFileSync(list, "not a database, ".repeat(64));
      await expect(check()).rejects.toThrow("used refresh tokens");
      rmSync(list);
      await waitUntil(() => locks().length === 0);
      expect(await check()).toMatchObject({ kind: "changed" });
      expect(credentialStores().rows(issuer)[0]!.pausedForOlder).toBeFalsy();
    } finally { setCredentialWaitsForTests(null); }
  });
});
