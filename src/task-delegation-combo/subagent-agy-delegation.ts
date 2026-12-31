/**
 * Direct Codex subagent-thread (`isThreadSpawnRequest`) delegation to the official
 * Antigravity CLI (`agy acp --sandbox`).
 *
 * Contracts:
 * - Intercepts direct `antigravity-acp/<model>` subagent calls and `subagentModelFallback`
 *   rewrites targeting `agy-acp` BEFORE `prepareResponsesTransport` or `localAcpPreflightResponse`.
 * - Never calls the turn-level raw model proxy (`src/adapters/agy-acp/adapter.ts`).
 * - Refuses disabled task delegation before transport, including when the legacy
 *   ACP adapter opt-in would permit unattended turns.
 * - Fails closed on unreadable encrypted Codex V2 `agent_message` payloads and enforces
 *   all Phase 2 multi-layer workspace/session authorization and safe boundary rules.
 */
import type { OcxComboDefaultEffort, OcxConfig, OcxParsedRequest } from "../types";
import type { RouteResult } from "../router";
import { resolveWireProtocolOverride } from "../server/adapter-resolve";
import { noteAttemptSend, type RequestLogContext } from "../server/request-log";
import type { HandleResponsesOptions } from "../server/responses/core-options";
import { isThreadSpawnRequest } from "../server/effort-policy";
import { AGY_ACP_INTERACTIVE_ONLY, isAutoCompactionTurn } from "../adapters/agy-acp/policy";
import { resolveAgyDelegationConfig } from "../agy-delegation/config";
import { hasUnreadableEncryptedAgentTask } from "../server/responses/encrypted-payload";
import { sessionLaneIdFromRequest } from "../server/request-log-conversation";
import { resolveContextPrincipal } from "../server/auth-cors";
import { markProxyError, rememberProxyErrorMessage } from "../lib/client-error-body";
import { markResponseNonReplayable } from "../lib/upstream-retry";
import { isRequestExecutionBudget } from "../lib/request-execution-budget";
import { isCodexReasoningEffort } from "../reasoning-effort";
import { executeComboAgyDelegation } from "./combo-agy-delegation";
import { classifyAgyLaneContinuation } from "./combo-agy-handoff";
import { lookupComboAgyLane } from "./combo-agy-session-registry";
import type { AgyDelegationSessionPool } from "./agy-session-pool";

export interface DirectSubagentAgyDelegationParams {
  req: Request;
  config: OcxConfig;
  route: RouteResult;
  parsed: OcxParsedRequest;
  logCtx: RequestLogContext;
  options: HandleResponsesOptions;
  pool?: AgyDelegationSessionPool;
  configDir?: string;
  platform?: NodeJS.Platform;
}

function toComboEffort(value: unknown): OcxComboDefaultEffort | undefined {
  return typeof value === "string" && isCodexReasoningEffort(value)
    ? value as OcxComboDefaultEffort
    : undefined;
}

/**
 * Attempt to execute a direct `antigravity-acp` Codex subagent turn through the official
 * `agy acp --sandbox` task-delegation session pool.
 * Returns `null` when this request should continue down the normal Responses pipeline.
 */
export async function tryExecuteDirectSubagentAgyDelegation(
  params: DirectSubagentAgyDelegationParams,
): Promise<Response | null> {
  const { req, config, route, parsed, logCtx, options } = params;

  const effectiveProvider = resolveWireProtocolOverride(
    route.providerName, route.modelId, route.provider, "responses", route.staticPolicy,
  );
  if (effectiveProvider.adapter !== "agy-acp") return null;
  if (!isThreadSpawnRequest(req.headers)) return null;
  if (options.internalDecisionCall || options.comboAttempt) return null;
  if (
    parsed._compactionRequest === true
    || isAutoCompactionTurn({
      headers: req.headers,
      body: parsed._rawBody,
      autoCompactionHttpTurn: options.agyAcpAutoCompactionHttpTurn,
      inboundTransport: options.inboundTransport,
    })
  ) {
    return null;
  }
  if (!resolveAgyDelegationConfig(config.agyDelegation).enabled) {
    const error = {
      type: "permission_error",
      code: AGY_ACP_INTERACTIVE_ONLY,
      param: null,
      message: "Antigravity subagents require task delegation to be enabled for an authorized workspace.",
    };
    const response = Response.json({ error }, { status: 403 });
    rememberProxyErrorMessage(logCtx, error.message, { status: 403, type: error.type, code: error.code });
    markProxyError(response);
    markResponseNonReplayable(response);
    return response;
  }

  const rawBody = parsed._rawBody;
  if (hasUnreadableEncryptedAgentTask((rawBody as { input?: unknown } | undefined)?.input)) {
    const response = new Response(JSON.stringify({
      error: {
        type: "invalid_request_error",
        code: "agy_encrypted_task_unreadable",
        message: "Cannot delegate an encrypted Codex V2 agent_message task to Antigravity without plaintext recovery. Enable agentTaskRecovery or use the v1/v2-plaintext subagent surface.",
      },
    }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
    markProxyError(response);
    markResponseNonReplayable(response);
    return response;
  }

  const lane = sessionLaneIdFromRequest(req.headers);
  const scopeId = route.combo?.comboId ?? `subagent-direct:${route.providerName}/${route.modelId}`;
  const ownerPrincipal = options.replayPrincipal?.clientPrincipalId
    ?? resolveContextPrincipal(req, config, options.admission)
    ?? "anonymous";
  const active = lookupComboAgyLane(lane, scopeId, ownerPrincipal);
  const continuation = classifyAgyLaneContinuation(rawBody, req.headers, active);
  if (continuation === "stale_continuation") {
    const response = new Response(JSON.stringify({
      error: {
        type: "invalid_request_error",
        code: "stale_response_continuation",
        message: "This Antigravity continuation does not reference the latest response. Start a new task to continue safely.",
      },
    }), { status: 409, headers: { "content-type": "application/json" } });
    markProxyError(response);
    markResponseNonReplayable(response);
    return response;
  }
  const isFollowUp = continuation === "same_task_followup";

  const outcome = await executeComboAgyDelegation({
    req,
    body: rawBody,
    comboId: scopeId,
    config,
    target: { provider: route.providerName, model: route.modelId },
    targetRoute: { providerName: route.providerName, modelId: route.modelId },
    responseModel: parsed.modelId,
    lane,
    ownerPrincipal,
    admission: options.admission,
    effort: toComboEffort(parsed.options.reasoning),
    abortSignal: options.abortSignal ?? req.signal,
    sendBudget: isRequestExecutionBudget(options.sendBudget) ? options.sendBudget : undefined,
    onPrompt: () => noteAttemptSend(logCtx.activeAttempt, undefined),
    onFirstOutput: options.onFirstOutput,
    ...(isFollowUp ? { activeSession: active } : { replacing: active }),
    ...(params.pool ? { pool: params.pool } : {}),
    ...(params.configDir ? { configDir: params.configDir } : {}),
    ...(params.platform ? { platform: params.platform } : {}),
    onSuccess: info => {
      logCtx.provider = route.providerName;
      logCtx.model = info.model;
      logCtx.routeDecision = route.routeDecision;
      if (info.usage) logCtx.usage = info.usage;
      options.onResponseComplete?.(info.model);
    },
  });

  return outcome.response;
}
