import type { ReactNode } from "react";
import { OPENAI_BILLING_OVERVIEW_URL, type OpenAiPrepaidBalance as Balance } from "../../../../src/providers/quota-unified/openai-prepaid-balance";
import { useI18n, useT } from "../../i18n/shared";
import { useUnifiedQuotaCopy } from "../../i18n/unified-quota-copy";
import { IconExternal } from "../../icons";
import { formatProviderDisplayName } from "../../provider-icons";
import { formatRelativeTime, relativeTimeLabelsFromT } from "../../provider-workspace/usage";
import { formatUsdBalance } from "../../quota/unified-model";
import "./unified-quota.css";

/**
 * OpenAI API prepaid balance, shared by `UnifiedQuotaCard` and `ProviderCurrentQuota`.
 * An unavailable balance states why and links to OpenAI Billing. It never shows an amount.
 */
export function OpenAiPrepaidBalance({ balance, now, children }: {
  balance: Balance;
  /** Shared clock value; the current time when omitted. */
  now?: number;
  children?: ReactNode;
}) {
  const t = useT();
  const { locale } = useI18n();
  const { copy } = useUnifiedQuotaCopy();
  const available = balance.status === "available";
  const { organizationId, organizationKeyCount = 0 } = balance;
  // The dashboard's English tag is en-GB, which writes US dollars as "US$".
  const currencyTag = locale === "en" ? "en-US" : undefined;
  return (
    <div className="uq-ext-section" data-quota-ext="openai-prepaid" data-balance-status={balance.status}>
      <span className="uq-ext-heading">{copy("extOpenAiPrepaid")}</span>
      <p className="uq-balance">
        <span>{formatProviderDisplayName(balance.provider, t)}</span>
        {available ? (
          <>
            <strong>{t("openaiBalance.remaining", { amount: formatUsdBalance(balance.remaining, locale, currencyTag) })}</strong>
            <span>{t("openaiBalance.updated", { time: formatRelativeTime(balance.updatedAt, relativeTimeLabelsFromT(t), now) })}</span>
          </>
        ) : <strong>{t("openaiBalance.unavailable")}</strong>}
        <a className="uq-balance-link" href={OPENAI_BILLING_OVERVIEW_URL} target="_blank" rel="noopener noreferrer">
          {t(available ? "openaiBalance.viewBilling" : "openaiBalance.viewInBilling")}
          <IconExternal width={12} height={12} aria-hidden="true" />
        </a>
      </p>
      {!available && (
        <p className="uq-balance-note">
          {t(balance.reason === "no_balance_source" ? "openaiBalance.reasonNoSource" : "openaiBalance.reasonNotReported")}
        </p>
      )}
      {organizationId && (
        <p className="uq-balance-note" data-balance-organization={organizationId}>
          {organizationKeyCount > 1
            ? t("openaiBalance.organizationShared", { id: organizationId, count: organizationKeyCount })
            : t("openaiBalance.organization", { id: organizationId })}
        </p>
      )}
      {children}
    </div>
  );
}

export default OpenAiPrepaidBalance;
