import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireDesktopRestartLock, releaseDesktopRestartLock, transferDesktopRestartLock, type DesktopRestartLockIo,
} from "../../src/codex/desktop-app/lock";
import { INIT_PID_NAMESPACE_SCOPE, type ProcessHolderIo } from "../../src/lib/process-holder.mjs";

const BOOT = "0a1b2c3d-1111-4222-8333-444455556666";
const HERE = { host: "h".repeat(32), boot: "b".repeat(32), network: "n".repeat(32), pidNamespace: INIT_PID_NAMESPACE_SCOPE };
const SELF = 999, HOLDER = 4242, CHILD = 5151, NOW = 10_000_000;
const fails = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
const stat = (pid: number, start: number) => `${pid} (p) S 1 1 1 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 ${start} 0 0\n`;
const files: Record<string, string> = {
  "/proc/sys/kernel/random/boot_id": `${BOOT}\n`,
  [`/proc/${SELF}/stat`]: stat(SELF, 300), [`/proc/${HOLDER}/stat`]: stat(HOLDER, 900), [`/proc/${CHILD}/stat`]: stat(CHILD, 1200),
};

const roots: string[] = [];
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });

function setup(record?: Record<string, unknown>, kill: ProcessHolderIo["kill"] = fails("EPERM")): DesktopRestartLockIo {
  const root = mkdtempSync(join(tmpdir(), "ocx-desktop-lock-"));
  roots.push(root);
  const lockPath = join(root, "desktop-restart.lock");
  if (record) writeFileSync(lockPath, JSON.stringify(record));
  return { lockPath, now: () => NOW, pid: SELF, holder: { platform: "linux", ownScope: HERE, kill, readProcFile: path => files[path] } };
}
const read = (io: DesktopRestartLockIo) => JSON.parse(readFileSync(io.lockPath!, "utf8")) as Record<string, unknown>;

test("a recent lock whose owner cannot be signalled is held, not cleared", () => {
  const io = setup({ ownerPid: HOLDER, createdAtMs: NOW - 1_000 });
  expect(acquireDesktopRestartLock(io)).toEqual({ acquired: false, heldBy: HOLDER });
});

test("a lock that records its owner's identity is not evicted by age while that owner lives", () => {
  const io = setup({ ownerPid: HOLDER, createdAtMs: NOW - 3_600_000, startTime: `linux:${BOOT}:900`, ownerScope: HERE });
  expect(acquireDesktopRestartLock(io)).toEqual({ acquired: false, heldBy: HOLDER });
});

test("a lock is cleared when its owner is gone or its PID names another process", () => {
  expect(acquireDesktopRestartLock(setup({ ownerPid: HOLDER, createdAtMs: NOW - 1_000, startTime: `linux:${BOOT}:500`, ownerScope: HERE }))).toMatchObject({ acquired: true });
  expect(acquireDesktopRestartLock(setup({ ownerPid: HOLDER, createdAtMs: NOW - 1_000, ownerScope: HERE }, fails("ESRCH")))).toMatchObject({ acquired: true });
  // A lock written by an older version keeps its age bound.
  expect(acquireDesktopRestartLock(setup({ ownerPid: HOLDER, createdAtMs: NOW - 3_600_000 }))).toMatchObject({ acquired: true });
});

test("a record from another PID space naming this PID is not taken as reentrant", () => {
  const io = setup({ ownerPid: SELF, createdAtMs: NOW - 1_000, ownerScope: { ...HERE, pidNamespace: "p".repeat(32) } }, () => true);
  expect(acquireDesktopRestartLock(io)).toEqual({ acquired: false, heldBy: SELF });
  releaseDesktopRestartLock(io);
  expect(read(io).ownerPid).toBe(SELF);
});

test("acquire and transfer record the holder's own identity", () => {
  const io = setup();
  expect(acquireDesktopRestartLock(io)).toMatchObject({ acquired: true });
  expect(read(io)).toMatchObject({ ownerPid: SELF, startTime: `linux:${BOOT}:300`, ownerScope: HERE });
  expect(acquireDesktopRestartLock(io)).toMatchObject({ acquired: true });
  expect(transferDesktopRestartLock(CHILD, io)).toBe(true);
  expect(read(io)).toMatchObject({ ownerPid: CHILD, startTime: `linux:${BOOT}:1200`, ownerScope: HERE });
  const child = { ...io, pid: CHILD };
  expect(acquireDesktopRestartLock(child)).toMatchObject({ acquired: true });
  releaseDesktopRestartLock(child);
  expect(() => readFileSync(io.lockPath!)).toThrow();
});

test("a helper whose identity cannot be read is never handed the lock, and a scoped record never names a process by number", () => {
  const io = setup();
  expect(acquireDesktopRestartLock(io)).toMatchObject({ acquired: true });
  expect(transferDesktopRestartLock(7777, io)).toBe(false);
  expect(read(io)).toMatchObject({ ownerPid: SELF, startTime: `linux:${BOOT}:300`, ownerScope: HERE });
  // A scoped record without a creation identity never names a process by its number alone.
  const scopedOnly = setup({ ownerPid: SELF, createdAtMs: NOW - 1_000, ownerScope: HERE }, () => true);
  expect(acquireDesktopRestartLock(scopedOnly)).toEqual({ acquired: false, heldBy: SELF });
  // Nor is it evicted by age while that PID lives: only ESRCH in its own PID space releases it.
  const agedScopedOnly = setup({ ownerPid: HOLDER, createdAtMs: NOW - 3_600_000, ownerScope: HERE });
  expect(acquireDesktopRestartLock(agedScopedOnly)).toEqual({ acquired: false, heldBy: HOLDER });
});

test("a process that cannot prove its own identity takes no lock at all, and never writes the older form", () => {
  const io = setup();
  const blind = { ...io, holder: { ...io.holder!, ownScope: { host: "u".repeat(32) } } };
  expect(acquireDesktopRestartLock(blind)).toEqual({ acquired: false, heldBy: 0, reason: "identity_unavailable" });
  expect(() => readFileSync(io.lockPath!)).toThrow();
  const noStart = { ...io, holder: { ...io.holder!, readProcFile: () => undefined } };
  expect(acquireDesktopRestartLock(noStart)).toEqual({ acquired: false, heldBy: 0, reason: "identity_unavailable" });
});

test("an older record naming this PID is not taken as reentrant; its age bound still releases it", () => {
  const recent = setup({ ownerPid: SELF, createdAtMs: NOW - 1_000 }, () => true);
  expect(acquireDesktopRestartLock(recent)).toEqual({ acquired: false, heldBy: SELF });
  const aged = setup({ ownerPid: SELF, createdAtMs: NOW - 3_600_000 }, () => true);
  expect(acquireDesktopRestartLock(aged)).toMatchObject({ acquired: true });
  expect(read(aged)).toMatchObject({ ownerPid: SELF, startTime: `linux:${BOOT}:300`, ownerScope: HERE });
});
