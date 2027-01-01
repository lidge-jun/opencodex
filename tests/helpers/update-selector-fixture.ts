// An npm-style installation, its preserved previous version and an OpenCodex home in a temporary folder.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, truncateSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ownerScope, selfStartIdentity } from "../../src/lib/process-holder.mjs";
import { observedInstallIdentity } from "../../src/update/lkg.mjs";
import { repoPath } from "./repo-root";

export type Journal = Record<string, any>;

/** A package folder that passes verifyInstallTree. The Bun binary is a sparse file. */
export function writeTree(root: string, version: string): void {
  for (const folder of ["bin", "src/cli", "node_modules/bun/bin", "node_modules/zod"]) mkdirSync(join(root, folder), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@bitkyc08/opencodex", version, dependencies: { bun: "1", zod: "1" } }));
  writeFileSync(join(root, "bin", "ocx.mjs"), "// launcher\n".repeat(200));
  writeFileSync(join(root, "src", "cli", "index.ts"), "export {};\n");
  writeFileSync(join(root, "node_modules", "bun", "package.json"), "{}");
  writeFileSync(join(root, "node_modules", "zod", "package.json"), "{}");
  writeFileSync(join(root, "node_modules", "bun", "bin", "bun.exe"), "");
  truncateSync(join(root, "node_modules", "bun", "bin", "bun.exe"), 11 * 1024 * 1024);
}

/** Node itself. A version manager can put a launcher on the PATH that sets itself up anew in every fixture home. */
export function realNode(): string | null {
  const found = Bun.which("node");
  return found && (spawnSync(found, ["-p", "process.execPath"], { encoding: "utf8" }).stdout.trim() || null);
}

/** What the updater records, by its own function. */
export const folderIdentity = (path: string): string => observedInstallIdentity(path).identity!;

/** A PID whose process has ended. */
export function deadPid(): number {
  const child = spawnSync(process.execPath, ["--version"], { stdio: "ignore" });
  if (!child.pid) throw new Error("fixture child did not start");
  return child.pid;
}

export const deadOwner = () => ({ pid: deadPid(), startId: selfStartIdentity() ?? null, epoch: 1 });
export const liveOwner = () => ({ pid: process.pid, startId: selfStartIdentity() ?? null, epoch: 1 });

export type Slot = "new" | "old" | "vacant";

export function createSelectorFixture() {
  // As activationHome does it: the temporary folder of a Windows runner has a short name in its path.
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-selector-")));
  const home = join(base, "home");
  const update = join(home, "update");
  const scope = join(base, "prefix", "node_modules", "@bitkyc08");
  const live = join(scope, "opencodex");
  const previous = join(scope, ".ocx-lkg-1.0.0");
  const attempt = randomUUID();
  const failed = join(scope, ".ocx-failed-" + attempt);
  const journalPath = join(update, "journal.json");
  mkdirSync(update, { recursive: true, mode: 0o700 });
  // Nothing listens on port 1. The default port could belong to a proxy of whoever runs the tests.
  writeFileSync(join(home, "config.json"), JSON.stringify({ port: 1 }));
  writeTree(live, "2.0.0");
  writeTree(previous, "1.0.0");
  const to = { version: "2.0.0", root: live, identity: folderIdentity(live) };
  const from = { version: "1.0.0", root: previous, identity: folderIdentity(previous) };
  const readJournal = (): Journal => JSON.parse(readFileSync(journalPath, "utf8"));
  return {
    base, home, update, scope, live, previous, attempt, failed, journalPath, to, from, readJournal,
    /** Put the slot into the state that a kill at some point of an update leaves behind. */
    slot(kind: Slot): void {
      if (kind === "new") return;
      rmSync(live, { recursive: true });
      if (kind === "old") renameSync(previous, live);
    },
    writeJournal(fields: Journal = {}): string {
      const snapshotPolicy = fields.snapshot === undefined ? "not-required" : "required";
      const text = JSON.stringify({ schema: 1, kind: "update", manager: "npm", attempt, revision: 3, phase: "activating", from, to, snapshotPolicy, startAttempts: [],
        // Only a rollback that the selector or its hook took over names an owner. An update of the launcher has the lock.
        ...(fields.rollbackPrepared === undefined ? {} : { owner: deadOwner() }), ...fields }) + "\n";
      writeFileSync(journalPath, text, { mode: 0o600 });
      return text;
    },
    /** The U-06 records of a snapshot whose restore got this far. */
    writeSnapshot(state: "not-started" | "in-progress" | "failed" | "restored"): string {
      const folder = join(home, "backups", "update-" + attempt);
      mkdirSync(folder, { recursive: true });
      const done = state === "restored" || state === "not-started";
      writeFileSync(join(folder, "update-snapshot-fence.json"), JSON.stringify({ schema: 1, attemptId: attempt, state: done ? "complete" : state }));
      if (state === "restored") writeFileSync(join(folder, "update-snapshot-receipt.json"), JSON.stringify({ schema: 1, attemptId: attempt, state: "complete" }));
      return folder;
    },
    /** The lock of a process that died, and the claim of another one that died while it took that lock over. */
    writeDeadLock(): void {
      const holder = () => ({ pid: deadPid(), startId: selfStartIdentity() ?? null, ownerScope: ownerScope(), token: randomUUID(), acquiredAt: 1 });
      const lock = { schema: 1, kind: "update", home, ...holder(), expiresAt: 2 };
      writeFileSync(join(update, "journal.lock"), JSON.stringify(lock));
      mkdirSync(join(update, "journal.lock.takeover." + lock.token));
      writeFileSync(join(update, "journal.lock.takeover." + lock.token, "claim.json"), JSON.stringify(holder()));
    },
    /** The copy that a service starts. */
    installSelector(): string {
      const path = join(update, "selector.mjs");
      copyFileSync(repoPath("src/update/selector.mjs"), path);
      return path;
    },
    version(root = live): string | null {
      return existsSync(join(root, "package.json")) ? JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version : null;
    },
    cleanup(): void { rmSync(base, { recursive: true, force: true }); },
  };
}
export type SelectorFixture = ReturnType<typeof createSelectorFixture>;
