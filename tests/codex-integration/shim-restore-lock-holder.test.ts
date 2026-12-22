import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reclaimStaleRestoreLock, tryAcquireShimRestoreLock } from "../../src/codex/shim-restore-lock";
import { INIT_PID_NAMESPACE_SCOPE, type ProcessHolderIo } from "../../src/lib/process-holder.mjs";

const BOOT = "0a1b2c3d-1111-4222-8333-444455556666";
const HERE = { host: "h".repeat(32), boot: "b".repeat(32), network: "n".repeat(32), pidNamespace: INIT_PID_NAMESPACE_SCOPE };
const fails = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
const files = { "/proc/sys/kernel/random/boot_id": `${BOOT}\n`, "/proc/4242/stat": "4242 (other) S 1 1 1 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 900 0 0\n" };
const io = (kill: ProcessHolderIo["kill"]): ProcessHolderIo => ({ platform: "linux", ownScope: HERE, kill, readProcFile: path => files[path as keyof typeof files] });

const roots: string[] = [];
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });

/** An aged lock with one owner record, as a crashed or reused-PID owner leaves it. */
function agedLock(fields: Record<string, unknown> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "ocx-shim-holder-"));
  roots.push(root);
  const path = join(root, "codex-shim.autorestore.lock");
  mkdirSync(path);
  const token = "4242-1-owner";
  const owner = join(path, `${token}.json`);
  writeFileSync(owner, JSON.stringify({ version: 1, token, pid: 4242, createdAt: Date.now() - 3_600_000, ...fields }) + "\n");
  const old = new Date(Date.now() - 3_600_000);
  utimesSync(owner, old, old);
  return path;
}

test("an aged lock whose owner cannot be signalled is never reclaimed", () => {
  for (const code of ["EPERM", "EIO"]) {
    const path = agedLock();
    expect(reclaimStaleRestoreLock(path, undefined, io(fails(code)))).toBe(false);
    expect(readdirSync(path)).toHaveLength(1);
  }
});

test("an aged lock is reclaimed when its owner is gone or its PID names another process", () => {
  const legacy = agedLock();
  expect(reclaimStaleRestoreLock(legacy, undefined, io(fails("ESRCH")))).toBe(true);
  expect(existsSync(legacy)).toBe(false);
  const reused = agedLock({ startTime: `linux:${BOOT}:500`, ownerScope: HERE });
  expect(reclaimStaleRestoreLock(reused, undefined, io(fails("EPERM")))).toBe(true);
  expect(existsSync(reused)).toBe(false);
});

test("the same owner, an unreadable identity or another PID space keeps the lock", () => {
  for (const fields of [
    { startTime: `linux:${BOOT}:900`, ownerScope: HERE },
    { startTime: `linux:${BOOT}:500`, ownerScope: { ...HERE, pidNamespace: "p".repeat(32) } },
  ]) {
    const path = agedLock(fields);
    expect(reclaimStaleRestoreLock(path, undefined, io(() => true))).toBe(false);
    expect(readdirSync(path)).toHaveLength(1);
  }
  const otherSpace = agedLock({ ownerScope: { ...HERE, pidNamespace: "p".repeat(32) } });
  expect(reclaimStaleRestoreLock(otherSpace, undefined, io(fails("ESRCH")))).toBe(false);
  const unreadable = agedLock({ startTime: `linux:${BOOT}:500`, ownerScope: HERE });
  expect(reclaimStaleRestoreLock(unreadable, undefined, { ...io(fails("EPERM")), readProcFile: () => undefined })).toBe(false);
});

test("a malformed identity field makes the record unreadable, which keeps the lock", () => {
  const path = agedLock({ startTime: 12, ownerScope: HERE });
  expect(reclaimStaleRestoreLock(path, undefined, io(fails("ESRCH")))).toBe(false);
});

test("an acquired lock records the owner's identity", () => {
  const lock = tryAcquireShimRestoreLock();
  expect(lock).not.toBeNull();
  try {
    const dir = join(process.env.OPENCODEX_HOME!, "codex-shim.autorestore.lock");
    const [entry] = readdirSync(dir);
    const record = JSON.parse(readFileSync(join(dir, entry!), "utf8")) as { pid: number; ownerScope?: unknown };
    expect(record.pid).toBe(process.pid);
    expect(typeof record.ownerScope).toBe("object");
  } finally { lock!.release(); }
});
