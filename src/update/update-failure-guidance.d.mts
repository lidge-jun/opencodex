export function manualUpdateFailureGuidance(command: {
  bin: string;
  args: string[];
  owner?: import("./pnpm-global-install.mjs").PnpmGlobalOwner;
  platform?: NodeJS.Platform;
}): string[];
/** Offline steps after a state restore that failed or stopped. */
export function stateRestoreRecoverySteps(snapshotDir?: string, situation?: string, platform?: NodeJS.Platform): string[];
export function npmUpdateFailureGuidance(failure: {
  phase?: string;
  rolledBack?: boolean;
  code?: string;
  snapshotDir?: string;
  pkgName: string;
  version?: string;
  tag?: string;
  platform?: NodeJS.Platform;
}): { previousVersionKept: boolean; lines: string[] };
export const GUI_UPDATE_FAILURE_NEXT_STEP: string;
type StopReason = import("../cli/stop-report").StopServiceReason;
type ChildResult = { status: number | null; signal: string | null; stdout: unknown; error?: unknown };
export const DASHBOARD_STOP_ARG: string;
export function takeDashboardStopToken(argv: string[], platform: string): string | null;
export function dashboardStopMarker(token: string | null, result: ChildResult, proxyDown?: "service" | "direct" | null, proxyRestored?: "service" | null): string | null;
export function readDashboardStopReason(token: string | null, result: ChildResult): StopReason | null;
export function readDashboardProxyDown(token: string | null, result: ChildResult): "service" | "direct" | null;
export function readDashboardProxyRestored(token: string | null, result: ChildResult): "service" | null;
export function dashboardStopFailureMessage(reason: unknown, proxyDown?: "service" | "direct" | null, proxyRestored?: "service" | null): string | null;
export type DashboardFailureReason =
  | "runtime-ownership-refused"
  | "proxy-still-running"
  | "home-authority-refused"
  | "update-in-flight"
  | "install-dir-not-writable"
  | "downgrade-refused"
  | "downgrade-recovery-unavailable"
  | "integrity-check-failed"
  | "package-manager-unresolved"
  | "npm-cache-preflight-failed"
  | "activation-admission-refused"
  | "tray-handoff-refused"
  | "pending-teardown-outstanding"
  | "npm-stage-failed"
  | "npm-verify-failed"
  | "npm-compatibility-failed"
  | "npm-authorize-failed"
  | "npm-swap-failed"
  | "npm-state-restore-failed"
  | "npm-install-failed"
  | "pnpm-install-failed"
  | "credential-drain-failed"
  | "post-update-service-unsettled"
  | "post-update-restart-failed";
export type DashboardFailure = { reason: DashboardFailureReason; proxyRestored: "service" | "direct" | null };
export const DASHBOARD_FAILURE_ARG: string;
export function npmPhaseFailureReason(phase: string | undefined): DashboardFailureReason;
export function isDashboardDiagnosticReason(reason: unknown): boolean;
export function takeDashboardFailureToken(argv: string[]): string | null;
export function dashboardFailureMarker(token: string | null, reason: string, proxyRestored?: "service" | "direct" | null): string | null;
export function readDashboardFailure(stdout: unknown, status: number | null, token: string | null): DashboardFailure | null;
export function dashboardFailureMessage(failure: { reason?: unknown; proxyRestored?: unknown } | null | undefined): string | null;
export declare function updateAdmissionFailure(error: unknown): string[];
