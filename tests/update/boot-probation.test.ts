import { describe, expect, test } from "bun:test";
import {
  createAwakeClock, createProbationWindow, evaluateProbation, parseProbationRequest, type ProbationExpectation,
} from "../../src/update/boot-probation.mjs";
import { BUILD, CONFIG_DIGEST, HOME_ID, healthySample, NEW, OLD, running } from "../helpers/boot-probation";

const EXPECTED: ProbationExpectation = {
  version: "2.0.0", buildSha: BUILD, homeId: HOME_ID, previous: OLD, configBefore: "readable", configDigest: CONFIG_DIGEST, stateUnprovenBefore: [], stateUnreadableBefore: [], readyBefore: true,
};
const judge = (change?: (parts: Record<string, any>) => void, expected: Partial<ProbationExpectation> = {}, presence = running()) =>
  evaluateProbation(healthySample(presence, change), { ...EXPECTED, ...expected });

describe("the conditions of a sound new version", () => {
  test("all of them together are healthy", () => {
    const verdict = judge();
    expect(verdict).toMatchObject({ result: "healthy", reasons: [], warnings: [] });
    expect(verdict.checks.map(check => check.name)).toEqual(["home", "process", "health", "config", "state", "management", "self-check"]);
  });

  test.each([
    ["another process on the port", (p: any) => { p.attested = false; }, "not_the_recorded_process"],
    ["another home", (p: any) => { p.selfCheck.body.homeId = "other"; }, "other_home"],
    ["the wrong version", (p: any) => { p.health.body.version = "1.0.0"; }, "wrong_version"],
    ["the wrong build", (p: any) => { p.health.body.buildSha = "c".repeat(40); }, "wrong_build"],
    ["no build at all", (p: any) => { p.health.body.buildSha = null; }, "wrong_build"],
    ["a PID that is not the recorded one", (p: any) => { p.health.body.pid = 999; }, "pid_mismatch"],
    ["files that changed under the process", (p: any) => { p.health = { status: 503, headers: {}, body: { ...p.health.body, status: "restart_required", error: { code: "package_tree_changed" } } }; }, "package_tree_changed"],
    ["defaults in place of the config", (p: any) => { Object.assign(p.selfCheck.body.config, { source: "fallback", onDisk: "unusable" }); }, "config_fell_back"],
    ["a config that disappeared", (p: any) => { p.selfCheck.body.config = { source: "default", onDisk: "absent" }; }, "config_fell_back"],
    ["a state store in a later format", (p: any) => { p.selfCheck.body.state = { unreadable: ["auth"], unproven: [] }; }, "state_unreadable:auth"],
    ["a refused management read", (p: any) => { p.management = { status: 401, headers: {}, body: null }; }, "management_refused"],
    ["a broken management read", (p: any) => { p.management = { status: 500, headers: {}, body: null }; }, "management_failed"],
    ["a request path that hangs", (p: any) => { p.selfCheck.body.ok = false; p.selfCheck.body.pipeline = { ok: false, code: "timeout" }; p.selfCheck.status = 503; }, "self_check_timeout"],
    ["a self-check that says 200 but did not finish", (p: any) => { p.selfCheck.body.pipeline = { ok: false, code: "incomplete_stream" }; }, "self_check_incomplete_stream"],
    ["a self-check without an answer", (p: any) => { p.selfCheck = null; }, "self_check_no_answer"],
  ])("%s is unhealthy", (_name, change, reason) => {
    const verdict = judge(change);
    expect(verdict.result).toBe("unhealthy");
    expect(verdict.reasons).toContain(reason);
  });

  test("the old process is not the new version, and a reused PID is", () => {
    expect(judge(undefined, {}, running(OLD)).reasons).toContain("old_process");
    expect(judge(undefined, {}, running({ pid: OLD.pid, startId: "later" })).result).toBe("healthy");
  });

  test("a home that never had a config passes, and one that was broken before is not blamed on the update", () => {
    const config = (facts: object) => (parts: any) => { parts.selfCheck.body.config = facts; };
    const source = (value: string) => config(value === "file" ? { source: value, onDisk: "usable", digest: CONFIG_DIGEST }
      : value === "default" ? { source: value, onDisk: "absent" } : { source: value, onDisk: "unusable", digest: CONFIG_DIGEST });
    expect(judge(source("default"), { configBefore: "absent" }).result).toBe("healthy");
    // A file that appeared since is the user's, not something the update lost.
    expect(judge(source("fallback"), { configBefore: "absent" }).result).toBe("healthy");
    expect(judge(source("fallback"), { configBefore: "unreadable" })).toMatchObject({ result: "healthy", warnings: ["config_unreadable_as_before"] });
    // Nobody said that the version before could use the file, so the fault may be older than the update.
    for (const configBefore of ["present", undefined] as const) {
      expect(judge(source("fallback"), { configBefore })).toMatchObject({ result: "unjudgeable", reasons: ["config_fell_back"] });
      expect(judge(source("file"), { configBefore }).result).toBe("healthy");
    }
    expect(judge(source("default"), { configBefore: "present" })).toMatchObject({ result: "unhealthy", reasons: ["config_fell_back"] });
    // It may never have had one, or lost it. Nobody wrote it down.
    expect(judge(source("default"), { configBefore: undefined })).toMatchObject({ result: "unjudgeable", reasons: ["config_fell_back"] });
    // The user edited the file while the version before was running, or during the update.
    for (const facts of [
      { source: "fallback", onDisk: "unusable", digest: "e".repeat(64) }, { source: "fallback", onDisk: "unusable" }, { source: "fallback", onDisk: "unknown" },
      // It was repaired in the meantime, or it is there again. The next start tells.
      { source: "fallback", onDisk: "usable", digest: CONFIG_DIGEST }, { source: "default", onDisk: "usable", digest: CONFIG_DIGEST },
    ]) expect(judge(config(facts))).toMatchObject({ result: "unjudgeable", reasons: ["config_fell_back"] });
    expect(judge(source("fallback"), { configDigest: undefined }).result).toBe("unjudgeable");
  });

  test("readiness only warns, whether it failed before or not", () => {
    const notReady = (parts: any) => { parts.ready = { status: 503, headers: {}, body: { status: "failed" } }; };
    expect(judge(notReady, { readyBefore: false })).toMatchObject({ result: "healthy", warnings: ["not_ready_as_before"] });
    expect(judge(notReady, { readyBefore: true })).toMatchObject({ result: "healthy", warnings: ["not_ready"] });
  });

  test("what cannot be established neither confirms nor fails", () => {
    const refused = (parts: any) => { parts.management = parts.selfCheck = { status: 401, headers: {}, body: null }; };
    expect(judge((parts: any) => { parts.selfCheck.body.state = { unreadable: [], unproven: ["auth"] }; })).toMatchObject({ result: "unjudgeable", reasons: ["state_unproven:auth"] });
    expect(judge((parts: any) => { Object.assign(parts, { hasToken: false, management: null, selfCheck: null }); }).result).toBe("unjudgeable");
    // Only the token that the proxy says it uses is ever sent, so a refusal is its own fault.
    expect(judge(refused)).toMatchObject({ result: "unhealthy", reasons: ["management_refused"] });
    // What was damaged before the update does not keep it unconfirmed, and what is damaged since does.
    const damaged = (...ids: string[]) => (parts: any) => { parts.selfCheck.body.state = { unreadable: [], unproven: ids }; };
    expect(judge(damaged("auth"), { stateUnprovenBefore: ["auth"] })).toMatchObject({ result: "healthy", warnings: ["state_unproven_as_before"] });
    const newer = (...unreadable: string[]) => (parts: any) => { parts.selfCheck.body.state = { unreadable, unproven: [] }; };
    const old = { stateUnprovenBefore: ["auth", "link-store"], stateUnreadableBefore: ["auth"] };
    expect(judge(newer("auth"), old)).toMatchObject({ result: "healthy", warnings: ["state_unreadable_as_before"] });
    expect(judge(newer("auth", "usage"), old)).toMatchObject({ result: "unhealthy", reasons: ["state_unreadable:usage"] });
    expect(judge(newer("auth", "link-store"), old)).toMatchObject({ result: "unjudgeable", reasons: ["state_unreadable:link-store"] });
    // A version that was not running, or had no self-check, was never asked.
    expect(judge(newer("auth"), { stateUnprovenBefore: undefined, stateUnreadableBefore: undefined })).toMatchObject({ result: "unjudgeable", reasons: ["state_unreadable:auth"] });
    expect(judge(newer("auth"), { stateUnprovenBefore: [], stateUnreadableBefore: [] })).toMatchObject({ result: "unhealthy", reasons: ["state_unreadable:auth"] });
    expect(judge(damaged("auth", "link-store"), { stateUnprovenBefore: ["auth"] })).toMatchObject({ result: "unjudgeable", reasons: ["state_unproven:link-store"] });
    const created = (parts: any) => { parts.selfCheck.body.state.manifestCreated = true; };
    for (const manifestBefore of ["present", undefined]) expect(judge(created, { manifestBefore })).toMatchObject({ result: "unjudgeable", reasons: ["state_manifest_lost"] });
    // Earlier versions wrote none, and an update from them has to be confirmed.
    expect(judge(created, { manifestBefore: "absent" }).result).toBe("healthy");
    // The network whose address the proxy is bound to can be gone.
    expect(judge((parts: any) => { Object.assign(parts, { local: false, attested: false, health: null }); })).toMatchObject({ result: "unjudgeable", reasons: ["address_not_local"] });
    // A connected client has no management surface to ask.
    expect(judge((parts: any) => {
      Object.assign(parts, { management: { status: 403, headers: {}, body: null }, selfCheck: { status: 404, headers: {}, body: null } });
      delete parts.health.body.buildSha;
      parts.health.body.role = "client";
    }).result).toBe("unjudgeable");
  });
});

describe("awake time", () => {
  function clockWith() {
    let wall = 0, monotonic = 0, step = { wall: 0, monotonic: 0 };
    const clock = createAwakeClock({ wall: () => wall, monotonic: () => monotonic, delay: async () => { wall += step.wall; monotonic += step.monotonic; } });
    return { clock, pause: async (next: typeof step, ms = 500) => { step = next; await clock.pause(ms); } };
  }

  test("a sleep is seen whether the monotonic clock stops or runs on, and does not count as time", async () => {
    const { clock, pause } = clockWith();
    await pause({ wall: 500, monotonic: 500 });
    expect([clock.awake(), clock.takeSlept()]).toEqual([500, false]);
    await pause({ wall: 3_600_500, monotonic: 500 });
    expect([clock.awake(), clock.takeSlept(), clock.takeSlept()]).toEqual([500, true, false]);
    await pause({ wall: 3_600_500, monotonic: 3_600_500 });
    expect([clock.awake(), clock.takeSlept()]).toEqual([500, true]);
  });

  test("work of any length is awake time, and a sleep shorter than the work is still seen", async () => {
    for (const monotonicRuns of [false, true]) {
      let wall = 0, monotonic = 0, tick = () => {}, stopped = 0;
      const clock = createAwakeClock({ wall: () => wall, monotonic: () => monotonic, every: (_ms, next) => { tick = next; return () => { stopped += 1; }; } });
      const work = (ms: number) => { for (let done = 0; done < ms; done += 500) { wall += 500; monotonic += 500; tick(); } };
      expect(await clock.run(async () => { work(27_000); return "answer"; })).toBe("answer");
      expect([clock.awake(), clock.takeSlept()]).toEqual([27_000, false]);
      await clock.run(async () => {
        work(5_000);
        wall += 15_000;
        if (monotonicRuns) monotonic += 15_000;
        work(5_000);
      });
      expect(clock.awake()).toBeLessThanOrEqual(37_000);
      expect(clock.takeSlept()).toBe(true);
      await clock.run(() => Promise.reject(new Error("refused"))).catch(() => {});
      expect(stopped).toBe(3);
    }
  });

  test("a wall clock set back is not a sleep", async () => {
    const { clock, pause } = clockWith();
    await pause({ wall: -3_600_000, monotonic: 500 });
    expect([clock.awake(), clock.takeSlept()]).toEqual([500, false]);
  });
});

describe("the 120 second window", () => {
  const healthy = { result: "healthy" as const, reasons: [] }, bad = { result: "unhealthy" as const, reasons: ["unhealthy"] };
  const at = (seconds: number, extra: object = {}) => ({ awake: seconds * 1000, presence: running(), evaluation: healthy, ...extra });

  test("confirms only after 120 unbroken seconds of one process", () => {
    const step = createProbationWindow({ startExpected: true });
    expect(step(at(0)).decision).toBe("watch");
    expect(step(at(119.9)).decision).toBe("watch");
    expect(step(at(120)).decision).toBe("confirmed");

    for (const interruption of [{ evaluation: bad }, { evaluation: { result: "unjudgeable" as const, reasons: [] } }, { slept: true },
      { presence: running({ pid: 201, startId: "second" }) }]) {
      const broken = createProbationWindow({ startExpected: true });
      broken(at(0));
      broken(at(60, interruption));
      const rest = "presence" in interruption ? interruption : {};
      expect(broken(at(125, rest)).decision).toBe("watch");
      expect(broken(at(245, rest)).decision).toBe("confirmed");
    }
  });

  test("a new listener in the same process starts the window again", () => {
    const step = createProbationWindow({ startExpected: true });
    step(at(0, { currentBootId: "a" }));
    step(at(100, { currentBootId: "b" }));
    expect(step(at(130, { currentBootId: "b" })).decision).toBe("watch");
    expect(step(at(220, { currentBootId: "b" })).decision).toBe("confirmed");
  });

  test("a start gets 120 seconds, a working proxy that breaks gets 30", () => {
    const slow = createProbationWindow({ startExpected: true });
    slow(at(0, { evaluation: bad }));
    expect(slow(at(119, { evaluation: bad })).decision).toBe("watch");
    expect(slow(at(120, { evaluation: bad }))).toMatchObject({ decision: "failed", reasons: ["unhealthy"] });

    const broke = createProbationWindow({ startExpected: true });
    broke(at(0));
    broke(at(10, { evaluation: bad }));
    expect(broke(at(39, { evaluation: bad })).decision).toBe("watch");
    expect(broke(at(40, { evaluation: bad })).decision).toBe("failed");
  });

  test("a machine that sleeps does not run out the time of a proxy that was just failing", () => {
    const step = createProbationWindow({ startExpected: true });
    step(at(0));
    step(at(10, { evaluation: bad }));
    expect(step(at(41, { evaluation: bad, slept: true })).decision).toBe("watch");
  });

  test("time in which the runtime record could not be read counts for nothing", () => {
    const unreadable = { presence: { kind: "unreadable" as const }, evaluation: null };
    const healthy = createProbationWindow({ startExpected: true });
    healthy(at(0));
    healthy(at(5, unreadable));
    expect(healthy(at(125)).decision).toBe("watch");
    expect(healthy(at(245)).decision).toBe("confirmed");

    const failing = createProbationWindow({ startExpected: true });
    failing(at(0));
    failing(at(5, { evaluation: bad }));
    failing(at(10, unreadable));
    expect(failing(at(45, { evaluation: bad })).decision).toBe("watch");
    expect(failing(at(130, { evaluation: bad })).decision).toBe("failed");

    // The proof from before says nothing about who has the PID afterwards.
    const silent = { presence: { ...running(), identityProven: false }, evaluation: bad };
    const proven = createProbationWindow();
    proven(at(0, { ...silent, attested: true }));
    proven(at(5, unreadable));
    proven(at(10, silent));
    expect(proven(at(400, silent)).decision).toBe("watch");
  });

  test("only a start that is under way can be missing", () => {
    const absent = { presence: { kind: "absent" as const }, evaluation: null };
    const started = createProbationWindow({ startExpected: true });
    started(at(0, { ...absent, startUnderWay: "a" }));
    expect(started(at(119, { ...absent, startUnderWay: "a" })).decision).toBe("watch");
    expect(started(at(120, { ...absent, startUnderWay: "a" }))).toMatchObject({ decision: "failed", reasons: ["not_started"] });
    // The updater says that it started one. Nobody saw it, and somebody can have stopped it before the first look.
    const promised = createProbationWindow({ startExpected: true });
    promised(at(0, absent));
    expect(promised(at(599, absent)).decision).toBe("watch");
    expect(promised(at(600, absent))).toMatchObject({ decision: "suspended", reasons: ["not_started"] });

    // Resumed after a power loss with the record of the last boot still there: nobody has started it yet.
    const resumed = createProbationWindow();
    const stale = { presence: { kind: "gone" as const, ...NEW }, evaluation: null, lastExit: { ...NEW, kind: "error" as const, counted: true } };
    resumed(at(0, stale));
    expect(resumed(at(500, stale)).decision).toBe("watch");
    expect(resumed(at(600, stale))).toMatchObject({ decision: "suspended" });
  });

  test("silence counts only from a process known to be the proxy, or while a start is under way", () => {
    const silent = { presence: { ...running(), identityProven: false }, evaluation: bad };
    // A record from another boot or container can be there when nobody started anything.
    const stale = createProbationWindow();
    stale(at(0, silent));
    expect(stale(at(500, silent)).decision).toBe("watch");
    expect(stale(at(900, silent)).decision).toBe("inconclusive");

    // A record that appears was written by a start, but its process can be gone again with a stranger in its place.
    for (const before of [{ kind: "absent" as const }, { kind: "gone" as const, ...OLD }]) {
      const appeared = createProbationWindow();
      appeared(at(0, { presence: before, evaluation: null }));
      appeared(at(5, silent));
      expect(appeared(at(400, silent)).decision).toBe("watch");
    }

    for (const [options, first, change] of [
      [{ startExpected: true }, silent, {}],
      [{}, silent, { attested: true }],
      [{}, silent, { presence: running() }],
    ] as const) {
      const step = createProbationWindow(options);
      step(at(0, first));
      step(at(1, { ...silent, ...change }));
      expect(step(at(121, silent))).toMatchObject({ decision: "failed", reasons: ["unhealthy"] });
    }
  });

  test("a recorded stop ends the process it names, also when its PID already has a new owner", () => {
    const silent = { presence: { ...running({ pid: NEW.pid, startId: null }), identityProven: false }, evaluation: bad };
    for (const kind of ["stop", "signal", "unknown"] as const) for (const startId of [NEW.startId, null]) {
      const stopped = { ...silent, lastExit: { pid: NEW.pid, startId, kind } };
      const proven = createProbationWindow({ startExpected: true });
      proven(at(0, { ...silent, evaluation: healthy, attested: true }));
      proven(at(5, stopped));
      expect(proven(at(35, stopped)).decision).toBe("watch");
      expect(proven(at(400, stopped)).decision).toBe("watch");
      // The next start can have the same PID. It cleared the record, its secret proves it, and it gets the full time.
      const next = { ...silent, evaluation: healthy, attested: true, lastExit: null };
      expect(proven(at(500, next)).decision).toBe("watch");
      expect(proven(at(619, next)).decision).toBe("watch");
      expect(proven(at(620, next)).decision).toBe("confirmed");

      // The answers of that look can be from just before the stop.
      const late = createProbationWindow({ startExpected: true });
      late(at(0, { ...silent, evaluation: healthy, attested: true }));
      late(at(5, { ...stopped, evaluation: healthy, attested: true }));
      late(at(10, stopped));
      expect(late(at(400, stopped)).decision).toBe("watch");

      const before = createProbationWindow({ startExpected: true });
      before(at(0, stopped));
      expect(before(at(400, stopped)).decision).toBe("watch");
    }
  });

  test("a new process that proves itself may have the PID of one that ended, where nobody knows identities", () => {
    const pid = NEW.pid, unknown = { ...running({ pid, startId: null }), identityProven: false };
    for (const [options, dead] of [[{ startExpected: true }, { kind: "gone" as const, pid, startId: null }], [{ startExpected: true, previous: { pid, startId: null } }, unknown]] as const) {
      const silent = { presence: unknown, evaluation: bad };
      const step = createProbationWindow(options);
      step(at(0, { presence: dead, evaluation: bad }));
      step(at(5, { presence: unknown, attested: true }));
      expect(step(at(124, { presence: unknown, attested: true })).decision).toBe("watch");
      expect(step(at(125, { presence: unknown, attested: true })).decision).toBe("confirmed");
      // Without the proof it stays the one that ended, however well it answers.
      const stranger = createProbationWindow(options);
      stranger(at(0, { presence: dead, evaluation: bad }));
      expect(stranger(at(5, { presence: unknown })).decision).toBe("watch");
      expect(stranger(at(120, { presence: unknown })).decision).toBe("watch");
      expect(stranger(at(700, { presence: unknown }))).toMatchObject({ decision: "suspended", reasons: ["old_process"] });
      // From its proof on, it is judged like any other proxy.
      const breaks = createProbationWindow(options);
      breaks(at(0, { presence: dead, evaluation: bad }));
      breaks(at(5, { presence: unknown, attested: true }));
      breaks(at(10, silent));
      expect(breaks(at(40, silent))).toMatchObject({ decision: "failed", reasons: ["unhealthy"] });
    }
    // The old version also has a secret, and a known identity settles it.
    for (const [previous, presence, evaluation] of [[{ pid, startId: null }, unknown, bad], [NEW, running(), healthy]] as const) {
      const old = createProbationWindow({ startExpected: true, previous });
      old(at(0, { presence, evaluation, attested: true }));
      // It serves on, so nobody has tried the new one yet.
      expect(old(at(120, { presence, evaluation, attested: true })).decision).toBe("watch");
      expect(old(at(600, { presence, evaluation, attested: true }))).toMatchObject({ decision: "suspended", reasons: ["old_process"] });
    }
  });

  test("two equal exits are two when the record was cleared in between or has another time", () => {
    const pid = NEW.pid, unknown = { ...running({ pid, startId: null }), identityProven: false };
    for (const times of [[undefined, undefined], ["1", "2"]] as const) {
      const stop = (at: string | undefined) => ({ lastExit: { pid, startId: null, kind: "stop" as const, at } });
      const step = createProbationWindow({ startExpected: true });
      step(at(0, { presence: unknown, attested: true }));
      step(at(5, { presence: { kind: "absent" as const }, evaluation: null, ...stop(times[0]) }));
      // With times, the cleared record between the two need not be seen.
      step(at(10, { presence: unknown, attested: true, ...(times[0] ? stop(times[0]) : { lastExit: null }) }));
      step(at(15, { presence: unknown, evaluation: bad, ...stop(times[1]) }));
      expect(step(at(400, { presence: unknown, evaluation: bad, ...stop(times[1]) })).decision).toBe("watch");
    }
  });

  test("a stopped proxy that goes on answering confirms nothing, and the next start does", () => {
    for (const kind of ["stop", "restart", "signal", "unknown"] as const) {
      const step = createProbationWindow({ startExpected: true }), lastExit = { ...NEW, kind };
      step(at(0, { attested: true }));
      expect(step(at(119, { attested: true, lastExit })).decision).toBe("watch");
      expect(step(at(500, { attested: true, lastExit })).decision).toBe("watch");
      const next = { attested: true, lastExit, presence: running({ pid: NEW.pid, startId: "next" }) };
      expect(step(at(510, next)).decision).toBe("watch");
      expect(step(at(629, next)).decision).toBe("watch");
      expect(step(at(630, next)).decision).toBe("confirmed");
      const drains = createProbationWindow({ startExpected: true });
      drains(at(0, { attested: true }));
      drains(at(5, { attested: true, lastExit }));
      expect(drains(at(900, { attested: true, lastExit })).decision).toBe("inconclusive");
    }
  });

  test("a proxy that is shutting down counts for nothing until another process answers", () => {
    const step = createProbationWindow({ startExpected: true });
    step(at(0, { attested: true }));
    step(at(60, { attested: true, stopping: true }));
    // The listener closes before the process ends, so its silence is part of the shutdown.
    for (const seconds of [65, 130, 400]) expect(step(at(seconds, { evaluation: bad })).decision).toBe("watch");
    expect(step(at(500, { attested: true, stopping: true })).decision).toBe("watch");
    // Its health route still answers and proves the secret, but the self-check that says "stopping" does not.
    expect(step(at(505, { attested: true, evaluation: bad })).decision).toBe("watch");
    const crash = { presence: { kind: "gone", ...NEW }, evaluation: null, startFailures: 2, lastExit: { ...NEW, kind: "error", at: "crash" } };
    const crashed = createProbationWindow({ startExpected: true });
    crashed(at(0, { attested: true, stopping: true }));
    crashed(at(5, { attested: true, evaluation: bad }));
    expect(crashed(at(10, crash))).toMatchObject({ decision: "watch", countExit: false, excuseExit: true });
    // A system without start identities can give the next process the same PID. Its boot ID differs.
    const bare = { attested: true, presence: { ...running({ pid: NEW.pid, startId: null }), identityProven: false } };
    const reused = createProbationWindow({ startExpected: true });
    reused(at(0, { ...bare, stopping: true, currentBootId: "one" }));
    expect(reused(at(5, { ...bare, currentBootId: "two" })).decision).toBe("watch");
    expect(reused(at(125, { ...bare, currentBootId: "two" })).decision).toBe("confirmed");
    const next = { attested: true, presence: running({ pid: 201, startId: "next" }) };
    expect(step(at(510, next)).decision).toBe("watch");
    expect(step(at(630, next)).decision).toBe("confirmed");
  });

  test("an exit counts only with the launcher's word for it", () => {
    const gone = (kind: "absent" | "gone") => ({ presence: kind === "gone" ? { kind, ...NEW } : { kind }, evaluation: null });
    for (const traces of [gone("absent"), gone("gone")]) for (const kind of [undefined, "stop", "signal", "unknown"] as const) {
      const step = createProbationWindow({ startExpected: true });
      step(at(0));
      const exit = kind ? { lastExit: { ...NEW, kind } } : {};
      expect(step(at(5, { ...traces, ...exit }))).toMatchObject({ decision: "watch", countExit: false });
      expect(step(at(400, { ...traces, ...exit })).decision).toBe("watch");
      expect(step(at(606, { ...traces, ...exit })).decision).toBe("suspended");
    }
    const crashed = createProbationWindow({ startExpected: true });
    crashed(at(0));
    expect(crashed(at(5, gone("gone")))).toMatchObject({ decision: "watch", countExit: false });
    const error = { ...gone("gone"), lastExit: { ...NEW, kind: "error" as const } };
    expect(crashed(at(6, error))).toMatchObject({ decision: "watch", countExit: true });
    expect(crashed(at(7, error)).countExit).toBe(false);
    expect(crashed(at(126, { ...error, startFailures: 1 }))).toMatchObject({ decision: "failed", reasons: ["not_started"] });
  });

  test("the third failed start fails the attempt, and a process that works now is still heard", () => {
    const exit = (pid: number) => ({ pid, startId: "s" + pid, kind: "error" as const });
    const step = createProbationWindow({ startExpected: true });
    const absent = { presence: { kind: "absent" as const }, evaluation: null };
    expect(step(at(0, { ...absent, lastExit: exit(1) }))).toMatchObject({ countExit: true, decision: "watch" });
    expect(step(at(5, { ...absent, lastExit: exit(2), startFailures: 1 }))).toMatchObject({ countExit: true, decision: "watch" });
    expect(step(at(9, { lastExit: exit(3), startFailures: 2 }))).toMatchObject({ countExit: true, decision: "watch" });
    // It ended after that error and nobody said why, so the error no longer decides.
    expect(step(at(10, { ...absent, lastExit: exit(3), startFailures: 3 })).decision).toBe("watch");

    const crashed = createProbationWindow({ startExpected: true });
    expect(crashed(at(0, { ...absent, lastExit: exit(3), startFailures: 2, slept: true })).decision).toBe("watch");
    expect(crashed(at(1, { ...absent, lastExit: exit(3), startFailures: 3 }))).toMatchObject({ decision: "failed", reasons: ["start_failures"] });
  });

  test("crashes of processes that nobody saw count like the others", () => {
    const step = createProbationWindow({ startExpected: true }), absent = { presence: { kind: "absent" as const }, evaluation: null };
    const exit = (pid: number) => ({ pid, startId: "s" + pid, kind: "error" as const });
    step(at(0));
    // The service starts it again at once, and each time it is gone before the next look.
    expect(step(at(5, { ...absent, lastExit: { ...NEW, kind: "error" } }))).toMatchObject({ countExit: true, decision: "watch" });
    expect(step(at(10, { ...absent, lastExit: exit(502), startFailures: 1 }))).toMatchObject({ countExit: true, decision: "watch" });
    expect(step(at(15, { ...absent, lastExit: exit(503), startFailures: 2 }))).toMatchObject({ countExit: true, decision: "failed", reasons: ["start_failures"] });
  });

  test("the third error decides also when it is recorded while its PID is still seen", () => {
    const step = createProbationWindow({ startExpected: true }), absent = { presence: { kind: "absent" as const }, evaluation: null };
    step(at(0, { presence: running({ pid: 501, startId: "a" }), startFailures: 2 }));
    step(at(5, { ...absent, startFailures: 2 }));
    step(at(10, { startFailures: 2 }));
    const error = { lastExit: { ...NEW, kind: "error" as const } };
    expect(step(at(15, { ...error, startFailures: 2 }))).toMatchObject({ decision: "watch", countExit: true });
    expect(step(at(16, { ...absent, ...error, startFailures: 3 }))).toMatchObject({ decision: "failed", reasons: ["start_failures"] });
  });

  test("after a recorded error, a process with that PID that never works fails like any other start", () => {
    const presence = { ...running({ pid: NEW.pid, startId: null }), identityProven: false };
    for (const [kind, decision] of [["error", "failed"], ["stop", "watch"]] as const) {
      const step = createProbationWindow({ startExpected: true });
      const after = { presence, attested: true, evaluation: bad, lastExit: { pid: NEW.pid, startId: null, kind } };
      step(at(0, { presence, attested: true }));
      // Healthy answers from just before the exit do not make the next process one that had worked.
      step(at(5, { ...after, evaluation: healthy }));
      step(at(10, after));
      expect(step(at(100, after)).decision).toBe("watch");
      expect(step(at(130, after)).decision).toBe(decision);
    }
  });

  test("15 awake minutes without a verdict end it", () => {
    const step = createProbationWindow({ startExpected: true });
    const unproven = { evaluation: { result: "unjudgeable" as const, reasons: ["state_unproven:auth"] } };
    step(at(0, unproven));
    expect(step(at(899, unproven)).decision).toBe("watch");
    expect(step(at(900, unproven))).toMatchObject({ decision: "inconclusive", reasons: ["state_unproven:auth"] });

    // A version that works by then still gets its 120 seconds, and not one more chance after that.
    const unreadable = { presence: { kind: "unreadable" as const }, evaluation: null };
    for (const [later, decision] of [[{}, "confirmed"], [{ evaluation: bad }, "inconclusive"]] as const) {
      const late = createProbationWindow({ startExpected: true });
      late(at(0, unreadable));
      late(at(899, unreadable));
      expect(late(at(900)).decision).toBe("watch");
      expect(late(at(1020, later)).decision).toBe(decision);
    }
    const blind = createProbationWindow({ startExpected: true });
    blind(at(0, unreadable));
    expect(blind(at(900, unreadable)).decision).toBe("inconclusive");
  });
});

test("a request has to name the home, the installation and the attempt exactly", () => {
  const abs = process.platform === "win32" ? "C:\\ocx" : "/ocx";
  const good = { schema: 1, attempt: "11111111-2222-4333-8444-555555555555", home: abs, installRoot: abs, scopeRoot: abs };
  expect(parseProbationRequest(good)).toMatchObject(good);
  for (const broken of [null, { ...good, schema: 2 }, { ...good, home: "relative" }, { ...good, installRoot: abs + "/../x" }, { ...good, attempt: "../../x" }]) expect(() => parseProbationRequest(broken)).toThrow();
});
