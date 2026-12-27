import { useState, type ReactElement } from "react";
import { Button } from "@/components/ui-v2/button";
import { useT } from "../i18n/shared";
import { Banner } from "../components/v2-startup/primitives";
import { getChildJob, type ChildJobView } from "../remote-link-child-ops-api";
import type { LinkRowWire } from "../remote-link-api";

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
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const last = row.child!.lastOperation!;
  const load = async () => {
    setLoading(true); setError(false);
    try { setJob(await getChildJob(apiBase, last.jobId)); } catch { setError(true); }
    finally { setLoading(false); }
  };
  return <div className="flex min-w-0 flex-col gap-2 rounded-[9px] bg-bg p-3 ring-1 ring-line"><div className="flex min-w-0 flex-wrap items-center gap-2 text-[12px]"><strong>{row.alias}</strong><code className="font-mono">{last.op}</code><span className="text-fg-muted">{last.state}</span>{last.finishedAt && <time className="text-fg-subtle" dateTime={last.finishedAt}>{last.finishedAt}</time>}<Button variant="ghost" size="sm" className="ml-auto" onClick={() => void load()} disabled={loading}>{loading ? t("remoteLinkParity.historyLoading") : t("remoteLinkParity.historyOpen")}</Button></div>{last.reason && <code className="break-words text-[12px] text-fg-muted">{last.reason}</code>}{error && <Banner tone="err" action={<Button variant="ghost" size="sm" onClick={() => void load()}>{t("common.retry")}</Button>}>{t("remoteLinkParity.historyError")}</Banner>}{job && <ul className="m-0 flex list-none flex-col gap-1 border-t border-line pt-2 text-[12px]">{job.items.map(item => <li key={item.linkId || item.alias} className="flex min-w-0 flex-wrap gap-x-2"><span className="font-semibold">{item.alias}</span><code className="font-mono">{item.state}</code>{item.reason && <code className="break-words text-fg-muted">{item.reason}</code>}{item.fromVersion && item.toVersion && <code className="font-mono">{item.fromVersion} → {item.toVersion}</code>}</li>)}</ul>}</div>;
}
