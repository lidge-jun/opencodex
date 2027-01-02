import { StatusPill } from "@/components/shared/StatusPill";
import { Button } from "@/components/ui-v2/button";
import { IconAlert } from "../../icons";
import type { TFn } from "../../i18n/translation-context";
import { Notice } from "../../ui";
import { EngineCardShell, MetricRow } from "./EngineCardShell";
import type { CardState, FeatureSafetySnapshot } from "./runtime-types";

interface FeatureSafetyCardProps {
  snapshot: FeatureSafetySnapshot | null;
  loading: boolean;
  failed: boolean;
  staleError: boolean;
  onRetry: () => void;
  t: TFn;
}

export function FeatureSafetyCard({ snapshot, loading, failed, staleError, onRetry, t }: FeatureSafetyCardProps) {
  const unknown = t("engineV2.unknown");
  const state: CardState = loading
    ? "loading"
    : failed
      ? "error"
      : snapshot === null || snapshot.features.length === 0
        ? "unknown"
        : "normal";

  const fileDegraded = snapshot !== null
    && (snapshot.fileStatus === "unreadable" || snapshot.fileStatus === "invalid" || snapshot.fileStatus === "unknown");
  const activeSwitches = snapshot ? snapshot.features.filter(item => item.disabled) : [];
  const restartNeeded = snapshot ? snapshot.features.some(item => item.restartRequired === true) : false;
  const restartUnknown = snapshot
    ? fileDegraded || snapshot.features.some(item => item.restartRequired === null)
    : false;
  const unknownEntries = snapshot ? [...snapshot.fileUnknown, ...snapshot.envUnknown] : [];

  const badge = state === "normal" && staleError
    ? { tone: "err" as const, label: t("engineV2.badgeError") }
    : state === "normal" && fileDegraded
      ? { tone: "warn" as const, label: t("engineV2.badgeDegraded") }
      : state === "normal" && restartNeeded
        ? { tone: "warn" as const, label: t("engineV2.safetyRestartBadge") }
        : state === "normal" && activeSwitches.length > 0
          ? { tone: "warn" as const, label: String(activeSwitches.length) }
          : undefined;

  const activeCountDisplay = fileDegraded && activeSwitches.length === 0
    ? unknown
    : String(activeSwitches.length);

  return (
    <EngineCardShell
      title={t("engineV2.safetyTitle")}
      description={t("engineV2.safetyDesc")}
      state={state}
      badge={badge}
      icon={<IconAlert aria-hidden />}
      onRetry={onRetry}
      t={t}
    >
      {snapshot && (
        <>
          {staleError && (
            <div className="flex flex-col gap-2">
              <Notice tone="err" role="alert">{t("engineV2.stateError")}</Notice>
              <div className="flex justify-start">
                <Button size="sm" variant="outline" onClick={onRetry}>{t("common.retry")}</Button>
              </div>
            </div>
          )}

          {fileDegraded && (
            <Notice tone="warn">{t("engineV2.safetyFileDegraded")}</Notice>
          )}

          <dl className="m-0 flex flex-col">
            <MetricRow
              label={t("engineV2.safetyFileStatus")}
              value={snapshot.fileStatus !== "unknown" ? <code>{snapshot.fileStatus}</code> : unknown}
            />
            <MetricRow
              label={t("engineV2.safetyActiveCount")}
              value={activeCountDisplay}
              mono={activeCountDisplay !== unknown}
            />
            <MetricRow
              label={t("engineV2.safetyRestartIndicator")}
              value={
                <StatusPill tone={restartNeeded ? "warn" : "muted"}>
                  {restartNeeded
                    ? t("engineV2.safetyRestartRequired")
                    : restartUnknown
                      ? unknown
                      : t("engineV2.safetyRestartNone")}
                </StatusPill>
              }
            />
          </dl>

          {activeSwitches.length === 0 ? (
            !fileDegraded && (
              <p className="m-0 text-[12.5px] leading-5 text-fg-muted">{t("engineV2.safetyNoneActive")}</p>
            )
          ) : (
            <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
              {activeSwitches.map(item => (
                <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] bg-bg px-3 py-2 ring-1 ring-line">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <code className="text-[12px] font-medium text-fg">{item.id}</code>
                    {item.disabledBy.map(source => (
                      <code key={source} className="rounded bg-surface-2 px-1.5 py-0.5 text-[11px] text-fg-muted">{source}</code>
                    ))}
                    {item.takesEffect !== "unknown" ? (
                      <code className="rounded bg-surface-2 px-1.5 py-0.5 text-[11px] text-fg-muted">{item.takesEffect}</code>
                    ) : (
                      <span className="rounded bg-surface-2 px-1.5 py-0.5 text-[11px] text-fg-muted">{unknown}</span>
                    )}
                  </div>
                  {item.restartRequired === true && (
                    <StatusPill tone="warn">{t("engineV2.safetyRestartBadge")}</StatusPill>
                  )}
                </li>
              ))}
            </ul>
          )}

          {unknownEntries.length > 0 && (
            <Notice tone="warn">
              {t("engineV2.safetyUnknownEntries", { entries: unknownEntries.join(", ") })}
            </Notice>
          )}
        </>
      )}
    </EngineCardShell>
  );
}
