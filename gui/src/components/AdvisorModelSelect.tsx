import type { useAdvisorModelCatalog } from "../use-advisor-model-catalog";
import { useT } from "../i18n/translation-context";
import { Notice, Select } from "../ui";
import { advisorModelValues } from "../advisor-models";

export function AdvisorModelSelect({ resource, value, disabled, primaryModel, onChange }: {
  resource: ReturnType<typeof useAdvisorModelCatalog>;
  value: string;
  disabled: boolean;
  primaryModel?: string;
  onChange: (value: string) => void;
}) {
  const t = useT();
  const isFallback = primaryModel !== undefined;
  const id = isFallback ? "advisor-fallback-model" : "advisor-model";
  const hintId = id + "-hint";
  const { state } = resource;
  const values = advisorModelValues(state.data ?? []);
  const unavailable = value !== "" && !values.includes(value);
  const options = [
    { value: "", label: t("advisor.modelClear") },
    ...(unavailable ? [{ value, label: value }] : []),
    ...values.map(model => ({ value: model, label: model, disabled: model === primaryModel })),
  ];
  return (
    <div aria-busy={state.showSkeleton || state.refreshing}>
      <Select id={id} value={value} options={options}
        label={t(isFallback ? "advisor.fallbackModel" : "advisor.model")} describedBy={hintId}
        disabled={disabled || state.showSkeleton} onChange={onChange} />
      <p id={hintId} className="muted setting-hint advisor-model-hint">
        {t(isFallback ? "advisor.fallbackModelHint" : "advisor.modelHint")}
      </p>
      {!isFallback && state.showSkeleton && <Notice tone="warn">{t("common.loading")}</Notice>}
      {!isFallback && state.showError && !state.showSkeleton && (
        <Notice tone="err">
          {t("advisor.modelsLoadFailed")}{" "}
          <button type="button" className="btn btn-ghost btn-sm" disabled={disabled}
            onClick={() => resource.refresh()}>{t("common.retry")}</button>
        </Notice>
      )}
      {!isFallback && !state.showSkeleton && !state.showError && values.length === 0 && (
        <Notice tone="warn">
          {t("advisor.modelsEmpty")}{" "}
          <button type="button" className="btn btn-ghost btn-sm" disabled={disabled}
            onClick={() => resource.refresh()}>{t("common.retry")}</button>
        </Notice>
      )}
      {!state.showSkeleton && !state.showError && unavailable && <Notice tone="warn">{t("advisor.modelUnavailable")}</Notice>}
    </div>
  );
}
