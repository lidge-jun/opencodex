import type { TFn } from "../i18n/shared";
import { autoSpeedName } from "./logs-speed-label";

export interface ModelTitleTierOutcome {
  confirmation?: "confirmed" | "assumed" | "downgraded" | "unknown";
  fastDowngradeReason?: string;
  jevQuotaPacing?: {
    requestedTier: string | null; plannedTier?: string; sentTier: string; reason: string;
    forecast?: { ceiling: number; windows: { window: "5h" | "weekly" | "monthly"; used: number; standard: number; fast?: number; ultrafast?: number }[] };
  };
}

export interface ModelTitleEntry {
  model: string;
  resolvedModel?: string;
  servedModel?: string;
  inferenceProvider?: string;
  wireModel?: string;
  requestedServiceTier?: string;
  configuredServiceTier?: string;
  responseServiceTier?: string;
  modelSupportsServiceTier?: boolean;
  tierOutcome?: ModelTitleTierOutcome;
}

/** The upstream answered with a model other than the one sent on the wire. */
export function isModelRerouted(log: Pick<ModelTitleEntry, "model" | "servedModel" | "wireModel">): boolean {
  return log.servedModel !== undefined && log.servedModel !== (log.wireModel ?? log.model);
}

/**
 * #2455: the echoed tier alone does not say whether Fast was granted. The ChatGPT
 * backend answers `default` on turns it in fact scheduled as priority, so its echo is
 * marked non-authoritative and the outcome stays `assumed` (#2558) — which is the
 * honest answer, but only if the operator can see it. Qualify the echoed value with
 * how much it is worth, and name the reason when the tier was actually declined.
 *
 * The confirmation word is this proxy's own judgement about the turn, not a value the
 * upstream returned, so it is translated like any other visible string. The downgrade
 * reason stays verbatim: it is a diagnostic identifier (`response-declined`) that maps
 * to `fastDowngradeReason` in the source, and translating it would break that link.
 */
function tierConfirmationSuffix(outcome: ModelTitleEntry["tierOutcome"], t: TFn): string {
  const confirmation = outcome?.confirmation;
  if (!confirmation) return "";
  const reason = confirmation === "downgraded" && outcome?.fastDowngradeReason
    ? `: ${outcome.fastDowngradeReason}`
    : "";
  return ` (${t(`logs.modelTooltip.tierOutcome.${confirmation}`)}${reason})`;
}

function speedReason(code: string, t: TFn) {
  switch (code) {
    case "sustainable": return t("models.autoSpeed.within");
    case "no_sustainable_accelerated_tier": return t("models.autoSpeed.exceed");
    case "insufficient_history": return t("models.autoSpeed.cold");
    case "no_subscription_quota": return t("models.autoSpeed.noQuota");
    case "no_permitted_tier": return t("models.autoSpeed.noTier");
    case "native_wire_standard": return t("models.autoSpeed.nativeStandard");
    case "accelerated_tier_not_serialized": return t("models.autoSpeed.notSent");
    case "missing_window": case "stale_window": case "window_without_reset":
    case "unknown_account": case "no_current_window": case "account_unusable": return t("models.autoSpeed.stale");
    default: return code;
  }
}

export function quotaPacingLabel(pacing: ModelTitleTierOutcome["jevQuotaPacing"], t: TFn): string | undefined {
  if (!pacing) return undefined;
  return t("logs.modelTooltip.quotaPacing", {
    requested: autoSpeedName(pacing.requestedTier ?? "—", t),
    sent: autoSpeedName(pacing.sentTier, t),
    reason: speedReason(pacing.reason, t),
  });
}

export function modelTitle(log: ModelTitleEntry, t: TFn): string {
  const pacing = log.tierOutcome?.jevQuotaPacing;
  const details = [
    isModelRerouted(log) ? t("logs.modelRerouteTitle") : undefined,
    `${t("logs.modelTooltip.model")}=${log.model}`,
    log.resolvedModel ? `${t("logs.modelTooltip.resolvedModel")}=${log.resolvedModel}` : undefined,
    log.servedModel ? `${t("logs.modelTooltip.servedModel")}=${log.servedModel}` : undefined,
    log.inferenceProvider ? `${t("logs.col.inferenceProvider")}=${log.inferenceProvider}` : undefined,
    log.wireModel ? `${t("logs.modelTooltip.wireModel")}=${log.wireModel}` : undefined,
    quotaPacingLabel(pacing, t),
    !pacing && log.requestedServiceTier ? `${t("logs.modelTooltip.requestedTier")}=${log.requestedServiceTier}` : undefined,
    log.configuredServiceTier ? `${t("logs.modelTooltip.configuredTier")}=${log.configuredServiceTier}` : undefined,
    log.responseServiceTier
      ? `${t("logs.modelTooltip.responseTier")}=${log.responseServiceTier}${tierConfirmationSuffix(log.tierOutcome, t)}`
      : undefined,
    log.modelSupportsServiceTier !== undefined
      ? `${t("logs.modelTooltip.supportsTier")}=${log.modelSupportsServiceTier}`
      : undefined,
  ].filter(Boolean);
  return details.join(" \u00B7 ");
}
