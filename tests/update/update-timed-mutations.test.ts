import { expect, test, spyOn } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createTempHome } from "../helpers/temp-home";
import { HOST_FREE_RECOVERY_IO, withoutHostProcesses } from "../helpers/update-recovery-host-free";
import { sameHomeRestartIo } from "../helpers/update-home-fixtures";
import {
  readUpdateJob,
  restartAfterUpdateForTests,
  runGuiUpdateWorker,
  startUpdateJob,
  staleActiveUpdateJobReason,
  updateJobPath,
  type UpdateJobState,
} from "../../src/update/job";
import { DASHBOARD_STOP_ARG, dashboardStopMarker, readDashboardStopReason, takeDashboardStopToken } from "../../src/update/update-failure-guidance.mjs";
import { OUTPUT_TAIL_BYTES, runMutationChild } from "../../src/update/timed-mutation-child";

class FakeChild extends EventEmitter {
  readonly pid = 4242;
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  killCalls = 0;

  kill(): boolean {
    this.killCalls++;
    return true;
  }

  close(status: number, signal: NodeJS.Signals | null = null): void {
    this.emit("close", status, signal);
  }
}

function fakeSpawn(child: FakeChild, seen: { options?: Record<string, unknown> }) {
  return ((_file: string, _args: readonly string[], options: Record<string, unknown>) => {
    seen.options = options;
    return child as unknown as ChildProcess;
  }) as typeof import("node:child_process").spawn;
}

function clock() {
  let fire: (() => void) | undefined;
  return {
    setTimer(callback: () => void, _timeoutMs: number) {
      fire = callback;
      return callback;
    },
    clearTimer() {},
    advance() { fire?.(); },
  };
}

test("a failed overrun notice does not end the wait for the child", async () => {
  const child = new FakeChild();
  const timer = clock();
  const errors: string[] = [];
  const error = spyOn(console, "error").mockImplementation((...parts: unknown[]) => { errors.push(parts.join(" ")); });
  try {
    const running = runMutationChild(() => true, "package", "fixture", ["update"], { timeoutMs: 10 }, {
      spawnFn: fakeSpawn(child, {}),
      setTimer: timer.setTimer,
      clearTimer: timer.clearTimer,
      onOverrun: () => { throw new Error("disk full at a private path"); },
    });
    expect(() => timer.advance()).not.toThrow();
    child.close(0);
    await expect(running).resolves.toMatchObject({ status: 0 });
  } finally { error.mockRestore(); }
  expect(errors).toHaveLength(1);
  expect(errors[0]).not.toContain("private path");
});

test("a package child keeps running past its limit and late exit 0 completes", async () => {
  const child = new FakeChild();
  const timer = clock();
  let overruns = 0;
  const running = runMutationChild(() => true, "package", "fixture", ["update"], { timeoutMs: 10 }, {
    spawnFn: fakeSpawn(child, {}),
    setTimer: timer.setTimer,
    clearTimer: timer.clearTimer,
    onOverrun: () => { overruns++; },
  });

  timer.advance();
  timer.advance();
  expect(overruns).toBe(1);
  expect(child.killCalls).toBe(0);
  let settled = false;
  void running.then(() => { settled = true; });
  await Promise.resolve();
  expect(settled).toBe(false);
  child.stdout.emit("data", "private installer output");
  child.close(0);
  await expect(running).resolves.toMatchObject({ status: 0, signal: null, stdout: "private installer output" });
});

test("the dashboard package job logs one overrun line and publishes late success", async () => {
  const box = createTempHome("ocx-update-package-overrun-");
  const previous = process.env.OPENCODEX_HOME;
  process.env.OPENCODEX_HOME = box.root;
  const child = new FakeChild();
  const timer = clock();
  const seen: { options?: Record<string, unknown> } = {};
  try {
    const worker = runGuiUpdateWorker("package-overrun", "latest", false, {
      platform: "win32",
      checkForUpdateFn: () => ({ currentVersion: "2.0.0", latestVersion: "2.0.1", channel: "latest", installer: "npm", updateAvailable: true, canUpdate: true, command: "ocx update", releaseNotesUrl: "" }),
      integrityFn: () => ({ ok: true, integrity: "sha512-fixture" }),
      cachePreflightFn: () => ({ ok: true, reason: "" }),
      serviceHomeAuthorityFn: () => ({ kind: "absent" }),
      launcherSupportsUpdateHomeFn: () => true,
      trayHandoffFn: () => ({ installed: false, running: false, stopBeforeReplacement: false, refreshAfterReplacement: false, restoreOnFailure: false, installArgs: ["tray", "install", "--no-start"] }),
      spawnMutationFn: fakeSpawn(child, seen),
      mutationTimerFn: timer.setTimer,
      mutationClearTimerFn: timer.clearTimer,
    });
    for (let i = 0; i < 10 && !seen.options; i++) await Promise.resolve();
    expect(seen.options).toBeDefined();
    timer.advance();
    timer.advance();
    const active = readUpdateJob("package-overrun");
    expect(active?.status).toBe("running");
    expect(active?.log.filter(line => line.includes("taking longer than expected"))).toHaveLength(1);
    expect(seen.options).toMatchObject({ windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    child.close(0);
    await worker;
    const finished = readUpdateJob("package-overrun");
    expect(finished?.status).toBe("succeeded");
    expect(finished?.log.filter(line => line.includes("taking longer than expected"))).toHaveLength(1);
  } finally {
    if (previous === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previous;
    box.remove();
  }
});

test("a grandchild holding the output pipes cannot keep a finished child's status from the worker", async () => {
  const child = new FakeChild();
  const timer = clock();
  const running = runMutationChild(() => true, "package", "fixture", ["update"], { timeoutMs: 10 }, {
    spawnFn: fakeSpawn(child, {}), setTimer: timer.setTimer, clearTimer: timer.clearTimer,
  });
  child.stdout.emit("data", Buffer.from("€").subarray(0, 1));
  child.stdout.emit("data", Buffer.from("€").subarray(1));
  child.emit("exit", 0, null);
  timer.advance();
  await expect(running).resolves.toMatchObject({ status: 0, signal: null, stdout: "€" });
});

test("a noisy child keeps only a bounded tail, with the stop marker at the end intact", async () => {
  const child = new FakeChild();
  const timer = clock();
  const running = runMutationChild(() => true, "package", "fixture", ["update"], { timeoutMs: 10 }, {
    spawnFn: fakeSpawn(child, {}), setTimer: timer.setTimer, clearTimer: timer.clearTimer,
  });
  const noise = Buffer.alloc(256 * 1024, "x");
  for (let i = 0; i < 40; i++) {
    child.stdout.emit("data", noise);
    child.stderr.emit("data", noise);
  }
  child.stdout.emit("data", "\nlast stdout line");
  child.stderr.emit("data", "\nlast stderr line");
  child.close(1);
  const result = await running;
  expect(result.stdout).toHaveLength(OUTPUT_TAIL_BYTES);
  expect(result.stderr).toHaveLength(OUTPUT_TAIL_BYTES);
  expect(result.stdout.endsWith("\nlast stdout line")).toBe(true);
  expect(result.stderr.endsWith("\nlast stderr line")).toBe(true);
  expect(child.killCalls).toBe(0);
});

test("the retained tail is exact for tiny, wrapping and oversized chunks", async () => {
  const child = new FakeChild();
  const timer = clock();
  const running = runMutationChild(() => true, "package", "fixture", ["update"], { timeoutMs: 10 }, {
    spawnFn: fakeSpawn(child, {}), setTimer: timer.setTimer, clearTimer: timer.clearTimer,
  });
  let sent = "";
  const send = (chunk: string) => { sent += chunk; child.stdout.emit("data", chunk); };
  send("a".repeat(OUTPUT_TAIL_BYTES - 3));
  for (let i = 0; i < 500; i++) send(String(i % 10));
  send("b".repeat(OUTPUT_TAIL_BYTES - 700) + "end-of-large-chunk");
  child.stderr.emit("data", "c".repeat(OUTPUT_TAIL_BYTES + 5) + "tail");
  child.close(1);
  const result = await running;
  expect(result.stdout === sent.slice(-OUTPUT_TAIL_BYTES)).toBe(true);
  expect(result.stderr === "c".repeat(OUTPUT_TAIL_BYTES - 4) + "tail").toBe(true);
});

test("a late package failure uses the child's exit and dashboard stop reason", async () => {
  const child = new FakeChild();
  const timer = clock();
  let overruns = 0;
  const args = ["ocx.mjs", "update", "--update-worker-result", DASHBOARD_STOP_ARG + "a".repeat(32)];
  const running = runMutationChild(() => true, "package", "node", args, { timeoutMs: 10 }, {
    spawnFn: fakeSpawn(child, {}),
    setTimer: timer.setTimer,
    clearTimer: timer.clearTimer,
    onOverrun: () => { overruns++; },
  });
  timer.advance();
  const token = takeDashboardStopToken(["node", ...args], "win32");
  const marker = dashboardStopMarker(token, {
    status: 1,
    signal: null,
    stdout: JSON.stringify({ schema: "ocx-stop/1", ok: false, outcome: "failed", exitCode: 1, serviceStopReason: "evidence-unreadable" }),
  });
  child.stdout.emit("data", marker ?? "");
  child.close(1);
  const result = await running;
  expect(overruns).toBe(1);
  expect(child.killCalls).toBe(0);
  expect(result).toMatchObject({ status: 1, signal: null });
  expect(readDashboardStopReason(token, result)).toBe("evidence-unreadable");
});

test("service repair waits for a late child before any foreground fallback", async () => {
  const child = new FakeChild();
  const timer = clock();
  const repair = runMutationChild(() => true, "service", "ocx", ["service", "repair"], { timeoutMs: 10 }, {
    spawnFn: fakeSpawn(child, {}),
    setTimer: timer.setTimer,
    clearTimer: timer.clearTimer,
    onOverrun: () => {},
  });
  const job: UpdateJobState = {
    id: "late-service-repair",
    status: "restarting",
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    currentVersion: "2.0.0",
    latestVersion: "2.0.1",
    channel: "latest",
    installer: "npm",
    restart: true,
    command: "",
    log: [],
  };
  writeFileSync(updateJobPath(job.id), JSON.stringify(job));
  const starts: number[] = [];
  const recovery = withoutHostProcesses(() => restartAfterUpdateForTests(job, { port: 19011, hostname: "127.0.0.1" }, {
    ...HOST_FREE_RECOVERY_IO,
    ...sameHomeRestartIo,
    platform: "win32",
    serviceInstalledFn: () => true,
    waitForPort: async () => true,
    runService: () => repair.then(result => ({ status: result.status, signal: result.signal })),
    spawnStart: (_job, _installer, port) => { starts.push(port ?? 0); },
    serviceViableFn: () => false,
  }));
  timer.advance();
  await Promise.resolve();
  expect(starts).toEqual([]);
  expect(child.killCalls).toBe(0);
  child.close(1);
  await recovery;
  expect(starts).toEqual([19011]);
});

test("a live worker PID remains active after the legacy stale window", () => {
  const box = createTempHome("ocx-update-live-overrun-");
  const previous = process.env.OPENCODEX_HOME;
  process.env.OPENCODEX_HOME = box.root;
  try {
    const now = Date.now();
    const active: UpdateJobState = {
      id: "live-overrun",
      status: "running",
      startedAt: new Date(now - 60_000).toISOString(),
      updatedAt: new Date(now - 60_000).toISOString(),
      currentVersion: "2.0.0",
      latestVersion: "2.0.1",
      channel: "latest",
      installer: "npm",
      restart: true,
      command: "ocx update",
      log: ["Update step is taking longer than expected and is still running."],
      pid: 4242,
    };
    writeFileSync(updateJobPath(), JSON.stringify(active));
    expect(staleActiveUpdateJobReason(active, now, pid => pid === 4242)).toBeNull();
    expect(() => startUpdateJob("latest", true, {
      nowMs: () => now,
      isProcessAliveFn: pid => pid === 4242,
      checkForUpdateFn: () => { throw new Error("a second worker must not be started"); },
    })).toThrow("already running");
    expect(readFileSync(updateJobPath(), "utf8")).toContain("4242");
    expect(readUpdateJob()?.status).toBe("running");
  } finally {
    if (previous === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = previous;
    box.remove();
  }
});
