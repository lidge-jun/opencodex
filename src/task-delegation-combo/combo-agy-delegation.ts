/**
 * Combo-to-Antigravity (`agy acp --sandbox`) task delegation bridge.
 *
 * Contracts:
 * - Never routes `/v1/responses` to the turn-level raw model proxy (`src/adapters/agy-acp/adapter.ts`).
 * - Executes strictly through `AgyDelegationSessionPool` (`agy acp --sandbox`) with Antigravity's
 *   own agent loop and built-in tools preserved.
 * - Multi-layer workspace & session authorization never trusts `cwd` strings alone.
 * - Emits standard Responses SSE (`response.output_text.delta` -> `response.completed`) or JSON.
 * - Ensures JEV never calls an exhausted GPT `decisionModel`.
 */
import { randomUUID } from "node:crypto";
import { rememberResponseState } from "../responses/state";
import { responsesUsage } from "../bridge/internal";
import type { OcxComboDefaultEffort, OcxConfig, OcxUsage } from "../types";
import { getCombo, resolveComboId, type NormalizedComboConfig, type NormalizedComboTarget } from "../combos/types";
import { JEV_PROVIDER_ID, jevDecisionBackendFor, type JevCandidate, type JevDecision } from "../combos/jev";
import { resolveJevComboDecision, type ResolveJevComboDecisionOptions } from "../combos/jev-dispatch";
import { jevQuotaSignalForTarget } from "../combos/jev-quota";
import { comboDestinationQuotaExhausted, routeComboTargetModel, routeConcreteModel, type RouteResult } from "../router";
import {
  isExecutionMode,
  isExecutionModeAllowed,
  resolveAgyDelegationConfig,
} from "../agy-delegation/config";
import { isAgyOrchestratorModel } from "../agy-delegation/orchestrator-model";
import type { AgyDelegationEffort, AgyDelegationExecutionMode, AgyDelegationTaskResult } from "../agy-delegation/types";
import { validateAuthorizedWorkspace } from "../agy-delegation/workspace";
import { getConfigDir } from "../config/paths";
import { externalQuotaForDestination, type ExternalGptQuotaSnapshot } from "./gpt-quota";
import { markProxyError } from "../lib/client-error-body";
import { markResponseNonReplayable } from "../lib/upstream-retry";
import { isDeclaredReasoningEffort } from "../reasoning-effort";
import { contextPrincipalIdOf, isContextPrincipalCurrent, type DataPlaneAdmission } from "../server/auth-cors";
import { currentRequestIsLocal } from "../lib/request-peer-scope";
import { AGY_ACP_DELEGATION } from "../adapters/agy-acp/delegation";
import { AGY_ACP_LOCAL_ONLY } from "../adapters/agy-acp/policy";
import { isToolLoopContinuation } from "../server/responses/combo-tool-loop-pin";
import { captureSendAdmission } from "../server/responses/send-admission";
import { recordCurrentPhysicalSendUsage, type RequestExecutionBudget, type SingleUseDispatchPermit } from "../lib/request-execution-budget";
import { SEND_BUDGET_EXHAUSTED_CODE } from "../lib/errors";
import {
  buildStructuredAgyHandoffPrompt,
  agyResponseMessageId,
  classifyAgyLaneContinuation,
  evaluateComboAgySwitchBoundary,
  extractRequestedWorkspaceCwd,
  type ComboAgyActiveSessionHint,
  type ComboAgySwitchBoundaryKind,
} from "./combo-agy-handoff";
import {
  claimComboAgyLane,
  forgetComboAgyLane,
  getComboAgySessionPool,
  lookupComboAgyLane,
  admitAgyPrompt,
  rememberComboAgyLane,
  type ComboAgyLaneEntry,
} from "./combo-agy-session-registry";
import type { AgyDelegationSessionPool } from "./agy-session-pool";

const DECISION_QUOTA_EXHAUSTED_PERCENT = 95;

function errorResponse(
  status: number,
  type: string,
  code: string,
  message: string,
  nonReplayable = true,
): Response {
  const response = new Response(JSON.stringify({ error: { type, code, message } }), {
    status,
    headers: { "content-type": "application/json" },
  });
  markProxyError(response);
  if (nonReplayable) markResponseNonReplayable(response);
  return response;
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
    return signal.tier === "nearly_exhausted"
      || (typeof signal.usedPercent === "number" && signal.usedPercent >= DECISION_QUOTA_EXHAUSTED_PERCENT);
  } catch {
    return false;
  }
}

function independentJevDecisionProvider(
  config: OcxConfig,
  preferredProvider?: string,
): string | undefined {
  const providers = config.providers ?? {};
  const candidates = [preferredProvider, JEV_PROVIDER_ID];
  for (const name of candidates) {
    if (!name) continue;
    const row = Object.hasOwn(providers, name) ? providers[name] : undefined;
    if (!row || row.disabled === true || row.adapter !== "jev-decision") continue;
    if (name === JEV_PROVIDER_ID) {
      const hasKey = typeof row.apiKey === "string" && row.apiKey.trim().length > 0;
      if (!hasKey) continue;
    }
    return name;
  }
  return undefined;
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
export function comboHasEligibleAgyTarget(
  config: OcxConfig,
  combo: NormalizedComboConfig,
  eligible?: (target: NormalizedComboTarget) => boolean,
): boolean {
  return combo.targets.some(target => {
    if (!routesToAgy(config, target)) return false;
    return eligible ? eligible(target) : true;
  });
}

export interface WorkspaceAuthResult {
  ok: true;
  workspacePath: string;
  executionMode: AgyDelegationExecutionMode;
  resolvedDelegationConfig: ReturnType<typeof resolveAgyDelegationConfig>;
}

export interface WorkspaceAuthFailure {
  ok: false;
  code: string;
  response: Response;
}

/**
 * Multi-layer authorization for executing a delegated AGY task from a Responses Combo:
 * 1. `agyDelegation.enabled === true`
 * 2. Explicit non-empty `cwd`
 * 3. Real directory existence, `realpath` symlink escape prevention, and `allowedWorkspaces` containment
 * 4. `executionMode` ceiling enforcement
 * 5. Active session owner principal & bound canonical workspace match
 */
export async function authorizeComboAgyWorkspaceAndSession(params: {
  config: OcxConfig;
  body: unknown;
  headers: Headers;
  ownerPrincipal: string;
  activeSession?: ComboAgyActiveSessionHint;
  configDir?: string;
  platform?: NodeJS.Platform;
}): Promise<WorkspaceAuthResult | WorkspaceAuthFailure> {
  const resolvedDelegationConfig = resolveAgyDelegationConfig(params.config.agyDelegation);
  if (!resolvedDelegationConfig.enabled) {
    return {
      ok: false,
      code: "agy_delegation_disabled",
      response: errorResponse(
        403,
        "permission_error",
        "agy_delegation_disabled",
        "Antigravity task delegation is disabled. Enable `agyDelegation.enabled` and configure `allowedWorkspaces` to run AGY combo targets.",
      ),
    };
  }

  const requested = extractRequestedWorkspaceCwd(params.body, params.headers);
  if (!requested.cwd) {
    return {
      ok: false,
      code: "agy_workspace_required",
      response: errorResponse(
        403,
        "permission_error",
        "agy_workspace_required",
        "A valid workspace `cwd` inside `agyDelegation.allowedWorkspaces` is required to delegate to Antigravity.",
      ),
    };
  }

  const validated = await validateAuthorizedWorkspace(requested.cwd, resolvedDelegationConfig.allowedWorkspaces, {
    configDir: params.configDir ?? getConfigDir(),
    platform: params.platform,
  });
  if (!validated.ok) {
    return {
      ok: false,
      code: validated.code,
      response: errorResponse(403, "permission_error", validated.code, validated.message),
    };
  }

  const executionMode = requested.executionMode ?? params.activeSession?.executionMode ?? resolvedDelegationConfig.executionMode;
  if (!isExecutionMode(executionMode)) {
    return {
      ok: false,
      code: "agy_execution_mode_denied",
      response: errorResponse(
        403,
        "permission_error",
        "agy_execution_mode_denied",
        `Invalid executionMode "${executionMode}" for Antigravity task delegation.`,
      ),
    };
  }
  if (!isExecutionModeAllowed(executionMode, resolvedDelegationConfig.executionMode)) {
    return {
      ok: false,
      code: "agy_execution_mode_denied",
      response: errorResponse(
        403,
        "permission_error",
        "agy_execution_mode_denied",
        `Requested executionMode "${executionMode}" exceeds the configured ceiling "${resolvedDelegationConfig.executionMode}".`,
      ),
    };
  }

  if (params.activeSession) {
    if (params.activeSession.ownerPrincipal !== params.ownerPrincipal) {
      return {
        ok: false,
        code: "agy_session_owner_mismatch",
        response: errorResponse(
          403,
          "permission_error",
          "agy_session_owner_mismatch",
          "The active Antigravity session belongs to a different principal and cannot be reused.",
        ),
      };
    }
    const compare = (value: string) => (params.platform ?? process.platform) === "win32" ? value.toLowerCase() : value;
    if (compare(params.activeSession.workspacePath) !== compare(validated.workspacePath)) {
      return {
        ok: false,
        code: "agy_session_workspace_mismatch",
        response: errorResponse(
          403,
          "permission_error",
          "agy_session_workspace_mismatch",
          "The requested workspace does not match the active Antigravity session's bound workspace.",
        ),
      };
    }
  }

  return {
    ok: true,
    workspacePath: validated.workspacePath,
    executionMode,
    resolvedDelegationConfig,
  };
}

function encodeResponsesPayload(params: {
  id: string;
  model: string;
  text: string;
  usage: OcxUsage | undefined;
  stream: boolean;
  incomplete?: boolean;
  continuationUnavailable?: boolean;
  onCompletedPayload?: (payload: Record<string, unknown>) => void;
}): Response {
  const createdAt = Math.floor(Date.now() / 1000);
  const itemId = agyResponseMessageId(params.id);
  const usageJson = responsesUsage(params.usage);
  const status = params.incomplete ? "incomplete" : "completed";
  const messageItem = {
    id: itemId,
    type: "message",
    role: "assistant",
    status,
    content: [{ type: "output_text", text: params.text, annotations: [] }],
  };
  const completedPayload = {
    id: params.id,
    object: "response",
    created_at: createdAt,
    status,
    ...(params.incomplete ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
    model: params.model,
    output: [messageItem],
    ...(params.continuationUnavailable ? { metadata: { agy_continuation: "unavailable" } } : {}),
    usage: usageJson,
  };
  params.onCompletedPayload?.(completedPayload);

  if (!params.stream) {
    return new Response(JSON.stringify(completedPayload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  let sequenceNumber = 0;
  const sse = (event: string, data: Record<string, unknown>) =>
    `event: ${event}\ndata: ${JSON.stringify({ ...data, sequence_number: sequenceNumber++ })}\n\n`;
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(sse("response.created", {
        type: "response.created",
        response: { ...completedPayload, status: "in_progress", incomplete_details: null, output: [] },
      })));
      controller.enqueue(encoder.encode(sse("response.output_item.added", {
        type: "response.output_item.added",
        output_index: 0,
        item: { ...messageItem, status: "in_progress", content: [] },
      })));
      controller.enqueue(encoder.encode(sse("response.content_part.added", {
        type: "response.content_part.added",
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
      })));
      if (params.text.length > 0) {
        controller.enqueue(encoder.encode(sse("response.output_text.delta", {
          type: "response.output_text.delta",
          item_id: itemId,
          output_index: 0,
          content_index: 0,
          delta: params.text,
        })));
      }
      controller.enqueue(encoder.encode(sse("response.output_text.done", {
        type: "response.output_text.done",
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        text: params.text,
      })));
      controller.enqueue(encoder.encode(sse("response.content_part.done", {
        type: "response.content_part.done",
        item_id: itemId,
        output_index: 0,
        content_index: 0,
        part: { type: "output_text", text: params.text, annotations: [] },
      })));
      controller.enqueue(encoder.encode(sse("response.output_item.done", {
        type: "response.output_item.done",
        output_index: 0,
        item: messageItem,
      })));
      controller.enqueue(encoder.encode(sse(`response.${status}`, {
        type: `response.${status}`,
        response: completedPayload,
      })));
      controller.close();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    },
  });
}

function mapDelegationFailure(
  result: AgyDelegationTaskResult,
  aborted: boolean,
  promptAdmitted: boolean,
): { status: number; retryable: boolean; response: Response; errorCode: string } {
  const code = result.diagnostics.code || "agy_delegation_failed";
  const message = result.diagnostics.message || result.summary || "Antigravity task delegation failed.";
  // Built-in tools can have external effects before the first notification reaches the host.
  const doNotRetry = promptAdmitted || result.diagnostics.doNotRetry === true || result.status === "partial"
    || result.diagnostics.retryable === false
    || result.diagnostics.cleanupUnconfirmed === true || result.completion.partialExecution
    || result.observed.toolCallsObserved > 0 || result.changedFiles.length > 0;

  if (aborted || result.status === "cancelled" || code === "agy_acp_cancelled" || code === "cancelled") {
    return {
      status: 499,
      retryable: false,
      errorCode: "client_cancelled",
      response: errorResponse(499, "cancelled", "client_cancelled", "Request cancelled by client."),
    };
  }
  if (
    result.status === "login_required"
    || result.status === "permission_refused"
    || code === "agy_auth_circuit_open"
    || code === "agy_acp_auth_required"
    || code === "agy_access_forbidden"
    || code === "permission_refused"
    || code === "agy_permission_refused"
  ) {
    const status = result.status === "permission_refused" || code === "agy_access_forbidden" || code.includes("permission") ? 403 : 401;
    return {
      status,
      retryable: false,
      errorCode: code,
      response: errorResponse(status, status === 403 ? "permission_error" : "authentication_error", code, message),
    };
  }
  if (
    result.status === "quota_exhausted"
    || code === "agy_cooldown_active"
    || code === "rate_limited"
    || code === "quota_exhausted"
    || code === "agy_acp_quota_exhausted"
  ) {
    return {
      status: 429,
      retryable: !doNotRetry,
      errorCode: code,
      response: errorResponse(429, "rate_limit_error", code, message, doNotRetry),
    };
  }
  if (code === "invalid_task_request") {
    return { status: 400, retryable: false, errorCode: code, response: errorResponse(400, "invalid_request_error", code, message) };
  }
  if (result.status === "busy") {
    const retryable = !doNotRetry;
    return { status: 503, retryable, errorCode: code, response: errorResponse(503, "server_error", code, message, !retryable) };
  }
  if (result.status === "partial") {
    const detail = [message, "Partial execution. Do not replay the task.", result.summary,
      result.changedFiles.length ? `Workspace changes: ${result.changedFiles.join(", ")}` : ""].filter(Boolean).join("\n");
    const denied = result.completion.permissionRefused;
    const status = denied ? 403 : 502;
    return { status, retryable: false, errorCode: code, response: errorResponse(status, denied ? "permission_error" : "upstream_error", code, detail) };
  }
  if (result.status === "timed_out" || code === "timeout" || code === "agy_acp_timeout") {
    return {
      status: 504,
      retryable: !doNotRetry,
      errorCode: code,
      response: errorResponse(504, "timeout_error", code, message, doNotRetry),
    };
  }
  return {
    status: 502,
    retryable: !doNotRetry,
    errorCode: code,
    response: errorResponse(502, "upstream_error", code, message, doNotRetry),
  };
}

export interface ExecuteComboAgyDelegationParams {
  req: Request;
  body: unknown;
  comboId: string;
  config: OcxConfig;
  target: Pick<NormalizedComboTarget, "provider" | "model">;
  targetRoute: Pick<RouteResult, "providerName" | "modelId">;
  responseModel: string;
  lane: string | undefined;
  ownerPrincipal: string;
  admission?: DataPlaneAdmission;
  effort?: OcxComboDefaultEffort | null;
  abortSignal?: AbortSignal;
  activeSession?: ComboAgyLaneEntry;
  replacing?: ComboAgyLaneEntry;
  pool?: AgyDelegationSessionPool;
  configDir?: string;
  platform?: NodeJS.Platform;
  onSuccess?: (info: { model: string; usage?: OcxUsage; responseId: string; sessionId?: string }) => void;
  sendRefusal?: () => Response | undefined;
  dispatchPermit?: SingleUseDispatchPermit;
  sendBudget?: RequestExecutionBudget;
  onPrompt?: () => void;
  onFirstOutput?: () => void;
  replayOwnerKey?: string | null;
  replayConnectionScope?: import("../responses/state/connection-scope").ConnectionReplayScope;
  clientThreadId?: string;
  retainResponseState?: boolean;
}

export type ComboAgyDelegationOutcome =
  | { ok: true; incomplete?: boolean; response: Response; responseId: string; sessionId?: string; usage?: OcxUsage; boundaryKind: ComboAgySwitchBoundaryKind }
  | { ok: false; retryable: boolean; status: number; errorCode: string; response: Response };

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

  const remoteRefusal = () => {
    if (currentRequestIsLocal()) return undefined;
    const principal = contextPrincipalIdOf(params.admission);
    if (AGY_ACP_DELEGATION && principal && principal === params.ownerPrincipal
      && isContextPrincipalCurrent(principal, params.config)) return undefined;
    return errorResponse(403, "permission_error", AGY_ACP_LOCAL_ONLY,
      "Remote Antigravity delegation requires explicit ACP opt-in and a current authenticated principal.");
  };
  const remoteDenied = remoteRefusal();
  if (remoteDenied) return { ok: false, retryable: false, status: 403, errorCode: AGY_ACP_LOCAL_ONLY, response: remoteDenied };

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
  const reserved = params.dispatchPermit ? undefined : params.sendBudget?.reserveDispatch({
    sendClass: "initial", targetKey: `${params.target.provider}/${params.target.model}`,
  });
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
      ...(!reusingSession && reasoningEffort ? { reasoningEffort } : {}),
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
          const admission = admitAgyPrompt(params.lane, params.ownerPrincipal, () => permit ? permit.assumeCharge() : true);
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

  if (result.status !== "completed") {
    if (reusingSession && promptAdmitted && current && current === params.activeSession && !pool.hasSession(current.delegationSessionId)) {
      forgetComboAgyLane(params.lane, params.comboId, params.ownerPrincipal);
    }
    if (result.status === "partial" && result.completion.stopReason === "max_tokens"
      && !result.completion.permissionRefused && !result.diagnostics.cleanupUnconfirmed && !params.abortSignal?.aborted) {
      const responseId = `resp_agy_${randomUUID()}`;
      const response = encodeResponsesPayload({
        id: responseId, model: params.responseModel, text: result.summary, usage: result.usage,
        stream: asRecord(params.body)?.stream === true, incomplete: true, continuationUnavailable: true,
      });
      markResponseNonReplayable(response);
      return { ok: true, incomplete: true, response, responseId, usage: result.usage, boundaryKind: boundary.kind };
    }
    const mapped = mapDelegationFailure(result, params.abortSignal?.aborted === true, promptAdmitted);
    return {
      ok: false,
      retryable: mapped.retryable,
      status: mapped.status,
      errorCode: mapped.errorCode,
      response: mapped.response,
    };
  }

  const responseId = `resp_agy_${randomUUID()}`;
  const stream = asRecord(params.body)?.stream === true;
  // A completed writer must never be retried just because its continuation was superseded.
  const canPublish = reusingSession ? current === params.activeSession : !current;
  const sessionId = params.lane && canPublish ? result.sessionId : undefined;
  const continuationUnavailable = Boolean(params.lane && !sessionId);
  if (params.lane && sessionId) {
    rememberComboAgyLane({
      lane: params.lane,
      comboId: params.comboId,
      provider: params.target.provider,
      model: params.target.model,
      delegationSessionId: sessionId,
      workspacePath: auth.workspacePath,
      ownerPrincipal: params.ownerPrincipal,
      executionMode: auth.executionMode,
      lastResponseId: responseId,
      turn: params.activeSession?.turn,
    });
  } else if (result.sessionId) {
    await pool.closeSession(result.sessionId);
  }
  params.onSuccess?.({ model: selectedModel, usage: result.usage, responseId, sessionId: params.lane ? sessionId : undefined });
  const notice = continuationUnavailable
    ? "\n\nThis task completed, but its Antigravity session cannot be continued. Do not repeat completed work."
    : "";
  const response = encodeResponsesPayload({
    id: responseId, model: params.responseModel, text: (result.summary ?? "") + notice,
    usage: result.usage, stream, continuationUnavailable,
    onCompletedPayload: !continuationUnavailable && params.retainResponseState ? payload => {
      try {
        rememberResponseState(params.body, payload, undefined, {
          force: true, replayOwnerKey: params.replayOwnerKey, connectionScope: params.replayConnectionScope,
          clientThreadId: params.clientThreadId,
        });
      } catch {
        // A continuation-cache failure must not turn a completed delegated task into a failed response.
      }
    } : undefined,
  });
  if (continuationUnavailable) markResponseNonReplayable(response);
  return { ok: true, response, responseId, sessionId, usage: result.usage, boundaryKind: boundary.kind };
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
  sendBudget?: RequestExecutionBudget;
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
    return unavailableSession();
  }
  const route = params.resolveTarget?.(member);
  if (params.resolveTarget && (!route || (route.staticPolicy?.model.adapter ?? route.provider.adapter) !== "agy-acp")) {
    return unavailableSession();
  }
  const outcome = await executeComboAgyDelegation({
    req: params.req,
    body: params.body,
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
