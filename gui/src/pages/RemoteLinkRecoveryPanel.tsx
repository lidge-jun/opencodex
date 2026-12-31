import { useEffect, useRef, useState, type ReactElement } from "react";
import { Button } from "@/components/ui-v2/button";
import { useT } from "../i18n/translation-context";
import { Banner } from "../components/v2-startup/primitives";
import { fetchLinkOperation, fetchLinkRecovery, recoverLink, resolveLinkOperation, type LinkOperationView, type LinkRecoveryTombstoneView, type LinkRecoveryView } from "../remote-link-parity-api";
import { LinkApiError } from "../remote-link-api";

type PendingRecovery = { linkId: string; alias: string };

function RecoveryConfirmDialog({ pending, busy, onCancel, onConfirm }: { pending: PendingRecovery | null; busy: boolean; onCancel: () => void; onConfirm: () => void }): ReactElement {
  const t = useT();
  const ref = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (pending && !dialog.open) { if (typeof dialog.showModal === "function") dialog.showModal(); else dialog.setAttribute("open", ""); window.setTimeout(() => cancelRef.current?.focus(), 0); }
    if (!pending && dialog.open) dialog.close();
  }, [pending]);
  return <dialog ref={ref} aria-labelledby="remote-link-recovery-confirm-title" onCancel={event => { event.preventDefault(); onCancel(); }} className="remote-link-recovery-confirm-dialog m-auto w-[min(440px,calc(100vw-24px))] rounded-[14px] border-0 bg-surface p-1 text-fg shadow-lg ring-1 ring-line backdrop:bg-black/40">
    {pending && <><div className="flex flex-col gap-2 rounded-[10px] bg-bg px-5 py-4 ring-1 ring-line"><h3 id="remote-link-recovery-confirm-title" className="m-0 text-[16px] font-semibold">{t("remoteLinkParity.recoverConfirmTitle")}</h3><p className="m-0 text-[14px] leading-5 text-fg-muted">{t("remoteLinkParity.recoverConfirmBody", { alias: pending.alias })}</p></div><div className="flex justify-end gap-2 px-2 py-2"><Button ref={cancelRef} variant="ghost" onClick={onCancel} disabled={busy}>{t("link.cancel")}</Button><Button variant="danger" onClick={onConfirm} disabled={busy}>{t("remoteLinkParity.recoverAction")}</Button></div></>}
  </dialog>;
}

function OperationResolveDialog({ pending, busy, onCancel, onConfirm }: { pending: { operationId: string; alias: string } | null; busy: boolean; onCancel: () => void; onConfirm: () => void }): ReactElement {
  const t = useT();
  const ref = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (pending && !dialog.open) { if (typeof dialog.showModal === "function") dialog.showModal(); else dialog.setAttribute("open", ""); window.setTimeout(() => cancelRef.current?.focus(), 0); }
    if (!pending && dialog.open) dialog.close();
  }, [pending]);
  return <dialog ref={ref} aria-labelledby="remote-link-operation-resolve-title" onCancel={event => { event.preventDefault(); onCancel(); }} className="remote-link-operation-resolve-dialog m-auto w-[min(440px,calc(100vw-24px))] rounded-[14px] border-0 bg-surface p-1 text-fg shadow-lg ring-1 ring-line backdrop:bg-black/40">
    {pending && <><div className="flex flex-col gap-2 rounded-[10px] bg-bg px-5 py-4 ring-1 ring-line"><h3 id="remote-link-operation-resolve-title" className="m-0 text-[16px] font-semibold">{t("remoteLinkParity.operationsResolveTitle")}</h3><p className="m-0 text-[14px] leading-5 text-fg-muted">{t("remoteLinkParity.operationsResolveBody", { alias: pending.alias })}</p><code className="break-all font-mono text-[12px] text-fg-subtle">{pending.operationId}</code></div><div className="flex justify-end gap-2 px-2 py-2"><Button ref={cancelRef} variant="ghost" onClick={onCancel} disabled={busy}>{t("link.cancel")}</Button><Button variant="danger" onClick={onConfirm} disabled={busy}>{t("remoteLinkParity.operationsRecover")}</Button></div></>}
  </dialog>;
}

export function RemoteLinkRecoveryPanel({ apiBase }: { apiBase: string }): ReactElement {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<{ kind: "idle" | "loading" | "ready" | "error"; view?: LinkRecoveryView }>({ kind: "idle" });
  const [pending, setPending] = useState<PendingRecovery | null>(null);
  const [busy, setBusy] = useState(false);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [errorHint, setErrorHint] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [failedRecoveryTarget, setFailedRecoveryTarget] = useState<PendingRecovery | null>(null);
  const requestSequence = useRef(0);
  const recoveryRequest = useRef<AbortController | null>(null);
  const load = async () => {
    const sequence = ++requestSequence.current;
    recoveryRequest.current?.abort();
    const controller = new AbortController();
    recoveryRequest.current = controller;
    setState({ kind: "loading" });
    setErrorCode(null); setErrorHint(null); setErrorMessage(null); setFailedRecoveryTarget(null);
    try { const view = await fetchLinkRecovery(apiBase, controller.signal); if (sequence === requestSequence.current) setState({ kind: "ready", view }); }
    catch (error) { if (sequence === requestSequence.current && !controller.signal.aborted) { setErrorCode(error instanceof LinkApiError ? error.code : "unknown"); setState({ kind: "error" }); } }
    finally { if (recoveryRequest.current === controller) recoveryRequest.current = null; }
  };
  const run = async () => {
    if (!pending) return;
    const selected = pending;
    const sequence = ++requestSequence.current;
    setBusy(true);
    try { await recoverLink(apiBase, { linkId: selected.linkId }); if (sequence === requestSequence.current) { setPending(null); setErrorCode(null); await load(); } }
    catch (error) { if (sequence === requestSequence.current) { setPending(null); setFailedRecoveryTarget(selected); setErrorCode(error instanceof LinkApiError ? error.code : "unknown"); setErrorHint(error instanceof LinkApiError ? error.hint : null); setErrorMessage(error instanceof LinkApiError && typeof error.details?.message === "string" ? error.details.message : null); setState(current => current.kind === "ready" ? current : { kind: "error", view: current.view }); } }
    finally { setBusy(false); }
  };
  useEffect(() => () => { requestSequence.current += 1; recoveryRequest.current?.abort(); }, []);
  return <section className="remote-link-panel flex min-w-0 flex-col rounded-[12px] bg-surface p-1 ring-1 ring-line" aria-labelledby="remote-link-recovery-title">
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <h3 id="remote-link-recovery-title" className="m-0 text-[15px] leading-6 font-semibold tracking-[-0.01em]">{t("remoteLinkParity.recoverTitle")}</h3>
        <p className="m-0 text-[13px] leading-5 text-fg-muted">{t("remoteLinkParity.recoverHint")}</p>
      </div>
      <Button variant="outline" size="sm" className="ml-auto shrink-0" aria-expanded={open} aria-controls="remote-link-recovery-body" onClick={() => { const next = !open; setOpen(next); if (next && !busy) void load(); }}>{open ? t("remoteLinkParity.recoverHide") : t("remoteLinkParity.recoverShow")}</Button>
    </div>
    {open && <div id="remote-link-recovery-body" className="flex min-w-0 flex-col gap-3 rounded-[8px] bg-bg p-3 ring-1 ring-line" aria-live="polite">
      {state.kind === "ready" && <div className="flex justify-end"><Button variant="ghost" size="sm" onClick={() => void load()}>{t("common.retry")}</Button></div>}
      {state.kind === "loading" && <p className="m-0 text-[13px] text-fg-muted" role="status">{t("remoteLinkParity.recoverLoading")}</p>}
      {state.kind === "error" && <Banner tone="err" action={<Button variant="ghost" size="sm" onClick={() => void load()}>{t("common.retry")}</Button>}>{t("remoteLinkParity.recoverError")}{errorCode && <> <code className="font-mono">{errorCode}</code></>}{errorHint && <> <span className="text-fg-muted">{errorHint}</span></>}</Banner>}
      {state.kind === "ready" && errorCode && <Banner tone="err" action={<Button variant="ghost" size="sm" onClick={() => void load()}>{t("common.retry")}</Button>}><span>{t("remoteLinkParity.recoverActionError")} <code className="font-mono">{errorCode}</code></span>{failedRecoveryTarget && <span className="block text-fg-muted">{t("remoteLinkParity.recoverTarget")}: <code className="font-mono">{failedRecoveryTarget.alias}</code></span>}{errorMessage && <span className="block text-fg-muted">{errorMessage}</span>}{errorHint && <span className="block text-fg-muted">{errorHint}</span>}{failedRecoveryTarget && errorCode === "child_recover_unsupported" ? <span className="block text-fg-muted">{t("remoteLinkParity.recoverGuidanceUnsupported", { linkId: failedRecoveryTarget.linkId })}</span> : failedRecoveryTarget && ["child_residual"].includes(errorCode) ? <span className="block text-fg-muted">{t("remoteLinkParity.recoverGuidanceChild", { linkId: failedRecoveryTarget.linkId })}</span> : null}{failedRecoveryTarget && errorCode === "alias_linked" && <span className="block text-fg-muted">{t("remoteLinkParity.recoverGuidanceAlias", { linkId: failedRecoveryTarget.linkId })}</span>}{errorCode === "link_retirement_pending" && <span className="block text-fg-muted">{t("remoteLinkParity.recoverGuidanceRetirement")}</span>}</Banner>}
      {state.kind === "ready" && state.view && <RecoveryContents apiBase={apiBase} view={state.view} onRecover={setPending} onReload={load} />}
    </div>}
    <RecoveryConfirmDialog pending={pending} busy={busy} onCancel={() => { if (!busy) setPending(null); }} onConfirm={() => void run()} />
  </section>;
}

function RecoveryContents({ apiBase, view, onRecover, onReload }: { apiBase: string; view: LinkRecoveryView; onRecover: (pending: PendingRecovery) => void; onReload: () => Promise<void> }): ReactElement {
  const t = useT();
  const [details, setDetails] = useState<Record<string, LinkOperationView>>({});
  const [pendingResolve, setPendingResolve] = useState<{ operationId: string; alias: string } | null>(null);
  const [busyOperation, setBusyOperation] = useState<string | null>(null);
  const [operationError, setOperationError] = useState(false);
  const [operationErrorCode, setOperationErrorCode] = useState<string | null>(null);
  const operations = view.operations;
  const inspect = async (operationId: string) => {
    setBusyOperation(operationId); setOperationError(false); setOperationErrorCode(null);
    try { const detail = await fetchLinkOperation(apiBase, operationId); setDetails(current => ({ ...current, [operationId]: detail })); } catch (error) { setOperationError(true); setOperationErrorCode(error instanceof LinkApiError ? error.code : "unknown"); }
    finally { setBusyOperation(null); }
  };
  const resolve = async () => {
    if (!pendingResolve) return;
    const operation = pendingResolve;
    setBusyOperation(operation.operationId); setOperationError(false); setOperationErrorCode(null);
    try { const detail = await resolveLinkOperation(apiBase, operation.operationId); setDetails(current => ({ ...current, [operation.operationId]: detail })); setPendingResolve(null); await onReload(); }
    catch (error) { setOperationError(true); setOperationErrorCode(error instanceof LinkApiError ? error.code : "unknown"); setPendingResolve(null); }
    finally { setBusyOperation(null); }
  };
  if (view.tombstones.length === 0 && operations.length === 0 && !view.tombstonesError && !view.operationsError) return <p className="m-0 text-center text-[13px] text-fg-muted">{t("remoteLinkParity.recoverEmpty")}</p>;
  return <div className="flex min-w-0 flex-col gap-3">
    {view.tombstonesError && <Banner tone="err" action={<Button variant="ghost" size="sm" onClick={() => void onReload()}>{t("common.retry")}</Button>}>{t("remoteLinkParity.recoverError")} {view.tombstonesErrorCode && <code className="font-mono">{view.tombstonesErrorCode}</code>}</Banner>}
    {view.tombstones.length > 0 && <div className="flex min-w-0 flex-col gap-1.5"><h4 className="m-0 text-[13px] font-semibold">{t("remoteLinkParity.recoverTitle")}</h4>{view.tombstones.map(item => <TombstoneRow item={item} key={item.linkId} disabled={busyOperation !== null} onRecover={() => onRecover({ linkId: item.linkId, alias: item.alias })} />)}</div>}
    <div className="flex min-w-0 flex-col gap-1.5"><h4 className="m-0 text-[13px] font-semibold">{t("remoteLinkParity.operationsTitle")}</h4>{(operationError || view.operationsError) && <Banner tone="err" action={<Button variant="ghost" size="sm" onClick={() => void onReload()}>{t("common.retry")}</Button>}>{t("remoteLinkParity.operationsError")}{(operationErrorCode || view.operationsErrorCode) && <> <code className="font-mono">{operationErrorCode || view.operationsErrorCode}</code></>}</Banner>}{operations.length === 0 && !view.operationsError ? <p className="m-0 text-[12px] text-fg-muted">{t("remoteLinkParity.operationsEmpty")}</p> : operations.map(operation => <div className="flex min-w-0 flex-wrap items-center gap-2 rounded-[8px] bg-surface px-3 py-2 text-[12px] ring-1 ring-line" key={operation.operationId}><code className="font-mono">{operation.alias}</code><span className="text-fg-muted">{operation.state}</span><code className="max-w-full break-all font-mono text-fg-subtle">{operation.operationId}</code><Button variant="ghost" size="sm" className="ml-auto" onClick={() => void inspect(operation.operationId)} disabled={busyOperation !== null}>{t("remoteLinkParity.operationsDetails")}</Button>{operation.kind === "enroll" && (operation.state === "residual" || operation.state === "unknown") && <span className="text-[11px] text-fg-muted">{t("remoteLinkParity.operationsRecoverUnavailable")}</span>}{(operation.state === "residual" || operation.state === "unknown") && !operation.resolvedAt && <Button variant="danger" size="sm" onClick={() => setPendingResolve({ operationId: operation.operationId, alias: operation.alias })} disabled={busyOperation !== null}>{t("remoteLinkParity.operationsRecover")}</Button>}{details[operation.operationId] && <div className="basis-full border-t border-line pt-2"><code className="block max-w-full whitespace-pre-wrap break-words font-mono text-[11px] text-fg-subtle">{JSON.stringify(details[operation.operationId], null, 2)}</code></div>}</div>)}</div>
    <OperationResolveDialog pending={pendingResolve} busy={busyOperation !== null} onCancel={() => { if (busyOperation === null) setPendingResolve(null); }} onConfirm={() => void resolve()} />
  </div>;
}

function TombstoneRow({ item, disabled, onRecover }: { item: LinkRecoveryTombstoneView; disabled: boolean; onRecover: () => void }): ReactElement {
  const t = useT();
  return <div className="flex min-w-0 flex-wrap items-center gap-2 rounded-[8px] bg-surface px-3 py-2 text-[12px] ring-1 ring-line"><code className="font-mono">{item.alias}</code><span className="text-fg-muted">{t("remoteLinkParity.recoverDate")}: {item.revokedAt}</span><code className="max-w-full break-all font-mono text-fg-subtle">{item.linkId}</code><Button variant="danger" size="sm" className="ml-auto" onClick={onRecover} disabled={disabled}>{t("remoteLinkParity.recoverAction")}</Button></div>;
}
