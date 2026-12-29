import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getValidCodexToken, markCodexAccountValidated, readCodexAccountRecord, saveCodexAccountCredential } from "../../src/codex/account-store";
import { CodexAccountRouteUnavailableError } from "../../src/codex/account-egress-runtime";
import { getValidMainAccountToken } from "../../src/codex/main-account";
import { getValidAccessTokenForAccount, OAuthLoginRequiredError, OAUTH_PROVIDERS } from "../../src/oauth";
import { bindAnthropicIdentity } from "../../src/oauth/anthropic-identity";
import { credentialGrant, credentialIdentity } from "../../src/oauth/credential-protocol/grant";
import { credentialProviderPolicy } from "../../src/oauth/credential-protocol/provider-class";
import { isCredentialGrantRetired } from "../../src/oauth/credential-protocol/retired";
import { createCredentialRecord, readCredentialRecord } from "../../src/oauth/credential-protocol/wal";
import { recoverStoredCredentials } from "../../src/oauth/credential-stores";
import { refreshStoredAccount } from "../../src/oauth/refresh-lock";
import { credentialGeneration, getAccountSet, getAuthStorePath, mergeAccountCredential, mutateStore, saveCredential } from "../../src/oauth/store";
import type { OAuthCredentials } from "../../src/oauth/types";
import { bindStoredCodexPoolRoutingForTests } from "../helpers/codex-pool-routing";
import { startFakeIdp, type FakeIdp, type FakeIdpReply, type FakeIdpRequest } from "../helpers/fake-idp";
import { removeTreeAfterBackgroundWork, removeTreeWithRetry } from "../helpers/remove-tree";

// Every family that sends a refresh token, through the entry point that requests use.
setDefaultTimeout(30_000);

const ENV = ["HOME", "USERPROFILE", "OPENCODEX_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "NOUS_PORTAL_BASE_URL", "KIMI_CODE_OAUTH_HOST", "KIMI_OAUTH_HOST",
  "KIRO_REGION", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"] as const;
const saved = new Map<string, string | undefined>();
let tmp = "";
let idp: FakeIdp | undefined;
beforeEach(() => {
  tmp = join(tmpdir(), "ocp1-family-" + Date.now() + "-" + Math.random().toString(16).slice(2));
  for (const key of ENV) { saved.set(key, process.env[key]); delete process.env[key]; }
  process.env.HOME = process.env.USERPROFILE = tmp;
  process.env.OPENCODEX_HOME = join(tmp, "ocx");
  process.env.CODEX_HOME = join(tmp, "codex");
  process.env.CLAUDE_CONFIG_DIR = join(tmp, ".claude");
  for (const dir of [process.env.OPENCODEX_HOME, process.env.CODEX_HOME, process.env.CLAUDE_CONFIG_DIR]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(tmp, ".claude", ".credentials.json"), "{}");
});
afterEach(async () => {
  await idp?.close();
  idp = undefined;
  for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  await removeTreeAfterBackgroundWork(tmp);
});

const jwt = (claims: Record<string, unknown>) => ["{}", JSON.stringify(claims), "s"].map(part => Buffer.from(part).toString("base64url")).join(".");
const later = () => Math.floor(Date.now() / 1000) + 3600;
const GUID = "11111111-2222-3333-4444-555555555555";
const form = (request: FakeIdpRequest) => new URLSearchParams(request.body).get("refresh_token") ?? "";
const json = (request: FakeIdpRequest) => { const body = JSON.parse(request.body) as Record<string, string>; return body.refresh_token ?? body.refreshToken ?? ""; };
const chatgpt = () => ({ access_token: jwt({ exp: later(), "https://api.openai.com/auth": { chatgpt_account_id: "org-1" } }), refresh_token: "rt-b", expires_in: 3600 });

interface Family {
  name: string;
  /** Provider id that decides issuer and class. */
  policy: string;
  old?: string;
  tokenUrl: string;
  success: () => unknown;
  sent?: (request: FakeIdpRequest) => string;
  /** Answers for every other request. */
  other?: (request: FakeIdpRequest) => FakeIdpReply;
  /** The provider makes another request after the token was rotated. */
  followUp?: true;
  seed: () => Promise<{ refresh: () => Promise<unknown>; stored: () => string }>;
}

const oauth = (provider: string, refresh: string, extra: Partial<OAuthCredentials> = {}): Family["seed"] => async () => {
  await saveCredential(provider, { access: "at-a", refresh, expires: 1, accountId: "acct-1", ...extra });
  const id = getAccountSet(provider)!.activeAccountId;
  return { refresh: () => getValidAccessTokenForAccount(provider, id), stored: () => getAccountSet(provider)!.accounts[0]!.credential.refresh };
};
const discovery = (): FakeIdpReply => ({ status: 200, json: { authorization_endpoint: "https://auth.x.ai/oauth2/authorize",
  token_endpoint: "https://auth.x.ai/oauth2/token", device_authorization_endpoint: "https://auth.x.ai/oauth2/device/authorize" } });
const standard = () => ({ access_token: "at-b", refresh_token: "rt-b", expires_in: 3600 });

const FAMILIES: Family[] = [
  { name: "Anthropic", policy: "anthropic", tokenUrl: "https://api.anthropic.com/v1/oauth/token", success: standard, sent: json, followUp: true,
    other: () => ({ status: 404, json: {} }), seed: oauth("anthropic", "rt-a") },
  { name: "Nous", policy: "nous", tokenUrl: "https://portal.nousresearch.com/api/oauth/token", sent: request => request.headers["x-nous-refresh-token"] ?? "",
    success: () => ({ access_token: jwt({ sub: "acct-1", exp: later(), scope: "inference:invoke" }), refresh_token: "rt-b", expires_in: 3600, scope: "inference:invoke", token_type: "Bearer" }),
    seed: oauth("nous", "rt-a") },
  { name: "GitHub Copilot", policy: "github-copilot", old: "ghr_a", tokenUrl: "https://github.com/login/oauth/access_token", followUp: true,
    success: () => ({ access_token: "ghu_b", refresh_token: "rt-b" }),
    other: request => request.url.endsWith("/copilot_internal/v2/token") ? { status: 200, json: { token: "at-b", refresh_in: 1500 } } : { status: 200, json: { id: 42, login: "octo" } },
    seed: oauth("github-copilot", "ghr_a", { githubCopilotHost: "github.com" }) },
  { name: "ChatGPT single slot", policy: "chatgpt", tokenUrl: "https://auth.openai.com/oauth/token", success: chatgpt, sent: json, seed: oauth("chatgpt", "rt-a", { accountId: "org-1" }) },
  { name: "Codex pool", policy: "chatgpt", tokenUrl: "https://auth.openai.com/oauth/token", success: chatgpt, sent: json, seed: async () => {
    saveCodexAccountCredential("pool-1", { accessToken: "at-a", refreshToken: "rt-a", expiresAt: 1, chatgptAccountId: "org-1" });
    bindStoredCodexPoolRoutingForTests();
    return { refresh: () => getValidCodexToken("pool-1"), stored: () => readCodexAccountRecord("pool-1")!.credential!.refreshToken };
  } },
  { name: "native Codex login", policy: "chatgpt", tokenUrl: "https://auth.openai.com/oauth/token", success: chatgpt, sent: json, seed: async () => {
    writeFileSync(join(process.env.OPENCODEX_HOME!, "config.json"), JSON.stringify({ port: 0, providers: {}, defaultProvider: "", nativeMainRefresh: "opencodex" }));
    const path = join(process.env.CODEX_HOME!, "auth.json");
    writeFileSync(path, JSON.stringify({ tokens: { access_token: jwt({ exp: 1 }), refresh_token: "rt-a", account_id: "org-1" } }));
    return { refresh: () => getValidMainAccountToken(), stored: () => (JSON.parse(readFileSync(path, "utf8")) as { tokens: { refresh_token: string } }).tokens.refresh_token };
  } },
  { name: "xAI", policy: "xai", tokenUrl: "https://auth.x.ai/oauth2/token", success: standard, other: discovery, seed: oauth("xai", "rt-a") },
  { name: "Grok legacy", policy: "grok-legacy-oauth", tokenUrl: "https://auth.x.ai/oauth2/token", success: standard, other: discovery, seed: oauth("grok-legacy-oauth", "rt-a") },
  { name: "Cursor", policy: "cursor", tokenUrl: "https://api2.cursor.sh/auth/exchange_user_api_key", sent: request => request.authorization.replace("Bearer ", ""),
    success: () => ({ accessToken: "at-b", refreshToken: "rt-b" }), seed: oauth("cursor", "rt-a") },
  { name: "Kimi", policy: "kimi", tokenUrl: "https://auth.kimi.com/api/oauth/token", success: standard, seed: oauth("kimi", "rt-a") },
  { name: "Kiro desktop", policy: "kiro", tokenUrl: "https://prod.us-east-1.auth.desktop.kiro.dev/refreshToken", sent: json,
    success: () => ({ accessToken: "at-b", refreshToken: "rt-b", expiresIn: 3600 }), seed: oauth("kiro", "rt-a", { kiro: { ssoRegion: "us-east-1" } }) },
  { name: "Kiro AWS sign-in", policy: "kiro", tokenUrl: "https://oidc.us-east-1.amazonaws.com/token", sent: json,
    success: () => ({ accessToken: "at-b", refreshToken: "rt-b", expiresIn: 3600 }),
    seed: oauth("kiro", "rt-a", { kiro: { ssoRegion: "us-east-1", authType: "aws_sso_oidc", clientId: "client", clientSecret: "secret" } }) },
  { name: "Antigravity", policy: "google-antigravity", tokenUrl: "https://oauth2.googleapis.com/token", success: standard, followUp: true,
    other: () => ({ status: 503, json: {} }), seed: oauth("google-antigravity", "rt-a", { projectId: "project-1" }) },
  { name: "Microsoft 365 Copilot", policy: "m365-copilot", tokenUrl: "https://login.microsoftonline.com/organizations/oauth2/v2.0/token",
    success: () => ({ access_token: jwt({ oid: GUID, tid: GUID, exp: later() }), refresh_token: "rt-b" }), seed: oauth("m365-copilot", "rt-a", { accountId: GUID + "@" + GUID,
      m365: { accountId: GUID + "@" + GUID, cookie: "OhpAuth=synthetic" } }) },
  { name: "WorkBuddy", policy: "workbuddy-ai", tokenUrl: "https://www.workbuddy.ai/v2/plugin/auth/token/refresh", sent: request => request.headers["x-refresh-token"] ?? "",
    success: () => ({ code: 0, data: { accessToken: "at-b", refreshToken: "rt-b", expiresIn: 3600 } }),
    seed: oauth("workbuddy-ai", "rt-a", { workbuddy: { uid: "u1", domain: "www.workbuddy.ai" } }) },
];

for (const family of FAMILIES) {
  describe(family.name, () => {
    const policy = credentialProviderPolicy(family.policy);
    const old = family.old ?? "rt-a", grant = credentialGrant(policy.issuer, old);
    const state = () => { const read = readCredentialRecord(grant); return read.kind === "record" ? read.record.state : read.kind; };
    const sentToken = family.sent ?? form;
    async function start(answer: () => FakeIdpReply | Promise<FakeIdpReply>) {
      const account = await family.seed();
      const atToken: string[] = [], afterwards: string[] = [];
      idp = await startFakeIdp(async request => {
        if (request.url === family.tokenUrl) { atToken.push(state()); return await answer(); }
        if (atToken.length > 0) afterwards.push(state());
        return family.other?.(request) ?? { status: 404, json: {} };
      });
      const tokens = () => idp!.sentTo(family.tokenUrl).map(sentToken);
      return { ...account, atToken, afterwards, tokens };
    }

    test("the record is on disk before the token leaves, and the new token before anything else", async () => {
      const run = await start(() => ({ status: 200, json: family.success() }));
      await run.refresh();
      expect(run.atToken).toEqual(["dispatched"]);
      expect(run.tokens()).toEqual([old]);
      expect(run.stored()).toBe("rt-b");
      if (family.followUp) expect(run.afterwards.length).toBeGreaterThan(0);
      expect(new Set(run.afterwards)).toEqual(new Set(run.afterwards.length > 0 ? ["rotated"] : []));
      expect([state(), isCredentialGrantRetired(grant)]).toEqual(["absent", true]);
    });

    test("an answer without a usable access token still keeps the new refresh token", async () => {
      const run = await start(() => ({ status: 200, json: JSON.parse(JSON.stringify(family.success(), (key, value) => /^access_?token$/i.test(key) ? undefined : value)) }));
      await run.refresh().catch(() => undefined);
      expect(run.tokens()).toEqual([old]);
      expect([run.stored(), isCredentialGrantRetired(grant)]).toEqual(["rt-b", true]);
    });

    test("what the account knows survives such an answer, and the next refresh works", async () => {
      let broken = true;
      const run = await start(() => ({ status: 200, json: JSON.parse(JSON.stringify(family.success(), (key, value) => broken ? /^access_?token$/i.test(key) ? undefined : value : value === "rt-b" ? "rt-c" : value)) }));
      const details = () => { const { access: _a, refresh: _r, expires: _e, ...rest } = { source: "oauth", ...getAccountSet(family.policy)?.accounts[0]?.credential! }; return rest; };
      const before = details();
      await run.refresh().catch(() => undefined);
      expect([run.stored(), details()]).toEqual(["rt-b", before]);
      broken = false;
      expect(await run.refresh()).toBeDefined();
      // GitHub's own token does not rotate, so only the Copilot exchange is repeated.
      expect(run.tokens()).toEqual(family.name === "GitHub Copilot" ? [old] : [old, "rt-b"]);
    });

    test("an answer without any token does not allow another send", async () => {
      const run = await start(() => ({ status: 200, json: JSON.parse(JSON.stringify(family.success(), (key, value) => /^(access|refresh)_?token$/i.test(key) ? undefined : value)) }));
      for (let attempt = 0; attempt < 3; attempt += 1) await run.refresh().catch(() => undefined);
      expect(run.tokens()).toEqual([old]);
      expect(run.stored()).toBe(old);
    });

    test("after a 503 the token is never sent again and the account is asked for one login", async () => {
      const run = await start(() => ({ status: 503, json: { error: "invalid_grant" } }));
      const first = await run.refresh().then(() => undefined, (error: unknown) => error);
      expect(first).toBeDefined();
      expect(first).not.toBeInstanceOf(OAuthLoginRequiredError);
      for (let attempt = 0; attempt < 3; attempt += 1) await run.refresh().catch(() => undefined);
      expect(run.tokens()).toEqual([old]);
      expect(["dispatched", "unknown"]).toContain(state());
      expect(run.stored()).toBe(old);
    });

    test("a refused token is retired after one request, and a 429 is not a refusal of the token", async () => {
      let status = 429;
      const run = await start(() => ({ status, json: status === 429 ? { error: "slow_down" } : { error: "invalid_grant", message: "Bad credentials" } }));
      const limited = await run.refresh().then(() => undefined, (error: unknown) => error);
      expect(limited).not.toBeInstanceOf(OAuthLoginRequiredError);
      const requests = run.tokens().length;
      if (family.policy === "nous") {
        // The Portal may use the token up before it answers 429.
        expect(state()).toBe("dispatched");
        return;
      }
      expect([state(), isCredentialGrantRetired(grant)]).toEqual(["absent", false]);
      status = 400;
      expect(await run.refresh().then(() => undefined, (error: unknown) => error)).toBeDefined();
      // WorkBuddy names its errors by undocumented numbers, so its 400 proves nothing about the token.
      expect([state(), isCredentialGrantRetired(grant)]).toEqual(family.policy === "workbuddy-ai" ? ["dispatched", false]
        // The pool stops the token in its own store, because a validation of the account allows one more try.
        : ["absent", family.name !== "Codex pool"]);
      for (let attempt = 0; attempt < 2; attempt += 1) await run.refresh().catch(() => undefined);
      expect(run.tokens()).toHaveLength(requests + 1);
    });
  });
}

describe("a refused token that a Codex pool account shares with", () => {
  // The pool remembers refused tokens in memory, so each round has its own.
  let token = "", round = 0;
  const grant = () => credentialGrant(credentialProviderPolicy("chatgpt").issuer, token);
  const refuse = async (code: string, before: () => Promise<unknown>, during: () => Promise<unknown> = async () => {}) => {
    token = "rt-shared-" + ++round;
    await idp?.close();
    idp = await startFakeIdp(async () => { await during(); return { status: 400, json: { error: code } }; });
    await before();
    saveCodexAccountCredential("pool-1", { accessToken: "at-a", refreshToken: token, expiresAt: 1, chatgptAccountId: "org-1" });
    bindStoredCodexPoolRoutingForTests();
    expect(await getValidCodexToken("pool-1").catch((error: unknown) => error)).toBeInstanceOf(Error);
    // The caller learns the answer first. The record goes when the refusal is stored.
    for (const until = Date.now() + 5_000; readCredentialRecord(grant()).kind !== "absent" && Date.now() < until;) await Bun.sleep(5);
    expect([sent(), readCredentialRecord(grant()).kind]).toEqual([1, "absent"]);
  };
  const sent = () => idp!.sentTo("https://auth.openai.com/oauth/token").length;
  const chatgptLogin = (extra: Partial<OAuthCredentials>) => () => saveCredential("chatgpt", { access: "at-z", refresh: token, expires: 1, ...extra });
  const nativeLogin = (account: object) => async () => writeFileSync(join(process.env.CODEX_HOME!, "auth.json"),
    JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: jwt({ exp: 1 }), refresh_token: token, ...account } }));
  const nobody = async () => {};

  test.each([
    ["a ChatGPT login without an account", chatgptLogin({})],
    ["a ChatGPT login of another workspace", chatgptLogin({ accountId: "org-2" })],
    ["a native login without an account", nativeLogin({})],
    ["a native login of another workspace", nativeLogin({ account_id: "org-2" })],
  ] as const)("%s is never sent again", async (_name, seed) => {
    for (const [before, during] of [[seed, nobody], [nobody, seed]] as const) {
      await refuse("invalid_grant", before, during);
      expect(isCredentialGrantRetired(grant())).toBe(true);
      // Neither the other login nor a validation of the pool account sends it.
      markCodexAccountValidated("pool-1", Date.now());
      await getValidCodexToken("pool-1").catch(() => undefined);
      const id = getAccountSet("chatgpt")?.activeAccountId;
      if (id) await getValidAccessTokenForAccount("chatgpt", id).catch(() => undefined);
      else await getValidMainAccountToken().catch(() => undefined);
      expect(sent()).toBe(1);
    }
  });
  test.each([["invalid_grant", 2], ["refresh_token_reused", 1]] as const)("another pool account only: after %s and a validation it was sent %i times", async (code, sends) => {
    await refuse(code, async () => saveCodexAccountCredential("pool-2", { accessToken: "at-z", refreshToken: token, expiresAt: 1, chatgptAccountId: "org-2" }));
    expect(isCredentialGrantRetired(grant())).toBe(sends === 1);
    markCodexAccountValidated("pool-1", Date.now());
    await getValidCodexToken("pool-1").catch(() => undefined);
    expect(sent()).toBe(sends);
  });
  test("a login that cannot be read is never sent again either", async () => {
    await refuse("invalid_grant", nobody, async () => writeFileSync(getAuthStorePath(), "{ damaged"));
    expect(isCredentialGrantRetired(grant())).toBe(true);
  });
});

test("a Cursor answer that ends the session asks for a login and keeps the new token", async () => {
  await saveCredential("cursor", { access: "at-a", refresh: "rt-a", expires: 1, accountId: "acct-1" });
  const id = getAccountSet("cursor")!.activeAccountId;
  for (const [answer, stored] of [[{ refreshToken: "rt-b", shouldLogout: true }, "rt-b"], [{ shouldLogout: true }, "rt-c"]] as const) {
    const sent = getAccountSet("cursor")!.accounts[0]!.credential.refresh, grant = credentialGrant(credentialProviderPolicy("cursor").issuer, sent);
    await idp?.close();
    idp = await startFakeIdp(() => ({ status: 200, json: { accessToken: "at-b", ...answer } }));
    expect(await getValidAccessTokenForAccount("cursor", id).catch((error: unknown) => error)).toBeInstanceOf(OAuthLoginRequiredError);
    expect(getAccountSet("cursor")!.accounts[0]).toMatchObject({ needsReauth: true, credential: { refresh: stored } });
    // The session is over, so the token that was sent is no use either way.
    expect([readCredentialRecord(grant).kind, isCredentialGrantRetired(grant)]).toEqual(["absent", true]);
    await saveCredential("cursor", { access: "at-a", refresh: "rt-c", expires: 1, accountId: "acct-1" });
  }
});

test("a key that was refused after a new login replaced it asks for no login", async () => {
  const login = (access: string) => ({ access, refresh: access, expires: 1, accountId: "user-1" });
  for (const replaced of [true, false]) {
    await saveCredential("command-code", login("key-a"));
    const { id, credential } = getAccountSet("command-code")!.accounts[0]!;
    const definition = { ...OAUTH_PROVIDERS["command-code"]!, refresh: async () => {
      if (replaced) await saveCredential("command-code", login("key-b"));
      throw new Error("invalid_grant");
    } };
    await expect(refreshStoredAccount("command-code", id, definition, credential)).rejects.toBeInstanceOf(OAuthLoginRequiredError);
    expect([getAccountSet("command-code")!.accounts[0]!.credential.access, getAccountSet("command-code")!.accounts[0]!.needsReauth]).toEqual(replaced ? ["key-b", undefined] : ["key-a", true]);
  }
});

test("an unchecked Claude answer that kept its refresh token is used after the check, and sent again once its access token expired", async () => {
  const issuer = credentialProviderPolicy("anthropic").issuer, grant = credentialGrant(issuer, "rt-a");
  for (const expires of [Date.now() + 3_600_000, 1]) {
    await idp?.close();
    await saveCredential("anthropic", { access: "at-a", refresh: "rt-a", expires: 1, accountId: "user-1", anthropicIdentity: bindAnthropicIdentity("at-a", "user-1") });
    const { id, loginId, credential } = getAccountSet("anthropic")!.accounts[0]!;
    createCredentialRecord({ v: 1, state: "rotated", attempt: "dead", engine: "ts", epoch: 0, issuer, baseGrant: grant, startedAt: 1,
      targets: [{ store: "auth", provider: "anthropic", account: id, loginId, baseGen: credentialGeneration(credential) }],
      next: { refresh: "rt-a", access: "at-kept", expires, partial: false, unverified: true } });
    const sent: string[] = [];
    idp = await startFakeIdp(request => {
      if (!request.url.endsWith("/oauth/token")) return { status: 200, json: { account: { uuid: "user-1" } } };
      sent.push(json(request));
      return { status: 200, json: { access_token: "at-new", expires_in: 3600 } };
    });
    expect(await getValidAccessTokenForAccount("anthropic", id)).toBe(expires === 1 ? "at-new" : "at-kept");
    expect(sent).toEqual(expires === 1 ? ["rt-a"] : []);
    expect([readCredentialRecord(grant).kind, isCredentialGrantRetired(grant)]).toEqual(["absent", false]);
  }
});

test("an answer for another Claude account asks for a login at once, and its token appears in no error", async () => {
  await saveCredential("anthropic", { access: "at-a", refresh: "rt-a", expires: 1, accountId: "user-1", anthropicIdentity: bindAnthropicIdentity("at-a", "user-1") });
  const id = getAccountSet("anthropic")!.activeAccountId;
  idp = await startFakeIdp(request => request.url.endsWith("/oauth/token") ? { status: 200, json: { ...standard(), refresh_token: "rt-foreign-secret", account: { uuid: "user-2" } } } : { status: 503 });
  const error = await getValidAccessTokenForAccount("anthropic", id).catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(OAuthLoginRequiredError);
  expect(Bun.inspect(error) + JSON.stringify(error)).not.toContain("rt-foreign-secret");
  expect(getAccountSet("anthropic")!.accounts[0]).toMatchObject({ needsReauth: true, credential: { refresh: "rt-a" } });
});

describe("a waiting Claude token whose stored account lost its proof meanwhile", () => {
  const { issuer } = credentialProviderPolicy("anthropic");
  test.each([["the recorded access token", 3_600_000, "user-1"], ["the recorded access token", 3_600_000, "user-2"], ["a new exchange", -1, "user-1"], ["a new exchange", -1, "user-2"]] as const)(
    "is checked by %s (valid for %i ms) against the account in its record, answer: %s", async (_by, validFor, uuid) => {
      await saveCredential("anthropic", { access: "at-a", refresh: "rt-a", expires: 1, accountId: "user-1" });
      const { id, loginId, credential } = getAccountSet("anthropic")!.accounts[0]!;
      const waiting = (token: string, refresh: string, extra: object, access = "") => createCredentialRecord({ v: 1, state: "rotated", attempt: "dead-" + token, engine: "ts", epoch: 0,
        issuer, baseGrant: credentialGrant(issuer, token), startedAt: 1, targets: [{ store: "auth", provider: "anthropic", account: id, loginId, baseGen: credentialGeneration(credential), ...extra }],
        next: { refresh, access, expires: access ? Date.now() + validFor : 0, partial: access === "", unverified: true } });
      // Only the first record still knows whose token it was.
      waiting("rt-a", "rt-b", { identity: credentialIdentity(issuer, "user-1") });
      waiting("rt-b", "rt-c", { heldGrant: credentialGrant(issuer, "rt-a") }, "at-c");
      idp = await startFakeIdp(request => ({ status: 200, json: { ...(request.url.endsWith("/oauth/token") ? { access_token: "at-d", refresh_token: "rt-d", expires_in: 3600 } : {}), account: { uuid } } }));
      const answer = await getValidAccessTokenForAccount("anthropic", id).catch((error: unknown) => error);
      const now = getAccountSet("anthropic")!.accounts[0]!;
      if (uuid === "user-1") {
        expect([answer, now.credential.access, now.needsReauth]).toEqual(validFor > 0 ? ["at-c", "at-c", undefined] : ["at-d", "at-d", undefined]);
        return;
      }
      expect(answer).toBeInstanceOf(Error);
      expect(await getValidAccessTokenForAccount("anthropic", id).catch((error: unknown) => error)).toBeInstanceOf(OAuthLoginRequiredError);
      expect(now.credential).toEqual(credential);
      expect(idp.sentTo("https://api.anthropic.com/v1/oauth/token").length).toBe(validFor > 0 ? 0 : 1);
      // The token of the other account has one copy, which stays until a new login. No record promises a new token any more.
      const records = () => ["rt-a", "rt-b", "rt-c"].map(token => { const read = readCredentialRecord(credentialGrant(issuer, token)); return read.kind === "record" ? [read.record.state, read.record.next?.refresh] : read.kind; });
      for (let start = 0; start < 2; start += 1) {
        await recoverStoredCredentials();
        expect(records()).toEqual([["unknown", undefined], ...(validFor > 0 ? [["unknown", "rt-c"], "absent"] : ["absent", ["unknown", "rt-d"]])]);
      }
      await saveCredential("anthropic", { access: "at-login", refresh: "rt-login", expires: Date.now() + 3_600_000, accountId: "user-1" });
      await recoverStoredCredentials();
      expect(records()).toEqual(["absent", "absent", "absent"]);
    });
  test("keeps the token of the other account also while another login holds the token that was sent", async () => {
    await saveCredential("anthropic", { access: "at-a", refresh: "rt-a", expires: 1, accountId: "user-1" });
    await saveCredential("anthropic2", { access: "at-z", refresh: "rt-b", expires: 1, accountId: "user-3" });
    const { id, loginId, credential } = getAccountSet("anthropic")!.accounts[0]!, base = credentialGrant(issuer, "rt-b");
    createCredentialRecord({ v: 1, state: "unknown", attempt: "dead", engine: "ts", epoch: 0, issuer, baseGrant: base, startedAt: 1,
      targets: [{ store: "auth", provider: "anthropic", account: id, loginId, baseGen: credentialGeneration(credential), heldGrant: credentialGrant(issuer, "rt-a") }],
      next: { refresh: "rt-foreign", access: "", expires: 0, partial: true } });
    const login = async (provider: string) => { await saveCredential(provider, { access: "at-" + provider, refresh: "rt-" + provider, expires: Date.now() + 3_600_000, accountId: getAccountSet(provider)!.accounts[0]!.credential.accountId! }); await recoverStoredCredentials(); };
    await recoverStoredCredentials();
    await login("anthropic2");
    expect(readCredentialRecord(base)).toMatchObject({ record: { state: "unknown", next: { refresh: "rt-foreign" } } });
    await login("anthropic");
    expect(readCredentialRecord(base).kind).toBe("absent");
  });
  test("asks for a login when the exchange that should have continued has no known result", async () => {
    await saveCredential("anthropic", { access: "at-a", refresh: "rt-a", expires: 1, accountId: "user-1" });
    const { id, loginId, credential } = getAccountSet("anthropic")!.accounts[0]!;
    createCredentialRecord({ v: 1, state: "rotated", attempt: "dead", engine: "ts", epoch: 0, issuer, baseGrant: credentialGrant(issuer, "rt-a"), startedAt: 1,
      targets: [{ store: "auth", provider: "anthropic", account: id, loginId, baseGen: credentialGeneration(credential), identity: credentialIdentity(issuer, "user-1") }],
      next: { refresh: "rt-b", access: "", expires: 0, partial: true, unverified: true } });
    idp = await startFakeIdp(() => ({ status: 503 }));
    await getValidAccessTokenForAccount("anthropic", id).catch(() => undefined);
    await recoverStoredCredentials();
    expect(readCredentialRecord(credentialGrant(issuer, "rt-a"))).toMatchObject({ record: { state: "unknown", next: null } });
    expect(await getValidAccessTokenForAccount("anthropic", id).catch((error: unknown) => error)).toBeInstanceOf(OAuthLoginRequiredError);
    expect(idp.sentTo("https://api.anthropic.com/v1/oauth/token")).toHaveLength(1);
  });
});

describe("two stored Claude accounts with one token", () => {
  const proofs = { "names another account": "user-2", "has no proof": undefined } as const;
  test.each(Object.entries(proofs))("one that %s never gets the token of the other, whatever its label says", async (_name, uuid) => {
    const seed = async (provider: string, access: string, refresh: string, proven: string | undefined) => await saveCredential(provider,
      { access, refresh, expires: 1, accountId: "user-1", ...(proven ? { anthropicIdentity: bindAnthropicIdentity(access, proven) } : {}) });
    await seed("anthropic2", "at-z", "rt-z", uuid);
    await seed("anthropic", "at-a", "rt-a", "user-1");
    // A login refuses this, but a file that was edited or restored can hold it.
    writeFileSync(getAuthStorePath(), readFileSync(getAuthStorePath(), "utf8").replace('"rt-z"', '"rt-a"'));
    const before = getAccountSet("anthropic2")!.accounts[0]!;
    idp = await startFakeIdp(request => request.url.endsWith("/oauth/token") ? { status: 200, json: { ...standard(), account: { uuid: "user-1" } } } : { status: 503 });
    expect(await getValidAccessTokenForAccount("anthropic", getAccountSet("anthropic")!.activeAccountId)).toBe("at-b");
    expect(getAccountSet("anthropic2")!.accounts[0]!.credential).toEqual(before.credential);
  });
  test("a proof that changed while the token was on its way stops the save", async () => {
    for (const named of ["user-1", undefined]) {
      await saveCredential("anthropic", { access: "at-a", refresh: "rt-a", expires: 1, accountId: "user-1", anthropicIdentity: bindAnthropicIdentity("at-a", "user-1") });
      const id = getAccountSet("anthropic")!.activeAccountId;
      idp = await startFakeIdp(async request => {
        if (!request.url.endsWith("/oauth/token")) return { status: 503 };
        // The same tokens and the same login, but now proven to be somebody else's.
        await mutateStore(store => { store.anthropic!.accounts[0]!.credential.anthropicIdentity = bindAnthropicIdentity("at-a", "user-2"); });
        return { status: 200, json: { ...standard(), ...(named ? { account: { uuid: named } } : {}) } };
      });
      await getValidAccessTokenForAccount("anthropic", id).catch(() => undefined);
      expect(getAccountSet("anthropic")!.accounts[0]!.credential).toMatchObject({ refresh: "rt-a", access: "at-a", anthropicIdentity: { accountUuid: "user-2" } });
      expect(readCredentialRecord(credentialGrant(credentialProviderPolicy("anthropic").issuer, "rt-a"))).toMatchObject({ record: { state: "rotated", next: { refresh: "rt-b" } } });
      await idp.close();
      removeTreeWithRetry(process.env.OPENCODEX_HOME!);
      mkdirSync(process.env.OPENCODEX_HOME!, { recursive: true, mode: 0o700 });
    }
  });
});

test("a refusal of an old token does not mark a newer login that another process stored meanwhile", async () => {
  for (const expires of [Date.now() + 3_600_000, 1]) {
    await idp?.close();
    await saveCredential("xai", { access: "at-a", refresh: "rt-a" + expires, expires: 1, accountId: "acct-1" });
    const id = getAccountSet("xai")!.activeAccountId, before = getAccountSet("xai")!.accounts[0]!;
    const newer = { access: "at-c", refresh: "rt-c" + expires, expires, accountId: "acct-1" };
    idp = await startFakeIdp(async request => {
      if (!request.url.endsWith("/oauth2/token")) return discovery();
      await mergeAccountCredential("xai", id, newer, { expectedGeneration: credentialGeneration(before.credential) });
      return { status: 400, json: { error: "invalid_grant" } };
    });
    const answer = await getValidAccessTokenForAccount("xai", id).catch((error: unknown) => error);
    // The newer login is used if it can be. Otherwise the caller tries again, and nobody is asked to sign in.
    if (expires === 1) { expect(answer).toBeInstanceOf(Error); expect(answer).not.toBeInstanceOf(OAuthLoginRequiredError); }
    else expect(answer).toBe("at-c");
    expect(getAccountSet("xai")!.accounts[0]!.loginId).toBe(before.loginId);
    expect(getAccountSet("xai")!.accounts[0]!.needsReauth).toBeUndefined();
    expect(getAccountSet("xai")!.accounts[0]!.credential.refresh).toBe(newer.refresh);
  }
});

test("a Codex account without a route keeps its unused token", async () => {
  saveCodexAccountCredential("pool-1", { accessToken: "at-a", refreshToken: "rt-a", expiresAt: 1, chatgptAccountId: "org-1" });
  idp = await startFakeIdp(() => ({ status: 200, json: chatgpt() }));
  expect(await getValidCodexToken("pool-1").catch((error: unknown) => error)).toBeInstanceOf(CodexAccountRouteUnavailableError);
  expect(readCredentialRecord(credentialGrant(credentialProviderPolicy("chatgpt").issuer, "rt-a")).kind).toBe("absent");
  bindStoredCodexPoolRoutingForTests();
  expect((await getValidCodexToken("pool-1")).generation).toBe(2);
});
