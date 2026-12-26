import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { SubprocessDeadlineScheduler } from "./bounded-subprocess";

export interface RemovalIdentity { readonly lexical: string; readonly canonical: string | undefined }
export interface IdentifiedWork { readonly identity: RemovalIdentity }

function canonicalRemovalPath(path: string): string | undefined {
  const missing: string[] = [];
  let current = resolve(path);
  while (true) {
    try { return resolve(realpathSync.native(current), ...missing); }
    catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
      const parent = dirname(current);
      if (parent === current) return undefined;
      missing.unshift(basename(current));
      current = parent;
    }
  }
}
export function captureRemovalIdentity(path: string): RemovalIdentity {
  return { lexical: resolve(path), canonical: canonicalRemovalPath(path) };
}
function pathIsAtOrBelow(target: string, root: string): boolean {
  const suffix = relative(root, target);
  return suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
}
export function retainedWorkIsAtOrBelow(entry: IdentifiedWork, root: RemovalIdentity, includeAncestors = false): boolean {
  const target = entry.identity;
  // A failed capture stays conservative even if the alias later becomes readable.
  if (target.canonical === undefined || root.canonical === undefined) return true;
  const current = canonicalRemovalPath(target.lexical);
  if (current === undefined) return true;
  const targets = [target.lexical, target.canonical, current];
  return [root.lexical, root.canonical].some(rootPath => targets.some(targetPath =>
    pathIsAtOrBelow(targetPath, rootPath) || (includeAncestors && pathIsAtOrBelow(rootPath, targetPath))));
}

interface Step extends IdentifiedWork {
  readonly path: string;
  readonly directory: boolean;
  readonly done: Promise<void>;
  readonly children: Set<Promise<void>>;
  started: boolean;
}
const steps = new Set<Step>();
/** How long a killed command may still hold back later steps after its own step was released. */
export const RETAINED_COMMAND_WAIT_MS = 5_000;

/** True while any step is registered; a caller with nothing to order can skip the registration. */
export function aclStepsActive(): boolean {
  return steps.size > 0;
}

/**
 * Whether two captured paths overlap, without touching the filesystem: registration runs on the
 * event loop and must not resolve every waiting path again. An unresolved path overlaps everything.
 */
function capturedAtOrBelow(target: RemovalIdentity, root: RemovalIdentity): boolean {
  if (target.canonical === undefined || root.canonical === undefined) return true;
  const targets = [target.lexical, target.canonical];
  return [root.lexical, root.canonical].some(outer => targets.some(inner => pathIsAtOrBelow(inner, outer)));
}

/** Capture dependencies before registering this step or starting any command. */
export function registerAclStep(path: string, directory: boolean, identity = captureRemovalIdentity(path)) {
  // Dependencies point only to earlier registrations, so they cannot form a cycle.
  // At or below a file means the same file; at or below a folder means everything in it.
  const earlier = [...steps].filter(step => capturedAtOrBelow(step.identity, identity)
    || (step.directory && capturedAtOrBelow(identity, step.identity)));
  let finish!: () => void;
  const step: Step = { path, identity, directory, done: new Promise<void>(resolve => { finish = resolve; }), children: new Set(), started: false };
  steps.add(step);
  return {
    async wait(deadline: number, now: () => number, schedule: SubprocessDeadlineScheduler): Promise<boolean> {
      if (!earlier.length) { step.started = true; return true; }
      const remaining = deadline - now();
      if (remaining <= 0) return false;
      let cancel: (() => void) | undefined;
      try {
        const result = await Promise.race([
          Promise.all(earlier.map(item => item.done)).then(() => true),
          new Promise<false>(resolve => { cancel = schedule(() => resolve(false), remaining); }),
        ]);
        if (!result || now() >= deadline) return false;
        step.started = true;
        return true;
      } finally { cancel?.(); }
    },
    finish() {
      let released = false;
      const release = () => { if (released) return; released = true; steps.delete(step); finish(); };
      if (step.children.size === 0) { release(); return; }
      // A watchdog may release the step before its child actually exits. The wait for that child is
      // bounded: one that never exits must not make every later step in the folder time out.
      const timer = setTimeout(release, RETAINED_COMMAND_WAIT_MS);
      timer.unref?.();
      void Promise.all([...step.children]).then(() => { clearTimeout(timer); release(); });
    },
  };
}

/** Associate command lifetimes with already-started steps at the same spelling. */
export function retainAclChild(path: string, reap: Promise<void>): void {
  for (const step of steps) {
    if (step.started && step.path === path) step.children.add(reap);
  }
}
