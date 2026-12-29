import { afterEach, beforeEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as atomicWrite from "../../src/config/atomic-write";
import { startIdentityOf } from "../../src/lib/process-holder.mjs";
import { acquireSpendLedgerServerLifecycle } from "../../src/server/index/spend-ledger-lifecycle";
import * as descriptor from "../../src/runtime/home-lease-descriptor";
import { spawnOwnedProcess } from "../../src/runtime/owned-processes";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { SPAWN_BUDGET_MS } from "../helpers/test-budget";

// Every case records real child processes, and some wait out the sweep's one second deadline.
setDefaultTimeout(SPAWN_BUDGET_MS);

type State = ReturnType<typeof descriptor.observeHolder>;
type Row = { pid: number; homeId: string; writerEpoch: number; ownerScope: object; ownerPid: number; ownerStartId: string };

let home: string;
let previousHome: string | undefined;
let previousOptOut: string | undefined;
const spawned: ReturnType<typeof Bun.spawn>[] = [];
const restores: Array<() => void> = [];
beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-child-recovery-"));
  process.env.OPENCODEX_HOME = home;
  previousOptOut = process.env.OPENCODEX_DISABLE_ORPHAN_CLEANUP;
  delete process.env.OPENCODEX_DISABLE_ORPHAN_CLEANUP;
});
afterEach(async () => {
  for (const restore of restores.splice(0).reverse()) restore();
  for (const child of spawned.splice(0)) {
    child.kill("SIGKILL");
    await child.exited;
  }
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  if (previousOptOut !== undefined) process.env.OPENCODEX_DISABLE_ORPHAN_CLEANUP = previousOptOut;
  removeTreeWithRetry(home);
});

const registry = () => join(home, "owned-processes.json");
const rows = () => (JSON.parse(readFileSync(registry(), "utf8")) as { children: Row[] }).children;
const sleeper = () => {
  const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 90000)"]);
  spawned.push(child);
  return child;
};
const launch = () => spawnOwnedProcess("cli", sleeper);

function serve(): void {
  const lifecycle = acquireSpendLedgerServerLifecycle(home);
  restores.push(() => lifecycle.release());
}

/** Live children in the registry of a server that is gone, as a crash leaves them. */
async function orphans(count: number, edit: (row: Row) => Row = row => row): Promise<number[]> {
  // This process records the children, so name a process that has really exited as their owner.
  const owner = sleeper();
  const ownerStartId = startIdentityOf(owner.pid)!;
  expect(ownerStartId).toBeString();
  owner.kill("SIGKILL");
  await owner.exited;
  const lifecycle = acquireSpendLedgerServerLifecycle(home);
  try { for (let i = 0; i < count; i++) launch(); }
  finally { lifecycle.release(); }
  const children = rows().map(row => edit({ ...row, ownerPid: owner.pid, ownerStartId }));
  writeFileSync(registry(), JSON.stringify({ schema: 1, children }));
  return children.map(row => row.pid);
}

/** Decide what the OS reports about chosen children. Every other holder is observed for real. */
function observe(stateOf: (pid: number) => State | undefined): void {
  const real = descriptor.observeHolder;
  const spy = spyOn(descriptor, "observeHolder").mockImplementation(holder => stateOf(holder.pid) ?? real(holder));
  restores.push(() => spy.mockRestore());
}

/** The first state is the sweep's own observation, which lets it signal the child. The rest follow the signal. */
async function expectRetired(states: State[], last: State): Promise<void> {
  const [pid] = await orphans(1);
  observe(observed => observed === pid ? states.shift() ?? last : undefined);
  serve();
  expect(rows()).toEqual([]);
  const child = launch();
  expect(rows().map(row => row.pid)).toEqual([child.pid]);
}

test("an exit proved once stays proved when the reaped PID then reads as unknown", async () => {
  await expectRetired(["running", "exited"], "unknown");
});

test("an unknown state while a signalled child is reaped does not end the wait for its exit", async () => {
  await expectRetired(["running", "unknown", "unknown"], "exited");
});

test("launches resume after a late exit only when every unconfirmed child is proved exited", async () => {
  const [first, second] = await orphans(2) as [number, number];
  const states = new Map<number, State>([[first, "running"], [second, "running"]]);
  observe(pid => states.get(pid));
  serve(); // Both outlast the sweep's deadline.
  const recorded = readFileSync(registry(), "utf8");
  let launches = 0;
  const refused = (message: string) => {
    expect(() => spawnOwnedProcess("cli", () => { launches++; return sleeper(); })).toThrow(message);
    expect(launches).toBe(0);
  };
  refused("unconfirmed");
  states.set(first, "exited");
  refused("unconfirmed");
  states.set(second, "unknown");
  refused("unconfirmed");
  expect(readFileSync(registry(), "utf8")).toBe(recorded);

  states.set(second, "exited");
  writeFileSync(registry(), '{"schema":1,"children":[]}');
  refused("replaced");
  writeFileSync(registry(), recorded);

  const child = spawnOwnedProcess("cli", () => {
    expect(rows()).toEqual([]); // The records are gone before anything starts.
    return sleeper();
  });
  expect(rows().map(row => row.pid)).toEqual([child.pid]);
  launch();
  expect(rows()).toHaveLength(2);
});

/** One child's exit is seen by a refused attempt. Its reused PID is unreadable by the time the other one exits. */
async function expectExitRemembered(exitsFirst: 0 | 1): Promise<void> {
  const pids = await orphans(2) as [number, number];
  const early = pids[exitsFirst];
  const late = pids[1 - exitsFirst]!;
  const states = new Map<number, State>([[early, "running"], [late, "running"]]);
  observe(pid => states.get(pid));
  serve();
  const recorded = readFileSync(registry(), "utf8");
  states.set(early, "exited");
  expect(launch).toThrow("unconfirmed");
  states.set(early, "unknown");
  expect(launch).toThrow("unconfirmed");
  expect(readFileSync(registry(), "utf8")).toBe(recorded);
  states.set(late, "exited");
  const child = launch();
  expect(rows().map(row => row.pid)).toEqual([child.pid]);
}

test("a refused launch attempt remembers the exit of a child recorded before a running one", async () => {
  await expectExitRemembered(0);
});

test("a refused launch attempt remembers the exit of a child recorded after a running one", async () => {
  await expectExitRemembered(1);
});

test("a failed registry rewrite refuses the launch and a retry still knows the proved exit", async () => {
  const [pid] = await orphans(1);
  let state: State = "running";
  observe(observed => observed === pid ? state : undefined);
  serve();
  const recorded = readFileSync(registry(), "utf8");
  state = "exited";
  const write = spyOn(atomicWrite, "atomicWriteFileNoFollow").mockImplementationOnce(() => { throw new Error("disk full"); });
  restores.push(() => write.mockRestore());
  let launches = 0;
  expect(() => spawnOwnedProcess("cli", () => { launches++; return sleeper(); })).toThrow("disk full");
  expect(launches).toBe(0);
  expect(readFileSync(registry(), "utf8")).toBe(recorded);
  state = "unknown";
  const child = launch();
  expect(rows().map(row => row.pid)).toEqual([child.pid]);
});

/** This server has no authority over the record, so even a proved exit must not retire it. */
async function expectNeverRetired(edit: (row: Row) => Row): Promise<void> {
  const [pid] = await orphans(1, edit);
  let state: State = "running";
  observe(observed => observed === pid ? state : undefined);
  const recorded = readFileSync(registry(), "utf8");
  serve();
  const child = spawned.find(candidate => candidate.pid === pid)!;
  expect(child.exitCode ?? child.signalCode).toBeNull();
  child.kill("SIGKILL");
  await child.exited;
  state = "exited";
  let launches = 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(() => spawnOwnedProcess("cli", () => { launches++; return sleeper(); })).toThrow("unconfirmed");
  }
  expect(launches).toBe(0);
  expect(readFileSync(registry(), "utf8")).toBe(recorded);
}
const servingEpoch = () => (JSON.parse(readFileSync(join(home, "home-lease.json"), "utf8")) as { writerEpoch: number }).writerEpoch;

test("a record from another home keeps launches suspended after its process exits", async () => {
  await expectNeverRetired(row => ({ ...row, homeId: "another-home" }));
});

test("a record from another PID space keeps launches suspended after its process exits", async () => {
  await expectNeverRetired(row => ({ ...row, ownerScope: { ...row.ownerScope, host: "another-host" } }));
});

test("a record from the current writer epoch keeps launches suspended after its process exits", async () => {
  await expectNeverRetired(row => ({ ...row, writerEpoch: row.writerEpoch + 1 }));
  expect(rows().map(row => row.writerEpoch)).toEqual([servingEpoch()]);
});

test("a record from a later writer epoch keeps launches suspended after its process exits", async () => {
  await expectNeverRetired(row => ({ ...row, writerEpoch: row.writerEpoch + 2 }));
  expect(rows().map(row => row.writerEpoch)).toEqual([servingEpoch() + 1]);
});
