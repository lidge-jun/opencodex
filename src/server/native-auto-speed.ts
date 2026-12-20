import type { JevQuotaPacingReport } from "../lib/jev-quota-pacing-report";
import type { AttemptTierOutcome, OcxConfig } from "../types";

/** Direct requests borrow the caller's body. A Combo child already owns its charged envelope copy. */
export function prepareNativeAutoSpeed(
  config: Pick<OcxConfig, "autoSpeed">, source: Record<string, unknown>, mode: "copy" | "in-place" = "copy",
  forceStandard = false,
) {
  const auto = config.autoSpeed?.enabled === true
    && typeof source.service_tier === "string" && source.service_tier.trim().toLowerCase() === "auto";
  if (!forceStandard && !auto) return;
  const body = mode === "in-place" ? source : { ...source };
  delete body.service_tier;
  if (body.speed === "fast") delete body.speed;
  const report: JevQuotaPacingReport = { requestedTier: "auto", sentTier: "standard", reason: "native_wire_standard" };
  return { body, report };
}

/** Publish only when the transport actually starts, including sends that return upstream errors. */
export function nativeAutoSendObserver(target: { tierOutcome?: AttemptTierOutcome }, report: JevQuotaPacingReport | undefined) {
  if (!report) return;
  return () => {
    target.tierOutcome = {
      wireKind: null, wireValue: null, fastOutcome: "not-requested", confirmation: "unknown", jevQuotaPacing: report,
    };
  };
}
