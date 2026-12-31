import type { TFn } from "../../i18n/translation-context";
import { formatProviderDisplayName } from "../../provider-icons";
import {
  ACCOUNT_LOG_LABEL_RE,
  type AttemptRecoveryKind,
} from "../../../../src/usage/telemetry-contract";
import { attemptWireSummary } from "../../pages/logs-attempt-wire";
import { decodeRateLabelKeys } from "../../pages/logs-decode-rate";
import { reasoningEffortDisplay } from "../../pages/logs-effort-label";
import { failureAttributionLabels } from "../../pages/logs-failure-summary";
import { quotaPacingLabel } from "../../pages/logs-model-title";
import {
  formatCredits,
  formatEstimatedUsd,
  formatUsdPrecise,
} from "../../pages/logs-cost-format";
import {
  formatTokPerSecond,
  metricReasonKey,
  verificationKey,
  type LogAttempt,
  type LogEntry,
} from "./logs-entry-model";

export function LogDetailAttemptsSection({
  attempts,
  detail,
  localeCode,
  localeTag,
  t,
  recoveryKindLabel,
}: {
  attempts: LogAttempt[];
  detail: LogEntry;
  localeCode: string;
  localeTag?: string;
  t: TFn;
  recoveryKindLabel: (kind: AttemptRecoveryKind) => string;
}) {
  return (
    <section className="log-detail-section" aria-labelledby="log-detail-attempts">
      <h4 id="log-detail-attempts" className="log-detail-section-title">{t("logs.detail.section.attempts")}</h4>
      <p className="log-detail-notes-line muted">{t("logs.detail.attempt.e2eNote")}</p>
      <div className="log-detail-attempts-wrap">
        <table className="tbl log-detail-attempts">
          <thead><tr>
            <th className="num">#</th>
            <th>{t("logs.detail.attempt.target")}</th>
            <th className="num">{t("logs.col.duration")}</th>
            <th className="num" title={t("logs.detail.endToEndTokPerSec")}>{t("logs.col.tokPerSec")}</th>
            <th className="num">{t("logs.col.estimatedCost")}</th>
            <th>{t("logs.detail.attempt.reason")}</th>
          </tr></thead>
          <tbody>{attempts.toSorted((a, b) => a.ordinal - b.ordinal).map(attempt => {
            const attemptCost = attempt.displayMetrics?.cost;
            const attemptBilling = attemptCost?.kind === "value" ? attemptCost.estimate.billing : undefined;
            const decodeRate = attempt.displayMetrics?.decodeTokPerSecond;
            const decodeRateLabels = decodeRateLabelKeys(decodeRate?.kind === "value" ? decodeRate : {});
            const attemptReasoning = reasoningEffortDisplay(attempt, t, detail);
            const matched = attemptCost?.kind === "value" && !attemptCost.estimate.billing
              ? attemptCost.estimate.price
              : undefined;
            const attemptFailure = failureAttributionLabels(attempt, t);
            const wireSummary = attemptWireSummary(attempt.wire, t, localeCode);
            const recovery = attempt.recoveryKinds.map(recoveryKindLabel).join(", ");
            const reason = attemptFailure.cause ?? attempt.errorCode
              ?? (recovery || attemptCost?.kind !== "unavailable"
                ? t("logs.detail.attempt.completed") : t(metricReasonKey(attemptCost.reason)));
            return (
              <tr key={`${attempt.ordinal}-${attempt.provider}-${attempt.model}`}>
                <td className="num mono">{attempt.ordinal}</td>
                <td>
                  <span>{formatProviderDisplayName(attempt.provider, t)}</span><br />
                  <span className="mono muted log-detail-break">{attempt.model}</span>
                  {typeof attempt.accountLogLabel === "string" && ACCOUNT_LOG_LABEL_RE.test(attempt.accountLogLabel) && (
                    <div className="muted text-caption log-detail-break">
                      {t("logs.detail.attempt.account")} <span className="mono">{attempt.accountLogLabel}</span>
                    </div>
                  )}
                  {attempt.inferenceProvider && (
                    <div className="muted text-caption log-detail-break">
                      {t("logs.col.inferenceProvider")} <span className="mono">{attempt.inferenceProvider}</span>
                    </div>
                  )}
                  {attempt.tierOutcome?.jevQuotaPacing && <div className="muted">{quotaPacingLabel(attempt.tierOutcome.jevQuotaPacing, t)}</div>}
                  {wireSummary && <div className="muted text-caption log-detail-break">{wireSummary}</div>}
                  {(attempt.requestedEffort || attempt.effectiveEffort) && (
                    <>
                      <br />
                      <span className="mono muted text-caption log-detail-break" title={attemptReasoning.title}>
                        {attemptReasoning.label}{attemptReasoning.wire ? ` (${attemptReasoning.wire})` : ""}
                      </span>
                    </>
                  )}
                  {matched && (
                    <>
                      <br />
                      <span className="muted text-caption log-detail-break">
                        {matched.jawcodeProvider ?? matched.provider}/{matched.modelId} · {t(`logs.detail.source.${matched.source}`)} · {t(verificationKey(matched.status))}
                      </span>
                    </>
                  )}
                </td>
                <td className="num mono">{attempt.durationMs}ms</td>
                <td className="num mono">
                  {formatTokPerSecond(attempt.displayMetrics?.tokPerSecond, localeTag)}
                  {decodeRate?.kind === "value" && (
                    <span className="logs-stack-end logs-decode-rate muted" title={t(decodeRateLabels.detail)}>
                      <span>{formatTokPerSecond(decodeRate, localeTag)}</span>
                      <span className="text-caption">{t(decodeRateLabels.short)}</span>
                    </span>
                  )}
                </td>
                <td className="num mono">
                  {formatEstimatedUsd(attemptCost, t, localeTag)}
                  {attemptBilling?.source === "provider-credits" && (
                    <span className="logs-stack-end muted text-caption">
                      {t("logs.detail.creditCharge", {
                        credits: formatCredits(attemptBilling.providerCredits, localeCode),
                        price: formatUsdPrecise(attemptBilling.creditPriceUsd),
                      })}
                    </span>
                  )}
                </td>
                <td className="log-detail-break">
                  {attempt.status >= 100 && <><span className="mono">{attempt.status}</span>{" · "}</>}
                  {reason}
                  {recovery && <div className="muted text-caption">{recovery}</div>}
                </td>
              </tr>
            );
          })}</tbody>
        </table>
      </div>
    </section>
  );
}
