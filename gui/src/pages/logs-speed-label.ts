import { catalogValue } from "../i18n/loader";
import { getActiveLocale, type TFn } from "../i18n/translation-context";

/** Localize the proxy's own choices while preserving unknown diagnostic values. */
export function autoSpeedName(tier: string, t: TFn): string {
  switch (tier) {
    case "auto": return t("dash.backendAuto");
    case "standard": return t("integrations.lazycodexRoles.auto.tierStandard");
    case "fast": return t("cws.target.speedTier.fast");
    case "ultrafast": return t("cws.target.speedTier.ultrafast");
    default: return tier;
  }
}

// The shared badge helper has a catalog-backed fallback when no translator is supplied.
const activeSpeedName: TFn = key => catalogValue(getActiveLocale(), key);

export function speedLabel(log: {
  requestedSpeedLabel?: string;
  tierOutcome?: { jevQuotaPacing?: { requestedTier: string | null; sentTier: string } };
}, t: TFn = activeSpeedName): string | undefined {
  const pacing = log.tierOutcome?.jevQuotaPacing;
  if (pacing?.requestedTier === "auto") return `${autoSpeedName(pacing.requestedTier, t)} → ${autoSpeedName(pacing.sentTier, t)}`;
  return log.requestedSpeedLabel || undefined;
}
