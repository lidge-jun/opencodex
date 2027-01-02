import type { DataPlaneAdmission } from "../server/auth-cors";
import type { RouteResult } from "../router";
import { TRANSIENT_RETRY_MAX_ATTEMPTS, type TransientSendBudget } from "../lib/upstream-retry";
import type { OcxUsage } from "../types";
import { independentJevDecisionProvider } from "./combo-jev-provider";
import { authorizeComboAgyWorkspaceAndSession } from "./combo-agy-session-auth";
import type { ExecuteComboAgyDelegationParams, ComboAgyDelegationOutcome } from "./combo-agy-contract";
import { finishComboAgyDelegation } from "./combo-agy-result";
import { errorResponse } from "./combo-agy-response";
import type { OcxComboDefaultEffort, OcxConfig } from "../types";
import { getCombo, resolveComboId, type NormalizedComboConfig, type NormalizedComboTarget } from "../combos/types";
import { concreteComboRequestBody } from "../combos/request";
import { comboAdvertisesEffortUnion } from "../combos/capability-policy";
import { clampComboCallerEffort } from "../combos/request-capability";
import { resolveComboTargetProvider } from "../combos/target-provider";
import { supportedLadderFor } from "../server/effort-policy";
import { jevDecisionBackendFor, type JevCandidate, type JevDecision } from "../combos/jev";
import { resolveJevComboDecision, type ResolveJevComboDecisionOptions } from "../combos/jev-dispatch";
import { jevQuotaSignalForTarget } from "../combos/jev-quota";
import { comboDestinationQuotaExhausted, routeComboTargetModel, routeConcreteModel } from "../router";
import { isAgyOrchestratorModel } from "../agy-delegation/orchestrator-model";
import type { AgyDelegationEffort, AgyDelegationTaskResult } from "../agy-delegation/types";
import { externalQuotaForDestination, type ExternalGptQuotaSnapshot } from "./gpt-quota";
import { isDeclaredReasoningEffort } from "../reasoning-effort";
import { contextPrincipalIdOf, isContextPrincipalCurrent } from "../server/auth-cors";
import { currentRequestIsLocal } from "../lib/request-peer-scope";
import { AGY_ACP_DELEGATION } from "../adapters/agy-acp/delegation";
import { AGY_ACP_LOCAL_ONLY } from "../adapters/agy-acp/policy";
import { markPolicyCandidateRefusal } from "../server/responses/policy-request-scope";
import { isToolLoopContinuation } from "../server/responses/combo-tool-loop-pin";
import { captureSendAdmission } from "../server/responses/send-admission";
import { isRequestExecutionBudget, recordCurrentPhysicalSendUsage, type SingleUseDispatchPermit } from "../lib/request-execution-budget";
import { SEND_BUDGET_EXHAUSTED_CODE } from "../lib/errors";
import {
  buildStructuredAgyHandoffPrompt,
  classifyAgyLaneContinuation,
  evaluateComboAgySwitchBoundary,
} from "./combo-agy-handoff";
import {
  claimComboAgyLane,
  forgetComboAgyLane,
  getComboAgySessionPool,
  lookupComboAgyLane,
  admitAgyPrompt,
  type ComboAgyLaneEntry,
} from "./combo-agy-session-registry";
import type { AgyDelegationSessionPool } from "./agy-session-pool";

const DECISION_QUOTA_EXHAUSTED_PERCENT = 95;

function chargeAgyPrompt(permit: SingleUseDispatchPermit | undefined, legacyBudget: TransientSendBudget | undefined): boolean {
  if (permit) return permit.assumeCharge();
  if (!legacyBudget) return true;
  if (legacyBudget.used >= TRANSIENT_RETRY_MAX_ATTEMPTS) return false;
  legacyBudget.used++;
  return true;
}

function reserveAgyPrompt(params: ExecuteComboAgyDelegationParams) {
  if (params.dispatchPermit || !isRequestExecutionBudget(params.sendBudget)) return undefined;
  return params.sendBudget.reserveDispatch({
    sendClass: "initial", targetKey: `${params.target.provider}/${params.target.model}`,
  });
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function mapEffortToAgy(effort: OcxComboDefaultEffort | null | undefined): AgyDelegationEffort | undefined {
  if (!effort) return undefined;
  return effort === "ultra" ? "max" : effort;
}

/** True when a configured `decisionModel` resolves to a destination whose quota is exhausted. */
export function isDecisionModelQuotaExhausted(
  config: OcxConfig,
  decisionModel: string | Pick<NormalizedComboTarget, "provider" | "model">,
  now = Date.now(),
  deps: {
    externalSnapshot?: ExternalGptQuotaSnapshot;
    isDestinationQuotaExhausted?: (cfg: OcxConfig, target: { provider: string; model: string }, ts: number) => boolean;
    readQuotaSignal?: (cfg: OcxConfig, provider: string, model: string, ts: number, fixedCodexAccountId?: string) => { tier: string; usedPercent?: number };
  } = {},
): boolean {
  const trimmed = typeof decisionModel === "string" ? decisionModel.trim() : "";
  if (typeof decisionModel === "string" && !trimmed) return false;
  const checkExhausted = deps.isDestinationQuotaExhausted ?? comboDestinationQuotaExhausted;
  const readSignal = deps.readQuotaSignal
    ?? ((cfg, prov, model, ts, fixedCodexAccountId) => jevQuotaSignalForTarget(cfg, prov, model, ts, undefined, fixedCodexAccountId));
  try {
    const comboId = trimmed && resolveComboId(config, trimmed);
    const combo = comboId ? getCombo(config, comboId) : undefined;
    if (combo?.targets.length) {
      return combo.targets.every(target => isDecisionModelQuotaExhausted(config, target, now, deps));
    }
    const route = typeof decisionModel === "string"
      ? routeConcreteModel(config, trimmed)
      : routeComboTargetModel(config, decisionModel);
    if (checkExhausted(config, { provider: route.codexAccountNamespace ?? route.providerName, model: route.modelId }, now)) return true;
    const signal = readSignal(config, route.providerName, route.modelId, now, route.codexAccountId);
    if (signal.tier === "unknown" && deps.externalSnapshot) {
      const requestedProvider = typeof decisionModel === "string"
        ? trimmed.includes("/") ? trimmed.slice(0, trimmed.indexOf("/")) : route.providerName
        : decisionModel.provider;
      const ext = externalQuotaForDestination(deps.externalSnapshot, route.providerName, route.provider, route.codexAccountId, requestedProvider, route.modelId);
      if (ext?.exhausted || (ext?.usedPercent ?? 0) >= DECISION_QUOTA_EXHAUSTED_PERCENT) return true;
    }
    return typeof signal.usedPercent === "number"
      ? signal.usedPercent >= DECISION_QUOTA_EXHAUSTED_PERCENT
      : signal.tier === "nearly_exhausted";
  } catch {
    return false;
  }
}

/**
 * Resolve a JEV combo decision without ever calling a quota-exhausted GPT `decisionModel`.
 * When `decisionModel` is exhausted, switches to an independent non-exhausted JEV backend
 * (`jev-decision`) if available, otherwise fails open deterministically to `fallback`.
 */
export async function resolveComboJevDecisionSafe(
  options: ResolveJevComboDecisionOptions & {
    combo: Pick<NormalizedComboConfig, "decisionProvider" | "decisionModel">;
    resolveDecision?: (opts: ResolveJevComboDecisionOptions) => Promise<JevDecision>;
    isDecisionModelExhausted?: (cfg: OcxConfig, decisionModel: string, ts: number) => boolean;
  },
): Promise<JevDecision> {
  const { combo, resolveDecision, isDecisionModelExhausted, ...baseOptions } = options;
  const now = baseOptions.now ? baseOptions.now() : Date.now();
  const invoke = resolveDecision ?? resolveJevComboDecision;
  const decisionModel = baseOptions.decisionModel?.trim() || combo.decisionModel?.trim();

  if (decisionModel) {
    const checkExhausted = isDecisionModelExhausted ?? ((cfg, model, ts) => isDecisionModelQuotaExhausted(cfg, model, ts));
    if (checkExhausted(baseOptions.config, decisionModel, now)) {
      const independentProvider = independentJevDecisionProvider(baseOptions.config, baseOptions.decisionProvider ?? combo.decisionProvider);
      if (independentProvider) {
        const { decisionModel: _dm, invokeModel: _im, ...withoutModel } = baseOptions;
        return await invoke({
          ...withoutModel,
          decisionProvider: independentProvider,
        });
      }
      return {
        backend: jevDecisionBackendFor({ decisionModel }),
        ...baseOptions.fallback,
        gate: "http",
        latencyMs: 0,
      };
    }
  }

  return await invoke(baseOptions);
}

export function routesToAgy(config: OcxConfig, target: NormalizedComboTarget): boolean {
  try { return routeComboTargetModel(config, target).staticPolicy.model.adapter === "agy-acp"; }
  catch { return false; }
}

/** True when the combo contains at least one enabled `antigravity-acp` target. */
function comboHasEligibleAgyTarget(
  config: OcxConfig,
  combo: NormalizedComboConfig,
  eligible?: (target: NormalizedComboTarget) => boolean,
): boolean {
  return combo.targets.some(target => {
    if (!routesToAgy(config, target)) return false;
    return eligible ? eligible(target) : true;
  });
}

/**
 * Execute one Combo turn targeted at `antigravity-acp` via the official
 * `agy acp --sandbox` task-delegation session pool (never the raw model proxy).
 */
export async function executeComboAgyDelegation(
  params: ExecuteComboAgyDelegationParams,
): Promise<ComboAgyDelegationOutcome> {
  const boundary = evaluateComboAgySwitchBoundary({
    body: params.body,
    headers: params.req.headers,
    activeSession: params.activeSession,
  });
  if (!boundary.allowed) {
    return {
      ok: false,
      retryable: false,
      status: boundary.reason === "compaction_turn" ? 429 : 409,
      errorCode: `agy_switch_${boundary.reason}`,
      response: errorResponse(
        boundary.reason === "compaction_turn" ? 429 : 409,
        boundary.reason === "compaction_turn" ? "rate_limit_error" : "invalid_request_error",
        `agy_switch_${boundary.reason}`,
        boundary.message,
      ),
    };
  }

  const remoteRefusal = (allowFallback = false) => {
    if (currentRequestIsLocal()) return undefined;
    const principal = contextPrincipalIdOf(params.admission);
    if (AGY_ACP_DELEGATION && principal && principal === params.ownerPrincipal
      && isContextPrincipalCurrent(principal, params.config)) return undefined;
    return errorResponse(403, "permission_error", AGY_ACP_LOCAL_ONLY,
      "Remote Antigravity delegation requires explicit ACP opt-in and a current authenticated principal.", !allowFallback);
  };
  const remoteDenied = remoteRefusal(params.allowLocalPolicyFallback);
  if (remoteDenied) {
    const retryable = params.allowLocalPolicyFallback === true;
    if (retryable) markPolicyCandidateRefusal(remoteDenied);
    return { ok: false, retryable, status: 403, errorCode: AGY_ACP_LOCAL_ONLY, response: remoteDenied };
  }

  const auth = await authorizeComboAgyWorkspaceAndSession({
    config: params.config,
    body: params.body,
    headers: params.req.headers,
    ownerPrincipal: params.ownerPrincipal,
    activeSession: params.activeSession,
    configDir: params.configDir,
    platform: params.platform,
  });
  if (!auth.ok) {
    return {
      ok: false,
      retryable: false,
      status: 403,
      errorCode: auth.code,
      response: auth.response,
    };
  }

  const pool = params.pool ?? getComboAgySessionPool();
  const admission = pool.checkAdmission();
  if (!admission.allowed) {
    const isAuth = admission.kind === "auth_circuit";
    const status = isAuth ? 403 : 429;
    const code = admission.code;
    return {
      ok: false,
      retryable: admission.retryable,
      status,
      errorCode: code,
      response: errorResponse(
        status,
        isAuth ? "permission_error" : "rate_limit_error",
        code,
        admission.message || (isAuth
          ? "Antigravity delegation circuit breaker is open after a 401/403 response."
          : "Antigravity delegation is cooling down after rate-limiting or repeated failures."),
        !admission.retryable,
      ),
    };
  }

  const reusingSession = boundary.kind === "active_agy_followup" && params.activeSession !== undefined;
  if (reusingSession && !pool.hasSession(params.activeSession!.delegationSessionId)) {
    if (lookupComboAgyLane(params.lane, params.comboId, params.ownerPrincipal) === params.activeSession) {
      forgetComboAgyLane(params.lane, params.comboId, params.ownerPrincipal);
    }
    return {
      ok: false,
      retryable: false,
      status: 409,
      errorCode: "session_not_found",
      response: errorResponse(
        409,
        "invalid_request_error",
        "session_not_found",
        "The active Antigravity delegation session is no longer available; start a new task to re-select a target.",
      ),
    };
  }

  const handoff = buildStructuredAgyHandoffPrompt(params.body, boundary.kind);
  const selectedModel = params.targetRoute.modelId;
  const bodyEffort = asRecord(asRecord(params.body)?.reasoning)?.effort;
  const normalizedEffort = typeof bodyEffort === "string" && isDeclaredReasoningEffort(bodyEffort)
    ? bodyEffort === "none" ? undefined : bodyEffort as OcxComboDefaultEffort
    : params.effort;
  const reasoningEffort = isAgyOrchestratorModel(selectedModel)
    ? undefined
    : mapEffortToAgy(normalizedEffort);

  const taskPrompt = handoff.contextSummary
    ? `${handoff.contextSummary}\n\n${handoff.task}`
    : handoff.task;
  const sendAdmission = captureSendAdmission();
  let promptRefusal: Response | undefined;
  const budgetRefusal = () => errorResponse(429, "rate_limit_error", SEND_BUDGET_EXHAUSTED_CODE, "Request send budget exhausted before Antigravity delegation.");
  const reserved = reserveAgyPrompt(params);
  if (reserved && !reserved.allowed) return { ok: false, retryable: false, status: 429, errorCode: SEND_BUDGET_EXHAUSTED_CODE, response: budgetRefusal() };
  const permit = params.dispatchPermit ?? (reserved?.allowed ? reserved.permit : undefined);
  const conflict = () => errorResponse(409, "invalid_request_error", "agy_lane_conflict",
    "The Antigravity session has changed or another prompt is pending. No task was sent.");
  let promptAdmitted = false;
  let outputSeen = false;
  let releaseLane: ((keepTurn?: boolean) => void) | undefined;
  const run = async () => {
    const prior = params.replacing;
    const current = lookupComboAgyLane(params.lane, params.comboId, params.ownerPrincipal);
    if (prior && current?.delegationSessionId === prior.delegationSessionId && current.turn === prior.turn) {
      // Release the idle workspace slot, but keep the resumable session and binding
      // until the new prompt passes the final destination and budget checks.
      await pool.reclaimIdle(prior.delegationSessionId);
    }
    const result = await pool.runTurn({
      task: taskPrompt,
      workspace: auth.workspacePath,
      mode: auth.executionMode,
      model: selectedModel,
      ...((!reusingSession || bodyEffort !== undefined) && reasoningEffort ? { reasoningEffort } : {}),
      ...(reusingSession ? { sessionId: params.activeSession!.delegationSessionId } : {}),
      keepSession: true,
    }, {
      config: auth.resolvedDelegationConfig,
      configDir: params.configDir,
      signal: params.abortSignal,
      onEvent: event => {
        if (outputSeen || event.type !== "text_delta" || !event.text) return;
        outputSeen = true;
        params.onFirstOutput?.();
      },
      beforePrompt: () => {
        sendAdmission.assert();
        promptRefusal = remoteRefusal() ?? params.sendRefusal?.();
        if (!promptRefusal && params.lane) {
          if (reusingSession) {
            if (lookupComboAgyLane(params.lane, params.comboId, params.ownerPrincipal) !== params.activeSession) promptRefusal = conflict();
          } else {
            releaseLane = claimComboAgyLane(params.lane, params.comboId, params.ownerPrincipal, undefined, prior);
            if (!releaseLane) promptRefusal = conflict();
          }
        }
        if (!promptRefusal) {
          const admission = admitAgyPrompt(params.lane, params.ownerPrincipal, () => chargeAgyPrompt(permit, params.sendBudget));
          if (admission === "budget") promptRefusal = budgetRefusal();
          if (admission === "history") promptRefusal = errorResponse(503, "server_error", "agy_compaction_history_unavailable",
            "Cannot persist Antigravity compaction history. No task was sent.");
        }
        if (promptRefusal) throw new Error("Antigravity prompt admission refused");
        promptAdmitted = true;
        if (prior) {
          forgetComboAgyLane(params.lane, params.comboId, params.ownerPrincipal);
        }
        params.onPrompt?.();
      },
    });
    if (permit) recordCurrentPhysicalSendUsage(result.usage ?? null);
    return result;
  };
  let result: AgyDelegationTaskResult;
  let current: ComboAgyLaneEntry | undefined;
  try {
    if (params.lane && reusingSession) {
      releaseLane = claimComboAgyLane(params.lane, params.comboId, params.ownerPrincipal, params.activeSession);
      if (!releaseLane) return { ok: false, retryable: false, status: 409, errorCode: "agy_lane_conflict", response: conflict() };
    }
    result = permit?.execute ? await permit.execute(run) : await run();
    current = lookupComboAgyLane(params.lane, params.comboId, params.ownerPrincipal);
  } finally {
    releaseLane?.(promptAdmitted);
    permit?.release();
  }
  if (promptRefusal) return { ok: false, retryable: false, status: promptRefusal.status, errorCode: "agy_prompt_admission_refused", response: promptRefusal };
  if (result.diagnostics.code === "agy_send_admission_refused") return { ok: false, retryable: false, status: 403, errorCode: result.diagnostics.code, response: errorResponse(403, "permission_error", result.diagnostics.code, "Antigravity prompt admission was refused.") };

  return finishComboAgyDelegation({ params, result, current, reusingSession, promptAdmitted, pool, auth, selectedModel, boundaryKind: boundary.kind });
}

/**
 * Fast path for same-task follow-up instructions on a lane that already has an active
 * Antigravity delegation session. Reuses the bound `delegationSessionId` with zero
 * GPT/JEV calls and zero conversation history replay.
 * Returns `null` when this request is a new task or no active AGY session applies.
 */
export async function tryComboAgyActiveFollowup(params: Pick<ExecuteComboAgyDelegationParams,
  "retainResponseState" | "replayOwnerKey" | "replayConnectionScope" | "clientThreadId"> & {
  req: Request;
  body: unknown;
  comboId: string;
  combo: NormalizedComboConfig;
  config: OcxConfig;
  responseModel: string;
  lane: string | undefined;
  ownerPrincipal: string;
  admission?: DataPlaneAdmission;
  abortSignal?: AbortSignal;
  targetEligible?: (target: NormalizedComboTarget) => boolean;
  onNewTask?: (active: ComboAgyLaneEntry) => void;
  onPrompt?: (target: NormalizedComboTarget, route: Pick<RouteResult, "providerName" | "modelId">) => void;
  onFirstOutput?: () => void;
  resolveTarget?: (target: NormalizedComboTarget) => RouteResult | null;
  sendRefusal?: (target: NormalizedComboTarget, route: RouteResult) => Response | undefined;
  sendBudget?: TransientSendBudget;
  pool?: AgyDelegationSessionPool;
  configDir?: string;
  platform?: NodeJS.Platform;
  onSuccess?: (info: { model: string; usage?: OcxUsage; responseId: string; sessionId?: string }) => void;
}): Promise<Response | null> {
  if (!params.lane || isToolLoopContinuation(params.body)) return null;
  const active = lookupComboAgyLane(params.lane, params.comboId, params.ownerPrincipal);
  if (!active) return null;
  const continuation = classifyAgyLaneContinuation(params.body, params.req.headers, active);
  if (continuation === "stale_continuation") {
    return errorResponse(
      409,
      "invalid_request_error",
      "stale_response_continuation",
      "This Antigravity continuation does not reference the latest response. Send a new task without stale history or set metadata.task_boundary to new.",
    );
  }
  if (continuation !== "same_task_followup") {
    params.onNewTask?.({ ...active });
    return null;
  }
  const member = params.combo.targets.find(
    target => target.provider === active.provider && target.model === active.model,
  );
  const unavailableSession = async (): Promise<Response | null> => {
    const alternateAgyAvailable = params.combo.targets.some(target => {
      if (target.provider === active.provider && target.model === active.model) return false;
      if (!routesToAgy(params.config, target) || params.targetEligible?.(target) === false) return false;
      if (!params.resolveTarget) return true;
      const alternateRoute = params.resolveTarget(target);
      return Boolean(alternateRoute && (alternateRoute.staticPolicy?.model.adapter ?? alternateRoute.provider.adapter) === "agy-acp");
    });
    forgetComboAgyLane(params.lane!, params.comboId, params.ownerPrincipal);
    await (params.pool ?? getComboAgySessionPool()).reclaimIdle(active.delegationSessionId);
    if (!alternateAgyAvailable) return null;
    return errorResponse(
      409,
      "invalid_request_error",
      "session_not_found",
      "The active Antigravity delegation session is no longer available; start a new task to re-select a target.",
    );
  };
  if (!member) {
    return unavailableSession();
  }
  if (params.targetEligible && !params.targetEligible(member)) {
    return errorResponse(409, "invalid_request_error", "agy_followup_ineligible",
      "The active Antigravity target cannot accept this request. Check the input and target permissions before continuing.");
  }
  const route = params.resolveTarget?.(member);
  if (params.resolveTarget && (!route || (route.staticPolicy?.model.adapter ?? route.provider.adapter) !== "agy-acp")) {
    return unavailableSession();
  }
  const provider = route?.provider ?? resolveComboTargetProvider(params.config, member).provider;
  const ladder = provider ? supportedLadderFor({ provider, modelId: route?.modelId ?? member.model }) : undefined;
  const body = concreteComboRequestBody(params.body, member, params.combo.defaultEffort, ladder,
    params.combo.reasoningEffortMode, params.combo.defaultEffortMode);
  if (comboAdvertisesEffortUnion(params.combo.capabilityPolicy, params.combo.reasoningEffortMode)) {
    clampComboCallerEffort(body, ladder, member);
  }
  const outcome = await executeComboAgyDelegation({
    req: params.req,
    body,
    comboId: params.comboId,
    config: params.config,
    target: { provider: member.provider, model: member.model },
    targetRoute: route ?? { providerName: active.provider, modelId: active.model },
    responseModel: params.responseModel,
    lane: params.lane,
    ownerPrincipal: params.ownerPrincipal,
    admission: params.admission,
    abortSignal: params.abortSignal,
    activeSession: active,
    retainResponseState: params.retainResponseState,
    replayOwnerKey: params.replayOwnerKey,
    replayConnectionScope: params.replayConnectionScope,
    clientThreadId: params.clientThreadId,
    pool: params.pool,
    configDir: params.configDir,
    platform: params.platform,
    onSuccess: params.onSuccess,
    onPrompt: () => params.onPrompt?.(member, route ?? { providerName: active.provider, modelId: active.model }),
    onFirstOutput: params.onFirstOutput,
    sendRefusal: route ? () => params.sendRefusal?.(member, route) : undefined,
    sendBudget: params.sendBudget,
  });
  return outcome.response;
}

/**
 * Evaluate the safe boundary when a pinned GPT tool-loop target exhausts quota.
 * Returns a refusal `Response` if switching is forbidden (e.g., uncertain tool outcome),
 * `"allow"` if switching to an eligible AGY target is permitted, or `null` if the combo
 * has no eligible AGY target (preserving the existing non-AGY refusal).
 */
export function checkToolLoopQuotaSwitchToAgy(params: {
  config: OcxConfig;
  combo: NormalizedComboConfig;
  body: unknown;
  headers: Headers;
  eligible?: (target: NormalizedComboTarget) => boolean;
}): "allow" | Response | null {
  if (!comboHasEligibleAgyTarget(params.config, params.combo, params.eligible)) {
    return null;
  }
  const boundary = evaluateComboAgySwitchBoundary({
    body: params.body,
    headers: params.headers,
  });
  if (!boundary.allowed) {
    return errorResponse(
      409,
      "invalid_request_error",
      `agy_switch_${boundary.reason}`,
      boundary.message,
    );
  }
  return "allow";
}
