import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { createTempHome, type TempHome } from "../helpers/temp-home";
import { confirmServingActivation, openLauncherActivation, runLauncherUpdateStartup } from "../../src/update/launcher-update-flow.mjs";
import { createNpmStateSnapshot, markStateSnapshotSwapped, npmRollbackFailure, settleActivationSnapshot } from "../../src/update/npm-state-snapshot.mjs";
import { openManagedActivation } from "../../src/update/managed-activation.mjs";
import { createLegacyUpdateSession } from "../../src/update/orchestrated-session.mjs";
import { launcherModules } from "../../src/update/launcher-modules.mjs";
import { copyUpdateRuntime } from "../helpers/update-runtime-tree";
import { transactionalNpmUpdate, verifyInstallTree } from "../../src/update/transactional-install.mjs";

let fixture: TempHome, home: string, packageDir: string, journal: string;
const pkgName = "@bitkyc08/opencodex";
function tree(dir: string, version: string) {
  mkdirSync(join(dir, "bin"), { recursive: true });
  mkdirSync(join(dir, "node_modules/zod"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: pkgName, version }));
  writeFileSync(join(dir, "bin/ocx.mjs"), "x".repeat(2048));
  writeFileSync(join(dir, "node_modules/zod/package.json"), '{"name":"zod"}');
}
beforeEach(() => {
  fixture = createTempHome();
  home = fixture.root;
  journal = join(home, "update/journal.json");
  packageDir = fixture.path("opencodex");
  tree(packageDir, "1.0.0");
});
afterEach(() => fixture.remove());
const read = () => JSON.parse(readFileSync(journal, "utf8"));
const open = (targetVersion = "2.0.0") => openLauncherActivation({ home, packageDir, currentVersion: JSON.parse(readFileSync(join(packageDir,"package.json"),"utf8")).version, targetVersion, snapshotRequired: false });
function install(activation: ReturnType<typeof open>, targetVersion = "2.0.0") {
  return transactionalNpmUpdate({ packageDir, stateHome: home, pkgName, targetVersion, tag: "latest", activation,
    runNpm: (args: string[]) => {
      expect(read().phase).toBe("pre_spawn");
      tree(join(args[args.indexOf("--prefix")+1]!, "lib/node_modules", pkgName), targetVersion);
      return {status: 0};
    } });
}
test("a verified npm commit keeps its predecessor until the following verified commit", () => {
  for (const version of ["2.0.0","3.0.0"]) {
    const active = open(version);
    try {
      expect(() => open(version)).toThrow(/remaining/);
      expect(install(active, version).ok).toBe(true);
      expect(read().phase).toBe("swapped");
      expect(readdirSync(home).filter(name=>name.startsWith(".ocx-lkg-"))).toHaveLength(version==="2.0.0"?1:2);
      active.commit();
      expect(read().phase).toBe("committed");
      expect(readdirSync(home).filter(name=>name.startsWith(".ocx-lkg-"))).toEqual([version==="2.0.0"?".ocx-lkg-1.0.0":".ocx-lkg-2.0.0"]);
    } finally { active.release(); }
  }
});
test("updates that nothing started keep the last version that served, and the first proxy that serves commits", async () => {
  const served = open("2.0.0");
  try { install(served); served.commit(); } finally { served.release(); }
  for (const version of ["3.0.0", "4.0.0"]) {
    const cold = open(version);
    try { install(cold, version); } finally { cold.release(); }
    expect(read().phase).toBe("swapped");
  }
  expect(kept()).toEqual([".ocx-lkg-1.0.0", ".ocx-lkg-2.0.0", ".ocx-lkg-3.0.0"]);
  const { attempt } = read();
  expect(confirmServingActivation({ home, packageDir, version: "3.0.0", attempt })).toBe(false);
  expect(confirmServingActivation({ home, packageDir, version: "4.0.0", attempt })).toBe(true);
  expect(read().phase).toBe("committed");
  // The serving process deletes in the background.
  for (let wait = 0; wait < 200 && kept().length > 1; wait++) await Bun.sleep(10);
  expect(kept()).toEqual([".ocx-lkg-3.0.0"]);
});
test("status moves and removes nothing, also without a journal", () => {
  const backup = join(home, ".ocx-backup-2099-01-01T00-00-00-000Z", "opencodex");
  tree(backup, "0.9.0");
  rmSync(join(packageDir, "bin"), { recursive: true });
  expect(runLauncherUpdateStartup({ home, packageDir, argv: ["node", "ocx", "status"] })).toEqual({ action: "startup" });
  expect(existsSync(backup)).toBe(true);
  expect(start().action).toBe("restored");
  expect(readFileSync(join(packageDir, "package.json"), "utf8")).toContain("0.9.0");
});
describe("a record that another installation left in this home", () => {
  const other = (change: object) => {
    open().release();
    const record = read(), root = join(dirname(home), "ocx-elsewhere-" + record.attempt, "opencodex");
    const value = { ...record, phase: "committed", to: { ...record.to, root, version: "2.0.0", identity: "1:1:1" }, from: { ...record.from, root: join(dirname(root), ".ocx-lkg-1.0.0") }, ...change };
    writeFileSync(journal, JSON.stringify(value));
    return value;
  };
  test("a finished one is archived unchanged and does not block an update", () => {
    const value = other({});
    const active = open();
    try {
      expect(active.record).toMatchObject({ phase: "pre_snapshot", to: { root: packageDir } });
      expect(active.record.previousTrees).toBeUndefined();
      expect(JSON.parse(readFileSync(join(home, "update/attempts", value.attempt, "journal.json"), "utf8"))).toEqual(value);
    } finally { active.release(); }
  });
  test("so is an unfinished one whose package folders are gone", () => {
    other({ phase: "probation" });
    open().release();
    expect(read().to.root).toBe(packageDir);
  });
  test("an unfinished one whose package is still there refuses the update and is kept", () => {
    const value = other({ phase: "probation" });
    try {
      mkdirSync(value.to.root, { recursive: true });
      expect(() => open()).toThrow(/another installation in .* has an unfinished update/);
      expect(read()).toEqual(value);
    } finally { rmSync(dirname(value.to.root), { recursive: true, force: true }); }
  });
  test("another package manager's record in the same folder is no obstacle either", () => {
    other({ manager: "pnpm", to: { root: packageDir, version: "1.0.0", identity: "1:1:1" }, from: { root: packageDir, version: "1.0.0", identity: "1:1:1" } });
    open().release();
    expect(read().manager).toBe("npm");
  });
});
test("status preserves the LKG and a failed probation parks only the rejected version", () => {
  const active = open();
  try {
    expect(install(active).ok).toBe(true);
    runLauncherUpdateStartup({home, packageDir, argv:["node","ocx","status"]});
    expect(read().phase).toBe("swapped");
    active.probation();
    expect(active.rollback(()=>true).ok).toBe(true);
    expect(read().phase).toBe("closed");
    expect(existsSync(join(home,".ocx-failed-"+read().attempt))).toBe(true);
    expect(readdirSync(home).some(name=>name.startsWith(".ocx-backup-"))).toBe(false);
  } finally { active.release(); }
});
const kept = () => readdirSync(home).filter(name => /^\.ocx-(lkg|failed)-/.test(name)).sort();
test("rejected versions do not pile up, and the next commit removes the last one", () => {
  const attempts: string[] = [];
  for (const version of ["2.0.0", "2.0.1"]) {
    const active = open(version);
    try {
      expect(install(active, version).ok).toBe(true);
      active.probation();
      expect(active.rollback(() => true).ok).toBe(true);
      attempts.push(active.record.attempt);
    } finally { active.release(); }
    expect(kept()).toEqual([".ocx-failed-" + attempts.at(-1)]);
  }
  const active = open("3.0.0");
  try {
    expect(install(active, "3.0.0").ok).toBe(true);
    expect(kept()).toHaveLength(2);
    active.commit();
  } finally { active.release(); }
  expect(kept()).toEqual([".ocx-lkg-1.0.0"]);
});
test("a predecessor whose successor never confirmed goes with the next commit", () => {
  const first = open("2.0.0");
  try { install(first, "2.0.0"); first.probation(); } finally { first.release(); }
  const second = open("3.0.0");
  try {
    install(second, "3.0.0");
    expect(kept()).toEqual([".ocx-lkg-1.0.0", ".ocx-lkg-2.0.0"]);
    second.commit();
  } finally { second.release(); }
  expect(kept()).toEqual([".ocx-lkg-2.0.0"]);
});
test("the serving proxy never deletes a version that a later update keeps under the same name", async () => {
  const first = open("2.0.0");
  try { install(first, "2.0.0"); first.commit(); } finally { first.release(); }
  const second = open("3.0.0");
  try { install(second, "3.0.0"); } finally { second.release(); }
  const left = fixture.path(".ocx-removing-123e4567-e89b-42d3-a456-426614174000"), mine = fixture.path(".ocx-removing-notes");
  for (const dir of [left, mine]) mkdirSync(dir);
  expect(confirmServingActivation({ home, packageDir, version: "3.0.0", attempt: read().attempt })).toBe(true);
  // The lock is free now, but the deletion has only begun.
  const reused = join(home, ".ocx-lkg-1.0.0");
  expect(existsSync(reused)).toBe(false);
  tree(reused, "1.0.0");
  const removing = () => readdirSync(home).filter(entry => entry.startsWith(".ocx-removing-"));
  for (let wait = 0; wait < 500 && removing().length > 1; wait++) await Bun.sleep(10);
  // What a proxy that ended early left goes as well.
  expect(removing()).toEqual([".ocx-removing-notes"]);
  expect(readFileSync(join(reused, "bin/ocx.mjs"), "utf8").length).toBeGreaterThan(1000);
  expect(existsSync(join(reused, "node_modules/zod/package.json"))).toBe(true);
});
test("asking for help settles no update", () => {
  const active = open();
  try { install(active); active.probation(); } finally { active.release(); }
  truncateSync(join(packageDir, "bin/ocx.mjs"), 1);
  const before = readFileSync(journal, "utf8");
  for (const command of [["start", "--help"], ["service", "repair", "-h"], ["service", "install", "--help"]]) {
    expect(runLauncherUpdateStartup({ home, packageDir, argv: ["node", "ocx", ...command] })).toEqual({ action: "startup" });
  }
  expect(readFileSync(journal, "utf8")).toBe(before);
  expect(readFileSync(join(packageDir, "package.json"), "utf8")).toContain("2.0.0");
  expect(start().action).toBe("startup");
  expect(readFileSync(join(packageDir, "package.json"), "utf8")).toContain("1.0.0");
});
test("a swap that cannot be recorded leaves no name for the Windows wrapper", () => {
  let moves = 0;
  const active = openLauncherActivation({ home, packageDir, currentVersion: "1.0.0", targetVersion: "2.0.0", snapshotRequired: false,
    io: { writeFileSync(fd: number, data: string | Uint8Array) {
      if (moves === 2) throw Object.assign(new Error("i/o error"), { code: "EIO" });
      writeFileSync(fd, data);
    } } });
  const stagedPackage = fixture.path("staged");
  tree(stagedPackage, "2.0.0");
  try {
    active.beforeSpawn();
    expect(active.swap({ stagedPackage, beforeActivate() {}, mayReplacePackage: () => true, rename(from: string, to: string) { renameSync(from, to); moves++; } }))
      .toMatchObject({ ok: false, phase: "journal" });
    expect(readFileSync(join(packageDir, "package.json"), "utf8")).toContain("2.0.0");
    expect(existsSync(join(home, ".ocx-restore"))).toBe(false);
  } finally { active.release(); }
});
test("starts that never confirm cannot fill the journal", () => {
  const active = open();
  try { install(active); active.probation(); } finally { active.release(); }
  const first = read().startAttempts[0];
  // As close to the size limit as the starts of an earlier build could bring it.
  const entry = { id: "123e4567-e89b-42d3-a456-426614174000", at: 1_700_000_000_000, slot: "new" };
  const record = read(), room = 256 * 1024 - JSON.stringify(record).length - 60;
  record.startAttempts.push(...Array(Math.floor(room / (JSON.stringify(entry).length + 1))).fill(entry));
  writeFileSync(journal, JSON.stringify(record) + "\n", { mode: 0o600 });
  expect(read().startAttempts.length).toBeGreaterThan(2_000);
  for (let round = 0; round < 3; round++) expect(start().action).toBe("startup");
  const kept = read().startAttempts;
  expect(kept).toHaveLength(32);
  expect(kept[0]).toEqual(first);
  expect(kept.filter((item: { id: string }) => item.id !== entry.id)).toHaveLength(4);
  expect(confirmServingActivation({ home, packageDir, version: "2.0.0", attempt: record.attempt })).toBe(true);
});
test("a commit leaves a tree alone that no longer matches the journal", () => {
  const first = open("2.0.0");
  try { install(first, "2.0.0"); first.commit(); } finally { first.release(); }
  const second = open("3.0.0");
  try {
    install(second, "3.0.0");
    renameSync(join(home, ".ocx-lkg-1.0.0"), fixture.path("saved-lkg"));
    tree(join(home, ".ocx-lkg-1.0.0"), "7.0.0");
    second.commit();
  } finally { second.release(); }
  expect(readFileSync(join(home, ".ocx-lkg-1.0.0/package.json"), "utf8")).toContain("7.0.0");
});
test("external package replacement during probation cancels the activation without renaming it", () => {
  const active = open();
  try {
    expect(install(active).ok).toBe(true);
    active.probation();
    renameSync(packageDir, fixture.path("displaced"));
    tree(packageDir,"9.0.0");
    expect(()=>active.commit()).toThrow();
    expect(read().phase).toBe("cancelled");
    expect(readFileSync(join(packageDir,"package.json"),"utf8")).toContain("9.0.0");
  } finally { active.release(); }
});

import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { repoPath } from "../helpers/repo-root";
import { acquireActivationLock, transitionActivationJournal } from "../../src/update/activation-journal.mjs";

const start = () => runLauncherUpdateStartup({ home, packageDir, argv: ["node", "ocx", "start"] });

test("ENOSPC persisting the pre-move transition causes zero package moves", () => {
  let moves = 0;
  const active = openLauncherActivation({ home, packageDir, currentVersion:"1.0.0", targetVersion:"2.0.0",
    io: { renameSync(source: string, dest: string) {
      if (JSON.parse(readFileSync(source,"utf8")).phase === "activating") throw Object.assign(Error("no space"),{code:"ENOSPC"});
      renameSync(source,dest);
    } } });
  try {
    active.beforeSpawn();
    const stagedPackage = fixture.path("staged");
    tree(stagedPackage,"2.0.0");
    expect(active.swap({ stagedPackage, beforeActivate() {}, mayReplacePackage:()=>true, rename() { moves++; } })).toMatchObject({ ok: false, phase: "swap-backup", code: "ENOSPC" });
    expect(moves).toBe(0);
    expect(read().phase).toBe("pre_spawn");
  } finally { active.release(); }
});

test("swapped with the predecessor already restored reconciles without parking the live package", () => {
  const active = open();
  try { install(active); } finally { active.release(); }
  renameSync(packageDir,fixture.path("rejected"));
  renameSync(read().from.root,packageDir);
  expect(start().action).toBe("startup");
  expect(read().phase).toBe("cancelled");
});

test("a newer selector revision prevents a stale launcher transition", () => {
  const active = open();
  const stale = read();
  active.release();
  const lock = acquireActivationLock({home});
  try {
    const options = {home, lock, scopeRoot:home, expectedAttempt:stale.attempt, expectedRevision:stale.revision};
    transitionActivationJournal({...options, patch:{phase:"pre_spawn",rollbackPrepared:0}});
    expect(()=>transitionActivationJournal({...options,patch:{phase:"cancelled"}})).toThrow(/swap mismatch/);
    expect(read()).toMatchObject({revision:1,rollbackPrepared:0,phase:"pre_spawn"});
  } finally { lock.release(); }
});

test("closed or absent journals never select a retained LKG to repair missing Bun", () => {
  const active = open();
  try { install(active); active.commit(); } finally { active.release(); }
  mkdirSync(join(packageDir,"node_modules/bun/bin"), {recursive:true});
  writeFileSync(join(packageDir,"node_modules/bun/bin/bun"), "");
  for(const phase of ["committed","absent"]) {
    if(phase==="absent") renameSync(journal,fixture.path("saved"));
    expect(start().action).not.toBe("restored");
    expect(readFileSync(join(packageDir,"package.json"),"utf8")).toContain("2.0.0");
  }
});

test("foreign and unknown journals have no local startup authority and cannot be overwritten", () => {
  const active = open();
  active.release();
  const original = read();
  mkdirSync(fixture.path("sibling"));
  for(const override of [{schema:2},{kind:"other"},{to:{...original.to,root:fixture.path("sibling")}}]) {
    const bytes = JSON.stringify({...original,...override})+"  \n";
    writeFileSync(journal,bytes);
    expect(start().action).not.toBe("fenced");
    expect(()=>open()).toThrow();
    expect(readFileSync(journal,"utf8")).toBe(bytes);
  }
});

const flowUrl = pathToFileURL(repoPath("src/update/launcher-update-flow.mjs")).href;
const run = (point: string) => {
  const stagedPackage = fixture.path("staged");
  tree(stagedPackage,"2.0.0");
  return spawnSync("node",["--input-type=module","-e",`
    import { openLauncherActivation } from ${JSON.stringify(flowUrl)};
    import { readFileSync,renameSync } from "node:fs";
    const {home,packageDir,stagedPackage,point} = ${JSON.stringify({home,packageDir,stagedPackage,point})};
    const stop = at => { if(at === point) process.kill(process.pid,"SIGKILL"); };
    const active = openLauncherActivation({ home, packageDir, currentVersion:"1.0.0", targetVersion:"2.0.0",
      io:{renameSync(from,to){renameSync(from,to); const r=JSON.parse(readFileSync(to)); stop(r.step ?? r.phase);}} });
    active.beforeSpawn();
    active.swap({stagedPackage, beforeActivate(){stop("marked");}, mayReplacePackage:()=>true,
      rename(a,b){ renameSync(a,b); stop(b===packageDir ? "placed" : "vacant"); }});
    active.probation();
    if(point.startsWith("rollback:")) {
      const fs = await import("node:fs");
      const native=fs.default.renameSync;
      fs.default.renameSync = (a,b)=>{native(a,b); if(b.includes(".ocx-failed-"))stop("rollback:park"); if(b===packageDir)stop("rollback:restore");};
      (await import("node:module")).syncBuiltinESMExports();
      active.rollback(()=>true);
    } else if(["restore-state","before-park","parked","restored"].includes(point)) active.rollback(()=>true);
    else active.commit();
  `],{timeout:10000,encoding:"utf8"});
};

test.skipIf(process.platform==="win32").each([
  "pre_snapshot","pre_spawn","activating","marked","vacant","placed","swapped","probation",
  "installed_pending_verification","verified_committed","committed","restore-state","before-park","parked",
  "rollback:park","rollback:restore","restored",
])("a Node updater killed at %s leaves records that recover one install",point=>{
  const result = run(point);
  expect(result.signal, result.stderr).toBe("SIGKILL");
  const journalBefore = read(), mark = join(home, ".ocx-restore");
  // The Windows wrapper has only this file. It names the previous version whenever no package is live.
  if (!existsSync(packageDir)) {
    const named = readFileSync(mark, "utf8");
    expect(named).toBe(basename(journalBefore.from.root) + "\r\n");
    expect(readFileSync(join(home, named.trim(), "package.json"), "utf8")).toContain("1.0.0");
  } else if (point === "committed") expect(existsSync(mark)).toBe(false);
  const startup=start();
  expect(existsSync(mark)).toBe(false);
  expect(startup.action,JSON.stringify(startup)).not.toBe("fenced");
  expect(existsSync(join(packageDir,"package.json"))).toBe(true);
  const version = JSON.parse(readFileSync(join(packageDir,"package.json"),"utf8")).version;
  const old = ["pre_snapshot","pre_spawn","activating","marked","vacant","restore-state","before-park","parked","rollback:park","rollback:restore","restored"].includes(point);
  expect(version, JSON.stringify(journalBefore)).toBe(old?"1.0.0":"2.0.0");
  if(!old) expect(existsSync(join(read().from.root,"package.json"))).toBe(true);
  expect(readdirSync(home).some(name=>name.startsWith(".ocx-backup-"))).toBe(false);
},15000);

const snapshotUrl = pathToFileURL(repoPath("src/update/npm-state-snapshot.mjs")).href;
/** The credentials copied for an update that never moved a package must not outlive the next start. */
test.skipIf(process.platform === "win32").each([
  ["taken", "gone", "cancelled"], ["activating", "gone", "cancelled"], ["marked", "cancelled", "cancelled"],
  ["vacant", "rolled_back", "closed"], ["placed", "pending", "probation"],
])("an updater killed at %s leaves its state snapshot %s", (point, outcome, phase) => {
  const stagedPackage = fixture.path("staged");
  tree(stagedPackage, "2.0.0");
  writeFileSync(join(home, "config.json"), "{}", { mode: 0o600 });
  const killed = spawnSync("node", ["--input-type=module", "-e", `
    import { openLauncherActivation } from ${JSON.stringify(flowUrl)};
    import { createNpmStateSnapshot, markStateSnapshotSwapped } from ${JSON.stringify(snapshotUrl)};
    import { readFileSync, renameSync } from "node:fs";
    const { home, packageDir, stagedPackage, point } = ${JSON.stringify({ home, packageDir, stagedPackage, point })};
    const stop = at => { if (at === point) process.kill(process.pid, "SIGKILL"); };
    const active = openLauncherActivation({ home, packageDir, currentVersion: "1.0.0", targetVersion: "2.0.0", snapshotRequired: true,
      io: { renameSync(from, to) { renameSync(from, to); if (to.endsWith("journal.json")) stop(JSON.parse(readFileSync(to)).phase); } } });
    active.beforeSpawn();
    const snapshot = createNpmStateSnapshot({ home, roots: {}, packageDir, readerVersion: "1.0.0", attemptId: active.record.attempt });
    stop("taken");
    active.swap({ stagedPackage, snapshot, beforeActivate(value) { markStateSnapshotSwapped(value); stop("marked"); }, mayReplacePackage: () => true,
      rename(a, b) { renameSync(a, b); stop(b === packageDir ? "placed" : "vacant"); } });
  `], { timeout: 20_000, encoding: "utf8" });
  expect(killed.signal, killed.stderr).toBe("SIGKILL");
  const snapshot = read().snapshot;
  expect(existsSync(join(snapshot, "files/opencodex-home/config.json"))).toBe(true);
  expect(start().action).toBe("startup");
  expect(read().phase).toBe(phase);
  if (outcome === "gone") expect(existsSync(snapshot)).toBe(false);
  else expect(JSON.parse(readFileSync(join(snapshot, "update-snapshot-complete.json"), "utf8")).activationOutcome).toBe(outcome);
}, 30_000);

describe.skipIf(process.platform === "win32")("a rollback of an attempt that has a state snapshot", () => {
  const swapped = (options: { beforePrevious?: (folder: string, version: string, installed: string) => string | null } = {}) => {
    const active = openLauncherActivation({ home, packageDir, currentVersion: "1.0.0", targetVersion: "2.0.0", snapshotRequired: true, ...options });
    active.beforeSpawn();
    const stagedPackage = fixture.path("staged");
    tree(stagedPackage, "2.0.0");
    const snapshot = createNpmStateSnapshot({ home, roots: {}, packageDir, readerVersion: "1.0.0", attemptId: active.record.attempt });
    expect(active.swap({ stagedPackage, snapshot, beforeActivate: markStateSnapshotSwapped, mayReplacePackage: () => true }).ok).toBe(true);
    return { active, snapshot };
  };
  const version = () => JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).version;

  test("moves no package when the state cannot be restored, and the next start tries both again", () => {
    const { active, snapshot } = swapped();
    const manifest = join(snapshot.path, "update-snapshot-manifest.json"), intact = readFileSync(manifest, "utf8");
    try {
      active.probation();
      writeFileSync(manifest, "damaged");
      expect(active.rollback(() => true)).toMatchObject({ ok: false, phase: "state-restore" });
    } finally { active.release(); }
    expect(version()).toBe("2.0.0");
    expect(existsSync(read().from.root)).toBe(true);
    expect(JSON.parse(readFileSync(join(snapshot.path, "update-snapshot-fence.json"), "utf8")).state).toBe("failed");
    expect(childStart()).toEqual({ action: "fenced", reason: "state-restore-pending" });
    expect(start()).toEqual({ action: "fenced", reason: "state-restore-unreadable" });
    writeFileSync(manifest, intact);
    expect(runLauncherUpdateStartup({ home, packageDir, roots: { "codex-home": undefined, "user-home": undefined }, argv: ["node", "ocx", "start"], warn() {} }).action).toBe("startup");
    expect(version()).toBe("1.0.0");
    expect(read().phase).toBe("closed");
  });

  test("logins that the previous version cannot read keep it out before anything changes, and it returns once they are finished", () => {
    writeFileSync(join(home, "config.json"), '{"from":"old"}');
    const asked: string[][] = [];
    let kept: string | null = "recovery_required";
    const { active } = swapped({ beforePrevious: (...args) => { asked.push(args); return kept; } }), previous = active.record.from.root;
    try {
      active.probation();
      writeFileSync(join(home, "config.json"), '{"from":"new"}');
      expect(active.rollback(() => true)).toEqual({ ok: false, phase: "credentials", error: "recovery_required" });
      expect([version(), read().phase, readFileSync(join(home, "config.json"), "utf8")]).toEqual(["2.0.0", "probation", '{"from":"new"}']);
      // The updater starts the version that stays.
      active.allowStart();
      expect([read().phase, childStart()]).toEqual(["probation", { action: "startup" }]);
      kept = null;
      expect(active.rollback(() => true).ok).toBe(true);
    } finally { active.release(); }
    expect(asked).toEqual([[previous, "1.0.0", "2.0.0"], [previous, "1.0.0", "2.0.0"]]);
    expect([version(), read().phase]).toEqual(["1.0.0", "closed"]);
  });

  test("the previous version never returns to state that the new one wrote after a failed rollback", async () => {
    writeFileSync(join(home, "config.json"), '{"from":"old"}');
    const { active, snapshot } = swapped(), kept = active.record.from.root;
    const fs = (await import("node:fs")).default;
    const { syncBuiltinESMExports } = await import("node:module");
    const native = fs.renameSync;
    try {
      active.probation();
      fs.renameSync = ((from: string, to: string) => {
        if (from === packageDir) throw Object.assign(new Error("locked"), { code: "EXDEV" });
        native(from, to);
      }) as typeof fs.renameSync;
      syncBuiltinESMExports();
      expect(active.rollback(() => true)).toMatchObject({ ok: false, phase: "swap" });
      active.allowStart();
    } finally { fs.renameSync = native; syncBuiltinESMExports(); active.release(); }
    writeFileSync(join(home, "config.json"), '{"from":"new"}');
    expect(start().action).toBe("startup");
    expect(version()).toBe("2.0.0");
    expect(readFileSync(join(home, "config.json"), "utf8")).toBe('{"from":"new"}');
    expect(existsSync(kept)).toBe(true);
    expect(JSON.parse(readFileSync(join(snapshot.path, "update-snapshot-complete.json"), "utf8")).activationOutcome).toBe("recovery_required");
  });

  test.each([["ended with the new version in place", "recovery_required", "2.0.0"], ["put the previous version back", "closed", "1.0.0"]])(
    "the bookkeeping of the snapshot does not keep a version from starting after a rollback that %s", async (_name, phase, live) => {
    const { active, snapshot } = swapped();
    const fs = (await import("node:fs")).default;
    const { syncBuiltinESMExports } = await import("node:module");
    const native = fs.renameSync, marker = join(snapshot.path, "update-snapshot-complete.json");
    const outcome = () => JSON.parse(readFileSync(marker, "utf8")).activationOutcome;
    let failed = 0;
    try {
      active.probation();
      fs.renameSync = ((from: string, to: string) => {
        if (from === packageDir && phase !== "closed") throw Object.assign(new Error("locked"), { code: "EXDEV" });
        if (to === marker && read().phase === phase) { failed++; throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); }
        native(from, to);
      }) as typeof fs.renameSync;
      syncBuiltinESMExports();
      expect(active.rollback(() => true)).toMatchObject({ ok: phase === "closed" });
      active.allowStart();
      expect(failed).toBeGreaterThan(0);
      expect(childStart()).toEqual({ action: "startup" });
      active.release();
      // An update would replace the record, and nothing could settle the snapshot any more.
      expect(() => openLauncherActivation({ home, packageDir, currentVersion: live, targetVersion: "3.0.0", snapshotRequired: false })).toThrow("disk full");
      expect(start().action).toBe("startup");
    } finally { fs.renameSync = native; syncBuiltinESMExports(); active.release(); }
    expect([version(), read().phase, outcome()]).toEqual([live, phase, "pending"]);
    expect(start().action).toBe("startup");
    expect(outcome()).toBe(phase === "closed" ? "rolled_back" : phase);
  });

  test.each(["the same", "another npm", "a Bun"])("an update of %s installation settles the snapshot of the attempt before it, or does not begin", async who => {
    const { active, snapshot } = swapped();
    active.release();
    const other = fixture.path("elsewhere/node_modules/opencodex"), session = createLegacyUpdateSession({ home });
    if (who !== "the same") {
      tree(other, "2.0.0");
      writeFileSync(journal, JSON.stringify({ ...read(), phase: "cancelled" }));
      expect(session.start().ok).toBe(true);
      expect((await session.enterMutation()).ok).toBe(true);
    }
    const fs = (await import("node:fs")).default;
    const { syncBuiltinESMExports } = await import("node:module");
    const native = fs.renameSync, marker = join(snapshot.path, "update-snapshot-complete.json");
    const update = () => who === "a Bun"
      ? openManagedActivation({ home, packageDir: other, manager: "bun", currentVersion: "2.0.0", targetVersion: "3.0.0" })
      : openLauncherActivation({ home, packageDir: who === "the same" ? packageDir : other, currentVersion: "2.0.0", targetVersion: "3.0.0", snapshotRequired: false });
    try {
      fs.renameSync = ((from: string, to: string) => {
        if (to === marker) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
        native(from, to);
      }) as typeof fs.renameSync;
      syncBuiltinESMExports();
      expect(update).toThrow("disk full");
      expect(read()).toMatchObject({ attempt: active.record.attempt, phase: "cancelled" });
    } finally { fs.renameSync = native; syncBuiltinESMExports(); }
    update().release();
    if (who !== "the same") session.finish({ phase: "failed" });
    expect(JSON.parse(readFileSync(marker, "utf8")).activationOutcome).toBe("cancelled");
  });

  test("a start finishes an interrupted commit, also when its bookkeeping fails", async () => {
    const { active, snapshot } = swapped();
    active.probation();
    active.release();
    writeFileSync(journal, JSON.stringify({ ...read(), phase: "verified_committed" }));
    const fs = (await import("node:fs")).default;
    const { syncBuiltinESMExports } = await import("node:module");
    const native = fs.renameSync, marker = join(snapshot.path, "update-snapshot-complete.json");
    try {
      fs.renameSync = ((from: string, to: string) => {
        if (to === marker) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
        native(from, to);
      }) as typeof fs.renameSync;
      syncBuiltinESMExports();
      expect(start().action).toBe("startup");
      expect(read().phase).toBe("committed");
    } finally { fs.renameSync = native; syncBuiltinESMExports(); }
    expect(start().action).toBe("startup");
    expect(JSON.parse(readFileSync(marker, "utf8")).activationOutcome).toBe("committed");
  });

  test("a package that vanished after the swap comes back only after its state did", () => {
    const { active, snapshot } = swapped();
    active.release();
    rmSync(packageDir, { recursive: true });
    const seen: boolean[] = [];
    const go = (ok: boolean) => runLauncherUpdateStartup({ home, packageDir, argv: ["node", "ocx", "start"], warn() {},
      inspectRestore: () => ({ state: "not-started" }), restore: () => { seen.push(existsSync(packageDir)); return { ok, error: "no" }; } }).action;
    expect(go(false)).toBe("fenced");
    expect(existsSync(packageDir)).toBe(false);
    expect(go(true)).toBe("startup");
    expect(seen).toEqual([false, false]);
    expect(version()).toBe("1.0.0");
    expect(existsSync(snapshot.path)).toBe(true);
  });
});

test.each(["swapped", "probation"])("a serving proxy commits an attempt in %s, whoever recorded the start", phase => {
  const active = open();
  let attempt: string;
  try {
    install(active);
    attempt = active.record.attempt;
    // The selector of U-07b makes this change with the journal's own function.
    if (phase === "probation") active.probation();
  } finally { active.release(); }
  expect(read()).toMatchObject({ phase, startAttempts: phase === "probation" ? [{ slot: "new" }] : [] });
  expect(confirmServingActivation({ home, packageDir, version: "2.0.0", attempt })).toBe(true);
  expect(read().phase).toBe("committed");
});

describe.skipIf(process.platform === "win32")("ordinary directory layouts", () => {
  const cycle = (roots: { home: string; packageDir: string }) => {
    const active = openLauncherActivation({ ...roots, currentVersion: "1.0.0", targetVersion: "2.0.0", snapshotRequired: true });
    try {
      const { record } = active;
      expect(record.snapshot).toBe(join(realpathSync.native(roots.home), "backups", "update-" + record.attempt));
      active.beforeSpawn();
      const stagedPackage = join(roots.packageDir, "../staged");
      tree(stagedPackage, "2.0.0");
      const snapshot = createNpmStateSnapshot({ home: roots.home, roots: {}, packageDir: roots.packageDir, readerVersion: "1.0.0", attemptId: record.attempt });
      expect(active.swap({ stagedPackage, snapshot, beforeActivate: markStateSnapshotSwapped, mayReplacePackage: () => true }).ok).toBe(true);
      active.probation();
    } finally { active.release(); }
    expect(runLauncherUpdateStartup({ ...roots, argv: ["node", "ocx", "start"] }).action).toBe("startup");
    expect(confirmServingActivation({ ...roots, version: "2.0.0", attempt: read().attempt })).toBe(true);
    expect(read().phase).toBe("committed");
  };

  test("a commit without its own snapshot had no permission over the home, and leaves the snapshots there", () => {
    const attempt = "rollback-0001";
    const rejected = createNpmStateSnapshot({ home, roots: {}, packageDir, readerVersion: "1.0.0", attemptId: attempt });
    settleActivationSnapshot({ home, attempt, outcome: "rolled_back" });
    const active = open();
    try {
      install(active);
      expect(existsSync(rejected.path)).toBe(true);
    } finally { active.release(); }
    expect(confirmServingActivation({ home, packageDir, version: "2.0.0", attempt: read().attempt })).toBe(true);
    expect(existsSync(rejected.path)).toBe(true);
  });

  test.each([["closed", "rolled_back"], ["cancelled", "cancelled"], ["recovery_required", "recovery_required"]])("a kill between a final %s record and its snapshot is made good by the next start", (phase, outcome) => {
    const active = openLauncherActivation({ home, packageDir, currentVersion: "1.0.0", targetVersion: "2.0.0", snapshotRequired: true });
    const { attempt, snapshot: path } = active.record;
    createNpmStateSnapshot({ home, roots: {}, packageDir, readerVersion: "1.0.0", attemptId: attempt });
    active.release();
    const marker = join(path!, "update-snapshot-complete.json"), settled = () => JSON.parse(readFileSync(marker, "utf8")).activationOutcome;
    expect(settled()).toBe("pending");
    writeFileSync(journal, JSON.stringify({ ...read(), phase, to: { ...read().to, identity: "1:1" } }));
    expect(start().action).toBe("startup");
    expect(settled()).toBe(outcome);
    // Later starts write nothing, and a snapshot that the user deleted is no reason to refuse.
    const written = statSync(marker).ino;
    expect(start().action).toBe("startup");
    expect(statSync(marker).ino).toBe(written);
    rmSync(path!, { recursive: true });
    expect(start().action).toBe("startup");
    open().release();
  });

  test("a group-writable npm prefix and home still update", () => {
    const scope = fixture.path("prefix");
    mkdirSync(scope);
    renameSync(packageDir, join(scope, "opencodex"));
    for (const path of [scope, join(scope, "opencodex"), home]) chmodSync(path, 0o775);
    cycle({ home, packageDir: join(scope, "opencodex") });
  });

  test("a symlinked OpenCodex home uses its real path for the whole attempt", () => {
    const real = fixture.path("real-home");
    mkdirSync(real, { mode: 0o700 });
    symlinkSync(real, fixture.path("linked-home"));
    journal = join(real, "update/journal.json");
    cycle({ home: fixture.path("linked-home"), packageDir });
  });

  test("a linked state file is refused at admission, while the proxy still runs", () => {
    writeFileSync(fixture.path("dotfiles.json"), "{}");
    symlinkSync(fixture.path("dotfiles.json"), join(home, "config.json"));
    const admit = (snapshotRequired: boolean) => openLauncherActivation({ home, packageDir, currentVersion: "1.0.0", targetVersion: "2.0.0", snapshotRequired });
    expect(() => admit(true)).toThrow(/not a regular file/);
    expect(existsSync(journal)).toBe(false);
    // An update that may not touch user state takes no snapshot and needs no such check.
    admit(false).release();
  });

  test("a world-writable prefix and a linked update directory are refused before any change", () => {
    chmodSync(home, 0o777);
    expect(() => open()).toThrow(/writable/);
    chmodSync(home, 0o755);
    mkdirSync(fixture.path("elsewhere"), { mode: 0o700 });
    symlinkSync(fixture.path("elsewhere"), join(home, "update"));
    expect(() => open()).toThrow(/symbolic link/);
    expect(readdirSync(fixture.path("elsewhere"))).toEqual([]);
    expect(readFileSync(join(packageDir, "package.json"), "utf8")).toContain("1.0.0");
  });
});

describe("a swap that cannot finish", () => {
  const swap = (rename: (from: string, to: string) => void, beforeActivate = () => {}) => {
    const active = open();
    active.beforeSpawn();
    const stagedPackage = fixture.path("staged");
    tree(stagedPackage, "2.0.0");
    return { active, stagedPackage, result: active.swap({ stagedPackage, beforeActivate, mayReplacePackage: () => true, rename, sleep() {} }) };
  };
  const version = () => JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).version;

  test("a new package that cannot be placed leaves the previous one in the live path", () => {
    let markedWhileLive = false;
    const { active, result } = swap((from, to) => {
      if (to === packageDir) throw Object.assign(new Error("locked"), { code: "EACCES" });
      renameSync(from, to);
    }, () => { markedWhileLive = existsSync(packageDir); });
    try {
      // Slow and durable work comes first, so that the live path is vacant for as short as possible.
      expect(markedWhileLive).toBe(true);
      expect(result).toMatchObject({ ok: false, phase: "swap-live", rolledBack: true, code: "EACCES" });
      expect(version()).toBe("1.0.0");
      active.abort();
      expect(read().phase).toBe("cancelled");
    } finally { active.release(); }
    expect(start().action).toBe("startup");
  });

  test("when neither the new nor the previous package goes in at first, the new one is tried again", () => {
    const { active, result } = swap((from, to) => {
      if (to === packageDir) throw Object.assign(new Error("i/o error"), { code: "EIO" });
      renameSync(from, to);
      // The kept copy is no longer the package that was parked, so it may not go back.
      utimesSync(to, 4_000_000_000, 4_000_000_000);
    });
    try {
      expect(result).toMatchObject({ ok: true, phase: "done" });
      expect(version()).toBe("2.0.0");
      expect(read().phase).toBe("swapped");
      expect(existsSync(join(home, ".ocx-recovery.json"))).toBe(false);
    } finally { active.release(); }
    expect(start().action).toBe("startup");
    expect(read().phase).toBe("probation");
  });

  test("nothing is synced to disk while the live path is vacant", async () => {
    const { closeSync, fsyncSync, openSync } = await import("node:fs");
    const seen: boolean[] = [];
    const active = openLauncherActivation({ home, packageDir, currentVersion: "1.0.0", targetVersion: "2.0.0", snapshotRequired: false,
      io: { openSync, closeSync, renameSync, fsyncSync(fd: number) { seen.push(existsSync(packageDir)); fsyncSync(fd); } } });
    try {
      active.beforeSpawn();
      const stagedPackage = fixture.path("staged");
      tree(stagedPackage, "2.0.0");
      expect(active.swap({ stagedPackage, beforeActivate() {}, mayReplacePackage: () => true }).ok).toBe(true);
    } finally { active.release(); }
    expect(seen.length).toBeGreaterThan(3);
    expect(seen).not.toContain(false);
  });

  test("a version installed between the renames stays", () => {
    const { active, result } = swap((from, to) => {
      renameSync(from, to);
      if (from === packageDir) tree(packageDir, "9.0.0");
    });
    active.release();
    expect(result).toMatchObject({ ok: false, phase: "external-install" });
    expect(version()).toBe("9.0.0");
    expect(read().phase).toBe("cancelled");
  });

  test("a full disk after the swap keeps both packages, and the next start continues", () => {
    let full = false;
    const active = openLauncherActivation({ home, packageDir, currentVersion: "1.0.0", targetVersion: "2.0.0", snapshotRequired: false,
      io: { renameSync(from: string, to: string) { if (full) throw Object.assign(new Error("no space"), { code: "ENOSPC" }); renameSync(from, to); } } });
    try {
      active.beforeSpawn();
      const stagedPackage = fixture.path("staged");
      tree(stagedPackage, "2.0.0");
      const result = active.swap({ stagedPackage, beforeActivate() {}, mayReplacePackage: () => true,
        rename(from: string, to: string) { renameSync(from, to); full = to === packageDir; } });
      expect(result).toMatchObject({ ok: false, phase: "journal", code: "ENOSPC" });
      expect(version()).toBe("2.0.0");
      expect(existsSync(join(active.record.from.root, "package.json"))).toBe(true);
    } finally { active.release(); }
    expect(start().action).toBe("startup");
    expect(read().phase).toBe("probation");
  });

  test("a full disk before the installer starts reports an untouched package", () => {
    let full = false;
    const active = openLauncherActivation({ home, packageDir, currentVersion: "1.0.0", targetVersion: "2.0.0", snapshotRequired: false,
      io: { renameSync(from: string, to: string) { if (full) throw Object.assign(new Error("no space"), { code: "ENOSPC" }); renameSync(from, to); } } });
    full = true;
    try {
      const result = transactionalNpmUpdate({ packageDir, stateHome: home, pkgName, targetVersion: "2.0.0", tag: "latest", activation: active,
        runNpm: () => { throw new Error("npm must not run"); } });
      expect(result).toMatchObject({ ok: false, phase: "stage", code: "ENOSPC" });
      expect(active.abort()).toMatchObject({ code: "ENOSPC" });
      expect(version()).toBe("1.0.0");
    } finally { active.release(); }
    expect(start().action).toBe("startup");
    expect(read().phase).toBe("cancelled");
  });
});

describe("records that a start has to settle", () => {
  const stopAt = (phase: string) => {
    expect(run(phase).signal).toBe("SIGKILL");
    expect(read().phase).toBe(phase);
  };
  test.skipIf(process.platform === "win32")("a version installed by hand after verified_committed cancels the attempt", () => {
    stopAt("verified_committed");
    renameSync(packageDir, fixture.path("displaced"));
    tree(packageDir, "9.0.0");
    expect(start().action).toBe("startup");
    expect(read().phase).toBe("cancelled");
    expect(readFileSync(join(packageDir, "package.json"), "utf8")).toContain("9.0.0");
  });
  test.skipIf(process.platform === "win32")("a package damaged after verified_committed goes back to the previous version", () => {
    stopAt("verified_committed");
    writeFileSync(join(packageDir, "bin/ocx.mjs"), "");
    expect(start().action).toBe("startup");
    expect(read().phase).toBe("closed");
    expect(readFileSync(join(packageDir, "package.json"), "utf8")).toContain("1.0.0");
  });
  test.each(["cancelled", "probation", "activating"])("a %s record whose previous version is not one of ours does not fence a start", phase => {
    open().release();
    const { from, to, ...rest } = read();
    const bytes = JSON.stringify({ ...rest, phase, to: { ...to, version: "2.0.0", identity: "1:1" }, from: { ...from, root: fixture.path("arbitrary") } });
    writeFileSync(journal, bytes);
    expect(start().action).not.toBe("fenced");
    expect(() => open()).toThrow(/do not belong to this installation/);
    expect(readFileSync(journal, "utf8")).toBe(bytes);
  });
  test("an update record without its previous version is malformed and does not fence a start", () => {
    const active = open();
    active.release();
    const { from: _dropped, ...rest } = read();
    const bytes = JSON.stringify(rest);
    writeFileSync(journal, bytes);
    expect(start().action).not.toBe("fenced");
    expect(() => open()).toThrow(/malformed/);
    expect(readFileSync(journal, "utf8")).toBe(bytes);
  });
  describe("an interrupted restore belongs to the home, whatever the record says", () => {
    const settle = (restored: string[], ok = true) => runLauncherUpdateStartup({ home, packageDir, argv: ["node", "ocx", "start"],
      findInterrupted: () => "backups/update-x", inspectRestore: () => ({ state: "interrupted" }),
      restore: ({ snapshot }: { snapshot: string }) => { restored.push(snapshot); return { ok }; } });
    const cases: [string, (record: ReturnType<typeof read>) => object][] = [
      ["another folder", record => ({ ...record, to: { ...record.to, root: fixture.path("sibling") } })],
      ["another scope", record => ({ ...record, to: { ...record.to, root: join(dirname(home), "elsewhere", "opencodex") },
        from: { ...record.from, root: join(dirname(home), "elsewhere", ".ocx-lkg-1.0.0") } })],
      ["another package manager", record => ({ ...record, manager: "pnpm" })],
      ["a finished update", record => ({ ...record, phase: "cancelled" })],
    ];
    test.each(cases)("a record for %s", (_name, change) => {
      open().release();
      mkdirSync(join(home, "backups"), { recursive: true, mode: 0o700 });
      const bytes = JSON.stringify(change(read()));
      writeFileSync(journal, bytes);
      const restored: string[] = [];
      expect(settle(restored, false)).toEqual({ action: "fenced", reason: "state-restore-failed" });
      expect(settle(restored)).toEqual({ action: "startup" });
      expect(restored).toEqual(["backups/update-x", "backups/update-x"]);
      expect(readFileSync(journal, "utf8")).toBe(bytes);
    });
  });
  describe("commands other than start and an interrupted restore", () => {
    const go = (command: string[], options: { ok?: boolean; updater?: string } = {}) => {
      const restored: string[] = [];
      let pending = true;
      const result = runLauncherUpdateStartup({ home, packageDir, argv: ["node", "ocx", ...command], warn() {},
        updaterIsRunning: () => options.updater ?? "free",
        findInterrupted: () => pending ? "backups/update-x" : null, inspectRestore: () => ({ state: "interrupted" }),
        restore: ({ snapshot }: { snapshot: string }) => { restored.push(snapshot); pending = options.ok === false; return { ok: !pending }; } });
      return { result, restored };
    };
    beforeEach(() => mkdirSync(join(home, "backups"), { mode: 0o700 }));
    const using = [["account", "list"], ["sync"], ["update"], ["config", "get", "port"], ["service", "restart"], ["doctor"]];
    test.each(using)("%s %s finishes the restore first, or does not run", (...command) => {
      expect(go(command, { ok: false }).result).toEqual({ action: "fenced", reason: "state-restore-failed" });
      expect(go(command, { updater: "update" })).toEqual({ result: { action: "fenced", reason: "state-restore-pending" }, restored: [] });
      const done = go(command);
      expect(done.restored).toEqual(["backups/update-x"]);
      expect(done.result.action).not.toBe("fenced");
      expect(existsSync(journal)).toBe(false);
    });
    test.skipIf(process.platform === "win32")("a home that other accounts can change does not start on half-restored files", () => {
      const start = (findInterrupted: () => string | null, options = {}) => runLauncherUpdateStartup({ home, packageDir, argv: ["node", "ocx", "start"], warn() {}, findInterrupted, ...options });
      const updating = { updaterIsRunning: () => "update", recoveryOwner: () => true };
      for (const mode of [0o755, 0o777]) {
        chmodSync(home, mode);
        expect(start(() => "backups/update-x", updating)).toEqual({ action: "fenced", reason: "state-restore-pending" });
        expect(start(() => { throw new Error("snapshot fence is missing"); }, updating)).toEqual({ action: "fenced", reason: "state-restore-unreadable" });
        expect(start(() => null, updating)).toEqual({ action: "startup" });
        expect(start(() => null, { ...updating, recoveryOwner: () => false })).toEqual({ action: "fenced", reason: "update-in-flight" });
      }
      expect(start(() => "backups/update-x")).toEqual({ action: "fenced", reason: "state-restore-pending" });
      expect(start(() => { throw new Error("snapshot fence is missing"); })).toEqual({ action: "fenced", reason: "state-restore-unreadable" });
      expect(start(() => null).action).not.toBe("fenced");
    });
    test.each([[["status"]], [["service", "status"]]])("%j finishes the restore as well, and still answers when that is not possible", command => {
      expect(go(command).restored).toEqual(["backups/update-x"]);
      expect(go(command, { ok: false }).result).toEqual({ action: "startup" });
      expect(go(command, { updater: "update" })).toEqual({ result: { action: "startup" }, restored: [] });
    });
    test("stop finishes the restore first, and may always stop the proxy", () => {
      expect(go(["stop"], { ok: false }).result).toEqual({ action: "startup" });
      expect(go(["stop"]).restored).toEqual(["backups/update-x"]);
      for (const running of [false, true]) {
        if (running) writeFileSync(join(home, "ocx.pid"), "1");
        expect(go(["stop"], { updater: "update" })).toEqual({ result: { action: "startup" }, restored: [] });
      }
    });
    test("service stop counts as a stop", () => {
      writeFileSync(join(home, "ocx.pid"), "1");
      expect(go(["service", "stop"])).toEqual({ result: { action: "startup" }, restored: [] });
      expect(go(["service", "restart"]).result.action).toBe("fenced");
    });
    test("while a proxy runs, stop is allowed and everything else waits", () => {
      writeFileSync(join(home, "ocx.pid"), "1");
      expect(go(["stop"])).toEqual({ result: { action: "startup" }, restored: [] });
      expect(go(["account", "list"])).toEqual({ result: { action: "fenced", reason: "state-restore-pending" }, restored: [] });
    });
    test("damaged snapshot records stop other commands, but never a stop", () => {
      const go = (command: string) => runLauncherUpdateStartup({ home, packageDir, argv: ["node", "ocx", command], warn() {},
        findInterrupted: () => { throw new Error("snapshot fence is missing"); } }).action;
      expect(go("stop")).toBe("startup");
      expect(go("account")).toBe("fenced");
    });
    test.each([[[]], [["--help"]], [["--version"]], [["help"]], [["start", "--help"]], [["start", "--port", "1", "-h"]], [["service", "repair", "--help"]],
      [["service", "help"]], [["update", "--help"]], [["claude", "--help"]]])("%s always runs", command => {
      expect(go(command, { ok: false })).toEqual({ result: { action: "startup" }, restored: [] });
    });
    test.each([[["codex", "--help"]], [["claude", "--", "--help"]], [["internal", "claude-shim-launch", "--help"]]])("%s is not our help", command => {
      expect(go(command, { ok: false }).result.action).toBe("fenced");
    });
  });
  test("a version installed by hand stays, and the interrupted restore still finishes", () => {
    const active = open();
    try { install(active); active.probation(); } finally { active.release(); }
    renameSync(packageDir, fixture.path("displaced"));
    tree(packageDir, "9.0.0");
    mkdirSync(join(home, "backups"), { mode: 0o700 });
    const { attempt } = read();
    writeFileSync(journal, JSON.stringify({ ...read(), phase: "rolling_back", snapshotPolicy: "required", snapshot: join(home, "backups", "update-" + attempt) }));
    let restores = 0;
    const result = runLauncherUpdateStartup({ home, packageDir, argv: ["node", "ocx", "start"], warn() {},
      findInterrupted: () => "backups/update-" + attempt, inspectRestore: () => ({ state: "interrupted" }), restore: () => { restores++; return { ok: true }; } });
    expect(restores).toBe(1);
    expect(read().phase).toBe("cancelled");
    expect(result.action).toBe("startup");
    expect(readFileSync(join(packageDir, "package.json"), "utf8")).toContain("9.0.0");
  });
  test("an oversized record or a folder in its place does not fence a start, and still refuses an update", () => {
    mkdirSync(join(home, "update"), { mode: 0o700 });
    const bytes = "x".repeat(256 * 1024 + 1);
    writeFileSync(journal, bytes);
    expect(start().action).not.toBe("fenced");
    expect(() => open()).toThrow(/malformed/);
    expect(readFileSync(journal, "utf8")).toBe(bytes);
    renameSync(journal, fixture.path("oversized"));
    mkdirSync(journal);
    expect(start().action).not.toBe("fenced");
    expect(() => open()).toThrow(/malformed/);
  });
  test.each(["{broken", JSON.stringify({ schema: 2, kind: "update" })])("an unreadable record %s does not hide an interrupted restore", bytes => {
    mkdirSync(join(home, "update"), { mode: 0o700 });
    mkdirSync(join(home, "backups"), { mode: 0o700 });
    writeFileSync(journal, bytes);
    const restores: string[] = [];
    const go = (ok: boolean) => runLauncherUpdateStartup({ home, packageDir, argv: ["node", "ocx", "start"],
      findInterrupted: () => "backups/update-x", inspectRestore: () => ({ state: "interrupted" }),
      restore: ({ snapshot }: { snapshot: string }) => { restores.push(snapshot); return { ok }; } });
    expect(go(false)).toEqual({ action: "fenced", reason: "state-restore-failed" });
    expect(go(true).action).not.toBe("fenced");
    expect(restores).toEqual(["backups/update-x", "backups/update-x"]);
    expect(readFileSync(journal, "utf8")).toBe(bytes);
  });
});

test.each(["parked", "restored"])("a full disk while a rollback records %s never leaves the live path empty, and the next start finishes", step => {
  let full = false;
  const active = openLauncherActivation({ home, packageDir, currentVersion: "1.0.0", targetVersion: "2.0.0", snapshotRequired: false,
    io: { renameSync(from: string, to: string) {
      if (to === journal && JSON.parse(readFileSync(from, "utf8")).step === step) full = true;
      if (full) throw Object.assign(new Error("no space"), { code: "ENOSPC" });
      renameSync(from, to);
    } } });
  try {
    install(active);
    active.probation();
    const { from } = active.record;
    expect(active.rollback(() => true).ok).toBe(false);
    expect(full).toBe(true);
    // A complete version is in place, and the other one is kept.
    const live = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")).version;
    expect(live).toBe(step === "parked" ? "2.0.0" : "1.0.0");
    expect(existsSync(step === "parked" ? from.root : join(home, ".ocx-failed-" + read().attempt))).toBe(true);
  } finally { active.release(); }
  expect(start().action).toBe("startup");
  expect(read().phase).toBe("closed");
  expect(readFileSync(join(packageDir, "package.json"), "utf8")).toContain("1.0.0");
  expect(existsSync(join(home, ".ocx-failed-" + read().attempt))).toBe(true);
});
test("a rollback that cannot place the previous version keeps the new one in the live path", async () => {
  const active = open();
  const fs = (await import("node:fs")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const native = fs.renameSync;
  try {
    install(active);
    active.probation();
    const lkg = active.record.from.root;
    fs.renameSync = ((from: string, to: string) => {
      if (from === lkg) throw Object.assign(new Error("locked"), { code: "EXDEV" });
      native(from, to);
    }) as typeof fs.renameSync;
    syncBuiltinESMExports();
    expect(active.rollback(() => true)).toMatchObject({ ok: false, phase: "swap" });
    expect(readFileSync(join(packageDir, "package.json"), "utf8")).toContain("2.0.0");
    expect(existsSync(join(lkg, "package.json"))).toBe(true);
    fs.renameSync = native;
    syncBuiltinESMExports();
    active.release();
    expect(start().action).toBe("startup");
    expect(readFileSync(join(packageDir, "package.json"), "utf8")).toContain("1.0.0");
    expect(read().phase).toBe("closed");
  } finally { fs.renameSync = native; syncBuiltinESMExports(); active.release(); }
});

/** How the updater starts the proxy again while it still holds its own locks. */
const childStart = () => runLauncherUpdateStartup({ home, packageDir, argv: ["node", "ocx", "start"], updaterIsRunning: () => "update", recoveryOwner: () => true, warn() {} });

describe("a rollback that may not or cannot happen", () => {
  const version = (dir: string) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
  /** Roll back while renames for which "blocked" is true fail. */
  const rollback = async (blocked: (from: string, to: string) => boolean, authorize = () => true, before: (kept: string) => void = () => {}, after: (active: ReturnType<typeof open>) => void = () => {}) => {
    const active = open();
    const fs = (await import("node:fs")).default;
    const { syncBuiltinESMExports } = await import("node:module");
    const native = fs.renameSync;
    try {
      install(active);
      active.probation();
      const { from } = active.record;
      before(from.root);
      fs.renameSync = ((source: string, dest: string) => {
        if (blocked(source, dest)) throw Object.assign(new Error("locked"), { code: "EXDEV" });
        native(source, dest);
      }) as typeof fs.renameSync;
      syncBuiltinESMExports();
      const result = active.rollback(authorize);
      after(active);
      return { result, kept: from.root };
    } finally { fs.renameSync = native; syncBuiltinESMExports(); active.release(); }
  };
  test.each([
    ["the package may not be replaced", "authorize", () => false, () => false, () => {}],
    ["the kept version is damaged", "backup", () => false, () => true, (kept: string) => rmSync(join(kept, "bin/ocx.mjs"))],
    ["the new version is locked", "swap", (from: string) => from === packageDir, () => true, () => {}],
  ] as [string, string, (from: string, to: string) => boolean, () => boolean, (kept: string) => void][])("keeps both packages when %s", async (_name, phase, blocked, authorize, before) => {
    const { result, kept } = await rollback(blocked, authorize, before);
    expect(result).toMatchObject({ ok: false, phase });
    expect([version(packageDir), version(kept)]).toEqual(["2.0.0", "1.0.0"]);
    expect(existsSync(join(home, ".ocx-recovery.json"))).toBe(false);
    // The launcher starts the installed version again. A state that was restored before the move suits it as well.
    expect(npmRollbackFailure(result)).toMatchObject({ restart: true });
  });
  test("puts a package back when the journal breaks right after the new version was moved away", async () => {
    let broken = false;
    const { result, kept } = await rollback(() => {
      if (!broken && !existsSync(packageDir)) {
        broken = true;
        rmSync(journal);
        mkdirSync(journal);
      }
      return false;
    });
    expect(broken).toBe(true);
    expect(result).toMatchObject({ ok: false, phase: "swap" });
    expect([version(packageDir), version(kept)]).toEqual(["2.0.0", "1.0.0"]);
  });
  test.each([
    ["the new version is locked", (from: string) => from === packageDir, () => {}],
    ["only the previous version is locked", (from: string) => from.includes(".ocx-lkg-"), () => {}],
    ["the folder to put back cannot be named", () => false, (kept: string) => mkdirSync(join(dirname(kept), ".ocx-restore"))],
  ] as [string, (from: string) => boolean, (kept: string) => void][])("the updater may start the kept version when %s, but nothing starts during the rollback", async (_name, blocked, before) => {
    const { result, kept } = await rollback(blocked, undefined, before, active => {
      const settled = read();
      for (const step of ["restore-state", "before-park", "parked", "package-kept"]) {
        writeFileSync(journal, JSON.stringify({ ...settled, step }));
        expect(childStart(), step).toEqual({ action: "fenced", reason: "state-restore-pending" });
      }
      writeFileSync(journal, JSON.stringify(settled));
      // Another installation with the same home would write into the state that is being put back.
      const other = fixture.path("elsewhere/opencodex");
      tree(other, "2.0.0");
      const startOther = () => runLauncherUpdateStartup({ home, packageDir: other, argv: ["node", "ocx", "start"], updaterIsRunning: () => "update", recoveryOwner: () => true, warn() {} });
      expect(startOther()).toEqual({ action: "fenced", reason: "state-restore-pending" });
      active.allowStart();
      expect(childStart()).toEqual({ action: "startup" });
      expect(startOther()).toEqual({ action: "startup" });
    });
    expect(result).toMatchObject({ ok: false, phase: "swap" });
    expect(npmRollbackFailure(result)).toMatchObject({ restart: true });
    // The new version may have written user state since then, so no later start puts the previous one back.
    const settled = read();
    expect(settled.phase).toBe("recovery_required");
    expect(start().action).toBe("startup");
    expect(read()).toEqual(settled);
    expect([version(packageDir), version(kept)]).toEqual(["2.0.0", "1.0.0"]);
    // The next update takes over the kept version.
    const next = openLauncherActivation({ home, packageDir, currentVersion: "2.0.0", targetVersion: "3.0.0", snapshotRequired: false });
    expect(next.record.previousTrees).toEqual([expect.objectContaining({ root: kept, version: "1.0.0" })]);
    next.release();
  });
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a record that cannot be read does not count as no rollback", async () => {
    await rollback(from => from === packageDir, undefined, undefined, () => {
      chmodSync(journal, 0);
      try { expect(childStart()).toEqual({ action: "fenced", reason: "journal-inspection-failed" }); } finally { chmodSync(journal, 0o600); }
    });
  });
  test("the updater starts no damaged version, and an unfinished rollback stays open", async () => {
    await rollback(from => from === packageDir, undefined, undefined, active => {
      truncateSync(join(packageDir, "bin/ocx.mjs"), 1);
      expect(() => active.allowStart()).toThrow("may not start");
      expect(read()).toMatchObject({ phase: "rolling_back", step: "package-kept" });
      expect(childStart()).toEqual({ action: "fenced", reason: "state-restore-pending" });
    });
  });
  test("the updater closes a rollback that got the previous version in after all", async () => {
    let failed = false;
    await rollback((_from, to) => to === packageDir && !failed && (failed = true), undefined, () => truncateSync(join(packageDir, "bin/ocx.mjs"), 1), active => {
      expect(version(packageDir)).toBe("1.0.0");
      active.allowStart();
      expect(read().phase).toBe("closed");
      expect(childStart()).toEqual({ action: "startup" });
    });
  });
  test("a copy of the same version that was written over the new one by hand stays", async () => {
    const manifest = join(packageDir, "package.json");
    let before = 0;
    await expect(rollback(() => false, undefined, () => {
      before = statSync(packageDir).mtimeMs;
      writeFileSync(manifest, readFileSync(manifest));
      const later = new Date(Date.now() + 5_000);
      utimesSync(manifest, later, later);
    })).rejects.toThrow("changed during the update");
    // Writing into existing files leaves the time of the folder as it was.
    expect(statSync(packageDir).mtimeMs).toBe(before);
    expect(version(packageDir)).toBe("2.0.0");
    expect(read()).toMatchObject({ phase: "cancelled", reason: "external-install-detected" });
  });
  test("never puts the damaged version back that it rolls back from", async () => {
    const damage = () => truncateSync(join(packageDir, "bin/ocx.mjs"), 1);
    let failed = false;
    const once = await rollback((_from, to) => to === packageDir && !failed && (failed = true), undefined, damage);
    expect(once.result).toMatchObject({ ok: false, phase: "swap" });
    expect(version(packageDir)).toBe("1.0.0");
    expect(start().action).toBe("startup");
    expect(read().phase).toBe("closed");
  });
  test("leaves the live path empty rather than damaged, and names the complete version", async () => {
    const { result, kept } = await rollback((from, to) => to === packageDir && from.includes(".ocx-lkg-"), undefined,
      () => truncateSync(join(packageDir, "bin/ocx.mjs"), 1));
    expect(result).toMatchObject({ ok: false, phase: "double-fault" });
    expect(existsSync(packageDir)).toBe(false);
    expect(JSON.parse(readFileSync(join(home, ".ocx-recovery.json"), "utf8")).backup).toBe(kept);
    expect(readFileSync(join(home, ".ocx-restore"), "utf8")).toBe(basename(kept) + "\r\n");
  });
  test("records the way back when neither package goes into the live path", async () => {
    const { result, kept } = await rollback((_from, to) => to === packageDir);
    expect(result).toMatchObject({ ok: false, phase: "double-fault" });
    expect(existsSync(packageDir)).toBe(false);
    expect(version(kept)).toBe("1.0.0");
    expect(JSON.parse(readFileSync(join(home, ".ocx-recovery.json"), "utf8"))).toMatchObject({ live: packageDir });
    expect(start().action).toBe("startup");
    expect(version(packageDir)).toBe("1.0.0");
  });
  test("says so even when that record cannot be written", async () => {
    mkdirSync(join(home, ".ocx-recovery.json"));
    expect((await rollback((_from, to) => to === packageDir)).result.phase).toBe("double-fault");
  });
});

test("a full disk while the version to put back is being named moves no package", () => {
  let full = false;
  const active = openLauncherActivation({ home, packageDir, currentVersion: "1.0.0", targetVersion: "2.0.0", snapshotRequired: false,
    io: { writeFileSync(fd: number, data: string | Uint8Array) {
      if (full && String(data).endsWith("\r\n")) throw Object.assign(new Error("no space"), { code: "ENOSPC" });
      writeFileSync(fd, data);
    } } });
  const stagedPackage = fixture.path("staged");
  tree(stagedPackage, "2.0.0");
  const swap = () => active.swap({ stagedPackage, beforeActivate() {}, mayReplacePackage: () => true });
  try {
    active.beforeSpawn();
    full = true;
    expect(swap()).toMatchObject({ ok: false, phase: "swap-backup", code: "ENOSPC" });
    expect(readFileSync(join(packageDir, "package.json"), "utf8")).toContain("1.0.0");
    full = false;
    expect(swap().ok).toBe(true);
    active.probation();
    full = true;
    expect(active.rollback(() => true)).toMatchObject({ ok: false, phase: "swap" });
    expect(readFileSync(join(packageDir, "package.json"), "utf8")).toContain("2.0.0");
    expect(existsSync(join(home, ".ocx-restore"))).toBe(false);
  } finally { active.release(); }
});

describe("the files that the launcher needs to start", () => {
  test("every import statement counts, also a second one on its line, but no comment", () => {
    const dir = fixture.path("one-line");
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(join(dir, "bin/ocx.mjs"), 'import a from "./a.mjs"; import { b } from "./b.mjs"; import "./c.mjs";\n'
      + 'export { d } from "./d.mjs";\n// see import x from "./comment.mjs";\nconst text = \'from "./string.mjs"\';\n');
    writeFileSync(join(dir, "bin/a.mjs"), "export default 1;\n");
    expect(launcherModules(dir).missing.sort()).toEqual(["b", "c", "d"].map(name => join("bin", name + ".mjs")));
  });
  test("an example in a comment, template or regular expression names no file, and hides none after it", () => {
    const dir = fixture.path("examples");
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(join(dir, "bin/ocx.mjs"), ["/*", 'import "./block.mjs";', "*/", "const help = `", 'import "./template.mjs";', "`;",
      "const quote = /[\"'`/]/g, half = 4 / 2; // it's", 'import "./real.mjs";', "/* one */ ", 'export * from "./last.mjs";',
      "const note = 'text; import \"./quoted.mjs\";'; const more = \"} import './quoted2.mjs';\";", '  import "./indented.mjs";', '/* note */ import "./noted.mjs";', 'const one = 1; import "./after.mjs"; export { one }; import "./braces.mjs";',
      'import{one}from"./compact.mjs";', 'import*as all from "./star.mjs";export*from"./star2.mjs";', 'const importer = { from: "./property.mjs" };', ""].join("\n"));
    expect(launcherModules(dir).missing.sort()).toEqual(["after", "braces", "compact", "indented", "last", "noted", "real", "star", "star2"].map(name => join("bin", name + ".mjs")));
  });
  test("the found imports are those that a parser finds", () => {
    const parser = new Bun.Transpiler({ loader: "js" });
    for (const file of launcherModules(repoPath(".")).files.filter(path => path.endsWith(".mjs"))) {
      const alone = fixture.path("alone");
      rmSync(alone, { recursive: true, force: true });
      mkdirSync(join(alone, "bin"), { recursive: true });
      cpSync(file, join(alone, "bin/ocx.mjs"));
      const parsed = parser.scanImports(readFileSync(file, "utf8").replace(/^#!.*/, "")).filter(entry => entry.kind === "import-statement" && entry.path.startsWith("."))
        .map(entry => relative(alone, join(alone, "bin", entry.path)));
      expect(launcherModules(alone).missing.sort(), file).toEqual([...new Set(parsed)].sort());
    }
  });
  test("a disk error while flushing them refuses the swap before any rename", async () => {
    const { closeSync, fstatSync, fsyncSync, openSync } = await import("node:fs");
    const stagedPackage = fixture.path("staged");
    tree(stagedPackage, "2.0.0");
    const { ino } = statSync(join(stagedPackage, "bin/ocx.mjs"));
    const active = openLauncherActivation({ home, packageDir, currentVersion: "1.0.0", targetVersion: "2.0.0", snapshotRequired: false,
      io: { openSync, closeSync, renameSync, fsyncSync(fd: number) {
        if (fstatSync(fd).ino === ino) throw Object.assign(new Error("i/o error"), { code: "EIO" });
        fsyncSync(fd);
      } } });
    let renames = 0;
    try {
      active.beforeSpawn();
      expect(active.swap({ stagedPackage, beforeActivate() {}, mayReplacePackage: () => true, rename() { renames++; } }))
        .toMatchObject({ ok: false, phase: "swap-backup", code: "EIO" });
      expect(renames).toBe(0);
      active.abort();
      expect(read().phase).toBe("cancelled");
      expect(readFileSync(join(packageDir, "package.json"), "utf8")).toContain("1.0.0");
    } finally { active.release(); }
  });
  const checkout = () => { const dir = fixture.path("checkout"); copyUpdateRuntime(dir); return dir; };
  test("this launcher's own files are found completely", () => {
    const { files, missing } = launcherModules(repoPath("."));
    expect(missing).toEqual([]);
    for (const path of ["bin/ocx.mjs", "src/update/launcher-update-flow.mjs", "src/update/lkg.mjs", "src/lib/process-holder.mjs"]) {
      expect(files).toContain(repoPath(path));
    }
    // Node resolves the same set: a copy with only these files starts.
    const bare = fixture.path("bare");
    for (const file of files) { const to = join(bare, relative(repoPath("."), file)); mkdirSync(dirname(to), { recursive: true }); cpSync(file, to); }
    const loaded = spawnSync("node", ["--input-type=module", "-e", "await import(process.argv[1])", pathToFileURL(join(bare, "src/update/launcher-update-flow.mjs")).href], { encoding: "utf8" });
    expect(loaded.status, loaded.stderr).toBe(0);
  });
  test.each(["removed", "emptied"])("a package with one of them %s never becomes the live one", how => {
    const damaged = checkout(), file = join(damaged, "src/update/launcher-update-flow.mjs");
    writeFileSync(join(damaged, "package.json"), JSON.stringify({ name: pkgName, version: "2.0.0" }));
    expect(verifyInstallTree(damaged, "2.0.0")).toEqual({ ok: true, failures: [] });
    if (how === "removed") rmSync(file); else writeFileSync(file, "");
    expect(verifyInstallTree(damaged, "2.0.0").failures.join()).toContain(join("src", "update", "launcher-update-flow.mjs"));
    const active = open();
    try {
      const result = transactionalNpmUpdate({ packageDir, stateHome: home, pkgName, targetVersion: "2.0.0", tag: "latest", activation: active,
        runNpm: (args: string[]) => { cpSync(damaged, join(args[args.indexOf("--prefix") + 1]!, "lib/node_modules", pkgName), { recursive: true }); return { status: 0 }; } });
      expect(result).toMatchObject({ ok: false, phase: "verify" });
      active.abort();
    } finally { active.release(); }
    expect(readFileSync(join(packageDir, "package.json"), "utf8")).toContain("1.0.0");
  }, 20_000);
});
