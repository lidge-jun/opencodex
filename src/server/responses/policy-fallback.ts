import { markInternalRequestBody } from "../request-decompress";
import { comboFailureDecision, isProviderModerationRefusal } from "../../combos/failover";
import { readBoundedResponseBody } from "../../lib/bounded-body";
import { isVerifiedModelNotInPlanResponse } from "../../lib/errors";
import { isShadowSourceModel } from "../../lib/shadow-call";
import { isAutomaticReplayBlocked, replayRefusalBodyCode } from "../../lib/upstream-retry";
import { finishRequestAttempt, type RequestLogContext } from "../request-log";
import { restoreLocalFailureState, takeLocalFailureState, type LocalFailureState } from "../request-log-failure-detail";
import { linkRequestSessionLane } from "../request-log-conversation";
import type { OcxConfig } from "../../types";
import type { RouteCandidateTrace, RouteDecisionTraceV1 } from "../../routing/trace";
import { handleResponses as handleResponsesCore } from "./core";
import { openRequestTaskRecovery, releaseRequestTaskRecovery, type RequestTaskRecovery } from "./agent-task-recovery";
import { requestPacingOverloadResponse } from "./pacing-overload";
import { captureExplicitOpenAiCallerAuth } from "../../providers/openai-sidecar";
import { captureCallerDirectAuth } from "../../providers/caller-authorization";
import { resolvePolicyProfileId } from "../../routing/profile";
import { parseSyntheticRowId } from "../fast-row";
import { routeConcreteModel } from "../../router";
import { refuseMandatoryToolChoice } from "./mandatory-tool-choice";
import { isPolicyCandidateRefusal, isMandatoryToolChoiceRefusal, forcedToolChoiceRefusalModel, policyWireDestination, type PolicyRequestScope } from "./policy-request-scope";
import { fallbackTriggerForStatus, guardFallbackHop } from "../../routing/fallback-policy";
import { captureAdmissionPolicy } from "../capture-admission-policy";
import { captureHostedAdvisorSpendScope } from "./hosted-advisor-spend";
import { upstreamCodeForComboFailure } from "../../bridge/errors";

type CoreHandler = typeof handleResponsesCore;
type CoreOptions = Parameters<CoreHandler>[3];

export interface PolicyFallbackDeps {
  runCore?: CoreHandler;
}

function candidateKey(candidate: Pick<RouteCandidateTrace, "provider" | "model">): string {
  return `${candidate.provider}\u0000${candidate.model}`;
}

/**
 * OCX-11: the destination a candidate physically dispatches to, after provider aliases and
 * blockedModelRedirects, so the fallback guard compares where requests really go. A candidate
 * that does not resolve keeps its own selector.
 */
function resolvedPolicyTarget(
  config: OcxConfig,
  candidate: Pick<RouteCandidateTrace, "provider" | "model">,
): { provider: string; model: string } {
  try {
    const routed = routeConcreteModel(config, `${candidate.provider}/${candidate.model}`);
    return { provider: routed.providerName, model: routed.modelId };
  } catch {
    return { provider: candidate.provider, model: candidate.model };
  }
}

function staysWithinPolicyAfterRedirect(
  config: OcxConfig,
  policyEligibility: ReadonlySet<string>,
  candidate: RouteCandidateTrace,
  triedDestinations: ReadonlySet<string>,
): boolean {
  try {
    // Both inspection and execution resolve the original concrete candidate, without public
    // combo/profile aliases or combo selection writes. A redirect must remain in the evaluation.
    const routed = routeConcreteModel(config, `${candidate.provider}/${candidate.model}`);
    return policyEligibility.has(`${routed.providerName}\u0000${routed.modelId}`)
      && !triedDestinations.has(policyWireDestination(routed));
  } catch {
    // A route that fails to resolve (e.g. a redirect cycle) cannot succeed on retry; its terminal
    // error is rarely hop-worthy, so keep the fallback alive for the next eligible candidate.
    return false;
  }
}

/**
 * Rank the remaining candidates from the ORIGINAL policy trace. The initial
 * decision stays immutable; fallback execution belongs in attempts[], not in a
 * rewritten decision trace.
 */
export function rankPolicyFallbackCandidates(
  trace: RouteDecisionTraceV1,
  tried: ReadonlySet<string>,
): RouteCandidateTrace[] {
  return trace.candidates
    .map((candidate, index) => ({ candidate, index }))
    .filter(({ candidate }) =>
      candidate.eligible
      && candidate.exclusions.length === 0
      && !tried.has(candidateKey(candidate)))
    .sort((left, right) => {
      const scoreDelta = (right.candidate.score?.total ?? Number.NEGATIVE_INFINITY)
        - (left.candidate.score?.total ?? Number.NEGATIVE_INFINITY);
      return scoreDelta || left.index - right.index;
    })
    .map(({ candidate }) => candidate);
}

function requestWithCandidate(
  req: Request,
  rawBody: Record<string, unknown>,
  candidate: Pick<RouteCandidateTrace, "provider" | "model">,
): Request {
  const headers = new Headers(req.headers);
  // The next candidate owns a different physical credential domain. Typed
  // admission and any claimed Claude snapshot stay in caller-owned CoreOptions.
  // The right to read this request's encrypted task stays behind too, in `requestTaskRecovery`.
  headers.delete("authorization");
  headers.delete("chatgpt-account-id");
  headers.delete("content-encoding");
  headers.delete("content-length");
  headers.set("content-type", "application/json");
  const retryRequest = new Request(req.url, {
    method: req.method,
    headers,
    body: JSON.stringify({ ...rawBody, model: `${candidate.provider}/${candidate.model}` }),
    signal: req.signal,
  });
  // A sessionless request keeps the lane it was already allocated. Without this the second
  // candidate reaches OpenCode Go under a different x-opencode-session than the first attempt,
  // which is the same conversation split the header exists to prevent.
  linkRequestSessionLane(req, markInternalRequestBody(retryRequest));
  return retryRequest;
}

function errorCodeFromText(text: string): string | undefined {
  if (!text) return undefined;
  try {
    const payload = JSON.parse(text) as { error?: { code?: unknown; type?: unknown }; code?: unknown };
    const candidate = payload.error?.code ?? payload.error?.type ?? payload.code;
    return typeof candidate === "string" ? candidate : undefined;
  } catch {
    return undefined;
  }
}

async function inspectPolicyHopCandidate(
  response: Response,
  signal?: AbortSignal,
): Promise<{ hop: boolean; bodyText?: string }> {
  if (response.status < 400 || signal?.aborted) return { hop: false };
  // A response that must not be sent again cannot open a policy-candidate retry either.
  if (isAutomaticReplayBlocked(response)) return { hop: false };
  if (isPolicyCandidateRefusal(response)) return { hop: true };
  try {
    const inspected = await readBoundedResponseBody(response.clone(), { signal });
    if (!inspected.displaySafe || inspected.truncated || replayRefusalBodyCode(inspected.text)) return { hop: false };
    const text = inspected.text;
    const hop = comboFailureDecision(response.status, text, {
      code: upstreamCodeForComboFailure(response, errorCodeFromText(text)),
      // A passthrough candidate returns its upstream body unchanged, so the code is not provenance.
      verifiedPlanRefusal: isVerifiedModelNotInPlanResponse(response),
      // The text is the whole bounded body, judged as the combo reader judges it.
      ...(text && (response.status === 400 || response.status === 422)
        ? { providerModerationRefusal: isProviderModerationRefusal(response.status, text, undefined, true) } : {}),
      // A 413 keeps dev's stop on a routing-profile route. Core delivery has already replaced the
      // provider's 413 with the proxy's own context-overflow envelope, so the original body (a
      // terminal code, or an unreadable one) is gone and cannot clear the provider-413 hop (#9017).
      ...(response.status === 413 ? { providerIntakeRefusal: false } : {}),
    }) === "hop";
    return { hop, bodyText: text };
  } catch {
    return { hop: false };
  }
}

function isPolicyDecision(trace: RouteDecisionTraceV1 | undefined): trace is RouteDecisionTraceV1 {
  return trace?.routeKind === "policy" && !!trace.profile;
}

/** Finalize the failed physical attempt so the retry receives a fresh attempt row. */
function finishFailedPolicyAttempt(logCtx: RequestLogContext, status: number): LocalFailureState {
  const attempt = logCtx.activeAttempt;
  if (attempt) {
    const startedAt = logCtx.activeAttemptStartedAt ?? Date.now();
    finishRequestAttempt(attempt, status, Math.max(0, Date.now() - startedAt), attempt.usage ?? logCtx.usage);
  }
  delete logCtx.activeAttempt;
  delete logCtx.activeAttemptStartedAt;
  delete logCtx.wireModel;
  delete logCtx.resolvedModel;
  delete logCtx.responseModelEcho;
  delete logCtx.preserveResolvedModelFromRoute;
  delete logCtx.usage;
  delete logCtx.usageFromBridge;
  delete logCtx.upstreamError;
  delete logCtx.terminalHttpStatus;
  delete logCtx.observedTerminalStatus;
  delete logCtx.terminalErrorCode;
  delete logCtx.terminalIncompleteReason;
  delete logCtx.cacheAffinity;
  delete logCtx.cacheAffinityReason;
  delete logCtx.affinityKeptEntryId;
  delete logCtx.affinityKeyEntryId;
  delete logCtx.affinityProviderName;
  delete logCtx.affinityModel;
  delete logCtx.cacheAffinityApplicable;
  delete logCtx.terminalSource;
  delete logCtx.daybreakProgramOutcome;
  delete logCtx.daybreakProgramReason;
  return takeLocalFailureState(logCtx);
}

/**
 * Run a Responses request and, only for an explicitly selected policy profile,
 * hop to the next eligible policy candidate after a retryable pre-success
 * failure. The initial policy trace remains the canonical selection evidence;
 * physical retries continue to accumulate in the existing request attempts.
 */
export async function handleResponsesWithPolicyFallback(
  req: Request,
  config: OcxConfig,
  logCtx: RequestLogContext,
  options: CoreOptions = {},
  deps: PolicyFallbackDeps = {},
): Promise<Response> {
  const taskRecovery: { handle?: RequestTaskRecovery } = {};
  try {
    return await runPolicyCandidates(req, config, logCtx, options, deps, taskRecovery);
  } finally {
    if (taskRecovery.handle) releaseRequestTaskRecovery(taskRecovery.handle);
  }
}

async function runPolicyCandidates(
  req: Request,
  config: OcxConfig,
  logCtx: RequestLogContext,
  options: NonNullable<CoreOptions>,
  deps: PolicyFallbackDeps,
  taskRecovery: { handle?: RequestTaskRecovery },
): Promise<Response> {
  const runCore = deps.runCore ?? handleResponsesCore;
  const policyScope: PolicyRequestScope = options.policyRequestScope ?? { triedDestinations: new Set() };
  let requestBodyReadNotified = false;
  let storedPool401ReplayDispatched = false;
  let rawBody: Record<string, unknown> | null = null;
  const coreOptions: CoreOptions = {
    ...options,
    advisorAdmissionPolicy: options.advisorAdmissionPolicy ?? captureAdmissionPolicy(config, options.admission, options.admissionScope),
    hostedAdvisorSpendScope: captureHostedAdvisorSpendScope(options),
    policyRequestScope: policyScope,
    requestTaskRecovery: () => rawBody && policyScope.eligibility
      ? taskRecovery.handle ??= openRequestTaskRecovery(req, rawBody.input, config) : undefined,
    openAiSidecarAuth: options.openAiSidecarAuth === undefined
      ? captureExplicitOpenAiCallerAuth(req.headers, config) : options.openAiSidecarAuth,
    nativeCallerAuth: options.nativeCallerAuth === undefined
      ? captureExplicitOpenAiCallerAuth(req.headers, config) : options.nativeCallerAuth,
    callerDirectAuth: options.callerDirectAuth === undefined
      ? captureCallerDirectAuth(req.headers, config) : options.callerDirectAuth,
    ...(options.onRequestBodyRead ? {
      onRequestBodyRead: () => {
        if (requestBodyReadNotified) return;
        requestBodyReadNotified = true;
        options.onRequestBodyRead?.();
      },
    } : {}),
    onRequestBodyParsed: body => {
      options.onRequestBodyParsed?.(body);
      if (rawBody === null && body && typeof body === "object" && !Array.isArray(body)
        && typeof (body as { model?: unknown }).model === "string") {
        const model = (body as { model: string }).model;
        const { fastRow, effortRow } = parseSyntheticRowId(model, config);
        // A shadow-intercepted request is rewritten to its configured target after this hook —
        // and that target may resolve through a routing profile. The snapshot has to exist now,
        // while the body still names the source: a captured policy route without a replay body
        // skips traversal and leaks the internal candidate refusal to the caller.
        const intercept = config.shadowCallIntercept;
        const shadowRewritable = Boolean(intercept?.enabled && intercept.model)
          && isShadowSourceModel(model, intercept?.sourceModels);
        if (resolvePolicyProfileId(config, fastRow?.baseId ?? effortRow?.baseId ?? model) === null
          && !shadowRewritable) return;
        // Recovery and other core preparation may mutate the parsed body in place. Keep an
        // immutable snapshot of the original wire body so a retry cannot serialize those
        // mutations. Object-identity metadata is re-established by each attempt, not serialized.
        rawBody = structuredClone(body as Record<string, unknown>);
      }
    },
    onStoredPool401ReplayDispatched: () => {
      storedPool401ReplayDispatched = true;
      options.onStoredPool401ReplayDispatched?.();
    },
  };
  let response: Response;
  try {
    response = await runCore(req, config, logCtx, coreOptions);
  } catch (error) {
    const overload = requestPacingOverloadResponse(error);
    if (overload) return overload;
    throw error;
  }
  const initialTrace = policyScope.decision ?? logCtx.routeDecision;
  const initialRequestedModel = logCtx.requestedModel;
  const initialRequestedAlias = logCtx.requestedAlias;
  if (!rawBody || !isPolicyDecision(initialTrace)) return response;

  const tried = new Set<string>([
    candidateKey({ provider: initialTrace.selected.provider, model: initialTrace.selected.model }),
  ]);
  const selectedCandidate = initialTrace.selected.candidateIndex === undefined ? undefined
    : initialTrace.candidates[initialTrace.selected.candidateIndex];
  if (selectedCandidate) tried.add(candidateKey(selectedCandidate));
  // Redirect eligibility needs the full evaluation membership, not the bounded trace list.
  const policyEligibility: ReadonlySet<string> = policyScope.eligibility ?? logCtx.policyEligibility
    ?? new Set(initialTrace.candidates
      .filter(candidate => candidate.eligible)
      .map(candidate => candidateKey(candidate)));
  policyScope.eligibility = policyEligibility;
  policyScope.decision = initialTrace;
  policyScope.triedDestinations.add(policyScope.preparedDestination ?? policyWireDestination({
    providerName: initialTrace.selected.provider, modelId: initialTrace.selected.model,
  }));
  let current = resolvedPolicyTarget(config, initialTrace.selected);
  const policyRoute = `policy/${initialTrace.profile!.id}`;
  let toolChoiceRefusalsOnly = isMandatoryToolChoiceRefusal(response);
  let forcedChoiceModel = forcedToolChoiceRefusalModel(response);

  while (!storedPool401ReplayDispatched) {
    const hopCandidate = await inspectPolicyHopCandidate(response, req.signal);
    if (!hopCandidate.hop) break;
    if (req.signal.aborted) return response;
    const next = rankPolicyFallbackCandidates(initialTrace, tried)
      .find(candidate => staysWithinPolicyAfterRedirect(config, policyEligibility, candidate, policyScope.triedDestinations));
    if (!next) {
      if (!toolChoiceRefusalsOnly) return response;
      try { await response.body?.cancel(); } catch { /* the terminal diagnostic replaces this body */ }
      return refuseMandatoryToolChoice(logCtx, options, forcedChoiceModel);
    }
    // OCX-11: the next candidate is a hop; the fallback policy decides before it is sent, on the
    // redirected destination the guard above already validated.
    const nextTarget = resolvedPolicyTarget(config, next);
    const hop = guardFallbackHop(config, {
      site: "routing-profile",
      route: policyRoute,
      aliases: [initialRequestedModel ?? initialTrace.requestedModel],
      from: current,
      to: nextTarget,
      trigger: fallbackTriggerForStatus(response.status, hopCandidate.bodyText),
      admission: options.admission,
      failureStatus: response.status,
      retryAfter: response.headers.get("retry-after"),
    });
    if (!hop.ok) {
      try { await response.body?.cancel(); } catch { /* the refusal replaces this body */ }
      return hop.response;
    }
    tried.add(candidateKey(next));

    // Retain the failed response's log owner until a candidate actually replaces it. This is
    // deliberately shallow: completed attempts and the live spend tracker keep their identity.
    const failureLog = { ...logCtx };
    const failureLocal = finishFailedPolicyAttempt(logCtx, response.status);
    const retryRequest = requestWithCandidate(req, rawBody, next);
    delete policyScope.preparedDestination;
    try {
      try {
        const nextResponse = await runCore(retryRequest, config, logCtx, {
          ...coreOptions,
          policyFallbackCandidate: next,
          // A shadow-intercepted request retried on a candidate keeps helper isolation and
          // its suppressed selector label; a first-party policy request leaves the flag unset.
          ...(logCtx.shadowCallRewrittenFrom ? { shadowCallIntercepted: true } : {}),
        });
        toolChoiceRefusalsOnly &&= isMandatoryToolChoiceRefusal(nextResponse);
        forcedChoiceModel ??= forcedToolChoiceRefusalModel(nextResponse);
        // A locally skipped route owns neither the returned failure nor its usage/settlement.
        // Preparation can replace route metadata and the tracker, or add fields absent before it.
        // The sendCount seam separates that skip from a refusal minted only after a physical
        // send — a re-negotiated Copilot destination refused inside 401 or account recovery.
        // The send happened, so the hop it rode commits below and the sent destination becomes
        // the next hop's source, which is what a provider-scoped fallback refusal keys on.
        if (isPolicyCandidateRefusal(nextResponse) && (logCtx.activeAttempt?.sendCount ?? 0) === 0) {
          try { await nextResponse.body?.cancel(); } catch { /* settle the skipped candidate's lifetime owners */ }
          for (const key of Object.keys(logCtx)) {
            if (!Object.hasOwn(failureLog, key)) Reflect.deleteProperty(logCtx, key);
          }
          Object.assign(logCtx, failureLog);
          restoreLocalFailureState(logCtx, failureLocal);
        } else {
          // Dispatched: only a candidate that was not locally skipped counts as a taken hop.
          try { await response.body?.cancel(); } catch { /* the dispatched candidate replaces the retained failure */ }
          hop.commit();
          response = nextResponse;
          current = nextTarget;
        }
        if (policyScope.preparedDestination) policyScope.triedDestinations.add(policyScope.preparedDestination);
      } catch (error) {
        const overload = requestPacingOverloadResponse(error);
        if (overload) return overload;
        throw error;
      }
    } finally {
      logCtx.requestedModel = initialRequestedModel;
      if (initialRequestedAlias === undefined) delete logCtx.requestedAlias;
      else logCtx.requestedAlias = initialRequestedAlias;
      logCtx.routeDecision = initialTrace;
      logCtx.policyEligibility = policyEligibility;
    }
  }

  return response;
}

export const handleResponses = handleResponsesWithPolicyFallback;
