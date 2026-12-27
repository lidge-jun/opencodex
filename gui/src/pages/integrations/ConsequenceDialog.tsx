import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useT, type TKey } from "../../i18n/shared";
import { Notice } from "../../ui";
import IntegrationPlanDetails, { type LabeledIntegrationPlan } from "./IntegrationPlanDetails";
import { IntegrationApiError, type IntegrationMutationPlan } from "./integration-api";
import type { PreviewRecovery } from "./preview-recovery";

export interface ConsequenceCopy {
  titleKey: TKey;
  changesKey: TKey;
  breakageKey: TKey;
  undoKey: TKey;
  sideEffectKey?: TKey;
  confirmKey: TKey;
  vars?: Record<string, string>;
}

function CopySlot({ copyKey, vars }: { copyKey: TKey; vars?: Record<string, string> }) {
  const t = useT();
  const text = t(copyKey, vars);
  const path = vars?.path;
  if (!path || !text.includes(path)) return <p>{text}</p>;
  const [before, ...after] = text.split(path);
  return <p>{before}<code>{path}</code>{after.join(path)}</p>;
}

function planHasRollback(plan: IntegrationMutationPlan): boolean {
  return plan.changes.some(change => change.kind === "snapshot" || change.kind === "journal");
}

export default function ConsequenceDialog({
  copy,
  children,
  plan = null,
  plans,
  hasUnboundAction = false,
  planStale = false,
  planLoading = false,
  planFailure = null,
  previewRecovery = null,
  onPreviewRecovery,
  missingStorePath,
  fallbackFocus,
  onConfirm,
  onClose,
}: {
  copy: ConsequenceCopy;
  children?: ReactNode;
  plan?: IntegrationMutationPlan | null;
  plans?: readonly LabeledIntegrationPlan[];
  hasUnboundAction?: boolean;
  planStale?: boolean;
  planLoading?: boolean;
  planFailure?: string | null;
  /**
   * A preview that could not be made for a reason the user can clear by reading
   * the page's data again (no retained model roster). The dialog then shows the
   * reason and one explicit button instead of a failure the user can only stare at.
   */
  previewRecovery?: PreviewRecovery | null;
  onPreviewRecovery?: () => Promise<void> | void;
  /** Passed through to the plan details; see IntegrationPlanDetails. */
  missingStorePath?: string;
  /** Used on close when the original trigger button was removed while the dialog was open. */
  fallbackFocus?: () => HTMLElement | null;
  onConfirm: (plan?: IntegrationMutationPlan) => Promise<void> | void;
  onClose: () => void;
}) {
  const t = useT();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const fallbackFocusRef = useRef(fallbackFocus);
  const closeRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    fallbackFocusRef.current = fallbackFocus;
  }, [fallbackFocus]);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [recovering, setRecovering] = useState(false);
  const [staleOverride, setStaleOverride] = useState<{
    sourceFingerprint: string | null;
    plan: IntegrationMutationPlan;
  } | null>(null);
  const titleId = "integration-consequence-dialog-title";
  const planRequired = plan !== null || planLoading || planFailure !== null || plans !== undefined;
  const activePlan = staleOverride?.sourceFingerprint === (plan?.fingerprint ?? null)
    ? staleOverride.plan
    : plan;
  const stale = staleOverride?.sourceFingerprint === (plan?.fingerprint ?? null);
  const noActionableBulkTarget = plans !== undefined
    && !hasUnboundAction
    && !plans.some(item => item.plan.canApply);
  const showUndo = !planRequired
    || (activePlan ? planHasRollback(activePlan) : plans?.some(item => planHasRollback(item.plan)) === true);
  const dismiss = useCallback(() => {
    if (!pending) onClose();
  }, [onClose, pending]);

  useEffect(() => {
    const dialog = dialogRef.current;
    const active = document.activeElement;
    triggerRef.current = active?.tagName === "BUTTON" ? active as HTMLElement : null;
    if (dialog && !dialog.open) dialog.showModal();
    // showModal() focuses the first focusable descendant, which is the invisible full-screen
    // backdrop button; Space or Enter there would dismiss the dialog unseen. Start on Close.
    closeRef.current?.focus();
    return () => {
      if (dialog?.open) dialog.close();
      if (triggerRef.current?.isConnected) {
        triggerRef.current.focus?.();
      } else {
        const fallback = fallbackFocusRef.current?.();
        if (fallback?.isConnected) fallback.focus?.();
      }
    };
  }, []);

  const handleCancel = useCallback((event: React.SyntheticEvent) => {
    event.preventDefault();
    dismiss();
  }, [dismiss]);

  // Named for what it does rather than shadowing the banned global: a local `confirm`
  // reads exactly like the platform dialog this dashboard no longer uses, and the source
  // guard in tests/gui/platform-dialog-guard.test.ts cannot tell the two call forms apart.
  const applyConsequence = useCallback(async () => {
    if (pending) return;
    setPending(true);
    setFailure(null);
    try {
      await onConfirm(activePlan ?? undefined);
    } catch (error) {
      if (error instanceof IntegrationApiError && error.stalePlan) {
        setStaleOverride({ sourceFingerprint: plan?.fingerprint ?? null, plan: error.stalePlan });
        return;
      }
      setFailure(error instanceof Error ? error.message : t("integrations.error.generic"));
    } finally {
      setPending(false);
    }
  }, [activePlan, onConfirm, pending, plan?.fingerprint, t]);

  // Recovery is its own press, and its own busy state: it must not look like a
  // confirmation, and it must not leave the confirm button enabled while the
  // plan it would confirm is still missing.
  const recoverPreview = useCallback(async () => {
    if (!onPreviewRecovery || recovering) return;
    setRecovering(true);
    try {
      await onPreviewRecovery();
    } finally {
      setRecovering(false);
    }
  }, [onPreviewRecovery, recovering]);

  const slots: ReactNode[] = [
    <CopySlot key="changes" copyKey={copy.changesKey} vars={copy.vars} />,
    <CopySlot key="breakage" copyKey={copy.breakageKey} vars={copy.vars} />,
  ];
  if (showUndo) slots.push(<CopySlot key="undo" copyKey={copy.undoKey} vars={copy.vars} />);
  if (copy.sideEffectKey) {
    slots.push(<CopySlot key="side-effect" copyKey={copy.sideEffectKey} vars={copy.vars} />);
  }

  return (
    <dialog
      ref={dialogRef}
      className="modal-overlay"
      aria-labelledby={titleId}
      aria-busy={pending}
      onCancel={handleCancel}
    >
      <button
        type="button"
        className="modal-backdrop-dismiss"
        aria-label={t("common.close")}
        tabIndex={-1}
        onClick={dismiss}
      />
      <div className="modal-card integration-consequence-dialog" role="document">
        <div className="modal-head">
          <h3 id={titleId}>{t(copy.titleKey, copy.vars)}</h3>
          <button ref={closeRef} type="button" className="btn btn-ghost btn-sm" onClick={dismiss} disabled={pending}>
            {t("common.close")}
          </button>
        </div>
        <div className="integration-consequence-body">{slots}</div>
        {children}
        <div role="status" aria-live="polite" aria-atomic="true">
          {planLoading && <p>{t("integrations.preview.loading")}</p>}
          {pending && <p>{t("integrations.mutation.pending")}</p>}
          {(stale || planStale) && <Notice tone="err">{t("integrations.preview.stale")}</Notice>}
          {previewRecovery === "catalog-unavailable" && <Notice tone="err">{t("integrations.preview.catalogUnavailable")}</Notice>}
          {planFailure && <Notice tone="err">{planFailure}</Notice>}
        </div>
        <IntegrationPlanDetails plan={activePlan} plans={plans} missingStorePath={missingStorePath} />
        {failure && <Notice tone="err">{failure}</Notice>}
        <div className="modal-actions">
          {previewRecovery !== null && onPreviewRecovery && (
            <button type="button" className="btn btn-ghost" onClick={() => void recoverPreview()} disabled={pending || recovering || planLoading}>
              {recovering ? t("integrations.preview.recovering") : t("integrations.preview.loadCatalogRetry")}
            </button>
          )}
          {/*
            A refused preview leaves no plan to confirm. Without `previewRecovery`
            here the button looked live and did nothing, which reads as a broken
            dialog rather than the one retry the user can actually take.
          */}
          <button type="button" className="btn btn-primary" onClick={() => void applyConsequence()} disabled={pending || planLoading || previewRecovery !== null || Boolean(planFailure) || (planRequired && !activePlan && plans === undefined) || noActionableBulkTarget || activePlan?.canApply === false}>
            {t(copy.confirmKey)}
          </button>
        </div>
      </div>
    </dialog>
  );
}
