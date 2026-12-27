import { useCallback, useRef, useState, type CSSProperties, type ReactNode } from "react";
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

/** The sign-in of one card: what it shows, and what its two buttons do. */
function useRelogin({ account: { name, relogin }, onRelogin, onCancelRelogin, reloginDisabled }:
  Pick<AcpAccountCardProps, "account" | "onRelogin" | "onCancelRelogin" | "reloginDisabled">) {
  const [starting, setStarting] = useState(false);
  const [refused, setRefused] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  /** The Cancel button leaves when the sign-in ends, however it ends. Focus on it returns to the button that opened it. */
  const cancelButton = useCallback((node: HTMLButtonElement) => () => {
    if (document.activeElement === node) button.current?.focus();
  }, []);
  const signingIn = starting || relogin === "running";
  // A sign-in that did open after all replaces the message about one that did not.
  if (refused && relogin === "running") setRefused(false);

  async function start() {
    if (!onRelogin || signingIn || reloginDisabled) return;
    setStarting(true);
    setRefused(false);
    try { await onRelogin(name); }
    catch { setRefused(true); }
    finally { setStarting(false); }
  }

  const cancel = () => void onCancelRelogin?.(name);

  return { button, cancelButton, signingIn, failed: !signingIn && (refused || relogin === "failed"), start, cancel };
}

function ReloginButtons({ relogin: { button, cancelButton, signingIn, start, cancel }, nickname, leading, disabled, cancellable }: {
  relogin: ReturnType<typeof useRelogin>;
  nickname: string;
  leading: boolean;
  disabled: boolean;
  cancellable: boolean;
}) {
  const { t } = useI18n();
  return <>
    {/* aria-disabled keeps focus here while the sign-in is open. A disabled button would drop it. */}
    <button ref={button} type="button" className={`btn ${leading ? "btn-primary" : "btn-ghost"}`}
      aria-disabled={signingIn || disabled || undefined} aria-busy={signingIn || undefined}
      aria-label={signingIn ? `${nickname}: ${t("acpRelogin.running")}` : t("acpRelogin.aria", { name: nickname })}
      onClick={() => void start()}>{t(signingIn ? "acpRelogin.running" : "acpRelogin.action")}</button>
    {cancellable && <button ref={cancelButton} type="button" className="btn btn-ghost"
      aria-label={t("acpRelogin.cancelAria", { name: nickname })} onClick={cancel}>{t("common.cancel")}</button>}
  </>;
}

function AccountQuotaGroups({ groups, now }: { groups: AgyAccount["quota"]["groups"]; now: number }) {
  const { t, locale } = useI18n();
  return (
    <div className="agy-card-groups">
      {groups.map(group => {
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
  );
}

function AccountIdentity({ account: { quota }, nickname, health, current }: { account: AgyAccount; nickname: string; health: AgyHealth; current: boolean }) {
  const { t } = useI18n();
  const { label, tone } = AGY_HEALTH_LABELS[health];
  return (
    <div className="agy-card-identity">
      <span className="agy-card-name">{quota.accountLabel ?? nickname}</span>
      <span className={`badge badge-${tone}`} data-health={health}>{t(label)}</span>
      {quota.planLabel && <span className="badge badge-muted agy-card-plan">{quota.planLabel}</span>}
      {current && <strong className="agy-card-current">{t("pws.accountCurrent")}</strong>}
      {quota.accountLabel && <span className="agy-card-label">{nickname}</span>}
    </div>
  );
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
  const wait = cooldownUntil === undefined ? null : formatRemainingTime(cooldownUntil, locale, now);
  const relogin = useRelogin({ account, onRelogin, onCancelRelogin, reloginDisabled });

  return (
    <li className={current ? "agy-card pwi-auth-row--active" : "agy-card"} aria-current={current || undefined}>
      <div className="agy-card-head">
        <AccountIdentity account={account} nickname={nickname} health={health} current={current} />
        <div className="pwi-auth-head-actions">
          {onRelogin && <ReloginButtons relogin={relogin} nickname={nickname} leading={health === "needs_login"}
            disabled={reloginDisabled} cancellable={onCancelRelogin !== undefined && account.relogin === "running"} />}
          {actions}
        </div>
      </div>
      {account.relogin === "running" ? <p className="agy-card-note" role="status">{t("acpRelogin.pending")}</p>
        : note && <p className="agy-card-note">{t(note, { time: wait ?? "" })}</p>}
      {!relogin.signingIn && reloginHelp && <div className="agy-card-note" role="status">{reloginHelp}</div>}
      {relogin.failed && !reloginHelp && <p className="agy-card-error" role="alert">{t("acpRelogin.failed")}</p>}
      {quota.groups.length > 0 && <AccountQuotaGroups groups={quota.groups} now={now} />}
    </li>
  );
}
