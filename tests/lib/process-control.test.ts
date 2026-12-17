import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import * as control from "../../src/lib/process-control";
import { holderPidMayBeAlive } from "../../src/lib/process-holder.mjs";
import { repoPath } from "../helpers/repo-root";

const { isProcessAlive, waitForExit } = control;

describe("process control helpers", () => {
  test("reports the current process as alive", () => {
    expect(isProcessAlive(process.pid)).toBe(true);
  });

  test("reports a clearly invalid pid as exited", () => {
    const invalidPid = 999_999_999;

    expect(isProcessAlive(invalidPid)).toBe(false);
    expect(waitForExit(invalidPid, 1)).toBe(true);
  });
});

// A simulated Windows process table (#9704). Only the OS reads are fake: the kernel probe
// (kill(pid, 0)), the creation-time readers and taskkill. The classification, the settle loop,
// the identity comparison and the production killProxy body are the real ones.
type Probe = "ok" | "EPERM" | "EACCES" | "ESRCH";
const PID = 3372;
const CREATED_MS = 1_797_345_000_000;
const DOTNET_UNIX_EPOCH_TICKS = 621_355_968_000_000_000n;
const ticksOf = (ms: number) => DOTNET_UNIX_EPOCH_TICKS + BigInt(ms) * 10_000n;
const TARGET_START = `win32:${ticksOf(CREATED_MS)}`;

function windowsOs(probes: Probe[], opts: { startReadable?: boolean; createdMsAfter?: number | null; timeoutMs?: number } = {}) {
  const events: string[] = [];
  let index = 0;
  const kill = (_pid: number, _signal: number) => {
    const probe = probes[Math.min(index++, probes.length - 1)];
    events.push(`probe:${probe}`);
    if (probe !== "ok") throw Object.assign(new Error(probe), { code: probe });
    return true;
  };
  const io = {
    platform: "win32" as const,
    kill,
    readWindowsTicks: () => { events.push("identity"); return opts.startReadable === false ? undefined : ticksOf(CREATED_MS); },
    readWindowsCreationMs: () => (opts.createdMsAfter === undefined ? CREATED_MS : opts.createdMsAfter),
    timeoutMs: opts.timeoutMs ?? 120,
  };
  return { io, events };
}

function taskkillFailure(status: number) {
  return Object.assign(new Error(`Command failed: C:\\WINDOWS\\System32\\taskkill.exe /PID ${PID} /T /F`), { status });
}

// Run the production killProxy body on simulated Windows: transpile the function as written and
// give it the fake OS through its own free names.
function windowsKillProxy(os: ReturnType<typeof windowsOs>, taskkill: () => void) {
  const source = readFileSync(repoPath("src/lib/process-control.ts"), "utf8");
  const from = source.indexOf("export function killProxy(");
  const to = source.indexOf("\nexport ", from + 1);
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(source.slice(from, to < 0 ? undefined : to).replace("export ", ""));
  const alive = (pid: number) => holderPidMayBeAlive(pid, { kill: os.io.kill });
  const deps = {
    process: { platform: "win32", env: {} },
    FORCED_TASKKILL_TIMEOUT_MS: control.FORCED_TASKKILL_TIMEOUT_MS,
    execFileSync: (..._args: Parameters<typeof execFileSync>) => { os.events.push("taskkill"); taskkill(); },
    isProcessAlive: alive,
    waitForExit: (pid: number) => !alive(pid),
    startIdentityOf: (pid: number) => control.startIdentityOf(pid, os.io),
    confirmForcedStop: (pid: number, startTime: string | undefined, failure?: unknown) =>
      control.confirmForcedStop(pid, startTime, failure, os.io),
  };
  return new Function("deps", `with(deps){${js};return killProxy;}`)(deps) as (pid: number, mayTerminate?: () => boolean) => void;
}

describe("a forced Windows stop decides from the PID's state, not from taskkill's exit (#9704)", () => {
  test("the stopped-PID observation separates exited, live, inaccessible and reused", () => {
    const observe = (probes: Probe[], createdMsAfter?: number | null, startTime: string | null = TARGET_START) =>
      control.observeStoppedPid(PID, startTime ?? undefined, windowsOs(probes, { createdMsAfter }).io);
    expect(observe(["ESRCH"])).toBe("exited");
    expect(observe(["ok"])).toBe("live");
    expect(observe(["EPERM"])).toBe("inaccessible");
    expect(observe(["EACCES"])).toBe("inaccessible");
    expect(observe(["ok"], CREATED_MS + 60_000)).toBe("reused");
    expect(observe(["EPERM"], CREATED_MS + 60_000)).toBe("reused");
    // Without a creation identity read before the stop, nothing proves reuse.
    expect(observe(["ok"], CREATED_MS + 60_000, null)).toBe("live");
    expect(observe(["EPERM"], CREATED_MS + 60_000, null)).toBe("inaccessible");
    // An unreadable creation time is not a different one.
    expect(observe(["ok"], null)).toBe("live");
    expect(control.observeStoppedPid(0, undefined, windowsOs(["ok"]).io)).toBe("exited");
  });

  test("settling waits through a refused probe until the PID is unused, and gives up while it stays refused", () => {
    expect(control.settleStoppedPid(PID, TARGET_START, 1_000, windowsOs(["EPERM", "EPERM", "ESRCH"]).io)).toBe("exited");
    const started = Date.now();
    expect(control.settleStoppedPid(PID, TARGET_START, 80, windowsOs(["EPERM"]).io)).toBe("inaccessible");
    expect(Date.now() - started).toBeGreaterThanOrEqual(80);
  });

  test("taskkill reports the PID missing while it is still being torn down: the stop succeeds once it is gone", () => {
    const os = windowsOs(["ok", "EPERM", "EPERM", "ESRCH"], { timeoutMs: 1_000 });
    expect(() => windowsKillProxy(os, () => { throw taskkillFailure(128); })(PID)).not.toThrow();
    expect(os.events.filter(event => event === "taskkill")).toHaveLength(1);
  });

  test("a PID still answering for a moment with no readable identity is accepted once it reports unused", () => {
    const os = windowsOs(["ok", "ok", "ESRCH"], { startReadable: false, timeoutMs: 1_000 });
    expect(() => windowsKillProxy(os, () => { throw taskkillFailure(128); })(PID)).not.toThrow();
  });

  test("a PID reused by another process after taskkill missed it is neither signalled again nor waited on", () => {
    const os = windowsOs(["ok"], { createdMsAfter: CREATED_MS + 60_000 });
    const started = Date.now();
    expect(() => windowsKillProxy(os, () => { throw taskkillFailure(128); })(PID)).not.toThrow();
    expect(os.events.filter(event => event === "taskkill")).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test("a PID reused right after a successful taskkill does not read as a process that would not exit", () => {
    const os = windowsOs(["ok"], { createdMsAfter: CREATED_MS + 60_000 });
    expect(() => windowsKillProxy(os, () => {})(PID)).not.toThrow();
  });

  test("a refused probe is never proof of exit: the taskkill failure is reported", () => {
    const os = windowsOs(["ok", "EPERM"]);
    const failure = taskkillFailure(1);
    expect(() => windowsKillProxy(os, () => { throw failure; })(PID)).toThrow(failure);
  });

  test("a live process with the same identity that taskkill could not stop is reported", () => {
    const os = windowsOs(["ok"]);
    expect(() => windowsKillProxy(os, () => { throw taskkillFailure(1); })(PID)).toThrow("taskkill.exe");
  });

  test("the identity is read after the caller's ownership check, and a refusal sends nothing", () => {
    const os = windowsOs(["ok", "ESRCH"]);
    windowsKillProxy(os, () => {})(PID, () => { os.events.push("authorize"); return true; });
    expect(os.events.filter(event => !event.startsWith("probe:"))).toEqual(["authorize", "identity", "taskkill"]);

    const refused = windowsOs(["ok"]);
    expect(() => windowsKillProxy(refused, () => {})(PID, () => false)).toThrow("Process termination refused");
    expect(refused.events).not.toContain("taskkill");
  });
});
