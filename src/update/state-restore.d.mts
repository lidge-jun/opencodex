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
