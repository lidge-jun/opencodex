import { catalogValue } from "../i18n/loader";
import { getActiveLocale, type TFn } from "../i18n/shared";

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

/**
 * Speed-badge text for one request log row.
 *
 * The badge reports what THIS request asked for, never what the dashboard is
 * currently configured to ask for (#689).
 *
 * Codex represents Standard as the `default` sentinel and omits it from the
 * outbound request, so an absent `requestedSpeedLabel` means "this request did
 * not ask for Fast" — not "we don't know". Filling that gap with the global
 * configured label painted a Fast badge on Standard requests whenever Fast had
 * been selected in some other task, which is a guess wearing an observation's
 * clothes.
 */
export function speedLabel(log: {
  requestedSpeedLabel?: string;
  tierOutcome?: { jevQuotaPacing?: { requestedTier: string | null; sentTier: string } };
}, t: TFn = activeSpeedName): string | undefined {
  const pacing = log.tierOutcome?.jevQuotaPacing;
  if (pacing?.requestedTier === "auto") return `${autoSpeedName(pacing.requestedTier, t)} → ${autoSpeedName(pacing.sentTier, t)}`;
  return log.requestedSpeedLabel || undefined;
}
