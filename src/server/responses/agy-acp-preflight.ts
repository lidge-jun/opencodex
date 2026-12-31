import { agyAcpPolicyRefusal } from "../../adapters/agy-acp/policy";
import { markProxyError, rememberProxyErrorMessage } from "../../lib/client-error-body";
import { markPolicyCandidateRefusal } from "./policy-request-scope";
import type { OcxProviderConfig } from "../../types";
import type { RequestLogContext } from "../request-log";

export function agyAcpPreflightResponse(input: {
  adapterName: string;
  /** The routed provider row, which carries the saved restriction. */
  provider: Pick<OcxProviderConfig, "restrictToLocalInteractive"> | undefined;
  requestHeaders: Headers;
  forwardHeaders: Headers;
  body: unknown;
  inboundTransport?: "websocket";
  unattendedHttpTurn?: boolean;
  autoCompactionHttpTurn?: boolean;
  comboAttempt: boolean;
  internalDecisionCall: boolean;
  subagentFallback: boolean;
  logCtx: RequestLogContext;
}): Response | undefined {
  if (input.adapterName !== "agy-acp") return undefined;
  // A marker counts wherever it arrived: on the caller's request or on the forwarded set. The merge
  // is for this decision only; nothing here is forwarded.
  const headers = new Headers(input.requestHeaders);
  input.forwardHeaders.forEach((value, name) => headers.set(name, value));
  const signals = {
    headers, body: input.body, comboAttempt: input.comboAttempt, internalDecisionCall: input.internalDecisionCall,
    subagentFallback: input.subagentFallback, inboundTransport: input.inboundTransport, unattendedHttpTurn: input.unattendedHttpTurn,
    autoCompactionHttpTurn: input.autoCompactionHttpTurn,
  };
  const refusal = agyAcpPolicyRefusal(signals, input.provider);
  if (!refusal) return undefined;
  const response = new Response(JSON.stringify({ error: {
    type: refusal.errorType, code: refusal.code, param: null, message: refusal.message,
  } }), { status: refusal.status, headers: { "Content-Type": "application/json" } });
  rememberProxyErrorMessage(input.logCtx, refusal.message, { status: refusal.status, type: refusal.errorType, code: refusal.code });
  markProxyError(response);
  if (input.comboAttempt) markPolicyCandidateRefusal(response);
  return response;
}
