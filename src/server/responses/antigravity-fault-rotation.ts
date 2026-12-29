import { isAutomaticReplayBlocked } from "../../lib/upstream-retry";

export function isAntigravityFaultRotatable(
  providerName: string,
  response: Response,
  state: { activeAdapter: { name: string }; genericFailovers: number; genericFailoverLimit: number },
  poolActivated: boolean,
  faultRotationAttempted: boolean,
): boolean {
  return providerName === "google-antigravity" && [502, 503, 504].includes(response.status)
    && state.activeAdapter.name === "google"
    && poolActivated && !faultRotationAttempted
    // A header-only hold forbids this resend even without proxy-owned refusal provenance.
    && !isAutomaticReplayBlocked(response)
    && state.genericFailovers < state.genericFailoverLimit;
}
