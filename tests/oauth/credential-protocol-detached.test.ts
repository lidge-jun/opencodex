import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAntigravityAccountImportAdapter } from "../../src/oauth/account-import/google-antigravity-adapter";
import type { CockpitAccountRecord } from "../../src/oauth/account-import/types";
import { loginAnthropic } from "../../src/oauth/anthropic";
import { getValidAccessTokenForAccount } from "../../src/oauth";
import { bindAnthropicIdentity } from "../../src/oauth/anthropic-identity";
import { recoverStoredCredentials } from "../../src/oauth/credential-stores";
import { listCredentialRecords } from "../../src/oauth/credential-protocol/wal";
import { settleAfterLogin } from "../../src/oauth/credential-stores";
import { getAccountSet, saveCredential } from "../../src/oauth/store";
import { loginXai } from "../../src/oauth/xai";
import { refreshRecordState, refreshTokenRetired } from "../helpers/credential-records";
import { startFakeIdp, type FakeIdp, type FakeIdpReply, type FakeIdpRequest } from "../helpers/fake-idp";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const ENV = ["HOME", "USERPROFILE", "OPENCODEX_HOME", "CLAUDE_CONFIG_DIR", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"] as const;
const saved = new Map<string, string | undefined>();
let root = "";
let idp: FakeIdp | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocp1-detached-"));
  for (const key of ENV) { saved.set(key, process.env[key]); delete process.env[key]; }
  process.env.HOME = process.env.USERPROFILE = root;
  process.env.OPENCODEX_HOME = join(root, "ocx");
  process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
  for (const dir of ["ocx", "claude", ".grok"]) mkdirSync(join(root, dir), { recursive: true, mode: 0o700 });
});
afterEach(async () => {
  await idp?.close();
  idp = undefined;
  for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  removeTreeWithRetry(root);
});
const failure = (work: Promise<unknown>) => work.then(() => undefined, (error: unknown) => error as Error);
const fresh = (refresh: string) => ({ status: 200, json: { access_token: "at-" + refresh, refresh_token: refresh, expires_in: 3600 } });

const CLIS = [{
  provider: "anthropic", tokenUrl: "https://api.anthropic.com/v1/oauth/token",
  hold: (refresh: string) => writeFileSync(join(root, "claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "cli", refreshToken: refresh, expiresAt: 1_000 } })),
  login: () => loginAnthropic({}, { importLocal: "only" }),
  sent: (request: FakeIdpRequest) => (JSON.parse(request.body) as { refresh_token: string }).refresh_token,
}, {
  provider: "xai", tokenUrl: "https://auth.x.ai/oauth2/token",
  hold: (refresh: string) => writeFileSync(join(root, ".grok", "auth.json"), JSON.stringify({ "https://auth.x.ai::test": { key: "cli", refresh_token: refresh, expires_at: new Date(1_000).toISOString(), user_id: "user-1" } })),
  login: () => loginXai({}, { importLocal: "only" }),
  sent: (request: FakeIdpRequest) => new URLSearchParams(request.body).get("refresh_token")!,
}] as const;

for (const cli of CLIS) describe("an expired " + cli.provider + " CLI login", () => {
  async function answer(token: (sent: string) => FakeIdpReply | Promise<FakeIdpReply>): Promise<string[]> {
    const sent: string[] = [];
    idp = await startFakeIdp(async request => {
      if (request.url === cli.tokenUrl) { sent.push(cli.sent(request)); return await token(cli.sent(request)); }
      if (request.url.includes("openid-configuration")) return { status: 200, json: { authorization_endpoint: "https://auth.x.ai/oauth2/authorize",
        token_endpoint: cli.tokenUrl, device_authorization_endpoint: "https://auth.x.ai/oauth2/device/authorize" } };
      return { status: 503 };
    });
    return sent;
  }

  test("keeps its new token until the login is stored", async () => {
    cli.hold("rt-a");
    let during = "";
    const sent = await answer(() => { during = refreshRecordState(cli.provider, "rt-a"); return fresh("rt-b"); });
    const credential = await cli.login();
    expect([during, credential.refresh, credential.access]).toEqual(["dispatched", "rt-b", "at-rt-b"]);
    expect(refreshRecordState(cli.provider, "rt-a")).toBe("rotated");
    // The login stopped before it was stored. Repeating it uses the recorded result.
    expect((await cli.login()).refresh).toBe("rt-b");
    expect(sent).toEqual(["rt-a"]);
    await saveCredential(cli.provider, credential);
    await settleAfterLogin(cli.provider);
    expect(listCredentialRecords()).toEqual([]);
    expect(refreshTokenRetired(cli.provider, "rt-a")).toBe(true);
  });

  test("goes on with its new token when the first import ended before the answer was complete, or came back too late", async () => {
    cli.hold("rt-a");
    let broken = true;
    const sent = await answer(token => broken ? { status: 200, json: { refresh_token: "rt-b" } } : { status: 200, json: { ...fresh(token + "+").json, expires_in: token === "rt-b" ? 1 : 3600 } });
    expect(await failure(cli.login())).toBeDefined();
    expect(refreshRecordState(cli.provider, "rt-a")).toBe("rotated");
    broken = false;
    expect((await cli.login()).refresh).toBe("rt-b+");
    // That access token has expired by the next attempt, so its refresh token is exchanged.
    const credential = await cli.login();
    expect([credential.refresh, sent]).toEqual(["rt-b++", ["rt-a", "rt-b", "rt-b+"]]);
    expect((await cli.login()).refresh).toBe("rt-b++");
    expect(sent).toHaveLength(3);
    await saveCredential(cli.provider, credential);
    await settleAfterLogin(cli.provider);
    expect(listCredentialRecords()).toEqual([]);
    for (const token of ["rt-a", "rt-b", "rt-b+"]) expect(refreshTokenRetired(cli.provider, token)).toBe(true);
  });

  test("follows its new token when another login has sent that one already", async () => {
    const sent = await answer(token => fresh(token + "+"));
    for (const [held, result] of [["rt-a", "rt-a+"], ["rt-a+", "rt-a++"], ["rt-a", "rt-a++"]] as const) {
      cli.hold(held);
      expect((await cli.login()).refresh).toBe(result);
    }
    expect(sent).toEqual(["rt-a", "rt-a+"]);
  });

  test("is not sent again after an unknown outcome, and a new CLI login releases the record", async () => {
    cli.hold("rt-a");
    const sent = await answer(token => token === "rt-a" ? { status: 503 } : fresh("rt-d"));
    expect(await failure(cli.login())).toBeDefined();
    expect((await failure(cli.login()))?.message).toContain("already used");
    expect(await recoverStoredCredentials()).toMatchObject({ held: 1 });
    expect(sent).toEqual(["rt-a"]);
    cli.hold("rt-c");
    expect((await cli.login()).refresh).toBe("rt-d");
    expect([refreshRecordState(cli.provider, "rt-a"), refreshTokenRetired(cli.provider, "rt-a")]).toEqual(["absent", true]);
    cli.hold("rt-a");
    expect((await failure(cli.login()))?.message).toContain("already used");
    expect(sent).toEqual(["rt-a", "rt-c"]);
  });

  test("updates a stored account that holds the same token", async () => {
    await saveCredential(cli.provider, { access: "old", refresh: "rt-a", expires: 1, source: "local-cli" });
    cli.hold("rt-a");
    const sent = await answer(() => fresh("rt-b"));
    expect((await cli.login()).refresh).toBe("rt-b");
    expect(getAccountSet(cli.provider)!.accounts.map(account => account.credential.refresh)).toEqual(["rt-b"]);
    expect([sent, listCredentialRecords()]).toEqual([["rt-a"], []]);
  });
});

test("a Claude Code login that turns out to be another account changes no stored one with the same token", async () => {
  const cli = CLIS[0];
  await saveCredential("anthropic", { access: "old", refresh: "rt-a", expires: 1, accountId: "user-1", anthropicIdentity: bindAnthropicIdentity("old", "user-1") });
  cli.hold("rt-a");
  let during: unknown;
  idp = await startFakeIdp(request => {
    if (request.url === cli.tokenUrl) return fresh("rt-b");
    during = listCredentialRecords()[0];
    return { status: 200, json: { account: { uuid: "user-2" } } };
  });
  expect((await failure(cli.login()))?.message).toContain("another account");
  // Until the account is known, a crash must not give the token to the stored account either.
  expect(during).toMatchObject({ record: { state: "rotated", next: { refresh: "rt-b", unverified: true } } });
  expect(getAccountSet("anthropic")!.accounts.map(account => account.credential.refresh)).toEqual(["rt-a"]);
  expect(refreshRecordState("anthropic", "rt-a")).toBe("unknown");
});

test("a Claude Code login that cannot be checked changes no proven account with the same token, and that account finishes it", async () => {
  const cli = CLIS[0];
  await saveCredential("anthropic", { access: "old", refresh: "rt-a", expires: 1, accountId: "user-1", anthropicIdentity: bindAnthropicIdentity("old", "user-1") });
  cli.hold("rt-a");
  let available = false;
  const sent: string[] = [];
  idp = await startFakeIdp(request => {
    if (request.url === cli.tokenUrl) { sent.push(cli.sent(request)); return fresh("rt-b"); }
    return available ? { status: 200, json: { account: { uuid: "user-1" } } } : { status: 503 };
  });
  expect((await failure(cli.login()))?.message).toContain("could not be checked");
  expect(getAccountSet("anthropic")!.accounts.map(account => account.credential.refresh)).toEqual(["rt-a"]);
  available = true;
  expect(await getValidAccessTokenForAccount("anthropic", getAccountSet("anthropic")!.activeAccountId)).toBe("at-rt-b");
  expect([sent, getAccountSet("anthropic")!.accounts[0]!.credential.refresh, listCredentialRecords()]).toEqual([["rt-a"], "rt-b", []]);
});

describe("an imported Antigravity account", () => {
  const TOKEN_URL = "https://oauth2.googleapis.com/token";
  const record = { email: "a@example.test", refreshToken: "rt-a" } as CockpitAccountRecord;
  const files = () => ["auth.json", "codex-accounts.json", "config.json"].map(name => {
    const path = join(root, "ocx", name);
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  });
  async function run(options: { token?: () => FakeIdpReply; email?: string; signal?: AbortSignal }) {
    const sent: string[] = [];
    await idp?.close();
    idp = await startFakeIdp(request => {
      if (request.url === TOKEN_URL) { sent.push(new URLSearchParams(request.body).get("refresh_token")!); return options.token?.() ?? fresh("rt-b"); }
      if (request.url.includes("userinfo")) return { status: 200, json: { email: options.email ?? record.email, id: "google-1" } };
      if (request.url.includes("loadCodeAssist")) return { status: 200, json: { cloudaicompanionProject: "project-1" } };
      return { status: 503 };
    });
    return { result: await createAntigravityAccountImportAdapter().importRecord(record, options.signal), sent };
  }

  test("is stored and leaves no record", async () => {
    expect((await run({})).result).toMatchObject({ status: "imported" });
    expect(getAccountSet("google-antigravity")!.accounts[0]!.credential.refresh).toBe("rt-b");
    expect([listCredentialRecords(), refreshTokenRetired("google-antigravity", "rt-a")]).toEqual([[], true]);
  });

  test("with another identity writes no account, and the next import uses the recorded token", async () => {
    const before = files();
    expect((await run({ email: "b@example.test" })).result).toMatchObject({ code: "identity_mismatch" });
    expect(files()).toEqual(before);
    expect(refreshRecordState("google-antigravity", "rt-a")).toBe("rotated");
    const again = await run({});
    expect([again.result.status, again.sent]).toEqual(["imported", []]);
    expect(listCredentialRecords()).toEqual([]);
  });

  test("with another identity still saves the new token of an account that used the same one, and nothing else", async () => {
    await saveCredential("google-antigravity", { access: "at-old", refresh: "rt-a", expires: 1, accountId: "stored", email: "stored@example.test", projectId: "stored-project" });
    const before = getAccountSet("google-antigravity")!;
    expect((await run({ email: "b@example.test" })).result).toMatchObject({ code: "identity_mismatch" });
    const after = getAccountSet("google-antigravity")!;
    expect(after.accounts).toHaveLength(1);
    expect(after.accounts[0]!.credential).toMatchObject({ refresh: "rt-b", accountId: "stored", email: "stored@example.test" });
    expect([after.accounts[0]!.id, after.accounts[0]!.loginId, after.selectionRevision]).toEqual([before.accounts[0]!.id, before.accounts[0]!.loginId, before.selectionRevision]);
    expect(listCredentialRecords()).toEqual([]);
  });
  test("with an unknown outcome is refused from then on and writes no account", async () => {
    const before = files();
    expect((await run({ token: () => ({ status: 503 }) })).result).toMatchObject({ code: "credential_rejected" });
    expect([refreshRecordState("google-antigravity", "rt-a"), refreshTokenRetired("google-antigravity", "rt-a")]).toEqual(["absent", true]);
    const again = await run({});
    expect([again.result, again.sent]).toEqual([{ status: "failed", code: "credential_rejected" }, []]);
    expect(files()).toEqual(before);
  });

  test("cancelled before the request sends nothing and leaves nothing", async () => {
    const before = files();
    const cancelled = await failure(run({ signal: AbortSignal.abort() }));
    expect(cancelled).toBeDefined();
    expect([files(), listCredentialRecords(), refreshTokenRetired("google-antigravity", "rt-a")]).toEqual([before, [], false]);
  });

  test("with an unchanged token, the normal case for Google, can be repeated", async () => {
    const same = () => ({ status: 200, json: { access_token: "at-b", expires_in: 3600 } });
    expect((await run({ token: same, email: "b@example.test" })).result).toMatchObject({ code: "identity_mismatch" });
    expect([listCredentialRecords(), refreshTokenRetired("google-antigravity", "rt-a")]).toEqual([[], false]);
    expect((await run({ token: same })).result).toMatchObject({ status: "imported" });
  });
});
