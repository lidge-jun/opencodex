import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as processState from "../../src/config/process-state";
import { stopTrackedProxyIfRunning } from "../../src/service/orchestration";

// The tracked PID now names another user's process: a stop signal is refused (EPERM).
const saved = process.env.OPENCODEX_HOME;
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  if (saved === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = saved;
});

test("a tracked stop refused with EPERM still clears the stale PID and runtime records", async () => {
  const home = mkdtempSync(join(tmpdir(), "ocx-tracked-stop-eperm-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  process.env.OPENCODEX_HOME = home;
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  cleanups.push(() => { child.kill("SIGKILL"); });
  const pid = child.pid!;
  writeFileSync(processState.getPidPath(), String(pid));
  writeFileSync(processState.getRuntimePortPath(), JSON.stringify({ pid, port: 1 }));
  processState.setProcessCommandLinePlatformForTests("darwin");
  processState.setProcessCommandLineExecForTests(() => "ocx start\n");
  cleanups.push(() => { processState.setProcessCommandLineExecForTests(null); processState.setProcessCommandLinePlatformForTests(null); });
  const refused = Object.assign(new Error("kill EPERM"), { code: "EPERM" });
  await stopTrackedProxyIfRunning({ stop: async () => { throw refused; }, orphanDiscoveryCapMs: 1 });
  expect(existsSync(processState.getPidPath())).toBe(false);
  expect(existsSync(processState.getRuntimePortPath())).toBe(false);
  // Any other stop failure still propagates and keeps the records.
  writeFileSync(processState.getPidPath(), String(pid));
  await expect(stopTrackedProxyIfRunning({ stop: async () => { throw new Error("stop failed"); }, orphanDiscoveryCapMs: 1 }))
    .rejects.toThrow("stop failed");
  expect(existsSync(processState.getPidPath())).toBe(true);
});
