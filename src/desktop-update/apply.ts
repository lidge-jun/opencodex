/**
 * The installation-kind seam of `ocx update --desktop` (#8246).
 *
 * `./headless.ts` owns the published-channel decision, download and verification, the runtime
 * handoff and the result; an applier owns only what differs per installation kind: whether this
 * process may install at all, what an earlier interrupted run left behind, and turning verified
 * payload bytes into an installed, read-back version.
 */
import type { DesktopCandidate } from "./release";
import type { DesktopTarget } from "./targets";

export type Elevation = "not-required" | "elevated" | "not-elevated" | "available" | "unavailable";

export interface Capability {
  /** Whether this installation kind is updated by `ocx update --desktop`. */
  supported: boolean;
  elevation: Elevation | null;
  /** Why it is not supported, or why elevation is unavailable. */
  reason: string | null;
}

export interface PendingRecovery {
  stage: string;
  state: string;
  detail: string;
}

export interface RecoveryResult {
  unresolved: PendingRecovery[];
  restored: string[];
}

export interface InstallerView {
  exitCode: number | null;
  log: string | null;
  rebootRequired: boolean;
}

export type ApplyOutcome =
  | {
    kind: "installed";
    installer: InstallerView | null;
    /** Where the previous installation is kept until `finalize`; null when nothing is kept. */
    backup: string | null;
    rebootRequired: boolean;
    /** Release what the install kept for rollback; `keepBackup` leaves the backup for the user. */
    finalize(keepBackup: boolean): void;
  }
  | {
    kind: "stopped";
    outcome: "refused" | "failed" | "installer-failed" | "installer-uncertain" | "installed-version-mismatch" | "reboot-required" | "rolled-back" | "recovery-required" | "elevation-required";
    exitCode: number;
    reason: string | null;
    message: string;
    installer: InstallerView | null;
    backup: string | null;
  };

export interface ApplyInput {
  candidate: DesktopCandidate;
  bytes: Uint8Array;
  sha256: string;
  /** Re-verify bytes read back from disk; throws a refusal. */
  verify(bytes: Uint8Array): void;
  log(line: string): void;
}

export interface PayloadApplier {
  target: DesktopTarget;
  /** "restart": replace an old runtime through its owner; "report": leave it and say how. */
  runtimeHandoff: "restart" | "report";
  capability(): Promise<Capability>;
  /**
   * Why the installation cannot be replaced now, or null when it may proceed. `denied` marks missing
   * rights; any other failed probe is an ordinary failure. Asked once before an install downloads
   * anything, never by `--check`; it may probe with a real write.
   */
  installBlocked?(): { denied: boolean; message: string } | null;
  /** Read only: what earlier interrupted runs left behind. */
  pendingRecovery(): PendingRecovery[] | null;
  /**
   * Under the installation lease, finish or undo interrupted runs. `unresolved` still needs a person;
   * `restored` names installations an undo put back to their previous version.
   */
  recover(log: (line: string) => void): Promise<RecoveryResult | null>;
  /** Take the installation-scoped lease; null when another operation holds it. */
  lease(): { release(): void } | null;
  apply(input: ApplyInput): Promise<ApplyOutcome>;
  /** How to replace an old runtime by hand on this installation. */
  restartAdvice(): string;
}
