import { expect, test } from "bun:test";
import { WINDOWS_STORE_CODEX_DISCOVERY_SCRIPT } from "../../src/codex/windows-store-codex";
import { loadSystemPowerShellModules } from "../../src/lib/powershell-system-modules";
import { resolveTrustedWindowsPowerShellExe } from "../../src/lib/windows-elevation";
import { windowsProcessSnapshotScript } from "../../src/service/windows-process-evidence";
import { watchdogMs } from "../helpers/ci-watchdog";

// PowerShell searches all installed modules for the first cmdlet that is not loaded. With a new user profile
// that ran into the 5 s limit of both helpers on a hosted runner, so they name the modules they need.
const helpers = [
  ["the stop process list", windowsProcessSnapshotScript(5_000), ["Microsoft.PowerShell.Utility", "CimCmdlets"],
    ["Get-CimInstance", "Invoke-CimMethod", "ConvertTo-Json"]],
  ["the Store Codex lookup", WINDOWS_STORE_CODEX_DISCOVERY_SCRIPT, ["Microsoft.PowerShell.Management", "Microsoft.PowerShell.Utility"],
    ["Join-Path", "Test-Path", "Get-Item", "ConvertTo-Json"]],
] as const;

for (const [name, script, modules, cmdlets] of helpers) {
  test(name + " turns module auto-loading off before it uses a cmdlet", () => {
    const off = script.indexOf("$PSModuleAutoLoadingPreference='None';");
    expect(off).toBeGreaterThanOrEqual(0);
    for (const module of modules) expect(script).toContain("'Modules','" + module + "','" + module + ".psd1')");
    for (const cmdlet of cmdlets) {
      expect(script).toContain(cmdlet);
      expect(script.indexOf(cmdlet)).toBeGreaterThan(script.lastIndexOf("Import-Module"));
    }
  });

  test.skipIf(process.platform !== "win32")(name + " has every cmdlet it needs in the modules it names", () => {
    const check = loadSystemPowerShellModules(...modules) + cmdlets.map(cmdlet => "[void](Get-Command " + cmdlet + " -ErrorAction Stop);").join("") + "'ready'";
    const child = Bun.spawnSync([resolveTrustedWindowsPowerShellExe(), "-NoProfile", "-NonInteractive", "-Command", "$ErrorActionPreference='Stop';" + check],
      { stdout: "pipe", stderr: "pipe", windowsHide: true, timeout: watchdogMs(30_000) });
    expect([child.stdout.toString().trim(), child.stderr.toString()]).toEqual(["ready", ""]);
  }, watchdogMs(45_000));
}
