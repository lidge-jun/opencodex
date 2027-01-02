import { Button } from "@/components/ui-v2/button";
import { IconMonitor } from "../../icons";
import type { TFn } from "../../i18n/translation-context";
import type { Page } from "../../app-routing";
import { EngineCardShell, MetricRow } from "./EngineCardShell";
import { resolveCardState, type HelpersSectionView } from "./runtime-types";

interface HelpersCardProps {
  section: HelpersSectionView | null;
  loading: boolean;
  failed: boolean;
  onRetry: () => void;
  navigate: (page: Page) => void;
  t: TFn;
}

export function HelpersCard({ section, loading, failed, onRetry, navigate, t }: HelpersCardProps) {
  const unknown = t("engineV2.unknown");
  const allUnknown = section !== null
    && section.ownedStatus === "unknown"
    && section.ownedTotal === null
    && section.acpCount === null
    && section.ocxChildCount === null
    && section.remoteLinkRole === "unknown"
    && section.listenerState === "unknown";
  const state = resolveCardState({
    loading,
    failed,
    sectionStatus: section?.status ?? null,
    allUnknown,
  });

  const countText = (value: number | null) => (value === null ? unknown : String(value));
  const tunnelsKnown = section !== null
    && section.connectedCount !== null
    && section.reconnectingCount !== null
    && section.failedCount !== null;

  return (
    <EngineCardShell
      title={t("engineV2.helpersTitle")}
      description={t("engineV2.helpersDesc")}
      state={state}
      icon={<IconMonitor aria-hidden />}
      onRetry={onRetry}
      t={t}
      footer={
        <Button size="sm" variant="outline" onClick={() => navigate("remote")}>
          {t("engineV2.helpersOpenRemote")}
        </Button>
      }
    >
      {section && (
        <dl className="m-0 flex flex-col">
          <MetricRow
            label={t("engineV2.helpersOcxChildCount")}
            value={countText(section.ocxChildCount)}
            mono={section.ocxChildCount !== null}
          />
          <MetricRow
            label={t("engineV2.helpersAcpCount")}
            value={countText(section.acpCount)}
            mono={section.acpCount !== null}
          />
          <MetricRow
            label={t("engineV2.helpersOwnedTotal")}
            value={countText(section.ownedTotal)}
            mono={section.ownedTotal !== null}
          />
          <MetricRow
            label={t("engineV2.helpersLinkRole")}
            value={section.remoteLinkRole !== "unknown" ? <code>{section.remoteLinkRole}</code> : unknown}
          />
          <MetricRow
            label={t("engineV2.helpersLinkListener")}
            value={section.listenerState !== "unknown" ? <code>{section.listenerState}</code> : unknown}
          />
          <MetricRow
            label={t("engineV2.helpersLinkTunnels")}
            value={
              tunnelsKnown
                ? <code>{`${section.connectedCount} / ${section.reconnectingCount} / ${section.failedCount}`}</code>
                : unknown
            }
            mono={tunnelsKnown}
          />
        </dl>
      )}
    </EngineCardShell>
  );
}
