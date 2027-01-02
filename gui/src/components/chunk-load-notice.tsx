import { catalogValue, type TKey } from "../i18n/loader";
import { getActiveLocale } from "../i18n/translation-context";
import type { ChunkFailureReason } from "../lib/chunk-recovery";
import { refreshDashboard } from "../runtime-compatibility";

const HELP_URL = "https://opencodex.me/troubleshooting/update-failed/";
const RECOVERY_URL = "/recovery";
const REASON_COPY: Record<ChunkFailureReason, TKey> = {
  "unsaved-input": "runtimeCompat.chunkUnsaved",
  "already-refreshed": "runtimeCompat.chunkAlreadyRefreshed",
  "server-unknown": "runtimeCompat.chunkServerUnknown",
  "no-storage": "runtimeCompat.chunkRefresh",
};

const text = (key: TKey) => catalogValue(getActiveLocale(), key);

function isTraySurface(): boolean {
  return typeof window !== "undefined" && window.location.hash.split("?")[0] === "#/tray";
}

export function ChunkLoadNotice({ pageName, reason, onRetry }: { pageName: string; reason: ChunkFailureReason; onRetry: () => void }) {
  const newTab = isTraySurface();
  return (
    <section className="card chunk-load-notice" role="alert" data-draft-neutral>
      <h2>{pageName}: {text("runtimeCompat.chunkTitle")}</h2>
      <p className="muted">{text(REASON_COPY[reason])}</p>
      <div className="chunk-load-notice-actions">
        <button type="button" className="btn btn-primary" onClick={() => refreshDashboard()}>{text("runtimeCompat.refresh")}</button>
        <button type="button" className="btn btn-ghost" onClick={onRetry}>{text("runtimeCompat.tryAgain")}</button>
        <a href={HELP_URL} target="_blank" rel="noreferrer">{text("runtimeCompat.help")}</a>
        <a href={RECOVERY_URL} target={newTab ? "_blank" : undefined} rel={newTab ? "noreferrer" : undefined}>{text("runtimeCompat.openRecovery")}</a>
      </div>
    </section>
  );
}
