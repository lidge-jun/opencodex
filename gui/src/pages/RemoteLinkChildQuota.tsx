import type { ReactElement } from "react";
import QuotaBarRow from "../components/quota/QuotaBarRow";
import { StateBadge } from "../components/v2-startup/primitives";
import { type TKey, useT } from "../i18n/shared";
import { formatRelativeTime, relativeTimeLabelsFromT } from "../provider-workspace/usage";
import type { ChildQuotaBucketView, ChildQuotaView } from "../remote-link-child-ops-api";

const STATUS_KEYS: Record<Exclude<ChildQuotaView["status"], "ok">, TKey> = {
  needs_login: "remoteLinkQuota.status.needsLogin",
  not_eligible: "remoteLinkQuota.status.notEligible",
  unavailable: "remoteLinkQuota.status.unavailable",
  error: "remoteLinkQuota.status.error",
};

/** The first provider ocx-child reports; any other one shows the name the Child sent. */
const PROVIDER_NAMES: Record<string, string> = { antigravity: "Antigravity" };

/** 1 - 0.8 is a hair under 0.2, which the shared bar would floor to 19% used and show as 81% left. */
function usedPercent(remainingFraction: number): number {
  return Math.round((1 - remainingFraction) * 1e8) / 1e6;
}

function windowLabel(bucket: ChildQuotaBucketView, t: ReturnType<typeof useT>): string {
  if (bucket.window === "five_hour") return t("quota.fiveHourLimit");
  return bucket.window === "weekly" ? t("quota.weeklyLimit") : bucket.id;
}

/**
 * The quota of the account signed in on the Child, as the Child last reported it. The age counts on the Home's clock,
 * so a skewed clock on the Child or on this browser never makes an old report look current.
 */
export function RemoteLinkChildQuota({ quota }: { quota: ChildQuotaView }): ReactElement {
  const t = useT();
  const received = formatRelativeTime(quota.receivedAt, relativeTimeLabelsFromT(t), quota.receivedAt + quota.ageMs);
  const title = t("remoteLinkQuota.title", { provider: PROVIDER_NAMES[quota.provider] ?? quota.provider });
  return (
    // The link list is a live region; the age and bars move on every poll and must not be announced each time.
    <section className="remote-link-child-quota flex min-w-0 flex-col gap-2.5 rounded-[10px] px-3 py-2.5 ring-1 ring-line" aria-label={title} aria-live="off">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <h4 className="m-0 min-w-0 text-[13px] leading-5 font-semibold [overflow-wrap:anywhere]">{title}</h4>
        {!quota.fresh && <StateBadge tone="neutral">{t("remoteLinkQuota.outdated")}</StateBadge>}
        <span className="text-[12px] leading-5 text-fg-muted">{t("remoteLinkQuota.received", { time: received })}</span>
      </div>
      {quota.status !== "ok" && (
        <p className="m-0 text-[12.5px] leading-5 text-fg-muted [overflow-wrap:anywhere]">
          {t(STATUS_KEYS[quota.status])}{quota.detail && <> <code className="font-mono">{quota.detail}</code></>}
        </p>
      )}
      {quota.status === "ok" && quota.groups.length === 0 && <p className="m-0 text-[12.5px] leading-5 text-fg-muted">{t("remoteLinkQuota.noLimits")}</p>}
      {quota.groups.length > 0 && (
        <ul className="m-0 grid min-w-0 list-none grid-cols-[repeat(auto-fit,minmax(min(100%,240px),1fr))] gap-x-6 gap-y-3 p-0">
          {quota.groups.map((group, index) => (
            // react-doctor-disable-next-line react-doctor/no-array-index-as-key -- a Child may repeat a name; the position is a group's only identity
            <li key={`${index}:${group.name}`} className="flex min-w-0 flex-col gap-1.5">
              <span className="text-[12px] leading-4 font-medium text-fg-muted [overflow-wrap:anywhere]">
                <bdi>{group.name}</bdi>{group.informational && <> · {t("remoteLinkQuota.informational")}</>}
              </span>
              {group.buckets.length === 0 && <span className="text-[12px] leading-4 text-fg-muted">{t("remoteLinkQuota.noLimits")}</span>}
              {group.buckets.map((bucket, position) => {
                const label = windowLabel(bucket, t);
                return <QuotaBarRow key={`${position}:${bucket.id}`} displayMode="remaining" className="[&_.uq-row-head]:flex-wrap! [&_.uq-row-head]:gap-y-0!"
                  window={{ id: bucket.id, kind: "custom", label, usedPercent: usedPercent(bucket.remainingFraction), resetAt: bucket.resetAtMs ?? undefined }} />;
              })}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
