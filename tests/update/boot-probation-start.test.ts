/** What the updater, the launcher and the proxy write down for the boot probation, and when they start it. */
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ownerScope, selfHolderIdentity } from "../../src/lib/process-holder.mjs";
import { STATE_STORE_FORMATS } from "../../src/state/formats";
import { acquireActivationLock, readActivationJournal, transitionActivationJournal } from "../../src/update/activation-journal.mjs";
import { forwardLauncherSignals } from "../../src/lib/launcher-signal-forwarding.mjs";
import {
  completeFacts, exitKind, isWatched, judgeableBuild, observeBeforeUpdate, probationRequest, proxyExitRecorder, startsAgain, watchActivation, watchFromLauncher, watchUpdate,
} from "../../src/update/boot-probation-start.mjs";
import { readNotes, settleNotes, type ProbationNote } from "../../src/update/boot-probation-probe.mjs";
import { keepNote, stageProbationController } from "../../src/update/boot-probation-launch.mjs";
import { resolveSystemdRun } from "../../src/update/systemd-scope.mjs";
import { openLauncherActivation, runLauncherUpdateStartup } from "../../src/update/launcher-update-flow.mjs";
import { transactionalNpmUpdate } from "../../src/update/transactional-install.mjs";
import { BUILD, CONFIG_DIGEST, healthySample, HOME_ID, running } from "../helpers/boot-probation";
import { runSelector } from "../../src/update/selector.mjs";
import { repoPath } from "../helpers/repo-root";
import { createTempHome, type TempHome } from "../helpers/temp-home";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

const PKG = "@bitkyc08/opencodex";
let temp: TempHome, home: string, scopeRoot: string, packageDir: string;

beforeEach(() => {
  temp = createTempHome("ocx-probation-start-");
  home = join(realpathSync.native(temp.root), "home");
  scopeRoot = join(realpathSync.native(temp.root), "lib", "node_modules", "@bitkyc08");
  packageDir = join(scopeRoot, "opencodex");
  mkdirSync(home, { mode: 0o700 });
});
afterEach(() => { temp.remove(); });

const file = (name: string, value: unknown) => writeFileSync(join(home, name), typeof value === "string" ? value : JSON.stringify(value));
const lastStart = () => journal().value.startAttempts.at(-1).id as string;
/** The note of the proxy that a launcher spawned last. */
const lastNote = () => readNotes(home, journal().value.attempt).sort((left, right) => left.order - right.order).at(-1);
const NEXT = { id: "next", at: 0, slot: "new" } as const;
const manifest = () => file("state-manifest.json", { schema: 1, homeId: HOME_ID, writtenBy: { version: "1.0.0", engine: "ts" },
  stores: Object.fromEntries(STATE_STORE_FORMATS.map(({ id, format, kind, rollback }) => [id, { format, kind, rollback }])) });

function tree(dir: string, version: string, judgeable = true): void {
  const write = (path: string, text: string) => { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); };
  write("package.json", JSON.stringify({ name: PKG, version, dependencies: { zod: "1" } }));
  write("bin/ocx.mjs", "#!/usr/bin/env node\n" + "x".repeat(2048));
  write("node_modules/zod/package.json", "{}");
  write("src/cli/index.ts", "export {};\n");
  if (!judgeable) return;
  write("src/server/management/system-self-check.ts", "");
  write("update-contract.json", JSON.stringify({ schema: 1, version, buildSha: BUILD, engines: ["ts"], rollbackFloor: null,
    reads: Object.fromEntries(STATE_STORE_FORMATS.map(({ id, oldestReadable, format }) => [id, [oldestReadable, format]])),
    writes: Object.fromEntries(STATE_STORE_FORMATS.map(({ id, format }) => [id, format])) }));
}

const journal = () => readActivationJournal({ home, scopeRoot }) as { status: string; value: any };
const patch = (change: Record<string, unknown>) => {
  const lock = acquireActivationLock({ home }), { attempt, revision } = journal().value;
  try { transitionActivationJournal({ home, scopeRoot, lock, expectedAttempt: attempt, expectedRevision: revision, patch: change }); } finally { lock.release(); }
};

/** An npm update from 1.0.0 to 2.0.0, as far as the updater takes it before it starts the new version. */
function update({ before, judgeable = true }: { before?: object; judgeable?: boolean } = {}) {
  tree(packageDir, "1.0.0");
  const activation = openLauncherActivation({ home, packageDir, currentVersion: "1.0.0", targetVersion: "2.0.0", snapshotRequired: false, before });
  try {
    const runNpm = (args: string[]) => {
      tree(join(args[args.indexOf("--prefix") + 1]!, "lib", "node_modules", ...PKG.split("/")), "2.0.0", judgeable);
      return { status: 0 };
    };
    expect(transactionalNpmUpdate({ packageDir, stateHome: home, pkgName: PKG, targetVersion: "2.0.0", tag: "latest", runNpm, activation }).ok).toBe(true);
    activation.probation();
  } finally { activation.release(); }
  return activation;
}

describe("the facts from before an update", () => {
  const before = async (over: Parameters<typeof observeBeforeUpdate>[1] = {}) =>
    await observeBeforeUpdate(home, { presence: () => ({ kind: "absent" }), sample: async presence => healthySample(presence as any), ...over });

  test("come from the running proxy and from the files of the home", async () => {
    manifest();
    file("config.json", "\uFEFF{}");
    const seen = running();
    const facts = await before({ presence: () => seen, sample: async () => healthySample(seen, parts => {
      parts.selfCheck.body.state = { unreadable: ["auth"], unproven: ["link-store"] };
      parts.ready.status = 503;
    }) });
    expect(facts).toEqual({
      service: { readyBefore: false },
      probation: {
        homeId: HOME_ID, configBefore: "readable", configDigest: CONFIG_DIGEST, stateUnprovenBefore: ["auth", "link-store"], stateUnreadableBefore: ["auth"], runtime: process.execPath,
        previous: { pid: seen.pid!, startId: seen.startId! },
        parent: { pid: process.pid, startId: selfHolderIdentity().startTime ?? null, ownerScope: ownerScope() },
      },
    });
  });

  test("tell a config that is missing, damaged, or refused by the version before from one it used", async () => {
    const stopped = (await before()).probation!;
    expect(stopped).toMatchObject({ configBefore: "absent", manifestBefore: "absent" });
    // Nobody was asked, which is not the same as an answer without any damaged store.
    expect(Object.keys(stopped).filter(key => key.startsWith("state"))).toEqual([]);
    const seen = running(), asked = await before({ presence: () => seen, sample: async () => healthySample(seen) });
    expect(asked.probation).toMatchObject({ stateUnprovenBefore: [], stateUnreadableBefore: [] });
    expect((await before()).probation).not.toHaveProperty("homeId");
    file("config.json", "{ damaged");
    expect((await before()).probation?.configBefore).toBe("unreadable");
    file("config.json", {});
    // It can be parsed. Whether the version before could use it is only known when that version says so.
    expect((await before()).probation?.configBefore).toBe("present");
    expect((await before({ presence: () => seen, sample: async () => healthySample(seen) })).probation?.configBefore).toBe("readable");
    const older = { presence: () => seen, sample: async () => healthySample(seen, parts => { parts.selfCheck = null; }) };
    expect((await before(older)).probation?.configBefore).toBe("present");
    const refused = { presence: () => running(), sample: async () => healthySample(running(), parts => { parts.selfCheck.body.config.onDisk = "unusable"; }) };
    // It still serves what it loaded before somebody broke the file.
    expect((await before(refused)).probation?.configBefore).toBe("unreadable");
    // Whoever cannot prove that it is the proxy is not believed.
    const stranger = { ...refused, sample: async () => healthySample(running(), parts => { parts.attested = false; }) };
    const facts = await before(stranger);
    expect(facts.probation?.configBefore).toBe("present");
    expect(facts.service).toBeUndefined();
  });

  test("never stop an update", async () => {
    expect(await before({ presence: () => { throw new Error("refused"); } })).toEqual({});
  });

  test("reach the journal, and the commit of the new package joins them before it is swapped in", async () => {
    manifest();
    const { record } = update({ before: await before() });
    expect(journal().value).toMatchObject({ phase: "probation", probation: { homeId: HOME_ID, buildSha: BUILD, configBefore: "absent" } });
    expect(record.probation.buildSha).toBe(BUILD);
  });
});

describe("starting a controller", () => {
  const launched = () => {
    const calls: Array<{ request: any; options: any }> = [];
    return { calls, launch: (async (request: any, options: any) => { calls.push({ request, options }); return { launched: true, pid: 1, scoped: false }; }) as any };
  };

  test("the updater starts the one of the version before, and says that a start is under way", async () => {
    manifest();
    const activation = update({ before: await observeBeforeUpdate(home) });
    const { calls, launch } = launched();
    expect(await watchUpdate(home, activation, { launch })).toBe(true);
    expect(calls).toEqual([{ options: { sourceRoot: join(scopeRoot, ".ocx-lkg-1.0.0", "src"), findSystemdRun: resolveSystemdRun },
      request: { schema: 1, attempt: activation.record.attempt, home, installRoot: packageDir, scopeRoot, startExpected: true } }]);
  });

  test("a start by the launcher starts one as well, but not beside one that lives", async () => {
    manifest();
    update({ before: await observeBeforeUpdate(home) });
    const { calls, launch } = launched();
    const start = () => {
      let started: Promise<boolean> | undefined;
      runLauncherUpdateStartup({ home, packageDir, argv: ["node", "ocx", "start"], watch: (record: any) => { started = watchActivation({ home, record, launch }); } });
      return started;
    };
    expect(await start()).toBe(true);
    // Nobody promised that this start gets as far as a proxy.
    expect(calls[0]!.request.startExpected).toBe(false);
    patch({ owner: { pid: process.pid, startId: selfHolderIdentity().startTime ?? null, ownerScope: ownerScope(), epoch: 1 } });
    expect(isWatched(journal().value)).toBe(true);
    expect(await start()).toBe(false);
    patch({ owner: { pid: 2 ** 30, startId: null, ownerScope: ownerScope(), epoch: 1 } });
    expect(await start()).toBe(true);
    expect(calls).toHaveLength(2);
    // "ocx status" starts nothing.
    let asked = false;
    runLauncherUpdateStartup({ home, packageDir, argv: ["node", "ocx", "status"], watch: () => { asked = true; } });
    expect(asked).toBe(false);
  });

  test("nothing is started for an attempt that is over or that nobody can judge", async () => {
    const { calls, launch } = launched();
    update({ judgeable: false });
    expect(judgeableBuild(packageDir, "2.0.0")).toBeUndefined();
    expect(await watchActivation({ home, record: journal().value, launch })).toBe(false);
    expect(completeFacts({ home, packageDir, record: journal().value })).toBeUndefined();
    expect(await watchActivation({ home, record: { ...journal().value, phase: "committed", probation: { homeId: HOME_ID, buildSha: BUILD } }, launch })).toBe(false);
    // The journal cannot go back from here to a probation.
    expect(await watchActivation({ home, record: { ...journal().value, phase: "installed_pending_verification", probation: { homeId: HOME_ID, buildSha: BUILD } }, launch })).toBe(false);
    expect(await watchActivation({ home, record: { ...journal().value, probation: { homeId: HOME_ID, buildSha: BUILD } }, launch: () => { throw new Error("no"); } })).toBe(false);
    expect(calls).toEqual([]);
  });

  test("a launcher may exit at once, so it looks for systemd-run within the call, and the proxy does not", async () => {
    const seen: unknown[] = [];
    const launch = async (_request: unknown, options?: { findSystemdRun?: unknown }) => { seen.push(options?.findSystemdRun); return { launched: true as const, pid: 1, scoped: false }; };
    update();
    const record = { ...journal().value, probation: { homeId: HOME_ID, buildSha: BUILD } };
    expect(await watchFromLauncher({ home, record, launch })).toBe(true);
    expect(await watchUpdate(home, { record }, { launch })).toBe(true);
    expect(await watchActivation({ home, record, launch })).toBe(true);
    expect(seen).toEqual([resolveSystemdRun, resolveSystemdRun, undefined]);
  });

  test("the proxy fills in what an updater without this module did not write", () => {
    update();
    expect(journal().value.probation).toEqual({ buildSha: BUILD });
    patch({ probation: undefined });
    expect(completeFacts({ home, packageDir, record: journal().value })).toBeUndefined();
    manifest();
    const record = completeFacts({ home, packageDir, record: journal().value })!;
    expect(record.probation).toEqual({ homeId: HOME_ID, buildSha: BUILD });
    expect(journal().value.probation).toEqual(record.probation);
    expect(completeFacts({ home, packageDir, record })).toBe(record);
    expect(probationRequest(home, record)).toMatchObject({ attempt: record.attempt, installRoot: packageDir, startExpected: false });
  });

  test.skipIf(process.platform === "win32")("files of the home that are links count like the files they lead to", async () => {
    manifest();
    file("config.json", {});
    mkdirSync(join(home, "dotfiles"));
    for (const name of ["config.json", "state-manifest.json"]) {
      renameSync(join(home, name), join(home, "dotfiles", name));
      symlinkSync(join(home, "dotfiles", name), join(home, name));
    }
    const facts = await observeBeforeUpdate(home);
    expect(facts.probation).toMatchObject({ homeId: HOME_ID, configBefore: "present" });
    expect(facts.probation?.manifestBefore).toBeUndefined();
    update();
    expect(completeFacts({ home, packageDir, record: journal().value })!.probation).toMatchObject({ homeId: HOME_ID, buildSha: BUILD });
    // A link that leads nowhere is what the loader calls a home without a config.
    unlinkSync(join(home, "dotfiles", "config.json"));
    expect((await observeBeforeUpdate(home)).probation?.configBefore).toBe("absent");
  });

  test.skipIf(process.platform === "win32")("a link to anything but a small regular file is refused at once", () => {
    mkdirSync(join(home, "folder"));
    file("small", "1234");
    file("large", "12345");
    expect(spawnSync("mkfifo", [join(home, "pipe")]).status).toBe(0);
    for (const target of ["small", "large", "folder", "pipe"]) symlinkSync(join(home, target), join(home, "link-" + target));
    // In its own process, since a read that waits for the pipe would hold up this one.
    const read = (name: string) => {
      const run = spawnSync(process.execPath, ["-e", `
        const { readSmallFile } = await import(${JSON.stringify(repoPath("src/update/boot-probation-probe.mjs"))});
        try { console.log("read " + readSmallFile(${JSON.stringify(join(home, name))}, 4)); } catch (error) { console.log(error.message); }
      `], { encoding: "utf8", timeout: SPAWN_BUDGET_MS / 2 });
      return run.stdout.trim();
    };
    for (const prefix of ["", "link-"]) {
      expect(read(prefix + "small")).toBe("read 1234");
      for (const name of ["large", "folder", "pipe"]) expect(read(prefix + name)).toBe("not a small regular file");
    }
  }, SPAWN_BUDGET_MS);

  test("a manifest counts as absent before only when the version before could not write one", () => {
    update();
    manifest();
    const { root } = journal().value.from, code = (path: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), "");
    };
    const filled = () => {
      patch({ probation: undefined });
      return completeFacts({ home, packageDir, record: journal().value })!.probation!.manifestBefore;
    };
    // A tree without the server proves nothing about it.
    expect(filled()).toBeUndefined();
    code("src/server/index.ts");
    expect(filled()).toBe("absent");
    code("src/state/manifest.ts");
    expect(filled()).toBeUndefined();
  });
});

describe("how a proxy ended", () => {
  test("only proof of a crash is an error", () => {
    const posix = (code: number | null, signal: string | null, requested = false) => exitKind({ code, signal, requested, platform: "linux" });
    expect(posix(0, null, true)).toBe("stop");
    for (const signal of ["SIGTERM", "SIGINT", "SIGKILL", "SIGHUP"]) expect(posix(null, signal)).toBe("signal");
    for (const signal of ["SIGSEGV", "SIGABRT", "SIGILL", "SIGBUS"]) expect(posix(null, signal)).toBe("error");
    // A refused start, or a stop whose cleanup failed.
    expect([1, 78, 255].map(code => posix(code, null))).toEqual(["unknown", "unknown", "unknown"]);
    // The second Ctrl-C, a stop of the launchd service, and what a shell reports for a crash.
    expect([130, 143, 139].map(code => posix(code, null))).toEqual(["unknown", "unknown", "error"]);
    // Whatever happens after somebody asked it to stop.
    expect([posix(1, null, true), posix(null, "SIGSEGV", true)]).toEqual(["signal", "signal"]);
    const windows = (code: number) => exitKind({ code, signal: null, platform: "win32" });
    // A forced stop, a closed window, and an access violation.
    expect([1, 0xC000013A, 0xC0000005].map(windows)).toEqual(["unknown", "unknown", "error"]);
  });

  test("the launcher knows when somebody asked it to end", () => {
    const parent = new EventEmitter(), sent: string[] = [];
    const forwarding = forwardLauncherSignals({ parent: parent as any, platform: "linux" });
    forwarding.attach({ kill: signal => sent.push(signal) });
    expect(forwarding.requested).toBe(false);
    parent.emit("SIGTERM");
    expect({ sent, requested: forwarding.requested }).toEqual({ sent: ["SIGTERM"], requested: true });
    forwarding.clear();
    expect(forwarding.requested).toBe(true);
  });

  test("goes into the journal of an open update, and the next start clears it without losing an error", async () => {
    manifest();
    update({ before: await observeBeforeUpdate(home) });
    const record = proxyExitRecorder({ home, packageDir, pid: process.pid })!;
    record(null, "SIGSEGV");
    expect(journal().value.probation.lastExit).toEqual({ id: expect.any(String), start: lastStart(), order: 1, pid: process.pid, startId: selfHolderIdentity().startTime ?? null, kind: "error", at: expect.any(String) });
    runLauncherUpdateStartup({ home, packageDir, argv: ["node", "ocx", "start"] });
    expect(journal().value).toMatchObject({ probation: { crashes: 1, homeId: HOME_ID } });
    expect(journal().value.probation.lastExit).toBeUndefined();
    // The next proxy has a recorder of its own.
    proxyExitRecorder({ home, packageDir, pid: process.pid })!(0, null);
    expect(journal().value.probation.lastExit.kind).toBe("stop");
    expect(startsAgain(journal().value, NEXT, readNotes(home, journal().value.attempt)).probation!.crashes).toBe(1);
    // The controller has counted this one.
    const probation = { homeId: HOME_ID, buildSha: BUILD }, startAttempts = [{ id: "s" }], exit = { id: "a", start: "s", order: 1, pid: 1, kind: "error", at: "1", counted: true };
    expect(startsAgain({ probation: { ...probation, lastExit: exit }, startAttempts } as never, NEXT, []))
      .toEqual({ probation: { ...probation, countedExits: ["a"] }, startAttempts: [...startAttempts, NEXT] } as never);
  });

  test("a crash at the end of a stop is not counted by the start that follows at once", () => {
    const probation = { homeId: HOME_ID, buildSha: BUILD }, leaving = { pid: 7, startId: "a", bootId: "one" };
    const crash = { id: "a", start: null, order: 1, pid: 7, startId: "a", kind: "error", at: "crash" };
    const again = (said: object | undefined) => startsAgain({ probation: { ...probation, crashes: 1, lastExit: crash, leaving: said } } as never, NEXT, []);
    expect(again(leaving)).toEqual({ startAttempts: [NEXT], probation: { ...probation, crashes: 1, leaving, countedExits: ["a"] } } as never);
    // Another process said it, or nobody did.
    for (const other of [undefined, { pid: 7, startId: "b" }, { pid: 8, startId: "a" }]) expect(again(other).probation!.crashes).toBe(2);
    // Nobody recorded yet how that process ended, so what it said still counts for the note that may come.
    const open = { startAttempts: [{ id: "s" }], probation: { ...probation, leaving } }, next = { ...open, ...startsAgain(open as never, NEXT, []) };
    const note = { id: "a", start: "s", order: 1, pid: 7, startId: "a", exit: { kind: "error", at: "crash" } } as const;
    expect(settleNotes(next, [note])?.probation.crashes).toBeUndefined();
    expect(settleNotes({ ...next, probation }, [note])?.probation.crashes).toBe(1);
  });

  test("waits a moment for the journal, but not for long", async () => {
    manifest();
    update({ before: await observeBeforeUpdate(home) });
    const release = join(home, "release");
    const holder = spawn(process.execPath, ["-e", `
      const { existsSync } = await import("node:fs");
      const { acquireActivationLock } = await import(${JSON.stringify(repoPath("src/update/activation-journal.mjs"))});
      const lock = acquireActivationLock({ home: ${JSON.stringify(home)} });
      console.log("held");
      while (!existsSync(${JSON.stringify(release)})) await Bun.sleep(5);
      lock.release();
    `], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      await once(holder.stdout, "data");
      proxyExitRecorder({ home, packageDir, pid: process.pid, waitMs: 20 })!(0, null);
      expect(journal().value.probation.lastExit).toBeUndefined();
      // What the journal could not take is kept for the controller, for each proxy on its own.
      expect(lastNote()).toMatchObject({ pid: process.pid, start: lastStart(), exit: { kind: "stop" } });
      proxyExitRecorder({ home, packageDir, pid: process.pid, waitMs: 20 })!(null, "SIGTERM", true);
      expect(lastNote()).toEqual({ id: expect.any(String), start: lastStart(), order: 2, pid: process.pid, startId: selfHolderIdentity().startTime ?? null,
        ownerScope: ownerScope(), exit: { kind: "signal", at: expect.any(String) } });
      // The recorder blocks this process while it waits, so the holder looks for a file.
      writeFileSync(release, "");
      proxyExitRecorder({ home, packageDir, pid: process.pid, waitMs: SPAWN_BUDGET_MS / 2 })!(0, null);
      expect(journal().value.probation.lastExit.kind).toBe("stop");
    } finally {
      const ended = holder.exitCode === null ? once(holder, "exit") : undefined;
      holder.kill("SIGKILL");
      await ended;
    }
  }, SPAWN_BUDGET_MS);

  test("a crash that comes after another start counts, but leaves the exit of that one alone", async () => {
    manifest();
    update({ before: await observeBeforeUpdate(home) });
    const first = proxyExitRecorder({ home, packageDir, pid: process.pid })!;
    runLauncherUpdateStartup({ home, packageDir, argv: ["node", "ocx", "start"] });
    proxyExitRecorder({ home, packageDir, pid: process.pid })!(0, null);
    first(null, "SIGSEGV");
    expect(journal().value).toMatchObject({ probation: { crashes: 1, lastExit: { kind: "stop" } } });
    runLauncherUpdateStartup({ home, packageDir, argv: ["node", "ocx", "start"] });
    expect(journal().value.probation.crashes).toBe(1);
  });

  test("the notes of overlapping proxies give the same result in every order, however often the journal is busy", () => {
    const facts = { homeId: HOME_ID, buildSha: BUILD };
    const permutations = <T>(items: T[]): T[][] => items.length < 2 ? [items] : items.flatMap((item, i) => permutations(items.filter((_, k) => k !== i)).map(rest => [item, ...rest]));
    const proxy = (id: string, start: string, order: number, kind?: string) =>
      ({ id, start, order, pid: order, startId: "s" + id, ...(kind ? { exit: { kind, at: id } } : {}) }) as ProbationNote;
    for (const [label, notes, failures, lastExit] of [
      ["the second start gave way, although the first proxy crashed about then", [proxy("a", "1", 1, "error"), proxy("b", "2", 2, "refused")], 1, { id: "a", kind: "error" }],
      ["it took over, and somebody stopped it", [proxy("a", "1", 1, "error"), proxy("b", "2", 2, "stop")], 1, { id: "b", kind: "stop" }],
      ["both share the start of an updater, and the later one gave way", [proxy("a", "2", 1, "error"), proxy("b", "2", 2, "refused")], 1, { id: "a", kind: "error" }],
      ["the one that gave way was spawned first", [proxy("a", "2", 1, "refused"), proxy("b", "2", 2, "error")], 1, { id: "b", kind: "error" }],
      ["the later one was stopped", [proxy("a", "2", 1, "error"), proxy("b", "2", 2, "stop")], 1, { id: "b", kind: "stop" }],
      ["the later one still runs", [proxy("a", "2", 1, "error"), proxy("b", "2", 2)], 1, undefined],
      ["every one crashed", [proxy("a", "2", 1, "error"), proxy("b", "2", 2, "error"), proxy("c", "2", 3, "error")], 3, { id: "c", kind: "error" }],
    ] as const) for (const order of permutations([...notes])) for (let free = 0; free < 2 ** order.length; free += 1) {
      let record: any = { startAttempts: [{ id: "1" }, { id: "2" }], probation: facts };
      const seen: ProbationNote[] = [], settle = () => {
        const patch: any = settleNotes(record, seen);
        if (patch) record = { ...record, ...patch };
        // What the controller does with an error that it sees first.
        const { lastExit: last } = record.probation;
        if (last?.kind === "error" && !last.counted) record = { ...record, probation: { ...record.probation, crashes: (record.probation.crashes ?? 0) + 1, lastExit: { ...last, counted: true } } };
      };
      order.forEach((note, i) => { seen.push(note); if (free & 1 << i) settle(); });
      settle();
      const where = [label, order.map(({ id }) => id).join(""), free];
      expect([where, settleNotes(record, seen)]).toEqual([where, undefined]);
      expect([where, record.probation.crashes]).toEqual([where, failures]);
      if (lastExit) expect(record.probation.lastExit).toMatchObject(lastExit);
      else expect(record.probation).toMatchObject({ spawned: { id: "b" } });
      expect(record.probation.lastExit === undefined).toBe(lastExit === undefined);
      // Neither does the next start count any of them again.
      expect(startsAgain(record, NEXT, seen).probation!.crashes).toBe(failures);
    }
  });

  test("a start that gave way to a serving proxy does not hide the end of that one, in either order", async () => {
    const serve = () => file("runtime-port.json", { pid: process.pid, port: 1, startTime: selfHolderIdentity().startTime, ownerScope: ownerScope() });
    const start = () => { runLauncherUpdateStartup({ home, packageDir, argv: ["node", "ocx", "start"] }); };
    manifest();
    const { attempt } = update({ before: await observeBeforeUpdate(home) }).record;
    const real = proxyExitRecorder({ home, packageDir, pid: process.pid })!;
    // The proxy of the first start serves. The parent of this process stands in for the one that is refused.
    serve();
    start();
    const refused = proxyExitRecorder({ home, packageDir, pid: process.ppid, waitMs: 20 })!;
    // It crashes before the other one has ended, and that one finds the journal in use.
    real(null, "SIGSEGV");
    expect(journal().value).toMatchObject({ probation: { crashes: 1 } });
    expect(journal().value.probation.lastExit).toBeUndefined();
    const lock = acquireActivationLock({ home });
    try { refused(1, null); } finally { lock.release(); }
    expect(lastNote()).toMatchObject({ pid: process.ppid, exit: { kind: "refused" } });
    const settled = settleNotes(journal().value, readNotes(home, attempt))!;
    expect(settled).toMatchObject({ probation: { lastExit: { pid: process.pid, kind: "error", counted: true } } });
    expect(settled.probation.crashes).toBe(1);
    start();
    expect(journal().value.probation.crashes).toBe(1);

    // The other order: the refused one has ended when the serving one crashes.
    const third = proxyExitRecorder({ home, packageDir, pid: process.pid })!;
    start();
    proxyExitRecorder({ home, packageDir, pid: process.ppid })!(1, null);
    expect(journal().value.probation).toMatchObject({ spawned: { pid: process.pid } });
    expect(journal().value.probation.lastExit).toBeUndefined();
    // The record that it left behind is its own, so it gave way to nobody.
    third(1, null);
    expect(journal().value.probation.lastExit).toMatchObject({ pid: process.pid, kind: "unknown" });
    // A replacement that crashes while the other still drains is no refused start.
    start();
    proxyExitRecorder({ home, packageDir, pid: process.ppid })!(null, "SIGSEGV");
    expect(journal().value.probation.lastExit).toMatchObject({ pid: process.ppid, kind: "error" });
  });

  test("proxies that share the start of an updater keep their own ends, in every order", async () => {
    manifest();
    const before = await observeBeforeUpdate(home), serving = process.pid, other = process.ppid;
    file("runtime-port.json", { pid: serving, port: 1, startTime: selfHolderIdentity().startTime, ownerScope: ownerScope() });
    for (const spawned of [[serving, other], [other, serving]]) for (const ended of [[serving, other], [other, serving]]) {
      const { attempt } = update({ before }).record, lock = acquireActivationLock({ home });
      try {
        const recorders = new Map(spawned.map(pid => [pid, proxyExitRecorder({ home, packageDir, pid, waitMs: 20 })!]));
        for (const pid of ended) if (pid === serving) recorders.get(pid)!(null, "SIGSEGV"); else recorders.get(pid)!(1, null);
      } finally { lock.release(); }
      const settled = settleNotes(journal().value, readNotes(home, attempt));
      expect([spawned, ended, settled?.probation.lastExit]).toMatchObject([spawned, ended, { pid: serving, kind: "error" }]);
      // The start that follows counts it.
      runLauncherUpdateStartup({ home, packageDir, argv: ["node", "ocx", "start"] });
      expect(journal().value.probation.crashes).toBe(1);
      patch({ phase: "cancelled" });
    }
  });

  test("a counted crash is not counted again when its note could not be read for a moment", () => {
    const crash = (id: string, order: number) => ({ id, start: "1", order, pid: order, startId: id, exit: { kind: "error", at: id } }) as ProbationNote;
    const notes = [crash("a", 1), crash("b", 2), { id: "c", start: "2", order: 3, pid: 3, startId: "c" } as ProbationNote];
    let record: any = { startAttempts: [{ id: "1" }, { id: "2" }], probation: { homeId: HOME_ID, buildSha: BUILD } };
    const settle = (seen: ProbationNote[]) => { record = { ...record, ...settleNotes(record, seen) }; };
    settle(notes);
    expect(record.probation.crashes).toBe(2);
    for (const missing of notes) {
      settle(notes.filter(note => note !== missing));
      settle(notes);
      expect([missing.id, record.probation.crashes]).toEqual([missing.id, 2]);
    }
    settle([]);
    settle(notes);
    expect(record).toMatchObject({ probation: { crashes: 2, countedExits: ["a", "b"] } });
    // The list cannot grow without end.
    record.probation.countedExits = Array.from({ length: 300 }, (_, i) => "old" + i);
    settle(notes);
    expect(record.probation.countedExits).toHaveLength(256);
    expect(record.probation.countedExits.slice(-2)).toEqual(["a", "b"]);
  });

  test("the startup selector of a service counts starts, and neither count changes the other", async () => {
    manifest();
    const { attempt } = update({ before: await observeBeforeUpdate(home) }).record;
    proxyExitRecorder({ home, packageDir, pid: process.pid })!(null, "SIGSEGV");
    const { probation } = journal().value;
    // A service that starts Bun itself, without the launcher, three times within minutes.
    const start = async (digit: string) => await runSelector({ home, root: packageDir, startId: digit.repeat(32), budgetMs: 15_000 });
    for (const digit of ["1", "2", "3"]) expect(await start(digit)).toMatchObject({ code: 0, outcome: "starting-new-version" });
    // A controller that watches owns the attempt. The selector steps aside, and still notes the start.
    patch({ owner: { pid: process.pid, startId: selfHolderIdentity().startTime ?? null, ownerScope: ownerScope(), epoch: 1 } });
    expect(await start("4")).toMatchObject({ code: 0, outcome: "owner-alive" });
    expect(journal().value).toMatchObject({ attempt, startFailures: 3, owner: { pid: process.pid, epoch: 1 }, probation });
    const settled = settleNotes(journal().value, readNotes(home, attempt))!;
    expect(settled).toMatchObject({ probation: { crashes: 1 } });
    expect(Object.keys(settled)).toEqual(["probation"]);
    // On Windows each start identity takes a PowerShell.
  }, 60_000);

  test("what the journal has already is kept when the notes cannot be read", async () => {
    manifest();
    const { attempt } = update({ before: await observeBeforeUpdate(home) }).record;
    proxyExitRecorder({ home, packageDir, pid: process.pid });
    const { spawned } = journal().value.probation;
    rmSync(join(home, "update", "attempts", attempt), { recursive: true });
    expect(settleNotes(journal().value, [])).toBeUndefined();
    // The next proxy of the same start still comes after it.
    proxyExitRecorder({ home, packageDir, pid: process.ppid });
    expect(journal().value.probation.spawned).toMatchObject({ pid: process.ppid, start: spawned.start, order: spawned.order + 1 });
  });

  test("a version that keeps crashing leaves notes only for the starts that the journal lists", async () => {
    manifest();
    const { attempt } = update({ before: await observeBeforeUpdate(home) }).record;
    for (let round = 0; round < 40; round += 1) {
      proxyExitRecorder({ home, packageDir, pid: process.pid })!(null, "SIGSEGV");
      runLauncherUpdateStartup({ home, packageDir, argv: ["node", "ocx", "start"] });
    }
    expect(journal().value).toMatchObject({ probation: { crashes: 40 } });
    const listed = journal().value.startAttempts.map(({ id }: { id: string }) => id);
    expect(listed).toHaveLength(32);
    expect(readNotes(home, attempt).filter(({ start }) => !listed.includes(start))).toEqual([]);
  });

  test("the spawned proxy is noted beside a journal that the updater holds", async () => {
    manifest();
    const { attempt } = update({ before: await observeBeforeUpdate(home) }).record, lock = acquireActivationLock({ home });
    try { proxyExitRecorder({ home, packageDir, pid: process.pid, waitMs: 20 }); } finally { lock.release(); }
    expect(journal().value.probation.spawned).toBeUndefined();
    expect(readNotes(home, attempt)).toEqual([{ id: expect.any(String), order: 1, pid: process.pid, startId: selfHolderIdentity().startTime ?? null, ownerScope: ownerScope(), start: lastStart() }]);
  });

  test("the next start removes what earlier attempts left, and keeps its own", async () => {
    manifest();
    const { attempt } = update({ before: await observeBeforeUpdate(home) }).record, earlier = "00000000-0000-4000-8000-000000000009";
    keepNote({ home, attempt: earlier, note: { id: earlier, start: null, order: 1, pid: 1, startId: null, exit: { kind: "stop", at: new Date().toISOString() } } });
    stageProbationController({ home, attempt: earlier, sourceRoot: repoPath("src") });
    const own = stageProbationController({ home, attempt, sourceRoot: repoPath("src") });
    runLauncherUpdateStartup({ home, packageDir, argv: ["node", "ocx", "start"] });
    expect(existsSync(join(home, "update", "attempts", earlier))).toBe(false);
    expect(existsSync(own)).toBe(true);
  });

  test("the proxy that was really spawned is in the journal until the next start", async () => {
    manifest();
    update({ before: await observeBeforeUpdate(home) });
    proxyExitRecorder({ home, packageDir, pid: process.pid });
    expect(journal().value.probation.spawned).toMatchObject({ pid: process.pid, startId: selfHolderIdentity().startTime ?? null, start: lastStart() });
    proxyExitRecorder({ home, packageDir, pid: process.pid })!(0, null);
    runLauncherUpdateStartup({ home, packageDir, argv: ["node", "ocx", "start"] });
    expect(journal().value.probation.spawned).toBeUndefined();
  });

  test("counts at the next start as well when it was only kept beside the journal", async () => {
    manifest();
    update({ before: await observeBeforeUpdate(home) });
    const crash = () => {
      const record = proxyExitRecorder({ home, packageDir, pid: process.pid, waitMs: 20 })!, lock = acquireActivationLock({ home });
      try { record(null, "SIGSEGV"); } finally { lock.release(); }
      expect(lastNote()).toMatchObject({ start: lastStart(), exit: { kind: "error" } });
    };
    const start = () => { runLauncherUpdateStartup({ home, packageDir, argv: ["node", "ocx", "start"] }); };
    crash();
    start();
    expect(journal().value.probation.crashes).toBe(1);
    // The file is still there, but belongs to the start before.
    start();
    expect(journal().value.probation.crashes).toBe(1);
    crash();
    patch({ probation: { ...journal().value.probation, leaving: { pid: process.pid, startId: selfHolderIdentity().startTime ?? null } } });
    start();
    expect(journal().value.probation.crashes).toBe(1);
  });

  test("is recorded for a proxy that started before anybody could judge the update", () => {
    // The old home had no manifest, so the updater wrote no homeId.
    update({ before: {} });
    expect(journal().value.probation?.homeId).toBeUndefined();
    const record = proxyExitRecorder({ home, packageDir, pid: process.pid })!;
    record(null, "SIGSEGV");
    expect(journal().value.probation?.lastExit).toBeUndefined();
    expect(lastNote()).toMatchObject({ start: lastStart(), exit: { kind: "error" } });
    manifest();
    completeFacts({ home, packageDir, record: journal().value });
    record(null, "SIGSEGV");
    expect(journal().value.probation).toMatchObject({ homeId: HOME_ID, lastExit: { pid: process.pid, kind: "error" } });
  });

  test("belongs to the update under which the proxy started", async () => {
    manifest();
    update({ before: await observeBeforeUpdate(home) });
    const late = proxyExitRecorder({ home, packageDir, pid: process.pid })!;
    patch({ phase: "cancelled" });
    writeFileSync(join(home, "update", "journal.json"), JSON.stringify({ ...journal().value, phase: "probation", attempt: "99999999-2222-4333-8444-555555555555" }), { mode: 0o600 });
    late(0, null);
    expect(journal().value.probation.lastExit).toBeUndefined();
    proxyExitRecorder({ home, packageDir, pid: process.pid })!(0, null);
    expect(journal().value.probation.lastExit.kind).toBe("stop");
  });

  test("a lock that cannot be released does not reach the launcher", async () => {
    manifest();
    update({ before: await observeBeforeUpdate(home) });
    let released = 0;
    const acquire = () => ({ release() { released += 1; throw new Error("EIO"); } });
    expect(() => proxyExitRecorder({ home, packageDir, pid: process.pid, acquire })!(0, null)).not.toThrow();
    // Once after the spawn and once after the exit.
    expect(released).toBe(2);
  });

  test("is not recorded for a package without an open update, nor when the journal is in use", async () => {
    tree(packageDir, "1.0.0");
    expect(proxyExitRecorder({ home, packageDir, pid: process.pid })).toBeUndefined();
    manifest();
    update({ before: await observeBeforeUpdate(home) });
    const record = proxyExitRecorder({ home, packageDir, pid: process.pid, waitMs: 0 })!;
    const lock = acquireActivationLock({ home });
    try { record(0, null); } finally { lock.release(); }
    expect(journal().value.probation.lastExit).toBeUndefined();
    patch({ phase: "cancelled" });
    record(0, null);
    expect(journal().value.probation.lastExit).toBeUndefined();
  });
});
