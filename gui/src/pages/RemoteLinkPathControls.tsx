import { useEffect, useRef, useState, type ReactElement } from "react";
import { Button } from "@/components/ui-v2/button";
import { useT } from "../i18n/shared";
import { Banner } from "../components/v2-startup/primitives";
import { IconPlus, IconTrash } from "../icons";
import { editLinkRoutes, fetchLinkRoutes, routeListFromError } from "../remote-link-parity-api";
import { LinkApiError, type LinkRouteListView, type LinkRowWire } from "../remote-link-api";

const ROUTE_REQUEST_DEADLINE_MS = 20_000;
function routeEditMatches(routes: string[], body: Record<string, unknown>): boolean {
  if (body.op === "add") return typeof body.route === "string" && routes.includes(body.route);
  if (body.op === "remove") return typeof body.route === "string" && !routes.includes(body.route);
  if (body.op === "order") return Array.isArray(body.routes) && body.routes.length === routes.length && body.routes.every((route, index) => route === routes[index]);
  return false;
}

const partialSaveKey = (linkId: string): string => `opencodex.remote-link.route-partial.${linkId}`;
function hasPartialSave(linkId: string): boolean {
  try { return typeof window !== "undefined" && window.localStorage.getItem(partialSaveKey(linkId)) === "1"; } catch { return false; }
}
function markPartialSave(linkId: string): void {
  try { window.localStorage.setItem(partialSaveKey(linkId), "1"); } catch { /* storage can be unavailable */ }
}
function clearPartialSave(linkId: string): void {
  try { window.localStorage.removeItem(partialSaveKey(linkId)); } catch { /* storage can be unavailable */ }
}

function RouteRemoveDialog({ open, alias, route, busy, onCancel, onConfirm }: { open: boolean; alias: string; route: string | null; busy: boolean; onCancel: () => void; onConfirm: () => void }): ReactElement {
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
          <p className="m-0 text-[14px] leading-5 text-fg-muted">{t("remoteLinkParity.pathsRemoveConfirmBody", { alias, route: route ?? "" })}</p>
        </div>
        <div className="flex justify-end gap-2 px-2 py-2"><Button ref={cancelRef} variant="ghost" onClick={onCancel}>{t("link.cancel")}</Button><Button variant="danger" onClick={onConfirm} disabled={busy}>{t("remoteLinkParity.pathsRemove")}</Button></div>
      </>}
    </dialog>
  );
}

function PathEditor({ apiBase, row, statusGeneration, getStatusGeneration, getStatusStartedGeneration, onRoutesChanged, routeRequestDeadlineMs }: { apiBase: string; row: LinkRowWire; statusGeneration: number; getStatusGeneration: () => number; getStatusStartedGeneration: () => number; onRoutesChanged?: () => void; routeRequestDeadlineMs: number }): ReactElement {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<LinkRouteListView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<"read" | "write" | null>(null);
  const [errorDetail, setErrorDetail] = useState<LinkApiError | null>(null);
  const [partialSave, setPartialSave] = useState(() => hasPartialSave(row.id));
  const [editStatusGeneration, setEditStatusGeneration] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [routeOutcomeUnknown, setRouteOutcomeUnknown] = useState(false);
  const [routeOutcomeDismissible, setRouteOutcomeDismissible] = useState(false);
  const [viewOverride, setViewOverride] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [missingRoutesVerified, setMissingRoutesVerified] = useState(false);
  const [removeRoute, setRemoveRoute] = useState<string | null>(null);
  const requestSequence = useRef(0);
  const editInFlight = useRef(false);
  const unknownEditBody = useRef<Record<string, unknown> | null>(null);
  const unknownDraftAtStart = useRef<string | null>(null);
  const draftRef = useRef(draft);
  const unknownDismissTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const missingRoutesRefreshGeneration = useRef<number | null>(null);
  const loadRef = useRef<((background?: boolean) => Promise<void>) | null>(null);
  const rowRoutesSignature = row.routes?.map(route => `${route.name}|${route.eligibleAt ?? ""}|${route.lastOutcome?.class ?? ""}|${route.lastOutcome?.at ?? ""}`).join("\u0001") ?? "missing";
  const previousRowRoutesSignature = useRef(rowRoutesSignature);

  const readStableRoutes = async (sequence: number): Promise<LinkRouteListView | null> => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (sequence !== requestSequence.current) return null;
      const statusAtStart = getStatusGeneration();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), routeRequestDeadlineMs);
      let next: LinkRouteListView;
      try {
        next = await fetchLinkRoutes(apiBase, row.id, controller.signal);
      } finally {
        clearTimeout(timer);
      }
      if (sequence !== requestSequence.current) return null;
      if (getStatusGeneration() === statusAtStart) return next;
    }
    return null;
  };
  const clearUnknownDismissTimer = () => {
    if (unknownDismissTimer.current !== null) clearTimeout(unknownDismissTimer.current);
    unknownDismissTimer.current = null;
  };
  const startUnknownOutcome = (body: Record<string, unknown>) => {
    unknownEditBody.current = body;
    unknownDraftAtStart.current = draftRef.current;
    setRouteOutcomeUnknown(true);
    setRouteOutcomeDismissible(false);
    clearUnknownDismissTimer();
    unknownDismissTimer.current = setTimeout(() => {
      if (unknownEditBody.current === body) setRouteOutcomeDismissible(true);
    }, routeRequestDeadlineMs);
  };
  const dismissUnknownOutcome = () => {
    clearUnknownDismissTimer();
    unknownEditBody.current = null;
    unknownDraftAtStart.current = null;
    setRouteOutcomeUnknown(false);
    setRouteOutcomeDismissible(false);
    setEditStatusGeneration(null);
    void loadRef.current?.();
  };

  useEffect(() => {
    if (previousRowRoutesSignature.current !== rowRoutesSignature) {
      previousRowRoutesSignature.current = rowRoutesSignature;
    }
    if (!editInFlight.current && editStatusGeneration !== null && statusGeneration > editStatusGeneration) {
      // eslint-disable-next-line react-hooks/set-state-in-effect, react/react-compiler, react-doctor/no-adjust-state-on-prop-change -- clear the optimistic fence only after a newer committed status.
      setEditStatusGeneration(null);
    }
  }, [editStatusGeneration, rowRoutesSignature, statusGeneration]);

  const load = async (background = false) => {
    const sequence = ++requestSequence.current;
    if (row.routes === undefined) setMissingRoutesVerified(false);
    if (background) {
      setRefreshing(true);
    } else {
      setRefreshing(false);
      setLoading(true); setError(null); setErrorDetail(null); setSaved(false);
      setViewOverride(view !== null);
    }
    try {
      const next = await readStableRoutes(sequence);
      if (!next) {
        if (!background && sequence === requestSequence.current) setError("read");
        return;
      }
      setView(next); setViewOverride(true);
      if (unknownEditBody.current && routeEditMatches(next.routes, unknownEditBody.current)) {
        const body = unknownEditBody.current;
        unknownEditBody.current = null;
        clearUnknownDismissTimer();
        setRouteOutcomeUnknown(false);
        setRouteOutcomeDismissible(false);
        setSaved(true);
        if (body.op === "add" && draftRef.current === unknownDraftAtStart.current) setDraft("");
        clearPartialSave(row.id);
      }
      if (row.routes === undefined) setMissingRoutesVerified(true);
      if (background && error === "read") { setError(null); setErrorDetail(null); }
    } catch {
      if (sequence === requestSequence.current && (!background || (!partialSave && error !== "write"))) setError("read");
    } finally {
      if (sequence === requestSequence.current) {
        if (background) setRefreshing(false);
        else setLoading(false);
      }
    }
  };
  useEffect(() => { loadRef.current = load; });
  useEffect(() => { draftRef.current = draft; }, [draft]);
  useEffect(() => clearUnknownDismissTimer, []);

  useEffect(() => {
    if (row.routes === undefined) {
      // eslint-disable-next-line react-hooks/set-state-in-effect, react/react-compiler, react-doctor/no-adjust-state-on-prop-change -- a new status generation invalidates the prior route read.
      setMissingRoutesVerified(false);
    } else {
      // eslint-disable-next-line react-hooks/set-state-in-effect, react/react-compiler, react-doctor/no-adjust-state-on-prop-change -- an explicit route list is server-authoritative.
      setMissingRoutesVerified(true);
    }
  }, [row.routes, statusGeneration]);

  const reloadSavedRoutes = async () => {
    const sequence = ++requestSequence.current;
    if (row.routes === undefined) setMissingRoutesVerified(false);
    setRefreshing(false);
    setLoading(true); setError(null); setErrorDetail(null);
    try {
      const saved = await readStableRoutes(sequence);
      if (saved) { setView(saved); setViewOverride(true); if (row.routes === undefined) setMissingRoutesVerified(true); }
    } catch { /* keep the persisted-but-unapplied warning and disable edits */ }
    finally { if (sequence === requestSequence.current) setLoading(false); }
  };
  const edit = async (body: Record<string, unknown>): Promise<boolean> => {
    const sequence = ++requestSequence.current;
    editInFlight.current = true;
    setBusy(true); setLoading(false); setRefreshing(false); setError(null); setErrorDetail(null); setSaved(false); setRouteOutcomeUnknown(false); setRouteOutcomeDismissible(false); unknownEditBody.current = null; unknownDraftAtStart.current = null; clearUnknownDismissTimer();
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, routeRequestDeadlineMs);
    try {
      const next = await editLinkRoutes(apiBase, row.id, body, controller.signal);
      if (sequence !== requestSequence.current) return false;
      setEditStatusGeneration(getStatusStartedGeneration());
      setView(next); setViewOverride(true); setSaved(true);
      if (row.routes === undefined) setMissingRoutesVerified(true);
      clearPartialSave(row.id);
      onRoutesChanged?.();
      return true;
    } catch (caught) {
      if (sequence !== requestSequence.current) return false;
      if (timedOut) {
        setError(null);
        setErrorDetail(null);
        startUnknownOutcome(body);
        setEditStatusGeneration(getStatusStartedGeneration());
        setRouteOutcomeUnknown(true);
        setViewOverride(view !== null);
        setLoading(true);
        try {
          const saved = await readStableRoutes(sequence);
          if (saved) {
            const matched = routeEditMatches(saved.routes, body);
            setView(saved); setViewOverride(true);
            if (row.routes === undefined) setMissingRoutesVerified(true);
            if (matched) {
              unknownEditBody.current = null;
              clearUnknownDismissTimer();
              setRouteOutcomeUnknown(false);
              setRouteOutcomeDismissible(false);
              setSaved(true);
              if (body.op === "add" && draftRef.current === unknownDraftAtStart.current) setDraft("");
              clearPartialSave(row.id);
            }
            onRoutesChanged?.();
          }
        } catch { /* the reconciliation read has its own deadline */ }
        finally { if (sequence === requestSequence.current) setLoading(false); }
      } else if (!(caught instanceof LinkApiError) || (caught.code === "unknown" && caught.status >= 500) || (caught.code === "invalid_body" && caught.status >= 200 && caught.status < 300)) {
        setError(null);
        setErrorDetail(null);
        startUnknownOutcome(body);
        setEditStatusGeneration(getStatusStartedGeneration());
        setRouteOutcomeUnknown(true);
        setViewOverride(view !== null);
        setLoading(true);
        try {
          const saved = await readStableRoutes(sequence);
          if (saved) {
            const matched = routeEditMatches(saved.routes, body);
            setView(saved); setViewOverride(true);
            if (row.routes === undefined) setMissingRoutesVerified(true);
            if (matched) {
              unknownEditBody.current = null;
              clearUnknownDismissTimer();
              setRouteOutcomeUnknown(false);
              setRouteOutcomeDismissible(false);
              setSaved(true);
              if (body.op === "add" && draftRef.current === unknownDraftAtStart.current) setDraft("");
              clearPartialSave(row.id);
            }
            onRoutesChanged?.();
          }
        } catch { /* the reconciliation read has its own deadline */ }
        finally { if (sequence === requestSequence.current) setLoading(false); }
      } else if (caught instanceof LinkApiError && caught.code === "routes_stored_reload_failed") {
        markPartialSave(row.id);
        setPartialSave(true);
        setErrorDetail(caught);
        const persisted = routeListFromError(caught, row.id);
        if (persisted) { setEditStatusGeneration(getStatusStartedGeneration()); setView(persisted); setViewOverride(true); if (row.routes === undefined) setMissingRoutesVerified(true); }
        setLoading(true);
        try {
          const saved = await readStableRoutes(sequence);
          const matchesPersisted = saved && (!persisted || (saved.routes.length === persisted.routes.length && saved.routes.every((route, index) => route === persisted.routes[index])));
          if (saved && matchesPersisted) { setEditStatusGeneration(getStatusStartedGeneration()); setView(saved); setViewOverride(true); if (row.routes === undefined) setMissingRoutesVerified(true); }
        } catch { /* retain the partial-success notice and the last known list */ }
        finally { if (sequence === requestSequence.current) { setLoading(false); setError(null); onRoutesChanged?.(); } }
      } else {
        setEditStatusGeneration(null);
        if (row.routes === undefined) setMissingRoutesVerified(false);
        setViewOverride(view !== null);
        setError("write");
        if (caught instanceof LinkApiError) setErrorDetail(caught);
      }
    } finally {
      clearTimeout(timer);
      editInFlight.current = false;
      if (sequence === requestSequence.current) setBusy(false);
    }
    return false;
  };
  const reorder = (from: number, to: number) => {
    const next = [...routes];
    [next[from], next[to]] = [next[to]!, next[from]!];
    void edit({ op: "order", routes: next });
  };
  const viewFresh = view !== null && row.routes !== undefined && (row.routes
    ? row.routes.length === view.routes.length && row.routes.every((route, index) => route.name === view.routes[index])
    : false);
  const singleRouteFallback = view !== null && row.routes === undefined && view.routes.length === 1 && view.routes[0] === row.alias;
  const shownView = view !== null && (viewOverride || viewFresh || singleRouteFallback) ? view : null;
  const routes = shownView?.routes ?? row.routes?.map(route => route.name) ?? [row.alias];
  const canShowEditor = shownView !== null && !row.exclusive && !shownView.exclusive && !partialSave;
  const localEditPending = editStatusGeneration !== null && statusGeneration <= editStatusGeneration;
  const statusRoutesDiffer = view !== null && row.routes !== undefined && !localEditPending
    && (row.routes.length !== view.routes.length || row.routes.some((route, index) => route.name !== view.routes[index]));
  const routeReadNeeded = view !== null && (row.routes === undefined || statusRoutesDiffer);
  const canType = canShowEditor && !statusRoutesDiffer && !loading && !busy;
  const canMutate = canType && (row.routes !== undefined || missingRoutesVerified) && !refreshing && !routeOutcomeUnknown;
  useEffect(() => {
    if (routeReadNeeded && !loading && !busy && !refreshing && editStatusGeneration === null
      && (row.routes !== undefined || !missingRoutesVerified)
      && missingRoutesRefreshGeneration.current !== statusGeneration) {
      missingRoutesRefreshGeneration.current = statusGeneration;
      // eslint-disable-next-line react-doctor/no-set-state-after-await-in-effect -- load fences every state update by request sequence.
      void loadRef.current?.(true);
    }
  }, [routeReadNeeded, row.routes, loading, busy, refreshing, missingRoutesVerified, editStatusGeneration, statusGeneration]);
  const acknowledgePartialSave = async () => {
    const sequence = ++requestSequence.current;
    if (row.routes === undefined) setMissingRoutesVerified(false);
    setRefreshing(false);
    setLoading(true); setError(null); setErrorDetail(null);
    try {
      const next = await readStableRoutes(sequence);
      if (!next) {
        if (sequence === requestSequence.current) setError("read");
        return;
      }
      clearPartialSave(row.id);
      setPartialSave(false);
      setView(next); setViewOverride(true);
      if (row.routes === undefined) setMissingRoutesVerified(true);
    } catch {
      if (sequence === requestSequence.current) setError("read");
    } finally {
      if (sequence === requestSequence.current) setLoading(false);
    }
  };
  return (
    <details className="rounded-[9px] bg-surface ring-1 ring-line" open={open} onToggle={event => { if (event.target !== event.currentTarget) return; const next = event.currentTarget.open; setOpen(next); if (next && !busy) void load(); }}>
      <summary className="cursor-pointer list-none px-3 py-2.5 text-[13px] font-medium focus-visible:outline-2 focus-visible:outline-highlight"><span className="break-all">{row.alias}</span> <span className="text-fg-muted">({row.id})</span> <span className="ml-1 text-fg-muted">{t("remoteLinkParity.pathsShow")} ({routes.length})</span>{row.route && <code className="ml-2 max-w-full break-all text-[11px] text-fg-subtle">{row.route.name}</code>}{row.explicitRoute && <code className="ml-2 max-w-full break-all text-[11px] text-fg-subtle">{row.explicitRoute.user}@{row.explicitRoute.proxyCommand}:{row.explicitRoute.port}{row.explicitRoute.identityFile ? ` ${row.explicitRoute.identityFile}` : ""}</code>}{row.routeBlocked && <code className="ml-2 break-all text-[11px] text-danger">{row.routeBlocked}</code>}</summary>
      <div className="flex min-w-0 flex-col gap-2 border-t border-line px-3 py-3">
        <div className="flex justify-end"><Button variant="ghost" size="sm" onClick={() => void load()} disabled={loading || refreshing || busy}>{t("common.retry")}</Button></div>
        {loading && <p className="m-0 text-[12px] text-fg-muted" role="status">{t("remoteLinkParity.pathsLoading")}</p>}
        {partialSave && <Banner tone="warn" action={<div className="flex flex-wrap gap-2"><Button variant="ghost" size="sm" disabled={busy || loading} onClick={() => void reloadSavedRoutes()}>{t("common.retry")}</Button><Button variant="outline" size="sm" disabled={busy || loading} onClick={() => void acknowledgePartialSave()}>{t("remoteLinkParity.pathsPartialAcknowledge")}</Button></div>}><span>{t("remoteLinkParity.pathsSaved")} {t("remoteLinkParity.pathsPartialSaveError")}</span>{errorDetail && <> <code className="font-mono">{errorDetail.code}</code>{errorDetail.hint && <> <span className="text-fg-muted">{errorDetail.hint}</span></>}</>}</Banner>}
        {saved && !partialSave && <Banner tone="ok">{t("remoteLinkParity.pathsSaved")}</Banner>}
        {routeOutcomeUnknown && <Banner tone="warn" action={routeOutcomeDismissible ? <Button variant="ghost" size="sm" disabled={busy || loading} onClick={dismissUnknownOutcome}>{t("common.retry")}</Button> : undefined}>{t("remoteLinkParity.pathsOutcomeUnknown")}</Banner>}
        {error && <Banner tone="err" action={<Button variant="ghost" size="sm" onClick={() => void load()}>{t("common.retry")}</Button>}>{t(error === "write" ? "remoteLinkParity.pathsSaveError" : "remoteLinkParity.pathsError")}{errorDetail && <> <code className="font-mono">{errorDetail.code}</code>{typeof errorDetail.details?.cause === "string" && <> <span className="text-fg-muted">{errorDetail.details.cause}</span></>}{errorDetail.hint && <> <span className="text-fg-muted">{errorDetail.hint}</span></>}</>}</Banner>}
        {shownView?.exclusive && <p className="m-0 text-[12px] text-fg-muted">{t(row.explicitRoute ? "remoteLinkParity.pathsExclusive" : "remoteLinkParity.pathsExclusiveAlias")}</p>}
        <ol className="m-0 flex min-w-0 flex-col gap-1.5 pl-5 text-[12px]">
          {routes.map((route, index) => { const status = row.routes?.find(item => item.name === route); return <li key={route} className="flex min-w-0 flex-wrap items-center gap-2"><code className="min-w-0 flex-1 break-all font-mono">{route}</code><span className="text-fg-subtle">{route === (shownView?.pin ?? row.alias) ? t("remoteLinkParity.pathsPin") : ""}</span>{status?.eligibleAt && <time className="text-[11px] text-fg-subtle" dateTime={status.eligibleAt}>{status.eligibleAt}</time>}{status?.lastOutcome && <code className="text-[11px] text-fg-subtle">{status.lastOutcome.class}</code>}{canShowEditor && route !== row.alias && <Button variant="ghost" size="sm" onClick={() => setRemoveRoute(route)} disabled={!canMutate} aria-disabled={!canMutate}><IconTrash />{t("remoteLinkParity.pathsRemove")}</Button>}{canShowEditor && index > 0 && <Button variant="ghost" size="sm" onClick={() => reorder(index, index - 1)} disabled={!canMutate} aria-disabled={!canMutate} aria-label={t("remoteLinkParity.pathsUp")}>&uarr;</Button>}{canShowEditor && index < routes.length - 1 && <Button variant="ghost" size="sm" onClick={() => reorder(index, index + 1)} disabled={!canMutate} aria-disabled={!canMutate} aria-label={t("remoteLinkParity.pathsDown")}>&darr;</Button>}</li>; })}
        </ol>
        {canShowEditor && <form className="flex min-w-0 flex-wrap gap-2" onSubmit={async event => { event.preventDefault(); if (!canMutate) return; const route = draft.trim(); if (!route) return; if (await edit({ op: "add", route })) setDraft(""); }}><label className="sr-only" htmlFor={`remote-link-route-${row.id}`}>{t("remoteLinkParity.pathsAdd")}</label><input id={`remote-link-route-${row.id}`} className="input min-w-0 flex-1 font-mono" value={draft} onChange={event => setDraft(event.target.value)} placeholder={t("remoteLinkParity.pathsPlaceholder")} disabled={!canType} /><Button variant="outline" type="submit" disabled={!canMutate || !draft.trim()}><IconPlus />{t("remoteLinkParity.pathsAdd")}</Button></form>}
        <RouteRemoveDialog open={removeRoute !== null} alias={row.alias} route={removeRoute} busy={busy} onCancel={() => setRemoveRoute(null)} onConfirm={() => { const route = removeRoute; setRemoveRoute(null); if (route) void edit({ op: "remove", route }); }} />
      </div>
    </details>
  );
}

export function RemoteLinkPathControls({ apiBase, rows, statusGeneration, getStatusGeneration, getStatusStartedGeneration, onRoutesChanged, routeRequestDeadlineMs = ROUTE_REQUEST_DEADLINE_MS }: { apiBase: string; rows: readonly LinkRowWire[]; statusGeneration: number; getStatusGeneration: () => number; getStatusStartedGeneration: () => number; onRoutesChanged?: () => void; routeRequestDeadlineMs?: number }): ReactElement | null {
  const t = useT();
  const homeRows = rows.filter(row => row.direction === "hub-initiated");
  if (homeRows.length === 0) return null;
  return <section className="remote-link-panel flex min-w-0 flex-col gap-2 rounded-[12px] bg-surface p-4 ring-1 ring-line" aria-labelledby="remote-link-paths-title">
    <div><h3 id="remote-link-paths-title" className="m-0 text-[15px] font-semibold">{t("remoteLinkParity.pathsTitle")}</h3><p className="m-0 mt-1 text-[13px] leading-5 text-fg-muted">{t("remoteLinkParity.pathsHint")}</p></div>
    <div className="flex min-w-0 flex-col gap-2">{homeRows.map(row => <PathEditor apiBase={apiBase} row={row} statusGeneration={statusGeneration} getStatusGeneration={getStatusGeneration} getStatusStartedGeneration={getStatusStartedGeneration} onRoutesChanged={onRoutesChanged} routeRequestDeadlineMs={routeRequestDeadlineMs} key={row.id} />)}</div>
  </section>;
}
