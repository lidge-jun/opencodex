import type { AdapterEvent } from "../../types";
import { markProxyError } from "../../lib/client-error-body";
import { REQUIRED_TOOL_CONTRACT_CODE } from "../../lib/errors";
import { isTranslatorBudgetExceededError } from "../../lib/translator-budget";
import {
  MAX_TOOL_BLOCK_STARTS,
  mapStreamMessageToEvents,
  toolBridgeInitError,
  type StreamMessage,
  type StreamParseState,
} from "./protocol";
import type { CodingAgentFailure, CodingAgentToolBridgeInput, CodingAgentTurnInput } from "./turn-contract";
import type { CodingAgentProviderProfile } from "./profile";
import { redactSecrets } from "./turn-support";

type EmitOnce = (event: AdapterEvent, cliOutputError?: string, rateLimitResetAt?: number) => void;

export interface HeadlessMessageRuntime {
  input: CodingAgentTurnInput;
  profile: CodingAgentProviderProfile;
  apiKey: string;
  toolBridge?: CodingAgentToolBridgeInput;
  wireToolNames?: Set<string>;
  state: StreamParseState;
  initValidated: boolean;
  deferredResultDone?: Extract<AdapterEvent, { type: "done" }>;
  emitOnce: EmitOnce;
  kill: () => void;
  isTerminalEmitted: () => boolean;
}

function fail(runtime: HeadlessMessageRuntime, message: string, code = "protocol_error"): false {
  runtime.emitOnce(markProxyError({ type: "error" as const, message, status: 502, errorType: "upstream_error", code, retryable: false }));
  runtime.kill();
  return false;
}

function validateToolBridge(runtime: HeadlessMessageRuntime, message: StreamMessage): boolean {
  const bridge = runtime.toolBridge;
  if (!bridge) return true;
  const initError = toolBridgeInitError(message, bridge.serverName);
  if (initError) return fail(runtime, initError, "tool_bridge_init_mismatch");
  if (message.type === "system" && message.subtype === "init") runtime.initValidated = true;
  const rawEvent = message.type === "stream_event" && message.event !== null && typeof message.event === "object"
    ? message.event as Record<string, unknown>
    : undefined;
  const rawBlock = rawEvent?.content_block;
  const assistantMessage = bridge.completeAssistantToolUse && message.type === "assistant"
    && message.message !== null && typeof message.message === "object"
    ? message.message as Record<string, unknown>
    : undefined;
  const completeToolUse = Array.isArray(assistantMessage?.content) && assistantMessage.content.some(block =>
    block !== null && typeof block === "object" && (block as Record<string, unknown>).type === "tool_use",
  );
  const earlyToolUse = rawEvent?.type === "content_block_start"
    && rawBlock !== null
    && typeof rawBlock === "object"
    && !Array.isArray(rawBlock)
    && (rawBlock as Record<string, unknown>).type === "tool_use";
  if (!runtime.initValidated && (completeToolUse || earlyToolUse)) {
    return fail(runtime, "Coding-agent CLI called a tool before the tool bridge init handshake completed.", "tool_bridge_init_missing");
  }
  return true;
}

function emitMappedEvent(runtime: HeadlessMessageRuntime, message: StreamMessage, event: AdapterEvent): boolean {
  const bridge = runtime.toolBridge;
  if (bridge && !runtime.initValidated && event.type === "done") return fail(runtime, "Coding-agent CLI ended before the tool bridge init handshake completed.", "tool_bridge_init_missing");
  if (bridge && event.type === "tool_call_start") {
    const wireName = bridge.emittedNameMap.get(event.name) ?? (runtime.wireToolNames?.has(event.name) ? event.name : undefined);
    if (wireName === undefined) return fail(runtime, "Coding-agent CLI called a tool outside the isolated catalog.", "undeclared_tool_call");
    runtime.emitOnce({ ...event, name: wireName });
    return true;
  }
  if (bridge?.requireToolCall === true && !runtime.isTerminalEmitted() && event.type === "done" && event.stopReason !== "tool_use" && (runtime.state.completedToolCalls ?? 0) === 0) {
    return fail(runtime, "Coding-agent CLI finished without calling the required tool.", REQUIRED_TOOL_CONTRACT_CODE);
  }
  if (bridge && !runtime.isTerminalEmitted() && event.type === "done" && (runtime.state.toolBlockStarts ?? 0) > 0 && (runtime.state.completedToolCalls ?? 0) !== (runtime.state.toolBlockStarts ?? 0)) {
    return fail(runtime, "Coding-agent CLI ended with an incomplete tool call.");
  }
  if (bridge && !runtime.isTerminalEmitted() && event.type === "done" && (runtime.state.toolBlockStarts ?? 0) > 0 && (runtime.state.completedToolCalls ?? 0) === (runtime.state.toolBlockStarts ?? 0)) {
    runtime.deferredResultDone = event;
    return true;
  }
  runtime.emitOnce(event.type === "error"
    ? { ...event, message: redactSecrets(event.message, runtime.profile.tokenEnv, runtime.apiKey) }
    : event,
    event.type === "error" && message.type === "result" ? redactSecrets(event.message, runtime.profile.tokenEnv, runtime.apiKey) : undefined,
    event.type === "error" && message.type === "result" ? runtime.state.rateLimitResetAt : undefined);
  return true;
}

function processHeadlessMessage(runtime: HeadlessMessageRuntime, message: StreamMessage): boolean {
  if (!validateToolBridge(runtime, message)) return false;
  const mappedEvents = mapStreamMessageToEvents(message, runtime.state).map(event => {
    if (message.type !== "result" || event.type !== "error" || !runtime.input.classifyFailure) return event;
    return runtime.input.classifyFailure({ source: "result", frame: message, error: event, profile: runtime.profile } as CodingAgentFailure);
  });
  if (runtime.state.toolCallLimitExceeded) return fail(runtime, `Coding-agent CLI returned more than the ${Math.min(MAX_TOOL_BLOCK_STARTS, runtime.state.maxToolBlockStarts ?? MAX_TOOL_BLOCK_STARTS)}-tool-call turn limit.`, "tool_call_limit");
  if (runtime.toolBridge && runtime.state.uncapturedToolUse) return fail(runtime, "Coding-agent CLI returned a tool call without a partial tool capture.");
  for (const event of mappedEvents) {
    if (!emitMappedEvent(runtime, message, event)) return false;
  }
  if (runtime.isTerminalEmitted()) return false;
  const stopped = runtime.toolBridge?.toolTurnCompletionSignal === "assistant_tool_use_stop"
    ? runtime.state.sawAssistantToolUseStop === true
    : runtime.state.sawMessageStop === true;
  if (runtime.toolBridge && stopped && (runtime.state.toolBlockStarts ?? 0) > 0 && (runtime.state.completedToolCalls ?? 0) !== (runtime.state.toolBlockStarts ?? 0)) {
    return fail(runtime, "Coding-agent CLI ended with an incomplete tool call.");
  }
  if (runtime.toolBridge && stopped && (runtime.state.toolBlockStarts ?? 0) > 0 && (runtime.state.completedToolCalls ?? 0) === (runtime.state.toolBlockStarts ?? 0)) {
    if (!runtime.initValidated) return fail(runtime, "Coding-agent CLI ended before the tool bridge init handshake completed.", "tool_bridge_init_missing");
    const terminalUsage = runtime.deferredResultDone?.usage ?? runtime.state.partialUsage;
    runtime.emitOnce({ type: "done", stopReason: "tool_use", endTurn: false, ...(terminalUsage ? { usage: terminalUsage } : {}) });
    runtime.kill();
    return false;
  }
  return true;
}

export async function consumeHeadlessMessages(options: {
  stdout: AsyncIterable<StreamMessage>;
  runtime: HeadlessMessageRuntime;
  incoming: CodingAgentTurnInput["incoming"];
  onRateLimitEvent?: (frame: Record<string, unknown>) => void;
  outputWasCutOff: () => boolean;
}): Promise<{ streamProtocolError?: string; streamProtocolCode?: string }> {
  let streamProtocolError: string | undefined;
  let streamProtocolCode: string | undefined;
  try {
    for await (const message of options.stdout) {
      if (options.incoming.abortSignal?.aborted) break;
      if (message.type === "rate_limit_event") {
        try { options.onRateLimitEvent?.(message); } catch { /* observers cannot break the stream */ }
      }
      if (!processHeadlessMessage(options.runtime, message)) break;
    }
  } catch (error) {
    options.runtime.kill();
    if (!options.outputWasCutOff() || isTranslatorBudgetExceededError(error)) {
      streamProtocolError = error instanceof Error ? error.message : String(error);
    }
    if (isTranslatorBudgetExceededError(error)) streamProtocolCode = error.code;
  }
  return { streamProtocolError, streamProtocolCode };
}
