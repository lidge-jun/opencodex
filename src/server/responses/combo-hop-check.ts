import { guardFallbackHop } from "../../routing/fallback-policy";
import { isComboTargetInCooldown, comboCooldownRetryAfterSeconds } from "../../combos/failover";
import { comboTargetSkipTrigger } from "../../combos/resolve";
import { resolvedComboDestination, type RouteResult } from "../../router";
import type { OcxConfig, OcxComboTarget } from "../../types";
import type { FallbackAdmission, FallbackTarget } from "../../routing/fallback-policy";

/**
 * The fallback-policy check for a Combo hop.
 *
 * A Combo is an ordered list of destinations, and every send past the first one is a fallback
 * hop the operator's policy gets to refuse. Two points in the ladder make that hop with the same
 * meaning — both ends are the RESOLVED destinations, after provider aliases and
 * `blockedModelRedirects`, because a hop is classified by where the request really goes and not
 * by the selector the combo names:
 *
 * 1. Before the loop, and again when a pre-dispatch skip replaces the pick: an ordered failover
 *    that starts on a later target than its first one, for any reason (cooling down, provider
 *    disabled, quota spent, ineligible for this request, or an unusable admitted binding).
 * 2. After a JEV decision: the decision may choose a destination, then lose it to a live reload
 *    and fall back to an eligible sibling. The pre-loop guard already ran against the original
 *    pick, so without this second check the replacement is dispatched under a refused fallback.
 *
 * Every refusal is returned as the answer; an allowed hop hands back a `commit` the caller fires
 * only once that dispatch is admitted, so a hop the ladder never sends is never recorded.
 */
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

/**
 * The hop a JEV reselection makes, measured from the destination the decision actually chose.
 * A same-destination reselection is not a hop and passes unrecorded.
 */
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
