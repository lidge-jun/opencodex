import type { NpmTargetRequest, ObservedInstall, PreparedNpmUpdate, PrepareFailureReason } from "./npm-prepare.mjs";
import type { NpmInstallResult } from "./transactional-install.mjs";

export interface StopResult {
  ok: boolean;
  /** Whether a runtime was serving and is now down. */
  stopped: boolean;
  /**
   * With ok false and stopped false: U-09b's update drain was put off (exit 1 with
   * "ocx-update-drain:deferred" on stderr), and the same proxy process accepts requests again. The result
   * is then stop-deferred. The stage is removed, because a preparation does not outlive its process.
   */
  deferred?: boolean;
  error?: string;
}
export interface ResumeResult {
  /** Only for a runtime that was confirmed healthy. */
  ok: boolean;
  /** With ok false: true only when the endpoint is confirmed dead. */
  stopped?: boolean;
  error?: string;
  /** With ok true: the proxy serves, but the attempt could not be closed. The update ends without another download. */
  blocked?: string;
}

/** What the swap gets. */
export interface ActivationHandoff {
  readonly attempt: string;
  readonly version: string;
  readonly integrity: string;
  readonly stageRoot: string;
  readonly stagedPackage: string;
  /** The live package to move aside. */
  readonly from: ObservedInstall;
  readonly to: { readonly root: string; readonly version: string; readonly identity: string };
  /** Synchronous. Ask it right before the first rename. False once the swap has returned. */
  stillCurrent(): boolean;
}

export interface ActivateNpmUpdateOptions<Swap extends { ok: boolean }> {
  /** Its registry target is confirmed once more right before each stop, and not while the proxy is down. */
  prepared: PreparedNpmUpdate;
  /** The version wanted now, when it can differ from the prepared request. */
  request?: NpmTargetRequest;
  /**
   * Stop the proxy. Every call has to take the ownership lease again, read ownership, supervision and
   * stop authority again, hand off the tray, stop, and prove that the endpoint is dead. "stops" is the
   * number of earlier calls in this update. "version" and "live" are the target and the installed package of
   * the current preparation, which can differ from those of the call before.
   */
  stopRuntime: (call: { stops: number; version: string; live: ObservedInstall }) => StopResult | Promise<StopResult>;
  /**
   * Serve the installed version again, because the update has to download once more. It releases the
   * lease, runs the launcher's own recovery, and says ok only for a confirmed healthy runtime. Any other
   * answer ends the update.
   */
  resumeRuntime: (cause: { reason: string; error: string }) => ResumeResult | Promise<ResumeResult>;
  /**
   * Undo what stopRuntime did besides stopping a proxy, such as taking a lease. Called instead of resumeRuntime
   * before another download when stopRuntime found no proxy to stop. An error or "blocked" ends the update.
   */
  standDown?: (cause: { reason: string; error: string }) => { blocked?: string } | void | Promise<{ blocked?: string } | void>;
  /**
   * Replace the live package, for example with transactionalNpmUpdateAsync and transactionAdapter. When
   * stillCurrent, the adapter or the live package shows a change, a result with rolledBack true or with one of
   * the phases before the first rename says that this update left the live package alone: the update then
   * resumes the proxy and prepares again.
   */
  swap: (handoff: ActivationHandoff) => Swap | Promise<Swap>;
  /** New preparations allowed after changes, 0 to 10. Default 2. */
  maxReprepares?: number;
}

export interface ActivateNpmUpdateFailure<Swap> {
  ok: false;
  phase: "target" | "resolve" | "stage" | "verify" | "compatibility" | "stale" | "stop" | "resume" | "swap";
  reason: PrepareFailureReason | "request-changed" | "target-changed" | "stop-failed" | "stop-deferred" | "resume-failed" | "attempt-not-closed" | "swap-failed";
  error: string;
  /** "unknown" only after the swap ran. Its own result then says what happened to the package. */
  live: "untouched" | "unknown";
  /**
   * - untouched: the proxy was never stopped. Nothing to do.
   * - not-running: nothing was serving before. Nothing to do.
   * - resumed: it was stopped and confirmed healthy again.
   * - stopped: it is down. After "stop" or "resume" run the certified recovery. After "swap" let the
   *   transaction's result decide (launcherUsableAfterNpmUpdate) before starting anything.
   * - unknown: a stop gave no usable answer, or a restart was not confirmed and may still come up. Probe
   *   the endpoint first.
   */
  runtime: "untouched" | "not-running" | "resumed" | "stopped" | "unknown";
  reprepared: number;
  /** A swap was undone, also when a later attempt failed before its own swap. */
  rolledBack?: true;
  stop?: Partial<StopResult>;
  swap?: Swap | { threw: true; error: string };
  code?: string;
  /** Every staging folder of this update that had to stay, the transaction's own included. */
  stagesRetained?: string[];
}
export type ActivateNpmUpdateResult<Swap> =
  /** The new version is in place and nothing serves it yet. The caller starts it. */
  | { ok: true; version: string; swap: Swap; runtime: "stopped" | "not-running"; reprepared: number; rolledBack?: true; stagesRetained?: string[] }
  | ActivateNpmUpdateFailure<Swap>;

/** Consumes the preparation, whatever the result. Throws only for malformed arguments. */
export function activatePreparedNpmUpdate<Swap extends { ok: boolean }>(options: ActivateNpmUpdateOptions<Swap>): Promise<ActivateNpmUpdateResult<Swap>>;

/**
 * Options that make transactionalNpmUpdateAsync swap in the prepared package instead of downloading. Combine
 * mayReplacePackage with the caller's own authorization. The activation journal decides about every rename. A package
 * of another installer that the first rename caught is put back, or else the result is a "double-fault" that names it.
 */
export function transactionAdapter(handoff: ActivationHandoff): {
  runNpm: (args: string[]) => NpmInstallResult;
  mayReplacePackage: () => boolean;
  deps: { rename: (from: string, to: string) => void; stagedIsCurrent: () => boolean };
};
