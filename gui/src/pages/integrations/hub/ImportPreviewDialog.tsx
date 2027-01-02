import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { useManagedDialog } from "../../../components/shared/use-managed-dialog";
import { Button } from "../../../components/ui-v2/button";
import {
  HubApiError,
  discardHubLinkDraftApi,
  previewHubLinkApi,
  submitHubLinkConfirmApi,
  type HubImportCollisionPolicy,
  type HubLinkConfirmResultView,
  type HubLinkPreviewView,
} from "../../../hub-api";
import { useT } from "../../../i18n/translation-context";
import { Notice } from "../../../ui";
import ImportPreviewSummary from "./ImportPreviewSummary";
import { trapDialogTabKey } from "./hub-target-state";

function mapImportError(error: HubApiError, t: ReturnType<typeof useT>): string {
  if (error.code === "HUB_LINK_DRAFT_EXPIRED" || error.code === "HUB_LINK_DRAFT_NOT_FOUND") {
    return t("clientHubImport.errorExpired");
  }
  if (error.code === "HUB_LINK_FINGERPRINT_MISMATCH") return t("clientHubImport.errorFingerprintMismatch");
  if (error.code === "HUB_LINK_CONFIRM_COLLISION") return t("clientHubImport.errorCollisionBlocked");
  if (error.code.startsWith("HUB_LINK_")) return t("clientHubImport.errorInvalidLink");
  return error.message || t("clientHubImport.errorInvalidLink");
}

function ImportLinkPasteForm({
  linkInputId,
  linkText,
  busy,
  previewing,
  onChange,
  onPreview,
}: {
  readonly linkInputId: string;
  readonly linkText: string;
  readonly busy: boolean;
  readonly previewing: boolean;
  readonly onChange: (value: string) => void;
  readonly onPreview: () => void;
}) {
  const t = useT();
  return (
    <div className="flex flex-col gap-2">
      <label htmlFor={linkInputId} className="field-label text-xs font-medium text-fg-muted">
        {t("clientHubImport.linkLabel")}
      </label>
      <textarea
        id={linkInputId}
        className="input min-h-[78px] w-full resize-y font-mono text-xs"
        rows={3}
        value={linkText}
        onChange={event => onChange(event.target.value)}
        placeholder={t("clientHubImport.linkPlaceholder")}
        disabled={busy}
      />
      <div className="flex justify-end">
        <Button variant="outline" size="sm" onClick={onPreview} disabled={busy || linkText.trim().length === 0}>
          {previewing ? t("clientHubImport.previewing") : t("clientHubImport.previewAction")}
        </Button>
      </div>
    </div>
  );
}

function ImportPreviewFeedback({
  previewing,
  submitting,
  discarding,
  activeDraftBlocked,
  errorText,
  busy,
  onDiscardExisting,
}: {
  readonly previewing: boolean;
  readonly submitting: boolean;
  readonly discarding: boolean;
  readonly activeDraftBlocked: boolean;
  readonly errorText: string | null;
  readonly busy: boolean;
  readonly onDiscardExisting: () => void;
}) {
  const t = useT();
  return (
    <>
      <div role="status" aria-live="polite" aria-atomic="true" className="flex flex-col gap-2">
        {previewing && <p className="m-0 text-[13px] text-fg-muted">{t("clientHubImport.previewing")}</p>}
        {submitting && <p className="m-0 text-[13px] text-fg-muted">{t("clientHubImport.confirming")}</p>}
        {discarding && <p className="m-0 text-[13px] text-fg-muted">{t("clientHubImport.discardingDraft")}</p>}
      </div>
      {activeDraftBlocked && (
        <Notice tone="warn" role="alert">
          {t("clientHubImport.activeDraftNotice")}{" "}
          <button type="button" className="btn btn-ghost btn-sm" onClick={onDiscardExisting} disabled={busy}>
            {t("clientHubImport.discardDraftAction")}
          </button>
        </Notice>
      )}
      {errorText && <Notice tone="err" role="alert">{errorText}</Notice>}
    </>
  );
}

function useImportPreviewController(
  apiBase: string,
  initialLink: string | null,
  onConfirmed: (result: HubLinkConfirmResultView) => void,
  onClose: () => void,
) {
  const t = useT();
  const abortRef = useRef<AbortController | null>(null);
  const generationRef = useRef(0);
  const mountedRef = useRef(true);
  const draftMayExistRef = useRef(false);
  const apiBaseRef = useRef(apiBase);
  const onCloseRef = useRef(onClose);
  const onConfirmedRef = useRef(onConfirmed);

  const [linkText, setLinkText] = useState(initialLink ?? "");
  const [preview, setPreview] = useState<HubLinkPreviewView | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [activeDraftBlocked, setActiveDraftBlocked] = useState(false);
  const [policy, setPolicy] = useState<HubImportCollisionPolicy>("skip");
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    apiBaseRef.current = apiBase;
    onCloseRef.current = onClose;
    onConfirmedRef.current = onConfirmed;
  }, [apiBase, onClose, onConfirmed]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      if (draftMayExistRef.current) {
        draftMayExistRef.current = false;
        void discardHubLinkDraftApi(apiBaseRef.current).catch(() => {});
      }
    };
  }, []);

  const runPreview = useCallback(async (rawLink: string) => {
    const trimmed = rawLink.trim();
    if (!trimmed) return;
    const controller = new AbortController();
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    abortRef.current?.abort();
    abortRef.current = controller;
    const hadDraftBefore = draftMayExistRef.current;
    draftMayExistRef.current = true;
    setPreviewing(true);
    setErrorText(null);
    setActiveDraftBlocked(false);
    try {
      const next = await previewHubLinkApi(apiBase, trimmed, controller.signal);
      if (controller.signal.aborted || !mountedRef.current || generation !== generationRef.current) return;
      setPreview(next);
    } catch (error) {
      if (controller.signal.aborted || !mountedRef.current || generation !== generationRef.current) return;
      if (error instanceof HubApiError && error.code === "HUB_LINK_DRAFT_ACTIVE") {
        draftMayExistRef.current = hadDraftBefore;
        setPreview(null);
        setActiveDraftBlocked(true);
      } else {
        if (error instanceof HubApiError && error.status >= 400 && error.status < 500) {
          draftMayExistRef.current = hadDraftBefore;
        }
        setPreview(null);
        setErrorText(error instanceof HubApiError ? mapImportError(error, t) : t("clientHubImport.errorInvalidLink"));
      }
    } finally {
      if (!controller.signal.aborted && mountedRef.current && generation === generationRef.current) {
        abortRef.current = null;
        setPreviewing(false);
      }
    }
  }, [apiBase, t]);

  useEffect(() => {
    const trimmed = initialLink?.trim();
    if (!trimmed) return;
    const timer = window.setTimeout(() => {
      setLinkText(trimmed);
      void runPreview(trimmed);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      generationRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [initialLink, runPreview]);

  const busy = previewing || submitting || discarding;

  const cancelAndClose = useCallback(async () => {
    if (submitting || discarding) return;
    generationRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    if (preview || draftMayExistRef.current) {
      draftMayExistRef.current = false;
      setDiscarding(true);
      try {
        await discardHubLinkDraftApi(apiBase);
      } catch {
        // Best-effort draft cleanup before closing the dialog.
      } finally {
        if (mountedRef.current) setDiscarding(false);
      }
    }
    if (mountedRef.current) onCloseRef.current();
  }, [apiBase, discarding, preview, submitting]);

  const discardExistingDraft = async () => {
    if (busy) return;
    setDiscarding(true);
    setErrorText(null);
    try {
      await discardHubLinkDraftApi(apiBase);
      if (!mountedRef.current) return;
      draftMayExistRef.current = false;
      setActiveDraftBlocked(false);
    } catch (error) {
      if (!mountedRef.current) return;
      setErrorText(error instanceof HubApiError ? error.message : t("clientHubImport.errorInvalidLink"));
    } finally {
      if (mountedRef.current) setDiscarding(false);
    }
  };

  const submitImportConfirm = async () => {
    if (!preview || busy) return;
    setSubmitting(true);
    setErrorText(null);
    try {
      const result = await submitHubLinkConfirmApi(apiBase, {
        fingerprint: preview.previewFingerprint,
        onCollision: policy,
      });
      if (!mountedRef.current) return;
      draftMayExistRef.current = false;
      setPreview(null);
      onConfirmedRef.current(result);
      onCloseRef.current();
    } catch (error) {
      if (!mountedRef.current) return;
      if (error instanceof HubApiError) {
        if (
          error.code === "HUB_LINK_DRAFT_EXPIRED"
          || error.code === "HUB_LINK_DRAFT_NOT_FOUND"
          || error.code === "HUB_LINK_FINGERPRINT_MISMATCH"
        ) {
          draftMayExistRef.current = false;
          setPreview(null);
        }
        setErrorText(mapImportError(error, t));
      } else {
        setErrorText(t("clientHubImport.errorInvalidLink"));
      }
      setSubmitting(false);
    }
  };

  return {
    linkText,
    setLinkText,
    preview,
    previewing,
    submitting,
    discarding,
    activeDraftBlocked,
    policy,
    setPolicy,
    errorText,
    busy,
    runPreview,
    cancelAndClose,
    discardExistingDraft,
    submitImportConfirm,
  };
}

export default function ImportPreviewDialog({
  apiBase,
  initialLink = null,
  onConfirmed,
  onClose,
}: {
  readonly apiBase: string;
  readonly initialLink?: string | null;
  readonly onConfirmed: (result: HubLinkConfirmResultView) => void;
  readonly onClose: () => void;
}) {
  const t = useT();
  const titleId = useId();
  const linkInputId = useId();
  const policyId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const ctrl = useImportPreviewController(apiBase, initialLink, onConfirmed, onClose);

  // Always focus Close first so confirm/import actions are never autofocused.
  useManagedDialog(dialogRef, closeRef);

  const handleDialogKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    if (event.defaultPrevented) return;
    if (event.key === "Escape") {
      event.preventDefault();
      void ctrl.cancelAndClose();
      return;
    }
    trapDialogTabKey(event, cardRef.current);
  };

  return (
    <dialog
      ref={dialogRef}
      className="modal-overlay"
      aria-labelledby={titleId}
      aria-busy={ctrl.busy}
      onCancel={event => { event.preventDefault(); void ctrl.cancelAndClose(); }}
      onKeyDown={handleDialogKeyDown}
    >
      <button
        type="button"
        className="modal-backdrop-dismiss"
        aria-label={t("common.close")}
        tabIndex={-1}
        onClick={() => void ctrl.cancelAndClose()}
      />
      <div ref={cardRef} className="modal-card ui-v2 flex max-h-[84vh] max-w-2xl flex-col gap-3 overflow-y-auto" role="document">
        <div className="modal-head mb-0">
          <div className="min-w-0">
            <h3 id={titleId} className="m-0 text-base font-semibold text-fg">{t("clientHubImport.title")}</h3>
            <p className="m-0 mt-1 text-[13px] text-fg-muted">{t("clientHubImport.subtitle")}</p>
          </div>
          <Button ref={closeRef} variant="ghost" size="sm" onClick={() => void ctrl.cancelAndClose()} disabled={ctrl.submitting || ctrl.discarding}>
            {t("common.close")}
          </Button>
        </div>

        <Notice tone="warn">
          <strong>{t("clientHubImport.securityNoticeTitle")}</strong>{" "}
          {t("clientHubImport.securityNoticeBody")}
        </Notice>

        {!ctrl.preview && (
          <ImportLinkPasteForm
            linkInputId={linkInputId}
            linkText={ctrl.linkText}
            busy={ctrl.busy}
            previewing={ctrl.previewing}
            onChange={ctrl.setLinkText}
            onPreview={() => void ctrl.runPreview(ctrl.linkText)}
          />
        )}

        <ImportPreviewFeedback
          previewing={ctrl.previewing}
          submitting={ctrl.submitting}
          discarding={ctrl.discarding}
          activeDraftBlocked={ctrl.activeDraftBlocked}
          errorText={ctrl.errorText}
          busy={ctrl.busy}
          onDiscardExisting={() => void ctrl.discardExistingDraft()}
        />

        {ctrl.preview && (
          <ImportPreviewSummary
            preview={ctrl.preview}
            policy={ctrl.policy}
            policyId={policyId}
            busy={ctrl.busy}
            onPolicyChange={ctrl.setPolicy}
          />
        )}

        <div className="modal-actions mt-1 flex justify-end gap-2">
          <Button variant="outline" onClick={() => void ctrl.cancelAndClose()} disabled={ctrl.submitting || ctrl.discarding}>
            {t("clientHubImport.cancelAction")}
          </Button>
          <Button variant="primary" onClick={() => void ctrl.submitImportConfirm()} disabled={!ctrl.preview || ctrl.busy}>
            {ctrl.submitting ? t("clientHubImport.confirming") : t("clientHubImport.confirmAction")}
          </Button>
        </div>
      </div>
    </dialog>
  );
}
