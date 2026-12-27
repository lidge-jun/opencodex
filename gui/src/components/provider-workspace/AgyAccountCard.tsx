import type { CSSProperties, ReactNode } from "react";
import { useI18n, type TKey } from "../../i18n/shared";
import { formatRemainingTime } from "../../intl-formatters";
import { formatResetFuture } from "../QuotaBars";
import {
  AGY_HEALTH_LABELS, agyAccountHealth, agyAccountNote, QUOTA_WINDOW_LABELS, remainingPercent, type AgyAccount,
} from "./agy-account-view";

/** Quota groups the dashboard names itself. Any other group keeps the CLI's own name. */
const GROUP_LABELS: Record<string, TKey> = { gemini: "acctTable.pool.gemini", "3p": "acctTable.pool.claudeGpt" };
const LOW_PERCENT = 20;

export default function AgyAccountCard({ account, current, now, actions }: {
  account: AgyAccount;
  current: boolean;
  now: number;
  actions: ReactNode;
}) {
  const { t, locale } = useI18n();
  const { name, quota, cooldownUntil } = account;
  const health = agyAccountHealth(account, now);
  const note = agyAccountNote(account, health);
  const nickname = name === "default" ? t("agyAccounts.default") : name;
  const { label, tone } = AGY_HEALTH_LABELS[health];
  const wait = cooldownUntil === undefined ? null : formatRemainingTime(cooldownUntil, locale, now);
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
        <div className="pwi-auth-head-actions">{actions}</div>
      </div>
      {note && <p className="agy-card-note">{t(note, { time: wait ?? "" })}</p>}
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
