import { usageSessionSnapshot } from "../api";
import { homeSessionCurrent } from "../home-session-cache";
import { useMemo, useRef, useState } from "react";
import { useKeyedClientResource } from "../client-resource";
import { useT, getActiveLocale } from "../i18n/shared";
import type { Page } from "../app-routing";
import { IconRefresh } from "../icons";
import { Button } from "@/components/ui-v2/button";
import { cn } from "@/lib/utils";
import { recentFailures, type HomeLogRow } from "./home-failures";
import { startupChecklistStep } from "../startup-health-ui";
import { useStartupChecklist } from "../hooks/useStartupChecklist";
import { useHomeConfigSummary } from "../hooks/useHomeConfigSummary";
import { TelemetryProfileCard } from "../components/telemetry-profile-card";
import { proxyHealthOnline, readManagementHealth } from "../lib/proxy-health";
import { isDesktopShell } from "../lib/desktop-shell";
import { useGettingStartedHidden } from "../getting-started-visibility";
import {
  HOME_DAY_MS,
  clearHomeFailuresCache,
  clearHomeHealthCache,
  clearHomeUsageCache,
  isResourceColdPending,
  readHomeFailuresCache,
  readHomeHealthCache,
  readHomeUsageCache,
  toHomeFailureSummaries,
  writeHomeFailuresCache,
  writeHomeHealthCache,
  writeHomeUsageCache,
  type HomeFailureRowSummary,
  type HomeUsageSummary,
} from "../home-session-cache";

/*
 * Design system v2 landing page. It answers the two questions people open the dashboard
 * with — "is everything working?" and "what do I do next?" — and nothing else: settings
 * live in their own tier. Every figure comes from an endpoint another page already reads; the one
 * exception is the opt-in public profile card, which reads /api/telemetry/profile.
 */

interface HomeProps {
  apiBase: string;
  navigate: (page: Page, subPath?: string) => void;
  onReloadCodex: () => void;
  reloadingCodex: boolean;
}

interface UsageBody { summary?: { requests?: number; totalTokens?: number } }
interface LogRow extends HomeLogRow { model?: string; provider?: string; errorCode?: string; upstreamError?: string }

function normalizeUsageSummary(body: UsageBody | null): HomeUsageSummary {
  const requests = body?.summary?.requests;
  const totalTokens = body?.summary?.totalTokens;
  return {
    summary: {
      requests: typeof requests === "number" && Number.isFinite(requests) && requests >= 0 ? requests : 0,
      totalTokens: typeof totalTokens === "number" && Number.isFinite(totalTokens) && totalTokens >= 0 ? totalTokens : 0,
    },
  };
}

export default function Home({ apiBase, navigate, onReloadCodex, reloadingCodex }: HomeProps) {
  const t = useT();
  const locale = getActiveLocale();
  const number = new Intl.NumberFormat(locale);
  const compact = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 });
  // The desktop app turns Start at Login on when it is installed and first opened
  // (desktop/src-tauri/src/first_run.rs), so its checklist has no such step.
  const desktopShell = isDesktopShell();

  const cachedHealth = useMemo(() => readHomeHealthCache(apiBase), [apiBase]);
  const cachedUsage = useMemo(() => readHomeUsageCache(apiBase), [apiBase]);
  const cachedFailures = useMemo(() => readHomeFailuresCache(apiBase), [apiBase]);

  // The authenticated management health route: a hub's management ingress denies /healthz (#8506).
  const health = useKeyedClientResource(`home-health:${apiBase}`, [apiBase],
    async (signal) => {
      const sessionGeneration = usageSessionSnapshot().generation;
      try {
        const next = await readManagementHealth(apiBase, "/api/system/health", signal);
        if (next && (next.version !== null || next.uptime !== null)) {
          if (!signal.aborted && homeSessionCurrent(sessionGeneration)) writeHomeHealthCache(apiBase, next);
        } else if (!signal.aborted && homeSessionCurrent(sessionGeneration)) {
          clearHomeHealthCache(apiBase);
        }
        return next;
      } catch (error) {
        if (!signal.aborted && homeSessionCurrent(sessionGeneration)) clearHomeHealthCache(apiBase);
        throw error;
      }
    },
    { pollMs: 30_000, ...(cachedHealth ? { initialData: cachedHealth } : {}) });
  const usage = useKeyedClientResource<HomeUsageSummary | null>(`home-usage:${apiBase}`, [apiBase],
    async (signal) => {
      const sessionGeneration = usageSessionSnapshot().generation;
      const res = await fetch(`${apiBase}/api/usage?range=7d`, { signal });
      if (!res.ok) {
        if (!signal.aborted && homeSessionCurrent(sessionGeneration)) clearHomeUsageCache(apiBase);
        return null;
      }
      const body = (await res.json()) as UsageBody | null;
      const next = normalizeUsageSummary(body);
      if (!signal.aborted && homeSessionCurrent(sessionGeneration) && body && typeof body === "object" && "summary" in body && body.summary != null) {
        writeHomeUsageCache(apiBase, next);
      }
      return next;
    },
    { pollMs: 60_000, ...(cachedUsage ? { initialData: cachedUsage } : {}) });
  const config = useHomeConfigSummary(apiBase);
  const startup = useStartupChecklist(apiBase, { enabled: !desktopShell });
  // The 24-hour window is cut when the rows arrive, so render never reads the clock.
  const failureRead = useKeyedClientResource<HomeFailureRowSummary[]>(`home-failures:${apiBase}`, [apiBase],
    async (signal) => {
      const sessionGeneration = usageSessionSnapshot().generation;
      try {
        const response = await fetch(`${apiBase}/api/logs?limit=500`, { signal });
        if (!response.ok) throw new Error("logs unavailable");
        const body: unknown = await response.json();
        if (!body || typeof body !== "object" || !("logs" in body) || !Array.isArray(body.logs)) throw new Error("logs unavailable");
        const summary = toHomeFailureSummaries(recentFailures(body.logs as LogRow[], Date.now() - HOME_DAY_MS));
        if (!signal.aborted && homeSessionCurrent(sessionGeneration)) writeHomeFailuresCache(apiBase, summary);
        return summary;
      } catch (error) {
        if (!signal.aborted && homeSessionCurrent(sessionGeneration)) clearHomeFailuresCache(apiBase);
        throw error;
      }
    },
    { pollMs: 30_000, ...(cachedFailures ? { initialData: cachedFailures } : {}) });
  const healthPending = isResourceColdPending(health);
  const failuresPending = isResourceColdPending(failureRead);
  const statusPending = healthPending || failuresPending;
  const failuresKnown = failureRead.error == null && failureRead.data !== undefined;
  const failures = failuresKnown ? failureRead.data ?? [] : [];

  const online = proxyHealthOnline(health.data, health.error);
  const providersDone = config.data ? config.data.providerCount > 0 : undefined;
  const requestedDone = usage.data ? usage.data.summary.requests > 0 : undefined;
  const uptime = online ? health.data?.uptime ?? null : null;
  const autostart = startupChecklistStep(desktopShell ? undefined : startup.data);
  const gettingStarted = useGettingStartedHidden();
  // "Undo" only follows a click on Hide in this visit; a card hidden earlier stays quiet.
  const [justHid, setJustHid] = useState(false);
  // Hide and Undo each remove the button that was clicked, so focus moves to the other one.
  const pendingFocus = useRef<"undo" | "hide" | null>(null);
  const focusWhenMounted = (target: "undo" | "hide") => (element: HTMLButtonElement | null) => {
    if (!element || pendingFocus.current !== target) return;
    pendingFocus.current = null;
    element.focus();
  };
  const hideChecklist = () => { pendingFocus.current = "undo"; setJustHid(true); gettingStarted.hide(); };
  const undoHide = () => { pendingFocus.current = "hide"; setJustHid(false); gettingStarted.show(); };
  // The Set up hub is the Checklist tab under Route; name it the way the sidebar does.
  const restorePlace = `${t("nav.connect")} → ${t("shellV2.pageChecklist")}`;

  const steps = [
    { key: "provider", done: providersDone, title: t("shellV2.stepProvider"), hint: t("shellV2.stepProviderHint"), showHint: false, go: () => navigate("providers") },
    { key: "request", done: requestedDone, title: t("shellV2.stepFirstRequest"), hint: t("shellV2.stepFirstRequestHint"), showHint: false, go: () => navigate("integrations") },
    ...(desktopShell ? [] : [{
      key: "autostart",
      done: autostart.done,
      title: t(autostart.titleKey), hint: t(autostart.hintKey),
      // An unverified Desktop login still says where to check it.
      showHint: Boolean(startup.data) && autostart.desktop && autostart.done === undefined,
      go: () => autostart.subPath ? navigate("startup", autostart.subPath) : navigate("startup"),
    }]),
  ];
  const checklistPending = isResourceColdPending(config)
    || isResourceColdPending(usage)
    || (!desktopShell && isResourceColdPending(startup));
  const doneCount = steps.filter(step => step.done === true).length;
  const hasTodoStep = steps.some(step => step.done === false);
  const allDone = !checklistPending && doneCount === steps.length;
  const checklistSettling = checklistPending && !hasTodoStep;

  const headline = !online ? t("shellV2.homeDown")
    : statusPending ? t("common.loading")
    : !failuresKnown ? t("shellV2.homeErrorsUnavailable")
    : failures.length > 0 ? t("shellV2.homeErrorsToday", { count: number.format(failures.length) })
    : t("shellV2.homeOk");

  return (
    <div className="ui-v2 flex flex-col gap-6 font-sans text-fg">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-3">
          <span className="relative inline-flex size-3 shrink-0" aria-hidden>
            <span className={cn(
              "relative size-3 rounded-full",
              !online ? "bg-danger"
                : statusPending ? "bg-surface-2"
                : !failuresKnown || failures.length ? "bg-warning"
                : "bg-success",
            )} />
          </span>
          <h1 className="m-0 text-title font-semibold tracking-[-0.025em] text-balance">{headline}</h1>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" onClick={onReloadCodex} disabled={reloadingCodex}>
            <span className={cn("inline-flex", reloadingCodex && "animate-spin")}><IconRefresh /></span>
            {t(reloadingCodex ? "dash.codexRestarting" : "dash.codexRestart")}
          </Button>
          <Button variant="primary" onClick={() => navigate("logs")}>{t("shellV2.openLogs")}</Button>
        </div>
      </header>

      <section className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label={t("shellV2.tileVersion")} value={health.data?.version ? `v${health.data.version}` : "—"} />
        <Stat label={t("shellV2.tileUptime")} value={online && uptime !== null ? t("shellV2.uptimeValue", { h: String(Math.floor(uptime / 3600)), m: String(Math.floor((uptime % 3600) / 60)) }) : "—"} />
        <Stat label={t("shellV2.tileRequests")} value={usage.data ? number.format(usage.data.summary.requests) : "—"} />
        <Stat label={t("shellV2.tileTokens")} value={usage.data ? compact.format(usage.data.summary.totalTokens) : "—"} />
      </section>

      <TelemetryProfileCard apiBase={apiBase} />

      {gettingStarted.hidden && justHid && (
        <div role="status" className="flex flex-wrap items-center justify-between gap-3 rounded-card bg-surface px-5 py-3 text-[13px] text-fg-muted">
          <span>{t("gettingStarted.hiddenNote", { place: restorePlace })}</span>
          <button type="button" ref={focusWhenMounted("undo")} onClick={undoHide}
            className="cursor-pointer font-medium text-highlight hover:underline">{t("gettingStarted.undo")}</button>
        </div>
      )}

      <div className={cn("grid gap-4", !gettingStarted.hidden && "lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]")}>
        {!gettingStarted.hidden && <section className="flex flex-col gap-4 rounded-card bg-surface p-5">
          <div className="flex items-baseline justify-between gap-3">
            <h2 className="m-0 text-[15px] font-semibold">{t("shellV2.checklistTitle")}</h2>
            <div className="flex items-baseline gap-3">
              {checklistPending ? (
                <span aria-hidden className="inline-block h-3.5 w-16 rounded-full bg-surface-2" />
              ) : (
                <span className="text-[13px] text-fg-muted tabular-nums">{t("shellV2.checklistProgress", { done: String(doneCount), total: String(steps.length) })}</span>
              )}
              <button type="button" ref={focusWhenMounted("hide")} onClick={hideChecklist}
                aria-label={t("gettingStarted.hideLabel")} title={t("gettingStarted.hideHint", { place: restorePlace })}
                className="cursor-pointer text-[13px] font-medium text-fg-muted hover:text-fg hover:underline">{t("gettingStarted.hide")}</button>
            </div>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-surface-2" aria-hidden>
            {!checklistPending && (
              <div className="h-full origin-left rounded-full bg-accent transition-transform duration-[600ms] ease-soft"
                style={{ transform: `scaleX(${doneCount / steps.length})` }} />
            )}
          </div>
          {allDone ? (
            <p className="m-0 text-[14px] text-fg-muted">{t("shellV2.checklistAllDone")}</p>
          ) : checklistSettling ? (
            <div aria-hidden className="h-5 w-52 rounded-control bg-surface-2" />
          ) : (
            <ol className="m-0 flex list-none flex-col gap-1 p-0">
              {steps.map((step, index) => {
                const current = step.done === false && steps.findIndex(s => s.done === false) === index;
                return (
                  <li key={step.key} data-step={step.key}>
                    <button type="button" onClick={step.go}
                      className={cn(
                        "group flex w-full cursor-pointer items-center gap-3 rounded-control p-2.5 text-left transition-colors hover:bg-raised",
                        current && "bg-raised shadow-sm ring-1 ring-line",
                      )}>
                      <span className={cn(
                        "grid size-6 shrink-0 place-items-center rounded-full text-xs font-semibold",
                        step.done ? "bg-success text-on-accent" : current ? "bg-accent text-on-accent" : "bg-surface-2 text-fg-muted",
                      )} aria-hidden>{step.done ? "✓" : index + 1}</span>
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className={cn("text-[14px] font-medium", step.done && "text-fg-subtle line-through")}>{step.title}</span>
                        {(step.done === false || step.showHint) && <span className="text-[13px] text-fg-muted">{step.hint}</span>}
                      </span>
                      {step.done === false && <span className="text-[13px] font-medium text-highlight opacity-0 transition-opacity group-hover:opacity-100">{t("shellV2.stepOpen")} →</span>}
                    </button>
                  </li>
                );
              })}
            </ol>
          )}
        </section>}

        <section className="flex flex-col gap-3 rounded-card bg-surface p-5">
          <div className="flex items-baseline justify-between gap-3">
            <h2 className="m-0 text-[15px] font-semibold">{t("shellV2.recentErrors")}</h2>
            <button type="button" onClick={() => navigate("logs")}
              className="cursor-pointer text-[13px] font-medium text-highlight hover:underline">{t("shellV2.viewAll")}</button>
          </div>
          {failuresPending ? (
            <p className="m-0 text-[14px] text-fg-muted">{t("common.loading")}</p>
          ) : !failuresKnown ? (
            <p className="m-0 text-[14px] text-fg-muted">{t("shellV2.homeErrorsUnavailable")}</p>
          ) : failures.length === 0 ? (
            <p className="m-0 text-[14px] text-fg-muted">{t("shellV2.noErrors")}</p>
          ) : (
            <ul className="m-0 flex list-none flex-col gap-1 p-0">
              {failures.slice(0, 4).map(row => (
                <li key={`${row.timestamp}:${row.model}`} className="flex items-baseline gap-2.5 rounded-control px-1 py-1.5 text-[13px]">
                  <span className="font-mono text-xs text-fg-subtle tabular-nums">
                    {new Date(row.timestamp).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })}
                  </span>
                  <span className="rounded-full bg-warning-soft px-1.5 text-[11px] font-semibold text-warning tabular-nums">{row.status}</span>
                  <span className="min-w-0 flex-1 truncate">{row.provider} · {row.model}</span>
                </li>
              ))}
            </ul>
          )}
          <div className="mt-auto flex items-center justify-between gap-3 border-t border-line pt-3 text-[13px] text-fg-muted">
            <span>{t("shellV2.tileProviders")} <b className="font-semibold text-fg tabular-nums">{config.data ? number.format(config.data.providerCount) : "—"}</b></span>
            <button type="button" onClick={() => navigate("dashboard", "update")}
              className="cursor-pointer font-medium text-highlight hover:underline">{t("shellV2.checkUpdate")}</button>
          </div>
        </section>
      </div>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1 rounded-card bg-surface px-4 py-3.5">
      <span className="text-xs font-medium text-fg-subtle">{label}</span>
      <span className="truncate text-stat font-semibold tracking-[-0.02em] tabular-nums">{value}</span>
    </div>
  );
}
