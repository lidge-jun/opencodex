import { Fragment, useState } from "react";
import type { TFn } from "../../i18n/translation-context";
import { formatTokens } from "../../format-tokens";
import { decodeRateLabelKeys } from "../../pages/logs-decode-rate";
import { requestTimingRows } from "../../pages/logs-attempt-wire";
import { quotaPacingLabel } from "../../pages/logs-model-title";
import { autoSpeedName } from "../../pages/logs-speed-label";
import {
  effectivePriorityLowerBound,
  estimateReasonsForBilling,
  formatCredits,
  formatEstimatedUsdValue,
  formatUsdPrecise,
} from "../../pages/logs-cost-format";
import { cacheSplit } from "../../pages/logs-token-title";
import {
  displayContextTokenTotal,
  estimateReasonKey,
  formatTokPerSecond,
  metricReasonKey,
  verificationKey,
  type LogEntry,
} from "./logs-entry-model";

export function LogDetailIdRows({
  detail,
  t,
  onFilterConversation,
  onOpenInSessionInspector,
}: {
  detail: LogEntry;
  t: TFn;
  onFilterConversation?: (conversationId: string) => void;
  onOpenInSessionInspector?: (conversationId: string) => void;
}) {
  const [copied, setCopied] = useState(false);

  const copyRequestId = async () => {
    if (!detail.requestId) return;
    try {
      await navigator.clipboard.writeText(detail.requestId);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      // Clipboard access can be denied in restricted contexts.
    }
  };

  return (
    <>
      <span className="muted">{t("logs.col.request")}</span>
      <span className="log-detail-request-row">
        <span className="mono log-detail-break">{detail.requestId ?? "\u2014"}</span>
        {detail.requestId && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void copyRequestId()}>
            {t(copied ? "logs.detail.copied" : "logs.detail.copyRequestId")}
          </button>
        )}
      </span>
      {detail.conversationId && (
        <>
          <span className="muted">{t("logs.detail.conversation")}</span>
          <span className="log-detail-request-row">
            <span className="mono log-detail-break">{detail.conversationId}</span>
            {(onFilterConversation || onOpenInSessionInspector) && (
              <span className="flex shrink-0 flex-col items-end gap-1">
                {onFilterConversation && (
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => onFilterConversation(detail.conversationId!)}>
                    {t("logs.filter.conversation.apply")}
                  </button>
                )}
                {onOpenInSessionInspector && (
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => onOpenInSessionInspector(detail.conversationId!)}>
                    {t("logs.detail.openInSessionInspector")}
                  </button>
                )}
              </span>
            )}
          </span>
        </>
      )}
    </>
  );
}

export function LogDetailPacingRows({ detail, t }: { detail: LogEntry; t: TFn }) {
  const pacing = detail.tierOutcome?.jevQuotaPacing;
  if (!pacing) return null;
  return (
    <>
      <span className="muted">{t("cws.jev.quotaPacing")}</span>
      <span>{quotaPacingLabel(pacing, t)}</span>
      {pacing.plannedTier && (
        <>
          <span className="muted">{t("models.autoSpeed.picked")}</span>
          <span>
            {autoSpeedName(pacing.plannedTier, t)}
            {detail.responseServiceTier && <> · {t("logs.modelTooltip.responseTier")} {detail.responseServiceTier}</>}
          </span>
        </>
      )}
      {pacing.forecast && (
        <>
          <span className="muted">{t("models.autoSpeed.forecast", { limit: pacing.forecast.ceiling })}</span>
          <div>{pacing.forecast.windows.map(row => (
            <div key={row.window}>
              <strong>{t(row.window === "5h" ? "codexAuth.fiveHour" : row.window === "weekly" ? "hardLockBanner.weekly" : "hardLockBanner.monthly")}</strong>
              {" "}{row.used}% → {autoSpeedName("standard", t)} {row.standard}%
              {row.fast !== undefined && <> · {autoSpeedName("fast", t)} {row.fast}%</>}
              {row.ultrafast !== undefined && <> · {autoSpeedName("ultrafast", t)} {row.ultrafast}%</>}
            </div>
          ))}</div>
        </>
      )}
    </>
  );
}

export function LogDetailPerformanceSection({
  detail,
  localeTag,
  t,
}: {
  detail: LogEntry;
  localeTag?: string;
  t: TFn;
}) {
  const decodeRate = detail.displayMetrics?.decodeTokPerSecond;
  const decodeRateLabels = decodeRateLabelKeys(decodeRate?.kind === "value" ? decodeRate : {});
  const timingRows = requestTimingRows(detail, t);
  return (
    <section className="log-detail-section" aria-labelledby="log-detail-performance">
      <h4 id="log-detail-performance" className="log-detail-section-title">{t("logs.detail.section.performance")}</h4>
      <div className="log-detail-grid log-detail-performance-grid">
        <span className="muted">{t("logs.col.duration")}</span><span className="mono">{detail.durationMs}ms</span>
        <span className="muted">{t("logs.detail.endToEndTokPerSec")}</span><span className="mono">{formatTokPerSecond(detail.displayMetrics?.tokPerSecond, localeTag)}</span>
        {decodeRate?.kind === "value" && (
          <>
            <span className="muted" title={t(decodeRateLabels.hint)}>{t(decodeRateLabels.detail)}</span><span className="mono">{formatTokPerSecond(decodeRate, localeTag)}</span>
            <span className="logs-decode-basis-hint muted text-caption">{t(decodeRateLabels.hint)}</span>
          </>
        )}
        {detail.firstOutputMs !== undefined && (
          <><span className="muted">{t("logs.detail.ttft")}</span><span className="mono">{detail.firstOutputMs}ms</span></>
        )}
        {timingRows.map(row => (
          <Fragment key={row.key}><span className="muted">{row.label}</span><span className="mono">{row.value}</span></Fragment>
        ))}
      </div>
      {timingRows.length > 0 && <p className="log-detail-notes-line muted">{t("logs.detail.wire.note")}</p>}
      {detail.displayMetrics?.tokPerSecond.kind === "unavailable" && (
        <p className="log-detail-notes-line muted">{t(metricReasonKey(detail.displayMetrics.tokPerSecond.reason))}</p>
      )}
      {detail.displayMetrics?.decodeTokPerSecond?.kind === "unavailable" && (
        <p className="log-detail-notes-line muted">
          {t("logs.detail.decodeTokPerSec")}: {t(metricReasonKey(detail.displayMetrics.decodeTokPerSecond.reason))}
        </p>
      )}
    </section>
  );
}

export function LogDetailCostSection({
  detail,
  localeCode,
  localeTag,
  t,
}: {
  detail: LogEntry;
  localeCode: string;
  localeTag?: string;
  t: TFn;
}) {
  const cost = detail.displayMetrics?.cost;
  const unavailableCredit = cost?.kind === "unavailable" && cost.reason === "credit_cost_unrepresentable";
  const billedReasons = cost?.kind === "value"
    ? estimateReasonsForBilling(cost.estimateReasons, cost.estimate)
    : [];

  return (
    <section className="log-detail-section" aria-labelledby="log-detail-cost">
      <h4 id="log-detail-cost" className="log-detail-section-title">
        {(cost?.kind === "value" && cost.estimate.billing) || unavailableCredit
          ? t("logs.detail.section.costBilled")
          : t("logs.detail.section.cost")}
      </h4>
      <p className="log-detail-notes-line muted">{t("usage.cost.disclaimer")}</p>
      {cost?.kind === "value" ? (
        <>
          <div className="log-detail-grid">
            <span className="muted">
              {cost.estimate.billing?.source === "provider-credits"
                ? t("logs.detail.creditTotal")
                : cost.estimate.billing?.source === "mixed"
                  ? t("logs.detail.mixedTotal")
                  : t("logs.detail.costTotal")}
            </span>
            <span className="mono">{formatEstimatedUsdValue(cost.estimate.cost.total, t, localeTag, effectivePriorityLowerBound(cost.estimate))}</span>
            {cost.estimate.billing?.source === "provider-credits" ? (
              <>
                <span className="muted">{t("logs.detail.creditBasis")}</span>
                <span className="log-detail-credit-billing">
                  {t("logs.detail.creditCharge", {
                    credits: formatCredits(cost.estimate.billing.providerCredits, localeCode),
                    price: formatUsdPrecise(cost.estimate.billing.creditPriceUsd),
                  })}
                </span>
              </>
            ) : cost.estimate.billing?.source === "mixed" ? (
              <>
                <span className="muted">{t("logs.detail.creditBasis")}</span>
                <span className="log-detail-credit-billing">{t("logs.detail.creditMixed")}</span>
              </>
            ) : (
              <>
                <span className="muted">{t("logs.tokens.input")}</span><span className="mono">{formatEstimatedUsdValue(cost.estimate.cost.input, t, localeTag, effectivePriorityLowerBound(cost.estimate))}</span>
                <span className="muted">{t("logs.tokens.cacheRead")}</span><span className="mono">{formatEstimatedUsdValue(cost.estimate.cost.cacheRead, t, localeTag, effectivePriorityLowerBound(cost.estimate))}</span>
                <span className="muted">{t("logs.tokens.cacheWrite")}</span><span className="mono">{formatEstimatedUsdValue(cost.estimate.cost.cacheWrite, t, localeTag, effectivePriorityLowerBound(cost.estimate))}</span>
                <span className="muted">{t("logs.tokens.output")}</span><span className="mono">{formatEstimatedUsdValue(cost.estimate.cost.output, t, localeTag, effectivePriorityLowerBound(cost.estimate))}</span>
              </>
            )}
            {cost.estimate.price && !cost.estimate.billing && (
              <>
                <span className="muted">{t("logs.detail.matchedKey")}</span>
                <span className="mono log-detail-break">{cost.estimate.price.jawcodeProvider ?? cost.estimate.price.provider}/{cost.estimate.price.modelId}</span>
                <span className="muted">{t("logs.detail.priceSource")}</span>
                <span>{t(`logs.detail.source.${cost.estimate.price.source}`)} · {t(verificationKey(cost.estimate.price.status))}</span>
              </>
            )}
          </div>
          {billedReasons.length > 0 && (
            <ul className="log-detail-notes">
              {billedReasons.map(reason => <li key={reason}>{t(estimateReasonKey(reason))}</li>)}
            </ul>
          )}
        </>
      ) : cost?.kind === "partial" ? (
        <div className="log-detail-grid">
          <span className="muted">{t("logs.detail.costSubtotal")}</span>
          <span className="mono">{formatEstimatedUsdValue(cost.subtotalUsd, t, localeTag)}</span>
          <span className="muted">{t("logs.detail.unavailableReason")}</span>
          <span>{t("logs.cost.partialMissing", { count: cost.unpricedAttempts })}</span>
        </div>
      ) : (
        <div className="log-detail-grid">
          <span className="muted">{t(unavailableCredit ? "logs.detail.section.costBilled" : "logs.detail.costTotal")}</span>
          <span className="mono">{t("logs.cost.unavailable")}</span>
          <span className="muted">{t("logs.detail.unavailableReason")}</span>
          <span>{cost?.kind === "unavailable" ? t(metricReasonKey(cost.reason)) : t("logs.detail.reason.usage_missing")}</span>
        </div>
      )}
    </section>
  );
}

export function LogDetailUsageSection({
  detail,
  localeCode,
  t,
}: {
  detail: LogEntry;
  localeCode: string;
  t: TFn;
}) {
  const tokenSplit = cacheSplit(detail);
  const totalTokens = displayContextTokenTotal(detail);
  return (
    <section className="log-detail-section" aria-labelledby="log-detail-usage">
      <h4 id="log-detail-usage" className="log-detail-section-title">{t("logs.detail.section.usage")}</h4>
      <div className="log-detail-grid">
        <span className="muted">{t("logs.tokens.input")}</span><span className="mono">{detail.usage ? formatTokens(detail.usage.inputTokens, localeCode) : "\u2014"}</span>
        <span className="muted">{t("logs.tokens.output")}</span><span className="mono">{detail.usage ? formatTokens(detail.usage.outputTokens, localeCode) : "\u2014"}</span>
        <span className="muted">{t("logs.tokens.cacheRead")}</span><span className="mono">{tokenSplit.read !== undefined ? formatTokens(tokenSplit.read, localeCode) : "\u2014"}</span>
        <span className="muted">{t("logs.tokens.cacheWrite")}</span><span className="mono">{tokenSplit.write !== undefined ? formatTokens(tokenSplit.write, localeCode) : "\u2014"}</span>
        <span className="muted">{t("logs.tokens.reasoning")}</span><span className="mono">{detail.usage?.reasoningOutputTokens !== undefined ? formatTokens(detail.usage.reasoningOutputTokens, localeCode) : "\u2014"}</span>
        <span className="muted">{t("logs.detail.totalTokens")}</span><span className="mono">{totalTokens !== undefined ? formatTokens(totalTokens, localeCode) : "\u2014"}</span>
        {detail.usage?.contextTotalTokens !== undefined && (
          <>
            <span className="muted">{t("logs.tokens.contextTotal")}</span>
            <span className="mono">{formatTokens(detail.usage.contextTotalTokens, localeCode)}</span>
          </>
        )}
      </div>
      {detail.usageStatus === "estimated" && (
        <p className="log-detail-notes-line muted">{t("logs.tokens.estimatedNote")}</p>
      )}
    </section>
  );
}
