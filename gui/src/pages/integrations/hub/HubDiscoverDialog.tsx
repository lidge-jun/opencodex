import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { StatusPill } from "../../../components/shared/StatusPill";
import { useManagedDialog } from "../../../components/shared/use-managed-dialog";
import { Button } from "../../../components/ui-v2/button";
import {
  HubApiError,
  importHubClientsApi,
  type HubImportCollisionPolicy,
  type HubImportResultView,
} from "../../../hub-api";
import { useT } from "../../../i18n/translation-context";
import { Notice, Select } from "../../../ui";
import { trapDialogTabKey } from "./hub-target-state";

export default function HubDiscoverDialog({
  apiBase,
  onImported,
  onClose,
}: {
  readonly apiBase: string;
  readonly onImported: (result: HubImportResultView) => void;
  readonly onClose: () => void;
}) {
  const t = useT();
  const titleId = useId();
  const policyId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const onCloseRef = useRef(onClose);
  const onImportedRef = useRef(onImported);

  const [preview, setPreview] = useState<HubImportResultView | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [policy, setPolicy] = useState<HubImportCollisionPolicy>("skip");
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    onCloseRef.current = onClose;
    onImportedRef.current = onImported;
  }, [onClose, onImported]);

  useManagedDialog(dialogRef, closeRef);

  const loadDiscovery = useCallback(async () => {
    const controller = new AbortController();
    abortRef.current?.abort();
    abortRef.current = controller;
    setLoading(true);
    setErrorText(null);
    try {
      const next = await importHubClientsApi(apiBase, { dryRun: true, onCollision: "skip", enabled: false }, controller.signal);
      if (!controller.signal.aborted) setPreview(next);
    } catch (error) {
      if (controller.signal.aborted) return;
      setPreview(null);
      setErrorText(error instanceof HubApiError ? error.message : t("clientHubPlan.discoverError"));
    } finally {
      if (!controller.signal.aborted) {
        abortRef.current = null;
        setLoading(false);
      }
    }
  }, [apiBase, t]);

  useEffect(() => {
    const timer = window.setTimeout(() => { void loadDiscovery(); }, 0);
    return () => {
      window.clearTimeout(timer);
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [loadDiscovery]);

  const dismiss = useCallback(() => {
    if (submitting) return;
    abortRef.current?.abort();
    abortRef.current = null;
    onCloseRef.current();
  }, [submitting]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    if (event.defaultPrevented) return;
    if (event.key === "Escape") {
      event.preventDefault();
      dismiss();
      return;
    }
    trapDialogTabKey(event, cardRef.current);
  };

  const submitImport = async () => {
    if (!preview || preview.entries.length === 0 || submitting) return;
    setSubmitting(true);
    setErrorText(null);
    try {
      const result = await importHubClientsApi(apiBase, { dryRun: false, onCollision: policy, enabled: false });
      onImportedRef.current(result);
      onCloseRef.current();
    } catch (error) {
      setErrorText(error instanceof HubApiError ? error.message : t("clientHubPlan.discoverError"));
      setSubmitting(false);
    }
  };

  const policyOptions = [
    { value: "skip", label: t("clientHubImport.policySkip") },
    { value: "overwrite", label: t("clientHubImport.policyOverwrite") },
    { value: "error", label: t("clientHubImport.policyError") },
  ];

  return (
    <dialog
      ref={dialogRef}
      className="modal-overlay"
      aria-labelledby={titleId}
      aria-busy={loading || submitting}
      onCancel={event => { event.preventDefault(); dismiss(); }}
      onKeyDown={handleKeyDown}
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
          <h3 id={titleId} className="m-0 text-base font-semibold text-fg">{t("clientHubPlan.discoverTitle")}</h3>
          <Button ref={closeRef} variant="ghost" size="sm" onClick={dismiss} disabled={submitting}>
            {t("common.close")}
          </Button>
        </div>

        <Notice tone="warn">{t("clientHubPlan.discoverDisabledNotice")}</Notice>

        <div role="status" aria-live="polite" aria-atomic="true">
          {loading && <p className="m-0 text-[13px] text-fg-muted">{t("clientHubPlan.discoverLoading")}</p>}
          {submitting && <p className="m-0 text-[13px] text-fg-muted">{t("clientHubPlan.discoverImporting")}</p>}
        </div>

        {errorText && <Notice tone="err" role="alert">{errorText}</Notice>}

        {preview && !loading && (
          preview.entries.length === 0 ? (
            <p className="m-0 text-[13px] text-fg-muted">{t("clientHubPlan.discoverEmpty")}</p>
          ) : (
            <div className="flex flex-col gap-3">
              <ul className="m-0 flex max-h-64 list-none flex-col gap-2 overflow-y-auto p-0">
                {preview.entries.map((entry, index) => (
                  <li
                    key={`${entry.kind}:${entry.name}:${entry.sourceClient ?? "local"}:${entry.sourcePath ?? index}`}
                    className="flex flex-col gap-1 rounded-[10px] bg-surface p-3 ring-1 ring-inset ring-line"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <code className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] uppercase text-fg-muted">{entry.kind}</code>
                        <strong className="text-[13px] font-semibold text-fg">{entry.name}</strong>
                      </div>
                      <StatusPill tone={entry.collision ? "warn" : "ok"}>
                        {t(entry.status === "collision" ? "clientHubImport.statusCollision" : entry.status === "identical" ? "clientHubImport.statusIdentical" : "clientHubImport.statusNew")}
                      </StatusPill>
                    </div>
                    {entry.sourceClient && (
                      <code className="font-mono text-[11px] text-fg-subtle">{entry.sourceClient}</code>
                    )}
                    {(entry.secretEnvKeys.length > 0 || entry.secretHeaderKeys.length > 0) && (
                      <div className="flex flex-wrap gap-1.5 text-[11px] text-fg-muted">
                        {entry.secretEnvKeys.map(keyName => (
                          <code key={`env:${keyName}`} className="rounded bg-raised px-1.5 py-0.5 font-mono ring-1 ring-inset ring-line">{keyName}</code>
                        ))}
                        {entry.secretHeaderKeys.map(keyName => (
                          <code key={`header:${keyName}`} className="rounded bg-raised px-1.5 py-0.5 font-mono ring-1 ring-inset ring-line">{keyName}</code>
                        ))}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
              {preview.collisions.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  <label htmlFor={policyId} className="field-label text-xs font-medium text-fg-muted">
                    {t("clientHubImport.collisionPolicyLabel")}
                  </label>
                  <Select
                    id={policyId}
                    value={policy}
                    options={policyOptions}
                    onChange={val => setPolicy(val as HubImportCollisionPolicy)}
                    fullWidth
                    disabled={submitting}
                  />
                </div>
              )}
            </div>
          )
        )}

        <div className="modal-actions mt-1 flex justify-end gap-2">
          <Button variant="outline" onClick={dismiss} disabled={submitting}>
            {t("common.cancel")}
          </Button>
          <Button
            variant="primary"
            onClick={() => void submitImport()}
            disabled={loading || submitting || !preview || preview.entries.length === 0}
          >
            {submitting ? t("clientHubPlan.discoverImporting") : t("clientHubPlan.discoverConfirm")}
          </Button>
        </div>
      </div>
    </dialog>
  );
}
