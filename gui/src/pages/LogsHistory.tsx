import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { Button } from "@/components/ui-v2/button";
import { cn } from "@/lib/class-names";
import { useT } from "../i18n/translation-context";
import { EmptyState, Notice } from "../ui";
import { Select } from "../ui";
import {
  DEFAULT_REQUEST_HISTORY_FILTERS,
  fetchRequestHistory,
  fetchRequestHistoryEntry,
  fetchRouteDecisionExplanation,
  type RequestHistoryEntry,
  type RequestHistoryFilters,
  type RequestHistoryIndexView,
  type RequestHistoryPageView,
  type RouteDecisionExplanation,
  RequestHistoryApiError,
} from "../request-history-api";

function errorKey(error: unknown): "logsHistory.error.indexBusy" | "logsHistory.error.invalidQuery" | "logsHistory.error.notFound" | "logsHistory.error.generic" {
  if (!(error instanceof RequestHistoryApiError)) return "logsHistory.error.generic";
  if (error.code === "invalid_body") return "logsHistory.error.generic";
  if (error.code.startsWith("request_history_") || error.code === "request_history_index_closed") return "logsHistory.error.indexBusy";
  if (error.code.startsWith("invalid_")) return "logsHistory.error.invalidQuery";
  if (error.code === "not_found") return "logsHistory.error.notFound";
  return "logsHistory.error.generic";
}

function formatTime(value: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "medium" }).format(new Date(value));
}

function dateBound(value: string): string {
  if (!value) return "";
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? String(parsed) : "";
}

function displayValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "—";
}

function routeDecision(value: Record<string, unknown> | null): { kind: string | null; selected: string | null; candidates: Array<Record<string, unknown>> } {
  if (!value) return { kind: null, selected: null, candidates: [] };
  const selected = value.selected && typeof value.selected === "object" ? value.selected as Record<string, unknown> : null;
  const candidates = Array.isArray(value.candidates)
    ? value.candidates.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null && !Array.isArray(item))
    : [];
  return {
    kind: typeof value.routeKind === "string" ? value.routeKind : null,
    selected: selected && typeof selected.provider === "string" && typeof selected.model === "string"
      ? `${selected.provider} / ${selected.model}`
      : null,
    candidates,
  };
}

function HistoryFilters({ draft, onChange, onSubmit, onReset, busy }: {
  draft: RequestHistoryFilters;
  onChange: (next: RequestHistoryFilters) => void;
  onSubmit: () => void;
  onReset: () => void;
  busy: boolean;
}): ReactElement {
  const t = useT();
  const set = <K extends keyof RequestHistoryFilters>(key: K, value: RequestHistoryFilters[K]) => onChange({ ...draft, [key]: value });
  const textFields: ReadonlyArray<{ key: keyof RequestHistoryFilters; label: string }> = [
    { key: "provider", label: t("logsHistory.filter.provider") }, { key: "model", label: t("logsHistory.filter.model") }, { key: "requestedModel", label: t("logsHistory.filter.requestedModel") },
    { key: "conversationId", label: t("logsHistory.filter.conversationId") }, { key: "surface", label: t("logsHistory.filter.surface") }, { key: "inboundProtocol", label: t("logsHistory.filter.inboundProtocol") },
    { key: "apiKeyId", label: t("logsHistory.filter.apiKeyId") }, { key: "profileId", label: t("logsHistory.filter.profileId") },
  ];
  return (
    <form className="grid min-w-0 grid-cols-1 gap-3 rounded-[10px] bg-bg p-3 ring-1 ring-line sm:grid-cols-2 lg:grid-cols-4" onSubmit={event => { event.preventDefault(); onSubmit(); }}>
      {textFields.map(field => (
        <label className="flex min-w-0 flex-col gap-1 text-[12px] font-medium text-fg-muted" key={field.key}>
          {field.label}
          <input className="input min-w-0" value={String(draft[field.key])} onChange={event => set(field.key, event.target.value)} />
        </label>
      ))}
      <label className="flex min-w-0 flex-col gap-1 text-[12px] font-medium text-fg-muted">
        {t("logsHistory.filter.status")}
        <input className="input min-w-0" inputMode="numeric" pattern="[1-5][0-9]{2}" value={draft.status} onChange={event => set("status", event.target.value)} />
      </label>
      <label className="flex min-w-0 flex-col gap-1 text-[12px] font-medium text-fg-muted">
        {t("logsHistory.filter.classifierStage")}
        <Select fullWidth size="sm" value={draft.classifierStage} label={t("logsHistory.filter.classifierStage")} onChange={value => set("classifierStage", value as RequestHistoryFilters["classifierStage"])}
          options={[{ value: "unfiltered", label: t("logs.filter.classifier.traffic") }, { value: "all", label: t("logs.filter.classifier.all") }, { value: "stage1", label: t("logs.filter.classifier.stage1") }, { value: "stage2", label: t("logs.filter.classifier.stage2") }]} />
      </label>
      <label className="flex min-w-0 flex-col gap-1 text-[12px] font-medium text-fg-muted">
        {t("logsHistory.filter.fallback")}
        <Select fullWidth size="sm" value={draft.fallback} label={t("logsHistory.filter.fallback")} onChange={value => set("fallback", value as RequestHistoryFilters["fallback"])}
          options={[{ value: "all", label: t("logsHistory.filter.all") }, { value: "true", label: t("logsHistory.filter.fallbackTrue") }, { value: "false", label: t("logsHistory.filter.fallbackFalse") }]} />
      </label>
      <label className="flex min-w-0 flex-col gap-1 text-[12px] font-medium text-fg-muted">
        {t("logsHistory.filter.from")}
        <input className="input min-w-0" type="datetime-local" value={draft.from} onChange={event => set("from", event.target.value)} />
      </label>
      <label className="flex min-w-0 flex-col gap-1 text-[12px] font-medium text-fg-muted">
        {t("logsHistory.filter.to")}
        <input className="input min-w-0" type="datetime-local" value={draft.to} onChange={event => set("to", event.target.value)} />
      </label>
      <div className="col-span-full flex flex-wrap justify-end gap-2">
        <Button variant="ghost" type="button" onClick={onReset} disabled={busy}>{t("logsHistory.filter.reset")}</Button>
        <Button variant="primary" type="submit" disabled={busy}>{t("logsHistory.filter.apply")}</Button>
      </div>
    </form>
  );
}

function IndexSummary({ index }: { index: RequestHistoryIndexView }): ReactElement {
  const t = useT();
  const indexState = index.lastError === "created" ? t("logsHistory.index.created") : index.lastError ? t("logsHistory.index.rebuilt") : null;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-fg-muted" aria-live="polite">
      <span>{t("logsHistory.index.rows", { count: index.indexedRows })}</span>
      <span>{t("logsHistory.index.schema", { version: index.schemaVersion })}</span>
      <span>{t("logsHistory.index.source", { bytes: index.sourceSize })}</span>
      {indexState && <span>{indexState}</span>}
    </div>
  );
}

function Explanation({ explanation }: { explanation: RouteDecisionExplanation }): ReactElement {
  const t = useT();
  const route = routeDecision(explanation.routeDecision);
  const selected = explanation.routeDecision && typeof explanation.routeDecision.selected === "object" && explanation.routeDecision.selected !== null
    ? explanation.routeDecision.selected as Record<string, unknown> : null;
  const requirements = explanation.routeDecision && Array.isArray(explanation.routeDecision.requirements) ? explanation.routeDecision.requirements : [];
  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-[10px] bg-bg p-3 ring-1 ring-line" role="region" aria-label={t("logsHistory.explain.title")}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h4 className="m-0 text-[14px] font-semibold">{t("logsHistory.explain.title")}</h4>
        <code className="max-w-full break-all font-mono text-[12px] text-fg-muted">{explanation.requestId}</code>
      </div>
      <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[13px]">
        <dt className="text-fg-muted">{t("logsHistory.explain.routeKind")}</dt><dd className="m-0 font-mono">{route.kind ?? t("logsHistory.explain.none")}</dd>
        {typeof explanation.summary.profileId === "string" && <><dt className="text-fg-muted">{t("logsHistory.explain.profile")}</dt><dd className="m-0 font-mono">{explanation.summary.profileId}{typeof explanation.summary.revision === "string" && ` · ${explanation.summary.revision}`}</dd></>}
        <dt className="text-fg-muted">{t("logsHistory.explain.selected")}</dt><dd className="m-0 font-mono break-words">{route.selected ?? t("logsHistory.explain.none")}{typeof selected?.reason === "string" && <> · {t("logsHistory.explain.reason")}: {selected.reason}</>}{typeof selected?.tieBreak === "string" && <> · {selected.tieBreak}</>}</dd>
        <dt className="text-fg-muted">{t("logsHistory.explain.affinity")}</dt><dd className="m-0 font-mono">{explanation.affinity?.move ?? t("logsHistory.explain.none")}{explanation.affinity?.reason && <> · {t("logsHistory.explain.reason")}: {explanation.affinity.reason}</>}</dd>
        <dt className="text-fg-muted">{t("logsHistory.explain.finalTarget")}</dt><dd className="m-0 font-mono break-words">{displayValue(explanation.summary.finalProvider)} / {displayValue(explanation.summary.finalModel)}</dd>
        <dt className="text-fg-muted">{t("logsHistory.explain.outcome")}</dt><dd className="m-0 font-mono">{displayValue(explanation.outcome.status)}{typeof explanation.outcome.durationMs === "number" && <> · {explanation.outcome.durationMs}ms</>}{typeof explanation.outcome.errorCode === "string" && <> · {t("logsHistory.explain.errorCode")}: {explanation.outcome.errorCode}</>}</dd>
        {typeof explanation.outcome.terminalStatus === "string" && <><dt className="text-fg-muted">{t("logsHistory.explain.terminal")}</dt><dd className="m-0 font-mono">{explanation.outcome.terminalStatus}</dd></>}
        {typeof explanation.outcome.closeReason === "string" && <><dt className="text-fg-muted">{t("logsHistory.explain.closeReason")}</dt><dd className="m-0 font-mono">{explanation.outcome.closeReason}</dd></>}
      </dl>
      {requirements.length > 0 && <div className="flex min-w-0 flex-col gap-1"><span className="text-[12px] font-medium text-fg-muted">{t("logsHistory.explain.requirements")}</span><code className="max-w-full whitespace-pre-wrap break-words text-[11px]">{JSON.stringify(requirements, null, 2)}</code></div>}
      {explanation.routeDecision && explanation.routeDecision.truncated !== undefined && <span className="text-[12px] text-fg-muted">{t("logsHistory.explain.traceTruncated")}: {JSON.stringify(explanation.routeDecision.truncated)}</span>}
      {explanation.attemptSequence.length > 0 && <div className="flex min-w-0 flex-col gap-1"><span className="text-[12px] font-medium text-fg-muted">{t("logsHistory.explain.attempts", { count: explanation.attemptSequence.length })}</span><code className="max-w-full whitespace-pre-wrap break-words text-[11px]">{JSON.stringify(explanation.attemptSequence, null, 2)}</code></div>}
      {route.candidates.length > 0 && (
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-[12px] font-medium text-fg-muted">{t("logsHistory.explain.candidates")}</span>
          <ul className="m-0 flex min-w-0 flex-col gap-1 pl-4 text-[12px]">
            {route.candidates.map(candidate => {
              const evidence = Object.fromEntries(["capability", "health", "quota", "cost", "compatibility", "accountRef"].filter(key => candidate[key] !== undefined).map(key => [key, candidate[key]]));
              const candidateKey = [candidate.provider, candidate.model, candidate.accountRef, candidate.eligible, JSON.stringify(candidate.score), JSON.stringify(candidate.exclusions)].map(String).join("\u0001");
              return <li key={candidateKey} className="flex min-w-0 flex-col gap-1 break-words font-mono"><span>{displayValue(candidate.provider)} / {displayValue(candidate.model)}{candidate.eligible === false ? ` · ${t("logsHistory.explain.excluded")}` : ""}{candidate.score !== undefined && <> · {t("logsHistory.explain.score")}: {JSON.stringify(candidate.score)}</>}{Array.isArray(candidate.exclusions) && candidate.exclusions.length > 0 ? ` · ${candidate.exclusions.map(item => typeof item === "string" ? item : JSON.stringify(item)).join(", ")}` : ""}</span>{Object.keys(evidence).length > 0 && <><span className="text-fg-muted">{t("logsHistory.explain.evidence")}</span><code className="max-w-full whitespace-pre-wrap break-words text-[11px]">{JSON.stringify(evidence, null, 2)}</code></>}</li>;
            })}
          </ul>
        </div>
      )}
      {explanation.attemptSequence.length === 0 && <span className="text-[12px] text-fg-muted">{t("logsHistory.explain.attempts", { count: 0 })}</span>}
    </div>
  );
}

export default function LogsHistory({ apiBase, locale }: { apiBase: string; locale: string }): ReactElement {
  const t = useT();
  const [draft, setDraft] = useState(DEFAULT_REQUEST_HISTORY_FILTERS);
  const [applied, setApplied] = useState(DEFAULT_REQUEST_HISTORY_FILTERS);
  const [state, setState] = useState<{ kind: "idle" | "loading" | "ready" | "error"; error?: unknown; page?: RequestHistoryPageView }>({ kind: "idle" });
  const [entries, setEntries] = useState<RequestHistoryEntry[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<RequestHistoryEntry | null>(null);
  const [explanation, setExplanation] = useState<RouteDecisionExplanation | null>(null);
  const [detailError, setDetailError] = useState<unknown>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const detailSequence = useRef(0);
  const historySequence = useRef(0);
  const historyRequest = useRef<AbortController | null>(null);
  const detailRequest = useRef<AbortController | null>(null);

  const queryFilters = useMemo(() => ({ ...applied, from: dateBound(applied.from), to: dateBound(applied.to) }), [applied]);
  const load = useCallback(async (filters: RequestHistoryFilters, cursor: string | null, append: boolean) => {
    const sequence = ++historySequence.current;
    historyRequest.current?.abort();
    const controller = new AbortController();
    historyRequest.current = controller;
    const deadline = window.setTimeout(() => controller.abort(), 15_000);
    if (!append) {
      detailSequence.current += 1;
      setEntries([]);
      setNextCursor(null);
      setSelected(null);
      setDetail(null);
      setExplanation(null);
      setDetailError(null);
      setLoadingDetail(false);
    }
    setState(current => ({ kind: "loading", page: current.page }));
    try {
      const page = await fetchRequestHistory(apiBase, filters, cursor, controller.signal);
      if (sequence !== historySequence.current) return;
      setEntries(current => append ? [...current, ...page.entries] : page.entries);
      setNextCursor(page.nextCursor);
      setState({ kind: "ready", page });
    } catch (error) {
      if (sequence !== historySequence.current) return;
      setState(current => ({ kind: "error", error, page: current.page }));
    } finally {
      window.clearTimeout(deadline);
      if (historyRequest.current === controller) historyRequest.current = null;
    }
  }, [apiBase]);

  useEffect(() => { void Promise.resolve().then(() => load(queryFilters, null, false)); }, [load, queryFilters]);

  const selectEntry = async (entry: RequestHistoryEntry) => {
    const sequence = ++detailSequence.current;
    detailRequest.current?.abort();
    const controller = new AbortController();
    detailRequest.current = controller;
    const deadline = window.setTimeout(() => controller.abort(), 15_000);
    setSelected(entry.requestId);
    setDetail(null);
    setExplanation(null);
    setDetailError(null);
    setLoadingDetail(true);
    try {
      const [canonical, route] = await Promise.all([
        fetchRequestHistoryEntry(apiBase, entry.requestId, controller.signal),
        fetchRouteDecisionExplanation(apiBase, entry.requestId, controller.signal),
      ]);
      if (sequence !== detailSequence.current) return;
      setDetail(canonical);
      setExplanation(route);
    } catch (error) {
      if (sequence !== detailSequence.current) return;
      setDetailError(error);
    } finally {
      controller.abort();
      window.clearTimeout(deadline);
      if (detailRequest.current === controller) detailRequest.current = null;
      if (sequence === detailSequence.current) setLoadingDetail(false);
    }
  };

  useEffect(() => () => {
    historyRequest.current?.abort();
    detailRequest.current?.abort();
  }, []);

  const hasRows = entries.length > 0;
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-labelledby="logs-history-title">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 id="logs-history-title" className="m-0 text-[15px] font-semibold">{t("logsHistory.title")}</h3>
          <p className="m-0 mt-1 max-w-[72ch] text-[13px] leading-5 text-fg-muted">{t("logsHistory.subtitle")}</p>
        </div>
        {state.page?.index && <IndexSummary index={state.page.index} />}
      </div>
      <HistoryFilters draft={draft} onChange={setDraft} onSubmit={() => { detailRequest.current?.abort(); detailSequence.current += 1; setSelected(null); setApplied({ ...draft }); }} onReset={() => { detailRequest.current?.abort(); detailSequence.current += 1; setDraft(DEFAULT_REQUEST_HISTORY_FILTERS); setSelected(null); setApplied(DEFAULT_REQUEST_HISTORY_FILTERS); }} busy={state.kind === "loading"} />
      {state.kind === "error" && <Notice tone="err">{t(errorKey(state.error))} <Button variant="ghost" size="sm" onClick={() => void load(queryFilters, null, false)}>{t("common.retry")}</Button></Notice>}
      {state.kind === "loading" && !hasRows && <div className="rounded-[10px] bg-bg px-4 py-6 text-center text-[13px] text-fg-muted" role="status">{t("logsHistory.loading")}</div>}
      {state.kind !== "loading" && !hasRows && state.kind !== "error" && <EmptyState title={t("logsHistory.empty")} />}
      {hasRows && (
        <div className="min-w-0 overflow-x-auto rounded-[10px] bg-bg ring-1 ring-line">
          <table className="w-full min-w-0 border-collapse text-left text-[13px]">
            <thead className="text-[12px] text-fg-muted"><tr>
              <th scope="col" className="px-3 py-2 font-medium">{t("logsHistory.col.time")}</th>
              <th scope="col" className="px-3 py-2 font-medium">{t("logsHistory.col.request")}</th>
              <th scope="col" className="hidden px-3 py-2 font-medium sm:table-cell">{t("logsHistory.col.model")}</th>
              <th scope="col" className="hidden px-3 py-2 font-medium sm:table-cell">{t("logsHistory.col.provider")}</th>
              <th scope="col" className="hidden px-3 py-2 text-right font-medium sm:table-cell">{t("logsHistory.col.status")}</th>
              <th scope="col" className="hidden px-3 py-2 text-right font-medium sm:table-cell">{t("logsHistory.col.duration")}</th>
            </tr></thead>
            <tbody className="divide-y divide-line">
              {entries.map(entry => {
                const open = selected === entry.requestId;
                return <Fragment key={entry.requestId}>
                  <tr key={entry.requestId} className={cn("align-top", open && "bg-surface-2")}>
                    <td className="whitespace-nowrap px-3 py-2 text-[12px] tabular-nums">{formatTime(entry.timestamp, locale)}</td>
                    <td className="max-w-[230px] px-3 py-2"><button type="button" className="max-w-full truncate font-mono text-left text-[12px] text-highlight underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-highlight" aria-expanded={open} onClick={() => void selectEntry(entry)}>{entry.requestId}</button></td>
                    <td className="hidden max-w-[180px] truncate px-3 py-2 font-mono text-[12px] sm:table-cell">{entry.model}</td>
                    <td className="hidden max-w-[140px] truncate px-3 py-2 sm:table-cell">{entry.provider}</td>
                    <td className="hidden px-3 py-2 text-right font-mono tabular-nums sm:table-cell">{entry.status}</td>
                    <td className="hidden px-3 py-2 text-right font-mono tabular-nums sm:table-cell">{entry.durationMs}ms</td>
                  </tr>
                  {open && <tr key={`${entry.requestId}:detail`}><td colSpan={6} className="px-3 py-3">
                    {loadingDetail && <p className="m-0 text-[13px] text-fg-muted" role="status">{t("logsHistory.detailLoading")}</p>}
                    {Boolean(detailError) && <Notice tone="err">{t(errorKey(detailError))}</Notice>}
                    {detail && <div className="flex min-w-0 flex-col gap-3"><div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[13px]"><span className="text-fg-muted">{t("logsHistory.detail.requestedModel")}</span><code className="break-words font-mono">{detail.requestedModel ?? detail.model}</code><span className="text-fg-muted">{t("logsHistory.detail.conversation")}</span><code className="break-all font-mono">{detail.conversationId ?? t("logsHistory.explain.none")}</code></div>{explanation && <Explanation explanation={explanation} />}</div>}
                  </td></tr>}
                </Fragment>;
              })}
            </tbody>
          </table>
        </div>
      )}
      {nextCursor && <div className="flex justify-center"><Button variant="outline" onClick={() => void load(queryFilters, nextCursor, true)} disabled={state.kind === "loading"}>{state.kind === "loading" ? t("logsHistory.loadingMore") : t("logsHistory.loadMore")}</Button></div>}
    </section>
  );
}
