import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { toBuffer, type Pointer } from "bun:ffi";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applyCodexCliUpdate } from "../../src/codex/cli-update-apply";
import { allocateCodexCliUpdateGateOwner, beginCodexCliSelectionParentWrite, codexCliUpdateSelectionGate, createCodexCliUpdateFence,
  resetCodexCliSelectionGatesForTests } from "../../src/codex/cli-update-selection-gate";
import { recoverWindowsCodexCliInstallations } from "../../src/codex/cli-update-windows-apply";
import { createCodexCliWorkerCommitWindow } from "../../src/codex/cli-update-worker";
import { startWindowsCliChild, WindowsCliChild, WINDOWS_CLI_OBSERVER_WAIT_MS, type WindowsCliChildPolicy } from "../../src/codex/windows-cli-child";
import type { WindowsChildNative } from "../../src/codex/windows-cli-child-native";
import { WINDOWS_CLI_RECOVERY_OBSERVER_SCRIPT } from "../../src/codex/windows-cli-recovery-guardian";
import { resolveTrustedWindowsPowerShellExe } from "../../src/lib/windows-elevation";
import { hardenSecretDirAsync } from "../../src/lib/windows-secret-acl";
import { artifacts, createWindowsApplyFixtures, native, WINDOWS_APPLY_BUDGET_MS } from "../helpers/codex-cli-windows-apply-fixture";

const RUNNING = 258, WAIT_FAILED = 0xffffffff;
const PROCESS = 1n, JOB = 2n, OBSERVER = 3n;

/** A child that is over, with an observer of which only the answers of Windows are made up. */
function overWith(policy: WindowsCliChildPolicy, observer: { wait: () => number; exit?: number | null }, processWait = 0) {
  const handles = new Set([PROCESS, JOB, OBSERVER]);
  const k = {
    WaitForSingleObject: (handle: bigint) => handle === OBSERVER ? observer.wait() : processWait,
    QueryInformationJobObject: () => 1, // The buffer stays zero: no process is left in the job.
    GetExitCodeProcess(handle: bigint, code: Pointer) {
      const value = handle === OBSERVER ? observer.exit ?? null : 0;
      if (value === null) return 0;
      toBuffer(code, 0, 4).writeUInt32LE(value); return 1;
    },
    TerminateJobObject: () => 1,
  };
  const child = new WindowsCliChild({ k, handles, borrowedMemory: new Set(), close: (handle: bigint) => { handles.delete(handle); },
    dispose: () => handles.size === 0 } as unknown as WindowsChildNative, policy);
  child.process = PROCESS; child.job = JOB; child.recoveryGuardian = OBSERVER; child.pipe.eof = true;
  return child;
}

describe("a finished child and its observer", () => {
  for (const policy of ["installer", "version"] as const) {
    test(policy + ": the wait for the observer counts from the end of the child, however long the child ran", async () => {
      let asked = 0;
      const child = overWith(policy, { wait: () => ++asked < 5 ? RUNNING : 0, exit: 0 });
      Object.assign(child, { clockStartedAt: performance.now() - 10 * WINDOWS_CLI_OBSERVER_WAIT_MS });
      expect(await child.wait()).toMatchObject({ terminal: true, cleanupComplete: true, exitCode: 0, failed: false, reason: null, observerFailure: null });
      expect(asked).toBe(5);
    });
    test(policy + ": an observer that does not end in time leaves the state unknown until it has ended", async () => {
      let running = true;
      const child = overWith(policy, { wait: () => running ? RUNNING : 0, exit: 0 });
      expect(child.observerWaitMs).toBe(WINDOWS_CLI_OBSERVER_WAIT_MS);
      child.observerWaitMs = 30;
      const started = performance.now();
      expect(await child.wait()).toMatchObject({ terminal: false, cleanupComplete: false, exitCode: null, reason: null, observerFailure: "recovery_observer_timeout" });
      expect(performance.now() - started).toBeGreaterThanOrEqual(30);
      running = false;
      expect(await child.wait()).toMatchObject({ terminal: true, cleanupComplete: true, failed: false, reason: null, observerFailure: null });
    });
    test(policy + ": the reason of the child and that of the observer are both kept", async () => {
      const child = overWith(policy, { wait: () => RUNNING });
      child.observerWaitMs = 0; Object.assign(child, { failed: true, reason: "deadline" });
      expect(await child.wait()).toMatchObject({ terminal: false, failed: true, reason: "deadline", observerFailure: "recovery_observer_timeout" });
    });
    test(policy + ": an observer that fails is noted and does not change the result", async () => {
      expect(await overWith(policy, { wait: () => 0, exit: 4 }).wait()).toMatchObject({ terminal: true, cleanupComplete: true, exitCode: 0,
        failed: false, reason: null, observerFailure: "recovery_observer_exit_4" });
      expect(await overWith(policy, { wait: () => 0, exit: null }).wait()).toMatchObject({ terminal: true, failed: false, observerFailure: "recovery_observer_exit_unknown" });
    });
    test(policy + ": an observer whose state cannot be read, or an unconfirmed child, is unknown", async () => {
      expect(await overWith(policy, { wait: () => WAIT_FAILED }).wait()).toMatchObject({ terminal: false, reason: null, observerFailure: "recovery_observer_wait_failed" });
      expect(await overWith(policy, { wait: () => 0, exit: 4 }, WAIT_FAILED).wait()).toMatchObject({ terminal: false, reason: "process_wait_failed" });
    });
  }

  test("the observer loads the module of the running PowerShell by its path, and nothing else", () => {
    const lines = WINDOWS_CLI_RECOVERY_OBSERVER_SCRIPT.split("\n");
    const load = lines.findIndex(line => line.includes("Import-Module"));
    expect(lines[load - 1]).toBe("  $utility=$PSHOME+'\\Modules\\Microsoft.PowerShell.Utility\\Microsoft.PowerShell.Utility.psd1'");
    expect(lines[load]).toBe("  if ([System.IO.File]::Exists($utility)) { Import-Module -Name $utility }");
    expect(lines[load + 1]).toBe("} catch { $failure=5 }");
    expect(load).toBeLessThan(lines.findIndex(line => line.includes("Add-Type")));
    expect(WINDOWS_CLI_RECOVERY_OBSERVER_SCRIPT.match(/Import-Module/g)).toHaveLength(1);
    expect(WINDOWS_CLI_RECOVERY_OBSERVER_SCRIPT).not.toMatch(/PSModulePath|\$env:/i);
  });
});

const { fixture, approved } = createWindowsApplyFixtures();
type Fixture = Awaited<ReturnType<typeof fixture>>;
const home = process.env.OPENCODEX_HOME;
afterEach(() => {
  resetCodexCliSelectionGatesForTests();
  if (home === undefined) delete process.env.OPENCODEX_HOME; else process.env.OPENCODEX_HOME = home;
});

/** One whole update as the worker runs it: durable recovery record, real npm and version child, real observers. */
async function update(f: Fixture, deps: Fixture["deps"], change: (child: WindowsCliChild, step: WindowsCliChildPolicy) => void = () => {}) {
  const config = f.deps.inspectionDeps.configDir;
  if (!existsSync(config)) { mkdirSync(config); await hardenSecretDirAsync(config, { required: true }); }
  process.env.OPENCODEX_HOME = config; resetCodexCliSelectionGatesForTests();
  const id = await approved({ ...f, deps });
  const gate = codexCliUpdateSelectionGate(), fence = createCodexCliUpdateFence();
  const commitWindow = createCodexCliWorkerCommitWindow({ gate, fence, requestId: crypto.randomUUID(), owner: allocateCodexCliUpdateGateOwner(gate) });
  const lines: string[] = [], warn = spyOn(console, "warn").mockImplementation((...args) => { lines.push(args.join(" ")); });
  const started = performance.now();
  try {
    const result = await applyCodexCliUpdate(id, { ...deps, commitWindow,
      startWindowsChild(invocation) { const child = startWindowsCliChild(invocation); change(child, invocation.policy); return child; } });
    console.log("whole update: " + Math.round(performance.now() - started) + " ms, " + result.outcome);
    return { result, log: lines.filter(line => line.includes("Codex CLI update")) };
  } finally { warn.mockRestore(); }
}
const locked = (f: Fixture) => existsSync(join(f.prefix, ".ocx-codex-cli-apply.lock"));
const installed = (f: Fixture) => JSON.parse(readFileSync(join(f.prefix, "node_modules/@openai/codex/package.json"), "utf8")).version;
function settingsAllowed() { const write = beginCodexCliSelectionParentWrite(); write.exit(); return write.entered; }
/** Changes what Windows answers about one handle of the child. Returns the way back. */
function answer(child: WindowsCliChild, handle: bigint, wait: () => number | null, exit?: number) {
  const k = child.native.k, before = { wait: k.WaitForSingleObject, exit: k.GetExitCodeProcess };
  k.WaitForSingleObject = (asked, timeout) => (BigInt(asked) === handle ? wait() : null) ?? before.wait(asked, timeout);
  if (exit !== undefined) k.GetExitCodeProcess = (asked, code) => {
    if (BigInt(asked) !== child.recoveryGuardian) return before.exit(asked, code);
    toBuffer(code as Pointer, 0, 4).writeUInt32LE(exit); return 1;
  };
  return () => { k.WaitForSingleObject = before.wait; k.GetExitCodeProcess = before.exit; };
}

native("a module that does not load by its path is found by name, and a later error says so", () => {
  // -1 is no job, so a script whose Add-Type worked ends with 3.
  const script = WINDOWS_CLI_RECOVERY_OBSERVER_SCRIPT.replace("@JOB@", "-1").replace("@FILE@", "-1").replace("@BODY@", "");
  const notByPath = script.replace("Import-Module -Name $utility", "throw 'not by path'");
  const noType = (text: string) => text.replace("Add-Type -TypeDefinition", "throw");
  const exits = [script, notByPath, noType(script), noType(notByPath)].map(text => Bun.spawnSync([resolveTrustedWindowsPowerShellExe(), "-NoLogo", "-NoProfile",
    "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(text, "utf16le").toString("base64")]).exitCode);
  expect(exits).toEqual([3, 3, 4, 5]);
}, WINDOWS_APPLY_BUDGET_MS);

native("a finished update is reported as such, and the next one is accepted right after it", async () => {
  const f = await fixture(), first = await update(f, f.deps);
  expect(first.result, JSON.stringify(first)).toMatchObject({ outcome: "applied", reason: "verified_target", installedVersion: "1.1.0", leaseRetained: false, cleanupErrors: [] });
  expect(first.log).toEqual([]);
  expect({ locked: locked(f), settings: settingsAllowed() }).toEqual({ locked: false, settings: true });
  const next = artifacts("1.2.0");
  const second = await update(f, { ...f.deps,
    resolveTarget: () => ({ kind: "resolved" as const, version: "1.2.0", integrity: next.set.main.integrity, artifacts: next.set }),
    fetchArtifact: async artifact => artifact.installName === "@openai/codex" ? next.main : next.backing });
  expect(second.result, JSON.stringify(second)).toMatchObject({ outcome: "applied", installedVersion: "1.2.0", leaseRetained: false, cleanupErrors: [] });
  expect({ locked: locked(f), settings: settingsAllowed(), installed: installed(f) }).toEqual({ locked: false, settings: true, installed: "1.2.0" });
}, 2 * WINDOWS_APPLY_BUDGET_MS);

native("an observer that takes longer than the version check may take ends in applied", async () => {
  const f = await fixture();
  const { result, log } = await update(f, f.deps, (child, step) => {
    const until = performance.now() + 11_000;
    if (step === "version") answer(child, child.recoveryGuardian, () => performance.now() < until ? RUNNING : null);
  });
  expect(result, JSON.stringify({ result, log })).toMatchObject({ outcome: "applied", leaseRetained: false, cleanupErrors: [] });
  expect(locked(f)).toBe(false);
}, WINDOWS_APPLY_BUDGET_MS);

native("an observer that fails keeps a finished update applied and is logged", async () => {
  const f = await fixture();
  const { result, log } = await update(f, f.deps, child => { answer(child, child.recoveryGuardian, () => null, 4); });
  expect(result, JSON.stringify({ result, log })).toMatchObject({ outcome: "applied", leaseRetained: false, cleanupErrors: [] });
  expect(log).toEqual(["installer", "version"].map(step => "[opencodex] Codex CLI update, " + step + " step: recovery_observer_exit_4"));
  expect(locked(f)).toBe(false);
}, WINDOWS_APPLY_BUDGET_MS);

for (const [step, reason] of [["installer", "installer_state_unknown"], ["version", "version_process_state_unknown"]] as const) {
  native("an unconfirmed " + step + " process stays unclear, whatever its observer answers", async () => {
    const f = await fixture(); let back = () => {};
    const { result, log } = await update(f, f.deps, (child, at) => {
      if (at === step) back = answer(child, child.process, () => WAIT_FAILED, 4);
    });
    back();
    expect(result, JSON.stringify({ result, log })).toMatchObject({ outcome: "ambiguous", reason, leaseRetained: true });
    expect(log).toEqual(["[opencodex] Codex CLI update, " + step + " step: process_wait_failed"]);
    expect(await released()).toBe(true);
  }, WINDOWS_APPLY_BUDGET_MS);
}

native("an observer that never ends keeps the result unclear and says why", async () => {
  const f = await fixture(); let back = () => {};
  const { result, log } = await update(f, f.deps, (child, step) => {
    if (step !== "version") return;
    child.observerWaitMs = 250; back = answer(child, child.recoveryGuardian, () => RUNNING);
  });
  back();
  expect(result, JSON.stringify({ result, log })).toMatchObject({ outcome: "ambiguous", reason: "version_process_state_unknown", installedVersion: "1.1.0", leaseRetained: true });
  expect(log).toEqual(["[opencodex] Codex CLI update, version step: recovery_observer_timeout"]);
  expect(locked(f)).toBe(true);
  expect(await released()).toBe(true);
}, WINDOWS_APPLY_BUDGET_MS);

/** With the true answers back, the same process can release what the unclear result kept. */
async function released() {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    for (const end = performance.now() + 60_000; performance.now() < end; await Bun.sleep(100)) if (await recoverWindowsCodexCliInstallations() > 0) return true;
    return false;
  } finally { warn.mockRestore(); }
}
