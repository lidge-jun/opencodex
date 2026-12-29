// The selector against the real updater modules, which its copy in the home cannot import.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { selfStartIdentity } from "../../src/lib/process-holder.mjs";
import {
  acquireActivationLock, inspectActivationLock, readActivationJournal, transitionActivationJournal, UPDATE_PHASES,
} from "../../src/update/activation-journal.mjs";
import { confirmServingActivation, openLauncherActivation, runLauncherUpdateStartup } from "../../src/update/launcher-update-flow.mjs";
import { interruptedRestoreRefusal } from "../../src/update/npm-state-snapshot.mjs";
import { markRestorable, observedInstallIdentity } from "../../src/update/lkg.mjs";
import { selectorRepairHint } from "../../src/update/selector-install.mjs";
import { runSelector, selectorRuntimeCandidates, settleStartAttempts, type SelectorOptions } from "../../src/update/selector.mjs";
import { helperPath, repoPath } from "../helpers/repo-root";
import { createSelectorFixture, folderIdentity, realNode, writeTree, type SelectorFixture } from "../helpers/update-selector-fixture";

// On Windows each start identity takes a PowerShell.
setDefaultTimeout(60_000);
/** Each step of the updater is a point to kill it at. macOS flushes the whole disk at most of them, so it gets a sample. */
const STEP = process.platform === "darwin" ? 5 : 1;
const SWEEP = 240_000;

let fx: SelectorFixture;
beforeEach(() => { fx = createSelectorFixture(); });
afterEach(() => fx.cleanup());

const node = realNode() ?? "node";
const startId = "b".repeat(32);
const run = (options: Partial<SelectorOptions> = {}) => runSelector({ home: fx.home, root: fx.live, startId, budgetMs: process.platform === "win32" ? 17_000 : 5_000, ...options });
/** The record as the updater reads it. One that it calls damaged would refuse every later update. */
const known = () => {
  const read = readActivationJournal({ home: fx.home, scopeRoot: fx.scope });
  if (read.status !== "known") throw new Error("the updater calls the record " + read.status + ": " + readFileSync(fx.journalPath, "utf8"));
  return read.value as unknown as Record<string, any>;
};
const launcherStart = () => runLauncherUpdateStartup({ home: fx.home, packageDir: fx.live, argv: ["node", "ocx", "start"], updaterIsRunning: () => false, warn() {} } as never);

/** What marks a version whose launcher can settle an interrupted rollback or state restore. */
function writeLauncherFlow(root: string): void {
  mkdirSync(join(root, "src", "update"), { recursive: true });
  writeFileSync(join(root, "src", "update", "launcher-update-flow.mjs"), "export {};\n");
}

const ownLauncher = () => join(fx.live, "bin", "ocx.mjs");

/** Version 1.0.0 is installed. The updater runs in a process of its own and is killed at this step, or finishes. */
function update(action: "swap" | "rollback", withSnapshot: boolean, stopAt: number): boolean {
  fx.cleanup();
  fx = createSelectorFixture();
  const staged = join(fx.base, "new-version");
  for (const version of [fx.live, fx.previous]) writeLauncherFlow(version);
  renameSync(fx.live, staged);
  renameSync(fx.previous, fx.live);
  const userHome = join(fx.base, "user");
  mkdirSync(join(userHome, ".codex"), { recursive: true });
  const result = spawnSync(node, [helperPath("update-activation-driver.mjs"), JSON.stringify({ home: fx.home, packageDir: fx.live, staged, action, withSnapshot, stopAt })],
    { encoding: "utf8", timeout: 30_000, env: { ...process.env, HOME: userHome, USERPROFILE: userHome, CODEX_HOME: join(userHome, ".codex") } });
  if (result.status !== 0 && result.signal !== "SIGKILL" && !(process.platform === "win32" && result.status === 1 && !result.stderr)) throw new Error(JSON.stringify([stopAt, result.status, result.signal, result.error?.message, result.stdout, result.stderr]));
  return result.status === 0;
}

describe("the real updater, killed at every step", () => {
  for (const withSnapshot of [false, true]) {
    test("the swap" + (withSnapshot ? " with a state snapshot" : "") + ": the next start always has a version to run", async () => {
      const outcomes = new Set<string>();
      for (let stopAt = 0, finished = false; !finished; stopAt += STEP) {
        finished = update("swap", withSnapshot, stopAt);
        const vacant = !existsSync(fx.live);
        const result = await run();
        expect([stopAt, result.code, result.error]).toEqual([stopAt, 0, undefined]);
        outcomes.add((vacant ? "vacant " : "") + result.outcome);
        // Between the renames nothing new ran, so the previous version is right. Otherwise what is there stays.
        if (vacant) expect(fx.version()).toBe("1.0.0");
        expect(["1.0.0", "2.0.0"]).toContain(fx.version()!);
        expect(existsSync(join(fx.scope, ".ocx-restore")) && result.outcome === "restored").toBe(false);
        if (!existsSync(fx.journalPath)) continue;
        known();
        expect(inspectActivationLock({ home: fx.home }).status).not.toBe("alive");
        const version = fx.version();
        expect(launcherStart()).toEqual({ action: "startup" });
        expect([stopAt, fx.version()]).toEqual([stopAt, version]);
      }
      expect([...outcomes]).toEqual(expect.arrayContaining(["vacant restored", "cancelled", "starting-new-version"]));
    }, SWEEP);

    test("the rollback" + (withSnapshot ? " with a state snapshot" : "") + ": it ends with the previous version, or never", async () => {
      const outcomes = new Set<string>();
      for (let stopAt = 0, finished = false; !finished; stopAt += STEP) {
        finished = update("rollback", withSnapshot, stopAt);
        const before = known(), vacant = !existsSync(fx.live);
        const result = await run();
        expect([stopAt, before.step, result.code, result.error]).toEqual([stopAt, before.step, 0, undefined]);
        outcomes.add((vacant ? "vacant " : "") + result.outcome);
        const after = known();
        if (vacant || result.outcome === "closed") {
          expect([stopAt, fx.version(), after.phase]).toEqual([stopAt, "1.0.0", "closed"]);
          expect(existsSync(join(fx.scope, ".ocx-restore"))).toBe(false);
        }
        if (fx.version() !== "2.0.0") continue;
        // The new version runs now. A finished restore is not repeated, so the launcher must not go on with the rollback.
        const restored = existsSync(join(fx.home, "backups", "update-" + after.attempt, "update-snapshot-receipt.json"));
        expect([stopAt, after.phase]).toEqual([stopAt, restored ? "recovery_required" : before.phase]);
        if (restored) {
          expect(launcherStart()).toEqual({ action: "startup" });
          expect(fx.version()).toBe("2.0.0");
        }
      }
      expect([...outcomes]).toEqual(expect.arrayContaining(["vacant restored", "closed", withSnapshot ? "rollback-ended" : "rollback-deferred"]));
    }, SWEEP);
  }
});

describe("a launch line that runs the launcher", () => {
  for (const withSnapshot of [false, true]) test("a rollback killed at any step" + (withSnapshot ? " with a state snapshot" : "") + " is finished by it, unless there is none to run", async () => {
    const outcomes = new Set<string>();
    const env = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CODEX_HOME: process.env.CODEX_HOME };
    try {
      for (let stopAt = 0, finished = false; !finished; stopAt += STEP) {
        finished = update("rollback", withSnapshot, stopAt);
        const vacant = !existsSync(fx.live), before = readFileSync(fx.journalPath, "utf8"), open = known().phase === "rolling_back";
        const result = await run({ launcher: ownLauncher() });
        expect([stopAt, result.code, result.error]).toEqual([stopAt, 0, undefined]);
        if (open) outcomes.add((vacant ? "vacant " : "") + result.outcome);
        if (open && !vacant) expect(readFileSync(fx.journalPath, "utf8")).toBe(before);
        if (!open) continue;
        // The process of the service now runs the launcher, with the environment that the snapshot was made in.
        const userHome = join(fx.base, "user");
        Object.assign(process.env, { HOME: userHome, USERPROFILE: userHome, CODEX_HOME: join(userHome, ".codex") });
        const started = runLauncherUpdateStartup({ home: fx.home, packageDir: fx.live, argv: ["node", "ocx", "start"], updaterIsRunning: () => false, roots: { "codex-home": join(userHome, ".codex"), "user-home": userHome } } as never);
        expect([stopAt, started, fx.version(), known().phase]).toEqual([stopAt, { action: "startup" }, "1.0.0", "closed"]);
      }
    } finally { for (const [name, value] of Object.entries(env)) if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    expect([...outcomes].sort()).toEqual(["left-to-launcher", "vacant restored"]);
  }, SWEEP);

  test("an unfinished state restore is left to it, and to no version without that recovery", async () => {
    for (const state of ["in-progress", "failed"] as const) for (const phase of ["rolling_back", "swapped"]) for (const recovers of [true, false]) {
      fx.cleanup();
      fx = createSelectorFixture();
      if (recovers) writeLauncherFlow(fx.live);
      const text = fx.writeJournal({ phase, snapshot: fx.writeSnapshot(state), to: { ...fx.to, identity: folderIdentity(fx.live) } });
      let holds = 0;
      const result = await run({ launcher: ownLauncher(), budgetMs: 300, onHold: () => { holds += 1; } });
      expect([state, phase, recovers, result]).toMatchObject([state, phase, recovers, recovers ? { code: 0, outcome: "left-to-launcher" } : { code: 75, outcome: "state-restore-unfinished" }]);
      expect([holds > 0, readFileSync(fx.journalPath, "utf8")]).toEqual([!recovers, text]);
      // Bun alone finishes no restore.
      expect((await run({ budgetMs: 300 })).code).toBe(75);
    }
  });
});

describe("the launcher's own rollback", () => {
  /** The updater restored the state, moved the new version aside and was killed. */
  const parked = (fields: Record<string, unknown> = {}) => {
    fx.cleanup();
    fx = createSelectorFixture();
    renameSync(fx.live, fx.failed);
    fx.writeJournal({ phase: "rolling_back", step: "parked", parkedDir: fx.failed, ...fields });
  };
  /** The same version from another installation. Both can be made within one tick of the clock, so its time is set. */
  const replaceParked = () => {
    rmSync(fx.failed, { recursive: true });
    writeTree(fx.failed, "2.0.0");
    utimesSync(join(fx.failed, "package.json"), new Date(), new Date(Date.now() + 5_000));
  };
  const expectUntouched = async (name: string) => {
    const before = [readdirSync(fx.scope).sort(), readFileSync(fx.journalPath, "utf8")];
    expect([name, await run()]).toMatchObject([name, { code: 75 }]);
    expect([readdirSync(fx.scope).sort(), readFileSync(fx.journalPath, "utf8")]).toEqual(before);
  };

  test("its record is enough to put the previous version back", async () => {
    for (const step of ["before-park", "parked", "resume-restore"]) for (const state of ["restored", null] as const) {
      parked({ step });
      if (state) fx.writeJournal({ phase: "rolling_back", step, snapshot: fx.writeSnapshot(state) });
      expect([step, state, await run()]).toMatchObject([step, state, { code: 0, outcome: "restored" }]);
      expect([fx.version(), known().phase, known().heldVersions]).toEqual(["1.0.0", "closed", ["2.0.0"]]);
    }
    // An interrupted swap that the launcher was already repairing. It restores no state there, because nothing new ran.
    parked({ step: "resume-restore" });
    rmSync(fx.failed, { recursive: true });
    fx.writeJournal({ phase: "rolling_back", step: "resume-restore", snapshot: fx.writeSnapshot("not-started") });
    expect(await run()).toMatchObject({ code: 0, outcome: "restored" });
  });

  test("a record that proves less moves nothing", async () => {
    const cases: [string, () => void][] = [
      ["an earlier step", () => { fx.writeJournal({ phase: "rolling_back", step: "restore-state" }); }],
      ["a package that was kept", () => { fx.writeJournal({ phase: "rolling_back", step: "package-kept" }); }],
      ["another phase", () => { fx.writeJournal({ phase: "probation", step: "parked" }); }],
      ["a restore that never began", () => { fx.writeJournal({ phase: "rolling_back", step: "parked", snapshot: fx.writeSnapshot("not-started") }); }],
      ["a restore that failed", () => { fx.writeJournal({ phase: "rolling_back", step: "parked", snapshot: fx.writeSnapshot("failed") }); }],
      ["no word about a snapshot", () => { fx.writeJournal({ phase: "rolling_back", step: "parked", snapshotPolicy: undefined }); }],
      ["no parked folder", () => { rmSync(fx.failed, { recursive: true }); }],
      ["another parked folder", replaceParked],
      ["another parked folder while it resumes", () => { fx.writeJournal({ phase: "rolling_back", step: "resume-restore" }); replaceParked(); }],
      ["a proxy that may run", () => writeFileSync(join(fx.home, "ocx.pid"), String(process.pid))],
      ["the restore of another update", () => {
        const other = join(fx.home, "backups", "update-another-1");
        mkdirSync(other, { recursive: true });
        writeFileSync(join(other, "update-snapshot-fence.json"), JSON.stringify({ schema: 1, attemptId: "another-1", state: "in-progress" }));
      }],
      ["an unreadable record of another update", () => {
        mkdirSync(join(fx.home, "backups", "update-another-1"), { recursive: true });
        writeFileSync(join(fx.home, "backups", "update-another-1", "update-snapshot-manifest.json"), "{}");
      }],
    ];
    for (const [name, change] of cases) {
      parked();
      change();
      await expectUntouched(name);
    }
  });

  test("after package-kept the new version may start once more, and then no start finishes the rollback", async () => {
    for (const [step, withSnapshot] of [["package-kept", true], ["package-kept", false], ["before-park", true], ["restore-state", true]] as const) {
      fx.cleanup();
      fx = createSelectorFixture();
      const leave = () => fx.writeJournal({ phase: "rolling_back", step, ...(withSnapshot ? { snapshot: fx.writeSnapshot("restored") } : {}) });
      leave();
      const folders = readdirSync(fx.scope).sort();
      expect(await run()).toMatchObject({ code: 0, outcome: "rollback-ended" });
      expect(known()).toMatchObject({ phase: "recovery_required", reason: "started-after-state-restore" });
      expect(readdirSync(fx.scope).sort()).toEqual(folders);
      expect(await run()).toMatchObject({ code: 0, outcome: "recovery-required" });
      // It does not start while that cannot be recorded.
      leave();
      const write = () => { throw Object.assign(new Error("fixture"), { code: "ENOSPC" }); };
      expect(await run({ io: { write } })).toMatchObject({ code: 75, outcome: "rollback-proof-open" });
      // A repair by hand starts nothing. The launcher then finishes the rollback.
      expect((await run({ mode: "repair" })).code).toBe(0);
      expect(known().phase).toBe("rolling_back");
    }
    // The other way round: the previous version is back and only its last record is missing.
    for (const snapshot of [false, true]) {
      fx.cleanup();
      fx = createSelectorFixture();
      fx.slot("old");
      fx.writeJournal({ phase: "rolling_back", step: "package-kept", ...(snapshot ? { snapshot: fx.writeSnapshot("restored") } : {}) });
      expect(await run()).toMatchObject({ code: 0, outcome: "closed" });
      expect(known().phase).toBe("closed");
    }
  });
});

describe("records of the updater", () => {
  test("an identity is compared as the updater does, without the device", () => {
    const stat = statSync(fx.live, { bigint: true }), manifest = statSync(join(fx.live, "package.json"), { bigint: true });
    const later = stat.mtimeNs > manifest.mtimeNs ? stat.mtimeNs : manifest.mtimeNs;
    expect(observedInstallIdentity(fx.live).identity).toBe(stat.dev + ":" + stat.ino + ":" + later);
  });

  test("a copy written over the installed files is another installation, to the last digit of the time", async () => {
    const manifest = join(fx.live, "package.json"), before = folderIdentity(fx.live);
    utimesSync(manifest, new Date(), new Date(Date.now() + 5_000));
    fx.writeJournal({ phase: "swapped" });
    expect(folderIdentity(fx.live)).not.toBe(before);
    expect(await run()).toMatchObject({ code: 0, outcome: "cancelled" });
    expect(known().reason).toBe("external-install-detected");
    // One nanosecond is a difference, and only the first of the three numbers may differ.
    const [device, inode, time] = folderIdentity(fx.live).split(":");
    const cases = [[[device, inode, BigInt(time!) + 1n], "cancelled"], [["7", inode, time], "starting-new-version"], [[device, inode], "cancelled"], [[device, inode, time + ".5"], "cancelled"]] as const;
    for (const [parts, outcome] of cases) {
      fx.writeJournal({ phase: "swapped", to: { ...fx.to, identity: parts.join(":") } });
      expect([parts.join(":"), (await run()).outcome]).toEqual([parts.join(":"), outcome]);
    }
  });

  test("the lock decides who owns an update whose record names nobody", async () => {
    fx.slot("vacant");
    const text = fx.writeJournal();
    expect(JSON.parse(text).owner).toBeUndefined();
    const lock = acquireActivationLock({ home: fx.home });
    expect(await run({ budgetMs: 300 })).toMatchObject({ code: 0, outcome: "lock-busy" });
    expect(readFileSync(fx.journalPath, "utf8")).toBe(text);
    lock.release();
    expect((await run()).outcome).toBe("restored");
    fx.writeJournal({ ...known(), phase: "swapped" });
    // And the other way round: the updater waits for a selector that works.
    let refused: unknown;
    fx.cleanup();
    fx = createSelectorFixture();
    fx.writeJournal({ phase: "rolling_back" });
    await run({ prepareRollback: () => { try { acquireActivationLock({ home: fx.home }); } catch (error) { refused = error; } return { ok: false }; } });
    expect(refused).toMatchObject({ code: "EJOURNALBUSY" });
  });

  test("a lock and a claim that the updater left when it was killed are taken over, and it can take over those of a selector", async () => {
    for (let stopAt = 0, finished = false; !finished; stopAt += STEP) {
      fx.cleanup();
      fx = createSelectorFixture();
      fx.slot("vacant");
      fx.writeJournal();
      fx.writeDeadLock();
      const script = join(fx.update, "driver.mjs");
      fx.installSelector();
      writeFileSync(script, [
        'import { fsyncSync, renameSync, writeFileSync } from "node:fs";', 'import { runSelector } from "./selector.mjs";',
        "const [home, root, limit] = process.argv.slice(2);", "let left = Number(limit);",
        'const point = () => { if (left-- === 0) process.kill(process.pid, "SIGKILL"); };',
        "const around = operation => (...args) => { point(); const result = operation(...args); point(); return result; };",
        "const io = { rename: around(renameSync), write: around(writeFileSync), fsync: around(fsyncSync) };",
        "const result = await runSelector({ home, root, io }); console.log(result.outcome); process.exit(result.code);",
      ].join("\n"));
      // On macOS Node takes nothing over itself.
      const result = spawnSync(process.platform === "darwin" ? process.execPath : node, [script, fx.home, fx.live, String(stopAt)], { encoding: "utf8", timeout: 30_000 });
      finished = result.status === 0;
      if (finished) expect(result.stdout.trim()).toBe("restored");
      const lock = acquireActivationLock({ home: fx.home });
      const record = known();
      const next = transitionActivationJournal({ home: fx.home, lock, scopeRoot: fx.scope, expectedAttempt: fx.attempt, expectedRevision: record.revision, patch: { phase: record.phase } });
      expect(next.revision).toBe(record.revision + 1);
      lock.release();
    }
  }, SWEEP);

  test("starts are added without losing those of the launcher, and the list is no count", async () => {
    // The launcher writes the time of day, the selector the uptime.
    const launcher = { id: randomUUID(), at: Date.now(), slot: "new" };
    fx.writeJournal({ phase: "swapped", startAttempts: [launcher] });
    for (let index = 0; index < 40; index += 1) {
      expect((await run({ startId: "start-id-" + index, io: { uptime: () => 100 + index * 1_000 } })).outcome).toBe("starting-new-version");
    }
    const { startAttempts, startFailures } = known();
    expect([startAttempts.length, startAttempts[0], startAttempts.at(-1).id, startFailures]).toEqual([32, launcher, "start-id-39", 0]);
    // 32 rows of the launcher are no failures either.
    fx.writeJournal({ phase: "probation", startAttempts: Array(32).fill(launcher) });
    expect((await run({ actOnStartFailures: true, prepareRollback: () => ({ ok: true }) })).outcome).toBe("starting-new-version");
  });

  test("an update that ran counts as started for the next one, also after its start was settled", async () => {
    for (const outcome of ["clean", "stable"] as const) {
      fx.cleanup();
      fx = createSelectorFixture();
      fx.writeJournal({ phase: "swapped", owner: { pid: process.pid, startId: selfStartIdentity(), epoch: 1 } });
      // The owner is alive, so the phase stays.
      expect((await run()).outcome).toBe("owner-alive");
      expect(settleStartAttempts({ home: fx.home, root: fx.live, outcome, startId })).toBe(true);
      expect(known()).toMatchObject({ phase: "swapped", startAttempts: [{ id: startId, slot: "new", settled: true }] });
      openLauncherActivation({ home: fx.home, packageDir: fx.live, currentVersion: "2.0.0", targetVersion: "3.0.0", snapshotRequired: false } as never).release();
      const archived = JSON.parse(readFileSync(join(fx.update, "attempts", fx.attempt, "journal.json"), "utf8"));
      // Not superseded-before-start, which would drop the snapshot of a version that did run.
      expect(archived.phase).toBe("recovery_required");
    }
  });

  test("a record that the updater calls damaged is left as it is", async () => {
    const start = { id: randomUUID(), at: 1, slot: "new" }, tree = { root: fx.previous, version: "1.0.0", identity: "1:2:3" };
    const wrong = [
      ...[null, { ...start, id: 42 }, { ...start, id: "" }, { ...start, at: null }, { ...start, slot: "later" }].map(row => ({ startAttempts: [start, row] })), { startAttempts: {} },
      ...[null, { ...tree, root: "elsewhere" }, { ...tree, version: 1 }, { ...tree, identity: "" }].map(row => ({ previousTrees: [tree, row] })), { previousTrees: "none" },
      { snapshotPolicy: "later" },
    ];
    fx.slot("vacant");
    for (const fields of wrong) {
      const text = fx.writeJournal(fields);
      expect([fields, readActivationJournal({ home: fx.home, scopeRoot: fx.scope }).status]).toEqual([fields, "malformed"]);
      expect([fields, (await run()).outcome, fx.version()]).toEqual([fields, "no-journal", null]);
      expect(readFileSync(fx.journalPath, "utf8")).toBe(text);
    }
    fx.writeJournal({ startAttempts: [{ ...start, at: "2026-12-28", slot: undefined }, { ...start, slot: "unknown" }], previousTrees: [tree] });
    expect(known().previousTrees).toEqual([tree]);
    expect((await run()).outcome).not.toBe("no-journal");
  });

  test("whatever is in the place of the backups folder, a start is refused exactly when the updater refuses it", async () => {
    const backups = () => join(fx.home, "backups"), aside = () => join(fx.base, "another disk");
    const linked = () => { renameSync(backups(), aside()); symlinkSync(aside(), backups(), "junction"); };
    const entry = () => join(backups(), "update-" + randomUUID());
    const layouts: [string, boolean, () => void][] = [
      ["nothing", false, () => {}],
      ["a file", false, () => writeFileSync(backups(), "")],
      ["an empty folder", false, () => mkdirSync(backups())],
      ["a link to a finished restore", false, () => { fx.writeSnapshot("restored"); linked(); }],
      ["a link to an unfinished restore", true, () => { fx.writeSnapshot("in-progress"); linked(); }],
      ["a link that leads nowhere", true, () => { mkdirSync(backups()); linked(); rmSync(aside(), { recursive: true }); }],
      ["a snapshot that is a link to nowhere", true, () => { mkdirSync(backups()); mkdirSync(aside()); symlinkSync(aside(), entry(), "junction"); rmSync(aside(), { recursive: true }); }],
      ["a snapshot that is a link to an empty folder", false, () => { mkdirSync(backups()); mkdirSync(aside()); symlinkSync(aside(), entry(), "junction"); }],
      // A junction leads to folders only.
      ...(process.platform === "win32" ? [] : [["a link to a file", false, () => { writeFileSync(aside(), ""); symlinkSync(aside(), backups()); }] as [string, boolean, () => void]]),
      ["a file with the name of a snapshot", false, () => { mkdirSync(backups()); writeFileSync(join(backups(), "update-notes.txt"), ""); }],
      ["a snapshot folder with nothing in it", false, () => mkdirSync(join(backups(), "update-" + fx.attempt), { recursive: true })],
      ["an unfinished restore under another name", true, () => { renameSync(fx.writeSnapshot("in-progress"), join(backups(), "update-copy")); }],
      ["a backup of something else", false, () => { renameSync(fx.writeSnapshot("in-progress"), join(backups(), "config-copy")); }],
    ];
    for (const [name, open, arrange] of layouts) for (const journal of [false, true]) {
      fx.cleanup();
      fx = createSelectorFixture();
      arrange();
      if (journal) fx.writeJournal({ phase: "closed" });
      expect([name, journal, interruptedRestoreRefusal(["start"], fx.home) !== null, (await run()).code]).toEqual([name, journal, open, open ? 75 : 0]);
    }
  });

  test("a state restore that the updater cannot rule out starts nothing here either", async () => {
    const id = fx.attempt, whole = { schema: 1, attemptId: id, state: "complete" };
    const cases: [string, object | string | null, object | null, boolean][] = [
      ["a running restore of a later format", { ...whole, schema: 2, state: "in-progress" }, null, true], ["a later format", { ...whole, schema: 2 }, null, true],
      ["another attempt, with its receipt", { ...whole, attemptId: randomUUID() }, whole, true], ["an unknown state", { ...whole, state: "later" }, null, true],
      ["cut off", "{", null, true], ["a folder", null, null, true],
      ["a finished snapshot", whole, null, false], ["a snapshot in the making", { ...whole, state: "creating" }, null, false], ["a snapshot given up", { ...whole, state: "incomplete" }, null, false],
    ];
    for (const slot of ["new", "old", "vacant"] as const) for (const [name, fence, receipt, open] of cases) {
      fx.cleanup();
      fx = createSelectorFixture();
      fx.slot(slot);
      const snapshot = join(fx.home, "backups", "update-" + fx.attempt), path = join(snapshot, "update-snapshot-fence.json");
      const own = (value: object | string) => typeof value === "string" ? value : JSON.stringify(value).replaceAll(id, fx.attempt);
      mkdirSync(fence === null ? path : snapshot, { recursive: true });
      if (fence !== null) writeFileSync(path, own(fence));
      if (receipt) writeFileSync(join(snapshot, "update-snapshot-receipt.json"), own(receipt));
      const text = fx.writeJournal({ phase: "rolling_back", step: "restore-state", snapshot });
      const versions = [fx.version(), fx.version(fx.previous)];
      expect([slot, name, interruptedRestoreRefusal(["start"], fx.home) !== null]).toEqual([slot, name, open]);
      const result = await run();
      if (open) expect([slot, name, result.code, result.outcome, readFileSync(fx.journalPath, "utf8")]).toEqual([slot, name, 75, "state-restore-unfinished", text]);
      else expect([slot, name, result.outcome]).not.toEqual([slot, name, "state-restore-unfinished"]);
      expect([slot, name, fx.version(), fx.version(fx.previous)]).toEqual([slot, name, ...versions]);
    }
    // A finished restore whose receipt belongs to another one proves no state.
    fx.cleanup();
    fx = createSelectorFixture();
    fx.slot("old");
    const snapshot = fx.writeSnapshot("restored");
    writeFileSync(join(snapshot, "update-snapshot-receipt.json"), JSON.stringify({ schema: 1, attemptId: randomUUID(), state: "complete" }));
    fx.writeJournal({ phase: "rolling_back", step: "restore-state", snapshot });
    await run();
    expect(known().phase).not.toBe("closed");
  });

  test("the repair command of an update can be copied into a shell, whatever the home is called", () => {
    const windows = process.platform === "win32";
    const home = join(fx.base, "home $USER $(exit 3) %OS% it's " + String.fromCharCode(96) + "x");
    mkdirSync(home);
    const command = selectorRepairHint({ home }).split(windows ? " in PowerShell: " : ", run: ")[1]!;
    const env = { ...process.env, PATH: dirname(node) + delimiter + process.env.PATH };
    const { status, stderr } = windows ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8", env })
      : spawnSync("/bin/sh", ["-c", command], { encoding: "utf8", env });
    expect({ status, stderr }).toEqual({ status: 0, stderr: expect.stringContaining("There is no interrupted update to repair.") });
  });

  test("an update says how to repair it, or that it could not prepare that, with and without a service", () => {
    const source = readFileSync(repoPath("bin/ocx.mjs"), "utf8");
    const from = source.indexOf('throw new Error("Automatic package update refused.");'), to = source.indexOf("const tx = await transactionalNpmUpdate({", from);
    expect(from).toBeGreaterThan(0);
    const body = source.slice(source.indexOf("\n", from), to);
    for (const serviceWasInstalled of [true, false]) for (const [home, said] of [[fx.home, " repair"], [join(fx.base, "file"), "could not be written"]] as const) {
      if (said !== " repair") writeFileSync(home, "");
      const lines: string[] = [];
      new Function("selectorRepairHint", "configDir", "serviceWasInstalled", "console", body)(selectorRepairHint, () => home, serviceWasInstalled, { log: (line: string) => lines.push(line) });
      expect([serviceWasInstalled, lines]).toEqual([serviceWasInstalled, [expect.stringContaining(said)]]);
    }
  });

  test("a slot that the updater does not know is written as unknown", async () => {
    writeFileSync(join(fx.live, "package.json"), JSON.stringify({ version: "9.0.0" }));
    for (const change of [() => {}, () => rmSync(join(fx.live, "package.json"))]) {
      change();
      fx.writeJournal({ phase: "swapped", owner: { pid: process.pid, startId: selfStartIdentity(), epoch: 1 } });
      expect((await run()).outcome).toBe("owner-alive");
      expect(known().startAttempts).toMatchObject([{ slot: "unknown" }]);
    }
  });

  test("the serving proxy confirms an update that the selector started", async () => {
    fx.writeJournal({ phase: "swapped" });
    expect((await run()).outcome).toBe("starting-new-version");
    expect(known().phase).toBe("probation");
    const confirm = () => confirmServingActivation({ home: fx.home, packageDir: fx.live, version: "2.0.0", attempt: fx.attempt });
    // That it serves proves nothing yet. The boot probation has to say so.
    expect(confirm()).toBe("unproven");
    expect(known().phase).toBe("probation");
    const lock = acquireActivationLock({ home: fx.home });
    try {
      transitionActivationJournal({ home: fx.home, scopeRoot: fx.scope, lock, expectedAttempt: fx.attempt, expectedRevision: known().revision,
        patch: { probation: { verdict: { result: "confirmed", reasons: [], warnings: [], checks: [], at: new Date().toISOString() } } } });
    } finally { lock.release(); }
    expect(confirm()).toBe("committed");
    expect(known().phase).toBe("committed");
    expect(await run()).toMatchObject({ code: 0, outcome: "nothing-to-do" });
  });

  test("every phase of the updater is known, and only four of them move anything", async () => {
    for (const phase of UPDATE_PHASES) {
      fx.cleanup();
      fx = createSelectorFixture();
      fx.slot("vacant");
      const early = ["pre_snapshot", "pre_spawn"].includes(phase);
      fx.writeJournal({ phase, step: "parked", ...(early ? { to: { root: fx.live, version: "2.0.0" } } : {}) });
      const before = readFileSync(fx.journalPath, "utf8");
      const result = await run();
      const moves = phase === "activating";
      expect([phase, result.outcome === "no-journal", fx.version()]).toEqual([phase, false, moves ? "1.0.0" : null]);
      if (!moves) expect(readFileSync(fx.journalPath, "utf8")).toBe(before);
      known();
    }
  });

  test("the records of Bun and pnpm are not for the selector", async () => {
    for (const manager of ["bun", "pnpm"]) for (const phase of ["activating", "swapped", "rolling_back"]) {
      const text = fx.writeJournal({ manager, phase, from: { ...fx.to, version: "1.0.0" } });
      expect(await run()).toMatchObject({ code: 0, outcome: "other-installation" });
      expect(readFileSync(fx.journalPath, "utf8")).toBe(text);
    }
  });

  test("an adopted backup waits for the launcher, and is no interrupted swap", async () => {
    const legacyBackup = join(fx.scope, ".ocx-backup-2026-12-28T00-00-00-000Z", "opencodex");
    mkdirSync(join(legacyBackup, ".."), { recursive: true });
    renameSync(fx.previous, legacyBackup);
    const fields = { phase: "activating", legacyFirstUpdate: true, legacyBackup, legacySnapshot: join(fx.home, "backups", "update-legacy-0001") };
    fx.writeJournal(fields);
    expect(await run()).toMatchObject({ code: 0, outcome: "starting-new-version" });
    // Only the launcher can finish the adoption, and only from this phase.
    expect(known()).toMatchObject({ phase: "activating", startAttempts: [{ id: startId }] });
    expect(launcherStart()).toEqual({ action: "startup" });
    expect([fx.version(fx.previous), known().phase]).toEqual(["1.0.0", "probation"]);
    // The version after it was in use before the adoption, so an empty slot is no interrupted swap.
    fx.slot("vacant");
    fx.writeJournal(fields);
    const before = readFileSync(fx.journalPath, "utf8");
    expect(await run()).toMatchObject({ code: 75, outcome: "rollback-unproven" });
    renameSync(fx.previous, legacyBackup);
    expect(await run()).toMatchObject({ code: 75, outcome: "rollback-unproven" });
    expect(readFileSync(fx.journalPath, "utf8")).toBe(before);
  });

  test("the name for the Windows wrapper goes as soon as a version is in place", async () => {
    const mark = join(fx.scope, ".ocx-restore");
    for (const slot of ["new", "old", "vacant"] as const) {
      fx.cleanup();
      fx = createSelectorFixture();
      fx.slot(slot);
      fx.writeJournal({ phase: "activating" });
      markRestorable(fx.scope, basename(fx.previous));
      expect(existsSync(join(fx.scope, ".ocx-restore"))).toBe(true);
      expect((await run()).code).toBe(0);
      expect([slot, existsSync(join(fx.scope, ".ocx-restore"))]).toEqual([slot, false]);
    }
    expect(existsSync(mark)).toBe(false);
    // It stays while the slot is empty, because the wrapper still needs it.
    fx.cleanup();
    fx = createSelectorFixture();
    fx.slot("vacant");
    fx.writeJournal({ phase: "swapped" });
    markRestorable(fx.scope, basename(fx.previous));
    expect((await run()).code).toBe(75);
    expect(existsSync(join(fx.scope, ".ocx-restore"))).toBe(true);
  });

  test("folders that are being removed or were rejected neither run the selector nor come back", async () => {
    const names = [".ocx-removing-" + randomUUID(), ".ocx-failed-" + randomUUID()];
    expect(selectorRuntimeCandidates({ root: fx.live, previousNames: names }).map(({ kind }) => kind)).toEqual(["bun"]);
    for (const name of names) {
      fx.cleanup();
      fx = createSelectorFixture();
      fx.slot("vacant");
      const root = join(fx.scope, name);
      renameSync(fx.previous, root);
      fx.writeJournal({ from: { ...fx.from, root } });
      expect(await run()).toMatchObject({ code: 0, outcome: "failed" });
      expect([fx.version(), fx.version(root)]).toEqual([null, "1.0.0"]);
    }
  });
});
