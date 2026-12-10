import { useCallback, useEffect, useRef, useState } from "react";
import { isCanonicalOpenAiForwardProvider } from "../../../src/providers/openai-forward-destination";
import { createBoundedFetch } from "../bounded-fetch";
import { useT } from "../i18n/shared";
import { requireJson, type ModelInfo, type ProviderInfo } from "../pages/dashboard-shared";
import { formatNamespacedModelId } from "../provider-icons";
import { Select, Switch } from "../ui";

type Setting = { enabled: boolean; model: string; allowDevinInvalidArgument?: boolean };
type Props = { apiBase: string; models: ModelInfo[]; providers: ProviderInfo[]; readOnly?: boolean };
const DEFAULT_DRAFT: Setting = { enabled: false, model: "" };

function readSetting(payload: { compactionRecovery?: unknown }): Setting | null | undefined {
  const value = payload.compactionRecovery;
  if (value == null) return value;
  if (typeof value !== "object" || !("enabled" in value) || typeof value.enabled !== "boolean"
    || !("model" in value) || typeof value.model !== "string" || !value.model.trim()) {
    throw new Error("invalid compaction recovery setting");
  }
  const allowDevinInvalidArgument = "allowDevinInvalidArgument" in value ? value.allowDevinInvalidArgument : undefined;
  if (allowDevinInvalidArgument !== undefined && typeof allowDevinInvalidArgument !== "boolean") {
    throw new Error("invalid Devin compaction recovery setting");
  }
  return {
    enabled: value.enabled,
    model: value.model,
    ...(allowDevinInvalidArgument !== undefined ? { allowDevinInvalidArgument } : {}),
  };
}

export default function CompactionRecoveryPanel(props: Props) {
  return <CompactionRecoveryControls key={props.apiBase} {...props} />;
}

function CompactionRecoveryControls({ apiBase, models, providers, readOnly }: Props) {
  const t = useT();
  const [saved, setSaved] = useState<Setting | null>();
  const [draft, setDraft] = useState(DEFAULT_DRAFT);
  const [status, setStatus] = useState<"loading" | "ready" | "loadFailed" | "unsupported" | "saving" | "saveFailed" | "saved">("loading");
  const pending = useRef<ReturnType<typeof createBoundedFetch> | null>(null);

  const request = useCallback(async (setting?: Setting) => {
    if (pending.current) return;
    const req = createBoundedFetch(15_000);
    pending.current = req;
    setStatus(setting ? "saving" : "loading");
    try {
      const response = await fetch(`${apiBase}/api/settings`, {
        signal: req.signal,
        ...(setting ? {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ compactionRecovery: setting }),
        } : {}),
      });
      const value = readSetting(await requireJson(response));
      if (pending.current !== req) return;
      if (value === undefined) {
        setStatus(setting ? "saveFailed" : "unsupported");
        return;
      }
      setSaved(value);
      setDraft(value ?? DEFAULT_DRAFT);
      setStatus(setting ? "saved" : "ready");
    } catch {
      if (pending.current === req) setStatus(setting ? "saveFailed" : "loadFailed");
    } finally {
      req.clear();
      if (pending.current === req) pending.current = null;
    }
  }, [apiBase]);

  useEffect(() => {
    const timer = window.setTimeout(() => { void request(); }, 0);
    return () => {
      window.clearTimeout(timer);
      pending.current?.controller.abort();
      pending.current?.clear();
      pending.current = null;
    };
  }, [request]);

  if (status === "unsupported") return null;

  const unavailableProviders = new Set(providers.filter(provider => provider.disabled || provider.nativeOnlyCompaction
    || isCanonicalOpenAiForwardProvider(provider)).map(provider => provider.name));
  const choices = [...new Set(models.filter(model => !model.native && !model.disabled
    && model.provider !== "combo" && !model.namespaced.startsWith("combo/") && !unavailableProviders.has(model.provider))
    .map(model => model.namespaced))];
  const options = [
    { value: "", label: t("compactionRecovery.chooseModel"), disabled: true },
    ...choices.map(value => ({ value, label: formatNamespacedModelId(value, t) })),
    ...(draft.model && !choices.includes(draft.model)
      ? [{ value: draft.model, label: t("compactionRecovery.savedModel", { model: draft.model }), disabled: true }]
      : []),
  ];
  const busy = status === "loading" || status === "saving";
  const disabled = readOnly || busy || saved === undefined;
  const changed = draft.enabled !== (saved?.enabled ?? false) || draft.model !== (saved?.model ?? "")
    || (draft.allowDevinInvalidArgument ?? false) !== (saved?.allowDevinInvalidArgument ?? false);
  const activating = draft.enabled && (!saved?.enabled || draft.model !== saved.model);
  const missingTarget = !draft.model || (activating && !choices.includes(draft.model));
  const update = (value: Partial<Setting>) => {
    setDraft(current => ({ ...current, ...value }));
    setStatus("ready");
  };

  return <section className="panel" aria-labelledby="compaction-recovery-title" aria-busy={busy}>
    <div className="font-semibold" id="compaction-recovery-title">{t("compactionRecovery.title")}</div>
    <p className="muted setting-hint">{t("compactionRecovery.description")}</p>
    <Switch on={draft.enabled} disabled={disabled} label={t("compactionRecovery.enabled")} showLabel
      onClick={() => { update({ enabled: !draft.enabled }); }} />
    <div className="dash-delegation-controls compaction-routing-controls">
      <div className="compaction-field">
        <label className="field-label" htmlFor="compaction-recovery-model">{t("compactionRecovery.model")}</label>
        <Select id="compaction-recovery-model" value={draft.model} options={options} disabled={disabled}
          label={t("compactionRecovery.model")} onChange={model => { update({ model }); }} />
      </div>
      <Switch on={draft.allowDevinInvalidArgument === true} disabled={disabled || !draft.enabled}
        label={t("compactionRecovery.allowDevinInvalidArgument")} showLabel
        onClick={() => { update({ allowDevinInvalidArgument: !draft.allowDevinInvalidArgument }); }} />
      <button type="button" className="btn btn-primary btn-sm" disabled={disabled || !changed || missingTarget}
        onClick={() => { void request(draft); }}>{status === "saving" ? t("common.saving") : t("common.save")}</button>
    </div>
    {draft.enabled && <p className="muted setting-hint">{t("compactionRecovery.dataNotice")}</p>}
    {status === "loadFailed" && <div className="notice notice-err" role="alert">{t("compactionRouting.loadFailed")} <button type="button" className="btn btn-ghost btn-sm" onClick={() => { void request(); }}>{t("common.retry")}</button></div>}
    {status === "saveFailed" && <div className="notice notice-err" role="alert">{t("compactionRouting.saveFailed")}</div>}
    {status === "saved" && <div className="muted setting-hint" role="status">{t("compactionRouting.saved")}</div>}
  </section>;
}
