import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { admitCodexCliUpdateJob, readCodexCliUpdateJob, readFullCodexCliUpdateJobList, runCodexCliUpdateJob } from "../../src/codex/cli-update-job";
import { runCodexCliUpdatePlanInWorker } from "../../src/codex/cli-update-job-worker";
import { codexCliUpdateRecoveryBlocksAdmission, codexCliUpdateRecoveryBlocksAdmissionAsync, createCodexCliUpdateRecovery, inspectRecoveryFilesSteps } from "../../src/codex/cli-update-recovery";
import { cleanUpCodexCliUpdateRecords, codexCliUpdateRecordWriterGone, KEPT_CODEX_CLI_UPDATE_RECORDS as KEPT, removeFinishedCodexCliUpdateRecords } from "../../src/codex/cli-update-recovery-cleanup";
import { allocateCodexCliUpdateGateOwner, codexCliUpdateSelectionGate, resetCodexCliSelectionGatesForTests } from "../../src/codex/cli-update-selection-gate";
import { hardenSecretDirAsync } from "../../src/lib/windows-secret-acl";
import { createCodexCliRecoveryTestHome } from "../helpers/codex-cli-recovery-home";
import { createWindowsApplyFixtures, native, WINDOWS_APPLY_BUDGET_MS } from "../helpers/codex-cli-windows-apply-fixture";
import { createWindowsWholeUpdates } from "../helpers/codex-cli-windows-whole-update";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { helperPath } from "../helpers/repo-root";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";
import { trustWindowsTempFixtureAncestry } from "../helpers/windows-temp-ancestry";

const posix = process.platform === "win32" ? test.skip : test;
const { fixture, approved } = createWindowsApplyFixtures();
const { update, installed } = createWindowsWholeUpdates(approved);
const homes: string[] = [];
afterEach(() => {
  resetCodexCliSelectionGatesForTests();
  for (const home of homes.splice(0)) removeTreeWithRetry(home);
});
async function newHome(): Promise<string> {
  const home = createCodexCliRecoveryTestHome(); homes.push(home);
  if (process.platform === "win32") { trustWindowsTempFixtureAncestry(home); await hardenSecretDirAsync(home, { required: true }); }
  return home;
}
/** A process number that belongs to no process any more. */
const gone = spawnSync(process.execPath, ["-e", ""]).pid!;

describe("records of finished updates", () => {
  const folder = (home: string) => join(home, "codex-cli-update-recovery");
  const names = (home: string) => readdirSync(folder(home)).sort();
  const token = (index: number) => "00000000-0000-4000-8000-" + String(index).padStart(12, "0");
  function put(home: string, index: number, body: object | string = { phase: "terminal" }, suffix = ".json") {
    if (!existsSync(folder(home))) mkdirSync(folder(home), { mode: 0o700 });
    const path = join(folder(home), token(index) + suffix);
    writeFileSync(path, typeof body === "string" ? body : JSON.stringify({ version: 1, token: token(index), parentPid: gone, pgid: null, ...body }), { mode: 0o600 });
    utimesSync(path, 1_700_000_000 + index, 1_700_000_000 + index); // A higher number is a newer record.
  }
  const putMany = (home: string, count: number) => { for (let index = 0; index < count; index++) put(home, index); };

  posix.each([[256, false], [257, true], [3000, true]])("%i finished ones: the newest few stay and nothing is refused", async (count, refusedBefore) => {
    const home = await newHome(); putMany(home, count);
    expect(codexCliUpdateRecoveryBlocksAdmission(home)).toBe(refusedBefore);
    expect(await removeFinishedCodexCliUpdateRecords(home)).toEqual({ removed: count - KEPT, failed: 0 });
    expect(names(home)).toEqual(Array.from({ length: KEPT }, (_, index) => token(count - KEPT + index) + ".json"));
    expect(codexCliUpdateRecoveryBlocksAdmission(home)).toBe(false);
    expect(await removeFinishedCodexCliUpdateRecords(home)).toEqual({ removed: 0, failed: 0 });
  }, SPAWN_BUDGET_MS);

  posix("an open and an unreadable one among thousands stay and refuse as before", async () => {
    const home = await newHome(); putMany(home, 3000);
    put(home, 100, { phase: "child", pgid: 424242 }); put(home, 200, "{");
    expect(await removeFinishedCodexCliUpdateRecords(home)).toEqual({ removed: 2993, failed: 0 });
    expect(names(home).slice(0, 2)).toEqual([token(100) + ".json", token(200) + ".json"]);
    rmSync(join(folder(home), token(200) + ".json"));
    const kill = spyOn(process, "kill").mockReturnValue(true);
    try { expect(codexCliUpdateRecoveryBlocksAdmission(home)).toBe(true); } finally { kill.mockRestore(); }
    put(home, 200, "{"); rmSync(join(folder(home), token(100) + ".json"));
    expect(codexCliUpdateRecoveryBlocksAdmission(home)).toBe(true);
  }, SPAWN_BUDGET_MS);

  posix("a record goes only with every file proven: each of these stays", async () => {
    const home = await newHome(); for (let index = 100; index < 100 + KEPT; index++) put(home, index);
    put(home, 1, { phase: "terminal", parentPid: process.ppid }); // The number is in use, by whatever program.
    put(home, 2, { phase: "armed" });
    put(home, 3, { phase: "terminal", token: token(4) });
    put(home, 5, "{"); put(home, 5, { phase: "terminal" }, ".terminal");
    put(home, 6, { phase: "armed", parentPid: process.ppid }); put(home, 6, { phase: "terminal" }, ".terminal");
    put(home, 7, { phase: "terminal" }, ".terminal.pending");
    fs.chmodSync(join(folder(home), token(1) + ".json"), 0o600);
    put(home, 8); fs.chmodSync(join(folder(home), token(8) + ".json"), 0o644);
    put(home, 9); fs.linkSync(join(folder(home), token(9) + ".json"), join(home, "second-name"));
    const before = names(home);
    put(home, 10, { phase: "armed" }); put(home, 10, "{", ".pending"); put(home, 10, { phase: "terminal" }, ".terminal");
    expect(await removeFinishedCodexCliUpdateRecords(home)).toEqual({ removed: 1, failed: 2 });
    expect(names(home)).toEqual(before);
  });

  posix("a record with the own process number goes only when it is older than this process", async () => {
    const home = await newHome(), started = Date.now() - process.uptime() * 1000, at = (index: number, time: number) => utimesSync(join(folder(home), token(index) + ".json"), time / 1000, time / 1000);
    for (let index = 0; index < KEPT + 2; index++) put(home, index, { phase: "terminal", parentPid: process.pid });
    const now = Date.now(); for (let index = 1; index < KEPT + 2; index++) at(index, now + index * 1000);
    expect(await removeFinishedCodexCliUpdateRecords(home)).toEqual({ removed: 1, failed: 0 });
    expect(names(home)).toEqual(Array.from({ length: KEPT + 1 }, (_, index) => token(index + 1) + ".json"));
    // An open one from before this start stays, and no longer counts as an update that runs.
    put(home, 0, { phase: "armed", parentPid: process.pid }); put(home, 1, { phase: "terminal", parentPid: process.pid });
    expect(await removeFinishedCodexCliUpdateRecords(home)).toEqual({ removed: 1, failed: 0 });
    expect(names(home)[0]).toBe(token(0) + ".json");
    expect(codexCliUpdateRecordWriterGone(process.pid, started - 60_000)).toBe(true);
    for (const changed of [started, now, 0]) expect(codexCliUpdateRecordWriterGone(process.pid, changed)).toBe(false);
    expect(codexCliUpdateRecordWriterGone(process.ppid, 1)).toBe(false); // Another program with that number may be the writer.
    expect(codexCliUpdateRecordWriterGone(gone, now)).toBe(true);
  });

  native("a record that is removed before its proof was read refuses nobody, and one without a proof still does", () => {
    const record = (phase: "child" | "armed") => ({ version: 1 as const, token: token(0), parentPid: gone, phase, pgid: gone, windows: { jobName: "Global\\ocx-cli-" + token(0), creationTime: "1" } });
    const steps = inspectRecoveryFilesSteps([token(0) + ".json", token(0) + ".proof"], false);
    expect(steps.next()).toEqual({ done: false, value: { kind: "read", token: token(0) } });
    expect(steps.next(record("child"))).toEqual({ done: false, value: { kind: "read", token: token(0), suffix: ".proof" } });
    expect(steps.next(undefined)).toEqual({ done: true, value: false });
    const open = inspectRecoveryFilesSteps([token(0) + ".json", token(0) + ".proof"], false);
    open.next(); open.next(record("child"));
    expect(open.next(record("armed"))).toEqual({ done: true, value: true });
  });

  native("an open record that lost only its proof still refuses", async () => {
    const home = await newHome(), recovery = createCodexCliUpdateRecovery(token(0), home), path = join(folder(home), token(0) + ".json");
    recovery.arm("Global\\ocx-cli-" + token(0));
    writeFileSync(path, JSON.stringify({ version: 1, token: token(0), parentPid: gone, phase: "child", pgid: gone, windows: { jobName: "Global\\ocx-cli-" + token(0), creationTime: "1" } }));
    rmSync(join(folder(home), token(0) + ".proof"));
    expect(names(home)).toEqual([token(0) + ".json"]);
    expect(codexCliUpdateRecoveryBlocksAdmission(home)).toBe(true);
    expect(await codexCliUpdateRecoveryBlocksAdmissionAsync(home)).toBe(true);
    rmSync(path);
    expect(codexCliUpdateRecoveryBlocksAdmission(home)).toBe(false);
    expect(await codexCliUpdateRecoveryBlocksAdmissionAsync(home)).toBe(false);
  }, SPAWN_BUDGET_MS);

  posix("a record with a file of an unknown kind stays complete, also when its group is tried one by one", async () => {
    for (const otherFails of [false, true]) {
      const home = await newHome(); putMany(home, KEPT + 3);
      put(home, 1, "?", ".unexpected");
      if (otherFails) fs.chmodSync(join(folder(home), token(0) + ".json"), 0o644);
      const before = names(home).filter(name => name.startsWith(token(1)));
      expect(await removeFinishedCodexCliUpdateRecords(home)).toEqual(otherFails ? { removed: 1, failed: 1 } : { removed: 2, failed: 0 });
      expect(names(home).filter(name => name.startsWith(token(1)))).toEqual(before);
    }
  });

  posix("a file that only Windows writes is of an unknown kind elsewhere, and its record stays and refuses as before", async () => {
    for (const suffix of [".proof", ".proof.pending"]) {
      const home = await newHome(); putMany(home, KEPT + 2); put(home, 0, { phase: "terminal" }, suffix);
      expect(codexCliUpdateRecoveryBlocksAdmission(home), suffix).toBe(true);
      expect(await removeFinishedCodexCliUpdateRecords(home), suffix).toEqual({ removed: 1, failed: 0 });
      expect(names(home).slice(0, 2)).toEqual([token(0) + ".json", token(0) + suffix]);
      expect(codexCliUpdateRecoveryBlocksAdmission(home), suffix).toBe(true);
    }
  });

  posix("a file that was replaced after it was read stays", async () => {
    const home = await newHome(); putMany(home, KEPT + 1);
    const path = join(folder(home), token(0) + ".json");
    const result = await removeFinishedCodexCliUpdateRecords(home, { updateRuns: () => false, processGone() {
      writeFileSync(path + ".new", readFileSync(path), { mode: 0o600 }); renameSync(path + ".new", path); return true;
    } });
    expect(result).toEqual({ removed: 0, failed: 1 });
    expect(existsSync(path)).toBe(true);
  });

  posix("an interrupted removal leaves a finished record, not an open one", async () => {
    const home = await newHome(); for (let index = 1; index <= KEPT; index++) put(home, index);
    put(home, 0, { phase: "armed" }); put(home, 0, { phase: "terminal" }, ".terminal");
    const unlink = fs.unlinkSync, stop = spyOn(fs, "unlinkSync").mockImplementation(path => {
      if (String(path).endsWith(".terminal")) throw new Error("fixture_stop"); unlink(path);
    });
    try { expect(await removeFinishedCodexCliUpdateRecords(home)).toEqual({ removed: 0, failed: 1 }); } finally { stop.mockRestore(); }
    expect(names(home)[0]).toBe(token(0) + ".terminal");
    expect(codexCliUpdateRecoveryBlocksAdmission(home)).toBe(false);
  });

  posix("only a finished record counts as removed when it vanishes, never an unfinished write", async () => {
    for (const [suffix, blocks] of [[".pending", true], [".terminal.pending", true], [".json", false], [".terminal", false]] as const) {
      const home = await newHome(); put(home, 0, { phase: "terminal" }, suffix);
      const open = fs.openSync, path = join(folder(home), token(0) + suffix);
      // The writer of an unfinished record deletes it for a moment before it writes it again.
      const gap = spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => { if (String(args[0]) === path) rmSync(path, { force: true }); return open(...args); });
      try {
        expect(codexCliUpdateRecoveryBlocksAdmission(home), suffix).toBe(blocks);
        expect(existsSync(path)).toBe(false);
      } finally { gap.mockRestore(); }
    }
  });

  test.skipIf(process.platform === "win32")("the check that a person sees has no command while a record is open or cannot be read", async () => {
    const home = await newHome();
    const plan = () => runCodexCliUpdatePlanInWorker({ env: { OPENCODEX_HOME: home }, snapshot: { codexCliPath: null, path: "", pathExt: null, home,
      nodePath: null, managerRoots: {}, transportEnv: {}, configDir: home, arch: process.arch } as never });
    expect(await plan()).not.toHaveProperty("openUpdate");
    put(home, 0);
    expect(await plan()).not.toHaveProperty("openUpdate");
    for (const body of [{ phase: "armed" }, "{"]) { put(home, 1, body); expect(await plan()).toMatchObject({ command: null, openUpdate: true }); }
  }, 2 * SPAWN_BUDGET_MS);

  posix("nothing is removed while an update runs, here or in another OpenCodex", async () => {
    const home = await newHome(); putMany(home, 20);
    const gate = codexCliUpdateSelectionGate(), owner = allocateCodexCliUpdateGateOwner(gate);
    Atomics.store(new Int32Array(gate), 0, owner);
    expect(await removeFinishedCodexCliUpdateRecords(home)).toEqual({ removed: 0, failed: 0 });
    Atomics.store(new Int32Array(gate), 0, 0);
    put(home, 20, { phase: "armed", parentPid: process.ppid });
    expect(await removeFinishedCodexCliUpdateRecords(home)).toEqual({ removed: 0, failed: 0 });
    put(home, 20); put(home, 0, { phase: "armed", parentPid: process.ppid }); // Also when it is not one of the newest.
    expect(await removeFinishedCodexCliUpdateRecords(home)).toEqual({ removed: 0, failed: 0 });
    put(home, 0, "?", ".unexpected"); // Also when a file of an unknown kind keeps it from being removed.
    expect(await removeFinishedCodexCliUpdateRecords(home)).toEqual({ removed: 0, failed: 0 });
    rmSync(join(folder(home), token(0) + ".unexpected"));
    for (const end of ["{", { phase: "armed" }, { phase: "terminal", token: token(1) }]) { // An end that cannot be trusted ends nothing.
      put(home, 0, end, ".terminal");
      expect(await removeFinishedCodexCliUpdateRecords(home)).toEqual({ removed: 0, failed: 0 });
    }
    rmSync(join(folder(home), token(0) + ".terminal")); put(home, 0);
    expect(await removeFinishedCodexCliUpdateRecords(home)).toEqual({ removed: 21 - KEPT, failed: 0 });
  });

  native("on Windows an open, an unreadable and a shared one stay, and the finished one between them goes", async () => {
    const home = await newHome(), path = (index: number, suffix = ".json") => join(folder(home), token(index) + suffix);
    for (let index = 0; index < KEPT + 4; index++) {
      const recovery = createCodexCliUpdateRecovery(token(index), home);
      recovery.arm("Global\\ocx-cli-" + token(index)); if (index !== 0) recovery.terminal();
      writeFileSync(path(index), index === 1 ? "{" : JSON.stringify({ ...JSON.parse(readFileSync(path(index), "utf8")), parentPid: gone }));
      for (const suffix of [".json", ".proof"]) utimesSync(path(index, suffix), 1_700_000_000 + index, 1_700_000_000 + index);
    }
    expect(spawnSync("icacls", [path(3), "/grant", "*S-1-1-0:R"]).status).toBe(0);
    expect(await removeFinishedCodexCliUpdateRecords(home)).toEqual({ removed: 1, failed: 1 });
    expect(names(home).map(name => Number(name.slice(24, 36)))).toEqual([0, 0, 1, 1, ...Array.from({ length: KEPT + 1 }, (_, index) => [index + 3, index + 3]).flat()]);
    expect(codexCliUpdateRecoveryBlocksAdmission(home)).toBe(true);
  }, 4 * SPAWN_BUDGET_MS);

  test("does nothing without the folder, and an error is one line", async () => {
    const home = await newHome(), warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await cleanUpCodexCliUpdateRecords(home);
      expect(existsSync(folder(home))).toBe(false);
      expect(warn).not.toHaveBeenCalled();
      writeFileSync(folder(home), "");
      await cleanUpCodexCliUpdateRecords(home);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally { warn.mockRestore(); }
  }, SPAWN_BUDGET_MS);

  test("two OpenCodex that clean up at the same time refuse nobody", async () => {
    const windows = process.platform === "win32";
    for (let round = 0; round < (windows ? 1 : 5); round++) {
      const home = await newHome(), signals = await newHome(), count = windows ? 9 : 256;
      if (windows) for (let index = 0; index < count; index++) {
        // The real writer, so that every file has the permissions and the proof that an update leaves.
        const recovery = createCodexCliUpdateRecovery(token(index), home);
        recovery.arm("Global\\ocx-cli-" + token(index)); recovery.terminal();
        const path = join(folder(home), token(index) + ".json"), record = JSON.parse(readFileSync(path, "utf8"));
        writeFileSync(path, JSON.stringify({ ...record, parentPid: gone }));
        for (const suffix of [".json", ".proof"]) utimesSync(join(folder(home), token(index) + suffix), 1_700_000_000 + index, 1_700_000_000 + index);
      } else putMany(home, count);
      const run = (action: string) => Bun.spawn([process.execPath, helperPath("codex-cli-record-cleaner.ts"), action, home, signals, tmpdir()], { stdout: "pipe", stderr: "pipe" });
      const cleaners = [run("clean"), run("clean")], readers = [run("read"), run("read")], children = [...cleaners, ...readers];
      try {
        const ready = Date.now() + SPAWN_BUDGET_MS;
        while (readdirSync(signals).length < children.length) {
          if (Date.now() > ready || children.some(child => child.exitCode !== null)) throw new Error("a helper process did not start");
          await Bun.sleep(5);
        }
        writeFileSync(join(signals, "go"), "");
        const answer = async (child: ReturnType<typeof run>) => { const [text, errors] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]); expect(errors).toBe(""); return JSON.parse(text); };
        const cleaned = await Promise.all(cleaners.map(answer));
        writeFileSync(join(signals, "stop"), "");
        const read = await Promise.all(readers.map(answer));
        expect(read.map(({ refused }) => refused)).toEqual([0, 0]);
        expect(Math.min(...read.map(({ checks }) => checks))).toBeGreaterThan(0);
        if (!windows) expect(cleaned[0].removed + cleaned[1].removed).toBeLessThanOrEqual(count - KEPT);
        await removeFinishedCodexCliUpdateRecords(home); // Two of them can hold each other up. The next start removes the rest.
        expect(names(home).filter(name => name.endsWith(".json"))).toEqual(Array.from({ length: KEPT }, (_, index) => token(count - KEPT + index) + ".json"));
        expect(names(home)).toHaveLength(windows ? 2 * KEPT : KEPT);
        expect(codexCliUpdateRecoveryBlocksAdmission(home)).toBe(false);
      } finally {
        // Also after a failure no helper may outlive the test, because its folders go next.
        for (const child of children) if (child.exitCode === null) child.kill();
        await Promise.all(children.map(child => child.exited));
      }
    }
  }, 4 * SPAWN_BUDGET_MS);
});

describe("the list of update jobs", () => {
  const DAY = 24 * 60 * 60 * 1000, plan = "a".repeat(32);
  const file = (home: string) => join(home, "codex-cli-update-jobs", "jobs.json");
  const jobs = (home: string): Record<string, unknown>[] => JSON.parse(readFileSync(file(home), "utf8")).jobs;
  const request = (home: string, requestId: string, planId = plan) => admitCodexCliUpdateJob({ requestId, planId, confirmed: true, configDir: home });
  const applied = { outcome: "applied", reason: "verified_target", planId: plan, installedVersion: "1.1.0", targetVersion: "1.1.0",
    installerExitCode: 0, leaseRetained: false, verificationPid: null, cleanupErrors: [] } as const;
  /** 64 finished jobs, the first one the oldest. Written over the file of a real job, so that its permissions stay. */
  async function full(home: string, change: (job: Record<string, unknown>, index: number) => object = () => ({}), youngest = 2 * DAY) {
    const admitted = await request(home, "request-first");
    await runCodexCliUpdateJob(admitted.job.jobId, admitted.generation, async () => applied as never, home);
    const first = jobs(home)[0]!;
    const list = Array.from({ length: 64 }, (_, index) => {
      const time = new Date(Date.now() - youngest - (63 - index) * 60_000).toISOString();
      const job = { ...first, ...(index === 0 ? {} : { id: crypto.randomUUID(), requestKey: new Bun.CryptoHasher("sha256").update("request-" + index).digest("hex") }), createdAt: time, updatedAt: time };
      return { ...job, ...change(job, index) };
    });
    writeFileSync(file(home), JSON.stringify({ version: 1, jobs: list }));
    return list as Record<string, unknown>[];
  }

  posix("a full list makes room for a new job and keeps the newest", async () => {
    const home = await newHome(), before = await full(home);
    expect(await readFullCodexCliUpdateJobList(home)).toBeNull();
    const admitted = await request(home, "request-new");
    expect(admitted.kind).toBe("accepted");
    const after = jobs(home);
    expect(after.slice(0, -1)).toEqual(before.slice(32));
    expect(after.at(-1)!.id).toBe(admitted.job.jobId);
    // The same format, so an older OpenCodex reads it.
    expect(Object.keys(after.at(-1)!)).toEqual(Object.keys(before[0]!));
    expect(await readCodexCliUpdateJob(before[0]!.id as string, home)).toBeNull();
    expect(await request(home, "request-40")).toMatchObject({ kind: "duplicate", job: { jobId: before[40]!.id } });
    expect(await request(home, "request-first")).toMatchObject({ kind: "accepted" });
  });

  posix("only a job with a proven end more than a day ago goes", async () => {
    const stay: object[] = [{ status: "ambiguous", outcome: "ambiguous" }, { leaseRetained: true }, { cleanupErrors: ["staging_cleanup_failed"] },
      { status: "running", outcome: null }, { status: "queued", outcome: null }, { updatedAt: "" }, { updatedAt: "yesterday" },
      { updatedAt: new Date(Date.now() + DAY).toISOString() }, { updatedAt: new Date(Date.now() - DAY + 60_000).toISOString() }];
    const home = await newHome(), before = await full(home, (_job, index) => index === 63 ? {} : stay[index % stay.length]!);
    expect((await request(home, "request-new")).kind).toBe("accepted");
    expect(jobs(home).slice(0, -1)).toEqual(before.slice(0, 63));
  });

  posix("a list without such a job is refused and stays as it is", async () => {
    const home = await newHome(); await full(home, (_job, index) => index < 4 ? { status: "ambiguous", outcome: "ambiguous" } : {}, 60_000);
    const before = readFileSync(file(home), "utf8");
    await expect(request(home, "request-new")).rejects.toThrow("store_full");
    expect(readFileSync(file(home), "utf8")).toBe(before);
    const report = (await readFullCodexCliUpdateJobList(home))!;
    expect(report).toMatchObject({ finished: 60, unclear: 4, waiting: false });
    expect(Date.parse(report.freeAt!)).toBeCloseTo(Date.now() + DAY - 60 * 60_000, -5);
  });

  posix("an open record keeps every job, and a refused request removes nothing", async () => {
    const home = await newHome(); await full(home);
    const before = readFileSync(file(home), "utf8"), recovery = createCodexCliUpdateRecovery(crypto.randomUUID(), home);
    await expect(request(home, "request-first", "b".repeat(32))).rejects.toThrow("idempotency_conflict");
    recovery.arm();
    await expect(request(home, "request-new")).rejects.toThrow("store_full");
    expect(readFileSync(file(home), "utf8")).toBe(before);
    expect(await readFullCodexCliUpdateJobList(home, true)).toMatchObject({ finished: 64, unclear: 0, waiting: true });
    recovery.terminal();
    expect((await request(home, "request-new")).kind).toBe("accepted");
  });

  posix("a crash while the shorter list is written leaves the old one", async () => {
    const home = await newHome(); await full(home);
    const before = readFileSync(file(home), "utf8"), stop = spyOn(fs, "renameSync").mockImplementation(() => { throw new Error("fixture_stop"); });
    try { await expect(request(home, "request-new")).rejects.toThrow("fixture_stop"); } finally { stop.mockRestore(); }
    expect(readFileSync(file(home), "utf8")).toBe(before);
  });

  test.skipIf(process.platform === "win32" && process.arch !== "x64")("the same request twice at the same moment installs once", async () => {
    for (let round = 0; round < (process.platform === "win32" ? 1 : 10); round++) {
      const root = await newHome();
      let home = root;
      if (process.platform === "win32") {
        // The store checks the config parent before opening the config directory.
        // Give it the hardened fixture root instead of the host's temp directory.
        home = join(root, "config");
        mkdirSync(home);
        await hardenSecretDirAsync(home, { required: true });
      }
      await full(home);
      let installs = 0;
      const answers = await Promise.allSettled([0, 1].map(async () => {
        const admitted = await request(home, "request-new");
        if (admitted.kind === "accepted") await runCodexCliUpdateJob(admitted.job.jobId, admitted.generation, async () => { installs++; return applied as never; }, home);
        return admitted.job.jobId;
      }));
      const given = answers.filter(answer => answer.status === "fulfilled").map(answer => answer.value);
      expect(given.length).toBeGreaterThan(0);
      expect(new Set(given).size).toBe(1);
      for (const answer of answers) if (answer.status === "rejected") expect(String(answer.reason)).toContain("job_store_busy");
      expect(installs).toBe(1);
      expect(jobs(home)).toHaveLength(33);
    }
  }, 4 * SPAWN_BUDGET_MS);

  native("64 finished jobs, then a real update that ends in applied", async () => {
    const f = await fixture(), home = f.deps.inspectionDeps.configDir;
    if (!existsSync(home)) { mkdirSync(home); await hardenSecretDirAsync(home, { required: true }); }
    const before = await full(home);
    const admitted = await request(home, "request-new");
    expect(admitted.kind).toBe("accepted");
    const job = await runCodexCliUpdateJob(admitted.job.jobId, admitted.generation, async () => (await update(f, f.deps)).result, home);
    expect(job).toMatchObject({ status: "applied", reason: "verified_target" });
    expect(installed(f)).toBe("1.1.0");
    expect(jobs(home).map(item => item.id)).toEqual([...before.slice(32).map(item => item.id), admitted.job.jobId]);
    expect(await readCodexCliUpdateJob(admitted.job.jobId, home)).toMatchObject({ status: "applied", leaseState: "not_acquired_or_released" });
  }, 2 * WINDOWS_APPLY_BUDGET_MS);
});
