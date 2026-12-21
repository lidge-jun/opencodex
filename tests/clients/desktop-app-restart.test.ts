import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { listCodexDesktopShellPids, restartCodexDesktopApp, type DesktopAppRestartIo } from "../../src/codex/desktop-app-restart";
import {
  codexCliUpdateSelectionGate,
  beginCodexCliSelectionParentWrite,
  createWorkerCommitWindow, createCodexCliUpdateFence,
} from "../../src/codex/cli-update-selection-gate";
import { classifyDesktopPicker, readCodexCatalogBinding, readCodexDesktopPickerState } from "../../src/codex/desktop-app/picker-freshness";
import type { DesktopAppAdapter, DesktopProcess } from "../../src/codex/desktop-app/types";
import { windowsDesktopAppAdapter, WINDOWS_PACKAGE_PROCESS_SCRIPT } from "../../src/codex/desktop-app/windows";
import * as appServerProcesses from "../../src/codex/app-server-processes";
import { handleDesktopAppRestart } from "../../src/cli/restart-scope";
import { setTrustedWindowsElevationExecutablesForTests } from "../../src/lib/windows-elevation";
import { removeTreeWithRetry } from "../helpers/remove-tree";

/**
 * #2292: the desktop restart is the one path in the CLI that terminates a user's
 * app. Every branch is driven through the io seam so the guards are proved on
 * any platform, not asserted from a comment.
 */

const PS = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const TASKKILL = "C:\\Windows\\System32\\taskkill.exe";
const INSTALL = "C:\\Program Files\\WindowsApps\\OpenAI.Codex_2p2nqsd0c76g0";
const AUMID = "OpenAI.Codex_2p2nqsd0c76g0!App";

function withTrustedExes<T>(run: () => T): T {
  setTrustedWindowsElevationExecutablesForTests({ powershell: PS, taskkill: TASKKILL });
  try {
    return run();
  } finally {
    setTrustedWindowsElevationExecutablesForTests(null);
  }
}

interface Call { file: string; args: string[]; desktopPayload?: string }

describe.skipIf(process.platform !== "win32")("Windows membership through the real PowerShell prefilter", () => {
  for (const [label, root, executable] of [
    ["forward-slash images under a backslash root", INSTALL, INSTALL.replaceAll("\\", "/") + "/ChatGPT.exe"],
    ["backslash images under a forward-slash root", INSTALL.replaceAll("\\", "/"), INSTALL + "\\ChatGPT.exe"],
  ] as const) {
    test(label, () => {
      const sibling = executable.replace(/([\\/])ChatGPT\.exe$/, "-evil$1ChatGPT.exe");
      const psLiteral = (value: string) => "'" + value.replaceAll("'", "''") + "'";
      const fixture = [
        // These functions shadow the CIM cmdlets: the generated list-only script
        // sees synthetic rows and never enumerates or controls real processes.
        "function Get-CimInstance {",
        "  param([string]$ClassName, [string]$Filter)",
        "  if ($ClassName -cne 'Win32_Process' -or $Filter -cne \"Name='ChatGPT.exe'\") { throw 'Unexpected fixture query' }",
        "  @(",
        `    [pscustomobject]@{ ProcessId = 1000; ParentProcessId = 900; CreationDate = [datetime]'2026-09-15T00:00:00Z'; ExecutablePath = ${psLiteral(executable)} }`,
        `    [pscustomobject]@{ ProcessId = 2000; ParentProcessId = 900; CreationDate = [datetime]'2026-09-15T00:00:00Z'; ExecutablePath = ${psLiteral(sibling)} }`,
        "  )",
        "}",
        "function Invoke-CimMethod {",
        "  param($InputObject, [string]$MethodName)",
        "  if ($MethodName -cne 'GetOwner' -or $InputObject.ProcessId -notin @(1000, 2000)) { throw 'Unexpected fixture owner query' }",
        "  [pscustomobject]@{ ReturnValue = 0; Domain = ''; User = ([Security.Principal.WindowsIdentity]::GetCurrent()).Name }",
        "}",
      ].join("\n");
      let rawListing = "";
      const listed = withTrustedExes(() => windowsDesktopAppAdapter.listProcesses((file, args, options) => {
        expect(file).toBe(PS);
        expect(args.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-Command"]);
        // Synthetic PIDs must never reach a real token lookup: it could open an
        // unrelated live process if one happens to own the synthetic PID.
        const script = args[3]!.replace(appServerProcesses.WINDOWS_TOKEN_TYPE_POWERSHELL, "$tok=$null");
        rawListing = execFileSync(file, [...args.slice(0, 3), fixture + "\n" + script], {
          encoding: "utf8",
          timeout: 10_000,
          windowsHide: true,
          env: options?.env,
        });
        return rawListing;
      }, { id: AUMID.replace("!App", ""), root, relaunch: AUMID }));
      // The real prefilter admits both lexical prefixes despite mixed slashes.
      // The shared JS boundary check then removes the similarly named sibling.
      expect(rawListing.trim().split(/\r?\n/).map(line => Number(line.split(" ")[0]))).toEqual([1000, 2000]);
      expect(listed?.map(entry => ({ pid: entry.pid, executable: entry.executable }))).toEqual([
        { pid: 1000, executable },
      ]);
    }, 15_000);
  }
});

describe("Windows package process probe contract", () => {
  test("uses the shared token SID fast path with GetOwner fallback inside the script-size limit", () => {
    const script = WINDOWS_PACKAGE_PROCESS_SCRIPT;
    expect(script).toContain(appServerProcesses.WINDOWS_TOKEN_TYPE_POWERSHELL);
    expect(script).toContain(appServerProcesses.WINDOWS_TOKEN_SID_POWERSHELL);
    expect(script).toMatch(/\$mySid\s*=\s*\$id\.User\.Value/);
    expect(script).toContain("$sid -eq $mySid");
    expect(script).toContain("$reused");
    expect(script).toContain("Invoke-CimMethod -InputObject $_ -MethodName GetOwner");
    expect(script).not.toContain("Add-Type");
    expect(script.length).toBeLessThanOrEqual(8_191);
  });
});

describe.skipIf(process.platform !== "win32")("Windows package process owner token path", () => {
  const psLiteral = (value: string) => "'" + value.replaceAll("'", "''") + "'";
  const currentIdentity = "[Security.Principal.WindowsIdentity]::GetCurrent().Name";

  function runProbe(
    fixture: string,
    transform: (script: string) => string = script => script,
  ): { raw: string; listed: DesktopProcess[] | null } {
    let rawListing = "";
    const listed = withTrustedExes(() => windowsDesktopAppAdapter.listProcesses((file, args, options) => {
      expect(file).toBe(PS);
      expect(args.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-Command"]);
      const script = transform(args[3]!);
      rawListing = execFileSync(file, [...args.slice(0, 3), fixture + "\n" + script], {
        encoding: "utf8",
        timeout: 20_000,
        windowsHide: true,
        env: options?.env,
      });
      return rawListing;
    }, { id: AUMID.replace("!App", ""), root: INSTALL, relaunch: AUMID }));
    return { raw: rawListing, listed };
  }

  function cimRowFixture(pid: number, creationDate: string): string {
    return [
      "function Get-CimInstance {",
      "  param([string]$ClassName, [string]$Filter)",
      "  if ($ClassName -cne 'Win32_Process' -or $Filter -cne \"Name='ChatGPT.exe'\") { throw 'Unexpected fixture query' }",
      `  @([pscustomobject]@{ ProcessId = ${pid}; ParentProcessId = 900; CreationDate = ${creationDate}; ExecutablePath = ${psLiteral(INSTALL + "\\ChatGPT.exe")}; CommandLine = 'fixture-desktop' })`,
      "}",
    ].join("\n");
  }

  // Each case starts PowerShell synchronously; a cold start can exceed the 5 s default.
  const ownerTokenCaseTimeoutMs = 30_000;

  const forbidGetOwner = "function Invoke-CimMethod { param($InputObject,[string]$MethodName) throw 'GetOwner must not run' }";
  const allowGetOwner = [
    "function Invoke-CimMethod {",
    "  param($InputObject,[string]$MethodName)",
    "  if ($MethodName -cne 'GetOwner') { throw 'Unexpected fixture owner query' }",
    `  [pscustomobject]@{ ReturnValue = 0; Domain = ''; User = (${currentIdentity}) }`,
    "}",
  ].join("\n");

  test("a live same-SID PID is admitted without GetOwner", () => {
    const created = `((Get-Process -Id ${process.pid}).StartTime.ToUniversalTime())`;
    const { raw, listed } = runProbe(cimRowFixture(process.pid, created) + "\n" + forbidGetOwner);
    expect(raw.trim().split(/\r?\n/).map(line => Number(line.split(" ")[0]))).toEqual([process.pid]);
    expect(listed?.map(entry => entry.pid)).toEqual([process.pid]);
  }, ownerTokenCaseTimeoutMs);

  test("an unopenable synthetic PID falls back to GetOwner", () => {
    const { listed } = runProbe(
      cimRowFixture(0, "[datetime]'2026-09-15T00:00:00Z'") + "\n" + allowGetOwner,
    );
    expect(listed?.map(entry => entry.pid)).toEqual([0]);
  }, ownerTokenCaseTimeoutMs);

  test("a readable foreign SID is excluded without falling back to GetOwner", () => {
    const created = `((Get-Process -Id ${process.pid}).StartTime.ToUniversalTime())`;
    const { raw, listed } = runProbe(
      cimRowFixture(process.pid, created) + "\n" + forbidGetOwner,
      script => script.replace(/\$mySid\s*=\s*\$id\.User\.Value/, "$mySid='S-1-5-21-0-0-0-0'"),
    );
    expect(raw.trim()).toBe("");
    expect(listed).toEqual([]);
  }, ownerTokenCaseTimeoutMs);

  test("a reused PID with a mismatched creation time is skipped without GetOwner", () => {
    const { raw, listed } = runProbe(
      cimRowFixture(process.pid, "[datetime]'2000-01-01T00:00:00Z'") + "\n" + forbidGetOwner,
    );
    expect(raw.trim()).toBe("");
    expect(listed).toEqual([]);
  }, ownerTokenCaseTimeoutMs);

  test("token and GetOwner failure skips the row instead of failing the probe", () => {
    const failedOwner = [
      "function Invoke-CimMethod {",
      "  param($InputObject,[string]$MethodName)",
      "  [pscustomobject]@{ ReturnValue = 2; Domain = ''; User = '' }",
      "}",
    ].join("\n");
    const { raw, listed } = runProbe(
      cimRowFixture(0, "[datetime]'2026-09-15T00:00:00Z'") + "\n" + failedOwner,
    );
    expect(raw.trim()).toBe("");
    expect(listed).toEqual([]);
  }, ownerTokenCaseTimeoutMs);
});

/** Scripted exec seam: discovery, then process list, then whatever the branch does. */
/**
 * A lock path this case owns. The restart takes a singleton lock, so a case using the
 * real default path would fail with restart_in_flight after any interrupted run, and
 * would write into a directory the tests do not own.
 */
function isolatedLock(): { lockPath: string } {
  return { lockPath: join(mkdtempSync(join(tmpdir(), "ocx-desktop-restart-")), "lock") };
}

function scriptedIo(options: {
  discovery?: string;
  processes?: string;
  aliveFor?: (pid: number, poll: number) => boolean;
  calls: Call[];
  ancestry?: number[];
  throwOn?: (file: string, args: readonly string[]) => boolean;
}): DesktopAppRestartIo {
  const polls = new Map<number, number>();
  // A process that has exited must also STOP BEING LISTED. Modelling exit only through
  // isAlive made these doubles unable to express the defect measured on a real Windows
  // host, where the ladder recorded a stop that never happened; the enumeration is the
  // authoritative signal and the double has to behave like one.
  const dead = new Set<number>();
  return {
    platform: "win32",
    // A per-case lock path. The restart now takes a singleton lock, and without this
    // the suite would contend on the developer's real ~/.opencodex lock - a leftover
    // from an interrupted run would then fail every case with restart_in_flight, and a
    // passing run would leave state behind in a directory the tests do not own.
    lock: isolatedLock(),
    ancestryPids: () => options.ancestry ?? [4242],
    sleep: () => {},
    now: (() => { let t = 0; return () => (t += 500); })(),
    isAlive: pid => {
      const n = (polls.get(pid) ?? 0) + 1;
      polls.set(pid, n);
      const alive = options.aliveFor ? options.aliveFor(pid, n) : false;
      if (!alive) dead.add(pid);
      return alive;
    },
    execFile: (file, args, execOptions) => {
      const desktopPayload = execOptions?.env?.OPENCODEX_DESKTOP_COMMAND_PAYLOAD;
      options.calls.push({ file, args: [...args], ...(desktopPayload ? { desktopPayload } : {}) });
      if (options.throwOn?.(file, args)) throw new Error("exec failed");
      const joined = args.join(" ");
      if (joined.includes("Get-AppxPackage")) return options.discovery ?? "MISS";
      if (joined.includes("Win32_Process")) {
        const listing = options.processes ?? "";
        if (dead.size === 0) return listing;
        return listing
          .split("\n")
          .filter(line => {
            const pid = Number(line.trim().split(/\s+/)[0]);
            return !Number.isSafeInteger(pid) || !dead.has(pid);
          })
          .join("\n");
      }
      return "";
    },
  };
}

const DISCOVERY = [AUMID.replace("!App", ""), INSTALL, AUMID].join("\n");

// The guard follows the test preload's OCX_TEST_HOME_GUARD, as the home guard does, rather than
// NODE_ENV: Bun's test runner keeps an inherited NODE_ENV, and a real `NODE_ENV=test ocx ...`
// must still restart the app.
describe("the test-runner guard follows the test preload, not NODE_ENV", () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalGuard = process.env.OCX_TEST_HOME_GUARD;
  afterEach(() => {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    if (originalGuard === undefined) delete process.env.OCX_TEST_HOME_GUARD;
    else process.env.OCX_TEST_HOME_GUARD = originalGuard;
  });

  test("an armed test process is guarded even when NODE_ENV was inherited as something else", () => {
    process.env.NODE_ENV = "development";
    const result = restartCodexDesktopApp({ lock: isolatedLock(), platform: "win32" });
    expect(result.reason).toBe("test_environment");
  });

  test("a process the test preload did not arm restarts as usual even with NODE_ENV=test", () => {
    process.env.NODE_ENV = "test";
    process.env.OCX_TEST_HOME_GUARD = "0";
    // discover() answers without exec, so this never reaches the OS.
    const adapter = { ...windowsDesktopAppAdapter, discover: () => null };
    const result = restartCodexDesktopApp({ lock: isolatedLock(), platform: "win32", adapter });
    expect(result.reason).toBe("package_discovery_failed");
  });
});

describe("Codex desktop app restart (#2292)", () => {
  test("an unreadable Windows root command line refuses before stop and leaves the restart lock reusable", () => {
    const calls: Call[] = [];
    const io = scriptedIo({ discovery: DISCOVERY, processes: `1000 900 2026-01-01T00:00:00Z ${INSTALL}\\app\\ChatGPT.exe\t`, calls });
    withTrustedExes(() => {
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(restartCodexDesktopApp(io)).toEqual({ attempted: false, stopped: [], surviving: [], relaunch: "skipped", reason: "relaunch_context_failed" });
      }
    });
    expect(calls.some(call => call.file === TASKKILL || /CloseMainWindow|Start-Process|OpenCodexPackageActivation/.test(call.args.join(" ")))).toBe(false);
  });

  test("a relaunch-context failure refuses before any process is signalled and releases the lock", () => {
    const calls: Call[] = [];
    const io = scriptedIo({ discovery: DISCOVERY, processes: `1000 900 2026-01-01T00:00:00Z ${INSTALL}\\app\\ChatGPT.exe`, calls });
    io.adapter = { ...windowsDesktopAppAdapter, captureRelaunchContext: () => { throw new Error("conflicting context"); } };
    withTrustedExes(() => {
      const first = restartCodexDesktopApp(io), second = restartCodexDesktopApp(io);
      expect(first).toEqual({ attempted: false, stopped: [], surviving: [], relaunch: "skipped", reason: "relaunch_context_failed" });
      expect(second.reason).toBe("relaunch_context_failed");
    });
    expect(calls.some(call => call.file === TASKKILL || call.args.join(" ").includes("CloseMainWindow") || call.args.join(" ").includes("Start-Process"))).toBe(false);
  });
  // macOS and Linux are no longer no-ops: they have real adapters. What survives from the
  // original assertion is that a platform with NO adapter still refuses without execing
  // anything, which is the fail-closed property the old windows_only case was really
  // protecting.
  test("is a no-op on a platform with no adapter and never execs anything", () => {
    const calls: Call[] = [];
    const result = restartCodexDesktopApp({
          lock: isolatedLock(),
      platform: "freebsd",
      execFile: (f, a) => { calls.push({ file: f, args: [...a] }); return ""; },
    });
    expect(result).toEqual({
      attempted: false, stopped: [], surviving: [], relaunch: "skipped", reason: "unsupported_platform",
    });
    expect(calls).toEqual([]);
  });

  // A test that reaches the restart without injecting an adapter or exec used to drive the real
  // OS adapter: on a developer Mac `performCodexRestart` tests quit the user's ChatGPT (Codex)
  // app and relaunched it through `/usr/bin/open` with the runner's sandbox HOME, logged out.
  // win32 keeps the pre-fix run harmless off Windows (no PowerShell to discover anything with).
  test("under the test runner, the real OS adapter is never used without an injected one", () => {
    const result = restartCodexDesktopApp({ lock: isolatedLock(), platform: "win32" });
    expect(result).toEqual({
      attempted: false, stopped: [], surviving: [], relaunch: "skipped", reason: "test_environment",
    });
  });

  // An injected adapter still execs through the platform default when no exec is injected, so
  // only an injected exec proves the caller is simulating the OS.
  test("an injected adapter without an injected exec still never reaches the OS", () => {
    const result = restartCodexDesktopApp({ lock: isolatedLock(), platform: "win32", adapter: windowsDesktopAppAdapter });
    expect(result.reason).toBe("test_environment");
  });

  // win32 keeps this call away from the OS on macOS and Linux even if the guard regressed.
  test("the CLI says why nothing was restarted under the test runner", async () => {
    const out: string[] = [];
    const log = { log: (...a: unknown[]) => { out.push(a.join(" ")); }, error: (...a: unknown[]) => { out.push(a.join(" ")); } };
    const result = await handleDesktopAppRestart(log, { platform: "win32", lock: isolatedLock() });
    expect(result.reason).toBe("test_environment");
    expect(out.join("\n")).toContain("OCX_TEST_HOME_GUARD");
  });

  test("fails closed when the package cannot be identified, killing nothing", () => {
    const calls: Call[] = [];
    const result = withTrustedExes(() => restartCodexDesktopApp(scriptedIo({ discovery: "MISS", calls })));
    expect(result.attempted).toBe(false);
    expect(result.reason).toBe("package_discovery_failed");
    expect(calls.some(c => c.file === TASKKILL)).toBe(false);
    expect(calls.some(c => c.args.join(" ").includes("Start-Process"))).toBe(false);
  });

  test("a discovery probe that throws is also fail-closed", () => {
    const calls: Call[] = [];
    const result = withTrustedExes(() => restartCodexDesktopApp(scriptedIo({
      discovery: DISCOVERY, calls, throwOn: (_f, a) => a.join(" ").includes("Get-AppxPackage"),
    })));
    expect(result.reason).toBe("package_discovery_failed");
    expect(calls.some(c => c.file === TASKKILL)).toBe(false);
  });

  test("closes the root gracefully and relaunches through the DISCOVERED aumid", () => {
    const calls: Call[] = [];
    const result = withTrustedExes(() => restartCodexDesktopApp(scriptedIo({
      discovery: DISCOVERY, processes: "1000 900 2026-08-22T10:00:00.000Z", calls,
      aliveFor: (_pid, poll) => poll <= 2,
    })));
    expect(result).toEqual({ attempted: true, stopped: [1000], surviving: [], relaunch: "started" });
    expect(calls.some(c => c.args.join(" ").includes("CloseMainWindow"))).toBe(true);
    // Graceful exit means no forced pass at all.
    expect(calls.some(c => c.file === TASKKILL)).toBe(false);
    const launch = calls.find(c => c.args.join(" ").includes("Start-Process"));
    expect(launch?.args.join(" ")).toContain(AUMID);
  });


  for (const [label, root, executable, isMember] of [
    ["forward-slash executable under backslash root", INSTALL, INSTALL.replaceAll("\\", "/") + "/ChatGPT.exe", true],
    ["backslash executable under forward-slash root", INSTALL.replaceAll("\\", "/"), INSTALL + "\\ChatGPT.exe", true],
    ["forward-slash sibling outside backslash root", INSTALL, INSTALL.replaceAll("\\", "/") + "-evil/ChatGPT.exe", false],
    ["backslash sibling outside forward-slash root", INSTALL.replaceAll("\\", "/"), INSTALL + "-evil\\ChatGPT.exe", false],
  ] as const) {
    test(label, () => {
      const calls: Call[] = [];
      const result = withTrustedExes(() => restartCodexDesktopApp(scriptedIo({
        discovery: [AUMID.replace("!App", ""), root, AUMID].join("\n"),
        processes: `1000 900 T0 ${executable}`,
        calls,
        aliveFor: (_pid, poll) => poll <= 2,
      })));
      if (isMember) {
        expect(result).toEqual({ attempted: true, stopped: [1000], surviving: [], relaunch: "started" });
        expect(calls.some(c => c.args.join(" ").includes("CloseMainWindow"))).toBe(true);
      } else {
        expect(result.reason).toBe("no_targets");
        expect(result.attempted).toBe(false);
        expect(calls.some(c => c.args.join(" ").includes("CloseMainWindow"))).toBe(false);
        expect(calls.some(c => c.args.join(" ").includes("Start-Process"))).toBe(false);
      }
      expect(calls.some(c => c.file === TASKKILL)).toBe(false);
    });
  }

  test("forces only after the graceful window elapses", () => {
    const calls: Call[] = [];
    const result = withTrustedExes(() => restartCodexDesktopApp(scriptedIo({
      discovery: DISCOVERY, processes: "1000 900 2026-08-22T10:00:00.000Z", calls,
      // Alive through the graceful window, dead once taskkill has run.
      aliveFor: (_pid, poll) => poll <= 31,
    })));
    expect(result.relaunch).toBe("started");
    expect(result.stopped).toEqual([1000]);
    const kill = calls.find(c => c.file === TASKKILL);
    expect(kill?.args).toEqual(["/PID", "1000", "/T", "/F"]);
  });

  test("a surviving target blocks the relaunch", () => {
    const calls: Call[] = [];
    const result = withTrustedExes(() => restartCodexDesktopApp(scriptedIo({
      discovery: DISCOVERY, processes: "1000 900 2026-08-22T10:00:00.000Z", calls, aliveFor: () => true,
    })));
    expect(result.surviving).toEqual([1000]);
    expect(result.relaunch).toBe("skipped");
    expect(result.reason).toBe("targets_survived");
    expect(calls.some(c => c.args.join(" ").includes("Start-Process"))).toBe(false);
  });

  test("refuses to kill its own ancestry", () => {
    const calls: Call[] = [];
    const result = withTrustedExes(() => restartCodexDesktopApp(scriptedIo({
      discovery: DISCOVERY, processes: "1000 900 2026-08-22T10:00:00.000Z", calls, ancestry: [1000, 55],
    })));
    expect(result.reason).toBe("self_ancestry");
    expect(calls.some(c => c.file === TASKKILL)).toBe(false);
    expect(calls.some(c => c.args.join(" ").includes("CloseMainWindow"))).toBe(false);
  });

  test("only package-tree roots are targeted, and children are not killed twice", () => {
    const calls: Call[] = [];
    // 1000 is the root; 1001 and 1002 are its children inside the package tree.
    const result = withTrustedExes(() => restartCodexDesktopApp(scriptedIo({
      discovery: DISCOVERY, processes: "1000 900 T0\n1001 1000 T1\n1002 1000 T2", calls,
      aliveFor: (_pid, poll) => poll <= 1,
    })));
    expect(result.stopped).toEqual([1000]);
    const closes = calls.filter(c => c.args.join(" ").includes("CloseMainWindow"));
    expect(closes).toHaveLength(1);
  });

  test("no running desktop app is reported rather than treated as a failure", () => {
    const calls: Call[] = [];
    const result = withTrustedExes(() => restartCodexDesktopApp(scriptedIo({
      discovery: DISCOVERY, processes: "", calls,
    })));
    expect(result.reason).toBe("no_targets");
    expect(result.attempted).toBe(false);
  });

  test("the relaunch identifier comes from discovery, never a hardcoded package", () => {
    const calls: Call[] = [];
    const betaAumid = "OpenAI.CodexBeta_9zzzzzzzzzzzz!App";
    withTrustedExes(() => restartCodexDesktopApp(scriptedIo({
      discovery: ["OpenAI.CodexBeta_9zzzzzzzzzzzz", INSTALL, betaAumid].join("\n"),
      processes: "1000 900 2026-08-22T10:00:00.000Z", calls, aliveFor: () => false,
    })));
    const launch = calls.find(c => c.args.join(" ").includes("Start-Process"));
    expect(launch?.args.join(" ")).toContain(betaAumid);
    expect(launch?.args.join(" ")).not.toContain("2p2nqsd0c76g0");
  });

  test("the process probe is scoped to the discovered install location", () => {
    const calls: Call[] = [];
    withTrustedExes(() => restartCodexDesktopApp(scriptedIo({
      discovery: DISCOVERY, processes: "1000 900 2026-08-22T10:00:00.000Z", calls, aliveFor: () => false,
    })));
    const probe = calls.find(c => c.args.join(" ").includes("Win32_Process"));
    const script = probe?.args.join(" ") ?? "";
    expect(script).toContain("Name='ChatGPT.exe'");
    expect(script).toContain("StartsWith($root, 'OrdinalIgnoreCase')");
    expect(JSON.parse(Buffer.from(probe?.desktopPayload ?? "", "base64").toString("utf8"))).toEqual({ root: INSTALL });
    expect(script).toContain("OrdinalIgnoreCase");
  });

  test("every probe is bounded by a timeout", () => {
    const seen: (number | undefined)[] = [];
    withTrustedExes(() => restartCodexDesktopApp({
          lock: isolatedLock(),
      platform: "win32",
      ancestryPids: () => [4242],
      sleep: () => {},
      isAlive: () => false,
      execFile: (_file, args, options) => {
        seen.push(options?.timeout);
        return args.join(" ").includes("Get-AppxPackage") ? DISCOVERY : "1000 900";
      },
    }));
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(t => typeof t === "number" && t > 0)).toBe(true);
  });
});


describe("Codex desktop app restart — kill-authority guards (#2292)", () => {
  test("the process probe is scoped to the CURRENT USER, not just the package path", () => {
    const calls: Call[] = [];
    withTrustedExes(() => restartCodexDesktopApp(scriptedIo({
      discovery: DISCOVERY, processes: "1000 900 T0", calls, aliveFor: () => false,
    })));
    const probe = calls.find(c => c.args.join(" ").includes("Win32_Process"));
    const script = probe?.args.join(" ") ?? "";
    // An MSIX InstallLocation under WindowsApps is shared between accounts, so
    // path scoping alone would match another user's desktop app.
    expect(script).toContain("GetOwner");
    expect(script).toContain("WindowsIdentity");
  });

  test("a PID recycled during the graceful wait is never force-killed", () => {
    const calls: Call[] = [];
    let listings = 0;
    const io: DesktopAppRestartIo = {
      platform: "win32",
      ancestryPids: () => [4242],
      sleep: () => {},
      now: (() => { let t = 0; return () => (t += 500); })(),
      isAlive: () => true,           // never exits, so the forced pass is reached
      execFile: (file, args) => {
        calls.push({ file, args: [...args] });
        const joined = args.join(" ");
        if (joined.includes("Get-AppxPackage")) return DISCOVERY;
        if (joined.includes("Win32_Process")) {
          listings += 1;
          // First two listings: the process we verified. Third (pre-taskkill
          // re-check): same PID, different CreationDate — a recycled PID.
          return listings >= 3 ? "1000 900 T-RECYCLED" : "1000 900 T0";
        }
        return "";
      },
    };
    const result = withTrustedExes(() => restartCodexDesktopApp(io));
    expect(calls.some(c => c.file === TASKKILL)).toBe(false);
    expect(result.surviving).toEqual([]);
  });

  test("an unreadable ancestry chain fails closed instead of assuming we are outside it", () => {
    const calls: Call[] = [];
    const result = withTrustedExes(() => restartCodexDesktopApp({
          lock: isolatedLock(),
      platform: "win32",
      sleep: () => {},
      isAlive: () => false,
      // No ancestryPids override: production walks the chain via CIM, and here
      // that walk throws.
      execFile: (file, args) => {
        calls.push({ file, args: [...args] });
        const joined = args.join(" ");
        if (joined.includes("Get-AppxPackage")) return DISCOVERY;
        if (joined.includes("ProcessId=")) throw new Error("cim unavailable");
        if (joined.includes("Win32_Process")) return "1000 900 T0";
        return "";
      },
    }));
    expect(result.reason).toBe("self_ancestry");
    expect(calls.some(c => c.file === TASKKILL)).toBe(false);
    expect(calls.some(c => c.args.join(" ").includes("CloseMainWindow"))).toBe(false);
  });

  test("the ancestry walk climbs past the immediate parent", () => {
    const calls: Call[] = [];
    const parents: Record<number, string> = { 900: "800", 800: "1000", 1000: "0" };
    const result = withTrustedExes(() => restartCodexDesktopApp({
          lock: isolatedLock(),
      platform: "win32",
      sleep: () => {},
      isAlive: () => false,
      execFile: (file, args) => {
        calls.push({ file, args: [...args] });
        const joined = args.join(" ");
        if (joined.includes("Get-AppxPackage")) return DISCOVERY;
        const hop = /ProcessId=(\d+)/.exec(joined);
        // The chain is self -> 900 -> 800 -> 1000, so the target IS an ancestor
        // several hops up. A process.ppid-only check would have missed it.
        if (hop) return parents[Number(hop[1])] ?? String(900);
        if (joined.includes("Win32_Process")) return "1000 900 T0";
        return "";
      },
    }));
    expect(result.reason).toBe("self_ancestry");
    expect(calls.some(c => c.file === TASKKILL)).toBe(false);
  });
});


describe("#2557 a failed probe is not an absent app", () => {
  test("an enumeration that throws reports process_probe_failed, not no_targets", () => {
    // Returning [] on a throwing probe made "we could not look" indistinguishable from
    // "we looked and found nothing", so the CLI said the app was not running and silently
    // skipped the restart the user asked for.
    const calls: Call[] = [];
    const result = withTrustedExes(() => restartCodexDesktopApp(scriptedIo({
      discovery: DISCOVERY,
      calls,
      throwOn: (_file, args) => args.join(" ").includes("Win32_Process"),
    })));
    expect(result.reason).toBe("process_probe_failed");
    expect(result.attempted).toBe(false);
    // Fail closed: nothing was terminated and nothing was relaunched on unreadable evidence.
    expect(result.stopped).toEqual([]);
    expect(result.relaunch).toBe("skipped");
  });

  test("an empty enumeration still reports no_targets", () => {
    // The two states must stay distinguishable in both directions.
    const calls: Call[] = [];
    const result = withTrustedExes(() => restartCodexDesktopApp(scriptedIo({
      discovery: DISCOVERY, processes: "", calls,
    })));
    expect(result.reason).toBe("no_targets");
  });

  test("the probe script separates PowerShell statements with newlines", () => {
    // Joined with spaces, `$ErrorActionPreference='SilentlyContinue' $root = '...'` is one
    // malformed statement and PowerShell rejects the whole script.
    const calls: Call[] = [];
    withTrustedExes(() => restartCodexDesktopApp(scriptedIo({
      discovery: DISCOVERY, processes: "", calls,
    })));
    const probe = calls.find(call => call.args.join(" ").includes("Win32_Process"));
    expect(probe).toBeTruthy();
    const script = probe!.args[probe!.args.length - 1]!;
    expect(script).toContain("SilentlyContinue'\n");
    expect(script).not.toContain("SilentlyContinue' $root");
  });
});

describe("desktop picker freshness inputs (#4761)", () => {
  const install = { id: "fixture", root: "/Applications/ChatGPT.app", relaunch: "fixture" };
  const shellExe = "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT";
  const helperExe = "/Applications/ChatGPT.app/Contents/Frameworks/Helper";
  function fixtureAdapter(listed: DesktopProcess[] | null, discovered = true): DesktopAppAdapter {
    const refuse = () => { throw new Error("a read-only probe must not act"); };
    return {
      discover: () => discovered ? install : null,
      listProcesses: () => listed,
      isShell: entry => entry.executable === shellExe,
      ancestryPids: () => [],
      requestQuit: refuse,
      forceStop: refuse,
      captureRelaunchContext: refuse,
      relaunch: refuse,
    };
  }
  const exec = () => { throw new Error("the fixture adapter never execs"); };
  const listed: DesktopProcess[] = [
    { pid: 10, parentPid: 1, createdAt: "a", executable: shellExe },
    { pid: 11, parentPid: 10, createdAt: "b", executable: helperExe },
    { pid: 12, parentPid: 10, createdAt: "c", executable: shellExe },
  ];

  test("lists only root shells, and null when discovery or the probe fails", () => {
    expect(listCodexDesktopShellPids({ adapter: fixtureAdapter(listed), execFile: exec })).toEqual([10]);
    expect(listCodexDesktopShellPids({ adapter: fixtureAdapter([]), execFile: exec })).toEqual([]);
    expect(listCodexDesktopShellPids({ adapter: fixtureAdapter(null), execFile: exec })).toBeNull();
    expect(listCodexDesktopShellPids({ adapter: fixtureAdapter(listed, false), execFile: exec })).toBeNull();
  });

  test("does not mistake a newer shell for proof that it loaded the current binding", () => {
    // The shell may have loaded catalog A before an earlier sync rebound config.toml to
    // the already-existing catalog B. B's older mtime cannot distinguish that case.
    expect(classifyDesktopPicker([2_000, 3_000], 1_000)).toBe("unknown");
    expect(classifyDesktopPicker([2_000, 1_000], 1_000)).toBe("stale");
    expect(classifyDesktopPicker([500], 1_000)).toBe("stale");
    expect(classifyDesktopPicker([500, null], 1_000)).toBe("stale");
    expect(classifyDesktopPicker([null, 500], 1_000)).toBe("stale");
    expect(classifyDesktopPicker([1_000, null], 1_000)).toBe("stale");
    expect(classifyDesktopPicker([null, null], 1_000)).toBe("unknown");
    expect(classifyDesktopPicker([], 1_000)).toBe("not_running");
    expect(classifyDesktopPicker([], null)).toBe("not_running");
    expect(classifyDesktopPicker(null, 1_000)).toBe("unknown");
    expect(classifyDesktopPicker([2_000, null], 1_000)).toBe("unknown");
    expect(classifyDesktopPicker([null, 2_000], 1_000)).toBe("unknown");
    expect(classifyDesktopPicker([2_000], null)).toBe("unknown");
  });

  test("reads shell start times and the bound catalog's mtime through its seams", () => {
    const read = (binding: string | null, catalogMtimeMs: number | null, starts: Map<number, number | null>) => readCodexDesktopPickerState({
      adapter: fixtureAdapter(listed), execFile: exec,
      readStartMs: pids => { expect(pids).toEqual([10]); return starts; },
      catalogBinding: () => binding,
      catalogMtimeMs: path => { expect(path).toBe("/codex/opencodex-catalog.json"); return catalogMtimeMs; },
    });
    const bound = "/codex/opencodex-catalog.json";
    expect(read(bound, 1_000, new Map([[10, 5_000]]))).toBe("unknown");
    expect(read(bound, 9_000, new Map([[10, 5_000]]))).toBe("stale");
    expect(read(bound, 1_000, new Map([[10, null]]))).toBe("unknown");
    expect(read(bound, null, new Map([[10, 5_000]]))).toBe("unknown");
    // No model_catalog_json: the shell shows Codex's own roster, which no local file dates.
    expect(read(null, 1_000, new Map([[10, 5_000]]))).toBe("unknown");
  });

  test("the catalog binding is the configured model_catalog_json, never the default-path fallback", () => {
    const home = mkdtempSync(join(tmpdir(), "ocx-picker-binding-"));
    const previous = process.env.CODEX_HOME;
    process.env.CODEX_HOME = home;
    try {
      expect(readCodexCatalogBinding()).toBeNull();
      writeFileSync(join(home, "config.toml"), 'model = "gpt-5.5"\n');
      writeFileSync(join(home, "opencodex-catalog.json"), "{}\n");
      expect(readCodexCatalogBinding()).toBeNull();
      writeFileSync(join(home, "config.toml"), 'model_catalog_json = "opencodex-catalog.json"\n');
      expect(readCodexCatalogBinding()).toBe(join(realpathSync.native(home), "opencodex-catalog.json"));
    } finally {
      if (previous === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previous;
      removeTreeWithRetry(home);
    }
  });

  test("an armed test process without an injected executor never probes the real app", () => {
    const previous = process.env.OCX_TEST_HOME_GUARD;
    process.env.OCX_TEST_HOME_GUARD = "1";
    try {
      expect(readCodexDesktopPickerState({ adapter: fixtureAdapter(listed) })).toBe("unknown");
    } finally {
      if (previous === undefined) delete process.env.OCX_TEST_HOME_GUARD;
      else process.env.OCX_TEST_HOME_GUARD = previous;
    }
  });
});

describe("the cli-update selection gate covers the whole restart ladder", () => {
  test("CLI commit window refuses the real desktop restart caller before quit, then releases it", () => {
    const calls: Call[] = [];
    const io = scriptedIo({
      discovery: DISCOVERY,
      processes: "1000 900 2026-08-22T10:00:00.000Z",
      calls,
    });
    const window = createWorkerCommitWindow({
      gate: codexCliUpdateSelectionGate(),
      fence: createCodexCliUpdateFence(),
    });
    let held = false;
    try {
      held = window.tryEnter();
      expect(held).toBe(true);
      const denied = withTrustedExes(() => restartCodexDesktopApp(io));
      expect(denied).toEqual({
        attempted: false, stopped: [], surviving: [], relaunch: "skipped",
        reason: "selection_mutation_busy",
      });
      expect(existsSync(io.lock!.lockPath!)).toBe(false);
      expect(calls.some(call => call.file === TASKKILL ||
        /CloseMainWindow|Start-Process|OpenCodexPackageActivation/.test(call.args.join(" ")))).toBe(false);

      window.exit();
      held = false;
      calls.length = 0;
      // Same caller/lock path, plus explicit absence checks: same-PID reentry alone
      // would NOT prove lock release.
      const allowed = withTrustedExes(() => restartCodexDesktopApp(io));
      expect(allowed).toEqual({
        attempted: true, stopped: [1000], surviving: [], relaunch: "started",
      });
      expect(calls.filter(call => call.args.join(" ").includes("CloseMainWindow"))).toHaveLength(1);
      expect(calls.some(call => call.args.join(" ").includes("Start-Process"))).toBe(true);
      expect(calls.some(call => call.file === TASKKILL)).toBe(false);

      expect(existsSync(io.lock!.lockPath!)).toBe(false);
      const parent = beginCodexCliSelectionParentWrite();
      try { expect(parent.entered).toBe(true); }
      finally { if (parent.entered) parent.exit(); }
    } finally {
      if (held) window.exit();
      removeTreeWithRetry(dirname(io.lock!.lockPath!));
    }
  });

  test("a lock-acquisition throw still releases the process-wide selection gate", () => {
    // Regression for the gate-then-lock ordering: the lock's own mkdir/write
    // can throw, and before the fix that throw sat outside the try/finally and
    // left the shared gate held for the rest of the process. A lock path whose
    // parent is a regular file makes that acquisition throw deterministically.
    const dir = mkdtempSync(join(tmpdir(), "ocx-desktop-restart-gate-"));
    try {
      const blocker = join(dir, "not-a-directory");
      writeFileSync(blocker, "fixture");
      const calls: Call[] = [];
      const io = scriptedIo({
        discovery: DISCOVERY,
        processes: "1000 900 2026-08-22T10:00:00.000Z",
        calls,
      });
      io.lock = { lockPath: join(blocker, "lock") };
      expect(() => withTrustedExes(() => restartCodexDesktopApp(io))).toThrow();
      // No discovery/quit/relaunch ran, and the gate is free again.
      expect(calls).toHaveLength(0);
      const parent = beginCodexCliSelectionParentWrite();
      try { expect(parent.entered).toBe(true); }
      finally { if (parent.entered) parent.exit(); }
    } finally {
      removeTreeWithRetry(dir);
    }
  });
});
