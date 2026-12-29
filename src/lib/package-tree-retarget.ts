import {
  packageManifestPathIn,
  readPackageManifestVersionAt,
  sameObservation,
  type PackageTreeObservation,
} from "./package-tree-integrity";

/**
 * The package a service launcher would start right now: its canonical root and the identity of
 * the manifest inside it. Null when the launcher, its target or the manifest cannot be resolved.
 */
export interface LauncherTarget {
  readonly root: string;
  readonly manifest: PackageTreeObservation;
}

export type ResolveLauncherTarget = () => LauncherTarget | null;

export interface PackageTreeRetargetOptions {
  /** How often the launcher is re-resolved. Detection must not depend on inbound requests. */
  pollIntervalMs?: number;
  /** How long one complete target identity must hold before the restart is requested. */
  settleMs?: number;
  now?: () => number;
  /** Test seam; production uses an unref'd timer and returns its cancellation. */
  schedule?: (callback: () => void, delayMs: number) => () => void;
  /** Test seam for the settled target's version; production reads its package manifest. */
  readVersion?: (root: string) => string | undefined;
}

export interface PackageTreeRetargetWatch {
  settledVersion(): string | undefined;
  dispose(): void;
}

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_SETTLE_MS = 5_000;

function sameTarget(left: LauncherTarget, right: LauncherTarget): boolean {
  return left.root === right.root && sameObservation(left.manifest, right.manifest);
}

// Watches a version-manager launcher whose target can move to a different package tree while the
// running tree stays intact.
export function createPackageTreeRetargetWatch(
  runningRoot: string,
  resolveTarget: ResolveLauncherTarget,
  onRetargeted: () => void,
  options: PackageTreeRetargetOptions = {},
): PackageTreeRetargetWatch {
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;
  const now = options.now ?? Date.now;
  const readVersion = options.readVersion ?? (root => readPackageManifestVersionAt(packageManifestPathIn(root)));
  const schedule = options.schedule ?? ((callback, delayMs) => {
    const timer = setTimeout(callback, delayMs);
    timer.unref?.();
    return () => clearTimeout(timer);
  });

  let stopped = false;
  let cancelPoll: (() => void) | null = null;
  let candidate: LauncherTarget | null = null;
  let candidateSince = 0;
  let settled: LauncherTarget | null = null;

  const poll = (): void => {
    cancelPoll = null;
    if (stopped) return;
    const target = resolveTarget();
    if (target === null || target.root === runningRoot) {
      candidate = null;
      settled = null;
    } else if (candidate === null || !sameTarget(candidate, target)) {
      candidate = target;
      candidateSince = now();
      settled = null;
    } else if (now() - candidateSince >= settleMs) {
      settled = target;
      try {
        onRetargeted();
        stopped = true;
        return;
      } catch {
        // Restart admission refused (for example, the service home changed owner). Keep the
        // settled identity and ask again only after another full interval.
        candidateSince = now();
      }
    }
    cancelPoll = schedule(poll, pollIntervalMs);
  };

  cancelPoll = schedule(poll, pollIntervalMs);

  return {
    settledVersion: () => {
      if (settled === null) return undefined;
      const current = resolveTarget();
      if (current === null || !sameTarget(settled, current)) return undefined;
      return readVersion(settled.root);
    },
    dispose: () => {
      stopped = true;
      const cancel = cancelPoll;
      cancelPoll = null;
      cancel?.();
    },
  };
}
