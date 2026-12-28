import { guardedUpdateIo } from "./update-guarded-io.mjs";
import { createMutationAuthorizer } from "../../src/update/mutation-guard.mjs";
import { markStateSnapshotSwapped as recordSwap, npmRollbackFailure as describeFailure } from "../../src/update/npm-state-snapshot.mjs";

/** Upgrade older I/O-only policy doubles when executing the production update bodies. */
export function updateSourceFunction(...args: string[]) {
  return (deps: Record<string, any>) => {
    const policy = deps.homePolicy;
    if (policy && !policy.authorizeMutation) {
      policy.authorizeMutation = createMutationAuthorizer({
        check: () => policy.check(), checkPackage: () => (policy.checkPackage ?? policy.check)(),
        get serviceAllowed() { return policy.serviceAllowed ?? true; },
      });
    }
    const createNpmStateSnapshotIfAllowed = deps.createNpmStateSnapshotIfAllowed ?? ((options: any) => {
      if (options.homePolicy.packageOnly || options.homePolicy.initial.kind === "unknown" || options.homePolicy.initial.kind === "foreign") return undefined;
      if (!options.homePolicy.authorizeMutation("package")) throw new Error("State snapshot requires verified service-home authority");
      return deps.createStateSnapshot?.(options);
    });
    const interruptedRestoreRefusal = deps.interruptedRestoreRefusal ?? (() => null);
    const { mayStart } = guardedUpdateIo(deps);
    const restoreNpmState = deps.restoreNpmState ?? (() => ({ ok: true }));
    const npmRollbackFailure = deps.npmRollbackFailure ?? describeFailure;
    const markStateSnapshotSwapped = deps.markStateSnapshotSwapped ?? recordSwap;
    const retireNpmStateSnapshot = deps.retireNpmStateSnapshot ?? (() => {});
    const retireNpmStateSnapshotIfHealthy = deps.retireNpmStateSnapshotIfHealthy ?? (() => {});
    const execute = new Function(...args.slice(0, -1), "createNpmStateSnapshotIfAllowed", "interruptedRestoreRefusal", "mayStart", "markStateSnapshotSwapped", "restoreNpmState", "npmRollbackFailure", "retireNpmStateSnapshot", "retireNpmStateSnapshotIfHealthy", args.at(-1)!);
    // Rollback evidence of the npm lane; own bindings, so an extracted body cannot leak them as globals.
    return execute({ failedStart: null, npmBackup: null, latestStateSnapshot: null, stopAttempted: false, ...deps, ...guardedUpdateIo(deps) },
      createNpmStateSnapshotIfAllowed, interruptedRestoreRefusal, mayStart, markStateSnapshotSwapped, restoreNpmState, npmRollbackFailure, retireNpmStateSnapshot, retireNpmStateSnapshotIfHealthy);
  };
}
