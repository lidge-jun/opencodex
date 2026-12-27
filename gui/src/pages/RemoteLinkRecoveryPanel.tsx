import { useEffect, useRef, useState, type ReactElement } from "react";
import { Button } from "@/components/ui-v2/button";
import { useT } from "../i18n/shared";
import { Banner } from "../components/v2-startup/primitives";
import { fetchLinkRecovery, recoverLink, type LinkRecoveryTombstoneView, type LinkRecoveryView } from "../remote-link-parity-api";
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
    {pending && <><div className="flex flex-col gap-2 rounded-[10px] bg-bg px-5 py-4 ring-1 ring-line"><h3 id="remote-link-recovery-confirm-title" className="m-0 text-[16px] font-semibold">{t("remoteLinkParity.recoverConfirmTitle")}</h3><p className="m-0 text-[14px] leading-5 text-fg-muted">{t("remoteLinkParity.recoverConfirmBody", { alias: pending.alias })}</p></div><div className="flex justify-end gap-2 px-2 py-2"><Button ref={cancelRef} variant="ghost" onClick={onCancel}>{t("link.cancel")}</Button><Button variant="danger" onClick={onConfirm} disabled={busy}>{t("remoteLinkParity.recoverAction")}</Button></div></>}
  </dialog>;
}

export function RemoteLinkRecoveryPanel({ apiBase }: { apiBase: string }): ReactElement {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<{ kind: "idle" | "loading" | "ready" | "error"; view?: LinkRecoveryView }>({ kind: "idle" });
  const [pending, setPending] = useState<PendingRecovery | null>(null);
  const [busy, setBusy] = useState(false);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const load = async () => {
    setState({ kind: "loading" });
    try { setState({ kind: "ready", view: await fetchLinkRecovery(apiBase) }); } catch { setState({ kind: "error" }); }
  };
  const run = async () => {
    if (!pending) return;
    setBusy(true);
    try { await recoverLink(apiBase, { linkId: pending.linkId }); setPending(null); setErrorCode(null); await load(); }
    catch (error) { setPending(null); setErrorCode(error instanceof LinkApiError ? error.code : "unknown"); setState({ kind: "error" }); }
    finally { setBusy(false); }
  };
  return <section className="remote-link-panel flex min-w-0 flex-col gap-2 rounded-[12px] bg-surface p-4 ring-1 ring-line" aria-labelledby="remote-link-recovery-title">
    <div className="flex flex-wrap items-center justify-between gap-3"><div className="min-w-0"><h3 id="remote-link-recovery-title" className="m-0 text-[15px] font-semibold">{t("remoteLinkParity.recoverTitle")}</h3><p className="m-0 mt-1 text-[13px] leading-5 text-fg-muted">{t("remoteLinkParity.recoverHint")}</p></div><Button variant="outline" size="sm" aria-expanded={open} aria-controls="remote-link-recovery-body" onClick={() => { const next = !open; setOpen(next); if (next && state.kind === "idle") void load(); }}>{open ? t("remoteLinkParity.recoverHide") : t("remoteLinkParity.recoverShow")}</Button></div>
    {open && <div id="remote-link-recovery-body" className="flex min-w-0 flex-col gap-3 rounded-[9px] bg-bg p-3 ring-1 ring-line" aria-live="polite">
      {state.kind === "loading" && <p className="m-0 text-[13px] text-fg-muted" role="status">{t("remoteLinkParity.recoverLoading")}</p>}
      {state.kind === "error" && <Banner tone="err" action={<Button variant="ghost" size="sm" onClick={() => void load()}>{t("common.retry")}</Button>}>{t("remoteLinkParity.recoverError")}{errorCode && <> <code className="font-mono">{errorCode}</code></>}</Banner>}
      {state.kind === "ready" && state.view && <RecoveryContents view={state.view} onRecover={setPending} />}
    </div>}
    <RecoveryConfirmDialog pending={pending} busy={busy} onCancel={() => setPending(null)} onConfirm={() => void run()} />
  </section>;
}

function RecoveryContents({ view, onRecover }: { view: LinkRecoveryView; onRecover: (pending: PendingRecovery) => void }): ReactElement {
  const t = useT();
  const operations = view.operations;
  if (view.tombstones.length === 0 && operations.length === 0) return <p className="m-0 text-center text-[13px] text-fg-muted">{t("remoteLinkParity.recoverEmpty")}</p>;
  return <div className="flex min-w-0 flex-col gap-3">
    {view.tombstones.length > 0 && <div className="flex min-w-0 flex-col gap-1.5"><h4 className="m-0 text-[13px] font-semibold">{t("remoteLinkParity.recoverTitle")}</h4>{view.tombstones.map(item => <TombstoneRow item={item} key={item.linkId} onRecover={() => onRecover({ linkId: item.linkId, alias: item.alias })} />)}</div>}
    <div className="flex min-w-0 flex-col gap-1.5"><h4 className="m-0 text-[13px] font-semibold">{t("remoteLinkParity.operationsTitle")}</h4>{operations.length === 0 ? <p className="m-0 text-[12px] text-fg-muted">{t("remoteLinkParity.operationsEmpty")}</p> : operations.map(operation => <div className="flex min-w-0 flex-wrap items-center gap-2 rounded-[8px] bg-surface px-3 py-2 text-[12px] ring-1 ring-line" key={operation.operationId}><code className="font-mono">{operation.alias}</code><span className="text-fg-muted">{operation.state}</span><code className="max-w-full break-all font-mono text-fg-subtle">{operation.operationId}</code></div>)}</div>
  </div>;
}

function TombstoneRow({ item, onRecover }: { item: LinkRecoveryTombstoneView; onRecover: () => void }): ReactElement {
  const t = useT();
  return <div className="flex min-w-0 flex-wrap items-center gap-2 rounded-[8px] bg-surface px-3 py-2 text-[12px] ring-1 ring-line"><code className="font-mono">{item.alias}</code><span className="text-fg-muted">{t("remoteLinkParity.recoverDate")}: {item.revokedAt}</span><code className="max-w-full break-all font-mono text-fg-subtle">{item.linkId}</code><Button variant="danger" size="sm" className="ml-auto" onClick={onRecover}>{t("remoteLinkParity.recoverAction")}</Button></div>;
}
