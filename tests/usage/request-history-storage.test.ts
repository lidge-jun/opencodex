/**
 * What the request-history index keeps on disk, and when its file goes away.
 *
 * The index stores where a ledger row is, never the row, so a stale position must not answer with
 * another request. Its file is removed after an upgrade or a month without a read, but only while
 * the ledger still holds everything it was built from and nobody has it open.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  appendFileSync, closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, writeFileSync, writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flushConfigDirHardeningForTests } from "../../src/config/paths";
import { removeOwnedConfigState } from "../../src/lib/config-ownership";
import { flushWindowsSecretAclReapsBeforeRemoval } from "../../src/lib/windows-secret-acl";
import { appendToIndexFile, retiredFilePath } from "../../src/routing/history/build-file";
import { ingestSourceTail, recordSourceMeta, REQUEST_HISTORY_INSERT_BATCH, RequestHistoryIndexStaleError, resetAndCreateSchema } from "../../src/routing/history/ingest";
import {
  flushHistoryFileDeletionsForTests,
  ledgerCoversIndex,
  setHistoryBeforeRemovalOpenHookForTests,
  setHistoryFreeBytesForTests,
  setHistoryRemovalBoundaryHookForTests,
  withSoleAccess,
} from "../../src/routing/history/index-files";
import {
  closeRequestHistoryIndex,
  maintainRequestHistoryIndex,
  openRequestHistoryIndex,
  openRequestHistoryIndexSync,
  queryRequestHistory,
  rebuildRequestHistoryIndex,
  requestHistoryDb,
  RequestHistoryIndexBusyError,
  requestHistoryRowById,
  RequestHistoryRowsUnavailableError,
  setRequestHistoryInlineTailMaxBytesForTests,
  setRequestHistoryRebuildJobFactoryForTests,
  setRequestHistoryWorkerRebuildMinBytesForTests,
  withRequestHistoryEntries,
} from "../../src/routing/history/indexer";
import { ROW_LOCATION_COLUMNS, type HistoryRowLocation } from "../../src/routing/history/query-sql";
import { HISTORY_SCHEMA_VERSION } from "../../src/routing/history/schema";
import { handleManagementAPI } from "../../src/server/management-api";
import { historyResponse, setHistoryBuildWaitMsForTests } from "../../src/server/management/history-response";
import { createRequestHistoryMaintenance } from "../../src/server/request-history-maintenance";
import { appendUsageEntry, currentUsageLogRevision, resetUsageReadCacheForTests, setPersistedLedgerIdentityPlatformForTests, usageLogPath, type PersistedUsageEntry } from "../../src/usage/log";
import type { OcxConfig } from "../../src/types";
import { ManagementRequest } from "../helpers/management-auth";
import { repoPath } from "../helpers/repo-root";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { FORMAT_3_DDL, writeFormat3Index } from "../helpers/request-history-format-3";

const DAY_MS = 86_400_000;
let home = "";
let previousHome: string | undefined;
let logged: string[] = [];
let logSpy: ReturnType<typeof spyOn>;

const indexPath = () => join(home, "routing-history.sqlite");
const keptPath = () => join(home, "routing-history-v3.sqlite");
const ids = (rows: PersistedUsageEntry[]) => rows.map(row => row.requestId);

function entry(requestId: string, timestamp: number, overrides: Partial<PersistedUsageEntry> = {}): PersistedUsageEntry {
  return { requestId, timestamp, provider: "a", model: "m1", status: 200, durationMs: 10, usageStatus: "reported", ...overrides };
}

function seed(count: number, from = 0): void {
  for (let index = from; index < from + count; index += 1) appendUsageEntry(entry(`req-${index}`, 1000 + index));
}

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-history-storage-"));
  process.env.OPENCODEX_HOME = home;
  resetUsageReadCacheForTests();
  closeRequestHistoryIndex();
  logged = [];
  logSpy = spyOn(console, "log").mockImplementation((...parts: unknown[]) => { logged.push(parts.join(" ")); });
});

afterEach(async () => {
  setPersistedLedgerIdentityPlatformForTests(undefined);
  setHistoryBeforeRemovalOpenHookForTests(undefined);
  setHistoryRemovalBoundaryHookForTests(undefined);
  logSpy.mockRestore();
  closeRequestHistoryIndex();
  setRequestHistoryInlineTailMaxBytesForTests(undefined);
  setRequestHistoryRebuildJobFactoryForTests(undefined);
  setRequestHistoryWorkerRebuildMinBytesForTests(undefined);
  setHistoryBuildWaitMsForTests(undefined);
  await flushHistoryFileDeletionsForTests();
  await flushConfigDirHardeningForTests();
  await flushWindowsSecretAclReapsBeforeRemoval(home);
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

describe("rows stay in the ledger", () => {
  test("the index holds no ledger text and returns rows from the ledger", async () => {
    const usage = { inputTokens: 987_654_321, outputTokens: 5 };
    appendUsageEntry(entry("only", 1000, { usage }));
    expect((await requestHistoryRowById("only"))?.usage).toMatchObject(usage);
    closeRequestHistoryIndex();
    for (const text of ["987654321", "inputTokens"]) {
      expect(readFileSync(usageLogPath(), "utf8")).toContain(text);
      expect(readFileSync(indexPath()).includes(text)).toBe(false);
    }
  });

  test("an in-place rewrite that swaps two rows never answers with the other row", async () => {
    seed(4);
    expect((await requestHistoryRowById("req-1"))?.timestamp).toBe(1001);
    const lines = readFileSync(usageLogPath(), "utf8").split("\n");
    [lines[1], lines[2]] = [lines[2]!, lines[1]!];
    const fd = openSync(usageLogPath(), "r+");
    try { writeSync(fd, lines.join("\n"), 0); } finally { closeSync(fd); }
    const row = await requestHistoryRowById("req-1");
    expect([row?.requestId, row?.timestamp]).toEqual(["req-1", 1001]);
    expect(ids((await queryRequestHistory({}, undefined, 10)).rows)).toEqual(["req-3", "req-2", "req-1", "req-0"]);
  });

  test("a row rewritten in place under the same id is indexed again", async () => {
    seed(3);
    expect((await queryRequestHistory({ provider: "a" }, undefined, 10)).rows).toHaveLength(3);
    const text = readFileSync(usageLogPath(), "utf8").replace('"requestId":"req-1","timestamp":1001,"provider":"a"', '"requestId":"req-1","timestamp":1001,"provider":"b"');
    expect(text).toContain('"provider":"b"');
    const fd = openSync(usageLogPath(), "r+");
    try { writeSync(fd, text, 0); } finally { closeSync(fd); }
    expect(ids((await queryRequestHistory({ provider: "a" }, undefined, 10)).rows)).toEqual(["req-2", "req-0"]);
    expect(ids((await queryRequestHistory({ provider: "b" }, undefined, 10)).rows)).toEqual(["req-1"]);
  });

  test.skipIf(process.platform === "win32")("an index another process rebuilt is opened again", async () => {
    seed(3);
    await openRequestHistoryIndex();
    const other = Bun.spawnSync([process.execPath, "-e", `
      const index = await import(${JSON.stringify(repoPath("src/routing/history/indexer.ts"))});
      const { renameSync, copyFileSync } = require("node:fs");
      const ledger = ${JSON.stringify(usageLogPath())};
      copyFileSync(ledger, ledger + ".next");
      renameSync(ledger + ".next", ledger);
      console.log((await index.openRequestHistoryIndex()).indexedRows);
      index.closeRequestHistoryIndex();
    `], { env: { ...process.env, OPENCODEX_HOME: home } });
    expect([other.exitCode, other.stdout.toString().trim(), other.stderr.toString()]).toEqual([0, "3", ""]);
    seed(1, 3);
    expect(ids((await queryRequestHistory({}, undefined, 10)).rows)).toEqual(["req-3", "req-2", "req-1", "req-0"]);
  });

  test("a page whose cursor row is gone repeats rows of that millisecond instead of skipping them", async () => {
    for (const id of ["a", "b", "c"]) appendUsageEntry(entry(id, 1000));
    const first = await queryRequestHistory({}, undefined, 1);
    expect(ids(first.rows)).toEqual(["c"]);
    writeFileSync(`${usageLogPath()}.next`, readFileSync(usageLogPath(), "utf8").split("\n").slice(0, 2).join("\n") + "\n");
    renameSync(`${usageLogPath()}.next`, usageLogPath());
    expect(ids((await queryRequestHistory({}, first.nextCursor, 10)).rows)).toEqual(["b", "a"]);
  });

  test("a ledger that keeps moving is reported as unavailable instead of guessed", async () => {
    seed(3);
    let selections = 0;
    const read = withRequestHistoryEntries(handle => {
      selections += 1;
      const rows = handle.query<HistoryRowLocation, []>(`SELECT ${ROW_LOCATION_COLUMNS} FROM history_rows ORDER BY byte_offset`).all();
      // Every read finds the first two rows swapped again.
      const lines = readFileSync(usageLogPath(), "utf8").split("\n");
      const fd = openSync(usageLogPath(), "r+");
      try { writeSync(fd, [lines[1], lines[0], ...lines.slice(2)].join("\n"), 0); } finally { closeSync(fd); }
      return { rows, onEntry: () => {}, finish: () => "answered" };
    });
    await expect(read).rejects.toBeInstanceOf(RequestHistoryRowsUnavailableError);
    expect(selections).toBe(2);
  });

  test("a trimmed ledger is indexed again and drops the removed rows", async () => {
    seed(6);
    await queryRequestHistory({}, undefined, 10);
    const kept = readFileSync(usageLogPath(), "utf8").split("\n").slice(3).join("\n");
    writeFileSync(`${usageLogPath()}.next`, kept);
    renameSync(`${usageLogPath()}.next`, usageLogPath());
    expect(ids((await queryRequestHistory({}, undefined, 10)).rows)).toEqual(["req-5", "req-4", "req-3"]);
    expect(await requestHistoryRowById("req-1")).toBeNull();
  });
});

describe("an index in the old format", () => {
  test("a pre-stage projection rebuilds stage selectors from the unchanged canonical ledger", async () => {
    appendUsageEntry(entry("ordinary", 1000));
    appendUsageEntry(entry("one", 1000, { classifierStage: "stage1" }));
    appendUsageEntry(entry("two", 1000, { classifierStage: "stage2" }));
    const canonical = readFileSync(usageLogPath());
    await queryRequestHistory({}, undefined, 10);
    closeRequestHistoryIndex();
    const old = new Database(indexPath());
    try {
      // Version 4 had no stage projection. Keep the source identity and positions valid so
      // only schema-version handling can recover the newly queryable facts.
      old.exec("DROP INDEX IF EXISTS idx_history_classifier_stage");
      if ((old.query("PRAGMA table_info(history_rows)").all() as Array<{ name: string }>).some(column => column.name === "classifier_stage")) {
        old.exec("ALTER TABLE history_rows DROP COLUMN classifier_stage");
      }
      old.query("UPDATE schema_meta SET value = '4' WHERE key = 'schema_version'").run();
    } finally { old.close(); }
    const page = await queryRequestHistory({ classifierStage: "all" }, undefined, 1);
    expect(ids(page.rows)).toEqual(["two"]);
    expect(page.hasMore).toBe(true);
    const finalPage = await queryRequestHistory({ classifierStage: "all" }, page.nextCursor, 1);
    expect(ids(finalPage.rows)).toEqual(["one"]);
    expect(finalPage.hasMore).toBe(false);
    expect(finalPage.nextCursor).toBeUndefined();
    expect(ids((await queryRequestHistory({}, undefined, 10)).rows)).toEqual(["two", "one", "ordinary"]);
    expect(readFileSync(usageLogPath())).toEqual(canonical);
  });

  test("upkeep removes it without building a new one, and the next read builds it", async () => {
    seed(5);
    writeFormat3Index(indexPath());
    const bytes = statSync(indexPath()).size;
    expect(maintainRequestHistoryIndex()).toBe("removed");
    await flushHistoryFileDeletionsForTests();
    expect(readdirSync(home).filter(name => name.startsWith("routing-history"))).toEqual([]);
    expect(logged).toEqual([`[request-history] removed the old index (format 3), freed ${Math.round(bytes / 1e6)} MB; it is rebuilt when request history is next used`]);
    expect(ids((await queryRequestHistory({}, undefined, 10)).rows)).toEqual(["req-4", "req-3", "req-2", "req-1", "req-0"]);
  });

  test("a removed file a crashed process left behind is swept", async () => {
    const gone = Bun.spawn([process.execPath, "-e", ""]);
    await gone.exited;
    const leftover = retiredFilePath(indexPath(), gone.pid);
    writeFileSync(leftover, "x");
    expect(maintainRequestHistoryIndex()).toBe("absent");
    expect(existsSync(leftover)).toBe(false);
  });

  test("a read before upkeep replaces it too", async () => {
    seed(3);
    writeFormat3Index(indexPath());
    expect((await queryRequestHistory({}, undefined, 10)).rows).toHaveLength(3);
    expect(existsSync(keptPath())).toBe(false);
    expect(logged.join("\n")).toContain("removed the old index (format 3)");
    expect(requestHistoryDb().query("SELECT name FROM sqlite_master WHERE name = 'requests'").get()).toBeNull();
  });

  for (const [name, minBytes] of [["inline", undefined], ["on the worker", 0]] as const) {
    test(`a manual rebuild ${name} treats an old index like the upgrade does`, async () => {
      setRequestHistoryWorkerRebuildMinBytesForTests(minBytes);
      seed(4);
      writeFormat3Index(indexPath());
      await rebuildRequestHistoryIndex();
      expect(requestHistoryDb().query("SELECT name FROM sqlite_master WHERE name = 'requests'").get()).toBeNull();
      expect(existsSync(keptPath())).toBe(false);
      closeRequestHistoryIndex();
      await flushHistoryFileDeletionsForTests();

      rmSync(indexPath(), { force: true });
      writeFormat3Index(indexPath());
      truncateSync(usageLogPath(), Math.floor(statSync(usageLogPath()).size / 2));
      await rebuildRequestHistoryIndex();
      const old = new Database(keptPath(), { readonly: true });
      try { expect(old.query("SELECT count(*) AS n FROM requests").get()).toEqual({ n: 4 }); } finally { old.close(); }
      expect((await queryRequestHistory({}, undefined, 10)).rows.length).toBeLessThan(4);
    });
  }

  for (const [name, lose] of [
    ["a shorter ledger", () => truncateSync(usageLogPath(), Math.floor(statSync(usageLogPath()).size / 2))],
    ["another ledger", () => { writeFileSync(`${usageLogPath()}.next`, readFileSync(usageLogPath())); renameSync(`${usageLogPath()}.next`, usageLogPath()); }],
  ] as const) {
    test(`with ${name}, the old file stays and is never indexed in the new format`, async () => {
      seed(4);
      writeFormat3Index(indexPath());
      lose();
      expect(maintainRequestHistoryIndex()).toBe("kept");
      expect(maintainRequestHistoryIndex()).toBe("kept");
      expect(logged.filter(line => line.includes("kept the old index"))).toHaveLength(1);
      expect(existsSync(indexPath())).toBe(true);

      await queryRequestHistory({}, undefined, 10);
      const old = new Database(keptPath(), { readonly: true });
      try {
        expect(old.query("SELECT count(*) AS n FROM requests").get()).toEqual({ n: 4 });
        expect(old.query("SELECT name FROM sqlite_master WHERE name LIKE '%history%'").all()).toEqual([]);
      } finally { old.close(); }
      // Uninstall still removes it.
      closeRequestHistoryIndex();
      expect(removeOwnedConfigState(home)).toEqual({ status: "removed", residualPaths: [] });
      expect(existsSync(keptPath())).toBe(false);
    });
  }

  test("it is not touched while another process has it open", async () => {
    seed(3);
    writeFormat3Index(indexPath());
    const holder = Bun.spawn([process.execPath, "-e", `
      const { Database } = require("bun:sqlite");
      const db = new Database(${JSON.stringify(indexPath())});
      db.query("SELECT count(*) FROM requests").get();
      console.log("open");
      await Bun.stdin.text();
      db.close();
    `], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    try {
      const reader = holder.stdout.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("open");
      expect(maintainRequestHistoryIndex()).toBe("busy");
      await expect(queryRequestHistory({}, undefined, 10)).rejects.toBeInstanceOf(RequestHistoryIndexBusyError);
      expect(existsSync(indexPath())).toBe(true);
      expect(existsSync(keptPath())).toBe(false);
    } finally {
      holder.stdin.end();
      await holder.exited;
    }
    expect(maintainRequestHistoryIndex()).toBe("removed");
  });

  test.skipIf(process.platform === "win32")("a process that comes too early is refused, and a new index under the old name keeps its WAL", () => {
    seed(1);
    writeFormat3Index(indexPath());
    let refused: unknown;
    let next: Database | undefined;
    try {
      expect(withSoleAccess(indexPath(), () => {
        const early = new Database(indexPath());
        try { early.exec("PRAGMA journal_mode = WAL"); } catch (error) { refused = (error as { code?: string }).code; } finally { early.close(); }
        renameSync(indexPath(), keptPath());
        next = new Database(indexPath());
        next.exec("PRAGMA journal_mode = WAL; CREATE TABLE fresh (n); INSERT INTO fresh VALUES (7)");
      })).toBe(true);
      expect(refused).toBe("SQLITE_BUSY");
      expect(existsSync(`${indexPath()}-wal`)).toBe(true);
      expect(next!.query("SELECT n FROM fresh").get()).toEqual({ n: 7 });
    } finally { next?.close(); }
  });

  test.skipIf(process.platform === "win32")("a permission error is reported as one", () => {
    seed(1);
    writeFormat3Index(indexPath());
    expect(() => withSoleAccess(indexPath(), () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); })).toThrow("denied");
    // The lock is gone again.
    expect(maintainRequestHistoryIndex()).toBe("removed");
  });

  test("an older version's table creation leaves the new rows alone", async () => {
    seed(3);
    await openRequestHistoryIndex();
    closeRequestHistoryIndex();
    const old = new Database(indexPath());
    try {
      old.exec(FORMAT_3_DDL);
      expect(old.query("SELECT count(*) AS n FROM requests").get()).toEqual({ n: 0 });
      expect(old.query("SELECT value FROM schema_meta WHERE key = 'schema_version'").get()).toEqual({ value: String(HISTORY_SCHEMA_VERSION) });
    } finally { old.close(); }
  });
});

describe("an index nobody reads", () => {
  test("goes away after 30 days, counted from the last read", async () => {
    seed(3);
    await openRequestHistoryIndex();
    const now = Date.now();
    expect(maintainRequestHistoryIndex(now + 29 * DAY_MS)).toBe("kept");
    // A read moves the date: pretend the last one was ten days ago.
    requestHistoryDb().query("UPDATE schema_meta SET value = ? WHERE key = 'last_read_day'").run(String(Math.floor(now / DAY_MS) - 10));
    expect(maintainRequestHistoryIndex(now + 19 * DAY_MS)).toBe("kept");
    closeRequestHistoryIndex();
    await openRequestHistoryIndex();
    expect(maintainRequestHistoryIndex(now + 20 * DAY_MS)).toBe("kept");
    expect(maintainRequestHistoryIndex(now + 30 * DAY_MS)).toBe("removed");
    expect(logged.at(-1)).toContain("index, unused for 30 days");
    expect((await queryRequestHistory({}, undefined, 10)).rows).toHaveLength(3);
  });

  test("stays when the ledger lost rows it was built from", async () => {
    seed(4);
    await openRequestHistoryIndex();
    closeRequestHistoryIndex();
    truncateSync(usageLogPath(), 10);
    expect(maintainRequestHistoryIndex(Date.now() + 60 * DAY_MS)).toBe("kept");
    expect(existsSync(indexPath())).toBe(true);
  });

  test("upkeep looks once a day, and again on the next tick while the file is in use", async () => {
    seed(2);
    writeFormat3Index(indexPath());
    const holder = new Database(indexPath());
    holder.query("SELECT count(*) FROM requests").get();
    let now = Date.now();
    const tick = createRequestHistoryMaintenance(() => now);
    await tick();
    expect(existsSync(indexPath())).toBe(true);
    holder.close();
    await tick();
    expect(existsSync(indexPath())).toBe(false);
    writeFormat3Index(indexPath());
    now += DAY_MS - 1;
    await tick();
    expect(existsSync(indexPath())).toBe(true);
    now += 1;
    await tick();
    expect(existsSync(indexPath())).toBe(false);
  });
});

test("the row count stays right when an append ends between two batches", async () => {
  seed(3);
  await openRequestHistoryIndex();
  seed(REQUEST_HISTORY_INSERT_BATCH + 5, 3);
  const ledger = await import("../../src/usage/ledger-file");
  const open = ledger.openUsageLedger;
  // The second read fails, after the first batch was committed.
  const spy = spyOn(ledger, "openUsageLedger").mockImplementation((...args) => {
    const file = open(...args);
    let reads = 0;
    return { ...file, read: (target, offset, length, position) => {
      if (reads++ > 0) throw new Error("stopped");
      return file.read(target, offset, Math.min(length, Number(file.stat().size) - position - 10), position);
    } };
  });
  try { await expect(queryRequestHistory({}, undefined, 1)).rejects.toThrow("stopped"); } finally { spy.mockRestore(); }
  const { meta } = await queryRequestHistory({}, undefined, 1);
  const stored = requestHistoryDb().query<{ n: number }, []>("SELECT count(*) AS n FROM history_rows").get()!.n;
  expect([meta.indexedRows, stored]).toEqual([REQUEST_HISTORY_INSERT_BATCH + 8, REQUEST_HISTORY_INSERT_BATCH + 8]);
});

test("upkeep that is still loading when the proxy stops leaves the index alone", async () => {
  seed(3);
  writeFormat3Index(indexPath());
  let stopped = false;
  const tick = createRequestHistoryMaintenance()(() => stopped);
  stopped = true;
  await tick;
  expect(existsSync(indexPath())).toBe(true);
  expect(logged).toEqual([]);
});

describe("indexing does not block the proxy", () => {
  test("a large lag is indexed on the worker while the published index stays in place", async () => {
    seed(5);
    expect((await rebuildRequestHistoryIndex()).lastError).toBe("manual rebuild requested");
    const handle = requestHistoryDb();
    setRequestHistoryInlineTailMaxBytesForTests(0);
    seed(400, 5);
    expect(() => openRequestHistoryIndexSync()).toThrow(RequestHistoryIndexBusyError);
    let ticked = false;
    setTimeout(() => { ticked = true; }, 0);
    const page = await queryRequestHistory({}, undefined, 3);
    expect(ticked).toBe(true);
    expect(ids(page.rows)).toEqual(["req-404", "req-403", "req-402"]);
    expect(page.meta.indexedRows).toBe(405);
    expect(page.meta.lastError).toBe("");
    expect(page.meta.indexedOffset).toBe(statSync(usageLogPath()).size);
    expect(requestHistoryDb()).toBe(handle);
  });

  test("an append refuses an index that was replaced meanwhile", async () => {
    seed(3);
    const { indexedOffset } = await openRequestHistoryIndex();
    closeRequestHistoryIndex();
    seed(2, 3);
    const revision = currentUsageLogRevision()!;
    const replaced = new Database(indexPath());
    resetAndCreateSchema(replaced);
    recordSourceMeta(replaced, revision);
    replaced.close();
    expect(() => appendToIndexFile(indexPath(), indexedOffset, revision)).toThrow(RequestHistoryIndexStaleError);
    expect(ids((await queryRequestHistory({}, undefined, 10)).rows)).toHaveLength(5);
  });

  test("an unterminated last line does not restart the worker forever", async () => {
    seed(3);
    const rebuilt = await rebuildRequestHistoryIndex();
    expect(rebuilt.lastError).toBe("manual rebuild requested");
    setRequestHistoryInlineTailMaxBytesForTests(0);
    appendFileSync(usageLogPath(), JSON.stringify(entry("torn", 9000)).slice(0, 50));
    const partial = await queryRequestHistory({}, undefined, 10);
    expect(partial.rows).toHaveLength(3);
    expect(partial.meta.lastError).toBe(rebuilt.lastError);
    expect((await queryRequestHistory({}, undefined, 10)).rows).toHaveLength(3);
  });

  test("too little free space is reported before any build starts", async () => {
    const restore = setHistoryFreeBytesForTests(() => 1_000_000);
    let spawned = 0;
    setRequestHistoryRebuildJobFactoryForTests(() => { spawned += 1; throw new Error("not expected"); });
    setRequestHistoryWorkerRebuildMinBytesForTests(0);
    try {
      seed(3);
      await expect(openRequestHistoryIndex()).rejects.toThrow("needs about 67 MB of free disk space to build its index, and 1 MB is free");
      expect(spawned).toBe(0);
    } finally { restore(); }
  });

  test("requests that were told to come back do no work when the build ends", async () => {
    seed(3);
    setRequestHistoryWorkerRebuildMinBytesForTests(0);
    setHistoryBuildWaitMsForTests(0);
    const config: OcxConfig = { port: 10100, defaultProvider: "a", providers: {} };
    let reads = 0;
    const ask = () => historyResponse(async ready => {
      await ready();
      reads += 1;
      return new Response((await queryRequestHistory({}, undefined, 10)).rows.map(row => row.requestId).join());
    }, new Request("http://localhost/api/request-history"), config);
    const early = await Promise.all(Array.from({ length: 8 }, ask));
    expect(early.map(response => response.status)).toEqual(Array(8).fill(503));
    await openRequestHistoryIndex();
    // Every waiter of the shared build has run its next step by now.
    await new Promise<void>(resolve => { setTimeout(resolve, 0); });
    expect(reads).toBe(0);
    const answer = await ask();
    expect([answer.status, await answer.text(), reads]).toEqual([200, "req-2,req-1,req-0", 1]);
  });

  test("a request during a long build gets its progress instead of hanging", async () => {
    seed(3);
    setRequestHistoryWorkerRebuildMinBytesForTests(0);
    setHistoryBuildWaitMsForTests(5);
    setRequestHistoryRebuildJobFactoryForTests(() => ({
      progress: { bytesRead: 2_150_000_000, bytesTotal: 8_600_000_000 },
      build: () => new Promise<number>(() => {}),
      dispose: async () => {},
      afterExit: async (cleanup: () => void) => { cleanup(); },
    }));
    const config: OcxConfig = { port: 10100, defaultProvider: "a", providers: {} };
    // A request that can never succeed does not wait, and does not start a build.
    for (const cursor of ["not-a-cursor", ""]) {
      const invalid = new ManagementRequest("http://localhost/api/request-history?cursor=" + cursor, { method: "GET" });
      const refused = (await handleManagementAPI(invalid, new URL(invalid.url), config, { refreshCodexCatalog: async () => {} }))!;
      expect([cursor, refused.status, (await refused.json()).error.code]).toEqual([cursor, 400, "invalid_cursor"]);
    }
    for (const path of ["/api/request-history", "/api/request-history/req-1", "/api/routing-analytics"]) {
      const req = new ManagementRequest(`http://localhost${path}`, { method: "GET" });
      const response = (await handleManagementAPI(req, new URL(req.url), config, { refreshCodexCatalog: async () => {} }))!;
      expect([path, response.status, response.headers.get("Retry-After")]).toEqual([path, 503, "5"]);
      expect(await response.json()).toEqual({ error: {
        code: "request_history_building",
        message: "Request history is being indexed in the background: 25% of 8.6 GB read. Try again shortly.",
        progress: { percent: 25, bytesRead: 2_150_000_000, bytesTotal: 8_600_000_000 },
      } });
    }
  });

  test("old-format retirement tolerates macOS/APFS device drift while staying strict on non-darwin", async () => {
    seed(3);
    const live = currentUsageLogRevision()!;
    const drifted = { ...live, dev: String(BigInt(live.dev) + 3n) };

    expect(ledgerCoversIndex({
      schemaVersion: "3",
      source: { path: drifted.path, dev: drifted.dev, ino: drifted.ino, birthtimeMs: drifted.birthtimeMs },
      indexedOffset: live.size,
      lastUsedDay: 0,
    }, live, "darwin")).toBe(true);
    expect(ledgerCoversIndex({
      schemaVersion: "3",
      source: { path: drifted.path, dev: drifted.dev, ino: drifted.ino, birthtimeMs: drifted.birthtimeMs },
      indexedOffset: live.size,
      lastUsedDay: 0,
    }, live, "linux")).toBe(false);

    const writeDriftedFormat3 = () => {
      writeFormat3Index(indexPath());
      const db = new Database(indexPath());
      try {
        db.query("UPDATE schema_meta SET value = ? WHERE key = 'source_dev'").run(drifted.dev);
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      } finally {
        db.close();
      }
    };

    // On darwin, an old v3 index whose source_dev drifted is still covered and gets removed on upgrade.
    setPersistedLedgerIdentityPlatformForTests("darwin");
    writeDriftedFormat3();
    expect(ids((await queryRequestHistory({}, undefined, 10)).rows)).toEqual(["req-2", "req-1", "req-0"]);
    expect(existsSync(keptPath())).toBe(false);
    closeRequestHistoryIndex();

    // On linux, a different source_dev is not treated as covered and the old v3 file is preserved.
    setPersistedLedgerIdentityPlatformForTests("linux");
    rmSync(indexPath(), { force: true });
    rmSync(`${indexPath()}-wal`, { force: true });
    rmSync(`${indexPath()}-shm`, { force: true });
    writeDriftedFormat3();
    expect(ids((await queryRequestHistory({}, undefined, 10)).rows)).toEqual(["req-2", "req-1", "req-0"]);
    expect(existsSync(keptPath())).toBe(true);
  });

  test("drifted macOS retirement preserves the index on in-place content mismatch", async () => {
    seed(3);
    const live = currentUsageLogRevision()!;
    const driftedDev = String(BigInt(live.dev) + 7n);

    // Format 3: same-length in-place rewrite after device drift must keep routing-history-v3.sqlite.
    writeFormat3Index(indexPath());
    let db = new Database(indexPath());
    try {
      db.query("UPDATE schema_meta SET value = ? WHERE key = 'source_dev'").run(driftedDev);
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      db.close();
    }
    const rewritten = readFileSync(usageLogPath(), "utf8").replace('"provider":"a"', '"provider":"z"');
    const fd = openSync(usageLogPath(), "r+");
    try { writeSync(fd, rewritten, 0); } finally { closeSync(fd); }

    setPersistedLedgerIdentityPlatformForTests("darwin");
    expect(maintainRequestHistoryIndex()).toBe("kept");
    expect(existsSync(indexPath())).toBe(true);
    expect(ids((await queryRequestHistory({}, undefined, 10)).rows)).toEqual(["req-2", "req-1", "req-0"]);
    expect(existsSync(keptPath())).toBe(true);
    closeRequestHistoryIndex();

    // Format 4 unused 30 days: unchanged drifted index is removed; rewritten drifted index is kept.
    rmSync(keptPath(), { force: true });
    await openRequestHistoryIndex();
    closeRequestHistoryIndex();
    db = new Database(indexPath());
    try {
      db.query("UPDATE schema_meta SET value = ? WHERE key = 'source_dev'").run(String(BigInt(currentUsageLogRevision()!.dev) + 9n));
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      db.close();
    }
    const rewrittenV4 = readFileSync(usageLogPath(), "utf8").replace('"provider":"z"', '"provider":"y"');
    const fd2 = openSync(usageLogPath(), "r+");
    try { writeSync(fd2, rewrittenV4, 0); } finally { closeSync(fd2); }
    expect(maintainRequestHistoryIndex(Date.now() + 30 * DAY_MS)).toBe("kept");
    expect(existsSync(indexPath())).toBe(true);

    // Once rebuilt against current bytes, an unchanged drifted v4 unused 30 days is removed.
    await openRequestHistoryIndex();
    closeRequestHistoryIndex();
    db = new Database(indexPath());
    try {
      db.query("UPDATE schema_meta SET value = ? WHERE key = 'source_dev'").run(String(BigInt(currentUsageLogRevision()!.dev) + 11n));
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      db.close();
    }
    expect(maintainRequestHistoryIndex(Date.now() + 30 * DAY_MS)).toBe("removed");
    await flushHistoryFileDeletionsForTests();
    expect(existsSync(indexPath())).toBe(false);
  });

  test("retirement aborts deletion and preserves the index if ledger coverage is lost at the removal boundary", async () => {
    seed(4);
    const live = currentUsageLogRevision()!;
    const driftedDev = String(BigInt(live.dev) + 13n);
    const writeDriftedFormat3 = () => {
      writeFormat3Index(indexPath());
      const db = new Database(indexPath());
      try {
        db.query("UPDATE schema_meta SET value = ? WHERE key = 'source_dev'").run(driftedDev);
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      } finally {
        db.close();
      }
    };

    const simulateRetention = () => {
      // Simulate retention trimming older rows and atomically replacing usage.jsonl (new inode).
      const keptLines = readFileSync(usageLogPath(), "utf8").split("\n").slice(2).join("\n");
      writeFileSync(`${usageLogPath()}.next`, keptLines);
      renameSync(`${usageLogPath()}.next`, usageLogPath());
    };

    setPersistedLedgerIdentityPlatformForTests("darwin");

    // 1. Unattended maintenance aborts deletion and keeps the old file intact.
    writeDriftedFormat3();
    setHistoryRemovalBoundaryHookForTests(() => {
      setHistoryRemovalBoundaryHookForTests(undefined);
      simulateRetention();
    });
    expect(maintainRequestHistoryIndex()).toBe("kept");
    expect(existsSync(indexPath())).toBe(true);
    const preserved = new Database(indexPath(), { readonly: true });
    try { expect(preserved.query("SELECT count(*) AS n FROM requests").get()).toEqual({ n: 4 }); } finally { preserved.close(); }

    // 2. Upgrade retirement aborts deletion and falls back to setting the old file aside.
    rmSync(indexPath(), { force: true });
    rmSync(`${indexPath()}-wal`, { force: true });
    rmSync(`${indexPath()}-shm`, { force: true });
    seed(2, 4);
    writeDriftedFormat3();
    setHistoryRemovalBoundaryHookForTests(() => {
      setHistoryRemovalBoundaryHookForTests(undefined);
      simulateRetention();
    });
    await queryRequestHistory({}, undefined, 10);
    expect(existsSync(keptPath())).toBe(true);
    const setAside = new Database(keptPath(), { readonly: true });
    try { expect(setAside.query("SELECT count(*) AS n FROM requests").get()).toEqual({ n: 4 }); } finally { setAside.close(); }
  });

  test("drifted unknown schema version with recognized table layout is preserved as unverifiable", async () => {
    seed(3);
    await openRequestHistoryIndex();
    closeRequestHistoryIndex();
    const unknownVersion = HISTORY_SCHEMA_VERSION + 1;
    const live = currentUsageLogRevision()!;
    const db = new Database(indexPath());
    try {
      db.query("UPDATE schema_meta SET value = ? WHERE key = 'schema_version'").run(String(unknownVersion));
      db.query("UPDATE schema_meta SET value = ? WHERE key = 'source_dev'").run(String(BigInt(live.dev) + 17n));
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      db.close();
    }

    setPersistedLedgerIdentityPlatformForTests("darwin");
    // Unattended maintenance must keep the unknown future format even though it has a `history_rows` table.
    expect(maintainRequestHistoryIndex()).toBe("kept");
    expect(existsSync(indexPath())).toBe(true);

    // Upgrade retirement must set it aside as routing-history-v<unknownVersion>.sqlite rather than deleting it.
    const keptUnknown = join(home, `routing-history-v${unknownVersion}.sqlite`);
    expect(ids((await queryRequestHistory({}, undefined, 10)).rows)).toEqual(["req-2", "req-1", "req-0"]);
    expect(existsSync(keptUnknown)).toBe(true);
  });

  test("drifted format-3 boundary scan crosses past 2 MiB of leading and trailing invalid lines", async () => {
    const firstRow = JSON.stringify(entry("req-first", 1000));
    const lastRow = JSON.stringify(entry("req-last", 1001));
    const invalidLine = `${"x".repeat(200)}\n`;
    const pad = invalidLine.repeat(Math.ceil((2.2 * 1024 * 1024) / invalidLine.length));
    const ledgerText = `${pad}${firstRow}\n${lastRow}\n${pad}`;
    writeFileSync(usageLogPath(), ledgerText);
    resetUsageReadCacheForTests();
    const live = currentUsageLogRevision()!;
    const driftedDev = String(BigInt(live.dev) + 19n);

    const writeFormat3Rows = () => {
      const db = new Database(indexPath(), { create: true });
      try {
        db.exec("PRAGMA journal_mode = WAL");
        db.exec(FORMAT_3_DDL);
        const insert = db.prepare("INSERT INTO requests (request_id, timestamp, provider, model, status, duration_ms, row_json) VALUES (?, ?, ?, ?, ?, ?, ?)");
        for (const raw of [firstRow, lastRow]) {
          const row = JSON.parse(raw) as PersistedUsageEntry;
          insert.run(row.requestId, row.timestamp, row.provider, row.model, row.status, row.durationMs, raw);
        }
        insert.finalize();
        const meta = db.prepare("INSERT INTO schema_meta (key, value) VALUES (?, ?)");
        for (const [key, value] of Object.entries({
          schema_version: 3, source_path: live.path, source_dev: driftedDev, source_ino: live.ino,
          source_birthtime_ms: live.birthtimeMs, source_size: live.size, source_mtime_ms: live.mtimeMs,
          indexed_offset: live.size, indexed_rows: 2, built_at_ms: Date.now(), last_error: "",
        })) meta.run(key, String(value));
        meta.finalize();
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      } finally {
        db.close();
      }
    };

    setPersistedLedgerIdentityPlatformForTests("darwin");
    writeFormat3Rows();
    expect(maintainRequestHistoryIndex()).toBe("removed");
    await flushHistoryFileDeletionsForTests();
    expect(existsSync(indexPath())).toBe(false);

    // Same layout, but modifying `req-last` in place beyond the 2 MiB window must preserve the index.
    writeFormat3Rows();
    const lastOffset = Buffer.byteLength(`${pad}${firstRow}\n`);
    const mutatedLast = lastRow.replace('"provider":"a"', '"provider":"z"');
    const fd = openSync(usageLogPath(), "r+");
    try { writeSync(fd, mutatedLast, lastOffset); } finally { closeSync(fd); }
    expect(maintainRequestHistoryIndex()).toBe("kept");
    expect(existsSync(indexPath())).toBe(true);
  });

  const buildFreshSuccessorAt = (
    targetPath: string,
    live: NonNullable<ReturnType<typeof currentUsageLogRevision>>,
    lastReadDay: number,
    reuseMarker?: string,
  ) => {
    const tmp = `${targetPath}.successor`;
    rmSync(tmp, { force: true });
    rmSync(`${tmp}-wal`, { force: true });
    rmSync(`${tmp}-shm`, { force: true });
    const db = new Database(tmp, { create: true });
    try {
      db.exec("PRAGMA journal_mode = WAL");
      resetAndCreateSchema(db);
      const count = ingestSourceTail(db, live.path, 0);
      recordSourceMeta(db, live, live.size, count);
      db.query("INSERT INTO schema_meta (key, value) VALUES ('last_read_day', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(lastReadDay));
      if (reuseMarker !== undefined) {
        db.query("INSERT INTO schema_meta (key, value) VALUES ('reuse_marker', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(reuseMarker);
      }
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      db.close();
    }
    rmSync(`${tmp}-wal`, { force: true });
    rmSync(`${tmp}-shm`, { force: true });
    renameSync(tmp, targetPath);
  };

  const prepareUnusedDriftedV4 = async (driftedDev: string) => {
    closeRequestHistoryIndex();
    rmSync(indexPath(), { force: true });
    rmSync(`${indexPath()}-wal`, { force: true });
    rmSync(`${indexPath()}-shm`, { force: true });
    await openRequestHistoryIndex();
    closeRequestHistoryIndex();
    const db = new Database(indexPath());
    try {
      db.query("UPDATE schema_meta SET value = ? WHERE key = 'source_dev'").run(driftedDev);
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      db.close();
    }
  };

  test("maintenance and retirement re-check locked index identity and eligibility before removal", async () => {
    seed(4);
    const live = currentUsageLogRevision()!;
    const driftedDev = String(BigInt(live.dev) + 23n);
    const futureNow = Date.now() + 30 * DAY_MS;

    setPersistedLedgerIdentityPlatformForTests("darwin");

    // 1. Freshly rebuilt successor replaces the file BEFORE sole access opens it: must be kept.
    await prepareUnusedDriftedV4(driftedDev);
    setHistoryBeforeRemovalOpenHookForTests(() => {
      setHistoryBeforeRemovalOpenHookForTests(undefined);
      buildFreshSuccessorAt(indexPath(), live, Math.floor(futureNow / DAY_MS));
    });
    expect(maintainRequestHistoryIndex(futureNow)).toBe("kept");
    expect(existsSync(indexPath())).toBe(true);
    const check = new Database(indexPath());
    try {
      expect((check.query("SELECT value FROM schema_meta WHERE key = 'source_dev'").get() as { value: string }).value).toBe(live.dev);
    } finally { check.close(); }

    // 3. Same inode gets read (`last_read_day` bumped) or advances `indexed_offset` before lock: must be kept.
    await prepareUnusedDriftedV4(driftedDev);
    setHistoryBeforeRemovalOpenHookForTests(() => {
      setHistoryBeforeRemovalOpenHookForTests(undefined);
      const db = new Database(indexPath());
      try {
        db.query("INSERT INTO schema_meta (key, value) VALUES ('last_read_day', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
          .run(String(Math.floor(futureNow / DAY_MS)));
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      } finally { db.close(); }
    });
    expect(maintainRequestHistoryIndex(futureNow)).toBe("kept");
    expect(existsSync(indexPath())).toBe(true);

    // 4. Same inode advances `indexed_offset` beyond live ledger size before lock: must be kept.
    await prepareUnusedDriftedV4(driftedDev);
    setHistoryBeforeRemovalOpenHookForTests(() => {
      setHistoryBeforeRemovalOpenHookForTests(undefined);
      const db = new Database(indexPath());
      try {
        db.query("UPDATE schema_meta SET value = ? WHERE key = 'indexed_offset'").run(String(live.size + 128));
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      } finally { db.close(); }
    });
    expect(maintainRequestHistoryIndex(futureNow)).toBe("kept");
    expect(existsSync(indexPath())).toBe(true);

    // 5. Concurrent upgrade to v4 during `retireOldFormat` reuses the new v4 file in place without recreating it or creating -v3.
    closeRequestHistoryIndex();
    rmSync(indexPath(), { force: true });
    rmSync(`${indexPath()}-wal`, { force: true });
    rmSync(`${indexPath()}-shm`, { force: true });
    rmSync(keptPath(), { force: true });
    writeFormat3Index(indexPath());
    const v3Db = new Database(indexPath());
    try {
      v3Db.query("UPDATE schema_meta SET value = ? WHERE key = 'source_dev'").run(driftedDev);
      v3Db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally { v3Db.close(); }
    setHistoryBeforeRemovalOpenHookForTests(() => {
      setHistoryBeforeRemovalOpenHookForTests(undefined);
      buildFreshSuccessorAt(indexPath(), live, Math.floor(Date.now() / DAY_MS), "preserved");
    });
    expect(ids((await queryRequestHistory({}, undefined, 10)).rows)).toEqual(["req-3", "req-2", "req-1", "req-0"]);
    expect(existsSync(keptPath())).toBe(false);
    expect(requestHistoryDb().query("SELECT value FROM schema_meta WHERE key = 'reuse_marker'").get()).toEqual({ value: "preserved" });
  });

  // POSIX-only: on win32, renaming over an open SQLite handle returns a sharing violation before the boundary check.
  test.skipIf(process.platform === "win32")("removal-boundary replacement after sole access keeps the fresh successor", async () => {
    seed(4);
    const live = currentUsageLogRevision()!;
    const driftedDev = String(BigInt(live.dev) + 23n);
    const futureNow = Date.now() + 30 * DAY_MS;

    setPersistedLedgerIdentityPlatformForTests("darwin");
    await prepareUnusedDriftedV4(driftedDev);
    setHistoryRemovalBoundaryHookForTests(() => {
      setHistoryRemovalBoundaryHookForTests(undefined);
      buildFreshSuccessorAt(indexPath(), live, Math.floor(futureNow / DAY_MS));
    });
    expect(maintainRequestHistoryIndex(futureNow)).toBe("kept");
    expect(existsSync(indexPath())).toBe(true);
    const check = new Database(indexPath());
    try {
      expect((check.query("SELECT value FROM schema_meta WHERE key = 'source_dev'").get() as { value: string }).value).toBe(live.dev);
    } finally { check.close(); }
  });
});
