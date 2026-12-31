import { guardFallbackHop } from "../../routing/fallback-policy";
import { isComboTargetInCooldown, comboCooldownRetryAfterSeconds } from "../../combos/failover";
import { comboTargetSkipTrigger } from "../../combos/resolve";
import { resolvedComboDestination, type RouteResult } from "../../router";
import type { OcxConfig, OcxComboTarget } from "../../types";
import type { FallbackAdmission, FallbackTarget } from "../../routing/fallback-policy";

/** The fallback-policy check for a Combo hop. */
export type ComboHopCheck =
  | { ok: true; commit: () => void }
  | { ok: false; response: Response };

/** The proactive hop: the first admitted send is not the primary target. */
export function comboPrimaryHop(
  config: OcxConfig,
  comboId: string,
  requestedModel: string,
  primary: OcxComboTarget,
  picked: OcxComboTarget,
  options: {
    quotaOnlyFallback?: boolean;
    admission?: FallbackAdmission;
    resolveDestination?: (target: FallbackTarget) => FallbackTarget;
  },
  now: number,
): ComboHopCheck | undefined {
  if (!primary || sameDestination(primary, picked)) return undefined;
  const resolveDestination = options.resolveDestination ?? ((target: FallbackTarget) => resolvedComboDestination(config, target));
  const primaryCooling = isComboTargetInCooldown(comboId, primary, now);
  const hop = guardFallbackHop(config, {
    site: "combo",
    route: `combo/${comboId}`,
    aliases: [requestedModel],
    from: resolveDestination(primary),
    to: resolveDestination(picked),
    trigger: options.quotaOnlyFallback ? "quota_exhausted"
      : primaryCooling ? "cooldown" : comboTargetSkipTrigger(config, primary, now),
    admission: options.admission,
    retryAfter: primaryCooling ? comboCooldownRetryAfterSeconds(comboId, now) ?? null : null,
    now,
  });
  return hop.ok ? { ok: true, commit: hop.commit } : { ok: false, response: hop.response };
}

export function comboDecisionHop(
  config: OcxConfig,
  comboId: string,
  requestedModel: string,
  decided: OcxComboTarget,
  reselected: OcxComboTarget,
  admission: FallbackAdmission,
): ComboHopCheck {
  const from = resolvedComboDestination(config, decided);
  const to = resolvedComboDestination(config, reselected);
  if (from.provider === to.provider && from.model === to.model) {
    return { ok: true, commit: () => {} };
  }
  const hop = guardFallbackHop(config, {
    site: "combo",
    route: `combo/${comboId}`,
    aliases: [requestedModel],
    from,
    to,
    trigger: "unavailable",
    admission,
  });
  return hop.ok ? { ok: true, commit: hop.commit } : { ok: false, response: hop.response };
}

/** Paid fallback admitted by JEV subscription exhaustion still obeys the operator's hop policy. */
export function paidFallbackHop(input: {
  config: OcxConfig;
  comboId: string;
  requestedModel: string;
  admission: FallbackAdmission | undefined;
  paidSource: RouteResult;
  targetRoute: RouteResult;
}): ComboHopCheck {
  return guardFallbackHop(input.config, {
    site: "combo",
    route: `combo/${input.comboId}`,
    aliases: [input.requestedModel],
    from: { provider: input.paidSource.providerName, model: input.paidSource.modelId },
    to: { provider: input.targetRoute.providerName, model: input.targetRoute.modelId },
    trigger: "quota_exhausted",
    admission: input.admission,
  });
}

function sameDestination(a: OcxComboTarget, b: OcxComboTarget): boolean {
  return a.provider === b.provider && a.model === b.model;
}
