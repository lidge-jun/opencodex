import { catalogValue, type TKey } from "../i18n/loader";
import { getActiveLocale } from "../i18n/shared";
import type { ChunkFailureReason } from "../lib/chunk-recovery";
import { refreshDashboard } from "../runtime-compatibility";

const HELP_URL = "https://opencodex.me/troubleshooting/update-failed/";
const REASON_COPY: Record<ChunkFailureReason, TKey> = {
  "unsaved-input": "runtimeCompat.chunkUnsaved",
  "already-refreshed": "runtimeCompat.chunkAlreadyRefreshed",
  "server-unknown": "runtimeCompat.chunkServerUnknown",
  "no-storage": "runtimeCompat.chunkRefresh",
};

const text = (key: TKey) => catalogValue(getActiveLocale(), key);

/**
 * Shown where a page would be when its files could not be loaded. The boot screen renders it before
 * the language provider exists, so it reads the catalog directly.
 */
export function ChunkLoadNotice({ pageName, reason, onRetry }: { pageName: string; reason: ChunkFailureReason; onRetry: () => void }) {
  return (
    <section className="card chunk-load-notice" role="alert" data-draft-neutral>
      <h2>{pageName}: {text("runtimeCompat.chunkTitle")}</h2>
      <p className="muted">{text(REASON_COPY[reason])}</p>
      <div className="chunk-load-notice-actions">
        <button type="button" className="btn btn-primary" onClick={() => refreshDashboard()}>{text("runtimeCompat.refresh")}</button>
        <button type="button" className="btn btn-ghost" onClick={onRetry}>{text("runtimeCompat.tryAgain")}</button>
        <a href={HELP_URL} target="_blank" rel="noreferrer">{text("runtimeCompat.help")}</a>
      </div>
    </section>
  );
}
