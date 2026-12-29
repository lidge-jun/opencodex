import { slugEquals } from "../providers/slug-codec";
import { markProxyError } from "./client-error-body";
import type { RequestLogContext } from "../server/request-log";

export interface DeniedModelRoute {
  readonly providerName: string;
  readonly modelId: string;
}

/** Is this resolved destination denied? */
export function isDeniedModel(
  deniedModels: readonly string[] | undefined,
  route: DeniedModelRoute,
): boolean {
  return matchingDeniedModel(deniedModels, route) !== undefined;
}

function entryDenies(entry: unknown, route: DeniedModelRoute): boolean {
  if (typeof entry !== "string") return false;
  const value = entry.trim();
  if (!value) return false;
  if (value.includes("/")) return slugEquals(value, route.providerName, route.modelId);
  // Bare entry: only a bare destination, never the model half of a qualified one.
  return !route.modelId.includes("/") && value === route.modelId;
}

/** The first configured entry that denies this destination, for the refusal message. */
export function matchingDeniedModel(
  deniedModels: readonly string[] | undefined,
  route: DeniedModelRoute,
): string | undefined {
  if (!Array.isArray(deniedModels) || deniedModels.length === 0) return undefined;
  return deniedModels.find(entry => entryDenies(entry, route));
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
  readonly deniedProvider: string;
  readonly deniedModel: string;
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

/** The refusal a denied request gets: 403. */
export function modelDeniedResponse(error: ModelDeniedError): Response {
  const response = new Response(JSON.stringify(modelDeniedBody(error)), {
    status: 403,
    headers: { "Content-Type": "application/json" },
  });
  // Same presentation channel a key-scope refusal uses: the proxy decided this, the
  // upstream never answered.
  return markProxyError(response, "scope");
}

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
