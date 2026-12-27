/**
 * A completed swap proves that the new files are present. It does not prove that the new version
 * starts, so the previous version has to survive until a proxy from the new tree serves.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { CONFIRMATION_STREAK, createBackupConfirmation, type BackupConfirmationDeps } from "../../src/update/backup-confirmation";
import { ownedArtifactRmAsync } from "../../src/update/mutation-guard.mjs";
import { bootRestoreProbe, closeSwap, transactionalNpmUpdate } from "../../src/update/transactional-install.mjs";
import { rollbackUnhealthyUpdate, settleFailedStart } from "../../src/update/update-rollback.mjs";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";

const PKG = "@bitkyc08/opencodex";

function writeTree(packageDir: string, version: string): void {
  mkdirSync(join(packageDir, "bin"), { recursive: true });
  mkdirSync(join(packageDir, "node_modules", "zod"), { recursive: true });
  writeFileSync(join(packageDir, "package.json"), JSON.stringify({ name: PKG, version, dependencies: { zod: "1" } }));
  writeFileSync(join(packageDir, "bin", "ocx.mjs"), "#!/usr/bin/env node\n" + "x".repeat(2048));
  writeFileSync(join(packageDir, "node_modules", "zod", "package.json"), JSON.stringify({ name: "zod" }));
}

const versionOf = (packageDir: string): string | undefined => {
  try { return JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).version; } catch { return undefined; }
};
const backupsIn = (scopeDir: string) => readdirSync(scopeDir).filter(name => name.startsWith(".ocx-backup-")).sort();

/** npm stub that stages a global-style tree, as `npm install -g --prefix <stage>` does. */
const stagingNpm = (version: string) => (args: string[]) => {
  writeTree(join(args[args.indexOf("--prefix") + 1]!, "lib", "node_modules", ...PKG.split("/")), version);
  return { status: 0 };
};

describe("the previous version outlives an unproven update", () => {
  let scopeDir: string;
  let packageDir: string;

  beforeEach(() => {
    scopeDir = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-backup-health-")));
    packageDir = join(scopeDir, "opencodex");
    writeTree(packageDir, "1.0.0");
  });
  afterEach(() => { removeTreeWithRetry(scopeDir); });

  const update = (version: string) => {
    const result = transactionalNpmUpdate({ packageDir, stateHome: packageDir + "-home", pkgName: PKG, targetVersion: version, tag: "latest", runNpm: stagingNpm(version) });
    expect(result.ok).toBe(true);
    return result.backup!;
  };

  test("a structurally complete live tree is not evidence that the new version starts", () => {
    const backup = update("2.0.0");
    bootRestoreProbe(packageDir);
    expect(versionOf(packageDir)).toBe("2.0.0");
    expect(versionOf(backup)).toBe("1.0.0");
  });

  test("a complete tree that a manual install put there is not replaced by an older backup", () => {
    const backup = update("2.0.0");
    // The user reinstalls another version, and its dependencies are not complete yet.
    writeTree(packageDir, "2.0.1");
    rmSync(join(packageDir, "node_modules"), { recursive: true });
    expect(bootRestoreProbe(packageDir).action).toBe("retained");
    expect(versionOf(packageDir)).toBe("2.0.1");
  });

  test("the backup returns when the tree that this swap installed breaks", () => {
    const backup = update("2.0.0");
    rmSync(join(packageDir, "node_modules"), { recursive: true });
    expect(bootRestoreProbe(packageDir)).toEqual({ action: "restored", from: backup });
    expect(versionOf(packageDir)).toBe("1.0.0");
    expect(backupsIn(scopeDir)).toEqual([]);
  });

  const breakTree = () => rmSync(join(packageDir, "node_modules"), { recursive: true });

  test("another version on disk cancels the swap for good, whether or not its tree is complete", () => {
    for (const broken of [false, true]) {
      Bun.sleepSync(2);
      writeTree(packageDir, "1.0.0");
      const backup = update("2.0.0");
      writeTree(packageDir, "2.0.1");
      if (broken) breakTree();
      expect(bootRestoreProbe(packageDir).action).toBe("retained");
      expect(readFileSync(join(dirname(backup), ".ocx-swap-closed"), "utf8")).toBe("cancelled");
      // Even the version of that swap is the user's own install from here on.
      writeTree(packageDir, "2.0.0");
      breakTree();
      expect(bootRestoreProbe(packageDir).action).toBe("retained");
      expect(versionOf(packageDir)).toBe("2.0.0");
      expect(versionOf(backup)).toBe("1.0.0");
    }
  });

  test("a closed swap hides older backups too", () => {
    update("2.0.0");
    Bun.sleepSync(2);
    const newest = update("3.0.0");
    writeFileSync(join(dirname(newest), ".ocx-swap-closed"), "committed");
    breakTree();
    expect(bootRestoreProbe(packageDir).action).toBe("retained");
    expect(versionOf(packageDir)).toBe("3.0.0");
  });

  test.each(["not json", JSON.stringify({ schema: 2, installed: "2.0.0" }), JSON.stringify({ schema: 1 })])("a record this version cannot read is neither restored nor deleted: %s", async record => {
    const backup = update("2.0.0");
    writeFileSync(join(dirname(backup), ".ocx-swap.json"), record);
    // Not even a closed marker makes an unread record safe to delete.
    writeFileSync(join(dirname(backup), ".ocx-swap-closed"), "committed");
    breakTree();
    expect(bootRestoreProbe(packageDir)).toEqual({ action: "retained", count: 1, unreadable: backup });
    expect(versionOf(packageDir)).toBe("2.0.0");
    for (const version of ["3.0.0", "4.0.0", "5.0.0"]) { Bun.sleepSync(2); update(version); }
    const check = createBackupConfirmation({ installer: () => "npm", packageDir, version: () => "5.0.0", pid: 1, runtime: () => ({ port: 1 }),
      identity: async () => ({ pid: 1, version: "5.0.0" }), close: closeSwap, remove: ownedArtifactRmAsync, warn: () => {} })!;
    writeFileSync(join(scopeDir, ".ocx-recovery.json"), "{}");
    for (let i = 0; i < CONFIRMATION_STREAK; i++) await check();
    expect(versionOf(backup)).toBe("1.0.0");
    // The marker holds the restore command for what is still there.
    expect(existsSync(join(scopeDir, ".ocx-recovery.json"))).toBe(true);
    expect(backupsIn(scopeDir)).toHaveLength(1);
  });

  // A power loss can keep the renames and lose the bytes of a file written just before them.
  test.each([["no", null], ["an empty", ""], ["a zeroed", "\0".repeat(32)]] as const)("a backup with %s record is still restored", (_name, record) => {
    const backup = update("2.0.0");
    if (record === null) rmSync(join(dirname(backup), ".ocx-swap.json"));
    else writeFileSync(join(dirname(backup), ".ocx-swap.json"), record);
    breakTree();
    expect(bootRestoreProbe(packageDir)).toEqual({ action: "restored", from: backup });
    expect(versionOf(packageDir)).toBe("1.0.0");
  });

  test("a record that cannot be written moves no folder", () => {
    const moves: string[] = [];
    const result = transactionalNpmUpdate({
      packageDir, stateHome: packageDir + "-home", pkgName: PKG, targetVersion: "2.0.0", tag: "latest", runNpm: stagingNpm("2.0.0"),
      deps: { rename: from => { moves.push(from); }, writeRecord: () => { throw Object.assign(new Error("no space left"), { code: "ENOSPC" }); } },
    });
    expect(result).toMatchObject({ ok: false, phase: "swap-backup", code: "ENOSPC" });
    expect(moves).toEqual([]);
    expect(versionOf(packageDir)).toBe("1.0.0");
    expect(readdirSync(scopeDir)).toEqual(["opencodex"]);
  });

  test("a boot restore that loses the race to another process leaves the restored tree alone", () => {
    const backup = update("2.0.0");
    renameSync(packageDir, join(scopeDir, "gone"));
    // Between this probe's decision and its rename, the updater puts the backup back itself.
    const result = bootRestoreProbe(packageDir, {
      rename: (from, to) => {
        if (from === backup && existsSync(backup)) renameSync(backup, packageDir);
        renameSync(from, to);
      },
    });
    expect(result.action).toBe("failed");
    expect(versionOf(packageDir)).toBe("1.0.0");
  });

  test("disk use stays bounded, and the version before every unproven update survives", () => {
    const proven = update("2.0.0");
    // An earlier removal stopped after the manifest: this remnant is not a backup any more.
    mkdirSync(join(scopeDir, ".ocx-backup-2000", "opencodex", "node_modules"), { recursive: true });
    let latest = "";
    for (const version of ["3.0.0", "4.0.0", "5.0.0"]) {
      Bun.sleepSync(2); // container names carry a millisecond stamp
      latest = update(version);
      expect(backupsIn(scopeDir)).toHaveLength(2);
    }
    expect(versionOf(proven)).toBe("1.0.0");
    expect(versionOf(latest)).toBe("4.0.0");
  });

  test("a staged version that cannot run is refused before the live tree moves", () => {
    const logs: string[] = [];
    const result = transactionalNpmUpdate({
      packageDir, stateHome: packageDir + "-home", pkgName: PKG, targetVersion: "2.0.0", tag: "latest", runNpm: stagingNpm("2.0.0"), log: line => logs.push(line),
      checkStagedPackage: staged => { expect(versionOf(staged)).toBe("2.0.0"); return "cannot run"; },
    });
    expect(result).toEqual({ ok: false, phase: "verify", error: "cannot run" });
    expect(versionOf(packageDir)).toBe("1.0.0");
    expect(readdirSync(scopeDir)).toEqual(["opencodex"]);
  });

  describe("a proxy started from the new tree", () => {
    const pid = 4242;
    const confirmation = (over: Partial<BackupConfirmationDeps> = {}) => createBackupConfirmation({
      installer: () => "npm", packageDir, version: () => "2.0.0", pid,
      runtime: () => ({ port: 10100, hostname: "127.0.0.1" }),
      identity: async () => ({ pid, version: "2.0.0" }),
      close: closeSwap, remove: ownedArtifactRmAsync, warn: () => {}, ...over,
    });
    const settle = async (check: (() => Promise<string>) | null, times = CONFIRMATION_STREAK) => {
      let outcome = "none";
      for (let i = 0; check && i < times; i++) outcome = await check();
      return outcome;
    };

    test("removes the backup only after consecutive healthy answers", async () => {
      const backup = update("2.0.0");
      writeFileSync(join(scopeDir, ".ocx-recovery.json"), "{}");
      const answers = [true, true, false, true, true, true];
      const check = confirmation({ identity: async () => answers.shift() ? { pid, version: "2.0.0" } : null });
      expect(await settle(check, 5)).toBe("pending");
      expect(versionOf(backup)).toBe("1.0.0");
      expect(await settle(check, 1)).toBe("confirmed");
      expect(readdirSync(scopeDir)).toEqual(["opencodex"]);
    });

    test.each([
      ["another process answers", { identity: async () => ({ pid: 1, version: "2.0.0" }) }],
      ["another version answers", { identity: async () => ({ pid, version: "1.0.0" }) }],
      ["nothing answers", { identity: async () => { throw new Error("refused"); } }],
      ["this process published no endpoint", { runtime: () => null }],
    ] as [string, Partial<BackupConfirmationDeps>][])("keeps the backup when %s", async (_name, over) => {
      const backup = update("2.0.0");
      expect(await settle(confirmation(over), 6)).toBe("pending");
      expect(versionOf(backup)).toBe("1.0.0");
    });

    test("does not judge a package that was replaced under it, nor a backup made after it started", async () => {
      const first = update("2.0.0");
      const check = confirmation();
      Bun.sleepSync(2);
      const second = update("3.0.0");
      expect(await settle(check)).toBe("superseded");
      expect([versionOf(first), versionOf(second)]).toEqual(["1.0.0", "2.0.0"]);
      // Even if the versions match again, the newer backup was not there when this process started.
      writeTree(packageDir, "2.0.0");
      expect(await settle(check, 1)).toBe("confirmed");
      expect([versionOf(first), versionOf(second)]).toEqual([undefined, "2.0.0"]);
    });

    test("a removal that fails keeps the backup whole, and one that stops halfway cannot be restored", async () => {
      const backup = update("2.0.0"), warnings: string[] = [];
      const denied = Object.assign(new Error("denied"), { code: "EPERM" });
      const warn = (line: string) => { warnings.push(line); };
      expect(await settle(confirmation({ warn, remove: async () => { throw denied; } }))).toBe("confirmed");
      expect(versionOf(backup)).toBe("1.0.0");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("EPERM");
      expect(warnings[0]).not.toContain(scopeDir);
      // Confirmed is final: a Bun that goes missing later does not bring the old version back.
      breakTree();
      expect(bootRestoreProbe(packageDir).action).toBe("retained");
      expect(versionOf(packageDir)).toBe("2.0.0");
      const remove: BackupConfirmationDeps["remove"] = (path, options) => options.recursive ? Promise.reject(denied) : ownedArtifactRmAsync(path, options);
      await settle(confirmation({ warn, remove }));
      expect(existsSync(join(backup, "node_modules"))).toBe(true);
      rmSync(packageDir, { recursive: true });
      expect(bootRestoreProbe(packageDir).action).toBe("retained");
      expect(existsSync(packageDir)).toBe(false);
    });

    test("a confirmation that cannot be recorded says so and names the backup", async () => {
      const backup = update("2.0.0"), warnings: string[] = [];
      expect(closeSwap(join(scopeDir, "missing"), "committed")).toBe(false);
      // Closing twice is settled, not a failure.
      const other = join(scopeDir, "container");
      mkdirSync(other);
      expect([closeSwap(other, "cancelled"), closeSwap(other, "committed")]).toEqual([true, true]);
      expect(readFileSync(join(other, ".ocx-swap-closed"), "utf8")).toBe("cancelled");
      rmSync(join(other, ".ocx-swap-closed"));
      mkdirSync(join(other, ".ocx-swap-closed"));
      expect(closeSwap(other, "committed")).toBe(false);
      const denied = Object.assign(new Error("denied"), { code: "EACCES" });
      const check = confirmation({ warn: line => { warnings.push(line); }, close: () => false, remove: async () => { throw denied; } });
      expect(await settle(check)).toBe("unsettled");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("delete it by hand");
      expect(warnings[0]).toContain(basename(dirname(backup)));
      expect(warnings[0]).not.toContain(scopeDir);
    });

    test("an install that npm does not own, or one without backups, starts no checks", () => {
      expect(confirmation()).toBeNull();
      update("2.0.0");
      expect(confirmation({ installer: () => "pnpm" })).toBeNull();
      expect(confirmation()).not.toBeNull();
    });
  });

  describe("rolling back a version that did not start", () => {
    const rollback = (backup: string, over: Partial<Parameters<typeof rollbackUnhealthyUpdate>[0]> = {}) =>
      rollbackUnhealthyUpdate({ packageDir, backup, previousVersion: "1.0.0", mayReplacePackage: () => true, ...over });
    const failing = (...calls: number[]) => {
      let count = 0;
      return (from: string, to: string) => {
        if (calls.includes(++count)) throw Object.assign(new Error("locked"), { code: "ENOTEMPTY" });
        renameSync(from, to);
      };
    };

    test("restores the previous tree and leaves nothing behind", () => {
      const backup = update("2.0.0");
      expect(rollback(backup)).toEqual({ ok: true, phase: "done" });
      expect(versionOf(packageDir)).toBe("1.0.0");
      expect(readdirSync(scopeDir)).toEqual(["opencodex"]);
    });

    test.each([
      ["the package may not be replaced", "authorize", () => ({ mayReplacePackage: () => false })],
      ["the backup is another version", "backup", () => ({ previousVersion: "0.9.0" })],
      ["the new tree is locked", "swap", () => ({ deps: { rename: failing(1) } })],
      ["the previous tree cannot move", "swap", () => ({ deps: { rename: failing(2) } })],
    ] as const)("keeps both trees when %s", (_name, phase, over) => {
      const backup = update("2.0.0");
      expect(rollback(backup, over())).toMatchObject({ ok: false, phase });
      expect(versionOf(packageDir)).toBe("2.0.0");
      expect(versionOf(backup)).toBe("1.0.0");
      expect(existsSync(join(scopeDir, ".ocx-recovery.json"))).toBe(false);
    });

    test("never trades the new tree for a backup that another proxy is removing", () => {
      const remove = (backup: string) => rmSync(join(backup, "package.json"));
      // Removed while the slow authority probes run, before anything moved.
      const early = update("2.0.0");
      expect(rollback(early, { mayReplacePackage: () => { remove(early); return true; } })).toMatchObject({ ok: false, phase: "authorize" });
      expect(versionOf(packageDir)).toBe("2.0.0");
      // Removed between the two renames: the new tree goes back.
      Bun.sleepSync(2);
      writeTree(packageDir, "1.0.0");
      const late = update("2.0.0");
      let count = 0;
      const rename = (from: string, to: string) => { if (++count === 2) remove(late); renameSync(from, to); };
      expect(rollback(late, { deps: { rename } })).toMatchObject({ ok: false, phase: "swap" });
      expect(versionOf(packageDir)).toBe("2.0.0");
      expect(existsSync(join(packageDir, "bin", "ocx.mjs"))).toBe(true);
    });

    test("never replaces a version that was installed by hand while the start was awaited", () => {
      const backup = update("2.0.0");
      writeTree(packageDir, "3.0.0");
      expect(rollback(backup)).toMatchObject({ ok: false, phase: "backup" });
      writeTree(packageDir, "2.0.0");
      expect(rollback(backup, { mayReplacePackage: () => { writeTree(packageDir, "3.0.0"); return true; } })).toMatchObject({ ok: false, phase: "authorize" });
      expect(versionOf(packageDir)).toBe("3.0.0");
      expect(versionOf(backup)).toBe("1.0.0");
    });

    test("reports a double fault even when its marker cannot be written", () => {
      const backup = update("2.0.0");
      mkdirSync(join(scopeDir, ".ocx-recovery.json"));
      const result = rollback(backup, { deps: { rename: failing(2, 3) } });
      expect(result.phase).toBe("double-fault");
      expect(result.error).toContain("could not be written");
    });

    test("leaves a version that was installed by hand between the two renames, without a restore command", () => {
      const backup = update("2.0.0");
      let calls = 0;
      const result = rollback(backup, { deps: { rename: (from: string, to: string) => {
        calls += 1;
        if (calls === 2) writeTree(packageDir, "3.0.0");
        renameSync(from, to);
      } } });
      expect(result).toMatchObject({ ok: false, phase: "swap" });
      expect(result.error).toContain("another version was installed");
      expect(versionOf(packageDir)).toBe("3.0.0");
      expect(versionOf(backup)).toBe("1.0.0");
      expect(existsSync(join(scopeDir, ".ocx-recovery.json"))).toBe(false);
    });

    test("records the way back when both renames fail", () => {
      const backup = update("2.0.0");
      expect(rollback(backup, { deps: { rename: failing(2, 3) } }).phase).toBe("double-fault");
      expect(versionOf(backup)).toBe("1.0.0");
      expect(JSON.parse(readFileSync(join(scopeDir, ".ocx-recovery.json"), "utf8"))).toMatchObject({ backup, live: packageDir });
    });
  });
});

describe("waiting for a failed start", () => {
  const start = (script: string) => spawn("node", ["-e", script], { detached: true, stdio: "ignore" });
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

  test("sees an exit that happened while the updater was blocked", async () => {
    const child = start("process.exit(41)");
    Bun.sleepSync(500);
    expect(await settleFailedStart(child, { isLive: () => false })).toBe("exited");
  });

  test("reports a late answer instead of a failure", async () => {
    const child = start("setInterval(() => {}, 1000)");
    try { expect(await settleFailedStart(child, { isLive: () => true })).toBe("live"); }
    finally { child.kill("SIGKILL"); }
  });

  test.skipIf(process.platform === "win32")("ends a hung start together with its children", async () => {
    // The launcher ignores SIGTERM and holds a child of its own, like a Bun proxy that never binds.
    const child = start("process.on('SIGTERM', () => {}); require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); setInterval(() => {}, 1000)");
    expect(await settleFailedStart(child, { isLive: () => false, graceMs: 500, killMs: 500 })).toBe("exited");
    expect(alive(-child.pid!)).toBe(false);
  });

  test("does not end a hung start on Windows, where its Bun child would be orphaned", async () => {
    const child = start("setInterval(() => {}, 1000)");
    try {
      expect(await settleFailedStart(child, { isLive: () => false, platform: "win32", graceMs: 300 })).toBe("running");
      expect(alive(child.pid!)).toBe(true);
    } finally { child.kill("SIGKILL"); }
  });
});

test.skipIf(process.platform === "win32")("the real launcher keeps the backup when the new version crashes on startup", () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-backup-crash-")));
  try {
    const scopeDir = join(root, "lib", "node_modules", "@bitkyc08");
    const pkg = join(scopeDir, "opencodex"), home = join(root, "home");
    mkdirSync(home, { recursive: true });
    mkdirSync(pkg, { recursive: true });
    cpSync(repoPath("src"), join(pkg, "src"), { recursive: true });
    cpSync(repoPath("bin"), join(pkg, "bin"), { recursive: true });
    cpSync(repoPath("package.json"), join(pkg, "package.json"));
    symlinkSync(repoPath("node_modules"), join(pkg, "node_modules"));
    writeFileSync(join(pkg, "src", "cli", "index.ts"), 'console.error("fixture startup crash"); process.exit(41);\n');
    const backup = join(scopeDir, ".ocx-backup-2026-12-27T00-00-00-000Z", "opencodex");
    writeTree(backup, "1.0.0");
    const node = spawnSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).stdout.trim();
    const run = spawnSync(node, [join(pkg, "bin", "ocx.mjs"), "start"], {
      cwd: root, encoding: "utf8", timeout: 30_000,
      env: { ...process.env, HOME: root, USERPROFILE: root, OPENCODEX_HOME: home, CODEX_HOME: join(root, "codex"),
        OCX_TEST_HOME_GUARD: "1", OCX_REAL_HOME: process.env.OCX_REAL_HOME ?? homedir(),
        OCX_NO_DESKTOP_HANDOFF: "1", OPENCODEX_BUN_PATH: process.execPath },
    });
    expect({ status: run.status, stderr: run.stderr }).toMatchObject({ status: 41, stderr: expect.stringContaining("fixture startup crash") });
    expect(backupsIn(scopeDir)).toHaveLength(1);
    expect(versionOf(backup)).toBe("1.0.0");
  } finally { removeTreeWithRetry(root); }
}, 60_000);
