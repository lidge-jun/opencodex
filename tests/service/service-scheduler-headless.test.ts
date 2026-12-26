/**
 * Headless Windows hosts — nobody ever signs in — run the proxy as an `S4U` task started by a
 * `BootTrigger`, because an `InteractiveToken` task cannot launch without a session (0x41303).
 * OpenCodex used to recognize only the interactive shape, so `ocx service status/restart/repair`
 * rejected those registrations as "not a recognized legacy OpenCodex definition", and `install`
 * rewrote them to InteractiveToken, which never starts on such a host.
 *
 * These tests pin both halves: the headless shape is recognized and kept on every rewrite, and
 * the security boundary around it — launcher, run-as account, privilege level — stays exact.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { repairService, type RepairServiceDeps } from "../../src/service/repair";
import { deriveWindowsServiceDiagnostic, resolveWindowsTaskDiagnosticUserId } from "../../src/service/diagnostics";
import { assertHeadlessSchedulerReinstallAllowed, commitWindowsInstall, existingWindowsSchedulerLaunchMode, planWindowsSchedulerReinstall, stageWindowsSchedulerRegistrationXml } from "../../src/service/windows-ops";
import type { WindowsSchedulerTaskProbe } from "../../src/service/windows-scheduler";
import { windowsLauncherVbsPath } from "../../src/service/state";
import { windowsWscript } from "../../src/service/windows-wscript";
import { WindowsSchtasksError } from "../../src/lib/windows-elevation";
import { resolveCurrentWindowsPrincipal, setWindowsPrincipalRunnerForTests } from "../../src/lib/windows-user-principal";
import {
  buildWindowsTaskXml,
  readWindowsSchedulerXmlState,
  windowsTaskHeadlessRewriteKeepsTriggers,
  windowsTaskLaunchMode,
  windowsTaskPreservedLaunchMode,
  windowsTaskRegistrationHealthy,
  windowsTaskRegistrationMatchesForStop,
  windowsTaskRegistrationRefreshableLegacy,
  WINDOWS_TASK_INTERACTIVE_MODE,
  type WindowsTaskLaunchMode,
} from "../../src/service/windows-taskxml";

const SID = "S-1-5-21-3623811015-3361044348-30300820-1013";
const NAME = "HOME1\\ops";
const FOREIGN_SID = "S-1-5-21-3623811015-3361044348-30300820-1014";
const IDS = [SID, NAME] as const;
const HEADLESS: WindowsTaskLaunchMode = { kind: "headless", bootDelay: "PT30S" };

// Repair verifies a replacement against the process-cached identity; pin it to the fixture account.
setWindowsPrincipalRunnerForTests(() => ({ success: true, exitCode: 0, timedOut: false, stdout: `${SID}\n${NAME}\n` }));
resolveCurrentWindowsPrincipal(1_000);
afterAll(() => { setWindowsPrincipalRunnerForTests(null); });

const launcher = windowsLauncherVbsPath();
const wscript = windowsWscript();

/**
 * What `schtasks /query /xml` returns for a headless task an operator converted with Task
 * Scheduler / PowerShell: export order (Principals and Settings before Triggers), Windows' own
 * extra settings, the SID run-as account, literal quotes in Arguments, upper-case System32.
 */
function exportedHeadlessXml({
  principal = `<UserId>${SID}</UserId>\n      <LogonType>S4U</LogonType>\n      <RunLevel>LeastPrivilege</RunLevel>`,
  boot = "<Enabled>true</Enabled>\n      <Delay>PT30S</Delay>",
  command = wscript.replace(/system32/i, "SYSTEM32"),
  args = `/b /nologo "${launcher}"`,
  settingsExtra = "",
  triggersExtra = "",
  actionsExtra = "",
}: Partial<Record<"principal" | "boot" | "command" | "args" | "settingsExtra" | "triggersExtra" | "actionsExtra", string>> = {}): string {
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Date>2026-11-20T09:12:44.1234567</Date>
    <Author>${NAME}</Author>
    <Description>OpenCodex proxy service wrapper</Description>
    <URI>\\opencodex-proxy</URI>
  </RegistrationInfo>
  <Principals>
    <Principal id="Author">
      ${principal}
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>true</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>4</Priority>${settingsExtra}
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
  </Settings>
  <Triggers>
    <BootTrigger>
      ${boot}
    </BootTrigger>${triggersExtra}
  </Triggers>
  <Actions Context="Author">
    <Exec>
      <Command>${command}</Command>
      <Arguments>${args}</Arguments>
    </Exec>${actionsExtra}
  </Actions>
</Task>
`;
}

const healthy = (xml: string, ids: readonly string[] | string | null = IDS) =>
  windowsTaskRegistrationHealthy(xml, wscript, launcher, ids);

describe("headless (S4U, at-startup) registration recognition", () => {
  test("an exported S4U + BootTrigger OpenCodex task with a SID run-as account is healthy", () => {
    const xml = exportedHeadlessXml();
    expect(healthy(xml)).toBe(true);
    expect(healthy(xml, SID)).toBe(true);
    expect(readWindowsSchedulerXmlState(xml, wscript, launcher, IDS)).toEqual({ installed: true, enabled: true, registrationHealthy: true });
    expect(windowsTaskLaunchMode(xml)).toEqual({ kind: "headless", bootDelay: "PT30S" });
    expect(windowsTaskPreservedLaunchMode(xml, IDS, wscript, launcher)).toEqual({ kind: "headless", bootDelay: "PT30S" });
    expect(windowsTaskRegistrationMatchesForStop(xml, launcher, IDS)).toBe(true);
    // It is a current shape, not a legacy one repair would refresh to the interactive form.
    expect(windowsTaskRegistrationRefreshableLegacy(xml, wscript, launcher)).toBe(false);
  });

  test.each([
    ["no delay", "<Enabled>true</Enabled>", null],
    ["Enabled omitted (schema default)", "<Delay>PT2M</Delay>", "PT2M"],
    ["a day-and-time delay", "<Enabled>true</Enabled><Delay>P1DT1H30M5S</Delay>", "P1DT1H30M5S"],
  ])("accepts a BootTrigger with %s", (_label, boot, bootDelay) => {
    const xml = exportedHeadlessXml({ boot });
    expect(healthy(xml)).toBe(true);
    expect(windowsTaskLaunchMode(xml)).toEqual({ kind: "headless", bootDelay });
  });

  test("accepts the self-closing <BootTrigger /> Windows exports for an undelayed AtStartup trigger", () => {
    // `Set-ScheduledTask -Trigger (New-ScheduledTaskTrigger -AtStartup)` exports exactly this.
    const xml = exportedHeadlessXml().replace(/<BootTrigger>[\s\S]*?<\/BootTrigger>/, "<BootTrigger />");
    expect(healthy(xml)).toBe(true);
    expect(windowsTaskLaunchMode(xml)).toEqual({ kind: "headless", bootDelay: null });
    expect(windowsTaskPreservedLaunchMode(xml, IDS, wscript, launcher)).toEqual({ kind: "headless", bootDelay: null });
    expect(windowsTaskRegistrationMatchesForStop(xml, launcher, IDS)).toBe(true);
  });

  test("accepts the account-name form of the run-as principal and an omitted RunLevel", () => {
    expect(healthy(exportedHeadlessXml({ principal: `<UserId>${NAME}</UserId><LogonType>S4U</LogonType>` }))).toBe(true);
  });

  test("the generated headless document is healthy, scoped and free of interactive pieces", () => {
    const xml = buildWindowsTaskXml("s.cmd", launcher, "nonce-1", SID, HEADLESS);
    expect(healthy(xml)).toBe(true);
    expect(xml).toContain(`<UserId>${SID}</UserId>\n      <LogonType>S4U</LogonType>\n      <RunLevel>LeastPrivilege</RunLevel>`);
    expect(xml).toContain("<BootTrigger>\n      <Enabled>true</Enabled>\n      <Delay>PT30S</Delay>\n    </BootTrigger>");
    for (const absent of ["InteractiveToken", "LogonTrigger", "SessionStateChangeTrigger", "HighestAvailable"]) {
      expect(xml).not.toContain(absent);
    }
    expect(windowsTaskLaunchMode(xml)).toEqual(HEADLESS);
    const undelayed = buildWindowsTaskXml("s.cmd", launcher, undefined, SID, { kind: "headless", bootDelay: null });
    expect(undelayed).not.toContain("<Delay>");
    expect(windowsTaskLaunchMode(undelayed)).toEqual({ kind: "headless", bootDelay: null });
  });

  test("the builder refuses a headless document without an account or with an unsupported delay", () => {
    expect(() => buildWindowsTaskXml("s.cmd", launcher, undefined, "", HEADLESS)).toThrow(/run-as account SID/);
    for (const bootDelay of ["30s", "PT", "P", "PT30S</Delay><Exec>", "-PT30S"]) {
      expect(() => buildWindowsTaskXml("s.cmd", launcher, undefined, SID, { kind: "headless", bootDelay })).toThrow(/boot delay/);
    }
  });

  test("the interactive document is unchanged and still reads as interactive", () => {
    const xml = buildWindowsTaskXml("s.cmd", launcher, undefined, SID);
    expect(xml).toBe(buildWindowsTaskXml("s.cmd", launcher, undefined, SID, WINDOWS_TASK_INTERACTIVE_MODE));
    expect(xml).toContain("<LogonType>InteractiveToken</LogonType>");
    expect(xml).not.toContain("BootTrigger");
    expect(healthy(xml)).toBe(true);
    expect(windowsTaskLaunchMode(xml)).toEqual(WINDOWS_TASK_INTERACTIVE_MODE);
    expect(windowsTaskPreservedLaunchMode(xml, IDS, wscript, launcher)).toEqual(WINDOWS_TASK_INTERACTIVE_MODE);
  });

  const principal = (body: string) => exportedHeadlessXml({ principal: body });
  test.each([
    ["a foreign run-as account", principal(`<UserId>${FOREIGN_SID}</UserId><LogonType>S4U</LogonType><RunLevel>LeastPrivilege</RunLevel>`)],
    ["a code-page-mangled account name", principal("<UserId>HOME1\\???</UserId><LogonType>S4U</LogonType>")],
    ["no run-as account", principal("<LogonType>S4U</LogonType><RunLevel>LeastPrivilege</RunLevel>")],
    ["an elevated (HighestAvailable) S4U principal", principal(`<UserId>${SID}</UserId><LogonType>S4U</LogonType><RunLevel>HighestAvailable</RunLevel>`)],
    ["a duplicated RunLevel", principal(`<UserId>${SID}</UserId><LogonType>S4U</LogonType><RunLevel>LeastPrivilege</RunLevel><RunLevel>HighestAvailable</RunLevel>`)],
    ["a group principal", principal(`<UserId>${SID}</UserId><GroupId>S-1-5-32-544</GroupId><LogonType>S4U</LogonType>`)],
    ["extra required privileges", principal(`<UserId>${SID}</UserId><LogonType>S4U</LogonType><RequiredPrivileges><Privilege>SeDebugPrivilege</Privilege></RequiredPrivileges>`)],
    ["a stored-password logon", principal(`<UserId>${SID}</UserId><LogonType>Password</LogonType>`)],
    ["a service-account logon", principal(`<UserId>${SID}</UserId><LogonType>ServiceAccount</LogonType>`)],
    ["a prefixed LogonType", principal(`<UserId>${SID}</UserId><t:LogonType>S4U</t:LogonType>`)],
    ["a commented-out S4U decoy", principal(`<UserId>${SID}</UserId><!-- <LogonType>S4U</LogonType> --><LogonType>Password</LogonType>`)],
    ["a disabled BootTrigger", exportedHeadlessXml({ boot: "<Enabled>false</Enabled>" })],
    ["a second BootTrigger", exportedHeadlessXml({ triggersExtra: "<BootTrigger><Enabled>true</Enabled></BootTrigger>" })],
    ["a time-limited BootTrigger", exportedHeadlessXml({ boot: "<Enabled>true</Enabled><ExecutionTimeLimit>PT72H</ExecutionTimeLimit>" })],
    ["a malformed boot delay", exportedHeadlessXml({ boot: "<Enabled>true</Enabled><Delay>soon</Delay>" })],
    ["a duplicated boot delay", exportedHeadlessXml({ boot: "<Enabled>true</Enabled><Delay>PT1S</Delay><Delay>PT2S</Delay>" })],
    ["a different executable", exportedHeadlessXml({ command: "C:\\Windows\\System32\\cmd.exe" })],
    ["a different launcher script", exportedHeadlessXml({ args: `/b /nologo "${launcher.replace("opencodex-service-launcher", "evil")}"` })],
    ["an extra launcher argument", exportedHeadlessXml({ args: `/b /nologo "${launcher}" & calc.exe` })],
    ["a second action", exportedHeadlessXml({ actionsExtra: "<Exec><Command>C:\\Windows\\System32\\cmd.exe</Command></Exec>" })],
    ["a task time limit", exportedHeadlessXml().replace("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>", "<ExecutionTimeLimit>PT72H</ExecutionTimeLimit>")],
    ["parallel instances", exportedHeadlessXml().replace("IgnoreNew", "Parallel")],
    ["a Data block", exportedHeadlessXml().replace("</Task>", "<Data><Triggers/></Data></Task>")],
    // First-match shadowing: the checked values are the first ones, so a second copy must not pass.
    ["a second Settings section that allows parallel, disabled starts", exportedHeadlessXml().replace("</Settings>",
      "</Settings>\n  <Settings><MultipleInstancesPolicy>Parallel</MultipleInstancesPolicy><Enabled>false</Enabled><ExecutionTimeLimit>PT72H</ExecutionTimeLimit></Settings>")],
    ["a second MultipleInstancesPolicy", exportedHeadlessXml({ settingsExtra: "<MultipleInstancesPolicy>Parallel</MultipleInstancesPolicy>" })],
    ["a second ExecutionTimeLimit", exportedHeadlessXml({ settingsExtra: "<ExecutionTimeLimit>PT72H</ExecutionTimeLimit>" })],
    ["a prefixed Settings section", exportedHeadlessXml().replace("<Settings>", "<t:Settings>").replace("</Settings>", "</t:Settings>")],
    // A trigger attribute is never written by Windows; a self-closing one would read as undelayed.
    ["a self-closing BootTrigger that carries its delay as an attribute", exportedHeadlessXml().replace(/<BootTrigger>[\s\S]*?<\/BootTrigger>/, '<BootTrigger Delay="PT30S" />')],
    ["a BootTrigger with an attribute", exportedHeadlessXml().replace("<BootTrigger>", '<BootTrigger id="boot">')],
  ])("rejects a headless registration with %s", (_label, xml) => {
    expect(healthy(xml)).toBe(false);
    expect(windowsTaskRegistrationMatchesForStop(xml, launcher, IDS)).toBe(false);
    expect(windowsTaskPreservedLaunchMode(xml, IDS, wscript, launcher)).toEqual(WINDOWS_TASK_INTERACTIVE_MODE);
  });

  test("the interactive shape refuses the same duplicated settings", () => {
    const interactive = buildWindowsTaskXml(undefined, launcher, undefined, SID);
    expect(healthy(interactive)).toBe(true);
    for (const tampered of [
      interactive.replace("</Settings>", "</Settings>\n  <Settings><MultipleInstancesPolicy>Parallel</MultipleInstancesPolicy></Settings>"),
      interactive.replace("<Priority>4</Priority>", "<Priority>4</Priority><MultipleInstancesPolicy>Parallel</MultipleInstancesPolicy>"),
      interactive.replace("<Priority>4</Priority>", "<Priority>4</Priority><ExecutionTimeLimit>PT72H</ExecutionTimeLimit>"),
    ]) {
      expect(healthy(tampered)).toBe(false);
      expect(windowsTaskRegistrationMatchesForStop(tampered, launcher, IDS)).toBe(false);
    }
  });

  test.each(["S-1-5-18", "NT AUTHORITY\\SYSTEM", "S-1-5-19", "S-1-5-20"])(
    "rejects a %s run-as account even when this process runs as it", account => {
      const xml = principal(`<UserId>${account}</UserId><LogonType>S4U</LogonType><RunLevel>LeastPrivilege</RunLevel>`);
      expect(healthy(xml, [account])).toBe(false);
      expect(windowsTaskRegistrationMatchesForStop(xml, launcher, [account])).toBe(false);
    },
  );

  test("an unknown current account never verifies a headless task", () => {
    expect(healthy(exportedHeadlessXml(), null)).toBe(false);
    expect(healthy(exportedHeadlessXml(), [])).toBe(false);
  });

  test("a BootTrigger does not make an InteractiveToken task headless or healthy", () => {
    const xml = exportedHeadlessXml({ principal: `<UserId>${SID}</UserId><LogonType>InteractiveToken</LogonType>` });
    expect(windowsTaskLaunchMode(xml)).toEqual(WINDOWS_TASK_INTERACTIVE_MODE);
    expect(healthy(xml)).toBe(false);
  });

  test("a disabled headless task is kept headless and stoppable with exact ownership, but is not healthy", () => {
    const disabled = exportedHeadlessXml().replace("<Enabled>true</Enabled>\n    <Hidden>", "<Enabled>false</Enabled>\n    <Hidden>");
    expect(healthy(disabled)).toBe(false);
    expect(windowsTaskRegistrationMatchesForStop(disabled, launcher, IDS)).toBe(true);
    expect(windowsTaskRegistrationMatchesForStop(disabled, launcher, [FOREIGN_SID])).toBe(false);
    // A reinstall re-enables it, and must not rewrite it to InteractiveToken while doing so.
    expect(windowsTaskPreservedLaunchMode(disabled, IDS, wscript, launcher)).toEqual(HEADLESS);
    expect(windowsTaskPreservedLaunchMode(disabled, [FOREIGN_SID], wscript, launcher)).toEqual(WINDOWS_TASK_INTERACTIVE_MODE);
  });

  // Restart and repair stop the task and then start it with `/run`; a task that refuses on-demand
  // starts would stay down until the next boot, so it is not healthy. It is still ours to stop.
  test("a headless task that refuses on-demand starts is not healthy, but is stoppable and kept headless", () => {
    const bootOnly = exportedHeadlessXml().replace("<AllowStartOnDemand>true</AllowStartOnDemand>", "<AllowStartOnDemand>false</AllowStartOnDemand>");
    expect(healthy(bootOnly)).toBe(false);
    expect(windowsTaskRegistrationMatchesForStop(bootOnly, launcher, IDS)).toBe(true);
    expect(windowsTaskPreservedLaunchMode(bootOnly, IDS, wscript, launcher)).toEqual(HEADLESS);
    // Omitted means the schema default, true.
    expect(healthy(exportedHeadlessXml().replace("<AllowStartOnDemand>true</AllowStartOnDemand>", ""))).toBe(true);
  });
});

describe("headless status diagnostics", () => {
  test("a fresh process resolves the account for a headless task even though no trigger names one", () => {
    let lookups = 0;
    let identity: { sid: string; name: string } | null = null;
    const deps = {
      currentIdentity: () => identity,
      resolvePrincipal: () => { lookups++; identity = { sid: SID, name: NAME }; return `*${SID}`; },
    };
    expect(resolveWindowsTaskDiagnosticUserId(exportedHeadlessXml(), deps)).toEqual([SID, NAME]);
    expect(lookups).toBe(1);
    // An unscoped interactive task still pays no lookup.
    identity = null;
    const unscoped = buildWindowsTaskXml("s.cmd", launcher, undefined, "");
    expect(resolveWindowsTaskDiagnosticUserId(unscoped, deps)).toBeNull();
    expect(lookups).toBe(1);
  });

  test("status reports a healthy headless registration as installed and not stale", () => {
    const diagnostic = deriveWindowsServiceDiagnostic({
      schedulerXml: buildWindowsTaskXml(undefined, undefined, undefined, SID, HEADLESS),
      schedulerExpectedUserId: IDS,
      schedulerAssetsPresent: true,
      nativeStatus: "nonexistent",
      recordedBackend: "scheduler",
      staleBakedPaths: false,
      nativeRepairAssetsOnly: false,
      diagnostics: "fixture",
    });
    expect(diagnostic).toMatchObject({ installed: true, stale: false, viable: true, startable: true, backend: "scheduler" });
  });
});

describe("repair and restart keep a headless registration headless", () => {
  const headlessRegistered = buildWindowsTaskXml(undefined, undefined, undefined, SID, HEADLESS);

  function deps(overrides: Partial<RepairServiceDeps>, effects: string[]): RepairServiceDeps {
    return {
      platform: "win32", verb: "repair",
      inspectSupervision: () => ({ kind: "none" }),
      diagnose: () => ({ supported: true, installed: true, enabled: true, running: true, viable: true,
        startable: true, stale: false, conflict: false, backend: "scheduler", summary: "fixture" }),
      readOwnership: () => ({ kind: "none", revision: 0 }), assertEnv: () => {}, assertAuth: () => {},
      selectRuntime: () => ({ path: process.execPath, source: "override", overrideEnv: "OPENCODEX_BUN_PATH" }),
      assertRuntimeWritable: () => {}, launcherPathDiagnostic: () => null,
      resolveExpectedUserId: () => IDS,
      readSchedulerXml: () => headlessRegistered,
      snapshotSchedulerAssets: () => () => {},
      stopScheduler: () => { effects.push("stop"); },
      writeSchedulerAssets: (_runtime, _extension, mode) => { effects.push(`assets:${JSON.stringify(mode)}`); },
      startScheduler: () => { effects.push("start"); },
      writeSchedulerState: () => { effects.push("state"); },
      reregisterScheduler: async () => { throw new Error("a current headless registration must not be re-registered"); },
      settleSchedulerRead: () => {},
      // Restart-only steps: every one is injected so the restart never reaches the live machine.
      assertSchedulerRestartTarget: async () => { effects.push("restart-target"); },
      prepareDisconnectedClientRestart: async () => {},
      stopTrackedProxy: async () => { effects.push("tracked"); },
      killServiceWrappers: () => { effects.push("wrappers"); },
      schedulerProxyStillLive: async () => { effects.push("verify-stopped"); return null; },
      ...overrides,
    };
  }

  const RESTART_STOP = ["restart-target", "stop", "tracked", "wrappers", "verify-stopped"];

  test("repair of a current headless task rewrites headless assets and never re-registers", async () => {
    const effects: string[] = [];
    await repairService(deps({}, effects));
    expect(effects).toEqual(["stop", `assets:${JSON.stringify(HEADLESS)}`, "start", "state"]);
  });

  test("restart of a current headless task stops the tracked proxy, then rewrites headless assets and starts it", async () => {
    const effects: string[] = [];
    await repairService(deps({ verb: "restart" }, effects));
    expect(effects).toEqual([...RESTART_STOP, `assets:${JSON.stringify(HEADLESS)}`, "start", "state"]);
  });

  test("the operator's exported task is accepted by repair, not refused as unrecognized", async () => {
    const effects: string[] = [];
    const exported = exportedHeadlessXml();
    await repairService(deps({ readSchedulerXml: () => exported, schedulerWscript: wscript, schedulerLauncher: launcher }, effects));
    expect(effects).toEqual(["stop", `assets:${JSON.stringify(HEADLESS)}`, "start", "state"]);
  });

  test("a headless task that needs a refresh is re-registered headless with its boot delay", async () => {
    const effects: string[] = [];
    let attemptNonce = "";
    // Background priority and the account-name principal both ask for a refresh.
    const stale = buildWindowsTaskXml(undefined, undefined, undefined, NAME, HEADLESS).replace("<Priority>4</Priority>", "<Priority>7</Priority>");
    await repairService(deps({
      readSchedulerXml: () => attemptNonce ? buildWindowsTaskXml(undefined, undefined, attemptNonce, SID, HEADLESS) : stale,
      reregisterScheduler: async (nonce, previousXml, _extension, mode) => {
        effects.push(`reregister:${JSON.stringify(mode)}`);
        expect(previousXml).toBe(stale);
        attemptNonce = nonce;
      },
    }, effects));
    expect(effects).toEqual(["stop", `assets:${JSON.stringify(HEADLESS)}`, `reregister:${JSON.stringify(HEADLESS)}`, "start", "state"]);
  });

  test("a refresh that came back interactive is removed, and the captured headless task is restored and started", async () => {
    const effects: string[] = [];
    const stale = headlessRegistered.replace("<Priority>4</Priority>", "<Priority>7</Priority>");
    let current = stale;
    const error = await repairService(deps({
      readSchedulerXml: () => current,
      reregisterScheduler: async (nonce, _previousXml, _extension, mode) => {
        effects.push(`reregister:${mode.kind}`);
        // A replacement that downgraded the launch mode, owned by this very attempt.
        current = buildWindowsTaskXml(undefined, undefined, nonce, SID);
      },
      rollbackSchedulerAttempt: async nonce => {
        effects.push("rollback");
        // The rollback removes the task only while it is still this attempt's replacement.
        expect(current).toContain(nonce);
        current = "";
        return null;
      },
      restoreSchedulerIfAbsent: async previousXml => {
        effects.push("restore");
        expect(current).toBe("");
        current = previousXml;
      },
    }, effects)).then(() => null, (caught: unknown) => caught);
    // The refresh still fails and says why, but the service is not left stopped: the downgraded
    // registration is gone and the verified predecessor (the headless task) runs again.
    expect(String(error)).toContain("launch mode");
    expect(effects).toEqual(["stop", `assets:${JSON.stringify(HEADLESS)}`, "reregister:headless", "rollback", "restore", "start"]);
    expect(windowsTaskLaunchMode(current)).toEqual(HEADLESS);
  });

  test("a downgraded refresh whose removal cannot be proven is preserved and nothing is restored or started", async () => {
    const effects: string[] = [];
    const stale = headlessRegistered.replace("<Priority>4</Priority>", "<Priority>7</Priority>");
    let current = stale;
    const error = await repairService(deps({
      readSchedulerXml: () => current,
      reregisterScheduler: async nonce => { effects.push("reregister"); current = buildWindowsTaskXml(undefined, undefined, nonce, SID); },
      rollbackSchedulerAttempt: async () => { effects.push("rollback"); return "Residual scheduler state: task opencodex-proxy is still present after rollback."; },
      restoreSchedulerIfAbsent: async () => { effects.push("restore"); },
    }, effects)).then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors.map(String).join("\n")).toContain("could not be removed");
    expect(effects).toEqual(["stop", `assets:${JSON.stringify(HEADLESS)}`, "reregister", "rollback"]);
  });

  test("a headless task still on the other canonical launcher is refreshed headless, not downgraded", async () => {
    const effects: string[] = [];
    const jsLauncher = launcher.replace(/\.vbs$/i, ".js");
    // Registered with the .js launcher while this host now prefers .vbs (the reverse of a VBScript-less host).
    const otherLauncher = buildWindowsTaskXml(undefined, jsLauncher, undefined, SID, HEADLESS);
    expect(windowsTaskPreservedLaunchMode(otherLauncher, IDS)).toEqual(HEADLESS);
    let attemptNonce = "";
    await repairService(deps({
      readSchedulerXml: () => attemptNonce ? buildWindowsTaskXml(undefined, undefined, attemptNonce, SID, HEADLESS) : otherLauncher,
      reregisterScheduler: async (nonce, _previousXml, _extension, mode) => { effects.push(`reregister:${JSON.stringify(mode)}`); attemptNonce = nonce; },
    }, effects));
    expect(effects).toEqual(["stop", `assets:${JSON.stringify(HEADLESS)}`, `reregister:${JSON.stringify(HEADLESS)}`, "start", "state"]);
  });

  test("a headless task with other start triggers is not re-registered, because the rewrite would drop them", async () => {
    const effects: string[] = [];
    const withLogon = exportedHeadlessXml({ triggersExtra: "\n    <LogonTrigger><Enabled>true</Enabled></LogonTrigger>" });
    expect(windowsTaskHeadlessRewriteKeepsTriggers(withLogon)).toBe(false);
    expect(windowsTaskHeadlessRewriteKeepsTriggers(exportedHeadlessXml())).toBe(true);
    // A refresh is due (background priority), so repair would re-register it: refused before any stop.
    const stale = withLogon.replace("<Priority>4</Priority>", "<Priority>7</Priority>");
    await expect(repairService(deps({ readSchedulerXml: () => stale, schedulerWscript: wscript, schedulerLauncher: launcher }, effects)))
      .rejects.toThrow("refreshing its registration would drop them");
    expect(effects).toEqual([]);
    // A current one is only started again: its registration is not rewritten, so nothing is lost.
    await repairService(deps({ readSchedulerXml: () => withLogon, schedulerWscript: wscript, schedulerLauncher: launcher }, effects));
    expect(effects).toEqual(["stop", `assets:${JSON.stringify(HEADLESS)}`, "start", "state"]);
  });

  test("an elevated headless task is still refused for manual review before anything stops", async () => {
    const effects: string[] = [];
    const elevated = headlessRegistered.replace("<RunLevel>LeastPrivilege</RunLevel>", "<RunLevel>HighestAvailable</RunLevel>");
    await expect(repairService(deps({ readSchedulerXml: () => elevated }, effects)))
      .rejects.toThrow("not a recognized legacy OpenCodex definition");
    expect(effects).toEqual([]);
  });

  test("an unresolved account refuses a headless task with the identity message, not the unrecognized one", async () => {
    const effects: string[] = [];
    await expect(repairService(deps({ resolveExpectedUserId: () => null }, effects)))
      .rejects.toThrow("names an account, but the current Windows identity could not be resolved");
    expect(effects).toEqual([]);
  });

  test("restart of an interactive task keeps the interactive assets", async () => {
    const effects: string[] = [];
    await repairService(deps({
      verb: "restart",
      readSchedulerXml: () => buildWindowsTaskXml(undefined, undefined, undefined, SID),
      resolveExpectedUserId: () => SID,
    }, effects));
    expect(effects).toEqual([...RESTART_STOP, `assets:${JSON.stringify(WINDOWS_TASK_INTERACTIVE_MODE)}`, "start", "state"]);
  });
});

describe("install over an existing registration keeps a headless task headless", () => {
  const runtime = Object.freeze({ path: process.execPath, source: "override" as const, overrideEnv: "OPENCODEX_BUN_PATH" });

  test("the preserved mode follows the registered task, and only a recognized headless task of this account is kept", () => {
    expect(existingWindowsSchedulerLaunchMode(() => exportedHeadlessXml())).toEqual(HEADLESS);
    expect(existingWindowsSchedulerLaunchMode(() => buildWindowsTaskXml(undefined, undefined, undefined, SID))).toEqual(WINDOWS_TASK_INTERACTIVE_MODE);
    const foreign = exportedHeadlessXml({ principal: `<UserId>${FOREIGN_SID}</UserId><LogonType>S4U</LogonType>` });
    expect(existingWindowsSchedulerLaunchMode(() => foreign)).toEqual(WINDOWS_TASK_INTERACTIVE_MODE);
  });

  test("an unreadable definition takes the fresh shape only when the task is proven absent", () => {
    const plan = (read: () => string, status: WindowsSchedulerTaskProbe["status"]) => planWindowsSchedulerReinstall({
      readSchedulerXml: read, probeScheduler: () => (status === "unknown" ? { status, detail: "query failed" } : { status }),
    });
    for (const read of [() => "", () => { throw new Error("query failed"); }]) {
      expect(plan(read, "absent")).toEqual({ mode: WINDOWS_TASK_INTERACTIVE_MODE, registeredXml: "" });
      expect(() => plan(read, "present")).toThrow("definition could not be read");
      expect(() => plan(read, "unknown")).toThrow("presence could not be verified (query failed)");
    }
  });

  function install(
    readSchedulerXml: () => string,
    create: () => string = () => "",
    { probe = "absent" as WindowsSchedulerTaskProbe["status"], writeAssets = () => {} }: { probe?: WindowsSchedulerTaskProbe["status"]; writeAssets?: () => void } = {},
  ) {
    const order: string[] = [];
    let error: unknown = null;
    try {
      commitWindowsInstall(runtime, {
        recordSchedulerOwnership: () => true, removeNativeService: () => {},
        readSchedulerXml,
        probeScheduler: () => (probe === "unknown" ? { status: probe, detail: "query failed" } : { status: probe }),
        snapshotSchedulerAssets: () => { order.push("snapshot"); return () => { order.push("restore"); }; },
        stopScheduler: () => { order.push("stop"); },
        writeSchedulerAssets: (_runtime, _extension, mode) => { order.push(`assets:${mode.kind}`); writeAssets(); },
        schedulerCommand: args => { order.push(args[0]!); return args[0] === "/create" ? create() : ""; },
        writeState: () => { order.push("state"); },
      });
    } catch (caught) { error = caught; }
    return { order, error };
  }

  test("an install over a task whose definition cannot be read stops and replaces nothing", () => {
    for (const probe of ["present", "unknown"] as const) {
      const { order, error } = install(() => "", undefined, { probe });
      expect(order).toEqual([]);
      expect(String(error)).toContain("launch mode");
    }
    expect(() => assertHeadlessSchedulerReinstallAllowed({ readSchedulerXml: () => "", probeScheduler: () => ({ status: "present" }), elevated: () => true }))
      .toThrow("definition could not be read");
    // Proven absence is the fresh interactive install, as before.
    expect(install(() => "", undefined, { probe: "absent" }).order).toEqual(["stop", "assets:interactive", "/create", "/run", "state"]);
  });

  test("a refused install removes no native service and records no ownership either", () => {
    const effects: string[] = [];
    expect(() => commitWindowsInstall(runtime, {
      readSchedulerXml: () => "", probeScheduler: () => ({ status: "present" }),
      recordSchedulerOwnership: () => { effects.push("ownership"); return true; },
      removeNativeService: () => { effects.push("remove-native"); },
      stopScheduler: () => { effects.push("stop"); },
    })).toThrow("definition could not be read");
    expect(effects).toEqual([]);
  });

  test("an install over a headless task with other start triggers stops and replaces nothing", () => {
    const withLogon = exportedHeadlessXml({ triggersExtra: "\n    <LogonTrigger><Enabled>true</Enabled></LogonTrigger>" });
    const { order, error } = install(() => withLogon);
    expect(order).toEqual([]);
    expect(String(error)).toContain("would drop them");
  });

  test("any failure after the stop restores and restarts the verified predecessor, with guidance only for a denial", () => {
    const writeFailure = new Error("EBUSY: the launcher is in use");
    const failedWrite = install(() => exportedHeadlessXml(), undefined, { writeAssets: () => { throw writeFailure; } });
    expect(failedWrite.order).toEqual(["snapshot", "stop", "assets:headless", "restore", "/run"]);
    expect(failedWrite.error).toBe(writeFailure);
    expect(writeFailure.message).toContain("was not replaced; its previous assets were restored and it was restarted");
    expect(writeFailure.message).not.toContain("administrator");

    const other = new WindowsSchtasksError("create", "other", "Task Scheduler command failed (exit code 1)");
    const failedCreate = install(() => exportedHeadlessXml(), () => { throw other; });
    expect(failedCreate.order).toEqual(["snapshot", "stop", "assets:headless", "/create", "restore", "/run"]);
    expect(other.message).not.toContain("administrator");
  });

  test("a create that did replace the task is never restored over or restarted, and nothing claims it survived", () => {
    const other = new WindowsSchtasksError("create", "other", "Task Scheduler command failed (exit code 1)");
    let replaced = false;
    const { order, error } = install(
      () => (replaced ? buildWindowsTaskXml(undefined, undefined, undefined, SID) : exportedHeadlessXml()),
      () => { replaced = true; throw other; },
    );
    expect(order).toEqual(["snapshot", "stop", "assets:headless", "/create"]);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as Error).message).toContain("not restored over it");
    expect((error as Error).message).not.toContain("was not replaced");
  });

  test("renders the headless shape for an existing headless task and the interactive one otherwise", () => {
    expect(install(() => exportedHeadlessXml()).order).toEqual(["snapshot", "stop", "assets:headless", "/create", "/run", "state"]);
    expect(install(() => buildWindowsTaskXml(undefined, undefined, undefined, SID)).order)
      .toEqual(["stop", "assets:interactive", "/create", "/run", "state"]);
  });

  test("a denied headless create restores the predecessor's assets and restarts it, keeping the structured error", () => {
    const denied = new WindowsSchtasksError("create", "access-denied", "ERROR: Access is denied.");
    const { order, error } = install(() => exportedHeadlessXml(), () => { throw denied; });
    expect(order).toEqual(["snapshot", "stop", "assets:headless", "/create", "restore", "/run"]);
    expect(error).toBe(denied);
    expect((error as Error).message).toContain("requires administrator rights");
    expect((error as Error).message).toContain("restored and it was restarted");
  });

  test("a denied headless create neither restores assets over nor restarts a registration that changed meanwhile", () => {
    const denied = new WindowsSchtasksError("create", "access-denied", "ERROR: Access is denied.");
    let reads = 0;
    const { order, error } = install(
      () => (reads++ === 0 ? exportedHeadlessXml() : exportedHeadlessXml({ boot: "<Enabled>true</Enabled>" })),
      () => { throw denied; },
    );
    expect(order).toEqual(["snapshot", "stop", "assets:headless", "/create"]);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors[0]).toBe(denied);
    // The outer message is what the CLI prints: it carries the guidance and the recovery cause.
    expect((error as Error).message).toContain("requires administrator rights");
    expect((error as Error).message).toContain("not restored over it");
  });

  test("a registration that changes while the assets are restored is not restarted", () => {
    const denied = new WindowsSchtasksError("create", "access-denied", "ERROR: Access is denied.");
    let reads = 0;
    const { order, error } = install(
      () => (reads++ < 2 ? exportedHeadlessXml() : exportedHeadlessXml({ boot: "<Enabled>true</Enabled>" })),
      () => { throw denied; },
    );
    expect(order).toEqual(["snapshot", "stop", "assets:headless", "/create", "restore"]);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as Error).message).toContain("had already been restored");
    expect((error as Error).message).not.toContain("not restored over it");
  });

  test("a reinstall over a headless task refuses a non-elevated token before anything is stopped", () => {
    const headless = () => exportedHeadlessXml();
    expect(() => assertHeadlessSchedulerReinstallAllowed({ readSchedulerXml: headless, elevated: () => false }))
      .toThrow("requires administrator rights");
    // Elevated, or a token state that cannot be read, proceeds to the install itself.
    expect(() => assertHeadlessSchedulerReinstallAllowed({ readSchedulerXml: headless, elevated: () => true })).not.toThrow();
    expect(() => assertHeadlessSchedulerReinstallAllowed({ readSchedulerXml: headless, elevated: () => null })).not.toThrow();
    // An interactive task never needs elevation for a reinstall.
    const interactive = () => buildWindowsTaskXml(undefined, undefined, undefined, SID);
    expect(() => assertHeadlessSchedulerReinstallAllowed({ readSchedulerXml: interactive, elevated: () => false })).not.toThrow();
  });

  test("the staged registration for a headless refresh is the healthy headless document", () => {
    let staged = "";
    stageWindowsSchedulerRegistrationXml("nonce-stage", {
      createStageDir: () => "C:\\stage",
      hardenDir: () => {},
      writeXml: (_path, contents) => { staged = contents; },
      hardenPath: () => {},
      removeStageDir: () => {},
    }, HEADLESS);
    expect(staged.startsWith("\uFEFF")).toBe(true);
    expect(windowsTaskLaunchMode(staged)).toEqual(HEADLESS);
    expect(windowsTaskRegistrationHealthy(staged, undefined, undefined, IDS)).toBe(true);
  });
});
