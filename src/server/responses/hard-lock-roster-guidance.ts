/**
 * Subagent roster guidance while the main-account hard lock blocks native traffic.
 *
 * A routed conversation's agent picks spawned-child models from the roster OpenCodex injects. The
 * proxy cannot tell a roster pick from an explicit native request on the child's wire, so it never
 * rewrites a native child; instead, while the lock blocks and no Pool account can serve native
 * traffic, a ROUTED request's injected guidance leaves out native rows. Agents then pick routed
 * children, and a child the user explicitly asks to run on a native model keeps the lock's
 * behavior. Native requests, an open lock and a serving Pool keep the full configured roster.
 */
import type { OcxConfig } from "../../types";
import type { RouteResult } from "../../router";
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
  const mode = providerCodexAccountMode(OPENAI_CODEX_PROVIDER_ID, config.providers?.[OPENAI_CODEX_PROVIDER_ID]);
  if (mode !== "direct" && getEligiblePoolAccounts(config, undefined, now).length > 0) return full;
  const keep = (model: string): boolean => classifySelection(config, model) !== "native";
  return {
    ...(full.injectionModel !== undefined && keep(full.injectionModel) ? { injectionModel: full.injectionModel } : {}),
    ...(full.subagentModels !== undefined ? { subagentModels: full.subagentModels.filter(keep) } : {}),
    ...(full.subagentModelFallback !== undefined ? { subagentModelFallback: full.subagentModelFallback.filter(keep) } : {}),
  };
}
