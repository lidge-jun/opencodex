import { useCallback, useRef, useState } from "react";
import { useI18n } from "../i18n/translation-context";
import { EmptyState, Notice } from "../ui";
import { IconRefresh } from "../icons";
import StorageWorkspace, {
  type StorageReport,
} from "../components/storage-workspace/StorageWorkspace";
import UsageLedgerCompressionCard from "../components/storage-workspace/UsageLedgerCompressionCard";
import { readSessionListCache, writeSessionListCache } from "../session-list-cache";
import { useDataSurface } from "../data-surface";
import { DataSurfaceSkeleton, DataSurfaceStatus } from "../components/data-surface";
import { quietButton } from "../components/v2-logs/classes";
import { cn } from "@/lib/class-names";
import { StorageCleanupCard } from "../components/storage-page/StorageCleanupCard";
import type { TrashEntry } from "../components/storage-page/storage-cleanup-types";

export default function Storage({ apiBase }: { apiBase: string }) {
  const { t, locale } = useI18n();
  const storageCacheKey = `ocx.storage.report.v1:${apiBase}`;
  const cachedReport = readSessionListCache<StorageReport>(storageCacheKey);
  const [scanStatus, setScanStatus] = useState<string | null>(null);
  const [trashReloadToken, setTrashReloadToken] = useState(0);
  const manualRefreshRef = useRef(false);
  // Stamp trash awareness with apiBase so a base change invalidates without an effect.
  const [trashInfo, setTrashInfo] = useState({ apiBase, settled: false, hasEntries: false });
  const fetchStorage = useCallback(async (signal: AbortSignal): Promise<StorageReport> => {
    try {
      const res = await fetch(`${apiBase}/api/storage`, { signal });
      if (!res.ok) throw new Error(t("storage.error"));
      const report = await res.json() as StorageReport;
      writeSessionListCache(storageCacheKey, report);
      if (manualRefreshRef.current) {
        manualRefreshRef.current = false;
        setScanStatus(t("storage.rescanned"));
      }
      return report;
    } catch (error) {
      if (manualRefreshRef.current) {
        manualRefreshRef.current = false;
        setScanStatus(t("storage.error"));
      }
      if (signal.aborted) throw error;
      throw new Error(t("storage.error"), { cause: error });
    }
  }, [apiBase, storageCacheKey, t]);
  const reportResource = useDataSurface<StorageReport>(
    `storage-report:${apiBase}`,
    [apiBase],
    fetchStorage,
    { isEmpty: report => report.total.fileCount === 0 && report.error === undefined },
  );
  const reportState = reportResource.state;
  const data = reportState.data ?? cachedReport;
  const loading = reportState.refreshing || (reportState.showSkeleton && !data);
  const refreshReport = reportResource.refresh;

  const refreshAll = useCallback(() => {
    setScanStatus(null);
    manualRefreshRef.current = true;
    refreshReport();
    setTrashReloadToken(n => n + 1);
  }, [refreshReport]);

  const onTrashEntriesChange = useCallback((entries: TrashEntry[]) => {
    setTrashInfo({ apiBase, settled: true, hasEntries: entries.length > 0 });
  }, [apiBase]);

  const trashSettled = trashInfo.apiBase === apiBase && trashInfo.settled;
  const trashHasEntries = trashInfo.apiBase === apiBase && trashInfo.hasEntries;
  const reportFailed = data?.error !== undefined;
  const empty = !loading && !reportState.showError && !reportFailed && data!.total.fileCount === 0 && trashSettled && !trashHasEntries;
  const archivedCount = data?.buckets.find(b => b.key === "archived_sessions")?.fileCount ?? 0;
  const showBody = Boolean(data) && !reportFailed;
  // While storage is empty, keep the trash panel mounted until it reports so we
  // do not flash the empty state over a non-empty quarantine.
  const showTrashWhileSettling = showBody && (data!.total.fileCount > 0 || !trashSettled || trashHasEntries);

  return (
    <div className="storage-v2 flex min-w-0 flex-col gap-4 font-sans text-fg">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 basis-60 flex-col gap-1">
          <h2 id="storage-page-title" className="m-0 text-title font-semibold tracking-[-0.025em]">{t("storage.title")}</h2>
          <p className="m-0 text-[13px] leading-5 text-fg-muted">{t("storage.subtitle")}</p>
        </div>
        <div className="storage-page-head-actions ml-auto flex shrink-0 items-center gap-2">
          <span className="storage-page-head-feedback text-[13px] text-fg-muted" role="status" aria-live="polite">
            {scanStatus ?? ""}
          </span>
          <button type="button" className={cn(quietButton, "disabled:cursor-default disabled:opacity-50")} disabled={loading} onClick={() => void refreshAll()}>
            <span className={cn("inline-flex", loading && "animate-spin")}><IconRefresh aria-hidden /></span>
            {t("storage.refresh")}
          </button>
        </div>
      </div>
      {data && data.error === undefined && (
        <p className="storage-page-meta m-0 -mt-2">
          <code className="mono storage-page-meta__home" title={data.codexHome}>{data.codexHome}</code>
          <span className="storage-page-meta__sep" aria-hidden="true">·</span>
          <span>
            {t("storage.snapshot.lastScan")}:{" "}
            {new Date(data.generatedAt).toLocaleString(locale)}
          </span>
        </p>
      )}

      {reportState.showSkeleton && !data ? (
        <DataSurfaceSkeleton label={t("storage.loading")} rows={5} />
      ) : reportState.kind === "failed-cold" && !data ? (
        <>
          <Notice tone="err" role="alert">
            {reportState.error instanceof Error ? reportState.error.message : t("storage.error")}
          </Notice>
          <button type="button" className="btn btn-ghost btn-sm" style={{ alignSelf: "flex-start" }} onClick={() => refreshReport()}>{t("common.retry")}</button>
        </>
      ) : reportFailed ? (
        <Notice tone="err" role="alert">{t("storage.error")}</Notice>
      ) : (
        <>
          {reportState.showError && <Notice tone="err" role="alert">{t("storage.error")}</Notice>}
          {empty ? <EmptyState title={t("storage.empty")} /> : data && data.total.fileCount > 0 && <StorageWorkspace report={data} locale={locale} apiBase={apiBase} />}
        </>
      )}

      {data && data.error === undefined && reportState.refreshing && !reportState.showSkeleton && (
        <DataSurfaceStatus live={!reportState.showError}>{t("storage.loading")}</DataSurfaceStatus>
      )}

      <UsageLedgerCompressionCard
        apiBase={apiBase}
        locale={locale}
        t={t}
        reloadToken={trashReloadToken}
      />

      {showBody && (
        <StorageCleanupCard
          apiBase={apiBase}
          locale={locale}
          t={t}
          archivedCount={archivedCount}
          showQuarantine={showTrashWhileSettling}
          trashReloadToken={trashReloadToken}
          onDone={() => void refreshAll()}
          onTrashEntriesChange={onTrashEntriesChange}
        />
      )}
    </div>
  );
}
