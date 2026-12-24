/**
 * Routing analytics on the Routing Profiles tab.
 *
 * It loads on its own, because the first read after an upgrade can take a while: the proxy then
 * answers with the progress of its history index, and the panel asks again until it is ready.
 */
import { useEffect, useState } from "react";
import { useT } from "../i18n/shared";

type Analytics = {
  totalRequests: number;
  successRate: number | null;
  fallbackRate: number | null;
  confidence: string | null;
  historyTruncated: boolean;
  cooldownTriggeringFailures: number;
  durationMs: { p50?: number; p95?: number; p99?: number; sampleCount: number };
  firstOutputMs: { p50?: number; p95?: number; p99?: number; sampleCount: number; coverage: number | null };
  breakdown: Array<{ provider: string; model: string; requests: number; successRate: number | null; p50DurationMs?: number }>;
};

type State =
  | { kind: "loading" | "failed" }
  | { kind: "building"; percent: number }
  | { kind: "ready"; analytics: Analytics | null };

const BUILDING_POLL_MS = 2_000;

function buildPercent(body: unknown): number | null {
  const error = (body as { error?: { code?: unknown; progress?: { percent?: unknown } } } | null)?.error;
  if (error?.code !== "request_history_building") return null;
  return typeof error.progress?.percent === "number" ? error.progress.percent : 0;
}

async function stateFromError(refused: Response): Promise<State> {
  const percent = buildPercent(await refused.json());
  return percent === null ? { kind: "failed" } : { kind: "building", percent };
}

async function readAnalytics(apiBase: string, signal: AbortSignal): Promise<State> {
  const response = await fetch(`${apiBase}/api/routing-analytics`, { signal });
  if (!response.ok) return stateFromError(response);
  return { kind: "ready", analytics: await response.json() as Analytics | null };
}

function fmtMs(value: number | undefined, unavailable: string): string {
  return value === undefined ? unavailable : `${Math.round(value)}ms`;
}

function fmtRate(value: number | null | undefined, unavailable: string): string {
  return value === null || value === undefined ? unavailable : `${Math.round(value * 100)}%`;
}

export function RoutingAnalyticsPanel({ apiBase, active, reloadToken, pollMs = BUILDING_POLL_MS }: {
  apiBase: string;
  /** False while the tab is hidden: no request starts and a running one is cancelled. */
  active: boolean;
  /** A new value reads the analytics again. */
  reloadToken: unknown;
  pollMs?: number;
}) {
  const t = useT();
  const unavailable = t("routing.unavailable");
  const [state, setState] = useState<State>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let timer: number | undefined;
    const read = async () => {
      const next = await readAnalytics(apiBase, controller.signal).catch((): State => ({ kind: "failed" }));
      if (controller.signal.aborted) return;
      setState(next);
      if (next.kind === "building") timer = window.setTimeout(() => void read(), pollMs);
    };
    void read();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [active, apiBase, attempt, pollMs, reloadToken]);

  const analytics = state.kind === "ready" ? state.analytics : null;
  return (
    <div className="panel" style={{ marginTop: 14, display: "flex", flexDirection: "column", gap: 10 }}>
      <h3>{t("routing.analytics")}</h3>
      {analytics ? (
        <>
          <div className="card-badges">
            <span className="badge badge-muted">{t("routing.analyticsTotal")}: {analytics.totalRequests}</span>
            <span className="badge badge-muted">{t("routing.analyticsSuccessRate")}: {fmtRate(analytics.successRate, unavailable)}</span>
            <span className="badge badge-muted">{t("routing.analyticsFallbackRate")}: {fmtRate(analytics.fallbackRate, unavailable)}</span>
            <span className="badge badge-muted">{t("routing.analyticsP50")}: {fmtMs(analytics.durationMs.p50, unavailable)}</span>
            <span className="badge badge-muted">{t("routing.analyticsP95")}: {fmtMs(analytics.durationMs.p95, unavailable)}</span>
            <span className="badge badge-muted">{t("routing.analyticsP99")}: {fmtMs(analytics.durationMs.p99, unavailable)}</span>
            <span className="badge badge-muted">{t("routing.analyticsCooldown")}: {analytics.cooldownTriggeringFailures}</span>
            <span className="badge badge-muted">{t("routing.analyticsConfidence")}: {analytics.confidence ?? unavailable}</span>
            {analytics.historyTruncated ? <span className="badge badge-muted">{t("routing.analyticsTruncated")}</span> : null}
          </div>
          <table className="tbl">
            <thead>
              <tr>
                <th>{t("routing.candidate")}</th>
                <th>{t("routing.analyticsRequests")}</th>
                <th>{t("routing.analyticsSuccessRate")}</th>
                <th>{t("routing.analyticsP50")}</th>
              </tr>
            </thead>
            <tbody>
              {analytics.breakdown.map(row => (
                <tr key={`${row.provider}/${row.model}`}>
                  <td>{row.provider}/{row.model}</td>
                  <td>{row.requests}</td>
                  <td>{fmtRate(row.successRate, unavailable)}</td>
                  <td>{fmtMs(row.p50DurationMs, unavailable)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : state.kind === "failed" ? (
        <p className="muted">
          {t("routing.analyticsFailed")}{" "}
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAttempt(value => value + 1)}>{t("common.retry")}</button>
        </p>
      ) : (
        <p className="muted" role="status">
          {state.kind === "building"
            ? t("routing.analyticsBuilding", { percent: state.percent })
            : t(state.kind === "loading" ? "common.loading" : "routing.analyticsEmpty")}
        </p>
      )}
    </div>
  );
}
