/** The standalone program that prepares a home for a release without credential-wal/ (OCP1, 5.5). */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync, renameSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, toNamespacedPath } from "node:path";
import { pathToFileURL } from "node:url";
import { bearerFitsWorkspace, readCodexAccountRecord, saveCodexAccountCredential, codexTokenLockPath, tombstoneCodexAccount } from "../../src/codex/account-store";
import { setCodexAccountPaused } from "../../src/codex/account-pause";
import { loadConfig, mutatePersistedConfig } from "../../src/config";
import { explicitChatGptAccountId } from "../../src/oauth/chatgpt";
import { liftDrainPauses } from "../../src/oauth/drain-pauses";
import { credentialGrant, credentialIdentity } from "../../src/oauth/credential-protocol/grant";
import { CREDENTIAL_PROVIDER_POLICIES } from "../../src/oauth/credential-protocol/provider-class";
import { credentialGrantSuccessor, isCredentialGrantRetired, retireCredentialGrant } from "../../src/oauth/credential-protocol/retired";
import { createCredentialRecord, credentialRecordPath, readCredentialRecord, type CredentialRecord, type CredentialRecordTarget, replaceCredentialRecord } from "../../src/oauth/credential-protocol/wal";
import { acquireCredentialLease, CredentialLeaseBusyError } from "../../src/oauth/credential-protocol/lease";
import { blockTokenLock, lastingLegacyLock } from "../../src/oauth/credential-protocol/legacy-locks";
import { credentialRecordTarget, recoverCredentialRecords } from "../../src/oauth/credential-protocol/recovery";
import { blockUsedTokens, credentialStores, recoverStoredCredentials } from "../../src/oauth/credential-stores";
import { credentialGeneration, getAccountSet, getAuthRefreshIntentLockPath, saveCredential, setAccountPaused, setUsedTokenPauses, markAccountNeedsReauthIfGeneration } from "../../src/oauth/store";
import type { OAuthCredentials } from "../../src/oauth/types";
import { bindAnthropicIdentity } from "../../src/oauth/anthropic-identity";
import { usedTokenDigest, withUsedTokenPause } from "../../src/oauth/used-token-pause";
import { trustedWindowsSystemDirectory } from "../../src/service/desktop-supervision.mjs";
import { credentialDrainNeeded, drainForDowngrade } from "../../src/update/credential-drain.mjs";
import shared from "../fixtures/credential-target-states.json";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

setDefaultTimeout(60_000);

const PROGRAM = repoPath("src/oauth/credential-protocol/drain.mjs");
const SYSTEM = process.platform === "win32" ? [trustedWindowsSystemDirectory()] : [];
const drainModule = await import(PROGRAM) as {
  ISSUERS: Record<string, string>;
  issuerOf(provider: string): string;
  grantOf(issuer: string, refresh: string): string;
  authGeneration(credential: OAuthCredentials): string;
  pauseForOlder(holder: object, refresh: string): void;
  endPauseForOlder(holder: object, refresh: string): boolean;
  fullFlush(fd: number, ffi: object): void;
  restrictToUser(path: string, run?: (name: string, args: string[]) => string): void;
  namedWorkspace(token: string): string | undefined;
  fitsWorkspace(token: string, workspace: string): boolean;
  targetState(target: object, row: object | null, baseGrant: string, nextGrant: string | null): string;
};
const issuer = (provider: string) => CREDENTIAL_PROVIDER_POLICIES[provider]!.issuer;
const grant = (provider: string, token: string) => credentialGrant(issuer(provider), token);

let tmp = "", home = "", codexHome = "";
const saved = { OPENCODEX_HOME: process.env.OPENCODEX_HOME, CODEX_HOME: process.env.CODEX_HOME, HOME: process.env.HOME };
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "ocx-drain-"));
  home = join(tmp, "ocx");
  codexHome = join(tmp, "codex");
  Object.assign(process.env, { HOME: tmp, OPENCODEX_HOME: home, CODEX_HOME: codexHome });
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(join(home, "config.json"), JSON.stringify({ port: 10100, defaultProvider: "openai", providers: {}, codexAccounts: [{ id: "pool-1", email: "", isMain: false }] }));
});
afterEach(() => {
  for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  removeTreeWithRetry(tmp);
});

const read = (name: string) => JSON.parse(readFileSync(join(home, name), "utf8"));
const account = (provider = "xai", index = 0) => getAccountSet(provider)!.accounts[index]!;
/** The account as an older version reads it. */
const stored = (provider = "xai") => read("auth.json")[provider].accounts[0];
const seed = (provider = "xai", refresh = "rt-a", extra: Partial<OAuthCredentials> = {}) =>
  saveCredential(provider, { access: "at-a", refresh, expires: 1, accountId: "user-1", ...extra });
const targetOf = (provider = "xai"): CredentialRecordTarget => ({
  store: "auth", provider, account: account(provider).id, loginId: account(provider).loginId, baseGen: credentialGeneration(account(provider).credential),
});
function record(state: CredentialRecord["state"], options: Partial<CredentialRecord> & { provider?: string; token?: string; next?: CredentialRecord["next"] } = {}): string {
  const { provider = "xai", token = "rt-a", ...rest } = options;
  const baseGrant = grant(provider, token);
  createCredentialRecord({ v: 1, state, attempt: "attempt-1", engine: "ts", epoch: 0, issuer: issuer(provider), baseGrant, startedAt: 1, targets: rest.targets ?? [targetOf(provider)],
    next: state === "rotated" ? { refresh: "rt-b", access: "at-b", expires: 5_000, partial: false } : null, ...rest });
  return baseGrant;
}
/** Run a copy outside the repository, as the updater does. */
function drain(): { status: string; exit: number | null; reason?: string; output: string; blocked?: unknown[]; saved?: number } {
  const directory = mkdtempSync(join(tmp, "copy-"));
  copyFileSync(PROGRAM, join(directory, "drain.mjs"));
  const run = Bun.spawnSync([process.execPath, "--no-env-file", join(directory, "drain.mjs"), home, codexHome, ...SYSTEM], { cwd: directory, stdout: "pipe", stderr: "pipe" });
  const output = run.stdout.toString() + run.stderr.toString();
  return { ...JSON.parse(run.stdout.toString()), exit: run.exitCode, output };
}
const snapshot = () => Object.fromEntries(["auth.json", "codex-accounts.json", "config.json"].map(name => [name, existsSync(join(home, name)) ? readFileSync(join(home, name), "utf8") : null]));

describe("the rules repeated in the program", () => {
  test("it imports nothing but Node and Bun modules", () => {
    const modules = new Bun.Transpiler({ loader: "js" }).scanImports(readFileSync(PROGRAM, "utf8")).map(entry => entry.path);
    expect(modules.length).toBeGreaterThan(3);
    expect(modules.filter(name => !name.startsWith("node:") && name !== "bun:sqlite")).toEqual([]);
    // Loaded on macOS only, for the full disk flush.
    const source = readFileSync(PROGRAM, "utf8");
    expect(source.match(/\("bun:[a-z]+"\)/g)).toEqual(['("bun:ffi")']);
    expect(source).toContain('if (process.platform === "darwin") fullFlush(fd, createRequire(import.meta.url)("bun:ffi"));');
  });
  test("a new file is given to the Windows user before anything inherited is dropped, and a failure stops the write", () => {
    const calls: string[][] = [];
    drainModule.restrictToUser("file", (name, args) => { calls.push([name, ...args]); return name === "whoami.exe" ? '"host\\user","S-1-5-21-1-2-3-1001"\r\n' : ""; });
    expect(calls).toEqual([["whoami.exe", "/user", "/fo", "csv", "/nh"], ["icacls.exe", toNamespacedPath("file"), "/grant:r", "*S-1-5-21-1-2-3-1001:(F)"], ["icacls.exe", toNamespacedPath("file"), "/inheritance:r"]]);
    expect(() => drainModule.restrictToUser("file", () => "")).toThrow("user is not known");
    // Never a folder that only the environment names.
    expect(() => drainModule.restrictToUser("file")).toThrow("system folder is not known");
  });
  test.runIf(process.platform === "win32")("a login in a folder that everybody may read stays private", () => {
    const system = (name: string, ...args: string[]) => Bun.spawnSync([join(SYSTEM[0]!, name), ...args]).stdout.toString();
    system("icacls.exe", codexHome, "/grant", "*S-1-1-0:(OI)(CI)(R)");
    const path = join(codexHome, "auth.json"), everybody = () => system("icacls.exe", path, "/findsid", "*S-1-1-0").includes("auth.json");
    writeFileSync(path, JSON.stringify({ tokens: { access_token: "at-a", refresh_token: "rt-a", account_id: "org-1" } }));
    expect(everybody()).toBe(true);
    const row = credentialStores().rows(issuer("chatgpt"))[0]!;
    record("rotated", { provider: "chatgpt", targets: [credentialRecordTarget(row, row.grant)] });
    expect(drain()).toMatchObject({ status: "drained", saved: 1 });
    expect(JSON.parse(readFileSync(path, "utf8")).tokens.refresh_token).toBe("rt-b");
    expect(everybody()).toBe(false);
  });
  test("a disk that does not confirm a full flush is a failure, an interrupted call is repeated", () => {
    const answers = (...results: number[]) => {
      let errno = 0, calls = 0, closed = false;
      const ffi = { read: { i32: () => errno }, dlopen: () => ({ close() { closed = true; }, symbols: {
        fcntl: (fd: number, command: number) => { expect([fd, command]).toEqual([7, 51]); calls += 1; errno = results.shift()!; return errno === 0 ? 0 : -1; }, __error: () => 1 } }) };
      return { run: () => drainModule.fullFlush(7, ffi), state: () => [calls, closed] };
    };
    const broken = answers(5), interrupted = answers(4, 4, 0);
    expect(broken.run).toThrow("errno 5");
    expect(broken.state()).toEqual([1, true]);
    interrupted.run();
    expect(interrupted.state()).toEqual([3, true]);
  });
  test("a damaged login that still holds a refresh token stops the drain before any write", async () => {
    await seed();
    record("dispatched");
    saveCodexAccountCredential("pool-1", { accessToken: "at-a", refreshToken: "rt-c", expiresAt: 1, chatgptAccountId: "org-1" });
    for (const [name, damage] of [
      ["codex-accounts.json", (file: any) => { file["pool-1"].generation = "x"; }],
      ["codex-accounts.json", (file: any) => { file["pool-1"].deletedAt = "yesterday"; }],
      ["codex-accounts.json", (file: any) => { file["pool-1"].credential.sourceAuthPath = "/x"; }],
      ["auth.json", (file: any) => { file.xai.accounts = { a: file.xai.accounts[0] }; }],
      ["codex-accounts.json", (file: any) => { delete file["pool-1"].credential.chatgptAccountId; }],
      ["codex-accounts.json", (file: any) => { file["pool-1"].credential.chatgptAccountId = " "; }],
      ["codex-accounts.json", (file: any) => { file["pool-1"].credential.accessToken = 7; }],
      ["codex-accounts.json", (file: any) => { file["pool-1"].credential.expiresAt = "soon"; }],
      ["codex-accounts.json", (file: any) => { file["pool-1"].lastCodexValidationStatus = "maybe"; }],
      ["codex-accounts.json", (file: any) => { file["pool-1"].codexValidationPending = null; }],
      ["auth.json", (file: any) => { delete file.xai.accounts[0].id; }],
      ["auth.json", (file: any) => { file.xai.accounts[0].credential.access = 7; }],
      ["auth.json", (file: any) => { file.xai.accounts[0].credential.expires = "soon"; }],
      ["auth.json", (file: any) => { file.xai.accounts[0].credential.githubCopilotHost = "https://evil.example.com/path"; }],
    ] as const) {
      const good = readFileSync(join(home, name), "utf8"), file = JSON.parse(good);
      damage(file);
      writeFileSync(join(home, name), JSON.stringify(file));
      // This version cannot read the login either.
      const [provider, token] = name === "auth.json" ? ["xai", "rt-a"] : ["chatgpt", "rt-c"];
      expect(credentialStores().rows(issuer(provider)).some(row => row.refresh === token)).toBe(false);
      expect(drain()).toMatchObject({ status: "recovery_required", reason: "store-unreadable" });
      expect(readFileSync(join(home, name), "utf8")).toBe(JSON.stringify(file));
      writeFileSync(join(home, name), good);
    }
    expect(drain().status).toBe("drained");
  });
  test("it is part of the package", () => {
    const files = (JSON.parse(readFileSync(repoPath("package.json"), "utf8")) as { files: string[] }).files;
    expect(files).toContain("src");
    expect(readFileSync(repoPath(".npmignore"), "utf8")).not.toContain("mjs");
  });
  test("token authorities match", () => {
    const exchanging = Object.entries(CREDENTIAL_PROVIDER_POLICIES).filter(([, policy]) => policy.class === "never-replay");
    expect(drainModule.ISSUERS).toEqual(Object.fromEntries(exchanging.map(([id, policy]) => [id, policy.issuer])));
    expect(drainModule.issuerOf("new-provider")).toBe("provider:new-provider");
    expect(drainModule.grantOf(issuer("xai"), "rt-a")).toBe(grant("xai", "rt-a"));
  });
  test("generations match", () => {
    for (const extra of [{}, { githubCopilotHost: "ghe.example.com" }, { m365: { accountId: "a" } }, { workbuddy: { uid: "u" } }]) {
      const credential = { access: "a", refresh: "r", expires: 3, ...extra } as unknown as OAuthCredentials;
      expect(drainModule.authGeneration(credential)).toBe(credentialGeneration(credential));
    }
  });
  test("the pause for older versions matches", () => {
    const credential = { access: "x", refresh: "rt-a", expires: 1 };
    for (const account of [{ id: "a", credential }, { id: "a", credential, paused: true, pauseRevision: "r:1" }]) {
      const holder: Record<string, unknown> = { ...account };
      drainModule.pauseForOlder(holder, "rt-a");
      const at = (holder.pauseDetails as { pausedAt: number } | undefined)?.pausedAt ?? 0;
      expect(holder).toEqual(withUsedTokenPause({ ...account, needsReauth: true, usedTokenPause: { token: usedTokenDigest("rt-a"), at } }) as Record<string, unknown>);
      expect(drainModule.endPauseForOlder(holder, "rt-a")).toBe(true);
      expect(holder).toEqual({ ...account, needsReauth: true });
      expect(drainModule.endPauseForOlder(holder, "rt-a")).toBe(false);
    }
  });
  test.each(shared.cases.map(entry => [entry.name, entry] as const))("target state: %s", (_name, entry) => {
    const grants: Record<string, string> = { base: grant("xai", "a"), next: grant("xai", "b"), other: grant("xai", "c") };
    const row = entry.row && { ...entry.row, grant: grants[(entry.row as { token: string }).token] };
    expect(drainModule.targetState(entry.target, row, grants.base!, grants.next!)).toBe(entry.state);
  });
});

describe("rotated records", () => {
  test("the new token is saved with its values, and a login of a vendor CLI becomes our own", async () => {
    await seed("xai", "rt-a", { source: "local-cli", email: "a@example.com" });
    const base = record("rotated", { next: { refresh: "rt-b", access: "at-b", expires: 5_000, partial: false, extra: { plan: "pro" } } });
    expect(drain()).toMatchObject({ status: "drained", exit: 0, saved: 1, blocked: [] });
    expect(account().credential).toMatchObject({ refresh: "rt-b", access: "at-b", expires: 5_000, plan: "pro", email: "a@example.com", source: "oauth" });
    expect(readCredentialRecord(base).kind).toBe("absent");
    expect(credentialGrantSuccessor(base)).toBe(grant("xai", "rt-b"));
  });
  test("an unfinished one leaves an expired login that a normal refresh completes", async () => {
    await seed();
    record("rotated", { next: { refresh: "rt-b", access: "", expires: 0, partial: true } });
    expect(drain().status).toBe("drained");
    expect(account().credential).toMatchObject({ refresh: "rt-b", access: "", expires: 0 });
    expect(account().paused).toBeUndefined();
  });
  test("a logout stays and a newer login is kept", async () => {
    await seed();
    record("rotated");
    await saveCredential("xai", { access: "at-n", refresh: "rt-n", expires: 9_000, accountId: "user-1" });
    expect(drain()).toMatchObject({ status: "drained", saved: 0, blocked: [] });
    expect(account().credential.refresh).toBe("rt-n");
    writeFileSync(join(home, "auth.json"), "{}");
    await seed("kimi", "rt-k");
    record("rotated", { provider: "kimi", token: "rt-k" });
    writeFileSync(join(home, "auth.json"), "{}");
    expect(drain().status).toBe("drained");
    expect(read("auth.json")).toEqual({});
  });
  test("an answer that repeated the stored credential needs no save and blocks nothing", async () => {
    await seed();
    record("rotated", { next: { refresh: "rt-a", access: "at-a", expires: 1, partial: false } });
    expect(drain()).toMatchObject({ status: "drained", saved: 0, blocked: [] });
    record("rotated", { next: { refresh: "rt-a", access: "at-b", expires: 9, partial: false } });
    expect(drain()).toMatchObject({ status: "drained", saved: 1, blocked: [] });
    expect(account()).toMatchObject({ credential: { refresh: "rt-a", access: "at-b" } });
  });
  test("a new login that brought the used token back gets its successor, in its own or another account", async () => {
    await seed();
    record("rotated", { targets: [{ ...targetOf(), loginId: "another", baseGen: "0".repeat(64), identity: credentialStores().rows(issuer("xai"))[0]!.identity }] });
    expect(drain()).toMatchObject({ status: "drained", saved: 1, blocked: [] });
    expect(account().credential.refresh).toBe("rt-b");
    await seed("kimi", "rt-k");
    const row = credentialStores().rows(issuer("kimi"))[0]!;
    record("rotated", { provider: "kimi", token: "rt-k", targets: [{ ...targetOf("kimi"), account: "gone", identity: row.identity }] });
    expect(drain()).toMatchObject({ status: "drained", saved: 1, blocked: [] });
    expect(account("kimi").credential.refresh).toBe("rt-b");
  });
  test("the only copy of a new token stays while an unproven login holds the old one", async () => {
    await seed();
    const base = record("rotated", { targets: [{ ...targetOf(), account: "gone", identity: "someone" }] });
    for (let round = 0; round < 2; round += 1) {
      expect(drain()).toMatchObject({ status: "drained", saved: 0, blocked: [{ store: "auth", provider: "xai" }] });
      expect(readCredentialRecord(base)).toMatchObject({ record: { state: "rotated", next: { refresh: "rt-b" } } });
      expect(stored().paused).toBe(true);
    }
  });
  test("another account that replaced the login with the same token gets nothing, and neither does a second one like it", async () => {
    await seed();
    await seed("grok-legacy-oauth");
    const base = record("rotated", { targets: [{ ...targetOf(), loginId: "another", baseGen: "0".repeat(64), identity: "someone" }] });
    expect(drain()).toMatchObject({ status: "drained", saved: 0, blocked: [{ provider: "xai" }, { provider: "grok-legacy-oauth" }] });
    expect([account().credential.refresh, account("grok-legacy-oauth").credential.refresh]).toEqual(["rt-a", "rt-a"]);
    expect(readCredentialRecord(base)).toMatchObject({ record: { state: "rotated", next: { refresh: "rt-b" } } });
  });
  test("Claude accounts are told apart by the proof of their access token, never by a label", async () => {
    const proven = (access: string, uuid: string) => ({ access, accountId: "user-1", anthropicIdentity: bindAnthropicIdentity(access, uuid) });
    await seed("anthropic", "rt-a", proven("at-a", "user-1"));
    await seed("anthropic2", "rt-z", proven("at-z", "user-2"));
    writeFileSync(join(home, "auth.json"), readFileSync(join(home, "auth.json"), "utf8").replace('"rt-z"', '"rt-a"'));
    const identity = (provider: string) => credentialStores().rows(issuer("anthropic")).find(row => row.provider === provider)!.identity;
    const next = { refresh: "rt-b", access: "at-b", expires: 5_000, partial: false, extra: { anthropicIdentity: bindAnthropicIdentity("at-b", "user-1") } };
    record("rotated", { provider: "anthropic", next, targets: [{ ...targetOf("anthropic"), identity: identity("anthropic") }, { ...targetOf("anthropic2"), identity: identity("anthropic2") }] });
    expect(drain()).toMatchObject({ status: "drained", saved: 1, blocked: [{ provider: "anthropic2" }] });
    expect(["anthropic", "anthropic2"].map(provider => account(provider).credential.refresh)).toEqual(["rt-b", "rt-a"]);
  });
  test("a Claude answer is compared with the account in the record, also when the stored login lost its proof", async () => {
    await seed("anthropic", "rt-a");
    const target = { ...targetOf("anthropic"), identity: credentialIdentity(issuer("anthropic"), "user-1") };
    const answer = (uuid: string) => ({ refresh: "rt-b", access: "at-b", expires: 5_000, partial: false, extra: { anthropicIdentity: bindAnthropicIdentity("at-b", uuid) } });
    const base = record("rotated", { provider: "anthropic", targets: [target], next: answer("user-2") });
    expect(drain()).toMatchObject({ status: "drained", saved: 0, blocked: [{ provider: "anthropic" }] });
    expect(account("anthropic").credential.refresh).toBe("rt-a");
    expect(readCredentialRecord(base)).toMatchObject({ record: { state: "rotated", next: { refresh: "rt-b" } } });
    const read = readCredentialRecord(base);
    if (read.kind === "record") replaceCredentialRecord({ ...read.record, next: answer("user-1") });
    expect(drain()).toMatchObject({ status: "drained", saved: 1, blocked: [] });
  });
  test("a pool login that gets a used token is locked like any other", async () => {
    saveCodexAccountCredential("pool-1", { accessToken: "at-a", refreshToken: "rt-a", expiresAt: 1, chatgptAccountId: "org-1" });
    const row = credentialStores().rows(issuer("chatgpt")).find(entry => entry.store === "codex")!;
    record("rotated", { provider: "chatgpt", targets: [{ store: "codex", provider: "chatgpt", account: "pool-1", baseGen: row.generation, identity: row.identity }] });
    record("dispatched", { provider: "chatgpt", token: "rt-b", targets: [{ store: "codex", provider: "chatgpt", account: "gone", baseGen: 1 }] });
    expect(drain()).toMatchObject({ status: "drained", saved: 1, blocked: [{ store: "codex" }] });
    expect(read("codex-accounts.json")["pool-1"]).toMatchObject({ credential: { refreshToken: "rt-b" }, lastCodexValidationTerminal: true });
    expect(lastingLegacyLock(codexTokenLockPath("rt-b"))).toBe(grant("chatgpt", "rt-b"));
    expect(existsSync(codexTokenLockPath("rt-a"))).toBe(false);
  });
  const bearer = (token: string) => new Bun.CryptoHasher("sha256").update(token).digest("hex");
  const rejectedTwice = { sameBearer401State: { bearerFingerprint: bearer("at-a"), count: 2, rounds: ["r1", "r2"], rejected: "r0" } };
  const refused = (token: string) => ({ refreshGrantFailedFingerprint: bearer("codex-refresh-grant:" + token), refreshGrantFailedAt: 7, refreshGrantFailedCode: "invalid_grant" });
  const terminal = (code: string) => ({ lastCodexValidationStatus: "failed", lastCodexValidationError: "refresh_revoked", lastCodexValidationCode: code, lastCodexValidationTerminal: true });
  const mismatch = { access: "", expires: 0, partial: true, needsLogin: true };
  test.each([
    ["a token for another workspace", mismatch, {}],
    ["a token for another workspace after rejections", mismatch, { ...rejectedTwice, accessTokenGeneration: 1, codexValidationPending: true }],
    ["a new access token", { access: "at-b" }, { ...rejectedTwice, ...terminal("same_bearer_401"), accessTokenGeneration: 1 }],
    ["a new access token after a refused grant", { access: "at-b" }, { ...refused("rt-a"), ...terminal("invalid_grant") }],
    ["the same access token", { access: "at-a" }, { lastCodexValidatedAt: 5, lastCodexValidationStatus: "ok" }],
    ["the same access token, known since an earlier generation", { access: "at-a" }, { accessTokenGeneration: 1 }],
    ["the same access token that was rejected once", { access: "at-a" }, { sameBearer401State: { ...rejectedTwice.sameBearer401State, count: 1, rounds: ["r1"] } }],
    ["the same access token that was rejected twice", { access: "at-a" }, { ...rejectedTwice, ...terminal("same_bearer_401") }],
    ["the same access token with a named verdict", { access: "at-a" }, terminal("token_invalidated")],
    ["no access token yet", { access: "", expires: 0, partial: true }, rejectedTwice],
  ])("a pool account that gets %s ends as after a recovery by this version", async (_name, next, fields) => {
    const outcomes: unknown[] = [];
    for (const finish of [async () => { await recoverCredentialRecords(credentialStores()); }, async () => { expect(drain()).toMatchObject({ status: "drained", saved: 1, blocked: [] }); }]) {
      for (const name of ["codex-accounts.json", "credential-retired.sqlite"]) rmSync(join(home, name), { force: true });
      saveCodexAccountCredential("pool-1", { accessToken: "at-0", refreshToken: "rt-0", expiresAt: 1, chatgptAccountId: "org-1" });
      const store = read("codex-accounts.json"), before = { ...store["pool-1"], ...fields, quotaHistoryIdentity: "91304d84-8709-40bb-9ff3-73358fc8b6dd", generation: 4,
        refreshGrantFingerprint: bearer("codex-refresh-grant:rt-a"), credential: { accessToken: "at-a", refreshToken: "rt-a", expiresAt: 1, chatgptAccountId: "org-1" } };
      delete before.replacedAt;
      writeFileSync(join(home, "codex-accounts.json"), JSON.stringify({ "pool-1": before }));
      const row = credentialStores().rows(issuer("chatgpt")).find(entry => entry.store === "codex")!;
      const base = record("rotated", { provider: "chatgpt", targets: [{ store: "codex", provider: "chatgpt", account: "pool-1", baseGen: row.generation, identity: row.identity }],
        next: { refresh: "rt-b", expires: 5_000, partial: false, ...next } });
      await finish();
      expect(readCredentialRecord(base).kind).toBe("absent");
      outcomes.push(read("codex-accounts.json")["pool-1"]);
    }
    expect(outcomes[0]).toMatchObject({ generation: 5, credential: { refreshToken: "rt-b", accessToken: next.access } });
    expect(outcomes[1]).toEqual(outcomes[0]);
  });
  test.each([
    ["the shared refusals of its token, which came with the answer", "at-x", {}],
    ["the shared refusals of the token it keeps", "at-a", { sameBearer401State: { bearerFingerprint: bearer("at-a"), count: 1, rounds: ["r1"], rejected: "r1" } }],
    ["no refusals of a token it never had", "at-a", { sameBearer401State: { bearerFingerprint: bearer("at-wrong"), count: 2, rounds: ["r1", "r2"], rejected: "r2" } }],
    ["a damaged count", "at-a", { sameBearer401State: { bearerFingerprint: bearer("at-a"), count: 9, rounds: [7], rejected: "r1", activeClaim: { claimId: "x" } } }],
  ])("a pool account beside another one ends with %s as after a recovery by this version", async (_name, access, fields) => {
    const outcomes: unknown[] = [];
    for (const finish of [async () => { await recoverCredentialRecords(credentialStores()); }, async () => { expect(drain()).toMatchObject({ status: "drained", saved: 1, blocked: [] }); }]) {
      for (const name of ["codex-accounts.json", "credential-retired.sqlite"]) rmSync(join(home, name), { force: true });
      const entry = (refreshToken: string, accessToken: string, more: object) => ({ generation: 4, refreshGrantFingerprint: bearer("codex-refresh-grant:" + refreshToken), quotaHistoryIdentity: "91304d84-8709-40bb-9ff3-73358fc8b6dd",
        credential: { accessToken, refreshToken, expiresAt: 1, chatgptAccountId: "org-1" }, ...more });
      const other = _name.startsWith("the shared") ? { sameBearer401State: { bearerFingerprint: bearer(access), count: 2, rounds: ["r1", "r2"], rejected: "r2" } } : {};
      writeFileSync(join(home, "codex-accounts.json"), JSON.stringify({ "pool-0": entry("rt-0", access, other), "pool-1": entry("rt-a", "at-a", fields) }));
      const row = credentialStores().rows(issuer("chatgpt")).find(found => found.account === "pool-1")!;
      record("rotated", { provider: "chatgpt", targets: [credentialRecordTarget(row, row.grant)], next: { refresh: "rt-b", access, expires: 5_000, partial: false } });
      await finish();
      outcomes.push(read("codex-accounts.json"));
    }
    expect(outcomes[0]).toMatchObject({ "pool-1": { generation: 5, credential: { refreshToken: "rt-b", accessToken: access } } });
    expect(outcomes[1]).toEqual(outcomes[0]);
  });
  test.each([["org-1", "rt-b"], ["org-2", "rt-a"]] as const)("a token that Codex renewed itself before the record was updated reaches the pool only for the same account (%s)", async (workspace, expected) => {
    for (const finish of [async () => { await recoverCredentialRecords(credentialStores()); }, async () => { expect(drain().status).toBe("drained"); }]) {
      rmSync(join(home, "credential-retired.sqlite"), { force: true });
      saveCodexAccountCredential("pool-1", { accessToken: "at-a", refreshToken: "rt-a", expiresAt: 1, chatgptAccountId: "org-1" });
      const login = (access: string, refresh: string, account: string) => writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ tokens: { access_token: access, refresh_token: refresh, account_id: account } }));
      login("at-a", "rt-a", "org-1");
      const rows = credentialStores().rows(issuer("chatgpt"));
      expect(rows.map(row => row.store).sort()).toEqual(["codex", "native"]);
      const base = record("dispatched", { provider: "chatgpt", targets: rows.map(row => credentialRecordTarget(row, row.grant)) });
      login("at-b", "rt-b", workspace);
      await finish();
      const pool = readCodexAccountRecord("pool-1")!;
      expect(pool.credential!.refreshToken).toBe(expected);
      expect(JSON.parse(readFileSync(join(codexHome, "auth.json"), "utf8")).tokens.refresh_token).toBe("rt-b");
      // Either the list or the record stops the used token.
      if (expected === "rt-b") {
        expect([readCredentialRecord(base).kind, isCredentialGrantRetired(base), loadConfig().pausedCodexAccountIds ?? []]).toEqual(["absent", true, []]);
      } else expect(readCredentialRecord(base)).toMatchObject({ kind: "record", record: { state: "unknown" } });
      rmSync(join(home, "credential-wal"), { recursive: true, force: true });
    }
  });
  test("a native login's workspace comes from its JWT claims (including rollover) and its expiry from JWT exp in both recovery and drain", async () => {
    const jwt = (payload: Record<string, unknown>) => ["{}", JSON.stringify(payload), "sig"].map(p => Buffer.from(p).toString("base64url")).join(".");
    const user = { sub: "sub-1", email: "user@example.com" };
    const cases = [
      {
        name: "id_token org-2 overrides stale account_id org-1",
        tokens: { id_token: jwt({ ...user, "https://api.openai.com/auth": { chatgpt_account_id: "org-2", chatgpt_user_id: "u1" } }), access_token: "at-b", refresh_token: "rt-b", account_id: "org-1" },
        expectedRefresh: "rt-a", expectedExpires: 1,
      },
      {
        name: "omitted account_id falls back to JWT org-1 and carries JWT exp",
        tokens: { access_token: jwt({ exp: 4_000_000_000, "https://api.openai.com/auth": { chatgpt_account_id: "org-1" } }), refresh_token: "rt-b" },
        expectedRefresh: "rt-b", expectedExpires: 4_000_000_000_000,
      },
      {
        name: "same-user workspace rollover from org-1 to org-2 resolves org-2",
        tokens: {
          id_token: jwt({ ...user, "https://api.openai.com/auth": { chatgpt_account_id: "org-1", chatgpt_user_id: "u1" } }),
          access_token: jwt({ ...user, exp: 4_000_000_000, "https://api.openai.com/auth": { chatgpt_account_id: "org-2", chatgpt_user_id: "u1", chatgpt_plan_type: "team" } }),
          refresh_token: "rt-b", account_id: "org-2",
        },
        expectedRefresh: "rt-a", expectedExpires: 1,
      },
    ] as const;
    for (const c of cases) {
      for (const finish of [async () => { await recoverCredentialRecords(credentialStores()); }, async () => { expect(drain().status).toBe("drained"); }]) {
        rmSync(join(home, "credential-retired.sqlite"), { force: true });
        rmSync(join(home, "codex-accounts.json"), { force: true });
        saveCodexAccountCredential("pool-1", { accessToken: "at-a", refreshToken: "rt-a", expiresAt: 1, chatgptAccountId: "org-1" });
        writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ tokens: { access_token: "at-a", refresh_token: "rt-a", account_id: "org-1" } }));
        const rows = credentialStores().rows(issuer("chatgpt"));
        record("dispatched", { provider: "chatgpt", targets: rows.map(row => credentialRecordTarget(row, row.grant)) });
        writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ tokens: c.tokens }));
        await finish();
        const pool = readCodexAccountRecord("pool-1")!;
        expect([c.name, pool.credential!.refreshToken, pool.credential!.expiresAt]).toEqual([c.name, c.expectedRefresh, c.expectedExpires]);
        rmSync(join(home, "credential-wal"), { recursive: true, force: true });
      }
    }
  });
  test("an unreadable target entry without a refresh token, or an invalid githubCopilotHost, refuses and keeps the WAL record", async () => {
    // (a) codex-accounts.json target entry missing refreshToken (future format)
    saveCodexAccountCredential("pool-2", { accessToken: "at-a", refreshToken: "rt-a", expiresAt: 1, chatgptAccountId: "org-1" });
    const poolRow = credentialStores().rows(issuer("chatgpt"))[0]!;
    const poolBase = record("rotated", { provider: "chatgpt", targets: [credentialRecordTarget(poolRow, poolRow.grant)] });
    writeFileSync(join(home, "codex-accounts.json"), JSON.stringify({ "pool-2": { generation: 1, credential: { future: true } } }));
    expect(drain()).toMatchObject({ status: "recovery_required", reason: "store-unreadable" });
    expect(readCredentialRecord(poolBase)).toMatchObject({ kind: "record", record: { state: "rotated", next: { refresh: "rt-b" } } });
    rmSync(join(home, "credential-wal"), { recursive: true, force: true });
    rmSync(join(home, "codex-accounts.json"), { force: true });

    // (b) auth.json target entry missing refresh (future format)
    await seed("xai");
    const authRow = credentialStores().rows(issuer("xai"))[0]!;
    const authBase = record("rotated", { provider: "xai", targets: [credentialRecordTarget(authRow, authRow.grant)] });
    writeFileSync(join(home, "auth.json"), JSON.stringify({ xai: { activeAccountId: authRow.account, accounts: [{ id: authRow.account, credential: { future: true } }] } }));
    expect(drain()).toMatchObject({ status: "recovery_required", reason: "store-unreadable" });
    expect(readCredentialRecord(authBase)).toMatchObject({ kind: "record", record: { state: "rotated", next: { refresh: "rt-b" } } });
    rmSync(join(home, "credential-wal"), { recursive: true, force: true });

    // (c) github-copilot with invalid githubCopilotHost refuses; valid tenant host drains cleanly
    await seed("github-copilot");
    const ghRow = credentialStores().rows(issuer("github-copilot"))[0]!;
    const ghBase = record("rotated", { provider: "github-copilot", targets: [credentialRecordTarget(ghRow, ghRow.grant)] });
    const ghFile = read("auth.json");
    ghFile["github-copilot"].accounts[0].credential.githubCopilotHost = "https://evil.example.com/path";
    writeFileSync(join(home, "auth.json"), JSON.stringify(ghFile));
    expect(credentialStores().rows(issuer("github-copilot"))).toEqual([]);
    expect(drain()).toMatchObject({ status: "recovery_required", reason: "store-unreadable" });
    expect(readCredentialRecord(ghBase)).toMatchObject({ kind: "record", record: { state: "rotated", next: { refresh: "rt-b" } } });
    ghFile["github-copilot"].accounts[0].credential.githubCopilotHost = "acme.ghe.com";
    writeFileSync(join(home, "auth.json"), JSON.stringify(ghFile));
    expect(drain()).toMatchObject({ status: "drained", saved: 1 });
    expect(readCredentialRecord(ghBase).kind).toBe("absent");
  });
  test("a same-token workspace mismatch on a shared pool and native login drains cleanly without mutating native", () => {
    saveCodexAccountCredential("pool-1", { accessToken: "at-a", refreshToken: "rt-a", expiresAt: 1, chatgptAccountId: "org-1" });
    writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ tokens: { access_token: "at-a", refresh_token: "rt-a", account_id: "org-1" } }));
    const rows = credentialStores().rows(issuer("chatgpt"));
    const base = record("rotated", { provider: "chatgpt", targets: rows.map(row => credentialRecordTarget(row, row.grant)),
      next: { refresh: "rt-a", access: "", expires: 0, partial: true, needsLogin: true } });
    expect(drain()).toMatchObject({ status: "drained", saved: 1 });
    expect(readCredentialRecord(base).kind).toBe("absent");
    expect(readCodexAccountRecord("pool-1")).toMatchObject({ generation: 2, credential: { refreshToken: "rt-a", accessToken: "", expiresAt: 0 },
      lastCodexValidationTerminal: true, lastCodexValidationCode: "workspace_mismatch" });
    expect(JSON.parse(readFileSync(join(codexHome, "auth.json"), "utf8")).tokens).toMatchObject({ refresh_token: "rt-a", access_token: "at-a", account_id: "org-1" });
  });
  test("a pool account that this version cannot read either does not stop the drain", () => {
    saveCodexAccountCredential("pool-1", { accessToken: "at-a", refreshToken: "rt-a", expiresAt: 1, chatgptAccountId: "org-1" });
    const row = credentialStores().rows(issuer("chatgpt"))[0]!, store = read("codex-accounts.json");
    writeFileSync(join(home, "codex-accounts.json"), JSON.stringify({ ...store, damaged: { generation: 1, credential: { refreshToken: "" }, sameBearer401State: { bearerFingerprint: "abc", count: 1 } } }));
    record("rotated", { provider: "chatgpt", targets: [credentialRecordTarget(row, row.grant)] });
    expect(drain()).toMatchObject({ status: "drained", saved: 1 });
    expect(read("codex-accounts.json")["pool-1"].credential.refreshToken).toBe("rt-b");
  });
  test.each(["auth.json", "codex-accounts.json"])("a linked %s whose target is gone for now refuses and keeps the record", async name => {
    const provider = name === "auth.json" ? "kimi" : "chatgpt";
    if (provider === "kimi") await seed("kimi"); else saveCodexAccountCredential("pool-1", { accessToken: "at-a", refreshToken: "rt-a", expiresAt: 1, chatgptAccountId: "org-1" });
    const row = credentialStores().rows(issuer(provider))[0]!, base = record("rotated", { provider, targets: [credentialRecordTarget(row, row.grant)] });
    renameSync(join(home, name), join(tmp, "vault.json"));
    symlinkSync(join(tmp, "elsewhere.json"), join(home, name));
    expect(drain()).toMatchObject({ status: "recovery_required", reason: "store-unreadable" });
    expect(readCredentialRecord(base)).toMatchObject({ record: { state: "rotated", next: { refresh: "rt-b" } } });
    renameSync(join(tmp, "vault.json"), join(tmp, "elsewhere.json"));
    expect(drain()).toMatchObject({ status: "drained", saved: 1 });
  });
  test.each([["a pool account", "codex"], ["an auth.json account", "auth"], ["an auth.json account that is paused for older versions", "paused"]] as const)(
    "%s that has the answer already still gets its request for a login, by recovery and by the drain", async (_name, kind) => {
    for (const finish of [async () => { await recoverCredentialRecords(credentialStores()); }, async () => { expect(drain().status).toBe("drained"); }]) {
      for (const name of ["auth.json", "codex-accounts.json", "credential-retired.sqlite"]) rmSync(join(home, name), { force: true });
      const provider = kind === "codex" ? "chatgpt" : "cursor";
      if (kind === "codex") saveCodexAccountCredential("pool-1", { accessToken: "", refreshToken: "rt-a", expiresAt: 0, chatgptAccountId: "org-1" });
      else await seed(provider, "rt-a", { access: "", expires: 0 });
      if (kind === "paused") await setUsedTokenPauses([{ provider, accountId: account(provider).id, generation: credentialGeneration(account(provider).credential), paused: true }]);
      const row = credentialStores().rows(issuer(provider))[0]!;
      const base = record("rotated", { provider, targets: [credentialRecordTarget(row, row.grant)], next: { refresh: "rt-a", access: "", expires: 0, partial: true, needsLogin: true } });
      await finish();
      expect(readCredentialRecord(base).kind).toBe("absent");
      if (kind === "codex") expect(readCodexAccountRecord("pool-1")).toMatchObject({ lastCodexValidationTerminal: true, lastCodexValidationCode: "workspace_mismatch" });
      else expect([account(provider).needsReauth, stored(provider).needsReauth]).toEqual([true, true]);
    }
  });
  test.each([[undefined, undefined], ["verify_account", true]] as const)("the same credential again ends a request for a login, and one of kind %s stays %p", async (reason, left) => {
    for (const finish of [async () => { await recoverCredentialRecords(credentialStores()); }, async () => { expect(drain().status).toBe("drained"); }]) {
      rmSync(join(home, "auth.json"), { force: true });
      await seed("cursor");
      await markAccountNeedsReauthIfGeneration("cursor", account("cursor").id, credentialGeneration(account("cursor").credential), undefined, reason);
      const row = credentialStores().rows(issuer("cursor"))[0]!;
      const base = record("rotated", { provider: "cursor", targets: [credentialRecordTarget(row, row.grant)], next: { refresh: "rt-a", access: "at-a", expires: 1, partial: false } });
      await finish();
      expect([readCredentialRecord(base).kind, account("cursor").needsReauth]).toEqual(["absent", left]);
    }
  });
  const chatgptToken = (claims: unknown) => ["{}", JSON.stringify(claims), "s"].map(part => Buffer.from(part).toString("base64url")).join(".");
  const inWorkspace = (account: string) => chatgptToken({ exp: 4_000_000_000, "https://api.openai.com/auth": { chatgpt_account_id: account } });
  test.each([["another workspace", inWorkspace("org-2"), "rt-b"], ["another workspace, with the same refresh token", inWorkspace("org-2"), "rt-a"],
    ["the same workspace", inWorkspace("org-1"), "rt-b"], ["no workspace", "at-b", "rt-b"], ["nothing yet", "", "rt-b"]])(
    "a refresh of the native login that brought a token for %s ends in every store as after a recovery by this version", async (_name, access, refresh) => {
    await seed("chatgpt", "rt-a", { accountId: "org-1" });
    saveCodexAccountCredential("pool-1", { accessToken: "at-a", refreshToken: "rt-a", expiresAt: 1, chatgptAccountId: "org-1" });
    writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ last_refresh: "keep", tokens: { id_token: "id", access_token: "at-a", refresh_token: "rt-a", account_id: "org-1" } }));
    const files = [join(home, "auth.json"), join(home, "codex-accounts.json"), join(codexHome, "auth.json")], before = files.map(file => readFileSync(file, "utf8"));
    const outcomes: unknown[][] = [];
    for (const finish of [async () => { await recoverStoredCredentials(); }, async () => { expect(drain()).toMatchObject({ status: "drained", saved: 3, blocked: [] }); }]) {
      files.forEach((file, index) => writeFileSync(file, before[index]!));
      rmSync(join(home, "credential-retired.sqlite"), { force: true });
      const base = record("rotated", { provider: "chatgpt", targets: credentialStores().rows(issuer("chatgpt")).map(row => credentialRecordTarget(row, row.grant)),
        next: { refresh, access, expires: access ? 5_000 : 0, partial: access === "" } });
      await finish();
      expect(readCredentialRecord(base).kind).toBe("absent");
      outcomes.push(files.map(file => JSON.parse(readFileSync(file, "utf8"))));
    }
    const workspace = access === inWorkspace("org-2") ? "org-2" : "org-1";
    expect(outcomes[0]![2]).toMatchObject({ last_refresh: "keep", tokens: { refresh_token: refresh, access_token: access || "at-a", account_id: workspace } });
    expect(outcomes[0]![1]).toMatchObject({ "pool-1": { credential: { refreshToken: refresh, accessToken: workspace === "org-2" ? "" : access, chatgptAccountId: "org-1" } } });
    expect(outcomes[1]).toEqual(outcomes[0]!);
  });
  test("reads the workspace of a token like the runtime does", () => {
    const names = [undefined, "org-1", " org-1 ", "org-2", "", 7, null];
    const tokens = ["", "opaque", "a.b.c", "a..c", chatgptToken([]), chatgptToken(null), chatgptToken("x"), chatgptToken({ organizations: [{ id: "org-1" }] }),
      chatgptToken({ "https://api.openai.com/auth": "org-1" }), chatgptToken({ "https://api.openai.com/auth": {} }),
      ...names.flatMap(top => names.map(nested => chatgptToken({ ...(top === undefined ? {} : { chatgpt_account_id: top }),
        ...(nested === undefined ? {} : { "https://api.openai.com/auth": { chatgpt_account_id: nested } }) })))];
    for (const token of tokens) {
      expect([drainModule.namedWorkspace(token), drainModule.fitsWorkspace(token, "org-1")], token)
        .toEqual([explicitChatGptAccountId(token), bearerFitsWorkspace(token, "org-1")]);
    }
  });
  test("a file that cannot be written is named as the reason, and the next run finishes", async () => {
    await seed("nous", "rt-n");
    const base = record("dispatched", { provider: "nous", token: "rt-n" });
    writeFileSync(join(home, ".nous-refresh-intent"), "");
    expect(drain()).toMatchObject({ status: "recovery_required", reason: "write-failed" });
    expect(readCredentialRecord(base).kind).toBe("record");
    unlinkSync(join(home, ".nous-refresh-intent"));
    expect(drain()).toMatchObject({ status: "drained", blocked: [{ provider: "nous" }] });
  });
  test("the end of a Cursor session survives a pause that was there for the old token", async () => {
    await seed("cursor", "rt-a");
    await setUsedTokenPauses([{ provider: "cursor", accountId: account("cursor").id, generation: credentialGeneration(account("cursor").credential), paused: true }]);
    record("rotated", { provider: "cursor", next: { refresh: "rt-b", access: "", expires: 0, partial: true, needsLogin: true } });
    expect(drain()).toMatchObject({ status: "drained", saved: 1 });
    expect(stored("cursor")).toMatchObject({ needsReauth: true, credential: { refresh: "rt-b" } });
    expect([stored("cursor").paused, stored("cursor").pauseRevision]).toEqual([undefined, undefined]);
  });
  test("a refusal leaves the lasting lock of a used token, and a drain removes one that nothing needs", async () => {
    const lock = codexTokenLockPath("rt-a"), config = readFileSync(join(home, "config.json"), "utf8");
    saveCodexAccountCredential("pool-1", { accessToken: "at-a", refreshToken: "rt-a", expiresAt: 1, chatgptAccountId: "org-1" });
    retireCredentialGrant(grant("chatgpt", "rt-a"), null);
    await blockUsedTokens();
    unlinkSync(join(home, "config.json"));
    expect(drain()).toMatchObject({ status: "recovery_required", reason: "store-unreadable" });
    expect(lastingLegacyLock(lock)).toBe(grant("chatgpt", "rt-a"));
    writeFileSync(join(home, "config.json"), config);
    expect(drain().status).toBe("drained");
    expect(lastingLegacyLock(lock)).toBe(grant("chatgpt", "rt-a"));
    // The process ended after it had made the lock and before it wrote its record, so this token is unused.
    saveCodexAccountCredential("pool-1", { accessToken: "at-c", refreshToken: "rt-c", expiresAt: 1, chatgptAccountId: "org-1" });
    blockTokenLock(codexTokenLockPath("rt-c"), grant("chatgpt", "rt-c"));
    expect(drain().status).toBe("drained");
    expect(existsSync(codexTokenLockPath("rt-c"))).toBe(false);
  });
  test("the lock of a refresh that still runs is never taken, however old it looks", async () => {
    await seed();
    saveCodexAccountCredential("pool-1", { accessToken: "at-c", refreshToken: "rt-c", expiresAt: 1, chatgptAccountId: "org-1" });
    retireCredentialGrant(grant("xai", "rt-old"), null);
    const old = Date.now() - 3_600_000;
    for (const [path, token, kept] of [[getAuthRefreshIntentLockPath("xai", account().id), grant("xai", "rt-a"), 0], [codexTokenLockPath("rt-c"), grant("chatgpt", "rt-c"), 1]] as const) {
      const lease = await acquireCredentialLease(token);
      const content = JSON.stringify({ version: 1, ownerId: "running", pid: process.pid, createdAt: old, acquiredAt: old, kept, grant: token }) + "\n";
      writeFileSync(path, content);
      utimesSync(path, new Date(old), new Date(old));
      try {
        expect(drain()).toMatchObject({ status: "recovery_required", reason: "login-busy" });
        expect(readFileSync(path, "utf8")).toBe(content);
      } finally { lease.release(); }
      expect(drain().status).toBe("drained");
      expect(existsSync(path)).toBe(false);
    }
  });
  test("a chain of unchecked Claude tokens that ended without a usable one asks for a login and keeps the token of another account", async () => {
    await seed("anthropic");
    const target = targetOf("anthropic"), heldGrant = grant("anthropic", "rt-a");
    const first = record("rotated", { provider: "anthropic", next: { refresh: "rt-b", access: "", expires: 0, partial: true, unverified: true } });
    const second = record("unknown", { provider: "anthropic", token: "rt-b", targets: [{ ...target, heldGrant }], next: { refresh: "rt-foreign", access: "", expires: 0, partial: true } });
    expect(drain()).toMatchObject({ status: "drained", blocked: [{ provider: "anthropic" }] });
    expect(readCredentialRecord(first)).toMatchObject({ record: { state: "unknown", next: null } });
    expect(readCredentialRecord(second)).toMatchObject({ record: { state: "unknown", next: { refresh: "rt-foreign" } } });
    expect(readdirSync(home).some(name => name.startsWith("auth.refresh.anthropic.") && name.endsWith(".lock.json"))).toBe(true);
    // This version asks for the login as well, once it runs again.
    expect(account("anthropic").needsReauth).toBe(true);
  });
  test.each([[1, "absent", undefined], [Date.now() + 3_600_000, "record", true]] as const)("an unchecked Claude answer that kept its token and expires at %p leaves its record %s", async (expires, kind, paused) => {
    await seed("anthropic");
    const base = record("rotated", { provider: "anthropic", next: { refresh: "rt-a", access: "at-b", expires, partial: false, unverified: true } });
    expect(drain()).toMatchObject({ status: "drained", saved: 0, blocked: paused ? [{ provider: "anthropic" }] : [] });
    expect([readCredentialRecord(base).kind, stored("anthropic").paused, isCredentialGrantRetired(base)]).toEqual([kind, paused, false]);
  });
  test("a targetless chain whose last token is stored ends completely", async () => {
    await seed("xai", "rt-c");
    const first = record("rotated", { targets: [], origin: "cli" });
    const second = record("rotated", { token: "rt-b", targets: [], origin: "cli", next: { refresh: "rt-c", access: "at-c", expires: 5_000, partial: false } });
    expect(drain()).toMatchObject({ status: "drained", blocked: [] });
    expect([first, second].map(entry => readCredentialRecord(entry).kind)).toEqual(["absent", "absent"]);
  });
  test.each([["signs in", true], ["signs out", false]] as const)("a Codex that %s while the files are written keeps its own result", (_name, login) => {
    const path = join(codexHome, "auth.json"), text = (refresh: string) => JSON.stringify({ tokens: { access_token: "at-" + refresh, refresh_token: refresh, account_id: "org-1" } });
    writeFileSync(path, text("rt-a"));
    const row = credentialStores().rows(issuer("chatgpt")).find(entry => entry.store === "native")!;
    const base = record("rotated", { provider: "chatgpt", targets: [{ store: "native", provider: "chatgpt", account: row.account, baseGen: row.generation, identity: row.identity }] });
    // Codex knows nothing of our locks. Its write lands right before the first rename in its directory.
    const preload = join(tmp, "codex-writes.mjs");
    writeFileSync(preload, "import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; const real = fs.closeSync, path = " + JSON.stringify(path) + "; let done = false;"
      + "fs.closeSync = fd => { real(fd); if (done || !fs.readdirSync(" + JSON.stringify(codexHome) + ").some(name => name.endsWith('.tmp'))) return; done = true;"
      + (login ? "fs.writeFileSync(path, " + JSON.stringify(text("rt-login")) + ");" : "fs.unlinkSync(path);") + " }; syncBuiltinESMExports();");
    const run = Bun.spawnSync([process.execPath, "--no-env-file", "--preload", preload, PROGRAM, home, codexHome, ...SYSTEM], { cwd: tmp, stdout: "pipe", stderr: "pipe" });
    expect(existsSync(path) ? readFileSync(path, "utf8") : null).toBe(login ? text("rt-login") : null);
    expect(JSON.parse(run.stdout.toString())).toMatchObject({ status: "recovery_required", reason: "login-busy" });
    expect(readdirSync(codexHome).filter(name => name.endsWith(".tmp"))).toEqual([]);
    expect(readCredentialRecord(base)).toMatchObject({ record: { state: "rotated", next: { refresh: "rt-b" } } });
    // The next run decides from what is there now.
    expect(drain().status).toBe("drained");
    expect(existsSync(path) ? readFileSync(path, "utf8") : null).toBe(login ? text("rt-login") : null);
  });
  test("another account in the native login with the same two tokens gets nothing", () => {
    const login = (account: string) => writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ tokens: { access_token: "at-a", refresh_token: "rt-a", account_id: account } }));
    login("org-1");
    const row = credentialStores().rows(issuer("chatgpt")).find(entry => entry.store === "native")!;
    const base = record("rotated", { provider: "chatgpt", targets: [{ store: "native", provider: "chatgpt", account: row.account, baseGen: row.generation, identity: row.identity }] });
    login("org-2");
    expect(drain()).toMatchObject({ status: "recovery_required", reason: "native-login" });
    expect(JSON.parse(readFileSync(join(codexHome, "auth.json"), "utf8")).tokens.refresh_token).toBe("rt-a");
    expect(readCredentialRecord(base)).toMatchObject({ record: { state: "rotated", next: { refresh: "rt-b" } } });
    login("org-1");
    expect(drain()).toMatchObject({ status: "drained", saved: 1 });
  });
  test("the token of an answer for another account stays in its record", async () => {
    await seed();
    const base = record("unknown", { next: { refresh: "rt-foreign", access: "", expires: 0, partial: true } });
    expect(drain()).toMatchObject({ status: "drained", saved: 0, blocked: [{ store: "auth", provider: "xai" }] });
    expect(readCredentialRecord(base)).toMatchObject({ record: { state: "unknown", next: { refresh: "rt-foreign" } } });
    expect(account().credential.refresh).toBe("rt-a");
  });
  test("a result that was used up already is never saved", async () => {
    await seed();
    record("rotated");
    retireCredentialGrant(grant("xai", "rt-b"), grant("xai", "rt-c"));
    expect(drain()).toMatchObject({ status: "drained", saved: 0, blocked: [{ store: "auth", provider: "xai" }] });
    expect(stored()).toMatchObject({ needsReauth: true, paused: true, credential: { refresh: "rt-a" } });
  });
});

describe("unknown outcomes", () => {
  test.each(["dispatched", "unknown"] as const)("a %s record blocks its login twice and stays", async state => {
    await seed();
    const base = record(state);
    const result = drain();
    expect(result).toMatchObject({ status: "drained", exit: 0, blocked: [{ store: "auth", provider: "xai" }] });
    expect(result.output).not.toContain("rt-a");
    expect(result.output).not.toContain(base);
    expect(stored()).toMatchObject({ needsReauth: true, paused: true, pauseDetails: { reason: "account_permission_denied" } });
    expect([account().paused, account().needsReauth]).toEqual([undefined, true]);
    expect(readCredentialRecord(base)).toMatchObject({ kind: "record", record: { state: "unknown" } });
    const after = snapshot();
    expect(drain().status).toBe("drained");
    expect(snapshot()).toEqual(after);
  });
  test("every other holder of the token is blocked too, also without a record", async () => {
    await seed("xai", "rt-a");
    await seed("grok-legacy-oauth", "rt-a");
    await seed("kimi", "rt-k");
    retireCredentialGrant(grant("xai", "rt-a"), null);
    expect(drain().status).toBe("drained");
    expect([stored("xai").paused, stored("grok-legacy-oauth").paused, stored("kimi").paused]).toEqual([true, true, undefined]);
  });
  test("a vendor CLI token with an unknown outcome also blocks the stored one behind it", async () => {
    await seed("kiro", "rt-a");
    record("dispatched", { provider: "kiro", token: "rt-cli", targets: [{ ...targetOf("kiro"), heldGrant: grant("kiro", "rt-a") }] });
    expect(drain()).toMatchObject({ status: "drained", blocked: [{ store: "auth", provider: "kiro" }] });
    expect(stored("kiro").paused).toBe(true);
    expect(isCredentialGrantRetired(grant("kiro", "rt-a"))).toBe(true);
  });
  test("the login behind a CLI token is found after another access token was stored", async () => {
    await seed("kiro", "rt-a");
    const target = { ...targetOf("kiro"), heldGrant: grant("kiro", "rt-a") };
    record("dispatched", { provider: "kiro", token: "rt-cli", targets: [target] });
    const auth = read("auth.json");
    auth.kiro.accounts[0].credential.access = "at-other";
    writeFileSync(join(home, "auth.json"), JSON.stringify(auth));
    expect(drain()).toMatchObject({ status: "drained", blocked: [{ store: "auth", provider: "kiro" }] });
    expect(stored("kiro").paused).toBe(true);
  });
  test("a CLI result reaches the login behind it after another access token was stored", async () => {
    await seed("kiro", "rt-a");
    const target = { ...targetOf("kiro"), heldGrant: grant("kiro", "rt-a") };
    record("rotated", { provider: "kiro", token: "rt-cli", targets: [target] });
    const auth = read("auth.json");
    auth.kiro.accounts[0].credential.access = "at-other";
    writeFileSync(join(home, "auth.json"), JSON.stringify(auth));
    expect(drain()).toMatchObject({ status: "drained", saved: 1 });
    expect(account("kiro").credential.refresh).toBe("rt-b");
  });
  test("a login that gets the token after the locks were chosen stops the drain, and the next one blocks it", async () => {
    saveCodexAccountCredential("pool-1", { accessToken: "at-a", refreshToken: "rt-other", expiresAt: 1, chatgptAccountId: "org-1" });
    const base = record("dispatched", { provider: "chatgpt", targets: [{ store: "codex", provider: "chatgpt", account: "gone", baseGen: 1 }] });
    const config = new Database(join(home, "config-mutation.sqlite"));
    config.exec("BEGIN IMMEDIATE");
    // The program has every lock file now and waits for the configuration.
    const child = Bun.spawn([process.execPath, "--no-env-file", PROGRAM, home, codexHome, ...SYSTEM], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    for (const until = Date.now() + 10_000; !existsSync(join(home, "auth.store.lock")) && Date.now() < until;) await Bun.sleep(5);
    const accounts = read("codex-accounts.json");
    (function replace(value: Record<string, unknown>) {
      for (const [key, entry] of Object.entries(value)) {
        if (entry === "rt-other") value[key] = "rt-a";
        else if (entry && typeof entry === "object") replace(entry as Record<string, unknown>);
      }
    })(accounts);
    writeFileSync(join(home, "codex-accounts.json"), JSON.stringify(accounts));
    config.exec("ROLLBACK"); config.close();
    expect(JSON.parse(await new Response(child.stdout).text())).toMatchObject({ status: "recovery_required", reason: "login-busy" });
    expect(readCredentialRecord(base)).toMatchObject({ kind: "record", record: { state: "dispatched" } });
    expect(drain()).toMatchObject({ status: "drained", blocked: [{ store: "codex", provider: "chatgpt" }] });
  });
  test("a pool login with a used token is refused while the drain works on that token", async () => {
    const base = record("dispatched", { provider: "chatgpt", targets: [{ store: "auth", provider: "chatgpt", account: "gone", baseGen: "x" }] });
    const path = codexTokenLockPath("rt-a"), old = Date.now() - 120_000;
    writeFileSync(path, JSON.stringify({ version: 1, ownerId: "dead", pid: 1, createdAt: old, acquiredAt: old, kept: 0, grant: base }) + "\n");
    utimesSync(path, new Date(old), new Date(old));
    // The drain takes the leases first and the lock files later.
    const lease = await acquireCredentialLease(base);
    const login = () => saveCodexAccountCredential("pool-1", { accessToken: "at", refreshToken: "rt-a", expiresAt: 1, chatgptAccountId: "org-2" });
    try { expect(login).toThrow(CredentialLeaseBusyError); } finally { lease.release(); }
    expect(readCodexAccountRecord("pool-1")).toBeNull();
    login();
    // A refused drain leaves the block that the login brought.
    writeFileSync(join(codexHome, "auth.json"), "{ damaged");
    expect(drain().status).toBe("recovery_required");
    expect(lastingLegacyLock(path)).toBe(base);
  });
  test("a refresh that starts while the drain waits for another one keeps its record and its new token", async () => {
    await seed();
    const running = grant("xai", "rt-a");
    for (const ending of ["still running", "killed after the new token arrived"] as const) {
      const earlier = await acquireCredentialLease(record("dispatched", { provider: "kimi", token: ending, targets: [{ store: "auth", provider: "kimi", account: "gone", baseGen: "x" }] }));
      const child = Bun.spawn([process.execPath, "--no-env-file", PROGRAM, home, codexHome, ...SYSTEM], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
      // It has listed the records once it holds the lock before that, and waits for the lease above.
      for (const until = Date.now() + 10_000; Date.now() < until;) {
        const ledger = new Database(join(home, "spend-ledger-owner.sqlite"), { create: true });
        try { ledger.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE; ROLLBACK"); } catch { break; } finally { ledger.close(); }
        await Bun.sleep(5);
      }
      await Bun.sleep(200);
      const lease = await acquireCredentialLease(running);
      record("dispatched", ending === "still running" ? { targets: [], origin: "import" } : {});
      earlier.release();
      await Bun.sleep(300);
      if (ending !== "still running") {
        const read = readCredentialRecord(running);
        if (read.kind === "record") replaceCredentialRecord({ ...read.record, state: "rotated", next: { refresh: "rt-b", access: "at-b", expires: 5_000, partial: false } });
        lease.release();
      }
      const result = JSON.parse(await new Response(child.stdout).text());
      if (ending === "still running") {
        expect(result).toMatchObject({ status: "recovery_required", reason: "login-busy" });
        expect([readCredentialRecord(running).kind, isCredentialGrantRetired(running)]).toEqual(["record", false]);
        lease.release();
        unlinkSync(credentialRecordPath(running));
      } else {
        expect(result.status).toBe("drained");
        expect([account().credential.refresh, account().needsReauth]).toEqual(["rt-b", undefined]);
      }
    }
  });
  test("a login from before multiple accounts gets the new token, or its block, like any other", async () => {
    for (const state of ["rotated", "dispatched"] as const) {
      writeFileSync(join(home, "auth.json"), JSON.stringify({ xai: { access: "at-a", refresh: state + "-a", expires: 1, accountId: "org-1" } }));
      const base = record(state, { token: state + "-a" });
      expect(drain()).toMatchObject(state === "rotated" ? { status: "drained", saved: 1, blocked: [] } : { status: "drained", blocked: [{ provider: "xai" }] });
      expect(stored()).toMatchObject(state === "rotated" ? { credential: { refresh: "rt-b", access: "at-b", accountId: "org-1" } } : { paused: true, needsReauth: true, credential: { refresh: "dispatched-a" } });
      expect([account().credential.refresh, readCredentialRecord(base).kind]).toEqual(state === "rotated" ? ["rt-b", "absent"] : ["dispatched-a", "record"]);
    }
  });
  test.each(["", 123])("such a login with the account ID %j is found under its email address", async accountId => {
    writeFileSync(join(home, "auth.json"), JSON.stringify({ xai: { access: "at-a", refresh: "rt-a", expires: 1, accountId, email: "u@example.com" } }));
    const { id } = account(), base = record("rotated");
    expect(drain()).toMatchObject({ status: "drained", saved: 1, blocked: [] });
    expect([account().id, account().credential.refresh, readCredentialRecord(base).kind]).toEqual([id, "rt-b", "absent"]);
  });
  test("Anthropic and Nous also get the note that older versions read", async () => {
    await seed("anthropic", "rt-a");
    await seed("nous", "rt-n");
    record("dispatched", { provider: "anthropic" });
    record("dispatched", { provider: "nous", token: "rt-n" });
    expect(drain().status).toBe("drained");
    const intents = readdirSync(home).filter(name => name.startsWith("auth.refresh.anthropic.") && name.endsWith(".lock.json"));
    expect(intents).toHaveLength(1);
    expect(read(intents[0]!)).toMatchObject({ version: 1, provider: "anthropic", accountId: account("anthropic").id, generation: credentialGeneration(account("anthropic").credential) });
    expect(read(intents[0]!).uncertain).toBeUndefined();
    const nous = readdirSync(join(home, ".nous-refresh-intent"));
    expect(nous).toHaveLength(1);
    expect(read(join(".nous-refresh-intent", nous[0]!))).toMatchObject({ status: "uncertain" });
  });
  test("a new login ends the pause of the drain, and only that one", async () => {
    await seed("xai", "rt-a");
    await seed("kimi", "rt-k");
    saveCodexAccountCredential("pool-1", { accessToken: "at", refreshToken: "rt-c", expiresAt: 1, chatgptAccountId: "org-1" });
    await setAccountPaused("kimi", account("kimi").id, true);
    for (const [provider, token] of [["xai", "rt-a"], ["kimi", "rt-k"], ["chatgpt", "rt-c"]] as const) retireCredentialGrant(grant(provider, token), null);
    expect(drain().status).toBe("drained");
    const lock = readdirSync(home).find(name => /^codex-refresh-.*\.lock$/.test(name))!;
    expect(lastingLegacyLock(join(home, lock))).toBe(grant("chatgpt", "rt-c"));
    await liftDrainPauses();
    expect(stored("xai").paused).toBe(true);
    expect(loadConfig().pausedCodexAccountIds).toEqual(["pool-1"]);
    await seed("xai", "rt-new");
    await seed("kimi", "rt-new-k");
    saveCodexAccountCredential("pool-1", { accessToken: "at", refreshToken: "rt-new-c", expiresAt: 1, chatgptAccountId: "org-1" });
    await liftDrainPauses();
    expect(stored("xai").paused).toBeUndefined();
    expect(account("kimi").paused).toBe(true);
    expect(loadConfig().pausedCodexAccountIds ?? []).toEqual([]);
    await blockUsedTokens();
    expect(existsSync(join(home, lock))).toBe(false);
    expect(read("credential-drain-journal.json")).toEqual({ v: 1, pauses: [] });
  });
  test("a removed account does not keep the pause of another one", async () => {
    for (const [id, token] of [["pool-1", "rt-1"], ["pool-2", "rt-2"], ["pool-3", "rt-3"]] as const) {
      saveCodexAccountCredential(id, { accessToken: "at", refreshToken: token, expiresAt: 1, chatgptAccountId: "org-1" });
      retireCredentialGrant(grant("chatgpt", token), null);
    }
    expect(drain().status).toBe("drained");
    expect(loadConfig().pausedCodexAccountIds).toEqual(["pool-1", "pool-2", "pool-3"]);
    tombstoneCodexAccount("pool-1");
    saveCodexAccountCredential("pool-2", { accessToken: "at", refreshToken: "rt-new", expiresAt: 1, chatgptAccountId: "org-1" });
    await liftDrainPauses();
    expect(loadConfig().pausedCodexAccountIds).toEqual(["pool-3"]);
    expect(read("credential-drain-journal.json").pauses).toMatchObject([{ account: "pool-3" }]);
  });
  test("an account that cannot be read keeps the pause of the drain", async () => {
    saveCodexAccountCredential("pool-1", { accessToken: "at", refreshToken: "rt-c", expiresAt: 1, chatgptAccountId: "org-1" });
    retireCredentialGrant(grant("chatgpt", "rt-c"), null);
    expect(drain().status).toBe("drained");
    const journal = read("credential-drain-journal.json"), good = readFileSync(join(home, "codex-accounts.json"), "utf8");
    expect(journal.pauses).toHaveLength(1);
    const newer = JSON.parse(good);
    newer["pool-1"].generation = "of a newer version";
    for (const content of ["{ damaged", JSON.stringify(newer)]) {
      writeFileSync(join(home, "codex-accounts.json"), content);
      await liftDrainPauses();
      expect([loadConfig().pausedCodexAccountIds, read("credential-drain-journal.json")]).toEqual([["pool-1"], journal]);
    }
  });
  test("a pause that the user set after resuming the account survives the new login", async () => {
    await seed("xai", "rt-a");
    saveCodexAccountCredential("pool-1", { accessToken: "at", refreshToken: "rt-c", expiresAt: 1, chatgptAccountId: "org-1" });
    for (const [provider, token] of [["xai", "rt-a"], ["chatgpt", "rt-c"]] as const) retireCredentialGrant(grant(provider, token), null);
    expect(drain().status).toBe("drained");
    expect(loadConfig().codexAccountPauseState?.["pool-1"]?.details?.reason).toBe("account_permission_denied");
    for (const paused of [false, true]) {
      await setAccountPaused("xai", account("xai").id, paused);
      mutatePersistedConfig(config => { setCodexAccountPaused(config, "pool-1", paused); return { changed: true, value: undefined }; });
    }
    await seed("xai", "rt-new");
    saveCodexAccountCredential("pool-1", { accessToken: "at", refreshToken: "rt-new-c", expiresAt: 1, chatgptAccountId: "org-1" });
    await liftDrainPauses();
    expect(account("xai").paused).toBe(true);
    expect(loadConfig().pausedCodexAccountIds).toEqual(["pool-1"]);
    expect(read("credential-drain-journal.json")).toEqual({ v: 1, pauses: [] });
  });
  test("a Codex pool login without a configuration file cannot be protected", () => {
    saveCodexAccountCredential("pool-1", { accessToken: "at", refreshToken: "rt-c", expiresAt: 1, chatgptAccountId: "org-1" });
    retireCredentialGrant(grant("chatgpt", "rt-c"), null);
    rmSync(join(home, "config.json"));
    expect(drain()).toMatchObject({ status: "recovery_required", reason: "store-unreadable", exit: 3 });
    expect(readCodexAccountRecord("pool-1")?.lastCodexValidationTerminal).toBeUndefined();
  });
});

describe("refusals change nothing", () => {
  async function refused(reason: string): Promise<void> {
    const before = snapshot();
    expect(drain()).toMatchObject({ status: "recovery_required", reason, exit: 3 });
    expect(snapshot()).toEqual(before);
  }
  test("a damaged or newer record", async () => {
    await seed();
    const base = record("dispatched"), path = credentialRecordPath(base), content = readFileSync(path, "utf8");
    writeFileSync(path, "{");
    await refused("record-unreadable");
    writeFileSync(path, content.replace('"v":1', '"v":2'));
    await refused("record-newer");
    expect(existsSync(path)).toBe(true);
  });
  test("a damaged credential file", async () => {
    await seed();
    record("rotated");
    writeFileSync(join(home, "codex-accounts.json"), "{");
    await refused("store-unreadable");
  });
  test("a damaged list of used tokens", async () => {
    await seed();
    writeFileSync(join(home, "credential-retired.sqlite"), "not a database".repeat(100));
    await refused("retired-list-unreadable");
  });
  test("a login that waits for its import", () => {
    record("rotated", { targets: [], origin: "cli" });
    expect(drain()).toMatchObject({ status: "recovery_required", reason: "import-pending" });
  });
  test("a targetless WAL chain ending in a same-token rotated or expired unverified record refuses import-pending and keeps the successor", () => {
    for (const tail of [
      { refresh: "rt-b", access: "at-b2", expires: 9_000, partial: false },
      { refresh: "rt-b", access: "at-b2", expires: 1, partial: false, unverified: true },
    ]) {
      rmSync(join(home, "credential-wal"), { recursive: true, force: true });
      const gA = record("rotated", { targets: [], origin: "cli", token: "rt-a", next: { refresh: "rt-b", access: "at-b", expires: 9_000, partial: false } });
      const gB = record("rotated", { targets: [], origin: "cli", token: "rt-b", next: tail });
      expect(drain()).toMatchObject({ status: "recovery_required", reason: "import-pending" });
      expect(readCredentialRecord(gA)).toMatchObject({ kind: "record", record: { state: "rotated", next: { refresh: "rt-b" } } });
      expect(readCredentialRecord(gB).kind).toBe("record");
    }
  });
  test("a vendor CLI login with an unknown outcome, while an uploaded one is done", () => {
    const cli = record("dispatched", { targets: [], origin: "cli" });
    expect(drain()).toMatchObject({ status: "recovery_required", reason: "import-unknown" });
    rmSync(credentialRecordPath(cli));
    const upload = record("dispatched", { targets: [], origin: "import" });
    expect(drain().status).toBe("drained");
    expect(isCredentialGrantRetired(upload)).toBe(true);
    expect(readCredentialRecord(upload).kind).toBe("absent");
  });
  test("a native login in another CODEX_HOME", () => {
    const other = join(tmp, "other-codex-auth.json");
    writeFileSync(other, "{}");
    record("rotated", { provider: "chatgpt", targets: [{ store: "native", provider: "chatgpt", account: other, baseGen: "g" }] });
    expect(drain()).toMatchObject({ status: "recovery_required", reason: "other-codex-home" });
  });
  test.each([["home-lease.sqlite", "home-busy"], ["spend-ledger-owner.sqlite", "home-busy"], ["lease", "login-busy"]])("another process holds %s", async (name, reason) => {
    await seed();
    const base = record("rotated");
    mkdirSync(join(home, "credential-lease"), { recursive: true });
    const holder = new Database(join(home, name === "lease" ? join("credential-lease", base + ".sqlite") : name), { create: true });
    holder.exec("BEGIN EXCLUSIVE");
    try { await refused(reason); } finally { holder.close(); }
    expect(drain().status).toBe("drained");
  });
});

describe("the updater", () => {
  const messages: string[] = [];
  const say = (line: string) => { messages.push(line); };
  beforeEach(() => { messages.length = 0; });

  test("starts nothing for a home that never exchanged a token", () => {
    expect(credentialDrainNeeded(home)).toBe(false);
    expect(drainForDowngrade({ home, codexHome, say, bun: () => { throw new Error("asked for Bun"); } })).toBeNull();
  });
  test("needs the drain once a record or the list exists", async () => {
    await seed();
    const base = record("dispatched");
    expect(credentialDrainNeeded(home)).toBe(true);
    rmSync(credentialRecordPath(base));
    expect(credentialDrainNeeded(home)).toBe(false);
    retireCredentialGrant(base, null);
    expect(credentialDrainNeeded(home)).toBe(true);
  });
  test.skipIf(process.platform === "win32")("finds the Codex home of the Windows profile under WSL, like the runtime does", () => {
    const profile = join(tmp, "Users", "me", ".codex"), usersRoot = "/mnt/c/Users";
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "config.toml"), "");
    writeFileSync(join(profile, "auth.json"), JSON.stringify({ tokens: { refresh_token: "rt-c", access_token: "x" } }));
    retireCredentialGrant(grant("chatgpt", "rt-c"), null);
    // The launcher is plain Node, and this machine has no Windows drive. Only its paths are redirected.
    const script = "import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';"
      + "const root = " + JSON.stringify(usersRoot) + ", to = " + JSON.stringify(join(tmp, "Users")) + ", wsl = '/etc/wsl.conf';"
      + "for (const name of ['existsSync', 'statSync', 'readdirSync', 'realpathSync', 'readFileSync']) { const real = fs[name];"
      + " fs[name] = (path, ...rest) => { if (path === wsl) throw Object.assign(new Error('none'), { code: 'ENOENT' });"
      + " return real(typeof path === 'string' && path.startsWith(root) ? to + path.slice(root.length) : path, ...rest); }; }"
      + "syncBuiltinESMExports();"
      + "const { drainForDowngrade } = await import(" + JSON.stringify(pathToFileURL(repoPath("src/update/credential-drain.mjs")).href) + ");"
      + "console.log(JSON.stringify(drainForDowngrade({ home: " + JSON.stringify(home) + ", bun: () => " + JSON.stringify(process.execPath) + ", say() {} })));";
    const { CODEX_HOME: _codex, USERPROFILE: _profile, ...env } = process.env;
    const answer = Bun.spawnSync([Bun.which("node")!, "--input-type=module", "-e", script], { env: { ...env, HOME: join(tmp, "linux"), WSL_DISTRO_NAME: "Ubuntu" } });
    expect(answer.stderr.toString()).toBe("");
    // The login there holds a used token, which the older version would send.
    expect(JSON.parse(answer.stdout.toString())).toContain("codex login");
  });
  test("uses the default Codex home and names the providers of blocked logins", async () => {
    codexHome = join(tmp, ".codex");
    mkdirSync(codexHome);
    writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ tokens: { refresh_token: "rt-c", access_token: "x" } }));
    retireCredentialGrant(grant("chatgpt", "rt-c"), null);
    // The home directory comes from the account of the user, so the program is asked with the resolved path.
    process.env.CODEX_HOME = codexHome;
    expect(drainForDowngrade({ home, say, bun: () => process.execPath })).toContain("codex login");
    rmSync(join(codexHome, "auth.json"));
    await seed();
    record("dispatched");
    expect(drainForDowngrade({ home, codexHome, say, bun: () => process.execPath })).toBeNull();
    expect(messages.join("\n")).toContain("xai");
    expect(messages.join("\n")).not.toContain("rt-a");
  });
  test.each([
    ["there is no Bun", { bun: () => undefined }],
    ["the program cannot start", { bun: () => join(tmpdir(), "no-such-bun") }],
    ["it prints nothing", { bun: () => "bun", run: () => ({ status: 0, stdout: "" }) }],
    ["it is killed", { bun: () => "bun", run: () => ({ status: null, signal: "SIGTERM", stdout: '{"schemaVersion":1,"status":"drained"}' }) }],
  ])("refuses the older version when %s", async (_name, over) => {
    await seed();
    record("dispatched");
    expect(drainForDowngrade({ home, codexHome, say, ...over })).toStartWith("recovery_required: ");
  });
});
