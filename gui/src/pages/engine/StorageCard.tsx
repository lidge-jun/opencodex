import { Button } from "@/components/ui-v2/button";
import { IconHardDrive } from "../../icons";
import type { TFn } from "../../i18n/translation-context";
import type { Page } from "../../app-routing";
import { EngineCardShell, MetricRow } from "./EngineCardShell";
import { resolveCardState, type StorageSectionView } from "./runtime-types";

interface StorageCardProps {
  section: StorageSectionView | null;
  loading: boolean;
  failed: boolean;
  onRetry: () => void;
  navigate: (page: Page) => void;
  t: TFn;
}

function readFormatVersion(formats: Record<string, number> | null, keys: readonly string[]): number | null {
  if (!formats) return null;
  for (const key of keys) {
    const value = formats[key];
    if (typeof value === "number") return value;
  }
  return null;
}

export function StorageCard({ section, loading, failed, onRetry, navigate, t }: StorageCardProps) {
  const unknown = t("engineV2.unknown");
  const allUnknown = section !== null
    && section.manifestStatus === "unknown"
    && section.stateManifestSchema === null
    && section.knownStoreCount === null
    && section.recordedStoreCount === null
    && section.formatVersions === null;
  const state = resolveCardState({
    loading,
    failed,
    sectionStatus: section?.status ?? null,
    allUnknown,
  });

  const ocxDbFormat = readFormatVersion(section?.formatVersions ?? null, ["ocx-db", "ocx.db"]);
  const usageIndexFormat = readFormatVersion(section?.formatVersions ?? null, ["usage-index", "usage-filter-index"]);
  const usageLedgerFormat = readFormatVersion(section?.formatVersions ?? null, ["usage-ledger"]);

  const formatLabel = (ver: number | null) =>
    ver === null ? unknown : <code>{t("engineV2.storageFormatVersion", { version: String(ver) })}</code>;

  const storesSummary = section && section.recordedStoreCount !== null && section.knownStoreCount !== null
    ? `${section.recordedStoreCount} / ${section.knownStoreCount}`
    : null;

  const writtenBy = section && (section.writtenByEngine || section.writtenByVersion)
    ? [section.writtenByEngine, section.writtenByVersion].filter(Boolean).join(" ")
    : null;

  return (
    <EngineCardShell
      title={t("engineV2.storageTitle")}
      description={t("engineV2.storageDesc")}
      state={state}
      icon={<IconHardDrive aria-hidden />}
      onRetry={onRetry}
      t={t}
      footer={
        <Button size="sm" variant="outline" onClick={() => navigate("storage")}>
          {t("engineV2.storageOpenStorage")}
        </Button>
      }
    >
      {section && (
        <dl className="m-0 flex flex-col">
          <MetricRow
            label={t("engineV2.storageManifestStatus")}
            value={section.manifestStatus !== "unknown" ? <code>{section.manifestStatus}</code> : unknown}
          />
          <MetricRow
            label={t("engineV2.storageSchema")}
            value={section.stateManifestSchema !== null ? <code>{String(section.stateManifestSchema)}</code> : unknown}
            mono={section.stateManifestSchema !== null}
          />
          <MetricRow
            label={t("engineV2.storageStores")}
            value={storesSummary ? <code>{storesSummary}</code> : unknown}
            mono={storesSummary !== null}
          />
          <MetricRow
            label={t("engineV2.storageWrittenBy")}
            value={writtenBy ? <code>{writtenBy}</code> : unknown}
          />
          <MetricRow label={t("engineV2.storageOcxDb")} value={formatLabel(ocxDbFormat)} mono={ocxDbFormat !== null} />
          <MetricRow label={t("engineV2.storageUsageIndex")} value={formatLabel(usageIndexFormat)} mono={usageIndexFormat !== null} />
          <MetricRow label={t("engineV2.storageUsageLedger")} value={formatLabel(usageLedgerFormat)} mono={usageLedgerFormat !== null} />
        </dl>
      )}
    </EngineCardShell>
  );
}
