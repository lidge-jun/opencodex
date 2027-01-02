import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { StatusPill } from "../../../components/shared/StatusPill";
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
import { Notice, Select } from "../../../ui";
import { formatDiffValue, trapDialogTabKey } from "./hub-target-state";

function mapImportError(error: HubApiError, t: ReturnType<typeof useT>): string {
  if (error.code === "HUB_LINK_DRAFT_EXPIRED") return t("clientHubImport.errorExpired");
  if (error.code === "HUB_LINK_FINGERPRINT_MISMATCH") return t("clientHubImport.errorFingerprintMismatch");
  if (error.code === "HUB_LINK_CONFIRM_COLLISION") return t("clientHubImport.errorCollisionBlocked");
  if (error.code.startsWith("HUB_LINK_")) return t("clientHubImport.errorInvalidLink");
  return error.message || t("clientHubImport.errorInvalidLink");
}

function ImportPreviewSummary({
  preview,
  policy,
  policyId,
  busy,
  onPolicyChange,
}: {
  readonly preview: HubLinkPreviewView;
  readonly policy: HubImportCollisionPolicy;
  readonly policyId: string;
  readonly busy: boolean;
  readonly onPolicyChange: (next: HubImportCollisionPolicy) => void;
}) {
  const t = useT();
  const policyOptions = [
    { value: "skip", label: t("clientHubImport.policySkip") },
    { value: "overwrite", label: t("clientHubImport.policyOverwrite") },
    { value: "error", label: t("clientHubImport.policyError") },
  ];

  return (
    <div className="flex flex-col gap-3">
      <p className="m-0 text-xs text-fg-muted">{t("clientHubImport.secretNotice")}</p>
      <div className="flex flex-wrap items-center gap-2 text-xs text-fg-muted">
        <span>{t("clientHubImport.fingerprintLabel")}</span>
        <code className="rounded bg-surface px-1.5 py-0.5 font-mono text-[11px] text-fg">
          {preview.previewFingerprint.slice(0, 16)}
        </code>
      </div>

      <section className="flex flex-col gap-2">
        <h4 className="m-0 text-xs font-semibold uppercase tracking-wide text-fg-muted">
          {t("clientHubImport.itemsHeading", { count: String(preview.items.length) })}
        </h4>
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {preview.items.map(item => (
            <li
              key={`${item.kind}:${item.name}`}
              className="flex flex-col gap-1.5 rounded-[10px] bg-surface p-3 ring-1 ring-inset ring-line"
            >
              <div className="flex flex-wrap items-center gap-2">
                <code className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] uppercase text-fg-muted">
                  {item.kind}
                </code>
                <strong className="text-[13px] font-semibold text-fg">{item.name}</strong>
              </div>
              {item.description && <p className="m-0 text-xs text-fg-muted">{item.description}</p>}
              {item.spec.command && (
                <div className="flex flex-wrap items-baseline gap-1.5 text-xs">
                  <span className="text-fg-subtle">{t("clientHub.itemCommandLabel")}</span>
                  <code className="break-all rounded bg-raised px-1.5 py-0.5 font-mono text-[11px] text-fg">
                    {[item.spec.command, ...(item.spec.args ?? [])].join(" ")}
                  </code>
                </div>
              )}
              {item.spec.cwd && (
                <div className="flex flex-wrap items-baseline gap-1.5 text-xs">
                  <span className="text-fg-subtle">{t("clientHub.itemCwdLabel")}</span>
                  <code className="break-all font-mono text-[11px] text-fg-muted">{item.spec.cwd}</code>
                </div>
              )}
              {item.spec.url && (
                <div className="flex flex-wrap items-baseline gap-1.5 text-xs">
                  <span className="text-fg-subtle">{t("clientHub.itemUrlLabel")}</span>
                  <code className="break-all rounded bg-raised px-1.5 py-0.5 font-mono text-[11px] text-fg">
                    {item.spec.url}
                  </code>
                </div>
              )}
              {item.spec.filename && (
                <div className="flex flex-wrap items-baseline gap-1.5 text-xs">
                  <span className="text-fg-subtle">{t("clientHub.itemFileLabel")}</span>
                  <code className="font-mono text-[11px] text-fg-muted">{item.spec.filename}</code>
                </div>
              )}
              {item.spec.env && item.spec.env.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <span className="text-fg-subtle">{t("clientHub.itemSecretEnvKeys")}</span>
                  {item.spec.env.map(keyName => (
                    <code key={keyName} className="rounded bg-raised px-1.5 py-0.5 font-mono text-[11px] ring-1 ring-inset ring-line">
                      {keyName}
                    </code>
                  ))}
                </div>
              )}
              {item.spec.headers && item.spec.headers.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <span className="text-fg-subtle">{t("clientHub.itemSecretHeaderKeys")}</span>
                  {item.spec.headers.map(keyName => (
                    <code key={keyName} className="rounded bg-raised px-1.5 py-0.5 font-mono text-[11px] ring-1 ring-inset ring-line">
                      {keyName}
                    </code>
                  ))}
                </div>
              )}
            </li>
          ))}
        </ul>
      </section>

      {preview.collisions.length > 0 && (
        <section className="flex flex-col gap-2">
          <h4 className="m-0 text-xs font-semibold uppercase tracking-wide text-warning">
            {t("clientHubImport.collisionsHeading", { count: String(preview.collisions.length) })}
          </h4>
          <div className="flex flex-col gap-2">
            {preview.collisions.map(entry => (
              <div
                key={`${entry.kind}:${entry.name}`}
                className="flex flex-col gap-2 rounded-[10px] bg-surface p-3 ring-1 ring-inset ring-warning/30"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <strong className="text-[13px] font-semibold text-fg">{`${entry.kind}/${entry.name}`}</strong>
                  <StatusPill tone={entry.status === "collision" ? "warn" : "muted"}>
                    {t(entry.status === "collision" ? "clientHubImport.statusCollision" : "clientHubImport.statusIdentical")}
                  </StatusPill>
                </div>
                {entry.diff.length > 0 && (
                  <div className="tbl-wrap overflow-x-auto">
                    <table className="tbl w-full text-xs">
                      <thead>
                        <tr>
                          <th>{t("clientHubImport.diffField")}</th>
                          <th>{t("clientHubImport.diffExisting")}</th>
                          <th>{t("clientHubImport.diffIncoming")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {entry.diff.map(change => (
                          <tr key={change.field}>
                            <td><code className="font-mono">{change.field}</code></td>
                            <td><code className="break-all font-mono">{formatDiffValue(change.existing)}</code></td>
                            <td><code className="break-all font-mono">{formatDiffValue(change.incoming)}</code></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            ))}
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor={policyId} className="field-label text-xs font-medium text-fg-muted">
              {t("clientHubImport.collisionPolicyLabel")}
            </label>
            <Select
              id={policyId}
              value={policy}
              options={policyOptions}
              onChange={val => onPolicyChange(val as HubImportCollisionPolicy)}
              fullWidth
              disabled={busy}
            />
          </div>
        </section>
      )}
    </div>
  );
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

function ImportPreviewStatus({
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
    <div role="status" aria-live="polite" aria-atomic="true" className="flex flex-col gap-2">
      {previewing && <p className="m-0 text-[13px] text-fg-muted">{t("clientHubImport.previewing")}</p>}
      {submitting && <p className="m-0 text-[13px] text-fg-muted">{t("clientHubImport.confirming")}</p>}
      {discarding && <p className="m-0 text-[13px] text-fg-muted">{t("clientHubImport.discardingDraft")}</p>}
      {activeDraftBlocked && (
        <Notice tone="warn" role="alert">
          {t("clientHubImport.activeDraftNotice")}{" "}
          <button type="button" className="btn btn-ghost btn-sm" onClick={onDiscardExisting} disabled={busy}>
            {t("clientHubImport.discardDraftAction")}
          </button>
        </Notice>
      )}
      {errorText && <Notice tone="err" role="alert">{errorText}</Notice>}
    </div>
  );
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
  const abortRef = useRef<AbortController | null>(null);
  const generationRef = useRef(0);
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
    onCloseRef.current = onClose;
    onConfirmedRef.current = onConfirmed;
  }, [onClose, onConfirmed]);

  // Always focus Close first so confirm/import actions are never autofocused.
  useManagedDialog(dialogRef, closeRef);

  const runPreview = useCallback(async (rawLink: string) => {
    const trimmed = rawLink.trim();
    if (!trimmed) return;
    const controller = new AbortController();
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    abortRef.current?.abort();
    abortRef.current = controller;
    setPreviewing(true);
    setErrorText(null);
    setActiveDraftBlocked(false);
    try {
      const next = await previewHubLinkApi(apiBase, trimmed, controller.signal);
      if (controller.signal.aborted || generation !== generationRef.current) return;
      setPreview(next);
    } catch (error) {
      if (controller.signal.aborted || generation !== generationRef.current) return;
      setPreview(null);
      if (error instanceof HubApiError && error.code === "HUB_LINK_DRAFT_ACTIVE") {
        setActiveDraftBlocked(true);
      } else if (error instanceof HubApiError) {
        setErrorText(mapImportError(error, t));
      } else {
        setErrorText(t("clientHubImport.errorInvalidLink"));
      }
    } finally {
      if (!controller.signal.aborted && generation === generationRef.current) {
        abortRef.current = null;
        setPreviewing(false);
      }
    }
  }, [apiBase, t]);

  useEffect(() => {
    const trimmed = initialLink?.trim();
    if (!trimmed) return;
    const timer = window.setTimeout(() => { void runPreview(trimmed); }, 0);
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
    if (preview) {
      setDiscarding(true);
      try {
        await discardHubLinkDraftApi(apiBase);
      } catch {
        // Best-effort draft cleanup before closing the dialog.
      } finally {
        setDiscarding(false);
      }
    }
    onCloseRef.current();
  }, [apiBase, discarding, preview, submitting]);

  const discardExistingDraft = async () => {
    if (busy) return;
    setDiscarding(true);
    setErrorText(null);
    try {
      await discardHubLinkDraftApi(apiBase);
      setActiveDraftBlocked(false);
    } catch (error) {
      setErrorText(error instanceof HubApiError ? error.message : t("clientHubImport.errorInvalidLink"));
    } finally {
      setDiscarding(false);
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
      setPreview(null);
      onConfirmedRef.current(result);
      onCloseRef.current();
    } catch (error) {
      if (error instanceof HubApiError) {
        if (error.code === "HUB_LINK_DRAFT_EXPIRED" || error.code === "HUB_LINK_FINGERPRINT_MISMATCH") {
          setPreview(null);
        }
        setErrorText(mapImportError(error, t));
      } else {
        setErrorText(t("clientHubImport.errorInvalidLink"));
      }
      setSubmitting(false);
    }
  };

  const handleDialogKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      void cancelAndClose();
      return;
    }
    trapDialogTabKey(event, cardRef.current);
  };

  return (
    <dialog
      ref={dialogRef}
      className="modal-overlay"
      aria-labelledby={titleId}
      aria-busy={busy}
      onCancel={event => { event.preventDefault(); void cancelAndClose(); }}
      onKeyDown={handleDialogKeyDown}
    >
      <button
        type="button"
        className="modal-backdrop-dismiss"
        aria-label={t("common.close")}
        tabIndex={-1}
        onClick={() => void cancelAndClose()}
      />
      <div ref={cardRef} className="modal-card ui-v2 flex max-h-[84vh] max-w-2xl flex-col gap-3 overflow-y-auto" role="document">
        <div className="modal-head mb-0">
          <div className="min-w-0">
            <h3 id={titleId} className="m-0 text-base font-semibold text-fg">{t("clientHubImport.title")}</h3>
            <p className="m-0 mt-1 text-[13px] text-fg-muted">{t("clientHubImport.subtitle")}</p>
          </div>
          <Button ref={closeRef} variant="ghost" size="sm" onClick={() => void cancelAndClose()} disabled={submitting || discarding}>
            {t("common.close")}
          </Button>
        </div>

        <Notice tone="warn">
          <strong>{t("clientHubImport.securityNoticeTitle")}</strong>{" "}
          {t("clientHubImport.securityNoticeBody")}
        </Notice>

        {!preview && (
          <ImportLinkPasteForm
            linkInputId={linkInputId}
            linkText={linkText}
            busy={busy}
            previewing={previewing}
            onChange={setLinkText}
            onPreview={() => void runPreview(linkText)}
          />
        )}

        <ImportPreviewStatus
          previewing={previewing}
          submitting={submitting}
          discarding={discarding}
          activeDraftBlocked={activeDraftBlocked}
          errorText={errorText}
          busy={busy}
          onDiscardExisting={() => void discardExistingDraft()}
        />

        {preview && (
          <ImportPreviewSummary
            preview={preview}
            policy={policy}
            policyId={policyId}
            busy={busy}
            onPolicyChange={setPolicy}
          />
        )}

        <div className="modal-actions mt-1 flex justify-end gap-2">
          <Button variant="outline" onClick={() => void cancelAndClose()} disabled={submitting || discarding}>
            {t("clientHubImport.cancelAction")}
          </Button>
          <Button variant="primary" onClick={() => void submitImportConfirm()} disabled={!preview || busy}>
            {submitting ? t("clientHubImport.confirming") : t("clientHubImport.confirmAction")}
          </Button>
        </div>
      </div>
    </dialog>
  );
}
