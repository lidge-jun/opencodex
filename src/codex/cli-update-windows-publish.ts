import { lstatSync, renameSync } from "node:fs";
import { win32 } from "node:path";
import { WINDOWS_NPM_LAUNCHERS, type WindowsCodexArchiveLayout } from "./cli-update-windows-layout";
import { windowsCodexOwnedPath, type WindowsInstallSnapshot } from "./cli-update-windows-observation";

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
function move(from: string, to: string, identity: string) {
  if (directory(from) !== identity || directory(to) !== null) throw new Error("installation_changed");
  renameSync(from, to);
}
export type DesktopSwapResult = "installed" | "unmodified" | "recovery-required";

/** Called synchronously under the prefix/selection locks after the last process scan.
 * Paths come only from the two fixed package names. npm never receives the real prefix.
 * A failed rename reverses only this call's successful, still identifiable moves.
 * On an indeterminate reversal, leave staging and the lock in place for recovery. */
export function installDesktopPackages(prefix: string, staging: string, layout: WindowsCodexArchiveLayout,
  original: WindowsInstallSnapshot, staged: WindowsInstallSnapshot): DesktopSwapResult {
  const moves: DirectoryMove[] = [];
  const active = win32.join(staging, "payload");
  try {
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
    for (const entry of plan) {
      move(entry.from, entry.to, entry.identity);
      moves.push(entry);
      if (directory(entry.to) !== entry.identity) throw new Error("installation_changed");
    }
    return "installed";
  } catch {
    try {
      for (const item of moves.reverse()) {
        move(item.to, item.from, item.identity);
        if (directory(item.from) !== item.identity) return "recovery-required";
      }
      return "unmodified";
    } catch { return "recovery-required"; }
  }
}
