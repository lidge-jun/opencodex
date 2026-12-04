import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withServiceStateLocks } from "../../src/service/state-lock";
import { acquireOwnershipMutationLease, inspectOwnershipMutationLease } from "../../src/service/ownership-mutation-lease.mjs";
import { INIT_PID_NAMESPACE_SCOPE, UNPROVABLE_OWNER_SCOPE, type ProcessHolderIo } from "../../src/lib/process-holder.mjs";

// Recorded holders of the service state lock and the ownership mutation lease, judged with injected
// process IO: a holder is gone only on ESRCH or a differing creation identity in a proven PID space.
const BOOT = "0a1b2c3d-1111-4222-8333-444455556666";
const HERE = { host: "h".repeat(32), boot: "b".repeat(32), network: "n".repeat(32), pidNamespace: INIT_PID_NAMESPACE_SCOPE };
const ELSEWHERE = { ...HERE, pidNamespace: "p".repeat(32) };
const HOLDER = 4242, DELEGATE = 5151;
const INSTANCE = "11111111-1111-4111-8111-111111111111";
const TOKEN = "22222222-2222-4222-8222-222222222222";
const LATER = () => Date.now() + 3_600_000;
const stat = (pid: number, start: number) => `${pid} (p) S 1 1 1 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 ${start} 0 0\n`;
const files: Record<string, string> = {
  "/proc/sys/kernel/random/boot_id": `${BOOT}\n`,
  [`/proc/${process.pid}/stat`]: stat(process.pid, 300),
  [`/proc/${HOLDER}/stat`]: stat(HOLDER, 900),
  [`/proc/${DELEGATE}/stat`]: stat(DELEGATE, 1200),
};
const fails = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
const io = (kill: ProcessHolderIo["kill"], extra: Partial<ProcessHolderIo> = {}): ProcessHolderIo =>
  ({ platform: "linux", ownScope: HERE, kill, readProcFile: path => files[path], ...extra });

const roots: string[] = [];
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });
function statePath(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ocx-owner-lock-")));
  roots.push(root);
  return join(root, "service-state.json");
}
function holdLock(lockPath: string, fields: Record<string, unknown>): void {
  mkdirSync(lockPath, { recursive: true });
  writeFileSync(join(lockPath, `v1-${HOLDER}-${INSTANCE}-${TOKEN}.json`), JSON.stringify({
    version: 1, pid: HOLDER, processInstance: INSTANCE, token: TOKEN, createdAt: 1, ...fields,
  }));
}
const identified = (start: number, scope: object = HERE) => ({ startTime: `linux:${BOOT}:${start}`, ownerScope: scope });

function stateLockTaken(fields: Record<string, unknown>, kill: ProcessHolderIo["kill"], holder = io(kill)): boolean {
  const path = statePath();
  holdLock(`${path}.lock`, fields);
  try {
    withServiceStateLocks([path], () => {}, { waitMs: 0, hooks: { now: LATER, sleep: () => {}, holder } });
    return true;
  } catch (error) {
    expect(String(error)).toContain("another process owns the service state lock");
    return false;
  }
}

function leaseTaken(fields: Record<string, unknown>, kill: ProcessHolderIo["kill"], holder = io(kill)): boolean {
  const path = statePath();
  holdLock(`${path}.mutation.lock`, fields);
  try {
    acquireOwnershipMutationLease([path], { waitMs: 0, now: LATER, sleep: () => {}, holder, isolated: true }).release();
    return true;
  } catch (error) {
    expect((error as { code?: string }).code).toBe("OWNERSHIP_MUTATION_LEASE_BUSY");
    return false;
  }
}

for (const [name, taken] of [["service state lock", stateLockTaken], ["ownership mutation lease", leaseTaken]] as const) {
  test(`${name}: an aged holder that cannot be signalled keeps it while its PID names the recorded process`, () => {
    expect(taken(identified(900), fails("EPERM"))).toBe(false);
  });

  test(`${name}: an aged holder whose PID now names another process is gone, even when it cannot be signalled`, () => {
    expect(taken(identified(500), fails("EPERM"))).toBe(true);
  });

  test(`${name}: ESRCH releases a holder of this PID space, never one of another or an unprovable one`, () => {
    expect(taken(identified(900), fails("ESRCH"))).toBe(true);
    expect(taken(identified(900, ELSEWHERE), fails("ESRCH"))).toBe(false);
    expect(taken({ ownerScope: { ...UNPROVABLE_OWNER_SCOPE } }, fails("ESRCH"))).toBe(false);
  });

  test(`${name}: an older record keeps the ESRCH rule`, () => {
    expect(taken({}, fails("ESRCH"))).toBe(true);
    expect(taken({}, fails("EPERM"))).toBe(false);
    expect(taken({}, fails("EIO"))).toBe(false);
  });
}

test("the state lock records its holder's identity and appears whole: one owner file, no staging left", () => {
  const path = statePath();
  let seen: string[] = [];
  let record: Record<string, unknown> = {};
  withServiceStateLocks([path], () => {
    seen = readdirSync(`${path}.lock`);
    record = JSON.parse(readFileSync(join(`${path}.lock`, seen[0]!), "utf8"));
  }, { hooks: { holder: io(() => true) } });
  expect(seen).toHaveLength(1);
  expect(record).toMatchObject({ pid: process.pid, startTime: `linux:${BOOT}:300`, ownerScope: HERE });
  expect(existsSync(`${path}.lock`)).toBe(false);
  expect(readdirSync(join(path, "..")).filter(name => name.includes("staging"))).toEqual([]);
});

test("a young empty lock directory left by an older writer is not taken over", () => {
  const path = statePath();
  mkdirSync(`${path}.lock`);
  expect(() => withServiceStateLocks([path], () => {}, { waitMs: 0, hooks: { sleep: () => {}, holder: io(() => true) } }))
    .toThrow(/another process owns the service state lock/);
});

test("the lease records its holder's and delegate's identities; a live delegate keeps it after the holder is gone", () => {
  const path = statePath();
  const lease = acquireOwnershipMutationLease([path], { holder: io(() => true) });
  lease.addDelegate(DELEGATE);
  const lockPath = `${path}.mutation.lock`;
  const record = JSON.parse(readFileSync(join(lockPath, readdirSync(lockPath)[0]!), "utf8")) as Record<string, unknown>;
  expect(record).toMatchObject({ pid: process.pid, startTime: `linux:${BOOT}:300`, ownerScope: HERE, delegatePid: DELEGATE, delegateStartTime: `linux:${BOOT}:1200` });
  lease.release();
  // A recorded lease whose holder is gone, judged by its delegate.
  const delegateLive = { ...identified(500), delegatePid: DELEGATE, delegateStartTime: `linux:${BOOT}:1200` };
  expect(leaseTaken(delegateLive, fails("EPERM"))).toBe(false);
  expect(leaseTaken({ ...delegateLive, delegateStartTime: `linux:${BOOT}:1100` }, fails("EPERM"))).toBe(true);
  const holder = inspectOwnershipMutationLease([path], { holder: io(fails("EPERM")) });
  expect(holder).toBeNull();
});
