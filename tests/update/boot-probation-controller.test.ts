import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { serviceStateFilesFor } from "../../src/service/install-state-contract.mjs";
import { inspectOwnershipMutationLease } from "../../src/service/ownership-mutation-lease.mjs";
import { ATTEMPT, NEW, OLD, probationWorld, running, SCOPE, UPDATER } from "../helpers/boot-probation";

let world: Awaited<ReturnType<typeof probationWorld>>;
const setup = async (options?: Parameters<typeof probationWorld>[0]) => { world = await probationWorld(options); return world; };
afterEach(() => world.remove());

const absent = { kind: "absent" as const };
const hung = (parts: Record<string, any>) => { parts.selfCheck.status = 503; parts.selfCheck.body.ok = false; parts.selfCheck.body.pipeline = { ok: false, code: "timeout" }; };
const PARENT = { ...UPDATER };

describe("boot probation controller", () => {
  test("takes the attempt after the updater and confirms it after 120 healthy seconds", async () => {
    const { world: proxy, run, failures } = await setup();
    let owner: any;
    proxy.script = seconds => { if (seconds === 1) owner = { phase: proxy.record().phase, ...proxy.record().owner }; };
    expect(await run()).toMatchObject({ outcome: "confirmed" });
    expect(owner).toMatchObject({ phase: "probation", pid: 400, startId: "controller", epoch: 1 });
    expect(proxy.seconds()).toBeGreaterThanOrEqual(120);
    expect(proxy.seconds()).toBeLessThan(130);
    expect(proxy.record()).toMatchObject({ phase: "probation", probation: { verdict: { result: "confirmed" } } });
    expect(failures).toEqual([]);
  });

  test("an updater that still holds the journal is waited for, and the two minutes begin after it", async () => {
    const { world: proxy, run, module, home } = await setup();
    const lock = module.acquireActivationLock({ home });
    proxy.script = seconds => { if (seconds === 300) lock.release(); };
    expect(await run()).toMatchObject({ outcome: "confirmed" });
    expect(proxy.seconds()).toBeGreaterThanOrEqual(420);
    world.remove();

    const stuck = await setup();
    const never = stuck.module.acquireActivationLock({ home: stuck.home });
    try { expect(await stuck.run()).toEqual({ outcome: "journal_unavailable", code: "EJOURNALBUSY" }); } finally { never.release(); }
  });

  test("a long graceful stop fails nothing, whatever the proxy refuses meanwhile", async () => {
    const { world: proxy, run, failures } = await setup();
    proxy.change = parts => {
      if (proxy.seconds() < 30) return;
      parts.selfCheck = { status: 503, headers: {}, body: { ok: false, pid: parts.selfCheck.body.pid, draining: true, stopping: true, pipeline: { ok: false, code: "http_status" } } };
    };
    proxy.script = seconds => { if (seconds === 200) proxy.presence = absent; };
    expect(await run()).toMatchObject({ outcome: "suspended" });
    expect(failures).toEqual([]);
    // A controller inside a proxy lives on, and must not look as if it still watched.
    expect(proxy.record()).toMatchObject({ phase: "probation", probation: { lastWatch: { outcome: "suspended" } } });
    expect(proxy.record().owner).toBeUndefined();
  });

  test("a crash in the middle of a stop is recorded as the end of that stop", async () => {
    const { world: proxy, run, failures } = await setup({ probation: { crashes: 2 } });
    proxy.change = parts => {
      if (proxy.seconds() >= 50) parts.selfCheck = null; // it hangs, while the health route still answers
      else if (proxy.seconds() >= 30) Object.assign(parts.selfCheck.body, { draining: true, stopping: true });
    };
    proxy.script = seconds => {
      if (seconds !== 60) return;
      proxy.presence = absent;
      proxy.patch(({ probation }) => ({ probation: { ...probation, lastExit: { pid: NEW.pid, startId: NEW.startId, kind: "error", at: "crash" } } }));
    };
    expect(await run()).toMatchObject({ outcome: "suspended" });
    expect(failures).toEqual([]);
    expect(proxy.record()).toMatchObject({ probation: { crashes: 2, lastExit: { pid: NEW.pid, kind: "signal", at: "crash" } } });
  });

  test("a shutdown is kept in the record for the next start and for another controller", async () => {
    const { world: proxy, run, abort } = await setup({ probation: { crashes: 2 } });
    proxy.change = parts => { if (proxy.seconds() >= 30) Object.assign(parts.selfCheck.body, { draining: true, stopping: true }); };
    proxy.script = seconds => { if (seconds === 60) abort(); };
    expect(await run()).toEqual({ outcome: "interrupted" });
    const { leaving } = proxy.record().probation;
    expect(leaving).toMatchObject({ pid: NEW.pid, startId: NEW.startId });

    const next = await setup({ probation: { crashes: 2, leaving, lastExit: { pid: NEW.pid, startId: NEW.startId, kind: "error", at: "crash" } } });
    next.world.presence = absent;
    expect(await next.run()).toMatchObject({ outcome: "suspended" });
    expect(next.failures).toEqual([]);
    expect(next.world.record()).toMatchObject({ probation: { crashes: 2, lastExit: { kind: "signal" } } });
  });

  test("a stop while the updater held the journal is no version that never started", async () => {
    const at = new Date(2_000).toISOString();
    const kept = (kind: "stop" | "signal" | "unknown" | "error", start: string | null) => () => [{ ...NEW, id: "a", start, order: 1, ownerScope: SCOPE, exit: { kind, at } }];
    // The clock can stand still or be set back between the start and the stop.
    for (const startedAt of [1_000, 2_000, 3_000]) for (const kind of ["stop", "signal", "unknown"] as const) {
      const stopped = await setup({ record: { startAttempts: [{ id: "s", at: startedAt, slot: "new" }] } });
      stopped.world.presence = absent;
      expect(await stopped.run({ notes: kept(kind, "s") })).toMatchObject({ outcome: "suspended" });
      expect(stopped.failures).toEqual([]);
      expect(stopped.world.record().probation.lastExit).toMatchObject({ pid: NEW.pid, kind });
      stopped.remove();
    }
    // One from before the last start says nothing about it.
    const old = await setup({ record: { startAttempts: [{ id: "s", at: 1_000, slot: "new" }, { id: "later", at: 1_500, slot: "new" }] } });
    old.world.presence = absent;
    expect(await old.run({ notes: kept("stop", "s") })).toMatchObject({ outcome: "suspended", reasons: ["not_started"] });
    expect(old.world.record().probation.lastExit).toBeUndefined();
    old.remove();
    // A crash counts once, however often the file is read, and the exit in the journal goes before it.
    const crashed = await setup({ probation: { crashes: 2 } });
    crashed.world.presence = absent;
    expect(await crashed.run({ notes: kept("error", null) })).toMatchObject({ outcome: "failed", reasons: ["start_failures"] });
    expect(crashed.world.record()).toMatchObject({ probation: { crashes: 3, lastExit: { counted: true } } });
  });

  test("a note that cannot be read now and then does not turn one crash into three", async () => {
    const { world: proxy, run, failures } = await setup({ record: { startAttempts: [{ id: "s", at: 1_000, slot: "new" }] } });
    const crashed = { ...OLD, id: "a", start: "s", order: 1, ownerScope: SCOPE, exit: { kind: "error" as const, at: "crash" } };
    const serving = { ...NEW, id: "b", start: "s", order: 2, ownerScope: SCOPE };
    let looks = 0;
    // The last proxy crashes in the end. With the other crash counted again and again, that would be the third.
    proxy.script = seconds => {
      if (seconds === 60) proxy.presence = absent;
      if (seconds === 70) proxy.presence = running({ pid: 201, startId: "next" });
    };
    const last = () => proxy.seconds() < 60 ? serving : { ...serving, exit: { kind: "error" as const, at: "later" } };
    expect(await run({ notes: () => (looks += 1) % 2 === 0 ? [last()] : [crashed, last()] })).toMatchObject({ outcome: "confirmed" });
    expect(looks).toBeGreaterThan(10);
    expect(failures).toEqual([]);
    expect(proxy.record().probation.crashes).toBe(2);
  });

  test("a proxy that a launcher spawned and that hangs before it can be seen fails like any other start", async () => {
    const start = { id: "s", at: 1_000, slot: "new" }, child = { pid: NEW.pid, startId: NEW.startId, ownerScope: SCOPE, start: "s", id: "a", order: 1 };
    const watch = async (spawned: object, script: (proxy: any, seconds: number) => void = () => {}) => {
      const made = await setup({ request: { startExpected: false }, record: { startAttempts: [start] }, probation: { spawned } });
      made.world.presence = absent;
      made.world.script = seconds => script(made.world, seconds);
      const result = await made.run();
      return { result, at: made.failures[0]?.at, remove: made.remove };
    };
    const hung = await watch(child);
    expect(hung.result).toMatchObject({ outcome: "failed", reasons: ["not_started"] });
    expect(hung.at).toBeGreaterThanOrEqual(120);
    expect(hung.at).toBeLessThan(140);
    hung.remove();
    // One that ended without a word, one of another start, and one that only its PID names prove nothing.
    for (const [spawned, script] of [
      [child, (proxy: any, seconds: number) => { if (seconds >= 60) proxy.gone.add(NEW.pid); }],
      [{ ...child, start: "earlier" }], [{ ...child, startId: null }], [{ ...child, ownerScope: { ...SCOPE, pidNamespace: "elsewhere" } }],
    ] as const) {
      const quiet = await watch(spawned, script);
      expect([spawned, quiet.result]).toMatchObject([spawned, { outcome: "suspended" }]);
      quiet.remove();
    }
    // While the updater holds the journal, the launcher can only leave a note beside it.
    const noted = await setup({ record: { startAttempts: [start] } });
    noted.world.presence = absent;
    expect(await noted.run({ notes: () => [child] })).toMatchObject({ outcome: "failed", reasons: ["not_started"] });
    noted.remove();
    // A later start is seen by the controller that already watches.
    const later = await watch({ ...child, start: "earlier" }, (proxy, seconds) => {
      if (seconds === 300) proxy.patch(({ probation }: any) => ({ probation: { ...probation, spawned: { ...child, id: "b" } } }));
    });
    expect(later.result).toMatchObject({ outcome: "failed", reasons: ["not_started"] });
    expect(later.at).toBeGreaterThanOrEqual(420);
  });

  test("a shutdown counts when the process ended right after it said so", async () => {
    const { world: proxy, run, failures } = await setup({ probation: { crashes: 2 } });
    proxy.change = parts => {
      if (proxy.seconds() < 30) return;
      Object.assign(parts.selfCheck.body, { draining: true, stopping: true });
      // The next look at the process, in the same sample, finds it gone.
      proxy.presence = absent;
      if (!proxy.record().probation.lastExit) proxy.patch(({ probation }) => ({ probation: { ...probation, lastExit: { pid: NEW.pid, startId: NEW.startId, kind: "error", at: "crash" } } }));
    };
    expect(await run()).toMatchObject({ outcome: "suspended" });
    expect(failures).toEqual([]);
    expect(proxy.record()).toMatchObject({ probation: { crashes: 2, leaving: { pid: NEW.pid, startId: NEW.startId }, lastExit: { kind: "signal" } } });
  });

  test.each(["parent", "lease"])("a recovery while the %s is waited for ends the failure, also when it does not last", async wait => {
    const { world: proxy, run, failures } = await setup({ probation: wait === "parent" ? { parent: PARENT } : {} });
    proxy.leaseBusy = wait === "lease";
    let failed = 0;
    // Healthy at first, then broken for good but for a few seconds in the middle of the wait.
    proxy.change = parts => {
      const now = proxy.seconds();
      if (now >= 20 && !(now >= 60 && now < 70)) { parts.health = { status: 500, headers: {}, body: {} }; failed ||= now; }
    };
    proxy.script = seconds => {
      if (seconds < 72) return;
      proxy.gone.add(PARENT.pid);
      proxy.leaseBusy = false;
    };
    expect(await run()).toMatchObject({ outcome: "failed" });
    // The 30 seconds of a proxy that stopped working begin again after the recovery.
    expect(failures).toHaveLength(1);
    expect(failures[0]!.at).toBeGreaterThanOrEqual(100);
  });

  test("defaults in place of a config that the version before never vouched for give no verdict", async () => {
    const { world: proxy, run, failures } = await setup({ probation: { configBefore: "present" } });
    proxy.change = parts => { Object.assign(parts.selfCheck.body.config, { source: "fallback", onDisk: "unusable" }); };
    expect(await run()).toMatchObject({ outcome: "inconclusive", reasons: ["config_fell_back"] });
    expect(failures).toEqual([]);
    expect(proxy.record().probation.verdict).toBeUndefined();
  });

  test("an update with no provider or network and a readiness that failed before is confirmed with a warning", async () => {
    const { world: proxy, run } = await setup({ record: { service: { readyBefore: false } } });
    proxy.change = parts => { parts.ready = { status: 503, headers: {}, body: { status: "failed" } }; };
    expect(await run()).toMatchObject({ outcome: "confirmed", warnings: ["not_ready_as_before"] });
  });

  test("a request path that never works fails after the start limit, with the lease held", async () => {
    const { world: proxy, run, failures } = await setup();
    proxy.change = hung;
    expect(await run()).toMatchObject({ outcome: "failed", reasons: ["self_check_timeout"] });
    expect(failures).toEqual([{ reasons: ["self_check_timeout"], leaseHeld: true, at: expect.any(Number) }]);
    expect(failures[0]!.at).toBeGreaterThanOrEqual(120);
    expect(proxy.leaseHeld).toBe(false);
    // The verdict is recorded. What follows from it is the caller's to do, so the phase stays.
    expect(proxy.record()).toMatchObject({ phase: "probation", probation: { verdict: { result: "failed", reasons: ["self_check_timeout"] } } });
  });

  test("without a stand-in it holds the lease every updater takes, and gives it back", async () => {
    const { world: proxy, run, root, home } = await setup();
    proxy.change = hung;
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = process.env.USERPROFILE = root;
    try {
      const lease = () => inspectOwnershipMutationLease(serviceStateFilesFor(home, join(homedir(), ".opencodex")));
      let during: ReturnType<typeof lease> | undefined;
      expect(await run({ acquireLease: undefined, onFailed: () => { during = lease(); } })).toMatchObject({ outcome: "failed" });
      expect(during).toMatchObject({ pid: process.pid, alive: true, holderKind: "update" });
      expect(lease()).toBeNull();
    } finally {
      for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });

  test("a failure waits for the updater to end before anything may be done", async () => {
    const { world: proxy, run, failures } = await setup({ probation: { parent: PARENT } });
    proxy.change = hung;
    proxy.script = seconds => { if (seconds >= 200) proxy.gone.add(UPDATER.pid); };
    expect(await run()).toMatchObject({ outcome: "failed" });
    expect(failures[0]!.at).toBeGreaterThanOrEqual(200);
  });

  test("an updater or a lease that never lets go blocks the failure without acting on it", async () => {
    const parent = await setup({ probation: { parent: PARENT } });
    parent.world.change = hung;
    expect(await parent.run()).toMatchObject({ outcome: "blocked", by: "parent" });
    expect(parent.failures).toEqual([]);
    expect(parent.world.record().probation.verdict).toBeUndefined();
    parent.remove();

    const lease = await setup();
    lease.world.change = hung;
    lease.world.leaseBusy = true;
    expect(await lease.run()).toMatchObject({ outcome: "blocked", by: "lease" });
    expect(lease.failures).toEqual([]);
  });

  test("a proxy that the old updater brought up in the meantime is watched again", async () => {
    const { world: proxy, run, failures } = await setup({ probation: { parent: PARENT } });
    proxy.change = hung;
    proxy.script = seconds => {
      if (seconds < 180) return;
      proxy.change = () => {};
      proxy.gone.add(UPDATER.pid);
    };
    expect(await run()).toMatchObject({ outcome: "confirmed" });
    expect(proxy.seconds()).toBeGreaterThanOrEqual(300);
    expect(failures).toEqual([]);
  });

  test.each(["parent", "lease"] as const)("a stop while the failure waits for the %s is a stop", async wait => {
    const { world: proxy, run, failures } = await setup({ probation: wait === "parent" ? { parent: PARENT } : {} });
    proxy.change = hung;
    proxy.leaseBusy = wait === "lease";
    let stopped = false;
    proxy.script = seconds => {
      if (seconds < 140 || stopped) return;
      stopped = true;
      proxy.presence = absent;
      proxy.gone.add(UPDATER.pid);
      proxy.leaseBusy = false;
    };
    expect(await run()).toMatchObject({ outcome: "suspended" });
    expect(failures).toEqual([]);
    expect(proxy.record().phase).toBe("probation");
    expect(proxy.record().probation.crashes).toBeUndefined();
  });

  test.each(["the watch", "parent", "lease"] as const)("a stop during %s is a stop, also when a stranger has the PID at the next look", async wait => {
    const { world: proxy, run, failures } = await setup({ probation: wait === "parent" ? { parent: PARENT } : {} });
    const pid = NEW.pid, unproven = { ...running({ pid, startId: null }), identityProven: false };
    proxy.presence = unproven;
    if (wait !== "the watch") proxy.change = hung;
    proxy.leaseBusy = wait === "lease";
    let stopped = false;
    proxy.script = seconds => {
      if (seconds < 140 && !(wait === "the watch" && seconds >= 60) || stopped) return;
      stopped = true;
      proxy.patch(record => ({ probation: { ...record.probation, lastExit: { pid, startId: null, kind: "stop" } } }));
      proxy.change = parts => Object.assign(parts, { attested: false, health: null, management: null, selfCheck: null, ready: null });
      proxy.gone.add(UPDATER.pid);
      proxy.leaseBusy = false;
    };
    expect(await run()).toMatchObject({ outcome: "inconclusive" });
    expect(stopped).toBe(true);
    expect(failures).toEqual([]);
    expect(proxy.record().probation.verdict).toBeUndefined();
  });

  test("a start with the PID of the old version or of a leftover record is confirmed where nobody knows identities", async () => {
    const pid = NEW.pid, unknown = { ...running({ pid, startId: null }), identityProven: false };
    for (const probation of [{}, { previous: { pid, startId: null } }]) {
      const { world: proxy, run, failures } = await setup({ probation });
      proxy.presence = { kind: "gone", pid, startId: null };
      proxy.script = seconds => { if (seconds === 1) proxy.presence = unknown; };
      expect(await run()).toMatchObject({ outcome: "confirmed" });
      expect(failures).toEqual([]);
      world.remove();
    }
    await setup();
  });

  test("the second of two equal stops is a stop as well", async () => {
    const pid = NEW.pid, unknown = { ...running({ pid, startId: null }), identityProven: false };
    const { world: proxy, run, failures } = await setup();
    const exit = (lastExit: object | null) => proxy.patch(record => ({ probation: { ...record.probation, lastExit } }));
    const stop = { pid, startId: null, kind: "stop" };
    proxy.presence = unknown;
    const at: Record<number, () => void> = {
      5: () => { proxy.presence = absent; exit(stop); },
      20: () => { exit(null); proxy.presence = unknown; },
      40: () => { exit(stop); proxy.change = parts => Object.assign(parts, { attested: false, health: null, management: null, selfCheck: null, ready: null }); },
    };
    proxy.script = seconds => { at[seconds]?.(); };
    expect(await run()).toMatchObject({ outcome: "inconclusive" });
    expect(failures).toEqual([]);
  });

  test("a proxy that still answers while it stops fails nothing", async () => {
    for (const kind of ["stop", "restart", "signal"]) for (const known of [true, false]) {
      const { world: proxy, run, failures } = await setup();
      const process = known ? NEW : { pid: NEW.pid, startId: null };
      proxy.presence = { ...running(process), identityProven: known };
      proxy.script = seconds => {
        if (seconds !== 5) return;
        proxy.patch(record => ({ probation: { ...record.probation, lastExit: { ...process, kind } } }));
        proxy.change = hung;
      };
      expect(await run()).toMatchObject({ outcome: "inconclusive" });
      expect(failures).toEqual([]);
      world.remove();
    }
    await setup();
  });

  test("what is recorded or installed right after the verdict keeps the callback from running", async () => {
    for (const [change, outcome] of [
      [(proxy: any) => proxy.patch((record: any) => ({ probation: { ...record.probation, lastExit: { ...NEW, kind: "stop" } } })), "inconclusive"],
      [(proxy: any) => proxy.patch(() => ({ phase: "cancelled" })), "superseded"],
      [(_proxy: any, installRoot: string) => writeFileSync(join(installRoot, "package.json"), '{"version":"3.0.0"}'), "install_changed"],
    ] as const) {
      const { world: proxy, run, module, request, failures, installRoot } = await setup();
      const { createJournalAdapter } = await import("../../src/update/boot-probation.mjs");
      const journal = createJournalAdapter(module, request);
      proxy.change = hung;
      let changed = false;
      const result = await run({ journal: { read: journal.read, transition: async (expected, patch, beforeWrite) => {
        const written = await journal.transition(expected, patch, beforeWrite);
        if ((patch.probation as any)?.verdict && !changed) { changed = true; change(proxy, installRoot); }
        return written;
      } } });
      expect(result).toMatchObject({ outcome });
      expect(changed).toBe(true);
      expect(failures).toEqual([]);
      expect(proxy.leaseHeld).toBe(false);
      if (outcome === "inconclusive") expect(proxy.record().probation.verdict).toBeUndefined();
      world.remove();
    }
    await setup();
  });

  test("the journal keeps all eight checks, with a verdict or without", async () => {
    const names = ["home", "process", "health", "config", "state", "management", "self-check", "sustained"];
    const good = names.slice(0, 7).map(name => ({ name, ok: true }));
    const confirmed = await setup({ probation: { lastWatch: { outcome: "suspended" } } });
    await confirmed.run();
    expect(confirmed.world.record().probation.verdict).toEqual({ result: "confirmed", reasons: [], warnings: [], checks: [...good, { name: "sustained", ok: true }], at: expect.any(String) });
    expect(confirmed.world.record().probation.lastWatch).toBeUndefined();
    confirmed.remove();

    const failed = await setup();
    failed.world.change = hung;
    await failed.run();
    expect(failed.world.record().probation.verdict.checks).toEqual([...good.slice(0, 6),
      { name: "self-check", ok: false, reason: "self_check_timeout" }, { name: "sustained", ok: false, reason: "self_check_timeout" }]);
    failed.remove();

    const blocked = await setup();
    blocked.world.change = hung;
    blocked.world.leaseBusy = true;
    await blocked.run();
    expect(blocked.world.record().probation).toMatchObject({ lastWatch: { outcome: "blocked", reasons: ["self_check_timeout"], checks: { length: 8 } } });
    expect(blocked.world.record().probation.verdict).toBeUndefined();
    blocked.remove();

    const stopped = await setup();
    stopped.world.presence = absent;
    stopped.world.patch(record => ({ probation: { ...record.probation, lastExit: { ...NEW, kind: "stop" } } }));
    await stopped.run();
    expect(stopped.world.record().probation.lastWatch).toEqual({ outcome: "suspended", reasons: ["not_running"], warnings: [], at: expect.any(String),
      checks: [...names.slice(0, 7).map(name => ({ name, ok: null, reason: "not_running" })), { name: "sustained", ok: null, reason: "suspended" }] });
  });

  test("a stop during probation counts nothing, and the next start gets a full window", async () => {
    const { world: proxy, run, failures } = await setup();
    proxy.script = seconds => {
      // The process ends first. Its record goes away only once the port is free, here 20 seconds later.
      if (seconds === 60) proxy.presence = { kind: "gone", ...NEW };
      if (seconds === 80) proxy.presence = absent;
      if (seconds === 300) proxy.presence = running({ pid: 201, startId: "second" });
    };
    expect(await run()).toMatchObject({ outcome: "confirmed" });
    expect(proxy.seconds()).toBeGreaterThanOrEqual(420);
    expect(failures).toEqual([]);
    expect(proxy.record().probation.crashes).toBeUndefined();
  });

  test("a sleep in the middle restarts the window on either kind of clock", async () => {
    for (const monotonicRuns of [false, true]) {
      const { world: proxy, run } = await setup();
      let asleep = 0;
      proxy.script = seconds => {
        if (asleep || seconds < 100) return;
        asleep = 3600;
        proxy.sleepMachine(asleep, { monotonicRuns });
      };
      expect(await run()).toMatchObject({ outcome: "confirmed" });
      expect(proxy.seconds() - (monotonicRuns ? asleep : 0)).toBeGreaterThanOrEqual(220);
      if (!monotonicRuns) world.remove();
    }
  });

  test("a short sleep while a sample is taken neither completes the window nor runs out a limit", async () => {
    for (const failing of [false, true]) for (const monotonicRuns of [false, true]) {
      const { world: proxy, run, failures } = await setup();
      let wokeAt = 0;
      proxy.change = parts => {
        if (failing && proxy.seconds() >= 50 && !wokeAt) hung(parts);
        if (wokeAt || proxy.seconds() < (failing ? 60 : 100)) return;
        proxy.sleepMachine(25, { monotonicRuns });
        wokeAt = proxy.seconds();
      };
      expect(await run()).toMatchObject({ outcome: "confirmed" });
      expect(failures).toEqual([]);
      expect(wokeAt).toBeGreaterThan(0);
      expect(proxy.seconds() - wokeAt).toBeGreaterThanOrEqual(120);
      world.remove();
    }
    await setup();
  });

  test("recorded errors are counted once each, and the third fails the attempt", async () => {
    const { world: proxy, run, failures } = await setup();
    const crash = (pid: number) => {
      proxy.presence = { kind: "gone", pid, startId: "p" + pid };
      proxy.patch(record => ({ probation: { ...record.probation, lastExit: { pid, startId: "p" + pid, kind: "error" } } }));
    };
    const start = (pid: number) => { proxy.presence = running({ pid, startId: "p" + pid }); };
    const at: Record<number, () => void> = { 1: () => start(501), 20: () => crash(501), 30: () => start(502), 50: () => crash(502), 60: () => start(503), 80: () => crash(503) };
    proxy.script = seconds => { at[seconds]?.(); };
    expect(await run()).toMatchObject({ outcome: "failed", reasons: ["start_failures"] });
    expect(failures).toHaveLength(1);
    expect(proxy.record()).toMatchObject({ probation: { crashes: 3, lastExit: { pid: 503, counted: true } } });
  });

  test("three earlier errors do not make a failure of a stop, or of the start after it", async () => {
    const { world: proxy, run, failures } = await setup({
      probation: { crashes: 3, lastExit: { pid: NEW.pid, startId: NEW.startId, kind: "stop" } },
    });
    proxy.presence = absent;
    proxy.script = seconds => {
      if (seconds === 30) { proxy.presence = running({ pid: 201, startId: "second" }); proxy.change = hung; }
      if (seconds === 60) proxy.change = () => {};
    };
    expect(await run()).toMatchObject({ outcome: "confirmed" });
    expect(failures).toEqual([]);
  });

  test("a stop before the first look ends the wait for the start, but the stop of the old version does not", async () => {
    const stopped = await setup({ probation: { lastExit: { ...NEW, kind: "stop" } } });
    stopped.world.presence = absent;
    expect(await stopped.run()).toMatchObject({ outcome: "suspended" });
    expect(stopped.failures).toEqual([]);
    stopped.remove();

    for (const late of [false, true]) {
      const spawned = { ...NEW, ownerScope: SCOPE, id: "new", start: null, order: 2 }, ofOld = { ...OLD, kind: "stop", id: "old", start: null, order: 1 };
      const { world: proxy, run, failures } = await setup({ probation: { spawned, ...(late ? {} : { lastExit: ofOld }) } });
      proxy.presence = absent;
      if (late) proxy.script = seconds => { if (seconds === 5) proxy.patch(record => ({ probation: { ...record.probation, lastExit: ofOld } })); };
      expect(await run()).toMatchObject({ outcome: "failed", reasons: ["not_started"] });
      expect(failures).toHaveLength(1);
      if (!late) world.remove();
    }
  });

  test("a stop recorded while an error is being counted is not counted in its place", async () => {
    const { world: proxy, run, module, request, abort } = await setup();
    const { createJournalAdapter } = await import("../../src/update/boot-probation.mjs");
    const journal = createJournalAdapter(module, request);
    const stop = { pid: 201, startId: "next", kind: "stop" };
    proxy.script = seconds => {
      if (seconds === 20) {
        proxy.presence = { kind: "gone", ...NEW };
        proxy.patch(record => ({ probation: { ...record.probation, lastExit: { ...NEW, kind: "error" } } }));
      }
      if (seconds === 40) abort();
    };
    let raced = false;
    await run({ journal: { read: journal.read, transition: (expected, patch, beforeWrite) => {
      if ((patch.probation as any)?.lastExit?.counted === true && !raced) {
        raced = true;
        proxy.patch(record => ({ probation: { ...record.probation, lastExit: stop } }));
      }
      return journal.transition(expected, patch, beforeWrite);
    } } });
    expect(raced).toBe(true);
    expect(proxy.record()).toMatchObject({ probation: { lastExit: stop } });
    expect(proxy.record().probation.crashes).toBeUndefined();
    expect(proxy.record().probation.lastExit.counted).toBeUndefined();
  });

  test.each(["recorded", "seen only"])("a stop between the last sample and the verdict, %s, ends no attempt", async how => {
    for (const failing of [true, false]) {
      const { world: proxy, run, module, request, failures } = await setup();
      const { createJournalAdapter } = await import("../../src/update/boot-probation.mjs");
      const journal = createJournalAdapter(module, request);
      if (failing) proxy.change = hung;
      let raced = false;
      const result = await run({ journal: { read: journal.read, transition: (expected, patch, beforeWrite) => {
        if ((patch.probation as any)?.verdict && !raced) {
          raced = true;
          proxy.presence = absent;
          if (how === "recorded") proxy.patch(record => ({ probation: { ...record.probation, lastExit: { ...NEW, kind: "stop" } } }));
        }
        return journal.transition(expected, patch, beforeWrite);
      } } });
      expect(raced).toBe(true);
      expect(result).toMatchObject({ outcome: "suspended" });
      expect(failures).toEqual([]);
      expect(proxy.record().phase).toBe("probation");
      expect(proxy.record().probation.verdict).toBeUndefined();
      expect(proxy.leaseHeld).toBe(false);
      if (failing) world.remove();
    }
  });

  test("a sleep while a verdict waits for the lock, or before the callback, restarts the watch", async () => {
    for (const failing of [true, false]) for (const monotonicRuns of [false, true]) for (const when of ["before", "after"] as const) {
      // Once the version is confirmed there is nothing left to protect.
      if (!failing && when === "after") continue;
      const { world: proxy, run, module, request, failures } = await setup();
      const { createJournalAdapter } = await import("../../src/update/boot-probation.mjs");
      const journal = createJournalAdapter(module, request);
      if (failing) proxy.change = hung;
      let sleptAt = 0;
      const sleep = () => {
        // Shorter than the wait for the lock and the slack together.
        sleptAt = proxy.seconds() + (monotonicRuns ? 15 : 0);
        proxy.sleepMachine(15, { monotonicRuns });
        // It works after the machine woke up.
        proxy.change = () => {};
      };
      const result = await run({ journal: { read: journal.read, transition: async (expected, patch, beforeWrite) => {
        const verdict = (patch.probation as any)?.verdict && !sleptAt;
        if (verdict && when === "before") sleep();
        const written = await journal.transition(expected, patch, beforeWrite);
        if (verdict && when === "after") sleep();
        return written;
      } } });
      expect(result).toMatchObject({ outcome: "confirmed" });
      expect(failures).toEqual([]);
      expect(sleptAt).toBeGreaterThan(0);
      expect(proxy.seconds() - sleptAt).toBeGreaterThanOrEqual(120);
      world.remove();
    }
    await setup();
  });

  test("a confirmation is decided by the check under the lock, and nothing runs between it and the write", async () => {
    const { world: proxy, run, module, request, failures } = await setup();
    const { createJournalAdapter } = await import("../../src/update/boot-probation.mjs");
    let between = 0, checkedAt = 0;
    const journal = createJournalAdapter({ ...module, transitionActivationJournal: (options: any) => {
      if (options.patch.probation?.verdict) {
        expect(between).toBe(0);
        // The window is complete here, so a sleep during the write is one after it.
        proxy.sleepMachine(3600);
      }
      return module.transitionActivationJournal(options);
    } }, request);
    const result = await run({ journal: { read: journal.read, transition: (expected, patch, beforeWrite) => journal.transition(expected, patch, () => {
      beforeWrite?.();
      if (!(patch.probation as any)?.verdict) return;
      checkedAt = proxy.seconds();
      queueMicrotask(() => { between += 1; });
    }) } });
    expect(result).toMatchObject({ outcome: "confirmed" });
    expect(checkedAt).toBeGreaterThanOrEqual(120);
    expect(between).toBe(1);
    expect(proxy.record()).toMatchObject({ phase: "probation", probation: { verdict: { result: "confirmed" } } });
    expect(failures).toEqual([]);
  });

  test("a stop while the failure is being written keeps the callback from running", async () => {
    const { world: proxy, run, module, request, failures } = await setup();
    const { createJournalAdapter } = await import("../../src/update/boot-probation.mjs");
    const journal = createJournalAdapter(module, request);
    proxy.change = hung;
    const result = await run({ journal: { read: journal.read, transition: async (expected, patch, beforeWrite) => {
      const written = await journal.transition(expected, patch, beforeWrite);
      if ((patch.probation as any)?.verdict) proxy.presence = absent;
      return written;
    } } });
    expect(result).toMatchObject({ outcome: "suspended" });
    expect(failures).toEqual([]);
    expect(proxy.record().probation.verdict).toBeUndefined();
  });

  test("a stop recorded while the third error is being counted under the lease is a stop", async () => {
    const { world: proxy, run, module, request, failures } = await setup({ probation: { crashes: 2 } });
    const { createJournalAdapter } = await import("../../src/update/boot-probation.mjs");
    const journal = createJournalAdapter(module, request);
    proxy.change = hung;
    let raced = false;
    // The crash comes right with the lease, so the look under it is the first to see it.
    const acquireLease = () => {
      proxy.presence = absent;
      proxy.patch(record => ({ probation: { ...record.probation, lastExit: { ...NEW, kind: "error" } } }));
      proxy.leaseHeld = true;
      return { token: "t", release() { proxy.leaseHeld = false; } } as never;
    };
    const result = await run({ acquireLease, journal: { read: journal.read, transition: (expected, patch, beforeWrite) => {
      if ((patch.probation as any)?.lastExit?.counted === true && !raced) {
        raced = true;
        expect(proxy.leaseHeld).toBe(true);
        proxy.patch(record => ({ probation: { ...record.probation, lastExit: { ...NEW, kind: "stop" } } }));
      }
      return journal.transition(expected, patch, beforeWrite);
    } } });
    expect(raced).toBe(true);
    expect(result).toMatchObject({ outcome: "suspended" });
    expect(failures).toEqual([]);
    expect(proxy.record()).toMatchObject({ probation: { crashes: 2, lastExit: { kind: "stop" } } });
  });

  test("a stranger that got the PID of a killed proxy fails nothing where identities cannot be read", async () => {
    const { world: proxy, run, failures } = await setup();
    const unreadable = { ...running(), identityProven: false };
    proxy.presence = unreadable;
    proxy.script = seconds => {
      if (seconds === 60) proxy.presence = { kind: "gone", ...NEW };
      if (seconds === 200) {
        proxy.presence = unreadable;
        proxy.change = parts => Object.assign(parts, { attested: false, health: null, management: null, selfCheck: null, ready: null });
      }
    };
    expect(await run()).toMatchObject({ outcome: "suspended" });
    expect(failures).toEqual([]);
  });

  test("a runtime record that cannot be read for a while gives neither verdict its time", async () => {
    for (const failing of [true, false]) {
      const { world: proxy, run, failures } = await setup();
      proxy.script = seconds => {
        if (seconds === 20 && failing) proxy.change = hung;
        if (seconds === 30) proxy.presence = { kind: "unreadable" };
        if (seconds === 140) { proxy.presence = running(); proxy.change = () => {}; }
      };
      expect(await run()).toMatchObject({ outcome: "confirmed" });
      expect(proxy.seconds()).toBeGreaterThanOrEqual(260);
      expect(failures).toEqual([]);
      if (failing) world.remove();
    }
  });

  test("another writer between read and write does not lose either change", async () => {
    const { world: proxy, run, module, request } = await setup();
    const { createJournalAdapter } = await import("../../src/update/boot-probation.mjs");
    const journal = createJournalAdapter(module, request);
    let raced = 0;
    const result = await run({ journal: { read: journal.read, transition: (expected, patch, beforeWrite) => {
      if (raced++ === 0) proxy.patch(() => ({ deadlineAt: 42 }));
      return journal.transition(expected, patch, beforeWrite);
    } } });
    expect(result).toMatchObject({ outcome: "confirmed" });
    expect(proxy.record()).toMatchObject({ deadlineAt: 42, probation: { verdict: { result: "confirmed" } } });
  });
});

describe("a controller leaves without a verdict", () => {
  test("when another live process owns the attempt, and takes over from a dead one", async () => {
    const other = await setup({ record: { owner: { pid: 777, startId: "someone" } }, probation: { verdict: { result: "failed" } } });
    expect(await other.run()).toEqual({ outcome: "owned_elsewhere" });
    expect(other.world.record()).toMatchObject({ phase: "swapped", owner: { pid: 777 } });
    other.world.gone.add(777);
    other.world.script = seconds => { if (seconds === 1) expect(other.world.record().probation.verdict).toBeUndefined(); };
    expect(await other.run()).toMatchObject({ outcome: "confirmed" });
  });

  test("when the owner has its PID in another PID space, where nothing about it can be known", async () => {
    // Containers that share a home all have a PID 1.
    for (const ownerScope of [{ ...SCOPE, pidNamespace: "another" }, null]) {
      const { world: proxy, run } = await setup({ record: { owner: { pid: 400, startId: null, ownerScope } } });
      if (ownerScope) proxy.gone.add(400);
      expect(await run()).toEqual({ outcome: "owned_elsewhere" });
      if (ownerScope) world.remove();
    }
  });

  test("when it is told to stop during the last sample or while the verdict is written", async () => {
    const last = await setup();
    last.world.change = () => { if (last.world.seconds() >= 119) last.abort(); };
    expect(await last.run()).toEqual({ outcome: "interrupted" });
    expect(last.world.record().phase).toBe("probation");
    last.remove();

    // Another process holds the journal lock when the version is about to be confirmed.
    const waiting = await setup();
    let lock: { release(): void } | undefined;
    waiting.world.script = seconds => {
      if (seconds === 119) lock = waiting.module.acquireActivationLock({ home: waiting.home });
    };
    const { createJournalAdapter: adapter } = await import("../../src/update/boot-probation.mjs");
    const held = adapter(waiting.module, { ...waiting.request, delay: async () => {
      waiting.abort();
      lock?.release();
    } });
    expect(await waiting.run({ journal: held })).toEqual({ outcome: "interrupted" });
    expect(waiting.world.record().phase).toBe("probation");
    waiting.remove();

    const { world: proxy, run, module, request, failures, abort } = await setup();
    const { createJournalAdapter } = await import("../../src/update/boot-probation.mjs");
    const journal = createJournalAdapter(module, request);
    proxy.change = hung;
    expect(await run({ journal: { read: journal.read, transition: async (expected, patch, beforeWrite) => {
      const written = await journal.transition(expected, patch, beforeWrite);
      if ((patch.probation as any)?.verdict) abort();
      return written;
    } } })).toEqual({ outcome: "interrupted" });
    expect(failures).toEqual([]);
    expect(proxy.leaseHeld).toBe(false);
  });

  test("when somebody takes the attempt, closes it or starts another", async () => {
    for (const [change, outcome] of [
      [() => ({ owner: { pid: 888, startId: "selector", epoch: 9 } }), "owned_elsewhere"],
      [() => ({ phase: "cancelled" }), "superseded"],
    ] as const) {
      const { world: proxy, run } = await setup();
      proxy.script = seconds => { if (seconds === 30) proxy.patch(change); };
      expect(await run()).toEqual({ outcome });
      if (outcome === "owned_elsewhere") world.remove();
    }
  });

  test("when the installation is not the one it was started for", async () => {
    const elsewhere = await setup();
    elsewhere.request.installRoot = elsewhere.scopeRoot;
    expect(await elsewhere.run()).toEqual({ outcome: "install_changed" });
    elsewhere.remove();

    // The user installs another version by hand while a verdict waits for the journal lock.
    const late = await setup();
    const { createJournalAdapter } = await import("../../src/update/boot-probation.mjs");
    const journal = createJournalAdapter(late.module, late.request);
    late.world.change = hung;
    expect(await late.run({ journal: { read: journal.read, transition: (expected, patch, beforeWrite) => {
      if ((patch.probation as any)?.verdict) writeFileSync(join(late.installRoot, "package.json"), '{"version":"3.0.0"}');
      return journal.transition(expected, patch, beforeWrite);
    } } })).toEqual({ outcome: "install_changed" });
    expect(late.failures).toEqual([]);
    late.remove();

    // The user installs another version by hand while the controller watches.
    const { world: proxy, run, installRoot, failures } = await setup();
    proxy.change = hung;
    proxy.script = seconds => { if (seconds === 119) writeFileSync(join(installRoot, "package.json"), '{"version":"3.0.0"}'); };
    expect(await run()).toEqual({ outcome: "install_changed" });
    expect(failures).toEqual([]);
  });

  test("when the journal cannot be written, without acting on the failure", async () => {
    const { world: proxy, run, module, request, failures } = await setup();
    const { createJournalAdapter } = await import("../../src/update/boot-probation.mjs");
    const journal = createJournalAdapter(module, request);
    proxy.change = hung;
    const result = await run({ journal: { read: journal.read, transition: (expected, patch, beforeWrite) => {
      if ((patch.probation as any)?.verdict) throw Object.assign(new Error("full"), { code: "ENOSPC" });
      return journal.transition(expected, patch, beforeWrite);
    } } });
    expect(result).toEqual({ outcome: "journal_unavailable", code: "ENOSPC" });
    expect(failures).toEqual([]);
    expect(proxy.leaseHeld).toBe(false);
  });

  test("when it is told to stop, or was given nothing to judge against", async () => {
    const stopping = await setup();
    stopping.world.script = seconds => { if (seconds === 30) stopping.abort(); };
    expect(await stopping.run()).toEqual({ outcome: "interrupted" });
    expect(stopping.world.record()).toMatchObject({ phase: "probation", attempt: ATTEMPT });
    stopping.remove();

    const blind = await setup({ probation: { buildSha: null } });
    expect(await blind.run()).toEqual({ outcome: "invalid_expectation" });
  });
});
