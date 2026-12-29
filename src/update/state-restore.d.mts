export interface StateRestoreResult {
  ok: boolean;
  attemptId: string;
  changed: number;
  skipped?: number;
  error?: string;
  relativePath: string;
}
export declare function restoreState(options: Record<string, unknown>): StateRestoreResult;
export declare function inspectStateRestore(snapshotDir: string): { attemptId: string; state: "not-started" | "interrupted" | "restored" };
/** Whether the version from before the update can read the state as it is now. Read-only; throws when that cannot be told. */
export declare function previousVersionReadsState(
  snapshotDir: string, deps?: Record<string, unknown>, options?: { roots?: Record<string, string>; onlyIncompatible?: boolean; currentFormats?: Record<string, number> },
): boolean;
/** The state manifest as a restore needs it, or null when there is none. Read-only; throws for a damaged one. */
export declare function readCurrentManifest(home: string): { homeId: string; writtenBy: { version: string }; stores: Record<string, unknown> } | null;
export declare function interruptedSnapshot(home: string): string | null;
