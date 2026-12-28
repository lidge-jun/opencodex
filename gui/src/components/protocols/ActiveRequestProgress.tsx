import { useEffect, useRef, useState } from "react";
import {
  normalizeClientDeliveryLiveSnapshot,
  type ClientDeliveryLiveSnapshot,
  type LiveUpstreamGenerationFacts,
} from "../../../../src/usage/client-delivery-live";
import type { ClientDeliveryFacts } from "../../../../src/usage/client-delivery";
import { IconX } from "../../icons";
import { useI18n, type TFn } from "../../i18n/shared";
import {
  clientDeliveryLiveRequestUrl,
  clientDeliveryModeLabelKey,
  formatClientDeliveryBytes,
  formatClientDeliveryDuration,
  formatClientDeliveryRate,
} from "../../client-delivery-live-format";
import { ClientDeliveryPanel } from "./ClientDeliveryPanel";

export const LIVE_REQUEST_POLL_MS = 1000;
export const LIVE_REQUEST_TIMEOUT_MS = 5000;

function factsOf(snapshot: ClientDeliveryLiveSnapshot): ClientDeliveryFacts | undefined {
  return snapshot.clientDelivery;
}

/** Active requests above the completed log table, each opening the live detail dialog. */
export function ActiveRequestsPanel({
  snapshots, t, onOpen,
}: {
  snapshots: readonly ClientDeliveryLiveSnapshot[];
  t: TFn;
  onOpen: (snapshot: ClientDeliveryLiveSnapshot) => void;
}) {
  const { locale } = useI18n();
  if (snapshots.length === 0) return null;
  return (
    <section
      className="ui-v2 mx-4 mb-3 flex min-w-0 flex-col gap-2 rounded-control bg-surface-2 p-3 ring-1 ring-inset ring-line"
      aria-labelledby="logs-active-requests-title"
    >
      <h4 id="logs-active-requests-title" className="m-0 text-[13px] font-semibold text-fg">
        {t("clientDelivery.activeSection")}
      </h4>
      <div className="flex min-w-0 flex-col gap-1.5">
        {snapshots.map(snapshot => {
          const facts = factsOf(snapshot);
          return (
            <button
              key={snapshot.requestId}
              type="button"
              className="flex min-w-0 cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 rounded-[8px] px-2 py-1.5 text-left text-[12.5px] transition-colors hover:bg-accent-soft focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-highlight"
              onClick={() => onOpen(snapshot)}
              aria-label={`${t("clientDelivery.activeOpen")}: ${snapshot.requestId}`}
            >
              <span className="badge badge-green">{t("clientDelivery.liveBadge")}</span>
              <span className="min-w-0 truncate font-mono text-fg">{snapshot.requestId}</span>
              <span className="text-fg-muted">{snapshot.provider} · {snapshot.model}</span>
              <span className="text-fg-subtle tabular-nums">
                {t("clientDelivery.activeAge", { value: formatClientDeliveryDuration(snapshot.elapsedMs) })}
              </span>
              <span className="flex w-full min-w-0 flex-wrap items-center gap-x-1.5 text-[11.5px] text-fg-subtle">
                <code>stream={facts?.stream ?? "unknown"}</code>
                <span aria-hidden>·</span>
                <span>{t(clientDeliveryModeLabelKey(facts))}</span>
                {facts?.mode === "sse" && facts.textDeltas !== undefined && (
                  <>
                    <span aria-hidden>·</span>
                    <span>{facts.textDeltas} {t("clientDelivery.textDeltas")}</span>
                  </>
                )}
                {snapshot.upstreamGeneration?.semanticBytes !== undefined && (
                  <>
                    <span aria-hidden>·</span>
                    <span>{t("clientDelivery.upstreamBytes")}: {formatClientDeliveryBytes(snapshot.upstreamGeneration.semanticBytes, locale)}</span>
                  </>
                )}
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

export function UpstreamGenerationPanel({
  generation, elapsedMs, t,
}: {
  generation: LiveUpstreamGenerationFacts | undefined;
  elapsedMs: number;
  t: TFn;
}) {
  const { locale } = useI18n();
  const bytes = generation?.semanticBytes;
  const rate = bytes !== undefined
    ? formatClientDeliveryRate(bytes, elapsedMs, generation?.genStartMs, locale)
    : undefined;
  const lastOutputAge = generation?.lastOutputMs !== undefined
    ? Math.max(0, elapsedMs - generation.lastOutputMs)
    : undefined;
  return (
    <section className="log-detail-section" aria-labelledby="log-detail-upstream-generation">
      <h4 id="log-detail-upstream-generation" className="log-detail-section-title">
        {t("clientDelivery.upstreamSection")}
      </h4>
      <div className="log-detail-grid" data-upstream-generation={generation ? "observed" : "unavailable"}>
        <span className="muted">{t("clientDelivery.upstreamBytes")}</span>
        <span className="mono">{bytes === undefined ? t("clientDelivery.notMeasured") : formatClientDeliveryBytes(bytes, locale)}</span>
        <span className="muted">{t("clientDelivery.upstreamRate")}</span>
        <span className="mono">{rate ?? t("clientDelivery.notMeasured")}</span>
        <span className="muted">{t("clientDelivery.upstreamLastOutput")}</span>
        <span className="mono">
          {lastOutputAge !== undefined
            ? t("clientDelivery.elapsedAgo", { value: formatClientDeliveryDuration(lastOutputAge) })
            : generation?.semanticBytes !== undefined && generation.semanticBytes <= 0
              ? t("clientDelivery.upstreamNoOutput")
              : t("clientDelivery.notMeasured")}
        </span>
      </div>
      {generation && <p className="log-detail-notes-line muted">{t("clientDelivery.upstreamNote")}</p>}
    </section>
  );
}

interface FinalRowSummary {
  status?: number;
  clientDelivery?: unknown;
}

function finalRowSummary(value: unknown, requestId: string): FinalRowSummary | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (row.requestId !== requestId) return undefined;
  if (typeof row.status !== "number" || !Number.isFinite(row.status)) return undefined;
  return { status: row.status, clientDelivery: row.clientDelivery };
}

interface LiveRequestPollHandlers {
  onStale: (stale: boolean) => void;
  onLive: (snapshot: ClientDeliveryLiveSnapshot) => void;
  onFinished: (row: FinalRowSummary) => void;
  onUnavailable: () => void;
}

/**
 * Poll one live request until its final row appears. The returned cleanup owns every
 * allocation (in-flight fetch, its timeout and the next poll timer).
 */
function startLiveRequestPolling(apiBase: string, requestId: string, handlers: LiveRequestPollHandlers): () => void {
  let cancelled = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let requestTimeout: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  const poll = async () => {
    controller = new AbortController();
    const currentController = controller;
    requestTimeout = setTimeout(() => currentController.abort(), LIVE_REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(clientDeliveryLiveRequestUrl(apiBase, requestId), { signal: currentController.signal });
      if (!response.ok) throw new Error(`${response.status}`);
      const body = await response.json() as { active?: unknown; logs?: unknown };
      if (cancelled) return;
      handlers.onStale(false);
      const live = Array.isArray(body.active)
        ? body.active
          .map(normalizeClientDeliveryLiveSnapshot)
          .find((item): item is ClientDeliveryLiveSnapshot =>
            item !== undefined && item.requestId === requestId)
        : undefined;
      const finished = Array.isArray(body.logs)
        ? body.logs
          .map(value => finalRowSummary(value, requestId))
          .find((item): item is FinalRowSummary => item !== undefined)
        : undefined;
      if (live) handlers.onLive(live);
      if (finished) {
        handlers.onFinished(finished);
        stopped = true;
        return;
      }
      if (!live) handlers.onUnavailable();
    } catch {
      // A failed poll keeps the last observed snapshot and marks it stale.
      if (!cancelled) handlers.onStale(true);
    } finally {
      clearTimeout(requestTimeout);
      if (!cancelled && !stopped) timer = setTimeout(poll, LIVE_REQUEST_POLL_MS);
    }
  };
  void poll();
  return () => {
    cancelled = true;
    controller?.abort();
    if (requestTimeout !== undefined) clearTimeout(requestTimeout);
    if (timer !== undefined) clearTimeout(timer);
  };
}


/**
 * Live request detail (#9692): polls the existing authenticated `/api/logs` read surface for this
 * request id while it is active, then shows the final row's retained counters after completion.
 */
export function ActiveRequestDetailDialog({
  apiBase, snapshot, t, onClose,
}: {
  apiBase: string;
  snapshot: ClientDeliveryLiveSnapshot;
  t: TFn;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [current, setCurrent] = useState(snapshot);
  const [finalRow, setFinalRow] = useState<FinalRowSummary | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [pollStale, setPollStale] = useState(false);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (!el.open) el.showModal();
    return () => { if (el.open) el.close(); };
  }, []);

  const requestId = snapshot.requestId;
  useEffect(() => startLiveRequestPolling(apiBase, requestId, {
    onStale: setPollStale,
    onLive: live => {
      setCurrent(live);
      setUnavailable(false);
    },
    onFinished: row => {
      setFinalRow(row);
      setUnavailable(false);
    },
    onUnavailable: () => setUnavailable(true),
  }), [apiBase, requestId]);

  const finished = finalRow !== null;
  return (
    <dialog
      ref={dialogRef}
      className="modal-overlay"
      aria-labelledby="live-request-title"
      onCancel={event => { event.preventDefault(); onClose(); }}
    >
      <button type="button" className="modal-backdrop-dismiss" aria-label={t("common.close")} tabIndex={-1} onClick={onClose} />
      <div className="modal-card log-detail-card" onClick={event => event.stopPropagation()} role="document">
        <div className="modal-head">
          <h3 id="live-request-title" className="flex min-w-0 flex-wrap items-center gap-2.5">
            <span className={finished ? "badge badge-muted" : unavailable ? "badge badge-muted" : pollStale ? "badge badge-amber" : "badge badge-green"}>
              {t(finished ? "clientDelivery.liveFinished"
                : unavailable ? "clientDelivery.liveUnavailableBadge"
                  : pollStale ? "clientDelivery.liveStaleBadge" : "clientDelivery.liveBadge")}
            </span>
            <span>{t("clientDelivery.liveTitle")}</span>
          </h3>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} aria-label={t("common.cancel")}><IconX /></button>
        </div>

        <section className="log-detail-section" aria-labelledby="live-request-basic">
          <h4 id="live-request-basic" className="log-detail-section-title">{t("logs.detail.section.basic")}</h4>
          <div className="log-detail-grid">
            <span className="muted">{t("logs.col.request")}</span>
            <span className="mono log-detail-break">{current.requestId}</span>
            <span className="muted">{t("logs.col.provider")}</span>
            <span>{current.provider}</span>
            <span className="muted">{t("logs.col.model")}</span>
            <span className="mono">{current.model}</span>
            {!finished && (
              <>
                <span className="muted">{t("clientDelivery.requestAge")}</span>
                <span className="mono">{formatClientDeliveryDuration(current.elapsedMs)}</span>
              </>
            )}
          </div>
        </section>

        {finalRow ? (
          <ClientDeliveryPanel delivery={finalRow.clientDelivery} messages t={t} />
        ) : (
          <>
            <ClientDeliveryPanel
              delivery={current.clientDelivery}
              messages
              live={{ elapsedMs: current.elapsedMs }}
              t={t}
            />
            {unavailable
              ? <p className="log-detail-notes-line muted">{t("clientDelivery.liveUnavailable")}</p>
              : <UpstreamGenerationPanel generation={current.upstreamGeneration} elapsedMs={current.elapsedMs} t={t} />}
            {pollStale && <p className="log-detail-notes-line muted">{t("clientDelivery.liveStale")}</p>}
          </>
        )}
      </div>
    </dialog>
  );
}
