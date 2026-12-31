import type { OcxConfig } from "../../types";
import { isAgyAcpProvider } from "../../config/schema/agy-acp-references";
import { OPENAI_CODEX_PROVIDER_ID } from "../../providers/openai-tiers-destination";
import { NATIVE_GPT6_LUNA_MODEL } from "../../codex/catalog/native-models";
import { comboDestinationQuotaExhausted, routeConcreteModel, type RouteResult } from "../../router";
import { qualifyProviderModel } from "./compaction-selector";

export const AUTO_COMPACTION_GPT6_LUNA_MODEL = qualifyProviderModel(OPENAI_CODEX_PROVIDER_ID, NATIVE_GPT6_LUNA_MODEL);

export interface AutoCompactionLunaQuotaDeps {
  isDestinationQuotaExhausted?: (config: OcxConfig, target: { provider: string; model: string }, now: number) => boolean;
}

export function isAutoCompactionLunaRoute(route: Pick<RouteResult, "providerName" | "modelId">): boolean {
  return route.providerName === OPENAI_CODEX_PROVIDER_ID && route.modelId === NATIVE_GPT6_LUNA_MODEL;
}

/**
 * Check whether the dedicated `openai/gpt-6-luna` automatic compaction destination
 * is configured, enabled, non-AGY, and not quota-exhausted.
 */
export function isAutoCompactionGpt6LunaAvailable(
  config: OcxConfig,
  now = Date.now(),
  deps: AutoCompactionLunaQuotaDeps = {},
): { ok: true; model: string } | { ok: false; reason: "unconfigured" | "quota_exhausted"; message: string } {
  const providers = config.providers ?? {};
  const openai = Object.hasOwn(providers, OPENAI_CODEX_PROVIDER_ID)
    ? providers[OPENAI_CODEX_PROVIDER_ID]
    : undefined;
  if (!openai || openai.disabled === true || isAgyAcpProvider(OPENAI_CODEX_PROVIDER_ID, openai)) {
    return {
      ok: false,
      reason: "unconfigured",
      message: `Automatic compaction requires ${AUTO_COMPACTION_GPT6_LUNA_MODEL}, but provider "${OPENAI_CODEX_PROVIDER_ID}" is not configured or is disabled. Run /compact manually to compact this conversation.`,
    };
  }
  // blockedModelRedirects and provider aliases can change where the selector
  // actually lands. The dedicated Luna fallback is only available when routing
  // still resolves to the canonical OpenAI destination.
  try {
    const resolved = routeConcreteModel(config, AUTO_COMPACTION_GPT6_LUNA_MODEL);
    if (!isAutoCompactionLunaRoute(resolved)
      || resolved.provider.modelAdapters?.[NATIVE_GPT6_LUNA_MODEL] === "agy-acp") {
      return {
        ok: false,
        reason: "unconfigured",
        message: `Automatic compaction requires ${AUTO_COMPACTION_GPT6_LUNA_MODEL}, but its resolved destination is unavailable. Run /compact manually to compact this conversation.`,
      };
    }
  } catch {
    return {
      ok: false,
      reason: "unconfigured",
      message: `Automatic compaction requires ${AUTO_COMPACTION_GPT6_LUNA_MODEL}, but its resolved destination is unavailable. Run /compact manually to compact this conversation.`,
    };
  }
  const checkExhausted = deps.isDestinationQuotaExhausted ?? comboDestinationQuotaExhausted;
  if (checkExhausted(config, { provider: OPENAI_CODEX_PROVIDER_ID, model: NATIVE_GPT6_LUNA_MODEL }, now)) {
    return {
      ok: false,
      reason: "quota_exhausted",
      message: `Automatic compaction via ${AUTO_COMPACTION_GPT6_LUNA_MODEL} is unavailable because its quota is exhausted. Run /compact manually to compact this conversation.`,
    };
  }
  return { ok: true, model: AUTO_COMPACTION_GPT6_LUNA_MODEL };
}

export function resolveDefaultGptCompactionTarget(
  config: OcxConfig,
  options: { now?: number; deps?: AutoCompactionLunaQuotaDeps } = {},
  availability?: ReturnType<typeof isAutoCompactionGpt6LunaAvailable>,
): { model: string; targetCombo?: string; excludeAgyTargets?: boolean } | null {
  const check = availability ?? isAutoCompactionGpt6LunaAvailable(config, options.now, options.deps);
  return check.ok ? { model: check.model } : null;
}
