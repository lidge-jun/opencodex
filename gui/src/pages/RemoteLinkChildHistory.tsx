import { useEffect, useRef, useState, type ReactElement } from "react";
import { Button } from "@/components/ui-v2/button";
import { useT } from "../i18n/translation-context";
import { Banner } from "../components/v2-startup/primitives";
import { getChildJob, settleOrAbort, type ChildJobView } from "../remote-link-child-ops-api";
import { LinkApiError, type LinkRowWire } from "../remote-link-api";

export function RemoteLinkChildHistory({ apiBase, rows }: { apiBase: string; rows: readonly LinkRowWire[] }): ReactElement | null {
  const t = useT();
  const historyRows = rows.filter(row => row.child?.lastOperation);
  if (historyRows.length === 0) return null;
  return <section className="remote-link-panel flex min-w-0 flex-col gap-2 rounded-[12px] bg-surface p-4 ring-1 ring-line" aria-labelledby="remote-link-child-history-title">
    <div><h3 id="remote-link-child-history-title" className="m-0 text-[15px] font-semibold">{t("remoteLinkParity.historyTitle")}</h3><p className="m-0 mt-1 text-[13px] leading-5 text-fg-muted">{t("remoteLinkParity.historyHint")}</p></div>
    <div className="flex min-w-0 flex-col gap-2">{historyRows.map(row => <ChildHistoryRow key={row.id} apiBase={apiBase} row={row} />)}</div>
  </section>;
}

function ChildHistoryRow({ apiBase, row }: { apiBase: string; row: LinkRowWire }): ReactElement {
  const t = useT();
  const [job, setJob] = useState<ChildJobView | null>(null);
  const [loadingJobId, setLoadingJobId] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [errorJobId, setErrorJobId] = useState<string | null>(null);
  const [expiredJobId, setExpiredJobId] = useState<string | null>(null);
  const last = row.child!.lastOperation!;
  const requestSequence = useRef(0);
  const currentJobId = useRef(last.jobId);
  const jobRequest = useRef<AbortController | null>(null);
  useEffect(() => {
    currentJobId.current = last.jobId;
    requestSequence.current += 1;
    jobRequest.current?.abort();
    jobRequest.current = null;
  }, [last.jobId]);
  const load = async () => {
    const sequence = ++requestSequence.current;
    const jobId = last.jobId;
    jobRequest.current?.abort();
    const controller = new AbortController();
    jobRequest.current = controller;
    const deadline = window.setTimeout(() => controller.abort(), 15_000);
    setLoadingJobId(jobId); setError(false); setErrorJobId(null); setExpiredJobId(null);
    try {
      const next = await settleOrAbort(getChildJob(apiBase, jobId, controller.signal), controller.signal);
      if (sequence !== requestSequence.current || currentJobId.current !== jobId) return;
      setJob(next);
    } catch (caught) {
      if (sequence === requestSequence.current && currentJobId.current === jobId) { if (caught instanceof LinkApiError && caught.code === "job_not_found") setExpiredJobId(jobId); else { setError(true); setErrorJobId(jobId); } }
    } finally {
      window.clearTimeout(deadline);
      if (jobRequest.current === controller) jobRequest.current = null;
      if (sequence === requestSequence.current) setLoadingJobId(current => current === jobId ? null : current);
    }
  };
  const loading = loadingJobId === last.jobId;
  const activeError = error && errorJobId === last.jobId;
  const expired = expiredJobId === last.jobId;
  const activeJob = job?.jobId === last.jobId ? job : null;
  return <div className="flex min-w-0 flex-col gap-2 rounded-[9px] bg-bg p-3 ring-1 ring-line"><div className="flex min-w-0 flex-wrap items-center gap-2 text-[12px]"><strong>{row.alias}</strong><code className="font-mono">{last.op}</code><span className="text-fg-muted">{last.state}</span>{last.fromVersion && last.toVersion && <code className="font-mono">{last.fromVersion} → {last.toVersion}</code>}{last.finishedAt && <time className="text-fg-subtle" dateTime={last.finishedAt}>{last.finishedAt}</time>}<Button variant="ghost" size="sm" className="ml-auto" onClick={() => void load()} disabled={loading || expired}>{loading ? t("remoteLinkParity.historyLoading") : t("remoteLinkParity.historyOpen")}</Button></div>{last.reason && <code className="break-words text-[12px] text-fg-muted">{last.reason}</code>}{activeError && <Banner tone="err" action={<Button variant="ghost" size="sm" onClick={() => void load()}>{t("common.retry")}</Button>}>{t("remoteLinkParity.historyError")}</Banner>}{expired && <Banner tone="warn">{t("remoteLinkParity.historyExpired")}</Banner>}{activeJob && <ul className="m-0 flex list-none flex-col gap-1 border-t border-line pt-2 text-[12px]">{activeJob.items.map(item => <li key={item.linkId || item.alias} className="flex min-w-0 flex-wrap gap-x-2"><span className="font-semibold">{item.alias}</span><code className="font-mono">{item.state}</code>{item.reason && <code className="break-words text-fg-muted">{item.reason}</code>}{item.hint && <code className="break-words text-fg-muted">{item.hint}</code>}{item.fromVersion && item.toVersion && <code className="font-mono">{item.fromVersion} → {item.toVersion}</code>}{item.sync && <code className="font-mono">sync:{item.sync.state}{item.sync.reason ? ` (${item.sync.reason})` : ""}</code>}{item.restart && <code className="font-mono">restart:{item.restart.outcome}</code>}{item.desktop && <code className="break-all font-mono">desktop:{item.desktop.outcome}{item.desktop.runtimeVersion ? ` ${item.desktop.runtimeVersion}` : ""}{item.desktop.artifactSha256 ? ` ${item.desktop.artifactSha256}` : ""}</code>}</li>)}</ul>}</div>;
}
