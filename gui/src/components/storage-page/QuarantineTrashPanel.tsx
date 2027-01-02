import { useCallback, useEffect, useRef, useState } from "react";
import type { Locale, TFn } from "../../i18n/translation-context";
import { formatBytes } from "../../format-bytes";
import { formatTimestamp } from "../../intl-formatters";
import { useDataSurface } from "../../data-surface";
import { DataSurfaceSkeleton, DataSurfaceStatus } from "../data-surface";
import {
  localizedCleanupCatch,
  type RestoreResult,
  type TrashEntry,
  type TrashList,
} from "./storage-cleanup-types";

export function QuarantineTrashPanel({
  apiBase,
  locale,
  t,
  onDone,
  reloadToken,
  onEntriesChange,
}: {
  apiBase: string;
  locale: Locale;
  t: TFn;
  onDone: () => void;
  reloadToken: number;
  onEntriesChange?: (entries: TrashEntry[]) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [confirmEntry, setConfirmEntry] = useState<TrashEntry | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const busyRef = useRef(false);

  useEffect(() => {
    busyRef.current = busy;
  }, [busy]);

  const closeConfirm = useCallback(() => setConfirmEntry(null), []);

  useEffect(() => {
    if (!confirmEntry) return;
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    cancelRef.current?.focus();
    const onKey = (e: WindowEventMap["keydown"]) => {
      if (e.key === "Escape" && !busyRef.current) closeConfirm();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      previousFocusRef.current?.focus();
    };
  }, [confirmEntry, closeConfirm]);

  const loadTrash = useCallback(async (signal: AbortSignal): Promise<TrashEntry[]> => {
    const res = await fetch(`${apiBase}/api/storage/trash`, { signal });
    if (!res.ok) throw new Error(t("storage.trash.listFailed"));
    const json = await res.json() as TrashList;
    const next = Array.isArray(json.entries) ? json.entries : [];
    onEntriesChange?.(next);
    return next;
  }, [apiBase, onEntriesChange, t]);
  const trashResource = useDataSurface<TrashEntry[]>(
    `storage-trash:${apiBase}`,
    [apiBase, reloadToken],
    loadTrash,
    { isEmpty: entries => entries.length === 0 },
  );
  const trashState = trashResource.state;
  const entries = trashState.data ?? [];

  const mapRestoreError = (code: string | undefined, fallback?: string) => {
    switch (code) {
      case "codex_busy": return t("storage.trash.err.codex_busy");
      case "invalid_trash": return t("storage.trash.err.invalid_trash");
      case "missing_trash": return t("storage.trash.err.missing_trash");
      case "dest_exists": return t("storage.trash.err.dest_exists");
      case "fs_failed": return t("storage.trash.err.fs_failed");
      case "db_reconcile_failed": return t("storage.trash.err.db_reconcile_failed");
      case "storage_mutation_busy": return t("storage.trash.err.storage_mutation_busy");
      case "restore_failed": return t("storage.trash.err.restore_failed");
      case "restore_worker_timeout": return t("storage.trash.err.restore_worker_timeout");
      case "restore_worker_aborted": return t("storage.trash.err.restore_worker_aborted");
      case "restore_worker_failed":
        return fallback ?? t("storage.trash.err.restore_worker_failed");
      default: return fallback ?? t("storage.trash.restoreFailed");
    }
  };

  const runRestore = async () => {
    if (!confirmEntry) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`${apiBase}/api/storage/trash/restore`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: confirmEntry.id }),
      });
      if (!res.ok) {
        const json = await res.json().catch(() => ({})) as RestoreResult;
        throw new Error(mapRestoreError(json.error, json.message));
      }
      const json = await res.json() as RestoreResult;
      if (!json.ok) {
        throw new Error(mapRestoreError(json.error, json.message));
      }
      closeConfirm();
      setStatus(t("storage.trash.done", {
        count: String(json.count),
        size: formatBytes(json.bytes, locale),
      }));
      onDone();
    } catch (e) {
      setError(localizedCleanupCatch(e, t("storage.trash.restoreFailed")));
    } finally {
      setBusy(false);
    }
  };

  const modeLabel = (mode: TrashEntry["mode"]) => {
    if (mode === "permanent") return t("storage.trash.mode.permanent");
    if (mode === "quarantine") return t("storage.trash.mode.quarantine");
    return "—";
  };

  return (
    <section className="storage-cleanup-pane storage-quarantine-pane">
      <p className="muted storage-manual-panel__help">{t("storage.trash.help")}</p>

      {status && <p className="muted storage-manual-panel__status">{status}</p>}
      {error && !confirmEntry && <p className="storage-manual-panel__status" style={{ color: "var(--red)" }} role="alert">{error}</p>}
      {trashState.showError && !confirmEntry && (
        <p className="storage-manual-panel__status" style={{ color: "var(--red)" }} role="alert">
          {trashState.error instanceof Error ? trashState.error.message : t("storage.trash.listFailed")}
        </p>
      )}
      {trashState.refreshing && !trashState.showSkeleton && (
        <DataSurfaceStatus live={!trashState.showError}>{t("storage.trash.loading")}</DataSurfaceStatus>
      )}

      {trashState.showSkeleton ? (
        <DataSurfaceSkeleton label={t("storage.trash.loading")} rows={2} />
      ) : entries.length === 0 ? (
        <p className="muted storage-manual-panel__status">{t("storage.trash.empty")}</p>
      ) : (
        <div className="tbl-wrap storage-manual-panel__table">
          <table className="tbl">
            <thead>
              <tr>
                <th>{t("storage.trash.col.when")}</th>
                <th className="num">{t("storage.trash.col.files")}</th>
                <th className="num">{t("storage.trash.col.size")}</th>
                <th>{t("storage.trash.col.mode")}</th>
                <th>{t("storage.trash.col.id")}</th>
                <th aria-label={t("api.colActions")} />
              </tr>
            </thead>
            <tbody>
              {entries.map(entry => (
                <tr key={entry.id}>
                  <td className="muted">{formatTimestamp(entry.quarantinedAt ?? Number(entry.epoch.split("-")[0]), locale)}</td>
                  <td className="num">{entry.fileCount}</td>
                  <td className="num mono">{formatBytes(entry.bytes, locale)}</td>
                  <td className="muted">{modeLabel(entry.mode)}</td>
                  <td className="mono" style={{ fontSize: "var(--text-caption)" }}>{entry.id}</td>
                  <td>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy}
                      onClick={() => {
                        setError(null);
                        setConfirmEntry(entry);
                      }}
                    >
                      {t("storage.trash.restore")}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {confirmEntry && (
        <div
          className="modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="storage-trash-confirm-title"
        >
          <button
            type="button"
            className="modal-backdrop-dismiss"
            aria-label={t("common.close")}
            tabIndex={-1}
            disabled={busy}
            onClick={() => { if (!busy) closeConfirm(); }}
          />
          <div className="modal-card">
            <h3 id="storage-trash-confirm-title">{t("storage.trash.confirmTitle")}</h3>
            <p>
              {t("storage.trash.confirmBody", {
                count: String(confirmEntry.fileCount),
                size: formatBytes(confirmEntry.bytes, locale),
                id: confirmEntry.id,
              })}
            </p>
            {error && <p style={{ marginTop: 12, color: "var(--red)" }}>{error}</p>}
            <div className="dialog-actions" style={{ marginTop: 16 }}>
              <button
                ref={cancelRef}
                type="button"
                className="btn btn-ghost"
                disabled={busy}
                onClick={() => closeConfirm()}
              >
                {t("storage.trash.cancel")}
              </button>
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => void runRestore()}
              >
                {t("storage.trash.confirmRestore")}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
