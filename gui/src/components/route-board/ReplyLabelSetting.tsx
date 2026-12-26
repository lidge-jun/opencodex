import { useEffect, useState } from "react";
import { hostDocumentHidden, onHostVisibilityChange } from "../../host-visibility";
import { localeDisplayName, useI18n } from "../../i18n/shared";
import { SettingsRow } from "../../pages/models-settings-panel";
import { observeReplyLabels, updateReplyLabels, type LabelState } from "../../reply-label-settings";
import { Switch } from "../../ui";

export function ReplyLabelSetting({ apiBase }: { apiBase: string }) {
  const { t, locale } = useI18n();
  const [state, setState] = useState<LabelState | null>();
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    const unsubscribe = observeReplyLabels((base, result) => {
      if (base === apiBase) setState(result);
    });
    const refresh = () => {
      if (!hostDocumentHidden()) void updateReplyLabels(apiBase);
    };
    refresh();
    const release = onHostVisibilityChange(refresh);
    return () => { unsubscribe(); release(); };
  }, [apiBase]);

  const save = (toggle: boolean) => {
    if (!state || saving) return;
    setSaving(true);
    void updateReplyLabels(apiBase, {
      locale,
      ...(toggle && { enabled: !state.enabled, expectedEnabled: state.enabled }),
    }).finally(() => setSaving(false));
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
          ? <button type="button" className="btn btn-sm" onClick={() => void updateReplyLabels(apiBase)}>{t("common.retry")}</button>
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
