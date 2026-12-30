import { useT } from "../../i18n/translation-context";
import { accountQuotaFromReport, currentAccountQuotaReport, formatQuotaSourceLabel, type ProviderQuotaReportView } from "../../provider-workspace/report";
import { formatRelativeTime, relativeTimeLabelsFromT } from "../../provider-workspace/usage";
import { QuotaRefreshControl } from "../quota/QuotaRefreshControl";
import { OpenAiPrepaidBalance } from "../quota/OpenAiPrepaidBalance";
import ProviderAccountQuota from "./ProviderAccountQuota";
import type { AccountQuotaReading } from "./types";

export default function ProviderCurrentQuota({ report, reading, onRefreshQuota }: {
  report?: ProviderQuotaReportView;
  reading?: AccountQuotaReading;
  onRefreshQuota?: () => Promise<boolean>;
}) {
  const t = useT();
  const current = currentAccountQuotaReport(report);
  const rowOwnsReading = reading !== undefined && (
    reading.quotaMode !== undefined || reading.quota !== undefined
    || reading.quotaUnavailable !== undefined || reading.quotaPending !== undefined
  );
  const effective: AccountQuotaReading = rowOwnsReading ? reading : {
    quota: accountQuotaFromReport(current),
    ...(current?.observed === true ? { quotaMode: "passive" } : {}),
  };
  const quota = accountQuotaFromReport({ quota: effective.quota });
  return <section className="pws-usage-block" aria-label={t("pws.currentAccountUsage")}>
    <div className="pws-usage-block-head">
      <h3 className="pws-section-title">{t("pws.currentAccountUsage")}</h3>
      {reading?.planLabel && <span className="badge badge-green">{reading.planLabel}</span>}
      {onRefreshQuota && effective.quotaMode !== "unsupported" && (
        <QuotaRefreshControl
          className="pws-quota-refresh"
          onRefresh={onRefreshQuota}
          showCadence={false}
          labels={{
            action: t("codexAuth.refreshQuota"),
            refreshing: t("codexAuth.refreshingQuota"),
            succeeded: t("pws.quotaCheckCompleted"),
            failed: t("codexAuth.quotaRefreshFailed"),
          }}
        />
      )}
    </div>
    <ProviderAccountQuota {...effective} />
    {quota && !effective.quotaUnavailable && effective.quotaMode !== "unsupported" && <dl className="pws-kv pws-usage-meta">
      {!rowOwnsReading && current?.source?.trim() && <div className="pws-kv-row">
        <dt>{t("pws.stats.source")}</dt><dd>{formatQuotaSourceLabel(current.source)}</dd>
      </div>}
      <div className="pws-kv-row"><dt>{t("pws.stats.quotaUpdated")}</dt>
        <dd>{formatRelativeTime(quota.updatedAt, relativeTimeLabelsFromT(t))}</dd></div>
    </dl>}
    {report?.openaiPrepaidBalance && <OpenAiPrepaidBalance balance={report.openaiPrepaidBalance} />}
  </section>;
}
