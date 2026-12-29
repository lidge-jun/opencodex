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
import { acquireActivationLock, readActivationJournal, transitionActivationJournal } from "../../src/update/activation-journal.mjs";
import { openLauncherActivation, runLauncherUpdateStartup } from "../../src/update/launcher-update-flow.mjs";
import { registerLegacyBackup } from "../../src/update/legacy-promotion.mjs";
import { bootRestoreProbe, closeSwap, transactionalNpmUpdate } from "../../src/update/transactional-install.mjs";
import { settleFailedStart } from "../../src/update/update-rollback.mjs";
import { legacyNpmUpdate, noSwap } from "../helpers/journaled-npm-update";
import { ownerScope } from "../../src/lib/process-holder.mjs";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { repoPath } from "../helpers/repo-root";
import { copyUpdateRuntime } from "../helpers/update-runtime-tree";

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
const waitUntil = async (done: () => boolean) => {
  for (let i = 0; i < 100 && !done(); i++) await Bun.sleep(20);
  expect(done()).toBe(true);
};
const backupsIn = (scopeDir: string) => readdirSync(scopeDir).filter(name => name.startsWith(".ocx-backup-")).sort();

/** npm stub that stages a global-style tree, as `npm install -g --prefix <stage>` does. */
const stagingNpm = (version: string) => (args: string[]) => {
  writeTree(join(args[args.indexOf("--prefix") + 1]!, "lib", "node_modules", ...PKG.split("/")), version);
  return { status: 0 };
};

describe("the previous version outlives an unproven update", () => {
  let home: string;
  let scopeDir: string;
  let packageDir: string;

  beforeEach(() => {
    home = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-backup-health-")));
    scopeDir = join(home, "lib", "node_modules", "@bitkyc08");
    packageDir = join(scopeDir, "opencodex");
    writeTree(packageDir, "1.0.0");
  });
  afterEach(() => { removeTreeWithRetry(home); });

  /** An update by a version that had no journal yet. */
  const update = (version: string) => legacyNpmUpdate(packageDir, version, writeTree);

  const journal = () => readActivationJournal({ home, scopeRoot: scopeDir });
  const patchJournal = (patch: Record<string, unknown>) => {
    const lock = acquireActivationLock({ home }), { attempt, revision } = journal().value;
    try { transitionActivationJournal({ home, scopeRoot: scopeDir, lock, expectedAttempt: attempt, expectedRevision: revision, patch }); } finally { lock.release(); }
  };
  /** A boot probation that comes to this result at once. What it really looks at is in boot-probation-controller.test.ts. */
  const judge = (result = "confirmed") => async () => { patchJournal({ probation: { verdict: { result, at: String(performance.now()) } } }); return true; };
  const legacy = () => {
    const backup = join(scopeDir, ".ocx-backup-2026-12-27T00-00-00-000Z", "opencodex");
    writeTree(backup, "2.100.38");
    writeTree(packageDir, "2.100.39");
    return backup;
  };

  const oldUpdate = (over: Partial<BackupConfirmationDeps> = {}) => createBackupConfirmation({ installer: () => "npm", home, packageDir,
    version: () => "2.100.39", pid: 1, runtime: () => ({ port: 1 }), identity: async () => ({ pid: 1, version: "2.100.39" }),
    serviceInstalled: async () => false, updating: () => false, watch: judge(), warn: () => {}, ...over });
  const answer = async (check: (() => Promise<string>) | null, times = CONFIRMATION_STREAK) => {
    let outcome = "none";
    for (let i = 0; check && i < times; i++) outcome = await check();
    return outcome;
  };

  test("status and a healthy proxy leave an old backup to the service command, and confirm it afterwards", async () => {
    const backup = legacy();
    runLauncherUpdateStartup({ home, packageDir, argv: ["node", "ocx", "status"] });
    const check = oldUpdate({ serviceInstalled: async () => true });
    expect(await answer(check)).toBe("pending");
    expect(versionOf(backup)).toBe("2.100.38");
    expect(existsSync(join(home, "update", "journal.json"))).toBe(false);
    expect(registerLegacyBackup({ home, packageDir }).promoted).toBe(true);
    expect(await answer(check, 1)).toBe("pending");
    expect(await answer(check, 1)).toBe("confirmed");
    expect(journal().value).toMatchObject({ phase: "committed", serviceDefinitionRegistered: true });
  });

  test.each(["2.100.30", "2.100.38"])("without a service, a proven proxy adopts the backup of %s", async version => {
    const backup = legacy();
    writeTree(backup, version);
    expect(await answer(oldUpdate(), CONFIRMATION_STREAK - 1)).toBe("pending");
    expect(versionOf(backup)).toBe(version);
    const check = oldUpdate();
    // Healthy answers make it the kept version. Only the verdict commits the update.
    expect(await answer(check)).toBe("pending");
    expect(journal().value.phase).toBe("probation");
    expect(await answer(check, 1)).toBe("confirmed");
    expect(journal().value).toMatchObject({ phase: "committed", serviceDefinitionRegistered: false, from: { version } });
    expect(versionOf(join(scopeDir, ".ocx-lkg-" + version))).toBe(version);
    await waitUntil(() => backupsIn(scopeDir).length === 0);
  });

  test.each([true, false])("health answers say nothing about the same version installed again (service: %s)", async managed => {
    const backup = legacy();
    const check = oldUpdate({ serviceInstalled: async () => managed });
    expect(await answer(check, CONFIRMATION_STREAK - 1)).toBe("pending");
    renameSync(packageDir, join(home, "first"));
    writeTree(packageDir, "2.100.39");
    if (managed) expect(registerLegacyBackup({ home, packageDir }).promoted).toBe(true);
    expect(await answer(check, 1)).toBe("superseded");
    if (managed) expect(journal().value.phase).toBe("probation");
    else expect([journal().status, versionOf(backup)]).toEqual(["absent", "2.100.38"]);
  });

  test("of several old backups the newest is adopted, and never one behind a newer unreadable record", () => {
    const older = join(scopeDir, ".ocx-backup-2026-12-20T00-00-00-000Z");
    writeTree(join(older, "opencodex"), "2.100.30");
    legacy();
    const newest = join(scopeDir, ".ocx-backup-2026-12-28T00-00-00-000Z");
    mkdirSync(newest);
    writeFileSync(join(newest, ".ocx-swap.json"), JSON.stringify({ schema: 99 }));
    expect(registerLegacyBackup({ home, packageDir }).promoted).toBe(false);
    rmSync(newest, { recursive: true });
    expect(registerLegacyBackup({ home, packageDir }).promoted).toBe(true);
    expect(journal().value.from.version).toBe("2.100.38");
    expect(versionOf(join(older, "opencodex"))).toBe("2.100.30");
  });

  test("a confirmed update removes the backups that older updaters left", () => {
    writeTree(join(scopeDir, ".ocx-backup-2026-12-01T00-00-00-000Z", "opencodex"), "0.8.0");
    writeTree(join(scopeDir, ".ocx-backup-2026-12-02T00-00-00-000Z", "opencodex"), "0.9.0");
    const newer = join(scopeDir, ".ocx-backup-2026-12-03T00-00-00-000Z");
    writeTree(join(newer, "opencodex"), "0.9.1");
    writeFileSync(join(newer, ".ocx-swap.json"), JSON.stringify({ schema: 99 }));
    const active = openLauncherActivation({ home, packageDir, currentVersion: "1.0.0", targetVersion: "2.0.0", snapshotRequired: false });
    try {
      expect(transactionalNpmUpdate({ packageDir, stateHome: home, pkgName: PKG, targetVersion: "2.0.0", tag: "latest",
        runNpm: stagingNpm("2.0.0"), activation: active }).ok).toBe(true);
      expect(backupsIn(scopeDir)).toHaveLength(3);
      active.commit();
    } finally { active.release(); }
    // A record of a newer format is not ours to judge.
    expect(backupsIn(scopeDir)).toEqual([basename(newer)]);
    expect(versionOf(join(scopeDir, ".ocx-lkg-1.0.0"))).toBe("1.0.0");
  });

  test("registration without a predecessor creates no update state", () => {
    expect(registerLegacyBackup({ home, packageDir }).promoted).toBe(false);
    expect(existsSync(join(home, "update"))).toBe(false);
  });

  test("service registration promotes only the legacy package into a journal-bound sibling", () => {
    const backup = legacy();
    const lkg = join(scopeDir, ".ocx-lkg-2.100.38");
    const result = registerLegacyBackup({ home, packageDir });
    expect(result.promoted).toBe(true);
    expect(journal().value).toMatchObject({
      phase: "probation", manager: "npm", legacyFirstUpdate: true, serviceDefinitionRegistered: true,
      from: { root: lkg, version: "2.100.38" }, to: { root: packageDir, version: "2.100.39" },
    });
    expect(existsSync(backup)).toBe(false);
    expect(versionOf(lkg)).toBe("2.100.38");
    expect(versionOf(packageDir)).toBe("2.100.39");
    expect(registerLegacyBackup({ home, packageDir }).promoted).toBe(false);
    expect(journal().value).toEqual(result.record);
  });

  test("launcher status cannot confirm probation or remove a promoted tree", () => {
    legacy();
    const { record } = registerLegacyBackup({ home, packageDir });
    const result = runLauncherUpdateStartup({ home, packageDir, argv: ["node", "ocx", "status"] });
    expect(result.action).toBe("startup");
    expect(journal().value).toEqual(record);
    expect(versionOf(record.from.root)).toBe("2.100.38");
  });

  test("registration cannot move a backup reached through a directory link", () => {
    const backup = legacy();
    const outside = join(home, "outside");
    renameSync(backup, outside);
    symlinkSync(outside, backup, "junction");
    expect(() => registerLegacyBackup({ home, packageDir })).toThrow(/untrusted/);
    expect(journal().status).toBe("absent");
    expect(versionOf(backup)).toBe("2.100.38");
    expect(versionOf(outside)).toBe("2.100.38");
  });

  test("a collision preserves the existing LKG and binds the promoted name to its attempt", () => {
    legacy();
    const existing = join(scopeDir, ".ocx-lkg-2.100.38");
    writeTree(existing, "9.0.0");
    const { record } = registerLegacyBackup({ home, packageDir });
    expect(record.from.root).toBe(existing + "-" + record.attempt);
    expect(versionOf(existing)).toBe("9.0.0");
    expect(versionOf(record.from.root)).toBe("2.100.38");
  });

  test.each(["malformed", '{"schema":2,"kind":"update"}'])("registration leaves an unreadable journal intact: %s", bytes => {
    const backup = legacy();
    mkdirSync(join(home, "update"));
    const path = join(home, "update", "journal.json");
    writeFileSync(path, bytes);
    expect(registerLegacyBackup({ home, packageDir }).promoted).toBe(false);
    expect(versionOf(backup)).toBe("2.100.38");
    expect(readFileSync(path, "utf8")).toBe(bytes);
  });

  test("a held activation lock prevents even a first registration from moving the package", () => {
    const backup = legacy();
    const lock = acquireActivationLock({ home });
    try {
      expect(() => registerLegacyBackup({ home, packageDir })).toThrow(/owned/);
      expect(journal().status).toBe("absent");
      expect(versionOf(backup)).toBe("2.100.38");
    } finally { lock.release(); }
  });

  test("a promotion killed before its rename is finished by the next start", () => {
    const backup = legacy();
    const { record } = registerLegacyBackup({ home, packageDir }) as { record: { from: { root: string } } };
    // Put back the layout and the record that exist between the durable write and the rename.
    mkdirSync(dirname(backup), { recursive: true });
    renameSync(record.from.root, backup);
    const journal = join(home, "update", "journal.json");
    writeFileSync(journal, JSON.stringify({ ...JSON.parse(readFileSync(journal, "utf8")), phase: "activating", revision: 0 }));
    expect(runLauncherUpdateStartup({ home, packageDir, argv: ["node", "ocx", "start"] }).action).toBe("startup");
    expect(JSON.parse(readFileSync(journal, "utf8")).phase).toBe("probation");
    expect(existsSync(join(record.from.root, "package.json"))).toBe(true);
    expect(existsSync(backup)).toBe(false);
  });

  test.each([
    ["an open swap to the live version", ".ocx-swap.json", JSON.stringify({ schema: 1, installed: "2.100.39" }), true],
    ["an open swap to another version", ".ocx-swap.json", JSON.stringify({ schema: 1, installed: "2.100.40" }), false],
    ["a record of a newer format", ".ocx-swap.json", JSON.stringify({ schema: 2 }), false],
    ["a settled swap", ".ocx-swap-closed", "committed", false],
  ])("registration of a backup with %s", (_name, marker, text, adopted) => {
    const backup = legacy();
    writeFileSync(join(dirname(backup), marker), text);
    expect(registerLegacyBackup({ home, packageDir }).promoted).toBe(adopted);
    expect(journal().status).toBe(adopted ? "known" : "absent");
    expect(existsSync(backup)).toBe(!adopted);
  });

  test("registration refuses incomplete, unrelated and ambiguous legacy packages", () => {
    const backup = legacy();
    rmSync(join(backup, "node_modules"), { recursive: true });
    expect(registerLegacyBackup({ home, packageDir }).promoted).toBe(false);
    writeTree(backup, "2.100.39");
    expect(registerLegacyBackup({ home, packageDir }).promoted).toBe(false);
    writeTree(backup, "2.100.38");
    writeFileSync(join(backup, "package.json"), JSON.stringify({ name: "another-package", version: "2.100.38" }));
    expect(registerLegacyBackup({ home, packageDir }).promoted).toBe(false);
    writeTree(backup, "2.100.38");
    mkdirSync(join(scopeDir, ".ocx-backup-2026-12-28T00-00-00-000Z"));
    expect(registerLegacyBackup({ home, packageDir }).promoted).toBe(false);
    expect(journal().status).toBe("absent");
    expect(versionOf(backup)).toBe("2.100.38");
  });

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
    const result = bootRestoreProbe(packageDir);
    expect(result).toEqual({ action: "restored", from: backup, replaced: expect.stringContaining(join(scopeDir, ".ocx-failed-")) });
    expect(versionOf(result.replaced!)).toBe("2.0.0");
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
    const check = createBackupConfirmation({ installer: () => "npm", home, packageDir, version: () => "5.0.0", pid: 1, runtime: () => ({ port: 1 }),
      identity: async () => ({ pid: 1, version: "5.0.0" }), serviceInstalled: async () => false, updating: () => false, watch: judge(), warn: () => {} });
    writeFileSync(join(scopeDir, ".ocx-recovery.json"), "{}");
    // The newest backup is the predecessor. The unread one is neither adopted nor removed.
    expect(await answer(check, CONFIRMATION_STREAK + 1)).toBe("confirmed");
    expect(journal().value.from.version).toBe("4.0.0");
    expect(versionOf(backup)).toBe("1.0.0");
    // The marker holds the restore command for what is still there.
    expect(existsSync(join(scopeDir, ".ocx-recovery.json"))).toBe(true);
    await waitUntil(() => backupsIn(scopeDir).length === 1);
    expect(backupsIn(scopeDir)).toEqual([basename(dirname(backup))]);
  });

  // A power loss can keep the renames and lose the bytes of a file written just before them.
  test.each([["no", null], ["an empty", ""], ["a zeroed", "\0".repeat(32)]] as const)("a backup with %s record is still restored", (_name, record) => {
    const backup = update("2.0.0");
    if (record === null) rmSync(join(dirname(backup), ".ocx-swap.json"));
    else writeFileSync(join(dirname(backup), ".ocx-swap.json"), record);
    breakTree();
    const result = bootRestoreProbe(packageDir);
    expect(result).toEqual({ action: "restored", from: backup, replaced: expect.stringContaining(join(scopeDir, ".ocx-failed-")) });
    expect(versionOf(result.replaced!)).toBe("2.0.0");
    expect(versionOf(packageDir)).toBe("1.0.0");
  });

  test("a broken package installed by hand after the update is never replaced, with or without a swap record", () => {
    const backup = update("2.0.0"), record = join(dirname(backup), ".ocx-swap.json");
    const byHand = (manifest: object | null) => {
      // File times can lag behind the clock by some milliseconds.
      Bun.sleepSync(50);
      rmSync(packageDir, { recursive: true });
      mkdirSync(packageDir);
      if (manifest) writeFileSync(join(packageDir, "package.json"), JSON.stringify(manifest));
      writeFileSync(join(packageDir, "by-hand"), "kept");
      expect(bootRestoreProbe(packageDir).action).toBe("retained");
      expect(readFileSync(join(packageDir, "by-hand"), "utf8")).toBe("kept");
      expect(versionOf(backup)).toBe("1.0.0");
    };
    // The same version as the update, no version, and an npm install that has not written the manifest yet.
    for (const manifest of [{ name: PKG, version: "2.0.0" }, { name: PKG }, null]) byHand(manifest);
    rmSync(record);
    for (const manifest of [{ name: PKG, version: "9.0.0" }, { name: PKG }, null]) byHand(manifest);
  });

  test("a package that was prepared before the update and moved in later is at least kept", () => {
    const prepared = join(scopeDir, "prepared");
    writeTree(prepared, "2.0.0");
    rmSync(join(prepared, "node_modules"), { recursive: true });
    writeFileSync(join(prepared, "by-hand"), "kept");
    Bun.sleepSync(5);
    update("2.0.0");
    rmSync(packageDir, { recursive: true });
    renameSync(prepared, packageDir);
    const result = bootRestoreProbe(packageDir);
    expect(result.action).toBe("restored");
    expect(versionOf(packageDir)).toBe("1.0.0");
    expect(readFileSync(join(result.replaced!, "by-hand"), "utf8")).toBe("kept");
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

  test("a staged version that cannot run is refused before the live tree moves", () => {
    const logs: string[] = [];
    const result = transactionalNpmUpdate({
      packageDir, stateHome: packageDir + "-home", pkgName: PKG, targetVersion: "2.0.0", tag: "latest", runNpm: stagingNpm("2.0.0"), log: line => logs.push(line), activation: noSwap,
      checkStagedPackage: staged => { expect(versionOf(staged)).toBe("2.0.0"); return "cannot run"; },
    });
    expect(result).toEqual({ ok: false, phase: "verify", error: "cannot run" });
    expect(versionOf(packageDir)).toBe("1.0.0");
    expect(readdirSync(scopeDir)).toEqual(["opencodex"]);
  });

  describe("a proxy started from the new tree", () => {
    const pid = 4242;
    const confirmation = (over: Partial<BackupConfirmationDeps> = {}) => createBackupConfirmation({
      installer: () => "npm", home, packageDir, version: () => "2.0.0", pid,
      runtime: () => ({ port: 10100, hostname: "127.0.0.1" }),
      identity: async () => ({ pid, version: "2.0.0" }), serviceInstalled: async () => false,
      updating: () => false, watch: judge(), warn: () => {}, ...over,
    });
    const settle = async (check: (() => Promise<string>) | null, times = CONFIRMATION_STREAK) => {
      let outcome = "none";
      for (let i = 0; check && i < times; i++) outcome = await check();
      return outcome;
    };

    const activate = (targetVersion = "2.0.0") => {
      const activation = openLauncherActivation({ home, packageDir, currentVersion: versionOf(packageDir), targetVersion, snapshotRequired: false });
      try {
        const result = transactionalNpmUpdate({ packageDir, stateHome: home, pkgName: PKG, targetVersion,
          tag: "latest", runNpm: stagingNpm(targetVersion), activation });
        expect(result.ok).toBe(true);
        activation.probation();
        return result.backup!;
      } finally { activation.release(); }
    };

    test("commits the activation on a confirmed verdict, and never on answers from the port", async () => {
      const backup = activate();
      const marker = join(scopeDir, ".ocx-recovery.json");
      writeFileSync(marker, "{}");
      let started = 0;
      const check = confirmation({ watch: async () => { started += 1; patchJournal({ owner: { pid: process.pid, startId: null, ownerScope: ownerScope() } }); return true; } });
      expect(await settle(check, 40)).toBe("pending");
      expect(started).toBe(1);
      await judge("failed")();
      expect(await settle(check, 3)).toBe("pending");
      expect(journal().value.phase).toBe("probation");
      await judge()();
      expect(await settle(check, 1)).toBe("confirmed");
      expect(journal().value.phase).toBe("committed");
      expect(versionOf(backup)).toBe("1.0.0");
      expect(existsSync(marker)).toBe(true);
      expect(confirmation()).toBeNull();
    });

    test("starts one watch at a time, waits for a running updater, and gives up after a second one", async () => {
      activate();
      let started = 0, updating = true;
      const check = confirmation({ updating: () => updating, watch: async () => { started += 1; return true; } });
      expect(await settle(check, 5)).toBe("pending");
      expect(started).toBe(0);
      updating = false;
      expect(await settle(check, 4)).toBe("pending");
      expect(started).toBe(1);
      expect(await settle(check, 4)).toBe("pending");
      expect(started).toBe(2);
      expect(await settle(check, 1)).toBe("unsettled");
      // One that ended without a verdict leaves its reasons. The next start judges again.
      const ended = confirmation({ watch: async () => { patchJournal({ probation: { lastWatch: { outcome: "inconclusive", at: "first" } } }); return true; } });
      expect(await settle(ended, 2)).toBe("unsettled");
      // They stay until the next controller has the journal, which can take longer than the time between two checks.
      let asked = 0;
      const late = confirmation({ watch: async () => { asked += 1; return true; } });
      expect(await settle(late, 3)).toBe("pending");
      expect(asked).toBe(1);
      await judge()();
      expect(journal().value.phase).toBe("probation");
      patchJournal({ probation: { lastWatch: { outcome: "suspended", at: "second" } } });
      expect(await settle(late, 1)).toBe("unsettled");
      expect(await settle(confirmation(), 2)).toBe("confirmed");
    });

    test("a failed verdict stands for the proxy it judged, and the next proxy is judged again", async () => {
      activate();
      let started = 0;
      const watch = async () => { started += 1; await judge("failed")(); return true; };
      const check = confirmation({ watch });
      expect(await settle(check, 1)).toBe("pending");
      expect(await settle(check, 1)).toBe("unsettled");
      expect(started).toBe(1);
      // A service can start Bun without the launcher, so nobody but the proxy asks for another look.
      const held = { pid: process.pid, startId: null, ownerScope: ownerScope() };
      patchJournal({ owner: held });
      const next = confirmation({ watch: async () => { started += 1; return await judge()(); } });
      expect(await settle(next, 5)).toBe("pending");
      expect(started).toBe(1);
      patchJournal({ owner: undefined });
      expect(await settle(next, 2)).toBe("confirmed");
      expect(started).toBe(2);
    });

    test("a commit that began without a verdict is not judged, and stays open", async () => {
      activate();
      patchJournal({ phase: "installed_pending_verification" });
      let started = 0;
      expect(await settle(confirmation({ watch: async () => { started += 1; return true; } }), 1)).toBe("unsettled");
      expect(started).toBe(0);
      expect(journal().value.phase).toBe("installed_pending_verification");
    });

    test("an attempt that nobody can judge keeps the previous version and says so", async () => {
      const backup = activate(), warnings: string[] = [];
      expect(await settle(confirmation({ watch: async () => false, warn: line => { warnings.push(line); } }), 1)).toBe("unsettled");
      expect(warnings).toEqual([expect.stringContaining(basename(backup))]);
      expect(journal().value.phase).toBe("probation");
      expect(versionOf(backup)).toBe("1.0.0");
    });

    test("a registered legacy predecessor survives health confirmation and cannot replace a terminal journal", async () => {
      const backup = legacy();
      // A journal written in Node must retain the same package identity when verified by Bun.
      const registration = spawnSync("node", ["--input-type=module", "-e", `
        import { registerLegacyBackup } from "./src/update/legacy-promotion.mjs";
        const [home, packageDir] = process.argv.slice(1);
        if (!registerLegacyBackup({ home, packageDir }).promoted) process.exit(1);
      `, home, packageDir], { cwd: repoPath("."), encoding: "utf8" });
      expect(registration.status, registration.stderr).toBe(0);
      const record = journal().value;
      const check = confirmation({ version: () => "2.100.39", identity: async () => ({ pid, version: "2.100.39" }) });
      expect(await settle(check, 2)).toBe("confirmed");
      expect(versionOf(record.from.root)).toBe("2.100.38");
      // The commit removes the emptied folder in the background.
      await waitUntil(() => backupsIn(scopeDir).length === 0);
      writeTree(backup, "2.100.38");
      const committed = journal().value;
      expect(committed.phase).toBe("committed");
      expect(registerLegacyBackup({ home, packageDir }).promoted).toBe(false);
      expect(journal().value).toEqual(committed);
      expect(versionOf(backup)).toBe("2.100.38");
    });

    test.each([
      ["another process answers", { identity: async () => ({ pid: 1, version: "2.0.0" }) }],
      ["another version answers", { identity: async () => ({ pid, version: "1.0.0" }) }],
      ["nothing answers", { identity: async () => { throw new Error("refused"); } }],
      ["this process published no endpoint", { runtime: () => null }],
    ] as [string, Partial<BackupConfirmationDeps>][])("keeps the backup when %s", async (_name, over) => {
      // Without a journal, the answers decide whether an older updater's backup is adopted.
      const backup = legacy();
      expect(await settle(confirmation({ version: () => "2.100.39", ...over }), 6)).toBe("pending");
      expect(journal().status).toBe("absent");
      expect(versionOf(backup)).toBe("2.100.38");
    });

    test("does not judge a package that was replaced under it, nor a backup made after it started", async () => {
      const first = activate();
      const check = confirmation();
      const second = activate("3.0.0");
      expect(await settle(check)).toBe("superseded");
      expect([versionOf(first), versionOf(second)]).toEqual(["1.0.0", "2.0.0"]);
      // A new attempt can install the same version the old process is serving.
      const third = activate();
      expect(await settle(check, 1)).toBe("superseded");
      expect(journal().value.phase).toBe("probation");
      expect([versionOf(first), versionOf(second), versionOf(third)]).toEqual(["1.0.0", "2.0.0", "3.0.0"]);
    });

    test("a busy activation lock delays confirmation and leaves the backup whole", async () => {
      const backup = activate();
      const check = confirmation();
      await judge()();
      const lock = acquireActivationLock({ home });
      try {
        expect(await settle(check)).toBe("pending");
        expect(journal().value.phase).toBe("probation");
        expect(versionOf(backup)).toBe("1.0.0");
      } finally { lock.release(); }
      expect(await settle(check, 1)).toBe("confirmed");
      expect(versionOf(backup)).toBe("1.0.0");
    });

    test("a confirmation that cannot be recorded says so and names the backup", async () => {
      const backup = activate(), warnings: string[] = [];
      expect(closeSwap(join(scopeDir, "missing"), "committed")).toBe(false);
      // Closing twice is settled, not a failure.
      const other = join(scopeDir, "container");
      mkdirSync(other);
      expect([closeSwap(other, "cancelled"), closeSwap(other, "committed")]).toEqual([true, true]);
      expect(readFileSync(join(other, ".ocx-swap-closed"), "utf8")).toBe("cancelled");
      rmSync(join(other, ".ocx-swap-closed"));
      mkdirSync(join(other, ".ocx-swap-closed"));
      expect(closeSwap(other, "committed")).toBe(false);
      const check = confirmation({ warn: line => { warnings.push(line); } });
      // Keep the installed directory identity while corrupting a required dependency.
      const dependency = join(packageDir, "node_modules", "zod", "package.json"), intact = readFileSync(dependency);
      rmSync(dependency);
      expect(await settle(check, 2)).toBe("unsettled");
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(basename(backup));
      expect(warnings[0]).not.toContain(scopeDir);
      expect(versionOf(backup)).toBe("1.0.0");
      expect(journal().value.phase).toBe("installed_pending_verification");
      writeFileSync(dependency, intact);
      // The verdict still stands, so the next proxy only finishes the commit.
      expect(await settle(confirmation({ watch: async () => { throw new Error("nothing left to judge"); } }), 1)).toBe("confirmed");
    });

    test("an install that npm does not own, or one without backups, starts no checks", () => {
      expect(confirmation()).toBeNull();
      activate();
      expect(confirmation({ installer: () => "pnpm" })).toBeNull();
      expect(confirmation({ installer: () => "bun" })).toBeNull();
      expect(confirmation()).not.toBeNull();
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
    copyUpdateRuntime(pkg);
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
