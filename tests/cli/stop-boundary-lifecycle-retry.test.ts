/**
 * The restore boundary of `ocx stop` reads connection ownership under the client lifecycle lock (L).
 * L belongs to the OS user and never waits, so any other holder used to fail a stop whose proxy was
 * already down. Only that contention is retried, for a bounded time. Everything else stays unproven.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { restoreBoundaryOwnership } from "../../src/cli/stop-restore";
import { withClientLifecycleSync, type ClientLifecycleHeld } from "../../src/client/lifecycle-lock";
import type { ClientConnectionState } from "../../src/client/state";
import { setStopDeadlineMs } from "../../src/service/windows-stop-deadline";
import { decidePostStopUpdate } from "../../src/update/stop-decision.mjs";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { fixturePath, repoPath } from "../helpers/repo-root";

const DISCONNECTED = { kind: "disconnected" } as ClientConnectionState;
const HUB = { kind: "connected", value: { transport: "hub" } } as ClientConnectionState;
const LEASE = Object.freeze({}) as ClientLifecycleHeld;
const RETRY_BUDGET_MS = 1_500;

let home: string;
let previousHome: string | undefined;
beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-stop-boundary-"));
  process.env.OPENCODEX_HOME = home;
});
afterEach(() => {
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

const coded = (code: string) => Object.assign(new Error(code), { code });

/** Time passes only while the retry sleeps, so the bounds below are exact. */
function clock() {
  let time = 0;
  const sleeps: number[] = [];
  return { sleeps, elapsed: () => time, now: () => time, sleep: (ms: number) => { sleeps.push(ms); time += ms; } };
}

describe("restore boundary lifecycle contention", () => {
  test("a real lock released within the budget yields the ownership its holder committed", () => {
    const lockPath = join(home, "lock.sqlite");
    withClientLifecycleSync(() => {}, { lockPath });
    const holder = new Database(lockPath);
    let state = DISCONNECTED;
    let sleeps = 0;
    let reads = 0;
    try {
      holder.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
      const ownership = restoreBoundaryOwnership({
        read: () => { reads += 1; return state; },
        withLifecycle: work => withClientLifecycleSync(work, { lockPath }),
        sleep: () => {
          sleeps += 1;
          if (sleeps !== 2) return;
          state = HUB;
          holder.exec("ROLLBACK");
        },
        deadlineAt: Number.POSITIVE_INFINITY,
      });
      expect(ownership).toBe("hub-owned");
    } finally { holder.close(); }
    expect(sleeps).toBe(2);
    expect(reads).toBe(1);
  });

  test("contention that clears lets an ordinary stop restore", () => {
    const time = clock();
    let attempts = 0;
    expect(restoreBoundaryOwnership({ ...time, read: () => DISCONNECTED, deadlineAt: Number.POSITIVE_INFINITY,
      withLifecycle: work => {
        attempts += 1;
        if (attempts < 4) throw coded("client_lifecycle_busy");
        return work(LEASE);
      } })).toBe("restore");
    expect(attempts).toBe(4);
    expect(time.elapsed()).toBeLessThan(RETRY_BUDGET_MS);
  });

  test("contention past the budget stays unproven and never reads the connection", () => {
    const time = clock();
    let attempts = 0;
    let reads = 0;
    expect(restoreBoundaryOwnership({ ...time, read: () => { reads += 1; return DISCONNECTED; }, deadlineAt: Number.POSITIVE_INFINITY,
      withLifecycle: () => { attempts += 1; throw coded("client_lifecycle_busy"); } })).toBe("unproven");
    expect(attempts).toBeGreaterThan(1);
    expect(reads).toBe(0);
    // The wait uses most of the budget and stops short of it.
    expect(time.elapsed()).toBeGreaterThan(RETRY_BUDGET_MS / 2);
    expect(time.elapsed()).toBeLessThan(RETRY_BUDGET_MS);
  });

  test.each([400, 175, 25, 0, -5])("no retry starts at or after a stop deadline %i ms away", deadlineAt => {
    const time = clock();
    const starts: number[] = [];
    expect(restoreBoundaryOwnership({ ...time, read: () => DISCONNECTED, deadlineAt,
      withLifecycle: work => {
        starts.push(time.now());
        // Free from the deadline on: a retry that started there would wrongly succeed.
        if (time.now() < deadlineAt || starts.length === 1) throw coded("client_lifecycle_busy");
        return work(LEASE);
      } })).toBe("unproven");
    // A spent deadline still gets the one attempt a stop always made.
    expect(starts[0]).toBe(0);
    expect(starts.slice(1).every(start => start < deadlineAt)).toBe(true);
    expect(starts.length > 1).toBe(deadlineAt > 25);
  });

  test("neither a slow attempt nor a late wake-up is followed by another attempt", () => {
    for (const slow of ["attempt", "sleep"] as const) {
      const time = clock();
      let attempts = 0;
      expect(restoreBoundaryOwnership({ read: () => DISCONNECTED, deadlineAt: Number.POSITIVE_INFINITY, now: time.now,
        sleep: ms => time.sleep(slow === "sleep" ? RETRY_BUDGET_MS : ms),
        withLifecycle: () => {
          attempts += 1;
          if (slow === "attempt") time.sleep(RETRY_BUDGET_MS);
          throw coded("client_lifecycle_busy");
        } })).toBe("unproven");
      expect(attempts).toBe(1);
    }
  });

  test("the recorded stop deadline caps the wait on Windows and is ignored elsewhere", () => {
    const time = clock();
    setStopDeadlineMs(400);
    try {
      expect(restoreBoundaryOwnership({ ...time, read: () => DISCONNECTED,
        withLifecycle: () => { throw coded("client_lifecycle_busy"); } })).toBe("unproven");
    } finally { setStopDeadlineMs(null); }
    expect(time.elapsed()).toBeGreaterThan(0);
    expect(time.elapsed() < 400).toBe(process.platform === "win32");
  });

  test.each([
    ["client_lifecycle_path_unsafe", coded("client_lifecycle_path_unsafe")],
    ["client_lifecycle_lock_failed", coded("client_lifecycle_lock_failed")],
    ["a lock failure caused by contention", Object.assign(coded("client_lifecycle_lock_failed"), { cause: coded("client_lifecycle_busy") })],
    ["a generic error", new Error("client_lifecycle_busy")],
    ["undefined", undefined],
  ])("%s is unproven at once, without a retry", (_name, failure) => {
    const time = clock();
    let attempts = 0;
    expect(restoreBoundaryOwnership({ ...time, read: () => DISCONNECTED, deadlineAt: Number.POSITIVE_INFINITY,
      withLifecycle: () => { attempts += 1; throw failure; } })).toBe("unproven");
    expect(attempts).toBe(1);
    expect(time.sleeps).toEqual([]);
  });
});

/** The real `ocx stop` graph with every process, service, network and client write faked in the child. */
function runStop(lifecycleBusy: boolean | number) {
  const child = spawnSync(process.execPath, [fixturePath("parent-stop-runner.ts")], {
    cwd: repoPath(), env: { ...process.env, OPENCODEX_HOME: home }, encoding: "utf8", timeout: 20_000, windowsHide: true,
    input: JSON.stringify({ receipt: true, json: true, lifecycleBusy, response: { success: true, sharedTeardown: "deferred" },
      restore: { success: true, message: "native Codex restored",
        artifacts: { config: { state: "restored" }, catalog: { state: "restored" }, history: { state: "restored" } } } }),
  });
  expect(child.error, child.stderr).toBeUndefined();
  const report = JSON.parse(readFileSync(join(home, "parent-stop-result.json"), "utf8")) as {
    calls: { native: number; grok: number; cleared: number; lifecycleBusy: number }; receiptExists: boolean; unexpectedIo: string[];
  };
  expect(report.unexpectedIo, child.stderr).toEqual([]);
  const update = decidePostStopUpdate({ status: child.status, hasRuntimeState: false, teardownOutstanding: report.receiptExists, liveness: "dead" });
  return { ...report, update, exitCode: child.status, stderr: child.stderr, summary: JSON.parse(child.stdout.trim().split("\n").at(-1)!) };
}

describe("ocx stop on a standalone home with the lifecycle lock held elsewhere", () => {
  test("a brief holder no longer fails the stop or the update that ran it", () => {
    const run = runStop(3);
    expect(run.calls, run.stderr).toMatchObject({ lifecycleBusy: 3, native: 1, grok: 1, cleared: 1 });
    expect(run.receiptExists).toBe(false);
    expect(run.summary).toMatchObject({ ok: true, proxy: "stopped", sharedTeardown: "restored" });
    expect(run.exitCode).toBe(0);
    expect(run.update).toEqual({ proceed: true, reason: "ok" });
  }, 20_000);

  test("a holder that outlasts the budget still refuses, keeps the receipt and exits 1", () => {
    const run = runStop(true);
    expect(run.calls, run.stderr).toMatchObject({ native: 0, grok: 0, cleared: 0 });
    expect(run.calls.lifecycleBusy).toBeGreaterThan(1);
    expect(run.receiptExists).toBe(true);
    expect(run.summary).toMatchObject({ ok: false, proxy: "stopped", sharedTeardown: "refused" });
    expect(run.exitCode).toBe(1);
    expect(run.update).toEqual({ proceed: false, reason: "stop-failed" });
  }, 20_000);
});
