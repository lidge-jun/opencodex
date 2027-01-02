import { useEffect, useState } from "react";
import type { TFn } from "../../i18n/translation-context";
import { IconPencil } from "../../icons";
import {
  CAP_OPTION_SET,
  CAP_OPTIONS,
  CUSTOM_OPTION,
  fmtK,
  THREAD_OPTION_SET,
  THREAD_OPTIONS,
  type V2Status,
} from "../../pages/model-options";
import { InfoHint } from "../../pages/models-settings-panel";
import { Select, Switch } from "../../ui";

interface ModelsV2ThreadsRowProps {
  v2: V2Status;
  v2ThreadsChildren: number | null;
  v2Busy: boolean;
  v2Note: string;
  t: TFn;
  onApplyThreads: (value: number) => Promise<boolean>;
}

export function ModelsV2ThreadsRow({
  v2,
  v2ThreadsChildren,
  v2Busy,
  v2Note,
  t,
  onApplyThreads,
}: ModelsV2ThreadsRowProps) {
  const [threadsCustom, setThreadsCustom] = useState("");
  const [showThreadsCustom, setShowThreadsCustom] = useState(false);

  const onSelectThreads = (raw: string) => {
    if (raw === CUSTOM_OPTION) {
      setShowThreadsCustom(true);
      setThreadsCustom(String(v2ThreadsChildren ?? ""));
      return;
    }
    setShowThreadsCustom(false);
    void onApplyThreads(Number(raw));
  };

  const applyCustomThreads = () => {
    void onApplyThreads(Number(threadsCustom.replace(/[_,\s]/g, ""))).then(applied => {
      if (applied) setShowThreadsCustom(false);
    });
  };

  return (
    <div className="models-v2-detail-row row">
      <span className="muted text-control">{t("models.v2ThreadsLabel")}</span>
      <Select
        value={showThreadsCustom
          ? CUSTOM_OPTION
          : (v2ThreadsChildren !== null
            ? (THREAD_OPTION_SET.has(v2ThreadsChildren) ? String(v2ThreadsChildren) : CUSTOM_OPTION)
            : "")}
        options={[
          ...(v2ThreadsChildren === null
            ? [{ value: "", label: t("models.v2ThreadsDefault") }] : []),
          ...(v2ThreadsChildren !== null && !THREAD_OPTION_SET.has(v2ThreadsChildren) && !showThreadsCustom
            ? [{ value: CUSTOM_OPTION, label: String(v2ThreadsChildren) }] : []),
          ...THREAD_OPTIONS.map(v => ({ value: String(v), label: String(v) })),
          { value: CUSTOM_OPTION, label: t("models.custom") },
        ]}
        onChange={onSelectThreads}
        disabled={v2Busy}
        label={t("models.v2ThreadsLabel")}
      />
      {showThreadsCustom && (
        <>
          <input
            className="input"
            style={{ width: 100 }}
            inputMode="numeric"
            value={threadsCustom}
            onChange={event => setThreadsCustom(event.target.value)}
            onKeyDown={event => { if (event.key === "Enter") applyCustomThreads(); }}
            disabled={v2Busy}
            aria-label={t("models.v2ThreadsLabel")}
          />
          <button type="button" className="btn btn-sm" disabled={v2Busy} onClick={applyCustomThreads}>
            {t("models.v2ThreadsApply")}
          </button>
        </>
      )}
      {v2.enabled && v2.agentsMaxThreadsConflict && (
        <span className="mono text-label" style={{ color: "var(--err, #e5484d)" }}>{t("models.v2Conflict")}</span>
      )}
      {v2Note && <span className="muted text-label">{v2Note}</span>}
      {v2.plaintextAgentMessagesEnabled === true && <span className="muted text-label">{t("models.v2PlaintextOn")}</span>}
    </div>
  );
}

interface ModelsGlobalCapRowProps {
  contextCapValue: number;
  allCapped: boolean;
  busy: boolean;
  t: TFn;
  onSetGlobalCap: (value: number) => void;
  onToggleAll: () => void;
  onInvalidCap: () => void;
}

export function ModelsGlobalCapRow({
  contextCapValue,
  allCapped,
  busy,
  t,
  onSetGlobalCap,
  onToggleAll,
  onInvalidCap,
}: ModelsGlobalCapRowProps) {
  const [customCap, setCustomCap] = useState("");
  const [showCustom, setShowCustom] = useState(false);

  const onSelectCap = (raw: string) => {
    if (raw === CUSTOM_OPTION) {
      setShowCustom(true);
      setCustomCap(String(contextCapValue));
      return;
    }
    setShowCustom(false);
    const value = Number(raw);
    if (Number.isSafeInteger(value) && value > 0 && value !== contextCapValue) onSetGlobalCap(value);
  };

  const applyCustomCap = () => {
    const value = Number(customCap.replace(/[_,\s]/g, ""));
    if (!Number.isSafeInteger(value) || value <= 0) {
      onInvalidCap();
      return;
    }
    setShowCustom(false);
    onSetGlobalCap(value);
  };

  return (
    <div className="row models-cap-row">
      <span className="muted text-control">{t("models.contextCapLabel")}</span>
      <Select
        value={showCustom ? CUSTOM_OPTION : String(contextCapValue)}
        options={[
          ...(!CAP_OPTION_SET.has(contextCapValue) && !showCustom
            ? [{ value: String(contextCapValue), label: fmtK(contextCapValue) }] : []),
          ...CAP_OPTIONS.map(v => ({ value: String(v), label: fmtK(v) })),
          { value: CUSTOM_OPTION, label: t("models.custom") },
        ]}
        onChange={onSelectCap}
        disabled={busy}
        label={t("models.contextCapLabel")}
      />
      {showCustom && (
        <>
          <input
            className="input"
            style={{ width: 160 }}
            inputMode="numeric"
            placeholder={t("models.customPlaceholder")}
            value={customCap}
            onChange={event => setCustomCap(event.target.value)}
            onKeyDown={event => { if (event.key === "Enter") applyCustomCap(); }}
            disabled={busy}
            aria-label={t("models.customPlaceholder")}
          />
          <button type="button" onClick={applyCustomCap} disabled={busy} className="btn btn-ghost btn-sm">
            {t("models.customApply")}
          </button>
        </>
      )}
      <Switch on={allCapped} onClick={onToggleAll} disabled={busy} label={t("models.setAll")} />
      <InfoHint text={t("models.setAllHint", { value: fmtK(contextCapValue) })} />
    </div>
  );
}

interface ModelsAliasesCardProps {
  modelAliases: Record<string, Record<string, { alias: string; source: "user" | "builtin"; stale?: boolean }>>;
  t: TFn;
  onEditModelAlias: (provider: string, model: string) => void;
}

export function ModelsAliasesCard({ modelAliases, t, onEditModelAlias }: ModelsAliasesCardProps) {
  return (
    <div className="card models-aliases-card" aria-label={t("models.aliasesTable")}>
      <div className="row group-head"><strong>{t("models.aliases")}</strong></div>
      {Object.entries(modelAliases).flatMap(([provider, rows]) => Object.entries(rows).map(([model, value]) => (
        <div className="row models-model-row" key={`${provider}/${model}`}>
          <code className="mono text-caption" style={{ flex: 1 }}>{provider}/{model}</code>
          <strong className="mono text-control">{value.alias}</strong>
          <span className="models-chip muted text-caption">
            {value.source === "builtin" ? t("models.aliasAuto") : t("models.aliasUser")}
          </span>
          {value.stale && <span className="badge badge-amber">{t("models.aliasStale")}</span>}
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label={t("models.editModelAlias")}
            onClick={() => onEditModelAlias(provider, model)}
          >
            <IconPencil style={{ width: 13, height: 13 }} />
          </button>
        </div>
      )))}
    </div>
  );
}

export function ModelsV2HelpModal({ t, onClose }: { t: TFn; onClose: () => void }) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div
      className="modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={t("models.v2Label")}
    >
      <button type="button" className="modal-backdrop-dismiss" aria-label={t("common.close")} tabIndex={-1} onClick={onClose} />
      <div className="modal-card">
        <div className="modal-head">
          <h3>{t("models.v2Label")}</h3>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} aria-label={t("common.close")}>
            &times;
          </button>
        </div>
        <div className="modal-desc leading-relaxed" style={{ whiteSpace: "pre-line" }}>
          {t("models.v2Help")}
        </div>
        <div className="models-help-link">
          <a
            className="text-control"
            href="https://opencodex.me/guides/sub-agent-surface/"
            target="_blank"
            rel="noreferrer"
            style={{ color: "var(--accent)" }}
          >
            {t("models.v2DocsLink")}
          </a>
        </div>
        <div className="modal-actions">
          <button type="button" className="btn btn-primary" onClick={onClose}>{t("common.ok")}</button>
        </div>
      </div>
    </div>
  );
}
