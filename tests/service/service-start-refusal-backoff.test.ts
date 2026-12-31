import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchCommand, type CliDispatchDeps } from "../../src/cli/dispatch";
import { startupOwnershipRefusal } from "../../src/cli/start-owner-fence";
import { clientStartupRefusalMessage } from "../../src/client/state";
import { getPidPath, getRuntimePortPath } from "../../src/config/process-state";
import { interfaceAddresses } from "../../src/server/interface-addresses";
import {
  SERVICE_REFUSAL_BACKOFF, isPacedStartRefusal, serviceRefusalDelayMs, waitBeforeServiceRefusalExit,
} from "../../src/service/start-refusal-backoff";
import { serviceRefusalStateFile, waitBeforeRefusedServiceExit } from "../../src/service/start-refusal-pacing.mjs";

// A service start refused for ownership is restarted by its service manager within seconds; the refused
// process paces that loop by waiting before it exits.
const roots: string[] = [];
const savedService = process.env.OCX_SERVICE;
const savedHome = process.env.OPENCODEX_HOME;
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
  if (savedService === undefined) delete process.env.OCX_SERVICE; else process.env.OCX_SERVICE = savedService;
  if (savedHome === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = savedHome;
});
function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "ocx-refusal-backoff-"));
  roots.push(root);
  return root;
}

test("consecutive refusals wait 5 s, then twice as long each time, up to 15 minutes", () => {
  let state = null as { count: number; lastAt: number } | null;
  const waits: number[] = [];
  let now = 1_000_000;
  for (let i = 0; i < 10; i++) {
    const { delayMs, next } = serviceRefusalDelayMs(state, now);
    waits.push(delayMs);
    state = next;
    now += delayMs + 5_000;
  }
  expect(waits.slice(0, 4)).toEqual([5_000, 10_000, 20_000, 40_000]);
  expect(waits.at(-1)).toBe(SERVICE_REFUSAL_BACKOFF.maxMs);
  // At the cap a day holds about 96 attempts instead of about 17,000.
  expect(Math.floor(86_400_000 / (SERVICE_REFUSAL_BACKOFF.maxMs + 5_000))).toBeLessThan(100);
});

test("a refusal an hour after the previous one starts again from the first step", () => {
  expect(serviceRefusalDelayMs({ count: 9, lastAt: 0 }, SERVICE_REFUSAL_BACKOFF.resetAfterMs).delayMs).toBe(5_000);
  expect(serviceRefusalDelayMs({ count: 9, lastAt: 0 }, 60_000).delayMs).toBe(SERVICE_REFUSAL_BACKOFF.maxMs);
});

test("the wait is recorded, logged once, and still happens when the record cannot be written", async () => {
  const path = join(scratch(), "service-start-refusals.json");
  const slept: number[] = [];
  const lines: string[] = [];
  const io = { path, now: () => 1_000, sleep: async (ms: number) => { slept.push(ms); }, log: (line: string) => { lines.push(line); } };
  await waitBeforeServiceRefusalExit(io);
  await waitBeforeServiceRefusalExit(io);
  expect(slept).toEqual([5_000, 10_000]);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ count: 2, lastAt: 1_000 });
  expect(lines).toHaveLength(2);
  expect(lines[1]).toContain("waiting 10s");
  // A parent that is a file: the record cannot be written, so every such attempt waits the longest step.
  const blocker = join(scratch(), "blocker");
  writeFileSync(blocker, "");
  for (let i = 0; i < 2; i++) await waitBeforeServiceRefusalExit({ ...io, path: join(blocker, "service-start-refusals.json") });
  expect(slept.slice(-2)).toEqual([SERVICE_REFUSAL_BACKOFF.maxMs, SERVICE_REFUSAL_BACKOFF.maxMs]);
  await waitBeforeServiceRefusalExit({
    ...io, path: join(blocker, "service-start-refusals.json"), refusal: startupOwnershipRefusal("address-unavailable"),
    startAddressesFn: () => ["192.0.2.77"], interfaceAddressesFn: () => ["192.0.2.77"],
  });
  expect(slept.at(-1)).toBe(900_000);
});

test("the Node launcher keeps the same record without the config module", async () => {
  const root = scratch(), path = serviceRefusalStateFile(root), slept: number[] = [];
  const io = { path, now: () => 1_000, sleep: async (ms: number) => { slept.push(ms); }, log: () => {} };
  await waitBeforeRefusedServiceExit(io);
  await waitBeforeServiceRefusalExit(io);
  await waitBeforeRefusedServiceExit(io);
  expect(slept).toEqual([5_000, 10_000, 20_000]);
  expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ count: 3, lastAt: 1_000 });
  expect(readdirSync(root)).toEqual(["service-start-refusals.json"]);
  await waitBeforeRefusedServiceExit({ ...io, path: join(path, "service-start-refusals.json") });
  expect(slept.at(-1)).toBe(SERVICE_REFUSAL_BACKOFF.maxMs);
});

/** The fourth refusal in a row, so its full wait is 40 s; `arrivesAfter` is when 192.0.2.77 gets an interface. */
async function addressWait(refusal: string, arrivesAfter: number, startAddressesFn?: () => (string | undefined)[]) {
  const path = join(scratch(), "service-start-refusals.json");
  writeFileSync(path, JSON.stringify({ count: 3, lastAt: 1_000 }));
  const slept: number[] = [];
  const total = () => slept.reduce((sum, ms) => sum + ms, 0);
  const lines: string[] = [];
  await waitBeforeServiceRefusalExit({
    path, refusal, now: () => 2_000, sleep: async ms => { slept.push(ms); }, log: line => { lines.push(line); },
    ...(startAddressesFn ? { startAddressesFn } : {}),
    interfaceAddressesFn: () => ["127.0.0.1", "192.0.2.10", ...(total() >= arrivesAfter ? ["192.0.2.77"] : [])],
  });
  return { slept, lines };
}

/** The real reader: the configured hostname and the one in the runtime record. */
function seedHome(hostname: string, recorded: string, recordedPort = 10100): void {
  const home = scratch();
  process.env.OPENCODEX_HOME = home;
  writeFileSync(join(home, "config.json"), JSON.stringify({ port: 10100, hostname, providers: {}, defaultProvider: "openai" }));
  writeFileSync(join(home, "runtime-port.json"), JSON.stringify({ pid: 4242, port: recordedPort, hostname: recorded }));
}

test("a start refused for a missing address waits only until the address is there", async () => {
  seedHome("192.0.2.77", "192.0.2.77");
  const refusal = startupOwnershipRefusal("address-unavailable");
  const arrived = await addressWait(refusal, 10_000);
  expect(arrived.slept).toEqual([5_000, 5_000]);
  expect(arrived.lines).toHaveLength(2);
  expect(arrived.lines[0]).toContain("waiting 40s");
  // It never exits before the first step, also when the address came back before the wait began.
  expect((await addressWait(refusal, 0)).slept).toEqual([5_000]);
  // Without the address the doubling pace stays.
  const never = await addressWait(refusal, Infinity);
  expect(never.slept).toEqual(Array(8).fill(5_000));
  expect(never.lines).toHaveLength(1);
});

test("a missing recorded address keeps the pace although the configured one is there", async () => {
  // The next start would be refused for the recorded address again, so ending early would loop.
  seedHome("192.0.2.77", "192.0.2.78");
  const { slept } = await addressWait(startupOwnershipRefusal("address-unavailable"), 0);
  expect(slept).toEqual(Array(8).fill(5_000));
  seedHome("[FE80::1%en0]", "fe80::1%4", 10101);
  const path = join(scratch(), "service-start-refusals.json");
  writeFileSync(path, JSON.stringify({ count: 3, lastAt: 1_000 }));
  const ticks: number[] = [];
  const link = (scopeid: number) => ({
    address: "fe80::1", family: "IPv6" as const, scopeid, internal: false,
    netmask: "ffff:ffff:ffff:ffff::", cidr: "fe80::1/64", mac: "00:00:00:00:00:00",
  });
  await waitBeforeServiceRefusalExit({
    path, refusal: startupOwnershipRefusal("address-unavailable"), now: () => 2_000,
    sleep: async ms => { ticks.push(ms); }, log: () => {},
    interfaceAddressesFn: () => interfaceAddresses(() => {
      if (ticks.length === 1) throw new Error("unreadable");
      return { en1: [link(3)], en0: ticks.length >= 3 ? [link(2)] : [], en2: ticks.length >= 4 ? [link(4)] : [] };
    }),
  });
  expect(ticks).toEqual([5_000, 5_000, 5_000, 5_000]);
});

test("addresses that cannot be read keep the whole wait", async () => {
  const refusal = startupOwnershipRefusal("address-unavailable");
  expect((await addressWait(refusal, 0, () => { throw new Error("unreadable"); })).slept).toEqual([40_000]);
  seedHome("192.0.2.77", "192.0.2.77");
  writeFileSync(join(process.env.OPENCODEX_HOME!, "config.json"), "{");
  expect((await addressWait(refusal, 0)).slept).toEqual([40_000]);
});

test("no other refusal looks at the addresses", async () => {
  expect((await addressWait(startupOwnershipRefusal("endpoint-unverified"), 0)).slept).toEqual([40_000]);
});

test("a missing address is named as such, on one line, with the way out when it is gone for good", () => {
  const address = startupOwnershipRefusal("address-unavailable");
  expect(address.startsWith("Proxy ownership is unverified; startup refused.")).toBe(true);
  expect(address).toContain("is not on this computer");
  expect(address).not.toContain("listener");
  expect(address).toContain("change `hostname`");
  expect(address).toContain(`delete ${getRuntimePortPath()} and ${getPidPath()}`);
  expect(address.endsWith("(Check: address-unavailable)")).toBe(true);
  expect(address).not.toContain("\n");
});

test("every ownership and client-state start refusal is recognised, and nothing else", () => {
  for (const reason of [undefined, "pid-probe-failed", "pid-identity-unverified", "endpoint-unverified", "address-unavailable", "probe-budget-exhausted"] as const) {
    expect(isPacedStartRefusal(new Error(startupOwnershipRefusal(reason)))).toBe(true);
  }
  expect(isPacedStartRefusal(new Error("Proxy ownership is unverified; startup refused. A live process still owns the recovery journal."))).toBe(true);
  expect(isPacedStartRefusal(new Error("Proxy ownership is unverified; client startup refused before bind."))).toBe(true);
  expect(isPacedStartRefusal(new Error(clientStartupRefusalMessage("rotation_recovery_required")))).toBe(true);
  expect(isPacedStartRefusal(new Error("port in use"))).toBe(false);
  expect(isPacedStartRefusal("Proxy ownership is unverified; startup refused.")).toBe(false);
});

test("ocx start reports an ownership refusal and, only as a service, waits before exiting 1", async () => {
  process.env.OPENCODEX_HOME = scratch();
  const refusal = new Error(startupOwnershipRefusal("pid-probe-failed"));
  let waited = 0;
  const refusals: unknown[] = [];
  const deps = {
    args: ["start"], handleStart: async () => { throw refusal; },
    waitBeforeServiceRefusalExit: async (io: { refusal?: string }) => { waited++; refusals.push(io.refusal); },
  } as unknown as CliDispatchDeps;
  delete process.env.OCX_SERVICE;
  expect(await dispatchCommand({ kind: "command", command: "start", args: ["start"] } as never, deps)).toBe(1);
  expect(waited).toBe(0);
  process.env.OCX_SERVICE = "1";
  expect(await dispatchCommand({ kind: "command", command: "start", args: ["start"] } as never, deps)).toBe(1);
  expect(waited).toBe(1);
  expect(refusals).toEqual([refusal.message]);
  const other = { ...deps, handleStart: async () => { throw new Error("port in use"); } } as CliDispatchDeps;
  await expect(dispatchCommand({ kind: "command", command: "start", args: ["start"] } as never, other)).rejects.toThrow("port in use");
  expect(waited).toBe(1);
});

test("a service start refused for invalid client state is paced too", async () => {
  const home = scratch();
  process.env.OPENCODEX_HOME = home;
  writeFileSync(join(home, "config.json"), "{");
  let waited = 0;
  let started = 0;
  const deps = {
    args: ["start"], handleStart: async () => { started++; },
    waitBeforeServiceRefusalExit: async () => { waited++; },
  } as unknown as CliDispatchDeps;
  process.env.OCX_SERVICE = "1";
  expect(await dispatchCommand({ kind: "command", command: "start", args: ["start"] } as never, deps)).toBe(1);
  expect({ waited, started }).toEqual({ waited: 1, started: 0 });
});
