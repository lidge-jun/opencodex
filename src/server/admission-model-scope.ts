import { projectLocalModelRefusalLog } from "./request-log-failure-detail";
import { clientFacingModelLabel, clientFacingModelText, type ClientFacingModelLabel } from "../lib/error-destination";
import { markProxyError } from "../lib/client-error-body";
import type { DataPlaneAdmission } from "./auth-cors";
import { isApiAuthRequired } from "./auth-cors";
import type { OcxApiKeyEntry, OcxConfig } from "../types";
import { markLocalRefusalNonReplayable } from "../lib/upstream-retry";
import { budgetCoversDestination, type BudgetExclusion } from "./api-key-budgets/policy";
import { apiKeyBudgetExclusions } from "./api-key-budgets/runtime";
import { xaiOauthFastLogicalModel } from "../providers/xai-fast-model";

/**
 * Per-admission-key model and provider scope.
 *
 * A hub that serves several clients with their own `ocx_data_…` keys needs a
 * mail or cron key to be unable to spend a coding key's Grok or Claude quota.
 * Hub-level model selection cannot express that: it hides a model from
 * everyone or from no one (#5049).
 *
 * Two rules decide what this is and is not:
 *
 * A scope names DESTINATIONS, not selectors. It is evaluated against the
 * resolved route — the provider and model a turn will actually bill — never
 * against the string the client sent. A client-supplied label is not a
 * permission subject: alias resolution, a combo pick, a policy fallback and a
 * compaction override all rewrite that string, so a scope checked before them
 * would authorize one destination and reach another.
 *
 * A scope is never management authority. It narrows which models an inference
 * key may call and grants nothing else; reading or editing a scope stays on
 * the management credential.
 */
export interface AdmissionModelScope {
  /** Every inherited scope must also admit the final destination. */
  readonly allOf?: readonly AdmissionModelScope[];
  /** Resolved provider names this key may reach. Empty means every provider. */
  readonly providers: readonly string[];
  /** Resolved destinations this key may reach. Empty means every model. */
  readonly models: readonly string[];
  /**
   * Destinations an exhausted budget closes until its period resets. Checked after the two lists
   * above, by the same predicate, so every site that enforces the scope enforces the budget too.
   */
  readonly excluded?: readonly BudgetExclusion[];
}

/** The resolved destination a scope decision is made about. */
export interface ScopedRoute {
  readonly providerName: string;
  readonly modelId: string;
}

const normalize = (value: string): string => value.trim().toLowerCase();

/**
 * Whether an exhausted budget's exclusion still closes this destination. A scope captured at
 * authentication can outlive the budget's period (an Advisor hop after midnight UTC); once its
 * reset has passed the exclusion closes nothing, as a fresh admission would read it.
 * Usage is bucketed under a serving lane's logical model (an xAI Fast request under `grok-4.7`,
 * not the `grok-4.7-build-fast` id it is sent as), so the budget that counts the lane closes it.
 * The configured lists keep matching the wire id.
 */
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

/**
 * Read the scope a stored key declares, including what its exhausted budgets close. An entry with
 * neither list and no exhausted budget is unrestricted. `budgets: false` reads the configured
 * lists alone, which is what a catalog listing shows.
 */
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
  config: Pick<OcxConfig, "apiKeys">,
  admission: DataPlaneAdmission | undefined,
  options: { budgets?: boolean } = {},
): AdmissionModelScope | undefined {
  const entry = admission?.kind === "configured"
    ? (config.apiKeys ?? []).find(key => key.id === admission.keyId) : undefined;
  const entryOptions = admission?.callerPolicy ? { ...options, budgets: false } : options;
  return intersectAdmissionModelScopes(entry ? admissionModelScopeOf(entry, entryOptions) : undefined, admission?.callerPolicy?.modelScope);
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

/**
 * Does this scope admit this resolved destination?
 *
 * The two lists are independent conditions and both must hold when both are
 * declared: a key allowed one provider and one model may not reach that
 * model on a different provider, which is what a combo child or a policy
 * fallback would otherwise do while the requested selector stayed the same.
 *
 * A model entry matches the bare resolved model id or the fully qualified
 * `provider/model` form, so an operator can scope one model everywhere or
 * pin it to a single provider without a second field.
 */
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

/**
 * When the exhausted budgets closing this destination reopen it, when that is why the scope refuses
 * it. A destination outside the configured lists is a scope refusal even if a budget also covers it.
 * Every covering exclusion, in this scope and in each inherited one, has to reset before the
 * destination reopens, so the latest reset applies, and none when any of them never resets.
 * A budget whose consumption cannot be counted yet closes it only for now: `unavailable` when no
 * exhausted budget covers it too, since an exhausted one decides when it reopens.
 */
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

/**
 * A request that asked for a destination its key may not reach.
 *
 * Carries the selector the client sent rather than the destination it resolved
 * to: the caller needs to know which of its own requests was refused, and a
 * key that may not reach a provider has no business learning that an alias it
 * named points there. The resolved destination goes to the server log.
 */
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

/**
 * The refusal for a combo whose every target the scope closed, given each target's refusal in pick
 * order. Each target a budget closed reopens on its own, so the combo can answer again at the
 * earliest of those reopenings; a target closed by a `total` budget counts only when none of the
 * others reopens. A target closed only while its budget's consumption cannot be counted reopens
 * soonest. With no target closed by a budget, the last refusal stands as a plain scope refusal.
 * A refusal whose budget reset while the combo waited (a cooldown wait across midnight UTC) no
 * longer describes a closed target, so it is left out unless nothing else was refused.
 */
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

/**
 * How a refusal names a destination whose model nobody stated.
 *
 * This is message vocabulary, never a model id. It is not compared against
 * `allowedModels`, so an operator who copies it out of a refusal into a list
 * cannot grant "whatever the upstream picks" — the one destination a model list
 * is unable to describe.
 */
export const UNNAMED_DESTINATION_MODEL = "(unnamed)";

/**
 * The HTTP body a scope refusal returns. 403: authenticated, not permitted.
 *
 * A budget refusal keeps the scope type, so clients and combo failover that already understand a
 * scope refusal treat it the same way, and adds `code` and `resets_at` for those that want to say
 * why: `key_budget_exceeded` with its reset, or `key_budget_usage_unavailable` without one while
 * the budget's consumption cannot be counted. `resets_at` is in epoch seconds, as in the usage-limit envelope
 * (`formatUsageLimitReachedResponse`). It is not a 429: Codex and the SDKs retry a 429, and an
 * exhausted budget does not come back before its reset.
 */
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

/**
 * The refusal a scoped request gets: 403, not 404.
 *
 * The key authenticated; it simply may not reach this destination. Reporting
 * "not found" instead would tell a client its credential is wrong and invite
 * it to retry with another, and would make an operator's own denial
 * indistinguishable from a typo in the model name.
 */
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

/**
 * Refuse a resolved destination this key may not reach.
 *
 * Every request-path site that produces or re-produces a route calls this, so
 * the direct name, an alias, a combo child, a policy or subagent fallback and
 * a compaction override are all checked at the point they become concrete
 * rather than once at the front door.
 */
export function assertRouteAllowedByScope(
  scope: AdmissionModelScope | undefined,
  requestedModel: ClientFacingModelLabel,
  route: ScopedRoute,
): void {
  if (!routeAllowedByScope(scope, route)) {
    throw new AdmissionModelDeniedError(requestedModel, route, scope);
  }
}

/**
 * The refusal a non-routed data-plane surface returns, or undefined when the
 * destination is permitted.
 *
 * The Responses path resolves a route inside a try/catch and throws from the
 * point the destination becomes concrete. The endpoints beside it -- images,
 * audio, voice and the search relay -- have no router and no such boundary:
 * each picks its own upstream inline and returns a Response. This is the same
 * predicate against the same kind of resolved destination, shaped for that
 * control flow, so a key that may not reach a provider is refused identically
 * whichever surface it asked through.
 *
 * `destination.modelId` is undefined when nobody named the model this request
 * will run: the relay copies the body and the upstream picks, or a voice join
 * attaches to a call this process never recorded. A key with a model list is
 * then refused, because no entry in that list can describe the destination; a
 * key scoped only by provider is judged on the provider alone.
 */
export function admissionScopeDenial(
  config: Pick<OcxConfig, "apiKeys">,
  admission: DataPlaneAdmission | undefined,
  requestedModel: string | undefined,
  destination: { readonly providerName: string; readonly modelId: string | undefined },
): Response | undefined {
  const scope = resolveAdmissionModelScope(config, admission);
  if (destinationAllowedByScope(scope, destination)) return undefined;
  return admissionModelDeniedResponse(new AdmissionModelDeniedError(
    clientFacingModelLabel(requestedModel, requestedModel === undefined ? "unnamed" : "requested"),
    {
      providerName: destination.providerName,
      modelId: destination.modelId,
    },
    scope,
  ));
}
