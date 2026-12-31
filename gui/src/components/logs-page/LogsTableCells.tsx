import { cn } from "@/lib/class-names";
import type { TFn } from "../../i18n/translation-context";
import { formatProviderDisplayName } from "../../provider-icons";
import { formatTokens } from "../../format-tokens";
import { modelLabel } from "../../model-display";
import { Notice } from "../../ui";
import { LiveToggle } from "../v2-logs/live-toggle";
import { ProtocolBadge } from "../protocols/ProtocolBadge";
import { isModelRerouted, modelTitle } from "../../pages/logs-model-title";
import { speedLabel } from "../../pages/logs-speed-label";
import { decodeRateLabelKeys } from "../../pages/logs-decode-rate";
import { isInterruptedWebSocketDelivery } from "../../pages/logs-failure-summary";
import { formatEstimatedUsdValue } from "../../pages/logs-cost-format";
import { cacheSplit, isCursorUsageProvider, tokensTitle } from "../../pages/logs-token-title";
import { logsTabKeyDown, selectLogsTab, type LogsTab } from "../../pages/logs-tab-keydown";
import {
  ClassifierStageUnavailableError,
  displayContextTokenTotal,
  formatLogDateParts,
  formatTokPerSecond,
  type FilteredLogsSummary,
  type LogEntry,
} from "./logs-entry-model";

export function LogRowTimeCell({
  timestamp,
  localeTag,
  serverTimeZone,
}: {
  timestamp: number;
  localeTag?: string;
  serverTimeZone?: string;
}) {
  const when = formatLogDateParts(timestamp, localeTag, serverTimeZone);
  return (
    <td>
      <span className="flex flex-col leading-tight">
        <span className="font-mono text-[12.5px] whitespace-nowrap text-fg tabular-nums">{when.time}</span>
        <span className="mt-0.5 text-[11.5px] whitespace-nowrap text-fg-subtle tabular-nums">{when.date}</span>
      </span>
    </td>
  );
}

function tabClass(selected: boolean): string {
  return cn(
    "ui-v2 inline-flex h-7 cursor-pointer items-center rounded-[8px] px-3 text-[13px] font-medium transition-colors duration-200",
    "focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-highlight",
    selected ? "bg-raised text-fg shadow-sm ring-1 ring-line dark:bg-surface-2" : "text-fg-subtle hover:text-fg-muted",
  );
}

export function ServedModelLabel({
  log,
}: {
  log: { model: string; resolvedModel?: string; servedModel?: string; wireModel?: string };
}) {
  if (isModelRerouted(log)) {
    return <>{modelLabel(log.wireModel ?? log.model)}{" → "}{modelLabel(log.servedModel!)}</>;
  }
  return <>{modelLabel(log.servedModel ?? log.resolvedModel ?? log.model)}</>;
}

export function LogsHeaderTabs({ tab, t }: { tab: LogsTab; t: TFn }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 className="m-0 text-title font-semibold tracking-[-0.025em]">{t("nav.logs")}</h2>
      <div
        className="inline-flex items-center gap-0.5 rounded-control bg-surface p-0.5 ring-1 ring-inset ring-line"
        role="tablist"
        aria-label={t("nav.logs")}
      >
        <button
          type="button"
          role="tab"
          id="logs-tab-logs"
          aria-selected={tab === "logs"}
          aria-controls="logs-panel-logs"
          tabIndex={tab === "logs" ? 0 : -1}
          className={tabClass(tab === "logs")}
          onClick={() => selectLogsTab("logs")}
          onKeyDown={logsTabKeyDown}
        >
          {t("logs.tabLogs")}
        </button>
        <button
          type="button"
          role="tab"
          id="logs-tab-debug"
          aria-selected={tab === "debug"}
          aria-controls="logs-panel-debug"
          tabIndex={tab === "debug" ? 0 : -1}
          className={tabClass(tab === "debug")}
          onClick={() => selectLogsTab("debug")}
          onKeyDown={logsTabKeyDown}
        >
          {t("logs.tabDebug")}
        </button>
        <button
          type="button"
          role="tab"
          id="logs-tab-history"
          aria-selected={tab === "history"}
          aria-controls="logs-panel-history"
          tabIndex={tab === "history" ? 0 : -1}
          className={tabClass(tab === "history")}
          onClick={() => selectLogsTab("history")}
          onKeyDown={logsTabKeyDown}
        >
          {t("logsHistory.tabHistory")}
        </button>
      </div>
    </div>
  );
}

export function LogsPanelHeader({
  autoRefresh,
  onAutoRefreshChange,
  totalCount,
  shownCount,
  failedInView,
  t,
}: {
  autoRefresh: boolean;
  onAutoRefreshChange: (next: boolean) => void;
  totalCount: number;
  shownCount: number;
  failedInView: number;
  t: TFn;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
        <h3 id="logs-requests-title" className="m-0 text-[15px] leading-5 font-semibold tracking-[-0.01em]">
          {t("logsV2.requests")}
        </h3>
        <span className={cn("inline-flex items-center gap-1.5 text-[13px] font-medium", autoRefresh ? "text-fg" : "text-fg-subtle")}>
          <span aria-hidden className={cn("size-1.5 rounded-full", autoRefresh ? "bg-success" : "ring-1 ring-current")} />
          {t(autoRefresh ? "logsV2.live" : "logsV2.paused")}
        </span>
        {totalCount > 0 && (
          <span className="text-[13px] text-fg-subtle tabular-nums">
            {t("logsV2.countLine", { shown: shownCount, total: totalCount })}
            {failedInView > 0 && <span className="text-danger"> · {t("logsV2.failedCount", { count: failedInView })}</span>}
          </span>
        )}
      </div>
      <LiveToggle
        className="logs-auto-refresh"
        checked={autoRefresh}
        onChange={onAutoRefreshChange}
        label={t("logs.autoRefresh")}
        title={t("logsV2.liveHint")}
      />
    </div>
  );
}

export function LogsErrorBanners({
  failedCold,
  pollFailing,
  error,
  hasRowsOrActive,
  refreshing,
  onRetry,
  t,
}: {
  failedCold: boolean;
  pollFailing: boolean;
  error: unknown;
  hasRowsOrActive: boolean;
  refreshing: boolean;
  onRetry: () => void;
  t: TFn;
}) {
  return (
    <>
      {failedCold && (
        <Notice tone="err">
          {error instanceof ClassifierStageUnavailableError
            ? t("logs.classifierUnavailable")
            : error instanceof Error
              ? `${t("logs.loadError")} ${error.message}`
              : t("logs.loadError")}{" "}
          <button type="button" className="btn btn-ghost btn-sm" onClick={onRetry} disabled={refreshing}>
            {t("common.retry")}
          </button>
        </Notice>
      )}
      {pollFailing && !failedCold && (hasRowsOrActive || error instanceof ClassifierStageUnavailableError) && (
        <Notice tone="err">
          {error instanceof ClassifierStageUnavailableError ? t("logs.classifierUnavailable") : t("logs.loadError")}{" "}
          <button type="button" className="btn btn-ghost btn-sm" onClick={onRetry} disabled={refreshing}>
            {t("common.retry")}
          </button>
        </Notice>
      )}
    </>
  );
}

export function LogsConversationTotalsBanner({
  totals,
  inspectorId,
  locale,
  localeTag,
  t,
}: {
  totals: FilteredLogsSummary;
  inspectorId?: string;
  locale: string;
  localeTag?: string;
  t: TFn;
}) {
  return (
    <div className="logs-conversation-totals m-0">
      <Notice tone="ok">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span>
            {t("logs.conversation.totals", {
              requests: totals.requests,
              tokens: formatTokens(totals.totalTokens, localeTag ?? locale),
              cost: formatEstimatedUsdValue(
                totals.estimatedCostUsd,
                t,
                localeTag,
                totals.priorityLowerBound,
              ),
            })}
            {" "}
            <span className="muted">
              {t("logs.conversation.scope")}
              {(totals.unpricedRequests + totals.unmeteredRequests) > 0
                ? ` ${t("logs.conversation.excluded", {
                  unpriced: totals.unpricedRequests,
                  unmetered: totals.unmeteredRequests,
                })}`
                : ""}
            </span>
          </span>
          {inspectorId && (
            <button
              type="button"
              className="btn btn-ghost btn-sm shrink-0"
              onClick={() => {
                window.location.hash = `#sessions?session=${encodeURIComponent(inspectorId)}`;
              }}
            >
              {t("logs.detail.openInSessionInspector")}
            </button>
          )}
        </div>
      </Notice>
    </div>
  );
}

export function LogRowModelCell({ log, t }: { log: LogEntry; t: TFn }) {
  const speed = speedLabel(log, t);
  return (
    <td title={modelTitle(log, t)}>
      <span className="flex min-w-0 flex-col gap-1">
        <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
          <span className="text-fg-muted">{formatProviderDisplayName(log.provider, t)}</span>
          <span aria-hidden className="text-fg-subtle">·</span>
          <span className="min-w-0 font-mono text-[12.5px] break-words text-fg"><ServedModelLabel log={log} /></span>
          {log.inferenceProvider && (
            <span className="badge badge-muted whitespace-nowrap" title={t("logs.col.inferenceProvider")}>
              {t("logs.badge.inferenceProvider", { provider: log.inferenceProvider })}
            </span>
          )}
          {log.shadowCallRewrittenFrom && (
            <span className="badge badge-muted whitespace-nowrap" title={t("logs.badge.interceptedHelperTitle")}>
              {t("logs.badge.interceptedHelper", { model: log.shadowCallRewrittenFrom })}
            </span>
          )}
          {(log.classifierStage === "stage1" || log.classifierStage === "stage2") && (
            <span className="badge badge-muted">{t(`logs.filter.classifier.${log.classifierStage}`)}</span>
          )}
          {speed && <span className="badge badge-amber">{speed}</span>}
          <ProtocolBadge trace={log.protocolTrace} t={t} />
        </span>
        {isInterruptedWebSocketDelivery(log) && (
          <span className="text-[12px] text-danger">{t("logs.status.streamInterrupted")}</span>
        )}
        <span className="log-reqid block max-w-full truncate font-mono text-[11.5px] text-fg-subtle" title={log.requestId}>
          {log.requestId ?? "-"}
        </span>
      </span>
    </td>
  );
}

export function LogRowTokensCell({ log, locale, t }: { log: LogEntry; locale: string; t: TFn }) {
  const tokenTotal = displayContextTokenTotal(log);
  const { read, write } = cacheSplit(log);
  return (
    <td className="text-right font-mono tabular-nums" title={tokensTitle(log, t)}>
      {tokenTotal !== undefined
        ? (
            <span className="logs-stack-end">
              <span>{log.usageStatus === "estimated" ? "~" : ""}{formatTokens(tokenTotal, locale)}</span>
              {(read !== undefined && read > 0) && (
                <span className="text-[11.5px] leading-tight text-fg-subtle">
                  c {formatTokens(read, locale)}
                </span>
              )}
              {(write !== undefined && write > 0) && (
                <span className="text-[11.5px] leading-tight text-fg-subtle">
                  w {formatTokens(write, locale)}
                </span>
              )}
              {(log.usageStatus === "estimated" && read === undefined && write === undefined) && (
                <span className="text-[11.5px] leading-tight text-fg-subtle">
                  {t(isCursorUsageProvider(log.provider) ? "logs.tokens.noCacheCursor" : "logs.tokens.noCache")}
                </span>
              )}
            </span>
          )
        : (
            <span className="block font-sans text-[12px] leading-tight wrap-anywhere text-fg-subtle">
              {t(`logs.tokens.${log.usageStatus ?? "unreported"}`)}
            </span>
          )}
    </td>
  );
}

export function LogRowRateCell({ log, localeTag, t }: { log: LogEntry; localeTag?: string; t: TFn }) {
  const decodeRate = log.displayMetrics?.decodeTokPerSecond;
  const decodeRateLabels = decodeRateLabelKeys(decodeRate?.kind === "value" ? decodeRate : {});
  return (
    <td className="log-col-rate text-right font-mono tabular-nums">
      <span className="logs-stack-end max-w-full">
        <span>{formatTokPerSecond(log.displayMetrics?.tokPerSecond, localeTag)}</span>
        {decodeRate?.kind === "value" && (
          <span className="logs-stack-end logs-decode-rate max-w-full text-fg-subtle" title={t(decodeRateLabels.detail)}>
            <span>{formatTokPerSecond(decodeRate, localeTag)}</span>
            <span className="block max-w-full truncate font-sans text-[11px]">{t(decodeRateLabels.short)}</span>
          </span>
        )}
      </span>
    </td>
  );
}
