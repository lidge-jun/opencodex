import { useCountdownNow } from "../hooks/useCountdownNow";
import type { Locale, TFn } from "../i18n/shared";
import { IconTicket } from "../icons";
import type { CodexAccountEntry } from "./codex-account-pool-types";
import { creditExpiry, formatCreditDate, formatCreditDateTime } from "./codex-account-pool-utils";

/**
 * Expiry line shared by the Codex reset credits, Grok coupons and Claude reset grants: the date
 * and the precise time left, counted down live, or the expired copy once it has passed. Nothing
 * renders for a time that does not parse.
 */
export function CreditExpiry({ expiresAt, template, locale, t }: {
  expiresAt: string;
  template: "codexAuth.creditExpires" | "grokCoupon.expires" | "anthropicGrant.expires";
  locale: string;
  t: TFn;
}) {
  const target = Date.parse(expiresAt);
  const now = useCountdownNow(Number.isNaN(target) ? null : target);
  const expiry = creditExpiry(expiresAt, locale, now);
  if (!expiry) return null;
  const date = formatCreditDateTime(expiresAt, locale);
  return (
    <span className={expiry.urgent ? "credit-urgent" : ""}>
      {expiry.remaining === null ? t("time.expiredOn", { date }) : t(template, { date, remaining: expiry.remaining })}
    </span>
  );
}

export function CodexCreditItem({ index, resetTitle, grantedAt, expiresAt, isNext, locale, t }: {
  index: number; resetTitle?: string; grantedAt: string; expiresAt: string | null; isNext: boolean; locale: Locale; t: TFn;
}) {
  return (
    <div className={`credit-item${isNext ? " credit-next" : ""}`}>
      <div className="credit-item-head">
        <IconTicket width={13} />
        <span className="credit-item-label">
          {resetTitle || (isNext ? t("codexAuth.creditNext") : t("codexAuth.creditLabel", { n: String(index + 1) }))}
        </span>
        {isNext && <span className="badge badge-amber text-micro" style={{ padding: "1px 6px" }}>{t("codexAuth.creditNextBadge")}</span>}
      </div>
      <div className="credit-item-dates">
        <span>{t("codexAuth.creditGranted", { date: formatCreditDate(grantedAt, locale) })}</span>
        {expiresAt === null
          ? <span>{t("codexAuth.creditNoExpiry")}</span>
          : <CreditExpiry expiresAt={expiresAt} template="codexAuth.creditExpires" locale={locale} t={t} />}
      </div>
    </div>
  );
}

/**
 * The pin marker is the release affordance too: selecting it again asks the operator to
 * confirm dropping the manual selection, which the server resolves as an unpin back to
 * automatic selection. Kept as a badge-button like the reset-credit one above.
 */
export function CodexPinnedBadge({ t, onUnpin }: { t: TFn; onUnpin: () => void }) {
  return (
    <button type="button"
      className="badge badge-muted badge-clickable"
      onClick={(e) => { e.stopPropagation(); onUnpin(); }}
      title={`${t("codexAuth.pinnedHint")} ${t("codexAuth.unpinHint")}`}
      aria-label={`${t("codexAuth.pinned")} — ${t("codexAuth.unpinHint")}`}
    >
      {t("codexAuth.pinned")}
    </button>
  );
}

export function CodexTicketBadge({ account, onClick, t }: { account: CodexAccountEntry; onClick: () => void; t: TFn }) {
  const credits = account.quota?.resetCredits;
  // Reserve badge width while WHAM quota is still null so the card-head does not grow
  // when resetCredits arrives (0 or N). Quota loaded without resetCredits → no badge.
  if (account.quota == null) {
    return (
      <span className="badge badge-muted codex-ticket-badge-slot" aria-hidden="true">
        <IconTicket width={12} />0
      </span>
    );
  }
  if (credits === undefined) return null;
  const hasCredits = typeof credits === "number" && credits > 0;
  return (
    <button type="button"
      className={`badge ${hasCredits ? "badge-amber" : "badge-muted"} badge-clickable`}
      onClick={(e) => { e.stopPropagation(); onClick(); }}
      aria-haspopup="dialog"
      title={t("codexAuth.resetCreditsDesc")}
    >
      <IconTicket width={12} />
      {t("codexAuth.resetCreditsAria", { count: String(credits) })}
    </button>
  );
}

/** Equal-width Pause / Resume / Saving label so the button does not grow on toggle. */
export function CodexPauseToggleLabel({
  t,
  paused,
  saving,
}: {
  t: TFn;
  paused: boolean;
  saving: boolean;
}) {
  const pause = t("codexAuth.pause");
  const resume = t("codexAuth.resume");
  const savingLabel = t("common.saving");
  const visible = saving ? savingLabel : paused ? resume : pause;
  // Proportional fonts: ch is approximate, but avoids the height bugs of hidden
  // multi-line measure stacks / ::before sizers.
  const minCh = Math.max(pause.length, resume.length, savingLabel.length);
  return (
    <span className="codex-auth-pause-label" style={{ minWidth: `${minCh}ch` }}>
      {visible}
    </span>
  );
}
