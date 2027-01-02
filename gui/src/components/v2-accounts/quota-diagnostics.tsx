import { useCallback, useId, useState } from "react";
import type { ApiTargetCapture } from "../../api";
import type { CodexAccountEntry } from "../../hooks/useCodexAccountPool";
import { useI18n, useT, type TKey } from "../../i18n/translation-context";
import { cachedDateFormatter } from "../../intl-formatters";
import { formatQuotaPercent } from "../../quota-summary";
import { IconChevron } from "../../icons";
import { displayAccountId } from "../../lib/privacy";
import { record, useQuotaRead } from "./quota-request";

const periods = { short: "accountsV2.shortWindow", weekly: "hardLockBanner.weekly", monthly: "hardLockBanner.monthly" } as const;
const statuses = {
  comparable: "accountsV2.comparable", stale: "startup.stale", missing: "accountsV2.missing",
  weekly_blocked: "accountsV2.weeklyBlocked", weekly_unverified: "accountsV2.weeklyUnverified",
  window_unknown: "accountsV2.windowUnknown", excluded: "accountsV2.excluded",
} as const satisfies Record<string, TKey>;

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid quota diagnostic");
}
function date(value: unknown) {
  check(typeof value === "number" && value >= 0 && Number.isFinite(new Date(value).getTime()));
  return value;
}
function percent(value: unknown) {
  check(typeof value === "number" && value >= 0 && value <= 100);
  return value;
}
function period(value: unknown) {
  check(value === "short" || value === "weekly" || value === "monthly");
  return periods[value];
}
function reading(data: Record<string, unknown>) {
  check(data.source === "wham" || data.source === "response-header");
  return { at: date(data.observedAt), source: data.source };
}
function windowUsage(data: Record<string, unknown>) {
  return { used: percent(data.usedPercent), reset: data.resetAtMs === undefined ? undefined : date(data.resetAtMs) };
}

function history(data: Record<string, unknown>, id: string) {
  check(data.accountId === id && Array.isArray(data.observations) && data.observations.length <= 200);
  // Two observations from the same source can land in one millisecond.
  const occurrences = new Map<string, number>();
  const samples = data.observations.map((item: unknown) => {
    check(record(item) && Array.isArray(item.windows) && item.windows.length);
    const sample = reading(item);
    const stamp = `${sample.source}:${sample.at}`;
    const occurrence = occurrences.get(stamp) ?? 0;
    occurrences.set(stamp, occurrence + 1);
    return { ...sample, key: `${stamp}:${occurrence}`, windows: item.windows.map((entry: unknown) => {
      check(record(entry) && (entry.family === "account" || entry.family === "spark"));
      return { ...windowUsage(entry), spark: entry.family === "spark", label: period(entry.window) };
    }) };
  }).reverse();
  const capacity = data.capacity;
  check(record(capacity) && (capacity.status === "estimated" || capacity.status === "insufficient-evidence"));
  if (capacity.status === "insufficient-evidence") return { samples, estimates: [] };
  check(Array.isArray(capacity.estimates) && capacity.estimates.length);
  const estimates = capacity.estimates.map((item: unknown) => {
    check(record(item) && typeof item.estimatedTokens === "number" && Number.isFinite(item.estimatedTokens)
      && item.estimatedTokens >= 0 && typeof item.sampleCount === "number" && Number.isSafeInteger(item.sampleCount)
      && item.sampleCount > 0 && item.confidence === "low");
    return { label: period(item.window), tokens: item.estimatedTokens, samples: item.sampleCount };
  });
  return { samples, estimates };
}

function windows(data: Record<string, unknown>) {
  const { coverage, observed, hypothetical } = data;
  check(Array.isArray(data.rows) && record(coverage) && coverage.configured === data.rows.length
    && record(observed) && Array.isArray(observed.cyclicGapsMinutes)
    && observed.cyclicGapsMinutes.every(value => Number.isFinite(value) && value >= 0)
    && record(hypothetical) && hypothetical.kind === "hypothetical" && hypothetical.executes === false
    && hypothetical.activationSemantics === "unverified");
  const spacing = hypothetical.suggestedAdjacentGapMinutes;
  check(spacing === null || (typeof spacing === "number" && Number.isFinite(spacing) && spacing >= 0));
  const rows = data.rows.map((item: unknown) => {
    check(record(item) && typeof item.accountId === "string" && typeof item.status === "string"
      && Object.hasOwn(statuses, item.status));
    const evidence = item.observed;
    check(evidence === undefined || record(evidence));
    check(item.status !== "comparable" || evidence);
    return { id: item.accountId, label: statuses[item.status as keyof typeof statuses],
      evidence: evidence && { ...reading(evidence), ...windowUsage(evidence),
        start: evidence.windowStartedAtMs === undefined ? undefined : date(evidence.windowStartedAtMs) } };
  });
  const count = rows.filter(row => row.label === statuses.comparable).length;
  check(coverage.comparable === count);
  return { rows, count, generated: date(data.generatedAt), gaps: observed.cyclicGapsMinutes as number[], spacing };
}

type Props = { capture: ApiTargetCapture } & ({ account: CodexAccountEntry; accounts?: never }
  | { account?: never; accounts: CodexAccountEntry[] });

function Readings({ capture, account, accounts }: Props) {
  const { t, locale } = useI18n();
  const id = account?.id;
  const path = id ? "quota/history?accountId=" + encodeURIComponent(id) + "&limit=200" : "quota/pool-windows";
  const parse = useCallback((data: Record<string, unknown>) => id ? history(data, id) : windows(data), [id]);
  const { value, error, reload } = useQuotaRead(capture, path, account ?? accounts, parse);
  if (error) return <div role="alert" className="flex flex-wrap items-center gap-2 text-danger">
    {t(error)} <button type="button" className="btn btn-ghost btn-sm" onClick={reload}>{t("common.retry")}</button>
  </div>;
  if (!value) return <div role="status">{t("common.loading")}</div>;
  const format = cachedDateFormatter(locale, { dateStyle: "medium", timeStyle: "short" });
  const usage = ({ used, reset }: ReturnType<typeof windowUsage>) => (
    <span>{formatQuotaPercent(used, t)}
      {reset !== undefined && <> · {t("hardLockBanner.reset", { time: format.format(reset) })}</>}</span>
  );
  return (
    <div className="min-w-0 text-fg-muted [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        {"samples" in value ? <span>{t(!value.samples.length ? "accountsV2.noHistory"
          : value.estimates.length ? "accountsV2.capacity" : "accountsV2.insufficient")}</span> :
          <span>{value.rows.length ? t("accountsV2.coverage", { count: value.count, total: value.rows.length })
            : t("accountsV2.noWindows")} · {format.format(value.generated)}</span>}
        <button type="button" className="btn btn-ghost btn-sm" onClick={reload}>{t("startup.refresh")}</button>
      </div>
      {"samples" in value ? <>
        {value.estimates.map(estimate => <div key={estimate.label}>{t(estimate.label)} · {t("accountsV2.tokens", {
          tokens: estimate.tokens.toLocaleString(locale), samples: estimate.samples,
        })}</div>)}
        {value.samples.length > 0 && <div className="max-h-64 overflow-y-auto" role="region"
          tabIndex={0} aria-label={t("accountsV2.history")}>
          <ol className="m-0 list-none divide-y divide-line p-0 tabular-nums">
            {value.samples.map(sample => <li className="py-2" key={sample.key}>
              <div className="font-medium text-fg">{format.format(sample.at)} · <code>{sample.source}</code></div>
              {sample.windows.map(window => <div key={`${window.spark}:${window.label}`} className="flex flex-wrap justify-between gap-x-3">
                <span>{window.spark && <><code>spark</code> · </>}{t(window.label)}</span>{usage(window)}
              </div>)}
            </li>)}
          </ol>
        </div>}
      </> : <>
        {value.rows.map(row => {
          const entry = accounts?.find(a => a.id === row.id);
          return <div key={row.id} className="ui-v2 border-t border-line py-2">
            <div className="flex flex-wrap justify-between gap-x-3">
              <strong className="font-medium text-fg">{entry?.alias || entry?.email || displayAccountId(row.id)}</strong>
              <span>{t(row.label)}</span>
            </div>
            {row.evidence && <div className="flex flex-wrap gap-x-4 tabular-nums">
              <span>{format.format(row.evidence.at)} · <code>{row.evidence.source}</code></span>
              {row.evidence.start !== undefined && <span>{t("accountsV2.started", { time: format.format(row.evidence.start) })}</span>}
              {usage(row.evidence)}
            </div>}
          </div>;
        })}
        {value.gaps.length > 0 && <div>{t("accountsV2.gaps", { gaps: value.gaps.map(n => n.toLocaleString(locale)).join(", ") })}</div>}
        {value.rows.length > 0 && <div>{value.spacing === null ? t("accountsV2.noSpacing")
          : t("accountsV2.hypothetical", { minutes: value.spacing.toLocaleString(locale) })}</div>}
      </>}
    </div>
  );
}

export function QuotaDiagnostics(props: Props) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className={props.account ? "acc-setting" : "px-4 py-2"}>
      <div className="w-full min-w-0 text-[13px] leading-5">
        <button type="button" className="ui-v2 flex min-h-[var(--ocx-control-h)] w-full cursor-pointer items-center justify-between gap-2 rounded-md font-medium text-fg hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-highlight"
          aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
          {t(props.account ? "accountsV2.history" : "accountsV2.windows")}
          <IconChevron width={14} className={open ? "rotate-90" : ""} aria-hidden="true" />
        </button>
        <div id={id} hidden={!open}>{open && <Readings {...props} />}</div>
      </div>
    </div>
  );
}
