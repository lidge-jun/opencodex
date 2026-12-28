import type { TFn } from "../../i18n/shared";
import { IconPencil } from "../../icons";
import { modelLabel } from "../../model-display";
import { fmtK, reasoningLevelLabel, type ModelRow } from "../../pages/models-shared";
import { formatProviderDisplayName } from "../../provider-icons";
import { Switch } from "../../ui";
import { ModelBadges } from "./ModelBadges";
import "./models-catalog.css";

export interface ModelRowAliasInfo {
  alias: string;
  source: "user" | "builtin";
  stale?: boolean;
}

export interface ModelCatalogRowProps {
  model: ModelRow;
  visible: boolean;
  alias?: ModelRowAliasInfo;
  isRecent: boolean;
  contextCapValue: number;
  switchDisabled: boolean;
  tooltipRect: DOMRect | null;
  t: TFn;
  onToggleVisible: () => void;
  onRowEnter: (el: HTMLElement) => void;
  onRowFocus: (el: HTMLElement) => void;
  onRowLeave: () => void;
  onKeepTipOpen: () => void;
  onClearTip: () => void;
  onEditAlias: () => void;
  onEditDisplayName: (trigger: HTMLButtonElement) => void;
  onEditPrice: (trigger: HTMLButtonElement) => void;
  onEditSettings: () => void;
  onEditCustom: (trigger: HTMLButtonElement) => void;
  onDeleteCustom: () => void;
}

/**
 * Single model row in the provider catalog card.
 * Custom-model Edit and Delete controls are surfaced directly in the keyboard-accessible
 * action bar (never buried inside hover tooltips), while the tooltip stays purely informational.
 */
export function ModelCatalogRow({
  model,
  visible,
  alias,
  isRecent,
  contextCapValue,
  switchDisabled,
  tooltipRect,
  t,
  onToggleVisible,
  onRowEnter,
  onRowFocus,
  onRowLeave,
  onKeepTipOpen,
  onClearTip,
  onEditAlias,
  onEditDisplayName,
  onEditPrice,
  onEditSettings,
  onEditCustom,
  onDeleteCustom,
}: ModelCatalogRowProps) {
  const off = !visible;

  return (
    <div
      className="model-row-wrap"
      onMouseEnter={event => onRowEnter(event.currentTarget)}
      onMouseLeave={onRowLeave}
      onFocus={event => onRowFocus(event.currentTarget)}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) onClearTip();
      }}
    >
      <div className="row models-model-row">
        <Switch
          on={!off}
          onClick={onToggleVisible}
          disabled={switchDisabled}
          label={model.native ? model.id : model.namespaced}
        />
        <span className="models-model-main">
          {alias && <strong className="mono text-control">{alias.alias}</strong>}
          <span className="models-model-identity">
            <code
              className="mono text-control"
              style={{ color: off ? "var(--faint)" : "var(--text)", textDecoration: off ? "line-through" : "none" }}
            >
              {model.native ? modelLabel(model.id) : model.namespaced}
            </code>
            {!model.native && model.displayName?.trim() && model.displayName.trim() !== model.namespaced && (
              <span className="models-model-friendly text-caption">{model.displayName.trim()}</span>
            )}
          </span>
          <ModelBadges
            model={model}
            aliasSource={alias?.source}
            isRecent={isRecent}
            contextCapValue={contextCapValue}
            t={t}
          />
        </span>

        <span className="models-model-actions" role="group" aria-label={t("modelsV2.modelActions")}>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label={t("models.editModelAlias")}
            title={t("models.editModelAlias")}
            onClick={onEditAlias}
          >
            <IconPencil style={{ width: 13, height: 13 }} />
          </button>
          {!model.native && !model.custom && (
            <button
              type="button"
              className="btn btn-ghost btn-sm text-caption models-display-name-trigger"
              aria-haspopup="dialog"
              aria-label={t("models.displayNameActionLabel", { model: model.namespaced })}
              onClick={event => onEditDisplayName(event.currentTarget)}
            >
              {t("models.displayNameAction")}
            </button>
          )}
          {!model.native && model.provider !== "combo" && (
            <button
              type="button"
              className="btn btn-ghost btn-sm text-caption models-display-name-trigger"
              aria-haspopup="dialog"
              aria-label={t("pricing.override.actionLabel", { model: model.namespaced })}
              onClick={event => onEditPrice(event.currentTarget)}
            >
              {t("pricing.override.action")}
            </button>
          )}
          {!model.native && !model.custom && model.provider !== "combo" && (
            <button
              type="button"
              className="btn btn-ghost btn-sm text-caption models-display-name-trigger"
              aria-haspopup="dialog"
              aria-label={t("models.settingsTitle", { model: model.namespaced })}
              onClick={onEditSettings}
            >
              {t("models.customEdit")}
            </button>
          )}
          {model.custom && model.customId && (
            <>
              <button
                type="button"
                className="btn btn-ghost btn-sm text-caption models-display-name-trigger"
                aria-haspopup="dialog"
                aria-label={t("modelsTopbar.customEditAria", { model: model.namespaced })}
                onClick={event => {
                  onClearTip();
                  onEditCustom(event.currentTarget);
                }}
              >
                {t("models.customEdit")}
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm text-caption models-custom-delete-btn"
                aria-label={t("modelsTopbar.customDeleteAria", { model: model.namespaced })}
                onClick={onDeleteCustom}
              >
                {t("models.customDelete")}
              </button>
            </>
          )}
        </span>
      </div>

      {tooltipRect && (() => {
        const tipTop = tooltipRect.bottom + 4;
        const flipUp = tipTop + 360 > window.innerHeight;
        return (
          <div
            className={`model-tip${flipUp ? " flip-up" : ""}`}
            role="tooltip"
            style={{
              position: "fixed",
              left: tooltipRect.left + 24,
              ...(flipUp
                ? { bottom: window.innerHeight - tooltipRect.top + 4 }
                : { top: tipTop }),
            }}
            onMouseEnter={onKeepTipOpen}
            onMouseLeave={onRowLeave}
          >
            <div className="model-tip-id">{model.native ? model.id : model.namespaced}</div>
            {model.displayName && <div className="model-tip-display">{model.displayName}</div>}
            {model.custom && (
              <span className="models-chip models-chip--tip muted mono text-caption">
                {t("models.customBadge")}
              </span>
            )}
            <div className="model-tip-grid">
              <span className="model-tip-key">{t("models.tipProvider")}</span>
              <span className="model-tip-val">{formatProviderDisplayName(model.provider, t)}</span>
              {(model.contextWindow || model.contextCap) && (
                <>
                  <span className="model-tip-key">{t("models.tipContext")}</span>
                  <span className="model-tip-val">{fmtK(model.contextWindow ?? model.contextCap ?? 0)}</span>
                </>
              )}
              {model.inputModalities && model.inputModalities.length > 0 && (
                <>
                  <span className="model-tip-key">{t("models.tipModalities")}</span>
                  <span className="model-tip-val">{model.inputModalities.join(", ")}</span>
                </>
              )}
              {Array.isArray(model.reasoningEfforts) && model.reasoningEfforts.length > 0 && (
                <>
                  <span className="model-tip-key">{t("modelsTopbar.tipReasoning")}</span>
                  <span className="model-tip-val">
                    {model.reasoningEfforts.map(level => reasoningLevelLabel(level, t)).join(", ")}
                  </span>
                </>
              )}
              {model.defaultReasoningEffort && (
                <>
                  <span className="model-tip-key">{t("modelsTopbar.tipDefaultEffort")}</span>
                  <span className="model-tip-val">{reasoningLevelLabel(model.defaultReasoningEffort, t)}</span>
                </>
              )}
              <span className="model-tip-key">{t("models.tipStatus")}</span>
              <span className="model-tip-val">{off ? t("models.tipDisabled") : t("models.tipActive")}</span>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
