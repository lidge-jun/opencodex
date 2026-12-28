import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { npmRollbackFailure } from "../../src/update/npm-state-snapshot.mjs";
import { bootRestoreProbe, launcherUsableAfterNpmUpdate, transactionalNpmUpdate } from "../../src/update/transactional-install.mjs";
import { rollbackUnhealthyUpdate } from "../../src/update/update-rollback.mjs";
import { npmUpdateFailureGuidance } from "../../src/update/update-failure-guidance.mjs";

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
    const result = transactionalNpmUpdate({
      packageDir, stateHome: join(scope, "home"), pkgName: PKG, targetVersion: "2.0.0", tag: "latest",
      runNpm: args => { order.push("install"); return stagingNpm("2.0.0")(args); },
      beforeSwap: () => { order.push("snapshot"); expect(version()).toBe("1.0.0"); return { relativePath: "backups/update-attempt" }; },
    });
    expect(result).toMatchObject({ ok: true, snapshot: "backups/update-attempt" });
    expect(order).toEqual(["install", "snapshot"]);
    expect(version()).toBe("2.0.0");
  });

  test("the swap is recorded while neither version is live, and a failed record puts the previous one back", () => {
    const snapshot = { path: "/snapshot", relativePath: "backups/update-attempt" };
    const update = (beforeActivate: (value: unknown) => void, onAbort = (_value: unknown) => {}) => transactionalNpmUpdate({
      packageDir, stateHome: join(scope, "home"), pkgName: PKG, targetVersion: "2.0.0", tag: "latest",
      runNpm: stagingNpm("2.0.0"), beforeSwap: () => snapshot, beforeActivate, onAbort,
    });
    const aborted: unknown[] = [];
    expect(update(() => { throw new Error("no space left"); }, value => aborted.push(value))).toMatchObject({ ok: false, phase: "swap-live", rolledBack: true });
    expect(aborted).toEqual([snapshot]);
    expect(version()).toBe("1.0.0");
    const seen: unknown[] = [];
    expect(update(value => seen.push(value, existsSync(packageDir)))).toMatchObject({ ok: true });
    expect(seen).toEqual([snapshot, false]);
    expect(version()).toBe("2.0.0");
  });

  /** The new package loses its launcher right after it went live. */
  const failAfterSwap = (events: string[], over: Partial<Parameters<typeof transactionalNpmUpdate>[0]> = {}) => transactionalNpmUpdate({
      packageDir, stateHome: join(scope, "home"), pkgName: PKG, targetVersion: "2.0.0", tag: "latest", runNpm: stagingNpm("2.0.0"),
      beforeSwap: () => ({ path: "/snapshot", relativePath: "backups/update-attempt" }),
      beforeActivate: () => events.push("swapped"), onAbort: () => events.push("retired"),
      deps: { rename: (from, to) => {
        renameSync(from, to);
        if (to === packageDir && version() === "2.0.0") rmSync(join(packageDir, "bin", "ocx.mjs"));
      } },
      restoreState: () => { events.push("state with v" + version() + " installed"); return { ok: true }; }, ...over,
  });

  test("a new package that fails its check after the swap was live: the state goes back first, and the snapshot stays", () => {
    const events: string[] = [];
    expect(failAfterSwap(events)).toMatchObject({ ok: false, phase: "post-verify", rolledBack: true });
    expect(version()).toBe("1.0.0");
    expect(events).toEqual(["swapped", "state with v2.0.0 installed"]);
  });

  test("without a snapshot there is no state to restore, and the previous package still returns", () => {
    const events: string[] = [];
    expect(failAfterSwap(events, { beforeSwap: () => undefined })).toMatchObject({ phase: "post-verify", rolledBack: true });
    expect(version()).toBe("1.0.0");
    expect(events).toEqual(["swapped"]);
  });

  let authorized = 0;
  test.each([
    ["the restore reports a failure", { restoreState: () => ({ ok: false, error: "disk full" }) }, "disk full"],
    ["the restore throws", { restoreState: () => { throw new Error("disk full"); } }, "disk full"],
    ["a proxy started meanwhile", { mayReplacePackage: () => ++authorized < 3 }, "a proxy may be running"],
  ] as [string, Partial<Parameters<typeof transactionalNpmUpdate>[0]>, string][])("after a failed check no package moves when %s", (_name, over, reason) => {
    authorized = 0;
    const events: string[] = [];
    const result = failAfterSwap(events, over);
    expect(result).toMatchObject({ ok: false, phase: "state-restore", rolledBack: false, error: expect.stringContaining(reason) });
    expect(version()).toBe("2.0.0");
    expect(JSON.parse(readFileSync(join(result.backup!, "package.json"), "utf8")).version).toBe("1.0.0");
    expect(events).toEqual(["swapped"]);
    // The startup repair finds the snapshot through the backup and asks it before it moves anything.
    const asked: string[] = [];
    expect(bootRestoreProbe(packageDir, { mayReturn: dir => { asked.push(dir); return false; } })).toMatchObject({ action: "retained", unreadable: result.backup });
    expect(asked).toEqual(["/snapshot"]);
    expect(version()).toBe("2.0.0");
    // Nothing is started through this launcher, and the advice does not send the person to a reinstall.
    expect(launcherUsableAfterNpmUpdate(result)).toBe(false);
    const guidance = npmUpdateFailureGuidance({ ...result, pkgName: PKG, version: "2.0.0" });
    expect(guidance.previousVersionKept).toBe(false);
    expect(guidance.lines.join(" ")).not.toContain("npm install");
    // The live package may lack its launcher, so the advice names the folder itself and works without it.
    expect(result.snapshotDir).toBe("/snapshot");
    expect(guidance.lines).toContain("They are saved in this folder: /snapshot");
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
    const result = transactionalNpmUpdate({
      packageDir, stateHome: join(scope, "home"), pkgName: PKG, targetVersion: "2.0.0", tag: "latest",
      runNpm: stagingNpm("2.0.0"),
      beforeSwap: () => { throw Object.assign(new Error("no space left"), { code: "ENOSPC" }); },
    });
    expect(result).toMatchObject({ ok: false, phase: "snapshot", snapshotFailed: true });
    expect(version()).toBe("1.0.0");
  });
  const updated = () => transactionalNpmUpdate({
    packageDir, stateHome: join(scope, "home"), pkgName: PKG, targetVersion: "2.0.0", tag: "latest", runNpm: stagingNpm("2.0.0"),
  }).backup!;
  const versionIn = (dir: string) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;

  test("a rollback restores the state while the new version is still installed, and then moves the package", () => {
    const backup = updated(), order: string[] = [];
    const result = rollbackUnhealthyUpdate({
      packageDir, backup, previousVersion: "1.0.0", mayReplacePackage: () => true,
      deps: {
        restoreState: () => { order.push("state with v" + version() + " installed"); return { ok: true }; },
        rename: (from, to) => { order.push("rename"); renameSync(from, to); },
      },
    });
    expect(result).toEqual({ ok: true, phase: "done", stateRestore: { ok: true } });
    expect(order).toEqual(["state with v2.0.0 installed", "rename", "rename"]);
    expect(version()).toBe("1.0.0");
  });

  test.each([
    ["reports a failure", () => ({ ok: false, error: "disk full" })],
    ["throws", () => { throw new Error("disk full"); }],
  ] as [string, () => { ok: boolean; error?: string }][])("a state restore that %s leaves both packages where they are", (_name, restoreState) => {
    const backup = updated();
    let renames = 0;
    const result = rollbackUnhealthyUpdate({
      packageDir, backup, previousVersion: "1.0.0", mayReplacePackage: () => true, deps: { restoreState, rename: () => { renames++; } },
    });
    expect(result).toMatchObject({ ok: false, phase: "state-restore", error: "disk full" });
    expect(renames).toBe(0);
    expect(version()).toBe("2.0.0");
    expect(versionIn(backup)).toBe("1.0.0");
  });

  test("a package that cannot move after the state restore keeps the new version, which reads that state", () => {
    const backup = updated();
    const result = rollbackUnhealthyUpdate({
      packageDir, backup, previousVersion: "1.0.0", mayReplacePackage: () => true,
      deps: { restoreState: () => ({ ok: true }), rename: () => { throw Object.assign(new Error("locked"), { code: "EINVAL" }); } },
    });
    expect(result).toMatchObject({ ok: false, phase: "swap" });
    expect(npmRollbackFailure(result)).toMatchObject({ restart: true });
    expect(version()).toBe("2.0.0");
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
