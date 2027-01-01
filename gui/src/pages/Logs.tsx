import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useI18n, LOCALES, type TFn } from "../i18n/translation-context";
import { formatProviderDisplayName } from "../provider-icons";
import { statusCodeInfo } from "../status-codes";
import { IconChevron, IconX } from "../icons";
import { cn } from "@/lib/class-names";
import { panel, panelBody } from "../components/v2-logs/classes";
import { ColumnsMenu } from "../components/v2-logs/columns-menu";
import { StatusPill } from "../components/v2-logs/status-pill";
import { LOGS_OPTIONAL_COLUMNS, useLogsColumns } from "./logs-columns";
import { useDataSurface } from "../data-surface";
import { DataSurfaceSkeleton } from "../components/data-surface";
import { EmptyState } from "../ui";
import Debug from "./Debug";
import { LogsFilterBar } from "./logs-filter-bar";
import { LogsClientChip } from "./logs-client-chip";
import { ProtocolTracePanel } from "../components/protocols/ProtocolTracePanel";
import { ClientDeliveryPanel } from "../components/protocols/ClientDeliveryPanel";
import { ActiveRequestDetailDialog, ActiveRequestsPanel } from "../components/protocols/ActiveRequestProgress";
import { parseProtocolTraceV1 } from "../../../src/protocols/dto";
import { DEFAULT_LOG_FILTER_STATE, extractLogFilterOptions, filterLogs, hasActiveLogFilters } from "./logs-filter";
import { reasoningEffortDisplay } from "./logs-effort-label";
import { failureAttributionLabels, failureDetailLabel, failureSummary, isInterruptedWebSocketDelivery, upstreamConditionLabel } from "./logs-failure-summary";
import "./logs-decode-rate.css";
import { formatEstimatedUsd } from "./logs-cost-format";
import type { AttemptRecoveryKind } from "../../../src/usage/telemetry-contract";
import { classifyRequestOutcome } from "../../../src/usage/request-outcome";
import LogsHistory from "./LogsHistory";
import {
  ClassifierStageUnavailableError,
  EMPTY_LOGS,
  formatLogDateTime,
  LOGS_POLL_INTERVAL_MS,
  outcomeKey,
  STALE_POLL_FAILURE_LIMIT,
  summarizeFilteredLogs,
  type LogEntry,
} from "../components/logs-page/logs-entry-model";
import { useLogsFeed, type LogSnapshot } from "../components/logs-page/use-logs-feed";
import { UsageIncompleteNotice } from "../components/usage-incomplete-notice";
import {
  LogRowModelCell,
  LogRowRateCell,
  LogRowTimeCell,
  LogRowTokensCell,
  LogsConversationTotalsBanner,
  LogsErrorBanners,
  LogsHeaderTabs,
  LogsPanelHeader,
  ServedModelLabel,
} from "../components/logs-page/LogsTableCells";
import {
  LogDetailCostSection,
  LogDetailIdRows,
  LogDetailPacingRows,
  LogDetailPerformanceSection,
  LogDetailUsageSection,
} from "../components/logs-page/LogDetailMetricsSections";
import { LogDetailAttemptsSection } from "../components/logs-page/LogDetailAttemptsSection";

export type { LogEntry };

const RECOVERY_KIND_KEYS = {
  "transient-5xx": "logs.detail.attempt.recovery.transient5xx",
  "connection-reset": "logs.detail.attempt.recovery.connectionReset",
  "offline-resend": "logs.detail.attempt.recovery.offlineResend",
  "oauth-401": "logs.detail.attempt.recovery.oauth401",
  "oauth-account-403": "logs.detail.attempt.recovery.oauthAccount403",
  "key-401": "logs.detail.attempt.recovery.key401",
  "key-429": "logs.detail.attempt.recovery.key429",
  "rate-limit-429": "logs.detail.attempt.recovery.rateLimit429",
  "anthropic-oauth-429": "logs.detail.attempt.recovery.anthropicOauth429",
  "oauth-account-429": "logs.detail.attempt.recovery.oauthAccount429",
  "oauth-account-402": "logs.detail.attempt.recovery.oauthAccount402",
  "image-413": "logs.detail.attempt.recovery.image413",
  "empty-completion": "logs.detail.attempt.recovery.emptyCompletion",
  "console-go-upload-retry": "logs.detail.attempt.recovery.consoleGoUpload",
  "opaque-blob-rejection": "logs.detail.attempt.recovery.opaqueBlobRejection",
  "reasoning-effort-downgrade": "logs.detail.attempt.recovery.reasoningEffortDowngrade",
  "anthropic-fast-downgrade": "logs.detail.attempt.recovery.anthropicFastDowngrade",
} as const satisfies Record<AttemptRecoveryKind, string>;

function recoveryKindKey(kind: AttemptRecoveryKind) {
  return RECOVERY_KIND_KEYS[kind] ?? "logs.detail.attempt.recovery.unknown";
}

const EMPTY_SNAPSHOT: LogSnapshot = { logs: EMPTY_LOGS };

export default function Logs({ apiBase }: { apiBase: string }) {
  const { t, locale } = useI18n();
  const {
    filters, setFilters, resourceKey, cachedLogs, autoRefresh, setAutoRefresh,
    activeRequests, liveDetail, setLiveDetail, filterClockNow, serverTimeZone,
    tab, debugMounted, conversationQuery, loadLogs, resetPollAndRetry,
  } = useLogsFeed(apiBase);
  const [failureStreak, setFailureStreak] = useState<{ error: unknown; count: number }>({ error: null, count: 0 });
  const [detail, setDetail] = useState<LogEntry | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const localeTag = LOCALES.find(l => l.code === locale)?.htmlLang;

  const logsResource = useDataSurface<LogSnapshot>(
    resourceKey,
    [apiBase],
    loadLogs,
    {
      isEmpty: snapshot => snapshot.logs.length === 0,
      enabled: tab === "logs",
      pollMs: autoRefresh ? LOGS_POLL_INTERVAL_MS : undefined,
      initialData: cachedLogs ?? undefined,
    },
  );
  const { state: logsState, refresh: fetchLogs } = logsResource;
  const snapshot = logsState.data ?? cachedLogs ?? EMPTY_SNAPSHOT;
  const { logs } = snapshot;
  const retryLogs = useCallback(() => {
    resetPollAndRetry();
    fetchLogs({ forceLoading: true });
  }, [fetchLogs, resetPollAndRetry]);

  const settledFailure = !logsResource.refreshing && logsState.showError;
  const settledSuccess = !logsResource.refreshing && !logsState.showError && logsState.data !== undefined;
  if (settledSuccess && failureStreak.count !== 0) {
    setFailureStreak({ error: null, count: 0 });
  } else if (settledFailure && failureStreak.error !== logsState.error) {
    setFailureStreak(previous => ({ error: logsState.error, count: previous.count + 1 }));
  }
  const pollFailing =
    logsState.error instanceof ClassifierStageUnavailableError && settledFailure
    || failureStreak.count >= STALE_POLL_FAILURE_LIMIT
    || (!autoRefresh && settledFailure);

  const detailInfo = detail ? statusCodeInfo(detail.status, locale) : null;
  const filterOptions = useMemo(() => extractLogFilterOptions(logs), [logs]);
  const activeFilters = hasActiveLogFilters(filters);
  const filteredLogs = useMemo(() => filterLogs(logs, filters, filterClockNow), [logs, filters, filterClockNow]);
  const conversationTotals = conversationQuery ? summarizeFilteredLogs(filteredLogs) : null;
  const firstId = conversationQuery ? filteredLogs[0]?.conversationId : undefined;
  const inspectorId = firstId && filteredLogs.every(log => log.conversationId === firstId) ? firstId : undefined;
  const failedInView = useMemo(
    () => filteredLogs.reduce((count, log) => count + (classifyRequestOutcome(log) === "failed" ? 1 : 0), 0),
    [filteredLogs],
  );
  const { columns, toggle: toggleColumn } = useLogsColumns();
  const columnCount = 5 + LOGS_OPTIONAL_COLUMNS.filter(column => columns[column.key]).length;

  // eslint-disable-next-line react-hooks/incompatible-library -- known useVirtualizer limitation
  const rowVirtualizer = useVirtualizer({
    count: filteredLogs.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => 60,
    overscan: 15,
    getItemKey: index => {
      const log = filteredLogs[filteredLogs.length - 1 - index]!;
      return log.requestId ?? `${log.timestamp}:${log.model}:${log.provider}`;
    },
  });
  const virtualRows = rowVirtualizer.getVirtualItems();
  const paddingTop = virtualRows.length > 0 ? virtualRows[0].start : 0;
  const paddingBottom = virtualRows.length > 0
    ? rowVirtualizer.getTotalSize() - virtualRows[virtualRows.length - 1].end
    : 0;

  return (
    <div className="logs-page flex min-w-0 flex-col gap-5 font-sans text-fg">
      <LogsHeaderTabs tab={tab} t={t} />

      {debugMounted && (
        <div role="tabpanel" id="logs-panel-debug" aria-labelledby="logs-tab-debug" hidden={tab !== "debug"}>
          <Debug apiBase={apiBase} embedded active={tab === "debug"} />
        </div>
      )}

      <div role="tabpanel" id="logs-panel-history" aria-labelledby="logs-tab-history" hidden={tab !== "history"}>
        {tab === "history" && <LogsHistory apiBase={apiBase} locale={localeTag ?? locale} />}
      </div>

      <div role="tabpanel" id="logs-panel-logs" aria-labelledby="logs-tab-logs" hidden={tab !== "logs"}>
      <section className={panel} aria-labelledby="logs-requests-title">
        <div className="flex min-w-0 flex-col gap-3 px-4 pt-3.5 pb-3">
          <LogsPanelHeader
            autoRefresh={autoRefresh}
            onAutoRefreshChange={setAutoRefresh}
            totalCount={logs.length}
            shownCount={filteredLogs.length}
            failedInView={failedInView}
            t={t}
          />
          <UsageIncompleteNotice data={snapshot} />
          <LogsFilterBar
            filters={filters}
            options={filterOptions}
            hasActiveFilters={activeFilters}
            filteredCount={filteredLogs.length}
            totalCount={logs.length}
            t={t}
            onFilterChange={next => setFilters(prev => next.conversationId === prev.conversationId
              ? next : { ...next, conversationQueryHash: undefined })}
            onResetFilters={() => setFilters(DEFAULT_LOG_FILTER_STATE)}
            trailing={(
              <ColumnsMenu
                options={LOGS_OPTIONAL_COLUMNS.map(column => ({ key: column.key, label: t(column.label) }))}
                visible={columns}
                onToggle={toggleColumn}
                label={t("logsV2.columns")}
                menuLabel={t("logsV2.columnsMenu")}
              />
            )}
          />
          <ActiveRequestsPanel snapshots={activeRequests} t={t} onOpen={setLiveDetail} />
          {conversationTotals && (
            <LogsConversationTotalsBanner
              totals={conversationTotals}
              inspectorId={inspectorId}
              locale={locale}
              localeTag={localeTag}
              t={t}
            />
          )}
          <LogsErrorBanners
            failedCold={logsState.kind === "failed-cold"}
            pollFailing={pollFailing}
            error={logsState.error}
            hasRowsOrActive={logs.length > 0 || activeRequests.length > 0}
            refreshing={logsState.refreshing || logsResource.refreshing}
            onRetry={retryLogs}
            t={t}
          />
        </div>

      {logsState.kind === "failed-cold" ? null : logsState.showSkeleton && logs.length === 0 && activeRequests.length === 0 ? (
        <div className={cn(panelBody, "p-3")}>
          <DataSurfaceSkeleton label={t("common.loading")} rows={6} />
        </div>
      ) : filteredLogs.length === 0 ? (
        activeRequests.length > 0 ? null : (
          <div className={panelBody}>
            <EmptyState title={logs.length > 0 && activeFilters ? t("logs.noMatchingRequests") : t("logs.noRequests")} />
          </div>
        )
      ) : (
        <div className={panelBody}>
        <div ref={scrollContainerRef} className="logs-table-wrap relative max-h-[calc(100dvh-304px)] overflow-auto [overflow-anchor:none]">
          <table
            className={cn(
              "logs-table ui-v2 w-full min-w-[1020px] table-fixed border-collapse text-[13px] font-normal text-fg",
              "[&_th]:h-9 [&_th]:px-3 [&_th]:text-left [&_th]:text-[12px] [&_th]:font-medium [&_th]:whitespace-nowrap [&_th]:text-fg-subtle",
              "[&_td]:px-3 [&_td]:py-2.5 [&_td]:align-middle",
            )}
          >
            <colgroup>
              <col className="logs-col-client w-[48px]" />
              <col className="logs-col-time w-[120px]" />
              <col className="logs-col-status w-[80px]" />
              <col className="logs-col-model" style={{ width: 280 }} />
              {columns.effort && <col className="logs-col-effort w-[104px]" />}
              {columns.tokens && <col className="logs-col-tokens w-[84px]" />}
              {columns.rate && <col className="logs-col-rate w-[84px]" />}
              {columns.cost && <col className="logs-col-cost w-[100px]" />}
              {columns.duration && <col className="logs-col-duration w-[100px]" />}
              <col className="logs-col-actions w-[40px]" />
            </colgroup>
            <thead className="sticky top-0 z-10 bg-bg shadow-[inset_0_-1px_0_var(--ocx-line)]">
             <tr>
               <th scope="col"><span className="sr-only">{t("logsV2.client")}</span></th>
               <th scope="col">{t("logs.col.time")}</th>
               <th scope="col">{t("logs.col.status")}</th>
               <th scope="col">{t("logs.col.provider")} · {t("logs.col.model")}</th>
               {columns.effort && <th scope="col">{t("logs.col.effort")}</th>}
               {columns.tokens && <th scope="col" className="text-right!">{t("logs.col.tokens")}</th>}
               {columns.rate && <th scope="col" className="text-right!" title={t("logs.metric.tokPerSecTitle")}>{t("logs.col.tokPerSec")}</th>}
               {columns.cost && <th scope="col" className="text-right!" title={t("logs.metric.estimatedCostTitle")}>{t("logs.col.estimatedCost")}</th>}
               {columns.duration && <th scope="col" className="text-right!">{t("logs.col.duration")}</th>}
               <th scope="col"><span className="sr-only">{t("logs.details")}</span></th>
             </tr>
            </thead>
            <tbody>
              {paddingTop > 0 && (
                <tr><td colSpan={columnCount} className="logs-virtual-spacer p-0!" style={{ height: paddingTop }} /></tr>
              )}
              {virtualRows.map(virtualRow => {
                const log = filteredLogs[filteredLogs.length - 1 - virtualRow.index];
                const reasoningDisplay = reasoningEffortDisplay(log, t);
                const detailLabel = `${t("logs.details")}: ${log.requestId ?? log.status}`;
                return (
               <tr
                 key={virtualRow.key}
                 data-index={virtualRow.index}
                 ref={rowVirtualizer.measureElement}
                 className="group cursor-pointer border-b border-line transition-colors last:border-b-0 hover:bg-accent-soft"
                 onClick={event => {
                   if ((event.target as HTMLElement).closest("button")) return;
                   if (window.getSelection?.()?.toString()) return;
                   setDetail(log);
                 }}
               >
                 <td><LogsClientChip client={log.client} t={t} /></td>
                 <LogRowTimeCell timestamp={log.timestamp} localeTag={localeTag} serverTimeZone={serverTimeZone} />
                 <td><StatusPill status={log.status} outcome={classifyRequestOutcome(log)} label={t(outcomeKey(log))} /></td>
                 <LogRowModelCell log={log} t={t} />
                 {columns.effort && <td className="mono log-reasoning-cell" title={reasoningDisplay.title}>{reasoningDisplay.label}</td>}
                 {columns.tokens && <LogRowTokensCell log={log} locale={locale} t={t} />}
                 {columns.rate && <LogRowRateCell log={log} localeTag={localeTag} t={t} />}
                 {columns.cost && (
                   <td
                     className={cn("text-right tabular-nums", log.displayMetrics?.cost?.kind === "value" ? "font-mono" : "font-sans text-fg-subtle")}
                     title={log.displayMetrics?.cost?.kind === "partial"
                       ? t("logs.cost.partialMissing", { count: log.displayMetrics.cost.unpricedAttempts })
                       : undefined}
                   >
                     {formatEstimatedUsd(log.displayMetrics?.cost, t, localeTag)}
                   </td>
                 )}
                 {columns.duration && <td className="text-right font-mono whitespace-nowrap text-fg-muted tabular-nums">{log.durationMs}ms</td>}
                 <td className="px-1!">
                   <button
                     type="button"
                     className="log-detail-btn ui-v2 inline-grid size-7 cursor-pointer place-items-center rounded-[8px] text-fg-subtle no-underline transition-colors group-hover:text-fg hover:bg-accent-soft focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-highlight"
                     onClick={() => setDetail(log)}
                     aria-label={detailLabel}
                     title={t("logs.details")}
                   >
                     <IconChevron aria-hidden className="size-4" />
                   </button>
                 </td>
               </tr>
                );
              })}
              {paddingBottom > 0 && (
                <tr><td colSpan={columnCount} className="logs-virtual-spacer p-0!" style={{ height: paddingBottom }} /></tr>
              )}
            </tbody>
          </table>
        </div>
        </div>
      )}
      </section>

      {liveDetail && (
        <ActiveRequestDetailDialog key={liveDetail.requestId} apiBase={apiBase} snapshot={liveDetail} t={t} onClose={() => setLiveDetail(null)} />
      )}
      {detail && (
        <LogDetailDialog
          detail={detail}
          detailInfo={detailInfo}
          localeCode={locale}
          localeTag={localeTag}
          serverTimeZone={serverTimeZone}
          t={t}
          onClose={() => setDetail(null)}
          onFilterConversation={id => {
            setFilters(prev => ({ ...prev, conversationId: id, conversationQueryHash: undefined }));
            setDetail(null);
          }}
          onOpenInSessionInspector={id => {
            setDetail(null);
            window.location.hash = `#sessions?session=${encodeURIComponent(id)}`;
          }}
        />
      )}
      </div>
    </div>
  );
}

function LogDetailDialog({
  detail, detailInfo, localeCode, localeTag, serverTimeZone, t, onClose, onFilterConversation, onOpenInSessionInspector,
}: {
  detail: LogEntry;
  detailInfo: ReturnType<typeof statusCodeInfo> | null;
  localeCode: string;
  localeTag?: string;
  serverTimeZone?: string;
  t: TFn;
  onClose: () => void;
  onFilterConversation?: (conversationId: string) => void;
  onOpenInSessionInspector?: (conversationId: string) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (!el.open) el.showModal();
    return () => { if (el.open) el.close(); };
  }, []);
  const reasoningDisplay = reasoningEffortDisplay(detail, t);
  const detailFailure = failureAttributionLabels(detail, t);
  const daybreak = detail.daybreakProgramOutcome ?? detail.daybreakProgramReason;
  const summary = failureSummary(detail, detailInfo, t);
  const modelDetailGrid = cn(
    "log-detail-grid",
    detail.tierOutcome?.jevQuotaPacing &&
      "grid-cols-[fit-content(40%)_minmax(0,1fr)] [overflow-wrap:anywhere] [&_button]:max-w-full [&_button]:whitespace-normal",
  );

  return (
    <dialog ref={dialogRef} className="modal-overlay" aria-labelledby="log-detail-title" onCancel={e => { e.preventDefault(); onClose(); }}>
      <button type="button" className="modal-backdrop-dismiss" aria-label={t("common.close")} tabIndex={-1} onClick={onClose} />
      <div className="modal-card log-detail-card" onClick={event => event.stopPropagation()} role="document">
        <div className="modal-head">
          <h3 id="log-detail-title" className="flex min-w-0 flex-wrap items-center gap-2.5">
            <StatusPill status={detail.status} outcome={classifyRequestOutcome(detail)} label={t(outcomeKey(detail))} announce={false} className="h-6 text-[13px]" />
            {summary.label && <span className="logs-detail-info m-0">{summary.label}</span>}
          </h3>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} aria-label={t("common.cancel")}><IconX /></button>
        </div>
        {isInterruptedWebSocketDelivery(detail)
          ? <p className="modal-desc">{t("logs.detail.streamInterrupted1006")}</p>
          : summary.description && <p className="modal-desc">{summary.description}</p>}

        <section className="log-detail-section" aria-labelledby="log-detail-basic">
          <h4 id="log-detail-basic" className="log-detail-section-title">{t("logs.detail.section.basic")}</h4>
          <div className={modelDetailGrid}>
            <span className="muted">{t("logs.col.time")}</span><span className="mono">{formatLogDateTime(detail.timestamp, localeTag, serverTimeZone)}</span>
            <span className="muted">{t("logs.detail.outcome.label")}</span><span>{t(outcomeKey(detail))}</span>
            {daybreak && <><span className="muted">{t("logs.detail.daybreak.label")}</span><span>{t(`logs.detail.daybreak.${daybreak}`)}</span></>}
            {detailFailure.cause && (<><span className="muted">{t("logs.detail.cause.label")}</span><span>{detailFailure.cause}{detailFailure.stage && ` (${t("logs.detail.stage.label")}: ${detailFailure.stage})`}</span></>)}
            {detailFailure.resend && (<><span className="muted">{t("logs.detail.resend.label")}</span><span>{detailFailure.resend}</span></>)}
            <span className="muted">{t("logs.detail.sends.label")}</span>
            <span className="mono">
              {summary.sends === undefined ? t("logs.detail.sends.unavailable") : summary.sends}
              {summary.unresolved !== undefined && summary.unresolved > 0 && ` (${t("logs.detail.sends.unresolved")}: ${summary.unresolved})`}
            </span>
            {summary.retries !== undefined && (<><span className="muted">{t("logs.detail.retries.label")}</span><span className="mono">{summary.retries}</span></>)}
            <LogDetailIdRows detail={detail} t={t} onFilterConversation={onFilterConversation} onOpenInSessionInspector={onOpenInSessionInspector} />
            <span className="muted">{t("logs.col.model")}</span><span className="mono"><ServedModelLabel log={detail} /></span>
            <span className="muted">{t("logs.col.provider")}</span><span>{formatProviderDisplayName(detail.provider, t)}</span>
            {detail.inferenceProvider && (<><span className="muted">{t("logs.col.inferenceProvider")}</span><span>{detail.inferenceProvider}</span></>)}
            <LogDetailPacingRows detail={detail} t={t} />
            {(detail.requestedEffort || detail.effectiveEffort) && (
              <><span className="muted">{t("logs.col.effort")}</span><span className="mono" title={reasoningDisplay.title}>{reasoningDisplay.label}{reasoningDisplay.wire ? ` (${reasoningDisplay.wire})` : ""}</span></>
            )}
            {detail.errorCode && (<><span className="muted">{t("logs.col.error")}</span><span className="mono">{detail.errorCode}</span></>)}
            {upstreamConditionLabel(detail.upstreamCondition, t) && (<><span className="muted">{t("logs.col.upstreamReason")}</span><span>{upstreamConditionLabel(detail.upstreamCondition, t)}</span></>)}
            {failureDetailLabel(detail.failureDetail, t) && (<><span className="muted">{t("logs.col.failureDetail")}</span><span>{failureDetailLabel(detail.failureDetail, t)}</span></>)}
          </div>
        </section>

        <section className="log-detail-section" aria-labelledby="log-detail-route">
          <h4 id="log-detail-route" className="log-detail-section-title">{t("logs.detail.route.section")}</h4>
          {detail.routeDecision ? (
            <div className={modelDetailGrid}>
              <span className="muted">{t("logs.detail.route.kind")}</span><span className="mono">{detail.routeDecision.routeKind ?? "–"}</span>
              {detail.routeDecision.profile?.id && (<><span className="muted">{t("logs.detail.route.profile")}</span><span className="mono">{detail.routeDecision.profile.id} ({detail.routeDecision.profile.revision})</span></>)}
              {detail.routeDecision.selected?.provider && (<><span className="muted">{t("logs.detail.route.selected")}</span><span className="mono">{detail.routeDecision.selected.provider}/{detail.routeDecision.selected.model}{detail.routeDecision.selected.reason ? ` — ${detail.routeDecision.selected.reason}` : ""}</span></>)}
              <span className="muted">{t("logs.detail.route.candidates")}</span>
              <span className="mono">
                {(detail.routeDecision.candidates ?? []).map(c => `${c.provider || "–"}/${c.model || "–"}${c.eligible === true ? " ✓" : c.eligible === false ? " ✗" : " ?"}`).join("  ") || "–"}
              </span>
            </div>
          ) : (
            <p className="log-detail-notes-line muted">{t("logs.detail.route.unknown")}</p>
          )}
        </section>

        <ProtocolTracePanel trace={detail.protocolTrace} t={t} />
        <ClientDeliveryPanel delivery={detail.clientDelivery} messages={parseProtocolTraceV1(detail.protocolTrace)?.inbound === "messages"} t={t} />
        <LogDetailPerformanceSection detail={detail} localeTag={localeTag} t={t} />
        <LogDetailCostSection detail={detail} localeCode={localeCode} localeTag={localeTag} t={t} />
        {detail.attempts?.length ? (
          <LogDetailAttemptsSection attempts={detail.attempts} detail={detail} localeCode={localeCode} localeTag={localeTag} t={t} recoveryKindLabel={kind => t(recoveryKindKey(kind))} />
        ) : null}
        <LogDetailUsageSection detail={detail} localeCode={localeCode} t={t} />

        <details className="log-detail-raw">
          <summary>{t("logs.detailRaw")}</summary>
          <pre className="log-detail-json">{JSON.stringify(detail, null, 2)}</pre>
        </details>
      </div>
    </dialog>
  );
}
