import { useState } from "react";
import { validateComboDraft, type ComboItem } from "../../combo-workspace-data";
import { isUnreadableConflict } from "../../combo-save-reconcile";
import type { ComboWriteGuard, ComboWriteSender } from "../../combo-write-marker";
import { useT } from "../../i18n/translation-context";
import { freshQuotaReportsFromResponse } from "../../provider-workspace/report";
import { buildQuotaSummary } from "../../quota-summary";
import type { ComboWorkspaceProps } from "../combo-workspace-types";
import { comboDraftErrorText } from "../combo-draft";
import { RetryNotice } from "../shared/FeedbackBanner";
import { ComboSuggestions } from "./ComboSuggestions";
import { useSuggestionExclusions } from "./use-suggestion-exclusions";

type Props = Pick<ComboWorkspaceProps, "combos" | "models" | "providers"> & {
  apiBase: string;
  onRefresh: () => void;
  active: boolean;
  hiddenModels?: string[];
  quotaReports: unknown;
  quotaNow: number;
  lockedComboId: string | null;
  mutationBlocked?: boolean;
  onUnknownOutcome?: () => void;
  guardWrite: ComboWriteGuard;
  sendWrite: ComboWriteSender;
};

export function WorkspaceSuggestions(props: Props) {
  return props.active ? <ActiveWorkspaceSuggestions {...props} /> : null;
}

function ActiveWorkspaceSuggestions(props: Props) {
  const t = useT();
  const exclusions = useSuggestionExclusions(props.apiBase, props.guardWrite, props.sendWrite, props.combos, props.onUnknownOutcome);

  const [conflict, setConflict] = useState(false);
  const meteredComboIds = new Set(exclusions.meteredComboIds);
  const combos = props.combos.map((combo) => ({
    ...combo,
    allowMeteredTargets: meteredComboIds.has(combo.id),
  }));

  const postSuggestion = async (signal: AbortSignal, item: ComboItem, isCreate: boolean) => {
    const failure = { ok: false, error: t("cws.saveFailed") };
    setConflict(false);
    const previous = props.combos.find((combo) => combo.id === item.id);
    const targets = item.targets.filter(({ provider, model }) => isCreate
      || !previous?.targets.some((target) => target.provider === provider && target.model === model))
      .map(({ provider, model }) => ({ provider, model }));
    try {
      const response = await props.sendWrite("/api/combo-suggestions/save", {
        method: "POST",
        signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: item.id, mode: isCreate ? "create" : "append", targets, ...(isCreate ? { allowMeteredTargets: item.allowMeteredTargets } : {}) }),
      });
      const responseStatus = response.status;
      if (!response.ok) {
        const payload = await response.json().catch(() => null) as unknown;
        const publishedUnknown = payload && typeof payload === "object" && !Array.isArray(payload)
          && (payload as Record<string, unknown>).published === true
          && (payload as Record<string, unknown>).code === "config_save_state_unknown";
        if (publishedUnknown || isUnreadableConflict(responseStatus, payload)) {
          props.onUnknownOutcome?.();
          return failure;
        }
        if (responseStatus === 409) {
          setConflict(true);
          exclusions.retry();
          props.onRefresh();
          return { ok: false, error: "" };
        }
        const knownClientError = responseStatus >= 400 && responseStatus < 500
          && !(payload && typeof payload === "object" && (payload as Record<string, unknown>).published === true);
        if (knownClientError) return failure;
        props.onUnknownOutcome?.();
        return failure;
      }
      const payload = await response.json().catch(() => null) as unknown;
      const succeeded = !!payload && typeof payload === "object" && !Array.isArray(payload)
        && (payload as { success?: unknown }).success === true;
      if (!succeeded) {
        props.onUnknownOutcome?.();
        return failure;
      }
      props.onRefresh();
      return { ok: true };
    } catch {
      props.onUnknownOutcome?.();
      return failure;
    }
  };
  const saveSuggestion = async (item: ComboItem, isCreate: boolean) => {
    const failure = { ok: false, error: t("cws.saveFailed") };
    if (props.mutationBlocked || !exclusions.ready) return failure;
    return (await props.guardWrite(signal => postSuggestion(signal, item, isCreate)))?.value ?? failure;
  };
  const conflictAlert = conflict && <p className="rb-row-message" role="alert">{t("comboSuggest.saveChanged")}</p>;
  if (!exclusions.available) {
    return <>
      {conflictAlert}
      {exclusions.failed && (
        <RetryNotice
          surface="inline-alert"
          className="rb-suggest"
          message={t("comboSuggest.exclude.loadFailed")}
          onRetry={exclusions.retry}
        />
      )}
    </>;
  }
  const providerMap = Object.fromEntries(props.providers.map((provider) => [provider.name, provider]));
  const reports = freshQuotaReportsFromResponse(props.quotaReports, props.quotaNow);
  const quota = new Map(buildQuotaSummary(reports, (provider) => provider)
    .filter((row) => !row.passive)
    .map((row) => [row.provider, row.windows]));
  const memberQuota = (provider: string, model: string) => {
    let used: number | undefined;
    let rankUsed = 0;
    for (const window of quota.get(provider) ?? []) {
      if (window.percent === undefined) continue;
      const family = (window.label ?? "").toLowerCase().split(/[\s(]/)[0];
      const matches = window.modelId
        ? window.modelId.toLowerCase() === model.toLowerCase()
        : !family || window.labelKey !== undefined || model.toLowerCase().startsWith(family);
      if (!matches) continue;
      used = Math.max(used ?? 0, window.percent);
      rankUsed = Math.max(rankUsed, window.suggestionPercent ?? window.percent);
    }
    return used === undefined ? undefined : { rank: Math.max(0, 100 - rankUsed), used };
  };
  return (
    <>
      {conflictAlert}
      <fieldset className="rb-suggest-policy" disabled={!exclusions.ready || props.mutationBlocked}>
        <ComboSuggestions
          combos={combos}
          models={props.models}
          providers={props.providers}
          hiddenModels={new Set(props.hiddenModels)}
          lockedComboId={props.lockedComboId}
          memberQuota={memberQuota}
          validate={(item, isCreate) => {
            const others = props.combos.filter((combo) => isCreate || combo.id !== item.id);
            return validateComboDraft(item, {
              existingIds: others.map((combo) => combo.id),
              existingAliases: others.flatMap((combo) => combo.alias ? [combo.alias] : []),
              combos: others,
              isCreate,
              providers: providerMap,
            });
          }}
          errorText={(code, item) => comboDraftErrorText(t, code, item, providerMap)}
          onCreate={(item) => saveSuggestion(item, true)}
          onExtend={(item) => saveSuggestion(item, false)}
          excludedProviders={exclusions.excluded}
          onExcludedChange={exclusions.save}
        />
      </fieldset>
    </>
  );
}
