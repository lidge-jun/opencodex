import type { OcxConfig } from "../../types";
import { previewRouteModel, type RouteResult } from "../../router";
import { codexQuotaScopeForModel } from "../../codex/routing/health-store";
import { MAIN_CODEX_ACCOUNT_ID } from "../../codex/account-id";
import { getMainAccountHardLockStatus } from "../../codex/main-account-hard-lock";
import { getEligiblePoolAccounts } from "../../codex/routing/selection";
import { OPENAI_CODEX_PROVIDER_ID, isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { providerCodexAccountMode } from "../../providers/registry";
import { classifySelection } from "./hard-lock-session-provenance";

export interface RosterGuidanceModels {
  injectionModel?: string;
  subagentModels?: string[];
  subagentModelFallback?: string[];
}

export function hardLockRosterGuidance(config: OcxConfig, route: Pick<RouteResult, "provider">, now = Date.now()): RosterGuidanceModels {
  const full: RosterGuidanceModels = {
    ...(config.injectionModel !== undefined ? { injectionModel: config.injectionModel } : {}),
    ...(config.subagentModels !== undefined ? { subagentModels: config.subagentModels } : {}),
    ...(config.subagentModelFallback !== undefined ? { subagentModelFallback: config.subagentModelFallback } : {}),
  };
  if (isCanonicalOpenAiForwardProvider(route.provider)) return full;
  if (getMainAccountHardLockStatus(config, now).state !== "blocked") return full;
  const pool = providerCodexAccountMode(OPENAI_CODEX_PROVIDER_ID, config.providers?.[OPENAI_CODEX_PROVIDER_ID]) !== "direct";
  const poolServes = (model: string): boolean => {
    try {
      const route = previewRouteModel(config, model);
      if (route.codexAccountId) return route.codexAccountId !== MAIN_CODEX_ACCOUNT_ID;
      return pool && getEligiblePoolAccounts(config, undefined, now, codexQuotaScopeForModel(route.modelId)).length > 0;
    } catch {
      return false;
    }
  };
  const keep = (model: string): boolean => classifySelection(config, model) !== "native" || poolServes(model);
  return {
    ...(full.injectionModel !== undefined && keep(full.injectionModel) ? { injectionModel: full.injectionModel } : {}),
    ...(full.subagentModels !== undefined ? { subagentModels: full.subagentModels.filter(keep) } : {}),
    ...(full.subagentModelFallback !== undefined ? { subagentModelFallback: full.subagentModelFallback.filter(keep) } : {}),
  };
}
