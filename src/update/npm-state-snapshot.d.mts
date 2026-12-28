type Snapshot = { path?: string; relativePath?: string; recoveryPending?: boolean };
type Roots = { "codex-home"?: string; "user-home"?: string };
type Rollback = { ok: boolean; phase: string; error?: string };
export declare function createNpmStateSnapshot(options: { home: string; roots?: Roots; packageDir: string; readerVersion?: string }): import("./state-snapshot.mjs").StateSnapshotResult;
export declare function effectiveCodexHome(): string;
export declare function createNpmStateSnapshotIfAllowed(options: Record<string, unknown>): import("./state-snapshot.mjs").StateSnapshotResult | undefined;
export declare function restoreNpmState(options: { snapshot?: Snapshot | null; home: string; roots?: Roots }): { ok: boolean; error?: string };
/** Whether the package from before an update may come back without a state restore. */
export declare function previousPackageMayReturn(snapshotDir: string): boolean;
/** Why this command may not run while a state restore is unfinished, or null. */
export declare function interruptedRestoreRefusal(args: readonly string[], home: string): string | null;
/** An updater's authority for everything that starts a proxy: the given one, and no unfinished state restore. */
export declare function startAuthorizer(authorizeMutation: import("./mutation-guard.mjs").UpdateMutationAuthorizer, home: () => string): import("./mutation-guard.mjs").UpdateMutationAuthorizer;
export { markStateSnapshotSwapped } from "./state-snapshot.mjs";
export declare function retireNpmStateSnapshot(snapshot?: Snapshot | null): void;
export declare function npmRollbackFailure(rollback: Rollback, snapshotDir?: string): {
  childOutcome?: { phase: string; rollbackPerformed: boolean; stateRestoreFailed?: boolean };
  reason?: string;
  /** Offline steps to print after a failed state restore. */
  advice?: string[];
  restart: boolean;
};
export declare function retireNpmStateSnapshotIfHealthy(snapshot: Snapshot | null | undefined, outcome: {
  mayRestoreService: boolean; mayStopRuntime: boolean; stopAttempted: boolean; runtimeLiveness: string;
}): void;
