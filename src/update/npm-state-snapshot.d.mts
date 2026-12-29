import type { UpdateServiceHomePolicy } from "./service-home-policy.mjs";
import type { StateRestoreResult } from "./state-restore.mjs";
import type { StateSnapshotResult } from "./state-snapshot.mjs";

export { interruptedSnapshot } from "./state-restore.mjs";
export { markStateSnapshotSwapped, settleActivationSnapshot, settleRecordedSnapshot, UNMOVED } from "./state-snapshot.mjs";

interface SnapshotOptions {
  home: string;
  roots?: { "codex-home"?: string; "user-home"?: string };
  packageDir: string;
  readerVersion?: string;
  attemptId?: string;
}
export declare function effectiveCodexHome(): string;
export declare function createNpmStateSnapshot(options: SnapshotOptions): StateSnapshotResult;
export declare function createNpmStateSnapshotIfAllowed(options: SnapshotOptions & {
  homePolicy: Pick<UpdateServiceHomePolicy, "packageOnly" | "initial" | "authorizeMutation">;
}): StateSnapshotResult | undefined;
/** Whether the package from before an update may come back without a state restore. */
export declare function previousPackageMayReturn(snapshotDir: string): boolean;
/** Whether the CLI only prints its help for these arguments. */
export declare function asksForHelp(args: readonly string[]): boolean;
/** Why this command may not run while a state restore is unfinished, or null. */
export declare function interruptedRestoreRefusal(args: readonly string[], home: string, resumed?: string): string | null;
/** An updater's authority for everything that starts a proxy: the given one, and no unfinished state restore. */
export declare function startAuthorizer(authorizeMutation: import("./mutation-guard.mjs").UpdateMutationAuthorizer, home: () => string): import("./mutation-guard.mjs").UpdateMutationAuthorizer;
export declare function npmRollbackFailure(rollback: { ok?: boolean; phase: string; error?: string }, snapshotDir?: string): {
  childOutcome?: { phase: "failed"; rollbackPerformed: boolean; stateRestoreFailed?: true };
  reason?: string;
  /** Offline steps to print after a failed state restore. */
  advice?: string[];
  restart: boolean;
};
