export type InstallTreeVerification = { ok: boolean; failures: string[] };
export function verifyInstallTree(packageDir: string, expectedVersion?: string): InstallTreeVerification;
export function verifyPnpmInstallTree(packageDir: string, expectedVersion?: string, store?: string, globalRoot?: string, lexicalStore?: string): InstallTreeVerification;
/** Classifies which proof is required; never accepts a package. Throws on an unreadable link chain. */
export function pnpmPackageUsesGlobalStoreLinks(packageDir: string): boolean;
export function bootRestoreProbe(
  packageDir: string,
  deps?: {
    rename?: (from: string, to: string) => void;
    mayReturn?: (snapshotDir: string) => boolean;
    /** Asked before anything moves. A returned reason keeps the broken install. */
    beforeRestore?: (backup: string, version: string | undefined, installed: string | undefined) => string | null | undefined;
  },
): { action: "none" | "retained" | "restored" | "failed"; count?: number; from?: string; error?: string; /** Where the broken tree is kept that a restore replaced. */ replaced?: string; /** A backup kept beside a broken tree: this version cannot read its record, or `reason` says why it did not return. */ unreadable?: string; reason?: string };
/** Backup container names next to the package, oldest first. */
export function listUpdateBackups(packageDir: string): string[];
export function installedPackageVersion(packageDir: string): string | undefined;
export type SwapState = { kind: "open"; installed: string; /** The snapshot of the state that the previous version used. */ snapshot?: string } | { kind: "closed" | "legacy" | "unknown" };
export function readSwapState(container: string): SwapState;
/** False when the settlement could not be recorded. */
export function closeSwap(container: string, reason: "committed" | "cancelled"): boolean;
export function recoveryMarkerPath(scopeDir: string): string;
export function writeRecoveryMarker(fault: { packageDir: string; backup: string; error: string; rollbackError: unknown }): string;
export function renameWithRetry(rename: ((from: string, to: string) => void) | undefined, from: string, to: string,
  authorize?: () => boolean, sleep?: (ms: number) => void): void;
export type UpdateFsDeps = {
  rename?: (from: string, to: string) => void;
  mkdir?: (path: string) => void;
  /** Asked before the staged package is placed as the last way out. Only true allows it. Without it, it may be placed. */
  stagedIsCurrent?: () => boolean;
  rm?: (path: string, options: { recursive: true; force: true }) => void;
  now?: () => number;
};
export const UPDATE_OWNER_MARKER: string;
export const STALE_STAGE_MIN_AGE_MS: number;
export function removeOwnedStage(stageRoot: string, deps?: UpdateFsDeps): { removed: boolean; code?: string };
export function sweepUpdateLeftovers(args: {
  packageDir: string;
  pkgName: string;
  log?: (line: string) => void;
  deps?: UpdateFsDeps;
}): {
  inUse: Array<{ path: string; code: string }>;
  recent: string[];
  notOwned: string[];
};
export function launcherUsableAfterNpmUpdate(tx: { ok: boolean; phase: string; rolledBack?: boolean } | null | undefined): boolean;
export type NpmInstallResult = {
  status: number | null;
  error?: { code?: string; message?: string };
  signal?: string | null;
  processTreeExited?: boolean;
};
type NpmUpdateOptions = {
  packageDir: string;
  pkgName: string;
  targetVersion?: string;
  tag: string;
  runNpm: (args: string[]) => NpmInstallResult;
  /** npm cache root the pre-flight resolved and checked; pinned with `--cache` for staging. */
  cachePath?: string;
  /** The OpenCodex home whose recorded formats the staged package has to read. */
  stateHome: string;
  /** The admitted attempt of the activation journal, which owns the swap (openLauncherActivation in launcher-update-flow.mjs). */
  activation: {
    beforeSpawn: () => void;
    swap: (options: Pick<NpmUpdateOptions, "beforeActivate"> & {
      stagedPackage: string; snapshot?: { relativePath?: string; path?: string }; mayReplacePackage: () => boolean;
      rename?: (from: string, to: string) => void; sleep?: (ms: number) => void; stagedIsCurrent?: () => boolean;
    }) => NpmUpdateResult;
  };
  /** Synchronous authorization after staging/verification, immediately before the live swap. */
  mayReplacePackage?: () => boolean;
  /** Asks the verified staged package to prove it can run; a returned reason aborts before the swap. */
  checkStagedPackage?: (stagedPackage: string) => string | undefined;
  /** Captures rollback-eligible state immediately before the first live-tree rename. */
  beforeSwap?: () => { relativePath?: string; path?: string } | undefined;
  /** Runs synchronously before the first rename. A throw leaves the previous package in place. */
  beforeActivate?: (snapshot?: { relativePath?: string; path?: string }) => void;
  log?: (line: string) => void;
  deps?: UpdateFsDeps;
};
type NpmUpdateResult = {
  ok: boolean;
  phase: "stage" | "verify" | "compatibility" | "authorize" | "snapshot" | "swap-backup" | "swap-live" | "post-verify" | "swap" | "journal" | "external-install" | "state-restore" | "double-fault" | "done";
  error?: string;
  rolledBack?: boolean;
  code?: string;
  /** A partial staging folder that could not be removed. */
  stageRetained?: string;
  backup?: string;
  snapshot?: string;
  /** With phase "state-restore": the folder that holds the state from before the update. */
  snapshotDir?: string;
  snapshotFailed?: boolean;
};
export function transactionalNpmUpdate(args: NpmUpdateOptions): NpmUpdateResult;
export function transactionalNpmUpdateAsync(args: Omit<NpmUpdateOptions, "runNpm"> & {
  runNpm: (args: string[]) => NpmInstallResult | Promise<NpmInstallResult>;
}): Promise<NpmUpdateResult>;
