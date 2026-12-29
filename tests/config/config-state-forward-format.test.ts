/**
 * A store written by a newer build is refused and stays byte for byte as it is.
 *
 * Each case lets the store's own writer create a current-format file, raises its version by one the
 * way a newer build would, and then drives the reads and saves of the store that would replace it.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { formatResponseSpillLines } from "../../src/cli/doctor";
import { saveCodexAccountCredential } from "../../src/codex/account-store";
import { codexConversationKeyFor } from "../../src/codex/lineage";
import { createResetCreditAutoRedeemer, journalPath } from "../../src/codex/reset-credit-auto-redeem";
import {
  adoptStoredIssuer, adoptStoredThreadRows, codexAffinityFormatRefusalForTests, codexAffinityIdentityFence, flushCodexAffinityStoreForTests,
  recordAllCleared, recordThreadBind, resetCodexAffinityStoreForTests,
} from "../../src/codex/routing/thread-affinity-store";
import { beginCodexTransition, openCodexCoordinatorTransaction, readCodexTransitionState, updateCodexHistoryTransition } from "../../src/codex/transition-state";
import { resolveCodexCoordinatorDatabasePath, resolveEffectiveUserIdentity } from "../../src/codex/user-identity";
import { withCodexWriteLock } from "../../src/codex/codex-write-lock";
import { acquireSpendLedgerOwner, type SpendLedgerOwnerLease } from "../../src/lib/spend-ledger-owner";
import { ApiKeyCooldownStore, installApiKeyCooldownPersistence, uninstallApiKeyCooldownPersistence } from "../../src/providers/api-key-cooldown-store";
import { resetLocalApiKeyCooldowns } from "../../src/providers/api-key-cooldowns";
import { responseSpillDirectory, writeResponseSpillDurably } from "../../src/responses/spill-store";
import {
  clearResponseStateForTests, clearResponseStateMemoryForTests, configureResponseStatePersistence, expandPreviousResponseInput,
  flushResponseState, inspectResponseSpillStorage, rememberResponseState, RESPONSE_TTL_MS, responseStatePersistenceMode,
  responseStatePersistMetricsForTests, responseStatePersistPendingForTests, runPendingResponseStatePersistForTests,
  setResponseStateByteCapForTests, setSpilledResponseByteCapForTests, sweepExpiredResponseStates, sweepOrphanedResponseSpills,
} from "../../src/responses/state";
import { connectionReplayScopeOwnerKey, mintConnectionReplayScope } from "../../src/responses/state/connection-scope";
import { appendDeltaJournalAsync, DELTA_JOURNAL_VERSION, setResponseStateDeltaCompactionThresholdsForTests } from "../../src/responses/state/delta-journal";
import { ResponseStatePersistWriter } from "../../src/responses/state/persist-writer";
import { responseStateFormatRefusal } from "../../src/responses/state/persistence-mode";
import {
  flushThoughtSignatureReplayForTests, lookupReplayThoughtSignature, rememberThoughtSignatureForReplay,
  resetThoughtSignatureReplayForTests, thoughtSignatureReplayRefusalForTests,
} from "../../src/responses/thought-signature-replay";
import {
  apiKeyBudgetStatuses, recordApiKeyUsage, resetApiKeyBudgetRuntime, waitForApiKeyBudgetImportForTests,
} from "../../src/server/api-key-budgets/runtime";
import { API_KEY_BUDGETS_DB_FILENAME, ApiKeyBudgetStore } from "../../src/server/api-key-budgets/store";
import * as formatGuard from "../../src/state/format-guard";
import { assertJsonStoreFileSupported, noteWrittenStoreFile, readStoreFile, StateStoreForwardFormatError, stateStoreFormat } from "../../src/state/format-guard";
import { sqliteFileUri } from "../../src/state/sqlite-version-probe";
import { stateManifestPath, writeStateManifest } from "../../src/state/manifest";
import type { OcxApiKeyEntry, OcxConfig } from "../../src/types";
import type { PersistedUsageEntry } from "../../src/usage/log";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

const next = (id: string): number => stateStoreFormat(id).format + 1;
const sha256 = (path: string): string => Bun.SHA256.hash(readFileSync(path), "hex");
/** The store and every SQLite file beside it: hash, or "absent". A refusal may not create one either. */
const fingerprint = (path: string): Record<string, string> => Object.fromEntries(
  ["", "-journal", "-wal", "-shm"].map(suffix => [suffix || "store", existsSync(path + suffix) ? sha256(path + suffix) : "absent"]));

let home = "";
let codexHome = "";
const saved: Record<string, string | undefined> = {};
let warn: Mock<typeof console.warn>;
const warnings = (): string => warn.mock.calls.map(call => call.join(" ")).join("\n");

beforeEach(() => {
  for (const name of ["OPENCODEX_HOME", "CODEX_HOME"]) saved[name] = process.env[name];
  home = mkdtempSync(join(tmpdir(), "ocx-forward-format-"));
  codexHome = mkdtempSync(join(tmpdir(), "ocx-forward-format-codex-"));
  process.env.OPENCODEX_HOME = home;
  process.env.CODEX_HOME = codexHome;
  warn = spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  removeTreeWithRetry(home);
  removeTreeWithRetry(codexHome);
});

function expectForward(error: unknown, id: string): void {
  expect(error).toBeInstanceOf(StateStoreForwardFormatError);
  expect(error).toMatchObject({ code: "STATE_STORE_FORWARD_FORMAT", storeId: id, found: next(id), supported: next(id) - 1 });
  // Reaches logs and API responses, so it may not name the user's directories.
  expect((error as Error).message).not.toContain(home);
}

function thrown(run: () => unknown): unknown {
  try { run(); } catch (error) { return error; }
  throw new Error("expected a refusal");
}

/** Raise the version of a JSON store its writer just wrote, and add a field only a newer build knows. */
function raiseJson(id: string, path: string): void {
  const current = JSON.parse(readFileSync(path, "utf8"));
  expect(current.version, `${id} writer and format table`).toBe(stateStoreFormat(id).format);
  writeFileSync(path, JSON.stringify({ ...current, version: next(id), fromNewerBuild: { kept: true } }));
}

function raiseUserVersion(id: string, path: string): void {
  const database = new Database(path);
  expect(database.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(stateStoreFormat(id).format);
  database.exec(`CREATE TABLE from_newer_build(value TEXT); INSERT INTO from_newer_build VALUES ('kept'); PRAGMA user_version = ${next(id)}`);
  database.close();
}

/** Replace `path` with a copy whose newest commit, made by `change`, exists only in its WAL, as after a crash. */
function leaveCommitInWal(path: string, change: string, withIndex: boolean): void {
  const source = join(home, "wal-source.sqlite");
  copyFileSync(path, source);
  const writer = new Database(source);
  writer.exec(`PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; PRAGMA wal_checkpoint(TRUNCATE); ${change}`);
  for (const suffix of ["-journal", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
  for (const suffix of withIndex ? ["", "-wal", "-shm"] : ["", "-wal"]) copyFileSync(source + suffix, path + suffix);
  writer.close();
  expect(statSync(path + "-wal").size).toBeGreaterThan(0);
}

/**
 * Upgrade the database at `path` the way a newer build does that crashes right after: a process that
 * is killed leaves its commit in the WAL. Answers the bytes a refusal then has to keep.
 */
function upgradeAndCrash(id: string, path: string, upgrade = `PRAGMA user_version = ${next(id)}`): string[] {
  const script = 'const { Database } = require("bun:sqlite"); const db = new Database(process.argv[1]);'
    + 'db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;" + process.argv[2]);'
    + 'process.kill(process.pid, "SIGKILL");';
  Bun.spawnSync([process.execPath, "-e", script, path, upgrade], { env: process.env });
  expect(statSync(path + "-wal").size).toBeGreaterThan(0);
  return [sha256(path), sha256(path + "-wal")];
}

/** For a child script: its first argument as `path`, and `hashes()` of the database and the WAL there. */
const hashesSource = `
  import { existsSync, readFileSync } from "node:fs";
  const path = process.argv[1];
  const hashes = () => ["", "-wal"].map(suffix => existsSync(path + suffix) ? Bun.SHA256.hash(readFileSync(path + suffix), "hex") : "absent").join();`;

/** This build keeps a rollback journal here, but the mode belongs to the file and another build may have changed it. */
function useWal(path: string): void {
  const database = new Database(path);
  database.exec("PRAGMA journal_mode = WAL");
  database.close();
}

/** Run `open` with such an upgrade landing after its first version check, right before its transaction. */
function upgradeBeforeTransaction(id: string, path: string, open: () => void): void {
  const exec = Database.prototype.exec;
  let before: string[] | undefined;
  const spy = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string, ...rest: never[]) {
    if (!before && basename(this.filename) === basename(path) && sql.endsWith("BEGIN IMMEDIATE")) before = upgradeAndCrash(id, path);
    return exec.call(this, sql, ...rest);
  });
  try { open(); } finally { spy.mockRestore(); }
  expect(before).toBeDefined();
  expect([sha256(path), sha256(path + "-wal")]).toEqual(before!);
}

/** Wait until a save has begun to write its temporary file. The rename needs at least one more turn. */
async function untilTempFile(path: string): Promise<void> {
  const writing = () => readdirSync(home).some(file => file.startsWith(basename(path) + ".ocx."));
  for (let turn = 0; !writing() && turn < 1_000; turn += 1) await Promise.resolve();
  expect(writing()).toBe(true);
}

/** Root may write everywhere, and Windows directories have no such mode. */
const canLockDirectory = process.platform !== "win32" && process.getuid?.() !== 0;

/** Finish `save` in a directory where its temporary file cannot be removed, which hides the refusal in another error. */
async function finishWithoutCleanup(save: Promise<unknown>): Promise<void> {
  chmodSync(home, 0o500);
  try { await save; } finally { chmodSync(home, 0o700); }
  expect(readdirSync(home).filter(file => file.includes(".tmp"))).toHaveLength(1);
}

/** What a crashed or line-delimited writer of a newer build could leave: a version, but not one JSON value. */
const DAMAGED = (id: string): string[] => ['{"version":' + next(id) + ',"entries":[{"accou', '{"version":' + next(id) + '}\n{"row":1}\n', '{"version":' + next(id),
  '{"version":' + (next(id) - 1) + ',"rows":[],"minReader":' + next(id)];

describe("codex-reset-credit-journal", () => {
  const now = Date.parse("2026-12-01T10:00:00Z");
  const credit = { granted_at: "2026-11-01T00:00:00Z", expires_at: new Date(now + 5 * 60_000).toISOString(), id: "RateLimitResetCredit_one" };
  function redeemer(onConsume: () => void = () => {}) {
    const consumed: string[] = [];
    const logs: string[] = [];
    return { consumed, logs, instance: createResetCreditAutoRedeemer({
      accountId: "acct-main", settings: () => ({ enabled: true, leadTimeMinutes: 10 }),
      inspect: async () => ({ credits: [credit] }), consume: async id => { consumed.push(id); onConsume(); return { code: "reset" }; },
      now: () => now, setTimer: () => 1, clearTimer: () => {}, log: line => logs.push(line),
    }) };
  }

  test("a newer journal is not replaced and no credit is spent", async () => {
    expect(await redeemer().instance.tick()).toMatchObject({ kind: "dispatched" });
    raiseJson("codex-reset-credit-journal", journalPath());
    const before = fingerprint(journalPath());
    const { instance, consumed, logs } = redeemer();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const outcome = await instance.tick();
      expect(outcome.kind).toBe("error");
      expectForward((outcome as { cause?: unknown }).cause, "codex-reset-credit-journal");
    }
    instance.stop();
    expect(consumed).toEqual([]);
    expect(logs.join("\n")).toContain("written by a newer OpenCodex");
    expect(fingerprint(journalPath())).toEqual(before);
  });

  test("a newer journal that is not one JSON value is refused as well", async () => {
    for (const text of DAMAGED("codex-reset-credit-journal")) {
      writeFileSync(journalPath(), text);
      const { instance, consumed } = redeemer();
      expectForward((await instance.tick() as { cause?: unknown }).cause, "codex-reset-credit-journal");
      expect(consumed).toEqual([]);
      expect(readFileSync(journalPath(), "utf8")).toBe(text);
    }
  });

  test("a journal that turned newer while the request ran is not replaced by the settlement", async () => {
    let before: Record<string, string> | undefined;
    const { instance } = redeemer(() => {
      raiseJson("codex-reset-credit-journal", journalPath());
      before = fingerprint(journalPath());
    });
    const outcome = await instance.tick();
    expectForward((outcome as { cause?: unknown }).cause, "codex-reset-credit-journal");
    expect(fingerprint(journalPath())).toEqual(before!);
  });
});

describe("api-key-budgets", () => {
  const path = (): string => join(home, API_KEY_BUDGETS_DB_FILENAME);
  const entry = { id: "key-one", name: "friend", key: "ocx_data_forward", createdAt: "2026-12-01T00:00:00.000Z",
    budgets: [{ id: "b1", metric: "requests", limit: 5, period: "total" }] } as OcxApiKeyEntry;
  const row = (requestId: string): PersistedUsageEntry => ({
    requestId, timestamp: Date.now(), provider: "test", model: "gpt-test", status: 200, durationMs: 10,
    usageStatus: "reported", usage: { inputTokens: 100, outputTokens: 20 }, apiKeyId: "key-one", admissionKind: "configured",
  } as PersistedUsageEntry);
  const raise = "UPDATE meta SET value = '2' WHERE key = 'schema_version'; CREATE TABLE from_newer_build(value TEXT)";

  beforeEach(() => resetApiKeyBudgetRuntime());
  afterEach(async () => { await waitForApiKeyBudgetImportForTests(); resetApiKeyBudgetRuntime(); });

  async function writeCurrent(): Promise<void> {
    apiKeyBudgetStatuses(entry);
    await waitForApiKeyBudgetImportForTests();
    recordApiKeyUsage(row("current"));
    expect(apiKeyBudgetStatuses(entry)[0]).toMatchObject({ used: 1 });
    resetApiKeyBudgetRuntime();
    const store = ApiKeyBudgetStore.open(home, path(), { create: false })!;
    expect(store.getMeta("schema_version")).toBe(String(stateStoreFormat("api-key-budgets").format));
    store.close();
    expect(next("api-key-budgets")).toBe(2);
  }

  function expectRefused(): void {
    const before = fingerprint(path());
    expectForward(thrown(() => ApiKeyBudgetStore.open(home, path(), { create: false })), "api-key-budgets");
    expectForward(thrown(() => ApiKeyBudgetStore.open(home, path(), { create: true })), "api-key-budgets");
    // The runtime closes the budget instead of counting from zero, and says why once.
    expect(apiKeyBudgetStatuses(entry)[0]).toMatchObject({ exhausted: false, unavailable: "storage" });
    recordApiKeyUsage(row("while-newer"));
    expect(apiKeyBudgetStatuses(entry)[0]?.unavailable).toBe("storage");
    resetApiKeyBudgetRuntime();
    expect(warnings().match(/\[api-key-budgets\] .*newer OpenCodex/g)).toHaveLength(1);
    expect(fingerprint(path())).toEqual(before);
  }

  test("a newer store is neither read as empty nor written", async () => {
    await writeCurrent();
    const database = new Database(path());
    database.exec(raise);
    database.close();
    expectRefused();
  });

  test("a newer version that exists only in the WAL is refused, and the WAL is not checkpointed", async () => {
    await writeCurrent();
    leaveCommitInWal(path(), raise, true);
    expectRefused();
  });

  test("a store upgraded while it is being opened keeps the tables this build would rebuild", async () => {
    await writeCurrent();
    const upgrade = "DROP TABLE usage_days; CREATE TABLE usage_days(key_id TEXT); INSERT INTO usage_days VALUES ('newer');" + raise;
    const exec = Database.prototype.exec;
    let upgraded = false;
    const spy = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string, ...rest: never[]) {
      const result = exec.call(this, sql, ...rest);
      if (!upgraded && sql === "PRAGMA journal_mode = WAL") {
        upgraded = true;
        const newer = new Database(path());
        exec.call(newer, upgrade);
        newer.close();
      }
      return result;
    });
    try { expectForward(thrown(() => ApiKeyBudgetStore.open(home, path(), { create: false })), "api-key-budgets"); }
    finally { spy.mockRestore(); }
    expect(upgraded).toBe(true);
    const database = new Database(path(), { readonly: true });
    try { expect(database.query("SELECT key_id FROM usage_days").all()).toEqual([{ key_id: "newer" }]); }
    finally { database.close(); }
  });

  test("a store upgraded while it is open is not written, read or checkpointed from then on", async () => {
    await writeCurrent();
    apiKeyBudgetStatuses(entry);
    const direct = ApiKeyBudgetStore.open(home, path(), { create: false })!;
    const newer = new Database(path());
    newer.exec(raise);
    newer.close();
    const before = [sha256(path()), sha256(path() + "-wal")];
    const bucket = { keyId: "key-one", day: "2026-12-01", provider: "test", model: "gpt-test", requests: 1, tokens: 1, costMicroUsd: 0, unpricedRequests: 0 };
    const alias = { keyId: "key-one", budgetId: "b1", from: { provider: "a" }, to: { provider: "b" } };
    for (const use of [
      () => direct.getMeta("import_state"), () => direct.setMeta({ import_state: "pending" }), () => direct.add([bucket]),
      () => direct.addHeldOnce([{ requestId: "held", increments: [bucket] }]), () => direct.buckets("key-one", null),
      () => direct.aliases("key-one"), () => direct.addAliases([alias]), () => direct.clearImport(), () => direct.commitImport(),
    ]) expectForward(thrown(use), "api-key-budgets");
    recordApiKeyUsage(row("after-upgrade"));
    expect(apiKeyBudgetStatuses(entry)[0]).toMatchObject({ exhausted: false, unavailable: "storage" });
    expect(warnings().match(/\[api-key-budgets\] .*newer OpenCodex/g)).toHaveLength(1);
    direct.close();
    resetApiKeyBudgetRuntime();
    expect([sha256(path()), sha256(path() + "-wal")]).toEqual(before);
  });

  test("a store upgraded between opening it and its first read is closed without a checkpoint", async () => {
    await writeCurrent();
    const getMeta = ApiKeyBudgetStore.prototype.getMeta;
    let before: string[] | undefined;
    const read = spyOn(ApiKeyBudgetStore.prototype, "getMeta").mockImplementation(function (this: ApiKeyBudgetStore, key: string) {
      before ??= upgradeAndCrash("api-key-budgets", path(), raise);
      return getMeta.call(this, key);
    });
    const close = spyOn(ApiKeyBudgetStore.prototype, "close");
    try {
      expect(apiKeyBudgetStatuses(entry)[0]).toMatchObject({ exhausted: false, unavailable: "storage" });
      expect(close).toHaveBeenCalledTimes(1);
    } finally { read.mockRestore(); close.mockRestore(); }
    resetApiKeyBudgetRuntime();
    Bun.gc(true);
    expect([sha256(path()), sha256(path() + "-wal")]).toEqual(before!);
  });

  for (const ending of ["process.exit(0)", "throw new Error('stopped')", ""]) {
    test("a store upgraded unnoticed keeps its WAL when the process ends by " + (ending || "running out of work"), async () => {
      await writeCurrent();
      const script = `
        import { Database } from "bun:sqlite";
        import { ApiKeyBudgetStore } from ${JSON.stringify(repoPath("src/server/api-key-budgets/store.ts"))};
        ${hashesSource}
        globalThis.store = ApiKeyBudgetStore.open(process.env.OPENCODEX_HOME, path, { create: false });
        store.getMeta("import_state");
        const newer = new Database(path);
        newer.exec(${JSON.stringify(raise)});
        newer.close();
        console.log(hashes());
        ${ending}`;
      const child = Bun.spawnSync([process.execPath, "-e", script, path()], { env: process.env });
      const before = child.stdout.toString().trim();
      expect(before, child.stderr.toString()).toMatch(/^[0-9a-f]{64},[0-9a-f]{64}$/);
      expect([sha256(path()), sha256(path() + "-wal")].join()).toBe(before);
    });
  }

  test("a store whose version cannot be read when it closes is not checkpointed either", async () => {
    await writeCurrent();
    const store = ApiKeyBudgetStore.open(home, path(), { create: false })!;
    store.getMeta("import_state");
    const before = upgradeAndCrash("api-key-budgets", path(), raise);
    const query = Database.prototype.query;
    let failed = false;
    const spy = spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
      if (!failed && sql.includes("pragma_table_info('meta')")) { failed = true; throw new Error("disk I/O error"); }
      return query.call(this, sql);
    } as typeof query);
    try { store.close(); store.close(); } finally { spy.mockRestore(); }
    expect(failed).toBe(true);
    expect([sha256(path()), sha256(path() + "-wal")]).toEqual(before);
  });

  test("a store upgraded while a key's budgets are read makes all of them unavailable", async () => {
    await writeCurrent();
    const two = { ...entry, budgets: [...entry.budgets!, { id: "b2", metric: "requests", limit: 5, period: "day" }] } as OcxApiKeyEntry;
    const buckets = ApiKeyBudgetStore.prototype.buckets;
    let reads = 0;
    const read = spyOn(ApiKeyBudgetStore.prototype, "buckets").mockImplementation(function (this: ApiKeyBudgetStore, ...args: Parameters<typeof buckets>) {
      if (++reads === 2) {
        const newer = new Database(path());
        newer.exec(raise);
        newer.close();
      }
      return buckets.apply(this, args);
    });
    try {
      for (const statuses of [apiKeyBudgetStatuses(two), apiKeyBudgetStatuses(two)]) {
        expect(statuses.map(status => [status.id, status.used, status.unavailable])).toEqual([["b1", 0, "storage"], ["b2", 0, "storage"]]);
      }
      expect(reads).toBe(2);
    } finally { read.mockRestore(); }
  });
});

describe("thought-signature-replay", () => {
  const path = (): string => join(home, "thought-signature-replay.json");
  const scope = { clientThreadId: "thread-a", current: {
    providerName: "google", providerDestinationIdentity: "dest", providerDestinationDurableIdentity: "dest-durable",
    adapterName: "google", modelId: "gemini-test", credentialIdentity: "cred", credentialDurableIdentity: "cred-durable",
  } };
  const signature = "CiQAx-forward-format-signature-0123456789abcdef";

  beforeEach(() => resetThoughtSignatureReplayForTests());
  afterEach(async () => { await flushThoughtSignatureReplayForTests(); resetThoughtSignatureReplayForTests(); });

  async function writeCurrent(): Promise<void> {
    await rememberThoughtSignatureForReplay("call-current", signature, scope).durable;
    resetThoughtSignatureReplayForTests();
    expect(lookupReplayThoughtSignature("call-current", scope)).toBe(signature);
  }

  test("a newer store is neither read nor replaced, and signatures still replay from memory", async () => {
    await writeCurrent();
    raiseJson("thought-signature-replay", path());
    const before = fingerprint(path());
    resetThoughtSignatureReplayForTests();
    expect(lookupReplayThoughtSignature("call-current", scope)).toBeUndefined();
    expectForward(thoughtSignatureReplayRefusalForTests(), "thought-signature-replay");
    await rememberThoughtSignatureForReplay("call-new", signature, scope).durable;
    expect(lookupReplayThoughtSignature("call-new", scope)).toBe(signature);
    expect(warnings().match(/newer OpenCodex/g)).toHaveLength(1);
    expect(fingerprint(path())).toEqual(before);
  });

  test("a newer store that is not one JSON value is kept as well", async () => {
    for (const text of DAMAGED("thought-signature-replay")) {
      resetThoughtSignatureReplayForTests();
      writeFileSync(path(), text);
      expect(lookupReplayThoughtSignature("call-new", scope)).toBeUndefined();
      expectForward(thoughtSignatureReplayRefusalForTests(), "thought-signature-replay");
      await rememberThoughtSignatureForReplay("call-new", signature, scope).durable;
      expectForward(thoughtSignatureReplayRefusalForTests(), "thought-signature-replay");
      expect(readFileSync(path(), "utf8")).toBe(text);
    }
  });

  test("a store that turned newer after it was loaded is not replaced by the next save", async () => {
    await writeCurrent();
    raiseJson("thought-signature-replay", path());
    const before = fingerprint(path());
    await rememberThoughtSignatureForReplay("call-new", signature, scope).durable;
    expectForward(thoughtSignatureReplayRefusalForTests(), "thought-signature-replay");
    expect(fingerprint(path())).toEqual(before);
  });

  test.skipIf(!canLockDirectory)("a refusal counts even if the temporary file of the save cannot be removed", async () => {
    await writeCurrent();
    const { durable } = rememberThoughtSignatureForReplay("call-new", signature, scope);
    await untilTempFile(path());
    raiseJson("thought-signature-replay", path());
    await finishWithoutCleanup(durable);
    expectForward(thoughtSignatureReplayRefusalForTests(), "thought-signature-replay");
  });

  test("a store that turns newer while a save writes its file is not replaced", async () => {
    await writeCurrent();
    const { durable } = rememberThoughtSignatureForReplay("call-new", signature, scope);
    await untilTempFile(path());
    raiseJson("thought-signature-replay", path());
    const before = fingerprint(path());
    await durable;
    expectForward(thoughtSignatureReplayRefusalForTests(), "thought-signature-replay");
    expect(fingerprint(path())).toEqual(before);
    expect(readdirSync(home).filter(file => file.includes(".tmp"))).toEqual([]);
    expect(lookupReplayThoughtSignature("call-new", scope)).toBe(signature);
  });
});

describe("responses-state", () => {
  const path = (): string => join(home, "responses-state.json");
  const journal = (): string => path() + ".delta.jsonl";
  const remember = (id: string, options: object = {}): void => rememberResponseState(
    { model: "test/model", input: "hello", store: false },
    { id, output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] }], status: "completed" },
    undefined, { force: true, ...options });
  const replays = (id: string): boolean =>
    JSON.stringify(expandPreviousResponseInput({ previous_response_id: id, input: "again" })).includes("hello");

  beforeEach(() => { configureResponseStatePersistence("disk"); clearResponseStateForTests(); });
  afterEach(() => { setResponseStateDeltaCompactionThresholdsForTests(null); clearResponseStateForTests(); configureResponseStatePersistence("disk"); });

  async function writeCurrent(): Promise<void> {
    remember("resp_current");
    await flushResponseState();
    clearResponseStateMemoryForTests();
    expect(replays("resp_current")).toBe(true);
  }

  /** A spill file only the newer snapshot names, old enough for the orphan sweep to remove. */
  function seedForeignSpill(): string {
    const ref = writeResponseSpillDurably("resp_of_newer_build", { createdAt: Date.now(), items: [{ role: "user", content: "kept" }] });
    const file = join(responseSpillDirectory(), ref.fileName);
    const old = new Date(Date.now() - 30 * 24 * 60 * 60_000);
    utimesSync(file, old, old);
    return file;
  }

  async function expectRefused(id: string): Promise<void> {
    const spill = seedForeignSpill();
    const before = [fingerprint(path()), fingerprint(journal())];
    expect(replays("resp_current")).toBe(false);
    remember("resp_new");
    expect(replays("resp_new")).toBe(true);
    expect(responseStateFormatRefusal()?.storeId).toBe(id);
    expect(responseStatePersistenceMode()).toBe("memory-only");
    sweepOrphanedResponseSpills();
    await flushResponseState();
    expect([fingerprint(path()), fingerprint(journal())]).toEqual(before);
    expect(existsSync(spill)).toBe(true);
  }

  test("a newer snapshot is neither read nor replaced, and its spill files stay", async () => {
    await writeCurrent();
    raiseJson("responses-state", path());
    clearResponseStateMemoryForTests();
    await expectRefused("responses-state");
    expectForward(responseStateFormatRefusal(), "responses-state");
  });

  test("a connection-owned response admitted before the first load refuses it too", async () => {
    await writeCurrent();
    raiseJson("responses-state", path());
    const before = fingerprint(path());
    clearResponseStateMemoryForTests();
    const connectionScope = mintConnectionReplayScope("thread-a")!;
    remember("resp_connection", { connectionScope, clientThreadId: "thread-a", replayOwnerKey: connectionReplayScopeOwnerKey(connectionScope) });
    expect(responseStateFormatRefusal()?.storeId).toBe("responses-state");
    await flushResponseState();
    expect(fingerprint(path())).toEqual(before);
  });

  test("a snapshot that turned newer after it was loaded is not replaced by the next save", async () => {
    await writeCurrent();
    raiseJson("responses-state", path());
    const before = fingerprint(path());
    remember("resp_new");
    await flushResponseState();
    expectForward(responseStateFormatRefusal(), "responses-state");
    expect(replays("resp_new")).toBe(true);
    expect(fingerprint(path())).toEqual(before);
  });

  test("a snapshot that turned newer after it was loaded keeps its spill files through the sweep", async () => {
    await writeCurrent();
    raiseJson("responses-state", path());
    const spill = seedForeignSpill();
    expect(sweepOrphanedResponseSpills()).toBe(0);
    expectForward(responseStateFormatRefusal(), "responses-state");
    expect(existsSync(spill)).toBe(true);
  });

  for (const [name, queued, append] of [["a scheduled save", false, false], ["a save waiting its turn", true, false], ["a journal append waiting its turn", true, true]] as const) {
    test("a refusal ends " + name + ", even if a current snapshot returns first", async () => {
      if (append) setResponseStateDeltaCompactionThresholdsForTests({ enableFromBytes: 1 });
      await writeCurrent();
      const current = readFileSync(path());
      remember("resp_pending");
      expect(responseStatePersistPendingForTests()).toBe(true);
      const save = queued ? runPendingResponseStatePersistForTests() : undefined;
      raiseJson("responses-state", path());
      sweepOrphanedResponseSpills();
      expectForward(responseStateFormatRefusal(), "responses-state");
      if (!queued) expect(responseStatePersistPendingForTests()).toBe(false);
      writeFileSync(path(), current);
      await (save ?? runPendingResponseStatePersistForTests());
      expect(responseStatePersistPendingForTests()).toBe(false);
      expect(readFileSync(path()).equals(current)).toBe(true);
      expect(existsSync(journal())).toBe(false);
      expect(replays("resp_pending")).toBe(true);
    });
  }

  test("a snapshot that turns newer while a save compares it with its own is not replaced", async () => {
    const writer = new ResponseStatePersistWriter();
    const save = () => writer.write({ path: path(), attemptLimit: 1, forceCompact: true, states: new Map(), snapshotTotalBytes: 1e6, snapshotFileMaxBytes: 1e6,
      residentEntryMaxBytes: 1e6, nowMs: Date.now, readRevision: () => 0, onStable: () => {} });
    expect(await save()).toBe("stable");
    const pending = save();
    raiseJson("responses-state", path());
    const before = fingerprint(path());
    expect(await pending).toBe("failed");
    expectForward(responseStateFormatRefusal(), "responses-state");
    expect(fingerprint(path())).toEqual(before);
  });

  for (const [name, replaced] of [["is still there", false], ["was replaced by a current one", true]] as const) {
    test("a save already writing its file publishes nothing once a newer snapshot was refused that " + name, async () => {
      await writeCurrent();
      const current = readFileSync(path());
      const newerJournal = JSON.stringify({ v: DELTA_JOURNAL_VERSION + 1, op: "base" }) + "\n";
      remember("resp_pending");
      const save = runPendingResponseStatePersistForTests();
      await untilTempFile(path());
      raiseJson("responses-state", path());
      sweepOrphanedResponseSpills();
      expectForward(responseStateFormatRefusal(), "responses-state");
      if (replaced) writeFileSync(path(), current);
      writeFileSync(journal(), newerJournal, { mode: 0o600 });
      const before = fingerprint(path());
      await save;
      expect(fingerprint(path())).toEqual(before);
      expect(readFileSync(journal(), "utf8")).toBe(newerJournal);
      expect(readdirSync(home).filter(file => file.includes(".tmp"))).toEqual([]);
      expect(responseStatePersistMetricsForTests().dirtyCount).toBe(1);
      expect(replays("resp_pending")).toBe(true);
    });
  }

  test("a journal that appears after a save published its snapshot is not removed when it is newer", async () => {
    await writeCurrent();
    const newerJournal = JSON.stringify({ v: DELTA_JOURNAL_VERSION + 1, op: "base" }) + "\n";
    remember("resp_pending");
    // The first thing a save does once its file is in place.
    const note = formatGuard.noteWrittenStoreFile;
    const published = spyOn(formatGuard, "noteWrittenStoreFile").mockImplementation((...args) => {
      note(...args);
      writeFileSync(journal(), newerJournal, { mode: 0o600 });
    });
    try { await runPendingResponseStatePersistForTests(); }
    finally { published.mockRestore(); }
    expect(readFileSync(path(), "utf8")).toContain("resp_pending");
    expect(readFileSync(journal(), "utf8")).toBe(newerJournal);
    expect(responseStateFormatRefusal()?.storeId).toBe("responses-state-delta");
    expect(responseStatePersistMetricsForTests().dirtyCount).toBe(1);
  });

  test("a journal refused right before its first record gets none, and keeps what another build wrote", async () => {
    const newerJournal = JSON.stringify({ v: DELTA_JOURNAL_VERSION + 1, op: "base" }) + "\n";
    for (const written of ["", newerJournal]) {
      expect(await appendDeltaJournalAsync(journal(), Buffer.from("{}\n"), true, () => {
        writeFileSync(journal(), written);
        throw new Error("refused");
      })).toBe(false);
      expect(readFileSync(journal(), "utf8")).toBe(written);
    }
    expect(await appendDeltaJournalAsync(journal(), Buffer.from("{}\n"), true)).toBe(true);
    expect(readFileSync(journal(), "utf8")).toBe("{}\n");
  });

  test.skipIf(!canLockDirectory)("a refusal counts even if the temporary file of the save cannot be removed", async () => {
    await writeCurrent();
    remember("resp_pending");
    const save = runPendingResponseStatePersistForTests();
    await untilTempFile(path());
    raiseJson("responses-state", path());
    await finishWithoutCleanup(save);
    expectForward(responseStateFormatRefusal(), "responses-state");
  });

  test("a save that finds the newer snapshot only when it publishes refuses it and fails", async () => {
    const writer = new ResponseStatePersistWriter();
    let revision = 0;
    const save = () => writer.write({ path: path(), attemptLimit: 1, forceCompact: true, states: new Map(), snapshotTotalBytes: 1e6, snapshotFileMaxBytes: 1e6,
      residentEntryMaxBytes: 1e6, nowMs: Date.now, readRevision: () => revision, onStable: () => {} });
    writer.notePut("resp_pending");
    const pending = save();
    writeFileSync(path(), JSON.stringify({ version: next("responses-state"), states: [] }));
    const before = fingerprint(path());
    expect(await pending).toBe("failed");
    expectForward(responseStateFormatRefusal(), "responses-state");
    expect(writer.metricsForTests().dirtyCount).toBe(1);
    expect(fingerprint(path())).toEqual(before);
  });

  test("eviction keeps the spill files of a snapshot that turned newer after it was loaded", async () => {
    setResponseStateByteCapForTests(2_000);
    try {
      for (const id of ["resp_a", "resp_b", "resp_c"]) {
        rememberResponseState({ model: "test/model", input: "x".repeat(3_000), store: false },
          { id, output: [], status: "completed" }, undefined, { force: true });
      }
      await flushResponseState();
      const files = (): string[] => readdirSync(responseSpillDirectory()).sort();
      const spilled = files();
      expect(spilled).toHaveLength(3);
      raiseJson("responses-state", path());
      setSpilledResponseByteCapForTests(1);
      expect(sweepExpiredResponseStates(Date.now() + 2 * RESPONSE_TTL_MS)).toBeGreaterThan(0);
      expectForward(responseStateFormatRefusal(), "responses-state");
      expect(files()).toEqual(spilled);
    } finally { setResponseStateByteCapForTests(null); setSpilledResponseByteCapForTests(null); }
  });

  test("doctor reports the newer snapshot instead of calling its spill files reclaimable", async () => {
    await writeCurrent();
    raiseJson("responses-state", path());
    seedForeignSpill();
    const lines = formatResponseSpillLines(inspectResponseSpillStorage()).join("\n");
    expect(lines).toContain("responses-state was written by a newer OpenCodex");
    expect(lines).not.toContain("reclaimable");
    expect(lines).not.toContain("entry budget");
    // The directory may hold other files, so the count may not be put down to the snapshot.
    expect(lines).toMatch(/The spill directory holds 1 file\(s\), .+\. None were removed or checked for orphans\./);
    expect(formatResponseSpillLines({ ...inspectResponseSpillStorage(), truncated: true }).join("\n")).toContain("Scan stopped at its entry budget");
  });

  const newer = DELTA_JOURNAL_VERSION + 1;
  for (const [name, lines] of [
    ["header", (base: object) => [{ v: newer, op: "base", ...base }]],
    ["header that names its version last", (base: object) => [{ op: "base", ...base, extra: [], v: newer }]],
    ["minimum reader in a current record", (base: object) => [{ v: DELTA_JOURNAL_VERSION, op: "base", ...base },
      { v: DELTA_JOURNAL_VERSION, op: "put", id: "resp_x", state: { items: [] }, minReader: newer }]],
    ["record after a current header", (base: object) => [{ v: DELTA_JOURNAL_VERSION, op: "base", ...base }, { v: newer, op: "del", id: "resp_x" }]],
  ] as const) test("a delta journal with a newer " + name + " is kept, although a save would remove it", async () => {
    await writeCurrent();
    const base = { digest: sha256(path()), bytes: statSync(path()).size };
    writeFileSync(journal(), lines(base).map(line => JSON.stringify(line) + "\n").join(""), { mode: 0o600 });
    clearResponseStateMemoryForTests();
    const before = fingerprint(journal());
    remember("resp_early");
    expect(responseStateFormatRefusal()?.storeId).toBe("responses-state-delta");
    await flushResponseState();
    expect(fingerprint(journal())).toEqual(before);
  });

  test("the save check finds a newer minimum reader however the file spells it", async () => {
    const minReader = next("responses-state");
    for (const text of [
      '{"version":2,"states":[],"minReader":' + minReader + '}', '{"version":2,"states":{},"min\\u0052eader":' + minReader + '}',
      '{"version":2,"states":{},"version":' + minReader + '}', '{"version":2,"states":[],"minReader":' + minReader,
    ]) {
      clearResponseStateForTests();
      await writeCurrent();
      writeFileSync(path(), text);
      remember("resp_new");
      await flushResponseState();
      expect(responseStateFormatRefusal()?.storeId, text).toBe("responses-state");
      expect(readFileSync(path(), "utf8")).toBe(text);
    }
  });
});

describe("api-key-cooldowns", () => {
  const config = { port: 0, defaultProvider: "p", providers: {} } as unknown as OcxConfig;
  const hold = (keyId: string) => ({ provider: "p", keyId, generation: "g", cooldownUntil: Date.now() + 60_000 });
  afterEach(() => { uninstallApiKeyCooldownPersistence(); resetLocalApiKeyCooldowns(); });

  function writeCurrent(): ApiKeyCooldownStore {
    const store = new ApiKeyCooldownStore(home);
    store.record(hold("a"));
    expect(store.flush()).toBe(true);
    expect(new ApiKeyCooldownStore(home).load().map(row => row.keyId)).toEqual(["a"]);
    return store;
  }

  test("a newer file is neither read nor replaced, and shutdown does not wait for it", () => {
    const path = writeCurrent().path;
    raiseJson("api-key-cooldowns", path);
    const before = fingerprint(path);
    const store = installApiKeyCooldownPersistence(config, Date.now(), home);
    expectForward(store.formatRefusal, "api-key-cooldowns");
    expectForward(thrown(() => store.load()), "api-key-cooldowns");
    store.record(hold("b"));
    store.clear("p");
    store.record(hold("c"));
    expect(store.flush()).toBe(false);
    expect(store.pendingHolds).toBe(1);
    const sleep = spyOn(Bun, "sleepSync");
    try {
      uninstallApiKeyCooldownPersistence();
      expect(sleep).not.toHaveBeenCalled();
    } finally { sleep.mockRestore(); }
    expect(warnings().match(/newer OpenCodex/g)).toHaveLength(1);
    expect(fingerprint(path)).toEqual(before);
  });

  test("a newer file that is not one JSON value is kept as well", () => {
    for (const text of DAMAGED("api-key-cooldowns")) {
      const store = new ApiKeyCooldownStore(home);
      writeFileSync(store.path, text);
      store.record(hold("b"));
      expect(store.flush()).toBe(false);
      expectForward(store.formatRefusal, "api-key-cooldowns");
      expect(readFileSync(store.path, "utf8")).toBe(text);
    }
  });

  test("a file that turned newer after it was loaded is kept, and pending holds land once it is current again", () => {
    const store = writeCurrent();
    const current = readFileSync(store.path);
    raiseJson("api-key-cooldowns", store.path);
    const before = fingerprint(store.path);
    store.record(hold("b"));
    expect(store.flush()).toBe(false);
    expect(fingerprint(store.path)).toEqual(before);
    writeFileSync(store.path, current);
    expect(store.flush()).toBe(true);
    expect(store.formatRefusal).toBeUndefined();
    expect(new ApiKeyCooldownStore(home).load().map(row => row.keyId).sort()).toEqual(["a", "b"]);
  });
});

describe("codex-coordinator", () => {
  let path = "";
  const expected = { nativeGeneration: 0, currentTxId: null };
  const transition = { txId: "tx-1", direction: "apply" as const, authoritySnapshotId: "authority-1", nextRetryAt: null };

  beforeEach(() => { path = resolveCodexCoordinatorDatabasePath(resolveEffectiveUserIdentity(), realpathSync.native(codexHome)); });
  afterEach(() => { for (const suffix of ["", "-journal", "-wal", "-shm"]) rmSync(path + suffix, { force: true }); });

  async function expectRefused(): Promise<void> {
    const before = fingerprint(path);
    expectForward(thrown(() => openCodexCoordinatorTransaction(path)), "codex-coordinator");
    expectForward(thrown(() => openCodexCoordinatorTransaction(path, { direction: "apply" })), "codex-coordinator");
    expect(readCodexTransitionState()).toEqual({ kind: "unavailable", reason: "database" });
    expect(beginCodexTransition(expected, transition)).toEqual({ kind: "unavailable", reason: "database" });
    expect(updateCodexHistoryTransition({ nativeGeneration: 1, currentTxId: "tx-1" }, {
      status: "converged", attempts: 1, nextRetryAt: null, txId: "tx-1", pendingRows: 0, backupEntries: 0,
    })).toEqual({ kind: "unavailable", reason: "database" });
    let committed = false;
    const locked = await withCodexWriteLock({
      timeoutMs: 0, admitted: { authoritySnapshotId: "a" }, readAdmissionUnderLock: () => ({ authoritySnapshotId: "a" }),
    } as Parameters<typeof withCodexWriteLock>[0], () => { committed = true; });
    expect(locked).toMatchObject({ status: "refused", reason: "lock_unavailable", message: expect.stringContaining("newer OpenCodex") });
    expect(committed).toBe(false);
    expect(fingerprint(path)).toEqual(before);
  }

  function writeCurrent(): void {
    expect(readCodexTransitionState()).toMatchObject({ kind: "ready", state: { nativeGeneration: 0 } });
    expect(beginCodexTransition(expected, transition).kind).toBe("updated");
  }

  test("a newer database is refused before anything opens it for writing", async () => {
    writeCurrent();
    raiseUserVersion("codex-coordinator", path);
    await expectRefused();
  });

  test("a newer version that exists only in the WAL is refused, and the WAL is not checkpointed", async () => {
    writeCurrent();
    leaveCommitInWal(path, `PRAGMA user_version = ${next("codex-coordinator")}`, true);
    await expectRefused();
  });

  test("reading the version keeps the lock of a write this process has open", () => {
    writeCurrent();
    const transaction = openCodexCoordinatorTransaction(path);
    try {
      expect(readCodexTransitionState()).toEqual({ kind: "unavailable", reason: "busy" });
      const script = 'const { Database } = require("bun:sqlite"); const db = new Database(process.argv[1]);'
        + 'try { db.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE"); console.log("acquired"); } catch (error) { console.log(error.code); }';
      const other = Bun.spawnSync([process.execPath, "-e", script, path], { env: process.env });
      expect(other.stdout.toString().trim()).toBe("SQLITE_BUSY");
    } finally { transaction.close(); }
  });

  test("a database upgraded while it is being opened is refused, and the WAL is not checkpointed", () => {
    for (const use of [
      () => expectForward(thrown(() => openCodexCoordinatorTransaction(path)), "codex-coordinator"),
      () => expect(updateCodexHistoryTransition({ nativeGeneration: 1, currentTxId: "tx-1" }, {
        status: "converged", attempts: 1, nextRetryAt: null, txId: "tx-1", pendingRows: 0, backupEntries: 0,
      })).toEqual({ kind: "unavailable", reason: "database" }),
    ]) {
      for (const suffix of ["", "-journal", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
      writeCurrent();
      upgradeBeforeTransaction("codex-coordinator", path, use);
    }
  });

  test("a database upgraded after a commit is not checkpointed by the close that follows", () => {
    writeCurrent();
    const transaction = openCodexCoordinatorTransaction(path);
    transaction.commit();
    const before = upgradeAndCrash("codex-coordinator", path);
    transaction.close();
    expect([sha256(path), sha256(path + "-wal")]).toEqual(before);
  });

  for (const readable of [true, false]) {
    test("the close after a commit leaves the WAL of a database in WAL mode alone, " + (readable ? "after reading" : "even without") + " its version", () => {
      writeCurrent();
      useWal(path);
      const transaction = openCodexCoordinatorTransaction(path);
      transaction.commit();
      const before = upgradeAndCrash("codex-coordinator", path);
      const query = Database.prototype.query;
      let failed = false;
      const spy = spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
        if (!readable && !failed && sql === "PRAGMA user_version") { failed = true; throw new Error("disk I/O error"); }
        return query.call(this, sql);
      } as typeof query);
      try { transaction.close(); transaction.close(); } finally { spy.mockRestore(); }
      expect(failed).toBe(!readable);
      expect([sha256(path), sha256(path + "-wal")]).toEqual(before);
    });
  }

  test("a WAL left without its index is read as well", () => {
    writeCurrent();
    leaveCommitInWal(path, `PRAGMA user_version = ${next("codex-coordinator")}`, false);
    const before = [sha256(path), sha256(path + "-wal")];
    expectForward(thrown(() => openCodexCoordinatorTransaction(path)), "codex-coordinator");
    expect([sha256(path), sha256(path + "-wal")]).toEqual(before);
  });
});

describe("codex-affinity", () => {
  let lease: SpendLedgerOwnerLease | undefined;
  const path = (): string => join(home, "codex-affinity.sqlite");
  const key = (): string => codexConversationKeyFor("family", "thread");
  afterEach(() => { lease?.release(); lease = undefined; resetCodexAffinityStoreForTests(); });

  function bind(): void {
    const now = Date.now() - 1000;
    recordThreadBind(key(), "legacy", { scope: "legacy", accountId: "account-a", fence: codexAffinityIdentityFence("account-a")!, createdAt: now, lastUsedAt: now });
  }

  function writeCurrent(): void {
    saveCodexAccountCredential("account-a", { accessToken: "access", refreshToken: "refresh", expiresAt: Date.now() + 60_000, chatgptAccountId: "chat-account" });
    lease = acquireSpendLedgerOwner();
    bind();
    lease.release();
    lease = acquireSpendLedgerOwner();
    expect(adoptStoredThreadRows(key(), Date.now())).toHaveLength(1);
    lease.release();
    lease = undefined;
  }

  function expectRefused(): void {
    const before = fingerprint(path());
    lease = acquireSpendLedgerOwner();
    expect(adoptStoredThreadRows(key(), Date.now())).toEqual([]);
    expectForward(codexAffinityFormatRefusalForTests(), "codex-affinity");
    bind();
    recordAllCleared();
    flushCodexAffinityStoreForTests();
    lease.release();
    lease = undefined;
    expect(warnings()).toContain("[codex-affinity] codex-affinity was written by a newer OpenCodex");
    expect(fingerprint(path())).toEqual(before);
  }

  test("a newer database is neither cleared nor written by a lease", () => {
    writeCurrent();
    raiseUserVersion("codex-affinity", path());
    expectRefused();
  });

  test("a database upgraded while the lease holds it open is not written from then on", () => {
    writeCurrent();
    lease = acquireSpendLedgerOwner();
    bind();
    flushCodexAffinityStoreForTests();
    raiseUserVersion("codex-affinity", path());
    const before = fingerprint(path());
    recordAllCleared();
    flushCodexAffinityStoreForTests();
    expectForward(codexAffinityFormatRefusalForTests(), "codex-affinity");
    bind();
    flushCodexAffinityStoreForTests();
    lease.release();
    lease = undefined;
    expect(fingerprint(path())).toEqual(before);
  });

  test("a newer version that exists only in the WAL is refused, and the WAL is not checkpointed", () => {
    writeCurrent();
    leaveCommitInWal(path(), `PRAGMA user_version = ${next("codex-affinity")}`, true);
    expectRefused();
  });

  test("a database upgraded while a lease opens it is refused, and the WAL is not checkpointed", () => {
    writeCurrent();
    upgradeBeforeTransaction("codex-affinity", path(), () => {
      lease = acquireSpendLedgerOwner();
      expect(adoptStoredThreadRows(key(), Date.now())).toEqual([]);
      expectForward(codexAffinityFormatRefusalForTests(), "codex-affinity");
      lease.release();
      lease = undefined;
    });
  });

  test("a database upgraded during a lease is not checkpointed when the lease ends", () => {
    writeCurrent();
    lease = acquireSpendLedgerOwner();
    expect(adoptStoredThreadRows(key(), Date.now())).toHaveLength(1);
    const before = upgradeAndCrash("codex-affinity", path());
    lease.release();
    lease = undefined;
    expect([sha256(path()), sha256(path() + "-wal")]).toEqual(before);
  });

  test("the end of a lease leaves the WAL alone also when the database was in WAL mode before", () => {
    writeCurrent();
    useWal(path());
    lease = acquireSpendLedgerOwner();
    expect(adoptStoredThreadRows(key(), Date.now())).toHaveLength(1);
    const before = upgradeAndCrash("codex-affinity", path());
    lease.release();
    lease = undefined;
    expect([sha256(path()), sha256(path() + "-wal")]).toEqual(before);
  });

  test("a database upgraded while the lease holds it open is not read from then on", () => {
    for (const adopt of [() => adoptStoredThreadRows(key(), Date.now()), () => adoptStoredIssuer(key(), Date.now()) ?? []]) {
      rmSync(path(), { force: true });
      writeCurrent();
      lease = acquireSpendLedgerOwner();
      raiseUserVersion("codex-affinity", path());
      const before = fingerprint(path());
      expect(adopt()).toEqual([]);
      expectForward(codexAffinityFormatRefusalForTests(), "codex-affinity");
      lease.release();
      lease = undefined;
      resetCodexAffinityStoreForTests();
      expect(fingerprint(path())).toEqual(before);
    }
  });
});

describe("the version in the store decides", () => {
  const id = "api-key-cooldowns";
  const file = (): string => join(home, "api-key-cooldowns.json");
  const store = () => ({ provider: "p", keyId: "a", generation: "g", cooldownUntil: Date.now() + 60_000 });

  test("a manifest that names a later format or an unknown store does not stop a current store", () => {
    writeStateManifest({ version: "9.9.9", configDir: home });
    const manifest = JSON.parse(readFileSync(stateManifestPath(home), "utf8"));
    manifest.stores[id] = { ...manifest.stores[id], format: 7, minReader: 7 };
    manifest.stores["store-of-a-newer-build"] = { format: 12, minReader: 12, kind: "authoritative", rollback: "keep" };
    writeFileSync(stateManifestPath(home), JSON.stringify(manifest));
    const cooldowns = new ApiKeyCooldownStore(home);
    cooldowns.record(store());
    expect(cooldowns.flush()).toBe(true);
    expect(cooldowns.load()).toHaveLength(1);
  });

  test("a manifest that names the current format does not let a newer store through", () => {
    writeFileSync(file(), JSON.stringify({ version: next(id), rows: [] }));
    writeStateManifest({ version: "9.9.9", configDir: home });
    const before = fingerprint(file());
    const cooldowns = new ApiKeyCooldownStore(home);
    cooldowns.record(store());
    expect(cooldowns.flush()).toBe(false);
    expectForward(cooldowns.formatRefusal, id);
    expect(fingerprint(file())).toEqual(before);
  });

  test("a file is judged by its leading version, a later version field, or its minimum reader", () => {
    const check = (text: string, maxParseBytes?: number) => () => {
      writeFileSync(file(), text);
      assertJsonStoreFileSupported(id, file(), maxParseBytes);
    };
    expect(check(" { \"version\" : 2, \"rows\": [")).toThrow(StateStoreForwardFormatError);
    expect(check("{\"version\":2," + " ".repeat(9000) + "\"rows\":[]}", 10)).toThrow(StateStoreForwardFormatError);
    expect(check("{\"rows\":[],\"version\":2}")).toThrow(StateStoreForwardFormatError);
    expect(check("{\"minReader\":2,\"version\":1}")).toThrow(StateStoreForwardFormatError);
    expect(check("{\"version\":1,\"rows\":[{\"a\":1}],\"minReader\":2}")).toThrow(StateStoreForwardFormatError);
    // Cut short inside the version: more digits could only make it larger.
    expect(check("{\"version\":2")).toThrow(StateStoreForwardFormatError);
    expect(check("{\"version\":1")).not.toThrow();
    expect(check("{\"version\":1,\"note\":\"a \\\" b\",\"minReader\":2,\"rows\":[]}")).toThrow(StateStoreForwardFormatError);
    for (const accepted of ["{\"version\":1,\"rows\":[]}", "{\"rows\":[{\"version\":2}]}", "{\"version\":\"2\"}", "[2]", "null", "", "{ damaged"]) {
      expect(check(accepted), accepted).not.toThrow();
    }
    // Content that only looks like a version is data.
    expect(check("{\"version\":1,\"rows\":[{\"minReader\":9}]}")).not.toThrow();
    rmSync(file());
    expect(() => assertJsonStoreFileSupported(id, file())).not.toThrow();
  });

  test("a file that replaces the one just read or written is not taken for it, even at the same length", () => {
    const current = JSON.stringify({ version: 1, rows: [], padding: "x".repeat(40) });
    const newer = JSON.stringify({ version: 1, rows: [], minReader: 2, padding: "x".repeat(26) });
    expect(newer.length).toBe(current.length);
    const replace = (): void => { writeFileSync(file() + ".new", newer); renameSync(file() + ".new", file()); };
    writeFileSync(file(), current);
    const read = readStoreFile(file());
    replace();
    read.accept();
    expect(() => assertJsonStoreFileSupported(id, file())).toThrow(StateStoreForwardFormatError);
    noteWrittenStoreFile(file(), Buffer.from(current));
    expect(() => assertJsonStoreFileSupported(id, file())).toThrow(StateStoreForwardFormatError);
  });

  test("a file that was accepted once is checked again after it changed", () => {
    writeFileSync(file(), "{\"version\":1,\"rows\":[]}");
    assertJsonStoreFileSupported(id, file());
    assertJsonStoreFileSupported(id, file());
    writeFileSync(file(), "{\"version\":1,\"rows\":[],\"minReader\":2}");
    expect(() => assertJsonStoreFileSupported(id, file())).toThrow(StateStoreForwardFormatError);
  });

  /**
   * Run a child script with few file descriptors, which `exhaust()` uses up and `release()` gives back.
   * The limit is a POSIX one, and it has to be real: SQLite opens the files itself. Bun on macOS reports
   * it as EBADF. The script prints the hashes that have to survive the end of the process.
   */
  function expectKeptWithoutDescriptors(path: string, script: string): void {
    const child = Bun.spawnSync(["sh", "-c", 'ulimit -n 128 && exec "$0" -e "$1" "$2"', process.execPath, `
      import { Database } from "bun:sqlite";
      import { closeSync, openSync } from "node:fs";
      import { ApiKeyBudgetStore } from ${JSON.stringify(repoPath("src/server/api-key-budgets/store.ts"))};
      import { closeWithoutCheckpoint, readSqliteUserVersion } from ${JSON.stringify(repoPath("src/state/sqlite-version-probe.ts"))};
      ${hashesSource}
      const taken = [];
      const exhaust = () => { try { for (;;) taken.push(openSync("/dev/null", "r")); } catch (error) { if (!taken.length || !(error.code === "EMFILE" || process.platform === "darwin" && error.code === "EBADF")) throw error; } };
      const release = () => { for (const descriptor of taken.splice(0)) closeSync(descriptor); };
      const upgrade = sql => { const newer = new Database(path); newer.exec(sql); newer.close(); console.log(hashes()); };
      ${script}`, path], { env: process.env });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(child.stdout.toString().trim()).toMatch(/^[0-9a-f]{64},[0-9a-f]{64}$/);
    expect([sha256(path), sha256(path + "-wal")].join()).toBe(child.stdout.toString().trim());
  }
  const refused = `
    let refused = new Database(path);
    refused.exec("PRAGMA journal_mode = WAL; CREATE TABLE kept(value TEXT)");
    upgrade("PRAGMA user_version = 99");
    exhaust();
    closeWithoutCheckpoint(refused, path);`;

  test.skipIf(process.platform === "win32")("a refused database keeps its WAL although no file descriptor is ever free again", () => {
    // Every store reads the version first, which is when the descriptors for this are set aside.
    expectKeptWithoutDescriptors(join(home, "exhausted.sqlite"), "readSqliteUserVersion(path);" + refused);
  });

  test.skipIf(process.platform === "win32")("a budget store upgraded unnoticed keeps its WAL although no file descriptor is free at exit", () => {
    expectKeptWithoutDescriptors(join(home, API_KEY_BUDGETS_DB_FILENAME), `
      const store = ApiKeyBudgetStore.open(process.env.OPENCODEX_HOME, path, { create: true });
      upgrade("UPDATE meta SET value = '2' WHERE key = 'schema_version'");
      exhaust();`);
  });

  test.skipIf(process.platform === "win32")("creating the coordinator sets the descriptors aside as well", () => {
    expectKeptWithoutDescriptors(join(realpathSync.native(home), "coordinator.sqlite"), `
      const { openCodexCoordinatorTransaction } = await import(${JSON.stringify(repoPath("src/codex/transition-state.ts"))});
      const created = openCodexCoordinatorTransaction(path);
      created.commit();
      created.close();` + refused);
  });

  for (const [ending, last] of [
    ["the next refusal", 'const another = new Database(path); another.query("PRAGMA user_version").get(); closeWithoutCheckpoint(another, path);'],
    ["the exit of the process", ""],
  ] as const) {
    test.skipIf(process.platform === "win32")("a refused database without descriptors set aside is closed at " + ending, () => {
      expectKeptWithoutDescriptors(join(home, "exhausted.sqlite"), refused + "refused = undefined; release(); Bun.gc(true);" + last);
    });
  }

  test("a database on a Windows network share gets an address SQLite accepts", () => {
    expect(sqliteFileUri("\\\\server\\share\\a b.sqlite", true)).toBe("file:////server/share/a%20b.sqlite");
    expect(sqliteFileUri("\\\\localhost\\C$\\a#b.sqlite", true)).toBe("file:////localhost/C%24/a%23b.sqlite");
    if (process.platform !== "win32") expect(sqliteFileUri("/tmp/a b.sqlite")).toBe("file:///tmp/a%20b.sqlite");
  });
});
