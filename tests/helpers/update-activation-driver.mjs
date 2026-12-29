// Runs the real updater flow of one npm update in a process of its own and ends that process at a chosen step.
import { cpSync, fsyncSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { openLauncherActivation } from "../../src/update/launcher-update-flow.mjs";
import { createNpmStateSnapshot, markStateSnapshotSwapped } from "../../src/update/npm-state-snapshot.mjs";

const { home, packageDir, staged, action, withSnapshot, stopAt } = JSON.parse(process.argv[2]);
let left = action === "rollback" ? Infinity : stopAt;
const point = () => { if (left-- === 0) process.kill(process.pid, "SIGKILL"); };
const around = operation => (...args) => { point(); const result = operation(...args); point(); return result; };
const io = { writeFileSync: around(writeFileSync), fsyncSync: around(fsyncSync), renameSync: around(renameSync) };

const active = openLauncherActivation({ home, packageDir, currentVersion: "1.0.0", targetVersion: "2.0.0", snapshotRequired: withSnapshot, io });
active.beforeSpawn();
const stagedPackage = join(dirname(dirname(packageDir)), "staged");
cpSync(staged, stagedPackage, { recursive: true });
const snapshot = withSnapshot ? createNpmStateSnapshot({ home, packageDir, readerVersion: "1.0.0", attemptId: active.record.attempt }) : undefined;
const beforeActivate = withSnapshot ? markStateSnapshotSwapped : () => {};
const swapped = active.swap({ stagedPackage, snapshot, beforeActivate, mayReplacePackage: () => true, rename: around(renameSync) });
if (!swapped.ok) throw new Error(JSON.stringify(swapped));
if (action === "rollback") {
  active.probation();
  left = stopAt;
  const result = active.rollback(() => true);
  if (!result.ok) throw new Error(JSON.stringify(result));
}
active.release();
console.log("finished");
