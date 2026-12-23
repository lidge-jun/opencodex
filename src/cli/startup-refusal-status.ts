/**
 * The refusal `ocx start` would meet right now, for `ocx status` and `ocx doctor` (#9230).
 *
 * When no proxy answers, a start can still be refused because the recorded owner cannot be verified, and a
 * service retries that refusal in the background while status said only "not running". This runs the same
 * ownership observation the start fence runs (src/cli/start-owner-fence.ts), read-only: no lease, no
 * record or journal changes. It reports a current condition, never a record of an earlier failure, and the
 * message is the start error's own text with its recovery step.
 */
import {
  observeProxyLiveness, START_OWNERSHIP_LIVENESS, type LivenessIo, type ProxyLivenessUnknownReason,
} from "../server/proxy-liveness";
import { startupOwnershipRefusal } from "./start-owner-fence";

/**
 * Status stays quick: a PID refusal settles within milliseconds once the ports refuse, while a listener
 * that does not answer would take the start fence's full probe budget. An observation that runs out of
 * this time reports nothing rather than a refusal that is only the clock.
 */
export const STANDING_REFUSAL_BUDGET_MS = 1_000;

export interface StandingStartupRefusal {
  reason: Exclude<ProxyLivenessUnknownReason, "probe-budget-exhausted"> | null;
  message: string;
}

type Observe = (onUnknown: (reason: ProxyLivenessUnknownReason) => void) => Promise<{ kind: "live" | "absent" | "unknown" }>;

/** `configFn`: the caller's already-read configuration, so the observation neither reloads nor repairs config.json. */
export async function observeStandingStartupRefusal(
  configFn?: LivenessIo["configFn"],
  observe: Observe = onUnknown => observeProxyLiveness({
    ...START_OWNERSHIP_LIVENESS, ...(configFn ? { configFn } : {}), deadlineAt: Date.now() + STANDING_REFUSAL_BUDGET_MS,
  }, onUnknown),
): Promise<StandingStartupRefusal | null> {
  let reason: ProxyLivenessUnknownReason | undefined;
  try {
    const observation = await observe(value => { reason = value; });
    if (observation.kind !== "unknown") return null;
  } catch {
    return null;
  }
  if (reason === "probe-budget-exhausted") return null;
  return { reason: reason ?? null, message: startupOwnershipRefusal(reason) };
}
