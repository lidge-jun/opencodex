import { useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useI18n, type TKey } from "../../i18n/shared";
import { formatRemainingTime } from "../../intl-formatters";
import { formatResetFuture } from "../QuotaBars";
import {
  AGY_HEALTH_LABELS, agyAccountHealth, QUOTA_WINDOW_LABELS, remainingPercent, type AgyAccount, type AgyHealth,
} from "./agy-account-view";

/** Quota groups the dashboard names itself. Any other group keeps the CLI's own name. */
const GROUP_LABELS: Record<string, TKey> = { gemini: "acctTable.pool.gemini", "3p": "acctTable.pool.claudeGpt" };
const LOW_PERCENT = 20;

export interface AcpAccountCardProps {
  account: AgyAccount;
  /** Shown for the CLI's own login, whose label is `default`. */
  defaultNickname: string;
  /** The provider's explanation of a state the badge cannot give. */
  noteFor: (account: AgyAccount, health: AgyHealth) => TKey | null;
  current: boolean;
  now: number;
  actions?: ReactNode;
  /**
   * Starts a new sign-in for this existing label. Without it the card has no Re-login button. The button stays busy
   * until this settles and while `account.relogin` is `running`. A rejection shows the same message as a failed sign-in.
   */
  onRelogin?: (label: string) => void | Promise<void>;
  /** Stops a sign-in that is still open. */
  onCancelRelogin?: (label: string) => void | Promise<void>;
  reloginDisabled?: boolean;
  /** What to do when the dashboard cannot open the sign-in itself. */
  reloginHelp?: ReactNode;
}

/** One local CLI account, shared by the providers that sign in through their own CLI. */
export default function AcpAccountCard({
  account, defaultNickname, noteFor, current, now, actions, onRelogin, onCancelRelogin, reloginDisabled = false, reloginHelp,
}: AcpAccountCardProps) {
  const { t, locale } = useI18n();
  const { name, quota, cooldownUntil } = account;
  const health = agyAccountHealth(account, now);
  const note = noteFor(account, health);
  const nickname = name === "default" ? defaultNickname : name;
  const { label, tone } = AGY_HEALTH_LABELS[health];
  const wait = cooldownUntil === undefined ? null : formatRemainingTime(cooldownUntil, locale, now);
  const [starting, setStarting] = useState(false);
  const [refused, setRefused] = useState(false);
  const reloginButton = useRef<HTMLButtonElement>(null);
  const signingIn = starting || account.relogin === "running";
  // A sign-in that did open after all replaces the message about one that did not.
  if (refused && account.relogin === "running") setRefused(false);

  async function relogin() {
    if (!onRelogin || signingIn || reloginDisabled) return;
    setStarting(true);
    setRefused(false);
    try { await onRelogin(name); }
    catch { setRefused(true); }
    finally { setStarting(false); }
  }

  function cancel() {
    // The Cancel button goes away, so focus returns to the button that opened the sign-in.
    reloginButton.current?.focus();
    void onCancelRelogin?.(name);
  }

  return (
    <li className={current ? "agy-card pwi-auth-row--active" : "agy-card"} aria-current={current || undefined}>
      <div className="agy-card-head">
        <div className="agy-card-identity">
          <span className="agy-card-name">{quota.accountLabel ?? nickname}</span>
          <span className={`badge badge-${tone}`} data-health={health}>{t(label)}</span>
          {quota.planLabel && <span className="badge badge-muted agy-card-plan">{quota.planLabel}</span>}
          {current && <strong className="agy-card-current">{t("pws.accountCurrent")}</strong>}
          {quota.accountLabel && <span className="agy-card-label">{nickname}</span>}
        </div>
        <div className="pwi-auth-head-actions">
          {/* aria-disabled keeps focus here while the sign-in is open. A disabled button would drop it. */}
          {onRelogin && <button ref={reloginButton} type="button" className={`btn ${health === "needs_login" ? "btn-primary" : "btn-ghost"}`}
            aria-disabled={signingIn || reloginDisabled || undefined} aria-busy={signingIn || undefined}
            aria-label={signingIn ? undefined : t("acpRelogin.aria", { name: nickname })}
            onClick={() => void relogin()}>{t(signingIn ? "acpRelogin.running" : "acpRelogin.action")}</button>}
          {onCancelRelogin && account.relogin === "running" && <button type="button" className="btn btn-ghost"
            aria-label={t("acpRelogin.cancelAria", { name: nickname })} onClick={cancel}>{t("common.cancel")}</button>}
          {actions}
        </div>
      </div>
      {account.relogin === "running" ? <p className="agy-card-note" role="status">{t("acpRelogin.pending")}</p>
        : note && <p className="agy-card-note">{t(note, { time: wait ?? "" })}</p>}
      {!signingIn && reloginHelp && <div className="agy-card-note" role="status">{reloginHelp}</div>}
      {!signingIn && !reloginHelp && (refused || account.relogin === "failed") && <p className="agy-card-error" role="alert">{t("acpRelogin.failed")}</p>}
      {quota.groups.length > 0 && (
        <div className="agy-card-groups">
          {quota.groups.map(group => {
            const groupKey = GROUP_LABELS[group.id];
            const groupLabel = groupKey ? t(groupKey) : group.name;
            return (
              <section key={group.id} aria-label={groupLabel}>
                <h4>{groupLabel}</h4>
                {group.buckets.map(bucket => {
                  const left = remainingPercent(bucket.remainingFraction);
                  const windowKey = QUOTA_WINDOW_LABELS[bucket.window];
                  const windowLabel = windowKey ? t(windowKey) : bucket.window;
                  return (
                    <div key={bucket.id} className="agy-quota">
                      <span className="agy-quota-window">{windowLabel}</span>
                      <span className="agy-quota-left">{t("agyAccounts.left", { pct: left })}</span>
                      {/* The text beside it says the same, so the bar is only for the eye. */}
                      <div className="bar" aria-hidden="true">
                        <div className={`bar-fill ${left <= LOW_PERCENT ? "bar-amber" : "bar-green"}`} style={{ "--bar-scale": left / 100 } as CSSProperties} />
                      </div>
                      <span className="agy-quota-reset">{formatResetFuture(bucket.resetAt, t, locale, now)}</span>
                    </div>
                  );
                })}
              </section>
            );
          })}
        </div>
      )}
    </li>
  );
}
