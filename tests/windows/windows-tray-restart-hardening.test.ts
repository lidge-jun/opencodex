import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoPath } from "../helpers/repo-root";

const source = readFileSync(repoPath("src/tray/windows-tray.ps1"), "utf8");

describe("Windows tray restart process hardening", () => {
  test("fails a pending action when tracked process state cannot be inspected", () => {
    expect(source).toContain("pending process result inspection failed");
    expect(source).toMatch(/catch\s*\{[\s\S]*?pending process result inspection failed[\s\S]*?\$commandFailed\s*=\s*\$true[\s\S]*?\}/);
  });

  test("tracked command failure takes precedence over observed target state", () => {
  const failureIndex = source.indexOf("if ($commandFailed) { Complete-PendingAction $false }");
  const reachedIndex = source.indexOf("elseif ($reached) { Complete-PendingAction $true }");

  expect(failureIndex).toBeGreaterThan(-1);
  expect(reachedIndex).toBeGreaterThan(failureIndex);
});

  test("does not silently swallow pending-process disposal failures during live operation", () => {
    const matches = source.match(/pending process dispose failed/g) ?? [];
    expect(matches.length).toBeGreaterThanOrEqual(2);
    const emptyCatch = ["catch", "{", "}"].join(" ");
  expect(source).not.toContain(`try { $script:pendingProcess.Dispose() } ${emptyCatch}`);
  });

  test("tracked Stop and Restart complete from the CLI exit, not observed listener state", () => {
    const pendingStart = source.indexOf("$heartbeatJson = $heartbeat | ConvertTo-Json -Compress", source.indexOf("function Update-TrayState"));
    const pendingEnd = source.indexOf("$openItem.add_Click", pendingStart);
    expect(pendingStart).toBeGreaterThan(-1);
    expect(pendingEnd).toBeGreaterThan(pendingStart);
    const pending = source.slice(pendingStart, pendingEnd);
    expect(pending).toContain('$awaitsCommandResult = $null -ne $script:pendingProcess -and $script:pendingAction -ne "Start Proxy"');
    expect(pending).not.toContain('$script:pendingAction -eq "Stop Proxy" -and -not $script:online');
    expect(pending).toContain('$commandCompleted = $true');
    expect(pending).toContain('elseif ($awaitsCommandResult) {');
    expect(pending).toContain('if ($commandCompleted) { Complete-PendingAction $true }');
    expect(pending.indexOf('if ($commandFailed) { Complete-PendingAction $false }'))
      .toBeLessThan(pending.indexOf('elseif ($reached) { Complete-PendingAction $true }'));
  });

  test("tracks Start Proxy and Stop Proxy exit codes like Restart Proxy", () => {
    expect(source).toContain('$startProcess = Start-OcxCommand @("__tray-start") -TrackExit');
    expect(source).toContain('$script:pendingProcess = $startProcess');
    expect(source).toContain('$stopProcess = Start-OcxCommand @("stop") -TrackExit');
    expect(source).toContain('$script:pendingProcess = $stopProcess');
  });
});
