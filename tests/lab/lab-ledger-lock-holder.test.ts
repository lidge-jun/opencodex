import { expect, test } from "bun:test";
import { ledgerLockHolderGone } from "../../src/lab/ledger/store";
import { INIT_PID_NAMESPACE_SCOPE, type ProcessHolderIo } from "../../src/lib/process-holder.mjs";

const BOOT = "0a1b2c3d-1111-4222-8333-444455556666";
const HERE = { host: "h".repeat(32), boot: "b".repeat(32), network: "n".repeat(32), pidNamespace: INIT_PID_NAMESPACE_SCOPE };
const fails = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
const files: Record<string, string> = {
  "/proc/sys/kernel/random/boot_id": `${BOOT}\n`,
  "/proc/4242/stat": "4242 (other) S 1 1 1 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 900 0 0\n",
};
const io = (kill: ProcessHolderIo["kill"]): ProcessHolderIo => ({ platform: "linux", ownScope: HERE, kill, readProcFile: path => files[path] });

test("a ledger lock from an older version is released only by ESRCH", () => {
  expect(ledgerLockHolderGone({ pid: 4242 }, io(fails("ESRCH")))).toBe(true);
  for (const code of ["EPERM", "EIO"]) expect(ledgerLockHolderGone({ pid: 4242 }, io(fails(code)))).toBe(false);
});

test("an identified ledger lock holder is gone only by positive evidence in its own PID space", () => {
  expect(ledgerLockHolderGone({ pid: 4242, startTime: `linux:${BOOT}:500`, ownerScope: HERE }, io(fails("EPERM")))).toBe(true);
  expect(ledgerLockHolderGone({ pid: 4242, startTime: `linux:${BOOT}:900`, ownerScope: HERE }, io(fails("EPERM")))).toBe(false);
  // Another PID space: neither ESRCH nor a start time here speaks for that holder.
  const foreign = { ...HERE, pidNamespace: "p".repeat(32) };
  expect(ledgerLockHolderGone({ pid: 4242, startTime: `linux:${BOOT}:500`, ownerScope: foreign }, io(fails("ESRCH")))).toBe(false);
});
