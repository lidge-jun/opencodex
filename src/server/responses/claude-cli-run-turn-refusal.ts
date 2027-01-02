import { claudeCliPolicyRefusal } from "../../adapters/claude-cli/delegation";
import { responsesHasInstructionImage } from "../../adapters/claude-cli/instruction-images";
import { prepareClaudeStructuredOutput } from "../../adapters/claude-cli/structured-output";
import { claudeUsagePreflight } from "../../adapters/claude-cli/usage-admission";
import { markProxyError } from "../../lib/client-error-body";
import { formatClientRetryAfter } from "../../lib/client-retry-after";
import { markLocalRefusalNonReplayable } from "../../lib/upstream-retry";
import type { OcxParsedRequest } from "../../types";
import type { HandleResponsesOptions } from "./core-options";

function localRefusal(
  status: number,
  error: { type: string; code: string; message: string },
  headers: Record<string, string> = {},
): Response {
  const { type, code, message } = error;
  const response = markProxyError(new Response(JSON.stringify({ error: { type, code, param: null, message } }), {
    status, headers: { "Content-Type": "application/json", ...headers },
  }), undefined, code);
  markLocalRefusalNonReplayable(response);
  return response;
}

function hasInstructionImage(parsed: OcxParsedRequest, options: HandleResponsesOptions): boolean {
  return options.chatInstructionImage === true || options.responsesInstructionImage === true
    || responsesHasInstructionImage(parsed._rawBody)
    || parsed.context.messages.some(message => message.role === "developer"
      && Array.isArray(message.content) && message.content.some(part => part.type === "image"));
}

/** Refuse before headers or a CLI launch, so a subscription pause keeps its status and reset time. */
export async function claudeCliRunTurnRefusal(args: {
  req: Request;
  options: HandleResponsesOptions;
  parsed: OcxParsedRequest;
  subagentFallbackSelected: boolean | undefined;
}): Promise<Response | undefined> {
  const { req, options, parsed, subagentFallbackSelected } = args;
  const delegationRefusal = claudeCliPolicyRefusal({
    headers: req.headers,
    body: parsed._rawBody,
    inboundTransport: options.inboundTransport,
    unattendedHttpTurn: options.agyAcpUnattendedHttpTurn,
    comboAttempt: options.comboAttempt,
    subagentFallback: subagentFallbackSelected,
    internalDecisionCall: options.internalDecisionCall,
  });
  if (delegationRefusal) {
    const { status, errorType: type, code, message } = delegationRefusal;
    return localRefusal(status, { type, code, message });
  }
  if (options.droppedMessagesJsonSchemaFormat && !parsed.options.textFormat) {
    parsed._droppedMessagesJsonSchemaFormat = options.droppedMessagesJsonSchemaFormat;
  }
  if (hasInstructionImage(parsed, options)) {
    return localRefusal(400, { type: "invalid_request_error", code: "unsupported_input_modality",
      message: "Claude Code CLI does not support images in developer instructions." });
  }
  try {
    prepareClaudeStructuredOutput(parsed);
  } catch {
    return undefined;
  }
  const usage = await claudeUsagePreflight(parsed.modelId, parsed);
  if (usage.state !== "exhausted") return undefined;
  const retryAfter = usage.resetAt
    ? formatClientRetryAfter(Math.max(1, Math.ceil((usage.resetAt - Date.now()) / 1000))) : undefined;
  return localRefusal(429, { type: "rate_limit_error", code: "claude_subscription_cooldown",
    message: usage.message ?? "Claude subscription usage is exhausted." }, retryAfter ? { "Retry-After": retryAfter } : {});
}
