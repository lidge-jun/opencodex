import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { acquireHomeLease, setCliHomeLeaseForTests, type HomeLease } from "../../src/runtime/home-lease";
import { getValidAccessTokenForAccount, OAUTH_PROVIDERS } from "../../src/oauth";
import { setCredentialWaitsForTests } from "../../src/oauth/credential-protocol/timing";
import { listCredentialRecords } from "../../src/oauth/credential-protocol/wal";
import {
  getAccountCredential, getAccountSet, getAuthRefreshIntentLockPath, getAuthStoreLockPath, saveAccountCredential, saveCredential,
} from "../../src/oauth/store";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { INTERNAL_DEADLINE_MS, SPAWN_BUDGET_MS } from "../helpers/test-budget";

const providers = ["kimi", "xai", "anthropic2"] as const;
type Provider = typeof providers[number];
const priorHome = process.env.OPENCODEX_HOME;
let home: string;
let lease: HomeLease;
let unavailable: boolean;
const restore: (() => void)[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ocx-refresh-fence-"));
  process.env.OPENCODEX_HOME = home;
  lease = acquireHomeLease({ role: "server" });
  unavailable = false;
  setCredentialWaitsForTests({ saveWaitMs: 30 });
  const exec = Database.prototype.exec;
  const fault = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string, ...rest: never[]) {
    if (unavailable && sql.endsWith("; BEGIN")) throw Object.assign(new Error("open failed"), { code: "SQLITE_CANTOPEN" });
    return exec.call(this, sql, ...rest);
  });
  restore.push(() => fault.mockRestore());
});

afterEach(() => {
  unavailable = false;
  setCredentialWaitsForTests(null);
  for (const reset of restore.splice(0)) reset();
  lease.release();
  if (priorHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = priorHome;
  removeTreeWithRetry(home);
});

async function until(done: () => boolean) {
  const deadline = performance.now() + INTERNAL_DEADLINE_MS;
  while (!done()) {
    if (performance.now() >= deadline) throw new Error("pending refresh did not finish");
    await Bun.sleep(5);
  }
}

async function rotate(provider: Provider) {
  const original = { access: "old", refresh: "first", expires: 1, accountId: "test", source: "oauth" as const };
  await saveCredential(provider, original);
  const id = getAccountSet(provider)!.activeAccountId;
  const seen: string[] = [];
  const def = OAUTH_PROVIDERS[provider]!;
  const previous = def.refresh;
  restore.push(() => { def.refresh = previous; });
  def.refresh = async token => {
    seen.push(token);
    unavailable = true;
    return { ...original, access: "fresh", refresh: "second", expires: Date.now() + 3600_000 };
  };
  const resolve = () => getValidAccessTokenForAccount(provider, id);
  const lock = getAuthRefreshIntentLockPath(provider, id);
  const auth = join(home, "auth.json");
  const before = readFileSync(auth);
  // The new token is in its recovery record, so callers can use it although nothing may be written to the store.
  expect(await resolve()).toBe("fresh");
  expect(readFileSync(auth)).toEqual(before);
  expect(listCredentialRecords()).toMatchObject([{ record: { state: "rotated", next: { refresh: "second" } } }]);
  // Older versions still wait for it as well.
  expect(existsSync(lock)).toBe(true);
  return { id, seen, resolve, lock };
}

for (const provider of providers) {
  test(`${provider} retains a rotated OAuth successor across a writer fence refusal`, async () => {
    const { id, seen, resolve, lock } = await rotate(provider);
    expect(await resolve()).toBe("fresh");
    unavailable = false;
    await until(() => !existsSync(lock));
    expect(getAccountCredential(provider, id)?.refresh).toBe("second");
    expect(await resolve()).toBe("fresh");
    expect(listCredentialRecords()).toEqual([]);
    expect(seen).toEqual(["first"]);
  }, SPAWN_BUDGET_MS);
}

test("a replacement login wins over the pending OAuth save", async () => {
  const { id, seen, lock } = await rotate("kimi");
  unavailable = false;
  await saveAccountCredential("kimi", id, { access: "login", refresh: "replacement", expires: Date.now() + 3600_000 });
  await until(() => !existsSync(lock));
  expect(getAccountCredential("kimi", id)?.refresh).toBe("replacement");
  expect(seen).toEqual(["first"]);
}, SPAWN_BUDGET_MS);

test("a pending OAuth save stops on a higher writer epoch", async () => {
  const { id, lock } = await rotate("xai");
  const db = new Database(join(home, "config-mutation.sqlite"));
  try { db.exec("UPDATE home_writer_epoch SET value = value + 1"); } finally { db.close(); }
  unavailable = false;
  await until(() => !existsSync(lock));
  expect(getAccountCredential("xai", id)?.refresh).toBe("first");
  // The process that took the home over finds the new token here.
  expect(listCredentialRecords()).toMatchObject([{ record: { state: "rotated", next: { refresh: "second" } } }]);
}, SPAWN_BUDGET_MS);

test("a retained OAuth successor survives a held auth store lock after fence repair", async () => {
  const { id, seen, lock } = await rotate("kimi");
  const storeLock = getAuthStoreLockPath();
  writeFileSync(storeLock, "another writer");
  unavailable = false;
  await Bun.sleep(200);
  expect(getAccountCredential("kimi", id)?.refresh).toBe("first");
  expect(existsSync(lock)).toBe(true);
  unlinkSync(storeLock);
  await until(() => !existsSync(lock));
  expect(getAccountCredential("kimi", id)?.refresh).toBe("second");
  expect(seen).toEqual(["first"]);
}, SPAWN_BUDGET_MS);

for (const provider of providers) {
  test(`${provider} refuses an unreadable writer fence before the OAuth exchange`, async () => {
    const original = { access: "old", refresh: "first", expires: 1, accountId: "test", source: "oauth" as const };
    await saveCredential(provider, original);
    const id = getAccountSet(provider)!.activeAccountId;
    const def = OAUTH_PROVIDERS[provider]!;
    const previous = def.refresh;
    restore.push(() => { def.refresh = previous; });
    let calls = 0;
    def.refresh = async () => { calls++; throw new Error("unexpected exchange"); };
    unavailable = true;
    const failure = await getValidAccessTokenForAccount(provider, id).catch(error => error);
    expect(calls).toBe(0);
    expect(failure).toMatchObject({ code: "HOME_LEASE_UNAVAILABLE" });
    expect(listCredentialRecords()).toEqual([]);
    expect(getAccountCredential(provider, id)?.refresh).toBe("first");
  });
}

/** A command line has no lease of its own. It asks for the home for each write, and another owner answers with HOME_LEASE_BUSY. */
async function commandLine(engine: "ts" | "rust") {
  lease.release();
  setCliHomeLeaseForTests(true);
  restore.push(() => setCliHomeLeaseForTests(false));
  await saveCredential("kimi", { access: "old", refresh: "first", expires: 1, accountId: "test", source: "oauth" });
  const id = getAccountSet("kimi")!.activeAccountId;
  const descriptor = join(home, "home-lease.json");
  let owner: Database | undefined;
  const leave = () => { owner?.close(); owner = undefined; rmSync(descriptor, { force: true }); };
  restore.push(leave);
  const occupy = () => {
    owner = new Database(join(home, "home-lease.sqlite"));
    owner.exec("BEGIN EXCLUSIVE");
    if (engine === "rust") {
      writeFileSync(descriptor, JSON.stringify({
        schema: 1, role: "server", engine, homeId: "other-engine-home", version: "3.0.0", buildSha: null, pid: process.pid, startId: null, bootId: null,
        writerEpoch: 1, stateRead: {},
      }));
    }
  };
  const def = OAUTH_PROVIDERS.kimi!;
  const previous = def.refresh;
  restore.push(() => { def.refresh = previous; });
  const seen: string[] = [];
  def.refresh = async token => {
    seen.push(token);
    occupy();
    return { access: "fresh", refresh: "second", expires: Date.now() + 3600_000, accountId: "test", source: "oauth" };
  };
  return { id, seen, occupy, leave, resolve: () => getValidAccessTokenForAccount("kimi", id) };
}

test("a new token is saved when another command held the home for a moment", async () => {
  const { id, seen, leave, resolve } = await commandLine("ts");
  let pauses = 0;
  const pause = spyOn(Bun, "sleepSync").mockImplementation(() => { if (++pauses === 3) leave(); });
  restore.push(() => pause.mockRestore());
  expect(await resolve()).toBe("fresh");
  await until(() => listCredentialRecords().length === 0);
  expect(pauses).toBeGreaterThanOrEqual(3);
  expect(getAccountCredential("kimi", id)?.refresh).toBe("second");
  expect(seen).toEqual(["first"]);
}, SPAWN_BUDGET_MS);

test("a new token waits in its record while a server of another engine owns the home", async () => {
  const { id, seen, leave, resolve } = await commandLine("rust");
  expect(await resolve()).toBe("fresh");
  expect(getAccountCredential("kimi", id)?.refresh).toBe("first");
  expect(listCredentialRecords()).toMatchObject([{ record: { state: "rotated", next: { refresh: "second" } } }]);
  leave();
  await until(() => listCredentialRecords().length === 0);
  expect(getAccountCredential("kimi", id)?.refresh).toBe("second");
  expect(seen).toEqual(["first"]);
}, SPAWN_BUDGET_MS);

test("nothing is sent while a server of another engine owns the home, and the login is not blamed", async () => {
  const { id, seen, occupy, leave, resolve } = await commandLine("rust");
  occupy();
  expect(await resolve().catch(error => error)).toMatchObject({ code: "HOME_LEASE_BUSY", message: expect.stringContaining("another engine") });
  leave();
  expect(seen).toEqual([]);
  expect(listCredentialRecords()).toEqual([]);
  expect(getAccountSet("kimi")!.accounts.find(account => account.id === id)?.needsReauth).toBeUndefined();
}, SPAWN_BUDGET_MS);
