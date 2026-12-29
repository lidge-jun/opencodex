export declare const STATE_SNAPSHOT_SCHEMA: 1;
export declare const SNAPSHOT_RELATIVE_PREFIX: "backups";
export interface StateSnapshotResult {
  attemptId: string;
  relativePath: string;
  path: string;
  manifestPath: string;
  entries: readonly unknown[];
  reader: unknown;
}
export declare function createStateSnapshot(options: Record<string, unknown>): StateSnapshotResult;
export declare function snapshotPath(home: string, relativePath: string): string;
export declare function markStateSnapshotSwapped(snapshot?: { path?: string }): void;
/** For a snapshot without an activation journal. */
export declare function retireStateSnapshot(snapshot: { path: string }): void;
export declare function readSnapshotManifest(snapshotDir: string): Record<string, unknown>;
export declare const snapshotInternalFilenames: readonly string[];
export declare function settleActivationSnapshot(options: {
  home: string;
  attempt: string;
  outcome: "committed" | "rolled_back" | "recovery_required" | "cancelled";
  /** The journal rules out that a package was moved. Then a cancelled attempt leaves no copies of user state. */
  packagesUnmoved?: boolean;
}): void;
export declare const UNMOVED: "before-first-rename";
export declare function settleRecordedSnapshot(options: {
  home: string;
  record: { attempt: string; phase: string; step?: string; snapshot?: string };
}): void;
