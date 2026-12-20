import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withServiceStateLocks } from "../../src/service/state-lock";
import { acquireOwnershipMutationLease, inspectOwnershipMutationLease } from "../../src/service/ownership-mutation-lease.mjs";
import { INIT_PID_NAMESPACE_SCOPE, UNPROVABLE_OWNER_SCOPE, type ProcessHolderIo } from "../../src/lib/process-holder.mjs";
import { publishOwnerDirectory } from "../../src/lib/owner-directory.mjs";

// Recorded holders of the service state lock and the ownership mutation lease, judged with injected
// process IO: a holder is gone only on ESRCH or a differing creation identity in a proven PID space.
const BOOT = "0a1b2c3d-1111-4222-8333-444455556666";
const HERE = { host: "h".repeat(32), boot: "b".repeat(32), network: "n".repeat(32), pidNamespace: INIT_PID_NAMESPACE_SCOPE };
const ELSEWHERE = { ...HERE, pidNamespace: "p".repeat(32) };
// Fixture PIDs, never this process's own (its identity is read from the same injected procfs).
const fixturePid = (pid: number) => (pid === process.pid ? pid + 2 : pid);
const HOLDER = fixturePid(4242), DELEGATE = fixturePid(5151);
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
/** A held lock: `v2` with its holder's identity (this version's format), `v1` without (an older writer's). */
function holdLock(lockPath: string, fields: Record<string, unknown>, body?: string): void {
  const version = fields.ownerScope === undefined ? 1 : 2;
  mkdirSync(lockPath, { recursive: true });
  writeFileSync(join(lockPath, `v${version}-${HOLDER}-${INSTANCE}-${TOKEN}.json`), body ?? JSON.stringify({
    version, pid: HOLDER, processInstance: INSTANCE, token: TOKEN, createdAt: 1, ...fields,
  }));
}
const identified = (start: number, scope: object = HERE) => ({ startTime: `linux:${BOOT}:${start}`, ownerScope: scope });

function stateLockTaken(fields: Record<string, unknown>, kill: ProcessHolderIo["kill"], body?: string): boolean {
  const path = statePath();
  holdLock(`${path}.lock`, fields, body);
  try {
    withServiceStateLocks([path], () => {}, { waitMs: 0, hooks: { now: LATER, sleep: () => {}, holder: io(kill) } });
    return true;
  } catch (error) {
    expect(String(error)).toContain("another process owns the service state lock");
    return false;
  }
}

function leaseTaken(fields: Record<string, unknown>, kill: ProcessHolderIo["kill"], body?: string): boolean {
  const path = statePath();
  holdLock(`${path}.mutation.lock`, fields, body);
  try {
    acquireOwnershipMutationLease([path], { waitMs: 0, now: LATER, sleep: () => {}, holder: io(kill), isolated: true }).release();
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

  test(`${name}: an identified owner file that cannot be read keeps it, even when its PID is unused`, () => {
    expect(taken({ ownerScope: HERE }, fails("ESRCH"), "{not json")).toBe(false);
  });
}

test("the state lock records its holder's identity in a v2 owner file older readers do not parse, and appears whole", () => {
  const path = statePath();
  let seen: string[] = [];
  let record: Record<string, unknown> = {};
  withServiceStateLocks([path], () => {
    seen = readdirSync(`${path}.lock`);
    record = JSON.parse(readFileSync(join(`${path}.lock`, seen[0]!), "utf8"));
  }, { hooks: { holder: io(() => true) } });
  expect(seen).toHaveLength(1);
  expect(seen[0]).toMatch(/^v2-/);
  // The owner-file pattern every older reader uses to find a holder it may reclaim.
  expect(/^v1-([1-9][0-9]*)-[0-9a-f-]+-[0-9a-f-]+[.]json$/i.test(seen[0]!)).toBe(false);
  expect(record).toMatchObject({ version: 2, pid: process.pid, startTime: `linux:${BOOT}:300`, ownerScope: HERE });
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
  expect(record).toMatchObject({ version: 2, pid: process.pid, startTime: `linux:${BOOT}:300`, ownerScope: HERE, delegatePid: DELEGATE, delegateStartTime: `linux:${BOOT}:1200` });
  expect(readdirSync(lockPath)[0]).toMatch(/^v2-/);
  lease.release();
  // A recorded lease whose holder is gone, judged by its delegate.
  const delegateLive = { ...identified(500), delegatePid: DELEGATE, delegateStartTime: `linux:${BOOT}:1200` };
  expect(leaseTaken(delegateLive, fails("EPERM"))).toBe(false);
  expect(leaseTaken({ ...delegateLive, delegateStartTime: `linux:${BOOT}:1100` }, fails("EPERM"))).toBe(true);
  const holder = inspectOwnershipMutationLease([path], { holder: io(fails("EPERM")) });
  expect(holder).toBeNull();
});

test("a staging directory abandoned for an hour is removed by the next publication; a recent one is left", () => {
  const path = join(statePath(), "..", "x.lock");
  const stale = `${path}.11111111-2222-4333-8444-555555555555.staging`;
  const recent = `${path}.66666666-7777-4888-8999-aaaaaaaaaaaa.staging`;
  for (const dir of [stale, recent]) { mkdirSync(dir); writeFileSync(join(dir, "v2-1-a-b.json"), "{}"); }
  const hourAgo = (Date.now() - 2 * 3_600_000) / 1000;
  utimesSync(stale, hourAgo, hourAgo);
  expect(publishOwnerDirectory(path, "v2-2-c-d.json", "{}\n")).toBe(true);
  expect(existsSync(stale)).toBe(false);
  expect(existsSync(recent)).toBe(true);
  expect(readdirSync(path)).toEqual(["v2-2-c-d.json"]);
  expect(publishOwnerDirectory(path, "v2-3-e-f.json", "{}\n")).toBe(false);
});

/** Windows refuses to move a directory while another process holds a handle inside it (a scanner reading the new owner file). */
function refusedRename(code: string, times: number, renames: string[]) {
  let left = times;
  return (from: string, to: string) => {
    renames.push(to);
    if (left-- > 0) throw Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
    renameSync(from, to);
  };
}

test("Windows: a rename refused for a moment is retried, and the lock appears whole", () => {
  const path = join(statePath(), "..", "w.lock");
  const renames: string[] = [], sleeps: number[] = [];
  expect(publishOwnerDirectory(path, "v2-2-c-d.json", "{}\n", Date.now(), {
    platform: "win32", rename: refusedRename("EPERM", 2, renames), sleep: ms => { sleeps.push(ms); },
  })).toBe(true);
  expect(renames.length).toBe(3);
  expect(sleeps.length).toBe(2);
  expect(readdirSync(path)).toEqual(["v2-2-c-d.json"]);
  expect(readdirSync(join(path, "..")).filter(name => name.endsWith(".staging"))).toEqual([]);
});

test("Windows: a rename that stays refused fails within its budget and leaves nothing behind", () => {
  const path = join(statePath(), "..", "w.lock");
  const sleeps: number[] = [];
  expect(() => publishOwnerDirectory(path, "v2-2-c-d.json", "{}\n", Date.now(), {
    platform: "win32", rename: refusedRename("EACCES", 1_000, []), sleep: ms => { sleeps.push(ms); },
  })).toThrow("EACCES");
  expect(sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(3_000);
  expect(existsSync(path)).toBe(false);
  expect(readdirSync(join(path, "..")).filter(name => name.endsWith(".staging"))).toEqual([]);
});

test("Windows: a lock that appears while the rename is retried is never replaced", () => {
  const path = join(statePath(), "..", "w.lock");
  let rival = false;
  expect(publishOwnerDirectory(path, "v2-2-c-d.json", "{}\n", Date.now(), {
    platform: "win32",
    rename: () => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); },
    sleep: () => { if (!rival) { rival = true; mkdirSync(path); writeFileSync(join(path, "v2-9-x-y.json"), "{}"); } },
  })).toBe(false);
  expect(readdirSync(path)).toEqual(["v2-9-x-y.json"]);
});

/** #9840: a home where Windows keeps refusing every directory rename, while files still move. */
function directoryRenameRefused(code: string, renames: string[]) {
  return (from: string, to: string) => {
    renames.push(to);
    if (lstatSync(from).isDirectory()) throw Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
    renameSync(from, to);
  };
}

test("Windows: a home that keeps refusing directory renames gets the lock in place, its owner file whole (#9840)", () => {
  for (const code of ["EPERM", "EACCES"]) {
    const path = join(statePath(), "..", `w-${code}.lock`);
    const renames: string[] = [], sleeps: number[] = [];
    expect(publishOwnerDirectory(path, "v2-2-c-d.json", "{\"pid\":2}\n", Date.now(), {
      platform: "win32", rename: directoryRenameRefused(code, renames), sleep: ms => { sleeps.push(ms); },
    })).toBe(true);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(3_000);
    expect(readdirSync(path)).toEqual(["v2-2-c-d.json"]);
    expect(readFileSync(join(path, "v2-2-c-d.json"), "utf8")).toBe("{\"pid\":2}\n");
    // The owner file arrived by one file rename into the new directory, never written there piecemeal.
    expect(renames.at(-1)).toBe(join(path, "v2-2-c-d.json"));
    expect(readdirSync(join(path, "..")).filter(name => name.endsWith(".staging"))).toEqual([]);
    // A second writer still finds the lock held.
    expect(publishOwnerDirectory(path, "v2-3-e-f.json", "{}\n", Date.now(), {
      platform: "win32", rename: directoryRenameRefused(code, []), sleep: () => {},
    })).toBe(false);
    expect(readdirSync(path)).toEqual(["v2-2-c-d.json"]);
  }
});

test("a refused rename elsewhere, and any other error on Windows, is not retried", () => {
  for (const [platform, code] of [["linux", "EPERM"], ["win32", "ENOENT"]] as const) {
    const path = join(statePath(), "..", "w.lock");
    const renames: string[] = [];
    expect(() => publishOwnerDirectory(path, "v2-2-c-d.json", "{}\n", Date.now(), {
      platform, rename: refusedRename(code, 1_000, renames), sleep: () => {},
    })).toThrow(code);
    expect(renames.length).toBe(1);
  }
});
