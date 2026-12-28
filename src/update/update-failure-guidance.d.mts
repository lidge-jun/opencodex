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
export declare function updateAdmissionFailure(error: unknown): string[];
