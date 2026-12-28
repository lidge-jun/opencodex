import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLauncherActivation } from "../../src/update/launcher-update-flow.mjs";
import { createNpmStateSnapshot, markStateSnapshotSwapped, npmRollbackFailure } from "../../src/update/npm-state-snapshot.mjs";
import { inspectStateRestore } from "../../src/update/state-restore.mjs";
import { launcherUsableAfterNpmUpdate, transactionalNpmUpdate } from "../../src/update/transactional-install.mjs";
import { npmUpdateFailureGuidance } from "../../src/update/update-failure-guidance.mjs";
import { journaledNpmUpdate } from "../helpers/journaled-npm-update";

const PKG = "@bitkyc08/opencodex";
let scope: string;
let packageDir: string;

function writeTree(dir: string, version: string): void {
  mkdirSync(join(dir, "bin", "node_modules", "zod"), { recursive: true });
  mkdirSync(join(dir, "node_modules", "zod"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: PKG, version }));
  writeFileSync(join(dir, "bin", "ocx.mjs"), "#!/usr/bin/env node\n" + "x".repeat(2048));
  writeFileSync(join(dir, "node_modules", "zod", "package.json"), JSON.stringify({ name: "zod" }));
}
const version = () => JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).version;
const stagingNpm = (target: string) => (args: string[]) => {
  const stage = join(args[args.indexOf("--prefix") + 1]!, "lib", "node_modules", ...PKG.split("/"));
  writeTree(stage, target);
  return { status: 0 };
};

beforeEach(() => { scope = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-state-hook-"))); packageDir = join(scope, "opencodex"); writeTree(packageDir, "1.0.0"); });
afterEach(() => rmSync(scope, { recursive: true, force: true }));

describe("U-06 transactional snapshot hook", () => {
  test("runs after staging and before the first live-tree rename", () => {
    const order: string[] = [];
    const result = journaledNpmUpdate({
      packageDir, stateHome: join(scope, "home"), pkgName: PKG, targetVersion: "2.0.0", tag: "latest",
      runNpm: args => { order.push("install"); return stagingNpm("2.0.0")(args); },
      beforeSwap: () => { order.push("snapshot"); expect(version()).toBe("1.0.0"); return { relativePath: "backups/update-attempt" }; },
    });
    expect(result).toMatchObject({ ok: true, snapshot: "backups/update-attempt" });
    expect(order).toEqual(["install", "snapshot"]);
    expect(version()).toBe("2.0.0");
  });

  test("the swap is recorded before anything moves, and a failed record leaves the previous version", () => {
    const update = (beforeActivate: (value: unknown) => void) => journaledNpmUpdate({
      packageDir, stateHome: join(scope, "home"), pkgName: PKG, targetVersion: "2.0.0", tag: "latest",
      runNpm: stagingNpm("2.0.0"), beforeSwap: () => ({ relativePath: "backups/update-attempt" }), beforeActivate,
    });
    expect(update(() => { throw new Error("no space left"); })).toMatchObject({ ok: false, phase: "swap-backup" });
    expect(version()).toBe("1.0.0");
    const seen: unknown[] = [];
    expect(update(value => seen.push(value, version()))).toMatchObject({ ok: true });
    expect(seen).toEqual([{ relativePath: "backups/update-attempt" }, "1.0.0"]);
    expect(version()).toBe("2.0.0");
  });

  /** The new package loses its launcher right after it went live. "after" runs at that moment. */
  const failAfterSwap = ({ snapshotRequired = true, after = () => {}, mayReplacePackage = () => true }: { snapshotRequired?: boolean; after?: (snapshotDir: string) => void; mayReplacePackage?: () => boolean } = {}) => {
    const home = join(scope, "home");
    if (!existsSync(home)) mkdirSync(home, { mode: 0o700 });
    writeFileSync(join(home, "config.json"), JSON.stringify({ port: 1 }), { mode: 0o600 });
    const activation = openLauncherActivation({ home, packageDir, currentVersion: "1.0.0", targetVersion: "2.0.0", snapshotRequired });
    const attemptId = activation.record.attempt, snapshotDir = join(home, "backups", "update-" + attemptId);
    try {
      const result = transactionalNpmUpdate({
        packageDir, stateHome: home, pkgName: PKG, targetVersion: "2.0.0", tag: "latest", runNpm: stagingNpm("2.0.0"), activation, mayReplacePackage,
        beforeSwap: () => snapshotRequired ? createNpmStateSnapshot({ home, packageDir, readerVersion: "1.0.0", attemptId }) : undefined,
        beforeActivate: markStateSnapshotSwapped,
        deps: { rename: (from, to) => {
          renameSync(from, to);
          if (to === packageDir && version() === "2.0.0") { rmSync(join(packageDir, "bin", "ocx.mjs")); after(snapshotDir); }
        } },
      });
      return { result, home, snapshotDir, restored: () => inspectStateRestore(snapshotDir).state, phase: () => activation.record.phase };
    } finally { activation.release(); }
  };

  test("a new package that fails its check after the swap was live: the state goes back first, and the snapshot stays", () => {
    const { result, restored, phase } = failAfterSwap();
    expect(result).toMatchObject({ ok: false, phase: "post-verify", rolledBack: true });
    expect(version()).toBe("1.0.0");
    expect(restored()).toBe("restored");
    expect(phase()).toBe("closed");
  });

  test("without a snapshot there is no state to restore, and the previous package still returns", () => {
    const { result, snapshotDir } = failAfterSwap({ snapshotRequired: false });
    expect(result).toMatchObject({ phase: "post-verify", rolledBack: true });
    expect(version()).toBe("1.0.0");
    expect(existsSync(snapshotDir)).toBe(false);
  });

  let live = false;
  test.each([
    ["the restore reports a failure", { after: (dir: string) => mkdirSync(join(dir, "update-snapshot-receipt.json")) }, /receipt|regular|EISDIR/i],
    ["the restore throws", { after: (dir: string) => writeFileSync(join(dir, "update-snapshot-manifest.json"), "damaged") }, /manifest|snapshot/i],
    ["a proxy started meanwhile", { after: () => { live = true; }, mayReplacePackage: () => !live }, /a proxy may be running/],
  ] as [string, Parameters<typeof failAfterSwap>[0], RegExp][])("after a failed check no package moves when %s", (_name, over, reason) => {
    live = false;
    const { result, snapshotDir } = failAfterSwap(over);
    expect(result).toMatchObject({ ok: false, phase: "state-restore", rolledBack: false, error: expect.stringMatching(reason) });
    expect(version()).toBe("2.0.0");
    expect(JSON.parse(readFileSync(join(result.backup!, "package.json"), "utf8")).version).toBe("1.0.0");
    // Nothing is started through this launcher, and the advice does not send the person to a reinstall.
    expect(launcherUsableAfterNpmUpdate(result)).toBe(false);
    const guidance = npmUpdateFailureGuidance({ ...result, pkgName: PKG, version: "2.0.0" });
    expect(guidance.previousVersionKept).toBe(false);
    expect(guidance.lines.join(" ")).not.toContain("npm install");
    // The live package may lack its launcher, so the advice names the folder itself and works without it.
    expect(result.snapshotDir).toBe(snapshotDir);
    expect(guidance.lines).toContain("They are saved in this folder: " + snapshotDir);
    expect(guidance.lines.join(" ")).not.toContain("ocx start");
    // The live package failed its check, so its version alone is no reason to skip the install. The folder that keeps
    // every start refused goes after it.
    const step = (text: string) => guidance.lines.findIndex(line => line.includes(text));
    expect(step("Install the newer version again")).toBeGreaterThan(step("Look into that folder"));
    expect(step("move the folder out of 'backups'")).toBeGreaterThan(step("Install the newer version again"));
    // A running proxy may be the very reason for this failure.
    expect(guidance.lines.join(" ")).toContain("end every OpenCodex proxy of your account that is left by force");
    expect(guidance.lines.join(" ")).toContain("neither update-snapshot-receipt.json nor a 'live' folder");
  });

  test("snapshot failure leaves the live package untouched", () => {
    const result = journaledNpmUpdate({
      packageDir, stateHome: join(scope, "home"), pkgName: PKG, targetVersion: "2.0.0", tag: "latest",
      runNpm: stagingNpm("2.0.0"),
      beforeSwap: () => { throw Object.assign(new Error("no space left"), { code: "ENOSPC" }); },
    });
    expect(result).toMatchObject({ ok: false, phase: "snapshot", snapshotFailed: true });
    expect(version()).toBe("1.0.0");
  });

  test.each(["win32", "linux"] as const)("the steps for %s name the scheduled task only on Windows", platform => {
    const lines = npmUpdateFailureGuidance({ phase: "state-restore", snapshotDir: "/snapshot", pkgName: PKG, platform }).lines;
    // The task script puts a package backup in place without reading the fence.
    expect(lines.filter(line => line.includes("scheduled task")).length).toBe(platform === "win32" ? 2 : 0);
    const first = lines.find(line => line.startsWith("  1. "))!;
    expect(first).toStartWith("  1. Let running work finish. ");
    if (platform === "win32") expect(first.indexOf("disable and end it now")).toBeLessThan(first.indexOf("End the desktop app"));
    // The app would start its proxy again, and quitting it is an ocx stop.
    expect(first).toContain("End the desktop app by force, because quitting it runs 'ocx stop'. Stop every background service");
    expect(first).toContain("Keep all of them stopped and do not sign out or restart the computer until the last step");
    // It cleans up Link files that belong to one of the two sets.
    expect(first).toContain("Do not use 'ocx stop'");
    // Without the receipt nothing was changed. With it only the restore itself can finish the files, so nobody is
    // told to copy any.
    const look = lines.findIndex(line => line.startsWith("  3. Look into that folder. Do not copy or move any of its files"));
    expect(lines[look + 1]).toContain("If it holds neither update-snapshot-receipt.json nor a 'live' folder");
    expect(lines[look + 1]).toContain("go on with step 4");
    expect(lines[look + 2]).toMatch(/In every other case.*stop here.*ask for help/);
    expect(lines[look + 3]).toStartWith("  4. Install the newer version again");
    expect(lines.join(" ")).not.toMatch(/copy back|move aside|previous version again/);
    // A previous version from before this check starts whatever the fence says, so nobody is promised otherwise.
    expect(lines.join(" ")).toContain("Until then the new version refuses to start");
    expect(lines.at(-2)).toContain("update-failed/#if-an-update-could-not-put-your-settings-back");
  });

  test("a failed state restore is reported as such and starts nothing", () => {
    const failure = npmRollbackFailure({ ok: false, phase: "state-restore", error: "disk full" }, "/home/backups/update-1");
    expect(failure.advice).toContain("They are saved in this folder: /home/backups/update-1");
    expect(failure.advice!.join(" ")).not.toContain("ocx start");
    expect(failure).toEqual({
      advice: expect.any(Array),
      childOutcome: { phase: "failed", rollbackPerformed: false, stateRestoreFailed: true }, restart: false, reason: expect.stringContaining("(disk full)"),
    });
  });

  test("reports snapshot failures as keeping the previous package", () => {
    expect(npmUpdateFailureGuidance({ phase: "snapshot", pkgName: PKG, version: "2.0.0" }).previousVersionKept).toBe(true);
  });

});
