import { useEffect, useState } from "react";
import { hostDocumentHidden, onHostVisibilityChange } from "../../host-visibility";
import { localeDisplayName, useI18n } from "../../i18n/shared";
import { SettingsRow } from "../../pages/models-settings-panel";
import { observeReplyLabels, replyLabelHub, updateReplyLabels, type LabelState } from "../../reply-label-settings";
import { Switch } from "../../ui";
import { useRenderTargetCapture } from "../../use-render-target-capture";

export function ReplyLabelSetting({ apiBase, targetKey }: { apiBase: string; targetKey?: string }) {
  const { t, locale } = useI18n();
  const target = useRenderTargetCapture(apiBase, targetKey);
  // Both belong to the hub they were read from. A different hub starts unknown and disabled.
  const [read, setRead] = useState<{ target: typeof target; state: LabelState | null }>();
  const [savingFor, setSavingFor] = useState<typeof target | null>(null);
  const state = read?.target === target ? read.state : undefined;
  const saving = savingFor === target;
  useEffect(() => {
    const unsubscribe = observeReplyLabels((hub, result) => {
      if (hub === replyLabelHub(target)) setRead({ target, state: result });
    });
    const refresh = () => {
      if (!hostDocumentHidden()) void updateReplyLabels(target);
    };
    refresh();
    const release = onHostVisibilityChange(refresh);
    return () => { unsubscribe(); release(); };
  }, [target]);

  const save = (toggle: boolean) => {
    if (!state || saving) return;
    setSavingFor(target);
    void updateReplyLabels(target, {
      locale,
      ...(toggle && { enabled: !state.enabled, expectedEnabled: state.enabled }),
    }).finally(() => setSavingFor(current => current === target ? null : current));
  };

  const status = saving ? t("common.saving")
    : state === undefined ? t("common.loading")
    : state === null ? t("replyLabels.unknown")
    : state.enabled ? t("replyLabels.active", { language: localeDisplayName(state.locale) })
    : t("replyLabels.off");
  return (
    <section className="card combo-reply-labels" aria-label={t("replyLabels.title")}>
      <SettingsRow label={<strong>{t("replyLabels.title")}</strong>} muted={false} busy={saving || state === undefined}>
        <span role="status" className="text-caption muted">{status}</span>
        {state === null
          ? <button type="button" className="btn btn-sm" onClick={() => void updateReplyLabels(target)}>{t("common.retry")}</button>
          : <Switch label={t("replyLabels.title")} on={state?.enabled ?? false}
              disabled={!state || saving} onClick={() => save(true)} />}
      </SettingsRow>
      <div className="muted text-caption">
        {t("replyLabels.description")} {t("replyLabels.scope")}
      </div>
      {state?.enabled && state.locale !== locale && (
        <button type="button" className="btn btn-sm" disabled={saving} onClick={() => save(false)}>
          {t("replyLabels.sync", { language: localeDisplayName(locale) })}
        </button>
      )}
    </section>
  );
}
