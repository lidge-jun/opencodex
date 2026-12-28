// Part A of the checked Windows stop (#7771, 030 "Steps" and "Time budget"). Hermetic:
// every probe, command, watch and terminate is injected; nothing reaches the machine.
import { describe, expect, test } from "bun:test";

import type { WinswStatus } from "../../src/lib/winsw";
import { windowsCheckedStopLiveDeps, type WindowsStopCommandRunner } from "../../src/service/windows-checked-stop-live";
import { windowsLauncherVbsPath } from "../../src/service/state";
import { buildWindowsTaskXml } from "../../src/service/windows-taskxml";
import { describeWindowsPartA } from "../../src/service/windows-service-stop";
import {
  guardedStopWindowsServiceChecked,
  stopWindowsServiceChecked,
  WindowsCheckedStopRefusedError,
  type WindowsCheckedStopDeps,
  type WindowsWinswScmState,
} from "../../src/service/windows-checked-stop";
import type { WindowsProcessWatch, WindowsTerminateResult } from "../../src/service/windows-process-native";
import { parseWindowsProcessSnapshot, WindowsSnapshotReadError, type WindowsStopProcessEntry } from "../../src/service/windows-process-evidence";
import {
  DEFAULT_WINSW_STOP_TIMEOUT_MS,
  WINDOWS_STOP_CAPS,
  windowsPartBWindowMs,
  windowsStopWorstCase,
} from "../../src/service/windows-stop-budget";
import {
  CMD, PATHS, SCHEDULE_PID, entry, launcher, loop, scheduleHost, supervisedTree, virtualClock,
} from "../helpers/windows-checked-stop-fixtures";

const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

interface Harness {
  deps: WindowsCheckedStopDeps;
  calls: string[];
  alive: Set<number>;
  clock: ReturnType<typeof virtualClock>;
}

function harness(overrides: Partial<WindowsCheckedStopDeps> = {}, snapshot: WindowsStopProcessEntry[] = supervisedTree()): Harness {
  const calls: string[] = [];
  const alive = new Set(snapshot.map(process => process.pid));
  const clock = virtualClock(1_000);
  const watch = (pid: number): WindowsProcessWatch => alive.has(pid)
    ? { status: "open", exited: () => !alive.has(pid), close: () => calls.push("close:" + pid) }
    : { status: "gone" };
  const deps: WindowsCheckedStopDeps = {
    clock: clock.clock,
    canonicalPaths: PATHS,
    childPid: 42,
    selfPid: 1,
    probeScheduler: () => { calls.push("probe-scheduler"); return { status: "present" }; },
    probeWinsw: () => { calls.push("probe-winsw"); return "nonexistent"; },
    enumerate: () => { calls.push("enumerate"); return snapshot; },
    scheduleServicePid: () => SCHEDULE_PID,
    endTask: () => { calls.push("end"); return "ended"; },
    taskState: () => "not-running",
    winswStop: () => { calls.push("winsw-stop"); return "sent"; },
    winswState: () => "stopped",
    proxyAlive: () => false,
    openWatch: pid => watch(pid),
    terminate: (pid): WindowsTerminateResult => {
      calls.push("terminate:" + pid);
      alive.delete(pid);
      return { status: "terminated" };
    },
    ...overrides,
  };
  return { deps, calls, alive, clock };
}

const mutations = (calls: string[]) => calls.filter(call => call === "end" || call === "winsw-stop" || call.startsWith("terminate:"));

describe("checked Windows stop, part A", () => {
  const userSid = "S-1-5-21-100-200-300-1001";
  const created = "2026-11-12T01:02:03.1234567Z";
  test.each([
    ["skipped", null],
    ["failed", { Sid: userSid, ReturnValue: 2, CreationDate: created }],
    ["malformed", { Sid: "DOMAIN\\user", ReturnValue: 0, CreationDate: created }],
    ["SYSTEM", { Sid: "S-1-5-18", ReturnValue: 0, CreationDate: created }],
    ["virtual service", { Sid: "S-1-5-80-1-2-3-4-5", ReturnValue: 0, CreationDate: created }],
  ])("refuses a same-lineage wrapper with %s owner evidence", async (_kind, owner) => {
    const [candidate] = parseWindowsProcessSnapshot(JSON.stringify({
      ProcessId: 30, ParentProcessId: 900, Name: "cmd.exe", CommandLine: `cmd.exe /c "${CMD}"`,
      CreationDate: created, CurrentUserSid: userSid, Owner: owner,
    }))!;
    const h = harness({ childPid: null }, [scheduleHost, candidate!]);
    const result = await stopWindowsServiceChecked(h.deps);
    expect(mutations(h.calls)).toEqual([]);
    expect(result).toMatchObject({ outcome: "unknown", reason: "evidence-unreadable", changed: false });
    expect(describeWindowsPartA(result)).toContain("same-account ownership");
    expect(describeWindowsPartA(result)).toContain("Task Manager");
  });

  test("a foreign run-as principal refuses the task stop even when the action and triggers match", async () => {
    const xml = buildWindowsTaskXml(undefined, windowsLauncherVbsPath(), undefined, userSid)
      .replace('<Principal id="Author">', '<Principal id="Author"><UserId>S-1-5-21-100-200-300-1002</UserId>');
    const proof = Buffer.from(JSON.stringify({ xml, sid: userSid }), "utf8").toString("base64");
    const commands: string[] = [];
    const run: WindowsStopCommandRunner = async (program, args, _timeout, authorizeProof) => {
      commands.push(program + " " + args[0]);
      expect(await authorizeProof?.(proof)).toBe(false);
      return { status: 0, stdout: "unverified-registration", stderr: "", timedOut: false };
    };
    const { endTask } = windowsCheckedStopLiveDeps({ run });
    const h = harness({ endTask }, []);
    const result = await stopWindowsServiceChecked(h.deps);
    expect(commands).toEqual(["powershell -NoProfile"]);
    expect(result).toMatchObject({ outcome: "unknown", reason: "evidence-unreadable", changed: false });
    expect(describeWindowsPartA(result)).toContain("run-as account");
    expect(describeWindowsPartA(result)).toContain("Task Scheduler");
  });

  test("a verified idle task with no wrappers needs no mutation", async () => {
    const h = harness({ endTask: () => "not-running" }, []);
    const result = await stopWindowsServiceChecked(h.deps);
    expect(result).toMatchObject({ outcome: "stopped", changed: false });
  });

  test("the Scheduler install passes its unused bind time to the live idle-task proof", async () => {
    const xml = buildWindowsTaskXml(undefined, windowsLauncherVbsPath(), undefined, userSid)
      .replace('<Principal id="Author">', '<Principal id="Author"><UserId>' + userSid + '</UserId>');
    const proof = Buffer.from(JSON.stringify({ xml, sid: userSid, count: 0, engines: [] })).toString("base64");
    const h = harness({}, []);
    h.deps.enumerate = () => { h.clock.advance(400); return []; };
    h.deps.endTask = windowsCheckedStopLiveDeps({
      taskEngineIdentity: () => null,
      run: async (_program, _args, timeoutMs, authorizeProof) => {
        expect(timeoutMs).toBe(10_000);
        h.clock.advance(2_928);
        expect(await authorizeProof?.(proof)).toBe(true);
        return { status: 0, stdout: "not-running", stderr: "", timedOut: false };
      },
    }).endTask;
    const result = await stopWindowsServiceChecked(h.deps, {
      admission: { deadlineAt: h.clock.now + 60_000, budget: { orphanDiscovery: true }, schedulerInstall: true },
    });
    expect(result).toMatchObject({ outcome: "stopped", changed: false });
  });

  test.each([
    { install: true, bindMs: 4_400, reused: false, capMs: 9_100, outcome: "stopped" },
    { install: true, bindMs: 7_000, reused: false, capMs: 6_500, outcome: "stopped" },
    { install: true, bindMs: 0, reused: true, capMs: 2_000, outcome: "unknown" },
    { install: false, bindMs: 400, reused: false, capMs: 2_000, outcome: "unknown" },
  ])("cold Scheduler proof: install=$install bind=$bindMs reused=$reused", async ({ install, bindMs, reused, capMs, outcome }) => {
    const h = harness({}, []);
    h.deps.enumerate = () => { h.clock.advance(bindMs); return []; };
    let observedCap = 0;
    h.deps.endTask = timeoutMs => {
      observedCap = timeoutMs;
      h.clock.advance(2_928);
      return "not-running";
    };
    const result = await stopWindowsServiceChecked(h.deps, {
      admission: { deadlineAt: h.clock.now + 60_000, budget: { orphanDiscovery: true }, schedulerInstall: install },
      ...(reused ? { bindSnapshot: [] } : {}),
    });
    expect(observedCap).toBe(capMs);
    expect(result.outcome).toBe(outcome);
  });

  test("pre-command authorization consumes the unused install bind time", async () => {
    const h = harness({}, []);
    h.deps.enumerate = () => { h.clock.advance(3_000); return []; };
    let observedCap = 0;
    h.deps.endTask = timeoutMs => { observedCap = timeoutMs; return "denied"; };
    const result = await stopWindowsServiceChecked(h.deps, {
      admission: { deadlineAt: h.clock.now + 60_000, budget: { orphanDiscovery: true }, schedulerInstall: true },
      authorize: () => { h.clock.advance(1_500); },
    });
    expect(observedCap).toBe(7_500);
    expect(result.outcome).toBe("denied");
  });

  test("the cold install cannot spend the termination window while a bound target remains", async () => {
    const h = harness();
    h.deps.enumerate = cap => { expect(cap).toBe(8_500); h.clock.advance(8_000); return supervisedTree(); };
    h.deps.endTask = cap => { expect(cap).toBe(2_500); h.clock.advance(2_501); return "ended"; };
    const result = await stopWindowsServiceChecked(h.deps, {
      admission: { deadlineAt: h.clock.now + 60_000, budget: { orphanDiscovery: true }, schedulerInstall: true },
    });
    expect(result.detail).toContain("timed out (2500 ms budget)");
    expect(h.calls.some(call => call.startsWith("terminate:"))).toBe(false);
  });

  test.each([
    { preUpdate: true, deadlineMs: 60_000, reads: [7_500], ends: [3_000], outcome: "stopped" },
    { preUpdate: true, deadlineMs: 75_000, reads: [10_000], ends: [10_000], outcome: "stopped" },
    { preUpdate: true, deadlineMs: 57_500, reads: [5_000], outcome: "unknown" },
    { preUpdate: true, deadlineMs: 57_499, reads: [], outcome: "unverified-budget" },
    { preUpdate: false, deadlineMs: 60_000, reads: [5_000], outcome: "unknown" },
  ])("first Scheduler snapshot: preUpdate=$preUpdate deadline=$deadlineMs", async ({ preUpdate, deadlineMs, reads, ends = [], outcome }) => {
    const h = harness({}, []);
    const readCaps: number[] = [];
    const endCaps: number[] = [];
    // The Schedule PID lookup spends 1 s before admission. The inherited endpoint still needs its 3 s probe.
    h.deps.scheduleServicePid = () => { h.clock.advance(1_000); return SCHEDULE_PID; };
    h.deps.enumerate = cap => { readCaps.push(cap); h.clock.advance(6_500); return []; };
    h.deps.endTask = cap => { endCaps.push(cap); return "not-running"; };
    const result = await stopWindowsServiceChecked(h.deps, {
      admission: { deadlineAt: h.clock.now + deadlineMs, budget: { orphanDiscovery: false, inheritedReceipts: 1 }, preUpdate },
    });
    expect(result).toMatchObject({ outcome, changed: false });
    expect(readCaps).toEqual(reads);
    expect(endCaps).toEqual(ends);
  });

  test("scheduler restart gives a slow snapshot spare deadline without spending later reserves", async () => {
    const h = harness({}, []);
    const caps: number[] = [];
    h.deps.enumerate = cap => { caps.push(cap); h.clock.advance(6_500); return []; };
    const result = await stopWindowsServiceChecked(h.deps, {
      admission: { deadlineAt: h.clock.now + 60_000, budget: { orphanDiscovery: false, partB: false }, schedulerRestart: true },
    });
    expect(result.outcome).toBe("stopped");
    expect(caps).toEqual([10_000]);
  });

  test("scheduler restart leaves later reserves intact when the snapshot runs out of time", async () => {
    const h = harness({}, []);
    const budget = { orphanDiscovery: false, partB: false };
    const minimum = windowsStopWorstCase({ ...budget, managers: { scheduler: true, winsw: false, stray: false }, enumerationReused: false }).totalMs;
    const caps: number[] = [];
    h.deps.enumerate = cap => { caps.push(cap); h.clock.advance(5_001); return []; };
    const result = await stopWindowsServiceChecked(h.deps, {
      admission: { deadlineAt: h.clock.now + minimum, budget, schedulerRestart: true },
    });
    expect(result.outcome).toBe("unknown");
    expect(caps).toEqual([5_000]);
    expect(mutations(h.calls)).toEqual([]);
  });

  // #9270: inside an update, one completed read without a usable list is read again while a whole
  // enumeration cap still fits before the reserved time; the stop binds to the second read alone.
  test.each([
    { name: "null then a list", first: "null", second: "list", preUpdate: true, deadlineMs: 75_000, reads: 2, outcome: "stopped" },
    { name: "unreadable then a list", first: "error", second: "list", preUpdate: true, deadlineMs: 75_000, reads: 2, outcome: "stopped" },
    { name: "null twice", first: "null", second: "null", preUpdate: true, deadlineMs: 75_000, reads: 2, outcome: "unknown" },
    { name: "null then a timeout", first: "null", second: "timeout", preUpdate: true, deadlineMs: 75_000, reads: 2, outcome: "unknown" },
    { name: "null then a denial", first: "null", second: "denied", preUpdate: true, deadlineMs: 75_000, reads: 2, outcome: "denied" },
    { name: "a timeout is not retried", first: "timeout", second: "list", preUpdate: true, deadlineMs: 75_000, reads: 1, outcome: "unknown" },
    { name: "a denial is not retried", first: "denied", second: "list", preUpdate: true, deadlineMs: 75_000, reads: 1, outcome: "denied" },
    { name: "one millisecond short of a whole second cap", first: "null", second: "list", preUpdate: true, deadlineMs: 54_499, reads: 1, outcome: "unknown" },
    { name: "exactly a whole second cap fits", first: "null", second: "list", preUpdate: true, deadlineMs: 54_500, reads: 2, outcome: "stopped" },
    { name: "an interactive stop is not retried", first: "null", second: "list", preUpdate: false, deadlineMs: 75_000, reads: 1, outcome: "unknown" },
  ] as const)("pre-update bind read retry: $name", async ({ first, second, preUpdate, deadlineMs, reads, outcome }) => {
    const h = harness({}, []);
    const caps: number[] = [];
    const answer = (kind: string) => {
      if (kind === "error") throw new Error("unreadable");
      if (kind === "timeout") throw new WindowsSnapshotReadError("timeout");
      if (kind === "denied") throw new WindowsSnapshotReadError("denied");
      return kind === "null" ? null : [];
    };
    h.deps.enumerate = cap => { caps.push(cap); h.clock.advance(1_000); return answer(caps.length === 1 ? first : second) as WindowsStopProcessEntry[]; };
    const result = await stopWindowsServiceChecked(h.deps, {
      admission: { deadlineAt: h.clock.now + deadlineMs, budget: { orphanDiscovery: false }, preUpdate },
    });
    expect(result).toMatchObject({ outcome, changed: outcome === "stopped" });
    expect(caps).toHaveLength(reads);
    expect(caps.every(cap => cap >= 5_000)).toBe(true);
    if (outcome !== "stopped") expect(mutations(h.calls)).toEqual([]);
  });

  test("pre-update reread samples one whole cap before the clock can move it below 5 s", async () => {
    const h = harness({}, []);
    const caps: number[] = [];
    const baseNow = h.clock.clock.now;
    let advanceOnRead = false;
    h.deps.clock = {
      now: () => { if (advanceOnRead) h.clock.advance(0.6); return baseNow(); },
      sleep: h.clock.clock.sleep,
    };
    h.deps.enumerate = cap => {
      caps.push(cap);
      if (caps.length === 1) { advanceOnRead = true; return null; }
      return [];
    };
    const required = windowsStopWorstCase({
      managers: { scheduler: true, winsw: false, stray: false }, enumerationReused: false, orphanDiscovery: false, inheritedReceipts: 0,
    }).totalMs;
    const result = await stopWindowsServiceChecked(h.deps, {
      // bindDeadline leaves 5001.5 ms at the start, so the guard samples 5000 ms and a
      // second clock read at the dispatch would floor to 4999 ms.
      admission: { deadlineAt: h.clock.now + required + 1.5, budget: { orphanDiscovery: false }, preUpdate: true },
    });
    expect(result).toMatchObject({ outcome: "stopped", changed: true });
    expect(caps).toHaveLength(2);
    expect(caps[0]).toBeGreaterThanOrEqual(5_000);
    expect(caps[1]).toBeGreaterThanOrEqual(5_000);
  });

  test("pre-update reread binds the second snapshot alone", async () => {
    let reads = 0;
    const h = harness({}, supervisedTree());
    h.deps.enumerate = () => {
      reads++;
      if (reads === 1) throw new Error("owner enrichment interrupted");
      return supervisedTree();
    };
    const result = await stopWindowsServiceChecked(h.deps, {
      admission: { deadlineAt: h.clock.now + 75_000, budget: { orphanDiscovery: false }, preUpdate: true },
    });
    expect(reads).toBe(2);
    expect(result).toMatchObject({ outcome: "stopped" });
    expect(result.bound.map(wrapper => wrapper.pid)).toEqual([30, 20]);
    expect(result.terminated).toEqual([30, 20]);
  });

  test.each([
    { deadlineMs: 60_499, admitted: false },
    { deadlineMs: 60_500, admitted: true },
  ])("two inherited receipts admission is exact at $deadlineMs ms", async ({ deadlineMs, admitted }) => {
    const h = harness({}, []);
    const required = windowsStopWorstCase({
      managers: { scheduler: true, winsw: false, stray: false },
      enumerationReused: false, orphanDiscovery: false, inheritedReceipts: 2,
    });
    expect(required.totalMs).toBe(59_500);
    h.deps.scheduleServicePid = () => { h.clock.advance(1_000); return SCHEDULE_PID; };
    const readCaps: number[] = [];
    h.deps.enumerate = cap => { readCaps.push(cap); return []; };
    const result = await stopWindowsServiceChecked(h.deps, {
      admission: { deadlineAt: h.clock.now + deadlineMs, budget: { orphanDiscovery: false, inheritedReceipts: 2 }, preUpdate: true },
    });
    if (!admitted) {
      expect(result).toMatchObject({ outcome: "unverified-budget", reason: "unverified-budget", changed: false });
      expect(result.budget).toEqual({ requiredMs: 59_500, remainingMs: 59_499 });
      expect(readCaps).toEqual([]);
      expect(mutations(h.calls)).toEqual([]);
      expect(h.calls).not.toContain("end");
    } else {
      expect(result).toMatchObject({ outcome: "stopped" });
      expect(result.budget).toEqual({ requiredMs: 59_500, remainingMs: 59_500 });
      expect(readCaps).toEqual([5_000]);
    }
  });

  test("a 500-entry cold pre-update snapshot beyond 5 s fits the 10 s ceiling and later reserves", async () => {
    const tree = [
      ...supervisedTree(),
      ...Array.from({ length: 496 }, (_, index) =>
        entry(2_000 + index, 4, "svchost.exe", "C:\\Windows\\System32\\svchost.exe -k netsvcs", 1_000)),
    ];
    expect(tree).toHaveLength(500);
    const h = harness({}, tree);
    const readCaps: number[] = [];
    const endCaps: number[] = [];
    const budget = { orphanDiscovery: false, inheritedReceipts: 2 };
    const required = windowsStopWorstCase({
      managers: { scheduler: true, winsw: false, stray: false },
      enumerationReused: false, ...budget,
    });
    const laterReservesMs = required.totalMs - WINDOWS_STOP_CAPS.enumeration;
    // The Schedule PID lookup spends 1 s before admission. The snapshot, including slow
    // owner enrichment over 500 entries, spends 6.2 s: beyond the historic 5 s cap, under
    // the current 10 s coldEvidenceCeiling.
    h.deps.scheduleServicePid = () => { h.clock.advance(1_000); return SCHEDULE_PID; };
    h.deps.enumerate = cap => { readCaps.push(cap); h.clock.advance(6_200); return tree; };
    h.deps.endTask = cap => { endCaps.push(cap); return "ended"; };
    const deadlineAt = h.clock.now + 75_000;
    const result = await stopWindowsServiceChecked(h.deps, {
      admission: { deadlineAt, budget, preUpdate: true },
    });
    expect(result).toMatchObject({ outcome: "stopped" });
    expect(result.budget).toEqual({ requiredMs: required.totalMs, remainingMs: 74_000 });
    expect(readCaps).toEqual([WINDOWS_STOP_CAPS.coldEvidenceCeiling]);
    expect(endCaps).toEqual([10_000]);
    expect(result.terminated).toEqual([30, 20]);
    const remainingBeforeDeadline = deadlineAt - h.clock.now;
    expect(remainingBeforeDeadline).toBeGreaterThanOrEqual(laterReservesMs);
    expect(remainingBeforeDeadline - laterReservesMs).toBe(13_300);
  });

  // #10165: on a busy PC, starting PowerShell alone took up to 5 s of the 2 s cap.
  test.each([
    { name: "an update waits for a slow PowerShell", preUpdate: true, reused: false, deadlineMs: 75_000, cap: 10_000, outcome: "stopped" },
    { name: "a stop without an update keeps the usual cap", preUpdate: false, reused: false, deadlineMs: 75_000, cap: 2_000, outcome: "unknown" },
    { name: "a reused process list keeps the usual cap", preUpdate: true, reused: true, deadlineMs: 75_000, cap: 2_000, outcome: "unknown" },
    { name: "without spare time the usual cap stays", preUpdate: true, reused: false, deadlineMs: 53_500, cap: 2_000, outcome: "unknown" },
  ])("ending the task: $name", async ({ preUpdate, reused, deadlineMs, cap, outcome }) => {
    const h = harness();
    const caps: number[] = [];
    h.deps.enumerate = () => { h.clock.advance(5_000); return supervisedTree(); };
    h.deps.endTask = timeoutMs => { caps.push(timeoutMs); h.clock.advance(7_250); return "ended"; };
    const result = await stopWindowsServiceChecked(h.deps, {
      admission: { deadlineAt: h.clock.now + deadlineMs, budget: { orphanDiscovery: false }, preUpdate },
      ...(reused ? { bindSnapshot: supervisedTree() } : {}),
    });
    expect(caps).toEqual([cap]);
    expect(result.outcome).toBe(outcome);
    if (outcome === "unknown") expect(result.detail).toContain("the task end command timed out (2000 ms budget)");
  });

  // No caller sets both flags. The install limit wins, including the unused termination window.
  test("an install flag set with the update flag keeps the install task-end limit", async () => {
    const h = harness({}, []);
    h.deps.enumerate = () => { h.clock.advance(4_400); return []; };
    let observedCap = 0;
    h.deps.endTask = timeoutMs => {
      observedCap = timeoutMs;
      h.clock.advance(2_928);
      return "not-running";
    };
    const result = await stopWindowsServiceChecked(h.deps, {
      admission: {
        deadlineAt: h.clock.now + 60_000,
        budget: { orphanDiscovery: true },
        schedulerInstall: true,
        preUpdate: true,
      },
    });
    expect(observedCap).toBe(9_100);
    expect(result.outcome).toBe("stopped");
  });

  test("ending the task keeps its usual cap when binding used more than its share", async () => {
    const h = harness();
    const caps: number[] = [];
    // The watches on the bound wrappers have no cap of their own.
    const openWatch = h.deps.openWatch;
    h.deps.openWatch = (pid, startTime) => { h.clock.advance(20_000); return openWatch(pid, startTime); };
    h.deps.endTask = timeoutMs => { caps.push(timeoutMs); return "ended"; };
    await stopWindowsServiceChecked(h.deps, {
      admission: { deadlineAt: h.clock.now + 75_000, budget: { orphanDiscovery: false }, preUpdate: true },
    });
    expect(caps).toEqual([2_000]);
  });

  test("a task end that hangs in an update refuses inside the same total deadline and terminates nothing", async () => {
    const budget = { orphanDiscovery: false, inheritedReceipts: 1 };
    const required = windowsStopWorstCase({ managers: { scheduler: true, winsw: false, stray: false }, enumerationReused: false, ...budget });
    const later = required.totalMs - WINDOWS_STOP_CAPS.enumeration - WINDOWS_STOP_CAPS.taskEnd;
    for (const spareMs of [0, 1_000, 6_000, 60_000]) {
      const h = harness();
      const caps: number[] = [];
      h.deps.enumerate = timeoutMs => { h.clock.advance(timeoutMs - 1); return supervisedTree(); };
      h.deps.endTask = timeoutMs => { caps.push(timeoutMs); h.clock.advance(timeoutMs); return "timed-out"; };
      const deadlineAt = h.clock.now + required.totalMs + spareMs;
      const result = await stopWindowsServiceChecked(h.deps, { admission: { deadlineAt, budget, preUpdate: true } });
      expect(result).toMatchObject({ outcome: "unknown", reason: "evidence-unreadable" });
      expect(result.detail).toContain("the task end command timed out");
      expect(caps).toHaveLength(1);
      expect(caps[0]).toBeGreaterThanOrEqual(2_000);
      expect(caps[0]).toBeLessThanOrEqual(10_000);
      expect(mutations(h.calls)).toEqual([]);
      // Whatever both reads took, every later step still has its reserved time.
      expect(deadlineAt - h.clock.now).toBeGreaterThanOrEqual(later);
    }
  });

  test.each([
    { scheduler: "absent", winsw: "nonexistent", reused: false, reads: [5_000] },
    { scheduler: "absent", winsw: "started", reused: false, reads: [5_000] },
    { scheduler: "present", winsw: "nonexistent", reused: true, reads: [] },
  ] as const)("pre-update snapshot selection: scheduler=$scheduler winsw=$winsw reused=$reused", async ({ scheduler, winsw, reused, reads }) => {
    const readCaps: number[] = [];
    const h = harness({
      probeScheduler: () => ({ status: scheduler }),
      probeWinsw: () => winsw,
      enumerate: cap => { readCaps.push(cap); return []; },
    }, []);
    await stopWindowsServiceChecked(h.deps, {
      admission: { deadlineAt: h.clock.now + 90_000, budget: { orphanDiscovery: false }, preUpdate: true },
      ...(reused ? { bindSnapshot: [] } : {}),
    });
    expect(readCaps).toEqual([...reads]);
  });

  test("pre-update process-list access denial is final before any mutation", async () => {
    const readCaps: number[] = [];
    const h = harness({ enumerate: cap => { readCaps.push(cap); throw new WindowsSnapshotReadError("denied"); } });
    const result = await stopWindowsServiceChecked(h.deps, {
      admission: { deadlineAt: h.clock.now + 90_000, budget: { orphanDiscovery: false }, preUpdate: true },
    });
    expect(result).toMatchObject({ outcome: "denied", reason: "access-denied", changed: false });
    expect(readCaps).toEqual([10_000]);
    expect(mutations(h.calls)).toEqual([]);
  });

  test.each([
    [new WindowsSnapshotReadError("denied"), "denied", "denied access"],
    [new WindowsSnapshotReadError("timeout"), "unknown", "timed out"],
    [new Error("unreadable"), "unknown", "could not be read"],
  ] as const)("preserves the process table error %s before any stop", async (failure, outcome, detail) => {
    const h = harness({ enumerate: () => { throw failure; } });
    const result = await stopWindowsServiceChecked(h.deps);
    expect(result.outcome).toBe(outcome);
    expect(result.detail).toContain(detail);
    expect(mutations(h.calls)).toEqual([]);
  });

  test("a task helper exception within its cap is a command failure", async () => {
    const h = harness({ endTask: () => { throw new Error("spawn"); } });
    expect((await stopWindowsServiceChecked(h.deps)).detail).toBe("the task end command failed");
  });

  test.each([false, true])("another user's path-only wrapper cannot veto the stop (registered=%s)", async registered => {
    const created = "2026-11-12T01:02:03.1234567Z";
    const foreign = parseWindowsProcessSnapshot(JSON.stringify({
      ProcessId: 60, ParentProcessId: 500, Name: "cmd.exe", CommandLine: `cmd.exe /d /k rem "${CMD}"`,
      CreationDate: created, CurrentUserSid: "S-1-5-21-100-200-300-1001",
      Owner: { Sid: "S-1-5-21-100-200-300-1002", ReturnValue: 0, CreationDate: created },
    }))!;
    const shell = entry(500, 4, "explorer.exe", "explorer.exe", 2_000);
    const h = harness({
      childPid: registered ? 42 : null,
      probeScheduler: () => ({ status: registered ? "present" : "absent" }),
    }, [...(registered ? supervisedTree() : []), shell, ...foreign]);
    const result = await stopWindowsServiceChecked(h.deps);
    expect(result).toMatchObject({ outcome: registered ? "stopped" : "absent", reason: null, unbound: [] });
    expect(mutations(h.calls)).toEqual(registered ? ["end", "terminate:30", "terminate:20"] : []);
    expect(h.alive.has(60)).toBe(true);
    expect(h.calls).not.toContain("close:60");
  });

  test("/end leaves the loop alive: the wrappers are terminated deepest first and the child is left alone", async () => {
    const h = harness();
    const result = await stopWindowsServiceChecked(h.deps);
    expect(result.outcome).toBe("stopped");
    expect(result.reason).toBeNull();
    expect(mutations(h.calls)).toEqual(["end", "terminate:30", "terminate:20"]);
    expect(h.calls).not.toContain("terminate:42");
    expect(h.alive.has(42)).toBe(true);
    expect(result.bound.map(wrapper => [wrapper.pid, wrapper.startTime])).toEqual([[30, 5_100], [20, 5_000]]);
    expect(result.terminated).toEqual([30, 20]);
    expect(result.changed).toBe(true);
    // Every bind-time handle is closed.
    expect(h.calls.filter(call => call.startsWith("close:")).sort()).toEqual(["close:20", "close:30"]);
  });

  test("a PID reused between bind and terminate is left untouched", async () => {
    const h = harness();
    h.deps.terminate = pid => {
      h.calls.push("terminate:" + pid);
      if (pid === 30) return { status: "reused" };
      h.alive.delete(pid);
      return { status: "terminated" };
    };
    // The bound cmd.exe is gone; PID 30 now names a different process, still running.
    h.deps.openWatch = (pid): WindowsProcessWatch => ({
      status: "open", exited: () => pid === 30 ? false : !h.alive.has(pid), close: () => undefined,
    });
    const result = await stopWindowsServiceChecked(h.deps);
    expect(result.terminated).toEqual([20]);
    expect(h.alive.has(30)).toBe(true);
    expect(result.outcome).toBe("stopped");
  });

  test("access denied on /end is denied and nothing is terminated", async () => {
    const h = harness({ endTask: () => "denied" });
    const result = await stopWindowsServiceChecked(h.deps);
    expect(result).toMatchObject({ outcome: "denied", reason: "access-denied" });
    expect(h.calls.filter(call => call.startsWith("terminate:"))).toEqual([]);
  });

  test("access denied on a terminate stops every further kill", async () => {
    const h = harness();
    h.deps.terminate = pid => { h.calls.push("terminate:" + pid); return { status: "denied" }; };
    const result = await stopWindowsServiceChecked(h.deps);
    expect(result).toMatchObject({ outcome: "denied", reason: "access-denied" });
    expect(h.calls.filter(call => call.startsWith("terminate:"))).toEqual(["terminate:30"]);
  });

  test("an unreadable candidate under the bound manager is unknown and nothing changes", async () => {
    const hidden = entry(35, 20, "cmd.exe", null, 5_300);
    const h = harness({}, [...supervisedTree(), hidden]);
    const result = await stopWindowsServiceChecked(h.deps);
    expect(result).toMatchObject({ outcome: "unknown", reason: "evidence-unreadable", changed: false });
    expect(mutations(h.calls)).toEqual([]);
  });

  test("an unreadable creation time on a wrapper is unknown and nothing changes", async () => {
    const h = harness({}, [scheduleHost, launcher(), loop(30, 20, null), entry(42, 30, "bun.exe", "bun", 5_200)]);
    const result = await stopWindowsServiceChecked(h.deps);
    expect(result).toMatchObject({ outcome: "unknown", reason: "evidence-unreadable", changed: false });
    expect(mutations(h.calls)).toEqual([]);
  });

  test("an unreadable process list under a registered task is unknown, never absent", async () => {
    const h = harness({ enumerate: () => null });
    const result = await stopWindowsServiceChecked(h.deps);
    expect(result).toMatchObject({ outcome: "unknown", reason: "evidence-unreadable", changed: false });
    expect(mutations(h.calls)).toEqual([]);
  });

  test("a wrapper with an unreadable parent PID under a registered task is unknown, never unbound", async () => {
    const h = harness({ childPid: null }, [scheduleHost, { ...launcher(), parentPid: null }, loop()]);
    const result = await stopWindowsServiceChecked(h.deps);
    expect(result).toMatchObject({ outcome: "unknown", reason: "evidence-unreadable", changed: false });
    expect(mutations(h.calls)).toEqual([]);
  });

  test("a denied exit watch at bind is denied before the task is ended", async () => {
    const h = harness();
    const open = h.deps.openWatch;
    h.deps.openWatch = (pid, start) => (pid === 30 ? { status: "denied" } : open(pid, start));
    const result = await stopWindowsServiceChecked(h.deps);
    expect(result).toMatchObject({ outcome: "denied", reason: "access-denied", changed: false });
    expect(mutations(h.calls)).toEqual([]);
  });

  test("a terminate that overruns its cap ends part A as unknown with no further terminate", async () => {
    const h = harness();
    h.deps.terminate = pid => { h.calls.push("terminate:" + pid); return never(); };
    const result = await stopWindowsServiceChecked(h.deps);
    expect(result).toMatchObject({ outcome: "unknown", reason: "evidence-unreadable", changed: true });
    expect(mutations(h.calls)).toEqual(["end", "terminate:30"]);
  });

  test("an unreadable task state after the stop is unknown, never stopped", async () => {
    const unreadable = harness({ taskState: () => "unknown" });
    expect(await stopWindowsServiceChecked(unreadable.deps))
      .toMatchObject({ outcome: "unknown", reason: "evidence-unreadable" });
    const failed = harness({ taskState: () => { throw new Error("schtasks failed"); } });
    expect(await stopWindowsServiceChecked(failed.deps))
      .toMatchObject({ outcome: "unknown", reason: "evidence-unreadable" });
  });

  test("an unreadable WinSW state after the stop is unknown, never stopped", async () => {
    const finalState = (last: () => WindowsWinswScmState | Promise<WindowsWinswScmState>) => {
      let reads = 0;
      // The SCM poll sees stopped; the one manager-state read after the wait cannot tell.
      return () => (reads++ === 0 ? "stopped" : last());
    };
    for (const last of [() => "unknown" as const, () => never<WindowsWinswScmState>()]) {
      const h = harness({
        probeScheduler: () => ({ status: "absent" }),
        probeWinsw: () => "started" as WinswStatus,
        winswState: finalState(last),
      });
      expect(await stopWindowsServiceChecked(h.deps))
        .toMatchObject({ outcome: "unknown", reason: "evidence-unreadable" });
    }
  });

  test("a stray wrapper with the task not running is bound through the Schedule host and ended", async () => {
    const h = harness({ childPid: null }, [scheduleHost, launcher(), loop()]);
    const result = await stopWindowsServiceChecked(h.deps);
    expect(result.outcome).toBe("stopped");
    expect(mutations(h.calls)).toEqual(["end", "terminate:30", "terminate:20"]);
  });

  test("an orphan is ended while the task is registered and left alone once it is not", async () => {
    const orphans = [launcher(20, 777), loop()];
    const registered = harness({ childPid: null }, orphans);
    expect((await stopWindowsServiceChecked(registered.deps)).outcome).toBe("stopped");
    expect(registered.calls).toContain("terminate:20");

    const deleted = harness({ childPid: null, probeScheduler: () => ({ status: "absent" }) }, orphans);
    const result = await stopWindowsServiceChecked(deleted.deps);
    expect(result).toMatchObject({ outcome: "survived", reason: "unbound-wrapper", changed: false });
    expect(result.unbound.sort()).toEqual([20, 30]);
    expect(mutations(deleted.calls)).toEqual([]);
  });

  test("a hand-started launcher that fails lineage is not terminated: survived, unbound-wrapper", async () => {
    const shell = entry(500, 4, "explorer.exe", "explorer.exe", 2_000);
    const tree = [...supervisedTree(), shell, launcher(60, 500, 7_000), loop(61, 60, 7_100)];
    const h = harness({}, tree);
    const result = await stopWindowsServiceChecked(h.deps);
    expect(result).toMatchObject({ outcome: "survived", reason: "unbound-wrapper" });
    expect(h.calls).not.toContain("terminate:60");
    expect(h.calls).not.toContain("terminate:61");
    expect(result.unbound.sort()).toEqual([60, 61]);
  });

  // Without a native API (ARM64, or no FFI) every watch answers "unavailable". The wrappers are
  // still bound and terminated, but nothing proves they exited, so the stop is unknown, never stopped.
  test("unavailable exit watches still terminate the bound wrappers and end as unknown", async () => {
    const h = harness({ openWatch: () => ({ status: "unavailable" }) });
    const result = await stopWindowsServiceChecked(h.deps);
    expect(result).toMatchObject({ outcome: "unknown", reason: "evidence-unreadable", changed: true });
    expect(mutations(h.calls)).toEqual(["end", "terminate:30", "terminate:20"]);
    expect(result.terminated).toEqual([30, 20]);
  });

  // The answer slice 2's strict ARM64 adapter returns: never counted as an exit.
  test("a terminate that answers unavailable is unknown and nothing further is terminated", async () => {
    const h = harness({ terminate: (pid): WindowsTerminateResult => { h.calls.push("terminate:" + pid); return { status: "unavailable" }; } });
    const result = await stopWindowsServiceChecked(h.deps);
    expect(result).toMatchObject({ outcome: "unknown", reason: "evidence-unreadable", changed: true });
    expect(mutations(h.calls)).toEqual(["end", "terminate:30"]);
    expect(result.terminated).toEqual([]);
  });

  test("an unbound wrapper whose exit cannot be watched still counts as running", async () => {
    const shell = entry(500, 4, "explorer.exe", "explorer.exe", 2_000);
    const tree = [...supervisedTree(), shell, launcher(60, 500, 7_000), loop(61, 60, 7_100)];
    const base = harness({}, tree);
    const open = base.deps.openWatch;
    base.deps.openWatch = (pid, start) => (pid === 60 || pid === 61 ? { status: "unavailable" } : open(pid, start));
    expect(await stopWindowsServiceChecked(base.deps)).toMatchObject({ outcome: "survived", reason: "unbound-wrapper" });

    // A wrapper of this home with no creation time is unreadable evidence: unknown, nothing changed.
    const unwatched = harness({}, [...supervisedTree(), shell, { ...launcher(60, 500, 7_000), startTime: null }]);
    const result = await stopWindowsServiceChecked(unwatched.deps);
    expect(result).toMatchObject({ outcome: "unknown", reason: "evidence-unreadable", changed: false });
    expect(mutations(unwatched.calls)).toEqual([]);
  });

  test("a bound wrapper that outlives its terminate is survived", async () => {
    const h = harness();
    h.deps.terminate = pid => { h.calls.push("terminate:" + pid); return { status: "terminated" }; };
    const result = await stopWindowsServiceChecked(h.deps);
    expect(result).toMatchObject({ outcome: "survived", reason: null });
    // The wait is capped: 3 s of virtual time, then the verdict.
    expect(h.clock.now - 1_000).toBeLessThanOrEqual(3_000 + 100);
  });

  test("a task still running after the stop is survived", async () => {
    const h = harness({ taskState: () => "running" });
    expect((await stopWindowsServiceChecked(h.deps)).outcome).toBe("survived");
  });

  test("WinSW: a non-waiting stop, then survived when the proxy is still alive", async () => {
    const h = harness({
      probeScheduler: () => ({ status: "absent" }),
      probeWinsw: () => "started" as WinswStatus,
      proxyAlive: () => true,
    });
    const result = await stopWindowsServiceChecked(h.deps);
    expect(result.outcome).toBe("survived");
    expect(mutations(h.calls)).toEqual(["winsw-stop", "terminate:30", "terminate:20"]);
    expect(h.calls).toContain("enumerate");
  });

  test("WinSW: an SCM state that never reports stopped is unknown after <stoptimeout> + 2 s", async () => {
    const states: WindowsWinswScmState[] = [];
    const h = harness({
      probeScheduler: () => ({ status: "absent" }),
      probeWinsw: () => "started" as WinswStatus,
      winswState: () => { states.push("pending"); return "pending"; },
    });
    const result = await stopWindowsServiceChecked(h.deps);
    expect(result).toMatchObject({ outcome: "unknown", reason: "evidence-unreadable", changed: true });
    const elapsed = h.clock.now - 1_000;
    expect(elapsed).toBeGreaterThanOrEqual(DEFAULT_WINSW_STOP_TIMEOUT_MS + 2_000);
    expect(elapsed).toBeLessThanOrEqual(DEFAULT_WINSW_STOP_TIMEOUT_MS + 2_000 + 250);
    expect(states.length).toBeGreaterThan(1);
  });

  test("a registration probe that never answers is unknown and changes nothing", async () => {
    const h = harness({ probeScheduler: () => never() });
    const result = await stopWindowsServiceChecked(h.deps);
    expect(result).toMatchObject({ outcome: "unknown", reason: "evidence-unreadable", changed: false });
    expect(result.registration.scheduler).toBe("unknown");
    expect(mutations(h.calls)).toEqual([]);
  });

  test("an unreadable schtasks answer stays unknown and never becomes absent", async () => {
    const h = harness({ probeScheduler: () => ({ status: "unknown", detail: "query failed" }) });
    expect((await stopWindowsServiceChecked(h.deps)).outcome).toBe("unknown");
  });

  test("/end that overruns its cap is unknown and nothing is terminated", async () => {
    const h = harness({ endTask: () => { h.calls.push("end"); return never(); } });
    const result = await stopWindowsServiceChecked(h.deps);
    expect(result).toMatchObject({ outcome: "unknown", changed: true });
    expect(h.calls.filter(call => call.startsWith("terminate:"))).toEqual([]);
  });

  test("a dependency that blocks past its cap is an overrun even though it answered", async () => {
    const h = harness();
    h.deps.endTask = () => { h.clock.advance(2_500); return "ended"; };
    const result = await stopWindowsServiceChecked(h.deps);
    expect(result.outcome).toBe("unknown");
    expect(h.calls.filter(call => call.startsWith("terminate:"))).toEqual([]);
  });

  test("admission refuses before anything changes when the worst case does not fit", async () => {
    const budget = { orphanDiscovery: false };
    const guardedMinimum = windowsStopWorstCase({
      managers: { scheduler: true, winsw: false, stray: false }, enumerationReused: true, orphanDiscovery: false,
    }).totalMs;
    const refused = harness();
    const result = await stopWindowsServiceChecked(refused.deps, {
      bindSnapshot: supervisedTree(),
      admission: { deadlineAt: refused.clock.now + guardedMinimum - 1, budget },
    });
    expect(result).toMatchObject({ outcome: "unverified-budget", reason: "unverified-budget", changed: false });
    expect(result.budget).toEqual({ requiredMs: guardedMinimum, remainingMs: guardedMinimum - 1 });
    expect(mutations(refused.calls)).toEqual([]);
    expect(refused.calls).not.toContain("enumerate");

    const admitted = harness();
    const ok = await stopWindowsServiceChecked(admitted.deps, {
      bindSnapshot: supervisedTree(),
      admission: { deadlineAt: admitted.clock.now + guardedMinimum, budget },
    });
    expect(ok.outcome).toBe("stopped");
    expect(admitted.calls).not.toContain("enumerate");
  });

  test("nothing registered is absent and is never refused for budget", async () => {
    const nothing = harness({ probeScheduler: () => ({ status: "absent" }) }, [scheduleHost, entry(42, 10, "bun.exe", "bun", 5_200)]);
    const result = await stopWindowsServiceChecked(nothing.deps, {
      admission: { deadlineAt: 0, budget: { orphanDiscovery: true } },
    });
    expect(result).toMatchObject({ outcome: "absent", changed: false });

    const unreadable = harness({ probeScheduler: () => ({ status: "absent" }), enumerate: () => null });
    expect((await stopWindowsServiceChecked(unreadable.deps)).outcome).toBe("absent");
  });

  test("a stray wrapper of a deleted task is bound through the Schedule host and swept", async () => {
    const h = harness({ childPid: null, probeScheduler: () => ({ status: "absent" }) }, [scheduleHost, launcher(), loop()]);
    const result = await stopWindowsServiceChecked(h.deps);
    expect(result.outcome).toBe("stopped");
    expect(mutations(h.calls)).toEqual(["terminate:30", "terminate:20"]);
  });

  test("with nothing registered, an unreadable stray candidate is unknown, never absent", async () => {
    const h = harness({ childPid: null, probeScheduler: () => ({ status: "absent" }) }, [scheduleHost, launcher(20, SCHEDULE_PID, null)]);
    const result = await stopWindowsServiceChecked(h.deps);
    expect(result).toMatchObject({ outcome: "unknown", reason: "evidence-unreadable", changed: false });
    expect(mutations(h.calls)).toEqual([]);
  });

  test("restart rechecks can use slack after task proof and before each wrapper", async () => {
    const h = harness();
    let checks = 0;
    let proofCap = 0;
    const terminateCaps: number[] = [];
    h.deps.endTask = async (ms, recheck) => {
      proofCap = ms;
      await recheck!();
      return "ended";
    };
    const terminate = h.deps.terminate;
    h.deps.terminate = (pid, start, ms) => {
      terminateCaps.push(ms);
      h.clock.advance(250);
      return terminate(pid, start, ms);
    };
    const result = await guardedStopWindowsServiceChecked(() => {
      checks++;
      h.clock.advance(3_200);
    }, h.deps, {
      admission: { deadlineAt: h.clock.now + 60_000, budget: { orphanDiscovery: false, partB: false }, schedulerRestart: true },
    });
    expect(result.outcome).toBe("stopped");
    expect(checks).toBe(5);
    expect(proofCap).toBe(10_000);
    expect(terminateCaps).toEqual([3_000, 2_750]);
    expect(result.terminated).toEqual([30, 20]);
  });

  test("restart rechecks share only the unused allowance across wrappers", async () => {
    const h = harness();
    const budget = { orphanDiscovery: false, partB: false };
    const minimum = windowsStopWorstCase({
      ...budget, managers: { scheduler: true, winsw: false, stray: false }, enumerationReused: false,
    }).totalMs;
    let checks = 0;
    const caps: number[] = [];
    h.deps.endTask = ms => { caps.push(ms); h.clock.advance(2_000); return "ended"; };
    const terminate = h.deps.terminate;
    h.deps.terminate = (pid, start, ms) => {
      caps.push(ms);
      return terminate(pid, start, ms);
    };
    const result = await guardedStopWindowsServiceChecked(() => {
      if (++checks >= 3) h.clock.advance(3_200);
    }, h.deps, { admission: { deadlineAt: h.clock.now + minimum, budget, schedulerRestart: true } });
    expect(result.outcome).toBe("stopped");
    expect(caps).toEqual([7_000, 3_000, 1_600]);
  });

  test("restart rechecks charge intervening WinSW work before extending the wrapper window", async () => {
    const h = harness({ probeWinsw: () => "started", winswStopTimeoutMs: 0 });
    const budget = { orphanDiscovery: false, partB: false, winswStopTimeoutMs: 0 };
    const minimum = windowsStopWorstCase({
      ...budget, managers: { scheduler: true, winsw: true, stray: false }, enumerationReused: false,
    }).totalMs;
    const caps: number[] = [];
    h.deps.endTask = () => { h.clock.advance(2_000); return "ended"; };
    h.deps.winswStop = () => { h.clock.advance(2_000); return "sent"; };
    const terminate = h.deps.terminate;
    h.deps.terminate = (pid, start, ms) => {
      caps.push(ms);
      return terminate(pid, start, ms);
    };
    let checks = 0;
    const result = await guardedStopWindowsServiceChecked(() => {
      // The WinSW check consumes the unused bind and poll budgets (5 s + 2 s).
      if (++checks === 3) h.clock.advance(7_000);
      else if (checks === 4) h.clock.advance(1_000);
    }, h.deps, { admission: { deadlineAt: h.clock.now + minimum, budget, schedulerRestart: true } });
    expect(result.outcome).toBe("stopped");
    expect(caps).toEqual([2_000, 2_000]);
  });

  test("restart rechecks cannot spend the time reserved for the remaining stop", async () => {
    const h = harness();
    const budget = { orphanDiscovery: false, partB: false };
    const minimum = windowsStopWorstCase({
      ...budget, managers: { scheduler: true, winsw: false, stray: false }, enumerationReused: false,
    }).totalMs;
    let checks = 0;
    const result = await guardedStopWindowsServiceChecked(() => {
      if (++checks === 2) h.clock.advance(5_001);
    }, h.deps, { admission: { deadlineAt: h.clock.now + minimum, budget, schedulerRestart: true } });
    expect(result).toMatchObject({ outcome: "unverified-budget", changed: false });
    expect(mutations(h.calls)).toEqual([]);
  });

  test("a restart exhausting the wrapper deadline does not claim an unattempted termination", async () => {
    const h = harness({ endTask: () => "not-running" });
    let checks = 0;
    const result = await guardedStopWindowsServiceChecked(() => {
      if (++checks === 3) h.clock.advance(60_000);
    }, h.deps, {
      admission: { deadlineAt: h.clock.now + 60_000, budget: { orphanDiscovery: false, partB: false }, schedulerRestart: true },
    });
    expect(result).toMatchObject({ outcome: "unknown", changed: false, terminated: [] });
    expect(mutations(h.calls)).toEqual([]);
  });

  test("the updater's authorizer refuses at entry before any probe", async () => {
    const h = harness();
    const refusal = new Error("supervision blocked");
    const error = await guardedStopWindowsServiceChecked(() => { throw refusal; }, h.deps).catch(caught => caught);
    expect(error).toBeInstanceOf(WindowsCheckedStopRefusedError);
    expect((error as WindowsCheckedStopRefusedError).cause).toBe(refusal);
    expect((error as WindowsCheckedStopRefusedError).partial.changed).toBe(false);
    expect(h.calls).toEqual([]);
  });

  test("the updater's authorizer runs again before each terminate and its refusal ends the stop", async () => {
    const h = harness();
    let checks = 0;
    const error = await guardedStopWindowsServiceChecked(() => {
      checks += 1;
      // Entry, before /end, before terminate:30, before terminate:20.
      if (checks === 4) throw new Error("respawned runtime");
    }, h.deps).catch(caught => caught);
    expect(error).toBeInstanceOf(WindowsCheckedStopRefusedError);
    expect((error as WindowsCheckedStopRefusedError).partial.terminated).toEqual([30]);
    expect(h.calls.filter(call => call.startsWith("terminate:"))).toEqual(["terminate:30"]);
  });
});

describe("the updater's authorizer guards each manager stop", () => {
  test("a refusal right before /end sends no /end and changes nothing", async () => {
    const h = harness();
    let checks = 0;
    const error = await guardedStopWindowsServiceChecked(() => {
      checks += 1;
      if (checks === 2) throw new Error("service home changed");
    }, h.deps).catch(caught => caught);
    expect(error).toBeInstanceOf(WindowsCheckedStopRefusedError);
    expect((error as WindowsCheckedStopRefusedError).partial.changed).toBe(false);
    expect(mutations(h.calls)).toEqual([]);
  });

  test("a refusal right before the WinSW stop sends no stop and changes nothing", async () => {
    const h = harness({ probeScheduler: () => ({ status: "absent" }), probeWinsw: () => "started" as WinswStatus });
    let checks = 0;
    const error = await guardedStopWindowsServiceChecked(() => {
      checks += 1;
      if (checks === 2) throw new Error("service home changed");
    }, h.deps).catch(caught => caught);
    expect(error).toBeInstanceOf(WindowsCheckedStopRefusedError);
    expect((error as WindowsCheckedStopRefusedError).partial.changed).toBe(false);
    expect(mutations(h.calls)).toEqual([]);
  });
});

describe("checked Windows stop budget", () => {
  test("admission minimums with default settings", () => {
    // The closing sample and WinSW's wrapper enumeration and termination are included.
    expect(windowsStopWorstCase({
      managers: { scheduler: true, winsw: false, stray: false }, enumerationReused: true, orphanDiscovery: false,
    }).totalMs).toBe(48_500);
    expect(windowsStopWorstCase({
      managers: { scheduler: true, winsw: false, stray: false }, enumerationReused: false, orphanDiscovery: true,
    }).totalMs).toBe(56_500);
    expect(windowsStopWorstCase({
      managers: { scheduler: false, winsw: true, stray: false }, enumerationReused: false, orphanDiscovery: true,
    }).totalMs).toBe(50_500);
  });

  test("receipts, a longer shutdown and a longer WinSW stop timeout grow the worst case", () => {
    const base = { managers: { scheduler: true, winsw: false, stray: false }, enumerationReused: true, orphanDiscovery: false };
    expect(windowsStopWorstCase({ ...base, inheritedReceipts: 2 }).totalMs).toBe(48_500 + 6_000);
    expect(windowsStopWorstCase({ ...base, shutdownTimeoutMs: 10_000 }).totalMs).toBe(48_500 + 5_000);
    expect(windowsStopWorstCase({
      managers: { scheduler: false, winsw: true, stray: false }, enumerationReused: false, orphanDiscovery: false,
      winswStopTimeoutMs: 30_000,
    }).rows.find(row => row.step === "part-a")!.ms).toBe(43_000);
    expect(windowsStopWorstCase({ ...base, partB: false }).rows.map(row => row.step)).not.toContain("part-b");
  });

  test("part B's window is min(12 s, remaining minus its tail and the reserve), never under 6 s", () => {
    expect(windowsPartBWindowMs(60_000)).toBe(12_000);
    expect(windowsPartBWindowMs(20_000)).toBe(11_500);
    expect(windowsPartBWindowMs(10_000)).toBe(6_000);
  });
});
