import { afterEach, expect, spyOn, test } from "bun:test";
import { INIT_PID_NAMESPACE_SCOPE, type RuntimeOwnerScope } from "../../src/config/process-state";
import { observeProxyLiveness, type LivenessIo } from "../../src/server/proxy-liveness";
import { recordedPidIsForeign, type PidEvidenceIo } from "../../src/server/recorded-pid-identity";

// A runtime record left by a proxy before a reboot names pid 1777. After the reboot that number
// belongs to a process this user cannot signal (EPERM), and both loopback families refuse.
const RECORDED_PID = 1777;
const BOOT_A = "0a1b2c3d-1111-4222-8333-444455556666";
const BOOT_B = "9f8e7d6c-aaaa-4bbb-8ccc-ddddeeeeffff";
const refused = () => Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
// Scope digests as runtimeOwnerScope() writes them: this host (initial PID namespace), and the same host's earlier boot.
const HERE_LINUX: RuntimeOwnerScope = { host: "h".repeat(32), boot: "b".repeat(32), network: "n".repeat(32), pidNamespace: INIT_PID_NAMESPACE_SCOPE };
const EARLIER_BOOT: RuntimeOwnerScope = { ...HERE_LINUX, boot: "0".repeat(32) };
const HERE_OTHER_OS: RuntimeOwnerScope = { host: "h".repeat(32) };

function statLine(pid: number, comm: string, fields: { flags?: number; start?: number } = {}): string {
  // Fields after "comm": state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt
  // utime stime cutime cstime priority nice threads itrealvalue starttime ...
  return `${pid} (${comm}) S 1 1721 1721 0 -1 ${fields.flags ?? 4194624} 0 0 0 0 0 0 0 0 20 0 4 0 ${fields.start ?? 900} 0 0\n`;
}

const unreadable: Partial<PidEvidenceIo> = {
  readProcFile: () => undefined,
  readDarwinStart: () => undefined,
  readWindowsCreationMs: async () => null,
  readCommandLine: () => undefined,
};

type RecordFields = { startTime?: string; ownerScope?: RuntimeOwnerScope | null };

function io(record: RecordFields = {}, evidence: Partial<PidEvidenceIo> = {}, extra: Partial<LivenessIo> = {}): LivenessIo {
  const here = (evidence.platform ?? "linux") === "linux" ? HERE_LINUX : HERE_OTHER_OS;
  const { ownerScope = here, ...rest } = record;
  return {
    readPidFn: () => null, // zero-byte ocx.pid
    readRuntimeFn: () => ({ pid: RECORDED_PID, port: 10100, hostname: "127.0.0.1", ...rest, ...(ownerScope ? { ownerScope } : {}) }),
    configFn: () => ({ port: 10100, hostname: "127.0.0.1" }),
    attempts: 1, sleepFn: async () => {},
    loopbackAvailabilityFn: () => "available",
    fetchFn: (async () => { throw refused(); }) as typeof fetch,
    ownProcessFn: () => ({ pid: 99_999, publishedOwnership: true, scope: here }),
    pidEvidence: { platform: "linux", ...unreadable, ...evidence },
    ...extra,
  };
}

let kill: ReturnType<typeof spyOn> | undefined;
function killFails(code: string): void {
  kill = spyOn(process, "kill").mockImplementation(((pid: number) => {
    if (pid === RECORDED_PID) throw Object.assign(new Error("probe"), { code });
    return true;
  }) as typeof process.kill);
}
afterEach(() => { kill?.mockRestore(); kill = undefined; });

async function observe(liveness: LivenessIo): Promise<{ kind: string; reasons: string[] }> {
  const reasons: string[] = [];
  const observation = await observeProxyLiveness(liveness, reason => reasons.push(reason));
  return { kind: observation.kind, reasons };
}

test("EPERM with a readable foreign command line is released", async () => {
  killFails("EPERM");
  expect(await observe(io({}, { readCommandLine: () => "/usr/bin/python3 /usr/bin/fail2ban-server -xf start" })))
    .toEqual({ kind: "absent", reasons: [] });
});

test("EPERM with unreadable identity still refuses with pid-probe-failed", async () => {
  killFails("EPERM");
  expect(await observe(io())).toEqual({ kind: "unknown", reasons: ["pid-probe-failed"] });
});

test("EPERM on a pid that runs OpenCodex still refuses", async () => {
  killFails("EPERM");
  expect(await observe(io({}, { readCommandLine: () => "/usr/bin/ocx start" })))
    .toEqual({ kind: "unknown", reasons: ["pid-probe-failed"] });
});

test("Linux: a recorded pid that is now a thread of another process is released", async () => {
  killFails("EPERM");
  const files: Record<string, string> = {
    [`/proc/${RECORDED_PID}/status`]: `Name:\tf2b/observer\nTgid:\t1721\nPid:\t${RECORDED_PID}\nUid:\t0\t0\t0\t0\n`,
    [`/proc/${RECORDED_PID}/stat`]: statLine(RECORDED_PID, "f2b/observer"),
  };
  expect(await observe(io({}, { readProcFile: path => files[path] }))).toEqual({ kind: "absent", reasons: [] });
});

test("Linux: a recorded pid that is now a kernel thread is released", async () => {
  killFails("EPERM");
  const files: Record<string, string> = {
    [`/proc/${RECORDED_PID}/status`]: `Name:\tkworker/3:1\nTgid:\t${RECORDED_PID}\nPid:\t${RECORDED_PID}\n`,
    [`/proc/${RECORDED_PID}/stat`]: statLine(RECORDED_PID, "kworker/3:1-events", { flags: 0x04208060 }),
  };
  expect(await observe(io({}, { readProcFile: path => files[path], readCommandLine: () => "" })))
    .toEqual({ kind: "absent", reasons: [] });
});

test("Linux: a thread-group leader that is not a kernel thread proves nothing by structure", async () => {
  killFails("EPERM");
  const files: Record<string, string> = {
    [`/proc/${RECORDED_PID}/status`]: `Name:\tdaemon\nTgid:\t${RECORDED_PID}\nPid:\t${RECORDED_PID}\n`,
    [`/proc/${RECORDED_PID}/stat`]: statLine(RECORDED_PID, "daemon"),
  };
  expect(await observe(io({}, { readProcFile: path => files[path] })))
    .toEqual({ kind: "unknown", reasons: ["pid-probe-failed"] });
});

test("Linux: a record written in an earlier boot is released", async () => {
  killFails("EPERM");
  const files: Record<string, string> = { "/proc/sys/kernel/random/boot_id": `${BOOT_B}\n` };
  expect(await observe(io({ startTime: `linux:${BOOT_A}:900`, ownerScope: EARLIER_BOOT }, { readProcFile: path => files[path] })))
    .toEqual({ kind: "absent", reasons: [] });
});

test("a record from another PID space gets none of the new evidence, even after EPERM", async () => {
  killFails("EPERM");
  // Every reader would call this PID foreign: another boot, a thread of another process, a foreign program.
  const files: Record<string, string> = {
    "/proc/sys/kernel/random/boot_id": `${BOOT_B}\n`,
    [`/proc/${RECORDED_PID}/status`]: `Name:\tf2b/observer\nTgid:\t1721\nPid:\t${RECORDED_PID}\n`,
    [`/proc/${RECORDED_PID}/stat`]: statLine(RECORDED_PID, "f2b/observer", { start: 12345 }),
  };
  const startTime = `linux:${BOOT_A}:900`;
  for (const ownerScope of [
    { ...EARLIER_BOOT, host: "x".repeat(32) }, // another node
    { ...HERE_LINUX, pidNamespace: "p".repeat(32) }, // a host-network container: same network namespace, own PIDs
    { host: HERE_LINUX.host, boot: HERE_LINUX.boot, network: HERE_LINUX.network }, // written before pidNamespace existed
    null, // a record older than ownerScope
  ]) {
    expect(await observe(io({ startTime, ownerScope }, {
      readProcFile: path => files[path], readCommandLine: () => "/usr/bin/python3 /usr/bin/fail2ban-server",
    })))
      .toEqual({ kind: "unknown", reasons: ["pid-probe-failed"] });
  }
});

test("a container's own PID namespace counts only within the same boot", async () => {
  killFails("EPERM");
  const pod: RuntimeOwnerScope = { ...HERE_LINUX, pidNamespace: "c".repeat(32) };
  const files: Record<string, string> = {
    "/proc/sys/kernel/random/boot_id": `${BOOT_A}\n`,
    [`/proc/${RECORDED_PID}/stat`]: statLine(RECORDED_PID, "worker", { start: 12345 }),
  };
  const own = { ownProcessFn: () => ({ pid: 99_999, publishedOwnership: true, scope: pod }) };
  const startTime = `linux:${BOOT_A}:900`;
  // Same boot, same namespace inode: the same namespace, or one that replaced a namespace already gone.
  expect(await observe(io({ startTime, ownerScope: pod }, { readProcFile: path => files[path] }, own)))
    .toEqual({ kind: "absent", reasons: [] });
  // Another boot: a dynamically numbered namespace inode repeats across boots and machines.
  expect(await observe(io({ startTime, ownerScope: { ...pod, boot: "0".repeat(32) } }, { readProcFile: path => files[path] }, own)))
    .toEqual({ kind: "unknown", reasons: ["pid-probe-failed"] });
});

test("#8552: a new pod's own PID 1 behind an older pod's record stays refused", async () => {
  // RollingUpdate: both pods run as PID 1 in their own PID namespaces and share the state volume.
  // The record's start time differs from this process's, which proves nothing about the old pod.
  kill = spyOn(process, "kill").mockImplementation((() => true) as typeof process.kill);
  const files: Record<string, string> = {
    "/proc/sys/kernel/random/boot_id": `${BOOT_A}\n`,
    "/proc/1/status": "Name:\tbun\nTgid:\t1\nPid:\t1\n",
    "/proc/1/stat": statLine(1, "bun", { start: 5000 }),
  };
  const old = { ...HERE_LINUX, network: "o".repeat(32), pidNamespace: "o".repeat(32) };
  const self = { ...HERE_LINUX, network: "s".repeat(32), pidNamespace: "s".repeat(32) };
  expect(await observe(io({ startTime: `linux:${BOOT_A}:900`, ownerScope: old }, {
    readProcFile: path => files[path],
  }, {
    readCommandLineFn: () => "bun /app/src/cli/index.ts start",
    readRuntimeFn: () => ({ pid: 1, port: 10100, hostname: "127.0.0.1", startTime: `linux:${BOOT_A}:900`, ownerScope: old }),
    ownProcessFn: () => ({ pid: 1, publishedOwnership: false, scope: self }),
  }))).toEqual({ kind: "unknown", reasons: ["pid-identity-unverified"] });
});

test("Linux: same boot with a different start time is released; the same start time is not", async () => {
  killFails("EPERM");
  const files = (start: number): Record<string, string> => ({
    "/proc/sys/kernel/random/boot_id": `${BOOT_A}\n`,
    [`/proc/${RECORDED_PID}/stat`]: statLine(RECORDED_PID, "some (odd) name", { start }),
  });
  const reused = files(12345);
  expect(await observe(io({ startTime: `linux:${BOOT_A}:900` }, { readProcFile: path => reused[path] })))
    .toEqual({ kind: "absent", reasons: [] });
  const same = files(900);
  expect(await observe(io({ startTime: `linux:${BOOT_A}:900` }, { readProcFile: path => same[path] })))
    .toEqual({ kind: "unknown", reasons: ["pid-probe-failed"] });
});

test("macOS: a different creation time is released; the same one is not", async () => {
  killFails("EPERM");
  const record = { startTime: "darwin:1796330000:123456" };
  expect(await observe(io(record, { platform: "darwin", readDarwinStart: () => "darwin:1796339999:5" })))
    .toEqual({ kind: "absent", reasons: [] });
  expect(await observe(io(record, { platform: "darwin", readDarwinStart: () => record.startTime })))
    .toEqual({ kind: "unknown", reasons: ["pid-probe-failed"] });
});

test("Windows (#9230): a different creation time is released; equal or unreadable is not", async () => {
  killFails("EPERM");
  // .NET ticks for 2026-12-03T00:00:00.123Z at CIM precision.
  const ms = Date.parse("2026-12-03T00:00:00.123Z");
  const record = { startTime: `win32:${621_355_968_000_000_000n + BigInt(ms) * 10_000n + 4560n}` };
  expect(await observe(io(record, { platform: "win32", readWindowsCreationMs: async () => ms + 60_000 })))
    .toEqual({ kind: "absent", reasons: [] });
  expect(await observe(io(record, { platform: "win32", readWindowsCreationMs: async () => ms })))
    .toEqual({ kind: "unknown", reasons: ["pid-probe-failed"] });
  expect(await observe(io(record, { platform: "win32", readWindowsCreationMs: async () => null })))
    .toEqual({ kind: "unknown", reasons: ["pid-probe-failed"] });
});

test("a creation identity from another platform proves nothing", async () => {
  killFails("EPERM");
  expect(await observe(io({ startTime: `linux:${BOOT_A}:900` }, {
    platform: "win32", readWindowsCreationMs: async () => 1,
  }))).toEqual({ kind: "unknown", reasons: ["pid-probe-failed"] });
});

test("ESRCH is released without reading identity, as before", async () => {
  killFails("ESRCH");
  let reads = 0;
  const count = () => { reads++; return undefined; };
  expect(await observe(io({}, { readProcFile: count, readCommandLine: count })))
    .toEqual({ kind: "absent", reasons: [] });
  expect(reads).toBe(0);
});

test("a kill error other than EPERM or ESRCH still refuses without reading identity", async () => {
  killFails("EINVAL");
  let reads = 0;
  expect(await observe(io({}, { readCommandLine: () => { reads++; return "/usr/sbin/cron"; } })))
    .toEqual({ kind: "unknown", reasons: ["pid-probe-failed"] });
  expect(reads).toBe(0);
});

test("a live OpenCodex owner is still found and never released", async () => {
  killFails("EPERM");
  const observation = await observeProxyLiveness(io({ startTime: `linux:${BOOT_A}:900` }, {
    readProcFile: path => path === "/proc/sys/kernel/random/boot_id" ? BOOT_B : undefined,
  }, {
    readPidFn: () => RECORDED_PID, verifyPidFn: pid => pid,
    fetchFn: (async () => Response.json({ service: "opencodex", pid: RECORDED_PID })) as typeof fetch,
  }));
  expect(observation.kind).toBe("live");
  expect(observation.live?.pid).toBe(RECORDED_PID);
});

test("the record's creation identity applies only to the pid the record names", async () => {
  // ocx.pid names a live OpenCodex process 4242; the record names 1777 with a stale creation identity.
  kill = spyOn(process, "kill").mockImplementation(((pid: number) => {
    if (pid === RECORDED_PID) throw Object.assign(new Error("probe"), { code: "ESRCH" });
    return true;
  }) as typeof process.kill);
  const files: Record<string, string> = { "/proc/sys/kernel/random/boot_id": `${BOOT_B}\n` };
  expect(await observe(io({ startTime: `linux:${BOOT_A}:900` }, { readProcFile: path => files[path] }, {
    readPidFn: () => 4242, readCommandLineFn: pid => pid === 4242 ? "/usr/bin/ocx start" : undefined,
  }))).toEqual({ kind: "unknown", reasons: ["pid-identity-unverified"] });
  kill.mockRestore();
  kill = undefined;
});

test("recordedPidIsForeign compares a creation identity only when one is passed", async () => {
  killFails("EPERM");
  // ocx.pid names a different, signalable pid; the record's start time says nothing about it.
  const files: Record<string, string> = { "/proc/sys/kernel/random/boot_id": BOOT_B };
  expect(await recordedPidIsForeign(4242, undefined, { platform: "linux", ...unreadable, readProcFile: path => files[path] }))
    .toBe(false);
  expect(await recordedPidIsForeign(4242, `linux:${BOOT_A}:900`, { platform: "linux", ...unreadable, readProcFile: path => files[path] }))
    .toBe(true);
});

test.skipIf(process.platform !== "darwin")("macOS default reader matches the recorded owner format for this process", async () => {
  const { readClientStopProcessStart } = await import("../../src/client/stop-teardown-owner");
  const { readDarwinProcessStart } = await import("../../src/server/recorded-pid-identity");
  expect(readDarwinProcessStart(process.pid)).toBe(readClientStopProcessStart(process.pid));
  // A root process: proc_pidinfo refuses it, the kern.proc.pid sysctl does not.
  expect(readDarwinProcessStart(1)).toMatch(/^darwin:[1-9]\d*:\d+$/);
});

test.skipIf(process.platform !== "linux")("Linux default readers recognise this process as itself", async () => {
  const { readClientStopProcessStart } = await import("../../src/client/stop-teardown-owner");
  expect(await recordedPidIsForeign(process.pid, readClientStopProcessStart(process.pid), { readCommandLine: () => undefined }))
    .toBe(false);
});
