import { lstatSync, renameSync } from "node:fs";
import { win32 } from "node:path";
import { WINDOWS_NPM_LAUNCHERS, type WindowsCodexArchiveLayout } from "./cli-update-windows-layout";
import { onlyWindowsImageChangeTime, sameWindowsInstall, windowsCodexOwnedPath, type WindowsInstallSnapshot } from "./cli-update-windows-observation";

/** npm retires existing global launchers even with --no-bin-links. It must only see an empty
 * private prefix while Desktop owns the launchers. The three exact npm originals are the
 * installed equivalents of its generated launchers. Do not omit any of the package files. */
export function desktopLayoutFiles(initial: WindowsInstallSnapshot, current: WindowsInstallSnapshot) {
  const entries = current.files.filter(f => windowsCodexOwnedPath(f.relativePath));
  for (const launcher of WINDOWS_NPM_LAUNCHERS) {
    const name = launcher.relativePath;
    const index = entries.findIndex(f => f.relativePath === name);
    if (index < 0 || JSON.stringify(entries[index])
      !== JSON.stringify(initial.files.find(f => f.relativePath === name))) return [];
    const backup = current.files.find(f => f.relativePath === name.replace(/^codex/, "codex.opencodex-real"));
    if (!backup || backup.size !== launcher.size || backup.digest !== launcher.digest) return [];
    entries[index] = { ...backup, relativePath: name };
  }
  return entries;
}

function directory(path: string): string | null {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("installation_changed");
  return String(stat.dev) + ":" + String(stat.ino);
}

function observed(snapshot: WindowsInstallSnapshot, relative: string): string | null {
  const first = snapshot.directories.find(d => d.startsWith(relative + ":"));
  return first ? first.slice(relative.length + 1) : null;
}

interface DirectoryMove { from: string; to: string; identity: string }
function move(from: string, to: string, identity: string, beforeRename?: () => void) {
  if (directory(from) !== identity || directory(to) !== null) throw new Error("installation_changed");
  beforeRename?.();
  renameSync(from, to);
}
export type DesktopSwapResult = { rollback(beforeFirstMove?: () => void): boolean } | "unmodified" | "recovery-required";

/** Only the two package roots moved. A new file, namespace change or other writer
 * in either tree rules out deleting that tree during automatic restoration. */
export function publishedPackagesMatch(staged: WindowsInstallSnapshot, current: WindowsInstallSnapshot,
  nativePath: string, pinned?: (before: string, after: string) => boolean) {
  const packages = (input: WindowsInstallSnapshot): WindowsInstallSnapshot => ({
    files: input.files.filter(f => f.relativePath.startsWith("node_modules/") && windowsCodexOwnedPath(f.relativePath)),
    directories: input.directories.filter(entry => windowsCodexOwnedPath(entry.split(":")[0]!)),
    absent: [],
  });
  const a = packages(staged), b = packages(current);
  if (sameWindowsInstall(a, b)) return true;
  const before = a.files.find(f => f.relativePath === nativePath)?.identity;
  const after = b.files.find(f => f.relativePath === nativePath)?.identity;
  return !!(before && after && pinned && onlyWindowsImageChangeTime(a, b, { before, after }) && pinned(before, after));
}

function undoMoves(moves: readonly DirectoryMove[], begin?: () => void): boolean {
  for (let i = moves.length - 1; i >= 0; i--) {
    const step = moves[i]!;
    move(step.to, step.from, step.identity, i === moves.length - 1 ? begin : undefined);
    if (directory(step.from) !== step.identity) return false;
  }
  return true;
}

/** Called synchronously under the prefix/selection locks after the last process scan.
 * Paths come only from the two fixed package names. npm never receives the real prefix.
 * A failed rename reverses only this call's successful, still identifiable moves.
 * On an indeterminate reversal, leave staging and the lock in place for recovery. */
export function installDesktopPackages(prefix: string, staging: string, layout: WindowsCodexArchiveLayout,
  original: WindowsInstallSnapshot, staged: WindowsInstallSnapshot): DesktopSwapResult {
  const moves: DirectoryMove[] = [];
  const active = win32.join(staging, "payload");
  let attempted = false;
  try {
    const payload = directory(active);
    if (!payload) return "unmodified";
    const packages = ["node_modules/@openai/codex-win32-x64", "node_modules/@openai/codex"];
    if (packages[0] !== layout.backingRoot || packages[1] !== layout.mainRoot) return "unmodified";
    const scope = "node_modules/@openai";
    for (const [root, inventory] of [[active, staged], [prefix, original]] as const) {
      for (const rel of ["node_modules", scope]) {
        const identity = observed(inventory, rel);
        if (!identity || directory(win32.join(root, rel)) !== identity) return "unmodified";
      }
    }
    const plan: DirectoryMove[] = [];
    for (const [i, rel] of packages.entries()) {
      const to = win32.join(prefix, rel), from = win32.join(active, rel), old = observed(original, rel);
      const saved = win32.join(staging, "previous-" + i), identity = observed(staged, rel);
      if (!identity || directory(from) !== identity || directory(to) !== old || directory(saved) !== null) return "unmodified";
      if (old) plan.push({ from: to, to: saved, identity: old });
      plan.push({ from, to, identity });
    }
    // Keep the move ledger alive until the caller finishes validating the new CLI.
    const rollback = (beforeFirstMove?: () => void) => {
      if (attempted) return false;
      try {
        if (directory(active) !== payload) return false;
        for (const [root, inventory] of [[active, staged], [prefix, original]] as const) {
          for (const rel of ["node_modules", scope]) {
            if (directory(win32.join(root, rel)) !== observed(inventory, rel)) return false;
          }
        }
        // Every destination must still contain the exact directory we placed.
        if (!moves.every(step => directory(step.to) === step.identity)) return false;
        if (packages.some(rel => directory(win32.join(active, rel)) !== null)) return false;
        // Reading the namespace can fail transiently. Keep the original image pin
        // and capability until the last source/target checks for the first rename.
        return undoMoves(moves, () => {
          attempted = true;
          beforeFirstMove?.();
        });
      } catch { return false; }
    };
    for (const entry of plan) {
      move(entry.from, entry.to, entry.identity);
      moves.push(entry);
      if (directory(entry.to) !== entry.identity) throw new Error("installation_changed");
    }
    return { rollback };
  } catch {
    try { return undoMoves(moves) ? "unmodified" : "recovery-required"; }
    catch { return "recovery-required"; }
  }
}
