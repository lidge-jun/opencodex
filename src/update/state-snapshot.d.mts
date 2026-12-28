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
export declare function retireStateSnapshot(snapshot: { path?: string }): void;
export declare function readSnapshotManifest(snapshotDir: string): Record<string, unknown>;
export declare const snapshotInternalFilenames: readonly string[];
