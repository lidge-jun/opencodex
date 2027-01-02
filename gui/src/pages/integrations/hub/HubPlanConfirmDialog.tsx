import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useManagedDialog } from "../../../components/shared/use-managed-dialog";
import { Button } from "../../../components/ui-v2/button";
import {
  HubApiError,
  applyHubReconcileApi,
  planHubReconcileApi,
  type HubApplyResultView,
  type HubItemView,
  type HubReconcilePlanView,
} from "../../../hub-api";
import { useT } from "../../../i18n/translation-context";
import { Notice } from "../../../ui";
import { HubPlanActionBadge, HubTargetStateBadge } from "./HubTargetStateBadge";
import { planHasExecutableChange, planRequiresAttention, trapDialogTabKey } from "./hub-target-state";

function HubPlanItemsSection({
  plan,
  hasPreservedOrAttention,
  hasRecovering,
  missingCount,
}: {
  readonly plan: HubReconcilePlanView;
  readonly hasPreservedOrAttention: boolean;
  readonly hasRecovering: boolean;
  readonly missingCount: number;
}) {
  const t = useT();
  const hasExecutable = planHasExecutableChange(plan.items.map(entry => entry.action));
  return (
    <div className="flex flex-col gap-3">
      {hasPreservedOrAttention && <Notice tone="warn">{t("clientHubPlan.preservedNotice")}</Notice>}
      {hasRecovering && <Notice tone="err" role="alert">{t("clientHubPlan.recoverBlockedNotice")}</Notice>}
      {missingCount > 0 && (
        <Notice tone="err" role="alert">
          {t("clientHubPlan.missingSecrets", { count: String(missingCount) })}
        </Notice>
      )}
      <div className="flex flex-wrap items-center gap-2 text-xs text-fg-muted">
        <span>{t("clientHubPlan.fingerprint")}</span>
        <code className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px] text-fg">
          {plan.planFingerprint.slice(0, 16)}
        </code>
      </div>
      {plan.items.length === 0 ? (
        <p className="m-0 text-[13px] text-fg-muted">{t("clientHubPlan.noExecutableChanges")}</p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {plan.items.map(entry => (
            <li
              key={`${entry.itemId}:${entry.clientId}:${entry.profileId}:${entry.targetPath}:${entry.targetKey}`}
              className="flex flex-col gap-1.5 rounded-[10px] bg-surface p-3 ring-1 ring-inset ring-line"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <code className="font-mono text-xs font-medium text-fg">{`${entry.clientId}/${entry.profileId}`}</code>
                <div className="flex flex-wrap items-center gap-1.5">
                  <HubTargetStateBadge state={entry.classifiedState} />
                  <HubPlanActionBadge action={entry.action} />
                </div>
              </div>
              <code className="break-all font-mono text-[11px] text-fg-muted">{entry.targetPath}</code>
              {entry.shadowedByPath && (
                <p className="m-0 text-xs text-warning">
                  {t("clientHubPlan.shadowedBy", { path: entry.shadowedByPath })}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
      {plan.items.length > 0 && !hasExecutable && (
        <p className="m-0 text-[13px] text-fg-muted">{t("clientHubPlan.noExecutableChanges")}</p>
      )}
    </div>
  );
}

export default function HubPlanConfirmDialog({
  apiBase,
  item,
  desiredEnabled,
  onApplied,
  onClose,
}: {
  readonly apiBase: string;
  readonly item: HubItemView;
  readonly desiredEnabled: boolean;
  readonly onApplied: (result: HubApplyResultView) => void;
  readonly onClose: () => void;
}) {
  const t = useT();
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const generationRef = useRef(0);
  const mountedRef = useRef(true);
  const onCloseRef = useRef(onClose);
  const onAppliedRef = useRef(onApplied);

  const [plan, setPlan] = useState<HubReconcilePlanView | null>(null);
  const [loading, setLoading] = useState(true);
  const [applying, setApplying] = useState(false);
  const [stale, setStale] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    onCloseRef.current = onClose;
    onAppliedRef.current = onApplied;
  }, [onApplied, onClose]);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useManagedDialog(dialogRef, closeRef);

  const fetchPlan = useCallback(async (markStale = false) => {
    const controller = new AbortController();
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    abortRef.current?.abort();
    abortRef.current = controller;
    setLoading(true);
    setErrorText(null);
    if (!markStale) setStale(false);
    try {
      const next = await planHubReconcileApi(
        apiBase,
        { itemIds: [item.id], desiredEnabled },
        controller.signal,
      );
      if (controller.signal.aborted || !mountedRef.current || generation !== generationRef.current) return;
      setPlan(next);
      if (markStale) setStale(true);
    } catch (error) {
      if (controller.signal.aborted || !mountedRef.current || generation !== generationRef.current) return;
      setPlan(null);
      setErrorText(error instanceof HubApiError ? error.message : t("clientHubPlan.loadError"));
    } finally {
      if (!controller.signal.aborted && mountedRef.current && generation === generationRef.current) {
        abortRef.current = null;
        setLoading(false);
      }
    }
  }, [apiBase, desiredEnabled, item.id, t]);

  useEffect(() => {
    const timer = window.setTimeout(() => { void fetchPlan(false); }, 0);
    return () => {
      window.clearTimeout(timer);
      generationRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [fetchPlan]);

  const dismiss = useCallback(() => {
    if (applying) return;
    generationRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    onCloseRef.current();
  }, [applying]);

  const handleDialogKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    if (event.defaultPrevented) return;
    if (event.key === "Escape") {
      event.preventDefault();
      dismiss();
      return;
    }
    trapDialogTabKey(event, cardRef.current);
  };

  const missingRefs = plan
    ? [...new Set(plan.items.flatMap(entry => entry.missingSecretRefs))]
    : [];
  const hasRecovering = plan ? plan.items.some(entry => entry.action === "recover") : false;
  const hasPreservedOrAttention = plan
    ? plan.items.some(entry => planRequiresAttention(entry.action, entry.classifiedState))
    : false;
  const canApply = Boolean(
    plan
    && !loading
    && !applying
    && missingRefs.length === 0
    && !hasRecovering
    && planHasExecutableChange(plan.items.map(entry => entry.action)),
  );

  const submitApply = async () => {
    if (!plan || !canApply) return;
    setApplying(true);
    setErrorText(null);
    try {
      const outcome = await applyHubReconcileApi(apiBase, {
        itemIds: [item.id],
        desiredEnabled,
        planFingerprint: plan.planFingerprint,
      });
      if (!mountedRef.current) return;
      onAppliedRef.current(outcome);
      onCloseRef.current();
    } catch (error) {
      if (!mountedRef.current) return;
      if (error instanceof HubApiError && error.code === "HUB_PLAN_FINGERPRINT_MISMATCH") {
        setApplying(false);
        await fetchPlan(true);
        return;
      }
      if (error instanceof HubApiError && error.code === "HUB_MISSING_SECRET_REF") {
        setApplying(false);
        await fetchPlan(false);
        return;
      }
      setErrorText(error instanceof HubApiError ? error.message : t("clientHubPlan.loadError"));
      setApplying(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="modal-overlay"
      aria-labelledby={titleId}
      aria-busy={loading || applying}
      onCancel={event => { event.preventDefault(); dismiss(); }}
      onKeyDown={handleDialogKeyDown}
    >
      <button
        type="button"
        className="modal-backdrop-dismiss"
        aria-label={t("common.close")}
        tabIndex={-1}
        onClick={dismiss}
      />
      <div ref={cardRef} className="modal-card ui-v2 flex max-w-2xl flex-col gap-3" role="document">
        <div className="modal-head mb-0">
          <h3 id={titleId} className="m-0 text-base font-semibold text-fg">
            {t(desiredEnabled ? "clientHubPlan.titleEnable" : "clientHubPlan.titleDisable", { name: item.name })}
          </h3>
          <Button ref={closeRef} variant="ghost" size="sm" onClick={dismiss} disabled={applying}>
            {t("common.close")}
          </Button>
        </div>

        <div role="status" aria-live="polite" aria-atomic="true" className="flex flex-col gap-2">
          {loading && <p className="m-0 text-[13px] text-fg-muted">{t("clientHubPlan.loading")}</p>}
          {applying && <p className="m-0 text-[13px] text-fg-muted">{t("clientHubPlan.applying")}</p>}
        </div>

        {stale && <Notice tone="warn" role="alert">{t("clientHubPlan.stale")}</Notice>}
        {errorText && <Notice tone="err" role="alert">{errorText}</Notice>}

        {plan && !loading && (
          <HubPlanItemsSection
            plan={plan}
            hasPreservedOrAttention={hasPreservedOrAttention}
            hasRecovering={hasRecovering}
            missingCount={missingRefs.length}
          />
        )}

        <div className="modal-actions mt-1 flex justify-end gap-2">
          <Button variant="outline" onClick={dismiss} disabled={applying}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" onClick={() => void submitApply()} disabled={!canApply}>
            {applying ? t("clientHubPlan.applying") : t("clientHubPlan.confirmApply")}
          </Button>
        </div>
      </div>
    </dialog>
  );
}
