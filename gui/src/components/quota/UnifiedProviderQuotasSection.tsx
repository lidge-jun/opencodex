import { useUnifiedQuotaCopy } from "../../i18n/unified-quota-copy";
import { useUnifiedQuotaSnapshot } from "../../quota/use-quota-clock";
import { ProviderAccountQuotas } from "./ProviderAccountQuotas";
import { QuotaRefreshControl } from "./QuotaRefreshControl";
import { UnifiedQuotaCard } from "./UnifiedQuotaCard";
import "./unified-quota.css";

interface UnifiedProviderQuotasSectionProps {
  apiBase: string;
  /** Provider IDs to exclude (e.g. `"openai"` when Codex Pool cards already sit above). */
  excludeProviders?: readonly string[];
}

export function UnifiedProviderQuotasSection({
  apiBase,
  excludeProviders = [],
}: UnifiedProviderQuotasSectionProps) {
  const { copy } = useUnifiedQuotaCopy();
  const snapshot = useUnifiedQuotaSnapshot(apiBase);
  const excluded = new Set(excludeProviders);
  const providers = (snapshot.data?.providers ?? []).filter(
    item => !excluded.has(item.provider) && (item.windows.length > 0 || item.extensions !== undefined
      || item.accounts.some(account => account.windows.length > 0 || account.quotaUnavailable)),
  );

  if (providers.length === 0) return null;

  return (
    <section
      className="uq-section"
      aria-label={copy("otherProviderLimits")}
      data-unified-provider-quotas
    >
      <div className="uq-section-head">
        <h3 className="uq-section-title">{copy("otherProviderLimits")}</h3>
        <QuotaRefreshControl
          onRefresh={snapshot.refresh}
          updatedAt={snapshot.data?.generatedAt}
        />
      </div>
      <div className="uq-provider-grid">
        {providers.map(provider => (
          <UnifiedQuotaCard
            key={provider.provider}
            provider={provider}
            slots={{ footer: <ProviderAccountQuotas provider={provider} /> }}
          />
        ))}
      </div>
    </section>
  );
}

export default UnifiedProviderQuotasSection;
