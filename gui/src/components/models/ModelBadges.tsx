import type { TFn } from "../../i18n/shared";
import { fmtK, reasoningLevelLabel, type ModelRow } from "../../pages/models-shared";
import PriceSourceChip from "../PriceSourceChip";

export interface ModelBadgesProps {
  model: ModelRow;
  aliasSource?: "user" | "builtin";
  isRecent: boolean;
  contextCapValue: number;
  t: TFn;
}

/**
 * Unified capability, reasoning-effort, pricing, context, and source badges for a model row.
 * Keeps badge hierarchy consistent across custom, discovered, and native rows.
 */
export function ModelBadges({
  model,
  aliasSource,
  isRecent,
  contextCapValue,
  t,
}: ModelBadgesProps) {
  const modalities = model.inputModalities ?? [];
  const hasVision = modalities.includes("image");
  const hasAudio = modalities.includes("audio");

  return (
    <>
      {model.initialSelectionPending && (
        <span className="models-chip muted" role="status">
          {t("models.initialSelectionPending")}
        </span>
      )}
      {model.quotaInactiveReason === "no_credit" && (
        <span className="models-chip muted" role="status" title={t("models.inactiveNoCreditHint")}>
          {t("models.inactiveNoCredit")}
        </span>
      )}
      {aliasSource === "builtin" && (
        <span className="models-chip muted text-caption">{t("models.aliasAuto")}</span>
      )}
      {model.custom && (
        <span className="models-chip muted mono text-caption">{t("models.customBadge")}</span>
      )}
      {!model.native && model.provider !== "combo" && (
        <PriceSourceChip price={model.price} manualPricing={model.manualPricing} />
      )}
      {!model.custom && isRecent && (
        <span className="badge badge-amber">{t("models.newBadge")}</span>
      )}
      {model.contextCapped && (
        <span className="models-chip muted mono text-caption">
          {t("models.contextCappedValue", { value: fmtK(model.contextCap ?? contextCapValue) })}
        </span>
      )}
      {hasVision && (
        <span className="models-chip muted text-caption">{t("modelsTopbar.modalityVision")}</span>
      )}
      {hasAudio && (
        <span className="models-chip muted text-caption">{t("modelsTopbar.modalityAudio")}</span>
      )}
      {model.defaultReasoningEffort && (
        <span className="models-chip models-effort-badge muted text-caption">
          {t("modelsTopbar.defaultEffortBadge", {
            level: reasoningLevelLabel(model.defaultReasoningEffort, t),
          })}
        </span>
      )}
    </>
  );
}
