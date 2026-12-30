import { parseQuotaFailureCode } from "../../../../src/providers/quota-types";
import { useT } from "../../i18n/translation-context";
import { useUnifiedQuotaCopy } from "../../i18n/unified-quota-copy";
import { providerAccountsHash } from "../../protocol-deep-links";
import { isSubscriptionCliProvider } from "../../provider-workspace/subscription-cli";
import { classifyQuotaTier, peakWindowUsedPercent, type UnifiedProviderQuotaView } from "../../quota/unified-model";
import { QuotaBarRow } from "./QuotaBarRow";
import { QuotaRefreshControl } from "./QuotaRefreshControl";
import { QuotaStatusPill, type QuotaStatusPillVariant } from "./QuotaStatusPill";
import "./unified-quota.css";

type AccountQuota = UnifiedProviderQuotaView["accounts"][number];

function accountStatus(account: AccountQuota): QuotaStatusPillVariant {
  if (account.needsReauth) return "reauth";
  if (account.paused) return "paused";
  if (account.quotaUnavailable) return "unknown";
  return classifyQuotaTier(peakWindowUsedPercent(account.windows));
}

function ReadFailure({ account }: { account: AccountQuota }) {
  const t = useT();
  const code = parseQuotaFailureCode(account.quotaFailure);
  return <p className="uq-empty">{t(code ? `pws.quotaFailure.${code}` : "pws.accountQuotaUnavailable")}</p>;
}

export function ProviderAccountQuotas({ provider }: { provider: UnifiedProviderQuotaView }) {
  const t = useT();
  const { copy } = useUnifiedQuotaCopy();
  const managed = provider.adapter === "agy-acp" || !isSubscriptionCliProvider(provider);
  const listed = provider.accounts.length > 1 || provider.windows.length === 0 ? provider.accounts : [];
  return (
    <>
      {listed.length > 0 && (
        <ul className="uq-accounts">
          {listed.map(account => (
            <li key={account.accountId} className="uq-account">
              <div className="uq-card-head">
                <div className="uq-card-identity">
                  <span className="uq-account-name">{account.maskedLabel ?? account.label}</span>
                  {account.active && <span className="badge badge-green">{t("prov.activeBadge")}</span>}
                  <QuotaStatusPill status={accountStatus(account)} />
                </div>
                <QuotaRefreshControl updatedAt={account.updatedAt} showCadence={false} />
              </div>
              {account.quotaUnavailable && <ReadFailure account={account} />}
              {account.windows.length > 0
                ? <div className="uq-rows">{account.windows.map(window => <QuotaBarRow key={window.id} window={window} />)}</div>
                : !account.quotaUnavailable && <p className="uq-empty">{copy("noQuotaData")}</p>}
            </li>
          ))}
        </ul>
      )}
      {managed && <a className="uq-manage" href={"#" + providerAccountsHash(provider.provider)}>{t("quotaSummary.openAccounts")}</a>}
    </>
  );
}
