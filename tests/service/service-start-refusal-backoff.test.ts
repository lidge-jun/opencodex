import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchCommand, type CliDispatchDeps } from "../../src/cli/dispatch";
import { startupOwnershipRefusal } from "../../src/cli/start-owner-fence";
import {
  SERVICE_REFUSAL_BACKOFF, isStartupOwnershipRefusal, serviceRefusalDelayMs, waitBeforeServiceRefusalExit,
} from "../../src/service/start-refusal-backoff";

// A service start refused for ownership is restarted by its service manager within seconds; the refused
// process paces that loop by waiting before it exits.
const roots: string[] = [];
const savedService = process.env.OCX_SERVICE;
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
  if (savedService === undefined) delete process.env.OCX_SERVICE; else process.env.OCX_SERVICE = savedService;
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
  // A parent that is a file: the record cannot be written, and the wait is the first step's.
  const blocker = join(scratch(), "blocker");
  writeFileSync(blocker, "");
  await waitBeforeServiceRefusalExit({ ...io, path: join(blocker, "service-start-refusals.json") });
  expect(slept.at(-1)).toBe(5_000);
});

test("every ownership refusal the start fences raise is recognised, and nothing else", () => {
  for (const reason of [undefined, "pid-probe-failed", "pid-identity-unverified", "endpoint-unverified", "probe-budget-exhausted"] as const) {
    expect(isStartupOwnershipRefusal(new Error(startupOwnershipRefusal(reason)))).toBe(true);
  }
  expect(isStartupOwnershipRefusal(new Error("Proxy ownership is unverified; startup refused. A live process still owns the recovery journal."))).toBe(true);
  expect(isStartupOwnershipRefusal(new Error("Proxy ownership is unverified; client startup refused before bind."))).toBe(true);
  expect(isStartupOwnershipRefusal(new Error("port in use"))).toBe(false);
  expect(isStartupOwnershipRefusal("Proxy ownership is unverified; startup refused.")).toBe(false);
});

test("ocx start reports an ownership refusal and, only as a service, waits before exiting 1", async () => {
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
