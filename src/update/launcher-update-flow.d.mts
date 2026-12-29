export declare function confirmServingActivation(options: {
  home: string;
  packageDir: string;
  version: string;
  attempt: string;
}): boolean;
export declare function updateContention(home: string): string;

/** Startup observation used by the npm launcher and its rollback checks. */
export declare function runLauncherUpdateStartup(options: {
  home: string;
  packageDir: string;
  argv?: readonly string[];
  roots?: Record<string, string | undefined>;
  restoreOnly?: boolean;
  updaterIsRunning?: () => import("./sync-update-mutex.mjs").Holder | boolean;
  recoveryOwner?: (home: string, pid: number) => boolean;
  restore?: (options: Record<string, unknown>) => { ok: boolean; error?: string };
  inspectRestore?: (path: string) => Pick<ReturnType<typeof import("./state-restore.mjs").inspectStateRestore>, "state">;
  findInterrupted?: (home: string) => string | null | undefined;
  bootProbe?: typeof import("./transactional-install.mjs").bootRestoreProbe;
  warn?: (message: string) => void;
}): { action: "startup" } | { action: "fenced"; reason: string }
  | ReturnType<typeof import("./transactional-install.mjs").bootRestoreProbe>;
