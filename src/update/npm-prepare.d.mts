import type { ObservedInstall, ProbeSpawn } from "./npm-stage-checks.mjs";
import type { UpdateFsDeps } from "./transactional-install.mjs";
export type { ObservedInstall, ProbeSpawn } from "./npm-stage-checks.mjs";

export type NpmTargetRequest = { version: string; tag?: undefined } | { tag: string; version?: undefined };
/** "resolve" is a read-only query whose stdout is needed. Other steps write into the stage only. */
export interface NpmStep { name: "resolve" | "fetch" | "install" | "rebuild"; capture: boolean; timeoutMs: number; cwd?: string }
export interface NpmStepResult {
  status: number | null;
  stdout?: string | Uint8Array | null;
  /** ETIMEDOUT marks a timeout. */
  error?: { code?: string; message?: string };
  signal?: string | null;
  /**
   * Proof that npm and its children are gone, as transactionalNpmUpdateAsync wants it. Every step
   * other than "resolve" needs processTreeExited: true, or groupExited: true with an exit status.
   * Without it even a successful step fails with npm-exit-unconfirmed, and the stage is kept.
   */
  processTreeExited?: boolean;
  groupExited?: boolean;
}
export interface PrepareNpmUpdateOptions {
  /** The live package folder. The stage becomes its sibling. */
  packageDir: string;
  pkgName: string;
  request: NpmTargetRequest;
  /** The OpenCodex home whose recorded formats the new version has to read. */
  stateHome: string;
  /** Runs npm with the caller's hardened invocation, authorization and time limit. */
  runNpm: (args: string[], step: NpmStep) => NpmStepResult | Promise<NpmStepResult>;
  /** npm cache root the pre-flight resolved and checked. */
  cachePath?: string;
  /** Why this version may not replace the live one, for example the downgrade guard. Asked again for every new preparation. */
  checkTarget?: (target: { version: string; integrity: string; live: ObservedInstall }) => string | undefined | Promise<string | undefined>;
  /** Why the verified staged package cannot be used, as in transactionalNpmUpdate. */
  checkStagedPackage?: (stagedPackage: string) => string | undefined;
  /** The Node that will run the launcher. Defaults to the running Node, and is required under Bun. */
  node?: { path: string; version: string };
  /** Environment for the staged version's --version start. Its OpenCodex and Codex homes are always replaced. */
  environment?: NodeJS.ProcessEnv;
  timeouts?: Partial<Record<NpmStep["name"], number>>;
  /** Platform whose default step timeouts apply when `timeouts` does not override a step. Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  log?: (line: string) => void;
  deps?: Pick<UpdateFsDeps, "mkdir" | "rm" | "rename"> & { probe?: ProbeSpawn };
}
/** Verified and ready to activate, once. A copy of this object is not accepted. */
export interface PreparedNpmUpdate {
  /** UUID v4 of this stage. The activation journal has an attempt id of its own. */
  readonly attempt: string;
  readonly request: Readonly<NpmTargetRequest>;
  readonly version: string;
  /** The registry's sha512, which the downloaded file matched. */
  readonly integrity: string;
  readonly tarball: string;
  /** The live package as it was when the update was prepared. */
  readonly live: ObservedInstall;
  readonly staged: ObservedInstall;
  readonly stageRoot: string;
  readonly stagedPackage: string;
}
export type PrepareFailureReason =
  | "live-unreadable" | "registry-unavailable" | "registry-invalid" | "already-installed" | "target-refused"
  | "stage-create-failed" | "download-failed" | "download-timeout" | "tarball-missing" | "integrity-mismatch"
  | "install-failed" | "install-timeout" | "rebuild-failed" | "rebuild-timeout" | "npm-exit-unconfirmed"
  | "tree-invalid" | "state-incompatible" | "node-unsupported"
  | "bun-unusable" | "launcher-unusable" | "staged-package-refused" | "live-changed" | "stage-changed";
export interface PrepareNpmUpdateFailure {
  ok: false;
  phase: "target" | "resolve" | "stage" | "verify" | "compatibility";
  reason: PrepareFailureReason;
  error: string;
  /** Always: a preparation has no way to touch the live package or the proxy. */
  live: "untouched";
  code?: string;
  /** A staging folder that had to stay, because npm may still write to it or it could not be removed safely. */
  stageRetained?: string;
}
export type PrepareNpmUpdateResult = { ok: true; prepared: PreparedNpmUpdate } | PrepareNpmUpdateFailure;

/** Default per-step npm timeouts (360 s install on Windows, 180 s elsewhere). */
export function defaultNpmPrepareTimeouts(platform?: NodeJS.Platform): Readonly<Record<NpmStep["name"], number>>;
/** Strip ambient npm env vars (`npm_config_allow_scripts`, `npm_config_workspace`, `npm_config_workspaces`) that conflict with isolated staging. */
export function npmPrepareEnvironment(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
/** Resolve, download, stage and verify. Throws only for malformed options. */
export function prepareNpmUpdate(options: PrepareNpmUpdateOptions): Promise<PrepareNpmUpdateResult>;
/** Drop a preparation that will not be activated. Call it on every exit between prepare and activate. */
export function discardPreparedNpmUpdate(prepared: PreparedNpmUpdate): { removed: boolean; stageRetained?: string };
/** Remove every verified stage of this process that is still there. For an exit handler. */
export function releaseOpenStages(): void;
