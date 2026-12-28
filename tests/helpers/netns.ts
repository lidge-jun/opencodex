import { namespaceUnavailableReason } from "../../native/ocx-e2e/drive/network";
import { REQUIRE_NETNS } from "../../scripts/ci/netns-parity-e2e";

function required(what: string, reason: string): void {
  if (process.env[REQUIRE_NETNS] === "1") throw new Error(REQUIRE_NETNS + "=1, but " + what + " is not available: " + reason);
}

/**
 * null where a suite can use a network namespace, otherwise the reason to skip its cases. The hosted job
 * sets OCX_REQUIRE_NETNS=1 (scripts/ci/netns-parity-e2e.ts). Then this throws instead, so the file fails.
 */
export function namespaceGate(): string | null {
  const reason = namespaceUnavailableReason();
  if (reason !== null) required("a network namespace", reason);
  return reason;
}

/** The same contract for something else that a suite tried. Returns whether it worked. */
export function requiredProbe(worked: boolean, what: string): boolean {
  if (!worked) required(what, "the probe failed");
  return worked;
}
