import { afterEach, expect } from "bun:test";
import { join } from "node:path";
import { checkCodexUpdateLeftovers } from "../../src/cli/doctor-codex-update";
import { CodexCliSelectionMutationBusyError } from "../../src/codex/cli-update-selection-gate";
import { createCodexCliUpdateRecovery } from "../../src/codex/cli-update-recovery";
import type { WindowsCliChildPolicy } from "../../src/codex/windows-cli-child";
import { resolveTrustedWindowsPowerShellExe } from "../../src/lib/windows-elevation";
import * as acl from "../../src/lib/windows-owner-acl";
import { artifacts, createWindowsApplyFixtures, native, WINDOWS_APPLY_BUDGET_MS } from "../helpers/codex-cli-windows-apply-fixture";
import { codexSettingsAllowed, createWindowsWholeUpdates, saveCodexSetting } from "../helpers/codex-cli-windows-whole-update";

const { fixture, approved } = createWindowsApplyFixtures();
const { update, locked, leftInLock, installed } = createWindowsWholeUpdates(approved);
/** What a permission check answers when PowerShell did not finish in time. */
const TOO_LATE = { success: false, timedOut: true, stdout: "" };
afterEach(() => { acl.setWindowsOwnerAclRunnerForTests(null); acl.setWindowsOwnerAclAsyncRunnerForTests(null); });

for (const [step, outcome, version] of [["installer", "refused", "1.0.0"], ["version", "ambiguous", "1.1.0"]] as const) {
  native("a check that fails before the " + step + " process is created leaves no lock and no open record", async () => {
    const f = await fixture(); let starts = 0;
    const { result, steps, log } = await update(f, f.deps, () => {}, window => ({ ...window, childStarting(job) {
      if (++starts !== (step === "installer" ? 1 : 2)) return window.childStarting!(job);
      acl.setWindowsOwnerAclRunnerForTests(() => TOO_LATE);
      try { return window.childStarting!(job); } finally { acl.setWindowsOwnerAclRunnerForTests(null); }
    } }));
    expect(result, JSON.stringify({ result, log })).toMatchObject({ outcome, reason: "permission_check_timeout", installedVersion: version, leaseRetained: false, cleanupErrors: [] });
    expect(steps).toEqual(step === "installer" ? [] : ["installer"] satisfies WindowsCliChildPolicy[]);
    expect(log).toEqual(["[opencodex] Codex CLI update, " + step + " step: recovery_record_failed"]);
    expect({ locked: locked(f), settings: codexSettingsAllowed(), installed: installed(f) }).toEqual({ locked: false, settings: true, installed: version });
    // No open record either, so a setting can be saved and the next update runs.
    expect(checkCodexUpdateLeftovers(f.deps.inspectionDeps.configDir, [join(f.prefix, "codex.cmd")])).toBeNull();
    expect(await saveCodexSetting(f.root, 3)).toContain("max_depth = 3");
    if (step === "installer") {
      expect((await update(f, f.deps)).result).toMatchObject({ outcome: "applied", installedVersion: "1.1.0" });
      expect(await saveCodexSetting(f.root, 4)).toContain("max_depth = 4");
    }
  }, 2 * WINDOWS_APPLY_BUDGET_MS);
}

for (const failures of [2, 3]) {
  native("a cleanup check that fails " + failures + " times " + (failures < 3 ? "is repeated and leaves no lock" : "leaves the lock and says so"), async () => {
    const f = await fixture(); let checks = 0;
    const { result } = await update(f, f.deps, (_child, step) => {
      // From here on, the only check of the staging folder alone is the one before its removal.
      if (step === "version") acl.setWindowsOwnerAclAsyncRunnerForTests(async (entries, timeout) => {
        if (entries.length === 1 && entries[0]!.path.endsWith("\\stage") && ++checks <= failures) return TOO_LATE;
        return acl.windowsOwnerAclDefaultRunnerForTests(entries, timeout);
      });
    });
    acl.setWindowsOwnerAclAsyncRunnerForTests(null);
    expect(checks).toBe(3);
    expect(result, JSON.stringify(result)).toMatchObject({ outcome: "applied", installedVersion: "1.1.0" });
    expect(result.cleanupErrors.includes("staging_cleanup_failed")).toBe(failures === 3);
    expect(locked(f)).toBe(failures === 3);
    if (failures === 3) expect(leftInLock(f)).toContain("stage");
    expect(codexSettingsAllowed()).toBe(true);
  }, WINDOWS_APPLY_BUDGET_MS);
}

native("the steps of ocx doctor unblock settings and the next update", async () => {
  const f = await fixture(), config = f.deps.inspectionDeps.configDir, command = join(f.prefix, "codex.cmd");
  const { result } = await update(f, f.deps, (_child, step) => {
    if (step === "version") acl.setWindowsOwnerAclAsyncRunnerForTests(async (entries, timeout) =>
      entries.length === 1 && entries[0]!.path.endsWith("\\stage") ? TOO_LATE : acl.windowsOwnerAclDefaultRunnerForTests(entries, timeout));
  });
  acl.setWindowsOwnerAclAsyncRunnerForTests(null);
  expect(result.cleanupErrors).toContain("staging_cleanup_failed");
  createCodexCliUpdateRecovery(crypto.randomUUID(), config).arm();
  expect({ locked: locked(f), settings: codexSettingsAllowed() }).toEqual({ locked: true, settings: false });
  await expect(saveCodexSetting(f.root, 3)).rejects.toThrow(CodexCliSelectionMutationBusyError);
  const report = checkCodexUpdateLeftovers(config, [command])!;
  const commands = report.lines.filter(line => line.includes("Remove-Item"));
  expect(commands).toHaveLength(2);
  for (const line of commands) {
    const run = Bun.spawnSync([resolveTrustedWindowsPowerShellExe(), "-NoProfile", "-NonInteractive", "-Command", line.trim()], { stdout: "pipe", stderr: "pipe" });
    expect({ exit: run.exitCode, error: run.stderr.toString() }).toEqual({ exit: 0, error: "" });
  }
  expect(checkCodexUpdateLeftovers(config, [command])).toBeNull();
  expect({ locked: locked(f), settings: codexSettingsAllowed() }).toEqual({ locked: false, settings: true });
  expect(await saveCodexSetting(f.root, 3)).toContain("max_depth = 3");
  const next = artifacts("1.2.0");
  expect((await update(f, { ...f.deps,
    resolveTarget: () => ({ kind: "resolved" as const, version: "1.2.0", integrity: next.set.main.integrity, artifacts: next.set }),
    fetchArtifact: async artifact => artifact.installName === "@openai/codex" ? next.main : next.backing })).result).toMatchObject({ outcome: "applied", installedVersion: "1.2.0" });
}, 2 * WINDOWS_APPLY_BUDGET_MS);
