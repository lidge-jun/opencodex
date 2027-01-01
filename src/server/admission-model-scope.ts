import { projectLocalModelRefusalLog } from "./request-log-failure-detail";
import { clientFacingModelLabel, clientFacingModelText, type ClientFacingModelLabel } from "../lib/error-destination";
import { markProxyError } from "../lib/client-error-body";
import type { DataPlaneAdmission } from "./auth-cors";
import { isApiAuthRequired } from "./auth-cors";
import type { OcxApiKeyEntry, OcxConfig } from "../types";
import { markLocalRefusalNonReplayable } from "../lib/upstream-retry";
import { budgetCoversDestination, type BudgetExclusion } from "./api-key-budgets/policy";
import { apiKeyBudgetExclusions } from "./api-key-budgets/runtime";
import { providerSpendExclusions, reserveProviderTurn } from "./provider-spend-limits";
import type { AdmissionLease } from "../lib/admission";
import { xaiOauthFastLogicalModel } from "../providers/xai-fast-model";

/** Per-admission-key model and provider scope. */
export interface AdmissionModelScope {
  readonly allOf?: readonly AdmissionModelScope[];
  readonly providers: readonly string[];
  readonly models: readonly string[];
  readonly excluded?: readonly BudgetExclusion[];
}

export interface ScopedRoute {
  readonly providerName: string;
  readonly modelId: string;
}

const normalize = (value: string): string => value.trim().toLowerCase();

function exclusionCloses(exclusion: BudgetExclusion, providerName: string, modelId: string | undefined): boolean {
  if (exclusion.resetsAt !== null && exclusion.resetsAt <= Date.now()) return false;
  const accounted = modelId === undefined ? undefined : xaiOauthFastLogicalModel(providerName, modelId);
  return budgetCoversDestination(exclusion, providerName, modelId)
    || (accounted !== undefined && budgetCoversDestination(exclusion, providerName, accounted));
}

/** Does this scope admit this provider on its own terms? */
function providerAllowedByScope(scope: AdmissionModelScope, providerName: string): boolean {
  return scope.providers.length === 0 || scope.providers.includes(normalize(providerName));
}

function unnamedDestinationAllowedByScope(scope: AdmissionModelScope, providerName: string): boolean {
  return providerAllowedByScope(scope, providerName) && scope.models.length === 0
    && !scope.excluded?.some(exclusion => exclusionCloses(exclusion, providerName, undefined))
    && (scope.allOf?.every(part => unnamedDestinationAllowedByScope(part, providerName)) ?? true);
}

function normalizedList(values: readonly string[] | undefined): readonly string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string") continue;
    const normalized = normalize(value);
    if (normalized) seen.add(normalized);
  }
  return [...seen];
}

export function admissionModelScopeOf(
  entry: Pick<OcxApiKeyEntry, "allowedProviders" | "allowedModels"> & Partial<Pick<OcxApiKeyEntry, "id" | "budgets">>,
  options: { budgets?: boolean } = {},
): AdmissionModelScope | undefined {
  const providers = normalizedList(entry.allowedProviders);
  const models = normalizedList(entry.allowedModels);
  const excluded = options.budgets !== false && entry.id !== undefined
    ? apiKeyBudgetExclusions({ id: entry.id, budgets: entry.budgets })
    : undefined;
  if (providers.length === 0 && models.length === 0 && !excluded) return undefined;
  return { providers, models, ...(excluded ? { excluded } : {}) };
}

/**
 * The scope that applies to one request, or undefined when nothing is scoped.
 *
 * Only a configured key carries a scope. The environment token and loopback
 * admission have no stored record to attach one to, so they stay unrestricted;
 * an operator who wants them narrowed issues a configured key instead.
 *
 * An internal hop's admission (one carrying `callerPolicy`) is the credential the proxy chose for
 * it. That key's lists bind the hop, but its budgets are not the caller's to spend; the caller
 * policy carries the caller's own.
 */
export function resolveAdmissionModelScope(
  config: Pick<OcxConfig, "apiKeys" | "providerSpendLimits">,
  admission: DataPlaneAdmission | undefined,
  options: { budgets?: boolean } = {},
): AdmissionModelScope | undefined {
  const entry = admission?.kind === "configured"
    ? (config.apiKeys ?? []).find(key => key.id === admission.keyId) : undefined;
  const entryOptions = admission?.callerPolicy ? { ...options, budgets: false } : options;
  const caller = intersectAdmissionModelScopes(entry ? admissionModelScopeOf(entry, entryOptions) : undefined, admission?.callerPolicy?.modelScope);
  const excluded = options.budgets === false ? undefined : providerSpendExclusions(config.providerSpendLimits);
  return excluded?.length ? intersectAdmissionModelScopes(caller, { providers: [], models: [], excluded }) : caller;
}

export function providerReservationScope(config: Pick<OcxConfig, "providerSpendLimits">, provider: string, turn?: AdmissionLease): AdmissionModelScope | undefined {
  const refusal = reserveProviderTurn(config.providerSpendLimits, provider, turn);
  return refusal && { providers: [], models: [], excluded: [refusal] };
}

export function intersectAdmissionModelScopes(a: AdmissionModelScope | undefined, b: AdmissionModelScope | undefined): AdmissionModelScope | undefined {
  return a && b ? { providers: [], models: [], allOf: [a, b] } : a ?? b;
}

/** Consent comes from stored operator config, never request headers. Use the full listener config. */
export function admissionMayUseMeteredComboTargets(
  config: Pick<OcxConfig, "apiKeys" | "hostname">,
  admission: DataPlaneAdmission | undefined,
  combo?: { allowMeteredTargets?: boolean },
): boolean {
  const caller = admission?.callerPolicy;
  if (caller && (!caller.allowMeteredComboTargets || caller.meteredRequiresComboOptIn && combo?.allowMeteredTargets !== true)) return false;
  if (admission?.kind === "configured") {
    const entry = (config.apiKeys ?? []).find(key => key.id === admission.keyId);
    return entry?.allowMeteredComboTargets === true;
  }
  // A loopback-admitted internal hop's captured policy already holds this branch's decision for
  // its listener, or the consent of the validated key it presented (#7894); it was checked above.
  if (admission?.kind === "loopback" && caller) return true;
  // Linked ingress always carries keyed admission, even when the primary bind is loopback.
  // A secondary loopback listener on a public proxy does not qualify either.
  return (!admission || admission.kind === "loopback")
    && !isApiAuthRequired(config) && combo?.allowMeteredTargets === true;
}

/** Does this scope admit this resolved destination? */
export function routeAllowedByScope(
  scope: AdmissionModelScope | undefined,
  route: ScopedRoute,
): boolean {
  if (!scope) return true;
  if (scope.allOf?.some(part => !routeAllowedByScope(part, route))) return false;
  const model = normalize(route.modelId);
  if (!providerAllowedByScope(scope, route.providerName)) return false;
  if (scope.excluded?.some(exclusion => exclusionCloses(exclusion, route.providerName, route.modelId))) return false;
  if (scope.models.length === 0) return true;
  return scope.models.includes(model) || scope.models.includes(normalize(route.providerName) + "/" + model);
}

/**
 * Does this scope admit a destination whose model may be unnamed? A named model is judged like any
 * route. An unnamed one is admitted only when no model list and no exhausted model budget could
 * exclude it, because neither can be shown to leave it out.
 */
export function destinationAllowedByScope(
  scope: AdmissionModelScope | undefined,
  destination: { readonly providerName: string; readonly modelId: string | undefined },
): boolean {
  if (!scope) return true;
  return destination.modelId === undefined
    ? unnamedDestinationAllowedByScope(scope, destination.providerName)
    : routeAllowedByScope(scope, { providerName: destination.providerName, modelId: destination.modelId });
}

// When the exhausted budgets closing this destination reopen it, when that is why the scope refuses
// it.
function budgetClosing(
  scope: AdmissionModelScope | undefined,
  route: { readonly providerName: string; readonly modelId: string | undefined },
): { readonly resetsAt: number | null; readonly unavailable?: true } | undefined {
  if (!scope) return undefined;
  if (!destinationAllowedByScope(withoutBudgets(scope), route)) return undefined;
  const covering = coveringBudgetExclusions(scope, route);
  if (covering.length === 0) return undefined;
  const exhausted = covering.filter(exclusion => exclusion.unavailable !== true);
  if (exhausted.length === 0) return { resetsAt: null, unavailable: true };
  const resets = exhausted.map(exclusion => exclusion.resetsAt);
  if (resets.includes(null)) return { resetsAt: null };
  return { resetsAt: Math.max(...resets.filter(reset => reset !== null)) };
}

function coveringBudgetExclusions(
  scope: AdmissionModelScope,
  route: { readonly providerName: string; readonly modelId: string | undefined },
): BudgetExclusion[] {
  return [
    ...(scope.allOf ?? []).flatMap(part => coveringBudgetExclusions(part, route)),
    ...(scope.excluded ?? []).filter(exclusion => exclusionCloses(exclusion, route.providerName, route.modelId)),
  ];
}

function withoutBudgets(scope: AdmissionModelScope): AdmissionModelScope {
  return {
    providers: scope.providers,
    models: scope.models,
    ...(scope.allOf ? { allOf: scope.allOf.map(withoutBudgets) } : {}),
  };
}

/** Wire code of a refusal caused by an exhausted API-key budget. The type stays the scope type. */
export const KEY_BUDGET_EXCEEDED = "key_budget_exceeded";
/**
 * Wire code of a refusal caused by a budget whose consumption cannot be counted yet (the history
 * import is running, or budget storage cannot be read). Temporary: the client waits and retries.
 */
export const KEY_BUDGET_USAGE_UNAVAILABLE = "key_budget_usage_unavailable";
export function isBudgetRefusalCode(code: unknown): code is typeof KEY_BUDGET_EXCEEDED | typeof KEY_BUDGET_USAGE_UNAVAILABLE {
  return code === KEY_BUDGET_EXCEEDED || code === KEY_BUDGET_USAGE_UNAVAILABLE;
}

/** A request that asked for a destination its key may not reach. */
export class AdmissionModelDeniedError extends Error {
  readonly requestedModel: string;
  readonly deniedProvider: string;
  readonly deniedModel: string;
  /**
   * Set when a budget, not the configured lists, closed the destination: exhausted until
   * `resetsAt`, or `unavailable` while its consumption cannot be counted.
   */
  readonly budget?: { readonly resetsAt: number | null; readonly unavailable?: true };
  /**
   * `scope` is the scope that refused the route. Passing it lets the refusal say that a budget
   * ran out, and when it resets, instead of reporting a model the key may normally reach as
   * not allowed.
   * An unnamed destination passes `modelId: undefined`; the marker only names it.
   */
  constructor(
    requestedModel: ClientFacingModelLabel,
    route: { readonly providerName: string; readonly modelId: string | undefined },
    scope?: AdmissionModelScope,
  ) {
    const closing = budgetClosing(scope, route);
    const label = clientFacingModelText(requestedModel);
    super(closing?.unavailable
      ? "API key budget usage is temporarily unavailable for model " + label + "; retry shortly"
      : closing
        ? "API key budget exhausted for model " + label
          + (closing.resetsAt === null ? "" : " until " + new Date(closing.resetsAt).toISOString())
        : "model " + label + " is not allowed for this API key");
    this.name = "AdmissionModelDeniedError";
    this.requestedModel = label;
    this.deniedProvider = route.providerName;
    this.deniedModel = route.modelId ?? UNNAMED_DESTINATION_MODEL;
    if (closing) this.budget = closing;
  }
}

export function earliestReopeningRefusal(refusals: readonly AdmissionModelDeniedError[]): AdmissionModelDeniedError {
  const now = Date.now();
  const current = refusals.filter(refusal => refusal.budget === undefined
    || refusal.budget.resetsAt === null || refusal.budget.resetsAt > now);
  const standing = current.length > 0 ? current : refusals;
  const closedByBudget = standing.filter(refusal => refusal.budget !== undefined);
  if (closedByBudget.length === 0) return standing.at(-1)!;
  const reopensAt = (refusal: AdmissionModelDeniedError): number => refusal.budget?.unavailable
    ? Number.NEGATIVE_INFINITY
    : refusal.budget?.resetsAt ?? Number.POSITIVE_INFINITY;
  return closedByBudget.reduce((earliest, refusal) => reopensAt(refusal) < reopensAt(earliest) ? refusal : earliest);
}

/** Stable wire type for a scope refusal. */
export const MODEL_NOT_ALLOWED_FOR_KEY = "model_not_allowed_for_key";

/** How a refusal names a destination whose model nobody stated. */
export const UNNAMED_DESTINATION_MODEL = "(unnamed)";

/** The HTTP body a scope refusal returns. */
export function admissionModelDeniedBody(error: AdmissionModelDeniedError): {
  error: { type: string; message: string; model: string; code?: string; resets_at?: number };
} {
  return {
    error: {
      type: MODEL_NOT_ALLOWED_FOR_KEY,
      message: error.message,
      model: error.requestedModel,
      ...(error.budget ? { code: error.budget.unavailable ? KEY_BUDGET_USAGE_UNAVAILABLE : KEY_BUDGET_EXCEEDED } : {}),
      ...(error.budget && error.budget.resetsAt !== null ? { resets_at: Math.ceil(error.budget.resetsAt / 1000) } : {}),
    },
  };
}

/** Project scope refusals before any caller finalizes its request log. */
export function projectAdmissionModelDeniedLog(error: AdmissionModelDeniedError, logCtx: import("./request-log").RequestLogContext): AdmissionModelDeniedError {
  projectLocalModelRefusalLog(logCtx, clientFacingModelLabel(error.requestedModel,
    error.requestedModel === UNNAMED_DESTINATION_MODEL ? "unnamed" : "requested"));
  logCtx.requestedModel = error.requestedModel;
  return error;
}

export function admissionModelDeniedResponse(error: AdmissionModelDeniedError): Response {
  const response = new Response(JSON.stringify(admissionModelDeniedBody(error)), {
    status: 403,
    headers: { "Content-Type": "application/json" },
  });
  markLocalRefusalNonReplayable(response);
  return markProxyError(response, "scope");
}

/** Refuse a resolved destination this key may not reach. */
export function assertRouteAllowedByScope(
  scope: AdmissionModelScope | undefined,
  requestedModel: ClientFacingModelLabel,
  route: ScopedRoute,
): void {
  if (!routeAllowedByScope(scope, route)) {
    throw new AdmissionModelDeniedError(requestedModel, route, scope);
  }
}

// The refusal a non-routed data-plane surface returns, or undefined when the destination is
// permitted.
export function admissionScopeDenial(
  config: Pick<OcxConfig, "apiKeys" | "providerSpendLimits">,
  admission: DataPlaneAdmission | undefined,
  requestedModel: string | undefined,
  destination: { readonly providerName: string; readonly modelId: string | undefined },
  reservation?: { turn?: AdmissionLease },
): Response | undefined {
  let scope = resolveAdmissionModelScope(config, admission);
  if (destinationAllowedByScope(scope, destination)) {
    if (!reservation) return undefined;
    scope = providerReservationScope(config, destination.providerName, reservation.turn);
    if (!scope) return undefined;
  }
  return admissionModelDeniedResponse(new AdmissionModelDeniedError(
    clientFacingModelLabel(requestedModel, requestedModel === undefined ? "unnamed" : "requested"),
    {
      providerName: destination.providerName,
      modelId: destination.modelId,
    },
    scope,
  ));
}
