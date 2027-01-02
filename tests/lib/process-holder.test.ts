import { afterEach, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  INIT_PID_NAMESPACE_SCOPE, UNPROVABLE_OWNER_SCOPE, holderPidMayBeAlive, observeRecordedHolder, provableOwnerScope, samePidSpace, selfHolderIdentity,
  type ProcessHolderIo,
} from "../../src/lib/process-holder.mjs";
import { isProcessAlive } from "../../src/lib/process-control";
import { repoPath } from "../helpers/repo-root";

const BOOT_A = "0a1b2c3d-1111-4222-8333-444455556666";
const BOOT_B = "9f8e7d6c-aaaa-4bbb-8ccc-ddddeeeeffff";
const HERE = { host: "h".repeat(32), boot: "b".repeat(32), network: "n".repeat(32), pidNamespace: INIT_PID_NAMESPACE_SCOPE };
const fails = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
const stat = (pid: number, start: number) => `${pid} (holder) S 1 1 1 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 ${start} 0 0\n`;

function linux(files: Record<string, string>, kill: ProcessHolderIo["kill"]): ProcessHolderIo {
  return { platform: "linux", ownScope: HERE, kill, readProcFile: path => files[path] };
}

let kill: ReturnType<typeof spyOn> | undefined;
afterEach(() => { kill?.mockRestore(); kill = undefined; });

test("ESRCH releases a legacy record and one from this PID space, but not one from another", () => {
  expect(observeRecordedHolder({ pid: 4242 }, linux({}, fails("ESRCH")))).toBe("gone");
  expect(observeRecordedHolder({ pid: 4242, ownerScope: HERE }, linux({}, fails("ESRCH")))).toBe("gone");
  expect(observeRecordedHolder({ pid: 4242, ownerScope: { ...HERE, pidNamespace: "p".repeat(32) } }, linux({}, fails("ESRCH")))).toBe("unknown");
});

test("EPERM is never gone without a differing creation identity in the same PID space", () => {
  const files = { "/proc/sys/kernel/random/boot_id": `${BOOT_A}\n`, "/proc/4242/stat": stat(4242, 900) };
  expect(observeRecordedHolder({ pid: 4242 }, linux(files, fails("EPERM")))).toBe("alive");
  expect(observeRecordedHolder({ pid: 4242, ownerScope: HERE, startTime: `linux:${BOOT_A}:900` }, linux(files, fails("EPERM")))).toBe("alive");
  expect(observeRecordedHolder({ pid: 4242, ownerScope: HERE, startTime: `linux:${BOOT_A}:500` }, linux(files, fails("EPERM")))).toBe("gone");
  expect(observeRecordedHolder({ pid: 4242, ownerScope: HERE, startTime: `linux:${BOOT_B}:900` }, linux(files, fails("EPERM")))).toBe("gone");
  // Unreadable identity, another PID space, or a legacy record: the hold stands.
  expect(observeRecordedHolder({ pid: 4242, ownerScope: HERE, startTime: `linux:${BOOT_A}:500` }, linux({}, fails("EPERM")))).toBe("alive");
  expect(observeRecordedHolder({ pid: 4242, ownerScope: { ...HERE, host: "x".repeat(32) }, startTime: `linux:${BOOT_A}:500` }, linux(files, fails("EPERM")))).toBe("alive");
  expect(observeRecordedHolder({ pid: 4242, startTime: `linux:${BOOT_A}:500` }, linux(files, fails("EPERM")))).toBe("alive");
});

test("a signalable PID with a differing creation identity is gone; other errors and malformed PIDs are unknown", () => {
  const files = { "/proc/sys/kernel/random/boot_id": `${BOOT_A}\n`, "/proc/4242/stat": stat(4242, 900) };
  expect(observeRecordedHolder({ pid: 4242, ownerScope: HERE, startTime: `linux:${BOOT_A}:500` }, linux(files, () => true))).toBe("gone");
  expect(observeRecordedHolder({ pid: 4242, ownerScope: HERE, startTime: `linux:${BOOT_A}:900` }, linux(files, () => true))).toBe("alive");
  expect(observeRecordedHolder({ pid: 4242 }, linux(files, fails("EIO")))).toBe("unknown");
  let calls = 0;
  for (const pid of [0, -1, 1.5, "4242", undefined]) {
    expect(observeRecordedHolder({ pid }, linux(files, () => { calls++; return true; }))).toBe("unknown");
  }
  expect(calls).toBe(0);
});

test("a holder PID may be alive unless the kernel says it does not exist", () => {
  expect(holderPidMayBeAlive(4242, { kill: fails("ESRCH") })).toBe(false);
  for (const code of ["EPERM", "EIO", "EINVAL"]) expect(holderPidMayBeAlive(4242, { kill: fails(code) })).toBe(true);
  expect(holderPidMayBeAlive(4242, { kill: () => true })).toBe(true);
  let calls = 0;
  for (const pid of [0, -4242, Number.NaN, 4_000_000_000]) expect(holderPidMayBeAlive(pid, { kill: () => { calls++; return true; } })).toBe(false);
  expect(calls).toBe(0);
});

test("isProcessAlive treats a refused or failed signal as alive and never signals a group", () => {
  const seen: number[] = [];
  kill = spyOn(process, "kill").mockImplementation(((pid: number) => {
    seen.push(pid);
    if (pid === 1) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    if (pid === 2) throw Object.assign(new Error("EIO"), { code: "EIO" });
    throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
  }) as typeof process.kill);
  expect(isProcessAlive(1)).toBe(true);
  expect(isProcessAlive(2)).toBe(true);
  expect(isProcessAlive(3)).toBe(false);
  expect(isProcessAlive(0)).toBe(false);
  expect(isProcessAlive(-3)).toBe(false);
  expect(seen).toEqual([1, 2, 3]);
});

test("every ad-hoc holder probe reads the kernel through the shared rule", () => {
  for (const file of ["src/lab/ledger/store.ts", "src/codex/journal-owner.ts", "src/link/child-binary-cache-fill.mjs", "src/lib/process-control.ts"]) {
    expect(readFileSync(repoPath(file), "utf8")).toContain("holderPidMayBeAlive(");
  }
});

test("an owner stamps its own creation identity and scope, matching the startup record format", () => {
  const files = { "/proc/sys/kernel/random/boot_id": `${BOOT_A}\n`, [`/proc/${process.pid}/stat`]: stat(process.pid, 777) };
  expect(selfHolderIdentity({ platform: "linux", ownScope: HERE, readProcFile: path => files[path] }))
    .toEqual({ startTime: `linux:${BOOT_A}:777`, ownerScope: HERE });
  expect(selfHolderIdentity({ platform: "linux", ownScope: HERE, readProcFile: () => undefined })).toEqual({ ownerScope: HERE });
  expect(samePidSpace(HERE, HERE)).toBe(true);
});

test("a scope no reader could recognise is never stamped; the record gets the unprovable marker instead", () => {
  const unverifiable = { host: "u".repeat(32), network: "n".repeat(32) };
  expect(provableOwnerScope(unverifiable, "linux")).toBeUndefined();
  expect(provableOwnerScope({ host: "u".repeat(32) }, "darwin")).toEqual({ host: "u".repeat(32) });
  expect(provableOwnerScope(HERE, "linux")).toBe(HERE);
  expect(selfHolderIdentity({ platform: "linux", ownScope: unverifiable, readProcFile: () => undefined })).toEqual({ ownerScope: UNPROVABLE_OWNER_SCOPE });
  // A container's own PID namespace without a readable boot cannot match even its writer.
  const bootless = { host: "h".repeat(32), container: "c".repeat(32), pidNamespace: "p".repeat(32) };
  expect(samePidSpace(bootless, bootless)).toBe(false);
  expect(provableOwnerScope(bootless, "linux")).toBeUndefined();
  expect(selfHolderIdentity({ platform: "linux", ownScope: bootless, readProcFile: () => undefined })).toEqual({ ownerScope: UNPROVABLE_OWNER_SCOPE });
});

test("an owner that cannot prove its PID space keeps its hold: ESRCH seen elsewhere never releases it", () => {
  // Each falls back to its own random host digest. Neither is stamped as a scope; both records carry the
  // marker, which no reader matches, so an ESRCH that may come from another PID namespace releases nothing.
  const first = { host: "1".repeat(32) }, second = { host: "2".repeat(32) };
  expect(samePidSpace(first, second)).toBe(false);
  expect(provableOwnerScope(first, "linux")).toBeUndefined();
  const record = { pid: 4242, ...selfHolderIdentity({ platform: "linux", ownScope: first, readProcFile: () => undefined }) };
  expect(record.ownerScope).toEqual(UNPROVABLE_OWNER_SCOPE);
  expect(observeRecordedHolder(record, { ...linux({}, fails("ESRCH")), ownScope: second })).toBe("unknown");
  expect(observeRecordedHolder(record, linux({}, fails("ESRCH")))).toBe("unknown");
  expect(observeRecordedHolder(record, linux({}, fails("EPERM")))).toBe("alive");
});
