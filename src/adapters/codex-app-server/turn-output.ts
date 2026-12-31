import { debugProviderDiagnostic } from "../../lib/debug";
import type { AdapterEvent, OcxUsage } from "../../types";
import type { CodexInputRefusalCode } from "./media";
import { mapNotificationToAdapterEvent, parseCompletedAgentMessage, parseTokenUsageNotification } from "./protocol";

/** Bound each interval without a writable sink, during startup and between tool responses. */
export const MAX_HELD_OUTPUT_EVENTS = 1_024;
export const MAX_HELD_OUTPUT_CODE_UNITS = 1024 * 1024;

export type ErrorEvent = Extract<AdapterEvent, { type: "error" }>;

export type CodexAppServerFailureCode =
  | "codex_app_server_unavailable"
  | "codex_app_server_auth_required"
  | "codex_app_server_rate_limited"
  | "codex_app_server_protocol"
  | "codex_app_server_timeout"
  | "codex_app_server_invalid_proxy"
  | "codex_app_server_profile_unavailable";

const FAILURE_MESSAGES: Record<CodexAppServerFailureCode, string> = {
  codex_app_server_unavailable: "Codex (App Server) could not be started.",
  codex_app_server_auth_required: "Codex (App Server) profile is not signed in. Sign in to this isolated profile and retry.",
  codex_app_server_rate_limited: "Codex (App Server) reported a usage or rate limit. OpenCodex does not auto-rotate SIWC accounts or fall back to the OpenAI OAuth pool.",
  codex_app_server_protocol: "Codex (App Server) ended the turn without a valid JSON-RPC completion.",
  codex_app_server_timeout: "Codex (App Server) did not finish the turn in time.",
  codex_app_server_invalid_proxy: "The Codex (App Server) provider proxy configuration is invalid.",
  codex_app_server_profile_unavailable: "The selected Codex (App Server) profile is missing or not private.",
};

export function codexAppServerFailure(code: CodexAppServerFailureCode, detail?: string): ErrorEvent {
  debugProviderDiagnostic("codex-app-server", "failure", { code });
  const message = detail ? `${FAILURE_MESSAGES[code]} (${detail})` : FAILURE_MESSAGES[code];
  if (code === "codex_app_server_auth_required") {
    return { type: "error", status: 401, errorType: "authentication_error", code, message, retryable: false };
  }
  if (code === "codex_app_server_rate_limited") {
    return { type: "error", status: 429, errorType: "rate_limit_error", code, message, retryable: false };
  }
  if (code === "codex_app_server_invalid_proxy" || code === "codex_app_server_profile_unavailable") {
    return { type: "error", status: 400, errorType: "invalid_request_error", code, message, retryable: false };
  }
  const status = code === "codex_app_server_unavailable" ? 503 : 502;
  return {
    type: "error",
    status,
    errorType: status === 503 ? "api_error" : "upstream_error",
    code,
    message,
    retryable: false,
  };
}

/** A request this provider cannot represent, or that the installed app-server rejected as invalid. */
export function invalidRequest(code: CodexInputRefusalCode, message: string): ErrorEvent {
  debugProviderDiagnostic("codex-app-server", "failure", { code });
  return { type: "error", status: 400, errorType: "invalid_request_error", code, message, retryable: false };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function classifyTurnError(error: unknown): CodexAppServerFailureCode {
  if (!isRecord(error)) return "codex_app_server_protocol";
  const info = error.codexErrorInfo;
  if (info === "unauthorized") return "codex_app_server_auth_required";
  if (
    info === "rateLimitExceeded"
    || info === "usageLimitExceeded"
    || info === "sessionBudgetExceeded"
    || info === "apiKeySpendLimitExceeded"
    || info === "projectSpendLimitExceeded"
    || info === "organizationSpendLimitExceeded"
    || info === "gatewaySpendLimitExceeded"
  ) {
    return "codex_app_server_rate_limited";
  }
  return "codex_app_server_protocol";
}

/** One delta/usage history for the child, including across response boundaries. */
export function createTurnOutput() {
  let lastUsage: OcxUsage | undefined;
  // Assistant items whose text already streamed, so a completed item never repeats it.
  const streamedItems = new Set<string>();
  let streamedWithoutItemId = false;
  return (method: string, params: unknown, threadId: string, turnId?: string): AdapterEvent | undefined => {
    if (method === "error" && isRecord(params) && params.threadId === threadId && turnId
      && params.turnId === turnId && params.willRetry === false) {
      return codexAppServerFailure(classifyTurnError(params.error));
    }
    if (method === "thread/tokenUsage/updated") {
      const usage = parseTokenUsageNotification(params, threadId, turnId);
      if (usage) lastUsage = usage;
      return;
    }
    if (method === "turn/completed" && isRecord(params) && params.threadId === threadId && isRecord(params.turn)) {
      const completedId = typeof params.turn.id === "string" ? params.turn.id : undefined;
      if (!completedId?.trim() || (turnId && completedId !== turnId)) return;
      const status = params.turn.status;
      if (status === "completed") {
        return { type: "done", ...(lastUsage ? { usage: lastUsage } : {}) };
      }
      if (status === "interrupted") {
        return codexAppServerFailure("codex_app_server_protocol", "turn interrupted");
      }
      const code = classifyTurnError(params.turn.error);
      return codexAppServerFailure(code);
    }
    if (method === "item/completed") {
      const message = parseCompletedAgentMessage(params, threadId, turnId);
      if (!message) return;
      // Without ids on both sides the two cannot be matched, so any streamed text wins.
      const alreadyStreamed = message.itemId === undefined ? streamedItems.size > 0 : streamedItems.has(message.itemId);
      if (streamedWithoutItemId || alreadyStreamed) return;
      if (message.itemId === undefined) streamedWithoutItemId = true;
      else streamedItems.add(message.itemId);
      return { type: "text_delta", text: message.text };
    }
    const event = mapNotificationToAdapterEvent(method, params, threadId, turnId);
    if (!event) return;
    if (event.type === "text_delta") {
      const itemId = isRecord(params) ? params.itemId : undefined;
      if (typeof itemId === "string" && itemId) streamedItems.add(itemId);
      else streamedWithoutItemId = true;
    }
    return event;
  };
}
