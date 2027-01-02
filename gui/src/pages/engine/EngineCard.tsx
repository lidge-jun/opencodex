import { Button } from "@/components/ui-v2/button";
import { IconLock, IconServer } from "../../icons";
import type { TFn } from "../../i18n/translation-context";
import { Notice } from "../../ui";
import { EngineCardShell, MetricRow } from "./EngineCardShell";
import { formatTimestamp, resolveCardState, type EngineSectionView } from "./runtime-types";

interface EngineCardProps {
  section: EngineSectionView | null;
  scope: "local" | "remote" | null;
  loading: boolean;
  failed: boolean;
  locale: string;
  onRetry: () => void;
  t: TFn;
}

function shortCommit(sha: string | null): string | null {
  return sha ? sha.slice(0, 12) : null;
}

export function EngineCard({ section, scope, loading, failed, locale, onRetry, t }: EngineCardProps) {
  const unknown = t("engineV2.unknown");
  const allUnknown = section !== null
    && section.engine === "unknown"
    && section.version === null
    && section.buildSha === null
    && section.startedAt === null
    && section.runtimeRole === "unknown";
  const state = resolveCardState({
    loading,
    failed,
    sectionStatus: section?.status ?? null,
    allUnknown,
  });

  const engineLabel = section?.engine === "ts" ? t("engineV2.engineTsName") : unknown;
  const commitShort = shortCommit(section?.buildSha ?? null);
  const leaseDisplay = section && section.leaseState !== "unknown"
    ? (section.writerEpoch !== null ? `${section.leaseState} (#${section.writerEpoch})` : section.leaseState)
    : null;

  return (
    <EngineCardShell
      title={t("engineV2.engineTitle")}
      description={t("engineV2.engineDesc")}
      state={state}
      icon={<IconServer aria-hidden />}
      onRetry={onRetry}
      t={t}
      footer={
        <Button size="sm" variant="outline" disabled aria-disabled="true">
          <IconLock aria-hidden />
          {t("engineV2.engineSwitchLockedButton")}
        </Button>
      }
    >
      {section && (
        <>
          <dl className="m-0 flex flex-col">
            <MetricRow label={t("engineV2.engineActiveLabel")} value={engineLabel} />
            <MetricRow
              label={t("engineV2.engineVersion")}
              value={section.version ? <code>{section.version}</code> : unknown}
              mono={section.version !== null}
            />
            <MetricRow
              label={t("engineV2.engineBuild")}
              value={commitShort ? <code>{commitShort}</code> : unknown}
              title={section.buildSha ?? undefined}
              mono={commitShort !== null}
            />
            <MetricRow
              label={t("engineV2.engineStartedAt")}
              value={formatTimestamp(section.startedAt, locale, unknown)}
              mono={section.startedAt !== null}
            />
            <MetricRow
              label={t("engineV2.engineRole")}
              value={section.runtimeRole !== "unknown" ? <code>{section.runtimeRole}</code> : unknown}
            />
            {scope === "local" && (
              <MetricRow
                label={t("engineV2.engineLease")}
                value={leaseDisplay ? <code>{leaseDisplay}</code> : unknown}
              />
            )}
          </dl>

          <div className="flex flex-col gap-2">
            {section.selectionStatus === "unavailable" || section.selectionStatus === "error" ? (
              <Notice tone="warn">{t("engineV2.engineSelectionUnavailable")}</Notice>
            ) : scope === "local" && section.blockers && section.blockers.length > 0 ? (
              <div className="flex flex-col gap-1.5 rounded-[8px] bg-bg p-3 ring-1 ring-line">
                <span className="text-[12px] font-semibold text-fg">{t("engineV2.engineBlockersHeading")}</span>
                <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                  {section.blockers.map(blocker => (
                    <li key={`${blocker.kind}:${blocker.id}:${blocker.message}`} className="flex flex-wrap items-baseline gap-2 text-[12.5px] text-fg-muted">
                      <code className="rounded bg-surface-2 px-1.5 py-0.5 text-[11px] text-fg">{blocker.kind}:{blocker.id}</code>
                      <span>{blocker.message}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : scope === "remote" ? (
              <Notice tone="warn">
                {section.blockerCount !== null
                  ? t("engineV2.engineBlockersRemoteCount", { count: String(section.blockerCount) })
                  : t("engineV2.engineBlockersRemoteUnknown")}
              </Notice>
            ) : (
              <p className="m-0 text-[12.5px] leading-5 text-fg-muted">{t("engineV2.engineSwitchLockedNote")}</p>
            )}
          </div>
        </>
      )}
    </EngineCardShell>
  );
}
