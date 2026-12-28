import { useEffect, useSyncExternalStore } from "react";
import { useKeyedClientResource } from "./client-resource";
import {
  checkRuntimeCompatibility, forgetHubCompatibility, runtimeCompatibilitySnapshot, subscribeRuntimeCompatibility,
  type RuntimeCompatibilitySnapshot,
} from "./runtime-compatibility";

const POLL_MS = 30_000;

/**
 * Keeps the comparison with the running server current while the dashboard is open. Writes do not
 * wait for this poll; each one asks the server itself.
 */
export function useRuntimeCompatibility({ enabled, hubKey, hubReady, healthVersion }: {
  enabled: boolean;
  /** Identity of a Hub managed directly, or null. */
  hubKey: string | null;
  hubReady: boolean;
  /** The version the shell's health poll saw. A change asks again without waiting for the next poll. */
  healthVersion: string | null;
}): RuntimeCompatibilitySnapshot {
  useKeyedClientResource(
    "runtime-compatibility:serving",
    [healthVersion],
    signal => checkRuntimeCompatibility("machine", signal),
    { pollMs: POLL_MS, enabled },
  );
  useKeyedClientResource(
    "runtime-compatibility:hub:" + (hubKey ?? ""),
    [hubKey],
    signal => checkRuntimeCompatibility("shared", signal),
    { pollMs: POLL_MS, enabled: enabled && hubKey !== null && hubReady },
  );
  useEffect(() => { if (hubKey === null) forgetHubCompatibility(); }, [hubKey]);
  return useSyncExternalStore(subscribeRuntimeCompatibility, runtimeCompatibilitySnapshot);
}
