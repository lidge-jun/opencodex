import { ComboPolicyFields } from "./combo-workspace-policies";
import { useCallback, useMemo, useRef, useState } from "react";
import { RetryNotice } from "./shared/FeedbackBanner";
import { useManagedDialog } from "./shared/use-managed-dialog";
import {
  type ComboItem,
  type ProviderQuotaStates,
  comboQuotaState,
  comboPublicModelId,
  emptyDraft,
  comboDefaultEfforts,
  validateComboDraft,
} from "../combo-workspace-data";
import { IconX } from "../icons";
import { useT } from "../i18n/translation-context";
import { Notice } from "../ui";
import type { ModelOption, ProviderOption } from "./combo-workspace-types";
import { ComboCapabilities, EffortSelect } from "./combo-workspace-controls";
import { ComboRoutingEditor } from "./combo-workspace-fallback";
import { ComboJevDecisionSection } from "./combo-workspace-jev-decision";
import { clampedNumberInput, comboDraftErrorText } from "./combo-draft";
import type { JevDecisionRow } from "../jev-decision-service";

/** Stable default so an omitted combo list does not change identity every render. */
const NO_COMBOS: readonly ComboItem[] = [];

export function AddComboModal({
  apiBase,
  routingRevision,
  combos = NO_COMBOS,
  existingIds,
  existingAliases,
  providerMap,
  providerQuotaStates,
  providers,
  accountNamespaces,
  models,
  capabilityModels = models,
  initialDraft,
  onClose,
  onSubmit,
  mutationBlocked = false,
  blockedMessage,
  onVerify,
}: {
  apiBase?: string;
  routingRevision?: string;
  /** Existing combos; a JEV decision model may not name the new combo or any JEV combo. */
  combos?: readonly ComboItem[];
  existingIds: string[];
  existingAliases: string[];
  providerMap: Readonly<Record<string, JevDecisionRow>>;
  providerQuotaStates: ProviderQuotaStates;
  providers: ProviderOption[];
  accountNamespaces?: string[];
  models: ModelOption[];
  capabilityModels?: ModelOption[];
  initialDraft?: ComboItem;
  onClose: () => void;
  onSubmit: (item: ComboItem) => Promise<{ ok: boolean; error?: string }>;
  mutationBlocked?: boolean;
  blockedMessage?: string;
  /** Ends the block. The page offers this as well, but an open dialog covers the page. */
  onVerify?: () => void | Promise<void>;
}) {
  const t = useT();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState<ComboItem>(() => initialDraft
    ? { ...initialDraft, targets: initialDraft.targets.map(target => ({ ...target })) }
    : emptyDraft());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [verifying, setVerifying] = useState(false);
  const effortMap = useMemo(() => {
    const map = new Map<string, string[] | undefined>();
    for (const model of capabilityModels) {
      map.set(`${model.provider}/${model.id}`, model.reasoningEfforts);
    }
    return map;
  }, [capabilityModels]);
  const allowedEfforts = comboDefaultEfforts(draft, effortMap);
  const unionEffort = draft.capabilityPolicy === "union" && draft.reasoningEffortMode === "adaptive";
  const allTargetsExhausted = comboQuotaState(draft.targets, providerQuotaStates, providerMap) === "exhausted";
  const isJevPreset = initialDraft?.strategy === "jev";
  const jevCollision = isJevPreset && (
    existingIds.includes(draft.id.trim())
    || (!!draft.alias?.trim() && existingAliases.includes(draft.alias.trim()))
  );

  const idInputRef = useRef<HTMLInputElement>(null);

  useManagedDialog(dialogRef, idInputRef);

  const requestClose = useCallback(() => {
    if (!busy) onClose();
  }, [busy, onClose]);

  const handleCancel = useCallback((e: React.SyntheticEvent) => {
    e.preventDefault();
    requestClose();
  }, [requestClose]);

  const submit = async () => {
    const code = validateComboDraft(draft, {
      existingIds,
      existingAliases,
      combos,
      isCreate: true,
      providers: providerMap,
    });
    if (code) {
      setError(comboDraftErrorText(t, code, draft, providerMap));
      return;
    }
    setBusy(true);
    setError("");
    const id = draft.id.trim();
    const alias = draft.alias?.trim() || null;
    try {
      const res = await onSubmit({ ...draft, id, alias, model: comboPublicModelId(id, alias) });
      if (!res.ok) {
        setError(res.error || t("cws.saveFailed"));
        return;
      }
    } finally {
      setBusy(false);
    }
  };

  const verify = async () => {
    if (!onVerify) return;
    setVerifying(true);
    setError("");
    await onVerify();
    setVerifying(false);
  };

  return (
    <dialog
      ref={dialogRef}
      className="modal-overlay"
      data-combo-preset={isJevPreset ? "jev-auto" : undefined}
      aria-labelledby="cwi-add-title"
      onCancel={handleCancel}
    >
      <button type="button" className="modal-backdrop-dismiss" aria-label={t("common.close")} tabIndex={-1} onClick={requestClose} />
      <div className="modal-card cwi-combo-modal" onClick={(e) => e.stopPropagation()}>
        <div className="row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
          <h3 id="cwi-add-title" style={{ margin: 0 }}>{t("cws.addTitle")}</h3>
          <button type="button" className="btn btn-ghost btn-sm" onClick={requestClose} disabled={busy} aria-label={t("common.close")}>
            <IconX width={16} height={16} />
          </button>
        </div>
        <p className="muted" style={{ marginTop: 0, maxWidth: "62ch", overflowWrap: "anywhere" }}>
          {isJevPreset ? t("cws.jev.setupHint") : t("cws.addSubtitle")}
        </p>
        {mutationBlocked && onVerify && (
          <RetryNotice tone="warn" message={blockedMessage} onRetry={() => { void verify(); }} retryDisabled={busy || verifying} />
        )}
        {error && !(mutationBlocked && error === t("cws.saveOutcomeUnknown")) && <Notice tone="err">{error}</Notice>}
        {jevCollision && <Notice tone="err">{t("cws.jev.exists")}</Notice>}
        {allTargetsExhausted && (
          <div className="cwi-quota-banner" role="status" aria-live="polite">
            {t("cws.quota.allExhausted")}
          </div>
        )}
        <div className="cwi-modal-form">
          <div className="cwi-field">
            <label htmlFor="cwi-new-id">{t("cws.field.id")}</label>
            <input
              ref={idInputRef}
              id="cwi-new-id"
              className="input mono"
              value={draft.id}
              disabled={busy}
              onChange={(e) => setDraft((d) => ({
                ...d,
                id: e.target.value,
                model: comboPublicModelId(e.target.value, d.alias),
              }))}
            />
            <p className="muted" style={{ fontSize: 12, margin: "8px 0 0" }}>
              {t("cws.field.idInternalHint")}
            </p>
          </div>
          <ComboRoutingEditor
            apiBase={apiBase}
            routingRevision={routingRevision}
            draft={draft}
            providers={providers}
            models={models}
            capabilityModels={capabilityModels}
            providerQuotaStates={providerQuotaStates}
            disabled={busy}
            inDialog
            offerSubscriptionsOnly={initialDraft?.quotaOnlyFallback === true}
            onChange={(patch) => setDraft((d) => ({ ...d, ...patch }))}
          />
          <div className="cwi-field">
            <label htmlFor="cwi-new-alias">{t("cws.field.alias")}</label>
            <input
              id="cwi-new-alias"
              className="input mono"
              value={draft.alias ?? ""}
              placeholder={t("cws.field.aliasPlaceholder")}
              disabled={busy}
              onChange={(e) => setDraft((d) => ({
                ...d,
                alias: e.target.value.trim() ? e.target.value : null,
                model: comboPublicModelId(d.id, e.target.value),
              }))}
            />
            <p className="muted" style={{ fontSize: 12, margin: "8px 0 0" }}>
              {t("cws.field.aliasHint")}
            </p>
            <p className="muted" style={{ fontSize: 12, margin: "8px 0 0" }}>
              {t("cws.field.idHint", {
                model: draft.id.trim() ? comboPublicModelId(draft.id, draft.alias) : "…",
              })}
            </p>
          </div>
          {draft.strategy === "jev" && (
            <ComboJevDecisionSection
              accountNamespaces={accountNamespaces}
              idPrefix="cwi-new"
              apiBase={apiBase}
              combo={draft}
              combos={combos}
              providers={providers}
              models={models}
              decisionProvider={draft.decisionProvider ?? null}
              decisionModel={draft.decisionModel ?? null}
              decisionTimeoutMs={draft.decisionTimeoutMs ?? null}
              sessionPin={draft.sessionPin}
              disabled={busy}
              onChange={(patch) => setDraft((d) => ({ ...d, ...patch }))}
            />
          )}
          <div className="cwi-field">
            <label htmlFor="cwi-new-effort">{t("cws.field.defaultEffort")}</label>
            <EffortSelect
              id="cwi-new-effort"
              value={draft.defaultEffort}
              disabled={busy}
              allowedEfforts={allowedEfforts}
              unionEffort={unionEffort}
              onChange={(defaultEffort) => setDraft((d) => ({ ...d, defaultEffort }))}
            />
            <p className="muted" style={{ fontSize: 12, margin: "8px 0 0" }}>
              {t(unionEffort ? "cws.policy.unionEfforts" : "cws.field.defaultEffortHint")}
            </p>
          </div>
          {draft.strategy === "round-robin" && (
            <div className="cwi-field">
              <label htmlFor="cwi-new-sticky">{t("cws.field.stickyLimit")}</label>
              <input
                id="cwi-new-sticky"
                className="input mono"
                type="number"
                min={1}
                max={100}
                value={draft.stickyLimit}
                disabled={busy}
                onChange={(e) => {
                  const stickyLimit = clampedNumberInput(e.target.value, 1, 100);
                  if (stickyLimit === undefined) return;
                  setDraft((d) => ({ ...d, stickyLimit }));
                }}
              />
              <p className="muted" style={{ fontSize: 12, margin: "8px 0 0" }}>
                {t("cws.field.stickyLimitHint")}
              </p>
            </div>
          )}
          <ComboCapabilities
            targets={draft.targets}
            models={capabilityModels}
            capabilityPolicy={draft.capabilityPolicy}
            imageInput={draft.imageInput ?? "auto"}
            reasoningEffortMode={draft.reasoningEffortMode ?? "strict"}
            disabled={busy}
            onChange={(patch) => setDraft((d) => ({ ...d, ...patch }))}
          />
          <ComboPolicyFields draft={draft} disabled={busy} inDialog
            onChange={(patch) => setDraft((d) => ({ ...d, ...patch }))} />
        </div>
        <div className="cwi-modal-actions">
          <button type="button" className="btn btn-ghost" onClick={requestClose} disabled={busy}>{t("common.cancel")}</button>
          <button type="button" className="btn btn-primary" onClick={() => { void submit(); }} disabled={mutationBlocked || busy || allTargetsExhausted || jevCollision}>
            {busy ? t("common.saving") : t("cws.create")}
          </button>
        </div>
      </div>
    </dialog>
  );
}
