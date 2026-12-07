import { expect, test } from "bun:test";
import { fillLockHolderKeeps, fillLockRecord, parseFillLock } from "../../src/link/child-binary-cache-fill.mjs";
import { INIT_PID_NAMESPACE_SCOPE, type ProcessHolderIo } from "../../src/lib/process-holder.mjs";

const BOOT = "0a1b2c3d-1111-4222-8333-444455556666";
const HERE = { host: "h".repeat(32), boot: "b".repeat(32), network: "n".repeat(32), pidNamespace: INIT_PID_NAMESPACE_SCOPE };
const HOUR = 3_600_000, NOW = 10 * HOUR;
const fails = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
const files: Record<string, string> = {
  "/proc/sys/kernel/random/boot_id": `${BOOT}\n`,
  [`/proc/${process.pid}/stat`]: `${process.pid} (fill) S 1 1 1 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 700 0 0\n`,
  "/proc/4242/stat": "4242 (other) S 1 1 1 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 900 0 0\n",
};
const io = (kill: ProcessHolderIo["kill"], extra: Partial<ProcessHolderIo> = {}): ProcessHolderIo =>
  ({ platform: "linux", ownScope: HERE, kill, readProcFile: path => files[path], ...extra });
const identified = (start: string) => `4242.0123456789abcdef\n${JSON.stringify({ s: start, h: HERE.host, b: HERE.boot, p: HERE.pidNamespace })}\n`;

test("a fill lock records its owner's identity within the 256-byte reader limit, after the token older readers read", () => {
  const text = fillLockRecord(`${process.pid}.0123456789abcdef`, io(() => true));
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(256);
  expect(text.split("\n")[0]).toBe(`${process.pid}.0123456789abcdef`);
  expect(parseFillLock(text, NOW)?.identity).toEqual({ startTime: `linux:${BOOT}:700`, ownerScope: { host: HERE.host, boot: HERE.boot, pidNamespace: HERE.pidNamespace } });
  // An owner whose PID space cannot be proven writes a marker this reader never releases, not the older form.
  const unprovable = fillLockRecord("1.ab", io(() => true, { ownScope: { host: "x".repeat(32), network: "n".repeat(32) } }));
  expect(unprovable).toBe('1.ab\n{"u":1}\n');
  const held = parseFillLock(unprovable, NOW - 5 * HOUR)!;
  expect(held.identity).toBeNull();
  expect(fillLockHolderKeeps(held, NOW, io(fails("ESRCH")))).toBe(true);
});

test("an identified holder keeps the lock past an hour while it lives or cannot be signalled", () => {
  const holder = parseFillLock(identified(`linux:${BOOT}:900`), NOW - 5 * HOUR)!;
  expect(fillLockHolderKeeps(holder, NOW, io(() => true))).toBe(true);
  expect(fillLockHolderKeeps(holder, NOW, io(fails("EPERM")))).toBe(true);
  expect(fillLockHolderKeeps(holder, NOW, io(fails("EIO")))).toBe(true);
});

test("an identified holder releases the lock only when gone or its PID names another process", () => {
  expect(fillLockHolderKeeps(parseFillLock(identified(`linux:${BOOT}:900`), NOW)!, NOW, io(fails("ESRCH")))).toBe(false);
  expect(fillLockHolderKeeps(parseFillLock(identified(`linux:${BOOT}:500`), NOW)!, NOW, io(fails("EPERM")))).toBe(false);
});

test("a holder from another PID space, or an unreadable identity line, keeps the lock", () => {
  const foreign = `4242.ab\n${JSON.stringify({ s: `linux:${BOOT}:500`, h: HERE.host, b: HERE.boot, p: "p".repeat(32) })}\n`;
  expect(fillLockHolderKeeps(parseFillLock(foreign, NOW - 5 * HOUR)!, NOW, io(fails("ESRCH")))).toBe(true);
  expect(fillLockHolderKeeps(parseFillLock("4242.ab\n{not json\n", NOW - 5 * HOUR)!, NOW, io(fails("ESRCH")))).toBe(true);
});

test("an older lock keeps its liveness and one-hour rule", () => {
  const legacy = parseFillLock("4242.ab\n", NOW - 2 * HOUR)!;
  expect(legacy.identity).toBeUndefined();
  expect(fillLockHolderKeeps(legacy, NOW, io(() => true))).toBe(false);
  expect(fillLockHolderKeeps({ ...legacy, mtimeMs: NOW - 1000 }, NOW, io(fails("EIO")))).toBe(true);
  expect(fillLockHolderKeeps({ ...legacy, mtimeMs: NOW - 1000 }, NOW, io(fails("ESRCH")))).toBe(false);
});
