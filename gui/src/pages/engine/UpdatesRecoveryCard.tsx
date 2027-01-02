import { IconExternal, IconRefresh } from "../../icons";
import type { TFn } from "../../i18n/translation-context";
import { EngineCardShell, MetricRow } from "./EngineCardShell";
import { resolveCardState, resolveRecoveryHref, type UpdateSectionView } from "./runtime-types";

interface UpdatesRecoveryCardProps {
  section: UpdateSectionView | null;
  apiBase: string;
  loading: boolean;
  failed: boolean;
  onRetry: () => void;
  t: TFn;
}

export function UpdatesRecoveryCard({ section, apiBase, loading, failed, onRetry, t }: UpdatesRecoveryCardProps) {
  const unknown = t("engineV2.unknown");
  const allUnknown = section !== null
    && section.installer === "unknown"
    && section.channel === "unknown"
    && section.jobStatus === "unknown"
    && section.journalStatus === "unknown"
    && section.rollbackEligible === null;
  const state = resolveCardState({
    loading,
    failed,
    sectionStatus: section?.status ?? null,
    allUnknown,
  });

  const recoveryHref = resolveRecoveryHref(apiBase);
  const journalDisplay = section && section.journalStatus !== "unknown"
    ? (section.rollbackPhase ? `${section.journalStatus} (${section.rollbackPhase})` : section.journalStatus)
    : null;
  const eligibleDisplay = section?.rollbackEligible === null || section === null
    ? unknown
    : section.rollbackEligible ? t("engineV2.yes") : t("engineV2.no");

  return (
    <EngineCardShell
      title={t("engineV2.updateTitle")}
      description={t("engineV2.updateDesc")}
      state={state}
      icon={<IconRefresh aria-hidden />}
      onRetry={onRetry}
      t={t}
      footer={
        <a
          href={recoveryHref}
          className="ui-v2 inline-flex h-[var(--ocx-control-h-sm)] shrink-0 items-center gap-1.5 rounded-control bg-raised px-3 text-[13px] font-medium text-fg no-underline ring-1 ring-inset ring-line-strong transition-colors hover:bg-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-highlight [&_svg]:size-3.5"
        >
          <span>{t("engineV2.updateOpenRecovery")}</span>
          <IconExternal aria-hidden />
        </a>
      }
    >
      {section && (
        <dl className="m-0 flex flex-col">
          <MetricRow
            label={t("engineV2.updateInstaller")}
            value={section.installer !== "unknown" ? <code>{section.installer}</code> : unknown}
          />
          <MetricRow
            label={t("engineV2.updateChannel")}
            value={section.channel !== "unknown" ? <code>{section.channel}</code> : unknown}
          />
          <MetricRow
            label={t("engineV2.updateJob")}
            value={section.jobStatus !== "unknown" ? <code>{section.jobStatus}</code> : unknown}
          />
          {section.targetVersion && (
            <MetricRow label={t("engineV2.updateTargetVersion")} value={<code>{section.targetVersion}</code>} mono />
          )}
          <MetricRow
            label={t("engineV2.updateRollbackJournal")}
            value={journalDisplay ? <code>{journalDisplay}</code> : unknown}
          />
          <MetricRow label={t("engineV2.updateRollbackEligible")} value={eligibleDisplay} />
        </dl>
      )}
    </EngineCardShell>
  );
}
