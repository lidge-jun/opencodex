import { useEffect, useEffectEvent, useRef, useState } from "react";
import { isCanonicalOpenAiForwardProvider } from "../../../src/providers/openai-forward-destination";
import { withFetchDeadline } from "../bounded-fetch";
import { parseComboList } from "../combo-workspace-data";
import { useT, type TFn } from "../i18n/translation-context";
import { requireJson, type ModelInfo, type ProviderInfo } from "../pages/dashboard-settings";
import { formatNamespacedModelId } from "../provider-icons";
import { Select, Switch } from "../ui";

type Setting = { enabled: boolean; model: string; allowDevinInvalidArgument?: boolean };
type SaveAttempt = { setting: Setting; revision?: string; completed: boolean; maySend: boolean };
type Props = { apiBase: string; models: ModelInfo[]; providers: ProviderInfo[]; readOnly?: boolean };
const DEFAULT_DRAFT: Setting = { enabled: false, model: "" };
type Status = "loading" | "ready" | "loadFailed" | "unsupported" | "saving" | "verifying"
  | "verificationFailed" | "retryable" | "saveFailed" | "saved";

function sameSetting(left: Setting, right: Setting | null): boolean {
  const baseline = right ?? DEFAULT_DRAFT;
  return left.enabled === baseline.enabled && left.model === baseline.model
    && (left.allowDevinInvalidArgument ?? false) === (baseline.allowDevinInvalidArgument ?? false);
}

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

function recoveryModelOptions(
  models: ModelInfo[],
  providers: ProviderInfo[],
  comboModels: ReadonlySet<string> | null,
  draft: Setting,
  t: TFn,
) {
  const unavailableProviders = new Set(providers.filter(provider => provider.disabled || provider.nativeOnlyCompaction
    || isCanonicalOpenAiForwardProvider(provider)).map(provider => provider.name));
  const physicalComboProvider = comboModels?.size === 0 && providers.some(provider => provider.name === "combo");
  const catalogCombos = new Set(models.filter(model => model.provider === "combo"
    && !(physicalComboProvider && model.namespaced.startsWith("combo/"))).map(model => model.namespaced));
  const resolvesToCombo = (selector: string) => comboModels?.has(selector) || catalogCombos.has(selector)
    || (!physicalComboProvider && selector.startsWith("combo/"));
  const redirectedModels = new Set(models.filter(model => model.compactionRecoveryRedirected).map(model => model.namespaced));
  const choices = comboModels === null ? [] : [...new Set(models.filter(model => !model.native && !model.disabled
    && !resolvesToCombo(model.namespaced) && !redirectedModels.has(model.namespaced) && !unavailableProviders.has(model.provider))
    .map(model => model.namespaced))];
  const options = [
    { value: "", label: t("compactionRecovery.chooseModel"), disabled: true },
    ...choices.map(value => ({ value, label: formatNamespacedModelId(value, t) })),
    ...(draft.model && !choices.includes(draft.model)
      ? [{ value: draft.model, label: t("compactionRecovery.savedModel", { model: draft.model }), disabled: true }]
      : []),
  ];
  const skipsRecovery = (model: string) => resolvesToCombo(model) || redirectedModels.has(model);
  return { choices, options, skipsRecovery };
}

function CompactionRecoveryControls({ apiBase, models, providers, readOnly }: Props) {
  const t = useT();
  const [saved, setSaved] = useState<Setting | null>();
  const [draft, setDraft] = useState(DEFAULT_DRAFT);
  const [status, setStatus] = useState<Status>("loading");
  const [comboModels, setComboModels] = useState<ReadonlySet<string> | null>(null);
  const [comboLoadFailed, setComboLoadFailed] = useState(false);
  const comboRead = useRef<AbortController | null>(null);
  const pending = useRef<AbortController | null>(null);
  const [unconfirmed, setUnconfirmed] = useState<SaveAttempt | null>(null);
  const savedRevision = useRef<string | undefined>(undefined);

  async function loadCombos() {
    if (readOnly || comboRead.current) return;
    const controller = new AbortController();
    comboRead.current = controller;
    setComboLoadFailed(false);
    try {
      // The model catalog can omit unservable combos while their aliases still route.
      const combos = await withFetchDeadline(15_000, controller.signal, async signal => {
        const response = await fetch(`${apiBase}/api/combos`, { signal, cache: "no-store" });
        const payload = await requireJson<{ combos?: unknown }>(response);
        const combos = parseComboList(payload);
        if (!Array.isArray(payload?.combos) || combos.length !== payload.combos.length) throw new Error("invalid combo list");
        return new Set(combos.map(combo => combo.model));
      });
      if (comboRead.current === controller) setComboModels(combos);
    } catch {
      if (comboRead.current === controller) setComboLoadFailed(true);
    } finally {
      if (comboRead.current === controller) comboRead.current = null;
    }
  }

  async function request(action: "load" | "verify" | Setting) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    const getSetting = (attempt?: SaveAttempt) => withFetchDeadline(15_000, controller.signal, async signal => {
      const response = await fetch(`${apiBase}/api/settings`, {
        signal,
        ...(attempt ? {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ compactionRecovery: attempt.setting, expectedCompactionRecoveryRevision: attempt.revision }),
        } : { cache: "no-store" }),
      });
      if (attempt && !response.ok) {
        const failure = await response.json().catch(() => null);
        // The settings handler has finished on validation/auth rejection or its own write error.
        // An intermediary timeout can arrive while the handler is still running.
        attempt.completed = [400, 401, 403].includes(response.status)
          || (response.status === 500 && failure?.code === "write_failed");
        throw new Error("recovery settings request failed");
      }
      const payload = await requireJson<{ compactionRecovery?: unknown; compactionRecoveryRevision?: unknown }>(response);
      const revision = payload.compactionRecoveryRevision;
      return { value: readSetting(payload), revision: typeof revision === "string" && revision.length ? revision : undefined };
    });
    const verify = async (attempt: SaveAttempt) => {
      setStatus("verifying");
      const completedBeforeRead = attempt.completed;
      try {
        const { value, revision } = await getSetting();
        if (pending.current !== controller) return;
        if (value === undefined) throw new Error("missing compaction recovery readback");
        const matches = sameSetting(attempt.setting, value);
        if (attempt.revision && revision === attempt.revision) {
          // Either pending PUT can win, but the server accepts only one at this revision.
          // An explicit save can also fence the earlier PUT by keeping the old value.
          setStatus("retryable");
          return;
        }
        const superseded = attempt.revision && revision && revision !== attempt.revision;
        if (!superseded && !matches && !completedBeforeRead) {
          setStatus("verificationFailed");
          return;
        }
        setUnconfirmed(null);
        // Compare against the server without overwriting edits made during readback.
        setSaved(value);
        savedRevision.current = revision;
        setStatus(matches ? "saved" : "saveFailed");
      } catch {
        if (pending.current === controller) setStatus("verificationFailed");
      }
    };
    try {
      if (action === "verify") {
        if (unconfirmed) await verify(unconfirmed);
        return;
      }
      if (action === "load") {
        setStatus("loading");
        try {
          const { value, revision } = await getSetting();
          if (pending.current !== controller) return;
          if (value === undefined) {
            setStatus("unsupported");
            return;
          }
          setUnconfirmed(null);
          setSaved(value);
          savedRevision.current = revision;
          setDraft(value ?? DEFAULT_DRAFT);
          setStatus("ready");
          void loadCombos();
        } catch {
          if (pending.current === controller) setStatus("loadFailed");
        }
        return;
      }
      setStatus("saving");
      const attempt: SaveAttempt = {
        setting: action, revision: savedRevision.current, completed: false,
        maySend: Boolean(unconfirmed?.maySend || showsDataNotice(action)),
      };
      try {
        const { value, revision } = await getSetting(attempt);
        if (pending.current !== controller) return;
        if (value === undefined) throw new Error("missing compaction recovery save response");
        setUnconfirmed(null);
        savedRevision.current = revision;
        setSaved(value);
        if (sameSetting(action, value)) {
          setDraft(value ?? DEFAULT_DRAFT);
          setStatus("saved");
        } else {
          setStatus("saveFailed");
        }
      } catch {
        if (pending.current !== controller) return;
        const uncertain = { ...attempt };
        setUnconfirmed(uncertain);
        await verify(uncertain);
      }
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  }

  const loadOnEffect = useEffectEvent(() => { void request("load"); });
  useEffect(() => {
    const timer = window.setTimeout(() => { loadOnEffect(); }, 0);
    return () => {
      window.clearTimeout(timer);
      pending.current?.abort();
      pending.current = null;
      comboRead.current?.abort();
      comboRead.current = null;
    };
  }, [apiBase, readOnly]);

  if (status === "unsupported") return null;

  const { choices, options, skipsRecovery } = recoveryModelOptions(models, providers, comboModels, draft, t);
  const busy = status === "loading" || status === "saving" || status === "verifying";
  const disabled = readOnly || status === "loading" || status === "loadFailed" || status === "saving" || saved === undefined;
  const changed = !sameSetting(draft, saved ?? null);
  const retryable = status === "retryable";
  const activating = draft.enabled && (!saved?.enabled || draft.model !== saved.model);
  const showsDataNotice = (setting?: Setting | null) => setting?.enabled && setting.model && !skipsRecovery(setting.model);
  const missingTarget = !draft.model || (draft.enabled && (comboModels === null || skipsRecovery(draft.model)))
    || (activating && !choices.includes(draft.model));
  const update = (value: Partial<Setting>) => {
    setDraft(current => ({ ...current, ...value }));
    setStatus(current => current === "saved" || current === "saveFailed" ? "ready" : current);
  };

  return <section className="panel compaction-recovery-panel" aria-labelledby="compaction-recovery-title" aria-busy={busy}>
    <div className="font-semibold" id="compaction-recovery-title">{t("compactionRecovery.title")}</div>
    <p className="muted setting-hint">{t("compactionRecovery.description")}</p>
    <div className="compaction-recovery-body">
      <Switch on={draft.enabled} disabled={disabled} label={t("compactionRecovery.enabled")} showLabel
        onClick={() => { update({ enabled: !draft.enabled }); }} />
      <div className="compaction-recovery-controls">
        <div className="compaction-field">
          <label className="field-label" htmlFor="compaction-recovery-model">{t("compactionRecovery.model")}</label>
          <Select id="compaction-recovery-model" value={draft.model} options={options} disabled={disabled || comboModels === null}
            label={t("compactionRecovery.model")} onChange={model => { update({ model }); }} />
        </div>
        <Switch on={draft.allowDevinInvalidArgument === true} disabled={disabled || !draft.enabled}
          label={t("compactionRecovery.allowDevinInvalidArgument")} showLabel
          onClick={() => { update({ allowDevinInvalidArgument: !draft.allowDevinInvalidArgument }); }} />
        <button type="button" className="btn btn-primary btn-sm compaction-recovery-save" disabled={disabled || busy || status === "verificationFailed" || (!changed && !retryable) || missingTarget}
          onClick={() => { void request(draft); }}>{status === "saving" ? t("common.saving") : t("common.save")}</button>
      </div>
    </div>
    {(unconfirmed?.maySend || showsDataNotice(saved) || showsDataNotice(draft)) && <p className="muted setting-hint">{t("compactionRecovery.dataNotice")}</p>}
    {(status === "loadFailed" || status === "verificationFailed" || retryable) && <div className="notice notice-err" role="alert">
      {t(retryable ? "compactionRecovery.saveRetryable" : status === "verificationFailed" ? "compactionRecovery.saveUnconfirmed" : "compactionRouting.loadFailed")}{" "}
      <button type="button" className="btn btn-ghost btn-sm" onClick={() => { void request(status === "loadFailed" ? "load" : "verify"); }}>{t("common.retry")}</button>
    </div>}
    {comboLoadFailed && <div className="notice notice-err" role="alert">{t("pws.firstResponse.modelsFailed")} <button type="button" className="btn btn-ghost btn-sm" onClick={() => { void loadCombos(); }}>{t("models.settingsReload")}</button></div>}
    {status === "saveFailed" && <div className="notice notice-err" role="alert">{t("compactionRouting.saveFailed")}</div>}
    {status === "saved" && !changed && <div className="muted setting-hint" role="status">{t("compactionRouting.saved")}</div>}
  </section>;
}
