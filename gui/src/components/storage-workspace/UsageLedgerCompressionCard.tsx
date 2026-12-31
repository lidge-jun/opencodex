import { useEffect, useState } from "react";
import { formatBytes } from "../../format-bytes";
import type { Locale, TFn } from "../../i18n/translation-context";
import { Notice } from "../../ui";

interface UsageLedgerStatusDto {
  compression: boolean;
  historyBytes: number;
  storedBytes: number;
  compressedParts: number;
  waitingFiles: number;
  waitingRowBytes: number;
  strandedRows?: string;
  problem?: { since: string; reason: string };
}

function isUsageLedgerStatusDto(value: unknown): value is UsageLedgerStatusDto {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (
    typeof record.compression !== "boolean"
    || typeof record.historyBytes !== "number"
    || typeof record.storedBytes !== "number"
    || typeof record.compressedParts !== "number"
    || typeof record.waitingFiles !== "number"
    || typeof record.waitingRowBytes !== "number"
  ) {
    return false;
  }
  if (record.strandedRows !== undefined && typeof record.strandedRows !== "string") return false;
  if (record.problem !== undefined) {
    if (!record.problem || typeof record.problem !== "object") return false;
    const problem = record.problem as Record<string, unknown>;
    if (typeof problem.since !== "string" || typeof problem.reason !== "string") return false;
  }
  return true;
}

function formatSince(since: string, locale: Locale): string {
  const parsed = Date.parse(since);
  if (!Number.isFinite(parsed)) return since;
  return new Date(parsed).toLocaleString(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

type LoadState =
  | { kind: "loading" }
  | { kind: "unsupported" }
  | { kind: "error" }
  | { kind: "ready"; status: UsageLedgerStatusDto };

export default function UsageLedgerCompressionCard({
  apiBase,
  locale,
  t,
  reloadToken,
}: {
  apiBase: string;
  locale: Locale;
  t: TFn;
  reloadToken: number;
}) {
  const [state, setState] = useState<LoadState>({ kind: "loading" });

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void (async () => {
      try {
        const res = await fetch(`${apiBase}/api/storage/ledger`, { signal });
        if (signal.aborted) return;
        if (res.status === 404) {
          setState({ kind: "unsupported" });
          return;
        }
        if (!res.ok) {
          setState({ kind: "error" });
          return;
        }
        const payload = await res.json();
        if (signal.aborted) return;
        if (!isUsageLedgerStatusDto(payload)) {
          setState({ kind: "error" });
          return;
        }
        setState({ kind: "ready", status: payload });
      } catch (error) {
        if (signal.aborted || (error instanceof DOMException && error.name === "AbortError")) return;
        setState({ kind: "error" });
      }
    })();
    return () => controller.abort();
  }, [apiBase, reloadToken]);

  if (state.kind === "loading" || state.kind === "unsupported") return null;

  if (state.kind === "error") {
    return (
      <section className="panel storage-ledger-card" aria-labelledby="storage-ledger-card-title" data-testid="storage-usage-ledger-card">
        <h3 id="storage-ledger-card-title" className="panel-title">{t("storage.ledger.title")}</h3>
        <Notice tone="err" role="alert">{t("storage.ledger.loadFailed")}</Notice>
      </section>
    );
  }

  const { status } = state;
  const savedBytes = Math.max(0, status.historyBytes - status.storedBytes);
  const historyText = savedBytes > 0
    ? t("storage.ledger.sizeSaved", {
      history: formatBytes(status.historyBytes, locale),
      stored: formatBytes(status.storedBytes, locale),
      saved: formatBytes(savedBytes, locale),
    })
    : t("storage.ledger.size", {
      history: formatBytes(status.historyBytes, locale),
      stored: formatBytes(status.storedBytes, locale),
    });

  const compressionText = status.problem
    ? t(status.compression ? "storage.ledger.stateStuckOn" : "storage.ledger.stateStuckOff", {
      since: formatSince(status.problem.since, locale),
    })
    : status.compression
      ? t("storage.ledger.stateOn")
      : t("storage.ledger.stateOff");

  return (
    <section
      className="panel storage-ledger-card"
      aria-labelledby="storage-ledger-card-title"
      data-testid="storage-usage-ledger-card"
    >
      <h3 id="storage-ledger-card-title" className="panel-title">{t("storage.ledger.title")}</h3>
      <dl className="stw-kv storage-ledger-card__kv">
        <div className="stw-kv-row">
          <dt>{t("storage.ledger.history")}</dt>
          <dd className="stw-kv-mono">{historyText}</dd>
        </div>
        <div className="stw-kv-row">
          <dt>{t("storage.ledger.compression")}</dt>
          <dd>
            <span className={status.problem ? "storage-ledger-state--warn" : undefined}>
              {compressionText}
            </span>
            {!status.compression && !status.problem && (
              <span className="muted storage-ledger-hint">
                {" "}
                {t("storage.ledger.enableHint")}{" "}
                <code>ocx config set usageLedgerCompression true</code>
              </span>
            )}
          </dd>
        </div>
        {status.compressedParts > 0 && (
          <div className="stw-kv-row">
            <dt>{t("storage.ledger.compressedParts")}</dt>
            <dd className="stw-kv-mono">{status.compressedParts.toLocaleString(locale)}</dd>
          </div>
        )}
        {status.waitingFiles > 0 && (
          <div className="stw-kv-row">
            <dt>{t("storage.ledger.waitingFiles")}</dt>
            <dd>{t("storage.ledger.waitingFilesDetail", { count: status.waitingFiles.toLocaleString(locale) })}</dd>
          </div>
        )}
      </dl>

      {status.problem && (
        <div className="storage-ledger-notice storage-ledger-notice--warn" role="alert" data-testid="storage-ledger-problem">
          <p className="storage-ledger-notice__line">
            {t("storage.ledger.problemReason", { reason: status.problem.reason })}
          </p>
          <p className="storage-ledger-notice__line muted">
            {t("storage.ledger.problemRetry")}
          </p>
        </div>
      )}

      {status.waitingRowBytes > 0 && !status.strandedRows && (
        <div className="storage-ledger-notice storage-ledger-notice--warn" role="status" data-testid="storage-ledger-waiting-rows">
          <p className="storage-ledger-notice__line">
            {t("storage.ledger.waitingRows", { size: formatBytes(status.waitingRowBytes, locale) })}{" "}
            <code>ocx storage ledger restore --yes</code>
          </p>
        </div>
      )}

      {status.strandedRows && (
        <div className="storage-ledger-notice storage-ledger-notice--error" role="alert" data-testid="storage-ledger-stranded-rows">
          <p className="storage-ledger-notice__line">
            {status.waitingRowBytes > 0
              ? t("storage.ledger.strandedRowsWithBytes", { size: formatBytes(status.waitingRowBytes, locale) })
              : t("storage.ledger.strandedRows")}
          </p>
          <p className="storage-ledger-notice__detail">
            <code>{status.strandedRows}</code>
          </p>
        </div>
      )}
    </section>
  );
}
