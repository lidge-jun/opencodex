import { useCallback } from "react";
import { StatusPill } from "@/components/shared/StatusPill";
import { quietButton } from "@/components/v2-logs/classes";
import { cn } from "@/lib/class-names";
import type { Page } from "../app-routing";
import { useDataSurface } from "../data-surface";
import { useI18n } from "../i18n/translation-context";
import { IconRefresh } from "../icons";
import { Notice } from "../ui";
import { EngineCard } from "./engine/EngineCard";
import { FeatureSafetyCard } from "./engine/FeatureSafetyCard";
import { HelpersCard } from "./engine/HelpersCard";
import {
  formatTimestamp,
  parseFeatureSafetyPayload,
  parseRuntimePayload,
  type FeatureSafetySnapshot,
  type RuntimeSnapshot,
} from "./engine/runtime-types";
import { StorageCard } from "./engine/StorageCard";
import { UpdatesRecoveryCard } from "./engine/UpdatesRecoveryCard";
import { WasmCard } from "./engine/WasmCard";

interface EngineProps {
  apiBase: string;
  navigate: (page: Page, subPath?: string) => void;
}

export default function Engine({ apiBase, navigate }: EngineProps) {
  const { t, locale } = useI18n();

  const loadRuntime = useCallback(async (signal: AbortSignal): Promise<RuntimeSnapshot> => {
    const res = await fetch(`${apiBase}/api/system/runtime`, { cache: "no-store", signal });
    if (!res.ok) throw new Error(t("engineV2.stateError"));
    const parsed = parseRuntimePayload(await res.json());
    if (!parsed) throw new Error(t("engineV2.stateError"));
    return parsed;
  }, [apiBase, t]);

  const loadSafety = useCallback(async (signal: AbortSignal): Promise<FeatureSafetySnapshot> => {
    const res = await fetch(`${apiBase}/api/feature-safety`, { cache: "no-store", signal });
    if (!res.ok) throw new Error(t("engineV2.stateError"));
    const parsed = parseFeatureSafetyPayload(await res.json());
    if (!parsed) throw new Error(t("engineV2.stateError"));
    return parsed;
  }, [apiBase, t]);

  const runtime = useDataSurface<RuntimeSnapshot>(
    `system-runtime:${apiBase}`,
    [apiBase],
    loadRuntime,
    { isEmpty: () => false },
  );

  const safety = useDataSurface<FeatureSafetySnapshot>(
    `feature-safety:${apiBase}`,
    [apiBase],
    loadSafety,
    { isEmpty: () => false },
  );

  const runtimeData = runtime.state.data ?? null;
  const runtimeLoading = runtime.state.showSkeleton && !runtimeData;
  const runtimeFailed = runtime.state.showError && !runtimeData;
  const safetyData = safety.state.data ?? null;
  const safetyLoading = safety.state.showSkeleton && !safetyData;
  const safetyFailed = safety.state.showError && !safetyData;
  const refreshing = runtime.state.refreshing || safety.state.refreshing;

  const refreshAll = useCallback(() => {
    runtime.refresh();
    safety.refresh();
  }, [runtime, safety]);

  const retryRuntime = useCallback(() => {
    runtime.refresh();
  }, [runtime]);

  const retrySafety = useCallback(() => {
    safety.refresh();
  }, [safety]);

  return (
    <div className="ui-v2 flex min-w-0 flex-col gap-5 font-sans text-fg">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 basis-64 flex-col gap-1">
          <h1 className="m-0 text-title font-semibold tracking-[-0.025em]">{t("engineV2.title")}</h1>
          <p className="m-0 text-[13px] leading-5 text-fg-muted">{t("engineV2.subtitle")}</p>
        </div>
        <div className="ml-auto flex shrink-0 flex-wrap items-center gap-2">
          {runtimeData && (
            <StatusPill tone={runtimeData.scope === "local" ? "info" : "muted"}>
              {t(runtimeData.scope === "local" ? "engineV2.scopeLocal" : "engineV2.scopeRemote")}
            </StatusPill>
          )}
          <button
            type="button"
            className={cn(quietButton, "disabled:cursor-default disabled:opacity-50")}
            disabled={refreshing}
            onClick={refreshAll}
          >
            <span className={cn("inline-flex", refreshing && "animate-spin")}><IconRefresh aria-hidden /></span>
            {t("engineV2.refresh")}
          </button>
        </div>
      </header>

      {runtimeData?.observedAt && (
        <p className="m-0 -mt-3 text-[12px] text-fg-subtle">
          {t("engineV2.observedAt", { time: formatTimestamp(runtimeData.observedAt, locale, t("engineV2.unknown")) })}
        </p>
      )}

      {runtimeData?.partial && (
        <Notice tone="warn">{t("engineV2.partialNotice")}</Notice>
      )}

      {runtime.state.showError && runtimeData && (
        <Notice tone="err" role="alert">{t("engineV2.stateError")}</Notice>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <EngineCard
          section={runtimeData?.engine ?? null}
          scope={runtimeData?.scope ?? null}
          loading={runtimeLoading}
          failed={runtimeFailed}
          locale={locale}
          onRetry={retryRuntime}
          t={t}
        />
        <WasmCard
          section={runtimeData?.wasm ?? null}
          snapshot={runtimeData}
          loading={runtimeLoading}
          failed={runtimeFailed}
          onRetry={retryRuntime}
          t={t}
        />
        <HelpersCard
          section={runtimeData?.helpers ?? null}
          loading={runtimeLoading}
          failed={runtimeFailed}
          onRetry={retryRuntime}
          navigate={navigate}
          t={t}
        />
        <StorageCard
          section={runtimeData?.storage ?? null}
          loading={runtimeLoading}
          failed={runtimeFailed}
          onRetry={retryRuntime}
          navigate={navigate}
          t={t}
        />
        <UpdatesRecoveryCard
          section={runtimeData?.update ?? null}
          apiBase={apiBase}
          loading={runtimeLoading}
          failed={runtimeFailed}
          onRetry={retryRuntime}
          t={t}
        />
        <FeatureSafetyCard
          snapshot={safetyData}
          loading={safetyLoading}
          failed={safetyFailed}
          staleError={safety.state.showError && safetyData !== null}
          onRetry={retrySafety}
          t={t}
        />
      </div>
    </div>
  );
}
