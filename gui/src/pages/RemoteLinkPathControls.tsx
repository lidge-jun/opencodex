import { useEffect, useRef, useState, type ReactElement } from "react";
import { Button } from "@/components/ui-v2/button";
import { useT } from "../i18n/shared";
import { Banner } from "../components/v2-startup/primitives";
import { IconPlus, IconTrash } from "../icons";
import { editLinkRoutes, fetchLinkRoutes } from "../remote-link-parity-api";
import type { LinkRouteListView, LinkRowWire } from "../remote-link-api";

function RouteRemoveDialog({ open, route, busy, onCancel, onConfirm }: { open: boolean; route: string | null; busy: boolean; onCancel: () => void; onConfirm: () => void }): ReactElement {
  const t = useT();
  const ref = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) { if (typeof dialog.showModal === "function") dialog.showModal(); else dialog.setAttribute("open", ""); window.setTimeout(() => cancelRef.current?.focus(), 0); }
    if (!open && dialog.open) dialog.close();
  }, [open]);
  return (
    <dialog ref={ref} aria-labelledby="remote-link-path-remove-title" onCancel={event => { event.preventDefault(); onCancel(); }} className="remote-link-path-confirm-dialog m-auto w-[min(440px,calc(100vw-24px))] rounded-[14px] border-0 bg-surface p-1 text-fg shadow-lg ring-1 ring-line backdrop:bg-black/40">
      {open && <>
        <div className="flex flex-col gap-2 rounded-[10px] bg-bg px-5 py-4 ring-1 ring-line">
          <h3 id="remote-link-path-remove-title" className="m-0 text-[16px] font-semibold">{t("remoteLinkParity.pathsRemoveConfirmTitle")}</h3>
          <p className="m-0 text-[14px] leading-5 text-fg-muted">{t("remoteLinkParity.pathsRemoveConfirmBody", { route: route ?? "" })}</p>
        </div>
        <div className="flex justify-end gap-2 px-2 py-2"><Button ref={cancelRef} variant="ghost" onClick={onCancel}>{t("link.cancel")}</Button><Button variant="danger" onClick={onConfirm} disabled={busy}>{t("remoteLinkParity.pathsRemove")}</Button></div>
      </>}
    </dialog>
  );
}

function PathEditor({ apiBase, row }: { apiBase: string; row: LinkRowWire }): ReactElement {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<LinkRouteListView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [removeRoute, setRemoveRoute] = useState<string | null>(null);

  const load = async () => {
    setLoading(true); setError(false);
    try { setView(await fetchLinkRoutes(apiBase, row.id)); } catch { setError(true); }
    finally { setLoading(false); }
  };
  const edit = async (body: Record<string, unknown>) => {
    setBusy(true); setError(false);
    try { setView(await editLinkRoutes(apiBase, row.id, body)); } catch { setError(true); }
    finally { setBusy(false); }
  };
  const reorder = (from: number, to: number) => {
    const next = [...routes];
    [next[from], next[to]] = [next[to]!, next[from]!];
    void edit({ op: "order", routes: next });
  };
  const routes = view?.routes ?? row.routes?.map(route => route.name) ?? [row.alias];
  return (
    <details className="rounded-[9px] bg-surface ring-1 ring-line" open={open} onToggle={event => { const next = event.currentTarget.open; setOpen(next); if (next && !view && !loading) void load(); }}>
      <summary className="cursor-pointer list-none px-3 py-2.5 text-[13px] font-medium focus-visible:outline-2 focus-visible:outline-highlight">{t("remoteLinkParity.pathsShow")} <span className="ml-1 text-fg-muted">({routes.length})</span></summary>
      <div className="flex min-w-0 flex-col gap-2 border-t border-line px-3 py-3">
        {loading && <p className="m-0 text-[12px] text-fg-muted" role="status">{t("remoteLinkParity.pathsLoading")}</p>}
        {error && <Banner tone="err" action={<Button variant="ghost" size="sm" onClick={() => void load()}>{t("common.retry")}</Button>}>{t("remoteLinkParity.pathsError")}</Banner>}
        {view?.exclusive && <p className="m-0 text-[12px] text-fg-muted">{t("remoteLinkParity.pathsExclusive")}</p>}
        <ol className="m-0 flex min-w-0 flex-col gap-1.5 pl-5 text-[12px]">
          {routes.map((route, index) => <li key={route} className="flex min-w-0 flex-wrap items-center gap-2"><code className="min-w-0 flex-1 break-all font-mono">{route}</code><span className="text-fg-subtle">{route === (view?.pin ?? row.alias) ? t("remoteLinkParity.pathsPin") : ""}</span>{!view?.exclusive && route !== row.alias && <Button variant="ghost" size="sm" onClick={() => setRemoveRoute(route)} disabled={busy}><IconTrash />{t("remoteLinkParity.pathsRemove")}</Button>}{!view?.exclusive && index > 0 && <Button variant="ghost" size="sm" onClick={() => reorder(index, index - 1)} disabled={busy} aria-label={t("remoteLinkParity.pathsUp")}>&uarr;</Button>}{!view?.exclusive && index < routes.length - 1 && <Button variant="ghost" size="sm" onClick={() => reorder(index, index + 1)} disabled={busy} aria-label={t("remoteLinkParity.pathsDown")}>&darr;</Button>}</li>)}
        </ol>
        {!view?.exclusive && <form className="flex min-w-0 flex-wrap gap-2" onSubmit={event => { event.preventDefault(); const route = draft.trim(); if (!route) return; void edit({ op: "add", route }); setDraft(""); }}><label className="sr-only" htmlFor={`remote-link-route-${row.id}`}>{t("remoteLinkParity.pathsAdd")}</label><input id={`remote-link-route-${row.id}`} className="input min-w-0 flex-1 font-mono" value={draft} onChange={event => setDraft(event.target.value)} placeholder={t("remoteLinkParity.pathsPlaceholder")} /><Button variant="outline" type="submit" disabled={busy || !draft.trim()}><IconPlus />{t("remoteLinkParity.pathsAdd")}</Button></form>}
        <RouteRemoveDialog open={removeRoute !== null} route={removeRoute} busy={busy} onCancel={() => setRemoveRoute(null)} onConfirm={() => { const route = removeRoute; setRemoveRoute(null); if (route) void edit({ op: "remove", route }); }} />
      </div>
    </details>
  );
}

export function RemoteLinkPathControls({ apiBase, rows }: { apiBase: string; rows: readonly LinkRowWire[] }): ReactElement | null {
  const t = useT();
  const homeRows = rows.filter(row => row.direction === "hub-initiated");
  if (homeRows.length === 0) return null;
  return <section className="remote-link-panel flex min-w-0 flex-col gap-2 rounded-[12px] bg-surface p-4 ring-1 ring-line" aria-labelledby="remote-link-paths-title">
    <div><h3 id="remote-link-paths-title" className="m-0 text-[15px] font-semibold">{t("remoteLinkParity.pathsTitle")}</h3><p className="m-0 mt-1 text-[13px] leading-5 text-fg-muted">{t("remoteLinkParity.pathsHint")}</p></div>
    <div className="flex min-w-0 flex-col gap-2">{homeRows.map(row => <PathEditor apiBase={apiBase} row={row} key={row.id} />)}</div>
  </section>;
}
