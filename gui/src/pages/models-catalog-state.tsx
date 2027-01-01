import { useI18n } from "../i18n/translation-context";
import { formatMediumDateTime } from "../intl-formatters";

export function ModelCatalogDelivery({ connected, catalogSyncedAt }: { connected: boolean; catalogSyncedAt?: string }) {
  const { locale, t } = useI18n();
  const syncedAt = formatMediumDateTime(catalogSyncedAt, locale);
  const steps: Array<{ id: string; chip: string; title: string; body: string }> = connected
    ? [
      { id: "saved", chip: t("models.delivery.chip.savedHub"), title: t("models.delivery.savedHub.title"), body: t("models.delivery.savedHub.body") },
      {
        id: "synced",
        chip: syncedAt ? t("models.delivery.chip.synced", { time: syncedAt }) : t("models.delivery.chip.syncedUnknown"),
        title: t("models.delivery.synced.title"),
        body: syncedAt ? t("models.delivery.synced.bodyAt", { time: syncedAt }) : t("models.delivery.synced.bodyUnknown"),
      },
    ]
    : [{ id: "saved", chip: t("models.delivery.chip.saved"), title: t("models.delivery.saved.title"), body: t("models.delivery.saved.body") }];
  steps.push({ id: "loaded", chip: t("models.delivery.chip.loaded"), title: t("models.delivery.loaded.title"), body: t("models.delivery.loaded.body") });
  return (
    <details className="models-delivery">
      <summary>
        <span className="models-delivery-title">{t("models.delivery.title")}</span>
        <span className="models-delivery-flow">{steps.map(step => step.chip).join(" → ")}</span>
      </summary>
      <ol className="models-delivery-steps">
        {steps.map(step => (
          <li key={step.id} data-step={step.id}>
            <strong>{step.title}</strong>
            <p>{step.body}</p>
          </li>
        ))}
      </ol>
      <p className="models-delivery-hint">{t("models.delivery.hint")}</p>
    </details>
  );
}
