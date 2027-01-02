import type { TFn } from "../../i18n/translation-context";
import { fmtK, reasoningLevelLabel, type ModelRow } from "../../pages/model-options";
import PriceSourceChip from "../PriceSourceChip";
import { persistentBlockText, persistentLevelLabel } from "../model-persistent-state";

interface ModelBadgesProps {
  model: ModelRow;
  aliasSource?: "user" | "builtin";
  isRecent: boolean;
  contextCapValue: number;
  t: TFn;
}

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
      {model.persistentMode?.effort && (model.persistentMode.withheld ? (
        <span className="badge badge-amber" title={persistentBlockText(model.persistentMode.withheld, t)}>
          {t("models.persistent.badgeWithheld")}
        </span>
      ) : (
        <span className="models-chip muted text-caption" title={t("models.persistent.effortHint")}>
          {t("models.persistent.badge", { level: persistentLevelLabel(model.persistentMode.effort, t) })}
        </span>
      ))}
    </>
  );
}
