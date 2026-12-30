/** Version, folder identity as the activation journal stores it (observedInstallIdentity) and a hash over every entry's metadata. */
export interface ObservedInstall { readonly root: string; readonly version: string; readonly identity: string; readonly fingerprint: string }
export type ProbeSpawn = (file: string, args: readonly string[], options: import("node:child_process").SpawnSyncOptionsWithStringEncoding) =>
  { status: number | null; signal: NodeJS.Signals | null; stdout: string; error?: Error };
export interface PinnedManifestDeps {
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
  readonly bundleDependencies?: boolean | readonly string[];
  readonly os?: readonly string[];
  readonly cpu?: readonly string[];
  readonly bin?: string | Readonly<Record<string, string>>;
  readonly hasShrinkwrap?: boolean;
}
export function fingerprintTree(root: string, options?: { selfContained?: boolean }): string;
export function observeInstall(root: string, options?: { selfContained?: boolean }): ObservedInstall;
export function sameInstall(left: ObservedInstall, right: ObservedInstall): boolean;
export function singleTarball(directory: string): string | undefined;
export function sha512Integrity(path: string): string;
export function lockedInstallIntegrityMatches(stageRoot: string, pkgName: string, target: { version: string; integrity: string }): boolean;
export function stageHasOnlyTargetPackage(stageRoot: string, pkgName: string): boolean;
export function stagedBunEntrySafe(stageRoot: string, pkgName: string, stagedPackage: string): boolean;
export function bunNeedsRebuild(stagedPackage: string): boolean;
export function normalizePackageBin(bin: unknown, pkgName?: string): Record<string, string> | undefined | null;
export function manifestDepsMatch(manifest: unknown, expected: PinnedManifestDeps | undefined, options?: { pkgName?: string; hasShrinkwrap?: boolean }): boolean;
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
