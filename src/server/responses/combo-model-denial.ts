import { ModelDeniedError, modelDeniedResponse, projectModelDeniedLog } from "../../lib/denied-models";
import { routeConcreteModel } from "../../router";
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
  /** The 403 for a ladder that found nothing but denied members, or undefined when none were. */
  response(): Response | undefined;
}

export function comboDenialPolicy(
  config: OcxConfig,
  requestedModel: string,
  logCtx: RequestLogContext,
): ComboDenialPolicy {
  const verdicts = new Map<string, boolean>();
  let firstDenial: ModelDeniedError | undefined;
  return {
    denies(provider, model) {
      const key = `${provider}\u0000${model}`;
      const known = verdicts.get(key);
      if (known !== undefined) return known;
      let denied: boolean;
      try {
        routeConcreteModel(config, `${provider}/${model}`);
        denied = false;
      } catch (error) {
        denied = error instanceof ModelDeniedError;
        // Any other routing failure keeps its existing surface: the member is not excluded here,
        // so the selection and dispatch path reports what it always reported.
        if (denied) firstDenial ??= error as ModelDeniedError;
      }
      verdicts.set(key, denied);
      return denied;
    },
    observe(error) {
      firstDenial ??= error;
    },
    response() {
      if (!firstDenial) return undefined;
      return modelDeniedResponse(projectModelDeniedLog(firstDenial, logCtx, requestedModel));
    },
  };
}
