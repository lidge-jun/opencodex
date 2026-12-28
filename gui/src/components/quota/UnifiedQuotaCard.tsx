import type { ReactNode } from "react";
import { useT } from "../../i18n/shared";
import { useUnifiedQuotaCopy } from "../../i18n/unified-quota-copy";
import {
  classifyQuotaTier,
  formatCountdownHms,
  formatUsdBalance,
  normalizeResetEpochMs,
  peakWindowUsedPercent,
  type UnifiedProviderQuotaView,
  type UnifiedQuotaDisplayMode,
} from "../../quota/unified-model";
import { useQuotaClock } from "../../quota/use-quota-clock";
import { OpenAiPrepaidBalance } from "./OpenAiPrepaidBalance";
import { QuotaBarRow } from "./QuotaBarRow";
import { QuotaRefreshControl } from "./QuotaRefreshControl";
import { QuotaStatusPill, type QuotaStatusPillVariant } from "./QuotaStatusPill";
import { ResetTicketBadge, type ResetTicketBadgeProps } from "./ResetTicketBadge";
import "./unified-quota.css";

/** Typed provider-specific extension slots rendered inside `UnifiedQuotaCard`. */
export interface UnifiedQuotaExtensionSlots {
  /** Custom slot rendered beside Antigravity model-family groups. */
  antigravity?: ReactNode;
  /** Custom slot for Claude reset-grant / extra-usage controls. */
  claudeResetGrant?: ReactNode;
  /** Custom slot for Codex 5h/7d credit or activation controls. */
  codex?: ReactNode;
  /** Custom slot for OpenAI prepaid balance details. */
  openaiPrepaid?: ReactNode;
  /** Custom slot for Grok reset-coupon / credit actions. */
  grokCredits?: ReactNode;
  /** Custom slot for Meta Muse MSP details. */
  museMsp?: ReactNode;
  /** Optional footer slot. */
  footer?: ReactNode;
}

export interface UnifiedQuotaCardProps {
  provider: UnifiedProviderQuotaView;
  /** Show skeleton placeholder while initial quota read is pending. */
  loading?: boolean;
  /** Display used or remaining share across all bars in this card. */
  displayMode?: UnifiedQuotaDisplayMode;
  /** Optional warn threshold override (defaults to 70% / 90% 3-tier cutoffs). */
  warnThreshold?: number;
  /** Optional forced-refresh callback wired to `QuotaRefreshControl`. */
  onRefresh?: () => Promise<boolean>;
  /** Optional reset-ticket badge props (Anthropic grants / Grok coupons / Codex tickets). */
  ticketBadge?: ResetTicketBadgeProps;
  /** Optional header badge (e.g. plan tier). */
  planBadge?: string;
  /** Optional typed extension slots. */
  slots?: UnifiedQuotaExtensionSlots;
  /** Deterministic timestamp override for tests. */
  now?: number;
  className?: string;
}

function resolveCardStatus(provider: UnifiedProviderQuotaView, warnThreshold?: number): QuotaStatusPillVariant {
  const peak = peakWindowUsedPercent(provider.windows);
  if (peak !== undefined) return classifyQuotaTier(peak, { warnThreshold });
  if (provider.observed) return "observed";
  return "unknown";
}

function resetCandidates(provider: UnifiedProviderQuotaView): number[] {
  const candidates: number[] = [];
  for (const win of provider.windows) {
    const ms = normalizeResetEpochMs(win.resetAt);
    if (ms !== null) candidates.push(ms);
  }
  if (provider.extensions?.museMsp) {
    const ms = normalizeResetEpochMs(provider.extensions.museMsp.resetAt);
    if (ms !== null) candidates.push(ms);
  }
  return candidates;
}

/**
 * Shared provider quota card with typed extension slots for vendor-specific capabilities
 * (Antigravity 2 model-family groups, Claude extra-usage/reset-grant, Codex 5h/7d,
 * OpenAI prepaid balance, Grok credits, Muse MSP).
 */
export function UnifiedQuotaCard({
  provider,
  loading = false,
  displayMode = "used",
  warnThreshold,
  onRefresh,
  ticketBadge,
  planBadge,
  slots,
  now: overrideNow,
  className,
}: UnifiedQuotaCardProps) {
  const { locale, copy } = useUnifiedQuotaCopy();
  const t = useT();
  const hasMuseCountdown = provider.extensions?.museMsp !== undefined || provider.provider === "meta-muse";
  const now = useQuotaClock({
    tickMs: hasMuseCountdown ? 1000 : 30_000,
    enabled: overrideNow === undefined,
    resetAtCandidates: resetCandidates(provider),
    overrideNow,
  });

  const status = resolveCardStatus(provider, warnThreshold);
  const ext = provider.extensions;
  const antigravityGroups = ext?.antigravityGroups;
  // Grouped projections omit exact-model diagnostics. Keep those available without
  // repeating family allowances already shown in the groups.
  const groupedIds = antigravityGroups && new Set(antigravityGroups.flatMap(group => group.windows.map(win => win.id)));
  const ungrouped = groupedIds ? provider.windows.filter(win => !groupedIds.has(win.id)) : [];
  const claudeExtra = ext?.claudeExtraUsage ?? provider.claudeExtraUsage;
  const prepaid = ext?.openaiPrepaidBalance;
  const grokCredits = ext?.grokCredits;
  const museMsp = ext?.museMsp;
  // A prepaid balance is not a usage window, so without windows there is no severity to report.
  const balanceOnly = prepaid !== undefined && provider.windows.length === 0;

  return (
    <section
      className={`uq-card${className ? ` ${className}` : ""}`}
      aria-label={provider.label}
      aria-busy={loading || undefined}
      data-unified-quota-provider={provider.provider}
    >
      <div className="uq-card-head">
        <div className="uq-card-identity">
          <h3 className="uq-card-title">{provider.label}</h3>
          {planBadge && <span className="badge badge-green">{planBadge}</span>}
          {!(balanceOnly && status === "unknown") && <QuotaStatusPill status={status} />}
          {ticketBadge && <ResetTicketBadge {...ticketBadge} />}
        </div>
        <div className="uq-card-actions">
          <QuotaRefreshControl
            onRefresh={onRefresh}
            updatedAt={provider.updatedAt}
            showCadence={Boolean(onRefresh)}
          />
        </div>
      </div>

      {loading && provider.windows.length === 0 ? (
        <div className="uq-rows" role="status" aria-live="polite">
          <span className="uq-skel" style={{ height: 12, width: "45%" }} aria-hidden="true" />
          <span className="uq-skel" style={{ height: 6, width: "100%" }} aria-hidden="true" />
          <span className="sr-only">{copy("loadingQuota")}</span>
        </div>
      ) : antigravityGroups && antigravityGroups.length > 0 ? (
        <div className="uq-ext-section" data-quota-ext="antigravity-groups">
          <span className="uq-ext-heading">{copy("extAntigravityGroups")}</span>
          <div className="uq-ext-groups">
            {antigravityGroups.map(group => (
              <div key={group.id} className="uq-ext-group" data-antigravity-group={group.id}>
                <span className="uq-ext-group-title">{group.label}</span>
                {group.windows.map(win => (
                  <QuotaBarRow
                    key={win.id}
                    window={win}
                    now={now}
                    displayMode={displayMode}
                    warnThreshold={warnThreshold}
                  />
                ))}
              </div>
            ))}
          </div>
          {ungrouped.length > 0 && (
            <details>
              <summary>{t("pws.tab.models")}</summary>
              <div className="uq-rows">
                {ungrouped.map(win => (
                  <QuotaBarRow key={win.id} window={win} now={now} displayMode={displayMode} warnThreshold={warnThreshold} />
                ))}
              </div>
            </details>
          )}
          {slots?.antigravity}
        </div>
      ) : provider.windows.length > 0 ? (
        <div className="uq-rows">
          {provider.windows.map(win => (
            <QuotaBarRow
              key={win.id}
              window={win}
              now={now}
              displayMode={displayMode}
              warnThreshold={warnThreshold}
              preciseCountdown={hasMuseCountdown && win.resetAt !== undefined}
            />
          ))}
        </div>
      ) : balanceOnly ? null : (
        <p className="uq-empty">{copy("noQuotaData")}</p>
      )}

      {claudeExtra && (
        <div className="uq-ext-section" data-quota-ext="claude-extra-usage">
          <div className="uq-ext-kv">
            <span>{copy("extClaudeExtraUsage")}</span>
            <QuotaStatusPill
              status={claudeExtra === "exhausted" ? "exhausted" : claudeExtra === "enabled" ? "normal" : "paused"}
              text={copy(
                claudeExtra === "exhausted"
                  ? "extClaudeExtraExhausted"
                  : claudeExtra === "enabled"
                    ? "extClaudeExtraEnabled"
                    : "extClaudeExtraDisabled",
              )}
            />
          </div>
          {slots?.claudeResetGrant}
        </div>
      )}
      {!claudeExtra && slots?.claudeResetGrant && (
        <div className="uq-ext-section" data-quota-ext="claude-reset-grant">
          {slots.claudeResetGrant}
        </div>
      )}

      {slots?.codex && (
        <div className="uq-ext-section" data-quota-ext="codex-windows">
          {ext?.codexWindows && <span className="uq-ext-heading">{copy("extCodexHorizon")}</span>}
          {slots.codex}
        </div>
      )}

      {prepaid && <OpenAiPrepaidBalance balance={prepaid} now={now}>{slots?.openaiPrepaid}</OpenAiPrepaidBalance>}

      {grokCredits && (
        <div className="uq-ext-section" data-quota-ext="grok-credits">
          <div className="uq-ext-kv">
            <span>{copy("extGrokCredits")}</span>
            <strong>{grokCredits.unlimited ? copy("creditsUnlimited") : formatUsdBalance(grokCredits.remaining, locale)}</strong>
          </div>
          {slots?.grokCredits}
        </div>
      )}

      {museMsp && (
        <div className="uq-ext-section" data-quota-ext="muse-msp">
          <div className="uq-ext-kv">
            <span>{copy("extMuseCountdown")}</span>
            <strong>{formatCountdownHms(museMsp.resetAt, now)}</strong>
          </div>
          {slots?.museMsp}
        </div>
      )}

      {slots?.footer}
    </section>
  );
}

export default UnifiedQuotaCard;
