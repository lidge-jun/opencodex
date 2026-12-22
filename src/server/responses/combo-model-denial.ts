import { ModelDeniedError, modelDeniedResponse, projectModelDeniedLog } from "../../lib/denied-models";
import { routeComboTargetModel, type routeConcreteModel } from "../../router";
import { JEV_PROVIDER_ID } from "../../combos/jev-service-exchange";
import type { OcxConfig } from "../../types";
import type { RequestLogContext } from "../request-log";

/**
 * The denylist inside a Combo ladder.
 *
 * A combo is the operator's own ordered list of destinations, so denying one member means
 * "never bill that one", not "refuse the whole combo": the ladder skips it exactly as it skips
 * a disabled provider or a target the key's scope refuses, and an eligible sibling still runs.
 * The refusal is reserved for the case the operator's policy actually describes — a ladder with
 * no permitted destination left — and then it is the policy refusal (403 `model_denied`), never
 * an availability answer that would invite a retry at the same denied destination.
 *
 * Probed through `routeConcreteModel` rather than against the configured selector: the denylist
 * matches the RESOLVED destination, after provider aliases, `blockedModelRedirects` and combos,
 * and that resolver is where the check already lives.
 */
export interface ComboDenialPolicy {
  /** True when this member's resolved destination is denied by the operator policy. */
  denies(provider: string, model: string): boolean;
  /** Records a denial found when routing a member for dispatch, after selection already ran. */
  observe(error: ModelDeniedError): void;
  /**
   * Routes a member for dispatch, or null when its destination is denied. A denied destination
   * is never dispatched: selection already excluded it, so this only fires for a pick that
   * predates the policy read. The denial is recorded so a ladder that ends here owes the policy
   * refusal, not an availability answer that invites a retry. Any other routing error propagates.
   */
  route(provider: string, model: string): ReturnType<typeof routeConcreteModel> | null;
  /**
   * The 403 for a ladder with no permitted destination left, or undefined otherwise.
   *
   * `members` is the ladder being answered for. The refusal is owed only when every one of them is
   * denied right now: a permitted member that is merely cooling down, disabled or out of quota
   * keeps the availability answer, because a retry later would be served. Without `members` the
   * answer rests on the denials observed alone (a caller that has no ladder to weigh).
   */
  response(members?: Iterable<{ provider: string; model: string }>): Response | undefined;
}

export function comboDenialPolicy(
  config: OcxConfig,
  requestedModel: string,
  logCtx: RequestLogContext,
  resolveTarget: (target: { provider: string; model: string }) => ReturnType<typeof routeConcreteModel> =
    target => routeComboTargetModel(config, target),
): ComboDenialPolicy {
  const verdicts = new Map<string, boolean>();
  let firstDenial: ModelDeniedError | undefined;
  // Read against the live config, uncached: selection and dispatch read it at different moments,
  // and a reload in between must be able to move a member either way.
  const deniedNow = (provider: string, model: string): boolean => {
    try {
      resolveTarget({ provider, model });
      return false;
    } catch (error) {
      if (!(error instanceof ModelDeniedError)) return false;
      firstDenial ??= error;
      return true;
    }
  };
  return {
    denies(provider, model) {
      const key = `${provider}\u0000${model}`;
      const known = verdicts.get(key);
      if (known !== undefined) return known;
      // Any other routing failure keeps its existing surface: the member is not excluded here,
      // so the selection and dispatch path reports what it always reported.
      const denied = deniedNow(provider, model);
      verdicts.set(key, denied);
      return denied;
    },
    observe(error) {
      firstDenial ??= error;
    },
    route(provider, model) {
      try {
        return resolveTarget({ provider, model });
      } catch (error) {
        if (!(error instanceof ModelDeniedError)) throw error;
        firstDenial ??= error;
        return null;
      }
    },
    response(members) {
      if (members !== undefined) {
        let any = false;
        for (const member of members) {
          any = true;
          if (!deniedNow(member.provider, member.model)) return undefined;
        }
        if (!any) return undefined;
      }
      if (!firstDenial) return undefined;
      return modelDeniedResponse(projectModelDeniedLog(firstDenial, logCtx, requestedModel));
    },
  };
}

/**
 * The members a policy refusal is weighed against. The JEV decision backend is not a destination
 * the ladder bills for the turn, so it never keeps an all-denied ladder "permitted".
 */
export function comboBilledMembers<T extends { provider: string }>(targets: readonly T[]): T[] {
  return targets.filter(target => target.provider !== JEV_PROVIDER_ID);
}
