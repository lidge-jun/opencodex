/** When the server compresses old usage rows, what it reports, and the commands around it. */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordServingRuntime, seenRuntimesPath } from "../../src/config/serving-runtimes";
import { olderInstallOnHome, startUsageLedgerCompaction, type UsageLedgerCompaction, type UsageLedgerCompactionOptions } from "../../src/server/usage-ledger-compaction";
import { startServer } from "../../src/server";
import { configureUsageLedger, startConfiguredLedgerCompaction, usageLedgerSettings } from "../../src/server/usage-ledger-retention";
import { readCompactionFailure } from "../../src/usage/ledger-compaction";
import type { CompactionReply, CompactionRequest } from "../../src/usage/ledger-compaction-worker";
import { usageSegmentsDir } from "../../src/usage/ledger-layout";
import { appendUsageEntry, resetUsageReadCacheForTests, usageLogPath } from "../../src/usage/log";
import { acquireSpendLedgerOwner } from "../../src/lib/spend-ledger-owner";
import { repoPath } from "../helpers/repo-root";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let home = "";
let previousHome: string | undefined;
let active: UsageLedgerCompaction | null = null;

beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-ledger-schedule-"));
  process.env.OPENCODEX_HOME = home;
  writeFileSync(join(home, "serving-runtimes.json"), JSON.stringify({ runtimes: [] }));
  writeFileSync(seenRuntimesPath(home), JSON.stringify({ runtimes: [] }));
  resetUsageReadCacheForTests();
});
afterEach(async () => {
  active?.stop();
  await active?.drain();
  active = null;
  configureUsageLedger({});
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

const row = (id: number): string => JSON.stringify({ requestId: "r" + id, timestamp: 1000 + id, provider: "a", model: "m", status: 200, durationMs: 5, usageStatus: "reported" }) + "\n";
const rows = (from: number, to: number): string => Array.from({ length: to - from }, (_, index) => row(from + index)).join("");
const parts = (): string[] => existsSync(usageSegmentsDir(usageLogPath())) ? readdirSync(usageSegmentsDir(usageLogPath())).filter(name => name.endsWith(".zst")) : [];

function start(options: Partial<UsageLedgerCompactionOptions> & { replies?: CompactionReply[] } = {}) {
  const requests: CompactionRequest[] = [];
  const { promise: called, resolve: markCalled } = Promise.withResolvers<void>();
  const { replies = [{ type: "done", outcome: { kind: "idle" } }], ...rest } = options;
  active = startUsageLedgerCompaction({
    settings: () => ({ enabled: true }), isIdle: () => true, onLedgerReplaced: () => {}, startDelayMs: 0, rotateBytes: 5000,
    run: async request => { requests.push(request); markCalled(); return replies[Math.min(requests.length, replies.length) - 1]!; },
    ...rest,
  });
  return { requests, called };
}

describe("when it runs", () => {
  test("a small ledger starts no timer, and the append that makes it large does", async () => {
    writeFileSync(usageLogPath(), rows(0, 5));
    const timers = spyOn(globalThis, "setTimeout");
    const { requests, called } = start();
    try {
      active!.noteAppend();
      expect(timers).not.toHaveBeenCalled();
    } finally { timers.mockRestore(); }
    appendFileSync(usageLogPath(), rows(5, 100));
    active!.noteAppend();
    active!.noteAppend();
    await called;
    await active!.drain();
    expect(requests).toEqual([{ ledgerPath: usageLogPath(), rotate: true, rotateBytes: 5000 }]);
  });

  test("the setting off and a plain ledger do nothing at all", async () => {
    writeFileSync(usageLogPath(), rows(0, 100));
    configureUsageLedger({});
    expect(await startConfiguredLedgerCompaction(() => true)).toBeNull();
    const { requests } = start({ settings: () => ({ enabled: false }) });
    active!.noteAppend();
    await active!.drain();
    expect(requests).toEqual([]);
    expect(existsSync(usageSegmentsDir(usageLogPath()))).toBe(false);
  });

  test("a failure is logged once, stays visible and is not tried again by the next append", async () => {
    writeFileSync(usageLogPath(), rows(0, 100));
    const warnings = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { requests, called } = start({ replies: [{ type: "failed", reason: "the disk did not confirm a full flush (errno 45)" }] });
      await called;
      await active!.drain();
      active!.noteAppend();
      await active!.drain();
      expect(requests).toHaveLength(1);
      expect(warnings).toHaveBeenCalledTimes(1);
      expect(String(warnings.mock.calls[0])).toContain("no space is being saved");
      expect(readCompactionFailure(usageLogPath())!.reason).toContain("full flush");
      active!.stop();
      // The same reason after a restart is not logged again, and success clears it.
      const again = start({ replies: [{ type: "failed", reason: "the disk did not confirm a full flush (errno 45)" }] });
      await again.called;
      await active!.drain();
      expect(warnings).toHaveBeenCalledTimes(1);
      active!.stop();
      const good = start();
      await good.called;
      await active!.drain();
      expect(readCompactionFailure(usageLogPath())).toBeNull();
    } finally { warnings.mockRestore(); }
  });

  test("an older install that used this home lately stops it with an explanation", async () => {
    writeFileSync(usageLogPath(), rows(0, 100));
    const command = [process.execPath, repoPath("package.json")];
    const now = Date.now();
    const record = { command, version: "2.100.30", servedAt: new Date(now).toISOString() };
    expect(olderInstallOnHome([record], now)).toBe(record);
    expect(olderInstallOnHome([{ ...record, readsCompressedUsage: true }], now)).toBeNull();
    expect(olderInstallOnHome([{ ...record, servedAt: new Date(now - 31 * 86_400_000).toISOString() }], now)).toBeNull();
    expect(olderInstallOnHome([{ ...record, command: [join(home, "gone")] }], now)).toBeNull();
    writeFileSync(join(home, "serving-runtimes.json"), JSON.stringify({ runtimes: [record] }));
    const { promise: warned, resolve } = Promise.withResolvers<string>();
    const warnings = spyOn(console, "warn").mockImplementation(message => { resolve(String(message)); });
    try {
      const { requests } = start();
      expect(await warned).toContain("2.100.30");
      expect(requests).toEqual([]);
      expect(readFileSync(usageLogPath(), "utf8")).toBe(rows(0, 100));
    } finally { warnings.mockRestore(); }
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an older install in a folder that cannot be opened counts as still there", () => {
    const folder = join(home, "other");
    mkdirSync(folder);
    const command = [join(folder, "ocx")];
    writeFileSync(command[0]!, "");
    const older = { command, version: "2.100.30", servedAt: new Date().toISOString() };
    chmodSync(folder, 0);
    try { expect(olderInstallOnHome([older], Date.now())).toEqual(older); } finally { chmodSync(folder, 0o700); }
    rmSync(folder, { recursive: true });
    expect(olderInstallOnHome([older], Date.now())).toBeNull();
  });

  test("another program that keeps the ledger open is asked ten more times, and as often again a day later", async () => {
    writeFileSync(usageLogPath(), rows(0, 100));
    const delays: number[] = [];
    const later = globalThis.setTimeout;
    const { promise: enough, resolve } = Promise.withResolvers<void>();
    // Every wait between two passes is over at once. Its length is what this is about. Other timers stay as they
    // are: on Windows they guard the commands that set the permissions of the folder.
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(((work: () => void, delay?: number) => {
      if (!/ schedule \(.*usage-ledger-compaction\.ts/.test(new Error().stack!)) return later(work, delay);
      delays.push(delay ?? 0);
      if (delays.length > 30) resolve();
      return later(work, delays.length > 30 ? 60_000 : 0);
    }) as typeof setTimeout);
    const warnings = spyOn(console, "warn").mockImplementation(() => {});
    try {
      let ended = 0;
      start({ run: async () => {
        // Like the one that guards a permission command.
        const guard = setTimeout(() => { ended += 1; }, 30_000);
        await Bun.sleep(1);
        clearTimeout(guard);
        return { type: "done", outcome: { kind: "in-use" } };
      } });
      await enough;
      expect(ended).toBe(0);
    } finally { timers.mockRestore(); warnings.mockRestore(); }
    const day = delays.indexOf(86_400_000);
    expect(delays.slice(day - 10, day + 12)).toEqual([...Array(10).fill(60_000), 86_400_000, ...Array(10).fill(60_000), 86_400_000]);
    expect(readCompactionFailure(usageLogPath())!.reason).toContain("keeps usage.jsonl open");
  });

  test("a list of installs that cannot be trusted stops it as well", async () => {
    writeFileSync(usageLogPath(), rows(0, 100));
    const path = join(home, "serving-runtimes.json");
    const list = (record: object) => () => writeFileSync(path, JSON.stringify({ runtimes: [record] }));
    const readable = { command: [process.execPath], version: "2.100.40", servedAt: new Date().toISOString(), readsCompressedUsage: true };
    const undated = { command: [process.execPath], version: "2.100.30", servedAt: "not-a-date" };
    for (const damage of [() => rmSync(path), () => writeFileSync(path, "{"), () => { list(readable)(); rmSync(seenRuntimesPath(home)); }, () => writeFileSync(seenRuntimesPath(home), "{"), list({ version: "2.100.30" }), list(undated)]) {
      damage();
      const { promise: warned, resolve } = Promise.withResolvers<string>();
      const warnings = spyOn(console, "warn").mockImplementation(message => { resolve(String(message)); });
      try {
        const { requests } = start();
        expect(await warned).toContain("cannot tell whether an older version");
        expect(requests).toEqual([]);
        active!.stop();
        rmSync(usageSegmentsDir(usageLogPath()), { recursive: true, force: true });
      } finally { warnings.mockRestore(); }
    }
  });

  test("after a damaged list was written again it waits 30 days, because an older install may be missing in it", async () => {
    writeFileSync(usageLogPath(), rows(0, 100));
    const path = join(home, "serving-runtimes.json");
    const own = { command: [process.execPath], version: "2.100.40", servedAt: new Date().toISOString(), readsCompressedUsage: true as const };
    writeFileSync(path, "{");
    recordServingRuntime(own, home);
    const { promise: warned, resolve } = Promise.withResolvers<string>();
    const warnings = spyOn(console, "warn").mockImplementation(message => { resolve(String(message)); });
    try {
      const { requests } = start();
      expect(await warned).toContain("may be missing in them");
      expect(requests).toEqual([]);
      active!.stop();
    } finally { warnings.mockRestore(); }
    writeFileSync(seenRuntimesPath(home), JSON.stringify({ runtimes: [own], incompleteSince: new Date(Date.now() - 31 * 86_400_000).toISOString() }));
    const { requests, called } = start();
    await called;
    expect(requests).toHaveLength(1);
  });

  test("a pass that is stopped while its folder is prepared starts no work", async () => {
    writeFileSync(usageLogPath(), rows(0, 100));
    // The settings are read last before the folder is prepared.
    const { requests } = start({ settings: () => { if (existsSync(usageSegmentsDir(usageLogPath()))) throw new Error("not expected"); return { enabled: true }; }, isIdle: () => { queueMicrotask(() => active!.stop()); return true; } });
    await Bun.sleep(5);
    await active!.drain();
    expect(requests).toEqual([]);
  });

  test("caches are refreshed when a pass fails after it dropped rows", async () => {
    writeFileSync(usageLogPath(), rows(0, 100));
    const warnings = spyOn(console, "warn").mockImplementation(() => {});
    try {
      let replaced = 0;
      const { promise: called, resolve } = Promise.withResolvers<void>();
      start({ onLedgerReplaced: () => { replaced += 1; }, run: async () => {
        // Created while the old one is there. Otherwise ext4 can give it the same number and creation time.
        writeFileSync(join(home, "other"), rows(50, 100));
        renameSync(join(home, "other"), usageLogPath());
        resolve();
        return { type: "failed", reason: "a file could not be deleted" };
      } });
      await called;
      await active!.drain();
      expect(replaced).toBe(1);
    } finally { warnings.mockRestore(); }
  });

  test("a server that fails to start leaves the settings of the running one alone", () => {
    configureUsageLedger({ usageLedgerCompression: true, usageLedgerMaxBytes: 5_000_000 });
    const taken = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
    try {
      writeFileSync(join(home, "config.json"), JSON.stringify({ hostname: "127.0.0.1", providers: {}, usageLedgerCompression: false }));
      expect(() => startServer(taken.port)).toThrow();
      expect(usageLedgerSettings()).toEqual({ usageLedgerCompression: true, usageLedgerMaxBytes: 5_000_000 });
    } finally { void taken.stop(true); }
  });

  test("the real worker compresses while requests are appended, and removes the plain file", async () => {
    writeFileSync(usageLogPath(), rows(0, 3000));
    configureUsageLedger({ usageLedgerCompression: true });
    const { promise: finished, resolve } = Promise.withResolvers<void>();
    const { called } = start({ run: undefined, graceMs: 0, rotateBytes: 100_000 });
    void called;
    const poll = setInterval(() => { if (parts().length > 0 && !readdirSync(usageSegmentsDir(usageLogPath())).some(name => name.endsWith(".pending.jsonl"))) resolve(); }, 10);
    for (let id = 0; id < 20; id += 1) {
      appendUsageEntry({ requestId: "late" + id, timestamp: 9000 + id, provider: "a", model: "m", status: 200, durationMs: 5, usageStatus: "reported" });
      await Bun.sleep(1);
    }
    await finished;
    clearInterval(poll);
    await active!.drain();
    // Windows has no such mode. There the folder gets its own permissions, or the pass fails.
    if (process.platform !== "win32") expect(statSync(usageSegmentsDir(usageLogPath())).mode & 0o777).toBe(0o700);
    const { stdout } = Bun.spawnSync([process.execPath, repoPath("src/cli/index.ts"), "storage", "ledger", "print"], { env: { ...process.env, OPENCODEX_HOME: home, HOME: home } });
    const printed = stdout.toString().trim().split("\n").map(line => JSON.parse(line).requestId as string);
    expect(printed.toSorted()).toEqual([...Array.from({ length: 3000 }, (_, id) => "r" + id), ...Array.from({ length: 20 }, (_, id) => "late" + id)].toSorted());
  });
});

describe("ocx storage ledger", () => {
  const run = (...args: string[]) => {
    const child = Bun.spawnSync([process.execPath, repoPath("src/cli/index.ts"), "storage", "ledger", ...args], { env: { ...process.env, OPENCODEX_HOME: home, HOME: home }, stderr: "pipe" });
    return { code: child.exitCode, out: child.stdout.toString(), err: child.stderr.toString() };
  };

  test("shows the saving, prints every row, and restores only with --yes and without a running proxy", async () => {
    const original = rows(0, 20_000);
    writeFileSync(usageLogPath(), original);
    const { compactUsageLedger } = await import("../../src/usage/ledger-compaction");
    await compactUsageLedger({ ledgerPath: usageLogPath(), rotate: true, rotateBytes: 5000, graceMs: 0 });
    appendFileSync(usageLogPath(), row(20_000));
    const status = JSON.parse(run("--json").out);
    expect(status).toMatchObject({ compression: false, historyBytes: original.length + row(20_000).length, compressedParts: 1, waitingFiles: 0 });
    expect(status.storedBytes).toBeLessThan(status.historyBytes / 4);
    expect(run("print").out).toBe(original + row(20_000));

    expect(run("restore").out).toContain("Nothing was changed");
    expect(parts()).toHaveLength(1);
    const lease = acquireSpendLedgerOwner(home);
    try {
      const refused = run("restore", "--yes");
      expect(refused.code).toBe(1);
      expect(refused.err).toContain("ocx stop");
      expect(parts()).toHaveLength(1);
    } finally { lease.release(); }
    // Programs that may append without the lease: ocx batch, and a proxy that only the pid file names.
    const other = async (args: string[], pidFile: boolean, message: string): Promise<void> => {
      const child = Bun.spawn([process.execPath, "-e", 'console.log("up"); await Bun.stdin.text();', ...args], { stdin: "pipe", stdout: "pipe" });
      await child.stdout.getReader().read();
      if (pidFile) writeFileSync(join(home, "ocx.pid"), String(child.pid));
      try {
        const stopped = run("restore", "--yes");
        expect(stopped).toMatchObject({ code: 1, out: "" });
        expect(stopped.err).toContain(message);
        expect(stopped.err).toContain(String(child.pid));
        expect(stopped.err).toContain("--ignore-running");
        expect(parts()).toHaveLength(1);
      } finally {
        child.kill();
        await child.exited;
      }
    };
    await other(["ocx", "batch"], false, "ocx batch");
    await other(["ocx", "start"], true, "a proxy");
    // An `ocx batch` of the developer who runs this test, for another home, must not matter here.
    const restored = run("restore", "--yes", "--ignore-running");
    expect(restored).toMatchObject({ code: 0, err: "" });
    expect(run("restore", "--yes", "--ignore-running")).toMatchObject({ code: 0, err: "" });
    expect(readFileSync(usageLogPath(), "utf8")).toBe(original + row(20_000));
    expect(statSync(usageLogPath()).size).toBe(status.historyBytes);
    expect(existsSync(usageSegmentsDir(usageLogPath()))).toBe(false);
    // Starts the command line about ten times, which takes longer than the default five seconds on a busy machine.
  }, 60_000);
});
