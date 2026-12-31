import { messagesCarryThinkingReplay } from "../responses/reasoning-envelope";
import { anthropicDeclaredTools } from "../adapters/anthropic-tool-catalog";
import { bindAnthropicReplay, type AnthropicReplaySnapshot } from "../adapters/anthropic-replay";
import { anthropicSearchAssistantContent } from "./anthropic-history";
import type { IncomingMeta } from "../adapters/base";
import type { AdapterEvent, OcxAssistantContentPart, OcxMessage, OcxParsedRequest, OcxProviderOpaqueToolCallMetadata } from "../types";
import { isTruncatedStopReason } from "../responses/truncated-stop-reason";
import { emptyCompletionRetryFailedEvent } from "../server/responses/empty-completion-guard";
import { analyzeTerminalTurn, buildContinuationRequest } from "../server/responses/terminal-guard";
import { UNDECLARED_TOOL_CALL_ERROR_CODE } from "../lib/errors";
import { recordLocalFailureDetail, type FailureDetail } from "../server/request-log-failure-detail";
import { isAutomaticReplayBlocked, RESET_RETRY_MAX_ATTEMPTS } from "../lib/upstream-retry";
import { withHeartbeats } from "./progress-stream";
import { WEB_SEARCH_TOOL_NAME } from "./synthetic-tool";
import { restoreSidecarSearchResults } from "./sidecar-search-replay";
import {
  ADVISOR_TOOL_NAME,
  advisorToolAllowed,
  withoutAdvisorChoice,
  createAdvisorCallResolver,
  MAX_ADVISOR_CONTINUATIONS_PER_REQUEST,
  parseAdvisorQuestionArgs,
  removeAdvisorWorkerSystemNotice,
  type AdvisorSidecarStep,
} from "../server/responses/advisor-slot";
import { type SidecarDeps, type ModelTurn, type IterationResponse, createModelTurn, withTerminalUsageMetadata } from "../lib/sidecar-model";
import { LoopError } from "../server/responses/sidecar-loop-error";
import { consumeSearch, type SearchEvents } from "../lib/sidecar-model-stream";
import { runSidecarToolLoop } from "../lib/sidecar-response";
import { iterationContent, canExecuteTools, type ToolContinuation } from "../lib/sidecar-tool-loop";
import { createSearchCalls, forcedAnswerNudge, forcedAnswerRetryNudge, searchRoundMessages, type SearchCall, type SearchConfig } from "../lib/sidecar-search";

function parseQueries(argsBuf: string): string[] {
  try {
    const o: unknown = JSON.parse(argsBuf || "{}");
    if (!o || typeof o !== "object") return [];
    const obj = o as { query?: unknown; queries?: unknown };
    if (Array.isArray(obj.queries)) {
      const qs = obj.queries.filter((q): q is string => typeof q === "string" && q.trim() !== "");
      if (qs.length > 0) return qs;
    }
    if (typeof obj.query === "string" && obj.query.trim() !== "") return [obj.query];
  } catch { /* malformed args → empty */ }
  return [];
}
export function scanEventsForWebSearch(
  events: AdapterEvent[],
  resolveAdvisorCall: ReturnType<typeof createAdvisorCallResolver> = name => name === ADVISOR_TOOL_NAME ? "refused" : undefined,
): {
  calls: SearchCall[];
  passthrough: AdapterEvent[];
  hasRealToolCall: boolean;
  hasMalformedToolCall: boolean;
} {
  const calls: SearchCall[] = [];
  const passthrough: AdapterEvent[] = [];
  let hasRealToolCall = false;
  let hasMalformedToolCall = false;
  let refusal: Extract<AdapterEvent, { type: "error" }> | undefined;
  let pending: { name: string; id: string; argsBuf: string; closed: boolean; advisor?: SearchCall["kind"]; events: AdapterEvent[]; providerMetadata?: OcxProviderOpaqueToolCallMetadata } | null = null;
  const isBlank = (value: string): boolean => value.trim().length === 0;
  const flushPending = (): void => {
    if (pending && !pending.closed) hasMalformedToolCall = true;
    if (pending && pending.name !== WEB_SEARCH_TOOL_NAME && !pending.advisor) {
      passthrough.push(...pending.events);
      if (pending.closed && !isBlank(pending.id) && !isBlank(pending.name)) hasRealToolCall = true;
    }
    pending = null;
  };
  for (const e of events) {
    if (refusal) {
      if ((e.type === "done" || e.type === "incomplete" || e.type === "error") && e.usage) refusal.usage = e.usage;
      continue;
    }
    if (e.type === "tool_call_start") {
      flushPending();
      const disposition = resolveAdvisorCall(e.name);
      if (disposition === "refused") {
        refusal = { type: "error", status: 502, errorType: "upstream_error", code: UNDECLARED_TOOL_CALL_ERROR_CODE,
          message: "routed provider emitted advisor outside the current iteration's permitted tool catalog" };
        passthrough.push(refusal);
        continue;
      }
      if (isBlank(e.id) || isBlank(e.name)) hasMalformedToolCall = true;
      const start = typeof disposition === "object" && disposition.clientWireName !== e.name
        ? { ...e, name: disposition.clientWireName } : e;
      pending = { name: start.name, id: e.id, argsBuf: "", closed: false,
        advisor: disposition === "stale" ? "staleAdvisor" : disposition === "synthetic" ? "advisor" : undefined,
        events: [start], providerMetadata: e.providerMetadata };
    } else if (e.type === "tool_call_delta") {
      if (!pending) hasMalformedToolCall = true;
      else {
        pending.argsBuf += e.arguments;
        pending.events.push(e);
      }
    } else if (e.type === "tool_call_end") {
      if (!pending) {
        hasMalformedToolCall = true;
      } else {
        pending.events.push(e);
        pending.closed = true;
        if (e.incomplete) {
          hasMalformedToolCall = true;
          if (!pending.advisor) passthrough.push(...pending.events);
        } else if (pending.name === WEB_SEARCH_TOOL_NAME) {
          calls.push({ id: pending.id, queries: parseQueries(pending.argsBuf), providerMetadata: pending.providerMetadata });
        } else if (pending.advisor) {
          calls.push({
            id: pending.id,
            kind: pending.advisor,
            queries: [],
            question: pending.advisor === "advisor" ? parseAdvisorQuestionArgs(pending.argsBuf).question : undefined,
            providerMetadata: pending.providerMetadata,
          });
        } else {
          passthrough.push(...pending.events);
          if (!isBlank(pending.id) && !isBlank(pending.name)) hasRealToolCall = true;
        }
        pending = null;
      }
    } else {
      passthrough.push(e);
    }
  }
  flushPending();
  return { calls, passthrough, hasRealToolCall, hasMalformedToolCall };
}
export function hasVisibleAssistantText(events: AdapterEvent[]): boolean {
  return events.some(event =>
    event.type === "text_delta"
    && event.phase !== "commentary"
    && event.text.trim().length > 0);
}

export interface WebSearchLoopDeps extends SidecarDeps, Omit<SearchConfig, "forwardHeaders"> {
  emptyCompletionRetry?: boolean;
  terminalContinuationGuard?: boolean;
  advisor?: AdvisorSidecarStep;
  selectedForwardHeaders: Headers;
  routedModelStallTimeoutMs?: number;
  onLocalFailure?: () => void;
  streamRoutedModelOutput?: boolean;
  onPhysicalSend?: IncomingMeta["onPhysicalSend"];
}

type SearchRound = ReturnType<typeof scanEventsForWebSearch> & SearchEvents;

function appendAnthropicHistory(split: SearchRound, messages: OcxMessage[]) {
  if (!split.anthropicReplay) throw new LoopError(502, "Anthropic search history cannot be replayed losslessly");
  const message = { role: "assistant" as const,
    content: anthropicSearchAssistantContent(split.events), timestamp: Date.now() };
  const originalCalls = split.anthropicReplay.content.filter(block => block.type === "tool_use");
  const priorIds = new Set(messages.flatMap(message => message.role === "assistant"
    ? message.content.filter(part => part.type === "toolCall").map(part => part.id)
    : message.role === "toolResult" ? [message.toolCallId] : []));
  if (originalCalls.some(block => priorIds.has(block.id as string))) {
    throw new LoopError(502, "Anthropic search replay tool identity changed");
  }
  const calls = message.content.filter(part => part.type === "toolCall");
  if (originalCalls.length !== calls.length || originalCalls.some((block, index) => block.id !== calls[index]?.id)) {
    throw new LoopError(502, "Anthropic search replay tool identity changed");
  }
  for (const [index, call] of calls.entries()) call.arguments = originalCalls[index]!.input as Record<string, unknown>;
  for (const call of split.calls) {
    const original = originalCalls.find(block => block.id === call.id);
    if (!original) throw new LoopError(502, "Anthropic search replay tool identity changed");
    if (call.kind === "advisor") call.question = parseAdvisorQuestionArgs(JSON.stringify(original.input)).question;
    else if (!call.kind) call.queries = parseQueries(JSON.stringify(original.input));
  }
  bindAnthropicReplay(message, split.anthropicReplay);
  messages.push(message);
}

function createSearchHistory(deps: WebSearchLoopDeps, messages: OcxMessage[]) {
  const { adapter, parsed } = deps;
  let allTools = adapter.name === "anthropic" ? anthropicDeclaredTools(parsed) : parsed.context.tools ?? [];
  let activeToolChoice = parsed.options.toolChoice;
  let forcedNudgeAdded = false;
  let emptyNudgeAdded = false;
  let recoveringEmptyAnswer = false;
  function schema(forceAnswer: boolean, retry: boolean, executedSearchCount: number, anthropic: boolean, pendingContinuationMessages?: OcxMessage[]) {
    recoveringEmptyAnswer = forceAnswer && retry;
    const preserveAnthropicPrefix = anthropic;
    let iterMessages = messages;
    if (preserveAnthropicPrefix) {
      if (forceAnswer && executedSearchCount > 0 && !forcedNudgeAdded) {
        const nudge = forcedAnswerNudge();
        if (nudge.role === "developer" && typeof nudge.content === "string") nudge.content = [{ type: "text", text: nudge.content }];
        messages.push(nudge); forcedNudgeAdded = true;
      }
      if (recoveringEmptyAnswer && !emptyNudgeAdded) {
        const nudge = forcedAnswerRetryNudge();
        if (nudge.role === "developer" && typeof nudge.content === "string") nudge.content = [{ type: "text", text: nudge.content }];
        messages.push(nudge); emptyNudgeAdded = true;
      }
    } else {
      if (forceAnswer && executedSearchCount > 0) iterMessages = [...messages, forcedAnswerNudge()];
      if (recoveringEmptyAnswer) iterMessages = [...iterMessages, forcedAnswerRetryNudge()];
    }
    if (pendingContinuationMessages) {
      iterMessages = [...iterMessages, ...pendingContinuationMessages];
      messages.push(...pendingContinuationMessages);
    }
    const iterParsed: OcxParsedRequest = {
      ...parsed, stream: true,
      options: recoveringEmptyAnswer
        ? { ...parsed.options, toolChoice: "none" as const }
        : { ...parsed.options, toolChoice: activeToolChoice },
      context: { ...parsed.context, messages: iterMessages, tools: recoveringEmptyAnswer && !preserveAnthropicPrefix ? [] : allTools },
    };
    return iterParsed;
  }
  function advisorResolver(iterParsed: OcxParsedRequest) {
    const iterTools = iterParsed.context.tools ?? [];
    const declaredAdvisor = iterTools.find(tool => tool.advisor && tool.name === ADVISOR_TOOL_NAME);
    const syntheticAdvisorAllowed = !!deps.advisor && !recoveringEmptyAnswer
      && (!!declaredAdvisor || deps.advisor.exhausted())
      && advisorToolAllowed(iterParsed, declaredAdvisor);
    return createAdvisorCallResolver(iterParsed, deps.advisor?.coolingDown() ? "cooldown" : syntheticAdvisorAllowed, parsed.context.tools);
  }
  async function* runAdvisorCall(call: SearchCall, signal: AbortSignal): AsyncGenerator<AdapterEvent> {
    const advisor = deps.advisor;
    if (!advisor) throw new LoopError(502, "advisor call arrived without an advisor sidecar");
    const consultParsed: OcxParsedRequest = {
      ...parsed,
      context: { ...parsed.context, messages },
    };
    const consulted = yield* withHeartbeats(advisor.consultCall(
      consultParsed,
      { ...call, name: ADVISOR_TOOL_NAME },
      signal,
    ));
    if (signal.aborted) throw new LoopError(499, "client closed request during advisor consultation");
    messages.push(consulted.message);
    if (advisor.exhausted() && !messagesCarryThinkingReplay(messages)) {
      removeAdvisorWorkerSystemNotice(parsed, messages);
      allTools = allTools.filter(tool => !tool.advisor && tool.name !== ADVISOR_TOOL_NAME);
      activeToolChoice = withoutAdvisorChoice(activeToolChoice, allTools, advisor.coolingDown());
    }
  }
  return { schema, advisorResolver, runAdvisorCall };
}

/** A round's reasoning and the text the client already received, in the order they were sent. */
function shownContent(split: SearchRound): OcxAssistantContentPart[] {
  const parts: OcxAssistantContentPart[] = [];
  let start = 0;
  let text = "";
  const close = (end: number): void => {
    parts.push(...iterationContent(split.passthrough.slice(start, end), "web-search"));
    if (text.trim()) parts.push({ type: "text", text });
    start = end;
    text = "";
  };
  for (const [index, event] of split.passthrough.entries()) {
    if (event.type === "text_delta" && !event.anthropicThinkingSignature) {
      if (index < split.streamedPassthroughCount) text += event.text;
    } else if (text.trim() && (event.type === "text_delta" || event.type === "thinking_delta"
      || event.type === "reasoning_raw_delta" || event.type === "redacted_thinking")) close(index);
  }
  close(split.passthrough.length);
  return parts;
}

function guardReplay(response: Response) {
  if (isAutomaticReplayBlocked(response)) throw new LoopError(502,
    "Provider completed without usable output and automatic replay was refused",
    { ...emptyCompletionRetryFailedEvent(), retryable: false,
      message: "Provider completed without usable output and automatic replay was refused" });
}

function searchContinuation(turn: ModelTurn, deps: WebSearchLoopDeps, search: ReturnType<typeof createSearchCalls>) {
  const { messages, signal, usage } = turn;
  const { parsed } = deps;
  const takeUsage = usage.take;
  let emptyAnswerRetries = 0;
  let completionRetries = 0;
  let terminalContinuations = 0;
  let pendingContinuationMessages: OcxMessage[] | undefined;

  const withReaskSum = (events: AdapterEvent[]): AdapterEvent[] => {
    if (terminalContinuations === 0) return events;
    const index = events.findIndex(event => event.type === "incomplete" || event.type === "error"
      || (event.type === "done" && isTruncatedStopReason(event.stopReason)));
    const terminal = events[index];
    if (terminal?.type !== "incomplete" && terminal?.type !== "error" && terminal?.type !== "done") return events;
    takeUsage(terminal.usage);
    if (!usage.hidden) return events;
    const summed = [...events];
    summed[index] = { ...terminal, usage: withTerminalUsageMetadata(usage.hidden, terminal.usage) };
    return summed;
  };

  function* retryAnswer(split: SearchRound, prepared: IterationResponse, forceAnswer: boolean,
    delivered: AdapterEvent[]): Generator<AdapterEvent, boolean> {
    const { adapter } = turn;
    const final = split.passthrough.find(event => event.type === "done");
    if (deps.emptyCompletionRetry && !forceAnswer && adapter.name === "openai-chat"
      && final?.type === "done" && !isTruncatedStopReason(final.stopReason)
      && !split.passthrough.some(event => event.type === "error" || event.type === "incomplete")
      && !signal.aborted && !split.hasMalformedToolCall && !split.hasRealToolCall
      && split.streamedPassthroughCount === 0 && !hasVisibleAssistantText(split.passthrough)) {
      takeUsage(final.usage);
      guardReplay(prepared.response);
      if (completionRetries++ === 0) {
        yield { type: "heartbeat" };
        return true;
      }
      throw new LoopError(502, "Provider completed without usable output after one retry", emptyCompletionRetryFailedEvent());
    }
    const currentParsed = prepared.parsed;
    if (turn.browser.owesAnswer(final) && !signal.aborted && split.calls.length === 0 && !split.hasMalformedToolCall) {
      takeUsage(final?.usage);
      yield* delivered.filter(event => event.type !== "done");
      pendingContinuationMessages = turn.browser.askForAnswer(currentParsed, messages, split.passthrough,
        isAutomaticReplayBlocked(prepared.response));
      terminalContinuations++;
      return true;
    }
    if (deps.terminalContinuationGuard && adapter.name === "openai-chat"
      && final?.type === "done" && !isTruncatedStopReason(final.stopReason)
      && !signal.aborted && !split.hasMalformedToolCall && split.calls.length === 0
      && analyzeTerminalTurn(currentParsed, split.passthrough).decision === "continue") {
      takeUsage(final.usage);
      if (terminalContinuations > 0) {
        throw new LoopError(502, "Provider announced work again without calling a tool", {
          type: "error", status: 502, code: "terminal_continuation_failed",
          message: "Provider announced work again without calling a tool", errorType: "server_error" });
      }
      terminalContinuations++;
      const continuation = buildContinuationRequest({
        ...currentParsed, context: { ...currentParsed.context, messages },
      }, split.passthrough);
      pendingContinuationMessages = continuation.context.messages.slice(messages.length);
      yield { type: "assistant_boundary" };
      return true;
    }
    return false;
  }

  function* continuation(split: SearchRound, prepared: IterationResponse, forceAnswer: boolean, index: number): ToolContinuation {
    if (split.calls.some(call => call.kind !== "staleAdvisor") && !split.hasRealToolCall
      && !split.hasMalformedToolCall && canExecuteTools(split.passthrough)) {
      takeUsage(split.passthrough.find(e => e.type === "done" || e.type === "incomplete")?.usage);
      if (split.calls.some(call => call.kind === "advisor")) {
        const error = deps.advisor!.beginLeg();
        if (error) {
          if (usage.hidden) deps.onUsage?.(usage.hidden);
          yield error;
          return "stop";
        }
      }
      return "execute";
    }
    const buffered = split.passthrough.slice(split.streamedPassthroughCount);
    const delivered = [...turn.browser.deliver(buffered, deps.incomingMeta.translatorBudget)];
    if (yield* retryAnswer(split, prepared, forceAnswer, delivered)) return "retry";
    if (forceAnswer) {
      const terminalEvent = split.passthrough.find(event => event.type === "done");
      if (terminalEvent && !split.hasMalformedToolCall && isTruncatedStopReason(terminalEvent.stopReason)) {
        yield* withReaskSum(delivered);
        return "stop";
      }
      if (terminalEvent?.type === "done"
        && (split.hasMalformedToolCall
          || (!split.hasRealToolCall && !hasVisibleAssistantText(split.passthrough)))) {
        console.warn("[web-search-loop] unusable forced answer", JSON.stringify({
          model: parsed.modelId,
          recoveryAttempt: emptyAnswerRetries,
          searchCalls: split.calls.length,
          malformed: split.hasMalformedToolCall,
          stopReason: terminalEvent.stopReason,
          eventTypes: [...new Set(split.passthrough.map(event => event.type))],
        }));
        takeUsage(terminalEvent.usage);
        guardReplay(prepared.response);
        if (!split.hasMalformedToolCall && !split.hasRealToolCall && emptyAnswerRetries === 0) {
          emptyAnswerRetries++;
          console.warn("[web-search-loop] empty forced answer — retrying once with tool calls disabled");
          yield { type: "heartbeat" };
          return "retry";
        }
        throw new LoopError(502, "forced-answer pass produced no usable assistant output");
      }
    }
    search.logDone(index);
    yield* withReaskSum(delivered);
    return "stop";
  }

  function failure(event: Extract<AdapterEvent, { type: "error" }>): AdapterEvent {
    if (usage.hidden && terminalContinuations > 0) {
      return { ...event, usage: withTerminalUsageMetadata(usage.hidden, event.usage ?? turn.errorUsage) };
    }
    if (!event.usage && usage.hidden) deps.onUsage?.(withTerminalUsageMetadata(usage.hidden, turn.errorUsage));
    return event;
  }
  return { continuation, failure,
    extra: () => completionRetries + terminalContinuations,
    retry: () => emptyAnswerRetries > 0,
    takeContinuation() {
      const pending = pendingContinuationMessages;
      pendingContinuationMessages = undefined;
      return pending;
    },
  };
}

export async function runWithWebSearch(deps: WebSearchLoopDeps): Promise<Response> {
  const { parsed, maxSearches, selectedForwardHeaders } = deps;
  const stallMs = typeof deps.stallTimeoutSec === "number" && Number.isFinite(deps.stallTimeoutSec) && deps.stallTimeoutSec > 0
    ? Math.floor(deps.stallTimeoutSec * 1000) : 300_000;
  restoreSidecarSearchResults(parsed);
  const turn = createModelTurn(deps, {
    kind: "web-search", headers: selectedForwardHeaders, onPhysicalSend: deps.onPhysicalSend,
    fetchImpl: deps.incomingMeta.providerFetch ?? globalThis.fetch,
    connectTimeoutMs: deps.connectTimeoutMs ?? 200_000, stallTimeoutMs: deps.routedModelStallTimeoutMs ?? 200_000,
    retryHeartbeatMs: Math.min(10_000, Math.max(250, stallMs / 2)),
    advisorResolver: iter => history.advisorResolver(iter),
  });
  const { signal, messages, usage } = turn;
  const history = createSearchHistory(deps, messages);
  const search = createSearchCalls(parsed, { ...deps, forwardHeaders: selectedForwardHeaders }, signal, m => messages.push(m), false);
  const policy = searchContinuation(turn, deps, search);
  const replaySnapshots = new Set<AnthropicReplaySnapshot>();
  const recordLocalLoopFailure = (e: unknown): void => {
    if (!(e instanceof LoopError) || !e.localFailure || !deps.proxyErrorContext) return;
    recordLocalFailureDetail(deps.proxyErrorContext as { upstreamError?: string; failureDetail?: FailureDetail }, e.message, e.localFailure);
    try { deps.onLocalFailure?.(); } catch { /* Keep the original timeout response. */ }
  };
  const forcedAnswerRetries = 1;
  const HARD_CAP = maxSearches + 2 + forcedAnswerRetries
    + (deps.advisor && !deps.advisor.coolingDown() ? MAX_ADVISOR_CONTINUATIONS_PER_REQUEST : 0);
  const rateLimitRetryPolicy = deps.retryOn429Policy ?? null;
  deps.configureModelSendAllowance?.((deps.adapter.hostedIterationSendLimit ?? RESET_RETRY_MAX_ATTEMPTS) * (
    HARD_CAP + Number(turn.browser.active) + Number(Boolean(deps.emptyCompletionRetry))
    + Number(deps.terminalContinuationGuard === true && deps.adapter.name === "openai-chat")
    + (rateLimitRetryPolicy?.attempts ?? 0) + Number(Boolean(deps.thinkingRecovery))
  ));

  return runSidecarToolLoop<SearchRound>(turn, {
    schema: forced => history.schema(forced, policy.retry(), search.count, turn.adapter.name === "anthropic", policy.takeContinuation()),
    budget: { limit: () => HARD_CAP + policy.extra(), forced: () => search.spent >= maxSearches },
    async *consume(prepared) {
      turn.browser.beginIteration();
      const collected = yield* consumeSearch(turn, prepared, deps, replaySnapshots);
      return { ...collected, ...scanEventsForWebSearch(collected.events, collected.resolveAdvisorCall) };
    },
    continuation: policy.continuation,
    async *execute(split, prepared) {
      const preserveAnthropicHistory = prepared.responseAdapter.name === "anthropic";
      if (preserveAnthropicHistory) appendAnthropicHistory(split, messages);
      else messages.push(...searchRoundMessages(shownContent(split), split.calls));
      for (const call of split.calls) {
        turn.outputStarted = true;
        if (call.kind === "staleAdvisor") messages.push(deps.advisor!.unavailableCallResult(call.id));
        else if (call.kind === "advisor") yield* history.runAdvisorCall(call, signal);
        else yield* search.runSearchCall(call);
      }
      if (split.calls.some(call => call.kind === "advisor")) yield { type: "assistant_boundary" };
    },
    failure: policy.failure, recordFailure: recordLocalLoopFailure,
    cancel: search.cancel,
    onLimit() {
      if (usage.hidden) deps.onUsage?.(usage.hidden);
      return { type: "error", message: "web-search loop exceeded its iteration cap" };
    },
    dispose() {
      for (const snapshot of replaySnapshots) snapshot.release();
      replaySnapshots.clear();
    },
  });
}
