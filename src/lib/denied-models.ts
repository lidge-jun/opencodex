/**
 * Hard model denylist — the routing half.
 *
 * `src/config/schema/denied-models.ts` owns the shape; this module owns the matching
 * rule and the refusal. Keep it dependency-light: `src/router.ts` is on every request
 * path and must not pull in an optional subsystem (see AGENTS.md).
 *
 * Matching is against the RESOLVED destination, never the caller's selector. A model can
 * be reached through a raw `provider/model` string, a Codex-facing one-slash slug, a
 * provider alias, a combo, a policy candidate, a sub-agent fallback or a compaction
 * override; a list compared against the requested string would authorize one destination
 * and reach another.
 */
import { slugEquals } from "../providers/slug-codec";
import { markProxyError } from "./client-error-body";
import type { RequestLogContext } from "../server/request-log";

/** A resolved destination the denylist is evaluated against. */
export interface DeniedModelRoute {
  readonly providerName: string;
  readonly modelId: string;
}

/**
 * Is this resolved destination denied?
 *
 * Three entry forms, each matched deliberately:
 * - `provider/model` and its encoded one-slash spelling match that exact destination
 *   (`slugEquals`, so a legacy raw value keeps working after the catalog moved to the
 *   encoded form);
 * - a bare entry matches a native slash-free model id on ANY provider, which is how a
 *   vendor slug that carries no provider segment on the wire is expressed.
 *
 * A bare entry never matches a routed `provider/model` destination by its model half:
 * `gemini-3.8-flash` must not silently deny `vertex/google/gemini-3.8-flash`, because the
 * operator named a different destination. Write the qualified selector for that.
 */
export function isDeniedModel(
  deniedModels: readonly string[] | undefined,
  route: DeniedModelRoute,
): boolean {
  if (!Array.isArray(deniedModels) || deniedModels.length === 0) return false;
  const modelId = route.modelId;
  const providerName = route.providerName;
  for (const entry of deniedModels) {
    if (typeof entry !== "string") continue;
    const value = entry.trim();
    if (!value) continue;
    if (value.includes("/")) {
      if (slugEquals(value, providerName, modelId)) return true;
      continue;
    }
    // Bare entry: only a bare destination, never the model half of a qualified one.
    if (!modelId.includes("/") && value === modelId) return true;
  }
  return false;
}

/** The first configured entry that denies this destination, for the refusal message. */
export function matchingDeniedModel(
  deniedModels: readonly string[] | undefined,
  route: DeniedModelRoute,
): string | undefined {
  if (!Array.isArray(deniedModels)) return undefined;
  return deniedModels.find(entry => {
    if (typeof entry !== "string") return false;
    const value = entry.trim();
    if (!value) return false;
    if (value.includes("/")) return slugEquals(value, route.providerName, route.modelId);
    return !route.modelId.includes("/") && value === route.modelId;
  });
}

/**
 * A request that asked for a destination the operator denied.
 *
 * Carries the selector the client sent so the caller can tell which of its own requests
 * was refused, plus the denied destination for the server log. The message names the
 * model, never a credential or an upstream URL.
 */
export class ModelDeniedError extends Error {
  /** What the client asked for, verbatim. */
  readonly requestedModel: string;
  /** The resolved provider the request would have billed. */
  readonly deniedProvider: string;
  /** The resolved model the request would have billed. */
  readonly deniedModel: string;
  /** The configured `deniedModels` entry that matched. */
  readonly policyEntry: string;

  constructor(requestedModel: string, route: DeniedModelRoute, policyEntry: string) {
    super(`model ${requestedModel} is denied by this proxy's deniedModels policy`);
    this.name = "ModelDeniedError";
    this.requestedModel = requestedModel;
    this.deniedProvider = route.providerName;
    this.deniedModel = route.modelId;
    this.policyEntry = policyEntry;
  }
}

/** Stable wire type for a denylist refusal: distinct from a typo and from a key scope. */
export const MODEL_DENIED = "model_denied";

/** The HTTP body a denylist refusal returns. */
export function modelDeniedBody(error: ModelDeniedError): {
  error: { type: string; code: string; message: string; model: string };
} {
  return {
    error: {
      type: MODEL_DENIED,
      code: MODEL_DENIED,
      message: error.message,
      model: error.requestedModel,
    },
  };
}

/**
 * The refusal a denied request gets: 403.
 *
 * Not 404: the model may well exist upstream, and reporting "not found" would invite a
 * client to retry with a different spelling of the same denied destination — or to read
 * the refusal as its own credential problem. 403 states the truth: this proxy will not
 * route it.
 */
export function modelDeniedResponse(error: ModelDeniedError): Response {
  const response = new Response(JSON.stringify(modelDeniedBody(error)), {
    status: 403,
    headers: { "Content-Type": "application/json" },
  });
  // Same presentation channel a key-scope refusal uses: the proxy decided this, the
  // upstream never answered.
  return markProxyError(response, "scope");
}

/**
 * Record a denylist refusal on the request log before the caller answers.
 *
 * Mirrors `projectAdmissionModelDeniedLog`: the client-facing label stays the selector the
 * client sent, while the resolved destination is available on the error for the server side.
 */
export function projectModelDeniedLog(
  error: ModelDeniedError,
  logCtx: RequestLogContext,
  requestedModel = error.requestedModel,
): ModelDeniedError {
  logCtx.requestedModel = requestedModel;
  return requestedModel === error.requestedModel ? error : new ModelDeniedError(requestedModel, {
    providerName: error.deniedProvider, modelId: error.deniedModel,
  }, error.policyEntry);
}

/**
 * Throw when the resolved destination is denied.
 *
 * Call at the point a route becomes concrete, mirroring `assertRouteAllowedByScope`:
 * every path that produces or re-produces a route passes through it, so aliases, combos,
 * policy candidates and fallbacks are all covered by one check.
 */
export function assertModelNotDenied(
  deniedModels: readonly string[] | undefined,
  requestedModel: string,
  route: DeniedModelRoute,
): void {
  const entry = matchingDeniedModel(deniedModels, route);
  if (entry !== undefined) {
    throw new ModelDeniedError(requestedModel, route, entry);
  }
}
