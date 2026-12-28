import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { acquireHomeLease, type HomeLease } from "../../src/runtime/home-lease";
import { getValidAccessTokenForAccount, OAUTH_PROVIDERS, refreshGenericAccountWithLock } from "../../src/oauth";
import {
  createOAuthRefreshIntentLock, getAccountCredential, getAccountSet, getAuthRefreshIntentLockPath, getAuthRefreshIntentPath, getAuthStoreLockPath,
  readOAuthRefreshIntent, saveAccountCredential, saveCredential,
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
  const exec = Database.prototype.exec;
  const fault = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string, ...rest: never[]) {
    if (unavailable && sql.endsWith("; BEGIN")) throw Object.assign(new Error("open failed"), { code: "SQLITE_CANTOPEN" });
    return exec.call(this, sql, ...rest);
  });
  restore.push(() => fault.mockRestore());
});

afterEach(() => {
  unavailable = false;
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
  await expect(resolve()).rejects.toMatchObject({ code: "HOME_LEASE_UNAVAILABLE" });
  expect(readFileSync(auth)).toEqual(before);
  expect(existsSync(lock)).toBe(true);
  return { id, seen, resolve, lock };
}

for (const provider of providers) {
  test(`${provider} retains a rotated OAuth successor across a writer fence refusal`, async () => {
    const { id, seen, resolve, lock } = await rotate(provider);
    if (provider === "anthropic2") expect(readOAuthRefreshIntent(provider, id)?.attemptId).toBeDefined();
    await expect(resolve()).rejects.toMatchObject({ code: "HOME_LEASE_UNAVAILABLE" });
    unavailable = false;
    await until(() => !existsSync(lock));
    expect(getAccountCredential(provider, id)?.refresh).toBe("second");
    expect(await resolve()).toBe("fresh");
    expect(readOAuthRefreshIntent(provider, id)).toBeUndefined();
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

test("an Anthropic intent replacement cannot be cleared or committed through by a pending save", async () => {
  const { id, lock } = await rotate("anthropic2");
  const path = getAuthRefreshIntentPath("anthropic2", id);
  const replacement = JSON.stringify({ ...readOAuthRefreshIntent("anthropic2", id), attemptId: "new-attempt" });
  writeFileSync(path, replacement);
  unavailable = false;
  await until(() => !existsSync(lock));
  expect(readFileSync(path, "utf8")).toBe(replacement);
  expect(getAccountCredential("anthropic2", id)?.refresh).toBe("first");
}, SPAWN_BUDGET_MS);

test("a pending OAuth save stops on a higher writer epoch", async () => {
  const { id, lock } = await rotate("xai");
  const db = new Database(join(home, "config-mutation.sqlite"));
  try { db.exec("UPDATE home_writer_epoch SET value = value + 1"); } finally { db.close(); }
  unavailable = false;
  await until(() => !existsSync(lock));
  expect(getAccountCredential("xai", id)?.refresh).toBe("first");
}, SPAWN_BUDGET_MS);

test("losing the account guard during a delayed interim save stops the remaining refresh", async () => {
  const original = { access: "old", refresh: "first", expires: 1 };
  await saveCredential("kimi", original);
  const id = getAccountSet("kimi")!.activeAccountId;
  const done = Promise.withResolvers<void>();
  const guard = await createOAuthRefreshIntentLock("kimi", id).acquire();
  let continued = false;
  const result = refreshGenericAccountWithLock("kimi", id, {
    ...OAUTH_PROVIDERS.kimi!,
    async refresh(_token, _signal, _credential, _id, saveInterim) {
      unavailable = true;
      await saveInterim!("second");
      continued = true;
      return { access: "fresh", refresh: "second", expires: Date.now() + 3600_000 };
    },
  }, original, { intentLock: { acquire: async () => ({
    ...guard, release() { guard.release(); done.resolve(); },
  }) } });
  await expect(result).rejects.toMatchObject({ code: "HOME_LEASE_UNAVAILABLE" });
  const path = getAuthRefreshIntentLockPath("kimi", id);
  writeFileSync(path, "replacement");
  unavailable = false;
  await done.promise;
  expect(continued).toBe(false);
  expect(readFileSync(path, "utf8")).toBe("replacement");
  expect(getAccountCredential("kimi", id)?.refresh).toBe("first");
}, SPAWN_BUDGET_MS);

test("a retained OAuth successor survives an auth store lock timeout after fence repair", async () => {
  const original = { access: "old", refresh: "first", expires: 1 };
  await saveCredential("kimi", original);
  const id = getAccountSet("kimi")!.activeAccountId;
  const accountLock = getAuthRefreshIntentLockPath("kimi", id);
  const storeLock = getAuthStoreLockPath();
  const seen: string[] = [];
  let elapsed = 0;
  const work = refreshGenericAccountWithLock("kimi", id, {
    ...OAUTH_PROVIDERS.kimi!,
    async refresh(token) {
      seen.push(token);
      unavailable = true;
      return { access: "fresh", refresh: "second", expires: Date.now() + 3_600_000 };
    },
  }, original, {
    storeLock: { waitTimeoutMs: 1, now: () => elapsed, sleep: async () => { elapsed++; } },
  });
  await expect(work).rejects.toMatchObject({ code: "HOME_LEASE_UNAVAILABLE" });
  writeFileSync(storeLock, "another writer");
  unavailable = false;
  // The next attempt hits the real file lock and exhausts its one-tick deadline.
  await until(() => elapsed > 0);
  expect(getAccountCredential("kimi", id)?.refresh).toBe("first");
  unlinkSync(storeLock);
  await until(() => !existsSync(accountLock));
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
    expect(readOAuthRefreshIntent(provider, id)).toBeUndefined();
    expect(getAccountCredential(provider, id)?.refresh).toBe("first");
  });
}
