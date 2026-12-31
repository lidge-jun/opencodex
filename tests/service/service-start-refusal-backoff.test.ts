import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchCommand, type CliDispatchDeps } from "../../src/cli/dispatch";
import { startupOwnershipRefusal } from "../../src/cli/start-owner-fence";
import { clientStartupRefusalMessage } from "../../src/client/state";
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

test("every ownership and client-state start refusal is recognised, and nothing else", () => {
  for (const reason of [undefined, "pid-probe-failed", "pid-identity-unverified", "endpoint-unverified", "probe-budget-exhausted"] as const) {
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
  const deps = {
    args: ["start"], handleStart: async () => { throw refusal; },
    waitBeforeServiceRefusalExit: async () => { waited++; },
  } as unknown as CliDispatchDeps;
  delete process.env.OCX_SERVICE;
  expect(await dispatchCommand({ kind: "command", command: "start", args: ["start"] } as never, deps)).toBe(1);
  expect(waited).toBe(0);
  process.env.OCX_SERVICE = "1";
  expect(await dispatchCommand({ kind: "command", command: "start", args: ["start"] } as never, deps)).toBe(1);
  expect(waited).toBe(1);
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
