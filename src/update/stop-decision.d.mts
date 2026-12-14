/** Declaration for the plain-ESM post-stop decision shared with `bin/ocx.mjs`. */
export declare function decidePostStopUpdate(input: {
  status: number | null;
  hasRuntimeState: boolean;
  liveness: "live" | "dead" | "unknown";
  teardownOutstanding?: boolean;
}): {
  proceed: boolean;
  reason: "stop-failed" | "runtime-state" | "teardown-outstanding" | "proxy-live" | "proxy-unknown" | "history-only" | "history-deferred" | "handed-over" | "ok";
};
export declare function stoppedProxyGuidance(input: { hostname: string; port: number; serviceInstalled: boolean }): string;
export declare function stopFailedWithProxyDown(decision: { proceed: boolean; reason: string }, liveness: "live" | "dead" | "unknown"): boolean;
