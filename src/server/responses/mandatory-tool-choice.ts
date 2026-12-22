import { protocolFromInboundWire } from "../../protocols/contract";
import { carriesCompactionTrigger, claudeRejectsForcedChoice, forcedToolChoiceHandling } from "../../protocols/forced-tool-choice";
import { addProtocolReason, markProtocolBlocked } from "../../protocols/trace";
import type { OcxConfig, OcxParsedRequest, OcxProviderConfig } from "../../types";
import type { RouteResult } from "../../router";
import { resolveWireProtocolOverride } from "../adapter-resolve";
import type { RequestLogContext } from "../request-log";
import { chatCanPreserveMandatoryToolChoice } from "./combo-required-tool-contract";
import type { HandleResponsesOptions } from "./core-options";
import { MandatoryToolChoiceUnavailableError, mandatoryToolChoiceUnavailableResponse, policyCandidateRefusalResponse } from "./policy-request-scope";

export interface MandatoryToolChoiceInput {
  parsed: OcxParsedRequest;
  provider: OcxProviderConfig;
  modelId: string;
  config: OcxConfig;
  req: Request;
  options: Pick<HandleResponsesOptions, "anthropicHostedAdvisorSelection" | "clientUserAgent" | "inboundWire" | "messagesForcesClientTool">;
  logCtx: RequestLogContext;
}

/** The ingress carries the client's User-Agent out of band; a direct Responses request still has its header. */
export function requestUserAgent(req: Request, options: Pick<HandleResponsesOptions, "clientUserAgent">): string | null {
  return options.clientUserAgent ?? req.headers.get("user-agent");
}

/**
 * Throw when the settled destination cannot keep the caller's mandatory `tool_choice`. Runs before
 * any send, so the refusal touches no cooldown, health or spend, and a combo or policy route can
 * still try a candidate that can. When `auto` replaces the choice instead, the trace says so.
 */
export function assertMandatoryToolChoice(input: MandatoryToolChoiceInput): void {
  const { parsed, provider, modelId, options } = input;
  // The selection reads the top-level catalog; a client tool may have replaced that advisor since.
  // An ambiguous selection has its own refusal later in preparation.
  const replacedByClientTool = options.anthropicHostedAdvisorSelection === "selected"
    && options.messagesForcesClientTool === true && provider.adapter !== "openai-chat";
  if (options.anthropicHostedAdvisorSelection && !replacedByClientTool) return;
  if (provider.adapter === "openai-chat") {
    if (!chatCanPreserveMandatoryToolChoice(parsed._rawBody, provider, modelId, parsed.context.tools ?? [])) {
      throw new MandatoryToolChoiceUnavailableError();
    }
    return;
  }
  // A compaction summary never runs tools: the adapter sends "none" whatever the caller chose.
  if (parsed._compactionRequest === true || !claudeRejectsForcedChoice(parsed._rawBody, provider.adapter, modelId, options.messagesForcesClientTool)) return;
  const handling = forcedToolChoiceHandling(input.config, requestUserAgent(input.req, options));
  if (handling.action === "refuse") throw new MandatoryToolChoiceUnavailableError(modelId);
  addProtocolReason(input.logCtx, handling.reason);
}

/**
 * The refusal for a direct route or the current policy candidate, given early because encrypted-task recovery would send upstream
 * first. The check after the route settles stays the final one.
 */
export function refuseForcedChoiceBeforeRecovery(input: {
  body: unknown; route: RouteResult; config: OcxConfig; req: Request;
  options: Pick<HandleResponsesOptions, "clientUserAgent" | "inboundWire">; logCtx: RequestLogContext;
  /** Another policy candidate may still honor the choice, so the refusal stays local to this one. */
  policyCandidate: boolean;
}): Response | undefined {
  const { body, route, config, req, options, logCtx } = input;
  if (route.providerName === "github-copilot" || carriesCompactionTrigger(body)) return undefined;
  const provider = resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, options.inboundWire ?? "responses", route.staticPolicy);
  if (!claudeRejectsForcedChoice(body, provider.adapter, route.modelId)
    || forcedToolChoiceHandling(config, requestUserAgent(req, options)).action !== "refuse") return undefined;
  return input.policyCandidate ? policyCandidateRefusalResponse(new MandatoryToolChoiceUnavailableError(route.modelId))
    : refuseMandatoryToolChoice(logCtx, options, route.modelId);
}

/** The client-facing 400 when no candidate is left to try. */
export function refuseMandatoryToolChoice(
  logCtx: RequestLogContext,
  options: Pick<HandleResponsesOptions, "inboundWire">,
  claudeModel: string | undefined,
): Response {
  if (claudeModel !== undefined) {
    markProtocolBlocked(logCtx, { inbound: protocolFromInboundWire(options.inboundWire ?? "responses"), reasonCodes: ["forced-tool-choice"] });
  }
  return mandatoryToolChoiceUnavailableResponse(claudeModel);
}
