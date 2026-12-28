import { markInternalRequestBody } from "../request-decompress";
import { runOutsideTurnReplay } from "../../lib/turn-replay-gate";
import { readBoundedResponseBody, readBoundedResponseBytes } from "../../lib/bounded-body";
import { isProxyError } from "../../lib/client-error-body";
import { DisabledProviderError, disabledProviderRefusalInBody } from "../../features/provider-kill-switch";
import { hasResponseMediaType } from "../../lib/http-response-semantics";
import { JevModelInvokeError, type JevModelInvoke, type JevModelInvokeResult } from "../../combos/jev-model-backend";
import { JEV_MAX_REQUEST_BYTES, JEV_MAX_RESPONSE_BYTES } from "../../combos/jev";
import { serializeJevModelRequest } from "../../combos/jev-model-request";
import type { OcxConfig } from "../../types";
import { codexEffortRank, isCodexReasoningEffort } from "../../reasoning-effort";
import { routeConcreteModel } from "../../router";
import { supportedLadderFor } from "../effort-policy";
import { createInferenceSendBudget } from "../inference/context";
import { tryAdmitTurn } from "../lifecycle";
import type { RequestLogContext } from "../request-log";
import { createSseInspector } from "../relay";
import type { HandleResponsesOptions } from "./core-options";

type HandleResponses = (
  req: Request,
  config: OcxConfig,
  logCtx: RequestLogContext,
  options?: HandleResponsesOptions,
) => Promise<Response>;

export interface JevModelInvokerContext {
  /** The request that owns the combo; only its spend root is reused, never its headers. */
  req: Pick<Request, "headers">;
  config: OcxConfig;
  /** Parent options: only the resolved admission scope, Advisor caller policy and Codex auth policy cross over. */
  options: Pick<HandleResponsesOptions, "admission" | "admissionScope" | "advisorAdmissionPolicy" | "codexAuthPolicy">;
  handleResponses: HandleResponses;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Concatenate assistant message text from a Responses output array. */
function messageOutputText(output: unknown): string | undefined {
  if (!Array.isArray(output)) return undefined;
  const parts: string[] = [];
  for (const item of output) {
    if (!isRecord(item) || item.type !== "message" || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (isRecord(part) && part.type === "output_text" && typeof part.text === "string") parts.push(part.text);
    }
  }
  return parts.length > 0 ? parts.join("") : undefined;
}

function responseUsage(response: Record<string, unknown>): Record<string, number> | undefined {
  if (!isRecord(response.usage)) return undefined;
  const usage: Record<string, number> = {};
  for (const key of ["input_tokens", "output_tokens"] as const) {
    const value = response.usage[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) usage[key] = value;
  }
  return Object.keys(usage).length > 0 ? usage : undefined;
}

function terminalResult(response: Record<string, unknown>, deltaText: string, includeUsage: boolean): JevModelInvokeResult {
  const usage = includeUsage ? responseUsage(response) : undefined;
  if (response.error !== undefined && response.error !== null) throw new JevModelInvokeError("http", "decision model failed", usage);
  if (response.status !== "completed") throw new JevModelInvokeError("malformed", "decision model did not complete", usage);
  const text = messageOutputText(response.output) ?? deltaText;
  return { text, ...(usage ? { usage } : {}) };
}

function decodeSse(bytes: Uint8Array, includeUsage: boolean): JevModelInvokeResult {
  let completed: Record<string, unknown> | undefined;
  let terminal: string | undefined;
  let terminalResponse: Record<string, unknown> | undefined;
  let deltaText = "";
  const inspector = createSseInspector({
    onTerminal: status => { terminal ??= status; },
    onCompletedResponse: value => { if (isRecord(value)) completed = value; },
    onParsedPayload: payload => {
      // The payload callback runs before onTerminal. Keep the first terminal's raw response
      // even when the inspector cannot reconstruct its output.
      if (!terminal && includeUsage) {
        terminalResponse = isRecord(payload) && isRecord(payload.response) ? payload.response : undefined;
      }
      if (isRecord(payload) && payload.type === "response.output_text.delta" && typeof payload.delta === "string") {
        deltaText += payload.delta;
      }
    },
  });
  try {
    inspector.feed(bytes);
    inspector.finish();
  } finally {
    inspector.dispose();
  }
  if (terminal !== "completed" || !completed) {
    const usage = terminal && terminalResponse ? responseUsage(terminalResponse) : undefined;
    throw new JevModelInvokeError(terminal === "failed" ? "http" : "malformed", "decision model did not complete", usage);
  }
  return terminalResult({ ...completed, status: completed.status ?? "completed" }, deltaText, includeUsage);
}

/**
 * The answer is one short JSON object, so the decision turn carries its own output ceiling. It
 * bounds billed output (including reasoning) and gives the spend reservation a nonzero ceiling;
 * a truncated answer is malformed and fails open like any other bad reply.
 */
export { JEV_MODEL_MAX_OUTPUT_TOKENS } from "../../combos/jev-model-request";

/**
 * The cheapest reasoning effort the decision model declares, so a reasoning model cannot spend
 * the whole output ceiling thinking before it writes the JSON answer. A model with no known
 * ladder gets no reasoning field at all: some OpenAI-compatible servers reject one they do not
 * support, and an unknown capability is not evidence that the field is safe to send.
 */
export function jevDecisionReasoningEffort(config: OcxConfig, model: string): string | undefined {
  let ladder: string[] | undefined;
  try {
    const route = routeConcreteModel(config, model);
    ladder = supportedLadderFor({ provider: route.provider, modelId: route.modelId });
  } catch {
    return undefined;
  }
  const rankable = (ladder ?? []).filter(isCodexReasoningEffort);
  if (rankable.length === 0) return undefined;
  if (rankable.includes("low")) return "low";
  return rankable.reduce((lowest, effort) => (codexEffortRank(effort) < codexEffortRank(lowest) ? effort : lowest));
}

/**
 * Build the invoker that runs one decision prompt as an internal Responses turn through the
 * normal router. The decision request is its own logical request: a fresh turn lease and send
 * budget, a detached log context whose spend tracker is settled here, and no caller credential
 * or conversation header. It therefore runs on credentials configured on provider rows only.
 */
export function createJevModelInvoker(context: JevModelInvokerContext): JevModelInvoke {
  const encoder = new TextEncoder();
  const serialize = (request: { model: string; instructions: string; input: string }) =>
    serializeJevModelRequest(request, jevDecisionReasoningEffort(context.config, request.model));
  const invoke: JevModelInvoke = async ({ model, instructions, input, signal, withoutQuota }) => {
    const effort = jevDecisionReasoningEffort(context.config, model);
    let body = serializeJevModelRequest({ model, instructions, input }, effort);
    /** True when the serialized decision request exceeds the request byte limit. */
    const oversized = () => encoder.encode(body).byteLength > JEV_MAX_REQUEST_BYTES;
    let quotaOmitted = false;
    if (oversized() && withoutQuota) {
      body = serializeJevModelRequest({ model, ...withoutQuota }, effort);
      quotaOmitted = true;
    }
    if (oversized()) {
      throw new JevModelInvokeError("malformed", "decision request too large");
    }
    const lease = tryAdmitTurn(undefined, signal);
    if (!lease) throw new JevModelInvokeError("network", "decision turn not admitted");
    const childLog: RequestLogContext = { model, provider: "unknown", inboundProtocol: "responses" };
    let usage: Record<string, number> | undefined;
    try {
      const request = new Request("http://localhost/v1/responses", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal,
      });
      // The decision call is its own logical request, never the caller's turn (src/lib/turn-replay-gate.ts).
      const response = await runOutsideTurnReplay(() => context.handleResponses(markInternalRequestBody(request), context.config, childLog, {
        abortSignal: signal,
        ...(context.options.admission ? { admission: context.options.admission } : {}),
        // The parent's resolved snapshot, not a scope recomputed from its admission: a
        // capability-authenticated internal call carries the caller's scope while its own
        // admission is the host's broad key.
        ...(context.options.admissionScope ? { admissionScope: context.options.admissionScope } : {}),
        // The parent's ingress snapshot; without it the detached turn would re-read mutable config (#7859).
        ...(context.options.advisorAdmissionPolicy ? { advisorAdmissionPolicy: context.options.advisorAdmissionPolicy } : {}),
        ...(context.options.codexAuthPolicy ? { codexAuthPolicy: context.options.codexAuthPolicy } : {}),
        // Explicit nulls: handleResponses captures caller credentials only when these are undefined.
        callerDirectAuth: null,
        openAiSidecarAuth: null,
        nativeCallerAuth: null,
        sendBudget: createInferenceSendBudget(context.req, childLog),
        turnAdmissionLease: lease,
        internalDecisionCall: true,
      }));
      if (!response.ok) {
        if (isProxyError(response)) {
          const { text } = await readBoundedResponseBody(response, { signal });
          const refusal = disabledProviderRefusalInBody(text);
          if (refusal) throw new DisabledProviderError(refusal);
        }
        try { void response.body?.cancel().catch(() => undefined); } catch { /* best effort */ }
        throw new JevModelInvokeError("http", `decision model returned ${response.status}`);
      }
      const bounded = await readBoundedResponseBytes(response, { maxBytes: JEV_MAX_RESPONSE_BYTES, signal });
      if (bounded.oversized) throw new JevModelInvokeError("malformed", "decision response too large");
      // Apply process-owned provenance before decoding either a success or a failed terminal.
      const includeUsage = !childLog.clientResponseUsage;
      const result = hasResponseMediaType(response.headers, "text/event-stream")
        ? decodeSse(bounded.bytes, includeUsage)
        : (() => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bounded.bytes));
          } catch {
            throw new JevModelInvokeError("malformed", "decision response is not JSON");
          }
          if (!isRecord(parsed)) throw new JevModelInvokeError("malformed", "decision response is not an object");
          return terminalResult(parsed, "", includeUsage);
        })();
      usage = result.usage;
      return quotaOmitted ? { ...result, quotaOmitted: true } : result;
    } catch (error) {
      if (error instanceof JevModelInvokeError) usage = error.usage;
      throw error;
    } finally {
      // No final log row is written for this detached context, so settle its spend here.
      childLog.spendTracker?.settle(childLog.usage ?? (usage
        ? { inputTokens: usage.input_tokens ?? 0, outputTokens: usage.output_tokens ?? 0 }
        : undefined));
      lease.release();
    }
  };
  invoke.serializedBytes = request => encoder.encode(serialize(request)).byteLength;
  return invoke;
}
