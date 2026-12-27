import { usageSessionSnapshot } from "../api";
import { homeSessionCurrent } from "../home-session-cache";
import { useMemo, useRef, useState } from "react";
import { useKeyedClientResource } from "../client-resource";
import { useT } from "../i18n/shared";
import type { Page } from "../app-routing";
import { IconKey, IconMonitor } from "../icons";
import { HubCard, type HubBadge } from "@/components/ui-v2/hub-card";
import { Button } from "@/components/ui-v2/button";
import { frame, sectionTitle } from "@/components/shared/classes";
import { ChecklistProgressBar, ChecklistStepRow, type ChecklistStepItem } from "@/components/shared/ChecklistStepRow";
import { cn } from "@/lib/utils";
import { startupChecklistStep } from "../startup-health-ui";
import { useStartupChecklist } from "../hooks/useStartupChecklist";
import { useHomeConfigSummary } from "../hooks/useHomeConfigSummary";
import { isDesktopShell } from "../lib/desktop-shell";
import { useGettingStartedHidden } from "../getting-started-visibility";
import {
  clearSetupUsageCache,
  isResourceColdPending,
  readSetupUsageCache,
  writeSetupUsageCache,
  type SetupUsageSummary,
} from "../home-session-cache";

/*
 * The "Set up" tier: everything people do once, in the order they do it. Each row opens
 * the existing page that owns the job, so no setup flow is duplicated here — this page is
 * the map and the progress, the pages stay the source of truth.
 *
 * Laid out after the React Bits `onboarding-3` checklist: the essentials are one ruled
 * list under a progress line, each row naming its state and the one button that moves it
 * forward. The two optional jobs stay cards below, so they never count against "done".
 */

interface SetupHubProps {
  apiBase: string;
  navigate: (page: Page, subPath?: string) => void;
}

interface UsageBody { summary?: { requests?: number } }

export default function SetupHub({ apiBase, navigate }: SetupHubProps) {
  const t = useT();
  const desktopShell = isDesktopShell();
  const cachedUsage = useMemo(() => readSetupUsageCache(apiBase), [apiBase]);

  const config = useHomeConfigSummary(apiBase);
  const usage = useKeyedClientResource<SetupUsageSummary | null>(`setup-usage:${apiBase}`, [apiBase],
    async (signal) => {
      const sessionGeneration = usageSessionSnapshot().generation;
      const res = await fetch(`${apiBase}/api/usage?range=all`, { signal });
      if (!res.ok) {
        if (!signal.aborted && homeSessionCurrent(sessionGeneration)) clearSetupUsageCache(apiBase);
        return null;
      }
      const body = (await res.json()) as UsageBody | null;
      const rawRequests = body?.summary?.requests;
      const next: SetupUsageSummary = {
        summary: {
          requests: typeof rawRequests === "number" && Number.isFinite(rawRequests) && rawRequests >= 0 ? rawRequests : 0,
        },
      };
      if (!signal.aborted && homeSessionCurrent(sessionGeneration) && body && typeof body === "object" && "summary" in body && body.summary != null) {
        writeSetupUsageCache(apiBase, next);
      }
      return next;
    },
    cachedUsage ? { initialData: cachedUsage } : undefined);
  const startup = useStartupChecklist(apiBase, { enabled: !desktopShell });
  const gettingStarted = useGettingStartedHidden();
  // Show on Home removes its own row, so the confirmation that replaces it takes focus.
  const [restored, setRestored] = useState(false);
  const focusRestored = useRef(false);
  const showOnHome = () => { focusRestored.current = true; setRestored(true); gettingStarted.show(); };

  const optional = { label: t("shellV2.badgeOptional"), tone: "optional" } satisfies HubBadge;

  const providers = config.data ? config.data.providerCount > 0 : undefined;
  const requested = usage.data ? usage.data.summary.requests > 0 : undefined;
  const autostart = startupChecklistStep(desktopShell ? undefined : startup.data);

  const steps: ChecklistStepItem[] = [
    { key: "provider", title: t("shellV2.stepProvider"), hint: t("shellV2.stepProviderHint"),
      done: providers, onOpen: () => navigate("providers") },
    { key: "apps", title: t("shellV2.setupApps"), hint: t("shellV2.setupAppsHint"),
      done: requested, onOpen: () => navigate("integrations") },
    { key: "request", title: t("shellV2.stepFirstRequest"), hint: t("shellV2.stepFirstRequestHint"),
      done: requested, onOpen: () => navigate("providers") },
    // The desktop app turns Start at Login on itself, so only the browser dashboard asks for it.
    ...(desktopShell ? [] : [{ key: "autostart", title: t(autostart.titleKey), hint: t(autostart.hintKey),
      done: autostart.done, onOpen: () => autostart.subPath ? navigate("startup", autostart.subPath) : navigate("startup") }]),
  ];
  const checklistPending = isResourceColdPending(config)
    || isResourceColdPending(usage)
    || (!desktopShell && isResourceColdPending(startup));
  const doneCount = steps.filter(step => step.done === true).length;
  const allDone = !checklistPending && doneCount === steps.length;
  // The first step not yet done is the one this page points at.
  const currentIndex = steps.findIndex(step => step.done === false);
  const open = t("shellV2.stepOpen");

  return (
    <div className="ui-v2 flex flex-col gap-8 font-sans text-fg">
      <header className="flex max-w-[640px] flex-col gap-2">
        <h1 className="m-0 text-title font-semibold tracking-[-0.025em]">{t("shellV2.setupTitle")}</h1>
        <p className="m-0 text-[15px] text-fg-muted">{t("shellV2.setupIntro")}</p>
      </header>

      <section aria-labelledby="setup-essentials" className="flex max-w-[760px] flex-col gap-3">
        <div className="flex items-baseline justify-between gap-3">
          <h2 id="setup-essentials" className={sectionTitle}>{t("connectV2.setupEssentials")}</h2>
          {checklistPending ? (
            <span aria-hidden className="inline-block h-3.5 w-16 rounded-full bg-surface-2" />
          ) : (
            <span className="text-[13px] text-fg-muted tabular-nums">
              {t("shellV2.checklistProgress", { done: String(doneCount), total: String(steps.length) })}
            </span>
          )}
        </div>
        <ChecklistProgressBar
          labelledBy="setup-essentials"
          doneCount={doneCount}
          total={steps.length}
          pending={checklistPending}
          heightClass="h-1"
        />
        {allDone && <p className="m-0 text-[14px] text-fg-muted">{t("shellV2.checklistAllDone")}</p>}
        <ol className={cn(frame, "m-0 mt-1 list-none divide-y divide-line p-0")}>
          {steps.map((step, index) => (
            <ChecklistStepRow
              key={step.key}
              step={step}
              index={index}
              current={index === currentIndex}
              variant="detailed"
              openLabel={open}
              doneLabel={t("shellV2.badgeDone")}
              todoLabel={t("shellV2.badgeTodo")}
            />
          ))}
        </ol>
        {gettingStarted.hidden ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-control bg-surface px-4 py-3 text-[13px] text-fg-muted">
            <span>{t("gettingStarted.hiddenOnHome")}</span>
            <Button size="sm" variant="outline" onClick={showOnHome}>{t("gettingStarted.showOnHome")}</Button>
          </div>
        ) : restored && (
          <p role="status" tabIndex={-1} className="m-0 text-[13px] text-fg-muted outline-none"
            ref={element => { if (element && focusRestored.current) { focusRestored.current = false; element.focus(); } }}>
            {t("gettingStarted.backOnHome")}
          </p>
        )}
      </section>

      <section aria-labelledby="setup-optional" className="flex flex-col gap-3">
        <h2 id="setup-optional" className={sectionTitle}>{t("connectV2.setupOptional")}</h2>
        <div className="grid max-w-[760px] gap-3 sm:grid-cols-2">
          <HubCard icon={<IconKey />} title={t("shellV2.setupApiKeys")} body={t("shellV2.setupApiKeysHint")}
            badge={optional} onOpen={() => navigate("integrations", "keys")} openLabel={open} />
          <HubCard icon={<IconMonitor />} title={t("shellV2.setupRemote")} body={t("shellV2.setupRemoteHint")}
            badge={optional} onOpen={() => navigate("remote")} openLabel={open} />
        </div>
      </section>
    </div>
  );
}
