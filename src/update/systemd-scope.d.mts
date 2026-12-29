export declare const SYSTEMD_SCOPE_ARGS: readonly string[];
export interface WorkerLaunchContext {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  resolveSystemdRun?: () => string | undefined;
}
export interface SystemdRunHooks {
  isExecutableFile: (path: string) => boolean;
  probeScope: (path: string) => boolean;
  /** Async variant of probeScope; resolveSystemdRunAsync prefers it when present. */
  probeScopeAsync?: (path: string) => Promise<boolean>;
}
export interface SystemdRunTrustDeps {
  /** Test seam: canonicalizes the candidate before its substitution chain is checked. */
  realpathSync?: (path: string) => string;
  /** Test seam: stats a resolved path for ownership and mode. */
  statSync?: (path: string) => { isFile(): boolean; uid: number; mode: number };
  /** Test seam: checks the candidate's executable bit. */
  accessSync?: (path: string, mode: number) => void;
}
export declare function isTrustedSystemdRunFile(path: string, deps?: SystemdRunTrustDeps): boolean;
export declare function resolveSystemdRun(hooks?: SystemdRunHooks): string | undefined;
export declare function resolveSystemdRunAsync(hooks?: SystemdRunHooks): Promise<string | undefined>;
export declare function resetSystemdRunProbeForTests(): void;
export interface SystemdUnitPlacement { unit: string; index: number; parts: string[] }
export declare function systemdPlacement(context?: { env?: NodeJS.ProcessEnv; readCgroup?: () => string; systemdRuns?: () => boolean }):
  { inService: boolean; observed: boolean; units: Array<SystemdUnitPlacement | null> };
export declare function scopedCommand(systemdRun: string, execPath: string, args: readonly string[]): { command: string; argv: string[] };
export declare function detachedCommand(execPath: string, args: readonly string[], context?: WorkerLaunchContext):
  { command: string; argv: string[] };
