/** What `ocx doctor` reports about token exchanges, and how the 5xx counts come about. */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, chmodSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getValidAccessToken } from "../../src/oauth";
import { collectCredentialExchangeChecks } from "../../src/oauth/credential-doctor";
import { credentialGrant } from "../../src/oauth/credential-protocol/grant";
import { CHATGPT_CREDENTIAL_ISSUER, credentialProviderPolicy } from "../../src/oauth/credential-protocol/provider-class";
import { readRefreshServerErrors, countRefreshServerError, CREDENTIAL_STATS_FILENAME } from "../../src/oauth/credential-protocol/stats";
import { createCredentialRecord, credentialRecordPath, readCredentialRecord, type CredentialRecord, replaceCredentialRecord } from "../../src/oauth/credential-protocol/wal";
import { credentialStores, recoverStoredCredentials, settleAfterLogin } from "../../src/oauth/credential-stores";
import { saveCredential } from "../../src/oauth/store";
import { startFakeIdp, type FakeIdp } from "../helpers/fake-idp";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const saved = { HOME: process.env.HOME, OPENCODEX_HOME: process.env.OPENCODEX_HOME, CODEX_HOME: process.env.CODEX_HOME };
let tmp = "", idp: FakeIdp | undefined;
beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "ocp1-doctor-")));
  Object.assign(process.env, { HOME: tmp, OPENCODEX_HOME: join(tmp, "ocx"), CODEX_HOME: join(tmp, "codex") });
  mkdirSync(join(tmp, "codex"));
  mkdirSync(join(tmp, "ocx"), { mode: 0o700 });
});
afterEach(async () => {
  await idp?.close();
  idp = undefined;
  for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  removeTreeWithRetry(tmp);
});

const issuer = credentialProviderPolicy("kimi").issuer;
const grant = credentialGrant(issuer, "rt-secret-a");
const login = (refresh: string, expires: number) => saveCredential("kimi", { access: "at-secret", refresh, expires, accountId: "user-1" });
const messages = () => collectCredentialExchangeChecks().map(check => check.level + " " + check.message);
const record = (over: Partial<CredentialRecord>): CredentialRecord => ({ v: 1, state: "dispatched", attempt: "1", engine: "ts", epoch: 0, issuer, baseGrant: grant, startedAt: 1,
  targets: [{ store: "auth", provider: "kimi", account: "a", baseGen: "g" }], next: null, ...over });

test("a home without exchanges has nothing to report", () => { expect(messages()).toEqual([]); });

test("a 5xx and the login that follows it are counted once each", async () => {
  await login("rt-secret-a", 1);
  idp = await startFakeIdp(() => ({ status: 503, json: { error: "unavailable" } }));
  await expect(getValidAccessToken("kimi")).rejects.toThrow();
  await expect(getValidAccessToken("kimi")).rejects.toThrow();
  expect(idp.requests).toHaveLength(1);
  expect(readRefreshServerErrors()).toEqual([{ provider: "kimi", serverErrors: 1, newLogins: 0 }]);
  expect(messages().some(line => line.startsWith("WARN") && line.includes("outcome of 1 refresh is not known (kimi)"))).toBe(true);
  await login("rt-secret-b", Date.now() + 3_600_000);
  await settleAfterLogin("kimi");
  expect(readRefreshServerErrors()).toEqual([{ provider: "kimi", serverErrors: 1, newLogins: 1 }]);
  expect(messages()).toEqual(["OK login refresh: kimi answered 1 refresh with a server error (5xx) in the last 180 days, 1 followed by a new login"]);
});

test("a lost connection is no server error", async () => {
  await login("rt-secret-a", 1);
  idp = await startFakeIdp(() => "drop");
  await expect(getValidAccessToken("kimi")).rejects.toThrow();
  expect(readRefreshServerErrors()).toEqual([]);
});

test("open and damaged records are named without tokens or hashes", () => {
  createCredentialRecord(record({ state: "rotated", next: { refresh: "rt-secret-n", access: "at-secret-n", expires: 1, partial: false } }));
  const other = credentialGrant(issuer, "rt-secret-b");
  writeFileSync(credentialRecordPath(other), "{");
  const lines = messages();
  expect(lines.map(line => line.split(" ")[0])).toEqual(["WARN", "FAIL"]);
  for (const secret of ["secret", grant, other]) expect(lines.join()).not.toContain(secret);
  writeFileSync(join(tmp, "ocx", "credential-retired.sqlite"), "damaged".repeat(200));
  expect(messages().at(-1)).toStartWith("FAIL login refresh: credential-retired.sqlite cannot be read");
});

test.skipIf(process.platform === "win32")("looking at a record leaves its permissions alone", () => {
  createCredentialRecord(record({}));
  chmodSync(credentialRecordPath(grant), 0o640);
  expect(messages().some(line => line.includes("outcome of 1 refresh is not known"))).toBe(true);
  expect(statSync(credentialRecordPath(grant)).mode & 0o777).toBe(0o640);
});

test("looking at the list of used tokens changes nothing", () => {
  const path = join(tmp, "ocx", "credential-retired.sqlite");
  // The creation of this list was interrupted, and its next user completes it.
  const database = new Database(path, { create: true });
  database.exec("PRAGMA journal_mode=TRUNCATE; CREATE TABLE unrelated (x)");
  database.close();
  chmodSync(path, 0o644);
  const state = () => [readFileSync(path).toString("hex"), statSync(path).mode, readdirSync(join(tmp, "ocx"))];
  const before = state();
  expect(messages()).toEqual([]);
  expect(state()).toEqual(before);
});

test("a server error older than 180 days is not counted, also when no newer one removed it", async () => {
  countRefreshServerError(grant, "kimi");
  const database = new Database(join(tmp, "ocx", CREDENTIAL_STATS_FILENAME));
  database.query("UPDATE server_error SET at = ?1").run(Date.now() - 181 * 86_400_000);
  database.close();
  expect(readRefreshServerErrors()).toEqual([]);
});

test("a native login of another CODEX_HOME keeps its new token until that home is used", async () => {
  const auth = (home: string) => join(tmp, home, "auth.json");
  const native = JSON.stringify({ tokens: { refresh_token: "rt-secret-a", access_token: "x", account_id: "org-1" } });
  mkdirSync(join(tmp, "other"));
  writeFileSync(auth("other"), native);
  const base = credentialGrant(CHATGPT_CREDENTIAL_ISSUER, "rt-secret-a");
  createCredentialRecord(record({ state: "rotated", issuer: CHATGPT_CREDENTIAL_ISSUER, baseGrant: base, next: { refresh: "rt-n", access: "at-n", expires: 9, partial: false },
    targets: [{ store: "native", provider: "chatgpt", account: auth("other"), baseGen: "g" }] }));
  await recoverStoredCredentials();
  expect(readCredentialRecord(base)).toMatchObject({ kind: "record", record: { state: "rotated" } });
  process.env.CODEX_HOME = join(tmp, "other");
  // The login changed, and this record does not say whose token it was.
  await recoverStoredCredentials();
  expect(JSON.parse(readFileSync(auth("other"), "utf8")).tokens.refresh_token).toBe("rt-secret-a");
  const read = readCredentialRecord(base);
  if (read.kind !== "record") throw new Error("the only copy of the new token is gone");
  const identity = credentialStores().rows(CHATGPT_CREDENTIAL_ISSUER).find(row => row.store === "native")!.identity!;
  replaceCredentialRecord({ ...read.record, targets: read.record.targets.map(target => ({ ...target, identity })) });
  await recoverStoredCredentials();
  expect(readCredentialRecord(base).kind).toBe("absent");
  expect(JSON.parse(readFileSync(auth("other"), "utf8")).tokens.refresh_token).toBe("rt-n");
});
