/** Version, folder identity as the activation journal stores it (observedInstallIdentity) and a hash over every entry's metadata. */
export interface ObservedInstall { readonly root: string; readonly version: string; readonly identity: string; readonly fingerprint: string }
export type ProbeSpawn = (file: string, args: readonly string[], options: import("node:child_process").SpawnSyncOptionsWithStringEncoding) =>
  { status: number | null; signal: NodeJS.Signals | null; stdout: string; error?: Error };
export function fingerprintTree(root: string, options?: { selfContained?: boolean }): string;
export function observeInstall(root: string, options?: { selfContained?: boolean }): ObservedInstall;
export function sameInstall(left: ObservedInstall, right: ObservedInstall): boolean;
export function singleTarball(directory: string): string | undefined;
export function sha512Integrity(path: string): string;
/** Undefined when the range cannot be read. */
export function nodeSatisfies(nodeVersion: string, range: unknown): boolean | undefined;
export function stagedRuntimeRefusal(options: {
  stagedPackage: string;
  version: string;
  node: { path: string; version: string };
  probeHome: string;
  environment?: NodeJS.ProcessEnv;
  probe?: ProbeSpawn;
}): { reason: "node-unsupported" | "bun-unusable" | "launcher-unusable"; error: string } | undefined;
